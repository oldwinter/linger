package sandbox

import (
	"slices"
	"strings"
)

// NetworkMode classifies the sanitized outbound network posture exposed in a
// read-only SandboxPassport projection.
type NetworkMode string

const (
	// NetworkModeOutboundAllowed indicates standard outbound networking with
	// credential and control-plane Unix socket denies still enforced.
	NetworkModeOutboundAllowed NetworkMode = "outbound_allowed"
	// NetworkModeLoopbackOnly indicates general egress is disabled while local
	// loopback IPC remains permitted.
	NetworkModeLoopbackOnly NetworkMode = "loopback_only"
	// NetworkModeAirgapBlocked indicates Air-Gapped Mode blocks non-loopback
	// egress fail-closed.
	NetworkModeAirgapBlocked NetworkMode = "airgap_blocked"
)

// Passport is a strictly sanitized, read-only summary of OS sandbox capability
// and confinement boundaries suitable for Runner Gateway and Web/CLI display.
// It must never carry raw host paths, usernames, PIDs, or secret material.
type Passport struct {
	Backend             string   `json:"backend"`
	Enforced            bool     `json:"enforced"`
	ReadOnlySweep       bool     `json:"read_only_sweep"`
	NetworkMode         string   `json:"network_mode"`
	WritableScopeLabels []string `json:"writable_scope_labels"`
	DeniedCategories    []string `json:"denied_categories"`
	GitGatewayRepos     []string `json:"git_gateway_repos"`
	DegradedReason      string   `json:"degraded_reason,omitempty"`
}

// DefaultDeniedCategories lists the sanitized symbolic categories blocked by
// StandardPolicy / DefaultSensitivePathsWithEnv plus Desktop bridge isolation.
var DefaultDeniedCategories = []string{
	"ssh_keys",
	"cloud_credentials",
	"gpg_keys",
	"container_credentials",
	"netrc",
	"host_keychain",
	"gateway_secrets",
	"desktop_bridge",
}

// DefaultWritableScopeLabels lists the sanitized symbolic write scopes for an
// active non-sweep operation sandbox.
var DefaultWritableScopeLabels = []string{
	"workspace",
	"operation_temp",
	"runtime_home",
}

// SweepWritableScopeLabels lists the sanitized symbolic write scopes when
// ReadOnlySweep is active.
var SweepWritableScopeLabels = []string{
	"operation_temp",
}

// BuildPassport constructs a sanitized read-only Passport from host OS sandbox
// capabilities, optional policy attributes, airgap status, and allowlisted Git
// gateway repositories (owner/repo). An offline probe without an applied
// policy only establishes backend availability, never enforcement.
func BuildPassport(caps Capabilities, policy *Policy, airgapActive bool, gitGatewayRepos []string) Passport {
	backend := sanitizeBackendName(caps.Backend)
	available := caps.Available && backend != string(BackendNone)
	enforced := available && policy != nil

	readOnlySweep := false
	allowOutbound := true
	if policy != nil {
		readOnlySweep = policy.ReadOnlySweep
		allowOutbound = policy.AllowNetworkOutbound
	}

	networkMode := string(NetworkModeOutboundAllowed)
	switch {
	case airgapActive:
		networkMode = string(NetworkModeAirgapBlocked)
	case !allowOutbound:
		networkMode = string(NetworkModeLoopbackOnly)
	}

	writableLabels := slices.Clone(DefaultWritableScopeLabels)
	if readOnlySweep {
		writableLabels = slices.Clone(SweepWritableScopeLabels)
	}

	degraded := ""
	if !available {
		degraded = SanitizeDegradedReason(caps.DegradedReason)
	} else if !enforced {
		degraded = "enforcement_unverified"
	}

	return SanitizePassport(Passport{
		Backend:             backend,
		Enforced:            enforced,
		ReadOnlySweep:       readOnlySweep,
		NetworkMode:         networkMode,
		WritableScopeLabels: writableLabels,
		DeniedCategories:    slices.Clone(DefaultDeniedCategories),
		GitGatewayRepos:     gitGatewayRepos,
		DegradedReason:      degraded,
	})
}

// SanitizePassport enforces all read-only Passport invariants fail-closed:
//   - Unknown backend names collapse to BackendNone and force Enforced=false.
//   - Labels and categories are validated against strict symbolic token rules
//     (never allowing path separators, drive prefixes, spaces, or host paths).
//   - GitGatewayRepos only accepts canonical owner/repo entries.
func SanitizePassport(p Passport) Passport {
	backend := sanitizeBackendName(Backend(p.Backend))
	enforced := p.Enforced && backend != string(BackendNone)

	networkMode := sanitizeNetworkMode(p.NetworkMode)
	writable := sanitizeSymbolSlice(p.WritableScopeLabels, 16)
	denied := sanitizeSymbolSlice(p.DeniedCategories, 32)
	repos := sanitizeRepoSlice(p.GitGatewayRepos, 32)

	degraded := ""
	if !enforced {
		degraded = SanitizeDegradedReason(p.DegradedReason)
	}

	return Passport{
		Backend:             backend,
		Enforced:            enforced,
		ReadOnlySweep:       p.ReadOnlySweep,
		NetworkMode:         networkMode,
		WritableScopeLabels: writable,
		DeniedCategories:    denied,
		GitGatewayRepos:     repos,
		DegradedReason:      degraded,
	}
}

// SanitizeDegradedReason maps raw host degradation explanations onto a closed
// set of path-free symbolic codes so host paths and raw OS errors never leak.
func SanitizeDegradedReason(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case lower == "enforcement_unverified":
		return "enforcement_unverified"
	case lower == "":
		return "sandbox_unavailable"
	case lower == "nested_sandbox" || strings.Contains(lower, "nested") || strings.Contains(lower, "operation not permitted"):
		return "nested_sandbox"
	case lower == "helper_missing" || strings.Contains(lower, "sandbox-exec") || strings.Contains(lower, "not found") || strings.Contains(lower, "helper"):
		return "helper_missing"
	case lower == "unsupported_kernel" || strings.Contains(lower, "landlock") || strings.Contains(lower, "kernel") || strings.Contains(lower, "abi"):
		return "unsupported_kernel"
	case lower == "unsupported_os" || strings.Contains(lower, "unsupported"):
		return "unsupported_os"
	case lower == "sandbox_unavailable":
		return "sandbox_unavailable"
	default:
		return "sandbox_unavailable"
	}
}

func sanitizeBackendName(raw Backend) string {
	switch raw {
	case BackendSeatbelt, BackendLandlock, BackendBubblewrap, BackendWindowsACLJob, BackendNone:
		return string(raw)
	default:
		return string(BackendNone)
	}
}

func sanitizeNetworkMode(raw string) string {
	switch NetworkMode(strings.TrimSpace(raw)) {
	case NetworkModeOutboundAllowed, NetworkModeLoopbackOnly, NetworkModeAirgapBlocked:
		return strings.TrimSpace(raw)
	default:
		return string(NetworkModeOutboundAllowed)
	}
}

func sanitizeSymbolSlice(items []string, limit int) []string {
	out := make([]string, 0, min(len(items), limit))
	for _, raw := range items {
		token := strings.TrimSpace(raw)
		if !isSafePassportSymbol(token) {
			continue
		}
		if slices.Contains(out, token) {
			continue
		}
		out = append(out, token)
		if len(out) >= limit {
			break
		}
	}
	return out
}

func isSafePassportSymbol(s string) bool {
	if len(s) == 0 || len(s) > 48 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isLower := c >= 'a' && c <= 'z'
		isDigit := c >= '0' && c <= '9'
		if !isLower && !isDigit && c != '_' && c != '-' {
			return false
		}
	}
	return s[0] >= 'a' && s[0] <= 'z'
}

func sanitizeRepoSlice(items []string, limit int) []string {
	out := make([]string, 0, min(len(items), limit))
	for _, raw := range items {
		repo := strings.TrimSpace(raw)
		if !IsValidPassportRepo(repo) {
			continue
		}
		if slices.Contains(out, repo) {
			continue
		}
		out = append(out, repo)
		if len(out) >= limit {
			break
		}
	}
	return out
}

// IsValidPassportRepo validates that s is a canonical "owner/repo" identifier
// with no path traversal, whitespace, wildcards, or control characters.
func IsValidPassportRepo(s string) bool {
	if len(s) < 3 || len(s) > 128 {
		return false
	}
	owner, repo, ok := strings.Cut(s, "/")
	if !ok || strings.Contains(repo, "/") {
		return false
	}
	return isSafeRepoSegment(owner) && isSafeRepoSegment(repo)
}

func isSafeRepoSegment(seg string) bool {
	if len(seg) == 0 || len(seg) > 64 || seg == "." || seg == ".." {
		return false
	}
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '-' && c != '_' && c != '.' {
			return false
		}
	}
	return true
}
