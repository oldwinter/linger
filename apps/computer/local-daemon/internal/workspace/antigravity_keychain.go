package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	// AntigravityKeychainService is the macOS Keychain service name that agy
	// uses to store its native OAuth credentials.
	AntigravityKeychainService = "gemini"
	// AntigravityKeychainAccount is the macOS Keychain account name that agy
	// uses to store its native OAuth credentials.
	AntigravityKeychainAccount = "antigravity"
	// AntigravityKeyringUnavailableFile is the file name inside the Antigravity
	// app data cache directory that tells agy to skip OS Keychain access and use
	// the file-backed OAuth token store instead.
	AntigravityKeyringUnavailableFile = "antigravity-keyring-unavailable"

	antigravityCacheDirName        = "cache"
	antigravityKeychainTimeout     = 5 * time.Second
	antigravityKeychainNotFoundErr = 44
)

// AntigravityCredentialStorageMode identifies which credential backing store is
// active for an Antigravity environment.
type AntigravityCredentialStorageMode string

// Active Antigravity credential storage modes.
const (
	AntigravityStorageOrca          AntigravityCredentialStorageMode = "orca"
	AntigravityStorageKeychain      AntigravityCredentialStorageMode = "keychain"
	AntigravityStorageAPIKey        AntigravityCredentialStorageMode = "api_key"
	AntigravityStorageSecretService AntigravityCredentialStorageMode = "secret_service"
	AntigravityStorageFileStore     AntigravityCredentialStorageMode = "file_store"
	AntigravityStorageIsolatedHome  AntigravityCredentialStorageMode = "isolated_home"
)

// UsesFileWrapper reports whether discovery selected a file-backed wrapper
// before any API-key fallback. A native replacement must not get its files.
func (source AntigravityCredentialStorageMode) UsesFileWrapper(fileRetry bool, path, override string) bool {
	return (source == AntigravityStorageFileStore || source == AntigravityStorageAPIKey && fileRetry) &&
		IsCustomAntigravityWrapperPath(path, override)
}

// AntigravityKeychainProbeStatus classifies the outcome of a zero-prompt macOS
// Keychain metadata lookup.
type AntigravityKeychainProbeStatus string

// Keychain metadata probe statuses.
const (
	AntigravityKeychainFound       AntigravityKeychainProbeStatus = "found"
	AntigravityKeychainNotFound    AntigravityKeychainProbeStatus = "not_found"
	AntigravityKeychainUnavailable AntigravityKeychainProbeStatus = "unavailable"
)

// AntigravityKeychainMetadata holds the non-secret attributes parsed from
// `security find-generic-password -s gemini -a antigravity` (without -w/-g).
type AntigravityKeychainMetadata struct {
	KeychainPath string
	Version      string
	Class        string
	Service      string
	Account      string
	CreatedAt    string
	ModifiedAt   string
	rawDigest    string
}

// Fingerprint computes a stable SHA-256 hex digest over the non-secret Keychain
// metadata fields so credential creation, updates, or keychain changes are
// detected without ever reading secret data.
func (m AntigravityKeychainMetadata) Fingerprint() string {
	sum := sha256.New()
	if m.KeychainPath == "" && m.Version == "" && m.Class == "" &&
		m.Service == "" && m.Account == "" && m.CreatedAt == "" && m.ModifiedAt == "" {
		if m.rawDigest == "" {
			return ""
		}
		_, _ = fmt.Fprintf(sum, "raw\x00%s\n", m.rawDigest)
		return hex.EncodeToString(sum.Sum(nil))
	}
	_, _ = fmt.Fprintf(
		sum,
		"keychain=%s\x00version=%s\x00class=%s\x00service=%s\x00account=%s\x00cdat=%s\x00mdat=%s\n",
		m.KeychainPath,
		m.Version,
		m.Class,
		m.Service,
		m.Account,
		m.CreatedAt,
		m.ModifiedAt,
	)
	return hex.EncodeToString(sum.Sum(nil))
}

// StableIdentityFingerprint computes a SHA-256 hex digest over Keychain
// attributes that stay constant across routine OAuth access-token refreshes
// (excluding `mdat`, which macOS Keychain updates on every token refresh).
// Item creation/recreation (`cdat`), keychain path, service, and account
// changes still produce a distinct fingerprint.
func (m AntigravityKeychainMetadata) StableIdentityFingerprint() string {
	sum := sha256.New()
	if m.KeychainPath == "" && m.Version == "" && m.Class == "" &&
		m.Service == "" && m.Account == "" && m.CreatedAt == "" {
		if m.rawDigest == "" {
			return ""
		}
		_, _ = fmt.Fprintf(sum, "raw\x00%s\n", m.rawDigest)
		return hex.EncodeToString(sum.Sum(nil))
	}
	_, _ = fmt.Fprintf(
		sum,
		"keychain=%s\x00version=%s\x00class=%s\x00service=%s\x00account=%s\x00cdat=%s\n",
		m.KeychainPath,
		m.Version,
		m.Class,
		m.Service,
		m.Account,
		m.CreatedAt,
	)
	return hex.EncodeToString(sum.Sum(nil))
}

// ParseAntigravityKeychainMetadata extracts non-secret item metadata (keychain
// path, version, class, service, account, cdat, mdat) from the stdout of
// `security find-generic-password` invoked without -w or -g.
func ParseAntigravityKeychainMetadata(raw string) AntigravityKeychainMetadata {
	var meta AntigravityKeychainMetadata
	trimmedAll := strings.TrimSpace(raw)
	if trimmedAll != "" {
		digest := sha256.Sum256([]byte(trimmedAll))
		meta.rawDigest = hex.EncodeToString(digest[:])
	}
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		switch {
		case strings.HasPrefix(trimmed, "keychain:"):
			meta.KeychainPath = parseKeychainScalarValue(strings.TrimPrefix(trimmed, "keychain:"))
		case strings.HasPrefix(trimmed, "version:"):
			meta.Version = parseKeychainScalarValue(strings.TrimPrefix(trimmed, "version:"))
		case strings.HasPrefix(trimmed, "class:"):
			meta.Class = parseKeychainScalarValue(strings.TrimPrefix(trimmed, "class:"))
		case strings.HasPrefix(trimmed, `"acct"`):
			meta.Account = parseKeychainAttributeValue(trimmed)
		case strings.HasPrefix(trimmed, `"svce"`):
			meta.Service = parseKeychainAttributeValue(trimmed)
		case strings.HasPrefix(trimmed, `"cdat"`):
			meta.CreatedAt = parseKeychainTimedateValue(trimmed)
		case strings.HasPrefix(trimmed, `"mdat"`):
			meta.ModifiedAt = parseKeychainTimedateValue(trimmed)
		}
	}
	return meta
}

func parseKeychainScalarValue(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "<NULL>" {
		return ""
	}
	if unquoted, err := strconv.Unquote(trimmed); err == nil {
		return strings.TrimRight(unquoted, "\x00")
	}
	return strings.Trim(trimmed, `"`)
}

func parseKeychainAttributeValue(line string) string {
	_, rhs, ok := strings.Cut(line, "=")
	if !ok {
		return ""
	}
	rhs = strings.TrimSpace(rhs)
	if rhs == "" || rhs == "<NULL>" {
		return ""
	}
	// macOS `security` may print `0x...  "decoded"` when a value has non-ASCII
	// or trailing NUL bytes; prefer the quoted form when present.
	if idx := strings.IndexByte(rhs, '"'); idx >= 0 {
		quoted := strings.TrimSpace(rhs[idx:])
		if unquoted, err := unquoteKeychainDisplayString(quoted); err == nil {
			return unquoted
		}
	}
	return parseKeychainScalarValue(rhs)
}

func parseKeychainTimedateValue(line string) string {
	_, rhs, ok := strings.Cut(line, "=")
	if !ok {
		return ""
	}
	rhs = strings.TrimSpace(rhs)
	if rhs == "" || rhs == "<NULL>" {
		return ""
	}
	if idx := strings.IndexByte(rhs, '"'); idx >= 0 {
		quoted := strings.TrimSpace(rhs[idx:])
		if unquoted, err := unquoteKeychainDisplayString(quoted); err == nil && unquoted != "" {
			return unquoted
		}
	}
	// Fall back to decoding a 0x-prefixed hex timedate (for example
	// 0x32303236313230383139323530305A00 -> 20261208192500Z).
	if strings.HasPrefix(rhs, "0x") || strings.HasPrefix(rhs, "0X") {
		hexPart := rhs[2:]
		if space := strings.IndexAny(hexPart, " \t"); space >= 0 {
			hexPart = hexPart[:space]
		}
		if len(hexPart) > 0 && len(hexPart)%2 == 0 {
			if decoded, err := hex.DecodeString(hexPart); err == nil {
				cleaned := strings.TrimRight(string(decoded), "\x00")
				if utf8.ValidString(cleaned) && cleaned != "" {
					return cleaned
				}
			}
		}
	}
	return rhs
}

// unquoteKeychainDisplayString parses macOS `security` double-quoted attribute
// display strings such as `"20261208192500Z\000"`, stripping trailing NULs.
func unquoteKeychainDisplayString(quoted string) (string, error) {
	if len(quoted) < 2 || quoted[0] != '"' || quoted[len(quoted)-1] != '"' {
		return "", fmt.Errorf("not a quoted keychain display string")
	}
	if unquoted, err := strconv.Unquote(quoted); err == nil {
		return strings.TrimRight(unquoted, "\x00"), nil
	}
	inner := quoted[1 : len(quoted)-1]
	inner = strings.TrimSuffix(inner, `\000`)
	return strings.TrimRight(inner, "\x00"), nil
}

// antigravityKeychainHooks allows deterministic, race-safe test overrides of
// platform zero-prompt Keychain metadata probes and container checks.
var (
	antigravityKeychainHooksMu    sync.RWMutex
	antigravityGOOS               = func() string { return runtime.GOOS }
	antigravityKeychainMetaFn     = probeAntigravityKeychainMetadataPlatform
	antigravityKeychainMetaHooked bool
	antigravityContainerCheckFn   = detectContainerMarkerFiles
)

func isAntigravityKeychainMetaHooked() bool {
	antigravityKeychainHooksMu.RLock()
	hooked := antigravityKeychainMetaHooked
	antigravityKeychainHooksMu.RUnlock()
	return hooked
}

func currentAntigravityGOOS() string {
	antigravityKeychainHooksMu.RLock()
	fn := antigravityGOOS
	antigravityKeychainHooksMu.RUnlock()
	if fn == nil {
		return runtime.GOOS
	}
	return fn()
}

func hasContainerMarkers() bool {
	antigravityKeychainHooksMu.RLock()
	fn := antigravityContainerCheckFn
	antigravityKeychainHooksMu.RUnlock()
	if fn == nil {
		return false
	}
	return fn()
}

func detectContainerMarkerFiles() bool {
	for _, marker := range []string{"/.dockerenv", "/run/.containerenv"} {
		if _, err := os.Stat(marker); err == nil {
			return true
		}
	}
	return false
}

func probeAntigravityKeychainWithTimeout(parent context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
	ctx, cancel := context.WithTimeout(parent, antigravityKeychainTimeout)
	defer cancel()
	return probeAntigravityKeychainMetadata(ctx)
}

func probeAntigravityKeychainMetadata(ctx context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
	antigravityKeychainHooksMu.RLock()
	fn := antigravityKeychainMetaFn
	antigravityKeychainHooksMu.RUnlock()
	if fn == nil {
		return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, nil
	}
	return fn(ctx)
}

func antigravityKeyringUnavailableExists(environment map[string]string, appDataDir string) bool {
	present, err := checkAntigravityKeyringUnavailableMarker(environment, appDataDir)
	return err == nil && present
}

func isAntigravityHeadlessOrContainerEnv(environment map[string]string) bool {
	if EnvLookup(environment, "SSH_CONNECTION") != "" ||
		EnvLookup(environment, "SSH_CLIENT") != "" ||
		EnvLookup(environment, "SSH_TTY") != "" {
		return true
	}
	if EnvLookup(environment, "WSL_DISTRO_NAME") != "" ||
		EnvLookup(environment, "WSL_INTEROP") != "" {
		return true
	}
	if strings.TrimSpace(environment["container"]) != "" {
		return true
	}
	return hasContainerMarkers()
}

func isAntigravityFileTokenStorageForced(environment map[string]string) bool {
	switch strings.ToLower(strings.TrimSpace(EnvLookup(environment, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

// AntigravityKeychainEligibility reports whether agy should use macOS Keychain
// for environment and appDataDir, and returns the baseline storage mode before
// probing Keychain item existence (exit 44 falls back to file_store).
func AntigravityKeychainEligibility(
	goos string,
	environment map[string]string,
	appDataDir string,
) (eligible bool, baselineMode AntigravityCredentialStorageMode) {
	if AntigravityIsIsolatedHome(environment) {
		return false, AntigravityStorageIsolatedHome
	}
	if goos != "darwin" {
		return false, AntigravityStorageFileStore
	}
	if isAntigravityFileTokenStorageForced(environment) {
		return false, AntigravityStorageFileStore
	}
	if antigravityKeyringUnavailableExists(environment, appDataDir) {
		return false, AntigravityStorageFileStore
	}
	if isAntigravityHeadlessOrContainerEnv(environment) {
		return false, AntigravityStorageFileStore
	}
	return true, AntigravityStorageKeychain
}

// AntigravityKeychainLoginDBPath returns the default macOS login Keychain
// database path when macOS Keychain storage is eligible for environment, or ""
// otherwise. Callers may stat this path to detect in-place Keychain updates
// without accessing secrets or spawning subprocesses on idle ticks.
func AntigravityKeychainLoginDBPath(environment map[string]string) string {
	appDataDir := AntigravityUserAppDataDir(environment)
	eligible, _ := AntigravityKeychainEligibility(currentAntigravityGOOS(), environment, appDataDir)
	if !eligible {
		return ""
	}
	home := strings.TrimSpace(EnvLookup(environment, "HOME"))
	if home == "" {
		return ""
	}
	return filepath.Join(home, "Library", "Keychains", "login.keychain-db")
}

// AntigravityStorageMode resolves the active Antigravity credential storage
// mode (`keychain`, `file_store`, or `isolated_home`) using a zero-prompt
// Keychain metadata check on macOS when eligible.
func AntigravityStorageMode(environment map[string]string) AntigravityCredentialStorageMode {
	mode, _, _ := AntigravityCredentialProbe(environment)
	return mode
}

// AntigravityCredentialProbe performs a strictly zero-prompt check of the
// active Antigravity credential store for environment, returning the storage
// mode, revision fingerprint, and whether a credential item currently exists.
func AntigravityCredentialProbe(environment map[string]string) (AntigravityCredentialStorageMode, string, bool) {
	return AntigravityCredentialProbeContext(context.Background(), environment)
}

// AntigravityCredentialProbeContext derives mode, revision and presence from
// one bounded metadata observation. Cancellation never starts a fallback probe.
func AntigravityCredentialProbeContext(ctx context.Context, environment map[string]string) (AntigravityCredentialStorageMode, string, bool) {
	if ctx.Err() != nil {
		return "", "", false
	}
	appDataDir := AntigravityUserAppDataDir(environment)
	eligible, mode := AntigravityKeychainEligibility(currentAntigravityGOOS(), environment, appDataDir)
	if appDataDir == "" {
		return mode, "", false
	}
	var meta AntigravityKeychainMetadata
	var status AntigravityKeychainProbeStatus
	if eligible {
		meta, status, _ = probeAntigravityKeychainWithTimeout(ctx)
		if ctx.Err() != nil {
			return "", "", false
		}
		mode = AntigravityStorageFileStore
	}
	revision := antigravityCredentialRevision(environment, appDataDir, eligible, mode, meta, status)
	if eligible && status == AntigravityKeychainFound {
		return AntigravityStorageKeychain, revision, true
	}
	if ctx.Err() != nil {
		return "", "", false
	}
	fileData, fileErr := readAntigravityOAuthTokenSeed(environment, appDataDir)
	return mode, revision, fileErr == nil && len(bytes.TrimSpace(fileData)) > 0
}
