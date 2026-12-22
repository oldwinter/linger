package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type localGatewayUpstreamError struct {
	Status  int
	Code    string
	Message string
}

func (e *localGatewayUpstreamError) Error() string { return e.Message }

func (a *App) dispatchLocalGatewayControl(
	ctx context.Context,
	computer agentruntimestate.LocalComputer,
	action string,
	payload map[string]any,
) (map[string]any, error) {
	return a.dispatchLocalGatewayControlWithTimeout(ctx, computer, action, payload, localAiControlTimeout)
}

func (a *App) dispatchLocalGatewayControlWithTimeout(
	ctx context.Context,
	computer agentruntimestate.LocalComputer,
	action string,
	payload map[string]any,
	timeout time.Duration,
) (map[string]any, error) {
	if timeout <= 0 {
		timeout = localAiControlTimeout
	}
	baseURL := strings.TrimRight(strings.TrimSpace(a.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(a.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		return nil, &localGatewayUpstreamError{
			Status:  http.StatusServiceUnavailable,
			Code:    "SERVICE_UNAVAILABLE",
			Message: "Agent Service is unavailable.",
		}
	}
	upstreamPath := fmt.Sprintf(
		"/v1/tenants/%s/owners/%s/local-computers/%s/local-ai-control",
		url.PathEscape(computer.Owner.TenantID),
		url.PathEscape(computer.Owner.OwnerActorID),
		url.PathEscape(computer.ComputerID),
	)
	body := map[string]any{"action": action}
	if payload != nil {
		body["payload"] = payload
	}
	encoded, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, baseURL+upstreamPath, bytes.NewReader(encoded))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	client := newLocalAiHTTPClient(timeout)
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
			return nil, &localGatewayUpstreamError{
				Status:  http.StatusGatewayTimeout,
				Code:    "LOCAL_AI_CONTROL_TIMEOUT",
				Message: "Local computer request timed out.",
			}
		}
		return nil, &localGatewayUpstreamError{
			Status:  http.StatusServiceUnavailable,
			Code:    "SERVICE_UNAVAILABLE",
			Message: "Could not reach Agent Service.",
		}
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
			return nil, &localGatewayUpstreamError{
				Status:  http.StatusGatewayTimeout,
				Code:    "LOCAL_AI_CONTROL_TIMEOUT",
				Message: "Local computer response timed out.",
			}
		}
		return nil, &localGatewayUpstreamError{
			Status:  http.StatusBadGateway,
			Code:    "BAD_GATEWAY",
			Message: "Could not read local gateway response.",
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errDoc struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(raw, &errDoc)
		code := strings.TrimSpace(errDoc.Error.Code)
		if code == "" {
			code = "BAD_GATEWAY"
		}
		msg := strings.TrimSpace(errDoc.Error.Message)
		if msg == "" {
			msg = fmt.Sprintf("Local gateway control failed (HTTP %d).", resp.StatusCode)
		}
		return nil, &localGatewayUpstreamError{
			Status:  mapLocalGatewayErrorStatus(resp.StatusCode, code),
			Code:    code,
			Message: msg,
		}
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil || decoded == nil {
		return nil, &localGatewayUpstreamError{
			Status:  http.StatusBadGateway,
			Code:    "BAD_GATEWAY",
			Message: "Invalid local gateway response payload.",
		}
	}
	if rawResult, hasResult := decoded["result"]; hasResult {
		result, ok := rawResult.(map[string]any)
		if !ok || result == nil {
			return nil, &localGatewayUpstreamError{
				Status:  http.StatusBadGateway,
				Code:    "BAD_GATEWAY",
				Message: "Invalid local gateway response payload.",
			}
		}
		return result, nil
	}
	return decoded, nil
}

func mapLocalGatewayErrorStatus(upstreamStatus int, code string) int {
	if upstreamStatus == http.StatusGatewayTimeout {
		return http.StatusGatewayTimeout
	}
	switch code {
	case "EXTGW_INVALID_REQUEST", "EXTGW_INVALID_PORT", "EXTGW_INVALID_RUNTIME",
		"INVALID_REQUEST", "INVALID_INPUT", "INVALID_TARGET", "ENGINE_UNKNOWN", "MODEL_UNKNOWN", "ACTION_UNSUPPORTED",
		"LOCAL_BENCHMARK_INVALID", "HUB_SEARCH_INVALID",
		"INVALID_CUSTOM_MODEL_ID", "INVALID_REPO_ID", "INVALID_CATEGORY", "INVALID_SOURCE",
		"INVALID_LOCAL_PATH", "LOCAL_PATH_NOT_FOUND", "NO_WEIGHT_FILES", "SYMLINK_FORBIDDEN",
		"INVALID_ENDPOINT", "REDIRECT_BLOCKED",
		"AUTOREVIEW_NON_LOOPBACK_ENDPOINT", "AUTOREVIEW_INVALID", "ORG_POLICY_INVALID":
		return http.StatusBadRequest
	case "PAYLOAD_TOO_LARGE":
		return http.StatusRequestEntityTooLarge
	case "POLICY_LOCKED", "AUTOREVIEW_POLICY_LOCKED":
		return http.StatusForbidden
	case "HUB_SEARCH_RATE_LIMITED", "IDEMPOTENCY_STORE_FULL":
		return http.StatusTooManyRequests
	case "PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL", "EXTGW_UNSUPPORTED_PROTOCOL",
		"EXTGW_HERMES_IGNORE_USER_CONFIG", "EXTGW_AIRLOCK_PROXY_REQUIRED",
		"EXTGW_UPSTREAM_UNAVAILABLE", "LOCAL_COMPUTER_OFFLINE",
		"JOB_RUNNING", "EXTERNAL_ENGINE_UNMANAGED", "EXTERNAL_MODEL_UNMANAGED",
		"PLATFORM_UNSUPPORTED", "DISK_INSUFFICIENT", "ENGINE_NOT_INSTALLED",
		"ONNX_ENGINE_NOT_INSTALLED", "OCR_UNAVAILABLE", "OCR_MODEL_NOT_INSTALLED", "MODEL_FILES_MISSING",
		"MANAGER_UNAVAILABLE", "PYTHON_NOT_FOUND",
		"BUILTIN_MODEL_PROTECTED", "CUSTOM_MODEL_EXISTS", "CUSTOM_REGISTRY_FULL",
		"CUSTOM_REGISTRY_TOO_LARGE", "CUSTOM_MODEL_CONFLICT",
		"LOCAL_BENCHMARK_ALREADY_RUNNING", "LOCAL_BENCHMARK_MODEL_NOT_LOADED",
		"LOCAL_BENCHMARK_MEMORY_PRESSURE", "LOCAL_BENCHMARK_NOT_RUNNING",
		"HUB_SEARCH_AIRGAP_BLOCKED", "AIRGAP_BLOCKED":
		return http.StatusConflict
	case "LOCAL_MEDIA_TIMEOUT", "LOCAL_AI_CONTROL_TIMEOUT", "HUB_SEARCH_TIMEOUT":
		return http.StatusGatewayTimeout
	case "LOCAL_MEDIA_NOT_INSTALLED", "LOCAL_AI_CONTROL_UNSUPPORTED", "LOCAL_AI_CONTROL_SERVICE_UNAVAILABLE", "SERVICE_UNAVAILABLE":
		return http.StatusServiceUnavailable
	}
	if upstreamStatus == http.StatusTooManyRequests {
		return http.StatusTooManyRequests
	}
	if upstreamStatus == http.StatusForbidden {
		return http.StatusForbidden
	}
	if upstreamStatus == http.StatusConflict {
		return http.StatusConflict
	}
	if upstreamStatus == http.StatusGatewayTimeout {
		return http.StatusGatewayTimeout
	}
	if upstreamStatus == http.StatusServiceUnavailable {
		return http.StatusServiceUnavailable
	}
	if upstreamStatus >= 400 && upstreamStatus < 500 {
		return http.StatusBadRequest
	}
	return http.StatusBadGateway
}

func isUnsupportedLocalGatewayDaemonError(err *localGatewayUpstreamError) bool {
	if err == nil {
		return false
	}
	if err.Code == "LOCAL_AI_CONTROL_UNSUPPORTED" {
		return true
	}
	return strings.Contains(strings.ToLower(err.Message), "unsupported local_ai_control action")
}

func (a *App) writeLocalGatewayError(c *gin.Context, err error) {
	var upErr *localGatewayUpstreamError
	if errors.As(err, &upErr) {
		a.writeError(c, upErr.Status, upErr.Code, upErr.Message)
		return
	}
	a.internalError(c, "local gateway control", err)
}

func (a *App) getLocalComputerLocalGateway(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, map[string]any{
			"computer_id":     computer.ComputerID,
			"viewer_is_owner": true,
			"online":          false,
		})
		return
	}
	var payload map[string]any
	if strings.EqualFold(strings.TrimSpace(c.Query("force")), "true") {
		payload = map[string]any{"force": true}
	}
	status, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_gateway_status", payload)
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, map[string]any{
				"computer_id":     computer.ComputerID,
				"viewer_is_owner": true,
				"online":          true,
				"supported":       false,
			})
			return
		}
		a.writeLocalGatewayError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, map[string]any{
		"computer_id":     computer.ComputerID,
		"viewer_is_owner": true,
		"online":          true,
		"supported":       true,
		"status":          status,
	})
}

func (a *App) listLocalComputerLocalGatewayModels(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeError(c, http.StatusConflict, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline.")
		return
	}
	result, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_gateway_models", nil)
	if err != nil {
		a.writeLocalGatewayError(c, err)
		return
	}
	if result == nil {
		a.writeError(c, http.StatusBadGateway, "BAD_GATEWAY", "Invalid local gateway response payload.")
		return
	}
	result["computer_id"] = computer.ComputerID
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, result)
}

func (a *App) takeoverLocalComputerLocalGateway(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeError(c, http.StatusConflict, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline.")
		return
	}
	var req httpapi.LocalGatewayTakeoverRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		raw, readErr := io.ReadAll(io.LimitReader(c.Request.Body, 64<<10))
		if readErr != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_ARGUMENT", "Could not read takeover request body.")
			return
		}
		if len(bytes.TrimSpace(raw)) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&req); err != nil {
				a.writeError(c, http.StatusBadRequest, "INVALID_ARGUMENT", "Invalid local gateway takeover payload.")
				return
			}
		}
	}
	payload := map[string]any{}
	if req.Runtimes != nil {
		runtimes := make([]string, 0, len(*req.Runtimes))
		for _, rt := range *req.Runtimes {
			runtimes = append(runtimes, string(rt))
		}
		payload["runtimes"] = runtimes
	}
	if req.Port != nil {
		payload["port"] = *req.Port
	}
	if req.FallbackPolicy != nil {
		payload["fallback_policy"] = string(*req.FallbackPolicy)
	}
	if req.DefaultModelId != nil {
		payload["default_model_id"] = *req.DefaultModelId
	}
	if req.SetPiDefault != nil {
		payload["set_pi_default"] = *req.SetPiDefault
	}
	status, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_gateway_takeover", payload)
	if err != nil {
		a.writeLocalGatewayError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, map[string]any{
		"computer_id":     computer.ComputerID,
		"viewer_is_owner": true,
		"online":          true,
		"supported":       true,
		"status":          status,
	})
}

func (a *App) restoreLocalComputerLocalGateway(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeError(c, http.StatusConflict, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline.")
		return
	}
	status, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_gateway_restore", nil)
	if err != nil {
		a.writeLocalGatewayError(c, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, map[string]any{
		"computer_id":     computer.ComputerID,
		"viewer_is_owner": true,
		"online":          true,
		"supported":       true,
		"status":          status,
	})
}
