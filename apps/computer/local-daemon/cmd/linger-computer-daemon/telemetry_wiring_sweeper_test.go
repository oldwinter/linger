package main

import (
	"runtime"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
)

func TestTelemetryWiringStartsAndStopsIdleMemorySweeper(t *testing.T) {
	stateDir := t.TempDir()
	var localDaemon *daemon.Daemon
	collector, stopTelemetry := newDaemonTelemetryCollector(
		nil,
		nil,
		nil,
		func() *daemon.Daemon { return localDaemon },
		nil,
		nil,
		stateDir,
		stateDir,
		stateDir,
	)

	localDaemon = &daemon.Daemon{}

	before := runtime.NumGoroutine()
	wireDaemonTelemetryIncidentSinks(collector, localDaemon)
	stopTelemetry()

	// Verify idempotent shutdown and clean goroutine exit.
	localDaemon.StopManagedIdleMemorySweeper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if runtime.NumGoroutine() <= before+4 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if after := runtime.NumGoroutine(); after > before+4 {
		t.Fatalf("unexpected goroutine growth after stopTelemetry: before=%d after=%d", before, after)
	}
}
