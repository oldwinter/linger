package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestTelemetryStreamDeltaStateTrimsHistoryAndEvents(t *testing.T) {
	state := &telemetryStreamDeltaState{}

	hist1 := []httpapi.SystemTelemetryHistorySample{
		{TimestampMs: 1000, DecodeTokS: 32, PrefillTokS: 200, MemoryUsedPct: 50, ActiveSlots: 1},
		{TimestampMs: 3000, DecodeTokS: 34, PrefillTokS: 210, MemoryUsedPct: 51, ActiveSlots: 1},
	}
	ev1 := []httpapi.SystemTelemetryEvent{
		{Id: "ev-1", TimestampMs: 2000, Kind: httpapi.SystemTelemetryEventKindSoftYield, Severity: httpapi.SystemTelemetryEventSeverityInfo, Subsystem: "multimodal", Summary: "soft yield"},
	}
	snap1 := httpapi.SystemTelemetrySnapshot{History: &hist1, Events: &ev1}
	state.apply(&snap1)

	if snap1.HistoryDelta == nil || *snap1.HistoryDelta {
		t.Fatalf("expected initial frame history_delta=false, got %v", snap1.HistoryDelta)
	}
	if len(*snap1.History) != 2 || len(*snap1.Events) != 1 {
		t.Fatalf("expected full initial history & events, got hist=%d ev=%d", len(*snap1.History), len(*snap1.Events))
	}

	// Second tick carries the prior 2 samples + 1 new sample, and the prior event + 1 new event.
	hist2 := append(append([]httpapi.SystemTelemetryHistorySample{}, hist1...),
		httpapi.SystemTelemetryHistorySample{TimestampMs: 5000, DecodeTokS: 36, PrefillTokS: 220, MemoryUsedPct: 52, ActiveSlots: 1},
	)
	ev2 := append(append([]httpapi.SystemTelemetryEvent{}, ev1...),
		httpapi.SystemTelemetryEvent{Id: "ev-2", TimestampMs: 4500, Kind: httpapi.SystemTelemetryEventKindThermalThrottle, Severity: httpapi.SystemTelemetryEventSeverityWarn, Subsystem: "telemetry", Summary: "throttled"},
	)
	snap2 := httpapi.SystemTelemetrySnapshot{History: &hist2, Events: &ev2}
	state.apply(&snap2)

	if snap2.HistoryDelta == nil || !*snap2.HistoryDelta {
		t.Fatalf("expected second frame history_delta=true, got %v", snap2.HistoryDelta)
	}
	if len(*snap2.History) != 1 || (*snap2.History)[0].TimestampMs != 5000 {
		t.Fatalf("expected only incremental history tick 5000, got %+v", *snap2.History)
	}
	if snap2.EventsDelta == nil || !*snap2.EventsDelta {
		t.Fatalf("expected second frame events_delta=true, got %v", snap2.EventsDelta)
	}
	if len(*snap2.Events) != 1 || (*snap2.Events)[0].Id != "ev-2" {
		t.Fatalf("expected only incremental event ev-2, got %+v", *snap2.Events)
	}
}

func TestLocalComputerPerfRollupBenchmarkAndHubSearchHandlers(t *testing.T) {
	var conflictBenchStart bool
	var rateLimitHub bool

	fakeNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		switch body.Action {
		case "local_perf_rollup":
			win, _ := body.Payload["window"].(string)
			days := 7
			if win == "30d" {
				days = 30
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"window":       win,
					"window_days":  days,
					"generated_at": "2026-12-12T12:00:00Z",
					"models": []map[string]any{
						{
							"model_id":          "qwen3-8b",
							"engine":            "omlx",
							"request_count":     10,
							"prompt_tokens":     4000,
							"completion_tokens": 1200,
							"cached_tokens":     2500,
							"decode_tok_s_avg":  46.2,
							"decode_tok_s_p50":  47.0,
							"decode_tok_s_p95":  51.4,
							"prefill_tok_s_avg": 580.0,
							"ttft_ms_p50":       165.0,
							"ttft_ms_p95":       240.0,
							"error_count":       0,
							"eviction_count":    1,
							"last_seen_day":     "2026-12-12",
						},
					},
				},
			})
		case "local_benchmark_start":
			if conflictBenchStart {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "LOCAL_BENCHMARK_ALREADY_RUNNING", "message": "already running"},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"run_id":       "bench-1",
					"state":        "running",
					"phase":        "starting",
					"progress_pct": 5,
					"model_id":     body.Payload["model_id"],
				},
			})
		case "local_benchmark_status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"run_id":       "bench-1",
					"state":        "running",
					"phase":        "speed",
					"progress_pct": 20,
					"model_id":     "qwen3-8b",
				},
			})
		case "local_benchmark_cancel":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"run_id":       "bench-1",
					"state":        "cancelled",
					"phase":        "cancelled",
					"progress_pct": 20,
				},
			})
		case "local_models_hub_search":
			if rateLimitHub {
				w.WriteHeader(http.StatusTooManyRequests)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "HUB_SEARCH_RATE_LIMITED", "message": "too many requests"},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"query":             body.Payload["query"],
					"hub":               body.Payload["hub"],
					"format":            body.Payload["format"],
					"platform":          "darwin",
					"arch":              "arm64",
					"supported_formats": []string{"omlx", "mlx", "gguf"},
					"memory_budget": map[string]any{
						"total_bytes":          int64(24 << 30),
						"system_reserve_bytes": int64(8 << 30),
						"safe_budget_bytes":    int64(15 << 30),
						"comfortable_bytes":    int64(12 << 30),
						"constrained_24gb":     true,
					},
					"results": []map[string]any{
						{
							"hub":                    "huggingface",
							"repo_id":                "mlx-community/Qwen3-8B-4bit",
							"url":                    "https://huggingface.co/mlx-community/Qwen3-8B-4bit",
							"title":                  "Qwen3-8B-4bit",
							"owner":                  "mlx-community",
							"format":                 "mlx",
							"compatible":             true,
							"estimated_memory_bytes": int64(5 << 30),
							"fit":                    "fits_comfortably",
							"quantization":           "4bit",
							"gated":                  false,
							"downloads":              9000,
							"likes":                  180,
						},
					},
					"warnings": []any{},
				},
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer fakeNode.Close()

	application := newLocalAiLabTestApp(fakeNode.URL, "secret-token")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_online": {
			ComputerID: "comp_online",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	runReq := func(method, target string, body any, actor string, handler gin.HandlerFunc) *httptest.ResponseRecorder {
		sess := spaceTestSession()
		if actor != "" {
			sess.HumanActorID = actor
		}
		c, w := localAiTestContextWithSession(method, target, body, gin.Params{
			{Key: "tenantId", Value: "tenant_space"},
			{Key: "computerId", Value: "comp_online"},
		}, sess)
		handler(c)
		return w
	}

	// 1. Perf rollup 30d.
	w := runReq(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/system-telemetry/perf-rollup?window=30d", nil, "actor_alice", application.getLocalComputerPerfRollup)
	if w.Code != http.StatusOK {
		t.Fatalf("perf-rollup status = %d, body=%s", w.Code, w.Body.String())
	}
	var rollupResp httpapi.LocalPerfRollupResponse
	if err := json.Unmarshal(w.Body.Bytes(), &rollupResp); err != nil || rollupResp.Window != httpapi.LocalPerfRollupWindow30d || len(rollupResp.Models) != 1 {
		t.Fatalf("unexpected perf-rollup response: err=%v body=%+v", err, rollupResp)
	}

	// Invalid window returns 400.
	w = runReq(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/system-telemetry/perf-rollup?window=90d", nil, "actor_alice", application.getLocalComputerPerfRollup)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid window, got %d", w.Code)
	}

	// 2. Benchmark start, conflict, status, cancel.
	w = runReq(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/local-benchmarks/runs", map[string]any{"model_id": "qwen3-8b", "opt_in_submission": true}, "actor_alice", application.startLocalComputerBenchmarkRun)
	if w.Code != http.StatusAccepted {
		t.Fatalf("benchmark start status = %d, body=%s", w.Code, w.Body.String())
	}

	conflictBenchStart = true
	w = runReq(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/local-benchmarks/runs", map[string]any{"model_id": "qwen3-8b"}, "actor_alice", application.startLocalComputerBenchmarkRun)
	if w.Code != http.StatusConflict {
		t.Fatalf("expected 409 single-flight conflict, got %d body=%s", w.Code, w.Body.String())
	}
	conflictBenchStart = false

	w = runReq(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/local-benchmarks/runs/current", nil, "actor_alice", application.getLocalComputerBenchmarkRun)
	if w.Code != http.StatusOK {
		t.Fatalf("benchmark current status = %d, body=%s", w.Code, w.Body.String())
	}

	w = runReq(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/local-benchmarks/runs/cancel", map[string]any{"run_id": "bench-1"}, "actor_alice", application.cancelLocalComputerBenchmarkRun)
	if w.Code != http.StatusOK {
		t.Fatalf("benchmark cancel status = %d, body=%s", w.Code, w.Body.String())
	}

	// Non-owner blocked.
	w = runReq(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/local-benchmarks/runs", map[string]any{"model_id": "qwen3-8b"}, "actor_bob", application.startLocalComputerBenchmarkRun)
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-owner, got %d", w.Code)
	}

	// 3. Hub search success, invalid hub 400, rate-limit 429, non-owner 403.
	w = runReq(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/local-models/hub-search?q=qwen3&hub=huggingface&format=mlx&limit=10", nil, "actor_alice", application.searchLocalModelsHub)
	if w.Code != http.StatusOK {
		t.Fatalf("hub search status = %d, body=%s", w.Code, w.Body.String())
	}
	var hubResp httpapi.LocalModelsHubSearchResponse
	if err := json.Unmarshal(w.Body.Bytes(), &hubResp); err != nil || len(hubResp.Results) != 1 || hubResp.MemoryBudget == nil || !hubResp.MemoryBudget.Constrained24gb {
		t.Fatalf("unexpected hub search resp: err=%v resp=%+v", err, hubResp)
	}

	w = runReq(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/local-models/hub-search?hub=invalid", nil, "actor_alice", application.searchLocalModelsHub)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid hub, got %d", w.Code)
	}

	rateLimitHub = true
	w = runReq(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/local-models/hub-search?q=qwen3", nil, "actor_alice", application.searchLocalModelsHub)
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on rate limited hub search, got %d body=%s", w.Code, w.Body.String())
	}
	rateLimitHub = false

	w = runReq(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/local-models/hub-search?q=qwen3", nil, "actor_bob", application.searchLocalModelsHub)
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-owner hub search, got %d", w.Code)
	}
}
