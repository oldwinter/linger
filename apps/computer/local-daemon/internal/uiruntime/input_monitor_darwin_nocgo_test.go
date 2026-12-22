//go:build darwin && !cgo

package uiruntime

import (
	"os"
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
