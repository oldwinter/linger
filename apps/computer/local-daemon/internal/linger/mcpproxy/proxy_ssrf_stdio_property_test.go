package mcpproxy

import (
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"pgregory.net/rapid"
)

func propMixCase(t *rapid.T, s, label string) string {
	b := []byte(s)
	for i := range b {
		if b[i] >= 'a' && b[i] <= 'z' && rapid.Bool().Draw(t, fmt.Sprintf("%s_up_%d", label, i)) {
			b[i] -= 'a' - 'A'
		} else if b[i] >= 'A' && b[i] <= 'Z' && rapid.Bool().Draw(t, fmt.Sprintf("%s_lo_%d", label, i)) {
			b[i] += 'a' - 'A'
		}
	}
	return string(b)
}

// Commit c8126360c: mcpproxy-header-scrubbing-and-connection-nomination.
func TestPropertyCopyHeadersScrubbingc8126360c(t *testing.T) {
	standardHopByHop := []string{
		"Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization",
		"Te", "Trailer", "Transfer-Encoding", "Upgrade",
	}
	alwaysForbidden := []string{
		"Host", "Authorization", "Content-Length", "Cookie", "Set-Cookie",
		"Forwarded", "Via", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto",
		"X-Linger-Operation-Id", "X-Linger-Execution-Lease-Id", "X-Linger-Internal",
	}
	customPool := []string{
		"Accept", "Content-Type", "Mcp-Session-Id", "X-Custom-Alpha",
		"X-Custom-Beta", "X-Trace-Id", "X-Client-Token", "Cache-Control",
	}

	rapid.Check(t, func(t *rapid.T) {
		source := make(http.Header)

		// Add random always-forbidden and hop-by-hop headers (some non-canonical keys too).
		for _, h := range alwaysForbidden {
			if rapid.Bool().Draw(t, "add_forb_"+h) {
				key := h
				if rapid.Bool().Draw(t, "raw_key_"+h) {
					key = propMixCase(t, h, "forb_"+h)
				}
				source[key] = append(source[key], "val-"+h)
			}
		}
		for _, h := range standardHopByHop {
			if h == "Connection" {
				continue
			}
			if rapid.Bool().Draw(t, "add_hop_"+h) {
				source.Add(h, "hop-"+h)
			}
		}
		// Add an arbitrary X-Linger-* and X-Forwarded-* header with random suffix.
		if rapid.Bool().Draw(t, "rand_linger") {
			suf := rapid.StringMatching(`[A-Za-z0-9-]{1,16}`).Draw(t, "linger_suf")
			source.Add("X-Linger-"+suf, "internal")
		}
		if rapid.Bool().Draw(t, "rand_xfwd") {
			suf := rapid.StringMatching(`[A-Za-z0-9-]{1,16}`).Draw(t, "xfwd_suf")
			source.Add("X-Forwarded-"+suf, "1.2.3.4")
		}

		// Add custom headers and randomly nominate a subset via Connection header values.
		customPresent := make(map[string][]string)
		nominated := make(map[string]bool)
		var connTokens []string
		for _, h := range customPool {
			if !rapid.Bool().Draw(t, "add_custom_"+h) {
				continue
			}
			nVals := rapid.IntRange(1, 2).Draw(t, "nvals_"+h)
			vals := make([]string, nVals)
			for i := range nVals {
				vals[i] = rapid.StringMatching(`[A-Za-z0-9._/-]{1,20}`).Draw(t, fmt.Sprintf("val_%s_%d", h, i))
				source.Add(h, vals[i])
			}
			customPresent[h] = vals
			if rapid.Bool().Draw(t, "nom_"+h) {
				nominated[strings.ToLower(h)] = true
				tok := propMixCase(t, h, "nomtok_"+h)
				if rapid.Bool().Draw(t, "pad_"+h) {
					tok = "  " + tok + " \t "
				}
				connTokens = append(connTokens, tok)
			}
		}
		if len(connTokens) > 0 {
			// Split across 1 or 2 Connection header entries, with occasional empty segments.
			if rapid.Bool().Draw(t, "empty_tok") {
				connTokens = append(connTokens, "", "  ")
			}
			if len(connTokens) > 1 && rapid.Bool().Draw(t, "split_conn") {
				mid := len(connTokens) / 2
				source.Add("Connection", strings.Join(connTokens[:mid], ","))
				source.Add("Connection", strings.Join(connTokens[mid:], ", "))
			} else {
				source.Add("Connection", strings.Join(connTokens, ", "))
			}
		}

		target := make(http.Header)
		copyHeaders(target, source)

		// Verify no forbidden, hop-by-hop, x-linger-*, x-forwarded-*, or nominated header survived.
		for name := range target {
			lower := strings.ToLower(name)
			if lower == "host" || lower == "authorization" || lower == "content-length" ||
				lower == "cookie" || lower == "set-cookie" || lower == "forwarded" || lower == "via" ||
				strings.HasPrefix(lower, "x-forwarded-") || strings.HasPrefix(lower, "x-linger-") ||
				isHopByHopHeader(lower) || nominated[lower] {
				t.Fatalf("forbidden/nominated header %q leaked into target (source Connection=%v)", name, source.Values("Connection"))
			}
		}

		// Verify every non-nominated custom header was preserved verbatim.
		for name, wantVals := range customPresent {
			if nominated[strings.ToLower(name)] {
				if got := target.Values(name); len(got) != 0 {
					t.Fatalf("nominated header %q was not stripped: got %v", name, got)
				}
				continue
			}
			gotVals := target.Values(name)
			if !slices.Equal(gotVals, wantVals) {
				t.Fatalf("header %q values = %v, want %v", name, gotVals, wantVals)
			}
		}
	})
}

// Commit c8126360c: mcpproxy-external-url-ssrf-validation.
func TestPropertyValidateExternalMCPURLSSRFc8126360c(t *testing.T) {
	t.Run("url_validation", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			var rawURL string
			switch rapid.IntRange(0, 11).Draw(t, "url_case") {
			case 0:
				// Empty or whitespace.
				rawURL = rapid.SampledFrom([]string{"", " ", "\t\r\n"}).Draw(t, "empty")
			case 1:
				// Over 2048 bytes.
				extra := rapid.IntRange(1, 256).Draw(t, "extra")
				prefix := "https://api.example.com/"
				rawURL = prefix + strings.Repeat("a", 2048-len(prefix)+extra)
			case 2:
				// Embedded userinfo.
				rawURL = "https://user:pass@api.example.com/mcp"
			case 3:
				// Fragment present.
				rawURL = "https://api.example.com/mcp#" + rapid.StringMatching(`[a-z0-9]{1,10}`).Draw(t, "frag")
			case 4:
				// Non-https scheme.
				scheme := rapid.SampledFrom([]string{"http", "ftp", "file", "ws", "wss", "gopher", "data"}).Draw(t, "scheme")
				rawURL = scheme + "://api.example.com/mcp"
			case 5:
				// Dot-only or trailing-dot local/metadata hosts.
				host := rapid.SampledFrom([]string{
					".", "..", "...",
					"localhost.", "localhost..", "sub.localhost...",
					"printer.local.", "svc.internal..", "box.home.arpa.",
					"metadata.google.internal..", "metadata.goog.",
					"instance-data.ec2.internal..", "metadata.azure.internal.",
					"metadata.aws.internal..",
				}).Draw(t, "dot_host")
				rawURL = "https://" + propMixCase(t, host, "dot") + "/mcp"
			case 6:
				// Zoned IPv6 literals.
				zone := rapid.StringMatching(`[a-z0-9]{1,6}`).Draw(t, "zone")
				ip6 := rapid.SampledFrom([]string{"fe80::1", "::1", "2001:4860:4860::8888"}).Draw(t, "z_ip6")
				rawURL = "https://[" + ip6 + "%25" + zone + "]/mcp"
			case 7:
				// Non-canonical numeric IPv4 literals.
				host := rapid.SampledFrom([]string{
					"2130706433", "2852039166", "0x7f000001", "0x7f.0.0.1",
					"0177.0.0.1", "0177.0000.0000.0001", "127.1", "10.1", "169.254.169.254..",
					"0x7f000001..",
				}).Draw(t, "noncanon")
				rawURL = "https://" + host + "/mcp"
			case 8:
				// Arbitrary non-public/special-use IP literals.
				ip := rapid.SampledFrom([]string{
					"0.0.0.0", "0.1.2.3", "10.0.0.1", "100.64.0.1", "100.100.100.200",
					"127.0.0.1", "169.254.169.254", "172.16.0.1", "192.0.0.1", "192.0.2.1",
					"192.88.99.1", "192.168.1.1", "198.18.0.1", "198.51.100.1", "203.0.113.1",
					"224.0.0.1", "240.0.0.1", "255.255.255.255",
					"[::]", "[::1]", "[::ffff:127.0.0.1]", "[::ffff:169.254.169.254]",
					"[64:ff9b::1.1.1.1]", "[64:ff9b:1::1]", "[100::1]", "[2001::1]",
					"[2001:2::1]", "[2001:10::1]", "[2001:20::1]", "[2001:db8::1]",
					"[2002:0101:0101::1]", "[3fff::1]", "[5f00::1]", "[fc00::1]",
					"[fd00:ec2::254]", "[fe80::1]", "[fec0::1]", "[ff02::1]",
				}).Draw(t, "nonpub_ip")
				rawURL = "https://" + ip + "/mcp"
			case 9:
				// Valid public HTTPS URL (hostname or public IP literal).
				host := rapid.SampledFrom([]string{
					"mcp.example.com", "api.github.com", "1.1.1.1", "8.8.8.8",
					"93.184.216.34", "[2606:2800:220:1:248:1893:25c8:1946]",
				}).Draw(t, "pub_host")
				port := rapid.SampledFrom([]string{"", ":443", ":8443"}).Draw(t, "port")
				path := "/" + rapid.StringMatching(`[a-z0-9/_-]{0,30}`).Draw(t, "path")
				rawURL = "https://" + host + port + path
			case 10:
				// Random IPv4 literal under https://.
				var b [4]byte
				for i := range b {
					b[i] = byte(rapid.IntRange(0, 255).Draw(t, fmt.Sprintf("v4_%d", i)))
				}
				rawURL = "https://" + netip.AddrFrom4(b).String() + "/mcp"
			default:
				rawURL = rapid.String().Draw(t, "arb_url")
			}

			gotURL, err := ValidateExternalMCPURL(rawURL, false)

			// Independent specification oracle.
			trimmed := strings.TrimSpace(rawURL)
			wantOK := false
			if trimmed != "" && len(trimmed) <= 2048 {
				if parsed, parseErr := url.Parse(trimmed); parseErr == nil {
					if parsed.User == nil && parsed.Fragment == "" && strings.EqualFold(parsed.Scheme, "https") {
						rawHost := parsed.Hostname()
						if netaddr.NormalizeHost(rawHost) != "" && netaddr.ValidatePublicHostSyntax(rawHost) == nil {
							wantOK = true
						}
					}
				}
			}

			if wantOK {
				if err != nil || gotURL == nil {
					t.Fatalf("ValidateExternalMCPURL(%q, false) err=%v, want success", rawURL, err)
				}
				if gotURL.Scheme != "https" {
					t.Fatalf("normalized scheme = %q, want https", gotURL.Scheme)
				}
			} else {
				if !errors.Is(err, ErrSSRFBlocked) {
					t.Fatalf("ValidateExternalMCPURL(%q, false) = (%v, %v), want ErrSSRFBlocked", rawURL, gotURL, err)
				}
			}
		})
	})

	t.Run("is_public_ip_parity", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			var addr netip.Addr
			switch rapid.IntRange(0, 4).Draw(t, "ip_kind") {
			case 0:
				var b [4]byte
				for i := range b {
					b[i] = byte(rapid.IntRange(0, 255).Draw(t, fmt.Sprintf("o_%d", i)))
				}
				addr = netip.AddrFrom4(b)
			case 1:
				var b [16]byte
				for i := range b {
					b[i] = byte(rapid.IntRange(0, 255).Draw(t, fmt.Sprintf("v6_%d", i)))
				}
				addr = netip.AddrFrom16(b)
			case 2:
				// IPv4-mapped IPv6.
				var b [16]byte
				b[10] = 0xff
				b[11] = 0xff
				for i := 12; i < 16; i++ {
					b[i] = byte(rapid.IntRange(0, 255).Draw(t, fmt.Sprintf("m_%d", i)))
				}
				addr = netip.AddrFrom16(b)
			case 3:
				// Zoned IPv6 must always return false.
				addr = netip.MustParseAddr("2606:2800:220:1:248:1893:25c8:1946").WithZone("en0")
			default:
				// Invalid zero Addr.
				addr = netip.Addr{}
			}
			got := IsPublicIP(addr)
			want := netaddr.IsPublicIP(addr)
			if got != want {
				t.Fatalf("IsPublicIP(%v) = %v, want %v", addr, got, want)
			}
			if addr.Zone() != "" && got {
				t.Fatalf("zoned addr %v accepted as public", addr)
			}
		})
	})
}

// Commit c8126360c: mcpproxy-stdio-command-and-env-policy.
func TestPropertyValidateStdioServerAndSanitizeEnvc8126360c(t *testing.T) {
	allowedList := []string{"npx", "uvx", "node", "python", "python3", "deno", "bun", "docker", "mcp-proxy"}
	interpreters := []string{"node", "python", "python3", "deno", "bun"}
	forbiddenEnvList := make([]string, 0, len(forbiddenStdioEnvKeys))
	for k := range forbiddenStdioEnvKeys {
		forbiddenEnvList = append(forbiddenEnvList, k)
	}
	slices.Sort(forbiddenEnvList)

	t.Run("command_approval_and_path_qualification", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			approved := rapid.Bool().Draw(t, "approved")
			var cmd string
			wantCmdOK := false
			switch rapid.IntRange(0, 4).Draw(t, "cmd_case") {
			case 0:
				base := rapid.SampledFrom(allowedList).Draw(t, "allowed")
				cmd = propMixCase(t, base, "cmd")
				if rapid.Bool().Draw(t, "exe") {
					cmd += propMixCase(t, ".exe", "exe_ext")
				}
				wantCmdOK = true
			case 1:
				// Path-qualified allowlisted command must be rejected.
				base := rapid.SampledFrom(allowedList).Draw(t, "path_base")
				prefix := rapid.SampledFrom([]string{"/usr/bin/", "./", "../", `C:\bin\`, `bin\`}).Draw(t, "prefix")
				cmd = prefix + base
			case 2:
				// Non-allowlisted executable.
				cmd = rapid.SampledFrom([]string{"sh", "bash", "zsh", "curl", "wget", "perl", "ruby", "python3.11", "powershell"}).Draw(t, "disallowed")
			case 3:
				cmd = ""
			default:
				cmd = rapid.StringMatching(`[a-z0-9_/-]{1,24}`).Draw(t, "rand_cmd")
				trimmed := strings.TrimSpace(cmd)
				lower := strings.TrimSuffix(strings.ToLower(trimmed), ".exe")
				wantCmdOK = trimmed != "" && !strings.ContainsAny(trimmed, `/\`) && AllowedStdioCommands[lower]
			}

			name := "valid_server"
			wantNameOK := true
			if rapid.Bool().Draw(t, "bad_name") {
				name = rapid.SampledFrom([]string{"computer", "BROWSER", "linger_teamhub_collaboration", "-bad", "", "a/b"}).Draw(t, "bname")
				wantNameOK = false
			}

			err := ValidateStdioServer(StdioServerSpec{
				Name:     name,
				Command:  cmd,
				Approved: approved,
			})
			wantOK := approved && wantCmdOK && wantNameOK
			if (err == nil) != wantOK {
				t.Fatalf("ValidateStdioServer(name=%q, cmd=%q, approved=%v) err=%v, wantOK=%v", name, cmd, approved, err, wantOK)
			}
			if !wantOK && !errors.Is(err, ErrStdioPolicyViolation) {
				t.Fatalf("err=%v, want ErrStdioPolicyViolation", err)
			}
		})
	})

	t.Run("interpreter_args_forbidden_and_safe", func(t *testing.T) {
		longFlags := []string{
			"--eval", "--print", "--require", "--import", "--loader", "--experimental-loader", "--preload",
		}
		rapid.Check(t, func(t *rapid.T) {
			cmd := rapid.SampledFrom(interpreters).Draw(t, "interp")
			var args []string
			var wantOK bool

			switch rapid.IntRange(0, 6).Draw(t, "arg_case") {
			case 0:
				// Forbidden long flag exact or =val form.
				flag := rapid.SampledFrom(longFlags).Draw(t, "lflag")
				if rapid.Bool().Draw(t, "with_eq") {
					flag += "=code()"
				}
				args = []string{propMixCase(t, flag, "lf")}
				wantOK = false
			case 1:
				// Attached short flag -c..., -e..., -p..., -r...
				ch := rapid.SampledFrom([]string{"c", "e", "p", "r"}).Draw(t, "short")
				rest := rapid.StringMatching(`[A-Za-z0-9_./=]{0,12}`).Draw(t, "rest")
				args = []string{"-" + propMixCase(t, ch, "sc") + rest}
				wantOK = false
			case 2:
				// Alpha-clustered short flags containing at least one of c/e/p/r.
				safeChars := "abdfghijklmnoqstuvwxyz"
				badChar := rapid.SampledFrom([]string{"c", "e", "p", "r"}).Draw(t, "cluster_bad")
				preLen := rapid.IntRange(1, 3).Draw(t, "pre_len")
				postLen := rapid.IntRange(0, 3).Draw(t, "post_len")
				var b strings.Builder
				b.WriteByte('-')
				for i := range preLen {
					b.WriteByte(safeChars[rapid.IntRange(0, len(safeChars)-1).Draw(t, fmt.Sprintf("pre_%d", i))])
				}
				b.WriteString(badChar)
				for i := range postLen {
					b.WriteByte(safeChars[rapid.IntRange(0, len(safeChars)-1).Draw(t, fmt.Sprintf("post_%d", i))])
				}
				args = []string{propMixCase(t, b.String(), "cluster")}
				wantOK = false
			case 3:
				// deno/bun "eval"/"repl" before "--" must be rejected even after leading flags;
				// after "--" (or for non-deno/bun interpreters) it is allowed.
				idx := rapid.IntRange(0, 2).Draw(t, "eval_idx")
				switch idx {
				case 0:
					args = []string{propMixCase(t, "eval", "ev"), "1+1"}
					wantOK = !(cmd == "deno" || cmd == "bun")
				case 1:
					args = []string{"--quiet", propMixCase(t, "eval", "ev"), "1+1"}
					wantOK = !(cmd == "deno" || cmd == "bun")
				default:
					args = []string{"run", "--", propMixCase(t, "eval", "ev")}
					wantOK = true
				}
			case 4:
				// Safe single-dash alpha cluster with NO c/e/p/r.
				safeChars := "abdfghijklmnoqstuvwxyz"
				n := rapid.IntRange(1, 4).Draw(t, "safe_len")
				var b strings.Builder
				b.WriteByte('-')
				for i := range n {
					b.WriteByte(safeChars[rapid.IntRange(0, len(safeChars)-1).Draw(t, fmt.Sprintf("sf_%d", i))])
				}
				args = []string{b.String(), "server.js"}
				wantOK = true
			case 5:
				// Control character in arg.
				args = []string{"server.js", "bad\x00arg"}
				wantOK = false
			default:
				args = []string{"server.mjs", "--port", "3000"}
				wantOK = true
			}

			err := ValidateStdioServer(StdioServerSpec{
				Name:     "interp_srv",
				Command:  cmd,
				Args:     args,
				Approved: true,
			})
			if (err == nil) != wantOK {
				t.Fatalf("ValidateStdioServer(%s %v) err=%v, wantOK=%v", cmd, args, err, wantOK)
			}
			if !wantOK && !errors.Is(err, ErrStdioPolicyViolation) {
				t.Fatalf("err=%v, want ErrStdioPolicyViolation", err)
			}
		})
	})

	t.Run("npx_and_docker_args", func(t *testing.T) {
		nsFlags := []string{"--pid", "--net", "--network", "--ipc", "--uts", "--userns", "--cgroupns"}
		dockerForb := []string{"--privileged", "-v", "--volume", "--volumes-from", "--mount", "--cap-add", "--security-opt", "--device", "--host"}

		rapid.Check(t, func(t *rapid.T) {
			if rapid.Bool().Draw(t, "is_npx") {
				var args []string
				var wantOK bool
				switch rapid.IntRange(0, 3).Draw(t, "npx_case") {
				case 0:
					args = []string{propMixCase(t, "-c", "npxc"), "echo hi"}
					wantOK = false
				case 1:
					args = []string{propMixCase(t, "-c", "npxca") + rapid.StringMatching(`[a-z0-9]+`).Draw(t, "npxc_suf")}
					wantOK = false
				case 2:
					arg := propMixCase(t, "--call", "npxcall")
					if rapid.Bool().Draw(t, "call_eq") {
						arg += "=echo"
					}
					args = []string{arg}
					wantOK = false
				default:
					args = []string{"-y", "@modelcontextprotocol/server-memory"}
					wantOK = true
				}
				err := ValidateStdioServer(StdioServerSpec{Name: "npx_srv", Command: "npx", Args: args, Approved: true})
				if (err == nil) != wantOK {
					t.Fatalf("npx args=%v err=%v, wantOK=%v", args, err, wantOK)
				}
				return
			}

			// Docker cases.
			var args []string
			var wantOK bool
			switch rapid.IntRange(0, 5).Draw(t, "docker_case") {
			case 0:
				flag := rapid.SampledFrom(dockerForb).Draw(t, "dforb")
				if flag != "-v" && rapid.Bool().Draw(t, "deq") {
					flag += "=foo"
				}
				args = []string{"run", propMixCase(t, flag, "df"), "mcp-image"}
				wantOK = false
			case 1:
				// -v<attached> or -H / -H<attached>.
				if rapid.Bool().Draw(t, "use_v") {
					args = []string{"run", "-v/etc:/mnt", "mcp-image"}
				} else if rapid.Bool().Draw(t, "bare_H") {
					args = []string{"-H", "tcp://127.0.0.1:2375", "run", "mcp-image"}
				} else {
					args = []string{"-Hunix:///var/run/docker.sock", "run", "mcp-image"}
				}
				wantOK = false
			case 2:
				// Restricted namespace flag with =host or =container:*.
				nsFlag := propMixCase(t, rapid.SampledFrom(nsFlags).Draw(t, "ns_eq_flag"), "ns")
				nsVal := "host"
				if rapid.Bool().Draw(t, "container_ns") {
					nsVal = "container:" + rapid.StringMatching(`[a-z0-9_-]{1,12}`).Draw(t, "cid")
				}
				args = []string{"run", nsFlag + "=" + propMixCase(t, nsVal, "nsv"), "mcp-image"}
				wantOK = false
			case 3:
				// Restricted namespace flag in two-token adjacent form: ["--net", "host"] or ["--pid", "container:x"].
				nsFlag := propMixCase(t, rapid.SampledFrom(nsFlags).Draw(t, "ns_adj_flag"), "nsa")
				nsVal := "host"
				if rapid.Bool().Draw(t, "container_adj") {
					nsVal = "container:" + rapid.StringMatching(`[a-z0-9_-]{1,12}`).Draw(t, "cid2")
				}
				args = []string{"run", nsFlag, propMixCase(t, nsVal, "nsav"), "mcp-image"}
				wantOK = false
			case 4:
				// Restricted namespace flag paired with safe value.
				nsFlag := rapid.SampledFrom(nsFlags).Draw(t, "ns_safe_flag")
				nsVal := rapid.SampledFrom([]string{"none", "bridge", "private"}).Draw(t, "ns_safe_val")
				if rapid.Bool().Draw(t, "safe_eq") {
					args = []string{"run", nsFlag + "=" + nsVal, "mcp-image"}
				} else {
					args = []string{"run", nsFlag, nsVal, "mcp-image"}
				}
				wantOK = true
			default:
				args = []string{"run", "--rm", "-i", "mcp-image"}
				wantOK = true
			}
			err := ValidateStdioServer(StdioServerSpec{Name: "docker_srv", Command: "docker", Args: args, Approved: true})
			if (err == nil) != wantOK {
				t.Fatalf("docker args=%v err=%v, wantOK=%v", args, err, wantOK)
			}
		})
	})

	t.Run("env_policy_and_sanitize_env", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			forbKey := propMixCase(t, rapid.SampledFrom(forbiddenEnvList).Draw(t, "forb_env"), "fk")
			lingerKey := propMixCase(t, "LINGER_"+rapid.StringMatching(`[A-Z0-9_]{1,10}`).Draw(t, "lkey"), "lk")
			teamhubKey := propMixCase(t, "TEAMHUB_"+rapid.StringMatching(`[A-Z0-9_]{1,10}`).Draw(t, "tkey"), "tk")
			safeKey := "CUSTOM_" + rapid.StringMatching(`[A-Z0-9_]{1,10}`).Draw(t, "skey")
			safeVal := rapid.StringMatching(`[A-Za-z0-9_.:/-]{1,20}`).Draw(t, "sval")

			// Every forbidden / LINGER_* / TEAMHUB_* key must be rejected by ValidateStdioServer.
			for _, badKey := range []string{forbKey, lingerKey, teamhubKey} {
				err := ValidateStdioServer(StdioServerSpec{
					Name:     "env_srv",
					Command:  "node",
					Args:     []string{"index.js"},
					Env:      map[string]string{badKey: "x"},
					Approved: true,
				})
				if !errors.Is(err, ErrStdioPolicyViolation) {
					t.Fatalf("ValidateStdioServer accepted forbidden env key %q (err=%v)", badKey, err)
				}
			}

			// Safe key is accepted by ValidateStdioServer.
			if err := ValidateStdioServer(StdioServerSpec{
				Name:     "env_srv",
				Command:  "node",
				Args:     []string{"index.js"},
				Env:      map[string]string{safeKey: safeVal},
				Approved: true,
			}); err != nil {
				t.Fatalf("ValidateStdioServer rejected safe env key %q: %v", safeKey, err)
			}

			// SanitizeStdioEnv never forwards forbidden/LINGER_*/TEAMHUB_* from explicitEnv,
			// and never leaks ambient secrets from baseEnv (while preserving safeBaseEnvKeys like HOME and PATH from baseEnv).
			baseEnv := map[string]string{
				"PATH":           "/usr/bin:/bin",
				"HOME":           "/home/tester",
				"LC_ALL":         "C.UTF-8",
				"OPENAI_API_KEY": "sk-secret-from-parent",
				"LD_PRELOAD":     "/evil.so",
				lingerKey:        "daemon-secret",
				teamhubKey:       "hub-secret",
			}
			explicitEnv := map[string]string{
				forbKey:     "injected",
				lingerKey:   "injected-linger",
				teamhubKey:  "injected-teamhub",
				safeKey:     safeVal,
				"BAD-KEY!1": "invalid",
			}

			clean := SanitizeStdioEnv(baseEnv, explicitEnv)
			for k, v := range clean {
				upper := strings.ToUpper(k)
				if strings.HasPrefix(upper, "LINGER_") || strings.HasPrefix(upper, "TEAMHUB_") {
					t.Fatalf("SanitizeStdioEnv leaked internal env %q=%q", k, v)
				}
				if upper == "OPENAI_API_KEY" || upper == "LD_PRELOAD" || k == "BAD-KEY!1" {
					t.Fatalf("SanitizeStdioEnv leaked unsafe env %q=%q", k, v)
				}
				// Explicit overrides of trusted base keys (PATH and HOME) must never
				// overwrite their baseEnv values.
				if upper == "PATH" && v != "/usr/bin:/bin" {
					t.Fatalf("SanitizeStdioEnv allowed explicit PATH override: %q", v)
				}
				if upper == "HOME" && v != "/home/tester" {
					t.Fatalf("SanitizeStdioEnv allowed explicit HOME override: %q", v)
				}
				// Any forbidden key not inherited from baseEnv must never appear at all.
				if forbiddenStdioEnvKeys[upper] && upper != "PATH" && upper != "HOME" {
					t.Fatalf("SanitizeStdioEnv forwarded forbidden key %q=%q", k, v)
				}
			}
			if clean[safeKey] != safeVal {
				t.Fatalf("SanitizeStdioEnv dropped safe explicit key %q", safeKey)
			}
			if clean["HOME"] != "/home/tester" || clean["LC_ALL"] != "C.UTF-8" {
				t.Fatalf("SanitizeStdioEnv dropped safe base keys: %+v", clean)
			}
		})
	})
}
