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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/benchmark"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
)

const (
	localAiProxyMaxBodyBytes = 12 << 20 // 12 MiB to cover 10-second base64 WAV clips.
	localAiControlTimeout    = 12 * time.Second
	localAiProxyTimeout      = 120 * time.Second
)

func (a *App) localBenchmarkHandler() *benchmark.Handler {
	if a.benchmarkHandler != nil {
		return a.benchmarkHandler
	}
	return benchmark.NewHandler(benchmark.NewService(benchmark.NewMemoryRepository()))
}

func (a *App) localAiLabService() *localailab.Service {
	if a.localAiLab != nil {
		return a.localAiLab
	}
	return localailab.NewService(nil)
}

func (a *App) submitLocalBenchmark(c *gin.Context) {
	a.localBenchmarkHandler().HandleSubmit(c)
}

func (a *App) getLocalBenchmarkLeaderboard(c *gin.Context) {
	a.localBenchmarkHandler().HandleLeaderboard(c)
}

func (a *App) getLocalBenchmarkRecommendations(c *gin.Context) {
	a.localBenchmarkHandler().HandleRecommendations(c)
}

func (a *App) getLocalComputerComputeMesh(c *gin.Context) {
	computerID := strings.TrimSpace(c.Param("computerId"))
	if computerID == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "computerId is required")
		return
	}
	cfg, err := a.localAiLabService().GetComputeMeshConfig(c.Request.Context(), computerID)
	if err != nil {
		a.internalError(c, "read compute mesh config", err)
		return
	}

	if computer, ok := a.resolveOwnedLocalComputer(c, "", computerID); ok {
		if result, liveErr := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "mesh_status", nil); liveErr == nil {
			c.Header("Cache-Control", "no-store")
			c.JSON(http.StatusOK, result)
			return
		}
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, map[string]any{
		"computer_id": computerID,
		"peers":       []any{},
		"game_mode": map[string]any{
			"enabled":       cfg.GameModeEnabled,
			"state":         gameModeStateForEnabled(cfg.GameModeEnabled),
			"active_action": "none",
		},
		"is_local_fallback": true,
		"online":            false,
		"supported":         true,
	})
}

func (a *App) setLocalComputerComputeMeshGameMode(c *gin.Context) {
	computerID := strings.TrimSpace(c.Param("computerId"))
	if computerID == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "computerId is required")
		return
	}
	var req struct {
		Enabled bool `json:"enabled"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid JSON payload")
		return
	}
	if _, err := a.localAiLabService().SetComputeMeshGameMode(c.Request.Context(), computerID, req.Enabled); err != nil {
		a.internalError(c, "save compute mesh game mode", err)
		return
	}
	if computer, ok := a.resolveOwnedLocalComputer(c, "", computerID); ok {
		if result, liveErr := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "set_game_mode", map[string]any{
			"enabled": req.Enabled,
		}); liveErr == nil {
			c.JSON(http.StatusOK, result)
			return
		}
	}
	c.JSON(http.StatusOK, map[string]any{
		"enabled":       req.Enabled,
		"state":         gameModeStateForEnabled(req.Enabled),
		"active_action": "none",
	})
}

func (a *App) getPrivacyRouterOverview(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), tenantID, computerID)
	if err != nil {
		a.internalError(c, "read privacy router config", err)
		return
	}

	overview := map[string]any{
		"computer_id":       computerID,
		"policy":            cfg.Policy,
		"glossary":          cfg.Glossary,
		"session_audit":     defaultSessionAudit(),
		"pending_decisions": []any{},
		"routing_policies":  cfg.RoutingPolicies,
		"savings":           defaultSavingsSnapshot(cfg.ReferenceModelID),
		"pricing_models":    defaultPricingModels(),
	}

	if computer, ok := a.resolveOwnedLocalComputer(c, tenantID, computerID); ok {
		if airlock, liveErr := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "airlock_status", nil); liveErr == nil {
			if audit, exists := airlock["session_audit"]; exists {
				overview["session_audit"] = audit
			}
			if pending, exists := airlock["pending_decisions"]; exists {
				overview["pending_decisions"] = pending
			}
		}
	}

	queryPath := "/internal/v1/hybrid-router/overview?reference_model_id=" + url.QueryEscape(cfg.ReferenceModelID)
	if routerSnap, liveErr := a.fetchNodeServicesJSON(c.Request.Context(), http.MethodGet, queryPath, nil, localAiControlTimeout); liveErr == nil {
		if savings, exists := routerSnap["savings"]; exists {
			overview["savings"] = savings
		}
		if models, exists := routerSnap["pricing_models"]; exists {
			overview["pricing_models"] = models
		}
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, overview)
}

func (a *App) updatePrivacyRouterPolicy(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	var patch struct {
		Mode                   *string  `json:"mode"`
		BlockCategories        []string `json:"block_categories"`
		MaxHighRiskBeforeBlock *int     `json:"max_high_risk_before_block"`
		LocalClassifierEnabled *bool    `json:"local_classifier_enabled"`
	}
	if err := c.ShouldBindJSON(&patch); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid policy JSON payload")
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), tenantID, computerID)
	if err != nil {
		a.internalError(c, "read privacy router config", err)
		return
	}
	if patch.Mode != nil && strings.TrimSpace(*patch.Mode) != "" {
		cfg.Policy.Mode = strings.TrimSpace(*patch.Mode)
	}
	if patch.BlockCategories != nil {
		cfg.Policy.BlockCategories = patch.BlockCategories
	}
	if patch.MaxHighRiskBeforeBlock != nil && *patch.MaxHighRiskBeforeBlock >= 0 {
		cfg.Policy.MaxHighRiskBeforeBlock = *patch.MaxHighRiskBeforeBlock
	}
	if patch.LocalClassifierEnabled != nil {
		cfg.Policy.LocalClassifierEnabled = *patch.LocalClassifierEnabled
	}
	saved, err := a.localAiLabService().SavePrivacyRouterConfig(c.Request.Context(), cfg)
	if err != nil {
		a.internalError(c, "save privacy router policy", err)
		return
	}
	if computer, ok := a.resolveOwnedLocalComputer(c, tenantID, computerID); ok {
		_, _ = a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "update_policy", map[string]any{
			"mode":                       saved.Policy.Mode,
			"block_categories":           saved.Policy.BlockCategories,
			"max_high_risk_before_block": saved.Policy.MaxHighRiskBeforeBlock,
			"local_classifier_enabled":   saved.Policy.LocalClassifierEnabled,
		})
	}
	c.JSON(http.StatusOK, saved.Policy)
}

func (a *App) updatePrivacyRouterGlossary(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	var req struct {
		Entries []localailab.GlossaryEntry `json:"entries"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid glossary JSON payload")
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), tenantID, computerID)
	if err != nil {
		a.internalError(c, "read privacy router config", err)
		return
	}
	if req.Entries == nil {
		cfg.Glossary = []localailab.GlossaryEntry{}
	} else {
		cfg.Glossary = req.Entries
	}
	saved, err := a.localAiLabService().SavePrivacyRouterConfig(c.Request.Context(), cfg)
	if err != nil {
		a.internalError(c, "save privacy router glossary", err)
		return
	}
	if computer, ok := a.resolveOwnedLocalComputer(c, tenantID, computerID); ok {
		_, _ = a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "update_glossary", map[string]any{
			"entries": saved.Glossary,
		})
	}
	c.JSON(http.StatusOK, saved.Glossary)
}

func (a *App) purgePrivacyRouterSessionVault(c *gin.Context) {
	tenantID, computerID, sessionID := c.Param("tenantId"), c.Param("computerId"), c.Param("sessionId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	if computer, ok := a.resolveOwnedLocalComputer(c, tenantID, computerID); ok {
		_, _ = a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "purge_vault", map[string]any{
			"session_id": sessionID,
		})
	}
	c.Status(http.StatusNoContent)
}

func (a *App) submitPrivacyRouterDecision(c *gin.Context) {
	tenantID, computerID, decisionID := c.Param("tenantId"), c.Param("computerId"), c.Param("decisionId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	var req struct {
		Choice string `json:"choice"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Choice) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "choice is required")
		return
	}
	if computer, ok := a.resolveOwnedLocalComputer(c, tenantID, computerID); ok {
		_, _ = a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "submit_decision", map[string]any{
			"decision_id": decisionID,
			"choice":      req.Choice,
		})
	}
	c.Status(http.StatusNoContent)
}

func (a *App) updateHybridRoutingPolicy(c *gin.Context) {
	tenantID, computerID, taskKind := c.Param("tenantId"), c.Param("computerId"), c.Param("taskKind")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	var patch map[string]any
	if err := c.ShouldBindJSON(&patch); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid routing policy patch")
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), tenantID, computerID)
	if err != nil {
		a.internalError(c, "read privacy router config", err)
		return
	}
	policy, ok := cfg.RoutingPolicies[taskKind]
	if !ok {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "unsupported taskKind")
		return
	}
	if tier, ok := patch["tier"].(string); ok && strings.TrimSpace(tier) != "" {
		policy.Tier = strings.TrimSpace(tier)
	}
	if budget, ok := patch["latencyBudgetMs"].(float64); ok && budget > 0 {
		policy.LatencyBudgetMs = int(budget)
	}
	if conf, ok := patch["minConfidence"].(float64); ok && conf >= 0 && conf <= 1 {
		policy.MinConfidence = conf
	}
	if errs, ok := patch["maxConsecutiveToolErrors"].(float64); ok && errs >= 0 {
		policy.MaxConsecutiveToolErrors = int(errs)
	}
	if retries, ok := patch["maxSchemaRetries"].(float64); ok && retries >= 0 {
		policy.MaxSchemaRetries = int(retries)
	}
	if reqAirlock, ok := patch["requirePrivacyAirlockOnCloud"].(bool); ok {
		policy.RequirePrivacyAirlockOnCloud = reqAirlock
	}
	cfg.RoutingPolicies[taskKind] = policy
	saved, err := a.localAiLabService().SavePrivacyRouterConfig(c.Request.Context(), cfg)
	if err != nil {
		a.internalError(c, "save hybrid routing policy", err)
		return
	}
	_, _ = a.fetchNodeServicesJSON(
		c.Request.Context(),
		http.MethodPatch,
		"/internal/v1/hybrid-router/routing/"+url.PathEscape(taskKind),
		patch,
		localAiControlTimeout,
	)
	c.JSON(http.StatusOK, saved.RoutingPolicies[taskKind])
}

func (a *App) setSavingsReferenceModel(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	var req struct {
		ModelID string `json:"model_id"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.ModelID) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "model_id is required")
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), tenantID, computerID)
	if err != nil {
		a.internalError(c, "read privacy router config", err)
		return
	}
	cfg.ReferenceModelID = strings.TrimSpace(req.ModelID)
	if _, err := a.localAiLabService().SavePrivacyRouterConfig(c.Request.Context(), cfg); err != nil {
		a.internalError(c, "save savings reference model", err)
		return
	}
	if live, liveErr := a.fetchNodeServicesJSON(
		c.Request.Context(),
		http.MethodPut,
		"/internal/v1/hybrid-router/savings/reference-model",
		map[string]any{"model_id": cfg.ReferenceModelID},
		localAiControlTimeout,
	); liveErr == nil {
		c.JSON(http.StatusOK, live)
		return
	}
	c.JSON(http.StatusOK, defaultSavingsSnapshot(cfg.ReferenceModelID))
}

// Local Arena (#9), LoRA Forge (#10), and Offline Voice Companion (#8) proxies.

func (a *App) proxyLocalArenaRoute(c *gin.Context) {
	suffix := strings.TrimPrefix(c.Request.URL.Path, "/v0/local-arena")
	a.proxyNodeServicesPath(c, "/internal/v1/local-arena"+suffix, localAiProxyTimeout)
}

func (a *App) proxyLoraForgeRoute(c *gin.Context) {
	suffix := strings.TrimPrefix(c.Request.URL.Path, "/v0/lora-forge")
	a.proxyNodeServicesPath(c, "/internal/v1/lora-forge"+suffix, localAiProxyTimeout)
}

func (a *App) proxyVoiceCompanionRoute(c *gin.Context) {
	a.proxyNodeServicesPath(c, c.Request.URL.Path, localAiProxyTimeout)
}

func (a *App) proxyNodeServicesPath(c *gin.Context, upstreamPath string, timeout time.Duration) {
	baseURL := strings.TrimRight(strings.TrimSpace(a.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(a.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		a.writeError(c, http.StatusServiceUnavailable, "NODE_SERVICES_UNAVAILABLE", "Node Services local AI runtime is not configured")
		return
	}
	targetURL := baseURL + upstreamPath
	if rawQuery := c.Request.URL.RawQuery; rawQuery != "" {
		targetURL += "?" + rawQuery
	}

	var bodyReader io.Reader
	if c.Request.Body != nil && c.Request.Method != http.MethodGet && c.Request.Method != http.MethodHead {
		raw, err := io.ReadAll(io.LimitReader(c.Request.Body, localAiProxyMaxBodyBytes+1))
		if err != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "failed to read request body")
			return
		}
		if len(raw) > localAiProxyMaxBodyBytes {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "request body exceeds maximum allowed size")
			return
		}
		if len(raw) > 0 {
			bodyReader = bytes.NewReader(raw)
		}
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, c.Request.Method, targetURL, bodyReader)
	if err != nil {
		a.internalError(c, "build node-services proxy request", err)
		return
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if ct := c.GetHeader("Content-Type"); ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	if accept := c.GetHeader("Accept"); accept != "" {
		req.Header.Set("Accept", accept)
	}
	if reqID := c.GetString("request_id"); reqID != "" {
		req.Header.Set("X-Request-Id", reqID)
	}

	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		a.logger.Warn("local_ai_lab.proxy_failed", "path", upstreamPath, "error", err)
		a.writeError(c, http.StatusServiceUnavailable, "NODE_SERVICES_UNAVAILABLE", "Local AI service is unavailable")
		return
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, localAiProxyMaxBodyBytes))
	if err != nil {
		a.writeError(c, http.StatusBadGateway, "UPSTREAM_READ_FAILED", "failed to read Local AI service response")
		return
	}
	contentType := resp.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/json; charset=utf-8"
	}
	c.Header("Cache-Control", "no-store")
	c.Data(resp.StatusCode, contentType, respBytes)
}

func (a *App) resolveOwnedLocalComputer(c *gin.Context, tenantID, computerID string) (agentruntimestate.LocalComputer, bool) {
	if a.agentRuntimeState == nil {
		return agentruntimestate.LocalComputer{}, false
	}
	computer, err := a.agentRuntimeState.GetLocalComputer(c.Request.Context(), computerID)
	if err != nil || computer.Status == "removed" {
		return agentruntimestate.LocalComputer{}, false
	}
	if p := currentPrincipal(c); p.Session.HumanActorID != "" {
		if computer.Owner.OwnerActorID != p.Session.HumanActorID {
			return agentruntimestate.LocalComputer{}, false
		}
		if p.Session.HumanTenantID != "" && computer.Owner.TenantID != p.Session.HumanTenantID {
			return agentruntimestate.LocalComputer{}, false
		}
	}
	if tenantID != "" && computer.Owner.TenantID != tenantID {
		return agentruntimestate.LocalComputer{}, false
	}
	if !localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		return agentruntimestate.LocalComputer{}, false
	}
	return computer, true
}

func (a *App) dispatchDaemonLocalAiControl(
	ctx context.Context,
	computer agentruntimestate.LocalComputer,
	action string,
	payload map[string]any,
) (map[string]any, error) {
	path := fmt.Sprintf(
		"/v1/tenants/%s/owners/%s/local-computers/%s/local-ai-control",
		url.PathEscape(computer.Owner.TenantID),
		url.PathEscape(computer.Owner.OwnerActorID),
		url.PathEscape(computer.ComputerID),
	)
	body := map[string]any{"action": action}
	if payload != nil {
		body["payload"] = payload
	}
	resp, err := a.fetchNodeServicesJSON(ctx, http.MethodPost, path, body, localAiControlTimeout)
	if err != nil {
		return nil, err
	}
	if result, ok := resp["result"].(map[string]any); ok {
		return result, nil
	}
	return resp, nil
}

func (a *App) fetchNodeServicesJSON(
	ctx context.Context,
	method string,
	upstreamPath string,
	payload any,
	timeout time.Duration,
) (map[string]any, error) {
	baseURL := strings.TrimRight(strings.TrimSpace(a.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(a.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		return nil, errors.New("node services not configured")
	}
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return nil, err
		}
		bodyReader = bytes.NewReader(encoded)
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, method, baseURL+upstreamPath, bodyReader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("node services returned HTTP %d", resp.StatusCode)
	}
	var decoded map[string]any
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&decoded); err != nil {
		return nil, err
	}
	return decoded, nil
}

func gameModeStateForEnabled(enabled bool) string {
	if enabled {
		return "normal"
	}
	return "disabled"
}

func defaultSessionAudit() map[string]any {
	return map[string]any{
		"session_id":          "default",
		"total_requests":      0,
		"pseudonymized_count": 0,
		"blocked_count":       0,
		"allowed_count":       0,
		"total_masked":        0,
		"total_rehydrated":    0,
		"entity_counts":       map[string]int{},
		"last_activity":       time.Now().UTC().Format(time.RFC3339),
	}
}

func defaultSavingsSnapshot(referenceModelID string) map[string]any {
	now := time.Now().UTC()
	return map[string]any{
		"monthKey":                now.Format("2006-01"),
		"referenceModelId":        referenceModelID,
		"month_saved_usd":         0.0,
		"total_saved_tokens":      0,
		"local_offload_ratio_pct": 0.0,
		"month_cloud_spent_usd":   0.0,
		"total_local_calls":       0,
		"total_cloud_calls":       0,
		"total_escalated_calls":   0,
		"per_task":                []any{},
		"updated_at":              now.Format(time.RFC3339),
	}
}

func defaultPricingModels() []map[string]any {
	return []map[string]any{
		{"modelId": "claude-sonnet-4-5", "displayName": "Claude Sonnet 4.5", "inputUsdPerMillion": 3.0, "outputUsdPerMillion": 15.0},
		{"modelId": "claude-opus-4-1", "displayName": "Claude Opus 4.1", "inputUsdPerMillion": 15.0, "outputUsdPerMillion": 75.0},
		{"modelId": "gpt-5", "displayName": "GPT-5", "inputUsdPerMillion": 2.5, "outputUsdPerMillion": 10.0},
		{"modelId": "gpt-4.1-mini", "displayName": "GPT-4.1 Mini", "inputUsdPerMillion": 0.4, "outputUsdPerMillion": 1.6},
	}
}
