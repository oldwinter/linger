package unifiedgateway

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// TestR5_P0A_EscapedPathQueryFragmentDriftRejected covers P0-A:
// Swapping BaseURL during AcquireLease from /v1 to /v1%2F, /v1%2f, /v1?x=1,
// or /v1#frag MUST be detected as endpoint drift (never normalized equal to /v1)
// and fail closed across all three protocols with zero upstream hits and zero
// leaked leases.
func TestR5_P0A_EscapedPathQueryFragmentDriftRejected(t *testing.T) {
	protocols := []struct {
		name string
		path string
		body string
	}{
		{"chat", "/v1/chat/completions", `{"model":"qwen","messages":[{"role":"user","content":"hi"}]}`},
		{"responses", "/v1/responses", `{"model":"qwen","input":"hi"}`},
		{"messages", "/v1/messages", `{"model":"qwen","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`},
	}

	drifts := []struct {
		name   string
		suffix string
	}{
		{"escaped_slash_upper", "/v1%2F"},
		{"escaped_slash_lower", "/v1%2f"},
		{"query_string", "/v1?extra=1"},
		{"fragment", "/v1#frag"},
	}

	var upstreamHits atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"leaked"},"finish_reason":"stop"}]}`)
	}))
	defer up.Close()

	// Verify direct unit equivalence: /v1 and /v1/ match, while /v1%2F, /v1%2f,
	// /v1?extra=1, /v1#frag all produce distinct keys from /v1.
	baseKey := normalizeComparableBaseURL(up.URL + "/v1")
	if got := normalizeComparableBaseURL(up.URL + "/v1/"); got != baseKey {
		t.Fatalf("expected /v1 and /v1/ to normalize identically: %q vs %q", baseKey, got)
	}
	for _, d := range drifts {
		if got := normalizeComparableBaseURL(up.URL + d.suffix); got == baseKey {
			t.Fatalf("drift %s (%q) must NOT normalize equal to /v1 (%q)", d.name, up.URL+d.suffix, baseKey)
		}
	}

	for _, drift := range drifts {
		for _, proto := range protocols {
			t.Run(drift.name+"/"+proto.name, func(t *testing.T) {
				upstreamHits.Store(0)
				cat := &hookCatalog{
					models: []ModelInfo{{
						ID:             "qwen",
						Name:           "Qwen",
						PiModel:        "localmodels-lib-qwen/qwen",
						State:          "loaded",
						BaseURL:        up.URL + "/v1",
						ServedModel:    "qwen-served",
						Installed:      true,
						MaxConcurrency: 1,
					}},
					onAcquireLease: func(_ string, c *hookCatalog) {
						c.mu.Lock()
						defer c.mu.Unlock()
						c.models[0].BaseURL = up.URL + drift.suffix
					},
				}

				svc, err := NewService(Options{
					StateDirectory:     t.TempDir(),
					Catalog:            cat,
					LANRefreshInterval: -1,
					AirgapEnabled:      func() bool { return false },
				})
				if err != nil {
					t.Fatalf("NewService: %v", err)
				}
				defer svc.Close(context.Background())
				_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
				st, err := svc.Start()
				if err != nil {
					t.Fatalf("Start: %v", err)
				}
				key, _ := svc.SecretAPIKey()

				req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body))
				req.Header.Set("Authorization", "Bearer "+key)
				req.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("request failed: %v", err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusServiceUnavailable {
					t.Fatalf("%s/%s expected 503 on drift, got %d", drift.name, proto.name, resp.StatusCode)
				}
				if upstreamHits.Load() != 0 {
					t.Fatalf("%s/%s leaked %d upstream hits", drift.name, proto.name, upstreamHits.Load())
				}
				if cat.activeLeases.Load() != 0 {
					t.Fatalf("%s/%s leaked %d active leases", drift.name, proto.name, cat.activeLeases.Load())
				}
			})
		}
	}
}

// TestR5_P1C1_CaseInsensitiveJSONKeysRejectMalformedWithoutPanic covers P1-C1:
// Uppercase/mixed-case variants ("Choices": [null], "CHOICES": [{}], "Message": {},
// duplicate "choices"+"Choices") MUST be rejected cleanly with zero panics across
// all three protocols in both stream and non-stream modes.
func TestR5_P1C1_CaseInsensitiveJSONKeysRejectMalformedWithoutPanic(t *testing.T) {
	protocols := []struct {
		name string
		path string
		body func(stream bool) string
	}{
		{"chat", "/v1/chat/completions", func(stream bool) string {
			return fmt.Sprintf(`{"model":"qwen","stream":%v,"messages":[{"role":"user","content":"hi"}]}`, stream)
		}},
		{"responses", "/v1/responses", func(stream bool) string {
			return fmt.Sprintf(`{"model":"qwen","stream":%v,"input":"hi"}`, stream)
		}},
		{"messages", "/v1/messages", func(stream bool) string {
			return fmt.Sprintf(`{"model":"qwen","stream":%v,"max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`, stream)
		}},
	}

	t.Run("stream_case_variants_no_panic_and_fail", func(t *testing.T) {
		var sseScript atomic.Value
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, sseScript.Load().(string))
		}))
		defer up.Close()

		cat := &fakeCatalog{models: []ModelInfo{{
			ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
			BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 4,
		}}}
		svc, err := NewService(Options{
			StateDirectory:     t.TempDir(),
			Catalog:            cat,
			LANRefreshInterval: -1,
			AirgapEnabled:      func() bool { return false },
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())
		_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
		st, err := svc.Start()
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		key, _ := svc.SecretAPIKey()

		scripts := []struct {
			name   string
			script string
		}{
			{"Choices_null", "data: {\"id\":\"c\",\"Choices\":[null]}\n\ndata: [DONE]\n\n"},
			{"Choices_valid_body_uppercase_key", "data: {\"id\":\"c\",\"Choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"},
			{"Delta_valid_body_uppercase_key", "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"Delta\":{\"role\":\"assistant\",\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"},
			{"Content_valid_body_uppercase_key", "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"Content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"},
			{"CHOICES_empty_obj", "data: {\"id\":\"c\",\"CHOICES\":[{}]}\n\ndata: [DONE]\n\n"},
			{"Message_shell_mixed_case", "data: {\"id\":\"c\",\"Choices\":[{\"index\":0,\"Message\":{},\"Finish_Reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"},
			{"duplicate_choices_casing", "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}],\"Choices\":[null]}\n\ndata: [DONE]\n\n"},
			{"Error_mixed_case", "data: {\"Error\":\"upstream boom\"}\n\ndata: [DONE]\n\n"},
		}

		for _, sc := range scripts {
			sseScript.Store(sc.script)
			for _, proto := range protocols {
				t.Run(sc.name+"/"+proto.name, func(t *testing.T) {
					req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body(true)))
					req.Header.Set("Authorization", "Bearer "+key)
					req.Header.Set("Content-Type", "application/json")
					resp, err := http.DefaultClient.Do(req)
					if err != nil {
						t.Fatalf("do: %v", err)
					}
					raw, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					out := string(raw)

					m := svc.Metrics()
					last := m.Recent[len(m.Recent)-1]
					if last.State == "complete" {
						t.Fatalf("%s/%s erroneously marked complete; out=%s", sc.name, proto.name, out)
					}
					switch proto.name {
					case "chat":
						if strings.Contains(out, "[DONE]") || !strings.Contains(out, `"error"`) {
							t.Fatalf("%s/chat expected error frame without [DONE], got %s", sc.name, out)
						}
					case "responses":
						if strings.Contains(out, "response.completed") || !strings.Contains(out, "response.failed") {
							t.Fatalf("%s/responses expected response.failed without response.completed, got %s", sc.name, out)
						}
					case "messages":
						if strings.Contains(out, "message_stop") || !strings.Contains(out, "event: error") {
							t.Fatalf("%s/messages expected event: error without message_stop, got %s", sc.name, out)
						}
					}
				})
			}
		}
	})

	t.Run("non_stream_case_variants_return_502_no_panic", func(t *testing.T) {
		var bodyText atomic.Value
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, bodyText.Load().(string))
		}))
		defer up.Close()

		cat := &fakeCatalog{models: []ModelInfo{{
			ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
			BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 4,
		}}}
		svc, err := NewService(Options{
			StateDirectory:     t.TempDir(),
			Catalog:            cat,
			LANRefreshInterval: -1,
			AirgapEnabled:      func() bool { return false },
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())
		_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
		st, err := svc.Start()
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		key, _ := svc.SecretAPIKey()

		payloads := []struct {
			name string
			body string
		}{
			{"Choices_null", `{"id":"c","Choices":[null]}`},
			{"Choices_valid_body_uppercase_key", `{"id":"c","Choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}]}`},
			{"Message_valid_body_uppercase_key", `{"id":"c","choices":[{"index":0,"Message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}]}`},
			{"Content_valid_body_uppercase_key", `{"id":"c","choices":[{"index":0,"message":{"role":"assistant","Content":"hi"},"finish_reason":"stop"}]}`},
			{"CHOICES_empty_obj", `{"id":"c","CHOICES":[{}]}`},
			{"Message_empty_obj", `{"id":"c","Choices":[{"index":0,"Message":{}}]}`},
			{"Error_mixed_case", `{"Error":"boom"}`},
		}
		for _, p := range payloads {
			bodyText.Store(p.body)
			for _, proto := range protocols {
				t.Run(p.name+"/"+proto.name, func(t *testing.T) {
					req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body(false)))
					req.Header.Set("Authorization", "Bearer "+key)
					req.Header.Set("Content-Type", "application/json")
					resp, err := http.DefaultClient.Do(req)
					if err != nil {
						t.Fatalf("do: %v", err)
					}
					respRaw, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					if resp.StatusCode != http.StatusBadGateway {
						t.Fatalf("%s/%s expected 502, got %d body=%s", p.name, proto.name, resp.StatusCode, string(respRaw))
					}
				})
			}
		}
	})
}

// TestR5_P1C2_SecondaryChoiceCannotMaskEmptyPrimaryChoice covers P1-C2:
// Because Responses and Anthropic stream translators only consume choices[0],
// content present only in choices[1] MUST NOT mask an empty choices[0] (whether
// choices[0] has empty delta {} or bare finish_reason "stop").
func TestR5_P1C2_SecondaryChoiceCannotMaskEmptyPrimaryChoice(t *testing.T) {
	var sseScript atomic.Value
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, sseScript.Load().(string))
	}))
	defer up.Close()

	cat := &fakeCatalog{models: []ModelInfo{{
		ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
		BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 4,
	}}}
	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            cat,
		LANRefreshInterval: -1,
		AirgapEnabled:      func() bool { return false },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())
	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
	st, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()

	protocols := []struct {
		name string
		path string
		body string
	}{
		{"responses", "/v1/responses", `{"model":"qwen","stream":true,"input":"hi"}`},
		{"messages", "/v1/messages", `{"model":"qwen","stream":true,"max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`},
	}

	cases := []struct {
		name        string
		script      string
		wantSuccess bool
	}{
		{
			name:        "choice0_empty_delta_choice1_has_content",
			script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{}},{\"index\":1,\"delta\":{\"role\":\"assistant\",\"content\":\"dropped\"}}]}\n\ndata: [DONE]\n\n",
			wantSuccess: false,
		},
		{
			name:        "choice0_bare_stop_choice1_has_content",
			script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"},{\"index\":1,\"delta\":{\"role\":\"assistant\",\"content\":\"dropped\"}}]}\n\ndata: [DONE]\n\n",
			wantSuccess: false,
		},
		{
			name:        "choice0_valid_content_choice1_extra_succeeds",
			script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hello\"}},{\"index\":1,\"delta\":{\"role\":\"assistant\",\"content\":\"alt\"}}]}\n\ndata: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
			wantSuccess: true,
		},
	}

	for _, tc := range cases {
		sseScript.Store(tc.script)
		for _, proto := range protocols {
			t.Run(tc.name+"/"+proto.name, func(t *testing.T) {
				req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body))
				req.Header.Set("Authorization", "Bearer "+key)
				req.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("do: %v", err)
				}
				raw, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				out := string(raw)

				m := svc.Metrics()
				last := m.Recent[len(m.Recent)-1]
				if tc.wantSuccess {
					if last.State != "complete" || last.Status != http.StatusOK {
						t.Fatalf("%s/%s expected complete/200, got state=%s status=%d out=%s", tc.name, proto.name, last.State, last.Status, out)
					}
					if !strings.Contains(out, "hello") {
						t.Fatalf("%s/%s expected choices[0] content 'hello', got %s", tc.name, proto.name, out)
					}
					return
				}
				if last.State == "complete" {
					t.Fatalf("%s/%s erroneously marked complete; out=%s", tc.name, proto.name, out)
				}
				switch proto.name {
				case "responses":
					if strings.Contains(out, "response.completed") || !strings.Contains(out, "response.failed") {
						t.Fatalf("%s/responses expected response.failed without response.completed, got %s", tc.name, out)
					}
				case "messages":
					if strings.Contains(out, "message_stop") || !strings.Contains(out, "event: error") {
						t.Fatalf("%s/messages expected event: error without message_stop, got %s", tc.name, out)
					}
				}
			})
		}
	}
}

// TestR7_DuplicateJSONKeysAndUsageDetailsCaseRejectedAcrossAllThreeProtocols covers Round 7:
//  1. Duplicate JSON keys (e.g. duplicate delta, duplicate message, duplicate usage)
//     are rejected before map-vs-struct decoding across Chat, Responses, and Anthropic
//     in both stream and non-stream modes.
//  2. Non-canonical Prompt_Tokens_Details, prompt_tokens_details.Cached_Tokens,
//     and completion_tokens_details.Reasoning_Tokens are rejected across all 3 protocols.
//  3. Valid lowercase prompt_tokens_details and completion_tokens_details succeed
//     across all 3 protocols in both stream and non-stream modes.
func TestR7_DuplicateJSONKeysAndUsageDetailsCaseRejectedAcrossAllThreeProtocols(t *testing.T) {
	protocols := []struct {
		name string
		path string
		body func(stream bool) string
	}{
		{"chat", "/v1/chat/completions", func(stream bool) string {
			return fmt.Sprintf(`{"model":"qwen","stream":%v,"messages":[{"role":"user","content":"hi"}]}`, stream)
		}},
		{"responses", "/v1/responses", func(stream bool) string {
			return fmt.Sprintf(`{"model":"qwen","stream":%v,"input":"hi"}`, stream)
		}},
		{"messages", "/v1/messages", func(stream bool) string {
			return fmt.Sprintf(`{"model":"qwen","stream":%v,"max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`, stream)
		}},
	}

	t.Run("stream_duplicate_keys_and_usage_details", func(t *testing.T) {
		var sseScript atomic.Value
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, sseScript.Load().(string))
		}))
		defer up.Close()

		cat := &fakeCatalog{models: []ModelInfo{{
			ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
			BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 4,
		}}}
		svc, err := NewService(Options{
			StateDirectory:     t.TempDir(),
			Catalog:            cat,
			LANRefreshInterval: -1,
			AirgapEnabled:      func() bool { return false },
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())
		_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
		st, err := svc.Start()
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		key, _ := svc.SecretAPIKey()

		cases := []struct {
			name        string
			script      string
			wantSuccess bool
		}{
			{
				name:        "duplicate_delta_first_smuggles_uppercase_Tool_Calls",
				script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"Tool_Calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"f\",\"arguments\":\"{}\"}}]},\"delta\":{\"role\":\"assistant\",\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
				wantSuccess: false,
			},
			{
				name:        "duplicate_usage_first_smuggles_Prompt_Tokens",
				script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hi\"},\"finish_reason\":\"stop\"}],\"usage\":{\"Prompt_Tokens\":42},\"usage\":{\"prompt_tokens\":0,\"completion_tokens\":1}}\n\ndata: [DONE]\n\n",
				wantSuccess: false,
			},
			{
				name:        "uppercase_Prompt_Tokens_Details",
				script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hi\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2,\"Prompt_Tokens_Details\":{\"cached_tokens\":4}}}\n\ndata: [DONE]\n\n",
				wantSuccess: false,
			},
			{
				name:        "uppercase_Cached_Tokens_inside_prompt_tokens_details",
				script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hi\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2,\"prompt_tokens_details\":{\"Cached_Tokens\":4}}}\n\ndata: [DONE]\n\n",
				wantSuccess: false,
			},
			{
				name:        "valid_canonical_prompt_and_completion_tokens_details",
				script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hi\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":12,\"completion_tokens\":8,\"prompt_tokens_details\":{\"cached_tokens\":4},\"completion_tokens_details\":{\"reasoning_tokens\":3}}}\n\ndata: [DONE]\n\n",
				wantSuccess: true,
			},
		}

		for _, tc := range cases {
			sseScript.Store(tc.script)
			for _, proto := range protocols {
				t.Run(tc.name+"/"+proto.name, func(t *testing.T) {
					req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body(true)))
					req.Header.Set("Authorization", "Bearer "+key)
					req.Header.Set("Content-Type", "application/json")
					resp, err := http.DefaultClient.Do(req)
					if err != nil {
						t.Fatalf("do: %v", err)
					}
					raw, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					out := string(raw)

					m := svc.Metrics()
					last := m.Recent[len(m.Recent)-1]
					if tc.wantSuccess {
						if last.State != "complete" || last.Status != http.StatusOK {
							t.Fatalf("%s/%s expected complete/200, got state=%s status=%d out=%s", tc.name, proto.name, last.State, last.Status, out)
						}
						return
					}
					if last.State == "complete" {
						t.Fatalf("%s/%s erroneously marked complete; out=%s", tc.name, proto.name, out)
					}
					switch proto.name {
					case "chat":
						if strings.Contains(out, "[DONE]") || !strings.Contains(out, `"error"`) {
							t.Fatalf("%s/chat expected error frame without [DONE], got %s", tc.name, out)
						}
					case "responses":
						if strings.Contains(out, "response.completed") || !strings.Contains(out, "response.failed") {
							t.Fatalf("%s/responses expected response.failed without response.completed, got %s", tc.name, out)
						}
					case "messages":
						if strings.Contains(out, "message_stop") || !strings.Contains(out, "event: error") {
							t.Fatalf("%s/messages expected event: error without message_stop, got %s", tc.name, out)
						}
					}
				})
			}
		}
	})

	t.Run("non_stream_duplicate_keys_and_usage_details", func(t *testing.T) {
		var bodyText atomic.Value
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, bodyText.Load().(string))
		}))
		defer up.Close()

		cat := &fakeCatalog{models: []ModelInfo{{
			ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
			BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 4,
		}}}
		svc, err := NewService(Options{
			StateDirectory:     t.TempDir(),
			Catalog:            cat,
			LANRefreshInterval: -1,
			AirgapEnabled:      func() bool { return false },
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())
		_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
		st, err := svc.Start()
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		key, _ := svc.SecretAPIKey()

		cases := []struct {
			name       string
			payload    string
			wantStatus int
		}{
			{
				name:       "duplicate_message_first_smuggles_Tool_Calls",
				payload:    `{"id":"c","choices":[{"index":0,"message":{"Tool_Calls":[{"id":"call_1","type":"function","function":{"name":"f","arguments":"{}"}}]},"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}]}`,
				wantStatus: http.StatusBadGateway,
			},
			{
				name:       "duplicate_usage_first_smuggles_Prompt_Tokens",
				payload:    `{"id":"c","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":{"Prompt_Tokens":42},"usage":{"prompt_tokens":0,"completion_tokens":1}}`,
				wantStatus: http.StatusBadGateway,
			},
			{
				name:       "uppercase_Prompt_Tokens_Details",
				payload:    `{"id":"c","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"Prompt_Tokens_Details":{"cached_tokens":4}}}`,
				wantStatus: http.StatusBadGateway,
			},
			{
				name:       "uppercase_Cached_Tokens",
				payload:    `{"id":"c","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"prompt_tokens_details":{"Cached_Tokens":4}}}`,
				wantStatus: http.StatusBadGateway,
			},
			{
				name:       "valid_canonical_prompt_and_completion_tokens_details",
				payload:    `{"id":"c","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"prompt_tokens_details":{"cached_tokens":12},"completion_tokens_details":{"reasoning_tokens":8}}}`,
				wantStatus: http.StatusOK,
			},
		}

		for _, tc := range cases {
			bodyText.Store(tc.payload)
			for _, proto := range protocols {
				t.Run(tc.name+"/"+proto.name, func(t *testing.T) {
					req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body(false)))
					req.Header.Set("Authorization", "Bearer "+key)
					req.Header.Set("Content-Type", "application/json")
					resp, err := http.DefaultClient.Do(req)
					if err != nil {
						t.Fatalf("do: %v", err)
					}
					raw, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					if resp.StatusCode != tc.wantStatus {
						t.Fatalf("%s/%s expected HTTP %d, got %d body=%s", tc.name, proto.name, tc.wantStatus, resp.StatusCode, string(raw))
					}
				})
			}
		}
	})
}

// TestR8_StrictJSONPreDecodeOrderDepthAndUnicodeEqualFold covers Round 8:
//  1. validateStrictUpstreamJSONObject runs BEFORE extractUpstreamErrorFromPayload
//     so duplicate error.message or error+duplicate usage returns errUpstreamMalformedJSON.
//  2. Exact 64-level nested object holding a scalar passes; 65th nested container fails.
//  3. Unicode EqualFold equivalence is exact and O(N): "i" + "İ" (U+0130) passes,
//     while "k" + "K" and "k" + "K" (Kelvin sign U+212A) are rejected as duplicates.
func TestR8_StrictJSONPreDecodeOrderDepthAndUnicodeEqualFold(t *testing.T) {
	t.Run("exact_64_depth_with_scalar_passes_and_65_container_fails", func(t *testing.T) {
		buildNested := func(levels int) []byte {
			var sb strings.Builder
			for i := 0; i < levels; i++ {
				sb.WriteString(`{"a":`)
			}
			sb.WriteString(`"leaf"`)
			for i := 0; i < levels; i++ {
				sb.WriteByte('}')
			}
			return []byte(sb.String())
		}
		if err := validateStrictUpstreamJSONObject(buildNested(maxJSONNestingDepth)); err != nil {
			t.Fatalf("expected exactly %d nested containers with scalar leaf to pass, got %v", maxJSONNestingDepth, err)
		}
		if err := validateStrictUpstreamJSONObject(buildNested(maxJSONNestingDepth + 1)); !errors.Is(err, errUpstreamMalformedJSON) {
			t.Fatalf("expected %d nested containers to fail with errUpstreamMalformedJSON, got %v", maxJSONNestingDepth+1, err)
		}
	})

	t.Run("unicode_equal_fold_exact_equivalence", func(t *testing.T) {
		// "i" and "İ" (U+0130) are NOT strings.EqualFold equivalent and must both be allowed.
		if err := validateStrictUpstreamJSONObject([]byte(`{"i":1,"\u0130":2}`)); err != nil {
			t.Fatalf("expected i and U+0130 to be distinct keys, got %v", err)
		}
		// "k" and "K", as well as "k" and Kelvin sign U+212A ("K"), ARE EqualFold equivalent.
		for _, dupPayload := range []string{
			`{"k":1,"K":2}`,
			`{"k":1,"\u212a":2}`,
			`{"s":1,"\u017f":2}`,
		} {
			if err := validateStrictUpstreamJSONObject([]byte(dupPayload)); !errors.Is(err, errUpstreamMalformedJSON) {
				t.Fatalf("payload %s expected errUpstreamMalformedJSON, got %v", dupPayload, err)
			}
		}
	})

	t.Run("sse_strict_json_runs_before_error_extraction", func(t *testing.T) {
		cases := []struct {
			name   string
			stream string
		}{
			{
				name:   "data_duplicate_error_message",
				stream: "data: {\"error\":{\"message\":\"first\",\"message\":\"second\"}}\n\ndata: [DONE]\n\n",
			},
			{
				name:   "data_error_with_duplicate_usage",
				stream: "data: {\"error\":\"boom\",\"usage\":{\"prompt_tokens\":1},\"usage\":{\"prompt_tokens\":2}}\n\ndata: [DONE]\n\n",
			},
			{
				name:   "event_error_with_duplicate_error_message",
				stream: "event: error\ndata: {\"error\":{\"message\":\"first\",\"message\":\"second\"}}\n\n",
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				err := readOpenAISSE(context.Background(), strings.NewReader(tc.stream), func([]byte) error {
					t.Fatalf("onData must not be called for malformed frame")
					return nil
				})
				if !errors.Is(err, errUpstreamMalformedJSON) {
					t.Fatalf("%s expected errUpstreamMalformedJSON before extractUpstreamErrorFromPayload, got %v", tc.name, err)
				}
			})
		}

		// Empty-data `event: error` must still report upstreamStreamError cleanly.
		emptyErr := readOpenAISSE(context.Background(), strings.NewReader("event: error\n\n"), func([]byte) error { return nil })
		var uErr *upstreamStreamError
		if !errors.As(emptyErr, &uErr) {
			t.Fatalf("expected empty-data event: error to yield upstreamStreamError, got %v", emptyErr)
		}
	})

	t.Run("non_stream_strict_json_runs_before_error_extraction", func(t *testing.T) {
		var bodyText atomic.Value
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, bodyText.Load().(string))
		}))
		defer up.Close()

		cat := &fakeCatalog{models: []ModelInfo{{
			ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
			BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 4,
		}}}
		svc, err := NewService(Options{
			StateDirectory:     t.TempDir(),
			Catalog:            cat,
			LANRefreshInterval: -1,
			AirgapEnabled:      func() bool { return false },
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())
		_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
		st, err := svc.Start()
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		key, _ := svc.SecretAPIKey()

		protocols := []struct {
			name string
			path string
			body string
		}{
			{"chat", "/v1/chat/completions", `{"model":"qwen","messages":[{"role":"user","content":"hi"}]}`},
			{"responses", "/v1/responses", `{"model":"qwen","input":"hi"}`},
			{"messages", "/v1/messages", `{"model":"qwen","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`},
		}
		payloads := []string{
			`{"error":{"message":"first","message":"second"}}`,
			`{"error":"boom","usage":{"prompt_tokens":1},"usage":{"prompt_tokens":2}}`,
		}
		for _, payload := range payloads {
			bodyText.Store(payload)
			for _, proto := range protocols {
				req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body))
				req.Header.Set("Authorization", "Bearer "+key)
				req.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("do: %v", err)
				}
				raw, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusBadGateway {
					t.Fatalf("%s expected 502, got %d body=%s", proto.name, resp.StatusCode, string(raw))
				}
				if !strings.Contains(string(raw), errUpstreamMalformedJSON.Error()) {
					t.Fatalf("%s expected malformed JSON error before error extraction, got %s", proto.name, string(raw))
				}
			}
		}
	})
}
