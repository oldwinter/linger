package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestWriteAgentTaskErrorReportsConfiguredMaxRunningTasks(t *testing.T) {
	t.Parallel()
	customSvc := taskdelegation.New(nil, nil)
	customSvc.SetMaxRunningTasks(45)

	for _, tc := range []struct {
		name string
		app  *App
		want int
	}{
		{
			name: "default cap when unset",
			app:  &App{},
			want: taskdelegation.DefaultMaxRunningTasks,
		},
		{
			name: "config cap fallback",
			app:  &App{cfg: config.Config{MaxRunningTasks: 17}},
			want: 17,
		},
		{
			name: "taskDelegation effective cap wins",
			app: &App{
				cfg:            config.Config{MaxRunningTasks: 17},
				taskDelegation: customSvc,
			},
			want: 45,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/tasks", nil)
			c.Set("request_id", "req-max-running-tasks")

			if handled := tc.app.writeAgentTaskError(c, taskdelegation.ErrLimitReached); !handled {
				t.Fatalf("writeAgentTaskError returned handled=false, want true")
			}
			if recorder.Code != http.StatusConflict {
				t.Fatalf("status = %d, want %d (body=%s)", recorder.Code, http.StatusConflict, recorder.Body.String())
			}
			var body teamhubagentapi.AgentApiErrorEnvelope
			if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
				t.Fatalf("unmarshal error body: %v", err)
			}
			if body.Error.Code != teamhubagentapi.AgentApiErrorCodeTaskLimitReached {
				t.Fatalf("error code = %q, want %q", body.Error.Code, teamhubagentapi.AgentApiErrorCodeTaskLimitReached)
			}
			wantMessage := fmt.Sprintf("This Agent already has %d running Tasks; check them, send to an idle one, or stop one first", tc.want)
			if body.Error.Message != wantMessage {
				t.Fatalf("error message = %q, want %q", body.Error.Message, wantMessage)
			}
		})
	}
}
