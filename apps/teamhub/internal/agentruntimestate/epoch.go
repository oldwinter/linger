package agentruntimestate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pgutil"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	agentServiceEpochLockKey           = "agent-service-epoch"
	agentServiceEpochsSingleConstraint = "agent_service_epochs_single"
	agentServiceEpochsPkeyConstraint   = "agent_service_epochs_pkey"
	maxStartEpochConflictAttempts      = 4
)

type epochInsertConflictError struct {
	cause error
}

func (e epochInsertConflictError) Error() string {
	return e.cause.Error()
}

func (e epochInsertConflictError) Unwrap() error {
	return e.cause
}

// EpochStart is what opening a new Agent Service epoch did.
type EpochStart struct {
	InterruptedRunIDs []string `json:"interrupted_run_ids"`
	// WaitingContextKeys names the Contexts with a queued Run or Message steer,
	// which the new process takes up at once.
	WaitingContextKeys []string `json:"waiting_context_keys"`
}

var interruptedTerminal = json.RawMessage(`{"type":"failed","error":"process_interrupted","failure":{"code":"interrupted"}}`)

// StartEpoch opens the epoch of a newly started Agent Service process. Only
// one process runs against a database, so a Run still running under an
// earlier epoch has lost its process: it ends as interrupted and its native
// questions expire. Queued Runs stay queued. A steer that waited for an
// interrupted Run becomes a queued Run when it is a Message; any other steer
// is settled as uncertain. The Codex thread stays on the Context, so the next
// Run resumes it. No Computer is connected to the new process yet, so every
// Computer is offline until it connects again.
//
// Concurrent callers serialize in PostgreSQL on a transaction-scoped advisory
// lock acquired before any table snapshot or row lock so distinct epochs
// transition in strict order without hitting the singleton unique index,
// same-epoch retries observe the active row idempotently without disturbing
// live Computers or steers, and an aborted holder immediately releases waiters.
// If an uncoordinated writer still races the singleton insert, only the exact
// singleton epoch unique violation rolls back and retries within a small bound
// before returning ErrConflict.
func (s *Service) StartEpoch(ctx context.Context, epoch string) (EpochStart, error) {
	if !validEpoch(epoch) {
		return EpochStart{}, ErrInvalid
	}
	var lastConflict error
	for attempt := range maxStartEpochConflictAttempts {
		if attempt > 0 && ctx.Err() != nil {
			return EpochStart{}, ctx.Err()
		}
		result, alreadyActive, afterCommit, err := s.startEpochOnce(ctx, epoch)
		var conflict epochInsertConflictError
		if errors.As(err, &conflict) {
			lastConflict = conflict.cause
			continue
		}
		if err != nil {
			return EpochStart{}, err
		}
		slog.InfoContext(ctx, "agent_service.epoch_started", "epoch", epoch,
			"interrupted_runs", len(result.InterruptedRunIDs),
			"waiting_contexts", len(result.WaitingContextKeys),
			"already_active", alreadyActive)
		if !alreadyActive {
			for _, after := range afterCommit {
				after()
			}
			s.notifyAgentWorkReconcile(ctx)
		}
		return result, nil
	}
	return EpochStart{}, fmt.Errorf("concurrent agent service epoch start: %w: %w", ErrConflict, lastConflict)
}

func (s *Service) startEpochOnce(ctx context.Context, epoch string) (EpochStart, bool, []func(), error) {
	var alreadyActive bool
	var afterCommit []func()
	result, err := executeTx(ctx, s, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (EpochStart, error) {
		var interruptedEvents []InterruptedRunEvent
		// Acquire the epoch-transition advisory lock before any snapshot or row
		// lock so concurrent starts serialize cleanly without deadlock cycles.
		if err := queries.AcquireAgentRuntimeAdvisoryLock(ctx, agentServiceEpochLockKey); err != nil {
			return EpochStart{}, err
		}
		// Deleting a differing epoch waits for every write that still holds it.
		epochState, err := queries.GetInterruptionEpochStart(ctx, epoch)
		if err != nil {
			return EpochStart{}, err
		}
		if epochState.AlreadyActive {
			waiting, err := queries.ListAgentContextsWithQueuedWork(ctx)
			if err != nil {
				return EpochStart{}, err
			}
			alreadyActive = true
			return EpochStart{
				InterruptedRunIDs:  []string{},
				WaitingContextKeys: append([]string{}, waiting...),
			}, nil
		}
		offline, err := markLocalComputersOffline(ctx, queries)
		if err != nil {
			return EpochStart{}, err
		}
		if err := queries.InsertAgentServiceEpoch(ctx, epoch); err != nil {
			if pgutil.IsUniqueViolation(err, agentServiceEpochsSingleConstraint, agentServiceEpochsPkeyConstraint) {
				return EpochStart{}, epochInsertConflictError{cause: err}
			}
			return EpochStart{}, err
		}
		contextKeys, err := queries.LockAgentContextsForEpochStart(ctx, epoch)
		if err != nil {
			return EpochStart{}, err
		}
		result := EpochStart{InterruptedRunIDs: []string{}, WaitingContextKeys: []string{}}
		for _, contextKey := range contextKeys {
			runIDs, err := queries.ListAgentContextRunsOfEarlierEpoch(ctx, store.ListAgentContextRunsOfEarlierEpochParams{
				ContextKey: contextKey, Epoch: epoch,
			})
			if err != nil {
				return EpochStart{}, err
			}
			preTimestamps := make(map[string]store.ListPreTerminateRunTimestampsRow, len(runIDs))
			if len(runIDs) > 0 {
				tsRows, tsErr := queries.ListPreTerminateRunTimestamps(ctx, runIDs)
				if tsErr != nil {
					return EpochStart{}, tsErr
				}
				for _, tsRow := range tsRows {
					preTimestamps[tsRow.RunID] = tsRow
				}
			}
			interrupted, err := TerminateLocalRuns(ctx, queries, runIDs, interruptedTerminal)
			if err != nil {
				return EpochStart{}, err
			}
			if len(interrupted) > 0 {
				owner, err := queries.GetAgentExecutionContext(ctx, contextKey)
				if err != nil {
					return EpochStart{}, err
				}
				for _, run := range interrupted {
					if err := expireRuntimeHumanInteractions(ctx, queries, run.RunID, owner.TenantID, owner.AgentActorID); err != nil {
						return EpochStart{}, err
					}
					result.InterruptedRunIDs = append(result.InterruptedRunIDs, run.RunID)
					// Delegated Tasks have their own recovery gate. Use the locked
					// execution context, never the Run's presentation kind.
					if owner.ContextKind == "alter_ego" {
						continue
					}
					ev := InterruptedRunEvent{
						PreviousEpochStart: epochState.StartedAt.Time,
						RunID:              run.RunID,
						ContextKey:         run.ContextKey,
						Terminal:           append(json.RawMessage(nil), interruptedTerminal...),
					}
					if ts, ok := preTimestamps[run.RunID]; ok {
						if ts.UpdatedAt.Valid {
							u := ts.UpdatedAt.Time.UTC()
							ev.PreTerminateUpdatedAt = &u
						}
						if ts.StartedAt.Valid {
							st := ts.StartedAt.Time.UTC()
							ev.StartedAt = &st
						}
						if ts.CreatedAt.Valid {
							cr := ts.CreatedAt.Time.UTC()
							ev.CreatedAt = &cr
						}
					}
					interruptedEvents = append(interruptedEvents, ev)
				}
			}
			if err := settleSteersOfInterruptedRuns(ctx, queries, contextKey); err != nil {
				return EpochStart{}, err
			}
		}
		if len(result.InterruptedRunIDs) == 0 && len(offline) > 0 {
			if err := queries.RetireIdleShutdownHints(ctx, offline); err != nil {
				return EpochStart{}, err
			}
		}
		waiting, err := queries.ListAgentContextsWithQueuedWork(ctx)
		if err != nil {
			return EpochStart{}, err
		}
		result.WaitingContextKeys = append(result.WaitingContextKeys, waiting...)
		// A later epoch only sees running work. Never commit an interrupted
		// terminal without its recovery decision, even partway through a batch.
		afterCommit, err = s.recordInterruptions(ctx, queries, interruptedEvents, true)
		if err != nil {
			return EpochStart{}, err
		}
		return result, nil
	})
	return result, alreadyActive, afterCommit, err
}

// settleSteersOfInterruptedRuns runs under the Context lock after its Runs of
// the earlier epoch ended. No process holds the steers any more.
func settleSteersOfInterruptedRuns(ctx context.Context, queries *store.Queries, contextKey string) error {
	steering, err := queries.ListAgentRuntimeSteeringInputs(ctx, contextKey)
	if err != nil {
		return err
	}
	if len(steering) == 0 {
		return nil
	}
	groups := make([]string, 0)
	groupRows := make(map[string][]store.AgentRuntimeInput)
	for _, row := range steering {
		if !row.SteerGroupID.Valid {
			return ErrConflict
		}
		groupID := row.SteerGroupID.String
		if _, exists := groupRows[groupID]; !exists {
			groups = append(groups, groupID)
		}
		groupRows[groupID] = append(groupRows[groupID], row)
	}
	uncertain, _ := canonicalJSON(map[string]any{"selected": "steer", "effective": "uncertain"})
	for _, groupID := range groups {
		rows := groupRows[groupID]
		trusted, err := trustedInboxSteerGroup(rows)
		if err != nil {
			return err
		}
		if trusted {
			// No member Room was locked, so the queued Run opens its status when
			// claimed.
			if _, err := enqueueSteerRows(ctx, queries, contextKey, groupID, rows, nil); err != nil {
				return err
			}
			continue
		}
		for _, row := range rows {
			changed, err := queries.SettleUncertainAgentRuntimeSteerInput(ctx, store.SettleUncertainAgentRuntimeSteerInputParams{
				SelectionResult: uncertain, ContextKey: contextKey,
				InputID: row.InputID, SteerGroupID: groupID,
			})
			if err != nil {
				return err
			}
			if changed != 1 {
				return ErrConflict
			}
		}
	}
	_, err = queries.BumpAgentExecutionContextStateRevision(ctx, contextKey)
	return err
}
