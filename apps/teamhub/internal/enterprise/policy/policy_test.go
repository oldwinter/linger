package policy

import (
	"errors"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

func TestMergeEffectivePolicyLockedFieldsAndHardening(t *testing.T) {
	org := OrgSecurityPolicy{
		Version:                        "org-2026.12",
		NetworkMode:                    NetworkModeLANAllowlist,
		AllowedEgressDomains:           []string{"*.corp.local", "10.20.0.0/16", "192.168.10.50"},
		PrivacyAirlockLocked:           true,
		PrivacyMinMode:                 PrivacyModeStandard,
		PrivacyRequiredBlockCategories: []string{"PRIVATE_KEY", "CONTRACT"},
		PrivacyOrgGlossary: []GlossaryEntry{
			{Term: "ProjectApollo", Category: "CUSTOM_TERM", CaseSensitive: false, WholeWord: false},
		},
		PrivacyOrgRegexRules: []RegexRule{
			{ID: "org-contract", Name: "Contract Number", Pattern: `\bHT-\d{4}-\d{4}\b`, Category: "CONTRACT"},
		},
		PrivacyDisallowCloudOverride: true,
		MCPPolicyMode:                MCPPolicyModeAllowlistOnly,
		MCPAllowedServers:            []string{"corp-wiki", "corp-git"},
		AllowExternalApps:            false,
		AllowExternalChannels:        false,
		AllowWebSearch:               false,
		AllowLocalVaultMounts:        true,
		ModelSourcePolicy:            ModelSourceLocalAndPoolOnly,
	}

	// Member tries to weaken every single setting.
	weakPersonal := PersonalSecurityPolicy{
		NetworkMode:                  NetworkModeUnrestricted,
		AllowedEgressDomains:         []string{"api.openai.com", "ai.corp.local", "10.20.1.0/24"},
		PrivacyMode:                  PrivacyModeOff,
		PrivacyBlockCategories:       []string{"EMAIL"},
		PrivacyGlossary:              []GlossaryEntry{{Term: "ProjectApollo", Category: "CUSTOM_TERM", CaseSensitive: true, WholeWord: true}, {Term: "MyClient", Category: "COMPANY"}},
		PrivacyRegexRules:            []RegexRule{{ID: "org-contract", Pattern: `\bNOOP\b`, Category: "CONTRACT", Disabled: true}, {ID: "personal-id", Pattern: `\bEMP-\d{5}\b`, Category: "CUSTOM_TERM"}},
		PrivacyDisallowCloudOverride: false,
		MCPPolicyMode:                MCPPolicyModeUnrestricted,
		MCPAllowedServers:            []string{"corp-git", "rogue-mcp"},
		AllowExternalApps:            true,
		AllowExternalChannels:        true,
		AllowWebSearch:               true,
		AllowLocalVaultMounts:        false, // Personal tightens local vault mounts -> should be respected!
		ModelSourcePolicy:            ModelSourceAny,
	}

	eff := MergeEffectivePolicy(org, weakPersonal)

	if eff.NetworkMode != NetworkModeLANAllowlist {
		t.Fatalf("NetworkMode = %q, want %q", eff.NetworkMode, NetworkModeLANAllowlist)
	}
	// Personal's api.openai.com was dropped; ai.corp.local and 10.20.1.0/24 are covered by org baseline.
	wantEgress := []string{"10.20.1.0/24", "ai.corp.local"}
	if strings.Join(eff.AllowedEgressDomains, ",") != strings.Join(wantEgress, ",") {
		t.Fatalf("AllowedEgressDomains = %v, want %v", eff.AllowedEgressDomains, wantEgress)
	}
	if !eff.PrivacyAirlockLocked {
		t.Fatal("PrivacyAirlockLocked must remain true")
	}
	if eff.PrivacyMode != PrivacyModeStandard {
		t.Fatalf("PrivacyMode = %q, want %q", eff.PrivacyMode, PrivacyModeStandard)
	}
	// Required block categories merged via union.
	wantCats := "CONTRACT,EMAIL,PRIVATE_KEY"
	if got := strings.Join(eff.PrivacyBlockCategories, ","); got != wantCats {
		t.Fatalf("PrivacyBlockCategories = %q, want %q", got, wantCats)
	}
	// Org glossary term must keep its non-weakened flags (CaseSensitive=false, WholeWord=false),
	// while personal's extra term MyClient is preserved.
	if len(eff.PrivacyGlossary) != 2 {
		t.Fatalf("PrivacyGlossary len = %d, want 2: %+v", len(eff.PrivacyGlossary), eff.PrivacyGlossary)
	}
	var foundApollo bool
	for _, g := range eff.PrivacyGlossary {
		if g.Term == "ProjectApollo" {
			foundApollo = true
			if g.CaseSensitive || g.WholeWord {
				t.Fatalf("org glossary entry was weakened: %+v", g)
			}
		}
	}
	if !foundApollo {
		t.Fatal("org glossary term ProjectApollo missing from effective policy")
	}
	// Org regex rule must stay active with original pattern; personal rule added.
	if len(eff.PrivacyRegexRules) != 2 {
		t.Fatalf("PrivacyRegexRules len = %d, want 2: %+v", len(eff.PrivacyRegexRules), eff.PrivacyRegexRules)
	}
	if eff.PrivacyRegexRules[0].ID != "org-contract" || eff.PrivacyRegexRules[0].Pattern != `\bHT-\d{4}-\d{4}\b` || eff.PrivacyRegexRules[0].Disabled {
		t.Fatalf("org regex rule was altered: %+v", eff.PrivacyRegexRules[0])
	}
	if !eff.PrivacyDisallowCloudOverride {
		t.Fatal("PrivacyDisallowCloudOverride must remain true")
	}
	if eff.MCPPolicyMode != MCPPolicyModeAllowlistOnly {
		t.Fatalf("MCPPolicyMode = %q, want allowlist_only", eff.MCPPolicyMode)
	}
	if got := strings.Join(eff.MCPAllowedServers, ","); got != "corp-git" {
		t.Fatalf("MCPAllowedServers = %q, want corp-git", got)
	}
	if eff.AllowExternalApps || eff.AllowExternalChannels || eff.AllowWebSearch {
		t.Fatalf("disabled org capabilities leaked: apps=%v channels=%v web=%v", eff.AllowExternalApps, eff.AllowExternalChannels, eff.AllowWebSearch)
	}
	if eff.AllowLocalVaultMounts {
		t.Fatal("personal tightening AllowLocalVaultMounts=false should be honored")
	}
	if eff.ModelSourcePolicy != ModelSourceLocalAndPoolOnly {
		t.Fatalf("ModelSourcePolicy = %q, want local_and_pool_only", eff.ModelSourcePolicy)
	}

	// Verify LockedFields metadata for UI rendering.
	for _, wantField := range []struct {
		field    string
		readOnly bool
	}{
		{"network_mode", false},
		{"allowed_egress_domains", false},
		{"privacy_airlock_locked", true},
		{"privacy_min_mode", false},
		{"privacy_required_block_categories", false},
		{"privacy_org_glossary", false},
		{"privacy_org_regex_rules", false},
		{"privacy_disallow_cloud_override", true},
		{"mcp_policy_mode", false},
		{"mcp_allowed_servers", false},
		{"allow_external_apps", true},
		{"allow_external_channels", true},
		{"allow_web_search", true},
		{"model_source_policy", false},
	} {
		lf, ok := eff.IsFieldLocked(wantField.field)
		if !ok {
			t.Errorf("expected LockedFields to include %q", wantField.field)
			continue
		}
		if lf.ReadOnly != wantField.readOnly {
			t.Errorf("LockedField %q ReadOnly = %v, want %v", wantField.field, lf.ReadOnly, wantField.readOnly)
		}
	}
	if _, ok := eff.IsFieldLocked("allow_local_vault_mounts"); ok {
		t.Error("allow_local_vault_mounts is allowed by org and must not be marked locked")
	}
}

func TestValidateMemberPersonalUpdateReturnsPolicyLockedError(t *testing.T) {
	org := OrgSecurityPolicy{
		Version:                        "org-lock-v1",
		NetworkMode:                    NetworkModeLANAllowlist,
		AllowedEgressDomains:           []string{"*.corp.local", "10.20.0.0/16"},
		PrivacyAirlockLocked:           true,
		PrivacyMinMode:                 PrivacyModeStandard,
		PrivacyRequiredBlockCategories: []string{"PRIVATE_KEY", "CONTRACT"},
		PrivacyOrgGlossary: []GlossaryEntry{
			{Term: "ProjectApollo", Category: "CUSTOM_TERM", CaseSensitive: false, WholeWord: false},
		},
		PrivacyOrgRegexRules: []RegexRule{
			{ID: "org-contract", Pattern: `\bHT-\d{4}-\d{4}\b`, Category: "CONTRACT"},
		},
		PrivacyDisallowCloudOverride: true,
		MCPPolicyMode:                MCPPolicyModeAllowlistOnly,
		MCPAllowedServers:            []string{"corp-wiki", "corp-git"},
		AllowExternalApps:            false,
		AllowExternalChannels:        false,
		AllowWebSearch:               false,
		AllowLocalVaultMounts:        false,
		ModelSourcePolicy:            ModelSourceLocalAndPoolOnly,
	}

	validBase := PersonalSecurityPolicy{
		NetworkMode:                  NetworkModeLANAllowlist,
		AllowedEgressDomains:         []string{"ai.corp.local", "10.20.1.0/24"},
		PrivacyMode:                  PrivacyModeStrict,
		PrivacyBlockCategories:       []string{"PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"},
		PrivacyGlossary:              []GlossaryEntry{{Term: "ProjectApollo", Category: "CUSTOM_TERM"}, {Term: "ExtraTerm", Category: "COMPANY"}},
		PrivacyRegexRules:            []RegexRule{{ID: "org-contract", Pattern: `\bHT-\d{4}-\d{4}\b`, Category: "CONTRACT"}},
		PrivacyDisallowCloudOverride: true,
		MCPPolicyMode:                MCPPolicyModeAllowlistOnly,
		MCPAllowedServers:            []string{"corp-wiki"},
		AllowExternalApps:            false,
		AllowExternalChannels:        false,
		AllowWebSearch:               false,
		AllowLocalVaultMounts:        false,
		ModelSourcePolicy:            ModelSourcePoolOnly,
	}

	if err := ValidateMemberPersonalUpdate(org, validBase); err != nil {
		t.Fatalf("compliant hardened personal update must succeed, got %v", err)
	}

	cases := []struct {
		name      string
		mutate    func(p *PersonalSecurityPolicy)
		wantField string
	}{
		{
			name:      "downgrade network_mode",
			mutate:    func(p *PersonalSecurityPolicy) { p.NetworkMode = NetworkModeUnrestricted },
			wantField: "network_mode",
		},
		{
			name: "widen allowed_egress_domains with public domain",
			mutate: func(p *PersonalSecurityPolicy) {
				p.AllowedEgressDomains = append(p.AllowedEgressDomains, "api.openai.com")
			},
			wantField: "allowed_egress_domains",
		},
		{
			name:      "disable locked privacy airlock",
			mutate:    func(p *PersonalSecurityPolicy) { p.PrivacyMode = PrivacyModeOff },
			wantField: "privacy_airlock_locked",
		},
		{
			name:      "downgrade privacy mode below standard",
			mutate:    func(p *PersonalSecurityPolicy) { p.PrivacyMode = PrivacyModePermissive },
			wantField: "privacy_min_mode",
		},
		{
			name:      "remove required block category",
			mutate:    func(p *PersonalSecurityPolicy) { p.PrivacyBlockCategories = []string{"PRIVATE_KEY"} },
			wantField: "privacy_required_block_categories",
		},
		{
			name: "delete org glossary term",
			mutate: func(p *PersonalSecurityPolicy) {
				p.PrivacyGlossary = []GlossaryEntry{{Term: "ExtraTerm", Category: "COMPANY"}}
			},
			wantField: "privacy_org_glossary",
		},
		{
			name: "weaken org glossary term to case-sensitive",
			mutate: func(p *PersonalSecurityPolicy) {
				p.PrivacyGlossary = []GlossaryEntry{{Term: "ProjectApollo", Category: "CUSTOM_TERM", CaseSensitive: true}}
			},
			wantField: "privacy_org_glossary",
		},
		{
			name:      "delete org regex rule",
			mutate:    func(p *PersonalSecurityPolicy) { p.PrivacyRegexRules = nil },
			wantField: "privacy_org_regex_rules",
		},
		{
			name: "disable org regex rule",
			mutate: func(p *PersonalSecurityPolicy) {
				p.PrivacyRegexRules = []RegexRule{{ID: "org-contract", Pattern: `\bHT-\d{4}-\d{4}\b`, Category: "CONTRACT", Disabled: true}}
			},
			wantField: "privacy_org_regex_rules",
		},
		{
			name:      "re-enable cloud override",
			mutate:    func(p *PersonalSecurityPolicy) { p.PrivacyDisallowCloudOverride = false },
			wantField: "privacy_disallow_cloud_override",
		},
		{
			name:      "downgrade mcp_policy_mode",
			mutate:    func(p *PersonalSecurityPolicy) { p.MCPPolicyMode = MCPPolicyModeUnrestricted },
			wantField: "mcp_policy_mode",
		},
		{
			name:      "add unallowlisted MCP server",
			mutate:    func(p *PersonalSecurityPolicy) { p.MCPAllowedServers = []string{"corp-wiki", "rogue-server"} },
			wantField: "mcp_allowed_servers",
		},
		{
			name:      "re-enable external apps",
			mutate:    func(p *PersonalSecurityPolicy) { p.AllowExternalApps = true },
			wantField: "allow_external_apps",
		},
		{
			name:      "re-enable external channels",
			mutate:    func(p *PersonalSecurityPolicy) { p.AllowExternalChannels = true },
			wantField: "allow_external_channels",
		},
		{
			name:      "re-enable web search",
			mutate:    func(p *PersonalSecurityPolicy) { p.AllowWebSearch = true },
			wantField: "allow_web_search",
		},
		{
			name:      "re-enable local vault mounts",
			mutate:    func(p *PersonalSecurityPolicy) { p.AllowLocalVaultMounts = true },
			wantField: "allow_local_vault_mounts",
		},
		{
			name:      "downgrade model_source_policy to any",
			mutate:    func(p *PersonalSecurityPolicy) { p.ModelSourcePolicy = ModelSourceAny },
			wantField: "model_source_policy",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			proposed := validBase
			proposed.AllowedEgressDomains = append([]string(nil), validBase.AllowedEgressDomains...)
			proposed.PrivacyBlockCategories = append([]string(nil), validBase.PrivacyBlockCategories...)
			proposed.PrivacyGlossary = append([]GlossaryEntry(nil), validBase.PrivacyGlossary...)
			proposed.PrivacyRegexRules = append([]RegexRule(nil), validBase.PrivacyRegexRules...)
			proposed.MCPAllowedServers = append([]string(nil), validBase.MCPAllowedServers...)
			tc.mutate(&proposed)

			err := ValidateMemberPersonalUpdate(org, proposed)
			if err == nil {
				t.Fatalf("expected PolicyLockedError for %s, got nil", tc.name)
			}
			if !errors.Is(err, ErrPolicyLocked) {
				t.Fatalf("errors.Is(err, ErrPolicyLocked) = false for %v", err)
			}
			var lockedErr *PolicyLockedError
			if !errors.As(err, &lockedErr) {
				t.Fatalf("expected *PolicyLockedError, got %T", err)
			}
			if lockedErr.Code != ErrorCodePolicyLocked {
				t.Errorf("Code = %q, want %q", lockedErr.Code, ErrorCodePolicyLocked)
			}
			if lockedErr.Field != tc.wantField {
				t.Errorf("Field = %q, want %q", lockedErr.Field, tc.wantField)
			}
			if lockedErr.Reason == "" {
				t.Error("Reason must not be empty")
			}
		})
	}
}

func TestValidateOrgPolicy(t *testing.T) {
	if err := ValidateOrgPolicy(DefaultOrgSecurityPolicy()); err != nil {
		t.Fatalf("DefaultOrgSecurityPolicy invalid: %v", err)
	}
	if err := ValidateOrgPolicy(StrictAirgapOrgSecurityPolicy()); err != nil {
		t.Fatalf("StrictAirgapOrgSecurityPolicy invalid: %v", err)
	}

	// Wildcard domain is invalid in strict_airgap.
	badAirgap := StrictAirgapOrgSecurityPolicy()
	badAirgap.AllowedEgressDomains = []string{"*.corp.local"}
	if err := ValidateOrgPolicy(badAirgap); !errors.Is(err, ErrInvalidPolicy) {
		t.Errorf("strict_airgap with wildcard domain = %v, want ErrInvalidPolicy", err)
	}

	// Exact private endpoint is valid in strict_airgap.
	goodAirgap := StrictAirgapOrgSecurityPolicy()
	goodAirgap.AllowedEgressDomains = []string{"192.168.10.50", "oidc.corp.local"}
	if err := ValidateOrgPolicy(goodAirgap); err != nil {
		t.Errorf("strict_airgap with exact registered private nodes failed: %v", err)
	}

	// Cloud IMDS in allowlist is rejected.
	badIMDS := DefaultOrgSecurityPolicy()
	badIMDS.NetworkMode = NetworkModeLANAllowlist
	badIMDS.AllowedEgressDomains = []string{"169.254.169.254"}
	if err := ValidateOrgPolicy(badIMDS); !errors.Is(err, ErrInvalidPolicy) {
		t.Errorf("IMDS in allowed_egress_domains = %v, want ErrInvalidPolicy", err)
	}
}

func genNetworkMode(t *rapid.T, label string) NetworkMode {
	return rapid.SampledFrom([]NetworkMode{
		NetworkModeUnrestricted,
		NetworkModeLANAllowlist,
		NetworkModeStrictAirgap,
	}).Draw(t, label)
}

func genPrivacyMode(t *rapid.T, label string) PrivacyMode {
	return rapid.SampledFrom([]PrivacyMode{
		PrivacyModeOff,
		PrivacyModePermissive,
		PrivacyModeStandard,
		PrivacyModeStrict,
	}).Draw(t, label)
}

func genMCPMode(t *rapid.T, label string) MCPPolicyMode {
	return rapid.SampledFrom([]MCPPolicyMode{
		MCPPolicyModeUnrestricted,
		MCPPolicyModeAllowlistOnly,
		MCPPolicyModeDisabled,
	}).Draw(t, label)
}

func genModelSourcePolicy(t *rapid.T, label string) ModelSourcePolicy {
	return rapid.SampledFrom([]ModelSourcePolicy{
		ModelSourceAny,
		ModelSourceLocalAndPoolOnly,
		ModelSourcePoolOnly,
	}).Draw(t, label)
}

func genOrgPolicy(t *rapid.T) OrgSecurityPolicy {
	netMode := genNetworkMode(t, "orgNetMode")
	var egressPool []string
	if netMode == NetworkModeStrictAirgap {
		egressPool = []string{"192.168.10.50", "10.20.1.5", "oidc.corp.local", "macstudio.corp.local"}
	} else {
		egressPool = []string{"*.corp.local", "oidc.corp.local", "macstudio.corp.local", "10.20.0.0/16", "192.168.10.50"}
	}
	egress := rapid.SliceOfN(rapid.SampledFrom(egressPool), 0, 3).Draw(t, "orgEgress")
	cats := rapid.SliceOfN(rapid.SampledFrom([]string{"PRIVATE_KEY", "CONTRACT", "SOURCE_CODE", "SSN", "EMAIL"}), 0, 4).Draw(t, "orgCats")
	glossaryTerms := rapid.SliceOfN(rapid.SampledFrom([]string{"ProjectApollo", "ClientOrion", "VaultKey"}), 0, 3).Draw(t, "orgGlossaryTerms")
	glossary := make([]GlossaryEntry, 0, len(glossaryTerms))
	for i, term := range glossaryTerms {
		glossary = append(glossary, GlossaryEntry{
			Term:          term,
			Category:      "CUSTOM_TERM",
			CaseSensitive: rapid.Bool().Draw(t, "orgGlossCS_"+string(rune('0'+i))),
			WholeWord:     rapid.Bool().Draw(t, "orgGlossWW_"+string(rune('0'+i))),
		})
	}
	regexChoices := []RegexRule{
		{ID: "r-contract", Pattern: `\bHT-\d{4}-\d{4}\b`, Category: "CONTRACT"},
		{ID: "r-tax", Pattern: `\b91\d{6}[0-9A-Z]{10}\b`, Category: "TAX_ID"},
	}
	regexRules := rapid.SliceOfN(rapid.SampledFrom(regexChoices), 0, 2).Draw(t, "orgRegex")
	mcpServers := rapid.SliceOfN(rapid.SampledFrom([]string{"corp-wiki", "corp-git", "corp-jira"}), 0, 3).Draw(t, "orgMCPServers")

	return OrgSecurityPolicy{
		Version:                        "prop-v1",
		NetworkMode:                    netMode,
		AllowedEgressDomains:           egress,
		PrivacyAirlockLocked:           rapid.Bool().Draw(t, "orgAirlockLocked"),
		PrivacyMinMode:                 genPrivacyMode(t, "orgPrivacyMin"),
		PrivacyRequiredBlockCategories: cats,
		PrivacyOrgGlossary:             glossary,
		PrivacyOrgRegexRules:           regexRules,
		PrivacyDisallowCloudOverride:   rapid.Bool().Draw(t, "orgDisallowCloudOverride"),
		MCPPolicyMode:                  genMCPMode(t, "orgMCPMode"),
		MCPAllowedServers:              mcpServers,
		AllowExternalApps:              rapid.Bool().Draw(t, "orgAllowApps"),
		AllowExternalChannels:          rapid.Bool().Draw(t, "orgAllowChannels"),
		AllowWebSearch:                 rapid.Bool().Draw(t, "orgAllowWeb"),
		AllowLocalVaultMounts:          rapid.Bool().Draw(t, "orgAllowVault"),
		ModelSourcePolicy:              genModelSourcePolicy(t, "orgModelSource"),
	}
}

func genPersonalPolicy(t *rapid.T) PersonalSecurityPolicy {
	egressPool := []string{
		"*.corp.local", "ai.corp.local", "oidc.corp.local", "api.openai.com",
		"10.20.1.0/24", "10.20.1.5", "192.168.10.50", "8.8.8.8", "169.254.169.254",
	}
	egress := rapid.SliceOfN(rapid.SampledFrom(egressPool), 0, 4).Draw(t, "persEgress")
	if rapid.Bool().Draw(t, "persNilEgress") {
		egress = nil
	}
	cats := rapid.SliceOfN(rapid.SampledFrom([]string{"PRIVATE_KEY", "CONTRACT", "EMAIL", "PHONE"}), 0, 3).Draw(t, "persCats")
	glossaryTerms := rapid.SliceOfN(rapid.SampledFrom([]string{"ProjectApollo", "ClientOrion", "PersonalSecret"}), 0, 3).Draw(t, "persGlossaryTerms")
	glossary := make([]GlossaryEntry, 0, len(glossaryTerms))
	for i, term := range glossaryTerms {
		glossary = append(glossary, GlossaryEntry{
			Term:          term,
			Category:      "CUSTOM_TERM",
			CaseSensitive: rapid.Bool().Draw(t, "persGlossCS_"+string(rune('0'+i))),
			WholeWord:     rapid.Bool().Draw(t, "persGlossWW_"+string(rune('0'+i))),
		})
	}
	regexChoices := []RegexRule{
		{ID: "r-contract", Pattern: `\bNOOP\b`, Category: "CONTRACT", Disabled: true},
		{ID: "r-personal", Pattern: `\bEMP-\d{4}\b`, Category: "EMPLOYEE_ID"},
	}
	regexRules := rapid.SliceOfN(rapid.SampledFrom(regexChoices), 0, 2).Draw(t, "persRegex")
	mcpServers := rapid.SliceOfN(rapid.SampledFrom([]string{"corp-wiki", "corp-git", "rogue-mcp"}), 0, 3).Draw(t, "persMCPServers")
	if rapid.Bool().Draw(t, "persNilMCP") {
		mcpServers = nil
	}

	return PersonalSecurityPolicy{
		NetworkMode:                  genNetworkMode(t, "persNetMode"),
		AllowedEgressDomains:         egress,
		PrivacyMode:                  genPrivacyMode(t, "persPrivacyMode"),
		PrivacyBlockCategories:       cats,
		PrivacyGlossary:              glossary,
		PrivacyRegexRules:            regexRules,
		PrivacyDisallowCloudOverride: rapid.Bool().Draw(t, "persDisallowCloud"),
		MCPPolicyMode:                genMCPMode(t, "persMCPMode"),
		MCPAllowedServers:            mcpServers,
		AllowExternalApps:            rapid.Bool().Draw(t, "persAllowApps"),
		AllowExternalChannels:        rapid.Bool().Draw(t, "persAllowChannels"),
		AllowWebSearch:               rapid.Bool().Draw(t, "persAllowWeb"),
		AllowLocalVaultMounts:        rapid.Bool().Draw(t, "persAllowVault"),
		ModelSourcePolicy:            genModelSourcePolicy(t, "persModelSource"),
	}
}

func TestProperty_OrgPolicyLockMonotonicInvariant(t *testing.T) {
	candidateTargets := []string{
		"127.0.0.1",
		"192.168.10.50",
		"10.20.1.5",
		"172.16.0.1",
		"8.8.8.8",
		"169.254.169.254",
		"fe80::1",
		"oidc.corp.local",
		"ai.corp.local",
		"macstudio.corp.local",
		"api.openai.com",
		"metadata.google.internal",
	}
	candidateMCP := []string{"corp-wiki", "corp-git", "corp-jira", "rogue-mcp"}
	candidateModels := []ModelSourceKind{ModelSourceKindCloud, ModelSourceKindLocal, ModelSourceKindInferencePool}
	candidateCaps := []Capability{
		CapabilityExternalApps,
		CapabilityExternalChannels,
		CapabilityWebSearch,
		CapabilityLocalVaultMounts,
		CapabilityCloudOverride,
	}

	rapid.Check(t, func(t *rapid.T) {
		org := genOrgPolicy(t)
		personal := genPersonalPolicy(t)

		// Compute org baseline effective policy (with maximally permissive personal) and merged effective policy.
		orgBaseline := MergeEffectivePolicy(org, PersonalSecurityPolicy{
			NetworkMode:           NetworkModeUnrestricted,
			PrivacyMode:           PrivacyModeOff,
			MCPPolicyMode:         MCPPolicyModeUnrestricted,
			AllowExternalApps:     true,
			AllowExternalChannels: true,
			AllowWebSearch:        true,
			AllowLocalVaultMounts: true,
			ModelSourcePolicy:     ModelSourceAny,
		})
		eff := MergeEffectivePolicy(org, personal)

		// 1. Ordered strictness lattices: Effective >= OrgFloor.
		effNetR, _ := eff.NetworkMode.Rank()
		orgNetR, _ := orgBaseline.NetworkMode.Rank()
		if effNetR < orgNetR {
			t.Fatalf("NetworkMode weakened: eff=%q org=%q", eff.NetworkMode, orgBaseline.NetworkMode)
		}

		effPrivR, _ := eff.PrivacyMode.Rank()
		orgPrivR, _ := orgBaseline.PrivacyMode.Rank()
		if effPrivR < orgPrivR {
			t.Fatalf("PrivacyMode weakened: eff=%q org=%q", eff.PrivacyMode, orgBaseline.PrivacyMode)
		}
		if org.PrivacyAirlockLocked && eff.PrivacyMode == PrivacyModeOff {
			t.Fatalf("PrivacyAirlockLocked violated: eff.PrivacyMode == off")
		}

		effMCPR, _ := eff.MCPPolicyMode.Rank()
		orgMCPR, _ := orgBaseline.MCPPolicyMode.Rank()
		if effMCPR < orgMCPR {
			t.Fatalf("MCPPolicyMode weakened: eff=%q org=%q", eff.MCPPolicyMode, orgBaseline.MCPPolicyMode)
		}

		effModR, _ := eff.ModelSourcePolicy.Rank()
		orgModR, _ := orgBaseline.ModelSourcePolicy.Rank()
		if effModR < orgModR {
			t.Fatalf("ModelSourcePolicy weakened: eff=%q org=%q", eff.ModelSourcePolicy, orgBaseline.ModelSourcePolicy)
		}

		// 2. Boolean capability monotonicity: Effective.Allowed => Org.Allowed.
		for _, capKind := range candidateCaps {
			if EvaluateCapability(eff, capKind).Allowed && !EvaluateCapability(orgBaseline, capKind).Allowed {
				t.Fatalf("capability %q allowed in effective policy but forbidden by org baseline", capKind)
			}
		}

		// 3. Egress monotonicity: Effective.Allowed(target) => Org.Allowed(target).
		for _, target := range candidateTargets {
			if EvaluateEgressTarget(eff, target).Allowed && !EvaluateEgressTarget(orgBaseline, target).Allowed {
				t.Fatalf("egress target %q allowed in effective policy (%+v) but forbidden by org baseline (%+v)", target, eff, orgBaseline)
			}
		}

		// 4. MCP monotonicity: Effective.Allowed(server) => Org.Allowed(server).
		for _, srv := range candidateMCP {
			if EvaluateMCPServer(eff, srv).Allowed && !EvaluateMCPServer(orgBaseline, srv).Allowed {
				t.Fatalf("MCP server %q allowed in effective policy but forbidden by org baseline", srv)
			}
		}

		// 5. Model source monotonicity: Effective.Allowed(source) => Org.Allowed(source).
		for _, src := range candidateModels {
			if EvaluateModelSource(eff, src).Allowed && !EvaluateModelSource(orgBaseline, src).Allowed {
				t.Fatalf("model source %q allowed in effective policy but forbidden by org baseline", src)
			}
		}

		// 6. Required block categories superset invariant.
		effCatSet := make(map[string]struct{}, len(eff.PrivacyBlockCategories))
		for _, c := range eff.PrivacyBlockCategories {
			effCatSet[c] = struct{}{}
		}
		for _, req := range normalizeCategoryList(org.PrivacyRequiredBlockCategories) {
			if _, ok := effCatSet[req]; !ok {
				t.Fatalf("org required block category %q missing from effective policy", req)
			}
		}

		// 7. Org glossary retention & non-weakening invariant.
		for _, g := range org.PrivacyOrgGlossary {
			if !glossaryRetainsOrgEntry(eff.PrivacyGlossary, g) {
				t.Fatalf("org glossary entry %+v missing or weakened in effective policy %+v", g, eff.PrivacyGlossary)
			}
		}

		// 8. Org active regex rule retention invariant.
		for _, r := range org.PrivacyOrgRegexRules {
			if r.Disabled {
				continue
			}
			if !regexListRetainsOrgRule(eff.PrivacyRegexRules, r) {
				t.Fatalf("org regex rule %+v missing or altered in effective policy %+v", r, eff.PrivacyRegexRules)
			}
		}

		// 9. Round-trip coherence: Effective converted back to PersonalSecurityPolicy MUST pass ValidateMemberPersonalUpdate.
		effAsPersonal := PersonalSecurityPolicy{
			NetworkMode:                  eff.NetworkMode,
			AllowedEgressDomains:         eff.AllowedEgressDomains,
			PrivacyMode:                  eff.PrivacyMode,
			PrivacyBlockCategories:       eff.PrivacyBlockCategories,
			PrivacyGlossary:              eff.PrivacyGlossary,
			PrivacyRegexRules:            eff.PrivacyRegexRules,
			PrivacyDisallowCloudOverride: eff.PrivacyDisallowCloudOverride,
			MCPPolicyMode:                eff.MCPPolicyMode,
			MCPAllowedServers:            eff.MCPAllowedServers,
			AllowExternalApps:            eff.AllowExternalApps,
			AllowExternalChannels:        eff.AllowExternalChannels,
			AllowWebSearch:               eff.AllowWebSearch,
			AllowLocalVaultMounts:        eff.AllowLocalVaultMounts,
			ModelSourcePolicy:            eff.ModelSourcePolicy,
		}
		if err := ValidateMemberPersonalUpdate(org, effAsPersonal); err != nil {
			t.Fatalf("merged effective policy failed ValidateMemberPersonalUpdate: %v\norg=%+v\neff=%+v", err, org, eff)
		}
	})
}
