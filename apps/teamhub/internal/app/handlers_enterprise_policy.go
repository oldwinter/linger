package app

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func toAPISecurityPolicy(p ent.SecurityPolicy) httpapi.EnterpriseSecurityPolicy {
	allowedProviders := p.AllowedModelProviders
	if allowedProviders == nil {
		allowedProviders = []string{}
	}
	allowedCIDRs := p.AllowedEgressCIDRs
	if allowedCIDRs == nil {
		allowedCIDRs = []string{}
	}
	allowedMCP := p.AllowedMCPServers
	if allowedMCP == nil {
		allowedMCP = []string{}
	}
	customRules := p.CustomRules
	if customRules == nil {
		customRules = map[string]any{}
	}
	lockedFields := p.LockedFields
	if lockedFields == nil {
		lockedFields = []string{}
	}
	out := httpapi.EnterpriseSecurityPolicy{
		OrgId:                     p.OrgID,
		TenantId:                  p.TenantID,
		PolicyVersion:             p.PolicyVersion,
		AirgapZeroEgress:          p.AirgapZeroEgress,
		BlockPublicCloudModels:    p.BlockPublicCloudModels,
		AllowedModelProviders:     allowedProviders,
		AllowedEgressCidrs:        allowedCIDRs,
		AllowExternalMcp:          p.AllowExternalMCP,
		AllowedMcpServers:         allowedMCP,
		AllowWebSearch:            p.AllowWebSearch,
		AllowMobileRelay:          p.AllowMobileRelay,
		AllowSkillExternalInstall: p.AllowSkillExternalInstall,
		RequireSsoLogin:           p.RequireSSOLogin,
		MaxSessionTtlHours:        p.MaxSessionTTLHours,
		AuditRetentionDays:        p.AuditRetentionDays,
		DlpRedactSecrets:          p.DLPRedactSecrets,
		CustomRules:               customRules,
		LockedFields:              lockedFields,
		UpdatedAt:                 p.UpdatedAt,
	}
	if p.UpdatedByAccountID != "" {
		v := p.UpdatedByAccountID
		out.UpdatedByAccountId = &v
	}
	return out
}

func (a *App) getEnterpriseSecurityPolicy(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	pol, err := a.enterprise.GetSecurityPolicy(c.Request.Context(), tenantID)
	if err != nil {
		a.writeEnterpriseError(c, "get enterprise security policy", err)
		return
	}
	c.JSON(http.StatusOK, toAPISecurityPolicy(pol))
}

func (a *App) updateEnterpriseSecurityPolicy(c *gin.Context) {
	tenantID, ok := a.requireEnterpriseTenantContext(c)
	if !ok {
		return
	}
	var req httpapi.UpdateEnterpriseSecurityPolicyRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "request body must contain a valid security policy")
		return
	}
	var customRules map[string]any
	if req.CustomRules != nil {
		customRules = *req.CustomRules
	}
	saved, err := a.enterprise.UpdateSecurityPolicy(c.Request.Context(), tenantID, ent.UpdateSecurityPolicyInput{
		AirgapZeroEgress:          req.AirgapZeroEgress,
		BlockPublicCloudModels:    req.BlockPublicCloudModels,
		AllowedModelProviders:     req.AllowedModelProviders,
		AllowedEgressCIDRs:        req.AllowedEgressCidrs,
		AllowExternalMCP:          req.AllowExternalMcp,
		AllowedMCPServers:         req.AllowedMcpServers,
		AllowWebSearch:            req.AllowWebSearch,
		AllowMobileRelay:          req.AllowMobileRelay,
		AllowSkillExternalInstall: req.AllowSkillExternalInstall,
		RequireSSOLogin:           req.RequireSsoLogin,
		MaxSessionTTLHours:        req.MaxSessionTtlHours,
		AuditRetentionDays:        req.AuditRetentionDays,
		DLPRedactSecrets:          req.DlpRedactSecrets,
		CustomRules:               customRules,
		LockedFields:              req.LockedFields,
	}, enterpriseActorFromContext(c))
	if err != nil {
		a.writeEnterpriseError(c, "update enterprise security policy", err)
		return
	}
	c.JSON(http.StatusOK, toAPISecurityPolicy(saved))
}

func attachEnterprisePrivacyOverviewMeta(overview, enterpriseMeta map[string]any, orgRegexRules []policy.RegexRule) {
	if len(enterpriseMeta) == 0 {
		return
	}
	for k, v := range enterpriseMeta {
		overview[k] = v
	}
	if len(orgRegexRules) > 0 {
		overview["org_regex_rules"] = orgRegexRules
	}
}

func (a *App) enforceEnterprisePrivacyPolicyPatch(
	c *gin.Context,
	tenantID string,
	cfg localailab.PrivacyRouterConfig,
	mode *string,
	blockCategories []string,
) bool {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		return true
	}
	eff, locked, effErr := a.enterprise.EffectivePolicy(c.Request.Context(), tenantID, privacyRouterConfigToPersonalPolicy(cfg))
	if effErr != nil {
		a.writeEnterpriseError(c, "evaluate enterprise privacy policy", effErr)
		return false
	}
	if !locked {
		return true
	}
	proposed := effectivePolicyToPersonalBaseline(eff)
	if mode != nil && strings.TrimSpace(*mode) != "" {
		proposed.PrivacyMode = policy.PrivacyMode(strings.ToLower(strings.TrimSpace(*mode)))
	}
	if blockCategories != nil {
		proposed.PrivacyBlockCategories = blockCategories
	}
	if err := a.enterprise.EnforceMemberPrivacyUpdate(c.Request.Context(), tenantID, proposed, enterpriseActorFromContext(c)); err != nil {
		a.writeEnterpriseError(c, "enforce enterprise privacy policy", err)
		return false
	}
	return true
}

func (a *App) enforceEnterprisePrivacyGlossaryUpdate(
	c *gin.Context,
	tenantID string,
	cfg localailab.PrivacyRouterConfig,
	entries []localailab.GlossaryEntry,
) bool {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil {
		return true
	}
	eff, locked, effErr := a.enterprise.EffectivePolicy(c.Request.Context(), tenantID, privacyRouterConfigToPersonalPolicy(cfg))
	if effErr != nil {
		a.writeEnterpriseError(c, "evaluate enterprise privacy glossary policy", effErr)
		return false
	}
	if !locked {
		return true
	}
	proposed := effectivePolicyToPersonalBaseline(eff)
	proposed.PrivacyGlossary = localGlossaryToPolicyEntries(entries)
	if err := a.enterprise.EnforceMemberPrivacyUpdate(c.Request.Context(), tenantID, proposed, enterpriseActorFromContext(c)); err != nil {
		a.writeEnterpriseError(c, "enforce enterprise privacy glossary policy", err)
		return false
	}
	return true
}

func (a *App) enforceEnterprisePrivacyDecision(c *gin.Context, tenantID, choice string) bool {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil || choice != "pseudonymize_and_send" {
		return true
	}
	if err := a.enterprise.EnforceExternalCapability(c.Request.Context(), tenantID, policy.CapabilityCloudOverride, enterpriseActorFromContext(c)); err != nil {
		a.writeEnterpriseError(c, "enforce enterprise privacy cloud override policy", err)
		return false
	}
	return true
}

func (a *App) mergeEnterprisePrivacyRouterConfig(
	ctx context.Context,
	tenantID string,
	cfg localailab.PrivacyRouterConfig,
) (localailab.PrivacyRouterConfig, []policy.RegexRule, map[string]any) {
	if !a.cfg.Enterprise.Mode || a.enterprise == nil || strings.TrimSpace(tenantID) == "" {
		return cfg, nil, nil
	}
	eff, locked, err := a.enterprise.EffectivePolicy(ctx, tenantID, privacyRouterConfigToPersonalPolicy(cfg))
	if err != nil || !locked {
		return cfg, nil, nil
	}
	merged := cfg
	if eff.PrivacyMode != "" {
		merged.Policy.Mode = string(eff.PrivacyMode)
	}
	if len(eff.PrivacyBlockCategories) > 0 {
		merged.Policy.BlockCategories = append([]string{}, eff.PrivacyBlockCategories...)
	}
	mergedGlossary := make([]localailab.GlossaryEntry, 0, len(eff.PrivacyGlossary))
	for _, entry := range eff.PrivacyGlossary {
		mergedGlossary = append(mergedGlossary, localailab.GlossaryEntry{
			Term:          entry.Term,
			Category:      entry.Category,
			CaseSensitive: entry.CaseSensitive,
			WholeWord:     entry.WholeWord,
		})
	}
	merged.Glossary = mergedGlossary
	meta := map[string]any{
		"org_policy_version":              eff.OrgPolicyVersion,
		"locked_fields":                   eff.LockedFields,
		"privacy_airlock_locked":          eff.PrivacyAirlockLocked,
		"privacy_disallow_cloud_override": eff.PrivacyDisallowCloudOverride,
	}
	return merged, eff.PrivacyRegexRules, meta
}

func privacyRouterConfigToPersonalPolicy(cfg localailab.PrivacyRouterConfig) policy.PersonalSecurityPolicy {
	return policy.PersonalSecurityPolicy{
		PrivacyMode:            policy.PrivacyMode(strings.ToLower(strings.TrimSpace(cfg.Policy.Mode))),
		PrivacyBlockCategories: append([]string{}, cfg.Policy.BlockCategories...),
		PrivacyGlossary:        localGlossaryToPolicyEntries(cfg.Glossary),
	}
}

func effectivePolicyToPersonalBaseline(eff policy.EffectivePolicy) policy.PersonalSecurityPolicy {
	return policy.PersonalSecurityPolicy{
		PrivacyMode:                  eff.PrivacyMode,
		PrivacyBlockCategories:       append([]string{}, eff.PrivacyBlockCategories...),
		PrivacyGlossary:              append([]policy.GlossaryEntry{}, eff.PrivacyGlossary...),
		PrivacyRegexRules:            append([]policy.RegexRule{}, eff.PrivacyRegexRules...),
		PrivacyDisallowCloudOverride: eff.PrivacyDisallowCloudOverride,
	}
}

func (a *App) buildDaemonPrivacyPolicyPayload(
	ctx context.Context,
	tenantID string,
	cfg localailab.PrivacyRouterConfig,
) map[string]any {
	effectiveCfg, orgRegexRules, enterpriseMeta := a.mergeEnterprisePrivacyRouterConfig(ctx, tenantID, cfg)
	payload := buildPrivacyPolicyControlPayload(effectiveCfg.Policy, orgRegexRules)
	if len(enterpriseMeta) > 0 && len(orgRegexRules) == 0 {
		payload["regex_rules"] = []policy.RegexRule{}
	}
	return payload
}

func buildPrivacyPolicyControlPayload(state localailab.PrivacyPolicyState, orgRegexRules []policy.RegexRule) map[string]any {
	payload := map[string]any{
		"mode":                       state.Mode,
		"block_categories":           state.BlockCategories,
		"max_high_risk_before_block": state.MaxHighRiskBeforeBlock,
		"local_classifier_enabled":   state.LocalClassifierEnabled,
		"classifier_engine":          state.ClassifierEngine,
	}
	if len(orgRegexRules) > 0 {
		payload["regex_rules"] = orgRegexRules
	}
	return payload
}

func (a *App) reconcileEnterpriseDaemonAirlockConfig(
	ctx context.Context,
	computer agentruntimestate.LocalComputer,
	cfg localailab.PrivacyRouterConfig,
	airlock map[string]any,
) {
	if len(airlock) == 0 {
		return
	}
	effectiveCfg, orgRegexRules, _ := a.mergeEnterprisePrivacyRouterConfig(ctx, computer.Owner.TenantID, cfg)
	const syncTimeout = 4 * time.Second
	if rawPolicy, ok := airlock["policy"]; ok && rawPolicy != nil {
		var livePolicy localailab.PrivacyPolicyState
		if encoded, err := json.Marshal(rawPolicy); err == nil && json.Unmarshal(encoded, &livePolicy) == nil {
			liveRegexRules := extractLiveAirlockRegexRules(airlock)
			regexDiffers := privacyRegexRulesDiffer(orgRegexRules, liveRegexRules)
			if privacyPoliciesDiffer(effectiveCfg.Policy, livePolicy) || regexDiffers {
				syncCtx, cancel := context.WithTimeout(ctx, syncTimeout)
				syncPayload := buildPrivacyPolicyControlPayload(effectiveCfg.Policy, orgRegexRules)
				if regexDiffers && len(orgRegexRules) == 0 {
					syncPayload["regex_rules"] = []policy.RegexRule{}
				}
				_, _ = a.dispatchDaemonLocalAiControl(syncCtx, computer, "update_policy", syncPayload)
				cancel()
			}
		}
	}
	if rawGlossary, ok := airlock["glossary"]; ok {
		var liveGlossary []localailab.GlossaryEntry
		if encoded, err := json.Marshal(rawGlossary); err == nil && json.Unmarshal(encoded, &liveGlossary) == nil {
			if privacyGlossariesDiffer(effectiveCfg.Glossary, liveGlossary) {
				syncCtx, cancel := context.WithTimeout(ctx, syncTimeout)
				_, _ = a.dispatchDaemonLocalAiControl(syncCtx, computer, "update_glossary", map[string]any{
					"entries": effectiveCfg.Glossary,
				})
				cancel()
			}
		}
	}
}

func extractLiveAirlockRegexRules(airlock map[string]any) []policy.RegexRule {
	if len(airlock) == 0 {
		return nil
	}
	raw := airlock["regex_rules"]
	if raw == nil {
		if polMap, ok := airlock["policy"].(map[string]any); ok {
			raw = polMap["regex_rules"]
		}
	}
	if raw == nil {
		if orgMap, ok := airlock["org_policy"].(map[string]any); ok {
			raw = orgMap["regex_rules"]
		}
	}
	if raw == nil {
		return nil
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	var rules []policy.RegexRule
	if err := json.Unmarshal(encoded, &rules); err != nil {
		return nil
	}
	return rules
}

func canonicalizePrivacyRegexRules(rules []policy.RegexRule) []policy.RegexRule {
	if len(rules) == 0 {
		return nil
	}
	out := make([]policy.RegexRule, 0, len(rules))
	seen := make(map[string]struct{}, len(rules))
	for _, r := range rules {
		if r.Disabled || strings.TrimSpace(r.Pattern) == "" {
			continue
		}
		cat := strings.ToUpper(strings.TrimSpace(r.Category))
		repl := strings.TrimSpace(r.Replacement)
		if cat != "" && repl == "[REDACTED:"+cat+"]" {
			repl = ""
		}
		norm := policy.RegexRule{
			ID:          strings.TrimSpace(r.ID),
			Name:        strings.TrimSpace(r.Name),
			Pattern:     r.Pattern,
			Category:    cat,
			Replacement: repl,
			Disabled:    false,
		}
		key := "pat:" + norm.Pattern
		if norm.ID != "" {
			key = "id:" + norm.ID
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, norm)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ID != out[j].ID {
			return out[i].ID < out[j].ID
		}
		if out[i].Pattern != out[j].Pattern {
			return out[i].Pattern < out[j].Pattern
		}
		if out[i].Category != out[j].Category {
			return out[i].Category < out[j].Category
		}
		if out[i].Name != out[j].Name {
			return out[i].Name < out[j].Name
		}
		return out[i].Replacement < out[j].Replacement
	})
	return out
}

func privacyRegexRulesDiffer(want, got []policy.RegexRule) bool {
	cw := canonicalizePrivacyRegexRules(want)
	cg := canonicalizePrivacyRegexRules(got)
	if len(cw) != len(cg) {
		return true
	}
	for i := range cw {
		if cw[i] != cg[i] {
			return true
		}
	}
	return false
}

func localGlossaryToPolicyEntries(entries []localailab.GlossaryEntry) []policy.GlossaryEntry {
	out := make([]policy.GlossaryEntry, 0, len(entries))
	for _, item := range entries {
		out = append(out, policy.GlossaryEntry{
			Term:          item.Term,
			Category:      item.Category,
			CaseSensitive: item.CaseSensitive,
			WholeWord:     item.WholeWord,
		})
	}
	return out
}
