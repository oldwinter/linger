package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/benchmark"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type stubRollupProvider struct {
	summary telemetry.PerfRollupSummary
}

func (s stubRollupProvider) PerfRollupSummary(windowDays int) (telemetry.PerfRollupSummary, error) {
	out := s.summary
	out.WindowDays = windowDays
	if windowDays == 30 {
		out.Window = "30d"
	} else {
		out.Window = "7d"
	}
	return out, nil
}

type stubTelemetryProvider struct {
	snap wire.SystemTelemetrySnapshot
}

func (s stubTelemetryProvider) Sample(_ context.Context) (wire.SystemTelemetrySnapshot, error) {
	return s.snap, nil
}

func TestLocalAiControlP2BenchmarkAndRollupAndHubSearch(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{
					"message":       map[string]any{"role": "assistant", "content": `{"status":"ok","items":["a"],"total":1}`},
					"finish_reason": "stop",
				},
			},
			"usage": map[string]any{"prompt_tokens": 64, "completion_tokens": 32, "total_tokens": 96},
			"timings": map[string]any{
				"prompt_n": 64, "prompt_ms": 100.0, "prompt_per_second": 640.0,
				"predicted_n": 32, "predicted_ms": 800.0, "predicted_per_second": 40.0,
			},
		})
	}))
	defer srv.Close()

	ctrl := NewLocalAiController("comp-p2")
	defer ctrl.CloseBenchmark()

	// 1. Perf rollup action (7d & 30d).
	avgDecode := 42.5
	ctrl.SetPerfRollupProvider(stubRollupProvider{
		summary: telemetry.PerfRollupSummary{
			GeneratedAt: "2026-12-12T12:00:00Z",
			Models: []telemetry.ModelPerfRollup{
				{ModelID: "qwen3-8b", Engine: "omlx", RequestCount: 12, DecodeTokSAvg: &avgDecode},
			},
		},
	})
	rollupRes, err := ctrl.ExecuteContext(context.Background(), "local_perf_rollup", json.RawMessage(`{"window":"30d"}`))
	if err != nil {
		t.Fatalf("local_perf_rollup: %v", err)
	}
	if rollupRes["window"] != "30d" {
		t.Fatalf("expected 30d window, got %v", rollupRes["window"])
	}

	// 2. Benchmark start refuses when model is not loaded.
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return &wire.LocalModelsSnapshot{
			Available: true,
			Host:      &wire.LocalModelHost{Platform: "darwin", Arch: "arm64", RamTotalBytes: 24 << 30},
			Models: []wire.LocalModel{
				{ID: "idle-model", Name: "Idle Model", Engine: "omlx", State: "idle"},
				{
					ID:            "loaded-model",
					Name:          "Loaded Model",
					Engine:        "omlx",
					Quant:         "MLX-4bit",
					State:         "loaded",
					MemoryBytes:   6 << 30,
					ContextTokens: 32768,
					Endpoint:      &wire.LocalModelEndpoint{BaseURL: srv.URL},
				},
			},
		}
	})

	_, err = ctrl.ExecuteContext(context.Background(), "local_benchmark_start", json.RawMessage(`{"model_id":"idle-model"}`))
	var benchErr *benchmark.ManagerError
	if !errors.As(err, &benchErr) || benchErr.Code != benchmark.ErrorCodeModelNotLoaded {
		t.Fatalf("expected MODEL_NOT_LOADED, got %v", err)
	}

	// Critical memory pressure guard refuses benchmark start.
	ctrl.SetSystemTelemetry(stubTelemetryProvider{
		snap: wire.SystemTelemetrySnapshot{
			Hardware: wire.SystemTelemetryHardware{
				Memory: wire.SystemTelemetryMemory{MemoryPressure: "critical"},
			},
		},
	})
	_, err = ctrl.ExecuteContext(context.Background(), "local_benchmark_start", json.RawMessage(`{"model_id":"loaded-model"}`))
	if !errors.As(err, &benchErr) || benchErr.Code != benchmark.ErrorCodeMemoryPressure {
		t.Fatalf("expected MEMORY_PRESSURE, got %v", err)
	}

	// Normal pressure allows benchmark start and status polling.
	ctrl.SetSystemTelemetry(stubTelemetryProvider{
		snap: wire.SystemTelemetrySnapshot{
			Hardware: wire.SystemTelemetryHardware{
				Architecture: "uma",
				Platform:     "darwin",
				Arch:         "arm64",
				ChipName:     "Apple M4 Pro",
				GpuName:      "Apple M4 Pro",
				Memory:       wire.SystemTelemetryMemory{MemoryPressure: "normal", SystemRamTotalBytes: 24 << 30, TotalBytes: 24 << 30},
			},
		},
	})
	startRes, err := ctrl.ExecuteContext(context.Background(), "local_benchmark_start", json.RawMessage(`{"model_id":"loaded-model","endurance_windows":1,"opt_in_submission":true}`))
	if err != nil {
		t.Fatalf("local_benchmark_start: %v", err)
	}
	if startRes["state"] != "running" {
		t.Fatalf("expected running state, got %v", startRes["state"])
	}

	// Wait for completion via local_benchmark_status.
	deadline := time.Now().Add(5 * time.Second)
	completed := false
	for time.Now().Before(deadline) {
		st, err := ctrl.ExecuteContext(context.Background(), "local_benchmark_status", nil)
		if err != nil {
			t.Fatalf("local_benchmark_status: %v", err)
		}
		if st["state"] == "completed" {
			completed = true
			if st["report"] == nil {
				t.Fatalf("expected report in completed status: %+v", st)
			}
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !completed {
		t.Fatalf("timed out waiting for local_benchmark_status completion")
	}

	// 3. Community Hub Search RPC.
	ctrl.SetHubSearcher(func(_ context.Context, req localmodels.CustomHubSearchRequest) (localmodels.CustomHubSearchResponse, error) {
		if req.Query != "qwen3" || req.Hub != "huggingface" || req.TotalMemoryBytes != 24<<30 || !req.OMLXAvailable {
			t.Fatalf("unexpected hub search req: %+v", req)
		}
		return localmodels.CustomHubSearchResponse{
			Schema:           localmodels.CustomHubSearchSchema,
			OK:               true,
			Query:            req.Query,
			Hub:              req.Hub,
			Format:           req.Format,
			Platform:         req.Platform,
			Arch:             req.Arch,
			SupportedFormats: []string{"omlx", "mlx", "gguf"},
			MemoryBudget: &localmodels.HubSearchMemoryBudget{
				TotalBytes:         24 << 30,
				SystemReserveBytes: 8 << 30,
				SafeBudgetBytes:    15 << 30,
				ComfortableBytes:   12 << 30,
				Constrained24GB:    true,
			},
			Results: []localmodels.CustomHubSearchResult{
				{
					Hub:                  "huggingface",
					RepoID:               "mlx-community/Qwen3-8B-4bit",
					URL:                  "https://huggingface.co/mlx-community/Qwen3-8B-4bit",
					Title:                "Qwen3-8B-4bit",
					Owner:                "mlx-community",
					Format:               "mlx",
					Compatible:           true,
					EstimatedMemoryBytes: 5 << 30,
					Fit:                  localmodels.HubFitFitsComfortably,
					Quantization:         "4bit",
					Downloads:            12345,
					Likes:                210,
				},
			},
			Warnings: []localmodels.CustomHubSearchWarning{},
		}, nil
	})

	hubRes, err := ctrl.ExecuteContext(context.Background(), "local_models_hub_search", json.RawMessage(`{"query":"qwen3","hub":"huggingface","format":"mlx","limit":10}`))
	if err != nil {
		t.Fatalf("local_models_hub_search: %v", err)
	}
	results, ok := hubRes["results"].([]any)
	if !ok || len(results) != 1 {
		t.Fatalf("expected 1 hub search result, got %+v", hubRes)
	}
}

func TestLocalAiControllerAirlockHotSkipEmitsIncidentEvent(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	collector := telemetry.NewCollector(telemetry.Options{
		PerfRollupPath: filepath.Join(dir, "perf.sqlite"),
	})
	defer collector.Close()

	ctrl := NewLocalAiController("comp-airlock-skip")
	ctrl.SetOnIncidentEvent(collector.RecordEvent)
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{}}
	})
	_, _ = ctrl.l2Classifier.Classify(context.Background(), "Check whether this contains secrets.")

	snap, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("Sample: %v", err)
	}
	found := false
	for _, ev := range snap.Events {
		if ev.Kind == telemetry.EventKindAirlockHotSkip {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected airlock_hot_skip event in snapshot, got %+v", snap.Events)
	}
}
