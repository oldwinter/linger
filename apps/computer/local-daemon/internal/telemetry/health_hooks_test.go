package telemetry

import (
	"context"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestMatrixC_KeepAliveReflectsRealIdleTTLAndIncidentObserver(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	clockNow := func() time.Time { return now }

	var liveTTL time.Duration // starts at 0 (disabled)
	tracker := NewTracker(clockNow)
	collector := NewCollector(Options{
		Tracker: tracker,
		Now:     clockNow,
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{{
					ID:    "qwen3-8b",
					Name:  "Qwen3 8B",
					State: "loaded",
				}},
			}
		},
	})
	defer func() { _ = collector.Close() }()

	collector.SetIdleUnloadTTLProvider(func() time.Duration { return liveTTL })
	tracker.RecordModelResponse("req-1", "Pi Agent", "qwen3-8b", "Qwen3 8B", now.Add(-2*time.Second), now.Add(-time.Second), now, 200, 50, 80, 5, 32768)

	// 1. When Library TTL == 0 (disabled): KeepAliveRemainingSec MUST be nil (no hardcoded 300s bug!).
	if rem := tracker.KeepAliveRemainingSec("qwen3-8b"); rem != nil {
		t.Fatalf("expected nil KeepAliveRemainingSec when TTL=0, got %d", *rem)
	}
	snap0, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("sample(TTL=0): %v", err)
	}
	if len(snap0.Inference.LoadedModels) != 1 || snap0.Inference.LoadedModels[0].KeepAliveRemainingSec != nil {
		t.Fatalf("expected nil KeepAliveRemainingSec in Collector snapshot when TTL=0, got %+v", snap0.Inference.LoadedModels)
	}

	// 2. Hot-update TTL to 10m (600s) and advance 90s -> remaining MUST be 510s (not 210s from 300s!).
	liveTTL = 10 * time.Minute
	now = now.Add(90 * time.Second)
	rem := tracker.KeepAliveRemainingSec("qwen3-8b")
	if rem == nil || *rem != 510 {
		t.Fatalf("expected KeepAliveRemainingSec=510 for 10m TTL after 90s, got %v", rem)
	}
	sum := tracker.Summary()
	if sum.KeepAliveRemainingSec["qwen3-8b"] != 510 {
		t.Fatalf("expected TrackerSummary KeepAliveRemainingSec=510, got %+v", sum.KeepAliveRemainingSec)
	}
	snap10, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("sample(TTL=10m): %v", err)
	}
	if snap10.Inference.LoadedModels[0].KeepAliveRemainingSec == nil || *snap10.Inference.LoadedModels[0].KeepAliveRemainingSec != 510 {
		t.Fatalf("expected Collector KeepAliveRemainingSec=510, got %v", snap10.Inference.LoadedModels[0].KeepAliveRemainingSec)
	}

	// 3. IncidentObserver receives structured events recorded via Collector.RecordEvent.
	var mu sync.Mutex
	var observed []IncidentEventInput
	collector.SetIncidentObserver(func(ev IncidentEventInput) {
		mu.Lock()
		observed = append(observed, ev)
		mu.Unlock()
	})
	collector.RecordEvent(IncidentEventInput{
		Kind:     EventKindOOMStepdown,
		Severity: EventSeverityError,
		ModelID:  "qwen3-8b",
		Summary:  "OOM stepdown triggered",
	})
	mu.Lock()
	defer mu.Unlock()
	if len(observed) != 1 || observed[0].Kind != EventKindOOMStepdown || observed[0].ModelID != "qwen3-8b" {
		t.Fatalf("expected incident observer to receive oom_stepdown, got %+v", observed)
	}
}
