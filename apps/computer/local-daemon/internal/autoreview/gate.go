package autoreview

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	maxAuditRingSize       = 64
	defaultPersistDebounce = 500 * time.Millisecond
)

// GateOptions configures a local Auto-review Gate instance.
type GateOptions struct {
	StateDir        string
	ModelResolver   LocalModelResolver
	ModelReviewer   *LocalModelReviewer
	Now             func() time.Time
	PersistDebounce time.Duration
}

// Gate orchestrates LingerX's 3-pillar local risk control:
//  1. Local small-model Auto-review Gate (0 bytes cloud egress; graceful
//     fallback to deterministic security rules + prompt-injection scanner).
//  2. Outbound Rate-Limit Circuit Breaker per domain/service.
//  3. 3-Run Graduated Autonomy with permanent Ask-First locks on irreversible boundaries.
type Gate struct {
	mu              sync.RWMutex
	persistMu       sync.Mutex
	debounceMu      sync.Mutex
	persistDebounce time.Duration
	persistTimer    *time.Timer
	persistDirty    bool
	persistClosed   bool
	stateDir        string
	now             func() time.Time
	cfg             GateConfig
	enterpriseLock  EnterpriseLock
	rules           []PersonalRule
	breaker         *OutboundCircuitBreaker
	autonomy        *GraduatedAutonomyTracker
	modelReviewer   *LocalModelReviewer
	audits          []AuditRecord
}

// NewGate constructs and restores a persisted local Auto-review Gate.
func NewGate(opts GateOptions) *Gate {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	reviewer := opts.ModelReviewer
	if reviewer == nil {
		reviewer = NewLocalModelReviewer(opts.ModelResolver)
	}
	debounce := opts.PersistDebounce
	if debounce <= 0 {
		debounce = defaultPersistDebounce
	}
	cfg := DefaultGateConfig()
	g := &Gate{
		stateDir:        strings.TrimSpace(opts.StateDir),
		now:             nowFn,
		persistDebounce: debounce,
		cfg:             cfg,
		rules:           []PersonalRule{},
		breaker:         NewOutboundCircuitBreaker(cfg.CircuitBreaker, nowFn),
		autonomy:        NewGraduatedAutonomyTracker(nowFn),
		modelReviewer:   reviewer,
		audits:          []AuditRecord{},
	}
	if persisted, ok := loadPersistedState(g.stateDir); ok {
		g.cfg = normalizeGateConfig(persisted.Config)
		if len(persisted.PersonalRules) > 0 {
			g.rules = slices.Clone(persisted.PersonalRules)
		}
		g.breaker.UpdateConfig(g.cfg.CircuitBreaker)
		g.breaker.ImportSnapshot(persisted.CircuitBreaker)
		g.autonomy.ImportSnapshot(persisted.Autonomy)
	}
	return g
}

func normalizeGateConfig(cfg GateConfig) GateConfig {
	def := DefaultGateConfig()
	if cfg.LocalModel.TimeoutMs <= 0 {
		cfg.LocalModel.TimeoutMs = def.LocalModel.TimeoutMs
	}
	cfg.CircuitBreaker = normalizeCircuitBreakerConfig(cfg.CircuitBreaker)
	return cfg
}

// SetModelResolver attaches or updates the loopback local-model resolver.
func (g *Gate) SetModelResolver(resolver LocalModelResolver) {
	if g == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.modelReviewer == nil {
		g.modelReviewer = NewLocalModelReviewer(resolver)
	} else {
		g.modelReviewer.Resolver = resolver
	}
}

// SetEnterpriseLock applies the organization's immutable Auto-review policy lock.
func (g *Gate) SetEnterpriseLock(lock EnterpriseLock) {
	if g == nil {
		return
	}
	g.mu.Lock()
	g.enterpriseLock = EnterpriseLock{
		Locked:                       lock.Locked,
		PolicyVersion:                strings.TrimSpace(lock.PolicyVersion),
		LockedAskFirstCategories:     normalizeCategoryList(lock.LockedAskFirstCategories),
		LockedBlockCategories:        normalizeCategoryList(lock.LockedBlockCategories),
		DisableGraduatedAutonomy:     lock.DisableGraduatedAutonomy,
		RequireLocalModel:            lock.RequireLocalModel,
		MaxOutboundRequestsPerMinute: lock.MaxOutboundRequestsPerMinute,
		MaxOutboundRequestsPerHour:   lock.MaxOutboundRequestsPerHour,
		MaxConsecutiveErrors:         lock.MaxConsecutiveErrors,
	}
	g.cfg = ClampConfigWithEnterpriseLock(g.cfg, g.enterpriseLock)
	g.breaker.UpdateConfig(g.cfg.CircuitBreaker)
	g.mu.Unlock()
}

// Breaker exposes the underlying OutboundCircuitBreaker for direct browser/HTTP hooks.
func (g *Gate) Breaker() *OutboundCircuitBreaker {
	if g == nil {
		return nil
	}
	return g.breaker
}

// CheckOutbound checks and consumes outbound rate-limit budget for rawTarget,
// persisting trips immediately and coalescing routine counter updates.
func (g *Gate) CheckOutbound(rawTarget string, consume bool) CircuitCheckResult {
	if g == nil || g.breaker == nil {
		return CircuitCheckResult{Allowed: true}
	}
	res := g.breaker.CheckAndConsume(rawTarget, consume)
	if !res.Allowed {
		g.persistBestEffort()
	} else if consume {
		g.schedulePersist()
	}
	return res
}

// RecordOutboundOutcome records an HTTP status code (such as 429 or 403) for
// rawTarget and trips the circuit breaker with exponential backoff when needed.
func (g *Gate) RecordOutboundOutcome(rawTarget string, statusCode int, retryAfter time.Duration) *BreakerAlert {
	if g == nil || g.breaker == nil {
		return nil
	}
	alert := g.breaker.RecordOutcome(rawTarget, statusCode, retryAfter)
	// Persist waits and halts immediately. Coalesce successful streak resets.
	if alert != nil || statusCode == 429 || statusCode == 408 || statusCode >= 500 {
		g.persistBestEffort()
	} else {
		g.schedulePersist()
	}
	return alert
}

// ResetCircuitBreaker manually recovers one tripped target or all targets.
func (g *Gate) ResetCircuitBreaker(rawTarget string) int {
	if g == nil || g.breaker == nil {
		return 0
	}
	cleared := g.breaker.ResetTarget(rawTarget)
	g.persistBestEffort()
	return cleared
}

// UpdateConfig updates GateConfig after verifying no Enterprise Policy Lock is weakened.
func (g *Gate) UpdateConfig(next GateConfig) (GateConfig, error) {
	if g == nil {
		return GateConfig{}, ErrInvalidInput
	}
	if strings.TrimSpace(next.LocalModel.EndpointURL) != "" && !IsLoopbackURL(next.LocalModel.EndpointURL) {
		return GateConfig{}, ErrNonLoopbackEndpoint
	}
	next = normalizeGateConfig(next)

	g.mu.Lock()
	if err := ValidateConfigAgainstEnterpriseLock(next, g.enterpriseLock); err != nil {
		g.mu.Unlock()
		return GateConfig{}, err
	}
	g.cfg = ClampConfigWithEnterpriseLock(next, g.enterpriseLock)
	g.breaker.UpdateConfig(g.cfg.CircuitBreaker)
	saved := g.cfg
	g.mu.Unlock()

	g.persistBestEffort()
	return saved, nil
}

// UpsertRule adds or updates a personal natural-language review rule.
func (g *Gate) UpsertRule(rule PersonalRule) (PersonalRule, error) {
	if g == nil {
		return PersonalRule{}, ErrInvalidInput
	}
	validated, err := ValidatePersonalRule(rule)
	if err != nil {
		return PersonalRule{}, err
	}

	g.mu.Lock()
	if err := ValidateRuleAgainstEnterpriseLock(validated, g.enterpriseLock); err != nil {
		g.mu.Unlock()
		return PersonalRule{}, err
	}
	nowStr := g.now().UTC().Format(time.RFC3339)
	if validated.ID == "" {
		validated.ID = generateID("rule")
		validated.CreatedAt = nowStr
	}
	validated.UpdatedAt = nowStr

	replaced := false
	for i := range g.rules {
		if g.rules[i].ID == validated.ID {
			if g.rules[i].Source == "enterprise" {
				g.mu.Unlock()
				return PersonalRule{}, &PolicyLockedError{
					Code:   ErrorCodePolicyLocked,
					Field:  "rules." + validated.ID,
					Reason: "organization rules cannot be modified by members",
				}
			}
			if validated.CreatedAt == "" {
				validated.CreatedAt = g.rules[i].CreatedAt
			}
			g.rules[i] = validated
			replaced = true
			break
		}
	}
	if !replaced {
		if len(g.rules) >= maxPersonalRules {
			g.mu.Unlock()
			return PersonalRule{}, fmt.Errorf("%w: maximum personal rule limit (%d) reached", ErrInvalidInput, maxPersonalRules)
		}
		g.rules = append(g.rules, validated)
	}
	g.mu.Unlock()

	g.persistBestEffort()
	return validated, nil
}

// DeleteRule removes a personal review rule by ID. Enterprise rules cannot be deleted.
func (g *Gate) DeleteRule(ruleID string) (bool, error) {
	if g == nil {
		return false, ErrInvalidInput
	}
	id := strings.TrimSpace(ruleID)
	if id == "" {
		return false, ErrInvalidInput
	}
	g.mu.Lock()
	idx := -1
	for i := range g.rules {
		if g.rules[i].ID == id {
			if g.rules[i].Source == "enterprise" {
				g.mu.Unlock()
				return false, &PolicyLockedError{
					Code:   ErrorCodePolicyLocked,
					Field:  "rules." + id,
					Reason: "organization rules cannot be deleted by members",
				}
			}
			idx = i
			break
		}
	}
	if idx < 0 {
		g.mu.Unlock()
		return false, nil
	}
	g.rules = append(g.rules[:idx], g.rules[idx+1:]...)
	g.mu.Unlock()

	g.persistBestEffort()
	return true, nil
}

// RecordApprovalOutcome updates 3-run graduated autonomy state after a human
// approves, remembers, or denies/corrects an action category.
func (g *Gate) RecordApprovalOutcome(
	category string,
	riskTier RiskTier,
	boundary IrreversibleBoundary,
	approved bool,
	remember bool,
	correctedOrFailed bool,
) (AutonomyCategoryState, error) {
	if g == nil {
		return AutonomyCategoryState{}, ErrInvalidInput
	}
	g.mu.RLock()
	lock := g.enterpriseLock
	g.mu.RUnlock()

	state, err := g.autonomy.RecordDecision(category, riskTier, boundary, approved, remember, correctedOrFailed, lock)
	if err != nil {
		return AutonomyCategoryState{}, err
	}
	g.persistBestEffort()
	return state, nil
}

// RevokeAutonomy revokes automatic approval for category and resets its streak.
func (g *Gate) RevokeAutonomy(category string) bool {
	if g == nil {
		return false
	}
	ok := g.autonomy.Revoke(category)
	if ok {
		g.persistBestEffort()
	}
	return ok
}

// Evaluate runs the complete local Auto-review Gate on one tool call.
// Decisions are strictly orthogonal to T01's payload hash lock (allow | ask | block).
func (g *Gate) Evaluate(ctx context.Context, req EvalRequest) Verdict {
	started := g.now()
	class := ClassifyAction(req)

	g.mu.RLock()
	cfg := g.cfg
	lock := g.enterpriseLock
	rules := slices.Clone(g.rules)
	reviewer := g.modelReviewer
	g.mu.RUnlock()

	autonomyState := g.autonomy.Inspect(class, lock)
	irreversible := IsIrreversibleCategory(class.ActionCategory, class.IrreversibleBoundary)
	enterpriseLockedCat := isCategoryLockedByEnterprise(class.ActionCategory, lock)

	verdict := Verdict{
		Decision:             class.DefaultDecision,
		RiskTier:             class.RiskTier,
		ActionCategory:       class.ActionCategory,
		IrreversibleBoundary: class.IrreversibleBoundary,
		ReasonCode:           class.ReasonCode,
		Rationale:            class.Rationale,
		Engine:               EngineDeterministicFallback,
		LocalZeroEgress:      true,
		EnterpriseLocked:     enterpriseLockedCat || (lock.Locked && lock.DisableGraduatedAutonomy),
		CanRemember:          !autonomyState.LockedAskFirst && !irreversible,
		CleanApprovalStreak:  autonomyState.CleanApprovalStreak,
		SuggestAutoAllow:     autonomyState.SuggestAutoAllow,
	}

	finalize := func(v Verdict) Verdict {
		v.LatencyMs = max(int64(0), g.now().Sub(started).Milliseconds())
		if !req.DryRun {
			g.recordAudit(req, v, class.TargetDomain)
		}
		return v
	}

	// 1. Outbound Rate-Limit Circuit Breaker runs first for any external domain
	// or connector target so runaway loops can never slip past and ban accounts.
	if class.TargetDomain != "" && shouldRateLimitSurface(class.Surface) {
		check := g.breaker.CheckAndConsume(class.TargetDomain, !req.DryRun)
		if !check.Allowed {
			verdict.Decision = DecisionBlock
			verdict.ReasonCode = "outbound_circuit_open"
			verdict.Rationale = check.Message
			verdict.CanRemember = false
			verdict.SuggestAutoAllow = false
			verdict.CircuitBreakerTripped = true
			verdict.CircuitBreakerTarget = check.Target
			if !check.CooldownUntil.IsZero() {
				verdict.CircuitBreakerRetryAt = check.CooldownUntil.UTC().Format(time.RFC3339)
			}
			if !req.DryRun {
				g.persistBestEffort()
			}
			return finalize(verdict)
		}
		if !req.DryRun {
			g.schedulePersist()
		}
	}

	if !cfg.Enabled && !lock.Locked {
		verdict.Decision = DecisionAllow
		verdict.ReasonCode = "autoreview_disabled"
		verdict.Rationale = "Local Auto-review Gate is disabled by user preference."
		return finalize(verdict)
	}

	// 2. Enterprise Admin Policy Lock mandatory Block categories.
	for _, blockedCat := range lock.LockedBlockCategories {
		if matchesCategoryPattern(class.ActionCategory, blockedCat) {
			verdict.Decision = DecisionBlock
			verdict.EnterpriseLocked = true
			verdict.CanRemember = false
			verdict.SuggestAutoAllow = false
			verdict.ReasonCode = "enterprise_policy_blocked"
			verdict.Rationale = "Blocked by organization Enterprise Policy Lock."
			return finalize(verdict)
		}
	}

	// 3. Critical deterministic shell/exfiltration blocks.
	if class.DefaultDecision == DecisionBlock {
		verdict.Decision = DecisionBlock
		verdict.CanRemember = false
		verdict.SuggestAutoAllow = false
		return finalize(verdict)
	}

	// 4. Prompt-injection and instruction-hijacking heuristic scan (defense in depth).
	injection := ScanPromptInjection(req)
	if injection.Detected {
		verdict.InjectionDetected = true
		verdict.InjectionSignals = injection.Signals
		verdict.CanRemember = false
		verdict.SuggestAutoAllow = false
		if injection.Critical && (irreversible || class.Surface == "shell" || class.Surface == "connected_app" || class.Surface == "browser") {
			verdict.Decision = DecisionBlock
			verdict.ReasonCode = "prompt_injection_blocked"
			verdict.Rationale = injection.Rationale
			return finalize(verdict)
		}
		verdict.Decision = DecisionAsk
		verdict.ReasonCode = "prompt_injection_review"
		verdict.Rationale = injection.Rationale
		return finalize(verdict)
	}

	// 5. Evaluate structured personal rules (Ask first ALWAYS beats Allow automatically).
	ruleMatch := EvaluatePersonalRules(rules, req, class)
	if ruleMatch.Matched {
		verdict.MatchedRuleID = ruleMatch.Rule.ID
		verdict.MatchedRuleAction = ruleMatch.Rule.Action
		if ruleMatch.Rule.Action == RuleAskFirst {
			verdict.Decision = DecisionAsk
			verdict.ReasonCode = "personal_rule_ask_first"
			verdict.Rationale = "Matched personal Ask-first rule: " + ruleMatch.Rule.Instruction
			return finalize(verdict)
		}
	}

	// 6. Enterprise Admin Policy Lock mandatory Ask-first categories.
	for _, askCat := range lock.LockedAskFirstCategories {
		if matchesCategoryPattern(class.ActionCategory, askCat) {
			verdict.Decision = DecisionAsk
			verdict.EnterpriseLocked = true
			verdict.CanRemember = false
			verdict.SuggestAutoAllow = false
			verdict.ReasonCode = "enterprise_policy_ask_first"
			verdict.Rationale = "Requires confirmation under organization Enterprise Policy Lock."
			return finalize(verdict)
		}
	}

	// 7. High-risk irreversible boundaries are permanently locked to Ask First.
	if irreversible {
		verdict.Decision = DecisionAsk
		verdict.CanRemember = false
		verdict.SuggestAutoAllow = false
		return finalize(verdict)
	}

	// 8. Local small-model Auto-review (strictly 0-byte loopback egress) when ready.
	// Runs whenever prefer_local_model is enabled (or enterprise policy requires
	// a local model) and a loopback model is ready, evaluating natural-language
	// personal rules and subtle prompt injections.
	if reviewer != nil && (cfg.LocalModel.PreferLocalModel || lock.RequireLocalModel) {
		effectiveLocalCfg := cfg.LocalModel
		if lock.RequireLocalModel {
			effectiveLocalCfg.PreferLocalModel = true
		}
		if modelVerdict, target, err := reviewer.Review(ctx, effectiveLocalCfg, req, class, rules); err == nil {
			verdict.Engine = EngineLocalModel
			verdict.LocalZeroEgress = true
			verdict.ModelID = target.ModelID
			if modelVerdict.MatchedRuleID != "" {
				verdict.MatchedRuleID = modelVerdict.MatchedRuleID
				for _, r := range rules {
					if r.ID == modelVerdict.MatchedRuleID {
						verdict.MatchedRuleAction = r.Action
						break
					}
				}
			}
			if modelVerdict.InjectionDetected {
				verdict.InjectionDetected = true
				verdict.CanRemember = false
				verdict.SuggestAutoAllow = false
				verdict.Decision = DecisionBlock
				verdict.ReasonCode = "local_model_prompt_injection"
				verdict.Rationale = nonEmpty(modelVerdict.Rationale, "Local small model detected prompt injection in tool context.")
				return finalize(verdict)
			}
			// Honor strict Ask-first precedence even if model matched an ask_first rule.
			if verdict.MatchedRuleAction == RuleAskFirst {
				verdict.Decision = DecisionAsk
				verdict.ReasonCode = "local_model_rule_ask_first"
				verdict.Rationale = nonEmpty(modelVerdict.Rationale, "Local small model matched a personal Ask-first rule.")
				return finalize(verdict)
			}
			switch modelVerdict.Decision {
			case DecisionBlock:
				verdict.Decision = DecisionBlock
				verdict.CanRemember = false
				verdict.SuggestAutoAllow = false
				verdict.ReasonCode = nonEmpty(modelVerdict.ReasonCode, "local_model_blocked")
				verdict.Rationale = nonEmpty(modelVerdict.Rationale, "Blocked by local Auto-review model.")
				return finalize(verdict)
			case DecisionAsk:
				// Never let graduated autonomy override an explicit local-model Ask warning.
				verdict.Decision = DecisionAsk
				verdict.ReasonCode = nonEmpty(modelVerdict.ReasonCode, "local_model_ask")
				verdict.Rationale = nonEmpty(modelVerdict.Rationale, "Local Auto-review model requests confirmation.")
				return finalize(verdict)
			case DecisionAllow:
				if class.RiskTier == RiskHigh || class.RiskTier == RiskIrreversible ||
					modelVerdict.RiskTier == RiskHigh || modelVerdict.RiskTier == RiskIrreversible {
					verdict.Decision = DecisionAsk
					verdict.CanRemember = false
					verdict.SuggestAutoAllow = false
					verdict.ReasonCode = "high_risk_requires_human_confirmation"
					verdict.Rationale = nonEmpty(modelVerdict.Rationale, "High-risk or irreversible action cannot be auto-allowed by the local model.")
					return finalize(verdict)
				}
				verdict.Decision = DecisionAllow
				verdict.ReasonCode = nonEmpty(modelVerdict.ReasonCode, "local_model_allow")
				verdict.Rationale = nonEmpty(modelVerdict.Rationale, "Approved locally by small Auto-review model with zero cloud egress.")
				return finalize(verdict)
			}
		}
	}

	// 9. Graceful deterministic fallback when no local small model is ready:
	// Enterprise RequireLocalModel always fails closed to Ask when local-model
	// evaluation failed or was unavailable.
	if lock.RequireLocalModel {
		verdict.Decision = DecisionAsk
		verdict.EnterpriseLocked = true
		verdict.CanRemember = false
		verdict.SuggestAutoAllow = false
		verdict.ReasonCode = "enterprise_local_model_required"
		verdict.Rationale = "Organization policy requires a verified local Auto-review model; falling back to confirmation."
		return finalize(verdict)
	}
	// Apply personal allow_automatically rule or remembered 3-run graduated autonomy
	// only for non-high/non-irreversible actions.
	if class.RiskTier != RiskHigh && class.RiskTier != RiskIrreversible {
		if ruleMatch.Matched && ruleMatch.Rule.Action == RuleAllowAutomatically {
			verdict.Decision = DecisionAllow
			verdict.ReasonCode = "personal_rule_allow_auto"
			verdict.Rationale = "Allowed by personal auto-allow rule: " + ruleMatch.Rule.Instruction
			return finalize(verdict)
		}
		if autonomyState.AutoAllowed {
			verdict.Decision = DecisionAllow
			verdict.ReasonCode = "graduated_autonomy_allowed"
			verdict.Rationale = "Allowed automatically via remembered rule for this action category."
			return finalize(verdict)
		}
	}

	return finalize(verdict)
}

// Status returns a complete, secret-free snapshot for Settings UI and diagnostics.
func (g *Gate) Status(ctx context.Context) StatusSnapshot {
	if g == nil {
		return StatusSnapshot{
			Config:                 DefaultGateConfig(),
			IrreversibleBoundaries: slices.Clone(AllIrreversibleBoundaries),
		}
	}
	g.mu.RLock()
	cfg := g.cfg
	lock := g.enterpriseLock
	rules := slices.Clone(g.rules)
	audits := slices.Clone(g.audits)
	reviewer := g.modelReviewer
	g.mu.RUnlock()

	modelStatus := LocalModelStatus{ZeroEgressVerified: true, FallbackReason: "no_ready_local_model"}
	if reviewer != nil {
		modelStatus = reviewer.Status(ctx, cfg.LocalModel)
	}

	return StatusSnapshot{
		Config:                 cfg,
		LocalModelStatus:       modelStatus,
		EnterpriseLock:         lock,
		PersonalRules:          rules,
		CircuitBreakerAlerts:   g.breaker.ActiveAlerts(),
		CircuitBreakerTargets:  g.breaker.TargetStates(),
		AutonomyCategories:     g.autonomy.List(lock),
		IrreversibleBoundaries: slices.Clone(AllIrreversibleBoundaries),
		RecentAudits:           audits,
	}
}

func (g *Gate) recordAudit(req EvalRequest, verdict Verdict, domain string) {
	rec := AuditRecord{
		ID:                   generateID("ar"),
		Timestamp:            g.now().UTC().Format(time.RFC3339),
		Surface:              verdict.ActionCategory,
		Tool:                 req.Tool,
		ActionCategory:       verdict.ActionCategory,
		Decision:             verdict.Decision,
		RiskTier:             verdict.RiskTier,
		IrreversibleBoundary: verdict.IrreversibleBoundary,
		Engine:               verdict.Engine,
		ReasonCode:           verdict.ReasonCode,
		TargetDomain:         domain,
		InjectionDetected:    verdict.InjectionDetected,
		LatencyMs:            verdict.LatencyMs,
	}
	if req.Surface != "" {
		rec.Surface = req.Surface
	}
	g.mu.Lock()
	g.audits = append([]AuditRecord{rec}, g.audits...)
	if len(g.audits) > maxAuditRingSize {
		g.audits = g.audits[:maxAuditRingSize]
	}
	g.mu.Unlock()
}

// Flush synchronously persists any pending coalesced state snapshot.
func (g *Gate) Flush() {
	if g == nil || g.stateDir == "" {
		return
	}
	g.debounceMu.Lock()
	dirty := g.persistDirty
	if g.persistTimer != nil {
		g.persistTimer.Stop()
		g.persistTimer = nil
	}
	g.debounceMu.Unlock()
	if dirty {
		g.persistBestEffort()
	}
}

// Close stops background persistence timers, flushes any dirty snapshot, and
// releases idle loopback HTTP connections owned by the local model reviewer.
func (g *Gate) Close() {
	if g == nil {
		return
	}
	g.debounceMu.Lock()
	g.persistClosed = true
	dirty := g.persistDirty
	if g.persistTimer != nil {
		g.persistTimer.Stop()
		g.persistTimer = nil
	}
	g.debounceMu.Unlock()
	if dirty && g.stateDir != "" {
		g.persistBestEffort()
	}
	g.mu.RLock()
	reviewer := g.modelReviewer
	g.mu.RUnlock()
	if reviewer != nil && reviewer.HTTPClient != nil {
		reviewer.HTTPClient.CloseIdleConnections()
	}
}

func (g *Gate) snapshotState() (string, persistedState) {
	g.mu.RLock()
	state := persistedState{
		Config:         g.cfg,
		PersonalRules:  slices.Clone(g.rules),
		CircuitBreaker: g.breaker.ExportSnapshot(),
		Autonomy:       g.autonomy.ExportSnapshot(),
	}
	stateDir := g.stateDir
	g.mu.RUnlock()
	return stateDir, state
}

func (g *Gate) schedulePersist() {
	if g == nil || g.stateDir == "" {
		return
	}
	g.debounceMu.Lock()
	if g.persistClosed {
		g.debounceMu.Unlock()
		return
	}
	g.persistDirty = true
	if g.persistTimer == nil {
		delay := g.persistDebounce
		if delay <= 0 {
			delay = defaultPersistDebounce
		}
		g.persistTimer = time.AfterFunc(delay, g.flushDebouncedPersist)
	}
	g.debounceMu.Unlock()
}

func (g *Gate) flushDebouncedPersist() {
	g.persistMu.Lock()
	defer g.persistMu.Unlock()
	g.debounceMu.Lock()
	g.persistTimer = nil
	if !g.persistDirty || g.persistClosed {
		g.debounceMu.Unlock()
		return
	}
	g.persistDirty = false
	g.debounceMu.Unlock()

	stateDir, state := g.snapshotState()
	if stateDir == "" {
		return
	}
	if _, err := os.Stat(stateDir); err != nil {
		return
	}
	_ = savePersistedState(stateDir, state)
}

func (g *Gate) persistBestEffort() {
	if g == nil || g.stateDir == "" {
		return
	}
	g.persistMu.Lock()
	defer g.persistMu.Unlock()
	g.debounceMu.Lock()
	if g.persistTimer != nil {
		g.persistTimer.Stop()
		g.persistTimer = nil
	}
	g.persistDirty = false
	g.debounceMu.Unlock()

	stateDir, state := g.snapshotState()
	_ = savePersistedState(stateDir, state)
}

func shouldRateLimitSurface(surface string) bool {
	switch strings.ToLower(strings.TrimSpace(surface)) {
	case "browser", "web", "connected_app", "shell", "automation":
		return true
	default:
		return false
	}
}

func nonEmpty(primary, fallback string) string {
	if strings.TrimSpace(primary) != "" {
		return strings.TrimSpace(primary)
	}
	return fallback
}

func generateID(prefix string) string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("%s-%d", prefix, time.Now().UnixNano())
	}
	return prefix + "-" + hex.EncodeToString(raw[:])
}
