package privacy

import "testing"

func TestPolicyEngineThreeTiersAndDecisionCard(t *testing.T) {
	t.Parallel()

	engine := NewPolicyEngine(DefaultPolicyConfig())

	t.Run("allow when clean", func(t *testing.T) {
		decision := engine.Evaluate(nil)
		if decision.Action != ActionAllow {
			t.Fatalf("got %s, want allow", decision.Action)
		}
	})

	t.Run("pseudonymize standard PII and API keys", func(t *testing.T) {
		findings := []Finding{
			{Start: 0, End: 10, Category: CategoryEmail, Risk: RiskMedium, Value: "a@b.co"},
			{Start: 12, End: 35, Category: CategoryAPIKey, Risk: RiskHigh, Value: "sk-1234567890123456789"},
		}
		decision := engine.Evaluate(findings)
		if decision.Action != ActionPseudonymize {
			t.Fatalf("got %s, want pseudonymize", decision.Action)
		}
		if decision.CategoryCounts[CategoryEmail] != 1 || decision.CategoryCounts[CategoryAPIKey] != 1 {
			t.Fatalf("unexpected category counts: %+v", decision.CategoryCounts)
		}
	})

	t.Run("block private keys and contracts with 3 decision choices", func(t *testing.T) {
		findings := []Finding{
			{Start: 0, End: 40, Category: CategoryPrivateKey, Risk: RiskCritical, Value: "-----BEGIN PRIVATE KEY-----"},
			{Start: 45, End: 55, Category: CategoryEmail, Risk: RiskMedium, Value: "ops@corp.io"},
		}
		decision := engine.Evaluate(findings)
		if decision.Action != ActionBlock {
			t.Fatalf("got %s, want block", decision.Action)
		}
		if len(decision.AllowedChoices) != 3 {
			t.Fatalf("expected 3 decision choices, got %+v", decision.AllowedChoices)
		}

		resSend := engine.ApplyDecision(decision, DecisionPseudonymizeAndSend)
		if resSend.Action != ActionPseudonymize || len(resSend.FindingsToMask) != 2 {
			t.Fatalf("unexpected pseudonymize_and_send resolution: %+v", resSend)
		}

		resLocal := engine.ApplyDecision(decision, DecisionFallbackLocal)
		if !resLocal.FallbackLocal || resLocal.Action != ActionBlock {
			t.Fatalf("unexpected fallback_local resolution: %+v", resLocal)
		}

		resAbort := engine.ApplyDecision(decision, DecisionAbort)
		if !resAbort.Aborted || resAbort.Action != ActionBlock {
			t.Fatalf("unexpected abort resolution: %+v", resAbort)
		}
	})

	t.Run("strict mode blocks high risk API keys", func(t *testing.T) {
		strict := NewPolicyEngine(PolicyConfig{Mode: PolicyModeStrict})
		decision := strict.Evaluate([]Finding{
			{Start: 0, End: 25, Category: CategoryAPIKey, Risk: RiskHigh, Value: "sk-strict-key-1234567890"},
		})
		if decision.Action != ActionBlock {
			t.Fatalf("strict mode should block high-risk API keys, got %s", decision.Action)
		}
	})

	t.Run("off mode always allows", func(t *testing.T) {
		off := NewPolicyEngine(PolicyConfig{Mode: PolicyModeOff})
		decision := off.Evaluate([]Finding{
			{Start: 0, End: 25, Category: CategoryPrivateKey, Risk: RiskCritical, Value: "-----BEGIN PRIVATE KEY-----"},
		})
		if decision.Action != ActionAllow {
			t.Fatalf("off mode should allow, got %s", decision.Action)
		}
	})

	t.Run("high risk threshold triggers block", func(t *testing.T) {
		cfg := DefaultPolicyConfig()
		cfg.MaxHighRiskBeforeBlock = 2
		thresholdEngine := NewPolicyEngine(cfg)
		decision := thresholdEngine.Evaluate([]Finding{
			{Start: 0, End: 10, Category: CategoryAPIKey, Risk: RiskHigh, Value: "k1"},
			{Start: 12, End: 22, Category: CategoryJWT, Risk: RiskHigh, Value: "k2"},
		})
		if decision.Action != ActionBlock || decision.Reason != "high_risk_entity_threshold_exceeded" {
			t.Fatalf("expected threshold block, got %+v", decision)
		}
	})

	t.Run("permissive mode pseudonymizes instead of blocking even when block_categories includes high-risk categories", func(t *testing.T) {
		cfg := DefaultPolicyConfig()
		cfg.Mode = PolicyModePermissive
		cfg.MaxHighRiskBeforeBlock = 1
		permissive := NewPolicyEngine(cfg)

		findings := []Finding{
			{Start: 0, End: 40, Category: CategoryPrivateKey, Risk: RiskCritical, Value: "-----BEGIN PRIVATE KEY-----"},
			{Start: 42, End: 70, Category: CategoryContract, Risk: RiskHigh, Value: "Master Services Agreement"},
			{Start: 72, End: 100, Category: CategorySourceCode, Risk: RiskHigh, Value: "func secret() {}"},
			{Start: 102, End: 124, Category: CategoryAPIKey, Risk: RiskHigh, Value: "sk-1234567890123456789"},
		}
		decision := permissive.Evaluate(findings)
		if decision.Action != ActionPseudonymize {
			t.Fatalf("permissive mode got action=%s reason=%s, want pseudonymize", decision.Action, decision.Reason)
		}
		if len(decision.BlockedFindings) != 0 {
			t.Fatalf("permissive mode expected 0 blocked findings, got %d", len(decision.BlockedFindings))
		}
		if len(decision.MaskedCandidates) != len(findings) {
			t.Fatalf("permissive mode masked candidates=%d, want %d", len(decision.MaskedCandidates), len(findings))
		}
	})

	t.Run("standard and strict modes continue honoring explicit block_categories", func(t *testing.T) {
		for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModeStrict} {
			cfg := DefaultPolicyConfig()
			cfg.Mode = mode
			cfg.BlockCategories = []EntityCategory{CategoryPrivateKey, CategoryContract, CategorySourceCode, CategoryEmail}
			eng := NewPolicyEngine(cfg)

			decision := eng.Evaluate([]Finding{
				{Start: 0, End: 14, Category: CategoryEmail, Risk: RiskMedium, Value: "ceo@acme.local"},
			})
			if decision.Action != ActionBlock {
				t.Fatalf("%s mode expected explicit block_category EMAIL to block, got %s", mode, decision.Action)
			}
		}
	})
}
