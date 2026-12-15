package app

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestRejectURLNULMiddlewareAndRoomDeleteNUL(t *testing.T) {
	t.Parallel()

	a := &App{}
	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "req_nul_test") })
	engine.Use(a.rejectURLNULMiddleware())
	reached := false
	okHandler := func(c *gin.Context) {
		reached = true
		c.Status(http.StatusOK)
	}
	engine.GET("/v0/documents/:documentId", okHandler)
	engine.DELETE("/v0/documents/:documentId", okHandler)
	engine.POST("/v0/documents/:documentId/restore", okHandler)
	engine.GET("/v0/documents/:documentId/mail", okHandler)
	engine.DELETE("/v0/tenants/:tid/me/meetings/:captureSessionId", okHandler)
	engine.POST("/v0/tenants/:tid/companion/conflicts/:conflictId/resolve", okHandler)
	engine.POST("/v0/tenants/:tid/companion/snapshots/:snapshotId/rollback", okHandler)
	engine.GET("/v0/routines/:id/runs", okHandler)
	engine.POST("/v0/routines/:id/runs/:runId/cancel", okHandler)
	engine.POST("/api/agent/v1/routines/runs/query", okHandler)

	cases := []struct {
		name     string
		method   string
		target   string
		wantCode string
	}{
		{name: "get_document_nul", method: http.MethodGet, target: "/v0/documents/doc%00evil", wantCode: "INVALID_REQUEST"},
		{name: "delete_document_nul", method: http.MethodDelete, target: "/v0/documents/doc%00evil", wantCode: "INVALID_REQUEST"},
		{name: "restore_document_nul", method: http.MethodPost, target: "/v0/documents/doc%00evil/restore", wantCode: "INVALID_REQUEST"},
		{name: "mail_canvas_nul", method: http.MethodGet, target: "/v0/documents/doc%00evil/mail", wantCode: "INVALID_REQUEST"},
		{name: "hide_meeting_nul", method: http.MethodDelete, target: "/v0/tenants/t1/me/meetings/cap%00evil", wantCode: "INVALID_REQUEST"},
		{name: "companion_conflict_nul", method: http.MethodPost, target: "/v0/tenants/t1/companion/conflicts/c%00evil/resolve", wantCode: "INVALID_REQUEST"},
		{name: "companion_snapshot_nul", method: http.MethodPost, target: "/v0/tenants/t1/companion/snapshots/s%00evil/rollback", wantCode: "INVALID_REQUEST"},
		{name: "routine_runs_path_nul", method: http.MethodGet, target: "/v0/routines/r%00evil/runs", wantCode: "INVALID_REQUEST"},
		{name: "routine_runs_query_nul", method: http.MethodGet, target: "/v0/routines/r1/runs?cursor=cur%00evil", wantCode: "INVALID_REQUEST"},
		{name: "routine_run_cancel_nul", method: http.MethodPost, target: "/v0/routines/r1/runs/run%00evil/cancel", wantCode: "INVALID_REQUEST"},
		{name: "agent_api_query_nul", method: http.MethodPost, target: "/api/agent/v1/routines/runs/query?cursor=a%00b", wantCode: "invalid_request"},
		{name: "invalid_utf8_query", method: http.MethodGet, target: "/v0/routines/r1/runs?cursor=%ff%fe", wantCode: "INVALID_REQUEST"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reached = false
			req := httptest.NewRequest(tc.method, tc.target, nil)
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, req)
			if reached {
				t.Fatalf("handler was unexpectedly reached for %s %s", tc.method, tc.target)
			}
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body=%s", rec.Code, rec.Body.String())
			}
			var payload struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatalf("unmarshal response: %v (body=%s)", err, rec.Body.String())
			}
			if payload.Error.Code != tc.wantCode {
				t.Fatalf("error.code = %q, want %q", payload.Error.Code, tc.wantCode)
			}
		})
	}

	t.Run("double_encoded_percent_zero_zero_allowed", func(t *testing.T) {
		reached = false
		req := httptest.NewRequest(http.MethodGet, "/v0/documents/doc%2500ok?cursor=ok%2500val", nil)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if !reached || rec.Code != http.StatusOK {
			t.Fatalf("double-encoded literal %%00 should not be rejected: reached=%v status=%d", reached, rec.Code)
		}
	})

	t.Run("agent_room_delete_body_nul_rejected_400", func(t *testing.T) {
		appWithAuth := &App{
			agentAuth: stubConnectorAuthorizer{
				auth: agentauth.Authorization{
					Principal: &agentcredential.Principal{
						TenantID:       "tenant_1",
						AgentActorID:   "agent_1",
						SponsorActorID: "human_1",
						AgentType:      "anotherme",
					},
					SponsorAccountID: "acct_1",
					RoomID:           "room_1",
				},
			},
		}
		delEngine := gin.New()
		delEngine.Use(func(c *gin.Context) {
			c.Set("request_id", "req_room_delete_nul")
		})
		delEngine.POST("/api/agent/v1/rooms/delete", appWithAuth.deleteAgentRoom)

		body := bytes.NewBufferString(`{"room_id":"room\u0000evil"}`)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/rooms/delete", body)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer th_agent_testtoken")
		rec := httptest.NewRecorder()
		delEngine.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400; body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("hide_meeting_direct_nul_rejected_400", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodDelete, "/v0/tenants/t1/me/meetings/cap", nil)
		c.Params = gin.Params{{Key: "captureSessionId", Value: "cap\x00evil"}}
		c.Set("request_id", "req_hide_meeting_nul")
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acct_1", HumanTenantID: "t1"}})
		a.hideMeeting(c)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400; body=%s", rec.Code, rec.Body.String())
		}
	})
}
