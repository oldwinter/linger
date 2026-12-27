package workspace

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func createTestFileSymlink(t *testing.T, target, linkPath string) {
	t.Helper()
	if err := os.Symlink(target, linkPath); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("file symlink unavailable on Windows: %v", err)
		}
		t.Fatalf("os.Symlink(%q, %q): %v", target, linkPath, err)
	}
}

func createTestDirSymlinkOrSkip(t *testing.T, target, linkPath string) {
	t.Helper()
	if err := createTestDirectoryLink(target, linkPath); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("directory symlink/junction unavailable on Windows: %v", err)
		}
		t.Fatalf("createTestDirectoryLink(%q, %q): %v", target, linkPath, err)
	}
}

func TestAntigravitySeedFilesRejectSymlinkEscapes(t *testing.T) {
	outsideDir := t.TempDir()
	outsideSecret := filepath.Join(outsideDir, "simulated-secret.txt")
	const secretFixture = `{"theme":"leaked-theme","access_token":"simulated-secret-token","email":"leak@example.com"}`
	if err := os.WriteFile(outsideSecret, []byte(secretFixture), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("keyring_unavailable_leaf_symlink_rejected", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		userHome := t.TempDir()
		sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
		cacheDir := filepath.Join(sourceDir, antigravityCacheDirName)
		if err := os.MkdirAll(cacheDir, 0o700); err != nil {
			t.Fatal(err)
		}
		createTestFileSymlink(t, outsideSecret, filepath.Join(cacheDir, AntigravityKeyringUnavailableFile))

		env := map[string]string{"HOME": userHome}
		identity := antigravityTestIdentity()
		if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil); err == nil {
			t.Fatal("PrepareAntigravityRuntimeHome accepted symlinked antigravity-keyring-unavailable")
		}
		homePath, err := RuntimeHomePath(root, identity)
		if err != nil {
			t.Fatal(err)
		}
		destMarker := filepath.Join(AntigravityAppDataDir(homePath), antigravityCacheDirName, AntigravityKeyringUnavailableFile)
		if _, statErr := os.Lstat(destMarker); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("symlinked keyring marker must not be materialized in runtimeHome: err=%v", statErr)
		}

		seedDest := filepath.Join(t.TempDir(), "seed-dest")
		if err := SeedAntigravityAppDataDir(seedDest, env); err == nil {
			t.Fatal("SeedAntigravityAppDataDir accepted symlinked antigravity-keyring-unavailable")
		}
		if _, statErr := os.Lstat(filepath.Join(seedDest, antigravityCacheDirName, AntigravityKeyringUnavailableFile)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("symlinked keyring marker leaked into seedDest: err=%v", statErr)
		}

		// Keychain eligibility must fail closed and never treat a symlink as a valid marker.
		withAntigravityKeychainHooks(t, "darwin", nil, func() bool { return false })
		if eligible, mode := AntigravityKeychainEligibility("darwin", env, sourceDir); !eligible || mode != AntigravityStorageKeychain {
			t.Fatalf("symlinked marker altered keychain eligibility: (%v, %s), want (true, keychain)", eligible, mode)
		}
	})

	t.Run("oauth_token_leaf_symlink_rejected", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		userHome := t.TempDir()
		sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
		if err := os.MkdirAll(sourceDir, 0o700); err != nil {
			t.Fatal(err)
		}
		createTestFileSymlink(t, outsideSecret, filepath.Join(sourceDir, antigravityOAuthTokenFile))

		env := map[string]string{"HOME": userHome}
		identity := antigravityTestIdentity()
		if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil); err == nil {
			t.Fatal("PrepareAntigravityRuntimeHome accepted symlinked antigravity-oauth-token")
		}
		homePath, err := RuntimeHomePath(root, identity)
		if err != nil {
			t.Fatal(err)
		}
		if _, statErr := os.Lstat(filepath.Join(AntigravityAppDataDir(homePath), antigravityOAuthTokenFile)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("symlinked oauth token must not be written to runtimeHome: err=%v", statErr)
		}

		seedDest := filepath.Join(t.TempDir(), "seed-dest")
		if err := SeedAntigravityAppDataDir(seedDest, env); err == nil {
			t.Fatal("SeedAntigravityAppDataDir accepted symlinked antigravity-oauth-token")
		}
		if _, statErr := os.Lstat(filepath.Join(seedDest, antigravityOAuthTokenFile)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("symlinked oauth token leaked into seedDest: err=%v", statErr)
		}

		if _, ok := ReadAntigravityLocalPublicIdentity(env); ok {
			t.Fatal("ReadAntigravityLocalPublicIdentity followed symlinked oauth token")
		}
		withAntigravityKeychainHooks(t, "linux", nil, func() bool { return false })
		if _, _, exists := AntigravityCredentialProbe(env); exists {
			t.Fatal("AntigravityCredentialProbe reported credential exists through symlinked oauth token")
		}
	})

	t.Run("settings_leaf_symlink_rejected", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		userHome := t.TempDir()
		sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
		if err := os.MkdirAll(sourceDir, 0o700); err != nil {
			t.Fatal(err)
		}
		createTestFileSymlink(t, outsideSecret, filepath.Join(sourceDir, antigravitySettingsFile))

		env := map[string]string{"HOME": userHome}
		identity := antigravityTestIdentity()
		if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil); err == nil {
			t.Fatal("PrepareAntigravityRuntimeHome accepted symlinked settings.json")
		}
		homePath, err := RuntimeHomePath(root, identity)
		if err != nil {
			t.Fatal(err)
		}
		if _, statErr := os.Lstat(filepath.Join(AntigravityAppDataDir(homePath), antigravitySettingsFile)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("symlinked settings.json must not be written to runtimeHome: err=%v", statErr)
		}

		seedDest := filepath.Join(t.TempDir(), "seed-dest")
		if err := SeedAntigravityAppDataDir(seedDest, env); err == nil {
			t.Fatal("SeedAntigravityAppDataDir accepted symlinked settings.json")
		}
	})

	t.Run("intra_dir_relative_symlinks_rejected", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		userHome := t.TempDir()
		sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
		cacheDir := filepath.Join(sourceDir, antigravityCacheDirName)
		if err := os.MkdirAll(cacheDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), []byte(`{"access_token":"real-tok"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		createTestFileSymlink(t, filepath.Join("..", antigravityOAuthTokenFile), filepath.Join(cacheDir, AntigravityKeyringUnavailableFile))

		env := map[string]string{"HOME": userHome}
		if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, antigravityTestIdentity(), nil); err == nil {
			t.Fatal("PrepareAntigravityRuntimeHome accepted intra-directory relative symlink for keyring marker")
		}

		if err := os.Remove(filepath.Join(cacheDir, AntigravityKeyringUnavailableFile)); err != nil {
			t.Fatal(err)
		}
		createTestFileSymlink(t, antigravityOAuthTokenFile, filepath.Join(sourceDir, antigravitySettingsFile))
		if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, antigravityTestIdentity(), nil); err == nil {
			t.Fatal("PrepareAntigravityRuntimeHome accepted intra-directory relative symlink for settings.json")
		}
	})
}

func TestAntigravitySeedFilesRejectIntermediateDirectorySymlinks(t *testing.T) {
	t.Parallel()
	outsideTarget := t.TempDir()
	if err := os.WriteFile(filepath.Join(outsideTarget, antigravityOAuthTokenFile), []byte("leaked-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideTarget, AntigravityKeyringUnavailableFile), []byte("leaked-marker"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideNested := filepath.Join(outsideTarget, "antigravity-cli")
	if err := os.MkdirAll(outsideNested, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideNested, antigravityOAuthTokenFile), []byte("leaked-nested-token"), 0o600); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name  string
		setup func(t *testing.T) map[string]string
	}{
		{
			name: "cache_dir_symlink",
			setup: func(t *testing.T) map[string]string {
				userHome := t.TempDir()
				sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
				if err := os.MkdirAll(sourceDir, 0o700); err != nil {
					t.Fatal(err)
				}
				createTestDirSymlinkOrSkip(t, outsideTarget, filepath.Join(sourceDir, antigravityCacheDirName))
				return map[string]string{"HOME": userHome}
			},
		},
		{
			name: "app_data_dir_symlink",
			setup: func(t *testing.T) map[string]string {
				userHome := t.TempDir()
				geminiDir := filepath.Join(userHome, ".gemini")
				if err := os.MkdirAll(geminiDir, 0o700); err != nil {
					t.Fatal(err)
				}
				createTestDirSymlinkOrSkip(t, outsideTarget, filepath.Join(geminiDir, "antigravity-cli"))
				return map[string]string{"HOME": userHome}
			},
		},
		{
			name: "gemini_parent_dir_symlink",
			setup: func(t *testing.T) map[string]string {
				userHome := t.TempDir()
				createTestDirSymlinkOrSkip(t, outsideTarget, filepath.Join(userHome, ".gemini"))
				return map[string]string{"HOME": userHome}
			},
		},
		{
			name: "explicit_antigravity_app_data_dir_symlink",
			setup: func(t *testing.T) map[string]string {
				userHome := t.TempDir()
				linkPath := filepath.Join(t.TempDir(), "custom-appdata")
				createTestDirSymlinkOrSkip(t, outsideTarget, linkPath)
				return map[string]string{"HOME": userHome, "ANTIGRAVITY_APP_DATA_DIR": linkPath}
			},
		},
		{
			name: "explicit_antigravity_home_symlink",
			setup: func(t *testing.T) map[string]string {
				userHome := t.TempDir()
				linkPath := filepath.Join(t.TempDir(), "custom-agy-home")
				createTestDirSymlinkOrSkip(t, outsideTarget, linkPath)
				return map[string]string{"HOME": userHome, "ANTIGRAVITY_HOME": linkPath}
			},
		},
		{
			name: "antigravity_app_data_under_home_symlink_parent",
			setup: func(t *testing.T) map[string]string {
				userHome := t.TempDir()
				symParent := filepath.Join(userHome, "profiles")
				createTestDirSymlinkOrSkip(t, outsideTarget, symParent)
				return map[string]string{
					"HOME":                     userHome,
					"ANTIGRAVITY_APP_DATA_DIR": filepath.Join(symParent, "antigravity-cli"),
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := tc.setup(t)
			root := filepath.Join(t.TempDir(), "runtime-homes")
			identity := antigravityTestIdentity()
			if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil); err == nil {
				t.Fatalf("PrepareAntigravityRuntimeHome accepted %s", tc.name)
			}
			homePath, err := RuntimeHomePath(root, identity)
			if err != nil {
				t.Fatal(err)
			}
			appData := AntigravityAppDataDir(homePath)
			if _, statErr := os.Lstat(filepath.Join(appData, antigravityOAuthTokenFile)); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("%s leaked oauth token into runtimeHome: err=%v", tc.name, statErr)
			}
			if _, statErr := os.Lstat(filepath.Join(appData, antigravityCacheDirName, AntigravityKeyringUnavailableFile)); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("%s leaked keyring marker into runtimeHome: err=%v", tc.name, statErr)
			}

			seedDest := filepath.Join(t.TempDir(), "seed-dest")
			if err := SeedAntigravityAppDataDir(seedDest, env); err == nil {
				t.Fatalf("SeedAntigravityAppDataDir accepted %s", tc.name)
			}
		})
	}
}

func TestAntigravityKeyringUnavailableWritesZeroByteMarkerAndCleansStaleTarget(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	sourceDir := filepath.Join(userHome, ".gemini", "antigravity-cli")
	sourceCache := filepath.Join(sourceDir, antigravityCacheDirName)
	if err := os.MkdirAll(sourceCache, 0o700); err != nil {
		t.Fatal(err)
	}
	nonEmptyPayload := bytes.Repeat([]byte("do-not-copy-marker-payload-"), 256)
	sourceMarker := filepath.Join(sourceCache, AntigravityKeyringUnavailableFile)
	if err := os.WriteFile(sourceMarker, nonEmptyPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravityOAuthTokenFile), []byte(`{"access_token":"valid-tok"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sourceDir, antigravitySettingsFile), []byte(`{"theme":"dark","yolo":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{"HOME": userHome}
	identity := antigravityTestIdentity()

	home, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil)
	if err != nil {
		t.Fatal(err)
	}
	appData := AntigravityAppDataDir(home.Path)
	destMarker := filepath.Join(appData, antigravityCacheDirName, AntigravityKeyringUnavailableFile)
	info, err := os.Lstat(destMarker)
	if err != nil {
		t.Fatalf("stat dest marker: %v", err)
	}
	if !info.Mode().IsRegular() || info.Size() != 0 {
		t.Fatalf("dest marker mode=%v size=%d, want 0-byte regular file", info.Mode(), info.Size())
	}
	gotToken, err := os.ReadFile(filepath.Join(appData, antigravityOAuthTokenFile))
	if err != nil || string(gotToken) != `{"access_token":"valid-tok"}` {
		t.Fatalf("legitimate token sync failed: %q err=%v", gotToken, err)
	}
	gotSettings, err := os.ReadFile(filepath.Join(appData, antigravitySettingsFile))
	if err != nil || string(gotSettings) != `{"theme":"dark"}` {
		t.Fatalf("legitimate settings sync failed: %q err=%v", gotSettings, err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Pre-existing non-empty legacy marker inside runtimeHome is replaced with a 0-byte file.
	if err := os.WriteFile(destMarker, []byte("legacy-non-empty-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	retires := 0
	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, func(string) error {
		retires++
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if retires != 1 {
		t.Fatalf("replacing non-empty legacy marker retires = %d, want 1", retires)
	}
	info, err = os.Lstat(destMarker)
	if err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
		t.Fatalf("legacy non-empty marker was not replaced with 0-byte regular file: info=%v err=%v", info, err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}

	// Pre-existing symlink at runtimeHome marker is replaced without modifying its target.
	outsideTarget := filepath.Join(t.TempDir(), "untouched-target.txt")
	if err := os.WriteFile(outsideTarget, []byte("original-outside-content"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(destMarker); err != nil {
		t.Fatal(err)
	}
	createTestFileSymlink(t, outsideTarget, destMarker)

	home, err = PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	info, err = os.Lstat(destMarker)
	if err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
		t.Fatalf("symlinked dest marker was not replaced with 0-byte regular file: info=%v err=%v", info, err)
	}
	outsideBytes, err := os.ReadFile(outsideTarget)
	if err != nil || string(outsideBytes) != "original-outside-content" {
		t.Fatalf("outside symlink target was altered: %q err=%v", outsideBytes, err)
	}

	// SeedAntigravityAppDataDir also emits a 0-byte regular marker and replaces destination symlinks safely.
	seedDest := filepath.Join(t.TempDir(), "seed-dest")
	seedDestCache := filepath.Join(seedDest, antigravityCacheDirName)
	if err := os.MkdirAll(seedDestCache, 0o700); err != nil {
		t.Fatal(err)
	}
	seedDestMarker := filepath.Join(seedDestCache, AntigravityKeyringUnavailableFile)
	createTestFileSymlink(t, outsideTarget, seedDestMarker)
	if err := SeedAntigravityAppDataDir(seedDest, env); err != nil {
		t.Fatal(err)
	}
	info, err = os.Lstat(seedDestMarker)
	if err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
		t.Fatalf("SeedAntigravityAppDataDir marker = (%v, %v), want 0-byte regular file", info, err)
	}
	outsideBytes, err = os.ReadFile(outsideTarget)
	if err != nil || string(outsideBytes) != "original-outside-content" {
		t.Fatalf("SeedAntigravityAppDataDir altered outside target: %q err=%v", outsideBytes, err)
	}

	// Credential revision hashes only marker presence, never marker file contents.
	withAntigravityKeychainHooks(t, "linux", nil, func() bool { return false })
	revBefore := AntigravityCredentialRevision(env)
	if err := os.WriteFile(sourceMarker, []byte("different-contents-ignored"), 0o600); err != nil {
		t.Fatal(err)
	}
	if revAfter := AntigravityCredentialRevision(env); revAfter != revBefore {
		t.Fatalf("AntigravityCredentialRevision changed when only keyring marker contents changed")
	}
}

func TestAntigravityKeyringUnavailableRejectsDirectoryMarker(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	userHome := t.TempDir()
	markerDir := filepath.Join(userHome, ".gemini", "antigravity-cli", antigravityCacheDirName, AntigravityKeyringUnavailableFile)
	if err := os.MkdirAll(markerDir, 0o700); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": userHome}
	if _, err := PrepareAntigravityRuntimeHome(context.Background(), root, env, antigravityTestIdentity(), nil); err == nil {
		t.Fatal("PrepareAntigravityRuntimeHome accepted directory as keyring unavailable marker")
	}
	if err := SeedAntigravityAppDataDir(filepath.Join(t.TempDir(), "seed"), env); err == nil {
		t.Fatal("SeedAntigravityAppDataDir accepted directory as keyring unavailable marker")
	}
}

func TestAntigravitySeedFilesRejectCustomAndAPFSCaseParentSymlinkBypasses(t *testing.T) {
	t.Parallel()
	outsideTarget := t.TempDir()
	outsideNested := filepath.Join(outsideTarget, "antigravity-cli")
	if err := os.MkdirAll(outsideNested, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideNested, antigravityOAuthTokenFile), []byte("leaked-bypass-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideDeep := filepath.Join(outsideTarget, "nested", "deep")
	if err := os.MkdirAll(outsideDeep, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideDeep, antigravityOAuthTokenFile), []byte("leaked-deep-token"), 0o600); err != nil {
		t.Fatal(err)
	}

	assertRejectedWithoutLeak := func(t *testing.T, env map[string]string, expectError bool) {
		t.Helper()
		root := filepath.Join(t.TempDir(), "runtime-homes")
		identity := antigravityTestIdentity()
		_, prepErr := PrepareAntigravityRuntimeHome(context.Background(), root, env, identity, nil)
		if expectError && prepErr == nil {
			t.Fatalf("PrepareAntigravityRuntimeHome unexpectedly accepted symlink bypass env=%v", env)
		}
		homePath, err := RuntimeHomePath(root, identity)
		if err != nil {
			t.Fatal(err)
		}
		if _, statErr := os.Lstat(filepath.Join(AntigravityAppDataDir(homePath), antigravityOAuthTokenFile)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("oauth token leaked into runtimeHome: err=%v", statErr)
		}

		seedDest := filepath.Join(t.TempDir(), "seed-dest")
		seedErr := SeedAntigravityAppDataDir(seedDest, env)
		if expectError && seedErr == nil {
			t.Fatalf("SeedAntigravityAppDataDir unexpectedly accepted symlink bypass env=%v", env)
		}
		if _, statErr := os.Lstat(filepath.Join(seedDest, antigravityOAuthTokenFile)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("oauth token leaked into seedDest: err=%v", statErr)
		}
	}

	// (a) Custom ANTIGRAVITY_APP_DATA_DIR outside HOME with symlinked parent directory (single and multi-level).
	t.Run("custom_dir_outside_home_parent_symlink", func(t *testing.T) {
		userHome := t.TempDir()
		customBase := t.TempDir()
		symParent := filepath.Join(customBase, "sym-parent")
		createTestDirSymlinkOrSkip(t, outsideTarget, symParent)

		assertRejectedWithoutLeak(t, map[string]string{
			"HOME":                     userHome,
			"ANTIGRAVITY_APP_DATA_DIR": filepath.Join(symParent, "antigravity-cli"),
		}, true)
		assertRejectedWithoutLeak(t, map[string]string{
			"HOME":                     userHome,
			"ANTIGRAVITY_APP_DATA_DIR": filepath.Join(symParent, "nested", "deep"),
		}, true)
	})

	// (b) Case-mismatched HOME vs ANTIGRAVITY_APP_DATA_DIR on macOS APFS / Windows.
	t.Run("home_case_mismatch_parent_symlink", func(t *testing.T) {
		userHome := t.TempDir()
		symParent := filepath.Join(userHome, "profiles")
		createTestDirSymlinkOrSkip(t, outsideTarget, symParent)

		flippedHome := strings.ToUpper(userHome)
		if flippedHome == userHome {
			flippedHome = strings.ToLower(userHome)
		}
		env := map[string]string{
			"HOME":                     flippedHome,
			"ANTIGRAVITY_APP_DATA_DIR": filepath.Join(symParent, "antigravity-cli"),
		}
		assertRejectedWithoutLeak(t, env, true)

		if antigravityPathCaseInsensitive() {
			_, relDirs := resolveAntigravitySourceAnchor(env, filepath.Join(symParent, "antigravity-cli"))
			if len(relDirs) < 2 {
				t.Fatalf("expected case-insensitive HOME anchor to preserve relative dirs, got %v", relDirs)
			}
		}
	})

	// (c) Unset HOME with uppercase .GEMINI/ANTIGRAVITY-CLI pointing through a symlinked .gemini parent.
	t.Run("uppercase_gemini_without_home_parent_symlink", func(t *testing.T) {
		baseDir := t.TempDir()
		geminiLink := filepath.Join(baseDir, ".gemini")
		createTestDirSymlinkOrSkip(t, outsideTarget, geminiLink)

		upperSource := filepath.Join(baseDir, ".GEMINI", "ANTIGRAVITY-CLI")
		_, upperStatErr := os.Lstat(filepath.Join(baseDir, ".GEMINI"))
		caseInsensitiveFS := upperStatErr == nil

		env := map[string]string{
			"ANTIGRAVITY_APP_DATA_DIR": upperSource,
		}
		assertRejectedWithoutLeak(t, env, caseInsensitiveFS)

		if antigravityPathCaseInsensitive() {
			_, relDirs := resolveAntigravitySourceAnchor(env, upperSource)
			if len(relDirs) != 2 || relDirs[0] != ".GEMINI" || relDirs[1] != "ANTIGRAVITY-CLI" {
				t.Fatalf("expected uppercase .GEMINI/ANTIGRAVITY-CLI segments, got %v", relDirs)
			}
		}
	})

	// Legitimate non-symlink directories (including case-mismatched paths on APFS/Windows) continue to seed cleanly.
	t.Run("legitimate_case_variant_real_dirs_still_seed", func(t *testing.T) {
		baseDir := t.TempDir()
		realSource := filepath.Join(baseDir, ".gemini", "antigravity-cli")
		if err := os.MkdirAll(realSource, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(realSource, antigravityOAuthTokenFile), []byte("real-valid-token"), 0o600); err != nil {
			t.Fatal(err)
		}

		// Custom real dir outside HOME works cleanly.
		seedDestCustom := filepath.Join(t.TempDir(), "seed-custom")
		if err := SeedAntigravityAppDataDir(seedDestCustom, map[string]string{
			"HOME":                     t.TempDir(),
			"ANTIGRAVITY_APP_DATA_DIR": realSource,
		}); err != nil {
			t.Fatalf("legitimate custom ANTIGRAVITY_APP_DATA_DIR failed: %v", err)
		}
		gotCustom, err := os.ReadFile(filepath.Join(seedDestCustom, antigravityOAuthTokenFile))
		if err != nil || string(gotCustom) != "real-valid-token" {
			t.Fatalf("custom real dir seeded token=%q err=%v", gotCustom, err)
		}

		// Case-variant real dir on case-insensitive FS (APFS/Windows) works cleanly.
		upperSource := filepath.Join(baseDir, ".GEMINI", "ANTIGRAVITY-CLI")
		if _, statErr := os.Stat(upperSource); statErr == nil {
			seedDestCase := filepath.Join(t.TempDir(), "seed-case")
			if err := SeedAntigravityAppDataDir(seedDestCase, map[string]string{
				"HOME":                     strings.ToUpper(baseDir),
				"ANTIGRAVITY_APP_DATA_DIR": upperSource,
			}); err != nil {
				t.Fatalf("legitimate case-variant real dir failed: %v", err)
			}
			gotCase, err := os.ReadFile(filepath.Join(seedDestCase, antigravityOAuthTokenFile))
			if err != nil || string(gotCase) != "real-valid-token" {
				t.Fatalf("case-variant real dir seeded token=%q err=%v", gotCase, err)
			}
		}
	})
}
