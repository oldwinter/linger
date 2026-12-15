package app

import (
	"net/http"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// trustNetworkRoutes mounts every C-side E2EE Trusted Person A2A Network OpenAPI operation.
// Auditors are strictly blocked from accessing personal trust circles.
func (a *App) trustNetworkRoutes() []contractRoute {
	session := a.requireSession()
	notAuditor := a.requireNotAuditor()
	return []contractRoute{
		route(http.MethodGet, "/v0/tenants/:tenantId/trust-network/status", nil, session, notAuditor, a.getTrustNetworkStatus),
		route(http.MethodGet, "/v0/tenants/:tenantId/trust-network/invites", nil, session, notAuditor, a.listTrustInvites),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/invites", nil, session, notAuditor, a.createTrustInvite),
		route(http.MethodDelete, "/v0/tenants/:tenantId/trust-network/invites/:inviteId", nil, session, notAuditor, a.revokeTrustInvite),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/invites/redeem", nil, session, notAuditor, a.redeemTrustInvite),
		route(http.MethodGet, "/v0/tenants/:tenantId/trust-network/peers", nil, session, notAuditor, a.listTrustPeers),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/peers/:peerId/consent", nil, session, notAuditor, a.respondTrustPeerConsent),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/peers/:peerId/revoke", nil, session, notAuditor, a.revokeTrustPeer),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/sync", nil, session, notAuditor, a.syncTrustNetwork),
		route(http.MethodGet, "/v0/tenants/:tenantId/trust-network/exchanges", httpapi.ListTrustExchangesParams{}, session, notAuditor, a.listTrustExchanges),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/exchanges/schedule", nil, session, notAuditor, a.proposeTrustScheduleAvailability),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/exchanges/file", nil, session, notAuditor, a.proposeTrustFileTransfer),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/exchanges/task-sync", nil, session, notAuditor, a.proposeTrustTaskSync),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/exchanges/:exchangeId/approve", nil, session, notAuditor, a.approveTrustExchange),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/exchanges/:exchangeId/reject", nil, session, notAuditor, a.rejectTrustExchange),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/exchanges/inbound", nil, session, notAuditor, a.receiveTrustInboundEnvelope),
		route(http.MethodGet, "/v0/tenants/:tenantId/trust-network/groups", nil, session, notAuditor, a.listTrustGroups),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/groups", nil, session, notAuditor, a.createTrustGroup),
		route(http.MethodGet, "/v0/tenants/:tenantId/trust-network/groups/:groupId/messages", nil, session, notAuditor, a.listTrustGroupMessages),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/groups/:groupId/messages", nil, session, notAuditor, a.postTrustGroupMessage),
		route(http.MethodPost, "/v0/tenants/:tenantId/trust-network/groups/:groupId/close", nil, session, notAuditor, a.closeTrustGroup),
	}
}
