package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

func TestCliToolsViewOptionalEnums(t *testing.T) {
	entry := map[string]any{
		"id": "gh", "binary": "gh", "display_name": "GitHub CLI", "category": "code",
		"auth_state": "unknown", "sandbox_reachability": "not_installed", "supported_installers": []string{"brew"},
	}
	status := map[string]any{
		"checked_at": time.Now().UTC(), "os": "darwin", "airgap_enabled": true,
		"prerequisites": map[string]any{}, "tools": []any{entry},
	}
	if cliToolsView(cliToolsStatus, status) == nil {
		t.Fatal("rejected absent optional fields")
	}
	for key, valid := range map[string]string{"context_source": "all_cli", "preferred_installer": "brew", "install_blocked_reason": "airgap"} {
		entry[key] = "invalid"
		if cliToolsView(cliToolsStatus, status) != nil {
			t.Errorf("accepted invalid %s", key)
		}
		entry[key] = valid
		if cliToolsView(cliToolsStatus, status) == nil {
			t.Fatalf("rejected valid %s", key)
		}
	}
}

func TestCliToolsOwnerControl(t *testing.T) {
	now := time.Now().UTC()
	computers := map[string]agentruntimestate.LocalComputer{}
	for _, id := range []string{"mine", "other", "offline"} {
		owner := "actor_alice"
		if id == "other" {
			owner = "actor_bob"
		}
		status := "online"
		if id == "offline" {
			status = "offline"
		}
		computers[id] = agentruntimestate.LocalComputer{ComputerID: id, Status: status, LastSeenAt: &now, Owner: agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: owner}}
	}
	stubLocalAiLabAccess(t, computers, "account_alice")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string
			Payload map[string]any
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			return
		}
		job := map[string]any{"job_id": "job1", "action": "install", "tool_id": "gh", "installer": "brew", "started_at": now, "command_preview": "brew install gh", "status": "running", "private": "omitted"}
		switch body.Action {
		case "cli_tools_status":
			if body.Payload["refresh"] != true {
				t.Errorf("refresh missing")
			}
			job = map[string]any{"checked_at": now, "os": "darwin", "airgap_enabled": false, "prerequisites": map[string]any{"brew": map[string]bool{"installed": true}, "all_cli": map[string]bool{"installed": false}, "npm": map[string]bool{"installed": false}}, "tools": []any{}}
		case "cli_tools_start_job":
			if body.Payload["tool_id"] != "gh" || body.Payload["action"] != "install" {
				t.Error("wrong start payload")
			}
		case "cli_tools_get_job", "cli_tools_cancel_job":
			if body.Payload["job_id"] != "job1" {
				t.Error("wrong job")
			}
			if body.Action == "cli_tools_get_job" && body.Payload["cursor"] != float64(3) {
				t.Error("cursor missing")
			}
			job["log_lines"] = []string{}
			job["next_cursor"] = 3
		default:
			t.Error("unexpected action")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"result": job})
	}))
	defer upstream.Close()
	app := newLocalAiLabTestApp(upstream.URL, "test")
	for _, tc := range []struct {
		handler               gin.HandlerFunc
		computer, query, body string
		want                  int
	}{
		{app.getLocalComputerCliTools, "other", "", "", 403},
		{app.getLocalComputerCliTools, "offline", "", "", 503},
		{app.getLocalComputerCliTools, "mine", "?refresh=1", "", 400},
		{app.getLocalComputerCliTools, "mine", "?refresh=true", "", 200},
		{app.getLocalComputerCliToolJob, "mine", "?cursor=-1", "", 400},
		{app.getLocalComputerCliToolJob, "mine", "?cursor=3", "", 200},
		{app.cancelLocalComputerCliToolJob, "mine", "", "", 200},
		{app.startLocalComputerCliToolJob, "mine", "", `{"tool_id":"other","action":"install"}`, 400},
		{app.startLocalComputerCliToolJob, "mine", "", `{"tool_id":"gh","action":"install","command":"ignored"}`, 400},
		{app.startLocalComputerCliToolJob, "mine", "", `{"tool_id":"gh","action":"install","installer":"other"}`, 400},
		{app.startLocalComputerCliToolJob, "mine", "", `{"tool_id":"gh","action":"install"}`, 200},
	} {
		params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: tc.computer}, {Key: "jobId", Value: "job1"}}
		var body any
		method := http.MethodGet
		if tc.body != "" {
			method = http.MethodPost
			body = json.RawMessage(tc.body)
		}
		c, rec := localAiTestContext(method, "/cli-tools"+tc.query, body, params)
		tc.handler(c)
		if rec.Code != tc.want || strings.Contains(rec.Body.String(), "omitted") {
			t.Errorf("%s %s: %d want %d %s", tc.computer, tc.query, rec.Code, tc.want, rec.Body.String())
		}
	}
	for code, want := range map[string]int{"AIRGAP_BLOCKED": 403, "CLI_TOOL_JOB_CONFLICT": 409, "CLI_TOOLS_UNSUPPORTED_DAEMON": 409, "CLI_TOOL_JOB_NOT_FOUND": 404} {
		c, rec := localAiTestContext(http.MethodGet, "/", nil, nil)
		app.cliToolsError(c, &nodeServicesStatusError{StatusCode: 409, Code: code, Message: "omitted"})
		if rec.Code != want || !strings.Contains(rec.Body.String(), code) || strings.Contains(rec.Body.String(), "omitted") {
			t.Errorf("unexpected %s response %s", code, rec.Body.String())
		}
	}
}
