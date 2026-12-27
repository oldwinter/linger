package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	nodeapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

type ephemeralPlacementStub struct {
	owner  string
	filter store.ListAnotherMePlacementsParams
}

func (s *ephemeralPlacementStub) AnotherMePlacements(_ context.Context, filter store.ListAnotherMePlacementsParams) (teamhubinternal.AnotherMePlacementList, error) {
	s.filter = filter
	return teamhubinternal.AnotherMePlacementList{Items: []teamhubinternal.AnotherMePlacement{{
		TenantId: "space", OwnerActorId: s.owner, ComputerId: "mac", AgentId: "delegate", Status: "active",
	}}}, nil
}

func ephemeralRequest(body string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/space/ephemeral-chat/stream", strings.NewReader(body))
	c.Params = gin.Params{{Key: "tenantId", Value: "space"}}
	c.Set("request_id", "test")
	c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "account", HumanTenantID: "space", HumanActorID: "human"}})
	return c, rec
}

const ephemeralTurns = `{"model":"localmodels-lib-test/q","local_only":true,"messages":[{"role":"user","content":"first"},{"role":"assistant","content":"reply"},{"role":"user","content":"follow up"}]}`

func TestEphemeralChatGuards(t *testing.T) {
	t.Parallel()
	a := &App{}
	c, rec := ephemeralRequest(ephemeralTurns)
	a.requireSession()(c)
	if rec.Code != 401 || !c.IsAborted() {
		t.Fatalf("unauthenticated request: %d", rec.Code)
	}
	for _, tc := range []struct {
		name, body, tenant string
		want               int
	}{
		{"cross tenant", ephemeralTurns, "other", 404},
		{"placement injection", strings.Replace(ephemeralTurns, "{", `{"computer_id":"other",`, 1), "space", 400},
		{"missing boundary", strings.Replace(ephemeralTurns, `"local_only":true,`, "", 1), "space", 400},
		{"null boundary", strings.Replace(ephemeralTurns, "true", "null", 1), "space", 400},
		{"malformed turns", strings.Replace(ephemeralTurns, "assistant", "user", 1), "space", 400},
		{"empty history", `{"model":"q","messages":[]}`, "space", 400},
		{"cloud while offline", strings.Replace(ephemeralTurns, "true", "false", 1), "space", 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, rec := ephemeralRequest(tc.body)
			c.Params[0].Value = tc.tenant
			a.serveEphemeralChat(c, nil, func() bool { return true })
			if rec.Code != tc.want || strings.Contains(rec.Body.String(), "follow up") {
				t.Fatalf("status %d", rec.Code)
			}
		})
	}
	c, rec = ephemeralRequest(ephemeralTurns)
	a.serveEphemeralChat(c, &ephemeralPlacementStub{owner: "someone-else"}, func() bool { return false })
	if rec.Code != 503 {
		t.Fatalf("wrong owner accepted: %d", rec.Code)
	}
}

func TestEphemeralChatEnterpriseCloudPolicy(t *testing.T) {
	t.Parallel()
	t.Run("strict enterprise config fails closed", func(t *testing.T) {
		a := &App{cfg: config.Config{Enterprise: config.EnterpriseConfig{
			Mode: true, StrictAirgap: true,
		}}}
		c, rec := ephemeralRequest(strings.Replace(ephemeralTurns, "true", "false", 1))
		a.serveEphemeralChat(c, nil, func() bool { return false })
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "AIRGAP_BLOCKED") {
			t.Fatalf("strict enterprise policy: %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("block public cloud models policy", func(t *testing.T) {
		svc := newEnterpriseUnitTestService(t, "space", ent.UpdateSecurityPolicyInput{
			BlockPublicCloudModels:    true,
			AllowExternalMCP:          true,
			AllowMobileRelay:          true,
			AllowSkillExternalInstall: true,
			MaxSessionTTLHours:        24,
			AuditRetentionDays:        365,
			DLPRedactSecrets:          true,
		})
		t.Cleanup(svc.Close)
		a := &App{
			cfg:        config.Config{Enterprise: config.EnterpriseConfig{Mode: true}},
			enterprise: svc,
		}
		c, rec := ephemeralRequest(strings.Replace(ephemeralTurns, "true", "false", 1))
		a.serveEphemeralChat(c, nil, func() bool { return false })
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "AIRGAP_BLOCKED") {
			t.Fatalf("cloud policy: %d %s", rec.Code, rec.Body.String())
		}
	})
}

func TestEphemeralChatStreamsWithoutPersistence(t *testing.T) {
	t.Parallel()
	const response = "{\"delta\":\"hi\"}\n{\"done\":\"hi!\"}\n"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input nodeapi.EphemeralChatInvocation
		if r.Header.Get("Authorization") != "Bearer test-service" || r.URL.Path != "/internal/v1/ephemeral-chat" || json.NewDecoder(r.Body).Decode(&input) != nil ||
			input.OwnerActorId != "human" || input.TenantId != "space" || input.AgentId != "delegate" || input.ComputerId != "mac" {
			t.Error("invalid invocation scope")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		body := response
		if input.Chat == nil {
			body = `{"items":[]}`
		} else if len(input.Chat.Messages) != 3 || input.Chat.Messages[2].Content != "follow up" {
			t.Error("lost history")
		}
		if _, err := fmt.Fprint(w, body); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	// No persistence services, database, Room, Message or Execution Context
	// repositories are installed. The only dependency permits placement reads.
	a := &App{cfg: config.Config{NodeServicesURL: server.URL, NodeServicesInternalToken: "test-service"}}
	placements := &ephemeralPlacementStub{owner: "human"}
	c, rec := ephemeralRequest(ephemeralTurns)
	a.serveEphemeralChat(c, placements, func() bool { return true })
	if rec.Code != 200 || rec.Body.String() != response || !rec.Flushed || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("stream: %d %s", rec.Code, rec.Body.String())
	}
	if placements.filter.TenantID != "space" || placements.filter.OwnerActorID != "human" {
		t.Fatal("unscoped placement read")
	}
	c, rec = ephemeralRequest("")
	c.Request.Method = http.MethodGet
	a.serveEphemeralChat(c, placements, func() bool { return false })
	if rec.Code != 200 || rec.Body.String() != `{"items":[]}` {
		t.Fatalf("catalog: %d", rec.Code)
	}
	badRequestServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = fmt.Fprint(w, `{"error":{"code":"INVALID_MODEL","message":"internal detail"}}`)
	}))
	defer badRequestServer.Close()
	a.cfg.NodeServicesURL = badRequestServer.URL
	c, rec = ephemeralRequest(ephemeralTurns)
	a.serveEphemeralChat(c, placements, func() bool { return false })
	if rec.Code != http.StatusBadRequest || strings.Contains(rec.Body.String(), "internal detail") || !strings.Contains(rec.Body.String(), "INVALID_REQUEST") {
		t.Fatalf("invalid downstream request: %d %s", rec.Code, rec.Body.String())
	}
}
