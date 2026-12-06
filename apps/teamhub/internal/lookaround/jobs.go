package lookaround

import (
	"context"
	"time"

	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
)

const (
	// Queue is the dedicated River queue for scheduled Look Around sweep runs,
	// isolated from QueueMaintenance's 2-minute SweepTimeout.
	Queue = "look_around"

	// QueueMaxWorkers bounds concurrent Look Around sweeps executed by one
	// TeamHub instance.
	QueueMaxWorkers = 4

	// MinMaxDurationSec is the minimum configurable per-sweep duration (1 minute).
	MinMaxDurationSec = 60

	// MaxMaxDurationSec is the maximum configurable per-sweep duration (30 minutes).
	MaxMaxDurationSec = 1800

	// runWorkerTimeoutMargin gives the River worker headroom beyond the maximum
	// LiveRunner callCtx timeout (MaxMaxDurationSec + runnerTimeoutSlack = 1830s)
	// so genuine sweep timeouts settle through LiveRunner before River cancels.
	runWorkerTimeoutMargin = 60 * time.Second

	// RunJobTimeout bounds one scheduled Look Around River job execution (1890s).
	RunJobTimeout = time.Duration(MaxMaxDurationSec)*time.Second + runnerTimeoutSlack + runWorkerTimeoutMargin

	// RunningLeaseGrace is added on top of max_duration_sec before a row stuck
	// in last_status='running' is considered expired and automatically reclaimed.
	// It exceeds runnerTimeoutSlack + runWorkerTimeoutMargin (90s) so an active
	// sweep is never reclaimed before its own timeouts fire.
	RunningLeaseGrace = 2 * time.Minute
)

// RunArgs identifies one scheduled Look Around sweep execution for a single Agent.
// Uniqueness over unfinished states guarantees at most one queued or running
// River job per (TenantID, AgentActorID) at a time.
type RunArgs struct {
	TenantID     string `json:"tenant_id"`
	AgentActorID string `json:"agent_actor_id"`
}

// Kind returns the River job kind for scheduled Look Around sweeps.
func (RunArgs) Kind() string { return "lookaround.run" }

// InsertOpts places scheduled Look Around sweeps on their dedicated long-running
// queue with single-attempt semantics (Look Around owns its own schedule and
// consecutive-failure budget) and uniqueness across unfinished states.
func (RunArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       Queue,
		MaxAttempts: 1,
		UniqueOpts:  jobs.UniqueUnfinished,
	}
}

type runWorker struct {
	river.WorkerDefaults[RunArgs]
	service *Service
}

func (w *runWorker) Timeout(*river.Job[RunArgs]) time.Duration {
	return RunJobTimeout
}

func (w *runWorker) Work(ctx context.Context, job *river.Job[RunArgs]) error {
	if w.service == nil {
		return nil
	}
	return w.service.RunScheduledSweep(ctx, job.Args.TenantID, job.Args.AgentActorID)
}

// AddJobWorkers registers the scheduled Look Around execution worker and its
// dedicated River queue.
func AddJobWorkers(workers *river.Workers, queues map[string]river.QueueConfig, service *Service) {
	if service == nil {
		return
	}
	if queues != nil {
		queues[Queue] = river.QueueConfig{MaxWorkers: QueueMaxWorkers}
	}
	river.AddWorker(workers, &runWorker{service: service})
}
