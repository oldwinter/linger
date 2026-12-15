// Package policy implements LingerX enterprise organization security policy
// baselines (Org Policy Lock), a monotonic strictly-hardening policy merge
// state machine, write-time personal-setting lock validation, linear-time Go RE2
// regex redaction, and egress/MCP/model-source adjudicators.
package policy

import (
	"errors"
	"fmt"
	"strings"
)

const (
	// ErrorCodePolicyLocked is the machine-readable error code emitted whenever
	// a member attempts to weaken an organization-enforced security baseline.
	ErrorCodePolicyLocked = "POLICY_LOCKED"

	// MaxOrgRegexRules caps the number of organization custom regex rules.
	MaxOrgRegexRules = 100
	// MaxRegexPatternLen caps the length in bytes (and UTF-8 characters) of a
	// single custom regex pattern.
	MaxRegexPatternLen = 256
	// MaxCompiledNFAInsts caps the compiled RE2 NFA program size to prevent
	// compile-time repetition blowup (e.g. nested bounded quantifiers).
	MaxCompiledNFAInsts = 4096
)

var (
	// ErrPolicyLocked is the sentinel error matched by PolicyLockedError.
	ErrPolicyLocked = errors.New("setting is locked by organization security policy")
	// ErrInvalidPolicy reports a syntactically or semantically invalid policy.
	ErrInvalidPolicy = errors.New("invalid enterprise security policy")
	// ErrTooManyRegexRules reports exceeding MaxOrgRegexRules.
	ErrTooManyRegexRules = errors.New("regex rule count exceeds limit")
	// ErrRegexPatternTooLong reports a pattern exceeding MaxRegexPatternLen.
	ErrRegexPatternTooLong = errors.New("regex pattern exceeds maximum length")
	// ErrEmptyRegexPattern reports an empty or whitespace-only regex pattern.
	ErrEmptyRegexPattern = errors.New("regex pattern must not be empty")
	// ErrInvalidRegexSyntax reports a pattern rejected by Go RE2 syntax parsing.
	ErrInvalidRegexSyntax = errors.New("invalid RE2 regex syntax")
	// ErrRegexMatchesEmpty reports a regex that can produce zero-length matches.
	ErrRegexMatchesEmpty = errors.New("regex pattern must not match the empty string")
	// ErrRegexTooComplex reports a regex whose compiled NFA exceeds MaxCompiledNFAInsts.
	ErrRegexTooComplex = errors.New("regex pattern exceeds complexity limit")
)

// NetworkMode selects the organization outbound network boundary.
// Strictness order: unrestricted (0) < lan_allowlist (1) < strict_airgap (2).
type NetworkMode string

const (
	// NetworkModeUnrestricted permits SSRF-guarded outbound network access.
	NetworkModeUnrestricted NetworkMode = "unrestricted"
	// NetworkModeLANAllowlist permits loopback, private CIDRs, and explicitly
	// allowlisted exact/wildcard domains.
	NetworkModeLANAllowlist NetworkMode = "lan_allowlist"
	// NetworkModeStrictAirgap blocks 100% of public internet egress and permits
	// only loopback and registered private LAN endpoints.
	NetworkModeStrictAirgap NetworkMode = "strict_airgap"
)

// Rank returns the monotonic strictness rank of m (higher is stricter) and
// whether m is a recognized NetworkMode.
func (m NetworkMode) Rank() (int, bool) {
	switch m {
	case NetworkModeUnrestricted:
		return 0, true
	case NetworkModeLANAllowlist:
		return 1, true
	case NetworkModeStrictAirgap:
		return 2, true
	default:
		return -1, false
	}
}

// PrivacyMode selects the Privacy Airlock strictness tier.
// Strictness order: off (0) < permissive (1) < standard (2) < strict (3).
type PrivacyMode string

const (
	// PrivacyModeOff disables Privacy Airlock inspection.
	PrivacyModeOff PrivacyMode = "off"
	// PrivacyModePermissive masks detected findings without blocking.
	PrivacyModePermissive PrivacyMode = "permissive"
	// PrivacyModeStandard masks PII and blocks high-risk/critical categories.
	PrivacyModeStandard PrivacyMode = "standard"
	// PrivacyModeStrict blocks high-risk and critical findings aggressively.
	PrivacyModeStrict PrivacyMode = "strict"
)

// Rank returns the monotonic strictness rank of m (higher is stricter) and
// whether m is a recognized PrivacyMode.
func (m PrivacyMode) Rank() (int, bool) {
	switch m {
	case PrivacyModeOff:
		return 0, true
	case PrivacyModePermissive:
		return 1, true
	case PrivacyModeStandard:
		return 2, true
	case PrivacyModeStrict:
		return 3, true
	default:
		return -1, false
	}
}

// MCPPolicyMode selects how Model Context Protocol servers are governed.
// Strictness order: unrestricted (0) < allowlist_only (1) < disabled (2).
type MCPPolicyMode string

const (
	// MCPPolicyModeUnrestricted allows any configured MCP server.
	MCPPolicyModeUnrestricted MCPPolicyMode = "unrestricted"
	// MCPPolicyModeAllowlistOnly allows only explicitly allowlisted MCP servers.
	MCPPolicyModeAllowlistOnly MCPPolicyMode = "allowlist_only"
	// MCPPolicyModeDisabled forbids all MCP server invocations.
	MCPPolicyModeDisabled MCPPolicyMode = "disabled"
)

// Rank returns the monotonic strictness rank of m (higher is stricter) and
// whether m is a recognized MCPPolicyMode.
func (m MCPPolicyMode) Rank() (int, bool) {
	switch m {
	case MCPPolicyModeUnrestricted:
		return 0, true
	case MCPPolicyModeAllowlistOnly:
		return 1, true
	case MCPPolicyModeDisabled:
		return 2, true
	default:
		return -1, false
	}
}

// ModelSourcePolicy restricts which AI inference backends may be used.
// Strictness order: any (0) < local_and_pool_only (1) < pool_only (2).
type ModelSourcePolicy string

const (
	// ModelSourceAny permits cloud, local device, and enterprise pool models.
	ModelSourceAny ModelSourcePolicy = "any"
	// ModelSourceLocalAndPoolOnly forbids public cloud models while allowing
	// local device models and enterprise inference pool nodes.
	ModelSourceLocalAndPoolOnly ModelSourcePolicy = "local_and_pool_only"
	// ModelSourcePoolOnly restricts inference exclusively to managed enterprise
	// inference pool nodes.
	ModelSourcePoolOnly ModelSourcePolicy = "pool_only"
)

// Rank returns the monotonic strictness rank of p (higher is stricter) and
// whether p is a recognized ModelSourcePolicy.
func (p ModelSourcePolicy) Rank() (int, bool) {
	switch p {
	case ModelSourceAny:
		return 0, true
	case ModelSourceLocalAndPoolOnly:
		return 1, true
	case ModelSourcePoolOnly:
		return 2, true
	default:
		return -1, false
	}
}

// ModelSourceKind identifies the runtime origin of a candidate AI model.
type ModelSourceKind string

const (
	// ModelSourceKindCloud denotes a public cloud provider endpoint.
	ModelSourceKindCloud ModelSourceKind = "cloud"
	// ModelSourceKindLocal denotes a local workstation/loopback model runtime.
	ModelSourceKindLocal ModelSourceKind = "local"
	// ModelSourceKindInferencePool denotes an admin-managed private LAN pool node.
	ModelSourceKindInferencePool ModelSourceKind = "inference_pool"
)

// GlossaryEntry defines a protected term masked by Privacy Airlock.
type GlossaryEntry struct {
	Term          string `json:"term"`
	Category      string `json:"category"`
	CaseSensitive bool   `json:"case_sensitive,omitempty"`
	WholeWord     bool   `json:"whole_word,omitempty"`
}

// RegexRule defines an organization or personal RE2 redaction rule.
type RegexRule struct {
	ID          string `json:"id"`
	Name        string `json:"name,omitempty"`
	Pattern     string `json:"pattern"`
	Category    string `json:"category"`
	Replacement string `json:"replacement,omitempty"`
	Disabled    bool   `json:"disabled,omitempty"`
}

// OrgSecurityPolicy defines the administrator-enforced enterprise security
// baseline (Org Policy Lock). Members may harden settings above this floor
// but can never weaken any enforced constraint.
type OrgSecurityPolicy struct {
	Version                        string            `json:"version,omitempty"`
	NetworkMode                    NetworkMode       `json:"network_mode"`
	AllowedEgressDomains           []string          `json:"allowed_egress_domains"`
	PrivacyAirlockLocked           bool              `json:"privacy_airlock_locked"`
	PrivacyMinMode                 PrivacyMode       `json:"privacy_min_mode"`
	PrivacyRequiredBlockCategories []string          `json:"privacy_required_block_categories"`
	PrivacyOrgGlossary             []GlossaryEntry   `json:"privacy_org_glossary"`
	PrivacyOrgRegexRules           []RegexRule       `json:"privacy_org_regex_rules"`
	PrivacyDisallowCloudOverride   bool              `json:"privacy_disallow_cloud_override"`
	MCPPolicyMode                  MCPPolicyMode     `json:"mcp_policy_mode"`
	MCPAllowedServers              []string          `json:"mcp_allowed_servers"`
	AllowExternalApps              bool              `json:"allow_external_apps"`
	AllowExternalChannels          bool              `json:"allow_external_channels"`
	AllowWebSearch                 bool              `json:"allow_web_search"`
	AllowLocalVaultMounts          bool              `json:"allow_local_vault_mounts"`
	ModelSourcePolicy              ModelSourcePolicy `json:"model_source_policy"`
	AutoReviewLock                 AutoReviewLock    `json:"autoreview_lock,omitempty"`
}

// PersonalSecurityPolicy holds a member's own security preferences prior to
// Org Policy Lock enforcement.
type PersonalSecurityPolicy struct {
	NetworkMode                  NetworkMode       `json:"network_mode"`
	AllowedEgressDomains         []string          `json:"allowed_egress_domains"`
	PrivacyMode                  PrivacyMode       `json:"privacy_mode"`
	PrivacyBlockCategories       []string          `json:"privacy_block_categories"`
	PrivacyGlossary              []GlossaryEntry   `json:"privacy_glossary"`
	PrivacyRegexRules            []RegexRule       `json:"privacy_regex_rules"`
	PrivacyDisallowCloudOverride bool              `json:"privacy_disallow_cloud_override"`
	MCPPolicyMode                MCPPolicyMode     `json:"mcp_policy_mode"`
	MCPAllowedServers            []string          `json:"mcp_allowed_servers"`
	AllowExternalApps            bool              `json:"allow_external_apps"`
	AllowExternalChannels        bool              `json:"allow_external_channels"`
	AllowWebSearch               bool              `json:"allow_web_search"`
	AllowLocalVaultMounts        bool              `json:"allow_local_vault_mounts"`
	ModelSourcePolicy            ModelSourcePolicy `json:"model_source_policy"`
}

// LockedField describes one policy field constrained by the organization
// baseline so UI clients can render read-only or minimum-floor indicators.
type LockedField struct {
	Field    string `json:"field"`
	Reason   string `json:"reason"`
	OrgFloor string `json:"org_floor,omitempty"`
	ReadOnly bool   `json:"read_only"`
}

// EffectivePolicy is the monotonically merged runtime security policy produced
// by MergeEffectivePolicy(org, personal).
type EffectivePolicy struct {
	OrgPolicyVersion             string            `json:"org_policy_version,omitempty"`
	NetworkMode                  NetworkMode       `json:"network_mode"`
	AllowedEgressDomains         []string          `json:"allowed_egress_domains"`
	PrivacyAirlockLocked         bool              `json:"privacy_airlock_locked"`
	PrivacyMode                  PrivacyMode       `json:"privacy_mode"`
	PrivacyMinMode               PrivacyMode       `json:"privacy_min_mode"`
	PrivacyBlockCategories       []string          `json:"privacy_block_categories"`
	PrivacyGlossary              []GlossaryEntry   `json:"privacy_glossary"`
	PrivacyRegexRules            []RegexRule       `json:"privacy_regex_rules"`
	PrivacyDisallowCloudOverride bool              `json:"privacy_disallow_cloud_override"`
	MCPPolicyMode                MCPPolicyMode     `json:"mcp_policy_mode"`
	MCPAllowedServers            []string          `json:"mcp_allowed_servers"`
	AllowExternalApps            bool              `json:"allow_external_apps"`
	AllowExternalChannels        bool              `json:"allow_external_channels"`
	AllowWebSearch               bool              `json:"allow_web_search"`
	AllowLocalVaultMounts        bool              `json:"allow_local_vault_mounts"`
	ModelSourcePolicy            ModelSourcePolicy `json:"model_source_policy"`
	AutoReviewLock               AutoReviewLock    `json:"autoreview_lock,omitempty"`
	LockedFields                 []LockedField     `json:"locked_fields"`
}

// IsFieldLocked reports whether field appears in LockedFields and returns its
// lock metadata.
func (e EffectivePolicy) IsFieldLocked(field string) (LockedField, bool) {
	for _, lf := range e.LockedFields {
		if lf.Field == field {
			return lf, true
		}
	}
	return LockedField{}, false
}

// PolicyLockedError is a structured error returned when a member attempts to
// downgrade, delete, or bypass an organization-locked security setting.
type PolicyLockedError struct {
	Code      string `json:"code"`
	Field     string `json:"field"`
	Reason    string `json:"reason"`
	OrgFloor  string `json:"org_floor,omitempty"`
	Attempted string `json:"attempted,omitempty"`
}

// Error implements the error interface.
func (e *PolicyLockedError) Error() string {
	if e == nil {
		return ErrorCodePolicyLocked
	}
	return fmt.Sprintf("%s: field %q is locked by organization policy (%s)", e.Code, e.Field, e.Reason)
}

// Is allows errors.Is(err, ErrPolicyLocked) to match *PolicyLockedError.
func (e *PolicyLockedError) Is(target error) bool {
	return target == ErrPolicyLocked
}

func newPolicyLockedError(field, reason, orgFloor, attempted string) *PolicyLockedError {
	return &PolicyLockedError{
		Code:      ErrorCodePolicyLocked,
		Field:     field,
		Reason:    reason,
		OrgFloor:  orgFloor,
		Attempted: attempted,
	}
}

// DefaultOrgSecurityPolicy returns a permissive baseline suitable for newly
// initialized organizations before administrators tighten controls.
func DefaultOrgSecurityPolicy() OrgSecurityPolicy {
	return OrgSecurityPolicy{
		Version:                        "v1",
		NetworkMode:                    NetworkModeUnrestricted,
		AllowedEgressDomains:           []string{},
		PrivacyAirlockLocked:           false,
		PrivacyMinMode:                 PrivacyModeOff,
		PrivacyRequiredBlockCategories: []string{},
		PrivacyOrgGlossary:             []GlossaryEntry{},
		PrivacyOrgRegexRules:           []RegexRule{},
		PrivacyDisallowCloudOverride:   false,
		MCPPolicyMode:                  MCPPolicyModeUnrestricted,
		MCPAllowedServers:              []string{},
		AllowExternalApps:              true,
		AllowExternalChannels:          true,
		AllowWebSearch:                 true,
		AllowLocalVaultMounts:          true,
		ModelSourcePolicy:              ModelSourceAny,
	}
}

// StrictAirgapOrgSecurityPolicy returns the hardened enterprise intranet
// baseline with strict airgap, locked Privacy Airlock, disabled external
// channels/apps/web search, disabled MCP, and pool-only inference.
func StrictAirgapOrgSecurityPolicy() OrgSecurityPolicy {
	return OrgSecurityPolicy{
		Version:                        "airgap-v1",
		NetworkMode:                    NetworkModeStrictAirgap,
		AllowedEgressDomains:           []string{},
		PrivacyAirlockLocked:           true,
		PrivacyMinMode:                 PrivacyModeStrict,
		PrivacyRequiredBlockCategories: []string{"CONTRACT", "PRIVATE_KEY", "SOURCE_CODE"},
		PrivacyOrgGlossary:             []GlossaryEntry{},
		PrivacyOrgRegexRules:           []RegexRule{},
		PrivacyDisallowCloudOverride:   true,
		MCPPolicyMode:                  MCPPolicyModeDisabled,
		MCPAllowedServers:              []string{},
		AllowExternalApps:              false,
		AllowExternalChannels:          false,
		AllowWebSearch:                 false,
		AllowLocalVaultMounts:          false,
		ModelSourcePolicy:              ModelSourcePoolOnly,
	}
}

// DefaultPersonalSecurityPolicy returns a neutral personal baseline.
func DefaultPersonalSecurityPolicy() PersonalSecurityPolicy {
	return PersonalSecurityPolicy{
		NetworkMode:                  NetworkModeUnrestricted,
		AllowedEgressDomains:         []string{},
		PrivacyMode:                  PrivacyModeStandard,
		PrivacyBlockCategories:       []string{},
		PrivacyGlossary:              []GlossaryEntry{},
		PrivacyRegexRules:            []RegexRule{},
		PrivacyDisallowCloudOverride: false,
		MCPPolicyMode:                MCPPolicyModeUnrestricted,
		MCPAllowedServers:            []string{},
		AllowExternalApps:            true,
		AllowExternalChannels:        true,
		AllowWebSearch:               true,
		AllowLocalVaultMounts:        true,
		ModelSourcePolicy:            ModelSourceAny,
	}
}

func normalizeCategory(raw string) string {
	return strings.ToUpper(strings.TrimSpace(raw))
}

func normalizeServerID(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}
