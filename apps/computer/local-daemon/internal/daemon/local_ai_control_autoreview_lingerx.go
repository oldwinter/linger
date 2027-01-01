package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	ar "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/autoreview"
	lt "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	arperm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

const (
	actionAutoReviewStatus         = "autoreview_status"
	actionAutoReviewUpdateConfig   = "autoreview_update_config"
	actionAutoReviewUpsertRule     = "autoreview_upsert_rule"
	actionAutoReviewDeleteRule     = "autoreview_delete_rule"
	actionAutoReviewResetBreaker   = "autoreview_reset_breaker"
	actionAutoReviewRecordApproval = "autoreview_record_approval"
	actionAutoReviewRevokeAutonomy = "autoreview_revoke_autonomy"
	actionAutoReviewEvaluate       = "autoreview_evaluate"
	ollamaProbeCacheTTL            = 5 * time.Second
)

// AutoReviewGate returns the controller's live local Auto-review Gate, creating
// a default instance on demand if needed.
func (c *LocalAiController) AutoReviewGate() *ar.Gate {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ensureAutoReviewGateLocked()
}

func (c *LocalAiController) ensureAutoReviewGateLocked() *ar.Gate {
	if c.autoReview == nil {
		c.autoReview = ar.NewGate(ar.GateOptions{
			StateDir:      c.stateDir,
			ModelResolver: c.resolveLocalAutoReviewModel,
			Now:           c.now,
		})
	}
	return c.autoReview
}

func (c *LocalAiController) reloadAutoReviewStateDir(stateDir string) {
	if c == nil || strings.TrimSpace(stateDir) == "" {
		return
	}
	c.mu.Lock()
	var existingOrg *privacy.OrgPolicy
	if c.enterprise != nil && c.enterprise.orgPolicy != nil {
		cp := c.enterprise.orgPolicy.Clone()
		existingOrg = &cp
	}
	gate := ar.NewGate(ar.GateOptions{
		StateDir:      stateDir,
		ModelResolver: c.resolveLocalAutoReviewModel,
		Now:           c.now,
	})
	c.autoReview = gate
	c.mu.Unlock()
	if existingOrg != nil {
		c.syncAutoReviewEnterpriseLock(existingOrg, nil)
	}
}

// resolveLocalAutoReviewModel locates a strictly loopback-only local small
// model without ever triggering a cold download or cloud network call:
//  1. An already-loaded ("hot") loopback model from Linger's LocalModels
//     snapshot (oMLX / PolyStrata / Pi local Qwen).
//  2. A running loopback Ollama instance on http://127.0.0.1:11434.
func (c *LocalAiController) resolveLocalAutoReviewModel(ctx context.Context, _ ar.LocalModelConfig) (ar.LoopbackModelTarget, bool) {
	if c == nil {
		return ar.LoopbackModelTarget{}, false
	}
	c.mu.RLock()
	snapFn := c.localModelsSnapshot
	authFn := c.localModelAuthLookup
	explicitDescPath := c.omlxDescriptorPath
	extGateway := c.externalGateway
	stateDir := c.stateDir
	c.mu.RUnlock()

	if snapFn != nil {
		if row, baseURL, modelName, ok := selectHotLoopbackClassifierModel(snapFn()); ok && ar.IsLoopbackURL(baseURL) {
			servedModel, apiKey := resolveHotClassifierAuth(row, baseURL, modelName, authFn, explicitDescPath, extGateway, stateDir)
			provider := strings.TrimSpace(row.Engine)
			if provider == "" {
				provider = "omlx"
			}
			return ar.LoopbackModelTarget{
				Provider:    provider,
				BaseURL:     baseURL,
				ModelID:     servedModel,
				APIKey:      apiKey,
				Format:      "openai",
				HotInMemory: true,
			}, true
		}
	}

	return c.probeLoopbackOllamaCached(ctx)
}

func (c *LocalAiController) probeLoopbackOllamaCached(ctx context.Context) (ar.LoopbackModelTarget, bool) {
	c.mu.RLock()
	nowFn := c.now
	probeFn := c.ollamaProbeFn
	c.mu.RUnlock()
	if nowFn == nil {
		nowFn = time.Now
	}

	c.ollamaProbeMu.Lock()
	defer c.ollamaProbeMu.Unlock()
	now := nowFn()
	if c.ollamaProbeCached && now.Sub(c.ollamaProbeAt) < ollamaProbeCacheTTL {
		return c.ollamaProbeTarget, c.ollamaProbeOK
	}
	var (
		target ar.LoopbackModelTarget
		ok     bool
	)
	if probeFn != nil {
		target, ok = probeFn(ctx)
	} else {
		target, ok = ar.ProbeLoopbackOllama(ctx, nil)
	}
	if ctx == nil || ctx.Err() == nil {
		c.ollamaProbeCached = true
		c.ollamaProbeAt = nowFn()
		c.ollamaProbeTarget = target
		c.ollamaProbeOK = ok
	}
	return target, ok
}

func (c *LocalAiController) syncAutoReviewEnterpriseLock(org *privacy.OrgPolicy, rawPayload json.RawMessage) {
	gate := c.AutoReviewGate()
	if gate == nil {
		return
	}
	if org == nil {
		gate.SetEnterpriseLock(ar.EnterpriseLock{})
		return
	}
	lock := ar.EnterpriseLock{
		Locked:            org.Locked || strings.EqualFold(org.NetworkMode, "strict_airgap"),
		PolicyVersion:     org.Version,
		RequireLocalModel: org.DisallowCloudOverride || strings.EqualFold(org.NetworkMode, "strict_airgap"),
	}
	if len(rawPayload) > 0 {
		var envelope struct {
			AutoReviewLock *ar.EnterpriseLock `json:"autoreview_lock"`
			OrgPolicy      *struct {
				AutoReviewLock *ar.EnterpriseLock `json:"autoreview_lock"`
			} `json:"org_policy"`
		}
		if json.Unmarshal(rawPayload, &envelope) == nil {
			ext := envelope.AutoReviewLock
			if ext == nil && envelope.OrgPolicy != nil {
				ext = envelope.OrgPolicy.AutoReviewLock
			}
			if ext != nil {
				lock.Locked = lock.Locked || ext.Locked
				if strings.TrimSpace(ext.PolicyVersion) != "" {
					lock.PolicyVersion = strings.TrimSpace(ext.PolicyVersion)
				}
				lock.LockedAskFirstCategories = append([]string(nil), ext.LockedAskFirstCategories...)
				lock.LockedBlockCategories = append([]string(nil), ext.LockedBlockCategories...)
				lock.DisableGraduatedAutonomy = ext.DisableGraduatedAutonomy
				lock.RequireLocalModel = lock.RequireLocalModel || ext.RequireLocalModel
				lock.MaxOutboundRequestsPerMinute = ext.MaxOutboundRequestsPerMinute
				lock.MaxOutboundRequestsPerHour = ext.MaxOutboundRequestsPerHour
				lock.MaxConsecutiveErrors = ext.MaxConsecutiveErrors
			}
		}
	}
	gate.SetEnterpriseLock(lock)
}

// CheckOutboundDomain implements lt.OutboundBreaker for browser tool calls.
func (c *LocalAiController) CheckOutboundDomain(rawTarget string, consume bool) (bool, string) {
	gate := c.AutoReviewGate()
	if gate == nil {
		return true, ""
	}
	res := gate.CheckOutbound(rawTarget, consume)
	return res.Allowed, res.Message
}

// RecordOutboundHTTPStatus implements lt.OutboundBreaker for browser 429/403 tracking.
func (c *LocalAiController) RecordOutboundHTTPStatus(rawTarget string, statusCode int, retryAfter time.Duration) {
	gate := c.AutoReviewGate()
	if gate == nil {
		return
	}
	gate.RecordOutboundOutcome(rawTarget, statusCode, retryAfter)
}

var _ lt.OutboundBreaker = (*LocalAiController)(nil)

type permissionAutoReviewAdapter struct {
	gate *ar.Gate
}

// NewPermissionAutoReviewer returns a arperm.AutoReviewer adapter backed by
// this controller's live local Auto-review Gate.
func (c *LocalAiController) NewPermissionAutoReviewer() arperm.AutoReviewer {
	gate := c.AutoReviewGate()
	if gate == nil {
		return nil
	}
	return &permissionAutoReviewAdapter{gate: gate}
}

func (a *permissionAutoReviewAdapter) ReviewTool(ctx context.Context, req arperm.Request) arperm.AutoReviewOutcome {
	if a == nil || a.gate == nil {
		return arperm.AutoReviewOutcome{}
	}
	evalReq := ar.EvalRequest{
		Surface:   req.Action.Surface,
		Tool:      req.Action.Tool,
		Command:   req.Action.Command,
		Input:     req.Action.Input,
		Workspace: req.Environment.Workspace,
		Subagent:  req.Action.Subagent,
	}
	if req.Evidence != nil && req.Evidence.Browser != nil {
		evalReq.TargetURL = req.Evidence.Browser.URL
		evalReq.TargetRole = req.Evidence.Browser.TargetRole
		evalReq.TargetName = req.Evidence.Browser.TargetName
	}
	if req.Evidence != nil && req.Evidence.Desktop != nil && len(req.Evidence.Desktop.Targets) > 0 {
		evalReq.TargetRole = req.Evidence.Desktop.Targets[0].Role
		evalReq.TargetName = req.Evidence.Desktop.Targets[0].Name
	}
	if len(req.Transcript) > 0 {
		evalReq.Transcript = make([]ar.TranscriptSnippet, 0, len(req.Transcript))
		for _, entry := range req.Transcript {
			evalReq.Transcript = append(evalReq.Transcript, ar.TranscriptSnippet{
				Kind: entry.Kind,
				Tool: entry.Tool,
				Text: entry.Text,
			})
		}
	}

	verdict := a.gate.Evaluate(ctx, evalReq)
	hint := &arperm.AutoReviewHint{
		Decision:              string(verdict.Decision),
		RiskTier:              string(verdict.RiskTier),
		ActionCategory:        verdict.ActionCategory,
		IrreversibleBoundary:  string(verdict.IrreversibleBoundary),
		ReasonCode:            verdict.ReasonCode,
		Rationale:             verdict.Rationale,
		Engine:                string(verdict.Engine),
		LocalZeroEgress:       verdict.LocalZeroEgress,
		ModelID:               verdict.ModelID,
		InjectionDetected:     verdict.InjectionDetected,
		InjectionSignals:      verdict.InjectionSignals,
		EnterpriseLocked:      verdict.EnterpriseLocked,
		CanRemember:           verdict.CanRemember,
		CleanApprovalStreak:   verdict.CleanApprovalStreak,
		SuggestAutoAllow:      verdict.SuggestAutoAllow,
		CircuitBreakerTripped: verdict.CircuitBreakerTripped,
		CircuitBreakerTarget:  verdict.CircuitBreakerTarget,
		CircuitBreakerRetryAt: verdict.CircuitBreakerRetryAt,
	}

	explicitAllow := verdict.Decision == ar.DecisionAllow &&
		verdict.ActionCategory != "connected_app.github.server_gated" &&
		(verdict.Engine == ar.EngineLocalModel ||
			verdict.ReasonCode == "personal_rule_allow_auto" ||
			verdict.ReasonCode == "graduated_autonomy_allowed" ||
			verdict.ReasonCode == "graduated_autonomy_local_verified")

	return arperm.AutoReviewOutcome{
		Decision:      string(verdict.Decision),
		Message:       verdict.Rationale,
		Hint:          hint,
		ExplicitAllow: explicitAllow,
	}
}

func (c *LocalAiController) executeAutoReviewAction(ctx context.Context, action string, rawPayload json.RawMessage) (map[string]any, error) {
	gate := c.AutoReviewGate()
	if gate == nil {
		return nil, errors.New("autoreview gate is unavailable")
	}

	switch action {
	case actionAutoReviewStatus:
		return autoReviewStructToMap(gate.Status(ctx))

	case actionAutoReviewUpdateConfig:
		current := gate.Status(ctx).Config
		var patch struct {
			Enabled    *bool `json:"enabled"`
			LocalModel *struct {
				PreferLocalModel *bool   `json:"prefer_local_model"`
				EndpointURL      *string `json:"endpoint_url"`
				ModelID          *string `json:"model_id"`
				TimeoutMs        *int    `json:"timeout_ms"`
			} `json:"local_model"`
			CircuitBreaker *struct {
				Enabled                   *bool `json:"enabled"`
				MaxRequestsPerMinute      *int  `json:"max_requests_per_minute"`
				MaxRequestsPerHour        *int  `json:"max_requests_per_hour"`
				ConsecutiveErrorThreshold *int  `json:"consecutive_error_threshold"`
				BaseCooldownSeconds       *int  `json:"base_cooldown_seconds"`
				MaxCooldownSeconds        *int  `json:"max_cooldown_seconds"`
			} `json:"circuit_breaker"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &patch); err != nil {
				return nil, errors.New("invalid autoreview_update_config payload")
			}
		}
		if patch.Enabled != nil {
			current.Enabled = *patch.Enabled
		}
		if patch.LocalModel != nil {
			if patch.LocalModel.PreferLocalModel != nil {
				current.LocalModel.PreferLocalModel = *patch.LocalModel.PreferLocalModel
			}
			if patch.LocalModel.EndpointURL != nil {
				current.LocalModel.EndpointURL = *patch.LocalModel.EndpointURL
			}
			if patch.LocalModel.ModelID != nil {
				current.LocalModel.ModelID = *patch.LocalModel.ModelID
			}
			if patch.LocalModel.TimeoutMs != nil {
				current.LocalModel.TimeoutMs = *patch.LocalModel.TimeoutMs
			}
		}
		if patch.CircuitBreaker != nil {
			if patch.CircuitBreaker.Enabled != nil {
				current.CircuitBreaker.Enabled = *patch.CircuitBreaker.Enabled
			}
			if patch.CircuitBreaker.MaxRequestsPerMinute != nil {
				current.CircuitBreaker.MaxRequestsPerMinute = *patch.CircuitBreaker.MaxRequestsPerMinute
			}
			if patch.CircuitBreaker.MaxRequestsPerHour != nil {
				current.CircuitBreaker.MaxRequestsPerHour = *patch.CircuitBreaker.MaxRequestsPerHour
			}
			if patch.CircuitBreaker.ConsecutiveErrorThreshold != nil {
				current.CircuitBreaker.ConsecutiveErrorThreshold = *patch.CircuitBreaker.ConsecutiveErrorThreshold
			}
			if patch.CircuitBreaker.BaseCooldownSeconds != nil {
				current.CircuitBreaker.BaseCooldownSeconds = *patch.CircuitBreaker.BaseCooldownSeconds
			}
			if patch.CircuitBreaker.MaxCooldownSeconds != nil {
				current.CircuitBreaker.MaxCooldownSeconds = *patch.CircuitBreaker.MaxCooldownSeconds
			}
		}
		saved, err := gate.UpdateConfig(current)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"config":             saved,
			"local_model_status": gate.Status(ctx).LocalModelStatus,
		}, nil

	case actionAutoReviewUpsertRule:
		var rule ar.PersonalRule
		if err := json.Unmarshal(rawPayload, &rule); err != nil {
			return nil, errors.New("invalid autoreview_upsert_rule payload")
		}
		saved, err := gate.UpsertRule(rule)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"rule":           saved,
			"personal_rules": gate.Status(ctx).PersonalRules,
		}, nil

	case actionAutoReviewDeleteRule:
		var req struct {
			RuleID string `json:"rule_id"`
		}
		if err := json.Unmarshal(rawPayload, &req); err != nil || strings.TrimSpace(req.RuleID) == "" {
			return nil, errors.New("invalid autoreview_delete_rule payload")
		}
		deleted, err := gate.DeleteRule(req.RuleID)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"deleted":        deleted,
			"rule_id":        strings.TrimSpace(req.RuleID),
			"personal_rules": gate.Status(ctx).PersonalRules,
		}, nil

	case actionAutoReviewResetBreaker:
		var req struct {
			Target string `json:"target"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, errors.New("invalid autoreview_reset_breaker payload")
			}
		}
		cleared := gate.ResetCircuitBreaker(req.Target)
		status := gate.Status(ctx)
		return map[string]any{
			"cleared":                 cleared,
			"target":                  strings.TrimSpace(req.Target),
			"circuit_breaker_alerts":  status.CircuitBreakerAlerts,
			"circuit_breaker_targets": status.CircuitBreakerTargets,
		}, nil

	case actionAutoReviewRecordApproval:
		var req struct {
			Category             string `json:"category"`
			RiskTier             string `json:"risk_tier"`
			IrreversibleBoundary string `json:"irreversible_boundary"`
			Approved             bool   `json:"approved"`
			Remember             bool   `json:"remember"`
			CorrectedOrFailed    bool   `json:"corrected_or_failed"`
		}
		if err := json.Unmarshal(rawPayload, &req); err != nil || strings.TrimSpace(req.Category) == "" {
			return nil, errors.New("invalid autoreview_record_approval payload")
		}
		state, err := gate.RecordApprovalOutcome(
			req.Category,
			ar.RiskTier(strings.TrimSpace(req.RiskTier)),
			ar.IrreversibleBoundary(strings.TrimSpace(req.IrreversibleBoundary)),
			req.Approved,
			req.Remember,
			req.CorrectedOrFailed,
		)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"category_state":      state,
			"autonomy_categories": gate.Status(ctx).AutonomyCategories,
		}, nil

	case actionAutoReviewRevokeAutonomy:
		var req struct {
			Category string `json:"category"`
		}
		if err := json.Unmarshal(rawPayload, &req); err != nil || strings.TrimSpace(req.Category) == "" {
			return nil, errors.New("invalid autoreview_revoke_autonomy payload")
		}
		revoked := gate.RevokeAutonomy(req.Category)
		return map[string]any{
			"revoked":             revoked,
			"category":            strings.TrimSpace(req.Category),
			"autonomy_categories": gate.Status(ctx).AutonomyCategories,
		}, nil

	case actionAutoReviewEvaluate:
		var req ar.EvalRequest
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, errors.New("invalid autoreview_evaluate payload")
		}
		// Evaluation RPC is always a non-mutating dry-run unless explicitly tested.
		req.DryRun = true
		verdict := gate.Evaluate(ctx, req)
		return autoReviewStructToMap(verdict)

	default:
		return nil, errors.New("unsupported autoreview action")
	}
}

func classifyAutoReviewError(err error) (code, message string, ok bool) {
	var lockErr *ar.PolicyLockedError
	if errors.As(err, &lockErr) {
		return lockErr.Code, lockErr.Error(), true
	}
	if errors.Is(err, ar.ErrNonLoopbackEndpoint) {
		return "AUTOREVIEW_NON_LOOPBACK_ENDPOINT", err.Error(), true
	}
	if errors.Is(err, ar.ErrInvalidInput) {
		return "AUTOREVIEW_INVALID", err.Error(), true
	}
	return "", "", false
}

func autoReviewStructToMap(v any) (map[string]any, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}
