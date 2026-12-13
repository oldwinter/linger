package agentpackage

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"strings"
	"testing"
	"unicode/utf8"

	"pgregory.net/rapid"
)

func buildTestZIP(t *rapid.T, entries []struct {
	name string
	mode fs.FileMode
	body []byte
}) []byte {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		hdr := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
		if e.mode != 0 {
			hdr.SetMode(e.mode)
		} else {
			hdr.SetMode(0o644)
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatalf("zip CreateHeader(%q): %v", e.name, err)
		}
		if _, err := w.Write(e.body); err != nil {
			t.Fatalf("zip Write(%q): %v", e.name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip Close: %v", err)
	}
	return buf.Bytes()
}

func randomASCIICase(t *rapid.T, s string, label string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := range len(s) {
		ch := s[i]
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') {
			if rapid.Bool().Draw(t, fmt.Sprintf("%s_upper_%d", label, i)) {
				b.WriteString(strings.ToUpper(string(ch)))
			} else {
				b.WriteString(strings.ToLower(string(ch)))
			}
		} else {
			b.WriteByte(ch)
		}
	}
	return b.String()
}

// Regression commits: 29aa9e58e
func TestPropertyScannerDetectsRunTokens(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		// Assemble prefix dynamically so test source never embeds literal token prefixes.
		prefix := rapid.SampledFrom([]string{"th_" + "run_", "th_" + "agent_", "th_" + "sess_", "th_" + "svc_"}).Draw(t, "prefix")
		payload := rapid.StringMatching(`[A-Za-z0-9_-]{8,32}`).Draw(t, "payload")
		// Ensure trailing word char so regex \b matches cleanly on realistic base64url payloads.
		sigCore := rapid.StringMatching(`[A-Za-z0-9_-]{7,32}`).Draw(t, "sigCore")
		sigEnd := rapid.StringMatching(`[A-Za-z0-9_]`).Draw(t, "sigEnd")
		token := prefix + payload + "." + sigCore + sigEnd

		lead := rapid.SampledFrom([]string{"", "token=", "Bearer ", `{"t":"`, "use `", "see "}).Draw(t, "lead")
		trail := rapid.SampledFrom([]string{"", " ", "\n", `"}`, "`", ";"}).Draw(t, "trail")
		content := lead + token + trail

		findings := ScanContent("SOUL.md", content)
		if len(findings) == 0 {
			t.Fatalf("ScanContent missed embedded token (prefix=%q, len=%d)", prefix, len(token))
		}
		foundCritical := false
		for _, f := range findings {
			if f.Severity == "critical" && f.Rule == "linger_credential" {
				foundCritical = true
			}
			if strings.Contains(f.MaskedLocation, token) {
				t.Fatalf("SecretFinding leaked raw token in MaskedLocation: %q", f.MaskedLocation)
			}
		}
		if !foundCritical {
			t.Fatalf("expected critical linger_credential finding, got %+v", findings)
		}
	})
}

// Regression commits: f5e41fbde, 6d5838d80
func TestPropertySecretScannerObfuscationAndGoogleOAuth(t *testing.T) {
	t.Parallel()

	t.Run("google_oauth_webhooks_urls_keys_and_obfuscation", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			kind := rapid.IntRange(0, 8).Draw(t, "secretKind")
			var secret string
			var rawLeakCheck string
			switch kind {
			case 0:
				// Google OAuth access token.
				body := rapid.StringMatching(`[0-9A-Za-z_-]{20,36}`).Draw(t, "gAccess")
				secret = "ya" + "29." + body
				rawLeakCheck = body
			case 1:
				// Google OAuth refresh token.
				body := rapid.StringMatching(`[0-9A-Za-z_-]{20,36}`).Draw(t, "gRefresh")
				secret = "1" + "//" + body
				rawLeakCheck = body
			case 2:
				// Google OAuth client secret.
				body := rapid.StringMatching(`[0-9A-Za-z_-]{20,36}`).Draw(t, "gClient")
				secret = "GOC" + "SPX-" + body
				rawLeakCheck = body
			case 3:
				// Mixed-case Slack webhook URL.
				schemeHost := randomASCIICase(t, "https://hooks.slack.com", "slackHost")
				tail := rapid.StringMatching(`[A-Z0-9]{8}/[A-Z0-9]{8}/[A-Za-z0-9]{16}`).Draw(t, "slackTail")
				secret = schemeHost + "/services/" + tail
				rawLeakCheck = tail
			case 4:
				// Mixed-case Discord webhook URL.
				schemeHost := randomASCIICase(t, "https://discord.com", "discordHost")
				id := rapid.StringMatching(`[0-9]{18}`).Draw(t, "discID")
				tok := rapid.StringMatching(`[A-Za-z0-9_-]{24}`).Draw(t, "discTok")
				secret = schemeHost + "/api/webhooks/" + id + "/" + tok
				rawLeakCheck = tok
			case 5:
				// Credentialed URL across supported schemes.
				scheme := rapid.SampledFrom([]string{
					"https", "wss", "postgres", "postgresql", "redis", "rediss",
					"mongodb", "mongodb+srv", "amqps", "sftp", "ssh", "smtps", "ldaps",
				}).Draw(t, "scheme")
				pass := rapid.StringMatching(`[A-Za-z0-9]{12,20}`).Draw(t, "urlPass")
				secret = scheme + "://svc:" + pass + "@relay.example.com/path"
				rawLeakCheck = pass
			case 6:
				// URL query or #fragment secret param.
				sep := rapid.SampledFrom([]string{"?", "#"}).Draw(t, "urlSep")
				param := rapid.SampledFrom([]string{"token", "access_token", "api_key", "secret"}).Draw(t, "param")
				val := rapid.StringMatching(`[A-Za-z0-9]{12,24}`).Draw(t, "paramVal")
				secret = "https://app.example.com/cb" + sep + param + "=" + val
				rawLeakCheck = val
			case 7:
				// PEM private key (mixed case) or PuTTY private key.
				if rapid.Bool().Draw(t, "putty") {
					ver := rapid.SampledFrom([]string{"2", "3"}).Draw(t, "puttyVer")
					secret = "PuTTY-User-Key-File-" + ver + ": ssh-ed25519"
					rawLeakCheck = secret
				} else {
					header := randomASCIICase(t, "-----BEGIN "+"RSA PRIVATE KEY-----", "pem")
					secret = header
					rawLeakCheck = header
				}
			default:
				// Env secret assignment (using non-placeholder high-alpha value).
				keyName := rapid.SampledFrom([]string{"API_KEY", "BOT_TOKEN", "CLIENT_SECRET", "PASSWORD"}).Draw(t, "envKey")
				val := "prod_" + rapid.StringMatching(`[A-Za-z0-9]{12,20}`).Draw(t, "envVal")
				secret = keyName + "=" + val
				rawLeakCheck = val
			}

			// 1. Plain detection and zero raw-secret leakage.
			if !matchesConcreteSecret(secret) {
				t.Fatalf("matchesConcreteSecret missed secret kind=%d", kind)
			}
			plainFindings := ScanContent("SOUL.md", "note: "+secret)
			if len(plainFindings) == 0 {
				t.Fatalf("ScanContent missed plain secret kind=%d", kind)
			}
			for _, f := range plainFindings {
				if strings.Contains(f.MaskedLocation, rawLeakCheck) {
					t.Fatalf("finding leaked raw secret in MaskedLocation: %q", f.MaskedLocation)
				}
			}

			// 2. Base64-encoded across all 4 encodings (Std, RawStd, URL, RawURL).
			encChoice := rapid.IntRange(0, 3).Draw(t, "b64Enc")
			encs := []*base64.Encoding{
				base64.StdEncoding,
				base64.RawStdEncoding,
				base64.URLEncoding,
				base64.RawURLEncoding,
			}
			b64 := encs[encChoice].EncodeToString([]byte(secret))
			decoded, ok := decodePrintableBase64(b64)
			if !ok || decoded != secret {
				t.Fatalf("decodePrintableBase64 failed for encoding %d", encChoice)
			}
			b64Findings := ScanContent("SOUL.md", "blob: "+b64)
			if len(b64Findings) == 0 {
				t.Fatalf("ScanContent missed Base64-encoded secret kind=%d enc=%d", kind, encChoice)
			}

			// 3. Percent-encoded detection (single and double encoding) for Anthropic/GitHub keys.
			antBody := rapid.StringMatching(`[A-Za-z0-9]{16,24}`).Draw(t, "antBody")
			antSecret := "sk" + "-ant-" + antBody
			// Percent-encode specific bytes (including '-' -> %2D and a chosen body byte) so the
			// string genuinely contains percent-escapes rather than unescaped RFC 3986 chars.
			pctSingle := strings.ReplaceAll(antSecret, "-", "%2D")
			if !matchesPercentEncodedSecret(pctSingle) {
				t.Fatalf("matchesPercentEncodedSecret missed single percent-encoded secret")
			}
			if len(ScanContent("SOUL.md", "v="+pctSingle)) == 0 {
				t.Fatalf("ScanContent missed single percent-encoded secret")
			}
			pctDouble := strings.ReplaceAll(antSecret, "-", "%252D")
			if !matchesPercentEncodedSecret(pctDouble) {
				t.Fatalf("matchesPercentEncodedSecret missed double percent-encoded secret")
			}
			if len(ScanContent("SOUL.md", "v="+pctDouble)) == 0 {
				t.Fatalf("ScanContent missed double percent-encoded secret")
			}

			// 4. Inline \uXXXX / \xXX escape detection and JSON-escaped secret detection.
			inlineEsc := `sk\u002dant\x2d` + antBody
			unesc, changed := decodeInlineEscapes(inlineEsc)
			if !changed || unesc != antSecret {
				t.Fatalf("decodeInlineEscapes(%q) = (%q, %v), want (%q, true)", inlineEsc, unesc, changed, antSecret)
			}
			if len(ScanContent("SOUL.md", "key: "+inlineEsc)) == 0 {
				t.Fatalf("ScanContent missed inline-escaped secret")
			}
			jsonPayload := `{"nested":{"k":"` + `sk\u002dant\u002d` + antBody + `"}}`
			var parsed any
			if err := json.Unmarshal([]byte(jsonPayload), &parsed); err != nil {
				t.Fatalf("unmarshal json payload: %v", err)
			}
			if len(collectDecodedJSONScanLines(parsed)) == 0 {
				t.Fatalf("collectDecodedJSONScanLines returned empty slice")
			}
			if len(ScanContent("config.json", jsonPayload)) == 0 {
				t.Fatalf("ScanContent missed JSON-escaped secret")
			}
		})
	})

	t.Run("benign_placeholders_vs_high_entropy_bypass_prevention", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// ${ENV_VAR} templates are always benign placeholders and produce 0 findings.
			varName := rapid.StringMatching(`[A-Z][A-Z0-9_]{1,20}`).Draw(t, "varName")
			tmpl := "${" + varName + "}"
			if !isBenignPlaceholder(tmpl) {
				t.Fatalf("isBenignPlaceholder(%q) = false, want true", tmpl)
			}
			if findings := ScanContent("SOUL.md", "API_KEY="+tmpl); len(findings) != 0 {
				t.Fatalf("benign env template produced findings: %+v", findings)
			}

			// Exact trimmed unset/none/null/false/true are benign only on exact match.
			exactWord := rapid.SampledFrom([]string{"unset", "none", "null", "false", "true"}).Draw(t, "exactWord")
			casedExact := randomASCIICase(t, exactWord, "exact")
			if !isBenignPlaceholder(" " + casedExact + " ") {
				t.Fatalf("isBenignPlaceholder rejected exact match %q", casedExact)
			}
			// Embedding exactWord inside a real opaque token must NOT make it benign.
			pref := rapid.StringMatching(`[a-z]{4}[0-9]{2}`).Draw(t, "nonExactPref")
			suff := rapid.StringMatching(`[0-9]{2}[a-z]{4}`).Draw(t, "nonExactSuff")
			embedded := pref + exactWord + suff
			if isBenignPlaceholder(embedded) {
				t.Fatalf("isBenignPlaceholder falsely dismissed non-exact token %q", embedded)
			}

			// High-entropy token containing "example" or "sample" must NEVER be dismissed as benign.
			benignWord := rapid.SampledFrom([]string{"example", "sample", "dummy", "redacted"}).Draw(t, "benignWord")
			// Construct a diverse high-entropy token (>= 28 chars, upper+lower+>=3 digits, entropy >= 4.0).
			highEnt := "aB9cD2eF4gH6" + benignWord + "8jK0lM2nO7pQ5rS3tU"
			if !looksLikeHighEntropyToken(highEnt) {
				t.Fatalf("expected %q to satisfy looksLikeHighEntropyToken", highEnt)
			}
			if isBenignPlaceholder(highEnt) {
				t.Fatalf("isBenignPlaceholder dismissed high-entropy token containing %q", benignWord)
			}
			if findings := ScanContent("SOUL.md", "API_SECRET="+highEnt); len(findings) == 0 {
				t.Fatalf("ScanContent missed high-entropy env secret containing %q", benignWord)
			}
		})
	})
}

// Regression commits: 6d5838d80
func TestPropertySafeRelativePathAndPrettyJSON(t *testing.T) {
	t.Parallel()

	t.Run("normalizeSafeRelativePath_rejection_and_idempotence", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			candidate := rapid.OneOf(
				rapid.Custom(func(t *rapid.T) string {
					segCount := rapid.IntRange(1, 5).Draw(t, "segs")
					segs := make([]string, segCount)
					for i := range segCount {
						segs[i] = rapid.StringMatching(`[A-Za-z0-9_][A-Za-z0-9._-]{0,16}[A-Za-z0-9_-]`).Draw(t, fmt.Sprintf("seg_%d", i))
					}
					p := strings.Join(segs, "/")
					if rapid.Bool().Draw(t, "trailingSlash") {
						p += "/"
					}
					return p
				}),
				rapid.SampledFrom([]string{
					"",
					"/",
					"/etc/passwd",
					"../evil.md",
					"a/../b.md",
					"a/./b.md",
					"a//b.md",
					`skills\demo\SKILL.md`,
					"C:evil.md",
					"skills/demo/file.md:Zone.Identifier",
					"skills/demo/ leading.md",
					"skills/demo/trailing .md",
					"skills/demo/trailing ",
					"skills/demo/dot.",
					"skills/demo/ctrl\x00.md",
					"skills/demo/del\x7f.md",
					"skills/demo/bidi\u202emd",
					strings.Repeat("a", 513),
				}),
				rapid.String(),
			).Draw(t, "path")

			norm, err := normalizeSafeRelativePath(candidate)
			// Independently verify all rejection criteria.
			mustReject := candidate == "" || strings.ContainsAny(candidate, `\:`) || path.IsAbs(candidate)
			if !mustReject {
				for i := range len(candidate) {
					if candidate[i] < ' ' || candidate[i] > '~' {
						mustReject = true
						break
					}
				}
			}
			trimmed := strings.TrimSuffix(candidate, "/")
			if !mustReject && (trimmed == "" || len(trimmed) > 512 || path.Clean(trimmed) != trimmed || strings.HasPrefix(trimmed, "../") || trimmed == "..") {
				mustReject = true
			}
			if !mustReject {
				for _, seg := range strings.Split(trimmed, "/") {
					if seg == "" || seg == "." || seg == ".." ||
						strings.HasPrefix(seg, " ") || strings.HasSuffix(seg, " ") || strings.HasSuffix(seg, ".") {
						mustReject = true
						break
					}
				}
			}

			if mustReject {
				if err == nil {
					t.Fatalf("normalizeSafeRelativePath(%q) accepted invalid path as %q", candidate, norm)
				}
				return
			}
			if err != nil {
				t.Fatalf("normalizeSafeRelativePath(%q) rejected valid path: %v", candidate, err)
			}
			// Idempotence on all accepted paths.
			norm2, err2 := normalizeSafeRelativePath(norm)
			if err2 != nil || norm2 != norm {
				t.Fatalf("normalizeSafeRelativePath not idempotent: %q -> %q (err=%v)", norm, norm2, err2)
			}
		})
	})

	t.Run("marshalPrettyJSON_unescaped_html_and_roundtrip", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			htmlChars := rapid.SampledFrom([]string{"<", ">", "&", "<script>&amp;</script>", "a=1&b=2", "x < y && y > z"}).Draw(t, "htmlPart")
			extra := rapid.StringN(0, 64, -1).Draw(t, "extra")
			payload := map[string]string{
				"url":  "https://mcp.example.com/sse?a=1&b=2",
				"note": htmlChars + extra,
			}
			encoded, err := marshalPrettyJSON(payload)
			if err != nil {
				t.Fatalf("marshalPrettyJSON failed: %v", err)
			}
			if bytes.Contains(encoded, []byte(`\u003c`)) ||
				bytes.Contains(encoded, []byte(`\u003e`)) ||
				bytes.Contains(encoded, []byte(`\u0026`)) {
				t.Fatalf("marshalPrettyJSON HTML-escaped output: %s", string(encoded))
			}
			if !bytes.Contains(encoded, []byte("a=1&b=2")) {
				t.Fatalf("marshalPrettyJSON failed to preserve literal '&': %s", string(encoded))
			}
			var decoded map[string]string
			if err := json.Unmarshal(encoded, &decoded); err != nil {
				t.Fatalf("json.Unmarshal failed: %v", err)
			}
			if decoded["url"] != payload["url"] || decoded["note"] != payload["note"] {
				t.Fatalf("roundtrip mismatch: got %+v, want %+v", decoded, payload)
			}
		})
	})
}

// Regression commits: f5e41fbde, 6d5838d80
func TestPropertyZipMagicRatioLimitsAndArchiveSecurity(t *testing.T) {
	t.Parallel()

	t.Run("looksLikeZIP_and_isExcessiveCompressionRatio", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Test arbitrary byte slices and crafted PK headers (including cross-paired PK\x03\x06, PK\x05\x04).
			data := rapid.OneOf(
				rapid.SliceOfN(rapid.Byte(), 0, 16),
				rapid.Custom(func(t *rapid.T) []byte {
					b2 := rapid.ByteRange(0, 10).Draw(t, "pk2")
					b3 := rapid.ByteRange(0, 10).Draw(t, "pk3")
					tail := rapid.SliceOfN(rapid.Byte(), 0, 8).Draw(t, "tail")
					return append([]byte{'P', 'K', b2, b3}, tail...)
				}),
			).Draw(t, "magicBytes")

			wantZip := len(data) >= 4 && data[0] == 'P' && data[1] == 'K' &&
				((data[2] == 3 && data[3] == 4) || (data[2] == 5 && data[3] == 6))
			if got := looksLikeZIP(data); got != wantZip {
				t.Fatalf("looksLikeZIP(%x) = %v, want %v", data, got, wantZip)
			}

			// Exact oracle for isExcessiveCompressionRatio.
			comp := rapid.OneOf(rapid.Just(uint64(0)), rapid.Uint64Range(1, 10_000_000)).Draw(t, "comp")
			uncomp := rapid.OneOf(rapid.Just(uint64(0)), rapid.Uint64Range(1, 100_000_000)).Draw(t, "uncomp")
			maxRatio := rapid.OneOf(rapid.Just(uint64(0)), rapid.Uint64Range(1, 500)).Draw(t, "maxRatio")

			wantExcess := false
			if maxRatio > 0 && uncomp > 0 {
				if comp == 0 {
					wantExcess = uncomp > 1024
				} else {
					wantExcess = uncomp/comp > maxRatio
				}
			}
			if got := isExcessiveCompressionRatio(comp, uncomp, maxRatio); got != wantExcess {
				t.Fatalf("isExcessiveCompressionRatio(%d,%d,%d) = %v, want %v", comp, uncomp, maxRatio, got, wantExcess)
			}
		})
	})

	t.Run("paths_and_portable_mcp_urls", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Sensitive directory / extension / exact credential filename detection.
			sensDir := rapid.SampledFrom([]string{".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker", "keychain", "mcp-tokens"}).Draw(t, "sensDir")
			if !isSensitiveArchivePath("skills/demo/" + randomASCIICase(t, sensDir, "sd") + "/note.md") {
				t.Fatalf("isSensitiveArchivePath missed sensitive dir %q", sensDir)
			}
			sensExt := rapid.SampledFrom(sensitiveArchiveExtensions).Draw(t, "sensExt")
			if !isSensitiveArchivePath("skills/demo/file" + randomASCIICase(t, sensExt, "se")) {
				t.Fatalf("isSensitiveArchivePath missed sensitive ext %q", sensExt)
			}
			sensExact := rapid.SampledFrom([]string{"auth.json", "credentials.json", "id_rsa", "id_ed25519", ".env", ".env.local"}).Draw(t, "sensExact")
			if !isSensitiveArchivePath("skills/demo/" + randomASCIICase(t, sensExact, "ss")) {
				t.Fatalf("isSensitiveArchivePath missed sensitive file %q", sensExact)
			}
			// Ordinary documentation files mentioning token/secret must not be falsely blocked by path.
			if isSensitiveArchivePath("skills/demo/references/token-budget.md") || isSensitiveArchivePath("skills/demo/scripts/secret-check.py") {
				t.Fatalf("isSensitiveArchivePath falsely blocked benign reference/script path")
			}

			// Disallowed paths outside package layout.
			badLayout := rapid.SampledFrom([]string{
				"README.md", "bin/run.sh", "memory/sub/deep.md", "memory/notes.txt",
				"skills/INVALID_NAME/SKILL.md", "skills/demo", "other.json",
			}).Draw(t, "badLayout")
			if isAllowedPackagePath(badLayout) {
				t.Fatalf("isAllowedPackagePath accepted disallowed path %q", badLayout)
			}

			// Non-portable MCP URLs must fail validatePortableHTTPURL.
			badURL := rapid.SampledFrom([]string{
				"http://mcp.example.com/sse",
				"ftp://mcp.example.com/file",
				"https://127.0.0.1/mcp",
				"https://10.0.0.1/mcp",
				"https://172.16.0.1/mcp",
				"https://192.168.1.1/mcp",
				"https://169.254.169.254/latest/meta-data/",
				"https://[::1]/mcp",
				"https://localhost/mcp",
				"https://svc.internal/mcp",
				"https://user:pass@mcp.example.com/sse",
				"https://mcp.example.com/sse#frag=1",
				"https://mcp.example.com/sse?api_key=abc",
				"https://mcp.example.com/sse?token=abc",
			}).Draw(t, "badURL")
			if err := validatePortableHTTPURL(badURL); err == nil {
				t.Fatalf("validatePortableHTTPURL accepted non-portable URL %q", badURL)
			}

			// Clean public HTTPS URL with non-secret query passes.
			host := rapid.StringMatching(`[a-z]{3,10}`).Draw(t, "host")
			pathPart := rapid.StringMatching(`[a-z0-9_-]{1,12}`).Draw(t, "pathPart")
			goodURL := "https://" + host + ".example.com/" + pathPart + "?mode=readonly"
			if err := validatePortableHTTPURL(goodURL); err != nil {
				t.Fatalf("validatePortableHTTPURL rejected clean URL %q: %v", goodURL, err)
			}
		})
	})

	t.Run("archive_partial_limits_depth_dirs_and_spoofed_zip_bomb", func(t *testing.T) {
		t.Parallel()
		validManifest, err := json.Marshal(Manifest{
			SchemaVersion: SchemaVersion,
			PackageKind:   PackageKind,
			Agent:         ManifestAgent{Name: "Prop Bot", Description: "Clean"},
		})
		if err != nil {
			t.Fatal(err)
		}

		rapid.Check(t, func(t *rapid.T) {
			// 1. Partial custom Limits (with MaxArchiveBytes == 0) must preserve positive limits.
			soulBody := []byte(strings.Repeat("Hello team. ", 30))
			cleanZip := buildTestZIP(t, []struct {
				name string
				mode fs.FileMode
				body []byte
			}{
				{name: ManifestFilename, body: validManifest},
				{name: SoulFilename, body: soulBody},
			})
			// Tight MaxFiles == 1 with MaxArchiveBytes == 0 must reject a 2-file archive.
			if _, err := ParseAndValidateArchive(cleanZip, Limits{MaxFiles: 1}); !errors.Is(err, ErrArchiveTooLarge) {
				t.Fatalf("partial Limits{MaxFiles:1} err = %v, want ErrArchiveTooLarge", err)
			}
			// Tight MaxFileBytes with MaxArchiveBytes == 0 must reject SOUL.md.
			smallFileCap := rapid.Int64Range(10, int64(len(soulBody)-1)).Draw(t, "smallFileCap")
			if _, err := ParseAndValidateArchive(cleanZip, Limits{MaxFileBytes: smallFileCap}); !errors.Is(err, ErrArchiveTooLarge) {
				t.Fatalf("partial Limits{MaxFileBytes:%d} err = %v, want ErrArchiveTooLarge", smallFileCap, err)
			}

			// 2. Path nesting depth > maxArchivePathDepth (16) is always rejected.
			extraDepth := rapid.IntRange(0, 6).Draw(t, "extraDepth")
			deepPath := "skills/demo/" + strings.Repeat("d/", maxArchivePathDepth-2+extraDepth) + "note.md"
			deepZip := buildTestZIP(t, []struct {
				name string
				mode fs.FileMode
				body []byte
			}{
				{name: ManifestFilename, body: validManifest},
				{name: SoulFilename, body: []byte("Be helpful.")},
				{name: "skills/demo/SKILL.md", body: []byte("# Demo")},
				{name: deepPath, body: []byte("deep")},
			})
			if _, err := ParseAndValidateArchive(deepZip, DefaultLimits()); !errors.Is(err, ErrUnsafeArchivePath) {
				t.Fatalf("deep path %q err = %v, want ErrUnsafeArchivePath", deepPath, err)
			}

			// 3. Directory entries with payload or sensitive directory names are rejected.
			// Go's zip.Writer refuses writing bytes directly to a trailing-'/' entry, so build
			// a placeholder file named "skills/demoX" and patch its filename bytes to "skills/demo/"
			// in both local and central directory headers to simulate a crafted adversarial ZIP.
			rawDirPayloadZip := buildTestZIP(t, []struct {
				name string
				mode fs.FileMode
				body []byte
			}{
				{name: ManifestFilename, body: validManifest},
				{name: SoulFilename, body: []byte("Be helpful.")},
				{name: "skills/demoX", mode: fs.ModeDir | 0o755, body: []byte("smuggled")},
			})
			dirWithPayload := bytes.ReplaceAll(rawDirPayloadZip, []byte("skills/demoX"), []byte("skills/demo/"))
			if _, err := ParseAndValidateArchive(dirWithPayload, DefaultLimits()); !errors.Is(err, ErrInvalidArchive) {
				t.Fatalf("directory with payload err = %v, want ErrInvalidArchive", err)
			}
			sensDirName := rapid.SampledFrom([]string{".ssh", ".git", "secrets", "credentials"}).Draw(t, "sensDirEntry")
			sensDirZip := buildTestZIP(t, []struct {
				name string
				mode fs.FileMode
				body []byte
			}{
				{name: ManifestFilename, body: validManifest},
				{name: SoulFilename, body: []byte("Be helpful.")},
				{name: "skills/demo/" + sensDirName + "/", mode: fs.ModeDir | 0o755, body: nil},
			})
			if _, err := ParseAndValidateArchive(sensDirZip, DefaultLimits()); !errors.Is(err, ErrUnsafeArchivePath) {
				t.Fatalf("sensitive directory %q err = %v, want ErrUnsafeArchivePath", sensDirName, err)
			}

			// 4. Spoofed central-directory UncompressedSize64 cannot bypass actual decompressed ratio check.
			bombKB := rapid.IntRange(24, 48).Draw(t, "bombKB")
			bombBytes := bytes.Repeat([]byte("A"), bombKB*1024)
			bombZip := buildTestZIP(t, []struct {
				name string
				mode fs.FileMode
				body []byte
			}{
				{name: ManifestFilename, body: validManifest},
				{name: SoulFilename, body: bombBytes},
			})
			patched := append([]byte(nil), bombZip...)
			cdSig := []byte{'P', 'K', 1, 2}
			for offset := 0; ; {
				idx := bytes.Index(patched[offset:], cdSig)
				if idx < 0 {
					break
				}
				pos := offset + idx
				nameLen := int(binary.LittleEndian.Uint16(patched[pos+28 : pos+30]))
				if string(patched[pos+46:pos+46+nameLen]) == SoulFilename {
					binary.LittleEndian.PutUint32(patched[pos+24:pos+28], 16)
				}
				offset = pos + 4
			}
			if _, err := ParseAndValidateArchive(patched, Limits{MaxCompressionRatio: 50}); !errors.Is(err, ErrArchiveTooLarge) {
				t.Fatalf("spoofed zip bomb (%d KiB) err = %v, want ErrArchiveTooLarge", bombKB, err)
			}
		})
	})
}

// Regression commits: 6d5838d80
func TestPropertyForbiddenSecretJSONKeys(t *testing.T) {
	t.Parallel()

	forbiddenList := make([]string, 0, len(forbiddenSecretJSONKeys))
	for k := range forbiddenSecretJSONKeys {
		forbiddenList = append(forbiddenList, k)
	}
	slicesSort(forbiddenList)

	rapid.Check(t, func(t *rapid.T) {
		baseKey := rapid.SampledFrom(forbiddenList).Draw(t, "baseKey")

		// Transform baseKey with arbitrary ASCII casing, surrounding whitespace,
		// and arbitrary removals/insertions of '_', '-', '.', or ' '.
		stripped := strings.ReplaceAll(baseKey, "_", "")
		var transformed strings.Builder
		leadWS := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "leadWS")
		trailWS := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, "trailWS")
		transformed.WriteString(leadWS)
		for i := range len(stripped) {
			ch := stripped[i : i+1]
			if rapid.Bool().Draw(t, fmt.Sprintf("upper_%d", i)) {
				transformed.WriteString(strings.ToUpper(ch))
			} else {
				transformed.WriteString(strings.ToLower(ch))
			}
			if i < len(stripped)-1 && rapid.IntRange(0, 2).Draw(t, fmt.Sprintf("ins_%d", i)) == 0 {
				sep := rapid.SampledFrom([]string{"_", "-", ".", " "}).Draw(t, fmt.Sprintf("sep_%d", i))
				transformed.WriteString(sep)
			}
		}
		transformed.WriteString(trailWS)
		mutatedKey := transformed.String()

		if !isForbiddenSecretJSONKey(mutatedKey) {
			t.Fatalf("isForbiddenSecretJSONKey(%q) [from %q] = false, want true", mutatedKey, baseKey)
		}

		// Nest mutatedKey at an arbitrary depth (0..5) inside alternating objects and arrays.
		depth := rapid.IntRange(0, 5).Draw(t, "depth")
		var node any = map[string]any{mutatedKey: "value"}
		for d := range depth {
			if rapid.Bool().Draw(t, fmt.Sprintf("wrapArr_%d", d)) {
				node = []any{"benign", node}
			} else {
				node = map[string]any{
					"name":   "safe",
					"nested": node,
				}
			}
		}

		if err := walkJSONForForbiddenKeys(ManifestFilename, node); !errors.Is(err, ErrSecretBearingField) {
			t.Fatalf("walkJSONForForbiddenKeys missed key %q at depth %d: err=%v", mutatedKey, depth, err)
		}
		raw, err := json.Marshal(node)
		if err != nil {
			t.Fatalf("json.Marshal nested node: %v", err)
		}
		if err := rejectSecretBearingJSONKeys(ManifestFilename, raw); !errors.Is(err, ErrSecretBearingField) {
			t.Fatalf("rejectSecretBearingJSONKeys missed key %q at depth %d: err=%v", mutatedKey, depth, err)
		}

		// Clean nested JSON with benign keys must pass.
		benignKey := rapid.SampledFrom([]string{"name", "description", "tagline", "timezone", "cadence_kind", "transport", "url"}).Draw(t, "benignKey")
		if isForbiddenSecretJSONKey(benignKey) {
			t.Fatalf("isForbiddenSecretJSONKey falsely rejected benign key %q", benignKey)
		}
		cleanRaw, _ := json.Marshal(map[string]any{benignKey: "ok", "items": []any{map[string]any{"label": "safe"}}})
		if err := rejectSecretBearingJSONKeys(ManifestFilename, cleanRaw); err != nil {
			t.Fatalf("rejectSecretBearingJSONKeys rejected clean JSON: %v", err)
		}
	})
}

func slicesSort(xs []string) {
	for i := 1; i < len(xs); i++ {
		for j := i; j > 0 && xs[j] < xs[j-1]; j-- {
			xs[j], xs[j-1] = xs[j-1], xs[j]
		}
	}
}

// Regression commits: 6d5838d80
func TestPropertyUTF8SafeMemoryTruncation(t *testing.T) {
	t.Parallel()

	// Mix of 1-byte, 2-byte, 3-byte, and 4-byte UTF-8 runes (all ASCII-escaped in source).
	runeAtoms := []string{
		"a", "Z", " ", "\n",
		"\u00e9",     // 2-byte UTF-8
		"\u03b1",     // 2-byte UTF-8
		"\u20ac",     // 3-byte UTF-8
		"\u2603",     // 3-byte UTF-8
		"\u4e2d",     // 3-byte UTF-8
		"\U0001f680", // 4-byte UTF-8
		"\U0001f4a1", // 4-byte UTF-8
	}

	t.Run("truncateUTF8Bytes_validity_prefix_and_maximality", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			count := rapid.IntRange(0, 120).Draw(t, "runeCount")
			var b strings.Builder
			for range count {
				b.WriteString(rapid.SampledFrom(runeAtoms).Draw(t, "atom"))
			}
			s := b.String()
			maxBytes := rapid.IntRange(0, len(s)+10).Draw(t, "maxBytes")

			out := truncateUTF8Bytes(s, maxBytes)
			if !utf8.ValidString(out) {
				t.Fatalf("truncateUTF8Bytes produced invalid UTF-8 for maxBytes=%d", maxBytes)
			}
			if len(out) > maxBytes {
				t.Fatalf("len(out)=%d exceeds maxBytes=%d", len(out), maxBytes)
			}
			if !strings.HasPrefix(s, out) {
				t.Fatalf("out is not a prefix of input")
			}
			// Maximality: either out == s or appending the next rune would exceed maxBytes.
			if out != s {
				_, nextSize := utf8.DecodeRuneInString(s[len(out):])
				if len(out)+nextSize <= maxBytes {
					t.Fatalf("truncateUTF8Bytes was not maximal: len(out)=%d nextSize=%d maxBytes=%d", len(out), nextSize, maxBytes)
				}
			}
		})
	})

	t.Run("composeImportedMemory_bounds_and_utf8_safety", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			atom := rapid.SampledFrom(runeAtoms[4:]).Draw(t, "multiByteAtom")
			extraRunes := rapid.IntRange(1, 50).Draw(t, "extraRunes")
			repeats := MaxMemoryBytes/len(atom) + extraRunes
			primary := strings.Repeat(atom, repeats)
			extras := []MemoryFile{
				{Path: "memory/topic.md", Content: strings.Repeat(atom, 20)},
			}
			out := composeImportedMemory(primary, extras)
			if len(out) > MaxMemoryBytes {
				t.Fatalf("composeImportedMemory len=%d exceeds MaxMemoryBytes=%d", len(out), MaxMemoryBytes)
			}
			if !utf8.ValidString(out) {
				t.Fatalf("composeImportedMemory produced invalid UTF-8")
			}
		})
	})
}
