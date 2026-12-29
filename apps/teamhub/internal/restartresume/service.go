package restartresume

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math/rand/v2"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Options configures L2 restart-resume timing, logging, and deterministic test hooks.
type Options struct {
	ParentCtx       context.Context
	Logger          *slog.Logger
	SettleWindow    time.Duration // 0 => DefaultSettleWindow (20s); <0 => 0
	StaggerMin      time.Duration // 0 => DefaultStaggerFloor (3s); <0 => 0
	StaggerMax      time.Duration // 0 => DefaultStaggerCeiling (5s); <0 => 0
	SweepBatchLimit int32         // <=0 => DefaultSweepBatchLimit (50)
	Now             func() time.Time
	JitterFraction  func() float64 // returns [0, 1); nil uses math/rand/v2
	// TaskSweep invokes InterruptedTaskWatchdog after stagger follow-ups or
	// work-settled slot releases so waiting Delegated Tasks drain promptly.
	TaskSweep func(ctx context.Context) error
}

type taskDispatchLease struct {
	taskID       string
	tenantID     string
	computerID   string
	agentActorID string
	isLocalModel bool
	dispatchedAt time.Time
}

// Service coordinates L2 Restart-Resume Recovery across Room Meta chats,
// user-triggered Document Runs, and the shared Delegated Task gate.
type Service struct {
	pool                 *pgxpool.Pool
	logger               *slog.Logger
	settleWindow         time.Duration
	staggerMin           time.Duration
	staggerMax           time.Duration
	sweepBatchLimit      int32
	nowFn                func() time.Time
	customNowFn          func() time.Time
	jitterFn             func() float64
	activeTaskReconciler func(ctx context.Context, taskIDs []string) (map[string]bool, error)

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup

	mu                   sync.Mutex
	closed               bool
	computerOnlineAt     map[string]time.Time
	lastDispatchByComp   map[string]time.Time
	pendingCompSweeps    map[string]struct{}
	lastCompSweepAt      map[string]time.Time
	pendingWorkSweep     bool
	workSweepDirty       bool
	workSweepFallback    time.Duration
	workSweepTenantID    string
	workSweepActorID     string
	activeTaskDispatches map[string]taskDispatchLease
	taskSweep            func(ctx context.Context) error
}

// New builds an L2 Restart-Resume Recovery Service backed by pool.
func New(pool *pgxpool.Pool, opts Options) *Service {
	parent := opts.ParentCtx
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithCancel(parent)
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	settle := opts.SettleWindow
	switch {
	case settle == 0:
		settle = DefaultSettleWindow
	case settle < 0:
		settle = 0
	}
	staggerMin := opts.StaggerMin
	switch {
	case staggerMin == 0:
		staggerMin = DefaultStaggerFloor
	case staggerMin < 0:
		staggerMin = 0
	}
	staggerMax := opts.StaggerMax
	switch {
	case staggerMax == 0:
		staggerMax = DefaultStaggerCeiling
	case staggerMax < 0:
		staggerMax = 0
	}
	if staggerMax < staggerMin {
		staggerMax = staggerMin
	}
	batchLimit := opts.SweepBatchLimit
	if batchLimit <= 0 {
		batchLimit = DefaultSweepBatchLimit
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	jitterFn := opts.JitterFraction
	if jitterFn == nil {
		jitterFn = rand.Float64
	}
	return &Service{
		pool:                 pool,
		logger:               logger,
		settleWindow:         settle,
		staggerMin:           staggerMin,
		staggerMax:           staggerMax,
		sweepBatchLimit:      batchLimit,
		nowFn:                nowFn,
		customNowFn:          opts.Now,
		jitterFn:             jitterFn,
		ctx:                  ctx,
		cancel:               cancel,
		computerOnlineAt:     make(map[string]time.Time),
		lastDispatchByComp:   make(map[string]time.Time),
		pendingCompSweeps:    make(map[string]struct{}),
		lastCompSweepAt:      make(map[string]time.Time),
		activeTaskDispatches: make(map[string]taskDispatchLease),
		taskSweep:            opts.TaskSweep,
	}
}

// SetTaskSweep registers the callback that sweeps waiting Delegated Tasks
// after stagger delays or concurrency slot releases.
func (s *Service) SetTaskSweep(fn func(ctx context.Context) error) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.taskSweep = fn
	s.mu.Unlock()
}

func (s *Service) getTaskSweep() func(ctx context.Context) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	fn := s.taskSweep
	s.mu.Unlock()
	return fn
}

func (s *Service) runTaskSweep(ctx context.Context) {
	fn := s.getTaskSweep()
	if fn == nil {
		return
	}
	if err := fn(ctx); err != nil && s.ctx.Err() == nil {
		s.logger.WarnContext(ctx, "restart_resume.task_sweep_failed", "error", err)
	}
}

// Close cancels scheduled background recovery sweeps and waits for them to exit.
func (s *Service) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.cancel()
	s.wg.Wait()
}

// OnEpochStarted resets cached per-Computer online timestamps because StartEpoch
// marks all Local Computers offline until they reconnect and reconcile.
func (s *Service) OnEpochStarted() {
	if s == nil {
		return
	}
	s.mu.Lock()
	clear(s.computerOnlineAt)
	clear(s.lastCompSweepAt)
	clear(s.lastDispatchByComp)
	clear(s.activeTaskDispatches)
	s.mu.Unlock()
}

// OnComputerOffline clears cached online timestamp for computerID so a later
// reconnect enforces a fresh settle window.
func (s *Service) OnComputerOffline(computerID string) {
	cid := strings.TrimSpace(computerID)
	if s == nil || cid == "" {
		return
	}
	s.mu.Lock()
	delete(s.computerOnlineAt, cid)
	delete(s.lastCompSweepAt, cid)
	delete(s.lastDispatchByComp, cid)
	s.mu.Unlock()
}

func (s *Service) computerOnlineTime(computerID string) (time.Time, bool) {
	cid := strings.TrimSpace(computerID)
	if s == nil || cid == "" {
		return time.Time{}, false
	}
	s.mu.Lock()
	onlineAt, ok := s.computerOnlineAt[cid]
	s.mu.Unlock()
	if !ok || onlineAt.IsZero() {
		return time.Time{}, false
	}
	return onlineAt.UTC(), true
}

// effectiveStalenessNow anchors the StalenessWindowMinutes check at the
// Computer's continuous online timestamp when it reconnected after
// lastActivityAt, so Bots waiting in the concurrency queue do not expire while
// earlier recoveries run. Overnight/offline Computers still measure full
// downtime up to reconnect, and real now enforces hard 24h ManualCTARetention.
func (s *Service) effectiveStalenessNow(computerID string, lastActivityAt, now time.Time) time.Time {
	nowUTC := now.UTC()
	if lastActivityAt.IsZero() {
		return nowUTC
	}
	onlineAt, ok := s.computerOnlineTime(computerID)
	if !ok || onlineAt.Before(lastActivityAt.UTC()) || onlineAt.After(nowUTC) {
		return nowUTC
	}
	return onlineAt
}

// OnComputerOnline records when computerID first came online and triggers a
// bounded, deduplicated background sweep after settleWindow elapses.
func (s *Service) OnComputerOnline(tenantID, computerID string) bool {
	cid := strings.TrimSpace(computerID)
	if s == nil || s.pool == nil || cid == "" {
		return false
	}
	now := s.nowFn()
	s.mu.Lock()
	if s.closed || s.ctx.Err() != nil {
		s.mu.Unlock()
		return false
	}
	if _, seen := s.computerOnlineAt[cid]; !seen {
		s.computerOnlineAt[cid] = now
	}
	if _, pending := s.pendingCompSweeps[cid]; pending {
		s.mu.Unlock()
		return false
	}
	if last, ok := s.lastCompSweepAt[cid]; ok && s.settleWindow > 0 && now.Sub(last) < s.settleWindow {
		s.mu.Unlock()
		return false
	}
	s.pendingCompSweeps[cid] = struct{}{}
	s.wg.Add(1)
	s.mu.Unlock()

	delay := s.remainingSettleDelay(cid, now)
	go s.runDelayedComputerSweep(strings.TrimSpace(tenantID), cid, delay)
	return true
}

// OnAgentWorkSettled notifies the scheduler that an active Run settled so
// deferred concurrency-capped recoveries can claim a freed slot. Tracked
// Delegated Task leases are reconciled by exact task ID against live DB state
// for matching (tenantID, agentActorID) instead of popping unrelated tasks.
func (s *Service) OnAgentWorkSettled(ctx context.Context, tenantID, agentActorID string) error {
	if s == nil {
		return nil
	}
	trimmedTenant := strings.TrimSpace(tenantID)
	trimmedActor := strings.TrimSpace(agentActorID)
	if trimmedActor != "" {
		s.mu.Lock()
		var matchingTaskIDs []string
		for taskID, lease := range s.activeTaskDispatches {
			if lease.agentActorID == trimmedActor && (trimmedTenant == "" || lease.tenantID == "" || lease.tenantID == trimmedTenant) {
				matchingTaskIDs = append(matchingTaskIDs, taskID)
			}
		}
		s.mu.Unlock()
		if len(matchingTaskIDs) > 0 {
			s.reconcileTrackedTaskDispatches(ctx, s.nowFn(), matchingTaskIDs)
		}
	}
	if s.pool == nil && s.getTaskSweep() == nil {
		return nil
	}
	s.scheduleWorkSettledSweep(tenantID, agentActorID)
	return nil
}

func (s *Service) scheduleWorkSettledSweep(tenantID, agentActorID string) {
	s.scheduleWorkSweep(tenantID, agentActorID, 0)
}

func (s *Service) scheduleWorkSweep(tenantID, agentActorID string, fallbackDelay time.Duration) {
	if s == nil || (s.pool == nil && s.getTaskSweep() == nil) {
		return
	}
	s.mu.Lock()
	if s.closed || s.isShuttingDown() || s.ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	if s.pendingWorkSweep {
		s.workSweepDirty = true
		if fallbackDelay > s.workSweepFallback {
			s.workSweepFallback = fallbackDelay
		}
		if tenantID != "" {
			s.workSweepTenantID = tenantID
		}
		if agentActorID != "" {
			s.workSweepActorID = agentActorID
		}
		s.mu.Unlock()
		return
	}
	s.pendingWorkSweep = true
	s.workSweepDirty = false
	s.workSweepFallback = fallbackDelay
	s.workSweepTenantID = tenantID
	s.workSweepActorID = agentActorID
	s.wg.Add(1)
	s.mu.Unlock()

	go func() {
		defer s.wg.Done()
		cleared := false
		defer func() {
			// Once ownership is released, a new sweep may already be pending.
			if cleared {
				return
			}
			s.mu.Lock()
			s.clearWorkSweepLocked()
			s.mu.Unlock()
		}()
		for {
			s.mu.Lock()
			if s.closed || s.isShuttingDown() || s.ctx.Err() != nil {
				s.mu.Unlock()
				return
			}
			curFallback := s.workSweepFallback
			curTenant := s.workSweepTenantID
			curActor := s.workSweepActorID
			s.workSweepFallback = 0
			s.mu.Unlock()

			delay := s.nextStaggerDelay()
			if delay <= 0 && curFallback > 0 {
				delay = curFallback
			}
			if delay > 0 && !s.sleepCtx(delay) {
				return
			}

			s.mu.Lock()
			if s.closed || s.isShuttingDown() || s.ctx.Err() != nil {
				s.mu.Unlock()
				return
			}
			s.workSweepDirty = false
			s.mu.Unlock()

			runCtx, cancel := context.WithTimeout(s.ctx, 30*time.Second)
			if _, err := s.Sweep(runCtx); err != nil && s.ctx.Err() == nil {
				s.logger.WarnContext(runCtx, "restart_resume.work_settled_sweep_failed",
					"tenant_id", curTenant, "agent_actor_id", curActor, "error", err)
			}
			s.runTaskSweep(runCtx)
			cancel()

			s.mu.Lock()
			if !s.workSweepDirty || s.closed || s.isShuttingDown() || s.ctx.Err() != nil {
				s.clearWorkSweepLocked()
				cleared = true
				s.mu.Unlock()
				return
			}
			s.mu.Unlock()
		}
	}()
}

func (s *Service) clearWorkSweepLocked() {
	s.pendingWorkSweep = false
	s.workSweepDirty = false
	s.workSweepFallback = 0
}

func (s *Service) remainingSettleDelay(computerID string, now time.Time) time.Duration {
	if s.settleWindow <= 0 {
		return 0
	}
	s.mu.Lock()
	onlineAt, ok := s.computerOnlineAt[computerID]
	s.mu.Unlock()
	if !ok {
		return s.settleWindow
	}
	elapsed := now.Sub(onlineAt)
	if elapsed >= s.settleWindow {
		return 0
	}
	return s.settleWindow - elapsed
}

func (s *Service) runDelayedComputerSweep(tenantID, computerID string, delay time.Duration) {
	defer func() {
		s.mu.Lock()
		delete(s.pendingCompSweeps, computerID)
		s.lastCompSweepAt[computerID] = s.nowFn()
		s.mu.Unlock()
		s.wg.Done()
	}()
	if delay > 0 && !s.sleepCtx(delay) {
		return
	}
	runCtx, cancel := context.WithTimeout(s.ctx, 30*time.Second)
	defer cancel()
	stats, err := s.SweepForComputer(runCtx, computerID)
	if err != nil && s.ctx.Err() == nil {
		s.logger.WarnContext(runCtx, "restart_resume.computer_online_sweep_failed",
			"tenant_id", tenantID, "computer_id", computerID, "error", err)
		return
	}
	if stats.Dispatched > 0 || stats.Suppressed > 0 {
		s.logger.InfoContext(runCtx, "restart_resume.computer_online_sweep_completed",
			"tenant_id", tenantID, "computer_id", computerID,
			"dispatched", stats.Dispatched, "deferred", stats.Deferred, "suppressed", stats.Suppressed)
	}
	if stats.Deferred == 0 {
		s.runTaskSweep(runCtx)
	}
}

func (s *Service) sleepCtx(d time.Duration) bool {
	if d <= 0 {
		return s.ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-s.ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// One clock and one settings snapshot per tenant give the whole batch a
// consistent eligibility boundary. Dispatch checks freshness again before enqueue.
type interruptionBatch struct {
	now      time.Time
	settings map[string]Settings
	hints    map[string]store.RestartResumeShutdownHint
}

// HandleInterruptedRuns records decisions in the caller's transaction. Each
// observed hint applies to all matching runs before it can be consumed.
func (s *Service) HandleInterruptedRuns(ctx context.Context, queries *store.Queries, events []agentruntimestate.InterruptedRunEvent, fromEpochStart bool) (func(), error) {
	if s == nil || s.pool == nil || queries == nil || *queries == (store.Queries{}) {
		return nil, ErrInvalid
	}
	var batch interruptionBatch
	if fromEpochStart {
		batch.hints = make(map[string]store.RestartResumeShutdownHint)
	}
	results := make([]RecordResult, 0, len(events))
	for _, ev := range events {
		// Ordinary failures must not depend on a recovery query. A possible
		// disconnect is checked again against the persistent start timestamp.
		if len(ev.Terminal) > 0 {
			if _, ok := ClassifyTerminalInterrupt(ev.Terminal, true); !ok {
				continue
			}
		}
		obs := InterruptedRunObservation{
			RunID:                 ev.RunID,
			ContextKey:            ev.ContextKey,
			Terminal:              ev.Terminal,
			PreTerminateUpdatedAt: ev.PreTerminateUpdatedAt,
			StartedAt:             ev.StartedAt,
			CreatedAt:             ev.CreatedAt,
		}
		result, err := s.recordInterruptedRun(ctx, queries, obs, &batch)
		if err != nil {
			return nil, fmt.Errorf("record interrupted run %s: %w", ev.RunID, err)
		}
		if result.Recorded {
			results = append(results, result)
		}
	}
	for _, id := range slices.Sorted(maps.Keys(batch.hints)) {
		hint := batch.hints[id]
		n, err := queries.ConsumeObservedShutdownHint(ctx, store.ConsumeObservedShutdownHintParams{
			QuitLifetime: pgtype.Interval{Microseconds: ManualQuitHintTTL.Microseconds(), Valid: true},
			ID:           id, TenantID: hint.TenantID, ComputerID: hint.ComputerID, Cause: hint.Cause,
			ReportedAt: hint.ReportedAt, ExpiresAt: hint.ExpiresAt,
		})
		if err != nil {
			return nil, err
		}
		if n != 1 {
			return nil, fmt.Errorf("shutdown hint changed during epoch: %w", ErrConflict)
		}
	}
	return func() {
		if fromEpochStart {
			s.OnEpochStarted()
		}
		for _, result := range results {
			s.logRecordedRun(ctx, result)
		}
	}, nil
}

// RecordInterruptedRun inspects one newly-failed Run, evaluates all L2 rules,
// persists its sidecar recovery record, and invalidates Room status when a
// manual CTA becomes available.
func (s *Service) RecordInterruptedRun(ctx context.Context, obs InterruptedRunObservation) (RecordResult, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(obs.RunID) == "" {
		return RecordResult{}, ErrInvalid
	}
	var result RecordResult
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		result, err = s.recordInterruptedRun(ctx, store.New(tx), obs, &interruptionBatch{})
		return err
	})
	if errors.Is(err, ErrNotFound) {
		return RecordResult{}, nil
	}
	if err != nil {
		return RecordResult{}, err
	}
	s.logRecordedRun(ctx, result)
	return result, nil
}

func (s *Service) recordInterruptedRun(ctx context.Context, queries *store.Queries, obs InterruptedRunObservation, batch *interruptionBatch) (RecordResult, error) {
	snap, err := queries.GetRestartResumeRunSnapshot(ctx, obs.RunID)
	if errors.Is(err, pgx.ErrNoRows) {
		return RecordResult{}, ErrNotFound
	}
	if err != nil {
		return RecordResult{}, err
	}
	// An early observer must never reserve the insert for a still-active Run.
	if snap.Status != "failed" || snap.ExecContextKind == "alter_ego" {
		return RecordResult{}, nil
	}
	terminal := obs.Terminal
	if len(terminal) == 0 {
		terminal = snap.Terminal
	}
	hadStarted := snap.StartedAt.Valid || (obs.StartedAt != nil && !obs.StartedAt.IsZero())
	terminalCause, recoverable := ClassifyTerminalInterrupt(terminal, hadStarted)
	if !recoverable {
		return RecordResult{}, nil
	}

	if batch.settings == nil {
		batch.now, err = s.databaseNow(ctx, queries)
		if err != nil {
			return RecordResult{}, err
		}
		batch.settings = make(map[string]Settings)
	}
	now := batch.now

	runStart := snap.CreatedAt.Time.UTC()
	if snap.StartedAt.Valid {
		runStart = snap.StartedAt.Time.UTC()
	} else if obs.StartedAt != nil && !obs.StartedAt.IsZero() {
		runStart = obs.StartedAt.UTC()
	}
	shutdownHintCause := ""
	hint, hintErr := queries.GetActiveRestartResumeShutdownHintForRun(ctx, store.GetActiveRestartResumeShutdownHintForRunParams{
		TenantID:     snap.TenantID,
		ComputerID:   snap.ComputerID,
		RunStartedAt: pgtype.Timestamptz{Time: runStart, Valid: true},
	})
	if hintErr == nil {
		shutdownHintCause = hint.Cause
	} else if !errors.Is(hintErr, pgx.ErrNoRows) {
		return RecordResult{}, hintErr
	}
	effectiveCause := ResolveEffectiveCause(terminalCause, shutdownHintCause)

	replied, err := lookupReplyDelivered(ctx, queries, snap.ContextKey, snap.RunID)
	if err != nil {
		return RecordResult{}, err
	}

	settings, ok := batch.settings[snap.TenantID]
	if !ok {
		settings, err = s.settingsAt(ctx, queries, snap.TenantID, now)
		if err != nil {
			return RecordResult{}, err
		}
		batch.settings[snap.TenantID] = settings
	}

	var priorLink *PriorRecoveryLink
	priorRow, priorErr := queries.GetRestartRecoveryByResumedRunID(ctx, snap.RunID)
	if priorErr == nil {
		priorLink = &PriorRecoveryLink{
			RootRunID:      priorRow.RootRunID,
			AttemptNumber:  priorRow.AttemptNumber,
			RecoveryOrigin: priorRow.RecoveryOrigin.String,
		}
	} else if !errors.Is(priorErr, pgx.ErrNoRows) {
		return RecordResult{}, priorErr
	}

	lastActivity := ComputeLastActivityAt(
		optionalTimePtr(snap.FinishedAt),
		optionalTimePtr(snap.LastStatusEventCreatedAt),
		obs.PreTerminateUpdatedAt,
		optionalTimePtr(snap.StartedAt),
		snap.CreatedAt.Time.UTC(),
	)

	decision := EvaluateEligibility(EligibilityInput{
		RunID:                    snap.RunID,
		RunStatus:                snap.Status,
		ExecContextKind:          snap.ExecContextKind,
		ResolvedVisibilityKind:   snap.ResolvedVisibilityKind,
		ServesChat:               snap.ServesChat,
		InterruptedCause:         effectiveCause,
		LastActivityAt:           lastActivity,
		StartedAt:                optionalTimePtr(snap.StartedAt),
		FinishedAt:               optionalTimePtr(snap.FinishedAt),
		Now:                      now,
		Settings:                 settings,
		SettleWindow:             s.eligibilitySettleWindow(),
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
		PriorRecovery:            priorLink,
	})

	statusRoomID := snap.StatusRoomID
	if !statusRoomID.Valid && snap.ExecContextKind == "meta" && snap.ExecRoomID.Valid {
		statusRoomID = snap.ExecRoomID
	}

	saved, err := queries.InsertInterruptedRecovery(ctx, store.InsertInterruptedRecoveryParams{
		SourceRunID:       snap.RunID,
		RootRunID:         decision.RootRunID,
		ContextKey:        snap.ContextKey,
		TenantID:          snap.TenantID,
		StatusRoomID:      statusRoomID,
		InterruptedCause:  effectiveCause,
		LastActivityAt:    pgtype.Timestamptz{Time: lastActivity.UTC(), Valid: true},
		AttemptNumber:     decision.AttemptNumber,
		RecoveryState:     decision.State,
		SuppressionReason: optionalText(decision.SuppressionReason),
		NextEligibleAt:    optionalTimestamptz(decision.NextEligibleAt),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return RecordResult{}, nil
	}
	if err != nil {
		return RecordResult{}, err
	}

	if hintErr == nil && batch.hints != nil {
		if prev, ok := batch.hints[hint.ID]; ok && prev != hint {
			return RecordResult{}, ErrConflict
		}
		batch.hints[hint.ID] = hint
	}

	if statusRoomID.Valid && statusRoomID.String != "" && isManualCTASurfaceState(decision.State) {
		if err := publishRoomRunInvalidation(ctx, queries, snap.TenantID, statusRoomID.String); err != nil {
			return RecordResult{}, err
		}
	}

	return RecordResult{
		Recorded:          true,
		contextKey:        saved.ContextKey,
		SourceRunID:       saved.SourceRunID,
		RootRunID:         saved.RootRunID,
		RecoveryState:     saved.RecoveryState,
		SuppressionReason: saved.SuppressionReason.String,
		InterruptedCause:  saved.InterruptedCause,
		AttemptNumber:     saved.AttemptNumber,
		NextEligibleAt:    optionalTimePtr(saved.NextEligibleAt),
	}, nil
}

func (s *Service) logRecordedRun(ctx context.Context, saved RecordResult) {
	if !saved.Recorded {
		return
	}
	s.logger.InfoContext(ctx, "restart_resume.candidate_recorded",
		"source_run_id", saved.SourceRunID,
		"root_run_id", saved.RootRunID,
		"context_key", saved.contextKey,
		"cause", saved.InterruptedCause,
		"recovery_state", saved.RecoveryState,
		"suppression_reason", saved.SuppressionReason,
		"attempt_number", saved.AttemptNumber,
	)
}

// ManualResumeRun handles POST /v1/rooms/:roomId/runs/:runId/resume. It is
// idempotent per request_id, resets the automatic crash-loop breaker for this
// manual action, preserves external_taint & policy_mode verbatim, and creates
// zero duplicate chat messages.
func (s *Service) ManualResumeRun(ctx context.Context, tenantID, roomID, sourceRunID, requestID string) (ManualResumeResult, error) {
	trimmedRun := strings.TrimSpace(sourceRunID)
	trimmedReq := strings.TrimSpace(requestID)
	trimmedRoom := strings.TrimSpace(roomID)
	trimmedTenant := strings.TrimSpace(tenantID)
	if s == nil || s.pool == nil ||
		!isValidIdentifierToken(sourceRunID, 256) ||
		!isValidIdentifierToken(requestID, 256) ||
		trimmedRoom == "" ||
		trimmedTenant == "" {
		return ManualResumeResult{}, ErrInvalid
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ManualResumeResult{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)

	contextKey, err := queries.GetAgentLocalRunContextKey(ctx, trimmedRun)
	if errors.Is(err, pgx.ErrNoRows) {
		return ManualResumeResult{}, ErrNotFound
	}
	if err != nil {
		return ManualResumeResult{}, err
	}
	// Lock the execution context row (FOR NO KEY UPDATE) to guarantee L1 ∩ L2 = ∅.
	if _, err := queries.LockAgentExecutionContext(ctx, contextKey); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ManualResumeResult{}, ErrNotFound
		}
		return ManualResumeResult{}, err
	}

	snap, err := queries.GetRestartResumeRunSnapshot(ctx, trimmedRun)
	if errors.Is(err, pgx.ErrNoRows) {
		return ManualResumeResult{}, ErrNotFound
	}
	if err != nil {
		return ManualResumeResult{}, err
	}
	if snap.TenantID != trimmedTenant || !runBelongsToRoom(snap, trimmedRoom) {
		return ManualResumeResult{}, ErrNotFound
	}

	existingRec, recErr := queries.GetRestartRecoveryBySourceRunID(ctx, trimmedRun)
	if recErr != nil && !errors.Is(recErr, pgx.ErrNoRows) {
		return ManualResumeResult{}, recErr
	}
	if recErr == nil && existingRec.ResumedRunID.Valid && existingRec.ResumedRunID.String != "" {
		if existingRec.ManualRequestID.Valid && existingRec.ManualRequestID.String == trimmedReq {
			return ManualResumeResult{
				SourceRunID:    trimmedRun,
				Status:         "resumed",
				ResumedRunID:   existingRec.ResumedRunID.String,
				AgentActorID:   snap.AgentActorID,
				RecoveryOrigin: existingRec.RecoveryOrigin.String,
			}, nil
		}
		return ManualResumeResult{
			SourceRunID:    trimmedRun,
			Status:         "already_resumed",
			ResumedRunID:   existingRec.ResumedRunID.String,
			AgentActorID:   snap.AgentActorID,
			RecoveryOrigin: existingRec.RecoveryOrigin.String,
		}, nil
	}

	if snap.Status == "queued" || snap.Status == "running" || snap.HasActiveRunOnContext {
		return ManualResumeResult{
			SourceRunID:  trimmedRun,
			Status:       "already_active",
			AgentActorID: snap.AgentActorID,
		}, nil
	}

	cause, recoverable := ClassifyTerminalInterrupt(snap.Terminal, snap.StartedAt.Valid)
	if !recoverable ||
		snap.Status != "failed" ||
		(snap.ExecContextKind != "meta" && snap.ExecContextKind != "document") ||
		snap.TerminatedAt.Valid ||
		snap.TaskArchiveSuspended ||
		snap.RegistrationStatus != "active" ||
		(snap.ExecContextKind == "meta" && !snap.RoomAuthorized) ||
		(snap.ExecContextKind == "document" && !snap.DocumentRunClaimable) ||
		!snap.HasInitialInputs ||
		snap.SupersededByNewerRun ||
		snap.HasCanceledRoomMessages ||
		snap.HasOpenNonNativeDecision ||
		!isEligibleVisibility(snap.ExecContextKind, snap.ResolvedVisibilityKind, snap.ServesChat) {
		return ManualResumeResult{
			SourceRunID:  trimmedRun,
			Status:       "not_resumable",
			AgentActorID: snap.AgentActorID,
		}, nil
	}

	replied, err := lookupReplyDelivered(ctx, queries, snap.ContextKey, snap.RunID)
	if err != nil {
		return ManualResumeResult{}, err
	}
	if replied {
		return ManualResumeResult{
			SourceRunID:  trimmedRun,
			Status:       "not_resumable",
			AgentActorID: snap.AgentActorID,
		}, nil
	}

	lastActivity := ComputeLastActivityAt(
		optionalTimePtr(snap.FinishedAt),
		optionalTimePtr(snap.LastStatusEventCreatedAt),
		nil,
		optionalTimePtr(snap.StartedAt),
		snap.CreatedAt.Time.UTC(),
	)
	effectiveCause := cause
	if recErr == nil {
		if existingRec.InterruptedCause != "" {
			effectiveCause = existingRec.InterruptedCause
		}
		if existingRec.LastActivityAt.Valid {
			lastActivity = existingRec.LastActivityAt.Time.UTC()
		}
	}
	now, err := s.databaseNow(ctx, queries)
	if err != nil {
		return ManualResumeResult{}, err
	}
	if (recErr == nil && existingRec.RecoveryState == StateExpired) ||
		(!lastActivity.IsZero() && now.Sub(lastActivity.UTC()) > ManualCTARetention) {
		return ManualResumeResult{
			SourceRunID:  trimmedRun,
			Status:       "not_resumable",
			AgentActorID: snap.AgentActorID,
		}, nil
	}

	newRunID := ids.Prefixed("local-run-")
	if err := enqueueRecoveryRunTx(ctx, queries, snap, newRunID); err != nil {
		return ManualResumeResult{}, err
	}

	statusRoomID := snap.StatusRoomID
	if !statusRoomID.Valid && snap.ExecContextKind == "meta" && snap.ExecRoomID.Valid {
		statusRoomID = snap.ExecRoomID
	}

	// Manual resume resets the automatic crash-loop chain (attempt_number = 0,
	// recovery_origin = manual_resume) so the user's explicit action starts fresh.
	if _, err := queries.UpsertRestartRecoveryRecord(ctx, store.UpsertRestartRecoveryRecordParams{
		SourceRunID:      trimmedRun,
		RootRunID:        trimmedRun,
		ContextKey:       snap.ContextKey,
		TenantID:         snap.TenantID,
		StatusRoomID:     statusRoomID,
		InterruptedCause: effectiveCause,
		LastActivityAt:   pgtype.Timestamptz{Time: lastActivity.UTC(), Valid: true},
		AttemptNumber:    0,
		RecoveryState:    StateResumed,
		ResumedRunID:     optionalText(newRunID),
		RecoveryOrigin:   optionalText(OriginManualResume),
		ManualRequestID:  optionalText(trimmedReq),
	}); err != nil {
		return ManualResumeResult{}, err
	}

	err = publishRecoveryRunQueuedTx(ctx, queries, snap, newRunID)
	if err != nil {
		return ManualResumeResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ManualResumeResult{}, err
	}

	s.logger.InfoContext(ctx, "restart_resume.manual_resumed",
		"source_run_id", trimmedRun,
		"resumed_run_id", newRunID,
		"room_id", trimmedRoom,
		"tenant_id", trimmedTenant,
	)

	return ManualResumeResult{
		SourceRunID:    trimmedRun,
		Status:         "resumed",
		ResumedRunID:   newRunID,
		AgentActorID:   snap.AgentActorID,
		RecoveryOrigin: OriginManualResume,
	}, nil
}

func enqueueRecoveryRunTx(ctx context.Context, queries *store.Queries, snap store.GetRestartResumeRunSnapshotRow, newRunID string) error {
	if _, err := queries.CreateRecoveryAgentLocalRun(ctx, store.CreateRecoveryAgentLocalRunParams{
		NewRunID:    newRunID,
		SourceRunID: snap.RunID,
		ContextKey:  snap.ContextKey,
	}); err != nil {
		return err
	}
	copied, err := queries.CopyRecoveryRunInitialInputs(ctx, store.CopyRecoveryRunInitialInputsParams{
		NewRunID:    newRunID,
		SourceRunID: snap.RunID,
		ContextKey:  snap.ContextKey,
	})
	if err != nil {
		return err
	}
	if copied == 0 {
		return ErrConflict
	}
	if _, err := queries.BumpAgentExecutionContextStateRevision(ctx, snap.ContextKey); err != nil {
		return err
	}
	return nil
}

func publishRecoveryRunQueuedTx(ctx context.Context, queries *store.Queries, snap store.GetRestartResumeRunSnapshotRow, newRunID string) error {
	if err := agentruntimestate.ProjectQueuedRecoveryRun(ctx, queries, newRunID); err != nil {
		return err
	}
	if err := queries.PublishAgentInboxWake(ctx, store.PublishAgentInboxWakeParams{
		Kind:       "run.queued",
		ContextKey: snap.ContextKey,
	}); err != nil {
		return err
	}
	roomID := snap.StatusRoomID.String
	if roomID == "" && snap.ExecRoomID.Valid {
		roomID = snap.ExecRoomID.String
	}
	if roomID != "" {
		if err := publishRoomRunInvalidation(ctx, queries, snap.TenantID, roomID); err != nil {
			return err
		}
	}
	return nil
}

func lookupReplyDelivered(ctx context.Context, queries *store.Queries, contextKey, runID string) (bool, error) {
	params := store.GetAgentLocalRunReplyDeliveredParams{
		ContextKey: contextKey,
		RunID:      runID,
	}
	replied, err := queries.GetAgentLocalRunReplyDelivered(ctx, params)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return replied, err
}

func publishRoomRunInvalidation(ctx context.Context, queries *store.Queries, tenantID, roomID string) error {
	params := store.PublishRoomRunStatusInvalidationParams{
		TenantID: tenantID,
		RoomID:   roomID,
	}
	return queries.PublishRoomRunStatusInvalidation(ctx, params)
}

func (s *Service) isShuttingDown() bool {
	select {
	case <-s.ctx.Done():
		return true
	default:
		return false
	}
}

func (s *Service) eligibilitySettleWindow() time.Duration {
	if s.settleWindow <= 0 {
		return -1
	}
	return s.settleWindow
}

func (s *Service) databaseNow(ctx context.Context, queries *store.Queries) (time.Time, error) {
	if s.customNowFn != nil {
		return s.customNowFn().UTC(), nil
	}
	dbNow, err := queries.RestartResumeDatabaseNow(ctx)
	if err != nil {
		return time.Time{}, err
	}
	if dbNow.Valid {
		return dbNow.Time.UTC(), nil
	}
	return time.Time{}, ErrInvalid
}

func runBelongsToRoom(snap store.GetRestartResumeRunSnapshotRow, roomID string) bool {
	if snap.StatusRoomID.Valid && snap.StatusRoomID.String == roomID {
		return true
	}
	return snap.ExecContextKind == "meta" && snap.ExecRoomID.Valid && snap.ExecRoomID.String == roomID
}

func isManualCTASurfaceState(state string) bool {
	switch state {
	case StateStaleManualOnly, StateSuppressedManualQuit, StateSuppressedDisabled, StateCapExhausted:
		return true
	default:
		return false
	}
}

func optionalText(v string) pgtype.Text {
	return pgtype.Text{String: v, Valid: v != ""}
}

func optionalTimePtr(ts pgtype.Timestamptz) *time.Time {
	if !ts.Valid {
		return nil
	}
	t := ts.Time.UTC()
	return &t
}

func optionalTimestamptz(t *time.Time) pgtype.Timestamptz {
	if t == nil || t.IsZero() {
		return pgtype.Timestamptz{}
	}
	return pgtype.Timestamptz{Time: t.UTC(), Valid: true}
}
