package app

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"golang.org/x/net/html/charset"
)

func TestDocumentPreviewAllowsPresentationInsideOpaqueSandbox(t *testing.T) {
	t.Parallel()
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	writeDocumentPreviewHeaders(context, immutableObjectContent{
		filename: "page.html", mediaType: "text/html", sha256: strings.Repeat("a", 64), sizeBytes: 42,
	})
	csp := response.Header().Get("Content-Security-Policy")
	for _, directive := range []string{
		"sandbox allow-scripts", "script-src 'self' 'unsafe-inline'",
		"style-src 'self' 'unsafe-inline' https:",
		"font-src 'self' data: https:", "connect-src 'self'", "frame-src 'none'",
		"frame-ancestors 'self'",
	} {
		if !strings.Contains(csp, directive) {
			t.Fatalf("missing %q in preview CSP: %s", directive, csp)
		}
	}
	if strings.Contains(csp, "frame-ancestors 'none'") || strings.Contains(csp, "*") {
		t.Fatalf("unconfigured non-isolated preview CSP must allow 'self' without wildcard: %s", csp)
	}
	if xfo := response.Header().Get("X-Frame-Options"); xfo != "" {
		t.Fatalf("non-isolated preview must not emit X-Frame-Options=%q", xfo)
	}
	if strings.Contains(csp, "allow-same-origin") {
		t.Fatal("HTML preview must retain an opaque origin even when opened directly")
	}
}

func TestDocumentPreviewDecodesUTF8HTMLFragment(t *testing.T) {
	t.Parallel()
	// Generated fragments can put more than 1024 bytes of CSS before the first non-ASCII text.
	fragment := "<style>" + strings.Repeat(" ", 1100) + "</style><div>Café déjà vu → Größe 🧭</div>"
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	writeDocumentPreviewHeaders(context, immutableObjectContent{
		filename: "visual-fragment.html", mediaType: "text/html", sha256: strings.Repeat("a", 64), sizeBytes: int64(len(fragment)),
	})
	if _, err := response.WriteString(fragment); err != nil {
		t.Fatal(err)
	}
	reader, err := charset.NewReader(response.Body, response.Header().Get("Content-Type"))
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if string(decoded) != fragment {
		t.Fatalf("HTML preview decoded as %q, want %q", decoded, fragment)
	}
}

func TestDocumentPreviewContentType(t *testing.T) {
	t.Parallel()
	for _, test := range []struct{ name, mediaType, want string }{
		{"HTML defaults to UTF-8", "text/html", "text/html; charset=utf-8"},
		{"HTML parameters retained", "Text/HTML; profile=preview", "text/html; charset=utf-8; profile=preview"},
		{"explicit charset retained", "text/html; charset=gbk", "text/html; charset=gbk"},
		{"image unchanged", "image/png", "image/png"},
		{"CSS unchanged", "text/css", "text/css"},
		{"invalid media type unchanged", "text/html; broken", "text/html; broken"},
	} {
		t.Run(test.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			context, _ := gin.CreateTestContext(response)
			writeDocumentPreviewHeaders(context, immutableObjectContent{filename: "file", mediaType: test.mediaType})
			if got := response.Header().Get("Content-Type"); got != test.want {
				t.Fatalf("Content-Type = %q, want %q", got, test.want)
			}
		})
	}
}

func TestDocumentPreviewGenericHTMLContentType(t *testing.T) {
	t.Parallel()
	for _, test := range []struct{ filename, mediaType, want string }{
		{"index.html", "application/octet-stream", "text/html; charset=utf-8"},
		{"INDEX.HTM", "application/octet-stream", "text/html; charset=utf-8"},
		{"index.html", "application/octet-stream; charset=gbk", "text/html; charset=gbk"},
		{"index.html", "text/plain", "text/plain"},
		{"notes.txt", "application/octet-stream", "application/octet-stream"},
	} {
		t.Run(test.filename+test.mediaType, func(t *testing.T) {
			response := httptest.NewRecorder()
			context, _ := gin.CreateTestContext(response)
			writeDocumentPreviewHeaders(context, immutableObjectContent{filename: test.filename, mediaType: test.mediaType})
			if got := response.Header().Get("Content-Type"); got != test.want {
				t.Fatalf("Content-Type=%q want=%q", got, test.want)
			}
			if response.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatal("preview must retain nosniff")
			}
		})
	}
}

func TestPreviewLinkTTLByInstallationMode(t *testing.T) {
	t.Parallel()
	const maxBrowserTimeout = 2_147_483_647 * time.Millisecond

	remote := config.Config{}
	if got := previewLinkTTL(remote); got != document.PreviewLinkTTL || got >= maxBrowserTimeout {
		t.Fatalf("remote previewLinkTTL() = %v, want %v (< %v)", got, document.PreviewLinkTTL, maxBrowserTimeout)
	}

	local := config.Config{LocalIdentityKey: "local-test-key"}
	if got := previewLinkTTL(local); got != document.LocalPreviewLinkTTL || got >= maxBrowserTimeout {
		t.Fatalf("local previewLinkTTL() = %v, want %v (< %v)", got, document.LocalPreviewLinkTTL, maxBrowserTimeout)
	}
}

func TestDocumentPreviewIsolatedHeadersRelaxSandboxAndRetainSafeGuards(t *testing.T) {
	t.Parallel()
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	writeIsolatedDocumentPreviewHeaders(context, immutableObjectContent{
		filename: "app.html", mediaType: "text/html", sha256: strings.Repeat("b", 64), sizeBytes: 128,
	})
	if _, err := response.WriteString("<!doctype html><html><body>ok</body></html>"); err != nil {
		t.Fatal(err)
	}
	csp := response.Header().Get("Content-Security-Policy")
	if strings.Contains(csp, "sandbox") || strings.Contains(csp, "script-src 'none'") {
		t.Fatalf("isolated preview must not apply sandbox or script-src 'none', got %q", csp)
	}
	for _, directive := range []string{
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	} {
		if !strings.Contains(csp, directive) {
			t.Fatalf("isolated preview CSP missing %q: %q", directive, csp)
		}
	}
	pp := response.Header().Get("Permissions-Policy")
	for _, directive := range []string{
		"camera=()", "microphone=()", "geolocation=()",
		"display-capture=()", "payment=()", "usb=()",
		"bluetooth=()", "interest-cohort=()",
	} {
		if !strings.Contains(pp, directive) {
			t.Fatalf("isolated preview Permissions-Policy missing %q: %q", directive, pp)
		}
	}
	for header, want := range map[string]string{
		"Content-Type":                 "text/html; charset=utf-8",
		"Referrer-Policy":              "no-referrer",
		"X-Content-Type-Options":       "nosniff",
		"Cache-Control":                "private, no-store",
		"Cross-Origin-Opener-Policy":   "same-origin",
		"Cross-Origin-Resource-Policy": "cross-origin",
		"Access-Control-Allow-Origin":  "null",
	} {
		if got := response.Header().Get(header); got != want {
			t.Fatalf("%s = %q, want %q", header, got, want)
		}
	}
	if body := response.Body.String(); !strings.Contains(body, "<body>ok</body>") {
		t.Fatalf("isolated HTML preview body corrupted: %q", body)
	}
}

func TestDedicatedListenerIsolatedPreviewHostGuard(t *testing.T) {
	dedicated := &App{cfg: config.ForTest(func(c *config.Config) {
		c.PublicWebURL = "http://localhost:3000"
		c.DocumentPreviewHTTPAddress = "127.0.0.1:41234"
		c.DocumentPreviewPublicOrigin = "http://127.0.0.1:41234"
	})}

	reqExact := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41234/v0/document-previews/tok/index.html", nil)
	if !dedicated.dedicatedListenerServesIsolatedPreview(reqExact) {
		t.Fatal("dedicated preview listener should relax headers when Host matches DocumentPreviewPublicOrigin")
	}
	reqLocalhostAlias := httptest.NewRequest(http.MethodGet, "http://localhost:41234/v0/document-previews/tok/index.html", nil)
	if dedicated.dedicatedListenerServesIsolatedPreview(reqLocalhostAlias) {
		t.Fatal("dedicated preview listener must fail closed on hostname aliases like localhost:<preview-port>")
	}
	reqWrongPort := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41235/v0/document-previews/tok/index.html", nil)
	if dedicated.dedicatedListenerServesIsolatedPreview(reqWrongPort) {
		t.Fatal("dedicated preview listener must fail closed on mismatched port")
	}

	remote := &App{cfg: config.ForTest(func(c *config.Config) {
		c.PublicWebURL = "https://app.example.test"
		c.DocumentPreviewHTTPAddress = "127.0.0.1:41234"
		c.DocumentPreviewPublicOrigin = "https://preview.example-usercontent.test"
	})}
	reqPreviewHost := httptest.NewRequest(http.MethodGet, "https://preview.example-usercontent.test/v0/document-previews/tok/index.html", nil)
	if !remote.dedicatedListenerServesIsolatedPreview(reqPreviewHost) {
		t.Fatal("dedicated preview listener should accept matching remote preview host")
	}
	reqPreviewDefaultPort := httptest.NewRequest(http.MethodGet, "https://preview.example-usercontent.test:443/v0/document-previews/tok/index.html", nil)
	if !remote.dedicatedListenerServesIsolatedPreview(reqPreviewDefaultPort) {
		t.Fatal("dedicated preview listener should match explicit :443 against https default port")
	}

	// Explicit default ports in DocumentPreviewPublicOrigin (:443 / :80) must
	// also match browser Host headers omitting the default port (both directions).
	remoteExplicitHTTPS := &App{cfg: config.ForTest(func(c *config.Config) {
		c.PublicWebURL = "https://app.example.test"
		c.DocumentPreviewHTTPAddress = "127.0.0.1:41234"
		c.DocumentPreviewPublicOrigin = "https://preview.example-usercontent.test:443"
	})}
	if !remoteExplicitHTTPS.dedicatedListenerServesIsolatedPreview(reqPreviewHost) {
		t.Fatal("dedicated preview listener should match bare HTTPS Host against configured :443")
	}
	remoteExplicitHTTP := &App{cfg: config.ForTest(func(c *config.Config) {
		c.PublicWebURL = "http://app.example.test"
		c.DocumentPreviewHTTPAddress = "127.0.0.1:41234"
		c.DocumentPreviewPublicOrigin = "http://preview.example-usercontent.test:80"
	})}
	reqHTTPBare := httptest.NewRequest(http.MethodGet, "http://preview.example-usercontent.test/v0/document-previews/tok/index.html", nil)
	reqHTTPPort80 := httptest.NewRequest(http.MethodGet, "http://preview.example-usercontent.test:80/v0/document-previews/tok/index.html", nil)
	if !remoteExplicitHTTP.dedicatedListenerServesIsolatedPreview(reqHTTPBare) ||
		!remoteExplicitHTTP.dedicatedListenerServesIsolatedPreview(reqHTTPPort80) {
		t.Fatal("dedicated preview listener should match HTTP :80 and bare Host in both directions")
	}
	remoteImplicitHTTP := &App{cfg: config.ForTest(func(c *config.Config) {
		c.PublicWebURL = "http://app.example.test"
		c.DocumentPreviewHTTPAddress = "127.0.0.1:41234"
		c.DocumentPreviewPublicOrigin = "http://preview.example-usercontent.test"
	})}
	if !remoteImplicitHTTP.dedicatedListenerServesIsolatedPreview(reqHTTPPort80) {
		t.Fatal("dedicated preview listener should match Host :80 against bare HTTP preview origin")
	}
	reqWebHost := httptest.NewRequest(http.MethodGet, "https://app.example.test/v0/document-previews/tok/index.html", nil)
	if remote.dedicatedListenerServesIsolatedPreview(reqWebHost) {
		t.Fatal("dedicated preview listener must fail closed when Host is the main Web host")
	}

	unisolated := &App{cfg: config.ForTest(func(c *config.Config) {
		c.PublicWebURL = "http://localhost:3000"
		c.DocumentPreviewPublicOrigin = "http://localhost:3000"
	})}
	reqSameOrigin := httptest.NewRequest(http.MethodGet, "http://localhost:3000/v0/document-previews/tok/index.html", nil)
	if unisolated.dedicatedListenerServesIsolatedPreview(reqSameOrigin) {
		t.Fatal("unisolated preview origin must fail closed to sandbox")
	}

	// Trailing-dot, multi-dot, whitespace-padded, and control-char Host headers
	// must all fail closed to sandbox CSP.
	for _, trailingHost := range []string{
		"preview.example-usercontent.test.",
		"preview.example-usercontent.test.:443",
		"preview.example-usercontent.test..",
		"preview.example-usercontent.test. :443",
		"preview.example-usercontent.test . :443",
		" preview.example-usercontent.test.:443",
		" preview.example-usercontent.test:443",
		"preview.example-usercontent.test:443 ",
		"preview.example-usercontent.test\t:443",
	} {
		req := httptest.NewRequest(http.MethodGet, "https://preview.example-usercontent.test/v0/document-previews/tok/index.html", nil)
		req.Host = trailingHost
		if remote.dedicatedListenerServesIsolatedPreview(req) {
			t.Fatalf("dedicated preview listener must fail closed on malformed Host %q", trailingHost)
		}
	}

	// Preview origin colliding with CORSAllowedOrigins host (default local dev
	// 127.0.0.1:3000 + 127.0.0.1:41234) or sharing same-site eTLD+1 subdomain
	// must fail closed to sandboxed CSP.
	corsColliding := &App{cfg: config.ForTest(func(c *config.Config) {
		c.PublicWebURL = "http://localhost:3000"
		c.CORSAllowedOrigins = []string{"http://localhost:3000", "http://127.0.0.1:3000"}
		c.DocumentPreviewHTTPAddress = "127.0.0.1:41234"
		c.DocumentPreviewPublicOrigin = "http://127.0.0.1:41234"
	})}
	if corsColliding.dedicatedListenerServesIsolatedPreview(reqExact) {
		t.Fatal("dedicated preview listener must fail closed when preview host collides with CORSAllowedOrigins")
	}

	sameSiteSubdomain := &App{cfg: config.ForTest(func(c *config.Config) {
		c.PublicWebURL = "https://app.example.com"
		c.CORSAllowedOrigins = []string{"https://app.example.com"}
		c.DocumentPreviewHTTPAddress = "127.0.0.1:41234"
		c.DocumentPreviewPublicOrigin = "https://preview.example.com"
	})}
	reqSameSiteSubdomain := httptest.NewRequest(http.MethodGet, "https://preview.example.com/v0/document-previews/tok/index.html", nil)
	if sameSiteSubdomain.dedicatedListenerServesIsolatedPreview(reqSameSiteSubdomain) {
		t.Fatal("dedicated preview listener must fail closed when preview origin shares eTLD+1 with PublicWebURL")
	}
	fallbackRec := httptest.NewRecorder()
	fallbackCtx, _ := gin.CreateTestContext(fallbackRec)
	writeDocumentPreviewHeadersForMode(fallbackCtx, immutableObjectContent{
		filename: "index.html", mediaType: "text/html", sha256: strings.Repeat("c", 64), sizeBytes: 16,
	}, sameSiteSubdomain.dedicatedListenerServesIsolatedPreview(reqSameSiteSubdomain))
	if csp := fallbackRec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox allow-scripts;") {
		t.Fatalf("non-isolated fallback missing sandbox CSP: %q", csp)
	}
	if got := fallbackRec.Header().Get("Cross-Origin-Opener-Policy"); got != "same-origin" {
		t.Fatalf("non-isolated fallback Cross-Origin-Opener-Policy = %q, want same-origin", got)
	}
	if got := fallbackRec.Header().Get("Permissions-Policy"); !strings.Contains(got, "camera=()") {
		t.Fatalf("non-isolated fallback Permissions-Policy = %q, want camera=()", got)
	}
}

func TestDocumentPreviewRoutesExposeOnlyReadOnlyPreviewAndHealth(t *testing.T) {
	a := &App{
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		cfg: config.ForTest(func(c *config.Config) {
			c.PublicWebURL = "http://localhost:3000"
			c.DocumentPreviewHTTPAddress = "127.0.0.1:41234"
			c.DocumentPreviewPublicOrigin = "http://127.0.0.1:41234"
		})}
	engine := a.documentPreviewRoutes()

	for _, tc := range []struct {
		method string
		path   string
		status int
	}{
		{http.MethodGet, "/healthz", http.StatusOK},
		{http.MethodHead, "/healthz", http.StatusOK},
		{http.MethodGet, "/v0/session", http.StatusNotFound},
		{http.MethodPost, "/v0/auth/login", http.StatusNotFound},
		{http.MethodGet, "/v0/rooms", http.StatusNotFound},
		{http.MethodGet, "/readyz", http.StatusNotFound},
		{http.MethodPost, "/v0/document-previews/tok/index.html", http.StatusNotFound},
		{http.MethodGet, "/v0/document-previews/tok/index.html", http.StatusNotFound},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != tc.status {
			t.Fatalf("%s %s status=%d want=%d", tc.method, tc.path, rec.Code, tc.status)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Fatalf("%s %s unexpectedly set Access-Control-Allow-Origin=%q", tc.method, tc.path, got)
		}
		if tc.method == http.MethodGet && tc.path == "/healthz" {
			if body := strings.TrimSpace(rec.Body.String()); body != `{"status":"ok"}` {
				t.Fatalf("GET /healthz body=%q want=%q", body, `{"status":"ok"}`)
			}
		}
	}
}

func TestDocumentPreviewCSPEmitsDefenseInDepthAndFrameAncestorsAcrossMediaTypes(t *testing.T) {
	t.Parallel()

	configuredApp := &App{cfg: config.ForTest(func(c *config.Config) {
		c.PublicWebURL = "https://app.example.com"
		c.CORSAllowedOrigins = []string{
			"https://app.example.com",
			"https://preview.other-domain.net",
			"*",
		}
		c.DocumentPreviewPublicOrigin = "https://preview.other-domain.net"
	})}

	mediaCases := []struct {
		filename  string
		mediaType string
	}{
		{"index.html", "text/html"},
		{"evil.svg", "image/svg+xml"},
		{"evil.xhtml", "application/xhtml+xml"},
		{"evil.xml", "application/xml"},
		{"evil.htm", "application/octet-stream"},
	}

	for _, tc := range mediaCases {
		t.Run("isolated_"+tc.filename, func(t *testing.T) {
			rec := httptest.NewRecorder()
			ctx, _ := gin.CreateTestContext(rec)
			configuredApp.writeIsolatedDocumentPreviewHeaders(ctx, immutableObjectContent{
				filename: tc.filename, mediaType: tc.mediaType, sha256: strings.Repeat("d", 64), sizeBytes: 64,
			})
			csp := rec.Header().Get("Content-Security-Policy")
			want := "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors https://app.example.com"
			if csp != want {
				t.Fatalf("isolated CSP for %s = %q, want %q", tc.filename, csp, want)
			}
			if strings.Contains(csp, "'self'") || strings.Contains(csp, "preview.other-domain.net") || strings.Contains(csp, "*") || strings.Contains(csp, "script-src 'none'") {
				t.Fatalf("isolated CSP leaked disallowed token: %q", csp)
			}
		})

		t.Run("non_isolated_"+tc.filename, func(t *testing.T) {
			rec := httptest.NewRecorder()
			ctx, _ := gin.CreateTestContext(rec)
			configuredApp.writeDocumentPreviewHeaders(ctx, immutableObjectContent{
				filename: tc.filename, mediaType: tc.mediaType, sha256: strings.Repeat("e", 64), sizeBytes: 64,
			})
			csp := rec.Header().Get("Content-Security-Policy")
			for _, required := range []string{
				"sandbox allow-scripts;",
				"object-src 'none';",
				"base-uri 'none';",
				"form-action 'none';",
				"frame-src 'none';",
				"frame-ancestors 'self' https://app.example.com",
			} {
				if !strings.Contains(csp, required) {
					t.Fatalf("non-isolated CSP for %s missing %q: %q", tc.filename, required, csp)
				}
			}
			if strings.Contains(csp, "preview.other-domain.net") || strings.Contains(csp, "*") {
				t.Fatalf("non-isolated CSP leaked disallowed token: %q", csp)
			}
			if xfo := rec.Header().Get("X-Frame-Options"); xfo != "" {
				t.Fatalf("non-isolated preview unexpectedly emitted X-Frame-Options=%q", xfo)
			}
		})
	}

	// Unconfigured app emits frame-ancestors 'none' (never 'self') for isolated
	// previews and frame-ancestors 'self' (never 'none' or '*') for non-isolated
	// previews so same-origin framing works behind local or reverse proxies.
	unconfiguredApp := &App{}
	t.Run("unconfigured_isolated_uses_none", func(t *testing.T) {
		rec := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(rec)
		unconfiguredApp.writeDocumentPreviewHeadersForMode(ctx, immutableObjectContent{
			filename: "index.html", mediaType: "text/html", sha256: strings.Repeat("f", 64), sizeBytes: 16,
		}, true)
		csp := rec.Header().Get("Content-Security-Policy")
		want := "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
		if csp != want {
			t.Fatalf("unconfigured isolated CSP=%q want %q", csp, want)
		}
		if strings.Contains(csp, "'self'") || strings.Contains(csp, "*") {
			t.Fatalf("unconfigured isolated CSP must never allow 'self' or '*': %q", csp)
		}
	})

	t.Run("unconfigured_non_isolated_uses_self", func(t *testing.T) {
		rec := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(rec)
		unconfiguredApp.writeDocumentPreviewHeadersForMode(ctx, immutableObjectContent{
			filename: "index.html", mediaType: "text/html", sha256: strings.Repeat("f", 64), sizeBytes: 16,
		}, false)
		csp := rec.Header().Get("Content-Security-Policy")
		if !strings.Contains(csp, "sandbox allow-scripts;") || !strings.HasSuffix(csp, "; frame-ancestors 'self'") {
			t.Fatalf("unconfigured non-isolated CSP=%q want sandbox allow-scripts and suffix ; frame-ancestors 'self'", csp)
		}
		if strings.Contains(csp, "frame-ancestors 'none'") || strings.Contains(csp, "*") {
			t.Fatalf("unconfigured non-isolated CSP must not emit frame-ancestors 'none' or '*': %q", csp)
		}
		if xfo := rec.Header().Get("X-Frame-Options"); xfo != "" {
			t.Fatalf("unconfigured non-isolated preview unexpectedly emitted X-Frame-Options=%q", xfo)
		}
	})

	// Multi-origin CORSAllowedOrigins deduplicates cleanly while keeping 'self'
	// on non-isolated previews and omitting 'self' on isolated previews.
	multiOriginApp := &App{cfg: config.ForTest(func(c *config.Config) {
		c.PublicWebURL = "http://127.0.0.1:3008"
		c.CORSAllowedOrigins = []string{
			"http://127.0.0.1:3008",
			"http://localhost:3008",
			"http://127.0.0.1:8089",
		}
		c.DocumentPreviewPublicOrigin = "http://127.0.0.1:8089"
	})}
	t.Run("multi_origin_non_isolated_and_isolated", func(t *testing.T) {
		nonIsoRec := httptest.NewRecorder()
		nonIsoCtx, _ := gin.CreateTestContext(nonIsoRec)
		multiOriginApp.writeDocumentPreviewHeaders(nonIsoCtx, immutableObjectContent{
			filename: "index.html", mediaType: "text/html", sha256: strings.Repeat("1", 64), sizeBytes: 16,
		})
		nonIsoCSP := nonIsoRec.Header().Get("Content-Security-Policy")
		wantSuffix := "; frame-ancestors 'self' http://127.0.0.1:3008 http://localhost:3008"
		if !strings.HasSuffix(nonIsoCSP, wantSuffix) {
			t.Fatalf("non-isolated multi-origin CSP=%q want suffix %q", nonIsoCSP, wantSuffix)
		}
		if strings.Contains(nonIsoCSP, "127.0.0.1:8089") {
			t.Fatalf("non-isolated multi-origin CSP leaked preview origin: %q", nonIsoCSP)
		}

		isoRec := httptest.NewRecorder()
		isoCtx, _ := gin.CreateTestContext(isoRec)
		multiOriginApp.writeIsolatedDocumentPreviewHeaders(isoCtx, immutableObjectContent{
			filename: "index.html", mediaType: "text/html", sha256: strings.Repeat("2", 64), sizeBytes: 16,
		})
		isoCSP := isoRec.Header().Get("Content-Security-Policy")
		wantIso := "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors http://127.0.0.1:3008 http://localhost:3008"
		if isoCSP != wantIso {
			t.Fatalf("isolated multi-origin CSP=%q want %q", isoCSP, wantIso)
		}
	})
}
