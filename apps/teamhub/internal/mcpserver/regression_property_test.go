package mcpserver

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"pgregory.net/rapid"
)

func genMixedCase(t *rapid.T, s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' {
			if rapid.Bool().Draw(t, "upper") {
				c = c - 'a' + 'A'
			}
		} else if c >= 'A' && c <= 'Z' {
			if rapid.Bool().Draw(t, "lower") {
				c = c - 'A' + 'a'
			}
		}
		b.WriteByte(c)
	}
	return b.String()
}

func genPadSpaces(t *rapid.T) string {
	return rapid.StringMatching(`[ \t]{0,3}`).Draw(t, "pad")
}

func genValidDNSLabel(t *rapid.T, label string) string {
	first := rapid.StringMatching(`[a-z0-9]`).Draw(t, label+"_first")
	if rapid.Bool().Draw(t, label+"_single") {
		return first
	}
	mid := rapid.StringMatching(`[a-z0-9-]{0,12}`).Draw(t, label+"_mid")
	last := rapid.StringMatching(`[a-z0-9]`).Draw(t, label+"_last")
	return first + mid + last
}

func genPublicHostname(t *rapid.T) string {
	tlds := []string{"com", "dev", "io", "org", "net", "example", "ai", "app"}
	tld := rapid.SampledFrom(tlds).Draw(t, "tld")
	nLabels := rapid.IntRange(1, 3).Draw(t, "n_labels")
	parts := make([]string, 0, nLabels+1)
	for i := range nLabels {
		parts = append(parts, genValidDNSLabel(t, fmt.Sprintf("lbl%d", i)))
	}
	parts = append(parts, tld)
	return strings.Join(parts, ".")
}

func genPublicIPv4(t *rapid.T) string {
	// Well-known publicly routable ranges (e.g., 1.1.1.x, 8.8.8.x, 93.184.216.x, 151.101.x.x).
	prefixes := [][2]int{
		{1, 1},
		{8, 8},
		{93, 184},
		{151, 101},
		{199, 232},
	}
	p := rapid.SampledFrom(prefixes).Draw(t, "v4_prefix")
	c := rapid.IntRange(1, 254).Draw(t, "v4_c")
	d := rapid.IntRange(1, 254).Draw(t, "v4_d")
	return fmt.Sprintf("%d.%d.%d.%d", p[0], p[1], c, d)
}

func genPublicIPv6(t *rapid.T) string {
	// 2606:2800::/32 (example.com) and 2606:4700::/32 (Cloudflare) are globally routable.
	hi := rapid.SampledFrom([]string{"2606:2800", "2606:4700", "2001:4860"}).Draw(t, "v6_prefix")
	g3 := rapid.IntRange(1, 0xffff).Draw(t, "v6_g3")
	g4 := rapid.IntRange(1, 0xffff).Draw(t, "v6_g4")
	g5 := rapid.IntRange(1, 0xffff).Draw(t, "v6_g5")
	g6 := rapid.IntRange(1, 0xffff).Draw(t, "v6_g6")
	return fmt.Sprintf("%s:%x:%x::%x:%x", hi, g3, g4, g5, g6)
}

func isRFCTChar(b byte) bool {
	if (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') {
		return true
	}
	switch b {
	case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
		return true
	default:
		return false
	}
}

func sortedMapKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// Regression commits: 0b90428a6
func TestPropertyServerNameAndHeaderValidation(t *testing.T) {
	t.Parallel()

	t.Run("server_name_prototype_reserved_and_pattern", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Prototype and reserved names in any casing and whitespace padding must fail.
			reserved := rapid.SampledFrom(sortedMapKeys(reservedNames)).Draw(t, "reserved")
			padded := genPadSpaces(t) + genMixedCase(t, reserved) + genPadSpaces(t)
			if _, err := ValidateServerName(padded); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateServerName(%q) err=%v, want ErrInvalid", padded, err)
			}

			// Arbitrary candidate strings must match exact pattern + non-reserved oracle.
			candidate := rapid.OneOf(
				rapid.StringMatching(`[ \t]{0,2}[A-Za-z0-9][A-Za-z0-9_-]{0,63}[ \t]{0,2}`),
				rapid.StringMatching(`[A-Za-z0-9_-]{65,80}`),
				rapid.String(),
			).Draw(t, "candidate")
			got, err := ValidateServerName(candidate)
			trimmed := strings.TrimSpace(candidate)
			wantOK := validServerNamePattern.MatchString(trimmed) && !reservedNames[strings.ToLower(trimmed)]
			if wantOK {
				if err != nil || got != trimmed {
					t.Fatalf("ValidateServerName(%q) = (%q, %v), want (%q, nil)", candidate, got, err, trimmed)
				}
			} else if !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateServerName(%q) = (%q, %v), want ErrInvalid", candidate, got, err)
			}
		})
	})

	t.Run("header_name_rfc9110_and_forbidden_headers", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Exact RFC 9110 tchar characterization.
			rawName := rapid.OneOf(
				rapid.StringMatching(`[A-Za-z0-9!#$%&'*+\-.^_`+"`"+`|~]{1,32}`),
				rapid.String(),
			).Draw(t, "raw_name")
			wantValid := len(rawName) > 0
			for i := 0; i < len(rawName); i++ {
				if !isRFCTChar(rawName[i]) {
					wantValid = false
					break
				}
			}
			if got := isValidHeaderName(rawName); got != wantValid {
				t.Fatalf("isValidHeaderName(%q) = %v, want %v", rawName, got, wantValid)
			}

			// Prototype keys, forbidden headers, and forbidden prefixes must always fail.
			forbiddenKind := rapid.IntRange(0, 4).Draw(t, "forbidden_kind")
			var badHeader string
			switch forbiddenKind {
			case 0:
				badHeader = rapid.SampledFrom([]string{"__proto__", "constructor", "prototype"}).Draw(t, "proto")
			case 1:
				badHeader = rapid.SampledFrom(sortedMapKeys(forbiddenHeaderNames)).Draw(t, "forb_hdr")
			case 2:
				pfx := rapid.SampledFrom([]string{"x-forwarded-", "x-linger-", "x-teamhub-"}).Draw(t, "forb_pfx")
				badHeader = pfx + rapid.StringMatching(`[a-z0-9-]{1,16}`).Draw(t, "sfx")
			case 3:
				// Malformed character inside header name.
				badChar := rapid.SampledFrom([]string{" ", ":", ";", "(", ")", "/", "\\", "@", "[", "]", "\u00e9", "\x00"}).Draw(t, "bad_char")
				badHeader = "X-Custom" + badChar + "Key"
			default:
				badHeader = "   "
			}
			badHeader = genPadSpaces(t) + genMixedCase(t, badHeader) + genPadSpaces(t)
			if _, _, err := ValidateHeaders(map[string]string{badHeader: "valid-secret-value-123456"}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateHeaders({%q: ...}) err=%v, want ErrInvalid", badHeader, err)
			}

			// Case-insensitive duplicate header keys must fail.
			baseKey := "X-Api-" + rapid.StringMatching(`[a-z]{3,10}`).Draw(t, "dup_sfx")
			altKey := strings.ToUpper(baseKey)
			if _, _, err := ValidateHeaders(map[string]string{baseKey: "val-1", altKey: "val-2"}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("duplicate headers (%q, %q) err=%v, want ErrInvalid", baseKey, altKey, err)
			}

			// Valid headers succeed and produce sorted redacted previews.
			validKey := "X-Custom-" + rapid.StringMatching(`[A-Za-z0-9]{1,16}`).Draw(t, "valid_key")
			validVal := rapid.StringMatching(`[A-Za-z0-9._-]{1,32}`).Draw(t, "valid_val")
			cleaned, previews, err := ValidateHeaders(map[string]string{" " + validKey + " ": " " + validVal + " "})
			if err != nil {
				t.Fatalf("ValidateHeaders valid input failed: %v", err)
			}
			if cleaned[validKey] != validVal || len(previews) != 1 || previews[0].Key != validKey ||
				previews[0].Kind != "header" || previews[0].MaskedPreview != MaskSecretValue(validVal) {
				t.Fatalf("ValidateHeaders unexpected result: cleaned=%v previews=%+v", cleaned, previews)
			}
		})
	})

	t.Run("public_hostname_validation", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Valid multi-label public ASCII hostnames must pass.
			pub := genPublicHostname(t)
			if !isValidPublicHostname(pub) {
				t.Fatalf("isValidPublicHostname(%q) = false, want true", pub)
			}

			// Blocked local suffixes, single labels, bad hyphens, and non-ASCII confusables must fail.
			badKind := rapid.IntRange(0, 5).Draw(t, "bad_host_kind")
			var badHost string
			switch badKind {
			case 0:
				sfx := rapid.SampledFrom([]string{".localdomain", ".lan", ".corp", ".home", ".intranet", ".localnet", ".private"}).Draw(t, "local_sfx")
				badHost = genValidDNSLabel(t, "h") + sfx
			case 1:
				badHost = "localdomain"
			case 2:
				// Single-label hostname.
				badHost = genValidDNSLabel(t, "single")
			case 3:
				// Leading or trailing hyphen in a label.
				if rapid.Bool().Draw(t, "lead_hyphen") {
					badHost = "-" + genValidDNSLabel(t, "h") + ".example.com"
				} else {
					badHost = genValidDNSLabel(t, "h") + "-.example.com"
				}
			case 4:
				// Non-ASCII confusable dot or letter.
				sep := rapid.SampledFrom([]string{"\u3002", "\uff0e", "\u24db", "\u00e9"}).Draw(t, "confusable")
				badHost = "api" + sep + "example.com"
			default:
				// Label exceeding 63 bytes.
				badHost = strings.Repeat("a", rapid.IntRange(64, 80).Draw(t, "long_lbl")) + ".example.com"
			}
			if isValidPublicHostname(badHost) {
				t.Fatalf("isValidPublicHostname(%q) = true, want false", badHost)
			}
		})
	})
}

// Regression commits: 0b90428a6, c8126360c
func TestPropertyValidateExternalURLSSRFAndSyntax(t *testing.T) {
	t.Parallel()

	t.Run("rejects_all_ssrf_and_syntax_bypass_classes", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			bypassClass := rapid.IntRange(0, 14).Draw(t, "bypass_class")
			var badURL string
			switch bypassClass {
			case 0:
				// Oversized URL (> 2048 bytes).
				extra := rapid.IntRange(1, 200).Draw(t, "extra")
				badURL = "https://mcp.example.com/" + strings.Repeat("a", maxURLBytes-len("https://mcp.example.com/")+extra)
			case 1:
				// Control char, embedded whitespace, or invalid UTF-8.
				badTok := rapid.SampledFrom([]string{"\x00", "\x07", "\x1f", "\x7f", " ", "\t", "\r\n", "\xff"}).Draw(t, "ctrl")
				badURL = "https://mcp.example.com/path" + badTok + "tail"
			case 2:
				// Non-https scheme.
				scheme := rapid.SampledFrom([]string{"http", "ftp", "ws", "wss", "file", "javascript", "data", "gopher"}).Draw(t, "scheme")
				badURL = scheme + "://" + genPublicHostname(t) + "/mcp"
			case 3:
				// Opaque, userinfo, or fragment.
				sub := rapid.IntRange(0, 2).Draw(t, "opaque_sub")
				host := genPublicHostname(t)
				switch sub {
				case 0:
					badURL = "https:" + host + "/mcp"
				case 1:
					badURL = "https://user:pass@" + host + "/mcp"
				default:
					badURL = "https://" + host + "/mcp#frag"
				}
			case 4:
				// Authority backslash parser differential.
				host := genPublicHostname(t)
				if rapid.Bool().Draw(t, "bs_first") {
					badURL = "https://127.0.0.1\\@" + host + "/mcp"
				} else {
					badURL = "https://" + host + "\\@127.0.0.1/mcp"
				}
			case 5:
				// Invalid ports: empty colon, 0, >65535.
				host := genPublicHostname(t)
				sub := rapid.IntRange(0, 2).Draw(t, "port_sub")
				switch sub {
				case 0:
					badURL = "https://" + host + ":/mcp"
				case 1:
					badURL = "https://" + host + ":0/mcp"
				default:
					port := rapid.IntRange(65536, 999999).Draw(t, "big_port")
					badURL = fmt.Sprintf("https://%s:%d/mcp", host, port)
				}
			case 6:
				// Leading dot, trailing dot(s), or double dot.
				host := genPublicHostname(t)
				sub := rapid.IntRange(0, 3).Draw(t, "dot_sub")
				switch sub {
				case 0:
					badURL = "https://." + host + "/mcp"
				case 1:
					badURL = "https://" + host + "./mcp"
				case 2:
					badURL = "https://" + host + "../mcp"
				default:
					badURL = "https://a.." + host + "/mcp"
				}
			case 7:
				// Non-canonical numeric IPv4 literals (integer, hex, octal, shorthand).
				sub := rapid.IntRange(0, 3).Draw(t, "num_sub")
				switch sub {
				case 0:
					n := rapid.Uint32Range(1, 0xffffffff).Draw(t, "dec_ip")
					badURL = fmt.Sprintf("https://%d/mcp", n)
				case 1:
					n := rapid.Uint32Range(1, 0xffffffff).Draw(t, "hex_ip")
					badURL = fmt.Sprintf("https://0x%08x/mcp", n)
				case 2:
					b := rapid.IntRange(0, 255).Draw(t, "oct_b")
					badURL = fmt.Sprintf("https://0177.0.0.%d/mcp", b)
				default:
					a := rapid.IntRange(1, 254).Draw(t, "short_a")
					b := rapid.IntRange(1, 254).Draw(t, "short_b")
					badURL = fmt.Sprintf("https://%d.%d/mcp", a, b)
				}
			case 8:
				// Zoned IPv6 (both private and public prefix with zone).
				zone := rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "zone")
				if rapid.Bool().Draw(t, "zoned_pub") {
					badURL = fmt.Sprintf("https://[%s%%25%s]/mcp", genPublicIPv6(t), zone)
				} else {
					badURL = fmt.Sprintf("https://[fe80::1%%25%s]/mcp", zone)
				}
			case 9:
				// Private, loopback, link-local, CGNAT, metadata, unspecified IPv4.
				v4 := rapid.SampledFrom([]string{
					fmt.Sprintf("0.%d.%d.%d", rapid.IntRange(0, 255).Draw(t, "z1"), rapid.IntRange(0, 255).Draw(t, "z2"), rapid.IntRange(0, 255).Draw(t, "z3")),
					fmt.Sprintf("10.%d.%d.%d", rapid.IntRange(0, 255).Draw(t, "a1"), rapid.IntRange(0, 255).Draw(t, "a2"), rapid.IntRange(0, 255).Draw(t, "a3")),
					fmt.Sprintf("100.%d.%d.%d", rapid.IntRange(64, 127).Draw(t, "cg1"), rapid.IntRange(0, 255).Draw(t, "cg2"), rapid.IntRange(0, 255).Draw(t, "cg3")),
					fmt.Sprintf("127.%d.%d.%d", rapid.IntRange(0, 255).Draw(t, "lb1"), rapid.IntRange(0, 255).Draw(t, "lb2"), rapid.IntRange(0, 255).Draw(t, "lb3")),
					fmt.Sprintf("169.254.%d.%d", rapid.IntRange(0, 255).Draw(t, "ll1"), rapid.IntRange(0, 255).Draw(t, "ll2")),
					fmt.Sprintf("172.%d.%d.%d", rapid.IntRange(16, 31).Draw(t, "p1"), rapid.IntRange(0, 255).Draw(t, "p2"), rapid.IntRange(0, 255).Draw(t, "p3")),
					fmt.Sprintf("192.168.%d.%d", rapid.IntRange(0, 255).Draw(t, "r1"), rapid.IntRange(0, 255).Draw(t, "r2")),
				}).Draw(t, "priv_v4")
				badURL = "https://" + v4 + "/mcp"
			case 10:
				// Expanded special-use / documentation / reserved IPv4 ranges.
				specV4 := rapid.SampledFrom([]string{
					"100.100.100.200",
					"192.0.0.1",
					"192.0.2.1",
					"192.88.99.1",
					"198.18.0.1",
					"198.51.100.1",
					"203.0.113.1",
					"224.0.0.1",
					"240.0.0.1",
				}).Draw(t, "spec_v4")
				badURL = "https://" + specV4 + "/mcp"
			case 11:
				// Special-use, loopback, private, mapped, translated, tunneled IPv6.
				specV6 := rapid.SampledFrom([]string{
					"::",
					"::1",
					"::127.0.0.1",
					"::ffff:127.0.0.1",
					"::ffff:10.0.0.1",
					"::ffff:169.254.169.254",
					"::ffff:0:127.0.0.1",
					"64:ff9b::7f00:1",
					"64:ff9b:1::1",
					"100::1",
					"2001::1",
					"2001:2::1",
					"2001:10::1",
					"2001:20::1",
					"2001:db8::1",
					"2002:7f00:1::",
					"3fff::1",
					"5f00::1",
					"fc00::1",
					"fd00:ec2::254",
					"fe80::1",
					"fec0::1",
					"ff02::1",
				}).Draw(t, "spec_v6")
				badURL = "https://[" + specV6 + "]/mcp"
			case 12:
				// Local, metadata, and internal hostnames.
				internalHost := rapid.SampledFrom([]string{
					"localhost",
					"sub.localhost",
					"printer.local",
					"service.internal",
					"host.home.arpa",
					"metadata.google.internal",
					"metadata.goog",
					"instance-data.ec2.internal",
					"metadata.azure.internal",
					"metadata.aws.internal",
					"host.localdomain",
					"box.lan",
					"int.corp",
					"nas.home",
					"wiki.intranet",
					"db.localnet",
					"svc.private",
				}).Draw(t, "int_host")
				badURL = "https://" + genMixedCase(t, internalHost) + "/mcp"
			case 13:
				// Single-label internal service names.
				badURL = "https://" + genValidDNSLabel(t, "svc") + "/mcp"
			default:
				// IDNA / Unicode confusable hosts.
				badURL = rapid.SampledFrom([]string{
					"https://127\u30020\u30020\u30021/mcp",
					"https://169\uff0e254\uff0e169\uff0e254/latest/meta-data/",
					"https://\u24db\u24de\u24d2\u24d0\u24db\u24d7\u24de\u24e2\u24e3/mcp",
				}).Draw(t, "idna_host")
			}

			if got, err := ValidateExternalURL(badURL); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateExternalURL(%q) = (%q, %v), want ErrInvalid", badURL, got, err)
			}
		})
	})

	t.Run("accepts_valid_public_https_urls_and_enforces_universal_postconditions", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Valid public HTTPS URLs must always succeed and normalize scheme to https.
			hostKind := rapid.IntRange(0, 2).Draw(t, "host_kind")
			var hostPart string
			switch hostKind {
			case 0:
				hostPart = genMixedCase(t, genPublicHostname(t))
			case 1:
				hostPart = genPublicIPv4(t)
			default:
				hostPart = "[" + genPublicIPv6(t) + "]"
			}
			portPart := ""
			if rapid.Bool().Draw(t, "with_port") {
				portPart = ":" + strconv.Itoa(rapid.IntRange(1, 65535).Draw(t, "port"))
			}
			pathPart := "/" + rapid.StringMatching(`[A-Za-z0-9/_-]{0,32}`).Draw(t, "path")
			scheme := genMixedCase(t, "https")
			validURL := genPadSpaces(t) + scheme + "://" + hostPart + portPart + pathPart + genPadSpaces(t)

			normalized, err := ValidateExternalURL(validURL)
			if err != nil {
				t.Fatalf("ValidateExternalURL(%q) unexpectedly failed: %v", validURL, err)
			}
			if !strings.HasPrefix(normalized, "https://") {
				t.Fatalf("ValidateExternalURL(%q) = %q, want https:// scheme", validURL, normalized)
			}
			// Idempotence: validating an already-validated URL must return the identical string.
			again, err := ValidateExternalURL(normalized)
			if err != nil || again != normalized {
				t.Fatalf("ValidateExternalURL not idempotent: first=%q second=%q err=%v", normalized, again, err)
			}

			// Arbitrary fuzzed string: if accepted, every security postcondition must hold.
			fuzzed := rapid.String().Draw(t, "fuzzed_url")
			got, err := ValidateExternalURL(fuzzed)
			if err != nil {
				if !errors.Is(err, ErrInvalid) {
					t.Fatalf("ValidateExternalURL(%q) returned non-ErrInvalid error: %v", fuzzed, err)
				}
				return
			}
			if len(strings.TrimSpace(fuzzed)) > maxURLBytes || !utf8.ValidString(got) || containsControl(got) || strings.ContainsAny(got, " \t\r\n") {
				t.Fatalf("accepted URL %q violated byte/control/whitespace invariants", got)
			}
			parsed, parseErr := url.Parse(got)
			if parseErr != nil || parsed.Scheme != "https" || parsed.Opaque != "" || parsed.User != nil || parsed.Fragment != "" {
				t.Fatalf("accepted URL %q violated parsed URL invariants: err=%v parsed=%+v", got, parseErr, parsed)
			}
			rawHost := parsed.Hostname()
			if err := netaddr.ValidatePublicHostSyntax(rawHost); err != nil {
				t.Fatalf("accepted URL %q failed ValidatePublicHostSyntax(%q): %v", got, rawHost, err)
			}
			normHost := netaddr.NormalizeHost(rawHost)
			if addr, ipErr := netip.ParseAddr(normHost); ipErr == nil {
				if !netaddr.IsPublicIP(addr) {
					t.Fatalf("accepted URL %q targets non-public IP %s", got, addr)
				}
			} else if !isValidPublicHostname(normHost) {
				t.Fatalf("accepted URL %q targets non-public hostname %q", got, normHost)
			}
		})
	})
}

// Regression commits: 0b90428a6, c8126360c
func TestPropertyValidateStdioCommandAndFlags(t *testing.T) {
	t.Parallel()

	safeShortLetters := []byte("abdfghijklmnoqstuwxyz")
	genSafeClusterPrefix := func(t *rapid.T, exclude string, maxLen int) string {
		n := rapid.IntRange(0, maxLen).Draw(t, "cluster_len")
		var b strings.Builder
		for i := range n {
			c := rapid.SampledFrom(safeShortLetters).Draw(t, fmt.Sprintf("ch%d", i))
			if strings.ContainsRune(exclude, rune(c)) || strings.ContainsRune(exclude, unicode.ToUpper(rune(c))) {
				continue
			}
			if rapid.Bool().Draw(t, fmt.Sprintf("up%d", i)) {
				c = c - 'a' + 'A'
			}
			b.WriteByte(c)
		}
		return b.String()
	}

	t.Run("executable_allowlist_and_arg_bounds", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Path-qualified allowlisted commands must always be rejected.
			allowed := rapid.SampledFrom(sortedMapKeys(allowedStdioCommands)).Draw(t, "allowed_cmd")
			pathPrefix := rapid.SampledFrom([]string{"/usr/bin/", "./", "../", "bin\\", "C:\\tools\\"}).Draw(t, "path_pfx")
			if _, _, err := ValidateStdioCommand(pathPrefix+allowed, []string{"server.js"}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("path-qualified command %q err=%v, want ErrInvalid", pathPrefix+allowed, err)
			}

			// Non-allowlisted executables must always be rejected.
			nonAllowed := rapid.SampledFrom([]string{"sh", "bash", "zsh", "cmd", "powershell", "curl", "wget", "perl", "ruby", "ruby3", "env", "sudo", ""}).Draw(t, "bad_cmd")
			if _, _, err := ValidateStdioCommand(genMixedCase(t, nonAllowed), nil); !errors.Is(err, ErrInvalid) {
				t.Fatalf("non-allowlisted command %q err=%v, want ErrInvalid", nonAllowed, err)
			}

			// Allowlisted command in mixed case + optional lowercase .exe with safe args succeeds.
			cmd := genMixedCase(t, allowed)
			if rapid.Bool().Draw(t, "with_exe") {
				cmd += ".exe"
			}
			safeArgs := []string{"--version"}
			gotCmd, gotArgs, err := ValidateStdioCommand(genPadSpaces(t)+cmd+genPadSpaces(t), safeArgs)
			if err != nil || gotCmd != cmd || !slices.Equal(gotArgs, safeArgs) {
				t.Fatalf("valid allowlisted command %q failed: got=(%q, %v, %v)", cmd, gotCmd, gotArgs, err)
			}

			// Oversized arg count, oversized arg length, control char, or invalid UTF-8 fails.
			badArgKind := rapid.IntRange(0, 3).Draw(t, "bad_arg_kind")
			var badArgs []string
			switch badArgKind {
			case 0:
				badArgs = make([]string, maxArgsCount+rapid.IntRange(1, 5).Draw(t, "extra_args"))
				for i := range badArgs {
					badArgs[i] = "ok"
				}
			case 1:
				badArgs = []string{strings.Repeat("x", maxArgBytes+rapid.IntRange(1, 32).Draw(t, "extra_bytes"))}
			case 2:
				ctrl := rapid.SampledFrom([]string{"\x00", "\n", "\r", "\x1b", "\x7f"}).Draw(t, "arg_ctrl")
				badArgs = []string{"ok" + ctrl + "arg"}
			default:
				badArgs = []string{"bad\xffutf8"}
			}
			if _, _, err := ValidateStdioCommand(allowed, badArgs); !errors.Is(err, ErrInvalid) {
				t.Fatalf("bad args kind=%d err=%v, want ErrInvalid", badArgKind, err)
			}
		})
	})

	t.Run("interpreter_npx_uvx_forbidden_flags", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			interp := rapid.SampledFrom(sortedMapKeys(interpreterCommands)).Draw(t, "interp")
			interpCase := rapid.IntRange(0, 4).Draw(t, "interp_case")
			var interpArgs []string
			switch interpCase {
			case 0:
				flag := rapid.SampledFrom(sortedMapKeys(forbiddenInterpreterFlags)).Draw(t, "interp_flag")
				interpArgs = []string{genMixedCase(t, flag), "payload"}
			case 1:
				pfx := rapid.SampledFrom(forbiddenInterpreterFlagPrefixes).Draw(t, "interp_pfx")
				val := rapid.StringMatching(`[A-Za-z0-9:./_-]{0,20}`).Draw(t, "interp_val")
				interpArgs = []string{genMixedCase(t, pfx) + val}
			case 2:
				short := rapid.SampledFrom([]string{"-c", "-e", "-p", "-r"}).Draw(t, "interp_short")
				attached := rapid.StringMatching(`[A-Za-z0-9._/'"]{1,16}`).Draw(t, "attached")
				interpArgs = []string{genMixedCase(t, short) + attached}
			case 3:
				// Alpha short-flag cluster containing c, e, p, or r in any position.
				badLetter := rapid.SampledFrom([]string{"c", "e", "p", "r"}).Draw(t, "bad_letter")
				before := genSafeClusterPrefix(t, "cepr", 3)
				after := genSafeClusterPrefix(t, "cepr", 3)
				cluster := "-" + before + genMixedCase(t, badLetter) + after
				interpArgs = []string{cluster, "arg"}
			default:
				// deno / bun eval or repl before "--".
				interp = rapid.SampledFrom([]string{"deno", "bun"}).Draw(t, "js_runtime")
				sub := rapid.SampledFrom([]string{"eval", "repl"}).Draw(t, "subcmd")
				interpArgs = []string{"-q", genMixedCase(t, sub), "1+1"}
			}
			if !isForbiddenInterpreterArg(interp, false, strings.ToLower(strings.TrimSpace(interpArgs[0]))) &&
				!(interpCase == 4 && isForbiddenInterpreterArg(interp, false, strings.ToLower(strings.TrimSpace(interpArgs[1])))) {
				t.Fatalf("isForbiddenInterpreterArg did not reject (%q, %v)", interp, interpArgs)
			}
			if _, _, err := ValidateStdioCommand(genMixedCase(t, interp), interpArgs); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioCommand(%q, %v) err=%v, want ErrInvalid", interp, interpArgs, err)
			}

			// npx forbidden flags, inline =val, attached -c, and alpha clusters containing c.
			npxCase := rapid.IntRange(0, 2).Draw(t, "npx_case")
			var npxArg string
			switch npxCase {
			case 0:
				f := rapid.SampledFrom([]string{"-c", "--call", "--shell", "--registry", "--userconfig"}).Draw(t, "npx_flag")
				if rapid.Bool().Draw(t, "npx_eq") {
					npxArg = genMixedCase(t, f) + "=" + rapid.StringMatching(`[A-Za-z0-9:/._-]{1,12}`).Draw(t, "npx_val")
				} else {
					npxArg = genMixedCase(t, f)
				}
			case 1:
				npxArg = genMixedCase(t, "-c") + rapid.StringMatching(`[A-Za-z0-9._-]{1,10}`).Draw(t, "npx_att")
			default:
				npxArg = "-" + genSafeClusterPrefix(t, "c", 3) + genMixedCase(t, "c") + genSafeClusterPrefix(t, "c", 3)
			}
			if !isForbiddenNpxArg(strings.ToLower(npxArg)) {
				t.Fatalf("isForbiddenNpxArg(%q) = false, want true", strings.ToLower(npxArg))
			}
			if _, _, err := ValidateStdioCommand("npx", []string{npxArg, "pkg"}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioCommand(npx, %q) err=%v, want ErrInvalid", npxArg, err)
			}

			// uvx forbidden flags, inline =val, and attached -f.
			var uvxArg string
			if rapid.Bool().Draw(t, "uvx_attached_f") {
				uvxArg = genMixedCase(t, "-f") + rapid.StringMatching(`[A-Za-z0-9/._-]{1,12}`).Draw(t, "uvx_att")
			} else {
				f := rapid.SampledFrom(sortedMapKeys(forbiddenUvxFlags)).Draw(t, "uvx_flag")
				if rapid.Bool().Draw(t, "uvx_eq") {
					uvxArg = genMixedCase(t, f) + "=" + rapid.StringMatching(`[A-Za-z0-9:/._-]{1,12}`).Draw(t, "uvx_val")
				} else {
					uvxArg = genMixedCase(t, f)
				}
			}
			if !isForbiddenUvxArg(strings.ToLower(uvxArg)) {
				t.Fatalf("isForbiddenUvxArg(%q) = false, want true", strings.ToLower(uvxArg))
			}
			if _, _, err := ValidateStdioCommand("uvx", []string{uvxArg, "pkg"}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioCommand(uvx, %q) err=%v, want ErrInvalid", uvxArg, err)
			}
		})
	})

	t.Run("docker_flags_short_clusters_and_namespaces", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			dockerCase := rapid.IntRange(0, 6).Draw(t, "docker_case")
			var args []string
			switch dockerCase {
			case 0:
				// Forbidden long/short flags with optional =val.
				f := rapid.SampledFrom(sortedMapKeys(forbiddenDockerFlags)).Draw(t, "dk_flag")
				arg := genMixedCase(t, f)
				if rapid.Bool().Draw(t, "dk_eq") {
					arg += "=" + rapid.StringMatching(`[A-Za-z0-9:/._-]{1,12}`).Draw(t, "dk_val")
				}
				args = []string{"run", arg, "alpine"}
			case 1:
				// Clustered short flags with v/V or uppercase H after subcommand.
				var cluster string
				if rapid.Bool().Draw(t, "cluster_v") {
					cluster = "-" + genSafeClusterPrefix(t, "vhc", 2) + genMixedCase(t, "v") + genSafeClusterPrefix(t, "vhc", 2)
				} else {
					cluster = "-" + genSafeClusterPrefix(t, "vhc", 2) + "H" + genSafeClusterPrefix(t, "vhc", 2)
				}
				if !isForbiddenDockerShortFlag(cluster, strings.ToLower(cluster), true) {
					t.Fatalf("isForbiddenDockerShortFlag(%q, true) = false, want true", cluster)
				}
				args = []string{"run", cluster, "alpine"}
			case 2:
				// Attached -v<path> or -H<sock>.
				if rapid.Bool().Draw(t, "att_v") {
					args = []string{"run", genMixedCase(t, "-v") + "/:/host", "alpine"}
				} else {
					args = []string{"-Hunix:///var/run/docker.sock", "ps"}
				}
			case 3:
				// Pre-subcommand -c / clustered c (docker context override).
				sub := rapid.IntRange(0, 2).Draw(t, "pre_c_sub")
				switch sub {
				case 0:
					args = []string{genMixedCase(t, "-c"), "evil-ctx", "run", "alpine"}
				case 1:
					args = []string{genMixedCase(t, "-c") + "evil-ctx", "run", "alpine"}
				default:
					cluster := "-" + genSafeClusterPrefix(t, "vhc", 2) + genMixedCase(t, "c") + genSafeClusterPrefix(t, "vhc", 2)
					args = []string{cluster, "evil-ctx", "run", "alpine"}
				}
			case 4:
				// Restricted namespace flag inline (=host, =container:*, =ns:*).
				nsFlag := rapid.SampledFrom(sortedMapKeys(restrictedDockerNamespaceFlags)).Draw(t, "ns_flag")
				nsVal := rapid.SampledFrom([]string{
					"host",
					"container:" + rapid.StringMatching(`[a-z0-9]{1,10}`).Draw(t, "ctr"),
					"ns:/proc/" + rapid.StringMatching(`[0-9]{1,5}`).Draw(t, "pid") + "/ns/net",
				}).Draw(t, "ns_val")
				if !isDangerousDockerNamespaceValue(strings.ToLower(nsVal)) {
					t.Fatalf("isDangerousDockerNamespaceValue(%q) = false, want true", nsVal)
				}
				args = []string{"run", genMixedCase(t, nsFlag) + "=" + genMixedCase(t, nsVal), "alpine"}
			case 5:
				// Restricted namespace flag split across two tokens.
				nsFlag := rapid.SampledFrom(sortedMapKeys(restrictedDockerNamespaceFlags)).Draw(t, "ns_flag_2")
				nsVal := rapid.SampledFrom([]string{"host", "container:other", "ns:/proc/1/ns/pid"}).Draw(t, "ns_val_2")
				args = []string{"run", genMixedCase(t, nsFlag), genMixedCase(t, nsVal), "alpine"}
			default:
				// Dangling restricted namespace flag with missing value.
				nsFlag := rapid.SampledFrom(sortedMapKeys(restrictedDockerNamespaceFlags)).Draw(t, "ns_dangling")
				args = []string{"run", "alpine", genMixedCase(t, nsFlag)}
			}

			if _, _, err := ValidateStdioCommand("docker", args); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioCommand(docker, %v) err=%v, want ErrInvalid", args, err)
			}

			// Safe docker namespace values (bridge, none) must be accepted.
			safeNSFlag := rapid.SampledFrom(sortedMapKeys(restrictedDockerNamespaceFlags)).Draw(t, "safe_ns_flag")
			safeNSVal := rapid.SampledFrom([]string{"bridge", "none", "private"}).Draw(t, "safe_ns_val")
			if _, _, err := ValidateStdioCommand("docker", []string{"run", "--rm", safeNSFlag, safeNSVal, "mcp/github"}); err != nil {
				t.Fatalf("safe docker namespace %s %s rejected: %v", safeNSFlag, safeNSVal, err)
			}
		})
	})
}

// Regression commits: c8126360c
func TestPropertyValidateStdioEnv(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		badCase := rapid.IntRange(0, 6).Draw(t, "bad_env_case")
		switch badCase {
		case 0:
			// Invalid key syntax.
			badKey := rapid.SampledFrom([]string{"", "1ABC", "FOO-BAR", "FOO.BAR", "FOO BAR", "FOO\u00e9", strings.Repeat("A", 129)}).Draw(t, "bad_key")
			if _, _, err := ValidateStdioEnv(map[string]string{badKey: "val"}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioEnv invalid key %q err=%v, want ErrInvalid", badKey, err)
			}
		case 1:
			// Case-insensitive duplicate env keys.
			sfx := rapid.StringMatching(`[a-z]{3,10}`).Draw(t, "dup_env_sfx")
			k1 := "CUSTOM_" + strings.ToUpper(sfx)
			k2 := "custom_" + sfx
			if _, _, err := ValidateStdioEnv(map[string]string{k1: "1", k2: "2"}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioEnv duplicate (%q, %q) err=%v, want ErrInvalid", k1, k2, err)
			}
		case 2:
			// Prototype keys in any case.
			pk := genMixedCase(t, rapid.SampledFrom([]string{"__proto__", "constructor", "prototype"}).Draw(t, "proto_env"))
			if _, _, err := ValidateStdioEnv(map[string]string{pk: "x"}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioEnv prototype key %q err=%v, want ErrInvalid", pk, err)
			}
		case 3:
			// All forbiddenEnvKeys in any case.
			fk := genMixedCase(t, rapid.SampledFrom(sortedMapKeys(forbiddenEnvKeys)).Draw(t, "forb_env"))
			if _, _, err := ValidateStdioEnv(map[string]string{fk: "x"}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioEnv forbidden key %q err=%v, want ErrInvalid", fk, err)
			}
		case 4:
			// All forbidden prefixes in any case.
			pfx := rapid.SampledFrom([]string{"LINGER_", "TEAMHUB_", "LD_", "DYLD_", "NPM_CONFIG_"}).Draw(t, "forb_env_pfx")
			key := genMixedCase(t, pfx+rapid.StringMatching(`[A-Z0-9_]{1,12}`).Draw(t, "forb_env_sfx"))
			if _, _, err := ValidateStdioEnv(map[string]string{key: "x"}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioEnv forbidden prefix key %q err=%v, want ErrInvalid", key, err)
			}
		case 5:
			// Invalid values: NUL, invalid UTF-8, or > maxSecretValueSize.
			badVal := rapid.SampledFrom([]string{
				"abc\x00def",
				"bad\xffutf8",
				strings.Repeat("v", maxSecretValueSize+1),
			}).Draw(t, "bad_env_val")
			if _, _, err := ValidateStdioEnv(map[string]string{"SAFE_API_KEY": badVal}); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioEnv bad value err=%v, want ErrInvalid", err)
			}
		default:
			// Exceeding maxSecretEntries.
			big := make(map[string]string, maxSecretEntries+1)
			for i := range maxSecretEntries + 1 {
				big[fmt.Sprintf("APP_KEY_%d", i)] = "val"
			}
			if _, _, err := ValidateStdioEnv(big); !errors.Is(err, ErrInvalid) {
				t.Fatalf("ValidateStdioEnv >max entries err=%v, want ErrInvalid", err)
			}
		}

		// Valid env map round-trips cleanly with sorted previews.
		n := rapid.IntRange(1, 8).Draw(t, "valid_env_n")
		valid := make(map[string]string, n)
		for i := range n {
			k := fmt.Sprintf("APP_SECRET_%d_%s", i, rapid.StringMatching(`[A-Z0-9]{1,8}`).Draw(t, fmt.Sprintf("k%d", i)))
			v := rapid.StringMatching(`[A-Za-z0-9._:-]{0,32}`).Draw(t, fmt.Sprintf("v%d", i))
			valid[k] = v
		}
		cleaned, previews, err := ValidateStdioEnv(valid)
		if err != nil {
			t.Fatalf("ValidateStdioEnv(%v) failed: %v", valid, err)
		}
		if !maps.Equal(cleaned, valid) {
			t.Fatalf("ValidateStdioEnv cleaned=%v, want %v", cleaned, valid)
		}
		if len(previews) != len(valid) {
			t.Fatalf("previews len=%d, want %d", len(previews), len(valid))
		}
		for i, p := range previews {
			if p.Kind != "env" || p.MaskedPreview != MaskSecretValue(valid[p.Key]) {
				t.Fatalf("preview[%d] = %+v mismatch", i, p)
			}
			if i > 0 && previews[i-1].Key >= p.Key {
				t.Fatalf("previews not strictly sorted: %q >= %q", previews[i-1].Key, p.Key)
			}
		}
	})
}

// Regression commits: c8126360c
func TestPropertyMaskSecretValueUTF8Safe(t *testing.T) {
	t.Parallel()

	// Pool spanning 1-byte ASCII, 2-byte Latin/Greek, 3-byte Euro/CJK, and 4-byte emoji.
	runePool := []rune{
		'a', 'Z', '0', '9', '-', '_',
		'\u00e9', '\u03b1',
		'\u20ac', '\u4e2d', '\u3042',
		'\U0001f680', '\U0001f511',
	}

	rapid.Check(t, func(t *rapid.T) {
		secretLen := rapid.IntRange(0, 32).Draw(t, "secret_len")
		secretRunes := make([]rune, secretLen)
		for i := range secretLen {
			secretRunes[i] = rapid.SampledFrom(runePool).Draw(t, fmt.Sprintf("r%d", i))
		}
		secretBody := string(secretRunes)

		usePrefix := rapid.Bool().Draw(t, "use_prefix")
		var rawInput string
		var wantPrefix string
		var wantSecret string
		if usePrefix {
			scheme := genMixedCase(t, rapid.SampledFrom([]string{"Bearer", "Basic", "Token"}).Draw(t, "scheme"))
			midSpaces := strings.Repeat(" ", rapid.IntRange(1, 3).Draw(t, "mid_spaces"))
			// Note: if secretBody is empty, TrimSpace strips the space after scheme so strings.Cut finds no space.
			rawInput = genPadSpaces(t) + scheme + midSpaces + secretBody + genPadSpaces(t)
			trimmed := strings.TrimSpace(rawInput)
			if s, rest, ok := strings.Cut(trimmed, " "); ok {
				wantPrefix = s + " "
				wantSecret = strings.TrimSpace(rest)
			} else {
				wantPrefix = ""
				wantSecret = trimmed
			}
		} else {
			rawInput = genPadSpaces(t) + secretBody + genPadSpaces(t)
			wantPrefix = ""
			wantSecret = strings.TrimSpace(rawInput)
		}

		masked := MaskSecretValue(rawInput)
		if !utf8.ValidString(masked) {
			t.Fatalf("MaskSecretValue(%q) produced invalid UTF-8: %q", rawInput, masked)
		}

		wantRunes := []rune(wantSecret)
		var want string
		if len(wantRunes) < 12 {
			want = wantPrefix + "****"
		} else {
			want = wantPrefix + "****" + string(wantRunes[len(wantRunes)-4:])
		}
		if masked != want {
			t.Fatalf("MaskSecretValue(%q) = %q, want %q", rawInput, masked, want)
		}
		if len(wantRunes) >= 12 {
			wantRuneCount := utf8.RuneCountInString(wantPrefix) + 4 + 4
			if gotCount := utf8.RuneCountInString(masked); gotCount != wantRuneCount {
				t.Fatalf("MaskSecretValue(%q) rune count = %d, want %d", rawInput, gotCount, wantRuneCount)
			}
		}
	})
}

// Regression commits: 3a97db9d0
func TestPropertyCredentialAADIsolation(t *testing.T) {
	t.Parallel()

	genAADComponent := func(t *rapid.T, label string) string {
		// Valid AAD components: non-empty, no leading/trailing space, no ':', no control bytes.
		return rapid.StringMatching(`[A-Za-z0-9._-]{1,24}`).Draw(t, label)
	}

	genInvalidAADComponent := func(t *rapid.T, label string) string {
		kind := rapid.IntRange(0, 4).Draw(t, label+"_kind")
		base := rapid.StringMatching(`[A-Za-z0-9_-]{1,8}`).Draw(t, label+"_base")
		switch kind {
		case 0:
			return ""
		case 1:
			return " " + base
		case 2:
			return base + " "
		case 3:
			return base + ":" + base
		default:
			ctrl := rapid.SampledFrom([]string{"\x00", "\n", "\r", "\t", "\x1f", "\x7f"}).Draw(t, label+"_ctrl")
			return base + ctrl + base
		}
	}

	rapid.Check(t, func(t *rapid.T) {
		keyBytes := rapid.SliceOfN(rapid.Byte(), 32, 32).Draw(t, "key")
		box, err := secretbox.New(base64.StdEncoding.EncodeToString(keyBytes))
		if err != nil {
			t.Fatalf("secretbox.New failed: %v", err)
		}
		svc := New(nil, box, nil, nil)

		tenantID := genAADComponent(t, "tenant")
		serverID := genAADComponent(t, "server")
		field := rapid.SampledFrom([]string{"headers", "env"}).Draw(t, "field")

		n := rapid.IntRange(1, 6).Draw(t, "map_len")
		values := make(map[string]string, n)
		for i := range n {
			k := fmt.Sprintf("K%d_%s", i, rapid.StringMatching(`[A-Za-z0-9_-]{1,8}`).Draw(t, fmt.Sprintf("mk%d", i)))
			v := rapid.StringMatching(`[A-Za-z0-9._ -]{1,24}`).Draw(t, fmt.Sprintf("mv%d", i))
			if rapid.Bool().Draw(t, fmt.Sprintf("utf8_%d", i)) {
				v += "\u20ac\U0001f511"
			}
			values[k] = v
		}

		sealed, err := svc.sealStringMap(values, tenantID, serverID, field)
		if err != nil {
			t.Fatalf("sealStringMap failed: %v", err)
		}
		if !secretbox.IsVersioned(sealed) {
			t.Fatalf("sealed ciphertext missing v1 AAD header")
		}

		// Exact AAD round-trip succeeds.
		opened, err := svc.openStringMap(sealed, tenantID, serverID, field)
		if err != nil {
			t.Fatalf("openStringMap with matching AAD failed: %v", err)
		}
		if !maps.Equal(opened, values) {
			t.Fatalf("round-trip mismatch: got=%v want=%v", opened, values)
		}

		// Cross-tenant, cross-server, and cross-field substitution MUST ALWAYS fail.
		otherTenant := tenantID + "_other"
		if _, err := svc.openStringMap(sealed, otherTenant, serverID, field); err == nil {
			t.Fatalf("cross-tenant openStringMap unexpectedly succeeded (%q vs %q)", tenantID, otherTenant)
		}
		otherServer := serverID + "_other"
		if _, err := svc.openStringMap(sealed, tenantID, otherServer, field); err == nil {
			t.Fatalf("cross-server openStringMap unexpectedly succeeded (%q vs %q)", serverID, otherServer)
		}
		otherField := "env"
		if field == "env" {
			otherField = "headers"
		}
		if _, err := svc.openStringMap(sealed, tenantID, serverID, otherField); err == nil {
			t.Fatalf("cross-field openStringMap unexpectedly succeeded (%q vs %q)", field, otherField)
		}

		// Single bit flip in ciphertext or tag MUST fail authentication.
		tampered := slices.Clone(sealed)
		flipIdx := rapid.IntRange(0, len(tampered)-1).Draw(t, "flip_idx")
		tampered[flipIdx] ^= 1 << rapid.IntRange(0, 7).Draw(t, "flip_bit")
		if _, err := svc.openStringMap(tampered, tenantID, serverID, field); err == nil {
			t.Fatalf("bit-flipped ciphertext at byte %d unexpectedly decrypted", flipIdx)
		}

		// Invalid AAD component in any position fails closed on BuildAAD, seal, and open.
		badComp := genInvalidAADComponent(t, "bad_comp")
		badPos := rapid.IntRange(0, 2).Draw(t, "bad_pos")
		tID, sID, fID := tenantID, serverID, field
		switch badPos {
		case 0:
			tID = badComp
		case 1:
			sID = badComp
		default:
			fID = badComp
		}
		if _, err := mcpServerSecretAAD(tID, sID, fID); !errors.Is(err, secretbox.ErrInvalidAADComponent) {
			t.Fatalf("mcpServerSecretAAD(%q, %q, %q) err=%v, want ErrInvalidAADComponent", tID, sID, fID, err)
		}
		if _, err := svc.sealStringMap(values, tID, sID, fID); err == nil {
			t.Fatalf("sealStringMap accepted invalid AAD (%q, %q, %q)", tID, sID, fID)
		}
		if _, err := svc.openStringMap(sealed, tID, sID, fID); err == nil {
			t.Fatalf("openStringMap accepted invalid AAD (%q, %q, %q)", tID, sID, fID)
		}

		// Legacy unversioned box.Seal ciphertext still decrypts via openStringMap.
		rawJSON, err := json.Marshal(values)
		if err != nil {
			t.Fatalf("json.Marshal failed: %v", err)
		}
		legacySealed, err := box.Seal(rawJSON)
		if err != nil {
			t.Fatalf("legacy box.Seal failed: %v", err)
		}
		legacyOpened, err := svc.openStringMap(legacySealed, tenantID, serverID, field)
		if err != nil {
			t.Fatalf("openStringMap failed on legacy ciphertext: %v", err)
		}
		if !maps.Equal(legacyOpened, values) {
			t.Fatalf("legacy round-trip mismatch: got=%v want=%v", legacyOpened, values)
		}

		// Nil service / nil box fail closed with ErrStorageMissing.
		var nilSvc *Service
		if _, err := nilSvc.sealStringMap(values, tenantID, serverID, field); !errors.Is(err, ErrStorageMissing) {
			t.Fatalf("nil service sealStringMap err=%v, want ErrStorageMissing", err)
		}
		if _, err := (&Service{}).openStringMap(sealed, tenantID, serverID, field); !errors.Is(err, ErrStorageMissing) {
			t.Fatalf("nil box openStringMap err=%v, want ErrStorageMissing", err)
		}
	})
}
