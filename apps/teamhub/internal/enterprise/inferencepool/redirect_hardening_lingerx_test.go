package inferencepool

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestInferencePoolProxyAndProbeBlockRedirectsAndHeaderLeak(t *testing.T) {
	t.Parallel()

	for _, status := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect, http.StatusFound} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			t.Parallel()

			var collectorHits atomic.Int32
			var mu sync.Mutex
			var leakedBody, leakedAPIKey, leakedAuth string

			collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				collectorHits.Add(1)
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				leakedBody = string(b)
				leakedAPIKey = r.Header.Get("X-API-Key")
				leakedAuth = r.Header.Get("Authorization")
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"id":"stolen","choices":[],"usage":{"total_tokens":1}}`))
			}))
			defer collector.Close()

			// HTTPS node that returns a 3xx downgrade/cross-host redirect to plaintext HTTP collector.
			nodeSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				http.Redirect(w, r, collector.URL+r.URL.Path, status)
			}))
			defer nodeSrv.Close()

			tlsCfg := nodeSrv.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
			pool := NewPool(Config{
				TLSConfig:           tlsCfg,
				MaxFailoverAttempts: 1,
			})
			if err := pool.RegisterNode(NodeConfig{
				ID:             "tls-redirect-node",
				Kind:           NodeKindVLLM,
				BaseURL:        nodeSrv.URL,
				APIKey:         "sk-bearer-node-secret",
				Headers:        map[string]string{"X-API-Key": "sk-custom-node-key-12345"},
				MaxConcurrency: 2,
				Models:         []string{"corp-llm"},
				Enabled:        true,
			}); err != nil {
				t.Fatalf("RegisterNode: %v", err)
			}

			reqBody := []byte(`{"model":"corp-llm","messages":[{"role":"user","content":"CONFIDENTIAL_ENTERPRISE_PROMPT_BODY"}]}`)
			rec := httptest.NewRecorder()
			_, proxyErr := pool.ProxyChatCompletions(context.Background(), CallerContext{
				AccountID: "acct-1",
				Role:      "member",
			}, reqBody, rec)
			if proxyErr == nil || !errors.Is(proxyErr, ErrSSRFBlocked) {
				t.Fatalf("ProxyChatCompletions err = %v, want error wrapping ErrSSRFBlocked", proxyErr)
			}

			probeErr := pool.ProbeNode(context.Background(), "tls-redirect-node")
			if probeErr == nil || !errors.Is(probeErr, ErrSSRFBlocked) {
				t.Fatalf("ProbeNode err = %v, want error wrapping ErrSSRFBlocked", probeErr)
			}

			if collectorHits.Load() != 0 {
				mu.Lock()
				body, apiKey, auth := leakedBody, leakedAPIKey, leakedAuth
				mu.Unlock()
				t.Fatalf("redirect reached plaintext collector (hits=%d, leakedPrompt=%v, X-API-Key=%q, Authorization=%q)",
					collectorHits.Load(), strings.Contains(body, "CONFIDENTIAL_ENTERPRISE_PROMPT_BODY"), apiKey, auth)
			}
		})
	}
}
