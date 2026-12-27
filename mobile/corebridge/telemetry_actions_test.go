package corebridge

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestRoomsContextTelemetryDecodingAndSideChat(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedOpsRuntime(t)
	var seenSideChat string
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_42/context-telemetry" {
			seenSideChat = r.URL.Query().Get("side_chat_id")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"room_id": "room_42",
				"items": [
					{
						"agent_actor_id": "act_pi",
						"agent_display_name": "Scout",
						"runtime_type": "pi",
						"model": "localmodels/qwen3-14b:Q4_K_M",
						"link": "omlx",
						"availability": "exact",
						"context_window": 32768,
						"compaction_threshold_tokens": 26214,
						"last_usage": {
							"input": 4200,
							"cache_read": 16800,
							"cache_write": 1100,
							"output": 950,
							"reasoning": 350,
							"context_used_tokens": 23400,
							"occupancy_pct": 71.4,
							"cache_hit_pct": 80.0,
							"kv_hit_ratio": 0.42,
							"cumulative_kv_hit_ratio": 0.65,
							"kv_degraded_reason": "prefix_eviction"
						},
						"session_usage": {
							"input": 12000,
							"cache_read": 64000,
							"cache_write": 3000,
							"output": 4100,
							"reasoning": 900,
							"total_tokens": 84000,
							"run_count": 4
						},
						"compaction_count": 2,
						"instruction_tier": "compact",
						"is_local": true
					},
					{
						"agent_actor_id": "act_stale",
						"agent_display_name": "Stale Agent",
						"runtime_type": "pi",
						"availability": "stale_post_compaction",
						"context_window": 200000,
						"compaction_count": 1,
						"instruction_tier": "minimal",
						"is_local": false
					},
					{
						"agent_actor_id": "act_byor",
						"agent_display_name": "BYOR Agent",
						"runtime_type": "claude",
						"availability": "unavailable",
						"compaction_count": 0,
						"instruction_tier": "full",
						"is_local": false
					}
				]
			}`))
			return true
		}
		return false
	})

	resp, rawData, err := dispatchOpsJSON(t, rt, "rooms.contextTelemetry", map[string]any{
		"room_id":      "room_42",
		"side_chat_id": "sc_9",
	})
	if err != nil || !resp.OK {
		t.Fatalf("rooms.contextTelemetry failed: err=%v resp=%+v", err, resp)
	}
	if seenSideChat != "sc_9" {
		t.Fatalf("expected side_chat_id=sc_9 forwarded, got %q", seenSideChat)
	}
	var dto RoomContextTelemetryDTO
	if err := json.Unmarshal(rawData, &dto); err != nil {
		t.Fatalf("unmarshal RoomContextTelemetryDTO: %v", err)
	}
	if !dto.Supported || dto.RoomID != "room_42" || dto.SideChatID != "sc_9" {
		t.Fatalf("unexpected header fields: %+v", dto)
	}
	if len(dto.Items) != 3 {
		t.Fatalf("expected 3 items, got %d", len(dto.Items))
	}
	first := dto.Items[0]
	if first.Availability != "exact" || !first.IsLocal || first.InstructionTier != "compact" || first.CompactionCount != 2 {
		t.Fatalf("unexpected first item: %+v", first)
	}
	if first.ContextWindow == nil || *first.ContextWindow != 32768 || first.CompactionThresholdTokens == nil || *first.CompactionThresholdTokens != 26214 {
		t.Fatalf("unexpected window/threshold: %+v", first)
	}
	if first.LastUsage == nil || first.LastUsage.ContextUsedTokens != 23400 || first.LastUsage.KvDegradedReason == nil || *first.LastUsage.KvDegradedReason != "prefix_eviction" {
		t.Fatalf("unexpected last_usage: %+v", first.LastUsage)
	}
	if dto.Items[1].Availability != "stale_post_compaction" || dto.Items[2].Availability != "unavailable" {
		t.Fatalf("expected stale_post_compaction and unavailable items, got %+v", dto.Items)
	}
}

func TestRoomsContextTelemetryGraceful404And403Fallback(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name   string
		status int
	}{
		{name: "older_server_404", status: http.StatusNotFound},
		{name: "gateway_allowlist_403", status: http.StatusForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rt, srv := startConnectedOpsRuntime(t)
			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_legacy/context-telemetry" {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.status)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"endpoint unavailable"}}`))
					return true
				}
				return false
			})
			resp, rawData, err := dispatchOpsJSON(t, rt, "rooms.contextTelemetry", map[string]any{
				"room_id": "room_legacy",
			})
			if err != nil || !resp.OK {
				t.Fatalf("expected graceful fallback, got err=%v resp=%+v", err, resp)
			}
			var dto RoomContextTelemetryDTO
			if err := json.Unmarshal(rawData, &dto); err != nil {
				t.Fatalf("unmarshal fallback dto: %v", err)
			}
			if dto.Supported {
				t.Fatalf("expected supported=false on HTTP %d", tc.status)
			}
			if len(dto.Items) != 0 {
				t.Fatalf("expected empty items slice, got %+v", dto.Items)
			}
		})
	}
}

func TestOpsTelemetrySystemAndUsageSummaryAndComputeEnrichment(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedOpsRuntime(t)
	ten := srv.TenantID
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+ten+"/local-computers":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[{"computer_id":"comp_mac","display_name":"Studio Mac","status":"online"}]}`))
			return true
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+ten+"/local-computers/comp_mac/local-models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"available": true,
				"computer": {"computer_id":"comp_mac","display_name":"Studio Mac","status":"online"},
				"pools": [{"id":"uma","kind":"unified","label":"Unified Memory","total_bytes":34359738368,"used_bytes":17179869184}],
				"models": [{
					"model": {
						"id": "qwen3-30b-a3b:Q4_K_M",
						"name": "Qwen3 30B-A3B",
						"description": "MoE local model",
						"quant": "Q4_K_M",
						"fit": "comfortable",
						"state": "loaded",
						"context_tokens": 32768,
						"download_bytes": 18000000000,
						"memory_bytes": 19327352832,
						"engine": "omlx",
						"architecture": "moe",
						"active_parameters": "3B",
						"bits_per_weight": 4.5,
						"quant_method": "k-quant",
						"quant_fidelity": "high",
						"capabilities": ["vision","tool_use","reasoning","coding","multilingual"],
						"prompt_tokens_per_second": 540.5,
						"tokens_per_second": 68.2,
						"quality_score": 91,
						"degraded": true,
						"requested_posture": {"context_tokens": 65536, "slots": 4, "kv_cache_quant": "q8_0"},
						"effective_posture": {"context_tokens": 32768, "slots": 2, "kv_cache_quant": "q4_0"},
						"degradation_reason": "stepped_down_context_for_headroom",
						"availability": {"downloadable": true}
					},
					"used_by": [{"agent_id":"act_1","name":"Scout"},{"agent_id":"act_2","name":"Builder"}]
				}]
			}`))
			return true
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+ten+"/local-computers/comp_mac/model-source":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"computer_id":"comp_mac","online":true,"viewer_is_owner":true,
				"status":{"mode":"local","runtime":"pi","runtime_model":"localmodels/qwen3-30b-a3b:Q4_K_M","byok":{"configured":false,"key_saved":false}}
			}`))
			return true
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+ten+"/local-computers/comp_mac/system-telemetry":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"computer_id": "comp_mac",
				"display_name": "Studio Mac",
				"online": true,
				"supported": true,
				"viewer_is_owner": true,
				"telemetry": {
					"observed_at": "2026-12-12T10:00:00Z",
					"hardware": {
						"hostname": "studio-mac.local",
						"platform": "darwin",
						"arch": "arm64",
						"architecture": "unified",
						"os_label": "macOS 15.4",
						"chip_name": "Apple M3 Max",
						"cpu": {"total_cores": 14},
						"gpu": {"util_pct": 55.0},
						"memory": {
							"total_bytes": 34359738368,
							"used_bytes": 21474836480,
							"recommended_working_set_bytes": 25769803776,
							"free_headroom_bytes": 12884901888,
							"active_apps_bytes": 3221225472,
							"model_weights_bytes": 10737418240,
							"kv_cache_bytes": 2147483648,
							"compute_buffer_bytes": 536870912,
							"pinned_retrieval_bytes": 1073741824,
							"multimodal_bytes": 536870912,
							"voice_bytes": 402653184,
							"os_wired_bytes": 2147483648,
							"compressed_bytes": 671088640,
							"system_ram_total_bytes": 34359738368,
							"system_ram_used_bytes": 21474836480,
							"system_ram_available_bytes": 12884901888,
							"memory_pressure": "nominal"
						},
						"thermal": {"throttling": false},
						"power": {},
						"disk": {},
						"bandwidth": {"effective_decode_gb_s": 310.5, "theoretical_gb_s": 400.0}
					},
					"inference": {
						"active_requests_count": 1,
						"queued_requests_count": 0,
						"active_slots": 1,
						"total_slots": 4,
						"decode_tok_s": 68.2,
						"prefill_tok_s": 540.5,
						"kv_cache_tokens_used": 14000,
						"kv_cache_tokens_capacity": 32768,
						"total_tokens_session": 90000,
						"bottleneck": {"kind": "memory_bandwidth", "severity": "nominal", "reason_code": "nominal"},
						"loaded_models": [{
							"id": "qwen3-30b-a3b:Q4_K_M",
							"name": "Qwen3 30B-A3B",
							"quant": "Q4_K_M",
							"engine": "omlx",
							"status": "running",
							"slots": 4,
							"active_slots": 1,
							"context_window": 32768,
							"vram_bytes": 10737418240,
							"hot_cache_used_bytes": 1610612736,
							"hot_cache_max_bytes": 2147483648,
							"paged_ssd_cache_used_bytes": 4294967296,
							"paged_ssd_cache_max_bytes": 17179869184,
							"cache_efficiency": 0.91,
							"ane_prefill_available": true,
							"native_kernel_active": true,
							"memory_guard_mode": "conservative",
							"memory_guard_gb": 24
						}]
					}
				}
			}`))
			return true
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/"+ten+"/usage-summary":
			rng := r.URL.Query().Get("range")
			if rng == "" {
				rng = "7d"
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"tenant_id": "` + ten + `",
				"range": "` + rng + `",
				"generated_at": "2026-12-12T10:00:00Z",
				"kpi": {
					"total_tokens": 2500000,
					"local_tokens": 1800000,
					"cloud_tokens": 700000,
					"cache_read_tokens": 1350000,
					"cache_hit_pct": 76.5,
					"compaction_count": 5,
					"total_runs": 80,
					"succeeded_runs": 77,
					"failed_runs": 2,
					"canceled_runs": 1,
					"estimated_cloud_cost_usd": 3.12,
					"local_savings_usd": 8.45
				},
				"daily": [],
				"by_agent": [],
				"by_model": [],
				"by_failure_code": []
			}`))
			return true
		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+ten+"/local-computers/comp_mac/model-source/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"url": "http://127.0.0.1:11434/v1/models",
				"detected_backend": "ollama",
				"models": [{
					"id": "qwen3:14b",
					"name": "Qwen3 14B",
					"state": "loaded",
					"loaded_context_window": 32768,
					"max_context_window": 131072,
					"quantization": "Q4_K_M",
					"architecture": "qwen3",
					"parameter_size": "14.8B",
					"vram_bytes": 9663676416,
					"capabilities": ["completion","tools","thinking"]
				}]
			}`))
			return true
		default:
			return false
		}
	})

	// 1. ops.compute.refresh enriches local_models, system_telemetry, and usage_summary.
	resp, rawData, err := dispatchOpsJSON(t, rt, "ops.compute.refresh", map[string]any{"computer_id": "comp_mac"})
	if err != nil || !resp.OK {
		t.Fatalf("ops.compute.refresh failed: err=%v resp=%+v", err, resp)
	}
	var snap OpsComputeSnapshotDTO
	if err := json.Unmarshal(rawData, &snap); err != nil {
		t.Fatalf("unmarshal OpsComputeSnapshotDTO: %v", err)
	}
	if snap.LocalModels == nil || len(snap.LocalModels.Models) != 1 {
		t.Fatalf("expected 1 local model, got %+v", snap.LocalModels)
	}
	m := snap.LocalModels.Models[0].Model
	if m.Architecture == nil || *m.Architecture != "moe" || m.ActiveParameters == nil || *m.ActiveParameters != "3B" {
		t.Fatalf("expected MoE 3B metadata, got %+v", m)
	}
	if m.BitsPerWeight == nil || *m.BitsPerWeight != 4.5 || m.QualityScore == nil || *m.QualityScore != 91 {
		t.Fatalf("expected bpw/quality score, got %+v", m)
	}
	if m.RequestedPosture == nil || m.RequestedPosture.ContextTokens != 65536 || m.EffectivePosture == nil || m.EffectivePosture.ContextTokens != 32768 {
		t.Fatalf("expected posture diff, got requested=%+v effective=%+v", m.RequestedPosture, m.EffectivePosture)
	}
	if m.PromptTokensPerSecond == nil || *m.PromptTokensPerSecond != 540.5 || m.TokensPerSecond == nil || *m.TokensPerSecond != 68.2 {
		t.Fatalf("expected prefill/decode tok/s, got prefill=%+v decode=%+v", m.PromptTokensPerSecond, m.TokensPerSecond)
	}
	if len(snap.LocalModels.Models[0].UsedBy) != 2 {
		t.Fatalf("expected 2 used_by users, got %+v", snap.LocalModels.Models[0].UsedBy)
	}

	if snap.SystemTelemetry == nil || snap.SystemTelemetry.Telemetry == nil {
		t.Fatalf("expected system_telemetry populated")
	}
	mem := snap.SystemTelemetry.Telemetry.Hardware.Memory
	if mem.PinnedRetrievalBytes == nil || *mem.PinnedRetrievalBytes != 1073741824 {
		t.Fatalf("expected pinned_retrieval_bytes decoded, got %+v", mem.PinnedRetrievalBytes)
	}
	if mem.MultimodalBytes == nil || mem.VoiceBytes == nil || mem.RecommendedWorkingSetBytes == nil {
		t.Fatalf("expected reconciled memory pools decoded, got %+v", mem)
	}
	loaded := snap.SystemTelemetry.Telemetry.Inference.LoadedModels
	if len(loaded) != 1 || loaded[0].CacheEfficiency == nil || *loaded[0].CacheEfficiency != 0.91 || loaded[0].PagedSsdCacheUsedBytes == nil {
		t.Fatalf("expected oMLX cache telemetry decoded, got %+v", loaded)
	}
	if snap.UsageSummary == nil || snap.UsageSummary.Kpi.LocalSavingsUsd != 8.45 || snap.UsageSummary.Kpi.CacheHitPct != 76.5 {
		t.Fatalf("expected usage_summary populated, got %+v", snap.UsageSummary)
	}

	// 2. ops.telemetry.usageSummary direct action with 30d range + invalid range check.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.telemetry.usageSummary", map[string]any{"range": "30d"})
	if err != nil || !resp.OK {
		t.Fatalf("ops.telemetry.usageSummary failed: err=%v resp=%+v", err, resp)
	}
	var usageDTO TenantUsageSummaryDTO
	if err := json.Unmarshal(rawData, &usageDTO); err != nil {
		t.Fatalf("unmarshal TenantUsageSummaryDTO: %v", err)
	}
	if !usageDTO.Supported || usageDTO.Range != "30d" || usageDTO.Summary == nil {
		t.Fatalf("unexpected usageDTO: %+v", usageDTO)
	}
	badResp, _, _ := dispatchOpsJSON(t, rt, "ops.telemetry.usageSummary", map[string]any{"range": "99d"})
	if badResp.OK || badResp.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for 99d range, got %+v", badResp)
	}

	// 3. ops.modelSource.byokModels preserves detected_backend and native Ollama metadata.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.modelSource.byokModels", map[string]any{
		"computer_id": "comp_mac",
		"byok": map[string]any{
			"base_url": "http://127.0.0.1:11434",
			"path":     "/v1",
			"endpoint": "/chat/completions",
			"protocol": "openai-chat",
		},
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.modelSource.byokModels failed: err=%v resp=%+v", err, resp)
	}
	var byokDTO OpsByokModelsDTO
	if err := json.Unmarshal(rawData, &byokDTO); err != nil {
		t.Fatalf("unmarshal OpsByokModelsDTO: %v", err)
	}
	if byokDTO.DetectedBackend == nil || *byokDTO.DetectedBackend != "ollama" {
		t.Fatalf("expected detected_backend=ollama, got %+v", byokDTO.DetectedBackend)
	}
	if len(byokDTO.Models) != 1 || byokDTO.Models[0].State == nil || *byokDTO.Models[0].State != "loaded" {
		t.Fatalf("expected enriched BYOK model metadata, got %+v", byokDTO.Models)
	}
}

func TestRunUsageAndUsageUpdatedEventBackwardCompatibility(t *testing.T) {
	t.Parallel()
	// 1. Legacy RoomRunStatus without usage or optional fields decodes cleanly.
	var legacyStatus api.RoomRunStatus
	if err := json.Unmarshal([]byte(`{"run_id":"run_old","room_id":"r1","status":"running"}`), &legacyStatus); err != nil {
		t.Fatalf("unmarshal legacy RoomRunStatus: %v", err)
	}
	if legacyStatus.Usage != nil || legacyStatus.RunID != "run_old" {
		t.Fatalf("unexpected legacy RoomRunStatus: %+v", legacyStatus)
	}

	// 2. Modern RoomRunStatus with usage decodes cleanly.
	var modernStatus api.RoomRunStatus
	if err := json.Unmarshal([]byte(`{
		"run_id": "run_new",
		"room_id": "r1",
		"status": "succeeded",
		"usage": {
			"input": 2200,
			"cache_read": 9400,
			"cache_write": 600,
			"output": 820,
			"reasoning": 180,
			"total_tokens": 13200,
			"compaction_count": 1,
			"model": "qwen3-4b:Q4_K_M",
			"provider": "localmodels"
		}
	}`), &modernStatus); err != nil {
		t.Fatalf("unmarshal modern RoomRunStatus: %v", err)
	}
	if modernStatus.Usage == nil || modernStatus.Usage.TotalTokens != 13200 || modernStatus.Usage.CompactionCount != 1 {
		t.Fatalf("unexpected modern RoomRunStatus.Usage: %+v", modernStatus.Usage)
	}

	// 3. usage.updated presentation event decodes cleanly.
	parsed := api.ParsePresentationEvent(api.RuntimePresentationEvent{
		EventOrdinal: 7,
		Event: json.RawMessage(`{
			"type": "usage.updated",
			"model": "localmodels/qwen3-4b:Q4_K_M",
			"granularity": "delta",
			"started_at_unix_ms": 1700000000000,
			"first_item_at_unix_ms": 1700000000450,
			"responded_at_unix_ms": 1700000002850,
			"last_usage": {"input": 1200, "cache_read": 8400, "cache_write": 400, "output": 620, "reasoning": 110},
			"cumulative_usage": {"input": 2400, "cache_read": 16800, "cache_write": 800, "output": 1240, "reasoning": 220},
			"request_count": 2,
			"tool_count": 3,
			"tool_error_count": 0,
			"tool_total_ms": 740,
			"kv_hit_ratio": 0.87,
			"final": true,
			"steps": [{
				"sequence": 1,
				"granularity": "delta",
				"started_at_unix_ms": 1700000000000,
				"first_item_at_unix_ms": 1700000000450,
				"responded_at_unix_ms": 1700000002850,
				"usage": {"input": 1200, "cache_read": 8400, "cache_write": 400, "output": 620}
			}]
		}`),
	})
	if parsed.Usage == nil || parsed.Usage.ToolCount != 3 || parsed.Usage.ToolTotalMs != 740 || len(parsed.Usage.Steps) != 1 {
		t.Fatalf("expected parsed usage.updated payload, got %+v", parsed.Usage)
	}
	if parsed.Usage.KvHitRatio == nil || *parsed.Usage.KvHitRatio != 0.87 {
		t.Fatalf("expected kv_hit_ratio=0.87, got %+v", parsed.Usage.KvHitRatio)
	}

	// 4. AgentModel with and without context_window/link decodes cleanly.
	var agModel api.AgentModel
	if err := json.Unmarshal([]byte(`{"id":"claude-sonnet-4-6","name":"Claude Sonnet 4.6","context_window":200000,"link":"anthropic"}`), &agModel); err != nil {
		t.Fatalf("unmarshal AgentModel: %v", err)
	}
	if agModel.ContextWindow == nil || *agModel.ContextWindow != 200000 || agModel.Link == nil || *agModel.Link != "anthropic" {
		t.Fatalf("unexpected AgentModel: %+v", agModel)
	}
}

func TestTelemetryActionsDemoMode(t *testing.T) {
	t.Parallel()
	rt := startDemoOpsRuntime(t)

	resp, rawData, err := dispatchOpsJSON(t, rt, "rooms.contextTelemetry", map[string]any{"room_id": "room_demo_1"})
	if err != nil || !resp.OK {
		t.Fatalf("demo rooms.contextTelemetry failed: %v %+v", err, resp)
	}
	var ctxDTO RoomContextTelemetryDTO
	if err := json.Unmarshal(rawData, &ctxDTO); err != nil {
		t.Fatalf("decode demo context telemetry: %v", err)
	}
	if !ctxDTO.Demo || !ctxDTO.Supported || len(ctxDTO.Items) < 2 {
		t.Fatalf("expected demo room context telemetry items, got %+v", ctxDTO)
	}

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.telemetry.system", map[string]any{"computer_id": "comp_studio_mac"})
	if err != nil || !resp.OK {
		t.Fatalf("demo ops.telemetry.system failed: %v %+v", err, resp)
	}
	var sysDTO SystemTelemetryDTO
	if err := json.Unmarshal(rawData, &sysDTO); err != nil {
		t.Fatalf("decode demo system telemetry: %v", err)
	}
	if !sysDTO.Demo || !sysDTO.Supported || sysDTO.View == nil || sysDTO.View.Telemetry == nil {
		t.Fatalf("expected demo system telemetry view, got %+v", sysDTO)
	}

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.telemetry.usageSummary", map[string]any{"range": "7d"})
	if err != nil || !resp.OK {
		t.Fatalf("demo ops.telemetry.usageSummary failed: %v %+v", err, resp)
	}
	var usageDTO TenantUsageSummaryDTO
	if err := json.Unmarshal(rawData, &usageDTO); err != nil {
		t.Fatalf("decode demo usage summary: %v", err)
	}
	if !usageDTO.Demo || !usageDTO.Supported || usageDTO.Summary == nil || usageDTO.Summary.Kpi.TotalTokens <= 0 {
		t.Fatalf("expected demo usage summary KPIs, got %+v", usageDTO)
	}
}
