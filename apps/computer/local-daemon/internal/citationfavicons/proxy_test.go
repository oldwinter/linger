package citationfavicons

import (
	"bytes"
	"context"
	"encoding/binary"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func samplePNG() []byte {
	// Minimal valid PNG header + IHDR + IEND bytes.
	return []byte{
		0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n',
		0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R',
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
		0x00, 0x00, 0x00, 0x00, 'I', 'E', 'N', 'D', 0xae, 0x42, 0x60, 0x82,
	}
}

func sampleICO() []byte {
	buf := make([]byte, 24)
	buf[2] = 0x01 // type = icon
	binary.LittleEndian.PutUint16(buf[4:6], 1)
	buf[6] = 16 // width
	buf[7] = 16 // height
	return buf
}

func sampleWebP() []byte {
	return []byte("RIFF\x18\x00\x00\x00WEBPVP8 \x0c\x00\x00\x00\x30\x01\x00\x9d\x01\x2a")
}

func sampleJPEG() []byte {
	return []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0xff, 0xd9}
}

func sampleGIF() []byte {
	return []byte("GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;")
}

func newLoopbackTestProxy(t *testing.T, upstream *httptest.Server, opts Options) *Proxy {
	t.Helper()
	_, port, err := net.SplitHostPort(strings.TrimPrefix(upstream.URL, "http://"))
	if err != nil {
		t.Fatalf("parse upstream addr: %v", err)
	}
	if opts.CacheDirectory == "" {
		opts.CacheDirectory = filepath.Join(t.TempDir(), "favicons")
	}
	opts.allowTestHTTP = true
	if opts.originURLBuilder == nil {
		opts.originURLBuilder = func(host, reqPath string) string {
			return "http://" + host + ":" + port + reqPath
		}
	}
	if opts.lookupNetIP == nil {
		opts.lookupNetIP = func(_ context.Context, _, _ string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
		}
	}
	if opts.validateResolvedIP == nil {
		opts.validateResolvedIP = func(_ netip.Addr) error { return nil }
	}
	p := New(opts)
	t.Cleanup(p.Close)
	return p
}

func TestNormalizePublicHost(t *testing.T) {
	valid := map[string]string{
		"Example.COM":       "example.com",
		"vite.dev.":         "vite.dev",
		"docs.sub-1.io":     "docs.sub-1.io",
		"xn--bcher-kva.ch":  "xn--bcher-kva.ch",
		"  tailwind.com  ":  "tailwind.com",
	}
	for raw, want := range valid {
		got, err := NormalizePublicHost(raw)
		if err != nil || got != want {
			t.Fatalf("NormalizePublicHost(%q) = (%q, %v), want (%q, nil)", raw, got, err, want)
		}
	}

	invalid := []string{
		"",
		"   ",
		"localhost",
		"sub.localhost",
		"printer.local",
		"service.internal",
		"router.home.arpa",
		"intranet",
		"127.0.0.1",
		"10.0.0.1",
		"169.254.169.254",
		"8.8.8.8",
		"::1",
		"[::1]",
		"2130706433",
		"0x7f000001",
		"metadata.google.internal",
		"example.com:443",
		"example.com:8080",
		"user@example.com",
		"https://example.com",
		"example.com/favicon.ico",
		"example.com?a=1",
		"example.com#frag",
		"-bad.example.com",
		"bad-.example.com",
		"bad..example.com",
		".example.com",
		"example.123",
		"bad host.com",
		"bad\n.com",
	}
	for _, raw := range invalid {
		if got, err := NormalizePublicHost(raw); err == nil {
			t.Fatalf("expected NormalizePublicHost(%q) to fail, got %q", raw, got)
		}
	}
}

func TestSniffSafeRasterImageRejectsSVGAndHTML(t *testing.T) {
	cases := []struct {
		name     string
		data     []byte
		declared string
		wantCT   string
		wantOK   bool
	}{
		{"png", samplePNG(), "image/png", "image/png", true},
		{"ico", sampleICO(), "image/vnd.microsoft.icon", "image/x-icon", true},
		{"webp", sampleWebP(), "application/octet-stream", "image/webp", true},
		{"jpeg", sampleJPEG(), "image/jpeg", "image/jpeg", true},
		{"gif", sampleGIF(), "image/gif", "image/gif", true},
		{"svg raw", []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`), "image/svg+xml", "", false},
		{"svg disguised as png", []byte(`<?xml version="1.0"?><svg onload="alert(1)"/>`), "image/png", "", false},
		{"png with svg content-type", samplePNG(), "image/svg+xml", "", false},
		{"html 200 page", []byte(`<!doctype html><html><body>not found</body></html>`), "text/html", "", false},
		{"oversized png", append(samplePNG(), make([]byte, defaultMaxIconBytes)...), "image/png", "", false},
		{"empty", nil, "image/png", "", false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ct, ok := SniffSafeRasterImage(tc.data, tc.declared, defaultMaxIconBytes)
			if ok != tc.wantOK || ct != tc.wantCT {
				t.Fatalf("SniffSafeRasterImage = (%q, %v), want (%q, %v)", ct, ok, tc.wantCT, tc.wantOK)
			}
		})
	}
}

func TestSSRFBlocksNonPublicResolvedIPsAndRedirects(t *testing.T) {
	disallowedIPs := []string{
		"127.0.0.1",
		"10.0.0.5",
		"172.16.1.10",
		"192.168.1.20",
		"169.254.169.254",
		"100.64.0.10",
		"100.100.100.200",
		"0.0.0.0",
		"224.0.0.1",
		"::1",
		"fe80::1",
		"fc00::1",
		"fd00:ec2::254",
		"ff02::1",
		"::",
	}

	for _, ipStr := range disallowedIPs {
		t.Run("dial_"+ipStr, func(t *testing.T) {
			var ledger networkactivity.Ledger
			var dialCalls atomic.Int32
			p := New(Options{
				CacheDirectory: filepath.Join(t.TempDir(), "favicons"),
				Recorder:       &ledger,
				lookupNetIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
					return []netip.Addr{netip.MustParseAddr(ipStr)}, nil
				},
				hasTUNFakeIP: func() bool { return false },
				dialOverride: func(_ context.Context, _, _ string) (net.Conn, error) {
					dialCalls.Add(1)
					return nil, os.ErrPermission
				},
			})
			defer p.Close()

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=rebind.example.org", nil)
			p.ServeHTTP(rec, req)

			if rec.Code != http.StatusNoContent {
				t.Fatalf("expected 204 for SSRF-blocked IP %s, got %d", ipStr, rec.Code)
			}
			if rec.Header().Get(HeaderFaviconStatus) != "ssrf_blocked" {
				t.Fatalf("expected ssrf_blocked status header for %s, got %q", ipStr, rec.Header().Get(HeaderFaviconStatus))
			}
			if dialCalls.Load() != 0 {
				t.Fatalf("expected 0 dial calls for disallowed IP %s, got %d", ipStr, dialCalls.Load())
			}
			events := ledger.Snapshot("")
			if len(events) != 1 || events[0].State != "blocked" || events[0].Reason != "ssrf_blocked" {
				t.Fatalf("expected 1 ssrf_blocked network activity event, got %+v", events)
			}
		})
	}

	t.Run("redirect_to_localhost_blocked", func(t *testing.T) {
		var ledger networkactivity.Ledger
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://127.0.0.1:8080/secret.png", http.StatusFound)
		}))
		defer upstream.Close()

		p := newLoopbackTestProxy(t, upstream, Options{Recorder: &ledger})
		rec := httptest.NewRecorder()
		p.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=redirect.example.org", nil))

		if rec.Code != http.StatusNoContent || rec.Header().Get(HeaderFaviconStatus) != "ssrf_blocked" {
			t.Fatalf("expected 204 ssrf_blocked on localhost redirect, got %d (%q)", rec.Code, rec.Header().Get(HeaderFaviconStatus))
		}
	})

	t.Run("redirect_hop_limit_enforced", func(t *testing.T) {
		var hops atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hops.Add(1)
			http.Redirect(w, r, "/loop-"+r.URL.Path, http.StatusFound)
		}))
		defer upstream.Close()

		p := newLoopbackTestProxy(t, upstream, Options{Recorder: &networkactivity.Ledger{}})
		rec := httptest.NewRecorder()
		p.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=hops.example.org", nil))

		if rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 on excessive redirects, got %d", rec.Code)
		}
		// 1 initial + up to 3 redirects for /favicon.ico and same for / => strictly bounded.
		if hops.Load() > 8 {
			t.Fatalf("expected redirect hops to be capped at 3 per request, got %d", hops.Load())
		}
	})
}

func TestDirectFaviconHTMLDiscoveryAndSVGRejection(t *testing.T) {
	pngBytes := samplePNG()
	icoBytes := sampleICO()

	t.Run("direct_favicon_ico_with_security_headers", func(t *testing.T) {
		var ledger networkactivity.Ledger
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/favicon.ico" {
				w.Header().Set("Content-Type", "image/vnd.microsoft.icon")
				_, _ = w.Write(icoBytes)
				return
			}
			http.NotFound(w, r)
		}))
		defer upstream.Close()

		p := newLoopbackTestProxy(t, upstream, Options{Recorder: &ledger})
		rec := httptest.NewRecorder()
		p.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=Direct.Example.ORG.", nil))

		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 OK, got %d", rec.Code)
		}
		if rec.Header().Get("Content-Type") != "image/x-icon" {
			t.Fatalf("expected sniffed image/x-icon, got %q", rec.Header().Get("Content-Type"))
		}
		if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("missing nosniff header")
		}
		if rec.Header().Get("Content-Security-Policy") != "default-src 'none'; sandbox" {
			t.Fatalf("unexpected CSP header: %q", rec.Header().Get("Content-Security-Policy"))
		}
		if !bytes.Equal(rec.Body.Bytes(), icoBytes) {
			t.Fatalf("body mismatch")
		}
		events := ledger.Snapshot("")
		if len(events) != 1 || events[0].Source != networkactivity.SourceCitationFavicon || events[0].Target != "direct.example.org" || events[0].Sent != 0 || events[0].Received != int64(len(icoBytes)) || events[0].State != "complete" {
			t.Fatalf("unexpected network activity event: %+v", events)
		}
	})

	t.Run("html_head_discovery_skips_svg_and_fetches_raster", func(t *testing.T) {
		var headHit atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/favicon.ico":
				http.NotFound(w, r)
			case "/":
				headHit.Add(1)
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				_, _ = w.Write([]byte(`<!doctype html><html><head>
					<link rel="icon" type="image/svg+xml" href="/logo.svg">
					<link rel="shortcut icon" type="image/png" sizes="32x32" href="/assets/icon-32.png">
					<link rel="apple-touch-icon" href="/apple-icon.png">
				</head><body>` + strings.Repeat("x", 100*1024) + `</body></html>`))
			case "/assets/icon-32.png":
				w.Header().Set("Content-Type", "image/png")
				_, _ = w.Write(pngBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer upstream.Close()

		var ledger networkactivity.Ledger
		p := newLoopbackTestProxy(t, upstream, Options{Recorder: &ledger})
		rec := httptest.NewRecorder()
		p.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=vite.dev", nil))

		if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/png" {
			t.Fatalf("expected 200 image/png via HTML head discovery, got %d (%q)", rec.Code, rec.Header().Get("Content-Type"))
		}
		if headHit.Load() != 1 {
			t.Fatalf("expected 1 homepage head scan, got %d", headHit.Load())
		}
		events := ledger.Snapshot("")
		if len(events) != 1 || events[0].Received > defaultMaxHeadScanBytes+int64(len(pngBytes)) {
			t.Fatalf("expected bounded head scan bytes <= %d, got %+v", defaultMaxHeadScanBytes+int64(len(pngBytes)), events)
		}
	})

	t.Run("remote_svg_rejected_even_when_disguised_as_ico", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/favicon.ico" {
				w.Header().Set("Content-Type", "image/x-icon")
				_, _ = w.Write([]byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`))
				return
			}
			http.NotFound(w, r)
		}))
		defer upstream.Close()

		var ledger networkactivity.Ledger
		p := newLoopbackTestProxy(t, upstream, Options{Recorder: &ledger})
		rec := httptest.NewRecorder()
		p.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=svg-only.example.org", nil))

		if rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 when upstream only serves SVG, got %d", rec.Code)
		}
		events := ledger.Snapshot("")
		if len(events) != 1 || events[0].State != "failed" {
			t.Fatalf("expected failed network activity record, got %+v", events)
		}
	})
}

func TestPersistentCacheTTLNegativeCacheAndEviction(t *testing.T) {
	pngBytes := samplePNG()
	var upstreamHits atomic.Int32

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if strings.HasPrefix(r.Host, "missing") {
			http.NotFound(w, r)
			return
		}
		if r.URL.Path == "/favicon.ico" {
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngBytes)
			return
		}
		http.NotFound(w, r)
	}))
	defer upstream.Close()

	cacheDir := filepath.Join(t.TempDir(), "favicons")
	currentTime := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	var timeMu sync.Mutex
	nowFn := func() time.Time {
		timeMu.Lock()
		defer timeMu.Unlock()
		return currentTime
	}
	advance := func(d time.Duration) {
		timeMu.Lock()
		currentTime = currentTime.Add(d)
		timeMu.Unlock()
	}

	var ledger networkactivity.Ledger
	p1 := newLoopbackTestProxy(t, upstream, Options{
		CacheDirectory: cacheDir,
		Recorder:       &ledger,
		Now:            nowFn,
		MaxEntries:     2,
	})

	// 1. Positive fetch writes persistent cache.
	rec1 := httptest.NewRecorder()
	p1.ServeHTTP(rec1, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=alpha.example.org", nil))
	if rec1.Code != http.StatusOK || rec1.Header().Get(HeaderFaviconCache) != "miss" {
		t.Fatalf("expected initial cache miss 200, got %d (%q)", rec1.Code, rec1.Header().Get(HeaderFaviconCache))
	}
	if upstreamHits.Load() != 1 || len(ledger.Snapshot("")) != 1 {
		t.Fatalf("expected 1 upstream hit and 1 ledger event")
	}

	// 2. Restart proxy against same cacheDir -> persistent disk hit, 0 upstream hits, 0 new ledger events!
	p2 := newLoopbackTestProxy(t, upstream, Options{
		CacheDirectory: cacheDir,
		Recorder:       &ledger,
		Now:            nowFn,
		MaxEntries:     2,
	})
	rec2 := httptest.NewRecorder()
	p2.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=alpha.example.org", nil))
	if rec2.Code != http.StatusOK || rec2.Header().Get(HeaderFaviconCache) != "hit" {
		t.Fatalf("expected persistent disk cache hit 200, got %d (%q)", rec2.Code, rec2.Header().Get(HeaderFaviconCache))
	}
	if upstreamHits.Load() != 1 || len(ledger.Snapshot("")) != 1 {
		t.Fatalf("disk cache hit must not make upstream request or record network activity")
	}

	// 3. Negative cache prevents repeated probing for 24 hours.
	advance(time.Minute)
	recMiss1 := httptest.NewRecorder()
	p2.ServeHTTP(recMiss1, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=missing.example.org", nil))
	if recMiss1.Code != http.StatusNoContent || recMiss1.Header().Get(HeaderFaviconStatus) != "unavailable" {
		t.Fatalf("expected 204 unavailable on first missing probe, got %d (%q)", recMiss1.Code, recMiss1.Header().Get(HeaderFaviconStatus))
	}
	hitsAfterMiss := upstreamHits.Load()

	recMiss2 := httptest.NewRecorder()
	p2.ServeHTTP(recMiss2, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=missing.example.org", nil))
	if recMiss2.Code != http.StatusNoContent || recMiss2.Header().Get(HeaderFaviconStatus) != "negative_cached" {
		t.Fatalf("expected 204 negative_cached on repeat probe, got %d (%q)", recMiss2.Code, recMiss2.Header().Get(HeaderFaviconStatus))
	}
	if upstreamHits.Load() != hitsAfterMiss {
		t.Fatalf("negative cache hit must not re-probe upstream")
	}

	// 4. MaxEntries = 2 -> adding a 3rd entry evicts oldest (alpha.example.org).
	advance(time.Minute)
	rec3 := httptest.NewRecorder()
	p2.ServeHTTP(rec3, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=beta.example.org", nil))
	if rec3.Code != http.StatusOK {
		t.Fatalf("expected 200 for beta.example.org, got %d", rec3.Code)
	}
	alphaMeta, alphaBin, _ := p2.cachePaths("alpha.example.org")
	if _, err := os.Stat(alphaMeta); !os.IsNotExist(err) {
		t.Fatalf("expected oldest entry alpha.example.org meta to be evicted")
	}
	if _, err := os.Stat(alphaBin); !os.IsNotExist(err) {
		t.Fatalf("expected oldest entry alpha.example.org bin to be evicted")
	}

	// 5. After 15 days (> 14-day positive TTL), beta.example.org expires and re-fetches.
	advance(15 * 24 * time.Hour)
	hitsBeforeExpiry := upstreamHits.Load()
	recExpired := httptest.NewRecorder()
	p2.ServeHTTP(recExpired, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=beta.example.org", nil))
	if recExpired.Code != http.StatusOK || recExpired.Header().Get(HeaderFaviconCache) != "miss" {
		t.Fatalf("expected expired positive cache to re-fetch, got %d (%q)", recExpired.Code, recExpired.Header().Get(HeaderFaviconCache))
	}
	if upstreamHits.Load() != hitsBeforeExpiry+1 {
		t.Fatalf("expected 1 re-fetch after TTL expiry")
	}

	// 6. Byte-size budget eviction removes oldest cached entries when MaxCacheBytes is exceeded.
	byteDir := filepath.Join(t.TempDir(), "favicons-bytes")
	pBytes := newLoopbackTestProxy(t, upstream, Options{
		CacheDirectory: byteDir,
		Recorder:       &networkactivity.Ledger{},
		Now:            nowFn,
		MaxEntries:     50,
		MaxCacheBytes:  320, // enough for 1 entry (~200 B meta+bin), not 2
	})
	recA := httptest.NewRecorder()
	pBytes.ServeHTTP(recA, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=first-bytes.example.org", nil))
	if recA.Code != http.StatusOK {
		t.Fatalf("expected 200 for first-bytes, got %d", recA.Code)
	}
	advance(time.Minute)
	recB := httptest.NewRecorder()
	pBytes.ServeHTTP(recB, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=second-bytes.example.org", nil))
	if recB.Code != http.StatusOK {
		t.Fatalf("expected 200 for second-bytes, got %d", recB.Code)
	}
	firstMeta, _, _ := pBytes.cachePaths("first-bytes.example.org")
	secondMeta, _, _ := pBytes.cachePaths("second-bytes.example.org")
	if _, err := os.Stat(firstMeta); !os.IsNotExist(err) {
		t.Fatalf("expected oldest entry to be evicted under MaxCacheBytes")
	}
	if _, err := os.Stat(secondMeta); err != nil {
		t.Fatalf("expected newest entry to remain under MaxCacheBytes: %v", err)
	}
}

func TestSingleflightDeduplicatesConcurrentRequests(t *testing.T) {
	pngBytes := samplePNG()
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		time.Sleep(40 * time.Millisecond)
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(pngBytes)
	}))
	defer upstream.Close()

	var ledger networkactivity.Ledger
	p := newLoopbackTestProxy(t, upstream, Options{Recorder: &ledger})

	const workers = 12
	var wg sync.WaitGroup
	wg.Add(workers)
	results := make([]int, workers)
	for i := 0; i < workers; i++ {
		go func(idx int) {
			defer wg.Done()
			rec := httptest.NewRecorder()
			p.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=concurrent.example.org", nil))
			results[idx] = rec.Code
		}(i)
	}
	wg.Wait()

	for i, code := range results {
		if code != http.StatusOK {
			t.Fatalf("worker %d got status %d, want 200", i, code)
		}
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("expected singleflight to coalesce %d concurrent requests into 1 upstream fetch, got %d", workers, upstreamHits.Load())
	}
	if len(ledger.Snapshot("")) != 1 {
		t.Fatalf("expected 1 network activity event for coalesced fetch, got %d", len(ledger.Snapshot("")))
	}
}

func TestAirGappedModeOfflineHitAndZeroEgressMiss(t *testing.T) {
	pngBytes := samplePNG()
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.URL.Path == "/favicon.ico" {
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngBytes)
			return
		}
		http.NotFound(w, r)
	}))
	defer upstream.Close()

	var ledger networkactivity.Ledger
	p := newLoopbackTestProxy(t, upstream, Options{Recorder: &ledger})

	// Prime cache while online.
	recOnline := httptest.NewRecorder()
	p.ServeHTTP(recOnline, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=cached.example.org", nil))
	if recOnline.Code != http.StatusOK {
		t.Fatalf("expected 200 online prime, got %d", recOnline.Code)
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("expected 1 upstream hit")
	}

	// Enable Flight Mode (Air-Gapped).
	p.SetAirGapped(true)

	// 1. Cached domain still serves 200 OK offline with 0 upstream hits.
	recOfflineHit := httptest.NewRecorder()
	p.ServeHTTP(recOfflineHit, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=cached.example.org", nil))
	if recOfflineHit.Code != http.StatusOK || recOfflineHit.Header().Get(HeaderFaviconCache) != "hit" {
		t.Fatalf("expected offline cache hit 200, got %d (%q)", recOfflineHit.Code, recOfflineHit.Header().Get(HeaderFaviconCache))
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("offline cache hit must make 0 outbound requests")
	}

	// 2. Uncached domain returns 204 airgap_uncached with 0 upstream hits and records blocked event.
	recOfflineMiss := httptest.NewRecorder()
	p.ServeHTTP(recOfflineMiss, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=uncached.example.org", nil))
	if recOfflineMiss.Code != http.StatusNoContent || recOfflineMiss.Header().Get(HeaderFaviconStatus) != "airgap_uncached" {
		t.Fatalf("expected 204 airgap_uncached, got %d (%q)", recOfflineMiss.Code, recOfflineMiss.Header().Get(HeaderFaviconStatus))
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("air-gapped miss must make 0 outbound requests, got %d", upstreamHits.Load())
	}

	events := ledger.Snapshot("")
	if len(events) != 2 || events[1].State != "blocked" || events[1].Reason != networkactivity.ReasonBlockedByAirgap || events[1].Target != "uncached.example.org" {
		t.Fatalf("expected airgap blocked network activity event, got %+v", events)
	}

	// 3. Disable Flight Mode -> uncached domain was NOT poisoned in negative cache and now fetches cleanly!
	p.SetAirGapped(false)
	recRecovered := httptest.NewRecorder()
	p.ServeHTTP(recRecovered, httptest.NewRequest(http.MethodGet, "/v0/citation-favicons?host=uncached.example.org", nil))
	if recRecovered.Code != http.StatusOK {
		t.Fatalf("expected 200 once Flight Mode disabled, got %d (%q)", recRecovered.Code, recRecovered.Header().Get(HeaderFaviconStatus))
	}
	if upstreamHits.Load() != 2 {
		t.Fatalf("expected upstream hit after exiting Flight Mode, got %d", upstreamHits.Load())
	}
}

func TestInvalidRequestsRejected(t *testing.T) {
	p := New(Options{CacheDirectory: filepath.Join(t.TempDir(), "favicons")})
	defer p.Close()

	tests := []struct {
		name   string
		method string
		target string
		status int
	}{
		{"post rejected", http.MethodPost, "/v0/citation-favicons?host=example.org", http.StatusMethodNotAllowed},
		{"missing host", http.MethodGet, "/v0/citation-favicons", http.StatusBadRequest},
		{"url param rejected", http.MethodGet, "/v0/citation-favicons?host=example.org&url=https://example.org/secret", http.StatusBadRequest},
		{"ip literal rejected", http.MethodGet, "/v0/citation-favicons?host=127.0.0.1", http.StatusBadRequest},
		{"localhost rejected", http.MethodGet, "/v0/citation-favicons?host=localhost", http.StatusBadRequest},
		{"local suffix rejected", http.MethodGet, "/v0/citation-favicons?host=mybox.local", http.StatusBadRequest},
		{"internal suffix rejected", http.MethodGet, "/v0/citation-favicons?host=app.internal", http.StatusBadRequest},
		{"port rejected", http.MethodGet, "/v0/citation-favicons?host=example.org:443", http.StatusBadRequest},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			p.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.target, nil))
			if rec.Code != tc.status {
				t.Fatalf("%s: got status %d, want %d", tc.name, rec.Code, tc.status)
			}
		})
	}
}
