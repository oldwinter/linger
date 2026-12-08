package localailab

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"pgregory.net/rapid"
)

var (
	allValidPolicyModes  = []string{"standard", "strict", "permissive", "off"}
	allValidTaskKinds    = []string{"background_memory", "wiki_refresh", "proactive_shadow", "meeting_notes", "title_generation", "tool_review", "interactive_chat", "deep_coding", "task_delegation"}
	allValidRoutingTiers = []string{"local_only", "local_first_escalate", "cloud_with_airlock", "cloud_direct"}
)

func drawSafeSubjectID(t *rapid.T, name string) string {
	return rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_:@-]{0,30}`).Draw(t, name)
}

func drawSafeCategoryToken(t *rapid.T, name string) string {
	return rapid.StringMatching(`[A-Za-z0-9_:-]{1,24}`).Draw(t, name)
}

func drawSafeModelID(t *rapid.T, name string) string {
	return rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_:/@-]{0,24}`).Draw(t, name)
}

func drawValidPrivacyConfig(t *rapid.T, tenantID, computerID string) PrivacyRouterConfig {
	nCats := rapid.IntRange(0, 8).Draw(t, "nCats")
	cats := make([]string, nCats)
	for i := range nCats {
		cats[i] = drawSafeCategoryToken(t, "cat")
	}
	nGlossary := rapid.IntRange(0, 6).Draw(t, "nGlossary")
	glossary := make([]GlossaryEntry, nGlossary)
	for i := range nGlossary {
		glossary[i] = GlossaryEntry{
			Term:          rapid.StringMatching(`[A-Za-z0-9 _.-]{1,32}`).Filter(func(s string) bool { return strings.TrimSpace(s) != "" }).Draw(t, "term"),
			Category:      drawSafeCategoryToken(t, "gCat"),
			CaseSensitive: rapid.Bool().Draw(t, "cs"),
			WholeWord:     rapid.Bool().Draw(t, "ww"),
		}
	}
	policies := make(map[string]TaskRoutingPolicy)
	nPols := rapid.IntRange(0, 4).Draw(t, "nPols")
	for range nPols {
		kind := rapid.SampledFrom(allValidTaskKinds).Draw(t, "taskKind")
		policies[kind] = TaskRoutingPolicy{
			TaskKind:                     kind,
			Tier:                         rapid.SampledFrom(allValidRoutingTiers).Draw(t, "tier"),
			LatencyBudgetMs:              rapid.IntRange(0, maxLatencyBudgetMs).Draw(t, "latency"),
			MinConfidence:                rapid.Float64Range(0, 1).Draw(t, "conf"),
			MaxConsecutiveToolErrors:     rapid.IntRange(0, maxRetryOrErrorLimit).Draw(t, "maxToolErr"),
			MaxSchemaRetries:             rapid.IntRange(0, maxRetryOrErrorLimit).Draw(t, "maxSchemaRet"),
			RequirePrivacyAirlockOnCloud: rapid.Bool().Draw(t, "reqAirlock"),
		}
	}
	return PrivacyRouterConfig{
		TenantID:   tenantID,
		ComputerID: computerID,
		Policy: PrivacyPolicyState{
			Mode:                   rapid.SampledFrom(allValidPolicyModes).Draw(t, "mode"),
			BlockCategories:        cats,
			MaxHighRiskBeforeBlock: rapid.IntRange(0, maxHighRiskThreshold).Draw(t, "maxRisk"),
			LocalClassifierEnabled: rapid.Bool().Draw(t, "localCls"),
		},
		Glossary:         glossary,
		RoutingPolicies:  policies,
		ReferenceModelID: drawSafeModelID(t, "refModel"),
	}
}

// Regression commits: 0f0d9fdb3
func TestPropertyLocalAILabValidatorsAndConfigRejection(t *testing.T) {
	t.Parallel()

	t.Run("validateSubjectID, isSafeCategoryToken, and isSafeModelID enforce exact token boundaries", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Subject ID checks.
			var rawID string
			switch rapid.IntRange(0, 4).Draw(t, "idKind") {
			case 0:
				rawID = drawSafeSubjectID(t, "goodID")
			case 1:
				rawID = rapid.SampledFrom([]string{"", "   ", ".", "..", "a..b", "a/b", "a\\b", "a b", "a\tb", "a?b", "a#b", "a\x00b", "a\x1fb", "a\x7fb"}).Draw(t, "badID")
			case 2:
				rawID = strings.Repeat("x", rapid.IntRange(maxIdentifierLen+1, maxIdentifierLen+40).Draw(t, "overID"))
			case 3:
				// Embedded "::" is valid and must be preserved without colliding across fields.
				rawID = "partA::partB"
			default:
				rawID = rapid.StringN(0, maxIdentifierLen+20, maxIdentifierLen+20).Draw(t, "arbID")
			}

			trimmed := strings.TrimSpace(rawID)
			wantIDOK := trimmed != "" && len(trimmed) <= maxIdentifierLen &&
				!hasControlChars(trimmed) &&
				!strings.ContainsAny(trimmed, "/\\ \t\r\n?#") &&
				trimmed != "." && trimmed != ".." && !strings.Contains(trimmed, "..")

			gotID, err := validateSubjectID(rawID, "subject")
			if wantIDOK {
				if err != nil || gotID != trimmed {
					t.Fatalf("validateSubjectID(%q) = (%q, %v), want (%q, nil)", rawID, gotID, err, trimmed)
				}
			} else if !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("validateSubjectID(%q) err = %v, want ErrInvalidInput", rawID, err)
			}

			// Category token checks.
			cat := rapid.StringN(0, maxCategoryLen+20, maxCategoryLen+20).Draw(t, "cat")
			wantCat := len(cat) > 0 && len(cat) <= maxCategoryLen
			for i := 0; wantCat && i < len(cat); i++ {
				ch := cat[i]
				ok := (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') ||
					ch == '_' || ch == '-' || ch == ':'
				if !ok {
					wantCat = false
				}
			}
			if got := isSafeCategoryToken(cat); got != wantCat {
				t.Fatalf("isSafeCategoryToken(%q) = %v, want %v", cat, got, wantCat)
			}

			// Model ID checks.
			var modelID string
			switch rapid.IntRange(0, 3).Draw(t, "modelKind") {
			case 0:
				modelID = drawSafeModelID(t, "goodModel")
			case 1:
				modelID = "-" + drawSafeModelID(t, "dashModel")
			case 2:
				modelID = "org/model..v2"
			default:
				modelID = rapid.StringN(0, maxReferenceModelIDLen+20, maxReferenceModelIDLen+20).Draw(t, "arbModel")
			}
			wantModel := len(modelID) > 0 && len(modelID) <= maxReferenceModelIDLen &&
				modelID[0] != '-' && !strings.Contains(modelID, "..")
			for i := 0; wantModel && i < len(modelID); i++ {
				ch := modelID[i]
				ok := (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') ||
					ch == '.' || ch == '_' || ch == '-' || ch == ':' || ch == '/' || ch == '@'
				if !ok {
					wantModel = false
				}
			}
			if got := isSafeModelID(modelID); got != wantModel {
				t.Fatalf("isSafeModelID(%q) = %v, want %v", modelID, got, wantModel)
			}
		})
	})

	t.Run("SavePrivacyRouterConfig and mergePrivacyConfig reject all invalid fields and enforce fail-closed airlock", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			svc := NewService(nil)
			ctx := context.Background()
			tenantID := drawSafeSubjectID(t, "tenantID")
			computerID := drawSafeSubjectID(t, "computerID")
			validCfg := drawValidPrivacyConfig(t, tenantID, computerID)

			// Valid config must save, enforce cloud_with_airlock fail-closed, deduplicate categories, and isolate mutations.
			saved, err := svc.SavePrivacyRouterConfig(ctx, validCfg)
			if err != nil {
				t.Fatalf("SavePrivacyRouterConfig(valid) failed: %v", err)
			}
			for kind, pol := range saved.RoutingPolicies {
				if _, ok := validTaskKinds[kind]; !ok {
					t.Fatalf("unexpected taskKind %q in saved config", kind)
				}
				if pol.Tier == "cloud_with_airlock" && !pol.RequirePrivacyAirlockOnCloud {
					t.Fatalf("cloud_with_airlock for %s allowed RequirePrivacyAirlockOnCloud=false", kind)
				}
			}
			seenCats := make(map[string]struct{}, len(saved.Policy.BlockCategories))
			for _, c := range saved.Policy.BlockCategories {
				if _, dup := seenCats[c]; dup {
					t.Fatalf("duplicate block category %q in saved config", c)
				}
				seenCats[c] = struct{}{}
			}
			// Mutate saved copy and ensure stored state is untouched.
			saved.Policy.BlockCategories = append(saved.Policy.BlockCategories, "MUTATED")
			reloaded, err := svc.GetPrivacyRouterConfig(ctx, tenantID, computerID)
			if err != nil {
				t.Fatalf("GetPrivacyRouterConfig failed: %v", err)
			}
			if slices.Contains(reloaded.Policy.BlockCategories, "MUTATED") {
				t.Fatal("mutating returned PrivacyRouterConfig corrupted in-memory store")
			}

			// Inject one adversarial invalid mutation and assert ErrInvalidInput.
			badCfg := clonePrivacyRouterConfig(validCfg)
			fault := rapid.IntRange(0, 12).Draw(t, "faultKind")
			switch fault {
			case 0:
				badCfg.TenantID = rapid.SampledFrom([]string{"", "../bad", "a/b", "bad\x00id", strings.Repeat("t", maxIdentifierLen+1)}).Draw(t, "badTenant")
			case 1:
				badCfg.ComputerID = rapid.SampledFrom([]string{"", "..", "c\\d", "bad?q", strings.Repeat("c", maxIdentifierLen+1)}).Draw(t, "badComp")
			case 2:
				badCfg.Policy.Mode = rapid.SampledFrom([]string{"bypass", "STRICT", "none", "admin"}).Draw(t, "badMode")
			case 3:
				if rapid.Bool().Draw(t, "negRisk") {
					badCfg.Policy.MaxHighRiskBeforeBlock = rapid.IntRange(-1000, -1).Draw(t, "negRiskVal")
				} else {
					badCfg.Policy.MaxHighRiskBeforeBlock = rapid.IntRange(maxHighRiskThreshold+1, maxHighRiskThreshold+1000).Draw(t, "hiRiskVal")
				}
			case 4:
				// Too many block categories.
				cats := make([]string, maxBlockCategories+1)
				for i := range cats {
					cats[i] = fmt.Sprintf("CAT_%d", i)
				}
				badCfg.Policy.BlockCategories = cats
			case 5:
				badCfg.Policy.BlockCategories = []string{rapid.SampledFrom([]string{"", "bad cat", "cat!", "cat\x00", strings.Repeat("A", maxCategoryLen+1)}).Draw(t, "badCat")}
			case 6:
				// Oversized glossary (> MaxGlossaryEntries).
				badCfg.Glossary = make([]GlossaryEntry, maxGlossaryEntries+1)
				for i := range badCfg.Glossary {
					badCfg.Glossary[i] = GlossaryEntry{Term: "secret", Category: "CUSTOM"}
				}
			case 7:
				// Invalid glossary term (empty, control char, or > maxGlossaryTermLen).
				badTerm := rapid.SampledFrom([]string{"", "   ", "bad\x00term", "bad\nterm", strings.Repeat("t", maxGlossaryTermLen+1)}).Draw(t, "badTerm")
				badCfg.Glossary = []GlossaryEntry{{Term: badTerm, Category: "CUSTOM"}}
			case 8:
				// Invalid glossary category.
				badCfg.Glossary = []GlossaryEntry{{Term: "SecretProject", Category: "bad category!"}}
			case 9:
				// Unknown routing taskKind.
				badKind := rapid.SampledFrom([]string{"__proto__", "unknown_kind", "shell_exec", ""}).Draw(t, "badKind")
				badCfg.RoutingPolicies[badKind] = TaskRoutingPolicy{Tier: "local_only"}
			case 10:
				// Invalid routing tier or budget/retries.
				kind := rapid.SampledFrom(allValidTaskKinds).Draw(t, "targetKind")
				pol := TaskRoutingPolicy{TaskKind: kind, Tier: "local_only", LatencyBudgetMs: 1000, MinConfidence: 0.5}
				switch rapid.IntRange(0, 4).Draw(t, "polFault") {
				case 0:
					pol.Tier = "unrestricted_cloud"
				case 1:
					pol.LatencyBudgetMs = rapid.SampledFrom([]int{-1, -500, maxLatencyBudgetMs + 1}).Draw(t, "badLatency")
				case 2:
					pol.MinConfidence = rapid.SampledFrom([]float64{-0.01, 1.01, math.NaN(), math.Inf(1), math.Inf(-1)}).Draw(t, "badConf")
				case 3:
					pol.MaxConsecutiveToolErrors = rapid.SampledFrom([]int{-1, maxRetryOrErrorLimit + 1}).Draw(t, "badToolErr")
				case 4:
					pol.MaxSchemaRetries = rapid.SampledFrom([]int{-1, maxRetryOrErrorLimit + 1}).Draw(t, "badSchemaRet")
				}
				badCfg.RoutingPolicies[kind] = pol
			case 11:
				// Invalid ReferenceModelID.
				badCfg.ReferenceModelID = rapid.SampledFrom([]string{"--flag", "model with space", "a..b", "bad\x00m", strings.Repeat("m", maxReferenceModelIDLen+1)}).Draw(t, "badModel")
			case 12:
				// Direct mergePrivacyConfig rejection check on unknown task kind.
				defaults := DefaultPrivacyRouterConfig(tenantID, computerID)
				badCfg.RoutingPolicies["not_a_task_kind"] = TaskRoutingPolicy{Tier: "local_only"}
				if _, mErr := mergePrivacyConfig(defaults, badCfg); !errors.Is(mErr, ErrInvalidInput) {
					t.Fatalf("mergePrivacyConfig(unknown taskKind) err=%v, want ErrInvalidInput", mErr)
				}
				return
			}

			if _, saveErr := svc.SavePrivacyRouterConfig(ctx, badCfg); !errors.Is(saveErr, ErrInvalidInput) {
				t.Fatalf("SavePrivacyRouterConfig(fault=%d) err=%v, want ErrInvalidInput", fault, saveErr)
			}
		})
	})

	t.Run("decodePrivacyRow enforces 1 MiB JSON cap and fails closed on corrupted stored columns", func(t *testing.T) {
		t.Parallel()
		oversizedBlob := make([]byte, maxStoredJSONBytes+16)
		for i := range oversizedBlob {
			oversizedBlob[i] = ' '
		}
		oversizedBlob[0] = '{'
		oversizedBlob[len(oversizedBlob)-1] = '}'

		rapid.Check(t, func(t *rapid.T) {
			defaults := DefaultPrivacyRouterConfig("tenant_1", "comp_1")
			row := store.LocalPrivacyRouterConfig{
				TenantID:   "tenant_1",
				ComputerID: "comp_1",
			}

			switch rapid.IntRange(0, 3).Draw(t, "policyRowKind") {
			case 0:
				row.PolicyJson = oversizedBlob
			case 1:
				row.PolicyJson = []byte(`{"mode":"evil","max_high_risk_before_block":-9,"block_categories":["VALID_1","bad cat!","VALID_1"]}`)
			case 2:
				row.PolicyJson = []byte(`{corrupt`)
			default:
				row.PolicyJson, _ = json.Marshal(PrivacyPolicyState{
					Mode:                   rapid.SampledFrom(allValidPolicyModes).Draw(t, "rowMode"),
					BlockCategories:        []string{"PRIVATE_KEY"},
					MaxHighRiskBeforeBlock: rapid.IntRange(0, maxHighRiskThreshold).Draw(t, "rowRisk"),
				})
			}

			if rapid.Bool().Draw(t, "oversizedGlossary") {
				row.GlossaryJson = oversizedBlob
			} else {
				row.GlossaryJson = []byte(`[{"term":"ok","category":"CUSTOM"},{"term":"bad\u0000term","category":"CUSTOM"},{"term":"ok2","category":"bad cat!"}]`)
			}

			if rapid.Bool().Draw(t, "oversizedRouting") {
				row.RoutingPoliciesJson = oversizedBlob
			} else {
				row.RoutingPoliciesJson = []byte(`{"deep_coding":{"tier":"cloud_with_airlock","latencyBudgetMs":-5,"minConfidence":2.0,"maxConsecutiveToolErrors":-1,"maxSchemaRetries":999,"requirePrivacyAirlockOnCloud":false},"evil_kind":{"tier":"cloud_direct"}}`)
			}

			row.ReferenceModelID = rapid.SampledFrom([]string{"--evil", "bad model", "a..b", "gpt-4o", ""}).Draw(t, "rowModel")

			got := decodePrivacyRow(defaults, row)
			if _, ok := validPolicyModes[got.Policy.Mode]; !ok {
				t.Fatalf("decoded invalid policy mode %q", got.Policy.Mode)
			}
			if got.Policy.MaxHighRiskBeforeBlock < 0 || got.Policy.MaxHighRiskBeforeBlock > maxHighRiskThreshold {
				t.Fatalf("decoded out-of-range threshold %d", got.Policy.MaxHighRiskBeforeBlock)
			}
			if len(got.Policy.BlockCategories) > maxBlockCategories {
				t.Fatalf("decoded too many categories: %d", len(got.Policy.BlockCategories))
			}
			for _, cat := range got.Policy.BlockCategories {
				if !isSafeCategoryToken(cat) {
					t.Fatalf("decoded unsafe category %q", cat)
				}
			}
			if len(got.Glossary) > maxGlossaryEntries {
				t.Fatalf("decoded too many glossary entries: %d", len(got.Glossary))
			}
			for _, g := range got.Glossary {
				if g.Term == "" || len(g.Term) > maxGlossaryTermLen || hasControlChars(g.Term) || !isSafeCategoryToken(g.Category) {
					t.Fatalf("decoded unsafe glossary entry: %+v", g)
				}
			}
			if _, hasEvil := got.RoutingPolicies["evil_kind"]; hasEvil {
				t.Fatal("decoded unknown taskKind evil_kind")
			}
			dc := got.RoutingPolicies["deep_coding"]
			if dc.Tier == "cloud_with_airlock" && !dc.RequirePrivacyAirlockOnCloud {
				t.Fatal("decoded cloud_with_airlock without RequirePrivacyAirlockOnCloud")
			}
			if dc.LatencyBudgetMs <= 0 || dc.LatencyBudgetMs > maxLatencyBudgetMs ||
				dc.MinConfidence < 0 || dc.MinConfidence > 1 ||
				dc.MaxConsecutiveToolErrors < 0 || dc.MaxConsecutiveToolErrors > maxRetryOrErrorLimit ||
				dc.MaxSchemaRetries < 0 || dc.MaxSchemaRetries > maxRetryOrErrorLimit {
				t.Fatalf("decoded out-of-range routing policy: %+v", dc)
			}
			if !isSafeModelID(got.ReferenceModelID) {
				t.Fatalf("decoded unsafe ReferenceModelID %q", got.ReferenceModelID)
			}
		})
	})

	t.Run("in-memory fallback caps distinct entries at maxInMemoryConfigCount while allowing in-place updates", func(t *testing.T) {
		t.Parallel()

		// Pre-populate one Service to exact capacity maxInMemoryConfigCount once
		// so rapid checks run in microseconds while exercising the real boundary.
		svc := NewService(nil)
		baseDefault := DefaultPrivacyRouterConfig("t_seed", "c_seed")
		for i := range maxInMemoryConfigCount {
			comp := fmt.Sprintf("seed_comp_%d", i)
			svc.memPrivacy[privacyConfigKey{tenantID: "seed_tenant", computerID: comp}] = baseDefault
			svc.memMesh[comp] = ComputeMeshConfig{ComputerID: comp, GameModeEnabled: true}
		}

		ctx := context.Background()
		rapid.Check(t, func(t *rapid.T) {
			// Any brand-new key must be rejected with ErrMemoryCapacityExceeded without growing map.
			newTenant := "new_tenant_" + rapid.StringMatching(`[a-z0-9]{1,12}`).Draw(t, "newTenant")
			newComp := "new_comp_" + rapid.StringMatching(`[a-z0-9]{1,12}`).Draw(t, "newComp")
			newCfg := DefaultPrivacyRouterConfig(newTenant, newComp)
			if _, err := svc.SavePrivacyRouterConfig(ctx, newCfg); !errors.Is(err, ErrMemoryCapacityExceeded) {
				t.Fatalf("SavePrivacyRouterConfig at cap err=%v, want ErrMemoryCapacityExceeded", err)
			}
			if len(svc.memPrivacy) != maxInMemoryConfigCount {
				t.Fatalf("memPrivacy grew past cap: %d", len(svc.memPrivacy))
			}
			if _, err := svc.SetComputeMeshGameMode(ctx, newComp, false); !errors.Is(err, ErrMemoryCapacityExceeded) {
				t.Fatalf("SetComputeMeshGameMode at cap err=%v, want ErrMemoryCapacityExceeded", err)
			}
			if len(svc.memMesh) != maxInMemoryConfigCount {
				t.Fatalf("memMesh grew past cap: %d", len(svc.memMesh))
			}

			// Updating an existing key at capacity must succeed in place.
			existingIdx := rapid.IntRange(0, maxInMemoryConfigCount-1).Draw(t, "existingIdx")
			existingComp := fmt.Sprintf("seed_comp_%d", existingIdx)
			updCfg := DefaultPrivacyRouterConfig("seed_tenant", existingComp)
			updCfg.Policy.Mode = rapid.SampledFrom(allValidPolicyModes).Draw(t, "updMode")
			saved, err := svc.SavePrivacyRouterConfig(ctx, updCfg)
			if err != nil || saved.Policy.Mode != updCfg.Policy.Mode {
				t.Fatalf("in-place SavePrivacyRouterConfig at cap failed: saved=%+v err=%v", saved, err)
			}
			if len(svc.memPrivacy) != maxInMemoryConfigCount {
				t.Fatalf("in-place update changed memPrivacy len to %d", len(svc.memPrivacy))
			}

			gameMode := rapid.Bool().Draw(t, "gameMode")
			meshSaved, err := svc.SetComputeMeshGameMode(ctx, existingComp, gameMode)
			if err != nil || meshSaved.GameModeEnabled != gameMode {
				t.Fatalf("in-place SetComputeMeshGameMode at cap failed: saved=%+v err=%v", meshSaved, err)
			}
			if len(svc.memMesh) != maxInMemoryConfigCount {
				t.Fatalf("in-place update changed memMesh len to %d", len(svc.memMesh))
			}
		})
	})
}
