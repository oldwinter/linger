package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	cliActionCodePrivacyPolicyDowngrade  = "privacy.policy.downgrade"
	cliActionCodePrivacyRoutingDowngrade = "privacy.routing.downgrade"
	cliActionCodePrivacyGlossaryMutate   = "privacy.glossary.remove_or_clear"
	cliActionCodePrivacyVaultClear       = "privacy.vault.clear"
)

var privacyPolicyModeRank = map[string]int{
	"off":        0,
	"permissive": 1,
	"standard":   2,
	"strict":     3,
}

var privacyRoutingTierRank = map[string]int{
	"cloud_direct":         0,
	"cloud_with_airlock":   1,
	"local_first_escalate": 2,
	"local_only":           3,
}

func (a *App) writeCliComputerResolveError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, ErrCliComputerNotBound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Agent is not bound to a Local Computer")
	case errors.Is(err, ErrCliComputerOwnershipForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Agent Sponsor does not own the bound Local Computer or host")
	default:
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Local Computer service is temporarily unavailable")
	}
}

func (a *App) decodeAgentFacadeJSON(c *gin.Context, target any, allowEmpty bool) bool {
	if c.Request.Body == nil || c.Request.ContentLength == 0 {
		if allowEmpty {
			return true
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body is required")
		return false
	}
	if err := decodeJSON(c, target); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Request body exceeds maximum allowed size")
			return false
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request JSON payload is invalid")
		return false
	}
	return true
}

func (a *App) agentSponsorIsHostOwner(ctx context.Context, auth agentauth.Authorization) bool {
	if strings.TrimSpace(auth.SponsorAccountID) == "" {
		return false
	}
	hostOwnerAccountID, err := a.resolveDeploymentHostOwnerAccountID(ctx)
	if err != nil || strings.TrimSpace(hostOwnerAccountID) == "" {
		return false
	}
	return strings.TrimSpace(auth.SponsorAccountID) == strings.TrimSpace(hostOwnerAccountID)
}

func (a *App) getAgentPrivacyStatus(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "privacy_status")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Privacy router config is unavailable")
		return
	}
	online := localComputerOnline(computer.Status, computer.LastSeenAt, time.Now())
	auditSummary := teamhubagentapi.AgentPrivacySessionAuditSummary{}
	pendingCount := 0
	if online {
		if airlock, liveErr := a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "airlock_status", nil); liveErr == nil {
			if rawAudit, ok := airlock["session_audit"].(map[string]any); ok {
				auditSummary = teamhubagentapi.AgentPrivacySessionAuditSummary{
					TotalRequests:      localAiNonNegInt(rawAudit, "total_requests"),
					PseudonymizedCount: localAiNonNegInt(rawAudit, "pseudonymized_count"),
					BlockedCount:       localAiNonNegInt(rawAudit, "blocked_count"),
					AllowedCount:       localAiNonNegInt(rawAudit, "allowed_count"),
					TotalMasked:        localAiNonNegInt(rawAudit, "total_masked"),
					TotalRehydrated:    localAiNonNegInt(rawAudit, "total_rehydrated"),
				}
			}
			if rawPending, ok := airlock["pending_decisions"].([]any); ok {
				pendingCount = len(rawPending)
			}
			a.reconcileDaemonAirlockConfig(c.Request.Context(), computer, cfg, airlock)
		}
	}

	// Never return raw protected glossary entries; only return glossary_count.
	resp := teamhubagentapi.AgentPrivacyStatusResponse{
		ComputerId:           computer.ComputerID,
		Online:               online,
		Policy:               toAgentPrivacyPolicyState(cfg.Policy),
		GlossaryCount:        len(cfg.Glossary),
		PendingDecisionCount: pendingCount,
		SessionAudit:         auditSummary,
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) getAgentPrivacySavings(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "privacy_savings")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Privacy router config is unavailable")
		return
	}
	resp := a.loadAgentPrivacySavings(c.Request.Context(), auth, computer.ComputerID, cfg.ReferenceModelID)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) setAgentPrivacySavingsReferenceModel(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "privacy_savings_set_reference")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentPrivacySavingsReferenceRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	modelID := strings.TrimSpace(req.ModelId)
	if modelID == "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id is required")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, true)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Privacy router config is unavailable")
		return
	}
	cfg.ReferenceModelID = modelID
	saved, err := a.localAiLabService().SavePrivacyRouterConfig(c.Request.Context(), cfg)
	if err != nil {
		if errors.Is(err, localailab.ErrInvalidInput) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "model_id is invalid")
			return
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Could not save reference model")
		return
	}
	_, _ = a.fetchNodeServicesJSON(
		c.Request.Context(),
		http.MethodPut,
		"/internal/v1/hybrid-router/savings/reference-model",
		map[string]any{"model_id": saved.ReferenceModelID},
		localAiControlTimeout,
	)
	resp := a.loadAgentPrivacySavings(c.Request.Context(), auth, computer.ComputerID, saved.ReferenceModelID)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) setAgentPrivacyPolicy(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "privacy_policy_set")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentPrivacyPolicySetRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	if req.Mode == nil && req.BlockCategories == nil && req.MaxHighRiskBeforeBlock == nil && req.LocalClassifierEnabled == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "At least one privacy policy field must be specified")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Privacy router config is unavailable")
		return
	}

	before := cfg.Policy
	next := before
	if req.Mode != nil {
		mode := strings.TrimSpace(string(*req.Mode))
		if _, valid := privacyPolicyModeRank[mode]; !valid {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Unsupported privacy policy mode")
			return
		}
		next.Mode = mode
	}
	if req.BlockCategories != nil {
		cats := make([]string, 0, len(*req.BlockCategories))
		for _, item := range *req.BlockCategories {
			cats = append(cats, strings.TrimSpace(item))
		}
		next.BlockCategories = cats
	}
	if req.MaxHighRiskBeforeBlock != nil {
		if *req.MaxHighRiskBeforeBlock < 0 || *req.MaxHighRiskBeforeBlock > 1000 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "max_high_risk_before_block out of range")
			return
		}
		next.MaxHighRiskBeforeBlock = *req.MaxHighRiskBeforeBlock
	}
	if req.LocalClassifierEnabled != nil {
		next.LocalClassifierEnabled = *req.LocalClassifierEnabled
	}

	// Validate proposed policy against localailab rules before either applying or opening a card.
	candidateCfg := cfg
	candidateCfg.Policy = next
	if _, valErr := validatePrivacyConfigCandidate(candidateCfg); valErr != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Privacy policy values are invalid")
		return
	}

	if isPrivacyPolicyDowngrade(before, next) {
		params, err := json.Marshal(privacyPolicyDowngradeParams{
			Mode:                   next.Mode,
			BlockCategories:        next.BlockCategories,
			MaxHighRiskBeforeBlock: next.MaxHighRiskBeforeBlock,
			LocalClassifierEnabled: next.LocalClassifierEnabled,
		})
		if err != nil {
			a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode policy confirmation payload")
			return
		}
		riskLevel := "high"
		if next.Mode == "off" {
			riskLevel = "critical"
		}
		diff := buildPrivacyPolicyDiff(before, next)
		cmdPreview := buildPrivacyPolicyCommandPreview(req)
		a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
			ActionCode:           cliActionCodePrivacyPolicyDowngrade,
			Domain:               "privacy",
			RiskLevel:            riskLevel,
			ComputerID:           computer.ComputerID,
			ExpectedStateVersion: privacyPolicyFingerprint(before),
			Params:               params,
			FrozenDiff:           diff,
			AgentRationale:       derefString(req.Reason),
			TargetSummary:        fmt.Sprintf("Downgrade privacy airlock policy on %s (%s -> %s)", computer.DisplayName, before.Mode, next.Mode),
			ActionSummary:        fmt.Sprintf("Downgrade privacy airlock policy (%s -> %s)", before.Mode, next.Mode),
			CommandPreview:       cmdPreview,
			RiskFlags:            []string{typedcard.CliActionRiskFlagSecurityDowngrade},
			OperationID:          derefString(req.OperationId),
		})
		return
	}

	saved, err := a.applyPrivacyPolicyUpdate(c.Request.Context(), computer, next)
	if err != nil {
		if errors.Is(err, localailab.ErrInvalidInput) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Privacy policy values are invalid")
			return
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Could not update privacy policy")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentPrivacyPolicyAppliedResponse{
		Applied:    true,
		ComputerId: computer.ComputerID,
		Policy:     toAgentPrivacyPolicyState(saved),
	})
}

func (a *App) listAgentPrivacyRouting(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "privacy_routing_list")
	if !ok {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Privacy router config is unavailable")
		return
	}
	keys := make([]string, 0, len(cfg.RoutingPolicies))
	for k := range cfg.RoutingPolicies {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	routes := make([]teamhubagentapi.AgentPrivacyRoutingEntry, 0, len(keys))
	for _, k := range keys {
		routes = append(routes, toAgentPrivacyRoutingEntry(cfg.RoutingPolicies[k]))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentPrivacyRoutingListResponse{
		ComputerId: computer.ComputerID,
		Routes:     routes,
	})
}

func (a *App) setAgentPrivacyRouting(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "privacy_routing_set")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentPrivacyRoutingSetRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	taskKind := strings.TrimSpace(string(req.TaskKind))
	if !isSafeLocalAiPathSegment(taskKind) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "task_kind is invalid")
		return
	}
	if req.Tier == nil && req.LatencyBudgetMs == nil && req.MinConfidence == nil &&
		req.MaxConsecutiveToolErrors == nil && req.MaxSchemaRetries == nil && req.RequirePrivacyAirlockOnCloud == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "At least one routing policy field must be specified")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, true)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Privacy router config is unavailable")
		return
	}
	before, exists := cfg.RoutingPolicies[taskKind]
	if !exists {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Unsupported task_kind")
		return
	}

	next := before
	next.TaskKind = taskKind
	if req.Tier != nil {
		tier := strings.TrimSpace(string(*req.Tier))
		if _, valid := privacyRoutingTierRank[tier]; !valid {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Unsupported routing tier")
			return
		}
		next.Tier = tier
	}
	if req.LatencyBudgetMs != nil {
		if *req.LatencyBudgetMs <= 0 || *req.LatencyBudgetMs > 3_600_000 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "latency_budget_ms out of range")
			return
		}
		next.LatencyBudgetMs = *req.LatencyBudgetMs
	}
	if req.MinConfidence != nil {
		conf := float64(*req.MinConfidence)
		if conf < 0 || conf > 1 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "min_confidence must be in [0, 1]")
			return
		}
		next.MinConfidence = conf
	}
	if req.MaxConsecutiveToolErrors != nil {
		if *req.MaxConsecutiveToolErrors < 0 || *req.MaxConsecutiveToolErrors > 100 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "max_consecutive_tool_errors out of range")
			return
		}
		next.MaxConsecutiveToolErrors = *req.MaxConsecutiveToolErrors
	}
	if req.MaxSchemaRetries != nil {
		if *req.MaxSchemaRetries < 0 || *req.MaxSchemaRetries > 100 {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "max_schema_retries out of range")
			return
		}
		next.MaxSchemaRetries = *req.MaxSchemaRetries
	}
	if req.RequirePrivacyAirlockOnCloud != nil {
		next.RequirePrivacyAirlockOnCloud = *req.RequirePrivacyAirlockOnCloud
	}
	// Fail-closed invariant matching localailab: cloud_with_airlock keeps airlock on,
	// whereas cloud_direct implies cloud without airlock.
	if next.Tier == "cloud_with_airlock" {
		next.RequirePrivacyAirlockOnCloud = true
	}

	if isPrivacyRoutingDowngrade(before, next, req.RequirePrivacyAirlockOnCloud) {
		params, err := json.Marshal(privacyRoutingDowngradeParams{
			TaskKind:                     next.TaskKind,
			Tier:                         next.Tier,
			LatencyBudgetMs:              next.LatencyBudgetMs,
			MinConfidence:                next.MinConfidence,
			MaxConsecutiveToolErrors:     next.MaxConsecutiveToolErrors,
			MaxSchemaRetries:             next.MaxSchemaRetries,
			RequirePrivacyAirlockOnCloud: next.RequirePrivacyAirlockOnCloud,
		})
		if err != nil {
			a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode routing confirmation payload")
			return
		}
		riskLevel := "high"
		if next.Tier == "cloud_direct" || !next.RequirePrivacyAirlockOnCloud {
			riskLevel = "critical"
		}
		diff := []typedcard.CliActionDiffItem{
			{Field: "task_kind", Before: before.TaskKind, After: next.TaskKind},
			{Field: "routing_tier", Before: before.Tier, After: next.Tier},
			{
				Field:  "require_airlock",
				Before: strconv.FormatBool(before.RequirePrivacyAirlockOnCloud),
				After:  strconv.FormatBool(next.RequirePrivacyAirlockOnCloud),
			},
		}
		cmdParts := []string{fmt.Sprintf("teamhub privacy routing set %s --tier %s", taskKind, next.Tier)}
		if req.RequirePrivacyAirlockOnCloud != nil {
			cmdParts = append(cmdParts, fmt.Sprintf("--require-airlock=%t", *req.RequirePrivacyAirlockOnCloud))
		}
		if req.MinConfidence != nil {
			cmdParts = append(cmdParts, fmt.Sprintf("--min-confidence %.2f", float64(*req.MinConfidence)))
		}
		if req.LatencyBudgetMs != nil {
			cmdParts = append(cmdParts, fmt.Sprintf("--latency-budget-ms %d", *req.LatencyBudgetMs))
		}
		a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
			ActionCode:           cliActionCodePrivacyRoutingDowngrade,
			Domain:               "privacy",
			RiskLevel:            riskLevel,
			ComputerID:           computer.ComputerID,
			HostOwnerRequired:    true,
			ExpectedStateVersion: privacyRoutingFingerprint(before),
			Params:               params,
			FrozenDiff:           diff,
			AgentRationale:       derefString(req.Reason),
			TargetSummary:        fmt.Sprintf("Downgrade privacy routing for %s (%s -> %s)", taskKind, before.Tier, next.Tier),
			ActionSummary:        fmt.Sprintf("Downgrade routing for %s (%s -> %s)", taskKind, before.Tier, next.Tier),
			CommandPreview:       strings.Join(cmdParts, " "),
			RiskFlags:            []string{typedcard.CliActionRiskFlagSecurityDowngrade},
			OperationID:          derefString(req.OperationId),
		})
		return
	}

	saved, err := a.applyPrivacyRoutingUpdate(c.Request.Context(), computer, next)
	if err != nil {
		if errors.Is(err, localailab.ErrInvalidInput) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Routing policy values are invalid")
			return
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Could not update routing policy")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentPrivacyRoutingAppliedResponse{
		Applied:    true,
		ComputerId: computer.ComputerID,
		Route:      toAgentPrivacyRoutingEntry(saved),
	})
}

func (a *App) addAgentPrivacyGlossaryTerm(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "privacy_glossary_add")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentPrivacyGlossaryAddRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	term := strings.TrimSpace(req.Term)
	category := strings.TrimSpace(req.Category)
	if term == "" || category == "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "term and category are required")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Privacy router config is unavailable")
		return
	}
	entry := localailab.GlossaryEntry{
		Term:          term,
		Category:      category,
		CaseSensitive: derefBool(req.CaseSensitive),
		WholeWord:     derefBool(req.WholeWord),
	}
	updated := false
	for i := range cfg.Glossary {
		if cfg.Glossary[i].Term == term {
			cfg.Glossary[i] = entry
			updated = true
			break
		}
	}
	if !updated {
		if len(cfg.Glossary) >= localailab.MaxGlossaryEntries {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Glossary has reached maximum capacity")
			return
		}
		cfg.Glossary = append(cfg.Glossary, entry)
	}
	saved, err := a.localAiLabService().SavePrivacyRouterConfig(c.Request.Context(), cfg)
	if err != nil {
		if errors.Is(err, localailab.ErrInvalidInput) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Glossary entry is invalid")
			return
		}
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Could not update glossary")
		return
	}
	if localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		_, _ = a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "update_glossary", map[string]any{
			"entries": saved.Glossary,
		})
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentPrivacyGlossaryAddResponse{
		Added:         true,
		ComputerId:    computer.ComputerID,
		GlossaryCount: len(saved.Glossary),
	})
}

func (a *App) removeAgentPrivacyGlossaryTerm(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "privacy_glossary_remove")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentPrivacyGlossaryRemoveRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	term := strings.TrimSpace(req.Term)
	if term == "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "term is required")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Privacy router config is unavailable")
		return
	}
	foundIdx := -1
	for i := range cfg.Glossary {
		if cfg.Glossary[i].Term == term {
			foundIdx = i
			break
		}
	}
	if foundIdx < 0 {
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Protected glossary term was not found")
		return
	}
	matched := cfg.Glossary[foundIdx]
	params, err := json.Marshal(privacyGlossaryMutateParams{
		Mode: "remove",
		Term: term,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode glossary confirmation payload")
		return
	}
	masked := maskGlossaryTermForDisplay(term)
	beforeCount := len(cfg.Glossary)
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:           cliActionCodePrivacyGlossaryMutate,
		Domain:               "privacy",
		RiskLevel:            "high",
		ComputerID:           computer.ComputerID,
		ExpectedStateVersion: privacyGlossaryFingerprint(cfg.Glossary),
		Params:               params,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "action", After: "remove_term"},
			{Field: "category", Before: matched.Category, After: "removed"},
			{Field: "term_hint", Before: masked, After: "removed"},
			{Field: "glossary_count", Before: strconv.Itoa(beforeCount), After: strconv.Itoa(beforeCount - 1)},
		},
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("Remove 1 protected glossary term (%s) on %s", matched.Category, computer.DisplayName),
		ActionSummary:  fmt.Sprintf("Remove protected glossary term (%s, %d -> %d)", matched.Category, beforeCount, beforeCount-1),
		CommandPreview: "teamhub privacy glossary remove <term>",
		RiskFlags:      []string{typedcard.CliActionRiskFlagSecurityDowngrade},
		OperationID:    derefString(req.OperationId),
	})
}

func (a *App) clearAgentPrivacyGlossary(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "privacy_glossary_clear")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentPrivacyGlossaryClearRequest
	if !a.decodeAgentFacadeJSON(c, &req, true) {
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(c.Request.Context(), computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Privacy router config is unavailable")
		return
	}
	params, err := json.Marshal(privacyGlossaryMutateParams{
		Mode: "clear",
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode glossary clear confirmation payload")
		return
	}
	beforeCount := len(cfg.Glossary)
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:           cliActionCodePrivacyGlossaryMutate,
		Domain:               "privacy",
		RiskLevel:            "critical",
		ComputerID:           computer.ComputerID,
		ExpectedStateVersion: privacyGlossaryFingerprint(cfg.Glossary),
		Params:               params,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "action", After: "clear_all"},
			{Field: "glossary_count", Before: strconv.Itoa(beforeCount), After: "0"},
		},
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("Clear all %d protected glossary terms on %s", beforeCount, computer.DisplayName),
		ActionSummary:  fmt.Sprintf("Clear all protected glossary terms (%d -> 0)", beforeCount),
		CommandPreview: "teamhub privacy glossary clear",
		RiskFlags: []string{
			typedcard.CliActionRiskFlagSecurityDowngrade,
			typedcard.CliActionRiskFlagIrreversible,
		},
		OperationID: derefString(req.OperationId),
	})
}

func (a *App) clearAgentPrivacyVault(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "privacy_vault_clear")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentPrivacyVaultClearRequest
	if !a.decodeAgentFacadeJSON(c, &req, false) {
		return
	}
	sessionID := strings.TrimSpace(req.SessionId)
	if !isSafeLocalAiPathSegment(sessionID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "session_id is invalid")
		return
	}
	computer, err := a.resolveAgentOwnedComputer(c.Request.Context(), auth, false)
	if err != nil {
		a.writeCliComputerResolveError(c, err)
		return
	}
	params, err := json.Marshal(privacyVaultClearParams{
		SessionID: sessionID,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Failed to encode vault clear confirmation payload")
		return
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:     cliActionCodePrivacyVaultClear,
		Domain:         "privacy",
		RiskLevel:      "high",
		ComputerID:     computer.ComputerID,
		Params:         params,
		FrozenDiff:     []typedcard.CliActionDiffItem{{Field: "session_id", Before: sessionID, After: "purged"}},
		AgentRationale: derefString(req.Reason),
		TargetSummary:  fmt.Sprintf("Purge privacy pseudonym vault for session %s on %s", sessionID, computer.DisplayName),
		ActionSummary:  fmt.Sprintf("Purge privacy vault for session %s", sessionID),
		CommandPreview: fmt.Sprintf("teamhub privacy vault clear --session %s", sessionID),
		RiskFlags:      []string{typedcard.CliActionRiskFlagIrreversible},
		OperationID:    derefString(req.OperationId),
	})
}

func (a *App) loadAgentPrivacySavings(
	ctx context.Context,
	auth agentauth.Authorization,
	computerID, referenceModelID string,
) teamhubagentapi.AgentPrivacySavingsResponse {
	savingsMap := defaultSavingsSnapshot(referenceModelID)
	pricingRaw := defaultPricingModels()
	if a.agentSponsorIsHostOwner(ctx, auth) {
		queryPath := "/internal/v1/hybrid-router/overview?reference_model_id=" + url.QueryEscape(referenceModelID)
		if routerSnap, liveErr := a.fetchNodeServicesJSON(ctx, http.MethodGet, queryPath, nil, localAiControlTimeout); liveErr == nil {
			if s, ok := routerSnap["savings"].(map[string]any); ok {
				savingsMap = s
			}
			if m, ok := routerSnap["pricing_models"].([]any); ok {
				parsed := make([]map[string]any, 0, len(m))
				for _, item := range m {
					if obj, ok := item.(map[string]any); ok {
						parsed = append(parsed, obj)
					}
				}
				if len(parsed) > 0 {
					pricingRaw = parsed
				}
			}
		}
	}

	pricingModels := make([]teamhubagentapi.AgentPrivacyPricingModel, 0, len(pricingRaw))
	for _, item := range pricingRaw {
		modelID := strings.TrimSpace(localAiString(item, "modelId"))
		if modelID == "" {
			modelID = strings.TrimSpace(localAiString(item, "model_id"))
		}
		displayName := strings.TrimSpace(localAiString(item, "displayName"))
		if displayName == "" {
			displayName = strings.TrimSpace(localAiString(item, "display_name"))
		}
		if modelID == "" {
			continue
		}
		if displayName == "" {
			displayName = modelID
		}
		pricingModels = append(pricingModels, teamhubagentapi.AgentPrivacyPricingModel{
			ModelId:             modelID,
			DisplayName:         displayName,
			InputUsdPerMillion:  float32(localAiFloat64(item, "inputUsdPerMillion", "input_usd_per_million")),
			OutputUsdPerMillion: float32(localAiFloat64(item, "outputUsdPerMillion", "output_usd_per_million")),
		})
	}
	monthKey := strings.TrimSpace(localAiString(savingsMap, "monthKey"))
	if monthKey == "" {
		monthKey = time.Now().UTC().Format("2006-01")
	}
	refModel := strings.TrimSpace(localAiString(savingsMap, "referenceModelId"))
	if refModel == "" {
		refModel = referenceModelID
	}
	return teamhubagentapi.AgentPrivacySavingsResponse{
		ComputerId:           computerID,
		MonthKey:             monthKey,
		ReferenceModelId:     refModel,
		MonthSavedUsd:        float32(localAiFloat64(savingsMap, "month_saved_usd")),
		TotalSavedTokens:     localAiNonNegInt64(savingsMap, "total_saved_tokens"),
		LocalOffloadRatioPct: float32(localAiFloat64(savingsMap, "local_offload_ratio_pct")),
		MonthCloudSpentUsd:   float32(localAiFloat64(savingsMap, "month_cloud_spent_usd")),
		TotalLocalCalls:      localAiNonNegInt64(savingsMap, "total_local_calls"),
		TotalCloudCalls:      localAiNonNegInt64(savingsMap, "total_cloud_calls"),
		TotalEscalatedCalls:  localAiNonNegInt64(savingsMap, "total_escalated_calls"),
		PricingModels:        pricingModels,
	}
}

func (a *App) applyPrivacyPolicyUpdate(ctx context.Context, computer agentruntimestate.LocalComputer, next localailab.PrivacyPolicyState) (localailab.PrivacyPolicyState, error) {
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(ctx, computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		return localailab.PrivacyPolicyState{}, err
	}
	cfg.Policy = next
	saved, err := a.localAiLabService().SavePrivacyRouterConfig(ctx, cfg)
	if err != nil {
		return localailab.PrivacyPolicyState{}, err
	}
	if localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()) {
		_, _ = a.dispatchDaemonLocalAiControl(ctx, computer, "update_policy", map[string]any{
			"mode":                       saved.Policy.Mode,
			"block_categories":           saved.Policy.BlockCategories,
			"max_high_risk_before_block": saved.Policy.MaxHighRiskBeforeBlock,
			"local_classifier_enabled":   saved.Policy.LocalClassifierEnabled,
			"classifier_engine":          saved.Policy.ClassifierEngine,
			"ner_endpoint":               saved.Policy.NEREndpoint,
		})
	}
	return saved.Policy, nil
}

func (a *App) applyPrivacyRoutingUpdate(ctx context.Context, computer agentruntimestate.LocalComputer, next localailab.TaskRoutingPolicy) (localailab.TaskRoutingPolicy, error) {
	cfg, err := a.localAiLabService().GetPrivacyRouterConfig(ctx, computer.Owner.TenantID, computer.ComputerID)
	if err != nil {
		return localailab.TaskRoutingPolicy{}, err
	}
	cfg.RoutingPolicies[next.TaskKind] = next
	saved, err := a.localAiLabService().SavePrivacyRouterConfig(ctx, cfg)
	if err != nil {
		return localailab.TaskRoutingPolicy{}, err
	}
	savedPolicy := saved.RoutingPolicies[next.TaskKind]
	_, _ = a.fetchNodeServicesJSON(
		ctx,
		http.MethodPatch,
		"/internal/v1/hybrid-router/routing/"+url.PathEscape(next.TaskKind),
		map[string]any{
			"tier":                         savedPolicy.Tier,
			"latencyBudgetMs":              savedPolicy.LatencyBudgetMs,
			"minConfidence":                savedPolicy.MinConfidence,
			"maxConsecutiveToolErrors":     savedPolicy.MaxConsecutiveToolErrors,
			"maxSchemaRetries":             savedPolicy.MaxSchemaRetries,
			"requirePrivacyAirlockOnCloud": savedPolicy.RequirePrivacyAirlockOnCloud,
		},
		localAiControlTimeout,
	)
	return savedPolicy, nil
}

// isPrivacyPolicyDowngrade returns true whenever the proposed Privacy Airlock
// policy weakens protection compared to the live policy (lower mode strictness,
// turning mode off, disabling local classifier, removing any blocked category,
// or relaxing max_high_risk_before_block).
func isPrivacyPolicyDowngrade(before, after localailab.PrivacyPolicyState) bool {
	if after.Mode == "off" {
		return true
	}
	if privacyPolicyModeRank[after.Mode] < privacyPolicyModeRank[before.Mode] {
		return true
	}
	if before.LocalClassifierEnabled && !after.LocalClassifierEnabled {
		return true
	}
	afterSet := make(map[string]struct{}, len(after.BlockCategories))
	for _, cat := range after.BlockCategories {
		afterSet[strings.TrimSpace(cat)] = struct{}{}
	}
	for _, cat := range before.BlockCategories {
		if _, kept := afterSet[strings.TrimSpace(cat)]; !kept {
			return true
		}
	}
	if before.MaxHighRiskBeforeBlock > 0 && after.MaxHighRiskBeforeBlock == 0 {
		return true
	}
	if after.MaxHighRiskBeforeBlock > before.MaxHighRiskBeforeBlock {
		return true
	}
	return false
}

// isPrivacyRoutingDowngrade returns true whenever the proposed routing policy
// moves a task kind toward less local/airlocked execution or turns off cloud
// airlock protection.
func isPrivacyRoutingDowngrade(before, after localailab.TaskRoutingPolicy, requestedAirlock *bool) bool {
	if after.Tier == "cloud_direct" {
		return true
	}
	if privacyRoutingTierRank[after.Tier] < privacyRoutingTierRank[before.Tier] {
		return true
	}
	if !after.RequirePrivacyAirlockOnCloud && after.Tier != "local_only" {
		return true
	}
	if before.RequirePrivacyAirlockOnCloud && !after.RequirePrivacyAirlockOnCloud {
		return true
	}
	if requestedAirlock != nil && !*requestedAirlock && after.Tier != "local_only" {
		return true
	}
	if after.Tier == "local_first_escalate" && (after.MinConfidence > before.MinConfidence ||
		(before.LatencyBudgetMs > 0 && after.LatencyBudgetMs > 0 && after.LatencyBudgetMs < before.LatencyBudgetMs) ||
		after.MaxConsecutiveToolErrors < before.MaxConsecutiveToolErrors ||
		after.MaxSchemaRetries < before.MaxSchemaRetries) {
		return true
	}
	return false
}

func validatePrivacyConfigCandidate(cfg localailab.PrivacyRouterConfig) (localailab.PrivacyRouterConfig, error) {
	// Dry-run validation using an ephemeral in-memory service instance.
	return localailab.NewService(nil).SavePrivacyRouterConfig(context.Background(), cfg)
}

func buildPrivacyPolicyDiff(before, after localailab.PrivacyPolicyState) []typedcard.CliActionDiffItem {
	var diff []typedcard.CliActionDiffItem
	if before.Mode != after.Mode {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "privacy_mode", Before: before.Mode, After: after.Mode})
	}
	if before.LocalClassifierEnabled != after.LocalClassifierEnabled {
		diff = append(diff, typedcard.CliActionDiffItem{
			Field:  "local_classifier_enabled",
			Before: strconv.FormatBool(before.LocalClassifierEnabled),
			After:  strconv.FormatBool(after.LocalClassifierEnabled),
		})
	}
	if before.MaxHighRiskBeforeBlock != after.MaxHighRiskBeforeBlock {
		diff = append(diff, typedcard.CliActionDiffItem{
			Field:  "max_high_risk_before_block",
			Before: strconv.Itoa(before.MaxHighRiskBeforeBlock),
			After:  strconv.Itoa(after.MaxHighRiskBeforeBlock),
		})
	}
	beforeCats := strings.Join(sortedCopy(before.BlockCategories), ",")
	afterCats := strings.Join(sortedCopy(after.BlockCategories), ",")
	if beforeCats != afterCats {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "block_categories", Before: beforeCats, After: afterCats})
	}
	if len(diff) == 0 {
		diff = append(diff, typedcard.CliActionDiffItem{Field: "privacy_mode", Before: before.Mode, After: after.Mode})
	}
	return diff
}

func buildPrivacyPolicyCommandPreview(req teamhubagentapi.AgentPrivacyPolicySetRequest) string {
	parts := []string{"teamhub privacy policy set"}
	if req.Mode != nil {
		parts = append(parts, "--mode", string(*req.Mode))
	}
	if req.LocalClassifierEnabled != nil {
		parts = append(parts, "--local-classifier", strconv.FormatBool(*req.LocalClassifierEnabled))
	}
	if req.MaxHighRiskBeforeBlock != nil {
		parts = append(parts, "--max-high-risk", strconv.Itoa(*req.MaxHighRiskBeforeBlock))
	}
	if req.BlockCategories != nil {
		parts = append(parts, "--block-categories", strings.Join(*req.BlockCategories, ","))
	}
	return strings.Join(parts, " ")
}

func maskGlossaryTermForDisplay(term string) string {
	runes := []rune(strings.TrimSpace(term))
	n := len(runes)
	if n == 0 {
		return "[empty]"
	}
	if n <= 2 {
		return fmt.Sprintf("*** (len %d)", n)
	}
	return fmt.Sprintf("%c***%c (len %d)", runes[0], runes[n-1], n)
}

func privacyPolicyFingerprint(p localailab.PrivacyPolicyState) string {
	normalized := p
	normalized.BlockCategories = sortedCopy(p.BlockCategories)
	raw, _ := json.Marshal(normalized)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func privacyRoutingFingerprint(r localailab.TaskRoutingPolicy) string {
	raw, _ := json.Marshal(r)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func privacyGlossaryFingerprint(entries []localailab.GlossaryEntry) string {
	raw, _ := json.Marshal(entries)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func toAgentPrivacyPolicyState(p localailab.PrivacyPolicyState) teamhubagentapi.AgentPrivacyPolicyState {
	cats := p.BlockCategories
	if cats == nil {
		cats = []string{}
	}
	return teamhubagentapi.AgentPrivacyPolicyState{
		Mode:                   teamhubagentapi.AgentPrivacyPolicyMode(p.Mode),
		BlockCategories:        cats,
		MaxHighRiskBeforeBlock: p.MaxHighRiskBeforeBlock,
		LocalClassifierEnabled: p.LocalClassifierEnabled,
	}
}

func toAgentPrivacyRoutingEntry(r localailab.TaskRoutingPolicy) teamhubagentapi.AgentPrivacyRoutingEntry {
	return teamhubagentapi.AgentPrivacyRoutingEntry{
		TaskKind:                     teamhubagentapi.AgentPrivacyTaskKind(r.TaskKind),
		Tier:                         teamhubagentapi.AgentPrivacyRoutingTier(r.Tier),
		LatencyBudgetMs:              r.LatencyBudgetMs,
		MinConfidence:                float32(r.MinConfidence),
		MaxConsecutiveToolErrors:     r.MaxConsecutiveToolErrors,
		MaxSchemaRetries:             r.MaxSchemaRetries,
		RequirePrivacyAirlockOnCloud: r.RequirePrivacyAirlockOnCloud,
	}
}

func sortedCopy(items []string) []string {
	out := make([]string, len(items))
	copy(out, items)
	slices.Sort(out)
	return out
}

func derefBool(v *bool) bool {
	if v == nil {
		return false
	}
	return *v
}

func localAiString(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return v
}

func localAiFloat64(m map[string]any, keys ...string) float64 {
	for _, key := range keys {
		raw, exists := m[key]
		if !exists || raw == nil {
			continue
		}
		switch v := raw.(type) {
		case float64:
			if v > 0 {
				return v
			}
			return 0
		case float32:
			if v > 0 {
				return float64(v)
			}
			return 0
		case int:
			if v > 0 {
				return float64(v)
			}
			return 0
		case int64:
			if v > 0 {
				return float64(v)
			}
			return 0
		case json.Number:
			if f, err := v.Float64(); err == nil && f > 0 {
				return f
			}
		}
	}
	return 0
}

func clampUTF8(s string, maxRunes int) string {
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	return string([]rune(s)[:maxRunes])
}
