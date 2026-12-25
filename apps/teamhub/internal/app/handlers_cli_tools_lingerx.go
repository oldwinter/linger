package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	cliToolsStatus    = "cli_tools_status"
	cliToolsStartJob  = "cli_tools_start_job"
	cliToolsGetJob    = "cli_tools_get_job"
	cliToolsCancelJob = "cli_tools_cancel_job"
)

func (a *App) getLocalComputerCliTools(c *gin.Context) {
	computer, payload, ok := a.cliToolsRequest(c, cliToolsStatus)
	if !ok {
		return
	}
	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, cliToolsStatus, payload)
	a.cliToolsResponse(c, cliToolsStatus, raw, err)
}

func (a *App) startLocalComputerCliToolJob(c *gin.Context) {
	computer, payload, ok := a.cliToolsRequest(c, cliToolsStartJob)
	if !ok {
		return
	}
	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, cliToolsStartJob, payload)
	a.cliToolsResponse(c, cliToolsStartJob, raw, err)
}

func (a *App) getLocalComputerCliToolJob(c *gin.Context) {
	computer, payload, ok := a.cliToolsRequest(c, cliToolsGetJob)
	if !ok {
		return
	}
	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, cliToolsGetJob, payload)
	a.cliToolsResponse(c, cliToolsGetJob, raw, err)
}

func (a *App) cancelLocalComputerCliToolJob(c *gin.Context) {
	computer, payload, ok := a.cliToolsRequest(c, cliToolsCancelJob)
	if !ok {
		return
	}
	raw, err := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, cliToolsCancelJob, payload)
	a.cliToolsResponse(c, cliToolsCancelJob, raw, err)
}

func (a *App) cliToolsRequest(c *gin.Context, action string) (agentruntimestate.LocalComputer, map[string]any, bool) {
	c.Header("Cache-Control", "no-store")
	tenant := c.Param("tenantId")
	if _, ok := a.spaceHuman(c, tenant); !ok {
		return agentruntimestate.LocalComputer{}, nil, false
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenant, c.Param("computerId"))
	if !ok {
		return agentruntimestate.LocalComputer{}, nil, false
	}
	payload, valid := cliToolsPayload(c, action)
	if !valid {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid CLI tools request")
		return agentruntimestate.LocalComputer{}, nil, false
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "COMPUTER_OFFLINE", "Local Computer is offline")
		return agentruntimestate.LocalComputer{}, nil, false
	}
	return computer, payload, true
}

func (a *App) cliToolsResponse(c *gin.Context, action string, raw map[string]any, err error) {
	if err != nil {
		a.cliToolsError(c, err)
		return
	}
	if view := cliToolsView(action, raw); view != nil {
		c.JSON(http.StatusOK, view)
		return
	}
	a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "Computer returned invalid CLI tools data")
}

func cliToolsPayload(c *gin.Context, action string) (map[string]any, bool) {
	q, err := url.ParseQuery(c.Request.URL.RawQuery)
	if err != nil || len(q) > 1 {
		return nil, false
	}
	payload := map[string]any{}
	switch action {
	case cliToolsStatus:
		if len(q) > 0 {
			if len(q["refresh"]) != 1 || (q.Get("refresh") != "true" && q.Get("refresh") != "false") {
				return nil, false
			}
			payload["refresh"] = q.Get("refresh") == "true"
		}
	case cliToolsStartJob:
		var req httpapi.CliToolJobRequest
		if len(q) > 0 || decodeJSON(c, &req) != nil || !req.ToolId.Valid() || !req.Action.Valid() || (req.Installer != nil && !req.Installer.Valid()) {
			return nil, false
		}
		payload["tool_id"] = req.ToolId
		payload["action"] = req.Action
		if req.Installer != nil {
			payload["installer"] = *req.Installer
		}
	case cliToolsGetJob, cliToolsCancelJob:
		id := c.Param("jobId")
		if !isSafeLocalAiPathSegment(id) || len(id) > 128 {
			return nil, false
		}
		payload["job_id"] = id
		if len(q) > 0 {
			cursor, err := strconv.ParseUint(q.Get("cursor"), 10, 31)
			if action != cliToolsGetJob || len(q["cursor"]) != 1 || err != nil {
				return nil, false
			}
			payload["cursor"] = int(cursor)
		}
	default:
		return nil, false
	}
	return payload, true
}

// Project through generated types so additional upstream fields stay private.
func cliToolsView(action string, raw map[string]any) any {
	data, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	switch action {
	case cliToolsStatus:
		var status httpapi.CliToolsStatus
		if json.Unmarshal(data, &status) != nil || !status.Os.Valid() || status.CheckedAt.IsZero() || status.Tools == nil || raw["prerequisites"] == nil || raw["airgap_enabled"] == nil {
			return nil
		}
		for _, e := range status.Tools {
			if e.Id == "" || e.Binary == "" || e.DisplayName == "" || !e.AuthState.Valid() || !e.SandboxReachability.Valid() || !e.Category.Valid() || e.SupportedInstallers == nil ||
				(e.ContextSource != nil && !e.ContextSource.Valid()) ||
				(e.PreferredInstaller != nil && !e.PreferredInstaller.Valid()) ||
				(e.InstallBlockedReason != nil && !e.InstallBlockedReason.Valid()) {
				return nil
			}
		}
		return status
	case cliToolsStartJob:
		var started httpapi.CliToolJobStarted
		if json.Unmarshal(data, &started) == nil && started.Status.Valid() && started.JobId != "" && started.ToolId != "" && started.Installer.Valid() && started.Action.Valid() && started.CommandPreview != "" && !started.StartedAt.IsZero() {
			return started
		}
	default:
		var job httpapi.CliToolJob
		if json.Unmarshal(data, &job) == nil && job.Status.Valid() && job.JobId != "" && job.ToolId != "" && job.Installer.Valid() && job.Action.Valid() && job.CommandPreview != "" && !job.StartedAt.IsZero() && job.LogLines != nil && job.NextCursor >= len(job.LogLines) {
			return job
		}
	}
	return nil
}

func (a *App) cliToolsError(c *gin.Context, err error) {
	var upstream *nodeServicesStatusError
	if errors.As(err, &upstream) {
		switch upstream.Code {
		case "AIRGAP_BLOCKED":
			a.writeError(c, http.StatusForbidden, "AIRGAP_BLOCKED", "Air-Gapped Mode blocks CLI package changes")
			return
		case "CLI_TOOLS_UNSUPPORTED_DAEMON", "LOCAL_AI_CONTROL_UNSUPPORTED":
			a.writeError(c, http.StatusConflict, "CLI_TOOLS_UNSUPPORTED_DAEMON", "Update this Local Computer to manage CLI tools")
			return
		case "CLI_TOOL_JOB_NOT_FOUND":
			a.writeError(c, http.StatusNotFound, "CLI_TOOL_JOB_NOT_FOUND", "CLI tool job not found")
			return
		case "CLI_TOOL_JOB_CONFLICT", "PACKAGE_MANAGER_MISSING", "UNSUPPORTED_PLATFORM":
			a.writeError(c, http.StatusConflict, upstream.Code, "CLI package operation unavailable")
			return
		}
		switch upstream.StatusCode {
		case http.StatusBadRequest:
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid CLI tools request")
			return
		case http.StatusForbidden:
			a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Access denied")
			return
		case http.StatusServiceUnavailable:
			a.writeError(c, http.StatusServiceUnavailable, "COMPUTER_OFFLINE", "Local Computer is offline")
			return
		case http.StatusGatewayTimeout:
			a.writeError(c, http.StatusGatewayTimeout, "LOCAL_AI_CONTROL_TIMEOUT", "Local Computer timed out")
			return
		}
	}
	a.writeError(c, http.StatusBadGateway, "DAEMON_REQUEST_FAILED", "CLI tools request failed")
}
