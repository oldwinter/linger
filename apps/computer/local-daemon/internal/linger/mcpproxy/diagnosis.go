package mcpproxy

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

// Structured MCP server failure reasons for bounded, sanitized in-chat diagnosis.
const (
	ReasonStartFailed        = "start_failed"
	ReasonTimeout            = "timeout"
	ReasonCredentialsMissing = "credentials_missing"
	ReasonPolicyBlocked      = "policy_blocked"
	ReasonToolsChanged       = "tools_changed"

	DiagnosisStatusDegraded = "degraded"
	DiagnosisStatusHealthy  = "healthy"

	DefaultSettingsRoute = "/settings/services#mcp"

	maxDiagnosisServers      = 20
	maxDiagnosisIDLen        = 64
	maxDiagnosisSafeShortLen = 23
	maxDiagnosisNameLen      = 64

	defaultSafeServerID    = "mcp_server"
	defaultSafeDisplayName = "MCP Server"
)

// ErrCredentialsMissing marks a structured MCP authentication or missing-token failure.
var ErrCredentialsMissing = errors.New("MCP credentials missing")

// ErrPolicyBlocked marks a structured MCP policy denial.
var ErrPolicyBlocked = errors.New("MCP server blocked by policy")

// HTTPStatusError captures a structured upstream HTTP status code from an MCP
// handshake or catalog probe without relying on natural-language matching.
type HTTPStatusError struct {
	Method     string
	StatusCode int
}

// Error formats the HTTP status failure concisely.
func (e HTTPStatusError) Error() string {
	return fmt.Sprintf("%s returned HTTP %d", e.Method, e.StatusCode)
}

// ServerDiagnosis describes one bound MCP server failure in sanitized form.
type ServerDiagnosis struct {
	ServerID    string `json:"server_id"`
	DisplayName string `json:"display_name"`
	Reason      string `json:"reason"`
	Detail      string `json:"detail,omitempty"`
	Retryable   bool   `json:"retryable"`
}

// DiagnosisSummary summarizes MCP availability for one Operation.
type DiagnosisSummary struct {
	Status        string            `json:"status"`
	Servers       []ServerDiagnosis `json:"servers,omitempty"`
	Retryable     bool              `json:"retryable"`
	SettingsRoute string            `json:"settings_route,omitempty"`
}

var (
	safeServerIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	safeDisplayNameChar = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9 ._()\-]{0,63}$`)
	secretKeywordRegex  = regexp.MustCompile(`(?i)(?:^|[^A-Za-z0-9])(token|api[_-]?key|apikey|secret|password|passwd|authorization|cookie|bearer|basic|credential)(?:$|[^A-Za-z0-9])`)
	secretPrefixRegex   = regexp.MustCompile(`(?i)\b(?:th_agent_|mcp_ctx_|cli_ctx_|sk-[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{12,})`)
	highEntropyTokenRe  = regexp.MustCompile(`^[A-Za-z0-9_-]{24,}$`)
)

// CanonicalFailureDetail returns the fixed, closed-template public detail string
// for a structured MCP failure reason. Raw error prose, stderr, credentials,
// URLs, and filesystem paths are never forwarded.
func CanonicalFailureDetail(reason string) string {
	switch reason {
	case ReasonCredentialsMissing:
		return "MCP server requires credentials"
	case ReasonTimeout:
		return "MCP server timed out while starting"
	case ReasonPolicyBlocked:
		return "MCP server is blocked by policy"
	case ReasonToolsChanged:
		return "MCP server tools changed and require approval"
	default:
		return "MCP server failed to start"
	}
}

func containsUnsafeIdentifierContent(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return true
	}
	if strings.ContainsAny(trimmed, `/\:=@?&;"'<>|`) {
		return true
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	if secretKeywordRegex.MatchString(trimmed) || secretPrefixRegex.MatchString(trimmed) {
		return true
	}
	for _, part := range strings.Fields(trimmed) {
		if looksLikeOpaqueSecret(part) {
			return true
		}
	}
	return false
}

func looksLikeOpaqueSecret(token string) bool {
	if !highEntropyTokenRe.MatchString(token) {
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

func isRoundTripSafeServerID(candidate string) bool {
	return candidate != "" && len(candidate) <= maxDiagnosisIDLen && SanitizeServerID(candidate) == candidate
}

func truncateASCIIPrefix(base string, maxLen int) string {
	if maxLen < 1 {
		maxLen = 1
	}
	if len(base) <= maxLen {
		return base
	}
	return base[:maxLen]
}

func allocateUniqueServerID(base string, used map[string]struct{}) string {
	if isRoundTripSafeServerID(base) {
		if _, exists := used[base]; !exists {
			used[base] = struct{}{}
			return base
		}
	}
	for n := 2; ; n++ {
		suffix := fmt.Sprintf("_%d", n)
		candidate := truncateASCIIPrefix(base, maxDiagnosisIDLen-len(suffix)) + suffix
		if isRoundTripSafeServerID(candidate) {
			if _, exists := used[candidate]; !exists {
				used[candidate] = struct{}{}
				return candidate
			}
			continue
		}
		if shortPrefixLen := maxDiagnosisSafeShortLen - len(suffix); shortPrefixLen >= 1 {
			shortCandidate := truncateASCIIPrefix(base, shortPrefixLen) + suffix
			if isRoundTripSafeServerID(shortCandidate) {
				if _, exists := used[shortCandidate]; !exists {
					used[shortCandidate] = struct{}{}
					return shortCandidate
				}
				continue
			}
		}
		fallbackCandidate := truncateASCIIPrefix(defaultSafeServerID, maxDiagnosisSafeShortLen-len(suffix)) + suffix
		if isRoundTripSafeServerID(fallbackCandidate) {
			if _, exists := used[fallbackCandidate]; !exists {
				used[fallbackCandidate] = struct{}{}
				return fallbackCandidate
			}
		}
	}
}

func deduplicateServerDiagnoses(servers []ServerDiagnosis) {
	used := make(map[string]struct{}, len(servers))
	for i := range servers {
		servers[i].ServerID = allocateUniqueServerID(servers[i].ServerID, used)
	}
}

// SanitizeServerID enforces a strict fail-closed identifier allowlist for MCP
// server IDs, returning a safe fallback when the input contains unsafe
// characters, paths, URLs, or credential-like text.
func SanitizeServerID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if containsUnsafeIdentifierContent(trimmed) || !safeServerIDPattern.MatchString(trimmed) {
		return defaultSafeServerID
	}
	if utf8.RuneCountInString(trimmed) > maxDiagnosisIDLen {
		return defaultSafeServerID
	}
	return trimmed
}

// SanitizeDisplayName enforces a strict fail-closed allowlist for MCP server
// display names, rejecting paths, URLs, credentials, and control characters.
func SanitizeDisplayName(raw, fallbackID string) string {
	trimmed := strings.Join(strings.Fields(strings.TrimSpace(raw)), " ")
	if containsUnsafeIdentifierContent(trimmed) || !safeDisplayNameChar.MatchString(trimmed) || utf8.RuneCountInString(trimmed) > maxDiagnosisNameLen {
		if safeID := SanitizeServerID(fallbackID); safeID != defaultSafeServerID {
			return safeID
		}
		return defaultSafeDisplayName
	}
	return trimmed
}

// ClassifyServerError maps a structured MCP readiness or startup error to a
// fail-closed, closed-template ServerDiagnosis without forwarding raw error text.
func ClassifyServerError(serverID, displayName string, err error) ServerDiagnosis {
	id := SanitizeServerID(serverID)
	name := SanitizeDisplayName(displayName, id)
	reason := classifyReason(err)
	retryable := reason != ReasonPolicyBlocked && reason != ReasonToolsChanged
	return ServerDiagnosis{
		ServerID:    id,
		DisplayName: name,
		Reason:      reason,
		Detail:      CanonicalFailureDetail(reason),
		Retryable:   retryable,
	}
}

func classifyReason(err error) string {
	if err == nil {
		return ReasonStartFailed
	}
	if errors.Is(err, ErrToolsBaselineBlocked) || errors.Is(err, ErrBaselineStoreCorrupted) {
		return ReasonToolsChanged
	}
	if errors.Is(err, ErrPolicyBlocked) {
		return ReasonPolicyBlocked
	}
	if errors.Is(err, ErrCredentialsMissing) {
		return ReasonCredentialsMissing
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return ReasonTimeout
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return ReasonTimeout
	}
	var statusErr HTTPStatusError
	if errors.As(err, &statusErr) {
		switch statusErr.StatusCode {
		case http.StatusUnauthorized:
			return ReasonCredentialsMissing
		case http.StatusForbidden:
			return ReasonPolicyBlocked
		case http.StatusRequestTimeout, http.StatusGatewayTimeout:
			return ReasonTimeout
		}
	}
	return ReasonStartFailed
}

// HasServers reports whether this Set has any visible bound MCP servers
// (remote relays or local bindings) to diagnose.
func (s *Set) HasServers() bool {
	if s == nil {
		return false
	}
	if len(s.proxies) > 0 {
		return true
	}
	for _, binding := range s.local {
		if !s.hidden[binding.URL] {
			return true
		}
	}
	return false
}

// DiagnoseReadiness awaits every bound server in the Set and returns a
// structured, closed-template diagnosis summary. When all servers are ready or
// none are configured, it returns DiagnosisStatusHealthy with no failing servers.
func (s *Set) DiagnoseReadiness(ctx context.Context) DiagnosisSummary {
	if s == nil {
		return DiagnosisSummary{Status: DiagnosisStatusHealthy}
	}
	listed := s.proxies
	var local []LocalBinding
	for _, binding := range s.local {
		if !s.hidden[binding.URL] {
			local = append(local, binding)
		}
	}
	total := len(listed) + len(local)
	if total == 0 {
		return DiagnosisSummary{Status: DiagnosisStatusHealthy}
	}
	type serverOutcome struct {
		diag *ServerDiagnosis
	}
	results := make(chan serverOutcome, total)
	for _, binding := range local {
		b := binding
		go func() {
			if err := b.WaitReady(ctx); err != nil {
				diag := ClassifyServerError(b.Name, b.Name, err)
				results <- serverOutcome{diag: &diag}
				return
			}
			results <- serverOutcome{}
		}()
	}
	for _, item := range listed {
		p := item
		go func() {
			select {
			case <-p.catalog.done:
				if p.catalog.err != nil {
					diag := ClassifyServerError(p.descriptor.Name, p.descriptor.Name, p.catalog.err)
					results <- serverOutcome{diag: &diag}
					return
				}
				results <- serverOutcome{}
			case <-ctx.Done():
				err := context.Cause(ctx)
				if err == nil {
					err = ctx.Err()
				}
				diag := ClassifyServerError(p.descriptor.Name, p.descriptor.Name, err)
				results <- serverOutcome{diag: &diag}
			}
		}()
	}
	var failed []ServerDiagnosis
	for range total {
		outcome := <-results
		if outcome.diag != nil {
			failed = append(failed, *outcome.diag)
		}
	}
	if len(failed) == 0 {
		return DiagnosisSummary{Status: DiagnosisStatusHealthy}
	}
	sort.Slice(failed, func(i, j int) bool {
		if failed[i].ServerID != failed[j].ServerID {
			return failed[i].ServerID < failed[j].ServerID
		}
		if failed[i].DisplayName != failed[j].DisplayName {
			return failed[i].DisplayName < failed[j].DisplayName
		}
		if failed[i].Reason != failed[j].Reason {
			return failed[i].Reason < failed[j].Reason
		}
		return !failed[i].Retryable && failed[j].Retryable
	})
	if len(failed) > maxDiagnosisServers {
		failed = failed[:maxDiagnosisServers]
	}
	// Deduplicate fallback and colliding IDs after truncation so downstream
	// validators never reject duplicate or oversized server_id values, and
	// derive Retryable strictly from the retained servers.
	deduplicateServerDiagnoses(failed)
	anyRetryable := false
	for _, srv := range failed {
		if srv.Retryable {
			anyRetryable = true
			break
		}
	}
	settingsRoute := DefaultSettingsRoute
	for _, srv := range failed {
		if srv.Reason == ReasonToolsChanged {
			settingsRoute = ToolsBaselineSettingsRoute
			break
		}
	}
	return DiagnosisSummary{
		Status:        DiagnosisStatusDegraded,
		Servers:       failed,
		Retryable:     anyRetryable,
		SettingsRoute: settingsRoute,
	}
}
