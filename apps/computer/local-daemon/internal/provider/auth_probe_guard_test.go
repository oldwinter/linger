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
	b := newRuntimeProbeBackoff()
	base := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	interval := 15 * time.Second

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
		if got := b.nextAttempt("cursor"); got != i+1 {
			t.Fatalf("attempt %d: nextAttempt=%d, want %d", i+1, got, i+1)
		}
		attempt, delay, exhausted := b.recordFailure("cursor", true, now, interval)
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
	attempt, delay, exhausted := b.recordFailure("cursor", true, now, interval)
	if attempt != maxConsecutiveAuthProbeTimeouts || delay != 0 || !exhausted {
		t.Fatalf("final attempt: got attempt=%d delay=%v exhausted=%v, want %d/0/true",
			attempt, delay, exhausted, maxConsecutiveAuthProbeTimeouts)
	}
	if !b.shouldSkip("cursor", now.Add(24*time.Hour)) {
		t.Fatal("exhausted runtime must remain skipped until env/executable change or manual refresh")
	}

	// Success clears backoff and reports prior degradation.
	if !b.recordSuccess("cursor") {
		t.Fatal("recordSuccess = false, want true after exhaustion")
	}
	if b.shouldSkip("cursor", now) || b.nextAttempt("cursor") != 1 {
		t.Fatalf("backoff not cleared after recordSuccess")
	}

	// Definite authentication_required clears timeout backoff too.
	b.recordFailure("antigravity", true, now, interval)
	b.recordAuthRequired("antigravity")
	if b.shouldSkip("antigravity", now) || b.nextAttempt("antigravity") != 1 {
		t.Fatal("recordAuthRequired did not clear timeout backoff")
	}

	// Non-timeout errors preserve normal cadence across attempts 1..4 before backing off.
	for i := 1; i < authProbeErrorBackoffThreshold; i++ {
		_, d, ex := b.recordFailure("hermes", false, now, interval)
		if d != 0 || ex || b.shouldSkip("hermes", now) {
			t.Fatalf("non-timeout attempt %d unexpectedly backed off: delay=%v exhausted=%v", i, d, ex)
		}
	}
	_, d, ex := b.recordFailure("hermes", false, now, interval)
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

func TestAuthProbeSingleFlightDeduplication(t *testing.T) {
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
	if out := <-firstDone; out.Status != "error" {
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
	if out3.Status != "error" || !cleaned.Load() {
		t.Fatalf("sole waiter returned before cleanup: out=%+v cleaned=%v", out3, cleaned.Load())
	}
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
          sleep 5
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
		"HOME":       root,
		"PATH":       "/usr/bin:/bin",
		"MODE_FILE":  modeFile,
		"COUNT_FILE": countFile,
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
		RefreshInterval:       25 * time.Millisecond,
		FullRefreshEveryTicks: 4,
		Refresh:               refreshCh,
		RefreshAllowed: func() bool {
			n := ticks.Add(1)
			// After letting many ticks pass under timeout backoff, trigger an explicit
			// manual refresh with real logout (-32000) to confirm definite logout is
			// reported immediately and backoff resets on manual refresh.
			if n == 20 && !switchedToUnauth {
				switchedToUnauth = true
				setMode("unauth")
				select {
				case refreshCh <- struct{}{}:
				default:
				}
			}
			if n >= 30 {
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
      sleep 0.20
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      sleep 0.20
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
		Timeout:         550 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}
	if len(res.Diagnostics) != 1 || res.Diagnostics[0].Status != "ready" {
		t.Fatalf("cursor diagnostic = %+v, want ready with independent protocol and auth budgets", res.Diagnostics)
	}
}
