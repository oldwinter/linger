package privacy

import (
	"context"
	"strings"
	"testing"
)

func TestEvaluateEscalationBriefThreeLevelsAndRehydration(t *testing.T) {
	t.Parallel()

	det := NewHybridDetector(DetectorConfig{
		Glossary: []GlossaryEntry{
			{Term: "Project Helios", Category: CategoryCompany, WholeWord: true},
		},
		EnableHighEntropy: true,
	})
	pol := NewPolicyEngine(DefaultPolicyConfig())
	vault := NewVault(VaultConfig{})

	// Level 0: Clean brief -> ready immediately, 0 masked, silent.
	clean := EvaluateEscalationBrief(context.Background(), det, pol, vault, BriefScrubInput{
		SessionID:     "sess-esc-1",
		Brief:         "Refactor the React table sorting hook for O(n log n) stability.",
		TargetRuntime: "claude",
		Reason:        "deep_coding",
		SilentLevel1:  true,
		EngineUsed:    ClassifierEngineL1Only,
	})
	if clean.Status != EscalationStatusReady || clean.RiskTier != 0 || clean.TotalMasked != 0 {
		t.Fatalf("clean escalation = %+v, want ready tier 0", clean)
	}
	if clean.ChannelKind != EscalationChannelProtected {
		t.Fatalf("claude channel = %q, want protected", clean.ChannelKind)
	}

	// Level 1: Medium PII (phone + glossary) -> silent auto-mask into live vault, ready immediately.
	lvl1 := EvaluateEscalationBrief(context.Background(), det, pol, vault, BriefScrubInput{
		SessionID:       "sess-esc-1",
		Brief:           "Draft rollout memo for Project Helios; contact 13800138000.",
		ContextSnippets: []string{"Host 10.24.8.15 runs staging."},
		TargetRuntime:   "claude",
		Reason:          "complex_reasoning",
		SilentLevel1:    true,
		EngineUsed:      ClassifierEngineDedicatedNER,
	})
	if lvl1.Status != EscalationStatusReady || lvl1.RiskTier != 1 || lvl1.TotalMasked != 3 {
		t.Fatalf("level 1 escalation = %+v, want ready tier 1 with 3 masked", lvl1)
	}
	if strings.Contains(lvl1.ScrubbedBrief, "Project Helios") || strings.Contains(lvl1.ScrubbedBrief, "13800138000") {
		t.Fatalf("level 1 scrubbed brief leaked raw PII: %q", lvl1.ScrubbedBrief)
	}
	if len(lvl1.ScrubbedSnippets) != 1 || strings.Contains(lvl1.ScrubbedSnippets[0], "10.24.8.15") {
		t.Fatalf("level 1 scrubbed snippet leaked IP: %+v", lvl1.ScrubbedSnippets)
	}
	// Vault rehydrates the cloud reply cleanly back to original values.
	cloudReply := "Rollout for " + lvl1.Items[0].Placeholder + " confirmed; alert " + lvl1.Items[1].Placeholder + " on " + lvl1.Items[2].Placeholder + "."
	restored, rehydratedCount := vault.RehydrateText("sess-esc-1", cloudReply)
	if rehydratedCount != 3 || !strings.Contains(restored, "Project Helios") || !strings.Contains(restored, "13800138000") || !strings.Contains(restored, "10.24.8.15") {
		t.Fatalf("rehydrate = (%q, %d), want all 3 restored", restored, rehydratedCount)
	}

	// Level 2: Private key -> confirm_required, live vault NOT mutated yet, redacted preview hides key.
	vault2 := NewVault(VaultConfig{})
	pemKey := "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ==\n-----END PRIVATE KEY-----"
	lvl2 := EvaluateEscalationBrief(context.Background(), det, pol, vault2, BriefScrubInput{
		SessionID:            "sess-esc-2",
		Brief:                "Debug TLS for Project Helios using:\n" + pemKey,
		TargetRuntime:        "antigravity",
		Reason:               "deep_coding",
		AllowWorkspaceAccess: true,
		SilentLevel1:         true,
		EngineUsed:           ClassifierEngineCascade,
	})
	if lvl2.Status != EscalationStatusConfirmRequired || lvl2.RiskTier != 2 {
		t.Fatalf("level 2 escalation = %+v, want confirm_required tier 2", lvl2)
	}
	if lvl2.ChannelKind != EscalationChannelDirect || !lvl2.WorkspaceRiskWarning {
		t.Fatalf("expected direct channel + workspace risk warning for antigravity, got %+v", lvl2)
	}
	if vault2.HasSession("sess-esc-2") {
		t.Fatal("confirm_required must not write raw secrets into live vault before owner approval")
	}
	if strings.Contains(lvl2.ScrubbedBrief, "MIIEvQIBADAN") {
		t.Fatalf("scrubbed preview leaked PEM key: %q", lvl2.ScrubbedBrief)
	}
	for _, item := range lvl2.Items {
		if strings.Contains(item.RedactedPreview, "MIIEvQIBADAN") {
			t.Fatalf("item redacted preview leaked PEM key: %+v", item)
		}
	}

	// Finalize with user unchecking item 0 ("Project Helios" treated as non-sensitive) while keeping PEM masked.
	finalBrief, _, counts, masked := FinalizeEscalationBrief(vault2, "sess-esc-2", lvl2.Segments, []int{0})
	if masked != 1 || counts[string(CategoryPrivateKey)] != 1 {
		t.Fatalf("finalize masked=%d counts=%+v, want 1 private key masked", masked, counts)
	}
	if !strings.Contains(finalBrief, "Project Helios") {
		t.Fatalf("unchecked item should remain unmasked in final brief: %q", finalBrief)
	}
	if strings.Contains(finalBrief, "MIIEvQIBADAN") {
		t.Fatalf("checked PEM key must remain masked in final brief: %q", finalBrief)
	}
}
