package app

import (
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgtype"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type authLoginConfigResponse struct {
	EnterpriseMode       bool                                  `json:"enterprise_mode"`
	PasswordLoginEnabled bool                                  `json:"password_login_enabled"`
	SSOProviders         []httpapi.PublicEnterpriseSSOProvider `json:"sso_providers"`
}

func toAPIPublicSSOProvider(p ent.PublicSSOProvider) httpapi.PublicEnterpriseSSOProvider {
	return httpapi.PublicEnterpriseSSOProvider{
		Id:             p.ID,
		Slug:           p.Slug,
		DisplayName:    p.DisplayName,
		Protocol:       httpapi.EnterpriseSSOProtocol(p.Protocol),
		EnforceSsoOnly: p.EnforceSSOOnly,
	}
}

func toAPISSOProvider(p ent.SSOProvider) httpapi.EnterpriseSSOProvider {
	roleMapping := make(map[string]httpapi.EnterpriseRole, len(p.RoleMapping))
	for k, v := range p.RoleMapping {
		roleMapping[k] = httpapi.EnterpriseRole(v)
	}
	extra := p.ExtraConfig
	if extra == nil {
		extra = map[string]any{}
	}
	allowedDomains := p.AllowedEmailDomains
	if allowedDomains == nil {
		allowedDomains = []string{}
	}
	scopes := p.Scopes
	if scopes == nil {
		scopes = []string{}
	}
	return httpapi.EnterpriseSSOProvider{
		Id:                     p.ID,
		OrgId:                  p.OrgID,
		TenantId:               p.TenantID,
		Slug:                   p.Slug,
		DisplayName:            p.DisplayName,
		Protocol:               httpapi.EnterpriseSSOProtocol(p.Protocol),
		Enabled:                p.Enabled,
		IssuerUrl:              p.IssuerURL,
		AuthorizationEndpoint:  p.AuthorizationEndpoint,
		TokenEndpoint:          p.TokenEndpoint,
		UserinfoEndpoint:       p.UserinfoEndpoint,
		JwksUri:                p.JWKSUri,
		ClientId:               p.ClientID,
		HasClientSecret:        p.HasClientSecret,
		Scopes:                 scopes,
		AllowedEmailDomains:    allowedDomains,
		DefaultRole:            httpapi.EnterpriseRole(p.DefaultRole),
		RoleClaimName:          p.RoleClaimName,
		RoleMapping:            roleMapping,
		JitProvisioningEnabled: p.JITProvisioningEnabled,
		EnforceSsoOnly:         p.EnforceSSOOnly,
		ExtraConfig:            extra,
		CreatedAt:              p.CreatedAt,
		UpdatedAt:              p.UpdatedAt,
	}
}

func (a *App) getAuthLoginConfig(c *gin.Context) {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		c.JSON(http.StatusOK, authLoginConfigResponse{
			EnterpriseMode:       false,
			PasswordLoginEnabled: true,
			SSOProviders:         []httpapi.PublicEnterpriseSSOProvider{},
		})
		return
	}
	providers, err := a.enterprise.ListPublicSSOProviders(c.Request.Context())
	if err != nil {
		a.writeEnterpriseError(c, "list public SSO providers", err)
		return
	}
	out := make([]httpapi.PublicEnterpriseSSOProvider, 0, len(providers))
	ssoOnly := false
	for _, p := range providers {
		out = append(out, toAPIPublicSSOProvider(p))
		if p.EnforceSSOOnly {
			ssoOnly = true
		}
	}
	c.JSON(http.StatusOK, authLoginConfigResponse{
		EnterpriseMode:       true,
		PasswordLoginEnabled: !ssoOnly,
		SSOProviders:         out,
	})
}

func (a *App) listPublicEnterpriseSSOProviders(c *gin.Context) {
	if !a.cfg.Enterprise.Mode {
		c.JSON(http.StatusOK, httpapi.PublicEnterpriseSSOProviderListResponse{
			EnterpriseMode: false,
			Providers:      []httpapi.PublicEnterpriseSSOProvider{},
		})
		return
	}
	if a.enterprise == nil {
		c.JSON(http.StatusOK, httpapi.PublicEnterpriseSSOProviderListResponse{
			EnterpriseMode: true,
			Providers:      []httpapi.PublicEnterpriseSSOProvider{},
		})
		return
	}
	providers, err := a.enterprise.ListPublicSSOProviders(c.Request.Context())
	if err != nil {
		a.writeEnterpriseError(c, "list public enterprise SSO providers", err)
		return
	}
	out := make([]httpapi.PublicEnterpriseSSOProvider, 0, len(providers))
	for _, p := range providers {
		out = append(out, toAPIPublicSSOProvider(p))
	}
	c.JSON(http.StatusOK, httpapi.PublicEnterpriseSSOProviderListResponse{
		EnterpriseMode: true,
		Providers:      out,
	})
}

func (a *App) startEnterpriseSSOLogin(c *gin.Context) {
	if !a.requireEnterpriseServiceReady(c) {
		return
	}
	bodyEmpty, ok := a.requireJSONContentTypeOrEmptyBody(c)
	if !ok {
		return
	}
	providerKey := strings.TrimSpace(c.Param("providerSlug"))
	if providerKey == "" {
		providerKey = strings.TrimSpace(c.Param("providerId"))
	}
	var req httpapi.StartEnterpriseSSOLoginRequest
	if !bodyEmpty && c.Request.Body != nil {
		if err := decodeJSON(c, &req); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must be a valid JSON object")
			return
		}
	}
	var redirectURI, postLoginPath string
	if req.RedirectUri != nil {
		redirectURI = *req.RedirectUri
	}
	if req.PostLoginPath != nil {
		postLoginPath = *req.PostLoginPath
	}
	res, err := a.enterprise.StartOIDCLogin(c.Request.Context(), ent.StartOIDCLoginInput{
		ProviderSlugOrID: providerKey,
		RedirectURI:      redirectURI,
		PostLoginPath:    postLoginPath,
		ClientIP:         c.GetString(clientAddressKey),
	})
	if err != nil {
		a.writeEnterpriseError(c, "start enterprise SSO login", err)
		return
	}
	http.SetCookie(c.Writer, &http.Cookie{
		Name:     ent.OIDCStateCookieName,
		Value:    res.BindingCookieValue,
		Path:     "/",
		Expires:  res.ExpiresAt,
		MaxAge:   max(60, int(time.Until(res.ExpiresAt).Seconds())),
		HttpOnly: true,
		Secure:   a.cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
	})
	c.JSON(http.StatusOK, httpapi.StartEnterpriseSSOLoginResponse{
		AuthorizationUrl: res.AuthorizationURL,
		State:            res.State,
		ExpiresAt:        res.ExpiresAt,
	})
}

func (a *App) completeEnterpriseSSOCallback(c *gin.Context) {
	if !a.requireEnterpriseServiceReady(c) {
		return
	}
	providerKey := strings.TrimSpace(c.Param("providerSlug"))
	if providerKey == "" {
		providerKey = strings.TrimSpace(c.Param("providerId"))
	}
	stateVal := strings.TrimSpace(c.Query("state"))
	if stateVal == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "state query parameter is required")
		return
	}
	bindingCookie, _ := c.Cookie(ent.OIDCStateCookieName)
	// Always clear the single-use browser binding cookie on callback arrival.
	http.SetCookie(c.Writer, &http.Cookie{
		Name:     ent.OIDCStateCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		Expires:  time.Unix(1, 0),
		HttpOnly: true,
		Secure:   a.cfg.CookieSecure,
		SameSite: http.SameSiteLaxMode,
	})

	sessRes, err := a.enterprise.CompleteOIDCCallback(c.Request.Context(), ent.CompleteOIDCCallbackInput{
		ProviderSlugOrID:   providerKey,
		State:              stateVal,
		Code:               c.Query("code"),
		Error:              c.Query("error"),
		ErrorDescription:   c.Query("error_description"),
		BindingCookieValue: bindingCookie,
		ClientIP:           c.GetString(clientAddressKey),
		UserAgent:          c.Request.UserAgent(),
	})
	if err != nil {
		a.writeEnterpriseError(c, "complete enterprise SSO callback", err)
		return
	}

	sessionRow := store.GetActiveSessionRow{
		ID:               sessRes.SessionID,
		AccountID:        sessRes.AccountID,
		Email:            sessRes.Email,
		AccountCreatedAt: pgtype.Timestamptz{Time: sessRes.AccountCreatedAt, Valid: true},
		HumanActorID:     sessRes.HumanActorID,
		HumanTenantID:    sessRes.HumanTenantID,
		HumanDisplayName: sessRes.HumanDisplayName,
		CreatedAt:        pgtype.Timestamptz{Time: sessRes.CreatedAt, Valid: true},
		ExpiresAt:        pgtype.Timestamptz{Time: sessRes.ExpiresAt, Valid: true},
	}

	// Browser navigation requests (Accept: text/html without application/json) on
	// the auxiliary /v0/auth/sso/:providerId/callback route receive a standard
	// session cookie and a 302 redirect to the sanitized post-login path.
	accept := c.GetHeader("Accept")
	if strings.HasPrefix(c.Request.URL.Path, "/v0/auth/sso/") &&
		strings.Contains(accept, "text/html") && !strings.Contains(accept, "application/json") {
		a.setSessionCookie(c, sessRes.RawToken, sessRes.ExpiresAt)
		dest := sessRes.PostLoginPath
		if dest == "" {
			dest = "/"
		}
		c.Redirect(http.StatusFound, dest)
		return
	}

	if a.sessions != nil {
		a.writeAuthenticatedSession(c, http.StatusOK, sessionRow, sessRes.RawToken)
		return
	}
	// Unit tests running without PostgreSQL sessions store still get a valid
	// Session payload and session cookie.
	a.setSessionCookie(c, sessRes.RawToken, sessRes.ExpiresAt)
	mobileEnabled := true
	c.JSON(http.StatusOK, httpapi.Session{
		Id:            sessRes.SessionID,
		AccountId:     sessRes.AccountID,
		CreatedAt:     sessRes.CreatedAt,
		ExpiresAt:     sessRes.ExpiresAt,
		MobileEnabled: &mobileEnabled,
		Identity: httpapi.CurrentIdentity{
			Account:            accountModel(sessRes.AccountID, sessRes.Email, sessionRow.AccountCreatedAt),
			Actors:             []httpapi.Actor{},
			ServerCapabilities: &serverCapabilities,
		},
	})
}

func (a *App) listEnterpriseSSOProviders(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	providers, err := a.enterprise.ListSSOProviders(c.Request.Context(), tenantID)
	if err != nil {
		a.writeEnterpriseError(c, "list enterprise SSO providers", err)
		return
	}
	out := make([]httpapi.EnterpriseSSOProvider, 0, len(providers))
	for _, p := range providers {
		out = append(out, toAPISSOProvider(p))
	}
	c.JSON(http.StatusOK, httpapi.EnterpriseSSOProviderListResponse{Providers: out})
}

func (a *App) createEnterpriseSSOProvider(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.CreateEnterpriseSSOProviderRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid SSO provider configuration")
		return
	}
	in := ent.CreateSSOProviderInput{
		Slug:        req.Slug,
		DisplayName: req.DisplayName,
		Protocol:    string(req.Protocol),
		Enabled:     true,
	}
	if req.Enabled != nil {
		in.Enabled = *req.Enabled
	}
	if req.IssuerUrl != nil {
		in.IssuerURL = *req.IssuerUrl
	}
	if req.AuthorizationEndpoint != nil {
		in.AuthorizationEndpoint = *req.AuthorizationEndpoint
	}
	if req.TokenEndpoint != nil {
		in.TokenEndpoint = *req.TokenEndpoint
	}
	if req.UserinfoEndpoint != nil {
		in.UserinfoEndpoint = *req.UserinfoEndpoint
	}
	if req.JwksUri != nil {
		in.JWKSUri = *req.JwksUri
	}
	if req.ClientId != nil {
		in.ClientID = *req.ClientId
	}
	if req.ClientSecret != nil {
		in.ClientSecret = *req.ClientSecret
	}
	if req.Scopes != nil {
		in.Scopes = *req.Scopes
	}
	if req.AllowedEmailDomains != nil {
		in.AllowedEmailDomains = *req.AllowedEmailDomains
	}
	if req.DefaultRole != nil {
		in.DefaultRole = string(*req.DefaultRole)
	}
	if req.RoleClaimName != nil {
		in.RoleClaimName = *req.RoleClaimName
	}
	if req.RoleMapping != nil {
		in.RoleMapping = make(map[string]string, len(*req.RoleMapping))
		for k, v := range *req.RoleMapping {
			in.RoleMapping[k] = string(v)
		}
	}
	if req.JitProvisioningEnabled != nil {
		in.JITProvisioningEnabled = *req.JitProvisioningEnabled
	}
	if req.EnforceSsoOnly != nil {
		in.EnforceSSOOnly = *req.EnforceSsoOnly
	}
	if req.ExtraConfig != nil {
		in.ExtraConfig = *req.ExtraConfig
	}

	created, err := a.enterprise.CreateSSOProvider(c.Request.Context(), tenantID, in, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "create enterprise SSO provider", err)
		return
	}
	c.JSON(http.StatusCreated, toAPISSOProvider(created))
}

func (a *App) updateEnterpriseSSOProvider(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.UpdateEnterpriseSSOProviderRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid SSO provider update")
		return
	}
	in := ent.UpdateSSOProviderInput{
		DisplayName:            req.DisplayName,
		Enabled:                req.Enabled,
		IssuerURL:              req.IssuerUrl,
		AuthorizationEndpoint:  req.AuthorizationEndpoint,
		TokenEndpoint:          req.TokenEndpoint,
		UserinfoEndpoint:       req.UserinfoEndpoint,
		JWKSUri:                req.JwksUri,
		ClientID:               req.ClientId,
		ClientSecret:           req.ClientSecret,
		Scopes:                 req.Scopes,
		AllowedEmailDomains:    req.AllowedEmailDomains,
		RoleClaimName:          req.RoleClaimName,
		JITProvisioningEnabled: req.JitProvisioningEnabled,
		EnforceSSOOnly:         req.EnforceSsoOnly,
		ExtraConfig:            req.ExtraConfig,
	}
	if req.DefaultRole != nil {
		role := string(*req.DefaultRole)
		in.DefaultRole = &role
	}
	if req.RoleMapping != nil {
		rm := make(map[string]string, len(*req.RoleMapping))
		for k, v := range *req.RoleMapping {
			rm[k] = string(v)
		}
		in.RoleMapping = &rm
	}

	updated, err := a.enterprise.UpdateSSOProvider(c.Request.Context(), tenantID, c.Param("providerId"), in, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "update enterprise SSO provider", err)
		return
	}
	c.JSON(http.StatusOK, toAPISSOProvider(updated))
}

func (a *App) deleteEnterpriseSSOProvider(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	if err := a.enterprise.DeleteSSOProvider(c.Request.Context(), tenantID, c.Param("providerId"), enterpriseActorFromContext(c)); err != nil {
		a.writeEnterpriseError(c, "delete enterprise SSO provider", err)
		return
	}
	c.Status(http.StatusNoContent)
}
