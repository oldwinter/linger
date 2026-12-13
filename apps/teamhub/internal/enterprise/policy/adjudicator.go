package policy

import (
	"fmt"
	"net/netip"
	"strings"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

// AllowlistEntryKind classifies one normalized entry in AllowedEgressDomains.
type AllowlistEntryKind string

const (
	// AllowlistEntryExactDomain matches a single normalized hostname.
	AllowlistEntryExactDomain AllowlistEntryKind = "exact_domain"
	// AllowlistEntryWildcardDomain matches subdomains under "*.example.local".
	AllowlistEntryWildcardDomain AllowlistEntryKind = "wildcard_domain"
	// AllowlistEntryPrivateIP matches a single validated private IP address.
	AllowlistEntryPrivateIP AllowlistEntryKind = "private_ip"
	// AllowlistEntryPrivateCIDR matches a validated private CIDR block.
	AllowlistEntryPrivateCIDR AllowlistEntryKind = "private_cidr"
)

// AllowlistEntry represents one parsed, validated egress allowlist entry.
type AllowlistEntry struct {
	Kind       AllowlistEntryKind
	Canonical  string
	BaseDomain string
	Addr       netip.Addr
	Prefix     netip.Prefix
}

// EgressTargetClass classifies a candidate outbound destination for auditing
// and policy enforcement.
type EgressTargetClass string

const (
	// EgressClassLoopback indicates localhost / 127.0.0.0/8 / ::1.
	EgressClassLoopback EgressTargetClass = "loopback"
	// EgressClassPrivateLAN indicates a validated RFC1918/ULA/CGNAT target.
	EgressClassPrivateLAN EgressTargetClass = "private_lan"
	// EgressClassAllowlistedDomain indicates an allowlisted hostname.
	EgressClassAllowlistedDomain EgressTargetClass = "allowlisted_domain"
	// EgressClassInternet indicates a public IP or unallowlisted external domain.
	EgressClassInternet EgressTargetClass = "internet"
	// EgressClassMetadataBlocked indicates cloud IMDS or link-local ranges.
	EgressClassMetadataBlocked EgressTargetClass = "metadata_blocked"
	// EgressClassInvalid indicates malformed host syntax.
	EgressClassInvalid EgressTargetClass = "invalid"
)

// EgressDecision is the structured outcome of EvaluateEgressTarget.
type EgressDecision struct {
	Allowed        bool              `json:"allowed"`
	Reason         string            `json:"reason"`
	MatchedRule    string            `json:"matched_rule,omitempty"`
	Classification EgressTargetClass `json:"classification"`
}

// AdjudicationDecision is the structured outcome of MCP, model-source, or
// capability adjudication.
type AdjudicationDecision struct {
	Allowed bool   `json:"allowed"`
	Reason  string `json:"reason"`
}

// Capability identifies an organization-governed product capability flag.
type Capability string

const (
	// CapabilityExternalApps controls third-party external app integrations.
	CapabilityExternalApps Capability = "external_apps"
	// CapabilityExternalChannels controls external messaging channel bridges.
	CapabilityExternalChannels Capability = "external_channels"
	// CapabilityWebSearch controls outbound web search tools.
	CapabilityWebSearch Capability = "web_search"
	// CapabilityLocalVaultMounts controls mounting local filesystem vaults.
	CapabilityLocalVaultMounts Capability = "local_vault_mounts"
	// CapabilityCloudOverride controls bypassing Privacy Airlock blocks to cloud.
	CapabilityCloudOverride Capability = "cloud_override"
)

// ParseAllowlistEntry parses and validates an entry from allowed_egress_domains.
// Entries may be an exact hostname ("oidc.corp.local"), a wildcard subdomain
// ("*.corp.local"), a private IP literal ("192.168.10.50"), or a private CIDR
// ("10.20.0.0/16"). Public IP literals, public CIDRs, link-local/cloud-IMDS
// addresses, and malformed wildcards are rejected.
func ParseAllowlistEntry(raw string) (AllowlistEntry, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return AllowlistEntry{}, fmt.Errorf("%w: allowlist entry is empty", ErrInvalidPolicy)
	}

	// Private CIDR entry.
	if strings.Contains(trimmed, "/") {
		prefix, err := netip.ParsePrefix(trimmed)
		if err != nil {
			return AllowlistEntry{}, fmt.Errorf("%w: invalid CIDR %q: %w", ErrInvalidPolicy, raw, err)
		}
		if err := netaddr.ValidatePrivatePrefix(prefix); err != nil {
			return AllowlistEntry{}, fmt.Errorf("%w: CIDR %q: %w", ErrInvalidPolicy, raw, err)
		}
		masked := prefix.Masked()
		return AllowlistEntry{
			Kind:      AllowlistEntryPrivateCIDR,
			Canonical: masked.String(),
			Prefix:    masked,
		}, nil
	}

	// Private IP literal entry.
	norm := netaddr.NormalizeHost(trimmed)
	if addr, err := netip.ParseAddr(norm); err == nil {
		if addr.Zone() != "" || netaddr.IsDisallowedMetadataOrSpecial(addr) {
			return AllowlistEntry{}, fmt.Errorf("%w: IP %q is disallowed metadata or special address", ErrInvalidPolicy, raw)
		}
		if !netaddr.IsPrivateIP(addr) {
			return AllowlistEntry{}, fmt.Errorf("%w: IP %q must be a private address", ErrInvalidPolicy, raw)
		}
		unmapped := addr.Unmap()
		return AllowlistEntry{
			Kind:      AllowlistEntryPrivateIP,
			Canonical: unmapped.String(),
			Addr:      unmapped,
		}, nil
	}

	// Exact or wildcard domain pattern.
	normPattern, err := netaddr.ValidateDomainPattern(trimmed)
	if err != nil {
		return AllowlistEntry{}, fmt.Errorf("%w: domain pattern %q: %w", ErrInvalidPolicy, raw, err)
	}
	if strings.HasPrefix(normPattern, "*.") {
		return AllowlistEntry{
			Kind:       AllowlistEntryWildcardDomain,
			Canonical:  normPattern,
			BaseDomain: strings.TrimPrefix(normPattern, "*."),
		}, nil
	}
	return AllowlistEntry{
		Kind:       AllowlistEntryExactDomain,
		Canonical:  normPattern,
		BaseDomain: normPattern,
	}, nil
}

// MatchesTarget reports whether e matches target (an IP literal or
// hostname). Disallowed metadata/special hosts and IPs never match.
func (e AllowlistEntry) MatchesTarget(target string) bool {
	if netaddr.ValidateHostSyntax(target) != nil {
		return false
	}
	norm := netaddr.NormalizeHost(target)
	if addr, err := netip.ParseAddr(norm); err == nil {
		if addr.Zone() != "" || netaddr.IsDisallowedMetadataOrSpecial(addr) || !netaddr.IsPrivateIP(addr) {
			return false
		}
		ip := addr.Unmap()
		switch e.Kind {
		case AllowlistEntryPrivateIP:
			return ip == e.Addr
		case AllowlistEntryPrivateCIDR:
			return e.Prefix.Contains(ip)
		default:
			return false
		}
	}

	switch e.Kind {
	case AllowlistEntryExactDomain:
		return norm == e.BaseDomain
	case AllowlistEntryWildcardDomain:
		return len(norm) > len(e.BaseDomain)+1 && strings.HasSuffix(norm, "."+e.BaseDomain)
	default:
		return false
	}
}

// IsEntryCoveredBy reports whether candidate is a strict subset of (or equal
// to) allowed. Used to guarantee monotonic narrowing when merging personal
// egress allowlists against an organization baseline.
func IsEntryCoveredBy(candidate, allowed AllowlistEntry) bool {
	switch candidate.Kind {
	case AllowlistEntryExactDomain:
		switch allowed.Kind {
		case AllowlistEntryExactDomain:
			return candidate.BaseDomain == allowed.BaseDomain
		case AllowlistEntryWildcardDomain:
			return len(candidate.BaseDomain) > len(allowed.BaseDomain)+1 &&
				strings.HasSuffix(candidate.BaseDomain, "."+allowed.BaseDomain)
		default:
			return false
		}
	case AllowlistEntryWildcardDomain:
		if allowed.Kind != AllowlistEntryWildcardDomain {
			return false
		}
		if candidate.BaseDomain == allowed.BaseDomain {
			return true
		}
		return len(candidate.BaseDomain) > len(allowed.BaseDomain)+1 &&
			strings.HasSuffix(candidate.BaseDomain, "."+allowed.BaseDomain)
	case AllowlistEntryPrivateIP:
		switch allowed.Kind {
		case AllowlistEntryPrivateIP:
			return candidate.Addr == allowed.Addr
		case AllowlistEntryPrivateCIDR:
			return allowed.Prefix.Contains(candidate.Addr)
		default:
			return false
		}
	case AllowlistEntryPrivateCIDR:
		if allowed.Kind != AllowlistEntryPrivateCIDR {
			return false
		}
		if candidate.Prefix.Addr().Is4() != allowed.Prefix.Addr().Is4() {
			return false
		}
		return allowed.Prefix.Contains(candidate.Prefix.Addr()) &&
			candidate.Prefix.Bits() >= allowed.Prefix.Bits()
	default:
		return false
	}
}

// EvaluateEgressTarget adjudicates whether target (hostname or IP literal) is
// permitted under effective's NetworkMode and AllowedEgressDomains.
func EvaluateEgressTarget(effective EffectivePolicy, target string) EgressDecision {
	if err := netaddr.ValidateHostSyntax(target); err != nil {
		norm := netaddr.NormalizeHost(target)
		if netaddr.IsMetadataHostname(norm) {
			return EgressDecision{
				Allowed:        false,
				Reason:         "cloud_metadata_host_blocked",
				Classification: EgressClassMetadataBlocked,
			}
		}
		if addr, parseErr := netip.ParseAddr(norm); parseErr == nil && netaddr.IsDisallowedMetadataOrSpecial(addr) {
			return EgressDecision{
				Allowed:        false,
				Reason:         "disallowed_metadata_or_link_local_ip",
				Classification: EgressClassMetadataBlocked,
			}
		}
		return EgressDecision{
			Allowed:        false,
			Reason:         "invalid_target_host",
			Classification: EgressClassInvalid,
		}
	}

	norm := netaddr.NormalizeHost(target)
	if addr, err := netip.ParseAddr(norm); err == nil {
		ip := addr.Unmap()
		if ip.IsLoopback() {
			return EgressDecision{
				Allowed:        true,
				Reason:         "loopback_allowed",
				Classification: EgressClassLoopback,
			}
		}
		if !netaddr.IsPrivateIP(ip) {
			if effective.NetworkMode == NetworkModeUnrestricted {
				return EgressDecision{
					Allowed:        true,
					Reason:         "unrestricted_network_mode",
					Classification: EgressClassInternet,
				}
			}
			return EgressDecision{
				Allowed:        false,
				Reason:         "public_ip_blocked_by_network_policy",
				Classification: EgressClassInternet,
			}
		}
		// Private LAN IP.
		if effective.NetworkMode == NetworkModeUnrestricted {
			return EgressDecision{
				Allowed:        true,
				Reason:         "unrestricted_network_mode",
				Classification: EgressClassPrivateLAN,
			}
		}
		for _, raw := range effective.AllowedEgressDomains {
			entry, parseErr := ParseAllowlistEntry(raw)
			if parseErr != nil {
				continue
			}
			if effective.NetworkMode == NetworkModeStrictAirgap && entry.Kind != AllowlistEntryPrivateIP {
				continue
			}
			if entry.MatchesTarget(norm) {
				return EgressDecision{
					Allowed:        true,
					Reason:         "matched_private_allowlist",
					MatchedRule:    entry.Canonical,
					Classification: EgressClassPrivateLAN,
				}
			}
		}
		return EgressDecision{
			Allowed:        false,
			Reason:         "private_ip_not_allowlisted",
			Classification: EgressClassPrivateLAN,
		}
	}

	// Hostname target.
	if norm == "localhost" || strings.HasSuffix(norm, ".localhost") {
		return EgressDecision{
			Allowed:        true,
			Reason:         "loopback_allowed",
			Classification: EgressClassLoopback,
		}
	}

	switch effective.NetworkMode {
	case NetworkModeUnrestricted:
		class := EgressClassInternet
		if netaddr.IsLocalOrInternalHostname(norm) {
			class = EgressClassPrivateLAN
		}
		return EgressDecision{
			Allowed:        true,
			Reason:         "unrestricted_network_mode",
			Classification: class,
		}

	case NetworkModeStrictAirgap:
		for _, raw := range effective.AllowedEgressDomains {
			entry, parseErr := ParseAllowlistEntry(raw)
			if parseErr != nil || entry.Kind != AllowlistEntryExactDomain {
				continue
			}
			if entry.MatchesTarget(norm) {
				return EgressDecision{
					Allowed:        true,
					Reason:         "matched_registered_airgap_endpoint",
					MatchedRule:    entry.Canonical,
					Classification: EgressClassPrivateLAN,
				}
			}
		}
		return EgressDecision{
			Allowed:        false,
			Reason:         "host_blocked_by_strict_airgap",
			Classification: EgressClassInternet,
		}

	case NetworkModeLANAllowlist:
		for _, raw := range effective.AllowedEgressDomains {
			entry, parseErr := ParseAllowlistEntry(raw)
			if parseErr != nil {
				continue
			}
			if entry.MatchesTarget(norm) {
				class := EgressClassAllowlistedDomain
				if netaddr.IsLocalOrInternalHostname(norm) {
					class = EgressClassPrivateLAN
				}
				return EgressDecision{
					Allowed:        true,
					Reason:         "matched_domain_allowlist",
					MatchedRule:    entry.Canonical,
					Classification: class,
				}
			}
		}
		return EgressDecision{
			Allowed:        false,
			Reason:         "domain_not_in_allowlist",
			Classification: EgressClassInternet,
		}

	default:
		return EgressDecision{
			Allowed:        false,
			Reason:         "unknown_network_mode_fail_closed",
			Classification: EgressClassInternet,
		}
	}
}

// ToNetaddrPolicy compiles effective's network boundary into a
// secguard-go/netaddr CompiledEnterprisePolicy for HTTP and socket enforcement.
func ToNetaddrPolicy(effective EffectivePolicy) (*netaddr.CompiledEnterprisePolicy, error) {
	ep := netaddr.EnterpriseEgressPolicy{
		Mode: netaddr.EnterpriseNetworkMode(effective.NetworkMode),
	}
	for _, raw := range effective.AllowedEgressDomains {
		entry, err := ParseAllowlistEntry(raw)
		if err != nil {
			return nil, err
		}
		switch entry.Kind {
		case AllowlistEntryPrivateIP:
			ep.RegisteredPrivateEndpoints = append(ep.RegisteredPrivateEndpoints, entry.Canonical)
		case AllowlistEntryPrivateCIDR:
			if effective.NetworkMode == NetworkModeLANAllowlist {
				ep.AllowedPrivateCIDRs = append(ep.AllowedPrivateCIDRs, entry.Canonical)
			}
		case AllowlistEntryExactDomain:
			if effective.NetworkMode == NetworkModeStrictAirgap {
				ep.RegisteredPrivateEndpoints = append(ep.RegisteredPrivateEndpoints, entry.Canonical)
			} else {
				ep.AllowedDomains = append(ep.AllowedDomains, entry.Canonical)
			}
		case AllowlistEntryWildcardDomain:
			if effective.NetworkMode == NetworkModeLANAllowlist {
				ep.AllowedDomains = append(ep.AllowedDomains, entry.Canonical)
			}
		}
	}
	return netaddr.CompileEnterpriseEgressPolicy(ep)
}

// EvaluateMCPServer adjudicates whether serverID may be invoked under effective.
func EvaluateMCPServer(effective EffectivePolicy, serverID string) AdjudicationDecision {
	norm := normalizeServerID(serverID)
	if norm == "" {
		return AdjudicationDecision{Allowed: false, Reason: "empty_mcp_server_id"}
	}
	switch effective.MCPPolicyMode {
	case MCPPolicyModeDisabled:
		return AdjudicationDecision{Allowed: false, Reason: "mcp_disabled_by_policy"}
	case MCPPolicyModeAllowlistOnly:
		for _, allowed := range effective.MCPAllowedServers {
			if normalizeServerID(allowed) == norm {
				return AdjudicationDecision{Allowed: true, Reason: "mcp_server_allowlisted"}
			}
		}
		return AdjudicationDecision{Allowed: false, Reason: "mcp_server_not_allowlisted"}
	case MCPPolicyModeUnrestricted:
		return AdjudicationDecision{Allowed: true, Reason: "mcp_unrestricted"}
	default:
		return AdjudicationDecision{Allowed: false, Reason: "unknown_mcp_policy_fail_closed"}
	}
}

// EvaluateModelSource adjudicates whether an AI model from source may be
// invoked under effective's ModelSourcePolicy and NetworkMode.
func EvaluateModelSource(effective EffectivePolicy, source ModelSourceKind) AdjudicationDecision {
	switch source {
	case ModelSourceKindCloud:
		if effective.NetworkMode == NetworkModeStrictAirgap {
			return AdjudicationDecision{Allowed: false, Reason: "cloud_models_blocked_by_strict_airgap"}
		}
		if effective.ModelSourcePolicy != ModelSourceAny {
			return AdjudicationDecision{Allowed: false, Reason: "cloud_models_disallowed_by_policy"}
		}
		return AdjudicationDecision{Allowed: true, Reason: "cloud_model_allowed"}
	case ModelSourceKindLocal:
		if effective.ModelSourcePolicy == ModelSourcePoolOnly {
			return AdjudicationDecision{Allowed: false, Reason: "local_models_disallowed_by_pool_only_policy"}
		}
		if _, ok := effective.ModelSourcePolicy.Rank(); !ok {
			return AdjudicationDecision{Allowed: false, Reason: "unknown_model_source_policy_fail_closed"}
		}
		return AdjudicationDecision{Allowed: true, Reason: "local_model_allowed"}
	case ModelSourceKindInferencePool:
		if _, ok := effective.ModelSourcePolicy.Rank(); !ok {
			return AdjudicationDecision{Allowed: false, Reason: "unknown_model_source_policy_fail_closed"}
		}
		return AdjudicationDecision{Allowed: true, Reason: "inference_pool_allowed"}
	default:
		return AdjudicationDecision{Allowed: false, Reason: "unknown_model_source_fail_closed"}
	}
}

// EvaluateCapability adjudicates whether capability is enabled under effective.
func EvaluateCapability(effective EffectivePolicy, capability Capability) AdjudicationDecision {
	switch capability {
	case CapabilityExternalApps:
		if !effective.AllowExternalApps {
			return AdjudicationDecision{Allowed: false, Reason: "external_apps_disabled_by_policy"}
		}
		return AdjudicationDecision{Allowed: true, Reason: "external_apps_allowed"}
	case CapabilityExternalChannels:
		if !effective.AllowExternalChannels {
			return AdjudicationDecision{Allowed: false, Reason: "external_channels_disabled_by_policy"}
		}
		return AdjudicationDecision{Allowed: true, Reason: "external_channels_allowed"}
	case CapabilityWebSearch:
		if effective.NetworkMode == NetworkModeStrictAirgap {
			return AdjudicationDecision{Allowed: false, Reason: "web_search_blocked_by_strict_airgap"}
		}
		if !effective.AllowWebSearch {
			return AdjudicationDecision{Allowed: false, Reason: "web_search_disabled_by_policy"}
		}
		return AdjudicationDecision{Allowed: true, Reason: "web_search_allowed"}
	case CapabilityLocalVaultMounts:
		if !effective.AllowLocalVaultMounts {
			return AdjudicationDecision{Allowed: false, Reason: "local_vault_mounts_disabled_by_policy"}
		}
		return AdjudicationDecision{Allowed: true, Reason: "local_vault_mounts_allowed"}
	case CapabilityCloudOverride:
		if effective.NetworkMode == NetworkModeStrictAirgap {
			return AdjudicationDecision{Allowed: false, Reason: "cloud_override_blocked_by_strict_airgap"}
		}
		if effective.PrivacyDisallowCloudOverride {
			return AdjudicationDecision{Allowed: false, Reason: "cloud_override_disallowed_by_policy"}
		}
		return AdjudicationDecision{Allowed: true, Reason: "cloud_override_allowed"}
	default:
		return AdjudicationDecision{Allowed: false, Reason: "unknown_capability_fail_closed"}
	}
}
