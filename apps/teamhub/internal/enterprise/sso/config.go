package sso

import (
	"crypto/tls"
	"fmt"
	"strings"
	"time"
)

// ProviderPreset identifies common enterprise identity providers so callers can
// apply sensible claim-path defaults while preserving full manual overrides.
type ProviderPreset string

// Supported identity provider presets.
const (
	PresetGeneric  ProviderPreset = "generic"
	PresetKeycloak ProviderPreset = "keycloak"
	PresetOkta     ProviderPreset = "okta"
	PresetAzureAD  ProviderPreset = "azure_ad"
	PresetFeishu   ProviderPreset = "feishu"
	PresetWeCom    ProviderPreset = "wecom"
	PresetAuthing  ProviderPreset = "authing"
)

// Endpoints holds resolved OIDC provider endpoints after applying discovery and
// manual overrides.
type Endpoints struct {
	Issuer                string
	AuthorizationEndpoint string
	TokenEndpoint         string
	JWKSUri               string
	UserInfoEndpoint      string
}

// ProviderConfig configures an OIDC SSO identity provider client.
type ProviderConfig struct {
	// Preset optionally selects provider-specific claim mapping defaults.
	Preset ProviderPreset
	// IssuerURL is the expected OIDC issuer identifier (iss claim) and discovery base URL.
	IssuerURL string
	// ClientID is the OAuth2 / OIDC client identifier (expected aud claim).
	ClientID string
	// ClientSecret is optional for confidential clients during code exchange.
	ClientSecret string
	// RedirectURL is the callback URI registered with the identity provider.
	RedirectURL string
	// Scopes specifies requested OAuth2 scopes; defaults to ["openid", "profile", "email"].
	Scopes []string

	// Manual endpoint overrides for IdPs without standard discovery or air-gapped setups.
	AuthorizationEndpoint string
	TokenEndpoint         string
	JWKSEndpoint          string
	UserInfoEndpoint      string

	// StaticJWKSJSON embeds an offline JWKS JSON document so ID token signatures
	// can be verified in air-gapped networks without fetching remote JWKS.
	StaticJWKSJSON string

	// AllowPrivateLANIssuer permits RFC1918, ULA, and loopback IdP endpoints
	// while still hard-blocking cloud IMDS addresses and non-HTTP(S) schemes.
	AllowPrivateLANIssuer bool
	// RequireHTTPS rejects plain http:// endpoints when true.
	RequireHTTPS bool
	// TLSConfig optionally provides custom root CAs for private enterprise PKI.
	TLSConfig *tls.Config

	// AllowedClockSkew specifies leeway for exp, nbf, and iat checks (defaults to 2m).
	AllowedClockSkew time.Duration
	// MaxTokenAge optionally rejects ID tokens whose iat is older than this limit.
	MaxTokenAge time.Duration
	// JWKSCacheTTL controls how long remote JWKS keys stay cached (defaults to 15m).
	JWKSCacheTTL time.Duration
	// DiscoveryCacheTTL controls how long discovery metadata stays cached (defaults to 30m).
	DiscoveryCacheTTL time.Duration
	// RequestTimeout bounds outbound OIDC HTTP calls (defaults to 15s).
	RequestTimeout time.Duration

	// RoleMapping defines how ID token group and role claims map to Linger RBAC roles.
	RoleMapping RoleMappingConfig
}

const (
	defaultClockSkew         = 2 * time.Minute
	defaultJWKSCacheTTL      = 15 * time.Minute
	defaultDiscoveryCacheTTL = 30 * time.Minute
)

// Validate checks ProviderConfig fields and SSRF constraints on statically
// configured endpoints.
func (c ProviderConfig) Validate() error {
	if strings.TrimSpace(c.IssuerURL) == "" {
		return fmt.Errorf("%w: issuer_url is required", ErrInvalidConfig)
	}
	if strings.TrimSpace(c.ClientID) == "" {
		return fmt.Errorf("%w: client_id is required", ErrInvalidConfig)
	}
	policy := c.ssrfPolicy()
	if _, err := ValidateEndpointURL(c.IssuerURL, policy); err != nil {
		return fmt.Errorf("issuer_url: %w", err)
	}
	if c.AuthorizationEndpoint != "" {
		if _, err := ValidateEndpointURL(c.AuthorizationEndpoint, policy); err != nil {
			return fmt.Errorf("authorization_endpoint: %w", err)
		}
	}
	if c.TokenEndpoint != "" {
		if _, err := ValidateEndpointURL(c.TokenEndpoint, policy); err != nil {
			return fmt.Errorf("token_endpoint: %w", err)
		}
	}
	if c.JWKSEndpoint != "" {
		if _, err := ValidateEndpointURL(c.JWKSEndpoint, policy); err != nil {
			return fmt.Errorf("jwks_endpoint: %w", err)
		}
	}
	if c.UserInfoEndpoint != "" {
		if _, err := ValidateEndpointURL(c.UserInfoEndpoint, policy); err != nil {
			return fmt.Errorf("userinfo_endpoint: %w", err)
		}
	}
	if c.AllowedClockSkew < 0 {
		return fmt.Errorf("%w: allowed_clock_skew must be non-negative", ErrInvalidConfig)
	}
	if c.MaxTokenAge < 0 {
		return fmt.Errorf("%w: max_token_age must be non-negative", ErrInvalidConfig)
	}
	return nil
}

func (c ProviderConfig) normalized() ProviderConfig {
	out := c
	out.IssuerURL = strings.TrimSpace(out.IssuerURL)
	out.ClientID = strings.TrimSpace(out.ClientID)
	out.RedirectURL = strings.TrimSpace(out.RedirectURL)
	out.AuthorizationEndpoint = strings.TrimSpace(out.AuthorizationEndpoint)
	out.TokenEndpoint = strings.TrimSpace(out.TokenEndpoint)
	out.JWKSEndpoint = strings.TrimSpace(out.JWKSEndpoint)
	out.UserInfoEndpoint = strings.TrimSpace(out.UserInfoEndpoint)
	out.StaticJWKSJSON = strings.TrimSpace(out.StaticJWKSJSON)

	if len(out.Scopes) == 0 {
		out.Scopes = []string{"openid", "profile", "email"}
	} else {
		scopes := make([]string, 0, len(out.Scopes)+1)
		hasOpenID := false
		for _, s := range out.Scopes {
			s = strings.TrimSpace(s)
			if s == "" {
				continue
			}
			if s == "openid" {
				hasOpenID = true
			}
			scopes = append(scopes, s)
		}
		if !hasOpenID {
			scopes = append([]string{"openid"}, scopes...)
		}
		out.Scopes = scopes
	}
	if out.AllowedClockSkew == 0 {
		out.AllowedClockSkew = defaultClockSkew
	}
	if out.JWKSCacheTTL <= 0 {
		out.JWKSCacheTTL = defaultJWKSCacheTTL
	}
	if out.DiscoveryCacheTTL <= 0 {
		out.DiscoveryCacheTTL = defaultDiscoveryCacheTTL
	}
	if out.RequestTimeout <= 0 {
		out.RequestTimeout = defaultRequestTimeout
	}
	if len(out.RoleMapping.ClaimPaths) == 0 {
		out.RoleMapping.ClaimPaths = defaultClaimPathsForPreset(out.Preset, out.ClientID)
	}
	if !IsValidRole(out.RoleMapping.DefaultRole) {
		out.RoleMapping.DefaultRole = RoleMember
	}
	return out
}

func (c ProviderConfig) ssrfPolicy() SSRFPolicy {
	return SSRFPolicy{
		AllowPrivateLANIssuer: c.AllowPrivateLANIssuer,
		RequireHTTPS:          c.RequireHTTPS,
		RequestTimeout:        c.RequestTimeout,
		TLSConfig:             c.TLSConfig,
	}
}

func defaultClaimPathsForPreset(preset ProviderPreset, clientID string) []string {
	switch preset {
	case PresetKeycloak:
		paths := []string{"realm_access.roles", "groups", "roles"}
		if clientID != "" {
			paths = append(paths, "resource_access."+clientID+".roles")
		}
		return paths
	case PresetAzureAD:
		return []string{"roles", "groups", "wids"}
	case PresetOkta:
		return []string{"groups", "roles"}
	case PresetFeishu:
		return []string{"groups", "roles", "department_ids", "open_department_ids"}
	case PresetWeCom:
		return []string{"groups", "roles", "department", "departments"}
	case PresetAuthing:
		return []string{"roles", "groups", "role_codes"}
	default:
		return []string{"groups", "roles", "realm_access.roles"}
	}
}
