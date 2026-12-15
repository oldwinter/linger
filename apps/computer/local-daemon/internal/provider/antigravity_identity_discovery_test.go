package provider

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testAntigravityOAuthPayload(t *testing.T, email, accessToken, refreshToken string) string {
	t.Helper()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims, err := json.Marshal(map[string]string{
		"sub":   "sub-" + email,
		"email": email,
	})
	if err != nil {
		t.Fatal(err)
	}
	idToken := header + "." + base64.RawURLEncoding.EncodeToString(claims) + ".raw-id-token-sig-secret"
	raw, err := json.Marshal(map[string]string{
		"access_token":  accessToken,
		"refresh_token": refreshToken,
		"id_token":      idToken,
		"token_type":    "Bearer",
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestDiscoverAntigravitySurfacesWrapperAccountOverrideAndRedactsSecrets(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	tempBase := filepath.Join(root, "state", "operation-tmp")
	metaFile := filepath.Join(root, "meta.json")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}

	const (
		accessSecret  = "ya29.super-secret-oauth-access-token-9999"
		refreshSecret = "1//super-secret-oauth-refresh-token-8888"
		wrapperEmail  = "oldwinter9@gmail.com"
	)
	wrappedPayload := testAntigravityOAuthPayload(t, wrapperEmail, accessSecret, refreshSecret)

	// Place a wrapper copy/link inside HOME so tilde redaction is exercised too.
	env := map[string]string{
		"HOME":                         home,
		"PATH":                         filepath.Dir(executable),
		testAgyProtocolHelperEnv:       metaFile,
		testAgyProtocolRewriteTokenEnv: wrappedPayload,
	}

	result, err := Discover(context.Background(), DiscoveryOptions{
		ConfiguredPaths:       map[string]string{"antigravity": executable},
		ConfiguredPathSources: map[string]string{"antigravity": "env"},
		Runtimes:              []string{"antigravity"},
		TempBase:              tempBase,
		Environment:           env,
		Timeout:               5 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Diagnostics) != 1 {
		t.Fatalf("diagnostics = %+v, want 1 entry", result.Diagnostics)
	}
	diag := result.Diagnostics[0]
	if diag.Status != "ready" {
		t.Fatalf("status = %q, want ready (diag=%+v)", diag.Status, diag)
	}
	if diag.AccountEmail != wrapperEmail {
		t.Fatalf("AccountEmail = %q, want %q", diag.AccountEmail, wrapperEmail)
	}
	if diag.ExecutableOverride == "" {
		t.Fatalf("expected non-empty ExecutableOverride for configured env path, got empty")
	}
	if diag.ExecutableOverrideSource != "env" {
		t.Fatalf("ExecutableOverrideSource = %q, want env", diag.ExecutableOverrideSource)
	}

	// Verify serialized DiagnosticsJSON includes only safe public fields and zero secrets.
	rawDiagJSON, err := DiagnosticsJSON(result.Diagnostics)
	if err != nil {
		t.Fatal(err)
	}
	serialized := string(rawDiagJSON)
	for _, want := range []string{wrapperEmail, `"executable_override"`, `"executable_override_source":"env"`} {
		if !strings.Contains(serialized, want) {
			t.Fatalf("DiagnosticsJSON missing %q: %s", want, serialized)
		}
	}
	for _, forbidden := range []string{accessSecret, refreshSecret, "raw-id-token-sig-secret", "access_token", "refresh_token", "id_token"} {
		if strings.Contains(serialized, forbidden) {
			t.Fatalf("DiagnosticsJSON leaked secret %q: %s", forbidden, serialized)
		}
	}

	// Verify StripRuntimeIdentityDiagnostics clears the additive fields for older Agent Services.
	strippedDiagnostics, changed := StripRuntimeIdentityDiagnostics(result.Diagnostics)
	if !changed {
		t.Fatal("expected StripRuntimeIdentityDiagnostics to report changed=true")
	}
	stripped, err := DiagnosticsJSON(strippedDiagnostics)
	if err != nil {
		t.Fatal(err)
	}
	strippedText := string(stripped)
	for _, omitted := range []string{"account_email", "executable_override", "executable_override_source"} {
		if strings.Contains(strippedText, omitted) {
			t.Fatalf("stripped DiagnosticsJSON still contains %q: %s", omitted, strippedText)
		}
	}
}

func TestSanitizeIdentityAndExecutableOverrideHelpers(t *testing.T) {
	if got := SanitizePublicAccountEmail("  OldWinter9@gmail.com "); got != "OldWinter9@gmail.com" {
		t.Fatalf("SanitizePublicAccountEmail valid = %q", got)
	}
	for _, bad := range []string{"", "not-an-email", "a@b\nc", "ya29.token with space@foo", "@example.com", "user@"} {
		if got := SanitizePublicAccountEmail(bad); got != "" {
			t.Fatalf("SanitizePublicAccountEmail(%q) = %q, want empty", bad, got)
		}
	}

	if got := SanitizeExecutableOverride("/Users/alice/.lingerx/tools/agy-locked", map[string]string{"HOME": "/Users/alice"}); got != "~/.lingerx/tools/agy-locked" {
		t.Fatalf("SanitizeExecutableOverride HOME redaction = %q, want ~/.lingerx/tools/agy-locked", got)
	}
	if got := SanitizeExecutableOverride("/opt/bin/agy\nBearer sk-secret", nil); strings.Contains(got, "sk-secret") || strings.Contains(got, "\n") {
		t.Fatalf("SanitizeExecutableOverride leaked control char or secret: %q", got)
	}
	if got := NormalizeExecutableOverrideSource("env"); got != "env" {
		t.Fatalf("NormalizeExecutableOverrideSource(env) = %q", got)
	}
	if got := NormalizeExecutableOverrideSource("config"); got != "config" {
		t.Fatalf("NormalizeExecutableOverrideSource(config) = %q", got)
	}
	if got := NormalizeExecutableOverrideSource("arbitrary"); got != "" {
		t.Fatalf("NormalizeExecutableOverrideSource(arbitrary) = %q, want empty", got)
	}
}

func TestDiscoverStandardBinaryDoesNotSetExecutableOverride(t *testing.T) {
	if configuredPathMatchesCandidate("", executableCandidate{entry: "/usr/local/bin/agy", canonical: "/usr/local/bin/agy"}) {
		t.Fatal("empty configured path must not match candidate")
	}
	if !configuredPathMatchesCandidate("/Users/alice/.lingerx/tools/agy-locked", executableCandidate{entry: "/Users/alice/.lingerx/tools/agy-locked", canonical: "/Users/alice/.lingerx/tools/agy-locked"}) {
		t.Fatal("matching configured path must be recognized as override")
	}
	if configuredPathMatchesCandidate("/Users/alice/.lingerx/tools/agy-locked", executableCandidate{entry: "/usr/local/bin/agy", canonical: "/usr/local/bin/agy"}) {
		t.Fatal("distinct PATH binary must not be marked as configured override")
	}
}

func TestRuntimeExecutionFailureJSONNeverIncludesTokens(t *testing.T) {
	failure := RuntimeExecutionFailure{
		Code:                     "rate_limited",
		RuntimeType:              "antigravity",
		RuntimeVersion:           "1.5.16",
		AccountEmail:             SanitizePublicAccountEmail("oldwinter9@gmail.com"),
		QuotaResetsAt:            "2026-12-20T01:10:23Z",
		ExecutableOverride:       SanitizeExecutableOverride("/Users/alice/.lingerx/tools/agy-locked", map[string]string{"HOME": "/Users/alice"}),
		ExecutableOverrideSource: NormalizeExecutableOverrideSource("env"),
	}
	raw, err := json.Marshal(failure)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	for _, want := range []string{
		`"account_email":"oldwinter9@gmail.com"`,
		`"quota_resets_at":"2026-12-20T01:10:23Z"`,
		`"executable_override":"~/.lingerx/tools/agy-locked"`,
		`"executable_override_source":"env"`,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("serialized RuntimeExecutionFailure missing %q: %s", want, text)
		}
	}
	for _, forbidden := range []string{"/Users/alice", "access_token", "refresh_token", "id_token"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("serialized RuntimeExecutionFailure leaked %q: %s", forbidden, text)
		}
	}
}
