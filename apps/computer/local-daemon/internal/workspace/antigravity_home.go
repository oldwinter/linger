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
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	antigravitySeedFileLimit      = 4 << 20
	antigravityAuthSourceFile     = ".linger-auth-source.sha256"
	antigravityOAuthTokenFile     = "antigravity-oauth-token" //nolint:gosec // filename constant, not a credential
	antigravitySettingsFile       = "settings.json"
	antigravityInstallationIDFile = "installation_id"
	antigravityKeyringMarkerRel   = "cache/" + AntigravityKeyringUnavailableFile

	// FailureCodeRuntimeHomeUnwritable classifies failures where an isolated
	// Runtime home directory or required startup file (such as installation_id)
	// cannot be created or verified due to permissions or unsafe path types.
	FailureCodeRuntimeHomeUnwritable = "runtime_home_unwritable"
)

// ErrRuntimeHomeUnwritable indicates that an isolated Runtime home could not
// be prepared for launch because a required directory or file is unwritable or
// unsafe (for example a symlink or EPERM under sandbox restrictions).
var ErrRuntimeHomeUnwritable = errors.New(FailureCodeRuntimeHomeUnwritable)

var antigravitySeedFiles = []string{
	antigravityOAuthTokenFile,
	antigravitySettingsFile,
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

	tokenSource, err := readAntigravitySeedFile(sourceDir, antigravityOAuthTokenFile)
	if err != nil {
		return nil, err
	}
	settingsSource, err := readAntigravitySeedFile(sourceDir, antigravitySettingsFile)
	if err != nil {
		return nil, err
	}
	keyringMarkerSource, err := readAntigravitySeedFile(sourceDir, filepath.Join(antigravityCacheDirName, AntigravityKeyringUnavailableFile))
	if err != nil {
		return nil, err
	}
	isolatedHome := AntigravityIsIsolatedHome(environment)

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

	if err := reconcileAntigravityToken(homeRoot, appDataRel, tokenSource, retireOnce); err != nil {
		return nil, err
	}
	if err := reconcileAntigravitySettings(homeRoot, appDataRel, settingsSource, retireOnce); err != nil {
		return nil, err
	}
	if err := reconcileAntigravityKeyringUnavailable(homeRoot, appDataDir, appDataRel, keyringMarkerSource, isolatedHome, retireOnce); err != nil {
		return nil, err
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
	if err := privatefs.EnsureDir(appDataDir); err != nil {
		return err
	}
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return nil
	}
	if sourceInfo, statErr := os.Stat(sourceDir); statErr == nil {
		if targetInfo, targetErr := os.Stat(appDataDir); targetErr == nil && os.SameFile(sourceInfo, targetInfo) {
			return errors.New("Antigravity source resolves to the target app data directory")
		}
	}
	for _, name := range antigravitySeedFiles {
		data, err := readAntigravitySeedFile(sourceDir, name)
		if err != nil {
			return err
		}
		if data == nil {
			continue
		}
		if name == antigravitySettingsFile {
			data = sanitizeAntigravitySettings(data)
		}
		if err := privatefs.WriteFile(filepath.Join(appDataDir, name), data, true); err != nil {
			return wrapRuntimeHomeUnwritable("write Antigravity seed file "+name, err)
		}
	}
	keyringMarker, err := readAntigravitySeedFile(sourceDir, filepath.Join(antigravityCacheDirName, AntigravityKeyringUnavailableFile))
	if err != nil {
		return err
	}
	if keyringMarker != nil || AntigravityIsIsolatedHome(environment) {
		cacheDir := filepath.Join(appDataDir, antigravityCacheDirName)
		if err := privatefs.EnsureDir(cacheDir); err != nil {
			return wrapRuntimeHomeUnwritable("prepare Antigravity cache directory", err)
		}
		markerData := keyringMarker
		if markerData == nil {
			markerData = []byte{}
		}
		if err := privatefs.WriteFile(filepath.Join(cacheDir, AntigravityKeyringUnavailableFile), markerData, false); err != nil {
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
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return ""
	}
	sum := sha256.New()
	eligible, baseline := AntigravityKeychainEligibility(currentAntigravityGOOS(), environment, sourceDir)
	if eligible {
		ctx, cancel := context.WithTimeout(context.Background(), antigravityKeychainTimeout)
		meta, status, _ := probeAntigravityKeychainMetadata(ctx)
		cancel()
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

	writeAntigravitySeedFileHash(sum, sourceDir, filepath.Join(antigravityCacheDirName, AntigravityKeyringUnavailableFile), antigravityKeyringMarkerRel)
	writeAntigravitySeedFileHash(sum, sourceDir, antigravityOAuthTokenFile, antigravityOAuthTokenFile)
	return hex.EncodeToString(sum.Sum(nil))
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
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return ""
	}
	sum := sha256.New()
	eligible, baseline := AntigravityKeychainEligibility(currentAntigravityGOOS(), environment, sourceDir)
	if eligible {
		ctx, cancel := context.WithTimeout(context.Background(), antigravityKeychainTimeout)
		meta, status, _ := probeAntigravityKeychainMetadata(ctx)
		cancel()
		switch status {
		case AntigravityKeychainFound:
			_, _ = fmt.Fprintf(sum, "storage\x00%s\x00keychain\x00found\x00%s\n",
				AntigravityStorageKeychain, meta.StableIdentityFingerprint())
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

	writeAntigravitySeedFileHash(sum, sourceDir, filepath.Join(antigravityCacheDirName, AntigravityKeyringUnavailableFile), antigravityKeyringMarkerRel)
	writeAntigravityStableTokenIdentityHash(sum, sourceDir)
	return hex.EncodeToString(sum.Sum(nil))
}

func writeAntigravityStableTokenIdentityHash(sum io.Writer, sourceDir string) {
	data, err := readAntigravitySeedFile(sourceDir, antigravityOAuthTokenFile)
	switch {
	case err != nil:
		_, _ = fmt.Fprintf(sum, "%s\x00error\n", antigravityOAuthTokenFile)
	case data == nil:
		_, _ = fmt.Fprintf(sum, "%s\x00absent\n", antigravityOAuthTokenFile)
	default:
		if summary, parseErr := ParseAntigravityNativeCredential(data); parseErr == nil && summary.AccountKeyHash != "" {
			_, _ = fmt.Fprintf(sum, "%s\x00account\x00%s\n", antigravityOAuthTokenFile, summary.AccountKeyHash)
			return
		}
		_, _ = fmt.Fprintf(sum, "%s\x00raw\x00%d:", antigravityOAuthTokenFile, len(data))
		_, _ = sum.Write(data)
		_, _ = sum.Write([]byte{'\n'})
	}
}

// AntigravityAuthFingerprint hashes the active Antigravity credential revision
// (macOS Keychain zero-prompt metadata plus file-store fallback) and settings
// seed file without exposing credential contents.
func AntigravityAuthFingerprint(environment map[string]string) string {
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return ""
	}
	credRev := AntigravityCredentialRevision(environment)
	sum := sha256.New()
	_, _ = fmt.Fprintf(sum, "cred\x00%s\n", credRev)
	writeAntigravitySeedFileHash(sum, sourceDir, antigravitySettingsFile, antigravitySettingsFile)
	return hex.EncodeToString(sum.Sum(nil))
}

func writeAntigravitySeedFileHash(sum io.Writer, sourceDir, relPath, label string) {
	data, err := readAntigravitySeedFile(sourceDir, relPath)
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

func readAntigravitySeedFile(sourceDir, name string) ([]byte, error) {
	if sourceDir == "" {
		return nil, nil
	}
	path := filepath.Join(sourceDir, name)
	statInfo, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("stat Antigravity seed file %s: %w", name, err)
	}
	if !statInfo.Mode().IsRegular() {
		return nil, fmt.Errorf("Antigravity seed file %s must be a regular file", name)
	}
	if statInfo.Size() > antigravitySeedFileLimit {
		return nil, fmt.Errorf("Antigravity seed file %s exceeds 4 MiB", name)
	}
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read Antigravity seed file %s: %w", name, err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("Antigravity seed file %s must be a regular file", name)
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

func antigravityAuthSourceDigest(source []byte) string {
	sum := sha256.New()
	if source == nil {
		_, _ = sum.Write([]byte("absent\x00"))
	} else {
		_, _ = sum.Write([]byte("present\x00"))
		_, _ = sum.Write(source)
	}
	return hex.EncodeToString(sum.Sum(nil))
}

func reconcileAntigravityToken(homeRoot *os.Root, appDataRel string, source []byte, retireOnce func() error) error {
	tokenRel := filepath.Join(appDataRel, antigravityOAuthTokenFile)
	markerRel := filepath.Join(appDataRel, antigravityAuthSourceFile)
	sourceDigest := antigravityAuthSourceDigest(source)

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

	destInfo, destErr := homeRoot.Lstat(tokenRel)
	destExists := false
	if destErr == nil {
		destExists = true
	} else if !errors.Is(destErr, os.ErrNotExist) {
		return destErr
	}

	if source == nil {
		if !destExists && previousMarker == sourceDigest {
			return nil
		}
		if destExists {
			if err := retireOnce(); err != nil {
				return err
			}
			if err := removeProjectionFile(homeRoot, tokenRel); err != nil {
				return err
			}
		}
		if previousMarker != sourceDigest {
			if err := replaceProjectionFile(homeRoot, markerRel, []byte(sourceDigest)); err != nil {
				return err
			}
		}
		return nil
	}

	// Keep the isolated token untouched when the user source digest matches so
	// native OAuth refreshes survive and parked residents stay warm.
	if previousMarker == sourceDigest && destExists && destInfo.Mode().IsRegular() && (destInfo.Size() > 0 || len(source) == 0) {
		return nil
	}
	if err := retireOnce(); err != nil {
		return err
	}
	if err := replaceProjectionFile(homeRoot, tokenRel, source); err != nil {
		return err
	}
	return replaceProjectionFile(homeRoot, markerRel, []byte(sourceDigest))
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
	source []byte,
	forceUnavailable bool,
	retireOnce func() error,
) error {
	cacheRel := filepath.Join(appDataRel, antigravityCacheDirName)
	markerRel := filepath.Join(cacheRel, AntigravityKeyringUnavailableFile)
	wantPresent := source != nil || forceUnavailable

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

	wantData := source
	if wantData == nil {
		wantData = []byte{}
	}
	cacheInfo, cacheErr := homeRoot.Lstat(cacheRel)
	switch {
	case cacheErr == nil:
		if cacheInfo.Mode()&os.ModeSymlink != 0 || !cacheInfo.IsDir() {
			return errors.New("Antigravity cache path must be a real directory")
		}
		destInfo, destErr := homeRoot.Lstat(markerRel)
		if destErr == nil && destInfo.Mode().IsRegular() && destInfo.Size() == int64(len(wantData)) {
			if existing, err := homeRoot.ReadFile(markerRel); err == nil && bytes.Equal(existing, wantData) {
				return nil
			}
		} else if destErr != nil && !errors.Is(destErr, os.ErrNotExist) {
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
	return replaceProjectionFile(homeRoot, markerRel, wantData)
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
