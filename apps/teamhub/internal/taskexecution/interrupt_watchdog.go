package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// InterruptedTaskCandidate describes one non-archived idle Task paused in
// waiting state with wake_source="interrupt_recovery".
type InterruptedTaskCandidate struct {
	TaskID                       string
	TenantID                     string
	Title                        string
	Generation                   int64
	ExecutionRevision            int64
	WaitReason                   string
	ExecutionUpdatedAt           time.Time
	UpdatedAt                    time.Time
	AgentActorID                 string
	ComputerID                   string
	ComputerStatus               string
	LatestInterruptFactPayload   []byte
	LatestInterruptFactCreatedAt *time.Time
}

// InterruptedTaskWatchdogStore abstracts PostgreSQL access for
// InterruptedTaskWatchdog so production sweeps and concurrent unit tests share
// identical orchestration logic.
type InterruptedTaskWatchdogStore interface {
	DatabaseNow(ctx context.Context) (time.Time, error)
	ListInterruptedTasks(ctx context.Context, computerID string, limit int32) ([]InterruptedTaskCandidate, error)
	ProcessInterruptedTask(
		ctx context.Context,
		candidate InterruptedTaskCandidate,
		opts InterruptResumeOptions,
	) (InterruptResumeDecision, error)
}

// InterruptRecoveryGateRequest carries the structured metadata required to
// check unified L2 restart-resume policy and shared wake budgets for a Task.
type InterruptRecoveryGateRequest struct {
	TaskID         string
	TenantID       string
	ComputerID     string
	AgentActorID   string
	LastActivityAt time.Time
	Now            time.Time
}

// InterruptTaskDispatchRecord identifies one auto-resumed Delegated Task for
// exact task-scoped concurrency tracking in the unified recovery gate.
type InterruptTaskDispatchRecord struct {
	TaskID       string
	TenantID     string
	ComputerID   string
	AgentActorID string
	IsLocalModel bool
	DispatchedAt time.Time
}

// InterruptRecoveryGateDecision reports whether an interrupted Delegated Task
// may auto-resume now, should be deferred for a later slot, or is suppressed.
type InterruptRecoveryGateDecision struct {
	Allow        bool
	Defer        bool
	Reason       string
	IsLocalModel bool
}

// InterruptRecoveryGate unifies Delegated Task recovery with the TeamHub L2
// restart-resume settings, staleness cutoff, priority, and concurrency/stagger
// budget while preserving Task-level max-3 escalation semantics.
type InterruptRecoveryGate interface {
	EvaluateTaskCandidate(ctx context.Context, req InterruptRecoveryGateRequest) (InterruptRecoveryGateDecision, error)
	NoteTaskDispatched(rec InterruptTaskDispatchRecord)
}

// InterruptedTaskWatchdogOptions configures stability grace, batch limit,
// consecutive auto-resume circuit breaker, unified recovery gate, and logger.
type InterruptedTaskWatchdogOptions struct {
	// GraceWindow delays automatic recovery after interruption when no explicit
	// resume_after timestamp is recorded in the fact payload. Zero defaults to
	// DefaultInterruptRecoveryGrace; a negative value disables the fallback delay.
	GraceWindow time.Duration
	// BatchLimit bounds candidates scanned per sweep. <= 0 defaults to
	// DefaultInterruptWatchdogBatchLimit.
	BatchLimit int32
	// MaxAutoResumes caps consecutive automatic interrupt resumes before
	// escalating to manual intervention. Zero defaults to
	// MaxAutoInterruptResumes; a negative value disables the cap.
	MaxAutoResumes int
	// RecoveryGate applies unified L2 staleness, enabled toggle, manual-quit
	// suppression, and shared concurrency/stagger budgets when non-nil.
	RecoveryGate InterruptRecoveryGate
	// Logger receives structured task_execution.interrupt_watchdog_* events.
	Logger *slog.Logger
}

// InterruptedTaskWatchdogSweepStats summarizes one InterruptedTaskWatchdog sweep.
type InterruptedTaskWatchdogSweepStats struct {
	Scanned         int
	Due             int
	NotDue          int
	WaitingComputer int
	Resumed         int
	Escalated       int
	Skipped         int
	Failed          int
}

// InterruptedTaskWatchdog recovers Tasks interrupted by LingerX updates,
// restarts, or transient Local Computer disconnects once their bound Computer
// is back online and the stability/backoff grace window has elapsed.
type InterruptedTaskWatchdog struct {
	store          InterruptedTaskWatchdogStore
	graceWindow    time.Duration
	batchLimit     int32
	maxAutoResumes int
	recoveryGate   InterruptRecoveryGate
	logger         *slog.Logger
}

// NewInterruptedTaskWatchdog builds an InterruptedTaskWatchdog backed by pool.
func NewInterruptedTaskWatchdog(pool *pgxpool.Pool, opts InterruptedTaskWatchdogOptions) *InterruptedTaskWatchdog {
	var st InterruptedTaskWatchdogStore
	if pool != nil {
		st = &pgInterruptedTaskWatchdogStore{pool: pool}
	}
	return NewInterruptedTaskWatchdogWithStore(st, opts)
}

// NewInterruptedTaskWatchdogWithStore builds an InterruptedTaskWatchdog over an
// injected store implementation.
func NewInterruptedTaskWatchdogWithStore(st InterruptedTaskWatchdogStore, opts InterruptedTaskWatchdogOptions) *InterruptedTaskWatchdog {
	grace := opts.GraceWindow
	switch {
	case grace == 0:
		grace = DefaultInterruptRecoveryGrace
	case grace < 0:
		grace = 0
	}
	batchLimit := opts.BatchLimit
	if batchLimit <= 0 {
		batchLimit = DefaultInterruptWatchdogBatchLimit
	}
	maxResumes := opts.MaxAutoResumes
	if maxResumes == 0 {
		maxResumes = MaxAutoInterruptResumes
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &InterruptedTaskWatchdog{
		store:          st,
		graceWindow:    grace,
		batchLimit:     batchLimit,
		maxAutoResumes: maxResumes,
		recoveryGate:   opts.RecoveryGate,
		logger:         logger,
	}
}

// ResolveInterruptResumeAfter determines when an interrupted Task becomes
// eligible for automatic recovery from structured fact metadata, falling back
// to ExecutionUpdatedAt / UpdatedAt + grace.
func ResolveInterruptResumeAfter(candidate InterruptedTaskCandidate, grace time.Duration) (resumeAfter time.Time, reason string, eligible bool) {
	if grace < 0 {
		grace = 0
	}
	if len(candidate.LatestInterruptFactPayload) > 0 {
		var payload interruptFactPayloadView
		if json.Unmarshal(candidate.LatestInterruptFactPayload, &payload) == nil {
			reason = strings.TrimSpace(payload.InterruptReason)
			if !payload.AutoResumeEligible || isExplicitCancelInterruptPayload(payload) {
				return time.Time{}, reason, false
			}
			if ts, ok := parseRFC3339Optional(payload.ResumeAfter); ok {
				return ts, reason, true
			}
			anchor := candidate.ExecutionUpdatedAt
			if anchor.IsZero() && candidate.LatestInterruptFactCreatedAt != nil {
				anchor = *candidate.LatestInterruptFactCreatedAt
			}
			if anchor.IsZero() {
				anchor = candidate.UpdatedAt
			}
			if !anchor.IsZero() {
				return anchor.UTC().Add(grace), reason, true
			}
			return time.Time{}, reason, true
		}
	}
	return time.Time{}, "", false
}

// IsInterruptResumeDue reports whether resumeAfter has elapsed by now.
func IsInterruptResumeDue(resumeAfter, now time.Time) bool {
	if resumeAfter.IsZero() {
		return true
	}
	return !now.UTC().Before(resumeAfter.UTC())
}

// Sweep scans all eligible interrupted Tasks across tenants and resumes due
// Tasks whose bound Computer is online (or escalates Tasks at the resume cap).
func (w *InterruptedTaskWatchdog) Sweep(ctx context.Context) (InterruptedTaskWatchdogSweepStats, error) {
	return w.sweep(ctx, "", InterruptResumeSourceWatchdog)
}

// SweepForComputer scans eligible interrupted Tasks bound to computerID after
// that Computer reconnects online.
func (w *InterruptedTaskWatchdog) SweepForComputer(ctx context.Context, computerID string) (InterruptedTaskWatchdogSweepStats, error) {
	trimmed := strings.TrimSpace(computerID)
	if trimmed == "" {
		return InterruptedTaskWatchdogSweepStats{}, nil
	}
	return w.sweep(ctx, trimmed, InterruptResumeSourceComputerOnline)
}

func (w *InterruptedTaskWatchdog) sweep(ctx context.Context, computerID, source string) (InterruptedTaskWatchdogSweepStats, error) {
	var stats InterruptedTaskWatchdogSweepStats
	if w == nil || w.store == nil {
		return stats, nil
	}
	if err := ctx.Err(); err != nil {
		return stats, err
	}
	now, err := w.store.DatabaseNow(ctx)
	if err != nil {
		if ctx.Err() == nil {
			w.logger.WarnContext(ctx, "task_execution.interrupt_watchdog_sweep_failed",
				"stage", "database_now",
				"source", source,
				"computer_id", computerID,
				"error", err,
			)
		}
		return stats, err
	}
	candidates, err := w.store.ListInterruptedTasks(ctx, computerID, w.batchLimit)
	if err != nil {
		if ctx.Err() == nil {
			w.logger.WarnContext(ctx, "task_execution.interrupt_watchdog_sweep_failed",
				"stage", "list_candidates",
				"source", source,
				"computer_id", computerID,
				"error", err,
			)
		}
		return stats, err
	}
	stats.Scanned = len(candidates)

	var errs []error
	for _, candidate := range candidates {
		if err := ctx.Err(); err != nil {
			return stats, err
		}
		if candidate.ComputerID != "" && candidate.ComputerStatus != "online" {
			stats.WaitingComputer++
			continue
		}
		resumeAfter, reason, eligible := ResolveInterruptResumeAfter(candidate, w.graceWindow)
		if !eligible {
			stats.Skipped++
			w.logger.DebugContext(ctx, "task_execution.interrupt_watchdog_skipped",
				"task_id", candidate.TaskID,
				"tenant_id", candidate.TenantID,
				"source", source,
				"reason", "not_auto_resume_eligible",
			)
			continue
		}
		if !IsInterruptResumeDue(resumeAfter, now) {
			stats.NotDue++
			continue
		}
		var gateDecision InterruptRecoveryGateDecision
		if w.recoveryGate != nil {
			lastActivity := candidateLastActivityAt(candidate)
			var gateErr error
			gateDecision, gateErr = w.recoveryGate.EvaluateTaskCandidate(ctx, InterruptRecoveryGateRequest{
				TaskID:         candidate.TaskID,
				TenantID:       candidate.TenantID,
				ComputerID:     candidate.ComputerID,
				AgentActorID:   candidate.AgentActorID,
				LastActivityAt: lastActivity,
				Now:            now,
			})
			if gateErr != nil {
				stats.Failed++
				errs = append(errs, gateErr)
				continue
			}
			if !gateDecision.Allow {
				if gateDecision.Defer {
					stats.NotDue++
				} else {
					stats.Skipped++
				}
				w.logger.DebugContext(ctx, "task_execution.interrupt_watchdog_gated",
					"task_id", candidate.TaskID,
					"tenant_id", candidate.TenantID,
					"computer_id", candidate.ComputerID,
					"source", source,
					"defer", gateDecision.Defer,
					"reason", gateDecision.Reason,
				)
				continue
			}
		}
		stats.Due++
		decision, procErr := w.store.ProcessInterruptedTask(ctx, candidate, InterruptResumeOptions{
			ExpectedGeneration:        candidate.Generation,
			ExpectedExecutionRevision: candidate.ExecutionRevision,
			ComputerIDFilter:          computerID,
			Source:                    source,
			MaxAutoResumes:            w.maxAutoResumes,
			Now:                       now,
		})
		if procErr != nil {
			if errors.Is(procErr, context.Canceled) || errors.Is(procErr, context.DeadlineExceeded) {
				return stats, procErr
			}
			stats.Failed++
			errs = append(errs, procErr)
			w.logger.WarnContext(ctx, "task_execution.interrupt_watchdog_task_failed",
				"task_id", candidate.TaskID,
				"tenant_id", candidate.TenantID,
				"generation", candidate.Generation,
				"execution_revision", candidate.ExecutionRevision,
				"computer_id", candidate.ComputerID,
				"source", source,
				"error", procErr,
			)
			continue
		}
		resolvedReason := decision.InterruptReason
		if resolvedReason == "" {
			resolvedReason = reason
		}
		switch decision.Outcome {
		case InterruptResumeOutcomeResumed:
			stats.Resumed++
			if w.recoveryGate != nil {
				w.recoveryGate.NoteTaskDispatched(InterruptTaskDispatchRecord{
					TaskID:       candidate.TaskID,
					TenantID:     candidate.TenantID,
					ComputerID:   candidate.ComputerID,
					AgentActorID: candidate.AgentActorID,
					IsLocalModel: gateDecision.IsLocalModel,
					DispatchedAt: now,
				})
			}
			w.logger.InfoContext(ctx, "task_execution.interrupt_watchdog_resumed",
				"task_id", candidate.TaskID,
				"tenant_id", candidate.TenantID,
				"computer_id", decision.ComputerID,
				"source", source,
				"interrupt_reason", resolvedReason,
				"auto_resume_attempt", decision.AutoResumeCount,
				"execution_revision", decision.ExecutionRevision,
			)
		case InterruptResumeOutcomeEscalated:
			stats.Escalated++
			w.logger.WarnContext(ctx, "task_execution.interrupt_watchdog_escalated",
				"task_id", candidate.TaskID,
				"tenant_id", candidate.TenantID,
				"computer_id", decision.ComputerID,
				"source", source,
				"interrupt_reason", resolvedReason,
				"auto_resume_count", decision.AutoResumeCount,
				"max_auto_resumes", w.maxAutoResumes,
				"execution_revision", decision.ExecutionRevision,
				"wait_reason", decision.WaitReason,
			)
		default:
			stats.Skipped++
			w.logger.DebugContext(ctx, "task_execution.interrupt_watchdog_skipped",
				"task_id", candidate.TaskID,
				"tenant_id", candidate.TenantID,
				"computer_id", candidate.ComputerID,
				"source", source,
				"execution_revision", candidate.ExecutionRevision,
			)
		}
	}

	if stats.Resumed > 0 || stats.Escalated > 0 || stats.Failed > 0 {
		w.logger.InfoContext(ctx, "task_execution.interrupt_watchdog_sweep_completed",
			"source", source,
			"computer_id", computerID,
			"scanned", stats.Scanned,
			"due", stats.Due,
			"not_due", stats.NotDue,
			"waiting_computer", stats.WaitingComputer,
			"resumed", stats.Resumed,
			"escalated", stats.Escalated,
			"skipped", stats.Skipped,
			"failed", stats.Failed,
		)
	}
	return stats, errors.Join(errs...)
}

// SweepInterruptedTasks runs one default InterruptedTaskWatchdog sweep pass.
func SweepInterruptedTasks(ctx context.Context, pool *pgxpool.Pool, logger *slog.Logger) (InterruptedTaskWatchdogSweepStats, error) {
	return NewInterruptedTaskWatchdog(pool, InterruptedTaskWatchdogOptions{Logger: logger}).Sweep(ctx)
}

// SweepInterruptedTasks runs one InterruptedTaskWatchdog sweep pass using the
// Service's PostgreSQL pool, unified recovery gate, and structured logger.
func (s *Service) SweepInterruptedTasks(ctx context.Context) (InterruptedTaskWatchdogSweepStats, error) {
	if s == nil || s.pool == nil {
		return InterruptedTaskWatchdogSweepStats{}, nil
	}
	return NewInterruptedTaskWatchdog(s.pool, InterruptedTaskWatchdogOptions{
		RecoveryGate: s.getInterruptRecoveryGate(),
		Logger:       s.log(),
	}).Sweep(ctx)
}

// SweepInterruptedTasksForComputer runs one targeted InterruptedTaskWatchdog
// sweep for interrupted Tasks bound to computerID.
func (s *Service) SweepInterruptedTasksForComputer(ctx context.Context, computerID string) (InterruptedTaskWatchdogSweepStats, error) {
	if s == nil || s.pool == nil {
		return InterruptedTaskWatchdogSweepStats{}, nil
	}
	return NewInterruptedTaskWatchdog(s.pool, InterruptedTaskWatchdogOptions{
		RecoveryGate: s.getInterruptRecoveryGate(),
		Logger:       s.log(),
	}).SweepForComputer(ctx, computerID)
}

func candidateLastActivityAt(candidate InterruptedTaskCandidate) time.Time {
	if len(candidate.LatestInterruptFactPayload) > 0 {
		var payload interruptFactPayloadView
		if json.Unmarshal(candidate.LatestInterruptFactPayload, &payload) == nil {
			if ts, ok := parseRFC3339Optional(payload.PreInterruptActivityAt); ok {
				return ts.UTC()
			}
		}
	}
	var best time.Time
	consider := func(ts time.Time) {
		if ts.IsZero() {
			return
		}
		u := ts.UTC()
		if best.IsZero() || u.Before(best) {
			best = u
		}
	}
	if candidate.LatestInterruptFactCreatedAt != nil && !candidate.LatestInterruptFactCreatedAt.IsZero() {
		consider(*candidate.LatestInterruptFactCreatedAt)
	}
	consider(candidate.ExecutionUpdatedAt)
	consider(candidate.UpdatedAt)
	return best
}

type pgInterruptedTaskWatchdogStore struct {
	pool *pgxpool.Pool
}

func (s *pgInterruptedTaskWatchdogStore) DatabaseNow(ctx context.Context) (time.Time, error) {
	now, err := store.New(s.pool).TaskExecutionDatabaseNow(ctx)
	if err != nil {
		return time.Time{}, err
	}
	return now.Time.UTC(), nil
}

func (s *pgInterruptedTaskWatchdogStore) ListInterruptedTasks(
	ctx context.Context,
	computerID string,
	limit int32,
) ([]InterruptedTaskCandidate, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT item.id AS task_id,
		       item.tenant_id,
		       item.title,
		       item.task_execution_generation::bigint AS generation,
		       item.task_execution_revision::bigint AS execution_revision,
		       COALESCE(item.wait_reason, '')::text AS wait_reason,
		       item.task_execution_updated_at,
		       item.updated_at,
		       COALESCE(generation.result_agent_actor_id, '')::text AS agent_actor_id,
		       COALESCE(reg.computer_id, '')::text AS computer_id,
		       COALESCE(CASE WHEN lc.removed_at IS NULL THEN lc.status ELSE 'offline' END, '')::text AS computer_status,
		       latest_fact.payload AS latest_interrupt_fact_payload,
		       latest_fact.created_at AS latest_interrupt_fact_created_at
		FROM public.work_items item
		JOIN public.task_execution_generations generation
		  ON generation.task_id = item.id
		 AND generation.tenant_id = item.tenant_id
		 AND generation.generation = item.task_execution_generation
		LEFT JOIN public.agent_registrations reg
		  ON reg.actor_id = generation.result_agent_actor_id
		 AND reg.tenant_id = item.tenant_id
		 AND reg.status = 'active'
		LEFT JOIN public.local_computers lc
		  ON lc.computer_id = reg.computer_id
		LEFT JOIN LATERAL (
		  SELECT fact.payload, fact.created_at
		  FROM public.task_execution_facts fact
		  WHERE fact.task_id = item.id
		    AND fact.tenant_id = item.tenant_id
		    AND fact.generation = item.task_execution_generation
		    AND fact.reason_code = $1
		  ORDER BY fact.execution_revision DESC
		  LIMIT 1
		) latest_fact ON true
		WHERE item.kind = 'task'
		  AND item.archived_at IS NULL
		  AND item.state = 'waiting'
		  AND item.wake_source = $2
		  AND item.task_execution_generation IS NOT NULL
		  AND item.task_execution_status = 'idle'
		  AND COALESCE(item.task_execution_reason_code, '') <> 'stopped'
		  AND ($3 = '' OR COALESCE(reg.computer_id, '') = $3)
		ORDER BY COALESCE(item.task_execution_updated_at, item.updated_at) ASC, item.id ASC
		LIMIT $4
	`, InterruptStopReasonCode, InterruptWakeSource, strings.TrimSpace(computerID), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []InterruptedTaskCandidate
	for rows.Next() {
		var (
			c             InterruptedTaskCandidate
			execUpdatedAt pgtype.Timestamptz
			updatedAt     pgtype.Timestamptz
			factCreatedAt pgtype.Timestamptz
		)
		if scanErr := rows.Scan(
			&c.TaskID,
			&c.TenantID,
			&c.Title,
			&c.Generation,
			&c.ExecutionRevision,
			&c.WaitReason,
			&execUpdatedAt,
			&updatedAt,
			&c.AgentActorID,
			&c.ComputerID,
			&c.ComputerStatus,
			&c.LatestInterruptFactPayload,
			&factCreatedAt,
		); scanErr != nil {
			return nil, scanErr
		}
		if execUpdatedAt.Valid {
			c.ExecutionUpdatedAt = execUpdatedAt.Time.UTC()
		}
		if updatedAt.Valid {
			c.UpdatedAt = updatedAt.Time.UTC()
		}
		if factCreatedAt.Valid {
			ts := factCreatedAt.Time.UTC()
			c.LatestInterruptFactCreatedAt = &ts
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *pgInterruptedTaskWatchdogStore) ProcessInterruptedTask(
	ctx context.Context,
	candidate InterruptedTaskCandidate,
	opts InterruptResumeOptions,
) (InterruptResumeDecision, error) {
	return processInterruptedTaskTx(ctx, s.pool, candidate.TaskID, opts)
}

func processInterruptedTaskTx(
	ctx context.Context,
	pool *pgxpool.Pool,
	taskID string,
	opts InterruptResumeOptions,
) (InterruptResumeDecision, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return InterruptResumeDecision{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	decision, err := ResumeOrEscalateInterruptedTaskTx(ctx, tx, taskID, opts)
	if err != nil {
		return InterruptResumeDecision{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return InterruptResumeDecision{}, err
	}
	return decision, nil
}

// InterruptReconnectTriggerOptions configures the asynchronous, deduplicated
// Computer-online wake trigger for InterruptedTaskWatchdog.
type InterruptReconnectTriggerOptions struct {
	// SettleDelay waits briefly after a Computer comes online before sweeping
	// interrupted Tasks so back-to-back upgrade restarts settle first.
	SettleDelay time.Duration
	// MinInterval suppresses redundant triggers from frequent Computer
	// heartbeats after a sweep recently completed for the same Computer.
	MinInterval time.Duration
	// SweepTimeout bounds each background sweep call.
	SweepTimeout time.Duration
	// Logger receives structured task_execution.interrupt_watchdog_* logs.
	Logger *slog.Logger
}

// InterruptReconnectTrigger schedules bounded, deduplicated background sweeps
// whenever a Local Computer reports online status without blocking the
// enclosing runtime-state transaction.
type InterruptReconnectTrigger struct {
	ctx          context.Context
	cancel       context.CancelFunc
	sweepFn      func(ctx context.Context, computerID string) (InterruptedTaskWatchdogSweepStats, error)
	settleDelay  time.Duration
	minInterval  time.Duration
	sweepTimeout time.Duration
	logger       *slog.Logger

	mu        sync.Mutex
	closed    bool
	pending   map[string]struct{}
	lastSweep map[string]time.Time
	wg        sync.WaitGroup
}

// NewInterruptReconnectTrigger builds a background reconnect trigger owned by
// parentCtx and shut down cleanly via Close.
func NewInterruptReconnectTrigger(
	parentCtx context.Context,
	sweepFn func(ctx context.Context, computerID string) (InterruptedTaskWatchdogSweepStats, error),
	opts InterruptReconnectTriggerOptions,
) *InterruptReconnectTrigger {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	ctx, cancel := context.WithCancel(parentCtx)
	settle := opts.SettleDelay
	switch {
	case settle == 0:
		settle = DefaultInterruptRecoveryGrace
	case settle < 0:
		settle = 0
	}
	minInterval := opts.MinInterval
	switch {
	case minInterval == 0:
		minInterval = 25 * time.Second
	case minInterval < 0:
		minInterval = 0
	}
	timeout := opts.SweepTimeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &InterruptReconnectTrigger{
		ctx:          ctx,
		cancel:       cancel,
		sweepFn:      sweepFn,
		settleDelay:  settle,
		minInterval:  minInterval,
		sweepTimeout: timeout,
		logger:       logger,
		pending:      make(map[string]struct{}),
		lastSweep:    make(map[string]time.Time),
	}
}

// Trigger schedules one settled background sweep for computerID unless one is
// already scheduled or ran within MinInterval.
func (t *InterruptReconnectTrigger) Trigger(tenantID, computerID string) bool {
	if t == nil || t.sweepFn == nil {
		return false
	}
	cid := strings.TrimSpace(computerID)
	if cid == "" {
		return false
	}
	now := time.Now()
	t.mu.Lock()
	if t.closed || t.ctx.Err() != nil {
		t.mu.Unlock()
		return false
	}
	if _, alreadyPending := t.pending[cid]; alreadyPending {
		t.mu.Unlock()
		return false
	}
	if last, seen := t.lastSweep[cid]; seen && t.minInterval > 0 && now.Sub(last) < t.minInterval {
		t.mu.Unlock()
		return false
	}
	t.pending[cid] = struct{}{}
	t.wg.Add(1)
	t.mu.Unlock()

	go t.runOne(strings.TrimSpace(tenantID), cid)
	return true
}

func (t *InterruptReconnectTrigger) runOne(tenantID, computerID string) {
	defer func() {
		t.mu.Lock()
		delete(t.pending, computerID)
		t.lastSweep[computerID] = time.Now()
		t.mu.Unlock()
		t.wg.Done()
	}()

	if t.settleDelay > 0 {
		timer := time.NewTimer(t.settleDelay)
		select {
		case <-t.ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
	if t.ctx.Err() != nil {
		return
	}
	runCtx, cancel := context.WithTimeout(t.ctx, t.sweepTimeout)
	defer cancel()
	stats, err := t.sweepFn(runCtx, computerID)
	if err != nil {
		if t.ctx.Err() == nil {
			t.logger.WarnContext(runCtx, "task_execution.interrupt_watchdog_computer_online_failed",
				"tenant_id", tenantID,
				"computer_id", computerID,
				"error", err,
			)
		}
		return
	}
	if stats.Resumed > 0 || stats.Escalated > 0 {
		t.logger.InfoContext(runCtx, "task_execution.interrupt_watchdog_computer_online_triggered",
			"tenant_id", tenantID,
			"computer_id", computerID,
			"resumed", stats.Resumed,
			"escalated", stats.Escalated,
		)
	}
}

// Close cancels pending reconnect sweeps and waits for active sweeps to return.
func (t *InterruptReconnectTrigger) Close() {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.closed = true
	t.mu.Unlock()
	t.cancel()
	t.wg.Wait()
}
