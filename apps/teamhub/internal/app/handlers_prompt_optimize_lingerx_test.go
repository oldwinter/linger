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
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	nodeapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type promptOptimizePlacementStub struct {
	owner             string
	localRuntimeType  teamhubinternal.LocalRuntimeType
	runtimeModel      *string
	workloadOverrides *map[string]teamhubinternal.SystemModelRouteOverride
	filter            store.ListAnotherMePlacementsParams
}

func (s *promptOptimizePlacementStub) AnotherMePlacements(_ context.Context, filter store.ListAnotherMePlacementsParams) (teamhubinternal.AnotherMePlacementList, error) {
	s.filter = filter
	runtimeType := s.localRuntimeType
	if runtimeType == "" {
		runtimeType = teamhubinternal.LocalRuntimeTypePi
	}
	return teamhubinternal.AnotherMePlacementList{Items: []teamhubinternal.AnotherMePlacement{{
		TenantId:          "space",
		OwnerActorId:      s.owner,
		ComputerId:        "mac",
		AgentId:           "delegate",
		LocalRuntimeType:  runtimeType,
		RuntimeModel:      s.runtimeModel,
		Status:            "active",
		WorkloadOverrides: s.workloadOverrides,
	}}}, nil
}

type promptOptimizeRoomStub struct {
	rooms map[string]httpapi.Room
}

func (s *promptOptimizeRoomStub) GetRoom(_ context.Context, _, roomID string) (httpapi.Room, error) {
	room, ok := s.rooms[roomID]
	if !ok {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	return room, nil
}

type promptOptimizeAgentStub struct {
	items []httpapi.TenantAgent
}

func (s *promptOptimizeAgentStub) ListTenantAgents(_ context.Context, _, _ string, _ agentregistry.DirectoryPage) (httpapi.TenantAgentPage, error) {
	return httpapi.TenantAgentPage{Items: s.items}, nil
}

func promptOptimizeRequest(body string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/space/prompt-optimize", strings.NewReader(body))
	c.Params = gin.Params{{Key: "tenantId", Value: "space"}}
	c.Set("request_id", "test-prompt-opt")
	c.Set(principalKey, principal{Session: store.GetActiveSessionRow{
		AccountID:     "account",
		HumanTenantID: "space",
		HumanActorID:  "human",
	}})
	return c, rec
}

func TestPromptOptimizeSecurityGuards(t *testing.T) {
	const secretDraft = "SUPER_SECRET_UNSENT_DRAFT_TOKEN_98765"
	a := &App{}

	// Unauthenticated request is rejected by requireSession middleware with 401.
	c, rec := promptOptimizeRequest(`{"prompt":"` + secretDraft + `"}`)
	a.requireSession()(c)
	if rec.Code != http.StatusUnauthorized || !c.IsAborted() {
		t.Fatalf("unauthenticated request: %d", rec.Code)
	}

	placements := &promptOptimizePlacementStub{owner: "human"}
	rooms := &promptOptimizeRoomStub{
		rooms: map[string]httpapi.Room{
			"room-other-tenant": {Id: "room-other-tenant", TenantId: "other"},
		},
	}

	overLimitPrompt := `{"prompt":"` + strings.Repeat("a", promptOptimizeMaxChars+1) + `"}`
	// Surrogate pair (4-byte UTF-8 emoji = 2 UTF-16 code units): 12001 emojis = 24002 UTF-16 code units.
	overLimitEmoji := `{"prompt":"` + strings.Repeat("🚀", 12001) + `"}`
	overBodyLimit := `{"prompt":"` + secretDraft + strings.Repeat("x", promptOptimizeMaxBodyBytes) + `"}`

	for _, tc := range []struct {
		name   string
		body   string
		tenant string
		want   int
	}{
		{"cross tenant", `{"prompt":"` + secretDraft + `"}`, "other", http.StatusNotFound},
		{"unknown field", `{"prompt":"` + secretDraft + `","computer_id":"evil"}`, "space", http.StatusBadRequest},
		{"empty prompt", `{"prompt":"   "}`, "space", http.StatusBadRequest},
		{"over max utf16 chars", overLimitPrompt, "space", http.StatusBadRequest},
		{"over max utf16 surrogate pairs", overLimitEmoji, "space", http.StatusBadRequest},
		{"invalid mode", `{"prompt":"` + secretDraft + `","mode":"terminal"}`, "space", http.StatusBadRequest},
		{"over 128KiB body cap", overBodyLimit, "space", http.StatusRequestEntityTooLarge},
		{"non-member room", `{"prompt":"` + secretDraft + `","room_id":"missing-room"}`, "space", http.StatusNotFound},
		{"cross-tenant room", `{"prompt":"` + secretDraft + `","room_id":"room-other-tenant"}`, "space", http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, rec := promptOptimizeRequest(tc.body)
			c.Params[0].Value = tc.tenant
			a.servePromptOptimize(c, placements, rooms, nil, func() bool { return false })
			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d (body: %s)", rec.Code, tc.want, rec.Body.String())
			}
			if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("missing security headers: cache=%q nosniff=%q", rec.Header().Get("Cache-Control"), rec.Header().Get("X-Content-Type-Options"))
			}
			if strings.Contains(rec.Body.String(), secretDraft) {
				t.Fatalf("error response echoed unsent draft: %s", rec.Body.String())
			}
		})
	}

	// Wrong placement owner fails closed with 503.
	c, rec = promptOptimizeRequest(`{"prompt":"` + secretDraft + `"}`)
	a.servePromptOptimize(c, &promptOptimizePlacementStub{owner: "someone-else"}, rooms, nil, func() bool { return false })
	if rec.Code != http.StatusServiceUnavailable || strings.Contains(rec.Body.String(), secretDraft) {
		t.Fatalf("wrong owner accepted: %d %s", rec.Code, rec.Body.String())
	}
}

func TestPromptOptimizeAirgapAndEnterpriseForceLocalOnly(t *testing.T) {
	checkForcesLocalOnly := func(t *testing.T, a *App, offline bool) {
		t.Helper()
		var got nodeapi.PromptOptimizeInvocation
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
				t.Errorf("decode invocation: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_, _ = fmt.Fprint(w, `{"prompt":"Refined locally","model":"localmodels-lib-qwen/qwen"}`)
		}))
		defer server.Close()
		a.cfg.NodeServicesURL = server.URL
		a.cfg.NodeServicesInternalToken = "test-service"

		// Even if client explicitly requests local_only:false, server forces local_only:true.
		c, rec := promptOptimizeRequest(`{"prompt":"help fix bug","local_only":false}`)
		a.servePromptOptimize(c, &promptOptimizePlacementStub{owner: "human"}, nil, nil, func() bool { return offline })
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
		}
		if !got.LocalOnly {
			t.Fatalf("expected server to force local_only=true, got false")
		}
	}

	t.Run("airgap enabled forces local_only", func(t *testing.T) {
		checkForcesLocalOnly(t, &App{}, true)
	})

	t.Run("enterprise strict airgap forces local_only", func(t *testing.T) {
		a := &App{cfg: config.Config{Enterprise: config.EnterpriseConfig{
			Mode: true, StrictAirgap: true,
		}}}
		checkForcesLocalOnly(t, a, false)
	})

	t.Run("enterprise block public cloud models forces local_only", func(t *testing.T) {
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
		checkForcesLocalOnly(t, a, false)
	})
}

func TestPromptOptimizeRoutesAndSafeErrorMapping(t *testing.T) {
	triageModel := "localmodels-byok/gpt-4o-mini"
	roomModel := "claude-sonnet-4-5"
	placementModel := "localmodels-lib-qwen/qwen"
	compID := "mac-room"
	roomRT := httpapi.LocalRuntimeTypeClaude
	overrides := map[string]teamhubinternal.SystemModelRouteOverride{
		"triage": {
			ComputerId:       "mac-fast",
			LocalRuntimeType: teamhubinternal.LocalRuntimeTypePi,
			RuntimeModel:     &triageModel,
		},
	}

	var got nodeapi.PromptOptimizeInvocation
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-service" || r.URL.Path != "/internal/v1/prompt-optimize" {
			t.Errorf("unexpected auth/path: %q %q", r.Header.Get("Authorization"), r.URL.Path)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Errorf("decode invocation: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = fmt.Fprint(w, `{"prompt":"Please check @Alice logs","model":"localmodels-byok/gpt-4o-mini"}`)
	}))
	defer server.Close()

	a := &App{cfg: config.Config{NodeServicesURL: server.URL, NodeServicesInternalToken: "test-service"}}
	placements := &promptOptimizePlacementStub{
		owner:             "human",
		localRuntimeType:  teamhubinternal.LocalRuntimeTypePi,
		runtimeModel:      &placementModel,
		workloadOverrides: &overrides,
	}
	rooms := &promptOptimizeRoomStub{
		rooms: map[string]httpapi.Room{
			"room-1": {
				Id:       "room-1",
				TenantId: "space",
				DirectPeer: &httpapi.ActorRef{
					Id:          "agent-actor-1",
					TenantId:    "space",
					Kind:        httpapi.ActorKindAgent,
					DisplayName: "Reviewer",
				},
			},
		},
	}
	agents := &promptOptimizeAgentStub{
		items: []httpapi.TenantAgent{{
			Actor: httpapi.Actor{Id: "agent-actor-1", TenantId: "space", Kind: httpapi.ActorKindAgent, DisplayName: "Reviewer"},
			Runtime: httpapi.AgentRuntimeConfig{
				Model: roomModel,
				Placement: &httpapi.AgentRuntimePlacement{
					Type:        httpapi.AgentRuntimePlacementType("local"),
					ComputerId:  &compID,
					RuntimeType: &roomRT,
				},
			},
		}},
	}

	c, rec := promptOptimizeRequest(`{"prompt":"check @Alice logs","room_id":"room-1","mode":"chat"}`)
	a.servePromptOptimize(c, placements, rooms, agents, func() bool { return false })
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing security headers")
	}
	if got.PreferredRoutes == nil || len(*got.PreferredRoutes) != 2 {
		t.Fatalf("expected 2 preferred routes (triage then room), got %+v", got.PreferredRoutes)
	}
	routes := *got.PreferredRoutes
	if routes[0].ComputerId != "mac-fast" || routes[0].RuntimeModel == nil || *routes[0].RuntimeModel != triageModel {
		t.Fatalf("first route should be triage override, got %+v", routes[0])
	}
	if routes[1].ComputerId != "mac-room" || routes[1].LocalRuntimeType != "claude" || routes[1].RuntimeModel == nil || *routes[1].RuntimeModel != roomModel {
		t.Fatalf("second route should be room direct agent, got %+v", routes[1])
	}

	// Downstream LOCAL_MODEL_UNAVAILABLE surfaces safe code without raw message or draft.
	const leakedDraft = "SENSITIVE_DRAFT_LEAK_CHECK"
	localUnavailableServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = fmt.Fprintf(w, `{"error":{"code":"LOCAL_MODEL_UNAVAILABLE","message":"raw internal %s"}}`, leakedDraft)
	}))
	defer localUnavailableServer.Close()
	a.cfg.NodeServicesURL = localUnavailableServer.URL
	c, rec = promptOptimizeRequest(`{"prompt":"` + leakedDraft + `","local_only":true}`)
	a.servePromptOptimize(c, placements, rooms, agents, func() bool { return true })
	if rec.Code != http.StatusServiceUnavailable ||
		!strings.Contains(rec.Body.String(), "LOCAL_MODEL_UNAVAILABLE") ||
		strings.Contains(rec.Body.String(), leakedDraft) ||
		strings.Contains(rec.Body.String(), "raw internal") {
		t.Fatalf("local unavailable error leaked or mismatched: %d %s", rec.Code, rec.Body.String())
	}
}
