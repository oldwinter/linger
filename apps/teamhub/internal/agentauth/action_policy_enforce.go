package agentauth

import (
	"context"
	"fmt"
	"maps"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

// ActionTier classifies an Agent CLI action's security tier in the single-source
// action policy table.
type ActionTier string

const (
	// ActionTierLegacy marks pre-Wave-0 existing actions whose historical
	// capability semantics are preserved verbatim.
	ActionTierLegacy ActionTier = "legacy"
	// ActionTierA marks Wave 0+ read-only or bounded self-contained queries.
	ActionTierA ActionTier = "tier_a"
	// ActionTierB marks Wave 0+ AnotherMe-only bounded mutations that cannot run
	// under read_only_sweep, Task alter_ego, or external non-Owner taint.
	ActionTierB ActionTier = "tier_b"
	// ActionTierC marks Wave 0+ high-risk or destructive mutations that require
	// an explicit one-time Sponsor cli_action_confirmation card and cannot run
	// under read_only_sweep, Task alter_ego, or external non-Owner taint.
	ActionTierC ActionTier = "tier_c"
)

// ActionPolicy declaratively specifies the fail-closed security gates enforced
// for one registered Agent CLI action. Any action absent from the policy table
// fails closed with ErrForbidden.
type ActionPolicy struct {
	Tier                     ActionTier
	ReadOnlySweepAllowed     bool
	TaskContextAllowed       bool
	ExternalNonOwnerAllowed  bool
	GeneralAgentAllowed      bool
	Stage1SensitiveWrite     bool
	RequiresConfirmationCard bool
	ExternalChannelWrite     bool
	CommentAction            bool
}

// LookupActionPolicy returns the declared ActionPolicy for action. Any action
// missing from the static policy table reports ok=false and fails closed.
func LookupActionPolicy(action string) (ActionPolicy, bool) {
	policy, ok := actionPolicyTable[action]
	return policy, ok
}

// AllActionPolicies returns a defensive copy of every declared ActionPolicy so
// tests and Parity Gate cross-checks can audit the full table without mutating it.
func AllActionPolicies() map[string]ActionPolicy {
	return maps.Clone(actionPolicyTable)
}

// ValidateActionPolicy verifies the security invariants required of an
// ActionPolicy entry before it may admit any Agent action.
func ValidateActionPolicy(action string, policy ActionPolicy) error {
	if strings.TrimSpace(action) == "" || strings.TrimSpace(action) != action {
		return fmt.Errorf("%w: action name is empty or has surrounding whitespace", ErrForbidden)
	}
	switch policy.Tier {
	case ActionTierLegacy:
		return nil
	case ActionTierA:
		if policy.RequiresConfirmationCard {
			return fmt.Errorf("%w: tier_a action %q must not require confirmation card", ErrForbidden, action)
		}
		return nil
	case ActionTierB:
		if policy.ReadOnlySweepAllowed || policy.ExternalNonOwnerAllowed || policy.TaskContextAllowed ||
			!policy.Stage1SensitiveWrite || policy.GeneralAgentAllowed {
			return fmt.Errorf("%w: tier_b action %q violates fail-closed tier invariants", ErrForbidden, action)
		}
		return nil
	case ActionTierC:
		if policy.ReadOnlySweepAllowed || policy.ExternalNonOwnerAllowed || policy.TaskContextAllowed ||
			!policy.Stage1SensitiveWrite || !policy.RequiresConfirmationCard {
			return fmt.Errorf("%w: tier_c action %q violates fail-closed tier invariants", ErrForbidden, action)
		}
		return nil
	default:
		return fmt.Errorf("%w: unknown action tier %q for %q", ErrForbidden, policy.Tier, action)
	}
}

func policyReadOnlySweepAllowed(ctx context.Context, action string, policy ActionPolicy) bool {
	if ReadOnlySweepRouteDeniedFromContext(ctx) {
		return false
	}
	if policy.Tier == ActionTierB || policy.Tier == ActionTierC {
		return false
	}
	if action == "call_herdr_core" {
		return IsReadOnlyHerdrCoreTool(HerdrCoreToolFromContext(ctx))
	}
	return policy.ReadOnlySweepAllowed
}

func policyTaskContextBlocked(policy ActionPolicy) bool {
	if policy.Tier == ActionTierB || policy.Tier == ActionTierC {
		return true
	}
	return !policy.TaskContextAllowed
}

func policyExternalNonOwnerBlocked(policy ActionPolicy) bool {
	if policy.Tier == ActionTierB || policy.Tier == ActionTierC {
		return true
	}
	return !policy.ExternalNonOwnerAllowed
}

func policyStage1SensitiveWrite(ctx context.Context, action string, policy ActionPolicy) bool {
	if policy.Tier == ActionTierB || policy.Tier == ActionTierC {
		return true
	}
	if policy.Tier != ActionTierLegacy && !policy.ExternalNonOwnerAllowed {
		return true
	}
	if action == "call_herdr_core" {
		return !IsReadOnlyHerdrCoreTool(HerdrCoreToolFromContext(ctx))
	}
	if !policy.TaskContextAllowed {
		return true
	}
	return policy.Stage1SensitiveWrite
}

// enforceActionPolicy evaluates the declared ActionPolicy gates against a
// resolved Authorization. Unregistered or invalid policies always fail closed.
func enforceActionPolicy(ctx context.Context, i Authorization, action string, policy ActionPolicy) error {
	if err := ValidateActionPolicy(action, policy); err != nil {
		return ErrForbidden
	}
	if !validPolicyMode(i.PolicyMode) {
		return ErrForbidden
	}
	if i.PolicyMode == agentcredential.PolicyModeReadOnlySweep && !policyReadOnlySweepAllowed(ctx, action, policy) {
		return ErrReadOnlySweepForbidden
	}
	if i.ParticipantTaskID != "" && policyTaskContextBlocked(policy) {
		return ErrTaskContextForbidden
	}
	if i.ExternalAttribution.ExternalNonOwner {
		if policyExternalNonOwnerBlocked(policy) {
			return ErrExternalNonOwnerForbidden
		}
	}
	if i.Principal == nil {
		return ErrForbidden
	}
	if policy.Tier == ActionTierB && i.AgentType != "anotherme" {
		return ErrForbidden
	}
	if !policy.GeneralAgentAllowed && i.AgentType != "anotherme" {
		return ErrForbidden
	}
	return nil
}
