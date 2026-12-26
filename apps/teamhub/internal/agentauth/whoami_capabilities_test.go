package agentauth

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestEffectiveCapabilitiesDynamicProjection(t *testing.T) {
	t.Parallel()

	anotherMeMeta := Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentID:                  "agent_1",
			AgentActorID:             "actor_agent_1",
			AgentType:                "anotherme",
			SponsorActorID:           "actor_human_1",
			UserArtifactOwnerActorID: "actor_human_1",
		},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	anotherMeSummary := EffectiveCapabilities(anotherMeMeta)
	if anotherMeSummary.Mode != agentcredential.PolicyModeDefault || anotherMeSummary.ReadOnlySweep || anotherMeSummary.ExternalTaint {
		t.Fatalf("unexpected anotherMe meta policy flags: %+v", anotherMeSummary)
	}
	for _, tier := range []ActionTier{ActionTierA, ActionTierB, ActionTierC, ActionTierLegacy} {
		if !slices.Contains(anotherMeSummary.AllowedTiers, tier) {
			t.Fatalf("expected anotherMe meta to allow %s, got %v", tier, anotherMeSummary.AllowedTiers)
		}
	}
	if len(anotherMeSummary.RestrictedReasons) != 0 {
		t.Fatalf("expected zero restricted_reasons for unrestricted anotherMe meta, got %v", anotherMeSummary.RestrictedReasons)
	}
	if anotherMeSummary.AllowedActionCount <= 0 {
		t.Fatalf("expected positive allowed_action_count, got %d", anotherMeSummary.AllowedActionCount)
	}

	generalMeta := Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_2",
			AgentActorID:   "actor_agent_2",
			AgentType:      "general",
			SponsorActorID: "actor_human_1",
		},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	generalSummary := EffectiveCapabilities(generalMeta)
	if slices.Contains(generalSummary.AllowedTiers, ActionTierB) || slices.Contains(generalSummary.AllowedTiers, ActionTierC) {
		t.Fatalf("general agent must not allow tier_b or tier_c, got %v", generalSummary.AllowedTiers)
	}
	if !slices.Contains(generalSummary.AllowedTiers, ActionTierA) {
		t.Fatalf("general agent should allow tier_a, got %v", generalSummary.AllowedTiers)
	}
	if !slices.Contains(generalSummary.RestrictedReasons, "general_agent") || !slices.Contains(generalSummary.RestrictedReasons, "unbound_human_owner") {
		t.Fatalf("expected general_agent and unbound_human_owner reasons, got %v", generalSummary.RestrictedReasons)
	}
	if generalSummary.AllowedActionCount >= anotherMeSummary.AllowedActionCount {
		t.Fatalf("general agent action count (%d) should be strictly less than anotherMe (%d)", generalSummary.AllowedActionCount, anotherMeSummary.AllowedActionCount)
	}

	taskAuth := anotherMeMeta
	taskAuth.Target = Target{Kind: "task", ID: "task_1"}
	taskAuth.ParticipantTaskID = "task_1"
	taskSummary := EffectiveCapabilities(taskAuth)
	if slices.Contains(taskSummary.AllowedTiers, ActionTierB) || slices.Contains(taskSummary.AllowedTiers, ActionTierC) {
		t.Fatalf("task context must not allow tier_b or tier_c, got %v", taskSummary.AllowedTiers)
	}
	if !slices.Contains(taskSummary.RestrictedReasons, "task_context") {
		t.Fatalf("expected task_context in restricted_reasons, got %v", taskSummary.RestrictedReasons)
	}
	if taskSummary.AllowedActionCount >= anotherMeSummary.AllowedActionCount {
		t.Fatalf("task context action count (%d) should be less than meta (%d)", taskSummary.AllowedActionCount, anotherMeSummary.AllowedActionCount)
	}

	sweepAuth := anotherMeMeta
	sweepAuth.Target = Target{Kind: agentcredential.ContextKindLookAround, ID: "la_1"}
	sweepAuth.RoomID = ""
	sweepAuth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	sweepSummary := EffectiveCapabilities(sweepAuth)
	if sweepSummary.Mode != agentcredential.PolicyModeReadOnlySweep || !sweepSummary.ReadOnlySweep {
		t.Fatalf("expected read_only_sweep mode, got %+v", sweepSummary)
	}
	if slices.Contains(sweepSummary.AllowedTiers, ActionTierB) || slices.Contains(sweepSummary.AllowedTiers, ActionTierC) {
		t.Fatalf("read_only_sweep must not allow tier_b or tier_c, got %v", sweepSummary.AllowedTiers)
	}
	if !slices.Contains(sweepSummary.RestrictedReasons, "read_only_sweep") {
		t.Fatalf("expected read_only_sweep in restricted_reasons, got %v", sweepSummary.RestrictedReasons)
	}

	taintedAuth := anotherMeMeta
	taintedAuth.ExternalAttribution = ExternalAttribution{ExternalNonOwner: true}
	taintedSummary := EffectiveCapabilities(taintedAuth)
	if !taintedSummary.ExternalTaint {
		t.Fatalf("expected external_taint=true, got %+v", taintedSummary)
	}
	if slices.Contains(taintedSummary.AllowedTiers, ActionTierB) || slices.Contains(taintedSummary.AllowedTiers, ActionTierC) {
		t.Fatalf("external_taint must not allow tier_b or tier_c, got %v", taintedSummary.AllowedTiers)
	}
	if !slices.Contains(taintedSummary.RestrictedReasons, "external_taint") {
		t.Fatalf("expected external_taint in restricted_reasons, got %v", taintedSummary.RestrictedReasons)
	}
	if businessCapability(taintedAuth, "whoami_capabilities") {
		t.Fatal("external non-owner tainted agent must be denied whoami_capabilities")
	}
	policy, ok := LookupActionPolicy("whoami_capabilities")
	if !ok {
		t.Fatal("missing whoami_capabilities policy")
	}
	if err := enforceActionPolicy(context.Background(), taintedAuth, "whoami_capabilities", policy); !errors.Is(err, ErrExternalNonOwnerForbidden) {
		t.Fatalf("expected ErrExternalNonOwnerForbidden for tainted whoami_capabilities, got %v", err)
	}

	docAuth := anotherMeMeta
	docAuth.Target = Target{Kind: "document", ID: "doc_1"}
	docAuth.DocumentID = "doc_1"
	if !businessCapability(docAuth, "whoami_capabilities") {
		t.Fatal("document-scoped agent must be permitted to run whoami_capabilities")
	}
	docSummary := EffectiveCapabilities(docAuth)
	if !slices.Contains(docSummary.RestrictedReasons, "document_context") {
		t.Fatalf("expected document_context in restricted_reasons, got %v", docSummary.RestrictedReasons)
	}
}
