package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestModelInvokerPi(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("fixture launches the POSIX pnpm Pi shim")
	}
	const structuredReply, textReply = `{"answer":"local"}`, "Local model reply."
	pi, err := filepath.Abs("../../../node_modules/.bin/pi")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(pi); err != nil {
		t.Skip("install Computer's pinned Pi with pnpm install to run the local endpoint fixture")
	}
	root := t.TempDir()
	payloads := make(chan string, 4)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var payload json.RawMessage
		if req.URL.Path != "/v1/chat/completions" || json.NewDecoder(req.Body).Decode(&payload) != nil {
			t.Error("unexpected Pi model request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		select {
		case payloads <- string(payload):
		default:
			t.Error("unexpected additional local model request")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		reply := textReply
		if strings.Contains(string(payload), "matching the JSON Schema below") || strings.Contains(string(payload), `"response_format"`) {
			reply = structuredReply
		}
		if _, err := fmt.Fprintf(w, `data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":%q},"finish_reason":null}]}

data: {"id":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]

`, reply); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("models.json", fmt.Sprintf(`{"providers":{"localmodels-byok":{"baseUrl":%q,"api":"openai-completions","apiKey":"fixture","models":[{"id":"fixture"},{"id":"fixture-alt"}]}}}`, server.URL+"/v1"))
	write("settings.json", `{"defaultProvider":"localmodels-byok","defaultModel":"fixture"}`)
	stableWorkDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	invoker := ModelInvoker{
		TempBase:      root,
		StableWorkDir: stableWorkDir,
		Lookup: func(_ context.Context, runtime string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: pi,
				Environment:    map[string]string{"HOME": root, "PI_CODING_AGENT_DIR": root, "PATH": os.Getenv("PATH")},
			}, runtime == "pi", nil
		},
	}
	schema := json.RawMessage(`{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}`)
	wantSystem := "Fixture instructions.\n\n<cwd>\n" + stableWorkDir + "\n</cwd>"
	for _, mode := range []string{ModelInvokeStructured, ModelInvokeText} {
		t.Run(mode, func(t *testing.T) {
			request := ModelInvokeRequest{RuntimeType: "pi", Mode: mode, ReasoningEffort: "low", Instructions: "Fixture instructions.", Input: "Fixture source.", Timeout: 15 * time.Second}
			want := textReply
			wantUser := "Fixture source."
			if mode == ModelInvokeStructured {
				want = structuredReply
				request.OutputSchema = schema
				wantUser = structuredModelInvokeInput(request)
			}
			result := invoker.Invoke(t.Context(), request)
			if result.Outcome != ModelInvokeCompleted || result.Text != want || result.Model != "localmodels-byok/fixture" {
				t.Fatalf("Pi invocation = %+v", result)
			}
			payload := <-payloads
			captured := decodePiCapturedRequest(t, payload)
			if strings.Contains(payload, `"tools":[{`) || captured.ResponseFormat != nil {
				t.Fatalf("unexpected tools or response_format in default Pi request: %s", payload)
			}
			if len(captured.Messages) != 2 ||
				piCapturedMessageText(t, captured.Messages[0].Content) != wantSystem ||
				piCapturedMessageText(t, captured.Messages[1].Content) != wantUser {
				t.Fatalf("unexpected messages in Pi request (wantSystem=%q): %s", wantSystem, payload)
			}
		})
	}
	t.Run("structured native json_schema for llama.cpp", func(t *testing.T) {
		request := ModelInvokeRequest{
			RuntimeType:        "pi",
			Mode:               ModelInvokeStructured,
			ReasoningEffort:    "low",
			Instructions:       "Fixture instructions.",
			Input:              "Fixture source.",
			OutputSchema:       schema,
			PiNativeJSONSchema: true,
			Timeout:            15 * time.Second,
		}
		result := invoker.Invoke(t.Context(), request)
		if result.Outcome != ModelInvokeCompleted || result.Text != structuredReply || result.Model != "localmodels-byok/fixture" {
			t.Fatalf("Pi native json_schema invocation = %+v", result)
		}
		payload := <-payloads
		captured := decodePiCapturedRequest(t, payload)
		if !captured.Stream || captured.Model != "fixture" || strings.Contains(payload, `"tools":[{`) {
			t.Fatalf("extension merge altered baseline request fields: %s", payload)
		}
		if len(captured.Messages) != 2 ||
			piCapturedMessageText(t, captured.Messages[0].Content) != wantSystem ||
			piCapturedMessageText(t, captured.Messages[1].Content) != "Fixture source." {
			t.Fatalf("native json_schema call mutated static system or user prompt (wantSystem=%q): %s", wantSystem, payload)
		}
		if captured.Budget != nil {
			t.Fatal("ordinary model call received a reasoning budget")
		}
		if captured.ResponseFormat == nil ||
			captured.ResponseFormat.Type != "json_schema" ||
			captured.ResponseFormat.JSONSchema == nil ||
			captured.ResponseFormat.JSONSchema.Name != "structured_output" ||
			!captured.ResponseFormat.JSONSchema.Strict ||
			string(captured.ResponseFormat.JSONSchema.Schema) != string(schema) {
			t.Fatalf("unexpected response_format in native json_schema request: %s", payload)
		}
	})
	t.Run("explicit model overrides Pi default", func(t *testing.T) {
		request := ModelInvokeRequest{
			RuntimeType: "pi", Model: "localmodels-byok/fixture-alt", Mode: ModelInvokeText,
			ReasoningEffort: "low", Instructions: "Fixture instructions.", Input: "Fixture source.", Timeout: 15 * time.Second,
		}
		result := invoker.Invoke(t.Context(), request)
		if result.Outcome != ModelInvokeCompleted || result.Text != textReply || result.Model != "localmodels-byok/fixture-alt" {
			t.Fatalf("Pi explicit model invocation = %+v", result)
		}
		payload := <-payloads
		if !strings.Contains(payload, `"model":"fixture-alt"`) {
			t.Fatalf("unexpected request payload for explicit model: %s", payload)
		}
	})
	t.Run("non-managed external model is rejected without calling upstream", func(t *testing.T) {
		request := ModelInvokeRequest{
			RuntimeType: "pi", Model: "anthropic/claude-sonnet-4", Mode: ModelInvokeText,
			ReasoningEffort: "low", Instructions: "Fixture instructions.", Input: "Must not be sent.", Timeout: 15 * time.Second,
		}
		result := invoker.Invoke(t.Context(), request)
		if result.Outcome != ModelInvokeRuntimeUnavailable {
			t.Fatalf("Pi non-managed model invocation = %+v, want %q", result, ModelInvokeRuntimeUnavailable)
		}
		select {
		case <-payloads:
			t.Fatal("sent a prompt for a rejected external model")
		default:
		}
	})
	t.Run("file tools are not enabled", func(t *testing.T) {
		result := invoker.Invoke(t.Context(), ModelInvokeRequest{RuntimeType: "pi", Mode: ModelInvokeWorkspace, Input: "Must not be sent.", Timeout: 15 * time.Second})
		if result.Outcome != ModelInvokeUnsupported || !strings.Contains(result.Reason, "file tools") {
			t.Fatalf("Pi invocation = %+v", result)
		}
		select {
		case <-payloads:
			t.Fatal("sent a prompt for a workspace call")
		default:
		}
	})
}

type piCapturedMessage struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
}

type piCapturedChatRequest struct {
	Budget         *int                `json:"reasoning_budget_tokens"`
	Model          string              `json:"model"`
	Stream         bool                `json:"stream"`
	Messages       []piCapturedMessage `json:"messages"`
	ResponseFormat *struct {
		Type       string `json:"type"`
		JSONSchema *struct {
			Name   string          `json:"name"`
			Strict bool            `json:"strict"`
			Schema json.RawMessage `json:"schema"`
		} `json:"json_schema"`
	} `json:"response_format"`
}

func decodePiCapturedRequest(t *testing.T, payload string) piCapturedChatRequest {
	t.Helper()
	var parsed piCapturedChatRequest
	if err := json.Unmarshal([]byte(payload), &parsed); err != nil {
		t.Fatalf("decode Pi request payload: %v: %s", err, payload)
	}
	return parsed
}

func piCapturedMessageText(t *testing.T, raw json.RawMessage) string {
	t.Helper()
	var plain string
	if err := json.Unmarshal(raw, &plain); err == nil {
		return plain
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &parts); err != nil {
		t.Fatalf("decode Pi message content %s: %v", raw, err)
	}
	var b strings.Builder
	for _, part := range parts {
		b.WriteString(part.Text)
	}
	return b.String()
}

func TestClassifyPiModelInvokeFailureSanitizesAndDistinguishesCauses(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name        string
		err         error
		failureCode string
		answerError string
		wantOutcome string
		wantReason  string
	}{
		{
			name:        "llama-server 65K context overflow",
			answerError: `POST http://127.0.0.1:18100/v1/chat/completions Bearer sk-secret: {"error":{"type":"exceed_context_size_error","message":"request (70000 tokens) exceeds the available context size (65536 tokens)"}}`,
			wantOutcome: ModelInvokeContextTooLong,
			wantReason:  "Model invocation prompt exceeds the model context window",
		},
		{
			name:        "llama-server top-level numeric code context overflow",
			answerError: `POST http://127.0.0.1:18100/v1/chat/completions: 400 {"type":"exceed_context_size_error","code":400,"message":"too long"}`,
			wantOutcome: ModelInvokeContextTooLong,
			wantReason:  "Model invocation prompt exceeds the model context window",
		},
		{
			name:        "llama-server top-level type-only context overflow",
			answerError: `POST http://127.0.0.1:18100/v1/chat/completions: {"type":"exceed_context_size_error"}`,
			wantOutcome: ModelInvokeContextTooLong,
			wantReason:  "Model invocation prompt exceeds the model context window",
		},
		{
			name:        "Pi stopReason=length context overflow failure code",
			failureCode: "context_too_long",
			answerError: "Pi assistant response truncated by token limit (stopReason=length) https://secret.example/v1",
			wantOutcome: ModelInvokeContextTooLong,
			wantReason:  "Model invocation prompt exceeds the model context window",
		},
		{
			name:        "Pi stopReason=length output cap without context overflow stays failed",
			failureCode: "",
			answerError: "Pi assistant response truncated by token limit (stopReason=length) https://secret.example/v1",
			wantOutcome: ModelInvokeFailed,
			wantReason:  "Pi background call did not complete",
		},
		{
			name:        "structured JSON model_not_found routes through shared native classification",
			failureCode: "model_unavailable",
			answerError: `POST https://secret.example/v1/chat/completions: {"error":{"code":"model_not_found","message":"model missing"}}`,
			wantOutcome: ModelInvokeRuntimeIncompatible,
			wantReason:  "Pi background model is not available",
		},
		{
			name:        "status-only 401 maps through diagnosticFailureCode",
			answerError: "401: unauthorized on https://secret.example/v1",
			wantOutcome: ModelInvokeAuthRequired,
			wantReason:  "Pi background authentication is required",
		},
		{
			name:        "status-only 401 no body maps through diagnosticFailureCode",
			answerError: "401 status code (no body)",
			wantOutcome: ModelInvokeAuthRequired,
			wantReason:  "Pi background authentication is required",
		},
		{
			name:        "status-only 503 maps through diagnosticFailureCode",
			answerError: "503: service unavailable on https://secret.example/v1",
			wantOutcome: ModelInvokeRuntimeUnavailable,
			wantReason:  "Pi background model service is unavailable",
		},
		{
			name:        "status-only 400 stays failed",
			answerError: "400: bad request on https://secret.example/v1",
			wantOutcome: ModelInvokeFailed,
			wantReason:  "Pi background call did not complete",
		},
		{
			name:        "local server POSIX ECONNREFUSED",
			answerError: "fetch failed: connect ECONNREFUSED 127.0.0.1:18100",
			wantOutcome: ModelInvokeRuntimeUnavailable,
			wantReason:  "Pi background model service is unavailable",
		},
		{
			name:        "structured JSON invalid_api_key",
			answerError: `POST https://secret.example/v1/chat/completions: {"error":{"code":"invalid_api_key","message":"bad key sk-secret"}}`,
			wantOutcome: ModelInvokeAuthRequired,
			wantReason:  "Pi background authentication is required",
		},
		{
			name:        "structured JSON model_not_loaded",
			answerError: `POST http://127.0.0.1:18100/v1/chat/completions: {"error":{"code":"model_not_loaded","message":"loading"}}`,
			wantOutcome: ModelInvokeRuntimeUnavailable,
			wantReason:  "Pi background model service is unavailable",
		},
		{
			name:        "typed unsupported effort sentinel",
			err:         fmt.Errorf("%w: %q", native.ErrPiUnsupportedEffort, "ultra"),
			wantOutcome: ModelInvokeFailed,
			wantReason:  "Pi background reasoning effort is unsupported",
		},
		{
			name:        "pi process launch failure",
			err:         errors.New("Pi could not be started: executable file not found"),
			wantOutcome: ModelInvokeRuntimeUnavailable,
			wantReason:  "Pi background runtime failed to start",
		},
		{
			name:        "structured JSON rate_limit_exceeded returns rate_limited",
			answerError: `POST https://secret.example/v1/chat/completions: {"error":{"code":"rate_limit_exceeded","message":"too many requests"}}`,
			wantOutcome: ModelInvokeRateLimited,
			wantReason:  "Pi background model request was rate limited",
		},
		{
			name:        "status-only 429 maps through diagnosticFailureCode to rate_limited",
			answerError: "429: too many requests on https://secret.example/v1",
			wantOutcome: ModelInvokeRateLimited,
			wantReason:  "Pi background model request was rate limited",
		},
		{
			name:        "structured failureCode rate_limited without raw JSON returns rate_limited",
			failureCode: "rate_limited",
			answerError: "upstream rejected request",
			wantOutcome: ModelInvokeRateLimited,
			wantReason:  "Pi background model request was rate limited",
		},
		{
			name:        "generic per-request model failure stays sanitized",
			answerError: "400 Bad Request: schema mismatch on https://secret.example/v1",
			wantOutcome: ModelInvokeFailed,
			wantReason:  "Pi background call did not complete",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := classifyPiModelInvokeFailure(tc.err, native.Outcome{Status: "failed", FailureCode: tc.failureCode, Error: tc.answerError})
			if got.Outcome != tc.wantOutcome || got.Reason != tc.wantReason {
				t.Fatalf("got = %+v; want outcome=%q reason=%q", got, tc.wantOutcome, tc.wantReason)
			}
			if strings.Contains(got.Reason, "127.0.0.1") || strings.Contains(got.Reason, "sk-secret") || strings.Contains(got.Reason, "secret.example") {
				t.Fatalf("reason leaked sensitive details: %q", got.Reason)
			}
		})
	}
}

func TestModelInvokerPiLengthTruncationClassification(t *testing.T) {
	t.Parallel()
	fakeBin := buildAntigravityFakeBinary(t)
	home := t.TempDir()
	for _, tc := range []struct {
		name            string
		input           string
		contextWindow   string
		maxTokens       string
		wantOutcome     string
		wantFailureCode string
		wantPublicCode  string
	}{
		{
			name:            "low_usage_large_window_returns_failed",
			input:           "length-max-tokens",
			contextWindow:   "200000",
			wantOutcome:     ModelInvokeFailed,
			wantFailureCode: "",
			wantPublicCode:  "execution_failed",
		},
		{
			name:            "near_window_with_max_tokens_4096_returns_failed",
			input:           "length-near-window",
			contextWindow:   "16384",
			maxTokens:       "4096",
			wantOutcome:     ModelInvokeFailed,
			wantFailureCode: "",
			wantPublicCode:  "execution_failed",
		},
		{
			name:            "near_window_with_unknown_max_tokens_returns_failed",
			input:           "length-near-window",
			contextWindow:   "16384",
			wantOutcome:     ModelInvokeFailed,
			wantFailureCode: "",
			wantPublicCode:  "execution_failed",
		},
		{
			name:            "exact_window_hitting_max_tokens_4096_returns_failed",
			input:           "length-output-cap-at-window",
			contextWindow:   "16384",
			maxTokens:       "4096",
			wantOutcome:     ModelInvokeFailed,
			wantFailureCode: "",
			wantPublicCode:  "execution_failed",
		},
		{
			name:            "exact_window_below_max_tokens_8192_returns_context_too_long",
			input:           "length-window-below-max",
			contextWindow:   "16384",
			maxTokens:       "8192",
			wantOutcome:     ModelInvokeContextTooLong,
			wantFailureCode: "context_too_long",
			wantPublicCode:  "context_too_long",
		},
		{
			name:            "zero_output_near_full_window_returns_context_too_long",
			input:           "length-zero-output-overflow",
			contextWindow:   "16384",
			wantOutcome:     ModelInvokeContextTooLong,
			wantFailureCode: "context_too_long",
			wantPublicCode:  "context_too_long",
		},
		{
			name:            "usage_at_context_ceiling_returns_context_too_long",
			input:           "length-overflow",
			contextWindow:   "16384",
			wantOutcome:     ModelInvokeContextTooLong,
			wantFailureCode: "context_too_long",
			wantPublicCode:  "context_too_long",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := map[string]string{
				"HOME":                   home,
				"PI_CODING_AGENT_DIR":    home,
				"NATIVE_PI_FAKE":         "invoke-clamp",
				"PI_FAKE_CONTEXT_WINDOW": tc.contextWindow,
			}
			if tc.maxTokens != "" {
				env["PI_FAKE_MAX_TOKENS"] = tc.maxTokens
			}
			outcome, _, err := native.InvokePiModel(t.Context(), native.Profile{
				Program: fakeBin,
				Env:     env,
			}, t.TempDir(), t.TempDir(), "", "", tc.input, "low")
			if err != nil || outcome.Status != "failed" || outcome.FailureCode != tc.wantFailureCode {
				t.Fatalf("InvokePiModel(%s) = %+v, err=%v, want failureCode=%q", tc.input, outcome, err, tc.wantFailureCode)
			}
			classified := ClassifyExecutionFailure("pi", "", outcome.Status, outcome.FailureCode, outcome.Diagnostics)
			if classified.Code != tc.wantPublicCode {
				t.Fatalf("ClassifyExecutionFailure(%s) = %+v, want code=%q", tc.input, classified, tc.wantPublicCode)
			}

			invoker := ModelInvoker{
				TempBase: t.TempDir(),
				Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
					return ModelInvokeRuntime{
						ExecutablePath: fakeBin,
						Environment:    env,
					}, runtimeType == "pi", nil
				},
			}
			got := invoker.Invoke(t.Context(), ModelInvokeRequest{
				RuntimeType:     "pi",
				Mode:            ModelInvokeText,
				ReasoningEffort: "low",
				Input:           tc.input,
				Timeout:         15 * time.Second,
			})
			if got.Outcome != tc.wantOutcome {
				t.Fatalf("Invoke(%s) = %+v, want outcome=%q", tc.input, got, tc.wantOutcome)
			}
			if tc.input == "length-overflow" {
				if got.Model != "localmodels/Spark-X2.6-4B-Q8_0" || got.Usage == nil || got.Usage.InputTokens != 16000 || got.Usage.OutputTokens != 400 {
					t.Fatalf("Invoke(%s) lost model/usage: %+v (usage=%+v)", tc.input, got, got.Usage)
				}
			}
		})
	}
}

func TestPiModelInvokeUsageSumsCacheAndReasoning(t *testing.T) {
	t.Parallel()
	got := modelInvokeUsageFromMap(map[string]native.TokenCount{
		"local-fixture/model": {
			Input:      200,
			CacheRead:  800,
			CacheWrite: 150,
			Output:     90,
			Reasoning:  30,
		},
	})
	want := ModelInvokeUsage{
		InputTokens:           1150,
		CachedInputTokens:     800,
		CacheWriteInputTokens: 150,
		OutputTokens:          90,
		ReasoningTokens:       30,
	}
	if got == nil || *got != want {
		t.Fatalf("usage = %+v, want %+v", got, want)
	}
}

func TestIsOMLXPiModelAndCacheStoreOffExtension(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		model string
		want  bool
	}{
		{"localmodels-lib-omlx-qwen35-9b/Qwen3.5-9B-oQ4e", true},
		{"localmodels-library/localmodels-lib-omlx-qwen35-9b/Qwen3.5-9B-oQ4e", true},
		{"localmodels-lib-mlx-gemma/Gemma-4-26B", true},
		{"omlx/qwen3.5-9b", true},
		{"omlx-server/qwen3.5-9b", true},
		{"o-mlx/qwen3.5-9b", true},
		{"mlx/qwen3.5-9b", true},
		{"mlx-lm/qwen3.5-9b", true},
		{"localmodels-lib-llama/Qwen3.5-9B", false},
		{"anthropic/claude-sonnet", false},
		{"", false},
	} {
		if got := native.IsOMLXPiModel(tc.model); got != tc.want {
			t.Fatalf("IsOMLXPiModel(%q) = %v, want %v", tc.model, got, tc.want)
		}
	}

	for _, tc := range []struct {
		engine string
		want   bool
	}{
		{"omlx", true},
		{"o-mlx", true},
		{"omlx-server", true},
		{"omlx-serve", true},
		{"mlx", true},
		{"mlx-lm", true},
		{"llama.cpp", false},
		{"polystrata", false},
		{"", false},
	} {
		if got := native.IsOMLXLocalEngine(tc.engine); got != tc.want {
			t.Fatalf("IsOMLXLocalEngine(%q) = %v, want %v", tc.engine, got, tc.want)
		}
	}

	scratch := t.TempDir()
	extPath, err := native.WritePiOMLXCacheStoreOffExtension(scratch)
	if err != nil {
		t.Fatalf("WritePiOMLXCacheStoreOffExtension: %v", err)
	}
	raw, err := os.ReadFile(extPath)
	if err != nil {
		t.Fatalf("read extension: %v", err)
	}
	if !strings.Contains(string(raw), "X-oMLX-Cache-Store") || !strings.Contains(string(raw), "X-oMLX-Cache") || !strings.Contains(string(raw), "LINGER_PI_OMLX_CACHE_OFF") || !strings.Contains(string(raw), `"off"`) {
		t.Fatalf("unexpected oMLX cache-off extension contents:\n%s", raw)
	}

	structuredExt, err := native.WritePiStructuredOutputExtension(scratch, json.RawMessage(`{"type":"object"}`), 0)
	if err != nil {
		t.Fatalf("WritePiStructuredOutputExtension: %v", err)
	}
	rawStructured, err := os.ReadFile(structuredExt)
	if err != nil {
		t.Fatalf("read structured extension: %v", err)
	}
	if !strings.Contains(string(rawStructured), "LINGER_PI_OMLX_CACHE_STORE_OFF") || !strings.Contains(string(rawStructured), "LINGER_PI_OMLX_CACHE_OFF") || !strings.Contains(string(rawStructured), "X-oMLX-Cache-Store") || !strings.Contains(string(rawStructured), "X-oMLX-Cache") {
		t.Fatalf("structured output extension missing oMLX cache hooks:\n%s", rawStructured)
	}
}

func TestPiOMLXEmbeddedExtensionsRequireLoopbackURL(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available in PATH")
	}

	scratch := t.TempDir()
	cacheOffExt, err := native.WritePiOMLXCacheStoreOffExtension(scratch)
	if err != nil {
		t.Fatalf("WritePiOMLXCacheStoreOffExtension: %v", err)
	}
	structuredExt, err := native.WritePiStructuredOutputExtension(scratch, json.RawMessage(`{"type":"object"}`), 0)
	if err != nil {
		t.Fatalf("WritePiStructuredOutputExtension: %v", err)
	}

	driver := filepath.Join(scratch, "verify.mjs")
	script := `
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const extPath = process.argv[2];
const { default: registerExt } = await import(pathToFileURL(extPath).href);
const handlers = new Map();
registerExt({
  on(name, fn) {
    const list = handlers.get(name) ?? [];
    list.push(fn);
    handlers.set(name, list);
  },
});

function runCase(ctx, eventExtra) {
  const headers = {};
  for (const fn of handlers.get("before_provider_headers") ?? []) {
    fn({ headers, ...(eventExtra ?? {}) }, ctx);
  }
  return headers;
}

for (const loopbackUrl of [
  "http://127.0.0.1:8000/v1",
  "http://localhost:8000/v1",
  "http://[::1]:8000/v1",
  "https://127.0.0.1:8443/v1",
]) {
  const h = runCase({ model: { provider: "omlx", baseUrl: loopbackUrl } });
  assert.equal(h["X-oMLX-Cache-Store"], "off", "expected Cache-Store off for " + loopbackUrl);
  assert.equal(h["X-oMLX-Cache"], "off", "expected Cache off for " + loopbackUrl);
}

const sameOrigin = runCase(
  { model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" } },
  { url: "http://127.0.0.1:8000/v1/chat/completions" },
);
assert.equal(sameOrigin["X-oMLX-Cache-Store"], "off", "expected Cache-Store off for matching loopback origin");
assert.equal(sameOrigin["X-oMLX-Cache"], "off", "expected Cache off for matching loopback origin");

for (const bad of [
  { ctx: { model: { provider: "omlx", baseUrl: "https://api.example.com/v1" } } },
  { ctx: { model: { provider: "omlx", baseUrl: "http://192.168.1.50:8000/v1" } } },
  { ctx: { model: { provider: "omlx", baseUrl: "http://127.0.0.1.evil.com:8000/v1" } } },
  { ctx: { model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/p/openai/v1" } } },
  { ctx: { model: { provider: "omlx", baseUrl: "not-a-url" } } },
  { ctx: { model: { provider: "omlx" } } },
  { ctx: undefined },
  {
    ctx: { model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" } },
    eventExtra: { url: "https://api.example.com/v1/chat/completions" },
  },
  {
    ctx: { model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" } },
    eventExtra: { url: "http://127.0.0.1:9000/v1/chat/completions" },
  },
  {
    ctx: { model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" } },
    eventExtra: { url: "http://[::1]:8000/v1/chat/completions" },
  },
  {
    ctx: { model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" } },
    eventExtra: { url: "http://localhost:8000/v1/chat/completions" },
  },
  {
    ctx: { model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" } },
    eventExtra: { url: "https://127.0.0.1:8000/v1/chat/completions" },
  },
]) {
  const h = runCase(bad.ctx, bad.eventExtra);
  assert.equal(h["X-oMLX-Cache"], undefined, "unexpected X-oMLX-Cache leak for " + JSON.stringify(bad));
  assert.equal(h["X-oMLX-Cache-Store"], undefined, "unexpected X-oMLX-Cache-Store leak for " + JSON.stringify(bad));
}
`
	if err := os.WriteFile(driver, []byte(script), 0o600); err != nil {
		t.Fatalf("write driver: %v", err)
	}

	for _, tc := range []struct {
		name string
		ext  string
	}{
		{"pi_omlx_cache_off", cacheOffExt},
		{"pi_structured_output", structuredExt},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.CommandContext(t.Context(), nodeBin, driver, tc.ext)
			cmd.Env = append(os.Environ(),
				native.PiOMLXCacheStoreOffEnvKey+"=1",
				native.PiOMLXCacheOffEnvKey+"=1",
			)
			out, runErr := cmd.CombinedOutput()
			if runErr != nil {
				t.Fatalf("%s failed: %v\n%s", tc.name, runErr, out)
			}
		})
	}
}

func TestPiModelInvokeEnvironmentPreservesTrustedToolsNodePathOnly(t *testing.T) {
	t.Parallel()
	piDir := t.TempDir()
	scratch := t.TempDir()
	trustedNode := filepath.Join(t.TempDir(), "store", "runtime", "node", "abcdef0123456789", "node")
	untrustedNode := filepath.Join(t.TempDir(), "evil", "node")

	env, err := piModelInvokeEnvironment(
		ModelInvokeRuntime{
			Environment: map[string]string{
				"PI_CODING_AGENT_DIR":    piDir,
				"LINGER_TOOLS_NODE_PATH": trustedNode,
				"LINGER_RUNNER_TOKEN":    "secret-token",
			},
		},
		ModelInvokeRequest{
			Environment: map[string]string{
				"LINGER_TOOLS_NODE_PATH": untrustedNode,
				"LINGER_SECRET":          "must-strip",
			},
		},
		scratch,
	)
	if err != nil {
		t.Fatalf("piModelInvokeEnvironment failed: %v", err)
	}
	if got := env["LINGER_TOOLS_NODE_PATH"]; got != trustedNode {
		t.Fatalf("LINGER_TOOLS_NODE_PATH = %q, want trusted %q", got, trustedNode)
	}
	for _, forbidden := range []string{"LINGER_RUNNER_TOKEN", "LINGER_SECRET"} {
		if _, leaked := env[forbidden]; leaked {
			t.Fatalf("%s leaked into Pi model invoke environment", forbidden)
		}
	}

	// Untrusted request LINGER_TOOLS_NODE_PATH must be stripped when installed
	// environment does not provide a trusted absolute path.
	envWithoutTrusted, err := piModelInvokeEnvironment(
		ModelInvokeRuntime{
			Environment: map[string]string{
				"PI_CODING_AGENT_DIR":    piDir,
				"LINGER_TOOLS_NODE_PATH": "relative/node",
			},
		},
		ModelInvokeRequest{
			Environment: map[string]string{
				"LINGER_TOOLS_NODE_PATH": untrustedNode,
			},
		},
		scratch,
	)
	if err != nil {
		t.Fatalf("piModelInvokeEnvironment without trusted node failed: %v", err)
	}
	if got, exists := envWithoutTrusted["LINGER_TOOLS_NODE_PATH"]; exists {
		t.Fatalf("untrusted or relative LINGER_TOOLS_NODE_PATH leaked: %q", got)
	}
}

func TestPiUncodedBadRequest(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		raw  string
		want bool
	}{
		{`400 {"error":{"type":"invalid_request_error","message":"arbitrary"}}`, true},
		{`400: {"type":"invalid_request_error","message":"The model rejected the request."}`, true},
		{`400: {"type":"invalid_request_error","code":"context_length_exceeded","message":"The request exceeds the model context window."}`, false},
		{`400 {"error":{"type":"invalid_request_error","code":"model_not_found"}}`, false},
		{`400 {"error":{"type":"context_length_exceeded"}}`, false},
		{`413 {"error":{"type":"invalid_request_error"}}`, false},
		{`{"error":{"type":"invalid_request_error"}}`, false},
		{"400 request exceeds the context window", false},
	} {
		if got := piUncodedBadRequest(tc.raw); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.raw, got, tc.want)
		}
	}
}

func TestClassifyPiModelInvokeFailureStructuredSentinels(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name           string
		stopReason     string
		internalReason string
		wantReason     string
	}{
		{
			name:           "length_internal_reason",
			internalReason: "length",
			stopReason:     "length",
			wantReason:     "Pi background response truncated by token limit (stop_reason=length)",
		},
		{
			name:           "no_assistant_internal_reason",
			internalReason: "no_assistant",
			wantReason:     "Pi background turn settled without an assistant response (no_assistant)",
		},
		{
			name:           "unsettled_internal_reason",
			internalReason: "unsettled",
			wantReason:     "Pi background process exited before settling the turn (unsettled)",
		},
		{
			name:           "unsettled_overrides_length_stop_reason",
			internalReason: "unsettled",
			stopReason:     "length",
			wantReason:     "Pi background process exited before settling the turn (unsettled)",
		},
		{
			name:       "length_stop_reason_fallback",
			stopReason: "length",
			wantReason: "Pi background response truncated by token limit (stop_reason=length)",
		},
		{
			name:           "aborted_stop_reason",
			stopReason:     "aborted",
			internalReason: "aborted",
			wantReason:     "Pi background turn was aborted (aborted)",
		},
		{
			name:           "prompt_error_internal_reason",
			internalReason: "prompt_error",
			wantReason:     "Pi background prompt command failed (prompt_error)",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := classifyPiModelInvokeFailure(nil, native.Outcome{
				Status:         "failed",
				StopReason:     tc.stopReason,
				InternalReason: tc.internalReason,
				Error:          "raw secret https://secret.example/v1 Bearer sk-secret-value",
			})
			if got.Outcome != ModelInvokeFailed || got.Reason != tc.wantReason {
				t.Fatalf("got = %+v, want outcome=%q reason=%q", got, ModelInvokeFailed, tc.wantReason)
			}
			if strings.Contains(got.Reason, "secret.example") || strings.Contains(got.Reason, "sk-secret") {
				t.Fatalf("reason leaked sensitive raw error: %q", got.Reason)
			}
		})
	}
}

type piCapturedHTTPRequest struct {
	Body    map[string]any
	Headers http.Header
}

// writePiRPCHttpCaptureStub writes a dependency-free Node.js Pi RPC stub that
// loads the real --extension module emitted by invokePiModel / PiModelSessions,
// invokes its before_provider_headers and before_provider_request hooks, and
// POSTs the resulting JSON payload to serverURL/v1/chat/completions.
func writePiRPCHttpCaptureStub(t *testing.T, serverURL string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("stub wrapper uses a POSIX shell launcher")
	}
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available in PATH")
	}
	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "pi-rpc-stub.mjs")
	serverURLJSON, err := json.Marshal(serverURL)
	if err != nil {
		t.Fatal(err)
	}
	script := `
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const serverUrl = ` + string(serverURLJSON) + `;
const args = process.argv.slice(2);
let modelArg = "localmodels-byok/gpt-4o";
const extPaths = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--model" && i + 1 < args.length) {
    modelArg = args[i + 1];
    i += 1;
  } else if (args[i] === "--extension" && i + 1 < args.length) {
    extPaths.push(args[i + 1]);
    i += 1;
  }
}
const slashIdx = modelArg.indexOf("/");
const provider = slashIdx > 0 ? modelArg.slice(0, slashIdx) : "localmodels-byok";
const modelId = slashIdx > 0 ? modelArg.slice(slashIdx + 1) : modelArg;

const handlers = new Map();
for (const extPath of extPaths) {
  const mod = await import(pathToFileURL(extPath).href);
  if (typeof mod.default === "function") {
    mod.default({
      on(name, fn) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
    });
  }
}

const emit = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const cmd = JSON.parse(trimmed);
  if (cmd.type === "get_state") {
    emit({
      type: "response",
      id: cmd.id,
      command: "get_state",
      success: true,
      data: {
        model: { provider, id: modelId, contextWindow: 65536, maxTokens: 8192 },
        thinkingLevel: "medium",
        isStreaming: false,
        isCompacting: false,
        pendingMessageCount: 0,
      },
    });
    continue;
  }
  if (cmd.type === "set_thinking_level" || cmd.type === "abort") {
    emit({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} });
    continue;
  }
  if (cmd.type === "new_session") {
    emit({ type: "response", id: cmd.id, command: "new_session", success: true, data: { cancelled: false } });
    continue;
  }
  if (cmd.type === "prompt") {
    emit({ type: "response", id: cmd.id, command: "prompt", success: true, data: { disposition: "started" } });
    const baseUrl = serverUrl + "/v1";
    const ctx = {
      model: { provider, id: modelId, baseUrl, api: "openai-completions" },
      ui: { setStatus() {} },
    };
    const headers = { "Content-Type": "application/json" };
    for (const fn of handlers.get("before_provider_headers") ?? []) {
      fn({ headers, baseUrl }, ctx);
    }
    let payload = {
      model: modelId,
      stream: false,
      messages: [{ role: "user", content: cmd.message }],
    };
    for (const fn of handlers.get("before_provider_request") ?? []) {
      const next = fn({ payload, baseUrl }, ctx);
      if (next && typeof next === "object") {
        payload = next;
      }
    }
    const resp = await fetch(baseUrl + "/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    const body = await resp.json();
    const reply = body.reply ?? "{\"answer\":\"ok\"}";
    emit({ type: "agent_start" });
    emit({ type: "message_start", message: { role: "assistant" } });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: reply },
    });
    emit({
      type: "message_end",
      message: {
        role: "assistant",
        provider,
        model: modelId,
        stopReason: "stop",
        content: [{ type: "text", text: reply }],
        usage: { input: 64, output: 12, cacheRead: 0, cacheWrite: 0 },
      },
    });
    emit({ type: "agent_end" });
    emit({ type: "agent_settled", aborted: false });
  }
}
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	wrapperPath := filepath.Join(dir, "pi-stub.sh")
	wrapper := fmt.Sprintf("#!/bin/sh\nexec %q %q \"$@\"\n", nodeBin, scriptPath)
	if err := os.WriteFile(wrapperPath, []byte(wrapper), 0o700); err != nil {
		t.Fatal(err)
	}
	return wrapperPath
}

func TestModelInvokerPiOneShotLocalOMLXSamplingAndCloudGuardLoopback(t *testing.T) {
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
		_, _ = w.Write([]byte(`{"reply":"{\"answer\":\"ok\"}"}`))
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
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: stubBin,
				Environment: map[string]string{
					"HOME":                root,
					"PI_CODING_AGENT_DIR": agentDir,
					"PATH":                os.Getenv("PATH"),
				},
			}, runtimeType == "pi", nil
		},
	}

	schema := json.RawMessage(`{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}`)

	// 1. Local oMLX Qwen3.6 fast path emits all extended samplers + json_schema + cache-store header.
	resFast := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Return structured JSON.",
		Input:              "Summarize.",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		Timeout:            15 * time.Second,
	})
	if resFast.Outcome != ModelInvokeCompleted {
		t.Fatalf("local oMLX fast invoke = %+v", resFast)
	}
	reqFast := <-capturedCh
	if reqFast.Body["temperature"] != 0.7 ||
		reqFast.Body["top_p"] != 0.8 ||
		reqFast.Body["top_k"] != float64(20) ||
		reqFast.Body["min_p"] != 0.0 ||
		reqFast.Body["presence_penalty"] != 0.5 ||
		reqFast.Body["repetition_penalty"] != 1.0 {
		t.Fatalf("local oMLX fast body missing extended samplers: %+v", reqFast.Body)
	}
	rf, _ := reqFast.Body["response_format"].(map[string]any)
	if rf["type"] != "json_schema" {
		t.Fatalf("local oMLX fast body lost json_schema response_format: %+v", reqFast.Body)
	}
	if reqFast.Headers.Get("X-oMLX-Cache-Store") != "off" {
		t.Fatalf("local oMLX one-shot missing X-oMLX-Cache-Store: off header: %+v", reqFast.Headers)
	}

	// 2. Local oMLX Qwen3.6 think path emits think samplers + explicit reasoning_budget field.
	resThink := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:             "pi",
		Model:                   "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		LocalEngine:             "omlx",
		Mode:                    ModelInvokeText,
		ReasoningEffort:         "medium",
		PiReasoningBudgetTokens: 256,
		PiReasoningBudgetField:  "reasoning_budget",
		Input:                   "Reason briefly.",
		Timeout:                 15 * time.Second,
	})
	if resThink.Outcome != ModelInvokeCompleted {
		t.Fatalf("local oMLX think invoke = %+v", resThink)
	}
	reqThink := <-capturedCh
	if reqThink.Body["temperature"] != 0.6 ||
		reqThink.Body["top_p"] != 0.95 ||
		reqThink.Body["top_k"] != float64(20) ||
		reqThink.Body["min_p"] != 0.0 ||
		reqThink.Body["presence_penalty"] != 0.0 ||
		reqThink.Body["repetition_penalty"] != 1.0 ||
		reqThink.Body["reasoning_budget"] != float64(256) {
		t.Fatalf("local oMLX think body mismatch: %+v", reqThink.Body)
	}

	// 3. Cloud/BYOK models (gpt-4o, claude-3-5-sonnet) NEVER receive local-only samplers even if LocalEngine is set.
	temp := 0.6
	topP := 0.9
	topK := 20
	minP := 0.05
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
			Temperature:     &temp,
			TopP:            &topP,
			TopK:            &topK,
			MinP:            &minP,
			Input:           "Hello cloud.",
			Timeout:         15 * time.Second,
		})
		if resCloud.Outcome != ModelInvokeCompleted {
			t.Fatalf("cloud %s invoke = %+v", cloudModel, resCloud)
		}
		reqCloud := <-capturedCh
		for _, forbidden := range []string{"top_k", "min_p", "presence_penalty", "repetition_penalty"} {
			if _, leaked := reqCloud.Body[forbidden]; leaked {
				t.Fatalf("cloud %s leaked local-only sampler %q: %+v", cloudModel, forbidden, reqCloud.Body)
			}
		}
		if reqCloud.Headers.Get("X-oMLX-Cache-Store") != "" {
			t.Fatalf("cloud %s leaked X-oMLX-Cache-Store header: %+v", cloudModel, reqCloud.Headers)
		}
		if strings.Contains(cloudModel, "claude") {
			if _, hasTopP := reqCloud.Body["top_p"]; hasTopP {
				t.Fatalf("claude payload paired temperature and top_p: %+v", reqCloud.Body)
			}
		}
	}
}

func TestModelInvokerPiOneShotSavedSamplingAndByokPrefixRealCLI(t *testing.T) {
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
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		if req.URL.Path != "/v1/chat/completions" || json.NewDecoder(req.Body).Decode(&body) != nil {
			t.Error("unexpected Pi model request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		capturedCh <- piCapturedHTTPRequest{Body: body, Headers: req.Header.Clone()}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w, `data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"Qwen3.6-35B-A3B","choices":[{"index":0,"delta":{"role":"assistant","content":"{\"answer\":\"ok\"}"},"finish_reason":null}]}

data: {"id":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]

`)
	}))
	defer server.Close()

	modelsJSON := fmt.Sprintf(`{"providers":{"localmodels-lib-omlx-qwen36":{"baseUrl":%q,"api":"openai-completions","apiKey":"fixture","models":[{"id":"Qwen3.6-35B-A3B","samplingParams":{"temperature":0.17,"top_p":0.83,"top_k":13},"samplingParamsByThinkingLevel":{"off":{"top_k":11}},"contextWindow":65536,"maxTokens":8192},{"id":"Qwen3.6-FullSaved","samplingParams":{"temperature":0.17,"top_p":0.83,"top_k":13,"min_p":0.1,"presence_penalty":0.25,"repetition_penalty":1.3},"samplingParamsByThinkingLevel":{"off":{"top_k":11}},"contextWindow":65536,"maxTokens":8192},{"id":"localmodels-byok-Qwen3.6","contextWindow":65536,"maxTokens":8192}]}}}`, server.URL+"/v1")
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
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: pi,
				Environment:    map[string]string{"HOME": root, "PI_CODING_AGENT_DIR": root, "PATH": os.Getenv("PATH")},
			}, runtimeType == "pi", nil
		},
	}

	schema := json.RawMessage(`{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}`)

	// 1. All six saved values survive intact over family defaults.
	resFullSaved := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-FullSaved",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Return JSON.",
		Input:              "Say ok.",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		Timeout:            15 * time.Second,
	})
	if resFullSaved.Outcome != ModelInvokeCompleted {
		t.Fatalf("real Pi one-shot full-saved invoke = %+v", resFullSaved)
	}
	reqFullSaved := <-capturedCh
	if reqFullSaved.Body["temperature"] != 0.17 ||
		reqFullSaved.Body["top_p"] != 0.83 ||
		reqFullSaved.Body["top_k"] != float64(11) ||
		reqFullSaved.Body["min_p"] != 0.1 ||
		reqFullSaved.Body["presence_penalty"] != 0.25 ||
		reqFullSaved.Body["repetition_penalty"] != 1.3 {
		t.Fatalf("real Pi one-shot full saved sampling overwritten: %+v", reqFullSaved.Body)
	}

	// 2. Partial saved overrides survive while unset extended samplers receive profile defaults.
	resSaved := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Return JSON.",
		Input:              "Say ok.",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		Timeout:            15 * time.Second,
	})
	if resSaved.Outcome != ModelInvokeCompleted {
		t.Fatalf("real Pi one-shot partial-saved invoke = %+v", resSaved)
	}
	reqSaved := <-capturedCh
	if reqSaved.Body["temperature"] != 0.17 ||
		reqSaved.Body["top_p"] != 0.83 ||
		reqSaved.Body["top_k"] != float64(11) ||
		reqSaved.Body["min_p"] != 0.0 ||
		reqSaved.Body["presence_penalty"] != 0.5 ||
		reqSaved.Body["repetition_penalty"] != 1.0 {
		t.Fatalf("real Pi one-shot partial saved sampling mismatch: %+v", reqSaved.Body)
	}

	// 3. Explicit call option overrides saved setting without disturbing other saved/default fields.
	explicitTopP := 0.55
	resExplicit := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		TopP:               &explicitTopP,
		Instructions:       "Return JSON.",
		Input:              "Say ok.",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		Timeout:            15 * time.Second,
	})
	if resExplicit.Outcome != ModelInvokeCompleted {
		t.Fatalf("real Pi one-shot explicit override invoke = %+v", resExplicit)
	}
	reqExplicit := <-capturedCh
	if reqExplicit.Body["temperature"] != 0.17 ||
		reqExplicit.Body["top_p"] != 0.55 ||
		reqExplicit.Body["top_k"] != float64(11) ||
		reqExplicit.Body["min_p"] != 0.0 ||
		reqExplicit.Body["presence_penalty"] != 0.5 ||
		reqExplicit.Body["repetition_penalty"] != 1.0 {
		t.Fatalf("real Pi one-shot explicit override mismatch: %+v", reqExplicit.Body)
	}

	// 4. Local model whose model-ID starts with "localmodels-byok-" retains oMLX sampling.
	resByokPrefix := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/localmodels-byok-Qwen3.6",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Return JSON.",
		Input:              "Say ok.",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		Timeout:            15 * time.Second,
	})
	if resByokPrefix.Outcome != ModelInvokeCompleted {
		t.Fatalf("real Pi one-shot localmodels-byok-* model invoke = %+v", resByokPrefix)
	}
	reqByokPrefix := <-capturedCh
	if reqByokPrefix.Body["temperature"] != 0.7 ||
		reqByokPrefix.Body["top_p"] != 0.8 ||
		reqByokPrefix.Body["top_k"] != float64(20) ||
		reqByokPrefix.Body["min_p"] != 0.0 ||
		reqByokPrefix.Body["presence_penalty"] != 0.5 ||
		reqByokPrefix.Body["repetition_penalty"] != 1.0 {
		t.Fatalf("real Pi one-shot localmodels-byok-* local model omitted samplers: %+v", reqByokPrefix.Body)
	}
}

func TestModelInvokerPiLocalOMLXSamplingAndCloudGuardRealCLI(t *testing.T) {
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
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		if req.URL.Path != "/v1/chat/completions" || json.NewDecoder(req.Body).Decode(&body) != nil {
			t.Error("unexpected Pi model request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		capturedCh <- piCapturedHTTPRequest{Body: body, Headers: req.Header.Clone()}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w, `data: {"id":"test","object":"chat.completion.chunk","created":1,"model":"Qwen3.6-35B-A3B","choices":[{"index":0,"delta":{"role":"assistant","content":"{\"answer\":\"ok\"}"},"finish_reason":null}]}

data: {"id":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]

`)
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
		Lookup: func(_ context.Context, runtimeType string) (ModelInvokeRuntime, bool, error) {
			return ModelInvokeRuntime{
				ExecutablePath: pi,
				Environment:    map[string]string{"HOME": root, "PI_CODING_AGENT_DIR": root, "PATH": os.Getenv("PATH")},
			}, runtimeType == "pi", nil
		},
	}

	schema := json.RawMessage(`{"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"]}`)
	for _, localSelector := range []string{
		"localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		"localmodels-lib-omlx-qwen36/localmodels-byok-lab/Qwen3.6-35B-A3B",
	} {
		resLocal := invoker.Invoke(t.Context(), ModelInvokeRequest{
			RuntimeType:        "pi",
			Model:              localSelector,
			LocalEngine:        "omlx",
			Mode:               ModelInvokeStructured,
			ReasoningEffort:    "none",
			Instructions:       "Return JSON.",
			Input:              "Say ok.",
			OutputSchema:       schema,
			PiNativeJSONSchema: true,
			Timeout:            15 * time.Second,
		})
		if resLocal.Outcome != ModelInvokeCompleted {
			t.Fatalf("real Pi local oMLX %s invoke = %+v", localSelector, resLocal)
		}
		reqLocal := <-capturedCh
		if reqLocal.Body["temperature"] != 0.7 ||
			reqLocal.Body["top_p"] != 0.8 ||
			reqLocal.Body["top_k"] != float64(20) ||
			reqLocal.Body["min_p"] != 0.0 ||
			reqLocal.Body["presence_penalty"] != 0.5 ||
			reqLocal.Body["repetition_penalty"] != 1.0 {
			t.Fatalf("real Pi local oMLX %s body missing extended samplers: %+v", localSelector, reqLocal.Body)
		}
		rf, _ := reqLocal.Body["response_format"].(map[string]any)
		if rf["type"] != "json_schema" {
			t.Fatalf("real Pi local oMLX %s body missing json_schema: %+v", localSelector, reqLocal.Body)
		}
	}

	// Empty model with an oMLX engine hint while Pi defaults to BYOK GPT-4o must
	// not inject generic family defaults onto the cloud default model.
	resEmptyDefault := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Return JSON.",
		Input:              "Say ok.",
		OutputSchema:       schema,
		PiNativeJSONSchema: true,
		Timeout:            15 * time.Second,
	})
	if resEmptyDefault.Outcome != ModelInvokeCompleted {
		t.Fatalf("real Pi empty-model BYOK default invoke = %+v", resEmptyDefault)
	}
	reqEmptyDefault := <-capturedCh
	for _, forbidden := range []string{"temperature", "top_p", "top_k", "min_p", "presence_penalty", "repetition_penalty"} {
		if _, leaked := reqEmptyDefault.Body[forbidden]; leaked {
			t.Fatalf("real Pi empty-model BYOK default leaked %q: %+v", forbidden, reqEmptyDefault.Body)
		}
	}

	// Malformed native JSON schemas (empty, whitespace-only, non-JSON
	// surrounding whitespace, invalid UTF-8) fail cleanly before serialization
	// or spawn on both local and BYOK models.
	for _, targetModel := range []string{
		"localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		"localmodels-byok/gpt-4o",
	} {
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
			resBadSchema := invoker.Invoke(t.Context(), ModelInvokeRequest{
				RuntimeType:        "pi",
				Model:              targetModel,
				LocalEngine:        "omlx",
				Mode:               ModelInvokeStructured,
				ReasoningEffort:    "none",
				Instructions:       "Return JSON.",
				Input:              "Say ok.",
				OutputSchema:       badSchema,
				PiNativeJSONSchema: true,
				Timeout:            15 * time.Second,
			})
			if resBadSchema.Outcome != ModelInvokeFailed || resBadSchema.Reason != "Pi native output schema is invalid" {
				t.Fatalf("malformed native schema %q on %s invoke = %+v", string(badSchema), targetModel, resBadSchema)
			}
		}
	}

	// RFC 8259 whitespace-padded valid JSON object succeeds and emits response_format.
	resPaddedSchema := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeStructured,
		ReasoningEffort:    "none",
		Instructions:       "Return JSON.",
		Input:              "Say ok.",
		OutputSchema:       json.RawMessage(" \r\n\t {\"type\":\"object\"}\n "),
		PiNativeJSONSchema: true,
		Timeout:            15 * time.Second,
	})
	if resPaddedSchema.Outcome != ModelInvokeCompleted {
		t.Fatalf("real Pi padded native schema invoke = %+v", resPaddedSchema)
	}
	reqPaddedSchema := <-capturedCh
	rfPadded, _ := reqPaddedSchema.Body["response_format"].(map[string]any)
	if rfPadded["type"] != "json_schema" {
		t.Fatalf("real Pi padded native schema missing json_schema: %+v", reqPaddedSchema.Body)
	}

	// Plain-text calls remain valid even when capability flag PiNativeJSONSchema is set.
	resTextWithCap := invoker.Invoke(t.Context(), ModelInvokeRequest{
		RuntimeType:        "pi",
		Model:              "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		LocalEngine:        "omlx",
		Mode:               ModelInvokeText,
		ReasoningEffort:    "none",
		Input:              "Plain text turn.",
		PiNativeJSONSchema: true,
		Timeout:            15 * time.Second,
	})
	if resTextWithCap.Outcome != ModelInvokeCompleted {
		t.Fatalf("real Pi text call with PiNativeJSONSchema capability = %+v", resTextWithCap)
	}
	reqTextWithCap := <-capturedCh
	if _, hasRF := reqTextWithCap.Body["response_format"]; hasRF {
		t.Fatalf("real Pi text call unexpectedly sent response_format: %+v", reqTextWithCap.Body)
	}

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
			Input:           "Say ok.",
			Timeout:         15 * time.Second,
		})
		if resCloud.Outcome != ModelInvokeCompleted {
			t.Fatalf("real Pi cloud %s invoke = %+v", cloudModel, resCloud)
		}
		reqCloud := <-capturedCh
		for _, forbidden := range []string{"temperature", "top_p", "top_k", "min_p", "presence_penalty", "repetition_penalty"} {
			if _, leaked := reqCloud.Body[forbidden]; leaked {
				t.Fatalf("real Pi cloud %s leaked sampler %q: %+v", cloudModel, forbidden, reqCloud.Body)
			}
		}
	}
}
