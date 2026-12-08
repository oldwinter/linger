package library

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"github.com/oldwinter/linger/mobile/internal/api"
	"pgregory.net/rapid"
)

// Covers commits: 9d60e4d56, b43871516
// Bug classes:
// - library-html-preview-generation-guard (9d60e4d56)
// - library-doc-preview-url-origin-confinement (b43871516)

// --- 9d60e4d56: HTML preview generation guard under -race ---

func TestProperty_LibraryHTMLPreviewGenerationGuard_9d60e4d56(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(2 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		ver := "v0"
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		if len(parts) >= 2 {
			ver = parts[len(parts)-2]
		}
		_ = json.NewEncoder(w).Encode(api.DocumentPreviewSession{
			PreviewURL: "/preview/" + ver,
		})
	}))
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = cl.Close() }()

	rapid.Check(t, func(t *rapid.T) {
		var factoryCalls atomic.Int32
		var createdURLsMu sync.Mutex
		var createdURLs []string

		scr := New(Deps{Client: cl})
		scr.previewWebViewFactory = func(opts mygo.WebViewOptions) (*mygo.WebView, error) {
			factoryCalls.Add(1)
			createdURLsMu.Lock()
			createdURLs = append(createdURLs, opts.URL)
			createdURLsMu.Unlock()
			return nil, nil
		}

		steps := rapid.IntRange(3, 14).Draw(t, "steps")
		closed := false
		for i := 0; i < steps; i++ {
			op := rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("op_%d", i))
			switch op {
			case 0:
				if !closed {
					scr.openHTMLPreview(fmt.Sprintf("v_%d", i))
				}
			case 1:
				scr.closeHTMLPreview()
			case 2:
				time.Sleep(time.Millisecond)
				scr.drainPending()
			case 3:
				if !closed && i >= steps/2 {
					closed = true
					scr.Close()
				}
			}
		}

		if !closed {
			scr.closeHTMLPreview()
			scr.Close()
		}
		callsAfterClose := factoryCalls.Load()
		urlAfterClose := scr.htmlPreviewURL

		time.Sleep(6 * time.Millisecond)
		scr.drainPending()

		if factoryCalls.Load() != callsAfterClose {
			t.Fatalf("stale completion invoked previewWebViewFactory after Close: before=%d after=%d",
				callsAfterClose, factoryCalls.Load())
		}
		if scr.htmlPreviewURL != urlAfterClose {
			t.Fatalf("stale completion overwrote htmlPreviewURL after Close: %q -> %q",
				urlAfterClose, scr.htmlPreviewURL)
		}
		if scr.htmlWebView != nil {
			t.Fatalf("htmlWebView not nil after Close")
		}
	})

	// Deterministic stale-generation superseding check: open v1, supersede with v2
	// before v1 returns; verify v1 never creates a WebView and only v2 wins.
	t.Run("superseding_generation_drops_stale_webview", func(t *testing.T) {
		gateV1 := make(chan struct{})
		gateV2 := make(chan struct{})
		srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if strings.Contains(r.URL.Path, "/v1/") {
				<-gateV1
				_ = json.NewEncoder(w).Encode(api.DocumentPreviewSession{PreviewURL: "/preview/v1"})
				return
			}
			<-gateV2
			_ = json.NewEncoder(w).Encode(api.DocumentPreviewSession{PreviewURL: "/preview/v2"})
		}))
		defer srv2.Close()

		cl2, err := api.NewClient(api.ClientConfig{BaseURL: srv2.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = cl2.Close() }()

		var f2Calls atomic.Int32
		var f2LastURL string
		scr2 := New(Deps{Client: cl2})
		defer scr2.Close()
		scr2.previewWebViewFactory = func(opts mygo.WebViewOptions) (*mygo.WebView, error) {
			f2Calls.Add(1)
			f2LastURL = opts.URL
			return nil, nil
		}
		scr2.openHTMLPreview("v1")
		scr2.openHTMLPreview("v2")
		close(gateV2)
		deadline := time.Now().Add(time.Second)
		for time.Now().Before(deadline) {
			scr2.drainPending()
			if f2Calls.Load() == 1 {
				break
			}
			time.Sleep(time.Millisecond)
		}
		close(gateV1)
		time.Sleep(10 * time.Millisecond)
		scr2.drainPending()
		if f2Calls.Load() != 1 || !strings.HasSuffix(f2LastURL, "/preview/v2") {
			t.Fatalf("expected only v2 to instantiate WebView, got calls=%d url=%q", f2Calls.Load(), f2LastURL)
		}
	})
}

// --- b43871516: Document preview URL & navigation origin confinement ---

func TestProperty_LibraryDocPreviewURLOriginConfinement_b43871516(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		allowPlainHTTP := rapid.Bool().Draw(t, "allow_plain_http")
		hostScheme := rapid.SampledFrom([]string{"https", "http"}).Draw(t, "host_scheme")
		hostName := rapid.SampledFrom([]string{"host.example.com", "HOST.EXAMPLE.COM", "10.0.0.5"}).Draw(t, "host_name")
		hostPort := rapid.SampledFrom([]string{"", ":443", ":80", ":8443"}).Draw(t, "host_port")
		hostBaseURL := hostScheme + "://" + hostName + hostPort

		previewScheme := rapid.SampledFrom([]string{
			"https", "HTTPS", "http", "HTTP", "file", "javascript", "data", "linger", "lingerx", "about", "",
		}).Draw(t, "preview_scheme")
		previewHost := rapid.SampledFrom([]string{
			hostName, strings.ToLower(hostName), "evil.example.org", "",
		}).Draw(t, "preview_host")
		previewPort := rapid.SampledFrom([]string{"", ":443", ":80", ":8443", ":9999"}).Draw(t, "preview_port")
		previewPath := rapid.SampledFrom([]string{"/preview/doc", "/a/b?x=1", ""}).Draw(t, "preview_path")

		var previewURL string
		switch previewScheme {
		case "":
			previewURL = previewPath
		case "javascript", "data", "about":
			previewURL = previewScheme + ":alert(1)"
		case "file":
			previewURL = "file:///etc/passwd"
		default:
			previewURL = previewScheme + "://" + previewHost + previewPort + previewPath
		}

		err := validateDocPreviewURL(previewURL, hostBaseURL, allowPlainHTTP)

		normScheme := strings.ToLower(previewScheme)
		allowedScheme := normScheme == "https" || (normScheme == "http" && allowPlainHTTP)
		normPort := func(sc, pt string) string {
			if pt != "" {
				return strings.TrimPrefix(pt, ":")
			}
			if sc == "https" {
				return "443"
			}
			if sc == "http" {
				return "80"
			}
			return ""
		}
		sameOrigin := allowedScheme && previewHost != "" &&
			normScheme == strings.ToLower(hostScheme) &&
			strings.EqualFold(previewHost, hostName) &&
			normPort(normScheme, previewPort) == normPort(strings.ToLower(hostScheme), hostPort)

		if sameOrigin {
			if err != nil {
				t.Fatalf("expected valid same-origin previewURL=%q host=%q allowPlain=%v, got %v",
					previewURL, hostBaseURL, allowPlainHTTP, err)
			}
		} else {
			if err == nil {
				t.Fatalf("expected error for previewURL=%q host=%q allowPlain=%v",
					previewURL, hostBaseURL, allowPlainHTTP)
			}
		}

		blank := rapid.SampledFrom([]string{"about:blank", "ABOUT:BLANK", "  About:Blank  "}).Draw(t, "blank")
		if !allowDocPreviewNavigation(blank, hostBaseURL+"/p", hostBaseURL, allowPlainHTTP) {
			t.Fatalf("about:blank variant %q must be allowed", blank)
		}

		initialURL := hostBaseURL + "/doc/1"
		allowedNav := allowDocPreviewNavigation(previewURL, initialURL, hostBaseURL, allowPlainHTTP)
		if allowedNav != sameOrigin {
			t.Fatalf("allowDocPreviewNavigation(%q, %q, %q, %v) = %v, want %v",
				previewURL, initialURL, hostBaseURL, allowPlainHTTP, allowedNav, sameOrigin)
		}

		if sameOrigin {
			if allowDocPreviewNavigation(previewURL, "https://other.example.net/doc/1", hostBaseURL, allowPlainHTTP) {
				t.Fatalf("navigation matching hostBaseURL but not initialURL must be denied")
			}
		}
	})
}
