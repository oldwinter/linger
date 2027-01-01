package workspace

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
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

func TestDecodeAntigravityKeychainSecretPayload(t *testing.T) {
	legacyJSON := `{"auth_method":"consumer","token":{"access_token":"test-access-legacy","refresh_token":"test-refresh-legacy","token_type":"Bearer","expiry":"2099-01-01T00:00:00Z"}}`
	unifiedJSON := `{"auth_method":"consumer","unified":true,"id_token_email":"alice@example.com","scopes":["openid","email"],"token":{"access_token":"test-access-unified","refresh_token":"test-refresh-unified","token_type":"Bearer","expiry":"2099-01-01T00:00:00.123456Z","expires_in":3600}}`
	scopesNullJSON := `{"auth_method":"consumer","scopes":null,"token":{"access_token":"test-access-null-scopes"}}`
	accessOnlyJSON := `{"auth_method":"consumer","token":{"access_token":"test-access-only"}}`
	refreshOnlyJSON := `{"auth_method":"consumer","token":{"refresh_token":"test-refresh-only"}}`

	wrapGoKeyring := func(s string) string {
		return antigravityGoKeyringBase64Prefix + base64.StdEncoding.EncodeToString([]byte(s))
	}

	validCases := []struct {
		name        string
		raw         []byte
		wantJSON    string
		wantUnified bool
	}{
		{
			name:        "plain_legacy_json",
			raw:         []byte("  " + legacyJSON + "\n"),
			wantJSON:    legacyJSON,
			wantUnified: false,
		},
		{
			name:        "plain_unified_json",
			raw:         []byte(unifiedJSON + "\n"),
			wantJSON:    unifiedJSON,
			wantUnified: true,
		},
		{
			name:        "go_keyring_base64_legacy",
			raw:         []byte(wrapGoKeyring(legacyJSON) + "\n"),
			wantJSON:    legacyJSON,
			wantUnified: false,
		},
		{
			name:        "go_keyring_base64_unified",
			raw:         []byte(wrapGoKeyring(unifiedJSON) + "\n"),
			wantJSON:    unifiedJSON,
			wantUnified: true,
		},
		{
			name:        "hex_encoded_plain_legacy_json",
			raw:         []byte(hex.EncodeToString([]byte(legacyJSON+"\n")) + "\n"),
			wantJSON:    legacyJSON,
			wantUnified: false,
		},
		{
			name:        "hex_encoded_go_keyring_base64_legacy",
			raw:         []byte(hex.EncodeToString([]byte(wrapGoKeyring(legacyJSON))) + "\n"),
			wantJSON:    legacyJSON,
			wantUnified: false,
		},
		{
			name:        "hex_encoded_go_keyring_base64_unified",
			raw:         []byte(hex.EncodeToString([]byte(wrapGoKeyring(unifiedJSON))) + "\n"),
			wantJSON:    unifiedJSON,
			wantUnified: true,
		},
		{
			name:        "scopes_null",
			raw:         []byte(scopesNullJSON),
			wantJSON:    scopesNullJSON,
			wantUnified: false,
		},
		{
			name:        "access_token_only",
			raw:         []byte(accessOnlyJSON),
			wantJSON:    accessOnlyJSON,
			wantUnified: false,
		},
		{
			name:        "refresh_token_only",
			raw:         []byte(refreshOnlyJSON),
			wantJSON:    refreshOnlyJSON,
			wantUnified: false,
		},
	}

	for _, tc := range validCases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := decodeAntigravityKeychainSecretPayload(tc.raw)
			if err != nil {
				t.Fatalf("decodeAntigravityKeychainSecretPayload(%s): %v", tc.name, err)
			}
			if got.Unified != tc.wantUnified {
				t.Fatalf("Unified = %v, want %v", got.Unified, tc.wantUnified)
			}
			if string(got.RawJSON) != tc.wantJSON {
				t.Fatalf("RawJSON = %q, want %q", string(got.RawJSON), tc.wantJSON)
			}
		})
	}

	// Build a non-canonical Base64 encoding of a valid JSON payload whose
	// length mod 3 == 1 (two '=' padding chars) by setting a non-zero unused
	// pad bit in the character immediately preceding "==".
	paddedValidJSON := `{"auth_method":"consumer","token":{"access_token":"test-pad-check"}}`
	for len(paddedValidJSON)%3 != 1 {
		paddedValidJSON += " "
	}
	canonB64 := base64.StdEncoding.EncodeToString([]byte(paddedValidJSON))
	if !strings.HasSuffix(canonB64, "==") {
		t.Fatalf("expected == padding on %q", canonB64)
	}
	nonCanonBytes := []byte(canonB64)
	// Flip lowest bit (unused pad bit) of the character before "==".
	alphabet := "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	idx := strings.IndexByte(alphabet, nonCanonBytes[len(nonCanonBytes)-3])
	nonCanonBytes[len(nonCanonBytes)-3] = alphabet[idx^1]
	nonCanonB64 := string(nonCanonBytes)
	unpaddedB64 := strings.TrimRight(canonB64, "=")

	const leakMarker = "test-secret-must-never-leak-in-error"
	invalidCases := []struct {
		name string
		raw  []byte
	}{
		{name: "empty", raw: nil},
		{name: "whitespace_only", raw: []byte("   \n\t  ")},
		{name: "hex_non_json", raw: []byte("deadbeef")},
		{name: "invalid_base64_prefix_only", raw: []byte(antigravityGoKeyringBase64Prefix)},
		{name: "invalid_base64_chars", raw: []byte(antigravityGoKeyringBase64Prefix + "!!!not-base64!!!" + leakMarker)},
		{name: "non_canonical_base64_pad_bits", raw: []byte(antigravityGoKeyringBase64Prefix + nonCanonB64)},
		{name: "non_canonical_base64_missing_padding", raw: []byte(antigravityGoKeyringBase64Prefix + unpaddedB64)},
		{name: "non_canonical_base64_embedded_newline", raw: []byte(antigravityGoKeyringBase64Prefix + canonB64[:8] + "\n" + canonB64[8:])},
		{name: "non_object_json_array", raw: []byte(`["` + leakMarker + `"]`)},
		{name: "truncated_json", raw: []byte(`{"auth_method":"consumer","token":{"access_token":"` + leakMarker)},
		{name: "trailing_json_garbage", raw: []byte(`{"auth_method":"consumer","token":{"access_token":"` + leakMarker + `"}} {"extra":1}`)},
		{name: "duplicate_json_key", raw: []byte(`{"auth_method":"consumer","unified":"yes","unified":true,"token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "missing_auth_method", raw: []byte(`{"token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "empty_auth_method", raw: []byte(`{"auth_method":"   ","token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "non_string_auth_method", raw: []byte(`{"auth_method":123,"token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "missing_token_object", raw: []byte(`{"auth_method":"consumer","access_token":"` + leakMarker + `"}`)},
		{name: "null_token_object", raw: []byte(`{"auth_method":"consumer","token":null}`)},
		{name: "empty_token_fields", raw: []byte(`{"auth_method":"consumer","token":{"access_token":" ","refresh_token":""}}`)},
		{name: "mistyped_unified_string", raw: []byte(`{"auth_method":"consumer","unified":"yes","token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "mistyped_unified_number", raw: []byte(`{"auth_method":"consumer","unified":1,"token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "mistyped_unified_null", raw: []byte(`{"auth_method":"consumer","unified":null,"token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "mistyped_root_id_token_email", raw: []byte(`{"auth_method":"consumer","id_token_email":123,"token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "mistyped_root_expiry_number", raw: []byte(`{"auth_method":"consumer","expiry":456,"token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "mistyped_root_expiry_invalid_rfc3339", raw: []byte(`{"auth_method":"consumer","expiry":"not-a-timestamp","token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "mistyped_root_token_type_bool", raw: []byte(`{"auth_method":"consumer","token_type":true,"token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "mistyped_root_expires_in_string", raw: []byte(`{"auth_method":"consumer","expires_in":"3600","token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "mistyped_root_scopes_non_array", raw: []byte(`{"auth_method":"consumer","scopes":"openid","token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "mistyped_root_scopes_non_string_element", raw: []byte(`{"auth_method":"consumer","scopes":["openid",123],"token":{"access_token":"` + leakMarker + `"}}`)},
		{name: "mistyped_token_refresh_number", raw: []byte(`{"auth_method":"consumer","token":{"access_token":"` + leakMarker + `","refresh_token":123}}`)},
		{name: "mistyped_token_access_bool", raw: []byte(`{"auth_method":"consumer","token":{"access_token":false,"refresh_token":"test-ref-` + leakMarker + `"}}`)},
		{name: "mistyped_token_type_bool", raw: []byte(`{"auth_method":"consumer","token":{"access_token":"` + leakMarker + `","token_type":true}}`)},
		{name: "mistyped_token_expiry_number", raw: []byte(`{"auth_method":"consumer","token":{"access_token":"` + leakMarker + `","expiry":456}}`)},
		{name: "mistyped_token_expiry_invalid_rfc3339", raw: []byte(`{"auth_method":"consumer","token":{"access_token":"` + leakMarker + `","expiry":"tomorrow"}}`)},
		{name: "mistyped_token_id_token_email_number", raw: []byte(`{"auth_method":"consumer","token":{"access_token":"` + leakMarker + `","id_token_email":123}}`)},
		{name: "mistyped_token_expires_in_null", raw: []byte(`{"auth_method":"consumer","token":{"access_token":"` + leakMarker + `","expires_in":null}}`)},
		{name: "oversized_payload", raw: make([]byte, antigravitySeedFileLimit+1)},
	}

	for _, tc := range invalidCases {
		t.Run("invalid_"+tc.name, func(t *testing.T) {
			if _, err := decodeAntigravityKeychainSecretPayload(tc.raw); err == nil {
				t.Fatalf("expected invalid payload %s to fail closed", tc.name)
			} else {
				if !errors.Is(err, ErrAntigravityKeychainSecretMalformed) || !errors.Is(err, ErrAntigravityKeychainSecretUnavailable) {
					t.Fatalf("err = %v, want ErrAntigravityKeychainSecretMalformed / Unavailable", err)
				}
				if strings.Contains(err.Error(), leakMarker) {
					t.Fatalf("error leaked secret payload: %v", err)
				}
			}
		})
	}
}

func TestAntigravityRuntimeHomeKeychainProjectionLifecycle(t *testing.T) {
	withAntigravityKeychainHooks(t, "darwin", nil, func() bool { return false })

	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	staleHostToken := `{"auth_method":"consumer","token":{"access_token":"test-access-stale-host","refresh_token":"test-refresh-stale-host"}}`
	for _, name := range antigravityOAuthFiles {
		if err := os.WriteFile(filepath.Join(sourceDir, name), []byte(staleHostToken), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	accountALegacy := `{"auth_method":"consumer","token":{"access_token":"test-access-a-v1","refresh_token":"test-refresh-a","email":"alice@example.com"}}`
	accountARefreshed := `{"auth_method":"consumer","token":{"access_token":"test-access-a-v2","refresh_token":"test-refresh-a","email":"alice@example.com"}}`
	accountBUnified := `{"auth_method":"consumer","unified":true,"token":{"access_token":"test-access-b","refresh_token":"test-refresh-b","email":"bob@example.com"}}`
	accountCLegacy := `{"auth_method":"consumer","token":{"access_token":"test-access-c","refresh_token":"test-refresh-c","email":"carol@example.com"}}`

	wrapGoKeyring := func(s string) []byte {
		return []byte(antigravityGoKeyringBase64Prefix + base64.StdEncoding.EncodeToString([]byte(s)) + "\n")
	}

	var currentSecret []byte
	var currentErr error
	restoreSecret := SetAntigravityKeychainLaunchSecretReaderForTest(func(context.Context) ([]byte, error) {
		if currentErr != nil {
			return nil, currentErr
		}
		return currentSecret, nil
	})
	t.Cleanup(restoreSecret)

	env := map[string]string{"HOME": userHome}
	identity := antigravityTestIdentity()

	retires := 0
	retire := func(string) error {
		retires++
		return nil
	}

	// Seed initial file-mode home first to verify stale file-mode tokens can never survive Keychain mode.
	fileHome, err := PrepareAntigravityRuntimeHome(t.Context(), root, env, identity, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := fileHome.Close(); err != nil {
		t.Fatal(err)
	}

	// 1. Legacy Keychain token replaces stale file-mode tokens, cleans unified siblings, and retires resident once.
	currentSecret = wrapGoKeyring(accountALegacy)
	retires = 0
	home, err := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, retire, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("legacy Keychain prepare: %v", err)
	}
	destAppData := AntigravityAppDataDir(home.Path)
	if retires != 1 {
		t.Fatalf("file->keychain retires = %d, want 1", retires)
	}
	if !AntigravityRuntimeHomeKeychainProjected(home.Path) {
		t.Fatal("expected AntigravityRuntimeHomeKeychainProjected=true")
	}
	gotLegacy, err := os.ReadFile(filepath.Join(destAppData, antigravityOAuthTokenFile))
	if err != nil || string(gotLegacy) != accountALegacy {
		t.Fatalf("projected legacy token = %q err=%v", string(gotLegacy), err)
	}
	if info, statErr := os.Lstat(filepath.Join(destAppData, antigravityOAuthTokenFile)); statErr != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("projected token mode = %v err=%v, want 0600", info, statErr)
	}
	for _, sibling := range []string{antigravityUnifiedOAuthTokenFile, antigravityUnifiedOAuthSessionFile} {
		if _, statErr := os.Lstat(filepath.Join(destAppData, sibling)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("stale sibling %s survived legacy Keychain projection: err=%v", sibling, statErr)
		}
	}
	markerBytes, err := os.ReadFile(filepath.Join(destAppData, antigravityAuthSourceFile))
	if err != nil || !strings.HasPrefix(string(markerBytes), AntigravityKeychainProjectedDigestPrefix) {
		t.Fatalf("marker = %q err=%v, want prefix %q", string(markerBytes), err, AntigravityKeychainProjectedDigestPrefix)
	}

	// Simulate in-home access_token refresh by agy + Keychain access_token refresh for same account/refresh_token.
	if err := os.WriteFile(filepath.Join(destAppData, antigravityOAuthTokenFile), []byte(accountARefreshed), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 2. Steady-state repeat launch keeps in-home refreshed token without retiring parked resident,
	// and re-enforces 0600 permissions if the file mode drifted (P3-2).
	if runtime.GOOS != "windows" {
		if err := os.Chmod(filepath.Join(destAppData, antigravityOAuthTokenFile), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	currentSecret = wrapGoKeyring(accountARefreshed)
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, retire, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("steady Keychain prepare: %v", err)
	}
	if retires != 0 {
		t.Fatalf("steady same-account Keychain retires = %d, want 0", retires)
	}
	if got, readErr := os.ReadFile(filepath.Join(destAppData, antigravityOAuthTokenFile)); readErr != nil || string(got) != accountARefreshed {
		t.Fatalf("in-home refreshed token = %q err=%v", string(got), readErr)
	}
	if runtime.GOOS != "windows" {
		if info, statErr := os.Lstat(filepath.Join(destAppData, antigravityOAuthTokenFile)); statErr != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("steady reuse failed to tighten drifted mode back to 0600: info=%v err=%v", info, statErr)
		}
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 2b. P3-2: UseHostKeychain=true must ignore IndependentWrapper+ConfirmedIndependent and still project Keychain account.
	currentSecret = wrapGoKeyring(accountBUnified)
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, retire, AntigravityRuntimeHomeOptions{
		UseHostKeychain:      true,
		IndependentWrapper:   true,
		ConfirmedIndependent: &AntigravityFileLogin{AccountKeyHash: "stale-wrapper-hash", Independent: true},
		ConfirmedEmail:       "alice@example.com",
	})
	if err != nil {
		t.Fatalf("UseHostKeychain with IndependentWrapper guard: %v", err)
	}
	if got, readErr := os.ReadFile(filepath.Join(destAppData, antigravityUnifiedOAuthTokenFile)); readErr != nil || string(got) != accountBUnified {
		t.Fatalf("UseHostKeychain retained wrapper login instead of projecting Keychain: %q err=%v", string(got), readErr)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Restore legacy A before testing legacy -> unified hex switch below.
	currentSecret = wrapGoKeyring(accountALegacy)
	home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("restore legacy A: %v", err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 3. Account switch to hex-encoded go-keyring-base64 unified JSON retires resident, cleans legacy file, writes unified + session marker "1".
	currentSecret = []byte(hex.EncodeToString(wrapGoKeyring(accountBUnified)))
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, retire, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("unified Keychain switch: %v", err)
	}
	if retires != 1 {
		t.Fatalf("account switch retires = %d, want 1", retires)
	}
	if _, statErr := os.Lstat(filepath.Join(destAppData, antigravityOAuthTokenFile)); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("old legacy token survived unified switch: err=%v", statErr)
	}
	if got, readErr := os.ReadFile(filepath.Join(destAppData, antigravityUnifiedOAuthTokenFile)); readErr != nil || string(got) != accountBUnified {
		t.Fatalf("unified token = %q err=%v", string(got), readErr)
	}
	if got, readErr := os.ReadFile(filepath.Join(destAppData, antigravityUnifiedOAuthSessionFile)); readErr != nil || string(got) != "1" {
		t.Fatalf("unified session marker = %q err=%v, want \"1\"", string(got), readErr)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 4. Logout (exit 44 -> ErrAntigravityKeychainItemNotFound) retires resident and deletes ALL 3 OAuth files without host fallback.
	currentSecret = nil
	currentErr = ErrAntigravityKeychainItemNotFound
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, retire, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("Keychain logout prepare: %v", err)
	}
	if retires != 1 {
		t.Fatalf("Keychain logout retires = %d, want 1", retires)
	}
	for _, name := range antigravityOAuthFiles {
		if _, statErr := os.Lstat(filepath.Join(destAppData, name)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("logout left stale %s in isolated home: err=%v", name, statErr)
		}
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 5. Re-project account C, then simulate non-44 error and malformed payload: BOTH must fail closed, wipe stale files, and never leak secrets.
	for _, tc := range []struct {
		name      string
		secret    []byte
		secretErr error
		wantErr   error
	}{
		{
			name:      "non_44_locked_error",
			secretErr: errors.New("raw stderr with test-must-never-leak-locked"),
			wantErr:   ErrAntigravityKeychainSecretUnavailable,
		},
		{
			name:    "malformed_payload",
			secret:  []byte(`{"bad":"test-must-never-leak-malformed"}`),
			wantErr: ErrAntigravityKeychainSecretMalformed,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			currentErr = nil
			currentSecret = wrapGoKeyring(accountCLegacy)
			seeded, seedErr := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
			if seedErr != nil {
				t.Fatalf("seed account C: %v", seedErr)
			}
			if err := seeded.Close(); err != nil {
				t.Fatal(err)
			}

			currentSecret = tc.secret
			currentErr = tc.secretErr
			retires = 0
			_, failErr := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, retire, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
			if !errors.Is(failErr, tc.wantErr) {
				t.Fatalf("err = %v, want %v", failErr, tc.wantErr)
			}
			if strings.Contains(failErr.Error(), "must-never-leak") {
				t.Fatalf("error leaked secret: %v", failErr)
			}
			if retires != 1 {
				t.Fatalf("fail-closed wipe retires = %d, want 1", retires)
			}
			for _, name := range antigravityOAuthFiles {
				if _, statErr := os.Lstat(filepath.Join(destAppData, name)); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("fail-closed left stale %s in isolated home: err=%v", name, statErr)
				}
			}
		})
	}

	// 6. Symlink guard: replacing a symlinked target in RuntimeHome replaces only the link itself without touching outside target.
	if runtime.GOOS != "windows" {
		outside := filepath.Join(t.TempDir(), "outside-target")
		if err := os.WriteFile(outside, []byte("untouched"), 0o600); err != nil {
			t.Fatal(err)
		}
		targetLink := filepath.Join(destAppData, antigravityOAuthTokenFile)
		if err := os.Symlink(outside, targetLink); err != nil {
			t.Fatal(err)
		}
		currentErr = nil
		currentSecret = wrapGoKeyring(accountCLegacy)
		home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
		if err != nil {
			t.Fatalf("symlink replace prepare: %v", err)
		}
		if err := home.Close(); err != nil {
			t.Fatal(err)
		}
		if info, lstatErr := os.Lstat(targetLink); lstatErr != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
			t.Fatalf("projected file after symlink replace: info=%v err=%v", info, lstatErr)
		}
		if gotOutside, readErr := os.ReadFile(outside); readErr != nil || string(gotOutside) != "untouched" {
			t.Fatalf("outside symlink target was modified: %q err=%v", string(gotOutside), readErr)
		}
	}

	// Verify host stale files were never modified.
	for _, name := range antigravityOAuthFiles {
		if got, readErr := os.ReadFile(filepath.Join(sourceDir, name)); readErr != nil || string(got) != staleHostToken {
			t.Fatalf("host file %s was altered: %q err=%v", name, string(got), readErr)
		}
	}
}

func TestAntigravityFingerprintsNeverReadHostOAuthFileInKeychainMode(t *testing.T) {
	status := AntigravityKeychainFound
	meta := AntigravityKeychainMetadata{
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
			return meta, status, nil
		},
		func() bool { return false },
	)

	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	tokenPath := filepath.Join(sourceDir, antigravityOAuthTokenFile)

	authAbsent, acctAbsent := AntigravitySessionFingerprintsForMode(env, true)
	if authAbsent == "" || acctAbsent == "" {
		t.Fatalf("expected non-empty fingerprints: auth=%q acct=%q", authAbsent, acctAbsent)
	}

	// Present host OAuth token file with poisoned/changing contents must NOT affect Keychain-mode fingerprints.
	for _, body := range []string{
		`{"access_token":"test-access-host-a","refresh_token":"test-refresh-host-a","id_token_email":"host-a@example.com"}`,
		`{"access_token":"test-access-host-b","refresh_token":"test-refresh-host-b","id_token_email":"host-b@example.com"}`,
	} {
		if err := os.WriteFile(tokenPath, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		authGot, acctGot := AntigravitySessionFingerprintsForMode(env, true)
		if authGot != authAbsent || acctGot != acctAbsent {
			t.Fatalf("Keychain-mode fingerprints depended on host OAuth file: got (%q,%q), want (%q,%q)", authGot, acctGot, authAbsent, acctAbsent)
		}
		if gotAuth := AntigravityAuthFingerprintForMode(env, true); gotAuth != authAbsent {
			t.Fatalf("AntigravityAuthFingerprintForMode(true) = %q, want %q", gotAuth, authAbsent)
		}
		if wrapperAuth := AntigravityAuthFingerprintForMode(env, false); wrapperAuth == authAbsent {
			t.Fatal("custom file-wrapper mode failed to track host OAuth file")
		}
	}

	// Even a non-regular directory or dangling symlink at antigravity-oauth-token (which would cause readAntigravityOAuthTokenSeed to error) must NOT affect Keychain-mode fingerprints.
	if err := os.Remove(tokenPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(tokenPath, 0o700); err != nil {
		t.Fatal(err)
	}
	authDir, acctDir := AntigravitySessionFingerprintsForMode(env, true)
	if authDir != authAbsent || acctDir != acctAbsent {
		t.Fatalf("Keychain-mode fingerprints read directory at host OAuth path: got (%q,%q), want (%q,%q)", authDir, acctDir, authAbsent, acctAbsent)
	}
	if err := os.Remove(tokenPath); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.WriteFile(tokenPath, []byte("unreadable-sentinel"), 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(tokenPath, 0o600) })
		authChmod, acctChmod := AntigravitySessionFingerprintsForMode(env, true)
		if authChmod != authAbsent || acctChmod != acctAbsent {
			t.Fatalf("Keychain-mode fingerprints read chmod 0000 host OAuth file: got (%q,%q), want (%q,%q)", authChmod, acctChmod, authAbsent, acctAbsent)
		}
		if err := os.Chmod(tokenPath, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Exit 44 (AntigravityKeychainNotFound) MUST fall back to file mode and track the host OAuth file.
	status = AntigravityKeychainNotFound
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"test-access-fb-a","refresh_token":"test-refresh-fb-a","id_token_email":"fb-a@example.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	authFB1, acctFB1 := AntigravitySessionFingerprintsForMode(env, true)
	if err := os.WriteFile(tokenPath, []byte(`{"access_token":"test-access-fb-b","refresh_token":"test-refresh-fb-b","id_token_email":"fb-b@example.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	authFB2, acctFB2 := AntigravitySessionFingerprintsForMode(env, true)
	if authFB2 == authFB1 || acctFB2 == acctFB1 {
		t.Fatal("exit 44 fallback failed to track host OAuth file changes")
	}
}

func TestAntigravityKeychainProjectionPurgeFailureFailsClosed(t *testing.T) {
	withAntigravityKeychainHooks(t, "darwin", nil, func() bool { return false })

	const validUnified = `{"auth_method":"consumer","unified":true,"token":{"access_token":"test-access-unified","refresh_token":"test-refresh-unified"}}`
	const leakPathMarker = "purge-secret-path-marker"

	var currentSecret []byte
	var currentErr error
	restore := SetAntigravityKeychainLaunchSecretReaderForTest(func(context.Context) ([]byte, error) {
		if currentErr != nil {
			return nil, currentErr
		}
		return currentSecret, nil
	})
	t.Cleanup(restore)

	cases := []struct {
		name      string
		secret    []byte
		secretErr error
		wantExtra error
	}{
		{
			name:      "logout_exit_44",
			secretErr: ErrAntigravityKeychainItemNotFound,
		},
		{
			name:      "non_44_error",
			secretErr: errors.New("raw error test-purge-leak"),
			wantExtra: ErrAntigravityKeychainSecretUnavailable,
		},
		{
			name:      "malformed_payload",
			secret:    []byte(`{"bad":"test-purge-leak"}`),
			wantExtra: ErrAntigravityKeychainSecretMalformed,
		},
		{
			name:   "rotation_legacy_to_unified",
			secret: []byte(validUnified),
		},
	}

	for _, tc := range cases {
		t.Run("runtime_home_"+tc.name, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), leakPathMarker)
			env := map[string]string{"HOME": t.TempDir()}
			id := antigravityTestIdentity()
			homePath, err := RuntimeHomePath(root, id)
			if err != nil {
				t.Fatal(err)
			}
			appData := AntigravityAppDataDir(homePath)
			// Place a non-empty directory at antigravity-oauth-token so os.Root.Remove fails with ENOTEMPTY.
			blockerDir := filepath.Join(appData, antigravityOAuthTokenFile)
			if err := os.MkdirAll(blockerDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(blockerDir, "sticky"), []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
			// Also place a stale sibling unified file to verify best-effort wipe still removes remaining files on purge.
			staleSibling := filepath.Join(appData, antigravityUnifiedOAuthTokenFile)
			if err := os.WriteFile(staleSibling, []byte("stale-sibling"), 0o600); err != nil {
				t.Fatal(err)
			}

			currentSecret = tc.secret
			currentErr = tc.secretErr
			_, gotErr := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, id, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
			if !errors.Is(gotErr, ErrAntigravityKeychainPurgeFailed) {
				t.Fatalf("PrepareAntigravityRuntimeHomeWithOptions(%s) err = %v, want ErrAntigravityKeychainPurgeFailed", tc.name, gotErr)
			}
			if tc.wantExtra != nil && !errors.Is(gotErr, tc.wantExtra) {
				t.Fatalf("PrepareAntigravityRuntimeHomeWithOptions(%s) err = %v, want %v", tc.name, gotErr, tc.wantExtra)
			}
			if strings.Contains(gotErr.Error(), leakPathMarker) || strings.Contains(gotErr.Error(), "purge-leak") {
				t.Fatalf("purge error leaked path or secret: %v", gotErr)
			}
			if tc.name != "rotation_legacy_to_unified" {
				if _, statErr := os.Lstat(staleSibling); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("best-effort purge failed to remove sibling %s: err=%v", staleSibling, statErr)
				}
			}
		})

		t.Run("direct_app_data_"+tc.name, func(t *testing.T) {
			appData := filepath.Join(t.TempDir(), leakPathMarker)
			blockerDir := filepath.Join(appData, antigravityOAuthTokenFile)
			if err := os.MkdirAll(blockerDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(blockerDir, "sticky"), []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}

			currentSecret = tc.secret
			currentErr = tc.secretErr
			_, gotErr := ProjectAntigravityKeychainTokenIntoAppDataDir(t.Context(), appData, map[string]string{"HOME": t.TempDir()})
			if !errors.Is(gotErr, ErrAntigravityKeychainPurgeFailed) {
				t.Fatalf("ProjectAntigravityKeychainTokenIntoAppDataDir(%s) err = %v, want ErrAntigravityKeychainPurgeFailed", tc.name, gotErr)
			}
			if tc.wantExtra != nil && !errors.Is(gotErr, tc.wantExtra) {
				t.Fatalf("ProjectAntigravityKeychainTokenIntoAppDataDir(%s) err = %v, want %v", tc.name, gotErr, tc.wantExtra)
			}
			if strings.Contains(gotErr.Error(), leakPathMarker) || strings.Contains(gotErr.Error(), "purge-leak") {
				t.Fatalf("direct purge error leaked path or secret: %v", gotErr)
			}
		})
	}

	// Read-only parent directory after EnsureDir also fails closed on purge (non-root Unix).
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		t.Run("readonly_parent_dir_logout_exit_44", func(t *testing.T) {
			root := filepath.Join(t.TempDir(), leakPathMarker)
			id := antigravityTestIdentity()
			homePath, err := RuntimeHomePath(root, id)
			if err != nil {
				t.Fatal(err)
			}
			appData := AntigravityAppDataDir(homePath)
			if err := os.MkdirAll(appData, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(appData, antigravityOAuthTokenFile), []byte("stale"), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(appData, 0o700) })

			restoreRO := SetAntigravityKeychainLaunchSecretReaderForTest(func(context.Context) ([]byte, error) {
				if err := os.Chmod(appData, 0o500); err != nil {
					return nil, err
				}
				return nil, ErrAntigravityKeychainItemNotFound
			})
			t.Cleanup(restoreRO)

			_, gotErr := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, map[string]string{"HOME": t.TempDir()}, id, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
			if !errors.Is(gotErr, ErrAntigravityKeychainPurgeFailed) {
				t.Fatalf("read-only parent purge err = %v, want ErrAntigravityKeychainPurgeFailed", gotErr)
			}
			if strings.Contains(gotErr.Error(), leakPathMarker) {
				t.Fatalf("read-only parent purge error leaked path: %v", gotErr)
			}
		})
	}
}

func withAntigravityKeychainMetaAccountProbeForTest(
	t *testing.T,
	fn func(context.Context, string) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error),
) {
	t.Helper()
	withAntigravityKeychainHooks(t, "darwin", nil, func() bool { return false })
	antigravityKeychainHooksMu.Lock()
	origMetaAccount := antigravityKeychainMetaAccountFn
	origMeta := antigravityKeychainMetaFn
	origMetaHooked := antigravityKeychainMetaHooked
	antigravityKeychainMetaAccountFn = fn
	antigravityKeychainMetaFn = probeAntigravityKeychainMetadataPlatform
	antigravityKeychainMetaHooked = true
	antigravityKeychainHooksMu.Unlock()
	t.Cleanup(func() {
		antigravityKeychainHooksMu.Lock()
		antigravityKeychainMetaAccountFn = origMetaAccount
		antigravityKeychainMetaFn = origMeta
		antigravityKeychainMetaHooked = origMetaHooked
		antigravityKeychainHooksMu.Unlock()
	})
}

func withAntigravityKeychainLaunchSecretAccountReaderForTest(
	t *testing.T,
	fn func(context.Context, string) ([]byte, error),
) {
	t.Helper()
	withAntigravityKeychainHooks(t, "darwin", nil, func() bool { return false })
	antigravityKeychainHooksMu.Lock()
	origAccountFn := antigravityKeychainLaunchSecretAccountFn
	origLaunchFn := antigravityKeychainLaunchSecretFn
	origHooked := antigravityKeychainLaunchSecretHooked
	antigravityKeychainLaunchSecretAccountFn = fn
	antigravityKeychainLaunchSecretFn = readAntigravityKeychainSecretForLaunchPlatform
	antigravityKeychainLaunchSecretHooked = true
	antigravityKeychainHooksMu.Unlock()
	t.Cleanup(func() {
		antigravityKeychainHooksMu.Lock()
		antigravityKeychainLaunchSecretAccountFn = origAccountFn
		antigravityKeychainLaunchSecretFn = origLaunchFn
		antigravityKeychainLaunchSecretHooked = origHooked
		antigravityKeychainHooksMu.Unlock()
	})
}

func TestAntigravityKeychainAccountPriorityAndArgBuilders(t *testing.T) {
	t.Parallel()
	wantAccounts := []string{"antigravity-unified", "antigravity"}
	if !slices.Equal(antigravityKeychainAccounts[:], wantAccounts) {
		t.Fatalf("antigravityKeychainAccounts = %v, want %v", antigravityKeychainAccounts, wantAccounts)
	}
	for _, account := range wantAccounts {
		metaArgs := antigravityKeychainMetadataArgsForAccount(account)
		wantMeta := []string{"find-generic-password", "-s", AntigravityKeychainService, "-a", account}
		if !slices.Equal(metaArgs, wantMeta) {
			t.Fatalf("metadata args(%q) = %v, want %v", account, metaArgs, wantMeta)
		}
		for _, forbidden := range []string{"-w", "-g"} {
			if slices.Contains(metaArgs, forbidden) {
				t.Fatalf("zero-prompt metadata args(%q) must never contain %q: %v", account, forbidden, metaArgs)
			}
		}
		secretArgs := antigravityKeychainLaunchSecretArgsForAccount(account)
		wantSecret := []string{"find-generic-password", "-s", AntigravityKeychainService, "-a", account, "-w"}
		if !slices.Equal(secretArgs, wantSecret) {
			t.Fatalf("launch secret args(%q) = %v, want %v", account, secretArgs, wantSecret)
		}
	}
}

func TestAntigravityKeychainUnifiedPriorityAndFallbackMetadata(t *testing.T) {
	type accountMetaResult struct {
		meta   AntigravityKeychainMetadata
		status AntigravityKeychainProbeStatus
		err    error
	}

	var (
		mu      sync.Mutex
		entries = make(map[string]accountMetaResult)
		queried []string
	)
	resetQueried := func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := slices.Clone(queried)
		queried = nil
		return out
	}
	setEntry := func(account string, res accountMetaResult) {
		mu.Lock()
		entries[account] = res
		mu.Unlock()
	}

	withAntigravityKeychainMetaAccountProbeForTest(t, func(_ context.Context, account string) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
		mu.Lock()
		queried = append(queried, account)
		res, ok := entries[account]
		mu.Unlock()
		if !ok {
			return AntigravityKeychainMetadata{}, AntigravityKeychainNotFound, nil
		}
		return res.meta, res.status, res.err
	})

	userHome := t.TempDir()
	env := map[string]string{"HOME": userHome}
	sourceDir := AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}

	legacyMeta := AntigravityKeychainMetadata{
		KeychainPath: "/Users/alice/Library/Keychains/login.keychain-db",
		Version:      "512",
		Class:        "genp",
		Service:      AntigravityKeychainService,
		Account:      AntigravityKeychainAccount,
		CreatedAt:    "20261215174214Z",
		ModifiedAt:   "20261215174214Z",
	}
	unifiedMeta := AntigravityKeychainMetadata{
		KeychainPath: "/Users/alice/Library/Keychains/login.keychain-db",
		Version:      "512",
		Class:        "genp",
		Service:      AntigravityKeychainService,
		Account:      AntigravityUnifiedKeychainAccount,
		CreatedAt:    "20261228164607Z",
		ModifiedAt:   "20261231064323Z",
	}

	// 1. Only legacy `antigravity` exists: checks unified first (44), then falls back to legacy.
	setEntry(AntigravityUnifiedKeychainAccount, accountMetaResult{status: AntigravityKeychainNotFound})
	setEntry(AntigravityKeychainAccount, accountMetaResult{meta: legacyMeta, status: AntigravityKeychainFound})
	mode, revLegacyOnly, present := AntigravityCredentialProbe(env)
	if mode != AntigravityStorageKeychain || !present || revLegacyOnly == "" {
		t.Fatalf("legacy-only probe = (%s, %q, %v), want (keychain, non-empty, true)", mode, revLegacyOnly, present)
	}
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount, AntigravityKeychainAccount}) {
		t.Fatalf("legacy-only probe order = %v, want [antigravity-unified antigravity]", calls)
	}
	authLegacyOnly, acctLegacyOnly := AntigravitySessionFingerprintsForMode(env, true)
	resetQueried()

	// 2. Adding `antigravity-unified` alongside stale `antigravity` (even with identical
	// timestamps) MUST prefer `antigravity-unified`, skip querying legacy, and strictly
	// change both credential revision and stable account/auth fingerprints.
	unifiedSameTimes := legacyMeta
	unifiedSameTimes.Account = AntigravityUnifiedKeychainAccount
	setEntry(AntigravityUnifiedKeychainAccount, accountMetaResult{meta: unifiedSameTimes, status: AntigravityKeychainFound})
	mode, revUnifiedSameTimes, present := AntigravityCredentialProbe(env)
	if mode != AntigravityStorageKeychain || !present {
		t.Fatalf("both-exist probe = (%s, %q, %v), want (keychain, non-empty, true)", mode, revUnifiedSameTimes, present)
	}
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount}) {
		t.Fatalf("both-exist probe queried legacy unnecessarily: %v", calls)
	}
	if revUnifiedSameTimes == revLegacyOnly {
		t.Fatal("adding antigravity-unified alongside legacy did not change AntigravityCredentialRevision")
	}
	authUnifiedSameTimes, acctUnifiedSameTimes := AntigravitySessionFingerprintsForMode(env, true)
	resetQueried()
	if authUnifiedSameTimes == authLegacyOnly || acctUnifiedSameTimes == acctLegacyOnly {
		t.Fatal("adding antigravity-unified alongside legacy did not change auth/account fingerprints")
	}

	// 3. Updating `antigravity-unified` mdat strictly changes AntigravityCredentialRevision
	// while keeping stable resident auth/account fingerprints constant; updating cdat changes all.
	setEntry(AntigravityUnifiedKeychainAccount, accountMetaResult{meta: unifiedMeta, status: AntigravityKeychainFound})
	revUnified1 := AntigravityCredentialRevision(env)
	authUnified1, acctUnified1 := AntigravitySessionFingerprintsForMode(env, true)
	resetQueried()

	unifiedRefreshed := unifiedMeta
	unifiedRefreshed.ModifiedAt = "20261231071500Z"
	setEntry(AntigravityUnifiedKeychainAccount, accountMetaResult{meta: unifiedRefreshed, status: AntigravityKeychainFound})
	revUnifiedMdat := AntigravityCredentialRevision(env)
	authUnifiedMdat, acctUnifiedMdat := AntigravitySessionFingerprintsForMode(env, true)
	resetQueried()
	if revUnifiedMdat == revUnified1 {
		t.Fatal("updating antigravity-unified mdat did not change AntigravityCredentialRevision")
	}
	if authUnifiedMdat != authUnified1 || acctUnifiedMdat != acctUnified1 {
		t.Fatal("routine antigravity-unified mdat refresh unexpectedly churned stable auth/account fingerprints")
	}

	// Mutating stale legacy metadata while unified exists must not affect fingerprints.
	staleLegacyEdited := legacyMeta
	staleLegacyEdited.ModifiedAt = "20261231080000Z"
	staleLegacyEdited.CreatedAt = "20261231080000Z"
	setEntry(AntigravityKeychainAccount, accountMetaResult{meta: staleLegacyEdited, status: AntigravityKeychainFound})
	if gotRev := AntigravityCredentialRevision(env); gotRev != revUnifiedMdat {
		t.Fatal("mutating stale legacy entry affected revision while antigravity-unified is active")
	}
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount}) {
		t.Fatalf("stale legacy check should not have been queried: %v", calls)
	}

	unifiedRelogin := unifiedRefreshed
	unifiedRelogin.CreatedAt = "20261231090000Z"
	setEntry(AntigravityUnifiedKeychainAccount, accountMetaResult{meta: unifiedRelogin, status: AntigravityKeychainFound})
	revUnifiedCdat := AntigravityCredentialRevision(env)
	authUnifiedCdat, acctUnifiedCdat := AntigravitySessionFingerprintsForMode(env, true)
	resetQueried()
	if revUnifiedCdat == revUnifiedMdat || authUnifiedCdat == authUnified1 || acctUnifiedCdat == acctUnified1 {
		t.Fatal("updating antigravity-unified cdat did not change revision and stable fingerprints")
	}

	// 4. Only `antigravity-unified` exists (fresh agy >= 1.6.7 install, legacy absent).
	setEntry(AntigravityKeychainAccount, accountMetaResult{status: AntigravityKeychainNotFound})
	mode, revUnifiedOnly, present := AntigravityCredentialProbe(env)
	if mode != AntigravityStorageKeychain || !present || revUnifiedOnly != revUnifiedCdat {
		t.Fatalf("unified-only probe = (%s, %q, %v), want (keychain, %q, true)", mode, revUnifiedOnly, present, revUnifiedCdat)
	}
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount}) {
		t.Fatalf("unified-only probe calls = %v, want [antigravity-unified]", calls)
	}

	// 5. Neither exists (both exit 44): falls back to file_store and marks absent.
	setEntry(AntigravityUnifiedKeychainAccount, accountMetaResult{status: AntigravityKeychainNotFound})
	setEntry(AntigravityKeychainAccount, accountMetaResult{status: AntigravityKeychainNotFound})
	mode, revNeither, present := AntigravityCredentialProbe(env)
	if mode != AntigravityStorageFileStore || present || revNeither == revUnifiedOnly {
		t.Fatalf("neither-exist probe = (%s, %q, %v), want (file_store, distinct, false)", mode, revNeither, present)
	}
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount, AntigravityKeychainAccount}) {
		t.Fatalf("neither-exist probe calls = %v, want [antigravity-unified antigravity]", calls)
	}

	// 6. Unified non-44 error (locked/denied) while legacy exists MUST fail closed:
	// never fall back to legacy, mark checked fingerprint inconclusive, and sanitize errors.
	const rawSecretErr = "security stderr leak-meta-secret-token"
	setEntry(AntigravityUnifiedKeychainAccount, accountMetaResult{
		status: AntigravityKeychainUnavailable,
		err:    errors.New(rawSecretErr),
	})
	setEntry(AntigravityKeychainAccount, accountMetaResult{meta: legacyMeta, status: AntigravityKeychainFound})
	metaOut, statusOut, errOut := probeAntigravityKeychainMetadataPlatform(context.Background())
	if statusOut != AntigravityKeychainUnavailable || metaOut != (AntigravityKeychainMetadata{}) || errOut == nil {
		t.Fatalf("unified non-44 probe = (%+v, %v, %v), want unavailable with error", metaOut, statusOut, errOut)
	}
	if strings.Contains(errOut.Error(), "leak-meta-secret-token") {
		t.Fatalf("metadata probe error leaked raw stderr: %v", errOut)
	}
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount}) {
		t.Fatalf("unified non-44 probe must not fall back to legacy: %v", calls)
	}
	fpChecked, inconclusive := AntigravityAccountIdentityFingerprintChecked(env)
	if !inconclusive || fpChecked != "" {
		t.Fatalf("checked fingerprint on unified non-44 = (%q, %v), want (\"\", true)", fpChecked, inconclusive)
	}
	resetQueried()

	// 7. Minimal/empty and unrecognized metadata formats still distinguish unified vs legacy
	// and preserve rawDigest changes.
	setEntry(AntigravityUnifiedKeychainAccount, accountMetaResult{
		meta:   ParseAntigravityKeychainMetadata(""),
		status: AntigravityKeychainFound,
	})
	metaEmptyUnified, statusEmptyUnified, errEmptyUnified := probeAntigravityKeychainMetadataPlatform(context.Background())
	if errEmptyUnified != nil || statusEmptyUnified != AntigravityKeychainFound || metaEmptyUnified.Account != AntigravityUnifiedKeychainAccount {
		t.Fatalf("empty unified meta = (%+v, %v, %v)", metaEmptyUnified, statusEmptyUnified, errEmptyUnified)
	}
	setEntry(AntigravityUnifiedKeychainAccount, accountMetaResult{status: AntigravityKeychainNotFound})
	setEntry(AntigravityKeychainAccount, accountMetaResult{
		meta:   ParseAntigravityKeychainMetadata(""),
		status: AntigravityKeychainFound,
	})
	metaEmptyLegacy, statusEmptyLegacy, errEmptyLegacy := probeAntigravityKeychainMetadataPlatform(context.Background())
	if errEmptyLegacy != nil || statusEmptyLegacy != AntigravityKeychainFound || metaEmptyLegacy.Account != AntigravityKeychainAccount {
		t.Fatalf("empty legacy meta = (%+v, %v, %v)", metaEmptyLegacy, statusEmptyLegacy, errEmptyLegacy)
	}
	if metaEmptyUnified.Fingerprint() == "" || metaEmptyLegacy.Fingerprint() == "" ||
		metaEmptyUnified.Fingerprint() == metaEmptyLegacy.Fingerprint() ||
		metaEmptyUnified.StableIdentityFingerprint() == metaEmptyLegacy.StableIdentityFingerprint() {
		t.Fatalf("empty-output metadata failed to distinguish unified vs legacy: unified=(%q,%q) legacy=(%q,%q)",
			metaEmptyUnified.Fingerprint(), metaEmptyUnified.StableIdentityFingerprint(),
			metaEmptyLegacy.Fingerprint(), metaEmptyLegacy.StableIdentityFingerprint())
	}

	rawV1 := ParseAntigravityKeychainMetadata("unexpected-format-v1")
	rawV1.Account = AntigravityUnifiedKeychainAccount
	rawV2 := ParseAntigravityKeychainMetadata("unexpected-format-v2")
	rawV2.Account = AntigravityUnifiedKeychainAccount
	if rawV1.Fingerprint() == rawV2.Fingerprint() || rawV1.StableIdentityFingerprint() == rawV2.StableIdentityFingerprint() {
		t.Fatal("unrecognized metadata with filled account lost rawDigest differentiation")
	}
}

func TestAntigravityKeychainUnifiedPriorityAndFallbackLaunchProjection(t *testing.T) {
	type accountSecretResult struct {
		raw []byte
		err error
	}

	var (
		mu      sync.Mutex
		entries = make(map[string]accountSecretResult)
		queried []string
	)
	resetQueried := func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := slices.Clone(queried)
		queried = nil
		return out
	}
	setEntry := func(account string, res accountSecretResult) {
		mu.Lock()
		entries[account] = res
		mu.Unlock()
	}

	withAntigravityKeychainLaunchSecretAccountReaderForTest(t, func(_ context.Context, account string) ([]byte, error) {
		mu.Lock()
		queried = append(queried, account)
		res, ok := entries[account]
		mu.Unlock()
		if !ok {
			return nil, ErrAntigravityKeychainItemNotFound
		}
		return res.raw, res.err
	})

	wrapGoKeyring := func(s string) []byte {
		return []byte(antigravityGoKeyringBase64Prefix + base64.StdEncoding.EncodeToString([]byte(s)) + "\n")
	}

	staleLegacyJSON := `{"auth_method":"consumer","id_token_email":"stale-legacy@example.com","token":{"access_token":"test-access-stale-legacy","refresh_token":"test-refresh-stale-legacy"}}`
	unifiedExplicitJSON := `{"auth_method":"consumer","unified":true,"id_token_email":"active-unified@example.com","token":{"access_token":"test-access-active-unified","refresh_token":"test-refresh-active-unified"}}`
	// Stored under -a antigravity-unified without an explicit `"unified": true` field (omitempty).
	unifiedImplicitJSON := `{"auth_method":"consumer","id_token_email":"implicit-unified@example.com","token":{"access_token":"test-access-implicit-unified","refresh_token":"test-refresh-implicit-unified"}}`
	staleHostFileJSON := `{"auth_method":"consumer","id_token_email":"host-file@example.com","token":{"access_token":"test-access-host-file","refresh_token":"test-refresh-host-file"}}`

	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range antigravityOAuthFiles {
		if err := os.WriteFile(filepath.Join(sourceDir, name), []byte(staleHostFileJSON), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	env := map[string]string{"HOME": userHome}
	identity := antigravityTestIdentity()

	assertProjectedUnified := func(t *testing.T, appDataDir, wantJSON, wantEmail string) {
		t.Helper()
		if _, err := os.Lstat(filepath.Join(appDataDir, antigravityOAuthTokenFile)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("stale legacy file %s survived unified projection: err=%v", antigravityOAuthTokenFile, err)
		}
		gotUnified, err := os.ReadFile(filepath.Join(appDataDir, antigravityUnifiedOAuthTokenFile))
		if err != nil || string(gotUnified) != wantJSON {
			t.Fatalf("projected unified token = %q err=%v, want %q", string(gotUnified), err, wantJSON)
		}
		gotSession, err := os.ReadFile(filepath.Join(appDataDir, antigravityUnifiedOAuthSessionFile))
		if err != nil || string(gotSession) != antigravityUnifiedSessionMarkerValue {
			t.Fatalf("projected unified session = %q err=%v, want %q", string(gotSession), err, antigravityUnifiedSessionMarkerValue)
		}
		pubID, ok := ReadAntigravityPublicIdentityInAppDataDir(appDataDir)
		if !ok || pubID.Email != wantEmail {
			t.Fatalf("projected public identity = (%+v, %v), want email %q", pubID, ok, wantEmail)
		}
	}

	assertProjectedLegacy := func(t *testing.T, appDataDir, wantJSON, wantEmail string) {
		t.Helper()
		gotLegacy, err := os.ReadFile(filepath.Join(appDataDir, antigravityOAuthTokenFile))
		if err != nil || string(gotLegacy) != wantJSON {
			t.Fatalf("projected legacy token = %q err=%v, want %q", string(gotLegacy), err, wantJSON)
		}
		for _, stale := range []string{antigravityUnifiedOAuthTokenFile, antigravityUnifiedOAuthSessionFile} {
			if _, err := os.Lstat(filepath.Join(appDataDir, stale)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("stale unified file %s survived legacy fallback projection: err=%v", stale, err)
			}
		}
		pubID, ok := ReadAntigravityPublicIdentityInAppDataDir(appDataDir)
		if !ok || pubID.Email != wantEmail {
			t.Fatalf("projected public identity = (%+v, %v), want email %q", pubID, ok, wantEmail)
		}
	}

	assertAllPurged := func(t *testing.T, appDataDir string) {
		t.Helper()
		for _, name := range antigravityOAuthFiles {
			if _, err := os.Lstat(filepath.Join(appDataDir, name)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("expected %s to be purged, err=%v", name, err)
			}
		}
	}

	// 1. Only legacy `antigravity` exists -> fallback works and projects legacy file.
	setEntry(AntigravityUnifiedKeychainAccount, accountSecretResult{err: ErrAntigravityKeychainItemNotFound})
	setEntry(AntigravityKeychainAccount, accountSecretResult{raw: wrapGoKeyring(staleLegacyJSON)})
	home, err := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("legacy-only prepare: %v", err)
	}
	destAppData := AntigravityAppDataDir(home.Path)
	assertProjectedLegacy(t, destAppData, staleLegacyJSON, "stale-legacy@example.com")
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount, AntigravityKeychainAccount}) {
		t.Fatalf("legacy-only launch calls = %v, want [antigravity-unified antigravity]", calls)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 2. Both `antigravity-unified` and stale `antigravity` exist -> prefers unified,
	// ignores stale legacy, removes stale legacy projected file, writes unified + session marker.
	setEntry(AntigravityUnifiedKeychainAccount, accountSecretResult{raw: wrapGoKeyring(unifiedExplicitJSON)})
	setEntry(AntigravityKeychainAccount, accountSecretResult{raw: wrapGoKeyring(staleLegacyJSON)})
	retires := 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, func(string) error {
		retires++
		return nil
	}, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("both-exist prepare: %v", err)
	}
	if retires != 1 {
		t.Fatalf("legacy->unified switch retires = %d, want 1", retires)
	}
	assertProjectedUnified(t, destAppData, unifiedExplicitJSON, "active-unified@example.com")
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount}) {
		t.Fatalf("both-exist launch must not read legacy: %v", calls)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 2b. `antigravity-unified` payload omitting `"unified": true` MUST STILL project as unified
	// (both in PrepareAntigravityRuntimeHomeWithOptions and ProjectAntigravityKeychainTokenIntoAppDataDir).
	setEntry(AntigravityUnifiedKeychainAccount, accountSecretResult{raw: wrapGoKeyring(unifiedImplicitJSON)})
	home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("implicit-unified prepare: %v", err)
	}
	assertProjectedUnified(t, destAppData, unifiedImplicitJSON, "implicit-unified@example.com")
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount}) {
		t.Fatalf("implicit-unified launch calls = %v, want [antigravity-unified]", calls)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	sweepAppData := filepath.Join(t.TempDir(), "sweep-appdata")
	projected, err := ProjectAntigravityKeychainTokenIntoAppDataDir(t.Context(), sweepAppData, env)
	if err != nil || !projected {
		t.Fatalf("ProjectAntigravityKeychainTokenIntoAppDataDir(implicit unified) = (%v, %v)", projected, err)
	}
	assertProjectedUnified(t, sweepAppData, unifiedImplicitJSON, "implicit-unified@example.com")
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount}) {
		t.Fatalf("sweep implicit-unified calls = %v, want [antigravity-unified]", calls)
	}

	// 3. Only `antigravity-unified` exists (fresh install, legacy returns exit 44):
	// succeeds cleanly and does NOT trigger exit 44 logout purge.
	setEntry(AntigravityUnifiedKeychainAccount, accountSecretResult{raw: wrapGoKeyring(unifiedExplicitJSON)})
	setEntry(AntigravityKeychainAccount, accountSecretResult{err: ErrAntigravityKeychainItemNotFound})
	home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("unified-only prepare: %v", err)
	}
	assertProjectedUnified(t, destAppData, unifiedExplicitJSON, "active-unified@example.com")
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount}) {
		t.Fatalf("unified-only launch calls = %v, want [antigravity-unified]", calls)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 4. Switching back from unified to legacy-only cleanly purges unified files (no split-brain).
	setEntry(AntigravityUnifiedKeychainAccount, accountSecretResult{err: ErrAntigravityKeychainItemNotFound})
	setEntry(AntigravityKeychainAccount, accountSecretResult{raw: wrapGoKeyring(staleLegacyJSON)})
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, func(string) error {
		retires++
		return nil
	}, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("unified->legacy fallback prepare: %v", err)
	}
	if retires != 1 {
		t.Fatalf("unified->legacy switch retires = %d, want 1", retires)
	}
	assertProjectedLegacy(t, destAppData, staleLegacyJSON, "stale-legacy@example.com")
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount, AntigravityKeychainAccount}) {
		t.Fatalf("unified->legacy fallback calls = %v, want [antigravity-unified antigravity]", calls)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 5. Neither exists (both exit 44): returns ErrAntigravityKeychainItemNotFound internally
	// and purges ALL 3 projected OAuth files with zero fallback to host files.
	setEntry(AntigravityUnifiedKeychainAccount, accountSecretResult{err: ErrAntigravityKeychainItemNotFound})
	setEntry(AntigravityKeychainAccount, accountSecretResult{err: ErrAntigravityKeychainItemNotFound})
	retires = 0
	home, err = PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, func(string) error {
		retires++
		return nil
	}, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if err != nil {
		t.Fatalf("both-44 logout prepare: %v", err)
	}
	if retires != 1 {
		t.Fatalf("both-44 logout retires = %d, want 1", retires)
	}
	assertAllPurged(t, destAppData)
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount, AntigravityKeychainAccount}) {
		t.Fatalf("both-44 logout calls = %v, want [antigravity-unified antigravity]", calls)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// 6. Unified non-44 errors (locked/denied/timeout/malformed) while stale legacy exists
	// MUST fail closed: never query legacy, wipe stale projected files, and leak zero secrets.
	const secretLeakSentinel = "super-secret-unified-token-must-never-leak"
	for _, tc := range []struct {
		name       string
		unifiedRes accountSecretResult
		wantErr    error
	}{
		{
			name:       "unified_locked_non_44",
			unifiedRes: accountSecretResult{err: errors.New("keychain locked: " + secretLeakSentinel)},
			wantErr:    ErrAntigravityKeychainSecretUnavailable,
		},
		{
			name:       "unified_context_deadline",
			unifiedRes: accountSecretResult{err: context.DeadlineExceeded},
			wantErr:    ErrAntigravityKeychainSecretUnavailable,
		},
		{
			name:       "unified_oversized_malformed",
			unifiedRes: accountSecretResult{err: ErrAntigravityKeychainSecretMalformed},
			wantErr:    ErrAntigravityKeychainSecretMalformed,
		},
		{
			name:       "unified_malformed_json_payload",
			unifiedRes: accountSecretResult{raw: []byte(`{"bad":"` + secretLeakSentinel + `"}`)},
			wantErr:    ErrAntigravityKeychainSecretMalformed,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Seed a valid unified projection first so we prove fail-closed purges stale files.
			setEntry(AntigravityUnifiedKeychainAccount, accountSecretResult{raw: wrapGoKeyring(unifiedExplicitJSON)})
			setEntry(AntigravityKeychainAccount, accountSecretResult{raw: wrapGoKeyring(staleLegacyJSON)})
			seeded, seedErr := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
			if seedErr != nil {
				t.Fatalf("seed before %s: %v", tc.name, seedErr)
			}
			if err := seeded.Close(); err != nil {
				t.Fatal(err)
			}
			resetQueried()

			setEntry(AntigravityUnifiedKeychainAccount, tc.unifiedRes)
			setEntry(AntigravityKeychainAccount, accountSecretResult{raw: wrapGoKeyring(staleLegacyJSON)})
			retires = 0
			_, gotErr := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, func(string) error {
				retires++
				return nil
			}, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
			if !errors.Is(gotErr, tc.wantErr) {
				t.Fatalf("%s err = %v, want %v", tc.name, gotErr, tc.wantErr)
			}
			if strings.Contains(gotErr.Error(), secretLeakSentinel) {
				t.Fatalf("%s error leaked secret sentinel: %v", tc.name, gotErr)
			}
			if retires != 1 {
				t.Fatalf("%s fail-closed wipe retires = %d, want 1", tc.name, retires)
			}
			if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount}) {
				t.Fatalf("%s must not fall back to legacy: %v", tc.name, calls)
			}
			assertAllPurged(t, destAppData)

			// Same fail-closed guarantee on direct sweep projection.
			directDir := filepath.Join(t.TempDir(), "sweep-fail-closed")
			if err := os.MkdirAll(directDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(directDir, antigravityUnifiedOAuthTokenFile), []byte("stale"), 0o600); err != nil {
				t.Fatal(err)
			}
			_, directErr := ProjectAntigravityKeychainTokenIntoAppDataDir(t.Context(), directDir, env)
			if !errors.Is(directErr, tc.wantErr) {
				t.Fatalf("%s direct err = %v, want %v", tc.name, directErr, tc.wantErr)
			}
			if strings.Contains(directErr.Error(), secretLeakSentinel) {
				t.Fatalf("%s direct error leaked secret sentinel: %v", tc.name, directErr)
			}
			if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount}) {
				t.Fatalf("%s direct must not fall back to legacy: %v", tc.name, calls)
			}
			assertAllPurged(t, directDir)
		})
	}

	// 7. Unified exit 44 + legacy non-44 error also fails closed and purges without secret leak.
	setEntry(AntigravityUnifiedKeychainAccount, accountSecretResult{raw: wrapGoKeyring(unifiedExplicitJSON)})
	seeded, seedErr := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if seedErr != nil {
		t.Fatalf("seed before legacy non-44: %v", seedErr)
	}
	if err := seeded.Close(); err != nil {
		t.Fatal(err)
	}
	resetQueried()

	setEntry(AntigravityUnifiedKeychainAccount, accountSecretResult{err: ErrAntigravityKeychainItemNotFound})
	setEntry(AntigravityKeychainAccount, accountSecretResult{err: errors.New("legacy denied: " + secretLeakSentinel)})
	_, legacyFailErr := PrepareAntigravityRuntimeHomeWithOptions(t.Context(), root, env, identity, nil, AntigravityRuntimeHomeOptions{UseHostKeychain: true})
	if !errors.Is(legacyFailErr, ErrAntigravityKeychainSecretUnavailable) {
		t.Fatalf("legacy non-44 err = %v, want ErrAntigravityKeychainSecretUnavailable", legacyFailErr)
	}
	if strings.Contains(legacyFailErr.Error(), secretLeakSentinel) {
		t.Fatalf("legacy non-44 error leaked secret: %v", legacyFailErr)
	}
	if calls := resetQueried(); !slices.Equal(calls, []string{AntigravityUnifiedKeychainAccount, AntigravityKeychainAccount}) {
		t.Fatalf("legacy non-44 calls = %v, want [antigravity-unified antigravity]", calls)
	}
	assertAllPurged(t, destAppData)
}
