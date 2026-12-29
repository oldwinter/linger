package agentruntimestate

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// MCP diagnosis status and failure reason constants.
const (
	McpDiagnosisStatusDegraded = "degraded"
	McpDiagnosisStatusHealthy  = "healthy"

	McpFailureReasonStartFailed        = "start_failed"
	McpFailureReasonTimeout            = "timeout"
	McpFailureReasonCredentialsMissing = "credentials_missing"
	McpFailureReasonPolicyBlocked      = "policy_blocked"
	McpFailureReasonToolsChanged       = "tools_changed"

	DefaultMcpSettingsRoute             = "/settings/services#mcp"
	DefaultMcpToolsChangedSettingsRoute = "/settings/mcp"

	maxMcpDiagnosisServers       = 20
	maxMcpServerIDRunes          = 64
	maxMcpSafeShortServerIDRunes = 23
	maxMcpDisplayNameRunes       = 64
	maxMcpSettingsRouteLen       = 200

	defaultSafeMcpServerID    = "mcp_server"
	defaultSafeMcpDisplayName = "MCP Server"
)

// McpServerDiagnosis describes one unavailable bound MCP server without leaking
// secrets, tokens, or sensitive local filesystem paths.
type McpServerDiagnosis struct {
	ServerID    string `json:"server_id"`
	DisplayName string `json:"display_name"`
	Reason      string `json:"reason"`
	Detail      string `json:"detail,omitempty"`
	Retryable   bool   `json:"retryable"`
}

// McpDiagnosis is a bounded, sanitized MCP availability report carried on a
// Room Run status or terminal failure event.
type McpDiagnosis struct {
	Status        string               `json:"status"`
	Servers       []McpServerDiagnosis `json:"servers,omitempty"`
	Retryable     bool                 `json:"retryable"`
	SettingsRoute string               `json:"settings_route,omitempty"`
	AgentActorID  string               `json:"agent_actor_id,omitempty"`
}

var (
	mcpSafeServerIDRegex    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	mcpSafeDisplayNameRegex = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9 ._()\-]{0,63}$`)
	mcpSecretKeywordRegex   = regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9])(token|api[_-]?key|apikey|secret|password|passwd|authorization|cookie|bearer|basic|credential)(?:$|[^A-Za-z0-9])`)
	mcpSecretPrefixRegex    = regexp.MustCompile(`(?i)\b(?:th_agent_|mcp_ctx_|cli_ctx_|sk-[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{12,})`)
	mcpHighEntropyTokenRe   = regexp.MustCompile(`^[A-Za-z0-9_-]{24,}$`)
)

// CanonicalMcpFailureDetail maps a structured failure reason to a fixed safe
// canonical message. Arbitrary raw error strings, stderr, URLs, credentials,
// and local paths are never forwarded into public diagnosis detail.
func CanonicalMcpFailureDetail(reason string) string {
	switch reason {
	case McpFailureReasonCredentialsMissing:
		return "MCP server requires credentials"
	case McpFailureReasonTimeout:
		return "MCP server timed out while starting"
	case McpFailureReasonPolicyBlocked:
		return "MCP server is blocked by policy"
	case McpFailureReasonToolsChanged:
		return "MCP server tools changed and require approval"
	default:
		return "MCP server failed to start"
	}
}

func hasUnsafeMcpIdentifierContent(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return true
	}
	if strings.ContainsAny(trimmed, `/\:=@?&;"'<>|`) || hasControlChar(trimmed) {
		return true
	}
	if mcpSecretKeywordRegex.MatchString(trimmed) || mcpSecretPrefixRegex.MatchString(trimmed) {
		return true
	}
	for _, part := range strings.Fields(trimmed) {
		if looksLikeOpaqueMcpSecret(part) {
			return true
		}
	}
	return false
}

func looksLikeOpaqueMcpSecret(token string) bool {
	if !mcpHighEntropyTokenRe.MatchString(token) {
		return false
	}
	hasLower, hasUpper, hasDigit := false, false, false
	for _, r := range token {
		switch {
		case r >= 'a' && r <= 'z':
			hasLower = true
		case r >= 'A' && r <= 'Z':
			hasUpper = true
		case r >= '0' && r <= '9':
			hasDigit = true
		}
	}
	return hasDigit && (hasLower || hasUpper)
}

func isRoundTripSafeMcpServerID(candidate string) bool {
	return candidate != "" && len(candidate) <= maxMcpServerIDRunes && SanitizeMcpServerID(candidate) == candidate
}

func truncateMcpASCIIPrefix(base string, maxLen int) string {
	if maxLen < 1 {
		maxLen = 1
	}
	if len(base) <= maxLen {
		return base
	}
	return base[:maxLen]
}

func allocateUniqueMcpServerID(base string, used map[string]struct{}) string {
	if isRoundTripSafeMcpServerID(base) {
		if _, exists := used[base]; !exists {
			used[base] = struct{}{}
			return base
		}
	}
	for n := 2; ; n++ {
		suffix := fmt.Sprintf("_%d", n)
		candidate := truncateMcpASCIIPrefix(base, maxMcpServerIDRunes-len(suffix)) + suffix
		if isRoundTripSafeMcpServerID(candidate) {
			if _, exists := used[candidate]; !exists {
				used[candidate] = struct{}{}
				return candidate
			}
			continue
		}
		if shortPrefixLen := maxMcpSafeShortServerIDRunes - len(suffix); shortPrefixLen >= 1 {
			shortCandidate := truncateMcpASCIIPrefix(base, shortPrefixLen) + suffix
			if isRoundTripSafeMcpServerID(shortCandidate) {
				if _, exists := used[shortCandidate]; !exists {
					used[shortCandidate] = struct{}{}
					return shortCandidate
				}
				continue
			}
		}
		fallbackCandidate := truncateMcpASCIIPrefix(defaultSafeMcpServerID, maxMcpSafeShortServerIDRunes-len(suffix)) + suffix
		if isRoundTripSafeMcpServerID(fallbackCandidate) {
			if _, exists := used[fallbackCandidate]; !exists {
				used[fallbackCandidate] = struct{}{}
				return fallbackCandidate
			}
		}
	}
}

// SanitizeMcpServerID enforces a strict allowlist for MCP server IDs so paths,
// URLs, tokens, or arbitrary prose can never leak into persisted room state.
func SanitizeMcpServerID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if hasUnsafeMcpIdentifierContent(trimmed) || !mcpSafeServerIDRegex.MatchString(trimmed) || utf8.RuneCountInString(trimmed) > maxMcpServerIDRunes {
		return defaultSafeMcpServerID
	}
	return trimmed
}

// SanitizeMcpDisplayName enforces a strict allowlist for MCP server display
// names, falling back to a safe server ID or generic label on unsafe input.
func SanitizeMcpDisplayName(raw, fallbackID string) string {
	trimmed := strings.Join(strings.Fields(strings.TrimSpace(raw)), " ")
	if hasUnsafeMcpIdentifierContent(trimmed) || !mcpSafeDisplayNameRegex.MatchString(trimmed) || utf8.RuneCountInString(trimmed) > maxMcpDisplayNameRunes {
		if safeID := SanitizeMcpServerID(fallbackID); safeID != defaultSafeMcpServerID {
			return safeID
		}
		return defaultSafeMcpDisplayName
	}
	return trimmed
}

// ValidateMcpSettingsRoute accepts only safe tenant-relative settings paths
// with an optional fragment anchor.
func ValidateMcpSettingsRoute(route string) bool {
	if route == "" {
		return true
	}
	if len(route) > maxMcpSettingsRouteLen || hasControlChar(route) {
		return false
	}
	if strings.ContainsAny(route, " \t\r\n\\") || strings.Contains(route, "..") || strings.Contains(route, "://") || strings.HasPrefix(route, "//") {
		return false
	}
	return strings.HasPrefix(route, "/settings/") || route == "/apps" || strings.HasPrefix(route, "/apps/") || strings.HasPrefix(route, "/apps#")
}

// ValidateAndNormalizeMcpDiagnosis enforces bounded structure, enum safety,
// strict identifier allowlists, and closed-template detail text on an MCP
// diagnosis payload.
func ValidateAndNormalizeMcpDiagnosis(input *McpDiagnosis) (*McpDiagnosis, error) {
	if input == nil {
		return nil, nil
	}
	normalized := &McpDiagnosis{
		Status:        input.Status,
		Retryable:     input.Retryable,
		SettingsRoute: strings.TrimSpace(input.SettingsRoute),
		AgentActorID:  strings.TrimSpace(input.AgentActorID),
	}
	if normalized.AgentActorID != "" && (len(normalized.AgentActorID) > 128 || hasControlChar(normalized.AgentActorID)) {
		return nil, ErrInvalid
	}
	if !ValidateMcpSettingsRoute(normalized.SettingsRoute) {
		return nil, ErrInvalid
	}
	switch normalized.Status {
	case McpDiagnosisStatusHealthy:
		if len(input.Servers) != 0 {
			return nil, ErrInvalid
		}
		normalized.Retryable = false
		return normalized, nil
	case McpDiagnosisStatusDegraded:
		if len(input.Servers) == 0 || len(input.Servers) > maxMcpDiagnosisServers {
			return nil, ErrInvalid
		}
		if normalized.SettingsRoute == "" {
			normalized.SettingsRoute = DefaultMcpSettingsRoute
		}
		explicitIDs := make(map[string]struct{}, len(input.Servers))
		usedIDs := make(map[string]struct{}, len(input.Servers))
		servers := make([]McpServerDiagnosis, 0, len(input.Servers))
		anyRetryable := false
		for _, srv := range input.Servers {
			if !validMcpFailureReason(srv.Reason) {
				return nil, ErrInvalid
			}
			if strings.TrimSpace(srv.ServerID) == "" || strings.TrimSpace(srv.DisplayName) == "" {
				return nil, ErrInvalid
			}
			baseID := SanitizeMcpServerID(srv.ServerID)
			displayName := SanitizeMcpDisplayName(srv.DisplayName, baseID)
			if baseID != defaultSafeMcpServerID {
				if _, dup := explicitIDs[baseID]; dup {
					return nil, ErrInvalid
				}
				explicitIDs[baseID] = struct{}{}
			}
			serverID := allocateUniqueMcpServerID(baseID, usedIDs)
			retryable := srv.Retryable && srv.Reason != McpFailureReasonPolicyBlocked && srv.Reason != McpFailureReasonToolsChanged
			if retryable {
				anyRetryable = true
			}
			servers = append(servers, McpServerDiagnosis{
				ServerID:    serverID,
				DisplayName: displayName,
				Reason:      srv.Reason,
				Detail:      CanonicalMcpFailureDetail(srv.Reason),
				Retryable:   retryable,
			})
		}
		normalized.Servers = servers
		normalized.Retryable = normalized.Retryable && anyRetryable
		if strings.TrimSpace(input.SettingsRoute) == "" {
			for _, srv := range servers {
				if srv.Reason == McpFailureReasonToolsChanged {
					normalized.SettingsRoute = DefaultMcpToolsChangedSettingsRoute
					break
				}
			}
		}
		return normalized, nil
	default:
		return nil, ErrInvalid
	}
}

func validMcpFailureReason(reason string) bool {
	switch reason {
	case McpFailureReasonStartFailed, McpFailureReasonTimeout, McpFailureReasonCredentialsMissing, McpFailureReasonPolicyBlocked, McpFailureReasonToolsChanged:
		return true
	default:
		return false
	}
}

// PublicMcpDiagnosisModel converts a validated McpDiagnosis into its public
// OpenAPI schema representation.
func PublicMcpDiagnosisModel(diag *McpDiagnosis) *httpapi.AgentRuntimeMcpDiagnosis {
	if diag == nil {
		return nil
	}
	model := &httpapi.AgentRuntimeMcpDiagnosis{
		Status:    httpapi.AgentRuntimeMcpDiagnosisStatus(diag.Status),
		Retryable: diag.Retryable,
	}
	if diag.SettingsRoute != "" {
		route := diag.SettingsRoute
		model.SettingsRoute = &route
	}
	if diag.AgentActorID != "" {
		actorID := diag.AgentActorID
		model.AgentActorId = &actorID
	}
	if len(diag.Servers) > 0 {
		servers := make([]httpapi.AgentRuntimeMcpServerDiagnosis, 0, len(diag.Servers))
		for _, srv := range diag.Servers {
			item := httpapi.AgentRuntimeMcpServerDiagnosis{
				ServerId:    srv.ServerID,
				DisplayName: srv.DisplayName,
				Reason:      httpapi.AgentRuntimeMcpFailureReason(srv.Reason),
				Retryable:   srv.Retryable,
			}
			if srv.Detail != "" {
				detail := srv.Detail
				item.Detail = &detail
			}
			servers = append(servers, item)
		}
		model.Servers = &servers
	}
	return model
}
