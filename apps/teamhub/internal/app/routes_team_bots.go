package app

import (
	"net/http"

	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
)

// teamBotRoutes mounts every B-side Enterprise Intranet Shared Team Bot OpenAPI operation.
// Admin management requires Owner/Admin/SecurityAdmin; private 1:1 sessions are strictly
// isolated to the authenticated member (blocking Auditors, Admins, and Creators from
// inspecting others' threads); leak audit telemetry is zero-plaintext for Admins and Auditors.
func (a *App) teamBotRoutes() []contractRoute {
	session := a.requireSession()
	notAuditor := a.requireNotAuditor()
	adminOnly := a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin)
	adminWrite := a.requireEnterpriseAdminWrite()
	adminOrAuditor := a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin, ent.RoleAuditor)

	return []contractRoute{
		route(http.MethodGet, "/v0/tenants/:tenantId/team-bots", nil, session, a.listTeamBots),
		route(http.MethodPost, "/v0/tenants/:tenantId/team-bots", nil, session, adminOnly, adminWrite, a.publishTeamBot),
		route(http.MethodPatch, "/v0/tenants/:tenantId/team-bots/:botId", nil, session, adminOnly, adminWrite, a.updateTeamBot),
		route(http.MethodGet, "/v0/tenants/:tenantId/team-bots/:botId/private/session", nil, session, notAuditor, a.getTeamBotPrivateSession),
		route(http.MethodGet, "/v0/tenants/:tenantId/team-bots/:botId/private/sessions/:sessionId", nil, session, notAuditor, a.getTeamBotPrivateSessionById),
		route(http.MethodPost, "/v0/tenants/:tenantId/team-bots/:botId/private/messages", nil, session, notAuditor, a.sendTeamBotPrivateMessage),
		route(http.MethodPost, "/v0/tenants/:tenantId/team-bots/:botId/private/memories", nil, session, notAuditor, a.upsertTeamBotPrivateMemory),
		route(http.MethodDelete, "/v0/tenants/:tenantId/team-bots/:botId/private/memories/:memoryId", nil, session, notAuditor, a.deleteTeamBotPrivateMemory),
		route(http.MethodPost, "/v0/tenants/:tenantId/team-bots/:botId/private/connectors", nil, session, notAuditor, a.upsertTeamBotPrivateConnector),
		route(http.MethodDelete, "/v0/tenants/:tenantId/team-bots/:botId/private/connectors/:connectorId", nil, session, notAuditor, a.deleteTeamBotPrivateConnector),
		route(http.MethodPost, "/v0/tenants/:tenantId/team-bots/:botId/public-channel-check", nil, session, a.requireOrgRole(ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin), a.checkTeamBotPublicChannelMessage),
		route(http.MethodGet, "/v0/tenants/:tenantId/team-bots/:botId/knowledge", nil, session, a.listTeamBotKnowledge),
		route(http.MethodPost, "/v0/tenants/:tenantId/team-bots/:botId/knowledge/contributions", nil, session, notAuditor, a.submitTeamBotKnowledgeContribution),
		route(http.MethodPost, "/v0/tenants/:tenantId/team-bots/:botId/knowledge/contributions/:contributionId/review", nil, session, adminOnly, adminWrite, a.reviewTeamBotKnowledgeContribution),
		route(http.MethodGet, "/v0/tenants/:tenantId/team-bots/:botId/leak-audit", nil, session, adminOrAuditor, a.listTeamBotLeakAudit),
	}
}
