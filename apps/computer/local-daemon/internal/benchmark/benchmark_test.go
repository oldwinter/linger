package benchmark

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type fakeTelemetrySampler struct {
	mu        sync.Mutex
	snapshots []wire.SystemTelemetrySnapshot
	index     int
}

func (f *fakeTelemetrySampler) Sample(_ context.Context) (wire.SystemTelemetrySnapshot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.snapshots) == 0 {
		return wire.SystemTelemetrySnapshot{}, nil
	}
	idx := f.index
	if idx >= len(f.snapshots) {
		idx = len(f.snapshots) - 1
	} else {
		f.index++
	}
	return f.snapshots[idx], nil
}

func floatPtr(v float64) *float64 { return &v }

func newFakeLLMServer(t *testing.T, opts fakeLLMOptions) *httptest.Server {
	t.Helper()
	var mu sync.Mutex
	enduranceCall := 0

	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		if got := r.Header.Get("X-oMLX-Cache"); got != "off" {
			t.Errorf("benchmark probe missing X-oMLX-Cache: off header (got %q)", got)
		}
		if got := r.Header.Get("X-oMLX-Cache-Store"); got != "off" {
			t.Errorf("benchmark probe missing X-oMLX-Cache-Store: off header (got %q)", got)
		}
		var req chatCompletionRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		prompt := ""
		if len(req.Messages) > 0 {
			prompt = req.Messages[0].Content
		}

		w.Header().Set("Content-Type", "application/json")

		// Tool call probes
		if len(req.Tools) > 0 {
			toolName := req.Tools[0].Function.Name
			argsJSON := `{}`
			if toolName == "room_handoff" {
				if opts.breakToolCall {
					argsJSON = `{"room_id":"wrong","urgent":false}`
				} else {
					argsJSON = `{"room_id":"room_infra_42","instruction":"run nightly index compaction","urgent":true}`
				}
			} else if toolName == "work_item_update" {
				argsJSON = `{"work_item_id":"wi_881","state":"in_progress","estimate_hours":4}`
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{
					{
						"message": map[string]any{
							"role":    "assistant",
							"content": "",
							"tool_calls": []map[string]any{
								{
									"id":   "call_1",
									"type": "function",
									"function": map[string]any{
										"name":      toolName,
										"arguments": argsJSON,
									},
								},
							},
						},
						"finish_reason": "tool_calls",
					},
				},
				"timings": map[string]any{
					"prompt_n":             48,
					"prompt_ms":            20.0,
					"prompt_per_second":    2400.0,
					"predicted_n":          24,
					"predicted_ms":         300.0,
					"predicted_per_second": 80.0,
				},
			})
			return
		}

		// JSON schema probes
		if strings.Contains(prompt, "create_task") {
			content := `{"action":"create_task","priority":"high","title":"Quarterly GPU benchmark report","tags":["hardware","local-ai"]}`
			if opts.breakJSONSchema {
				content = `not-valid-json`
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{"message": map[string]any{"role": "assistant", "content": content}}},
				"timings": map[string]any{"prompt_n": 40, "prompt_ms": 18.0, "prompt_per_second": 2200.0, "predicted_n": 32, "predicted_ms": 400.0, "predicted_per_second": 80.0},
			})
			return
		}
		if strings.Contains(prompt, "require_no_throttle") {
			content := "```json\n{\"filter\":{\"hardware_class\":\"apple_silicon_uma\",\"min_memory_gb\":32,\"require_no_throttle\":true}}\n```"
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{"message": map[string]any{"role": "assistant", "content": content}}},
				"timings": map[string]any{"prompt_n": 42, "prompt_ms": 19.0, "prompt_per_second": 2210.0, "predicted_n": 28, "predicted_ms": 350.0, "predicted_per_second": 80.0},
			})
			return
		}

		// Long-context KV probes
		if strings.Contains(prompt, "ANCHOR_VERIFICATION_CODE=KESTREL-4821") {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{"message": map[string]any{"role": "assistant", "content": `{"code":"KESTREL-4821"}`}}},
				"timings": map[string]any{"prompt_n": 64, "prompt_ms": 20.0, "prompt_per_second": 3200.0, "predicted_n": 10, "predicted_ms": 100.0, "predicted_per_second": 100.0},
			})
			return
		}
		if strings.Contains(prompt, "ANCHOR_VERIFICATION_CODE=FALCON-9037") {
			longDecode := opts.longCtxDecodeTokS
			if longDecode <= 0 {
				longDecode = 82.0
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{"message": map[string]any{"role": "assistant", "content": `{"code":"FALCON-9037"}`}}},
				"timings": map[string]any{"prompt_n": 1800, "prompt_ms": 600.0, "prompt_per_second": 3000.0, "predicted_n": 10, "predicted_ms": 120.0, "predicted_per_second": longDecode},
			})
			return
		}

		// Endurance windows
		if strings.Contains(prompt, "Sustained benchmark window") {
			mu.Lock()
			idx := enduranceCall
			enduranceCall++
			mu.Unlock()
			decode := 88.0
			if idx < len(opts.enduranceDecodeSeries) {
				decode = opts.enduranceDecodeSeries[idx]
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{{"message": map[string]any{"role": "assistant", "content": "Steady deterministic summary."}}},
				"timings": map[string]any{"prompt_n": 180, "prompt_ms": 100.0, "prompt_per_second": 1800.0, "predicted_n": 64, "predicted_ms": 727.0, "predicted_per_second": decode},
			})
			return
		}

		// Speed baseline
		speedDecode := opts.speedDecodeTokS
		if speedDecode <= 0 {
			speedDecode = 85.0
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{"role": "assistant", "content": "Concise benchmark summary output."}}},
			"timings": map[string]any{
				"prompt_n":             200,
				"prompt_ms":            95.0,
				"prompt_per_second":    2105.0,
				"predicted_n":          96,
				"predicted_ms":         1129.0,
				"predicted_per_second": speedDecode,
			},
		})
	}))
}

type fakeLLMOptions struct {
	speedDecodeTokS       float64
	enduranceDecodeSeries []float64
	longCtxDecodeTokS     float64
	breakJSONSchema       bool
	breakToolCall         bool
}

func appleSiliconTelemetrySnapshot(powerW, tempC float64, throttling bool) wire.SystemTelemetrySnapshot {
	return wire.SystemTelemetrySnapshot{
		ObservedAt: "2026-12-03T00:00:00Z",
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Platform:     "darwin",
			Arch:         "arm64",
			Hostname:     "alice-mbp.local", // Must never leak into benchmark report or submission
			ChipName:     "Apple M4 Max",
			OsLabel:      "macOS 15.6",
			GpuName:      "Apple M4 Max",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:          64 << 30,
				SystemRamTotalBytes: 64 << 30,
				ModelWeightsBytes:   5_200_000_000, // 5.2 GB
				FreeHeadroomBytes:   42 << 30,
			},
			Power: wire.SystemTelemetryPower{
				PackageW: floatPtr(powerW),
			},
			Thermal: wire.SystemTelemetryThermal{
				SocTempC:   floatPtr(tempC),
				Throttling: throttling,
			},
		},
	}
}

func TestRunnerFourAxisAllBadges(t *testing.T) {
	// Apple M4 Max theoretical BW = 546 GB/s. With 5.2 GB weights -> ceiling ~105 tok/s.
	// Decode 85 tok/s -> 442 GB/s effective -> ~81% BW efficiency (>= 75% => bandwidth_maximizer).
	// Power 38 W -> 85 / 38 = 2.24 tok/s/W (>= 1.5 => efficiency_king).
	// Endurance [85, 84.5, 84.0] no throttling -> stability > 95 (thermal_ironman).
	// Agent probe 100% JSON + 100% tool fidelity -> tool_precision_ace.
	srv := newFakeLLMServer(t, fakeLLMOptions{
		speedDecodeTokS:       85.0,
		enduranceDecodeSeries: []float64{85.0, 84.5, 84.0},
		longCtxDecodeTokS:     84.0,
	})
	defer srv.Close()

	sampler := &fakeTelemetrySampler{
		snapshots: []wire.SystemTelemetrySnapshot{
			appleSiliconTelemetrySnapshot(38.0, 62.0, false),
			appleSiliconTelemetrySnapshot(39.0, 64.0, false),
			appleSiliconTelemetrySnapshot(40.0, 66.0, false),
			appleSiliconTelemetrySnapshot(37.0, 67.0, false),
			appleSiliconTelemetrySnapshot(38.0, 68.0, false),
		},
	}

	fixedNow := time.Date(2026, 12, 3, 1, 0, 0, 0, time.UTC)
	runner := NewRunner(RunnerOptions{
		Telemetry: sampler,
		Now:       func() time.Time { return fixedNow },
	})

	report, err := runner.Run(context.Background(), RunConfig{
		EndpointURL:             srv.URL + "/v1",
		ModelID:                 "qwen2.5-coder-7b-instruct",
		Quant:                   "Q4_K_M",
		Engine:                  "mlx",
		ContextWindow:           32768,
		Slots:                   2,
		KVQuant:                 "q8_0",
		SpeedPromptWords:        40,
		EnduranceWindows:        3,
		LongContextPaddingWords: 120,
	})
	if err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if report.Speed.DecodeTokS != 85.0 {
		t.Fatalf("DecodeTokS = %v, want 85.0", report.Speed.DecodeTokS)
	}
	if report.Speed.TheoreticalBandwidthGBs == nil || *report.Speed.TheoreticalBandwidthGBs != 546.0 {
		t.Fatalf("TheoreticalBandwidthGBs = %v, want 546.0", report.Speed.TheoreticalBandwidthGBs)
	}
	if report.Speed.BandwidthEfficiencyPct == nil || *report.Speed.BandwidthEfficiencyPct < 75.0 {
		t.Fatalf("BandwidthEfficiencyPct = %v, want >= 75.0", report.Speed.BandwidthEfficiencyPct)
	}
	if report.Efficiency.ToksPerWatt == nil || *report.Efficiency.ToksPerWatt < 2.0 {
		t.Fatalf("ToksPerWatt = %v, want >= 2.0", report.Efficiency.ToksPerWatt)
	}
	if report.Endurance.ThermalThrottled {
		t.Fatalf("ThermalThrottled = true, want false")
	}
	if report.Endurance.StabilityScore < 95.0 {
		t.Fatalf("StabilityScore = %v, want >= 95.0", report.Endurance.StabilityScore)
	}
	if report.AgentProbe.JSONSchemaCompliancePct != 100 || report.AgentProbe.ToolCallFidelityPct != 100 {
		t.Fatalf("AgentProbe JSON=%v Tool=%v, want 100/100", report.AgentProbe.JSONSchemaCompliancePct, report.AgentProbe.ToolCallFidelityPct)
	}
	if report.AgentProbe.LongContextDegradationRatio != 0.84 {
		t.Fatalf("LongContextDegradationRatio = %v, want 0.84", report.AgentProbe.LongContextDegradationRatio)
	}
	if report.Bottleneck.Kind != "memory_bw_bound" {
		t.Fatalf("Bottleneck.Kind = %q, want memory_bw_bound", report.Bottleneck.Kind)
	}
	for _, wantBadge := range []Badge{
		BadgeBandwidthMaximizer,
		BadgeEfficiencyKing,
		BadgeThermalIronman,
		BadgeToolPrecisionAce,
	} {
		if !slices.Contains(report.Badges, wantBadge) {
			t.Errorf("missing expected badge %q in %v", wantBadge, report.Badges)
		}
	}

	// Ensure hostname was never copied into the report JSON.
	rawReport, _ := json.Marshal(report)
	if strings.Contains(string(rawReport), "alice-mbp") {
		t.Fatalf("hostname leaked into report JSON: %s", string(rawReport))
	}
}

func TestRunnerThermalThrottleAndDegradedAgentProbe(t *testing.T) {
	srv := newFakeLLMServer(t, fakeLLMOptions{
		speedDecodeTokS:       60.0,
		enduranceDecodeSeries: []float64{60.0, 48.0, 36.0},
		longCtxDecodeTokS:     45.0,
		breakJSONSchema:       true,
		breakToolCall:         true,
	})
	defer srv.Close()

	sampler := &fakeTelemetrySampler{
		snapshots: []wire.SystemTelemetrySnapshot{
			appleSiliconTelemetrySnapshot(0, 72.0, false), // Missing power sensor
			appleSiliconTelemetrySnapshot(0, 78.0, false),
			appleSiliconTelemetrySnapshot(0, 88.0, false),
			appleSiliconTelemetrySnapshot(0, 97.0, true), // Thermal throttling triggered
			appleSiliconTelemetrySnapshot(0, 99.0, true),
		},
	}

	runner := NewRunner(RunnerOptions{Telemetry: sampler})
	report, err := runner.Run(context.Background(), RunConfig{
		EndpointURL:             srv.URL + "/v1",
		ModelID:                 "llama-3.1-8b",
		Quant:                   "Q4_K_M",
		EnduranceWindows:        3,
		LongContextPaddingWords: 80,
	})
	if err != nil {
		t.Fatalf("Run() error = %v", err)
	}
	if !report.Endurance.ThermalThrottled {
		t.Fatalf("expected ThermalThrottled=true")
	}
	if report.Endurance.ThroughputRetentionPct != 60.0 {
		t.Fatalf("ThroughputRetentionPct = %v, want 60.0", report.Endurance.ThroughputRetentionPct)
	}
	if report.Bottleneck.Kind != "thermal_throttled" {
		t.Fatalf("Bottleneck.Kind = %q, want thermal_throttled", report.Bottleneck.Kind)
	}
	if report.Efficiency.PowerSource != "unavailable" || report.Efficiency.ToksPerWatt != nil {
		t.Fatalf("expected unavailable power source, got %+v", report.Efficiency)
	}
	if report.AgentProbe.JSONSchemaCompliancePct >= 100 || report.AgentProbe.ToolCallFidelityPct >= 100 {
		t.Fatalf("expected degraded agent probe scores, got %+v", report.AgentProbe)
	}
	if slices.Contains(report.Badges, BadgeThermalIronman) || slices.Contains(report.Badges, BadgeToolPrecisionAce) {
		t.Fatalf("unexpected badges awarded under throttling/degradation: %v", report.Badges)
	}
}

func TestParseLoopbackEndpointRejectsRemoteHosts(t *testing.T) {
	badURLs := []string{
		"",
		"http://192.168.1.50:8080/v1",
		"https://api.openai.com/v1",
		"ftp://127.0.0.1:8080/v1",
		"http://user:pass@127.0.0.1:8080/v1",
	}
	for _, raw := range badURLs {
		if _, err := ParseLoopbackEndpoint(raw); !errors.Is(err, ErrInvalidLoopbackURL) {
			t.Errorf("ParseLoopbackEndpoint(%q) err = %v, want ErrInvalidLoopbackURL", raw, err)
		}
	}
	for _, okURL := range []string{"http://127.0.0.1:11434/v1/", "http://localhost:8080/v1", "http://[::1]:8080/v1"} {
		if _, err := ParseLoopbackEndpoint(okURL); err != nil {
			t.Errorf("ParseLoopbackEndpoint(%q) unexpected error: %v", okURL, err)
		}
	}
}

func TestBuildAnonymizedSubmissionOptInAndPIIProtection(t *testing.T) {
	report := Report{
		SchemaVersion: ReportSchemaVersion,
		MeasuredAt:    "2026-12-03T01:00:00Z",
		ModelID:       "qwen2.5-coder-7b",
		Quant:         "Q4_K_M",
		Engine:        "llama.cpp",
		ContextWindow: 16384,
		Slots:         2,
		Hardware: HardwareProfile{
			HardwareClass: HardwareClassNVIDIADiscrete,
			Architecture:  "discrete",
			Platform:      "linux",
			Arch:          "amd64",
			GPUModel:      "NVIDIA GeForce RTX 4090",
			MemoryTotalGB: 64,
			VRAMTotalGB:   24,
		},
		Speed:      SpeedResult{PrefillTokS: 2400, DecodeTokS: 138.4, TTFTMs: 42.1, BandwidthEfficiencyPct: floatPtr(78.5)},
		Efficiency: EfficiencyResult{ToksPerWatt: floatPtr(0.42), AveragePowerW: floatPtr(330.0), PowerSource: "gpu"},
		Endurance:  EnduranceResult{StabilityScore: 96.5, ThroughputRetentionPct: 98.0, ThermalThrottled: false},
		AgentProbe: AgentProbeResult{JSONSchemaCompliancePct: 100, ToolCallFidelityPct: 100, LongContextDegradationRatio: 0.91, CompositeScore: 98.2},
		Bottleneck: wire.SystemTelemetryBottleneck{Kind: "memory_bw_bound"},
	}

	if _, err := BuildAnonymizedSubmission(report, SubmissionOptions{OptIn: false}); !errors.Is(err, ErrOptInRequired) {
		t.Fatalf("expected ErrOptInRequired, got %v", err)
	}

	sub1, err := BuildAnonymizedSubmission(report, SubmissionOptions{OptIn: true})
	if err != nil {
		t.Fatalf("BuildAnonymizedSubmission error = %v", err)
	}
	sub2, err := BuildAnonymizedSubmission(report, SubmissionOptions{OptIn: true})
	if err != nil {
		t.Fatalf("BuildAnonymizedSubmission second call error = %v", err)
	}
	if sub1.HardwareFingerprint != sub2.HardwareFingerprint {
		t.Fatalf("expected deterministic hardware fingerprint: %q vs %q", sub1.HardwareFingerprint, sub2.HardwareFingerprint)
	}
	if sub1.IntegrityDigest != sub2.IntegrityDigest || !strings.HasPrefix(sub1.IntegrityDigest, "sha256:") {
		t.Fatalf("unexpected integrity digest: %q", sub1.IntegrityDigest)
	}

	signed, err := BuildAnonymizedSubmission(report, SubmissionOptions{OptIn: true, SigningKey: []byte("bench-secret")})
	if err != nil || !strings.HasPrefix(signed.IntegrityDigest, "hmac-sha256:") {
		t.Fatalf("expected hmac-sha256 digest, got %q (err=%v)", signed.IntegrityDigest, err)
	}

	// Direct PII validation must reject leaks.
	leaky := sub1
	leaky.ModelID = "custom-model /Users/alice/secret.gguf"
	if err := ValidateAnonymizedSubmission(leaky); !errors.Is(err, ErrPIIViolation) {
		t.Fatalf("expected ErrPIIViolation for unix path, got %v", err)
	}
	leakyIP := sub1
	leakyIP.GPUModel = "RTX 4090 10.0.0.42"
	if err := ValidateAnonymizedSubmission(leakyIP); !errors.Is(err, ErrPIIViolation) {
		t.Fatalf("expected ErrPIIViolation for IPv4, got %v", err)
	}
}

func TestPeerRecommenderDiskPersistenceAndMatching(t *testing.T) {
	cacheDir := t.TempDir()
	now := func() time.Time { return time.Date(2026, 12, 3, 2, 0, 0, 0, time.UTC) }
	rec := NewPeerRecommender(cacheDir, now)

	samples := []PeerSample{
		{
			HardwareClass:       HardwareClassAppleSiliconUMA,
			GPUModel:            "Apple M4 Max",
			MemoryTotalGB:       64,
			ModelID:             "qwen2.5-coder-7b",
			Quant:               "Q4_K_M",
			Engine:              "mlx",
			Slots:               2,
			ContextWindow:       32768,
			KVQuant:             "q8_0",
			DecodeTokS:          80.0,
			AgentCompositeScore: 90.0,
		},
		{
			HardwareClass:       HardwareClassAppleSiliconUMA,
			GPUModel:            "Apple M4 Max",
			MemoryTotalGB:       64,
			ModelID:             "qwen2.5-coder-7b",
			Quant:               "Q6_K",
			Engine:              "mlx",
			Slots:               4,
			ContextWindow:       65536,
			KVQuant:             "f16",
			DecodeTokS:          92.0,
			AgentCompositeScore: 98.0,
		},
		{
			HardwareClass:       HardwareClassAppleSiliconUMA,
			GPUModel:            "Apple M4 Max",
			MemoryTotalGB:       64,
			ModelID:             "qwen2.5-coder-7b",
			Quant:               "Q4_K_M",
			Engine:              "llama.cpp",
			Slots:               2,
			ContextWindow:       16384,
			DecodeTokS:          70.0,
			AgentCompositeScore: 88.0,
		},
	}
	if err := rec.ReplaceSamples(samples); err != nil {
		t.Fatalf("ReplaceSamples error = %v", err)
	}

	// Reload from disk in a fresh instance to verify atomic cache persistence.
	reloaded := NewPeerRecommender(cacheDir, now)
	hw := HardwareProfile{
		HardwareClass:    HardwareClassAppleSiliconUMA,
		GPUModel:         "Apple M4 Max",
		MemoryTotalGB:    64,
		TheoreticalBWGbS: floatPtr(546.0),
	}
	out := reloaded.Recommend(hw, "qwen2.5-coder-7b", 85.0)
	if out.MatchScope != "exact_gpu" {
		t.Fatalf("MatchScope = %q, want exact_gpu", out.MatchScope)
	}
	if out.SampleCount != 3 {
		t.Fatalf("SampleCount = %d, want 3", out.SampleCount)
	}
	if out.MedianDecodeTokS != 80.0 {
		t.Fatalf("MedianDecodeTokS = %v, want 80.0", out.MedianDecodeTokS)
	}
	if out.BestQuant != "Q6_K" || out.RecommendedSlots != 4 || out.RecommendedContextWindow != 65536 {
		t.Fatalf("unexpected best peer recommendation: %+v", out)
	}
	if out.PercentileRank == nil || *out.PercentileRank < 60.0 || *out.PercentileRank > 70.0 {
		t.Fatalf("PercentileRank = %v, want ~66.7", out.PercentileRank)
	}

	// Unseen hardware falls back cleanly to bandwidth/memory heuristic.
	unknownHW := HardwareProfile{
		HardwareClass:    HardwareClassNVIDIADiscrete,
		GPUModel:         "RTX 5090",
		MemoryTotalGB:    64,
		VRAMTotalGB:      32,
		TheoreticalBWGbS: floatPtr(1792.0),
	}
	fallback := reloaded.Recommend(unknownHW, "qwen2.5-coder-7b", 0)
	if fallback.MatchScope != "fallback_heuristic" || fallback.MedianDecodeTokS <= 100 {
		t.Fatalf("unexpected fallback recommendation: %+v", fallback)
	}
}
