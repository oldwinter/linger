package service

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/sso"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

const (
	oidcStateTTL        = 10 * time.Minute
	oidcCookieBytes     = 32
	sessionTokenBytes   = 32
	oidcVerifierAADName = "pkce_verifier"
	ssoSecretAADName    = "client_secret"
)

// OIDCStateCookieName is the short-lived HttpOnly SameSite=Lax browser cookie
// bound to an in-flight OIDC authorization state to prevent login CSRF.
const OIDCStateCookieName = "linger_oidc_bind"

type sealedOIDCPayload struct {
	Verifier   string `json:"verifier"`
	CookieHash string `json:"cookie_hash"`
}

// CreateSSOProviderInput carries fields for configuring a new SSO provider.
type CreateSSOProviderInput struct {
	Slug                   string
	DisplayName            string
	Protocol               string
	Enabled                bool
	IssuerURL              string
	AuthorizationEndpoint  string
	TokenEndpoint          string
	UserinfoEndpoint       string
	JWKSUri                string
	ClientID               string
	ClientSecret           string
	Scopes                 []string
	AllowedEmailDomains    []string
	DefaultRole            string
	RoleClaimName          string
	RoleMapping            map[string]string
	JITProvisioningEnabled bool
	EnforceSSOOnly         bool
	ExtraConfig            map[string]any
}

// UpdateSSOProviderInput carries partial updates for an existing SSO provider.
type UpdateSSOProviderInput struct {
	DisplayName            *string
	Enabled                *bool
	IssuerURL              *string
	AuthorizationEndpoint  *string
	TokenEndpoint          *string
	UserinfoEndpoint       *string
	JWKSUri                *string
	ClientID               *string
	ClientSecret           *string
	Scopes                 *[]string
	AllowedEmailDomains    *[]string
	DefaultRole            *string
	RoleClaimName          *string
	RoleMapping            *map[string]string
	JITProvisioningEnabled *bool
	EnforceSSOOnly         *bool
	ExtraConfig            *map[string]any
}

// ListPublicSSOProviders returns enabled SSO providers for login screens.
func (s *Service) ListPublicSSOProviders(ctx context.Context) ([]PublicSSOProvider, error) {
	if !s.ModeEnabled() {
		return []PublicSSOProvider{}, nil
	}
	return s.repo.ListEnabledSSOProvidersPublic(ctx)
}

// ListSSOProviders returns all configured SSO providers for tenantID.
func (s *Service) ListSSOProviders(ctx context.Context, tenantID string) ([]SSOProvider, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	return s.repo.ListSSOProviders(ctx, org.ID)
}

// CreateSSOProvider validates and persists a new enterprise SSO provider.
func (s *Service) CreateSSOProvider(ctx context.Context, tenantID string, in CreateSSOProviderInput, actor AuditActor) (SSOProvider, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return SSOProvider{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return SSOProvider{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return SSOProvider{}, mapLicenseActionError(err)
	}
	requiredMod := license.ModuleSSO
	if strings.TrimSpace(in.Protocol) == "ldap" {
		requiredMod = license.ModuleLDAP
	}
	if !decision.HasModule(requiredMod) {
		return SSOProvider{}, fmt.Errorf("%w: %s", ErrModuleNotLicensed, requiredMod)
	}

	slug := strings.TrimSpace(in.Slug)
	if !orgSlugRegexp.MatchString(slug) {
		return SSOProvider{}, fmt.Errorf("%w: slug must match ^[a-z0-9][a-z0-9_-]{1,62}$", ErrInvalidInput)
	}
	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" || len([]rune(displayName)) > 120 || !isValidEnterpriseText(displayName) {
		return SSOProvider{}, fmt.Errorf("%w: display_name must be 1..120 valid UTF-8 characters without NUL bytes", ErrInvalidInput)
	}
	if err := validateEnterpriseStrings(
		in.IssuerURL, in.AuthorizationEndpoint, in.TokenEndpoint,
		in.UserinfoEndpoint, in.JWKSUri, in.ClientID, in.ClientSecret, in.RoleClaimName,
	); err != nil {
		return SSOProvider{}, err
	}
	if err := validateEnterpriseStrings(in.Scopes...); err != nil {
		return SSOProvider{}, err
	}
	if err := validateEnterpriseStrings(in.AllowedEmailDomains...); err != nil {
		return SSOProvider{}, err
	}
	for k, v := range in.RoleMapping {
		if err := validateEnterpriseStrings(k, v); err != nil {
			return SSOProvider{}, err
		}
	}
	if err := validateEnterpriseJSONValues(in.ExtraConfig); err != nil {
		return SSOProvider{}, err
	}
	protocol := strings.TrimSpace(in.Protocol)
	switch protocol {
	case "oidc", "saml", "ldap":
	default:
		return SSOProvider{}, fmt.Errorf("%w: unsupported SSO protocol %q", ErrInvalidInput, protocol)
	}

	defaultRole := strings.TrimSpace(in.DefaultRole)
	if defaultRole == "" {
		defaultRole = RoleMember
	}
	switch defaultRole {
	case RoleAdmin, RoleSecurityAdmin, RoleAuditor, RoleMember:
	default:
		return SSOProvider{}, fmt.Errorf("%w: default_role cannot be %q", ErrInvalidInput, defaultRole)
	}

	roleClaimName := strings.TrimSpace(in.RoleClaimName)
	if roleClaimName == "" {
		roleClaimName = "groups"
	}
	scopes := in.Scopes
	if len(scopes) == 0 {
		scopes = []string{"openid", "profile", "email"}
	}

	providerID := idgen.New("sso")
	var encryptedSecret string
	if strings.TrimSpace(in.ClientSecret) != "" {
		var encErr error
		encryptedSecret, encErr = s.encryptSecret("enterprise_sso_providers", tenantID, providerID, ssoSecretAADName, in.ClientSecret)
		if encErr != nil {
			return SSOProvider{}, encErr
		}
	}

	provider := SSOProvider{
		ID:                     providerID,
		OrgID:                  org.ID,
		TenantID:               tenantID,
		Slug:                   slug,
		DisplayName:            displayName,
		Protocol:               protocol,
		Enabled:                in.Enabled,
		IssuerURL:              strings.TrimSpace(in.IssuerURL),
		AuthorizationEndpoint:  strings.TrimSpace(in.AuthorizationEndpoint),
		TokenEndpoint:          strings.TrimSpace(in.TokenEndpoint),
		UserinfoEndpoint:       strings.TrimSpace(in.UserinfoEndpoint),
		JWKSUri:                strings.TrimSpace(in.JWKSUri),
		ClientID:               strings.TrimSpace(in.ClientID),
		ClientSecretEncrypted:  encryptedSecret,
		HasClientSecret:        encryptedSecret != "",
		Scopes:                 cloneStrings(scopes),
		AllowedEmailDomains:    normalizeEmailDomains(in.AllowedEmailDomains),
		DefaultRole:            defaultRole,
		RoleClaimName:          roleClaimName,
		RoleMapping:            sanitizeRoleMapping(in.RoleMapping),
		JITProvisioningEnabled: in.JITProvisioningEnabled,
		EnforceSSOOnly:         in.EnforceSSOOnly,
		ExtraConfig:            in.ExtraConfig,
		CreatedByAccountID:     actor.AccountID,
	}

	if protocol == "oidc" && (provider.Enabled || provider.IssuerURL != "") {
		if _, err := s.buildOIDCClient(provider, ""); err != nil {
			return SSOProvider{}, fmt.Errorf("%w: %w", ErrInvalidInput, err)
		}
	}

	created, err := s.repo.CreateSSOProvider(ctx, provider)
	if err != nil {
		return SSOProvider{}, err
	}
	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "auth",
		Action:     "sso.provider_created",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_sso_provider",
		TargetID:   created.ID,
		Metadata: map[string]any{
			"provider_type": created.Protocol,
			"idp_issuer":    created.IssuerURL,
		},
	})
	return created, nil
}

// UpdateSSOProvider validates and updates an existing enterprise SSO provider.
func (s *Service) UpdateSSOProvider(ctx context.Context, tenantID, providerID string, in UpdateSSOProviderInput, actor AuditActor) (SSOProvider, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return SSOProvider{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return SSOProvider{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return SSOProvider{}, mapLicenseActionError(err)
	}
	if !isValidEnterpriseText(providerID) {
		return SSOProvider{}, fmt.Errorf("%w: provider_id contains invalid characters", ErrInvalidInput)
	}
	cur, err := s.repo.GetSSOProviderByID(ctx, org.ID, providerID)
	if err != nil {
		return SSOProvider{}, err
	}
	requiredMod := license.ModuleSSO
	if cur.Protocol == "ldap" {
		requiredMod = license.ModuleLDAP
	}
	if !decision.HasModule(requiredMod) {
		return SSOProvider{}, fmt.Errorf("%w: %s", ErrModuleNotLicensed, requiredMod)
	}

	if in.DisplayName != nil {
		name := strings.TrimSpace(*in.DisplayName)
		if name == "" || len([]rune(name)) > 120 || !isValidEnterpriseText(name) {
			return SSOProvider{}, fmt.Errorf("%w: display_name must be 1..120 valid UTF-8 characters without NUL bytes", ErrInvalidInput)
		}
		cur.DisplayName = name
	}
	for _, opt := range []*string{
		in.IssuerURL, in.AuthorizationEndpoint, in.TokenEndpoint,
		in.UserinfoEndpoint, in.JWKSUri, in.ClientID, in.ClientSecret, in.RoleClaimName,
	} {
		if opt != nil && !isValidEnterpriseText(*opt) {
			return SSOProvider{}, fmt.Errorf("%w: SSO provider fields cannot contain NUL bytes or invalid UTF-8", ErrInvalidInput)
		}
	}
	if in.Scopes != nil {
		if err := validateEnterpriseStrings(*in.Scopes...); err != nil {
			return SSOProvider{}, err
		}
	}
	if in.AllowedEmailDomains != nil {
		if err := validateEnterpriseStrings(*in.AllowedEmailDomains...); err != nil {
			return SSOProvider{}, err
		}
	}
	if in.RoleMapping != nil {
		for k, v := range *in.RoleMapping {
			if err := validateEnterpriseStrings(k, v); err != nil {
				return SSOProvider{}, err
			}
		}
	}
	if in.ExtraConfig != nil {
		if err := validateEnterpriseJSONValues(*in.ExtraConfig); err != nil {
			return SSOProvider{}, err
		}
	}
	if in.Enabled != nil {
		cur.Enabled = *in.Enabled
	}
	if in.IssuerURL != nil {
		cur.IssuerURL = strings.TrimSpace(*in.IssuerURL)
	}
	if in.AuthorizationEndpoint != nil {
		cur.AuthorizationEndpoint = strings.TrimSpace(*in.AuthorizationEndpoint)
	}
	if in.TokenEndpoint != nil {
		cur.TokenEndpoint = strings.TrimSpace(*in.TokenEndpoint)
	}
	if in.UserinfoEndpoint != nil {
		cur.UserinfoEndpoint = strings.TrimSpace(*in.UserinfoEndpoint)
	}
	if in.JWKSUri != nil {
		cur.JWKSUri = strings.TrimSpace(*in.JWKSUri)
	}
	if in.ClientID != nil {
		cur.ClientID = strings.TrimSpace(*in.ClientID)
	}
	if in.ClientSecret != nil {
		if strings.TrimSpace(*in.ClientSecret) == "" {
			cur.ClientSecretEncrypted = ""
		} else {
			enc, encErr := s.encryptSecret("enterprise_sso_providers", tenantID, providerID, ssoSecretAADName, *in.ClientSecret)
			if encErr != nil {
				return SSOProvider{}, encErr
			}
			cur.ClientSecretEncrypted = enc
		}
	}
	if in.Scopes != nil {
		cur.Scopes = cloneStrings(*in.Scopes)
	}
	if in.AllowedEmailDomains != nil {
		cur.AllowedEmailDomains = normalizeEmailDomains(*in.AllowedEmailDomains)
	}
	if in.DefaultRole != nil {
		role := strings.TrimSpace(*in.DefaultRole)
		switch role {
		case RoleAdmin, RoleSecurityAdmin, RoleAuditor, RoleMember:
			cur.DefaultRole = role
		default:
			return SSOProvider{}, fmt.Errorf("%w: invalid default_role %q", ErrInvalidInput, role)
		}
	}
	if in.RoleClaimName != nil {
		cur.RoleClaimName = strings.TrimSpace(*in.RoleClaimName)
	}
	if in.RoleMapping != nil {
		cur.RoleMapping = sanitizeRoleMapping(*in.RoleMapping)
	}
	if in.JITProvisioningEnabled != nil {
		cur.JITProvisioningEnabled = *in.JITProvisioningEnabled
	}
	if in.EnforceSSOOnly != nil {
		cur.EnforceSSOOnly = *in.EnforceSSOOnly
	}
	if in.ExtraConfig != nil {
		cur.ExtraConfig = *in.ExtraConfig
	}

	if cur.Protocol == "oidc" && (cur.Enabled || cur.IssuerURL != "") {
		if _, err := s.buildOIDCClient(cur, ""); err != nil {
			return SSOProvider{}, fmt.Errorf("%w: %w", ErrInvalidInput, err)
		}
	}

	updated, err := s.repo.UpdateSSOProvider(ctx, cur)
	if err != nil {
		return SSOProvider{}, err
	}
	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "auth",
		Action:     "sso.provider_updated",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_sso_provider",
		TargetID:   updated.ID,
		Metadata: map[string]any{
			"provider_type": updated.Protocol,
		},
	})
	return updated, nil
}

// DeleteSSOProvider deletes an enterprise SSO provider.
func (s *Service) DeleteSSOProvider(ctx context.Context, tenantID, providerID string, actor AuditActor) error {
	if !isValidEnterpriseText(providerID) {
		return fmt.Errorf("%w: provider_id contains invalid characters", ErrInvalidInput)
	}
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return mapLicenseActionError(err)
	}
	deleted, err := s.repo.DeleteSSOProvider(ctx, org.ID, providerID)
	if err != nil {
		return err
	}
	if !deleted {
		return ErrNotFound
	}
	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "auth",
		Action:     "sso.provider_deleted",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_sso_provider",
		TargetID:   providerID,
	})
	return nil
}

// StartOIDCLogin initiates an OIDC PKCE S256 login flow, storing encrypted
// PKCE verifier and binding cookie digest in enterprise_oidc_states.
func (s *Service) StartOIDCLogin(ctx context.Context, in StartOIDCLoginInput) (StartOIDCLoginResult, error) {
	if err := validateEnterpriseStrings(in.ProviderSlugOrID, in.RedirectURI, in.PostLoginPath, in.ClientIP); err != nil {
		return StartOIDCLoginResult{}, err
	}
	provider, err := s.resolveEnabledSSOProvider(ctx, in.ProviderSlugOrID)
	if err != nil {
		return StartOIDCLoginResult{}, err
	}
	if provider.Protocol != "oidc" {
		return StartOIDCLoginResult{}, fmt.Errorf("%w: provider %q uses protocol %q, not oidc", ErrInvalidInput, provider.Slug, provider.Protocol)
	}
	org, err := s.repo.GetOrganizationByID(ctx, provider.OrgID)
	if err != nil {
		return StartOIDCLoginResult{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return StartOIDCLoginResult{}, err
	}
	// Existing members may still sign in during expired_readonly to view history/audit,
	// provided the installed license originally included the SSO module.
	if !decision.EffectiveModules.SSO {
		return StartOIDCLoginResult{}, fmt.Errorf("%w: %s", ErrModuleNotLicensed, license.ModuleSSO)
	}

	redirectURI, err := s.resolveOIDCRedirectURI(provider, in.RedirectURI)
	if err != nil {
		return StartOIDCLoginResult{}, err
	}
	postLoginPath := sanitizePostLoginPath(in.PostLoginPath)

	client, err := s.buildOIDCClient(provider, redirectURI)
	if err != nil {
		return StartOIDCLoginResult{}, fmt.Errorf("%w: %w", ErrInvalidInput, err)
	}
	authReq, err := client.BuildAuthRequest(ctx)
	if err != nil {
		return StartOIDCLoginResult{}, err
	}

	// Generate cryptographic browser binding cookie and seal verifier + cookie hash together.
	cookieRaw := make([]byte, oidcCookieBytes)
	if _, err := rand.Read(cookieRaw); err != nil {
		return StartOIDCLoginResult{}, err
	}
	cookieVal := hex.EncodeToString(cookieRaw)
	sealedPayloadBytes, err := json.Marshal(sealedOIDCPayload{
		Verifier:   authReq.CodeVerifier,
		CookieHash: sha256Hex(cookieVal),
	})
	if err != nil {
		return StartOIDCLoginResult{}, err
	}
	encryptedVerifier, err := s.encryptSecret("enterprise_oidc_states", provider.TenantID, provider.ID, oidcVerifierAADName, string(sealedPayloadBytes))
	if err != nil {
		return StartOIDCLoginResult{}, err
	}

	expiresAt := s.now().UTC().Add(oidcStateTTL)
	if _, err := s.repo.CreateOIDCState(ctx, OIDCState{
		StateHash:             sha256Bytes(authReq.State),
		OrgID:                 provider.OrgID,
		ProviderID:            provider.ID,
		Nonce:                 authReq.Nonce,
		PKCEVerifierEncrypted: encryptedVerifier,
		RedirectURI:           redirectURI,
		PostLoginPath:         postLoginPath,
		ClientIP:              strings.TrimSpace(in.ClientIP),
		ExpiresAt:             expiresAt,
	}); err != nil {
		return StartOIDCLoginResult{}, err
	}

	return StartOIDCLoginResult{
		AuthorizationURL:   authReq.AuthorizationURL,
		State:              authReq.State,
		ExpiresAt:          expiresAt,
		BindingCookieValue: cookieVal,
	}, nil
}

// CompleteOIDCCallback atomically consumes the single-use OIDC state, validates
// the browser binding cookie, exchanges the authorization code with PKCE,
// verifies the ID token signature/claims/nonce, enforces email domain and
// seat-cap policies, provisions or updates the member, and issues a TeamHub
// auth_sessions cookie token.
func (s *Service) CompleteOIDCCallback(ctx context.Context, in CompleteOIDCCallbackInput) (AuthSessionResult, error) {
	if err := validateEnterpriseStrings(in.ProviderSlugOrID, in.State, in.Code, in.Error, in.ErrorDescription, in.ClientIP, in.UserAgent); err != nil {
		return AuthSessionResult{}, err
	}
	provider, err := s.resolveEnabledSSOProvider(ctx, in.ProviderSlugOrID)
	if err != nil {
		return AuthSessionResult{}, err
	}
	if provider.Protocol != "oidc" {
		return AuthSessionResult{}, fmt.Errorf("%w: provider %q is not oidc", ErrInvalidInput, provider.Slug)
	}
	org, err := s.repo.GetOrganizationByID(ctx, provider.OrgID)
	if err != nil {
		return AuthSessionResult{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return AuthSessionResult{}, err
	}
	if !decision.EffectiveModules.SSO {
		return AuthSessionResult{}, fmt.Errorf("%w: %s", ErrModuleNotLicensed, license.ModuleSSO)
	}

	if strings.TrimSpace(in.Error) != "" {
		s.RecordEventBestEffort(ctx, AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   org.TenantID,
			Category:   "auth",
			Action:     "auth.sso_idp_error",
			Outcome:    "failure",
			Severity:   "warning",
			Actor:      AuditActor{ClientIP: in.ClientIP, UserAgent: in.UserAgent},
			TargetType: "enterprise_sso_provider",
			TargetID:   provider.ID,
			Metadata: map[string]any{
				"reason_code": strings.TrimSpace(in.Error),
			},
		})
		return AuthSessionResult{}, fmt.Errorf("%w: identity provider returned error %q", ErrUnauthorized, strings.TrimSpace(in.Error))
	}

	stateStr := strings.TrimSpace(in.State)
	codeStr := strings.TrimSpace(in.Code)
	if stateStr == "" || codeStr == "" {
		return AuthSessionResult{}, fmt.Errorf("%w: state and code are required", ErrInvalidInput)
	}

	// 1. Atomically consume single-use state (replays immediately fail).
	stateRow, err := s.repo.ConsumeOIDCState(ctx, sha256Bytes(stateStr))
	if err != nil {
		return AuthSessionResult{}, err
	}
	if stateRow.ProviderID != provider.ID || stateRow.OrgID != provider.OrgID {
		return AuthSessionResult{}, ErrOIDCStateInvalid
	}

	// 2. Decrypt verifier & verify HttpOnly browser binding cookie digest.
	decrypted, err := s.decryptSecret("enterprise_oidc_states", provider.TenantID, provider.ID, oidcVerifierAADName, stateRow.PKCEVerifierEncrypted)
	if err != nil {
		return AuthSessionResult{}, ErrOIDCStateInvalid
	}
	var payload sealedOIDCPayload
	if err := json.Unmarshal([]byte(decrypted), &payload); err != nil || payload.Verifier == "" || payload.CookieHash == "" {
		return AuthSessionResult{}, ErrOIDCStateInvalid
	}
	if strings.TrimSpace(in.BindingCookieValue) == "" {
		return AuthSessionResult{}, ErrOIDCCookieMismatch
	}
	gotCookieHash := sha256Hex(strings.TrimSpace(in.BindingCookieValue))
	if subtle.ConstantTimeCompare([]byte(gotCookieHash), []byte(payload.CookieHash)) != 1 {
		s.RecordEventBestEffort(ctx, AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   org.TenantID,
			Category:   "auth",
			Action:     "auth.sso_csrf_blocked",
			Outcome:    "denied",
			Severity:   "high",
			Actor:      AuditActor{ClientIP: in.ClientIP, UserAgent: in.UserAgent},
			TargetType: "enterprise_sso_provider",
			TargetID:   provider.ID,
			Metadata: map[string]any{
				"reason_code": "binding_cookie_mismatch",
			},
		})
		return AuthSessionResult{}, ErrOIDCCookieMismatch
	}

	// 3. Exchange authorization code & verify ID token signature, iss, aud, exp, nonce.
	client, err := s.buildOIDCClient(provider, stateRow.RedirectURI)
	if err != nil {
		return AuthSessionResult{}, err
	}
	tokens, err := client.ExchangeCode(ctx, codeStr, payload.Verifier)
	if err != nil {
		return AuthSessionResult{}, fmt.Errorf("%w: %w", ErrUnauthorized, err)
	}
	claims, err := client.VerifyIDToken(ctx, tokens.IDToken, stateRow.Nonce)
	if err != nil {
		return AuthSessionResult{}, fmt.Errorf("%w: %w", ErrUnauthorized, err)
	}

	email := normalizeEmail(claims.Email)
	if email == "" {
		return AuthSessionResult{}, fmt.Errorf("%w: ID token missing email claim", ErrUnauthorized)
	}
	if !claims.EmailVerified {
		s.RecordEventBestEffort(ctx, AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   org.TenantID,
			Category:   "auth",
			Action:     "auth.sso_email_unverified",
			Outcome:    "denied",
			Severity:   "high",
			Actor:      AuditActor{Email: email, ClientIP: in.ClientIP, UserAgent: in.UserAgent},
			TargetType: "enterprise_sso_provider",
			TargetID:   provider.ID,
			Metadata: map[string]any{
				"reason_code": "email_not_verified",
			},
		})
		return AuthSessionResult{}, ErrEmailNotVerified
	}
	if !isEmailDomainAllowed(email, provider.AllowedEmailDomains) {
		s.RecordEventBestEffort(ctx, AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   org.TenantID,
			Category:   "auth",
			Action:     "auth.sso_domain_denied",
			Outcome:    "denied",
			Severity:   "warning",
			Actor:      AuditActor{Email: email, ClientIP: in.ClientIP, UserAgent: in.UserAgent},
			TargetType: "enterprise_sso_provider",
			TargetID:   provider.ID,
			Metadata: map[string]any{
				"reason_code": "email_domain_not_allowed",
			},
		})
		return AuthSessionResult{}, ErrEmailDomainNotAllowed
	}

	mappedRole := string(client.MapRole(claims))
	if !IsValidRole(mappedRole) {
		mappedRole = provider.DefaultRole
	}
	displayName := strings.TrimSpace(claims.Name)
	if displayName == "" {
		displayName = strings.TrimSpace(claims.PreferredUsername)
	}

	// Random non-loginable Argon2id hash for JIT-provisioned SSO accounts.
	randomSecret, _, err := generateRandomToken("Sso!", 24)
	if err != nil {
		return AuthSessionResult{}, err
	}
	passwordHash, err := account.HashPassword(randomSecret)
	if err != nil {
		return AuthSessionResult{}, err
	}

	rawSessionToken := make([]byte, sessionTokenBytes)
	if _, err := rand.Read(rawSessionToken); err != nil {
		return AuthSessionResult{}, err
	}
	sessDigest := sha256.Sum256(rawSessionToken)
	ttl, maxLifetime, err := s.EffectiveSessionLifetimes(ctx, "", []string{org.TenantID}, s.cfg.SessionTTL, s.cfg.SessionMaxLifetime)
	if err != nil {
		return AuthSessionResult{}, err
	}

	res, err := s.repo.ProvisionSSOSessionTx(ctx, ProvisionSSOSessionTxParams{
		OrgID:                  org.ID,
		TenantID:               org.TenantID,
		ProviderID:             provider.ID,
		Subject:                claims.Subject,
		Email:                  email,
		EmailVerified:          claims.EmailVerified,
		DisplayName:            displayName,
		MappedRole:             mappedRole,
		JITProvisioningEnabled: provider.JITProvisioningEnabled,
		SeatCap:                decision.EffectiveSeatCap,
		AllowNewSeats:          decision.State != license.StateExpiredReadOnly,
		PasswordHash:           passwordHash,
		SessionTokenHash:       sessDigest[:],
		SessionExpiresAt:       s.now().UTC().Add(ttl),
		SessionMaxLifetime:     maxLifetime,
		Audit: AppendAuditInput{
			Category: "auth",
			Action:   "auth.sso_login",
			Outcome:  "success",
			Severity: "info",
			Actor:    AuditActor{ClientIP: in.ClientIP, UserAgent: in.UserAgent},
			Metadata: map[string]any{
				"provider_type": provider.Protocol,
				"idp_issuer":    provider.IssuerURL,
			},
		},
	})
	if err != nil {
		if errors.Is(err, ErrSSOAccountLinkDenied) {
			s.RecordEventBestEffort(ctx, AppendAuditInput{
				OrgID:      org.ID,
				TenantID:   org.TenantID,
				Category:   "auth",
				Action:     "auth.sso_account_link_denied",
				Outcome:    "denied",
				Severity:   "high",
				Actor:      AuditActor{Email: email, ClientIP: in.ClientIP, UserAgent: in.UserAgent},
				TargetType: "enterprise_sso_provider",
				TargetID:   provider.ID,
				Metadata: map[string]any{
					"reason_code": "account_link_denied",
				},
			})
		}
		return AuthSessionResult{}, err
	}
	res.RawToken = rawSessionToken
	res.PostLoginPath = sanitizePostLoginPath(stateRow.PostLoginPath)
	return res, nil
}

func (s *Service) resolveEnabledSSOProvider(ctx context.Context, slugOrID string) (SSOProvider, error) {
	key := strings.TrimSpace(slugOrID)
	if key == "" {
		return SSOProvider{}, ErrNotFound
	}
	if p, err := s.repo.GetSSOProviderBySlug(ctx, key); err == nil {
		return p, nil
	} else if !errors.Is(err, ErrNotFound) {
		return SSOProvider{}, err
	}
	return s.repo.GetSSOProviderByIDGlobal(ctx, key)
}

func (s *Service) buildOIDCClient(provider SSOProvider, redirectURI string) (*sso.Client, error) {
	var clientSecret string
	if provider.ClientSecretEncrypted != "" {
		var err error
		clientSecret, err = s.decryptSecret("enterprise_sso_providers", provider.TenantID, provider.ID, ssoSecretAADName, provider.ClientSecretEncrypted)
		if err != nil {
			return nil, err
		}
	}

	groupToRole := make(map[string]sso.Role, len(provider.RoleMapping))
	for k, v := range provider.RoleMapping {
		role := sso.Role(v)
		if sso.IsValidRole(role) {
			groupToRole[k] = role
		}
	}
	var claimPaths []string
	if strings.TrimSpace(provider.RoleClaimName) != "" {
		claimPaths = []string{strings.TrimSpace(provider.RoleClaimName)}
	}
	defaultRole := sso.Role(provider.DefaultRole)
	if !sso.IsValidRole(defaultRole) {
		defaultRole = sso.RoleMember
	}

	preset := sso.PresetGeneric
	allowPrivateLAN := true
	requireHTTPS := false
	staticJWKS := ""
	caseInsensitiveRoles := false
	if provider.ExtraConfig != nil {
		if v, ok := provider.ExtraConfig["preset"].(string); ok && strings.TrimSpace(v) != "" {
			preset = sso.ProviderPreset(strings.TrimSpace(v))
		}
		if v, ok := provider.ExtraConfig["allow_private_lan_issuer"].(bool); ok {
			allowPrivateLAN = v
		}
		if v, ok := provider.ExtraConfig["require_https"].(bool); ok {
			requireHTTPS = v
		}
		if v, ok := provider.ExtraConfig["static_jwks_json"].(string); ok {
			staticJWKS = v
		}
		if v, ok := provider.ExtraConfig["case_insensitive_roles"].(bool); ok {
			caseInsensitiveRoles = v
		}
	}

	cfg := sso.ProviderConfig{
		Preset:                preset,
		IssuerURL:             provider.IssuerURL,
		ClientID:              provider.ClientID,
		ClientSecret:          clientSecret,
		RedirectURL:           redirectURI,
		Scopes:                provider.Scopes,
		AuthorizationEndpoint: provider.AuthorizationEndpoint,
		TokenEndpoint:         provider.TokenEndpoint,
		JWKSEndpoint:          provider.JWKSUri,
		UserInfoEndpoint:      provider.UserinfoEndpoint,
		StaticJWKSJSON:        staticJWKS,
		AllowPrivateLANIssuer: allowPrivateLAN,
		RequireHTTPS:          requireHTTPS,
		RoleMapping: sso.RoleMappingConfig{
			ClaimPaths:      claimPaths,
			GroupToRole:     groupToRole,
			DefaultRole:     defaultRole,
			CaseInsensitive: caseInsensitiveRoles,
		},
	}
	return s.oidcClientBuilder(cfg)
}

func normalizeEmailDomains(domains []string) []string {
	out := make([]string, 0, len(domains))
	seen := make(map[string]bool, len(domains))
	for _, raw := range domains {
		d := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(raw), "@"))
		if d == "" || seen[d] {
			continue
		}
		seen[d] = true
		out = append(out, d)
	}
	return out
}

func isEmailDomainAllowed(email string, allowed []string) bool {
	if len(allowed) == 0 {
		return true
	}
	at := strings.LastIndexByte(email, '@')
	if at < 0 || at+1 >= len(email) {
		return false
	}
	domain := strings.ToLower(email[at+1:])
	for _, a := range allowed {
		if domain == strings.ToLower(strings.TrimPrefix(strings.TrimSpace(a), "@")) {
			return true
		}
	}
	return false
}

func sanitizeRoleMapping(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for k, v := range in {
		key := strings.TrimSpace(k)
		val := strings.TrimSpace(v)
		if key != "" && IsValidRole(val) {
			out[key] = val
		}
	}
	return out
}

func isValidEnterpriseText(raw string) bool {
	return utf8.ValidString(raw) && !strings.ContainsRune(raw, 0)
}

func validateEnterpriseStrings(values ...string) error {
	for _, val := range values {
		if !isValidEnterpriseText(val) {
			return fmt.Errorf("%w: input contains invalid UTF-8 or NUL byte", ErrInvalidInput)
		}
	}
	return nil
}

func validateEnterpriseJSONValues(val any) error {
	switch typed := val.(type) {
	case string:
		if !isValidEnterpriseText(typed) {
			return fmt.Errorf("%w: metadata contains invalid UTF-8 or NUL byte", ErrInvalidInput)
		}
	case []string:
		return validateEnterpriseStrings(typed...)
	case []any:
		for _, item := range typed {
			if err := validateEnterpriseJSONValues(item); err != nil {
				return err
			}
		}
	case map[string]any:
		for k, v := range typed {
			if !isValidEnterpriseText(k) {
				return fmt.Errorf("%w: metadata key contains invalid UTF-8 or NUL byte", ErrInvalidInput)
			}
			if err := validateEnterpriseJSONValues(v); err != nil {
				return err
			}
		}
	}
	return nil
}

func sanitizePostLoginPath(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 1024 || !utf8.ValidString(trimmed) {
		return "/"
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f || unicode.IsControl(r) || r == '\\' {
			return "/"
		}
	}
	if !strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "//") {
		return "/"
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "" || parsed.Host != "" || parsed.User != nil {
		return "/"
	}
	if !strings.HasPrefix(parsed.Path, "/") || strings.HasPrefix(parsed.Path, "//") {
		return "/"
	}
	return trimmed
}

func (s *Service) resolveOIDCRedirectURI(provider SSOProvider, rawRedirectURI string) (string, error) {
	baseRaw := strings.TrimRight(strings.TrimSpace(s.cfg.PublicWebURL), "/")
	if baseRaw == "" {
		baseRaw = "http://127.0.0.1:8080"
	}
	baseURL, err := url.Parse(baseRaw)
	if err != nil || baseURL.Host == "" || (!strings.EqualFold(baseURL.Scheme, "http") && !strings.EqualFold(baseURL.Scheme, "https")) {
		return "", fmt.Errorf("%w: invalid PublicWebURL configuration", ErrInvalidInput)
	}
	basePathPrefix := strings.TrimRight(baseURL.Path, "/")
	canonicalOrigin := strings.ToLower(baseURL.Scheme) + "://" + baseURL.Host
	defaultCallbackPath := basePathPrefix + "/v0/enterprise/sso/" + url.PathEscape(provider.Slug) + "/callback"

	trimmed := strings.TrimSpace(rawRedirectURI)
	if trimmed == "" {
		return canonicalOrigin + defaultCallbackPath, nil
	}
	if strings.ContainsAny(trimmed, "\r\n\\") {
		return "", fmt.Errorf("%w: redirect_uri contains disallowed characters", ErrInvalidInput)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !parsed.IsAbs() || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("%w: redirect_uri must be an absolute callback URL without credentials, query, or fragment", ErrInvalidInput)
	}
	if !sameURLOrigin(baseURL, parsed) {
		return "", fmt.Errorf("%w: redirect_uri origin must match configured PublicWebURL", ErrInvalidInput)
	}
	allowedPaths := []string{
		basePathPrefix + "/v0/enterprise/sso/" + url.PathEscape(provider.Slug) + "/callback",
		basePathPrefix + "/v0/enterprise/sso/" + url.PathEscape(provider.ID) + "/callback",
		basePathPrefix + "/v0/auth/sso/" + url.PathEscape(provider.Slug) + "/callback",
		basePathPrefix + "/v0/auth/sso/" + url.PathEscape(provider.ID) + "/callback",
	}
	escapedPath := parsed.EscapedPath()
	for _, allowed := range allowedPaths {
		if escapedPath == allowed && parsed.Path == allowed {
			return canonicalOrigin + allowed, nil
		}
	}
	return "", fmt.Errorf("%w: redirect_uri path %q is not an allowed SSO callback path", ErrInvalidInput, parsed.Path)
}

func sameURLOrigin(expected, got *url.URL) bool {
	if expected == nil || got == nil {
		return false
	}
	if !strings.EqualFold(expected.Scheme, got.Scheme) {
		return false
	}
	if !strings.EqualFold(expected.Hostname(), got.Hostname()) {
		return false
	}
	return effectiveURLPort(expected) == effectiveURLPort(got)
}

func effectiveURLPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	default:
		return ""
	}
}

func isPrivilegedEnterpriseRole(role string) bool {
	switch role {
	case RoleOwner, RoleAdmin, RoleSecurityAdmin:
		return true
	default:
		return false
	}
}

func validateSSOEmailFallbackLink(existing Member) error {
	if strings.TrimSpace(existing.SSOSubject) != "" || strings.TrimSpace(existing.SSOProviderID) != "" {
		return fmt.Errorf("%w: account is already bound to a different SSO subject", ErrSSOAccountLinkDenied)
	}
	if isPrivilegedEnterpriseRole(existing.Role) {
		return fmt.Errorf("%w: privileged role %q cannot be auto-linked by SSO email", ErrSSOAccountLinkDenied, existing.Role)
	}
	return nil
}

func errSSOJITExistingAccountDenied() error {
	return fmt.Errorf("%w: pre-existing local account cannot be claimed via SSO JIT", ErrSSOAccountLinkDenied)
}
