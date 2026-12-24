package websearch

import (
	"fmt"
	"math"
	"net/http"
	"strconv"
	"testing"
	"time"

	"pgregory.net/rapid"
)

// Regression commits: 35804b6c8
func TestPropertyProviderEndpointSSRFAndRetryAfter(t *testing.T) {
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

			got := retryAfter(hdr, time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC))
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
}
