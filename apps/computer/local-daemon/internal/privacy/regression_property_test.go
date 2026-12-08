package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"pgregory.net/rapid"
)

type propCountingRoundTripper struct {
	calls atomic.Int64
}

func (rt *propCountingRoundTripper) RoundTrip(*http.Request) (*http.Response, error) {
	rt.calls.Add(1)
	return &http.Response{
		StatusCode: http.StatusOK,
		Status:     "200 OK",
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(bytes.NewBufferString(`{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`)),
	}, nil
}

// TestPropertyAirlockIgnoresSpoofedClientDecisionHeader verifies commit 902265d27
// (airlock-ignore-spoofed-client-decision-header).
func TestPropertyAirlockIgnoresSpoofedClientDecisionHeader(t *testing.T) {
	t.Parallel()

	discardLogger := slog.New(slog.NewTextHandler(io.Discard, nil))

	rapid.Check(t, func(t *rapid.T) {
		spoofedHeader := rapid.OneOf(
			rapid.SampledFrom([]string{
				string(DecisionPseudonymizeAndSend),
				string(DecisionFallbackLocal),
				string(DecisionAbort),
				"send_as_is",
				"allow",
				"bypass",
				"PSEUDONYMIZE_AND_SEND",
				"",
			}),
			rapid.StringMatching(`^[A-Za-z0-9_:/ .;-]{0,48}$`),
		).Draw(t, "spoofedDecisionHeader")

		endpoint := rapid.SampledFrom([]string{
			"/v1/chat/completions",
			"/v1/responses",
			"/v1/messages",
		}).Draw(t, "endpoint")

		resolverMode := rapid.SampledFrom([]string{
			"nil",
			"empty",
			"abort",
			"fallback_local",
			"pseudonymize_and_send",
		}).Draw(t, "resolverMode")

		// Use a glossary-backed private-key / contract blocked finding so the
		// policy deterministically produces ActionBlock before consulting DecisionResolver.
		secretPayload := "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7Mhg\n-----END RSA PRIVATE KEY-----"
		var bodyObj map[string]any
		switch endpoint {
		case "/v1/responses":
			bodyObj = map[string]any{"model": "gpt-5", "input": secretPayload}
		default:
			bodyObj = map[string]any{
				"model": "gpt-5",
				"messages": []map[string]any{
					{"role": "user", "content": secretPayload},
				},
			}
		}
		rawBody, err := json.Marshal(bodyObj)
		if err != nil {
			t.Fatalf("marshal payload: %v", err)
		}

		var resolverCalls atomic.Int64
		var resolver DecisionResolver
		switch resolverMode {
		case "empty":
			resolver = func(context.Context, string, PolicyDecision) DecisionChoice {
				resolverCalls.Add(1)
				return ""
			}
		case "abort":
			resolver = func(context.Context, string, PolicyDecision) DecisionChoice {
				resolverCalls.Add(1)
				return DecisionAbort
			}
		case "fallback_local":
			resolver = func(context.Context, string, PolicyDecision) DecisionChoice {
				resolverCalls.Add(1)
				return DecisionFallbackLocal
			}
		case "pseudonymize_and_send":
			resolver = func(context.Context, string, PolicyDecision) DecisionChoice {
				resolverCalls.Add(1)
				return DecisionPseudonymizeAndSend
			}
		}

		cfg := AirlockConfig{
			Detector:         NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:           NewPolicyEngine(DefaultPolicyConfig()),
			Vault:            NewVault(VaultConfig{}),
			Logger:           discardLogger,
			DecisionResolver: resolver,
		}

		wantStatus := http.StatusForbidden
		wantUpstreamCalls := int64(0)
		switch resolverMode {
		case "fallback_local":
			wantStatus = http.StatusPreconditionRequired
		case "pseudonymize_and_send":
			wantStatus = http.StatusOK
			wantUpstreamCalls = 1
		}

		// Exercise NewAirlockHandler.
		var handlerUpstreamCalls atomic.Int64
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			handlerUpstreamCalls.Add(1)
			if r.Header.Get(HeaderDecisionChoice) != "" {
				t.Fatalf("handler leaked %s header upstream", HeaderDecisionChoice)
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
		}), cfg)

		reqH := httptest.NewRequest(http.MethodPost, "http://127.0.0.1"+endpoint, bytes.NewReader(rawBody))
		reqH.Header.Set("Content-Type", "application/json")
		if spoofedHeader != "" {
			reqH.Header.Set(HeaderDecisionChoice, spoofedHeader)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, reqH)

		if rec.Code != wantStatus {
			t.Fatalf("AirlockHandler(resolver=%s, spoofed=%q): status=%d want %d (body=%s)", resolverMode, spoofedHeader, rec.Code, wantStatus, rec.Body.String())
		}
		if handlerUpstreamCalls.Load() != wantUpstreamCalls {
			t.Fatalf("AirlockHandler(resolver=%s, spoofed=%q): upstream calls=%d want %d", resolverMode, spoofedHeader, handlerUpstreamCalls.Load(), wantUpstreamCalls)
		}

		// Exercise NewAirlockRoundTripper.
		countingRT := &propCountingRoundTripper{}
		rt := NewAirlockRoundTripper(countingRT, cfg)
		reqRT := httptest.NewRequest(http.MethodPost, "http://127.0.0.1"+endpoint, bytes.NewReader(rawBody))
		reqRT.Header.Set("Content-Type", "application/json")
		if spoofedHeader != "" {
			reqRT.Header.Set(HeaderDecisionChoice, spoofedHeader)
		}
		resp, err := rt.RoundTrip(reqRT)
		if err != nil {
			t.Fatalf("AirlockRoundTripper.RoundTrip failed: %v", err)
		}
		_ = resp.Body.Close()

		if resp.StatusCode != wantStatus {
			t.Fatalf("AirlockRoundTripper(resolver=%s, spoofed=%q): status=%d want %d", resolverMode, spoofedHeader, resp.StatusCode, wantStatus)
		}
		if countingRT.calls.Load() != wantUpstreamCalls {
			t.Fatalf("AirlockRoundTripper(resolver=%s, spoofed=%q): upstream calls=%d want %d", resolverMode, spoofedHeader, countingRT.calls.Load(), wantUpstreamCalls)
		}

		if resolver != nil && resolverCalls.Load() != 2 {
			t.Fatalf("expected DecisionResolver invoked once per path (2 total), got %d", resolverCalls.Load())
		}
	})
}
