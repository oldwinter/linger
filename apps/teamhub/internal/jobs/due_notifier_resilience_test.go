package jobs

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"math"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
)

func TestComputeDueWaitHandlesOverflowNaNInfAndBounds(t *testing.T) {
	t.Parallel()

	fallback := time.Minute
	recheck := 2 * time.Second
	ptr := func(v float64) *float64 { return &v }

	cases := []struct {
		name     string
		dueIn    *float64
		notified int64
		want     time.Duration
	}{
		{name: "nil dueIn uses fallback", dueIn: nil, notified: 0, want: fallback},
		{name: "nil dueIn with notified uses recheck", dueIn: nil, notified: 2, want: recheck},
		{name: "far future year-9999 overflows int64 if unguarded", dueIn: ptr(1e12), notified: 0, want: fallback},
		{name: "positive infinity uses fallback", dueIn: ptr(math.Inf(1)), notified: 0, want: fallback},
		{name: "negative infinity uses fallback", dueIn: ptr(math.Inf(-1)), notified: 0, want: fallback},
		{name: "NaN uses fallback", dueIn: ptr(math.NaN()), notified: 0, want: fallback},
		{name: "negative dueIn clamps to min positive wait", dueIn: ptr(-0.5), notified: 0, want: dueNotifierMinDueWait},
		{name: "zero dueIn clamps to min positive wait", dueIn: ptr(0), notified: 0, want: dueNotifierMinDueWait},
		{name: "sub-millisecond positive dueIn clamps to min wait", dueIn: ptr(1e-6), notified: 0, want: dueNotifierMinDueWait},
		{name: "normal dueIn under fallback", dueIn: ptr(5.2), notified: 0, want: 5200 * time.Millisecond},
		{name: "normal dueIn capped by recheck when notified", dueIn: ptr(10), notified: 1, want: recheck},
		{name: "dueIn shorter than recheck wins", dueIn: ptr(0.5), notified: 1, want: 500 * time.Millisecond},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := computeDueWait(tc.dueIn, tc.notified, fallback, recheck)
			if got != tc.want {
				t.Fatalf("computeDueWait(%v, %d) = %v, want %v", tc.dueIn, tc.notified, got, tc.want)
			}
			if got <= 0 {
				t.Fatalf("computeDueWait must always be positive, got %v", got)
			}
		})
	}
}

func TestSleepRespectsCancelledContextAndNonPositiveWait(t *testing.T) {
	t.Parallel()

	cancelled, cancel := context.WithCancel(context.Background())
	cancel()

	for _, wait := range []time.Duration{-time.Second, 0, time.Hour} {
		if sleep(cancelled, wait) {
			t.Fatalf("sleep(cancelled, %v) = true, want false", wait)
		}
	}
	if !sleep(context.Background(), 0) {
		t.Fatal("sleep(active, 0) = false, want true")
	}
	if !sleep(context.Background(), -time.Millisecond) {
		t.Fatal("sleep(active, -1ms) = false, want true")
	}
}

func TestDueNotifierRunRecoversPanicsTimeoutsAndPreservesReconnectNotifyAll(t *testing.T) {
	t.Parallel()

	var logBuf bytes.Buffer
	var logMu sync.Mutex
	logger := slog.New(slog.NewTextHandler(&syncWriter{mu: &logMu, buf: &logBuf}, nil))

	n := NewDueNotifier(nil, Options{Logger: logger}, nil)
	n.stepTimeout = 25 * time.Millisecond
	n.errorWait = 2 * time.Millisecond
	n.fallback = 50 * time.Millisecond
	n.recheckDelay = 10 * time.Millisecond
	n.minGap = 0

	var stepCount atomic.Int32
	var reconnectRetried atomic.Bool
	doneSteps := make(chan struct{})
	var closeOnce sync.Once

	n.afterStep = func() {
		if stepCount.Load() == 4 {
			panic("afterStep boom")
		}
	}
	n.stepFn = func(ctx context.Context, queues []string, _ bool) (int64, *float64, error) {
		step := stepCount.Add(1)
		switch step {
		case 1:
			// Initial step has notifyAll=true; return an error so notifyAll must be preserved.
			if len(queues) == 0 {
				t.Errorf("step 1 expected full queue list on initial notifyAll")
			}
			return 0, nil, errors.New("transient db error")
		case 2:
			// Retry after step 1 error must still carry notifyAll queues; simulate step timeout.
			if len(queues) == 0 {
				t.Errorf("step 2 lost notifyAll after transient error")
			}
			<-ctx.Done()
			return 0, nil, ctx.Err()
		case 3:
			// Step after timeout must still carry notifyAll; simulate an unexpected panic.
			if len(queues) == 0 {
				t.Errorf("step 3 lost notifyAll after timeout")
			}
			panic("unexpected step panic")
		case 4:
			// Must recover from panic and still deliver notifyAll queues; afterStep panics here.
			if len(queues) > 0 {
				reconnectRetried.Store(true)
			}
			due := 0.002
			return 0, &due, nil
		default:
			closeOnce.Do(func() { close(doneSteps) })
			return 0, nil, nil
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		n.Run(ctx)
	}()

	// Hammer Wake concurrently under -race while Run executes.
	var wakeWG sync.WaitGroup
	for i := range 8 {
		wakeWG.Add(1)
		go func(idx int) {
			defer wakeWG.Done()
			for range 20 {
				n.Wake(idx%2 == 0)
			}
		}(i)
	}

	select {
	case <-doneSteps:
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatalf("DueNotifier did not progress past recovery steps; count=%d", stepCount.Load())
	}

	wakeWG.Wait()
	cancel()

	select {
	case <-exited:
	case <-time.After(2 * time.Second):
		t.Fatal("DueNotifier.Run did not exit promptly after context cancellation")
	}

	if !reconnectRetried.Load() {
		t.Fatal("notifyAll flag was not preserved across error, timeout, and panic retries")
	}
	logMu.Lock()
	logs := logBuf.String()
	logMu.Unlock()
	if !strings.Contains(logs, "due notifier step panic") || !strings.Contains(logs, "afterStep boom") {
		t.Fatalf("expected panic diagnostics in logs, got: %s", logs)
	}
}

type uniqueWakeTestArgs struct{}

func (uniqueWakeTestArgs) Kind() string { return "test.unique_wake" }

func (uniqueWakeTestArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:      QueueDefault,
		UniqueOpts: UniqueUnfinished,
	}
}

func TestMergeWakeInsertOptsPreservesArgsUniqueOptsAndAddsRetryable(t *testing.T) {
	t.Parallel()

	scheduledAt := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	merged := mergeWakeInsertOpts(uniqueWakeTestArgs{}, &river.InsertOpts{ScheduledAt: scheduledAt})
	if !merged.ScheduledAt.Equal(scheduledAt) {
		t.Fatalf("ScheduledAt=%v want %v", merged.ScheduledAt, scheduledAt)
	}
	if !merged.UniqueOpts.ByArgs {
		t.Fatal("expected UniqueOpts.ByArgs inherited from JobArgsWithInsertOpts")
	}
	if !slices.Contains(merged.UniqueOpts.ByState, rivertype.JobStateRetryable) {
		t.Fatalf("merged UniqueOpts.ByState=%v must include retryable", merged.UniqueOpts.ByState)
	}
	if slices.Contains(UniqueUnfinished.ByState, rivertype.JobStateRetryable) {
		t.Fatal("mergeWakeInsertOpts mutated global UniqueUnfinished.ByState")
	}
}

func TestHandlePanicLogsTruncatedStackTraceAndNilEnabledSafe(t *testing.T) {
	t.Parallel()

	var logs bytes.Buffer
	job := &rivertype.JobRow{Kind: "test.panic", ID: 42, Attempt: 1}
	bigTrace := strings.Repeat("goroutine 1\n", 1000)
	errorLogger{logger: slog.New(slog.NewTextHandler(&logs, nil))}.HandlePanic(t.Context(), job, "boom", bigTrace)
	text := logs.String()
	if !strings.Contains(text, "stack_trace=") || !strings.Contains(text, "...[truncated]") {
		t.Fatalf("expected truncated stack_trace in panic log, got: %s", text)
	}

	inner := &countedWorker{}
	worker := &enabledWorker[countedArgs]{Worker: inner, enabled: nil}
	if err := worker.Work(t.Context(), &river.Job[countedArgs]{}); err != nil || inner.runs != 1 {
		t.Fatalf("nil enabled predicate failed: runs=%d err=%v", inner.runs, err)
	}
}

type syncWriter struct {
	mu  *sync.Mutex
	buf *bytes.Buffer
}

func (w *syncWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.Write(p)
}
