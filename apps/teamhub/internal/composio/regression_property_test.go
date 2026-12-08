package composio

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"pgregory.net/rapid"
)

// Regression commits: f5e41fbde
func TestPropertyComposioBaseURLSchemeAndNoRedirect(t *testing.T) {
	t.Parallel()

	t.Run("base_url_scheme_and_component_validation", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			// Invalid base URLs must always be rejected by New.
			var bad string
			switch rapid.IntRange(0, 6).Draw(t, "badKind") {
			case 0:
				scheme := rapid.SampledFrom([]string{"ftp", "file", "javascript", "data", "ws", "wss", "gopher", "ssh"}).Draw(t, "badScheme")
				bad = scheme + "://backend.composio.dev"
			case 1:
				bad = rapid.SampledFrom([]string{"http://", "https://", "https:///api", "http:///v3"}).Draw(t, "emptyHost")
			case 2:
				user := rapid.StringMatching(`[a-z]{2,8}`).Draw(t, "user")
				bad = "https://" + user + ":secret@backend.composio.dev"
			case 3:
				q := rapid.StringMatching(`[a-z]{1,8}=[a-z0-9]{1,8}`).Draw(t, "query")
				bad = "https://backend.composio.dev/api?" + q
			case 4:
				frag := rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "frag")
				bad = "https://backend.composio.dev/api#" + frag
			case 5:
				bad = "backend.composio.dev/api"
			default:
				bad = "https://bad host/api"
			}
			if _, err := New(Config{EnvironmentKey: "test", BaseURL: bad}); err == nil {
				t.Fatalf("composio.New accepted invalid BaseURL %q", bad)
			}

			// Valid absolute http/https URLs without credentials, query, or fragment must be accepted.
			scheme := rapid.SampledFrom([]string{"http", "https", "HTTP", "HTTPS", "HtTpS"}).Draw(t, "goodScheme")
			host := rapid.StringMatching(`[a-z][a-z0-9-]{1,12}\.[a-z]{2,6}`).Draw(t, "goodHost")
			port := rapid.SampledFrom([]string{"", ":8080", ":443"}).Draw(t, "port")
			pathPart := rapid.SampledFrom([]string{"", "/proxy", "/v3/base/"}).Draw(t, "pathPart")
			good := scheme + "://" + host + port + pathPart
			client, err := New(Config{EnvironmentKey: "test", BaseURL: good})
			if err != nil {
				t.Fatalf("composio.New rejected valid BaseURL %q: %v", good, err)
			}
			parsed, parseErr := url.Parse(client.baseURL)
			if parseErr != nil || (strings.ToLower(parsed.Scheme) != "http" && strings.ToLower(parsed.Scheme) != "https") ||
				parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
				t.Fatalf("unexpected normalized client.baseURL %q", client.baseURL)
			}
		})

		// Empty BaseURL defaults to defaultBaseURL.
		c, err := New(Config{EnvironmentKey: "test"})
		if err != nil || c.baseURL != defaultBaseURL {
			t.Fatalf("empty BaseURL got (%q, %v), want (%q, nil)", c.baseURL, err, defaultBaseURL)
		}
	})

	t.Run("refuses_http_redirects_without_forwarding_api_key", func(t *testing.T) {
		var redirectStatus atomic.Int32
		var leakedHits atomic.Int32
		var leakedKey atomic.Bool

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/leaked" {
				leakedHits.Add(1)
				if r.Header.Get("x-api-key") != "" {
					leakedKey.Store(true)
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"slug":"LEAKED"}`))
				return
			}
			http.Redirect(w, r, "/leaked", int(redirectStatus.Load()))
		}))
		defer srv.Close()

		redirectCodes := []int{
			http.StatusMovedPermanently,
			http.StatusFound,
			http.StatusSeeOther,
			http.StatusTemporaryRedirect,
			http.StatusPermanentRedirect,
		}

		rapid.Check(t, func(t *rapid.T) {
			code := rapid.SampledFrom(redirectCodes).Draw(t, "redirectCode")
			redirectStatus.Store(int32(code))
			apiKey := "ak_" + rapid.StringMatching(`[A-Za-z0-9]{12,24}`).Draw(t, "apiKey")

			client, err := New(Config{
				EnvironmentKey: "test",
				BaseURL:        srv.URL,
				APIKey:         apiKey,
				HTTPClient:     srv.Client(),
			})
			if err != nil {
				t.Fatalf("composio.New: %v", err)
			}

			// Test requestJSON path (GetTool) and requestJSONOnce path (CreateConnectionLink).
			if rapid.Bool().Draw(t, "useOncePath") {
				_, callErr := client.CreateConnectionLink(context.Background(), "ac_123", "acct_1")
				status, ok := ErrorStatus(callErr)
				if callErr == nil || !ok || status != code {
					t.Fatalf("CreateConnectionLink on HTTP %d: err=%v status=(%d,%v), want status %d", code, callErr, status, ok, code)
				}
			} else {
				_, callErr := client.GetTool(context.Background(), "GMAIL_FETCH_EMAILS", "20260401_01")
				status, ok := ErrorStatus(callErr)
				if callErr == nil || !ok || status != code {
					t.Fatalf("GetTool on HTTP %d: err=%v status=(%d,%v), want status %d", code, callErr, status, ok, code)
				}
			}

			if leakedHits.Load() != 0 || leakedKey.Load() {
				t.Fatalf("Composio client followed HTTP %d redirect (hits=%d, leakedKey=%v)", code, leakedHits.Load(), leakedKey.Load())
			}
		})
	})
}
