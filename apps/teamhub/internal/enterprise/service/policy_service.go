package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

// UpdateSecurityPolicyInput carries the full replacement fields for an
// organization security policy lock configuration.
type UpdateSecurityPolicyInput struct {
	AirgapZeroEgress          bool
	BlockPublicCloudModels    bool
	AllowedModelProviders     []string
	AllowedEgressCIDRs        []string
	AllowExternalMCP          bool
	AllowedMCPServers         []string
	AllowWebSearch            bool
	AllowMobileRelay          bool
	AllowSkillExternalInstall bool
	RequireSSOLogin           bool
	MaxSessionTTLHours        int
	AuditRetentionDays        int
	DLPRedactSecrets          bool
	CustomRules               map[string]any
	LockedFields              []string
}

// GetSecurityPolicy returns the persisted organization security policy, or a
// deterministic default baseline if no row has been saved yet.
// This remains permanently accessible even in expired_readonly license state so
// security controls never weaken.
func (s *Service) GetSecurityPolicy(ctx context.Context, tenantID string) (SecurityPolicy, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return SecurityPolicy{}, err
	}
	pol, err := s.repo.GetSecurityPolicyByOrgID(ctx, org.ID)
	if err == nil {
		return pol, nil
	}
	if !errors.Is(err, ErrNotFound) {
		return SecurityPolicy{}, err
	}
	return s.defaultSecurityPolicy(org), nil
}

// UpdateSecurityPolicy validates and saves the centrally enforced organization
// security policy (monotonically incrementing policy_version), rejecting writes
// when expired_readonly or when policy_lock is not licensed.
func (s *Service) UpdateSecurityPolicy(ctx context.Context, tenantID string, in UpdateSecurityPolicyInput, actor AuditActor) (SecurityPolicy, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return SecurityPolicy{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return SecurityPolicy{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return SecurityPolicy{}, mapLicenseActionError(err)
	}
	if !decision.HasModule(license.ModulePolicyLock) {
		return SecurityPolicy{}, fmt.Errorf("%w: %s", ErrModuleNotLicensed, license.ModulePolicyLock)
	}

	if in.MaxSessionTTLHours < minEnterpriseSessionTTLHours || in.MaxSessionTTLHours > maxEnterpriseSessionTTLHours {
		return SecurityPolicy{}, fmt.Errorf("%w: max_session_ttl_hours must be between %d and %d",
			ErrInvalidInput, minEnterpriseSessionTTLHours, maxEnterpriseSessionTTLHours)
	}
	if in.AuditRetentionDays < config.MinEnterpriseAuditRetentionDays || in.AuditRetentionDays > config.MaxEnterpriseAuditRetentionDays {
		return SecurityPolicy{}, fmt.Errorf("%w: audit_retention_days must be between %d and %d",
			ErrInvalidInput, config.MinEnterpriseAuditRetentionDays, config.MaxEnterpriseAuditRetentionDays)
	}

	prev, _ := s.GetSecurityPolicy(ctx, tenantID)

	candidate := SecurityPolicy{
		OrgID:                     org.ID,
		TenantID:                  tenantID,
		PolicyVersion:             prev.PolicyVersion + 1,
		AirgapZeroEgress:          in.AirgapZeroEgress,
		BlockPublicCloudModels:    in.BlockPublicCloudModels,
		AllowedModelProviders:     cloneStrings(in.AllowedModelProviders),
		AllowedEgressCIDRs:        cloneStrings(in.AllowedEgressCIDRs),
		AllowExternalMCP:          in.AllowExternalMCP,
		AllowedMCPServers:         cloneStrings(in.AllowedMCPServers),
		AllowWebSearch:            in.AllowWebSearch,
		AllowMobileRelay:          in.AllowMobileRelay,
		AllowSkillExternalInstall: in.AllowSkillExternalInstall,
		RequireSSOLogin:           in.RequireSSOLogin,
		MaxSessionTTLHours:        in.MaxSessionTTLHours,
		AuditRetentionDays:        in.AuditRetentionDays,
		DLPRedactSecrets:          in.DLPRedactSecrets,
		CustomRules:               in.CustomRules,
		LockedFields:              cloneStrings(in.LockedFields),
		UpdatedByAccountID:        actor.AccountID,
	}
	if candidate.CustomRules == nil {
		candidate.CustomRules = map[string]any{}
	}
	if err := validateSecurityPolicyNoNULBytes(candidate); err != nil {
		return SecurityPolicy{}, fmt.Errorf("%w: %w", ErrInvalidInput, err)
	}

	orgDomainPolicy, err := ToOrgSecurityPolicy(candidate)
	if err != nil {
		return SecurityPolicy{}, fmt.Errorf("%w: %w", ErrInvalidInput, err)
	}
	if err := policy.ValidateOrgPolicy(orgDomainPolicy); err != nil {
		return SecurityPolicy{}, fmt.Errorf("%w: %w", ErrInvalidInput, err)
	}

	upsertRes, err := s.repo.UpsertSecurityPolicyAndClampSessions(ctx, candidate)
	if err != nil {
		return SecurityPolicy{}, err
	}
	saved := upsertRes.Policy
	if s.revoker != nil && len(upsertRes.ClampedSessions) > 0 {
		notifiedAccounts := make(map[string]struct{})
		for _, clamped := range upsertRes.ClampedSessions {
			if len(clamped.TokenHash) > 0 {
				// Notify every clamped session token so expired streams sever
				// immediately and still-fresh streams pull their expiry timer in.
				s.revoker.NotifySessionTokenRevoked(clamped.TokenHash)
			}
			if clamped.ExpiredNow && clamped.AccountID != "" {
				if _, seen := notifiedAccounts[clamped.AccountID]; !seen {
					notifiedAccounts[clamped.AccountID] = struct{}{}
					s.revoker.NotifyAccountSessionsRevoked(clamped.AccountID)
				}
			}
		}
	}

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "policy",
		Action:     "policy.updated",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_security_policy",
		TargetID:   org.ID,
		Metadata: map[string]any{
			"policy_version": fmt.Sprintf("v%d", saved.PolicyVersion),
			"airgap_locked":  saved.AirgapZeroEgress,
		},
	})
	if prev.AirgapZeroEgress != saved.AirgapZeroEgress {
		action := "airgap.enable"
		if !saved.AirgapZeroEgress {
			action = "airgap.disable"
		}
		s.RecordEventBestEffort(ctx, AppendAuditInput{
			OrgID:      org.ID,
			TenantID:   tenantID,
			Category:   "policy",
			Action:     action,
			Outcome:    "success",
			Severity:   "high",
			Actor:      actor,
			TargetType: "enterprise_security_policy",
			TargetID:   org.ID,
			Metadata: map[string]any{
				"policy_version": fmt.Sprintf("v%d", saved.PolicyVersion),
				"airgap_locked":  saved.AirgapZeroEgress,
			},
		})
	}
	return saved, nil
}

// EffectivePolicy merges the organization's security policy lock baseline with
// a member's personal preferences using monotonic strictly-hardening rules.
// Policy enforcement remains active even in expired_readonly license state.
func (s *Service) EffectivePolicy(ctx context.Context, tenantID string, personal policy.PersonalSecurityPolicy) (policy.EffectivePolicy, bool, error) {
	if !s.ModeEnabled() {
		return policy.MergeEffectivePolicy(policy.DefaultOrgSecurityPolicy(), personal), false, nil
	}
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return policy.EffectivePolicy{}, false, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return policy.EffectivePolicy{}, false, err
	}
	if !decision.EnforceSecurityPolicyLock {
		return policy.MergeEffectivePolicy(policy.DefaultOrgSecurityPolicy(), personal), false, nil
	}
	stored, err := s.GetSecurityPolicy(ctx, tenantID)
	if err != nil {
		return policy.EffectivePolicy{}, false, err
	}
	orgPol, err := ToOrgSecurityPolicy(stored)
	if err != nil {
		return policy.EffectivePolicy{}, false, err
	}
	return policy.MergeEffectivePolicy(orgPol, personal), true, nil
}

// EnforceMemberPrivacyUpdate rejects any member attempt to turn off Privacy
// Airlock, downgrade below org privacy_min_mode, remove required block
// categories, or delete/modify organization glossary terms. Every violation
// records a policy.violation_blocked audit event and returns *PolicyViolationError
// (HTTP 403 POLICY_LOCKED).
func (s *Service) EnforceMemberPrivacyUpdate(ctx context.Context, tenantID string, proposed policy.PersonalSecurityPolicy, actor AuditActor) error {
	if !s.ModeEnabled() {
		return nil
	}
	org, orgPol, active, err := s.activeOrgSecurityPolicy(ctx, tenantID)
	if err != nil || !active {
		return err
	}
	if err := policy.ValidateMemberPersonalUpdate(orgPol, proposed); err != nil {
		var lockedErr *policy.PolicyLockedError
		if errors.As(err, &lockedErr) {
			s.recordPolicyViolation(ctx, org, actor, lockedErr.Field, lockedErr.Reason, lockedErr.OrgFloor, lockedErr.Attempted)
			return &PolicyViolationError{
				Field:     lockedErr.Field,
				Reason:    lockedErr.Reason,
				OrgFloor:  lockedErr.OrgFloor,
				Attempted: lockedErr.Attempted,
				Err:       lockedErr,
			}
		}
		return err
	}
	return nil
}

// EnforceMCPPolicy enforces the organization's MCP server allowlist/disabled policy.
func (s *Service) EnforceMCPPolicy(ctx context.Context, tenantID, serverID string, actor AuditActor) error {
	if !s.ModeEnabled() {
		return nil
	}
	org, orgPol, active, err := s.activeOrgSecurityPolicy(ctx, tenantID)
	if err != nil || !active {
		return err
	}
	effective := policy.MergeEffectivePolicy(orgPol, policy.DefaultPersonalSecurityPolicy())
	dec := policy.EvaluateMCPServer(effective, serverID)
	if !dec.Allowed {
		s.recordPolicyViolation(ctx, org, actor, "mcp_allowed_servers", dec.Reason, string(effective.MCPPolicyMode), serverID)
		return &PolicyViolationError{
			Field:     "mcp_allowed_servers",
			Reason:    dec.Reason,
			OrgFloor:  string(effective.MCPPolicyMode),
			Attempted: serverID,
		}
	}
	return nil
}

// EnforceModelSourcePolicy enforces the organization's model source and egress
// policy against cloud subscriptions, public cloud BYOK, local models, and
// shared inference pool endpoints.
func (s *Service) EnforceModelSourcePolicy(ctx context.Context, tenantID string, sourceKind policy.ModelSourceKind, endpointURL string, actor AuditActor) error {
	if !s.ModeEnabled() {
		return nil
	}
	org, orgPol, active, err := s.activeOrgSecurityPolicy(ctx, tenantID)
	if err != nil || !active {
		return err
	}
	effective := policy.MergeEffectivePolicy(orgPol, policy.DefaultPersonalSecurityPolicy())

	// Classify BYOK URL accurately when caller passes an endpoint URL.
	resolvedKind := sourceKind
	if endpointURL != "" {
		if parsed, parseErr := url.Parse(strings.TrimSpace(endpointURL)); parseErr == nil && parsed.Hostname() != "" {
			host := netaddr.NormalizeHost(parsed.Hostname())
			if host == "localhost" || strings.HasSuffix(host, ".localhost") {
				resolvedKind = policy.ModelSourceKindLocal
			} else if addr, ipErr := netip.ParseAddr(host); ipErr == nil {
				if addr.Unmap().IsLoopback() {
					resolvedKind = policy.ModelSourceKindLocal
				} else if netaddr.IsPrivateIP(addr) {
					resolvedKind = policy.ModelSourceKindInferencePool
				} else {
					resolvedKind = policy.ModelSourceKindCloud
				}
			} else if !netaddr.IsLocalOrInternalHostname(host) {
				resolvedKind = policy.ModelSourceKindCloud
			}
			// Always check egress boundary on explicit endpoints when network mode is restricted.
			if effective.NetworkMode != policy.NetworkModeUnrestricted && resolvedKind == policy.ModelSourceKindCloud {
				egress := policy.EvaluateEgressTarget(effective, host)
				if !egress.Allowed {
					s.recordPolicyViolation(ctx, org, actor, "model_source_policy", egress.Reason, string(effective.NetworkMode), host)
					return &PolicyViolationError{
						Field:     "model_source_policy",
						Reason:    egress.Reason,
						OrgFloor:  string(effective.NetworkMode),
						Attempted: host,
					}
				}
			}
		}
	}

	dec := policy.EvaluateModelSource(effective, resolvedKind)
	if !dec.Allowed {
		s.recordPolicyViolation(ctx, org, actor, "model_source_policy", dec.Reason, string(effective.ModelSourcePolicy), string(resolvedKind))
		return &PolicyViolationError{
			Field:     "model_source_policy",
			Reason:    dec.Reason,
			OrgFloor:  string(effective.ModelSourcePolicy),
			Attempted: string(resolvedKind),
		}
	}
	return nil
}

// EnforceExternalCapability enforces organization capability locks for web
// search, external apps, external channels, local vault mounts, and Privacy
// Airlock cloud overrides.
func (s *Service) EnforceExternalCapability(ctx context.Context, tenantID string, capName policy.Capability, actor AuditActor) error {
	if !s.ModeEnabled() {
		return nil
	}
	org, orgPol, active, err := s.activeOrgSecurityPolicy(ctx, tenantID)
	if err != nil || !active {
		return err
	}
	effective := policy.MergeEffectivePolicy(orgPol, policy.DefaultPersonalSecurityPolicy())
	dec := policy.EvaluateCapability(effective, capName)
	if !dec.Allowed {
		field := string(capName)
		s.recordPolicyViolation(ctx, org, actor, field, dec.Reason, "false", "true")
		return &PolicyViolationError{
			Field:     field,
			Reason:    dec.Reason,
			OrgFloor:  "false",
			Attempted: "true",
		}
	}
	return nil
}

func (s *Service) activeOrgSecurityPolicy(ctx context.Context, tenantID string) (Organization, policy.OrgSecurityPolicy, bool, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return Organization{}, policy.OrgSecurityPolicy{}, false, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return Organization{}, policy.OrgSecurityPolicy{}, false, err
	}
	if !decision.EnforceSecurityPolicyLock {
		return org, policy.DefaultOrgSecurityPolicy(), false, nil
	}
	stored, err := s.GetSecurityPolicy(ctx, tenantID)
	if err != nil {
		return Organization{}, policy.OrgSecurityPolicy{}, false, err
	}
	orgPol, err := ToOrgSecurityPolicy(stored)
	if err != nil {
		return Organization{}, policy.OrgSecurityPolicy{}, false, err
	}
	return org, orgPol, true, nil
}

func (s *Service) recordPolicyViolation(ctx context.Context, org Organization, actor AuditActor, field, reason, orgFloor, attempted string) {
	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   org.TenantID,
		Category:   "policy",
		Action:     "policy.violation_blocked",
		Outcome:    "denied",
		Severity:   "warning",
		Actor:      actor,
		TargetType: "enterprise_security_policy",
		TargetID:   org.ID,
		Metadata: map[string]any{
			"policy_field": field,
			"reason_code":  reason,
			"org_floor":    orgFloor,
			"attempted":    attempted,
		},
	})
}

func (s *Service) defaultSecurityPolicy(org Organization) SecurityPolicy {
	airgap := s.cfg.Enterprise.StrictAirgap
	pol := SecurityPolicy{
		OrgID:                     org.ID,
		TenantID:                  org.TenantID,
		PolicyVersion:             1,
		AirgapZeroEgress:          airgap,
		BlockPublicCloudModels:    airgap,
		AllowedModelProviders:     []string{},
		AllowedEgressCIDRs:        []string{},
		AllowExternalMCP:          !airgap,
		AllowedMCPServers:         []string{},
		AllowWebSearch:            !airgap,
		AllowMobileRelay:          !airgap,
		AllowSkillExternalInstall: !airgap,
		RequireSSOLogin:           false,
		MaxSessionTTLHours:        720,
		AuditRetentionDays:        s.cfg.Enterprise.AuditRetentionDays,
		DLPRedactSecrets:          true,
		CustomRules:               map[string]any{},
		LockedFields:              []string{},
		UpdatedAt:                 s.now().UTC(),
	}
	if airgap {
		pol.LockedFields = []string{"airgap_zero_egress", "privacy_mode", "block_public_cloud_models"}
	}
	return pol
}

// ToOrgSecurityPolicy maps a persisted SecurityPolicy (columns + custom_rules)
// into the strongly typed policy.OrgSecurityPolicy domain model.
func ToOrgSecurityPolicy(p SecurityPolicy) (policy.OrgSecurityPolicy, error) {
	orgPol := policy.DefaultOrgSecurityPolicy()
	if p.PolicyVersion > 0 {
		orgPol.Version = fmt.Sprintf("v%d", p.PolicyVersion)
	}

	// Network mode & egress allowlist.
	switch {
	case p.AirgapZeroEgress:
		orgPol.NetworkMode = policy.NetworkModeStrictAirgap
	case customRuleString(p.CustomRules, "network_mode") != "":
		orgPol.NetworkMode = policy.NetworkMode(customRuleString(p.CustomRules, "network_mode"))
	case len(p.AllowedEgressCIDRs) > 0:
		orgPol.NetworkMode = policy.NetworkModeLANAllowlist
	default:
		orgPol.NetworkMode = policy.NetworkModeUnrestricted
	}

	egressEntries := append([]string{}, p.AllowedEgressCIDRs...)
	egressEntries = append(egressEntries, customRuleStrings(p.CustomRules, "allowed_egress_domains")...)
	orgPol.AllowedEgressDomains = egressEntries

	// Privacy Airlock baseline, glossary, and RE2 custom regex rules.
	privacyLocked := customRuleBool(p.CustomRules, "privacy_airlock_locked", false)
	if !privacyLocked && (p.AirgapZeroEgress ||
		hasLockedField(p.LockedFields, "privacy_mode") ||
		hasLockedField(p.LockedFields, "privacy_airlock") ||
		hasLockedField(p.LockedFields, "dlp_redact_secrets")) {
		privacyLocked = p.DLPRedactSecrets || p.AirgapZeroEgress
	}
	orgPol.PrivacyAirlockLocked = privacyLocked

	if minMode := customRuleString(p.CustomRules, "privacy_min_mode"); minMode != "" {
		orgPol.PrivacyMinMode = policy.PrivacyMode(minMode)
	} else if p.AirgapZeroEgress {
		orgPol.PrivacyMinMode = policy.PrivacyModeStrict
	} else if privacyLocked {
		orgPol.PrivacyMinMode = policy.PrivacyModeStandard
	} else {
		orgPol.PrivacyMinMode = policy.PrivacyModeOff
	}

	orgPol.PrivacyRequiredBlockCategories = customRuleStrings(p.CustomRules, "privacy_required_block_categories")
	glossary, err := customRuleGlossary(p.CustomRules, "privacy_org_glossary")
	if err != nil {
		return policy.OrgSecurityPolicy{}, err
	}
	orgPol.PrivacyOrgGlossary = glossary

	regexRules, err := customRuleRegexRules(p.CustomRules, "privacy_org_regex_rules")
	if err != nil {
		return policy.OrgSecurityPolicy{}, err
	}
	orgPol.PrivacyOrgRegexRules = regexRules

	orgPol.PrivacyDisallowCloudOverride = customRuleBool(p.CustomRules, "privacy_disallow_cloud_override", p.AirgapZeroEgress || p.BlockPublicCloudModels)

	// MCP policy.
	switch {
	case customRuleString(p.CustomRules, "mcp_policy_mode") != "":
		orgPol.MCPPolicyMode = policy.MCPPolicyMode(customRuleString(p.CustomRules, "mcp_policy_mode"))
	case !p.AllowExternalMCP && len(p.AllowedMCPServers) == 0:
		orgPol.MCPPolicyMode = policy.MCPPolicyModeDisabled
	case len(p.AllowedMCPServers) > 0:
		orgPol.MCPPolicyMode = policy.MCPPolicyModeAllowlistOnly
	default:
		orgPol.MCPPolicyMode = policy.MCPPolicyModeUnrestricted
	}
	orgPol.MCPAllowedServers = cloneStrings(p.AllowedMCPServers)

	// Capability flags.
	orgPol.AllowWebSearch = p.AllowWebSearch && !p.AirgapZeroEgress
	orgPol.AllowExternalApps = customRuleBool(p.CustomRules, "allow_external_apps", !p.AirgapZeroEgress)
	orgPol.AllowExternalChannels = customRuleBool(p.CustomRules, "allow_external_channels", !p.AirgapZeroEgress)
	orgPol.AllowLocalVaultMounts = customRuleBool(p.CustomRules, "allow_local_vault_mounts", true)

	// Model source policy.
	if msp := customRuleString(p.CustomRules, "model_source_policy"); msp != "" {
		orgPol.ModelSourcePolicy = policy.ModelSourcePolicy(msp)
	} else if p.BlockPublicCloudModels || p.AirgapZeroEgress {
		orgPol.ModelSourcePolicy = policy.ModelSourceLocalAndPoolOnly
	} else {
		orgPol.ModelSourcePolicy = policy.ModelSourceAny
	}

	// Auto-review & Outbound Circuit Breaker admin policy lock (Track T07).
	autoReviewLocked := customRuleBool(p.CustomRules, "autoreview_locked", false) ||
		hasLockedField(p.LockedFields, "autoreview") ||
		hasLockedField(p.LockedFields, "autoreview_locked")
	orgPol.AutoReviewLock = policy.NormalizeAutoReviewLock(policy.AutoReviewLock{
		Locked:                   autoReviewLocked,
		PolicyVersion:            orgPol.Version,
		AskFirstCategories:       customRuleStrings(p.CustomRules, "autoreview_locked_ask_first_categories"),
		LockedBlockCategories:    customRuleStrings(p.CustomRules, "autoreview_locked_block_categories"),
		DisableGraduatedAutonomy: customRuleBool(p.CustomRules, "autoreview_disable_graduated_autonomy", false),
		RequireLocalModel:        customRuleBool(p.CustomRules, "autoreview_require_local_model", false),
		MaxOutboundRPM:           customRuleInt(p.CustomRules, "autoreview_max_outbound_rpm", 0),
		MaxOutboundRPH:           customRuleInt(p.CustomRules, "autoreview_max_outbound_rph", 0),
		MaxConsecutiveErrors:     customRuleInt(p.CustomRules, "autoreview_max_consecutive_errors", 0),
	})

	return orgPol, nil
}

func hasLockedField(fields []string, name string) bool {
	return slices.ContainsFunc(fields, func(f string) bool {
		return strings.EqualFold(strings.TrimSpace(f), name)
	})
}

func customRuleString(rules map[string]any, key string) string {
	if rules == nil {
		return ""
	}
	v, ok := rules[key].(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(v)
}

func customRuleBool(rules map[string]any, key string, fallback bool) bool {
	if rules == nil {
		return fallback
	}
	v, ok := rules[key].(bool)
	if !ok {
		return fallback
	}
	return v
}

func customRuleInt(rules map[string]any, key string, fallback int) int {
	if rules == nil {
		return fallback
	}
	switch v := rules[key].(type) {
	case int:
		return v
	case int64:
		return int(v)
	case float64:
		return int(v)
	default:
		return fallback
	}
}

func customRuleStrings(rules map[string]any, key string) []string {
	if rules == nil {
		return []string{}
	}
	raw, exists := rules[key]
	if !exists || raw == nil {
		return []string{}
	}
	switch typed := raw.(type) {
	case []string:
		return cloneStrings(typed)
	case []any:
		out := make([]string, 0, len(typed))
		for _, item := range typed {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	default:
		return []string{}
	}
}

func customRuleGlossary(rules map[string]any, key string) ([]policy.GlossaryEntry, error) {
	if rules == nil {
		return []policy.GlossaryEntry{}, nil
	}
	raw, exists := rules[key]
	if !exists || raw == nil {
		return []policy.GlossaryEntry{}, nil
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return nil, fmt.Errorf("encode %s: %w", key, err)
	}
	var out []policy.GlossaryEntry
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil, fmt.Errorf("decode %s: %w", key, err)
	}
	if out == nil {
		out = []policy.GlossaryEntry{}
	}
	return out, nil
}

func customRuleRegexRules(rules map[string]any, key string) ([]policy.RegexRule, error) {
	if rules == nil {
		return []policy.RegexRule{}, nil
	}
	raw, exists := rules[key]
	if !exists || raw == nil {
		return []policy.RegexRule{}, nil
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return nil, fmt.Errorf("encode %s: %w", key, err)
	}
	var out []policy.RegexRule
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil, fmt.Errorf("decode %s: %w", key, err)
	}
	if out == nil {
		out = []policy.RegexRule{}
	}
	return out, nil
}

func validateSecurityPolicyNoNULBytes(pol SecurityPolicy) error {
	for _, s := range pol.AllowedModelProviders {
		if !utf8.ValidString(s) || strings.ContainsRune(s, '\x00') {
			return errors.New("allowed_model_providers must not contain NUL bytes or invalid UTF-8")
		}
	}
	for _, s := range pol.AllowedEgressCIDRs {
		if !utf8.ValidString(s) || strings.ContainsRune(s, '\x00') {
			return errors.New("allowed_egress_cidrs must not contain NUL bytes or invalid UTF-8")
		}
	}
	for _, s := range pol.AllowedMCPServers {
		if !utf8.ValidString(s) || strings.ContainsRune(s, '\x00') {
			return errors.New("allowed_mcp_servers must not contain NUL bytes or invalid UTF-8")
		}
	}
	for _, s := range pol.LockedFields {
		if !utf8.ValidString(s) || strings.ContainsRune(s, '\x00') {
			return errors.New("locked_fields must not contain NUL bytes or invalid UTF-8")
		}
	}
	if err := validateAnyNoNULBytes(pol.CustomRules, 0); err != nil {
		return fmt.Errorf("custom_rules: %w", err)
	}
	return nil
}

func validateAnyNoNULBytes(val any, depth int) error {
	if depth > 32 {
		return errors.New("nesting depth exceeded")
	}
	switch v := val.(type) {
	case string:
		if !utf8.ValidString(v) || strings.ContainsRune(v, '\x00') {
			return errors.New("must not contain NUL bytes or invalid UTF-8")
		}
	case []any:
		for _, elem := range v {
			if err := validateAnyNoNULBytes(elem, depth+1); err != nil {
				return err
			}
		}
	case []string:
		for _, elem := range v {
			if !utf8.ValidString(elem) || strings.ContainsRune(elem, '\x00') {
				return errors.New("must not contain NUL bytes or invalid UTF-8")
			}
		}
	case map[string]any:
		for k, elem := range v {
			if !utf8.ValidString(k) || strings.ContainsRune(k, '\x00') {
				return errors.New("key must not contain NUL bytes or invalid UTF-8")
			}
			if err := validateAnyNoNULBytes(elem, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}
