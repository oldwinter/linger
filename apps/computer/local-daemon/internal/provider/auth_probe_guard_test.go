package provider

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestRuntimeProbeBackoffExponentialAndCap(t *testing.T) {
	t.Parallel()
	b := newRuntimeProbeBackoff()
	base := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	interval := 15 * time.Second
	stability := authProbeStabilityWindow(interval, 0)

	wantDelays := []time.Duration{
		30 * time.Second,
		1 * time.Minute,
		2 * time.Minute,
		4 * time.Minute,
		8 * time.Minute,
		16 * time.Minute,
		32 * time.Minute,
	}
	now := base
	for i, wantDelay := range wantDelays {
		if got := b.nextAttempt("cursor", now, stability); got != i+1 {
			t.Fatalf("attempt %d: nextAttempt=%d, want %d", i+1, got, i+1)
		}
		attempt, delay, exhausted := b.recordFailure("cursor", true, now, now, interval, stability)
		if attempt != i+1 || delay != wantDelay || exhausted {
			t.Fatalf("step %d: got attempt=%d delay=%v exhausted=%v, want attempt=%d delay=%v exhausted=false",
				i+1, attempt, delay, exhausted, i+1, wantDelay)
		}
		if !b.shouldSkip("cursor", now.Add(wantDelay-time.Millisecond)) {
			t.Fatalf("step %d: shouldSkip=false just before deadline", i+1)
		}
		if b.shouldSkip("cursor", now.Add(wantDelay)) {
			t.Fatalf("step %d: shouldSkip=true at deadline", i+1)
		}
		now = now.Add(wantDelay)
	}

	// Attempt 8 hits maxConsecutiveAuthProbeTimeouts and stays paused until reset.
	attempt, delay, exhausted := b.recordFailure("cursor", true, now, now, interval, stability)
	if attempt != maxConsecutiveAuthProbeTimeouts || delay != 0 || !exhausted {
		t.Fatalf("final attempt: got attempt=%d delay=%v exhausted=%v, want %d/0/true",
			attempt, delay, exhausted, maxConsecutiveAuthProbeTimeouts)
	}
	if !b.shouldSkip("cursor", now.Add(24*time.Hour)) {
		t.Fatal("exhausted runtime must remain skipped until env/executable change or manual refresh")
	}

	// Single recovery exits exhaustion and reports prior degradation, while
	// retaining cooldown and stability memory until the full stability window elapses.
	if !b.recordSuccess("cursor", now, stability) {
		t.Fatal("recordSuccess = false, want true after exhaustion")
	}
	if b.recordSuccess("cursor", now.Add(time.Second), stability) {
		t.Fatal("second recordSuccess must not re-report prior degradation")
	}
	if !b.shouldSkip("cursor", now.Add(32*time.Minute-time.Millisecond)) {
		t.Fatal("post-recovery cooldown must remain active for lastDelay (32m)")
	}
	if b.shouldSkip("cursor", now.Add(32*time.Minute)) {
		t.Fatal("post-recovery cooldown must elapse at lastDelay (32m)")
	}
	// Effective stability window is max(stability, 2*lastDelay) = 64m.
	if got := b.nextAttempt("cursor", now.Add(63*time.Minute), stability); got <= 1 {
		t.Fatalf("nextAttempt before stability window elapsed = %d, want > 1", got)
	}
	if b.recordSuccess("cursor", now.Add(64*time.Minute), stability) {
		t.Fatal("steady recordSuccess after stability window unexpectedly reported degradation")
	}
	if b.shouldSkip("cursor", now.Add(64*time.Minute)) || b.nextAttempt("cursor", now.Add(64*time.Minute), stability) != 1 {
		t.Fatal("backoff was not fully cleared after stability window elapsed cleanly")
	}

	// Definite authentication_required clears timeout backoff immediately.
	b.recordFailure("antigravity", true, now, now, interval, stability)
	b.recordAuthRequired("antigravity")
	if b.shouldSkip("antigravity", now) || b.nextAttempt("antigravity", now, stability) != 1 {
		t.Fatal("recordAuthRequired did not clear timeout backoff")
	}

	// Non-timeout errors preserve normal cadence across attempts 1..4 before backing off.
	for i := 1; i < authProbeErrorBackoffThreshold; i++ {
		_, d, ex := b.recordFailure("hermes", false, now, now, interval, stability)
		if d != 0 || ex || b.shouldSkip("hermes", now) {
			t.Fatalf("non-timeout attempt %d unexpectedly backed off: delay=%v exhausted=%v", i, d, ex)
		}
	}
	_, d, ex := b.recordFailure("hermes", false, now, now, interval, stability)
	if d != 30*time.Second || ex || !b.shouldSkip("hermes", now.Add(10*time.Second)) {
		t.Fatalf("non-timeout attempt %d expected 30s backoff, got delay=%v exhausted=%v", authProbeErrorBackoffThreshold, d, ex)
	}

	// resetAll clears every runtime.
	b.resetAll()
	if b.shouldSkip("hermes", now) {
		t.Fatal("resetAll did not clear hermes backoff")
	}

	// Overflow-safe capping at maxAuthProbeBackoff.
	if got := exponentialAuthProbeBackoff(15*time.Second, 40, maxAuthProbeBackoff); got != maxAuthProbeBackoff {
		t.Fatalf("exponentialAuthProbeBackoff cap=%v, want %v", got, maxAuthProbeBackoff)
	}
}

func TestRuntimeProbeBackoffFlappingEscalatesInsteadOfOscillatingAtAttempt1(t *testing.T) {
	t.Parallel()
	b := newRuntimeProbeBackoff()
	interval := 15 * time.Second
	readyInterval := 15 * time.Minute
	stability := authProbeStabilityWindow(interval, readyInterval)
	if stability != 30*time.Minute {
		t.Fatalf("stability window = %v, want 30m", stability)
	}

	now := time.Date(2026, 12, 12, 20, 0, 0, 0, time.UTC)

	// Simulate the production sawtooth pattern:
	// timeout -> recover -> timeout -> recover -> non-timeout error -> recover -> timeout.
	attempt1, delay1, exhausted1 := b.recordFailure("cursor", true, now, now, interval, stability)
	if attempt1 != 1 || delay1 != 30*time.Second || exhausted1 {
		t.Fatalf("failure 1 = (%d, %v, %v), want (1, 30s, false)", attempt1, delay1, exhausted1)
	}
	now = now.Add(45 * time.Second)
	if !b.recordSuccess("cursor", now, stability) {
		t.Fatal("recovery 1 must report prior degradation")
	}
	if !b.shouldSkip("cursor", now.Add(15*time.Second)) {
		t.Fatal("recovered runtime must respect post-recovery 30s cooldown")
	}

	// Next timeout arrives 60s later (inside stability window) -> must escalate to attempt=2 (1m).
	now = now.Add(60 * time.Second)
	if got := b.nextAttempt("cursor", now, stability); got != 2 {
		t.Fatalf("nextAttempt after quick recovery = %d, want 2", got)
	}
	attempt2, delay2, exhausted2 := b.recordFailure("cursor", true, now, now.Add(15*time.Second), interval, stability)
	if attempt2 != 2 || delay2 != time.Minute || exhausted2 {
		t.Fatalf("failure 2 = (%d, %v, %v), want (2, 1m, false)", attempt2, delay2, exhausted2)
	}
	now = now.Add(75 * time.Second)
	if !b.recordSuccess("cursor", now, stability) {
		t.Fatal("recovery 2 must report prior degradation")
	}

	// Interleaved non-timeout ACP -32603 error must NOT erase prior timeout severity.
	now = now.Add(2 * time.Minute)
	errAttempt, errDelay, _ := b.recordFailure("cursor", false, now, now, interval, stability)
	if errAttempt != 1 || errDelay != 0 {
		t.Fatalf("interleaved non-timeout error = (%d, %v), want (1, 0)", errAttempt, errDelay)
	}
	now = now.Add(30 * time.Second)
	if !b.recordSuccess("cursor", now, stability) {
		t.Fatal("recovery 3 after non-timeout error must report prior degradation")
	}

	// Timeout after the interleaved error must escalate to attempt=3 (2m), never reset to 1.
	now = now.Add(2 * time.Minute)
	attempt3, delay3, exhausted3 := b.recordFailure("cursor", true, now, now.Add(15*time.Second), interval, stability)
	if attempt3 != 3 || delay3 != 2*time.Minute || exhausted3 {
		t.Fatalf("failure 3 = (%d, %v, %v), want (3, 2m, false)", attempt3, delay3, exhausted3)
	}

	// Once recovered and healthy for the full stability window without failures,
	// a later timeout starts fresh at attempt=1.
	now = now.Add(2 * time.Minute)
	if !b.recordSuccess("cursor", now, stability) {
		t.Fatal("recovery 4 must report prior degradation")
	}
	now = now.Add(stability)
	if got := b.nextAttempt("cursor", now, stability); got != 1 {
		t.Fatalf("nextAttempt after full stability window = %d, want 1", got)
	}
	freshAttempt, freshDelay, _ := b.recordFailure("cursor", true, now, now, interval, stability)
	if freshAttempt != 1 || freshDelay != 30*time.Second {
		t.Fatalf("timeout after stability window = (%d, %v), want (1, 30s)", freshAttempt, freshDelay)
	}
}

func TestRuntimeProbeFailureKindsAndReadyRetention(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name string
		err  error
		want runtimeProbeFailureKind
	}{
		{name: "timeout", err: context.DeadlineExceeded, want: runtimeProbeFailureTimeout},
		{name: "canceled", err: context.Canceled, want: runtimeProbeFailureCanceled},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := canceledProbeOutcome(tc.err)
			if out.failureKind != tc.want || strings.Contains(out.Message, "authentication could not be verified") {
				t.Fatalf("canceledProbeOutcome(%v) = %+v, want kind=%v without auth classification", tc.err, out, tc.want)
			}
		})
	}

	previous := RuntimeDiagnostic{Type: "cursor", Status: "ready", ExecutablePath: "/bin/cursor-agent"}
	observed := RuntimeDiagnostic{
		Type:                 "cursor",
		Status:               "error",
		ExecutablePath:       previous.ExecutablePath,
		authProbeFailed:      true,
		authProbeFailureKind: runtimeProbeFailureACP,
		Error:                &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "Cursor CLI ACP error -32603: Internal error"},
	}
	retained := retainReadyRuntimesDuringTransientFailures(
		DiscoveryResult{Diagnostics: []RuntimeDiagnostic{previous}},
		DiscoveryResult{Diagnostics: []RuntimeDiagnostic{previous}},
		DiscoveryResult{Diagnostics: []RuntimeDiagnostic{observed}},
		map[string]int{},
		false,
	)
	got := findRuntimeDiagnostic(retained.Diagnostics, "cursor")
	if got == nil || got.Status != "ready" || !got.authProbeDegraded {
		t.Fatalf("ACP internal failure was not retained as degraded ready: %+v", got)
	}
}

func TestAuthProbeSingleFlightDeduplication(t *testing.T) {
	t.Parallel()
	sf := newAuthProbeSingleFlight()
	started := make(chan struct{})
	release := make(chan struct{})
	var runs atomic.Int32

	const callers = 6
	results := make([]runtimeProbeOutcome, callers)
	shared := make([]bool, callers)
	var wg sync.WaitGroup
	for i := range callers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx], shared[idx] = sf.do(context.Background(), "same-key", func(context.Context) runtimeProbeOutcome {
				if runs.Add(1) == 1 {
					close(started)
				}
				<-release
				return runtimeProbeOutcome{
					Status: "ready",
					catalog: &native.ModelList{
						Models: []native.ModelOption{{
							ID:    "m1",
							Label: "Model 1",
							Effort: &native.EffortSupport{
								Default: "medium",
								Options: []native.EffortOption{{Value: "medium"}},
							},
						}},
					},
				}
			})
			// Mutate each caller's returned catalog to verify deep-cloned slices under -race.
			if results[idx].catalog != nil && len(results[idx].catalog.Models) > 0 {
				results[idx].catalog.Models[0].Label = "mutated"
				results[idx].catalog.Models[0].Effort.Options[0].Value = "high"
			}
		}(i)
	}
	<-started
	time.Sleep(25 * time.Millisecond)
	close(release)
	wg.Wait()

	if got := runs.Load(); got != 1 {
		t.Fatalf("underlying probe ran %d times, want 1", got)
	}
	sharedCount := 0
	for i := range callers {
		if results[i].Status != "ready" {
			t.Fatalf("caller %d outcome=%+v, want ready", i, results[i])
		}
		if shared[i] {
			sharedCount++
		}
	}
	if sharedCount != callers-1 {
		t.Fatalf("shared waiters=%d, want %d", sharedCount, callers-1)
	}

	// Canceling one of two waiters leaves the in-flight probe running for the other.
	started2 := make(chan struct{})
	release2 := make(chan struct{})
	cancelCtx, cancelFirst := context.WithCancel(context.Background())
	secondDone := make(chan runtimeProbeOutcome, 1)
	firstDone := make(chan runtimeProbeOutcome, 1)
	go func() {
		out, _ := sf.do(cancelCtx, "two-waiters", func(flightCtx context.Context) runtimeProbeOutcome {
			close(started2)
			select {
			case <-release2:
				return runtimeProbeOutcome{Status: "ready"}
			case <-flightCtx.Done():
				return canceledProbeOutcome(flightCtx.Err())
			}
		})
		firstDone <- out
	}()
	<-started2
	go func() {
		out, _ := sf.do(context.Background(), "two-waiters", func(context.Context) runtimeProbeOutcome {
			t.Error("second caller should have joined in-flight call")
			return runtimeProbeOutcome{Status: "error"}
		})
		secondDone <- out
	}()
	time.Sleep(20 * time.Millisecond)
	cancelFirst()
	if out := <-firstDone; out.Status != "error" || out.failureKind != runtimeProbeFailureCanceled {
		t.Fatalf("canceled waiter outcome=%+v, want error", out)
	}
	close(release2)
	if out := <-secondDone; out.Status != "ready" {
		t.Fatalf("surviving waiter outcome=%+v, want ready", out)
	}

	// Canceling the sole waiter cancels the leader and waits for cleanup before returning.
	started3 := make(chan struct{})
	var cleaned atomic.Bool
	soleCtx, cancelSole := context.WithCancel(context.Background())
	go func() {
		<-started3
		cancelSole()
	}()
	out3, _ := sf.do(soleCtx, "sole-waiter", func(flightCtx context.Context) runtimeProbeOutcome {
		close(started3)
		<-flightCtx.Done()
		time.Sleep(15 * time.Millisecond)
		cleaned.Store(true)
		return canceledProbeOutcome(flightCtx.Err())
	})
	if out3.Status != "error" || out3.failureKind != runtimeProbeFailureCanceled || !cleaned.Load() {
		t.Fatalf("sole waiter returned before cleanup: out=%+v cleaned=%v", out3, cleaned.Load())
	}
}

func TestAuthProbeSingleFlightEvictsCanceledCallDuringTeardown(t *testing.T) {
	t.Parallel()
	sf := newAuthProbeSingleFlight()
	const key = "antigravity:evict-during-teardown"

	flight1Started := make(chan struct{})
	flight1TearingDown := make(chan struct{})
	releaseFlight1Teardown := make(chan struct{})
	firstDone := make(chan runtimeProbeOutcome, 1)

	ctx1, cancel1 := context.WithCancel(context.Background())
	go func() {
		out, shared := sf.do(ctx1, key, func(flightCtx context.Context) runtimeProbeOutcome {
			close(flight1Started)
			<-flightCtx.Done()
			close(flight1TearingDown)
			<-releaseFlight1Teardown
			return canceledProbeOutcome(flightCtx.Err())
		})
		if shared {
			t.Error("first caller unexpectedly joined an existing flight")
		}
		firstDone <- out
	}()

	<-flight1Started
	cancel1()
	// Wait until flight 1 has observed cancellation and is blocked in teardown.
	// The canceled entry must already be evicted from sf.inFlight.
	<-flight1TearingDown

	flight2Started := make(chan struct{})
	releaseFlight2 := make(chan struct{})
	secondDone := make(chan struct {
		out    runtimeProbeOutcome
		shared bool
	}, 1)

	go func() {
		out, shared := sf.do(context.Background(), key, func(flightCtx context.Context) runtimeProbeOutcome {
			close(flight2Started)
			select {
			case <-releaseFlight2:
				return runtimeProbeOutcome{Status: "ready"}
			case <-flightCtx.Done():
				return canceledProbeOutcome(flightCtx.Err())
			}
		})
		secondDone <- struct {
			out    runtimeProbeOutcome
			shared bool
		}{out: out, shared: shared}
	}()

	select {
	case <-flight2Started:
	case <-time.After(2 * time.Second):
		close(releaseFlight1Teardown)
		t.Fatal("second caller attached to canceled flight instead of starting a fresh flight")
	}

	// Finish flight 1's delayed teardown while flight 2 is still running.
	// Flight 1 must not delete or disturb flight 2 in sf.inFlight.
	close(releaseFlight1Teardown)
	if out1 := <-firstDone; out1.Status != "error" || out1.failureKind != runtimeProbeFailureCanceled {
		t.Fatalf("first canceled caller outcome=%+v, want error failureKind=canceled", out1)
	}

	// A third caller arriving after flight 1's teardown completes must coalesce
	// onto flight 2 rather than spawning a duplicate flight.
	thirdDone := make(chan struct {
		out    runtimeProbeOutcome
		shared bool
	}, 1)
	go func() {
		out, shared := sf.do(context.Background(), key, func(context.Context) runtimeProbeOutcome {
			t.Error("third caller spawned a duplicate flight; flight 1 teardown evicted flight 2")
			return runtimeProbeOutcome{Status: "error"}
		})
		thirdDone <- struct {
			out    runtimeProbeOutcome
			shared bool
		}{out: out, shared: shared}
	}()

	// Wait until the third waiter is registered on flight 2 before releasing it.
	deadline := time.Now().Add(2 * time.Second)
	for {
		sf.mu.Lock()
		active := sf.inFlight[key]
		waiters := 0
		if active != nil {
			waiters = active.waiters
		}
		sf.mu.Unlock()
		if waiters >= 2 {
			break
		}
		if time.Now().After(deadline) {
			close(releaseFlight2)
			t.Fatalf("third caller did not attach to flight 2 (active=%v waiters=%d)", active != nil, waiters)
		}
		time.Sleep(time.Millisecond)
	}

	close(releaseFlight2)
	res2 := <-secondDone
	if res2.shared || res2.out.Status != "ready" {
		t.Fatalf("second caller = %+v, want shared=false Status=ready", res2)
	}
	res3 := <-thirdDone
	if !res3.shared || res3.out.Status != "ready" {
		t.Fatalf("third caller = %+v, want shared=true Status=ready", res3)
	}
}

func TestAuthProbeSingleFlightAlignsDeadlineAndCancelOutcome(t *testing.T) {
	t.Parallel()
	t.Run("deadline_exceeded_aligns_canceled_flight_to_timeout", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()

		out, shared := sf.do(ctx, "deadline-vs-cancel", func(flightCtx context.Context) runtimeProbeOutcome {
			<-flightCtx.Done()
			// Mirrors Antigravity/BYOR probes returning a canceled error when
			// their shared runCtx is canceled by the last waiter's deadline.
			return runtimeProbeOutcome{
				Status:      "error",
				Code:        "RUNTIME_DIAGNOSTIC_FAILED",
				Message:     "Antigravity authentication check was canceled",
				timedOut:    false,
				failureKind: runtimeProbeFailureCanceled,
			}
		})
		if shared {
			t.Fatal("sole caller unexpectedly shared flight")
		}
		if out.Status != "error" || !out.timedOut || out.failureKind != runtimeProbeFailureTimeout || !strings.Contains(out.Message, "timed out") {
			t.Fatalf("deadline outcome = %+v, want error timedOut=true failureKind=timeout with timeout message", out)
		}
	})

	t.Run("explicit_cancel_aligns_timed_out_flight_to_canceled", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		ctx, cancel := context.WithCancel(context.Background())
		started := make(chan struct{})
		go func() {
			<-started
			cancel()
		}()

		out, _ := sf.do(ctx, "cancel-vs-timeout", func(flightCtx context.Context) runtimeProbeOutcome {
			close(started)
			<-flightCtx.Done()
			return runtimeProbeOutcome{
				Status:      "error",
				Code:        "RUNTIME_DIAGNOSTIC_FAILED",
				Message:     "Antigravity authentication check timed out",
				timedOut:    true,
				failureKind: runtimeProbeFailureTimeout,
			}
		})
		if out.Status != "error" || out.timedOut || out.failureKind != runtimeProbeFailureCanceled || !strings.Contains(out.Message, "canceled") {
			t.Fatalf("cancel outcome = %+v, want error timedOut=false failureKind=canceled with canceled message", out)
		}
	})

	t.Run("deadline_exceeded_preserves_completed_authentication_required", func(t *testing.T) {
		sf := newAuthProbeSingleFlight()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()

		out, _ := sf.do(ctx, "deadline-vs-auth-required", func(flightCtx context.Context) runtimeProbeOutcome {
			<-flightCtx.Done()
			return runtimeProbeOutcome{
				Status:  "authentication_required",
				Code:    "RUNTIME_AUTHENTICATION_REQUIRED",
				Message: "Sign-in required",
			}
		})
		if out.Status != "authentication_required" || out.Code != "RUNTIME_AUTHENTICATION_REQUIRED" {
			t.Fatalf("auth_required outcome = %+v, want authentication_required preserved", out)
		}
	})
}

// Keep a real second process with inherited pipes. On macOS the environment
// of /bin/sleep can be unreadable, so ownership checks must protect it.
func TestProbeTimeoutChild(t *testing.T) {
	t.Parallel()
	switch os.Getenv("PROBE_WAIT") {
	case "auth":
		time.Sleep(5 * time.Second)
	case "version", "rpc":
		time.Sleep(30 * time.Second)
	default:
		return
	}
	os.Exit(0)
}

func probeChildExecutable(t *testing.T) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return exe
}

func TestRuntimeMonitorTimeoutRetainsReadyAppliesBackoffAndReportsRealLogout(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses POSIX shebang")
	}
	root := t.TempDir()
	cursorPath := filepath.Join(root, "cursor-agent")
	modeFile := filepath.Join(root, "mode")
	countFile := filepath.Join(root, "count")

	script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2026.12.02-5c6ebdc"
  exit 0
fi
mode="ready"
if [ -f "$MODE_FILE" ]; then read mode < "$MODE_FILE"; fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      echo x >> "$COUNT_FILE"
      case "$mode" in
        timeout)
          PROBE_WAIT=auth "$PROBE_CHILD" -test.run='^TestProbeTimeoutChild$'
          ;;
        unauth)
          printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"login required"}}\n'
          ;;
        *)
          printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1","models":{"currentModelId":"m1","availableModels":[{"modelId":"m1","name":"M1"}]}}}\n'
          ;;
      esac
      ;;
  esac
done
`
	if err := os.WriteFile(cursorPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	// Warm the temp shell fixture outside the 200ms probe budget so macOS first-exec scanning does not flake.
	if out, err := exec.CommandContext(t.Context(), cursorPath, "--version").CombinedOutput(); err != nil {
		t.Fatalf("warm fixture: %v (%s)", err, out)
	}
	setMode := func(m string) {
		t.Helper()
		if err := os.WriteFile(modeFile, []byte(m+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	probeCount := func() int {
		data, err := os.ReadFile(countFile)
		if err != nil {
			return 0
		}
		return strings.Count(string(data), "x")
	}

	setMode("ready")
	env := map[string]string{
		"HOME":        root,
		"PATH":        "/usr/bin:/bin",
		"MODE_FILE":   modeFile,
		"COUNT_FILE":  countFile,
		"PROBE_CHILD": probeChildExecutable(t),
	}
	opts := DiscoveryOptions{
		Runtimes:        []string{"cursor"},
		ConfiguredPaths: map[string]string{"cursor": cursorPath},
		Environment:     env,
		Timeout:         200 * time.Millisecond,
	}
	initial, err := Discover(t.Context(), opts)
	if err != nil || len(initial.Diagnostics) != 1 || initial.Diagnostics[0].Status != "ready" {
		t.Fatalf("initial Discover = %+v err=%v", initial, err)
	}
	_ = os.Remove(countFile)

	// Switch to timeout mode: previously ready cursor must stay ready and back off.
	setMode("timeout")
	logged := captureProbeLog(t)
	refreshCh := make(chan struct{}, 1)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	var mu sync.Mutex
	var transitions []string
	var ticks atomic.Int32
	switchedToUnauth := false
	err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		Discovery:             opts,
		RefreshInterval:       10 * time.Millisecond,
		FullRefreshEveryTicks: 4,
		Refresh:               refreshCh,
		RefreshAllowed: func() bool {
			n := ticks.Add(1)
			// After letting many ticks pass under timeout backoff, trigger an explicit
			// manual refresh with real logout (-32000) to confirm definite logout is
			// reported immediately and backoff resets on manual refresh.
			if n == 10 && !switchedToUnauth {
				switchedToUnauth = true
				setMode("unauth")
				select {
				case refreshCh <- struct{}{}:
				default:
				}
			}
			if n >= 16 {
				cancel()
				return false
			}
			return true
		},
		OnChanged: func(next DiscoveryResult) error {
			mu.Lock()
			transitions = append(transitions, next.Diagnostics[0].Status)
			got := len(transitions)
			mu.Unlock()
			if next.Diagnostics[0].Status == "authentication_required" {
				setMode("ready")
				select {
				case refreshCh <- struct{}{}:
				default:
				}
			} else if got >= 2 && next.Diagnostics[0].Status == "ready" {
				cancel()
			}
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics exited with %v, want context.Canceled", err)
	}

	// Over ~20 timeout ticks, exponential backoff keeps timeout probes low (not 20).
	totalProbes := probeCount()
	if totalProbes < 2 || totalProbes > 10 {
		t.Fatalf("total auth probes = %d, want between 2 and 10 with exponential backoff", totalProbes)
	}

	mu.Lock()
	gotTransitions := append([]string(nil), transitions...)
	mu.Unlock()
	if len(gotTransitions) != 2 || gotTransitions[0] != "authentication_required" || gotTransitions[1] != "ready" {
		t.Fatalf("transitions = %v, want [authentication_required ready] (timeouts must never flip ready to error/unauth)", gotTransitions)
	}

	logOutput := logged.String()
	for _, want := range []string{
		"runner.runtime_auth.probe_failed",
		"runtime_type=cursor",
		"reason=timeout",
		"failure_kind=timeout",
		"attempt=1",
		"duration_ms=",
		"timeout_ms=200",
		"runner.runtime_auth.probe_backoff",
		"retained_ready=true",
	} {
		if !strings.Contains(logOutput, want) {
			t.Fatalf("log missing %q:\n%s", want, logOutput)
		}
	}
}

func TestProbeRuntimeGivesProtocolAndAuthSeparateBudgets(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses POSIX shebang")
	}
	root := t.TempDir()
	cursorPath := filepath.Join(root, "cursor-agent")
	// Protocol handshake takes ~200ms (initialize) and auth probe takes ~400ms
	// (initialize + session/new). Combined >600ms exceeds a single 550ms budget
	// when shared, while succeeding when each phase gets its own 550ms budget.
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2026.12.02-5c6ebdc"
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      sleep 0.08
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      sleep 0.08
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1","models":{"currentModelId":"m1","availableModels":[{"modelId":"m1","name":"M1"}]}}}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(cursorPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	// Warm the temp shell fixture outside the 200ms probe budget so macOS first-exec scanning does not flake.
	if out, err := exec.CommandContext(t.Context(), cursorPath, "--version").CombinedOutput(); err != nil {
		t.Fatalf("warm fixture: %v (%s)", err, out)
	}
	res, err := Discover(t.Context(), DiscoveryOptions{
		Runtimes:        []string{"cursor"},
		ConfiguredPaths: map[string]string{"cursor": cursorPath},
		Environment:     map[string]string{"HOME": root, "PATH": "/usr/bin:/bin"},
		Timeout:         250 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}
	if len(res.Diagnostics) != 1 || res.Diagnostics[0].Status != "ready" {
		t.Fatalf("cursor diagnostic = %+v, want ready with independent protocol and auth budgets", res.Diagnostics)
	}
}

func TestRuntimeMonitorFlappingRetainsBackoffAcrossRecoveries(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses POSIX shebang")
	}
	root := t.TempDir()
	cursorPath := filepath.Join(root, "cursor-agent")
	seqFile := filepath.Join(root, "seq")

	// Odd calls (1, 3, 5...) time out; even calls (2, 4, 6...) recover.
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2026.12.02-5c6ebdc"
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      n=0
      if [ -f "$SEQ_FILE" ]; then read n < "$SEQ_FILE"; fi
      n=$((n + 1))
      echo "$n" > "$SEQ_FILE"
      if [ $((n % 2)) -eq 1 ]; then
        sleep 5
      else
        printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1","models":{"currentModelId":"m1","availableModels":[{"modelId":"m1","name":"M1"}]}}}\n'
        printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"available_commands_update","availableCommands":[]}}}\n'
      fi
      ;;
  esac
done
`
	if err := os.WriteFile(cursorPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.CommandContext(t.Context(), cursorPath, "--version").CombinedOutput(); err != nil {
		t.Fatalf("warm fixture: %v (%s)", err, out)
	}

	env := map[string]string{
		"HOME":     root,
		"PATH":     "/usr/bin:/bin",
		"SEQ_FILE": seqFile,
	}
	// Seed seq=1 so initial discovery runs call #2 (even -> ready).
	if err := os.WriteFile(seqFile, []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	opts := DiscoveryOptions{
		Runtimes:        []string{"cursor"},
		ConfiguredPaths: map[string]string{"cursor": cursorPath},
		Environment:     env,
		Timeout:         150 * time.Millisecond,
	}
	initial, err := Discover(t.Context(), opts)
	if err != nil || len(initial.Diagnostics) != 1 || initial.Diagnostics[0].Status != "ready" {
		t.Fatalf("initial Discover = %+v err=%v", initial, err)
	}
	// Reset seq to 0 so monitor call #1 times out, #2 recovers, #3 times out.
	if err := os.WriteFile(seqFile, []byte("0\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	logged := captureProbeLog(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	// RefreshInterval=30ms => stabilityWindow = 20 * 30ms = 600ms.
	// Call #1 timeout -> attempt=1 (backoff=60ms) -> call #2 recovers ->
	// post-recovery cooldown 60ms -> call #3 timeout must escalate to attempt=2 (backoff=120ms)!
	err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		Discovery:             opts,
		RefreshInterval:       10 * time.Millisecond,
		FullRefreshEveryTicks: 100,
		RefreshAllowed: func() bool {
			if strings.Contains(logged.String(), "runner.runtime_auth.probe_backoff") &&
				strings.Contains(logged.String(), "attempt=2") {
				cancel()
				return false
			}
			return true
		},
		OnChanged: func(next DiscoveryResult) error {
			t.Fatalf("unexpected status flip during timeout flapping: %+v", next.Diagnostics)
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics exited with %v, want context.Canceled; logs:\n%s", err, logged.String())
	}
	logOutput := logged.String()
	for _, want := range []string{
		"runner.runtime_auth.probe_backoff runtime_type=cursor reason=timeout attempt=1",
		"runner.runtime_auth.probe_recovered runtime_type=cursor",
		"runner.runtime_auth.probe_backoff runtime_type=cursor reason=timeout attempt=2",
	} {
		if !strings.Contains(logOutput, want) {
			t.Fatalf("flapping log missing %q:\n%s", want, logOutput)
		}
	}
}

func TestRuntimeMonitorCursorACPInternalErrorRetainsReadyAndEscalatesFullProbeAttempt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses POSIX shebang")
	}
	root := t.TempDir()
	cursorPath := filepath.Join(root, "cursor-agent")
	modeFile := filepath.Join(root, "mode")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "2026.12.10-bbb5732"
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      mode="ready"
      if [ -f "$MODE_FILE" ]; then read mode < "$MODE_FILE"; fi
      if [ "$mode" = "internal" ]; then
        printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"Internal error"}}\n'
      else
        printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1","models":{"currentModelId":"m1","availableModels":[{"modelId":"m1","name":"M1"}]}}}\n'
      fi
      ;;
  esac
done
`
	if err := os.WriteFile(cursorPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.CommandContext(t.Context(), cursorPath, "--version").CombinedOutput(); err != nil {
		t.Fatalf("warm fixture: %v (%s)", err, out)
	}
	env := map[string]string{
		"HOME":      root,
		"PATH":      "/usr/bin:/bin",
		"MODE_FILE": modeFile,
	}
	opts := DiscoveryOptions{
		Runtimes:        []string{"cursor"},
		ConfiguredPaths: map[string]string{"cursor": cursorPath},
		Environment:     env,
		Timeout:         500 * time.Millisecond,
	}
	initial, err := Discover(t.Context(), opts)
	if err != nil || len(initial.Diagnostics) != 1 || initial.Diagnostics[0].Status != "ready" {
		t.Fatalf("initial Discover = %+v err=%v", initial, err)
	}
	if err := os.WriteFile(modeFile, []byte("internal\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	logged := captureProbeLog(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		Discovery:             opts,
		RefreshInterval:       20 * time.Millisecond,
		FullRefreshEveryTicks: 2,
		ReadyRefreshInterval:  0,
		RefreshAllowed: func() bool {
			if strings.Contains(logged.String(), "runner.runtime_auth.probe_failed") && strings.Contains(logged.String(), "attempt=2") {
				cancel()
				return false
			}
			return true
		},
		OnChanged: func(next DiscoveryResult) error {
			if diagnostic := findRuntimeDiagnostic(next.Diagnostics, "cursor"); diagnostic != nil {
				if diagnostic.Status != "ready" {
					t.Fatalf("Cursor ACP internal error changed ready status: %+v", diagnostic)
				}
			}
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics exited with %v; logs:\n%s", err, logged.String())
	}
	logOutput := logged.String()
	for _, want := range []string{
		"error=\"Cursor CLI ACP error -32603: Internal error\"",
		"failure_kind=acp_internal",
		"attempt=1",
		"attempt=2",
	} {
		if !strings.Contains(logOutput, want) {
			t.Fatalf("log missing %q:\n%s", want, logOutput)
		}
	}
}

func TestRuntimeMonitorReadyThrottlingStaggerAndImmediateChangeTriggers(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses POSIX shebang")
	}

	writeFakeBYOR := func(t *testing.T, dir, name, version string) string {
		t.Helper()
		path := filepath.Join(dir, name)
		script := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "` + version + `"
  exit 0
fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      echo "` + name + `" >> "$PROBE_LOG"
      mode="ready"
      if [ -f "$MODE_FILE" ]; then read mode < "$MODE_FILE"; fi
      if [ "$mode" = "unauth" ]; then
        printf '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"login required"}}\n'
      else
        printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1","models":{"currentModelId":"m1","availableModels":[{"modelId":"m1","name":"M1"}]}}}\n'
      fi
      ;;
  esac
done
`
		if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.CommandContext(t.Context(), path, "--version").CombinedOutput(); err != nil {
			t.Fatalf("warm %s: %v (%s)", name, err, out)
		}
		return path
	}

	t.Run("healthy ready runtimes skip routine ticks and stagger when interval elapses", func(t *testing.T) {
		root := t.TempDir()
		cursorPath := writeFakeBYOR(t, root, "cursor-agent", "2026.12.02-5c6ebdc")
		hermesPath := writeFakeBYOR(t, root, "hermes", "0.23.6")
		probeLog := filepath.Join(root, "probes")

		opts := DiscoveryOptions{
			Runtimes: []string{"cursor", "hermes"},
			ConfiguredPaths: map[string]string{
				"cursor": cursorPath,
				"hermes": hermesPath,
			},
			Environment: map[string]string{
				"HOME":      root,
				"PATH":      "/usr/bin:/bin",
				"PROBE_LOG": probeLog,
			},
			Timeout: 5 * time.Second,
		}
		initial, err := Discover(t.Context(), opts)
		if err != nil || len(initial.Diagnostics) != 2 ||
			initial.Diagnostics[0].Status != "ready" || initial.Diagnostics[1].Status != "ready" {
			t.Fatalf("initial Discover = %+v err=%v", initial, err)
		}
		_ = os.Remove(probeLog)

		// 1) Long ReadyRefreshInterval (1h): 10 ticks spanning multiple full ticks
		// must perform zero probes while files, credentials, and env are unchanged.
		ctx1, cancel1 := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel1()
		var ticks1 atomic.Int32
		err = MonitorRuntimeDiagnostics(ctx1, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             opts,
			RefreshInterval:       10 * time.Millisecond,
			FullRefreshEveryTicks: 2,
			ReadyRefreshInterval:  time.Hour,
			RefreshAllowed: func() bool {
				if ticks1.Add(1) > 10 {
					cancel1()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				t.Fatalf("unexpected OnChanged during idle throttling: %+v", next.Diagnostics)
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("idle monitor exited with %v, want context.Canceled", err)
		}
		if data, readErr := os.ReadFile(probeLog); !errors.Is(readErr, os.ErrNotExist) {
			t.Fatalf("expected 0 probes while within ReadyRefreshInterval, got:\n%s", data)
		}

		// 2) Short ReadyRefreshInterval with mock Discover: verify multiple due
		// healthy runtimes stagger 1-per-tick instead of cold-starting together.
		ctx2, cancel2 := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel2()
		var scopesMu sync.Mutex
		var scopes [][]string
		err = MonitorRuntimeDiagnostics(ctx2, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             opts,
			RefreshInterval:       10 * time.Millisecond,
			FullRefreshEveryTicks: 2,
			ReadyRefreshInterval:  50 * time.Millisecond,
			Discover: func(_ context.Context, dOpts DiscoveryOptions) (DiscoveryResult, error) {
				scopesMu.Lock()
				scopes = append(scopes, append([]string(nil), dOpts.Runtimes...))
				count := len(scopes)
				scopesMu.Unlock()
				var found []RuntimeDiagnostic
				for _, d := range initial.Diagnostics {
					if len(dOpts.Runtimes) == 0 || strings.Contains(strings.Join(dOpts.Runtimes, ","), d.Type) {
						copied := d
						copied.CheckedAt = time.Now().UTC()
						found = append(found, copied)
					}
				}
				if count >= 2 {
					cancel2()
				}
				return DiscoveryResult{Diagnostics: found, Installations: InstallationsFromDiagnostics(found)}, nil
			},
			OnChanged: func(next DiscoveryResult) error { return nil },
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("stagger monitor exited with %v, want context.Canceled", err)
		}
		scopesMu.Lock()
		gotScopes := append([][]string(nil), scopes...)
		scopesMu.Unlock()
		if len(gotScopes) < 2 || len(gotScopes[0]) != 1 || len(gotScopes[1]) != 1 || gotScopes[0][0] == gotScopes[1][0] {
			t.Fatalf("expected staggered 1-runtime discovery scopes for cursor and hermes, got %v", gotScopes)
		}
	})

	t.Run("credential file change triggers immediate targeted re-probe", func(t *testing.T) {
		root := t.TempDir()
		cursorDir := filepath.Join(root, ".cursor")
		if err := os.MkdirAll(cursorDir, 0o700); err != nil {
			t.Fatal(err)
		}
		authFile := filepath.Join(cursorDir, "auth.json")
		if err := os.WriteFile(authFile, []byte(`{"token":"v1"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		cursorPath := writeFakeBYOR(t, root, "cursor-agent", "2026.12.02-5c6ebdc")
		hermesPath := writeFakeBYOR(t, root, "hermes", "0.23.6")
		modeFile := filepath.Join(root, "mode")
		probeLog := filepath.Join(root, "probes")

		opts := DiscoveryOptions{
			Runtimes: []string{"cursor", "hermes"},
			ConfiguredPaths: map[string]string{
				"cursor": cursorPath,
				"hermes": hermesPath,
			},
			Environment: map[string]string{
				"HOME":      root,
				"PATH":      "/usr/bin:/bin",
				"MODE_FILE": modeFile,
				"PROBE_LOG": probeLog,
			},
			Timeout: 5 * time.Second,
		}
		initial, err := Discover(t.Context(), opts)
		if err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(probeLog)

		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var published DiscoveryResult
		err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             opts,
			RefreshInterval:       15 * time.Millisecond,
			FullRefreshEveryTicks: 100,
			ReadyRefreshInterval:  time.Hour,
			RefreshAllowed: func() bool {
				if ticks.Add(1) == 2 {
					_ = os.WriteFile(modeFile, []byte("unauth\n"), 0o600)
					_ = os.WriteFile(authFile, []byte(`{"token":"revoked-logout"}`), 0o600)
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				published = next
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v, want context.Canceled", err)
		}
		cursorDiag := findRuntimeDiagnostic(published.Diagnostics, "cursor")
		if cursorDiag == nil || cursorDiag.Status != "authentication_required" {
			t.Fatalf("cursor diagnostic = %+v, want authentication_required after auth.json change", cursorDiag)
		}
		data, _ := os.ReadFile(probeLog)
		if strings.Contains(string(data), "hermes") {
			t.Fatalf("unchanged healthy hermes should not be probed on cursor credential change, log:\n%s", data)
		}
	})

	t.Run("RefreshRuntime triggers immediate targeted re-probe on live auth failure", func(t *testing.T) {
		root := t.TempDir()
		cursorPath := writeFakeBYOR(t, root, "cursor-agent", "2026.12.02-5c6ebdc")
		hermesPath := writeFakeBYOR(t, root, "hermes", "0.23.6")
		modeFile := filepath.Join(root, "mode")
		probeLog := filepath.Join(root, "probes")

		opts := DiscoveryOptions{
			Runtimes: []string{"cursor", "hermes"},
			ConfiguredPaths: map[string]string{
				"cursor": cursorPath,
				"hermes": hermesPath,
			},
			Environment: map[string]string{
				"HOME":      root,
				"PATH":      "/usr/bin:/bin",
				"MODE_FILE": modeFile,
				"PROBE_LOG": probeLog,
			},
			Timeout: 5 * time.Second,
		}
		initial, err := Discover(t.Context(), opts)
		if err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(probeLog)
		if err := os.WriteFile(modeFile, []byte("unauth\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		refreshRuntimeCh := make(chan string, 1)
		refreshRuntimeCh <- "cursor"

		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		var published DiscoveryResult
		err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             opts,
			RefreshInterval:       time.Hour,
			FullRefreshEveryTicks: 4,
			ReadyRefreshInterval:  time.Hour,
			RefreshRuntime:        refreshRuntimeCh,
			OnChanged: func(next DiscoveryResult) error {
				published = next
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v, want context.Canceled", err)
		}
		cursorDiag := findRuntimeDiagnostic(published.Diagnostics, "cursor")
		if cursorDiag == nil || cursorDiag.Status != "authentication_required" {
			t.Fatalf("cursor diagnostic = %+v, want authentication_required", cursorDiag)
		}
		data, _ := os.ReadFile(probeLog)
		if strings.Contains(string(data), "hermes") {
			t.Fatalf("unchanged healthy hermes should not be probed on targeted cursor RefreshRuntime, log:\n%s", data)
		}
	})

	t.Run("in-place executable upgrade triggers immediate rediscovery even under ready throttle", func(t *testing.T) {
		root := t.TempDir()
		cursorPath := writeFakeBYOR(t, root, "cursor-agent", "2026.12.02-5c6ebdc")
		probeLog := filepath.Join(root, "probes")

		opts := DiscoveryOptions{
			Runtimes:        []string{"cursor"},
			ConfiguredPaths: map[string]string{"cursor": cursorPath},
			Environment: map[string]string{
				"HOME":      root,
				"PATH":      "/usr/bin:/bin",
				"PROBE_LOG": probeLog,
			},
			Timeout: 5 * time.Second,
		}
		initial, err := Discover(t.Context(), opts)
		if err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var published DiscoveryResult
		err = MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             opts,
			RefreshInterval:       15 * time.Millisecond,
			FullRefreshEveryTicks: 100,
			ReadyRefreshInterval:  time.Hour,
			RefreshAllowed: func() bool {
				if ticks.Add(1) == 2 {
					staged := writeFakeBYOR(t, root, "cursor-agent-v2", "2026.12.13-newver1")
					_ = os.Rename(staged, cursorPath)
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				published = next
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v, want context.Canceled", err)
		}
		cursorDiag := findRuntimeDiagnostic(published.Diagnostics, "cursor")
		if cursorDiag == nil || cursorDiag.Version != "2026.12.13-newver1" {
			t.Fatalf("cursor diagnostic = %+v, want upgraded version 2026.12.13-newver1", cursorDiag)
		}
	})
}
