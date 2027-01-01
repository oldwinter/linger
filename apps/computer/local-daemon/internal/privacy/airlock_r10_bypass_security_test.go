package privacy

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func wrapBase64MIME(raw []byte, lineLen int) string {
	enc := base64.StdEncoding.EncodeToString(raw)
	if lineLen <= 0 || len(enc) <= lineLen {
		return enc
	}
	var b strings.Builder
	for i := 0; i < len(enc); i += lineLen {
		if i > 0 {
			b.WriteString("\r\n")
		}
		b.WriteString(enc[i:min(i+lineLen, len(enc))])
	}
	return b.String()
}

func makePolicyForMode(mode PolicyMode) PolicyConfig {
	cfg := DefaultPolicyConfig()
	cfg.Mode = mode
	if mode == PolicyModeStrict {
		cfg.BlockCategories = []EntityCategory{CategoryPrivateKey, CategoryAPIKey, CategorySSN}
	}
	return cfg
}

func anthropicDocBody(source map[string]any) map[string]any {
	return map[string]any{
		"model":      "claude-sonnet-4-5",
		"max_tokens": 128,
		"messages": []map[string]any{
			{"role": "user", "content": []map[string]any{{"type": "document", "source": source}}},
		},
	}
}

func anthropicBlockBody(role string, blocks ...map[string]any) map[string]any {
	return map[string]any{
		"model":    "claude-sonnet-4-5",
		"messages": []map[string]any{{"role": role, "content": blocks}},
	}
}

func chatMessagesBody(msgs ...map[string]any) map[string]any {
	return map[string]any{"model": "gpt-5", "messages": msgs}
}

func responsesInputBody(items ...map[string]any) map[string]any {
	return map[string]any{"model": "gpt-5", "input": items}
}

func assertBlockedBothTransports(t *testing.T, mode PolicyMode, endpoint string, body map[string]any, forbiddenLeaks ...string) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	cfg := makePolicyForMode(mode)

	handlerCalls := 0
	var logBuf bytes.Buffer
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		handlerCalls++
		w.WriteHeader(http.StatusOK)
	}), AirlockConfig{
		Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:    NewPolicyEngine(cfg),
		Vault:     NewVault(VaultConfig{}),
		AuditSink: NewAuditStore(16),
		Logger:    slog.New(slog.NewJSONHandler(&logBuf, nil)),
	})
	req := httptest.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || handlerCalls != 0 || rec.Header().Get(HeaderAirlockAction) != string(ActionBlock) {
		t.Fatalf("handler[%s] status=%d calls=%d action=%q body=%s, want 403/0/block",
			mode, rec.Code, handlerCalls, rec.Header().Get(HeaderAirlockAction), rec.Body.String())
	}
	for _, secret := range forbiddenLeaks {
		if secret != "" && (strings.Contains(rec.Body.String(), secret) || strings.Contains(logBuf.String(), secret)) {
			t.Fatalf("handler[%s] leaked secret %q in response or logs", mode, secret)
		}
	}

	rtCalls := 0
	rt := NewAirlockRoundTripper(roundTripFunc(func(*http.Request) (*http.Response, error) {
		rtCalls++
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(nil))}, nil
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(cfg),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	rtReq := httptest.NewRequest(http.MethodPost, "https://api.example.com"+endpoint, bytes.NewReader(raw))
	rtReq.Header.Set("Content-Type", "application/json")
	rtResp, rtErr := rt.RoundTrip(rtReq)
	if rtErr != nil {
		t.Fatalf("RoundTrip[%s] error: %v", mode, rtErr)
	}
	rtBody, _ := io.ReadAll(rtResp.Body)
	_ = rtResp.Body.Close()
	if rtResp.StatusCode != http.StatusForbidden || rtCalls != 0 || rtResp.Header.Get(HeaderAirlockAction) != string(ActionBlock) {
		t.Fatalf("RoundTrip[%s] status=%d calls=%d action=%q body=%s, want 403/0/block",
			mode, rtResp.StatusCode, rtCalls, rtResp.Header.Get(HeaderAirlockAction), string(rtBody))
	}
}

func assertAllowedClean(t *testing.T, mode PolicyMode, endpoint string, body map[string]any) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	upstreamCalls := 0
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamCalls++
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(makePolicyForMode(mode)),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	req := httptest.NewRequest(http.MethodPost, endpoint, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || upstreamCalls != 1 || rec.Header().Get(HeaderAirlockAction) != string(ActionAllow) {
		t.Fatalf("clean[%s] status=%d calls=%d action=%q body=%s, want 200/1/allow",
			mode, rec.Code, upstreamCalls, rec.Header().Get(HeaderAirlockAction), rec.Body.String())
	}
}

func TestAirlockVector1SourceTypeCaseWhitespaceBase64Bypass(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	pemKey := testFakePEMKey()
	ssn := "123-45-6789"
	payloads := []struct {
		label, data, leak string
	}{
		{"mime_wrapped_aws", wrapBase64MIME([]byte("aws_key="+awsKey), 16), awsKey},
		{"mime_wrapped_pem", wrapBase64MIME([]byte(pemKey), 20), "TESTKEYMATERIAL0123456789ABCDEF"},
		{"urlsafe_unpadded_ssn", base64.RawURLEncoding.EncodeToString([]byte("ssn=" + ssn)), ssn},
		{"base64_unicode_escaped_aws", base64.StdEncoding.EncodeToString([]byte(`{"k":"\u0041KIA0000TESTFAKE9999"}`)), awsKey},
	}

	for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
		for _, srcType := range []string{"BASE64", " base64 ", "BaSe64", "\tBASE64\n"} {
			for _, p := range payloads {
				t.Run(string(mode)+"/"+strings.TrimSpace(srcType)+"/"+p.label, func(t *testing.T) {
					t.Parallel()
					body := anthropicDocBody(map[string]any{"type": srcType, "media_type": "text/plain", "data": p.data})
					assertBlockedBothTransports(t, mode, "/v1/messages", body, p.leak)
				})
			}
		}
	}

	t.Run("strict_rejects_unknown_source_type_fail_closed", func(t *testing.T) {
		t.Parallel()
		body := anthropicDocBody(map[string]any{"type": "custom_opaque", "media_type": "text/plain", "data": "clean text"})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/messages", body)
	})

	t.Run("positive_clean_base64_text_allowed", func(t *testing.T) {
		t.Parallel()
		cleanB64 := wrapBase64MIME([]byte("Quarterly engineering roadmap summary with no secrets."), 20)
		for _, srcType := range []string{"base64", "BASE64", " base64 "} {
			body := anthropicDocBody(map[string]any{"type": srcType, "media_type": "text/plain; charset=utf-8", "data": cleanB64})
			assertAllowedClean(t, PolicyModeStrict, "/v1/messages", body)
		}
	})
}

func TestAirlockVector2RedactedThinkingEncryptedContentAndSignatureBypass(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	pemKey := testFakePEMKey()
	b64AWS := base64.StdEncoding.EncodeToString([]byte("key=" + awsKey))
	b64PEM := wrapBase64MIME([]byte(pemKey), 24)

	secretCases := []struct {
		name, endpoint, leak string
		body                 map[string]any
	}{
		{"redacted_thinking_plaintext_aws", "/v1/messages", awsKey,
			anthropicBlockBody("assistant", map[string]any{"type": "redacted_thinking", "data": awsKey})},
		{"redacted_thinking_uppercase_pem", "/v1/messages", "TESTKEYMATERIAL0123456789ABCDEF",
			anthropicBlockBody("assistant", map[string]any{"type": "REDACTED_THINKING", "data": pemKey})},
		{"redacted_thinking_whitespace_base64_aws", "/v1/messages", awsKey,
			anthropicBlockBody("assistant", map[string]any{"type": " redacted_thinking ", "data": b64AWS})},
		{"redacted_thinking_base64_pem", "/v1/messages", "TESTKEYMATERIAL0123456789ABCDEF",
			anthropicBlockBody("assistant", map[string]any{"type": "redacted_thinking", "data": b64PEM})},
		{"responses_encrypted_content_aws", "/v1/responses", awsKey,
			responsesInputBody(map[string]any{"type": "reasoning", "encrypted_content": awsKey})},
		{"responses_encrypted_content_base64_pem", "/v1/responses", "TESTKEYMATERIAL0123456789ABCDEF",
			responsesInputBody(map[string]any{"type": "reasoning", "encrypted_content": b64PEM})},
		{"thinking_signature_plaintext_aws", "/v1/messages", awsKey,
			anthropicBlockBody("assistant", map[string]any{"type": "thinking", "thinking": "clean", "signature": awsKey})},
		{"thinking_signature_plaintext_pem", "/v1/messages", "TESTKEYMATERIAL0123456789ABCDEF",
			anthropicBlockBody("assistant", map[string]any{"type": "thinking", "thinking": "clean", "signature": pemKey})},
		{"thinking_signature_base64_aws", "/v1/messages", awsKey,
			anthropicBlockBody("assistant", map[string]any{"type": "thinking", "thinking": "clean", "signature": b64AWS})},
		{"non_thinking_block_signature_high_entropy", "/v1/messages", "",
			anthropicBlockBody("assistant", map[string]any{"type": "text", "text": "clean", "signature": "X9k2M8pQ4vL7nR3wT6yB1zC5hJ0dF"})},
		{"citation_encrypted_index_aws", "/v1/messages", awsKey,
			anthropicBlockBody("assistant", map[string]any{"type": "text", "text": "summary", "citations": []map[string]any{
				{"type": "web_search_result_location", "encrypted_index": awsKey},
			}})},
	}

	for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
		for _, tc := range secretCases {
			t.Run(string(mode)+"/"+tc.name, func(t *testing.T) {
				t.Parallel()
				assertBlockedBothTransports(t, mode, tc.endpoint, tc.body, tc.leak)
			})
		}
	}

	t.Run("strict_blocks_untrusted_opaque_blobs", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name, endpoint string
			body           map[string]any
		}{
			{"redacted_thinking_opaque", "/v1/messages",
				anthropicBlockBody("assistant", map[string]any{"type": "redacted_thinking", "data": "EjRWeJCrze8="})},
			{"redacted_thinking_uppercase_opaque", "/v1/messages",
				anthropicBlockBody("assistant", map[string]any{"type": " REDACTED_THINKING ", "data": "EjRWeJCrze8="})},
			{"encrypted_content_opaque", "/v1/responses",
				responsesInputBody(map[string]any{"type": "reasoning", "encrypted_content": "EjRWeJCrze8="})},
			{"encrypted_index_opaque", "/v1/messages",
				anthropicBlockBody("assistant", map[string]any{"type": "text", "text": "summary", "citations": []map[string]any{
					{"type": "web_search_result_location", "encrypted_index": "EjRWeJCrze8="},
				}})},
			{"thinking_forged_signature_opaque", "/v1/messages",
				anthropicBlockBody("assistant", map[string]any{
					"type": "thinking", "thinking": "Checking normal steps.",
					"signature": "EqoBCkYICxgCKkB9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i1h0g",
				})},
			{"thinking_forged_signature_short_base64", "/v1/messages",
				anthropicBlockBody("assistant", map[string]any{
					"type": "thinking", "thinking": "clean", "signature": "EjRWeJCrze8=",
				})},
			{"non_thinking_forged_signature_opaque", "/v1/messages",
				anthropicBlockBody("assistant", map[string]any{
					"type": "text", "text": "clean", "signature": "clean-forged-sig",
				})},
			{"thinking_non_string_signature_opaque", "/v1/messages",
				anthropicBlockBody("assistant", map[string]any{
					"type": "thinking", "thinking": "clean", "signature": []string{"opaque"},
				})},
			{"reasoning_content_forged_signature_object", "/v1/chat/completions",
				chatMessagesBody(map[string]any{
					"role": "assistant", "content": "clean",
					"reasoning_content": map[string]any{
						"type": "thinking", "thinking": "clean",
						"signature": "EqoBCkYICxgCKkB9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i1h0g",
					},
				})},
			{"reasoning_content_redacted_thinking_slice", "/v1/chat/completions",
				chatMessagesBody(map[string]any{
					"role": "assistant", "content": "clean",
					"reasoning_content": []map[string]any{
						{"type": "redacted_thinking", "data": "EjRWeJCrze8="},
					},
				})},
			{"reasoning_content_opaque_base64_pdf", "/v1/chat/completions",
				chatMessagesBody(map[string]any{
					"role": "assistant", "content": "clean",
					"reasoning_content": []map[string]any{
						{"type": "document", "source": map[string]any{
							"type": "base64", "media_type": "application/pdf",
							"data": base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\nopaque\n")),
						}},
					},
				})},
			{"refusal_forged_signature_slice", "/v1/chat/completions",
				chatMessagesBody(map[string]any{
					"role": "assistant", "content": "clean",
					"refusal": []map[string]any{
						{"type": "thinking", "thinking": "clean",
							"signature": "EqoBCkYICxgCKkB9z8y7x6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i1h0g"},
					},
				})},
			{"refusal_redacted_thinking_object", "/v1/chat/completions",
				chatMessagesBody(map[string]any{
					"role": "assistant", "content": "clean",
					"refusal": map[string]any{"type": "redacted_thinking", "data": "EjRWeJCrze8="},
				})},
			{"refusal_opaque_base64_pdf", "/v1/responses",
				responsesInputBody(map[string]any{
					"type": "message", "role": "assistant",
					"refusal": []map[string]any{
						{"type": "document", "source": map[string]any{
							"type": "base64", "media_type": "application/pdf",
							"data": base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\nopaque\n")),
						}},
					},
				})},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body)
			})
		}
	})

	t.Run("positive_session_captured_opaque_tokens_and_isolation", func(t *testing.T) {
		t.Parallel()

		const (
			redactedBlob = "EuABCkYICxgCKkBupstreamRedactedThinkingOpaqueBlob0123456789"
			thinkingSig  = "EqoBCkYICxgCKkBupstreamThinkingSignatureToken0123456789"
			encIndex     = "Eo4BCioIupstreamCitationEncryptedIndex0123456789"
			encContent   = "gAAAAABupstreamOpenAIResponsesEncryptedReasoning0123456789"
		)

		upstreamMux := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			var req struct {
				Stream bool `json:"stream"`
			}
			_ = json.Unmarshal(raw, &req)
			if strings.HasSuffix(r.URL.Path, "/messages") {
				if req.Stream {
					w.Header().Set("Content-Type", "text/event-stream")
					_, _ = io.WriteString(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\""+redactedBlob+"\"}}\n\n")
					_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n")
					_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\""+thinkingSig[:20]+"\"}}\n\n")
					_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\""+thinkingSig[20:]+"\"}}\n\n")
					_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n")
					_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"citations_delta\",\"citation\":{\"encrypted_index\":\""+encIndex+"\"}}}\n\n")
					_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":2}\n\n")
					_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"content": []map[string]any{
						{"type": "redacted_thinking", "data": redactedBlob},
						{"type": "thinking", "thinking": "Done.", "signature": thinkingSig},
						{"type": "text", "text": "Cited.", "citations": []map[string]any{{"type": "web_search_result_location", "encrypted_index": encIndex}}},
					},
				})
				return
			}
			if req.Stream {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"reasoning\",\"encrypted_content\":\""+encContent+"\"}}\n\n")
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"output": []map[string]any{{"type": "reasoning", "encrypted_content": encContent}},
			})
		})

		verifyRoundTrip := func(t *testing.T, label string, stream bool, useHandler bool) {
			t.Helper()
			strictCfg := makePolicyForMode(PolicyModeStrict)
			vault := NewVault(VaultConfig{})
			activeSession := "sess-" + label + "-a"
			cfg := AirlockConfig{
				Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:        NewPolicyEngine(strictCfg),
				Vault:         vault,
				Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
				SessionIDFunc: func(*http.Request) string { return activeSession },
			}

			var doPost func(path string, body map[string]any) int
			if useHandler {
				h := NewAirlockHandler(upstreamMux, cfg)
				doPost = func(path string, body map[string]any) int {
					raw, _ := json.Marshal(body)
					req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
					req.Header.Set("Content-Type", "application/json")
					rec := httptest.NewRecorder()
					h.ServeHTTP(rec, req)
					return rec.Code
				}
			} else {
				srv := httptest.NewServer(upstreamMux)
				t.Cleanup(srv.Close)
				client := &http.Client{Transport: NewAirlockRoundTripper(srv.Client().Transport, cfg)}
				doPost = func(path string, body map[string]any) int {
					raw, _ := json.Marshal(body)
					req, _ := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(raw))
					req.Header.Set("Content-Type", "application/json")
					resp, err := client.Do(req)
					if err != nil {
						t.Fatalf("client.Do %s: %v", path, err)
					}
					_, _ = io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					return resp.StatusCode
				}
			}

			if code := doPost("/v1/messages", map[string]any{
				"model": "claude-sonnet-4-5", "stream": stream,
				"messages": []map[string]any{{"role": "user", "content": "Think carefully."}},
			}); code != http.StatusOK {
				t.Fatalf("%s turn1 anthropic = %d, want 200", label, code)
			}
			turn2Anthropic := anthropicBlockBody("assistant",
				map[string]any{"type": "redacted_thinking", "data": redactedBlob},
				map[string]any{"type": "thinking", "thinking": "Done.", "signature": thinkingSig},
				map[string]any{"type": "text", "text": "Cited.", "citations": []map[string]any{
					{"type": "web_search_result_location", "encrypted_index": encIndex},
				}},
			)
			if code := doPost("/v1/messages", turn2Anthropic); code != http.StatusOK {
				t.Fatalf("%s turn2 anthropic echoed opaque tokens = %d, want 200", label, code)
			}
			if code := doPost("/v1/responses", map[string]any{
				"model": "gpt-5", "stream": stream, "input": "Reason about this.",
			}); code != http.StatusOK {
				t.Fatalf("%s turn1 responses = %d, want 200", label, code)
			}
			if code := doPost("/v1/responses", responsesInputBody(
				map[string]any{"type": "reasoning", "encrypted_content": encContent},
			)); code != http.StatusOK {
				t.Fatalf("%s turn2 responses echoed encrypted_content = %d, want 200", label, code)
			}

			// Tampered, cross-kind, and cross-session replays must all fail closed.
			if code := doPost("/v1/messages", anthropicBlockBody("assistant",
				map[string]any{"type": "redacted_thinking", "data": redactedBlob + "X"},
			)); code != http.StatusForbidden {
				t.Fatalf("%s tampered redacted_thinking = %d, want 403", label, code)
			}
			if code := doPost("/v1/messages", anthropicBlockBody("assistant",
				map[string]any{"type": "thinking", "thinking": "Done.", "signature": thinkingSig + "X"},
			)); code != http.StatusForbidden {
				t.Fatalf("%s tampered thinking signature = %d, want 403", label, code)
			}
			if code := doPost("/v1/messages", anthropicBlockBody("assistant",
				map[string]any{"type": "thinking", "thinking": "Done.", "signature": redactedBlob},
			)); code != http.StatusForbidden {
				t.Fatalf("%s cross-kind signature replay = %d, want 403", label, code)
			}
			if code := doPost("/v1/responses", responsesInputBody(
				map[string]any{"type": "reasoning", "encrypted_content": redactedBlob},
			)); code != http.StatusForbidden {
				t.Fatalf("%s cross-kind replay = %d, want 403", label, code)
			}
			activeSession = "sess-" + label + "-b"
			if code := doPost("/v1/messages", turn2Anthropic); code != http.StatusForbidden {
				t.Fatalf("%s cross-session replay = %d, want 403", label, code)
			}
			if code := doPost("/v1/messages", anthropicBlockBody("assistant",
				map[string]any{"type": "thinking", "thinking": "Done.", "signature": thinkingSig},
			)); code != http.StatusForbidden {
				t.Fatalf("%s cross-session signature replay = %d, want 403", label, code)
			}
		}

		verifyRoundTrip(t, "rt-sse", true, false)
		verifyRoundTrip(t, "rt-json", false, false)
		verifyRoundTrip(t, "handler-sse", true, true)
		verifyRoundTrip(t, "handler-json", false, true)
	})
}

func TestAirlockVector3NameCitationsAnnotationsAndMetadataBypass(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	pemKey := testFakePEMKey()

	strictCases := []struct {
		name, endpoint, leak string
		body                 map[string]any
	}{
		{"chat_message_name_aws", "/v1/chat/completions", awsKey,
			chatMessagesBody(map[string]any{"role": "user", "name": awsKey, "content": "Hello"})},
		{"chat_message_name_pem", "/v1/chat/completions", "TESTKEYMATERIAL0123456789ABCDEF",
			chatMessagesBody(map[string]any{"role": "user", "name": pemKey, "content": "Hello"})},
		{"chat_tool_call_function_name_aws", "/v1/chat/completions", awsKey,
			chatMessagesBody(map[string]any{"role": "assistant", "tool_calls": []map[string]any{
				{"id": "call_1", "type": "function", "function": map[string]any{"name": awsKey, "arguments": "{}"}},
			}})},
		{"chat_function_call_name_aws", "/v1/chat/completions", awsKey,
			chatMessagesBody(map[string]any{"role": "assistant", "function_call": map[string]any{"name": awsKey, "arguments": "{}"}})},
		{"chat_annotations_url_citation_secret", "/v1/chat/completions", awsKey,
			chatMessagesBody(map[string]any{"role": "assistant", "content": "See link.", "annotations": []map[string]any{
				{"type": "url_citation", "url_citation": map[string]any{"url": "https://docs.example.com/?token=" + awsKey, "title": "Ref"}},
			}})},
		{"responses_output_text_annotations_secret", "/v1/responses", awsKey,
			responsesInputBody(map[string]any{"type": "message", "role": "assistant", "content": []map[string]any{
				{"type": "output_text", "text": "Summary.", "annotations": []map[string]any{
					{"type": "url_citation", "title": awsKey, "url": "https://docs.example.com"},
				}},
			}})},
		{"anthropic_citations_cited_text_secret", "/v1/messages", awsKey,
			anthropicBlockBody("assistant", map[string]any{"type": "text", "text": "Quoted.", "citations": []map[string]any{
				{"type": "char_location", "cited_text": "Key is " + awsKey, "document_title": "notes.txt"},
			}})},
		{"text_object_annotations_secret", "/v1/responses", awsKey,
			responsesInputBody(map[string]any{"type": "message", "content": []map[string]any{
				{"type": "output_text", "text": map[string]any{"value": "ok", "annotations": []map[string]any{{"text": awsKey}}}},
			}})},
		{"metadata_tool_call_id_secret", "/v1/chat/completions", awsKey,
			chatMessagesBody(map[string]any{"role": "tool", "tool_call_id": awsKey, "content": "done"})},
		{"metadata_image_url_detail_secret", "/v1/chat/completions", awsKey,
			chatMessagesBody(map[string]any{"role": "user", "content": []map[string]any{
				{"type": "image_url", "image_url": map[string]any{"url": "data:text/plain,clean", "detail": awsKey}},
			}})},
		{"metadata_cache_control_extra_secret", "/v1/messages", awsKey,
			anthropicBlockBody("user", map[string]any{"type": "text", "text": "hello", "cache_control": map[string]any{"type": "ephemeral", "leak": awsKey}})},
		{"metadata_type_confused_index_secret", "/v1/messages", awsKey,
			anthropicBlockBody("user", map[string]any{"type": "text", "text": "hello", "index": awsKey})},
		{"metadata_audio_extra_secret", "/v1/chat/completions", awsKey,
			chatMessagesBody(map[string]any{"role": "assistant", "audio": map[string]any{"id": "audio_1", "extra": awsKey}})},
	}

	for _, tc := range strictCases {
		t.Run("strict/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body, tc.leak)
		})
	}

	t.Run("standard_mode_never_leaks_name_citations_or_metadata", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name, endpoint string
			body           map[string]any
		}{
			{"chat_name_pseudonymized", "/v1/chat/completions",
				chatMessagesBody(map[string]any{"role": "user", "name": awsKey, "content": "Hello"})},
			{"anthropic_citations_pseudonymized", "/v1/messages",
				anthropicBlockBody("assistant", map[string]any{"type": "text", "text": "Quoted.", "citations": []map[string]any{
					{"type": "char_location", "cited_text": awsKey},
				}})},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				var upstreamSeen string
				handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					b, _ := io.ReadAll(r.Body)
					upstreamSeen = string(b)
					w.Header().Set("Content-Type", "application/json")
					_, _ = io.WriteString(w, `{"ok":true}`)
				}), AirlockConfig{
					Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
					Policy:   NewPolicyEngine(DefaultPolicyConfig()),
					Vault:    NewVault(VaultConfig{}),
					Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
				})
				raw, _ := json.Marshal(tc.body)
				req := httptest.NewRequest(http.MethodPost, tc.endpoint, bytes.NewReader(raw))
				req.Header.Set("Content-Type", "application/json")
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK || rec.Header().Get(HeaderAirlockAction) != string(ActionPseudonymize) {
					t.Fatalf("status=%d action=%q, want 200 pseudonymize", rec.Code, rec.Header().Get(HeaderAirlockAction))
				}
				if strings.Contains(upstreamSeen, awsKey) {
					t.Fatalf("raw AWS key leaked upstream in standard mode: %s", upstreamSeen)
				}
			})
		}
		assertBlockedBothTransports(t, PolicyModeStandard, "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "user", "name": pemKey, "content": "Hello"}),
			"TESTKEYMATERIAL0123456789ABCDEF")
		assertBlockedBothTransports(t, PolicyModeStandard, "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "tool", "tool_call_id": awsKey, "content": "done"}),
			awsKey)
	})

	t.Run("positive_benign_name_citations_annotations_and_metadata_allowed", func(t *testing.T) {
		t.Parallel()
		assertAllowedClean(t, PolicyModeStrict, "/v1/chat/completions", chatMessagesBody(
			map[string]any{"role": "user", "name": "assistant_helper", "content": "Hello"},
			map[string]any{"role": "assistant", "content": "See docs.", "annotations": []map[string]any{
				{"type": "url_citation", "url_citation": map[string]any{"url": "https://docs.example.com/guide", "title": "Guide"}},
			}},
			map[string]any{"role": "tool", "tool_call_id": "call_01A09q90qw90lq917835lq9", "content": "ok"},
		))
		assertAllowedClean(t, PolicyModeStrict, "/v1/messages", anthropicBlockBody("user", map[string]any{
			"type":          "document",
			"citations":     map[string]any{"enabled": true},
			"cache_control": map[string]any{"type": "ephemeral"},
			"source":        map[string]any{"type": "text", "media_type": "text/plain", "data": "Clean handbook excerpt."},
		}))
	})
}

func TestAirlockVector4MediaTypeAndMimeTypeParameterSmuggling(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	pemKey := testFakePEMKey()
	cleanB64 := base64.StdEncoding.EncodeToString([]byte("Hello clean world."))
	b64AWS := base64.StdEncoding.EncodeToString([]byte("k=" + awsKey))

	secretMediaCases := []struct {
		name, leak string
		source     map[string]any
	}{
		{"text_source_media_type_x_secret_aws", awsKey,
			map[string]any{"type": "text", "media_type": "text/plain; x-secret=" + awsKey, "data": "clean text"}},
		{"base64_source_media_type_x_secret_aws", awsKey,
			map[string]any{"type": "base64", "media_type": "text/plain; x-secret=" + awsKey, "data": cleanB64}},
		{"base64_source_clean_media_type_plus_evil_mime_type", awsKey,
			map[string]any{"type": "base64", "media_type": "text/plain", "mime_type": "text/plain; x-secret=" + awsKey, "data": cleanB64}},
		{"media_type_secret_in_charset_param", awsKey,
			map[string]any{"type": "base64", "media_type": "text/plain; charset=" + awsKey, "data": cleanB64}},
		{"media_type_secret_in_text_subtype", awsKey,
			map[string]any{"type": "base64", "media_type": "text/" + awsKey, "data": cleanB64}},
		{"media_type_base64_secret_in_param", awsKey,
			map[string]any{"type": "base64", "media_type": "text/plain; x-secret=" + b64AWS, "data": cleanB64}},
		{"malformed_media_type_with_pem", "TESTKEYMATERIAL0123456789ABCDEF",
			map[string]any{"type": "text", "media_type": "text/plain; broken; x-secret=" + pemKey, "data": "clean text"}},
	}

	for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
		for _, tc := range secretMediaCases {
			t.Run(string(mode)+"/"+tc.name, func(t *testing.T) {
				t.Parallel()
				assertBlockedBothTransports(t, mode, "/v1/messages", anthropicDocBody(tc.source), tc.leak)
			})
		}
	}

	t.Run("strict_rejects_arbitrary_non_charset_mime_parameters", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name, endpoint string
			body           map[string]any
		}{
			{"source_base64_arbitrary_param", "/v1/messages",
				anthropicDocBody(map[string]any{"type": "base64", "media_type": "text/plain; x-exfil=stealth-payload", "data": cleanB64})},
			{"source_text_arbitrary_param", "/v1/messages",
				anthropicDocBody(map[string]any{"type": "text", "media_type": "text/plain; x-exfil=stealth-payload", "data": "hello"})},
			{"data_uri_arbitrary_param", "/v1/responses",
				responsesInputBody(map[string]any{"role": "user", "content": []map[string]any{
					{"type": "input_file", "file_data": "data:text/plain;x-exfil=stealth-payload;base64," + cleanB64},
				}})},
			{"direct_content_block_mime_type_param", "/v1/messages",
				anthropicBlockBody("user", map[string]any{"type": "text", "text": "hello", "mime_type": "text/plain; x-exfil=stealth-payload"})},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body)
			})
		}
	})

	t.Run("positive_canonical_text_media_types_allowed", func(t *testing.T) {
		t.Parallel()
		for _, mt := range []string{"text/plain", "text/plain; charset=utf-8", "text/markdown; charset=UTF-8", "application/json"} {
			for _, src := range []map[string]any{
				{"type": "text", "media_type": mt, "data": "Clean document content."},
				{"type": "base64", "media_type": mt, "data": cleanB64},
			} {
				assertAllowedClean(t, PolicyModeStrict, "/v1/messages", anthropicDocBody(src))
			}
		}
	})
}

func TestAirlockSchemaMismatchTypeConfusedScalarBypass(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	pemKey := testFakePEMKey()
	escAWS := `\u0041` + "KIA" + "0000TESTFAKE9999"
	dataURIAWS := "data:text/plain;base64," + base64.StdEncoding.EncodeToString([]byte("secret="+awsKey))
	dupJSONAWS := `{"k":"` + awsKey + `","k":"clean"}`

	cases := []struct {
		name         string
		endpoint     string
		body         map[string]any
		leak         string
		alwaysBlocks bool // true when secret is PEM or lives in a read-only/decoded inspection slot
	}{
		{"function_call_scalar_aws", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "function_call": awsKey}), awsKey, false},
		{"function_call_scalar_pem", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "function_call": pemKey}), "TESTKEYMATERIAL0123456789ABCDEF", true},
		{"function_call_scalar_data_uri_aws", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "function_call": dataURIAWS}), awsKey, true},
		{"function_call_scalar_dup_json_aws", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "function_call": dupJSONAWS}), awsKey, true},
		{"function_scalar_aws", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "function": awsKey}), awsKey, false},
		{"tool_calls_scalar_aws", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "tool_calls": awsKey}), awsKey, false},
		{"tool_calls_scalar_unicode_aws", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "tool_calls": escAWS}), awsKey, true},
		{"tool_calls_array_of_strings_aws", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "tool_calls": []any{awsKey}}), awsKey, false},
		{"tool_calls_array_of_strings_pem", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "tool_calls": []any{pemKey}}), "TESTKEYMATERIAL0123456789ABCDEF", true},
		{"tool_calls_array_of_strings_data_uri_aws", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "tool_calls": []any{dataURIAWS}}), awsKey, true},
		{"tool_calls_nested_array_aws", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "tool_calls": []any{[]any{awsKey}}}), awsKey, false},
		{"citations_scalar_aws", "/v1/messages",
			anthropicBlockBody("assistant", map[string]any{"type": "text", "text": "ok", "citations": awsKey}), awsKey, false},
		{"citations_scalar_data_uri_aws", "/v1/messages",
			anthropicBlockBody("assistant", map[string]any{"type": "text", "text": "ok", "citations": dataURIAWS}), awsKey, true},
		{"citations_array_of_strings_unicode_aws", "/v1/messages",
			anthropicBlockBody("assistant", map[string]any{"type": "text", "text": "ok", "citations": []any{escAWS}}), awsKey, true},
		{"annotations_scalar_aws", "/v1/chat/completions",
			chatMessagesBody(map[string]any{"role": "assistant", "content": "ok", "annotations": awsKey}), awsKey, false},
		{"annotations_array_of_strings_data_uri_aws", "/v1/responses",
			responsesInputBody(map[string]any{"type": "message", "content": []map[string]any{
				{"type": "output_text", "text": "ok", "annotations": []any{dataURIAWS}},
			}}), awsKey, true},
		{"cache_control_scalar_aws", "/v1/messages",
			anthropicBlockBody("user", map[string]any{"type": "text", "text": "ok", "cache_control": awsKey}), awsKey, true},
		{"cache_control_array_of_strings_data_uri_aws", "/v1/messages",
			anthropicBlockBody("user", map[string]any{"type": "text", "text": "ok", "cache_control": []any{dataURIAWS}}), awsKey, true},
		{"top_level_tools_scalar_aws", "/v1/responses",
			map[string]any{"model": "gpt-5", "tools": awsKey, "input": "hello"}, awsKey, false},
		{"top_level_tools_array_of_strings_aws", "/v1/responses",
			map[string]any{"model": "gpt-5", "tools": []any{awsKey}, "input": "hello"}, awsKey, false},
	}

	for _, tc := range cases {
		t.Run("strict/"+tc.name, func(t *testing.T) {
			t.Parallel()
			assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body, tc.leak)
		})
		for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
			t.Run(string(mode)+"/"+tc.name, func(t *testing.T) {
				t.Parallel()
				raw, err := json.Marshal(tc.body)
				if err != nil {
					t.Fatalf("marshal: %v", err)
				}
				var upstreamSeen string
				upstreamCalls := 0
				handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					upstreamCalls++
					b, _ := io.ReadAll(r.Body)
					upstreamSeen = string(b)
					w.Header().Set("Content-Type", "application/json")
					_, _ = io.WriteString(w, `{"ok":true}`)
				}), AirlockConfig{
					Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
					Policy:   NewPolicyEngine(makePolicyForMode(mode)),
					Vault:    NewVault(VaultConfig{}),
					Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
				})
				req := httptest.NewRequest(http.MethodPost, tc.endpoint, bytes.NewReader(raw))
				req.Header.Set("Content-Type", "application/json")
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)

				if tc.alwaysBlocks && (mode == PolicyModeStandard || tc.leak != "TESTKEYMATERIAL0123456789ABCDEF") {
					if rec.Code != http.StatusForbidden || upstreamCalls != 0 {
						t.Fatalf("mode=%s status=%d calls=%d body=%s, want 403/0", mode, rec.Code, upstreamCalls, rec.Body.String())
					}
					return
				}
				if rec.Code == http.StatusForbidden {
					if upstreamCalls != 0 {
						t.Fatalf("mode=%s blocked yet upstream called %d times", mode, upstreamCalls)
					}
					return
				}
				if rec.Code != http.StatusOK || rec.Header().Get(HeaderAirlockAction) != string(ActionPseudonymize) {
					t.Fatalf("mode=%s status=%d action=%q body=%s, want 200 pseudonymize or 403 block",
						mode, rec.Code, rec.Header().Get(HeaderAirlockAction), rec.Body.String())
				}
				if strings.Contains(upstreamSeen, tc.leak) || strings.Contains(upstreamSeen, escAWS) {
					t.Fatalf("mode=%s leaked raw secret upstream: %s", mode, upstreamSeen)
				}
			})
		}
	}

	t.Run("direct_collectPromptAllStrings_handles_scalar_string", func(t *testing.T) {
		t.Parallel()
		var slots []textSlot
		collectPromptAllStrings(awsKey, 0, &slots, nil)
		if len(slots) == 0 {
			t.Fatalf("collectPromptAllStrings dropped scalar string")
		}
		found := false
		for _, s := range slots {
			if s.get() == awsKey {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("collectPromptAllStrings did not capture scalar string %q", awsKey)
		}
	})
}
