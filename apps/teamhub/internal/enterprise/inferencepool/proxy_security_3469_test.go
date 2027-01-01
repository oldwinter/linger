package inferencepool

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestPrepareChatRequestRejectsParserDifferentialVectors3469(t *testing.T) {
	t.Parallel()

	rejectCases := []struct {
		name string
		body string
	}{
		{
			name: "lowercase_then_uppercase_model",
			body: `{"model":"restricted-flagship","MODEL":"allowed-small","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "uppercase_then_lowercase_model",
			body: `{"MODEL":"allowed-small","model":"restricted-flagship","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "titlecase_model_collision",
			body: `{"model":"restricted-flagship","Model":"allowed-small","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "mixed_case_model_collision",
			body: `{"model":"restricted-flagship","mOdEl":"allowed-small","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "exact_duplicate_model_restricted_first",
			body: `{"model":"restricted-flagship","model":"allowed-small","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "exact_duplicate_model_allowed_first",
			body: `{"model":"allowed-small","model":"restricted-flagship","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "unicode_escaped_lowercase_and_uppercase_model",
			body: `{"\u006dodel":"restricted-flagship","MODEL":"allowed-small","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "unicode_escaped_lowercase_duplicate_with_literal",
			body: `{"\u006dodel":"restricted-flagship","model":"allowed-small","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "unicode_escaped_uppercase_standalone_model",
			body: `{"\u004dODEL":"allowed-small","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "standalone_uppercase_model",
			body: `{"MODEL":"allowed-small","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "standalone_titlecase_model",
			body: `{"Model":"allowed-small","messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "trailing_json_object_smuggling",
			body: `{"model":"allowed-small","messages":[{"role":"user","content":"hi"}]}{"model":"restricted-flagship"}`,
		},
		{
			name: "trailing_json_literal",
			body: `{"model":"allowed-small"} null`,
		},
		{
			name: "trailing_garbage",
			body: `{"model":"allowed-small"} trailing`,
		},
		{
			name: "duplicate_non_model_top_level_key",
			body: `{"model":"allowed-small","messages":[{"role":"user","content":"a"}],"messages":[{"role":"user","content":"b"}]}`,
		},
		{
			name: "non_canonical_stream_key",
			body: `{"model":"allowed-small","STREAM":true,"messages":[]}`,
		},
		{
			name: "non_canonical_stream_options_key",
			body: `{"model":"allowed-small","stream":true,"Stream_Options":{"include_usage":true}}`,
		},
		{
			name: "non_boolean_stream_value",
			body: `{"model":"allowed-small","stream":"true","messages":[]}`,
		},
		{
			name: "duplicate_stream_options_include_usage",
			body: `{"model":"allowed-small","stream":true,"stream_options":{"include_usage":false,"include_usage":true}}`,
		},
		{
			name: "non_canonical_stream_options_include_usage",
			body: `{"model":"allowed-small","stream":true,"stream_options":{"INCLUDE_USAGE":true}}`,
		},
		{
			name: "null_model",
			body: `{"model":null,"messages":[]}`,
		},
		{
			name: "numeric_model",
			body: `{"model":123,"messages":[]}`,
		},
		{
			name: "array_model",
			body: `{"model":["allowed-small"],"messages":[]}`,
		},
		{
			name: "object_model",
			body: `{"model":{"id":"allowed-small"},"messages":[]}`,
		},
		{
			name: "empty_model",
			body: `{"model":"","messages":[]}`,
		},
		{
			name: "whitespace_only_model",
			body: `{"model":"   \t\n  ","messages":[]}`,
		},
		{
			name: "empty_body",
			body: ``,
		},
		{
			name: "top_level_array",
			body: `[{"model":"allowed-small"}]`,
		},
		{
			name: "top_level_null",
			body: `null`,
		},
		{
			name: "truncated_object",
			body: `{"model":"allowed-small"`,
		},
		{
			name: "trailing_comma",
			body: `{"model":"allowed-small",}`,
		},
	}

	var upstreamHits atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"cmpl-1","choices":[]}`)
	}))
	t.Cleanup(upstream.Close)

	pool := NewPool(Config{})
	if err := pool.RegisterNode(NodeConfig{
		ID:             "node-1",
		Kind:           NodeKindVLLM,
		BaseURL:        upstream.URL,
		MaxConcurrency: 4,
		Models:         []string{"allowed-small", "restricted-flagship"},
		Enabled:        true,
	}); err != nil {
		t.Fatalf("RegisterNode: %v", err)
	}

	for _, tc := range rejectCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := PrepareChatRequest([]byte(tc.body)); !errors.Is(err, ErrInvalidRequest) {
				t.Fatalf("PrepareChatRequest(%s): err=%v, want ErrInvalidRequest", tc.body, err)
			}

			rec := httptest.NewRecorder()
			_, err := pool.ProxyChatCompletions(context.Background(), CallerContext{AccountID: "acct-1"}, []byte(tc.body), rec)
			var poolErr *PoolError
			if !errors.As(err, &poolErr) || poolErr.Code != ErrCodeInvalidRequest || poolErr.HTTPStatus != http.StatusBadRequest {
				t.Fatalf("ProxyChatCompletions(%s): err=%v, want 400 INVALID_REQUEST", tc.body, err)
			}

			httpReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(tc.body))
			httpReq.Header.Set("X-Linger-Account-ID", "acct-1")
			httpRec := httptest.NewRecorder()
			pool.Handler().ServeHTTP(httpRec, httpReq)
			if httpRec.Code != http.StatusBadRequest || !strings.Contains(httpRec.Body.String(), ErrCodeInvalidRequest) {
				t.Fatalf("HTTP HandleChatCompletions(%s): status=%d body=%s, want 400 INVALID_REQUEST", tc.body, httpRec.Code, httpRec.Body.String())
			}
		})
	}

	if got := upstreamHits.Load(); got != 0 {
		t.Fatalf("expected 0 upstream hits for rejected bypass vectors, got %d", got)
	}
}

func TestPrepareChatRequestCanonicalizationAndBenignControls3469(t *testing.T) {
	t.Parallel()

	t.Run("zero_copy_when_model_is_second_key", func(t *testing.T) {
		raw := []byte(`{"messages":[{"role":"user","content":"hi"}],"model":"allowed-small"}`)
		prepared, err := PrepareChatRequest(raw)
		if err != nil {
			t.Fatalf("PrepareChatRequest: %v", err)
		}
		if prepared.Model != "allowed-small" || prepared.Stream {
			t.Fatalf("unexpected prepared: %+v", prepared)
		}
		if !bytes.Equal(prepared.ForwardBody, raw) {
			t.Fatalf("expected zero-copy raw body, got %s", prepared.ForwardBody)
		}
	})

	t.Run("canonicalizes_escaped_lowercase_model_key_and_padded_value", func(t *testing.T) {
		for _, body := range []string{
			`{"\u006dodel":"allowed-small","messages":[]}`,
			`{"model":"  allowed-small  ","messages":[]}`,
			`{"model":"\u0061llowed-small","messages":[]}`,
		} {
			prepared, err := PrepareChatRequest([]byte(body))
			if err != nil {
				t.Fatalf("PrepareChatRequest(%s): %v", body, err)
			}
			if prepared.Model != "allowed-small" {
				t.Fatalf("PrepareChatRequest(%s): model=%q, want allowed-small", body, prepared.Model)
			}
			if !bytes.Contains(prepared.ForwardBody, []byte(`"model":"allowed-small"`)) {
				t.Fatalf("PrepareChatRequest(%s): expected canonical literal model key/value, got %s", body, prepared.ForwardBody)
			}
			// Idempotence: second pass returns identical bytes.
			second, err := PrepareChatRequest(prepared.ForwardBody)
			if err != nil || second.Model != "allowed-small" || !bytes.Equal(second.ForwardBody, prepared.ForwardBody) {
				t.Fatalf("PrepareChatRequest second pass failed: %+v err=%v", second, err)
			}
		}
	})

	t.Run("benign_streaming_and_non_streaming_forward_exact_model", func(t *testing.T) {
		var sawModels []string
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			var payload map[string]any
			if err := json.Unmarshal(raw, &payload); err != nil {
				http.Error(w, "bad json", http.StatusBadRequest)
				return
			}
			if m, ok := payload["model"].(string); ok {
				sawModels = append(sawModels, m)
			}
			if stream, _ := payload["stream"].(bool); stream {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}\n\n")
				_, _ = io.WriteString(w, "data: [DONE]\n\n")
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"cmpl-ok","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}`)
		}))
		t.Cleanup(upstream.Close)

		pool := NewPool(Config{})
		if err := pool.RegisterNode(NodeConfig{
			ID:             "node-ctrl",
			Kind:           NodeKindVLLM,
			BaseURL:        upstream.URL,
			MaxConcurrency: 4,
			Models:         []string{"allowed-small"},
			Enabled:        true,
		}); err != nil {
			t.Fatalf("RegisterNode: %v", err)
		}

		for _, raw := range []string{
			`{"model":"allowed-small","messages":[{"role":"user","content":"hello"}]}`,
			`{"model":"allowed-small","stream":true,"messages":[{"role":"user","content":"stream"}]}`,
			`{"model":"allowed-small","stream":null,"messages":[{"role":"user","content":"null-stream"}]}`,
		} {
			rec := httptest.NewRecorder()
			if _, err := pool.ProxyChatCompletions(context.Background(), CallerContext{AccountID: "acct-ctrl"}, []byte(raw), rec); err != nil {
				t.Fatalf("ProxyChatCompletions(%s): %v", raw, err)
			}
			if rec.Code != http.StatusOK {
				t.Fatalf("ProxyChatCompletions(%s): status=%d body=%s", raw, rec.Code, rec.Body.String())
			}
		}
		if len(sawModels) != 3 {
			t.Fatalf("expected 3 upstream hits, got %d (%v)", len(sawModels), sawModels)
		}
		for i, m := range sawModels {
			if m != "allowed-small" {
				t.Fatalf("upstream hit %d model=%q, want allowed-small", i, m)
			}
		}
	})
}
