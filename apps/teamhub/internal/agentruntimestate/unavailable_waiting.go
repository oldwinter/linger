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

const (
	maxUnavailableWaitingMinWaitMs = 86_400_000
	maxAllowedInputIDs             = 10_000
)

// GetWorkStateSnapshot reads a Context's pending work, next claimable Run,
// unsettled message steers, max input_sequence, and exact visible waiting
// input_ids inside one REPEATABLE READ read-only PostgreSQL snapshot.
func (s *Service) GetWorkStateSnapshot(ctx context.Context, contextKey string) (WorkStateSnapshot, error) {
	if _, err := DecodeContextKey(contextKey); err != nil {
		return WorkStateSnapshot{}, ErrInvalid
	}
	if s == nil || s.pool == nil {
		return WorkStateSnapshot{}, ErrInvalid
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return WorkStateSnapshot{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if _, err := queries.GetAgentExecutionContext(ctx, contextKey); isNoRows(err) {
		return WorkStateSnapshot{}, ErrNotFound
	} else if err != nil {
		return WorkStateSnapshot{}, err
	}
	pending, err := queries.AgentRuntimeContextHasPendingWork(ctx, contextKey)
	if err != nil {
		return WorkStateSnapshot{}, err
	}
	var preview *QueuedRunPreview
	runID, err := queries.NextClaimableAgentLocalRunID(ctx, contextKey)
	if err != nil && !isNoRows(err) {
		return WorkStateSnapshot{}, err
	}
	if err == nil {
		inputs, err := queries.ListAgentLocalRunInputs(ctx, runID)
		if err != nil {
			return WorkStateSnapshot{}, err
		}
		provenance, err := runtimeStatusProvenance(inputs)
		if err != nil {
			return WorkStateSnapshot{}, err
		}
		sourceIDs := provenance.SourceInboxIDs
		if sourceIDs == nil {
			sourceIDs = []string{}
		}
		preview = &QueuedRunPreview{RunID: runID, InitialSourceIDs: sourceIDs}
	}
	steerRows, err := queries.ListAgentContextMessageSteers(ctx, contextKey)
	if err != nil {
		return WorkStateSnapshot{}, err
	}
	steers := make([]StoredRuntimeInput, 0, len(steerRows))
	for _, row := range steerRows {
		steer, err := storedInputFromRow(row)
		if err != nil {
			return WorkStateSnapshot{}, err
		}
		steers = append(steers, steer)
	}
	maxSeq, err := queries.MaxWaitingAgentContextInputSequence(ctx, contextKey)
	if err != nil {
		return WorkStateSnapshot{}, err
	}
	waitingIDs, err := queries.ListWaitingAgentContextInputIDs(ctx, contextKey)
	if err != nil {
		return WorkStateSnapshot{}, err
	}
	if waitingIDs == nil {
		waitingIDs = []string{}
	}
	return WorkStateSnapshot{
		HasPendingWork:   pending,
		NextQueuedRun:    preview,
		MessageSteers:    steers,
		MaxInputSequence: maxSeq,
		WaitingInputIDs:  waitingIDs,
	}, nil
}

// MaxWaitingInputSequence returns the authoritative maximum input_sequence
// across claimable queued Runs and unsettled steering inputs for contextKey
// (0 when no waiting inputs exist).
func (s *Service) MaxWaitingInputSequence(ctx context.Context, contextKey string) (int64, error) {
	if _, err := DecodeContextKey(contextKey); err != nil {
		return 0, ErrInvalid
	}
	if s == nil || s.pool == nil {
		return 0, ErrInvalid
	}
	queries := store.New(s.pool)
	if _, err := queries.GetAgentExecutionContext(ctx, contextKey); isNoRows(err) {
		return 0, ErrNotFound
	} else if err != nil {
		return 0, err
	}
	return queries.MaxWaitingAgentContextInputSequence(ctx, contextKey)
}

// FailUnavailableWaiting atomically settles aged queued Runs and orphaned steers
// for an Execution Context whose target Runtime remained unavailable. All checks
// and mutations run inside one epoch-fenced PostgreSQL transaction using
// PostgreSQL's own clock_timestamp and optional max_input_sequence upper bound,
// transitioning expired queued Runs directly from queued to failed (never
// through running) and optionally suspending the Context only when zero waiting
// work remains.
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
	if input.MaxInputSequence != nil && *input.MaxInputSequence < 0 {
		return FailUnavailableWaitingResult{}, ErrInvalid
	}
	var allowedSet map[string]struct{}
	if input.AllowedInputIDs != nil {
		if len(input.AllowedInputIDs) > maxAllowedInputIDs || hasDuplicateOrBlank(input.AllowedInputIDs) {
			return FailUnavailableWaitingResult{}, ErrInvalid
		}
		allowedSet = make(map[string]struct{}, len(input.AllowedInputIDs))
		for _, id := range input.AllowedInputIDs {
			if utf8.RuneCountInString(id) > 256 {
				return FailUnavailableWaitingResult{}, ErrInvalid
			}
			allowedSet[id] = struct{}{}
		}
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
		// Pre-read source inbox hints without locking before locking the Context
		// so lockInboxContext acquires Task and Room membership locks in
		// canonical order before the Context row lock and any input row locks.
		inboxHints, preLockedInboxes, err := collectUnavailableWaitingInboxHints(ctx, queries, input.ContextKey)
		if err != nil {
			return FailUnavailableWaitingResult{}, err
		}
		contextRow, authority, err := lockInboxContext(ctx, queries, input.ContextKey, inboxHints, false)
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
		statusOpenedByRunID := make(map[string]bool, len(lockedRuns))
		lockedRunIDs := make([]string, 0, len(lockedRuns))
		for _, run := range lockedRuns {
			lockedRunIDs = append(lockedRunIDs, run.RunID)
			hasVisibility := contextRow.ContextKind != "meta" || run.VisibilityKind != ""
			statusOpenedByRunID[run.RunID] = run.StatusRoomID != "" && hasVisibility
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
				if input.MaxInputSequence != nil && row.MaxInputSequence > *input.MaxInputSequence {
					sawFreshWork = true
					continue
				}
				if allowedSet != nil {
					if len(row.InputIds) == 0 || !allInputIDsAllowed(row.InputIds, allowedSet) {
						sawFreshWork = true
						continue
					}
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
					if input.MaxInputSequence != nil && row.InputSequence > *input.MaxInputSequence {
						groupFresh = true
						break
					}
					if allowedSet != nil {
						if _, ok := allowedSet[row.InputID]; !ok {
							groupFresh = true
							break
						}
					}
				}
				if groupFresh {
					sawFreshWork = true
					continue
				}
				trusted, trustedErr := trustedInboxSteerGroup(groupRows)
				if trustedErr == nil && trusted && groupRows[0].SteerGroupID.Valid && groupRows[0].SteerGroupID.String != "" {
					if !steerGroupInboxesPreLocked(groupRows, preLockedInboxes) {
						sawFreshWork = true
						continue
					}
					runID, err := enqueueSteerRows(ctx, queries, input.ContextKey, groupRows[0].SteerGroupID.String, groupRows, authority.memberRooms)
					if err != nil {
						return FailUnavailableWaitingResult{}, err
					}
					eligibleRunIDs = append(eligibleRunIDs, runID)
					statusOpenedByRunID[runID] = true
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
			if statusOpenedByRunID[runID] {
				continue
			}
			if err := openUnavailableRunStatus(ctx, queries, contextRow, runID, authority.memberRooms); err != nil {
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
		var retryAfterMs *int64
		if summary.WaitingCount > 0 && summary.EarliestLatestAt.Valid && input.MaxInputSequence == nil && input.AllowedInputIDs == nil {
			eligible := summary.EarliestLatestAt.Time.UTC().Add(minWait)
			nextEligibleAt = &eligible
			remaining := eligible.Sub(summary.NowAt.Time.UTC())
			ms := int64(0)
			if remaining > 0 {
				ms = int64((remaining + time.Millisecond - 1) / time.Millisecond)
			}
			retryAfterMs = &ms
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
			RetryAfterMs:          retryAfterMs,
			Suspended:             suspended,
			Context:               &converted,
		}, nil
	})
	if err == nil && settledActorID != "" {
		s.notifyAgentLocalWorkSettled(ctx, settledTenantID, settledActorID)
	}
	return result, err
}

func collectUnavailableWaitingInboxHints(
	ctx context.Context,
	queries *store.Queries,
	contextKey string,
) ([]string, map[string]struct{}, error) {
	var inboxIDs []string
	seen := make(map[string]struct{})
	appendInbox := func(inboxID string) {
		if inboxID == "" {
			return
		}
		if _, ok := seen[inboxID]; ok {
			return
		}
		seen[inboxID] = struct{}{}
		inboxIDs = append(inboxIDs, inboxID)
	}
	appendPayloadInboxes := func(sourceInboxID string, rawPayload []byte) {
		appendInbox(sourceInboxID)
		if len(rawPayload) == 0 {
			return
		}
		var payload struct {
			SourceInboxIDs []string `json:"sourceInboxIds"`
		}
		if json.Unmarshal(rawPayload, &payload) == nil {
			for _, id := range payload.SourceInboxIDs {
				appendInbox(id)
			}
		}
	}
	// Unlocked hint query: taking FOR UPDATE on agent_runtime_inputs before
	// lockInboxContext would invert the lock order against EnqueueSteer.
	steers, err := queries.ListAgentRuntimeSteerInputsAuthorityHint(ctx, store.ListAgentRuntimeSteerInputsAuthorityHintParams{
		ContextKey:   contextKey,
		SteerGroupID: "",
	})
	if err != nil {
		return nil, nil, err
	}
	for _, row := range steers {
		appendPayloadInboxes(row.SourceInboxID.String, row.Payload)
	}
	queuedHints, err := queries.ListQueuedAgentLocalRunSourceInboxHints(ctx, contextKey)
	if err != nil {
		return nil, nil, err
	}
	for _, hint := range queuedHints {
		appendPayloadInboxes(hint.SourceInboxID.String, hint.Payload)
	}
	return inboxIDs, seen, nil
}

func allInputIDsAllowed(inputIDs []string, allowed map[string]struct{}) bool {
	for _, id := range inputIDs {
		if _, ok := allowed[id]; !ok {
			return false
		}
	}
	return true
}

func steerGroupInboxesPreLocked(rows []store.AgentRuntimeInput, preLocked map[string]struct{}) bool {
	for _, row := range rows {
		if row.SourceInboxID.Valid && row.SourceInboxID.String != "" {
			if _, ok := preLocked[row.SourceInboxID.String]; !ok {
				return false
			}
		}
		if len(row.Payload) == 0 {
			continue
		}
		var payload struct {
			SourceInboxIDs []string `json:"sourceInboxIds"`
		}
		if json.Unmarshal(row.Payload, &payload) == nil {
			for _, id := range payload.SourceInboxIDs {
				if id != "" {
					if _, ok := preLocked[id]; !ok {
						return false
					}
				}
			}
		}
	}
	return true
}

func openUnavailableRunStatus(
	ctx context.Context,
	queries *store.Queries,
	contextRow contextRecord,
	runID string,
	memberRooms map[string]bool,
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
	visibility, err := resolveInputsVisibility(ctx, queries, contextRow, runInputIDsFromLocalRows(inputs))
	if err != nil {
		return err
	}
	_, err = openRunStatus(ctx, queries, contextRow, runID, memberRooms, provenance.SourceInboxIDs, visibility)
	if errors.Is(err, ErrInvalid) || errors.Is(err, ErrConflict) || errors.Is(err, ErrFenced) {
		return nil
	}
	return err
}
