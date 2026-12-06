package urlpreview

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
)

func allowAll(netip.Addr) bool { return true }

func noProxy(*http.Request) (*url.URL, error) { return nil, nil }

type names map[string][]netip.Addr

func (n names) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	return n[host], nil
}

func localProber() *Prober {
	return newProber(settings{proxy: noProxy, allowed: allowAll, names: names{}, anyPort: true})
}

func TestProbeReadsTheFinalResponseWithHEAD(t *testing.T) {
	var methods []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		methods = append(methods, r.Method+" "+r.URL.Path)
		if r.Header.Get("Cookie") != "" {
			t.Errorf("probe sent cookies")
		}
		switch r.URL.Path {
		case "/start":
			http.Redirect(w, r, "/login", http.StatusFound)
		case "/login":
			w.Header().Set("X-Frame-Options", "DENY")
			w.WriteHeader(http.StatusForbidden)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer server.Close()
	prober := localProber()

	framing, err := prober.Probe(context.Background(), server.URL+"/start#section", "https")
	if err != nil || framing != Refused {
		t.Fatalf("framing = %v, %v", framing, err)
	}
	framing, err = prober.Probe(context.Background(), server.URL+"/open", "")
	if err != nil || framing != Allowed {
		t.Fatalf("framing = %v, %v", framing, err)
	}
	want := "HEAD /start,HEAD /login,HEAD /open"
	if got := strings.Join(methods, ","); got != want {
		t.Fatalf("requests = %s, want %s", got, want)
	}
}

func TestProbeFallsBackToGETWhenHEADIsRefused(t *testing.T) {
	var methods []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		methods = append(methods, r.Method)
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'")
	}))
	defer server.Close()
	framing, err := localProber().Probe(context.Background(), server.URL, "")
	if err != nil || framing != Refused || strings.Join(methods, ",") != "HEAD,GET" {
		t.Fatalf("framing = %v, %v, requests = %v", framing, err, methods)
	}
}

func TestProbeGivesUpAfterTooManyRedirects(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, r.URL.Path+"x", http.StatusFound)
	}))
	defer server.Close()
	framing, err := localProber().Probe(context.Background(), server.URL+"/", "")
	if err != nil || framing != Unknown {
		t.Fatalf("framing = %v, %v", framing, err)
	}
}

func TestProbeIgnoresOversizedHeaders(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Padding", strings.Repeat("a", 2*maxHeaderBytes))
		w.Header().Set("X-Frame-Options", "DENY")
	}))
	defer server.Close()
	framing, err := localProber().Probe(context.Background(), server.URL, "")
	if err != nil || framing != Unknown {
		t.Fatalf("framing = %v, %v", framing, err)
	}
}

func TestProbeNeverConnectsToANonPublicAddress(t *testing.T) {
	var requested atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requested.Store(true)
		w.Header().Set("X-Frame-Options", "DENY")
	}))
	defer server.Close()
	prober := newProber(settings{proxy: noProxy, allowed: publicAddress, names: names{}, anyPort: true})
	framing, err := prober.Probe(context.Background(), server.URL, "")
	if err != nil || framing != Unknown || requested.Load() {
		t.Fatalf("framing = %v, %v, requested = %v", framing, err, requested.Load())
	}
}

func TestProbeRequestsOnlyStandardPorts(t *testing.T) {
	var requested atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		requested.Store(true)
	}))
	defer server.Close()
	prober := newProber(settings{proxy: noProxy, allowed: allowAll, names: names{}})
	framing, err := prober.Probe(context.Background(), server.URL, "")
	if err != nil || framing != Unknown || requested.Load() {
		t.Fatalf("framing = %v, %v, requested = %v", framing, err, requested.Load())
	}
	for page, want := range map[string]bool{
		"https://a.example/": true, "http://a.example:80/": true, "https://a.example:443/": true,
		"http://a.example:443/": false, "https://a.example:8443/": false, "http://a.example:22/": false,
	} {
		parsed, _ := url.Parse(page)
		if got := standardPort(parsed); got != want {
			t.Errorf("standardPort(%s) = %v, want %v", page, got, want)
		}
	}
}

func TestProbeAnswersUnknownWhenBusy(t *testing.T) {
	prober := localProber()
	for range maxConcurrentProbes {
		prober.slots <- struct{}{}
	}
	framing, err := prober.Probe(context.Background(), "https://a.example/", "")
	if err != nil || framing != Unknown {
		t.Fatalf("framing = %v, %v", framing, err)
	}
}

func TestProbeChecksNamesBeforeAProxyRequest(t *testing.T) {
	var proxied atomic.Bool
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxied.Store(true)
		w.Header().Set("X-Frame-Options", "DENY")
	}))
	defer proxy.Close()
	proxyURL, _ := url.Parse(proxy.URL)
	viaProxy := func(*http.Request) (*url.URL, error) { return proxyURL, nil }
	resolved := names{
		"intranet.example": {netip.MustParseAddr("10.1.2.3")},
		"public.example":   {netip.MustParseAddr("93.184.215.14")},
	}
	prober := newProber(settings{proxy: viaProxy, allowed: publicAddress, names: resolved})

	for _, page := range []string{"http://intranet.example/", "http://127.0.0.1/", "http://unresolved.example/"} {
		framing, err := prober.Probe(context.Background(), page, "")
		if err != nil || framing != Unknown || proxied.Load() {
			t.Fatalf("%s: framing = %v, %v, proxied = %v", page, framing, err, proxied.Load())
		}
	}
	framing, err := prober.Probe(context.Background(), "http://public.example/", "")
	if err != nil || framing != Refused || !proxied.Load() {
		t.Fatalf("public: framing = %v, %v, proxied = %v", framing, err, proxied.Load())
	}
}

func TestProbeRejectsInvalidURLs(t *testing.T) {
	prober := localProber()
	for _, page := range []string{"ftp://a.example/", "https://user:pass@a.example/", "https:///path", "not a url", "javascript:alert(1)"} {
		if _, err := prober.Probe(context.Background(), page, ""); !errors.Is(err, ErrInvalidURL) {
			t.Fatalf("%s: err = %v", page, err)
		}
	}
}

func TestPublicAddress(t *testing.T) {
	for _, address := range []string{"93.184.215.14", "2606:4700::1111"} {
		if !publicAddress(netip.MustParseAddr(address)) {
			t.Errorf("%s should be public", address)
		}
	}
	for _, address := range []string{
		"127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254",
		"100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "224.0.0.1", "198.18.0.1",
		"192.88.99.1", "64:ff9b::a00:1", "64:ff9b:1::1", "fec0::1",
		"::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:10.0.0.1",
		"::127.0.0.1", "::ffff:0:127.0.0.1", "100::1",
		"2001::1", "2001:2::1", "2001:10::1", "2002:7f00:1::", "2002:a9fe:a9fe::",
		"3fff::1", "5f00::1",
		"fec0::1%en0", "64:ff9b::7f00:1%en0", "2001:db8::1%en0", "2606:4700::1111%en0",
	} {
		if publicAddress(netip.MustParseAddr(address)) {
			t.Errorf("%s should not be public", address)
		}
	}
	if publicAddress(netip.Addr{}) {
		t.Error("zero Addr should not be public")
	}
}

func TestProbeBlocksProxyNonCanonicalIPsAndLocalHosts(t *testing.T) {
	var proxied atomic.Bool
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		proxied.Store(true)
		w.WriteHeader(http.StatusOK)
	}))
	defer proxy.Close()
	proxyURL, _ := url.Parse(proxy.URL)
	viaProxy := func(*http.Request) (*url.URL, error) { return proxyURL, nil }
	resolved := names{
		"localhost":         {netip.MustParseAddr("93.184.215.14")},
		"sub.localhost":     {netip.MustParseAddr("93.184.215.14")},
		"printer.local":     {netip.MustParseAddr("93.184.215.14")},
		"metadata.internal": {netip.MustParseAddr("93.184.215.14")},
		"0x7f000001":        {netip.MustParseAddr("93.184.215.14")},
		"2130706433":        {netip.MustParseAddr("93.184.215.14")},
		"0177.0.0.1":        {netip.MustParseAddr("93.184.215.14")},
		"127.1":             {netip.MustParseAddr("93.184.215.14")},
		"127.0.0.1.":        {netip.MustParseAddr("93.184.215.14")},
		"zoned.example":     {netip.MustParseAddr("fec0::1%en0")},
	}
	prober := newProber(settings{proxy: viaProxy, allowed: publicAddress, names: resolved})

	for _, page := range []string{
		"http://localhost/",
		"http://sub.localhost/",
		"http://printer.local/",
		"http://metadata.internal/",
		"http://0x7f000001/",
		"http://2130706433/",
		"http://0177.0.0.1/",
		"http://127.1/",
		"http://127.0.0.1./",
		"http://[::ffff:127.0.0.1]/",
		"http://[fec0::1%25en0]/",
		"http://zoned.example/",
	} {
		framing, err := prober.Probe(context.Background(), page, "")
		if err != nil || framing != Unknown || proxied.Load() {
			t.Fatalf("%s: framing = %v, %v, proxied = %v", page, framing, err, proxied.Load())
		}
	}
}

func TestProbeDoesNotFollowNonRedirect3xxOrUnsafeRedirects(t *testing.T) {
	var followed atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/use-proxy":
			w.Header().Set("Location", "/target")
			w.Header().Set("X-Frame-Options", "DENY")
			w.WriteHeader(http.StatusUseProxy)
		case "/to-javascript":
			w.Header().Set("Location", "javascript:alert(1)")
			w.WriteHeader(http.StatusFound)
		case "/to-userinfo":
			w.Header().Set("Location", "http://user:pass@example.com/")
			w.WriteHeader(http.StatusFound)
		case "/target":
			followed.Store(true)
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer server.Close()
	prober := localProber()

	framing, err := prober.Probe(context.Background(), server.URL+"/use-proxy", "")
	if err != nil || framing != Refused || followed.Load() {
		t.Fatalf("305 Use Proxy: framing = %v, %v, followed = %v", framing, err, followed.Load())
	}
	for _, path := range []string{"/to-javascript", "/to-userinfo"} {
		framing, err := prober.Probe(context.Background(), server.URL+path, "")
		if err != nil || framing != Unknown {
			t.Fatalf("%s: framing = %v, %v", path, framing, err)
		}
	}
}

func TestProbeRejectsOversizedAndInvalidUTF8URLsAndBoundsIdleConns(t *testing.T) {
	prober := New()
	oversized := "https://example.com/" + strings.Repeat("a", maxURLLength)
	if _, err := prober.Probe(context.Background(), oversized, ""); !errors.Is(err, ErrInvalidURL) {
		t.Fatalf("oversized URL err = %v, want ErrInvalidURL", err)
	}
	if _, err := prober.Probe(context.Background(), "https://example.com/\xff", ""); !errors.Is(err, ErrInvalidURL) {
		t.Fatalf("invalid UTF-8 URL err = %v, want ErrInvalidURL", err)
	}
	for name, client := range map[string]*http.Client{"direct": prober.direct, "proxied": prober.proxied} {
		tr := client.Transport.(*http.Transport)
		if tr.MaxIdleConns <= 0 || tr.MaxIdleConns > maxIdleConns {
			t.Fatalf("%s MaxIdleConns = %d, want in (0, %d]", name, tr.MaxIdleConns, maxIdleConns)
		}
	}
}

func TestProbeBlocksSingleLabelHostsMixedDNSAndHTTPSDowngrade(t *testing.T) {
	// 1. Single-label hostnames are rejected before DNS resolution or proxying.
	var lookupCount atomic.Int32
	countingNames := funcResolver(func(_ context.Context, _, host string) ([]netip.Addr, error) {
		lookupCount.Add(1)
		return []netip.Addr{netip.MustParseAddr("93.184.215.14")}, nil
	})
	prober := newProber(settings{proxy: noProxy, allowed: publicAddress, names: countingNames})
	for _, raw := range []string{"http://redis/", "http://metadata/", "http://intranet./", "https://db/"} {
		framing, err := prober.Probe(context.Background(), raw, "https")
		if err != nil || framing != Unknown {
			t.Fatalf("%s: framing = %v, err = %v, want Unknown", raw, framing, err)
		}
	}
	if got := lookupCount.Load(); got != 0 {
		t.Fatalf("single-label host triggered %d DNS lookups, want 0", got)
	}

	// 2. Direct mode fails closed if DNS returns mixed public and private IPs.
	var localHit atomic.Bool
	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localHit.Store(true)
		w.WriteHeader(http.StatusOK)
	}))
	defer localSrv.Close()
	localURL, _ := url.Parse(localSrv.URL)
	mixedNames := names{
		"dual.example": {
			netip.MustParseAddr("93.184.215.14"),
			netip.MustParseAddr("127.0.0.1"),
		},
	}
	mixedProber := newProber(settings{
		proxy: noProxy,
		allowed: func(addr netip.Addr) bool {
			return addr == netip.MustParseAddr("127.0.0.1")
		},
		names:   mixedNames,
		anyPort: true,
	})
	framing, err := mixedProber.Probe(context.Background(), "http://dual.example:"+localURL.Port()+"/", "http")
	if err != nil || framing != Unknown || localHit.Load() {
		t.Fatalf("mixed DNS: framing = %v, err = %v, localHit = %v", framing, err, localHit.Load())
	}

	// 3. HTTPS -> HTTP redirect downgrade is refused without contacting plaintext target.
	var plaintextHit atomic.Bool
	plainSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		plaintextHit.Store(true)
		w.WriteHeader(http.StatusOK)
	}))
	defer plainSrv.Close()
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, plainSrv.URL+"/downgraded", http.StatusFound)
	}))
	defer tlsSrv.Close()

	tlsProber := localProber()
	tlsProber.direct.Transport.(*http.Transport).TLSClientConfig = tlsSrv.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	framing, err = tlsProber.Probe(context.Background(), tlsSrv.URL+"/start", "https")
	if err != nil || framing != Unknown || plaintextHit.Load() {
		t.Fatalf("HTTPS downgrade: framing = %v, err = %v, plaintextHit = %v", framing, err, plaintextHit.Load())
	}

	// 4. Proxied transport fails closed if proxy callback unexpectedly returns nil.
	var proxyCalls atomic.Int32
	proxyURL, _ := url.Parse(plainSrv.URL)
	flakyProxy := func(*http.Request) (*url.URL, error) {
		if proxyCalls.Add(1) == 1 {
			return proxyURL, nil
		}
		return nil, nil
	}
	flakyProber := newProber(settings{
		proxy:   flakyProxy,
		allowed: allowAll,
		names:   names{"target.example": {netip.MustParseAddr("127.0.0.1")}},
		anyPort: true,
	})
	framing, err = flakyProber.Probe(context.Background(), "http://target.example:"+localURL.Port()+"/", "http")
	if err != nil || framing != Unknown || localHit.Load() {
		t.Fatalf("flaky proxy: framing = %v, err = %v, localHit = %v", framing, err, localHit.Load())
	}
}

type funcResolver func(ctx context.Context, network, host string) ([]netip.Addr, error)

func (f funcResolver) LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error) {
	return f(ctx, network, host)
}
