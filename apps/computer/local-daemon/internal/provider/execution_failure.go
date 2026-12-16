package provider

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const maxFailureDetailRunes = 500

// RuntimeExecutionFailure carries the structured public failure classification
// and an optional redacted, single-line diagnostic detail for Activity display.
type RuntimeExecutionFailure struct {
	Code                     string `json:"code"`
	RuntimeType              string `json:"runtime_type"`
	RuntimeVersion           string `json:"runtime_version,omitempty"`
	Detail                   string `json:"detail,omitempty"`
	QuotaResetsAt            string `json:"quota_resets_at,omitempty"`
	ProfileID                string `json:"profile_id,omitempty"`
	AccountEmail             string `json:"account_email,omitempty"`
	ExecutableOverride       string `json:"executable_override,omitempty"`
	ExecutableOverrideSource string `json:"executable_override_source,omitempty"`
}

// A CLI reports its version as a whole line, and every CLI decorates it
// differently: Codex prints "codex-cli 0.153.4" while Claude prints
// "2.1.275 (Claude Code)". The pattern stays anchored — the captured version
// reaches a public diagnostic, so an unanchored search would let any
// version-shaped token in an arbitrary string through — and instead names both
// decorations it must tolerate. Without the trailing one, every Claude failure
// reached people as a bare "Claude: ..." while Codex kept its version.
var executionVersionPattern = regexp.MustCompile(`^(?:[A-Za-z][A-Za-z0-9-]{0,31} )?v?([0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?)(?: \([A-Za-z0-9][A-Za-z0-9 .-]{0,39}\))?\s*$`)

// ClassifyExecutionFailure derives the public failure code only from
// structured signals: a code the runtime adapter set from a runtime-specific
// signal, then a local execution deadline, else the sanitized diagnostics.
// Error text never decides the code, because its wording belongs to the CLI
// and changes between versions.
func ClassifyExecutionFailure(runtimeType, version, status, failureCode string, diagnostics native.RuntimeFailureDiagnostics) RuntimeExecutionFailure {
	failure := RuntimeExecutionFailure{Code: failureCode, RuntimeType: runtimeType}
	if failure.Code == "" && status == "timeout" {
		failure.Code = "timeout"
	}
	if failure.Code == "" {
		failure.Code = diagnosticFailureCode(diagnostics)
	}
	if match := executionVersionPattern.FindStringSubmatch(version); len(match) == 2 && len(match[1]) <= 80 {
		failure.RuntimeVersion = match[1]
	}
	return failure
}

// preAdmissionDetailTokenPattern restricts pre-admission failure detail tokens
// to safe structured identifiers so arbitrary paths, URLs, or credentials can
// never enter public Room diagnostics.
var preAdmissionDetailTokenPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$`)

// NewPreAdmissionExecutionFailure builds a whitelist-only execution_failed
// record for failures emitted before operation.accepted. Never pass raw
// err.Error() or free-form text here.
func NewPreAdmissionExecutionFailure(runtimeType, version, stage, code, reason string) RuntimeExecutionFailure {
	failure := ClassifyExecutionFailure(runtimeType, version, "failed", "execution_failed", native.RuntimeFailureDiagnostics{})
	failure.Detail = FormatPreAdmissionFailureDetail(stage, code, reason)
	return failure
}

// FormatPreAdmissionFailureDetail formats a safe, whitelist-only structured
// diagnostic detail (`stage=...; code=...; reason=...`) for pre-admission
// failures without embedding raw error messages or local filesystem paths.
func FormatPreAdmissionFailureDetail(stage, code, reason string) string {
	var parts []string
	appendToken := func(key, value string) {
		trimmed := strings.TrimSpace(value)
		if preAdmissionDetailTokenPattern.MatchString(trimmed) {
			parts = append(parts, key+"="+trimmed)
		}
	}
	appendToken("stage", stage)
	appendToken("code", code)
	appendToken("reason", reason)
	if len(parts) == 0 {
		return "stage=operation_admission; code=RUNTIME_EXECUTION_FAILED"
	}
	return truncateFailureDetail(strings.Join(parts, "; "), maxFailureDetailRunes)
}

func diagnosticFailureCode(diagnostics native.RuntimeFailureDiagnostics) string {
	if code := diagnostics.FailureCode(); code != "" {
		return code
	}
	return "execution_failed"
}

var (
	unixHomePathPattern        = regexp.MustCompile(`/(?:Users|home)/[^/\s'"<>)}\]]+/`)
	windowsHomePathPattern     = regexp.MustCompile(`[A-Za-z]:\\Users\\[^\\\s'"<>)}\]]+\\`)
	windowsUNCPathPattern      = regexp.MustCompile(`\\\\[^\\\s'"<>)}\]]+\\[^\s'"<>)}\]]+`)
	windowsAbsolutePathPattern = regexp.MustCompile(`[A-Za-z]:\\[^\s'"<>)}\]]+`)
	unixAbsolutePathPattern    = regexp.MustCompile(`(^|[\s('"={\[,;])/(?:[A-Za-z0-9._-]+/)+[A-Za-z0-9._-]*`)
)

// FormatFailureDetail builds a redacted, single-line diagnostic summary from
// a Runtime failure error and its structured diagnostics, bounded to the wire
// limit. Credentials, OS home prefixes, and non-home absolute paths are
// redacted before normalization.
func FormatFailureDetail(rawError string, diagnostics native.RuntimeFailureDiagnostics) string {
	text := normalizeFailureDetailText(redactAbsolutePaths(redact.Text(rawError)))
	sanitized := diagnostics.Sanitized()
	var parts []string
	if sanitized != nil {
		if sanitized.StatusCode != nil {
			code := strconv.Itoa(*sanitized.StatusCode)
			if !strings.Contains(text, code) {
				parts = append(parts, "HTTP "+code)
			}
		}
		if sanitized.Code != "" && !strings.Contains(text, sanitized.Code) {
			parts = append(parts, sanitized.Code)
		}
		if sanitized.Signal != "" && !strings.Contains(text, sanitized.Signal) {
			parts = append(parts, "signal "+sanitized.Signal)
		}
		if sanitized.ExitCode != nil && *sanitized.ExitCode != 0 {
			exitStatus := fmt.Sprintf("exit status %d", *sanitized.ExitCode)
			exitCode := fmt.Sprintf("exit code %d", *sanitized.ExitCode)
			if !strings.Contains(text, exitStatus) && !strings.Contains(text, exitCode) {
				parts = append(parts, exitCode)
			}
		}
	}
	var detail string
	switch {
	case text != "" && len(parts) > 0:
		detail = text + " (" + strings.Join(parts, ", ") + ")"
	case text != "":
		detail = text
	case len(parts) > 0:
		detail = strings.Join(parts, ", ")
	default:
		return ""
	}
	return truncateFailureDetail(detail, maxFailureDetailRunes)
}

func redactAbsolutePaths(raw string) string {
	redacted := windowsHomePathPattern.ReplaceAllString(
		unixHomePathPattern.ReplaceAllString(raw, "~/"),
		`~\`,
	)
	redacted = windowsUNCPathPattern.ReplaceAllString(redacted, "[redacted-path]")
	redacted = windowsAbsolutePathPattern.ReplaceAllString(redacted, "[redacted-path]")
	redacted = unixAbsolutePathPattern.ReplaceAllString(redacted, "${1}[redacted-path]")
	return redacted
}

func normalizeFailureDetailText(raw string) string {
	var out strings.Builder
	out.Grow(len(raw))
	spacePending := false
	for _, r := range raw {
		if r == '\r' || r == '\n' || r == '\t' || unicode.IsSpace(r) {
			if out.Len() > 0 {
				spacePending = true
			}
			continue
		}
		if r < 0x20 || r == 0x7f {
			continue
		}
		if spacePending {
			out.WriteByte(' ')
			spacePending = false
		}
		out.WriteRune(r)
	}
	return out.String()
}

func truncateFailureDetail(detail string, limit int) string {
	runes := []rune(detail)
	if len(runes) <= limit {
		return detail
	}
	if limit <= 3 {
		return string(runes[:limit])
	}
	return strings.TrimRight(string(runes[:limit-3]), " ") + "..."
}
