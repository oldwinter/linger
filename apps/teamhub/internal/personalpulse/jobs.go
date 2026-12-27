package personalpulse

import (
	"context"
	"errors"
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
	// consuming a River attempt or silently dropping to fallback.
	pendingModelCallSnooze = 30 * time.Second
)

// SynthesizeJobArgs identifies one asynchronous Personal Pulse full-edition
// synthesis River job (maintenance.personal_pulse_synthesize).
type SynthesizeJobArgs struct {
	TenantID     string `json:"tenant_id"`
	OwnerActorID string `json:"owner_actor_id"`
	EditionDay   string `json:"edition_day"`
	Locale       string `json:"locale"`
	Force        bool   `json:"force,omitempty" river:"unique"`
	Reason       string `json:"reason,omitempty"`
}

// Kind returns the River job kind string for asynchronous Personal Pulse synthesis.
func (SynthesizeJobArgs) Kind() string { return "maintenance.personal_pulse_synthesize" }

// InsertOpts places LLM-backed Personal Pulse synthesis on the dedicated
// generation queue with unfinished-state deduplication.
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
		Force:        req.Force,
		Reason:       req.Reason,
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

type synthesisWorker struct {
	river.WorkerDefaults[SynthesizeJobArgs]
	runner SynthesisRunner
}

func (w *synthesisWorker) Timeout(*river.Job[SynthesizeJobArgs]) time.Duration {
	return synthesisWorkerTimeout
}

func (w *synthesisWorker) Work(ctx context.Context, job *river.Job[SynthesizeJobArgs]) error {
	if w.runner == nil {
		return nil
	}
	_, err := w.runner.SynthesizeAndPersistEdition(ctx, SynthesisJobRequest{
		TenantID:     job.Args.TenantID,
		OwnerActorID: job.Args.OwnerActorID,
		EditionDay:   job.Args.EditionDay,
		Locale:       job.Args.Locale,
		Force:        job.Args.Force,
		Reason:       job.Args.Reason,
	})
	if errors.Is(err, roomagent.ErrModelCallPending) || errors.Is(err, roomagent.ErrModelCallComputerOffline) {
		return river.JobSnooze(pendingModelCallSnooze)
	}
	return err
}

// AddSynthesisWorker registers the River worker handling
// maintenance.personal_pulse_synthesize jobs.
func AddSynthesisWorker(workers *river.Workers, runner SynthesisRunner) {
	river.AddWorker(workers, &synthesisWorker{runner: runner})
}
