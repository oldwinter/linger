package urlpreview

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"

	"pgregory.net/rapid"
)

func genASCIIWhitespace(t *rapid.T, label string) string {
	n := rapid.IntRange(0, 4).Draw(t, label+"_len")
	var b strings.Builder
	for i := range n {
		ch := rapid.SampledFrom([]byte{' ', '\t'}).Draw(t, fmt.Sprintf("%s_%d", label, i))
		b.WriteByte(ch)
	}
	return b.String()
}

func genMixedCase(t *rapid.T, label, s string) string {
	out := make([]byte, len(s))
	for i := range len(s) {
		ch := s[i]
		if ch >= 'a' && ch <= 'z' && rapid.Bool().Draw(t, fmt.Sprintf("%s_up_%d", label, i)) {
			ch -= 'a' - 'A'
		}
		out[i] = ch
	}
	return string(out)
}

// Regression commits: 2c5213235
func TestPropertyCSPWildcardHostFramingPolicy(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		scheme := rapid.OneOf(
			rapid.SampledFrom([]string{"http", "https", "ftp", "ws", ""}),
			rapid.StringMatching(`[a-z]{1,8}`),
		).Draw(t, "scheme")

		rest := rapid.OneOf(
			rapid.SampledFrom([]string{
				"", "//*", "//*/", "//*:*", "//*:*/",
				"//*:80", "//*:80/", "//*:443", "//*:443/",
				"//*:8080", "//*:8443", "//*:8443/",
				"//*/admin", "//*/admin/", "//*/*/x",
				"//example.com", "//example.com/", "//*.example.com",
			}),
			rapid.Custom(func(t *rapid.T) string {
				port := rapid.IntRange(1, 65535).Draw(t, "port")
				slash := rapid.SampledFrom([]string{"", "/", "/sub", "/a/b"}).Draw(t, "slash")
				return fmt.Sprintf("//*:%d%s", port, slash)
			}),
			rapid.Custom(func(t *rapid.T) string {
				seg := rapid.StringMatching(`[a-z0-9_-]{1,12}`).Draw(t, "seg")
				return "//*/" + seg
			}),
			rapid.StringOfN(rapid.RuneFrom([]rune("/*:0123456789abc.-")), 0, 20, -1),
		).Draw(t, "rest")

		want := false
		switch rest {
		case "", "//*", "//*/", "//*:*", "//*:*/":
			want = true
		case "//*:80", "//*:80/":
			want = scheme == "http"
		case "//*:443", "//*:443/":
			want = scheme == "https"
		}
		if got := allowsWildcardHostRest(scheme, rest); got != want {
			t.Fatalf("allowsWildcardHostRest(%q, %q) = %v, want %v", scheme, rest, got, want)
		}

		// Case and whitespace normalization on pageScheme in refusesFraming.
		basePageScheme := rapid.SampledFrom([]string{"http", "https", ""}).Draw(t, "basePageScheme")
		noisyPageScheme := genASCIIWhitespace(t, "padL") + genMixedCase(t, "ps", basePageScheme) + genASCIIWhitespace(t, "padR")

		sourceScheme := rapid.SampledFrom([]string{"http", "https"}).Draw(t, "sourceScheme")
		sourceToken := genMixedCase(t, "srcScheme", sourceScheme) + ":" + rest
		directive := genMixedCase(t, "dir", "frame-ancestors") + " " + sourceToken

		header := http.Header{
			"Content-Security-Policy": {directive},
			"X-Frame-Options":         {"DENY"},
		}
		gotBase := refusesFraming(header, basePageScheme)
		gotNoisy := refusesFraming(header, noisyPageScheme)
		if gotBase != gotNoisy {
			t.Fatalf("pageScheme normalization mismatch: base(%q)=%v noisy(%q)=%v for %q",
				basePageScheme, gotBase, noisyPageScheme, gotNoisy, directive)
		}

		schemeMatches := sourceScheme == "http" || (sourceScheme == "https" && basePageScheme != "http")
		wantAllow := schemeMatches && allowsWildcardHostRest(sourceScheme, rest)
		if gotBase != !wantAllow {
			t.Fatalf("refusesFraming(%q, %q) = %v, want %v", directive, basePageScheme, gotBase, !wantAllow)
		}

		// Multi-policy conjunction: adding a restrictive policy always forces refusal.
		restrictive := rapid.SampledFrom([]string{
			"frame-ancestors 'self'",
			"frame-ancestors 'none'",
			"frame-ancestors https://*:8443",
			"frame-ancestors https://*/restricted/",
			"frame-ancestors https://example.com",
		}).Draw(t, "restrictive")
		combinedComma := http.Header{
			"Content-Security-Policy": {directive + ", " + restrictive},
		}
		if !refusesFraming(combinedComma, noisyPageScheme) {
			t.Fatalf("comma-joined restrictive policy %q was not enforced", combinedComma.Get("Content-Security-Policy"))
		}
		combinedMultiHeader := http.Header{
			"Content-Security-Policy": {directive, restrictive},
		}
		if !refusesFraming(combinedMultiHeader, noisyPageScheme) {
			t.Fatalf("multi-header restrictive policy was not enforced: %v", combinedMultiHeader)
		}
	})
}

func genPublicIP(t *rapid.T, label string) netip.Addr {
	return rapid.SampledFrom([]netip.Addr{
		netip.MustParseAddr("93.184.215.14"),
		netip.MustParseAddr("1.1.1.1"),
		netip.MustParseAddr("8.8.8.8"),
		netip.MustParseAddr("2606:4700::1111"),
		netip.MustParseAddr("2606:2800:220:1:248:1893:25c8:1946"),
	}).Draw(t, label)
}

func genDisallowedIP(t *rapid.T, label string) netip.Addr {
	return rapid.OneOf(
		rapid.Custom(func(t *rapid.T) netip.Addr {
			b2 := byte(rapid.IntRange(0, 255).Draw(t, label+"_lo2"))
			b3 := byte(rapid.IntRange(0, 255).Draw(t, label+"_lo3"))
			b4 := byte(rapid.IntRange(1, 254).Draw(t, label+"_lo4"))
			return netip.AddrFrom4([4]byte{127, b2, b3, b4})
		}),
		rapid.Custom(func(t *rapid.T) netip.Addr {
			b2 := byte(rapid.IntRange(0, 255).Draw(t, label+"_p10_2"))
			b3 := byte(rapid.IntRange(0, 255).Draw(t, label+"_p10_3"))
			b4 := byte(rapid.IntRange(1, 254).Draw(t, label+"_p10_4"))
			return netip.AddrFrom4([4]byte{10, b2, b3, b4})
		}),
		rapid.Custom(func(t *rapid.T) netip.Addr {
			b3 := byte(rapid.IntRange(0, 255).Draw(t, label+"_ll3"))
			b4 := byte(rapid.IntRange(1, 254).Draw(t, label+"_ll4"))
			return netip.AddrFrom4([4]byte{169, 254, b3, b4})
		}),
		rapid.Custom(func(t *rapid.T) netip.Addr {
			zone := rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, label+"_zone")
			return netip.MustParseAddr("2606:4700::1111").WithZone(zone)
		}),
		rapid.SampledFrom([]netip.Addr{
			netip.MustParseAddr("::1"),
			netip.MustParseAddr("fe80::1"),
			netip.MustParseAddr("fd00::1"),
			netip.MustParseAddr("::ffff:127.0.0.1"),
			netip.MustParseAddr("::ffff:169.254.169.254"),
			netip.MustParseAddr("192.168.1.1"),
			netip.MustParseAddr("100.64.0.1"),
			netip.MustParseAddr("0.0.0.0"),
		}),
	).Draw(t, label)
}

// Regression commits: 2c5213235
func TestPropertyDNSRebindingAndMixedIPSSRFFailClosed(t *testing.T) {
	t.Parallel()

	var serverHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		serverHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	srvURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	srvPort := srvURL.Port()

	rapid.Check(t, func(t *rapid.T) {
		host := rapid.StringMatching(`[a-z]{3,8}\.example`).Draw(t, "host")
		mode := rapid.IntRange(0, 3).Draw(t, "mode")

		var resolved []netip.Addr
		switch mode {
		case 0:
			// Empty DNS answer must fail closed.
			resolved = nil
		case 1:
			// Mixed public + disallowed records in random order.
			pubCount := rapid.IntRange(1, 3).Draw(t, "pubCount")
			badCount := rapid.IntRange(1, 3).Draw(t, "badCount")
			for i := range pubCount {
				resolved = append(resolved, genPublicIP(t, fmt.Sprintf("pub_%d", i)))
			}
			for i := range badCount {
				resolved = append(resolved, genDisallowedIP(t, fmt.Sprintf("bad_%d", i)))
			}
			resolved = rapid.Permutation(resolved).Draw(t, "perm")
		case 2:
			// Only disallowed / zoned records.
			badCount := rapid.IntRange(1, 3).Draw(t, "onlyBadCount")
			for i := range badCount {
				resolved = append(resolved, genDisallowedIP(t, fmt.Sprintf("onlyBad_%d", i)))
			}
		case 3:
			// Local server IP mixed with an unallowed IP under an allow-only-loopback policy.
			resolved = rapid.Permutation([]netip.Addr{
				netip.MustParseAddr("127.0.0.1"),
				genPublicIP(t, "unallowedPub"),
			}).Draw(t, "permLocal")
		}

		allowedFn := publicAddress
		if mode == 3 {
			allowedFn = func(addr netip.Addr) bool {
				return addr == netip.MustParseAddr("127.0.0.1")
			}
		}

		prober := newProber(settings{
			proxy:   noProxy,
			allowed: allowedFn,
			names:   names{host: resolved},
			anyPort: true,
		})

		if err := prober.checkName(context.Background(), host); !errors.Is(err, errNotProbed) {
			t.Fatalf("checkName(%q, addrs=%v) = %v, want errNotProbed", host, resolved, err)
		}

		tr := prober.direct.Transport.(*http.Transport)
		conn, dialErr := tr.DialContext(context.Background(), "tcp", host+":"+srvPort)
		if conn != nil {
			_ = conn.Close()
			t.Fatalf("directDial unexpectedly connected for %q addrs=%v", host, resolved)
		}
		if !errors.Is(dialErr, errNotProbed) {
			t.Fatalf("directDial(%q, addrs=%v) err = %v, want errNotProbed", host, resolved, dialErr)
		}

		beforeHits := serverHits.Load()
		framing, probeErr := prober.Probe(context.Background(), "http://"+host+":"+srvPort+"/", "http")
		if probeErr != nil || framing != Unknown {
			t.Fatalf("Probe(%q) = (%v, %v), want (Unknown, nil)", host, framing, probeErr)
		}
		if serverHits.Load() != beforeHits {
			t.Fatalf("server was contacted despite disallowed DNS answer %v", resolved)
		}

		// checkHostSyntaxWithPolicy rejects control/whitespace, percent/zone, single-label, and non-canonical hosts.
		badHost := rapid.OneOf(
			rapid.Custom(func(t *rapid.T) string {
				ctrl := byte(rapid.OneOf(rapid.IntRange(0, 0x20), rapid.Just(0x7f)).Draw(t, "ctrl"))
				return "a" + string([]byte{ctrl}) + ".example"
			}),
			rapid.Custom(func(t *rapid.T) string {
				zone := rapid.StringMatching(`[a-z0-9]{1,6}`).Draw(t, "hostZone")
				return "fe80::1%" + zone
			}),
			rapid.StringMatching(`[a-z]{2,10}`),
			rapid.SampledFrom([]string{
				"", ".", "localhost", "sub.localhost", "printer.local",
				"metadata.google.internal", "0x7f000001", "2130706433", "0177.0.0.1", "127.1",
			}),
		).Draw(t, "badHost")
		if err := checkHostSyntaxWithPolicy(badHost, publicAddress); !errors.Is(err, errNotProbed) {
			t.Fatalf("checkHostSyntaxWithPolicy(%q) = %v, want errNotProbed", badHost, err)
		}
	})
}

// Regression commits: 2babefed1
func TestPropertyRedirectStatusZoneIDAndURLLengthCaps(t *testing.T) {
	t.Parallel()

	prober := localProber()
	overLimitPath := strings.Repeat("a", maxURLLength+128)

	rapid.Check(t, func(t *rapid.T) {
		// 1. isRedirectStatus returns true ONLY for {301, 302, 303, 307, 308}.
		code := rapid.OneOf(
			rapid.IntRange(100, 599),
			rapid.IntRange(295, 315),
			rapid.Int(),
		).Draw(t, "statusCode")
		wantRedirect := code == http.StatusMovedPermanently ||
			code == http.StatusFound ||
			code == http.StatusSeeOther ||
			code == http.StatusTemporaryRedirect ||
			code == http.StatusPermanentRedirect
		if got := isRedirectStatus(code); got != wantRedirect {
			t.Fatalf("isRedirectStatus(%d) = %v, want %v", code, got, wantRedirect)
		}

		// 2. URLs longer than maxURLLength are always rejected with ErrInvalidURL.
		scheme := rapid.SampledFrom([]string{"http", "https"}).Draw(t, "scheme")
		prefix := scheme + "://example.com/"
		extra := rapid.IntRange(1, 128).Draw(t, "extra")
		needPath := maxURLLength - len(prefix) + extra
		oversizedURL := prefix + overLimitPath[:needPath]
		if len(oversizedURL) <= maxURLLength {
			t.Fatalf("test setup error: len=%d <= %d", len(oversizedURL), maxURLLength)
		}
		if _, err := prober.Probe(context.Background(), oversizedURL, ""); !errors.Is(err, ErrInvalidURL) {
			t.Fatalf("Probe(len=%d) err = %v, want ErrInvalidURL", len(oversizedURL), err)
		}

		// Valid URLs up to maxURLLength parse cleanly and drop fragments.
		validPathLen := rapid.IntRange(0, 64).Draw(t, "validPathLen")
		frag := rapid.StringMatching(`[a-z0-9_-]{0,16}`).Draw(t, "frag")
		validURL := prefix + overLimitPath[:validPathLen]
		if frag != "" {
			validURL += "#" + frag
		}
		parsed, err := parsePage(validURL)
		if err != nil {
			t.Fatalf("parsePage(%q) unexpected err: %v", validURL, err)
		}
		if parsed.Fragment != "" || len(parsed.String()) > maxURLLength {
			t.Fatalf("parsed valid URL invariant broken: %q", parsed.String())
		}

		// Invalid UTF-8 in URL is always rejected.
		badByte := rapid.SampledFrom([]byte{0x80, 0xc0, 0xfe, 0xff}).Draw(t, "badUTF8")
		invalidUTF8URL := prefix + string([]byte{'x', badByte, 'y'})
		if utf8.ValidString(invalidUTF8URL) {
			t.Fatal("expected invalid UTF-8 URL")
		}
		if _, err := parsePage(invalidUTF8URL); !errors.Is(err, ErrInvalidURL) {
			t.Fatalf("parsePage(invalid UTF-8) err = %v, want ErrInvalidURL", err)
		}

		// Non-http(s) schemes and userinfo are always rejected.
		badScheme := rapid.SampledFrom([]string{"ftp", "file", "javascript", "data", "gopher"}).Draw(t, "badScheme")
		if _, err := parsePage(badScheme + "://example.com/"); !errors.Is(err, ErrInvalidURL) {
			t.Fatalf("parsePage(%s) err = %v, want ErrInvalidURL", badScheme, err)
		}
		user := rapid.StringMatching(`[a-z]{1,6}`).Draw(t, "user")
		if _, err := parsePage(scheme + "://" + user + "@example.com/"); !errors.Is(err, ErrInvalidURL) {
			t.Fatalf("parsePage(userinfo) err = %v, want ErrInvalidURL", err)
		}

		// 3. Any IPv6 address with a non-empty zone is rejected everywhere, even when allowed==allowAll.
		zone := rapid.StringMatching(`[a-zA-Z0-9._-]{1,12}`).Draw(t, "zone")
		baseV6 := rapid.SampledFrom([]string{"2606:4700::1111", "fe80::1", "::1", "2001:db8::1"}).Draw(t, "baseV6")
		zoned := netip.MustParseAddr(baseV6).WithZone(zone)
		if publicAddress(zoned) {
			t.Fatalf("publicAddress(%s) = true, want false", zoned)
		}
		if err := checkHostSyntaxWithPolicy(zoned.String(), allowAll); !errors.Is(err, errNotProbed) {
			t.Fatalf("checkHostSyntaxWithPolicy(%q, allowAll) = %v, want errNotProbed", zoned.String(), err)
		}
		zonedHost := "zoned-" + strconv.Itoa(rapid.IntRange(1, 999).Draw(t, "zid")) + ".example"
		pAllowAll := newProber(settings{
			proxy:   noProxy,
			allowed: allowAll,
			names:   names{zonedHost: {zoned}},
			anyPort: true,
		})
		if err := pAllowAll.checkName(context.Background(), zonedHost); !errors.Is(err, errNotProbed) {
			t.Fatalf("checkName(%q -> %s) = %v, want errNotProbed", zonedHost, zoned, err)
		}
	})
}
