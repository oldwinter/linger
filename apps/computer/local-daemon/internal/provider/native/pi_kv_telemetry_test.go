package native

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type piKVCacheLogRecord struct {
	Msg                 string  `json:"msg"`
	OperationID         string  `json:"operation_id"`
	TurnIndex           int     `json:"turn_index"`
	Provider            string  `json:"provider"`
	Model               string  `json:"model"`
	Engine              string  `json:"engine"`
	InputTokens         int64   `json:"input_tokens"`
	CacheReadTokens     int64   `json:"cache_read_tokens"`
	CacheWriteTokens    int64   `json:"cache_write_tokens"`
	PromptTokens        int64   `json:"prompt_tokens"`
	OutputTokens        int64   `json:"output_tokens"`
	KVHitRatio          float64 `json:"kv_hit_ratio"`
	DeferredToolsLoaded bool    `json:"deferred_tools_loaded"`
}

func parsePiKVCacheLogs(t *testing.T, raw string) []piKVCacheLogRecord {
	t.Helper()
	var out []piKVCacheLogRecord
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var record piKVCacheLogRecord
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatalf("unmarshal log line %q: %v", line, err)
		}
		if record.Msg == piTurnKVCacheEvent {
			out = append(out, record)
		}
	}
	return out
}

func piDecodeEventFrame(t *testing.T, payload map[string]any) piEventFrame {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	var frame piEventFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		t.Fatal(err)
	}
	return frame
}

func TestPiClassifyEngine(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name            string
		provider        string
		localEngine     string
		baseURL         string
		api             string
		strataPinActive bool
		want            string
	}{
		{
			name:            "strata_pin_active",
			provider:        "localmodels",
			localEngine:     "llama.cpp",
			strataPinActive: true,
			want:            "polystrata",
		},
		{
			name:        "local_engine_polystrata_without_poly_slug",
			provider:    "localmodels-lib-gemma-4-26b-q4-k-m",
			localEngine: "polystrata",
			baseURL:     "http://127.0.0.1:18100/v1",
			api:         "openai-completions",
			want:        "polystrata",
		},
		{
			name:        "local_engine_strata_normalizes_to_polystrata",
			provider:    "localmodels-lib-swift-1-5-iq3-s",
			localEngine: "strata",
			want:        "polystrata",
		},
		{
			name:        "local_engine_omlx",
			provider:    "localmodels-lib-omlx-qwen35",
			localEngine: "omlx",
			baseURL:     "http://127.0.0.1:18100/v1",
			api:         "openai-completions",
			want:        "omlx",
		},
		{
			name:     "omlx_provider",
			provider: "omlx",
			want:     "omlx",
		},
		{
			name:     "omlx_provider_alias_o_mlx",
			provider: "o-mlx",
			want:     "omlx",
		},
		{
			name:     "omlx_provider_alias_omlx_server",
			provider: "omlx-server",
			want:     "omlx",
		},
		{
			name:     "omlx_provider_alias_omlx_serve",
			provider: "omlx-serve",
			want:     "omlx",
		},
		{
			name:        "local_engine_omlx_server_alias",
			provider:    "custom-local",
			localEngine: "omlx-server",
			baseURL:     "http://127.0.0.1:18100/v1",
			api:         "openai-completions",
			want:        "omlx",
		},
		{
			name:        "localmodels_lib_omlx_slug_without_local_engine",
			provider:    "localmodels-lib-omlx-qwen35-9b",
			localEngine: "",
			baseURL:     "http://127.0.0.1:18100/v1",
			api:         "openai-completions",
			want:        "omlx",
		},
		{
			name:        "localmodels_lib_mlx_slug_without_local_engine",
			provider:    "localmodels-lib-mlx-gemma4",
			localEngine: "",
			baseURL:     "http://127.0.0.1:18100/v1",
			api:         "openai-completions",
			want:        "mlx",
		},
		{
			name:     "loopback_default_omlx_port_8000",
			provider: "custom-local",
			baseURL:  "http://127.0.0.1:8000/v1",
			api:      "openai-completions",
			want:     "omlx",
		},
		{
			name:     "loopback_localhost_default_omlx_port_8000",
			provider: "custom-local",
			baseURL:  "http://localhost:8000/v1",
			api:      "openai-completions",
			want:     "omlx",
		},
		{
			name:     "loopback_ipv6_default_omlx_port_8000",
			provider: "custom-local",
			baseURL:  "http://[::1]:8000/v1",
			api:      "openai-completions",
			want:     "omlx",
		},
		{
			name:     "explicit_llama_cpp_on_port_8000_stays_llama_cpp",
			provider: "llama.cpp",
			baseURL:  "http://127.0.0.1:8000/v1",
			api:      "openai-completions",
			want:     "llama.cpp",
		},
		{
			name:        "local_engine_llama_cpp_on_port_8000_stays_llama_cpp",
			provider:    "custom-local",
			localEngine: "llama.cpp",
			baseURL:     "http://127.0.0.1:8000/v1",
			api:         "openai-completions",
			want:        "llama.cpp",
		},
		{
			name:     "byok_on_port_8000_stays_byok",
			provider: "localmodels-byok",
			baseURL:  "http://127.0.0.1:8000/v1",
			api:      "openai-completions",
			want:     "localmodels-byok",
		},
		{
			name:        "local_engine_mlx",
			provider:    "localmodels-lib-qwen3-8b-mlx-4bit",
			localEngine: "mlx",
			baseURL:     "http://127.0.0.1:18100/v1",
			api:         "openai-completions",
			want:        "mlx",
		},
		{
			name:     "mlx_provider",
			provider: "mlx",
			want:     "mlx",
		},
		{
			name:     "polystrata_provider",
			provider: "polystrata",
			want:     "polystrata",
		},
		{
			name:     "strata_provider_normalizes_to_polystrata",
			provider: "strata",
			want:     "polystrata",
		},
		{
			name:        "llama_cpp_poly_coder_slug_is_not_polystrata",
			provider:    "localmodels-lib-poly-coder-q4-k-m",
			localEngine: "",
			baseURL:     "http://127.0.0.1:18100/v1",
			api:         "openai-completions",
			want:        "llama.cpp",
		},
		{
			name:     "localmodels_llama_cpp",
			provider: "localmodels-lib-inkling-2-mini-ud-q4-k-m",
			baseURL:  "http://127.0.0.1:18100/v1",
			api:      "openai-completions",
			want:     "llama.cpp",
		},
		{
			name:     "loopback_openai_completions",
			provider: "custom-local",
			baseURL:  "http://127.0.0.1:18199/v1",
			api:      "openai-completions",
			want:     "llama.cpp",
		},
		{
			name:     "byok_loopback_path_proxy_stays_byok",
			provider: "localmodels-byok",
			baseURL:  "http://127.0.0.1:54321/v1",
			api:      "openai-completions",
			want:     "localmodels-byok",
		},
		{
			name:     "cloud_provider",
			provider: "anthropic",
			baseURL:  "https://api.anthropic.com",
			api:      "anthropic-messages",
			want:     "anthropic",
		},
		{
			name: "empty_fallback",
			want: "cloud",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := piClassifyEngine(tc.provider, tc.localEngine, tc.baseURL, tc.api, tc.strataPinActive)
			if got != tc.want {
				t.Fatalf("piClassifyEngine(%q, %q, %q, %q, %v) = %q, want %q", tc.provider, tc.localEngine, tc.baseURL, tc.api, tc.strataPinActive, got, tc.want)
			}
		})
	}
}

func TestPiWireUsageBoundsAndSaturatingPromptTokens(t *testing.T) {
	t.Parallel()
	got := (piWireUsage{
		Input:      math.NaN(),
		Output:     math.Inf(1),
		CacheRead:  math.Inf(-1),
		CacheWrite: -42,
		Reasoning:  math.NaN(),
	}).count()
	if got != (TokenCount{}) {
		t.Fatalf("non-finite usage count = %+v, want zero TokenCount", got)
	}

	huge := (piWireUsage{
		Input:      1e30,
		Output:     100,
		CacheRead:  1e30,
		CacheWrite: 1e30,
		Reasoning:  1e30,
	}).count()
	if huge.Input != math.MaxInt64 || huge.CacheRead != math.MaxInt64 || huge.CacheWrite != math.MaxInt64 || huge.Reasoning != 100 {
		t.Fatalf("huge usage count = %+v", huge)
	}
	if sum := piSaturatingAddInt64(piSaturatingAddInt64(huge.Input, huge.CacheRead), huge.CacheWrite); sum != math.MaxInt64 {
		t.Fatalf("saturating sum = %d, want MaxInt64", sum)
	}
}

func TestPiTurnKVCacheTelemetryMultiTurnAndEngines(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)

	t.Run("extension_status_turn0_turn1_deferred_turn2_timings_and_zero_usage_rejection", func(t *testing.T) {
		var logs piSyncBuffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)

		proc := &piProcess{sessionID: "sess-kv-ext", pending: map[string]chan piReply{}}
		turn := newPiTurn(ctx, cancel, proc, false, releaseFence{}, logger)
		turn.operationID = "op-kv-ext"
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { proc.unbind(turn) })

		sendKVStatus := func(meta map[string]any) {
			statusText, err := json.Marshal(meta)
			if err != nil {
				t.Fatal(err)
			}
			raw, err := json.Marshal(map[string]any{
				"type":       "extension_ui_request",
				"id":         "kv-status",
				"method":     "setStatus",
				"statusKey":  piKVCacheStatusKey,
				"statusText": string(statusText),
			})
			if err != nil {
				t.Fatal(err)
			}
			proc.answerDialog(raw)
		}

		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "agent_start"}), now)

		// Zeroed usage on pre-response error or aborted assistant messages must
		// not emit any pi.turn.kv_cache record.
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "turn_start", "turnIndex": 0}), now)
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":         "assistant",
				"provider":     "localmodels-lib-inkling-2-mini-ud-q4-k-m",
				"model":        "Inkling-2-Mini-UD-Q4_K_M",
				"stopReason":   "error",
				"errorMessage": "connection refused",
				"content":      []any{},
				"usage":        map[string]any{"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
			},
		}), now)
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "localmodels-lib-inkling-2-mini-ud-q4-k-m",
				"model":      "Inkling-2-Mini-UD-Q4_K_M",
				"stopReason": "aborted",
				"content":    []any{},
				"usage":      map[string]any{"input": 0, "output": 10, "cacheRead": 0, "cacheWrite": 0},
			},
		}), now)
		if got := parsePiKVCacheLogs(t, logs.String()); len(got) != 0 {
			t.Fatalf("zero-prompt error/aborted messages logged %+v, want none", got)
		}

		// Turn 0: Poly-Coder on llama.cpp (bare "poly" in model & provider slug)
		// must classify as llama.cpp, never polystrata.
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "turn_start", "turnIndex": 0}), now)
		sendKVStatus(map[string]any{
			"turnIndex":           0,
			"provider":            "localmodels-lib-poly-coder-q4-k-m",
			"model":               "Poly-Coder-Q4_K_M",
			"strataPinActive":     false,
			"deferredToolsLoaded": false,
		})
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "localmodels-lib-poly-coder-q4-k-m",
				"model":      "Poly-Coder-Q4_K_M",
				"stopReason": "toolUse",
				"content":    []any{},
				"usage":      map[string]any{"input": 2000, "output": 30, "cacheRead": 0, "cacheWrite": 0},
			},
		}), now)

		// Turn 1: deferred MCP tools loaded after tool_search.
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "turn_start", "turnIndex": 1}), now)
		sendKVStatus(map[string]any{
			"turnIndex":           1,
			"provider":            "localmodels-lib-poly-coder-q4-k-m",
			"model":               "Poly-Coder-Q4_K_M",
			"strataPinActive":     false,
			"deferredToolsLoaded": true,
		})
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "localmodels-lib-poly-coder-q4-k-m",
				"model":      "Poly-Coder-Q4_K_M",
				"stopReason": "toolUse",
				"content":    []any{},
				"usage":      map[string]any{"input": 500, "output": 45, "cacheRead": 1500, "cacheWrite": 0},
			},
		}), now)

		// Turn 2: llama.cpp SSE timings.cache_n=7200, timings.prompt_n=800 when
		// message.usage has input=8000, cacheRead=0 because cached_tokens was absent.
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "turn_start", "turnIndex": 2}), now)
		sendKVStatus(map[string]any{
			"turnIndex":           2,
			"provider":            "localmodels-lib-poly-coder-q4-k-m",
			"model":               "Poly-Coder-Q4_K_M",
			"strataPinActive":     false,
			"inputTokens":         800,
			"cacheReadTokens":     7200,
			"cacheWriteTokens":    0,
			"outputTokens":        120,
			"deferredToolsLoaded": true,
		})
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "localmodels-lib-poly-coder-q4-k-m",
				"model":      "Poly-Coder-Q4_K_M",
				"stopReason": "stop",
				"content":    []any{map[string]any{"type": "text", "text": "done"}},
				"usage":      map[string]any{"input": 8000, "output": 120, "cacheRead": 0, "cacheWrite": 0},
			},
		}), now)

		records := parsePiKVCacheLogs(t, logs.String())
		if len(records) != 3 {
			t.Fatalf("records = %+v, want 3", records)
		}
		want := []piKVCacheLogRecord{
			{
				Msg: piTurnKVCacheEvent, OperationID: "op-kv-ext", TurnIndex: 0,
				Provider: "localmodels-lib-poly-coder-q4-k-m", Model: "Poly-Coder-Q4_K_M", Engine: "llama.cpp",
				InputTokens: 2000, CacheReadTokens: 0, CacheWriteTokens: 0, PromptTokens: 2000, OutputTokens: 30,
				KVHitRatio: 0, DeferredToolsLoaded: false,
			},
			{
				Msg: piTurnKVCacheEvent, OperationID: "op-kv-ext", TurnIndex: 1,
				Provider: "localmodels-lib-poly-coder-q4-k-m", Model: "Poly-Coder-Q4_K_M", Engine: "llama.cpp",
				InputTokens: 500, CacheReadTokens: 1500, CacheWriteTokens: 0, PromptTokens: 2000, OutputTokens: 45,
				KVHitRatio: 0.75, DeferredToolsLoaded: true,
			},
			{
				Msg: piTurnKVCacheEvent, OperationID: "op-kv-ext", TurnIndex: 2,
				Provider: "localmodels-lib-poly-coder-q4-k-m", Model: "Poly-Coder-Q4_K_M", Engine: "llama.cpp",
				InputTokens: 800, CacheReadTokens: 7200, CacheWriteTokens: 0, PromptTokens: 8000, OutputTokens: 120,
				KVHitRatio: 0.9, DeferredToolsLoaded: true,
			},
		}
		for i := range want {
			if records[i] != want[i] {
				t.Fatalf("record[%d] = %+v, want %+v", i, records[i], want[i])
			}
		}
	})

	t.Run("rpc_frames_zero_match_tool_search_and_intra_run_agent_start_reset", func(t *testing.T) {
		agentDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(`{
  "providers": {
    "loopback-llama": {
      "baseUrl": "http://127.0.0.1:18199/v1",
      "api": "openai-completions"
    }
  }
}`), 0o600); err != nil {
			t.Fatal(err)
		}
		var logs piSyncBuffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)

		proc := &piProcess{
			sessionID:         "sess-kv-rpc",
			providerEndpoints: piLoadProviderEndpoints(agentDir),
		}
		turn := newPiTurn(ctx, cancel, proc, false, releaseFence{}, logger)
		turn.operationID = "op-kv-rpc"

		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "agent_start"}), now)
		// Turn 0 calls tool_search with 0 matches (details.loaded = []): must stay false.
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "loopback-llama",
				"model":      "Inkling-2-Mini-UD-Q4_K_M",
				"stopReason": "toolUse",
				"content":    []any{},
				"usage":      map[string]any{"input": 0, "output": 20, "cacheRead": 0, "cacheWrite": 1600},
			},
		}), now)
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type":       "tool_execution_end",
			"toolName":   "tool_search",
			"toolCallId": "call-ts-empty",
			"isError":    false,
			"result": map[string]any{
				"content": []any{map[string]any{"type": "text", "text": "No matching tools found."}},
				"details": map[string]any{"loaded": []string{}},
			},
		}), now)

		// Turn 1 still has DeferredToolsLoaded == false, then loads 1 deferred tool.
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "loopback-llama",
				"model":      "Inkling-2-Mini-UD-Q4_K_M",
				"stopReason": "toolUse",
				"content":    []any{},
				"usage":      map[string]any{"input": 100, "output": 20, "cacheRead": 1500, "cacheWrite": 0},
			},
		}), now)
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type":       "tool_execution_end",
			"toolName":   "tool_search",
			"toolCallId": "call-ts-loaded",
			"isError":    false,
			"result": map[string]any{
				"content": []any{map[string]any{"type": "text", "text": "Loaded 1 tool."}},
				"details": map[string]any{"loaded": []string{"mcp__computer__ui_exec"}},
			},
		}), now)

		// Intra-run retry emits a second agent_start while t.running is already true:
		// turnIndex resets to 0 while deferred_tools_loaded stays true.
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "agent_start"}), now)
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "loopback-llama",
				"model":      "Inkling-2-Mini-UD-Q4_K_M",
				"stopReason": "stop",
				"content":    []any{},
				"usage":      map[string]any{"input": 400, "output": 35, "cacheRead": 1600, "cacheWrite": 0},
			},
		}), now)

		records := parsePiKVCacheLogs(t, logs.String())
		if len(records) != 3 {
			t.Fatalf("records = %+v, want 3", records)
		}
		if records[0].TurnIndex != 0 || records[0].Engine != "llama.cpp" || records[0].PromptTokens != 1600 || records[0].DeferredToolsLoaded {
			t.Fatalf("turn 0 record = %+v", records[0])
		}
		if records[1].TurnIndex != 1 || records[1].DeferredToolsLoaded {
			t.Fatalf("turn 1 after 0-match tool_search = %+v, want DeferredToolsLoaded=false", records[1])
		}
		if records[2].TurnIndex != 0 || !records[2].DeferredToolsLoaded || records[2].KVHitRatio != 0.8 {
			t.Fatalf("retry turn 0 record = %+v, want TurnIndex=0 DeferredToolsLoaded=true KVHitRatio=0.8", records[2])
		}
	})

	t.Run("structured_local_engine_supports_polystrata_mlx_llama_and_updates_on_resident_reuse", func(t *testing.T) {
		h := piNewResidentHome(t, nil)
		var logs piSyncBuffer
		h.profile.Logger = slog.New(slog.NewJSONHandler(&logs, nil))
		h.profile.TaskID = "op-poly-1"
		h.profile.LocalEngine = "polystrata"

		const gemmaModel = "localmodels-lib-gemma-4-26b-q4-k-m/Gemma-4-26B-Q4_K_M"
		if _, out := h.turn("first", RunSpec{AssignSessionID: "sess-gemma", Model: gemmaModel}); out.Status != statusCompleted {
			t.Fatalf("first turn = %+v", out)
		}

		h.profile.TaskID = "op-mlx-2"
		h.profile.LocalEngine = "mlx"
		if _, out := h.turn("second", RunSpec{ResumeID: "sess-gemma", Model: gemmaModel}); out.Status != statusCompleted || h.lines("spawn") != 1 {
			t.Fatalf("mlx reused turn = %+v spawns=%d", out, h.lines("spawn"))
		}

		// Reusing the same parked process with updated Profile.LocalEngine must
		// adopt the new Operation's LocalEngine rather than freezing on piProcess.
		h.profile.TaskID = "op-llama-3"
		h.profile.LocalEngine = "llama.cpp"
		if _, out := h.turn("third", RunSpec{ResumeID: "sess-gemma", Model: gemmaModel}); out.Status != statusCompleted || h.lines("spawn") != 1 {
			t.Fatalf("llama reused turn = %+v spawns=%d", out, h.lines("spawn"))
		}

		records := parsePiKVCacheLogs(t, logs.String())
		if len(records) != 3 {
			t.Fatalf("records = %+v, want 3", records)
		}
		if records[0].OperationID != "op-poly-1" || records[0].Engine != "polystrata" {
			t.Fatalf("run 1 record = %+v, want op-poly-1 / polystrata", records[0])
		}
		if records[1].OperationID != "op-mlx-2" || records[1].Engine != "mlx" {
			t.Fatalf("run 2 record = %+v, want op-mlx-2 / mlx", records[1])
		}
		if records[2].OperationID != "op-llama-3" || records[2].Engine != "llama.cpp" {
			t.Fatalf("run 3 record = %+v, want op-llama-3 / llama.cpp", records[2])
		}
	})

	t.Run("warmup_pi_prefix_logs_polystrata_kv_cache", func(t *testing.T) {
		program, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		temp := t.TempDir()
		extPath := filepath.Join(temp, "pi-mcp.mjs")
		if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		instructionsPath := filepath.Join(temp, "meta.md")
		if err := os.WriteFile(instructionsPath, []byte("Static prefix"), 0o600); err != nil {
			t.Fatal(err)
		}
		var logs piSyncBuffer
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			TaskID:              "op-warmup-kv",
			LocalEngine:         "polystrata",
			Logger:              slog.New(slog.NewJSONHandler(&logs, nil)),
			Env: withFakeGoRace(map[string]string{
				piFakeEnv: "prefix-warmup",
			}),
		}
		pin := fixtureWarmup("linger-meta", "ram")
		if err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels/test-qwen", "", pin, nil); err != nil {
			t.Fatalf("WarmupPiPrefix: %v", err)
		}
		records := parsePiKVCacheLogs(t, logs.String())
		if len(records) != 1 {
			t.Fatalf("records = %+v, want 1", records)
		}
		got := records[0]
		if got.OperationID != "op-warmup-kv" || got.TurnIndex != 0 || got.Provider != "localmodels" || got.Model != "test-qwen" || got.Engine != "polystrata" || got.InputTokens != 100 || got.CacheWriteTokens != 100 || got.PromptTokens != 200 || got.KVHitRatio != 0 || got.DeferredToolsLoaded {
			t.Fatalf("warmup record = %+v", got)
		}
	})

	t.Run("warmup_pi_omlx_prefix_logs_omlx_kv_cache", func(t *testing.T) {
		program, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		temp := t.TempDir()
		extPath := filepath.Join(temp, "pi-mcp.mjs")
		if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		instructionsPath := filepath.Join(temp, "meta.md")
		if err := os.WriteFile(instructionsPath, []byte("Static prefix"), 0o600); err != nil {
			t.Fatal(err)
		}
		var logs piSyncBuffer
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			TaskID:              "op-omlx-warmup-kv",
			Logger:              slog.New(slog.NewJSONHandler(&logs, nil)),
			Env: withFakeGoRace(map[string]string{
				piFakeEnv: "prefix-warmup",
			}),
		}
		if err := WarmupPiOMLXPrefix(t.Context(), profile, temp, instructionsPath, "localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e", nil, PiOMLXWarmupOptions{ContextWindow: 32768}); err != nil {
			t.Fatalf("WarmupPiOMLXPrefix: %v", err)
		}
		records := parsePiKVCacheLogs(t, logs.String())
		if len(records) != 1 {
			t.Fatalf("records = %+v, want 1", records)
		}
		got := records[0]
		if got.OperationID != "op-omlx-warmup-kv" || got.TurnIndex != 0 || got.Provider != "localmodels-lib-omlx-qwen" || got.Model != "Qwen3.5-9B-oQ4e" || got.Engine != "omlx" || got.InputTokens != 100 || got.CacheWriteTokens != 100 || got.PromptTokens != 200 || got.KVHitRatio != 0 || got.DeferredToolsLoaded {
			t.Fatalf("omlx warmup record = %+v", got)
		}
		if degraded := parsePiKVCacheDegradedLogs(t, logs.String()); len(degraded) != 0 {
			t.Fatalf("prefill-only warmup emitted degraded warnings: %+v", degraded)
		}
	})
}

type piKVCacheCumulativeRecord struct {
	Msg                       string  `json:"msg"`
	TurnIndex                 int     `json:"turn_index"`
	Provider                  string  `json:"provider"`
	Model                     string  `json:"model"`
	Engine                    string  `json:"engine"`
	InputTokens               int64   `json:"input_tokens"`
	CacheReadTokens           int64   `json:"cache_read_tokens"`
	CacheWriteTokens          int64   `json:"cache_write_tokens"`
	PromptTokens              int64   `json:"prompt_tokens"`
	KVHitRatio                float64 `json:"kv_hit_ratio"`
	CumulativePromptTokens    int64   `json:"cumulative_prompt_tokens"`
	CumulativeCacheReadTokens int64   `json:"cumulative_cache_read_tokens"`
	CumulativeKVHitRatio      float64 `json:"cumulative_kv_hit_ratio"`
	DeferredToolsLoaded       bool    `json:"deferred_tools_loaded"`
}

type piKVCacheDegradedLogRecord struct {
	Msg                       string  `json:"msg"`
	Level                     string  `json:"level"`
	OperationID               string  `json:"operation_id"`
	TurnIndex                 int     `json:"turn_index"`
	Provider                  string  `json:"provider"`
	Model                     string  `json:"model"`
	Engine                    string  `json:"engine"`
	Reason                    string  `json:"reason"`
	KVHitRatio                float64 `json:"kv_hit_ratio"`
	PrevKVHitRatio            float64 `json:"prev_kv_hit_ratio"`
	KVHitRatioDrop            float64 `json:"kv_hit_ratio_drop"`
	CacheReadTokens           int64   `json:"cache_read_tokens"`
	PrevCacheReadTokens       int64   `json:"prev_cache_read_tokens"`
	PromptTokens              int64   `json:"prompt_tokens"`
	CumulativePromptTokens    int64   `json:"cumulative_prompt_tokens"`
	CumulativeCacheReadTokens int64   `json:"cumulative_cache_read_tokens"`
	CumulativeKVHitRatio      float64 `json:"cumulative_kv_hit_ratio"`
	ConsecutiveLowHitTurns    int     `json:"consecutive_low_hit_turns"`
	DeferredToolsLoaded       bool    `json:"deferred_tools_loaded"`
	DeferredToolsChanged      bool    `json:"deferred_tools_changed"`
}

func parsePiKVCacheCumulativeLogs(t *testing.T, raw string) []piKVCacheCumulativeRecord {
	t.Helper()
	var out []piKVCacheCumulativeRecord
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var record piKVCacheCumulativeRecord
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatalf("unmarshal log line %q: %v", line, err)
		}
		if record.Msg == piTurnKVCacheEvent {
			out = append(out, record)
		}
	}
	return out
}

func parsePiKVCacheDegradedLogs(t *testing.T, raw string) []piKVCacheDegradedLogRecord {
	t.Helper()
	var out []piKVCacheDegradedLogRecord
	for _, line := range strings.Split(strings.TrimSpace(raw), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var record piKVCacheDegradedLogRecord
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatalf("unmarshal log line %q: %v", line, err)
		}
		if record.Msg == piTurnKVCacheDegradedEvent {
			out = append(out, record)
		}
	}
	return out
}

func TestPiLoadProviderEndpointsBoundaryGuards(t *testing.T) {
	t.Parallel()
	t.Run("valid_regular_file", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "models.json"), []byte(`{
  "providers": {
    "Custom-OMLX": {
      "baseUrl": "http://127.0.0.1:8000/v1",
      "api": "openai-completions"
    }
  }
}`), 0o600); err != nil {
			t.Fatal(err)
		}
		got := piLoadProviderEndpoints(dir)
		if got == nil || got["custom-omlx"].BaseURL != "http://127.0.0.1:8000/v1" || got["custom-omlx"].API != "openai-completions" {
			t.Fatalf("piLoadProviderEndpoints valid = %#v", got)
		}
	})

	t.Run("rejects_oversized_models_json", func(t *testing.T) {
		dir := t.TempDir()
		oversized := `{"providers":{"a":{"baseUrl":"` + strings.Repeat("x", piModelsConfigReadBudget) + `"}}}`
		if err := os.WriteFile(filepath.Join(dir, "models.json"), []byte(oversized), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := piLoadProviderEndpoints(dir); got != nil {
			t.Fatalf("oversized models.json returned %#v, want nil", got)
		}
	})

	t.Run("rejects_directory_named_models_json", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.Mkdir(filepath.Join(dir, "models.json"), 0o700); err != nil {
			t.Fatal(err)
		}
		if got := piLoadProviderEndpoints(dir); got != nil {
			t.Fatalf("directory models.json returned %#v, want nil", got)
		}
	})

	t.Run("rejects_symlink_models_json", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("symlink creation requires elevated privileges on Windows")
		}
		dir := t.TempDir()
		target := filepath.Join(t.TempDir(), "real-models.json")
		if err := os.WriteFile(target, []byte(`{"providers":{"omlx":{"baseUrl":"http://127.0.0.1:8000/v1"}}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(dir, "models.json")); err != nil {
			t.Fatal(err)
		}
		if got := piLoadProviderEndpoints(dir); got != nil {
			t.Fatalf("symlink models.json returned %#v, want nil", got)
		}
	})
}

func TestPiTurnKVCacheOMLXCumulativeAndDegradationDiagnostics(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_700_000_000, 0)
	agentDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(`{
  "providers": {
    "my-custom-local": {
      "baseUrl": "http://127.0.0.1:8000/v1",
      "api": "openai-completions"
    }
  }
}`), 0o600); err != nil {
		t.Fatal(err)
	}

	var logs piSyncBuffer
	logger := slog.New(slog.NewJSONHandler(&logs, nil))
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)

	proc := &piProcess{
		sessionID:         "sess-omlx-degraded",
		pending:           map[string]chan piReply{},
		providerEndpoints: piLoadProviderEndpoints(agentDir),
	}
	turn := newPiTurn(ctx, cancel, proc, false, releaseFence{}, logger)
	turn.operationID = "op-omlx-diag"
	if err := proc.bind(turn); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { proc.unbind(turn) })

	sendKVStatus := func(meta map[string]any) {
		statusText, err := json.Marshal(meta)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(map[string]any{
			"type":       "extension_ui_request",
			"id":         "kv-status",
			"method":     "setStatus",
			"statusKey":  piKVCacheStatusKey,
			"statusText": string(statusText),
		})
		if err != nil {
			t.Fatal(err)
		}
		proc.answerDialog(raw)
	}

	emitTurn := func(turnIndex int, usage map[string]any, meta map[string]any) {
		turn.apply(piDecodeEventFrame(t, map[string]any{"type": "turn_start", "turnIndex": turnIndex}), now)
		if meta != nil {
			sendKVStatus(meta)
		}
		turn.apply(piDecodeEventFrame(t, map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"provider":   "my-custom-local",
				"model":      "Qwen3.5-9B-oQ4e",
				"stopReason": "toolUse",
				"content":    []any{map[string]any{"type": "text", "text": "secret-user-prompt-sk-live-12345"}},
				"usage":      usage,
			},
		}), now)
	}

	turn.apply(piDecodeEventFrame(t, map[string]any{"type": "agent_start"}), now)

	// Turn 0: Cold prefill where pi-ai reported cacheWrite=0, but pi-mcp.mjs raw
	// SSE usage captured cacheWriteTokens=1800 and inputTokens=200.
	emitTurn(0,
		map[string]any{"input": 2000, "output": 40, "cacheRead": 0, "cacheWrite": 0},
		map[string]any{
			"turnIndex":           0,
			"provider":            "my-custom-local",
			"model":               "Qwen3.5-9B-oQ4e",
			"inputTokens":         200,
			"cacheReadTokens":     0,
			"cacheWriteTokens":    1800,
			"outputTokens":        40,
			"deferredToolsLoaded": false,
		},
	)

	// Turn 1: Warm hit (90% KV hit ratio, 3600/4000).
	emitTurn(1,
		map[string]any{"input": 400, "output": 50, "cacheRead": 3600, "cacheWrite": 0},
		map[string]any{
			"turnIndex":           1,
			"provider":            "my-custom-local",
			"model":               "Qwen3.5-9B-oQ4e",
			"deferredToolsLoaded": false,
		},
	)

	// Turn 2: Prefix eviction under 24 GB unified memory pressure (3600 -> 400).
	emitTurn(2,
		map[string]any{"input": 3600, "output": 50, "cacheRead": 400, "cacheWrite": 0},
		map[string]any{
			"turnIndex":           2,
			"provider":            "my-custom-local",
			"model":               "Qwen3.5-9B-oQ4e",
			"deferredToolsLoaded": false,
		},
	)

	// Turn 3: Consecutive low-hit turn (still < 0.30, 500/4000 = 0.125).
	emitTurn(3,
		map[string]any{"input": 3500, "output": 50, "cacheRead": 500, "cacheWrite": 0},
		map[string]any{
			"turnIndex":           3,
			"provider":            "my-custom-local",
			"model":               "Qwen3.5-9B-oQ4e",
			"deferredToolsLoaded": false,
		},
	)

	// Turn 4: Recover to high hit (3600/4000 = 0.90).
	emitTurn(4,
		map[string]any{"input": 400, "output": 50, "cacheRead": 3600, "cacheWrite": 0},
		map[string]any{
			"turnIndex":           4,
			"provider":            "my-custom-local",
			"model":               "Qwen3.5-9B-oQ4e",
			"deferredToolsLoaded": false,
		},
	)

	// Turn 5: Sharp ratio drop without <50% cacheRead eviction (3600 -> 2400 on
	// an 8000-token prompt: 0.90 -> 0.30, drop 0.60 >= 0.30, 2400 >= 1800).
	emitTurn(5,
		map[string]any{"input": 5600, "output": 50, "cacheRead": 2400, "cacheWrite": 0},
		map[string]any{
			"turnIndex":           5,
			"provider":            "my-custom-local",
			"model":               "Qwen3.5-9B-oQ4e",
			"deferredToolsLoaded": false,
		},
	)

	// Turn 6: Recover to 0.80 (4000/5000).
	emitTurn(6,
		map[string]any{"input": 1000, "output": 50, "cacheRead": 4000, "cacheWrite": 0},
		map[string]any{
			"turnIndex":           6,
			"provider":            "my-custom-local",
			"model":               "Qwen3.5-9B-oQ4e",
			"deferredToolsLoaded": false,
		},
	)

	// Turn 7: Deferred tools loaded transition causes cache drop -> classified
	// specifically as deferred_tools_loaded rather than opaque eviction.
	emitTurn(7,
		map[string]any{"input": 4500, "output": 50, "cacheRead": 500, "cacheWrite": 0},
		map[string]any{
			"turnIndex":           7,
			"provider":            "my-custom-local",
			"model":               "Qwen3.5-9B-oQ4e",
			"deferredToolsLoaded": true,
		},
	)

	rawLogs := logs.String()
	if strings.Contains(rawLogs, "secret-user-prompt") || strings.Contains(rawLogs, "sk-live-12345") {
		t.Fatalf("KV telemetry logs leaked prompt content or secret:\n%s", rawLogs)
	}

	cumLogs := parsePiKVCacheCumulativeLogs(t, rawLogs)
	if len(cumLogs) != 8 {
		t.Fatalf("cumLogs = %d, want 8", len(cumLogs))
	}
	if cumLogs[0].Engine != "omlx" || cumLogs[0].InputTokens != 200 || cumLogs[0].CacheWriteTokens != 1800 || cumLogs[0].PromptTokens != 2000 {
		t.Fatalf("turn 0 cold oMLX cacheWrite adoption = %+v", cumLogs[0])
	}
	if cumLogs[1].CumulativePromptTokens != 6000 || cumLogs[1].CumulativeCacheReadTokens != 3600 || cumLogs[1].CumulativeKVHitRatio != 0.6 {
		t.Fatalf("turn 1 cumulative = %+v, want prompt=6000 cacheRead=3600 ratio=0.6", cumLogs[1])
	}

	degraded := parsePiKVCacheDegradedLogs(t, rawLogs)
	if len(degraded) != 4 {
		t.Fatalf("degraded warnings = %+v, want 4", degraded)
	}
	if degraded[0].TurnIndex != 2 || degraded[0].Engine != "omlx" || degraded[0].Reason != "prefix_eviction" || degraded[0].PrevCacheReadTokens != 3600 || degraded[0].CacheReadTokens != 400 {
		t.Fatalf("degraded[0] = %+v, want turn=2 prefix_eviction", degraded[0])
	}
	if degraded[1].TurnIndex != 3 || degraded[1].Reason != "consecutive_low_hit" || degraded[1].ConsecutiveLowHitTurns != 2 {
		t.Fatalf("degraded[1] = %+v, want turn=3 consecutive_low_hit count=2", degraded[1])
	}
	if degraded[2].TurnIndex != 5 || degraded[2].Reason != "hit_ratio_drop" || degraded[2].KVHitRatioDrop != 0.6 {
		t.Fatalf("degraded[2] = %+v, want turn=5 hit_ratio_drop drop=0.6", degraded[2])
	}
	if degraded[3].TurnIndex != 7 || degraded[3].Reason != "deferred_tools_loaded" || !degraded[3].DeferredToolsChanged || !degraded[3].DeferredToolsLoaded {
		t.Fatalf("degraded[3] = %+v, want turn=7 deferred_tools_loaded", degraded[3])
	}
}

func TestPiClassifyEngineDoesNotMisclassifyExternalGatewayOrProxyAsLlamaCpp(t *testing.T) {
	t.Parallel()
	capToken := strings.Repeat("a1", 32)
	for _, tc := range []struct {
		name     string
		provider string
		baseURL  string
		api      string
		want     string
		wantLoc  bool
	}{
		{"extgw-magpie direct", "extgw-magpie", "http://127.0.0.1:3425/v1", "openai-completions", "extgw-magpie", false},
		{"extgw-magpie custom port", "extgw-magpie", "http://127.0.0.1:4555/v1", "openai-completions", "extgw-magpie", false},
		{"extgw-magpie via airlock proxy", "extgw-magpie", "http://127.0.0.1:54321/p/" + capToken + "/v1", "openai-completions", "extgw-magpie", false},
		{"legacy user magpie provider", "magpie", "http://127.0.0.1:3425/v1", "openai-completions", "extgw-magpie", false},
		{"unnamed default magpie port", "custom-gateway", "http://127.0.0.1:3425/v1", "openai-completions", "extgw-magpie", false},
		{"unnamed capability proxy path", "custom-proxy", "http://127.0.0.1:54321/p/" + capToken + "/v1", "openai-completions", "custom-proxy", false},
		{"direct omlx port 8000 still omlx", "local-custom", "http://127.0.0.1:8000/v1", "openai-completions", "omlx", true},
		{"direct local llama server still llama.cpp", "localmodels-lib-qwen", "http://127.0.0.1:18100/v1", "openai-completions", "llama.cpp", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := piClassifyEngine(tc.provider, "", tc.baseURL, tc.api, false)
			if got != tc.want {
				t.Fatalf("piClassifyEngine = %q, want %q", got, tc.want)
			}
			if piIsLocalPrefixCacheEngine(got) != tc.wantLoc {
				t.Fatalf("piIsLocalPrefixCacheEngine(%q) = %v, want %v", got, !tc.wantLoc, tc.wantLoc)
			}
		})
	}

	if !IsExternalGatewayPiModel("extgw-magpie/anthropic/claude-sonnet-4-5") {
		t.Fatal("expected IsExternalGatewayPiModel true")
	}
	if IsExternalGatewayPiModel("localmodels-lib-omlx-qwen/Qwen") {
		t.Fatal("expected IsExternalGatewayPiModel false for local oMLX")
	}
	if IsLocalPiCompactionModel("extgw-magpie/anthropic/claude-sonnet-4-5") {
		t.Fatal("cloud model via extgw-magpie must keep standard compaction thresholds")
	}
	if !IsLocalPiCompactionModel("extgw-magpie/omlx/qwen3.5-9b") || !IsLocalPiCompactionModel("extgw-magpie/ollama/llama3") {
		t.Fatal("local backend behind extgw-magpie must retain 24 GB soft compaction protection")
	}
	if IsOMLXPiModel("extgw-magpie/omlx/qwen3.5-9b") {
		t.Fatal("IsOMLXPiModel must return false for external gateway models (direct :8000 only)")
	}
}

func TestPiTurnKVCachePropagatesToModelResponse(t *testing.T) {
	t.Parallel()
	promptMs := 340.5
	decodeMs := 2450.25
	tps := 86.4
	obs := piTurnKVCacheObservation{
		engine:               "llama.cpp",
		promptTokens:         2000,
		kvHitRatio:           0.25,
		cumulativeKVHitRatio: 0.625,
		promptMs:             &promptMs,
		decodeMs:             &decodeMs,
		tokensPerSecond:      &tps,
		degraded: &piTurnKVCacheDegradation{
			reason: "prefix_eviction",
		},
	}
	var response ModelResponse
	obs.attachToModelResponse(&response)
	if response.KVHitRatio == nil || *response.KVHitRatio != 0.25 {
		t.Fatalf("KVHitRatio = %v, want 0.25", response.KVHitRatio)
	}
	if response.CumulativeKVHitRatio == nil || *response.CumulativeKVHitRatio != 0.625 {
		t.Fatalf("CumulativeKVHitRatio = %v, want 0.625", response.CumulativeKVHitRatio)
	}
	if response.KVDegradedReason != "prefix_eviction" {
		t.Fatalf("KVDegradedReason = %q, want prefix_eviction", response.KVDegradedReason)
	}
	if response.Engine != "llama.cpp" {
		t.Fatalf("Engine = %q, want llama.cpp", response.Engine)
	}
	if response.PromptMs == nil || *response.PromptMs != promptMs {
		t.Fatalf("PromptMs = %v, want %v", response.PromptMs, promptMs)
	}
	if response.DecodeMs == nil || *response.DecodeMs != decodeMs {
		t.Fatalf("DecodeMs = %v, want %v", response.DecodeMs, decodeMs)
	}
	if response.TokensPerSecond == nil || *response.TokensPerSecond != tps {
		t.Fatalf("TokensPerSecond = %v, want %v", response.TokensPerSecond, tps)
	}

	// Zero prompt tokens must not attach bogus 0% hit ratios.
	var emptyResp ModelResponse
	piTurnKVCacheObservation{promptTokens: 0}.attachToModelResponse(&emptyResp)
	if emptyResp.KVHitRatio != nil || emptyResp.CumulativeKVHitRatio != nil || emptyResp.KVDegradedReason != "" {
		t.Fatalf("empty observation attached KV fields: %+v", emptyResp)
	}
}

func TestPiTurnObserveKVCacheExtractsNativeTimings(t *testing.T) {
	t.Parallel()
	turn := &piTurn{operationID: "op-timings", localEngine: "polystrata"}
	turn.observeKVCache(`{"turnIndex":0,"provider":"localmodels-lib-qwen","model":"Qwen3-14B","inputTokens":180,"cacheReadTokens":820,"cacheWriteTokens":0,"outputTokens":284,"promptMs":380.25,"decodeMs":3287.04,"tokensPerSecond":86.4}`)
	msg := piWireMessage{
		Provider: "localmodels-lib-qwen",
		Model:    "Qwen3-14B",
		Usage:    &piWireUsage{Input: 180, CacheRead: 820, Output: 284},
	}
	turn.mu.Lock()
	obs, ok := turn.buildTurnKVCacheObservationLocked(msg, "", nil)
	turn.mu.Unlock()
	if !ok {
		t.Fatal("buildTurnKVCacheObservationLocked returned false")
	}
	if obs.engine != "polystrata" {
		t.Fatalf("engine = %q, want polystrata", obs.engine)
	}
	if obs.promptMs == nil || *obs.promptMs != 380.25 {
		t.Fatalf("promptMs = %v, want 380.25", obs.promptMs)
	}
	if obs.decodeMs == nil || *obs.decodeMs != 3287.04 {
		t.Fatalf("decodeMs = %v, want 3287.04", obs.decodeMs)
	}
	if obs.tokensPerSecond == nil || *obs.tokensPerSecond != 86.4 {
		t.Fatalf("tokensPerSecond = %v, want 86.4", obs.tokensPerSecond)
	}

	// Negative / zero decode metrics are safely ignored.
	turn.observeKVCache(`{"turnIndex":1,"provider":"localmodels-lib-qwen","model":"Qwen3-14B","inputTokens":100,"outputTokens":20,"promptMs":-5,"decodeMs":0,"tokensPerSecond":-1}`)
	turn.mu.Lock()
	obsInvalid, ok := turn.buildTurnKVCacheObservationLocked(msg, "", nil)
	turn.mu.Unlock()
	if !ok {
		t.Fatal("buildTurnKVCacheObservationLocked returned false for invalid timings")
	}
	if obsInvalid.promptMs != nil || obsInvalid.decodeMs != nil || obsInvalid.tokensPerSecond != nil {
		t.Fatalf("expected invalid timings omitted, got promptMs=%v decodeMs=%v tps=%v", obsInvalid.promptMs, obsInvalid.decodeMs, obsInvalid.tokensPerSecond)
	}
}

func TestPiMessageEndReconcilesKVCacheUsageAndTimingsIntoModelResponse(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(t.Context())
	t.Cleanup(cancel)

	turn := newPiTurn(ctx, cancel, &piProcess{sessionID: "sess-reconcile"}, false, releaseFence{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	turn.operationID = "op-reconcile"
	turn.localEngine = "llama.cpp"
	now := time.Now()

	// Simulate pi-mcp.mjs reporting reconciled timings counts (250 in / 750 cache / 100 out / 50 tok/s)
	// while Pi's message_end usage saw unsplit 1000 input / 0 cache / 0 output.
	turn.observeKVCache(`{"turnIndex":0,"provider":"localmodels-lib-qwen","model":"Qwen3-14B","inputTokens":250,"cacheReadTokens":750,"cacheWriteTokens":0,"outputTokens":100,"promptMs":125,"decodeMs":2000,"tokensPerSecond":50}`)
	turn.apply(piDecodeEventFrame(t, map[string]any{
		"type": "message_end",
		"message": map[string]any{
			"role":       "assistant",
			"provider":   "localmodels-lib-qwen",
			"model":      "Qwen3-14B",
			"stopReason": "stop",
			"content":    []any{map[string]any{"type": "text", "text": "hello"}},
			"usage":      map[string]any{"input": 1000, "cacheRead": 0, "cacheWrite": 0, "output": 0},
		},
	}), now)

	var modelResp *ModelResponse
	for len(turn.events) > 0 {
		ev := <-turn.events
		if ev.Kind == EventModelResponse && ev.Response != nil {
			modelResp = ev.Response
		}
	}
	if modelResp == nil {
		t.Fatal("expected EventModelResponse to be emitted")
	}
	if modelResp.Usage.Input != 250 || modelResp.Usage.CacheRead != 750 || modelResp.Usage.Output != 100 {
		t.Fatalf("Response.Usage = %+v, want {Input:250 CacheRead:750 Output:100}", modelResp.Usage)
	}
	if modelResp.DecodeMs == nil || *modelResp.DecodeMs != 2000 {
		t.Fatalf("DecodeMs = %v, want 2000", modelResp.DecodeMs)
	}
	if modelResp.TokensPerSecond == nil || *modelResp.TokensPerSecond != 50 {
		t.Fatalf("TokensPerSecond = %v, want 50", modelResp.TokensPerSecond)
	}
	if modelResp.KVHitRatio == nil || *modelResp.KVHitRatio != 0.75 {
		t.Fatalf("KVHitRatio = %v, want 0.75", modelResp.KVHitRatio)
	}
	modelKey := "localmodels-lib-qwen/Qwen3-14B"
	if got := turn.usage[modelKey]; got.Input != 250 || got.CacheRead != 750 || got.Output != 100 {
		t.Fatalf("turn.usage = %+v, want reconciled counts", got)
	}

	// Timings-only payload with no message.Usage still propagates output and speed without bogus 0% KV ratio.
	turn.observeKVCache(`{"turnIndex":1,"provider":"localmodels-lib-qwen","model":"Qwen3-14B","inputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0,"outputTokens":80,"decodeMs":1600,"tokensPerSecond":50}`)
	turn.apply(piDecodeEventFrame(t, map[string]any{
		"type": "message_end",
		"message": map[string]any{
			"role":       "assistant",
			"provider":   "localmodels-lib-qwen",
			"model":      "Qwen3-14B",
			"stopReason": "stop",
			"content":    []any{map[string]any{"type": "text", "text": "world"}},
		},
	}), now)

	modelResp = nil
	for len(turn.events) > 0 {
		ev := <-turn.events
		if ev.Kind == EventModelResponse && ev.Response != nil {
			modelResp = ev.Response
		}
	}
	if modelResp == nil {
		t.Fatal("expected second EventModelResponse to be emitted")
	}
	if modelResp.Usage.Output != 80 {
		t.Fatalf("timings-only Response.Usage.Output = %d, want 80", modelResp.Usage.Output)
	}
	if modelResp.TokensPerSecond == nil || *modelResp.TokensPerSecond != 50 {
		t.Fatalf("timings-only TokensPerSecond = %v, want 50", modelResp.TokensPerSecond)
	}
	if modelResp.KVHitRatio != nil {
		t.Fatalf("timings-only response unexpectedly attached KVHitRatio = %v", *modelResp.KVHitRatio)
	}
}
