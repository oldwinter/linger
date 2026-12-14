package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestWave2NULByteHandlerValidationRejectsWith400(t *testing.T) {
	t.Parallel()

	// #1237: validRoomText and resolveAgentTargetRoomID reject NUL bytes.
	nulName := "bad\x00room"
	if validRoomText(&nulName, nil) {
		t.Fatal("validRoomText must reject NUL in room name")
	}
	nulDesc := "bad\x00desc"
	if validRoomText(nil, &nulDesc) {
		t.Fatal("validRoomText must reject NUL in room description")
	}
	nulRoomID := "room_\x00bad"
	if _, ok := resolveAgentTargetRoomID(&nulRoomID, agentauth.Authorization{}); ok {
		t.Fatal("resolveAgentTargetRoomID must reject NUL in room_id")
	}
	if isValidAgentIdentifier("msg_\x00bad") {
		t.Fatal("isValidAgentIdentifier must reject NUL in identifier")
	}

	// #1322: validAgentName / validAgentText reject NUL bytes.
	if validAgentName("bad\x00agent") {
		t.Fatal("validAgentName must reject NUL")
	}
	if validAgentText("good", "bad\x00instructions") {
		t.Fatal("validAgentText must reject NUL instructions")
	}

	application := newLocalAiLabTestApp("", "")
	session := localAiTestSessionFor("acct_alice", "actor_alice", "tenant_acme")

	// #1322: GET /v0/tenants/:tid/agents?q=bad%00q -> 400 INVALID_REQUEST.
	c, rec := localAiTestContextWithSession(http.MethodGet, "/v0/tenants/tenant_acme/agents?q=bad%00q", nil, gin.Params{{Key: "tenantId", Value: "tenant_acme"}}, session)
	application.listTenantAgents(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("listTenantAgents NUL q status=%d body=%s, want 400", rec.Code, rec.Body.String())
	}

	// #1322: POST /v0/tenants/:tid/agents with NUL name -> 400 INVALID_REQUEST.
	c, rec = localAiTestContextWithSession(http.MethodPost, "/v0/tenants/tenant_acme/agents", map[string]any{
		"name":         "bad\x00agent",
		"instructions": "help",
	}, gin.Params{{Key: "tenantId", Value: "tenant_acme"}}, session)
	application.createTenantAgent(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("createTenantAgent NUL name status=%d body=%s, want 400", rec.Code, rec.Body.String())
	}

	// #1237: Human room & message pin endpoints reject NUL IDs with 400.
	c, rec = localAiTestContextWithSession(http.MethodGet, "/v0/rooms/room%00bad", nil, gin.Params{{Key: "roomId", Value: "room_\x00bad"}}, session)
	application.getRoom(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("getRoom NUL roomId status=%d body=%s, want 400", rec.Code, rec.Body.String())
	}

	c, rec = localAiTestContextWithSession(http.MethodPut, "/v0/rooms/room_1/messages/msg%00bad/pin", nil, gin.Params{
		{Key: "roomId", Value: "room_1"},
		{Key: "messageId", Value: "msg_\x00bad"},
	}, session)
	application.putMessagePin(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("putMessagePin NUL messageId status=%d body=%s, want 400", rec.Code, rec.Body.String())
	}

	// #1276: Agent widgets & alchemy handlers reject NUL bytes with 400 invalid_request BEFORE confirmation cards or DB queries.
	agentApp := &App{
		agentAuth: stubCliFacadeAuthorizer{auth: agentauth.Authorization{
			Principal: &agentcredential.Principal{
				CredentialID:             "cred_1",
				TenantID:                 "tenant_acme",
				AgentActorID:             "actor_agent",
				AgentID:                  "agent_1",
				AgentType:                "anotherme",
				UserArtifactOwnerActorID: "actor_alice",
				SponsorActorID:           "actor_alice",
			},
			SponsorAccountID:           "acct_alice",
			UserArtifactOwnerAccountID: "acct_alice",
		}},
	}
	runAgentPost := func(handler gin.HandlerFunc, path, body string) *httptest.ResponseRecorder {
		r := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(r)
		ctx.Request = httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		ctx.Request.Header.Set("Content-Type", "application/json")
		ctx.Request.Header.Set("Authorization", "Bearer tok_test")
		handler(ctx)
		return r
	}

	widgetCreateCases := []struct {
		name string
		body string
	}{
		{"nul_title", `{"source_room_id":"room_1","source_message_id":"msg_1","title":"bad\u0000title","html_fragment":"<div>ok</div>"}`},
		{"nul_html", `{"source_room_id":"room_1","source_message_id":"msg_1","title":"ok","html_fragment":"<div>bad\u0000html</div>"}`},
		{"nul_source_room", `{"source_room_id":"room_\u00001","source_message_id":"msg_1","title":"ok","html_fragment":"<div>ok</div>"}`},
	}
	for _, tc := range widgetCreateCases {
		r := runAgentPost(agentApp.createAgentPinnedWidget, "/api/agent/v1/widgets", tc.body)
		if r.Code != http.StatusBadRequest || !strings.Contains(r.Body.String(), `"invalid_request"`) {
			t.Fatalf("createAgentPinnedWidget %s status=%d body=%s, want 400 invalid_request", tc.name, r.Code, r.Body.String())
		}
	}

	r := runAgentPost(agentApp.updateAgentPinnedWidget, "/api/agent/v1/widgets/update", `{"widget_id":"pw_\u0000bad","title":"ok"}`)
	if r.Code != http.StatusBadRequest || !strings.Contains(r.Body.String(), `"invalid_request"`) {
		t.Fatalf("updateAgentPinnedWidget NUL id status=%d body=%s, want 400 invalid_request", r.Code, r.Body.String())
	}
	r = runAgentPost(agentApp.deleteAgentPinnedWidget, "/api/agent/v1/widgets/delete", `{"widget_id":"pw_\u0000bad"}`)
	if r.Code != http.StatusBadRequest || !strings.Contains(r.Body.String(), `"invalid_request"`) {
		t.Fatalf("deleteAgentPinnedWidget NUL id status=%d body=%s, want 400 invalid_request", r.Code, r.Body.String())
	}
	r = runAgentPost(agentApp.updateAgentAlchemyTicket, "/api/agent/v1/alchemy/tickets/update", `{"ticket_id":"tk_\u0000bad","flipped_note":"hi"}`)
	if r.Code != http.StatusBadRequest || !strings.Contains(r.Body.String(), `"invalid_request"`) {
		t.Fatalf("updateAgentAlchemyTicket NUL id status=%d body=%s, want 400 invalid_request", r.Code, r.Body.String())
	}
	r = runAgentPost(agentApp.actAgentAlchemyUndercurrent, "/api/agent/v1/alchemy/undercurrents/act", `{"experiment_id":"exp_\u0000bad","action":"mute"}`)
	if r.Code != http.StatusBadRequest || !strings.Contains(r.Body.String(), `"invalid_request"`) {
		t.Fatalf("actAgentAlchemyUndercurrent NUL id status=%d body=%s, want 400 invalid_request", r.Code, r.Body.String())
	}
}
