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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	localHealthMaxBodyBytes     = 64 << 10
	localHealthMaxResponseBytes = 4 << 20
	localHealthReadTimeout      = 12 * time.Second
	localHealthMutationTimeout  = 35 * time.Second
)

func (a *App) newLocalHealthOrchestrator() *localhealth.Orchestrator {
	return localhealth.NewOrchestrator(
		a.localHealthDaemonClient(),
		appLocalHealthRouteStore{app: a},
		appLocalHealthAgentStore{app: a},
		appLocalHealthBroadcaster{app: a},
	)
}

func (a *App) localHealth() *localhealth.Orchestrator {
	if a.localHealthOrchestrator != nil {
		return a.localHealthOrchestrator
	}
	a.localHealthDefaultOnce.Do(func() {
		a.localHealthDefault = a.newLocalHealthOrchestrator()
	})
	return a.localHealthDefault
}

func (a *App) localHealthDaemonClient() localhealth.DaemonControlClient {
	return appLocalHealthDaemonClient{app: a}
}

func (a *App) getTenantLocalHealthSummary(c *gin.Context) {
	tenantID := strings.TrimSpace(c.Param("tenantId"))
	actorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	viewer := localhealth.ViewerContext{
		AccountID: currentPrincipal(c).Session.AccountID,
		ActorID:   actorID,
		TenantID:  tenantID,
	}
	resp, err := a.localHealth().GetTenantSummary(c.Request.Context(), viewer)
	if err != nil {
		a.writeLocalHealthError(c, "get tenant local health summary", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) getLocalHealthOverview(c *gin.Context) {
	tenantID := strings.TrimSpace(c.Param("tenantId"))
	computerID := strings.TrimSpace(c.Param("computerId"))
	viewer, computer, ok := a.resolveLocalHealthComputer(c, tenantID, computerID, false)
	if !ok {
		return
	}
	resp, err := a.localHealth().GetOverview(c.Request.Context(), viewer, computer)
	if err != nil {
		a.writeLocalHealthError(c, "get local health overview", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) runLocalHealthCheckup(c *gin.Context) {
	tenantID := strings.TrimSpace(c.Param("tenantId"))
	computerID := strings.TrimSpace(c.Param("computerId"))
	viewer, computer, ok := a.resolveLocalHealthComputer(c, tenantID, computerID, true)
	if !ok {
		return
	}
	var req httpapi.RunLocalHealthCheckupRequest
	if !a.decodeOptionalLocalHealthJSON(c, &req) {
		return
	}
	resp, err := a.localHealth().RunCheckup(c.Request.Context(), viewer, computer, req)
	if err != nil {
		a.writeLocalHealthError(c, "run local health checkup", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) applyLocalHealthTuning(c *gin.Context) {
	tenantID := strings.TrimSpace(c.Param("tenantId"))
	computerID := strings.TrimSpace(c.Param("computerId"))
	viewer, computer, ok := a.resolveLocalHealthComputer(c, tenantID, computerID, true)
	if !ok {
		return
	}
	var req httpapi.ApplyLocalHealthTuningRequest
	if !a.decodeRequiredLocalHealthJSON(c, &req) {
		return
	}
	resp, err := a.localHealth().Apply(c.Request.Context(), viewer, computer, req)
	if err != nil {
		a.writeLocalHealthError(c, "apply local health tuning", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) rollbackLocalHealthTuning(c *gin.Context) {
	tenantID := strings.TrimSpace(c.Param("tenantId"))
	computerID := strings.TrimSpace(c.Param("computerId"))
	viewer, computer, ok := a.resolveLocalHealthComputer(c, tenantID, computerID, true)
	if !ok {
		return
	}
	var req httpapi.RollbackLocalHealthTuningRequest
	if !a.decodeRequiredLocalHealthJSON(c, &req) {
		return
	}
	resp, err := a.localHealth().Rollback(c.Request.Context(), viewer, computer, req)
	if err != nil {
		a.writeLocalHealthError(c, "rollback local health tuning", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) dismissLocalHealthFinding(c *gin.Context) {
	tenantID := strings.TrimSpace(c.Param("tenantId"))
	computerID := strings.TrimSpace(c.Param("computerId"))
	viewer, computer, ok := a.resolveLocalHealthComputer(c, tenantID, computerID, true)
	if !ok {
		return
	}
	var req httpapi.DismissLocalHealthFindingRequest
	if !a.decodeRequiredLocalHealthJSON(c, &req) {
		return
	}
	resp, err := a.localHealth().Dismiss(c.Request.Context(), viewer, computer, req)
	if err != nil {
		a.writeLocalHealthError(c, "dismiss local health finding", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) updateLocalHealthPolicy(c *gin.Context) {
	tenantID := strings.TrimSpace(c.Param("tenantId"))
	computerID := strings.TrimSpace(c.Param("computerId"))
	viewer, computer, ok := a.resolveLocalHealthComputer(c, tenantID, computerID, true)
	if !ok {
		return
	}
	var req httpapi.LocalHealthPolicyPatch
	if !a.decodeRequiredLocalHealthJSON(c, &req) {
		return
	}
	resp, err := a.localHealth().UpdatePolicy(c.Request.Context(), viewer, computer, req)
	if err != nil {
		a.writeLocalHealthError(c, "update local health policy", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) resolveLocalHealthComputer(
	c *gin.Context,
	tenantID, computerID string,
	requireOwner bool,
) (localhealth.ViewerContext, localhealth.ComputerInfo, bool) {
	if !isSafeLocalAiPathSegment(computerID) {
		a.writeLocalHealthStatusError(c, http.StatusBadRequest, "INVALID_REQUEST", "computerId is required")
		return localhealth.ViewerContext{}, localhealth.ComputerInfo{}, false
	}
	actorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return localhealth.ViewerContext{}, localhealth.ComputerInfo{}, false
	}
	viewer := localhealth.ViewerContext{
		AccountID: currentPrincipal(c).Session.AccountID,
		ActorID:   actorID,
		TenantID:  tenantID,
	}
	computer, err := lookupLocalAiComputer(c.Request.Context(), a, computerID)
	switch {
	case errors.Is(err, errLocalAiComputersUnavailable):
		a.writeLocalHealthStatusError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTERS_UNAVAILABLE", "Local Computers are unavailable")
		return localhealth.ViewerContext{}, localhealth.ComputerInfo{}, false
	case isMissingLocalHealthComputer(computer, tenantID, err):
		a.writeLocalHealthStatusError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return localhealth.ViewerContext{}, localhealth.ComputerInfo{}, false
	case err != nil:
		a.internalError(c, "read local computer", err)
		return localhealth.ViewerContext{}, localhealth.ComputerInfo{}, false
	}
	if requireOwner && computer.Owner.OwnerActorID != actorID {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Only the Computer's owner can modify local health tuning")
		return localhealth.ViewerContext{}, localhealth.ComputerInfo{}, false
	}
	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())
	info := localhealth.ComputerInfo{
		ComputerID:    computer.ComputerID,
		DisplayName:   computer.DisplayName,
		TenantID:      computer.Owner.TenantID,
		OwnerActorID:  computer.Owner.OwnerActorID,
		Online:        online,
		FallbackCloud: deriveFallbackCloudFromDiagnostics(computer.RuntimeDiagnostics),
	}
	return viewer, info, true
}

func (a *App) decodeRequiredLocalHealthJSON(c *gin.Context, target any) bool {
	if c.Request.Body == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body is required")
		return false
	}
	err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, localHealthMaxBodyBytes),
		target,
		"request body must contain one JSON object",
	)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeLocalHealthStatusError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "request body exceeds maximum allowed size")
			return false
		}
		a.writeLocalHealthStatusError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body is invalid JSON")
		return false
	}
	return true
}

func (a *App) decodeOptionalLocalHealthJSON(c *gin.Context, target any) bool {
	if c.Request.Body == nil {
		return true
	}
	raw, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, localHealthMaxBodyBytes))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeLocalHealthStatusError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "request body exceeds maximum allowed size")
			return false
		}
		a.writeLocalHealthStatusError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body is invalid")
		return false
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return true
	}
	if err := decodeStrictJSON(bytes.NewReader(raw), target, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body is invalid JSON")
		return false
	}
	return true
}

func (a *App) writeLocalHealthError(c *gin.Context, action string, err error) {
	reqID := localHealthRequestID(c)
	var applyConflict *localhealth.ApplyConflictError
	if errors.As(err, &applyConflict) {
		drifted := applyConflict.DriftedKeys
		if drifted == nil {
			drifted = []string{}
		}
		retryable := applyConflict.Retryable
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusConflict, httpapi.LocalHealthApplyConflictErrorResponse{
			Error: httpapi.LocalHealthApplyConflictError{
				Code:        applyConflict.Code,
				Message:     applyConflict.Message,
				DriftedKeys: &drifted,
				Retryable:   &retryable,
				RequestId:   reqID,
			},
		})
		return
	}
	var rollbackConflict *localhealth.RollbackConflictError
	if errors.As(err, &rollbackConflict) {
		drifted := rollbackConflict.DriftedKeys
		if drifted == nil {
			drifted = []string{}
		}
		retryable := rollbackConflict.Retryable
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusConflict, httpapi.LocalHealthRollbackConflictErrorResponse{
			Error: httpapi.LocalHealthRollbackConflictError{
				Code:        rollbackConflict.Code,
				Message:     rollbackConflict.Message,
				DriftedKeys: drifted,
				Retryable:   &retryable,
				RequestId:   reqID,
			},
		})
		return
	}
	switch {
	case errors.Is(err, localhealth.ErrForbidden):
		a.writeLocalHealthStatusError(c, http.StatusForbidden, "FORBIDDEN", "Only the Computer's owner can modify local health tuning")
	case errors.Is(err, localhealth.ErrComputerOffline):
		a.writeLocalHealthStatusError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Local Computer is offline")
	case errors.Is(err, localhealth.ErrInvalidRequest):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, localhealth.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", err.Error())
	case errors.Is(err, localhealth.ErrUnsupported):
		a.writeError(c, http.StatusConflict, "LOCAL_HEALTH_UNSUPPORTED", err.Error())
	default:
		var dcErr *localhealth.DaemonControlError
		if errors.As(err, &dcErr) {
			a.writeDaemonControlError(c, dcErr)
			return
		}
		a.internalError(c, action, err)
	}
}

func (a *App) writeDaemonControlError(c *gin.Context, dcErr *localhealth.DaemonControlError) {
	if dcErr.Unsupported {
		a.writeError(c, http.StatusConflict, "LOCAL_HEALTH_UNSUPPORTED", dcErr.Error())
		return
	}
	if dcErr.Offline {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", dcErr.Error())
		return
	}
	code := strings.ToUpper(strings.TrimSpace(dcErr.Code))
	switch dcErr.Status {
	case http.StatusBadRequest:
		if code == "" {
			code = "INVALID_REQUEST"
		}
		a.writeError(c, http.StatusBadRequest, code, dcErr.Error())
	case http.StatusNotFound:
		if code == "" {
			code = "NOT_FOUND"
		}
		a.writeError(c, http.StatusNotFound, code, dcErr.Error())
	case http.StatusConflict:
		if code == "" {
			code = "CONFLICT"
		}
		a.writeError(c, http.StatusConflict, code, dcErr.Error())
	case http.StatusServiceUnavailable:
		if code == "" {
			code = "SERVICE_UNAVAILABLE"
		}
		a.writeError(c, http.StatusServiceUnavailable, code, dcErr.Error())
	case http.StatusGatewayTimeout:
		if code == "" {
			code = "LOCAL_AI_CONTROL_TIMEOUT"
		}
		a.writeRetryableError(c, http.StatusGatewayTimeout, code, dcErr.Error())
	default:
		if code == "" {
			code = "BAD_GATEWAY"
		}
		a.writeError(c, http.StatusBadGateway, code, dcErr.Error())
	}
}

func (a *App) writeLocalHealthStatusError(c *gin.Context, status int, code, message string) {
	a.writeError(c, status, code, message)
}

func isMissingLocalHealthComputer(computer agentruntimestate.LocalComputer, tenantID string, err error) bool {
	if errors.Is(err, agentruntimestate.ErrNotFound) || errors.Is(err, agentruntimestate.ErrInvalid) {
		return true
	}
	return err == nil && (computer.Status == "removed" || computer.Owner.TenantID != tenantID)
}

func localHealthRequestID(c *gin.Context) string {
	if raw, ok := c.Get("request_id"); ok {
		if id, ok := raw.(string); ok && strings.TrimSpace(id) != "" {
			return id
		}
	}
	return "req_local_health"
}

// appLocalHealthDaemonClient forwards local_health_* control actions through Node Services.
type appLocalHealthDaemonClient struct {
	app *App
}

func (c appLocalHealthDaemonClient) Dispatch(
	ctx context.Context,
	computer localhealth.ComputerInfo,
	action string,
	payload map[string]any,
) (map[string]any, error) {
	baseURL := strings.TrimRight(strings.TrimSpace(c.app.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(c.app.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		return nil, &localhealth.DaemonControlError{
			Status:  http.StatusServiceUnavailable,
			Code:    "LOCAL_AI_CONTROL_SERVICE_UNAVAILABLE",
			Message: "node services is not configured",
			Offline: true,
		}
	}
	upstreamPath := fmt.Sprintf(
		"/v1/tenants/%s/owners/%s/local-computers/%s/local-ai-control",
		url.PathEscape(computer.TenantID),
		url.PathEscape(computer.OwnerActorID),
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
	timeout := localHealthTimeoutForAction(action)
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	endpointURL := baseURL + upstreamPath
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpointURL, bytes.NewReader(encoded))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := newLocalAiHTTPClient(timeout).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		rawErr, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return nil, parseNodeServicesDaemonControlError(resp.StatusCode, rawErr)
	}

	decoded, err := decodeLocalHealthJSONMap(resp.Body)
	if err != nil {
		return nil, err
	}
	return unwrapLocalHealthControlResponse(decoded), nil
}

func decodeLocalHealthJSONMap(body io.Reader) (map[string]any, error) {
	var decoded map[string]any
	limited := io.LimitReader(body, localHealthMaxResponseBytes)
	if err := json.NewDecoder(limited).Decode(&decoded); err != nil {
		return nil, err
	}
	return decoded, nil
}

func localHealthTimeoutForAction(action string) time.Duration {
	switch action {
	case "local_health_run_checkup",
		"local_health_prepare_apply",
		"local_health_apply_daemon",
		"local_health_finalize_snapshot",
		"local_health_rollback_daemon":
		return localHealthMutationTimeout
	default:
		return localHealthReadTimeout
	}
}

func parseNodeServicesDaemonControlError(status int, body []byte) *localhealth.DaemonControlError {
	var envelope struct {
		Error *struct {
			Code         string   `json:"code"`
			ConflictCode string   `json:"conflict_code"`
			Message      string   `json:"message"`
			DriftedKeys  []string `json:"drifted_keys"`
		} `json:"error"`
		Code         string   `json:"code"`
		ConflictCode string   `json:"conflict_code"`
		Message      string   `json:"message"`
		DriftedKeys  []string `json:"drifted_keys"`
	}
	_ = json.Unmarshal(body, &envelope)

	code := strings.TrimSpace(envelope.Code)
	if code == "" {
		code = strings.TrimSpace(envelope.ConflictCode)
	}
	msg := strings.TrimSpace(envelope.Message)
	drifted := envelope.DriftedKeys
	if envelope.Error != nil {
		if strings.TrimSpace(envelope.Error.Code) != "" {
			code = strings.TrimSpace(envelope.Error.Code)
		} else if strings.TrimSpace(envelope.Error.ConflictCode) != "" {
			code = strings.TrimSpace(envelope.Error.ConflictCode)
		}
		if strings.TrimSpace(envelope.Error.Message) != "" {
			msg = strings.TrimSpace(envelope.Error.Message)
		}
		if len(envelope.Error.DriftedKeys) > 0 {
			drifted = envelope.Error.DriftedKeys
		}
	}
	upperCode := strings.ToUpper(code)
	unsupported := upperCode == "LOCAL_AI_CONTROL_UNSUPPORTED" ||
		upperCode == "LOCAL_HEALTH_UNSUPPORTED" ||
		upperCode == "ACTION_UNSUPPORTED"
	offline := upperCode == "LOCAL_COMPUTER_OFFLINE" ||
		upperCode == "LOCAL_COMPUTER_UNAVAILABLE" ||
		upperCode == "LOCAL_AI_CONTROL_SERVICE_UNAVAILABLE"
	return &localhealth.DaemonControlError{
		Status:      status,
		Code:        upperCode,
		Message:     msg,
		Unsupported: unsupported,
		Offline:     offline,
		DriftedKeys: drifted,
	}
}

func unwrapLocalHealthControlResponse(decoded map[string]any) map[string]any {
	if decoded == nil {
		return map[string]any{}
	}
	current := decoded
	if inner, ok := decoded["result"].(map[string]any); ok {
		current = inner
	}
	if okVal, hasOK := current["ok"].(bool); hasOK {
		if okVal {
			if data, ok := current["data"].(map[string]any); ok {
				return data
			}
			return current
		}
		// Preserve conflict fields when Daemon returns ok: false with nested data or error.
		merged := map[string]any{"ok": false}
		if errMap, ok := current["error"].(map[string]any); ok {
			for k, v := range errMap {
				merged[k] = v
			}
		} else if errStr, ok := current["error"].(string); ok && strings.TrimSpace(errStr) != "" {
			merged["message"] = errStr
		}
		if dataMap, ok := current["data"].(map[string]any); ok {
			for k, v := range dataMap {
				merged[k] = v
			}
		}
		for _, k := range []string{"conflict_code", "code", "drifted_keys", "message"} {
			if v, exists := current[k]; exists {
				merged[k] = v
			}
		}
		return merged
	}
	return current
}

// appLocalHealthRouteStore adapts agentregistry system model routes for localhealth.
type appLocalHealthRouteStore struct {
	app *App
}

func (s appLocalHealthRouteStore) ListSystemRoutes(
	ctx context.Context,
	accountID, tenantID string,
) ([]localhealth.SystemRouteRecord, error) {
	if s.app.agents == nil || accountID == "" || tenantID == "" {
		return []localhealth.SystemRouteRecord{}, nil
	}
	list, err := s.app.agents.ListSystemModelRoutes(ctx, accountID, tenantID)
	if err != nil {
		return nil, err
	}
	out := make([]localhealth.SystemRouteRecord, 0, len(list.Items))
	for _, item := range list.Items {
		out = append(out, systemRouteItemToRecord(item))
	}
	return out, nil
}

func (s appLocalHealthRouteStore) UpdateSystemRoute(
	ctx context.Context,
	accountID, tenantID string,
	route localhealth.SystemRouteRecord,
) (localhealth.SystemRouteRecord, error) {
	if s.app.agents == nil {
		return localhealth.SystemRouteRecord{}, errors.New("agent registry is unavailable")
	}
	req := httpapi.UpdateSystemModelRouteRequest{
		Mode: httpapi.SystemModelRouteMode(route.Mode),
	}
	if req.Mode == httpapi.SystemModelRouteModeCustom {
		cid := route.ComputerID
		rt := httpapi.LocalRuntimeType(route.LocalRuntimeType)
		req.ComputerId = &cid
		req.LocalRuntimeType = &rt
		if strings.TrimSpace(route.RuntimeModel) != "" {
			m := strings.TrimSpace(route.RuntimeModel)
			req.RuntimeModel = &m
		}
		if strings.TrimSpace(route.RuntimeReasoningEffort) != "" {
			effort := httpapi.SystemModelReasoningEffort(strings.TrimSpace(route.RuntimeReasoningEffort))
			req.RuntimeReasoningEffort = &effort
		}
		if route.RuntimeTemperature != nil {
			temp := *route.RuntimeTemperature
			req.RuntimeTemperature = &temp
		}
	}
	updated, err := s.app.agents.UpdateSystemModelRoute(
		ctx,
		accountID,
		tenantID,
		httpapi.SystemWorkloadKind(route.WorkloadKind),
		req,
	)
	if err != nil {
		return localhealth.SystemRouteRecord{}, err
	}
	return systemRouteItemToRecord(updated), nil
}

func systemRouteItemToRecord(item httpapi.SystemModelRouteItem) localhealth.SystemRouteRecord {
	rec := localhealth.SystemRouteRecord{
		WorkloadKind: string(item.WorkloadKind),
		Mode:         string(item.Mode),
	}
	if item.UpdatedAt != nil && !item.UpdatedAt.IsZero() {
		rec.UpdatedAt = item.UpdatedAt.UTC().Format(time.RFC3339)
	}
	if item.Configured != nil {
		rec.ComputerID = item.Configured.ComputerId
		rec.LocalRuntimeType = string(item.Configured.LocalRuntimeType)
		if item.Configured.RuntimeModel != nil {
			rec.RuntimeModel = *item.Configured.RuntimeModel
		}
		if item.Configured.RuntimeReasoningEffort != nil {
			rec.RuntimeReasoningEffort = string(*item.Configured.RuntimeReasoningEffort)
		}
		if item.Configured.RuntimeTemperature != nil {
			temp := *item.Configured.RuntimeTemperature
			rec.RuntimeTemperature = &temp
		}
	} else if item.Effective != nil {
		rec.ComputerID = item.Effective.ComputerId
		rec.LocalRuntimeType = string(item.Effective.LocalRuntimeType)
		if item.Effective.RuntimeModel != nil {
			rec.RuntimeModel = *item.Effective.RuntimeModel
		}
		if item.Effective.RuntimeReasoningEffort != nil {
			rec.RuntimeReasoningEffort = string(*item.Effective.RuntimeReasoningEffort)
		}
		if item.Effective.RuntimeTemperature != nil {
			temp := *item.Effective.RuntimeTemperature
			rec.RuntimeTemperature = &temp
		}
	}
	return rec
}

// appLocalHealthAgentStore adapts agentregistry computer/agent operations for localhealth.
type appLocalHealthAgentStore struct {
	app *App
}

func (s appLocalHealthAgentStore) ListOwnedComputers(
	ctx context.Context,
	tenantID, ownerActorID string,
) ([]localhealth.ComputerInfo, error) {
	if s.app.agents == nil || tenantID == "" || ownerActorID == "" {
		return []localhealth.ComputerInfo{}, nil
	}
	items, err := s.app.agents.ListOwnedLocalComputers(ctx, tenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	out := make([]localhealth.ComputerInfo, 0, len(items))
	for _, c := range items {
		out = append(out, localhealth.ComputerInfo{
			ComputerID:    c.ComputerId,
			DisplayName:   c.DisplayName,
			TenantID:      tenantID,
			OwnerActorID:  ownerActorID,
			Online:        c.Status == httpapi.LocalComputerStatusOnline,
			FallbackCloud: deriveFallbackCloudFromAPIRuntimes(c.Runtimes),
		})
	}
	return out, nil
}

func (s appLocalHealthAgentStore) ListComputerAgents(
	ctx context.Context,
	tenantID, ownerActorID, computerID string,
) ([]localhealth.ComputerAgentRecord, error) {
	if s.app.agents == nil || tenantID == "" || ownerActorID == "" || computerID == "" {
		return []localhealth.ComputerAgentRecord{}, nil
	}
	items, err := s.app.agents.ListComputerAgentsForHealth(ctx, tenantID, ownerActorID, computerID)
	if err != nil {
		return nil, err
	}
	out := make([]localhealth.ComputerAgentRecord, 0, len(items))
	for _, item := range items {
		rec := localhealth.ComputerAgentRecord{
			AgentID:                item.AgentID,
			ActorID:                item.ActorID,
			Name:                   item.Name,
			RuntimeType:            item.RuntimeType,
			RuntimeModel:           item.RuntimeModel,
			RuntimeReasoningEffort: item.RuntimeReasoningEffort,
			ConfigurationRevision:  item.ConfigurationRevision,
			Busy:                   item.Busy,
		}
		if item.PendingSwitch != nil {
			rec.PendingRuntimeType = item.PendingSwitch.RuntimeType
			rec.PendingRuntimeModel = item.PendingSwitch.Model
			rec.PendingReasoningEffort = item.PendingSwitch.ReasoningEffort
		}
		out = append(out, rec)
	}
	return out, nil
}

func (s appLocalHealthAgentStore) UpdateComputerAgentRuntime(
	ctx context.Context,
	tenantID, ownerActorID, computerID string,
	update localhealth.AgentRuntimeUpdate,
) (bool, error) {
	if s.app.agents == nil {
		return false, errors.New("agent registry is unavailable")
	}
	return s.app.agents.UpdateComputerAgentRuntimeForHealth(
		ctx,
		tenantID,
		ownerActorID,
		computerID,
		update.AgentID,
		update.RuntimeType,
		update.RuntimeModel,
		update.RuntimeReasoningEffort,
	)
}

// appLocalHealthBroadcaster publishes local-models invalidation events over SSE.
type appLocalHealthBroadcaster struct {
	app *App
}

func (b appLocalHealthBroadcaster) BroadcastLocalModelsRefresh(_ context.Context, tenantID, computerID string) {
	if b.app.broker == nil || tenantID == "" || computerID == "" {
		return
	}
	b.app.broker.Publish(realtime.Event{
		Topic:      realtime.TenantTopic(tenantID),
		Kind:       realtime.InvalidationKindPrefix + realtime.InvalidateLocalModels,
		ResourceID: computerID,
	})
}

func deriveFallbackCloudFromAPIRuntimes(runtimes []httpapi.LocalComputerRuntime) *localhealth.FallbackCloudRoute {
	for _, rt := range runtimes {
		if rt.Status != httpapi.LocalRuntimeDiagnosticStatusReady {
			continue
		}
		if rt.Type == httpapi.LocalRuntimeTypePi {
			continue
		}
		model := ""
		if len(rt.Models) > 0 {
			model = rt.Models[0].Id
		}
		return &localhealth.FallbackCloudRoute{
			Available:    true,
			RuntimeType:  string(rt.Type),
			RuntimeModel: model,
		}
	}
	return &localhealth.FallbackCloudRoute{Available: false}
}

func deriveFallbackCloudFromDiagnostics(raw json.RawMessage) *localhealth.FallbackCloudRoute {
	if len(raw) == 0 {
		return &localhealth.FallbackCloudRoute{Available: false}
	}
	var diags []struct {
		Type   string `json:"type"`
		Status string `json:"status"`
		Models []struct {
			ID        string `json:"id"`
			IsDefault bool   `json:"is_default"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &diags); err != nil {
		return &localhealth.FallbackCloudRoute{Available: false}
	}
	for _, d := range diags {
		if d.Status != "ready" || d.Type == "" || d.Type == "pi" {
			continue
		}
		model := ""
		for _, m := range d.Models {
			if m.IsDefault && m.ID != "" {
				model = m.ID
				break
			}
			if model == "" && m.ID != "" {
				model = m.ID
			}
		}
		return &localhealth.FallbackCloudRoute{
			Available:    true,
			RuntimeType:  d.Type,
			RuntimeModel: model,
		}
	}
	return &localhealth.FallbackCloudRoute{Available: false}
}
