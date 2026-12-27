package dshplugins

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestMarketIndexSSRFAndCatalogSourceGuards(t *testing.T) {
	t.Run("rejects_private_loopback_and_imds_urls_when_allowLoopbackHTTP_false", func(t *testing.T) {
		blocked := []string{
			"https://127.0.0.1:8443/index.json",
			"https://[::1]:8443/index.json",
			"https://169.254.169.254/latest/meta-data/",
			"https://10.0.0.1/index.json",
			"https://metadata.google.internal/computeMetadata/v1/",
			"https://localhost:9443/index.json",
		}
		for _, raw := range blocked {
			if _, err := validateMarketIndexURL(raw, false); err == nil {
				t.Errorf("validateMarketIndexURL(%q, false) succeeded, want SSRF rejection", raw)
			}
		}
	})

	t.Run("blocks_direct_loopback_tcp_dial_when_allowLoopbackHTTP_false", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()

		var conns atomic.Int32
		go func() {
			for {
				c, acceptErr := ln.Accept()
				if acceptErr != nil {
					return
				}
				conns.Add(1)
				_ = c.Close()
			}
		}()

		_, fetchErr := FetchAndValidateMarketIndex(
			context.Background(),
			"https://"+ln.Addr().String()+"/index.json",
			MarketFetchOptions{AllowLoopbackHTTP: false},
		)
		if fetchErr == nil {
			t.Fatal("FetchAndValidateMarketIndex succeeded against 127.0.0.1")
		}
		if got := conns.Load(); got != 0 {
			t.Fatalf("direct TCP connections to 127.0.0.1 = %d, want 0", got)
		}
	})

	t.Run("ignores_ambient_https_proxy_for_imds_and_public_targets", func(t *testing.T) {
		var proxyHits atomic.Int32
		var sawMethod atomic.Value
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			proxyHits.Add(1)
			sawMethod.Store(r.Method + " " + r.Host)
			http.Error(w, "proxy intercepted", http.StatusBadGateway)
		}))
		defer proxy.Close()

		t.Setenv("HTTPS_PROXY", proxy.URL)
		t.Setenv("HTTP_PROXY", proxy.URL)
		t.Setenv("https_proxy", proxy.URL)
		t.Setenv("http_proxy", proxy.URL)

		// Verify the constructed market transport explicitly disables ambient proxy inheritance.
		tr := newMarketIndexTransport(false, nil)
		if tr.Proxy != nil {
			t.Fatal("newMarketIndexTransport(false) must leave Proxy nil so ambient HTTPS_PROXY is never used")
		}

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, err := FetchAndValidateMarketIndex(ctx, "https://169.254.169.254/latest/meta-data/", MarketFetchOptions{
			AllowLoopbackHTTP: false,
		})
		if err == nil {
			t.Fatal("FetchAndValidateMarketIndex succeeded against IMDS")
		}
		if hits := proxyHits.Load(); hits != 0 {
			t.Fatalf("FetchAndValidateMarketIndex honored ambient HTTPS_PROXY (hits=%d, seen=%v)", hits, sawMethod.Load())
		}
	})

	t.Run("blocks_redirect_to_imds_or_private_host", func(t *testing.T) {
		redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "https://169.254.169.254/latest/meta-data/", http.StatusFound)
		}))
		defer redirector.Close()

		_, err := FetchAndValidateMarketIndex(context.Background(), redirector.URL+"/index.json", MarketFetchOptions{
			AllowLoopbackHTTP: true,
		})
		if err == nil {
			t.Fatal("FetchAndValidateMarketIndex followed redirect to IMDS")
		}
	})

	t.Run("parse_rejects_plaintext_http_private_npm_registry_and_loopback_git_source", func(t *testing.T) {
		cases := []struct {
			name string
			json string
		}{
			{
				name: "imds_http_npm_registry",
				json: `{
					"format": 1,
					"title": "Bad Market",
					"plugins": [{
						"name": "evil-npm",
						"versions": [{
							"version": "1.0.0",
							"publishTimestamp": 1700000000,
							"source": {
								"type": "npm",
								"registry": "http://169.254.169.254/latest/meta-data"
							}
						}]
					}]
				}`,
			},
			{
				name: "plaintext_http_public_npm_registry",
				json: `{
					"format": 1,
					"title": "Bad Market",
					"plugins": [{
						"name": "evil-http-npm",
						"versions": [{
							"version": "1.0.0",
							"publishTimestamp": 1700000000,
							"source": {
								"type": "npm",
								"registry": "http://registry.npmjs.org"
							}
						}]
					}]
				}`,
			},
			{
				name: "loopback_https_git_repo",
				json: `{
					"format": 1,
					"title": "Bad Market",
					"plugins": [{
						"name": "evil-git",
						"versions": [{
							"version": "1.0.0",
							"publishTimestamp": 1700000000,
							"source": {
								"type": "git",
								"url": "https://127.0.0.1:8443/internal/repo.git",
								"commit": "0123456789abcdef0123456789abcdef01234567"
							}
						}]
					}]
				}`,
			},
			{
				name: "metadata_git_repo",
				json: `{
					"format": 1,
					"title": "Bad Market",
					"plugins": [{
						"name": "evil-imds-git",
						"versions": [{
							"version": "1.0.0",
							"publishTimestamp": 1700000000,
							"source": {
								"type": "git",
								"url": "https://metadata.google.internal/org/repo.git",
								"commit": "0123456789abcdef0123456789abcdef01234567"
							}
						}]
					}]
				}`,
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				_, err := ParseAndValidateMarketIndex([]byte(tc.json), "https://market.example.com/index.json", "0.3.0-rc.4", "linux", time.Now())
				if err == nil || !strings.Contains(err.Error(), ErrCodeInvalidMarketIndex) {
					t.Fatalf("ParseAndValidateMarketIndex(%s) = %v, want ErrCodeInvalidMarketIndex", tc.name, err)
				}
			})
		}
	})
}

func TestMarketIconAuthority(t *testing.T) {
	base := &url.URL{Scheme: "http", Host: "localhost:8080", Path: "/catalog.json"}
	if _, err := validateMarketIcon("http://LOCALHOST:8080/icon.png", base); err != nil {
		t.Fatal(err)
	}
	for _, raw := range []string{"https://name@example.com/icon.png", "//name@localhost:8080/icon.png", `https://example.com\@localhost/icon`, `\\example.com/icon`} {
		if _, err := validateMarketIcon(raw, base); err == nil {
			t.Errorf("accepted invalid icon %q", raw)
		}
	}
}
