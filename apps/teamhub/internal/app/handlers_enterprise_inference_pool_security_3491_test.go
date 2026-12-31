package app

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
)

func postGatewayStreamAndDisconnectOnFinish(t *testing.T, serverURL, rawToken, reqBody, disconnectSubstr string) (int, http.Header, string) {
	t.Helper()
	transport := &http.Transport{DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport}

	reqCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, serverURL+"/v1/enterprise/inference/v1/chat/completions", strings.NewReader(reqBody))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+rawToken)
	req.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("client.Do: %v", err)
	}
	hdr := resp.Header.Clone()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp.StatusCode, hdr, string(raw)
	}

	var collected strings.Builder
	reader := bufio.NewReader(resp.Body)
	for {
		line, readErr := reader.ReadString('\n')
		if line != "" {
			collected.WriteString(line)
			if disconnectSubstr != "" && strings.Contains(line, disconnectSubstr) {
				cancel()
				_ = resp.Body.Close()
				transport.CloseIdleConnections()
				return resp.StatusCode, hdr, collected.String()
			}
		}
		if readErr != nil {
			_ = resp.Body.Close()
			return resp.StatusCode, hdr, collected.String()
		}
	}
}

func TestEnterpriseInferenceHTTPStreamingEarlyDisconnectQuotaEnforcement3491(t *testing.T) {
	t.Parallel()

	t.Run("finish_reason_disconnect_captures_trailing_usage_and_blocks_over_100k_limit", func(t *testing.T) {
		t.Parallel()

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"object":"list","data":[{"id":"allowed-small","object":"model"}]}`)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)

			_, _ = io.WriteString(w, "data: {\"id\":\"cmpl-3491\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"answer payload\"}}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"id\":\"cmpl-3491\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-time.After(20 * time.Millisecond):
			case <-r.Context().Done():
				return
			}
			_, _ = io.WriteString(w, "data: {\"id\":\"cmpl-3491\",\"choices\":[],\"usage\":{\"prompt_tokens\":10000,\"completion_tokens\":30000,\"total_tokens\":40000}}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
		}))
		t.Cleanup(upstream.Close)

		// newInferencePoolHTTPTestSetup configures DailyTokenLimit=100_000 and DailyRequestLimit=100.
		repo := &httpQuotaFaultRepo{MemoryRepository: ent.NewMemoryRepository()}
		handler, rawToken := newInferencePoolHTTPTestSetup(t, upstream.URL, repo, []string{"allowed-small"}, 100)

		handlerDone := make(chan struct{}, 16)
		gwSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() { handlerDone <- struct{}{} }()
			handler.ServeHTTP(w, r)
		}))
		t.Cleanup(gwSrv.Close)

		reqBody := `{"model":"allowed-small","stream":true,"messages":[{"role":"user","content":"bypass attempt"}]}`

		// Requests 1-3 accumulate 3 * 40,000 = 120,000 tokens (>= 100,000 DailyTokenLimit).
		// Request 4 MUST be rejected with 429 QUOTA_EXCEEDED rather than passing 4/4.
		var passed, rejected int
		for i := 0; i < 4; i++ {
			status, hdr, body := postGatewayStreamAndDisconnectOnFinish(t, gwSrv.URL, rawToken, reqBody, `"finish_reason":"stop"`)
			select {
			case <-handlerDone:
			case <-time.After(5 * time.Second):
				t.Fatalf("call %d timed out waiting for gateway handler", i+1)
			}
			switch status {
			case http.StatusOK:
				passed++
			case http.StatusTooManyRequests:
				if !strings.Contains(body, inferencepool.ErrCodeQuotaExceeded) {
					t.Fatalf("call %d 429 missing QUOTA_EXCEEDED: %s", i+1, body)
				}
				if hdr.Get("Retry-After") == "" {
					t.Fatalf("call %d 429 missing Retry-After header", i+1)
				}
				rejected++
			default:
				t.Fatalf("call %d unexpected status=%d body=%s", i+1, status, body)
			}
		}
		if passed != 3 || rejected != 1 {
			t.Fatalf("expected 3 passed + 1 rejected (429), got passed=%d rejected=%d", passed, rejected)
		}
	})

	t.Run("finish_reason_disconnect_without_upstream_usage_bills_fallback_and_blocks_over_100k_limit", func(t *testing.T) {
		t.Parallel()

		// ~160 KiB of streamed assistant content yields ~40,960 fallback completion tokens per request.
		largeChunk := strings.Repeat("A", 16*1024)
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"object":"list","data":[{"id":"allowed-small","object":"model"}]}`)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)

			for i := 0; i < 10; i++ {
				_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":%q}}]}\n\n", largeChunk)
				if flusher != nil {
					flusher.Flush()
				}
			}
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			// Omit usage completely and terminate with [DONE].
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
		}))
		t.Cleanup(upstream.Close)

		repo := &httpQuotaFaultRepo{MemoryRepository: ent.NewMemoryRepository()}
		handler, rawToken := newInferencePoolHTTPTestSetup(t, upstream.URL, repo, []string{"allowed-small"}, 100)

		handlerDone := make(chan struct{}, 16)
		gwSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() { handlerDone <- struct{}{} }()
			handler.ServeHTTP(w, r)
		}))
		t.Cleanup(gwSrv.Close)

		reqBody := `{"model":"allowed-small","stream":true,"messages":[{"role":"user","content":"large stream no usage"}]}`

		var passed, rejected int
		for i := 0; i < 4; i++ {
			status, hdr, body := postGatewayStreamAndDisconnectOnFinish(t, gwSrv.URL, rawToken, reqBody, `"finish_reason":"stop"`)
			select {
			case <-handlerDone:
			case <-time.After(5 * time.Second):
				t.Fatalf("fallback call %d timed out waiting for gateway handler", i+1)
			}
			switch status {
			case http.StatusOK:
				passed++
			case http.StatusTooManyRequests:
				if !strings.Contains(body, inferencepool.ErrCodeQuotaExceeded) {
					t.Fatalf("fallback call %d 429 missing QUOTA_EXCEEDED: %s", i+1, body)
				}
				if hdr.Get("Retry-After") == "" {
					t.Fatalf("fallback call %d 429 missing Retry-After header", i+1)
				}
				rejected++
			default:
				t.Fatalf("fallback call %d unexpected status=%d body=%s", i+1, status, body)
			}
		}
		if passed != 3 || rejected != 1 {
			t.Fatalf("fallback expected 3 passed + 1 rejected (429), got passed=%d rejected=%d", passed, rejected)
		}
	})
}
