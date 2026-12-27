package personalpulse

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
)

const (
	// synthesisWorkerTimeout gives the 90s async LLM budget (25s local + 65s
	// runtime fallback) headroom for Layer 1 context assembly and persistence.
	synthesisWorkerTimeout = 105 * time.Second
	// pendingModelCallSnooze retries pending or offline-computer calls without
	// consuming a River attempt while staying within maxPendingSnoozeWindow.
	pendingModelCallSnooze = 30 * time.Second
	// maxPendingSnoozeWindow caps total snoozing for persistently pending or
	// offline runtimes so UniqueUnfinished releases and frontend polling exits.
	maxPendingSnoozeWindow = GeneratingInFlightWindow
)

// SynthesizeJobArgs identifies one asynchronous Personal Pulse full-edition
// synthesis River job (maintenance.personal_pulse_synthesize). Only the
// canonical edition tuple is serialized so River's ByArgs uniqueness
// deduplicates morning_schedule, incremental_signal, cold_start_upgrade, and
// manual_refresh requests for the same edition cleanly.
type SynthesizeJobArgs struct {
	TenantID     string `json:"tenant_id"`
	OwnerActorID string `json:"owner_actor_id"`
	EditionDay   string `json:"edition_day"`
	Locale       string `json:"locale"`
}

// Kind returns the River job kind string for asynchronous Personal Pulse synthesis.
func (SynthesizeJobArgs) Kind() string { return "maintenance.personal_pulse_synthesize" }

// InsertOpts places LLM-backed Personal Pulse synthesis on the dedicated
// generation queue with unfinished-state deduplication keyed strictly by
// (tenant_id, owner_actor_id, edition_day, locale).
func (SynthesizeJobArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       jobs.QueueGeneration,
		MaxAttempts: 3,
		UniqueOpts:  jobs.UniqueUnfinished,
	}
}

// RiverSynthesisEnqueuer enqueues maintenance.personal_pulse_synthesize jobs
// transactionally through TeamHub's River job helper.
type RiverSynthesisEnqueuer struct {
	pool *pgxpool.Pool
}

// NewRiverSynthesisEnqueuer creates a SynthesisEnqueuer backed by PostgreSQL River.
func NewRiverSynthesisEnqueuer(pool *pgxpool.Pool) *RiverSynthesisEnqueuer {
	if pool == nil {
		return nil
	}
	return &RiverSynthesisEnqueuer{pool: pool}
}

// EnqueuePersonalPulseSynthesis inserts or wakes one unique synthesis job.
// Manual refresh requests use Priority 1 so they preempt background schedules.
func (e *RiverSynthesisEnqueuer) EnqueuePersonalPulseSynthesis(ctx context.Context, req SynthesisJobRequest) error {
	if e == nil || e.pool == nil {
		return nil
	}
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	args := SynthesizeJobArgs{
		TenantID:     req.TenantID,
		OwnerActorID: req.OwnerActorID,
		EditionDay:   req.EditionDay,
		Locale:       req.Locale,
	}
	opts := args.InsertOpts()
	if req.HighPriority {
		opts.Priority = 1
	} else {
		opts.Priority = 3
	}
	if err := jobs.InsertOrWakeTx(ctx, tx, args, &opts); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// SynthesisRunner executes one SynthesizeAndPersistEdition pass.
type SynthesisRunner interface {
	SynthesizeAndPersistEdition(ctx context.Context, req SynthesisJobRequest) (SynthesisRunSummary, error)
}

// SynthesisRetryController is optionally implemented by SynthesisRunner (such
// as *Service) to bound pending/offline retries against synthesis_requested_at
// and cleanly finalize degraded runs without overwriting cached LLM editions.
type SynthesisRetryController interface {
	SynthesisRequestedAt(ctx context.Context, tenantID, ownerActorID string) (time.Time, bool, error)
	FinalizeDegradedSynthesis(ctx context.Context, req SynthesisJobRequest, reason string) error
}

type synthesisLoggerProvider interface {
	synthesisLogger() *slog.Logger
}

type synthesisWorker struct {
	river.WorkerDefaults[SynthesizeJobArgs]
	runner SynthesisRunner
	logger *slog.Logger
	nowFn  func() time.Time
}

func (w *synthesisWorker) nowUTC() time.Time {
	if w.nowFn != nil {
		return w.nowFn().UTC()
	}
	return time.Now().UTC()
}

func (w *synthesisWorker) Timeout(*river.Job[SynthesizeJobArgs]) time.Duration {
	return synthesisWorkerTimeout
}

func (w *synthesisWorker) Work(ctx context.Context, job *river.Job[SynthesizeJobArgs]) error {
	if w.runner == nil {
		return nil
	}
	req := SynthesisJobRequest{
		TenantID:     job.Args.TenantID,
		OwnerActorID: job.Args.OwnerActorID,
		EditionDay:   job.Args.EditionDay,
		Locale:       job.Args.Locale,
		Force:        true,
		Reason:       "river_worker",
	}
	_, err := w.runner.SynthesizeAndPersistEdition(ctx, req)
	if errors.Is(err, roomagent.ErrModelCallPending) || errors.Is(err, roomagent.ErrModelCallComputerOffline) {
		reason := "model_call_pending"
		if errors.Is(err, roomagent.ErrModelCallComputerOffline) {
			reason = "computer_offline"
		}
		if w.retryBudgetExhausted(ctx, job, req, reason) {
			if ctrl, ok := w.runner.(SynthesisRetryController); ok {
				if finErr := ctrl.FinalizeDegradedSynthesis(ctx, req, reason); finErr != nil {
					if w.logger != nil {
						w.logger.Warn("personal pulse failed to finalize exhausted async synthesis",
							"tenant_id", req.TenantID,
							"owner_actor_id", req.OwnerActorID,
							"edition_day", req.EditionDay,
							"locale", req.Locale,
							"reason", reason,
							"error", finErr,
						)
					}
					return finErr
				}
			}
			return nil
		}
		return river.JobSnooze(pendingModelCallSnooze)
	}
	return err
}

func (w *synthesisWorker) retryBudgetExhausted(
	ctx context.Context,
	job *river.Job[SynthesizeJobArgs],
	req SynthesisJobRequest,
	reason string,
) bool {
	now := w.nowUTC()
	var anchor time.Time
	if job != nil && job.JobRow != nil && !job.CreatedAt.IsZero() {
		anchor = job.CreatedAt.UTC()
	}
	if ctrl, ok := w.runner.(SynthesisRetryController); ok {
		reqAt, hasReq, err := ctrl.SynthesisRequestedAt(ctx, req.TenantID, req.OwnerActorID)
		if err != nil {
			if w.logger != nil {
				w.logger.Warn("personal pulse failed to read synthesis_requested_at for retry budget",
					"tenant_id", req.TenantID,
					"owner_actor_id", req.OwnerActorID,
					"error", err,
				)
			}
		} else if hasReq && !reqAt.IsZero() {
			reqUTC := reqAt.UTC()
			if anchor.IsZero() || reqUTC.Before(anchor) {
				anchor = reqUTC
			}
		}
	}
	if anchor.IsZero() {
		return false
	}
	elapsed := now.Sub(anchor)
	if elapsed >= maxPendingSnoozeWindow {
		if w.logger != nil {
			w.logger.Warn("personal pulse async synthesis retry budget exhausted; releasing job",
				"tenant_id", req.TenantID,
				"owner_actor_id", req.OwnerActorID,
				"edition_day", req.EditionDay,
				"locale", req.Locale,
				"reason", reason,
				"elapsed_ms", elapsed.Milliseconds(),
			)
		}
		return true
	}
	return false
}

// AddSynthesisWorker registers the River worker handling
// maintenance.personal_pulse_synthesize jobs.
func AddSynthesisWorker(workers *river.Workers, runner SynthesisRunner) {
	var logger *slog.Logger
	if lp, ok := runner.(synthesisLoggerProvider); ok {
		logger = lp.synthesisLogger()
	}
	river.AddWorker(workers, &synthesisWorker{
		runner: runner,
		logger: logger,
	})
}
