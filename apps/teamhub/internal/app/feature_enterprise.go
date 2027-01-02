package app

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type enterpriseSessionRevoker struct {
	app *App
}

func (r enterpriseSessionRevoker) NotifySessionTokenRevoked(digest []byte) {
	if r.app != nil {
		r.app.notifySessionTokenRevoked(digest)
	}
}

func (r enterpriseSessionRevoker) NotifyAccountSessionsRevoked(accountID string) {
	if r.app != nil {
		r.app.notifyAccountSessionsRevoked(accountID)
	}
}

// registerEnterprise wires TeamHub's on-premises Enterprise service and, when
// TEAMHUB_ENTERPRISE_MODE is enabled, attaches the networkactivity observer
// sink so internet/lan/blocked egress flows into the SHA-256 audit chain.
func (a *App) registerEnterprise(cfg config.Config, deps Deps) error {
	if deps.Enterprise != nil {
		a.enterprise = deps.Enterprise
	} else {
		box, err := a.buildEnterpriseSecretBox(cfg)
		if err != nil {
			return err
		}
		repo := ent.NewPostgresRepository(a.pool)
		a.enterprise = ent.New(repo, ent.Config{
			Enterprise:         cfg.Enterprise,
			PublicWebURL:       cfg.PublicWebURL,
			SessionTTL:         cfg.EffectiveSessionTTL(),
			SessionMaxLifetime: cfg.EffectiveSessionMaxLifetime(),
		}, ent.Options{
			SecretBox: box,
			Revoker:   enterpriseSessionRevoker{app: a},
			Logger:    a.logger,
		})
	}
	if a.accounts != nil {
		a.accounts.SetSessionMaxLifetimeResolver(a.enterpriseSessionMaxLifetime)
	}
	if a.pairedPhones != nil {
		a.pairedPhones.SetSessionLifetimePolicy(a.enterpriseSessionMaxLifetime)
		if cfg.Enterprise.Mode {
			a.pairedPhones.SetAccountAccessChecker(a.checkMobilePhoneAccountAccess)
		}
	}
	if cfg.Enterprise.Mode && a.enterprise != nil {
		a.enterpriseActivityUnreg = a.activity.ledger.RegisterSink(a.enterprise.HandleNetworkActivity)
	}
	return nil
}

func (a *App) enterpriseSessionMaxLifetime(ctx context.Context, accountID string) (time.Duration, bool, error) {
	return a.enterpriseSessionMaxLifetimeForTenant(ctx, accountID, "")
}

func (a *App) enterpriseSessionMaxLifetimeForTenant(ctx context.Context, accountID, primaryTenantID string) (time.Duration, bool, error) {
	if a == nil || !a.cfg.Enterprise.Mode {
		return 0, false, nil
	}
	if a.enterprise == nil {
		return 0, false, errors.New("enterprise service is not configured")
	}
	if !a.enterprise.ModeEnabled() {
		return 0, false, nil
	}
	var tenantIDs []string
	if trimmed := strings.TrimSpace(primaryTenantID); trimmed != "" {
		tenantIDs = []string{trimmed}
	}
	return a.enterprise.StrictestSessionMaxLifetime(ctx, accountID, tenantIDs)
}

func (a *App) buildEnterpriseSecretBox(cfg config.Config) (*secretbox.Box, error) {
	if strings.TrimSpace(cfg.ExternalApps.SecretEncryptionKey) != "" {
		return secretbox.New(cfg.ExternalApps.SecretEncryptionKey)
	}
	if len(a.signingKey) == 0 {
		return nil, nil
	}
	derived := sha256.Sum256(append([]byte("linger-enterprise-secretbox-v1|"), a.signingKey...))
	return secretbox.New(base64.StdEncoding.EncodeToString(derived[:]))
}

// registerEnterpriseAuxiliaryRoutes mounts non-OpenAPI enterprise endpoints
// alongside the OpenAPI contract routes: public OIDC auth aliases, login
// discovery config, invitation redemption, Daemon zero-plaintext audit ingest,
// multi-format compliance certificates, and the OpenAI-compatible LAN shared
// inference pool gateway.
func (a *App) registerEnterpriseAuxiliaryRoutes(engine *gin.Engine) {
	session := a.requireSession()
	entMode := a.requireEnterpriseModeMiddleware()

	engine.GET("/v0/auth/login-config", a.getAuthLoginConfig)
	engine.POST("/v0/auth/sso/:providerId/start", a.startEnterpriseSSOLogin)
	engine.GET("/v0/auth/sso/:providerId/callback", a.completeEnterpriseSSOCallback)
	engine.POST("/v0/enterprise/invitations/accept", a.acceptEnterpriseMemberInvitation)

	engine.POST("/v0/tenants/:tenantId/enterprise/audit/ingest",
		session, entMode,
		a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin),
		a.ingestEnterpriseAuditEvents)
	engine.POST("/v0/tenants/:tenantId/enterprise/audit/report",
		session, entMode,
		a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin, ent.RoleAuditor),
		a.requireEnterpriseLicense(license.ModuleAuditExport),
		a.exportEnterpriseComplianceReport)

	// OpenAI-compatible LAN shared inference pool gateway authenticated by
	// scoped lxpool_ bearer tokens (no session cookie required).
	engine.GET("/v1/enterprise/inference/v1/models", a.enterpriseInferenceModels)
	engine.POST("/v1/enterprise/inference/v1/chat/completions", a.enterpriseInferenceChatCompletions)
}

func (a *App) requireEnterpriseModeMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !a.requireEnterpriseMode(c) {
			c.Abort()
			return
		}
		c.Next()
	}
}

func (a *App) requireOrgRole(roles ...string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !a.cfg.Enterprise.Mode {
			c.Next()
			return
		}
		p := currentPrincipal(c)
		if slices.Contains(roles, p.OrgRole) {
			c.Next()
			return
		}
		a.recordEnterpriseAccessDenied(c, p, "role_not_permitted")
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "your organization role does not permit this operation")
		c.Abort()
	}
}

func (a *App) requireNotAuditor() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !a.cfg.Enterprise.Mode {
			c.Next()
			return
		}
		p := currentPrincipal(c)
		if p.OrgRole == ent.RoleAuditor {
			a.recordEnterpriseAccessDenied(c, p, "auditor_write_or_private_denied")
			a.writeError(c, http.StatusForbidden, "FORBIDDEN", "auditor role cannot perform this operation")
			c.Abort()
			return
		}
		c.Next()
	}
}

func (a *App) requireEnterpriseAdminWrite() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !a.cfg.Enterprise.Mode || a.enterprise == nil {
			c.Next()
			return
		}
		tenantID := strings.TrimSpace(c.Param("tenantId"))
		if tenantID == "" {
			tenantID = currentPrincipal(c).Session.HumanTenantID
		}
		if _, err := a.enterprise.CheckAdminWrite(c.Request.Context(), tenantID); err != nil {
			a.writeEnterpriseError(c, "check enterprise admin write", err)
			c.Abort()
			return
		}
		c.Next()
	}
}

func (a *App) requireEnterpriseLicense(mod license.ModuleName) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !a.cfg.Enterprise.Mode || a.enterprise == nil {
			c.Next()
			return
		}
		tenantID := strings.TrimSpace(c.Param("tenantId"))
		if tenantID == "" {
			tenantID = currentPrincipal(c).Session.HumanTenantID
		}
		if _, err := a.enterprise.CheckModule(c.Request.Context(), tenantID, mod); err != nil {
			a.recordEnterpriseAccessDenied(c, currentPrincipal(c), "module_not_licensed:"+string(mod))
			a.writeEnterpriseError(c, "check enterprise license module", err)
			c.Abort()
			return
		}
		c.Next()
	}
}

func (a *App) recordEnterpriseAccessDenied(c *gin.Context, p principal, reason string) {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		return
	}
	tenantID := strings.TrimSpace(c.Param("tenantId"))
	if tenantID == "" {
		tenantID = p.Session.HumanTenantID
	}
	if tenantID == "" {
		return
	}
	a.enterprise.RecordEventBestEffort(c.Request.Context(), ent.AppendAuditInput{
		OrgID:      p.OrgID,
		TenantID:   tenantID,
		Category:   "rbac",
		Action:     "rbac.access_denied",
		Outcome:    "denied",
		Severity:   "warning",
		Actor:      enterpriseActorFromPrincipal(c, p),
		TargetType: "http_route",
		TargetID:   c.Request.Method + " " + c.Request.URL.Path,
		Metadata: map[string]any{
			"reason_code": reason,
			"http_method": c.Request.Method,
			"http_path":   c.Request.URL.Path,
		},
	})
}

// enforceEnterprisePublicRouteAccess applies the 4-role enterprise isolation
// matrix and external capability locks uniformly across all authenticated
// non-enterprise routes when TEAMHUB_ENTERPRISE_MODE is active.
func (a *App) enforceEnterprisePublicRouteAccess(c *gin.Context, p principal) bool {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		return true
	}
	path := c.Request.URL.Path
	method := c.Request.Method
	isReadOnly := method == http.MethodGet || method == http.MethodHead

	// 1. Auditor strict isolation: auditors may only read identity, session,
	// enterprise governance/audit endpoints, and local network activity.
	// Private member rooms, messages, documents, agents, computers, and any
	// non-enterprise mutations are strictly denied and audited.
	if p.OrgRole == ent.RoleAuditor {
		if !isAuditorPermittedPath(path, method) {
			a.recordEnterpriseAccessDenied(c, p, "auditor_private_scope_denied")
			a.writeError(c, http.StatusForbidden, "FORBIDDEN", "auditor role cannot access private workspaces or mutate resources")
			c.Abort()
			return false
		}
		return true
	}

	// 2. Member restrictions on tenant-shared administrative surfaces.
	if p.OrgRole == ent.RoleMember && !isReadOnly {
		if isTenantAdminMutationPath(path) {
			a.recordEnterpriseAccessDenied(c, p, "member_admin_route_denied")
			a.writeError(c, http.StatusForbidden, "FORBIDDEN", "member role cannot modify organization-shared resources")
			c.Abort()
			return false
		}
	}

	// 3. Org Policy Lock enforcement on external apps / channels / mobile relays.
	if !isReadOnly {
		tenantID := strings.TrimSpace(c.Param("tenantId"))
		if tenantID == "" {
			tenantID = p.Session.HumanTenantID
		}
		actor := enterpriseActorFromPrincipal(c, p)
		switch {
		case strings.HasPrefix(path, "/v0/external-connections") ||
			path == "/v0/external-apps/provider-key" ||
			strings.Contains(path, "/connectors/google-direct"):
			if err := a.enterprise.EnforceExternalCapability(c.Request.Context(), tenantID, policy.CapabilityExternalApps, actor); err != nil {
				a.writeEnterpriseError(c, "enforce external apps policy", err)
				c.Abort()
				return false
			}
		case strings.HasPrefix(path, "/v0/channels") ||
			strings.Contains(path, "/external-channels") ||
			strings.Contains(path, "/external-askers") ||
			strings.Contains(path, "/external-threads"):
			if err := a.enterprise.EnforceExternalCapability(c.Request.Context(), tenantID, policy.CapabilityExternalChannels, actor); err != nil {
				a.writeEnterpriseError(c, "enforce external channels policy", err)
				c.Abort()
				return false
			}
		case strings.HasPrefix(path, "/v0/mobile/relays"):
			if pol, err := a.enterprise.GetSecurityPolicy(c.Request.Context(), tenantID); err == nil && !pol.AllowMobileRelay {
				a.enterprise.RecordEventBestEffort(c.Request.Context(), ent.AppendAuditInput{
					OrgID:      p.OrgID,
					TenantID:   tenantID,
					Category:   "policy",
					Action:     "policy.violation_blocked",
					Outcome:    "denied",
					Severity:   "warning",
					Actor:      actor,
					TargetType: "enterprise_security_policy",
					TargetID:   "allow_mobile_relay",
					Metadata:   map[string]any{"field": "allow_mobile_relay", "reason_code": "mobile_relay_disabled"},
				})
				a.writeEnterpriseError(c, "enforce mobile relay policy", &ent.PolicyViolationError{
					Field:  "allow_mobile_relay",
					Reason: "mobile relay is disabled by organization security policy",
				})
				c.Abort()
				return false
			}
		}
	}

	return true
}

func isAuditorPermittedPath(path, method string) bool {
	switch path {
	case "/v0/me", "/v0/session", "/v0/session/renew", "/v0/auth/logout":
		return true
	case "/v0/local/network-activity", "/v0/local/airgap":
		return method == http.MethodGet
	}
	if strings.HasPrefix(path, "/v0/enterprise/") {
		return true
	}
	if strings.HasPrefix(path, "/v0/tenants/") && strings.Contains(path, "/enterprise/") {
		return true
	}
	if method == http.MethodGet && strings.HasPrefix(path, "/v0/tenants/") && !strings.Contains(path, "/private") {
		if strings.HasSuffix(path, "/team-bots") ||
			strings.HasSuffix(path, "/leak-audit") ||
			(strings.Contains(path, "/team-bots/") && strings.HasSuffix(path, "/knowledge")) {
			return true
		}
	}
	return false
}

func isTenantAdminMutationPath(path string) bool {
	if strings.HasPrefix(path, "/v0/web-search/") ||
		path == "/v0/external-apps/provider-key" ||
		strings.HasPrefix(path, "/v0/external-apps/provider-key/") ||
		strings.HasPrefix(path, "/v0/voice-provider-keys/") ||
		path == "/v0/mobile/relays" ||
		strings.HasPrefix(path, "/v0/mobile/relays/") ||
		path == "/v0/local/runtime-modules" ||
		path == "/v0/local/airgap" {
		return true
	}
	trimmed, ok := strings.CutPrefix(path, "/v0/tenants/")
	if !ok {
		trimmed, ok = strings.CutPrefix(path, "/v1/tenants/")
	}
	if !ok {
		return false
	}
	_, rest, ok := strings.Cut(trimmed, "/")
	if !ok {
		return false
	}
	rest = "/" + rest
	return strings.HasPrefix(rest, "/webhooks") ||
		strings.HasPrefix(rest, "/system-model-routes") ||
		strings.HasPrefix(rest, "/mcp-servers") ||
		strings.HasPrefix(rest, "/restart-resume-settings")
}

func enterpriseActorFromContext(c *gin.Context) ent.AuditActor {
	return enterpriseActorFromPrincipal(c, currentPrincipal(c))
}

func enterpriseActorFromPrincipal(c *gin.Context, p principal) ent.AuditActor {
	requestID, _ := c.Get("request_id")
	reqIDStr, _ := requestID.(string)
	return ent.AuditActor{
		AccountID: p.Session.AccountID,
		ActorID:   p.Session.HumanActorID,
		Email:     p.Session.Email,
		Role:      p.OrgRole,
		RequestID: reqIDStr,
		ClientIP:  c.GetString(clientAddressKey),
		UserAgent: c.Request.UserAgent(),
	}
}

func (a *App) writeEnterpriseError(c *gin.Context, action string, err error) {
	if err == nil {
		return
	}
	var pv *ent.PolicyViolationError
	if errors.As(err, &pv) {
		code := policy.ErrorCodePolicyLocked
		details := []httpapi.ErrorDetail{{
			Code:   &code,
			Field:  pv.Field,
			Reason: pv.Reason,
		}}
		a.writeErrorWithDetails(c, http.StatusForbidden, policy.ErrorCodePolicyLocked, pv.Error(), details)
		return
	}
	var ple *policy.PolicyLockedError
	if errors.As(err, &ple) {
		code := policy.ErrorCodePolicyLocked
		details := []httpapi.ErrorDetail{{
			Code:   &code,
			Field:  ple.Field,
			Reason: ple.Reason,
		}}
		a.writeErrorWithDetails(c, http.StatusForbidden, policy.ErrorCodePolicyLocked, ple.Error(), details)
		return
	}
	switch {
	case errors.Is(err, ent.ErrLicenseExpiredReadOnly):
		a.writeError(c, http.StatusForbidden, "LICENSE_EXPIRED_READONLY", err.Error())
	case errors.Is(err, ent.ErrModuleNotLicensed):
		a.writeError(c, http.StatusForbidden, "MODULE_NOT_LICENSED", err.Error())
	case errors.Is(err, ent.ErrSeatCapExceeded):
		a.writeError(c, http.StatusForbidden, "SEAT_CAP_EXCEEDED", err.Error())
	case errors.Is(err, ent.ErrInferenceNodeCapExceeded):
		a.writeError(c, http.StatusForbidden, "INFERENCE_NODE_CAP_EXCEEDED", err.Error())
	case errors.Is(err, ent.ErrLastOwnerProtected):
		a.writeError(c, http.StatusConflict, "LAST_OWNER_PROTECTED", err.Error())
	case errors.Is(err, ent.ErrSSOOnlyRequired):
		a.writeError(c, http.StatusForbidden, "SSO_ONLY_REQUIRED", err.Error())
	case errors.Is(err, ent.ErrMemberOffboarded):
		a.writeError(c, http.StatusUnauthorized, "MEMBER_OFFBOARDED", err.Error())
	case errors.Is(err, ent.ErrMemberSuspended):
		a.writeError(c, http.StatusForbidden, "MEMBER_SUSPENDED", err.Error())
	case errors.Is(err, ent.ErrModelNotAllowed):
		a.writeError(c, http.StatusForbidden, "MODEL_NOT_ALLOWED", err.Error())
	case errors.Is(err, ent.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", err.Error())
	case errors.Is(err, ent.ErrUnauthorized),
		errors.Is(err, ent.ErrOIDCStateInvalid),
		errors.Is(err, ent.ErrOIDCCookieMismatch),
		errors.Is(err, ent.ErrInvalidInviteToken):
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", err.Error())
	case errors.Is(err, ent.ErrEmailDomainNotAllowed),
		errors.Is(err, ent.ErrEmailNotVerified),
		errors.Is(err, ent.ErrSSOAccountLinkDenied),
		errors.Is(err, ent.ErrJITDisabled):
		a.writeError(c, http.StatusForbidden, "SSO_ACCESS_DENIED", err.Error())
	case errors.Is(err, ent.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", err.Error())
	case errors.Is(err, ent.ErrConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", err.Error())
	case errors.Is(err, ent.ErrInvalidLicense):
		a.writeEnterpriseLicenseInvalid(c, err)
	case errors.Is(err, ent.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, ent.ErrSecretBoxUnavailable):
		a.writeSecretEncryptionUnavailable(c, err)
	default:
		a.internalError(c, action, err)
	}
}

func (a *App) writeSecretEncryptionUnavailable(c *gin.Context, err error) {
	a.writeError(c, http.StatusServiceUnavailable, "SECRET_ENCRYPTION_UNAVAILABLE", err.Error())
}

func (a *App) writeEnterpriseLicenseInvalid(c *gin.Context, err error) {
	a.writeError(c, http.StatusBadRequest, "ENTERPRISE_LICENSE_INVALID", err.Error())
}

func (a *App) requireEnterpriseServiceReady(c *gin.Context) bool {
	if !a.requireEnterpriseMode(c) {
		return false
	}
	if a.enterprise == nil {
		a.writeError(c, http.StatusServiceUnavailable, "ENTERPRISE_UNAVAILABLE", "enterprise service is not initialized")
		return false
	}
	return true
}

func (a *App) requireEnterpriseOrgAdmin(c *gin.Context, reason, message string) bool {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		return true
	}
	p := currentPrincipal(c)
	switch p.OrgRole {
	case ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin:
		return true
	default:
		a.recordEnterpriseAccessDenied(c, p, reason)
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", message)
		return false
	}
}

func (a *App) requireEnterpriseTenantContext(c *gin.Context) (string, bool) {
	if !a.requireEnterpriseServiceReady(c) {
		return "", false
	}
	tenantID := c.Param("tenantId")
	if !a.requireSpace(c, tenantID) {
		return "", false
	}
	return tenantID, true
}
