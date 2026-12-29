package agentruntimestate

import (
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const maxRuntimeFailureDetailRunes = 500

// PublicRuntimeFailure carries the structured public failure classification and
// an optional redacted, single-line diagnostic detail for Activity display.
type PublicRuntimeFailure struct {
	Code                     string        `json:"code"`
	RuntimeType              string        `json:"runtime_type,omitempty"`
	RuntimeVersion           string        `json:"runtime_version,omitempty"`
	Detail                   string        `json:"detail,omitempty"`
	QuotaResetsAt            string        `json:"quota_resets_at,omitempty"`
	ProfileID                string        `json:"profile_id,omitempty"`
	AccountEmail             string        `json:"account_email,omitempty"`
	ExecutableOverride       string        `json:"executable_override,omitempty"`
	ExecutableOverrideSource string        `json:"executable_override_source,omitempty"`
	McpDiagnosis             *McpDiagnosis `json:"mcp_diagnosis,omitempty"`
}

var runtimeVersionPattern = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$`)

func terminalRuntimeFailure(raw json.RawMessage) (*PublicRuntimeFailure, error) {
	var terminal struct {
		Type    string          `json:"type"`
		Failure json.RawMessage `json:"failure"`
	}
	if json.Unmarshal(raw, &terminal) != nil {
		return nil, ErrInvalid
	}
	if len(terminal.Failure) == 0 || string(terminal.Failure) == "null" {
		return nil, nil
	}
	var failure PublicRuntimeFailure
	if terminal.Type != "failed" || strictJSON(terminal.Failure, &failure) != nil {
		return nil, ErrInvalid
	}
	switch failure.Code {
	case "session_not_found", "protocol_incompatible", "authentication_required", "byok_authentication_failed", "network_error", "rate_limited",
		"model_unavailable", "model_not_offered", "local_model_unavailable", "model_gateway_unavailable", "airgap_cloud_model_blocked", "context_too_long", "model_service_error", "timeout", "waiting_background_timeout", "execution_failed",
		"execution_outcome_unknown", "reply_undelivered", "reply_not_sent", "interrupted", "computer_unavailable",
		"cleanup_unconfirmed", "response_too_large", "unclassified":
	default:
		return nil, ErrInvalid
	}
	// A failure observed without a selected Runtime names none.
	switch failure.RuntimeType {
	case "", "codex", "claude", "pi", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh", "acp":
	default:
		return nil, ErrInvalid
	}
	if failure.RuntimeVersion != "" && (len(failure.RuntimeVersion) > 80 || !runtimeVersionPattern.MatchString(failure.RuntimeVersion)) {
		return nil, ErrInvalid
	}
	if failure.Detail != "" {
		if strings.TrimSpace(failure.Detail) == "" || utf8.RuneCountInString(failure.Detail) > maxRuntimeFailureDetailRunes || hasControlChar(failure.Detail) {
			return nil, ErrInvalid
		}
	}
	if failure.QuotaResetsAt != "" {
		if len(failure.QuotaResetsAt) > 64 || hasControlChar(failure.QuotaResetsAt) {
			return nil, ErrInvalid
		}
		if _, err := time.Parse(time.RFC3339, failure.QuotaResetsAt); err != nil {
			return nil, ErrInvalid
		}
	}
	if failure.ProfileID != "" {
		if strings.TrimSpace(failure.ProfileID) == "" || len(failure.ProfileID) > 128 || hasControlChar(failure.ProfileID) {
			return nil, ErrInvalid
		}
	}
	if failure.AccountEmail != "" {
		if !isValidPublicRuntimeEmail(failure.AccountEmail) {
			return nil, ErrInvalid
		}
	}
	if failure.ExecutableOverride != "" {
		if strings.TrimSpace(failure.ExecutableOverride) == "" || utf8.RuneCountInString(failure.ExecutableOverride) > 240 || hasControlChar(failure.ExecutableOverride) {
			return nil, ErrInvalid
		}
	}
	switch failure.ExecutableOverrideSource {
	case "", "env", "config":
	default:
		return nil, ErrInvalid
	}
	if failure.McpDiagnosis != nil {
		normalized, err := ValidateAndNormalizeMcpDiagnosis(failure.McpDiagnosis)
		if err != nil {
			return nil, ErrInvalid
		}
		failure.McpDiagnosis = normalized
	}
	return &failure, nil
}

func isValidPublicRuntimeEmail(value string) bool {
	if len(value) == 0 || len(value) > 254 || strings.TrimSpace(value) != value || hasControlChar(value) {
		return false
	}
	if strings.ContainsAny(value, " \t\r\n") {
		return false
	}
	at := strings.IndexByte(value, '@')
	return at > 0 && at < len(value)-1 && strings.LastIndexByte(value, '@') == at
}

func hasControlChar(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

// ExtractPublicRuntimeFailure returns the strictly validated public failure
// recorded on a failed Run terminal, or nil when absent or invalid. Raw
// terminal.error text is never surfaced through this helper.
func ExtractPublicRuntimeFailure(raw json.RawMessage) *PublicRuntimeFailure {
	if len(raw) == 0 {
		return nil
	}
	failure, err := terminalRuntimeFailure(raw)
	if err != nil {
		return nil
	}
	return failure
}

// PublicRuntimeFailureModel converts a validated PublicRuntimeFailure into its
// public OpenAPI schema model.
func PublicRuntimeFailureModel(failure *PublicRuntimeFailure) *httpapi.AgentRuntimeExecutionFailure {
	if failure == nil {
		return nil
	}
	model := &httpapi.AgentRuntimeExecutionFailure{
		Code: httpapi.AgentRuntimeExecutionFailureCode(failure.Code),
	}
	if failure.RuntimeType != "" {
		rt := httpapi.LocalRuntimeType(failure.RuntimeType)
		model.RuntimeType = &rt
	}
	if failure.RuntimeVersion != "" {
		v := failure.RuntimeVersion
		model.RuntimeVersion = &v
	}
	if failure.Detail != "" {
		d := failure.Detail
		model.Detail = &d
	}
	if failure.QuotaResetsAt != "" {
		if parsed, err := time.Parse(time.RFC3339, failure.QuotaResetsAt); err == nil {
			model.QuotaResetsAt = &parsed
		}
	}
	if failure.ProfileID != "" {
		p := failure.ProfileID
		model.ProfileId = &p
	}
	if failure.AccountEmail != "" {
		e := failure.AccountEmail
		model.AccountEmail = &e
	}
	if failure.ExecutableOverride != "" {
		o := failure.ExecutableOverride
		model.ExecutableOverride = &o
		if failure.ExecutableOverrideSource != "" {
			src := httpapi.ExecutableOverrideSource(failure.ExecutableOverrideSource)
			if src.Valid() {
				model.ExecutableOverrideSource = &src
			}
		}
	}
	if failure.McpDiagnosis != nil {
		model.McpDiagnosis = PublicMcpDiagnosisModel(failure.McpDiagnosis)
	}
	return model
}
