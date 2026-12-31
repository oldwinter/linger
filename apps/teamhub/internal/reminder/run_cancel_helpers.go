package reminder

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func collectRoutineRunMessageIDsTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	run store.RoutineRun,
) ([]string, error) {
	seen := make(map[string]struct{}, 4)
	out := make([]string, 0, 4)
	add := func(id string) {
		trimmed := strings.TrimSpace(id)
		if trimmed == "" {
			return
		}
		if _, exists := seen[trimmed]; exists {
			return
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	if run.MessageID.Valid {
		add(run.MessageID.String)
	}
	extra, err := queries.ListRoutineRunMessageIDs(ctx, store.ListRoutineRunMessageIDsParams{
		RoutineRunID: run.ID,
		TenantID:     tenantID,
	})
	if err != nil {
		return nil, err
	}
	for _, id := range extra {
		add(id)
	}
	return out, nil
}

func withdrawPreLocalRunRoutineMessagesTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	messageIDs []string,
	lockedContexts []store.LockAgentExecutionContextsForUpdateRow,
) error {
	for _, messageID := range messageIDs {
		if err := withdrawPreLocalRunRoutineMessageTx(ctx, queries, tenantID, messageID, lockedContexts); err != nil {
			return err
		}
	}
	return nil
}

func withdrawPreLocalRunRoutineMessageTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, messageID string,
	lockedContexts []store.LockAgentExecutionContextsForUpdateRow,
) error {
	var withdrawn int64
	for _, ctxRow := range lockedContexts {
		inputs, err := queries.ListRoutineMessageInputsInContext(ctx, store.ListRoutineMessageInputsInContextParams{
			ContextKey: ctxRow.ContextKey,
			MessageID:  messageID,
		})
		if err != nil {
			return err
		}
		contextChanged := false
		for _, inp := range inputs {
			if inp.InputStatus == "steering" || inp.LinkedRunStatus == "running" {
				return fmt.Errorf("%w: routine message is already executing", ErrConflict)
			}
			if inp.InputStatus == "handled" {
				changed, err := cancelHandledRoutineInputTx(ctx, queries, ctxRow.ContextKey, inp.InputID)
				if err != nil {
					return err
				}
				if changed > 0 {
					withdrawn += changed
					contextChanged = true
				}
			}
		}
		if contextChanged {
			if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, ctxRow.ContextKey); err != nil {
				return err
			}
		}
	}
	canceledAgents, err := queries.CancelRoutineMessageForRoomAgents(ctx, store.CancelRoutineMessageForRoomAgentsParams{
		MessageID: messageID,
		TenantID:  tenantID,
	})
	if err != nil {
		return err
	}
	if canceledAgents == 0 && withdrawn == 0 {
		hasCancellation, err := queries.RoutineRunMessageCancellationExists(ctx, store.RoutineRunMessageCancellationExistsParams{
			MessageID: messageID,
			TenantID:  tenantID,
		})
		if err != nil {
			return err
		}
		if !hasCancellation {
			return fmt.Errorf("%w: routine trigger message has no pending input or cancellation record", ErrConflict)
		}
	}
	if withdrawn > 0 {
		if err := revokeWithdrawnRoutineMessageReferencesTx(ctx, queries, tenantID, messageID); err != nil {
			return err
		}
	}
	return nil
}

func revokeWithdrawnRoutineMessageReferencesTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, messageID string,
) error {
	roomID, err := queries.GetMessageRoomIDByID(ctx, store.GetMessageRoomIDByIDParams{
		ID:       messageID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	visible, err := queries.VisibleReplyTarget(ctx, store.VisibleReplyTargetParams{
		TenantID:  tenantID,
		RoomID:    roomID,
		MessageID: messageID,
	})
	if err != nil {
		return err
	}
	if visible {
		return nil
	}
	return queries.RemoveWithdrawnMessageReferences(ctx, store.RemoveWithdrawnMessageReferencesParams{
		TenantID:  tenantID,
		RoomID:    roomID,
		MessageID: messageID,
	})
}

func removeRoutineMessageReferencesTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, messageID string,
) error {
	roomID, err := queries.GetMessageRoomIDByID(ctx, store.GetMessageRoomIDByIDParams{
		ID:       messageID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return queries.RemoveWithdrawnMessageReferences(ctx, store.RemoveWithdrawnMessageReferencesParams{
		TenantID:  tenantID,
		RoomID:    roomID,
		MessageID: messageID,
	})
}

func cancelHandledRoutineInputTx(ctx context.Context, queries *store.Queries, contextKey, inputID string) (int64, error) {
	markParams := store.MarkQueuedInboxInputCanceledParams{
		ContextKey: contextKey,
		InputID:    inputID,
	}
	changed, err := queries.MarkQueuedInboxInputCanceled(ctx, markParams)
	if err != nil || changed == 0 {
		return changed, err
	}
	deleteParams := store.DeleteAgentLocalRunInputByMessageParams{
		ContextKey: contextKey,
		InputID:    inputID,
	}
	_, err = queries.DeleteAgentLocalRunInputByMessage(ctx, deleteParams)
	return changed, err
}

func cancelQueuedLocalRunForRoutineTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	messageIDs []string,
	lockedContexts []store.LockAgentExecutionContextsForUpdateRow,
	localRun store.GetRoutineRunActiveLocalRunRow,
) error {
	queuedTerminal := []byte(`{"type":"canceled","reason":"routine_run_canceled"}`)
	var (
		withdrawnInputs int64
		terminatedRuns  int64
	)
	bumpedContexts := make(map[string]struct{}, len(lockedContexts)+1)
	if len(messageIDs) > 0 {
		// Collect every context we need to inspect (always including localRun.ContextKey).
		ctxKeys := make([]string, 0, len(lockedContexts)+1)
		seenCtx := make(map[string]struct{}, len(lockedContexts)+1)
		for _, c := range lockedContexts {
			if _, ok := seenCtx[c.ContextKey]; !ok {
				seenCtx[c.ContextKey] = struct{}{}
				ctxKeys = append(ctxKeys, c.ContextKey)
			}
		}
		if _, ok := seenCtx[localRun.ContextKey]; !ok {
			ctxKeys = append(ctxKeys, localRun.ContextKey)
		}

		// Also find any sibling queued local runs linked to folded messages of this
		// routine run so cancellation atomically cancels every queued local run.
		linkedRuns, err := queries.ListLocalRunsForRoutineMessages(ctx, store.ListLocalRunsForRoutineMessagesParams{
			TenantID:   tenantID,
			MessageIds: messageIDs,
		})
		if err != nil {
			return err
		}
		for _, msgID := range messageIDs {
			var msgWithdrawn int64
			for _, ctxKey := range ctxKeys {
				inputs, err := queries.ListRoutineMessageInputsInContext(ctx, store.ListRoutineMessageInputsInContextParams{
					ContextKey: ctxKey,
					MessageID:  msgID,
				})
				if err != nil {
					return err
				}
				for _, inp := range inputs {
					if inp.InputStatus == "steering" || inp.LinkedRunStatus == "running" {
						return fmt.Errorf("%w: routine run already transitioned to running", ErrConflict)
					}
					if inp.InputStatus == "handled" && (inp.LinkedRunID == "" || inp.LinkedRunStatus == "queued") {
						changed, err := cancelHandledRoutineInputTx(ctx, queries, ctxKey, inp.InputID)
						if err != nil {
							return err
						}
						if changed > 0 {
							msgWithdrawn += changed
							withdrawnInputs += changed
							bumpedContexts[ctxKey] = struct{}{}
						}
					}
				}
			}
			if _, err := queries.CancelRoutineMessageForRoomAgents(ctx, store.CancelRoutineMessageForRoomAgentsParams{
				MessageID: msgID,
				TenantID:  tenantID,
			}); err != nil {
				return err
			}
			if msgWithdrawn > 0 {
				if err := revokeWithdrawnRoutineMessageReferencesTx(ctx, queries, tenantID, msgID); err != nil {
					return err
				}
			}
		}

		candidateRuns := make([]struct{ runID, contextKey string }, 0, len(linkedRuns)+1)
		seenRun := make(map[string]struct{}, len(linkedRuns)+1)
		addCandidate := func(runID, contextKey string) {
			if _, ok := seenRun[runID]; ok {
				return
			}
			seenRun[runID] = struct{}{}
			candidateRuns = append(candidateRuns, struct{ runID, contextKey string }{runID: runID, contextKey: contextKey})
		}
		addCandidate(localRun.RunID, localRun.ContextKey)
		for _, lr := range linkedRuns {
			if lr.Status == "queued" {
				addCandidate(lr.RunID, lr.ContextKey)
			}
		}
		for _, cand := range candidateRuns {
			if cand.runID != localRun.RunID {
				lockedSibling, foundSibling, lockErr := lockRoutineLocalRunTx(ctx, queries, store.GetRoutineRunActiveLocalRunRow{
					RunID:      cand.runID,
					ContextKey: cand.contextKey,
				})
				if lockErr != nil {
					return lockErr
				}
				if !foundSibling || lockedSibling.Status != "queued" {
					continue
				}
			}
			remaining, err := queries.CountAgentLocalRunInputs(ctx, cand.runID)
			if err != nil {
				return err
			}
			if remaining == 0 {
				rows, err := queries.CancelRoutineQueuedLocalRun(ctx, store.CancelRoutineQueuedLocalRunParams{
					Terminal:   queuedTerminal,
					RunID:      cand.runID,
					ContextKey: cand.contextKey,
				})
				if err != nil {
					return err
				}
				terminatedRuns += rows
				bumpedContexts[cand.contextKey] = struct{}{}
			}
		}
	} else {
		rows, err := queries.CancelRoutineQueuedLocalRun(ctx, store.CancelRoutineQueuedLocalRunParams{
			Terminal:   queuedTerminal,
			RunID:      localRun.RunID,
			ContextKey: localRun.ContextKey,
		})
		if err != nil {
			return err
		}
		if rows != 1 {
			return fmt.Errorf("%w: queued local run was no longer cancelable", ErrConflict)
		}
		terminatedRuns = rows
		bumpedContexts[localRun.ContextKey] = struct{}{}
		runInputs, err := queries.ListAgentLocalRunInputs(ctx, localRun.RunID)
		if err != nil {
			return err
		}
		if _, err := queries.CancelRoutineQueuedRunInputs(ctx, store.CancelRoutineQueuedRunInputsParams{
			ContextKey: localRun.ContextKey,
			RunID:      localRun.RunID,
		}); err != nil {
			return err
		}
		seenRunMsg := make(map[string]struct{}, len(runInputs))
		for _, inp := range runInputs {
			if inp.SourceKind != "inbox" || !inp.SourceMessageID.Valid {
				continue
			}
			msgID := strings.TrimSpace(inp.SourceMessageID.String)
			if msgID == "" {
				continue
			}
			if _, ok := seenRunMsg[msgID]; ok {
				continue
			}
			seenRunMsg[msgID] = struct{}{}
			if err := removeRoutineMessageReferencesTx(ctx, queries, tenantID, msgID); err != nil {
				return err
			}
		}
	}
	if withdrawnInputs == 0 && terminatedRuns == 0 {
		return fmt.Errorf("%w: queued routine input could not be withdrawn", ErrConflict)
	}
	if _, ok := bumpedContexts[localRun.ContextKey]; !ok {
		bumpedContexts[localRun.ContextKey] = struct{}{}
	}
	for ctxKey := range bumpedContexts {
		if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, ctxKey); err != nil {
			return err
		}
	}
	return nil
}
