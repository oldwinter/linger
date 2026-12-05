package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestPostConnectorCardBlockedDuringReadOnlySweep(t *testing.T) {
	gin.SetMode(gin.TestMode)
	app := &App{
		agentAuth: stubConnectorAuthorizer{
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant-1",
					AgentActorID:   "agent-1",
					SponsorActorID: "sponsor-1",
				},
				RoomID:     "room-1",
				PolicyMode: agentcredential.PolicyModeReadOnlySweep,
			},
		},
	}

	for _, action := range []string{"list_connected_apps", webSearchAction} {
		t.Run(action, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/apps/connect", nil)
			c.Set("request_id", "sweep-card-test")

			_, _, ok := app.postConnectorCard(c, "tok", action, "Connect account", typedcard.DecisionCommand{})
			if ok {
				t.Fatal("postConnectorCard succeeded during read_only_sweep, want refusal")
			}
			if recorder.Code != http.StatusForbidden {
				t.Fatalf("status=%d body=%s, want 403", recorder.Code, recorder.Body.String())
			}
			var envelope teamhubagentapi.AgentApiErrorEnvelope
			if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
				t.Fatal(err)
			}
			if envelope.Error.Code != teamhubagentapi.AgentApiErrorCodeOperationForbidden {
				t.Fatalf("code=%q want %q", envelope.Error.Code, teamhubagentapi.AgentApiErrorCodeOperationForbidden)
			}
		})
	}
}

func TestConnectAgentWebBackendBlockedDuringReadOnlySweep(t *testing.T) {
	gin.SetMode(gin.TestMode)
	app := &App{
		agentAuth: stubConnectorAuthorizer{
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant-1",
					AgentActorID:   "agent-1",
					SponsorActorID: "sponsor-1",
				},
				RoomID:     "room-1",
				PolicyMode: agentcredential.PolicyModeReadOnlySweep,
			},
		},
	}

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/web/connect", strings.NewReader(`{"backend":"tavily"}`))
	c.Request.Header.Set("Authorization", "Bearer synthetic-run-token")
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set("request_id", "sweep-web-connect-test")

	app.connectAgentWebBackend(c)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("status=%d body=%s, want 403", recorder.Code, recorder.Body.String())
	}
	var envelope teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Error.Code != teamhubagentapi.AgentApiErrorCodeOperationForbidden {
		t.Fatalf("code=%q want %q", envelope.Error.Code, teamhubagentapi.AgentApiErrorCodeOperationForbidden)
	}
}

func TestWriteAgentRoutineErrorMapsPolicyForbiddenTo403(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		name string
		err  error
	}{
		{"read_only_sweep", agentauth.ErrReadOnlySweepForbidden},
		{"external_non_owner", agentauth.ErrExternalNonOwnerForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/routines", nil)
			c.Set("request_id", "routine-policy-test")

			(&App{}).writeAgentRoutineError(c, tc.err)
			if recorder.Code != http.StatusForbidden {
				t.Fatalf("status=%d body=%s, want 403", recorder.Code, recorder.Body.String())
			}
			var envelope teamhubagentapi.AgentApiErrorEnvelope
			if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
				t.Fatal(err)
			}
			if envelope.Error.Code != teamhubagentapi.AgentApiErrorCodeOperationForbidden {
				t.Fatalf("code=%q want %q", envelope.Error.Code, teamhubagentapi.AgentApiErrorCodeOperationForbidden)
			}
		})
	}
}

func TestCreateLookAroundSuggestionBlockedInExternalNonOwnerContext(t *testing.T) {
	gin.SetMode(gin.TestMode)
	app := &App{
		agentAuth: stubConnectorAuthorizer{
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant-1",
					AgentActorID:   "agent-1",
					SponsorActorID: "sponsor-1",
				},
				RoomID: "room-ext-1",
				ExternalAttribution: agentauth.ExternalAttribution{
					ExternalNonOwner: true,
					AskerDisplayName: "External Eve",
				},
			},
		},
	}

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/look-around/suggestions", strings.NewReader(`{"title":"Injected"}`))
	c.Request.Header.Set("Authorization", "Bearer synthetic-run-token")
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set("request_id", "ext-lookaround-suggest-test")

	app.createAgentCliLookAroundSuggestion(c)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("status=%d body=%s, want 403", recorder.Code, recorder.Body.String())
	}
	var envelope teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Error.Code != teamhubagentapi.AgentApiErrorCodeOperationForbidden {
		t.Fatalf("code=%q want %q", envelope.Error.Code, teamhubagentapi.AgentApiErrorCodeOperationForbidden)
	}
}
