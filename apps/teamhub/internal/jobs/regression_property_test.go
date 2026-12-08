package jobs

import (
	"context"
	"errors"
	"io"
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
	"pgregory.net/rapid"
)

// Regression commits: 6620626db
func TestPropertyComputeDueWaitClampsPositiveAndBounds(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		var dueIn *float64
		dueKind := rapid.IntRange(0, 7).Draw(t, "dueKind")
		switch dueKind {
		case 0:
			dueIn = nil
		case 1:
			v := math.NaN()
			dueIn = &v
		case 2:
			v := math.Inf(1)
			dueIn = &v
		case 3:
			v := math.Inf(-1)
			dueIn = &v
		case 4:
			v := rapid.Float64Range(-1e9, 0).Draw(t, "nonPositiveDue")
			dueIn = &v
		case 5:
			v := rapid.Float64Range(1e-9, 1e-3).Draw(t, "subMsDue")
			dueIn = &v
		case 6:
			v := rapid.Float64Range(1e-3, 1e5).Draw(t, "normalDue")
			dueIn = &v
		case 7:
			v := rapid.SampledFrom([]float64{1e9, 1e12, 1e18, 1e30, math.MaxFloat64}).Draw(t, "hugeDue")
			dueIn = &v
		}

		notified := rapid.Int64Range(-5, 100).Draw(t, "notified")

		var fallback time.Duration
		switch rapid.IntRange(0, 3).Draw(t, "fallbackKind") {
		case 0:
			fallback = time.Duration(rapid.Int64Range(-int64(time.Minute), 0).Draw(t, "nonPositiveFallback"))
		case 1:
			fallback = time.Duration(rapid.Int64Range(1, int64(dueNotifierMinDueWait)-1).Draw(t, "subMsFallback"))
		case 2:
			fallback = time.Duration(rapid.Int64Range(int64(dueNotifierMinDueWait), int64(time.Hour)).Draw(t, "normalFallback"))
		case 3:
			fallback = 24 * time.Hour
		}

		var recheckDelay time.Duration
		switch rapid.IntRange(0, 2).Draw(t, "recheckKind") {
		case 0:
			recheckDelay = time.Duration(rapid.Int64Range(-int64(time.Second), 0).Draw(t, "nonPositiveRecheck"))
		case 1:
			recheckDelay = time.Duration(rapid.Int64Range(1, int64(dueNotifierMinDueWait)-1).Draw(t, "subMsRecheck"))
		case 2:
			recheckDelay = time.Duration(rapid.Int64Range(int64(dueNotifierMinDueWait), int64(10*time.Minute)).Draw(t, "normalRecheck"))
		}

		got := computeDueWait(dueIn, notified, fallback, recheckDelay)

		if got < dueNotifierMinDueWait {
			t.Fatalf("computeDueWait returned %v < min %v", got, dueNotifierMinDueWait)
		}

		effFallback := fallback
		if effFallback <= 0 {
			effFallback = dueNotifierFallback
		}
		upperBound := max(effFallback, dueNotifierMinDueWait)
		if got > upperBound {
			t.Fatalf("computeDueWait returned %v > upperBound %v", got, upperBound)
		}

		if notified > 0 && recheckDelay > 0 {
			recheckBound := max(recheckDelay, dueNotifierMinDueWait)
			if got > recheckBound {
				t.Fatalf("computeDueWait(%v, notified=%d, recheck=%v) = %v > %v", dueIn, notified, recheckDelay, got, recheckBound)
			}
		}

		if dueIn == nil || math.IsNaN(*dueIn) || math.IsInf(*dueIn, 0) {
			want := effFallback
			if notified > 0 && recheckDelay > 0 {
				want = min(want, recheckDelay)
			}
			want = max(want, dueNotifierMinDueWait)
			if got != want {
				t.Fatalf("nil/NaN/Inf dueIn: got %v, want %v", got, want)
			}
		} else if *dueIn <= 0 {
			if got != dueNotifierMinDueWait {
				t.Fatalf("non-positive dueIn=%v: got %v, want %v", *dueIn, got, dueNotifierMinDueWait)
			}
		}

		// Monotonicity for finite positive dueIn values.
		a := rapid.Float64Range(1e-9, 1e5).Draw(t, "monoA")
		b := a + rapid.Float64Range(0, 1e5).Draw(t, "monoDelta")
		wa := computeDueWait(&a, notified, fallback, recheckDelay)
		wb := computeDueWait(&b, notified, fallback, recheckDelay)
		if wa > wb {
			t.Fatalf("computeDueWait not monotonic: a=%v -> %v > b=%v -> %v", a, wa, b, wb)
		}
	})
}

// Regression commits: 6620626db
func TestPropertyDueNotifierExecuteStepAndRunResilience(t *testing.T) {
	t.Parallel()

	discardLogger := slog.New(slog.NewTextHandler(io.Discard, nil))

	t.Run("executeStep bounds timeout and recovers arbitrary panics", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			n := NewDueNotifier(nil, Options{Logger: discardLogger}, nil)
			useDefaultTimeout := rapid.Bool().Draw(t, "useDefaultTimeout")
			if useDefaultTimeout {
				n.stepTimeout = time.Duration(rapid.Int64Range(-int64(time.Second), 0).Draw(t, "nonPosTimeout"))
			} else {
				n.stepTimeout = time.Duration(rapid.IntRange(2, 5).Draw(t, "msTimeout")) * time.Millisecond
			}

			mode := rapid.IntRange(0, 3).Draw(t, "stepMode")
			// Avoid actually sleeping 15s when testing default timeout with hang mode.
			if useDefaultTimeout && mode == 3 {
				mode = 2
			}
			wantNotified := rapid.Int64Range(0, 50).Draw(t, "notified")
			dueVal := rapid.Float64Range(-10, 100).Draw(t, "dueVal")
			panicMsg := rapid.StringN(1, 32, 32).Draw(t, "panicMsg")
			afterPanics := rapid.Bool().Draw(t, "afterPanics")

			var sawDeadline bool
			var remaining time.Duration
			n.stepFn = func(stepCtx context.Context, _ []string, _ bool) (int64, *float64, error) {
				dl, ok := stepCtx.Deadline()
				sawDeadline = ok
				if ok {
					remaining = time.Until(dl)
				}
				switch mode {
				case 0:
					return wantNotified, &dueVal, nil
				case 1:
					return 0, nil, errors.New("db step failed")
				case 2:
					panic(panicMsg)
				default:
					<-stepCtx.Done()
					return 0, nil, stepCtx.Err()
				}
			}
			if afterPanics {
				n.afterStep = func() { panic("afterStep:" + panicMsg) }
			}

			notified, dueIn, err := n.executeStep(context.Background(), n.queues, false)
			if !sawDeadline {
				t.Fatal("executeStep did not set a deadline on step context")
			}
			expectedTimeout := n.stepTimeout
			if expectedTimeout <= 0 {
				expectedTimeout = dueNotifierStepTimeout
			}
			if remaining > expectedTimeout+time.Second {
				t.Fatalf("step deadline %v exceeded configured timeout %v", remaining, expectedTimeout)
			}

			switch mode {
			case 0:
				if err != nil || notified != wantNotified || dueIn == nil || *dueIn != dueVal {
					t.Fatalf("ok mode returned (%d, %v, %v)", notified, dueIn, err)
				}
			case 1:
				if err == nil {
					t.Fatal("expected error from failing step")
				}
			case 2:
				if err == nil || !strings.Contains(err.Error(), "due notifier step panic") {
					t.Fatalf("panic mode err = %v, want panic recovery error", err)
				}
			case 3:
				if !errors.Is(err, context.DeadlineExceeded) {
					t.Fatalf("hang mode err = %v, want context.DeadlineExceeded", err)
				}
			}

			// runAfterStep must never propagate panics.
			n.runAfterStep(context.Background(), discardLogger)
		})
	})

	t.Run("Run survives generated step fault sequences preserves notifyAll and cancels cleanly", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			type stepAction struct {
				kind     int // 0=ok, 1=error, 2=panic, 3=timeout
				dueKind  int // 0=nil, 1=neg, 2=zero, 3=huge, 4=NaN, 5=smallPos
				notified int64
				badAfter bool
			}
			numSteps := rapid.IntRange(2, 5).Draw(t, "numSteps")
			actions := make([]stepAction, numSteps)
			hasTimeout := false
			for i := range numSteps {
				kind := rapid.IntRange(0, 3).Draw(t, "kind")
				// At most one timeout step per sequence so 100 rapid checks stay fast.
				if kind == 3 {
					if hasTimeout {
						kind = 1
					} else {
						hasTimeout = true
					}
				}
				actions[i] = stepAction{
					kind:     kind,
					dueKind:  rapid.IntRange(0, 5).Draw(t, "dueKind"),
					notified: rapid.Int64Range(0, 3).Draw(t, "notified"),
					badAfter: rapid.Bool().Draw(t, "badAfter"),
				}
			}
			// Append one guaranteed success step at the end so Run completes the whole script.
			actions = append(actions, stepAction{kind: 0, dueKind: 5, notified: 0})

			n := NewDueNotifier(nil, Options{Logger: discardLogger}, nil)
			n.stepTimeout = 3 * time.Millisecond
			n.errorWait = time.Millisecond
			n.fallback = 3 * time.Millisecond
			n.recheckDelay = 2 * time.Millisecond
			n.minGap = 0

			var idx atomic.Int32
			var succeededOnce atomic.Bool
			var lostNotifyAll atomic.Bool
			done := make(chan struct{})
			var doneOnce sync.Once

			n.afterStep = func() {
				cur := int(idx.Load()) - 1
				if cur >= 0 && cur < len(actions) && actions[cur].badAfter {
					panic("afterStep fault")
				}
			}
			n.stepFn = func(stepCtx context.Context, queues []string, _ bool) (int64, *float64, error) {
				i := int(idx.Add(1)) - 1
				if !succeededOnce.Load() && len(queues) == 0 {
					lostNotifyAll.Store(true)
				}
				if i >= len(actions) {
					doneOnce.Do(func() { close(done) })
					return 0, nil, nil
				}
				act := actions[i]
				switch act.kind {
				case 1:
					return 0, nil, errors.New("transient error")
				case 2:
					panic("injected step panic")
				case 3:
					<-stepCtx.Done()
					return 0, nil, stepCtx.Err()
				default:
					succeededOnce.Store(true)
					if i == len(actions)-1 {
						doneOnce.Do(func() { close(done) })
					}
					var due *float64
					switch act.dueKind {
					case 1:
						v := -5.0
						due = &v
					case 2:
						v := 0.0
						due = &v
					case 3:
						v := 1e12
						due = &v
					case 4:
						v := math.NaN()
						due = &v
					case 5:
						v := 0.001
						due = &v
					}
					return act.notified, due, nil
				}
			}

			ctx, cancel := context.WithCancel(context.Background())
			exited := make(chan struct{})
			go func() {
				defer close(exited)
				n.Run(ctx)
			}()

			select {
			case <-done:
			case <-time.After(2 * time.Second):
				cancel()
				<-exited
				t.Fatalf("DueNotifier stalled on script; completed=%d/%d", idx.Load(), len(actions))
			}

			cancel()
			select {
			case <-exited:
			case <-time.After(2 * time.Second):
				t.Fatal("DueNotifier did not exit promptly on cancel")
			}

			if lostNotifyAll.Load() {
				t.Fatal("DueNotifier dropped notifyAll before first successful step")
			}
		})
	})
}

type propPlainJobArgs struct{}

func (propPlainJobArgs) Kind() string { return "prop.plain" }

type propWithOptsJobArgs struct {
	opts river.InsertOpts
}

func (propWithOptsJobArgs) Kind() string                   { return "prop.with_opts" }
func (a propWithOptsJobArgs) InsertOpts() river.InsertOpts { return a.opts }

func drawUniqueOpts(t *rapid.T, prefix string) river.UniqueOpts {
	allStates := []rivertype.JobState{
		rivertype.JobStateAvailable,
		rivertype.JobStateCancelled,
		rivertype.JobStateCompleted,
		rivertype.JobStateDiscarded,
		rivertype.JobStatePending,
		rivertype.JobStateRetryable,
		rivertype.JobStateRunning,
		rivertype.JobStateScheduled,
	}
	numStates := rapid.IntRange(0, 5).Draw(t, prefix+"_numStates")
	var byState []rivertype.JobState
	if numStates > 0 {
		// Allocate extra capacity intentionally to catch accidental in-place append mutation.
		extraCap := rapid.IntRange(0, 4).Draw(t, prefix+"_extraCap")
		byState = make([]rivertype.JobState, numStates, numStates+extraCap)
		for i := range numStates {
			byState[i] = rapid.SampledFrom(allStates).Draw(t, prefix+"_state")
		}
	}
	var period time.Duration
	if rapid.Bool().Draw(t, prefix+"_hasPeriod") {
		period = time.Duration(rapid.IntRange(1, 3600).Draw(t, prefix+"_periodSec")) * time.Second
	}
	return river.UniqueOpts{
		ByArgs:      rapid.Bool().Draw(t, prefix+"_byArgs"),
		ByPeriod:    period,
		ByQueue:     rapid.Bool().Draw(t, prefix+"_byQueue"),
		ByState:     byState,
		ExcludeKind: rapid.Bool().Draw(t, prefix+"_excludeKind"),
	}
}

func drawInsertOpts(t *rapid.T, prefix string) river.InsertOpts {
	var scheduledAt time.Time
	if rapid.Bool().Draw(t, prefix+"_hasScheduledAt") {
		scheduledAt = time.Unix(rapid.Int64Range(1_700_000_000, 1_900_000_000).Draw(t, prefix+"_schedUnix"), 0).UTC()
	}
	return river.InsertOpts{
		MaxAttempts: rapid.IntRange(0, 25).Draw(t, prefix+"_maxAttempts"),
		Priority:    rapid.IntRange(0, 4).Draw(t, prefix+"_priority"),
		Queue:       rapid.SampledFrom([]string{"", QueueDefault, QueueSchedule, QueueMaintenance}).Draw(t, prefix+"_queue"),
		ScheduledAt: scheduledAt,
		Tags:        rapid.SliceOfN(rapid.StringMatching(`[a-z0-9_]{1,8}`), 0, 3).Draw(t, prefix+"_tags"),
		UniqueOpts:  drawUniqueOpts(t, prefix+"_unique"),
	}
}

// Regression commits: 6620626db
func TestPropertyMergeWakeInsertOptsPreservesUniqueAndRetryable(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		hasArgOpts := rapid.Bool().Draw(t, "hasArgOpts")
		var argOpts river.InsertOpts
		var args river.JobArgs = propPlainJobArgs{}
		var argBackingBefore []rivertype.JobState
		if hasArgOpts {
			argOpts = drawInsertOpts(t, "arg")
			if argOpts.UniqueOpts.ByState != nil {
				full := argOpts.UniqueOpts.ByState[:cap(argOpts.UniqueOpts.ByState)]
				for i := len(argOpts.UniqueOpts.ByState); i < len(full); i++ {
					full[i] = rivertype.JobStateCompleted
				}
				argBackingBefore = slices.Clone(full)
			}
			args = propWithOptsJobArgs{opts: argOpts}
		}

		callerNonNil := rapid.Bool().Draw(t, "callerNonNil")
		var callerOpts *river.InsertOpts
		var callerBackingBefore []rivertype.JobState
		if callerNonNil {
			o := drawInsertOpts(t, "caller")
			if o.UniqueOpts.ByState != nil {
				full := o.UniqueOpts.ByState[:cap(o.UniqueOpts.ByState)]
				for i := len(o.UniqueOpts.ByState); i < len(full); i++ {
					full[i] = rivertype.JobStateDiscarded
				}
				callerBackingBefore = slices.Clone(full)
			}
			callerOpts = &o
		}

		// Verify uniqueOptsEmpty matches exact specification.
		if callerOpts != nil {
			u := callerOpts.UniqueOpts
			wantEmpty := !u.ByArgs && u.ByPeriod == 0 && !u.ByQueue && len(u.ByState) == 0 && !u.ExcludeKind
			if got := uniqueOptsEmpty(u); got != wantEmpty {
				t.Fatalf("uniqueOptsEmpty(%+v) = %v, want %v", u, got, wantEmpty)
			}
		}

		merged := mergeWakeInsertOpts(args, callerOpts)
		if merged == nil {
			t.Fatal("mergeWakeInsertOpts returned nil")
		}

		// Determine which UniqueOpts must be active before retryable injection.
		var expectedUnique river.UniqueOpts
		switch {
		case callerOpts != nil:
			if merged.Queue != callerOpts.Queue || merged.Priority != callerOpts.Priority ||
				merged.MaxAttempts != callerOpts.MaxAttempts || !merged.ScheduledAt.Equal(callerOpts.ScheduledAt) ||
				!slices.Equal(merged.Tags, callerOpts.Tags) {
				t.Fatalf("caller non-unique fields not preserved: got=%+v caller=%+v", *merged, *callerOpts)
			}
			if uniqueOptsEmpty(callerOpts.UniqueOpts) && hasArgOpts && !uniqueOptsEmpty(argOpts.UniqueOpts) {
				expectedUnique = argOpts.UniqueOpts
			} else {
				expectedUnique = callerOpts.UniqueOpts
			}
		case hasArgOpts:
			if merged.Queue != argOpts.Queue || merged.Priority != argOpts.Priority ||
				merged.MaxAttempts != argOpts.MaxAttempts || !merged.ScheduledAt.Equal(argOpts.ScheduledAt) ||
				!slices.Equal(merged.Tags, argOpts.Tags) {
				t.Fatalf("arg default non-unique fields not preserved: got=%+v arg=%+v", *merged, argOpts)
			}
			expectedUnique = argOpts.UniqueOpts
		default:
			expectedUnique = river.UniqueOpts{}
		}

		if merged.UniqueOpts.ByArgs != expectedUnique.ByArgs ||
			merged.UniqueOpts.ByPeriod != expectedUnique.ByPeriod ||
			merged.UniqueOpts.ByQueue != expectedUnique.ByQueue ||
			merged.UniqueOpts.ExcludeKind != expectedUnique.ExcludeKind {
			t.Fatalf("merged UniqueOpts scalar fields = %+v, want %+v", merged.UniqueOpts, expectedUnique)
		}

		if len(expectedUnique.ByState) == 0 {
			if len(merged.UniqueOpts.ByState) != 0 {
				t.Fatalf("expected empty ByState, got %v", merged.UniqueOpts.ByState)
			}
		} else {
			if !slices.Contains(merged.UniqueOpts.ByState, rivertype.JobStateRetryable) {
				t.Fatalf("merged ByState %v missing JobStateRetryable", merged.UniqueOpts.ByState)
			}
			for _, st := range expectedUnique.ByState {
				if !slices.Contains(merged.UniqueOpts.ByState, st) {
					t.Fatalf("merged ByState %v dropped state %v", merged.UniqueOpts.ByState, st)
				}
			}
			if slices.Contains(expectedUnique.ByState, rivertype.JobStateRetryable) {
				if !slices.Equal(merged.UniqueOpts.ByState, expectedUnique.ByState) {
					t.Fatalf("ByState with retryable already present changed: got=%v want=%v", merged.UniqueOpts.ByState, expectedUnique.ByState)
				}
			} else if len(merged.UniqueOpts.ByState) != len(expectedUnique.ByState)+1 {
				t.Fatalf("expected exactly one appended state (retryable), got=%v base=%v", merged.UniqueOpts.ByState, expectedUnique.ByState)
			}
		}

		// Neither caller's nor job args' ByState backing array may ever be mutated.
		if callerOpts != nil && callerOpts.UniqueOpts.ByState != nil {
			after := callerOpts.UniqueOpts.ByState[:cap(callerOpts.UniqueOpts.ByState)]
			if !slices.Equal(after, callerBackingBefore) {
				t.Fatalf("caller ByState backing array mutated: before=%v after=%v", callerBackingBefore, after)
			}
		}
		if hasArgOpts && argOpts.UniqueOpts.ByState != nil {
			after := argOpts.UniqueOpts.ByState[:cap(argOpts.UniqueOpts.ByState)]
			if !slices.Equal(after, argBackingBefore) {
				t.Fatalf("arg ByState backing array mutated: before=%v after=%v", argBackingBefore, after)
			}
		}
	})
}
