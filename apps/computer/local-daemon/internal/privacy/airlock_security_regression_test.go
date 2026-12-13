package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func testFakePEMKey() string {
	return "-----BEGIN RSA " + "PRIVATE KEY-----\nTESTKEYMATERIAL0123456789ABCDEF\n-----END RSA " + "PRIVATE KEY-----"
}

func testFakeAWSKey() string {
	return "AKIA" + "0000TESTFAKE9999"
}

func TestAirlockMultiTurnThinkingReasoningAndSummaryBlockedInStrictMode(t *testing.T) {
	t.Parallel()

	pemKey := testFakePEMKey()
	awsKey := testFakeAWSKey()
	strictCfg := DefaultPolicyConfig()
	strictCfg.Mode = PolicyModeStrict
	strictCfg.BlockCategories = []EntityCategory{CategoryPrivateKey, CategoryAPIKey}

	cases := []struct {
		name     string
		endpoint string
		body     map[string]any
	}{
		{
			name:     "anthropic thinking block in multi-turn history",
			endpoint: "/v1/messages",
			body: map[string]any{
				"model": "claude-sonnet-4-5",
				"messages": []map[string]any{
					{
						"role": "assistant",
						"content": []map[string]any{
							{
								"type":      "thinking",
								"thinking":  "Internal note with " + pemKey + " and " + awsKey,
								"signature": "EqoBCkYICxgCKkBexampleSignature",
							},
						},
					},
					{"role": "user", "content": "Continue please."},
				},
			},
		},
		{
			name:     "openai chat reasoning_content and legacy function_call.arguments",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5",
				"messages": []map[string]any{
					{
						"role":              "assistant",
						"content":           "Working on it.",
						"reasoning_content": "Inspecting " + pemKey,
						"function_call": map[string]any{
							"name":      "deploy",
							"arguments": `{"aws":"` + awsKey + `"}`,
						},
					},
					{"role": "user", "content": "Next step."},
				},
			},
		},
		{
			name:     "openai chat unicode-escaped aws key in legacy function_call.arguments",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5",
				"messages": []map[string]any{
					{
						"role": "assistant",
						"function_call": map[string]any{
							"name":      "deploy",
							"arguments": `{"aws":"\u0041KIA0000TESTFAKE9999"}`,
						},
					},
				},
			},
		},
		{
			name:     "openai responses summary and array-form function_call_output.output",
			endpoint: "/v1/responses",
			body: map[string]any{
				"model": "gpt-5",
				"input": []map[string]any{
					{
						"type": "reasoning",
						"summary": []map[string]any{
							{"type": "summary_text", "text": "Key recap: " + pemKey},
						},
					},
					{
						"type":    "function_call_output",
						"call_id": "call_1",
						"output": []map[string]any{
							{"type": "input_text", "text": "Credential output: " + awsKey},
						},
					},
				},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			upstreamCalls := 0
			handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				upstreamCalls++
				w.WriteHeader(http.StatusOK)
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(strictCfg),
				Vault:    NewVault(VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			})

			raw, err := json.Marshal(tc.body)
			if err != nil {
				t.Fatalf("marshal body: %v", err)
			}
			req := httptest.NewRequest(http.MethodPost, tc.endpoint, bytes.NewReader(raw))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusForbidden {
				t.Fatalf("status = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
			}
			if upstreamCalls != 0 {
				t.Fatalf("upstream called %d times, want 0", upstreamCalls)
			}
			if rec.Header().Get(HeaderAirlockAction) != string(ActionBlock) {
				t.Fatalf("action header = %q, want block", rec.Header().Get(HeaderAirlockAction))
			}
		})
	}
}

func TestAirlockMultiTurnStandardModePseudonymizesWithoutTouchingSignature(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	signature := "EqoBCkYICxgCKkB9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i1h0g"
	var upstreamBody string
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		upstreamBody = string(b)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"content":[{"type":"text","text":"ok"}]}`)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(DefaultPolicyConfig()),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})

	payload, _ := json.Marshal(map[string]any{
		"model": "claude-sonnet-4-5",
		"messages": []map[string]any{
			{
				"role": "assistant",
				"content": []map[string]any{
					{"type": "thinking", "thinking": "Using " + awsKey, "signature": signature},
				},
			},
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(upstreamBody, awsKey) {
		t.Fatalf("raw AWS key leaked upstream in thinking block: %s", upstreamBody)
	}
	if !strings.Contains(upstreamBody, signature) {
		t.Fatalf("Anthropic thinking signature was unexpectedly altered: %s", upstreamBody)
	}
}

func TestAirlockToolCallJSONEscapingPreventsCorruptionAndParameterInjection(t *testing.T) {
	t.Parallel()

	winPath := `C:\Users\alice\secrets\key.pem`
	injection := `alice","role":"admin","x":"`

	vault := NewVault(VaultConfig{})
	pPath := vault.GetOrCreatePlaceholder("s1", CategoryCustomTerm, winPath)
	pUser := vault.GetOrCreatePlaceholder("s1", CategoryCustomTerm, injection)

	verifyArgsJSON := func(t *testing.T, label, argsJSON string) {
		t.Helper()
		if !json.Valid([]byte(argsJSON)) {
			t.Fatalf("%s produced invalid JSON: %s", label, argsJSON)
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(argsJSON), &parsed); err != nil {
			t.Fatalf("%s unmarshal failed: %v (raw=%s)", label, err, argsJSON)
		}
		if len(parsed) != 2 {
			t.Fatalf("%s parameter injection detected: got keys %v (raw=%s)", label, parsed, argsJSON)
		}
		if parsed["path"] != winPath {
			t.Fatalf("%s path = %q, want %q", label, parsed["path"], winPath)
		}
		if parsed["user"] != injection {
			t.Fatalf("%s user = %q, want %q", label, parsed["user"], injection)
		}
		if _, injected := parsed["role"]; injected {
			t.Fatalf("%s injected sibling key 'role': %v", label, parsed)
		}
	}

	core := newAirlockCore(AirlockConfig{Vault: vault})

	t.Run("OpenAI Chat JSON tool_calls and legacy function_call", func(t *testing.T) {
		body, _ := json.Marshal(map[string]any{
			"choices": []map[string]any{
				{
					"message": map[string]any{
						"role": "assistant",
						"function_call": map[string]any{
							"name":      "open_file",
							"arguments": `{"path":"` + pPath + `","user":"` + pUser + `"}`,
						},
						"tool_calls": []map[string]any{
							{
								"id":   "call_1",
								"type": "function",
								"function": map[string]any{
									"name":      "open_file",
									"arguments": `{"path":"` + pPath + `","user":"` + pUser + `"}`,
								},
							},
						},
					},
				},
			},
		})
		out, count := core.rehydrateJSONBody("s1", ProtocolOpenAIChat, body)
		if count != 4 {
			t.Fatalf("rehydrated count = %d, want 4", count)
		}
		var resp struct {
			Choices []struct {
				Message struct {
					FunctionCall struct {
						Arguments string `json:"arguments"`
					} `json:"function_call"`
					ToolCalls []struct {
						Function struct {
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"message"`
			} `json:"choices"`
		}
		if err := json.Unmarshal(out, &resp); err != nil {
			t.Fatalf("unmarshal chat response: %v", err)
		}
		verifyArgsJSON(t, "openai-chat-tool_calls", resp.Choices[0].Message.ToolCalls[0].Function.Arguments)
		verifyArgsJSON(t, "openai-chat-function_call", resp.Choices[0].Message.FunctionCall.Arguments)
	})

	t.Run("OpenAI Responses JSON output arguments", func(t *testing.T) {
		body, _ := json.Marshal(map[string]any{
			"output": []map[string]any{
				{
					"type":      "function_call",
					"arguments": `{"path":"` + pPath + `","user":"` + pUser + `"}`,
				},
			},
		})
		out, count := core.rehydrateJSONBody("s1", ProtocolOpenAIResponses, body)
		if count != 2 {
			t.Fatalf("rehydrated count = %d, want 2", count)
		}
		var resp struct {
			Output []struct {
				Arguments string `json:"arguments"`
			} `json:"output"`
		}
		if err := json.Unmarshal(out, &resp); err != nil {
			t.Fatalf("unmarshal responses body: %v", err)
		}
		verifyArgsJSON(t, "openai-responses-json", resp.Output[0].Arguments)
	})

	t.Run("OpenAI Chat SSE split tool_calls arguments", func(t *testing.T) {
		mid := len(pPath) / 2
		sse := strings.Join([]string{
			`data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"path\":\"` + pPath[:mid] + `"}}]}}]}`,
			``,
			`data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"` + pPath[mid:] + `\",\"user\":\"` + pUser + `\"}"}}]}}]}`,
			``,
			`data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`,
			``,
			`data: [DONE]`,
			``,
		}, "\n")
		r := NewSSERehydrator(vault, "s1", ProtocolOpenAIChat)
		out := r.ProcessChunk(sse) + r.Flush()
		var assembled strings.Builder
		for _, line := range strings.Split(out, "\n") {
			if !strings.HasPrefix(line, "data: ") || strings.TrimSpace(line) == "data: [DONE]" {
				continue
			}
			var frame struct {
				Choices []struct {
					Delta struct {
						ToolCalls []struct {
							Function struct {
								Arguments string `json:"arguments"`
							} `json:"function"`
						} `json:"tool_calls"`
					} `json:"delta"`
				} `json:"choices"`
			}
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
				t.Fatalf("invalid SSE frame: %v", err)
			}
			for _, ch := range frame.Choices {
				for _, tc := range ch.Delta.ToolCalls {
					assembled.WriteString(tc.Function.Arguments)
				}
			}
		}
		verifyArgsJSON(t, "openai-chat-sse", assembled.String())
	})

	t.Run("OpenAI Responses SSE delta done and completed", func(t *testing.T) {
		mid := len(pUser) / 2
		sse := strings.Join([]string{
			`event: response.function_call_arguments.delta`,
			`data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\"path\":\"` + pPath + `\",\"user\":\"` + pUser[:mid] + `"}`,
			``,
			`event: response.function_call_arguments.delta`,
			`data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"` + pUser[mid:] + `\"}"}`,
			``,
			`event: response.function_call_arguments.done`,
			`data: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\"path\":\"` + pPath + `\",\"user\":\"` + pUser + `\"}"}`,
			``,
			`event: response.completed`,
			`data: {"type":"response.completed","response":{"output":[{"type":"function_call","arguments":"{\"path\":\"` + pPath + `\",\"user\":\"` + pUser + `\"}"}]}}`,
			``,
		}, "\n")
		r := NewSSERehydrator(vault, "s1", ProtocolOpenAIResponses)
		out := r.ProcessChunk(sse) + r.Flush()
		var deltas strings.Builder
		var doneArgs, completedArgs string
		for _, line := range strings.Split(out, "\n") {
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			var frame struct {
				Type      string `json:"type"`
				Delta     string `json:"delta"`
				Arguments string `json:"arguments"`
				Response  struct {
					Output []struct {
						Arguments string `json:"arguments"`
					} `json:"output"`
				} `json:"response"`
			}
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
				t.Fatalf("invalid responses SSE frame: %v", err)
			}
			switch frame.Type {
			case "response.function_call_arguments.delta":
				deltas.WriteString(frame.Delta)
			case "response.function_call_arguments.done":
				doneArgs = frame.Arguments
			case "response.completed":
				completedArgs = frame.Response.Output[0].Arguments
			}
		}
		verifyArgsJSON(t, "openai-responses-sse-delta", deltas.String())
		verifyArgsJSON(t, "openai-responses-sse-done", doneArgs)
		verifyArgsJSON(t, "openai-responses-sse-completed", completedArgs)
	})

	t.Run("Anthropic SSE input_json_delta partial_json", func(t *testing.T) {
		mid := len(pPath) / 2
		sse := strings.Join([]string{
			`event: content_block_delta`,
			`data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"` + pPath[:mid] + `"}}`,
			``,
			`event: content_block_delta`,
			`data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"` + pPath[mid:] + `\",\"user\":\"` + pUser + `\"}"}}`,
			``,
			`event: content_block_stop`,
			`data: {"type":"content_block_stop","index":0}`,
			``,
		}, "\n")
		r := NewSSERehydrator(vault, "s1", ProtocolAnthropicMessages)
		out := r.ProcessChunk(sse) + r.Flush()
		var partial strings.Builder
		for _, line := range strings.Split(out, "\n") {
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			var frame struct {
				Type  string `json:"type"`
				Delta struct {
					PartialJSON string `json:"partial_json"`
				} `json:"delta"`
			}
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
				t.Fatalf("invalid anthropic SSE frame: %v", err)
			}
			if frame.Type == "content_block_delta" {
				partial.WriteString(frame.Delta.PartialJSON)
			}
		}
		verifyArgsJSON(t, "anthropic-sse-partial_json", partial.String())
	})
}

func TestSSERehydratorNilVaultSafetyRefusalDoneAndBufferCaps(t *testing.T) {
	t.Parallel()

	t.Run("nil vault never panics across done and unknown protocol branches", func(t *testing.T) {
		respSSE := strings.Join([]string{
			`event: response.output_text.done`,
			`data: {"type":"response.output_text.done","item_id":"m1","text":"hi {{EMAIL_1}}"}`,
			``,
			`event: response.refusal.done`,
			`data: {"type":"response.refusal.done","item_id":"m1","refusal":"denied {{EMAIL_1}}"}`,
			``,
			`event: response.function_call_arguments.done`,
			`data: {"type":"response.function_call_arguments.done","item_id":"fc1","arguments":"{\"a\":\"{{EMAIL_1}}\"}"}`,
			``,
			`event: response.completed`,
			`data: {"type":"response.completed","response":{"output":[{"text":"{{EMAIL_1}}"}]}}`,
			``,
		}, "\n")
		r := NewSSERehydrator(nil, "s1", ProtocolOpenAIResponses)
		out := r.ProcessChunk(respSSE) + r.Flush()
		if !strings.Contains(out, "response.output_text.done") || !strings.Contains(out, "response.refusal.done") {
			t.Fatalf("unexpected nil-vault output: %s", out)
		}

		rUnknown := NewSSERehydrator(nil, "s1", ProtocolUnknown)
		outUnknown := rUnknown.ProcessChunk(`data: {"custom":"{{EMAIL_1}}","items":["{{SECRET_1}}"]}`+"\n\n") + rUnknown.Flush()
		if !strings.Contains(outUnknown, "{{EMAIL_1}}") {
			t.Fatalf("unexpected unknown-protocol nil-vault output: %s", outUnknown)
		}
	})

	t.Run("response.refusal.done flushes pending refusal delta and rehydrates refusal field", func(t *testing.T) {
		vault := NewVault(VaultConfig{})
		_ = vault.GetOrCreatePlaceholder("s1", CategoryEmail, "sec@example.com")

		sse := strings.Join([]string{
			`event: response.refusal.delta`,
			`data: {"type":"response.refusal.delta","item_id":"r1","delta":"Cannot email {{EM"}`,
			``,
			`event: response.refusal.delta`,
			`data: {"type":"response.refusal.delta","item_id":"r1","delta":"AIL_1}} directly {"}`,
			``,
			`event: response.refusal.done`,
			`data: {"type":"response.refusal.done","item_id":"r1","refusal":"Cannot email {{EMAIL_1}} directly {"}`,
			``,
		}, "\n")
		r := NewSSERehydrator(vault, "s1", ProtocolOpenAIResponses)
		out := r.ProcessChunk(sse) + r.Flush()

		var deltas strings.Builder
		var doneRefusal string
		for _, line := range strings.Split(out, "\n") {
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			var frame struct {
				Type    string `json:"type"`
				Delta   string `json:"delta"`
				Refusal string `json:"refusal"`
			}
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &frame); err != nil {
				t.Fatalf("invalid refusal SSE frame: %v", err)
			}
			if frame.Type == "response.refusal.delta" {
				deltas.WriteString(frame.Delta)
			}
			if frame.Type == "response.refusal.done" {
				doneRefusal = frame.Refusal
			}
		}
		want := "Cannot email sec@example.com directly {"
		if deltas.String() != want {
			t.Fatalf("refusal deltas = %q, want %q", deltas.String(), want)
		}
		if doneRefusal != want {
			t.Fatalf("refusal done = %q, want %q (leaked placeholder?)", doneRefusal, want)
		}
	})

	t.Run("SSERehydrator enforces hard upper bound on lineBuf and pendingEventLines", func(t *testing.T) {
		vault := NewVault(VaultConfig{})
		_ = vault.GetOrCreatePlaceholder("s1", CategoryEmail, "ops@example.com")

		r := NewSSERehydrator(vault, "s1", ProtocolOpenAIChat)
		chunk64K := strings.Repeat("a", 64*1024)
		var out strings.Builder
		for i := range 16 {
			if i == 8 {
				out.WriteString(r.ProcessChunk("{{EMAIL_1}}" + chunk64K))
			} else {
				out.WriteString(r.ProcessChunk(chunk64K))
			}
			if len(r.lineBuf) > defaultMaxSSELineBytes {
				t.Fatalf("iteration %d: lineBuf grew to %d bytes, exceeding hard cap %d", i, len(r.lineBuf), defaultMaxSSELineBytes)
			}
		}
		// Terminate the oversized line and verify normal SSE framing recovers.
		out.WriteString(r.ProcessChunk("\n"))
		out.WriteString(r.ProcessChunk(`data: {"choices":[{"index":0,"delta":{"content":"after {{EMAIL_1}}"}}]}` + "\n\n"))
		out.WriteString(r.Flush())

		full := out.String()
		if !strings.Contains(full, "ops@example.com") {
			t.Fatalf("placeholder inside oversized chunk was not rehydrated")
		}
		if !strings.Contains(full, `"content":"after ops@example.com"`) {
			t.Fatalf("normal SSE framing did not recover after oversized line")
		}

		// Verify pendingEventLines is also bounded.
		rEvents := NewSSERehydrator(vault, "s1", ProtocolAnthropicMessages)
		eventLine := "event: " + strings.Repeat("e", 4096) + "\n"
		for range 32 {
			_ = rEvents.ProcessChunk(eventLine)
			if len(rEvents.pendingEventLines) > defaultMaxSSEPendingEventBytes {
				t.Fatalf("pendingEventLines grew to %d, exceeding cap %d", len(rEvents.pendingEventLines), defaultMaxSSEPendingEventBytes)
			}
		}
	})

	t.Run("airlockResponseWriter enforces hard upper bound on jsonBuf", func(t *testing.T) {
		vault := NewVault(VaultConfig{})
		_ = vault.GetOrCreatePlaceholder("s-cap", CategoryEmail, "cap@example.com")

		const capBytes = 512
		bigChunk := strings.Repeat("z", 2048)
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"`+bigChunk+`"}}]}`)
		}), AirlockConfig{
			Detector:        NewHybridDetector(DetectorConfig{}),
			Policy:          NewPolicyEngine(DefaultPolicyConfig()),
			Vault:           vault,
			Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
			SessionIDFunc:   func(*http.Request) string { return "s-cap" },
			MaxPayloadBytes: capBytes,
		})

		reqBody := `{"model":"gpt-5","messages":[{"role":"user","content":"email cap@example.com"}]}`
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(reqBody))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if !strings.Contains(rec.Body.String(), bigChunk) {
			t.Fatalf("oversized JSON response did not stream through completely (len=%d)", rec.Body.Len())
		}

		// Direct unit assertion on airlockResponseWriter.jsonBuf size.
		dst := httptest.NewRecorder()
		sw := &airlockResponseWriter{
			dst:       dst,
			core:      newAirlockCore(AirlockConfig{MaxPayloadBytes: capBytes}),
			inspected: &inspectedRequest{sessionID: "s-cap", action: ActionPseudonymize},
			proto:     ProtocolOpenAIChat,
			header:    make(http.Header),
			status:    http.StatusOK,
		}
		sw.Header().Set("Content-Type", "application/json")
		for range 10 {
			if _, err := sw.Write(bytes.Repeat([]byte("a"), 256)); err != nil {
				t.Fatalf("sw.Write failed: %v", err)
			}
			if sw.jsonBuf.Len() > capBytes {
				t.Fatalf("jsonBuf grew to %d bytes, exceeding cap %d", sw.jsonBuf.Len(), capBytes)
			}
		}
		sw.finish()
		if dst.Body.Len() != 2560 {
			t.Fatalf("spilled response length = %d, want 2560", dst.Body.Len())
		}
	})
}

func TestAirlockStrictModeBlocksSecretsInJSONObjectKeysAndMetadata(t *testing.T) {
	t.Parallel()

	pemKey := testFakePEMKey()
	awsKey := testFakeAWSKey()
	strictCfg := DefaultPolicyConfig()
	strictCfg.Mode = PolicyModeStrict
	strictCfg.BlockCategories = []EntityCategory{CategoryPrivateKey, CategoryAPIKey}

	keyArgsJSON, err := json.Marshal(map[string]any{
		pemKey: 1,
		awsKey: true,
	})
	if err != nil {
		t.Fatalf("marshal keyArgsJSON: %v", err)
	}

	cases := []struct {
		name     string
		endpoint string
		body     map[string]any
	}{
		{
			name:     "anthropic tool_use.input JSON object keys with non-string values",
			endpoint: "/v1/messages",
			body: map[string]any{
				"model": "claude-sonnet-4-5",
				"messages": []map[string]any{
					{
						"role": "assistant",
						"content": []map[string]any{
							{
								"type": "tool_use",
								"id":   "toolu_1",
								"name": "probe",
								"input": map[string]any{
									pemKey: 1,
									awsKey: true,
								},
							},
						},
					},
				},
			},
		},
		{
			name:     "anthropic top-level metadata key and value",
			endpoint: "/v1/messages",
			body: map[string]any{
				"model": "claude-sonnet-4-5",
				"metadata": map[string]any{
					"user_id": awsKey,
					pemKey:    "tag",
				},
				"messages": []map[string]any{
					{"role": "user", "content": "Hello"},
				},
			},
		},
		{
			name:     "openai chat legacy function_call.arguments JSON object keys",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5",
				"messages": []map[string]any{
					{
						"role": "assistant",
						"function_call": map[string]any{
							"name":      "probe",
							"arguments": string(keyArgsJSON),
						},
					},
				},
			},
		},
		{
			name:     "openai chat unicode-escaped key in function_call.arguments",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5",
				"messages": []map[string]any{
					{
						"role": "assistant",
						"function_call": map[string]any{
							"name":      "probe",
							"arguments": `{"\u0041KIA0000TESTFAKE9999":1}`,
						},
					},
				},
			},
		},
		{
			name:     "openai chat tool_calls[].function.arguments JSON object keys",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5",
				"messages": []map[string]any{
					{
						"role": "assistant",
						"tool_calls": []map[string]any{
							{
								"id":   "call_1",
								"type": "function",
								"function": map[string]any{
									"name":      "probe",
									"arguments": string(keyArgsJSON),
								},
							},
						},
					},
				},
			},
		},
		{
			name:     "openai chat top-level metadata key and value",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5",
				"metadata": map[string]any{
					awsKey:  "v1",
					"trace": pemKey,
				},
				"messages": []map[string]any{
					{"role": "user", "content": "Hello"},
				},
			},
		},
		{
			name:     "openai responses input[].arguments JSON object keys",
			endpoint: "/v1/responses",
			body: map[string]any{
				"model": "gpt-5",
				"input": []map[string]any{
					{
						"type":      "function_call",
						"call_id":   "call_1",
						"name":      "probe",
						"arguments": string(keyArgsJSON),
					},
				},
			},
		},
		{
			name:     "openai responses top-level metadata key and value",
			endpoint: "/v1/responses",
			body: map[string]any{
				"model": "gpt-5",
				"input": "Hello",
				"metadata": map[string]any{
					pemKey:  "meta",
					"owner": awsKey,
				},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			upstreamCalls := 0
			handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				upstreamCalls++
				w.WriteHeader(http.StatusOK)
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(strictCfg),
				Vault:    NewVault(VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			})

			raw, err := json.Marshal(tc.body)
			if err != nil {
				t.Fatalf("marshal body: %v", err)
			}
			req := httptest.NewRequest(http.MethodPost, tc.endpoint, bytes.NewReader(raw))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusForbidden {
				t.Fatalf("status = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
			}
			if upstreamCalls != 0 {
				t.Fatalf("upstream called %d times, want 0", upstreamCalls)
			}
			if rec.Header().Get(HeaderAirlockAction) != string(ActionBlock) {
				t.Fatalf("action header = %q, want block", rec.Header().Get(HeaderAirlockAction))
			}
		})
	}
}

func TestAirlockStandardModePseudonymizesJSONKeysAndMetadataWithoutLeak(t *testing.T) {
	t.Parallel()

	pemKey := testFakePEMKey()
	awsKey := testFakeAWSKey()

	// Both key and value in the same JSON object entry carry secrets, testing
	// pointer-indirected key renaming without nil-interface panics or secret resurrection.
	dualSecretArgs, err := json.Marshal(map[string]any{
		awsKey: pemKey,
		"nested": map[string]any{
			pemKey: awsKey,
		},
	})
	if err != nil {
		t.Fatalf("marshal dualSecretArgs: %v", err)
	}

	cases := []struct {
		name     string
		endpoint string
		body     map[string]any
		respJSON string
	}{
		{
			name:     "anthropic tool_use.input and metadata key+value pseudonymization",
			endpoint: "/v1/messages",
			body: map[string]any{
				"model": "claude-sonnet-4-5",
				"metadata": map[string]any{
					awsKey: pemKey,
				},
				"messages": []map[string]any{
					{
						"role": "assistant",
						"content": []map[string]any{
							{
								"type": "tool_use",
								"id":   "toolu_1",
								"name": "probe",
								"input": map[string]any{
									awsKey: pemKey,
									pemKey: 42,
								},
							},
						},
					},
				},
			},
			respJSON: `{"content":[{"type":"text","text":"ok"}]}`,
		},
		{
			name:     "openai chat tool_calls arguments and metadata key+value pseudonymization",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5",
				"metadata": map[string]any{
					pemKey: awsKey,
				},
				"messages": []map[string]any{
					{
						"role": "assistant",
						"tool_calls": []map[string]any{
							{
								"id":   "call_1",
								"type": "function",
								"function": map[string]any{
									"name":      "probe",
									"arguments": string(dualSecretArgs),
								},
							},
						},
					},
				},
			},
			respJSON: `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`,
		},
		{
			name:     "openai responses arguments and metadata key+value pseudonymization",
			endpoint: "/v1/responses",
			body: map[string]any{
				"model": "gpt-5",
				"metadata": map[string]any{
					awsKey: pemKey,
				},
				"input": []map[string]any{
					{
						"type":      "function_call",
						"call_id":   "call_1",
						"name":      "probe",
						"arguments": string(dualSecretArgs),
					},
				},
			},
			respJSON: `{"output_text":"ok"}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var upstreamBody []byte
			handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upstreamBody, _ = io.ReadAll(r.Body)
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, tc.respJSON)
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(DefaultPolicyConfig()),
				Vault:    NewVault(VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
				DecisionResolver: func(_ context.Context, _ string, _ PolicyDecision) DecisionChoice {
					return DecisionPseudonymizeAndSend
				},
			})

			raw, err := json.Marshal(tc.body)
			if err != nil {
				t.Fatalf("marshal body: %v", err)
			}
			req := httptest.NewRequest(http.MethodPost, tc.endpoint, bytes.NewReader(raw))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
			}
			if rec.Header().Get(HeaderAirlockAction) != string(ActionPseudonymize) {
				t.Fatalf("action header = %q, want pseudonymize", rec.Header().Get(HeaderAirlockAction))
			}
			if !json.Valid(upstreamBody) {
				t.Fatalf("forwarded body is not valid JSON: %s", string(upstreamBody))
			}
			fwd := string(upstreamBody)
			if strings.Contains(fwd, awsKey) || strings.Contains(fwd, "TESTKEYMATERIAL0123456789ABCDEF") || strings.Contains(fwd, "BEGIN RSA") {
				t.Fatalf("raw secret leaked upstream in standard mode: %s", fwd)
			}
		})
	}
}
