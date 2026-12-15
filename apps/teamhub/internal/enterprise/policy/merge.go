package policy

import (
	"fmt"
	"sort"
	"strings"
)

// ValidateOrgPolicy validates an organization security baseline before
// persistence or enforcement.
func ValidateOrgPolicy(org OrgSecurityPolicy) error {
	if _, ok := org.NetworkMode.Rank(); !ok {
		return fmt.Errorf("%w: invalid network_mode %q", ErrInvalidPolicy, org.NetworkMode)
	}
	if _, ok := org.PrivacyMinMode.Rank(); !ok {
		return fmt.Errorf("%w: invalid privacy_min_mode %q", ErrInvalidPolicy, org.PrivacyMinMode)
	}
	if _, ok := org.MCPPolicyMode.Rank(); !ok {
		return fmt.Errorf("%w: invalid mcp_policy_mode %q", ErrInvalidPolicy, org.MCPPolicyMode)
	}
	if _, ok := org.ModelSourcePolicy.Rank(); !ok {
		return fmt.Errorf("%w: invalid model_source_policy %q", ErrInvalidPolicy, org.ModelSourcePolicy)
	}
	for _, raw := range org.AllowedEgressDomains {
		if containsPolicyNULByte(raw) {
			return fmt.Errorf("%w: allowed_egress_domains entry must not contain NUL bytes", ErrInvalidPolicy)
		}
		entry, err := ParseAllowlistEntry(raw)
		if err != nil {
			return fmt.Errorf("allowed_egress_domains: %w", err)
		}
		if org.NetworkMode == NetworkModeStrictAirgap &&
			entry.Kind != AllowlistEntryPrivateIP &&
			entry.Kind != AllowlistEntryExactDomain {
			return fmt.Errorf("%w: strict_airgap allows only exact registered private endpoints, not %q", ErrInvalidPolicy, raw)
		}
	}
	for _, cat := range org.PrivacyRequiredBlockCategories {
		if containsPolicyNULByte(cat) || !isValidCategoryName(normalizeCategory(cat)) {
			return fmt.Errorf("%w: invalid privacy_required_block_categories entry %q", ErrInvalidPolicy, cat)
		}
	}
	for _, entry := range org.PrivacyOrgGlossary {
		if containsPolicyNULByte(entry.Term) || strings.TrimSpace(entry.Term) == "" {
			return fmt.Errorf("%w: privacy_org_glossary term must not be empty or contain NUL bytes", ErrInvalidPolicy)
		}
		if containsPolicyNULByte(entry.Category) || !isValidCategoryName(normalizeCategory(entry.Category)) {
			return fmt.Errorf("%w: invalid privacy_org_glossary category %q", ErrInvalidPolicy, entry.Category)
		}
	}
	if err := ValidateRegexRules(org.PrivacyOrgRegexRules); err != nil {
		return fmt.Errorf("privacy_org_regex_rules: %w", err)
	}
	for _, srv := range org.MCPAllowedServers {
		if containsPolicyNULByte(srv) || normalizeServerID(srv) == "" {
			return fmt.Errorf("%w: mcp_allowed_servers entry must not be empty or contain NUL bytes", ErrInvalidPolicy)
		}
	}
	return nil
}

func resolveOrgNetworkMode(mode NetworkMode) NetworkMode {
	if mode == "" {
		return NetworkModeUnrestricted
	}
	if _, ok := mode.Rank(); !ok {
		return NetworkModeStrictAirgap // fail closed on corrupted org mode
	}
	return mode
}

func resolvePersonalNetworkMode(mode NetworkMode) NetworkMode {
	if _, ok := mode.Rank(); !ok {
		return NetworkModeUnrestricted
	}
	return mode
}

func resolveOrgPrivacyFloor(org OrgSecurityPolicy) PrivacyMode {
	floor := org.PrivacyMinMode
	if floor == "" {
		floor = PrivacyModeOff
	} else if _, ok := floor.Rank(); !ok {
		floor = PrivacyModeStrict // fail closed on corrupted org mode
	}
	if org.PrivacyAirlockLocked {
		r, _ := floor.Rank()
		permRank, _ := PrivacyModePermissive.Rank()
		if r < permRank {
			floor = PrivacyModePermissive
		}
	}
	return floor
}

func resolvePersonalPrivacyMode(mode PrivacyMode) PrivacyMode {
	if _, ok := mode.Rank(); !ok {
		return PrivacyModeOff
	}
	return mode
}

func resolveOrgMCPMode(mode MCPPolicyMode) MCPPolicyMode {
	if mode == "" {
		return MCPPolicyModeUnrestricted
	}
	if _, ok := mode.Rank(); !ok {
		return MCPPolicyModeDisabled // fail closed
	}
	return mode
}

func resolvePersonalMCPMode(mode MCPPolicyMode) MCPPolicyMode {
	if _, ok := mode.Rank(); !ok {
		return MCPPolicyModeUnrestricted
	}
	return mode
}

func resolveOrgModelSourcePolicy(p ModelSourcePolicy) ModelSourcePolicy {
	if p == "" {
		return ModelSourceAny
	}
	if _, ok := p.Rank(); !ok {
		return ModelSourcePoolOnly // fail closed
	}
	return p
}

func resolvePersonalModelSourcePolicy(p ModelSourcePolicy) ModelSourcePolicy {
	if _, ok := p.Rank(); !ok {
		return ModelSourceAny
	}
	return p
}

// MergeEffectivePolicy computes the monotonically hardened effective security
// policy from an organization baseline (org) and a member's personal settings
// (personal). Personal preferences can only tighten controls and can never
// reduce any security property below org's floor. LockedFields lists every
// field constrained by org for read-only / floor UI rendering.
func MergeEffectivePolicy(org OrgSecurityPolicy, personal PersonalSecurityPolicy) EffectivePolicy {
	var locked []LockedField

	// 1. Network mode: max(org, personal).
	orgNet := resolveOrgNetworkMode(org.NetworkMode)
	persNet := resolvePersonalNetworkMode(personal.NetworkMode)
	effNet := orgNet
	orgNetRank, _ := orgNet.Rank()
	persNetRank, _ := persNet.Rank()
	if persNetRank > orgNetRank {
		effNet = persNet
	}
	if orgNetRank > 0 {
		locked = append(locked, LockedField{
			Field:    "network_mode",
			Reason:   "enforced_by_org_network_baseline",
			OrgFloor: string(orgNet),
			ReadOnly: orgNet == NetworkModeStrictAirgap,
		})
	}

	// 2. Allowed egress domains: monotonic subset of org allowlist.
	effEgress := mergeEgressAllowlist(orgNet, org.AllowedEgressDomains, persNet, personal.AllowedEgressDomains, effNet)
	if orgNet != NetworkModeUnrestricted {
		locked = append(locked, LockedField{
			Field:    "allowed_egress_domains",
			Reason:   "bounded_by_org_egress_allowlist",
			OrgFloor: strings.Join(canonicalAllowlistStrings(org.AllowedEgressDomains, orgNet), ","),
			ReadOnly: orgNet == NetworkModeStrictAirgap && len(org.AllowedEgressDomains) == 0,
		})
	}

	// 3. Privacy Airlock lock and minimum mode: max(orgFloor, personal).
	orgPrivFloor := resolveOrgPrivacyFloor(org)
	persPriv := resolvePersonalPrivacyMode(personal.PrivacyMode)
	effPriv := orgPrivFloor
	orgPrivRank, _ := orgPrivFloor.Rank()
	persPrivRank, _ := persPriv.Rank()
	if persPrivRank > orgPrivRank {
		effPriv = persPriv
	}
	if org.PrivacyAirlockLocked {
		locked = append(locked, LockedField{
			Field:    "privacy_airlock_locked",
			Reason:   "privacy_airlock_locked_by_org",
			OrgFloor: "true",
			ReadOnly: true,
		})
	}
	if orgPrivRank > 0 {
		locked = append(locked, LockedField{
			Field:    "privacy_min_mode",
			Reason:   "privacy_mode_floor_enforced_by_org",
			OrgFloor: string(orgPrivFloor),
			ReadOnly: orgPrivFloor == PrivacyModeStrict,
		})
	}

	// 4. Required block categories: union(org, personal).
	effCategories := mergeCategories(org.PrivacyRequiredBlockCategories, personal.PrivacyBlockCategories)
	orgCategories := normalizeCategoryList(org.PrivacyRequiredBlockCategories)
	if len(orgCategories) > 0 {
		locked = append(locked, LockedField{
			Field:    "privacy_required_block_categories",
			Reason:   "org_required_block_categories_cannot_be_removed",
			OrgFloor: strings.Join(orgCategories, ","),
			ReadOnly: false,
		})
	}

	// 5. Organization glossary: monotonic union preserving org matching strictness.
	effGlossary := mergeGlossary(org.PrivacyOrgGlossary, personal.PrivacyGlossary)
	if len(org.PrivacyOrgGlossary) > 0 {
		locked = append(locked, LockedField{
			Field:    "privacy_org_glossary",
			Reason:   "org_glossary_terms_cannot_be_deleted_or_weakened",
			OrgFloor: fmt.Sprintf("%d_terms", len(org.PrivacyOrgGlossary)),
			ReadOnly: false,
		})
	}

	// 6. Organization regex rules: monotonic union keeping all active org rules.
	effRegex := mergeRegexRules(org.PrivacyOrgRegexRules, personal.PrivacyRegexRules)
	activeOrgRegex := countActiveRegexRules(org.PrivacyOrgRegexRules)
	if activeOrgRegex > 0 {
		locked = append(locked, LockedField{
			Field:    "privacy_org_regex_rules",
			Reason:   "org_regex_rules_cannot_be_deleted_or_disabled",
			OrgFloor: fmt.Sprintf("%d_rules", activeOrgRegex),
			ReadOnly: false,
		})
	}

	// 7. Disallow cloud override: org || personal (or strict_airgap).
	effDisallowCloud := org.PrivacyDisallowCloudOverride || personal.PrivacyDisallowCloudOverride || effNet == NetworkModeStrictAirgap
	if org.PrivacyDisallowCloudOverride || orgNet == NetworkModeStrictAirgap {
		reason := "cloud_override_disallowed_by_org"
		if !org.PrivacyDisallowCloudOverride && orgNet == NetworkModeStrictAirgap {
			reason = "strict_airgap_forbids_cloud_override"
		}
		locked = append(locked, LockedField{
			Field:    "privacy_disallow_cloud_override",
			Reason:   reason,
			OrgFloor: "true",
			ReadOnly: true,
		})
	}

	// 8. MCP policy mode and allowed servers: max(org, personal) and subset.
	orgMCP := resolveOrgMCPMode(org.MCPPolicyMode)
	persMCP := resolvePersonalMCPMode(personal.MCPPolicyMode)
	effMCP := orgMCP
	orgMCPRank, _ := orgMCP.Rank()
	persMCPRank, _ := persMCP.Rank()
	if persMCPRank > orgMCPRank {
		effMCP = persMCP
	}
	if orgMCPRank > 0 {
		locked = append(locked, LockedField{
			Field:    "mcp_policy_mode",
			Reason:   "mcp_policy_enforced_by_org",
			OrgFloor: string(orgMCP),
			ReadOnly: orgMCP == MCPPolicyModeDisabled,
		})
	}
	effMCPServers := mergeMCPServers(orgMCP, org.MCPAllowedServers, persMCP, personal.MCPAllowedServers, effMCP)
	if orgMCP != MCPPolicyModeUnrestricted {
		locked = append(locked, LockedField{
			Field:    "mcp_allowed_servers",
			Reason:   "bounded_by_org_mcp_allowlist",
			OrgFloor: strings.Join(normalizeServerList(org.MCPAllowedServers), ","),
			ReadOnly: orgMCP == MCPPolicyModeDisabled,
		})
	}

	// 9. Boolean capability flags: org && personal (false is stricter).
	effExternalApps := org.AllowExternalApps && personal.AllowExternalApps
	if !org.AllowExternalApps {
		locked = append(locked, LockedField{
			Field:    "allow_external_apps",
			Reason:   "external_apps_disabled_by_org",
			OrgFloor: "false",
			ReadOnly: true,
		})
	}

	effExternalChannels := org.AllowExternalChannels && personal.AllowExternalChannels
	if !org.AllowExternalChannels {
		locked = append(locked, LockedField{
			Field:    "allow_external_channels",
			Reason:   "external_channels_disabled_by_org",
			OrgFloor: "false",
			ReadOnly: true,
		})
	}

	effWebSearch := org.AllowWebSearch && personal.AllowWebSearch && effNet != NetworkModeStrictAirgap
	if !org.AllowWebSearch || orgNet == NetworkModeStrictAirgap {
		reason := "web_search_disabled_by_org"
		if org.AllowWebSearch && orgNet == NetworkModeStrictAirgap {
			reason = "strict_airgap_forbids_web_search"
		}
		locked = append(locked, LockedField{
			Field:    "allow_web_search",
			Reason:   reason,
			OrgFloor: "false",
			ReadOnly: true,
		})
	}

	effLocalVaultMounts := org.AllowLocalVaultMounts && personal.AllowLocalVaultMounts
	if !org.AllowLocalVaultMounts {
		locked = append(locked, LockedField{
			Field:    "allow_local_vault_mounts",
			Reason:   "local_vault_mounts_disabled_by_org",
			OrgFloor: "false",
			ReadOnly: true,
		})
	}

	// 10. Model source policy: max(org, personal), and at least local_and_pool_only under strict_airgap.
	orgModel := resolveOrgModelSourcePolicy(org.ModelSourcePolicy)
	if orgNet == NetworkModeStrictAirgap && orgModel == ModelSourceAny {
		orgModel = ModelSourceLocalAndPoolOnly
	}
	persModel := resolvePersonalModelSourcePolicy(personal.ModelSourcePolicy)
	effModel := orgModel
	orgModelRank, _ := orgModel.Rank()
	persModelRank, _ := persModel.Rank()
	if persModelRank > orgModelRank {
		effModel = persModel
	}
	if effNet == NetworkModeStrictAirgap && effModel == ModelSourceAny {
		effModel = ModelSourceLocalAndPoolOnly
	}
	if orgModelRank > 0 {
		locked = append(locked, LockedField{
			Field:    "model_source_policy",
			Reason:   "model_source_policy_enforced_by_org",
			OrgFloor: string(orgModel),
			ReadOnly: orgModel == ModelSourcePoolOnly,
		})
	}

	effAutoReviewLock := NormalizeAutoReviewLock(org.AutoReviewLock)
	if effAutoReviewLock.Locked {
		locked = append(locked, LockedField{
			Field:    "autoreview_locked",
			Reason:   "autoreview_locked_by_org",
			OrgFloor: "true",
			ReadOnly: true,
		})
	}

	if locked == nil {
		locked = []LockedField{}
	}

	return EffectivePolicy{
		OrgPolicyVersion:             strings.TrimSpace(org.Version),
		NetworkMode:                  effNet,
		AllowedEgressDomains:         effEgress,
		PrivacyAirlockLocked:         org.PrivacyAirlockLocked,
		PrivacyMode:                  effPriv,
		PrivacyMinMode:               orgPrivFloor,
		PrivacyBlockCategories:       effCategories,
		PrivacyGlossary:              effGlossary,
		PrivacyRegexRules:            effRegex,
		PrivacyDisallowCloudOverride: effDisallowCloud,
		MCPPolicyMode:                effMCP,
		MCPAllowedServers:            effMCPServers,
		AllowExternalApps:            effExternalApps,
		AllowExternalChannels:        effExternalChannels,
		AllowWebSearch:               effWebSearch,
		AllowLocalVaultMounts:        effLocalVaultMounts,
		ModelSourcePolicy:            effModel,
		AutoReviewLock:               effAutoReviewLock,
		LockedFields:                 locked,
	}
}

// ValidateMemberPersonalUpdate validates a member's proposed personal security
// update against org. Any attempt to downgrade a locked setting, remove/weaken
// organization glossary entries or regex rules, drop required block categories,
// widen egress or MCP allowlists, or re-enable a disabled capability returns a
// structured *PolicyLockedError with Code=="POLICY_LOCKED".
func ValidateMemberPersonalUpdate(org OrgSecurityPolicy, proposed PersonalSecurityPolicy) error {
	errs := ValidateMemberPersonalUpdateAll(org, proposed)
	if len(errs) > 0 {
		return errs[0]
	}
	return nil
}

// ValidateMemberPersonalUpdateAll returns all *PolicyLockedError violations
// found in proposed relative to org in deterministic field order.
func ValidateMemberPersonalUpdateAll(org OrgSecurityPolicy, proposed PersonalSecurityPolicy) []*PolicyLockedError {
	var errs []*PolicyLockedError

	// 1. Network mode.
	orgNet := resolveOrgNetworkMode(org.NetworkMode)
	orgNetRank, _ := orgNet.Rank()
	if proposed.NetworkMode != "" {
		persNetRank, ok := proposed.NetworkMode.Rank()
		if !ok || persNetRank < orgNetRank {
			errs = append(errs, newPolicyLockedError(
				"network_mode",
				"cannot_downgrade_org_network_mode",
				string(orgNet),
				string(proposed.NetworkMode),
			))
		}
	}

	// 2. Allowed egress domains.
	if orgNet != NetworkModeUnrestricted {
		orgEntries := parseAllowlistEntries(org.AllowedEgressDomains, orgNet)
		for _, raw := range proposed.AllowedEgressDomains {
			cand, parseErr := ParseAllowlistEntry(raw)
			if parseErr != nil {
				errs = append(errs, newPolicyLockedError(
					"allowed_egress_domains",
					"invalid_or_disallowed_egress_entry",
					strings.Join(canonicalAllowlistStrings(org.AllowedEgressDomains, orgNet), ","),
					raw,
				))
				break
			}
			if orgNet == NetworkModeStrictAirgap &&
				cand.Kind != AllowlistEntryPrivateIP &&
				cand.Kind != AllowlistEntryExactDomain {
				errs = append(errs, newPolicyLockedError(
					"allowed_egress_domains",
					"strict_airgap_forbids_wildcard_or_cidr_egress",
					strings.Join(canonicalAllowlistStrings(org.AllowedEgressDomains, orgNet), ","),
					raw,
				))
				break
			}
			if !isCoveredByAny(cand, orgEntries) {
				errs = append(errs, newPolicyLockedError(
					"allowed_egress_domains",
					"cannot_widen_org_egress_allowlist",
					strings.Join(canonicalAllowlistStrings(org.AllowedEgressDomains, orgNet), ","),
					raw,
				))
				break
			}
		}
	}

	// 3. Privacy Airlock lock & minimum mode.
	orgPrivFloor := resolveOrgPrivacyFloor(org)
	orgPrivRank, _ := orgPrivFloor.Rank()
	if proposed.PrivacyMode != "" {
		if org.PrivacyAirlockLocked && proposed.PrivacyMode == PrivacyModeOff {
			errs = append(errs, newPolicyLockedError(
				"privacy_airlock_locked",
				"privacy_airlock_cannot_be_disabled",
				string(orgPrivFloor),
				string(proposed.PrivacyMode),
			))
		} else {
			persPrivRank, ok := proposed.PrivacyMode.Rank()
			if !ok || persPrivRank < orgPrivRank {
				errs = append(errs, newPolicyLockedError(
					"privacy_min_mode",
					"cannot_downgrade_privacy_mode_below_org_floor",
					string(orgPrivFloor),
					string(proposed.PrivacyMode),
				))
			}
		}
	}

	// 4. Required block categories.
	orgCats := normalizeCategoryList(org.PrivacyRequiredBlockCategories)
	if len(orgCats) > 0 {
		proposedCatSet := make(map[string]struct{}, len(proposed.PrivacyBlockCategories))
		for _, c := range proposed.PrivacyBlockCategories {
			if norm := normalizeCategory(c); norm != "" {
				proposedCatSet[norm] = struct{}{}
			}
		}
		for _, req := range orgCats {
			if _, ok := proposedCatSet[req]; !ok {
				errs = append(errs, newPolicyLockedError(
					"privacy_required_block_categories",
					"cannot_remove_org_required_block_category",
					req,
					"missing",
				))
				break
			}
		}
	}

	// 5. Organization glossary terms (must not be deleted or weakened).
	if len(org.PrivacyOrgGlossary) > 0 {
		for _, orgEntry := range org.PrivacyOrgGlossary {
			if !glossaryRetainsOrgEntry(proposed.PrivacyGlossary, orgEntry) {
				errs = append(errs, newPolicyLockedError(
					"privacy_org_glossary",
					"cannot_delete_or_weaken_org_glossary_term",
					strings.TrimSpace(orgEntry.Term),
					"removed_or_weakened",
				))
				break
			}
		}
	}

	// 6. Organization regex rules (active rules must not be deleted, altered, or disabled).
	for _, orgRule := range org.PrivacyOrgRegexRules {
		if orgRule.Disabled {
			continue
		}
		if !regexListRetainsOrgRule(proposed.PrivacyRegexRules, orgRule) {
			errs = append(errs, newPolicyLockedError(
				"privacy_org_regex_rules",
				"cannot_delete_or_disable_org_regex_rule",
				orgRule.ID,
				"removed_or_modified",
			))
			break
		}
	}

	// 7. Disallow cloud override.
	if (org.PrivacyDisallowCloudOverride || orgNet == NetworkModeStrictAirgap) && !proposed.PrivacyDisallowCloudOverride {
		errs = append(errs, newPolicyLockedError(
			"privacy_disallow_cloud_override",
			"cannot_enable_cloud_override_when_locked_by_org",
			"true",
			"false",
		))
	}

	// 8. MCP policy mode & allowed servers.
	orgMCP := resolveOrgMCPMode(org.MCPPolicyMode)
	orgMCPRank, _ := orgMCP.Rank()
	if proposed.MCPPolicyMode != "" {
		persMCPRank, ok := proposed.MCPPolicyMode.Rank()
		if !ok || persMCPRank < orgMCPRank {
			errs = append(errs, newPolicyLockedError(
				"mcp_policy_mode",
				"cannot_downgrade_org_mcp_policy_mode",
				string(orgMCP),
				string(proposed.MCPPolicyMode),
			))
		}
	}
	if orgMCP == MCPPolicyModeDisabled && len(proposed.MCPAllowedServers) > 0 {
		errs = append(errs, newPolicyLockedError(
			"mcp_allowed_servers",
			"cannot_allow_mcp_servers_when_mcp_disabled",
			"",
			strings.Join(proposed.MCPAllowedServers, ","),
		))
	} else if orgMCP == MCPPolicyModeAllowlistOnly {
		orgSet := make(map[string]struct{}, len(org.MCPAllowedServers))
		for _, s := range org.MCPAllowedServers {
			if norm := normalizeServerID(s); norm != "" {
				orgSet[norm] = struct{}{}
			}
		}
		for _, s := range proposed.MCPAllowedServers {
			norm := normalizeServerID(s)
			if norm == "" {
				continue
			}
			if _, ok := orgSet[norm]; !ok {
				errs = append(errs, newPolicyLockedError(
					"mcp_allowed_servers",
					"cannot_add_mcp_server_outside_org_allowlist",
					strings.Join(normalizeServerList(org.MCPAllowedServers), ","),
					norm,
				))
				break
			}
		}
	}

	// 9. Boolean capabilities.
	if !org.AllowExternalApps && proposed.AllowExternalApps {
		errs = append(errs, newPolicyLockedError(
			"allow_external_apps",
			"external_apps_disabled_by_org",
			"false",
			"true",
		))
	}
	if !org.AllowExternalChannels && proposed.AllowExternalChannels {
		errs = append(errs, newPolicyLockedError(
			"allow_external_channels",
			"external_channels_disabled_by_org",
			"false",
			"true",
		))
	}
	if (!org.AllowWebSearch || orgNet == NetworkModeStrictAirgap) && proposed.AllowWebSearch {
		errs = append(errs, newPolicyLockedError(
			"allow_web_search",
			"web_search_disabled_by_org",
			"false",
			"true",
		))
	}
	if !org.AllowLocalVaultMounts && proposed.AllowLocalVaultMounts {
		errs = append(errs, newPolicyLockedError(
			"allow_local_vault_mounts",
			"local_vault_mounts_disabled_by_org",
			"false",
			"true",
		))
	}

	// 10. Model source policy.
	orgModel := resolveOrgModelSourcePolicy(org.ModelSourcePolicy)
	if orgNet == NetworkModeStrictAirgap && orgModel == ModelSourceAny {
		orgModel = ModelSourceLocalAndPoolOnly
	}
	orgModelRank, _ := orgModel.Rank()
	if proposed.ModelSourcePolicy != "" {
		persModelRank, ok := proposed.ModelSourcePolicy.Rank()
		if !ok || persModelRank < orgModelRank {
			errs = append(errs, newPolicyLockedError(
				"model_source_policy",
				"cannot_downgrade_org_model_source_policy",
				string(orgModel),
				string(proposed.ModelSourcePolicy),
			))
		}
	}

	return errs
}

func parseAllowlistEntries(raw []string, mode NetworkMode) []AllowlistEntry {
	out := make([]AllowlistEntry, 0, len(raw))
	seen := make(map[string]struct{}, len(raw))
	for _, item := range raw {
		entry, err := ParseAllowlistEntry(item)
		if err != nil {
			continue
		}
		if mode == NetworkModeStrictAirgap &&
			entry.Kind != AllowlistEntryPrivateIP &&
			entry.Kind != AllowlistEntryExactDomain {
			continue
		}
		if _, dup := seen[entry.Canonical]; dup {
			continue
		}
		seen[entry.Canonical] = struct{}{}
		out = append(out, entry)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Canonical < out[j].Canonical
	})
	return out
}

func canonicalAllowlistStrings(raw []string, mode NetworkMode) []string {
	entries := parseAllowlistEntries(raw, mode)
	out := make([]string, len(entries))
	for i, e := range entries {
		out[i] = e.Canonical
	}
	return out
}

func isCoveredByAny(candidate AllowlistEntry, allowed []AllowlistEntry) bool {
	for _, a := range allowed {
		if IsEntryCoveredBy(candidate, a) {
			return true
		}
	}
	return false
}

func mergeEgressAllowlist(
	orgMode NetworkMode,
	orgRaw []string,
	persMode NetworkMode,
	persRaw []string,
	effMode NetworkMode,
) []string {
	if effMode == NetworkModeUnrestricted {
		return []string{}
	}
	if orgMode == NetworkModeUnrestricted {
		// Personal tightened from unrestricted to lan_allowlist or strict_airgap.
		return canonicalAllowlistStrings(persRaw, effMode)
	}

	orgEntriesForCoverage := parseAllowlistEntries(orgRaw, orgMode)
	orgEntriesForEff := parseAllowlistEntries(orgRaw, effMode)
	// If personal did not constrain egress further (remained unrestricted with no
	// allowlist), inherit the organization allowlist valid under effMode.
	if persMode == NetworkModeUnrestricted && len(persRaw) == 0 {
		out := make([]string, len(orgEntriesForEff))
		for i, e := range orgEntriesForEff {
			out[i] = e.Canonical
		}
		return out
	}

	// Keep only personal entries strictly covered by the org baseline.
	persEntries := parseAllowlistEntries(persRaw, effMode)
	if len(persEntries) == 0 {
		// If personal specified a stricter or equal mode with an explicit empty
		// list (and persMode >= orgMode), narrowing to empty is strictly tighter.
		persRank, _ := persMode.Rank()
		orgRank, _ := orgMode.Rank()
		if persRank >= orgRank && persRaw != nil {
			return []string{}
		}
		out := make([]string, len(orgEntriesForEff))
		for i, e := range orgEntriesForEff {
			out[i] = e.Canonical
		}
		return out
	}

	narrowed := make([]string, 0, len(persEntries))
	for _, cand := range persEntries {
		if isCoveredByAny(cand, orgEntriesForCoverage) {
			narrowed = append(narrowed, cand.Canonical)
		}
	}
	sort.Strings(narrowed)
	return narrowed
}

func normalizeCategoryList(cats []string) []string {
	seen := make(map[string]struct{}, len(cats))
	out := make([]string, 0, len(cats))
	for _, raw := range cats {
		c := normalizeCategory(raw)
		if !isValidCategoryName(c) {
			continue
		}
		if _, dup := seen[c]; dup {
			continue
		}
		seen[c] = struct{}{}
		out = append(out, c)
	}
	sort.Strings(out)
	return out
}

func mergeCategories(orgCats, persCats []string) []string {
	combined := make([]string, 0, len(orgCats)+len(persCats))
	combined = append(combined, orgCats...)
	combined = append(combined, persCats...)
	return normalizeCategoryList(combined)
}

func glossaryKey(entry GlossaryEntry) string {
	return strings.ToLower(strings.TrimSpace(entry.Term))
}

func mergeGlossary(orgEntries, persEntries []GlossaryEntry) []GlossaryEntry {
	byKey := make(map[string]GlossaryEntry, len(orgEntries)+len(persEntries))
	for _, raw := range orgEntries {
		term := strings.TrimSpace(raw.Term)
		if term == "" {
			continue
		}
		cat := normalizeCategory(raw.Category)
		if cat == "" {
			cat = "CUSTOM_TERM"
		}
		entry := GlossaryEntry{
			Term:          term,
			Category:      cat,
			CaseSensitive: raw.CaseSensitive,
			WholeWord:     raw.WholeWord,
		}
		key := glossaryKey(entry)
		if prev, exists := byKey[key]; exists {
			// Combine duplicate entries monotonically (false = matches more = stricter).
			entry.CaseSensitive = prev.CaseSensitive && entry.CaseSensitive
			entry.WholeWord = prev.WholeWord && entry.WholeWord
		}
		byKey[key] = entry
	}
	for _, raw := range persEntries {
		term := strings.TrimSpace(raw.Term)
		if term == "" {
			continue
		}
		cat := normalizeCategory(raw.Category)
		if cat == "" {
			cat = "CUSTOM_TERM"
		}
		entry := GlossaryEntry{
			Term:          term,
			Category:      cat,
			CaseSensitive: raw.CaseSensitive,
			WholeWord:     raw.WholeWord,
		}
		key := glossaryKey(entry)
		if prev, exists := byKey[key]; exists {
			// Personal may only make an existing org term stricter (broader match),
			// never narrower.
			prev.CaseSensitive = prev.CaseSensitive && entry.CaseSensitive
			prev.WholeWord = prev.WholeWord && entry.WholeWord
			byKey[key] = prev
		} else {
			byKey[key] = entry
		}
	}
	out := make([]GlossaryEntry, 0, len(byKey))
	for _, e := range byKey {
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool {
		ki, kj := glossaryKey(out[i]), glossaryKey(out[j])
		if ki != kj {
			return ki < kj
		}
		return out[i].Term < out[j].Term
	})
	return out
}

func glossaryRetainsOrgEntry(proposed []GlossaryEntry, orgEntry GlossaryEntry) bool {
	orgTerm := strings.TrimSpace(orgEntry.Term)
	if orgTerm == "" {
		return true
	}
	orgKey := strings.ToLower(orgTerm)
	for _, p := range proposed {
		if strings.ToLower(strings.TrimSpace(p.Term)) != orgKey {
			continue
		}
		// If org is case-insensitive, member cannot narrow it to case-sensitive.
		if !orgEntry.CaseSensitive && p.CaseSensitive {
			return false
		}
		// If org does not require whole-word, member cannot narrow to whole-word.
		if !orgEntry.WholeWord && p.WholeWord {
			return false
		}
		// If both org and proposed are case-sensitive, exact case must match.
		if orgEntry.CaseSensitive && p.CaseSensitive && strings.TrimSpace(p.Term) != orgTerm {
			return false
		}
		return true
	}
	return false
}

func regexRuleIdentity(r RegexRule) string {
	if id := strings.TrimSpace(r.ID); id != "" {
		return "id:" + id
	}
	return "pat:" + r.Pattern
}

func countActiveRegexRules(rules []RegexRule) int {
	n := 0
	for _, r := range rules {
		if !r.Disabled && strings.TrimSpace(r.Pattern) != "" {
			n++
		}
	}
	return n
}

func mergeRegexRules(orgRules, persRules []RegexRule) []RegexRule {
	out := make([]RegexRule, 0, len(orgRules)+len(persRules))
	seen := make(map[string]struct{}, len(orgRules)+len(persRules))

	for _, r := range orgRules {
		if r.Disabled || strings.TrimSpace(r.Pattern) == "" {
			continue
		}
		norm := RegexRule{
			ID:          strings.TrimSpace(r.ID),
			Name:        strings.TrimSpace(r.Name),
			Pattern:     r.Pattern,
			Category:    normalizeCategory(r.Category),
			Replacement: strings.TrimSpace(r.Replacement),
			Disabled:    false,
		}
		key := regexRuleIdentity(norm)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, norm)
	}

	for _, r := range persRules {
		if r.Disabled || strings.TrimSpace(r.Pattern) == "" {
			continue
		}
		norm := RegexRule{
			ID:          strings.TrimSpace(r.ID),
			Name:        strings.TrimSpace(r.Name),
			Pattern:     r.Pattern,
			Category:    normalizeCategory(r.Category),
			Replacement: strings.TrimSpace(r.Replacement),
			Disabled:    false,
		}
		key := regexRuleIdentity(norm)
		if _, exists := seen[key]; exists {
			continue // Org rule takes precedence and cannot be overridden.
		}
		seen[key] = struct{}{}
		out = append(out, norm)
	}
	return out
}

func regexListRetainsOrgRule(proposed []RegexRule, orgRule RegexRule) bool {
	wantKey := regexRuleIdentity(orgRule)
	wantCat := normalizeCategory(orgRule.Category)
	for _, p := range proposed {
		if regexRuleIdentity(p) != wantKey {
			continue
		}
		if p.Disabled {
			return false
		}
		if p.Pattern != orgRule.Pattern {
			return false
		}
		if wantCat != "" && normalizeCategory(p.Category) != wantCat {
			return false
		}
		return true
	}
	return false
}

func normalizeServerList(servers []string) []string {
	seen := make(map[string]struct{}, len(servers))
	out := make([]string, 0, len(servers))
	for _, raw := range servers {
		s := normalizeServerID(raw)
		if s == "" {
			continue
		}
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func mergeMCPServers(
	orgMode MCPPolicyMode,
	orgServers []string,
	persMode MCPPolicyMode,
	persServers []string,
	effMode MCPPolicyMode,
) []string {
	if effMode == MCPPolicyModeDisabled || effMode == MCPPolicyModeUnrestricted {
		return []string{}
	}
	if orgMode == MCPPolicyModeUnrestricted {
		return normalizeServerList(persServers)
	}
	// orgMode == allowlist_only && effMode == allowlist_only.
	orgNorm := normalizeServerList(orgServers)
	if persMode == MCPPolicyModeUnrestricted && len(persServers) == 0 {
		return orgNorm
	}
	orgSet := make(map[string]struct{}, len(orgNorm))
	for _, s := range orgNorm {
		orgSet[s] = struct{}{}
	}
	if persServers == nil {
		return orgNorm
	}
	persNorm := normalizeServerList(persServers)
	inter := make([]string, 0, len(persNorm))
	for _, s := range persNorm {
		if _, ok := orgSet[s]; ok {
			inter = append(inter, s)
		}
	}
	return inter
}
