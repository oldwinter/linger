package websearch

import (
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode"

	"pgregory.net/rapid"
)

func drawRandomCase(t *rapid.T, name, s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := range len(s) {
		ch := s[i]
		if ch >= 'a' && ch <= 'z' && rapid.Bool().Draw(t, fmt.Sprintf("%s_up_%d", name, i)) {
			ch -= 'a' - 'A'
		}
		b.WriteByte(ch)
	}
	return b.String()
}

// Regression commits: 35804b6c8
func TestPropertyDuckDuckGoLinkExactDomainAndResultCap(t *testing.T) {
	t.Parallel()

	t.Run("duckDuckGoLink unwraps uddg only on exact duckduckgo.com or .duckduckgo.com at /l/", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			schemePrefix := rapid.SampledFrom([]string{"https://", "http://", "//"}).Draw(t, "scheme")
			path := rapid.SampledFrom([]string{"/l/", "/l", "/l/extra", "/search", "/"}).Draw(t, "path")
			target := "https://docs.example.org/" + rapid.StringMatching(`[a-z0-9_-]{1,20}`).Draw(t, "targetPath")

			var host string
			var isRealDDG bool
			switch rapid.IntRange(0, 4).Draw(t, "hostKind") {
			case 0:
				// Exact apex domain in arbitrary case.
				host = drawRandomCase(t, "apex", "duckduckgo.com")
				isRealDDG = true
			case 1:
				// Legitimate subdomain(s) of duckduckgo.com.
				labels := rapid.SliceOfN(rapid.StringMatching(`[a-z0-9]{1,8}`), 1, 3).Draw(t, "subLabels")
				host = drawRandomCase(t, "sub", strings.Join(labels, ".")+".duckduckgo.com")
				isRealDDG = true
			case 2:
				// Suffix-spoofed domain: ends with "duckduckgo.com" without a preceding dot.
				spoofPrefix := rapid.StringMatching(`[a-z0-9-]{1,10}`).Filter(func(s string) bool {
					return !strings.HasPrefix(s, "-")
				}).Draw(t, "spoofPrefix")
				host = drawRandomCase(t, "spoof", spoofPrefix+"duckduckgo.com")
				isRealDDG = false
			case 3:
				// Subdomain of a suffix-spoofed domain.
				sub := rapid.StringMatching(`[a-z0-9]{1,6}`).Draw(t, "spoofSub")
				spoof := rapid.StringMatching(`[a-z0-9]{1,6}`).Draw(t, "spoofWord")
				host = sub + "." + spoof + "duckduckgo.com"
				isRealDDG = false
			default:
				// Unrelated or trailing-suffix domain like duckduckgo.com.evil.com.
				host = rapid.SampledFrom([]string{
					"duckduckgo.com.evil.example",
					"duckduckgo.org",
					"example.com",
					"html.duckduckgo.net",
				}).Draw(t, "otherHost")
				isRealDDG = false
			}

			portSuffix := ""
			if rapid.Bool().Draw(t, "hasPort") {
				portSuffix = ":" + strconv.Itoa(rapid.IntRange(80, 8443).Draw(t, "port"))
			}

			href := schemePrefix + host + portSuffix + path + "?uddg=" + url.QueryEscape(target) + "&rut=abc"
			got := duckDuckGoLink(href)

			wantUnwrap := isRealDDG && path == "/l/"
			if wantUnwrap {
				if got != target {
					t.Fatalf("duckDuckGoLink(%q) = %q, want unwrapped %q", href, got, target)
				}
			} else {
				if got != href {
					t.Fatalf("duckDuckGoLink(%q) = %q, must NOT unwrap spoofed host or non-/l/ path", href, got)
				}
			}
		})
	})

	t.Run("duckDuckGoResults caps organic results at MaxLimit and skips ads and invalid URLs", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			hasChallenge := rapid.IntRange(0, 9).Draw(t, "challenge") == 0
			numBlocks := rapid.IntRange(0, MaxLimit+25).Draw(t, "numBlocks")

			var b strings.Builder
			b.WriteString("<html><body><div id=\"links\" class=\"results\">")
			if hasChallenge {
				b.WriteString(`<form id="challenge-form" method="POST"></form>`)
			}

			validOrganic := 0
			adURLs := make(map[string]struct{})
			for i := range numBlocks {
				kind := rapid.IntRange(0, 3).Draw(t, "blockKind")
				switch kind {
				case 0:
					// Organic valid public URL.
					u := fmt.Sprintf("https://example.org/page/%d", i)
					validOrganic++
					fmt.Fprintf(&b, `<div class="result results_links"><a class="result__a" href="%s">Title %d</a><a class="result__snippet">Snippet %d</a></div>`, u, i, i)
				case 1:
					// Organic DDG redirect to valid public URL.
					target := fmt.Sprintf("https://docs.example.net/item/%d", i)
					validOrganic++
					fmt.Fprintf(&b, `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=%s">Redir %d</a></div>`, url.QueryEscape(target), i)
				case 2:
					// Sponsored ad block must be skipped.
					u := fmt.Sprintf("https://ads.example.org/buy/%d", i)
					adURLs[u] = struct{}{}
					fmt.Fprintf(&b, `<div class="result results_links result--ad"><a class="result__a" href="%s">Ad %d</a></div>`, u, i)
				case 3:
					// Invalid / SSRF URL must be dropped by appendResult.
					badURL := rapid.SampledFrom([]string{
						"javascript:alert(1)",
						"http://127.0.0.1/internal",
						"http://169.254.169.254/latest/meta-data/",
						"https://user:pass@example.org/secret",
					}).Draw(t, "badResultURL")
					fmt.Fprintf(&b, `<div class="result"><a class="result__a" href="%s">Bad %d</a></div>`, badURL, i)
				}
			}
			b.WriteString("</div></body></html>")

			results, challenged, err := duckDuckGoResults([]byte(b.String()))
			if err != nil {
				t.Fatalf("duckDuckGoResults err = %v", err)
			}
			if hasChallenge {
				if !challenged || len(results) != 0 {
					t.Fatalf("challenge page returned challenged=%v len=%d, want true, 0", challenged, len(results))
				}
				return
			}
			if challenged {
				t.Fatal("non-challenge page reported challenged=true")
			}
			if len(results) > MaxLimit {
				t.Fatalf("len(results)=%d > MaxLimit=%d", len(results), MaxLimit)
			}
			wantCount := min(validOrganic, MaxLimit)
			if len(results) != wantCount {
				t.Fatalf("len(results)=%d, want %d (validOrganic=%d)", len(results), wantCount, validOrganic)
			}
			for _, r := range results {
				if _, isAd := adURLs[r.URL]; isAd {
					t.Fatalf("ad URL leaked into organic results: %q", r.URL)
				}
				if !webURL(r.URL) {
					t.Fatalf("non-webURL leaked into results: %q", r.URL)
				}
			}
		})
	})
}

// Regression commits: 35804b6c8
func TestPropertyProviderEndpointSSRFRetryAfterAndMCPSessionValidation(t *testing.T) {
	t.Parallel()

	t.Run("validateEndpointURL enforces HTTPS and public-host SSRF guards when requireHTTPS is set", func(t *testing.T) {
		t.Parallel()
		strict := newProviders(Endpoints{})
		permissive := newProviders(Endpoints{Client: &http.Client{}})

		rapid.Check(t, func(t *rapid.T) {
			path := "/" + rapid.StringMatching(`[a-z0-9/_-]{0,20}`).Draw(t, "path")

			switch rapid.IntRange(0, 5).Draw(t, "endpointCase") {
			case 0:
				// Valid public HTTPS endpoint.
				label := rapid.StringMatching(`[a-z][a-z0-9-]{0,12}[a-z0-9]`).Draw(t, "pubLabel")
				tld := rapid.SampledFrom([]string{"com", "org", "net", "dev", "io", "ai"}).Draw(t, "tld")
				endpoint := "https://" + label + "." + tld + path
				if !strict.validateEndpointURL(endpoint) {
					t.Fatalf("strict.validateEndpointURL(%q) = false, want true", endpoint)
				}
				if !permissive.validateEndpointURL(endpoint) {
					t.Fatalf("permissive.validateEndpointURL(%q) = false, want true", endpoint)
				}
			case 1:
				// Non-HTTPS schemes must ALWAYS be rejected by strict providers.
				scheme := rapid.SampledFrom([]string{"http", "ftp", "file", "ws", "wss", "javascript", "gopher"}).Draw(t, "badScheme")
				endpoint := scheme + "://api.example.com" + path
				if strict.validateEndpointURL(endpoint) {
					t.Fatalf("strict.validateEndpointURL(%q) = true, want false for non-HTTPS", endpoint)
				}
				wantPermissive := scheme == "http"
				if permissive.validateEndpointURL(endpoint) != wantPermissive {
					t.Fatalf("permissive.validateEndpointURL(%q) = %v, want %v", endpoint, !wantPermissive, wantPermissive)
				}
			case 2:
				// Private, loopback, link-local, metadata, CGNAT, and non-canonical hosts over HTTPS must be rejected by strict.
				var badHost string
				switch rapid.IntRange(0, 6).Draw(t, "ssrfHostKind") {
				case 0:
					badHost = fmt.Sprintf("127.%d.%d.%d", rapid.IntRange(0, 255).Draw(t, "o1"), rapid.IntRange(0, 255).Draw(t, "o2"), rapid.IntRange(1, 254).Draw(t, "o3"))
				case 1:
					badHost = fmt.Sprintf("10.%d.%d.%d", rapid.IntRange(0, 255).Draw(t, "o1"), rapid.IntRange(0, 255).Draw(t, "o2"), rapid.IntRange(1, 254).Draw(t, "o3"))
				case 2:
					badHost = fmt.Sprintf("192.168.%d.%d", rapid.IntRange(0, 255).Draw(t, "o1"), rapid.IntRange(1, 254).Draw(t, "o2"))
				case 3:
					badHost = fmt.Sprintf("172.%d.%d.%d", rapid.IntRange(16, 31).Draw(t, "o1"), rapid.IntRange(0, 255).Draw(t, "o2"), rapid.IntRange(1, 254).Draw(t, "o3"))
				case 4:
					badHost = fmt.Sprintf("169.254.%d.%d", rapid.IntRange(0, 255).Draw(t, "o1"), rapid.IntRange(1, 254).Draw(t, "o2"))
				case 5:
					badHost = fmt.Sprintf("100.%d.%d.%d", rapid.IntRange(64, 127).Draw(t, "o1"), rapid.IntRange(0, 255).Draw(t, "o2"), rapid.IntRange(1, 254).Draw(t, "o3"))
				default:
					badHost = rapid.SampledFrom([]string{
						"[::1]",
						"[::ffff:127.0.0.1]",
						"[fd00:ec2::254]",
						"100.100.100.200",
						"localhost",
						"api.localhost",
						"svc.local",
						"db.internal",
						"metadata.google.internal",
						"0x7f000001",
						"2130706433",
						"0177.0.0.1",
						"127.1",
					}).Draw(t, "namedSSRFHost")
				}
				endpoint := "https://" + badHost + path
				if strict.validateEndpointURL(endpoint) {
					t.Fatalf("strict.validateEndpointURL(%q) = true, want false for SSRF host", endpoint)
				}
			case 3:
				// Embedded userinfo credentials must always be rejected.
				user := rapid.StringMatching(`[a-z]{1,8}`).Draw(t, "user")
				endpoint := "https://" + user + ":pass@api.example.com" + path
				if strict.validateEndpointURL(endpoint) || permissive.validateEndpointURL(endpoint) {
					t.Fatalf("endpoint with userinfo accepted: %q", endpoint)
				}
			case 4:
				// Control characters or whitespace anywhere in URL must always be rejected.
				badChar := rapid.SampledFrom([]string{" ", "\t", "\r", "\n", "\x00", "\x1f", "\x7f"}).Draw(t, "ctrlOrSpace")
				endpoint := "https://api.example.com/v1" + badChar + "next"
				if strict.validateEndpointURL(endpoint) || permissive.validateEndpointURL(endpoint) {
					t.Fatalf("endpoint with control/space accepted: %q", endpoint)
				}
			case 5:
				// Empty, opaque, or missing-host URLs must always be rejected.
				endpoint := rapid.SampledFrom([]string{"", "https://", "https://:443/path", "mailto:user@example.com", "https:opaque"}).Draw(t, "malformedEndpoint")
				if strict.validateEndpointURL(endpoint) || permissive.validateEndpointURL(endpoint) {
					t.Fatalf("malformed endpoint accepted: %q", endpoint)
				}
			}
		})
	})

	t.Run("retryAfter clamps arbitrary header values to [0, maxRetryAfterSeconds]", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			hdr := http.Header{}
			useRetryAfter := rapid.Bool().Draw(t, "useRetryAfter")

			var rawVal string
			var parsedInt int64
			var validInt bool
			switch rapid.IntRange(0, 4).Draw(t, "valKind") {
			case 0:
				n := rapid.Int64Range(math.MinInt64, -1).Draw(t, "negSec")
				rawVal = strconv.FormatInt(n, 10)
				parsedInt, validInt = n, true
			case 1:
				n := rapid.Int64Range(0, maxRetryAfterSeconds).Draw(t, "inRangeSec")
				rawVal = strconv.FormatInt(n, 10)
				parsedInt, validInt = n, true
			case 2:
				n := rapid.Int64Range(maxRetryAfterSeconds+1, math.MaxInt64).Draw(t, "hugeSec")
				rawVal = strconv.FormatInt(n, 10)
				parsedInt, validInt = n, true
			case 3:
				rawVal = "99999999999999999999999999999"
				validInt = false
			default:
				rawVal = rapid.SampledFrom([]string{"", "Wed, 21 Oct 2026 07:28:00 GMT", "abc", "12.5", "NaN"}).Draw(t, "nonInt")
				validInt = false
			}

			pad := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "pad")
			if useRetryAfter && rawVal != "" {
				hdr.Set("Retry-After", pad+rawVal+pad)
			} else if !useRetryAfter {
				secondWindow := strconv.Itoa(rapid.IntRange(1, 100000).Draw(t, "secondWin"))
				hdr.Set("X-RateLimit-Reset", pad+rawVal+pad+", "+secondWindow)
			}

			got := retryAfter(hdr)
			if got < 0 || got > maxRetryAfterSeconds*time.Second {
				t.Fatalf("retryAfter(%v) = %v out of [0, %ds]", hdr, got, maxRetryAfterSeconds)
			}

			var want time.Duration
			if validInt && parsedInt >= 0 {
				want = time.Duration(min(parsedInt, maxRetryAfterSeconds)) * time.Second
			}
			if !useRetryAfter || rawVal != "" {
				if got != want {
					t.Fatalf("retryAfter(%v) = %v, want %v", hdr, got, want)
				}
			}
		})
	})

	t.Run("validMCPSessionID rejects empty, >512B, control-char, and whitespace session IDs", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			var session string
			switch rapid.IntRange(0, 4).Draw(t, "sessionKind") {
			case 0:
				session = ""
			case 1:
				// Valid token within 1..maxMCPSessionIDBytes.
				n := rapid.IntRange(1, maxMCPSessionIDBytes).Draw(t, "validLen")
				chars := []byte("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.:")
				buf := make([]byte, n)
				for i := range n {
					buf[i] = rapid.SampledFrom(chars).Draw(t, "ch")
				}
				session = string(buf)
			case 2:
				// Oversized (> maxMCPSessionIDBytes).
				n := rapid.IntRange(maxMCPSessionIDBytes+1, maxMCPSessionIDBytes+128).Draw(t, "overLen")
				session = strings.Repeat("s", n)
			case 3:
				// Injected control character or whitespace (CRLF header injection, NUL, spaces, Unicode space).
				prefix := rapid.StringMatching(`[a-z0-9_-]{0,16}`).Draw(t, "p")
				inject := rapid.SampledFrom([]string{"\r", "\n", "\r\nX-Injected: 1", "\x00", "\x1b", "\x7f", " ", "\t", "\u00a0", "\u2000"}).Draw(t, "inj")
				suffix := rapid.StringMatching(`[a-z0-9_-]{0,16}`).Draw(t, "s")
				session = prefix + inject + suffix
			default:
				session = rapid.StringN(0, maxMCPSessionIDBytes+32, maxMCPSessionIDBytes+32).Draw(t, "arbSession")
			}

			got := validMCPSessionID(session)
			want := session != "" && len(session) <= maxMCPSessionIDBytes &&
				strings.IndexFunc(session, func(r rune) bool {
					return unicode.IsControl(r) || unicode.IsSpace(r)
				}) < 0

			if got != want {
				t.Fatalf("validMCPSessionID(%q) = %v, want %v", session, got, want)
			}
		})
	})
}
