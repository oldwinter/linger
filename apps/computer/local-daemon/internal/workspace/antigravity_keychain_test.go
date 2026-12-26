package workspace

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func withAntigravityKeychainHooks(
	t *testing.T,
	goos string,
	metaFn func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error),
	containerFn func() bool,
) {
	t.Helper()
	antigravityKeychainHooksMu.Lock()
	origGOOS := antigravityGOOS
	origMeta := antigravityKeychainMetaFn
	origMetaHooked := antigravityKeychainMetaHooked
	origContainer := antigravityContainerCheckFn
	origOrcaResolve := antigravityOrcaResolveExecFn
	origOrcaRun := antigravityOrcaRunFn
	origOrcaNow := antigravityOrcaNowFn
	if goos != "" {
		antigravityGOOS = func() string { return goos }
	}
	if metaFn != nil {
		antigravityKeychainMetaFn = metaFn
		antigravityKeychainMetaHooked = true
	}
	if containerFn != nil {
		antigravityContainerCheckFn = containerFn
	}
	// Default Keychain unit tests disable live host Orca CLI discovery unless
	// explicitly hooked by the test.
	antigravityOrcaResolveExecFn = func(string, map[string]string) string { return "" }
	antigravityKeychainHooksMu.Unlock()
	resetAntigravityOrcaIdentityCache()

	t.Cleanup(func() {
		antigravityKeychainHooksMu.Lock()
		antigravityGOOS = origGOOS
		antigravityKeychainMetaFn = origMeta
		antigravityKeychainMetaHooked = origMetaHooked
		antigravityContainerCheckFn = origContainer
		antigravityOrcaResolveExecFn = origOrcaResolve
		antigravityOrcaRunFn = origOrcaRun
		antigravityOrcaNowFn = origOrcaNow
		antigravityKeychainHooksMu.Unlock()
		resetAntigravityOrcaIdentityCache()
	})
}

func TestParseAntigravityKeychainMetadataAndFingerprint(t *testing.T) {
	t.Parallel()
	sampleV1 := `keychain: "/Users/alice/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    0x00000007 <blob>="gemini"
    "acct"<blob>="antigravity"
    "cdat"<timedate>=0x32303236313230383139323530305A00  "20261208192500Z\000"
    "mdat"<timedate>=0x32303236313230383139323530305A00  "20261208192500Z\000"
    "svce"<blob>="gemini"
`
	meta1 := ParseAntigravityKeychainMetadata(sampleV1)
	if meta1.KeychainPath != "/Users/alice/Library/Keychains/login.keychain-db" ||
		meta1.Version != "512" ||
		meta1.Class != "genp" ||
		meta1.Account != "antigravity" ||
		meta1.Service != "gemini" ||
		meta1.CreatedAt != "20261208192500Z" ||
		meta1.ModifiedAt != "20261208192500Z" {
		t.Fatalf("unexpected parsed metadata: %+v", meta1)
	}
	fp1 := meta1.Fingerprint()
	if len(fp1) != 64 {
		t.Fatalf("fingerprint length = %d, want 64 hex chars (%q)", len(fp1), fp1)
	}

	// Updating mdat (for example after external account switch in agy/Orca)
	// must produce a different fingerprint.
	sampleV2 := `keychain: "/Users/alice/Library/Keychains/login.keychain-db"
version: 512
class: "genp"
attributes:
    "acct"<blob>="antigravity"
    "cdat"<timedate>=0x32303236313230383139323530305A00  "20261208192500Z\000"
    "mdat"<timedate>=0x32303236313230383139323631345A00  "20261208192614Z\000"
    "svce"<blob>="gemini"
`
	meta2 := ParseAntigravityKeychainMetadata(sampleV2)
	if meta2.ModifiedAt != "20261208192614Z" {
		t.Fatalf("mdat = %q, want 20261208192614Z", meta2.ModifiedAt)
	}
	if meta2.Fingerprint() == fp1 {
		t.Fatal("fingerprint did not change when mdat updated")
	}

	// Hex-only timedate without display quote still decodes cleanly.
	hexOnly := `"cdat"<timedate>=0x32303236313230383139323530305A00`
	metaHex := ParseAntigravityKeychainMetadata(hexOnly)
	if metaHex.CreatedAt != "20261208192500Z" {
		t.Fatalf("hex-only cdat = %q, want 20261208192500Z", metaHex.CreatedAt)
	}

	// Unrecognized non-empty metadata output still hashes via rawDigest fallback.
	metaFallback := ParseAntigravityKeychainMetadata("unexpected-macos-format")
	if len(metaFallback.Fingerprint()) != 64 {
		t.Fatalf("fallback fingerprint = %q, want 64-char sha256", metaFallback.Fingerprint())
	}
	if (AntigravityKeychainMetadata{}).Fingerprint() != "" {
		t.Fatal("empty metadata must have empty fingerprint")
	}
}

func TestAntigravityKeychainEligibilityAndFallback(t *testing.T) {
	withAntigravityKeychainHooks(t, "darwin", nil, func() bool { return false })

	userHome := t.TempDir()
	baseEnv := map[string]string{"HOME": userHome}
	appDataDir := AntigravityUserAppDataDir(baseEnv)

	if eligible, mode := AntigravityKeychainEligibility("darwin", baseEnv, appDataDir); !eligible || mode != AntigravityStorageKeychain {
		t.Fatalf("darwin desktop = (%v, %s), want (true, keychain)", eligible, mode)
	}
	if eligible, mode := AntigravityKeychainEligibility("linux", baseEnv, appDataDir); eligible || mode != AntigravityStorageFileStore {
		t.Fatalf("linux = (%v, %s), want (false, file_store)", eligible, mode)
	}
	if eligible, mode := AntigravityKeychainEligibility("windows", baseEnv, appDataDir); eligible || mode != AntigravityStorageFileStore {
		t.Fatalf("windows = (%v, %s), want (false, file_store)", eligible, mode)
	}

	for _, envCase := range []struct {
		name string
		env  map[string]string
	}{
		{"ssh_connection", map[string]string{"HOME": userHome, "SSH_CONNECTION": "10.0.0.1 12345 10.0.0.2 22"}},
		{"ssh_client", map[string]string{"HOME": userHome, "SSH_CLIENT": "10.0.0.1 12345 22"}},
		{"ssh_tty", map[string]string{"HOME": userHome, "SSH_TTY": "/dev/ttys001"}},
		{"wsl_distro", map[string]string{"HOME": userHome, "WSL_DISTRO_NAME": "Ubuntu"}},
		{"wsl_interop", map[string]string{"HOME": userHome, "WSL_INTEROP": "/run/WSL/1_interop"}},
		{"container_env", map[string]string{"HOME": userHome, "container": "podman"}},
	} {
		t.Run(envCase.name, func(t *testing.T) {
			if eligible, mode := AntigravityKeychainEligibility("darwin", envCase.env, appDataDir); eligible || mode != AntigravityStorageFileStore {
				t.Fatalf("%s = (%v, %s), want (false, file_store)", envCase.name, eligible, mode)
			}
		})
	}

	// Isolated profile home must not touch the shared host Keychain.
	isolatedEnv := map[string]string{"HOME": userHome, "ANTIGRAVITY_HOME": filepath.Join(t.TempDir(), "profile-b")}
	if eligible, mode := AntigravityKeychainEligibility("darwin", isolatedEnv, AntigravityUserAppDataDir(isolatedEnv)); eligible || mode != AntigravityStorageIsolatedHome {
		t.Fatalf("isolated home = (%v, %s), want (false, isolated_home)", eligible, mode)
	}

	// AGY_CLI_FORCE_FILE_TOKEN_STORAGE truthy values force file_store on macOS desktop.
	for _, tc := range []struct {
		raw      string
		eligible bool
		mode     AntigravityCredentialStorageMode
	}{
		{"1", false, AntigravityStorageFileStore},
		{"true", false, AntigravityStorageFileStore},
		{"TRUE", false, AntigravityStorageFileStore},
		{"yes", false, AntigravityStorageFileStore},
		{"on", false, AntigravityStorageFileStore},
		{"0", true, AntigravityStorageKeychain},
		{"false", true, AntigravityStorageKeychain},
		{"", true, AntigravityStorageKeychain},
	} {
		t.Run("force_file_token_storage_"+tc.raw, func(t *testing.T) {
			env := map[string]string{"HOME": userHome, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": tc.raw}
			if eligible, mode := AntigravityKeychainEligibility("darwin", env, appDataDir); eligible != tc.eligible || mode != tc.mode {
				t.Fatalf("AGY_CLI_FORCE_FILE_TOKEN_STORAGE=%q -> (%v, %s), want (%v, %s)", tc.raw, eligible, mode, tc.eligible, tc.mode)
			}
		})
	}

	// cache/antigravity-keyring-unavailable forces file_store on macOS desktop.
	cacheDir := filepath.Join(appDataDir, "cache")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cacheDir, AntigravityKeyringUnavailableFile), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if eligible, mode := AntigravityKeychainEligibility("darwin", baseEnv, appDataDir); eligible || mode != AntigravityStorageFileStore {
		t.Fatalf("keyring-unavailable flag = (%v, %s), want (false, file_store)", eligible, mode)
	}
}

func TestAntigravityCredentialRevisionTracksMacOSKeychainAndFileFallback(t *testing.T) {
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}

	var probeCalls atomic.Int32
	currentStatus := AntigravityKeychainFound
	currentMeta := AntigravityKeychainMetadata{
		KeychainPath: "/Users/alice/Library/Keychains/login.keychain-db",
		Version:      "512",
		Class:        "genp",
		Service:      AntigravityKeychainService,
		Account:      AntigravityKeychainAccount,
		CreatedAt:    "20261208192500Z",
		ModifiedAt:   "20261208192500Z",
	}

	withAntigravityKeychainHooks(
		t,
		"darwin",
		func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
			probeCalls.Add(1)
			return currentMeta, currentStatus, nil
		},
		func() bool { return false },
	)

	if mode := AntigravityStorageMode(env); mode != AntigravityStorageKeychain {
		t.Fatalf("storage mode = %s, want keychain", mode)
	}
	rev1 := AntigravityCredentialRevision(env)
	auth1 := AntigravityAuthFingerprint(env)
	if rev1 == "" || auth1 == "" {
		t.Fatalf("expected non-empty revision/fingerprint: rev=%q auth=%q", rev1, auth1)
	}

	// Routine macOS Keychain access-token refresh updates mdat with no file
	// changes on disk: AntigravityCredentialRevision MUST track mdat for CAS
	// conflict detection, while AntigravityAuthFingerprint stays stable so warm
	// resident `agy` processes are not recycled unnecessarily.
	currentMeta.ModifiedAt = "20261208193000Z"
	rev2 := AntigravityCredentialRevision(env)
	auth2 := AntigravityAuthFingerprint(env)
	if rev2 == rev1 {
		t.Fatal("AntigravityCredentialRevision did not change on macOS Keychain mdat update")
	}
	if auth2 != auth1 {
		t.Fatal("AntigravityAuthFingerprint unexpectedly changed on routine macOS Keychain mdat update")
	}

	// Real macOS Keychain logout/re-login (cdat change) MUST change both
	// AntigravityCredentialRevision and AntigravityAuthFingerprint.
	currentMeta.CreatedAt = "20261208193100Z"
	revAfterCdat := AntigravityCredentialRevision(env)
	authAfterCdat := AntigravityAuthFingerprint(env)
	if revAfterCdat == rev2 {
		t.Fatal("AntigravityCredentialRevision did not change on macOS Keychain cdat update")
	}
	if authAfterCdat == auth2 {
		t.Fatal("AntigravityAuthFingerprint did not change on macOS Keychain cdat update")
	}
	rev2 = revAfterCdat
	auth2 = authAfterCdat

	// Updating settings.json changes AntigravityAuthFingerprint (to recycle
	// parked residents) without changing AntigravityCredentialRevision (so UI
	// theme changes do not drop quota cooldowns).
	if err := os.WriteFile(filepath.Join(sourceDir, antigravitySettingsFile), []byte(`{"theme":"light"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if revAfterSettings := AntigravityCredentialRevision(env); revAfterSettings != rev2 {
		t.Fatal("settings.json edit unexpectedly changed AntigravityCredentialRevision")
	}
	if authAfterSettings := AntigravityAuthFingerprint(env); authAfterSettings == auth2 {
		t.Fatal("settings.json edit did not change AntigravityAuthFingerprint")
	}

	// Keychain exit 44 (not found) falls back to file_store and tracks token file.
	currentStatus = AntigravityKeychainNotFound
	if mode := AntigravityStorageMode(env); mode != AntigravityStorageFileStore {
		t.Fatalf("storage mode on exit 44 = %s, want file_store", mode)
	}
	revExit44 := AntigravityCredentialRevision(env)
	if revExit44 == rev2 {
		t.Fatal("transition from Keychain found to exit 44 did not change revision")
	}
	tokenPath := filepath.Join(sourceDir, antigravityOAuthTokenFile)
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"file-tok-1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	revFile1 := AntigravityCredentialRevision(env)
	if revFile1 == revExit44 {
		t.Fatal("file fallback token write did not change revision")
	}

	// Creating cache/antigravity-keyring-unavailable skips Keychain probe completely.
	cacheDir := filepath.Join(sourceDir, "cache")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cacheDir, AntigravityKeyringUnavailableFile), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	beforeCalls := probeCalls.Load()
	revFlag := AntigravityCredentialRevision(env)
	if probeCalls.Load() != beforeCalls {
		t.Fatalf("Keychain probe was invoked (%d -> %d) despite antigravity-keyring-unavailable", beforeCalls, probeCalls.Load())
	}
	if revFlag == revFile1 {
		t.Fatal("adding antigravity-keyring-unavailable did not change revision")
	}
}

func TestAntigravityUserAppDataDirHonorsAppDataDirAndAntigravityHome(t *testing.T) {
	t.Parallel()
	home := filepath.Join(t.TempDir(), "user-home")
	agyHomeDirect := filepath.Join(t.TempDir(), "agy-profile-direct")
	agyHomeNested := filepath.Join(t.TempDir(), "agy-profile-nested")
	nestedAppData := filepath.Join(agyHomeNested, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(nestedAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	explicitAppData := filepath.Join(t.TempDir(), "explicit-app-data")

	// ANTIGRAVITY_APP_DATA_DIR has highest precedence.
	env := map[string]string{
		"HOME":                     home,
		"ANTIGRAVITY_HOME":         agyHomeDirect,
		"ANTIGRAVITY_APP_DATA_DIR": " " + explicitAppData + " ",
	}
	if got := AntigravityUserAppDataDir(env); got != explicitAppData {
		t.Fatalf("ANTIGRAVITY_APP_DATA_DIR = %q, want %q", got, explicitAppData)
	}
	if !AntigravityIsIsolatedHome(env) {
		t.Fatal("expected ANTIGRAVITY_APP_DATA_DIR to be detected as isolated home")
	}

	// ANTIGRAVITY_HOME without nested .gemini/antigravity-cli resolves directly.
	envDirect := map[string]string{"HOME": home, "ANTIGRAVITY_HOME": agyHomeDirect}
	if got := AntigravityUserAppDataDir(envDirect); got != agyHomeDirect {
		t.Fatalf("direct ANTIGRAVITY_HOME = %q, want %q", got, agyHomeDirect)
	}
	if !AntigravityIsIsolatedHome(envDirect) {
		t.Fatal("expected direct ANTIGRAVITY_HOME to be detected as isolated home")
	}

	// ANTIGRAVITY_HOME containing .gemini/antigravity-cli resolves to the nested dir.
	envNested := map[string]string{"HOME": home, "ANTIGRAVITY_HOME": agyHomeNested}
	if got := AntigravityUserAppDataDir(envNested); got != nestedAppData {
		t.Fatalf("nested ANTIGRAVITY_HOME = %q, want %q", got, nestedAppData)
	}
	if !AntigravityIsIsolatedHome(envNested) {
		t.Fatal("expected nested ANTIGRAVITY_HOME to be detected as isolated home")
	}

	// AntigravitySourceHome matches AntigravityUserAppDataDir precedence.
	if got, err := AntigravitySourceHome(envDirect); err != nil || got != agyHomeDirect {
		t.Fatalf("AntigravitySourceHome(ANTIGRAVITY_HOME) = (%q, %v), want %q", got, err, agyHomeDirect)
	}

	// Pointing ANTIGRAVITY_HOME at the default host store is not isolated.
	defaultHost := filepath.Join(home, ".gemini", "antigravity-cli")
	if AntigravityIsIsolatedHome(map[string]string{"HOME": home, "ANTIGRAVITY_HOME": defaultHost}) {
		t.Fatal("default host store should not be classified as isolated home")
	}
}

func TestAntigravityRuntimeHomeSyncsKeyringUnavailableMarker(t *testing.T) {
	t.Parallel()
	t.Run("isolated_profile_home_materializes_keyring_unavailable", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		userHome := t.TempDir()
		profileDir := filepath.Join(t.TempDir(), "agy-profile-work")
		if err := os.MkdirAll(profileDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(profileDir, antigravityOAuthTokenFile), []byte(`{"access_token":"work-tok"}`), 0o600); err != nil {
			t.Fatal(err)
		}

		env := map[string]string{"HOME": userHome, "ANTIGRAVITY_HOME": profileDir}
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
		appDataDir := AntigravityAppDataDir(home.Path)
		gotToken, err := os.ReadFile(filepath.Join(appDataDir, antigravityOAuthTokenFile))
		if err != nil || string(gotToken) != `{"access_token":"work-tok"}` {
			t.Fatalf("isolated token = %q err=%v", gotToken, err)
		}
		markerPath := filepath.Join(appDataDir, "cache", AntigravityKeyringUnavailableFile)
		if info, err := os.Lstat(markerPath); err != nil || !info.Mode().IsRegular() {
			t.Fatalf("expected cache/antigravity-keyring-unavailable in isolated runtime home: info=%v err=%v", info, err)
		}
		if retires != 1 {
			t.Fatalf("initial isolated prepare retires = %d, want 1", retires)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}

		// Repeated prepare with unchanged isolated profile must not churn or retire.
		retires = 0
		home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
		if err != nil {
			t.Fatal(err)
		}
		if retires != 0 {
			t.Fatalf("repeated isolated prepare retires = %d, want 0", retires)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}

		// SeedAntigravityAppDataDir also writes the keyring-unavailable marker for isolated profiles.
		seedDest := filepath.Join(t.TempDir(), "probe", "gemini", "antigravity-cli")
		if err := SeedAntigravityAppDataDir(seedDest, env); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(seedDest, "cache", AntigravityKeyringUnavailableFile)); err != nil {
			t.Fatalf("SeedAntigravityAppDataDir missing keyring-unavailable marker: %v", err)
		}
	})

	t.Run("host_keyring_unavailable_propagated_and_removed_when_deleted", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		userHome := t.TempDir()
		sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
		sourceCacheDir := filepath.Join(sourceDir, "cache")
		if err := os.MkdirAll(sourceCacheDir, 0o700); err != nil {
			t.Fatal(err)
		}
		sourceMarker := filepath.Join(sourceCacheDir, AntigravityKeyringUnavailableFile)
		if err := os.WriteFile(sourceMarker, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		env := map[string]string{"HOME": userHome}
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
		destMarker := filepath.Join(AntigravityAppDataDir(home.Path), "cache", AntigravityKeyringUnavailableFile)
		got, err := os.ReadFile(destMarker)
		if err != nil || len(got) != 0 {
			t.Fatalf("propagated marker = %q err=%v, want 0-byte empty marker", got, err)
		}
		if retires != 1 {
			t.Fatalf("initial marker retires = %d, want 1", retires)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}

		// Repeated prepare with non-empty source marker keeps 0-byte destination without retiring.
		retires = 0
		home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
		if err != nil {
			t.Fatal(err)
		}
		if retires != 0 {
			t.Fatalf("steady marker retires = %d, want 0", retires)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}

		// Deleting source marker retires resident once and removes destination marker.
		if err := os.Remove(sourceMarker); err != nil {
			t.Fatal(err)
		}
		retires = 0
		home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, retire)
		if err != nil {
			t.Fatal(err)
		}
		if retires != 1 {
			t.Fatalf("marker removal retires = %d, want 1", retires)
		}
		if _, err := os.Lstat(destMarker); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("removed keyring marker survived in runtime home: err=%v", err)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("retire_failure_prevents_creating_cache_or_marker", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		userHome := t.TempDir()
		profileDir := filepath.Join(t.TempDir(), "agy-isolated")
		if err := os.MkdirAll(profileDir, 0o700); err != nil {
			t.Fatal(err)
		}
		env := map[string]string{"HOME": userHome, "ANTIGRAVITY_HOME": profileDir}
		identity := antigravityTestIdentity()
		retireErr := errors.New("resident busy")
		_, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, func(string) error {
			return retireErr
		})
		if !errors.Is(err, retireErr) {
			t.Fatalf("err = %v, want %v", err, retireErr)
		}
		homePath, err := RuntimeHomePath(root, identity)
		if err != nil {
			t.Fatal(err)
		}
		if _, statErr := os.Lstat(filepath.Join(AntigravityAppDataDir(homePath), "cache")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("cache directory was created despite retire failure: err=%v", statErr)
		}
	})
}

func TestParseAntigravityPublicIdentityReadsIDTokenEmail(t *testing.T) {
	t.Parallel()
	v1 := []byte(`{"access_token":"tok-1","refresh_token":"ref-1","id_token_email":"alice@example.com","expiry":"2026-12-09T11:00:00Z"}`)
	v2 := []byte(`{"access_token":"tok-2","refresh_token":"ref-1","id_token_email":"alice@example.com","expiry":"2026-12-09T12:00:00Z"}`)
	other := []byte(`{"access_token":"tok-3","refresh_token":"ref-2","id_token_email":"bob@example.com","expiry":"2026-12-09T12:00:00Z"}`)

	s1, ok := ParseAntigravityPublicIdentity(v1)
	if !ok {
		t.Fatal("ParseAntigravityPublicIdentity(v1) returned false")
	}
	if s1.Email != "alice@example.com" {
		t.Fatalf("Email = %q, want alice@example.com", s1.Email)
	}
	s2, ok := ParseAntigravityPublicIdentity(v2)
	if !ok {
		t.Fatal("ParseAntigravityPublicIdentity(v2) returned false")
	}
	if s2.AccountKeyHash != s1.AccountKeyHash {
		t.Fatalf("AccountKeyHash changed across access_token/expiry refresh: %q vs %q", s1.AccountKeyHash, s2.AccountKeyHash)
	}
	sOther, ok := ParseAntigravityPublicIdentity(other)
	if !ok {
		t.Fatal("ParseAntigravityPublicIdentity(other) returned false")
	}
	if sOther.AccountKeyHash == s1.AccountKeyHash {
		t.Fatal("AccountKeyHash did not change when id_token_email changed")
	}
}

func TestAntigravityAccountIdentityFingerprintIgnoresRoutineTokenRefresh(t *testing.T) {
	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}

	var probeCalls atomic.Int32
	currentStatus := AntigravityKeychainFound
	currentMeta := AntigravityKeychainMetadata{
		KeychainPath: "/Users/alice/Library/Keychains/login.keychain-db",
		Version:      "512",
		Class:        "genp",
		Service:      AntigravityKeychainService,
		Account:      AntigravityKeychainAccount,
		CreatedAt:    "20261208192500Z",
		ModifiedAt:   "20261208192500Z",
	}
	withAntigravityKeychainHooks(
		t,
		"darwin",
		func(context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
			probeCalls.Add(1)
			return currentMeta, currentStatus, nil
		},
		func() bool { return false },
	)

	tokenPath := filepath.Join(sourceDir, antigravityOAuthTokenFile)
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"tok-1","refresh_token":"ref-alice","id_token_email":"alice@example.com","expiry":"2026-12-09T11:00:00Z"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	id1 := AntigravityAccountIdentityFingerprint(env)
	rev1 := AntigravityCredentialRevision(env)
	if id1 == "" || rev1 == "" {
		t.Fatalf("expected non-empty fingerprints: id=%q rev=%q", id1, rev1)
	}

	// 1. Routine macOS Keychain mdat refresh AND file-store access_token/expiry
	// refresh for the same account must keep AntigravityAccountIdentityFingerprint
	// identical while AntigravityCredentialRevision continues tracking CAS changes.
	currentMeta.ModifiedAt = "20261209105315Z"
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"tok-2-refreshed","refresh_token":"ref-alice","id_token_email":"alice@example.com","expiry":"2026-12-09T12:00:00Z"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if idAfterRefresh := AntigravityAccountIdentityFingerprint(env); idAfterRefresh != id1 {
		t.Fatalf("AntigravityAccountIdentityFingerprint changed on routine OAuth refresh: %q -> %q", id1, idAfterRefresh)
	}
	if revAfterRefresh := AntigravityCredentialRevision(env); revAfterRefresh == rev1 {
		t.Fatal("AntigravityCredentialRevision did not track mdat/token refresh for CAS")
	}

	// 2. Real Keychain logout/relogin (cdat change) must change identity fingerprint.
	currentMeta.CreatedAt = "20261209110000Z"
	idAfterCdat := AntigravityAccountIdentityFingerprint(env)
	if idAfterCdat == id1 {
		t.Fatal("AntigravityAccountIdentityFingerprint did not change when Keychain cdat changed")
	}

	// 3. Keychain item deletion (exit 44 -> not_found) must change identity fingerprint.
	currentStatus = AntigravityKeychainNotFound
	idAfterNotFound := AntigravityAccountIdentityFingerprint(env)
	if idAfterNotFound == idAfterCdat {
		t.Fatal("AntigravityAccountIdentityFingerprint did not change on Keychain not_found")
	}

	// 4. AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 skips Keychain probing completely and
	// distinguishes accounts by file-store identity while ignoring token refreshes.
	forcedEnv := map[string]string{
		"HOME":                             userHome,
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
	}
	beforeCalls := probeCalls.Load()
	idForced1 := AntigravityAccountIdentityFingerprint(forcedEnv)
	if probeCalls.Load() != beforeCalls {
		t.Fatalf("Keychain probe invoked (%d -> %d) despite AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1", beforeCalls, probeCalls.Load())
	}
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"tok-3-refreshed","refresh_token":"ref-alice","id_token_email":"alice@example.com","expiry":"2026-12-09T13:00:00Z"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if idForced2 := AntigravityAccountIdentityFingerprint(forcedEnv); idForced2 != idForced1 {
		t.Fatalf("forced file-store identity changed on routine token refresh: %q -> %q", idForced1, idForced2)
	}
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"tok-bob","refresh_token":"ref-bob","id_token_email":"bob@example.com","expiry":"2026-12-09T13:00:00Z"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if idForcedBob := AntigravityAccountIdentityFingerprint(forcedEnv); idForcedBob == idForced1 {
		t.Fatal("forced file-store identity did not change when switching to a different account")
	}
}

func TestAntigravityAuthFingerprintStabilizesRoutineRefreshAndRecyclesOnIdentityOrLogoutChanges(t *testing.T) {
	t.Parallel()
	userHome := t.TempDir()
	env := map[string]string{
		"HOME":                             userHome,
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
	}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	tokenPath := filepath.Join(sourceDir, antigravityOAuthTokenFile)
	settingsPath := filepath.Join(sourceDir, antigravitySettingsFile)

	// Logged out (absent token file).
	fpAbsent := AntigravityAuthFingerprint(env)

	// Logged in as alice with refresh_token.
	aliceV1 := []byte(`{"access_token":"tok-1","refresh_token":"ref-alice","id_token_email":"alice@example.com","expiry":"2026-12-14T11:00:00Z"}`)
	if err := os.WriteFile(tokenPath, aliceV1, 0o600); err != nil {
		t.Fatal(err)
	}
	fpAlice1 := AntigravityAuthFingerprint(env)
	if fpAlice1 == fpAbsent {
		t.Fatal("login transition (absent -> present) did not change AntigravityAuthFingerprint")
	}

	// Routine OAuth access_token/expiry refresh for the same login keeps fingerprint identical.
	aliceV2 := []byte(`{"access_token":"tok-2-refreshed","refresh_token":"ref-alice","id_token_email":"alice@example.com","expiry":"2026-12-14T12:00:00Z"}`)
	if err := os.WriteFile(tokenPath, aliceV2, 0o600); err != nil {
		t.Fatal(err)
	}
	if fpAlice2 := AntigravityAuthFingerprint(env); fpAlice2 != fpAlice1 {
		t.Fatalf("routine OAuth token refresh changed AntigravityAuthFingerprint: %q -> %q", fpAlice1, fpAlice2)
	}

	// Re-login to the same email with a rotated refresh_token MUST change fingerprint.
	aliceRelogin := []byte(`{"access_token":"tok-3","refresh_token":"ref-alice-new","id_token_email":"alice@example.com","expiry":"2026-12-14T13:00:00Z"}`)
	if err := os.WriteFile(tokenPath, aliceRelogin, 0o600); err != nil {
		t.Fatal(err)
	}
	fpAliceRelogin := AntigravityAuthFingerprint(env)
	if fpAliceRelogin == fpAlice1 {
		t.Fatal("refresh_token rotation (re-login) did not change AntigravityAuthFingerprint")
	}

	// Account switch to bob MUST change fingerprint.
	bob := []byte(`{"access_token":"tok-bob","refresh_token":"ref-bob","id_token_email":"bob@example.com","expiry":"2026-12-14T13:00:00Z"}`)
	if err := os.WriteFile(tokenPath, bob, 0o600); err != nil {
		t.Fatal(err)
	}
	fpBob := AntigravityAuthFingerprint(env)
	if fpBob == fpAliceRelogin || fpBob == fpAlice1 {
		t.Fatal("account switch did not change AntigravityAuthFingerprint")
	}

	// Clearing token file to empty JSON (logout) MUST change fingerprint.
	if err := os.WriteFile(tokenPath, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	fpCleared := AntigravityAuthFingerprint(env)
	if fpCleared == fpBob || fpCleared == fpAbsent {
		t.Fatal("cleared JSON token did not produce distinct AntigravityAuthFingerprint")
	}

	// Deleting token file (logout) MUST return to absent fingerprint.
	if err := os.Remove(tokenPath); err != nil {
		t.Fatal(err)
	}
	if fpDeleted := AntigravityAuthFingerprint(env); fpDeleted != fpAbsent {
		t.Fatalf("deleted token fingerprint = %q, want absent %q", fpDeleted, fpAbsent)
	}

	// Access-token-only file (without refresh_token) stays fail-closed on token updates.
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"only-1","id_token_email":"alice@example.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	fpAccessOnly1 := AntigravityAuthFingerprint(env)
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"only-2","id_token_email":"alice@example.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if fpAccessOnly2 := AntigravityAuthFingerprint(env); fpAccessOnly2 == fpAccessOnly1 {
		t.Fatal("access-token-only update without refresh_token did not change AntigravityAuthFingerprint")
	}

	// Non-allowlisted settings keys do not churn fingerprint; allowlisted keys do.
	if err := os.WriteFile(settingsPath, []byte(`{"theme":"dark","unknownKey":"v1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	fpSettings1 := AntigravityAuthFingerprint(env)
	if err := os.WriteFile(settingsPath, []byte(`{"theme":"dark","unknownKey":"v2"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if fpSettingsSame := AntigravityAuthFingerprint(env); fpSettingsSame != fpSettings1 {
		t.Fatal("stripped non-allowlisted settings key unexpectedly changed AntigravityAuthFingerprint")
	}
	if err := os.WriteFile(settingsPath, []byte(`{"theme":"light","unknownKey":"v2"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if fpSettingsChanged := AntigravityAuthFingerprint(env); fpSettingsChanged == fpSettings1 {
		t.Fatal("allowlisted settings change did not change AntigravityAuthFingerprint")
	}

	// Distinct isolated ANTIGRAVITY_HOME dirs produce distinct fingerprints even when empty.
	isoA := filepath.Join(t.TempDir(), "iso-a")
	isoB := filepath.Join(t.TempDir(), "iso-b")
	if AntigravityAuthFingerprint(map[string]string{"HOME": userHome, "ANTIGRAVITY_HOME": isoA}) ==
		AntigravityAuthFingerprint(map[string]string{"HOME": userHome, "ANTIGRAVITY_HOME": isoB}) {
		t.Fatal("distinct empty ANTIGRAVITY_HOME directories produced identical AntigravityAuthFingerprint")
	}
}
