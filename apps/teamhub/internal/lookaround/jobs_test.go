package lookaround

import (
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
)

func TestRunArgsInsertOptsAndTimeoutBudgetOrdering(t *testing.T) {
	t.Parallel()

	args := RunArgs{TenantID: "tenant_1", AgentActorID: "actor_1"}
	if got := args.Kind(); got != "lookaround.run" {
		t.Fatalf("RunArgs.Kind() = %q, want %q", got, "lookaround.run")
	}
	opts := args.InsertOpts()
	if opts.Queue != Queue {
		t.Fatalf("InsertOpts.Queue = %q, want %q", opts.Queue, Queue)
	}
	if opts.Queue == jobs.QueueMaintenance {
		t.Fatalf("scheduled Look Around sweeps must not share %q queue", jobs.QueueMaintenance)
	}
	if opts.MaxAttempts != 1 {
		t.Fatalf("InsertOpts.MaxAttempts = %d, want 1", opts.MaxAttempts)
	}
	if !reflect.DeepEqual(opts.UniqueOpts, jobs.UniqueUnfinished) {
		t.Fatalf("InsertOpts.UniqueOpts = %+v, want %+v", opts.UniqueOpts, jobs.UniqueUnfinished)
	}
	for _, finished := range []rivertype.JobState{
		rivertype.JobStateCompleted,
		rivertype.JobStateCancelled,
		rivertype.JobStateDiscarded,
		rivertype.JobStateRetryable,
	} {
		if slices.Contains(opts.UniqueOpts.ByState, finished) {
			t.Fatalf("RunArgs uniqueness includes finished state %s", finished)
		}
	}

	worker := &runWorker{}
	workerTimeout := worker.Timeout(nil)
	if workerTimeout != RunJobTimeout {
		t.Fatalf("runWorker.Timeout() = %s, want %s", workerTimeout, RunJobTimeout)
	}
	if workerTimeout < 1860*time.Second {
		t.Fatalf("runWorker.Timeout() = %s, want >= 1860s", workerTimeout)
	}

	maxSweep := time.Duration(MaxMaxDurationSec) * time.Second
	maxLiveCall := computeRunnerCallTimeout(MaxMaxDurationSec)
	maxLease := maxSweep + RunningLeaseGrace
	if !(maxSweep < maxLiveCall && maxLiveCall < workerTimeout && workerTimeout < maxLease) {
		t.Fatalf(
			"timeout ordering violated: maxSweep=%s maxLiveCall=%s workerTimeout=%s maxLease=%s",
			maxSweep, maxLiveCall, workerTimeout, maxLease,
		)
	}
}

func TestAddJobWorkersRegistersLookAroundQueueAndWorker(t *testing.T) {
	t.Parallel()

	// Nil service must be a no-op.
	emptyWorkers := river.NewWorkers()
	emptyQueues := map[string]river.QueueConfig{}
	AddJobWorkers(emptyWorkers, emptyQueues, nil)
	if len(emptyQueues) != 0 {
		t.Fatalf("AddJobWorkers(nil) added queues: %+v", emptyQueues)
	}

	workers := river.NewWorkers()
	queues := map[string]river.QueueConfig{}
	svc := New(nil, nil, nil, nil)
	AddJobWorkers(workers, queues, svc)

	cfg, ok := queues[Queue]
	if !ok {
		t.Fatalf("queue %q not registered in %+v", Queue, queues)
	}
	if cfg.MaxWorkers != QueueMaxWorkers || cfg.MaxWorkers < 1 {
		t.Fatalf("queue %q MaxWorkers = %d, want %d", Queue, cfg.MaxWorkers, QueueMaxWorkers)
	}
}
