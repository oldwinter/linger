package app

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentdocument"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type fakeAgentDocumentSemanticService struct {
	apply func(context.Context, string, agentdocument.SemanticInput) (agentdocument.SemanticResult, error)
}

func (f fakeAgentDocumentSemanticService) Apply(ctx context.Context, token string, input agentdocument.SemanticInput) (agentdocument.SemanticResult, error) {
	return f.apply(ctx, token, input)
}

func TestAgentDocumentSemanticMutationMapsCanonicalReplay(t *testing.T) {
	t.Parallel()
	service := fakeAgentDocumentSemanticService{apply: func(_ context.Context, token string, input agentdocument.SemanticInput) (agentdocument.SemanticResult, error) {
		if token != "th_agent_"+strings.Repeat("A", 43) ||
			input.DocumentID != "document_private" ||
			input.InvocationID != "agent-invocation-sha256:"+strings.Repeat("b", 64) ||
			input.SchemaVersion != "blocknote-semantic-v1" ||
			string(input.SemanticChange) != `[{"kind":"set_title","title":"Canonical"}]` {
			t.Fatalf("unexpected request token=%q input=%+v", token, input)
		}
		return agentdocument.SemanticResult{
			SemanticMutationResult: document.SemanticMutationResult{
				SemanticMutationID: "mutation_1", Status: document.SemanticMutationApplied,
				RevisionID: "revision_2", HistoryEntryID: "history_2", Replayed: true,
			},
		}, nil
	}}
	response := performAgentDocumentSemanticRequest(t, &App{agentDocumentSemanticMutations: service}, map[string]any{
		"document_id":     "document_private",
		"invocation_id":   "agent-invocation-sha256:" + strings.Repeat("b", 64),
		"schema_version":  "blocknote-semantic-v1",
		"semantic_change": []any{map[string]any{"kind": "set_title", "title": "Canonical"}},
	})
	if response.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	var payload teamhubagentapi.AgentDocumentSemanticMutationResponse
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil ||
		payload.SemanticMutationId != "mutation_1" || payload.Status != teamhubagentapi.AgentDocumentSemanticMutationResponseStatusApplied ||
		!payload.Replayed || payload.RevisionId == nil || *payload.RevisionId != "revision_2" ||
		payload.HistoryEntryId == nil || *payload.HistoryEntryId != "history_2" {
		t.Fatalf("payload=%+v error=%v", payload, err)
	}
}

func TestAgentDocumentSemanticMutationRejectsUnknownFieldBeforeService(t *testing.T) {
	t.Parallel()
	called := false
	service := fakeAgentDocumentSemanticService{apply: func(context.Context, string, agentdocument.SemanticInput) (agentdocument.SemanticResult, error) {
		called = true
		return agentdocument.SemanticResult{}, nil
	}}
	body := validAgentDocumentSemanticBody()
	body["agent_id"] = "override"
	response := performAgentDocumentSemanticRequest(t, &App{agentDocumentSemanticMutations: service}, body)
	if response.Code != http.StatusBadRequest || called {
		t.Fatalf("status=%d service_called=%v body=%s", response.Code, called, response.Body.String())
	}
}

func TestAgentDocumentSemanticMutationMapsFailClosedErrors(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		name   string
		err    error
		status int
		code   teamhubagentapi.AgentApiErrorCode
	}{
		{name: "revoked session", err: agentauth.ErrCredentialInvalid, status: http.StatusUnauthorized, code: teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid},
		{name: "tool forbidden", err: agentauth.ErrForbidden, status: http.StatusForbidden, code: teamhubagentapi.AgentApiErrorCodeOperationForbidden},
		{name: "generation override", err: agentdocument.ErrSemanticForbidden, status: http.StatusForbidden, code: teamhubagentapi.AgentApiErrorCodeOperationForbidden},
		{name: "document hidden", err: document.ErrNotFound, status: http.StatusNotFound, code: teamhubagentapi.AgentApiErrorCodeNotFound},
		{name: "invocation conflict", err: document.ErrIdempotencyConflict, status: http.StatusConflict, code: teamhubagentapi.AgentApiErrorCodeIdempotencyConflict},
		{name: "recovery budget", err: document.ErrRecoveryBudgetExceeded, status: http.StatusRequestEntityTooLarge, code: teamhubagentapi.AgentApiErrorCodePayloadTooLarge},
		{name: "runtime unavailable", err: document.ErrRuntimeUnavailable, status: http.StatusServiceUnavailable, code: teamhubagentapi.AgentApiErrorCodeDependencyUnavailable},
		{name: "unknown result", err: agentdocument.ErrSemanticDependency, status: http.StatusServiceUnavailable, code: teamhubagentapi.AgentApiErrorCodeDependencyUnavailable},
	} {
		t.Run(test.name, func(t *testing.T) {
			service := fakeAgentDocumentSemanticService{apply: func(context.Context, string, agentdocument.SemanticInput) (agentdocument.SemanticResult, error) {
				return agentdocument.SemanticResult{}, test.err
			}}
			response := performAgentDocumentSemanticRequest(t, &App{agentDocumentSemanticMutations: service}, validAgentDocumentSemanticBody())
			if response.Code != test.status {
				t.Fatalf("status=%d want=%d body=%s", response.Code, test.status, response.Body.String())
			}
			assertAgentAPIError(t, response, test.code)
		})
	}
}

func validAgentDocumentSemanticBody() map[string]any {
	return map[string]any{
		"document_id":     "document_plan",
		"invocation_id":   "agent-invocation-sha256:" + strings.Repeat("b", 64),
		"schema_version":  "blocknote-semantic-v1",
		"semantic_change": []any{map[string]any{"kind": "set_title", "title": "Canonical"}},
	}
}

func performAgentDocumentSemanticRequest(t *testing.T, app *App, body any) *httptest.ResponseRecorder {
	t.Helper()
	encoded, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost,
		"/api/agent/v1/document-semantic-mutations", bytes.NewReader(encoded))
	request.Header.Set("Authorization", "Bearer th_agent_"+strings.Repeat("A", 43))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	newAgentAPIContractTestEngine(app).ServeHTTP(response, request)
	return response
}

func TestAgentDocumentSemanticMutationRunTokenMiddlewareAndReadOnlySweep(t *testing.T) {
	signingKey := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now().UTC()

	validToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_handler_valid",
		TenantID:           "tenant_1",
		AgentActorID:       "actor_1",
		AgentID:            "agent_1",
		RunID:              "run_1",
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
	sweepToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_handler_sweep",
		TenantID:           "tenant_1",
		AgentActorID:       "actor_1",
		AgentID:            "agent_1",
		RunID:              "run_2",
		ContextKind:        agentcredential.ContextKindLookAround,
		ContextID:          "la_1",
		PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
		AssignmentRevision: 1,
		IAT:                now.Unix(),
		EXP:                now.Add(10 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}
	expiredToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
		JTI:                "run_token_handler_expired",
		TenantID:           "tenant_1",
		AgentActorID:       "actor_1",
		AgentID:            "agent_1",
		RunID:              "run_3",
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

	called := 0
	app := &App{
		signingKey: signingKey,
		agentDocumentSemanticMutations: fakeAgentDocumentSemanticService{
			apply: func(ctx context.Context, token string, input agentdocument.SemanticInput) (agentdocument.SemanticResult, error) {
				called++
				if token != validToken {
					t.Fatalf("unexpected token forwarded: %q", token)
				}
				if got := agentauth.TargetFromContext(ctx); got != (agentauth.Target{Kind: "room", ID: "room_1"}) {
					t.Fatalf("unexpected context target: %+v", got)
				}
				return agentdocument.SemanticResult{
					SemanticMutationResult: document.SemanticMutationResult{
						SemanticMutationID: "mutation_rt_1",
						Status:             document.SemanticMutationApplied,
						RevisionID:         "rev_rt_1",
						HistoryEntryID:     "hist_rt_1",
					},
				}, nil
			},
		},
	}

	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("request_id", "request-run-token-test") })
	engine.POST("/api/agent/v1/document-semantic-mutations", app.agentAPITarget, app.applyAgentDocumentSemanticMutation)

	send := func(token string) *httptest.ResponseRecorder {
		encoded, err := json.Marshal(validAgentDocumentSemanticBody())
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/document-semantic-mutations", bytes.NewReader(encoded))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		resp := httptest.NewRecorder()
		engine.ServeHTTP(resp, req)
		return resp
	}

	if resp := send(validToken); resp.Code != http.StatusOK || called != 1 {
		t.Fatalf("valid run token status=%d called=%d body=%s", resp.Code, called, resp.Body.String())
	}
	if resp := send(sweepToken); resp.Code != http.StatusForbidden || called != 1 {
		t.Fatalf("read_only_sweep status=%d called=%d body=%s", resp.Code, called, resp.Body.String())
	} else {
		assertAgentAPIError(t, resp, teamhubagentapi.AgentApiErrorCodeOperationForbidden)
	}
	if resp := send(expiredToken); resp.Code != http.StatusUnauthorized || called != 1 {
		t.Fatalf("expired run token status=%d called=%d body=%s", resp.Code, called, resp.Body.String())
	}
}
