// Package taskexecution owns managed Task execution lifecycles, worker
// leases, attempt reconciliation, and automatic recovery from subscription
// quota rate limits.
package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// DefaultQuotaWatchdogInterval is the River periodic interval between
	// safety-net scans for stalled quota-waiting Tasks.
	DefaultQuotaWatchdogInterval = 2 * time.Minute
	// DefaultQuotaWatchdogGrace delays watchdog recovery past a Task's nominal
	// wake time so primary once_wait Routines and scheduled River jobs run first.
	DefaultQuotaWatchdogGrace = 2 * time.Minute
	// DefaultQuotaWatchdogBatchLimit bounds how many quota-waiting Tasks one
	// watchdog sweep inspects.
	DefaultQuotaWatchdogBatchLimit int32 = 100

	defaultWatchdogResumeReason = "Subscription quota reset window passed; quota watchdog automatically resuming task."
)

// QuotaWaitingTaskCandidate describes one non-archived idle Task currently
// paused in waiting state with wake_source="quota_reset".
type QuotaWaitingTaskCandidate struct {
	TaskID                   string
	TenantID                 string
	Title                    string
	Generation               int64
	ExecutionRevision        int64
	WaitReason               string
	ExecutionUpdatedAt       time.Time
	UpdatedAt                time.Time
	LatestQuotaFactPayload   []byte
	LatestQuotaFactCreatedAt *time.Time
	ActiveRoutineNextRunAt   *time.Time
}

// QuotaWatchdogStore abstracts the PostgreSQL operations used by QuotaWatchdog
// so production sweeps and fast in-memory unit tests share identical logic.
type QuotaWatchdogStore interface {
	DatabaseNow(ctx context.Context) (time.Time, error)
	ListQuotaWaitingTasks(ctx context.Context, limit int32) ([]QuotaWaitingTaskCandidate, error)
	ProcessDueQuotaTask(
		ctx context.Context,
		candidate QuotaWaitingTaskCandidate,
		reason string,
		opts QuotaResumeOptions,
	) (QuotaResumeDecision, error)
}

// QuotaWatchdogOptions configures grace delay, batch size, dead-letter bounds,
// and structured logging for QuotaWatchdog.
type QuotaWatchdogOptions struct {
	// GraceWindow delays watchdog intervention past wake_at so primary
	// once_wait Routines and River jobs fire first. Zero defaults to
	// DefaultQuotaWatchdogGrace; a negative value disables the grace delay.
	GraceWindow time.Duration
	// BatchLimit bounds candidates scanned per sweep. <= 0 defaults to
	// DefaultQuotaWatchdogBatchLimit.
	BatchLimit int32
	// MaxAutoResumes caps consecutive automatic quota resumes before escalating
	// to manual intervention. Zero defaults to MaxAutoQuotaResumes; a negative
	// value disables the cap.
	MaxAutoResumes int
	// Logger receives structured task_execution.quota_watchdog_* events.
	Logger *slog.Logger
}

// QuotaWatchdogSweepStats summarizes one QuotaWatchdog sweep pass.
type QuotaWatchdogSweepStats struct {
	Scanned   int
	Due       int
	NotDue    int
	Resumed   int
	Escalated int
	Skipped   int
	Failed    int
}

// QuotaWatchdog periodically recovers quota-waiting Tasks whose wake window
// has passed without a successful primary trigger (for example after host
// sleep, process restart, deleted or disabled once_wait Routine, or discarded
// River job), while enforcing MaxAutoQuotaResumes dead-letter escalation.
type QuotaWatchdog struct {
	store          QuotaWatchdogStore
	graceWindow    time.Duration
	batchLimit     int32
	maxAutoResumes int
	logger         *slog.Logger
}

// NewQuotaWatchdog builds a QuotaWatchdog backed by PostgreSQL pool.
func NewQuotaWatchdog(pool *pgxpool.Pool, opts QuotaWatchdogOptions) *QuotaWatchdog {
	var st QuotaWatchdogStore
	if pool != nil {
		st = &pgQuotaWatchdogStore{pool: pool}
	}
	return NewQuotaWatchdogWithStore(st, opts)
}

// NewQuotaWatchdogWithStore builds a QuotaWatchdog over an injected store.
func NewQuotaWatchdogWithStore(st QuotaWatchdogStore, opts QuotaWatchdogOptions) *QuotaWatchdog {
	grace := opts.GraceWindow
	switch {
	case grace == 0:
		grace = DefaultQuotaWatchdogGrace
	case grace < 0:
		grace = 0
	}
	batchLimit := opts.BatchLimit
	if batchLimit <= 0 {
		batchLimit = DefaultQuotaWatchdogBatchLimit
	}
	maxResumes := opts.MaxAutoResumes
	if maxResumes == 0 {
		maxResumes = MaxAutoQuotaResumes
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &QuotaWatchdog{
		store:          st,
		graceWindow:    grace,
		batchLimit:     batchLimit,
		maxAutoResumes: maxResumes,
		logger:         logger,
	}
}

// ResolveQuotaWakeAt determines the authoritative wake timestamp and runtime
// for a quota-waiting Task strictly from structured schedule and fact fields:
//  1. Active once_wait Routine next_run_at (respects explicit reschedules);
//  2. Latest quota_rate_limited fact payload resume_at;
//  3. Latest quota_rate_limited fact payload quota_resets_at + deterministic jitter;
//  4. ExecutionUpdatedAt / UpdatedAt + DefaultQuotaResumeBackoff fallback.
func ResolveQuotaWakeAt(candidate QuotaWaitingTaskCandidate) (wakeAt time.Time, runtime, source string) {
	var payload quotaFactPayloadView
	if len(candidate.LatestQuotaFactPayload) > 0 {
		_ = json.Unmarshal(candidate.LatestQuotaFactPayload, &payload)
	}
	runtime = strings.ToLower(strings.TrimSpace(payload.Runtime))

	if candidate.ActiveRoutineNextRunAt != nil && !candidate.ActiveRoutineNextRunAt.IsZero() {
		return candidate.ActiveRoutineNextRunAt.UTC(), runtime, "active_routine"
	}
	if ts, ok := parseRFC3339Optional(payload.ResumeAt); ok {
		return ts, runtime, "fact_resume_at"
	}
	if ts, ok := parseRFC3339Optional(payload.QuotaResetsAt); ok {
		return ts.Add(QuotaResumeBaseJitter + quotaResumeSpread(candidate.TaskID)).Truncate(time.Second), runtime, "fact_quota_resets_at"
	}
	anchor := candidate.ExecutionUpdatedAt
	if anchor.IsZero() {
		anchor = candidate.UpdatedAt
	}
	if anchor.IsZero() && candidate.LatestQuotaFactCreatedAt != nil {
		anchor = *candidate.LatestQuotaFactCreatedAt
	}
	if !anchor.IsZero() {
		return anchor.UTC().Add(DefaultQuotaResumeBackoff).Truncate(time.Second), runtime, "updated_at_fallback"
	}
	return time.Time{}, runtime, "unknown"
}

// IsQuotaWakeDue reports whether wakeAt has fallen past now by at least grace.
// A zero wakeAt is treated as immediately due so malformed legacy rows cannot
// stay wedged indefinitely.
func IsQuotaWakeDue(wakeAt, now time.Time, grace time.Duration) bool {
	if wakeAt.IsZero() {
		return true
	}
	if grace < 0 {
		grace = 0
	}
	cutoff := now.UTC().Add(-grace)
	return !wakeAt.UTC().After(cutoff)
}

// Sweep scans due quota-waiting idle Tasks and transactionally resumes eligible
// Tasks or escalates Tasks that reached MaxAutoQuotaResumes. Transient per-task
// failures are logged and joined without blocking remaining Tasks in the batch,
// while context cancellation stops the sweep immediately.
func (w *QuotaWatchdog) Sweep(ctx context.Context) (QuotaWatchdogSweepStats, error) {
	var stats QuotaWatchdogSweepStats
	if w == nil || w.store == nil {
		return stats, nil
	}
	if err := ctx.Err(); err != nil {
		return stats, err
	}
	now, err := w.store.DatabaseNow(ctx)
	if err != nil {
		if ctx.Err() == nil {
			w.logger.WarnContext(ctx, "task_execution.quota_watchdog_sweep_failed", "stage", "database_now", "error", err)
		}
		return stats, err
	}
	candidates, err := w.store.ListQuotaWaitingTasks(ctx, w.batchLimit)
	if err != nil {
		if ctx.Err() == nil {
			w.logger.WarnContext(ctx, "task_execution.quota_watchdog_sweep_failed", "stage", "list_candidates", "error", err)
		}
		return stats, err
	}
	stats.Scanned = len(candidates)

	var errs []error
	for _, candidate := range candidates {
		if err := ctx.Err(); err != nil {
			return stats, err
		}
		wakeAt, runtime, wakeSource := ResolveQuotaWakeAt(candidate)
		if !IsQuotaWakeDue(wakeAt, now, w.graceWindow) {
			stats.NotDue++
			continue
		}
		stats.Due++
		decision, err := w.store.ProcessDueQuotaTask(ctx, candidate, defaultWatchdogResumeReason, QuotaResumeOptions{
			ExpectedGeneration:        candidate.Generation,
			ExpectedExecutionRevision: candidate.ExecutionRevision,
			Source:                    QuotaResumeSourceWatchdog,
			MaxAutoResumes:            w.maxAutoResumes,
		})
		if err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return stats, err
			}
			stats.Failed++
			errs = append(errs, err)
			w.logger.WarnContext(ctx, "task_execution.quota_watchdog_task_failed",
				"task_id", candidate.TaskID,
				"tenant_id", candidate.TenantID,
				"generation", candidate.Generation,
				"execution_revision", candidate.ExecutionRevision,
				"error", err,
			)
			continue
		}

		resolvedRuntime := decision.Runtime
		if resolvedRuntime == "" {
			resolvedRuntime = runtime
		}
		wakeAtStr := ""
		var overdueSeconds int64
		if !wakeAt.IsZero() {
			wakeAtStr = wakeAt.UTC().Format(time.RFC3339)
			if delta := now.UTC().Sub(wakeAt.UTC()); delta > 0 {
				overdueSeconds = int64(delta / time.Second)
			}
		}

		switch decision.Outcome {
		case QuotaResumeOutcomeResumed:
			stats.Resumed++
			w.logger.InfoContext(ctx, "task_execution.quota_watchdog_resumed",
				"task_id", candidate.TaskID,
				"tenant_id", candidate.TenantID,
				"runtime", resolvedRuntime,
				"wake_at", wakeAtStr,
				"wake_at_source", wakeSource,
				"overdue_seconds", overdueSeconds,
				"auto_resume_attempt", decision.AutoResumeCount,
				"execution_revision", decision.ExecutionRevision,
			)
		case QuotaResumeOutcomeEscalated:
			stats.Escalated++
			w.logger.WarnContext(ctx, "task_execution.quota_watchdog_escalated",
				"task_id", candidate.TaskID,
				"tenant_id", candidate.TenantID,
				"runtime", resolvedRuntime,
				"wake_at", wakeAtStr,
				"wake_at_source", wakeSource,
				"auto_resume_count", decision.AutoResumeCount,
				"max_auto_resumes", w.maxAutoResumes,
				"execution_revision", decision.ExecutionRevision,
				"wait_reason", decision.WaitReason,
			)
		default:
			stats.Skipped++
			w.logger.DebugContext(ctx, "task_execution.quota_watchdog_skipped",
				"task_id", candidate.TaskID,
				"tenant_id", candidate.TenantID,
				"execution_revision", candidate.ExecutionRevision,
			)
		}
	}

	if stats.Resumed > 0 || stats.Escalated > 0 || stats.Failed > 0 {
		w.logger.InfoContext(ctx, "task_execution.quota_watchdog_sweep_completed",
			"scanned", stats.Scanned,
			"due", stats.Due,
			"not_due", stats.NotDue,
			"resumed", stats.Resumed,
			"escalated", stats.Escalated,
			"skipped", stats.Skipped,
			"failed", stats.Failed,
		)
	}
	return stats, errors.Join(errs...)
}

// SweepDueQuotaWaitingTasks runs one default QuotaWatchdog sweep pass over pool.
func SweepDueQuotaWaitingTasks(ctx context.Context, pool *pgxpool.Pool, logger *slog.Logger) (QuotaWatchdogSweepStats, error) {
	return NewQuotaWatchdog(pool, QuotaWatchdogOptions{Logger: logger}).Sweep(ctx)
}

// SweepDueQuotaWaitingTasks runs one QuotaWatchdog sweep pass using the
// Service's PostgreSQL pool and injected structured logger.
func (s *Service) SweepDueQuotaWaitingTasks(ctx context.Context) (QuotaWatchdogSweepStats, error) {
	if s == nil || s.pool == nil {
		return QuotaWatchdogSweepStats{}, nil
	}
	return SweepDueQuotaWaitingTasks(ctx, s.pool, s.log())
}

// ResumeQuotaWaitingTasksForTenant resumes non-archived idle quota-waiting
// Tasks in tenantID directly (including fallback River-scheduled or orphaned
// Tasks that have no active once_wait Routine) when a subscription account for
// runtime becomes healthy. Tasks paused on a different known runtime are
// skipped, and Tasks at MaxAutoQuotaResumes escalate cleanly instead of looping.
func (s *Service) ResumeQuotaWaitingTasksForTenant(ctx context.Context, tenantID, runtime, reason string) (int, error) {
	trimmedTenantID := strings.TrimSpace(tenantID)
	if s == nil || s.pool == nil || trimmedTenantID == "" {
		return 0, nil
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	taskIDs, err := store.New(s.pool).ListQuotaWaitingWorkItemIDsForTenant(ctx, trimmedTenantID)
	if err != nil {
		return 0, err
	}
	resumedCount := 0
	var errs []error
	for _, taskID := range taskIDs {
		if err := ctx.Err(); err != nil {
			return resumedCount, err
		}
		decision, procErr := processQuotaTaskTx(ctx, s.pool, taskID, reason, QuotaResumeOptions{
			RuntimeFilter:  runtime,
			Source:         QuotaResumeSourceAccountReady,
			MaxAutoResumes: MaxAutoQuotaResumes,
		})
		if procErr != nil {
			if errors.Is(procErr, context.Canceled) || errors.Is(procErr, context.DeadlineExceeded) {
				return resumedCount, procErr
			}
			errs = append(errs, procErr)
			s.log().WarnContext(ctx, "task_execution.quota_account_ready_failed",
				"task_id", taskID,
				"tenant_id", trimmedTenantID,
				"runtime", runtime,
				"error", procErr,
			)
			continue
		}
		switch decision.Outcome {
		case QuotaResumeOutcomeResumed:
			resumedCount++
			s.log().InfoContext(ctx, "task_execution.quota_account_ready_resumed",
				"task_id", taskID,
				"tenant_id", trimmedTenantID,
				"runtime", decision.Runtime,
				"auto_resume_attempt", decision.AutoResumeCount,
				"execution_revision", decision.ExecutionRevision,
			)
		case QuotaResumeOutcomeEscalated:
			s.log().WarnContext(ctx, "task_execution.quota_account_ready_escalated",
				"task_id", taskID,
				"tenant_id", trimmedTenantID,
				"runtime", decision.Runtime,
				"auto_resume_count", decision.AutoResumeCount,
				"max_auto_resumes", MaxAutoQuotaResumes,
				"execution_revision", decision.ExecutionRevision,
			)
		}
	}
	return resumedCount, errors.Join(errs...)
}

type pgQuotaWatchdogStore struct {
	pool *pgxpool.Pool
}

func (s *pgQuotaWatchdogStore) DatabaseNow(ctx context.Context) (time.Time, error) {
	now, err := store.New(s.pool).TaskExecutionDatabaseNow(ctx)
	if err != nil {
		return time.Time{}, err
	}
	return now.Time.UTC(), nil
}

func (s *pgQuotaWatchdogStore) ListQuotaWaitingTasks(ctx context.Context, limit int32) ([]QuotaWaitingTaskCandidate, error) {
	rows, err := store.New(s.pool).ListQuotaWaitingTasksForWatchdog(ctx, limit)
	if err != nil {
		return nil, err
	}
	out := make([]QuotaWaitingTaskCandidate, 0, len(rows))
	for _, row := range rows {
		candidate := QuotaWaitingTaskCandidate{
			TaskID:                 row.TaskID,
			TenantID:               row.TenantID,
			Title:                  row.Title,
			Generation:             row.Generation,
			ExecutionRevision:      row.ExecutionRevision,
			WaitReason:             row.WaitReason,
			LatestQuotaFactPayload: row.LatestQuotaFactPayload,
		}
		if row.TaskExecutionUpdatedAt.Valid {
			candidate.ExecutionUpdatedAt = row.TaskExecutionUpdatedAt.Time.UTC()
		}
		if row.UpdatedAt.Valid {
			candidate.UpdatedAt = row.UpdatedAt.Time.UTC()
		}
		if row.LatestQuotaFactCreatedAt.Valid {
			ts := row.LatestQuotaFactCreatedAt.Time.UTC()
			candidate.LatestQuotaFactCreatedAt = &ts
		}
		if row.ActiveRoutineNextRunAt.Valid {
			ts := row.ActiveRoutineNextRunAt.Time.UTC()
			candidate.ActiveRoutineNextRunAt = &ts
		}
		out = append(out, candidate)
	}
	return out, nil
}

func (s *pgQuotaWatchdogStore) ProcessDueQuotaTask(
	ctx context.Context,
	candidate QuotaWaitingTaskCandidate,
	reason string,
	opts QuotaResumeOptions,
) (QuotaResumeDecision, error) {
	return processQuotaTaskTx(ctx, s.pool, candidate.TaskID, reason, opts)
}

func processQuotaTaskTx(
	ctx context.Context,
	pool *pgxpool.Pool,
	taskID, reason string,
	opts QuotaResumeOptions,
) (QuotaResumeDecision, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return QuotaResumeDecision{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	decision, err := ResumeOrEscalateQuotaWaitingTaskTx(ctx, tx, taskID, reason, opts)
	if err != nil {
		return QuotaResumeDecision{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return QuotaResumeDecision{}, err
	}
	return decision, nil
}

func parseRFC3339Optional(raw string) (time.Time, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Time{}, false
	}
	if parsed, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		return parsed.UTC(), true
	}
	return time.Time{}, false
}
