package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestGetAgentWhoamiCapabilitiesPolicyContextsAndZeroSecrets(t *testing.T) {
	t.Parallel()

	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now().UTC()
	signRun := func(jti, contextKind, contextID, policyMode string, externalNonOwner bool) string {
		t.Helper()
		tok, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
			JTI:                "run_token_" + jti,
			TenantID:           "tenant_1",
			AgentActorID:       "actor_agent_1",
			AgentID:            "agent_1",
			RunID:              "run_" + jti,
			ContextKind:        contextKind,
			ContextID:          contextID,
			PolicyMode:         policyMode,
			ExternalNonOwner:   externalNonOwner,
			AssignmentRevision: 1,
			IAT:                now.Unix(),
			EXP:                now.Add(10 * time.Minute).Unix(),
		})
		if err != nil {
			t.Fatal(err)
		}
		return tok
	}

	sweepToken := signRun("whoami_sweep", agentcredential.ContextKindLookAround, "la_1", agentcredential.PolicyModeReadOnlySweep, false)
	taintedToken := signRun("whoami_taint", agentcredential.ContextKindRoom, "room_1", agentcredential.PolicyModeDefault, true)

	testCases := []struct {
		name              string
		token             string
		auth              agentauth.Authorization
		wantKind          teamhubagentapi.AgentWhoamiActorKind
		wantRoomID        string
		wantTaskContext   bool
		wantSponsorBound  bool
		wantMode          teamhubagentapi.AgentWhoamiPolicyMode
		wantSweep         bool
		wantExternalTaint bool
		wantHasTierB      bool
		wantHasTierC      bool
		wantReasons       []teamhubagentapi.AgentWhoamiRestrictedReason
	}{
		{
			name:  "anotherme meta default",
			token: "th_agent_secret_token_should_never_leak",
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentID:                  "agent_1",
					AgentActorID:             "actor_agent_1",
					AgentType:                "anotherme",
					SponsorActorID:           "actor_sponsor_1",
					UserArtifactOwnerActorID: "actor_sponsor_1",
				},
				Target:     agentauth.Target{Kind: "room", ID: "room_1"},
				RoomID:     "room_1",
				PolicyMode: agentcredential.PolicyModeDefault,
			},
			wantKind:          teamhubagentapi.AgentWhoamiActorKindAnotherme,
			wantRoomID:        "room_1",
			wantTaskContext:   false,
			wantSponsorBound:  true,
			wantMode:          teamhubagentapi.AgentWhoamiPolicyModeDefault,
			wantSweep:         false,
			wantExternalTaint: false,
			wantHasTierB:      true,
			wantHasTierC:      true,
			wantReasons:       []teamhubagentapi.AgentWhoamiRestrictedReason{},
		},
		{
			name:  "general agent meta",
			token: "th_agent_general_secret_value",
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentID:        "agent_general_1",
					AgentActorID:   "actor_general_1",
					AgentType:      "general",
					SponsorActorID: "actor_sponsor_1",
				},
				Target:     agentauth.Target{Kind: "room", ID: "room_2"},
				RoomID:     "room_2",
				PolicyMode: agentcredential.PolicyModeDefault,
			},
			wantKind:          teamhubagentapi.AgentWhoamiActorKindGeneral,
			wantRoomID:        "room_2",
			wantTaskContext:   false,
			wantSponsorBound:  true,
			wantMode:          teamhubagentapi.AgentWhoamiPolicyModeDefault,
			wantSweep:         false,
			wantExternalTaint: false,
			wantHasTierB:      false,
			wantHasTierC:      false,
			wantReasons: []teamhubagentapi.AgentWhoamiRestrictedReason{
				teamhubagentapi.AgentWhoamiRestrictedReasonGeneralAgent,
				teamhubagentapi.AgentWhoamiRestrictedReasonUnboundHumanOwner,
			},
		},
		{
			name:  "task context alter ego",
			token: "th_agent_task_secret_value",
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentID:                  "agent_1",
					AgentActorID:             "actor_agent_1",
					AgentType:                "anotherme",
					SponsorActorID:           "actor_sponsor_1",
					UserArtifactOwnerActorID: "actor_sponsor_1",
				},
				Target:            agentauth.Target{Kind: "task", ID: "task_42"},
				ParticipantTaskID: "task_42",
				PolicyMode:        agentcredential.PolicyModeDefault,
			},
			wantKind:          teamhubagentapi.AgentWhoamiActorKindAnotherme,
			wantRoomID:        "",
			wantTaskContext:   true,
			wantSponsorBound:  true,
			wantMode:          teamhubagentapi.AgentWhoamiPolicyModeDefault,
			wantSweep:         false,
			wantExternalTaint: false,
			wantHasTierB:      false,
			wantHasTierC:      false,
			wantReasons: []teamhubagentapi.AgentWhoamiRestrictedReason{
				teamhubagentapi.AgentWhoamiRestrictedReasonTaskContext,
			},
		},
		{
			name:  "th_run read_only_sweep",
			token: sweepToken,
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:                 "tenant_1",
					AgentID:                  "agent_1",
					AgentActorID:             "actor_agent_1",
					AgentType:                "anotherme",
					SponsorActorID:           "actor_sponsor_1",
					UserArtifactOwnerActorID: "actor_sponsor_1",
				},
				Target:     agentauth.Target{Kind: agentcredential.ContextKindLookAround, ID: "la_1"},
				PolicyMode: agentcredential.PolicyModeReadOnlySweep,
			},
			wantKind:          teamhubagentapi.AgentWhoamiActorKindAnotherme,
			wantRoomID:        "",
			wantTaskContext:   false,
			wantSponsorBound:  true,
			wantMode:          teamhubagentapi.AgentWhoamiPolicyModeReadOnlySweep,
			wantSweep:         true,
			wantExternalTaint: false,
			wantHasTierB:      false,
			wantHasTierC:      false,
			wantReasons: []teamhubagentapi.AgentWhoamiRestrictedReason{
				teamhubagentapi.AgentWhoamiRestrictedReasonReadOnlySweep,
			},
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			application := &App{
				signingKey: signingKey,
				agentAuth:  stubCliFacadeAuthorizer{auth: tc.auth},
			}
			router := newAgentAPITargetRouter()
			router.GET("/api/agent/v1/whoami/capabilities", application.agentAPITarget, application.getAgentWhoamiCapabilities)

			// Client-supplied tenant_id / account_id query params must be ignored.
			req := httptest.NewRequest(
				http.MethodGet,
				"/api/agent/v1/whoami/capabilities?tenant_id=tenant_evil&account_id=acct_evil",
				nil,
			)
			req.Header.Set("Authorization", "Bearer "+tc.token)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("status=%d want 200; body=%s", rec.Code, rec.Body.String())
			}
			if got := rec.Header().Get("Cache-Control"); got != "no-store" {
				t.Fatalf("Cache-Control=%q want no-store", got)
			}

			rawBody := rec.Body.String()
			for _, forbidden := range []string{
				tc.token,
				"th_agent_",
				"th_run_",
				"signingKey",
				"tenant_evil",
				"acct_evil",
				"actor_sponsor_1",
				"/Users/",
				"password",
				"secret",
			} {
				if strings.Contains(rawBody, forbidden) {
					t.Fatalf("response leaked forbidden substring %q: %s", forbidden, rawBody)
				}
			}

			var resp teamhubagentapi.AgentWhoamiCapabilitiesResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatalf("unmarshal response: %v", err)
			}
			if resp.Actor.Kind != tc.wantKind ||
				resp.Actor.TenantId != "tenant_1" ||
				resp.Actor.TaskContext != tc.wantTaskContext ||
				resp.Actor.SponsorBound != tc.wantSponsorBound {
				t.Fatalf("unexpected actor projection: %+v", resp.Actor)
			}
			gotRoom := ""
			if resp.Actor.RoomId != nil {
				gotRoom = *resp.Actor.RoomId
			}
			if gotRoom != tc.wantRoomID {
				t.Fatalf("room_id=%q want %q", gotRoom, tc.wantRoomID)
			}
			if resp.Policy.Mode != tc.wantMode ||
				resp.Policy.ReadOnlySweep != tc.wantSweep ||
				resp.Policy.ExternalTaint != tc.wantExternalTaint {
				t.Fatalf("unexpected policy projection: %+v", resp.Policy)
			}
			if !slices.Contains(resp.Policy.AllowedTiers, teamhubagentapi.AgentWhoamiActionTierA) {
				t.Fatalf("expected tier_a in allowed_tiers, got %v", resp.Policy.AllowedTiers)
			}
			if slices.Contains(resp.Policy.AllowedTiers, teamhubagentapi.AgentWhoamiActionTierB) != tc.wantHasTierB {
				t.Fatalf("tier_b presence mismatch: got %v want %v", resp.Policy.AllowedTiers, tc.wantHasTierB)
			}
			if slices.Contains(resp.Policy.AllowedTiers, teamhubagentapi.AgentWhoamiActionTierC) != tc.wantHasTierC {
				t.Fatalf("tier_c presence mismatch: got %v want %v", resp.Policy.AllowedTiers, tc.wantHasTierC)
			}
			if resp.Policy.AllowedActionCount <= 0 {
				t.Fatalf("expected positive allowed_action_count, got %d", resp.Policy.AllowedActionCount)
			}
			if !slices.Equal(resp.Policy.RestrictedReasons, tc.wantReasons) {
				t.Fatalf("restricted_reasons=%v want %v", resp.Policy.RestrictedReasons, tc.wantReasons)
			}
			if resp.SandboxPassport != nil {
				t.Fatalf("expected sandbox_passport=null without local placement, got %+v", resp.SandboxPassport)
			}
			// Ensure explicit null JSON key (not omitted).
			var rawMap map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &rawMap); err != nil {
				t.Fatal(err)
			}
			val, present := rawMap["sandbox_passport"]
			if !present || val != nil {
				t.Fatalf("expected explicit sandbox_passport: null, present=%v val=%v", present, val)
			}
			wantFlags := []teamhubagentapi.AgentWhoamiOutputControlFlag{
				teamhubagentapi.AgentWhoamiOutputControlFlagFields,
				teamhubagentapi.AgentWhoamiOutputControlFlagCompact,
				teamhubagentapi.AgentWhoamiOutputControlFlagMaxTokens,
			}
			if !slices.Equal(resp.OutputControls.SupportedFlags, wantFlags) {
				t.Fatalf("supported_flags=%v want %v", resp.OutputControls.SupportedFlags, wantFlags)
			}
		})
	}

	t.Run("th_run external_taint fails closed with 403", func(t *testing.T) {
		t.Parallel()

		application := &App{
			signingKey: signingKey,
			agentAuth:  stubCliFacadeAuthorizer{err: agentauth.ErrExternalNonOwnerForbidden},
		}
		router := newAgentAPITargetRouter()
		router.GET("/api/agent/v1/whoami/capabilities", application.agentAPITarget, application.getAgentWhoamiCapabilities)

		req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/whoami/capabilities", nil)
		req.Header.Set("Authorization", "Bearer "+taintedToken)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("status=%d want 403; body=%s", rec.Code, rec.Body.String())
		}
		var env teamhubagentapi.AgentApiErrorEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatalf("unmarshal error envelope: %v", err)
		}
		if env.Error.Code != teamhubagentapi.AgentApiErrorCodeOperationForbidden {
			t.Fatalf("error code=%q want %q", env.Error.Code, teamhubagentapi.AgentApiErrorCodeOperationForbidden)
		}
		if strings.Contains(rec.Body.String(), "sandbox_passport") || strings.Contains(rec.Body.String(), "tenant_1") {
			t.Fatalf("403 response leaked capabilities payload: %s", rec.Body.String())
		}
	})
}

func TestGetAgentWhoamiCapabilitiesSandboxPassportAndFailClosed(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()
	stale := now.Add(-5 * time.Minute)
	validDiagnostics := []byte(`[
		{
			"type": "codex",
			"status": "ready",
			"health": {
				"sandbox_passport": {
					"backend": "seatbelt",
					"enforced": true,
					"read_only_sweep": false,
					"network_mode": "loopback_only",
					"writable_scope_labels": ["workspace", "/Users/alice/secret", "operation_temp"],
					"denied_categories": ["ssh_keys", "C:\\Users\\alice\\.ssh", "host_keychain"],
					"git_gateway_repos": ["oldwinter/linger", "../evil/repo", "https://github.com/evil/repo"]
				}
			}
		},
		{
			"type": "claude",
			"status": "error",
			"health": {
				"sandbox_passport": {
					"backend": "seatbelt",
					"enforced": true,
					"read_only_sweep": false,
					"network_mode": "loopback_only"
				}
			}
		}
	]`)
	malformedDiagnostics := []byte(`[{"type":"codex","status":"ready","health":{"sandbox_passport":{"backend":"bogus_jail","enforced":"yes"}}}]`)

	baseAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentID:                  "agent_1",
			AgentActorID:             "actor_agent_1",
			AgentType:                "anotherme",
			SponsorActorID:           "actor_sponsor_1",
			UserArtifactOwnerActorID: "actor_sponsor_1",
		},
		Target:     agentauth.Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}

	makeApp := func(
		reg agentregistry.AgentLocalPlacementStatus,
		regErr error,
		placeComputerID, placeOwnerID string,
		placeErr error,
		comp agentruntimestate.LocalComputer,
		compErr error,
	) *App {
		return &App{
			agentAuth: stubCliFacadeAuthorizer{auth: baseAuth},
			agentLocalPlacementStatusLookup: func(context.Context, string, string) (agentregistry.AgentLocalPlacementStatus, error) {
				return reg, regErr
			},
			agentPlacementResolver: func(context.Context, string, string) (string, string, error) {
				return placeComputerID, placeOwnerID, placeErr
			},
			localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
				return comp, compErr
			},
		}
	}

	activeReg := agentregistry.AgentLocalPlacementStatus{
		Status:           "active",
		Archived:         false,
		ComputerID:       "lc_1",
		LocalRuntimeType: "codex",
		WorkspaceGrantID: "grant_1",
	}
	onlineComp := agentruntimestate.LocalComputer{
		ComputerID: "lc_1",
		Status:     "online",
		LastSeenAt: &now,
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_sponsor_1",
		},
		RuntimeDiagnostics: validDiagnostics,
	}

	// 1. Happy path: active placement on online/ready local computer returns sanitized passport.
	t.Run("sanitized active local sandbox passport", func(t *testing.T) {
		t.Parallel()
		application := makeApp(activeReg, nil, "lc_1", "actor_sponsor_1", nil, onlineComp, nil)
		router := newAgentAPITargetRouter()
		router.GET("/api/agent/v1/whoami/capabilities", application.agentAPITarget, application.getAgentWhoamiCapabilities)

		req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/whoami/capabilities", nil)
		req.Header.Set("Authorization", "Bearer th_agent_happy_local")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d want 200; body=%s", rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "/Users/alice") || strings.Contains(rec.Body.String(), "C:\\\\Users") || strings.Contains(rec.Body.String(), "../evil") {
			t.Fatalf("response leaked unsanitized host path or repo: %s", rec.Body.String())
		}
		var resp teamhubagentapi.AgentWhoamiCapabilitiesResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.SandboxPassport == nil {
			t.Fatal("expected sanitized sandbox_passport, got nil")
		}
		p := resp.SandboxPassport
		if p.Backend != teamhubagentapi.LocalSandboxPassportBackendSeatbelt ||
			!p.Enforced ||
			p.ReadOnlySweep ||
			p.NetworkMode != teamhubagentapi.LoopbackOnly {
			t.Fatalf("unexpected sandbox_passport fields: %+v", p)
		}
		if !slices.Equal(p.WritableScopeLabels, []string{"workspace", "operation_temp"}) ||
			!slices.Equal(p.DeniedCategories, []string{"ssh_keys", "host_keychain"}) ||
			!slices.Equal(p.GitGatewayRepos, []string{"oldwinter/linger"}) {
			t.Fatalf("sanitization failed on passport lists: %+v", p)
		}
	})

	// 2. Fail-closed cases: endpoint STILL returns 200 OK with sandbox_passport: null.
	failClosedCases := []struct {
		name string
		app  *App
	}{
		{
			name: "cloud agent without local placement",
			app:  makeApp(agentregistry.AgentLocalPlacementStatus{Status: "active"}, nil, "", "", errors.New("no placement"), agentruntimestate.LocalComputer{}, nil),
		},
		{
			name: "archived registration",
			app: makeApp(agentregistry.AgentLocalPlacementStatus{
				Status: "active", Archived: true, ComputerID: "lc_1", LocalRuntimeType: "codex", WorkspaceGrantID: "grant_1",
			}, nil, "lc_1", "actor_sponsor_1", nil, onlineComp, nil),
		},
		{
			name: "offline local computer",
			app: makeApp(activeReg, nil, "lc_1", "actor_sponsor_1", nil, func() agentruntimestate.LocalComputer {
				c := onlineComp
				c.Status = "offline"
				return c
			}(), nil),
		},
		{
			name: "stale heartbeat local computer",
			app: makeApp(activeReg, nil, "lc_1", "actor_sponsor_1", nil, func() agentruntimestate.LocalComputer {
				c := onlineComp
				c.LastSeenAt = &stale
				return c
			}(), nil),
		},
		{
			name: "runtime not ready",
			app: makeApp(agentregistry.AgentLocalPlacementStatus{
				Status: "active", ComputerID: "lc_1", LocalRuntimeType: "claude", WorkspaceGrantID: "grant_1",
			}, nil, "lc_1", "actor_sponsor_1", nil, onlineComp, nil),
		},
		{
			name: "malformed sandbox passport",
			app: makeApp(activeReg, nil, "lc_1", "actor_sponsor_1", nil, func() agentruntimestate.LocalComputer {
				c := onlineComp
				c.RuntimeDiagnostics = malformedDiagnostics
				return c
			}(), nil),
		},
		{
			name: "inventory error does not fail endpoint",
			app:  makeApp(activeReg, nil, "lc_1", "actor_sponsor_1", nil, agentruntimestate.LocalComputer{}, errors.New("db outage")),
		},
		{
			name: "cross-tenant computer fails closed with zero leakage",
			app: makeApp(activeReg, nil, "lc_1", "actor_sponsor_1", nil, func() agentruntimestate.LocalComputer {
				c := onlineComp
				c.Owner.TenantID = "tenant_other"
				return c
			}(), nil),
		},
		{
			name: "cross-sponsor computer fails closed",
			app:  makeApp(activeReg, nil, "lc_1", "actor_other_human", nil, onlineComp, nil),
		},
	}

	for _, tc := range failClosedCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			router := newAgentAPITargetRouter()
			router.GET("/api/agent/v1/whoami/capabilities", tc.app.agentAPITarget, tc.app.getAgentWhoamiCapabilities)

			req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/whoami/capabilities", nil)
			req.Header.Set("Authorization", "Bearer th_agent_fail_closed")
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("%s: status=%d want 200; body=%s", tc.name, rec.Code, rec.Body.String())
			}
			var resp teamhubagentapi.AgentWhoamiCapabilitiesResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			if resp.SandboxPassport != nil {
				t.Fatalf("%s: expected sandbox_passport=null, got %+v", tc.name, resp.SandboxPassport)
			}
		})
	}
}
