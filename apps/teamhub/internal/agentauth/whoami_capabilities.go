package agentauth

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

// EffectiveCapabilitySummary captures the dynamic authorization policy summary
// computed for an authenticated Agent Authorization against actionPolicyTable.
type EffectiveCapabilitySummary struct {
	Mode               string
	ReadOnlySweep      bool
	ExternalTaint      bool
	AllowedTiers       []ActionTier
	AllowedActionCount int
	RestrictedReasons  []string
}

var canonicalActionTierOrder = []ActionTier{
	ActionTierA,
	ActionTierB,
	ActionTierC,
	ActionTierLegacy,
}

// EffectiveCapabilities dynamically computes the caller's effective policy
// mode, allowed tiers, permitted action count, and restriction reasons from
// actionPolicyTable and the resolved Authorization context.
func EffectiveCapabilities(auth Authorization) EffectiveCapabilitySummary {
	mode := auth.PolicyMode
	if !validPolicyMode(mode) {
		mode = agentcredential.PolicyModeDefault
	}
	normalized := auth
	normalized.PolicyMode = mode

	tierAllowed := make(map[ActionTier]bool, len(canonicalActionTierOrder))
	allowedCount := 0
	for action, policy := range actionPolicyTable {
		if businessCapabilityForPolicy(normalized, action, policy) {
			allowedCount++
			tierAllowed[policy.Tier] = true
		}
	}

	allowedTiers := make([]ActionTier, 0, len(canonicalActionTierOrder))
	for _, tier := range canonicalActionTierOrder {
		if tierAllowed[tier] {
			allowedTiers = append(allowedTiers, tier)
		}
	}

	reasons := make([]string, 0, 7)
	if normalized.IsReadOnlySweep() {
		reasons = append(reasons, "read_only_sweep")
	}
	if normalized.ExternalAttribution.ExternalNonOwner {
		reasons = append(reasons, "external_taint")
	}
	if normalized.ParticipantTaskID != "" {
		reasons = append(reasons, "task_context")
	}
	if normalized.Principal != nil && normalized.AgentType != "anotherme" {
		reasons = append(reasons, "general_agent")
	}
	if normalized.Principal == nil || strings.TrimSpace(normalized.SponsorActorID) == "" {
		reasons = append(reasons, "unbound_sponsor")
	}
	if normalized.Principal == nil || strings.TrimSpace(normalized.UserArtifactOwnerActorID) == "" {
		reasons = append(reasons, "unbound_human_owner")
	}
	if normalized.Target.Kind == "document" {
		reasons = append(reasons, "document_context")
	}

	return EffectiveCapabilitySummary{
		Mode:               mode,
		ReadOnlySweep:      normalized.IsReadOnlySweep(),
		ExternalTaint:      normalized.ExternalAttribution.ExternalNonOwner,
		AllowedTiers:       allowedTiers,
		AllowedActionCount: allowedCount,
		RestrictedReasons:  reasons,
	}
}
