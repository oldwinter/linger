package privacy

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type chunkedErrReader struct {
	chunks []string
	idx    int
	endErr error
}

func (r *chunkedErrReader) Read(p []byte) (int, error) {
	if r.idx >= len(r.chunks) {
		if r.endErr != nil {
			return 0, r.endErr
		}
		return 0, io.EOF
	}
	n := copy(p, r.chunks[r.idx])
	r.chunks[r.idx] = r.chunks[r.idx][n:]
	if len(r.chunks[r.idx]) == 0 {
		r.idx++
	}
	return n, nil
}

func (r *chunkedErrReader) Close() error { return nil }

func TestAirlockMultilineSSECaptureAndBytePreservation(t *testing.T) {
	t.Parallel()

	const (
		redactedBlob = "EuABCkYICxgCKkBmultilineRedactedThinkingOpaqueBlob0123456789"
		thinkingSig  = "EqoBCkYICxgCKkBmultilineThinkingSignatureToken0123456789ABCD"
		encIndex     = "Eo4BCioImultilineCitationEncryptedIndex0123456789"
		encContent   = "gAAAAABmultilineOpenAIResponsesEncryptedReasoning0123456789"
	)

	anthropicStream := strings.Join([]string{
		"\xef\xbb\xbf: keep-alive comment",
		"event: content_block_start",
		`data: {"type":"content_block_start",`,
		`data: "index":0,`,
		`data: "content_block":{"type":"redacted_thinking",`,
		`data: "data":"` + redactedBlob + `"}}`,
		"",
		"event: content_block_stop",
		`data: {"type":"content_block_stop",`,
		`data: "index":0}`,
		"",
		"event: content_block_delta",
		`data:{"type":"content_block_delta",`,
		`data: "index":1,`,
		`data: "delta":{"type":"signature_delta","signature":"` + thinkingSig[:24] + `"}}`,
		"",
		"event: content_block_delta",
		`data: {"type":"content_block_delta",`,
		`data:   "index":1,`,
		`data:   "delta":{"type":"signature_delta","signature":"` + thinkingSig[24:] + `"}}`,
		"",
		"event: content_block_stop",
		`data: {"type":"content_block_stop",`,
		`data: "index":1}`,
		"",
		"event: content_block_delta",
		`data: {"type":"content_block_delta","index":2,`,
		`data: "delta":{"type":"citations_delta","citation":{"encrypted_index":"` + encIndex + `"}}}`,
		"",
		"event: content_block_stop",
		`data: {"type":"content_block_stop","index":2}`,
		"",
		"event: message_stop",
		`data: {"type":"message_stop"}`,
		"",
		"",
	}, "\r\n")

	responsesStream := strings.Join([]string{
		"event: response.output_item.done",
		`data: {"type":"response.output_item.done",`,
		`data: "item":{"type":"reasoning",`,
		`data: "encrypted_content":"` + encContent + `"}}`,
	}, "\n") // intentionally no trailing blank line to verify clean-EOF complete JSON flush

	runMode := func(t *testing.T, label string, useHandler bool, chunkSize int) {
		t.Helper()
		strictCfg := makePolicyForMode(PolicyModeStrict)
		vault := NewVault(VaultConfig{})
		cfg := AirlockConfig{
			Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:        NewPolicyEngine(strictCfg),
			Vault:         vault,
			Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
			SessionIDFunc: func(*http.Request) string { return "multiline-" + label },
		}

		upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			var req struct {
				Stream bool `json:"stream"`
			}
			_ = json.Unmarshal(raw, &req)
			if !req.Stream {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"ok":true}`)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			payload := anthropicStream
			if strings.HasSuffix(r.URL.Path, "/responses") {
				payload = responsesStream
			}
			for i := 0; i < len(payload); i += chunkSize {
				_, _ = io.WriteString(w, payload[i:min(i+chunkSize, len(payload))])
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
			}
		})

		doPost := func(path string, body map[string]any) (int, string) {
			raw, _ := json.Marshal(body)
			if useHandler {
				h := NewAirlockHandler(upstream, cfg)
				req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
				req.Header.Set("Content-Type", "application/json")
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, req)
				return rec.Code, rec.Body.String()
			}
			srv := httptest.NewServer(upstream)
			defer srv.Close()
			client := &http.Client{Transport: NewAirlockRoundTripper(srv.Client().Transport, cfg)}
			req, _ := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(raw))
			req.Header.Set("Content-Type", "application/json")
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("client.Do %s: %v", path, err)
			}
			b, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err != nil {
				t.Fatalf("read body %s: %v", path, err)
			}
			return resp.StatusCode, string(b)
		}

		code, body := doPost("/v1/messages", map[string]any{
			"model": "claude-sonnet-4-5", "stream": true,
			"messages": []map[string]any{{"role": "user", "content": "Think."}},
		})
		if code != http.StatusOK {
			t.Fatalf("%s anthropic turn1 = %d, want 200", label, code)
		}
		if body != anthropicStream {
			t.Fatalf("%s anthropic SSE bytes mutated:\ngot:  %q\nwant: %q", label, body, anthropicStream)
		}

		turn2Anthropic := anthropicBlockBody("assistant",
			map[string]any{"type": "redacted_thinking", "data": redactedBlob},
			map[string]any{"type": "thinking", "thinking": "Done.", "signature": thinkingSig},
			map[string]any{"type": "text", "text": "Cited.", "citations": []map[string]any{
				{"type": "web_search_result_location", "encrypted_index": encIndex},
			}},
		)
		if code, respBody := doPost("/v1/messages", turn2Anthropic); code != http.StatusOK {
			t.Fatalf("%s anthropic turn2 = %d (body=%s), want 200", label, code, respBody)
		}

		code, body = doPost("/v1/responses", map[string]any{
			"model": "gpt-5", "stream": true, "input": "Reason.",
		})
		if code != http.StatusOK {
			t.Fatalf("%s responses turn1 = %d, want 200", label, code)
		}
		if body != responsesStream {
			t.Fatalf("%s responses SSE bytes mutated:\ngot:  %q\nwant: %q", label, body, responsesStream)
		}
		if code, respBody := doPost("/v1/responses", responsesInputBody(
			map[string]any{"type": "reasoning", "encrypted_content": encContent},
		)); code != http.StatusOK {
			t.Fatalf("%s responses turn2 = %d (body=%s), want 200", label, code, respBody)
		}
	}

	runMode(t, "handler-1byte", true, 1)
	runMode(t, "handler-17byte", true, 17)
	runMode(t, "rt-7byte", false, 7)
}

func TestAirlockInterruptedSSEDiscardsUnfinishedSignatureBuffers(t *testing.T) {
	t.Parallel()

	const (
		completedSig   = "EqoBCkYICxgCKkBcompletedSignatureBlock0Token0123456789"
		partialSig     = "EqoBCkYICxgCKkBinterruptedPartialSignaturePrefix01234"
		trailingBlob   = "EuABCkYICxgCKkBunterminatedTrailingRedactedBlob012345"
		trailingEncIdx = "Eo4BCioIunterminatedInlineCitationEncryptedIndex012345"
	)

	cases := []struct {
		name             string
		chunks           []string
		readErr          error
		closeEarly       bool
		expectCompleted  bool
		untrustedSig     string
		untrustedRedBlob string
		untrustedEncIdx  string
	}{
		{
			name: "eof_before_content_block_stop_discards_partial_signature",
			chunks: []string{
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"" + completedSig + "\"}}\n\n",
				"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"" + partialSig[:20] + "\"}}\n\n",
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"" + partialSig[20:] + "\"}}\n\n",
			},
			expectCompleted: true,
			untrustedSig:    partialSig,
		},
		{
			name: "message_stop_without_content_block_stop_discards_partial_signature",
			chunks: []string{
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"" + partialSig + "\"}}\n\n",
				"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
			},
			untrustedSig: partialSig,
		},
		{
			name: "read_error_mid_stream_discards_partial_signature_and_trailing_event",
			chunks: []string{
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"" + partialSig + "\"}}\n\n",
				"data: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"" + trailingBlob + "\"}}",
			},
			readErr:          io.ErrUnexpectedEOF,
			untrustedSig:     partialSig,
			untrustedRedBlob: trailingBlob,
		},
		{
			name: "premature_close_before_eof_discards_partial_signature_and_trailing_event",
			chunks: []string{
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"" + partialSig + "\"}}\n\n",
				"data: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"" + trailingBlob + "\"}}",
			},
			closeEarly:       true,
			untrustedSig:     partialSig,
			untrustedRedBlob: trailingBlob,
		},
		{
			name: "content_block_start_inline_signature_redacted_thinking_and_citations_without_stop_discarded",
			chunks: []string{
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"Step.\",\"signature\":\"" + partialSig + "\"}}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"" + trailingBlob + "\"}}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"text\",\"text\":\"Ref.\",\"citations\":[\"non-map\",{\"type\":\"web_search_result_location\",\"encrypted_index\":\"" + trailingEncIdx + "\"}]}}\n\n",
				"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":9}\n\n",
			},
			untrustedSig:     partialSig,
			untrustedRedBlob: trailingBlob,
			untrustedEncIdx:  trailingEncIdx,
		},
		{
			name: "content_block_start_inline_tokens_message_stop_without_block_stop_discarded",
			chunks: []string{
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"Step.\",\"signature\":\"" + partialSig + "\"}}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"" + trailingBlob + "\"}}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"text\",\"text\":\"Ref.\",\"citations\":[{\"type\":\"web_search_result_location\",\"encrypted_index\":\"" + trailingEncIdx + "\"}]}}\n\n",
				"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
			},
			untrustedSig:     partialSig,
			untrustedRedBlob: trailingBlob,
			untrustedEncIdx:  trailingEncIdx,
		},
		{
			name: "content_block_start_inline_citation_truncated_json_discarded",
			chunks: []string{
				"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"" + partialSig + "\"}}\n\n",
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"text\",\"citations\":[{\"encrypted_index\":\"" + trailingEncIdx + "\"",
			},
			untrustedSig:    partialSig,
			untrustedEncIdx: trailingEncIdx,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			vault := NewVault(VaultConfig{})
			strictCfg := makePolicyForMode(PolicyModeStrict)
			turn := 0
			upstreamCallsAfterTurn1 := 0

			rt := NewAirlockRoundTripper(roundTripFunc(func(r *http.Request) (*http.Response, error) {
				turn++
				if turn == 1 {
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
						Body:       &chunkedErrReader{chunks: append([]string(nil), tc.chunks...), endErr: tc.readErr},
					}, nil
				}
				upstreamCallsAfterTurn1++
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
				}, nil
			}), AirlockConfig{
				Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:        NewPolicyEngine(strictCfg),
				Vault:         vault,
				Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
				SessionIDFunc: func(*http.Request) string { return "interrupted-" + tc.name },
			})

			sendReq := func(body map[string]any) (*http.Response, error) {
				raw, _ := json.Marshal(body)
				req := httptest.NewRequest(http.MethodPost, "https://api.example.com/v1/messages", bytes.NewReader(raw))
				req.Header.Set("Content-Type", "application/json")
				return rt.RoundTrip(req)
			}

			resp1, err := sendReq(map[string]any{
				"model": "claude-sonnet-4-5", "stream": true,
				"messages": []map[string]any{{"role": "user", "content": "Think."}},
			})
			if err != nil {
				t.Fatalf("turn1 RoundTrip: %v", err)
			}
			if tc.closeEarly {
				buf := make([]byte, len(tc.chunks[0]))
				_, _ = io.ReadFull(resp1.Body, buf)
				_ = resp1.Body.Close()
			} else {
				_, readErr := io.ReadAll(resp1.Body)
				_ = resp1.Body.Close()
				if tc.readErr != nil && !errors.Is(readErr, tc.readErr) {
					t.Fatalf("turn1 readErr = %v, want %v", readErr, tc.readErr)
				}
			}

			// Follow-up Strict request with partial signature MUST fail closed (403, upstreamCalls == 0).
			resp2, err := sendReq(anthropicBlockBody("assistant",
				map[string]any{"type": "thinking", "thinking": "Done.", "signature": tc.untrustedSig},
			))
			if err != nil {
				t.Fatalf("turn2 RoundTrip: %v", err)
			}
			body2, _ := io.ReadAll(resp2.Body)
			_ = resp2.Body.Close()
			if resp2.StatusCode != http.StatusForbidden || upstreamCallsAfterTurn1 != 0 {
				t.Fatalf("partial signature status=%d upstreamCalls=%d body=%s, want 403/0",
					resp2.StatusCode, upstreamCallsAfterTurn1, string(body2))
			}

			if tc.untrustedRedBlob != "" {
				resp3, err := sendReq(anthropicBlockBody("assistant",
					map[string]any{"type": "redacted_thinking", "data": tc.untrustedRedBlob},
				))
				if err != nil {
					t.Fatalf("turn3 RoundTrip: %v", err)
				}
				body3, _ := io.ReadAll(resp3.Body)
				_ = resp3.Body.Close()
				if resp3.StatusCode != http.StatusForbidden || upstreamCallsAfterTurn1 != 0 {
					t.Fatalf("unterminated trailing blob status=%d upstreamCalls=%d body=%s, want 403/0",
						resp3.StatusCode, upstreamCallsAfterTurn1, string(body3))
				}
			}

			if tc.untrustedEncIdx != "" {
				respCit, err := sendReq(anthropicBlockBody("assistant",
					map[string]any{
						"type": "text",
						"text": "Ref.",
						"citations": []map[string]any{
							{"type": "web_search_result_location", "encrypted_index": tc.untrustedEncIdx},
						},
					},
				))
				if err != nil {
					t.Fatalf("turnCit RoundTrip: %v", err)
				}
				bodyCit, _ := io.ReadAll(respCit.Body)
				_ = respCit.Body.Close()
				if respCit.StatusCode != http.StatusForbidden || upstreamCallsAfterTurn1 != 0 {
					t.Fatalf("unterminated inline citation status=%d upstreamCalls=%d body=%s, want 403/0",
						respCit.StatusCode, upstreamCallsAfterTurn1, string(bodyCit))
				}
			}

			if tc.expectCompleted {
				resp4, err := sendReq(anthropicBlockBody("assistant",
					map[string]any{"type": "thinking", "thinking": "Done.", "signature": completedSig},
				))
				if err != nil {
					t.Fatalf("turn4 RoundTrip: %v", err)
				}
				body4, _ := io.ReadAll(resp4.Body)
				_ = resp4.Body.Close()
				if resp4.StatusCode != http.StatusOK || upstreamCallsAfterTurn1 != 1 {
					t.Fatalf("completed block0 signature status=%d upstreamCalls=%d body=%s, want 200/1",
						resp4.StatusCode, upstreamCallsAfterTurn1, string(body4))
				}
			}
		})
	}

	t.Run("handler_interrupted_sse_mid_signature_returns_403_zero_upstream_calls", func(t *testing.T) {
		t.Parallel()
		vault := NewVault(VaultConfig{})
		turn := 0
		turn2Calls := 0
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			turn++
			if turn == 1 {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\""+partialSig+"\"}}\n\n")
				return
			}
			turn2Calls++
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}), AirlockConfig{
			Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:        NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:         vault,
			Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
			SessionIDFunc: func(*http.Request) string { return "handler-interrupted-sig" },
		})

		raw1, _ := json.Marshal(map[string]any{
			"model": "claude-sonnet-4-5", "stream": true,
			"messages": []map[string]any{{"role": "user", "content": "Think."}},
		})
		req1 := httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewReader(raw1))
		req1.Header.Set("Content-Type", "application/json")
		rec1 := httptest.NewRecorder()
		handler.ServeHTTP(rec1, req1)
		if rec1.Code != http.StatusOK {
			t.Fatalf("turn1 status = %d, want 200", rec1.Code)
		}

		raw2, _ := json.Marshal(anthropicBlockBody("assistant",
			map[string]any{"type": "thinking", "thinking": "Done.", "signature": partialSig},
		))
		req2 := httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewReader(raw2))
		req2.Header.Set("Content-Type", "application/json")
		rec2 := httptest.NewRecorder()
		handler.ServeHTTP(rec2, req2)
		if rec2.Code != http.StatusForbidden || turn2Calls != 0 {
			t.Fatalf("handler partial signature status=%d upstreamCalls=%d body=%s, want 403/0",
				rec2.Code, turn2Calls, rec2.Body.String())
		}
	})

	t.Run("content_block_start_inline_tokens_trusted_only_after_matching_content_block_stop", func(t *testing.T) {
		t.Parallel()
		const (
			inlineSig      = "EqoBCkYICxgCKkBinlineStartSignatureToken0123456789ABCDEF"
			inlineRedacted = "EuABCkYICxgCKkBinlineStartRedactedThinkingBlob0123456789"
			inlineEncIdx   = "Eo4BCioIinlineStartCitationEncryptedIndex0123456789"
		)
		vault := NewVault(VaultConfig{})
		turn := 0
		turn2Calls := 0
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			turn++
			if turn == 1 {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"Plan.\",\"signature\":\""+inlineSig+"\"}}\n\n")
				_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n")
				_, _ = io.WriteString(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\""+inlineRedacted+"\"}}\n\n")
				_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n")
				_, _ = io.WriteString(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"text\",\"text\":\"Cited.\",\"citations\":[{\"type\":\"web_search_result_location\",\"encrypted_index\":\""+inlineEncIdx+"\"}]}}\n\n")
				_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":2}\n\n")
				_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
				return
			}
			turn2Calls++
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}), AirlockConfig{
			Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:        NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:         vault,
			Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
			SessionIDFunc: func(*http.Request) string { return "inline-start-with-stop" },
		})

		raw1, _ := json.Marshal(map[string]any{
			"model": "claude-sonnet-4-5", "stream": true,
			"messages": []map[string]any{{"role": "user", "content": "Think."}},
		})
		req1 := httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewReader(raw1))
		req1.Header.Set("Content-Type", "application/json")
		rec1 := httptest.NewRecorder()
		handler.ServeHTTP(rec1, req1)
		if rec1.Code != http.StatusOK {
			t.Fatalf("turn1 status = %d, want 200", rec1.Code)
		}

		raw2, _ := json.Marshal(anthropicBlockBody("assistant",
			map[string]any{"type": "thinking", "thinking": "Plan.", "signature": inlineSig},
			map[string]any{"type": "redacted_thinking", "data": inlineRedacted},
			map[string]any{
				"type": "text",
				"text": "Cited.",
				"citations": []map[string]any{
					{"type": "web_search_result_location", "encrypted_index": inlineEncIdx},
				},
			},
		))
		req2 := httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewReader(raw2))
		req2.Header.Set("Content-Type", "application/json")
		rec2 := httptest.NewRecorder()
		handler.ServeHTTP(rec2, req2)
		if rec2.Code != http.StatusOK || turn2Calls != 1 {
			t.Fatalf("inline start tokens with matching stop status=%d upstreamCalls=%d body=%s, want 200/1",
				rec2.Code, turn2Calls, rec2.Body.String())
		}
	})
}

func TestOpaqueTokenSSEObserverBoundsAndTainting(t *testing.T) {
	t.Parallel()

	t.Run("high_index_block_uses_single_entry_and_invalid_indices_ignored", func(t *testing.T) {
		t.Parallel()
		vault := NewVault(VaultConfig{})
		obs := newOpaqueTokenSSEObserver(vault, "s-high", ProtocolAnthropicMessages)

		obs.Write([]byte("data: {\"type\":\"content_block_delta\",\"index\":-1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"neg\"}}\n\n"))
		obs.Write([]byte("data: {\"type\":\"content_block_delta\",\"index\":1.5,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"frac\"}}\n\n"))
		obs.Write([]byte("data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"signature_delta\",\"signature\":\"missing\"}}\n\n"))
		obs.Write([]byte("data: {\"type\":\"content_block_delta\",\"index\":999999,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"high-idx-sig\"}}\n\n"))
		if len(obs.pendingBlocks) != 1 || len(obs.taintedBlocks) != 0 {
			t.Fatalf("tracked counts = (%d, %d), want (1, 0)", len(obs.pendingBlocks), len(obs.taintedBlocks))
		}
		obs.Write([]byte("data: {\"type\":\"content_block_stop\",\"index\":999999}\n\n"))
		obs.Finish(true)

		if !vault.hasOpaqueToken("s-high", opaqueTokenSignature, "high-idx-sig") {
			t.Fatalf("expected high-index signature to be captured")
		}
		for _, bad := range []string{"neg", "frac", "missing"} {
			if vault.hasOpaqueToken("s-high", opaqueTokenSignature, bad) {
				t.Fatalf("invalid-index signature %q should not be captured", bad)
			}
		}
	})

	t.Run("oversized_signature_delta_discarded_cleanly", func(t *testing.T) {
		t.Parallel()
		vault := NewVault(VaultConfig{})
		obs := newOpaqueTokenSSEObserver(vault, "s-big", ProtocolAnthropicMessages)

		bigChunk := strings.Repeat("A", maxOpaqueSignatureAccumBytes+16)
		obs.Write([]byte(fmt.Sprintf("data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"%s\"}}\n\n", bigChunk)))
		obs.Write([]byte("data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"tail\"}}\n\n"))
		if len(obs.pendingBlocks) != 0 || len(obs.taintedBlocks) != 1 {
			t.Fatalf("tracked counts = (%d, %d), want (0, 1)", len(obs.pendingBlocks), len(obs.taintedBlocks))
		}
		obs.Write([]byte("data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"))
		obs.Write([]byte("data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"good-sig\"}}\n\n"))
		obs.Write([]byte("data: {\"type\":\"content_block_stop\",\"index\":1}\n\n"))
		obs.Finish(true)

		if vault.hasOpaqueToken("s-big", opaqueTokenSignature, "tail") ||
			vault.hasOpaqueToken("s-big", opaqueTokenSignature, bigChunk+"tail") {
			t.Fatalf("overflowed signature must not be trusted")
		}
		if !vault.hasOpaqueToken("s-big", opaqueTokenSignature, "good-sig") {
			t.Fatalf("subsequent bounded block signature should still be captured")
		}
	})

	t.Run("many_active_blocks_taint_stream_fail_closed", func(t *testing.T) {
		t.Parallel()
		vault := NewVault(VaultConfig{})
		obs := newOpaqueTokenSSEObserver(vault, "s-many-active", ProtocolAnthropicMessages)

		for i := 0; i <= maxOpaqueSignatureBlocks+10; i++ {
			obs.Write([]byte(fmt.Sprintf("data: {\"type\":\"content_block_delta\",\"index\":%d,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig-%d\"}}\n\n", i, i)))
			if total := len(obs.pendingBlocks) + len(obs.taintedBlocks); total > maxOpaqueSignatureBlocks {
				t.Fatalf("iteration %d: tracked states %d exceeded hard cap %d", i, total, maxOpaqueSignatureBlocks)
			}
		}
		if !obs.captureDisabled {
			t.Fatalf("expected stream capture to be tainted/disabled after exceeding maxOpaqueSignatureBlocks")
		}
		if len(obs.pendingBlocks) != 0 || len(obs.taintedBlocks) != 0 || obs.pendingBytes != 0 {
			t.Fatalf("expected tainted stream maps to be cleared, got (%d, %d, %d)",
				len(obs.pendingBlocks), len(obs.taintedBlocks), obs.pendingBytes)
		}
		obs.Write([]byte("data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"))
		obs.Write([]byte("data: {\"type\":\"content_block_start\",\"index\":99,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"post-taint-blob\"}}\n\n"))
		obs.Write([]byte("data: {\"type\":\"content_block_stop\",\"index\":99}\n\n"))
		obs.Finish(true)

		if vault.hasOpaqueToken("s-many-active", opaqueTokenSignature, "sig-0") ||
			vault.hasOpaqueToken("s-many-active", opaqueTokenRedactedThinking, "post-taint-blob") {
			t.Fatalf("tainted stream must not trust any buffered or subsequent tokens")
		}
	})

	t.Run("many_overflowed_blocks_stay_bounded_and_taint_stream", func(t *testing.T) {
		t.Parallel()
		vault := NewVault(VaultConfig{})
		obs := newOpaqueTokenSSEObserver(vault, "s-many-ovf", ProtocolAnthropicMessages)

		bigChunk := strings.Repeat("B", maxOpaqueSignatureAccumBytes+8)
		for i := 0; i <= maxOpaqueSignatureBlocks+25; i++ {
			obs.Write([]byte(fmt.Sprintf("data: {\"type\":\"content_block_delta\",\"index\":%d,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"%s\"}}\n\n", 1000+i, bigChunk)))
			if total := len(obs.pendingBlocks) + len(obs.taintedBlocks); total > maxOpaqueSignatureBlocks {
				t.Fatalf("iteration %d: tracked states %d exceeded hard cap %d", i, total, maxOpaqueSignatureBlocks)
			}
		}
		if !obs.captureDisabled || len(obs.pendingBlocks) != 0 || len(obs.taintedBlocks) != 0 || obs.pendingBytes != 0 {
			t.Fatalf("expected overflow flood to taint and clear state: disabled=%v pending=%d tainted=%d bytes=%d",
				obs.captureDisabled, len(obs.pendingBlocks), len(obs.taintedBlocks), obs.pendingBytes)
		}
	})

	t.Run("many_unclosed_inline_start_blocks_stay_bounded_and_taint_stream", func(t *testing.T) {
		t.Parallel()
		vault := NewVault(VaultConfig{})
		obs := newOpaqueTokenSSEObserver(vault, "s-inline-flood", ProtocolAnthropicMessages)

		for i := 0; i <= maxOpaqueSignatureBlocks+5; i++ {
			obs.Write([]byte(fmt.Sprintf("data: {\"type\":\"content_block_start\",\"index\":%d,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"blob-%d\"}}\n\n", i, i)))
			if total := len(obs.pendingBlocks) + len(obs.taintedBlocks); total > maxOpaqueSignatureBlocks {
				t.Fatalf("iteration %d: tracked states %d exceeded hard cap %d", i, total, maxOpaqueSignatureBlocks)
			}
		}
		if !obs.captureDisabled || len(obs.pendingBlocks) != 0 || len(obs.taintedBlocks) != 0 || obs.pendingBytes != 0 {
			t.Fatalf("expected inline start flood to taint stream: disabled=%v pending=%d tainted=%d bytes=%d",
				obs.captureDisabled, len(obs.pendingBlocks), len(obs.taintedBlocks), obs.pendingBytes)
		}
		obs.Write([]byte("data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"))
		obs.Finish(true)
		if vault.hasOpaqueToken("s-inline-flood", opaqueTokenRedactedThinking, "blob-0") {
			t.Fatalf("tainted inline start block must not be trusted")
		}
	})

	t.Run("oversized_multiline_event_taints_active_signature_and_recovers_after_delimiter", func(t *testing.T) {
		t.Parallel()
		vault := NewVault(VaultConfig{})
		obs := newOpaqueTokenSSEObserver(vault, "s-big-event", ProtocolAnthropicMessages)

		obs.Write([]byte("data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"before-gap\"}}\n\n"))
		// Exceed maxOpaqueSSEEventBytes across multiple valid-length data lines.
		chunkLine := "data: " + strings.Repeat("x", 64*1024) + "\n"
		for i := 0; i < (maxOpaqueSSEEventBytes/(64*1024))+2; i++ {
			obs.Write([]byte(chunkLine))
			if obs.eventData.Len() > maxOpaqueSSEEventBytes {
				t.Fatalf("eventData len %d exceeded cap %d", obs.eventData.Len(), maxOpaqueSSEEventBytes)
			}
		}
		obs.Write([]byte("\n"))
		// Block 0 must not commit a gapped signature after an oversized event was dropped.
		obs.Write([]byte("data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"after-gap\"}}\n\n"))
		obs.Write([]byte("data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"))
		// Subsequent block 1 after blank-line reset should still capture cleanly.
		obs.Write([]byte("data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"clean-after-reset\"}}\n\n"))
		obs.Write([]byte("data: {\"type\":\"content_block_stop\",\"index\":1}\n\n"))
		obs.Finish(true)

		if vault.hasOpaqueToken("s-big-event", opaqueTokenSignature, "before-gapafter-gap") ||
			vault.hasOpaqueToken("s-big-event", opaqueTokenSignature, "after-gap") {
			t.Fatalf("gapped signature across oversized event must not be trusted")
		}
		if !vault.hasOpaqueToken("s-big-event", opaqueTokenSignature, "clean-after-reset") {
			t.Fatalf("expected subsequent clean block after oversized event delimiter to be captured")
		}
	})

	t.Run("inline_citation_overflow_in_content_block_start_taints_block_and_fails_strict_403", func(t *testing.T) {
		t.Parallel()
		citations := make([]map[string]any, 0, maxOpaqueCitationsPerBlock+2)
		for i := 0; i < maxOpaqueCitationsPerBlock+2; i++ {
			citations = append(citations, map[string]any{
				"type":            "web_search_result_location",
				"encrypted_index": fmt.Sprintf("Eo4BCioIinlineOverflowEncIdx%03d", i),
			})
		}
		startFrame, err := json.Marshal(map[string]any{
			"type":  "content_block_start",
			"index": 0,
			"content_block": map[string]any{
				"type":      "text",
				"text":      "Overflowed citations.",
				"citations": citations,
			},
		})
		if err != nil {
			t.Fatalf("marshal start frame: %v", err)
		}

		vault := NewVault(VaultConfig{})
		turn := 0
		turn2Calls := 0
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			turn++
			if turn == 1 {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "event: content_block_start\ndata: "+string(startFrame)+"\n\n")
				_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n")
				_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
				return
			}
			turn2Calls++
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}), AirlockConfig{
			Detector:      NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:        NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:         vault,
			Logger:        slog.New(slog.NewJSONHandler(io.Discard, nil)),
			SessionIDFunc: func(*http.Request) string { return "inline-citation-overflow" },
		})

		raw1, _ := json.Marshal(map[string]any{
			"model": "claude-sonnet-4-5", "stream": true,
			"messages": []map[string]any{{"role": "user", "content": "Cite."}},
		})
		req1 := httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewReader(raw1))
		req1.Header.Set("Content-Type", "application/json")
		rec1 := httptest.NewRecorder()
		handler.ServeHTTP(rec1, req1)
		if rec1.Code != http.StatusOK {
			t.Fatalf("turn1 status = %d, want 200", rec1.Code)
		}

		raw2, _ := json.Marshal(anthropicBlockBody("assistant",
			map[string]any{
				"type": "text",
				"text": "Overflowed citations.",
				"citations": []map[string]any{
					{"type": "web_search_result_location", "encrypted_index": "Eo4BCioIinlineOverflowEncIdx000"},
				},
			},
		))
		req2 := httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewReader(raw2))
		req2.Header.Set("Content-Type", "application/json")
		rec2 := httptest.NewRecorder()
		handler.ServeHTTP(rec2, req2)
		if rec2.Code != http.StatusForbidden || turn2Calls != 0 {
			t.Fatalf("overflowed inline citation status=%d upstreamCalls=%d body=%s, want 403/0",
				rec2.Code, turn2Calls, rec2.Body.String())
		}
	})
}
