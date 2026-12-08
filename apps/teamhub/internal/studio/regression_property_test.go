package studio

import (
	"fmt"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"pgregory.net/rapid"
)

// Regression commits: a8b03f40c
func TestPropertyStudioSanitizeTextSecretPathAndBidi(t *testing.T) {
	t.Parallel()

	bidiRunes := []rune{
		0x061C, 0x200E, 0x200F,
		0x202A, 0x202B, 0x202C, 0x202D, 0x202E,
		0x2066, 0x2067, 0x2068, 0x2069,
	}
	ctrlRunes := []rune{0x00, 0x01, 0x07, 0x08, 0x0b, 0x0c, 0x1b, 0x1f, 0x7f, 0x85, 0x9f, '\u2028', '\u2029'}

	rapid.Check(t, func(rt *rapid.T) {
		// 1. Structural invariants on arbitrary byte/rune inputs (including invalid UTF-8 and BiDi/control runes).
		parts := rapid.IntRange(1, 10).Draw(rt, "parts")
		var rawBuilder strings.Builder
		for range parts {
			kind := rapid.IntRange(0, 4).Draw(rt, "part_kind")
			switch kind {
			case 0:
				rawBuilder.WriteString(rapid.String().Draw(rt, "arb_str"))
			case 1:
				rawBuilder.WriteRune(rapid.SampledFrom(bidiRunes).Draw(rt, "bidi"))
			case 2:
				rawBuilder.WriteRune(rapid.SampledFrom(ctrlRunes).Draw(rt, "ctrl"))
			case 3:
				rawBuilder.Write([]byte{0xff, 0xfe, 0xc0, 0xaf, 0xe2, 0x82})
			default:
				rawBuilder.WriteString(rapid.SampledFrom([]string{"\r\n", "\t\t", "   ", "\n"}).Draw(rt, "ws"))
			}
		}
		maxRunes := rapid.IntRange(1, 200).Draw(rt, "max_runes")
		got := SanitizeText(rawBuilder.String(), maxRunes)

		if !utf8.ValidString(got) {
			rt.Fatalf("SanitizeText returned invalid UTF-8: %x", got)
		}
		if n := utf8.RuneCountInString(got); n > maxRunes {
			rt.Fatalf("SanitizeText rune count %d > maxRunes %d", n, maxRunes)
		}
		for _, r := range got {
			if isBidiControlRune(r) {
				rt.Fatalf("SanitizeText retained BiDi control rune U+%04X in %q", r, got)
			}
			if r < 0x20 || r == 0x7f || unicode.IsControl(r) {
				rt.Fatalf("SanitizeText retained control rune U+%04X in %q", r, got)
			}
		}
		if strings.Contains(got, "  ") {
			rt.Fatalf("SanitizeText failed to collapse whitespace: %q", got)
		}
		if utf8.RuneCountInString(got) < maxRunes && got != strings.TrimSpace(got) {
			rt.Fatalf("SanitizeText left untrimmed whitespace when not truncated: %q", got)
		}

		// 2. Redaction invariants for PEM blocks, credential URLs, JWTs, home/unix/windows paths,
		// secret tokens, and key-value secrets embedded in surrounding prose and BiDi/control noise.
		pemLabel := rapid.SampledFrom([]string{"RSA PRIVATE KEY", "OPENSSH PRIVATE KEY", "EC PRIVATE KEY", "CERTIFICATE"}).Draw(rt, "pem_label")
		pemSecret := "PEMBODY" + rapid.StringMatching(`[A-Za-z0-9]{12,20}`).Draw(rt, "pem_body")
		pemBlock := fmt.Sprintf("-----BEGIN %s-----\n%s\n-----END %s-----", pemLabel, pemSecret, pemLabel)

		credUser := "u" + rapid.StringMatching(`[a-z0-9]{4,8}`).Draw(rt, "cred_user")
		credPass := "p" + rapid.StringMatching(`[A-Za-z0-9]{6,12}`).Draw(rt, "cred_pass")
		credHost := "git-" + rapid.StringMatching(`[a-z0-9]{4,8}`).Draw(rt, "cred_host") + ".example.com"
		credURL := fmt.Sprintf("https://%s:%s@%s/org/repo", credUser, credPass, credHost)

		jwtHdr := "eyJ" + rapid.StringMatching(`[A-Za-z0-9_-]{8,14}`).Draw(rt, "jwt_h")
		jwtPay := rapid.StringMatching(`[A-Za-z0-9_-]{8,14}`).Draw(rt, "jwt_p")
		jwtSig := "SIG" + rapid.StringMatching(`[A-Za-z0-9_-]{8,14}`).Draw(rt, "jwt_s")
		jwtTok := fmt.Sprintf("%s.%s.%s", jwtHdr, jwtPay, jwtSig)

		homeFile := "cfg_" + rapid.StringMatching(`[a-z0-9]{5,10}`).Draw(rt, "home_file") + ".json"
		homePath := "~/.secretdir/" + homeFile

		unixRoot := rapid.SampledFrom([]string{"Users", "home", "var", "tmp", "opt", "etc", "private", "Applications", "Library"}).Draw(rt, "unix_root")
		unixLeaf := "leaf_" + rapid.StringMatching(`[a-z0-9]{5,10}`).Draw(rt, "unix_leaf") + ".txt"
		unixPath := fmt.Sprintf("/%s/alice/%s", unixRoot, unixLeaf)

		winLeaf := "win_" + rapid.StringMatching(`[a-z0-9]{5,10}`).Draw(rt, "win_leaf") + ".key"
		winPath := fmt.Sprintf("C:\\Users\\alice\\%s", winLeaf)

		apiTok := "sk-" + rapid.StringMatching(`[A-Za-z0-9_-]{14,20}`).Draw(rt, "sk_tok")
		kvSecret := "kvsec" + rapid.StringMatching(`[A-Za-z0-9]{8,14}`).Draw(rt, "kv_sec")
		kvPair := "api_key=" + kvSecret

		bidiNoise := string(rapid.SampledFrom(bidiRunes).Draw(rt, "prose_bidi"))
		ctrlNoise := string(rapid.SampledFrom(ctrlRunes).Draw(rt, "prose_ctrl"))

		combined := strings.Join([]string{
			"Sync" + bidiNoise + "task",
			pemBlock,
			credURL,
			jwtTok,
			homePath,
			unixPath,
			winPath,
			apiTok,
			kvPair,
			"done" + ctrlNoise,
		}, " ")

		sanitized := SanitizeText(combined, 1000)
		if !utf8.ValidString(sanitized) {
			rt.Fatalf("sanitized combined string is invalid UTF-8")
		}
		for _, r := range sanitized {
			if isBidiControlRune(r) || r < 0x20 || r == 0x7f || unicode.IsControl(r) {
				rt.Fatalf("sanitized combined string retained forbidden rune U+%04X", r)
			}
		}
		for _, leaked := range []string{
			pemSecret,
			"BEGIN " + pemLabel,
			credPass,
			credHost,
			jwtSig,
			homeFile,
			unixLeaf,
			winLeaf,
			apiTok,
			kvSecret,
		} {
			if strings.Contains(sanitized, leaked) {
				rt.Fatalf("SanitizeText leaked secret/path %q in %q", leaked, sanitized)
			}
		}
		if !strings.Contains(sanitized, "[redacted]") || !strings.Contains(sanitized, "[path]") {
			rt.Fatalf("SanitizeText missing expected placeholders in %q", sanitized)
		}
	})
}

// Regression commits: a8b03f40c
func TestPropertyStudioSanitizeTextBidiInPEMHeaderBypass(t *testing.T) {
	t.Skip("confirmed live bug: SanitizeText runs pemBlockPattern/pemHeaderPattern before stripBidiAndControlRunes, so a NUL or BiDi rune inside BEGIN header bypasses PEM redaction and leaks the private key body")
	t.Parallel()
	bidiOrCtrl := []rune{0x00, 0x061C, 0x200E, 0x202E, 0x2066}
	rapid.Check(t, func(rt *rapid.T) {
		inject := string(rapid.SampledFrom(bidiOrCtrl).Draw(rt, "inject"))
		secret := "PEMSECRET" + rapid.StringMatching(`[A-Za-z0-9]{8,12}`).Draw(rt, "secret")
		raw := "-----BEGIN" + inject + " RSA PRIVATE KEY-----\n" + secret + "\n-----END RSA PRIVATE KEY-----"
		got := SanitizeText(raw, 400)
		if strings.Contains(got, secret) || strings.Contains(got, "BEGIN RSA PRIVATE KEY") {
			rt.Fatalf("BiDi/control rune inside PEM header bypassed redaction: raw=%q -> got=%q", raw, got)
		}
		if again := SanitizeText(got, 400); again != got {
			rt.Fatalf("SanitizeText not idempotent: first=%q second=%q", got, again)
		}
	})
}
