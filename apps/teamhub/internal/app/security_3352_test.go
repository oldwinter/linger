package app

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func sendRawHTTP3352(t *testing.T, addr, rawReq string) (int, http.Header, string) {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dial %s: %v", addr, err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := io.WriteString(conn, rawReq); err != nil {
		t.Fatalf("write raw request: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("read raw response: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response body: %v", err)
	}
	return resp.StatusCode, resp.Header, string(body)
}

func TestLeadingZeroPortBypassRejectedAcrossCORSWSPreviewAndHostMatching(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.PublicWebURL = "https://app.example.com"
			c.DocumentPreviewPublicOrigin = "https://preview.other-domain.net"
			c.CORSAllowedOrigins = []string{
				"https://app.example.com",
				"https://preview.other-domain.net:0443",
			}
			c.TrustedProxies = []string{"127.0.0.0/8"}
		}),
		logger: slog.New(slog.DiscardHandler),
	}

	// 1. On a cleanly isolated preview config, splitRequestHostPort and
	//    dedicatedListenerServesIsolatedPreview reject leading-zero/malformed
	//    ports while accepting canonical :443.
	cleanIsolated := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.PublicWebURL = "https://app.example.com"
			c.DocumentPreviewPublicOrigin = "https://preview.other-domain.net"
			c.CORSAllowedOrigins = []string{"https://app.example.com"}
			c.TrustedProxies = []string{"127.0.0.0/8"}
		}),
		logger: slog.New(slog.DiscardHandler),
	}
	if !cleanIsolated.cfg.DocumentPreviewOriginIsIsolated() {
		t.Fatal("cleanIsolated expected DocumentPreviewOriginIsIsolated() == true")
	}
	if a.cfg.DocumentPreviewOriginIsIsolated() {
		t.Fatal("config with malformed :0443 in CORSAllowedOrigins must fail closed in DocumentPreviewOriginIsIsolated()")
	}
	for _, badHost := range []string{
		"preview.other-domain.net:0443",
		"preview.other-domain.net:080",
		"preview.other-domain.net:+443",
		"preview.other-domain.net:0",
		"[::1]:03000",
	} {
		if _, _, _, ok := splitRequestHostPort(badHost); ok {
			t.Fatalf("splitRequestHostPort(%q) = ok, want false", badHost)
		}
		req := httptest.NewRequest(http.MethodGet, "https://preview.other-domain.net/v0/document-previews/tok/index.html", nil)
		req.Host = badHost
		if cleanIsolated.dedicatedListenerServesIsolatedPreview(req) {
			t.Fatalf("dedicatedListenerServesIsolatedPreview(Host=%q) = true, want false", badHost)
		}
	}

	// 2. Raw TCP POST /v0/auth/logout with Host & Origin :0443 + trusted X-Forwarded-Proto: https -> 403, hits=0.
	var logoutHits atomic.Int32
	engine := gin.New()
	engine.Use(a.requestContext(), a.cors())
	engine.POST("/v0/auth/logout", func(c *gin.Context) {
		logoutHits.Add(1)
		c.Status(http.StatusNoContent)
	})
	engine.GET("/v0/session", func(c *gin.Context) {
		c.Status(http.StatusOK)
	})
	srv := httptest.NewServer(engine)
	defer srv.Close()

	rawLogout := fmt.Sprintf(
		"POST /v0/auth/logout HTTP/1.1\r\nHost: preview.other-domain.net:0443\r\nOrigin: https://preview.other-domain.net:0443\r\nX-Forwarded-Proto: https\r\nCookie: %s=session-token\r\nConnection: close\r\n\r\n",
		a.cfg.CookieName,
	)
	status, hdrs, body := sendRawHTTP3352(t, srv.Listener.Addr().String(), rawLogout)
	if status != http.StatusForbidden {
		t.Fatalf("POST /v0/auth/logout with :0443 status=%d want 403 (body=%s)", status, body)
	}
	if logoutHits.Load() != 0 {
		t.Fatalf("POST /v0/auth/logout with :0443 executed handler (%d hits)", logoutHits.Load())
	}
	if hdrs.Get("Access-Control-Allow-Origin") != "" || hdrs.Get("Access-Control-Allow-Credentials") != "" {
		t.Fatalf("POST /v0/auth/logout leaked CORS headers: ACAO=%q ACAC=%q",
			hdrs.Get("Access-Control-Allow-Origin"), hdrs.Get("Access-Control-Allow-Credentials"))
	}

	// 3. allowHerdrCoreWSOrigin rejects leading-zero port even when Host matches and X-Forwarded-Proto is trusted.
	wsReq := httptest.NewRequest(http.MethodGet, "http://preview.other-domain.net:0443/api/v1/computers/c1/herdr-core/attach", nil)
	wsReq.Host = "preview.other-domain.net:0443"
	wsReq.RemoteAddr = "127.0.0.1:44321"
	wsReq.Header.Set("Origin", "https://preview.other-domain.net:0443")
	wsReq.Header.Set("X-Forwarded-Proto", "https")
	if a.allowHerdrCoreWSOrigin(wsReq) {
		t.Fatal("allowHerdrCoreWSOrigin accepted leading-zero port :0443")
	}

	// 4. GET /v0/session emits ZERO ACAO/ACAC for :0443 even if misconfigured in CORSAllowedOrigins.
	rawSession := "GET /v0/session HTTP/1.1\r\nHost: app.example.com\r\nOrigin: https://preview.other-domain.net:0443\r\nConnection: close\r\n\r\n"
	sessStatus, sessHdrs, _ := sendRawHTTP3352(t, srv.Listener.Addr().String(), rawSession)
	if sessStatus != http.StatusOK {
		t.Fatalf("GET /v0/session status=%d want 200", sessStatus)
	}
	if sessHdrs.Get("Access-Control-Allow-Origin") != "" || sessHdrs.Get("Access-Control-Allow-Credentials") != "" {
		t.Fatalf("GET /v0/session with :0443 leaked CORS: ACAO=%q ACAC=%q",
			sessHdrs.Get("Access-Control-Allow-Origin"), sessHdrs.Get("Access-Control-Allow-Credentials"))
	}

	// 5. Isolated preview frame-ancestors excludes the :0443 entry completely.
	ancestors := documentPreviewFrameAncestors(a.cfg, true)
	if ancestors != "https://app.example.com" || strings.Contains(ancestors, "0443") || strings.Contains(ancestors, "preview.other-domain.net") {
		t.Fatalf("documentPreviewFrameAncestors(isolated=true) = %q, want %q", ancestors, "https://app.example.com")
	}

	// 6. Benign canonical ports continue passing across CORS, Host matching, and WS origin checks.
	benignSession := "GET /v0/session HTTP/1.1\r\nHost: app.example.com:443\r\nOrigin: https://app.example.com:443\r\nConnection: close\r\n\r\n"
	bStatus, bHdrs, _ := sendRawHTTP3352(t, srv.Listener.Addr().String(), benignSession)
	if bStatus != http.StatusOK || bHdrs.Get("Access-Control-Allow-Origin") != "https://app.example.com:443" {
		t.Fatalf("benign :443 CORS failed: status=%d ACAO=%q", bStatus, bHdrs.Get("Access-Control-Allow-Origin"))
	}
	benignHostReq := httptest.NewRequest(http.MethodGet, "https://preview.other-domain.net:443/v0/document-previews/tok/index.html", nil)
	benignHostReq.Host = "preview.other-domain.net:443"
	if !cleanIsolated.dedicatedListenerServesIsolatedPreview(benignHostReq) {
		t.Fatal("dedicatedListenerServesIsolatedPreview rejected benign canonical :443")
	}
	if _, ok := canonicalOriginHost("https", "preview.other-domain.net:0443"); ok {
		t.Fatal("canonicalOriginHost accepted leading-zero port :0443")
	}
}

func TestMultiLineXFFAndMappedPeerUnmapPreventRateLimitBypass(t *testing.T) {
	t.Parallel()

	trusted := []netip.Prefix{
		netip.MustParsePrefix("127.0.0.0/8"),
		netip.MustParsePrefix("10.0.0.0/8"),
	}

	// 1. Unit cases: multi-line XFF, IPv4-mapped IPv6 peer, IPv4-mapped IPv6 trusted hop, and 8192-byte cap.
	for _, tc := range []struct {
		name       string
		remoteAddr string
		xffLines   []string
		wantPeer   string
		wantClient string
	}{
		{
			name:       "dual_header_lines_prefers_rightmost_untrusted_hop",
			remoteAddr: "127.0.0.1:12345",
			xffLines:   []string{"198.51.100.1", "203.0.113.9"},
			wantPeer:   "127.0.0.1",
			wantClient: "203.0.113.9",
		},
		{
			name:       "ipv4_mapped_ipv6_peer_unmaps_to_trusted_proxy",
			remoteAddr: "[::ffff:127.0.0.1]:12345",
			xffLines:   []string{"198.51.100.1", "203.0.113.9"},
			wantPeer:   "127.0.0.1",
			wantClient: "203.0.113.9",
		},
		{
			name:       "ipv4_mapped_ipv6_hop_unmaps_and_skips_trusted_proxy",
			remoteAddr: "[::ffff:127.0.0.1]:12345",
			xffLines:   []string{"198.51.100.1, 203.0.113.9", "::ffff:127.0.0.1"},
			wantPeer:   "127.0.0.1",
			wantClient: "203.0.113.9",
		},
		{
			name:       "spoofed_garbage_first_line_cannot_poison_proxy_appended_client_ip",
			remoteAddr: "10.0.0.5:8080",
			xffLines:   []string{"not-an-ip", "203.0.113.9"},
			wantPeer:   "10.0.0.5",
			wantClient: "203.0.113.9",
		},
		{
			name:       "invalid_rightmost_hop_fails_closed_to_peer",
			remoteAddr: "127.0.0.1:12345",
			xffLines:   []string{"198.51.100.1", "bad-hop"},
			wantPeer:   "127.0.0.1",
			wantClient: "127.0.0.1",
		},
		{
			name:       "blank_second_line_fails_closed_to_peer",
			remoteAddr: "127.0.0.1:12345",
			xffLines:   []string{"198.51.100.1", ""},
			wantPeer:   "127.0.0.1",
			wantClient: "127.0.0.1",
		},
		{
			name:       "cumulative_length_over_8192_across_lines_fails_closed_to_peer",
			remoteAddr: "[::ffff:127.0.0.1]:12345",
			xffLines:   []string{strings.Repeat("198.51.100.1, ", 300), strings.Repeat("198.51.100.2, ", 300) + "203.0.113.9"},
			wantPeer:   "127.0.0.1",
			wantClient: "127.0.0.1",
		},
		{
			name:       "thousands_of_empty_lines_exceed_cumulative_cap_and_fail_closed",
			remoteAddr: "127.0.0.1:12345",
			xffLines:   make([]string, 4500),
			wantPeer:   "127.0.0.1",
			wantClient: "127.0.0.1",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/v0/auth/login", nil)
			req.RemoteAddr = tc.remoteAddr
			req.Header["X-Forwarded-For"] = tc.xffLines
			gotPeer, gotClient := clientAddress(req, trusted)
			if gotPeer != tc.wantPeer || gotClient != tc.wantClient {
				t.Fatalf("clientAddress() = (peer=%q, client=%q), want (%q, %q)", gotPeer, gotClient, tc.wantPeer, tc.wantClient)
			}
		})
	}

	// 2. Real raw TCP HTTP/1.1 multi-line X-Forwarded-For rate-limit test.
	// Attacker rotates the spoofed first XFF header line on every attempt while
	// the trusted proxy appends the true client IP (203.0.113.9) as a second line.
	a := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.TrustedProxies = []string{"127.0.0.0/8", "::1/128"}
		}),
		loginFailures: newLoginFailures(),
		logger:        slog.New(slog.DiscardHandler),
	}
	engine := gin.New()
	engine.Use(a.requestContext())
	engine.POST("/test-login", func(c *gin.Context) {
		addr := c.GetString(clientAddressKey)
		if wait := a.loginFailures.retryAfter(addr); wait > 0 {
			writeRetryAfter(c, wait)
			a.writeError(c, http.StatusTooManyRequests, "RATE_LIMITED", "too many failed sign-in attempts; try again later")
			return
		}
		a.loginFailures.fail(addr)
		a.writeError(c, http.StatusUnauthorized, "INVALID_CREDENTIALS", "email or password is incorrect")
	})
	engine.POST("/v0/auth/login", a.login)

	srv := httptest.NewServer(engine)
	defer srv.Close()

	for attempt := 1; attempt <= loginFailureLimit; attempt++ {
		rawReq := fmt.Sprintf(
			"POST /test-login HTTP/1.1\r\nHost: %s\r\nX-Forwarded-For: 198.51.100.%d\r\nX-Forwarded-For: 203.0.113.9\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
			srv.Listener.Addr().String(), attempt,
		)
		status, _, body := sendRawHTTP3352(t, srv.Listener.Addr().String(), rawReq)
		if status != http.StatusUnauthorized {
			t.Fatalf("attempt %d status=%d want 401 (body=%s)", attempt, status, body)
		}
	}

	// Attempt 11 with a brand-new spoofed first XFF line hits 429 on BOTH the
	// stub login path and the real a.login handler.
	for _, ep := range []string{"/test-login", "/v0/auth/login"} {
		payload := `{"identifier":"victim@example.com","password":"wrong-password"}`
		rawReq := fmt.Sprintf(
			"POST %s HTTP/1.1\r\nHost: %s\r\nX-Forwarded-For: 198.51.100.99\r\nX-Forwarded-For: 203.0.113.9\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
			ep, srv.Listener.Addr().String(), len(payload), payload,
		)
		status, hdrs, body := sendRawHTTP3352(t, srv.Listener.Addr().String(), rawReq)
		if status != http.StatusTooManyRequests {
			t.Fatalf("POST %s after %d failures status=%d want 429 (body=%s)", ep, loginFailureLimit, status, body)
		}
		if hdrs.Get("Retry-After") == "" || !strings.Contains(body, `"RATE_LIMITED"`) {
			t.Fatalf("POST %s 429 missing Retry-After or RATE_LIMITED: Retry-After=%q body=%s", ep, hdrs.Get("Retry-After"), body)
		}
	}
}

func TestEnterpriseInvitationAcceptRequiresSingleJSONContentType(t *testing.T) {
	t.Parallel()

	h := newEnterpriseTestHarness(t, true, false)
	h.seedUser("owner", "owner@acme.local", ent.RoleOwner)

	createInvite := func(email string) string {
		t.Helper()
		rec := h.do("owner", http.MethodPost, "/v0/tenants/"+h.tenantID+"/enterprise/members/invitations", map[string]any{
			"email": email,
			"role":  "member",
		})
		if rec.Code != http.StatusCreated {
			t.Fatalf("create invitation (%s): status=%d body=%s", email, rec.Code, rec.Body.String())
		}
		var out struct {
			InviteToken string `json:"invite_token"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out.InviteToken == "" {
			t.Fatalf("decode invite token (%s): err=%v body=%s", email, err, rec.Body.String())
		}
		return out.InviteToken
	}

	token1 := createInvite("invitee1@acme.local")
	payload1 := fmt.Sprintf(`{"invite_token":%q,"display_name":"Invitee One","password":"StrongPassword!123"}`, token1)

	srv := httptest.NewServer(h.engine)
	defer srv.Close()

	// 1. text/plain, form-urlencoded, multipart, missing, blank, and raw TCP duplicate Content-Type MUST return 415
	//    WITHOUT consuming the valid invitation token.
	for _, tc := range []struct {
		name    string
		ctLines []string
	}{
		{"text_plain_utf8", []string{"Content-Type: text/plain; charset=utf-8"}},
		{"form_urlencoded", []string{"Content-Type: application/x-www-form-urlencoded"}},
		{"multipart_form", []string{"Content-Type: multipart/form-data; boundary=abc"}},
		{"missing_ct", nil},
		{"blank_ct", []string{"Content-Type: "}},
		{"raw_tcp_dup_json_then_text_plain", []string{"Content-Type: application/json", "Content-Type: text/plain"}},
		{"raw_tcp_dup_json_twice", []string{"Content-Type: application/json", "Content-Type: application/json"}},
	} {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			var b strings.Builder
			fmt.Fprintf(&b, "POST /v0/enterprise/invitations/accept HTTP/1.1\r\nHost: %s\r\n", srv.Listener.Addr().String())
			for _, line := range tc.ctLines {
				b.WriteString(line + "\r\n")
			}
			fmt.Fprintf(&b, "Content-Length: %d\r\nConnection: close\r\n\r\n%s", len(payload1), payload1)
			status, _, body := sendRawHTTP3352(t, srv.Listener.Addr().String(), b.String())
			if status != http.StatusUnsupportedMediaType {
				t.Fatalf("%s: status=%d want 415 (body=%s)", tc.name, status, body)
			}
			if !strings.Contains(body, `"UNSUPPORTED_MEDIA_TYPE"`) {
				t.Fatalf("%s: unexpected 415 body=%s", tc.name, body)
			}
		})
	}

	// 2. The untouched token1 succeeds with application/json; charset=utf-8, proving AcceptInvitation was never invoked.
	rawAccept1 := fmt.Sprintf(
		"POST /v0/enterprise/invitations/accept HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		srv.Listener.Addr().String(), len(payload1), payload1,
	)
	status1, _, body1 := sendRawHTTP3352(t, srv.Listener.Addr().String(), rawAccept1)
	if status1 != http.StatusOK || !strings.Contains(body1, `"invitee1@acme.local"`) {
		t.Fatalf("valid accept with application/json; charset=utf-8 failed: status=%d body=%s", status1, body1)
	}

	// 3. Plain single application/json also succeeds.
	token2 := createInvite("invitee2@acme.local")
	payload2 := fmt.Sprintf(`{"invite_token":%q,"display_name":"Invitee Two","password":"StrongPassword!456"}`, token2)
	rawAccept2 := fmt.Sprintf(
		"POST /v0/enterprise/invitations/accept HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
		srv.Listener.Addr().String(), len(payload2), payload2,
	)
	status2, _, body2 := sendRawHTTP3352(t, srv.Listener.Addr().String(), rawAccept2)
	if status2 != http.StatusOK || !strings.Contains(body2, `"invitee2@acme.local"`) {
		t.Fatalf("valid accept with application/json failed: status=%d body=%s", status2, body2)
	}
}

func TestSecFetchSiteGuardAndLocalDisplayHardening(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.PublicWebURL = "https://app.example.com"
			c.CORSAllowedOrigins = []string{"https://app.example.com"}
		}),
		logger: slog.New(slog.DiscardHandler),
	}

	var logoutHits atomic.Int32
	engine := gin.New()
	engine.Use(a.requestContext(), a.cors())
	engine.POST("/v0/auth/logout", func(c *gin.Context) {
		logoutHits.Add(1)
		c.Status(http.StatusNoContent)
	})
	engine.GET("/v0/session", func(c *gin.Context) {
		c.Status(http.StatusOK)
	})
	srv := httptest.NewServer(engine)
	defer srv.Close()

	// 1. Cookie-bearing POST /v0/auth/logout omitting Origin + cross-site / duplicate / comma-joined Sec-Fetch-Site -> 403, hits=0.
	for _, tc := range []struct {
		name     string
		sfsLines []string
	}{
		{"lowercase_cross_site", []string{"Sec-Fetch-Site: cross-site"}},
		{"mixed_case_cross_site", []string{"Sec-Fetch-Site: Cross-Site"}},
		{"upper_case_cross_site", []string{"Sec-Fetch-Site: CROSS-SITE"}},
		{"duplicate_same_origin_then_cross_site", []string{"Sec-Fetch-Site: same-origin", "Sec-Fetch-Site: cross-site"}},
		{"duplicate_same_origin_twice", []string{"Sec-Fetch-Site: same-origin", "Sec-Fetch-Site: same-origin"}},
		{"comma_joined_multi_value", []string{"Sec-Fetch-Site: same-origin, cross-site"}},
		{"blank_sec_fetch_site", []string{"Sec-Fetch-Site: "}},
	} {
		t.Run("cors_block_"+tc.name, func(t *testing.T) {
			before := logoutHits.Load()
			var b strings.Builder
			fmt.Fprintf(&b, "POST /v0/auth/logout HTTP/1.1\r\nHost: api.example.com\r\nCookie: %s=session-token\r\n", a.cfg.CookieName)
			for _, line := range tc.sfsLines {
				b.WriteString(line + "\r\n")
			}
			b.WriteString("Connection: close\r\n\r\n")
			status, _, body := sendRawHTTP3352(t, srv.Listener.Addr().String(), b.String())
			if status != http.StatusForbidden {
				t.Fatalf("%s: status=%d want 403 (body=%s)", tc.name, status, body)
			}
			if logoutHits.Load() != before {
				t.Fatalf("%s: handler executed despite blocked Sec-Fetch-Site", tc.name)
			}
			if !strings.Contains(body, `"FORBIDDEN"`) {
				t.Fatalf("%s: unexpected 403 body=%s", tc.name, body)
			}
		})
	}

	// 2. Omitted Origin + same-origin / same-site / none / absent -> allowed;
	//    Allowed configured Origin + Sec-Fetch-Site: cross-site -> STILL allowed!
	for _, tc := range []struct {
		name    string
		origin  string
		sfsLine string
	}{
		{"omitted_origin_same_origin", "", "Sec-Fetch-Site: same-origin"},
		{"omitted_origin_mixed_case_same_origin", "", "Sec-Fetch-Site: Same-Origin"},
		{"omitted_origin_same_site", "", "Sec-Fetch-Site: same-site"},
		{"omitted_origin_none", "", "Sec-Fetch-Site: none"},
		{"omitted_origin_absent_sfs", "", ""},
		{"allowed_origin_with_cross_site_sfs", "https://app.example.com", "Sec-Fetch-Site: cross-site"},
	} {
		t.Run("cors_allow_"+tc.name, func(t *testing.T) {
			before := logoutHits.Load()
			var b strings.Builder
			fmt.Fprintf(&b, "POST /v0/auth/logout HTTP/1.1\r\nHost: api.example.com\r\nCookie: %s=session-token\r\n", a.cfg.CookieName)
			if tc.origin != "" {
				b.WriteString("Origin: " + tc.origin + "\r\n")
			}
			if tc.sfsLine != "" {
				b.WriteString(tc.sfsLine + "\r\n")
			}
			b.WriteString("Connection: close\r\n\r\n")
			status, _, body := sendRawHTTP3352(t, srv.Listener.Addr().String(), b.String())
			if status != http.StatusNoContent || logoutHits.Load() != before+1 {
				t.Fatalf("%s: status=%d hitsDelta=%d want 204/1 (body=%s)", tc.name, status, logoutHits.Load()-before, body)
			}
		})
	}

	// Safe GET request omitting Origin + Sec-Fetch-Site: cross-site stays allowed.
	safeReq := "GET /v0/session HTTP/1.1\r\nHost: api.example.com\r\nSec-Fetch-Site: cross-site\r\nConnection: close\r\n\r\n"
	if status, _, body := sendRawHTTP3352(t, srv.Listener.Addr().String(), safeReq); status != http.StatusOK {
		t.Fatalf("safe GET with Sec-Fetch-Site: cross-site status=%d want 200 (body=%s)", status, body)
	}

	// 3. allowHerdrCoreWSOrigin(): omitted Origin + cross-site/duplicate -> false; same-origin/absent -> true; allowed Origin + cross-site -> true.
	for _, tc := range []struct {
		name   string
		origin string
		sfs    []string
		want   bool
	}{
		{"omitted_origin_cross_site", "", []string{"cross-site"}, false},
		{"omitted_origin_mixed_case_cross_site", "", []string{"Cross-Site"}, false},
		{"omitted_origin_dup_sfs", "", []string{"same-origin", "cross-site"}, false},
		{"omitted_origin_comma_sfs", "", []string{"same-origin, cross-site"}, false},
		{"omitted_origin_blank_sfs", "", []string{""}, false},
		{"omitted_origin_same_origin", "", []string{"same-origin"}, true},
		{"omitted_origin_same_site", "", []string{"same-site"}, true},
		{"omitted_origin_none", "", []string{"none"}, true},
		{"omitted_origin_absent_sfs", "", nil, true},
		{"allowed_origin_cross_site", "https://app.example.com", []string{"cross-site"}, true},
	} {
		t.Run("ws_"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "http://api.example.com/api/v1/computers/c1/herdr-core/attach", nil)
			req.Host = "api.example.com"
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.sfs != nil {
				req.Header["Sec-Fetch-Site"] = tc.sfs
			}
			if got := a.allowHerdrCoreWSOrigin(req); got != tc.want {
				t.Fatalf("allowHerdrCoreWSOrigin(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}

	// 4. Raw TCP GET /v0/local/network-activity hardening: duplicate Sec-Fetch-Site, mixed-case Cross-Site,
	//    comma-joined Sec-Fetch-Site, and trailing-slash Origin -> 403; benign same-origin + valid Origin -> 200.
	localEngine := gin.New()
	localEngine.Use(a.requestContext(), func(c *gin.Context) {
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct-local"}})
		c.Next()
	})
	localEngine.GET("/v0/local/network-activity", a.networkActivity)
	localSrv := httptest.NewServer(localEngine)
	defer localSrv.Close()

	for _, tc := range []struct {
		name    string
		headers []string
		want    int
	}{
		{
			name:    "duplicate_sec_fetch_site_rejected",
			headers: []string{"Sec-Fetch-Site: same-origin", "Sec-Fetch-Site: cross-site"},
			want:    http.StatusForbidden,
		},
		{
			name:    "uppercase_cross_site_rejected",
			headers: []string{"Sec-Fetch-Site: Cross-Site"},
			want:    http.StatusForbidden,
		},
		{
			name:    "comma_joined_sec_fetch_site_rejected",
			headers: []string{"Sec-Fetch-Site: same-origin, cross-site"},
			want:    http.StatusForbidden,
		},
		{
			name:    "trailing_slash_origin_rejected",
			headers: []string{"Origin: http://localhost:3000/"},
			want:    http.StatusForbidden,
		},
		{
			name:    "loopback_origin_with_cross_site_still_rejected",
			headers: []string{"Origin: http://localhost:3000", "Sec-Fetch-Site: cross-site"},
			want:    http.StatusForbidden,
		},
		{
			name:    "benign_same_origin_with_loopback_origin_allowed",
			headers: []string{"Origin: http://localhost:3000", "Sec-Fetch-Site: same-origin"},
			want:    http.StatusOK,
		},
	} {
		t.Run("local_network_activity_"+tc.name, func(t *testing.T) {
			var b strings.Builder
			b.WriteString("GET /v0/local/network-activity HTTP/1.1\r\nHost: localhost:8080\r\n")
			for _, h := range tc.headers {
				b.WriteString(h + "\r\n")
			}
			b.WriteString("Connection: close\r\n\r\n")
			status, _, body := sendRawHTTP3352(t, localSrv.Listener.Addr().String(), b.String())
			if status != tc.want {
				t.Fatalf("%s: status=%d want %d (body=%s)", tc.name, status, tc.want, body)
			}
		})
	}
}

func TestDocumentPreviewStripsAllowCredentialsOnMainAndIsolatedListeners(t *testing.T) {
	t.Parallel()

	a := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.PublicWebURL = "https://app.example.com"
			c.DocumentPreviewPublicOrigin = "https://preview.other-domain.net"
			c.CORSAllowedOrigins = []string{"https://app.example.com"}
		}),
		logger: slog.New(slog.DiscardHandler),
	}

	content := immutableObjectContent{
		filename:  "index.html",
		mediaType: "text/html",
		sha256:    strings.Repeat("a", 64),
		sizeBytes: 11,
	}

	engine := gin.New()
	engine.Use(a.requestContext(), a.cors())
	engine.GET("/v0/document-previews/:token/*previewPath", func(c *gin.Context) {
		a.writeDocumentPreviewHeaders(c, content)
		c.String(http.StatusOK, "<h1>ok</h1>")
	})
	engine.HEAD("/v0/document-previews/:token/*previewPath", func(c *gin.Context) {
		a.writeDocumentPreviewHeaders(c, content)
		c.Status(http.StatusOK)
	})

	for _, method := range []string{http.MethodGet, http.MethodHead} {
		t.Run("main_listener_"+method, func(t *testing.T) {
			req := httptest.NewRequest(method, "/v0/document-previews/tok/index.html", nil)
			req.Header.Set("Origin", "https://app.example.com")
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("%s preview status=%d want 200", method, rec.Code)
			}
			if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "null" {
				t.Fatalf("%s preview Access-Control-Allow-Origin=%q want %q", method, got, "null")
			}
			if got := rec.Header().Get("Access-Control-Allow-Credentials"); got != "" {
				t.Fatalf("%s preview leaked Access-Control-Allow-Credentials=%q", method, got)
			}
			if _, exists := rec.Header()["Access-Control-Allow-Credentials"]; exists {
				t.Fatalf("%s preview retained Access-Control-Allow-Credentials key in header map", method)
			}
		})
	}

	// Verify isolated preview headers also strip any pre-existing Access-Control-Allow-Credentials.
	isoRec := httptest.NewRecorder()
	isoCtx, _ := gin.CreateTestContext(isoRec)
	isoCtx.Header("Access-Control-Allow-Credentials", "true")
	a.writeIsolatedDocumentPreviewHeaders(isoCtx, content)
	if got := isoRec.Header().Get("Access-Control-Allow-Origin"); got != "null" {
		t.Fatalf("isolated preview Access-Control-Allow-Origin=%q want %q", got, "null")
	}
	if got := isoRec.Header().Get("Access-Control-Allow-Credentials"); got != "" {
		t.Fatalf("isolated preview leaked Access-Control-Allow-Credentials=%q", got)
	}
}

func TestIPv4MappedTrustedProxyCIDRMatching(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name       string
		trusted    []string
		remoteAddr string
		xffLines   []string
		wantPeer   string
		wantClient string
	}{
		{
			name:       "mapped_cidr_matches_mapped_peer",
			trusted:    []string{"::ffff:127.0.0.1/128"},
			remoteAddr: "[::ffff:127.0.0.1]:8080",
			xffLines:   []string{"192.0.2.12"},
			wantPeer:   "127.0.0.1",
			wantClient: "192.0.2.12",
		},
		{
			name:       "ipv4_cidr_matches_mapped_peer",
			trusted:    []string{"127.0.0.0/8"},
			remoteAddr: "[::ffff:127.0.0.1]:8080",
			xffLines:   []string{"192.0.2.12"},
			wantPeer:   "127.0.0.1",
			wantClient: "192.0.2.12",
		},
		{
			name:       "mapped_cidr_strips_mapped_hop_in_single_header",
			trusted:    []string{"::ffff:127.0.0.1/128"},
			remoteAddr: "[::ffff:127.0.0.1]:8080",
			xffLines:   []string{"192.0.2.12, ::ffff:127.0.0.1"},
			wantPeer:   "127.0.0.1",
			wantClient: "192.0.2.12",
		},
		{
			name:       "mapped_cidr_strips_mapped_hop_in_dual_headers",
			trusted:    []string{"::ffff:127.0.0.1/128"},
			remoteAddr: "[::ffff:127.0.0.1]:8080",
			xffLines:   []string{"192.0.2.12", "::ffff:127.0.0.1"},
			wantPeer:   "127.0.0.1",
			wantClient: "192.0.2.12",
		},
		{
			name:       "mapped_cidr_matches_plain_ipv4_peer_and_hop",
			trusted:    []string{"::ffff:127.0.0.1/128"},
			remoteAddr: "127.0.0.1:8080",
			xffLines:   []string{"192.0.2.12, 127.0.0.1"},
			wantPeer:   "127.0.0.1",
			wantClient: "192.0.2.12",
		},
		{
			name:       "mapped_untrusted_client_hop_normalizes_on_return",
			trusted:    []string{"::ffff:127.0.0.1/128"},
			remoteAddr: "[::ffff:127.0.0.1]:8080",
			xffLines:   []string{"::ffff:192.0.2.12, ::ffff:127.0.0.1"},
			wantPeer:   "127.0.0.1",
			wantClient: "192.0.2.12",
		},
		{
			name:       "broad_ipv6_default_route_does_not_trust_plain_ipv4_peer",
			trusted:    []string{"::/0"},
			remoteAddr: "192.0.2.50:8080",
			xffLines:   []string{"198.51.100.7"},
			wantPeer:   "192.0.2.50",
			wantClient: "192.0.2.50",
		},
	} {
		t.Run("clientAddress_"+tc.name, func(t *testing.T) {
			prefixes := make([]netip.Prefix, 0, len(tc.trusted))
			for _, cidr := range tc.trusted {
				prefixes = append(prefixes, netip.MustParsePrefix(cidr))
			}
			req := httptest.NewRequest(http.MethodPost, "/v0/auth/login", nil)
			req.RemoteAddr = tc.remoteAddr
			req.Header["X-Forwarded-For"] = tc.xffLines
			gotPeer, gotClient := clientAddress(req, prefixes)
			if gotPeer != tc.wantPeer || gotClient != tc.wantClient {
				t.Fatalf("clientAddress() = (peer=%q, client=%q), want (%q, %q)", gotPeer, gotClient, tc.wantPeer, tc.wantClient)
			}
		})
	}

	// Verify X-Forwarded-Proto trust check honors ::ffff:127.0.0.1/128 and 127.0.0.0/8.
	for _, tc := range []struct {
		name       string
		trusted    []string
		remoteAddr string
		want       bool
	}{
		{"mapped_cidr_mapped_peer", []string{"::ffff:127.0.0.1/128"}, "[::ffff:127.0.0.1]:8080", true},
		{"ipv4_cidr_mapped_peer", []string{"127.0.0.0/8"}, "[::ffff:127.0.0.1]:8080", true},
		{"mapped_cidr_ipv4_peer", []string{"::ffff:127.0.0.1/128"}, "127.0.0.1:8080", true},
		{"mapped_cidr_rejects_other_mapped_peer", []string{"::ffff:127.0.0.1/128"}, "[::ffff:198.51.100.2]:8080", false},
		{"broad_ipv6_rejects_plain_ipv4_peer", []string{"::/0"}, "192.0.2.50:8080", false},
	} {
		t.Run("forwardedProto_"+tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/v0/auth/logout", nil)
			req.Host = "internal.example.net"
			req.RemoteAddr = tc.remoteAddr
			req.Header.Set("X-Forwarded-Proto", "https")
			if got := isTrustedProxyRequest(req, tc.trusted); got != tc.want {
				t.Fatalf("isTrustedProxyRequest(%q, %v) = %v, want %v", tc.remoteAddr, tc.trusted, got, tc.want)
			}
			if got := originMatchesRequestAuthority(req, "https://internal.example.net", tc.trusted); got != tc.want {
				t.Fatalf("originMatchesRequestAuthority(%q, %v) = %v, want %v", tc.remoteAddr, tc.trusted, got, tc.want)
			}
		})
	}
}

func TestCanonicalOriginHostRejectsPortWhitespaceAndLeadingZeros(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name   string
		scheme string
		host   string
	}{
		{"trailing_space_port", "http", "localhost:80 "},
		{"space_before_port", "http", "localhost: 80"},
		{"leading_space_host", "http", " localhost:80"},
		{"trailing_space_https_port", "https", "preview.other-domain.net:443 "},
		{"leading_zero_port", "http", "localhost:080"},
		{"trailing_tab_port", "http", "localhost:80\t"},
		{"unicode_nbsp_port", "http", "localhost:80\u00a0"},
		{"control_char_port", "http", "localhost:80\r"},
		{"ipv6_trailing_space_port", "http", "[::1]:80 "},
	} {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			if got, ok := canonicalOriginHost(tc.scheme, tc.host); ok || got != "" {
				t.Fatalf("canonicalOriginHost(%q, %q) = (%q, %v), want (\"\", false)", tc.scheme, tc.host, got, ok)
			}
		})
	}

	for _, tc := range []struct {
		name   string
		scheme string
		host   string
		want   string
	}{
		{"http_default_port", "http", "localhost:80", "localhost"},
		{"https_default_port", "https", "app.example.com:443", "app.example.com"},
		{"http_non_default_port", "http", "localhost:3000", "localhost:3000"},
		{"ipv6_http_default_port", "http", "[::1]:80", "[::1]"},
	} {
		t.Run("allow_"+tc.name, func(t *testing.T) {
			got, ok := canonicalOriginHost(tc.scheme, tc.host)
			if !ok || got != tc.want {
				t.Fatalf("canonicalOriginHost(%q, %q) = (%q, %v), want (%q, true)", tc.scheme, tc.host, got, ok, tc.want)
			}
		})
	}
}
