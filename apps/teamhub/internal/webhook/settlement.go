package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// SettleEndpointsTx cancels undelivered pending wakes and any linked running
// routine_runs (plus queued/running agent_local_runs) in canonical
// deadlock-free lock order (LockWebhookReceive ASC -> webhook_endpoints FOR
// UPDATE ASC -> LockRoomPendingWakes ASC -> Meta contexts ASC -> Local Runs ->
// routine_runs) before deleting webhook_endpoints rows. When lockReceive is
// false, callers must already hold LockWebhookReceive in ascending hookID order.
func SettleEndpointsTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	hookIDs []string,
	lockReceive bool,
	summary, cancelReason string,
) error {
	sortedHookIDs := normalizeSettlementHookIDs(hookIDs)
	if len(sortedHookIDs) == 0 {
		return nil
	}
	if lockReceive {
		for _, hookID := range sortedHookIDs {
			if err := queries.LockWebhookReceive(ctx, hookID); err != nil {
				return err
			}
		}
	}
	// Lock webhook_endpoints rows FOR UPDATE in ascending ID order BEFORE
	// scanning undelivered wakes or running routine_runs so any concurrent
	// webhook routing transaction holding FOR SHARE on the endpoint either
	// commits first (and its collaboration Room Run is seen and canceled below)
	// or waits until after commit/deletion and fails closed with ErrWebhookRevoked.
	if _, err := queries.LockWebhookEndpointsForUpdate(ctx, sortedHookIDs); err != nil {
		return err
	}
	roomIDs, err := queries.ListUndeliveredWakeRoomIDsForWebhookEndpoints(ctx, sortedHookIDs)
	if err != nil {
		return err
	}
	for _, roomID := range roomIDs {
		if err := queries.LockRoomPendingWakes(ctx, roomID); err != nil {
			return err
		}
	}
	if err := queries.CancelUndeliveredWakesForWebhookEndpoints(ctx, store.CancelUndeliveredWakesForWebhookEndpointsParams{
		WebhookEndpointIds: sortedHookIDs,
		Summary:            summary,
	}); err != nil {
		return err
	}
	runningRuns, err := queries.ListRunningRoutineRunsForWebhookEndpoints(ctx, sortedHookIDs)
	if err != nil || len(runningRuns) == 0 {
		return err
	}
	contextSet := make(map[string]struct{}, len(runningRuns))
	for _, run := range runningRuns {
		keys, kerr := queries.ListMetaContextKeysForRoutineCancel(ctx, store.ListMetaContextKeysForRoutineCancelParams{
			TenantID:     run.TenantID,
			RunSessionID: run.RunSessionID,
			MessageID:    run.MessageID,
			RoutineRunID: pgtype.Text{String: run.ID, Valid: true},
		})
		if kerr != nil {
			return kerr
		}
		for _, k := range keys {
			contextSet[k] = struct{}{}
		}
	}
	if len(contextSet) > 0 {
		sortedKeys := make([]string, 0, len(contextSet))
		for k := range contextSet {
			sortedKeys = append(sortedKeys, k)
		}
		sort.Strings(sortedKeys)
		if _, lockCtxErr := queries.LockAgentExecutionContextsForUpdate(ctx, sortedKeys); lockCtxErr != nil {
			return lockCtxErr
		}
	}
	nowTS := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
	canceledTerminal, _ := json.Marshal(struct {
		Type   string `json:"type"`
		Reason string `json:"reason"`
	}{Type: "canceled", Reason: cancelReason})
	for _, run := range runningRuns {
		if run.MessageID.Valid && strings.TrimSpace(run.MessageID.String) != "" {
			if _, cerr := queries.CancelRoutineMessageForRoomAgents(ctx, store.CancelRoutineMessageForRoomAgentsParams{
				MessageID: run.MessageID.String,
				TenantID:  run.TenantID,
			}); cerr != nil {
				return cerr
			}
		}
		if _, cerr := queries.CancelRoutineRunMessagesForRoomAgents(ctx, store.CancelRoutineRunMessagesForRoomAgentsParams{
			RoutineRunID: run.ID,
			TenantID:     run.TenantID,
		}); cerr != nil {
			return cerr
		}
		localRun, lerr := queries.GetRoutineRunActiveLocalRun(ctx, store.GetRoutineRunActiveLocalRunParams{
			TenantID:     run.TenantID,
			RunSessionID: run.RunSessionID,
			MessageID:    run.MessageID,
			RoutineRunID: pgtype.Text{String: run.ID, Valid: true},
		})
		if lerr != nil && !errors.Is(lerr, pgx.ErrNoRows) {
			return lerr
		}
		if lerr == nil {
			lockedLocal, lockErr := queries.LockRoutineLocalRunForUpdate(ctx, store.LockRoutineLocalRunForUpdateParams{
				RunID:      localRun.RunID,
				ContextKey: localRun.ContextKey,
			})
			if lockErr != nil && !errors.Is(lockErr, pgx.ErrNoRows) {
				return lockErr
			}
			if lockErr == nil {
				switch lockedLocal.Status {
				case "queued":
					if _, cerr := queries.CancelRoutineQueuedLocalRun(ctx, store.CancelRoutineQueuedLocalRunParams{
						Terminal:   canceledTerminal,
						RunID:      lockedLocal.RunID,
						ContextKey: lockedLocal.ContextKey,
					}); cerr != nil {
						return cerr
					}
					if _, cerr := queries.CancelRoutineQueuedRunInputs(ctx, store.CancelRoutineQueuedRunInputsParams{
						ContextKey: lockedLocal.ContextKey,
						RunID:      lockedLocal.RunID,
					}); cerr != nil {
						return cerr
					}
				case "running":
					if _, uerr := tx.Exec(ctx, `UPDATE agent_local_runs SET cancellation_requested = true, updated_at = clock_timestamp() WHERE run_id = $1 AND context_key = $2 AND status = 'running'`, lockedLocal.RunID, lockedLocal.ContextKey); uerr != nil {
						return uerr
					}
					if _, merr := queries.MarkRoutineRunCancellationRequested(ctx, store.MarkRoutineRunCancellationRequestedParams{
						RequestedAt: nowTS,
						Summary:     summary,
						ID:          run.ID,
						RoutineID:   run.RoutineID,
						TenantID:    run.TenantID,
					}); merr != nil && !errors.Is(merr, pgx.ErrNoRows) {
						return merr
					}
					continue
				}
			}
		}
		terminalParams := store.UpdateRoutineRunTerminalParams{
			Status:       "canceled",
			FinishedAt:   nowTS,
			Summary:      summary,
			ErrorMessage: "",
			ID:           run.ID,
			RoutineID:    run.RoutineID,
			TenantID:     run.TenantID,
		}
		if _, terr := queries.UpdateRoutineRunTerminal(ctx, terminalParams); terr != nil && !errors.Is(terr, pgx.ErrNoRows) {
			return terr
		}
	}
	return nil
}
