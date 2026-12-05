package app

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
)

// newAgentAPITargetRouter mirrors the production request_id middleware that
// App.writeError relies on.
func newAgentAPITargetRouter() *gin.Engine {
	router := gin.New()
	router.Use(func(c *gin.Context) {
		c.Set("request_id", "request_test")
		c.Next()
	})
	return router
}

func decodeAgentAPIError(t *testing.T, response *httptest.ResponseRecorder) (code, requestID string) {
	t.Helper()
	var body struct {
		Error struct {
			Code      string `json:"code"`
			RequestID string `json:"request_id"`
		} `json:"error"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode error body %q: %v", response.Body.String(), err)
	}
	return body.Error.Code, body.Error.RequestID
}

func TestAgentAPIDoesNotAcceptCallerExecutionAuthority(t *testing.T) {
	for _, body := range []string{`{"execution_run_ref":"someone-elses-run"}`, `{"context_session_id":"session"}`, `{"expected_manifest_digest":"digest"}`, `{"source_inbox_ids":["room:unrelated"]}`} {
		router := newAgentAPITargetRouter()
		router.POST("/api/agent/v1/messages", (&App{}).agentAPITarget, func(c *gin.Context) { c.Status(http.StatusNoContent) })
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/messages", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer th_agent_"+strings.Repeat("a", 43))
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		if response.Code != http.StatusBadRequest {
			t.Errorf("accepted execution claim %s: %d", body, response.Code)
		}
		if code, requestID := decodeAgentAPIError(t, response); code != "INVALID_REQUEST" || requestID != "request_test" {
			t.Errorf("execution claim error code=%q request_id=%q", code, requestID)
		}
	}
}

// The CLI names the Run it serves in a header. The message core checks the
// claim before keeping it; a malformed or repeated header is rejected.
func TestAgentAPIRunHeader(t *testing.T) {
	for _, test := range []struct {
		runIDs     []string
		wantStatus int
		wantClaim  string
	}{
		{wantStatus: http.StatusNoContent},
		{runIDs: []string{"run_1"}, wantStatus: http.StatusNoContent, wantClaim: "run_1"},
		{runIDs: []string{"bad run"}, wantStatus: http.StatusBadRequest},
		{runIDs: []string{""}, wantStatus: http.StatusBadRequest},
		{runIDs: []string{"run_1", "run_2"}, wantStatus: http.StatusBadRequest},
	} {
		router := newAgentAPITargetRouter()
		router.POST("/api/agent/v1/messages", (&App{}).agentAPITarget, func(c *gin.Context) {
			if claim := messagecreation.RunClaim(c.Request.Context()); claim != test.wantClaim {
				t.Errorf("Run header %q claim=%q want %q", test.runIDs, claim, test.wantClaim)
			}
			c.Status(http.StatusNoContent)
		})
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/messages", strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer th_agent_"+strings.Repeat("a", 43))
		for _, runID := range test.runIDs {
			req.Header.Add("X-TeamHub-Run-Id", runID)
		}
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		if response.Code != test.wantStatus {
			t.Errorf("Run header %q status=%d want %d", test.runIDs, response.Code, test.wantStatus)
		}
		if test.wantStatus == http.StatusBadRequest {
			if code, _ := decodeAgentAPIError(t, response); code != "INVALID_REQUEST" {
				t.Errorf("Run header %q error code=%q", test.runIDs, code)
			}
		}
	}
}

func TestAgentAPIPreservesBusinessInput(t *testing.T) {
	for _, test := range []struct{ route, token, body string }{
		{"/api/agent/v1/messages", "th_agent_" + strings.Repeat("a", 43), `{"text":"hello","invocation_id":"operation"}`},
		{"/api/agent/v1/files/file/body", "th_agent_" + strings.Repeat("a", 43), `[{"type":"paragraph","content":"execution_run_ref"}]`},
	} {
		router := newAgentAPITargetRouter()
		router.POST(test.route, (&App{}).agentAPITarget, func(c *gin.Context) {
			body, err := io.ReadAll(c.Request.Body)
			if err != nil || string(body) != test.body {
				t.Errorf("business input changed: %q, %v", body, err)
			}
			c.Status(http.StatusNoContent)
		})
		req := httptest.NewRequest(http.MethodPost, test.route, strings.NewReader(test.body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+test.token)
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		if response.Code != http.StatusNoContent {
			t.Errorf("valid input rejected at %s: %d", test.route, response.Code)
		}
	}
}

func TestAgentAPIRejectsRuntimeAndServiceCredentials(t *testing.T) {
	for _, token := range []string{"mcp_ctx_" + strings.Repeat("a", 43), "agent-service-token", ""} {
		router := newAgentAPITargetRouter()
		router.POST("/api/agent/v1/messages", (&App{}).agentAPITarget, func(c *gin.Context) {
			t.Error("business handler accepted a non-Agent credential")
			c.Status(http.StatusNoContent)
		})
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/messages", strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+token)
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		if response.Code != http.StatusUnauthorized {
			t.Errorf("credential family accepted: %d", response.Code)
		}
		if code, requestID := decodeAgentAPIError(t, response); code != "UNAUTHENTICATED" || requestID != "request_test" {
			t.Errorf("credential error code=%q request_id=%q", code, requestID)
		}
	}
}

// The CLI sends its configured Context. There is no Agent-wide Context: a
// request either names a business resource or sends no Context at all.
func TestAgentAPIContextKinds(t *testing.T) {
	for _, test := range []struct {
		kind, id   string
		wantStatus int
		wantTarget agentauth.Target
	}{
		{wantStatus: http.StatusNoContent},
		{kind: "room", id: "room_1", wantStatus: http.StatusNoContent, wantTarget: agentauth.Target{Kind: "room", ID: "room_1"}},
		{kind: "task", id: "task_1", wantStatus: http.StatusNoContent, wantTarget: agentauth.Target{Kind: "task", ID: "task_1"}},
		{kind: "document", id: "document_1", wantStatus: http.StatusNoContent, wantTarget: agentauth.Target{Kind: "document", ID: "document_1"}},
		{kind: "thread", id: "thread_1", wantStatus: http.StatusNoContent, wantTarget: agentauth.Target{Kind: "thread", ID: "thread_1"}},
		{kind: "agent", id: "agent_1", wantStatus: http.StatusBadRequest},
		{kind: "meta", id: "room_1", wantStatus: http.StatusBadRequest},
	} {
		router := newAgentAPITargetRouter()
		router.POST("/api/agent/v1/messages", (&App{}).agentAPITarget, func(c *gin.Context) {
			if target := agentauth.TargetFromContext(c.Request.Context()); target != test.wantTarget {
				t.Errorf("Context %s=%q target=%+v want %+v", test.kind, test.id, target, test.wantTarget)
			}
			c.Status(http.StatusNoContent)
		})
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/messages", strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer th_agent_"+strings.Repeat("a", 43))
		if test.kind != "" {
			req.Header.Set("X-TeamHub-Context-Kind", test.kind)
			req.Header.Set("X-TeamHub-Context-Id", test.id)
		}
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		if response.Code != test.wantStatus {
			t.Errorf("Context %s=%q status=%d want %d", test.kind, test.id, response.Code, test.wantStatus)
		}
		if test.wantStatus == http.StatusBadRequest {
			if code, _ := decodeAgentAPIError(t, response); code != "INVALID_REQUEST" {
				t.Errorf("Context %s=%q error code=%q", test.kind, test.id, code)
			}
		}
	}
}

func TestAgentAPISignedRunTokenIgnoresSpoofedOrOmittedHeaders(t *testing.T) {
	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now().UTC()
	taskToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_task_1",
		TenantID:           "tenant_acme",
		AgentActorID:       "actor_agent",
		AgentID:            "agent_1",
		RunID:              "run_real",
		ContextKind:        agentcredential.ContextKindTask,
		ContextID:          "workitem_real",
		ParticipantTaskID:  "workitem_real",
		PolicyMode:         agentcredential.PolicyModeDefault,
		ExternalNonOwner:   true,
		AskerDisplayName:   "External Eve",
		AgentDisplayName:   "Bot",
		AssignmentRevision: 2,
		IAT:                now.Unix(),
		EXP:                now.Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}

	app := &App{signingKey: signingKey}
	for name, headers := range map[string]map[string]string{
		"spoofed room context and run headers": {
			"X-TeamHub-Context-Kind": "room",
			"X-TeamHub-Context-Id":   "room_spoofed",
			"X-TeamHub-Run-Id":       "run_spoofed",
		},
		"malformed context kind header ignored": {
			"X-TeamHub-Context-Kind": "agent",
			"X-TeamHub-Context-Id":   "agent_1",
		},
		"omitted context and run headers": {},
	} {
		t.Run(name, func(t *testing.T) {
			router := newAgentAPITargetRouter()
			router.POST("/api/agent/v1/messages", app.agentAPITarget, func(c *gin.Context) {
				if got := agentauth.TargetFromContext(c.Request.Context()); got != (agentauth.Target{Kind: "task", ID: "workitem_real"}) {
					t.Errorf("target = %+v, want task/workitem_real", got)
				}
				if got := messagecreation.RunClaim(c.Request.Context()); got != "run_real" {
					t.Errorf("run claim = %q, want run_real", got)
				}
				c.Status(http.StatusNoContent)
			})
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/messages", strings.NewReader(`{}`))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+taskToken)
			for k, v := range headers {
				req.Header.Set(k, v)
			}
			response := httptest.NewRecorder()
			router.ServeHTTP(response, req)
			if response.Code != http.StatusNoContent {
				t.Fatalf("status = %d, want 204; body=%s", response.Code, response.Body.String())
			}
		})
	}
}

func TestAgentAPISignedRunTokenRejectsTamperedAndExpired(t *testing.T) {
	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now().UTC()
	expiredToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_expired",
		TenantID:           "tenant_acme",
		AgentActorID:       "actor_agent",
		AgentID:            "agent_1",
		RunID:              "run_exp",
		ContextKind:        agentcredential.ContextKindRoom,
		ContextID:          "room_1",
		PolicyMode:         agentcredential.PolicyModeDefault,
		AssignmentRevision: 1,
		IAT:                now.Add(-20 * time.Minute).Unix(),
		EXP:                now.Add(-5 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}
	wrongKeyToken, err := agentcredential.SignRunToken([]byte("wrong-key-0123456789abcdef012345"), agentcredential.RunTokenClaims{
		JTI:                "run_token_wrong_key",
		TenantID:           "tenant_acme",
		AgentActorID:       "actor_agent",
		AgentID:            "agent_1",
		RunID:              "run_bad",
		ContextKind:        agentcredential.ContextKindRoom,
		ContextID:          "room_1",
		PolicyMode:         agentcredential.PolicyModeDefault,
		AssignmentRevision: 1,
		IAT:                now.Unix(),
		EXP:                now.Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}

	app := &App{signingKey: signingKey}
	for name, token := range map[string]string{
		"expired":   expiredToken,
		"wrong key": wrongKeyToken,
		"malformed": "th_run_notvalid",
	} {
		t.Run(name, func(t *testing.T) {
			router := newAgentAPITargetRouter()
			router.POST("/api/agent/v1/messages", app.agentAPITarget, func(c *gin.Context) {
				t.Error("handler ran for invalid Run Token")
				c.Status(http.StatusNoContent)
			})
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/messages", strings.NewReader(`{}`))
			req.Header.Set("Authorization", "Bearer "+token)
			response := httptest.NewRecorder()
			router.ServeHTTP(response, req)
			if response.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401", response.Code)
			}
		})
	}
}

func TestAgentAPIReadOnlySweepRouteHardLock(t *testing.T) {
	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now().UTC()
	sweepToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_sweep_1",
		TenantID:           "tenant_acme",
		AgentActorID:       "actor_agent",
		AgentID:            "agent_1",
		RunID:              "la_run_1",
		ContextKind:        agentcredential.ContextKindLookAround,
		ContextID:          "la_run_1",
		PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
		AssignmentRevision: 1,
		IAT:                now.Unix(),
		EXP:                now.Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}
	app := &App{signingKey: signingKey}

	allowedRoutes := []struct{ method, pattern, path string }{
		{http.MethodGet, "/api/agent/v1/files", "/api/agent/v1/files"},
		{http.MethodGet, "/api/agent/v1/look-around/config", "/api/agent/v1/look-around/config"},
		{http.MethodPost, "/api/agent/v1/look-around/suggestions", "/api/agent/v1/look-around/suggestions"},
		{http.MethodPost, "/api/agent/v1/knowledge/search", "/api/agent/v1/knowledge/search"},
		{http.MethodPost, "/api/agent/v1/messages/read", "/api/agent/v1/messages/read"},
		{http.MethodPost, "/api/agent/v1/computer/herdr-core/call", "/api/agent/v1/computer/herdr-core/call"},
	}
	for _, route := range allowedRoutes {
		router := newAgentAPITargetRouter()
		router.Handle(route.method, route.pattern, app.agentAPITarget, func(c *gin.Context) {
			c.Status(http.StatusNoContent)
		})
		req := httptest.NewRequest(route.method, route.path, strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+sweepToken)
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		if response.Code != http.StatusNoContent {
			t.Errorf("allowed sweep route %s %s got %d, want 204", route.method, route.path, response.Code)
		}
	}

	blockedRoutes := []struct{ method, pattern, path string }{
		{http.MethodPost, "/api/agent/v1/messages", "/api/agent/v1/messages"},
		{http.MethodPost, "/api/agent/v1/direct-messages", "/api/agent/v1/direct-messages"},
		{http.MethodPost, "/api/agent/v1/documents", "/api/agent/v1/documents"},
		{http.MethodPost, "/api/agent/v1/files/:documentId/body", "/api/agent/v1/files/doc_1/body"},
		{http.MethodPost, "/api/agent/v1/rooms", "/api/agent/v1/rooms"},
		{http.MethodPost, "/api/agent/v1/tasks", "/api/agent/v1/tasks"},
		{http.MethodPost, "/api/agent/v1/routines/update", "/api/agent/v1/routines/update"},
		{http.MethodPost, "/api/agent/v1/connectors/execute", "/api/agent/v1/connectors/execute"},
		{http.MethodPost, "/api/agent/v1/external-channels/askers/allow", "/api/agent/v1/external-channels/askers/allow"},
		{http.MethodPut, "/api/agent/v1/look-around/config", "/api/agent/v1/look-around/config"},
		{http.MethodPost, "/api/agent/v1/skills/publish", "/api/agent/v1/skills/publish"},
	}
	for _, route := range blockedRoutes {
		router := newAgentAPITargetRouter()
		router.Handle(route.method, route.pattern, app.agentAPITarget, func(c *gin.Context) {
			t.Errorf("blocked sweep route %s %s reached handler", route.method, route.path)
			c.Status(http.StatusNoContent)
		})
		req := httptest.NewRequest(route.method, route.path, strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+sweepToken)
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		if response.Code != http.StatusForbidden {
			t.Errorf("blocked sweep route %s %s got %d, want 403", route.method, route.path, response.Code)
		}
	}
}
