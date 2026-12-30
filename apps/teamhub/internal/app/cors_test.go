package app

import (
	"crypto/tls"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

func TestCORSAllowsConfiguredOriginAndPreflight(t *testing.T) {
	t.Parallel()
	a := &App{cfg: config.ForTest(func(c *config.Config) {
		c.CORSAllowedOrigins = []string{"http://localhost:3000"}
	})}
	engine := gin.New()
	engine.Use(a.cors())
	engine.POST("/v0/messages", func(c *gin.Context) { c.Status(http.StatusCreated) })

	request := httptest.NewRequest(http.MethodOptions, "/v0/messages", nil)
	request.Header.Set("Origin", "http://localhost:3000")
	request.Header.Set("Access-Control-Request-Method", http.MethodPost)
	request.Header.Set(
		"Access-Control-Request-Headers",
		"content-type, idempotency-key, x-chunk-started-at-ms, x-chunk-duration-ms, x-chunk-sha256, x-chunk-size-bytes",
	)
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, request)

	if response.Code != http.StatusNoContent {
		t.Fatalf("preflight status=%d want=%d", response.Code, http.StatusNoContent)
	}
	if response.Header().Get("Access-Control-Allow-Origin") != "http://localhost:3000" {
		t.Fatal("preflight did not allow configured origin")
	}
	if response.Header().Get("Access-Control-Allow-Credentials") != "true" {
		t.Fatal("preflight did not allow credentials")
	}
	for _, header := range []string{
		"X-Chunk-Started-At-Ms",
		"X-Chunk-Duration-Ms",
		"X-Chunk-SHA256",
		"X-Chunk-Size-Bytes",
	} {
		if !headerListContains(response.Header().Get("Access-Control-Allow-Headers"), header) {
			t.Fatalf("preflight did not allow Capture header %q", header)
		}
	}
}

func headerListContains(value, target string) bool {
	for _, candidate := range strings.Split(value, ",") {
		if strings.EqualFold(strings.TrimSpace(candidate), target) {
			return true
		}
	}
	return false
}

func TestCORSAllowsArtifactRangePreflightAndExposesRangeMetadata(t *testing.T) {
	t.Parallel()
	origin := "http://10.0.0.5:31037"
	a := &App{cfg: config.ForTest(func(c *config.Config) {
		c.CORSAllowedOrigins = []string{origin}
	})}
	engine := gin.New()
	engine.Use(a.cors())
	engine.GET("/v0/artifacts/:artifactID/content", func(c *gin.Context) {
		c.Header("Accept-Ranges", "bytes")
		c.Header("Content-Range", "bytes 0-3/8")
		c.Header("ETag", `"immutable-version"`)
		c.Status(http.StatusPartialContent)
	})

	preflight := httptest.NewRequest(http.MethodOptions, "/v0/artifacts/artifact-1/content", nil)
	preflight.Header.Set("Origin", origin)
	preflight.Header.Set("Access-Control-Request-Method", http.MethodGet)
	preflight.Header.Set("Access-Control-Request-Headers", "range, if-range")
	preflightResponse := httptest.NewRecorder()
	engine.ServeHTTP(preflightResponse, preflight)

	if preflightResponse.Code != http.StatusNoContent {
		t.Fatalf("preflight status=%d want=%d", preflightResponse.Code, http.StatusNoContent)
	}
	for _, header := range []string{"Range", "If-Range"} {
		if !headerListContains(preflightResponse.Header().Get("Access-Control-Allow-Headers"), header) {
			t.Fatalf("preflight did not allow %s", header)
		}
	}

	request := httptest.NewRequest(http.MethodGet, "/v0/artifacts/artifact-1/content", nil)
	request.Header.Set("Origin", origin)
	request.Header.Set("Range", "bytes=0-3")
	request.Header.Set("If-Range", `"immutable-version"`)
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, request)

	if response.Code != http.StatusPartialContent {
		t.Fatalf("range status=%d want=%d", response.Code, http.StatusPartialContent)
	}
	for _, header := range []string{"Accept-Ranges", "Content-Range", "ETag", "X-Content-SHA256"} {
		if !headerListContains(response.Header().Get("Access-Control-Expose-Headers"), header) {
			t.Fatalf("range response did not expose %s", header)
		}
	}
}

func TestCORSDoesNotAllowUnconfiguredOrigin(t *testing.T) {
	t.Parallel()
	a := &App{cfg: config.ForTest(func(c *config.Config) {
		c.CORSAllowedOrigins = []string{"http://localhost:3000"}
	})}
	engine := gin.New()
	engine.Use(a.cors())
	engine.GET("/v0/session", func(c *gin.Context) { c.Status(http.StatusOK) })

	request := httptest.NewRequest(http.MethodGet, "/v0/session", nil)
	request.Header.Set("Origin", "http://evil.example.com")
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("request status=%d want=%d", response.Code, http.StatusOK)
	}
	if response.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("unconfigured origin received CORS permission")
	}
}

func TestCORSRejectsUnconfiguredLoopbackAndPrivateNetworkOrigins(t *testing.T) {
	t.Parallel()
	a := &App{cfg: config.ForTest(func(c *config.Config) {
		c.CORSAllowedOrigins = []string{"http://localhost:3000", "http://127.0.0.1:3000"}
	})}
	engine := gin.New()
	engine.Use(a.cors())
	engine.GET("/v0/session", func(c *gin.Context) { c.Status(http.StatusOK) })

	for _, allowed := range []string{"http://localhost:3000", "http://127.0.0.1:3000"} {
		request := httptest.NewRequest(http.MethodGet, "/v0/session", nil)
		request.Header.Set("Origin", allowed)
		response := httptest.NewRecorder()
		engine.ServeHTTP(response, request)

		if response.Header().Get("Access-Control-Allow-Origin") != allowed {
			t.Fatalf("configured origin %q was not allowed", allowed)
		}
		if response.Header().Get("Access-Control-Allow-Credentials") != "true" {
			t.Fatalf("configured origin %q did not allow credentials", allowed)
		}
	}

	for _, blocked := range []string{
		"http://localhost:5173",
		"http://127.0.0.1:4317",
		"http://127.0.0.2:3000",
		"http://[::1]:3000",
		"https://localhost:3000",
		"http://10.0.0.5:3000",
		"http://10.0.0.8:8081",
		"http://172.16.1.5:4173",
		"http://192.168.1.99:8080",
	} {
		for _, method := range []string{http.MethodGet, http.MethodOptions} {
			request := httptest.NewRequest(method, "/v0/session", nil)
			request.Header.Set("Origin", blocked)
			response := httptest.NewRecorder()
			engine.ServeHTTP(response, request)

			if got := response.Header().Get("Access-Control-Allow-Origin"); got != "" {
				t.Fatalf("%s unconfigured origin %q received Access-Control-Allow-Origin=%q", method, blocked, got)
			}
			if got := response.Header().Get("Access-Control-Allow-Credentials"); got != "" {
				t.Fatalf("%s unconfigured origin %q received Access-Control-Allow-Credentials=%q", method, blocked, got)
			}
		}
	}
}

func TestCORSExcludesIsolatedDocumentPreviewOrigin(t *testing.T) {
	for _, tc := range []struct {
		name           string
		webOrigin      string
		previewOrigin  string
		allowedOrigins []string
	}{
		{
			name:           "local loopback preview port is never allowed",
			webOrigin:      "http://localhost:3000",
			previewOrigin:  "http://127.0.0.1:41234",
			allowedOrigins: []string{"http://localhost:3000", "http://127.0.0.1:3000", "http://127.0.0.1:41234"},
		},
		{
			name:           "remote isolated preview origin is stripped even if listed",
			webOrigin:      "https://app.example.test",
			previewOrigin:  "https://preview.example-usercontent.test",
			allowedOrigins: []string{"https://app.example.test", "https://preview.example-usercontent.test"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := &App{cfg: config.ForTest(func(c *config.Config) {
				c.PublicWebURL = tc.webOrigin
				c.DocumentPreviewPublicOrigin = tc.previewOrigin
				c.CORSAllowedOrigins = tc.allowedOrigins
			})}
			engine := gin.New()
			engine.Use(a.cors())
			engine.GET("/v0/session", func(c *gin.Context) { c.Status(http.StatusOK) })

			for _, method := range []string{http.MethodGet, http.MethodOptions} {
				request := httptest.NewRequest(method, "/v0/session", nil)
				request.Header.Set("Origin", tc.previewOrigin)
				if method == http.MethodOptions {
					request.Header.Set("Access-Control-Request-Method", http.MethodGet)
				}
				response := httptest.NewRecorder()
				engine.ServeHTTP(response, request)
				for _, header := range []string{"Access-Control-Allow-Origin", "Access-Control-Allow-Credentials"} {
					if value := response.Header().Get(header); value != "" {
						t.Fatalf("%s from preview origin %q received %s=%q", method, tc.previewOrigin, header, value)
					}
				}
			}

			// Main Web origin must remain allowed.
			webRequest := httptest.NewRequest(http.MethodGet, "/v0/session", nil)
			webRequest.Header.Set("Origin", tc.webOrigin)
			webResponse := httptest.NewRecorder()
			engine.ServeHTTP(webResponse, webRequest)
			if got := webResponse.Header().Get("Access-Control-Allow-Origin"); got != tc.webOrigin {
				t.Fatalf("main Web origin Access-Control-Allow-Origin = %q, want %q", got, tc.webOrigin)
			}
		})
	}
}

func TestCORSBlocksAuthenticatedMutationsFromIsolatedAndOpaqueOrigins(t *testing.T) {
	a := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.PublicWebURL = "https://app.example.test:443"
			c.DocumentPreviewPublicOrigin = "https://preview.example.test"
			c.CORSAllowedOrigins = []string{"https://app.example.test:443", "https://preview.example.test"}
		}),
		logger: slog.New(slog.DiscardHandler),
	}
	engine := gin.New()
	engine.Use(a.requestContext(), a.cors())
	mutated := false
	engine.POST("/v0/auth/logout", func(c *gin.Context) {
		mutated = true
		c.Status(http.StatusNoContent)
	})

	// Reject explicit isolated preview origin, opaque `Origin: null` (emitted
	// by same-site form POSTs under `Referrer-Policy: no-referrer` or
	// sandboxed frames), and untrusted sibling origins when carrying a session
	// cookie, returning the standard Product API error envelope.
	for _, blockedOrigin := range []string{
		"https://preview.example.test",
		"null",
		"https://sibling.example.test",
	} {
		mutated = false
		req := httptest.NewRequest(http.MethodPost, "/v0/auth/logout", nil)
		req.Host = "app.example.test"
		req.Header.Set("Origin", blockedOrigin)
		req.AddCookie(&http.Cookie{Name: a.cfg.CookieName, Value: "session-token"})
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("POST from origin %q status = %d, want 403", blockedOrigin, rec.Code)
		}
		if mutated {
			t.Fatalf("mutating handler executed despite blocked Origin %q", blockedOrigin)
		}
		var envelope struct {
			Error struct {
				Code      string `json:"code"`
				Message   string `json:"message"`
				RequestID string `json:"request_id"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &envelope); err != nil {
			t.Fatalf("POST from origin %q did not return JSON error envelope: %v (%s)", blockedOrigin, err, rec.Body.String())
		}
		if envelope.Error.Code != "FORBIDDEN" || envelope.Error.RequestID == "" {
			t.Fatalf("POST from origin %q envelope = %+v, want FORBIDDEN with request_id", blockedOrigin, envelope.Error)
		}
	}

	// Main Web origin configured with explicit default port `:443` still accepts
	// browser requests sending `Origin: https://app.example.test`, including
	// when a reverse proxy rewrites Host to upstream TeamHub (`127.0.0.1:7797`).
	mutated = false
	webReq := httptest.NewRequest(http.MethodPost, "/v0/auth/logout", nil)
	webReq.Host = "127.0.0.1:7797"
	webReq.Header.Set("Origin", "https://app.example.test")
	webReq.AddCookie(&http.Cookie{Name: a.cfg.CookieName, Value: "session-token"})
	webRec := httptest.NewRecorder()
	engine.ServeHTTP(webRec, webReq)
	if webRec.Code != http.StatusNoContent || !mutated {
		t.Fatalf("proxied POST from main Web origin status = %d mutated = %v, want 204/true", webRec.Code, mutated)
	}

	// Same-origin local requests whose Host matches Origin still succeed even
	// when not explicitly listed in CORSAllowedOrigins.
	mutated = false
	sameOriginReq := httptest.NewRequest(http.MethodPost, "/v0/auth/logout", nil)
	sameOriginReq.Host = "127.0.0.1:7797"
	sameOriginReq.Header.Set("Origin", "http://127.0.0.1:7797")
	sameOriginReq.AddCookie(&http.Cookie{Name: a.cfg.CookieName, Value: "session-token"})
	sameOriginRec := httptest.NewRecorder()
	engine.ServeHTTP(sameOriginRec, sameOriginReq)
	if sameOriginRec.Code != http.StatusNoContent || !mutated {
		t.Fatalf("same-origin POST status = %d mutated = %v, want 204/true", sameOriginRec.Code, mutated)
	}
}

func TestCORSBlocksPreviewOriginWithTrailingDotsAndCaseVariantsOnLogin(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name          string
		webOrigin     string
		previewOrigin string
		attackOrigins []string
	}{
		{
			name:          "cross-site isolated preview origin blocks canonical, trailing-dot, and uppercase+:443 variants",
			webOrigin:     "https://app.example.com",
			previewOrigin: "https://preview.example.net",
			attackOrigins: []string{
				"https://preview.example.net",
				"https://preview.example.net.",
				"https://PREVIEW.EXAMPLE.NET.:443",
				"https://preview.example.net:443",
			},
		},
		{
			name:          "same-site non-isolated preview subdomain still blocked on POST /v0/auth/login",
			webOrigin:     "https://app.example.com",
			previewOrigin: "https://preview.example.com",
			attackOrigins: []string{
				"https://preview.example.com",
				"https://preview.example.com.",
				"https://PREVIEW.EXAMPLE.COM.:443",
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := &App{
				cfg: config.ForTest(func(c *config.Config) {
					c.PublicWebURL = tc.webOrigin
					c.DocumentPreviewPublicOrigin = tc.previewOrigin
					c.CORSAllowedOrigins = []string{tc.webOrigin}
				}),
				logger: slog.New(slog.DiscardHandler),
			}
			engine := gin.New()
			engine.Use(a.requestContext(), a.cors())
			loginCalled := false
			engine.POST("/v0/auth/login", func(c *gin.Context) {
				loginCalled = true
				c.Status(http.StatusOK)
			})
			engine.GET("/v0/session", func(c *gin.Context) {
				c.Status(http.StatusOK)
			})

			for _, origin := range tc.attackOrigins {
				loginCalled = false
				req := httptest.NewRequest(http.MethodPost, "/v0/auth/login", nil)
				req.Header.Set("Origin", origin)
				rec := httptest.NewRecorder()
				engine.ServeHTTP(rec, req)
				if rec.Code != http.StatusForbidden {
					t.Fatalf("POST /v0/auth/login with Origin=%q status=%d, want 403", origin, rec.Code)
				}
				if loginCalled {
					t.Fatalf("login handler executed for blocked preview Origin=%q", origin)
				}
				var envelope struct {
					Error struct {
						Code string `json:"code"`
					} `json:"error"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &envelope); err != nil {
					t.Fatalf("POST /v0/auth/login Origin=%q returned non-JSON body %q: %v", origin, rec.Body.String(), err)
				}
				if envelope.Error.Code != "FORBIDDEN" {
					t.Fatalf("POST /v0/auth/login Origin=%q error.code=%q, want FORBIDDEN", origin, envelope.Error.Code)
				}
			}

			// Trailing-dot variant of the allowed Web origin must NOT be granted
			// credentialed CORS reflection.
			dotWebReq := httptest.NewRequest(http.MethodGet, "/v0/session", nil)
			dotWebReq.Header.Set("Origin", tc.webOrigin+".")
			dotWebRec := httptest.NewRecorder()
			engine.ServeHTTP(dotWebRec, dotWebReq)
			if got := dotWebRec.Header().Get("Access-Control-Allow-Origin"); got != "" {
				t.Fatalf("trailing-dot Web Origin %q unexpectedly granted CORS: %q", tc.webOrigin+".", got)
			}
		})
	}
}

func TestCORSOriginMatchesRequestAuthorityRequiresTrustedProxyForForwardedProto(t *testing.T) {
	t.Parallel()

	t.Run("untrusted peer cannot spoof X-Forwarded-Proto https", func(t *testing.T) {
		a := &App{
			cfg: config.ForTest(func(c *config.Config) {
				c.PublicWebURL = "https://other.example.com"
				c.CORSAllowedOrigins = []string{"https://other.example.com"}
				c.TrustedProxies = []string{"10.0.0.0/8"}
			}),
			logger: slog.New(slog.DiscardHandler),
		}
		engine := gin.New()
		engine.Use(a.requestContext(), a.cors())
		mutated := false
		engine.POST("/v0/auth/logout", func(c *gin.Context) {
			mutated = true
			c.Status(http.StatusNoContent)
		})

		req := httptest.NewRequest(http.MethodPost, "/v0/auth/logout", nil)
		req.Host = "internal.example.net"
		req.RemoteAddr = "203.0.113.55:44321"
		req.Header.Set("Origin", "https://internal.example.net")
		req.Header.Set("X-Forwarded-Proto", "https")
		req.AddCookie(&http.Cookie{Name: a.cfg.CookieName, Value: "session-token"})
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden || mutated {
			t.Fatalf("untrusted peer spoofed X-Forwarded-Proto: status=%d mutated=%v, want 403/false", rec.Code, mutated)
		}
		if a.originMatchesRequestAuthority(req, "https://internal.example.net") {
			t.Fatal("originMatchesRequestAuthority accepted spoofed X-Forwarded-Proto from untrusted peer")
		}
	})

	t.Run("empty TrustedProxies ignores X-Forwarded-Proto over plain HTTP", func(t *testing.T) {
		a := &App{cfg: config.ForTest(func(c *config.Config) {
			c.TrustedProxies = nil
		})}
		req := httptest.NewRequest(http.MethodPost, "/v0/auth/logout", nil)
		req.Host = "internal.example.net"
		req.RemoteAddr = "127.0.0.1:44321"
		req.Header.Set("X-Forwarded-Proto", "https")
		if a.originMatchesRequestAuthority(req, "https://internal.example.net") {
			t.Fatal("originMatchesRequestAuthority honored X-Forwarded-Proto with empty TrustedProxies")
		}
	})

	t.Run("configured trusted proxy honors rightmost X-Forwarded-Proto hop", func(t *testing.T) {
		a := &App{
			cfg: config.ForTest(func(c *config.Config) {
				c.PublicWebURL = "https://other.example.com"
				c.CORSAllowedOrigins = []string{"https://other.example.com"}
				c.TrustedProxies = []string{"10.0.0.0/8", "::1/128"}
			}),
			logger: slog.New(slog.DiscardHandler),
		}
		engine := gin.New()
		engine.Use(a.requestContext(), a.cors())
		mutated := false
		engine.POST("/v0/auth/logout", func(c *gin.Context) {
			mutated = true
			c.Status(http.StatusNoContent)
		})

		// Client spoofed http before a trusted TLS proxy that appended https.
		req := httptest.NewRequest(http.MethodPost, "/v0/auth/logout", nil)
		req.Host = "internal.example.net"
		req.RemoteAddr = "10.2.3.4:55123"
		req.Header.Set("Origin", "https://internal.example.net")
		req.Header.Set("X-Forwarded-Proto", "http, https")
		req.AddCookie(&http.Cookie{Name: a.cfg.CookieName, Value: "session-token"})
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusNoContent || !mutated {
			t.Fatalf("trusted proxy X-Forwarded-Proto='http, https' failed: status=%d mutated=%v, want 204/true", rec.Code, mutated)
		}

		// Client spoofed leading https before a plain-HTTP trusted proxy that appended http.
		mutated = false
		spoofedReq := httptest.NewRequest(http.MethodPost, "/v0/auth/logout", nil)
		spoofedReq.Host = "internal.example.net"
		spoofedReq.RemoteAddr = "10.2.3.4:55123"
		spoofedReq.Header.Set("Origin", "https://internal.example.net")
		spoofedReq.Header.Set("X-Forwarded-Proto", "https, http")
		spoofedReq.AddCookie(&http.Cookie{Name: a.cfg.CookieName, Value: "session-token"})
		spoofedRec := httptest.NewRecorder()
		engine.ServeHTTP(spoofedRec, spoofedReq)
		if spoofedRec.Code != http.StatusForbidden || mutated {
			t.Fatalf("trusted proxy X-Forwarded-Proto='https, http' succeeded: status=%d mutated=%v, want 403/false", spoofedRec.Code, mutated)
		}
	})

	t.Run("direct TLS satisfies https scheme without TrustedProxies", func(t *testing.T) {
		a := &App{cfg: config.ForTest(func(c *config.Config) {
			c.TrustedProxies = nil
		})}
		req := httptest.NewRequest(http.MethodPost, "/v0/auth/logout", nil)
		req.Host = "internal.example.net"
		req.RemoteAddr = "203.0.113.55:44321"
		req.TLS = &tls.ConnectionState{}
		if !a.originMatchesRequestAuthority(req, "https://internal.example.net") {
			t.Fatal("originMatchesRequestAuthority rejected direct TLS https request")
		}
		// Trailing-dot Host must fail closed even over direct TLS.
		req.Host = "internal.example.net."
		if a.originMatchesRequestAuthority(req, "https://internal.example.net") {
			t.Fatal("originMatchesRequestAuthority accepted trailing-dot Host")
		}
	})
}
