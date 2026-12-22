//go:build darwin && cgo

package uiruntime

import (
	"sync/atomic"
	"testing"
	"time"
)

func TestRoundFiveCgoStartTimeoutNeverEntersRunLoop(t *testing.T) {
	releaseLateStart := make(chan struct{})
	var runLoopEntered atomic.Bool
	m := &darwinCGEventTapMonitor{
		startTimeout: 40 * time.Millisecond,
		startTapFn: func(_ uintptr) bool {
			<-releaseLateStart
			return true
		},
		runLoopFn: func() {
			runLoopEntered.Store(true)
		},
	}

	ev, err := m.StartWithHealth(func(InputSignal) {}, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if ev.Health != MonitorHealthUnavailable || ev.Reason != "tap_start_timeout" {
		t.Fatalf("expected tap_start_timeout, got %+v", ev)
	}
	m.mu.Lock()
	running := m.running
	hasCtx := m.ctx != nil
	m.mu.Unlock()
	if running || hasCtx {
		t.Fatalf("expected stopped state after timeout: running=%v hasCtx=%v", running, hasCtx)
	}

	// Release the slow start AFTER timeout+Stop; the retired goroutine MUST
	// destroy resources and exit WITHOUT ever calling CFRunLoopRun.
	close(releaseLateStart)
	time.Sleep(60 * time.Millisecond)
	if runLoopEntered.Load() {
		t.Fatal("late tap start entered CFRunLoopRun after 2s timeout + Stop")
	}

	// Subsequent fresh generation starts cleanly without interference from the retired start.
	stopFresh := make(chan struct{})
	freshEntered := make(chan struct{})
	m.startTimeout = 500 * time.Millisecond
	m.startTapFn = func(_ uintptr) bool {
		return true
	}
	m.runLoopFn = func() {
		m.mu.Lock()
		h := m.handle
		m.mu.Unlock()
		notifyDarwinHealthForTest(h, 1)
		close(freshEntered)
		<-stopFresh
	}
	ev2, err2 := m.StartWithHealth(func(InputSignal) {}, nil)
	if err2 != nil || ev2.Health != MonitorHealthActive {
		close(stopFresh)
		t.Fatalf("expected fresh generation active, got %+v err=%v", ev2, err2)
	}
	<-freshEntered
	close(stopFresh)
	m.Stop()
}

func TestRoundThreeCgoFatalTapDisabledClearsRunningAndAllowsFreshGeneration(t *testing.T) {
	m := &darwinCGEventTapMonitor{
		running: true,
		runID:   1,
		handle:  7719123,
	}
	var gotHealth MonitorStatusEvent
	darwinTapRegistryMu.Lock()
	darwinTapRegistry[7719123] = &darwinTapRegistration{
		monitor:  m,
		runID:    1,
		onHealth: func(v MonitorStatusEvent) { gotHealth = v },
	}
	darwinTapRegistryMu.Unlock()
	t.Cleanup(func() {
		darwinTapRegistryMu.Lock()
		delete(darwinTapRegistry, 7719123)
		darwinTapRegistryMu.Unlock()
	})

	lingerDarwinHealthCallback(7719123, 3)

	if !gotHealth.Fatal || gotHealth.Health != MonitorHealthUnavailable || gotHealth.Reason != "tap_disabled" {
		t.Fatalf("expected fatal tap_disabled health event, got %+v", gotHealth)
	}
	m.mu.Lock()
	stillRunning := m.running
	m.mu.Unlock()
	if stillRunning {
		t.Fatal("fatal tap_disabled MUST clear m.running so subsequent StartWithHealth launches a fresh generation")
	}
	// Duplicate fatal delivery for the same handle must be deduplicated cleanly.
	gotHealth = MonitorStatusEvent{}
	lingerDarwinHealthCallback(7719123, 3)
	if gotHealth.Fatal {
		t.Fatal("expected duplicate fatal tap_disabled callback to be ignored after registry removal")
	}
}
