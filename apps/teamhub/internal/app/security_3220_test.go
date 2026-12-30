package app

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localidentity"
)

func TestCORSRawTCPDuplicateAndBlankOriginHeadersFailClosed(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.PublicWebURL = "https://app.example.com"
			c.DocumentPreviewPublicOrigin = "https://preview.other-domain.net"
			c.CORSAllowedOrigins = []string{"https://app.example.com"}
		}),
		logger: slog.New(slog.DiscardHandler),
	}
	var handlerHits atomic.Int32
	engine := gin.New()
	engine.Use(a.requestContext(), a.cors())
	engine.POST("/v0/auth/logout", func(c *gin.Context) {
		handlerHits.Add(1)
		c.Status(http.StatusNoContent)
	})
	engine.POST("/v0/auth/login", func(c *gin.Context) {
		handlerHits.Add(1)
		c.Status(http.StatusOK)
	})
	engine.GET("/v0/session", func(c *gin.Context) {
		c.Status(http.StatusOK)
	})

	srv := httptest.NewServer(engine)
	defer srv.Close()

	sendRawHTTP := func(rawReq string) *http.Response {
		t.Helper()
		conn, err := net.Dial("tcp", srv.Listener.Addr().String())
		if err != nil {
			t.Fatalf("dial test server: %v", err)
		}
		defer conn.Close()
		if _, err := io.WriteString(conn, rawReq); err != nil {
			t.Fatalf("write raw request: %v", err)
		}
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatalf("read raw response: %v", err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		return resp
	}

	originSets := []struct {
		name  string
		lines []string
	}{
		{"blank_then_preview", []string{"Origin: ", "Origin: https://preview.other-domain.net"}},
		{"spaces_then_preview", []string{"Origin:    ", "Origin: https://preview.other-domain.net"}},
		{"blank_then_null", []string{"Origin: ", "Origin: null"}},
		{"allowed_then_preview", []string{"Origin: https://app.example.com", "Origin: https://preview.other-domain.net"}},
		{"duplicate_allowed", []string{"Origin: https://app.example.com", "Origin: https://app.example.com"}},
		{"single_blank", []string{"Origin: "}},
		{"single_spaces", []string{"Origin:    "}},
	}

	// Non-safe endpoints (both cookie-authenticated logout and cookie-less login) must 403 without hitting handler.
	for _, ep := range []struct {
		path   string
		cookie bool
	}{
		{"/v0/auth/logout", true},
		{"/v0/auth/login", false},
	} {
		for _, os := range originSets {
			t.Run("raw_POST_"+ep.path+"_"+os.name, func(t *testing.T) {
				before := handlerHits.Load()
				var b strings.Builder
				fmt.Fprintf(&b, "POST %s HTTP/1.1\r\nHost: %s\r\n", ep.path, srv.Listener.Addr().String())
				if ep.cookie {
					fmt.Fprintf(&b, "Cookie: %s=session-token\r\n", a.cfg.CookieName)
				}
				for _, line := range os.lines {
					b.WriteString(line + "\r\n")
				}
				b.WriteString("Content-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
				resp := sendRawHTTP(b.String())
				if resp.StatusCode != http.StatusForbidden {
					t.Fatalf("POST %s (%s) status=%d, want 403", ep.path, os.name, resp.StatusCode)
				}
				if handlerHits.Load() != before {
					t.Fatalf("POST %s (%s) reached handler despite invalid/duplicate Origin", ep.path, os.name)
				}
				for _, h := range []string{
					"Access-Control-Allow-Origin",
					"Access-Control-Allow-Credentials",
					"Access-Control-Allow-Methods",
					"Access-Control-Allow-Headers",
				} {
					if got := resp.Header.Get(h); got != "" {
						t.Fatalf("POST %s (%s) leaked %s=%q", ep.path, os.name, h, got)
					}
				}
			})
		}
	}

	// Safe methods (GET and OPTIONS) must never emit CORS allow headers for blank or duplicate Origin.
	for _, method := range []string{http.MethodGet, http.MethodOptions} {
		for _, os := range originSets {
			t.Run("raw_"+method+"_"+os.name, func(t *testing.T) {
				var b strings.Builder
				fmt.Fprintf(&b, "%s /v0/session HTTP/1.1\r\nHost: %s\r\n", method, srv.Listener.Addr().String())
				for _, line := range os.lines {
					b.WriteString(line + "\r\n")
				}
				if method == http.MethodOptions {
					b.WriteString("Access-Control-Request-Method: POST\r\n")
				}
				b.WriteString("Connection: close\r\n\r\n")
				resp := sendRawHTTP(b.String())
				if method == http.MethodOptions && resp.StatusCode == http.StatusNoContent {
					t.Fatalf("OPTIONS (%s) unexpectedly succeeded with 204", os.name)
				}
				for _, h := range []string{
					"Access-Control-Allow-Origin",
					"Access-Control-Allow-Credentials",
					"Access-Control-Allow-Methods",
					"Access-Control-Allow-Headers",
				} {
					if got := resp.Header.Get(h); got != "" {
						t.Fatalf("%s (%s) leaked %s=%q", method, os.name, h, got)
					}
				}
			})
		}
	}
}

func TestAllowHerdrCoreWSOriginDuplicateBlankAndTrustedProxyRightmostHop(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.PublicWebURL = "https://app.example.com"
			c.DocumentPreviewPublicOrigin = "https://preview.other-domain.net"
			c.CORSAllowedOrigins = []string{"https://app.example.com", "https://preview.other-domain.net"}
			c.TrustedProxies = []string{"10.0.0.0/8"}
		}),
	}

	for _, tc := range []struct {
		name    string
		origins []string
		want    bool
	}{
		{"absent_origin_allowed", nil, true},
		{"single_allowed_origin", []string{"https://app.example.com"}, true},
		{"single_blank_origin_rejected", []string{""}, false},
		{"single_whitespace_origin_rejected", []string{"   "}, false},
		{"dup_blank_then_evil_rejected", []string{"", "https://evil.example.org"}, false},
		{"dup_allowed_then_evil_rejected", []string{"https://app.example.com", "https://evil.example.org"}, false},
		{"dup_identical_allowed_rejected", []string{"https://app.example.com", "https://app.example.com"}, false},
		{"blocked_preview_origin_rejected", []string{"https://preview.other-domain.net"}, false},
		{"trailing_dot_origin_rejected", []string{"https://app.example.com."}, false},
		{"non_canonical_ipv4_origin_rejected", []string{"http://0177.0.0.1:3000"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "http://api.example.com/v0/computers/c1/herdr-core/attach", nil)
			req.Host = "api.example.com"
			if tc.origins != nil {
				req.Header["Origin"] = tc.origins
			}
			if got := a.allowHerdrCoreWSOrigin(req); got != tc.want {
				t.Fatalf("allowHerdrCoreWSOrigin(%q) = %v, want %v", tc.origins, got, tc.want)
			}
		})
	}

	// Verify multi-header and comma-delimited X-Forwarded-Proto right-to-left hop resolution.
	for _, tc := range []struct {
		name   string
		protos []string
		want   string
		allow  bool
	}{
		{"client_spoof_https_proxy_appends_http", []string{"https, http"}, "http", false},
		{"client_spoof_http_proxy_appends_https", []string{"http, https"}, "https", true},
		{"multi_header_https_then_http", []string{"https", "http"}, "http", false},
		{"multi_header_http_then_https", []string{"http", "https"}, "https", true},
		{"trailing_empty_comma_keeps_rightmost_nonempty", []string{"https, "}, "https", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "http://api.example.com/ws", nil)
			req.Host = "api.example.com"
			req.RemoteAddr = "10.1.2.3:4567"
			req.Header.Set("Origin", "https://api.example.com")
			req.Header["X-Forwarded-Proto"] = tc.protos
			if got := forwardedProtoTrustedHop(req); got != tc.want {
				t.Fatalf("forwardedProtoTrustedHop(%q) = %q, want %q", tc.protos, got, tc.want)
			}
			if got := a.allowHerdrCoreWSOrigin(req); got != tc.allow {
				t.Fatalf("allowHerdrCoreWSOrigin(protos=%q) = %v, want %v", tc.protos, got, tc.allow)
			}
			if got := a.originMatchesRequestAuthority(req, "https://api.example.com"); got != tc.allow {
				t.Fatalf("originMatchesRequestAuthority(protos=%q) = %v, want %v", tc.protos, got, tc.allow)
			}
		})
	}
}

func TestCookielessLoginCSRFBlockedByOriginAndContentTypeGuards(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.PublicWebURL = "https://app.example.com"
			c.DocumentPreviewPublicOrigin = "https://preview.other-domain.net"
			c.CORSAllowedOrigins = []string{"https://app.example.com"}
			c.LocalIdentityKey = base64.StdEncoding.EncodeToString(make([]byte, 32))
		}),
		localSessionNonces: localidentity.NewNonceCache(),
		logger:             slog.New(slog.DiscardHandler),
	}

	var stubLoginHits atomic.Int32
	stubEngine := gin.New()
	stubEngine.Use(a.requestContext(), a.cors())
	stubEngine.POST("/v0/auth/login", func(c *gin.Context) {
		if !a.requireJSONContentType(c) {
			return
		}
		stubLoginHits.Add(1)
		c.Status(http.StatusOK)
	})

	// 1. Cookie-less POST /v0/auth/login with adversarial/untrusted Origins + text/plain MUST return 403.
	badOrigins := []string{
		"null",
		"https://preview.example.com..",
		"https://evil.example.org",
		"http://127.0.0.1.:41234",
		"https://app.example.com, https://preview.other-domain.net",
		"https://user:pass@preview.other-domain.net",
		"https://preview.other-domain.net/index.html",
		"https://app.example.com/",
		"https://app.example.com.",
		"http://0177.0.0.1:41234",
		"",
	}
	for _, origin := range badOrigins {
		t.Run("bad_origin_"+origin, func(t *testing.T) {
			before := stubLoginHits.Load()
			req := httptest.NewRequest(http.MethodPost, "/v0/auth/login", strings.NewReader(`{"identifier":"a@example.com","password":"pw"}`))
			req.Host = "api.example.com"
			req.Header["Origin"] = []string{origin}
			req.Header.Set("Content-Type", "text/plain; charset=utf-8")
			rec := httptest.NewRecorder()
			stubEngine.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("Origin=%q status=%d, want 403 (body=%s)", origin, rec.Code, rec.Body.String())
			}
			if stubLoginHits.Load() != before {
				t.Fatalf("Origin=%q reached login handler", origin)
			}
		})
	}

	// 2. Allowed Origin (and absent Origin) with non-JSON Content-Type MUST return 415 on real auth handlers.
	realEngine := gin.New()
	realEngine.Use(a.requestContext(), a.cors())
	realEngine.POST("/v0/auth/login", a.login)
	realEngine.POST("/v0/account/password", a.changePassword)
	realEngine.POST("/v0/account/email", a.changeEmail)
	realEngine.POST("/v0/local/identity", a.proveLocalIdentity)
	realEngine.POST("/v0/local/session", a.createLocalSession)

	badContentTypes := []struct {
		name   string
		values []string
	}{
		{"text_plain_utf8", []string{"text/plain; charset=utf-8"}},
		{"form_urlencoded", []string{"application/x-www-form-urlencoded"}},
		{"multipart_form", []string{"multipart/form-data; boundary=abc"}},
		{"missing_content_type", nil},
		{"blank_content_type", []string{""}},
		{"duplicate_content_type", []string{"application/json", "text/plain"}},
	}
	for _, origin := range []string{"https://app.example.com", ""} {
		for _, ct := range badContentTypes {
			for _, ep := range []string{"/v0/auth/login", "/v0/account/password", "/v0/account/email", "/v0/local/identity", "/v0/local/session"} {
				t.Run("415_"+ep+"_"+ct.name+"_"+origin, func(t *testing.T) {
					req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1"+ep, strings.NewReader(`{}`))
					req.RemoteAddr = "127.0.0.1:4567"
					if origin != "" {
						req.Header.Set("Origin", origin)
						if strings.HasPrefix(ep, "/v0/local/") {
							req.Header.Set("Origin", "http://127.0.0.1")
						}
					}
					if ct.values != nil {
						req.Header["Content-Type"] = ct.values
					}
					rec := httptest.NewRecorder()
					realEngine.ServeHTTP(rec, req)
					if rec.Code != http.StatusUnsupportedMediaType {
						t.Fatalf("POST %s origin=%q ct=%q status=%d want 415 (body=%s)", ep, origin, ct.values, rec.Code, rec.Body.String())
					}
					var env struct {
						Error struct {
							Code string `json:"code"`
						} `json:"error"`
					}
					if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil || env.Error.Code != "UNSUPPORTED_MEDIA_TYPE" {
						t.Fatalf("POST %s unexpected 415 envelope: %s", ep, rec.Body.String())
					}
				})
			}
		}
	}

	// 3. Benign compatibility: allowed Origin and absent Origin with application/json (+ charset) succeed.
	for _, origin := range []string{"https://app.example.com", ""} {
		for _, ct := range []string{"application/json", "application/json; charset=utf-8", "APPLICATION/JSON; charset=UTF-8"} {
			t.Run("benign_"+ct+"_"+origin, func(t *testing.T) {
				req := httptest.NewRequest(http.MethodPost, "/v0/auth/login", strings.NewReader(`{"identifier":"a@example.com","password":"pw"}`))
				req.Host = "api.example.com"
				if origin != "" {
					req.Header.Set("Origin", origin)
				}
				req.Header.Set("Content-Type", ct)
				rec := httptest.NewRecorder()
				stubEngine.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK {
					t.Fatalf("benign login origin=%q ct=%q status=%d want 200 (body=%s)", origin, ct, rec.Code, rec.Body.String())
				}

				// Real a.login accepts application/json and proceeds to request validation (400 on missing password, not 415).
				realReq := httptest.NewRequest(http.MethodPost, "/v0/auth/login", strings.NewReader(`{}`))
				realReq.Host = "api.example.com"
				if origin != "" {
					realReq.Header.Set("Origin", origin)
				}
				realReq.Header.Set("Content-Type", ct)
				realRec := httptest.NewRecorder()
				realEngine.ServeHTTP(realRec, realReq)
				if realRec.Code != http.StatusBadRequest {
					t.Fatalf("real login with valid ct=%q status=%d want 400 (body=%s)", ct, realRec.Code, realRec.Body.String())
				}
			})
		}
	}
}

type failingReadCloser struct{ err error }

func (f failingReadCloser) Read([]byte) (int, error) { return 0, f.err }
func (f failingReadCloser) Close() error             { return nil }

func TestEnterpriseSSOStartOptionalEmptyBodyAndContentTypeGuard(t *testing.T) {
	t.Parallel()

	h := newEnterpriseTestHarness(t, true, false)
	h.seedUser("owner", "owner@acme.local", ent.RoleOwner)

	base := "/v0/tenants/" + h.tenantID + "/enterprise"
	createRec := h.do("owner", http.MethodPost, base+"/sso/providers", map[string]any{
		"slug":                   "corp-idp",
		"display_name":           "Corp IdP",
		"protocol":               "oidc",
		"enabled":                true,
		"issuer_url":             "https://idp.acme.local",
		"authorization_endpoint": "https://idp.acme.local/authorize",
		"token_endpoint":         "https://idp.acme.local/token",
		"jwks_uri":               "https://idp.acme.local/jwks",
		"client_id":              "linger-web",
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create sso provider: status=%d body=%s", createRec.Code, createRec.Body.String())
	}

	const startPath = "/v0/enterprise/sso/corp-idp/start"
	allowedOrigin := h.app.cfg.PublicWebURL

	assertSSOStarted := func(t *testing.T, status int, headers http.Header, body string) {
		t.Helper()
		if status != http.StatusOK {
			t.Fatalf("status=%d want 200 (body=%s)", status, body)
		}
		if !strings.Contains(body, `"authorization_url"`) || !strings.Contains(body, `"state"`) {
			t.Fatalf("unexpected SSO start body: %s", body)
		}
		if !strings.Contains(headers.Get("Set-Cookie"), ent.OIDCStateCookieName+"=") {
			t.Fatalf("missing OIDC state binding cookie in Set-Cookie=%q", headers.Get("Set-Cookie"))
		}
	}

	assert415 := func(t *testing.T, status int, headers http.Header, body string) {
		t.Helper()
		if status != http.StatusUnsupportedMediaType {
			t.Fatalf("status=%d want 415 (body=%s)", status, body)
		}
		var env struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal([]byte(body), &env); err != nil || env.Error.Code != "UNSUPPORTED_MEDIA_TYPE" {
			t.Fatalf("unexpected 415 envelope: %s", body)
		}
		if headers.Get("Set-Cookie") != "" {
			t.Fatalf("rejected 415 request unexpectedly set cookie: %q", headers.Get("Set-Cookie"))
		}
	}

	// 1. Empty body without Content-Type (absent Origin, allowed Origin, and chunked ContentLength == -1) succeeds.
	for _, tc := range []struct {
		name          string
		origin        string
		body          io.Reader
		contentLength int64
	}{
		{"empty_nil_body_no_origin", "", nil, 0},
		{"empty_nobody_allowed_origin", allowedOrigin, http.NoBody, 0},
		{"empty_chunked_unknown_length", allowedOrigin, io.NopCloser(strings.NewReader("")), -1},
	} {
		t.Run("allow_"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, startPath, tc.body)
			req.ContentLength = tc.contentLength
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			rec := httptest.NewRecorder()
			h.engine.ServeHTTP(rec, req)
			assertSSOStarted(t, rec.Code, rec.Header(), rec.Body.String())
		})
	}

	// 2. Real TCP HTTP/1.1 Transfer-Encoding: chunked (0-byte allowed, non-empty rejected with 415).
	srv := httptest.NewServer(h.engine)
	defer srv.Close()
	sendRaw := func(t *testing.T, rawReq string) (int, http.Header, string) {
		t.Helper()
		conn, err := net.Dial("tcp", srv.Listener.Addr().String())
		if err != nil {
			t.Fatalf("dial server: %v", err)
		}
		defer conn.Close()
		if _, err := io.WriteString(conn, rawReq); err != nil {
			t.Fatalf("write raw request: %v", err)
		}
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatalf("read raw response: %v", err)
		}
		defer resp.Body.Close()
		bodyBytes, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatalf("read raw body: %v", err)
		}
		return resp.StatusCode, resp.Header, string(bodyBytes)
	}

	t.Run("raw_tcp_chunked_empty_body_no_content_type_allowed", func(t *testing.T) {
		rawReq := fmt.Sprintf("POST %s HTTP/1.1\r\nHost: %s\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n",
			startPath, srv.Listener.Addr().String())
		status, headers, body := sendRaw(t, rawReq)
		assertSSOStarted(t, status, headers, body)
	})

	t.Run("raw_tcp_chunked_nonempty_body_no_content_type_rejected_415", func(t *testing.T) {
		rawReq := fmt.Sprintf("POST %s HTTP/1.1\r\nHost: %s\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n",
			startPath, srv.Listener.Addr().String())
		status, headers, body := sendRaw(t, rawReq)
		assert415(t, status, headers, body)
	})

	// 3. Non-empty body without Content-Type (JSON, whitespace, forged ContentLength == 0) MUST return 415.
	for _, tc := range []struct {
		name          string
		body          string
		contentLength int64
	}{
		{"json_body_no_ct", `{"redirect_uri":"http://teamhub.local:8080/v0/enterprise/sso/corp-idp/callback"}`, -1},
		{"single_space_no_ct", " ", 1},
		{"forged_zero_content_length_with_body", `{}`, 0},
	} {
		t.Run("reject_nonempty_no_ct_"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, startPath, strings.NewReader(tc.body))
			req.ContentLength = tc.contentLength
			rec := httptest.NewRecorder()
			h.engine.ServeHTTP(rec, req)
			assert415(t, rec.Code, rec.Header(), rec.Body.String())
		})
	}

	// 4. Body read error without Content-Type fails closed with 400.
	t.Run("reject_body_read_error_no_ct", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, startPath, nil)
		req.Body = failingReadCloser{err: errors.New("broken stream")}
		req.ContentLength = -1
		rec := httptest.NewRecorder()
		h.engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("broken body status=%d want 400 (body=%s)", rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Set-Cookie") != "" {
			t.Fatalf("broken body request unexpectedly set cookie: %q", rec.Header().Get("Set-Cookie"))
		}
	})

	// 5. Empty body without Content-Type with adversarial Origins MUST fail closed at cors() with 403.
	for _, tc := range []struct {
		name    string
		origins []string
	}{
		{"untrusted_origin", []string{"https://evil.example.org"}},
		{"null_origin", []string{"null"}},
		{"blank_origin", []string{""}},
		{"whitespace_origin", []string{"   "}},
		{"dup_blank_and_evil", []string{"", "https://evil.example.org"}},
		{"dup_allowed_and_evil", []string{allowedOrigin, "https://evil.example.org"}},
	} {
		t.Run("reject_empty_body_bad_origin_"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, startPath, nil)
			req.Header["Origin"] = tc.origins
			rec := httptest.NewRecorder()
			h.engine.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("origins=%q status=%d want 403 (body=%s)", tc.origins, rec.Code, rec.Body.String())
			}
			if rec.Header().Get("Set-Cookie") != "" {
				t.Fatalf("403 request unexpectedly set cookie: %q", rec.Header().Get("Set-Cookie"))
			}
		})
	}

	// 6. Empty body with present non-JSON/blank/duplicate Content-Type MUST return 415.
	for _, tc := range []struct {
		name   string
		values []string
	}{
		{"text_plain", []string{"text/plain"}},
		{"form_urlencoded", []string{"application/x-www-form-urlencoded"}},
		{"multipart_form", []string{"multipart/form-data; boundary=abc"}},
		{"blank_ct", []string{""}},
		{"whitespace_ct", []string{"   "}},
		{"duplicate_ct", []string{"application/json", "text/plain"}},
	} {
		t.Run("reject_empty_body_nonjson_ct_"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, startPath, nil)
			req.Header["Content-Type"] = tc.values
			rec := httptest.NewRecorder()
			h.engine.ServeHTTP(rec, req)
			assert415(t, rec.Code, rec.Header(), rec.Body.String())
		})
	}

	// 7. Empty body + application/json and valid JSON body + application/json; charset=utf-8 succeed.
	for _, tc := range []struct {
		name string
		ct   string
		body io.Reader
	}{
		{"empty_body_json_ct", "application/json", nil},
		{"json_body_json_utf8_ct", "application/json; charset=utf-8", strings.NewReader(`{}`)},
	} {
		t.Run("allow_"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, startPath, tc.body)
			req.Header.Set("Content-Type", tc.ct)
			req.Header.Set("Origin", allowedOrigin)
			rec := httptest.NewRecorder()
			h.engine.ServeHTTP(rec, req)
			assertSSOStarted(t, rec.Code, rec.Header(), rec.Body.String())
		})
	}
}
