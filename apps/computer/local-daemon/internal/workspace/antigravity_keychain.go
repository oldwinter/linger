package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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
	AntigravityStorageKeychain      AntigravityCredentialStorageMode = "keychain"
	AntigravityStorageSecretService AntigravityCredentialStorageMode = "secret_service"
	AntigravityStorageFileStore     AntigravityCredentialStorageMode = "file_store"
	AntigravityStorageIsolatedHome  AntigravityCredentialStorageMode = "isolated_home"
)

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

// DecodeAntigravityKeychainSecret normalizes stdout from
// `security find-generic-password -w`. On macOS, `security -w` emits raw text
// for single-line ASCII secrets and lowercase hex when the stored secret
// contains newlines, control bytes, or non-ASCII UTF-8 characters.
func DecodeAntigravityKeychainSecret(raw []byte) []byte {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	if trimmed[0] == '{' || trimmed[0] == '[' {
		return append([]byte(nil), trimmed...)
	}
	candidate := trimmed
	if bytes.HasPrefix(candidate, []byte("0x")) || bytes.HasPrefix(candidate, []byte("0X")) {
		candidate = candidate[2:]
	}
	if len(candidate) >= 2 && len(candidate)%2 == 0 && isAllHexBytes(candidate) {
		decoded := make([]byte, hex.DecodedLen(len(candidate)))
		if _, err := hex.Decode(decoded, candidate); err == nil && utf8.Valid(decoded) {
			trimmedDecoded := bytes.TrimSpace(decoded)
			if json.Valid(trimmedDecoded) ||
				bytes.HasPrefix(trimmedDecoded, []byte("{")) ||
				bytes.ContainsAny(decoded, "\n\r") ||
				containsNonASCII(decoded) {
				return append([]byte(nil), decoded...)
			}
		}
	}
	return append([]byte(nil), trimmed...)
}

func isAllHexBytes(data []byte) bool {
	for _, b := range data {
		if !((b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')) {
			return false
		}
	}
	return true
}

func containsNonASCII(data []byte) bool {
	for _, b := range data {
		if b >= 0x80 {
			return true
		}
	}
	return false
}

// antigravityKeychainHooks allows deterministic, race-safe test overrides of
// platform Keychain and container checks.
var (
	antigravityKeychainHooksMu  sync.RWMutex
	antigravityGOOS             = func() string { return runtime.GOOS }
	antigravityKeychainMetaFn   = probeAntigravityKeychainMetadataPlatform
	antigravityKeychainReadFn   = readAntigravityKeychainSecretPlatform
	antigravityKeychainWriteFn  = writeAntigravityKeychainSecretPlatform
	antigravityKeychainDeleteFn = deleteAntigravityKeychainSecretPlatform
	antigravityContainerCheckFn = detectContainerMarkerFiles
)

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

func probeAntigravityKeychainMetadata(ctx context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
	antigravityKeychainHooksMu.RLock()
	fn := antigravityKeychainMetaFn
	antigravityKeychainHooksMu.RUnlock()
	if fn == nil {
		return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, nil
	}
	return fn(ctx)
}

func readAntigravityKeychainSecret(ctx context.Context) ([]byte, bool, error) {
	antigravityKeychainHooksMu.RLock()
	fn := antigravityKeychainReadFn
	antigravityKeychainHooksMu.RUnlock()
	if fn == nil {
		return nil, false, fmt.Errorf("antigravity keychain backend is unavailable on this platform")
	}
	return fn(ctx)
}

func writeAntigravityKeychainSecret(ctx context.Context, payload []byte) error {
	antigravityKeychainHooksMu.RLock()
	fn := antigravityKeychainWriteFn
	antigravityKeychainHooksMu.RUnlock()
	if fn == nil {
		return fmt.Errorf("antigravity keychain backend is unavailable on this platform")
	}
	return fn(ctx, payload)
}

func deleteAntigravityKeychainSecret(ctx context.Context) error {
	antigravityKeychainHooksMu.RLock()
	fn := antigravityKeychainDeleteFn
	antigravityKeychainHooksMu.RUnlock()
	if fn == nil {
		return fmt.Errorf("antigravity keychain backend is unavailable on this platform")
	}
	return fn(ctx)
}

func antigravityKeyringUnavailablePath(appDataDir string) string {
	if appDataDir == "" {
		return ""
	}
	return filepath.Join(appDataDir, antigravityCacheDirName, AntigravityKeyringUnavailableFile)
}

func antigravityKeyringUnavailableExists(appDataDir string) bool {
	markerPath := antigravityKeyringUnavailablePath(appDataDir)
	if markerPath == "" {
		return false
	}
	info, err := os.Stat(markerPath)
	return err == nil && info.Mode().IsRegular()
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
	if antigravityKeyringUnavailableExists(appDataDir) {
		return false, AntigravityStorageFileStore
	}
	if isAntigravityHeadlessOrContainerEnv(environment) {
		return false, AntigravityStorageFileStore
	}
	return true, AntigravityStorageKeychain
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
	appDataDir := AntigravityUserAppDataDir(environment)
	eligible, baseline := AntigravityKeychainEligibility(currentAntigravityGOOS(), environment, appDataDir)
	revision := AntigravityCredentialRevision(environment)
	if eligible {
		ctx, cancel := context.WithTimeout(context.Background(), antigravityKeychainTimeout)
		_, status, _ := probeAntigravityKeychainMetadata(ctx)
		cancel()
		if status == AntigravityKeychainFound {
			return AntigravityStorageKeychain, revision, true
		}
		fileData, fileErr := readAntigravitySeedFile(appDataDir, antigravityOAuthTokenFile)
		return AntigravityStorageFileStore, revision, fileErr == nil && len(bytes.TrimSpace(fileData)) > 0
	}
	fileData, fileErr := readAntigravitySeedFile(appDataDir, antigravityOAuthTokenFile)
	return baseline, revision, fileErr == nil && len(bytes.TrimSpace(fileData)) > 0
}
