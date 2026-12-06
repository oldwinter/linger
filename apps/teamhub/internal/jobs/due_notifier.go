package jobs

import (
	"context"
	"fmt"
	"log/slog"
	"maps"
	"math"
	"runtime/debug"
	"slices"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// dueNotifierFallback bounds the wait when no wake or due time arrives,
	// covering a wake lost while the realtime Listener reconnects.
	dueNotifierFallback  = time.Minute
	dueNotifierErrorWait = time.Second
	// dueNotifierStepTimeout bounds a single database notification step so a
	// wedged connection or lock cannot freeze due-job notifications indefinitely.
	dueNotifierStepTimeout = 15 * time.Second
	// dueNotifierMinDueWait prevents zero or negative timer durations from
	// spinning CPU/DB when a future timestamp rounds down or arrives skewed.
	dueNotifierMinDueWait = time.Millisecond
	// River's producer can lose a notification: a job that finishes while a
	// fetch is in flight drops the pending "fetch when a slot frees", so a
	// notified job can stay available until the queue's minute poll. A job
	// finishing outside the maintenance queue wakes a normal step, which
	// notifies every queue with a due backlog. After a step that notified, a
	// recheck follows after dueRecheckDelay and notifies again each queue
	// whose available job fell due within dueRecheckWindow. Older available
	// jobs, such as kinds no process registers, are never rechecked, so the
	// recheck costs nothing while idle.
	dueRecheckDelay  = 2 * time.Second
	dueRecheckWindow = 10 * time.Second
	// dueNotifierMinGap spaces steps started by wakes: every job insert,
	// snooze, or retry wakes the notifier, so under heavy churn steps would
	// otherwise run back to back, each scanning river_job and renotifying
	// every queue with a backlog. Wakes during the gap collapse into one step
	// that rereads the database, so none is lost.
	dueNotifierMinGap = 250 * time.Millisecond
)

// dueStep notifies every queue that holds a due available job, and each queue
// in $1, and reports how many queues it notified and when the next known job
// falls due. With $2 set it is a recheck and notifies only jobs due within
// the last $3 seconds. It does not track what an earlier step notified: a
// snooze or retry can commit after its own due time, and a repeated
// notification only costs the producer one fetch. A job of a kind no process
// registers stays available, so its queue is notified on every normal step.
//
// A scheduled or retryable job due at T is normally moved to available by
// River's scheduler, which looks ahead by its interval, before T and without
// a notification; the step at T notifies it. When the scheduler moves the job
// only after T, the scheduler notifies the overdue job itself.
const dueStep = `
WITH notified AS (
	SELECT notify_river_queue(queue) FROM (
		SELECT queue FROM river_job WHERE state = 'available' AND scheduled_at <= now()
		  AND (NOT $2::boolean OR scheduled_at > now() - make_interval(secs => $3::float8))
		UNION SELECT unnest($1::text[])
	) due
)
-- Referencing notified makes PostgreSQL run its notifications.
SELECT (SELECT count(*) FROM notified),
	(SELECT extract(epoch FROM min(scheduled_at) - now())::float8 FROM river_job
	 WHERE state IN ('available', 'scheduled', 'retryable') AND scheduled_at > now())`

// DueNotifier sends River's insert notification for a job when its future due
// time arrives. River notifies only jobs inserted due now, so without it a
// scheduled, snoozed, or retried job would wait for its queue's poll. A commit
// that gives a job a future or changed due time wakes it through the realtime
// Listener; between wakes it sleeps until the next due time.
//
// The realtime Listener may lose notifications of any kind while it
// reconnects, so a reconnect makes the next step notify every queue. The
// first step does the same: River's producers fetch at start but LISTEN only
// shortly after, and an insert in between would otherwise wait for the poll.
type DueNotifier struct {
	pool         *pgxpool.Pool
	queues       []string
	notifyAll    atomic.Bool
	logger       *slog.Logger
	afterStep    func()
	wake         chan struct{}
	stepTimeout  time.Duration
	fallback     time.Duration
	errorWait    time.Duration
	recheckDelay time.Duration
	minGap       time.Duration
	stepFn       func(ctx context.Context, queues []string, recheck bool) (int64, *float64, error)
}

// NewDueNotifier creates a notifier for the queues of the client that options
// build. afterStep runs after each successful step so tests can count steps;
// production passes nil.
func NewDueNotifier(pool *pgxpool.Pool, options Options, afterStep func()) *DueNotifier {
	logger := options.Logger
	if logger == nil {
		logger = slog.Default()
	}
	n := &DueNotifier{
		pool: pool, queues: slices.Sorted(maps.Keys(queueConfigs(options))),
		logger: logger, afterStep: afterStep, wake: make(chan struct{}, 1),
		stepTimeout:  dueNotifierStepTimeout,
		fallback:     dueNotifierFallback,
		errorWait:    dueNotifierErrorWait,
		recheckDelay: dueRecheckDelay,
		minGap:       dueNotifierMinGap,
	}
	n.notifyAll.Store(true)
	return n
}

// Wake asks for a step without waiting; wakes before the step collapse.
// After a Listener reconnect that step notifies every queue.
func (n *DueNotifier) Wake(reconnect bool) {
	if n == nil {
		return
	}
	if reconnect {
		n.notifyAll.Store(true)
	}
	select {
	case n.wake <- struct{}{}:
	default:
	}
}

// Run steps until ctx ends. A wake is taken before each step, so a commit
// that wakes it during a step gets another step.
func (n *DueNotifier) Run(ctx context.Context) {
	if n == nil || (n.stepFn == nil && n.pool == nil) {
		return
	}
	logger := n.logger
	if logger == nil {
		logger = slog.Default()
	}
	fallback := n.fallback
	if fallback <= 0 {
		fallback = dueNotifierFallback
	}
	baseErrorWait := n.errorWait
	if baseErrorWait <= 0 {
		baseErrorWait = dueNotifierErrorWait
	}
	recheckDelay := n.recheckDelay
	if recheckDelay <= 0 {
		recheckDelay = dueRecheckDelay
	}
	minGap := n.minGap
	if minGap < 0 {
		minGap = 0
	}
	errorWait := baseErrorWait
	recheck := false
	for {
		if ctx.Err() != nil {
			return
		}
		select {
		case <-n.wake:
		default:
		}
		var queues []string
		stepStart := time.Now()
		all := n.notifyAll.Swap(false)
		if all {
			queues = n.queues
		}
		notified, dueIn, err := n.executeStep(ctx, queues, recheck && !all)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if all {
				n.notifyAll.Store(true)
			}
			logger.ErrorContext(ctx, "notify due TeamHub jobs", "error", err, "retry_in_ms", errorWait.Milliseconds())
			if !sleep(ctx, errorWait) {
				return
			}
			errorWait = min(2*errorWait, fallback)
			continue
		}
		errorWait = baseErrorWait
		n.runAfterStep(ctx, logger)
		wait := computeDueWait(dueIn, notified, fallback, recheckDelay)
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-n.wake:
			timer.Stop()
			recheck = false
			if !sleep(ctx, minGap-time.Since(stepStart)) {
				return
			}
		case <-timer.C:
			// Jobs that fall due now are recent, so a recheck covers them too.
			recheck = notified > 0
		}
	}
}

func (n *DueNotifier) executeStep(ctx context.Context, queues []string, recheck bool) (notified int64, dueIn *float64, err error) {
	timeout := n.stepTimeout
	if timeout <= 0 {
		timeout = dueNotifierStepTimeout
	}
	stepCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	defer func() {
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf("due notifier step panic: %v\n%s", recovered, truncateStackTrace(string(debug.Stack())))
		}
	}()
	if n.stepFn != nil {
		return n.stepFn(stepCtx, queues, recheck)
	}
	if scanErr := n.pool.QueryRow(stepCtx, dueStep, queues, recheck, dueRecheckWindow.Seconds()).Scan(&notified, &dueIn); scanErr != nil {
		return 0, nil, scanErr
	}
	return notified, dueIn, nil
}

func (n *DueNotifier) runAfterStep(ctx context.Context, logger *slog.Logger) {
	if n.afterStep == nil {
		return
	}
	defer func() {
		if recovered := recover(); recovered != nil {
			logger.ErrorContext(ctx, "panic in due notifier afterStep hook", "panic", recovered, "stack_trace", truncateStackTrace(string(debug.Stack())))
		}
	}()
	n.afterStep()
}

// computeDueWait bounds the sleep duration until the next due job or recheck,
// guarding against NaN, infinity, negative values, and int64 duration overflow
// from far-future scheduled timestamps.
func computeDueWait(dueIn *float64, notified int64, fallback, recheckDelay time.Duration) time.Duration {
	if fallback <= 0 {
		fallback = dueNotifierFallback
	}
	wait := fallback
	if dueIn != nil && !math.IsNaN(*dueIn) && !math.IsInf(*dueIn, 0) {
		secs := *dueIn
		switch {
		case secs <= 0:
			wait = min(wait, dueNotifierMinDueWait)
		case secs < wait.Seconds():
			dueWait := time.Duration(math.Ceil(secs * float64(time.Second)))
			if dueWait < dueNotifierMinDueWait {
				dueWait = dueNotifierMinDueWait
			}
			wait = min(wait, dueWait)
		}
	}
	if notified > 0 && recheckDelay > 0 {
		wait = min(wait, recheckDelay)
	}
	if wait < dueNotifierMinDueWait {
		return dueNotifierMinDueWait
	}
	return wait
}

func sleep(ctx context.Context, wait time.Duration) bool {
	if ctx.Err() != nil {
		return false
	}
	if wait <= 0 {
		return true
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
