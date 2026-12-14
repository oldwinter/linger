package daemon

import (
	"fmt"
	"net"
	"net/url"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

func (c *LocalAiController) recordAudit(record privacy.AuditRecord, targetHost, domainClass string) {
	if c == nil {
		return
	}
	needsEvent := record.TotalEntities > 0 || record.RehydratedCount > 0 || record.Action == privacy.ActionBlock
	hotAvailable := false
	if needsEvent && !record.ClassifierUsed && !record.ClassifierDegraded {
		_, _, hotAvailable = c.l2Classifier.status()
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	c.audit.TotalRequests++
	switch record.Action {
	case privacy.ActionPseudonymize:
		c.audit.PseudonymizedCount++
	case privacy.ActionBlock:
		c.audit.BlockedCount++
	case privacy.ActionAllow:
		c.audit.AllowedCount++
	}
	c.audit.TotalMasked += record.TotalEntities
	c.audit.TotalRehydrated += record.RehydratedCount
	if c.audit.EntityCounts == nil {
		c.audit.EntityCounts = map[string]int{}
	}
	for cat, count := range record.EntityCounts {
		if count > 0 {
			c.audit.EntityCounts[string(cat)] += count
		}
	}
	ts := record.Timestamp
	if ts.IsZero() {
		ts = c.now()
	}
	tsUTC := ts.UTC().Format(time.RFC3339)
	c.audit.LastActivity = tsUTC

	if !needsEvent {
		return
	}
	evID := strings.TrimSpace(record.ID)
	if evID == "" {
		c.eventSeq++
		evID = fmt.Sprintf("airlock-ev-%d-%d", ts.UnixMilli(), c.eventSeq)
	}
	var counts map[string]int
	if len(record.EntityCounts) > 0 {
		counts = make(map[string]int, len(record.EntityCounts))
		for cat, count := range record.EntityCounts {
			if count > 0 {
				counts[string(cat)] = count
			}
		}
	}
	routeFrom, routeTo := resolveAuditRoute(record, targetHost, domainClass)
	engineUsed := resolveAuditEngineUsed(record, c.policy, hotAvailable)
	ev := LocalAiAuditEvent{
		ID:              evID,
		Timestamp:       tsUTC,
		Action:          string(record.Action),
		Endpoint:        strings.TrimSpace(record.Endpoint),
		TotalMasked:     record.TotalEntities,
		RehydratedCount: record.RehydratedCount,
		EntityCounts:    counts,
		BlockedReason:   strings.TrimSpace(record.BlockedReason),
		DecisionChoice:  string(record.DecisionChoice),
		RouteFrom:       routeFrom,
		RouteTo:         routeTo,
		EngineUsed:      engineUsed,
	}
	if len(c.recentEvents) >= maxLocalAiRecentEvents {
		copy(c.recentEvents, c.recentEvents[1:])
		c.recentEvents[len(c.recentEvents)-1] = ev
	} else {
		c.recentEvents = append(c.recentEvents, ev)
	}
}

func resolveAuditEngineUsed(
	record privacy.AuditRecord,
	policy LocalAiPolicyState,
	hotAvailable bool,
) string {
	if record.ClassifierDegraded {
		return string(privacy.ClassifierEngineL1Only)
	}
	if record.ClassifierUsed {
		return string(privacy.ClassifierEngineHotLLM)
	}
	configured := privacy.NormalizeClassifierEngine(policy.ClassifierEngine, policy.LocalClassifierEnabled)
	if configured == privacy.ClassifierEngineHotLLM && hotAvailable {
		if record.Action == privacy.ActionBlock && record.TotalEntities == 0 {
			return string(privacy.ClassifierEngineL1Only)
		}
		return string(privacy.ClassifierEngineHotLLM)
	}
	return string(privacy.ClassifierEngineL1Only)
}

func resolveAuditRoute(record privacy.AuditRecord, targetHost, domainClass string) (string, string) {
	const routeFrom = "local"
	if record.DecisionChoice == privacy.DecisionFallbackLocal {
		return routeFrom, "local"
	}
	host := normalizeRouteHost(targetHost)
	if host == "" {
		host = extractEndpointRouteHost(record.Endpoint)
	}
	if host != "" {
		if partner := matchCloudPartnerHost(host); partner != "" {
			return routeFrom, partner
		}
		if !isLoopbackRouteHost(host) && domainClass != privacy.DomainClassLoopback {
			if isGeminiRouteHint(record.Endpoint, record.BlockedReason) {
				return routeFrom, "Gemini"
			}
			return routeFrom, "Cloud"
		}
	}
	return routeFrom, matchCloudPartnerFallback(record.Protocol, record.Endpoint, record.BlockedReason)
}

func normalizeRouteHost(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.Contains(trimmed, "://") {
		if parsed, err := url.Parse(trimmed); err == nil && parsed.Hostname() != "" {
			trimmed = parsed.Hostname()
		}
	}
	if splitHost, _, err := net.SplitHostPort(trimmed); err == nil {
		trimmed = splitHost
	}
	trimmed = strings.TrimPrefix(strings.TrimSuffix(trimmed, "]"), "[")
	trimmed = strings.TrimRight(strings.ToLower(strings.TrimSpace(trimmed)), ".")
	if trimmed == "" || strings.ContainsAny(trimmed, " \t\r\n\x00/?#@\\") {
		return ""
	}
	return trimmed
}

func extractEndpointRouteHost(endpoint string) string {
	trimmed := strings.TrimSpace(endpoint)
	if !strings.Contains(trimmed, "://") {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Hostname() == "" {
		return ""
	}
	return normalizeRouteHost(parsed.Hostname())
}

func extractEndpointRoutePath(endpoint string) string {
	trimmed := strings.TrimSpace(endpoint)
	if trimmed == "" {
		return ""
	}
	if strings.Contains(trimmed, "://") {
		if parsed, err := url.Parse(trimmed); err == nil {
			return strings.ToLower(strings.TrimSpace(parsed.Path))
		}
	}
	if idx := strings.IndexAny(trimmed, "?#"); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	return strings.ToLower(strings.TrimSpace(trimmed))
}

func isLoopbackRouteHost(host string) bool {
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func hostMatchesCloudDomain(host, domain string) bool {
	return host == domain || strings.HasSuffix(host, "."+domain)
}

func matchCloudPartnerHost(host string) string {
	switch {
	case hostMatchesCloudDomain(host, "anthropic.com"), hostMatchesCloudDomain(host, "claude.ai"):
		return "Anthropic"
	case hostMatchesCloudDomain(host, "openai.azure.com"):
		return "Azure OpenAI"
	case hostMatchesCloudDomain(host, "openai.com"), hostMatchesCloudDomain(host, "chatgpt.com"):
		return "OpenAI"
	case hostMatchesCloudDomain(host, "generativelanguage.googleapis.com"),
		hostMatchesCloudDomain(host, "aiplatform.googleapis.com"):
		return "Gemini"
	case hostMatchesCloudDomain(host, "deepseek.com"):
		return "DeepSeek"
	case hostMatchesCloudDomain(host, "openrouter.ai"):
		return "OpenRouter"
	case hostMatchesCloudDomain(host, "x.ai"):
		return "xAI"
	case hostMatchesCloudDomain(host, "mistral.ai"):
		return "Mistral"
	case hostMatchesCloudDomain(host, "groq.com"):
		return "Groq"
	case hostMatchesCloudDomain(host, "together.xyz"), hostMatchesCloudDomain(host, "together.ai"):
		return "Together"
	case hostMatchesCloudDomain(host, "perplexity.ai"):
		return "Perplexity"
	case hostMatchesCloudDomain(host, "amazonaws.com") && strings.Contains(host, "bedrock"):
		return "Bedrock"
	case hostMatchesCloudDomain(host, "dashscope.aliyuncs.com"):
		return "Qwen"
	case hostMatchesCloudDomain(host, "bigmodel.cn"):
		return "Zhipu"
	case hostMatchesCloudDomain(host, "moonshot.cn"), hostMatchesCloudDomain(host, "moonshot.ai"):
		return "Moonshot"
	case hostMatchesCloudDomain(host, "minimaxi.com"), hostMatchesCloudDomain(host, "minimax.chat"):
		return "MiniMax"
	case hostMatchesCloudDomain(host, "volces.com"):
		return "Volcengine"
	default:
		return ""
	}
}

func isGeminiRouteHint(endpoint, blockedReason string) bool {
	lowerPath := extractEndpointRoutePath(endpoint)
	lowerReason := strings.ToLower(strings.TrimSpace(blockedReason))
	return strings.Contains(lowerReason, "gemini") ||
		strings.HasPrefix(lowerPath, "/v1beta") ||
		strings.Contains(lowerPath, "gemini")
}

func matchCloudPartnerFallback(proto privacy.WireProtocol, endpoint, blockedReason string) string {
	if isGeminiRouteHint(endpoint, blockedReason) {
		return "Gemini"
	}
	lowerPath := extractEndpointRoutePath(endpoint)
	switch {
	case proto == privacy.ProtocolAnthropicMessages,
		strings.HasSuffix(lowerPath, "/messages"),
		strings.HasSuffix(lowerPath, "/messages/count_tokens"):
		return "Anthropic"
	case proto == privacy.ProtocolOpenAIResponses,
		proto == privacy.ProtocolOpenAIChat,
		strings.HasSuffix(lowerPath, "/chat/completions"),
		strings.HasSuffix(lowerPath, "/responses"):
		return "OpenAI"
	default:
		return "Cloud"
	}
}

func daemonRegexRuleKey(rule privacy.OrgRegexRule) string {
	if id := strings.TrimSpace(rule.ID); id != "" {
		return "id:" + id
	}
	return "pat:" + rule.Pattern
}

func normalizeDaemonRegexRule(raw privacy.OrgRegexRule) privacy.OrgRegexRule {
	return privacy.OrgRegexRule{
		ID:          strings.TrimSpace(raw.ID),
		Name:        strings.TrimSpace(raw.Name),
		Pattern:     raw.Pattern,
		Category:    privacy.EntityCategory(strings.ToUpper(strings.TrimSpace(string(raw.Category)))),
		Risk:        privacy.RiskLevel(strings.ToLower(strings.TrimSpace(string(raw.Risk)))),
		Replacement: strings.TrimSpace(raw.Replacement),
		Disabled:    false,
	}
}

func sanitizePolicyRegexRules(rules []privacy.OrgRegexRule) []privacy.OrgRegexRule {
	out := make([]privacy.OrgRegexRule, 0, len(rules))
	seen := make(map[string]struct{}, len(rules))
	for _, raw := range rules {
		if raw.Disabled || strings.TrimSpace(raw.Pattern) == "" {
			continue
		}
		norm := normalizeDaemonRegexRule(raw)
		key := daemonRegexRuleKey(norm)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, norm)
	}
	return out
}

func mergeDaemonRegexRules(orgRules, policyRules []privacy.OrgRegexRule) []privacy.OrgRegexRule {
	out := make([]privacy.OrgRegexRule, 0, len(orgRules)+len(policyRules))
	seen := make(map[string]struct{}, len(orgRules)+len(policyRules))
	appendActive := func(list []privacy.OrgRegexRule) {
		for _, raw := range list {
			if raw.Disabled || strings.TrimSpace(raw.Pattern) == "" {
				continue
			}
			norm := normalizeDaemonRegexRule(raw)
			key := daemonRegexRuleKey(norm)
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			out = append(out, norm)
		}
	}
	appendActive(orgRules)
	appendActive(policyRules)
	return out
}

func stripOrgCoveredRegexRules(orgRules, policyRules []privacy.OrgRegexRule) []privacy.OrgRegexRule {
	if len(orgRules) == 0 {
		return policyRules
	}
	orgKeys := make(map[string]struct{}, len(orgRules))
	for _, r := range orgRules {
		if r.Disabled || strings.TrimSpace(r.Pattern) == "" {
			continue
		}
		orgKeys[daemonRegexRuleKey(r)] = struct{}{}
	}
	out := make([]privacy.OrgRegexRule, 0, len(policyRules))
	for _, r := range policyRules {
		if _, covered := orgKeys[daemonRegexRuleKey(r)]; covered {
			continue
		}
		out = append(out, r)
	}
	return out
}

func daemonRegexRiskRank(level privacy.RiskLevel) int {
	switch privacy.RiskLevel(strings.ToLower(strings.TrimSpace(string(level)))) {
	case privacy.RiskCritical:
		return 4
	case privacy.RiskHigh:
		return 3
	case privacy.RiskMedium:
		return 2
	case privacy.RiskLow:
		return 1
	default:
		return 0
	}
}

func daemonRegexListRetainsOrgRule(proposed []privacy.OrgRegexRule, orgRule privacy.OrgRegexRule) bool {
	wantKey := daemonRegexRuleKey(orgRule)
	wantCat := strings.ToUpper(strings.TrimSpace(string(orgRule.Category)))
	wantRisk := daemonRegexRiskRank(orgRule.Risk)
	for _, candidate := range proposed {
		if daemonRegexRuleKey(candidate) != wantKey {
			continue
		}
		if candidate.Disabled || candidate.Pattern != orgRule.Pattern {
			return false
		}
		gotCat := strings.ToUpper(strings.TrimSpace(string(candidate.Category)))
		if wantCat != "" && gotCat != wantCat {
			return false
		}
		gotRisk := daemonRegexRiskRank(candidate.Risk)
		if wantRisk > 0 && gotRisk > 0 && gotRisk < wantRisk {
			return false
		}
		return true
	}
	return false
}

func (c *LocalAiController) validatePersonalRegexRulesLocked(proposed []privacy.OrgRegexRule) error {
	if c.enterprise == nil || c.enterprise.orgPolicy == nil {
		return nil
	}
	for _, orgRule := range c.enterprise.orgPolicy.RegexRules {
		if orgRule.Disabled || strings.TrimSpace(orgRule.Pattern) == "" {
			continue
		}
		if !daemonRegexListRetainsOrgRule(proposed, orgRule) {
			lockErr := &privacy.OrgPolicyLockedError{
				Code:      privacy.ErrorCodeOrgPolicyLocked,
				Field:     "privacy_org_regex_rules",
				Reason:    "cannot_delete_or_weaken_org_regex_rule",
				OrgFloor:  strings.TrimSpace(orgRule.ID),
				Attempted: "removed_or_weakened",
			}
			c.enqueuePolicyViolationAuditLocked("regex_rules_downgrade_blocked", lockErr.Field, lockErr.Reason)
			return lockErr
		}
	}
	return nil
}

func (c *LocalAiController) activeOrgRegexRulesLocked() []privacy.OrgRegexRule {
	if c.enterprise == nil || c.enterprise.orgPolicy == nil {
		return nil
	}
	return c.enterprise.orgPolicy.RegexRules
}

func (c *LocalAiController) effectiveRegexRulesLocked() []privacy.OrgRegexRule {
	return mergeDaemonRegexRules(c.activeOrgRegexRulesLocked(), c.regexRules)
}

func (c *LocalAiController) syncDetectorRegexRulesLocked() error {
	merged := c.effectiveRegexRulesLocked()
	if err := c.detector.SetRegexRules(merged); err != nil {
		orgOnly := sanitizePolicyRegexRules(c.activeOrgRegexRulesLocked())
		if len(orgOnly) > 0 {
			_ = c.detector.SetRegexRules(orgOnly)
		}
		return err
	}
	return nil
}

func (c *LocalAiController) snapshotAirlockConfigLocked() (string, storedAirlockConfig) {
	policySnap := c.policy
	if c.policy.BlockCategories != nil {
		policySnap.BlockCategories = append([]string(nil), c.policy.BlockCategories...)
	}
	glossarySnap := append([]LocalAiGlossaryEntry{}, c.glossary...)
	var regexSnap []privacy.OrgRegexRule
	if len(c.regexRules) > 0 {
		regexSnap = append([]privacy.OrgRegexRule(nil), c.regexRules...)
	}
	gmEnabled := c.gameMode.Status().Enabled
	return c.stateDir, storedAirlockConfig{
		Schema:          airlockConfigSchema,
		Policy:          policySnap,
		Glossary:        glossarySnap,
		RegexRules:      regexSnap,
		GameModeEnabled: &gmEnabled,
	}
}
