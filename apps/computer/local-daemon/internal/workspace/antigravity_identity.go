package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
)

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
// `<appDataDir>/antigravity-oauth-token` when present. Raw OAuth tokens are
// never returned or retained, and OS Keychain is never accessed.
func ReadAntigravityPublicIdentityInAppDataDir(appDataDir string) (AntigravityPublicIdentity, bool) {
	trimmed := strings.TrimSpace(appDataDir)
	if trimmed == "" {
		return AntigravityPublicIdentity{}, false
	}
	root, err := openRealDirRoot(trimmed)
	if err != nil || root == nil {
		return AntigravityPublicIdentity{}, false
	}
	defer root.Close()
	data, err := readAntigravitySeedFileFromRoot(root, antigravityOAuthTokenFile)
	if err != nil || len(data) == 0 {
		return AntigravityPublicIdentity{}, false
	}
	return ParseAntigravityPublicIdentity(data)
}

// AntigravityAppDataTokenDigest returns a one-way SHA-256 hex digest of
// `<appDataDir>/antigravity-oauth-token` without returning raw token contents,
// and ok=false when the file is absent or unreadable. Callers use pre/post
// digests to detect whether a child `agy` process or wrapper actually created
// or modified the isolated token file.
func AntigravityAppDataTokenDigest(appDataDir string) (string, bool) {
	trimmed := strings.TrimSpace(appDataDir)
	if trimmed == "" {
		return "", false
	}
	root, err := openRealDirRoot(trimmed)
	if err != nil || root == nil {
		return "", false
	}
	defer root.Close()
	data, err := readAntigravitySeedFileFromRoot(root, antigravityOAuthTokenFile)
	if err != nil || data == nil {
		return "", false
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), true
}

// AntigravityRuntimeHomeTokenDigest returns a one-way SHA-256 hex digest of
// `<runtimeHome>/gemini/antigravity-cli/antigravity-oauth-token` when present.
func AntigravityRuntimeHomeTokenDigest(runtimeHome string) (string, bool) {
	trimmed := strings.TrimSpace(runtimeHome)
	if trimmed == "" {
		return "", false
	}
	return AntigravityAppDataTokenDigest(AntigravityAppDataDir(trimmed))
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

// ResolveAntigravityEffectivePublicIdentityInAppDataDir prefers the active
// token observed inside appDataDir (which captures wrapper-enforced accounts).
// When appDataDir holds a token without an email, the host identity's email is
// borrowed only when both identities are confirmed to represent the same
// account; a distinct wrapper account without an email preserves an empty
// email rather than borrowing the host account's email.
func ResolveAntigravityEffectivePublicIdentityInAppDataDir(appDataDir string, environment map[string]string) (AntigravityPublicIdentity, bool) {
	if strings.TrimSpace(appDataDir) != "" {
		if isolated, ok := ReadAntigravityPublicIdentityInAppDataDir(appDataDir); ok {
			if strings.TrimSpace(isolated.Email) != "" {
				return isolated, true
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
			return isolated, true
		}
	}
	return ReadAntigravityHostActivePublicIdentity(environment)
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
	if appDataTokenModified {
		return ResolveAntigravityEffectivePublicIdentityInAppDataDir(appDataDir, environment)
	}
	hostID, hostOK, keychainActive := ReadAntigravityHostActivePublicIdentityWithMode(environment)
	if keychainActive {
		return hostID, hostOK
	}
	return ResolveAntigravityEffectivePublicIdentityInAppDataDir(appDataDir, environment)
}

// ReadAntigravityHostActivePublicIdentity resolves the host's currently active
// Antigravity public identity without ever prompting OS Keychain or returning
// OAuth secrets. When macOS Keychain is active, it prefers Orca's active
// account metadata and never falls back to a stale local
// `antigravity-oauth-token` file.
func ReadAntigravityHostActivePublicIdentity(environment map[string]string) (AntigravityPublicIdentity, bool) {
	identity, ok, _ := ReadAntigravityHostActivePublicIdentityWithMode(environment)
	return identity, ok
}

// ReadAntigravityHostActivePublicIdentityWithMode returns the active host
// Antigravity identity along with keychainActive=true when macOS Keychain is
// the authoritative credential store for environment.
func ReadAntigravityHostActivePublicIdentityWithMode(environment map[string]string) (identity AntigravityPublicIdentity, ok bool, keychainActive bool) {
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return AntigravityPublicIdentity{}, false, false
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
			ctx, cancel := context.WithTimeout(context.Background(), antigravityKeychainTimeout)
			meta, status, _ := probeAntigravityKeychainMetadata(ctx)
			cancel()
			if status == AntigravityKeychainFound {
				orcaID, orcaStatus := resolveAntigravityOrcaActiveIdentity(environment, meta.Fingerprint())
				if orcaStatus == antigravityOrcaIdentityFound {
					return orcaID, true, true
				}
				return AntigravityPublicIdentity{}, false, true
			}
		}
	}
	localID, localOK := ReadAntigravityLocalPublicIdentity(environment)
	return localID, localOK, false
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
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return AntigravityPublicIdentity{}, false
	}
	data, err := readAntigravityOAuthTokenSeed(environment, sourceDir)
	if err != nil || len(data) == 0 {
		return AntigravityPublicIdentity{}, false
	}
	return ParseAntigravityPublicIdentity(data)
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
