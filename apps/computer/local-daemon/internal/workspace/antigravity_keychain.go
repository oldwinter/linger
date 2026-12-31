package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	// AntigravityUnifiedKeychainAccount is the macOS Keychain account name that
	// agy uses for unified OAuth credentials.
	AntigravityUnifiedKeychainAccount = "antigravity-unified"
	// AntigravityKeychainAccount is the legacy macOS Keychain account name that
	// agy uses for native OAuth credentials.
	AntigravityKeychainAccount = "antigravity"
	// AntigravityKeyringUnavailableFile is the file name inside the Antigravity
	// app data cache directory that tells agy to skip OS Keychain access and use
	// the file-backed OAuth token store instead.
	AntigravityKeyringUnavailableFile = "antigravity-keyring-unavailable"

	antigravityCacheDirName              = "cache"
	antigravityKeychainTimeout           = 5 * time.Second
	antigravityKeychainNotFoundErr       = 44
	antigravityGoKeyringBase64Prefix     = "go-keyring-base64:"
	antigravityKeychainProjectedPrefix   = "keychain-projected:"
	antigravityUnifiedSessionMarkerValue = "1"
)

// antigravityKeychainAccounts defines the macOS Keychain lookup priority:
// unified OAuth first, falling back to legacy only on item-not-found (exit 44).
var antigravityKeychainAccounts = [...]string{
	AntigravityUnifiedKeychainAccount,
	AntigravityKeychainAccount,
}

func antigravityKeychainMetadataArgsForAccount(account string) []string {
	// Strictly omit -w and -g so macOS Keychain never triggers an interactive
	// access prompt when polling credential revision metadata.
	return []string{
		"find-generic-password",
		"-s", AntigravityKeychainService,
		"-a", account,
	}
}

func antigravityKeychainLaunchSecretArgsForAccount(account string) []string {
	return []string{
		"find-generic-password",
		"-s", AntigravityKeychainService,
		"-a", account,
		"-w",
	}
}

// AntigravityKeychainProjectedDigestPrefix marks `.linger-auth-source.sha256*`
// markers that were projected from the host macOS Keychain during active launch.
const AntigravityKeychainProjectedDigestPrefix = antigravityKeychainProjectedPrefix

var (
	// ErrAntigravityKeychainItemNotFound indicates that the host macOS Keychain
	// does not contain an Antigravity OAuth item (security exit code 44).
	ErrAntigravityKeychainItemNotFound = errors.New("Antigravity macOS Keychain item not found")
	// ErrAntigravityKeychainSecretUnavailable indicates a non-44 macOS Keychain
	// read failure (locked keychain, timeout, denied ACL, or invalid payload).
	ErrAntigravityKeychainSecretUnavailable = errors.New("Antigravity macOS Keychain credential could not be accessed")
	// ErrAntigravityKeychainSecretMalformed indicates that the decoded macOS
	// Keychain payload was empty or failed Antigravity OAuth JSON validation.
	ErrAntigravityKeychainSecretMalformed = fmt.Errorf("%w: invalid OAuth payload", ErrAntigravityKeychainSecretUnavailable)
	// ErrAntigravityKeychainPurgeFailed indicates that stale projected
	// Antigravity OAuth files could not be cleanly removed from the isolated
	// Runtime home.
	ErrAntigravityKeychainPurgeFailed = errors.New("Antigravity projected OAuth credential cleanup failed")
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

// UsesFileWrapper requires an authenticated file session. A failed retry
// alone cannot authorize projecting a grant into a later invocation.
func (source AntigravityCredentialStorageMode) UsesFileWrapper(path, override string) bool {
	return source == AntigravityStorageFileStore &&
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
// `security find-generic-password -s gemini -a <account>` (without -w/-g),
// preferring `antigravity-unified` and falling back to `antigravity`.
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
	hasStructured := m.KeychainPath != "" || m.Version != "" || m.Class != "" ||
		m.Service != "" || m.CreatedAt != "" || m.ModifiedAt != ""
	if !hasStructured {
		switch {
		case m.Account == "" && m.rawDigest == "":
			return ""
		case m.Account != "" && m.rawDigest != "":
			_, _ = fmt.Fprintf(sum, "account=%s\x00raw\x00%s\n", m.Account, m.rawDigest)
		case m.rawDigest != "":
			_, _ = fmt.Fprintf(sum, "raw\x00%s\n", m.rawDigest)
		default:
			_, _ = fmt.Fprintf(sum, "account=%s\n", m.Account)
		}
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
	hasStructured := m.KeychainPath != "" || m.Version != "" || m.Class != "" ||
		m.Service != "" || m.CreatedAt != ""
	if !hasStructured {
		switch {
		case m.Account != "" && m.ModifiedAt != "":
			_, _ = fmt.Fprintf(sum, "account=%s\n", m.Account)
		case m.Account != "" && m.rawDigest != "":
			_, _ = fmt.Fprintf(sum, "account=%s\x00raw\x00%s\n", m.Account, m.rawDigest)
		case m.rawDigest != "":
			_, _ = fmt.Fprintf(sum, "raw\x00%s\n", m.rawDigest)
		case m.Account != "":
			_, _ = fmt.Fprintf(sum, "account=%s\n", m.Account)
		default:
			return ""
		}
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

type antigravityKeychainLaunchSecret struct {
	Account string
	Raw     []byte
}

// antigravityKeychainHooks allows deterministic, race-safe test overrides of
// platform zero-prompt Keychain metadata probes, active-launch secret reads,
// and container checks.
var (
	antigravityKeychainHooksMu               sync.RWMutex
	antigravityGOOS                          = func() string { return runtime.GOOS }
	antigravityKeychainMetaAccountFn         = probeAntigravityKeychainMetadataForAccountPlatform
	antigravityKeychainMetaFn                = probeAntigravityKeychainMetadataPlatform
	antigravityKeychainMetaHooked            bool
	antigravityKeychainLaunchTimeout         = antigravityKeychainTimeout
	antigravityKeychainLaunchSecretAccountFn = readAntigravityKeychainSecretForAccountPlatform
	antigravityKeychainLaunchSecretFn        = readAntigravityKeychainSecretForLaunchPlatform
	antigravityKeychainLaunchSecretHooked    bool
	antigravityContainerCheckFn              = detectContainerMarkerFiles
)

func isAntigravityKeychainMetaHooked() bool {
	antigravityKeychainHooksMu.RLock()
	hooked := antigravityKeychainMetaHooked
	antigravityKeychainHooksMu.RUnlock()
	return hooked
}

func isAntigravityKeychainLaunchSecretHooked() bool {
	antigravityKeychainHooksMu.RLock()
	hooked := antigravityKeychainLaunchSecretHooked
	antigravityKeychainHooksMu.RUnlock()
	return hooked
}

// SetAntigravityKeychainLaunchSecretReaderForTest overrides the active-launch
// macOS Keychain secret reader for deterministic tests and returns a cleanup
// callback restoring the previous hook. Tests must pass synthetic dummy tokens
// and never read real host Keychain items.
func SetAntigravityKeychainLaunchSecretReaderForTest(
	fn func(context.Context) ([]byte, error),
) func() {
	antigravityKeychainHooksMu.Lock()
	origFn := antigravityKeychainLaunchSecretFn
	origHooked := antigravityKeychainLaunchSecretHooked
	if fn == nil {
		antigravityKeychainLaunchSecretFn = readAntigravityKeychainSecretForLaunchPlatform
		antigravityKeychainLaunchSecretHooked = false
	} else {
		antigravityKeychainLaunchSecretFn = func(ctx context.Context) (antigravityKeychainLaunchSecret, error) {
			raw, err := fn(ctx)
			if err != nil {
				return antigravityKeychainLaunchSecret{}, err
			}
			return antigravityKeychainLaunchSecret{Raw: raw}, nil
		}
		antigravityKeychainLaunchSecretHooked = true
	}
	antigravityKeychainHooksMu.Unlock()
	return func() {
		antigravityKeychainHooksMu.Lock()
		antigravityKeychainLaunchSecretFn = origFn
		antigravityKeychainLaunchSecretHooked = origHooked
		antigravityKeychainHooksMu.Unlock()
	}
}

func probeAntigravityKeychainMetadataPlatform(ctx context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, err
	}
	antigravityKeychainHooksMu.RLock()
	probeAccount := antigravityKeychainMetaAccountFn
	antigravityKeychainHooksMu.RUnlock()
	if probeAccount == nil {
		return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, nil
	}
	cmdCtx, cancel := context.WithTimeout(ctx, antigravityKeychainTimeout)
	defer cancel()

	for _, account := range antigravityKeychainAccounts {
		if err := cmdCtx.Err(); err != nil {
			return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, err
		}
		meta, status, err := probeAccount(cmdCtx, account)
		switch status {
		case AntigravityKeychainFound:
			if meta.Account == "" {
				meta.Account = account
			}
			return meta, AntigravityKeychainFound, nil
		case AntigravityKeychainNotFound:
			continue
		default:
			// Fail closed on any non-44 error so a locked or denied Keychain
			// never falls back to a stale legacy account.
			return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, sanitizeAntigravityKeychainMetadataError(err)
		}
	}
	return AntigravityKeychainMetadata{}, AntigravityKeychainNotFound, nil
}

func sanitizeAntigravityKeychainMetadataError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return err
	}
	return errors.New("antigravity macOS Keychain metadata could not be queried")
}

func readAntigravityKeychainSecretForLaunchPlatform(ctx context.Context) (antigravityKeychainLaunchSecret, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainSecretUnavailable
	}
	antigravityKeychainHooksMu.RLock()
	readAccount := antigravityKeychainLaunchSecretAccountFn
	timeout := antigravityKeychainLaunchTimeout
	antigravityKeychainHooksMu.RUnlock()
	if readAccount == nil {
		return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainSecretUnavailable
	}
	if timeout <= 0 {
		timeout = antigravityKeychainTimeout
	}
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	for _, account := range antigravityKeychainAccounts {
		if err := cmdCtx.Err(); err != nil {
			return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainSecretUnavailable
		}
		raw, err := readAccount(cmdCtx, account)
		if err == nil {
			return antigravityKeychainLaunchSecret{
				Account: account,
				Raw:     raw,
			}, nil
		}
		if errors.Is(err, ErrAntigravityKeychainItemNotFound) {
			continue
		}
		if errors.Is(err, ErrAntigravityKeychainSecretMalformed) {
			return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainSecretMalformed
		}
		// Fail closed on any non-44 error so a locked, denied, or timed-out
		// unified Keychain lookup never projects a stale legacy account.
		return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainSecretUnavailable
	}
	return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainItemNotFound
}

func isAntigravityHostUserHomeForKeychain(environment map[string]string) bool {
	envHome := strings.TrimSpace(EnvLookup(environment, "HOME"))
	if envHome == "" {
		envHome = strings.TrimSpace(EnvLookup(environment, "USERPROFILE"))
	}
	if envHome == "" {
		return false
	}
	hostHome, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(hostHome) == "" {
		return false
	}
	cleanEnv := filepath.Clean(envHome)
	cleanHost := filepath.Clean(hostHome)
	if antigravityPathEqual(cleanEnv, cleanHost) {
		return true
	}
	envInfo, envErr := os.Stat(cleanEnv)
	hostInfo, hostErr := os.Stat(cleanHost)
	return envErr == nil && hostErr == nil && envInfo.IsDir() && hostInfo.IsDir() && os.SameFile(envInfo, hostInfo)
}

func shouldProjectAntigravityHostKeychain(environment map[string]string) bool {
	if currentAntigravityGOOS() != "darwin" {
		return false
	}
	if isAntigravityKeychainLaunchSecretHooked() {
		return true
	}
	return isAntigravityHostUserHomeForKeychain(environment)
}

// readAntigravityKeychainSecretForLaunch performs an active-launch-only read of
// the active Antigravity macOS Keychain secret, preferring
// `gemini/antigravity-unified` and falling back to `gemini/antigravity` only on
// item-not-found (exit 44). Passive paths must never call this function.
func readAntigravityKeychainSecretForLaunch(ctx context.Context) (antigravityKeychainLaunchSecret, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainSecretUnavailable
	}
	antigravityKeychainHooksMu.RLock()
	fn := antigravityKeychainLaunchSecretFn
	timeout := antigravityKeychainLaunchTimeout
	antigravityKeychainHooksMu.RUnlock()
	if fn == nil {
		return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainSecretUnavailable
	}
	if timeout <= 0 {
		timeout = antigravityKeychainTimeout
	}
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	secret, err := fn(cmdCtx)
	if err != nil {
		if errors.Is(err, ErrAntigravityKeychainItemNotFound) {
			return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainItemNotFound
		}
		if errors.Is(err, ErrAntigravityKeychainSecretMalformed) {
			return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainSecretMalformed
		}
		return antigravityKeychainLaunchSecret{}, ErrAntigravityKeychainSecretUnavailable
	}
	return secret, nil
}

type antigravityKeychainProjectedToken struct {
	RawJSON []byte
	Unified bool
}

func decodeAntigravityKeychainSecretForAccount(account string, raw []byte) (antigravityKeychainProjectedToken, error) {
	projected, err := decodeAntigravityKeychainSecretPayload(raw)
	if err != nil {
		return antigravityKeychainProjectedToken{}, err
	}
	if account == AntigravityUnifiedKeychainAccount {
		projected.Unified = true
	}
	return projected, nil
}

func isAllASCIIHex(data []byte) bool {
	if len(data) == 0 || len(data)%2 != 0 {
		return false
	}
	for _, b := range data {
		isDigit := b >= '0' && b <= '9'
		isLower := b >= 'a' && b <= 'f'
		isUpper := b >= 'A' && b <= 'F'
		if !isDigit && !isLower && !isUpper {
			return false
		}
	}
	return true
}

// decodeAntigravityKeychainSecretPayload decodes the output of macOS
// `/usr/bin/security find-generic-password -s gemini -a <account> -w`
// (supporting optional hex encoding from `security -w` and Zalando
// `go-keyring-base64:` wrapping) and validates that the decoded payload is an
// Antigravity OAuth JSON object containing a non-empty `auth_method` string and
// a nested `token` object with `access_token` or `refresh_token`.
func decodeAntigravityKeychainSecretPayload(raw []byte) (antigravityKeychainProjectedToken, error) {
	payload := bytes.TrimSpace(raw)
	if len(payload) == 0 || len(payload) > antigravitySeedFileLimit {
		return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
	}
	// macOS `security -w` prints hex bytes (without 0x) when a stored secret
	// contains newlines or non-ASCII bytes. Plain JSON (`{...}`) and
	// `go-keyring-base64:...` contain non-hex characters so they are never
	// mis-decoded as hex.
	if isAllASCIIHex(payload) {
		decoded := make([]byte, hex.DecodedLen(len(payload)))
		if _, err := hex.Decode(decoded, payload); err != nil {
			return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
		}
		payload = bytes.TrimSpace(decoded)
		if len(payload) == 0 || len(payload) > antigravitySeedFileLimit {
			return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
		}
	}
	if bytes.HasPrefix(payload, []byte(antigravityGoKeyringBase64Prefix)) {
		encoded := bytes.TrimSpace(payload[len(antigravityGoKeyringBase64Prefix):])
		if len(encoded) == 0 || bytes.ContainsAny(encoded, " \t\r\n") {
			return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
		}
		decoded, err := base64.StdEncoding.Strict().DecodeString(string(encoded))
		if err != nil {
			return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
		}
		payload = bytes.TrimSpace(decoded)
		if len(payload) == 0 || len(payload) > antigravitySeedFileLimit {
			return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
		}
	}

	rawRoot, ok := parseStrictJSONObject(payload)
	if !ok {
		return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
	}
	authMethod, ok := parseStrictJSONRequiredString(rawRoot, "auth_method")
	if !ok || strings.TrimSpace(authMethod) == "" {
		return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
	}
	unified, ok := parseStrictJSONOptionalBool(rawRoot, "unified")
	if !ok {
		return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
	}
	for _, key := range []string{
		"id_token_email", "email", "user_email", "account",
		"display_name", "name", "sub", "subject",
		"id_token", "token_type", "scope", "scope_set", "project_id",
	} {
		if _, valid := parseStrictJSONOptionalString(rawRoot, key); !valid {
			return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
		}
	}
	if !validateStrictJSONOptionalRFC3339(rawRoot, "expiry") ||
		!validateStrictJSONOptionalNumber(rawRoot, "expires_in") ||
		!validateStrictJSONOptionalStringSlice(rawRoot, "scopes") {
		return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
	}
	rawTokenBytes, hasToken := rawRoot["token"]
	if !hasToken {
		return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
	}
	rawToken, ok := parseStrictJSONObject(rawTokenBytes)
	if !ok {
		return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
	}
	accessToken, validAccess := parseStrictJSONOptionalString(rawToken, "access_token")
	refreshToken, validRefresh := parseStrictJSONOptionalString(rawToken, "refresh_token")
	if !validAccess || !validRefresh || (strings.TrimSpace(accessToken) == "" && strings.TrimSpace(refreshToken) == "") {
		return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
	}
	for _, key := range []string{
		"token_type", "id_token", "id_token_email", "email", "user_email",
		"account", "display_name", "name", "sub", "subject", "scope",
	} {
		if _, valid := parseStrictJSONOptionalString(rawToken, key); !valid {
			return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
		}
	}
	if !validateStrictJSONOptionalRFC3339(rawToken, "expiry") ||
		!validateStrictJSONOptionalNumber(rawToken, "expires_in") {
		return antigravityKeychainProjectedToken{}, ErrAntigravityKeychainSecretMalformed
	}
	return antigravityKeychainProjectedToken{
		RawJSON: payload,
		Unified: unified,
	}, nil
}

func parseStrictJSONObject(raw []byte) (map[string]json.RawMessage, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) < 2 || trimmed[0] != '{' {
		return nil, false
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	tok, err := dec.Token()
	if err != nil {
		return nil, false
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return nil, false
	}
	out := make(map[string]json.RawMessage)
	for dec.More() {
		keyTok, keyErr := dec.Token()
		if keyErr != nil {
			return nil, false
		}
		key, ok := keyTok.(string)
		if !ok {
			return nil, false
		}
		if _, dup := out[key]; dup {
			return nil, false
		}
		var val json.RawMessage
		if valErr := dec.Decode(&val); valErr != nil {
			return nil, false
		}
		out[key] = val
	}
	endTok, err := dec.Token()
	if err != nil {
		return nil, false
	}
	if delim, ok := endTok.(json.Delim); !ok || delim != '}' {
		return nil, false
	}
	if extraErr := dec.Decode(&struct{}{}); !errors.Is(extraErr, io.EOF) {
		return nil, false
	}
	return out, true
}

func parseStrictJSONRequiredString(fields map[string]json.RawMessage, key string) (string, bool) {
	raw, ok := fields[key]
	if !ok {
		return "", false
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) < 2 || trimmed[0] != '"' {
		return "", false
	}
	var value string
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return "", false
	}
	return value, true
}

func parseStrictJSONOptionalString(fields map[string]json.RawMessage, key string) (string, bool) {
	if _, ok := fields[key]; !ok {
		return "", true
	}
	return parseStrictJSONRequiredString(fields, key)
}

func parseStrictJSONOptionalBool(fields map[string]json.RawMessage, key string) (bool, bool) {
	raw, ok := fields[key]
	if !ok {
		return false, true
	}
	switch string(bytes.TrimSpace(raw)) {
	case "true":
		return true, true
	case "false":
		return false, true
	default:
		return false, false
	}
}

func validateStrictJSONOptionalRFC3339(fields map[string]json.RawMessage, key string) bool {
	value, ok := parseStrictJSONOptionalString(fields, key)
	if !ok {
		return false
	}
	if value == "" {
		return true
	}
	_, err := time.Parse(time.RFC3339Nano, value)
	return err == nil
}

func validateStrictJSONOptionalNumber(fields map[string]json.RawMessage, key string) bool {
	raw, ok := fields[key]
	if !ok {
		return true
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return false
	}
	switch trimmed[0] {
	case '"', 'n', 't', 'f', '{', '[':
		return false
	}
	var value float64
	return json.Unmarshal(trimmed, &value) == nil
}

func validateStrictJSONOptionalStringSlice(fields map[string]json.RawMessage, key string) bool {
	raw, ok := fields[key]
	if !ok {
		return true
	}
	trimmed := bytes.TrimSpace(raw)
	if bytes.Equal(trimmed, []byte("null")) {
		return true
	}
	if len(trimmed) < 2 || trimmed[0] != '[' {
		return false
	}
	var elems []json.RawMessage
	if err := json.Unmarshal(trimmed, &elems); err != nil {
		return false
	}
	for _, el := range elems {
		elTrim := bytes.TrimSpace(el)
		if len(elTrim) < 2 || elTrim[0] != '"' {
			return false
		}
		var s string
		if err := json.Unmarshal(elTrim, &s); err != nil {
			return false
		}
	}
	return true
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
