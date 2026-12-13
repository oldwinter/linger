package app

import (
	"net/http"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// enterpriseRoutes mounts every on-premises enterprise contract route with its
// 4-role RBAC guard, license module check, and expired-readonly write gate.
func (a *App) enterpriseRoutes() []contractRoute {
	session := a.requireSession()
	entMode := a.requireEnterpriseModeMiddleware()
	adminWrite := a.requireEnterpriseAdminWrite()

	ownerOnly := a.requireOrgRole(ent.RoleOwner)
	admins := a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin)
	adminsAndAuditor := a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin, ent.RoleAuditor)
	allRoles := a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin, ent.RoleMember, ent.RoleAuditor)
	nonAuditors := a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin, ent.RoleMember)

	licSSO := a.requireEnterpriseLicense(license.ModuleSSO)
	licPolicy := a.requireEnterpriseLicense(license.ModulePolicyLock)
	licAudit := a.requireEnterpriseLicense(license.ModuleAuditExport)
	licPool := a.requireEnterpriseLicense(license.ModuleSharedInferencePool)

	return []contractRoute{
		route(http.MethodGet, "/v0/enterprise/sso/providers", nil, a.listPublicEnterpriseSSOProviders),
		route(http.MethodPost, "/v0/enterprise/sso/:providerSlug/start", nil, a.startEnterpriseSSOLogin),
		route(http.MethodGet, "/v0/enterprise/sso/:providerSlug/callback", httpapi.CompleteEnterpriseSSOCallbackParams{}, a.completeEnterpriseSSOCallback),

		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/status", nil, session, entMode, allRoles, a.getEnterpriseStatus),
		route(http.MethodPatch, "/v0/tenants/:tenantId/enterprise/organization", nil, session, entMode, ownerOnly, adminWrite, a.updateEnterpriseOrganization),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/license", nil, session, entMode, adminsAndAuditor, a.getEnterpriseLicense),
		route(http.MethodPut, "/v0/tenants/:tenantId/enterprise/license", nil, session, entMode, ownerOnly, a.installEnterpriseLicense),

		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/members", httpapi.ListEnterpriseMembersParams{}, session, entMode, adminsAndAuditor, a.listEnterpriseMembers),
		route(http.MethodPatch, "/v0/tenants/:tenantId/enterprise/members/:memberId", nil, session, entMode, admins, adminWrite, a.updateEnterpriseMember),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/members/:memberId/offboard", nil, session, entMode, admins, adminWrite, a.offboardEnterpriseMember),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/members/invitations", httpapi.ListEnterpriseMemberInvitationsParams{}, session, entMode, adminsAndAuditor, a.listEnterpriseMemberInvitations),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/members/invitations", nil, session, entMode, admins, adminWrite, a.createEnterpriseMemberInvitation),
		route(http.MethodDelete, "/v0/tenants/:tenantId/enterprise/members/invitations/:invitationId", nil, session, entMode, admins, adminWrite, a.revokeEnterpriseMemberInvitation),

		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/sso/providers", nil, session, entMode, adminsAndAuditor, a.listEnterpriseSSOProviders),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/sso/providers", nil, session, entMode, admins, adminWrite, licSSO, a.createEnterpriseSSOProvider),
		route(http.MethodPatch, "/v0/tenants/:tenantId/enterprise/sso/providers/:providerId", nil, session, entMode, admins, adminWrite, licSSO, a.updateEnterpriseSSOProvider),
		route(http.MethodDelete, "/v0/tenants/:tenantId/enterprise/sso/providers/:providerId", nil, session, entMode, admins, adminWrite, licSSO, a.deleteEnterpriseSSOProvider),

		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/security-policy", nil, session, entMode, allRoles, a.getEnterpriseSecurityPolicy),
		route(http.MethodPut, "/v0/tenants/:tenantId/enterprise/security-policy", nil, session, entMode, admins, adminWrite, licPolicy, a.updateEnterpriseSecurityPolicy),

		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/audit-events", httpapi.ListEnterpriseAuditEventsParams{}, session, entMode, adminsAndAuditor, a.listEnterpriseAuditEvents),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/audit-events/export", nil, session, entMode, adminsAndAuditor, licAudit, a.exportEnterpriseAuditReport),

		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/inference-pool/nodes", nil, session, entMode, allRoles, a.listEnterpriseInferenceNodes),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/inference-pool/nodes", nil, session, entMode, admins, adminWrite, licPool, a.createEnterpriseInferenceNode),
		route(http.MethodPatch, "/v0/tenants/:tenantId/enterprise/inference-pool/nodes/:nodeId", nil, session, entMode, admins, adminWrite, licPool, a.updateEnterpriseInferenceNode),
		route(http.MethodDelete, "/v0/tenants/:tenantId/enterprise/inference-pool/nodes/:nodeId", nil, session, entMode, admins, adminWrite, licPool, a.deleteEnterpriseInferenceNode),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/inference-pool/quotas", nil, session, entMode, adminsAndAuditor, a.listEnterpriseInferenceQuotas),
		route(http.MethodPut, "/v0/tenants/:tenantId/enterprise/inference-pool/quotas", nil, session, entMode, admins, adminWrite, licPool, a.upsertEnterpriseInferenceQuota),
		route(http.MethodDelete, "/v0/tenants/:tenantId/enterprise/inference-pool/quotas/:quotaId", nil, session, entMode, admins, adminWrite, licPool, a.deleteEnterpriseInferenceQuota),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/inference-pool/tokens", httpapi.ListEnterpriseInferenceTokensParams{}, session, entMode, allRoles, a.listEnterpriseInferenceTokens),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/inference-pool/tokens", nil, session, entMode, nonAuditors, adminWrite, licPool, a.createEnterpriseInferenceToken),
		route(http.MethodDelete, "/v0/tenants/:tenantId/enterprise/inference-pool/tokens/:tokenId", nil, session, entMode, nonAuditors, adminWrite, a.revokeEnterpriseInferenceToken),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/inference-pool/usage", httpapi.ListEnterpriseInferenceUsageParams{}, session, entMode, allRoles, a.listEnterpriseInferenceUsage),
	}
}
