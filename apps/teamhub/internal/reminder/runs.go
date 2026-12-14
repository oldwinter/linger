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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	externalCancelCleanupTimeout  = 5 * time.Second
	externalCancelFinalizeTimeout = 5 * time.Second
	defaultCancelClaimLeaseTTL    = 15 * time.Second
)

type cancelRunReservation struct {
	Token      string    `json:"token"`
	Owner      string    `json:"owner"`
	LocalRunID string    `json:"local_run_id,omitempty"`
	ContextKey string    `json:"context_key,omitempty"`
	ExpiresAt  time.Time `json:"expires_at"`
}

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
	FoldKey               string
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
		Summary:               truncateRunText(redactRunTextSecrets(in.Summary), maxRunSummaryRunes),
		ErrorMessage:          SanitizeRunText(in.ErrorMessage, maxRunErrorRunes),
		TriggerPayloadSummary: SanitizeTriggerPayloadSummary(in.TriggerPayloadSummary),
		RunSessionID:          optionalNonEmptyText(in.RunSessionID),
		MessageID:             optionalNonEmptyText(in.MessageID),
		FoldKey:               optionalNonEmptyText(in.FoldKey),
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
		Summary:    truncateRunText(redactRunTextSecrets(summary), maxRunSummaryRunes),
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
	routineRevision    int64
	runID              string
	claimToken         string
}

func (s *Service) cancelClaimLeaseTTL() time.Duration {
	if s == nil {
		return defaultCancelClaimLeaseTTL
	}
	s.cancelMu.Lock()
	ttl := s.cancelClaimLeaseTTLValue
	s.cancelMu.Unlock()
	if ttl > 0 {
		return ttl
	}
	return defaultCancelClaimLeaseTTL
}

func (s *Service) markInFlightCancel(claimToken, localRunID string) {
	if s == nil || claimToken == "" {
		return
	}
	s.cancelMu.Lock()
	if s.inFlightCancelTokens == nil {
		s.inFlightCancelTokens = make(map[string]struct{})
	}
	if s.inFlightLocalRunCancels == nil {
		s.inFlightLocalRunCancels = make(map[string]string)
	}
	s.inFlightCancelTokens[claimToken] = struct{}{}
	if localRunID != "" {
		s.inFlightLocalRunCancels[localRunID] = claimToken
	}
	s.cancelMu.Unlock()
}

func (s *Service) releaseInFlightCancel(claimToken, localRunID string) {
	if s == nil || claimToken == "" {
		return
	}
	s.cancelMu.Lock()
	delete(s.inFlightCancelTokens, claimToken)
	if localRunID != "" && s.inFlightLocalRunCancels[localRunID] == claimToken {
		delete(s.inFlightLocalRunCancels, localRunID)
	}
	s.cancelMu.Unlock()
}

func (s *Service) isCancelTokenInFlight(claimToken string) bool {
	if s == nil || claimToken == "" {
		return false
	}
	s.cancelMu.Lock()
	_, ok := s.inFlightCancelTokens[claimToken]
	s.cancelMu.Unlock()
	return ok
}

func (s *Service) isLocalRunCancelInFlight(localRunID string) bool {
	if s == nil || localRunID == "" {
		return false
	}
	s.cancelMu.Lock()
	_, ok := s.inFlightLocalRunCancels[localRunID]
	s.cancelMu.Unlock()
	return ok
}

func parseCancelRunReservation(body []byte) (cancelRunReservation, bool) {
	if len(body) == 0 {
		return cancelRunReservation{}, false
	}
	var res cancelRunReservation
	if err := json.Unmarshal(body, &res); err != nil || strings.TrimSpace(res.Token) == "" {
		return cancelRunReservation{}, false
	}
	return res, true
}

func reservationOwnedBy(body []byte, claimToken string) bool {
	if claimToken == "" {
		return false
	}
	res, ok := parseCancelRunReservation(body)
	return ok && res.Token == claimToken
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
	defer s.releaseInFlightCancel(phase1.claimToken, phase1.cancelReq.RunID)

	canceler := s.getRunCanceler()
	if canceler == nil {
		res, finErr := s.finalizeExternalCancel(ctx, phase1, replayKey, "")
		if finErr != nil {
			s.cleanupFailedExternalCancel(ctx, phase1, replayKey, finErr)
			return CancelRunResult{}, finErr
		}
		return res, nil
	}
	outcome, cancelErr := canceler(ctx, phase1.cancelReq)
	if cancelErr != nil {
		if cleanupErr := s.abortExternalCancelClaim(ctx, phase1, replayKey); cleanupErr != nil {
			slog.WarnContext(context.WithoutCancel(ctx), "routine.cancel_run_abort_cleanup_failed",
				"tenant_id", phase1.authority.TenantID,
				"room_id", phase1.authority.RoomID,
				"routine_id", phase1.routineID,
				"run_id", phase1.runID,
				"local_run_id", phase1.cancelReq.RunID,
				"claim_id", phase1.claimToken,
				"error", cleanupErr,
			)
		}
		return CancelRunResult{}, cancelErr
	}
	res, finErr := s.finalizeExternalCancel(ctx, phase1, replayKey, outcome)
	if finErr != nil {
		s.cleanupFailedExternalCancel(ctx, phase1, replayKey, finErr)
		return CancelRunResult{}, finErr
	}
	return res, nil
}

func (s *Service) cleanupFailedExternalCancel(
	ctx context.Context,
	phase1 cancelRunPhase1Outcome,
	replayKey idempotency.Key,
	finErr error,
) {
	if errors.Is(finErr, ErrConflict) || errors.Is(finErr, ErrNotFound) ||
		errors.Is(finErr, ErrForbidden) || errors.Is(finErr, ErrRoomArchived) {
		return
	}
	if cleanupErr := s.abortExternalCancelClaim(ctx, phase1, replayKey); cleanupErr != nil {
		slog.WarnContext(context.WithoutCancel(ctx), "routine.cancel_run_phase2_cleanup_failed",
			"tenant_id", phase1.authority.TenantID,
			"room_id", phase1.authority.RoomID,
			"routine_id", phase1.routineID,
			"run_id", phase1.runID,
			"local_run_id", phase1.cancelReq.RunID,
			"claim_id", phase1.claimToken,
			"finalize_error", finErr,
			"cleanup_error", cleanupErr,
		)
	}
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
	now := s.currentTime()
	recoveredStaleReservation := false
	if replayed {
		if !stored.Reserved {
			res, replayErr := cancelRunReplayOf(stored, authority.TenantID, tx.Commit(ctx))
			return cancelRunPhase1Outcome{done: true, result: res}, replayErr
		}
		resInfo, hasRes := parseCancelRunReservation(stored.Body)
		if hasRes {
			if s.isCancelTokenInFlight(resInfo.Token) {
				return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run cancellation is already in progress", ErrConflict)
			}
			if resInfo.Owner != s.instanceID && !resInfo.ExpiresAt.IsZero() && !now.After(resInfo.ExpiresAt) {
				return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run cancellation is already in progress", ErrConflict)
			}
		}
		// Stale or abandoned reservation: reconcile against committed DB state
		// or release the reservation so the retry can proceed safely.
		current, err := queries.LockRoomReminder(ctx, store.LockRoomReminderParams{
			ID: routineID, TenantID: authority.TenantID, RoomID: authority.RoomID,
		})
		if err != nil {
			return cancelRunPhase1Outcome{}, notFound(err)
		}
		if err := checkMutableRoutineForAuthorityTx(ctx, queries, authority, current); err != nil {
			return cancelRunPhase1Outcome{}, err
		}
		existingRun, err := queries.GetRoutineRun(ctx, store.GetRoutineRunParams{
			ID: runID, RoutineID: current.ID, TenantID: authority.TenantID, RoomID: authority.RoomID,
		})
		if err != nil {
			return cancelRunPhase1Outcome{}, notFound(err)
		}
		switch {
		case existingRun.Status == RunStatusCanceled:
			res, compErr := s.completeAlreadyCanceledRunTx(ctx, tx, queries, authority, current.ID, current.Revision, existingRun, replayKey, true)
			return cancelRunPhase1Outcome{done: true, result: res}, compErr
		case existingRun.Status == RunStatusRunning && existingRun.CancellationRequestedAt.Valid:
			result := CancelRunResult{
				Run:    routineRunFromRecord(existingRun),
				Status: http.StatusAccepted,
			}
			body, mErr := json.Marshal(result.Run)
			if mErr != nil {
				return cancelRunPhase1Outcome{}, mErr
			}
			if err := idempotency.Complete(ctx, tx, replayKey, idempotency.Record{
				ResourceID: result.Run.ID, Status: result.Status, Body: body,
			}); err != nil && !errors.Is(err, idempotency.ErrNotPending) {
				return cancelRunPhase1Outcome{}, err
			}
			return cancelRunPhase1Outcome{done: true, result: result}, tx.Commit(ctx)
		case existingRun.Status != RunStatusRunning:
			if err := idempotency.DeleteReserved(ctx, tx, replayKey); err != nil {
				return cancelRunPhase1Outcome{}, err
			}
			if err := tx.Commit(ctx); err != nil {
				return cancelRunPhase1Outcome{}, err
			}
			return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run is %s, not running", ErrConflict, existingRun.Status)
		default:
			if err := idempotency.DeleteReserved(ctx, tx, replayKey); err != nil {
				return cancelRunPhase1Outcome{}, err
			}
			recoveredStaleReservation = true
		}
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
	//   proactive_pending_wakes -> agent_execution_contexts (FOR NO KEY UPDATE)
	//   -> agent_local_runs (FOR NO KEY UPDATE) -> routine_runs (FOR NO KEY UPDATE)
	run, err := queries.GetRoutineRun(ctx, store.GetRoutineRunParams{
		ID: runID, RoutineID: current.ID, TenantID: authority.TenantID, RoomID: authority.RoomID,
	})
	if err != nil {
		return cancelRunPhase1Outcome{}, notFound(err)
	}
	if run.Status != RunStatusRunning {
		return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run is %s, not running", ErrConflict, run.Status)
	}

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
			res, settleErr := s.commitRoutineRunCanceledTx(ctx, tx, queries, authority, current.ID, current.Revision, run.ID, "", "canceled", "canceled before quiet-wake delivery", now, replayKey, requestHash, false)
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
	// order with FOR NO KEY UPDATE (compatible with deferred FK FOR KEY SHARE
	// checks from concurrent Room message sends) BEFORE locking agent_local_runs
	// or routine_runs.
	lockedContexts, localRun, hasLocalRun, err := lockMetaContextsAndActiveLocalRunTx(
		ctx, queries, authority.TenantID,
		pgtype.Text{String: run.ID, Valid: true},
		run.RunSessionID, run.MessageID,
	)
	if err != nil {
		return cancelRunPhase1Outcome{}, err
	}
	allMessageIDs, err := collectRoutineRunMessageIDsTx(ctx, queries, authority.TenantID, run)
	if err != nil {
		return cancelRunPhase1Outcome{}, err
	}

	// 3. No LocalRun materialized yet (e.g. direct message not yet ingested, or bare run).
	if !hasLocalRun {
		summary := "canceled by operator"
		if len(allMessageIDs) > 0 {
			if err := withdrawPreLocalRunRoutineMessagesTx(ctx, queries, authority.TenantID, allMessageIDs, lockedContexts); err != nil {
				return cancelRunPhase1Outcome{}, err
			}
			summary = "canceled before agent run started"
		}
		res, settleErr := s.commitRoutineRunCanceledTx(ctx, tx, queries, authority, current.ID, current.Revision, run.ID, "", "canceled", summary, now, replayKey, requestHash, false)
		return cancelRunPhase1Outcome{done: true, result: res}, settleErr
	}

	// 4. LocalRun exists: lock the target agent_local_runs row FOR NO KEY UPDATE
	// BEFORE inspecting its status or withdrawing/counting pending inputs so
	// concurrent room-message coalescing (FOR NO KEY UPDATE SKIP LOCKED) never
	// attaches new inputs to a queued run mid-cancellation.
	lockedLocal, hasLockedLocal, lockLocalErr := lockRoutineLocalRunTx(ctx, queries, localRun)
	if lockLocalErr != nil {
		return cancelRunPhase1Outcome{}, lockLocalErr
	}
	if !hasLockedLocal {
		return cancelRunPhase1Outcome{}, fmt.Errorf("%w: underlying local run disappeared", ErrConflict)
	}

	switch lockedLocal.Status {
	case "succeeded", "failed":
		if err := syncAlreadyFinishedRoutineRunTx(ctx, queries, authority, current.ID, run.ID, lockedLocal.Status, lockedLocal.Terminal, now); err != nil {
			return cancelRunPhase1Outcome{}, err
		}
		if cerr := tx.Commit(ctx); cerr != nil {
			return cancelRunPhase1Outcome{}, cerr
		}
		return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run already finished as %s", ErrConflict, lockedLocal.Status)

	case "canceled":
		res, settleErr := s.commitRoutineRunCanceledTx(ctx, tx, queries, authority, current.ID, current.Revision, run.ID, lockedLocal.RunID, "canceled", "underlying run canceled", now, replayKey, requestHash, false)
		return cancelRunPhase1Outcome{done: true, result: res}, settleErr

	case "queued":
		if err := cancelQueuedLocalRunForRoutineTx(ctx, queries, authority.TenantID, allMessageIDs, lockedContexts, localRun); err != nil {
			return cancelRunPhase1Outcome{}, err
		}
		res, settleErr := s.commitRoutineRunCanceledTx(ctx, tx, queries, authority, current.ID, current.Revision, run.ID, lockedLocal.RunID, "canceled", "canceled while queued", now, replayKey, requestHash, false)
		return cancelRunPhase1Outcome{done: true, result: res}, settleErr

	case "running":
		lockedRun, lockErr := queries.LockRoutineRunForUpdate(ctx, store.LockRoutineRunForUpdateParams{
			ID: run.ID, RoutineID: current.ID, TenantID: authority.TenantID, RoomID: authority.RoomID,
		})
		if lockErr != nil {
			return cancelRunPhase1Outcome{}, notFound(lockErr)
		}
		if lockedRun.Status != RunStatusRunning {
			return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run is %s, not running", ErrConflict, lockedRun.Status)
		}
		if lockedRun.CancellationRequestedAt.Valid {
			// Cancellation was already accepted and committed while the run finishes
			// asynchronously; return an idempotent 202 receipt without invoking the
			// external canceler again or falsely writing terminal canceled.
			result := CancelRunResult{
				Run:    routineRunFromRecord(lockedRun),
				Status: http.StatusAccepted,
			}
			body, mErr := json.Marshal(result.Run)
			if mErr != nil {
				return cancelRunPhase1Outcome{}, mErr
			}
			if err := idempotency.Save(ctx, tx, replayKey, requestHash, idempotency.Record{
				ResourceID: result.Run.ID, Status: result.Status, Body: body,
			}); err != nil {
				return cancelRunPhase1Outcome{}, err
			}
			return cancelRunPhase1Outcome{done: true, result: result}, tx.Commit(ctx)
		}

		claimed, claimErr := queries.ClaimAgentLocalRunCancellation(ctx, store.ClaimAgentLocalRunCancellationParams{
			ContextKey: lockedLocal.ContextKey,
			RunID:      lockedLocal.RunID,
		})
		if claimErr != nil {
			return cancelRunPhase1Outcome{}, claimErr
		}
		if claimed != 1 {
			if s.isLocalRunCancelInFlight(lockedLocal.RunID) {
				return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run cancellation is already in progress", ErrConflict)
			}
			staleClaim := recoveredStaleReservation ||
				!lockedLocal.UpdatedAt.Valid ||
				now.After(lockedLocal.UpdatedAt.Time.Add(s.cancelClaimLeaseTTL()))
			if !staleClaim {
				return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run cancellation is already in progress", ErrConflict)
			}
			touched, touchErr := queries.TouchAgentLocalRunCancellation(ctx, store.TouchAgentLocalRunCancellationParams{
				ContextKey: lockedLocal.ContextKey,
				RunID:      lockedLocal.RunID,
			})
			if touchErr != nil {
				return cancelRunPhase1Outcome{}, touchErr
			}
			if touched != 1 {
				return cancelRunPhase1Outcome{}, fmt.Errorf("%w: routine run cancellation is already in progress", ErrConflict)
			}
		}

		if s.getRunCanceler() == nil {
			res, settleErr := s.markLockedRoutineRunCancelRequestedTx(ctx, tx, queries, authority, current.ID, current.Revision, lockedRun, lockedLocal.RunID, "cancel_requested", now, replayKey, requestHash, false)
			return cancelRunPhase1Outcome{done: true, result: res}, settleErr
		}

		claimToken := ids.New("rcan")
		reservePayload, mErr := json.Marshal(cancelRunReservation{
			Token:      claimToken,
			Owner:      s.instanceID,
			LocalRunID: lockedLocal.RunID,
			ContextKey: lockedLocal.ContextKey,
			ExpiresAt:  now.Add(s.cancelClaimLeaseTTL()),
		})
		if mErr != nil {
			return cancelRunPhase1Outcome{}, mErr
		}
		if err := idempotency.Reserve(ctx, tx, replayKey, requestHash, idempotency.Record{
			ResourceID: lockedRun.ID,
			Status:     http.StatusAccepted,
			Body:       reservePayload,
		}); err != nil {
			return cancelRunPhase1Outcome{}, err
		}
		s.markInFlightCancel(claimToken, lockedLocal.RunID)
		if err := tx.Commit(ctx); err != nil {
			s.releaseInFlightCancel(claimToken, lockedLocal.RunID)
			return cancelRunPhase1Outcome{}, err
		}
		return cancelRunPhase1Outcome{
			needExternalCancel: true,
			cancelReq: RunCancelRequest{
				RunID:      lockedLocal.RunID,
				ContextKey: lockedLocal.ContextKey,
				AgentID:    localRun.AgentManagementID,
				RoomID:     localRun.ContextRoomID,
			},
			authority:       authority,
			routineID:       current.ID,
			routineRevision: current.Revision,
			runID:           lockedRun.ID,
			claimToken:      claimToken,
		}, nil
	default:
		return cancelRunPhase1Outcome{}, fmt.Errorf("%w: unexpected local run status %s", ErrConflict, lockedLocal.Status)
	}
}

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
	return nil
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

func (s *Service) abortExternalCancelClaim(ctx context.Context, phase1 cancelRunPhase1Outcome, replayKey idempotency.Key) error {
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), externalCancelCleanupTimeout)
	defer cancel()

	tx, err := s.pool.Begin(cleanupCtx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(cleanupCtx) }()
	queries := store.New(tx)

	if err := idempotency.Lock(cleanupCtx, tx, replayKey); err != nil {
		return err
	}
	if replayKey.Key != "" {
		stored, _, found, err := idempotency.Stored(cleanupCtx, tx, replayKey)
		if err != nil {
			return err
		}
		if found && stored.Reserved && reservationOwnedBy(stored.Body, phase1.claimToken) {
			if err := idempotency.DeleteReserved(cleanupCtx, tx, replayKey); err != nil {
				return err
			}
		}
	}
	if phase1.cancelReq.ContextKey != "" {
		if _, err := queries.LockAgentExecutionContextsForUpdate(cleanupCtx, []string{phase1.cancelReq.ContextKey}); err != nil {
			return err
		}
		lockedLocal, localErr := queries.LockRoutineLocalRunForUpdate(cleanupCtx, store.LockRoutineLocalRunForUpdateParams{
			RunID:      phase1.cancelReq.RunID,
			ContextKey: phase1.cancelReq.ContextKey,
		})
		if localErr != nil && !errors.Is(localErr, pgx.ErrNoRows) {
			return localErr
		}
		lockedRun, runErr := queries.LockRoutineRunForUpdate(cleanupCtx, store.LockRoutineRunForUpdateParams{
			ID: phase1.runID, RoutineID: phase1.routineID, TenantID: phase1.authority.TenantID, RoomID: phase1.authority.RoomID,
		})
		if runErr != nil && !errors.Is(runErr, pgx.ErrNoRows) {
			return runErr
		}
		if localErr == nil && lockedLocal.Status == "running" && lockedLocal.CancellationRequested &&
			(errors.Is(runErr, pgx.ErrNoRows) || (lockedRun.Status == RunStatusRunning && !lockedRun.CancellationRequestedAt.Valid)) {
			if _, err := queries.ResetAgentLocalRunCancellation(cleanupCtx, store.ResetAgentLocalRunCancellationParams{
				ContextKey: phase1.cancelReq.ContextKey,
				RunID:      phase1.cancelReq.RunID,
			}); err != nil {
				return err
			}
		}
	}
	return tx.Commit(cleanupCtx)
}

func (s *Service) finalizeExternalCancel(
	ctx context.Context,
	phase1 cancelRunPhase1Outcome,
	replayKey idempotency.Key,
	externalOutcome string,
) (CancelRunResult, error) {
	finalizeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), externalCancelFinalizeTimeout)
	defer cancel()
	s.cancelMu.Lock()
	hook := s.beforeFinalizeCancelHook
	s.cancelMu.Unlock()
	if hook != nil {
		if err := hook(finalizeCtx); err != nil {
			return CancelRunResult{}, err
		}
	}
	return s.finalizeExternalCancelTx(finalizeCtx, phase1, replayKey, externalOutcome)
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
	deleteOwnedReservation := func() error {
		if replayKey.Key == "" {
			return nil
		}
		stored, _, found, err := idempotency.Stored(ctx, tx, replayKey)
		if err != nil {
			return err
		}
		if found && stored.Reserved && reservationOwnedBy(stored.Body, phase1.claimToken) {
			return idempotency.DeleteReserved(ctx, tx, replayKey)
		}
		return nil
	}
	if phase1.cancelReq.ContextKey != "" {
		if _, err := queries.LockAgentExecutionContextsForUpdate(ctx, []string{phase1.cancelReq.ContextKey}); err != nil {
			return CancelRunResult{}, err
		}
	}

	now := s.currentTime()
	latestLocal, localErr := queries.LockRoutineLocalRunForUpdate(ctx, store.LockRoutineLocalRunForUpdateParams{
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
		if err := deleteOwnedReservation(); err != nil {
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

	routineRevision := phase1.routineRevision
	if routineRow, rErr := queries.GetRoomReminder(ctx, store.GetRoomReminderParams{
		ID: phase1.routineID, TenantID: phase1.authority.TenantID, RoomID: phase1.authority.RoomID,
	}); rErr == nil && routineRow.Revision >= 1 {
		routineRevision = routineRow.Revision
	}
	if routineRevision < 1 {
		routineRevision = 1
	}

	switch lockedRun.Status {
	case RunStatusSucceeded, RunStatusFailed:
		if err := deleteOwnedReservation(); err != nil {
			return CancelRunResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return CancelRunResult{}, err
		}
		return CancelRunResult{}, fmt.Errorf("%w: routine run already finished as %s", ErrConflict, lockedRun.Status)
	case RunStatusCanceled:
		// Completer settled routine_runs as canceled before Phase 2 ran; emit
		// the OpenAPI-compliant routine.changed event once and complete replay.
		return s.completeAlreadyCanceledRunTx(ctx, tx, queries, phase1.authority, phase1.routineID, routineRevision, lockedRun, replayKey, true)
	case RunStatusRunning:
		// Only persist terminal canceled when termination is confirmed in DB.
		// If the underlying LocalRun is still running (e.g. external cancel
		// returned cancel_requested), keep status='running' + cancellation_requested_at
		// and return 202 Accepted so FinishLocalRun records the true final outcome.
		confirmedCanceled := (localErr == nil && latestLocal.Status == "canceled") ||
			(errors.Is(localErr, pgx.ErrNoRows) && externalOutcome == "canceled")
		if confirmedCanceled {
			summary := "underlying run canceled"
			if errors.Is(localErr, pgx.ErrNoRows) {
				summary = "canceled (runtime canceled)"
			}
			return s.finishLockedRoutineRunCanceledTx(ctx, tx, queries, phase1.authority, phase1.routineID, routineRevision, lockedRun, phase1.cancelReq.RunID, "canceled", summary, now, replayKey, nil, true)
		}
		cancelStatus := externalOutcome
		if cancelStatus == "" {
			cancelStatus = "cancel_requested"
		}
		return s.markLockedRoutineRunCancelRequestedTx(ctx, tx, queries, phase1.authority, phase1.routineID, routineRevision, lockedRun, phase1.cancelReq.RunID, cancelStatus, now, replayKey, nil, true)
	default:
		if err := deleteOwnedReservation(); err != nil {
			return CancelRunResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return CancelRunResult{}, err
		}
		return CancelRunResult{}, fmt.Errorf("%w: routine run is %s, not running", ErrConflict, lockedRun.Status)
	}
}

func (s *Service) completeAlreadyCanceledRunTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	authority Authority,
	routineID string,
	routineRevision int64,
	lockedRun store.RoutineRun,
	replayKey idempotency.Key,
	completeReserved bool,
) (CancelRunResult, error) {
	if routineRevision < 1 {
		routineRevision = 1
	}
	if _, err := appendChanged(ctx, queries, authority, routineID, "updated", routineRevision); err != nil {
		return CancelRunResult{}, err
	}
	slog.InfoContext(ctx, "routine.run_canceled",
		"tenant_id", authority.TenantID,
		"room_id", authority.RoomID,
		"routine_id", routineID,
		"run_id", lockedRun.ID,
		"actor_id", authority.ActorID,
		"run_session_id", lockedRun.RunSessionID.String,
		"cancel_status", "canceled",
	)
	result := CancelRunResult{
		Run:    routineRunFromRecord(lockedRun),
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
	}
	return result, tx.Commit(ctx)
}

func (s *Service) commitRoutineRunCanceledTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	authority Authority,
	routineID string,
	routineRevision int64,
	runID, runSessionID, cancelStatus, summary string,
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
	return s.finishLockedRoutineRunCanceledTx(ctx, tx, queries, authority, routineID, routineRevision, lockedRun, runSessionID, cancelStatus, summary, now, replayKey, requestHash, completeReserved)
}

func (s *Service) finishLockedRoutineRunCanceledTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	authority Authority,
	routineID string,
	routineRevision int64,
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
		Summary:      truncateRunText(redactRunTextSecrets(summary), maxRunSummaryRunes),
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
	if routineRevision < 1 {
		routineRevision = 1
	}
	if _, err := appendChanged(ctx, queries, authority, routineID, "updated", routineRevision); err != nil {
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

func (s *Service) markLockedRoutineRunCancelRequestedTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	authority Authority,
	routineID string,
	routineRevision int64,
	lockedRun store.RoutineRun,
	runSessionID, cancelStatus string,
	now time.Time,
	replayKey idempotency.Key,
	requestHash []byte,
	completeReserved bool,
) (CancelRunResult, error) {
	updated, err := queries.MarkRoutineRunCancellationRequested(ctx, store.MarkRoutineRunCancellationRequestedParams{
		RequestedAt: requiredTimestamptz(now),
		Summary:     "",
		ID:          lockedRun.ID,
		RoutineID:   routineID,
		TenantID:    authority.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return CancelRunResult{}, ErrConflict
	}
	if err != nil {
		return CancelRunResult{}, err
	}
	if routineRevision < 1 {
		routineRevision = 1
	}
	if _, err := appendChanged(ctx, queries, authority, routineID, "updated", routineRevision); err != nil {
		return CancelRunResult{}, err
	}
	slog.InfoContext(ctx, "routine.run_cancel_requested",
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
		Status: http.StatusAccepted,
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
