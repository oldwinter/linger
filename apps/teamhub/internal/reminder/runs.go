package reminder

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type routineRunInsert struct {
	Record                store.RoomReminder
	TriggerKind           string
	Status                string
	StartedAt             time.Time
	FinishedAt            *time.Time
	Summary               string
	ErrorMessage          string
	TriggerPayloadSummary string
	RunSessionID          string
	MessageID             string
}

func validateWorkItemForAuthorityTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
	workItemID *string,
) error {
	return validateReminderWorkItemTx(ctx, queries, authority.TenantID, authority.ActorID, workItemID)
}

func validateReminderWorkItemTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, callerActorID string,
	workItemID *string,
) error {
	if workItemID == nil || strings.TrimSpace(*workItemID) == "" {
		return nil
	}
	_, err := queries.ValidateReminderWorkItemInTenant(ctx, store.ValidateReminderWorkItemInTenantParams{
		WorkItemID:    strings.TrimSpace(*workItemID),
		TenantID:      tenantID,
		CallerActorID: callerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrWorkItemNotFound
	}
	return err
}

func validateRunsInRoomTx(ctx context.Context, queries *store.Queries, roomID, runsInMode string) error {
	if runsInMode != RunsInNewThread {
		return nil
	}
	room, err := queries.GetRoomByID(ctx, roomID)
	if err != nil {
		return notFound(err)
	}
	if room.ChannelKind.Valid {
		return fmt.Errorf("%w: runs_in_mode=new_thread is not supported in external Channel Rooms", ErrOrchestrationModeInvalid)
	}
	isThread, err := queries.IsThreadRoom(ctx, roomID)
	if err != nil {
		return err
	}
	if isThread {
		return fmt.Errorf("%w: runs_in_mode=new_thread is not supported inside a Thread Room", ErrOrchestrationModeInvalid)
	}
	return nil
}

func recordRoutineRunTx(ctx context.Context, queries *store.Queries, in routineRunInsert) (store.RoutineRun, error) {
	startedAt := in.StartedAt.UTC()
	if startedAt.IsZero() {
		startedAt = time.Now().UTC()
	}
	return queries.InsertRoutineRun(ctx, store.InsertRoutineRunParams{
		ID:                    ids.New("rrun"),
		TenantID:              in.Record.TenantID,
		RoomID:                in.Record.RoomID,
		RoutineID:             in.Record.ID,
		TriggerKind:           in.TriggerKind,
		Status:                in.Status,
		StartedAt:             requiredTimestamptz(startedAt),
		FinishedAt:            optionalTimestamptz(in.FinishedAt),
		Summary:               truncateRunText(in.Summary, maxRunSummaryRunes),
		ErrorMessage:          truncateRunText(in.ErrorMessage, maxRunErrorRunes),
		TriggerPayloadSummary: SanitizeTriggerPayloadSummary(in.TriggerPayloadSummary),
		RunSessionID:          optionalNonEmptyText(in.RunSessionID),
		MessageID:             optionalNonEmptyText(in.MessageID),
	})
}

func finalizeRoutineRunDeliveryTx(
	ctx context.Context,
	queries *store.Queries,
	run store.RoutineRun,
	delivery deliveryResult,
	now time.Time,
	summary string,
) error {
	runStatus := RunStatusRunning
	var finishedAt *time.Time
	if !delivery.WokeAgent {
		runStatus = RunStatusSucceeded
		finishedAt = &now
	}
	_, err := queries.FinalizeRoutineRunDelivery(ctx, store.FinalizeRoutineRunDeliveryParams{
		Status:     runStatus,
		FinishedAt: optionalTimestamptz(finishedAt),
		Summary:    truncateRunText(summary, maxRunSummaryRunes),
		MessageID:  optionalNonEmptyText(delivery.MessageID),
		ID:         run.ID,
		TenantID:   run.TenantID,
	})
	return err
}

// ListRuns returns a cursor-paginated history of executions for one Routine
// living in authority.RoomID.
func (s *Service) ListRuns(ctx context.Context, authority Authority, routineID, cursor string, limit int32) (RoutineRunPage, error) {
	routineID = strings.TrimSpace(routineID)
	if routineID == "" {
		return RoutineRunPage{}, ErrInvalid
	}
	queries := store.New(s.pool)
	if _, err := queries.GetRoomReminder(ctx, store.GetRoomReminderParams{
		ID: routineID, TenantID: authority.TenantID, RoomID: authority.RoomID,
	}); err != nil {
		return RoutineRunPage{}, notFound(err)
	}
	return s.listRoutineRuns(ctx, queries, authority.TenantID, authority.RoomID, routineID, cursor, limit)
}

// ListRunsForHuman returns a cursor-paginated history of executions for one
// Routine accessible to accountID as a current participating Room member.
func (s *Service) ListRunsForHuman(ctx context.Context, accountID, routineID, cursor string, limit int32) (RoutineRunPage, error) {
	routineID = strings.TrimSpace(routineID)
	if routineID == "" {
		return RoutineRunPage{}, ErrInvalid
	}
	caller := HumanCaller(accountID)
	queries := store.New(s.pool)
	roomID, err := caller.routineRoom(ctx, queries, routineID)
	if err != nil {
		return RoutineRunPage{}, err
	}
	authority, err := s.HumanRoomAuthority(ctx, accountID, roomID)
	if err != nil {
		return RoutineRunPage{}, err
	}
	return s.ListRuns(ctx, authority, routineID, cursor, limit)
}

// ListRunsForTargetAgent returns a cursor-paginated history of executions for
// one Routine living in the target specialist Agent's Direct Room with the
// shared Sponsor.
func (s *Service) ListRunsForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, routineID, cursor string,
	limit int32,
) (RoutineRunPage, error) {
	targetAgentActorID, err := validateCrossAgentContext(auth, targetAgentActorID)
	if err != nil {
		return RoutineRunPage{}, err
	}
	routineID = strings.TrimSpace(routineID)
	if routineID == "" {
		return RoutineRunPage{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return RoutineRunPage{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	direct, err := resolveCrossAgentTargetDirectRoomReadTx(ctx, tx, queries, auth, targetAgentActorID)
	if err != nil {
		return RoutineRunPage{}, err
	}
	if _, err := queries.GetRoomReminder(ctx, store.GetRoomReminderParams{
		ID: routineID, TenantID: auth.TenantID, RoomID: direct.ID,
	}); err != nil {
		return RoutineRunPage{}, notFound(err)
	}
	return s.listRoutineRuns(ctx, queries, auth.TenantID, direct.ID, routineID, cursor, limit)
}

func (s *Service) listRoutineRuns(
	ctx context.Context,
	queries *store.Queries,
	tenantID, roomID, routineID, cursor string,
	limit int32,
) (RoutineRunPage, error) {
	limit = clampListLimit(limit)
	params := store.ListRoutineRunsParams{
		RoutineID: routineID,
		TenantID:  tenantID,
		RoomID:    roomID,
		ListLimit: limit + 1,
	}
	if cursor != "" {
		startedAt, id, err := decodeCursor(cursor)
		if err != nil {
			return RoutineRunPage{}, err
		}
		params.CursorStartedAt = pgtype.Timestamptz{Time: startedAt.UTC(), Valid: true}
		params.CursorID = pgtype.Text{String: id, Valid: true}
	}
	records, err := queries.ListRoutineRuns(ctx, params)
	if err != nil {
		return RoutineRunPage{}, err
	}
	page := RoutineRunPage{Items: make([]RoutineRun, 0, len(records))}
	for _, record := range records {
		if int32(len(page.Items)) == limit {
			page.HasMore = true
			last := page.Items[len(page.Items)-1]
			page.NextCursor = encodeCursor(last.StartedAt, last.ID)
			break
		}
		page.Items = append(page.Items, routineRunFromRecord(record))
	}
	return page, nil
}

type cancelRunAuthFn func(ctx context.Context, tx pgx.Tx, queries *store.Queries, replayKey idempotency.Key, requestHash []byte) (Authority, idempotency.Record, bool, error)

type cancelRunPhase1Outcome struct {
	done               bool
	result             CancelRunResult
	needExternalCancel bool
	cancelReq          RunCancelRequest
	authority          Authority
	routineID          string
	runID              string
}

// CancelRun cancels a currently running execution of routineID within the
// caller's authorized Room boundary. Authorization, mutability checks (such as
// archived Rooms), idempotency reservation, and atomic cancel-intent claiming
// all commit inside Phase 1 before any external RunCanceler call executes
// outside DB locks; Phase 2 then reconciles against the true DB terminal state.
func (s *Service) CancelRun(
	ctx context.Context,
	caller Caller,
	routineID, runID, key string,
	requestHash []byte,
) (CancelRunResult, error) {
	routineID = strings.TrimSpace(routineID)
	runID = strings.TrimSpace(runID)
	if routineID == "" || runID == "" {
		return CancelRunResult{}, ErrInvalid
	}
	replayKey := caller.replayKey("cancelRoutineRun:"+routineID+":"+runID, key)
	authFn := func(ctx context.Context, tx pgx.Tx, queries *store.Queries, rKey idempotency.Key, reqHash []byte) (Authority, idempotency.Record, bool, error) {
		if err := idempotency.Lock(ctx, tx, rKey); err != nil {
			return Authority{}, idempotency.Record{}, false, err
		}
		stored, replayed, err := idempotency.Lookup(ctx, tx, rKey, reqHash)
		if errors.Is(err, idempotency.ErrConflict) {
			return Authority{}, idempotency.Record{}, false, ErrIdempotencyConflict
		}
		if err != nil {
			return Authority{}, idempotency.Record{}, false, err
		}
		roomID, err := caller.routineRoom(ctx, queries, routineID)
		if err != nil {
			return Authority{}, idempotency.Record{}, false, err
		}
		authority, err := caller.authorize(ctx, tx, queries, roomID)
		if err != nil {
			return Authority{}, idempotency.Record{}, false, err
		}
		return authority, stored, replayed, nil
	}
	return s.cancelRunTwoPhase(ctx, authFn, routineID, runID, replayKey, requestHash)
}

// CancelRunForTargetAgent cancels a currently running execution of routineID
// living in the target specialist Agent's Direct Room with the shared Sponsor.
func (s *Service) CancelRunForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, routineID, runID, key string,
	requestHash []byte,
) (CancelRunResult, error) {
	resolvedTargetID, err := validateCrossAgentWriteContext(auth, targetAgentActorID)
	if err != nil {
		return CancelRunResult{}, err
	}
	routineID = strings.TrimSpace(routineID)
	runID = strings.TrimSpace(runID)
	if routineID == "" || runID == "" {
		return CancelRunResult{}, ErrInvalid
	}
	replayKey := idempotency.AgentKey(auth.AgentActorID, "cancelRoutineRun:target:"+resolvedTargetID+":"+routineID+":"+runID, key)
	authFn := func(ctx context.Context, tx pgx.Tx, queries *store.Queries, rKey idempotency.Key, reqHash []byte) (Authority, idempotency.Record, bool, error) {
		direct, stored, replayed, err := prepareCrossAgentTargetDirectRoomWriteTx(ctx, tx, queries, auth, resolvedTargetID, rKey, reqHash)
		if err != nil {
			return Authority{}, idempotency.Record{}, false, err
		}
		return Authority{
			TenantID:  auth.TenantID,
			RoomID:    direct.ID,
			ActorID:   auth.AgentActorID,
			Archived:  direct.ArchivedAt.Valid,
			Principal: auth.Principal,
		}, stored, replayed, nil
	}
	return s.cancelRunTwoPhase(ctx, authFn, routineID, runID, replayKey, requestHash)
}

func (s *Service) cancelRunTwoPhase(
	ctx context.Context,
	authFn cancelRunAuthFn,
	routineID, runID string,
	replayKey idempotency.Key,
	requestHash []byte,
) (CancelRunResult, error) {
	phase1, err := s.cancelRunPhase1Tx(ctx, authFn, routineID, runID, replayKey, requestHash)
	if err != nil {
		return CancelRunResult{}, err
	}
	if phase1.done || !phase1.needExternalCancel {
		return phase1.result, nil
	}

	canceler := s.getRunCanceler()
	if canceler == nil {
		return s.finalizeExternalCancelTx(ctx, phase1, replayKey, "")
	}
	outcome, cancelErr := canceler(ctx, phase1.cancelReq)
	if cancelErr != nil {
		s.abortExternalCancelClaim(ctx, phase1.cancelReq, replayKey)
		return CancelRunResult{}, cancelErr
	}
	return s.finalizeExternalCancelTx(ctx, phase1, replayKey, outcome)
}

func (s *Service) cancelRunPhase1Tx(
	ctx context.Context,
	authFn cancelRunAuthFn,
	routineID, runID string,
	replayKey idempotency.Key,
	requestHash []byte,
) (cancelRunPhase1Outcome, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return cancelRunPhase1Outcome{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	authority, stored, replayed, err := authFn(ctx, tx, queries, replayKey, requestHash)
	if err != nil {
		return cancelRunPhase1Outcome{}, err
	}
	if replayed {
		if stored.Reserved {
			return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run cancellation is already in progress", ErrConflict)
		}
		res, replayErr := cancelRunReplayOf(stored, authority.TenantID, tx.Commit(ctx))
		return cancelRunPhase1Outcome{done: true, result: res}, replayErr
	}

	current, err := queries.LockRoomReminder(ctx, store.LockRoomReminderParams{
		ID: routineID, TenantID: authority.TenantID, RoomID: authority.RoomID,
	})
	if err != nil {
		return cancelRunPhase1Outcome{}, notFound(err)
	}
	if err := checkMutableRoutineForAuthorityTx(ctx, queries, authority, current); err != nil {
		return cancelRunPhase1Outcome{}, err
	}

	// Read routine_runs without locking it yet so we preserve the canonical lock
	// order across the whole system:
	//   proactive_pending_wakes -> agent_execution_contexts -> agent_local_runs -> routine_runs
	run, err := queries.GetRoutineRun(ctx, store.GetRoutineRunParams{
		ID: runID, RoutineID: current.ID, TenantID: authority.TenantID, RoomID: authority.RoomID,
	})
	if err != nil {
		return cancelRunPhase1Outcome{}, notFound(err)
	}
	if run.Status != RunStatusRunning {
		return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run is %s, not running", ErrConflict, run.Status)
	}

	now := s.currentTime()

	// 1. Quiet-wake queue path: lock Room wakes before deleting only this exact
	// routine_run_id so sibling queued wakes of the same Routine stay intact.
	if !run.MessageID.Valid || strings.TrimSpace(run.MessageID.String) == "" {
		if err := queries.LockRoomPendingWakes(ctx, authority.RoomID); err != nil {
			return cancelRunPhase1Outcome{}, err
		}
		deleted, delErr := queries.DeleteUndeliveredWakeForRoutineRun(ctx, store.DeleteUndeliveredWakeForRoutineRunParams{
			TenantID:     authority.TenantID,
			RoomID:       authority.RoomID,
			RoutineID:    current.ID,
			RoutineRunID: run.ID,
		})
		if delErr != nil {
			return cancelRunPhase1Outcome{}, delErr
		}
		if deleted > 0 {
			res, settleErr := s.commitRoutineRunCanceledTx(ctx, tx, queries, authority, current.ID, run.ID, "", "canceled", "canceled before quiet-wake delivery", now, replayKey, requestHash, false)
			return cancelRunPhase1Outcome{done: true, result: res}, settleErr
		}
		// Re-read in case quiet-wake delivery committed while we awaited the wake lock.
		run, err = queries.GetRoutineRun(ctx, store.GetRoutineRunParams{
			ID: runID, RoutineID: current.ID, TenantID: authority.TenantID, RoomID: authority.RoomID,
		})
		if err != nil {
			return cancelRunPhase1Outcome{}, notFound(err)
		}
		if run.Status != RunStatusRunning {
			return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run is %s, not running", ErrConflict, run.Status)
		}
	}

	// 2. Lock every candidate Meta execution context in ascending context_key
	// order BEFORE reading/mutating agent_local_runs or locking routine_runs.
	contextKeys, err := queries.ListMetaContextKeysForRoutineCancel(ctx, store.ListMetaContextKeysForRoutineCancelParams{
		TenantID:     authority.TenantID,
		RunSessionID: run.RunSessionID,
		MessageID:    run.MessageID,
	})
	if err != nil {
		return cancelRunPhase1Outcome{}, err
	}
	var lockedContexts []store.LockAgentExecutionContextsForUpdateRow
	if len(contextKeys) > 0 {
		lockedContexts, err = queries.LockAgentExecutionContextsForUpdate(ctx, contextKeys)
		if err != nil {
			return cancelRunPhase1Outcome{}, err
		}
	}

	localRun, localErr := queries.GetRoutineRunActiveLocalRun(ctx, store.GetRoutineRunActiveLocalRunParams{
		TenantID:     authority.TenantID,
		RunSessionID: run.RunSessionID,
		MessageID:    run.MessageID,
	})
	if localErr != nil && !errors.Is(localErr, pgx.ErrNoRows) {
		return cancelRunPhase1Outcome{}, localErr
	}

	// 3. No LocalRun materialized yet (e.g. direct message not yet ingested, or bare run).
	if errors.Is(localErr, pgx.ErrNoRows) {
		summary := "canceled by operator"
		if run.MessageID.Valid && strings.TrimSpace(run.MessageID.String) != "" {
			if err := withdrawPreLocalRunRoutineMessageTx(ctx, queries, authority.TenantID, run.MessageID.String, lockedContexts); err != nil {
				return cancelRunPhase1Outcome{}, err
			}
			summary = "canceled before agent run started"
		}
		res, settleErr := s.commitRoutineRunCanceledTx(ctx, tx, queries, authority, current.ID, run.ID, "", "canceled", summary, now, replayKey, requestHash, false)
		return cancelRunPhase1Outcome{done: true, result: res}, settleErr
	}

	// 4. LocalRun exists: decide strictly under the held Context lock.
	switch localRun.Status {
	case "succeeded", "failed":
		if err := syncAlreadyFinishedRoutineRunTx(ctx, queries, authority, current.ID, run.ID, localRun.Status, localRun.Terminal, now); err != nil {
			return cancelRunPhase1Outcome{}, err
		}
		if cerr := tx.Commit(ctx); cerr != nil {
			return cancelRunPhase1Outcome{}, cerr
		}
		return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run already finished as %s", ErrConflict, localRun.Status)

	case "canceled":
		res, settleErr := s.commitRoutineRunCanceledTx(ctx, tx, queries, authority, current.ID, run.ID, localRun.RunID, "canceled", "underlying run canceled", now, replayKey, requestHash, false)
		return cancelRunPhase1Outcome{done: true, result: res}, settleErr

	case "queued":
		if err := cancelQueuedLocalRunForRoutineTx(ctx, queries, authority.TenantID, run, localRun); err != nil {
			return cancelRunPhase1Outcome{}, err
		}
		res, settleErr := s.commitRoutineRunCanceledTx(ctx, tx, queries, authority, current.ID, run.ID, localRun.RunID, "canceled", "canceled while queued", now, replayKey, requestHash, false)
		return cancelRunPhase1Outcome{done: true, result: res}, settleErr

	case "running":
		claimed, claimErr := queries.ClaimAgentLocalRunCancellation(ctx, store.ClaimAgentLocalRunCancellationParams{
			ContextKey: localRun.ContextKey,
			RunID:      localRun.RunID,
		})
		if claimErr != nil {
			return cancelRunPhase1Outcome{}, claimErr
		}
		if claimed != 1 {
			return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run cancellation is already in progress", ErrConflict)
		}
		lockedRun, lockErr := queries.LockRoutineRunForUpdate(ctx, store.LockRoutineRunForUpdateParams{
			ID: run.ID, RoutineID: current.ID, TenantID: authority.TenantID, RoomID: authority.RoomID,
		})
		if lockErr != nil {
			return cancelRunPhase1Outcome{}, notFound(lockErr)
		}
		if lockedRun.Status != RunStatusRunning {
			return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run is %s, not running", ErrConflict, lockedRun.Status)
		}
		if s.getRunCanceler() == nil {
			res, settleErr := s.finishLockedRoutineRunCanceledTx(ctx, tx, queries, authority, current.ID, lockedRun, localRun.RunID, "cancel_requested", "cancellation requested for active run", now, replayKey, requestHash, false)
			return cancelRunPhase1Outcome{done: true, result: res}, settleErr
		}
		if err := idempotency.Reserve(ctx, tx, replayKey, requestHash, idempotency.Record{
			ResourceID: lockedRun.ID,
			Status:     http.StatusAccepted,
		}); err != nil {
			return cancelRunPhase1Outcome{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return cancelRunPhase1Outcome{}, err
		}
		return cancelRunPhase1Outcome{
			needExternalCancel: true,
			cancelReq: RunCancelRequest{
				RunID:      localRun.RunID,
				ContextKey: localRun.ContextKey,
				AgentID:    localRun.AgentManagementID,
				RoomID:     localRun.ContextRoomID,
			},
			authority: authority,
			routineID: current.ID,
			runID:     lockedRun.ID,
		}, nil
	default:
		return cancelRunPhase1Outcome{}, fmt.Errorf("%w: unexpected local run status %s", ErrConflict, localRun.Status)
	}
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
				changed, err := queries.MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
					ContextKey: ctxRow.ContextKey,
					InputID:    inp.InputID,
				})
				if err != nil {
					return err
				}
				if changed > 0 {
					if _, err := queries.DeleteAgentLocalRunInputByMessage(ctx, store.DeleteAgentLocalRunInputByMessageParams{
						ContextKey: ctxRow.ContextKey,
						InputID:    inp.InputID,
					}); err != nil {
						return err
					}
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
		exists, err := queries.RoutineRunMessageExists(ctx, store.RoutineRunMessageExistsParams{
			MessageID: messageID,
			TenantID:  tenantID,
		})
		if err != nil {
			return err
		}
		if !exists {
			return fmt.Errorf("%w: routine trigger message is no longer pending", ErrConflict)
		}
	}
	return nil
}

func cancelQueuedLocalRunForRoutineTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	run store.RoutineRun,
	localRun store.GetRoutineRunActiveLocalRunRow,
) error {
	queuedTerminal := []byte(`{"type":"canceled","reason":"routine_run_canceled"}`)
	var (
		withdrawnInputs int64
		terminatedRuns  int64
	)
	if run.MessageID.Valid && strings.TrimSpace(run.MessageID.String) != "" {
		messageID := strings.TrimSpace(run.MessageID.String)
		inputs, err := queries.ListRoutineMessageInputsInContext(ctx, store.ListRoutineMessageInputsInContextParams{
			ContextKey: localRun.ContextKey,
			MessageID:  messageID,
		})
		if err != nil {
			return err
		}
		for _, inp := range inputs {
			if inp.InputStatus == "steering" || inp.LinkedRunStatus == "running" {
				return fmt.Errorf("%w: routine run already transitioned to running", ErrConflict)
			}
			if inp.InputStatus == "handled" && (inp.LinkedRunID == "" || inp.LinkedRunStatus == "queued") {
				changed, err := queries.MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
					ContextKey: localRun.ContextKey,
					InputID:    inp.InputID,
				})
				if err != nil {
					return err
				}
				if changed > 0 {
					if _, err := queries.DeleteAgentLocalRunInputByMessage(ctx, store.DeleteAgentLocalRunInputByMessageParams{
						ContextKey: localRun.ContextKey,
						InputID:    inp.InputID,
					}); err != nil {
						return err
					}
					withdrawnInputs += changed
				}
			}
		}
		if _, err := queries.CancelRoutineMessageForRoomAgents(ctx, store.CancelRoutineMessageForRoomAgentsParams{
			MessageID: messageID,
			TenantID:  tenantID,
		}); err != nil {
			return err
		}
		remaining, err := queries.CountAgentLocalRunInputs(ctx, localRun.RunID)
		if err != nil {
			return err
		}
		if remaining == 0 {
			rows, err := queries.CancelRoutineQueuedLocalRun(ctx, store.CancelRoutineQueuedLocalRunParams{
				Terminal:   queuedTerminal,
				RunID:      localRun.RunID,
				ContextKey: localRun.ContextKey,
			})
			if err != nil {
				return err
			}
			terminatedRuns += rows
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
		if _, err := queries.CancelRoutineQueuedRunInputs(ctx, store.CancelRoutineQueuedRunInputsParams{
			ContextKey: localRun.ContextKey,
			RunID:      localRun.RunID,
		}); err != nil {
			return err
		}
	}
	if withdrawnInputs == 0 && terminatedRuns == 0 {
		return fmt.Errorf("%w: queued routine input could not be withdrawn", ErrConflict)
	}
	if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, localRun.ContextKey); err != nil {
		return err
	}
	return nil
}

func syncAlreadyFinishedRoutineRunTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
	routineID, runID, localStatus string,
	localTerminal []byte,
	now time.Time,
) error {
	lockedRun, err := queries.LockRoutineRunForUpdate(ctx, store.LockRoutineRunForUpdateParams{
		ID: runID, RoutineID: routineID, TenantID: authority.TenantID, RoomID: authority.RoomID,
	})
	if err != nil {
		return notFound(err)
	}
	if lockedRun.Status != RunStatusRunning {
		return nil
	}
	errMsg := agentruntimestate.PublicRoutineRunErrorFromTerminal(localStatus, localTerminal)
	if _, syncErr := queries.UpdateRoutineRunTerminal(ctx, store.UpdateRoutineRunTerminalParams{
		Status:       localStatus,
		FinishedAt:   requiredTimestamptz(now),
		Summary:      truncateRunText("underlying run already finished as "+localStatus, maxRunSummaryRunes),
		ErrorMessage: truncateRunText(errMsg, maxRunErrorRunes),
		ID:           lockedRun.ID,
		RoutineID:    routineID,
		TenantID:     authority.TenantID,
	}); syncErr != nil && !errors.Is(syncErr, pgx.ErrNoRows) {
		return syncErr
	}
	return nil
}

func (s *Service) abortExternalCancelClaim(ctx context.Context, req RunCancelRequest, replayKey idempotency.Key) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	_ = idempotency.Lock(ctx, tx, replayKey)
	_ = idempotency.DeleteReserved(ctx, tx, replayKey)
	if req.ContextKey != "" {
		_, _ = queries.LockAgentExecutionContextsForUpdate(ctx, []string{req.ContextKey})
		_, _ = queries.ResetAgentLocalRunCancellation(ctx, store.ResetAgentLocalRunCancellationParams{
			ContextKey: req.ContextKey,
			RunID:      req.RunID,
		})
	}
	_ = tx.Commit(ctx)
}

func (s *Service) finalizeExternalCancelTx(
	ctx context.Context,
	phase1 cancelRunPhase1Outcome,
	replayKey idempotency.Key,
	externalOutcome string,
) (CancelRunResult, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return CancelRunResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := idempotency.Lock(ctx, tx, replayKey); err != nil {
		return CancelRunResult{}, err
	}
	if phase1.cancelReq.ContextKey != "" {
		if _, err := queries.LockAgentExecutionContextsForUpdate(ctx, []string{phase1.cancelReq.ContextKey}); err != nil {
			return CancelRunResult{}, err
		}
	}

	now := s.currentTime()
	latestLocal, localErr := queries.GetAgentLocalRun(ctx, store.GetAgentLocalRunParams{
		ContextKey: phase1.cancelReq.ContextKey,
		RunID:      phase1.cancelReq.RunID,
	})
	if localErr != nil && !errors.Is(localErr, pgx.ErrNoRows) {
		return CancelRunResult{}, localErr
	}
	if localErr == nil && (latestLocal.Status == "succeeded" || latestLocal.Status == "failed") {
		if err := syncAlreadyFinishedRoutineRunTx(ctx, queries, phase1.authority, phase1.routineID, phase1.runID, latestLocal.Status, latestLocal.Terminal, now); err != nil {
			return CancelRunResult{}, err
		}
		if err := idempotency.DeleteReserved(ctx, tx, replayKey); err != nil {
			return CancelRunResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return CancelRunResult{}, err
		}
		return CancelRunResult{}, fmt.Errorf("%w: routine run already finished as %s", ErrConflict, latestLocal.Status)
	}

	lockedRun, err := queries.LockRoutineRunForUpdate(ctx, store.LockRoutineRunForUpdateParams{
		ID: phase1.runID, RoutineID: phase1.routineID, TenantID: phase1.authority.TenantID, RoomID: phase1.authority.RoomID,
	})
	if err != nil {
		return CancelRunResult{}, notFound(err)
	}
	switch lockedRun.Status {
	case RunStatusSucceeded, RunStatusFailed:
		if err := idempotency.DeleteReserved(ctx, tx, replayKey); err != nil {
			return CancelRunResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return CancelRunResult{}, err
		}
		return CancelRunResult{}, fmt.Errorf("%w: routine run already finished as %s", ErrConflict, lockedRun.Status)
	case RunStatusCanceled:
		// Respect existing terminal canceled record without overwriting it.
		result := CancelRunResult{
			Run:    routineRunFromRecord(lockedRun),
			Status: http.StatusOK,
		}
		body, err := json.Marshal(result.Run)
		if err != nil {
			return CancelRunResult{}, err
		}
		if err := idempotency.Complete(ctx, tx, replayKey, idempotency.Record{
			ResourceID: result.Run.ID, Status: result.Status, Body: body,
		}); err != nil && !errors.Is(err, idempotency.ErrNotPending) {
			return CancelRunResult{}, err
		}
		return result, tx.Commit(ctx)
	case RunStatusRunning:
		cancelStatus := "cancel_requested"
		summary := "cancellation requested for active run"
		if localErr == nil && latestLocal.Status == "canceled" {
			cancelStatus = "canceled"
			summary = "underlying run canceled"
		} else if externalOutcome != "" {
			cancelStatus = externalOutcome
			summary = "canceled (runtime " + externalOutcome + ")"
		}
		return s.finishLockedRoutineRunCanceledTx(ctx, tx, queries, phase1.authority, phase1.routineID, lockedRun, phase1.cancelReq.RunID, cancelStatus, summary, now, replayKey, nil, true)
	default:
		if err := idempotency.DeleteReserved(ctx, tx, replayKey); err != nil {
			return CancelRunResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return CancelRunResult{}, err
		}
		return CancelRunResult{}, fmt.Errorf("%w: routine run is %s, not running", ErrConflict, lockedRun.Status)
	}
}

func (s *Service) commitRoutineRunCanceledTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	authority Authority,
	routineID, runID, runSessionID, cancelStatus, summary string,
	now time.Time,
	replayKey idempotency.Key,
	requestHash []byte,
	completeReserved bool,
) (CancelRunResult, error) {
	lockedRun, err := queries.LockRoutineRunForUpdate(ctx, store.LockRoutineRunForUpdateParams{
		ID: runID, RoutineID: routineID, TenantID: authority.TenantID, RoomID: authority.RoomID,
	})
	if err != nil {
		return CancelRunResult{}, notFound(err)
	}
	if lockedRun.Status != RunStatusRunning {
		return CancelRunResult{}, fmt.Errorf("%w: routine run is %s, not running", ErrConflict, lockedRun.Status)
	}
	return s.finishLockedRoutineRunCanceledTx(ctx, tx, queries, authority, routineID, lockedRun, runSessionID, cancelStatus, summary, now, replayKey, requestHash, completeReserved)
}

func (s *Service) finishLockedRoutineRunCanceledTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	authority Authority,
	routineID string,
	lockedRun store.RoutineRun,
	runSessionID, cancelStatus, summary string,
	now time.Time,
	replayKey idempotency.Key,
	requestHash []byte,
	completeReserved bool,
) (CancelRunResult, error) {
	updated, err := queries.UpdateRoutineRunTerminal(ctx, store.UpdateRoutineRunTerminalParams{
		Status:       RunStatusCanceled,
		FinishedAt:   requiredTimestamptz(now),
		Summary:      truncateRunText(summary, maxRunSummaryRunes),
		ErrorMessage: "",
		ID:           lockedRun.ID,
		RoutineID:    routineID,
		TenantID:     authority.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return CancelRunResult{}, ErrConflict
	}
	if err != nil {
		return CancelRunResult{}, err
	}

	auditPayload := map[string]any{
		"kind":          "routine.changed",
		"change_kind":   "run_canceled",
		"routine_id":    routineID,
		"run_id":        updated.ID,
		"cancel_status": cancelStatus,
	}
	if runSessionID != "" {
		auditPayload["run_session_id"] = runSessionID
	}
	if _, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID:   authority.TenantID,
		RoomID:     authority.RoomID,
		EventType:  "routine.changed",
		ActorID:    authority.ActorID,
		ResourceID: routineID,
		Payload:    auditPayload,
	}); err != nil {
		return CancelRunResult{}, err
	}
	slog.InfoContext(ctx, "routine.run_canceled",
		"tenant_id", authority.TenantID,
		"room_id", authority.RoomID,
		"routine_id", routineID,
		"run_id", updated.ID,
		"actor_id", authority.ActorID,
		"run_session_id", runSessionID,
		"cancel_status", cancelStatus,
	)

	result := CancelRunResult{
		Run:    routineRunFromRecord(updated),
		Status: http.StatusOK,
	}
	body, err := json.Marshal(result.Run)
	if err != nil {
		return CancelRunResult{}, err
	}
	rec := idempotency.Record{
		ResourceID: result.Run.ID,
		Status:     result.Status,
		Body:       body,
	}
	if completeReserved {
		if err := idempotency.Complete(ctx, tx, replayKey, rec); err != nil && !errors.Is(err, idempotency.ErrNotPending) {
			return CancelRunResult{}, err
		}
	} else {
		if err := idempotency.Save(ctx, tx, replayKey, requestHash, rec); err != nil {
			return CancelRunResult{}, err
		}
	}
	return result, tx.Commit(ctx)
}

func cancelRunReplayOf(record idempotency.Record, tenantID string, commitErr error) (CancelRunResult, error) {
	if commitErr != nil {
		return CancelRunResult{}, commitErr
	}
	var run RoutineRun
	if err := json.Unmarshal(record.Body, &run); err != nil {
		return CancelRunResult{}, err
	}
	if run.TenantID == "" {
		run.TenantID = tenantID
	}
	return CancelRunResult{Run: run, Status: record.Status, Replay: true}, nil
}
