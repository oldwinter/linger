package localmodels

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestExternalGatewayProxyStrictOWSASCIICorsAndExactPortHost(t *testing.T) {
	t.Parallel()

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if got := r.Header.Get("Sec-Fetch-Mode"); got != "" {
			t.Errorf("Sec-Fetch-Mode leaked upstream: %q", got)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-strict","choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
	}))
	defer upstream.Close()

	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: serverPort(t, upstream),
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer proxy.Close()

	lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "dsh-strict",
		ConversationSessionID: "conv-strict-r2",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	_, boundPort, err := net.SplitHostPort(proxy.Addr())
	if err != nil {
		t.Fatalf("SplitHostPort(%q): %v", proxy.Addr(), err)
	}

	client := &http.Client{}

	// 1. Valid RFC 9110 OWS (SP / HTAB only) + pure ASCII case-insensitive "cors"
	// passes when all other browser headers are absent.
	for _, tc := range []struct {
		name  string
		value string
	}{
		{"lowercase", "cors"},
		{"uppercase", "CORS"},
		{"mixed-case-with-ows", " \tCoRs\t "},
		{"sp-and-htab-ows", " \tcors\t "},
	} {
		req, err := http.NewRequest(http.MethodPost, lease.TokenlessOpenAIBaseURL()+"/chat/completions", strings.NewReader(`{}`))
		if err != nil {
			t.Fatalf("%s new req: %v", tc.name, err)
		}
		req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken())
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Sec-Fetch-Mode", tc.value)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s do: %v", tc.name, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s status=%d body=%s, want 200", tc.name, resp.StatusCode, body)
		}
	}

	// 2. Valid explicit loopback Host headers carrying the exact bound port pass.
	for _, hostHeader := range []string{
		"127.0.0.1:" + boundPort,
		"localhost:" + boundPort,
		"LOCALHOST:" + boundPort,
		"localhost.:" + boundPort,
		"[::1]:" + boundPort,
	} {
		req, err := http.NewRequest(http.MethodPost, lease.TokenlessOpenAIBaseURL()+"/chat/completions", strings.NewReader(`{}`))
		if err != nil {
			t.Fatalf("host %q new req: %v", hostHeader, err)
		}
		req.Host = hostHeader
		req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken())
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Sec-Fetch-Mode", "cors")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("host %q do: %v", hostHeader, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("host %q status=%d body=%s, want 200", hostHeader, resp.StatusCode, body)
		}
	}

	hitsBeforeRejects := upstreamHits.Load()

	// 3. Non-OWS whitespace (\v, \f, \r, \n, \u00a0, \u200b) and non-ASCII Unicode
	// fold/homoglyph characters (U+017F long-s, Cyrillic o) in Sec-Fetch-Mode must
	// be rejected 403 EXTGW_ENDPOINT_FORBIDDEN directly by the proxy handler.
	invalidModes := []struct {
		name  string
		value string
		wire  bool // true when Go http.Client permits transmitting this header value
	}{
		{"nbsp-prefix", "\u00a0cors", true},
		{"nbsp-suffix", "cors\u00a0", true},
		{"zwsp-prefix", "\u200bcors", true},
		{"vtab-prefix", "\vcors", false},
		{"vtab-suffix", "cors\v", false},
		{"ff-prefix", "\fcors", false},
		{"ff-suffix", "cors\f", false},
		{"cr-suffix", "cors\r", false},
		{"lf-suffix", "cors\n", false},
		{"unicode-long-s-fold", "cor\u017f", true},
		{"cyrillic-o-homoglyph", "c\u043ers", true},
		{"fullwidth-cors", "\uff43\uff4f\uff52\uff53", true},
	}

	for _, tc := range invalidModes {
		for _, target := range []struct {
			label  string
			method string
			path   string
			auth   bool
		}{
			{"chat", http.MethodPost, "/v1/chat/completions", true},
			{"health", http.MethodGet, "/health", false},
		} {
			// Direct handler check (exercises raw control whitespace rejected by Go http.Client).
			req := httptest.NewRequest(target.method, "http://"+proxy.Addr()+target.path, strings.NewReader(`{}`))
			req.Host = proxy.Addr()
			if target.auth {
				req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken())
			}
			req.Header["Sec-Fetch-Mode"] = []string{tc.value}
			rec := httptest.NewRecorder()
			proxy.server.Handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), ExternalGatewayErrEndpointForbidden) {
				t.Fatalf("handler %s/%s status=%d body=%s, want 403 EXTGW_ENDPOINT_FORBIDDEN", tc.name, target.label, rec.Code, rec.Body.String())
			}

			if tc.wire {
				var bodyReader io.Reader
				if target.method == http.MethodPost {
					bodyReader = strings.NewReader(`{}`)
				}
				wireReq, err := http.NewRequest(target.method, proxy.GatewayURL()+target.path, bodyReader)
				if err != nil {
					t.Fatalf("wire %s/%s new req: %v", tc.name, target.label, err)
				}
				if target.auth {
					wireReq.Header.Set("Authorization", "Bearer "+lease.CapabilityToken())
				}
				wireReq.Header.Set("Sec-Fetch-Mode", tc.value)
				resp, err := client.Do(wireReq)
				if err != nil {
					t.Fatalf("wire %s/%s do: %v", tc.name, target.label, err)
				}
				respBody, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(respBody), ExternalGatewayErrEndpointForbidden) {
					t.Fatalf("wire %s/%s status=%d body=%s, want 403 EXTGW_ENDPOINT_FORBIDDEN", tc.name, target.label, resp.StatusCode, respBody)
				}
			}
		}
	}

	// 4. Portless Host headers, empty-port Host headers, wrong ports, bracketed
	// non-IPv6 hosts, and Unicode-folded localhost must be rejected 403 on both
	// /v1/chat/completions and /health.
	invalidHosts := []struct {
		name string
		host string
		wire bool
	}{
		{"portless-ipv4", "127.0.0.1", true},
		{"portless-localhost", "localhost", true},
		{"portless-ipv6", "[::1]", true},
		{"empty-port-ipv4", "127.0.0.1:", true},
		{"empty-port-localhost", "localhost:", true},
		{"empty-port-ipv6", "[::1]:", true},
		{"wrong-port-ipv4", "127.0.0.1:1", true},
		{"wrong-port-localhost", "localhost:1", true},
		{"bracketed-ipv4", "[127.0.0.1]:" + boundPort, false},
		{"leading-space-ipv4", " 127.0.0.1:" + boundPort, false},
		{"unicode-long-s-localhost", "localho\u017ft:" + boundPort, false},
		{"rebind-domain-exact-port", "rebind.evil.example:" + boundPort, true},
	}

	for _, tc := range invalidHosts {
		for _, target := range []struct {
			label  string
			method string
			path   string
			auth   bool
		}{
			{"chat", http.MethodPost, "/v1/chat/completions", true},
			{"health", http.MethodGet, "/health", false},
		} {
			req := httptest.NewRequest(target.method, "http://"+proxy.Addr()+target.path, strings.NewReader(`{}`))
			req.Host = tc.host
			if target.auth {
				req.Header.Set("Authorization", "Bearer "+lease.CapabilityToken())
			}
			req.Header.Set("Sec-Fetch-Mode", "cors")
			rec := httptest.NewRecorder()
			proxy.server.Handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), ExternalGatewayErrEndpointForbidden) {
				t.Fatalf("handler host %s/%s (%q) status=%d body=%s, want 403 EXTGW_ENDPOINT_FORBIDDEN", tc.name, target.label, tc.host, rec.Code, rec.Body.String())
			}

			if tc.wire {
				var bodyReader io.Reader
				if target.method == http.MethodPost {
					bodyReader = strings.NewReader(`{}`)
				}
				wireReq, err := http.NewRequest(target.method, proxy.GatewayURL()+target.path, bodyReader)
				if err != nil {
					t.Fatalf("wire host %s/%s new req: %v", tc.name, target.label, err)
				}
				wireReq.Host = tc.host
				if target.auth {
					wireReq.Header.Set("Authorization", "Bearer "+lease.CapabilityToken())
				}
				wireReq.Header.Set("Sec-Fetch-Mode", "cors")
				resp, err := client.Do(wireReq)
				if err != nil {
					t.Fatalf("wire host %s/%s do: %v", tc.name, target.label, err)
				}
				respBody, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(respBody), ExternalGatewayErrEndpointForbidden) {
					t.Fatalf("wire host %s/%s (%q) status=%d body=%s, want 403 EXTGW_ENDPOINT_FORBIDDEN", tc.name, target.label, tc.host, resp.StatusCode, respBody)
				}
			}
		}
	}

	if got := upstreamHits.Load(); got != hitsBeforeRejects {
		t.Fatalf("rejected Host / Sec-Fetch-Mode variants reached upstream (%d new hits)", got-hitsBeforeRejects)
	}
}
