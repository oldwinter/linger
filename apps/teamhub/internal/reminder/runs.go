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
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
)

const (
	maxRunSummaryRunes        = 1000
	maxRunErrorRunes          = 1000
	maxRunPayloadSummaryRunes = 1000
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

func truncateRunText(raw string, limit int) string {
	cleaned := strings.ReplaceAll(strings.TrimSpace(raw), "\x00", "")
	if utf8.RuneCountInString(cleaned) <= limit {
		return cleaned
	}
	return string([]rune(cleaned)[:limit])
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
		TriggerPayloadSummary: truncateRunText(in.TriggerPayloadSummary, maxRunPayloadSummaryRunes),
		RunSessionID:          optionalNonEmptyText(in.RunSessionID),
		MessageID:             optionalNonEmptyText(in.MessageID),
	})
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

	if err := agentcredential.RevalidateInTx(ctx, tx, *auth.Principal); err != nil {
		if errors.Is(err, agentcredential.ErrInvalid) {
			return RoutineRunPage{}, ErrNotFound
		}
		return RoutineRunPage{}, err
	}
	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if err != nil {
		return RoutineRunPage{}, err
	}
	direct, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: auth.TenantID, HumanActorID: resolved.sponsor.ID, AgentActorID: resolved.targetActor.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && direct.DeletionStartedAt.Valid) {
		return RoutineRunPage{}, ErrNotFound
	}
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

// CancelRun cancels a currently running execution of routineID within the
// caller's authorized Room boundary. When an underlying Agent Local Run is
// active, TeamHub requests live cancellation outside the database transaction
// before committing the canceled state and never fakes success if the run has
// already finished or live cancellation failed.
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
	// Pre-flight live cancellation outside any DB lock when an active Local Run
	// exists and a RunCanceler hook is configured.
	preCancelOutcome, err := s.preCancelLiveRunForCaller(ctx, caller, routineID, runID)
	if err != nil {
		return CancelRunResult{}, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return CancelRunResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	replayKey := caller.replayKey("cancelRoutineRun:"+routineID+":"+runID, key)
	if err := idempotency.Lock(ctx, tx, replayKey); err != nil {
		return CancelRunResult{}, err
	}
	stored, replayed, err := idempotency.Lookup(ctx, tx, replayKey, requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return CancelRunResult{}, ErrIdempotencyConflict
	}
	if err != nil {
		return CancelRunResult{}, err
	}
	roomID, err := caller.routineRoom(ctx, queries, routineID)
	if err != nil {
		return CancelRunResult{}, err
	}
	authority, err := caller.authorize(ctx, tx, queries, roomID)
	if err != nil {
		return CancelRunResult{}, err
	}
	if replayed {
		return cancelRunReplayOf(stored, tx.Commit(ctx))
	}
	current, err := queries.LockRoomReminder(ctx, store.LockRoomReminderParams{
		ID: routineID, TenantID: authority.TenantID, RoomID: authority.RoomID,
	})
	if err != nil {
		return CancelRunResult{}, notFound(err)
	}
	result, commitErr, applyErr := s.applyCancelRunTx(ctx, queries, authority, current, runID, preCancelOutcome)
	if commitErr {
		if cerr := tx.Commit(ctx); cerr != nil {
			return CancelRunResult{}, cerr
		}
		return CancelRunResult{}, applyErr
	}
	if applyErr != nil {
		return CancelRunResult{}, applyErr
	}
	body, err := json.Marshal(result.Run)
	if err != nil {
		return CancelRunResult{}, err
	}
	if err := idempotency.Save(ctx, tx, replayKey, requestHash, idempotency.Record{
		ResourceID: result.Run.ID, Status: result.Status, Body: body,
	}); err != nil {
		return CancelRunResult{}, err
	}
	return result, tx.Commit(ctx)
}

// CancelRunForTargetAgent cancels a currently running execution of routineID
// living in the target specialist Agent's Direct Room with the shared Sponsor.
func (s *Service) CancelRunForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, routineID, runID, key string,
	requestHash []byte,
) (CancelRunResult, error) {
	targetAgentActorID, err := validateCrossAgentWriteContext(auth, targetAgentActorID)
	if err != nil {
		return CancelRunResult{}, err
	}
	routineID = strings.TrimSpace(routineID)
	runID = strings.TrimSpace(runID)
	if routineID == "" || runID == "" {
		return CancelRunResult{}, ErrInvalid
	}
	preCancelOutcome, err := s.preCancelLiveRunForTargetAgent(ctx, auth, targetAgentActorID, routineID, runID)
	if err != nil {
		return CancelRunResult{}, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return CancelRunResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := tenantmembership.LockAgents(ctx, queries, auth.AgentActorID, targetAgentActorID); err != nil {
		return CancelRunResult{}, err
	}
	if err := agentcredential.RevalidateInTx(ctx, tx, *auth.Principal); err != nil {
		if errors.Is(err, agentcredential.ErrInvalid) {
			return CancelRunResult{}, ErrNotFound
		}
		return CancelRunResult{}, err
	}
	if err := rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth); err != nil {
		return CancelRunResult{}, err
	}

	replayKey := idempotency.AgentKey(auth.AgentActorID, "cancelRoutineRun:target:"+targetAgentActorID+":"+routineID+":"+runID, key)
	if err := idempotency.Lock(ctx, tx, replayKey); err != nil {
		return CancelRunResult{}, err
	}
	stored, replayed, err := idempotency.Lookup(ctx, tx, replayKey, requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return CancelRunResult{}, ErrIdempotencyConflict
	}
	if err != nil {
		return CancelRunResult{}, err
	}
	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if err != nil {
		return CancelRunResult{}, err
	}
	if replayed {
		return cancelRunReplayOf(stored, tx.Commit(ctx))
	}

	direct, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: auth.TenantID, HumanActorID: resolved.sponsor.ID, AgentActorID: resolved.targetActor.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && direct.DeletionStartedAt.Valid) {
		return CancelRunResult{}, ErrNotFound
	}
	if err != nil {
		return CancelRunResult{}, err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+direct.ID); err != nil {
		return CancelRunResult{}, err
	}
	if _, err := queries.LockActiveRoomForMutation(ctx, direct.ID); err != nil {
		return CancelRunResult{}, notFound(err)
	}
	current, err := queries.LockRoomReminder(ctx, store.LockRoomReminderParams{
		ID: routineID, TenantID: auth.TenantID, RoomID: direct.ID,
	})
	if err != nil {
		return CancelRunResult{}, notFound(err)
	}
	targetAuthority := Authority{
		TenantID:  auth.TenantID,
		RoomID:    direct.ID,
		ActorID:   auth.AgentActorID,
		Principal: auth.Principal,
	}
	result, commitErr, applyErr := s.applyCancelRunTx(ctx, queries, targetAuthority, current, runID, preCancelOutcome)
	if commitErr {
		if cerr := tx.Commit(ctx); cerr != nil {
			return CancelRunResult{}, cerr
		}
		return CancelRunResult{}, applyErr
	}
	if applyErr != nil {
		return CancelRunResult{}, applyErr
	}
	body, err := json.Marshal(result.Run)
	if err != nil {
		return CancelRunResult{}, err
	}
	if err := idempotency.Save(ctx, tx, replayKey, requestHash, idempotency.Record{
		ResourceID: result.Run.ID, Status: result.Status, Body: body,
	}); err != nil {
		return CancelRunResult{}, err
	}
	return result, tx.Commit(ctx)
}

func (s *Service) preCancelLiveRunForCaller(ctx context.Context, caller Caller, routineID, runID string) (string, error) {
	canceler := s.getRunCanceler()
	if canceler == nil {
		return "", nil
	}
	queries := store.New(s.pool)
	roomID, roomErr := caller.routineRoom(ctx, queries, routineID)
	if roomErr != nil {
		// Let the authoritative write transaction report the exact error.
		return "", nil //nolint:nilerr // pre-cancel lookup is best-effort; authoritative tx enforces permissions and not-found
	}
	var tenantID string
	if caller.isAgent() {
		if caller.agent.RoomID != roomID {
			return "", nil
		}
		tenantID = caller.agent.TenantID
	} else {
		auth, authErr := s.HumanRoomAuthority(ctx, caller.accountID, roomID)
		if authErr != nil {
			return "", nil //nolint:nilerr // authoritative tx returns exact human room authority error
		}
		tenantID = auth.TenantID
	}
	return s.invokeLiveRunCancelerIfRunning(ctx, queries, canceler, tenantID, roomID, routineID, runID)
}

func (s *Service) preCancelLiveRunForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, routineID, runID string,
) (string, error) {
	canceler := s.getRunCanceler()
	if canceler == nil {
		return "", nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	resolved, resolveErr := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if resolveErr != nil {
		return "", nil
	}
	direct, directErr := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: auth.TenantID, HumanActorID: resolved.sponsor.ID, AgentActorID: resolved.targetActor.ID,
	})
	if directErr != nil || direct.DeletionStartedAt.Valid {
		return "", nil
	}
	_ = tx.Rollback(ctx)
	return s.invokeLiveRunCancelerIfRunning(ctx, store.New(s.pool), canceler, auth.TenantID, direct.ID, routineID, runID)
}

func (s *Service) invokeLiveRunCancelerIfRunning(
	ctx context.Context,
	queries *store.Queries,
	canceler RunCanceler,
	tenantID, roomID, routineID, runID string,
) (string, error) {
	run, runErr := queries.GetRoutineRun(ctx, store.GetRoutineRunParams{
		ID: runID, RoutineID: routineID, TenantID: tenantID, RoomID: roomID,
	})
	if runErr != nil || run.Status != RunStatusRunning {
		return "", nil //nolint:nilerr // authoritative tx reports exact not-found or non-running status error
	}
	localRun, err := queries.GetRoutineRunActiveLocalRun(ctx, store.GetRoutineRunActiveLocalRunParams{
		TenantID:     tenantID,
		RunSessionID: run.RunSessionID,
		MessageID:    run.MessageID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if localRun.Status != "running" {
		return "", nil
	}
	status, cancelErr := canceler(ctx, RunCancelRequest{
		RunID:      localRun.RunID,
		ContextKey: localRun.ContextKey,
		AgentID:    localRun.AgentManagementID,
		RoomID:     localRun.ContextRoomID,
	})
	if cancelErr != nil {
		return "", cancelErr
	}
	return status, nil
}

// applyCancelRunTx validates and commits a RoutineRun cancellation inside the
// caller's locked transaction. commitErr is true when the underlying local run
// already finished and routine_runs was synchronized to its true terminal state
// before returning ErrConflict.
func (s *Service) applyCancelRunTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
	current store.RoomReminder,
	runID string,
	preCancelOutcome string,
) (CancelRunResult, bool, error) {
	if authority.Archived {
		return CancelRunResult{}, false, ErrRoomArchived
	}
	if err := guardInternalQuotaResetMutationTx(ctx, queries, authority, current); err != nil {
		return CancelRunResult{}, false, err
	}
	run, err := queries.LockRoutineRunForUpdate(ctx, store.LockRoutineRunForUpdateParams{
		ID: runID, RoutineID: current.ID, TenantID: authority.TenantID, RoomID: authority.RoomID,
	})
	if err != nil {
		return CancelRunResult{}, false, notFound(err)
	}
	if run.Status != RunStatusRunning {
		return CancelRunResult{}, false, fmt.Errorf("%w: routine run is %s, not running", ErrConflict, run.Status)
	}
	now := s.currentTime()
	summary := "canceled by operator"
	cancelStatus := "canceled"

	// 1. If the run was still waiting in the quiet-wake queue, remove the
	// undelivered wake before any Agent session starts.
	if !run.MessageID.Valid || strings.TrimSpace(run.MessageID.String) == "" {
		deleted, delErr := queries.DeleteUndeliveredWakesForRoutine(ctx, store.DeleteUndeliveredWakesForRoutineParams{
			TenantID:  authority.TenantID,
			RoomID:    authority.RoomID,
			RoutineID: current.ID,
		})
		if delErr != nil {
			return CancelRunResult{}, false, delErr
		}
		if deleted > 0 {
			summary = "canceled before quiet-wake delivery"
		}
	}

	// 2. Check any associated Agent Local Run so we never fake cancellation of an
	// already-settled run and always propagate cancellation to active/queued runs.
	var runSessionID string
	localRun, localErr := queries.GetRoutineRunActiveLocalRun(ctx, store.GetRoutineRunActiveLocalRunParams{
		TenantID:     authority.TenantID,
		RunSessionID: run.RunSessionID,
		MessageID:    run.MessageID,
	})
	if localErr != nil && !errors.Is(localErr, pgx.ErrNoRows) {
		return CancelRunResult{}, false, localErr
	}
	if localErr == nil {
		runSessionID = localRun.RunID
		switch localRun.Status {
		case "succeeded", "failed":
			// Never fake a cancel when the underlying Agent Local Run already completed.
			if _, syncErr := queries.UpdateRoutineRunTerminal(ctx, store.UpdateRoutineRunTerminalParams{
				Status:       localRun.Status,
				FinishedAt:   requiredTimestamptz(now),
				Summary:      "underlying run already finished as " + localRun.Status,
				ErrorMessage: "",
				ID:           run.ID,
				RoutineID:    current.ID,
				TenantID:     authority.TenantID,
			}); syncErr != nil && !errors.Is(syncErr, pgx.ErrNoRows) {
				return CancelRunResult{}, false, syncErr
			}
			return CancelRunResult{}, true, fmt.Errorf("%w: routine run already finished as %s", ErrConflict, localRun.Status)
		case "canceled":
			summary = "underlying run canceled"
			cancelStatus = "canceled"
		case "queued", "running":
			if reqErr := queries.RequestAgentLocalRunCancellation(ctx, store.RequestAgentLocalRunCancellationParams{
				ContextKey: localRun.ContextKey,
				RunID:      localRun.RunID,
			}); reqErr != nil {
				return CancelRunResult{}, false, reqErr
			}
			if preCancelOutcome != "" {
				cancelStatus = preCancelOutcome
				summary = "canceled (runtime " + preCancelOutcome + ")"
			} else {
				cancelStatus = "cancel_requested"
				summary = "cancellation requested for active run"
			}
		}
	}

	updated, err := queries.UpdateRoutineRunTerminal(ctx, store.UpdateRoutineRunTerminalParams{
		Status:       RunStatusCanceled,
		FinishedAt:   requiredTimestamptz(now),
		Summary:      summary,
		ErrorMessage: "",
		ID:           run.ID,
		RoutineID:    current.ID,
		TenantID:     authority.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return CancelRunResult{}, false, ErrConflict
	}
	if err != nil {
		return CancelRunResult{}, false, err
	}

	auditPayload := map[string]any{
		"kind":          "routine.run_canceled",
		"routine_id":    current.ID,
		"run_id":        updated.ID,
		"cancel_status": cancelStatus,
	}
	if runSessionID != "" {
		auditPayload["run_session_id"] = runSessionID
	}
	if _, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID:   authority.TenantID,
		RoomID:     authority.RoomID,
		EventType:  "routine.run_canceled",
		ActorID:    authority.ActorID,
		ResourceID: updated.ID,
		Payload:    auditPayload,
	}); err != nil {
		return CancelRunResult{}, false, err
	}
	slog.InfoContext(ctx, "routine.run_canceled",
		"tenant_id", authority.TenantID,
		"room_id", authority.RoomID,
		"routine_id", current.ID,
		"run_id", updated.ID,
		"actor_id", authority.ActorID,
		"run_session_id", runSessionID,
		"cancel_status", cancelStatus,
	)
	return CancelRunResult{
		Run:    routineRunFromRecord(updated),
		Status: http.StatusOK,
	}, false, nil
}

func cancelRunReplayOf(record idempotency.Record, commitErr error) (CancelRunResult, error) {
	if commitErr != nil {
		return CancelRunResult{}, commitErr
	}
	var run RoutineRun
	if err := json.Unmarshal(record.Body, &run); err != nil {
		return CancelRunResult{}, err
	}
	return CancelRunResult{Run: run, Status: record.Status, Replay: true}, nil
}
