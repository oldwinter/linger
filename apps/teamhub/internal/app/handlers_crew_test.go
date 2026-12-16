package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var crewReadOnlyAllowlistRoutes = []string{
	http.MethodGet + " /api/agent/v1/crew/overview",
	http.MethodPost + " /api/agent/v1/crew/dry-run",
	http.MethodPost + " /api/agent/v1/crew/resolve",
}

func TestCrewErrorMapping_DiagnosisCancelledReturns409OnPublicAndAgentAPIs(t *testing.T) {
	t.Parallel()

	a := &App{}

	// Public endpoint maps ErrDiagnosisCancelled -> 409 CREW_DIAGNOSIS_CANCELLED.
	pubRec := httptest.NewRecorder()
	pubCtx, _ := gin.CreateTestContext(pubRec)
	pubCtx.Set("request_id", "req_pub_test")
	pubCtx.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/t1/crew/diagnose", nil)
	if !a.writeCrewPublicError(pubCtx, "diagnose crew", crew.ErrDiagnosisCancelled) {
		t.Fatal("expected writeCrewPublicError to handle ErrDiagnosisCancelled")
	}
	if pubRec.Code != http.StatusConflict {
		t.Fatalf("public status=%d want 409 body=%s", pubRec.Code, pubRec.Body.String())
	}
	var pubEnv struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(pubRec.Body.Bytes(), &pubEnv); err != nil {
		t.Fatalf("unmarshal public error: %v", err)
	}
	if pubEnv.Error.Code != "CREW_DIAGNOSIS_CANCELLED" {
		t.Fatalf("public error code=%q want CREW_DIAGNOSIS_CANCELLED", pubEnv.Error.Code)
	}

	// Agent API endpoint maps ErrDiagnosisCancelled -> 409 version_conflict (never 500).
	agentRec := httptest.NewRecorder()
	agentCtx, _ := gin.CreateTestContext(agentRec)
	agentCtx.Set("request_id", "req_agent_test")
	agentCtx.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/crew/diagnose", nil)
	if !a.writeCrewAgentError(agentCtx, "diagnose agent crew", crew.ErrDiagnosisCancelled) {
		t.Fatal("expected writeCrewAgentError to handle ErrDiagnosisCancelled")
	}
	if agentRec.Code != http.StatusConflict {
		t.Fatalf("agent status=%d want 409 body=%s", agentRec.Code, agentRec.Body.String())
	}
	var agentEnv api.AgentApiErrorEnvelope
	if err := json.Unmarshal(agentRec.Body.Bytes(), &agentEnv); err != nil {
		t.Fatalf("unmarshal agent error: %v", err)
	}
	if agentEnv.Error.Code != api.AgentApiErrorCodeVersionConflict {
		t.Fatalf("agent error code=%q want %q", agentEnv.Error.Code, api.AgentApiErrorCodeVersionConflict)
	}
}

func TestAgentCrewDiagnoseRequest_RejectsPublicAsyncField(t *testing.T) {
	t.Parallel()

	a := &App{}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Set("request_id", "req_agent_decode_test")
	c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/crew/diagnose", strings.NewReader(`{"async":true,"template_lens":"auto"}`))
	c.Request.Header.Set("Content-Type", "application/json")

	var agentReq api.AgentCrewDiagnoseRequest
	if a.decodeOptionalAgentRequest(c, &agentReq) {
		t.Fatal("expected AgentCrewDiagnoseRequest strict decode to reject async=true")
	}
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d want 400 body=%s", rec.Code, rec.Body.String())
	}

	// Public CrewDiagnoseRequest still accepts async=true cleanly.
	var pubReq httpapi.CrewDiagnoseRequest
	if err := decodeStrictJSON(strings.NewReader(`{"async":true,"template_lens":"auto"}`), &pubReq, "invalid"); err != nil {
		t.Fatalf("expected public CrewDiagnoseRequest to accept async=true, got %v", err)
	}
	if pubReq.Async == nil || !*pubReq.Async {
		t.Fatalf("expected pubReq.Async=true, got %+v", pubReq.Async)
	}
}
