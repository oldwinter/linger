//go:build darwin && !cgo

package uiruntime

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestDarwinNoCgoHelperExitTransitionsToUnavailable(t *testing.T) {
	macInputTapCacheMu.Lock()
	origPath, origTried := macInputTapBinPath, macInputTapTried
	macInputTapCacheMu.Unlock()
	t.Cleanup(func() {
		macInputTapCacheMu.Lock()
		macInputTapBinPath, macInputTapTried = origPath, origTried
		macInputTapCacheMu.Unlock()
	})

	helperPath := t.TempDir() + "/mock-helper"
	if err := os.WriteFile(helperPath, []byte("#!/bin/sh\necho '{\"status\":\"ready\"}'\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	macInputTapCacheMu.Lock()
	macInputTapBinPath = helperPath
	macInputTapTried = true
	macInputTapCacheMu.Unlock()

	m := &darwinNoCgoMonitor{}
	ht := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               m,
		CountdownTickInterval: -1,
		MonitorRestartBackoff: []time.Duration{20 * time.Millisecond},
	})
	defer ht.Close()

	rel := ht.AcquireOperation()
	defer rel()

	deadline := time.Now().Add(3 * time.Second)
	for {
		snap := ht.Snapshot()
		if snap.ListenerDegraded && snap.ListenerHealth == MonitorHealthUnavailable && snap.ListenerDegradedReason == "helper_exited" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected controller to detect helper exit as unavailable/degraded, got %+v", snap)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestDetectHIDIdleActivityMidInterval(t *testing.T) {
	t.Parallel()
	// Idle rose from 10ms to 50ms over a 120ms sampling interval -> activity
	// happened 70ms into the interval (activity time advanced by 80ms)!
	if !detectHIDIdleActivity(100*time.Millisecond, 10*time.Millisecond, 220*time.Millisecond, 50*time.Millisecond) {
		t.Fatal("expected mid-interval HID idle reset (10ms -> 50ms over 120ms) to detect activity")
	}
	// Truly idle: 10ms -> 130ms over 120ms (activity time unchanged).
	if detectHIDIdleActivity(100*time.Millisecond, 10*time.Millisecond, 220*time.Millisecond, 130*time.Millisecond) {
		t.Fatal("expected monotonic idle growth (10ms -> 130ms over 120ms) not to detect activity")
	}
}

func TestDarwinNoCgoCrashRetryRelaunchesFreshHelperAndStopsAtCap(t *testing.T) {
	macInputTapCacheMu.Lock()
	origPath, origTried := macInputTapBinPath, macInputTapTried
	macInputTapCacheMu.Unlock()
	t.Cleanup(func() {
		macInputTapCacheMu.Lock()
		macInputTapBinPath, macInputTapTried = origPath, origTried
		macInputTapCacheMu.Unlock()
	})

	d := t.TempDir()
	helper := d + "/tap"
	script := "#!/bin/sh\necho x >> " + d + "/starts\necho '{\"status\":\"ready\"}'\nsleep .03\necho '{\"status\":\"tap_disabled\"}'\nsleep .08\nexit 1\n"
	if err := os.WriteFile(helper, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	macInputTapCacheMu.Lock()
	macInputTapBinPath, macInputTapTried = helper, true
	macInputTapCacheMu.Unlock()

	m := &darwinNoCgoMonitor{}
	h := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               m,
		CountdownTickInterval: -1,
		MonitorRestartBackoff: []time.Duration{60 * time.Millisecond},
		MonitorStableDuration: 5 * time.Second,
	})
	defer h.Close()

	rel := h.AcquireOperation()
	defer rel()

	m.mu.Lock()
	firstDone := m.done
	m.mu.Unlock()

	// Wait for helper #1 to exit, backoff retry to spawn helper #2, and helper #2 to exit.
	deadline := time.Now().Add(4 * time.Second)
	for {
		b, _ := os.ReadFile(d + "/starts")
		snap := h.Snapshot()
		m.mu.Lock()
		cancelCleared := m.cancel == nil
		sameDone := firstDone == m.done
		m.mu.Unlock()
		if strings.Count(string(b), "x") == 2 && cancelCleared && !sameDone && snap.ListenerHealth == MonitorHealthUnavailable && snap.ListenerDegraded {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected 2 real helper launches and final unavailable state; launches=%d cancelCleared=%t sameDone=%t snap=%+v",
				strings.Count(string(b), "x"), cancelCleared, sameDone, snap)
		}
		time.Sleep(15 * time.Millisecond)
	}
}

func TestDarwinNoCgoHelperHandshakeTimeoutAndBoundedStop(t *testing.T) {
	macInputTapCacheMu.Lock()
	origPath, origTried := macInputTapBinPath, macInputTapTried
	macInputTapCacheMu.Unlock()
	t.Cleanup(func() {
		macInputTapCacheMu.Lock()
		macInputTapBinPath, macInputTapTried = origPath, origTried
		macInputTapCacheMu.Unlock()
	})

	d := t.TempDir()
	helper := d + "/hang-tap"
	if err := os.WriteFile(helper, []byte("#!/bin/sh\necho '{\"status\":\"ready\"}'\necho '{\"status\":\"tap_disabled\"}'\nexec /bin/sleep 8\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	macInputTapCacheMu.Lock()
	macInputTapBinPath, macInputTapTried = helper, true
	macInputTapCacheMu.Unlock()

	m := &darwinNoCgoMonitor{}
	healthCh := make(chan MonitorStatusEvent, 4)
	ev, err := m.StartWithHealth(func(InputSignal) {}, func(e MonitorStatusEvent) { healthCh <- e })
	if err != nil || ev.Health != MonitorHealthActive {
		t.Fatalf("expected active start before disabled event, ev=%+v err=%v", ev, err)
	}
	select {
	case deg := <-healthCh:
		if deg.Health != MonitorHealthDegraded || deg.Reason != "tap_disabled" {
			t.Fatalf("unexpected disabled event: %+v", deg)
		}
	case <-time.After(time.Second):
		t.Fatal("missing tap_disabled health event")
	}
	startStop := time.Now()
	m.Stop()
	if elapsed := time.Since(startStop); elapsed > 2*time.Second {
		t.Fatalf("Stop() exceeded bounded timeout: %v", elapsed)
	}
}

func TestRoundThreeNoCgoDuplicateStartPreservesDegradedFallbackHealth(t *testing.T) {
	macInputTapCacheMu.Lock()
	origPath, origTried := macInputTapBinPath, macInputTapTried
	macInputTapCacheMu.Unlock()
	t.Cleanup(func() {
		macInputTapCacheMu.Lock()
		macInputTapBinPath, macInputTapTried = origPath, origTried
		macInputTapCacheMu.Unlock()
	})

	dir := t.TempDir()
	if err := os.WriteFile(dir+"/tap", []byte("#!/bin/sh\nexec /bin/sleep 20\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	macInputTapCacheMu.Lock()
	macInputTapBinPath, macInputTapTried = dir+"/tap", true
	macInputTapCacheMu.Unlock()

	m := &darwinNoCgoMonitor{}
	ev, err := m.StartWithHealth(func(InputSignal) {}, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	m.mu.Lock()
	cmdNil := m.cmd == nil
	m.mu.Unlock()
	if !cmdNil {
		t.Fatal("timed-out Swift helper must be torn down (cmd==nil)")
	}
	again, _ := m.StartWithHealth(func(InputSignal) {}, nil)
	m.Stop()
	if ev.Health == MonitorHealthDegraded && again.Health != MonitorHealthDegraded {
		t.Fatalf("duplicate StartWithHealth over degraded fallback returned %q, want %q", again.Health, MonitorHealthDegraded)
	}
	if again.Health == MonitorHealthActive {
		t.Fatalf("duplicate StartWithHealth after helper ready timeout must NEVER report active, got %+v", again)
	}
	m.mu.Lock()
	emptyAfterStop := m.cancel == nil && m.cmd == nil && m.done == nil
	m.mu.Unlock()
	if !emptyAfterStop {
		t.Fatal("expected clean monitor state after Stop()")
	}
}

func TestRoundThreeNoCgoTapDisabledFatalRelaunchesAndHitsCap(t *testing.T) {
	macInputTapCacheMu.Lock()
	origPath, origTried := macInputTapBinPath, macInputTapTried
	macInputTapCacheMu.Unlock()
	t.Cleanup(func() {
		macInputTapCacheMu.Lock()
		macInputTapBinPath, macInputTapTried = origPath, origTried
		macInputTapCacheMu.Unlock()
	})

	dir := t.TempDir()
	script := "#!/bin/sh\necho start >> " + dir + "/starts\necho '{\"status\":\"ready\"}'\nsleep .03\necho '{\"status\":\"tap_disabled\",\"reenabled\":false}'\nexec /bin/sleep 3\n"
	if err := os.WriteFile(dir+"/tap", []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	macInputTapCacheMu.Lock()
	macInputTapBinPath, macInputTapTried = dir+"/tap", true
	macInputTapCacheMu.Unlock()

	m := &darwinNoCgoMonitor{}
	h := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               m,
		CountdownTickInterval: -1,
		MonitorRestartBackoff: []time.Duration{60 * time.Millisecond},
		MonitorStableDuration: 5 * time.Second,
	})
	defer h.Close()

	rel := h.AcquireOperation()
	defer rel()

	deadline := time.Now().Add(3 * time.Second)
	for {
		logs, _ := os.ReadFile(dir + "/starts")
		s := h.Snapshot()
		m.mu.Lock()
		empty := m.cancel == nil && m.cmd == nil && m.done == nil
		m.mu.Unlock()
		if strings.Count(string(logs), "start") == 2 && s.ListenerHealth == MonitorHealthUnavailable && s.ListenerDegradedReason == "tap_disabled" && empty {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected 2 starts, unavailable/tap_disabled, empty state; got starts=%d snap=%+v empty=%t",
				strings.Count(string(logs), "start"), s, empty)
		}
		time.Sleep(15 * time.Millisecond)
	}
}
