package privacy

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAirlockStrictModeBlocksMultimodalAndMCPServerSecrets(t *testing.T) {
	t.Parallel()

	pemKey := testFakePEMKey()
	awsKey := testFakeAWSKey()
	strictCfg := DefaultPolicyConfig()
	strictCfg.Mode = PolicyModeStrict
	strictCfg.BlockCategories = []EntityCategory{CategoryPrivateKey, CategoryAPIKey}

	b64PEM := base64.StdEncoding.EncodeToString([]byte(pemKey))
	b64AWS := base64.StdEncoding.EncodeToString([]byte("aws_key=" + awsKey))

	cases := []struct {
		name     string
		endpoint string
		body     map[string]any
	}{
		{
			name:     "anthropic_document_source_text_pem",
			endpoint: "/v1/messages",
			body: map[string]any{
				"model":      "claude-sonnet-4-5",
				"max_tokens": 128,
				"messages": []map[string]any{
					{
						"role": "user",
						"content": []map[string]any{
							{
								"type": "document",
								"source": map[string]any{
									"type":       "text",
									"media_type": "text/plain",
									"data":       pemKey,
								},
							},
						},
					},
				},
			},
		},
		{
			name:     "anthropic_document_source_text_aws",
			endpoint: "/v1/messages",
			body: map[string]any{
				"model":      "claude-sonnet-4-5",
				"max_tokens": 128,
				"messages": []map[string]any{
					{
						"role": "user",
						"content": []map[string]any{
							{
								"type": "document",
								"source": map[string]any{
									"type":       "text",
									"media_type": "text/plain",
									"data":       awsKey,
								},
							},
						},
					},
				},
			},
		},
		{
			name:     "top_level_mcp_servers_authorization_token_aws",
			endpoint: "/v1/messages",
			body: map[string]any{
				"model":      "claude-sonnet-4-5",
				"max_tokens": 128,
				"mcp_servers": []map[string]any{
					{
						"type":                "url",
						"url":                 "https://mcp.example.com/sse",
						"name":                "corp-mcp",
						"authorization_token": awsKey,
					},
				},
				"messages": []map[string]any{
					{"role": "user", "content": "Hello"},
				},
			},
		},
		{
			name:     "top_level_mcp_servers_headers_and_url_pem",
			endpoint: "/v1/messages",
			body: map[string]any{
				"model":      "claude-sonnet-4-5",
				"max_tokens": 128,
				"mcp_servers": []map[string]any{
					{
						"type": "url",
						"url":  "https://mcp.example.com/sse?key=" + awsKey,
						"name": "corp-mcp",
						"headers": map[string]any{
							"X-Key": pemKey,
						},
					},
				},
				"messages": []map[string]any{
					{"role": "user", "content": "Hello"},
				},
			},
		},
		{
			name:     "openai_chat_image_url_plaintext_secret",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5",
				"messages": []map[string]any{
					{
						"role": "user",
						"content": []map[string]any{
							{
								"type": "image_url",
								"image_url": map[string]any{
									"url": "https://cdn.example.com/img.png?token=" + awsKey,
								},
							},
						},
					},
				},
			},
		},
		{
			name:     "openai_chat_image_url_data_uri_base64_pem",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5",
				"messages": []map[string]any{
					{
						"role": "user",
						"content": []map[string]any{
							{
								"type": "image_url",
								"image_url": map[string]any{
									"url": "data:text/plain;base64," + b64PEM,
								},
							},
						},
					},
				},
			},
		},
		{
			name:     "openai_responses_input_file_file_data_raw_pem",
			endpoint: "/v1/responses",
			body: map[string]any{
				"model": "gpt-5",
				"input": []map[string]any{
					{
						"role": "user",
						"content": []map[string]any{
							{
								"type":      "input_file",
								"filename":  "key.pem",
								"file_data": pemKey,
							},
						},
					},
				},
			},
		},
		{
			name:     "openai_responses_input_file_file_data_base64_aws",
			endpoint: "/v1/responses",
			body: map[string]any{
				"model": "gpt-5",
				"input": []map[string]any{
					{
						"role": "user",
						"content": []map[string]any{
							{
								"type":      "input_file",
								"filename":  "creds.txt",
								"file_data": "data:text/plain;base64," + b64AWS,
							},
						},
					},
				},
			},
		},
		{
			name:     "strict_mode_blocks_opaque_binary_image_url_fail_closed",
			endpoint: "/v1/chat/completions",
			body: map[string]any{
				"model": "gpt-5",
				"messages": []map[string]any{
					{
						"role": "user",
						"content": []map[string]any{
							{
								"type": "image_url",
								"image_url": map[string]any{
									"url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
								},
							},
						},
					},
				},
			},
		},
		{
			name:     "strict_mode_blocks_opaque_binary_document_pdf_fail_closed",
			endpoint: "/v1/messages",
			body: map[string]any{
				"model":      "claude-sonnet-4-5",
				"max_tokens": 128,
				"messages": []map[string]any{
					{
						"role": "user",
						"content": []map[string]any{
							{
								"type": "document",
								"source": map[string]any{
									"type":       "base64",
									"media_type": "application/pdf",
									"data":       base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n%opaque binary pdf\n")),
								},
							},
						},
					},
				},
			},
		},
		{
			name:     "strict_mode_blocks_opaque_binary_input_file_pdf_fail_closed",
			endpoint: "/v1/responses",
			body: map[string]any{
				"model": "gpt-5",
				"input": []map[string]any{
					{
						"role": "user",
						"content": []map[string]any{
							{
								"type":      "input_file",
								"filename":  "contract.pdf",
								"file_data": "data:application/pdf;base64," + base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n")),
							},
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
				t.Fatalf("status = %d, want 403 (action=%q, body=%s)", rec.Code, rec.Header().Get(HeaderAirlockAction), rec.Body.String())
			}
			if upstreamCalls != 0 {
				t.Fatalf("upstream called %d times, want 0", upstreamCalls)
			}
			if rec.Header().Get(HeaderAirlockAction) != string(ActionBlock) {
				t.Fatalf("action header = %q, want block", rec.Header().Get(HeaderAirlockAction))
			}

			// Also verify AirlockRoundTripper blocks the same payload fail-closed.
			rtCalls := 0
			rt := NewAirlockRoundTripper(roundTripFunc(func(*http.Request) (*http.Response, error) {
				rtCalls++
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     make(http.Header),
					Body:       io.NopCloser(bytes.NewReader(nil)),
				}, nil
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(strictCfg),
				Vault:    NewVault(VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			})
			rtReq := httptest.NewRequest(http.MethodPost, "https://api.example.com"+tc.endpoint, bytes.NewReader(raw))
			rtReq.Header.Set("Content-Type", "application/json")
			rtResp, rtErr := rt.RoundTrip(rtReq)
			if rtErr != nil {
				t.Fatalf("RoundTrip error: %v", rtErr)
			}
			_ = rtResp.Body.Close()
			if rtResp.StatusCode != http.StatusForbidden || rtCalls != 0 {
				t.Fatalf("RoundTrip status=%d upstreamCalls=%d, want 403 and 0", rtResp.StatusCode, rtCalls)
			}
		})
	}

	t.Run("strict_mode_allows_clean_text_document_and_clean_mcp_servers", func(t *testing.T) {
		t.Parallel()
		upstreamCalls := 0
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamCalls++
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"content":[{"type":"text","text":"ok"}]}`)
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(strictCfg),
			Vault:    NewVault(VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		})
		body := map[string]any{
			"model":      "claude-sonnet-4-5",
			"max_tokens": 128,
			"mcp_servers": []map[string]any{
				{
					"type": "url",
					"url":  "https://mcp.example.com/sse",
					"name": "docs",
				},
			},
			"messages": []map[string]any{
				{
					"role": "user",
					"content": []map[string]any{
						{
							"type": "document",
							"source": map[string]any{
								"type":       "text",
								"media_type": "text/plain",
								"data":       "Quarterly product roadmap summary with no secrets.",
							},
						},
					},
				},
			},
		}
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/v1/messages", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || upstreamCalls != 1 {
			t.Fatalf("clean text document + mcp_servers status=%d upstreamCalls=%d body=%s", rec.Code, upstreamCalls, rec.Body.String())
		}
	})
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}
