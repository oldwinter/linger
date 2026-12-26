package telemetry

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestNormalizeModelEnginePreservesOMLX(t *testing.T) {
	for _, input := range []string{"omlx", "oMLX", "OMLX", " omlx "} {
		if got := normalizeModelEngine(input); got != "omlx" {
			t.Fatalf("normalizeModelEngine(%q)=%q, want omlx", input, got)
		}
	}
	if got := normalizeModelEngine("mlx"); got != "mlx" {
		t.Fatalf("normalizeModelEngine(mlx)=%q, want mlx", got)
	}
	if got := normalizeModelEngine("unknown-engine"); got != "other" {
		t.Fatalf("normalizeModelEngine(unknown-engine)=%q, want other", got)
	}
	if got := normalizeModelEngine("llama.cpp"); got != "llama.cpp" {
		t.Fatalf("normalizeModelEngine(llama.cpp)=%q, want llama.cpp", got)
	}
}

func TestParseLlamaMetricsExtendedKVAndDeferred(t *testing.T) {
	body := `
# HELP llamacpp:prompt_tokens_total Number of prompt tokens processed.
llamacpp:prompt_tokens_total 4096
llamacpp:tokens_predicted_total 512
llamacpp:prompt_seconds_total 2.5
llamacpp:tokens_predicted_seconds_total 10.0
llamacpp:requests_processing 2
llamacpp:requests_deferred 3
llamacpp:kv_cache_usage_ratio 0.42
llamacpp:n_busy_slots_per_decode 1.5
`
	c, ok := ParseLlamaMetrics(body)
	if !ok {
		t.Fatal("expected ParseLlamaMetrics to succeed")
	}
	if !c.HasKVCacheRatio || c.KVCacheUsageRatio != 0.42 {
		t.Fatalf("expected KVCacheUsageRatio=0.42, got (%v, %v)", c.KVCacheUsageRatio, c.HasKVCacheRatio)
	}
	if !c.HasRequestsDeferred || c.RequestsDeferred != 3 {
		t.Fatalf("expected RequestsDeferred=3, got (%v, %v)", c.RequestsDeferred, c.HasRequestsDeferred)
	}
	if !c.HasBusySlots || c.NBusySlotsPerDecode != 1.5 {
		t.Fatalf("expected NBusySlotsPerDecode=1.5, got (%v, %v)", c.NBusySlotsPerDecode, c.HasBusySlots)
	}
}

func TestCollectorOMLXDeepTelemetryAndReconciledMemory(t *testing.T) {
	const GiB = uint64(1 << 30)

	// Create MLX config.json so header inspection populates trained_context_tokens.
	modelDir := t.TempDir()
	cfgPath := filepath.Join(modelDir, "config.json")
	if err := os.WriteFile(cfgPath, []byte(`{
		"model_type": "qwen3",
		"max_position_embeddings": 131072,
		"num_hidden_layers": 32,
		"num_attention_heads": 32,
		"num_key_value_heads": 8,
		"head_dim": 128
	}`), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}

	slots := uint64(4)
	cacheEff := 0.87
	prefillTPS := 420.5
	genTPS := 52.3
	library := &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{{
			ID:            "qwen3-14b-omlx",
			Name:          "Qwen3 14B oMLX",
			State:         "loaded",
			Engine:        "omlx",
			Quant:         "4bit",
			MemoryBytes:   9 * GiB,
			ContextTokens: 32768,
			Concurrency:   &slots,
			Storage: &wire.LocalModelStorage{
				Dir:         modelDir,
				PrimaryPath: cfgPath,
			},
		}},
	}

	boolTrue := true
	omlxStats := &localmodels.OMLXStatsSnapshot{
		HotCacheUsedBytes:      1 * GiB,
		HotCacheMaxBytes:       4 * GiB,
		PagedSSDCacheUsedBytes: 2 * GiB,
		PagedSSDCacheMaxBytes:  16 * GiB,
		CacheEfficiency:        cacheEff,
		AvgPrefillTPS:          prefillTPS,
		AvgGenerationTPS:       genTPS,
		PreflightRejections:    2,
		ANEPrefillAvailable:    &boolTrue,
		NativeKernelActive:     &boolTrue,
		CustomKernelsAvailable: 6,
		CustomKernelsTotal:     8,
		MemoryGuardMode:        "adaptive",
		MemoryGuardGB:          18,
	}
	omlxActivity := &localmodels.OMLXActivitySnapshot{
		WaitingRequests:     1,
		PrefillingRequests:  1,
		GeneratingRequests:  1,
		ActiveRequests:      3,
		OldestActiveSeconds: 38.5,
		MemoryPressureLevel: "warning",
	}

	collector := NewCollector(Options{
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot { return library },
		ScrapeEngineTelemetry: func(context.Context) (localmodels.EngineTelemetrySnapshot, error) {
			return localmodels.EngineTelemetrySnapshot{
				Available: true,
				OMLX: &localmodels.EngineOMLXRuntimeStatus{
					Running:         true,
					Healthy:         true,
					Stalled:         true,
					MemoryGuardMode: "adaptive",
					MemoryGuardGB:   18,
					Stats:           omlxStats,
					Activity:        omlxActivity,
				},
				Models: []localmodels.EngineModelTelemetry{{
					ID:     "qwen3-14b-omlx",
					Engine: "omlx",
					OMLX: &localmodels.EngineOMLXModelTelemetry{
						ServedModel:            "qwen3-14b-omlx",
						MemoryBytes:            9 * GiB,
						ActualSizeBytes:        9 * GiB,
						ResidentEstimatedBytes: 8 * GiB,
						CacheEfficiency:        &cacheEff,
						AvgPrefillTPS:          &prefillTPS,
						AvgGenerationTPS:       &genTPS,
						Stats:                  omlxStats,
						Activity:               omlxActivity,
					},
				}},
			}, nil
		},
	})

	now := time.Now()
	inf, weightsBytes, kvBytes, computeBytes := collector.sampleInference(context.Background(), library, TrackerSummary{}, now)

	// 1. Verify oMLX model engine preserved and deep telemetry populated.
	if len(inf.LoadedModels) != 1 {
		t.Fatalf("expected 1 loaded model, got %d", len(inf.LoadedModels))
	}
	lm := inf.LoadedModels[0]
	if lm.Engine != "omlx" {
		t.Fatalf("expected engine=omlx, got %q", lm.Engine)
	}
	if lm.TrainedContextTokens == nil || *lm.TrainedContextTokens != 131072 {
		t.Fatalf("expected trained_context_tokens=131072 from config.json, got %v", lm.TrainedContextTokens)
	}
	if lm.HotCacheUsedBytes == nil || *lm.HotCacheUsedBytes != 1*GiB {
		t.Fatalf("expected hot_cache_used_bytes=1GiB, got %v", lm.HotCacheUsedBytes)
	}
	if lm.PagedSsdCacheUsedBytes == nil || *lm.PagedSsdCacheUsedBytes != 2*GiB {
		t.Fatalf("expected paged_ssd_cache_used_bytes=2GiB, got %v", lm.PagedSsdCacheUsedBytes)
	}
	if lm.AnePrefillAvailable == nil || !*lm.AnePrefillAvailable {
		t.Fatalf("expected ane_prefill_available=true, got %v", lm.AnePrefillAvailable)
	}
	if lm.CustomKernelsAvailable == nil || *lm.CustomKernelsAvailable != 6 || lm.CustomKernelsTotal == nil || *lm.CustomKernelsTotal != 8 {
		t.Fatalf("expected custom_kernels 6/8, got %v/%v", lm.CustomKernelsAvailable, lm.CustomKernelsTotal)
	}
	if lm.Stalled == nil || !*lm.Stalled {
		t.Fatalf("expected stalled=true, got %v", lm.Stalled)
	}
	if lm.WaitingRequests == nil || *lm.WaitingRequests != 1 || lm.PrefillingRequests == nil || *lm.PrefillingRequests != 1 || lm.GeneratingRequests == nil || *lm.GeneratingRequests != 1 {
		t.Fatalf("unexpected queue stages: waiting=%v prefilling=%v generating=%v", lm.WaitingRequests, lm.PrefillingRequests, lm.GeneratingRequests)
	}

	// 2. Verify exact KV memory split (1 GiB hot KV cache vs resident weights, NOT hardcoded 82/12/6).
	if kvBytes != 1*GiB {
		t.Fatalf("expected exact oMLX kvBytes=1GiB, got %d", kvBytes)
	}

	// 3. Verify reconciled companion memory without double counting total UMA RAM.
	workingSet := 18 * GiB
	hw := buildHardwareTelemetryWithCompanion(
		rawHostSample{
			Architecture:               "uma",
			Platform:                   "darwin",
			Arch:                       "arm64",
			ChipName:                   "Apple M4 Pro",
			OSLabel:                    "macOS 15.5",
			SystemRAMTotalBytes:        24 * GiB,
			SystemRAMAvailableBytes:    6 * GiB,
			OSWiredBytes:               13 * GiB,
			ActiveAppsBytes:            4 * GiB,
			CompressedBytes:            1 * GiB,
			MemoryPressure:             "normal",
			RecommendedWorkingSetBytes: &workingSet,
		},
		library,
		nil,
		weightsBytes,
		kvBytes,
		computeBytes,
		CompanionMemorySample{
			PinnedRetrievalBytes: 1 * GiB,
			MultimodalBytes:      2 * GiB,
			VoiceRAMBytes:        512 << 20, // 0.5 GiB
		},
		52.3,
	)
	mem := hw.Memory
	if mem.PinnedRetrievalBytes == nil || *mem.PinnedRetrievalBytes != 1*GiB {
		t.Fatalf("expected pinned_retrieval_bytes=1GiB, got %v", mem.PinnedRetrievalBytes)
	}
	if mem.MultimodalBytes == nil || *mem.MultimodalBytes != 2*GiB {
		t.Fatalf("expected multimodal_bytes=2GiB, got %v", mem.MultimodalBytes)
	}
	if mem.VoiceBytes == nil || *mem.VoiceBytes != 512<<20 {
		t.Fatalf("expected voice_bytes=512MiB, got %v", mem.VoiceBytes)
	}
	sumParts := mem.ModelWeightsBytes + mem.KvCacheBytes + mem.ComputeBufferBytes +
		*mem.PinnedRetrievalBytes + *mem.MultimodalBytes + *mem.VoiceBytes +
		derefUint64(mem.OsWiredBytes) + mem.ActiveAppsBytes + derefUint64(mem.CompressedBytes) + mem.FreeHeadroomBytes
	if sumParts != mem.TotalBytes {
		t.Fatalf("reconciled UMA memory parts (%d) != total_bytes (%d)", sumParts, mem.TotalBytes)
	}
}

func TestBuildHardwareTelemetryDiscreteVoiceVRAMReconciliation(t *testing.T) {
	const GiB = uint64(1 << 30)
	vramTotal := 24 * GiB
	vramUsed := 16 * GiB
	raw := rawHostSample{
		Architecture:            "discrete",
		Platform:                "linux",
		Arch:                    "x86_64",
		GPUName:                 "NVIDIA GeForce RTX 4090",
		VRAMTotalBytes:          &vramTotal,
		VRAMUsedBytes:           &vramUsed,
		SystemRAMTotalBytes:     64 * GiB,
		SystemRAMAvailableBytes: 40 * GiB,
	}
	hw := buildHardwareTelemetryWithCompanion(
		raw,
		nil,
		nil,
		10*GiB,
		2*GiB,
		1*GiB,
		CompanionMemorySample{
			PinnedRetrievalBytes: 1 * GiB, // Host RAM only on discrete GPU
			VoiceVRAMBytes:       1 * GiB, // STT/TTS VRAM
		},
		0,
	)
	mem := hw.Memory
	if mem.PinnedRetrievalBytes != nil {
		t.Fatalf("expected nil pinned_retrieval_bytes on discrete VRAM pool, got %d", *mem.PinnedRetrievalBytes)
	}
	if mem.VoiceBytes == nil || *mem.VoiceBytes != 1*GiB {
		t.Fatalf("expected voice_bytes=1GiB on discrete VRAM pool, got %v", mem.VoiceBytes)
	}
	// Total VRAM used is 16 GiB; AI uses 10+2+1+1 = 14 GiB -> Other GPU apps = 2 GiB, Free = 8 GiB.
	if mem.ActiveAppsBytes != 2*GiB {
		t.Fatalf("expected other GPU active_apps_bytes=2GiB, got %d", mem.ActiveAppsBytes)
	}
	if mem.FreeHeadroomBytes != 8*GiB {
		t.Fatalf("expected free_headroom_bytes=8GiB, got %d", mem.FreeHeadroomBytes)
	}
}

func derefUint64(v *uint64) uint64 {
	if v == nil {
		return 0
	}
	return *v
}

func TestCollectorPinnedRetrievalDistinguishesDisabledVsIndependentResident(t *testing.T) {
	const GiB = uint64(1 << 30)

	// 1. Disabled / stopped oMLX with no resident retrieval: PinnedRetrievalBytes MUST stay nil and never subtract from OS wired.
	hwDisabled := buildHardwareTelemetryWithCompanion(
		rawHostSample{
			Architecture:            "uma",
			Platform:                "darwin",
			Arch:                    "arm64",
			SystemRAMTotalBytes:     24 * GiB,
			SystemRAMAvailableBytes: 10 * GiB,
			OSWiredBytes:            5 * GiB,
			ActiveAppsBytes:         8 * GiB,
			CompressedBytes:         1 * GiB,
			MemoryPressure:          "normal",
		},
		nil,
		nil,
		0,
		0,
		0,
		CompanionMemorySample{},
		0,
	)
	if hwDisabled.Memory.PinnedRetrievalBytes != nil {
		t.Fatalf("expected nil pinned_retrieval_bytes when disabled, got %d", *hwDisabled.Memory.PinnedRetrievalBytes)
	}
	if hwDisabled.Memory.PinnedRetrievalSource != "" {
		t.Fatalf("expected empty pinned_retrieval_source when disabled, got %q", hwDisabled.Memory.PinnedRetrievalSource)
	}
	if derefUint64(hwDisabled.Memory.OsWiredBytes) != 5*GiB {
		t.Fatalf("expected OS wired 5 GiB untouched when disabled, got %d", derefUint64(hwDisabled.Memory.OsWiredBytes))
	}

	// 2. Independent oMLX retrieval resident even when NO chat LLM is loaded (ModelWeightsBytes == 0).
	collector := NewCollector(Options{
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{}}
		},
		SnapshotCompanionMemory: func() CompanionMemorySample {
			return CompanionMemorySample{OMLXRunning: true}
		},
		ScrapeEngineTelemetry: func(context.Context) (localmodels.EngineTelemetrySnapshot, error) {
			return localmodels.EngineTelemetrySnapshot{
				Available: true,
				OMLX: &localmodels.EngineOMLXRuntimeStatus{
					Running:                 true,
					Healthy:                 true,
					RetrievalTelemetryKnown: true,
					LoadedRetrievalBytes:    750_000_000,
					LoadedRetrievalMeasured: true,
					LoadedRetrievalModels:   []string{"qwen3-embedding-0.6b"},
				},
			}, nil
		},
	})
	_, weights, _, _, omlxObs := collector.sampleInferenceWithRetrieval(
		context.Background(),
		&wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{}},
		TrackerSummary{},
		true,
		true,
		time.Now(),
	)
	if weights != 0 {
		t.Fatalf("expected 0 chat weights, got %d", weights)
	}
	if !omlxObs.Known || omlxObs.Bytes != 750_000_000 || !omlxObs.Measured {
		t.Fatalf("expected independent oMLX retrieval (750MB, measured, known=true), got %+v", omlxObs)
	}

	// 3. Reconciled measured vs estimated vs unavailable provenance propagates to SystemTelemetryMemory.
	hwMeasured := buildHardwareTelemetryWithCompanion(
		rawHostSample{
			Architecture:            "uma",
			Platform:                "darwin",
			Arch:                    "arm64",
			SystemRAMTotalBytes:     24 * GiB,
			SystemRAMAvailableBytes: 10 * GiB,
			OSWiredBytes:            5 * GiB,
			ActiveAppsBytes:         8 * GiB,
			CompressedBytes:         1 * GiB,
		},
		nil,
		nil,
		0,
		0,
		0,
		CompanionMemorySample{
			PinnedRetrievalBytes:  750_000_000,
			PinnedRetrievalSource: "measured",
		},
		0,
	)
	if hwMeasured.Memory.PinnedRetrievalBytes == nil || *hwMeasured.Memory.PinnedRetrievalBytes != 750_000_000 {
		t.Fatalf("expected 750MB measured pinned_retrieval_bytes, got %v", hwMeasured.Memory.PinnedRetrievalBytes)
	}
	if hwMeasured.Memory.PinnedRetrievalSource != "measured" {
		t.Fatalf("expected pinned_retrieval_source=measured, got %q", hwMeasured.Memory.PinnedRetrievalSource)
	}

	// 4. Health timeout / missing retrieval telemetry -> unavailable source, nil bytes, OS Wired untouched.
	timeoutCollector := NewCollector(Options{
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{}}
		},
		SnapshotCompanionMemory: func() CompanionMemorySample {
			return CompanionMemorySample{OMLXConfigured: true}
		},
		ScrapeEngineTelemetry: func(context.Context) (localmodels.EngineTelemetrySnapshot, error) {
			return localmodels.EngineTelemetrySnapshot{
				OMLX: &localmodels.EngineOMLXRuntimeStatus{
					Configured: true,
					Running:    true,
					Healthy:    false,
					Reason:     "timeout",
				},
			}, nil
		},
	})
	_, _, _, _, tObs := timeoutCollector.sampleInferenceWithRetrieval(
		context.Background(),
		&wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{}},
		TrackerSummary{},
		false,
		true,
		time.Now(),
	)
	if tObs.Known || tObs.Bytes != 0 {
		t.Fatalf("expected timeout to set known=false with 0 bytes, got %+v", tObs)
	}
	hwUnavailable := buildHardwareTelemetryWithCompanion(
		rawHostSample{
			Architecture:            "uma",
			Platform:                "darwin",
			Arch:                    "arm64",
			SystemRAMTotalBytes:     24 * GiB,
			SystemRAMAvailableBytes: 10 * GiB,
			OSWiredBytes:            5 * GiB,
			ActiveAppsBytes:         8 * GiB,
			CompressedBytes:         1 * GiB,
		},
		nil,
		nil,
		0,
		0,
		0,
		CompanionMemorySample{
			PinnedRetrievalSource: "unavailable",
		},
		0,
	)
	if hwUnavailable.Memory.PinnedRetrievalBytes != nil || hwUnavailable.Memory.PinnedRetrievalSource != "unavailable" {
		t.Fatalf("expected nil bytes with unavailable source, got bytes=%v source=%q", hwUnavailable.Memory.PinnedRetrievalBytes, hwUnavailable.Memory.PinnedRetrievalSource)
	}
	if derefUint64(hwUnavailable.Memory.OsWiredBytes) != 5*GiB {
		t.Fatalf("expected OS Wired 5 GiB untouched when unavailable, got %d", derefUint64(hwUnavailable.Memory.OsWiredBytes))
	}

	// 5. Mixed ONNX embedding (750MB) + OCR (512MiB) with oMLX retrieval unavailable
	// (both mixedNoSize and mixedTimeout) must move ONNX retrieval back into
	// MultimodalBytes once and mark PinnedRetrievalSource=unavailable (never
	// presenting the partial 750MB ONNX subtotal as complete retrieval).
	const onnxEmbedBytes uint64 = 750_000_000
	const onnxOCRBytes uint64 = 512 << 20 // 536,870,912 B
	const wantFullONNXBytes uint64 = onnxEmbedBytes + onnxOCRBytes
	mixedCases := []struct {
		name string
		snap localmodels.EngineTelemetrySnapshot
		err  error
	}{
		{
			name: "mixedNoSize",
			snap: localmodels.EngineTelemetrySnapshot{
				Available: true,
				OMLX: &localmodels.EngineOMLXRuntimeStatus{
					Configured:              true,
					Running:                 true,
					Healthy:                 true,
					RetrievalTelemetryKnown: false,
					LoadedRetrievalModels:   []string{"qwen3-reranker-0.6b"},
				},
			},
		},
		{
			name: "mixedTimeout",
			snap: localmodels.EngineTelemetrySnapshot{
				OMLX: &localmodels.EngineOMLXRuntimeStatus{
					Configured: true,
					Running:    true,
					Healthy:    false,
					Reason:     "timeout",
				},
			},
		},
		{
			name: "mixedReadEOF",
			snap: localmodels.EngineTelemetrySnapshot{
				OMLX: &localmodels.EngineOMLXRuntimeStatus{
					Configured: true,
					Running:    true,
					Healthy:    false,
					Reason:     "read_error",
				},
			},
		},
	}
	for _, tc := range mixedCases {
		t.Run(tc.name, func(t *testing.T) {
			c := NewCollector(Options{
				SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
					return &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{}}
				},
				SnapshotCompanionMemoryContext: func(context.Context) CompanionMemorySample {
					return CompanionMemorySample{
						ONNXRetrievalBytes: onnxEmbedBytes,
						MultimodalBytes:    onnxOCRBytes,
						OMLXConfigured:     true,
					}
				},
				ScrapeEngineTelemetry: func(context.Context) (localmodels.EngineTelemetrySnapshot, error) {
					return tc.snap, tc.err
				},
			})
			c.SetSyntheticUnifiedHost(24 << 30)
			snap, err := c.Sample(context.Background())
			if err != nil {
				t.Fatalf("Sample: %v", err)
			}
			if snap.Hardware.Memory.PinnedRetrievalBytes != nil {
				t.Fatalf("expected nil pinned_retrieval_bytes when oMLX unavailable, got %d", *snap.Hardware.Memory.PinnedRetrievalBytes)
			}
			if snap.Hardware.Memory.PinnedRetrievalSource != "unavailable" {
				t.Fatalf("expected pinned_retrieval_source=unavailable, got %q", snap.Hardware.Memory.PinnedRetrievalSource)
			}
			if snap.Hardware.Memory.MultimodalBytes == nil || *snap.Hardware.Memory.MultimodalBytes != wantFullONNXBytes {
				t.Fatalf("expected full ONNX (%d B) moved back into multimodal_bytes once, got %v", wantFullONNXBytes, snap.Hardware.Memory.MultimodalBytes)
			}
		})
	}
}
