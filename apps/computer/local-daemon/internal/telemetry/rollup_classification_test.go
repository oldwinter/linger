package telemetry

import (
	"fmt"
	"math"
	"path/filepath"
	"sync"
	"testing"
	"time"

	sdb "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestRollupEngineClassificationLocalVsCloudAndProxy(t *testing.T) {
	t.Parallel()
	snap := &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:      "localmodels-lib-spark-x2-6-4b",
				PiModel: "localmodels-lib-spark-x2-6-4b/Spark-X2-6.4B-Q4_K_M",
				Name:    "Spark X2 6.4B",
				Engine:  "llama.cpp",
			},
			{
				ID:      "qwen3-8b-mlx",
				PiModel: "localmodels-lib-qwen3/Qwen3-8B-MLX",
				Name:    "Qwen3 8B MLX",
				Engine:  "omlx_managed",
			},
			{
				ID:     "gemma-3-12b-mlx",
				Name:   "Gemma 3 12B",
				Engine: "mlx-lm",
			},
		},
	}

	cases := []struct {
		name     string
		modelID  string
		explicit string
		client   string
		snap     *wire.LocalModelsSnapshot
		want     string
	}{
		{
			name:    "local model matched by ID",
			modelID: "localmodels-lib-spark-x2-6-4b",
			client:  "Pi Agent",
			snap:    snap,
			want:    "llama.cpp",
		},
		{
			name:    "local model matched via legacy localmodels-library prefix and case diff",
			modelID: "localmodels-library/localmodels-lib-spark-x2-6-4b/spark-x2-6.4b-q4_k_m",
			client:  "Pi Agent",
			snap:    snap,
			want:    "llama.cpp",
		},
		{
			name:    "local model canonicalizes omlx_managed",
			modelID: "qwen3-8b-mlx",
			client:  "Pi Agent",
			snap:    snap,
			want:    "omlx",
		},
		{
			name:    "local model canonicalizes mlx-lm",
			modelID: "gemma-3-12b-mlx",
			snap:    snap,
			want:    "mlx",
		},
		{
			name:     "explicit llama_cpp alias canonicalizes",
			modelID:  "nanbeige4.3-3b-q6k:Q6_K",
			explicit: "llama_cpp",
			want:     "llama.cpp",
		},
		{
			name:     "explicit ollama preserved",
			modelID:  "qwen2.5:7b",
			explicit: "ollama",
			want:     "ollama",
		},
		{
			name:     "explicit lm_studio canonicalizes",
			modelID:  "qwen2.5-7b-instruct",
			explicit: "lm_studio",
			want:     "lmstudio",
		},
		{
			name:    "localmodels-lib fallback stays local only when snapshot unavailable",
			modelID: "localmodels-lib/qwen3-8b",
			client:  "Pi Agent",
			snap:    nil,
			want:    "local",
		},
		{
			name:    "codex prefixed cloud model never labeled local",
			modelID: "codex/gpt-6.3-astra",
			client:  "Codex",
			snap:    snap,
			want:    "codex",
		},
		{
			name:     "codex prefixed legacy local row reclassified",
			modelID:  "codex/gpt-6.3-astra",
			explicit: "local",
			snap:     snap,
			want:     "codex",
		},
		{
			name:    "codex unprefixed model classified from client",
			modelID: "gpt-5.4",
			client:  "Codex",
			snap:    snap,
			want:    "codex",
		},
		{
			name:    "antigravity gemini-4-neon classified from client",
			modelID: "gemini-4-neon",
			client:  "Antigravity",
			snap:    snap,
			want:    "antigravity",
		},
		{
			name:     "antigravity gemini-4-neon explicit engine preserved",
			modelID:  "gemini-4-neon",
			explicit: "antigravity",
			snap:     snap,
			want:     "antigravity",
		},
		{
			name:     "gemini-helium without client never defaults to local",
			modelID:  "gemini-helium",
			explicit: "local",
			snap:     snap,
			want:     "proxy",
		},
		{
			name:    "claude model classified from client",
			modelID: "claude-sonnet-4-6",
			client:  "Claude Code",
			snap:    snap,
			want:    "claude",
		},
		{
			name:    "magpie auto model never labeled local",
			modelID: "auto/deepseek-v4.1-flash[1m]",
			client:  "Pi Agent",
			snap:    snap,
			want:    "proxy",
		},
		{
			name:    "magpie routing group never labeled local",
			modelID: "group/auto-deepseek-v4-1-flash",
			client:  "Pi Agent",
			snap:    snap,
			want:    "proxy",
		},
		{
			name:    "external gateway magpie model classified as proxy",
			modelID: "extgw-magpie/deepseek-v4",
			client:  "Pi Agent",
			snap:    snap,
			want:    "proxy",
		},
		{
			name:    "byok external model classified as byok",
			modelID: "localmodels-byok/deepseek-v4",
			client:  "Pi Agent",
			snap:    snap,
			want:    "byok",
		},
		{
			name:     "byok backed by probed polystrata preserves polystrata",
			modelID:  "localmodels-byok/demo",
			explicit: "polystrata",
			client:   "Pi Agent",
			snap:     snap,
			want:     "polystrata",
		},
		{
			name:     "custom BYOR engine preserved",
			modelID:  "deepseek-r2",
			explicit: "opencode",
			client:   "Local Agent",
			snap:     snap,
			want:     "opencode",
		},
		{
			name:    "unknown model with empty engine and client falls back to proxy",
			modelID: "unknown-remote-70b",
			snap:    snap,
			want:    "proxy",
		},
		{
			name:     "generic cloud token never overrides codex model namespace",
			modelID:  "codex/gpt-6.3-astra",
			explicit: "cloud",
			snap:     nil,
			want:     "codex",
		},
		{
			name:     "generic cloud token never overrides localmodels-lib prefix without snapshot",
			modelID:  "localmodels-lib/foo",
			explicit: "cloud",
			snap:     nil,
			want:     "local",
		},
		{
			name:     "generic cloud token never overrides localmodels-library prefix without snapshot",
			modelID:  "localmodels-library/foo",
			explicit: "cloud",
			snap:     nil,
			want:     "local",
		},
		{
			name:     "generic cloud token never overrides local catalog engine",
			modelID:  "localmodels-lib-spark-x2-6-4b",
			explicit: "cloud",
			snap:     snap,
			want:     "llama.cpp",
		},
		{
			name:     "generic api token falls back to proxy for unknown model",
			modelID:  "unknown-remote-70b",
			explicit: "api",
			snap:     nil,
			want:     "proxy",
		},
		{
			name:     "generic gateway token falls back to proxy for unknown model",
			modelID:  "unknown-remote-70b",
			explicit: "gateway",
			snap:     nil,
			want:     "proxy",
		},
		{
			name:     "generic remote token falls back to proxy for unknown model",
			modelID:  "unknown-remote-70b",
			explicit: "remote",
			snap:     nil,
			want:     "proxy",
		},
		{
			name:     "generic proxy token does not block client provider attribution",
			modelID:  "gemini-4-neon",
			explicit: "proxy",
			client:   "Antigravity",
			snap:     nil,
			want:     "antigravity",
		},
		{
			name:     "malformed engine string never leaks into rollup engine",
			modelID:  "unknown-remote-70b",
			explicit: "weird!!/bad",
			snap:     nil,
			want:     "proxy",
		},
		{
			name:     "malformed engine string does not override codex prefix",
			modelID:  "codex/gpt-6.3-astra",
			explicit: "weird!!/bad",
			snap:     nil,
			want:     "codex",
		},
		{
			name:     "malformed engine string does not override localmodels-lib prefix",
			modelID:  "localmodels-lib/foo",
			explicit: "weird!!/bad",
			snap:     nil,
			want:     "local",
		},
		{
			name:     "valid explicit concrete local engine omlx preserved",
			modelID:  "localmodels-lib/foo",
			explicit: "omlx",
			snap:     nil,
			want:     "omlx",
		},
		{
			name:     "valid explicit concrete local engine llama.cpp preserved",
			modelID:  "localmodels-lib/foo",
			explicit: "llama.cpp",
			snap:     nil,
			want:     "llama.cpp",
		},
		{
			name:     "valid explicit concrete provider codex preserved",
			modelID:  "gpt-6.3-astra",
			explicit: "codex",
			snap:     nil,
			want:     "codex",
		},
		{
			name:     "reserved codex namespace overrides conflicting llama.cpp token",
			modelID:  "codex/gpt-6.3-astra",
			explicit: "llama.cpp",
			snap:     nil,
			want:     "codex",
		},
		{
			name:     "reserved codex namespace overrides uppercase/whitespace LLAMA.CPP token",
			modelID:  "codex/gpt-6.3-astra",
			explicit: " LLAMA.CPP ",
			snap:     nil,
			want:     "codex",
		},
		{
			name:     "reserved openai namespace overrides conflicting omlx token",
			modelID:  "openai/gpt-4o",
			explicit: "omlx",
			snap:     nil,
			want:     "openai",
		},
		{
			name:     "reserved openai namespace overrides uppercase/whitespace OMLX token",
			modelID:  "openai/gpt-4o",
			explicit: " OMLX ",
			snap:     nil,
			want:     "openai",
		},
		{
			name:     "reserved anthropic namespace overrides conflicting mlx token",
			modelID:  "anthropic/claude-4-sonnet",
			explicit: "mlx",
			snap:     nil,
			want:     "anthropic",
		},
		{
			name:     "reserved deepseek-official namespace overrides conflicting llama.cpp token",
			modelID:  "deepseek-official/deepseek-r1",
			explicit: "llama.cpp",
			snap:     nil,
			want:     "deepseek",
		},
		{
			name:     "reserved auto proxy namespace overrides conflicting omlx token",
			modelID:  "auto/deepseek-v4.1-flash[1m]",
			explicit: "omlx",
			snap:     nil,
			want:     "proxy",
		},
		{
			name:     "reserved gemini family overrides conflicting llama.cpp and uses Antigravity client",
			modelID:  "gemini-4-neon",
			explicit: "llama.cpp",
			client:   "Antigravity",
			snap:     nil,
			want:     "antigravity",
		},
		{
			name:     "reserved claude family overrides conflicting omlx token",
			modelID:  "claude-sonnet-4-6",
			explicit: "omlx",
			snap:     nil,
			want:     "claude",
		},
		{
			name:     "snapshot-registered local model preserves concrete local engine",
			modelID:  "qwen3-8b-mlx",
			explicit: "omlx",
			snap:     snap,
			want:     "omlx",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := resolveModelEngineWithSnapshot(tc.snap, tc.modelID, tc.explicit, tc.client)
			if got != tc.want {
				t.Fatalf("resolveModelEngineWithSnapshot(%q, %q, %q) = %q, want %q",
					tc.modelID, tc.explicit, tc.client, got, tc.want)
			}
		})
	}
}

func TestRollupErrorAndEvictionEngineClassification(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 18, 0, 0, 0, time.UTC)
	collector := NewCollector(Options{
		Now:            func() time.Time { return now },
		PerfRollupPath: filepath.Join(t.TempDir(), "perf-rollup.sqlite"),
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{
						ID:      "localmodels-lib-spark",
						PiModel: "localmodels-lib-spark/Spark",
						Engine:  "llama.cpp",
					},
				},
			}
		},
	})
	defer collector.Close()

	collector.RecordModelError("codex/gpt-6.3-astra", "")
	collector.RecordModelError("auto/deepseek-v4.1-flash[1m]", "")
	collector.RecordModelError("localmodels-library/localmodels-lib-spark/Spark", "")
	collector.RecordModelEviction("localmodels-library/localmodels-lib-spark/Spark", "")

	summary, err := collector.PerfRollupSummary(7)
	if err != nil {
		t.Fatalf("PerfRollupSummary: %v", err)
	}
	byModel := make(map[string]ModelPerfRollup, len(summary.Models))
	for _, m := range summary.Models {
		byModel[m.ModelID] = m
	}
	if got := byModel["codex/gpt-6.3-astra"]; got.Engine != "codex" || got.ErrorCount != 1 {
		t.Fatalf("codex error row = %+v, want engine=codex error_count=1", got)
	}
	if got := byModel["auto/deepseek-v4.1-flash[1m]"]; got.Engine != "proxy" || got.ErrorCount != 1 {
		t.Fatalf("auto proxy error row = %+v, want engine=proxy error_count=1", got)
	}
	if got := byModel["localmodels-library/localmodels-lib-spark/Spark"]; got.Engine != "llama.cpp" || got.ErrorCount != 1 || got.EvictionCount != 1 {
		t.Fatalf("local model row = %+v, want engine=llama.cpp error=1 eviction=1", got)
	}
}

func TestTrackerAndRollupMetricDistortionGuards(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 19, 0, 0, 0, time.UTC)
	collector := NewCollector(Options{
		Now:            func() time.Time { return now },
		PerfRollupPath: filepath.Join(t.TempDir(), "perf-rollup.sqlite"),
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "spark-local", Engine: "llama.cpp"},
				},
			}
		},
	})
	defer collector.Close()

	// 1. 100% cache hit (cachedTokens == promptTokens): freshPrompt must be 0 -> PrefillTokS nil,
	// while valid DecodeTokS (100 tok/s) is preserved.
	collector.Tracker().RecordModelResponse(
		"req-full-cache",
		"Pi Agent",
		"spark-local",
		"Spark Local",
		now.Add(-1020*time.Millisecond),
		now.Add(-1000*time.Millisecond),
		now,
		200_000,
		200_000,
		100,
		0,
		262_144,
	)

	// 2. Context-occupancy-only Antigravity turn (outputTokens == 0, cachedTokens == 0):
	// must NOT fabricate ~45,833 tok/s prefill rate and must classify as antigravity.
	collector.Tracker().RecordModelResponse(
		"req-agy-zero-out",
		"Antigravity",
		"gemini-4-neon",
		"gemini-4-neon",
		now.Add(-5*time.Second),
		now.Add(-200*time.Millisecond),
		now,
		220_000,
		0,
		0,
		0,
		1_000_000,
	)

	// 3. Multi-step cumulative billing totals exceeding context window:
	// must NOT divide cumulative tokens by single-turn timing into distorted rates.
	collector.Tracker().RecordModelResponseWithContextUsage(
		"req-cumul",
		"Codex",
		"codex/gpt-6.3-astra",
		"codex/gpt-6.3-astra",
		now.Add(-2*time.Second),
		now.Add(-1500*time.Millisecond),
		now,
		13_489_000,
		13_000_000,
		47_400,
		200_000,
		1_200,
		0,
		1_000_000,
	)

	// 4. Sub-5ms timing quantization glitch: must omit throughput spikes.
	collector.Tracker().RecordModelResponse(
		"req-sub5ms",
		"Pi Agent",
		"auto/deepseek-v4.1-flash[1m]",
		"auto/deepseek-v4.1-flash[1m]",
		now.Add(-3*time.Millisecond),
		now.Add(-2*time.Millisecond),
		now,
		10_000,
		0,
		500,
		0,
		1_000_000,
	)

	// 5. In-flight existing TTFT that leaves decodeMs == 0 must clear any stale decodeTokS.
	collector.Tracker().BeginRequest("req-inflight-zero-decode", "Pi Agent", "group/auto-deepseek-v4-1-flash", "group/auto-deepseek-v4-1-flash", 0)
	collector.Tracker().MarkFirstToken("req-inflight-zero-decode", now.Add(500*time.Millisecond))
	collector.Tracker().RecordModelResponse(
		"req-inflight-zero-decode",
		"Pi Agent",
		"group/auto-deepseek-v4-1-flash",
		"group/auto-deepseek-v4-1-flash",
		now,
		time.Time{},
		now.Add(500*time.Millisecond),
		1_000,
		0,
		80,
		0,
		128_000,
	)

	summary, err := collector.PerfRollupSummary(7)
	if err != nil {
		t.Fatalf("PerfRollupSummary: %v", err)
	}
	byModel := make(map[string]ModelPerfRollup, len(summary.Models))
	for _, m := range summary.Models {
		byModel[m.ModelID] = m
	}

	spark := byModel["spark-local"]
	if spark.Engine != "llama.cpp" {
		t.Fatalf("spark engine = %q, want llama.cpp", spark.Engine)
	}
	if spark.PrefillTokSAvg != nil || spark.PrefillTokSP50 != nil {
		t.Fatalf("100%% cache hit must omit prefill rate, got avg=%v p50=%v", spark.PrefillTokSAvg, spark.PrefillTokSP50)
	}
	if spark.DecodeTokSAvg == nil || *spark.DecodeTokSAvg != 100.0 {
		t.Fatalf("spark DecodeTokSAvg = %v, want 100.0", spark.DecodeTokSAvg)
	}

	neon := byModel["gemini-4-neon"]
	if neon.Engine != "antigravity" {
		t.Fatalf("gemini-4-neon engine = %q, want antigravity", neon.Engine)
	}
	if neon.PrefillTokSAvg != nil || neon.PrefillTokSP50 != nil || neon.DecodeTokSAvg != nil {
		t.Fatalf("zero-completion turn must omit throughput rates, got %+v", neon)
	}
	if neon.PromptTokens != 220_000 || neon.CompletionTokens != 0 {
		t.Fatalf("gemini-4-neon tokens = (%d,%d), want (220000,0)", neon.PromptTokens, neon.CompletionTokens)
	}

	codex := byModel["codex/gpt-6.3-astra"]
	if codex.Engine != "codex" {
		t.Fatalf("codex engine = %q, want codex", codex.Engine)
	}
	if codex.PrefillTokSAvg != nil || codex.DecodeTokSAvg != nil {
		t.Fatalf("cumulative multi-step totals must omit single-turn throughput rates, got %+v", codex)
	}
	if codex.PromptTokens != 13_489_000 || codex.CompletionTokens != 47_400 {
		t.Fatalf("codex tokens = (%d,%d), want (13489000,47400)", codex.PromptTokens, codex.CompletionTokens)
	}

	autoModel := byModel["auto/deepseek-v4.1-flash[1m]"]
	if autoModel.Engine != "proxy" {
		t.Fatalf("auto model engine = %q, want proxy", autoModel.Engine)
	}
	if autoModel.PrefillTokSAvg != nil || autoModel.DecodeTokSAvg != nil {
		t.Fatalf("sub-5ms glitch must omit throughput rates, got %+v", autoModel)
	}

	groupModel := byModel["group/auto-deepseek-v4-1-flash"]
	if groupModel.Engine != "proxy" {
		t.Fatalf("group model engine = %q, want proxy", groupModel.Engine)
	}
	if groupModel.DecodeTokSAvg != nil {
		t.Fatalf("zero decodeMs after adopting existing TTFT must omit DecodeTokSAvg, got %v", *groupModel.DecodeTokSAvg)
	}
}

func TestPerfRollupStoreDirectValidationBounds(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 20, 0, 0, 0, time.UTC)
	store, err := OpenPerfRollupStore(filepath.Join(t.TempDir(), "perf-rollup.sqlite"), func() time.Time { return now })
	if err != nil {
		t.Fatalf("OpenPerfRollupStore: %v", err)
	}
	defer store.Close()

	hugePrefill := 500_000.0
	hugeDecode := 99_999.0
	hugeTTFT := 99_999_999.0
	nanVal := math.NaN()
	infVal := math.Inf(1)
	validPrefill := 46_018.0

	// 1. Out-of-bounds throughput/TTFT and cached > prompt must be rejected/clamped safely.
	if err := store.RecordRequest(CompletedRequestMetric{
		ModelID:          "auto/deepseek-v4.1-flash[1m]",
		Engine:           "",
		Timestamp:        now,
		PromptTokens:     1_000,
		CompletionTokens: 200,
		CachedTokens:     5_000, // exceeds prompt tokens -> must clamp to 1000
		DecodeTokS:       &hugeDecode,
		PrefillTokS:      &hugePrefill,
		TTFTMs:           &hugeTTFT,
	}); err != nil {
		t.Fatalf("RecordRequest(huge): %v", err)
	}

	// 2. NaN/Inf values must be ignored cleanly.
	if err := store.RecordRequest(CompletedRequestMetric{
		ModelID:          "auto/deepseek-v4.1-flash[1m]",
		Engine:           "",
		Timestamp:        now,
		PromptTokens:     500,
		CompletionTokens: 50,
		DecodeTokS:       &nanVal,
		PrefillTokS:      &infVal,
	}); err != nil {
		t.Fatalf("RecordRequest(nan/inf): %v", err)
	}

	// 3. Zero completion tokens + nil decode rate must not persist PrefillTokS even if caller supplies one.
	if err := store.RecordRequest(CompletedRequestMetric{
		ModelID:          "gemini-4-neon",
		Engine:           "local",
		Client:           "Antigravity",
		Timestamp:        now,
		PromptTokens:     220_000,
		CompletionTokens: 0,
		PrefillTokS:      &validPrefill,
	}); err != nil {
		t.Fatalf("RecordRequest(zero-comp): %v", err)
	}

	summary, err := store.Summary(7)
	if err != nil {
		t.Fatalf("Summary: %v", err)
	}
	byModel := make(map[string]ModelPerfRollup, len(summary.Models))
	for _, m := range summary.Models {
		byModel[m.ModelID] = m
	}

	autoRow := byModel["auto/deepseek-v4.1-flash[1m]"]
	if autoRow.Engine != "proxy" {
		t.Fatalf("auto engine = %q, want proxy", autoRow.Engine)
	}
	if autoRow.CachedTokens != 1_000 {
		t.Fatalf("CachedTokens = %d, want clamped 1000", autoRow.CachedTokens)
	}
	if autoRow.DecodeTokSAvg != nil || autoRow.PrefillTokSAvg != nil || autoRow.TTFTMsP50 != nil {
		t.Fatalf("out-of-bounds/NaN metrics must be omitted, got %+v", autoRow)
	}

	neonRow := byModel["gemini-4-neon"]
	if neonRow.Engine != "antigravity" {
		t.Fatalf("gemini-4-neon engine = %q, want antigravity", neonRow.Engine)
	}
	if neonRow.PrefillTokSAvg != nil || neonRow.PrefillTokSP50 != nil {
		t.Fatalf("zero-completion row must not persist PrefillTokS, got %+v", neonRow)
	}
}

func TestLegacyPerfRollupDatabaseUpgradeAndReclassification(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "telemetry", "perf-rollup.sqlite")
	now := time.Date(2026, 12, 26, 1, 20, 0, 0, time.UTC)

	// Create schema using OpenPerfRollupStore, close it, then seed raw legacy v0.13.0 rows
	// matching the real Mac mini M6 production database anomalies.
	seedStore, err := OpenPerfRollupStore(dbPath, func() time.Time { return now })
	if err != nil {
		t.Fatalf("OpenPerfRollupStore seed: %v", err)
	}
	if err := seedStore.Close(); err != nil {
		t.Fatalf("Close seed: %v", err)
	}

	rawDB, err := sdb.Open(dbPath)
	if err != nil {
		t.Fatalf("sdb.Open: %v", err)
	}
	legacySQL := `
INSERT INTO model_perf_daily (
	model_id, engine, day, request_count, prompt_tokens, completion_tokens, cached_tokens,
	decode_tok_s_sum, decode_tok_s_count, prefill_tok_s_sum, prefill_tok_s_count,
	ttft_ms_sum, ttft_ms_count, error_count, eviction_count, updated_at_ms
) VALUES
	('codex/gpt-6.3-astra', 'local', '2026-12-25', 16298, 1694175536, 4558645, 900000000, 1466820.0, 16298, 16298000.0, 16298, 8149000.0, 16298, 0, 0, 1798161600000),
	('auto/deepseek-v4.1-flash[1m]', 'local', '2026-12-25', 1576, 94062048, 18766229, 20000000, 141840.0, 1576, 3152000.0, 1576, 788000.0, 1576, 0, 0, 1798161600000),
	('gemini-4-neon', 'local', '2026-12-25', 391, 4053902859, 0, 0, 0.0, 0, 17993166.0, 391, 195500.0, 391, 0, 0, 1798161600000),
	('gemini-helium', 'local', '2026-12-25', 1234, 107605245, 6137070, 50000000, 111060.0, 1234, 2468000.0, 1234, 617000.0, 1234, 0, 0, 1798161600000),
	('group/auto-deepseek-v4-1-flash', 'local', '2026-12-25', 1077, 75656140, 4037, 10000000, 75390.0, 1077, 1077000.0, 1077, 538500.0, 1077, 0, 0, 1798161600000),
	('localmodels-lib-spark-x2-6-4b', 'llama.cpp', '2026-12-25', 468, 4769664, 1548282, 1200000, 29016.0, 468, 224640.0, 468, 140400.0, 468, 0, 0, 1798161600000),
	('qwen3-8b-local', 'local', '2026-12-25', 42, 42000, 8400, 10000, 2520.0, 42, 16800.0, 42, 8400.0, 42, 0, 0, 1798161600000);

INSERT INTO model_perf_samples (model_id, engine, day, decode_tok_s, prefill_tok_s, ttft_ms, recorded_at_ms) VALUES
	('gemini-4-neon', 'local', '2026-12-25', NULL, 46018.0, 500.0, 1798161600000),
	('codex/gpt-6.3-astra', 'local', '2026-12-25', 90.0, 1000.0, 500.0, 1798161600000),
	('localmodels-lib-spark-x2-6-4b', 'llama.cpp', '2026-12-25', 62.0, 480.0, 300.0, 1798161600000);
`
	if _, err := rawDB.Exec(legacySQL); err != nil {
		_ = rawDB.Close()
		t.Fatalf("seed legacy rows: %v", err)
	}
	if err := rawDB.Close(); err != nil {
		t.Fatalf("close rawDB: %v", err)
	}

	collector := NewCollector(Options{
		Now:            func() time.Time { return now },
		PerfRollupPath: dbPath,
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "localmodels-lib-spark-x2-6-4b", Engine: "llama.cpp"},
					{ID: "qwen3-8b-local", Engine: "omlx"},
				},
			}
		},
	})
	defer collector.Close()

	// Phase 1: Pure upgrade read (before any new traffic) cleanly reclassifies every legacy row
	// and suppresses the legacy 0-completion 46,018 tok/s prefill distortion.
	sum1, err := collector.PerfRollupSummary(7)
	if err != nil {
		t.Fatalf("PerfRollupSummary(phase1): %v", err)
	}
	byModel1 := make(map[string]ModelPerfRollup, len(sum1.Models))
	for _, m := range sum1.Models {
		if m.Engine == "local" {
			t.Fatalf("unexpected engine='local' after upgrade for model %+v", m)
		}
		byModel1[m.ModelID] = m
	}

	wantEngines1 := map[string]string{
		"codex/gpt-6.3-astra":            "codex",
		"auto/deepseek-v4.1-flash[1m]":   "proxy",
		"gemini-4-neon":                  "proxy",
		"gemini-helium":                  "proxy",
		"group/auto-deepseek-v4-1-flash": "proxy",
		"localmodels-lib-spark-x2-6-4b":  "llama.cpp",
		"qwen3-8b-local":                 "omlx",
	}
	for id, wantEng := range wantEngines1 {
		row, ok := byModel1[id]
		if !ok {
			t.Fatalf("missing model %q in upgraded summary", id)
		}
		if row.Engine != wantEng {
			t.Fatalf("model %q engine = %q, want %q", id, row.Engine, wantEng)
		}
	}
	if neon := byModel1["gemini-4-neon"]; neon.PrefillTokSAvg != nil || neon.PrefillTokSP50 != nil || neon.DecodeTokSAvg != nil {
		t.Fatalf("legacy 0-completion gemini-4-neon must suppress distorted prefill rates, got %+v", neon)
	}
	if spark := byModel1["localmodels-lib-spark-x2-6-4b"]; spark.DecodeTokSAvg == nil || *spark.DecodeTokSAvg != 62.0 || spark.PrefillTokSAvg == nil || *spark.PrefillTokSAvg != 480.0 {
		t.Fatalf("genuine local spark metrics distorted: %+v", spark)
	}

	// Phase 2: Post-upgrade traffic for gemini-4-neon (Antigravity) and codex/gpt-6.3-astra (Codex)
	// must merge cleanly with legacy rows without duplicate model entries AND without letting
	// yesterday's 0-completion 17.99M prefill_tok_s_sum poison today's PrefillTokSAvg!
	collector.Tracker().RecordModelResponseDetail(ModelResponseRecord{
		ID:                  "post-upgrade-neon",
		Client:              "Antigravity",
		ModelID:             "gemini-4-neon",
		ModelName:           "gemini-4-neon",
		Engine:              "antigravity",
		StartedAt:           now.Add(-2500 * time.Millisecond),
		FirstItemAt:         now.Add(-2000 * time.Millisecond),
		CompletedAt:         now,
		PromptTokens:        1_000,
		CachedTokens:        400,
		OutputTokens:        200,
		ContextPromptTokens: 1_000,
		ContextOutputTokens: 200,
		ContextWindow:       1_000_000,
	})
	collector.Tracker().RecordModelResponseDetail(ModelResponseRecord{
		ID:                  "post-upgrade-codex",
		Client:              "Codex",
		ModelID:             "codex/gpt-6.3-astra",
		ModelName:           "codex/gpt-6.3-astra",
		Engine:              "codex",
		StartedAt:           now.Add(-2 * time.Second),
		FirstItemAt:         now.Add(-1500 * time.Millisecond),
		CompletedAt:         now,
		PromptTokens:        2_000,
		CachedTokens:        1_000,
		OutputTokens:        150,
		ContextPromptTokens: 2_000,
		ContextOutputTokens: 150,
		ContextWindow:       1_000_000,
	})

	sum2, err := collector.PerfRollupSummary(7)
	if err != nil {
		t.Fatalf("PerfRollupSummary(phase2): %v", err)
	}
	seenModels := make(map[string]int)
	byModel2 := make(map[string]ModelPerfRollup, len(sum2.Models))
	for _, m := range sum2.Models {
		seenModels[m.ModelID]++
		byModel2[m.ModelID] = m
	}
	if seenModels["gemini-4-neon"] != 1 {
		t.Fatalf("expected legacy + post-upgrade gemini-4-neon merged into 1 row, got %d: %+v", seenModels["gemini-4-neon"], sum2.Models)
	}
	if seenModels["codex/gpt-6.3-astra"] != 1 {
		t.Fatalf("expected legacy + post-upgrade codex merged into 1 row, got %d: %+v", seenModels["codex/gpt-6.3-astra"], sum2.Models)
	}

	neon2 := byModel2["gemini-4-neon"]
	if neon2.Engine != "antigravity" || neon2.RequestCount != 392 || neon2.CompletionTokens != 200 {
		t.Fatalf("merged gemini-4-neon = %+v, want engine=antigravity req=392 comp=200", neon2)
	}
	// Fresh prompt = 600 tokens / 0.5s = 1200 tok/s; legacy 0-completion day (17,993,166 sum) MUST NOT leak in!
	if neon2.PrefillTokSAvg == nil || *neon2.PrefillTokSAvg != 1200.0 {
		t.Fatalf("merged gemini-4-neon PrefillTokSAvg = %v, want 1200.0 (legacy 0-completion day leaked!)", neon2.PrefillTokSAvg)
	}
	if neon2.PrefillTokSP50 == nil || *neon2.PrefillTokSP50 != 1200.0 {
		t.Fatalf("merged gemini-4-neon PrefillTokSP50 = %v, want 1200.0", neon2.PrefillTokSP50)
	}
	if neon2.DecodeTokSAvg == nil || *neon2.DecodeTokSAvg != 100.0 {
		t.Fatalf("merged gemini-4-neon DecodeTokSAvg = %v, want 100.0", neon2.DecodeTokSAvg)
	}

	codex2 := byModel2["codex/gpt-6.3-astra"]
	if codex2.Engine != "codex" || codex2.RequestCount != 16299 {
		t.Fatalf("merged codex = %+v, want engine=codex req=16299", codex2)
	}
}

func TestPerfRollupStoreConcurrentRecordAndSummaryRace(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 22, 0, 0, 0, time.UTC)
	collector := NewCollector(Options{
		Now:            func() time.Time { return now },
		PerfRollupPath: filepath.Join(t.TempDir(), "perf-rollup.sqlite"),
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "localmodels-lib-spark", Engine: "llama.cpp"},
				},
			}
		},
	})
	defer collector.Close()

	var wg sync.WaitGroup
	for g := range 4 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := range 15 {
				id := fmt.Sprintf("w%d-r%d", worker, i)
				if i%3 == 0 {
					collector.Tracker().RecordModelResponse(
						id, "Pi Agent", "localmodels-lib-spark", "Spark",
						now.Add(-2*time.Second), now.Add(-1500*time.Millisecond), now,
						500, 100, 80, 0, 32768,
					)
				} else if i%3 == 1 {
					collector.Tracker().RecordModelResponse(
						id, "Codex", "codex/gpt-6.3-astra", "codex/gpt-6.3-astra",
						now.Add(-2*time.Second), now.Add(-1500*time.Millisecond), now,
						1_000, 200, 120, 0, 1_000_000,
					)
				} else {
					collector.RecordModelError("auto/deepseek-v4.1-flash[1m]", "")
				}
				if _, err := collector.PerfRollupSummary(7); err != nil {
					t.Errorf("PerfRollupSummary: %v", err)
				}
			}
		}(g)
	}
	wg.Wait()

	final, err := collector.PerfRollupSummary(7)
	if err != nil {
		t.Fatalf("final PerfRollupSummary: %v", err)
	}
	for _, m := range final.Models {
		if m.Engine == "local" {
			t.Fatalf("unexpected engine='local' under concurrent writes: %+v", m)
		}
	}
}

func TestPerfRollupStoreTokenOverflowSaturationAndLegacyRealSumScan(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	dbPath := filepath.Join(t.TempDir(), "telemetry", "perf-rollup.sqlite")

	store, err := OpenPerfRollupStore(dbPath, func() time.Time { return now })
	if err != nil {
		t.Fatalf("OpenPerfRollupStore: %v", err)
	}

	// 1. Writing math.MaxInt64 tokens 3 times on the same day must saturate safely
	// as SQLite INTEGER without promoting to REAL or breaking Summary(7).
	for i := range 3 {
		if err := store.RecordRequest(CompletedRequestMetric{
			ModelID:          "codex/gpt-6.3-astra",
			Engine:           "codex",
			Timestamp:        now.Add(time.Duration(i) * time.Second),
			PromptTokens:     uint64(math.MaxInt64),
			CompletionTokens: uint64(math.MaxInt64),
			CachedTokens:     uint64(math.MaxInt64),
		}); err != nil {
			t.Fatalf("RecordRequest(%d): %v", i, err)
		}
	}

	sum1, err := store.Summary(7)
	if err != nil {
		t.Fatalf("Summary(7) after 3x MaxInt64 writes failed: %v", err)
	}
	if len(sum1.Models) != 1 {
		t.Fatalf("expected 1 model, got %+v", sum1.Models)
	}
	m := sum1.Models[0]
	if m.RequestCount != 3 {
		t.Fatalf("RequestCount = %d, want 3", m.RequestCount)
	}
	if m.PromptTokens != math.MaxInt64 || m.CompletionTokens != math.MaxInt64 || m.CachedTokens != math.MaxInt64 {
		t.Fatalf("expected saturated MaxInt64 totals, got prompt=%d comp=%d cached=%d",
			m.PromptTokens, m.CompletionTokens, m.CachedTokens)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// 2. Direct legacy SQLite fixture: multiple daily rows whose SUM(...) exceeds math.MaxInt64
	// (causing SQLite SUM() to return float64 REAL) plus generic/malformed legacy engine strings.
	rawDB, err := sdb.Open(dbPath)
	if err != nil {
		t.Fatalf("sdb.Open: %v", err)
	}
	overflowSQL := `
INSERT INTO model_perf_daily (
	model_id, engine, day, request_count, prompt_tokens, completion_tokens, cached_tokens,
	decode_tok_s_sum, decode_tok_s_count, prefill_tok_s_sum, prefill_tok_s_count,
	ttft_ms_sum, ttft_ms_count, error_count, eviction_count, updated_at_ms
) VALUES
	('codex/gpt-6.3-astra', 'cloud', '2026-12-25', 5, 9223372036854775807, 9223372036854775807, 9223372036854775807, 0, 0, 0, 0, 0, 0, 0, 0, 1798161600000),
	('codex/gpt-6.3-astra', 'codex', '2026-12-24', 2, 2.7670116110564327e+19, 2.7670116110564327e+19, 2.7670116110564327e+19, 0, 0, 0, 0, 0, 0, 0, 0, 1798075200000),
	('localmodels-lib/foo', 'cloud', '2026-12-25', 4, 1000, 200, 100, 200.0, 4, 1600.0, 4, 400.0, 4, 0, 0, 1798161600000),
	('unknown-legacy-model', 'weird!!/bad', '2026-12-25', 2, 500, 50, 0, 100.0, 2, 500.0, 2, 200.0, 2, 0, 0, 1798161600000),
	('codex/gpt-6.3-astra', 'llama.cpp', '2026-12-23', 1, 1000, 100, 0, 80.0, 1, 800.0, 1, 200.0, 1, 0, 0, 1797988800000),
	('openai/gpt-4o', 'omlx', '2026-12-25', 3, 3000, 300, 0, 240.0, 3, 2400.0, 3, 600.0, 3, 0, 0, 1798161600000);
`
	if _, err := rawDB.Exec(overflowSQL); err != nil {
		_ = rawDB.Close()
		t.Fatalf("seed overflow rows: %v", err)
	}
	if err := rawDB.Close(); err != nil {
		t.Fatalf("close rawDB: %v", err)
	}

	reopened, err := OpenPerfRollupStore(dbPath, func() time.Time { return now })
	if err != nil {
		t.Fatalf("reopen OpenPerfRollupStore: %v", err)
	}
	defer reopened.Close()

	sum2, err := reopened.Summary(7)
	if err != nil {
		t.Fatalf("Summary(7) on multi-day REAL overflow fixture failed: %v", err)
	}
	byModel := make(map[string]ModelPerfRollup, len(sum2.Models))
	for _, item := range sum2.Models {
		byModel[item.ModelID] = item
	}

	codex := byModel["codex/gpt-6.3-astra"]
	if codex.Engine != "codex" || codex.RequestCount != 11 {
		t.Fatalf("merged overflow codex = %+v, want engine=codex req=11", codex)
	}
	if codex.PromptTokens != math.MaxInt64 || codex.CompletionTokens != math.MaxInt64 || codex.CachedTokens != math.MaxInt64 {
		t.Fatalf("overflow codex totals = (%d,%d,%d), want saturated MaxInt64",
			codex.PromptTokens, codex.CompletionTokens, codex.CachedTokens)
	}
	if foo := byModel["localmodels-lib/foo"]; foo.Engine != "local" {
		t.Fatalf("legacy localmodels-lib/foo with engine='cloud' = %+v, want engine=local", foo)
	}
	if unk := byModel["unknown-legacy-model"]; unk.Engine != "proxy" {
		t.Fatalf("legacy malformed engine row = %+v, want engine=proxy", unk)
	}
	if openai := byModel["openai/gpt-4o"]; openai.Engine != "openai" || openai.RequestCount != 3 {
		t.Fatalf("conflicted legacy openai/gpt-4o row = %+v, want engine=openai req=3", openai)
	}
}
