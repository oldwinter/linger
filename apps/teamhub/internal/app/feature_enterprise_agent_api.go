package app

import (
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	enterpriseAgentPrincipalContextKey = "teamhub.enterprise_agent_principal"
	enterpriseAgentRouteCheckedKey     = "teamhub.enterprise_agent_route_checked"
)

type enterpriseAgentPrincipal struct {
	TenantID     string
	OrgID        string
	OrgRole      string
	AccountID    string
	ActorID      string
	Email        string
	AgentID      string
	AgentActorID string
}

// enforceEnterpriseAgentAPI applies enterprise RBAC isolation and Org Policy
// Lock capability checks uniformly across /api/agent/v1/* routes whenever
// TEAMHUB_ENTERPRISE_MODE is active.
func (a *App) enforceEnterpriseAgentAPI(c *gin.Context) {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		c.Next()
		return
	}
	token, ok := strictAgentBearer(c)
	if !ok || (!strings.HasPrefix(token, "th_agent_") && !strings.HasPrefix(token, agentcredential.RunTokenPrefix)) {
		// Defer missing or malformed bearer tokens to agentAPITarget so its
		// standard unauthenticated wire error remains consistent.
		c.Next()
		return
	}
	if hasMalformedExpectedIdentityHeaders(c) {
		c.Next()
		return
	}
	ep, ok := a.resolveEnterpriseAgentPrincipal(c, token, "")
	if !ok {
		return
	}
	if !a.enforceEnterpriseAgentRouteAccess(c, ep) {
		return
	}
	c.Set(enterpriseAgentRouteCheckedKey, true)
	c.Next()
}

func hasMalformedExpectedIdentityHeaders(c *gin.Context) bool {
	if c == nil || c.Request == nil {
		return false
	}
	tenants := c.Request.Header.Values("X-TeamHub-Expected-Tenant-Id")
	agents := c.Request.Header.Values("X-TeamHub-Expected-Agent-Id")
	if len(tenants) == 0 && len(agents) == 0 {
		return false
	}
	return len(tenants) != 1 || len(agents) != 1 ||
		tenants[0] == "" || agents[0] == "" ||
		len(tenants[0]) > 128 || len(agents[0]) > 128 ||
		strings.ContainsAny(tenants[0]+agents[0], " ,\t\r\n")
}

func cachedEnterpriseAgentPrincipal(c *gin.Context) (enterpriseAgentPrincipal, bool) {
	if c == nil {
		return enterpriseAgentPrincipal{}, false
	}
	raw, exists := c.Get(enterpriseAgentPrincipalContextKey)
	if !exists {
		return enterpriseAgentPrincipal{}, false
	}
	ep, ok := raw.(enterpriseAgentPrincipal)
	return ep, ok
}

func enterpriseAgentPrincipalFromCredential(p agentcredential.Principal) enterpriseAgentPrincipal {
	accountID := strings.TrimSpace(p.EnterpriseAccountID)
	if accountID == "" {
		accountID = strings.TrimSpace(p.SponsorAccountID)
	}
	actorID := strings.TrimSpace(p.SponsorActorID)
	if actorID == "" {
		actorID = strings.TrimSpace(p.AgentActorID)
	}
	return enterpriseAgentPrincipal{
		TenantID:     strings.TrimSpace(p.TenantID),
		OrgID:        strings.TrimSpace(p.EnterpriseOrgID),
		OrgRole:      strings.TrimSpace(p.EnterpriseRole),
		AccountID:    accountID,
		ActorID:      actorID,
		Email:        strings.TrimSpace(p.EnterpriseEmail),
		AgentID:      strings.TrimSpace(p.AgentID),
		AgentActorID: strings.TrimSpace(p.AgentActorID),
	}
}

func (a *App) resolveEnterpriseAgentPrincipal(
	c *gin.Context,
	token string,
	fallbackAction string,
) (enterpriseAgentPrincipal, bool) {
	if ep, ok := cachedEnterpriseAgentPrincipal(c); ok {
		if ep.OrgRole == ent.RoleAuditor {
			a.denyEnterpriseAgentAuditor(c, ep)
			return enterpriseAgentPrincipal{}, false
		}
		return ep, true
	}

	authCtx := c.Request.Context()
	if len(a.signingKey) > 0 && len(agentcredential.RunTokenSigningKeyFromContext(authCtx)) == 0 {
		authCtx = agentcredential.WithRunTokenSigningKey(authCtx, a.signingKey)
	}
	if tenants, agents := c.Request.Header.Values("X-TeamHub-Expected-Tenant-Id"), c.Request.Header.Values("X-TeamHub-Expected-Agent-Id"); len(tenants) == 1 && len(agents) == 1 && !hasMalformedExpectedIdentityHeaders(c) {
		authCtx = agentcredential.WithExpectedIdentity(authCtx, tenants[0], agents[0])
	}

	var ep enterpriseAgentPrincipal
	switch {
	case a.agentCredentials != nil:
		p, err := a.agentCredentials.Authenticate(authCtx, token)
		switch {
		case errors.Is(err, agentcredential.ErrAuditorForbidden):
			ep = enterpriseAgentPrincipalFromCredential(p)
			ep.OrgRole = ent.RoleAuditor
			a.denyEnterpriseAgentAuditor(c, ep)
			return enterpriseAgentPrincipal{}, false
		case errors.Is(err, agentcredential.ErrInvalid):
			a.writeAgentAPIError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired")
			c.Abort()
			return enterpriseAgentPrincipal{}, false
		case errors.Is(err, agentcredential.ErrForbidden):
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Agent operation is not allowed")
			c.Abort()
			return enterpriseAgentPrincipal{}, false
		case err != nil:
			a.writeAgentAuthError(c, "authenticate enterprise agent", err)
			c.Abort()
			return enterpriseAgentPrincipal{}, false
		}
		ep = enterpriseAgentPrincipalFromCredential(p)
	case a.agentAuth != nil:
		action := strings.TrimSpace(fallbackAction)
		if action == "" {
			if entry, exists := agentAPIRoutePolicyTable[c.Request.Method+" "+agentEnterpriseRoutePath(c)]; exists && entry.Action != "" {
				action = entry.Action
			} else {
				action = "whoami_capabilities"
			}
		}
		auth, err := a.agentAuth.Authorize(authCtx, token, action)
		if a.writeAgentAuthError(c, "authorize enterprise agent", err) {
			c.Abort()
			return enterpriseAgentPrincipal{}, false
		}
		if auth.Principal != nil {
			ep = enterpriseAgentPrincipalFromCredential(*auth.Principal)
		}
		if ep.AccountID == "" {
			ep.AccountID = strings.TrimSpace(auth.SponsorAccountID)
		}
		if ep.AccountID == "" {
			ep.AccountID = strings.TrimSpace(auth.UserArtifactOwnerAccountID)
		}
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Agent authentication is unavailable")
		c.Abort()
		return enterpriseAgentPrincipal{}, false
	}

	if ep.OrgRole == "" && ep.TenantID != "" && ep.AccountID != "" {
		pm, err := a.enterprise.ResolvePrincipalMembership(authCtx, ep.TenantID, ep.AccountID)
		if err != nil {
			if errors.Is(err, ent.ErrMemberOffboarded) || errors.Is(err, ent.ErrMemberSuspended) {
				a.writeAgentAPIError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired")
				c.Abort()
				return enterpriseAgentPrincipal{}, false
			}
			c.Header("Cache-Control", "no-store")
			a.writeEnterpriseError(c, "resolve enterprise agent membership", err)
			c.Abort()
			return enterpriseAgentPrincipal{}, false
		}
		ep.OrgID = pm.OrgID
		ep.OrgRole = pm.Role
		ep.AccountID = pm.AccountID
		if ep.ActorID == "" {
			ep.ActorID = pm.ActorID
		}
	}

	if ep.OrgRole == ent.RoleAuditor {
		a.denyEnterpriseAgentAuditor(c, ep)
		return enterpriseAgentPrincipal{}, false
	}

	c.Set(enterpriseAgentPrincipalContextKey, ep)
	return ep, true
}

func agentEnterpriseRoutePath(c *gin.Context) string {
	if c == nil {
		return ""
	}
	if full := strings.TrimRight(c.FullPath(), "/"); full != "" {
		return full
	}
	if c.Request != nil && c.Request.URL != nil {
		return strings.TrimRight(c.Request.URL.Path, "/")
	}
	return ""
}

func (a *App) enforceEnterpriseAgentRouteAccess(c *gin.Context, ep enterpriseAgentPrincipal) bool {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		return true
	}
	if ep.OrgRole == ent.RoleAuditor {
		a.denyEnterpriseAgentAuditor(c, ep)
		return false
	}
	routePath := agentEnterpriseRoutePath(c)
	if isEnterpriseAgentAdminWritePath(routePath) {
		if !a.enforceEnterpriseAgentOrgAdmin(c, ep, "member_admin_route_denied", "member role cannot modify organization-shared resources") {
			return false
		}
	}
	if capability, guarded := enterpriseAgentRouteCapability(routePath); guarded {
		if !a.enforceEnterpriseAgentCapability(c, ep, capability) {
			return false
		}
	}
	return true
}

func isEnterpriseAgentAdminWritePath(path string) bool {
	switch path {
	case "/api/agent/v1/webhooks",
		"/api/agent/v1/webhooks/updates",
		"/api/agent/v1/webhooks/rotate-secret",
		"/api/agent/v1/webhooks/deletion":
		return true
	default:
		return false
	}
}

func isEnterpriseAgentWebhookWriteAction(action string) bool {
	switch action {
	case webhook.ActionCreateWebhook,
		webhook.ActionUpdateWebhook,
		webhook.ActionRotateWebhook,
		webhook.ActionDeleteWebhook:
		return true
	default:
		return false
	}
}

func enterpriseAgentRouteCapability(path string) (policy.Capability, bool) {
	switch {
	case strings.HasPrefix(path, "/api/agent/v1/external-channels/"):
		return policy.CapabilityExternalChannels, true
	case strings.HasPrefix(path, "/api/agent/v1/web/"):
		return policy.CapabilityWebSearch, true
	case strings.HasPrefix(path, "/api/agent/v1/apps/"):
		return policy.CapabilityExternalApps, true
	default:
		return "", false
	}
}

func isEnterpriseOrgAdminRole(role string) bool {
	switch role {
	case ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin:
		return true
	default:
		return false
	}
}

func (a *App) denyEnterpriseAgentAuditor(c *gin.Context, ep enterpriseAgentPrincipal) {
	a.recordEnterpriseAgentAccessDenied(c, ep, "auditor_private_scope_denied")
	c.Header("Cache-Control", "no-store")
	a.writeError(c, http.StatusForbidden, "FORBIDDEN", "auditor role cannot access private workspaces or mutate resources")
	c.Abort()
}

func (a *App) enforceEnterpriseAgentOrgAdmin(c *gin.Context, ep enterpriseAgentPrincipal, reason, message string) bool {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		return true
	}
	if isEnterpriseOrgAdminRole(ep.OrgRole) {
		return true
	}
	a.recordEnterpriseAgentAccessDenied(c, ep, reason)
	c.Header("Cache-Control", "no-store")
	a.writeError(c, http.StatusForbidden, "FORBIDDEN", message)
	c.Abort()
	return false
}

func (a *App) enforceEnterpriseAgentCapability(c *gin.Context, ep enterpriseAgentPrincipal, capability policy.Capability) bool {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		return true
	}
	if err := a.enterprise.EnforceExternalCapability(
		c.Request.Context(),
		ep.TenantID,
		capability,
		enterpriseActorFromAgentPrincipal(c, ep),
	); err != nil {
		c.Header("Cache-Control", "no-store")
		a.writeEnterpriseError(c, "enforce enterprise agent "+string(capability)+" policy", err)
		c.Abort()
		return false
	}
	return true
}

func enterpriseActorFromAgentPrincipal(c *gin.Context, ep enterpriseAgentPrincipal) ent.AuditActor {
	requestID, _ := c.Get("request_id")
	reqIDStr, _ := requestID.(string)
	userAgent := ""
	if c.Request != nil {
		userAgent = c.Request.UserAgent()
	}
	return ent.AuditActor{
		AccountID: ep.AccountID,
		ActorID:   ep.ActorID,
		Email:     ep.Email,
		Role:      ep.OrgRole,
		RequestID: reqIDStr,
		ClientIP:  c.GetString(clientAddressKey),
		UserAgent: userAgent,
	}
}

func (a *App) recordEnterpriseAgentAccessDenied(c *gin.Context, ep enterpriseAgentPrincipal, reason string) {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil || strings.TrimSpace(ep.TenantID) == "" {
		return
	}
	orgID := strings.TrimSpace(ep.OrgID)
	if orgID == "" {
		if org, err := a.enterprise.EnsureOrganization(c.Request.Context(), ep.TenantID); err == nil {
			orgID = org.ID
		}
	}
	if orgID == "" {
		return
	}
	method, path := "", ""
	if c.Request != nil {
		method = c.Request.Method
		if c.Request.URL != nil {
			path = c.Request.URL.Path
		}
	}
	a.enterprise.RecordEventBestEffort(c.Request.Context(), ent.AppendAuditInput{
		OrgID:      orgID,
		TenantID:   ep.TenantID,
		Category:   "rbac",
		Action:     "rbac.access_denied",
		Outcome:    "denied",
		Severity:   "warning",
		Actor:      enterpriseActorFromAgentPrincipal(c, ep),
		TargetType: "http_route",
		TargetID:   strings.TrimSpace(method + " " + path),
		Metadata: map[string]any{
			"reason_code":    reason,
			"http_method":    method,
			"http_path":      path,
			"agent_id":       ep.AgentID,
			"agent_actor_id": ep.AgentActorID,
			"surface":        "agent_api",
		},
	})
}

func (a *App) enterpriseAgentWebhookBearer(c *gin.Context, action string) (string, bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return "", false
	}
	if !a.cfg.Enterprise.Mode || a.enterprise == nil || c.GetBool(enterpriseAgentRouteCheckedKey) {
		return token, true
	}
	ep, ok := a.resolveEnterpriseAgentPrincipal(c, token, action)
	if !ok {
		return "", false
	}
	if isEnterpriseAgentWebhookWriteAction(action) {
		if !a.enforceEnterpriseAgentOrgAdmin(c, ep, "member_admin_route_denied", "member role cannot modify organization-shared resources") {
			return "", false
		}
	}
	return token, true
}

func (a *App) enterpriseAgentExternalChannelBearer(c *gin.Context) (string, bool) {
	return a.enterpriseAgentCapabilityBearer(c, policy.CapabilityExternalChannels, "list_external_channel_bindings")
}

func (a *App) enterpriseAgentWebSearchBearer(c *gin.Context) (string, bool) {
	return a.enterpriseAgentCapabilityBearer(c, policy.CapabilityWebSearch, webSearchAction)
}

func (a *App) enterpriseAgentExternalAppsBearer(c *gin.Context) (string, bool) {
	return a.enterpriseAgentCapabilityBearer(c, policy.CapabilityExternalApps, "list_connected_apps")
}

func (a *App) enterpriseAgentCapabilityBearer(c *gin.Context, capability policy.Capability, fallbackAction string) (string, bool) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return "", false
	}
	if !a.cfg.Enterprise.Mode || a.enterprise == nil || c.GetBool(enterpriseAgentRouteCheckedKey) {
		return token, true
	}
	ep, ok := a.resolveEnterpriseAgentPrincipal(c, token, fallbackAction)
	if !ok {
		return "", false
	}
	if !a.enforceEnterpriseAgentCapability(c, ep, capability) {
		return "", false
	}
	return token, true
}
