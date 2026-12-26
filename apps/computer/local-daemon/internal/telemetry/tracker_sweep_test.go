package telemetry

import (
	"testing"
	"time"
)

func TestTrackerSweepIdleRemovesStaleAndPreservesInFlight(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	tracker := NewTracker(func() time.Time { return now })

	// Record stale model activity (>24h old once clock advances).
	tracker.BeginRequest("req-stale", "client", "model-stale", "Model Stale", 1)
	tracker.RecordModelResponse("req-stale", "client", "model-stale", "Model Stale", now, now, now, 10, 0, 5, 1, 4096)

	// Record in-flight model whose startedAt is >24h old but still active.
	tracker.BeginRequest("req-inflight", "client", "model-inflight", "Model InFlight", 1)

	// Advance 23h and record a fresh model.
	now = now.Add(23 * time.Hour)
	tracker.BeginRequest("req-fresh", "client", "model-fresh", "Model Fresh", 1)
	tracker.RecordModelResponse("req-fresh", "client", "model-fresh", "Model Fresh", now, now, now, 10, 0, 5, 1, 4096)

	// Advance 2h (total 25h for stale & inflight, 2h for fresh).
	now = now.Add(2 * time.Hour)
	evicted := tracker.SweepIdle(24 * time.Hour)
	if evicted != 1 {
		t.Fatalf("expected 1 stale model evicted, got %d", evicted)
	}
	summary := tracker.Summary()
	if _, exists := summary.LastModelActivity["model-stale"]; exists {
		t.Fatalf("expected model-stale removed from LastModelActivity")
	}
	if _, exists := summary.LastModelActivity["model-fresh"]; !exists {
		t.Fatalf("expected model-fresh retained in LastModelActivity")
	}
	if _, exists := summary.LastModelActivity["model-inflight"]; !exists {
		t.Fatalf("expected in-flight model retained in LastModelActivity")
	}

	// Finish in-flight request, then sweep -> now evicted.
	tracker.FinishRequest("req-inflight")
	if evicted := tracker.SweepIdle(0); evicted != 1 {
		t.Fatalf("expected finished stale model evicted with default 24h TTL, got %d", evicted)
	}

	// Nil receiver safety.
	var nilTracker *Tracker
	if got := nilTracker.SweepIdle(time.Hour); got != 0 {
		t.Fatalf("expected nil Tracker SweepIdle to return 0, got %d", got)
	}
}
