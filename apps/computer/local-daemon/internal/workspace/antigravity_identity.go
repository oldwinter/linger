package workspace

import (
	"bytes"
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
	AccountKeyHash string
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

// ReadAntigravityLocalPublicIdentity performs a zero-prompt read of non-secret
// account metadata from the user's local antigravity-oauth-token file when
// present. It never accesses OS Keychain secrets and never retains tokens.
func ReadAntigravityLocalPublicIdentity(environment map[string]string) (AntigravityPublicIdentity, bool) {
	sourceDir := AntigravityUserAppDataDir(environment)
	if sourceDir == "" {
		return AntigravityPublicIdentity{}, false
	}
	data, err := readAntigravitySeedFile(sourceDir, antigravityOAuthTokenFile)
	if err != nil || len(data) == 0 {
		return AntigravityPublicIdentity{}, false
	}
	return ParseAntigravityPublicIdentity(data)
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
