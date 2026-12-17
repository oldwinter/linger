package app

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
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

func TestRejectTextNULBeforeDatabaseAccess(t *testing.T) {
	t.Parallel()

	// No session store, authorizer or database: the real contracts must reject
	// these inputs before looking up the authenticated user or querying data.
	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "req_text_nul") })
	(&App{}).registerContractRoutes(engine)
	cursor := base64.RawURLEncoding.EncodeToString([]byte(`{"rank":1,"updated_at":"2026-12-01T00:00:00Z","id":"wi_\u0000bad"}`))
	for _, tc := range []struct {
		method, target, body string
	}{
		{http.MethodPut, "/v0/web-search/backends/tavily/key", `{"api_key":"test","decision_id":"dec_\u0000bad"}`},
		{http.MethodGet, "/v0/tenants/t/work-items?cursor=" + cursor, ""},
		{http.MethodGet, "/v0/rooms/r/work-items?cursor=" + cursor, ""},
		{http.MethodGet, "/v0/work-items/w/comments?cursor=" + cursor, ""},
		{http.MethodGet, "/v0/work-items/w/timeline?cursor=" + cursor, ""},
		{http.MethodPost, "/api/agent/v1/work-items/query", `{"cursor":"` + cursor + `"}`},
		{http.MethodPut, "/v0/tenants/t/voice-settings", `{"tts_voice":"af_heart\u0000bad"}`},
		{http.MethodPut, "/v0/tenants/t/me/pocket-notes/today", `{"text":"hello\u0000world"}`},
		{http.MethodPost, "/api/agent/v1/proactive/subscriptions/list", `{"task_id":"wi_\u0000bad"}`},
		{http.MethodPost, "/api/agent/v1/proactive/subscriptions/drop", `{"subscription_id":"tsub_00000000000000000000000000000001","reason":"drop\u0000reason"}`},
		{http.MethodPost, "/v0/work-items/w/subscriptions/tsub_00000000000000000000000000000001/drop", `{"reason":"drop\u0000reason"}`},
		{http.MethodPost, "/api/agent/v1/proactive/shadow-divergences", `{"rule_id":"pr_1","matter":"a\u0000b","shadow_action":"track","taken_action":"notify"}`},
		{http.MethodPost, "/api/agent/v1/proactive/acts", `{"rule_id":"pr_1","event_source":"custom\u0000src","event_external_id":"ext_1","title":"Check alert","brief":"Investigate"}`},
		{http.MethodPatch, "/v0/tenants/t/me/proactive-rules/pr_1", `{"text":"Valid edited rule","herdr_core":{"machine":"mac\u0000bad","cwd":"/tmp\u0000x"}}`},
		{http.MethodPost, "/v0/voice-captures/c/questions", `{"question":"a\u0000b"}`},
		{http.MethodGet, "/v0/work-items/w%00bad/comments", ""},
		{http.MethodGet, "/v0/tenants/t/work-items?assignee_actor_id=a%00bad", ""},
		{http.MethodPost, "/api/agent/v1/work-items/query", `{"parent_work_item_id":"wi_\u0000bad"}`},
	} {
		t.Run(tc.target, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			want := "INVALID_REQUEST"
			if strings.HasPrefix(tc.target, "/api/agent/") {
				want = "invalid_request"
				req.Header.Set("Authorization", "Bearer th_agent_fixture")
			}
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, req)
			var response struct {
				Error struct{ Code string } `json:"error"`
			}
			if rec.Code != http.StatusBadRequest || json.Unmarshal(rec.Body.Bytes(), &response) != nil || response.Error.Code != want {
				t.Fatalf("want 400 %s, got %d %s", want, rec.Code, rec.Body.String())
			}
		})
	}
}

func TestRejectJSONNULPreservesLiteralEscapes(t *testing.T) {
	t.Parallel()
	engine := gin.New()
	engine.POST("/", (&App{}).rejectJSONNUL(1024), func(c *gin.Context) {
		var body struct{ Text string }
		if err := decodeJSON(c, &body); err != nil || body.Text != `literal \u0000` {
			t.Fatalf("unexpected decoded body %+v, error %v", body, err)
		}
		c.Status(http.StatusNoContent)
	})
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"text":"literal \\u0000"}`)))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("literal escape rejected: %d", rec.Code)
	}
}

func TestDecodeStrictJSONRejectsNULAcrossFieldsAndNestedJSONB(t *testing.T) {
	t.Parallel()

	type payload struct {
		Text         string         `json:"text,omitempty"`
		HardwareInfo map[string]any `json:"hardware_info,omitempty"`
	}

	for _, tc := range []struct {
		name string
		raw  string
	}{
		{"top_level_escaped_nul", `{"text":"hello\u0000world"}`},
		{"nested_jsonb_value_nul", `{"hardware_info":{"gpu":"H100\u0000bad"}}`},
		{"nested_jsonb_key_nul", `{"hardware_info":{"gpu\u0000key":"H100"}}`},
		{"deep_slice_nul", `{"hardware_info":{"tags":["ok","bad\u0000tag"]}}`},
		{"raw_nul_byte", "{\"text\":\"raw\x00nul\"}"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var dst payload
			err := decodeStrictJSON(strings.NewReader(tc.raw), &dst, "one object")
			if err == nil {
				t.Fatalf("decodeStrictJSON(%s) = nil, want error", tc.raw)
			}
		})
	}

	var clean payload
	if err := decodeStrictJSON(strings.NewReader(`{"text":"literal \\u0000","hardware_info":{"gpu":"H100"}}`), &clean, "one object"); err != nil {
		t.Fatalf("decodeStrictJSON rejected clean payload with literal escape: %v", err)
	}
	if clean.Text != `literal \u0000` {
		t.Fatalf("clean.Text = %q, want literal \\u0000", clean.Text)
	}

	var empty payload
	if err := decodeStrictJSON(strings.NewReader(""), &empty, "one object"); !errors.Is(err, io.EOF) {
		t.Fatalf("empty body err = %v, want io.EOF", err)
	}

	var over payload
	rec := httptest.NewRecorder()
	limited := http.MaxBytesReader(rec, io.NopCloser(strings.NewReader(`{"text":"01234567890123456789"}`)), 8)
	err := decodeStrictJSON(limited, &over, "one object")
	var maxBytesErr *http.MaxBytesError
	if !errors.As(err, &maxBytesErr) {
		t.Fatalf("oversized body err = %v, want *http.MaxBytesError", err)
	}
}
