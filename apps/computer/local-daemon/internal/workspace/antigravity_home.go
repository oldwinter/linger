// Package workspace manages owner- and Context-scoped Runtime homes and
// temporary execution directories.
package workspace

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	antigravitySeedFileLimit           = 4 << 20
	antigravityAuthSourceFile          = ".linger-auth-source.sha256"
	antigravityOAuthTokenFile          = "antigravity-oauth-token"                 //nolint:gosec // filename constant, not a credential
	antigravityUnifiedOAuthTokenFile   = "antigravity-oauth-token-unified"         //nolint:gosec // filename constant, not a credential
	antigravityUnifiedOAuthSessionFile = "antigravity-oauth-token-unified-session" //nolint:gosec // filename constant, not a credential
	antigravitySettingsFile            = "settings.json"
	antigravityInstallationIDFile      = "installation_id"
	antigravityKeyringMarkerRel        = "cache/" + AntigravityKeyringUnavailableFile

	// FailureCodeRuntimeHomeUnwritable classifies failures where an isolated
	// Runtime home directory or required startup file (such as installation_id)
	// cannot be created or verified due to permissions or unsafe path types.
	FailureCodeRuntimeHomeUnwritable = "runtime_home_unwritable"
)

// Shared Antigravity app-data names used by workspace projection and native
// sandboxing. Keep these names in workspace so the two paths cannot drift.
const (
	AntigravitySettingsFile       = antigravitySettingsFile
	AntigravityInstallationIDFile = antigravityInstallationIDFile
	AntigravityCacheDir           = antigravityCacheDirName
)

// AntigravitySeedReadFlags returns the safe flags used when reading a seed
// file. Unix callers include O_NONBLOCK to reject FIFOs without waiting.
func AntigravitySeedReadFlags() int { return antigravitySeedReadFlags }

// ErrRuntimeHomeUnwritable indicates that an isolated Runtime home could not
// be prepared for launch because a required directory or file is unwritable or
// unsafe (for example a symlink or EPERM under sandbox restrictions).
var ErrRuntimeHomeUnwritable = errors.New(FailureCodeRuntimeHomeUnwritable)

var antigravityOAuthFiles = [...]string{
	antigravityOAuthTokenFile,
	antigravityUnifiedOAuthTokenFile,
	antigravityUnifiedOAuthSessionFile,
}

var antigravitySeedFiles = append(antigravityOAuthFiles[:], antigravitySettingsFile)

// AntigravityOAuthFileNames returns the Antigravity OAuth token filenames in
// precedence order. Each caller gets a fresh slice.
func AntigravityOAuthFileNames() []string {
	files := make([]string, len(antigravityOAuthFiles))
	copy(files, antigravityOAuthFiles[:])
	return files
}

// AntigravityOAuthFilesAndMarkers returns the app data filenames for file
// logins and their per-file source digests. Each caller gets a fresh slice.
func AntigravityOAuthFilesAndMarkers() []string {
	files := make([]string, 0, 2*len(antigravityOAuthFiles))
	for _, name := range antigravityOAuthFiles {
		files = append(files, name, antigravityLoginMarker("", name))
	}
	return files
}

// antigravitySettingsAllowedKeys defines the strict allowlist of non-security
// UI, model, and auth preference keys projected from the user's host
// settings.json into an isolated Antigravity RuntimeHome. Auto-approve, YOLO,
// personal MCP server, hook-disable, and permission keys are stripped.
var antigravitySettingsAllowedKeys = map[string]struct{}{
	"theme":            {},
	"locale":           {},
	"language":         {},
	"colorScheme":      {},
	"fontSize":         {},
	"model":            {},
	"defaultModel":     {},
	"selectedModel":    {},
	"preferredModel":   {},
	"selectedAuthType": {},
	"authType":         {},
	"thoughtLevel":     {},
	"reasoningEffort":  {},
	"thinkingLevel":    {},
}

// sanitizeAntigravitySettings parses source as a JSON object and projects only
// allowlisted scalar UI/model/auth keys, stripping auto-approve, personal MCP,
// hook-disable, and any unknown keys. Malformed or non-object JSON fails closed
// to an empty JSON object.
func sanitizeAntigravitySettings(source []byte) []byte {
	var parsed map[string]any
	if err := json.Unmarshal(source, &parsed); err != nil || parsed == nil {
		return []byte("{}")
	}
	projected := make(map[string]any)
	for key, value := range parsed {
		if _, allowed := antigravitySettingsAllowedKeys[key]; !allowed {
			continue
		}
		if !isSafeAntigravitySettingScalar(value) {
			continue
		}
		projected[key] = value
	}
	encoded, err := json.Marshal(projected)
	if err != nil {
		return []byte("{}")
	}
	return encoded
}

func isSafeAntigravitySettingScalar(value any) bool {
	switch value.(type) {
	case string, bool, float64:
		return true
	default:
		return false
	}
}

// AntigravityGeminiDir returns the isolated Gemini directory passed to
// `agy acp --gemini-dir` inside a Context's Runtime home.
func AntigravityGeminiDir(runtimeHome string) string {
	return filepath.Join(runtimeHome, "gemini")
}

// AntigravityAppDataDir returns the Antigravity application data directory
// inside a Context's Runtime home.
func AntigravityAppDataDir(runtimeHome string) string {
	return filepath.Join(runtimeHome, "gemini", "antigravity-cli")
}

// AntigravityACPLogPath returns the ACP server log file path passed to
// `agy acp --log-file` inside a Context's Runtime home.
func AntigravityACPLogPath(runtimeHome string) string {
	return filepath.Join(runtimeHome, "acp.log")
}

// ErrAntigravityLoginUnavailable indicates a transient, unverified login store.
var ErrAntigravityLoginUnavailable = errors.New("Antigravity login could not be verified")

// AntigravityRuntimeHomeOptions configures Antigravity Runtime home token
// reconciliation behavior.
type AntigravityRuntimeHomeOptions struct {
	// IndependentWrapper supplies its own grant without a host seed.
	IndependentWrapper bool
	// Only fresh, matching public account evidence can replace another
	// wrapper's grant. An adopted or opaque login alone cannot.
	ConfirmedIndependent *AntigravityFileLogin
	ConfirmedEmail       string `json:"-"`
	// PreserveLogin protects existing authorization during a store outage.
	// A fresh home can only be seeded from the previously confirmed account.
	PreserveLogin bool
	// UseHostKeychain pins the native CLI to the same credential store used
	// for quota attribution. A leftover file can belong to a previous login.
	UseHostKeychain bool
	// SkipKeychainProjection skips writing Keychain-projected OAuth files into
	// the persistent Runtime home (used by read_only_sweep, which projects
	// directly into its ephemeral opTemp sweep directory and burns it on exit).
	SkipKeychainProjection bool
	// ExpectedAccountKeyHash holds the effective Antigravity account hash last
	// observed for the active executable (such as a locked wrapper account).
	// When an isolated home's token holds a different parseable account from
	// the host seed file, reconciliation preserves it only if it matches
	// ExpectedAccountKeyHash; otherwise it overwrites the drifted token from
	// the host seed so unlocked mode self-heals after removing a wrapper.
	ExpectedAccountKeyHash string
	// AdoptedAccountKeyHash holds the account hash currently adopted for this
	// exact executable. Only an independent wrapper grant is protected across
	// host login changes. A copy of the previous host grant must follow it.
	AdoptedAccountKeyHash string
}

// PrepareAntigravityRuntimeHome claims an owner- and Context-scoped Runtime
// home for Antigravity, ensures its private directory layout without following
// symlinks, and reconciles the user's seed files into the isolated app data
// directory. It preserves in-home OAuth token refreshes while the user's source
// token digest stays unchanged, and calls retireResident at most once before
// mutating any file under the isolated app data directory.
func PrepareAntigravityRuntimeHome(
	ctx context.Context,
	root string,
	environment map[string]string,
	identity RuntimeHomeIdentity,
	retireResident func(home string) error,
) (*RuntimeHome, error) {
	return PrepareAntigravityRuntimeHomeWithOptions(
		ctx,
		root,
		environment,
		identity,
		retireResident,
		AntigravityRuntimeHomeOptions{},
	)
}

// PrepareAntigravityRuntimeHomeWithOptions is PrepareAntigravityRuntimeHome
// with explicit token reconciliation options.
func PrepareAntigravityRuntimeHomeWithOptions(
	ctx context.Context,
	root string,
	environment map[string]string,
	identity RuntimeHomeIdentity,
	retireResident func(home string) error,
	options AntigravityRuntimeHomeOptions,
) (*RuntimeHome, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if identity.ProviderType != "antigravity" {
		return nil, errors.New("Antigravity Runtime home identity is invalid")
	}
	home, err := claimRuntimeHome(root, identity)
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			_ = home.Close()
		}
	}()

	geminiDir := AntigravityGeminiDir(home.Path)
	appDataDir := AntigravityAppDataDir(home.Path)
	for _, dir := range []string{home.Path, geminiDir, appDataDir} {
		if err := privatefs.EnsureDir(dir); err != nil {
			return nil, wrapRuntimeHomeUnwritable("prepare Antigravity directory", err)
		}
	}

	homeRoot, err := openProjectionRoot(home.Path)
	if err != nil {
		return nil, err
	}
	defer homeRoot.Close()

	appDataRel := filepath.Join("gemini", "antigravity-cli")
	for _, rel := range []string{"gemini", appDataRel} {
		if err := localProjectionDirectory(homeRoot, rel); err != nil {
			return nil, err
		}
	}

	if logInfo, logErr := homeRoot.Lstat("acp.log"); logErr == nil {
		if !logInfo.Mode().IsRegular() {
			return nil, errors.New("Antigravity ACP log path must be a regular file")
		}
	} else if !errors.Is(logErr, os.ErrNotExist) {
		return nil, logErr
	}

	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir != "" {
		if sourceInfo, statErr := os.Stat(sourceDir); statErr == nil {
			targetInfo, targetErr := homeRoot.Stat(appDataRel)
			if targetErr != nil {
				return nil, targetErr
			}
			if os.SameFile(sourceInfo, targetInfo) {
				return nil, errors.New("Antigravity source resolves to the Runtime home")
			}
		}
	}

	sourceRoot, err := openAntigravitySourceRoot(environment, sourceDir)
	if err != nil {
		return nil, err
	}
	if sourceRoot != nil {
		defer sourceRoot.Close()
		sourceInfo, statErr := sourceRoot.Stat(".")
		if statErr != nil {
			return nil, statErr
		}
		targetInfo, targetErr := homeRoot.Stat(appDataRel)
		if targetErr != nil {
			return nil, targetErr
		}
		if os.SameFile(sourceInfo, targetInfo) {
			return nil, errors.New("Antigravity source resolves to the Runtime home")
		}
	}

	retired := false
	retireOnce := func() error {
		if retired || retireResident == nil {
			return nil
		}
		if err := retireResident(home.Path); err != nil {
			return err
		}
		retired = true
		return nil
	}

	var tokenSource, unifiedTokenSource, unifiedSessionSource []byte
	keychainProjected := false
	retain := options.IndependentWrapper
	if !options.UseHostKeychain && (options.PreserveLogin || retain) {
		for _, name := range antigravityOAuthFiles {
			info, err := homeRoot.Lstat(filepath.Join(appDataRel, name))
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil || !info.Mode().IsRegular() {
				return nil, ErrAntigravityLoginUnavailable
			}
			retain = true
		}
	}
	skipOAuthReconcile := options.UseHostKeychain && options.SkipKeychainProjection
	if options.UseHostKeychain {
		// A native binary can replace a script at the same path. Its old
		// wrapper identity must not keep an isolated file login alive.
		retain = false
		options.AdoptedAccountKeyHash = ""
		if !options.SkipKeychainProjection && shouldProjectAntigravityHostKeychain(environment) {
			keychainProjected = true
			launchSecret, secretErr := readAntigravityKeychainSecretForLaunch(ctx)
			switch {
			case errors.Is(secretErr, ErrAntigravityKeychainItemNotFound):
				// User signed out of host Keychain (exit 44 on both unified and
				// legacy items): clear all 3 projected OAuth files with zero
				// fallback to host files.
			case secretErr != nil:
				// Fail closed on locked keychain, timeout, or denied ACL: wipe
				// any stale projected OAuth files first and return only a
				// static sanitized error.
				sanitized := sanitizeAntigravityKeychainLaunchError(secretErr)
				if purgeErr := purgeProjectedAntigravityOAuthFiles(homeRoot, appDataRel, retireOnce); purgeErr != nil {
					return nil, fmt.Errorf("%w: %w", sanitized, ErrAntigravityKeychainPurgeFailed)
				}
				return nil, sanitized
			default:
				projected, decodeErr := decodeAntigravityKeychainSecretForAccount(launchSecret.Account, launchSecret.Raw)
				if decodeErr != nil {
					if purgeErr := purgeProjectedAntigravityOAuthFiles(homeRoot, appDataRel, retireOnce); purgeErr != nil {
						return nil, fmt.Errorf("%w: %w", ErrAntigravityKeychainSecretMalformed, ErrAntigravityKeychainPurgeFailed)
					}
					return nil, ErrAntigravityKeychainSecretMalformed
				}
				if projected.Unified {
					unifiedTokenSource = projected.RawJSON
					unifiedSessionSource = []byte(antigravityUnifiedSessionMarkerValue)
				} else {
					tokenSource = projected.RawJSON
				}
			}
		}
	} else if !retain {
		tokenSource, err = readAntigravitySeedFileFromRoot(sourceRoot, antigravityOAuthTokenFile)
		if err != nil {
			return nil, err
		}
		unifiedTokenSource, err = readAntigravitySeedFileFromRoot(sourceRoot, antigravityUnifiedOAuthTokenFile)
		if err != nil {
			return nil, err
		}
		unifiedSessionSource, err = readAntigravitySeedFileFromRoot(sourceRoot, antigravityUnifiedOAuthSessionFile)
		if err != nil {
			return nil, err
		}
		if options.PreserveLogin && !options.matchesConfirmedLogin(tokenSource, unifiedTokenSource) {
			return nil, ErrAntigravityLoginUnavailable
		}
	}
	settingsSource, err := readAntigravitySeedFileFromRoot(sourceRoot, antigravitySettingsFile)
	if err != nil {
		return nil, err
	}
	keyringMarkerPresent, err := checkAntigravityKeyringUnavailableMarkerInRoot(sourceRoot)
	if err != nil {
		return nil, err
	}
	isolatedHome := AntigravityIsIsolatedHome(environment)

	// Keep a wrapper's login as one unit. In particular, never attach a
	// different host's unified session to a retained legacy token.
	if !retain && options.AdoptedAccountKeyHash != "" {
		retain, err = antigravityWrapperOwnsLogin(homeRoot, appDataRel, options.AdoptedAccountKeyHash)
		if err != nil {
			return nil, err
		}
	}
	if !options.UseHostKeychain && options.IndependentWrapper && options.ConfirmedIndependent != nil && !options.PreserveLogin {
		retain, err = options.retainIndependentLogin(homeRoot, appDataRel, retireOnce)
		if err != nil {
			return nil, err
		}
	}
	if !retain && !skipOAuthReconcile {
		repair := antigravityTokenDriftedToDifferentAccount(homeRoot, filepath.Join(appDataRel, antigravityOAuthTokenFile), tokenSource, options.ExpectedAccountKeyHash) ||
			antigravityTokenDriftedToDifferentAccount(homeRoot, filepath.Join(appDataRel, antigravityUnifiedOAuthTokenFile), unifiedTokenSource, options.ExpectedAccountKeyHash)
		// A child-created unified login is a refresh of the current grant
		// only while its host source is unchanged. Its own absent marker
		// alone cannot distinguish a refresh from logout or replacement.
		replace := (options.UseHostKeychain && !keychainProjected) || options.IndependentWrapper || repair
		if keychainProjected && tokenSource == nil && unifiedTokenSource == nil && unifiedSessionSource == nil {
			if err := purgeProjectedAntigravityOAuthFiles(homeRoot, appDataRel, retireOnce); err != nil {
				return nil, err
			}
		} else {
			for _, file := range []struct {
				name string
				data []byte
			}{
				{antigravityOAuthTokenFile, tokenSource},
				{antigravityUnifiedOAuthTokenFile, unifiedTokenSource},
				{antigravityUnifiedOAuthSessionFile, unifiedSessionSource},
			} {
				if err := reconcileAntigravityLoginFileWithMode(homeRoot, appDataRel, file.name, file.data, keychainProjected, &replace, retireOnce); err != nil {
					if keychainProjected && file.data == nil {
						return nil, ErrAntigravityKeychainPurgeFailed
					}
					return nil, err
				}
			}
		}
	}
	if err := reconcileAntigravitySettings(homeRoot, appDataRel, settingsSource, retireOnce); err != nil {
		return nil, err
	}
	if !retain {
		if err := reconcileAntigravityKeyringUnavailable(homeRoot, appDataDir, appDataRel, keyringMarkerPresent, isolatedHome, retireOnce); err != nil {
			return nil, err
		}
	}
	if err := ensureAntigravityInstallationID(homeRoot, appDataRel); err != nil {
		return nil, err
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	keep = true
	return home, nil
}

func defaultAntigravityHostAppDataDir(environment map[string]string) string {
	userHome := EnvLookup(environment, "HOME")
	if userHome == "" {
		userHome = EnvLookup(environment, "USERPROFILE")
	}
	if userHome == "" {
		return ""
	}
	return filepath.Join(userHome, ".gemini", "antigravity-cli")
}

// AntigravityUserAppDataDir returns the user's Antigravity application data
// directory, honoring ANTIGRAVITY_APP_DATA_DIR and ANTIGRAVITY_HOME before
// falling back to HOME or USERPROFILE, or empty when none are set.
func AntigravityUserAppDataDir(environment map[string]string) string {
	if explicitAppData := EnvLookup(environment, "ANTIGRAVITY_APP_DATA_DIR"); explicitAppData != "" {
		return filepath.Clean(explicitAppData)
	}
	if explicitHome := EnvLookup(environment, "ANTIGRAVITY_HOME"); explicitHome != "" {
		clean := filepath.Clean(explicitHome)
		nested := filepath.Join(clean, ".gemini", "antigravity-cli")
		if info, err := os.Stat(nested); err == nil && info.IsDir() {
			return nested
		}
		return clean
	}
	return defaultAntigravityHostAppDataDir(environment)
}

// AntigravityIsIsolatedHome reports whether environment directs Antigravity to
// an isolated profile directory (via ANTIGRAVITY_APP_DATA_DIR or
// ANTIGRAVITY_HOME) distinct from the user's default host store.
func AntigravityIsIsolatedHome(environment map[string]string) bool {
	if EnvLookup(environment, "ANTIGRAVITY_APP_DATA_DIR") == "" &&
		EnvLookup(environment, "ANTIGRAVITY_HOME") == "" {
		return false
	}
	resolved := AntigravityUserAppDataDir(environment)
	if resolved == "" {
		return false
	}
	defaultHost := defaultAntigravityHostAppDataDir(environment)
	if defaultHost == "" {
		return true
	}
	cleanResolved, errA := filepath.Abs(resolved)
	cleanDefault, errB := filepath.Abs(defaultHost)
	if errA == nil && errB == nil {
		return filepath.Clean(cleanResolved) != filepath.Clean(cleanDefault)
	}
	return filepath.Clean(resolved) != filepath.Clean(defaultHost)
}

// SeedAntigravityAppDataDir ensures appDataDir exists privately and copies any
// present Antigravity seed files from the user's application data directory
// without modifying the user's directory. Isolated profile homes also receive
// cache/antigravity-keyring-unavailable so macOS does not read the shared host
// Keychain.
func SeedAntigravityAppDataDir(appDataDir string, environment map[string]string) error {
	return SeedAntigravityAppDataDirWithOptions(appDataDir, environment, AntigravityRuntimeHomeOptions{})
}

func (options AntigravityRuntimeHomeOptions) matchesConfirmedLogin(legacy, unified []byte) bool {
	if legacy == nil {
		legacy = unified
	}
	id, ok := antigravityFileIdentity(legacy, true)
	return ok && id.AccountKeyHash != "" && id.AccountKeyHash == options.ExpectedAccountKeyHash
}

// SeedAntigravityAppDataDirWithOptions seeds a fresh probe directory using
// the same credential store as the corresponding operation.
func SeedAntigravityAppDataDirWithOptions(appDataDir string, environment map[string]string, options AntigravityRuntimeHomeOptions) error {
	if err := privatefs.EnsureDir(appDataDir); err != nil {
		return err
	}
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		if options.PreserveLogin {
			return ErrAntigravityLoginUnavailable
		}
		return nil
	}
	if sourceInfo, statErr := os.Stat(sourceDir); statErr == nil {
		if targetInfo, targetErr := os.Stat(appDataDir); targetErr == nil && os.SameFile(sourceInfo, targetInfo) {
			return errors.New("Antigravity source resolves to the target app data directory")
		}
	}
	sourceRoot, err := openAntigravitySourceRoot(environment, sourceDir)
	if err != nil {
		return err
	}
	if sourceRoot != nil {
		defer sourceRoot.Close()
		if sourceInfo, statErr := sourceRoot.Stat("."); statErr == nil {
			if targetInfo, targetErr := os.Stat(appDataDir); targetErr == nil && os.SameFile(sourceInfo, targetInfo) {
				return errors.New("Antigravity source resolves to the target app data directory")
			}
		}
	}
	// The first present token is the effective login, as in readAntigravityLoginFromRoot.
	verified := !options.PreserveLogin
	for _, name := range antigravitySeedFiles {
		if options.UseHostKeychain && name != antigravitySettingsFile {
			continue
		}
		data, err := readAntigravitySeedFileFromRoot(sourceRoot, name)
		if err != nil {
			return err
		}
		if data == nil {
			continue
		}
		if !verified {
			if (name != antigravityOAuthTokenFile && name != antigravityUnifiedOAuthTokenFile) || !options.matchesConfirmedLogin(data, nil) {
				return ErrAntigravityLoginUnavailable
			}
			verified = true
		}
		if name == antigravitySettingsFile {
			data = sanitizeAntigravitySettings(data)
		}
		if err := privatefs.WriteFile(filepath.Join(appDataDir, name), data, true); err != nil {
			return wrapRuntimeHomeUnwritable("write Antigravity seed file "+name, err)
		}
	}
	if !verified {
		return ErrAntigravityLoginUnavailable
	}
	keyringMarkerPresent, err := checkAntigravityKeyringUnavailableMarkerInRoot(sourceRoot)
	if err != nil {
		return err
	}
	if keyringMarkerPresent || AntigravityIsIsolatedHome(environment) {
		cacheDir := filepath.Join(appDataDir, antigravityCacheDirName)
		if err := privatefs.EnsureDir(cacheDir); err != nil {
			return wrapRuntimeHomeUnwritable("prepare Antigravity cache directory", err)
		}
		appDataRoot, err := openProjectionRoot(appDataDir)
		if err != nil {
			return wrapRuntimeHomeUnwritable("open Antigravity app data directory", err)
		}
		defer appDataRoot.Close()
		if err := localProjectionDirectory(appDataRoot, antigravityCacheDirName); err != nil {
			return wrapRuntimeHomeUnwritable("verify Antigravity cache directory", err)
		}
		markerRel := filepath.Join(antigravityCacheDirName, AntigravityKeyringUnavailableFile)
		if destInfo, lstatErr := appDataRoot.Lstat(markerRel); lstatErr == nil {
			if destInfo.Mode()&os.ModeSymlink != 0 {
				if err := removeProjectionFile(appDataRoot, markerRel); err != nil {
					return wrapRuntimeHomeUnwritable("remove unsafe Antigravity keyring unavailable symlink", err)
				}
			} else if destInfo.IsDir() {
				return wrapRuntimeHomeUnwritable("write Antigravity keyring unavailable marker", errors.New("Antigravity keyring marker path must not be a directory"))
			}
		} else if !errors.Is(lstatErr, os.ErrNotExist) {
			return wrapRuntimeHomeUnwritable("stat Antigravity keyring unavailable marker", lstatErr)
		}
		if err := replaceProjectionFile(appDataRoot, markerRel, []byte{}); err != nil {
			return wrapRuntimeHomeUnwritable("write Antigravity keyring unavailable marker", err)
		}
	}
	return ensureAntigravityInstallationIDAtDir(appDataDir)
}

// AntigravityCredentialRevision returns a zero-prompt SHA-256 revision
// fingerprint of the active Antigravity credential store for environment. On
// macOS desktop hosts without keyring-unavailable or isolated overrides it
// includes non-secret Keychain metadata (`cdat`, `mdat`, keychain path) via
// `security find-generic-password` without `-w`, falling back to the file store
// (`antigravity-oauth-token`) when Keychain is unavailable or absent (exit 44).
func AntigravityCredentialRevision(environment map[string]string) string {
	_, revision, _ := AntigravityCredentialProbeContext(context.Background(), environment)
	return revision
}

func antigravityCredentialRevision(environment map[string]string, sourceDir string, eligible bool, baseline AntigravityCredentialStorageMode, meta AntigravityKeychainMetadata, status AntigravityKeychainProbeStatus) string {
	sum := sha256.New()
	if eligible {
		switch status {
		case AntigravityKeychainFound:
			_, _ = fmt.Fprintf(sum, "storage\x00%s\x00keychain\x00found\x00%s\n",
				AntigravityStorageKeychain, meta.Fingerprint())
		case AntigravityKeychainNotFound:
			_, _ = fmt.Fprintf(sum, "storage\x00%s\x00keychain\x00not_found\n",
				AntigravityStorageFileStore)
		default:
			_, _ = fmt.Fprintf(sum, "storage\x00%s\x00keychain\x00unavailable\n",
				AntigravityStorageFileStore)
		}
	} else {
		_, _ = fmt.Fprintf(sum, "storage\x00%s\x00keychain\x00skipped\n", baseline)
	}

	writeAntigravityKeyringMarkerHash(sum, environment, sourceDir)
	for _, name := range antigravityOAuthFiles {
		writeAntigravitySeedFileHash(sum, environment, sourceDir, name, name)
	}
	return hex.EncodeToString(sum.Sum(nil))
}

type antigravityConfirmedKeychainSegment struct {
	gen      uint64
	segment  string
	keychain bool
}

var (
	antigravityConfirmedKeychainMu       sync.Mutex
	antigravityConfirmedKeychainSegments map[string]antigravityConfirmedKeychainSegment
)

func resetAntigravityConfirmedKeychainSegments() {
	antigravityConfirmedKeychainMu.Lock()
	antigravityConfirmedKeychainSegments = nil
	antigravityConfirmedKeychainMu.Unlock()
}

func storeAntigravityConfirmedKeychainSegment(sourceDir string, observedGen uint64, segment string, keychain bool) {
	if sourceDir == "" || segment == "" {
		return
	}
	// Reject stale generation writes so an older in-flight observation can
	// never overwrite a newer confirmed identity fallback segment.
	antigravityOrcaCacheMu.Lock()
	defer antigravityOrcaCacheMu.Unlock()
	if observedGen != antigravityOrcaCacheGen {
		return
	}
	antigravityConfirmedKeychainMu.Lock()
	if antigravityConfirmedKeychainSegments == nil || len(antigravityConfirmedKeychainSegments) >= 64 {
		antigravityConfirmedKeychainSegments = make(map[string]antigravityConfirmedKeychainSegment)
	}
	if existing, ok := antigravityConfirmedKeychainSegments[sourceDir]; ok && existing.gen > observedGen {
		antigravityConfirmedKeychainMu.Unlock()
		return
	}
	antigravityConfirmedKeychainSegments[sourceDir] = antigravityConfirmedKeychainSegment{
		gen:     observedGen,
		segment: segment, keychain: keychain,
	}
	antigravityConfirmedKeychainMu.Unlock()
}

func loadAntigravityConfirmedKeychainSegment(sourceDir string) (antigravityConfirmedKeychainSegment, bool) {
	antigravityConfirmedKeychainMu.Lock()
	defer antigravityConfirmedKeychainMu.Unlock()
	entry, ok := antigravityConfirmedKeychainSegments[sourceDir]
	return entry, ok
}

// Return the store along with the hashed observation. In particular, a
// transient lookup failure must reuse both parts of the last confirmation.
func writeAntigravityStableKeychainIdentityHash(
	sum io.Writer, environment map[string]string, sourceDir string, failOnInconclusive bool,
) (keychain, inconclusive bool) {
	gen := currentAntigravityOrcaCacheGen()
	eligible, baseline := AntigravityKeychainEligibility(currentAntigravityGOOS(), environment, sourceDir)
	var segment string
	if !eligible {
		segment = fmt.Sprintf("storage\x00%s\x00keychain\x00skipped\n", baseline)
	} else {
		meta, status, orcaID, orcaStatus, observedGen := probeAntigravityKeychainAndOrcaContextWithGen(context.Background(), environment)
		gen = observedGen
		switch status {
		case AntigravityKeychainFound:
			keychain = true
			segment = fmt.Sprintf("storage\x00%s\x00keychain\x00found\x00%s", AntigravityStorageKeychain, meta.StableIdentityFingerprint())
			switch orcaStatus {
			case antigravityOrcaIdentityFound:
				segment += "\x00orca\x00account\x00" + orcaID.AccountKeyHash
			case antigravityOrcaIdentitySignedOut:
				segment += "\x00orca\x00signed_out"
			case antigravityOrcaIdentityInconclusive:
				inconclusive = true
			}
			segment += "\n"
		case AntigravityKeychainNotFound:
			segment = fmt.Sprintf("storage\x00%s\x00keychain\x00not_found\n", AntigravityStorageFileStore)
		default:
			inconclusive = true
			segment = fmt.Sprintf("storage\x00%s\x00keychain\x00unavailable\n", AntigravityStorageFileStore)
		}
	}
	if !inconclusive {
		storeAntigravityConfirmedKeychainSegment(sourceDir, gen, segment, keychain)
	} else if failOnInconclusive {
		return false, true
	} else if prev, ok := loadAntigravityConfirmedKeychainSegment(sourceDir); ok && (!keychain || prev.keychain) {
		// Unknown account metadata cannot undo positive Keychain presence.
		segment, keychain = prev.segment, prev.keychain
	}
	_, _ = io.WriteString(sum, segment)
	return keychain, inconclusive
}

// AntigravityAccountIdentityFingerprint returns a zero-prompt SHA-256
// fingerprint of the active Antigravity account identity that remains stable
// across routine OAuth access-token refreshes. Unlike
// AntigravityCredentialRevision (which tracks Keychain `mdat` and raw token
// bytes for CAS conflict detection), this fingerprint ignores Keychain `mdat`
// and file-store `access_token`/`expiry` rewrites for the same account while
// still changing on account switches, Keychain logout/relogin (`cdat` or
// absence), and storage mode changes.
func AntigravityAccountIdentityFingerprint(environment map[string]string) string {
	fingerprint, _ := antigravityAccountIdentityFingerprint(environment, false)
	return fingerprint
}

func writeStableTokenHash(sum io.Writer, data []byte, err error) {
	switch {
	case err != nil:
		_, _ = fmt.Fprintf(sum, "%s\x00error\n", antigravityOAuthTokenFile)
	case data == nil:
		_, _ = fmt.Fprintf(sum, "%s\x00absent\n", antigravityOAuthTokenFile)
	default:
		if identity, ok := ParseAntigravityPublicIdentity(data); ok && identity.AccountKeyHash != "" {
			_, _ = fmt.Fprintf(sum, "%s\x00account\x00%s\n", antigravityOAuthTokenFile, identity.AccountKeyHash)
			return
		}
		_, _ = fmt.Fprintf(sum, "%s\x00raw\x00%d:", antigravityOAuthTokenFile, len(data))
		_, _ = sum.Write(data)
		_, _ = sum.Write([]byte{'\n'})
	}
}

func writeAntigravityResidentTokenIdentityHash(sum io.Writer, data []byte, err error) {
	switch {
	case err != nil:
		_, _ = fmt.Fprintf(sum, "%s\x00error\n", antigravityOAuthTokenFile)
	case data == nil:
		_, _ = fmt.Fprintf(sum, "%s\x00absent\n", antigravityOAuthTokenFile)
	default:
		if digest, ok := antigravityTokenSessionDigest(data); ok {
			_, _ = fmt.Fprintf(sum, "%s\x00session\x00%s\n", antigravityOAuthTokenFile, digest)
			return
		}
		_, _ = fmt.Fprintf(sum, "%s\x00raw\x00%d:", antigravityOAuthTokenFile, len(data))
		_, _ = sum.Write(data)
		_, _ = sum.Write([]byte{'\n'})
	}
}

func writeAntigravitySanitizedSettingsHash(sum io.Writer, environment map[string]string, sourceDir string) {
	data, err := readAntigravitySeedFile(environment, sourceDir, antigravitySettingsFile)
	switch {
	case err != nil:
		_, _ = fmt.Fprintf(sum, "%s\x00error\n", antigravitySettingsFile)
	case data == nil:
		_, _ = fmt.Fprintf(sum, "%s\x00absent\n", antigravitySettingsFile)
	default:
		sanitized := sanitizeAntigravitySettings(data)
		_, _ = fmt.Fprintf(sum, "%s\x00present\x00%d:", antigravitySettingsFile, len(sanitized))
		_, _ = sum.Write(sanitized)
		_, _ = sum.Write([]byte{'\n'})
	}
}

// AntigravityAuthFingerprint hashes the active Antigravity resident auth
// identity (macOS Keychain zero-prompt stable metadata, file-store account and
// refresh-token session digest, keyring-unavailable marker, source directory,
// and allowlisted settings) without exposing credential contents. Routine
// OAuth access-token refreshes for the same login (Keychain `mdat` updates or
// file-store `access_token`/`expiry` rewrites with an unchanged refresh token)
// keep the fingerprint stable so warm resident `agy` processes are not
// recycled unnecessarily, while account switches, re-logins, login/logout
// transitions, storage-mode changes, and settings edits still produce a
// distinct fingerprint.
func AntigravityAuthFingerprint(environment map[string]string) string {
	auth, _ := AntigravitySessionFingerprints(environment)
	return auth
}

// AntigravityAuthFingerprintForMode hashes the active Antigravity resident
// auth identity for an explicit credential storage mode. When useHostKeychain
// is true and macOS Keychain is active, host antigravity-oauth-token* files
// are never read; when Keychain metadata reports exit 44 (not found), it
// falls back to file-store hashing. When useHostKeychain is false (custom
// file-mode wrapper or mode-agnostic monitor), host file-store OAuth tokens
// remain tracked.
func AntigravityAuthFingerprintForMode(environment map[string]string, useHostKeychain bool) string {
	auth, _ := AntigravitySessionFingerprintsForMode(environment, useHostKeychain)
	return auth
}

// AntigravitySessionFingerprints derives the launch signature and the
// monitor's account fingerprint from the very same host observation.
func AntigravitySessionFingerprints(environment map[string]string) (string, string) {
	return AntigravitySessionFingerprintsForMode(environment, false)
}

// AntigravitySessionFingerprintsForMode derives the launch signature and the
// account fingerprint for an explicit credential storage mode. When
// useHostKeychain is true and macOS Keychain is active, host
// antigravity-oauth-token* files are never read.
func AntigravitySessionFingerprintsForMode(environment map[string]string, useHostKeychain bool) (string, string) {
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return "", ""
	}
	sum, account := sha256.New(), sha256.New()
	_, _ = fmt.Fprintf(sum, "source\x00%s\n", sourceDir)
	both := io.MultiWriter(sum, account)
	keychain, _ := writeAntigravityStableKeychainIdentityHash(both, environment, sourceDir, false)
	writeAntigravityKeyringMarkerHash(both, environment, sourceDir)
	// When native macOS Keychain mode is selected (useHostKeychain=true) and
	// Keychain is active, never read host antigravity-oauth-token* files.
	// File-mode fallback (keychain=false, e.g. exit 44) and custom file
	// wrappers / mode-agnostic callers (useHostKeychain=false) still track
	// the host file while never letting an unused file alter Keychain cooldowns.
	if !keychain || !useHostKeychain {
		data, err := readAntigravityOAuthTokenSeed(environment, sourceDir)
		if !keychain {
			writeStableTokenHash(account, data, err)
		}
		writeAntigravityResidentTokenIdentityHash(sum, data, err)
	}
	writeAntigravitySanitizedSettingsHash(sum, environment, sourceDir)
	return hex.EncodeToString(sum.Sum(nil)), hex.EncodeToString(account.Sum(nil))
}

func writeAntigravityKeyringMarkerHash(sum io.Writer, environment map[string]string, sourceDir string) {
	present, err := checkAntigravityKeyringUnavailableMarker(environment, sourceDir)
	switch {
	case err != nil:
		_, _ = fmt.Fprintf(sum, "%s\x00error\n", antigravityKeyringMarkerRel)
	case !present:
		_, _ = fmt.Fprintf(sum, "%s\x00absent\n", antigravityKeyringMarkerRel)
	default:
		_, _ = fmt.Fprintf(sum, "%s\x00present\n", antigravityKeyringMarkerRel)
	}
}

func writeAntigravitySeedFileHash(sum io.Writer, environment map[string]string, sourceDir, relPath, label string) {
	data, err := readAntigravitySeedFile(environment, sourceDir, relPath)
	switch {
	case err != nil:
		_, _ = fmt.Fprintf(sum, "%s\x00error\n", label)
	case data == nil:
		_, _ = fmt.Fprintf(sum, "%s\x00absent\n", label)
	default:
		_, _ = fmt.Fprintf(sum, "%s\x00present\x00%d:", label, len(data))
		_, _ = sum.Write(data)
		_, _ = sum.Write([]byte{'\n'})
	}
}

func splitLocalRelSegments(rel string) ([]string, bool) {
	clean := filepath.Clean(rel)
	if clean == "" || !filepath.IsLocal(clean) {
		return nil, false
	}
	if clean == "." {
		return nil, true
	}
	raw := strings.Split(filepath.ToSlash(clean), "/")
	out := make([]string, 0, len(raw))
	for _, seg := range raw {
		if seg == "" || seg == "." || seg == ".." {
			return nil, false
		}
		out = append(out, seg)
	}
	return out, true
}

func antigravityPathCaseInsensitive() bool {
	return runtime.GOOS == "darwin" || runtime.GOOS == "windows"
}

func antigravityPathEqual(a, b string) bool {
	if antigravityPathCaseInsensitive() {
		return strings.EqualFold(a, b)
	}
	return a == b
}

// canonicalizeAntigravitySourcePath resolves path to a cleaned absolute path
// and rewrites macOS top-level OS-managed symlinks (/var -> /private/var,
// /tmp -> /private/tmp, /etc -> /private/etc, /home -> /System/Volumes/Data/home)
// when they actually point to their standard OS targets. All other symlinks
// remain unresolved so ancestor validation rejects them fail-closed.
func canonicalizeAntigravitySourcePath(path string) (string, error) {
	clean := filepath.Clean(path)
	if !filepath.IsAbs(clean) {
		abs, err := filepath.Abs(clean)
		if err != nil {
			return "", fmt.Errorf("resolve Antigravity directory %s: %w", filepath.Base(clean), err)
		}
		clean = filepath.Clean(abs)
	}
	if runtime.GOOS == "darwin" {
		clean = canonicalizeDarwinRootAlias(clean)
	}
	return clean, nil
}

func canonicalizeDarwinRootAlias(cleanAbs string) string {
	aliases := []struct {
		alias  string
		target string
		canon  string
	}{
		{alias: "/var", target: "private/var", canon: "/private/var"},
		{alias: "/tmp", target: "private/tmp", canon: "/private/tmp"},
		{alias: "/etc", target: "private/etc", canon: "/private/etc"},
		{alias: "/home", target: "/System/Volumes/Data/home", canon: "/System/Volumes/Data/home"},
	}
	for _, item := range aliases {
		if len(cleanAbs) < len(item.alias) {
			continue
		}
		prefix := cleanAbs[:len(item.alias)]
		rest := cleanAbs[len(item.alias):]
		if !strings.EqualFold(prefix, item.alias) {
			continue
		}
		if rest != "" && rest[0] != os.PathSeparator {
			continue
		}
		linkTarget, err := os.Readlink(item.alias)
		if err != nil {
			continue
		}
		if linkTarget == item.target || filepath.Clean(linkTarget) == item.canon {
			return item.canon + rest
		}
	}
	return cleanAbs
}

func splitAbsolutePath(absPath string) (string, []string, bool) {
	clean := filepath.Clean(absPath)
	if !filepath.IsAbs(clean) {
		return "", nil, false
	}
	vol := filepath.VolumeName(clean)
	rest := clean[len(vol):]
	if rest == "" || rest[0] != os.PathSeparator {
		return "", nil, false
	}
	volumeRoot := vol + string(os.PathSeparator)
	trimmed := strings.TrimLeft(rest, string(os.PathSeparator))
	if trimmed == "" {
		return volumeRoot, nil, true
	}
	raw := strings.Split(trimmed, string(os.PathSeparator))
	out := make([]string, 0, len(raw))
	for _, seg := range raw {
		if seg == "" || seg == "." || seg == ".." {
			return "", nil, false
		}
		out = append(out, seg)
	}
	return volumeRoot, out, true
}

func relativePathSegments(base, target string) ([]string, bool) {
	baseVol, baseSegs, okBase := splitAbsolutePath(base)
	targetVol, targetSegs, okTarget := splitAbsolutePath(target)
	if !okBase || !okTarget || !antigravityPathEqual(baseVol, targetVol) {
		return nil, false
	}
	if len(targetSegs) < len(baseSegs) {
		return nil, false
	}
	for i := range baseSegs {
		if !antigravityPathEqual(baseSegs[i], targetSegs[i]) {
			return nil, false
		}
	}
	if len(targetSegs) == len(baseSegs) {
		return nil, true
	}
	rel := make([]string, len(targetSegs)-len(baseSegs))
	copy(rel, targetSegs[len(baseSegs):])
	return rel, true
}

func resolveAntigravitySourceAnchor(environment map[string]string, cleanSource string) (string, []string) {
	if normalized, err := canonicalizeAntigravitySourcePath(cleanSource); err == nil {
		cleanSource = normalized
	}
	if environment != nil {
		for _, candidate := range []string{
			EnvLookup(environment, "HOME"),
			EnvLookup(environment, "USERPROFILE"),
			EnvLookup(environment, "ANTIGRAVITY_HOME"),
		} {
			if candidate == "" {
				continue
			}
			cleanBase, err := canonicalizeAntigravitySourcePath(candidate)
			if err != nil {
				continue
			}
			if segs, ok := relativePathSegments(cleanBase, cleanSource); ok {
				return cleanBase, segs
			}
		}
	}
	leaf := filepath.Base(cleanSource)
	parentDir := filepath.Dir(cleanSource)
	parentBase := filepath.Base(parentDir)
	if antigravityPathEqual(leaf, "antigravity-cli") && antigravityPathEqual(parentBase, ".gemini") {
		grandparent := filepath.Dir(parentDir)
		if grandparent != "" && grandparent != cleanSource && grandparent != parentDir {
			return grandparent, []string{parentBase, leaf}
		}
	}
	if volRoot, segs, ok := splitAbsolutePath(cleanSource); ok {
		return volRoot, segs
	}
	return cleanSource, nil
}

func verifyNoAncestorSymlinks(volumeRoot string, segs []string) (bool, error) {
	cur := volumeRoot
	for _, seg := range segs {
		cur = filepath.Join(cur, seg)
		info, err := os.Lstat(cur)
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		if err != nil {
			return false, fmt.Errorf("stat Antigravity directory %s: %w", seg, err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return false, fmt.Errorf("Antigravity directory %s must not be a symlink", seg)
		}
		if info.Mode().Type() != os.ModeDir {
			return false, fmt.Errorf("Antigravity directory %s must be a real directory", seg)
		}
	}
	return true, nil
}

func openPathStepByStep(volumeRoot string, segs []string, fallbackBoundary int) (*os.Root, bool, error) {
	cur, err := os.OpenRoot(volumeRoot)
	if err != nil {
		if fallbackBoundary > 0 && errors.Is(err, os.ErrPermission) {
			return nil, false, nil
		}
		return nil, true, fmt.Errorf("open Antigravity directory %s: %w", volumeRoot, err)
	}
	for i, seg := range segs {
		next, stepErr := openSubdirRootNoSymlink(cur, seg)
		_ = cur.Close()
		if stepErr != nil {
			if i < fallbackBoundary && errors.Is(stepErr, os.ErrPermission) {
				return nil, false, nil
			}
			return nil, true, stepErr
		}
		if next == nil {
			return nil, true, nil
		}
		cur = next
	}
	return cur, true, nil
}

func openRealDirRoot(dir string) (*os.Root, error) {
	lstatInfo, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("stat Antigravity directory %s: %w", filepath.Base(dir), err)
	}
	if lstatInfo.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("Antigravity directory %s must not be a symlink", filepath.Base(dir))
	}
	if lstatInfo.Mode().Type() != os.ModeDir {
		return nil, fmt.Errorf("Antigravity directory %s must be a real directory", filepath.Base(dir))
	}
	root, err := os.OpenRoot(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("open Antigravity directory %s: %w", filepath.Base(dir), err)
	}
	openedInfo, err := root.Stat(".")
	if err != nil {
		_ = root.Close()
		return nil, fmt.Errorf("stat opened Antigravity directory %s: %w", filepath.Base(dir), err)
	}
	if !openedInfo.IsDir() || !os.SameFile(lstatInfo, openedInfo) {
		_ = root.Close()
		return nil, fmt.Errorf("Antigravity directory %s changed during open", filepath.Base(dir))
	}
	return root, nil
}

func openSubdirRootNoSymlink(parent *os.Root, seg string) (*os.Root, error) {
	lstatInfo, err := parent.Lstat(seg)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("stat Antigravity directory %s: %w", seg, err)
	}
	if lstatInfo.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("Antigravity directory %s must not be a symlink", seg)
	}
	if lstatInfo.Mode().Type() != os.ModeDir {
		return nil, fmt.Errorf("Antigravity directory %s must be a real directory", seg)
	}
	child, err := parent.OpenRoot(seg)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("open Antigravity directory %s: %w", seg, err)
	}
	openedInfo, err := child.Stat(".")
	if err != nil {
		_ = child.Close()
		return nil, fmt.Errorf("stat opened Antigravity directory %s: %w", seg, err)
	}
	if !openedInfo.IsDir() || !os.SameFile(lstatInfo, openedInfo) {
		_ = child.Close()
		return nil, fmt.Errorf("Antigravity directory %s changed during open", seg)
	}
	return child, nil
}

func openAntigravitySourceRoot(environment map[string]string, sourceDir string) (*os.Root, error) {
	if sourceDir == "" {
		return nil, nil
	}
	cleanSource, err := canonicalizeAntigravitySourcePath(sourceDir)
	if err != nil {
		return nil, err
	}
	volumeRoot, allSegs, ok := splitAbsolutePath(cleanSource)
	if !ok {
		return nil, fmt.Errorf("Antigravity directory %s has invalid path", filepath.Base(cleanSource))
	}
	exists, err := verifyNoAncestorSymlinks(volumeRoot, allSegs)
	if err != nil || !exists {
		return nil, err
	}
	anchor, relDirs := resolveAntigravitySourceAnchor(environment, cleanSource)
	fallbackBoundary := max(len(allSegs)-len(relDirs), 0)
	if root, handled, walkErr := openPathStepByStep(volumeRoot, allSegs, fallbackBoundary); handled {
		return root, walkErr
	}
	cur, err := openRealDirRoot(anchor)
	if err != nil || cur == nil {
		return nil, err
	}
	for _, seg := range relDirs {
		next, stepErr := openSubdirRootNoSymlink(cur, seg)
		_ = cur.Close()
		if stepErr != nil || next == nil {
			return nil, stepErr
		}
		cur = next
	}
	exists, err = verifyNoAncestorSymlinks(volumeRoot, allSegs)
	if err != nil {
		_ = cur.Close()
		return nil, err
	}
	if !exists {
		_ = cur.Close()
		return nil, nil
	}
	return cur, nil
}

func openAntigravitySeedParentInRoot(root *os.Root, name string) (*os.Root, string, bool, error) {
	if root == nil {
		return nil, "", false, nil
	}
	parts, ok := splitLocalRelSegments(name)
	if !ok || len(parts) == 0 {
		return nil, "", false, fmt.Errorf("Antigravity seed file %s has invalid path", name)
	}
	if len(parts) == 1 {
		return root, parts[0], false, nil
	}
	cur := root
	owned := false
	for _, seg := range parts[:len(parts)-1] {
		next, err := openSubdirRootNoSymlink(cur, seg)
		if owned {
			_ = cur.Close()
		}
		if err != nil || next == nil {
			return nil, "", false, err
		}
		cur = next
		owned = true
	}
	return cur, parts[len(parts)-1], owned, nil
}

func readAntigravityOAuthTokenSeed(environment map[string]string, sourceDir string) ([]byte, error) {
	root, err := openAntigravitySourceRoot(environment, sourceDir)
	if err != nil || root == nil {
		return nil, err
	}
	defer root.Close()
	data, _, err := readAntigravityLoginFromRoot(root)
	return data, err
}

// Keep legacy precedence when both formats exist. A unified-only file login
// must not inherit the host Keychain identity. Never fall through a read error.
func readAntigravityLoginFromRoot(root *os.Root) ([]byte, string, error) {
	data, err := readAntigravitySeedFileFromRoot(root, antigravityOAuthTokenFile)
	if err != nil || data != nil {
		return data, antigravityOAuthTokenFile, err
	}
	data, err = readAntigravitySeedFileFromRoot(root, antigravityUnifiedOAuthTokenFile)
	return data, antigravityUnifiedOAuthTokenFile, err
}

func readAntigravitySeedFile(environment map[string]string, sourceDir, name string) ([]byte, error) {
	if sourceDir == "" {
		return nil, nil
	}
	sourceRoot, err := openAntigravitySourceRoot(environment, sourceDir)
	if err != nil || sourceRoot == nil {
		return nil, err
	}
	defer sourceRoot.Close()
	return readAntigravitySeedFileFromRoot(sourceRoot, name)
}

func readAntigravitySeedFileFromRoot(sourceRoot *os.Root, name string) ([]byte, error) {
	dirRoot, leaf, closeDir, err := openAntigravitySeedParentInRoot(sourceRoot, name)
	if err != nil || dirRoot == nil {
		return nil, err
	}
	if closeDir {
		defer dirRoot.Close()
	}

	lstatInfo, err := dirRoot.Lstat(leaf)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("stat Antigravity seed file %s: %w", name, err)
	}
	if lstatInfo.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("Antigravity seed file %s must not be a symlink", name)
	}
	if !lstatInfo.Mode().IsRegular() {
		return nil, fmt.Errorf("Antigravity seed file %s must be a regular file", name)
	}
	if lstatInfo.Size() > antigravitySeedFileLimit {
		return nil, fmt.Errorf("Antigravity seed file %s exceeds 4 MiB", name)
	}

	file, err := dirRoot.OpenFile(leaf, antigravitySeedReadFlags, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read Antigravity seed file %s: %w", name, err)
	}
	defer file.Close()

	openedInfo, err := file.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat opened Antigravity seed file %s: %w", name, err)
	}
	if !openedInfo.Mode().IsRegular() {
		return nil, fmt.Errorf("Antigravity seed file %s must be a regular file", name)
	}
	if !os.SameFile(lstatInfo, openedInfo) {
		return nil, fmt.Errorf("Antigravity seed file %s changed during open", name)
	}
	if openedInfo.Size() > antigravitySeedFileLimit {
		return nil, fmt.Errorf("Antigravity seed file %s exceeds 4 MiB", name)
	}

	data, err := io.ReadAll(io.LimitReader(file, antigravitySeedFileLimit+1))
	if err != nil {
		return nil, err
	}
	if len(data) > antigravitySeedFileLimit {
		return nil, fmt.Errorf("Antigravity seed file %s exceeds 4 MiB", name)
	}
	if data == nil {
		data = []byte{}
	}
	return data, nil
}

func checkAntigravityKeyringUnavailableMarker(environment map[string]string, sourceDir string) (bool, error) {
	if sourceDir == "" {
		return false, nil
	}
	sourceRoot, err := openAntigravitySourceRoot(environment, sourceDir)
	if err != nil || sourceRoot == nil {
		return false, err
	}
	defer sourceRoot.Close()
	return checkAntigravityKeyringUnavailableMarkerInRoot(sourceRoot)
}

func checkAntigravityKeyringUnavailableMarkerInRoot(sourceRoot *os.Root) (bool, error) {
	dirRoot, leaf, closeDir, err := openAntigravitySeedParentInRoot(sourceRoot, filepath.Join(antigravityCacheDirName, AntigravityKeyringUnavailableFile))
	if err != nil || dirRoot == nil {
		return false, err
	}
	if closeDir {
		defer dirRoot.Close()
	}

	info, err := dirRoot.Lstat(leaf)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("stat Antigravity keyring marker %s: %w", antigravityKeyringMarkerRel, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("Antigravity keyring marker %s must not be a symlink", antigravityKeyringMarkerRel)
	}
	if !info.Mode().IsRegular() {
		return false, fmt.Errorf("Antigravity keyring marker %s must be a regular file", antigravityKeyringMarkerRel)
	}
	return true, nil
}

func antigravityAuthSourceDigest(source []byte) string {
	sum := sha256.New()
	if source == nil {
		_, _ = sum.Write([]byte("absent\x00"))
	} else if digest, ok := antigravityTokenSessionDigest(source); ok {
		_, _ = fmt.Fprintf(sum, "session\x00%s", digest)
	} else {
		_, _ = sum.Write([]byte("present\x00"))
		_, _ = sum.Write(source)
	}
	return hex.EncodeToString(sum.Sum(nil))
}

func antigravityKeychainProjectedSourceDigest(source []byte) string {
	sum := sha256.New()
	if source == nil {
		_, _ = sum.Write([]byte("keychain-absent\x00"))
	} else if digest, ok := antigravityTokenSessionDigest(source); ok {
		_, _ = fmt.Fprintf(sum, "keychain-session\x00%s", digest)
	} else {
		_, _ = sum.Write([]byte("keychain-present\x00"))
		_, _ = sum.Write(source)
	}
	return antigravityKeychainProjectedPrefix + hex.EncodeToString(sum.Sum(nil))
}

// AntigravityRuntimeHomeKeychainProjected reports whether runtimeHome was
// reconciled via active-launch host-Keychain projection (indicated by the
// domain-prefixed `keychain-projected:` source marker).
func AntigravityRuntimeHomeKeychainProjected(runtimeHome string) bool {
	trimmed := strings.TrimSpace(runtimeHome)
	if trimmed == "" {
		return false
	}
	root, err := openRealDirRoot(AntigravityAppDataDir(trimmed))
	if err != nil || root == nil {
		return false
	}
	defer root.Close()
	for _, name := range antigravityOAuthFiles {
		markerName := antigravityLoginMarker("", name)
		info, lstatErr := root.Lstat(markerName)
		if lstatErr != nil || !info.Mode().IsRegular() || info.Size() > 256 {
			continue
		}
		data, readErr := root.ReadFile(markerName)
		if readErr == nil && strings.HasPrefix(strings.TrimSpace(string(data)), antigravityKeychainProjectedPrefix) {
			return true
		}
	}
	return false
}

// ProjectAntigravityKeychainTokenIntoAppDataDir projects the active
// Antigravity macOS Keychain OAuth token (`gemini/antigravity-unified` first,
// falling back to `gemini/antigravity` only on exit 44) into an isolated
// appDataDir during active launch (such as a read_only_sweep). It never reads
// host `antigravity-oauth-token*` files.
func ProjectAntigravityKeychainTokenIntoAppDataDir(
	ctx context.Context,
	appDataDir string,
	environment map[string]string,
) (bool, error) {
	if !shouldProjectAntigravityHostKeychain(environment) {
		return false, nil
	}
	if err := privatefs.EnsureDir(appDataDir); err != nil {
		return false, wrapRuntimeHomeUnwritable("prepare Antigravity app data directory", err)
	}
	appDataRoot, err := openProjectionRoot(appDataDir)
	if err != nil {
		return false, wrapRuntimeHomeUnwritable("open Antigravity app data directory", err)
	}
	defer appDataRoot.Close()

	var tokenSource, unifiedTokenSource, unifiedSessionSource []byte
	launchSecret, secretErr := readAntigravityKeychainSecretForLaunch(ctx)
	switch {
	case errors.Is(secretErr, ErrAntigravityKeychainItemNotFound):
	case secretErr != nil:
		sanitized := sanitizeAntigravityKeychainLaunchError(secretErr)
		if purgeErr := purgeProjectedAntigravityOAuthFiles(appDataRoot, ".", func() error { return nil }); purgeErr != nil {
			return false, fmt.Errorf("%w: %w", sanitized, ErrAntigravityKeychainPurgeFailed)
		}
		return false, sanitized
	default:
		projected, decodeErr := decodeAntigravityKeychainSecretForAccount(launchSecret.Account, launchSecret.Raw)
		if decodeErr != nil {
			if purgeErr := purgeProjectedAntigravityOAuthFiles(appDataRoot, ".", func() error { return nil }); purgeErr != nil {
				return false, fmt.Errorf("%w: %w", ErrAntigravityKeychainSecretMalformed, ErrAntigravityKeychainPurgeFailed)
			}
			return false, ErrAntigravityKeychainSecretMalformed
		}
		if projected.Unified {
			unifiedTokenSource = projected.RawJSON
			unifiedSessionSource = []byte(antigravityUnifiedSessionMarkerValue)
		} else {
			tokenSource = projected.RawJSON
		}
	}
	replace := true
	noopRetire := func() error { return nil }
	if tokenSource == nil && unifiedTokenSource == nil && unifiedSessionSource == nil {
		if err := purgeProjectedAntigravityOAuthFiles(appDataRoot, ".", noopRetire); err != nil {
			return false, err
		}
		return true, nil
	}
	for _, file := range []struct {
		name string
		data []byte
	}{
		{antigravityOAuthTokenFile, tokenSource},
		{antigravityUnifiedOAuthTokenFile, unifiedTokenSource},
		{antigravityUnifiedOAuthSessionFile, unifiedSessionSource},
	} {
		if err := reconcileAntigravityLoginFileWithMode(appDataRoot, ".", file.name, file.data, true, &replace, noopRetire); err != nil {
			if file.data == nil {
				return false, ErrAntigravityKeychainPurgeFailed
			}
			return false, wrapRuntimeHomeUnwritable("project Antigravity Keychain file "+file.name, err)
		}
	}
	return true, nil
}

func sanitizeAntigravityKeychainLaunchError(err error) error {
	if errors.Is(err, ErrAntigravityKeychainSecretMalformed) {
		return ErrAntigravityKeychainSecretMalformed
	}
	return ErrAntigravityKeychainSecretUnavailable
}

func purgeProjectedAntigravityOAuthFiles(homeRoot *os.Root, appDataRel string, retireOnce func() error) error {
	replace := true
	var firstErr error
	for _, name := range antigravityOAuthFiles {
		if err := reconcileAntigravityLoginFileWithMode(homeRoot, appDataRel, name, nil, true, &replace, retireOnce); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if firstErr != nil {
		return ErrAntigravityKeychainPurgeFailed
	}
	return nil
}

func antigravityLoginMarker(dir, name string) string {
	marker := antigravityAuthSourceFile
	if name != antigravityOAuthTokenFile {
		marker += "." + name
	}
	return filepath.Join(dir, marker)
}

func reconcileAntigravityLoginFile(homeRoot *os.Root, appDataRel, name string, source []byte, replace *bool, retireOnce func() error) error {
	return reconcileAntigravityLoginFileWithMode(homeRoot, appDataRel, name, source, false, replace, retireOnce)
}

func reconcileAntigravityLoginFileWithMode(homeRoot *os.Root, appDataRel, name string, source []byte, keychainProjected bool, replace *bool, retireOnce func() error) error {
	fileRel := filepath.Join(appDataRel, name)
	markerRel := antigravityLoginMarker(appDataRel, name)
	sourceDigest := antigravityAuthSourceDigest(source)
	if keychainProjected {
		sourceDigest = antigravityKeychainProjectedSourceDigest(source)
	}
	var previousMarker string
	if markerInfo, err := homeRoot.Lstat(markerRel); err == nil {
		if markerInfo.Mode().IsRegular() && markerInfo.Size() <= 256 {
			if data, readErr := homeRoot.ReadFile(markerRel); readErr == nil {
				previousMarker = strings.TrimSpace(string(data))
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	destInfo, destErr := homeRoot.Lstat(fileRel)
	destExists := destErr == nil
	if destErr != nil && !errors.Is(destErr, os.ErrNotExist) {
		return destErr
	}
	// A child may have written a fallback login after an absent-source
	// marker was recorded. Only file mode may preserve that refresh.
	if previousMarker != "" && previousMarker != sourceDigest {
		*replace = true
	}
	if keychainProjected && source == nil {
		return reconcileAbsentAntigravityLogin(homeRoot, fileRel, markerRel, previousMarker, sourceDigest, destExists, retireOnce)
	}
	if !*replace && previousMarker == sourceDigest && destExists && destInfo.Mode().IsRegular() &&
		(keychainProjected && destInfo.Size() > 0 ||
			!keychainProjected && (name != antigravityOAuthTokenFile || source != nil && (destInfo.Size() > 0 || len(source) == 0))) {
		if runtime.GOOS != "windows" && destInfo.Mode().Perm() != 0o600 {
			if err := homeRoot.Chmod(fileRel, 0o600); err != nil {
				return err
			}
		}
		return nil
	}
	if source == nil {
		return reconcileAbsentAntigravityLogin(homeRoot, fileRel, markerRel, previousMarker, sourceDigest, destExists, retireOnce)
	}
	if err := retireOnce(); err != nil {
		return err
	}
	if err := replaceProjectionFile(homeRoot, fileRel, source); err != nil {
		return err
	}
	return replaceProjectionFile(homeRoot, markerRel, []byte(sourceDigest))
}

func reconcileAbsentAntigravityLogin(homeRoot *os.Root, fileRel, markerRel, previousMarker, sourceDigest string, destExists bool, retireOnce func() error) error {
	// A parked process can still hold the previous login after consuming
	// the file. Retire it before changing the projection or its marker.
	if destExists || (previousMarker != "" && previousMarker != sourceDigest) {
		if err := retireOnce(); err != nil {
			return err
		}
	}
	if destExists {
		if err := removeProjectionFile(homeRoot, fileRel); err != nil {
			return err
		}
	}
	if previousMarker != sourceDigest {
		return replaceProjectionFile(homeRoot, markerRel, []byte(sourceDigest))
	}
	return nil
}

// A wrapper may have written its own legacy token alongside a unified
// projection from an older daemon. Remove only a verified host projection.
// A different hash alone cannot distinguish a switch from richer metadata.
func (options AntigravityRuntimeHomeOptions) retainIndependentLogin(root *os.Root, dir string, retire func() error) (bool, error) {
	login := options.ConfirmedIndependent
	var previous AntigravityPublicIdentity
	for _, name := range []string{antigravityOAuthTokenFile, antigravityUnifiedOAuthTokenFile} {
		data, err := readAntigravitySeedFileFromRoot(root, filepath.Join(dir, name))
		if err != nil {
			return true, err
		}
		if data == nil {
			// No public identity can tie a detached session to the legacy grant.
			if name == antigravityUnifiedOAuthTokenFile {
				if _, err := root.Lstat(filepath.Join(dir, antigravityUnifiedOAuthSessionFile)); !errors.Is(err, os.ErrNotExist) {
					return true, ErrAntigravityLoginUnavailable
				}
			}
			continue
		}
		id, ok := ParseAntigravityPublicIdentity(data)
		if !ok || id.Subject == "" && id.Email == "" {
			return true, ErrAntigravityLoginUnavailable
		}
		if previous.AccountKeyHash == "" {
			previous = id
			if id.AccountKeyHash != login.AccountKeyHash && (id.Subject != "") != login.HasSubject &&
				!AntigravityConfirmedDifferentAccount(id, AntigravityPublicIdentity{Email: options.ConfirmedEmail}) {
				return true, ErrAntigravityLoginUnavailable
			}
			continue
		}
		if previous.AccountKeyHash == id.AccountKeyHash {
			continue
		}
		if !AntigravityConfirmedDifferentAccount(previous, id) || !antigravityProjectedUnified(root, dir, data) {
			return true, ErrAntigravityLoginUnavailable
		}
		if previous.AccountKeyHash == login.AccountKeyHash {
			replace := true
			for _, aux := range []string{antigravityUnifiedOAuthSessionFile, antigravityUnifiedOAuthTokenFile} {
				if err := reconcileAntigravityLoginFile(root, dir, aux, nil, &replace, retire); err != nil {
					return true, err
				}
			}
		}
	}
	return previous.AccountKeyHash == "" || previous.AccountKeyHash == login.AccountKeyHash, nil
}

// Match the complete source record written by the older projection code.
// An absent legacy source distinguishes the child's token from a host seed.
func antigravityProjectedUnified(root *os.Root, dir string, unified []byte) bool {
	session, err := readAntigravitySeedFileFromRoot(root, filepath.Join(dir, antigravityUnifiedOAuthSessionFile))
	if err != nil {
		return false
	}
	for _, file := range []struct {
		name string
		data []byte
	}{
		{antigravityOAuthTokenFile, nil}, {antigravityUnifiedOAuthTokenFile, unified}, {antigravityUnifiedOAuthSessionFile, session},
	} {
		marker, err := readAntigravitySeedFileFromRoot(root, antigravityLoginMarker(dir, file.name))
		if err != nil || string(marker) != antigravityAuthSourceDigest(file.data) {
			return false
		}
	}
	return true
}

func antigravityWrapperOwnsLogin(homeRoot *os.Root, appDataRel, accountKeyHash string) (bool, error) {
	for _, name := range []string{antigravityOAuthTokenFile, antigravityUnifiedOAuthTokenFile} {
		data, err := readAntigravitySeedFileFromRoot(homeRoot, filepath.Join(appDataRel, name))
		if err != nil {
			return false, err
		}
		if data == nil {
			continue
		}
		id, ok := antigravityFileIdentity(data, true)
		if !ok || id.AccountKeyHash != accountKeyHash {
			return false, nil
		}
		// An unchanged copy still follows its source, including on deletion.
		// A Keychain-projected login belongs to the host Keychain, never a wrapper.
		marker, err := readAntigravitySeedFileFromRoot(homeRoot, antigravityLoginMarker(appDataRel, name))
		trimmedMarker := strings.TrimSpace(string(marker))
		if strings.HasPrefix(trimmedMarker, antigravityKeychainProjectedPrefix) {
			return false, err
		}
		return antigravityAuthSourceDigest(data) != trimmedMarker, err
	}
	return false, nil
}

func antigravityTokenDriftedToDifferentAccount(homeRoot *os.Root, tokenRel string, source []byte, expectedAccountKeyHash string) bool {
	sourceIdentity, sourceOK := ParseAntigravityPublicIdentity(source)
	if !sourceOK {
		return false
	}
	destData, err := readAntigravitySeedFileFromRoot(homeRoot, tokenRel)
	if err != nil || len(destData) == 0 {
		return false
	}
	destIdentity, destOK := ParseAntigravityPublicIdentity(destData)
	if !destOK {
		return false
	}
	if !AntigravityConfirmedDifferentAccount(destIdentity, sourceIdentity) {
		return false
	}
	expected := strings.TrimSpace(expectedAccountKeyHash)
	if expected != "" && strings.TrimSpace(destIdentity.AccountKeyHash) == expected {
		return false
	}
	return true
}

func reconcileAntigravitySettings(homeRoot *os.Root, appDataRel string, source []byte, retireOnce func() error) error {
	settingsRel := filepath.Join(appDataRel, antigravitySettingsFile)
	destInfo, destErr := homeRoot.Lstat(settingsRel)
	destExists := false
	if destErr == nil {
		destExists = true
	} else if !errors.Is(destErr, os.ErrNotExist) {
		return destErr
	}

	if source == nil {
		if !destExists {
			return nil
		}
		if err := retireOnce(); err != nil {
			return err
		}
		return removeProjectionFile(homeRoot, settingsRel)
	}

	sanitized := sanitizeAntigravitySettings(source)
	if destExists && destInfo.Mode().IsRegular() && destInfo.Size() == int64(len(sanitized)) {
		if existing, err := homeRoot.ReadFile(settingsRel); err == nil && bytes.Equal(existing, sanitized) {
			return nil
		}
	}
	if err := retireOnce(); err != nil {
		return err
	}
	return replaceProjectionFile(homeRoot, settingsRel, sanitized)
}

func reconcileAntigravityKeyringUnavailable(
	homeRoot *os.Root,
	appDataDir, appDataRel string,
	sourcePresent bool,
	forceUnavailable bool,
	retireOnce func() error,
) error {
	cacheRel := filepath.Join(appDataRel, antigravityCacheDirName)
	markerRel := filepath.Join(cacheRel, AntigravityKeyringUnavailableFile)
	wantPresent := sourcePresent || forceUnavailable

	if !wantPresent {
		cacheInfo, cacheErr := homeRoot.Lstat(cacheRel)
		if errors.Is(cacheErr, os.ErrNotExist) {
			return nil
		}
		if cacheErr != nil {
			return cacheErr
		}
		if cacheInfo.Mode()&os.ModeSymlink != 0 || !cacheInfo.IsDir() {
			return errors.New("Antigravity cache path must be a real directory")
		}
		_, markerErr := homeRoot.Lstat(markerRel)
		if errors.Is(markerErr, os.ErrNotExist) {
			return nil
		}
		if markerErr != nil {
			return markerErr
		}
		if err := retireOnce(); err != nil {
			return err
		}
		return removeProjectionFile(homeRoot, markerRel)
	}

	cacheInfo, cacheErr := homeRoot.Lstat(cacheRel)
	destIsSymlink := false
	switch {
	case cacheErr == nil:
		if cacheInfo.Mode()&os.ModeSymlink != 0 || !cacheInfo.IsDir() {
			return errors.New("Antigravity cache path must be a real directory")
		}
		destInfo, destErr := homeRoot.Lstat(markerRel)
		switch {
		case destErr == nil:
			if destInfo.Mode()&os.ModeSymlink != 0 {
				destIsSymlink = true
			} else if destInfo.IsDir() {
				return errors.New("Antigravity keyring marker path must not be a directory")
			} else if destInfo.Mode().IsRegular() && destInfo.Size() == 0 {
				return nil
			}
		case !errors.Is(destErr, os.ErrNotExist):
			return destErr
		}
	case !errors.Is(cacheErr, os.ErrNotExist):
		return cacheErr
	}
	if err := retireOnce(); err != nil {
		return err
	}
	if err := privatefs.EnsureDir(filepath.Join(appDataDir, antigravityCacheDirName)); err != nil {
		return wrapRuntimeHomeUnwritable("prepare Antigravity cache directory", err)
	}
	if err := localProjectionDirectory(homeRoot, cacheRel); err != nil {
		return err
	}
	if destIsSymlink {
		if err := removeProjectionFile(homeRoot, markerRel); err != nil {
			return err
		}
	}
	return replaceProjectionFile(homeRoot, markerRel, []byte{})
}

func wrapRuntimeHomeUnwritable(action string, err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, ErrRuntimeHomeUnwritable) {
		return err
	}
	if errors.Is(err, os.ErrPermission) {
		return fmt.Errorf("%w: %s: %w", ErrRuntimeHomeUnwritable, action, err)
	}
	return err
}

func newAntigravityInstallationID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", fmt.Errorf("generate Antigravity installation_id: %w", err)
	}
	// RFC 4122 version 4, variant 10xx.
	raw[6] = (raw[6] & 0x0f) | 0x40
	raw[8] = (raw[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		raw[0:4], raw[4:6], raw[6:8], raw[8:10], raw[10:16]), nil
}

// ensureAntigravityInstallationID pre-creates gemini/antigravity-cli/installation_id
// inside the isolated Runtime home before launching `agy acp`. Read-only sweep
// runs execute under a strict OS sandbox where runtimeHome is read-only; if
// installation_id is missing, the Antigravity language server fails with EPERM.
// An existing non-empty regular file is preserved untouched without retiring
// any parked resident.
func ensureAntigravityInstallationID(homeRoot *os.Root, appDataRel string) error {
	rel := filepath.Join(appDataRel, antigravityInstallationIDFile)
	info, err := homeRoot.Lstat(rel)
	switch {
	case err == nil:
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%w: Antigravity %s must be a regular file", ErrRuntimeHomeUnwritable, antigravityInstallationIDFile)
		}
		if info.Size() > 0 {
			return nil
		}
	case !errors.Is(err, os.ErrNotExist):
		return fmt.Errorf("%w: stat Antigravity %s: %w", ErrRuntimeHomeUnwritable, antigravityInstallationIDFile, err)
	}
	id, err := newAntigravityInstallationID()
	if err != nil {
		return fmt.Errorf("%w: %w", ErrRuntimeHomeUnwritable, err)
	}
	if err := replaceProjectionFile(homeRoot, rel, []byte(id)); err != nil {
		return fmt.Errorf("%w: write Antigravity %s: %w", ErrRuntimeHomeUnwritable, antigravityInstallationIDFile, err)
	}
	return nil
}

func ensureAntigravityInstallationIDAtDir(appDataDir string) error {
	target := filepath.Join(appDataDir, antigravityInstallationIDFile)
	info, err := os.Lstat(target)
	switch {
	case err == nil:
		if !info.Mode().IsRegular() {
			return fmt.Errorf("%w: Antigravity %s must be a regular file", ErrRuntimeHomeUnwritable, antigravityInstallationIDFile)
		}
		if info.Size() > 0 {
			return nil
		}
	case !errors.Is(err, os.ErrNotExist):
		return fmt.Errorf("%w: stat Antigravity %s: %w", ErrRuntimeHomeUnwritable, antigravityInstallationIDFile, err)
	}
	id, err := newAntigravityInstallationID()
	if err != nil {
		return fmt.Errorf("%w: %w", ErrRuntimeHomeUnwritable, err)
	}
	if err := privatefs.WriteFile(target, []byte(id), false); err != nil {
		return fmt.Errorf("%w: write Antigravity %s: %w", ErrRuntimeHomeUnwritable, antigravityInstallationIDFile, err)
	}
	return nil
}
