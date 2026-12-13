package app

import (
	"net/http"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// enterpriseRoutes mounts every on-premises enterprise contract route.
func (a *App) enterpriseRoutes() []contractRoute {
	session := a.requireSession()
	return []contractRoute{
		route(http.MethodGet, "/v0/enterprise/sso/providers", nil, a.listPublicEnterpriseSSOProviders),
		route(http.MethodPost, "/v0/enterprise/sso/:providerSlug/start", nil, a.startEnterpriseSSOLogin),
		route(http.MethodGet, "/v0/enterprise/sso/:providerSlug/callback", httpapi.CompleteEnterpriseSSOCallbackParams{}, a.completeEnterpriseSSOCallback),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/status", nil, session, a.getEnterpriseStatus),
		route(http.MethodPatch, "/v0/tenants/:tenantId/enterprise/organization", nil, session, a.updateEnterpriseOrganization),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/license", nil, session, a.getEnterpriseLicense),
		route(http.MethodPut, "/v0/tenants/:tenantId/enterprise/license", nil, session, a.installEnterpriseLicense),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/members", httpapi.ListEnterpriseMembersParams{}, session, a.listEnterpriseMembers),
		route(http.MethodPatch, "/v0/tenants/:tenantId/enterprise/members/:memberId", nil, session, a.updateEnterpriseMember),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/members/:memberId/offboard", nil, session, a.offboardEnterpriseMember),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/members/invitations", httpapi.ListEnterpriseMemberInvitationsParams{}, session, a.listEnterpriseMemberInvitations),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/members/invitations", nil, session, a.createEnterpriseMemberInvitation),
		route(http.MethodDelete, "/v0/tenants/:tenantId/enterprise/members/invitations/:invitationId", nil, session, a.revokeEnterpriseMemberInvitation),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/sso/providers", nil, session, a.listEnterpriseSSOProviders),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/sso/providers", nil, session, a.createEnterpriseSSOProvider),
		route(http.MethodPatch, "/v0/tenants/:tenantId/enterprise/sso/providers/:providerId", nil, session, a.updateEnterpriseSSOProvider),
		route(http.MethodDelete, "/v0/tenants/:tenantId/enterprise/sso/providers/:providerId", nil, session, a.deleteEnterpriseSSOProvider),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/security-policy", nil, session, a.getEnterpriseSecurityPolicy),
		route(http.MethodPut, "/v0/tenants/:tenantId/enterprise/security-policy", nil, session, a.updateEnterpriseSecurityPolicy),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/audit-events", httpapi.ListEnterpriseAuditEventsParams{}, session, a.listEnterpriseAuditEvents),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/audit-events/export", nil, session, a.exportEnterpriseAuditReport),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/inference-pool/nodes", nil, session, a.listEnterpriseInferenceNodes),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/inference-pool/nodes", nil, session, a.createEnterpriseInferenceNode),
		route(http.MethodPatch, "/v0/tenants/:tenantId/enterprise/inference-pool/nodes/:nodeId", nil, session, a.updateEnterpriseInferenceNode),
		route(http.MethodDelete, "/v0/tenants/:tenantId/enterprise/inference-pool/nodes/:nodeId", nil, session, a.deleteEnterpriseInferenceNode),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/inference-pool/quotas", nil, session, a.listEnterpriseInferenceQuotas),
		route(http.MethodPut, "/v0/tenants/:tenantId/enterprise/inference-pool/quotas", nil, session, a.upsertEnterpriseInferenceQuota),
		route(http.MethodDelete, "/v0/tenants/:tenantId/enterprise/inference-pool/quotas/:quotaId", nil, session, a.deleteEnterpriseInferenceQuota),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/inference-pool/tokens", httpapi.ListEnterpriseInferenceTokensParams{}, session, a.listEnterpriseInferenceTokens),
		route(http.MethodPost, "/v0/tenants/:tenantId/enterprise/inference-pool/tokens", nil, session, a.createEnterpriseInferenceToken),
		route(http.MethodDelete, "/v0/tenants/:tenantId/enterprise/inference-pool/tokens/:tokenId", nil, session, a.revokeEnterpriseInferenceToken),
		route(http.MethodGet, "/v0/tenants/:tenantId/enterprise/inference-pool/usage", httpapi.ListEnterpriseInferenceUsageParams{}, session, a.listEnterpriseInferenceUsage),
	}
}
