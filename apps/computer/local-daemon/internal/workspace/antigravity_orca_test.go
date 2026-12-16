package workspace

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func withAntigravityOrcaHooks(
	t *testing.T,
	resolveFn func(string, map[string]string) string,
	runFn func(context.Context, string, map[string]string) ([]byte, error),
	nowFn func() time.Time,
) {
	t.Helper()
	antigravityKeychainHooksMu.Lock()
	origResolve := antigravityOrcaResolveExecFn
	origRun := antigravityOrcaRunFn
	origNow := antigravityOrcaNowFn
	if resolveFn != nil {
		antigravityOrcaResolveExecFn = resolveFn
	}
	if runFn != nil {
		antigravityOrcaRunFn = runFn
	}
	if nowFn != nil {
		antigravityOrcaNowFn = nowFn
	}
	antigravityKeychainHooksMu.Unlock()
	resetAntigravityOrcaIdentityCache()

	t.Cleanup(func() {
		antigravityKeychainHooksMu.Lock()
		antigravityOrcaResolveExecFn = origResolve
		antigravityOrcaRunFn = origRun
		antigravityOrcaNowFn = origNow
		antigravityKeychainHooksMu.Unlock()
		resetAntigravityOrcaIdentityCache()
	})
}

func testOrcaAntigravityJSON(t *testing.T, activeID, email, subject string, signedOut bool) []byte {
	t.Helper()
	payload := map[string]any{
		"ok": true,
		"result": map[string]any{
			"accounts": []map[string]any{
				{
					"id":         "acct-a",
					"email":      "alice@example.com",
					"subject":    "sub-alice",
					"authMethod": "consumer",
				},
				{
					"id":         "acct-b",
					"email":      "bob@example.com",
					"subject":    "sub-bob",
					"authMethod": "consumer",
				},
			},
			"activeAccountId":   activeID,
			"selectedAccountId": activeID,
			"chatAgySignedOut":  signedOut,
			"currentAccount": map[string]any{
				"email":         email,
				"subject":       subject,
				"authMethod":    "consumer",
				"identityKnown": email != "" || subject != "",
			},
		},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func testJWTOAuthTokenPayload(t *testing.T, sub, email, access, refresh string) []byte {
	t.Helper()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims, err := json.Marshal(map[string]string{"sub": sub, "email": email})
	if err != nil {
		t.Fatal(err)
	}
	idToken := header + "." + base64.RawURLEncoding.EncodeToString(claims) + ".sig"
	raw, err := json.Marshal(map[string]string{
		"access_token":  access,
		"refresh_token": refresh,
		"id_token":      idToken,
		"token_type":    "Bearer",
	})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestAntigravityOrcaKeychainInPlaceSwitchChangesAllIdentityAndAuthFingerprints(t *testing.T) {
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Host file holds a stale inactive account that agy ignores on macOS Keychain.
	staleFileToken := testJWTOAuthTokenPayload(t, "sub-stale", "stale@example.com", "ya29.stale", "1//stale")
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), staleFileToken, 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	currentMeta := AntigravityKeychainMetadata{
		KeychainPath: "/Users/test/Library/Keychains/login.keychain-db",
		Version:      "512",
		Class:        "genp",
		Service:      AntigravityKeychainService,
		Account:      AntigravityKeychainAccount,
		CreatedAt:    "20261215174214Z",
		ModifiedAt:   "20261216130000Z",
	}
	currentOrcaPayload := testOrcaAntigravityJSON(t, "acct-a", "alice@example.com", "sub-alice", false)
	var currentOrcaErr error
	var orcaCalls atomic.Int32
	now := time.Date(2026, 12, 16, 13, 0, 0, 0, time.UTC)

	withAntigravityKeychainHooks(
		t,
		"darwin",
		func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
			mu.Lock()
			defer mu.Unlock()
			return currentMeta, AntigravityKeychainFound, nil
		},
		func() bool { return false },
	)
	withAntigravityOrcaHooks(
		t,
		func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		func(context.Context, string, map[string]string) ([]byte, error) {
			orcaCalls.Add(1)
			mu.Lock()
			defer mu.Unlock()
			return currentOrcaPayload, currentOrcaErr
		},
		func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return now
		},
	)

	idA, incA := AntigravityAccountIdentityFingerprintChecked(env)
	if incA || idA == "" {
		t.Fatalf("initial checked fingerprint = (%q, inc=%v), want non-empty conclusive", idA, incA)
	}
	idAPlain := AntigravityAccountIdentityFingerprint(env)
	authA := AntigravityAuthFingerprint(env)
	if idAPlain != idA {
		t.Fatalf("plain identity fingerprint %q != checked %q", idAPlain, idA)
	}
	// Cache hit: three calls with unchanged Keychain mdat within TTL must run Orca only once.
	if calls := orcaCalls.Load(); calls != 1 {
		t.Fatalf("orcaCalls = %d after 3 calls with same mdat, want 1 (cached)", calls)
	}

	// 1. Routine OAuth access-token refresh updates Keychain mdat while Orca still reports Account A:
	// all identity & auth fingerprints MUST remain identical so warm residents and cooldowns survive.
	mu.Lock()
	currentMeta.ModifiedAt = "20261216130500Z"
	mu.Unlock()

	idARefresh, incRefresh := AntigravityAccountIdentityFingerprintChecked(env)
	authARefresh := AntigravityAuthFingerprint(env)
	if incRefresh || idARefresh != idA {
		t.Fatalf("routine mdat refresh changed identity fingerprint: %q -> %q (inc=%v)", idA, idARefresh, incRefresh)
	}
	if authARefresh != authA {
		t.Fatalf("routine mdat refresh changed AntigravityAuthFingerprint: %q -> %q", authA, authARefresh)
	}
	if calls := orcaCalls.Load(); calls != 2 {
		t.Fatalf("orcaCalls = %d after mdat change, want 2", calls)
	}

	// 2. Orca in-place account switch A -> B updates ONLY mdat (cdat unchanged, stale host file untouched):
	// all identity & auth fingerprints MUST change immediately.
	mu.Lock()
	currentMeta.ModifiedAt = "20261216131000Z"
	currentOrcaPayload = testOrcaAntigravityJSON(t, "acct-b", "bob@example.com", "sub-bob", false)
	mu.Unlock()

	idB, incB := AntigravityAccountIdentityFingerprintChecked(env)
	idBPlain := AntigravityAccountIdentityFingerprint(env)
	authB := AntigravityAuthFingerprint(env)
	if incB || idB == "" || idB == idA {
		t.Fatalf("Orca in-place switch A -> B did not change checked identity fingerprint: %q -> %q (inc=%v)", idA, idB, incB)
	}
	if idBPlain != idB {
		t.Fatalf("Orca in-place switch plain %q != checked %q", idBPlain, idB)
	}
	if authB == authA {
		t.Fatal("Orca in-place switch A -> B did not change AntigravityAuthFingerprint (parked resident would not recycle)")
	}

	// 3. Same-second switch with unchanged mdat still refreshes immediately after cache invalidation.
	mu.Lock()
	currentOrcaPayload = testOrcaAntigravityJSON(t, "acct-a", "alice@example.com", "sub-alice", false)
	mu.Unlock()
	InvalidateAntigravityOrcaIdentityCache()
	idBackToA, incBackToA := AntigravityAccountIdentityFingerprintChecked(env)
	if incBackToA || idBackToA != idA {
		t.Fatalf("post-invalidation revert to A = (%q, inc=%v), want %q", idBackToA, incBackToA, idA)
	}

	// 4. Transient Orca deadline timeout after a Keychain mdat change is reported inconclusive
	// rather than flapping to a non-Orca fingerprint.
	mu.Lock()
	currentMeta.ModifiedAt = "20261216131500Z"
	currentOrcaErr = context.DeadlineExceeded
	mu.Unlock()
	if fp, inc := AntigravityAccountIdentityFingerprintChecked(env); !inc || fp != "" {
		t.Fatalf("transient Orca timeout = (%q, inc=%v), want (\"\", true)", fp, inc)
	}

	// 5. Orca sign-out produces a distinct fingerprint from signed-in Account A and Account B.
	mu.Lock()
	currentOrcaErr = nil
	currentOrcaPayload = testOrcaAntigravityJSON(t, "", "", "", true)
	mu.Unlock()
	idSignedOut, incSignedOut := AntigravityAccountIdentityFingerprintChecked(env)
	if incSignedOut || idSignedOut == idA || idSignedOut == idB {
		t.Fatalf("Orca signed-out fingerprint = (%q, inc=%v), want distinct from A and B", idSignedOut, incSignedOut)
	}
}

func TestReadAntigravityHostActivePublicIdentityAndProbeSuppressStaleHostFileOnKeychain(t *testing.T) {
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	staleFileToken := testJWTOAuthTokenPayload(t, "sub-stale", "stale@example.com", "ya29.stale", "1//stale")
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), staleFileToken, 0o600); err != nil {
		t.Fatal(err)
	}

	probeAppData := filepath.Join(t.TempDir(), "probe", "gemini", "antigravity-cli")
	if err := os.MkdirAll(probeAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := SeedAntigravityAppDataDir(probeAppData, env); err != nil {
		t.Fatal(err)
	}

	meta := AntigravityKeychainMetadata{
		KeychainPath: "/Users/test/Library/Keychains/login.keychain-db",
		Version:      "512",
		Class:        "genp",
		Service:      AntigravityKeychainService,
		Account:      AntigravityKeychainAccount,
		CreatedAt:    "20261215174214Z",
		ModifiedAt:   "20261216130000Z",
	}
	withAntigravityKeychainHooks(
		t,
		"darwin",
		func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
			return meta, AntigravityKeychainFound, nil
		},
		func() bool { return false },
	)

	// 1. Keychain active + Orca unavailable: must NOT fall back to stale host file.
	if got, ok, kc := ReadAntigravityHostActivePublicIdentityWithMode(env); ok || !kc {
		t.Fatalf("Keychain active without Orca = (%+v, ok=%v, kc=%v), want (empty, false, true)", got, ok, kc)
	}
	if got, ok := ResolveAntigravityProbePublicIdentity(probeAppData, false, env); ok {
		t.Fatalf("untouched probe dir on Keychain without Orca leaked stale host file: %+v", got)
	}

	// 2. Keychain active + Orca reports active account B: both host active & untouched probe resolve B.
	withAntigravityOrcaHooks(
		t,
		func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		func(context.Context, string, map[string]string) ([]byte, error) {
			return testOrcaAntigravityJSON(t, "acct-b", "bob@example.com", "sub-bob", false), nil
		},
		time.Now,
	)
	gotActive, ok, kc := ReadAntigravityHostActivePublicIdentityWithMode(env)
	if !ok || !kc || gotActive.Email != "bob@example.com" || gotActive.Subject != "sub-bob" {
		t.Fatalf("Keychain active with Orca = (%+v, ok=%v, kc=%v), want bob@example.com", gotActive, ok, kc)
	}
	gotProbe, ok := ResolveAntigravityProbePublicIdentity(probeAppData, false, env)
	if !ok || gotProbe.Email != "bob@example.com" || gotProbe.AccountKeyHash != gotActive.AccountKeyHash {
		t.Fatalf("untouched probe dir on Keychain with Orca = (%+v, ok=%v), want bob@example.com", gotProbe, ok)
	}

	// 3. Wrapper rewrote probeAppData token (appDataTokenModified=true): wrapper account wins over Orca.
	wrapperToken := testJWTOAuthTokenPayload(t, "sub-wrapper", "locked@example.com", "ya29.wrap", "1//wrap")
	if err := os.WriteFile(filepath.Join(probeAppData, antigravityOAuthTokenFile), wrapperToken, 0o600); err != nil {
		t.Fatal(err)
	}
	gotWrapper, ok := ResolveAntigravityProbePublicIdentity(probeAppData, true, env)
	if !ok || gotWrapper.Email != "locked@example.com" {
		t.Fatalf("modified probe dir wrapper identity = (%+v, ok=%v), want locked@example.com", gotWrapper, ok)
	}

	// 4. Forced file storage uses the host file directly instead of Keychain/Orca.
	forcedEnv := map[string]string{
		"HOME":                             userHome,
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
	}
	gotForced, ok, kc := ReadAntigravityHostActivePublicIdentityWithMode(forcedEnv)
	if !ok || kc || gotForced.Email != "stale@example.com" {
		t.Fatalf("forced file_store active identity = (%+v, ok=%v, kc=%v), want stale@example.com", gotForced, ok, kc)
	}
}

func TestAntigravityRuntimeHomeRepairsDriftedAccountAfterWrapperRemoval(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	env := map[string]string{
		"HOME":                             userHome,
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
	}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}

	hostB := testJWTOAuthTokenPayload(t, "sub-host-b", "host-b@example.com", "ya29.host-b", "1//host-b")
	wrapperA := testJWTOAuthTokenPayload(t, "sub-wrapper-a", "wrapper-a@example.com", "ya29.wrap-a", "1//wrap-a")
	hostBRefreshed := testJWTOAuthTokenPayload(t, "sub-host-b", "host-b@example.com", "ya29.host-b-2", "1//host-b")
	wrapperAID, ok := ParseAntigravityPublicIdentity(wrapperA)
	if !ok {
		t.Fatal("ParseAntigravityPublicIdentity(wrapperA) failed")
	}
	hostBID, ok := ParseAntigravityPublicIdentity(hostB)
	if !ok {
		t.Fatal("ParseAntigravityPublicIdentity(hostB) failed")
	}

	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), hostB, 0o600); err != nil {
		t.Fatal(err)
	}
	identity := antigravityTestIdentity()
	retires := 0
	retire := func(string) error {
		retires++
		return nil
	}

	// Initial prepare seeds host B and writes .linger-auth-source.sha256 for host B.
	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	destTokenPath := filepath.Join(AntigravityAppDataDir(home.Path), antigravityOAuthTokenFile)
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Simulate an active wrapper (agy-locked) overwriting the isolated token with Account A
	// while the host file (and .linger-auth-source.sha256) remain on Account B.
	if err := os.WriteFile(destTokenPath, wrapperA, 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. While the wrapper is active (ExpectedAccountKeyHash == wrapper A), preserve A with 0 retires.
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(context.Background(), root, env, identity, retire, AntigravityRuntimeHomeOptions{
		ExpectedAccountKeyHash: wrapperAID.AccountKeyHash,
	})
	if err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("active wrapper prepare retires = %d, want 0", retires)
	}
	gotID, ok := ReadAntigravityRuntimeHomePublicIdentity(home.Path)
	if !ok || gotID.Email != "wrapper-a@example.com" {
		t.Fatalf("active wrapper isolated identity = (%+v, ok=%v), want wrapper-a@example.com", gotID, ok)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 2. After unlocking (ExpectedAccountKeyHash == host B or empty), reconcile overwrites drifted A
	// back to host B and retires any stale parked resident once.
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(context.Background(), root, env, identity, retire, AntigravityRuntimeHomeOptions{
		ExpectedAccountKeyHash: hostBID.AccountKeyHash,
	})
	if err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("unlocked drift repair retires = %d, want 1", retires)
	}
	gotID, ok = ReadAntigravityRuntimeHomePublicIdentity(home.Path)
	if !ok || gotID.Email != "host-b@example.com" {
		t.Fatalf("unlocked repaired isolated identity = (%+v, ok=%v), want host-b@example.com", gotID, ok)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 3. Routine same-account OAuth access_token refresh inside the isolated home stays preserved.
	if err := os.WriteFile(destTokenPath, hostBRefreshed, 0o600); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(context.Background(), root, env, identity, retire, AntigravityRuntimeHomeOptions{
		ExpectedAccountKeyHash: hostBID.AccountKeyHash,
	})
	if err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("same-account refreshed token retires = %d, want 0", retires)
	}
	gotBytes, err := os.ReadFile(destTokenPath)
	if err != nil || string(gotBytes) != string(hostBRefreshed) {
		t.Fatalf("same-account refreshed token was overwritten: got=%q err=%v", gotBytes, err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
}
