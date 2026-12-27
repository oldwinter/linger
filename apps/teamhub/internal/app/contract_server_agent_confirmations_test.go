package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type funcAgentAuthorizer func(ctx context.Context, token, action string) (agentauth.Authorization, error)

func (f funcAgentAuthorizer) Authorize(ctx context.Context, token, action string) (agentauth.Authorization, error) {
	return f(ctx, token, action)
}

func (f funcAgentAuthorizer) AuthorizeInTx(ctx context.Context, _ pgx.Tx, token, action string) (agentauth.Authorization, error) {
	return f(ctx, token, action)
}

func newAgentAPIContractEngineWithTarget(a *App) *gin.Engine {
	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "request-wave4-test") })
	mountRouteGroup(engine, routeGroup{
		paramError: func(c *gin.Context, _ reflect.Type, _ error) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent API request parameters are invalid")
		},
		middleware: []gin.HandlerFunc{a.agentAPITarget},
		routes:     a.agentAPIRoutes(),
	})
	return engine
}

func TestGetAgentConfirmationStatusLifecycleSanitizationAndIsolation(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 27, 6, 0, 0, 0, time.UTC)
	decidedAt := now.Add(-10 * time.Second)
	expiresAt := now.Add(10 * time.Minute)

	signingKey := []byte("0123456789abcdef0123456789abcdef")
	sweepToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_conf_sweep",
		TenantID:           "tenant_1",
		AgentActorID:       "actor_agent_1",
		AgentID:            "agent_1",
		RunID:              "run_conf_sweep",
		ContextKind:        agentcredential.ContextKindLookAround,
		ContextID:          "la_1",
		PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
		ExternalNonOwner:   false,
		AssignmentRevision: 1,
		IAT:                time.Now().UTC().Unix(),
		EXP:                time.Now().UTC().Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}
	taintedToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_conf_taint",
		TenantID:           "tenant_1",
		AgentActorID:       "actor_agent_1",
		AgentID:            "agent_1",
		RunID:              "run_conf_taint",
		ContextKind:        agentcredential.ContextKindRoom,
		ContextID:          "room_1",
		PolicyMode:         agentcredential.PolicyModeDefault,
		ExternalNonOwner:   true,
		AssignmentRevision: 1,
		IAT:                time.Now().UTC().Unix(),
		EXP:                time.Now().UTC().Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}

	records := map[string]struct {
		ownerTenant  string
		ownerAgent   string
		ownerSponsor string
		status       typedcard.AgentConfirmationStatus
	}{
		"dec_pending": {
			ownerTenant: "tenant_1", ownerAgent: "actor_agent_1", ownerSponsor: "actor_sponsor_1",
			status: typedcard.AgentConfirmationStatus{
				RequestID:       "dec_pending",
				Action:          "room.delete",
				Status:          "pending",
				CreatedAt:       now,
				ExpiresAt:       &expiresAt,
				ExecutionStatus: "pending",
				Summary:         "Delete /Users/alice/.ssh/config with token sk-proj-supersecret123456 and th_agent_secret_token_9999999999",
			},
		},
		"dec_approved": {
			ownerTenant: "tenant_1", ownerAgent: "actor_agent_1", ownerSponsor: "actor_sponsor_1",
			status: typedcard.AgentConfirmationStatus{
				RequestID:       "dec_approved",
				Action:          "room.delete",
				Status:          "approved",
				CreatedAt:       now,
				DecidedAt:       &decidedAt,
				ExpiresAt:       &expiresAt,
				ExecutionStatus: "succeeded",
				Summary:         "Room archived and deleted.",
			},
		},
		"dec_rejected": {
			ownerTenant: "tenant_1", ownerAgent: "actor_agent_1", ownerSponsor: "actor_sponsor_1",
			status: typedcard.AgentConfirmationStatus{
				RequestID: "dec_rejected",
				Action:    "widgets.delete",
				Status:    "rejected",
				CreatedAt: now,
				DecidedAt: &decidedAt,
				Summary:   "Denied by sponsor.",
			},
		},
		"dec_expired": {
			ownerTenant: "tenant_1", ownerAgent: "actor_agent_1", ownerSponsor: "actor_sponsor_1",
			status: typedcard.AgentConfirmationStatus{
				RequestID: "dec_expired",
				Action:    "wiki.annotations.delete",
				Status:    "expired",
				CreatedAt: now,
				ExpiresAt: &decidedAt,
			},
		},
		"dec_cancelled": {
			ownerTenant: "tenant_1", ownerAgent: "actor_agent_1", ownerSponsor: "actor_sponsor_1",
			status: typedcard.AgentConfirmationStatus{
				RequestID: "dec_cancelled",
				Action:    "connector_write",
				Status:    "cancelled",
				CreatedAt: now,
			},
		},
	}

	buildApp := func(tokenAuths map[string]agentauth.Authorization) *App {
		a := &App{
			signingKey: signingKey,
			agentAuth: funcAgentAuthorizer(func(_ context.Context, token, action string) (agentauth.Authorization, error) {
				if action != "confirmation_status_get" {
					return agentauth.Authorization{}, agentauth.ErrForbidden
				}
				auth, ok := tokenAuths[token]
				if !ok {
					return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
				}
				if auth.ExternalAttribution.ExternalNonOwner {
					return agentauth.Authorization{}, agentauth.ErrExternalNonOwnerForbidden
				}
				return auth, nil
			}),
			agentConfirmationStatusLookup: func(_ context.Context, lookup typedcard.AgentConfirmationLookup) (typedcard.AgentConfirmationStatus, error) {
				rec, ok := records[lookup.DecisionID]
				if !ok {
					return typedcard.AgentConfirmationStatus{}, typedcard.ErrNotFound
				}
				if rec.ownerTenant != lookup.TenantID ||
					rec.ownerAgent != lookup.AgentActorID ||
					rec.ownerSponsor != lookup.SponsorActorID {
					return typedcard.AgentConfirmationStatus{}, typedcard.ErrNotFound
				}
				return rec.status, nil
			},
		}
		return a
	}

	ownerAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "anotherme",
			SponsorActorID: "actor_sponsor_1",
		},
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	otherAgentAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_2",
			AgentActorID:   "actor_agent_2",
			AgentType:      "general",
			SponsorActorID: "actor_sponsor_1",
		},
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	crossTenantAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_2",
			AgentID:        "agent_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "anotherme",
			SponsorActorID: "actor_sponsor_1",
		},
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	sweepAuth := ownerAuth
	sweepAuth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	taintedAuth := ownerAuth
	taintedAuth.ExternalAttribution.ExternalNonOwner = true

	a := buildApp(map[string]agentauth.Authorization{
		"th_agent_owner_token_123456":   ownerAuth,
		"th_agent_other_token_123456":   otherAgentAuth,
		"th_agent_tenant2_token_123456": crossTenantAuth,
		sweepToken:                      sweepAuth,
		taintedToken:                    taintedAuth,
	})
	router := newAgentAPIContractEngineWithTarget(a)

	// 1. Owner reads all lifecycle states with Cache-Control: no-store and redaction.
	for _, tc := range []struct {
		id       string
		status   teamhubagentapi.AgentConfirmationStatus
		execStat string
	}{
		{"dec_pending", teamhubagentapi.AgentConfirmationStatusPending, "pending"},
		{"dec_approved", teamhubagentapi.AgentConfirmationStatusApproved, "succeeded"},
		{"dec_rejected", teamhubagentapi.AgentConfirmationStatusRejected, ""},
		{"dec_expired", teamhubagentapi.AgentConfirmationStatusExpired, ""},
		{"dec_cancelled", teamhubagentapi.AgentConfirmationStatusCancelled, ""},
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/confirmations/"+tc.id, nil)
		req.Header.Set("Authorization", "Bearer th_agent_owner_token_123456")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: status=%d body=%s", tc.id, rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Fatalf("%s: Cache-Control=%q, want no-store", tc.id, got)
		}
		body := rec.Body.String()
		for _, forbidden := range []string{"/Users/alice", "sk-proj-supersecret", "th_agent_secret_token"} {
			if strings.Contains(body, forbidden) {
				t.Fatalf("%s: response leaked %q: %s", tc.id, forbidden, body)
			}
		}
		var resp teamhubagentapi.AgentConfirmationStatusResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("%s: decode error: %v", tc.id, err)
		}
		if resp.RequestId != tc.id || resp.Status != tc.status {
			t.Fatalf("%s: got %+v, want status=%q", tc.id, resp, tc.status)
		}
		if tc.execStat == "" && resp.ExecutionStatus != nil {
			t.Fatalf("%s: expected nil execution_status, got %q", tc.id, *resp.ExecutionStatus)
		}
		if tc.execStat != "" && (resp.ExecutionStatus == nil || string(*resp.ExecutionStatus) != tc.execStat) {
			t.Fatalf("%s: execution_status=%v, want %q", tc.id, resp.ExecutionStatus, tc.execStat)
		}
	}

	// 2. Cross-tenant and wrong-actor requests fail closed with 404 (never leak existence).
	for _, token := range []string{"th_agent_other_token_123456", "th_agent_tenant2_token_123456"} {
		req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/confirmations/dec_pending", nil)
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("token %s: status=%d body=%s, want 404", token, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "room.delete") || strings.Contains(rec.Body.String(), "dec_pending") {
			t.Fatalf("token %s: 404 body leaked card details: %s", token, rec.Body.String())
		}
	}

	// 3. read_only_sweep token is ALLOWED (200, Cache-Control: no-store).
	sweepReq := httptest.NewRequest(http.MethodGet, "/api/agent/v1/confirmations/dec_pending", nil)
	sweepReq.Header.Set("Authorization", "Bearer "+sweepToken)
	sweepRec := httptest.NewRecorder()
	router.ServeHTTP(sweepRec, sweepReq)
	if sweepRec.Code != http.StatusOK || sweepRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("read_only_sweep: code=%d cache=%q body=%s", sweepRec.Code, sweepRec.Header().Get("Cache-Control"), sweepRec.Body.String())
	}

	// 4. External non-owner tainted token is FORBIDDEN (403).
	taintReq := httptest.NewRequest(http.MethodGet, "/api/agent/v1/confirmations/dec_pending", nil)
	taintReq.Header.Set("Authorization", "Bearer "+taintedToken)
	taintRec := httptest.NewRecorder()
	router.ServeHTTP(taintRec, taintReq)
	if taintRec.Code != http.StatusForbidden {
		t.Fatalf("tainted token: code=%d body=%s, want 403", taintRec.Code, taintRec.Body.String())
	}

	// 5. Invalid requestId format returns 400.
	badReq := httptest.NewRequest(http.MethodGet, "/api/agent/v1/confirmations/-bad-id", nil)
	badReq.Header.Set("Authorization", "Bearer th_agent_owner_token_123456")
	badRec := httptest.NewRecorder()
	router.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("bad requestId: code=%d body=%s, want 400", badRec.Code, badRec.Body.String())
	}
}
