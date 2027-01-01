package workspace

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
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
	t.Parallel()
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

func TestAntigravityInconclusivePreservesPlainFingerprintsAndThreeStateLookup(t *testing.T) {
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	staleFile := testJWTOAuthTokenPayload(t, "sub-stale", "stale@example.com", "ya29.stale", "1//stale")
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), staleFile, 0o600); err != nil {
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
	currentKeychainStatus := AntigravityKeychainFound
	currentOrcaPayload := testOrcaAntigravityJSON(t, "acct-a", "alice@example.com", "sub-alice", false)
	var currentOrcaErr error
	now := time.Date(2026, 12, 16, 13, 0, 0, 0, time.UTC)

	withAntigravityKeychainHooks(
		t,
		"darwin",
		func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
			mu.Lock()
			defer mu.Unlock()
			return currentMeta, currentKeychainStatus, nil
		},
		func() bool { return false },
	)
	withAntigravityOrcaHooks(
		t,
		func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		func(context.Context, string, map[string]string) ([]byte, error) {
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
		t.Fatalf("baseline checked = (%q, inc=%v)", idA, incA)
	}
	plainA := AntigravityAccountIdentityFingerprint(env)
	authA := AntigravityAuthFingerprint(env)
	if plainA != idA {
		t.Fatalf("plainA %q != idA %q", plainA, idA)
	}

	// Simulate Keychain mdat update followed by Orca IPC timeout.
	mu.Lock()
	currentMeta.ModifiedAt = "20261216130100Z"
	currentOrcaErr = context.DeadlineExceeded
	mu.Unlock()

	if fp, inc := AntigravityAccountIdentityFingerprintChecked(env); !inc || fp != "" {
		t.Fatalf("checked on Orca timeout = (%q, inc=%v), want (\"\", true)", fp, inc)
	}
	if plainInc := AntigravityAccountIdentityFingerprint(env); plainInc != plainA {
		t.Fatalf("plain identity fingerprint changed on inconclusive Orca timeout: %q -> %q", plainA, plainInc)
	}
	if authInc := AntigravityAuthFingerprint(env); authInc != authA {
		t.Fatalf("auth fingerprint changed on inconclusive Orca timeout: %q -> %q", authA, authInc)
	}
	if _, state, kc := ReadAntigravityHostActivePublicIdentityState(env); state != AntigravityIdentityInconclusive || !kc {
		t.Fatalf("host identity state on Orca timeout = (state=%v, kc=%v), want (Inconclusive, true)", state, kc)
	}

	// Keychain itself unavailable also returns Inconclusive and preserves confirmed plain fingerprints.
	mu.Lock()
	currentKeychainStatus = AntigravityKeychainUnavailable
	mu.Unlock()
	if _, state, _ := ReadAntigravityHostActivePublicIdentityState(env); state != AntigravityIdentityInconclusive {
		t.Fatalf("host identity state on Keychain unavailable = %v, want Inconclusive", state)
	}
	if plainKCInc := AntigravityAccountIdentityFingerprint(env); plainKCInc != plainA {
		t.Fatalf("plain identity fingerprint changed on Keychain unavailable: %q -> %q", plainA, plainKCInc)
	}
	if authKCInc := AntigravityAuthFingerprint(env); authKCInc != authA {
		t.Fatalf("auth fingerprint changed on Keychain unavailable: %q -> %q", authA, authKCInc)
	}
}

func TestAntigravityRuntimeHomePreservesRefreshTokenRotationWithoutSubOrEmail(t *testing.T) {
	t.Parallel()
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

	// Tokens lacking both sub and email (only access_token + refresh_token).
	hostSeed := []byte(`{"access_token":"ya29.host-1","refresh_token":"1//refresh-1","token_type":"Bearer"}`)
	rotatedIsolated := []byte(`{"access_token":"ya29.isolated-2","refresh_token":"1//refresh-2","token_type":"Bearer"}`)
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), hostSeed, 0o600); err != nil {
		t.Fatal(err)
	}

	identity := antigravityTestIdentity()
	retires := 0
	retire := func(string) error {
		retires++
		return nil
	}

	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	destTokenPath := filepath.Join(AntigravityAppDataDir(home.Path), antigravityOAuthTokenFile)
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Simulate agy rotating its refresh_token inside the isolated runtime home.
	if err := os.WriteFile(destTokenPath, rotatedIsolated, 0o600); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(context.Background(), root, env, identity, retire, AntigravityRuntimeHomeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("refresh-token rotation without sub/email retired resident %d times, want 0", retires)
	}
	gotBytes, err := os.ReadFile(destTokenPath)
	if err != nil || string(gotBytes) != string(rotatedIsolated) {
		t.Fatalf("rotated token without sub/email was overwritten: got=%q err=%v", gotBytes, err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Also verify refresh that drops id_token/sub while retaining the same email is preserved.
	hostWithSub := testJWTOAuthTokenPayload(t, "sub-alice", "alice@example.com", "ya29.a1", "1//a1")
	refreshedEmailOnly := []byte(`{"access_token":"ya29.a2","refresh_token":"1//a2","email":"alice@example.com"}`)
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), hostWithSub, 0o600); err != nil {
		t.Fatal(err)
	}
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(destTokenPath, refreshedEmailOnly, 0o600); err != nil {
		t.Fatal(err)
	}
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(context.Background(), root, env, identity, retire, AntigravityRuntimeHomeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("same-email refresh without sub retired resident %d times, want 0", retires)
	}
	gotBytes, err = os.ReadFile(destTokenPath)
	if err != nil || string(gotBytes) != string(refreshedEmailOnly) {
		t.Fatalf("same-email refresh without sub was overwritten: got=%q err=%v", gotBytes, err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestParseOrcaAntigravityActiveIdentityStrictValidation(t *testing.T) {
	t.Parallel()
	// 1. Active B (missing subject) + stale current A (email a + subject sub-a) must NOT splice "B email + A hash".
	mismatchRaw := []byte(`{
		"ok": true,
		"result": {
			"accounts": [
				{"id": "acct-b", "email": "bob@example.com", "subject": "", "authMethod": "consumer"}
			],
			"activeAccountId": "acct-b",
			"currentAccount": {"email": "alice@example.com", "subject": "sub-alice", "authMethod": "consumer", "identityKnown": true}
		}
	}`)
	if id, status := parseOrcaAntigravityActiveIdentity(mismatchRaw); status != antigravityOrcaIdentityInconclusive || id.Email != "" || id.AccountKeyHash != "" {
		t.Fatalf("mismatched active/current = (%+v, status=%v), want (empty, inconclusive)", id, status)
	}

	// 2. Active B (email only) + current (subject only, no email to verify match) must stay inconclusive.
	disjointRaw := []byte(`{
		"ok": true,
		"result": {
			"accounts": [
				{"id": "acct-b", "email": "bob@example.com", "subject": "", "authMethod": "consumer"}
			],
			"activeAccountId": "acct-b",
			"currentAccount": {"email": "", "subject": "sub-alice", "authMethod": "consumer", "identityKnown": true}
		}
	}`)
	if id, status := parseOrcaAntigravityActiveIdentity(disjointRaw); status != antigravityOrcaIdentityInconclusive || id.Email != "" {
		t.Fatalf("disjoint active/current = (%+v, status=%v), want (empty, inconclusive)", id, status)
	}

	// 3. Active B (missing subject) + matching current B (same email + sub-bob) safely enriches subject.
	matchingRaw := []byte(`{
		"ok": true,
		"result": {
			"accounts": [
				{"id": "acct-b", "email": "bob@example.com", "subject": "", "authMethod": "consumer"}
			],
			"activeAccountId": "acct-b",
			"currentAccount": {"email": "bob@example.com", "subject": "sub-bob", "authMethod": "consumer", "identityKnown": true}
		}
	}`)
	if id, status := parseOrcaAntigravityActiveIdentity(matchingRaw); status != antigravityOrcaIdentityFound || id.Email != "bob@example.com" || id.Subject != "sub-bob" {
		t.Fatalf("matching active/current = (%+v, status=%v), want bob/sub-bob found", id, status)
	}

	// 4. Empty or incomplete JSON results must be treated as inconclusive, NEVER SignedOut.
	for name, raw := range map[string]string{
		"empty_result":       `{"ok": true, "result": {}}`,
		"null_result":        `{"ok": true, "result": null}`,
		"null_antigravity":   `{"ok": true, "result": {"antigravity": null}}`,
		"empty_antigravity":  `{"ok": true, "result": {"antigravity": {}}}`,
		"other_agent_only":   `{"ok": true, "result": {"codex": {"activeAccountId": "c1"}}}`,
		"dangling_active_id": `{"ok": true, "result": {"accounts": [], "activeAccountId": "missing"}}`,
		"nonempty_no_active": `{"ok": true, "result": {"accounts": [{"id":"a1","email":"a@example.com"}], "activeAccountId": "", "selectedAccountId": "", "chatAgySignedOut": false, "currentAccount": {"identityKnown": false}}}`,
	} {
		if _, status := parseOrcaAntigravityActiveIdentity([]byte(raw)); status != antigravityOrcaIdentityInconclusive {
			t.Fatalf("%s: status = %v, want inconclusive (never signed out)", name, status)
		}
	}

	// 5. Explicit empty vault with accounts: [] and no active/current is SignedOut.
	emptyVaultRaw := []byte(`{"ok": true, "result": {"accounts": [], "activeAccountId": "", "selectedAccountId": "", "chatAgySignedOut": false}}`)
	if _, status := parseOrcaAntigravityActiveIdentity(emptyVaultRaw); status != antigravityOrcaIdentitySignedOut {
		t.Fatalf("explicit empty vault status = %v, want signed out", status)
	}
}

func TestAntigravityOrcaGenerationPreventsStaleOverwriteAndCoalescesInFlight(t *testing.T) {
	env := map[string]string{"HOME": t.TempDir()}
	payloadA := testOrcaAntigravityJSON(t, "acct-a", "alice@example.com", "sub-alice", false)
	payloadB := testOrcaAntigravityJSON(t, "acct-b", "bob@example.com", "sub-bob", false)

	gen0Started := make(chan struct{})
	releaseGen0 := make(chan struct{})
	var calls atomic.Int32

	withAntigravityOrcaHooks(
		t,
		func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		func(ctx context.Context, _ string, _ map[string]string) ([]byte, error) {
			n := calls.Add(1)
			if n == 1 {
				close(gen0Started)
				<-releaseGen0
				return payloadA, nil
			}
			return payloadB, nil
		},
		time.Now,
	)

	// Launch two concurrent Gen-0 calls: they must coalesce onto a single runOrca call.
	var wg sync.WaitGroup
	wg.Add(2)
	for range 2 {
		go func() {
			defer wg.Done()
			_, _ = resolveAntigravityOrcaActiveIdentity(env, "fp-same-second")
		}()
	}
	<-gen0Started
	time.Sleep(15 * time.Millisecond)
	if got := calls.Load(); got != 1 {
		t.Fatalf("concurrent same-gen calls spawned %d probes, want 1 (coalesced)", got)
	}

	// Same-second switch invalidates cache (bumping generation 0 -> 1) and probes B.
	InvalidateAntigravityOrcaIdentityCache()
	idB, statusB := resolveAntigravityOrcaActiveIdentity(env, "fp-same-second")
	if statusB != antigravityOrcaIdentityFound || idB.Email != "bob@example.com" {
		t.Fatalf("Gen-1 probe = (%+v, status=%v), want bob@example.com", idB, statusB)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("calls after Gen-1 = %d, want 2", got)
	}

	// Now release stale Gen-0 probe returning A: it must NOT overwrite cached B.
	close(releaseGen0)
	wg.Wait()

	cachedID, cachedStatus := resolveAntigravityOrcaActiveIdentity(env, "fp-same-second")
	if cachedStatus != antigravityOrcaIdentityFound || cachedID.Email != "bob@example.com" {
		t.Fatalf("post-stale cache = (%+v, status=%v), want bob@example.com preserved", cachedID, cachedStatus)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("cache hit after stale Gen-0 spawned extra probe: calls=%d, want 2", got)
	}
}

func TestAntigravityOrcaFailureClassificationAndConsecutiveBackoff(t *testing.T) {
	env := map[string]string{"HOME": t.TempDir()}
	payloadA := testOrcaAntigravityJSON(t, "acct-a", "alice@example.com", "sub-alice", false)

	var mu sync.Mutex
	now := time.Date(2026, 12, 16, 14, 0, 0, 0, time.UTC)
	var currentErr error
	var calls atomic.Int32

	withAntigravityOrcaHooks(
		t,
		func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		func(ctx context.Context, _ string, _ map[string]string) ([]byte, error) {
			calls.Add(1)
			mu.Lock()
			err := currentErr
			mu.Unlock()
			if err != nil {
				return nil, err
			}
			return payloadA, nil
		},
		func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return now
		},
	)

	// 1. Seed prior success so hadPriorOrca == true.
	if id, status := resolveAntigravityOrcaActiveIdentity(env, "fp-1"); status != antigravityOrcaIdentityFound || id.Email != "alice@example.com" {
		t.Fatalf("initial = (%+v, %v)", id, status)
	}

	// 2. Ordinary non-timeout error (exit 1) after mdat change returns inconclusive AND enters short backoff immediately.
	mu.Lock()
	currentErr = errors.New("exit status 1")
	mu.Unlock()
	if _, status := resolveAntigravityOrcaActiveIdentity(env, "fp-2"); status != antigravityOrcaIdentityInconclusive {
		t.Fatalf("ordinary failure status = %v, want inconclusive", status)
	}
	if calls.Load() != 2 {
		t.Fatalf("calls = %d, want 2", calls.Load())
	}

	// Immediate follow-up (even after invalidation) stays backed off and does not spawn a subprocess.
	InvalidateAntigravityOrcaIdentityCache()
	if _, status := resolveAntigravityOrcaActiveIdentity(env, "fp-2"); status != antigravityOrcaIdentityInconclusive {
		t.Fatalf("backed-off failure status = %v, want inconclusive", status)
	}
	if calls.Load() != 2 {
		t.Fatalf("calls during backoff = %d, want 2 (no hot-loop spawn)", calls.Load())
	}

	// Advance clock past 2s backoff -> recovers cleanly and clears backoff.
	mu.Lock()
	now = now.Add(3 * time.Second)
	currentErr = nil
	mu.Unlock()
	if id, status := resolveAntigravityOrcaActiveIdentity(env, "fp-2"); status != antigravityOrcaIdentityFound || id.Email != "alice@example.com" {
		t.Fatalf("post-backoff recovery = (%+v, %v), want alice found", id, status)
	}
	if calls.Load() != 3 {
		t.Fatalf("calls after recovery = %d, want 3", calls.Load())
	}
}

func TestOrcaExecutableCandidates(t *testing.T) {
	const systemApp = "/Applications/Orca.app/Contents/Resources/bin/orca"
	const userApp = "/home/test/Applications/Orca.app/Contents/Resources/bin/orca"
	for _, tc := range []struct {
		name, goos, searchPath string
		home                   string
		files                  []string
		noFallback             bool
		wantLookup, processHit string
		want                   string
		wantProbes             []string
	}{
		{
			name: "linux ignores screen reader", goos: "linux", searchPath: "/bin",
			files: []string{"/bin/orca"}, wantLookup: "orca-ide",
		},
		{
			name: "linux ignores exe suffix", goos: "linux", searchPath: "/bin",
			files: []string{"/bin/orca-ide.exe"}, wantLookup: "orca-ide",
			wantProbes: []string{"/bin/orca-ide"},
		},
		{
			name: "linux first IDE on PATH", goos: "linux", searchPath: "/first:/second",
			files: []string{"/first/orca", "/second/orca-ide", "/first/orca-ide"}, want: "/first/orca-ide",
		},
		{
			name: "linux process fallback", goos: "linux", searchPath: "/bin",
			files: []string{"/process/orca-ide"}, wantLookup: "orca-ide", processHit: "/process/orca-ide", want: "/process/orca-ide",
		},
		{
			name: "linux no process fallback", goos: "linux", searchPath: "/bin", noFallback: true,
			files: []string{"/process/orca-ide"}, processHit: "/process/orca-ide",
		},
		{
			name: "linux rejects relative process hit", goos: "linux", searchPath: "/bin",
			files: []string{"relative/orca-ide"}, wantLookup: "orca-ide", processHit: "relative/orca-ide",
		},
		{
			name: "linux rechecks process executable", goos: "linux", searchPath: "/bin",
			wantLookup: "orca-ide", processHit: "/missing/orca-ide",
		},
		{
			name: "darwin ignores earlier exe", goos: "darwin", searchPath: "/bin:/next",
			files: []string{"/bin/orca.exe", "/next/orca"}, want: "/next/orca",
			wantProbes: []string{"/bin/orca", "/next/orca"},
		},
		{
			name: "darwin PATH before bundles", goos: "darwin", searchPath: "/bin", home: "/home/test",
			files: []string{systemApp, userApp, "/bin/orca-ide", "/bin/orca"}, want: "/bin/orca",
		},
		{
			name: "darwin process before bundles", goos: "darwin", searchPath: "/bin", home: "/home/test",
			files: []string{systemApp, userApp, "/process/orca"}, wantLookup: "orca", processHit: "/process/orca", want: "/process/orca",
		},
		{
			name: "darwin system before user", goos: "darwin", home: "/home/test",
			files: []string{userApp, systemApp}, wantLookup: "orca", want: systemApp,
		},
		{
			name: "darwin user bundle", goos: "darwin", home: "/home/test",
			files: []string{userApp}, wantLookup: "orca", want: userApp,
		},
		{
			name: "darwin relative home", goos: "darwin", home: "relative",
			files: []string{"relative/Applications/Orca.app/Contents/Resources/bin/orca"}, wantLookup: "orca",
		},
		{
			name: "windows exe in first directory", goos: "windows", searchPath: `"C:/Orca Bin";D:/bin`,
			files: []string{"D:/bin/orca", "C:/Orca Bin/orca.exe"}, want: "C:/Orca Bin/orca.exe",
			wantProbes: []string{"C:/Orca Bin/orca", "C:/Orca Bin/orca.exe"},
		},
		{
			name: "windows exact before exe", goos: "windows", searchPath: "C:/bin",
			files: []string{"C:/bin/orca.exe", "C:/bin/orca"}, want: "C:/bin/orca",
		},
		{
			name: "windows rejects wrong names", goos: "windows", searchPath: "C:/bin",
			files: []string{"C:/bin/orca-ide.exe", "C:/bin/orca.cmd"}, wantLookup: "orca",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Model target paths in memory, independent of the host's volume syntax.
			var lookedUp string
			var probes []string
			lookup := orcaExecutableLookup{
				isAbs: func(goos, file string) bool {
					if goos == "windows" {
						return isAbsoluteOrcaPath(goos, file)
					}
					return path.IsAbs(filepath.ToSlash(file))
				},
				isExecutable: func(file string) bool {
					file = filepath.ToSlash(file)
					probes = append(probes, file)
					return slices.Contains(tc.files, file)
				},
				lookPath: func(name string) (string, error) {
					if lookedUp != "" {
						t.Fatalf("unexpected second process lookup for %q after %q", name, lookedUp)
					}
					lookedUp = name
					if tc.processHit == "" {
						return "", os.ErrNotExist
					}
					return tc.processHit, nil
				},
			}
			env := map[string]string{"PATH": tc.searchPath, "HOME": tc.home}
			if got := filepath.ToSlash(lookup.resolve(tc.goos, env, !tc.noFallback)); got != tc.want {
				t.Fatalf("resolved %q, want %q", got, tc.want)
			}
			if lookedUp != tc.wantLookup {
				t.Fatalf("process lookup %q, want %q", lookedUp, tc.wantLookup)
			}
			if tc.wantProbes != nil && !slices.Equal(probes, tc.wantProbes) {
				t.Fatalf("executable probes %q, want %q", probes, tc.wantProbes)
			}
		})
	}
}

func TestResolveAntigravityOrcaExecutableRejectsRelativePathsAndRelativePATH(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable permission test")
	}
	tmp := t.TempDir()
	relDir := filepath.Join(tmp, "relbin")
	absDir := filepath.Join(tmp, "absbin")
	for _, d := range []string{relDir, absDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, p := range []string{filepath.Join(relDir, "orca"), filepath.Join(absDir, "orca")} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(tmp); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	// Relative ORCA_CLI_COMMAND must be rejected even when it exists relative to CWD.
	if got := ResolveAntigravityOrcaExecutable("darwin", map[string]string{
		"HOME":             tmp,
		"ORCA_CLI_COMMAND": "./relbin/orca",
	}, false); got != "" {
		t.Fatalf("relative ORCA_CLI_COMMAND resolved to %q, want empty", got)
	}

	// Relative PATH entry must be skipped even when it contains ./relbin/orca.
	if got := ResolveAntigravityOrcaExecutable("darwin", map[string]string{
		"HOME": tmp,
		"PATH": ".:./relbin",
	}, true); got != "" && !filepath.IsAbs(got) {
		t.Fatalf("relative PATH resolved to non-absolute %q", got)
	}
	if got := ResolveAntigravityOrcaExecutable("darwin", map[string]string{
		"HOME":             tmp,
		"ORCA_CLI_COMMAND": "orca",
		"PATH":             ".:./relbin",
	}, false); got != "" {
		t.Fatalf("bare ORCA_CLI_COMMAND with relative-only PATH resolved to %q, want empty", got)
	}

	// Absolute PATH entry succeeds.
	if got := ResolveAntigravityOrcaExecutable("darwin", map[string]string{
		"HOME":             tmp,
		"ORCA_CLI_COMMAND": "orca",
		"PATH":             "./relbin:" + absDir,
	}, false); got != filepath.Join(absDir, "orca") {
		t.Fatalf("absolute PATH entry resolved to %q, want %q", got, filepath.Join(absDir, "orca"))
	}

	// Cross-platform Windows absolute path helper rejects relative & drive-relative forms.
	if isAbsoluteOrcaPath("windows", `C:relative\orca.exe`) || isAbsoluteOrcaPath("windows", `\drive-relative\orca.exe`) || isAbsoluteOrcaPath("windows", `.\orca.exe`) {
		t.Fatal("Windows relative path erroneously classified as absolute")
	}
	if !isAbsoluteOrcaPath("windows", `C:\Program Files\Orca\orca.exe`) || !isAbsoluteOrcaPath("windows", `\\server\share\orca.exe`) {
		t.Fatal("Valid Windows absolute path rejected")
	}
}

func TestDefaultRunAntigravityOrcaAccountListStreamingLimitCancelAndInheritedPipe(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell subprocess test")
	}
	tmp := t.TempDir()

	// 1. Oversized streaming output terminates early with errAntigravityOrcaOutputLimit.
	bigScript := filepath.Join(tmp, "orca-big")
	if err := os.WriteFile(bigScript, []byte("#!/bin/sh\ndd if=/dev/zero bs=65536 count=40 2>/dev/null | tr '\\0' 'a'\nsleep 10\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx1, cancel1 := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel1()
	start1 := time.Now()
	_, err := defaultRunAntigravityOrcaAccountList(ctx1, bigScript, nil)
	if !errors.Is(err, errAntigravityOrcaOutputLimit) {
		t.Fatalf("oversized output error = %v, want errAntigravityOrcaOutputLimit", err)
	}
	if elapsed := time.Since(start1); elapsed > 2*time.Second {
		t.Fatalf("oversized output took %v, expected early streaming abort", elapsed)
	}

	// 2. Parent ctx cancellation terminates promptly.
	slowScript := filepath.Join(tmp, "orca-slow")
	if err := os.WriteFile(slowScript, []byte("#!/bin/sh\nsleep 30\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx2, cancel2 := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel2()
	start2 := time.Now()
	_, err = defaultRunAntigravityOrcaAccountList(ctx2, slowScript, nil)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("slow command error = %v, want DeadlineExceeded", err)
	}
	if elapsed := time.Since(start2); elapsed > 2*time.Second {
		t.Fatalf("slow command took %v, expected prompt termination", elapsed)
	}

	// 3. Inherited pipe FD held by a grandchild still finishes within bounded pipe cleanup.
	pipeScript := filepath.Join(tmp, "orca-pipe")
	if err := os.WriteFile(pipeScript, []byte("#!/bin/sh\n(sleep 30) &\necho '{\"ok\":true}'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx3, cancel3 := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel3()
	start3 := time.Now()
	out, err := defaultRunAntigravityOrcaAccountList(ctx3, pipeScript, nil)
	if elapsed := time.Since(start3); elapsed > 2*time.Second {
		t.Fatalf("inherited-pipe command hung for %v (err=%v, out=%q)", elapsed, err, string(out))
	}
}

func TestResolveAntigravityProbeIdentitySignalPreventsKeychainHijackOnIdenticalSeedBytes(t *testing.T) {
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	fileAccountA := testJWTOAuthTokenPayload(t, "sub-file-a", "file-a@example.com", "ya29.a", "1//a")
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), fileAccountA, 0o600); err != nil {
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
	withAntigravityOrcaHooks(
		t,
		func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		func(context.Context, string, map[string]string) ([]byte, error) {
			return testOrcaAntigravityJSON(t, "acct-b", "bob@example.com", "sub-bob", false), nil
		},
		time.Now,
	)

	// 1. Explicit CustomWrapper signal prevents Keychain Account B from hijacking identical-byte file Account A.
	gotOverride, state := ResolveAntigravityProbePublicIdentityState(context.Background(), probeAppData, AntigravityProbeIdentitySignal{
		CustomWrapper: true,
	}, env)
	if state != AntigravityIdentityKnown || gotOverride.Email != "file-a@example.com" {
		t.Fatalf("override probe identity = (%+v, state=%v), want file-a@example.com", gotOverride, state)
	}

	// 2. Rewriting/replacing the isolated token file with identical bytes still flips ModifiedComparedTo via inode/mtime.
	before := ReadAntigravityAppDataTokenState(probeAppData)
	tokenPath := filepath.Join(probeAppData, antigravityOAuthTokenFile)
	tmpToken := tokenPath + ".tmp"
	if err := os.WriteFile(tmpToken, fileAccountA, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmpToken, tokenPath); err != nil {
		t.Fatal(err)
	}
	after := ReadAntigravityAppDataTokenState(probeAppData)
	if !before.ModifiedComparedTo(after) {
		t.Fatal("atomic rename with identical bytes was not detected by ModifiedComparedTo")
	}
	gotRewritten, state := ResolveAntigravityProbePublicIdentityState(context.Background(), probeAppData, AntigravityProbeIdentitySignal{
		TokenModified: before.ModifiedComparedTo(after),
	}, env)
	if state != AntigravityIdentityKnown || gotRewritten.Email != "file-a@example.com" {
		t.Fatalf("rewritten identical-byte probe identity = (%+v, state=%v), want file-a@example.com", gotRewritten, state)
	}
}

func TestParseOrcaAntigravityIdentityAccountsNullIsInconclusive(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name string
		raw  string
	}{
		{"flat_accounts_null", `{"ok":true,"result":{"accounts":null}}`},
		{"nested_accounts_null", `{"ok":true,"result":{"antigravity":{"accounts":null,"currentAccount":{"email":null,"identityKnown":false}}}}`},
		{"accounts_non_array", `{"ok":true,"result":{"accounts":{}}}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parsed := ParseOrcaAntigravityIdentity([]byte(tc.raw))
			if parsed.State != AntigravityIdentityInconclusive || parsed.SignedOut {
				t.Fatalf("%s: ParseOrcaAntigravityIdentity = %+v, want Inconclusive (not SignedOut)", tc.name, parsed)
			}
			_, status := parseOrcaAntigravityActiveIdentity([]byte(tc.raw))
			if status != antigravityOrcaIdentityInconclusive {
				t.Fatalf("%s: status = %v, want antigravityOrcaIdentityInconclusive", tc.name, status)
			}
		})
	}
}

func TestPrepareAntigravityRuntimeHomeProtectsAdoptedWrapperAcrossFilelessKeychainAndHostDigestChange(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	userAppData := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(userAppData, 0o700); err != nil {
		t.Fatal(err)
	}

	wrapperB := []byte(`{"access_token":"tok-wb","refresh_token":"ref-wb","email":"wrapper-b@example.com","sub":"sub-wrapper-b"}`)
	hostA1 := []byte(`{"access_token":"tok-a1","refresh_token":"ref-a1","email":"host-a1@example.com","sub":"sub-host-a1"}`)
	hostA2 := []byte(`{"access_token":"tok-a2","refresh_token":"ref-a2","email":"host-a2@example.com","sub":"sub-host-a2"}`)
	wrapperBID, ok := ParseAntigravityPublicIdentity(wrapperB)
	if !ok {
		t.Fatal("failed to parse wrapperB")
	}

	identity := antigravityTestIdentity()
	retires := 0
	retire := func(string) error {
		retires++
		return nil
	}

	// 1. Keychain fileless mode (no host antigravity-oauth-token file at all):
	// seed an empty isolated home, then simulate wrapper B writing its token.
	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
	if err != nil {
		t.Fatal(err)
	}
	destTokenPath := filepath.Join(AntigravityAppDataDir(home.Path), antigravityOAuthTokenFile)
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(destTokenPath, wrapperB, 0o600); err != nil {
		t.Fatal(err)
	}

	// Re-prepare in Keychain fileless mode with AdoptedAccountKeyHash == wrapperB:
	// MUST preserve wrapper B with 0 retires and never delete it.
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(context.Background(), root, env, identity, retire, AntigravityRuntimeHomeOptions{
		ExpectedAccountKeyHash: wrapperBID.AccountKeyHash,
		AdoptedAccountKeyHash:  wrapperBID.AccountKeyHash,
	})
	if err != nil {
		t.Fatal(err)
	}
	if retires != 0 {
		t.Fatalf("Keychain fileless adopted wrapper retires = %d, want 0", retires)
	}
	gotID, ok := ReadAntigravityRuntimeHomePublicIdentity(home.Path)
	if !ok || gotID.Email != "wrapper-b@example.com" {
		t.Fatalf("Keychain fileless adopted wrapper identity = (%+v, ok=%v), want wrapper-b@example.com", gotID, ok)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 2. Host creates file A1 and later rotates/switches to host file A2 (source digest changes):
	// while AdoptedAccountKeyHash matches wrapper B, wrapper B MUST NOT be overwritten.
	hostTokenPath := filepath.Join(userAppData, antigravityOAuthTokenFile)
	for _, hostPayload := range [][]byte{hostA1, hostA2} {
		if err := os.WriteFile(hostTokenPath, hostPayload, 0o600); err != nil {
			t.Fatal(err)
		}
		retires = 0
		home, err = PrepareAntigravityRuntimeHomeWithOptions(context.Background(), root, env, identity, retire, AntigravityRuntimeHomeOptions{
			ExpectedAccountKeyHash: wrapperBID.AccountKeyHash,
			AdoptedAccountKeyHash:  wrapperBID.AccountKeyHash,
		})
		if err != nil {
			t.Fatal(err)
		}
		if retires != 0 {
			t.Fatalf("host digest change adopted wrapper retires = %d, want 0", retires)
		}
		gotID, ok = ReadAntigravityRuntimeHomePublicIdentity(home.Path)
		if !ok || gotID.Email != "wrapper-b@example.com" {
			t.Fatalf("host digest change adopted wrapper identity = (%+v, ok=%v), want wrapper-b@example.com", gotID, ok)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}
	}

	// 3. Once the wrapper is unlocked (AdoptedAccountKeyHash empty), host A2 replaces wrapper B.
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(context.Background(), root, env, identity, retire, AntigravityRuntimeHomeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("unlocked self-heal retires = %d, want 1", retires)
	}
	gotID, ok = ReadAntigravityRuntimeHomePublicIdentity(home.Path)
	if !ok || gotID.Email != "host-a2@example.com" {
		t.Fatalf("unlocked self-heal identity = (%+v, ok=%v), want host-a2@example.com", gotID, ok)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestRunBoundedOrcaCommandStripsSensitiveProviderAndControlPlaneEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell env-dump test requires POSIX sh")
	}
	dir := t.TempDir()
	dumpScript := filepath.Join(dir, "orca")
	if err := os.WriteFile(dumpScript, []byte("#!/bin/sh\n/usr/bin/env\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{
		"PATH":              os.Getenv("PATH"),
		"HOME":              dir,
		"TMPDIR":            dir,
		"XDG_CONFIG_HOME":   filepath.Join(dir, "xdg"),
		"LANG":              "en_US.UTF-8",
		"LC_ALL":            "C",
		"ORCA_CLI_COMMAND":  dumpScript,
		"ORCA_SOCKET_PATH":  filepath.Join(dir, "orca.sock"),
		"GEMINI_API_KEY":    "AIza-secret-gemini",
		"GOOGLE_API_KEY":    "AIza-secret-google",
		"ANTHROPIC_API_KEY": "sk-ant-secret",
		"OPENAI_API_KEY":    "sk-openai-secret",
		"CURSOR_API_KEY":    "cur-secret",
		"MY_CUSTOM_TOKEN":   "tok-secret",
		"MY_APP_SECRET":     "app-secret",
		"ORCA_SOCKET_TOKEN": "orca-sock-secret",
		"ORCA_ENVIRONMENT":  "local",
		"ORCA_SECRET_TOKEN": "x", "LC_SECRET": "x", "LC_FUTURE": "x", "ORCA_SOCKET_EXTRA": "x",
		"LINGER_SERVICE_TOKEN": "linger-secret",
		"ANTIGRAVITY_API_KEY":  "agy-secret",
	}

	out, err := RunBoundedOrcaCommand(context.Background(), dumpScript, nil, env)
	if err != nil {
		t.Fatalf("RunBoundedOrcaCommand: %v", err)
	}
	rendered := string(out)
	for _, forbidden := range []string{
		"GEMINI_API_KEY", "AIza-secret-gemini",
		"GOOGLE_API_KEY", "AIza-secret-google",
		"ANTHROPIC_API_KEY", "sk-ant-secret",
		"OPENAI_API_KEY", "sk-openai-secret",
		"CURSOR_API_KEY", "cur-secret",
		"MY_CUSTOM_TOKEN", "tok-secret",
		"MY_APP_SECRET", "app-secret",
		"ORCA_SOCKET_TOKEN", "orca-sock-secret",
		"ORCA_SECRET_TOKEN", "LC_SECRET", "LC_FUTURE", "ORCA_SOCKET_EXTRA",
		"LINGER_SERVICE_TOKEN", "linger-secret",
		"ANTIGRAVITY_API_KEY", "agy-secret",
	} {
		if strings.Contains(rendered, forbidden) {
			t.Fatalf("orca subprocess env leaked forbidden entry %q:\n%s", forbidden, rendered)
		}
	}
	for _, required := range []string{
		"HOME=" + dir,
		"XDG_CONFIG_HOME=" + filepath.Join(dir, "xdg"),
		"ORCA_SOCKET_PATH=" + filepath.Join(dir, "orca.sock"), "ORCA_ENVIRONMENT=local",
	} {
		if !strings.Contains(rendered, required) {
			t.Fatalf("orca subprocess env missing allowlisted entry %q:\n%s", required, rendered)
		}
	}

	// Passing nil env must ALSO filter os.Environ() instead of inheriting secrets.
	t.Setenv("GEMINI_API_KEY", "AIza-process-env-secret")
	outNil, err := RunBoundedOrcaCommand(context.Background(), dumpScript, nil, nil)
	if err != nil {
		t.Fatalf("RunBoundedOrcaCommand(nil env): %v", err)
	}
	if strings.Contains(string(outNil), "GEMINI_API_KEY") || strings.Contains(string(outNil), "AIza-process-env-secret") {
		t.Fatalf("orca subprocess with nil env inherited GEMINI_API_KEY:\n%s", string(outNil))
	}
}

func TestAntigravityOrcaStaleGenerationCannotReturnOldAccountOrOverwriteFallbackSegment(t *testing.T) {
	home := t.TempDir()
	env := map[string]string{"HOME": home}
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

	gen1Entered := make(chan struct{})
	releaseGen1 := make(chan struct{})
	var callNum atomic.Int32
	withAntigravityOrcaHooks(
		t,
		func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		func(ctx context.Context, _ string, _ map[string]string) ([]byte, error) {
			switch callNum.Add(1) {
			case 1:
				close(gen1Entered)
				<-releaseGen1
				return testOrcaAntigravityJSON(t, "acct-a", "alice@example.com", "sub-alice", false), nil
			case 2:
				return testOrcaAntigravityJSON(t, "acct-b", "bob@example.com", "sub-bob", false), nil
			default:
				return nil, context.DeadlineExceeded
			}
		},
		time.Now,
	)

	// Start gen-1 fingerprint/identity read (blocks inside Orca call 1).
	type gen1Res struct {
		id     AntigravityPublicIdentity
		status antigravityOrcaIdentityStatus
	}
	gen1Done := make(chan gen1Res, 1)
	go func() {
		id, status := resolveAntigravityOrcaActiveIdentityContext(context.Background(), env, meta.Fingerprint())
		gen1Done <- gen1Res{id: id, status: status}
	}()
	<-gen1Entered

	// Invalidate cache (gen 1 -> gen 2) and resolve gen-2 Account B, populating fallback segment with B.
	InvalidateAntigravityOrcaIdentityCache()
	fpB := AntigravityAccountIdentityFingerprint(env)
	if fpB == "" {
		t.Fatal("expected non-empty gen-2 fingerprint for Account B")
	}

	// Release stale gen-1 flight (returning Account A): MUST NOT return Account A
	// and MUST NOT overwrite the confirmed fallback segment from B back to A.
	close(releaseGen1)
	gotGen1 := <-gen1Done
	if gotGen1.id.Email == "alice@example.com" {
		t.Fatalf("stale gen-1 flight returned old Account A: %+v", gotGen1)
	}
	if gotGen1.status == antigravityOrcaIdentityFound && gotGen1.id.Email != "bob@example.com" {
		t.Fatalf("stale gen-1 flight returned unexpected identity: %+v", gotGen1)
	}

	// Explicitly attempt a stale-generation segment write and verify fallback stays B.
	sourceDir := AntigravityUserAppDataDir(env)
	storeAntigravityConfirmedKeychainSegment(sourceDir, 0, "stale-segment-a\n", true)
	InvalidateAntigravityOrcaIdentityCache()
	// Next Orca call times out (inconclusive): fallback segment MUST still produce fpB!
	fpFallback := AntigravityAccountIdentityFingerprint(env)
	if fpFallback != fpB {
		t.Fatalf("fallback fingerprint after stale gen-1 completion = %q, want gen-2 fpB %q", fpFallback, fpB)
	}
}

func TestIsCustomAntigravityWrapperPathDistinguishesOfficialBinaryFromWrapper(t *testing.T) {
	dir := t.TempDir()
	// Create a synthetic native Mach-O binary named `agy` (official binary).
	officialAgy := filepath.Join(dir, "agy")
	if err := os.WriteFile(officialAgy, []byte{0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00}, 0o755); err != nil {
		t.Fatal(err)
	}
	// Create a synthetic shell wrapper named `agy` (`#!` header).
	scriptDir := t.TempDir()
	scriptAgy := filepath.Join(scriptDir, "agy")
	if err := os.WriteFile(scriptAgy, []byte("#!/bin/sh\nexec agy \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	// Create a differently named wrapper `agy-locked`.
	lockedWrapper := filepath.Join(dir, "agy-locked")
	if err := os.WriteFile(lockedWrapper, []byte{0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00}, 0o755); err != nil {
		t.Fatal(err)
	}

	alias := filepath.Join(dir, "alias-for-official")
	if err := os.Symlink(officialAgy, alias); err != nil {
		if runtime.GOOS != "windows" {
			t.Fatal(err)
		}
		alias = officialAgy
	}
	if IsCustomAntigravityWrapperPath(alias, alias) || IsCustomAntigravityWrapperPath(officialAgy, alias) || IsCustomAntigravityWrapperPath("", alias) {
		t.Fatal("official binary alias misclassified as wrapper")
	}
	if IsCustomAntigravityWrapperPath(officialAgy, "") {
		t.Fatal("standard non-override agy must not be classified as custom wrapper")
	}
	if IsCustomAntigravityWrapperPath(officialAgy, officialAgy) {
		t.Fatal("explicitly configured official native agy binary was misclassified as custom wrapper")
	}
	if !IsCustomAntigravityWrapperPath(scriptAgy, "") {
		t.Fatal("PATH script was misclassified as a native binary")
	}
	if !IsCustomAntigravityWrapperPath(scriptAgy, scriptAgy) {
		t.Fatal("shebang wrapper script named agy was not classified as custom wrapper")
	}
	if !IsCustomAntigravityWrapperPath(lockedWrapper, "~/.lingerx/tools/agy-locked") {
		t.Fatal("custom agy-locked wrapper was not classified as custom wrapper")
	}

	// Verify probe identity resolution for an explicitly configured official `agy`
	// binary (CustomWrapper=false) picks Keychain B over stale host file A.
	home := t.TempDir()
	env := map[string]string{"HOME": home}
	userAppData := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(userAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	staleFileA := []byte(`{"access_token":"tok-a","refresh_token":"ref-a","email":"stale-a@example.com","sub":"sub-a"}`)
	if err := os.WriteFile(filepath.Join(userAppData, antigravityOAuthTokenFile), staleFileA, 0o600); err != nil {
		t.Fatal(err)
	}
	probeAppData := AntigravityAppDataDir(t.TempDir())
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
	withAntigravityOrcaHooks(
		t,
		func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		func(context.Context, string, map[string]string) ([]byte, error) {
			return testOrcaAntigravityJSON(t, "acct-b", "bob@example.com", "sub-bob", false), nil
		},
		time.Now,
	)

	gotOfficial, state := ResolveAntigravityProbePublicIdentityState(context.Background(), probeAppData, AntigravityProbeIdentitySignal{
		CustomWrapper: IsCustomAntigravityWrapperPath(alias, alias),
	}, env)
	if state != AntigravityIdentityKnown || gotOfficial.Email != "bob@example.com" {
		t.Fatalf("explicitly configured official agy identity = (%+v, state=%v), want bob@example.com", gotOfficial, state)
	}
}

func TestAntigravitySameFingerprintDoesNotConfirmInconclusiveOrStaleFailure(t *testing.T) {
	env := map[string]string{"HOME": t.TempDir()}
	meta := AntigravityKeychainMetadata{CreatedAt: "unchanged"}
	withAntigravityKeychainHooks(t, "darwin", func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
		return meta, AntigravityKeychainFound, nil
	}, func() bool { return false })
	a := testOrcaAntigravityJSON(t, "acct-a", "alice@example.com", "sub-alice", false)
	b := testOrcaAntigravityJSON(t, "acct-b", "bob@example.com", "sub-bob", false)
	var calls atomic.Int32
	var clock atomic.Int64
	entered, release := make(chan struct{}), make(chan struct{})
	withAntigravityOrcaHooks(t, func(string, map[string]string) string { return "/bin/orca" }, func(context.Context, string, map[string]string) ([]byte, error) {
		switch calls.Add(1) {
		case 1:
			return a, nil
		case 2:
			return []byte(`{"ok":true,"result":{"antigravity":{"accounts":null}}}`), nil
		case 3:
			close(entered)
			<-release
			return nil, context.DeadlineExceeded
		case 4:
			return b, nil
		default:
			return nil, context.DeadlineExceeded
		}
	}, func() time.Time { return time.Unix(clock.Load(), 0) })
	fpA := AntigravityAccountIdentityFingerprint(env)
	if calls.Load() != 1 {
		t.Fatalf("expected baseline probe, got %d", calls.Load())
	}
	clock.Store(20)
	if fp, inc := AntigravityAccountIdentityFingerprintChecked(env); !inc || fp != "" {
		t.Fatal("unchanged Keychain metadata promoted an inconclusive Orca response")
	}
	done := make(chan string, 1)
	clock.Store(40)
	go func() { done <- AntigravityAccountIdentityFingerprint(env) }()
	select {
	case <-entered:
	case <-done:
		t.Fatalf("expected delayed probe, calls=%d", calls.Load())
	case <-time.After(2 * time.Second):
		t.Fatal("probe timed out")
	}
	InvalidateAntigravityOrcaIdentityCache()
	fpB := AntigravityAccountIdentityFingerprint(env)
	close(release)
	if got := <-done; got != fpB || fpA == fpB {
		t.Fatal("late failure borrowed the replacement generation")
	}
	InvalidateAntigravityOrcaIdentityCache()
	if got := AntigravityAccountIdentityFingerprint(env); got != fpB {
		t.Fatal("late failure overwrote the fallback fingerprint")
	}
}

func TestAntigravityCredentialProbeUsesOneParentBoundObservation(t *testing.T) {
	env := map[string]string{"HOME": t.TempDir()}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	calls := 0
	withAntigravityKeychainHooks(t, "darwin", func(child context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
		calls++
		if calls == 2 {
			cancel()
			if child.Err() != context.Canceled {
				t.Fatal("metadata probe lost parent cancellation")
			}
		}
		return AntigravityKeychainMetadata{CreatedAt: "one"}, AntigravityKeychainFound, nil
	}, func() bool { return false })
	mode, rev, found := AntigravityCredentialProbeContext(ctx, env)
	if calls != 1 || mode != AntigravityStorageKeychain || rev == "" || !found {
		t.Fatalf("got %d probes, mode %q, found %v", calls, mode, found)
	}
	if _, rev, found = AntigravityCredentialProbeContext(ctx, env); found || rev != "" {
		t.Fatal("canceled probe returned a credential")
	}
	AntigravityCredentialProbeContext(ctx, env)
	if calls != 2 {
		t.Fatal("already canceled context launched another probe")
	}
}

func TestAntigravityKeychainRecoveryWithoutPublicIdentity(t *testing.T) {
	status := AntigravityKeychainNotFound
	withAntigravityKeychainHooks(t, "darwin", func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
		return AntigravityKeychainMetadata{CreatedAt: "20261215174214Z"}, status, nil
	}, func() bool { return false })
	withAntigravityOrcaHooks(t, func(string, map[string]string) string { return "test-orca" }, func(context.Context, string, map[string]string) ([]byte, error) { return nil, context.DeadlineExceeded }, time.Now)
	env := map[string]string{"HOME": t.TempDir()}
	file := AntigravityAccountIdentityFingerprint(env)
	status = AntigravityKeychainFound
	if _, state, active := ReadAntigravityHostActivePublicIdentityState(env); !active || state != AntigravityIdentityInconclusive {
		t.Fatal("expected Keychain with unavailable metadata")
	}
	if AntigravityAccountIdentityFingerprint(env) == file {
		t.Error("active Keychain borrowed the previous file fingerprint")
	}
}
