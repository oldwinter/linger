package app

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

type stubWatchPRAuthorizer struct {
	auth agentauth.Authorization
	err  error
}

func (s stubWatchPRAuthorizer) Authorize(_ context.Context, _, _ string) (agentauth.Authorization, error) {
	return s.auth, s.err
}

func (s stubWatchPRAuthorizer) AuthorizeInTx(_ context.Context, _ pgx.Tx, _, _ string) (agentauth.Authorization, error) {
	return s.auth, s.err
}

func TestAgentWatchPRHandlersEnforceAuthAndCrossAgentBoundaries(t *testing.T) {
	t.Parallel()

	generalAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_acme",
			AgentActorID:   "actor_general_caller",
			AgentID:        "agent_general_caller",
			AgentType:      "general",
			SponsorActorID: "actor_owner",
		},
		Target: agentauth.Target{Kind: "room", ID: "room_1"},
		RoomID: "room_1",
	}

	cases := []struct {
		name       string
		path       string
		body       string
		authz      stubWatchPRAuthorizer
		wantStatus int
		handler    func(*App, *gin.Context)
	}{
		{
			name:       "upsert task context forbidden 403",
			path:       "/api/agent/v1/routines/watch-pr",
			body:       `{"invocation_id":"inv-1","pr":"oldwinter/linger#42"}`,
			authz:      stubWatchPRAuthorizer{err: agentauth.ErrTaskContextForbidden},
			wantStatus: http.StatusForbidden,
			handler:    func(a *App, c *gin.Context) { a.upsertAgentWatchPrRoutine(c) },
		},
		{
			name:       "stop task context forbidden 403",
			path:       "/api/agent/v1/routines/watch-pr/stop",
			body:       `{"invocation_id":"inv-2","pr":"oldwinter/linger#42"}`,
			authz:      stubWatchPRAuthorizer{err: agentauth.ErrTaskContextForbidden},
			wantStatus: http.StatusForbidden,
			handler:    func(a *App, c *gin.Context) { a.stopAgentWatchPrRoutine(c) },
		},
		{
			name:       "upsert external non-owner forbidden 403",
			path:       "/api/agent/v1/routines/watch-pr",
			body:       `{"invocation_id":"inv-3","pr":"oldwinter/linger#42"}`,
			authz:      stubWatchPRAuthorizer{err: agentauth.ErrExternalNonOwnerForbidden},
			wantStatus: http.StatusForbidden,
			handler:    func(a *App, c *gin.Context) { a.upsertAgentWatchPrRoutine(c) },
		},
		{
			name:       "stop external non-owner forbidden 403",
			path:       "/api/agent/v1/routines/watch-pr/stop",
			body:       `{"invocation_id":"inv-4","pr":"oldwinter/linger#42"}`,
			authz:      stubWatchPRAuthorizer{err: agentauth.ErrExternalNonOwnerForbidden},
			wantStatus: http.StatusForbidden,
			handler:    func(a *App, c *gin.Context) { a.stopAgentWatchPrRoutine(c) },
		},
		{
			name: "cross-agent upsert tainted context forbidden 403",
			path: "/api/agent/v1/routines/watch-pr",
			body: `{"invocation_id":"inv-5","pr":"oldwinter/linger#42","target_agent_id":"actor_specialist"}`,
			authz: stubWatchPRAuthorizer{auth: func() agentauth.Authorization {
				a := generalAuth
				a.ExternalAttribution = agentauth.ExternalAttribution{ExternalNonOwner: true}
				return a
			}()},
			wantStatus: http.StatusForbidden,
			handler:    func(a *App, c *gin.Context) { a.upsertAgentWatchPrRoutine(c) },
		},
		{
			name: "cross-agent stop tainted context forbidden 403",
			path: "/api/agent/v1/routines/watch-pr/stop",
			body: `{"invocation_id":"inv-6","pr":"oldwinter/linger#42","target_agent_id":"actor_specialist"}`,
			authz: stubWatchPRAuthorizer{auth: func() agentauth.Authorization {
				a := generalAuth
				a.ExternalAttribution = agentauth.ExternalAttribution{ExternalNonOwner: true}
				return a
			}()},
			wantStatus: http.StatusForbidden,
			handler:    func(a *App, c *gin.Context) { a.stopAgentWatchPrRoutine(c) },
		},
		{
			name:       "cross-agent upsert invalid mention rejected 400",
			path:       "/api/agent/v1/routines/watch-pr",
			body:       `{"invocation_id":"inv-7","pr":"oldwinter/linger#42","target_agent_id":"actor_specialist","mention_actor_id":"actor_other"}`,
			authz:      stubWatchPRAuthorizer{auth: generalAuth},
			wantStatus: http.StatusBadRequest,
			handler:    func(a *App, c *gin.Context) { a.upsertAgentWatchPrRoutine(c) },
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			app := &App{
				agentAuth: tc.authz,
				reminders: &reminder.Service{},
			}
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			req := httptest.NewRequest(http.MethodPost, tc.path, bytes.NewBufferString(tc.body))
			req.Header.Set("Authorization", "Bearer th_agent_test_token")
			req.Header.Set("Content-Type", "application/json")
			c.Request = req
			tc.handler(app, c)
			if recorder.Code != tc.wantStatus {
				t.Fatalf("status=%d want=%d body=%s", recorder.Code, tc.wantStatus, recorder.Body.String())
			}
		})
	}
}
