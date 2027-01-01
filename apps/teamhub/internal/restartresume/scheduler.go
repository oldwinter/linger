package restartresume

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

// taskLeaseFallbackTTL is only used as a safety fallback when DB state cannot
// be queried to reconcile tracked Delegated Task leases. When PostgreSQL is
// reachable, leases stay held for the entire real running lifetime of the task.
const taskLeaseFallbackTTL = 30 * time.Minute

// Sweep expires stale >24h manual CTAs and dispatches due scheduled L2
// recoveries across all Computers subject to priority, concurrency caps, and
// per-Computer jittered stagger.
func (s *Service) Sweep(ctx context.Context) (SweepStats, error) {
	return s.sweep(ctx, "")
}

// SweepForComputer sweeps due scheduled L2 recoveries placed on computerID.
func (s *Service) SweepForComputer(ctx context.Context, computerID string) (SweepStats, error) {
	trimmed := strings.TrimSpace(computerID)
	if trimmed == "" {
		return SweepStats{}, nil
	}
	return s.sweep(ctx, trimmed)
}

func (s *Service) sweep(ctx context.Context, computerID string) (SweepStats, error) {
	var stats SweepStats
	if s == nil || s.pool == nil {
		return stats, nil
	}
	if err := ctx.Err(); err != nil {
		return stats, err
	}
	queries := store.New(s.pool)
	if computerID == "" {
		if err := queries.ExpireShutdownHints(ctx, quitLifetime()); err != nil {
			return stats, err
		}
	}
	expired, err := queries.ExpireStaleManualRestartRecoveries(ctx)
	if err != nil {
		return stats, err
	}
	stats.Expired = int(expired)

	now, err := s.databaseNow(ctx, queries)
	if err != nil {
		return stats, err
	}

	candidates, err := queries.ListDueScheduledRestartRecoveries(ctx, store.ListDueScheduledRestartRecoveriesParams{
		Now:        pgtype.Timestamptz{Time: now, Valid: true},
		ComputerID: computerID,
		BatchLimit: s.sweepBatchLimit,
	})
	if err != nil {
		return stats, err
	}
	stats.Scanned = len(candidates)
	if len(candidates) == 0 {
		return stats, nil
	}

	budget, err := s.loadConcurrencyBudget(ctx, queries, now)
	if err != nil {
		return stats, err
	}

	settingsCache := make(map[string]Settings)
	var errs []error
	needsStaggerFollowUp := false

	for _, candidate := range candidates {
		if err := ctx.Err(); err != nil {
			return stats, err
		}
		if candidate.ComputerStatus != "online" {
			stats.Deferred++
			continue
		}
		if s.withinComputerOnlineSettle(candidate.ComputerID, now) {
			stats.Deferred++
			needsStaggerFollowUp = true
			continue
		}
		settings, cached := settingsCache[candidate.TenantID]
		if !cached {
			loaded, loadErr := s.getSettingsWithQueries(ctx, queries, candidate.TenantID)
			if loadErr != nil {
				stats.Failed++
				errs = append(errs, loadErr)
				continue
			}
			settings = loaded
			settingsCache[candidate.TenantID] = settings
		}
		if !settings.Enabled {
			if err := s.suppressScheduled(ctx, queries, candidate.SourceRunID, StateSuppressedDisabled, SuppressionDisabled); err != nil {
				stats.Failed++
				errs = append(errs, err)
				continue
			}
			stats.Suppressed++
			continue
		}

		isLocalModel := IsLocalModelTarget(candidate.LocalRuntimeType, candidate.RuntimeModel, agentruntimestate.IsLocalPiModel)
		if !budget.canAdmit(candidate.ComputerID, isLocalModel, int(settings.MaxConcurrentResumes)) {
			stats.Deferred++
			continue
		}
		if !s.canDispatchOnComputerNow(candidate.ComputerID, now) {
			stats.Deferred++
			needsStaggerFollowUp = true
			continue
		}

		outcome, dispatchErr := s.dispatchCandidateTx(ctx, candidate, settings, now)
		if dispatchErr != nil {
			stats.Failed++
			errs = append(errs, dispatchErr)
			s.logger.WarnContext(ctx, "restart_resume.dispatch_failed",
				"source_run_id", candidate.SourceRunID,
				"context_key", candidate.ContextKey,
				"error", dispatchErr,
			)
			continue
		}
		switch outcome {
		case dispatchOutcomeResumed:
			stats.Dispatched++
			budget.record(candidate.ComputerID, isLocalModel)
			s.recordComputerDispatch(candidate.ComputerID, now)
		case dispatchOutcomeSuppressed:
			stats.Suppressed++
		default:
			stats.Deferred++
		}
	}

	if needsStaggerFollowUp && stats.Deferred > 0 {
		s.scheduleStaggerFollowUp()
	}
	return stats, errors.Join(errs...)
}

type dispatchOutcome int

const (
	dispatchOutcomeDeferred dispatchOutcome = iota
	dispatchOutcomeResumed
	dispatchOutcomeSuppressed
)

func (s *Service) dispatchCandidateTx(
	ctx context.Context,
	candidate store.ListDueScheduledRestartRecoveriesRow,
	settings Settings,
	now time.Time,
) (dispatchOutcome, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return dispatchOutcomeDeferred, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)

	// Invariant 2: Acquire FOR NO KEY UPDATE on the Context row before checking
	// active runs and inserting the recovery Run.
	if _, err := queries.LockAgentExecutionContext(ctx, candidate.ContextKey); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return dispatchOutcomeSuppressed, nil
		}
		return dispatchOutcomeDeferred, err
	}

	rec, err := queries.GetRestartRecoveryBySourceRunID(ctx, candidate.SourceRunID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (rec.RecoveryState != StateScheduled || rec.ResumedRunID.Valid)) {
		return dispatchOutcomeDeferred, nil
	}
	if err != nil {
		return dispatchOutcomeDeferred, err
	}

	snap, err := queries.GetRestartResumeRunSnapshot(ctx, candidate.SourceRunID)
	if errors.Is(err, pgx.ErrNoRows) {
		return dispatchOutcomeSuppressed, nil
	}
	if err != nil {
		return dispatchOutcomeDeferred, err
	}
	if snap.ComputerStatus != "online" {
		return dispatchOutcomeDeferred, nil
	}

	replied, err := lookupReplyDelivered(ctx, queries, snap.ContextKey, snap.RunID)
	if err != nil {
		return dispatchOutcomeDeferred, err
	}

	// A quit may commit after classification. Recheck the same device and
	// run window under the context lock before creating any replacement.
	cause := rec.InterruptedCause
	var observed []store.RestartResumeShutdownHint
	if !settings.ResumeAfterManualQuit {
		start := snap.StartedAt
		if !start.Valid {
			start = snap.CreatedAt
		}
		hint, hintErr := queries.LatestShutdownHintAtDispatch(ctx, store.LatestShutdownHintAtDispatchParams{
			TenantID: snap.TenantID, ComputerID: snap.ComputerID, StartedAt: start,
		})
		if hintErr != nil && !errors.Is(hintErr, pgx.ErrNoRows) {
			return dispatchOutcomeDeferred, hintErr
		}
		if hintErr == nil {
			observed = append(observed, hint)
		}
		// The initial snapshot already accounted for clock skew. A hint
		// carried across an epoch must not override a newer Run's decision.
		if hint.Cause == ShutdownHintManualQuit && hint.ExpiresAt.Time.After(now) {
			cause = CauseManualQuit
		}
	}

	// Re-evaluate all invariants inside the locked transaction so races with
	// L1 runs, new user messages, decisions, replies, cancellations, or
	// staleness expiry can never cause a double-wake.
	decision := EvaluateEligibility(EligibilityInput{
		RunID:                    snap.RunID,
		RunStatus:                snap.Status,
		ExecContextKind:          snap.ExecContextKind,
		ResolvedVisibilityKind:   snap.ResolvedVisibilityKind,
		ServesChat:               snap.ServesChat,
		InterruptedCause:         cause,
		LastActivityAt:           rec.LastActivityAt.Time.UTC(),
		StartedAt:                optionalTimePtr(snap.StartedAt),
		FinishedAt:               optionalTimePtr(snap.FinishedAt),
		Now:                      now,
		StalenessNow:             s.effectiveStalenessNow(snap.ComputerID, rec.LastActivityAt.Time.UTC(), now),
		Settings:                 settings,
		SettleWindow:             -1,
		ContextTerminated:        snap.TerminatedAt.Valid,
		TaskArchiveSuspended:     snap.TaskArchiveSuspended,
		RegistrationStatus:       snap.RegistrationStatus,
		RoomAuthorized:           snap.RoomAuthorized,
		DocumentRunClaimable:     snap.DocumentRunClaimable,
		HasActiveRunOnContext:    snap.HasActiveRunOnContext,
		SupersededByNewerRun:     snap.SupersededByNewerRun,
		HasInitialInputs:         snap.HasInitialInputs,
		Replied:                  replied,
		HasOpenNonNativeDecision: snap.HasOpenNonNativeDecision,
		HasCanceledRoomMessages:  snap.HasCanceledRoomMessages,
		// Attempt cap was already checked when scheduling; pass priorAttempts = attempt_number - 1.
		PriorRecovery: priorLinkFromScheduled(rec),
	})

	if decision.State != StateScheduled {
		if decision.State == StateSuppressedManualQuit {
			n, err := queries.SuppressScheduledRunForQuit(ctx, rec.SourceRunID)
			if err != nil {
				return dispatchOutcomeDeferred, err
			}
			if n != 1 {
				return dispatchOutcomeDeferred, ErrConflict
			}
		} else if _, err := queries.TransitionScheduledRestartRecoveryState(ctx, store.TransitionScheduledRestartRecoveryStateParams{
			SourceRunID:       rec.SourceRunID,
			RecoveryState:     decision.State,
			SuppressionReason: optionalText(decision.SuppressionReason),
		}); err != nil {
			return dispatchOutcomeDeferred, err
		}
		if rec.StatusRoomID.Valid && rec.StatusRoomID.String != "" && isManualCTASurfaceState(decision.State) {
			if err := publishRoomRunInvalidation(ctx, queries, rec.TenantID, rec.StatusRoomID.String); err != nil {
				return dispatchOutcomeDeferred, err
			}
		}
		if err := consumeObserved(ctx, queries, observed); err != nil {
			return dispatchOutcomeDeferred, err
		}
		if err := tx.Commit(ctx); err != nil {
			return dispatchOutcomeDeferred, err
		}
		return dispatchOutcomeSuppressed, nil
	}

	newRunID := ids.Prefixed("local-run-")
	if err := enqueueRecoveryRunTx(ctx, queries, snap, newRunID); err != nil {
		return dispatchOutcomeDeferred, err
	}
	if _, err := queries.MarkRestartRecoveryResumed(ctx, store.MarkRestartRecoveryResumedParams{
		SourceRunID:    rec.SourceRunID,
		ResumedRunID:   newRunID,
		RecoveryOrigin: OriginAutoRestart,
		AttemptNumber:  rec.AttemptNumber,
	}); err != nil {
		return dispatchOutcomeDeferred, err
	}
	if err := publishRecoveryRunQueuedTx(ctx, queries, snap, newRunID); err != nil {
		return dispatchOutcomeDeferred, err
	}
	if err := consumeObserved(ctx, queries, observed); err != nil {
		return dispatchOutcomeDeferred, err
	}
	if err := tx.Commit(ctx); err != nil {
		return dispatchOutcomeDeferred, err
	}

	s.logger.InfoContext(ctx, "restart_resume.auto_resumed",
		"source_run_id", rec.SourceRunID,
		"root_run_id", rec.RootRunID,
		"resumed_run_id", newRunID,
		"context_key", rec.ContextKey,
		"computer_id", snap.ComputerID,
		"attempt_number", rec.AttemptNumber,
		"cause", rec.InterruptedCause,
	)
	return dispatchOutcomeResumed, nil
}

func priorLinkFromScheduled(rec store.AgentRunRestartRecovery) *PriorRecoveryLink {
	if rec.AttemptNumber <= 1 {
		return nil
	}
	return &PriorRecoveryLink{
		RootRunID:      rec.RootRunID,
		AttemptNumber:  rec.AttemptNumber - 1,
		RecoveryOrigin: OriginAutoRestart,
	}
}

func (s *Service) suppressScheduled(ctx context.Context, queries *store.Queries, sourceRunID, state, reason string) error {
	_, err := queries.TransitionScheduledRestartRecoveryState(ctx, store.TransitionScheduledRestartRecoveryStateParams{
		SourceRunID:       sourceRunID,
		RecoveryState:     state,
		SuppressionReason: optionalText(reason),
	})
	return err
}

// concurrencyBudget tracks global auto-resumes and per-Computer local-model
// auto-resumes across Room Runs, Document Runs, and Delegated Tasks.
type concurrencyBudget struct {
	globalActive    int
	localByComputer map[string]int
}

func (b *concurrencyBudget) canAdmit(computerID string, isLocalModel bool, maxGlobal int) bool {
	if maxGlobal < int(MinMaxConcurrentResumes) {
		maxGlobal = int(DefaultMaxConcurrentResumes)
	}
	if b.globalActive >= maxGlobal {
		return false
	}
	if isLocalModel && b.localByComputer[computerID] >= MaxConcurrentLocalModelResumes {
		return false
	}
	return true
}

func (b *concurrencyBudget) record(computerID string, isLocalModel bool) {
	b.globalActive++
	if isLocalModel {
		b.localByComputer[computerID]++
	}
}

func (s *Service) loadConcurrencyBudget(ctx context.Context, queries *store.Queries, now time.Time) (*concurrencyBudget, error) {
	activeRuns, err := queries.ListActiveAutoResumedRuns(ctx)
	if err != nil {
		return nil, err
	}
	budget := &concurrencyBudget{
		localByComputer: make(map[string]int),
	}
	for _, row := range activeRuns {
		isLocal := IsLocalModelTarget(row.LocalRuntimeType, row.RuntimeModel, agentruntimestate.IsLocalPiModel)
		budget.record(row.ComputerID, isLocal)
	}
	s.reconcileTrackedTaskDispatches(ctx, now, nil)
	s.mu.Lock()
	for _, lease := range s.activeTaskDispatches {
		budget.record(lease.computerID, lease.isLocalModel)
	}
	s.mu.Unlock()
	return budget, nil
}

func (s *Service) reconcileTrackedTaskDispatches(ctx context.Context, now time.Time, filterTaskIDs []string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if len(s.activeTaskDispatches) == 0 {
		s.mu.Unlock()
		return
	}
	var candidateIDs []string
	if len(filterTaskIDs) > 0 {
		candidateIDs = make([]string, 0, len(filterTaskIDs))
		for _, id := range filterTaskIDs {
			if _, ok := s.activeTaskDispatches[id]; ok {
				candidateIDs = append(candidateIDs, id)
			}
		}
	} else {
		candidateIDs = make([]string, 0, len(s.activeTaskDispatches))
		for id := range s.activeTaskDispatches {
			candidateIDs = append(candidateIDs, id)
		}
	}
	s.mu.Unlock()
	if len(candidateIDs) == 0 {
		return
	}

	activeInDB, ok := s.lookupActiveTasks(ctx, candidateIDs)
	s.mu.Lock()
	defer s.mu.Unlock()
	if ok {
		for _, id := range candidateIDs {
			if !activeInDB[id] {
				delete(s.activeTaskDispatches, id)
			}
		}
		return
	}
	// DB unavailable: fall back to the conservative safety TTL without dropping
	// recently dispatched long-running tasks prematurely.
	for _, id := range candidateIDs {
		lease, exists := s.activeTaskDispatches[id]
		if exists && now.Sub(lease.dispatchedAt) >= taskLeaseFallbackTTL {
			delete(s.activeTaskDispatches, id)
		}
	}
}

const lookupActiveTasksSQL = `
	SELECT wi.id::text
	FROM public.work_items wi
	WHERE wi.id = ANY($1::text[])
	  AND wi.kind = 'task'
	  AND wi.archived_at IS NULL
	  AND (
		wi.task_execution_status = 'running'
		OR EXISTS (
		  SELECT 1
		  FROM public.agent_execution_contexts ctx
		  JOIN public.agent_local_runs run ON run.context_key = ctx.context_key
		  WHERE ctx.tenant_id = wi.tenant_id
			AND ctx.task_id = wi.id
			AND ctx.context_kind = 'alter_ego'
			AND run.status IN ('queued', 'running')
		)
	  )
`

func (s *Service) lookupActiveTasks(ctx context.Context, taskIDs []string) (map[string]bool, bool) {
	if len(taskIDs) == 0 {
		return map[string]bool{}, true
	}
	if s.activeTaskReconciler != nil {
		active, err := s.activeTaskReconciler(ctx, taskIDs)
		if err != nil {
			return nil, false
		}
		return active, true
	}
	if s.pool == nil {
		return nil, false
	}
	rows, err := s.pool.Query(ctx, lookupActiveTasksSQL, taskIDs)
	if err != nil {
		return nil, false
	}
	defer rows.Close()
	active := make(map[string]bool, len(taskIDs))
	for rows.Next() {
		var id string
		if scanErr := rows.Scan(&id); scanErr != nil {
			return nil, false
		}
		active[id] = true
	}
	if rows.Err() != nil {
		return nil, false
	}
	return active, true
}

func (s *Service) withinComputerOnlineSettle(computerID string, now time.Time) bool {
	if s.settleWindow <= 0 || computerID == "" {
		return false
	}
	s.mu.Lock()
	onlineAt, ok := s.computerOnlineAt[computerID]
	s.mu.Unlock()
	return ok && now.Sub(onlineAt) < s.settleWindow
}

func (s *Service) nextStaggerDelay() time.Duration {
	if s.staggerMin <= 0 && s.staggerMax <= 0 {
		return 0
	}
	if s.staggerMax <= s.staggerMin {
		return s.staggerMin
	}
	span := s.staggerMax - s.staggerMin
	frac := s.jitterFn()
	if frac < 0 {
		frac = 0
	}
	if frac > 1 {
		frac = 1
	}
	return s.staggerMin + time.Duration(float64(span)*frac)
}

func (s *Service) canDispatchOnComputerNow(computerID string, now time.Time) bool {
	if s.staggerMin <= 0 {
		return true
	}
	s.mu.Lock()
	last, ok := s.lastDispatchByComp[computerID]
	s.mu.Unlock()
	if !ok {
		return true
	}
	return now.Sub(last) >= s.staggerMin
}

func (s *Service) recordComputerDispatch(computerID string, now time.Time) {
	s.mu.Lock()
	s.lastDispatchByComp[computerID] = now
	s.mu.Unlock()
}

func (s *Service) scheduleStaggerFollowUp() {
	s.scheduleWorkSweep("", "", time.Second)
}

// EvaluateTaskCandidate enforces unified L2 settings (enabled, staleness window,
// manual_quit guard), priority yield (Room/Document > Delegated Task), shared
// concurrency caps (max 2 global, max 1 local model), and per-Computer stagger
// for InterruptedTaskWatchdog.
func (s *Service) EvaluateTaskCandidate(
	ctx context.Context,
	req taskexecution.InterruptRecoveryGateRequest,
) (taskexecution.InterruptRecoveryGateDecision, error) {
	if s == nil || s.pool == nil {
		return taskexecution.InterruptRecoveryGateDecision{Allow: true}, nil
	}
	queries := store.New(s.pool)
	settings, err := s.getSettingsWithQueries(ctx, queries, req.TenantID)
	if err != nil {
		return taskexecution.InterruptRecoveryGateDecision{}, err
	}
	if !settings.Enabled {
		return taskexecution.InterruptRecoveryGateDecision{Allow: false, Reason: SuppressionDisabled}, nil
	}
	now := req.Now.UTC()
	if now.IsZero() {
		now, err = s.databaseNow(ctx, queries)
		if err != nil {
			return taskexecution.InterruptRecoveryGateDecision{}, err
		}
	}
	if !req.LastActivityAt.IsZero() {
		if now.Sub(req.LastActivityAt.UTC()) > ManualCTARetention {
			return taskexecution.InterruptRecoveryGateDecision{Allow: false, Reason: SuppressionExpired}, nil
		}
		stalenessNow := s.effectiveStalenessNow(req.ComputerID, req.LastActivityAt, now)
		age := stalenessNow.Sub(req.LastActivityAt.UTC())
		if age > time.Duration(settings.StalenessWindowMinutes)*time.Minute {
			return taskexecution.InterruptRecoveryGateDecision{Allow: false, Reason: SuppressionStale}, nil
		}
		if !settings.ResumeAfterManualQuit {
			_, hintErr := queries.GetLatestActiveManualQuitHintForTenant(ctx, store.GetLatestActiveManualQuitHintForTenantParams{
				TenantID:       req.TenantID,
				ComputerID:     req.ComputerID,
				LastActivityAt: pgtype.Timestamptz{Time: req.LastActivityAt.UTC(), Valid: true},
			})
			if hintErr == nil {
				return taskexecution.InterruptRecoveryGateDecision{Allow: false, Reason: SuppressionManualQuit}, nil
			}
			if !errors.Is(hintErr, pgx.ErrNoRows) {
				return taskexecution.InterruptRecoveryGateDecision{}, hintErr
			}
		}
	}

	// Priority: Room Meta foreground / Document / background_callback come ahead
	// of Delegated Tasks on the same Computer.
	highPriCount, err := queries.CountDueHighPriorityRestartRecoveriesForComputer(ctx, store.CountDueHighPriorityRestartRecoveriesForComputerParams{
		Now:        pgtype.Timestamptz{Time: now, Valid: true},
		ComputerID: req.ComputerID,
	})
	if err != nil {
		return taskexecution.InterruptRecoveryGateDecision{}, err
	}
	if highPriCount > 0 {
		return taskexecution.InterruptRecoveryGateDecision{Allow: false, Defer: true, Reason: "higher_priority_pending"}, nil
	}

	if s.withinComputerOnlineSettle(req.ComputerID, now) {
		return taskexecution.InterruptRecoveryGateDecision{Allow: false, Defer: true, Reason: "settle_window"}, nil
	}

	isLocalModel := false
	if strings.TrimSpace(req.AgentActorID) != "" {
		placement, pErr := queries.GetAgentRegistrationPlacementForActor(ctx, store.GetAgentRegistrationPlacementForActorParams{
			TenantID: req.TenantID,
			ActorID:  req.AgentActorID,
		})
		if pErr == nil {
			isLocalModel = IsLocalModelTarget(placement.LocalRuntimeType, placement.RuntimeModel, agentruntimestate.IsLocalPiModel)
		} else if !errors.Is(pErr, pgx.ErrNoRows) {
			return taskexecution.InterruptRecoveryGateDecision{}, pErr
		}
	}

	budget, err := s.loadConcurrencyBudget(ctx, queries, now)
	if err != nil {
		return taskexecution.InterruptRecoveryGateDecision{}, err
	}
	if !budget.canAdmit(req.ComputerID, isLocalModel, int(settings.MaxConcurrentResumes)) {
		return taskexecution.InterruptRecoveryGateDecision{Allow: false, Defer: true, Reason: "concurrency_capped"}, nil
	}
	if !s.canDispatchOnComputerNow(req.ComputerID, now) {
		if s.getTaskSweep() != nil {
			s.scheduleStaggerFollowUp()
		}
		return taskexecution.InterruptRecoveryGateDecision{Allow: false, Defer: true, Reason: "stagger_window"}, nil
	}
	return taskexecution.InterruptRecoveryGateDecision{Allow: true, IsLocalModel: isLocalModel}, nil
}

// NoteTaskDispatched records one Delegated Task auto-resume in the shared
// concurrency and per-Computer stagger budget keyed by exact task ID.
func (s *Service) NoteTaskDispatched(rec taskexecution.InterruptTaskDispatchRecord) {
	if s == nil {
		return
	}
	now := rec.DispatchedAt.UTC()
	if now.IsZero() {
		now = s.nowFn().UTC()
	}
	taskID := strings.TrimSpace(rec.TaskID)
	s.mu.Lock()
	if rec.ComputerID != "" {
		s.lastDispatchByComp[rec.ComputerID] = now
	}
	if taskID != "" {
		if s.activeTaskDispatches == nil {
			s.activeTaskDispatches = make(map[string]taskDispatchLease)
		}
		s.activeTaskDispatches[taskID] = taskDispatchLease{
			taskID:       taskID,
			tenantID:     strings.TrimSpace(rec.TenantID),
			computerID:   strings.TrimSpace(rec.ComputerID),
			agentActorID: strings.TrimSpace(rec.AgentActorID),
			isLocalModel: rec.IsLocalModel,
			dispatchedAt: now,
		}
	}
	s.mu.Unlock()
}

// NoteTaskSettled explicitly releases the tracked concurrency lease for taskID
// and schedules a follow-up sweep so deferred recoveries can claim the freed slot.
func (s *Service) NoteTaskSettled(taskID string) {
	if s == nil {
		return
	}
	trimmed := strings.TrimSpace(taskID)
	if trimmed == "" {
		return
	}
	s.mu.Lock()
	_, removed := s.activeTaskDispatches[trimmed]
	delete(s.activeTaskDispatches, trimmed)
	s.mu.Unlock()
	if removed {
		s.scheduleWorkSettledSweep("", "")
	}
}
