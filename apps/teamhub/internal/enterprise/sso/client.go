package sso

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	maxDiscoveryResponseBytes = 1 << 20
	maxTokenResponseBytes     = 1 << 20
)

// DiscoveryDocument represents the subset of OpenID Connect Discovery 1.0
// metadata required for authentication and token verification.
type DiscoveryDocument struct {
	Issuer                string `json:"issuer"`
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
	JWKSUri               string `json:"jwks_uri"`
	UserInfoEndpoint      string `json:"userinfo_endpoint,omitempty"`
	EndSessionEndpoint    string `json:"end_session_endpoint,omitempty"`
}

// AuthRequest holds the state, nonce, PKCE verifier/challenge, and redirect URL
// generated when initiating an OIDC authorization code flow.
type AuthRequest struct {
	State               string
	Nonce               string
	CodeVerifier        string
	CodeChallenge       string
	CodeChallengeMethod string
	AuthorizationURL    string
	CreatedAt           time.Time
}

// TokenResponse represents the OAuth2 / OIDC token endpoint response payload.
type TokenResponse struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	IDToken      string `json:"id_token"`
	RefreshToken string `json:"refresh_token,omitempty"`
	ExpiresIn    int64  `json:"expires_in,omitempty"`
	Scope        string `json:"scope,omitempty"`
}

// AuthResult holds the verified identity claims, resolved RBAC role, and raw
// token response returned by CompleteAuth.
type AuthResult struct {
	Claims *IDTokenClaims
	Role   Role
	Tokens *TokenResponse
}

// ClientOption customizes an OIDC Client at construction time.
type ClientOption func(*Client)

// WithClock overrides the clock used for token verification and cache TTLs.
func WithClock(now func() time.Time) ClientOption {
	return func(c *Client) {
		if now != nil {
			c.now = now
		}
	}
}

// WithResolver overrides the DNS resolver used by the SSRF-hardened HTTP client.
func WithResolver(resolver IPResolver) ClientOption {
	return func(c *Client) {
		if resolver != nil {
			c.resolver = resolver
		}
	}
}

// WithMinJWKSRefreshInterval overrides the forced-refresh cooldown on the JWKS cache.
func WithMinJWKSRefreshInterval(d time.Duration) ClientOption {
	return func(c *Client) {
		c.minJWKSRefreshInterval = &d
	}
}

type cachedDiscovery struct {
	endpoints Endpoints
	expiresAt time.Time
}

// Client orchestrates OIDC discovery, PKCE S256 authorization requests,
// authorization code exchange, JWKS caching (or air-gapped static JWKS),
// ID token signature verification, and RBAC role mapping.
type Client struct {
	cfg                    ProviderConfig
	policy                 SSRFPolicy
	resolver               IPResolver
	httpClient             *http.Client
	tokenHTTPClient        *http.Client
	staticKeySet           *KeySet
	jwksCache              *JWKSCache
	now                    func() time.Time
	minJWKSRefreshInterval *time.Duration

	discoveryMu sync.RWMutex
	discovery   *cachedDiscovery
}

// NewClient validates cfg and creates a new SSRF-hardened OIDC Client. If
// cfg.StaticJWKSJSON is configured, it is parsed eagerly so invalid offline key
// bundles fail fast at startup.
func NewClient(cfg ProviderConfig, opts ...ClientOption) (*Client, error) {
	norm := cfg.normalized()
	if err := norm.Validate(); err != nil {
		return nil, err
	}

	var staticKeys *KeySet
	if norm.StaticJWKSJSON != "" {
		ks, err := ParseJWKS([]byte(norm.StaticJWKSJSON))
		if err != nil {
			return nil, fmt.Errorf("static_jwks_json: %w", err)
		}
		staticKeys = ks
	}

	c := &Client{
		cfg:          norm,
		staticKeySet: staticKeys,
		now:          time.Now,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(c)
		}
	}

	policy := norm.ssrfPolicy()
	policy.Resolver = c.resolver
	c.policy = policy
	c.httpClient = NewSafeHTTPClient(policy)
	tokenClient := *c.httpClient
	tokenClient.CheckRedirect = func(req *http.Request, _ []*http.Request) error {
		if _, err := ValidateEndpointURL(req.URL.String(), policy); err != nil {
			return err
		}
		return fmt.Errorf("%w: redirects are forbidden on token endpoint", ErrSSRFBlocked)
	}
	c.tokenHTTPClient = &tokenClient
	c.jwksCache = NewJWKSCache(c.httpClient, norm.JWKSCacheTTL, c.now)
	if c.minJWKSRefreshInterval != nil {
		c.jwksCache.SetMinRefreshInterval(*c.minJWKSRefreshInterval)
	}
	return c, nil
}

// Config returns the normalized provider configuration held by the client.
func (c *Client) Config() ProviderConfig {
	return c.cfg
}

// Discover resolves OIDC endpoints by merging manual overrides over cached
// OpenID Connect discovery metadata. When all required endpoints are supplied
// manually (and either StaticJWKSJSON or JWKSEndpoint is set), no discovery
// HTTP call is made.
func (c *Client) Discover(ctx context.Context) (*Endpoints, error) {
	if c.hasCompleteManualEndpoints() {
		return &Endpoints{
			Issuer:                c.cfg.IssuerURL,
			AuthorizationEndpoint: c.cfg.AuthorizationEndpoint,
			TokenEndpoint:         c.cfg.TokenEndpoint,
			JWKSUri:               c.cfg.JWKSEndpoint,
			UserInfoEndpoint:      c.cfg.UserInfoEndpoint,
		}, nil
	}

	now := c.now()
	c.discoveryMu.RLock()
	if c.discovery != nil && now.Before(c.discovery.expiresAt) {
		ep := c.discovery.endpoints
		c.discoveryMu.RUnlock()
		return &ep, nil
	}
	c.discoveryMu.RUnlock()

	doc, err := c.fetchDiscovery(ctx)
	if err != nil {
		return nil, err
	}

	ep := Endpoints{
		Issuer:                c.cfg.IssuerURL,
		AuthorizationEndpoint: firstNonEmpty(c.cfg.AuthorizationEndpoint, doc.AuthorizationEndpoint),
		TokenEndpoint:         firstNonEmpty(c.cfg.TokenEndpoint, doc.TokenEndpoint),
		JWKSUri:               firstNonEmpty(c.cfg.JWKSEndpoint, doc.JWKSUri),
		UserInfoEndpoint:      firstNonEmpty(c.cfg.UserInfoEndpoint, doc.UserInfoEndpoint),
	}
	if err := c.validateDiscoveredEndpoints(ep); err != nil {
		return nil, err
	}

	c.discoveryMu.Lock()
	c.discovery = &cachedDiscovery{
		endpoints: ep,
		expiresAt: c.now().Add(c.cfg.DiscoveryCacheTTL),
	}
	c.discoveryMu.Unlock()
	return &ep, nil
}

// BuildAuthRequest generates fresh state, nonce, and PKCE S256 parameters and
// constructs the IdP authorization redirect URL.
func (c *Client) BuildAuthRequest(ctx context.Context) (*AuthRequest, error) {
	if c.cfg.RedirectURL == "" {
		return nil, fmt.Errorf("%w: redirect_url is required for authorization requests", ErrInvalidConfig)
	}
	ep, err := c.Discover(ctx)
	if err != nil {
		return nil, err
	}
	if ep.AuthorizationEndpoint == "" {
		return nil, fmt.Errorf("%w: authorization_endpoint is empty", ErrDiscoveryFailed)
	}

	state, err := GenerateState()
	if err != nil {
		return nil, err
	}
	nonce, err := GenerateNonce()
	if err != nil {
		return nil, err
	}
	pkce, err := GeneratePKCE()
	if err != nil {
		return nil, err
	}

	authURL, err := url.Parse(ep.AuthorizationEndpoint)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid authorization_endpoint: %w", ErrDiscoveryFailed, err)
	}
	q := authURL.Query()
	q.Set("response_type", "code")
	q.Set("client_id", c.cfg.ClientID)
	q.Set("redirect_uri", c.cfg.RedirectURL)
	q.Set("scope", strings.Join(c.cfg.Scopes, " "))
	q.Set("state", state)
	q.Set("nonce", nonce)
	q.Set("code_challenge", pkce.CodeChallenge)
	q.Set("code_challenge_method", pkce.CodeChallengeMethod)
	authURL.RawQuery = q.Encode()

	return &AuthRequest{
		State:               state,
		Nonce:               nonce,
		CodeVerifier:        pkce.CodeVerifier,
		CodeChallenge:       pkce.CodeChallenge,
		CodeChallengeMethod: pkce.CodeChallengeMethod,
		AuthorizationURL:    authURL.String(),
		CreatedAt:           c.now().UTC(),
	}, nil
}

// ExchangeCode exchanges an authorization code and PKCE verifier at the OIDC
// token endpoint using the SSRF-hardened HTTP client.
func (c *Client) ExchangeCode(ctx context.Context, code, codeVerifier string) (*TokenResponse, error) {
	if strings.TrimSpace(code) == "" {
		return nil, fmt.Errorf("%w: empty authorization code", ErrTokenExchangeFailed)
	}
	if !isValidPKCEVerifier(codeVerifier) {
		return nil, fmt.Errorf("%w: invalid code_verifier", ErrInvalidPKCE)
	}
	if c.cfg.RedirectURL == "" {
		return nil, fmt.Errorf("%w: redirect_url is required for token exchange", ErrInvalidConfig)
	}
	ep, err := c.Discover(ctx)
	if err != nil {
		return nil, err
	}
	if ep.TokenEndpoint == "" {
		return nil, fmt.Errorf("%w: token_endpoint is empty", ErrDiscoveryFailed)
	}

	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", code)
	form.Set("redirect_uri", c.cfg.RedirectURL)
	form.Set("client_id", c.cfg.ClientID)
	form.Set("code_verifier", codeVerifier)
	if c.cfg.ClientSecret != "" {
		form.Set("client_secret", c.cfg.ClientSecret)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ep.TokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fmt.Errorf("%w: build token request: %w", ErrTokenExchangeFailed, err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := c.tokenHTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrTokenExchangeFailed, err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxTokenResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read token response: %w", ErrTokenExchangeFailed, err)
	}
	if len(body) > maxTokenResponseBytes {
		return nil, fmt.Errorf("%w: token response exceeds %d bytes", ErrTokenExchangeFailed, maxTokenResponseBytes)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("%w: HTTP %d", ErrTokenExchangeFailed, resp.StatusCode)
	}

	var tokenResp TokenResponse
	if err := json.Unmarshal(body, &tokenResp); err != nil {
		return nil, fmt.Errorf("%w: decode token response: %w", ErrTokenExchangeFailed, err)
	}
	if strings.TrimSpace(tokenResp.IDToken) == "" {
		return nil, fmt.Errorf("%w: token response missing id_token", ErrTokenExchangeFailed)
	}
	return &tokenResp, nil
}

// VerifyIDToken verifies a raw compact JWS ID token against the configured
// static JWKS (zero network I/O) or cached remote JWKS (with a single forced
// refresh on key rotation).
func (c *Client) VerifyIDToken(ctx context.Context, rawIDToken, expectedNonce string) (*IDTokenClaims, error) {
	opts := VerifyOptions{
		Issuer:      c.cfg.IssuerURL,
		Audience:    c.cfg.ClientID,
		Nonce:       expectedNonce,
		Now:         c.now,
		ClockSkew:   c.cfg.AllowedClockSkew,
		MaxTokenAge: c.cfg.MaxTokenAge,
	}

	if c.staticKeySet != nil {
		return VerifyIDToken(rawIDToken, c.staticKeySet, opts)
	}

	jwksURI, err := c.resolveJWKSURI(ctx)
	if err != nil {
		return nil, err
	}
	keySet, err := c.jwksCache.Get(ctx, jwksURI, false)
	if err != nil {
		return nil, err
	}
	claims, err := VerifyIDToken(rawIDToken, keySet, opts)
	if err == nil {
		return claims, nil
	}
	if !errors.Is(err, ErrKeyNotFound) {
		return nil, err
	}

	// Retry once with a forced JWKS refresh in case the IdP rotated signing keys.
	refreshed, refreshErr := c.jwksCache.Get(ctx, jwksURI, true)
	if refreshErr != nil {
		return nil, refreshErr
	}
	return VerifyIDToken(rawIDToken, refreshed, opts)
}

// CompleteAuth executes the full callback verification: validates state,
// exchanges the authorization code with the PKCE verifier, verifies the ID
// token signature and claims (including nonce), and maps claims to an RBAC role.
func (c *Client) CompleteAuth(ctx context.Context, authReq *AuthRequest, callbackState, code string) (*AuthResult, error) {
	if authReq == nil {
		return nil, fmt.Errorf("%w: nil auth request", ErrInvalidConfig)
	}
	if err := VerifyState(authReq.State, callbackState); err != nil {
		return nil, err
	}
	tokens, err := c.ExchangeCode(ctx, code, authReq.CodeVerifier)
	if err != nil {
		return nil, err
	}
	claims, err := c.VerifyIDToken(ctx, tokens.IDToken, authReq.Nonce)
	if err != nil {
		return nil, err
	}
	return &AuthResult{
		Claims: claims,
		Role:   MapRole(claims, c.cfg.RoleMapping),
		Tokens: tokens,
	}, nil
}

// MapRole maps validated claims to an enterprise RBAC role using the client's
// configured role mapping rules.
func (c *Client) MapRole(claims *IDTokenClaims) Role {
	return MapRole(claims, c.cfg.RoleMapping)
}

func (c *Client) hasCompleteManualEndpoints() bool {
	if c.cfg.AuthorizationEndpoint == "" || c.cfg.TokenEndpoint == "" {
		return false
	}
	return c.staticKeySet != nil || c.cfg.JWKSEndpoint != ""
}

func (c *Client) resolveJWKSURI(ctx context.Context) (string, error) {
	if c.cfg.JWKSEndpoint != "" {
		return c.cfg.JWKSEndpoint, nil
	}
	ep, err := c.Discover(ctx)
	if err != nil {
		return "", err
	}
	if ep.JWKSUri == "" {
		return "", fmt.Errorf("%w: jwks_uri is empty", ErrDiscoveryFailed)
	}
	return ep.JWKSUri, nil
}

func (c *Client) fetchDiscovery(ctx context.Context) (*DiscoveryDocument, error) {
	discoveryURL := strings.TrimRight(c.cfg.IssuerURL, "/") + "/.well-known/openid-configuration"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, discoveryURL, http.NoBody)
	if err != nil {
		return nil, fmt.Errorf("%w: build request: %w", ErrDiscoveryFailed, err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := c.tokenHTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrDiscoveryFailed, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: HTTP %d", ErrDiscoveryFailed, resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxDiscoveryResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read body: %w", ErrDiscoveryFailed, err)
	}
	if len(body) > maxDiscoveryResponseBytes {
		return nil, fmt.Errorf("%w: response exceeds %d bytes", ErrDiscoveryFailed, maxDiscoveryResponseBytes)
	}

	var doc DiscoveryDocument
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, fmt.Errorf("%w: decode metadata: %w", ErrDiscoveryFailed, err)
	}
	if doc.Issuer != "" && doc.Issuer != c.cfg.IssuerURL {
		return nil, fmt.Errorf("%w: discovery issuer %q does not match configured %q", ErrDiscoveryFailed, doc.Issuer, c.cfg.IssuerURL)
	}
	return &doc, nil
}

func (c *Client) validateDiscoveredEndpoints(ep Endpoints) error {
	if ep.AuthorizationEndpoint != "" {
		if _, err := ValidateEndpointURL(ep.AuthorizationEndpoint, c.policy); err != nil {
			return fmt.Errorf("%w: authorization_endpoint: %w", ErrDiscoveryFailed, err)
		}
	}
	if ep.TokenEndpoint != "" {
		if _, err := ValidateEndpointURL(ep.TokenEndpoint, c.policy); err != nil {
			return fmt.Errorf("%w: token_endpoint: %w", ErrDiscoveryFailed, err)
		}
	}
	if ep.JWKSUri != "" {
		if _, err := ValidateEndpointURL(ep.JWKSUri, c.policy); err != nil {
			return fmt.Errorf("%w: jwks_uri: %w", ErrDiscoveryFailed, err)
		}
	}
	if ep.UserInfoEndpoint != "" {
		if _, err := ValidateEndpointURL(ep.UserInfoEndpoint, c.policy); err != nil {
			return fmt.Errorf("%w: userinfo_endpoint: %w", ErrDiscoveryFailed, err)
		}
	}
	return nil
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
