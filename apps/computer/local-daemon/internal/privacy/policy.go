package privacy

import (
	"errors"
	"fmt"
	"sync"
)

// ErrAirlockBlocked is returned when the policy blocks an outbound cloud request
// and the owner either aborts or has not approved an override.
var ErrAirlockBlocked = errors.New("privacy airlock blocked outbound cloud request")

// ErrAirlockFallbackLocal signals that the owner chose to divert a blocked
// cloud request to a local model instead.
var ErrAirlockFallbackLocal = errors.New("privacy airlock diverted request to local model")

// PolicyMode controls the strictness of the 3-tier Privacy Airlock policy engine.
type PolicyMode string

const (
	// PolicyModeOff disables blocking and pseudonymization (pass-through allow).
	PolicyModeOff PolicyMode = "off"
	// PolicyModeStandard pseudonymizes standard PII/secrets and blocks critical secrets,
	// private keys, and restricted contracts/source excerpts for owner decision.
	PolicyModeStandard PolicyMode = "standard"
	// PolicyModeStrict blocks both high-risk and critical findings and pseudonymizes
	// lower-risk personal/network identifiers.
	PolicyModeStrict PolicyMode = "strict"
	// PolicyModePermissive pseudonymizes all detected findings instead of blocking
	// high-risk categories such as PRIVATE_KEY, CONTRACT, or SOURCE_CODE.
	PolicyModePermissive PolicyMode = "permissive"
)

// PolicyConfig configures the 3-tier Privacy Airlock decision engine.
type PolicyConfig struct {
	Mode                        PolicyMode       `json:"mode"`
	BlockCategories             []EntityCategory `json:"block_categories,omitempty"`
	AllowCategories             []EntityCategory `json:"allow_categories,omitempty"`
	MaxHighRiskBeforeBlock      int              `json:"max_high_risk_before_block,omitempty"`
	DefaultDecisionChoices      []DecisionChoice `json:"default_decision_choices,omitempty"`
	PseudonymizeUnknownCategory bool             `json:"pseudonymize_unknown_category,omitempty"`
}

// DefaultPolicyConfig returns Linger's recommended standard 3-tier policy.
func DefaultPolicyConfig() PolicyConfig {
	return PolicyConfig{
		Mode: PolicyModeStandard,
		BlockCategories: []EntityCategory{
			CategoryPrivateKey,
			CategorySourceCode,
			CategoryContract,
		},
		MaxHighRiskBeforeBlock: 0,
		DefaultDecisionChoices: []DecisionChoice{
			DecisionPseudonymizeAndSend,
			DecisionFallbackLocal,
			DecisionAbort,
		},
		PseudonymizeUnknownCategory: true,
	}
}

// PolicyDecision is the structured output of evaluating detector findings.
type PolicyDecision struct {
	Action           PolicyAction           `json:"action"`
	Findings         []Finding              `json:"findings"`
	BlockedFindings  []Finding              `json:"blocked_findings,omitempty"`
	CategoryCounts   map[EntityCategory]int `json:"category_counts"`
	Reason           string                 `json:"reason"`
	AllowedChoices   []DecisionChoice       `json:"allowed_choices,omitempty"`
	HighestRisk      RiskLevel              `json:"highest_risk,omitempty"`
	MaskedCandidates []Finding              `json:"-"`
}

// ResolvedDecision describes the final action after applying an owner Decision Card choice.
type ResolvedDecision struct {
	Action         PolicyAction   `json:"action"`
	Choice         DecisionChoice `json:"choice,omitempty"`
	FallbackLocal  bool           `json:"fallback_local"`
	Aborted        bool           `json:"aborted"`
	FindingsToMask []Finding      `json:"-"`
	Reason         string         `json:"reason"`
}

// PolicyEngine evaluates detected findings into allow, pseudonymize, or block.
type PolicyEngine struct {
	mu      sync.RWMutex
	cfg     PolicyConfig
	orgLock *orgPolicyLock
}

// NewPolicyEngine constructs a PolicyEngine from cfg, applying defaults when empty.
func NewPolicyEngine(cfg PolicyConfig) *PolicyEngine {
	if cfg.Mode == "" {
		cfg = DefaultPolicyConfig()
	}
	if len(cfg.DefaultDecisionChoices) == 0 {
		cfg.DefaultDecisionChoices = []DecisionChoice{
			DecisionPseudonymizeAndSend,
			DecisionFallbackLocal,
			DecisionAbort,
		}
	}
	return &PolicyEngine{cfg: clonePolicyConfig(cfg)}
}

// Config returns a copy of the active policy configuration.
func (e *PolicyEngine) Config() PolicyConfig {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return clonePolicyConfig(e.cfg)
}

// UpdateConfig replaces the active policy configuration atomically.
func (e *PolicyEngine) UpdateConfig(cfg PolicyConfig) {
	if cfg.Mode == "" {
		cfg.Mode = PolicyModeStandard
	}
	if len(cfg.DefaultDecisionChoices) == 0 {
		cfg.DefaultDecisionChoices = []DecisionChoice{
			DecisionPseudonymizeAndSend,
			DecisionFallbackLocal,
			DecisionAbort,
		}
	}
	e.mu.Lock()
	if e.orgLock != nil {
		e.cfg = mergePolicyConfigWithLock(e.orgLock, cfg)
	} else {
		e.cfg = clonePolicyConfig(cfg)
	}
	e.mu.Unlock()
}

// Evaluate classifies findings into allow, pseudonymize, or block.
func (e *PolicyEngine) Evaluate(findings []Finding) PolicyDecision {
	e.mu.RLock()
	cfg := clonePolicyConfig(e.cfg)
	orgLock := e.orgLock
	e.mu.RUnlock()
	counts := make(map[EntityCategory]int)

	if cfg.Mode == PolicyModeOff || len(findings) == 0 {
		return PolicyDecision{
			Action:         ActionAllow,
			CategoryCounts: counts,
			Reason:         "no_sensitive_entities",
		}
	}

	allowSet := make(map[EntityCategory]struct{}, len(cfg.AllowCategories))
	for _, cat := range cfg.AllowCategories {
		allowSet[cat] = struct{}{}
	}
	blockSet := make(map[EntityCategory]struct{}, len(cfg.BlockCategories))
	for _, cat := range cfg.BlockCategories {
		blockSet[cat] = struct{}{}
	}

	activeFindings := make([]Finding, 0, len(findings))
	blocked := make([]Finding, 0)
	highRiskCount := 0
	var highest RiskLevel

	for _, f := range findings {
		if _, allowed := allowSet[f.Category]; allowed {
			continue
		}
		activeFindings = append(activeFindings, f)
		counts[f.Category]++
		if riskRank(f.Risk) > riskRank(highest) {
			highest = f.Risk
		}
		if riskRank(f.Risk) >= riskRank(RiskHigh) {
			highRiskCount++
		}

		if shouldBlockFinding(cfg.Mode, f, blockSet) || (orgLock != nil && isOrgRequiredBlock(orgLock, f.Category)) {
			blocked = append(blocked, f)
		}
	}

	if len(activeFindings) == 0 {
		return PolicyDecision{
			Action:         ActionAllow,
			CategoryCounts: counts,
			Reason:         "all_categories_allowlisted",
		}
	}

	if len(blocked) > 0 {
		return PolicyDecision{
			Action:           ActionBlock,
			Findings:         activeFindings,
			BlockedFindings:  blocked,
			CategoryCounts:   counts,
			Reason:           formatBlockedReason(blocked),
			AllowedChoices:   append([]DecisionChoice(nil), cfg.DefaultDecisionChoices...),
			HighestRisk:      highest,
			MaskedCandidates: activeFindings,
		}
	}

	if cfg.Mode != PolicyModePermissive && cfg.MaxHighRiskBeforeBlock > 0 && highRiskCount >= cfg.MaxHighRiskBeforeBlock {
		return PolicyDecision{
			Action:           ActionBlock,
			Findings:         activeFindings,
			BlockedFindings:  activeFindings,
			CategoryCounts:   counts,
			Reason:           "high_risk_entity_threshold_exceeded",
			AllowedChoices:   append([]DecisionChoice(nil), cfg.DefaultDecisionChoices...),
			HighestRisk:      highest,
			MaskedCandidates: activeFindings,
		}
	}

	return PolicyDecision{
		Action:           ActionPseudonymize,
		Findings:         activeFindings,
		CategoryCounts:   counts,
		Reason:           "sensitive_entities_pseudonymized",
		HighestRisk:      highest,
		MaskedCandidates: activeFindings,
	}
}

// ApplyDecision resolves a PolicyDecision with an optional owner Decision Card choice.
func (e *PolicyEngine) ApplyDecision(decision PolicyDecision, choice DecisionChoice) ResolvedDecision {
	if decision.Action != ActionBlock {
		return ResolvedDecision{
			Action:         decision.Action,
			FindingsToMask: decision.MaskedCandidates,
			Reason:         decision.Reason,
		}
	}

	if e.DisallowCloudOverride() {
		switch choice {
		case DecisionFallbackLocal:
			return ResolvedDecision{
				Action:        ActionBlock,
				Choice:        DecisionFallbackLocal,
				FallbackLocal: true,
				Reason:        "owner_selected_fallback_local",
			}
		case DecisionAbort:
			return ResolvedDecision{
				Action:  ActionBlock,
				Choice:  DecisionAbort,
				Aborted: true,
				Reason:  "owner_aborted_request",
			}
		case "":
			return ResolvedDecision{
				Action:  ActionBlock,
				Aborted: true,
				Reason:  decision.Reason,
			}
		default:
			return ResolvedDecision{
				Action:  ActionBlock,
				Aborted: true,
				Reason:  ReasonOrgCloudOverrideDisallowed,
			}
		}
	}

	switch choice {
	case DecisionPseudonymizeAndSend:
		return ResolvedDecision{
			Action:         ActionPseudonymize,
			Choice:         DecisionPseudonymizeAndSend,
			FindingsToMask: decision.Findings,
			Reason:         "owner_approved_pseudonymize_and_send",
		}
	case DecisionFallbackLocal:
		return ResolvedDecision{
			Action:        ActionBlock,
			Choice:        DecisionFallbackLocal,
			FallbackLocal: true,
			Reason:        "owner_selected_fallback_local",
		}
	case DecisionAbort:
		return ResolvedDecision{
			Action:  ActionBlock,
			Choice:  DecisionAbort,
			Aborted: true,
			Reason:  "owner_aborted_request",
		}
	default:
		return ResolvedDecision{
			Action:  ActionBlock,
			Aborted: true,
			Reason:  decision.Reason,
		}
	}
}

func shouldBlockFinding(mode PolicyMode, f Finding, blockSet map[EntityCategory]struct{}) bool {
	if mode == PolicyModePermissive {
		return false
	}
	if _, explicitlyBlocked := blockSet[f.Category]; explicitlyBlocked {
		return true
	}
	switch mode {
	case PolicyModeStrict:
		return riskRank(f.Risk) >= riskRank(RiskHigh)
	case PolicyModeStandard:
		return riskRank(f.Risk) >= riskRank(RiskCritical)
	default:
		return riskRank(f.Risk) >= riskRank(RiskCritical)
	}
}

func formatBlockedReason(blocked []Finding) string {
	if len(blocked) == 0 {
		return "policy_blocked"
	}
	seen := make(map[EntityCategory]struct{}, len(blocked))
	first := blocked[0].Category
	for _, f := range blocked {
		seen[f.Category] = struct{}{}
	}
	if len(seen) == 1 {
		return fmt.Sprintf("blocked_category:%s", first)
	}
	return fmt.Sprintf("blocked_categories:%d", len(seen))
}

func clonePolicyConfig(cfg PolicyConfig) PolicyConfig {
	out := cfg
	if cfg.BlockCategories != nil {
		out.BlockCategories = append([]EntityCategory(nil), cfg.BlockCategories...)
	}
	if cfg.AllowCategories != nil {
		out.AllowCategories = append([]EntityCategory(nil), cfg.AllowCategories...)
	}
	if cfg.DefaultDecisionChoices != nil {
		out.DefaultDecisionChoices = append([]DecisionChoice(nil), cfg.DefaultDecisionChoices...)
	}
	return out
}
