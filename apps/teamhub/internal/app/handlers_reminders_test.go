package app

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

// A template copy whose Agent is not active and an app listener say why they
// refuse, instead of claiming a concurrent edit; a real revision conflict still
// reports the conflict.
func TestRoutineErrorsNameAnUnavailableTemplateAgent(t *testing.T) {
	for _, tc := range []struct {
		name    string
		err     error
		web     string
		mcpCode string
	}{
		{"template Agent unavailable", reminder.ErrTemplateAgentUnavailable, "ROUTINE_AGENT_UNAVAILABLE", "agent_configuration_updating"},
		{"app listener", reminder.ErrAppListener, "ROUTINE_APP_LISTENER", "invalid_request"},
		{"revision conflict", reminder.ErrConflict, "CONFLICT", "version_conflict"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			wrapped := fmt.Errorf("run Routine: %w", tc.err)
			a := &App{}
			web := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(web)
			c.Request = httptest.NewRequest(http.MethodPost, "/v0/routines/routine_1/run", nil)
			c.Set("request_id", "routine-error-test")
			a.writeReminderError(c, "run Routine", wrapped)
			if web.Code != http.StatusConflict || !strings.Contains(web.Body.String(), `"code":"`+tc.web+`"`) {
				t.Fatalf("web: %d %s, want 409 %s", web.Code, web.Body.String(), tc.web)
			}
			mcp := httptest.NewRecorder()
			c, _ = gin.CreateTestContext(mcp)
			c.Request = httptest.NewRequest(http.MethodPost, "/routines/run", nil)
			c.Set("request_id", "routine-error-test")
			a.writeAgentRoutineError(c, wrapped)
			if mcp.Code != http.StatusConflict || !strings.Contains(mcp.Body.String(), `"code":"`+tc.mcpCode+`"`) {
				t.Fatalf("mcp: %d %s, want 409 %s", mcp.Code, mcp.Body.String(), tc.mcpCode)
			}
		})
	}

	t.Run("forbidden protected routine update returns 403", func(t *testing.T) {
		a := &App{}
		web := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(web)
		c.Request = httptest.NewRequest(http.MethodPatch, "/v0/routines/routine_1", nil)
		c.Set("request_id", "routine-forbidden-test")
		a.writeReminderError(c, "update Routine", reminder.ErrForbidden)
		if web.Code != http.StatusForbidden || !strings.Contains(web.Body.String(), `"code":"FORBIDDEN"`) {
			t.Fatalf("web: %d %s, want 403 FORBIDDEN", web.Code, web.Body.String())
		}
		mcp := httptest.NewRecorder()
		c, _ = gin.CreateTestContext(mcp)
		c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/routines/updates", nil)
		c.Set("request_id", "routine-forbidden-test")
		a.writeAgentRoutineError(c, reminder.ErrForbidden)
		if mcp.Code != http.StatusForbidden || !strings.Contains(mcp.Body.String(), `"code":"operation_forbidden"`) {
			t.Fatalf("mcp: %d %s, want 403 operation_forbidden", mcp.Code, mcp.Body.String())
		}
	})
}

func TestListTenantRoutinesRejectsCrossTenantSpace(t *testing.T) {
	a := &App{}
	c, recorder := spaceTestContext("/v0/tenants/tenant_other/routines")
	c.Params = gin.Params{{Key: "tenantId", Value: "tenant_other"}}
	a.listTenantRoutines(c)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant status = %d %s, want 404", recorder.Code, recorder.Body.String())
	}
}

func TestRoutineAndRunReadModelsRedactSecretsAndHostPaths1299(t *testing.T) {
	t.Parallel()

	leakedDetail := "exit 1: sk-proj-LEAKEDKEY9876543210 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig whsec_SUPERSECRET999 /Users/alice/.ssh/id_ed25519"
	rem := reminder.Reminder{
		ID:             "rem_1299",
		RoomID:         "room_1",
		Name:           "Nightly Check",
		Instruction:    "Check status",
		LastFireDetail: leakedDetail,
		Cadence:        reminder.Cadence{Kind: "daily", Timezone: "UTC"},
	}

	pubModel := reminderModel(rem)
	if pubModel.LastFireDetail == nil {
		t.Fatal("expected non-nil public LastFireDetail")
	}
	agentModel := agentRoutineModel(rem)
	if agentModel.LastFireDetail == nil {
		t.Fatal("expected non-nil agent LastFireDetail")
	}
	runFields := sanitizeRoutineRunModelFields(reminder.RoutineRun{
		Summary:      leakedDetail,
		ErrorMessage: "failed with -----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7V2SECRETBODY\n-----END RSA PRIVATE KEY-----",
	})
	if runFields.Summary == nil || runFields.ErrorMessage == nil {
		t.Fatalf("expected non-nil sanitized summary/error: %+v", runFields)
	}

	for label, got := range map[string]string{
		"public_last_fire_detail": *pubModel.LastFireDetail,
		"agent_last_fire_detail":  *agentModel.LastFireDetail,
		"run_summary":             *runFields.Summary,
		"run_error_message":       *runFields.ErrorMessage,
	} {
		for _, bad := range []string{
			"sk-proj-LEAKEDKEY9876543210",
			"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
			"whsec_SUPERSECRET999",
			"/Users/alice/.ssh/id_ed25519",
			"MIIEpAIBAAKCAQEA7V2SECRETBODY",
		} {
			if strings.Contains(got, bad) {
				t.Errorf("%s leaked %q in %q", label, bad, got)
			}
		}
	}
}
