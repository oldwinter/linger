package redact

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestDiagnosticCredentialFormats(t *testing.T) {
	for _, tc := range []struct{ input, want string }{
		{"-----BEGIN PGP PRIVATE KEY BLOCK-----\nfixture\n-----END PGP PRIVATE KEY BLOCK-----\nok", "[REDACTED PRIVATE KEY]\nok"},
		{"-----begin rsa private key-----\nfixture\n-----END RSA PRIVATE KEY-----\nok", "[REDACTED PRIVATE KEY]\nok"},
		{`{\"password\":\"fixture with spaces\"}`, `{\"password\":\"[REDACTED]\"}`},
		{`{\"password\":\"left\\\"right\",\"n\":1}`, `{\"password\":\"[REDACTED]\",\"n\":1}`},
		{`{\"api_key\": \"fixture\"}`, `{\"api_key\": \"[REDACTED]\"}`},
		{`\'token\' = \'fixture\'`, `\'token\' = \'[REDACTED]\'`},
		{"?user[password]=fixture", "?user[password]=[REDACTED]"},
		{"?auth[token]=fixture", "?auth[token]=[REDACTED]"},
		{"Proxy-Authorization: Token fixture\nnext", "Proxy-Authorization: [REDACTED]\nnext"},
		{"GITHUB_TOKEN=fixture", "GITHUB_TOKEN=[REDACTED]"},
		{"AWS_SESSION_TOKEN=fixture", "AWS_SESSION_TOKEN=[REDACTED]"},
		{"SLACK_TOKEN=fixture", "SLACK_TOKEN=[REDACTED]"},
		{"DB_PASS=fixture", "DB_PASS=[REDACTED]"},
		{"USER_PASSWD=fixture", "USER_PASSWD=[REDACTED]"},
		{"ASIA" + strings.Repeat("Z", 16), "[REDACTED AWS KEY]"},
		{"whsec_" + strings.Repeat("Z", 32), "[REDACTED STRIPE KEY]"},
		{"hf_" + strings.Repeat("Z", 32), "[REDACTED API KEY]"},
		{"npm_" + strings.Repeat("Z", 32), "[REDACTED API KEY]"},
		{"https://opaque-fixture@git.test/org/repo.git", "https://[REDACTED]@git.test/org/repo.git"},
	} {
		got := Text(tc.input)
		if got != tc.want || Text(got) != got {
			t.Errorf("Text(%q) = %q, want stable %q", tc.input, got, tc.want)
		}
	}
}

func TestDiagnosticBoundaries(t *testing.T) {
	for _, tc := range []struct{ input, expected string }{
		{`{"api-key":"synthetic credential with spaces","line":7}`, `{"api-key":"[REDACTED]","line":7}`},
		{`password="a\"b" next=ok`, `password="[REDACTED]" next=ok`},
		{"Authorization: Custom fixture-value\r\nnext: ok", "Authorization: [REDACTED]\r\nnext: ok"},
		{"Cookie: session=fixture; another=value\n", "Cookie: [REDACTED]\n"},
		{"DATABASE_URL=postgresql://test:fixture@localhost/db next=ok", "DATABASE_URL=[REDACTED] next=ok"},
		{"https://test:fixture@proxy.example.test/path", "https://[REDACTED]@proxy.example.test/path"},
		{"Bearer fixture+/==", "Bearer [REDACTED]"},
		{"API_SECRET: sample; next=7", "API_SECRET: [REDACTED]; next=7"},
		{"-----BEGIN RSA PRIVATE KEY-----\nfixture\n-----END RSA PRIVATE KEY-----\nnext", "[REDACTED PRIVATE KEY]\nnext"},
		{"-----BEGIN PRIVATE KEY-----\nincomplete", "[REDACTED PRIVATE KEY]"},
	} {
		got := Text(tc.input)
		if got != tc.expected {
			t.Errorf("input %q: got %q, want %q", tc.input, got, tc.expected)
		}
		if Text(got) != got {
			t.Errorf("not idempotent: %q", got)
		}
	}
}

func TestRecognizableTokensWithoutFieldNames(t *testing.T) {
	for _, prefix := range []string{"sk-", "github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "glpat-", "xoxb-", "xoxe-", "xapp-", "sk_live_", "rk_live_"} {
		token := prefix + strings.Repeat("Z7", 24)
		out := Text("first: '" + token + "'. next: ok")
		if strings.Contains(out, token) || !strings.HasSuffix(out, "'. next: ok") {
			t.Errorf("bad boundary for %s: %q", prefix, out)
		}
	}
	for _, token := range []string{"AKIA" + strings.Repeat("Q", 16), "AIza" + strings.Repeat("a", 34) + "-", "ey" + strings.Repeat("a", 12) + "." + strings.Repeat("b", 12) + "." + strings.Repeat("c", 12)} {
		if got := Text("value=" + token + "."); strings.Contains(got, token) || !strings.HasSuffix(got, ".") {
			t.Errorf("token not bounded: %q", got)
		}
	}
}

func TestOrdinaryDiagnosticDataSurvives(t *testing.T) {
	for _, input := range []string{"/Users/example/project/api_key.go:12", "token_count=5 password_length=8", "sk-short", "pk_live_public_fixture", "https://example.test/a?q=1", "Compilation échouée : fichier introuvable\nnext line", "-----BEGIN PUBLIC KEY-----\npublic\n-----END PUBLIC KEY-----"} {
		if got := Text(input); got != input {
			t.Errorf("changed ordinary data %q to %q", input, got)
		}
	}
}

func TestStructuredCopiesAndSensitiveKeys(t *testing.T) {
	input := map[string]any{"edits": []any{map[string]any{"content": "AUTH_TOKEN=fixture", "line": 12}}, "env": map[string]string{"PASSWORD": "fixture", "PATH": "/bin"}, "argv": []string{"Bearer fixture", "--help"}, "token": 123, "nil": nil}
	before, _ := json.Marshal(input)
	got := InputMap(input)
	after, _ := json.Marshal(input)
	if string(before) != string(after) {
		t.Fatal("input was mutated")
	}
	encoded, _ := json.Marshal(got)
	if strings.Contains(string(encoded), "fixture") || got["token"] != hidden {
		t.Fatalf("credential survived: %s", encoded)
	}
	if got["edits"].([]any)[0].(map[string]any)["line"] != 12 || got["env"].(map[string]string)["PATH"] != "/bin" {
		t.Fatal("ordinary data changed")
	}
	if !reflect.DeepEqual(got, InputMap(got)) {
		t.Fatal("structured redaction is not idempotent")
	}
	if InputMap(nil) != nil {
		t.Fatal("nil map changed")
	}
}

func TestCyclicToolInputsFailClosed(t *testing.T) {
	input := map[string]any{}
	input["next"] = input
	encoded, err := json.Marshal(InputMap(input))
	if err != nil || !strings.Contains(string(encoded), depthLimitPlaceholder) {
		t.Fatalf("unbounded cycle: %s %v", encoded, err)
	}
}

func FuzzDiagnosticIdempotence(f *testing.F) {
	for _, s := range []string{"Bearer fixture", "password=\"a b\"", "https://a:b@example.test", "-----BEGIN PRIVATE KEY-----\nfixture", "ordinary text"} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, s string) {
		first := Text(s)
		if Text(first) != first {
			t.Fatalf("not idempotent for %q: %q -> %q", s, first, Text(first))
		}
	})
}

func TestSensitiveFieldMasksTheEntireValue(t *testing.T) {
	for _, value := range []string{"ordinary-secret sk-" + strings.Repeat("X", 30), "Bearer synthetic", "[REDACTED] trailing-secret", "plain secret"} {
		safe := InputMap(map[string]any{"password": value})
		if safe["password"] != hidden {
			t.Fatalf("partial sensitive value escaped: %q", safe["password"])
		}
		if !reflect.DeepEqual(safe, InputMap(safe)) {
			t.Fatal("sensitive field masking changed on repetition")
		}
	}
}

func TestGatewayKeysAndCapabilityPrefixURLRedaction(t *testing.T) {
	capHex := strings.Repeat("a1b2c3d4", 8) // 64 hex chars (32 bytes)
	for _, tc := range []struct {
		input, expected string
	}{
		{`{"gateway_key":"gw-secret-value","magpie_key":"mp-secret-value"}`, `{"gateway_key":"[REDACTED]","magpie_key":"[REDACTED]"}`},
		{`{"caller_key":"magpie-lingerx-bot1","callerkey":"magpie-lingerx-bot2"}`, `{"caller_key":"[REDACTED]","callerkey":"[REDACTED]"}`},
		{`CUSTOM_GATEWAY_KEY=secret123 custom-magpie-key=secret456 MY_CALLER_KEY=secret789 ok=1`, `CUSTOM_GATEWAY_KEY=[REDACTED] custom-magpie-key=[REDACTED] MY_CALLER_KEY=[REDACTED] ok=1`},
		{"http://127.0.0.1:54321/p/" + capHex + "/v1/chat/completions", "http://127.0.0.1:54321/p/[REDACTED]/v1/chat/completions"},
		{"ANTHROPIC_BASE_URL=http://127.0.0.1:54321/p/" + capHex, "ANTHROPIC_BASE_URL=http://127.0.0.1:54321/p/[REDACTED]"},
		{`\"http://127.0.0.1:54321/p/` + capHex + `\"`, `\"http://127.0.0.1:54321/p/[REDACTED]\"`},
		{"`http://127.0.0.1:54321/p/" + capHex + "`", "`http://127.0.0.1:54321/p/[REDACTED]`"},
		{"url=http://127.0.0.1:54321/p/" + capHex + "&next=1", "url=http://127.0.0.1:54321/p/[REDACTED]&next=1"},
		{"see http://127.0.0.1:54321/p/" + capHex + ".", "see http://127.0.0.1:54321/p/[REDACTED]."},
		{"error dialing /p/" + strings.Repeat("ef", 16) + "/v1/messages?x=1", "error dialing /p/[REDACTED]/v1/messages?x=1"},
		// Non-hex continuation chars in [A-Za-z0-9_-] must not partially redact a longer identifier.
		{"https://example.test/p/" + strings.Repeat("ab", 8) + "xyz/home", "https://example.test/p/" + strings.Repeat("ab", 8) + "xyz/home"},
		// Benign short numeric/word segments stay readable.
		{"https://example.test/p/12345/home", "https://example.test/p/12345/home"},
		{"/p/shorthex/v1/models", "/p/shorthex/v1/models"},
	} {
		got := Text(tc.input)
		if got != tc.expected {
			t.Errorf("Text(%q) = %q, want %q", tc.input, got, tc.expected)
		}
		if Text(got) != got {
			t.Errorf("not idempotent: %q -> %q", got, Text(got))
		}
	}

	mapped := InputMap(map[string]any{
		"gateway_key": "secret-gw",
		"magpie_key":  "secret-mp",
		"url":         "http://127.0.0.1:54321/p/" + capHex + "/v1",
	})
	if mapped["gateway_key"] != hidden || mapped["magpie_key"] != hidden {
		t.Fatalf("gateway/magpie key survived InputMap: %+v", mapped)
	}
	if strings.Contains(mapped["url"].(string), capHex) {
		t.Fatalf("capability prefix token survived InputMap: %+v", mapped)
	}
}

func TestOAuthTokenFieldRedactionIncludesIDToken(t *testing.T) {
	input := `{"access_token":"tok-a","refresh_token":"tok-r","id_token":"tok-id"}`
	got := Text(input)
	want := `{"access_token":"[REDACTED]","refresh_token":"[REDACTED]","id_token":"[REDACTED]"}`
	if got != want {
		t.Fatalf("Text = %q, want %q", got, want)
	}
	mapped := InputMap(map[string]any{
		"access_token":  "tok-a",
		"refresh_token": "tok-r",
		"id_token":      "tok-id",
	})
	for _, key := range []string{"access_token", "refresh_token", "id_token"} {
		if mapped[key] != hidden {
			t.Fatalf("InputMap[%q] = %q, want %q", key, mapped[key], hidden)
		}
	}
}

func TestCredentialVaultAndTOTPRedaction(t *testing.T) {
	uri := "otpauth://totp/Acme:alice%40acme.com?secret=JBSWY3DPEHPK3PXP&issuer=Acme"
	cases := []struct {
		input  string
		absent string
	}{
		{"enrolled " + uri + " ok", "JBSWY3DPEHPK3PXP"},
		{`{"totp_secret":"JBSWY3DPEHPK3PXP","totp_input":"JBSWY3DPEHPK3PXP","totp_code":"942870"}`, "JBSWY3DPEHPK3PXP"},
		{`{"totp_code":"942870"}`, "942870"},
		{`{"vault_master_key":"base64masterkeyfixture","master_key_base64":"base64masterkeyfixture"}`, "base64masterkeyfixture"},
		{`MY_TOTP_SECRET=JBSWY3DPEHPK3PXP VAULT_MASTER_KEY=secretmaster ok=1`, "secretmaster"},
	}
	for _, tc := range cases {
		got := Text(tc.input)
		if strings.Contains(got, tc.absent) {
			t.Errorf("Text(%q) leaked %q: %q", tc.input, tc.absent, got)
		}
		if Text(got) != got {
			t.Errorf("Text not idempotent: %q -> %q", got, Text(got))
		}
	}

	mapped := InputMap(map[string]any{
		"totp_secret":       "JBSWY3DPEHPK3PXP",
		"totp_input":        uri,
		"totp_code":         "942870",
		"vault_master_key":  "secretmaster",
		"master_key_base64": "secretmaster2",
		"vault_ref":         "vault_erp_prod",
	})
	for _, key := range []string{"totp_secret", "totp_code", "vault_master_key", "master_key_base64"} {
		if mapped[key] != hidden {
			t.Fatalf("InputMap[%q] = %q, want %q", key, mapped[key], hidden)
		}
	}
	if mapped["totp_input"] != "[REDACTED TOTP URI]" {
		t.Fatalf("InputMap[%q] = %q, want [REDACTED TOTP URI]", "totp_input", mapped["totp_input"])
	}
	if rawMapped := InputMap(map[string]any{"totp_input": "JBSWY3DPEHPK3PXP"}); rawMapped["totp_input"] != hidden {
		t.Fatalf("InputMap raw totp_input = %q, want %q", rawMapped["totp_input"], hidden)
	}
	if mapped["vault_ref"] != "vault_erp_prod" {
		t.Fatalf("ordinary vault_ref should remain visible: got %q", mapped["vault_ref"])
	}
}
