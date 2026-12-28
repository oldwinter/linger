package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestModelInvokerPiResidentSession(t *testing.T) {
	t.Parallel()
	fakeBin := buildAntigravityFakeBinary(t)
	home := t.TempDir()
	agentDir := filepath.Join(home, ".pi", "agent")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(`{"providers":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	makeInvoker := func(extraEnv map[string]string) ModelInvoker {
		env := map[string]string{
			"HOME":                home,
			"PI_CODING_AGENT_DIR": agentDir,
			"PATH":                os.Getenv("PATH"),
			"NATIVE_TEST_FIXTURE": "pi-model-session",
		}
		for k, v := range extraEnv {
			env[k] = v
		}
		return ModelInvoker{
			TempBase:      t.TempDir(),
			StableWorkDir: filepath.Join(t.TempDir(), "stable-work"),
			PiSessions:    &PiSessions{Root: filepath.Join(t.TempDir(), "pi-sessions")},
			Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
				return ModelInvokeRuntime{
					ExecutablePath: fakeBin,
					Environment:    env,
					Version:        "1.5.2",
					DefaultModel:   "localmodels-byok/model-a",
				}, runtimeType == "pi", nil
			},
		}
	}

	schema := json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"},"tool_calls":{"type":"array"}},"required":["speech","tool_calls"]}`)

	t.Run("reuses_resident_process_and_streams_deltas", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "turns.jsonl")
		invoker := makeInvoker(map[string]string{"PI_MODEL_SESSION_FAKE_RECORD": recordPath})
		defer invoker.Close()

		var deltas1 []string
		req := ModelInvokeRequest{
			RuntimeType:     "pi",
			Mode:            ModelInvokeStructured,
			Model:           "localmodels-byok/model-a",
			ReasoningEffort: "none",
			Instructions:    "Short voice assistant.",
			Input:           "first question",
			OutputSchema:    schema,
			SessionKey:      "live:pi-room",
			Timeout:         15 * time.Second,
			OnDelta:         func(chunk string) { deltas1 = append(deltas1, chunk) },
		}
		res1 := invoker.Invoke(t.Context(), req)
		if res1.Outcome != ModelInvokeCompleted || !res1.StatefulSession || res1.Text != `{"speech":"turn 1: first question","tool_calls":[]}` {
			t.Fatalf("turn 1 = %+v", res1)
		}
		if strings.Join(deltas1, "") != res1.Text || len(deltas1) < 2 {
			t.Fatalf("turn 1 deltas = %q", deltas1)
		}

		var deltas2 []string
		req.Input = "second question"
		req.OnDelta = func(chunk string) { deltas2 = append(deltas2, chunk) }
		res2 := invoker.Invoke(t.Context(), req)
		if res2.Outcome != ModelInvokeCompleted || !res2.StatefulSession || res2.Text != `{"speech":"turn 2: second question","tool_calls":[]}` {
			t.Fatalf("turn 2 = %+v", res2)
		}
		if strings.Join(deltas2, "") != res2.Text || len(deltas2) < 2 {
			t.Fatalf("turn 2 deltas = %q", deltas2)
		}
		if res2.Usage == nil || res2.Usage.CachedInputTokens != 800 || res2.Usage.InputTokens != 850 {
			t.Fatalf("turn 2 usage = %+v, want cached=800 input=850", res2.Usage)
		}

		rawTurns, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(rawTurns)), "\n")
		if len(lines) != 2 {
			t.Fatalf("expected 2 turn records, got %d: %s", len(lines), rawTurns)
		}
		var t1, t2 struct {
			PID          int    `json:"pid"`
			SystemPrompt string `json:"systemPrompt"`
		}
		if json.Unmarshal([]byte(lines[0]), &t1) != nil || json.Unmarshal([]byte(lines[1]), &t2) != nil || t1.PID != t2.PID {
			t.Fatalf("expected identical PID across turns: %s", rawTurns)
		}
		wantSystemPrompt := structuredModelInvokeInstructions("Short voice assistant.", schema)
		if t1.SystemPrompt != wantSystemPrompt {
			t.Fatalf("unexpected systemPrompt: %q", t1.SystemPrompt)
		}
	})

	t.Run("classifies_context_overflow_and_output_limit", func(t *testing.T) {
		invOverflow := makeInvoker(map[string]string{"PI_MODEL_SESSION_FAKE_MODE": "context-overflow"})
		defer invOverflow.Close()
		res := invOverflow.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:  "pi",
			Mode:         ModelInvokeText,
			Instructions: "Rules.",
			Input:        "huge input",
			SessionKey:   "live:ctx",
			StreamDeltas: true,
			Timeout:      15 * time.Second,
		})
		if res.Outcome != ModelInvokeContextTooLong || strings.Contains(res.Reason, "127.0.0.1") {
			t.Fatalf("context-overflow result = %+v", res)
		}

		invLimit := makeInvoker(map[string]string{"PI_MODEL_SESSION_FAKE_MODE": "overflow"})
		defer invLimit.Close()
		resLimit := invLimit.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:    "pi",
			Mode:           ModelInvokeText,
			Instructions:   "Rules.",
			Input:          "long reply",
			SessionKey:     "live:limit",
			StreamDeltas:   true,
			MaxOutputChars: 35,
			Timeout:        15 * time.Second,
		})
		if resLimit.Outcome != ModelInvokeOutputLimited || resLimit.StatefulSession || resLimit.Text == "" {
			t.Fatalf("output-limit result = %+v", resLimit)
		}
	})

	t.Run("rejects_non_managed_external_model", func(t *testing.T) {
		inv := makeInvoker(nil)
		defer inv.Close()
		res := inv.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:  "pi",
			Mode:         ModelInvokeText,
			Model:        "anthropic/claude-sonnet-4",
			Instructions: "Rules.",
			Input:        "Must not launch.",
			SessionKey:   "live:unmanaged",
			StreamDeltas: true,
			Timeout:      15 * time.Second,
		})
		if res.Outcome != ModelInvokeRuntimeUnavailable || res.StatefulSession {
			t.Fatalf("non-managed Pi session result = %+v, want %q", res, ModelInvokeRuntimeUnavailable)
		}
	})

	t.Run("background_non_streaming_session_key_bypasses_resident_pool", func(t *testing.T) {
		inv := makeInvoker(nil)
		defer inv.Close()
		// piSessionInvoke returns (zero, false) for background calls with a
		// SessionKey that neither stream deltas nor pin a session instance ID.
		installed, ok, err := inv.Lookup(t.Context(), "pi")
		if err != nil || !ok {
			t.Fatalf("lookup failed: ok=%v err=%v", ok, err)
		}
		if _, handled := inv.piSessionInvoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "pi",
			Mode:            ModelInvokeStructured,
			Model:           "localmodels-byok/model-a",
			ReasoningEffort: "low",
			Instructions:    "Background memory step.",
			Input:           "extract facts",
			OutputSchema:    schema,
			SessionKey:      "memory-task/1",
			Timeout:         15 * time.Second,
		}, installed); handled {
			t.Fatal("background non-streaming Pi call with SessionKey unexpectedly entered resident PiSessions pool")
		}
	})

	t.Run("warmup_length_failure_retains_stateful_session_for_turn_1_reuse", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "warm-turns.jsonl")
		inv := makeInvoker(map[string]string{
			"PI_MODEL_SESSION_FAKE_MODE":   "warmup-length-then-normal",
			"PI_MODEL_SESSION_FAKE_RECORD": recordPath,
		})
		defer inv.Close()

		warmRes := inv.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "pi",
			Mode:            ModelInvokeStructured,
			Model:           "localmodels-byok/model-a",
			ReasoningEffort: "none",
			Instructions:    "Short voice assistant.",
			Input:           "## Session Readiness",
			OutputSchema:    schema,
			SessionKey:      "live:warm-reuse",
			StreamDeltas:    true,
			Warmup:          true,
			Timeout:         15 * time.Second,
		})
		if warmRes.Outcome != ModelInvokeFailed ||
			warmRes.Reason != "Pi background response truncated by token limit (stop_reason=length)" ||
			!warmRes.StatefulSession ||
			warmRes.SessionInstanceID == "" {
			t.Fatalf("warmup result = %+v, want failed length with retained stateful session", warmRes)
		}

		turn1Res := inv.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:               "pi",
			Mode:                      ModelInvokeStructured,
			Model:                     "localmodels-byok/model-a",
			ReasoningEffort:           "none",
			Instructions:              "Short voice assistant.",
			Input:                     "USER: Hi",
			OutputSchema:              schema,
			SessionKey:                "live:warm-reuse",
			ExpectedSessionInstanceID: warmRes.SessionInstanceID,
			StreamDeltas:              true,
			Warmup:                    false,
			Timeout:                   15 * time.Second,
		})
		if turn1Res.Outcome != ModelInvokeCompleted ||
			!turn1Res.StatefulSession ||
			turn1Res.SessionInstanceID != warmRes.SessionInstanceID ||
			!strings.Contains(turn1Res.Text, "turn 2:") {
			t.Fatalf("turn 1 result = %+v, want completed reusing %q", turn1Res, warmRes.SessionInstanceID)
		}

		raw, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
		if len(lines) != 2 {
			t.Fatalf("expected 2 turns, got %d: %s", len(lines), raw)
		}
		var t1, t2 struct {
			PID int `json:"pid"`
		}
		if json.Unmarshal([]byte(lines[0]), &t1) != nil || json.Unmarshal([]byte(lines[1]), &t2) != nil || t1.PID != t2.PID {
			t.Fatalf("expected identical PID across retained warmup and turn 1: %s", raw)
		}
	})
}

func TestModelInvokerPiResidentSessionRealCLI(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture launches the POSIX pnpm Pi shim")
	}
	pi, err := filepath.Abs("../../../node_modules/.bin/pi")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(pi); err != nil {
		t.Skip("install Computer's pinned Pi with pnpm install to run the local endpoint fixture")
	}
	root := t.TempDir()
	var reqCount atomic.Int32
	payloads := make(chan string, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var payload json.RawMessage
		if req.URL.Path != "/v1/chat/completions" || json.NewDecoder(req.Body).Decode(&payload) != nil {
			t.Error("unexpected Pi model request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		n := reqCount.Add(1)
		payloads <- string(payload)
		w.Header().Set("Content-Type", "text/event-stream")
		reply := fmt.Sprintf(`{"speech":"reply-%d","tool_calls":[]}`, n)
		if _, err := fmt.Fprintf(w, `data: {"id":"test-%d","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":%q},"finish_reason":null}]}

data: {"id":"test-%d","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":%d,"completion_tokens":12,"total_tokens":%d}}

data: [DONE]

`, n, reply, n, 100*n, 100*n+12); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()

	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("models.json", fmt.Sprintf(`{"providers":{"localmodels-byok":{"baseUrl":%q,"api":"openai-completions","apiKey":"fixture","models":[{"id":"fixture","contextWindow":32768,"maxTokens":4096}]}}}`, server.URL+"/v1"))
	write("settings.json", `{"defaultProvider":"localmodels-byok","defaultModel":"fixture"}`)

	stableWorkDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	invoker := ModelInvoker{
		TempBase:      root,
		StableWorkDir: stableWorkDir,
		PiSessions:    &PiSessions{Root: filepath.Join(t.TempDir(), "pi-sessions")},
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: pi,
				Environment:    map[string]string{"HOME": root, "PI_CODING_AGENT_DIR": root, "PATH": os.Getenv("PATH")},
			}, runtimeType == "pi", nil
		},
	}
	defer invoker.Close()

	schema := json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"},"tool_calls":{"type":"array"}},"required":["speech","tool_calls"]}`)
	var deltas1, deltas2 []string

	t1Start := time.Now()
	res1 := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "low",
		Instructions:       "Fixture live instructions.",
		Input:              "First spoken turn.",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi:0",
		Timeout:            15 * time.Second,
		OnDelta:            func(chunk string) { deltas1 = append(deltas1, chunk) },
	})
	t1Dur := time.Since(t1Start)
	if res1.Outcome != ModelInvokeCompleted || !res1.StatefulSession || res1.Text != `{"speech":"reply-1","tool_calls":[]}` || res1.Model != "localmodels-byok/fixture" {
		t.Fatalf("real Pi turn 1 = %+v", res1)
	}
	if strings.Join(deltas1, "") != res1.Text {
		t.Fatalf("real Pi turn 1 deltas = %q", deltas1)
	}
	p1 := decodePiCapturedRequest(t, <-payloads)
	if p1.Budget != nil {
		t.Fatal("unexpected reasoning budget on the streamed request")
	}
	if len(p1.Messages) != 2 || p1.ResponseFormat == nil || p1.ResponseFormat.Type != "json_schema" {
		t.Fatalf("turn 1 captured = %+v", p1)
	}

	t2Start := time.Now()
	res2 := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "low",
		Instructions:       "Fixture live instructions.",
		Input:              "Second spoken turn.",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi:0",
		Timeout:            15 * time.Second,
		OnDelta:            func(chunk string) { deltas2 = append(deltas2, chunk) },
	})
	t2Dur := time.Since(t2Start)
	if res2.Outcome != ModelInvokeCompleted || !res2.StatefulSession || res2.Text != `{"speech":"reply-2","tool_calls":[]}` {
		t.Fatalf("real Pi turn 2 = %+v", res2)
	}
	if strings.Join(deltas2, "") != res2.Text {
		t.Fatalf("real Pi turn 2 deltas = %q", deltas2)
	}
	p2 := decodePiCapturedRequest(t, <-payloads)
	if p2.Budget != nil {
		t.Fatal("unexpected reasoning budget on the streamed request")
	}
	// Turn 2 must preserve Turn 1's conversation history in-memory (system, user1, assistant1, user2).
	if len(p2.Messages) != 4 ||
		piCapturedMessageText(t, p2.Messages[0].Content) != piCapturedMessageText(t, p1.Messages[0].Content) ||
		piCapturedMessageText(t, p2.Messages[1].Content) != "First spoken turn." ||
		piCapturedMessageText(t, p2.Messages[2].Content) != `{"speech":"reply-1","tool_calls":[]}` ||
		piCapturedMessageText(t, p2.Messages[3].Content) != "Second spoken turn." {
		t.Fatalf("turn 2 did not preserve stateful prefix history: %+v", p2.Messages)
	}
	if p2.ResponseFormat == nil || p2.ResponseFormat.Type != "json_schema" {
		t.Fatalf("turn 2 missing native json_schema response_format: %+v", p2.ResponseFormat)
	}
	t.Logf("real Pi latency: turn1(cold)=%v turn2(warm)=%v", t1Dur, t2Dur)
}

func TestModelInvokerPiResidentSessionLocalOMLXSamplingLoopback(t *testing.T) {
	t.Parallel()

	capturedCh := make(chan piCapturedHTTPRequest, 8)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.URL.Path != "/v1/chat/completions" || json.NewDecoder(r.Body).Decode(&body) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		capturedCh <- piCapturedHTTPRequest{Body: body, Headers: r.Header.Clone()}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"reply":"{\"speech\":\"ok\",\"tool_calls\":[]}"}`))
	}))
	defer server.Close()

	stubBin := writePiRPCHttpCaptureStub(t, server.URL)
	root := t.TempDir()
	agentDir := filepath.Join(root, "agent")
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	modelsJSON := fmt.Sprintf(`{"providers":{"localmodels-lib-omlx-qwen36":{"baseUrl":%q,"api":"openai-completions","apiKey":"fixture","models":[{"id":"Qwen3.6-35B-A3B"}]},"localmodels-byok":{"baseUrl":%q,"api":"openai-completions","apiKey":"fixture","models":[{"id":"gpt-4o"},{"id":"claude-3-5-sonnet-20241022"}]}}}`, server.URL+"/v1", server.URL+"/v1")
	if err := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(modelsJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	invoker := ModelInvoker{
		TempBase:      root,
		StableWorkDir: t.TempDir(),
		PiSessions:    &PiSessions{Root: filepath.Join(t.TempDir(), "pi-sessions")},
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: stubBin,
				Version:        "1.5.2",
				Environment: map[string]string{
					"HOME":                root,
					"PI_CODING_AGENT_DIR": agentDir,
					"PATH":                os.Getenv("PATH"),
				},
			}, runtimeType == "pi", nil
		},
	}
	defer invoker.Close()

	schema := json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"},"tool_calls":{"type":"array"}},"required":["speech","tool_calls"]}`)

	// 1. Resident local oMLX Qwen3.6 session emits all extended samplers + json_schema across reused turns.
	for turn := 1; turn <= 2; turn++ {
		res := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:        "pi",
			Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
			LocalEngine:        "omlx",
			Mode:               ModelInvokeStructured,
			ReasoningEffort:    "none",
			Instructions:       "Short voice assistant.",
			Input:              fmt.Sprintf("turn %d", turn),
			OutputSchema:       schema,
			PiNativeJSONSchema: true,
			SessionKey:         "voice-live:omlx-qwen36",
			StreamDeltas:       true,
			Timeout:            15 * time.Second,
		})
		if res.Outcome != ModelInvokeCompleted || !res.StatefulSession {
			t.Fatalf("resident local oMLX turn %d = %+v", turn, res)
		}
		req := <-capturedCh
		if req.Body["temperature"] != 0.7 ||
			req.Body["top_p"] != 0.8 ||
			req.Body["top_k"] != float64(20) ||
			req.Body["min_p"] != 0.0 ||
			req.Body["presence_penalty"] != 0.5 ||
			req.Body["repetition_penalty"] != 1.0 {
			t.Fatalf("resident local oMLX turn %d missing extended samplers: %+v", turn, req.Body)
		}
		rf, _ := req.Body["response_format"].(map[string]any)
		if rf["type"] != "json_schema" {
			t.Fatalf("resident local oMLX turn %d missing json_schema: %+v", turn, req.Body)
		}
	}

	// 2. Resident cloud/BYOK session NEVER receives local-only samplers.
	for _, cloudModel := range []string{
		"localmodels-byok/gpt-4o",
		"localmodels-byok/claude-3-5-sonnet-20241022",
	} {
		resCloud := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:     "pi",
			Model:           cloudModel,
			LocalEngine:     "omlx",
			Mode:            ModelInvokeText,
			ReasoningEffort: "none",
			Instructions:    "Short voice assistant.",
			Input:           "hello cloud",
			SessionKey:      "voice-live:" + cloudModel,
			StreamDeltas:    true,
			Timeout:         15 * time.Second,
		})
		if resCloud.Outcome != ModelInvokeCompleted || !resCloud.StatefulSession {
			t.Fatalf("resident cloud %s = %+v", cloudModel, resCloud)
		}
		reqCloud := <-capturedCh
		for _, forbidden := range []string{"top_k", "min_p", "presence_penalty", "repetition_penalty"} {
			if _, leaked := reqCloud.Body[forbidden]; leaked {
				t.Fatalf("resident cloud %s leaked local sampler %q: %+v", cloudModel, forbidden, reqCloud.Body)
			}
		}
	}
}

func TestModelInvokerPiResidentSessionSavedPrecisionAndByokPrefixRealCLI(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture launches the POSIX pnpm Pi shim")
	}
	pi, err := filepath.Abs("../../../node_modules/.bin/pi")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(pi); err != nil {
		t.Skip("install Computer's pinned Pi with pnpm install to run the real Pi CLI fixture")
	}
	root := t.TempDir()
	capturedCh := make(chan piCapturedHTTPRequest, 12)
	var reqCount atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		if req.URL.Path != "/v1/chat/completions" || json.NewDecoder(req.Body).Decode(&body) != nil {
			t.Error("unexpected Pi model request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		n := reqCount.Add(1)
		capturedCh <- piCapturedHTTPRequest{Body: body, Headers: req.Header.Clone()}
		w.Header().Set("Content-Type", "text/event-stream")
		reply := fmt.Sprintf(`{"speech":"reply-%d","tool_calls":[]}`, n)
		_, _ = fmt.Fprintf(w, `data: {"id":"test-%d","object":"chat.completion.chunk","created":1,"model":"Qwen3.6-35B-A3B","choices":[{"index":0,"delta":{"role":"assistant","content":%q},"finish_reason":null}]}

data: {"id":"test-%d","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":%d,"completion_tokens":12,"total_tokens":%d}}

data: [DONE]

`, n, reply, n, 100*n, 100*n+12)
	}))
	defer server.Close()

	modelsJSON := fmt.Sprintf(`{"providers":{"localmodels-lib-omlx-qwen36":{"baseUrl":%q,"api":"openai-completions","apiKey":"fixture","models":[{"id":"Qwen3.6-35B-A3B","contextWindow":65536,"maxTokens":8192},{"id":"Qwen3.6-PartialSaved","samplingParams":{"temperature":0.17,"top_p":0.83,"top_k":13},"samplingParamsByThinkingLevel":{"off":{"top_k":11}},"contextWindow":65536,"maxTokens":8192},{"id":"Qwen3.6-FullSaved","samplingParams":{"temperature":0.17,"top_p":0.83,"top_k":13,"min_p":0.1,"presence_penalty":0.25,"repetition_penalty":1.3},"samplingParamsByThinkingLevel":{"off":{"top_k":11}},"contextWindow":65536,"maxTokens":8192},{"id":"localmodels-byok-Qwen3.6","contextWindow":65536,"maxTokens":8192}]}}}`, server.URL+"/v1")
	if err := os.WriteFile(filepath.Join(root, "models.json"), []byte(modelsJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "settings.json"), []byte(`{"defaultProvider":"localmodels-lib-omlx-qwen36","defaultModel":"Qwen3.6-35B-A3B"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	stableWorkDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	invoker := ModelInvoker{
		TempBase:      root,
		StableWorkDir: stableWorkDir,
		PiSessions:    &PiSessions{Root: filepath.Join(t.TempDir(), "pi-sessions")},
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: pi,
				Environment:    map[string]string{"HOME": root, "PI_CODING_AGENT_DIR": root, "PATH": os.Getenv("PATH")},
			}, runtimeType == "pi", nil
		},
	}
	defer invoker.Close()

	schema := json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"},"tool_calls":{"type":"array"}},"required":["speech","tool_calls"]}`)

	// 1. Resident precision & invalid-to-valid refresh: 5th-decimal top_p changes
	// (0.81231 -> 0.81232) and invalid (1.00001 -> fallback 0.8) to valid
	// (0.99999) immediately take effect without serving stale sampling values.
	for idx, tc := range []struct {
		reqTopP  float64
		wantTopP float64
	}{
		{reqTopP: 0.81231, wantTopP: 0.81231},
		{reqTopP: 0.81232, wantTopP: 0.81232},
		{reqTopP: 1.00001, wantTopP: 0.8},
		{reqTopP: 0.99999, wantTopP: 0.99999},
	} {
		p := tc.reqTopP
		resPrec := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:        "pi",
			Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
			LocalEngine:        "omlx",
			Mode:               ModelInvokeStructured,
			ReasoningEffort:    "none",
			TopP:               &p,
			Instructions:       "Short voice assistant.",
			Input:              fmt.Sprintf("precision turn %d", idx+1),
			OutputSchema:       schema,
			PiNativeJSONSchema: true,
			SessionKey:         "voice-live:real-pi-precision",
			StreamDeltas:       true,
			Timeout:            15 * time.Second,
		})
		if resPrec.Outcome != ModelInvokeCompleted || !resPrec.StatefulSession {
			t.Fatalf("real Pi resident precision turn %d = %+v", idx+1, resPrec)
		}
		reqPrec := <-capturedCh
		if reqPrec.Body["top_p"] != tc.wantTopP {
			t.Fatalf("real Pi resident precision turn %d top_p = %v, want %v (body=%+v)", idx+1, reqPrec.Body["top_p"], tc.wantTopP, reqPrec.Body)
		}
	}

	// 2. All six saved values survive intact over family defaults in resident mode.
	resFullSaved := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-FullSaved",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Short voice assistant.",
		Input:              "full saved turn",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi-full-saved",
		StreamDeltas:       true,
		Timeout:            15 * time.Second,
	})
	if resFullSaved.Outcome != ModelInvokeCompleted || !resFullSaved.StatefulSession {
		t.Fatalf("real Pi resident full saved = %+v", resFullSaved)
	}
	reqFullSaved := <-capturedCh
	if reqFullSaved.Body["temperature"] != 0.17 ||
		reqFullSaved.Body["top_p"] != 0.83 ||
		reqFullSaved.Body["top_k"] != float64(11) ||
		reqFullSaved.Body["min_p"] != 0.1 ||
		reqFullSaved.Body["presence_penalty"] != 0.25 ||
		reqFullSaved.Body["repetition_penalty"] != 1.3 {
		t.Fatalf("real Pi resident full saved sampling overwritten: %+v", reqFullSaved.Body)
	}

	// 3. Partial saved overrides survive while unset extended samplers receive profile defaults.
	resSaved := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-PartialSaved",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Short voice assistant.",
		Input:              "partial saved turn",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi-partial-saved",
		StreamDeltas:       true,
		Timeout:            15 * time.Second,
	})
	if resSaved.Outcome != ModelInvokeCompleted || !resSaved.StatefulSession {
		t.Fatalf("real Pi resident partial saved = %+v", resSaved)
	}
	reqSaved := <-capturedCh
	if reqSaved.Body["temperature"] != 0.17 ||
		reqSaved.Body["top_p"] != 0.83 ||
		reqSaved.Body["top_k"] != float64(11) ||
		reqSaved.Body["min_p"] != 0.0 ||
		reqSaved.Body["presence_penalty"] != 0.5 ||
		reqSaved.Body["repetition_penalty"] != 1.0 {
		t.Fatalf("real Pi resident partial saved mismatch: %+v", reqSaved.Body)
	}

	// 4. Local model named "localmodels-byok-*" retains oMLX sampling in resident mode.
	resByokPrefix := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/localmodels-byok-Qwen3.6",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Short voice assistant.",
		Input:              "byok-prefix local turn",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi-byok-prefix",
		StreamDeltas:       true,
		Timeout:            15 * time.Second,
	})
	if resByokPrefix.Outcome != ModelInvokeCompleted || !resByokPrefix.StatefulSession {
		t.Fatalf("real Pi resident localmodels-byok-* model = %+v", resByokPrefix)
	}
	reqByokPrefix := <-capturedCh
	if reqByokPrefix.Body["temperature"] != 0.7 ||
		reqByokPrefix.Body["top_p"] != 0.8 ||
		reqByokPrefix.Body["top_k"] != float64(20) ||
		reqByokPrefix.Body["min_p"] != 0.0 ||
		reqByokPrefix.Body["presence_penalty"] != 0.5 ||
		reqByokPrefix.Body["repetition_penalty"] != 1.0 {
		t.Fatalf("real Pi resident localmodels-byok-* local model omitted samplers: %+v", reqByokPrefix.Body)
	}
}

func TestModelInvokerPiResidentSessionLocalOMLXSamplingRealCLI(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture launches the POSIX pnpm Pi shim")
	}
	pi, err := filepath.Abs("../../../node_modules/.bin/pi")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(pi); err != nil {
		t.Skip("install Computer's pinned Pi with pnpm install to run the real Pi CLI fixture")
	}
	root := t.TempDir()
	capturedCh := make(chan piCapturedHTTPRequest, 8)
	var reqCount atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		if req.URL.Path != "/v1/chat/completions" || json.NewDecoder(req.Body).Decode(&body) != nil {
			t.Error("unexpected Pi model request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		n := reqCount.Add(1)
		capturedCh <- piCapturedHTTPRequest{Body: body, Headers: req.Header.Clone()}
		w.Header().Set("Content-Type", "text/event-stream")
		reply := fmt.Sprintf(`{"speech":"reply-%d","tool_calls":[]}`, n)
		_, _ = fmt.Fprintf(w, `data: {"id":"test-%d","object":"chat.completion.chunk","created":1,"model":"Qwen3.6-35B-A3B","choices":[{"index":0,"delta":{"role":"assistant","content":%q},"finish_reason":null}]}

data: {"id":"test-%d","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":%d,"completion_tokens":12,"total_tokens":%d}}

data: [DONE]

`, n, reply, n, 100*n, 100*n+12)
	}))
	defer server.Close()

	modelsJSON := fmt.Sprintf(`{"providers":{"localmodels-lib-omlx-qwen36":{"baseUrl":%q,"api":"openai-completions","apiKey":"fixture","models":[{"id":"Qwen3.6-35B-A3B","contextWindow":65536,"maxTokens":8192},{"id":"localmodels-byok-lab/Qwen3.6-35B-A3B","contextWindow":65536,"maxTokens":8192}]},"localmodels-byok":{"baseUrl":%q,"api":"openai-completions","apiKey":"fixture","models":[{"id":"gpt-4o","contextWindow":128000,"maxTokens":4096},{"id":"claude-3-5-sonnet-20241022","contextWindow":200000,"maxTokens":4096}]}}}`, server.URL+"/v1", server.URL+"/v1")
	if err := os.WriteFile(filepath.Join(root, "models.json"), []byte(modelsJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "settings.json"), []byte(`{"defaultProvider":"localmodels-byok","defaultModel":"gpt-4o"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	stableWorkDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	invoker := ModelInvoker{
		TempBase:      root,
		StableWorkDir: stableWorkDir,
		PiSessions:    &PiSessions{Root: filepath.Join(t.TempDir(), "pi-sessions")},
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: pi,
				Environment:    map[string]string{"HOME": root, "PI_CODING_AGENT_DIR": root, "PATH": os.Getenv("PATH")},
			}, runtimeType == "pi", nil
		},
	}
	defer invoker.Close()

	schema := json.RawMessage(`{"type":"object","properties":{"speech":{"type":"string"},"tool_calls":{"type":"array"}},"required":["speech","tool_calls"]}`)
	for turn := 1; turn <= 2; turn++ {
		res := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:        "pi",
			Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
			LocalEngine:        "omlx",
			Mode:               ModelInvokeStructured,
			ReasoningEffort:    "none",
			Instructions:       "Short voice assistant.",
			Input:              fmt.Sprintf("spoken turn %d", turn),
			OutputSchema:       schema,
			PiNativeJSONSchema: true,
			SessionKey:         "voice-live:real-pi-omlx",
			StreamDeltas:       true,
			Timeout:            15 * time.Second,
		})
		if res.Outcome != ModelInvokeCompleted || !res.StatefulSession {
			t.Fatalf("real Pi resident local oMLX turn %d = %+v", turn, res)
		}
		req := <-capturedCh
		if req.Body["temperature"] != 0.7 ||
			req.Body["top_p"] != 0.8 ||
			req.Body["top_k"] != float64(20) ||
			req.Body["min_p"] != 0.0 ||
			req.Body["presence_penalty"] != 0.5 ||
			req.Body["repetition_penalty"] != 1.0 {
			t.Fatalf("real Pi resident local oMLX turn %d missing extended samplers: %+v", turn, req.Body)
		}
		rf, _ := req.Body["response_format"].(map[string]any)
		if rf["type"] != "json_schema" {
			t.Fatalf("real Pi resident local oMLX turn %d missing json_schema: %+v", turn, req.Body)
		}
	}

	// Slash-containing local model ID under a local provider retains full oMLX
	// sampling in resident sessions.
	resNestedLocal := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/localmodels-byok-lab/Qwen3.6-35B-A3B",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Short voice assistant.",
		Input:              "nested local model turn",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi-nested-local",
		StreamDeltas:       true,
		Timeout:            15 * time.Second,
	})
	if resNestedLocal.Outcome != ModelInvokeCompleted || !resNestedLocal.StatefulSession {
		t.Fatalf("real Pi resident nested local oMLX = %+v", resNestedLocal)
	}
	reqNestedLocal := <-capturedCh
	if reqNestedLocal.Body["temperature"] != 0.7 ||
		reqNestedLocal.Body["top_p"] != 0.8 ||
		reqNestedLocal.Body["top_k"] != float64(20) ||
		reqNestedLocal.Body["min_p"] != 0.0 ||
		reqNestedLocal.Body["presence_penalty"] != 0.5 ||
		reqNestedLocal.Body["repetition_penalty"] != 1.0 {
		t.Fatalf("real Pi resident nested local oMLX missing extended samplers: %+v", reqNestedLocal.Body)
	}

	// Empty model with an oMLX engine hint while Pi defaults to BYOK GPT-4o must
	// not leak generic family defaults onto the cloud default model.
	resEmptyDefault := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Short voice assistant.",
		Input:              "default cloud turn",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi-empty-default",
		StreamDeltas:       true,
		Timeout:            15 * time.Second,
	})
	if resEmptyDefault.Outcome != ModelInvokeCompleted || !resEmptyDefault.StatefulSession {
		t.Fatalf("real Pi resident empty-model BYOK default = %+v", resEmptyDefault)
	}
	reqEmptyDefault := <-capturedCh
	for _, forbidden := range []string{"temperature", "top_p", "top_k", "min_p", "presence_penalty", "repetition_penalty"} {
		if _, leaked := reqEmptyDefault.Body[forbidden]; leaked {
			t.Fatalf("real Pi resident empty-model BYOK default leaked %q: %+v", forbidden, reqEmptyDefault.Body)
		}
	}

	// Malformed native JSON schemas (empty, whitespace-only, non-JSON
	// surrounding whitespace, invalid UTF-8) fail cleanly directly inside the
	// resident session wrapper without falling back to one-shot or spawning Pi.
	installedPi, okPi, errPi := invoker.Lookup(t.Context(), "pi")
	if errPi != nil || !okPi {
		t.Fatalf("Lookup(pi) = %v, %v", okPi, errPi)
	}
	for _, badSchema := range []json.RawMessage{
		nil,
		json.RawMessage(""),
		json.RawMessage(" \r\n\t "),
		json.RawMessage(`{"type":`),
		json.RawMessage("\f{}"),
		json.RawMessage("{}\v"),
		json.RawMessage("\u00a0{}"),
		json.RawMessage("{\"type\":\"object\",\"title\":\"\xff\"}"),
	} {
		badReq := ModelInvokeRequest{
			RuntimeType:        "pi",
			Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
			LocalEngine:        "omlx",
			Mode:               ModelInvokeStructured,
			ReasoningEffort:    "none",
			Instructions:       "Short voice assistant.",
			Input:              "bad schema turn",
			OutputSchema:       badSchema,
			PiNativeJSONSchema: true,
			SessionKey:         "voice-live:real-pi-bad-schema",
			StreamDeltas:       true,
			Timeout:            15 * time.Second,
		}
		resDirect, handled := invoker.piSessionInvoke(t.Context(), badReq, installedPi)
		if !handled || resDirect.Outcome != ModelInvokeFailed || resDirect.Reason != "Pi native output schema is invalid" {
			t.Fatalf("piSessionInvoke(%q) = %+v, handled=%v; want handled failed invalid schema", string(badSchema), resDirect, handled)
		}
		resBadSchema := invoker.Invoke(t.Context(), badReq)
		if resBadSchema.Outcome != ModelInvokeFailed || resBadSchema.Reason != "Pi native output schema is invalid" {
			t.Fatalf("real Pi resident malformed native schema %q = %+v", string(badSchema), resBadSchema)
		}
	}

	// RFC 8259 whitespace-padded valid JSON object succeeds in resident mode
	// and sends response_format json_schema.
	resPadded := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Short voice assistant.",
		Input:              "padded schema turn",
		OutputSchema:       json.RawMessage(" \r\n\t {\"type\":\"object\"}\n "),
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi-padded-schema",
		StreamDeltas:       true,
		Timeout:            15 * time.Second,
	})
	if resPadded.Outcome != ModelInvokeCompleted || !resPadded.StatefulSession {
		t.Fatalf("real Pi resident padded schema = %+v", resPadded)
	}
	reqPadded := <-capturedCh
	rfPadded, _ := reqPadded.Body["response_format"].(map[string]any)
	if rfPadded["type"] != "json_schema" {
		t.Fatalf("real Pi resident padded schema missing json_schema: %+v", reqPadded.Body)
	}

	// Plain-text resident call succeeds even when PiNativeJSONSchema capability
	// flag is set alongside nil OutputSchema (matching daemon/model_invoke.go).
	resTextResident := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeText,
		ReasoningEffort:    "none",
		Instructions:       "Short voice assistant.",
		Input:              "plain text resident turn",
		PiNativeJSONSchema: true,
		SessionKey:         "voice-live:real-pi-text-cap",
		StreamDeltas:       true,
		Timeout:            15 * time.Second,
	})
	if resTextResident.Outcome != ModelInvokeCompleted || !resTextResident.StatefulSession {
		t.Fatalf("real Pi resident text with PiNativeJSONSchema capability = %+v", resTextResident)
	}
	reqTextResident := <-capturedCh
	if _, hasRF := reqTextResident.Body["response_format"]; hasRF {
		t.Fatalf("real Pi resident text unexpectedly sent response_format: %+v", reqTextResident.Body)
	}

	resCloud := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:     "pi",
		Model:           "localmodels-byok/gpt-4o",
		LocalEngine:     "omlx",
		Mode:            ModelInvokeText,
		ReasoningEffort: "none",
		Instructions:    "Short voice assistant.",
		Input:           "hello cloud",
		SessionKey:      "voice-live:real-pi-cloud",
		StreamDeltas:    true,
		Timeout:         15 * time.Second,
	})
	if resCloud.Outcome != ModelInvokeCompleted || !resCloud.StatefulSession {
		t.Fatalf("real Pi resident cloud gpt-4o = %+v", resCloud)
	}
	reqCloud := <-capturedCh
	for _, forbidden := range []string{"temperature", "top_p", "top_k", "min_p", "presence_penalty", "repetition_penalty"} {
		if _, leaked := reqCloud.Body[forbidden]; leaked {
			t.Fatalf("real Pi resident cloud gpt-4o leaked sampler %q: %+v", forbidden, reqCloud.Body)
		}
	}
}
