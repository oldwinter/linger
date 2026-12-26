package workspace

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func buildTestAntigravityTokenJSON(t *testing.T, email, accessToken, refreshToken string) []byte {
	t.Helper()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims, err := json.Marshal(map[string]string{
		"sub":   "sub-" + email,
		"email": email,
		"name":  "Test User",
	})
	if err != nil {
		t.Fatal(err)
	}
	payload := base64.RawURLEncoding.EncodeToString(claims)
	idToken := header + "." + payload + ".signature-secret-xyz"
	raw, err := json.Marshal(map[string]string{
		"access_token":  accessToken,
		"refresh_token": refreshToken,
		"id_token":      idToken,
		"token_type":    "Bearer",
	})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestReadAntigravityEffectivePublicIdentityPrefersRuntimeHomeOverHost(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"APPDATA":         filepath.Join(home, "AppData", "Roaming"),
	}

	hostDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(hostDir, 0o700); err != nil {
		t.Fatal(err)
	}
	hostToken := buildTestAntigravityTokenJSON(t, "oldwinter102@gmail.com", "ya29.host-access-secret", "1//host-refresh-secret")
	if err := os.WriteFile(filepath.Join(hostDir, antigravityOAuthTokenFile), hostToken, 0o600); err != nil {
		t.Fatal(err)
	}

	// Without a runtime home token, effective identity reads the host store.
	emptyRuntimeHome := t.TempDir()
	hostIdentity, ok := ReadAntigravityEffectivePublicIdentity(emptyRuntimeHome, env)
	if !ok || hostIdentity.Email != "oldwinter102@gmail.com" {
		t.Fatalf("host fallback identity = %+v (ok=%v), want oldwinter102@gmail.com", hostIdentity, ok)
	}

	// When a wrapper such as agy-locked rewrites <runtimeHome>/gemini/antigravity-cli/antigravity-oauth-token,
	// effective identity must report the wrapper-enforced account rather than the host account.
	wrappedRuntimeHome := t.TempDir()
	wrappedAppDataDir := AntigravityAppDataDir(wrappedRuntimeHome)
	if err := os.MkdirAll(wrappedAppDataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	wrappedToken := buildTestAntigravityTokenJSON(t, "oldwinter9@gmail.com", "ya29.wrapped-access-secret", "1//wrapped-refresh-secret")
	if err := os.WriteFile(filepath.Join(wrappedAppDataDir, antigravityOAuthTokenFile), wrappedToken, 0o600); err != nil {
		t.Fatal(err)
	}

	effective, ok := ReadAntigravityEffectivePublicIdentity(wrappedRuntimeHome, env)
	if !ok || effective.Email != "oldwinter9@gmail.com" {
		t.Fatalf("effective identity = %+v (ok=%v), want oldwinter9@gmail.com", effective, ok)
	}

	// Strict non-secret boundary: serialized public identity never carries raw OAuth tokens or local-only AccountKeyHash.
	serialized, err := json.Marshal(effective)
	if err != nil {
		t.Fatal(err)
	}
	text := string(serialized)
	for _, secret := range []string{"ya29.wrapped-access-secret", "1//wrapped-refresh-secret", "signature-secret-xyz", effective.AccountKeyHash, "AccountKeyHash", "account_key_hash"} {
		if strings.Contains(text, secret) {
			t.Fatalf("serialized AntigravityPublicIdentity leaked secret/internal field %q: %s", secret, text)
		}
	}
}

func TestAntigravityProbeSeparatesLegacyCredentialRotationFromAccountChanges(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	env := map[string]string{"HOME": t.TempDir()}
	signal := AntigravityProbeIdentitySignal{CustomWrapper: true}
	probe := func(payload []byte) AntigravityPublicIdentity {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, antigravityOAuthTokenFile), payload, 0o600); err != nil {
			t.Fatal(err)
		}
		id, state := ResolveAntigravityProbePublicIdentityState(t.Context(), dir, signal, env)
		if id.Email != "" || state == AntigravityIdentityInconclusive || (state == AntigravityIdentityKnown) != (id.AccountKeyHash != "") {
			t.Fatal("unexpected account metadata for an email-less login")
		}
		return id
	}
	for _, raw := range []string{"initial-token", "rotated-token"} {
		if probe([]byte(raw)).AccountKeyHash != "" {
			t.Error("unparseable legacy seed became a diagnostic account")
		}
	}
	first := probe(buildTestAntigravityTokenWithoutEmailJSON(t, "a", "one", "grant-a"))
	rotated := probe(buildTestAntigravityTokenWithoutEmailJSON(t, "a", "two", "grant-a"))
	switched := probe(buildTestAntigravityTokenWithoutEmailJSON(t, "b", "two", "grant-b"))
	if first.AccountKeyHash == "" || first.AccountKeyHash != rotated.AccountKeyHash ||
		switched.AccountKeyHash == "" || switched.AccountKeyHash == first.AccountKeyHash {
		t.Fatal("expected only a subject switch to change the diagnostic account")
	}
	signal.TokenModified = true
	if probe([]byte("wrapper-grant")).AccountKeyHash == "" {
		t.Fatal("an isolated grant written by the wrapper lost its scope")
	}
}

func TestReadAntigravityPublicIdentityInAppDataDirRejectsSymlink(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}
	dir := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside-token.json")
	token := buildTestAntigravityTokenJSON(t, "symlink@example.com", "ya29.symlink-secret", "1//symlink-refresh")
	if err := os.WriteFile(outside, token, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, antigravityOAuthTokenFile)); err != nil {
		t.Fatal(err)
	}
	if identity, ok := ReadAntigravityPublicIdentityInAppDataDir(dir); ok || identity.Email != "" {
		t.Fatalf("symlinked token file must be ignored, got %+v (ok=%v)", identity, ok)
	}
}

func buildTestAntigravityTokenWithoutEmailJSON(t *testing.T, subject, accessToken, refreshToken string) []byte {
	t.Helper()
	payloadMap := map[string]string{
		"access_token":  accessToken,
		"refresh_token": refreshToken,
		"token_type":    "Bearer",
	}
	if subject != "" {
		header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
		claims, err := json.Marshal(map[string]string{"sub": subject})
		if err != nil {
			t.Fatal(err)
		}
		payloadMap["id_token"] = header + "." + base64.RawURLEncoding.EncodeToString(claims) + ".sig"
	}
	raw, err := json.Marshal(payloadMap)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestReadAntigravityEffectivePublicIdentityDoesNotBorrowHostEmailForDistinctWrapperSubject(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	env := map[string]string{
		"HOME":            home,
		"XDG_CONFIG_HOME": filepath.Join(home, ".config"),
		"APPDATA":         filepath.Join(home, "AppData", "Roaming"),
	}

	hostDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(hostDir, 0o700); err != nil {
		t.Fatal(err)
	}
	hostToken := buildTestAntigravityTokenJSON(t, "host-a@example.com", "ya29.host-a", "1//host-a")
	if err := os.WriteFile(filepath.Join(hostDir, antigravityOAuthTokenFile), hostToken, 0o600); err != nil {
		t.Fatal(err)
	}

	// Distinct wrapper subject without email must preserve empty email instead of borrowing host-a@example.com.
	distinctSubHome := t.TempDir()
	distinctSubDir := AntigravityAppDataDir(distinctSubHome)
	if err := os.MkdirAll(distinctSubDir, 0o700); err != nil {
		t.Fatal(err)
	}
	wrapperToken := buildTestAntigravityTokenWithoutEmailJSON(t, "sub-wrapper-b", "ya29.wrapper-b", "1//wrapper-b")
	if err := os.WriteFile(filepath.Join(distinctSubDir, antigravityOAuthTokenFile), wrapperToken, 0o600); err != nil {
		t.Fatal(err)
	}
	gotDistinct, ok := ReadAntigravityEffectivePublicIdentity(distinctSubHome, env)
	if !ok {
		t.Fatal("expected distinct wrapper identity to be observed")
	}
	if gotDistinct.Email != "" {
		t.Fatalf("distinct wrapper without email borrowed wrong email %q", gotDistinct.Email)
	}
	if gotDistinct.Subject != "sub-wrapper-b" {
		t.Fatalf("Subject = %q, want sub-wrapper-b", gotDistinct.Subject)
	}

	// Distinct wrapper token with neither subject nor email (different refresh token hash) must also stay empty.
	opaqueWrapperHome := t.TempDir()
	opaqueWrapperDir := AntigravityAppDataDir(opaqueWrapperHome)
	if err := os.MkdirAll(opaqueWrapperDir, 0o700); err != nil {
		t.Fatal(err)
	}
	opaqueToken := buildTestAntigravityTokenWithoutEmailJSON(t, "", "ya29.opaque-b", "1//opaque-b")
	if err := os.WriteFile(filepath.Join(opaqueWrapperDir, antigravityOAuthTokenFile), opaqueToken, 0o600); err != nil {
		t.Fatal(err)
	}
	gotOpaque, ok := ReadAntigravityEffectivePublicIdentity(opaqueWrapperHome, env)
	if !ok {
		t.Fatal("expected opaque wrapper identity to be observed")
	}
	if gotOpaque.Email != "" {
		t.Fatalf("opaque wrapper without email borrowed wrong email %q", gotOpaque.Email)
	}

	// Confirmed same subject without email MAY safely borrow the host account's email.
	sameSubHome := t.TempDir()
	sameSubDir := AntigravityAppDataDir(sameSubHome)
	if err := os.MkdirAll(sameSubDir, 0o700); err != nil {
		t.Fatal(err)
	}
	sameSubToken := buildTestAntigravityTokenWithoutEmailJSON(t, "sub-host-a@example.com", "ya29.same-a", "1//same-a")
	if err := os.WriteFile(filepath.Join(sameSubDir, antigravityOAuthTokenFile), sameSubToken, 0o600); err != nil {
		t.Fatal(err)
	}
	gotSame, ok := ReadAntigravityEffectivePublicIdentity(sameSubHome, env)
	if !ok || gotSame.Email != "host-a@example.com" {
		t.Fatalf("same-subject identity = %+v (ok=%v), want Email=host-a@example.com", gotSame, ok)
	}
}
