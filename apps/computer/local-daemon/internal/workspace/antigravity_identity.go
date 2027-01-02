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
	"strings"
)

// AntigravityIdentityLookupState classifies the outcome of a zero-prompt
// Antigravity identity lookup so callers distinguish confirmed absence from a
// transient inconclusive probe (for example an OS Keychain or Orca IPC timeout).
type AntigravityIdentityLookupState int

const (
	// AntigravityIdentityAbsent reports a confirmed absence of an active identity.
	AntigravityIdentityAbsent AntigravityIdentityLookupState = iota
	// AntigravityIdentityKnown reports a confirmed active identity.
	AntigravityIdentityKnown
	// AntigravityIdentityInconclusive reports a transient probe failure or
	// inconsistent snapshot; callers must preserve previously confirmed identity.
	AntigravityIdentityInconclusive
)

// AntigravityFileLogin records local routing evidence from an authenticated session.
// The scope of an opaque grant is not evidence of a public account change.
type AntigravityFileLogin struct {
	// Bind a script's login to the executable validated by full discovery.
	Script os.FileInfo `json:"-"`
	// A forwarding script that only saw a file while Keychain was absent
	// has not demonstrated that it requires the file when Keychain returns.
	FollowsHost    bool   `json:"-"`
	AccountKeyHash string `json:"-"`
	Wrapper        bool   `json:"-"`
	Independent    bool   `json:"-"`
	// The account hash uses subject before email. A change in available
	// metadata alone cannot establish that two grants belong to different users.
	HasSubject bool `json:"-"`
}

// Route identifies changes in how a session selects a login. Keep opaque
// credential rotation separate from executable and storage changes.
func (login AntigravityFileLogin) Route() string {
	switch {
	case !login.Wrapper:
		return ""
	case login.Independent:
		return "independent"
	case login.FollowsHost:
		return "forwarder"
	default:
		return "file-wrapper"
	}
}

// UseKeychain reports whether a fresh session should withhold host files.
func (login AntigravityFileLogin) UseKeychain(active, wrapper bool) bool {
	return active && (!wrapper || login.FollowsHost)
}

// AntigravityHostLoginSource distinguishes an unavailable store from an
// active Keychain whose public account metadata is temporarily unavailable.
func AntigravityHostLoginSource(state AntigravityIdentityLookupState, keychain bool) AntigravityCredentialStorageMode {
	if keychain {
		return AntigravityStorageKeychain
	}
	if state == AntigravityIdentityInconclusive {
		return ""
	}
	return AntigravityStorageFileStore
}

// AntigravityAppDataTokenState captures strictly non-secret metadata about
// `<appDataDir>/antigravity-oauth-token` and the isolated keyring-unavailable
// marker so callers detect file writes or replacements even when the written
// bytes match the host seed digest.
type AntigravityAppDataTokenState struct {
	Unified            bool
	Exists             bool
	Digest             string
	ModTimeUnixNano    int64
	Size               int64
	KeyringUnavailable bool
	info               os.FileInfo
}

// ModifiedComparedTo reports whether the isolated token file was created,
// rewritten (changed digest, size, or mtime), or replaced (different file
// identity via os.SameFile) between before and after.
func (before AntigravityAppDataTokenState) ModifiedComparedTo(after AntigravityAppDataTokenState) bool {
	if !after.Exists {
		return false
	}
	if !before.Exists {
		return true
	}
	if before.Digest != after.Digest || before.Size != after.Size || before.ModTimeUnixNano != after.ModTimeUnixNano {
		return true
	}
	if before.info != nil && after.info != nil && !os.SameFile(before.info, after.info) {
		return true
	}
	return false
}

// KeyringMarkerCreatedComparedTo reports whether the isolated
// `cache/antigravity-keyring-unavailable` marker appeared between before and
// after.
func (before AntigravityAppDataTokenState) KeyringMarkerCreatedComparedTo(after AntigravityAppDataTokenState) bool {
	return after.KeyringUnavailable && !before.KeyringUnavailable
}

// AntigravityProbeIdentitySignal carries structured credential-source signals
// observed around an Antigravity probe so file-enforcing wrappers are never
// hijacked by macOS Keychain even when the file bytes match the host seed,
// while explicitly configured official `agy` binaries still follow live host
// Keychain state.
type AntigravityProbeIdentitySignal struct {
	TokenModified             bool
	KeyringUnavailableCreated bool
	CustomWrapper             bool
	KeychainRejected          bool
}

// IsCustomAntigravityWrapperPath checks the executable itself even when
// discovery omits an override for a path that matches PATH. A script named
// agy may select its own login store before launching the native CLI.
func IsCustomAntigravityWrapperPath(canonicalPath, overridePath string) bool {
	trimmedOverride := strings.TrimSpace(overridePath)
	if trimmedOverride == "" {
		path := strings.TrimSpace(canonicalPath)
		return path != "" && isAntigravityScriptWrapperFile(path)
	}
	// Discovery normally provides a canonical path. Resolve it here too for
	// consumers that only have the configured alias (including parked runs).
	executable := strings.TrimSpace(canonicalPath)
	if executable == "" {
		executable = trimmedOverride
	}
	if resolved, err := filepath.EvalSymlinks(executable); err == nil {
		executable = resolved
	}
	return !isOfficialAntigravityExecutableName(executable) || isAntigravityScriptWrapperFile(executable)
}

func isOfficialAntigravityExecutableName(path string) bool {
	// Normalize both POSIX and Windows separators so synthetic cross-platform
	// paths (such as `~/.lingerx/tools/agy-locked`) resolve their basename cleanly.
	normalized := strings.ReplaceAll(strings.TrimSpace(path), `\`, "/")
	base := strings.ToLower(filepath.Base(normalized))
	return base == "agy" || base == "agy.exe"
}

var (
	// ErrNotRegularExecutable reports that an executable path refers to a
	// non-regular object (such as a symlink, directory, FIFO, pipe, or device).
	ErrNotRegularExecutable = errors.New("executable path is not a regular file")
	// ErrExecutableModifiedDuringDigest reports that the opened executable file
	// changed size, modification time, or identity while streaming its digest.
	ErrExecutableModifiedDuringDigest = errors.New("executable file was modified while computing digest")
)

// ExecutableDigest captures single-handle streaming SHA-256 metadata for a
// regular executable file.
type ExecutableDigest struct {
	SHA256     string
	Size       int64
	Info       os.FileInfo
	HasShebang bool
}

// Fingerprint formats the cryptographic SHA-256 digest with a versioned
// algorithm prefix, or returns "" when SHA256 is empty.
func (d ExecutableDigest) Fingerprint() string {
	if d.SHA256 == "" {
		return ""
	}
	return "sha256:" + d.SHA256
}

// AntigravityExecutableInspection captures single-handle, non-blocking
// regular-file inspection metadata for an Antigravity executable path.
type AntigravityExecutableInspection struct {
	CustomWrapper bool
	Fingerprint   string
	Info          os.FileInfo
	RegularFile   bool
	NotExist      bool
}

// DigestRegularExecutable opens path once without following symlinks and
// without blocking on FIFOs or special devices, validates regular-file type
// on the opened descriptor, streams a full-file SHA-256 digest in O(1) memory
// via io.Copy (with no size or mtime shortcut), and re-stats the exact same
// descriptor after reading to fail closed if the file mutated mid-hash.
func DigestRegularExecutable(path string) (ExecutableDigest, error) {
	return digestRegularExecutableWithHook(path, nil)
}

func digestRegularExecutableWithHook(path string, afterHeaderRead func()) (ExecutableDigest, error) {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return ExecutableDigest{}, os.ErrNotExist
	}
	if strings.ContainsRune(trimmed, 0) {
		return ExecutableDigest{}, ErrNotRegularExecutable
	}

	file, beforeInfo, err := openNonBlockingRegularExecutable(trimmed, true)
	if err != nil {
		return ExecutableDigest{}, err
	}
	defer func() { _ = file.Close() }()

	var header [4]byte
	n, readErr := io.ReadFull(file, header[:])
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return ExecutableDigest{}, readErr
	}
	if afterHeaderRead != nil {
		afterHeaderRead()
	}

	hasher := sha256.New()
	if n > 0 {
		_, _ = hasher.Write(header[:n])
	}
	copied, copyErr := io.Copy(hasher, file)
	if copyErr != nil {
		return ExecutableDigest{}, copyErr
	}
	totalRead := int64(n) + copied

	afterInfo, statErr := file.Stat()
	if statErr != nil {
		return ExecutableDigest{}, statErr
	}
	if !afterInfo.Mode().IsRegular() || !os.SameFile(beforeInfo, afterInfo) ||
		afterInfo.Size() != totalRead || afterInfo.Size() != beforeInfo.Size() ||
		!afterInfo.ModTime().Equal(beforeInfo.ModTime()) {
		return ExecutableDigest{}, ErrExecutableModifiedDuringDigest
	}

	return ExecutableDigest{
		SHA256:     hex.EncodeToString(hasher.Sum(nil)),
		Size:       totalRead,
		Info:       afterInfo,
		HasShebang: bytes.HasPrefix(header[:n], []byte("#!")),
	}, nil
}

// InspectAntigravityExecutable opens the canonical executable once using a
// single non-blocking, symlink-refusing regular-file handle and derives both
// custom-wrapper detection and a full-file cryptographic SHA-256 fingerprint
// from that exact handle. Non-regular targets (such as symlinks, FIFOs, or
// directories) and files mutated mid-hash fail closed without blocking.
func InspectAntigravityExecutable(canonicalPath, overridePath string) AntigravityExecutableInspection {
	trimmedOverride := strings.TrimSpace(overridePath)
	executable := strings.TrimSpace(canonicalPath)
	if executable == "" {
		executable = trimmedOverride
	}
	if executable == "" {
		return AntigravityExecutableInspection{NotExist: true}
	}
	nonOfficialName := trimmedOverride != "" && !isOfficialAntigravityExecutableName(executable)

	digest, err := DigestRegularExecutable(executable)
	if err != nil {
		return AntigravityExecutableInspection{
			CustomWrapper: nonOfficialName,
			NotExist:      errors.Is(err, os.ErrNotExist),
		}
	}
	return AntigravityExecutableInspection{
		CustomWrapper: nonOfficialName || digest.HasShebang,
		Fingerprint:   digest.Fingerprint(),
		Info:          digest.Info,
		RegularFile:   true,
	}
}

func isAntigravityScriptWrapperFile(path string) bool {
	file, _, err := openNonBlockingRegularExecutable(path, false)
	if err != nil {
		return false
	}
	defer func() { _ = file.Close() }()
	var header [4]byte
	n, err := io.ReadFull(file, header[:])
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return false
	}
	// Shebang scripts (`#!`) wrapping `agy` under the same basename are custom
	// wrappers, whereas compiled native binaries (Mach-O, ELF, PE) are treated
	// as official `agy` binaries.
	return bytes.HasPrefix(header[:n], []byte("#!"))
}

// AntigravityPublicIdentity holds strictly non-secret identity metadata
// extracted from a local Antigravity token file without retaining any OAuth
// tokens.
type AntigravityPublicIdentity struct {
	Email          string
	DisplayName    string
	Subject        string
	AuthMethod     string
	AccountKeyHash string `json:"-"`
}

// ParseAntigravityPublicIdentity extracts strictly non-secret account metadata
// (email, display name, OIDC subject, auth method, and a one-way identity
// digest) from a local Antigravity JSON token payload. Raw OAuth tokens are
// never returned or retained.
func ParseAntigravityPublicIdentity(raw []byte) (AntigravityPublicIdentity, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || len(trimmed) > antigravitySeedFileLimit {
		return AntigravityPublicIdentity{}, false
	}
	var root map[string]any
	if err := json.Unmarshal(trimmed, &root); err != nil || root == nil {
		return AntigravityPublicIdentity{}, false
	}

	tokenObj := unwrapAntigravityTokenObject(root)
	idToken := firstJSONString(tokenObj, "id_token", "idToken")
	refreshToken := firstJSONString(tokenObj, "refresh_token", "refreshToken")
	accessToken := firstJSONString(tokenObj, "access_token", "accessToken")
	if accessToken == "" && refreshToken == "" && idToken == "" {
		return AntigravityPublicIdentity{}, false
	}

	jwtClaims := parseUnverifiedJWTClaims(idToken)
	email := firstNonEmptyString(
		jwtClaims.email,
		firstJSONString(tokenObj, "email", "id_token_email", "idTokenEmail", "account", "user_email", "userEmail"),
		firstJSONString(root, "email", "id_token_email", "idTokenEmail", "account", "user_email", "userEmail"),
	)
	displayName := firstNonEmptyString(
		jwtClaims.name,
		firstJSONString(tokenObj, "display_name", "displayName", "name"),
		firstJSONString(root, "display_name", "displayName", "name"),
	)
	subject := firstNonEmptyString(
		jwtClaims.sub,
		firstJSONString(tokenObj, "sub", "subject"),
		firstJSONString(root, "sub", "subject"),
	)
	authMethod := firstNonEmptyString(
		firstJSONString(tokenObj, "auth_method", "authMethod", "auth_type", "authType"),
		firstJSONString(root, "auth_method", "authMethod", "auth_type", "authType"),
		"oauth",
	)

	return AntigravityPublicIdentity{
		Email:          email,
		DisplayName:    displayName,
		Subject:        subject,
		AuthMethod:     authMethod,
		AccountKeyHash: computeAntigravityIdentityHash(subject, email, refreshToken, trimmed),
	}, true
}

// ReadAntigravityPublicIdentityInAppDataDir performs a symlink-safe,
// zero-prompt read of strictly non-secret account metadata from
// the legacy or unified file login when present. Raw OAuth tokens are
// never returned or retained, and OS Keychain is never accessed.
func ReadAntigravityPublicIdentityInAppDataDir(appDataDir string) (AntigravityPublicIdentity, bool) {
	return readAntigravityPublicIdentityInAppDataDir(appDataDir, true)
}

func readAntigravityPublicIdentityInAppDataDir(appDataDir string, allowOpaqueLegacy bool) (AntigravityPublicIdentity, bool) {
	trimmed := strings.TrimSpace(appDataDir)
	if trimmed == "" {
		return AntigravityPublicIdentity{}, false
	}
	root, err := openRealDirRoot(trimmed)
	if err != nil || root == nil {
		return AntigravityPublicIdentity{}, false
	}
	defer root.Close()
	data, name, err := readAntigravityLoginFromRoot(root)
	if err != nil {
		return AntigravityPublicIdentity{}, false
	}
	// A rotating, unparseable legacy seed alone is a credential change.
	// Only a unified login or independent evidence of file use warrants
	// a payload scope in discovery. Runtime homes retain their local scope.
	return antigravityFileIdentity(data, name == antigravityUnifiedOAuthTokenFile || allowOpaqueLegacy)
}

func antigravityFileIdentity(data []byte, allowOpaque bool) (AntigravityPublicIdentity, bool) {
	if id, ok := ParseAntigravityPublicIdentity(data); ok || !allowOpaque || len(data) == 0 {
		return id, ok
	}
	return AntigravityPublicIdentity{AccountKeyHash: computeAntigravityIdentityHash("", "", "", data)}, true
}

// AntigravityAppDataTokenDigest returns a one-way SHA-256 hex digest of
// the active file login without returning raw token contents,
// and ok=false when the file is absent or unreadable. Callers use pre/post
// digests to detect whether a child `agy` process or wrapper actually created
// or modified the isolated token file.
func AntigravityAppDataTokenDigest(appDataDir string) (string, bool) {
	state := ReadAntigravityAppDataTokenState(appDataDir)
	return state.Digest, state.Exists
}

// ReadAntigravityAppDataTokenState captures strictly non-secret digest, file
// metadata, and isolated keyring-unavailable marker state for appDataDir.
func ReadAntigravityAppDataTokenState(appDataDir string) AntigravityAppDataTokenState {
	trimmed := strings.TrimSpace(appDataDir)
	if trimmed == "" {
		return AntigravityAppDataTokenState{}
	}
	root, err := openRealDirRoot(trimmed)
	if err != nil || root == nil {
		return AntigravityAppDataTokenState{}
	}
	defer root.Close()
	var state AntigravityAppDataTokenState
	if markerInfo, markerErr := root.Lstat(filepath.Join(antigravityCacheDirName, AntigravityKeyringUnavailableFile)); markerErr == nil && markerInfo.Mode().IsRegular() {
		state.KeyringUnavailable = true
	}
	data, name, err := readAntigravityLoginFromRoot(root)
	if err != nil || data == nil {
		return state
	}
	info, statErr := root.Lstat(name)
	if statErr != nil || !info.Mode().IsRegular() {
		return state
	}
	sum := sha256.Sum256(data)
	state.Exists = true
	state.Unified = name == antigravityUnifiedOAuthTokenFile
	state.Digest = hex.EncodeToString(sum[:])
	state.ModTimeUnixNano = info.ModTime().UnixNano()
	state.Size = info.Size()
	state.info = info
	return state
}

// AntigravityRuntimeHomeTokenDigest returns a one-way SHA-256 hex digest of
// the Runtime home file login when present.
func AntigravityRuntimeHomeTokenDigest(runtimeHome string) (string, bool) {
	state := ReadAntigravityRuntimeHomeTokenState(runtimeHome)
	return state.Digest, state.Exists
}

// ReadAntigravityRuntimeHomeTokenState captures strictly non-secret token and
// keyring-marker state for an isolated Antigravity Runtime home.
func ReadAntigravityRuntimeHomeTokenState(runtimeHome string) AntigravityAppDataTokenState {
	trimmed := strings.TrimSpace(runtimeHome)
	if trimmed == "" {
		return AntigravityAppDataTokenState{}
	}
	return ReadAntigravityAppDataTokenState(AntigravityAppDataDir(trimmed))
}

// ReadAntigravityRuntimeHomePublicIdentity reads strictly non-secret account
// metadata from an isolated Antigravity Runtime home (`<runtimeHome>/gemini/antigravity-cli`).
func ReadAntigravityRuntimeHomePublicIdentity(runtimeHome string) (AntigravityPublicIdentity, bool) {
	trimmed := strings.TrimSpace(runtimeHome)
	if trimmed == "" {
		return AntigravityPublicIdentity{}, false
	}
	return ReadAntigravityPublicIdentityInAppDataDir(AntigravityAppDataDir(trimmed))
}

// AntigravitySameAccount reports whether two non-secret Antigravity identities
// are confirmed to represent the same account (matching OIDC subject, or
// matching AccountKeyHash when neither identity carries a subject).
func AntigravitySameAccount(left, right AntigravityPublicIdentity) bool {
	leftSub, rightSub := strings.TrimSpace(left.Subject), strings.TrimSpace(right.Subject)
	if leftSub != "" && rightSub != "" {
		return leftSub == rightSub
	}
	if leftSub != "" || rightSub != "" {
		return false
	}
	leftHash, rightHash := strings.TrimSpace(left.AccountKeyHash), strings.TrimSpace(right.AccountKeyHash)
	return leftHash != "" && rightHash != "" && leftHash == rightHash
}

// AntigravityConfirmedDifferentAccount reports whether two non-secret
// Antigravity identities carry comparable stable identifiers (OIDC subject or
// email) that positively prove they belong to different accounts. When either
// side lacks a comparable stable identifier (for example tokens containing only
// access_token/refresh_token or a refresh that omitted id_token/sub), it
// returns false so valid token rotations are never overwritten.
func AntigravityConfirmedDifferentAccount(left, right AntigravityPublicIdentity) bool {
	leftSub, rightSub := strings.TrimSpace(left.Subject), strings.TrimSpace(right.Subject)
	if leftSub != "" && rightSub != "" {
		return leftSub != rightSub
	}
	leftEmail, rightEmail := strings.TrimSpace(left.Email), strings.TrimSpace(right.Email)
	if leftEmail != "" && rightEmail != "" {
		return !strings.EqualFold(leftEmail, rightEmail)
	}
	return false
}

// ResolveAntigravityEffectivePublicIdentityInAppDataDir prefers the active
// token observed inside appDataDir (which captures wrapper-enforced accounts).
// When appDataDir holds a token without an email, the host identity's email is
// borrowed only when both identities are confirmed to represent the same
// account; a distinct wrapper account without an email preserves an empty
// email rather than borrowing the host account's email.
func ResolveAntigravityEffectivePublicIdentityInAppDataDir(appDataDir string, environment map[string]string) (AntigravityPublicIdentity, bool) {
	if isolated, ok := ReadAntigravityPublicIdentityInAppDataDir(appDataDir); ok {
		return antigravityIdentityWithMatchingEmail(isolated, environment), true
	}
	return ReadAntigravityHostActivePublicIdentity(environment)
}

func antigravityIdentityWithMatchingEmail(isolated AntigravityPublicIdentity, environment map[string]string) AntigravityPublicIdentity {
	if isolated.Email != "" || isolated.AuthMethod == "" {
		return isolated
	}
	for _, host := range antigravityHostIdentityCandidates(environment) {
		if strings.TrimSpace(host.Email) != "" && AntigravitySameAccount(isolated, host) {
			isolated.Email = host.Email
			if isolated.DisplayName == "" {
				isolated.DisplayName = host.DisplayName
			}
			break
		}
	}
	return isolated
}

// ResolveAntigravityProbePublicIdentity resolves the effective public identity
// after an `agy acp` probe finishes. When the child process created or modified
// `<appDataDir>/antigravity-oauth-token` (for example a wrapper such as
// agy-locked enforcing a distinct account), appDataDir wins. When the seeded
// file stayed untouched and macOS Keychain is active, the live host Keychain
// identity (via Orca when available) is returned rather than any stale host
// `antigravity-oauth-token` file that `agy` ignored.
func ResolveAntigravityProbePublicIdentity(
	appDataDir string,
	appDataTokenModified bool,
	environment map[string]string,
) (AntigravityPublicIdentity, bool) {
	id, state := ResolveAntigravityProbePublicIdentityState(
		context.Background(),
		appDataDir,
		AntigravityProbeIdentitySignal{TokenModified: appDataTokenModified},
		environment,
	)
	return id, state == AntigravityIdentityKnown
}

// ResolveAntigravityProbePublicIdentityState resolves the effective public
// identity after an `agy acp` probe with full three-state reporting (`Known`,
// `Absent`, or `Inconclusive`) and structured credential-source signals.
func ResolveAntigravityProbePublicIdentityState(
	ctx context.Context,
	appDataDir string,
	signal AntigravityProbeIdentitySignal,
	environment map[string]string,
) (AntigravityPublicIdentity, AntigravityIdentityLookupState) {
	fileConfirmed := signal.TokenModified || signal.KeyringUnavailableCreated || signal.KeychainRejected
	if fileConfirmed || signal.CustomWrapper {
		if id, ok := readAntigravityPublicIdentityInAppDataDir(appDataDir, fileConfirmed); ok {
			return antigravityIdentityWithMatchingEmail(id, environment), AntigravityIdentityKnown
		}
		return AntigravityPublicIdentity{}, AntigravityIdentityAbsent
	}
	hostID, hostState, keychainActive := ReadAntigravityHostActivePublicIdentityStateContext(ctx, environment)
	if hostState == AntigravityIdentityInconclusive {
		return AntigravityPublicIdentity{}, AntigravityIdentityInconclusive
	}
	if keychainActive {
		return hostID, hostState
	}
	if id, ok := ResolveAntigravityEffectivePublicIdentityInAppDataDir(appDataDir, environment); ok {
		return id, AntigravityIdentityKnown
	}
	return AntigravityPublicIdentity{}, AntigravityIdentityAbsent
}

// ReadAntigravityHostActivePublicIdentity resolves the host's currently active
// Antigravity public identity without ever prompting OS Keychain or returning
// OAuth secrets. When macOS Keychain is active, it prefers Orca's active
// account metadata and never falls back to a stale local
// `antigravity-oauth-token` file.
func ReadAntigravityHostActivePublicIdentity(environment map[string]string) (AntigravityPublicIdentity, bool) {
	identity, state, _ := ReadAntigravityHostActivePublicIdentityState(environment)
	return identity, state == AntigravityIdentityKnown
}

// ReadAntigravityHostActivePublicIdentityWithMode returns the active host
// Antigravity identity along with keychainActive=true when macOS Keychain is
// the authoritative credential store for environment.
func ReadAntigravityHostActivePublicIdentityWithMode(environment map[string]string) (identity AntigravityPublicIdentity, ok bool, keychainActive bool) {
	id, state, kc := ReadAntigravityHostActivePublicIdentityState(environment)
	return id, state == AntigravityIdentityKnown, kc
}

// ReadAntigravityHostActivePublicIdentityState returns the active host
// Antigravity identity with explicit three-state classification (`Known`,
// `Absent`, or `Inconclusive`) plus whether macOS Keychain is authoritative.
func ReadAntigravityHostActivePublicIdentityState(environment map[string]string) (identity AntigravityPublicIdentity, state AntigravityIdentityLookupState, keychainActive bool) {
	return ReadAntigravityHostActivePublicIdentityStateContext(context.Background(), environment)
}

// ReadAntigravityHostActivePublicIdentityStateContext is
// ReadAntigravityHostActivePublicIdentityState with caller context propagation.
func ReadAntigravityHostActivePublicIdentityStateContext(
	ctx context.Context,
	environment map[string]string,
) (identity AntigravityPublicIdentity, state AntigravityIdentityLookupState, keychainActive bool) {
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return AntigravityPublicIdentity{}, AntigravityIdentityAbsent, false
	}
	eligible, _ := AntigravityKeychainEligibility(currentAntigravityGOOS(), environment, sourceDir)
	if eligible {
		// On macOS dev hosts, unit tests frequently pass a synthetic temp HOME
		// without mocking Keychain. Only query the platform Keychain for active
		// identity when running against the real host home, when ORCA_CLI_COMMAND
		// is explicitly set, or when test Keychain hooks are installed.
		useKeychainProbe := isAntigravityKeychainMetaHooked() ||
			isAntigravityHostUserHome(environment) ||
			strings.TrimSpace(EnvLookup(environment, "ORCA_CLI_COMMAND")) != ""
		if useKeychainProbe {
			_, status, orcaID, orcaStatus := probeAntigravityKeychainAndOrcaContext(ctx, environment)
			switch status {
			case AntigravityKeychainFound:
				switch orcaStatus {
				case antigravityOrcaIdentityFound:
					return orcaID, AntigravityIdentityKnown, true
				case antigravityOrcaIdentityInconclusive:
					return AntigravityPublicIdentity{}, AntigravityIdentityInconclusive, true
				default:
					return AntigravityPublicIdentity{}, AntigravityIdentityAbsent, true
				}
			case AntigravityKeychainUnavailable:
				return AntigravityPublicIdentity{}, AntigravityIdentityInconclusive, false
			}
		}
	}
	if localID, localOK := ReadAntigravityLocalPublicIdentity(environment); localOK {
		return localID, AntigravityIdentityKnown, false
	}
	return AntigravityPublicIdentity{}, AntigravityIdentityAbsent, false
}

func antigravityHostIdentityCandidates(environment map[string]string) []AntigravityPublicIdentity {
	var out []AntigravityPublicIdentity
	if active, ok, keychainActive := ReadAntigravityHostActivePublicIdentityWithMode(environment); ok {
		out = append(out, active)
		if !keychainActive {
			return out
		}
	}
	if local, ok := ReadAntigravityLocalPublicIdentity(environment); ok {
		out = append(out, local)
	}
	return out
}

// ReadAntigravityEffectivePublicIdentity prefers the active token actually
// present inside runtimeHome (which captures accounts rewritten by wrapper
// scripts such as agy-locked with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1) and
// borrows the host account's email only when confirmed to be the same account.
func ReadAntigravityEffectivePublicIdentity(runtimeHome string, environment map[string]string) (AntigravityPublicIdentity, bool) {
	if trimmed := strings.TrimSpace(runtimeHome); trimmed != "" {
		return ResolveAntigravityEffectivePublicIdentityInAppDataDir(AntigravityAppDataDir(trimmed), environment)
	}
	return ReadAntigravityLocalPublicIdentity(environment)
}

// ReadAntigravityLocalPublicIdentity performs a zero-prompt read of non-secret
// account metadata from the user's local antigravity-oauth-token file when
// present. It never accesses OS Keychain secrets and never retains tokens.
func ReadAntigravityLocalPublicIdentity(environment map[string]string) (AntigravityPublicIdentity, bool) {
	return ReadAntigravityFileIdentity(environment, false)
}

// ReadAntigravityFileIdentity can include opaque grants for local quota checks.
// An opaque seed alone is insufficient evidence of a public account change.
func ReadAntigravityFileIdentity(environment map[string]string, allowOpaque bool) (AntigravityPublicIdentity, bool) {
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return AntigravityPublicIdentity{}, false
	}
	data, err := readAntigravityOAuthTokenSeed(environment, sourceDir)
	if err != nil || len(data) == 0 {
		return AntigravityPublicIdentity{}, false
	}
	return antigravityFileIdentity(data, allowOpaque)
}

// antigravityTokenSessionDigest returns a one-way SHA-256 digest identifying
// both the account (AccountKeyHash) and OAuth grant (refresh_token) of a local
// Antigravity JSON token payload when it carries a refresh_token that lets
// `agy` refresh its own access_token inside an isolated Runtime home. It stays
// constant across routine access_token/expiry/id_token rotations for the same
// login while changing on account switches, refresh_token rotations (re-login),
// or credential clearing. Raw tokens are never returned or retained.
func antigravityTokenSessionDigest(raw []byte) (string, bool) {
	identity, ok := ParseAntigravityPublicIdentity(raw)
	if !ok || identity.AccountKeyHash == "" {
		return "", false
	}
	var root map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(raw), &root); err != nil || root == nil {
		return "", false
	}
	tokenObj := unwrapAntigravityTokenObject(root)
	refreshToken := firstJSONString(tokenObj, "refresh_token", "refreshToken")
	if refreshToken == "" {
		return "", false
	}
	sum := sha256.New()
	_, _ = fmt.Fprintf(sum, "account\x00%s\x00refresh\x00%s", identity.AccountKeyHash, refreshToken)
	return hex.EncodeToString(sum.Sum(nil)), true
}

func unwrapAntigravityTokenObject(root map[string]any) map[string]any {
	if hasAnyAntigravityTokenField(root) {
		return root
	}
	for _, key := range []string{"token", "oauth", "credentials", "oauth_token", "oauthToken"} {
		if nested, ok := root[key].(map[string]any); ok && hasAnyAntigravityTokenField(nested) {
			return nested
		}
	}
	return root
}

func hasAnyAntigravityTokenField(obj map[string]any) bool {
	return firstJSONString(obj, "access_token", "accessToken", "refresh_token", "refreshToken", "id_token", "idToken") != ""
}

func firstJSONString(obj map[string]any, keys ...string) string {
	for _, key := range keys {
		raw, ok := obj[key]
		if !ok {
			continue
		}
		if s, ok := raw.(string); ok {
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				return trimmed
			}
		}
	}
	return ""
}

func firstNonEmptyString(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

type antigravityJWTClaims struct {
	sub   string
	email string
	name  string
}

func parseUnverifiedJWTClaims(jwt string) antigravityJWTClaims {
	if jwt == "" {
		return antigravityJWTClaims{}
	}
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 || parts[1] == "" {
		return antigravityJWTClaims{}
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		payload, err = base64.URLEncoding.DecodeString(parts[1])
		if err != nil {
			return antigravityJWTClaims{}
		}
	}
	var claims map[string]any
	if err := json.Unmarshal(payload, &claims); err != nil || claims == nil {
		return antigravityJWTClaims{}
	}
	return antigravityJWTClaims{
		sub:   firstJSONString(claims, "sub"),
		email: firstJSONString(claims, "email"),
		name:  firstJSONString(claims, "name"),
	}
}

func computeAntigravityIdentityHash(subject, email, refreshToken string, normalized []byte) string {
	sum := sha256.New()
	switch {
	case subject != "":
		_, _ = fmt.Fprintf(sum, "sub\x00%s", subject)
	case email != "":
		_, _ = fmt.Fprintf(sum, "email\x00%s", strings.ToLower(email))
	case refreshToken != "":
		_, _ = fmt.Fprintf(sum, "refresh\x00%s", refreshToken)
	default:
		_, _ = sum.Write([]byte("payload\x00"))
		_, _ = sum.Write(normalized)
	}
	return hex.EncodeToString(sum.Sum(nil))
}
