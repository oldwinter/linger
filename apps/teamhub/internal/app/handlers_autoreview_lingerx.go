package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) outboundGuardService() *outboundguard.Service {
	if a == nil {
		return nil
	}
	if a.outboundGuard == nil {
		a.outboundGuard = outboundguard.New(nil)
	}
	return a.outboundGuard
}

func (a *App) resolveEnterpriseAutoReviewLock(ctx context.Context, tenantID string) (policy.AutoReviewLock, error) {
	if a == nil || !a.cfg.Enterprise.Mode || a.enterprise == nil || strings.TrimSpace(tenantID) == "" {
		return policy.AutoReviewLock{}, nil
	}
	eff, locked, err := a.enterprise.EffectivePolicy(ctx, tenantID, policy.PersonalSecurityPolicy{})
	if err != nil {
		return policy.AutoReviewLock{}, err
	}
	if !locked {
		return policy.AutoReviewLock{}, nil
	}
	lock := eff.AutoReviewLock
	if lock.PolicyVersion == "" {
		lock.PolicyVersion = eff.OrgPolicyVersion
	}
	return lock, nil
}

func (a *App) enterpriseAutoReviewLockChecker() func(ctx context.Context, tenantID, actionCategory string) (bool, bool) {
	return func(ctx context.Context, tenantID, actionCategory string) (bool, bool) {
		lock, err := a.resolveEnterpriseAutoReviewLock(ctx, tenantID)
		if err != nil {
			// Fail closed on transient enterprise policy lookup errors so
			// Ask-First and graduated-autonomy restrictions cannot be bypassed.
			if a != nil && a.logger != nil {
				a.logger.WarnContext(ctx, "enterprise.autoreview_lock_lookup_failed",
					"tenant_id", tenantID,
					"action_category", actionCategory,
					"error", err,
				)
			}
			return true, true
		}
		if !lock.Locked {
			return false, false
		}
		return lock.IsCategoryLocked(actionCategory), lock.DisableGraduatedAutonomy
	}
}

func (a *App) opsCanvasEnterpriseAutoReviewLockChecker() opscanvas.EnterpriseAutoReviewLockChecker {
	return func(ctx context.Context, tenantID, actionCategory string) (bool, bool, error) {
		lock, err := a.resolveEnterpriseAutoReviewLock(ctx, tenantID)
		if err != nil {
			if a != nil && a.logger != nil {
				a.logger.WarnContext(ctx, "enterprise.ops_canvas_policy_lock_lookup_failed",
					"tenant_id", tenantID,
					"action_category", actionCategory,
					"error", err,
				)
			}
			return false, false, err
		}
		if !lock.Locked {
			return false, false, nil
		}
		return lock.IsCategoryLocked(actionCategory), lock.DisableGraduatedAutonomy, nil
	}
}

func defaultAutoReviewOverview(computerID string, online, supported bool, entLock policy.AutoReviewLock) map[string]any {
	return map[string]any{
		"computer_id": computerID,
		"online":      online,
		"supported":   supported,
		"config": map[string]any{
			"enabled": true,
			"local_model": map[string]any{
				"prefer_local_model": true,
				"timeout_ms":         2500,
			},
			"circuit_breaker": map[string]any{
				"enabled":                     true,
				"max_requests_per_minute":     15,
				"max_requests_per_hour":       80,
				"consecutive_error_threshold": 3,
				"base_cooldown_seconds":       900,
				"max_cooldown_seconds":        7200,
			},
		},
		"local_model_status": map[string]any{
			"ready":                false,
			"zero_egress_verified": true,
			"fallback_reason":      "computer_offline",
		},
		"enterprise_lock":         entLock,
		"personal_rules":          []any{},
		"circuit_breaker_alerts":  []any{},
		"circuit_breaker_targets": []any{},
		"autonomy_categories":     []any{},
		"irreversible_boundaries": []string{
			"outbound_send",
			"destructive_delete",
			"payment_spend",
			"security_policy_mutation",
		},
		"recent_audits": []any{},
	}
}

func (a *App) mergeTeamHubOutboundGuardIntoOverview(tenantID string, overview map[string]any) {
	guard := a.outboundGuardService()
	if guard == nil || overview == nil {
		return
	}
	thAlerts := guard.ActiveAlerts(tenantID)
	thTargets := guard.TargetStates(tenantID)

	mergedAlerts := extractMapSlice(overview["circuit_breaker_alerts"])
	seenAlertTargets := map[string]bool{}
	for _, item := range mergedAlerts {
		if target, ok := item["target"].(string); ok {
			seenAlertTargets[strings.ToLower(strings.TrimSpace(target))] = true
		}
	}
	for _, alert := range thAlerts {
		key := strings.ToLower(strings.TrimSpace(alert.Target))
		if seenAlertTargets[key] {
			continue
		}
		seenAlertTargets[key] = true
		if encoded, err := convertJSON[map[string]any](alert); err == nil {
			mergedAlerts = append(mergedAlerts, encoded)
		}
	}
	sort.Slice(mergedAlerts, func(i, j int) bool {
		ti, _ := mergedAlerts[i]["target"].(string)
		tj, _ := mergedAlerts[j]["target"].(string)
		return ti < tj
	})
	overview["circuit_breaker_alerts"] = mergedAlerts

	mergedTargets := extractMapSlice(overview["circuit_breaker_targets"])
	seenTargets := map[string]bool{}
	for _, item := range mergedTargets {
		if target, ok := item["target"].(string); ok {
			seenTargets[strings.ToLower(strings.TrimSpace(target))] = true
		}
	}
	for _, ts := range thTargets {
		key := strings.ToLower(strings.TrimSpace(ts.Target))
		if seenTargets[key] {
			continue
		}
		seenTargets[key] = true
		if encoded, err := convertJSON[map[string]any](ts); err == nil {
			mergedTargets = append(mergedTargets, encoded)
		}
	}
	sort.Slice(mergedTargets, func(i, j int) bool {
		si, _ := mergedTargets[i]["state"].(string)
		sj, _ := mergedTargets[j]["state"].(string)
		if si != sj {
			return si == "open"
		}
		ti, _ := mergedTargets[i]["target"].(string)
		tj, _ := mergedTargets[j]["target"].(string)
		return ti < tj
	})
	overview["circuit_breaker_targets"] = mergedTargets
}

func extractMapSlice(raw any) []map[string]any {
	if raw == nil {
		return []map[string]any{}
	}
	items, ok := raw.([]any)
	if !ok {
		if typed, ok := raw.([]map[string]any); ok {
			return slices.Clone(typed)
		}
		return []map[string]any{}
	}
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if m, ok := item.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func (a *App) getAutoReviewOverview(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	entLock, err := a.resolveEnterpriseAutoReviewLock(c.Request.Context(), tenantID)
	if err != nil {
		a.writeError(c, http.StatusServiceUnavailable, "ENTERPRISE_POLICY_UNAVAILABLE", "Unable to verify organization security policy right now.")
		return
	}
	overview := defaultAutoReviewOverview(computer.ComputerID, online, true, entLock)

	if online {
		raw, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "autoreview_status", nil)
		if err == nil {
			for k, v := range raw {
				overview[k] = v
			}
			overview["computer_id"] = computer.ComputerID
			overview["online"] = true
			overview["supported"] = true
			if entLock.Locked {
				overview["enterprise_lock"] = entLock
			}
		} else if isUnsupportedAutoReviewDaemonError(err) {
			overview["supported"] = false
		}
	}

	a.mergeTeamHubOutboundGuardIntoOverview(tenantID, overview)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, overview)
}

func (a *App) requireEnterpriseOutboundGuardAdmin(c *gin.Context, reason, message string) bool {
	if a == nil || !a.cfg.Enterprise.Mode {
		return true
	}
	p := currentPrincipal(c)
	switch p.OrgRole {
	case ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin:
		return true
	default:
		if a.enterprise != nil {
			a.recordEnterpriseAccessDenied(c, p, reason)
		}
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", message)
		return false
	}
}

func clampOutboundConfigWithEnterpriseLock(cfg outboundguard.Config, lock policy.AutoReviewLock) outboundguard.Config {
	cfg = outboundguard.NormalizeConfig(cfg)
	if !lock.Locked {
		return cfg
	}
	cfg.Enabled = true
	if lock.MaxOutboundRPM > 0 && cfg.MaxRequestsPerMinute > lock.MaxOutboundRPM {
		cfg.MaxRequestsPerMinute = lock.MaxOutboundRPM
	}
	if lock.MaxOutboundRPH > 0 && cfg.MaxRequestsPerHour > lock.MaxOutboundRPH {
		cfg.MaxRequestsPerHour = lock.MaxOutboundRPH
	}
	if cfg.MaxRequestsPerHour < cfg.MaxRequestsPerMinute {
		cfg.MaxRequestsPerHour = cfg.MaxRequestsPerMinute
	}
	if lock.MaxConsecutiveErrors > 0 && cfg.ConsecutiveErrorThreshold > lock.MaxConsecutiveErrors {
		cfg.ConsecutiveErrorThreshold = lock.MaxConsecutiveErrors
	}
	return cfg
}

func (a *App) updateAutoReviewConfig(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.AutoReviewConfigPatchRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid Auto-review config patch.") {
		return
	}
	if req.CircuitBreaker != nil {
		if !a.requireEnterpriseOutboundGuardAdmin(c, "autoreview_breaker_config_denied", "Only organization administrators can modify tenant outbound circuit breaker settings.") {
			return
		}
	}

	entLock, err := a.resolveEnterpriseAutoReviewLock(c.Request.Context(), tenantID)
	if err != nil {
		a.writeError(c, http.StatusServiceUnavailable, "ENTERPRISE_POLICY_UNAVAILABLE", "Unable to verify organization security policy; refusing configuration update.")
		return
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	preferLocal := true
	if req.LocalModel != nil && req.LocalModel.PreferLocalModel != nil {
		preferLocal = *req.LocalModel.PreferLocalModel
	}

	// Merge partial PATCH onto the current tenant config (clamped to any org lock)
	// and normalize BEFORE validating against enterprise ceilings so benign
	// partial updates do not false-positive 403 and explicit 0 cannot bypass caps.
	nextBreaker := clampOutboundConfigWithEnterpriseLock(a.outboundGuardService().GetTenantConfig(tenantID), entLock)
	if req.CircuitBreaker != nil {
		if req.CircuitBreaker.Enabled != nil {
			nextBreaker.Enabled = *req.CircuitBreaker.Enabled
		}
		if req.CircuitBreaker.MaxRequestsPerMinute != nil {
			nextBreaker.MaxRequestsPerMinute = *req.CircuitBreaker.MaxRequestsPerMinute
		}
		if req.CircuitBreaker.MaxRequestsPerHour != nil {
			nextBreaker.MaxRequestsPerHour = *req.CircuitBreaker.MaxRequestsPerHour
		}
		if req.CircuitBreaker.ConsecutiveErrorThreshold != nil {
			nextBreaker.ConsecutiveErrorThreshold = *req.CircuitBreaker.ConsecutiveErrorThreshold
		}
		if req.CircuitBreaker.BaseCooldownSeconds != nil {
			nextBreaker.BaseCooldownSeconds = *req.CircuitBreaker.BaseCooldownSeconds
		}
		if req.CircuitBreaker.MaxCooldownSeconds != nil {
			nextBreaker.MaxCooldownSeconds = *req.CircuitBreaker.MaxCooldownSeconds
		}
		nextBreaker = outboundguard.NormalizeConfig(nextBreaker)
	}
	if err := policy.ValidateAutoReviewConfigUpdate(
		entLock,
		enabled,
		preferLocal,
		nextBreaker.Enabled,
		nextBreaker.MaxRequestsPerMinute,
		nextBreaker.MaxRequestsPerHour,
		nextBreaker.ConsecutiveErrorThreshold,
	); err != nil {
		a.writeError(c, http.StatusForbidden, policy.ErrorCodePolicyLocked, err.Error())
		return
	}

	// Update TeamHub-side outbound guard limits only when circuit_breaker was patched.
	if req.CircuitBreaker != nil {
		nextBreaker = clampOutboundConfigWithEnterpriseLock(nextBreaker, entLock)
		a.outboundGuardService().UpdateTenantConfig(tenantID, nextBreaker)
	}

	if online {
		payload, _ := convertJSON[map[string]any](req)
		if req.CircuitBreaker != nil && payload != nil {
			if cb, ok := payload["circuit_breaker"].(map[string]any); ok {
				cb["enabled"] = nextBreaker.Enabled
				cb["max_requests_per_minute"] = nextBreaker.MaxRequestsPerMinute
				cb["max_requests_per_hour"] = nextBreaker.MaxRequestsPerHour
				cb["consecutive_error_threshold"] = nextBreaker.ConsecutiveErrorThreshold
				cb["base_cooldown_seconds"] = nextBreaker.BaseCooldownSeconds
				cb["max_cooldown_seconds"] = nextBreaker.MaxCooldownSeconds
			}
		}
		if _, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "autoreview_update_config", payload); err != nil {
			if a.writeAutoReviewDaemonError(c, err) {
				return
			}
			a.writeError(c, http.StatusServiceUnavailable, "AUTOREVIEW_DAEMON_SYNC_FAILED", "Failed to update Auto-review configuration on the Local Computer.")
			return
		}
	}

	a.getAutoReviewOverview(c)
}

func (a *App) upsertAutoReviewRule(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.AutoReviewPersonalRuleInput
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid Auto-review rule payload.") {
		return
	}
	if strings.TrimSpace(req.Instruction) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "instruction is required")
		return
	}

	entLock, err := a.resolveEnterpriseAutoReviewLock(c.Request.Context(), tenantID)
	if err != nil {
		a.writeError(c, http.StatusServiceUnavailable, "ENTERPRISE_POLICY_UNAVAILABLE", "Unable to verify organization security policy; refusing rule update.")
		return
	}
	if req.Action == httpapi.AutoReviewRuleActionAllowAutomatically && req.Categories != nil {
		for _, cat := range *req.Categories {
			if entLock.IsCategoryLocked(cat) {
				a.writeError(c, http.StatusForbidden, policy.ErrorCodePolicyLocked, "Organization security policy locks this category to Ask First.")
				return
			}
		}
	}

	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Connect your Local Computer to manage personal Auto-review rules.")
		return
	}
	payload, _ := convertJSON[map[string]any](req)
	res, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "autoreview_upsert_rule", payload)
	if err != nil {
		if a.writeAutoReviewDaemonError(c, err) {
			return
		}
		a.writeError(c, http.StatusServiceUnavailable, "AUTOREVIEW_RULE_SAVE_FAILED", "Unable to save the personal Auto-review rule.")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, res)
}

func (a *App) deleteAutoReviewRule(c *gin.Context) {
	tenantID, computerID, ruleID := c.Param("tenantId"), c.Param("computerId"), strings.TrimSpace(c.Param("ruleId"))
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	if !isSafeLocalAiPathSegment(ruleID) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "ruleId is invalid")
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Connect your Local Computer to delete personal Auto-review rules.")
		return
	}
	res, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "autoreview_delete_rule", map[string]any{
		"rule_id": ruleID,
	})
	if err != nil {
		if a.writeAutoReviewDaemonError(c, err) {
			return
		}
		a.writeError(c, http.StatusServiceUnavailable, "AUTOREVIEW_RULE_DELETE_FAILED", "Unable to delete the personal Auto-review rule.")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, res)
}

func (a *App) resetAutoReviewCircuitBreaker(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	if !a.requireEnterpriseOutboundGuardAdmin(c, "autoreview_breaker_reset_denied", "Only organization administrators can reset tenant outbound circuit breakers.") {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.AutoReviewBreakerResetRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeJSON(c, &req); err != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid circuit breaker reset payload.")
			return
		}
	}
	target := ""
	if req.Target != nil {
		target = strings.TrimSpace(*req.Target)
	}

	cleared := a.outboundGuardService().Reset(tenantID, target)
	resp := map[string]any{
		"cleared":                 cleared,
		"target":                  target,
		"circuit_breaker_alerts":  []any{},
		"circuit_breaker_targets": []any{},
	}
	if online {
		if daemonRes, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "autoreview_reset_breaker", map[string]any{
			"target": target,
		}); err == nil {
			if daemonCleared, ok := daemonRes["cleared"].(float64); ok {
				cleared += int(daemonCleared)
			}
			resp["cleared"] = cleared
			resp["circuit_breaker_alerts"] = daemonRes["circuit_breaker_alerts"]
			resp["circuit_breaker_targets"] = daemonRes["circuit_breaker_targets"]
		}
	}
	a.mergeTeamHubOutboundGuardIntoOverview(tenantID, resp)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) revokeAutoReviewAutonomy(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	human, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.AutoReviewAutonomyRevokeRequest
	if !a.decodeLocalAiLabJSON(c, &req, "category is required") {
		return
	}
	category := strings.ToLower(strings.TrimSpace(req.Category))
	if category == "" || !isValidAutonomyCategoryParam(category) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "category must be valid UTF-8 of 1 to 128 non-control characters")
		return
	}

	revoked := false
	if a.typedCards != nil {
		count, err := a.typedCards.RevokeRuntimeCategoryAutonomy(c.Request.Context(), tenantID, human, category)
		if err != nil {
			if errors.Is(err, typedcard.ErrInvalid) {
				a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "category is invalid")
				return
			}
			a.internalError(c, "revoke auto-review autonomy", err)
			return
		}
		if count > 0 {
			revoked = true
		}
	}
	resp := map[string]any{
		"revoked":             revoked,
		"category":            category,
		"autonomy_categories": []any{},
	}
	if online {
		if daemonRes, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "autoreview_revoke_autonomy", map[string]any{
			"category": category,
		}); err == nil {
			if dr, ok := daemonRes["revoked"].(bool); ok && dr {
				resp["revoked"] = true
			}
			resp["autonomy_categories"] = daemonRes["autonomy_categories"]
		}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) evaluateAutoReviewDryRun(c *gin.Context) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)
	if !ok {
		return
	}
	var req httpapi.AutoReviewEvaluateRequest
	if !a.decodeLocalAiLabJSON(c, &req, "Invalid Auto-review dry-run request.") {
		return
	}
	if !online {
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "Connect your Local Computer to dry-run Auto-review evaluation.")
		return
	}
	payload, _ := convertJSON[map[string]any](req)
	res, err := a.dispatchLocalGatewayControl(c.Request.Context(), computer, "autoreview_evaluate", payload)
	if err != nil {
		if a.writeAutoReviewDaemonError(c, err) {
			return
		}
		a.writeError(c, http.StatusServiceUnavailable, "AUTOREVIEW_EVALUATE_FAILED", "Unable to dry-run Auto-review evaluation on the Local Computer.")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, res)
}

func (a *App) writeAutoReviewDaemonError(c *gin.Context, err error) bool {
	if err == nil {
		return false
	}
	rawErr := err.Error()
	var upErr *localGatewayUpstreamError
	if errors.As(err, &upErr) {
		switch upErr.Code {
		case policy.ErrorCodePolicyLocked, "AUTOREVIEW_POLICY_LOCKED":
			a.writeError(c, http.StatusForbidden, policy.ErrorCodePolicyLocked, upErr.Message)
			return true
		case "AUTOREVIEW_NON_LOOPBACK_ENDPOINT", "AUTOREVIEW_INVALID":
			a.writeError(c, http.StatusBadRequest, upErr.Code, upErr.Message)
			return true
		case "LOCAL_COMPUTER_OFFLINE":
			a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", upErr.Message)
			return true
		}
	}
	if strings.Contains(rawErr, policy.ErrorCodePolicyLocked) {
		a.writeError(c, http.StatusForbidden, policy.ErrorCodePolicyLocked, rawErr)
		return true
	}
	if strings.Contains(rawErr, "AUTOREVIEW_NON_LOOPBACK_ENDPOINT") {
		a.writeError(c, http.StatusBadRequest, "AUTOREVIEW_NON_LOOPBACK_ENDPOINT", "Local Auto-review model endpoint must be a loopback address.")
		return true
	}
	var bodyErr struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal([]byte(rawErr), &bodyErr) == nil && bodyErr.Error.Code == policy.ErrorCodePolicyLocked {
		a.writeError(c, http.StatusForbidden, policy.ErrorCodePolicyLocked, bodyErr.Error.Message)
		return true
	}
	return false
}

func isUnsupportedAutoReviewDaemonError(err error) bool {
	if err == nil {
		return false
	}
	var upErr *localGatewayUpstreamError
	if errors.As(err, &upErr) {
		return isUnsupportedLocalGatewayDaemonError(upErr)
	}
	return strings.Contains(strings.ToLower(err.Error()), "unsupported local_ai_control action")
}

func isValidAutonomyCategoryParam(cat string) bool {
	if cat == "" || utf8.RuneCountInString(cat) > 128 || !utf8.ValidString(cat) {
		return false
	}
	for _, r := range cat {
		if r == 0 || unicode.IsControl(r) {
			return false
		}
	}
	return true
}
