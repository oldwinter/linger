package agentruntimestate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const maxUnavailableWaitingMinWaitMs = 86_400_000

// FailUnavailableWaiting atomically settles aged queued Runs and orphaned steers
// for an Execution Context whose target Runtime remained unavailable. All checks
// and mutations run inside one epoch-fenced PostgreSQL transaction using
// PostgreSQL's own clock_timestamp, transitioning expired queued Runs directly
// from queued to failed (never through running) and optionally suspending the
// Context only when zero waiting work remains.
func (s *Service) FailUnavailableWaiting(
	ctx context.Context,
	input FailUnavailableWaitingInput,
) (FailUnavailableWaitingResult, error) {
	if _, err := DecodeContextKey(input.ContextKey); err != nil {
		return FailUnavailableWaitingResult{}, ErrInvalid
	}
	if input.MinWaitMs < 0 || input.MinWaitMs > maxUnavailableWaitingMinWaitMs {
		return FailUnavailableWaitingResult{}, ErrInvalid
	}
	errorSummary := strings.TrimSpace(input.Error)
	if errorSummary == "" || utf8.RuneCountInString(errorSummary) > 1000 {
		return FailUnavailableWaitingResult{}, ErrInvalid
	}
	trimmedFailure := bytes.TrimSpace(input.Failure)
	if len(trimmedFailure) == 0 || bytes.Equal(trimmedFailure, []byte("null")) {
		return FailUnavailableWaitingResult{}, ErrInvalid
	}
	terminalJSON, err := canonicalJSON(map[string]any{
		"type":    "failed",
		"error":   boundedRuntimeStatusReason(errorSummary),
		"failure": json.RawMessage(trimmedFailure),
	})
	if err != nil {
		return FailUnavailableWaitingResult{}, ErrInvalid
	}
	stop, err := runStopFromTerminal(terminalJSON)
	if err != nil || stop.status != "failed" || stop.failure == nil {
		return FailUnavailableWaitingResult{}, ErrInvalid
	}

	var settledTenantID, settledActorID string
	result, err := executeEpochTx(ctx, s, input.Epoch, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (FailUnavailableWaitingResult, error) {
		contextRow, err := lockContext(ctx, queries, input.ContextKey)
		if err != nil {
			return FailUnavailableWaitingResult{}, err
		}
		if contextRow.TerminalReason.Valid {
			return FailUnavailableWaitingResult{}, ErrConflict
		}
		if _, err := queries.GetRunningAgentLocalRun(ctx, input.ContextKey); err == nil {
			summary, sumErr := queries.SummarizeAgentContextWaitingWork(ctx, input.ContextKey)
			if sumErr != nil {
				return FailUnavailableWaitingResult{}, sumErr
			}
			converted, convErr := contextFromRow(ctx, queries, contextRow)
			if convErr != nil {
				return FailUnavailableWaitingResult{}, convErr
			}
			return FailUnavailableWaitingResult{
				SkippedRunning:        true,
				FailedRunIDs:          []string{},
				SettledSteerCount:     0,
				RemainingWaitingCount: int(summary.WaitingCount),
				Suspended:             false,
				Context:               &converted,
			}, nil
		} else if !isNoRows(err) {
			return FailUnavailableWaitingResult{}, err
		}

		pgNow, err := queries.AgentRuntimeDatabaseNow(ctx)
		if err != nil {
			return FailUnavailableWaitingResult{}, err
		}
		minWait := time.Duration(input.MinWaitMs) * time.Millisecond
		cutoff := pgNow.Time.UTC().Add(-minWait)

		lockedRuns, err := queries.LockQueuedAgentLocalRunsForContext(ctx, input.ContextKey)
		if err != nil {
			return FailUnavailableWaitingResult{}, err
		}
		statusRoomByRunID := make(map[string]string, len(lockedRuns))
		lockedRunIDs := make([]string, 0, len(lockedRuns))
		for _, run := range lockedRuns {
			lockedRunIDs = append(lockedRunIDs, run.RunID)
			statusRoomByRunID[run.RunID] = run.StatusRoomID
		}

		eligibleRunIDs := make([]string, 0, len(lockedRunIDs))
		sawFreshWork := false
		if len(lockedRunIDs) > 0 {
			freshnessRows, err := queries.ListAgentLocalRunFreshnessByRunIDs(ctx, store.ListAgentLocalRunFreshnessByRunIDsParams{
				ContextKey: input.ContextKey,
				RunIds:     lockedRunIDs,
			})
			if err != nil {
				return FailUnavailableWaitingResult{}, err
			}
			for _, row := range freshnessRows {
				if row.LatestInputAt.Valid && row.LatestInputAt.Time.UTC().After(cutoff) {
					sawFreshWork = true
					continue
				}
				eligibleRunIDs = append(eligibleRunIDs, row.RunID)
			}
		}

		steeringRows, err := queries.ListAgentRuntimeSteeringInputs(ctx, input.ContextKey)
		if err != nil {
			return FailUnavailableWaitingResult{}, err
		}
		settledSteerCount := 0
		if len(steeringRows) > 0 {
			groupOrder := make([]string, 0, len(steeringRows))
			groups := make(map[string][]store.AgentRuntimeInput, len(steeringRows))
			for _, row := range steeringRows {
				groupKey := row.InputID
				if row.SteerGroupID.Valid && row.SteerGroupID.String != "" {
					groupKey = row.SteerGroupID.String
				}
				if _, exists := groups[groupKey]; !exists {
					groupOrder = append(groupOrder, groupKey)
				}
				groups[groupKey] = append(groups[groupKey], row)
			}
			discardSelection, _ := canonicalJSON(map[string]any{
				"selected": "discard",
				"reason":   "runtime_unavailable",
				"failure":  stop.failure,
			})
			for _, groupKey := range groupOrder {
				groupRows := groups[groupKey]
				groupFresh := false
				for _, row := range groupRows {
					if row.CreatedAt.Valid && row.CreatedAt.Time.UTC().After(cutoff) {
						groupFresh = true
						break
					}
				}
				if groupFresh {
					sawFreshWork = true
					continue
				}
				trusted, trustedErr := trustedInboxSteerGroup(groupRows)
				if trustedErr == nil && trusted && groupRows[0].SteerGroupID.Valid && groupRows[0].SteerGroupID.String != "" {
					runID, err := enqueueSteerRows(ctx, queries, input.ContextKey, groupRows[0].SteerGroupID.String, groupRows, nil)
					if err != nil {
						return FailUnavailableWaitingResult{}, err
					}
					eligibleRunIDs = append(eligibleRunIDs, runID)
					statusRoomByRunID[runID] = ""
					settledSteerCount += len(groupRows)
					continue
				}
				for _, row := range groupRows {
					changed, err := queries.SettleUnavailableAgentRuntimeSteerInput(ctx, store.SettleUnavailableAgentRuntimeSteerInputParams{
						SelectionResult: discardSelection,
						ContextKey:      input.ContextKey,
						InputID:         row.InputID,
					})
					if err != nil {
						return FailUnavailableWaitingResult{}, err
					}
					if changed != 1 {
						return FailUnavailableWaitingResult{}, ErrConflict
					}
					settledSteerCount++
				}
			}
		}

		for _, runID := range eligibleRunIDs {
			if statusRoomByRunID[runID] != "" {
				continue
			}
			if err := attachUnavailableRunStatusRoom(ctx, queries, contextRow, runID); err != nil {
				return FailUnavailableWaitingResult{}, err
			}
		}

		failedRunIDs := make([]string, 0, len(eligibleRunIDs))
		if len(eligibleRunIDs) > 0 {
			terminated, err := TerminateLocalRuns(ctx, queries, eligibleRunIDs, terminalJSON)
			if err != nil {
				return FailUnavailableWaitingResult{}, err
			}
			for _, run := range terminated {
				failedRunIDs = append(failedRunIDs, run.RunID)
			}
		} else if settledSteerCount > 0 {
			if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, input.ContextKey); err != nil {
				return FailUnavailableWaitingResult{}, err
			}
		}
		if len(failedRunIDs) > 0 || settledSteerCount > 0 {
			settledTenantID, settledActorID = contextRow.TenantID, contextRow.AgentActorID
		}

		if input.SuspendIfEmpty && !sawFreshWork {
			if _, err := queries.LockAgentExecutionContextForUpdate(ctx, input.ContextKey); err != nil {
				if isNoRows(err) {
					return FailUnavailableWaitingResult{}, ErrNotFound
				}
				return FailUnavailableWaitingResult{}, err
			}
		}
		summary, err := queries.SummarizeAgentContextWaitingWork(ctx, input.ContextKey)
		if err != nil {
			return FailUnavailableWaitingResult{}, err
		}

		suspended := false
		if input.SuspendIfEmpty && summary.WaitingCount == 0 {
			if _, err := queries.SuspendAgentExecutionContextIfActive(ctx, input.ContextKey); err != nil {
				return FailUnavailableWaitingResult{}, err
			}
			suspended = true
		}

		var nextEligibleAt *time.Time
		if summary.WaitingCount > 0 && summary.EarliestLatestAt.Valid {
			eligible := summary.EarliestLatestAt.Time.UTC().Add(minWait)
			nextEligibleAt = &eligible
		}

		finalRow, err := queries.GetAgentExecutionContext(ctx, input.ContextKey)
		if isNoRows(err) {
			return FailUnavailableWaitingResult{}, ErrNotFound
		}
		if err != nil {
			return FailUnavailableWaitingResult{}, err
		}
		converted, err := contextFromRow(ctx, queries, finalRow)
		if err != nil {
			return FailUnavailableWaitingResult{}, err
		}
		return FailUnavailableWaitingResult{
			SkippedRunning:        false,
			FailedRunIDs:          failedRunIDs,
			SettledSteerCount:     settledSteerCount,
			RemainingWaitingCount: int(summary.WaitingCount),
			NextEligibleAt:        nextEligibleAt,
			Suspended:             suspended,
			Context:               &converted,
		}, nil
	})
	if err == nil && settledActorID != "" {
		s.notifyAgentLocalWorkSettled(ctx, settledTenantID, settledActorID)
	}
	return result, err
}

func attachUnavailableRunStatusRoom(
	ctx context.Context,
	queries *store.Queries,
	contextRow contextRecord,
	runID string,
) error {
	inputs, err := queries.ListAgentLocalRunInputs(ctx, runID)
	if err != nil {
		return err
	}
	provenance, err := runtimeStatusProvenance(inputs)
	if err != nil {
		if errors.Is(err, ErrConflict) || errors.Is(err, ErrInvalid) {
			return nil
		}
		return err
	}
	roomID, memberRoomID, publishable, err := resolveRuntimeStatusRoom(ctx, queries, contextRow, provenance.SourceInboxIDs)
	if err != nil {
		if errors.Is(err, ErrInvalid) || errors.Is(err, ErrConflict) || errors.Is(err, ErrFenced) {
			return nil
		}
		return err
	}
	if !publishable || roomID == "" {
		return nil
	}
	if contextRow.RoomID.Valid && contextRow.RoomID.String != memberRoomID {
		return nil
	}
	_, err = queries.SetAgentRunStatusRoom(ctx, store.SetAgentRunStatusRoomParams{
		RunID:  runID,
		RoomID: roomID,
	})
	return err
}
