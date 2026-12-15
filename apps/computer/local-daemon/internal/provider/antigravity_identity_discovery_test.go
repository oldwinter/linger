package provider

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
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

func TestSameRuntimeDiagnosticsDetectsIdentityAndOverrideChanges(t *testing.T) {
	base := []RuntimeDiagnostic{{
		Type:                     "antigravity",
		Status:                   "ready",
		Protocol:                 "acp",
		Version:                  "1.5.26",
		AccountEmail:             "account-a@example.com",
		ExecutableOverride:       "~/.lingerx/tools/agy-a",
		ExecutableOverrideSource: "env",
		Models:                   []RuntimeModel{{ID: "gemini-4-neon", Label: "Gemini 4 Neon"}},
	}}
	same := []RuntimeDiagnostic{base[0]}
	if !sameRuntimeDiagnostics(base, same) {
		t.Fatal("identical diagnostics must compare equal")
	}

	cases := []struct {
		name   string
		mutate func(*RuntimeDiagnostic)
	}{
		{"account email changed", func(d *RuntimeDiagnostic) { d.AccountEmail = "account-b@example.com" }},
		{"account email cleared", func(d *RuntimeDiagnostic) { d.AccountEmail = "" }},
		{"override path changed", func(d *RuntimeDiagnostic) { d.ExecutableOverride = "~/.lingerx/tools/agy-b" }},
		{"override path cleared", func(d *RuntimeDiagnostic) { d.ExecutableOverride = "" }},
		{"override source changed", func(d *RuntimeDiagnostic) { d.ExecutableOverrideSource = "config" }},
		{"override source cleared", func(d *RuntimeDiagnostic) { d.ExecutableOverrideSource = "" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			next := []RuntimeDiagnostic{base[0]}
			tc.mutate(&next[0])
			if sameRuntimeDiagnostics(base, next) {
				t.Fatalf("sameRuntimeDiagnostics returned true for %s", tc.name)
			}
		})
	}
}

func TestMonitorRuntimeDiagnosticsRepublishesOnAccountOrOverrideChange(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	makeResult := func(email, override, source string) DiscoveryResult {
		diag := RuntimeDiagnostic{
			Type:                     "antigravity",
			Status:                   "ready",
			Protocol:                 "acp",
			Version:                  "1.5.26",
			ExecutablePath:           "/usr/bin/agy",
			AccountEmail:             email,
			ExecutableOverride:       override,
			ExecutableOverrideSource: source,
			Models:                   []RuntimeModel{{ID: "gemini-4-neon", Label: "Gemini 4 Neon"}},
		}
		return DiscoveryResult{
			Diagnostics:   []RuntimeDiagnostic{diag},
			Installations: map[string]RuntimeDiagnostic{"antigravity": diag},
		}
	}

	initial := makeResult("account-a@example.com", "~/.lingerx/tools/agy-a", "env")
	var phase atomic.Int32
	phase.Store(0)
	publishedCh := make(chan RuntimeDiagnostic, 8)
	done := make(chan error, 1)

	go func() {
		done <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       15 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				switch phase.Load() {
				case 1:
					return makeResult("account-b@example.com", "~/.lingerx/tools/agy-a", "env"), nil
				case 2:
					return makeResult("account-b@example.com", "", ""), nil
				default:
					return initial, nil
				}
			},
			OnChanged: func(result DiscoveryResult) error {
				if len(result.Diagnostics) > 0 {
					publishedCh <- result.Diagnostics[0]
				}
				return nil
			},
		})
	}()

	// Switch to account-b with identical models & version -> must republish.
	phase.Store(1)
	select {
	case diag := <-publishedCh:
		if diag.AccountEmail != "account-b@example.com" {
			t.Fatalf("published AccountEmail = %q, want account-b@example.com", diag.AccountEmail)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for republish on account email change")
	}

	// Clear override & override source back to empty -> must republish.
	phase.Store(2)
	select {
	case diag := <-publishedCh:
		if diag.ExecutableOverride != "" || diag.ExecutableOverrideSource != "" {
			t.Fatalf("published cleared override = (%q, %q), want empty", diag.ExecutableOverride, diag.ExecutableOverrideSource)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for republish on override clear")
	}

	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics returned %v, want nil or context.Canceled", err)
	}
}

func TestDiscoverAntigravityDistinctWrapperWithoutEmailPreservesEmptyEmail(t *testing.T) {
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
	env := map[string]string{
		"HOME":                   home,
		"XDG_CONFIG_HOME":        filepath.Join(home, ".config"),
		"APPDATA":                filepath.Join(home, "AppData", "Roaming"),
		"PATH":                   filepath.Dir(executable),
		testAgyProtocolHelperEnv: metaFile,
	}

	// Seed host account A with email host-a@example.com.
	hostDir := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(hostDir, 0o700); err != nil {
		t.Fatal(err)
	}
	hostPayload := testAntigravityOAuthPayload(t, "host-a@example.com", "ya29.host-a", "1//host-a")
	if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(hostPayload), 0o600); err != nil {
		t.Fatal(err)
	}

	// Wrapper writes distinct subject B WITHOUT any email claim.
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims, err := json.Marshal(map[string]string{"sub": "sub-wrapper-b-no-email"})
	if err != nil {
		t.Fatal(err)
	}
	wrapperNoEmailBytes, err := json.Marshal(map[string]string{
		"access_token":  "ya29.wrapper-b",
		"refresh_token": "1//wrapper-b",
		"id_token":      header + "." + base64.RawURLEncoding.EncodeToString(claims) + ".sig",
		"token_type":    "Bearer",
	})
	if err != nil {
		t.Fatal(err)
	}
	env[testAgyProtocolRewriteTokenEnv] = string(wrapperNoEmailBytes)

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
	if len(result.Diagnostics) != 1 || result.Diagnostics[0].Status != "ready" {
		t.Fatalf("diagnostics = %+v", result.Diagnostics)
	}
	if result.Diagnostics[0].AccountEmail != "" {
		t.Fatalf("distinct wrapper without email borrowed host email %q", result.Diagnostics[0].AccountEmail)
	}
	if !result.Diagnostics[0].AccountIdentityKnown || result.Diagnostics[0].AccountKeyHash == "" {
		t.Fatalf("distinct wrapper without email did not preserve local identity metadata: known=%v hash=%q", result.Diagnostics[0].AccountIdentityKnown, result.Diagnostics[0].AccountKeyHash)
	}
	wireJSON, err := DiagnosticsJSON(result.Diagnostics)
	if err != nil {
		t.Fatalf("DiagnosticsJSON: %v", err)
	}
	if strings.Contains(string(wireJSON), result.Diagnostics[0].AccountKeyHash) || strings.Contains(string(wireJSON), "account_key_hash") || strings.Contains(string(wireJSON), "account_identity_known") {
		t.Fatalf("DiagnosticsJSON leaked local identity metadata: %s", string(wireJSON))
	}

	// Verify resolveEffectiveOperationAccountEmail also preserves empty email for distinct wrapper runtimeHome.
	runtimeHome := t.TempDir()
	runtimeAppData := ws.AntigravityAppDataDir(runtimeHome)
	if err := os.MkdirAll(runtimeAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(runtimeAppData, "antigravity-oauth-token"), wrapperNoEmailBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	gotOpEmail := resolveEffectiveOperationAccountEmail(OperationSpec{
		Provider:     "antigravity",
		AccountEmail: "host-a@example.com",
		Environment:  env,
	}, runtimeHome, "host-a@example.com")
	if gotOpEmail != "" {
		t.Fatalf("resolveEffectiveOperationAccountEmail borrowed wrong email %q for distinct wrapper subject", gotOpEmail)
	}
}
