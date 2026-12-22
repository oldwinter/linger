package app

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) getLocalComputerPerfRollup(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	rawWindow := strings.ToLower(strings.TrimSpace(c.Query("window")))
	window := httpapi.LocalPerfRollupWindow7d
	windowDays := 7
	switch rawWindow {
	case "", "7d":
		// Keep default 7d window.
	case "30d":
		window = httpapi.LocalPerfRollupWindow30d
		windowDays = 30
	default:
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "window must be 7d or 30d")
		return
	}

	view := httpapi.LocalPerfRollupResponse{
		ComputerId: computer.ComputerID,
		Online:     online,
		Supported:  true,
		Window:     window,
		WindowDays: windowDays,
		Models:     []httpapi.LocalModelPerfRollup{},
	}
	if !online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}

	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_perf_rollup", map[string]any{
		"window":      string(window),
		"window_days": windowDays,
	})
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			view.Supported = false
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, view)
			return
		}
		if errors.As(err, &upErr) && upErr.Code == "LOCAL_COMPUTER_OFFLINE" {
			view.Online = false
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, view)
			return
		}
		// Degrade cleanly to empty supported rollup on transient upstream hiccups.
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, view)
		return
	}

	type rawPerfRollup struct {
		Window      string                         `json:"window"`
		WindowDays  int                            `json:"window_days"`
		GeneratedAt *httpapi.Timestamp             `json:"generated_at"`
		Models      []httpapi.LocalModelPerfRollup `json:"models"`
	}
	if decoded, convErr := convertJSON[rawPerfRollup](raw); convErr == nil {
		if decoded.Window == "30d" {
			view.Window = httpapi.LocalPerfRollupWindow30d
		}
		if decoded.WindowDays > 0 {
			view.WindowDays = decoded.WindowDays
		}
		view.GeneratedAt = decoded.GeneratedAt
		if decoded.Models != nil {
			view.Models = decoded.Models
		}
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func (a *App) startLocalComputerBenchmarkRun(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "This computer is offline.")
		return
	}

	var req httpapi.LocalBenchmarkStartRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid benchmark start payload.") {
		return
	}
	modelID := strings.TrimSpace(req.ModelId)
	if modelID == "" || len(modelID) > 160 {
		a.writeError(c, http.StatusBadRequest, "LOCAL_BENCHMARK_INVALID", "model_id is required.")
		return
	}
	payload := map[string]any{
		"model_id": modelID,
	}
	if req.EnduranceWindows != nil {
		if *req.EnduranceWindows < 1 || *req.EnduranceWindows > 5 {
			a.writeError(c, http.StatusBadRequest, "LOCAL_BENCHMARK_INVALID", "endurance_windows must be between 1 and 5.")
			return
		}
		payload["endurance_windows"] = *req.EnduranceWindows
	}
	if req.OptInSubmission != nil {
		payload["opt_in_submission"] = *req.OptInSubmission
	}

	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_benchmark_start", payload)
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			a.writeError(c, http.StatusConflict, "LOCAL_BENCHMARK_UNSUPPORTED", "Update LingerX on this computer to run the 4-axis local benchmark suite.")
			return
		}
		a.writeLocalGatewayError(c, err)
		return
	}

	status := projectLocalBenchmarkRunStatus(computer.ComputerID, true, true, raw)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, status)
}

func (a *App) getLocalComputerBenchmarkRun(c *gin.Context) {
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
		c.JSON(http.StatusOK, defaultIdleBenchmarkStatus(computer.ComputerID, false, true))
		return
	}

	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_benchmark_status", nil)
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, defaultIdleBenchmarkStatus(computer.ComputerID, true, false))
			return
		}
		if errors.As(err, &upErr) && upErr.Code == "LOCAL_COMPUTER_OFFLINE" {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, defaultIdleBenchmarkStatus(computer.ComputerID, false, true))
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, defaultIdleBenchmarkStatus(computer.ComputerID, true, true))
		return
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectLocalBenchmarkRunStatus(computer.ComputerID, true, true, raw))
}

func (a *App) cancelLocalComputerBenchmarkRun(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "This computer is offline.")
		return
	}

	var payload map[string]any
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		var req httpapi.LocalBenchmarkCancelRequest
		if !a.decodeLocalAiLabJSON(c, &req, "Invalid benchmark cancel payload.") {
			return
		}
		if req.RunId != nil && strings.TrimSpace(*req.RunId) != "" {
			payload = map[string]any{"run_id": strings.TrimSpace(*req.RunId)}
		}
	}

	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_benchmark_cancel", payload)
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			a.writeError(c, http.StatusConflict, "LOCAL_BENCHMARK_UNSUPPORTED", "Update LingerX on this computer to manage local benchmarks.")
			return
		}
		a.writeLocalGatewayError(c, err)
		return
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectLocalBenchmarkRunStatus(computer.ComputerID, true, true, raw))
}

func (a *App) searchLocalModelsHub(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}

	query := strings.TrimSpace(c.Query("q"))
	if len(query) > 200 {
		a.writeError(c, http.StatusBadRequest, "HUB_SEARCH_INVALID", "query must be at most 200 characters.")
		return
	}
	hub := strings.ToLower(strings.TrimSpace(c.Query("hub")))
	if hub == "" {
		hub = "all"
	}
	switch hub {
	case "all", "huggingface", "modelscope":
	default:
		a.writeError(c, http.StatusBadRequest, "HUB_SEARCH_INVALID", "hub must be all, huggingface, or modelscope.")
		return
	}
	format := strings.ToLower(strings.TrimSpace(c.Query("format")))
	if format == "" {
		format = "auto"
	}
	switch format {
	case "auto", "compatible", "gguf", "mlx", "omlx", "onnx", "sherpa-onnx", "all":
	default:
		a.writeError(c, http.StatusBadRequest, "HUB_SEARCH_INVALID", "format must be auto, compatible, gguf, mlx, omlx, onnx, sherpa-onnx, or all.")
		return
	}
	modality := strings.ToLower(strings.TrimSpace(c.Query("modality")))
	if modality == "" {
		modality = "all"
	}
	switch modality {
	case "all", "llm", "vlm", "embedding", "reranker", "asr", "tts", "ocr", "image", "video":
	default:
		a.writeError(c, http.StatusBadRequest, "HUB_SEARCH_INVALID", "modality must be all, llm, vlm, embedding, reranker, asr, tts, ocr, image, or video.")
		return
	}
	limit := 20
	if rawLimit := strings.TrimSpace(c.Query("limit")); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed < 1 || parsed > 50 {
			a.writeError(c, http.StatusBadRequest, "HUB_SEARCH_INVALID", "limit must be an integer between 1 and 50.")
			return
		}
		limit = parsed
	}

	if !online {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, emptyHubSearchResponse(computer.ComputerID, false, true, query, hub, format, modality))
		return
	}

	raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "local_models_hub_search", map[string]any{
		"query":    query,
		"hub":      hub,
		"format":   format,
		"modality": modality,
		"limit":    limit,
	})
	if err != nil {
		var upErr *localGatewayUpstreamError
		if errors.As(err, &upErr) && isUnsupportedLocalGatewayDaemonError(upErr) {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, emptyHubSearchResponse(computer.ComputerID, true, false, query, hub, format, modality))
			return
		}
		if errors.As(err, &upErr) && upErr.Code == "LOCAL_COMPUTER_OFFLINE" {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, emptyHubSearchResponse(computer.ComputerID, false, true, query, hub, format, modality))
			return
		}
		a.writeLocalGatewayError(c, err)
		return
	}

	resp := projectLocalModelsHubSearchResponse(computer.ComputerID, query, hub, format, modality, raw)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func defaultIdleBenchmarkStatus(computerID string, online, supported bool) httpapi.LocalBenchmarkRunStatus {
	return httpapi.LocalBenchmarkRunStatus{
		ComputerId:  computerID,
		Online:      online,
		Supported:   supported,
		State:       httpapi.LocalBenchmarkRunStateIdle,
		Phase:       httpapi.LocalBenchmarkRunPhaseIdle,
		ProgressPct: 0,
	}
}

func projectLocalBenchmarkRunStatus(computerID string, online, supported bool, raw map[string]any) httpapi.LocalBenchmarkRunStatus {
	out := defaultIdleBenchmarkStatus(computerID, online, supported)
	if raw == nil {
		return out
	}
	if converted, err := convertJSON[httpapi.LocalBenchmarkRunStatus](raw); err == nil {
		converted.ComputerId = computerID
		converted.Online = online
		converted.Supported = supported
		if converted.State == "" {
			converted.State = httpapi.LocalBenchmarkRunStateIdle
		}
		if converted.Phase == "" {
			converted.Phase = httpapi.LocalBenchmarkRunPhaseIdle
		}
		return converted
	}
	return out
}

func emptyHubSearchResponse(computerID string, online, supported bool, query, hub, format, modality string) httpapi.LocalModelsHubSearchResponse {
	modVal := httpapi.LocalModelsHubSearchResponseModality(modality)
	return httpapi.LocalModelsHubSearchResponse{
		ComputerId:       computerID,
		Online:           online,
		Supported:        supported,
		Query:            query,
		Hub:              httpapi.LocalModelsHubSearchResponseHub(hub),
		Format:           httpapi.LocalModelsHubSearchResponseFormat(format),
		Modality:         &modVal,
		Platform:         "",
		Arch:             "",
		SupportedFormats: []string{},
		Results:          []httpapi.HubSearchResult{},
		Warnings:         []httpapi.HubSearchWarning{},
	}
}

func projectLocalModelsHubSearchResponse(computerID, query, hub, format, modality string, raw map[string]any) httpapi.LocalModelsHubSearchResponse {
	out := emptyHubSearchResponse(computerID, true, true, query, hub, format, modality)
	if raw == nil {
		return out
	}
	if converted, err := convertJSON[httpapi.LocalModelsHubSearchResponse](raw); err == nil {
		converted.ComputerId = computerID
		converted.Online = true
		converted.Supported = true
		if converted.Hub == "" {
			converted.Hub = httpapi.LocalModelsHubSearchResponseHub(hub)
		}
		if converted.Format == "" {
			converted.Format = httpapi.LocalModelsHubSearchResponseFormat(format)
		}
		if converted.Modality == nil || *converted.Modality == "" {
			modVal := httpapi.LocalModelsHubSearchResponseModality(modality)
			converted.Modality = &modVal
		}
		if converted.SupportedFormats == nil {
			converted.SupportedFormats = []string{}
		}
		if converted.Results == nil {
			converted.Results = []httpapi.HubSearchResult{}
		}
		if converted.Warnings == nil {
			converted.Warnings = []httpapi.HubSearchWarning{}
		}
		return converted
	}
	return out
}
