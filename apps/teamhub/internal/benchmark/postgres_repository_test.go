package benchmark

import (
	"context"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakePostgresBenchmarkStore struct {
	rows []store.LocalBenchmarkSubmission
}

func (f *fakePostgresBenchmarkStore) InsertLocalBenchmarkSubmission(_ context.Context, arg store.InsertLocalBenchmarkSubmissionParams) error {
	f.rows = append(f.rows, store.LocalBenchmarkSubmission{
		ID:                          arg.ID,
		SubmittedAt:                 arg.SubmittedAt,
		MeasuredAt:                  arg.MeasuredAt,
		HardwareFingerprint:         arg.HardwareFingerprint,
		HardwareClass:               arg.HardwareClass,
		Architecture:                arg.Architecture,
		Platform:                    arg.Platform,
		Arch:                        arg.Arch,
		GpuModel:                    arg.GpuModel,
		NormalizedGpu:               arg.NormalizedGpu,
		MemoryTotalGb:               arg.MemoryTotalGb,
		VramTotalGb:                 arg.VramTotalGb,
		ModelID:                     arg.ModelID,
		Quant:                       arg.Quant,
		Engine:                      arg.Engine,
		ContextWindow:               arg.ContextWindow,
		Slots:                       arg.Slots,
		KvQuant:                     arg.KvQuant,
		PrefillTokS:                 arg.PrefillTokS,
		DecodeTokS:                  arg.DecodeTokS,
		TtftMs:                      arg.TtftMs,
		BandwidthEfficiencyPct:      arg.BandwidthEfficiencyPct,
		TokSPerWatt:                 arg.TokSPerWatt,
		AveragePowerW:               arg.AveragePowerW,
		StabilityScore:              arg.StabilityScore,
		ThroughputRetentionPct:      arg.ThroughputRetentionPct,
		ThermalThrottled:            arg.ThermalThrottled,
		JsonSchemaCompliancePct:     arg.JsonSchemaCompliancePct,
		ToolCallFidelityPct:         arg.ToolCallFidelityPct,
		LongContextDegradationRatio: arg.LongContextDegradationRatio,
		AgentCompositeScore:         arg.AgentCompositeScore,
		BottleneckKind:              arg.BottleneckKind,
		IntegrityDigest:             arg.IntegrityDigest,
		Badges:                      arg.Badges,
	})
	return nil
}

func (f *fakePostgresBenchmarkStore) ListLocalBenchmarkSubmissions(_ context.Context) ([]store.LocalBenchmarkSubmission, error) {
	out := make([]store.LocalBenchmarkSubmission, len(f.rows))
	copy(out, f.rows)
	return out, nil
}

func TestPostgresRepositoryRoundTrip(t *testing.T) {
	t.Parallel()
	fake := &fakePostgresBenchmarkStore{}
	repo := NewPostgresRepository(fake)
	bw := 84.5
	tpw := 1.95
	power := 48.0
	now := time.Date(2026, 12, 3, 2, 30, 0, 0, time.UTC)

	input := SubmissionRecord{
		ID:                          "bench_pg_01",
		SubmittedAt:                 now,
		MeasuredAt:                  now.Format(time.RFC3339),
		HardwareFingerprint:         "fp-apple-m4max-64",
		HardwareClass:               HardwareClassAppleSiliconUMA,
		Architecture:                "arm64",
		Platform:                    "darwin",
		Arch:                        "arm64",
		GPUModel:                    "Apple M4 Max",
		NormalizedGPU:               "apple m4 max",
		MemoryTotalGB:               64,
		VRAMTotalGB:                 64,
		ModelID:                     "qwen3-14b-instruct",
		Quant:                       "Q6_K",
		Engine:                      "mlx",
		ContextWindow:               65536,
		Slots:                       4,
		KVQuant:                     "f16",
		PrefillTokS:                 620.5,
		DecodeTokS:                  92.8,
		TTFTMs:                      145.0,
		BandwidthEfficiencyPct:      &bw,
		ToksPerWatt:                 &tpw,
		AveragePowerW:               &power,
		StabilityScore:              98.5,
		ThroughputRetentionPct:      99.1,
		ThermalThrottled:            false,
		JSONSchemaCompliancePct:     98.0,
		ToolCallFidelityPct:         97.5,
		LongContextDegradationRatio: 0.96,
		AgentCompositeScore:         97.8,
		BottleneckKind:              "memory_bandwidth",
		IntegrityDigest:             "sha256:abc123",
		Badges:                      []Badge{BadgeBandwidthMaximizer, BadgeEfficiencyKing, BadgeThermalIronman},
	}

	if err := repo.Save(context.Background(), input); err != nil {
		t.Fatalf("Save: %v", err)
	}
	listed, err := repo.List(context.Background())
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(listed) != 1 {
		t.Fatalf("got %d rows, want 1", len(listed))
	}
	got := listed[0]
	if got.ID != input.ID || got.DecodeTokS != input.DecodeTokS || got.HardwareClass != input.HardwareClass {
		t.Fatalf("round-trip mismatch: got %+v, want %+v", got, input)
	}
	if got.BandwidthEfficiencyPct == nil || *got.BandwidthEfficiencyPct != bw {
		t.Fatalf("expected bandwidth_efficiency_pct=%v, got %v", bw, got.BandwidthEfficiencyPct)
	}
	if len(got.Badges) != 3 || got.Badges[0] != BadgeBandwidthMaximizer {
		t.Fatalf("unexpected badges: %v", got.Badges)
	}
}
