package telemetry

import (
	"context"
	"path/filepath"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestHistoryRingWraparoundAndIsolation(t *testing.T) {
	t.Parallel()
	ring := NewHistoryRing(4)
	for i := range 7 {
		v := float64(i * 10)
		ring.Push(wire.SystemTelemetryHistorySample{
			TimestampMs:   uint64(1000 + i*2000),
			DecodeTokS:    v,
			PrefillTokS:   v * 2,
			TtftMs:        &v,
			MemoryUsedPct: float64(40 + i),
			ActiveSlots:   uint64(i % 3),
		})
	}
	if ring.Len() != 4 {
		t.Fatalf("Len = %d, want 4", ring.Len())
	}
	snap := ring.Snapshot()
	if len(snap) != 4 {
		t.Fatalf("Snapshot len = %d, want 4", len(snap))
	}
	if snap[0].TimestampMs != 7000 || snap[3].TimestampMs != 13000 {
		t.Fatalf("unexpected timestamps after wrap: first=%d last=%d", snap[0].TimestampMs, snap[3].TimestampMs)
	}
	// Mutating returned slice pointers must not corrupt internal buffer.
	*snap[0].TtftMs = 9999
	snap2 := ring.Snapshot()
	if *snap2[0].TtftMs != 30 {
		t.Fatalf("expected isolated copy, got %v", *snap2[0].TtftMs)
	}
}

func TestEventRingCapValidationAndConcurrency(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	ring := NewEventRing(64, func() time.Time { return now })

	if _, ok := ring.Record(IncidentEventInput{Kind: "unsupported_kind", Summary: "ignored"}); ok {
		t.Fatal("expected unsupported event kind to be ignored")
	}

	var wg sync.WaitGroup
	for g := range 4 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := range 25 {
				ring.Record(IncidentEventInput{
					Kind:      EventKindSoftYield,
					Severity:  EventSeverityInfo,
					ModelID:   "qwen3-8b",
					Subsystem: "multimodal",
					Summary:   "SoftYield unloaded model",
					Detail:    map[string]any{"worker": worker, "seq": i},
				})
			}
		}(g)
	}
	wg.Wait()

	if ring.Len() != 64 {
		t.Fatalf("Len = %d, want 64", ring.Len())
	}
	events := ring.Snapshot()
	if len(events) != 64 {
		t.Fatalf("Snapshot len = %d, want 64", len(events))
	}
	seenIDs := make(map[string]struct{}, len(events))
	for _, ev := range events {
		if _, dup := seenIDs[ev.ID]; dup {
			t.Fatalf("duplicate event id %q", ev.ID)
		}
		seenIDs[ev.ID] = struct{}{}
		if ev.Kind != EventKindSoftYield || ev.Severity != EventSeverityInfo {
			t.Fatalf("unexpected event metadata: %+v", ev)
		}
	}
}

func TestPerfRollupStorePersistenceAndPercentiles(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "telemetry", "perf-rollup.sqlite")
	baseNow := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)

	store, err := OpenPerfRollupStore(dbPath, func() time.Time { return baseNow })
	if err != nil {
		t.Fatalf("OpenPerfRollupStore: %v", err)
	}

	decodeSamples := []float64{30, 40, 50, 60, 100}
	ttftSamples := []float64{100, 150, 200, 250, 500}
	prefillVal := 420.0
	for i := range decodeSamples {
		d := decodeSamples[i]
		ttft := ttftSamples[i]
		if err := store.RecordRequest(CompletedRequestMetric{
			ModelID:          "qwen3-8b-mlx",
			Engine:           "omlx",
			Timestamp:        baseNow.Add(-time.Duration(i) * time.Minute),
			PromptTokens:     500,
			CompletionTokens: 120,
			CachedTokens:     200,
			DecodeTokS:       &d,
			PrefillTokS:      &prefillVal,
			TTFTMs:           &ttft,
		}); err != nil {
			t.Fatalf("RecordRequest(%d): %v", i, err)
		}
	}

	// Record an older day within 30d but outside 7d.
	oldDecode := 25.0
	if err := store.RecordRequest(CompletedRequestMetric{
		ModelID:          "llama-3-8b-q4",
		Engine:           "llama.cpp",
		Timestamp:        baseNow.AddDate(0, 0, -12),
		PromptTokens:     300,
		CompletionTokens: 80,
		CachedTokens:     0,
		DecodeTokS:       &oldDecode,
	}); err != nil {
		t.Fatalf("RecordRequest(old): %v", err)
	}

	if err := store.RecordError("qwen3-8b-mlx", "omlx", baseNow); err != nil {
		t.Fatalf("RecordError: %v", err)
	}
	if err := store.RecordEviction("qwen3-8b-mlx", "omlx", baseNow); err != nil {
		t.Fatalf("RecordEviction: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// Reopen from disk to verify persistence across Daemon restart.
	reopened, err := OpenPerfRollupStore(dbPath, func() time.Time { return baseNow })
	if err != nil {
		t.Fatalf("reopen OpenPerfRollupStore: %v", err)
	}
	defer reopened.Close()

	sum7, err := reopened.Summary(7)
	if err != nil {
		t.Fatalf("Summary(7): %v", err)
	}
	if sum7.Window != "7d" || sum7.WindowDays != 7 || len(sum7.Models) != 1 {
		t.Fatalf("unexpected 7d summary: %+v", sum7)
	}
	m := sum7.Models[0]
	if m.ModelID != "qwen3-8b-mlx" || m.RequestCount != 5 || m.PromptTokens != 2500 || m.CompletionTokens != 600 || m.CachedTokens != 1000 {
		t.Fatalf("unexpected aggregate counts: %+v", m)
	}
	if m.ErrorCount != 1 || m.EvictionCount != 1 {
		t.Fatalf("expected error=1 eviction=1, got %+v", m)
	}
	if m.DecodeTokSP50 == nil || *m.DecodeTokSP50 != 50 {
		t.Fatalf("DecodeTokSP50 = %v, want 50", m.DecodeTokSP50)
	}
	if m.DecodeTokSP95 == nil || *m.DecodeTokSP95 < 90 {
		t.Fatalf("DecodeTokSP95 = %v, want >= 90", m.DecodeTokSP95)
	}
	if m.TTFTMsP50 == nil || *m.TTFTMsP50 != 200 {
		t.Fatalf("TTFTMsP50 = %v, want 200", m.TTFTMsP50)
	}

	sum30, err := reopened.Summary(30)
	if err != nil {
		t.Fatalf("Summary(30): %v", err)
	}
	if sum30.Window != "30d" || len(sum30.Models) != 2 {
		t.Fatalf("unexpected 30d summary: %+v", sum30)
	}
}

func TestCollectorHistoryEventsAndTrackerRollupIntegration(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)

	oomRetries := uint64(0)
	forced := false
	voiceFallback := ""

	collector := NewCollector(Options{
		Now:                func() time.Time { return now },
		SampleCacheTTL:     time.Millisecond,
		HistoryMinInterval: time.Second,
		PerfRollupPath:     filepath.Join(dir, "perf.sqlite"),
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			r := oomRetries
			f := forced
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{
						ID:          "qwen3-8b",
						Name:        "Qwen3 8B",
						Engine:      "omlx",
						State:       "loaded",
						MemoryBytes: 6 << 30,
						OomRetries:  &r,
						Forced:      &f,
					},
				},
			}
		},
		SnapshotVoiceFallbacks: func() []VoiceFallbackState {
			if voiceFallback == "" {
				return nil
			}
			return []VoiceFallbackState{{
				Subsystem:       "speech",
				ModelID:         "whisper-large-v3-turbo",
				RequestedDevice: "gpu",
				EffectiveDevice: "cpu",
				FallbackReason:  voiceFallback,
			}}
		},
	})
	defer collector.Close()

	// Sample 1: baseline
	snap1, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("Sample 1: %v", err)
	}
	if len(snap1.History) != 1 {
		t.Fatalf("expected 1 history sample, got %d", len(snap1.History))
	}
	if len(snap1.Events) != 0 {
		t.Fatalf("expected 0 baseline events, got %d", len(snap1.Events))
	}

	// Trigger OOM step-down, forced overcommit, and speech CUDA->CPU fallback.
	now = now.Add(2 * time.Second)
	oomRetries = 2
	forced = true
	voiceFallback = "gpu_init_failed"

	snap2, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("Sample 2: %v", err)
	}
	if len(snap2.History) != 2 {
		t.Fatalf("expected 2 history samples, got %d", len(snap2.History))
	}
	if len(snap2.Events) != 3 {
		t.Fatalf("expected 3 transition events (oom_stepdown, forced_overcommit, device_fallback), got %d: %+v", len(snap2.Events), snap2.Events)
	}

	// Steady-state sample should NOT duplicate the same transitions.
	now = now.Add(2 * time.Second)
	snap3, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("Sample 3: %v", err)
	}
	if len(snap3.History) != 3 {
		t.Fatalf("expected 3 history samples, got %d", len(snap3.History))
	}
	if len(snap3.Events) != 3 {
		t.Fatalf("expected no duplicate events on steady state, got %d", len(snap3.Events))
	}

	// Record a completed inference request via Tracker and confirm SQLite rollup updated.
	collector.Tracker().RecordModelResponse(
		"req-1",
		"Pi Agent",
		"qwen3-8b",
		"Qwen3 8B",
		now.Add(-2*time.Second),
		now.Add(-1500*time.Millisecond),
		now,
		400,
		100,
		90,
		20,
		32768,
	)
	rollup, err := collector.PerfRollupSummary(7)
	if err != nil {
		t.Fatalf("PerfRollupSummary: %v", err)
	}
	if len(rollup.Models) != 1 || rollup.Models[0].RequestCount != 1 || rollup.Models[0].Engine != "omlx" || rollup.Models[0].EvictionCount != 1 {
		t.Fatalf("unexpected rollup after tracker completion + OOM stepdown: %+v", rollup.Models)
	}
}
