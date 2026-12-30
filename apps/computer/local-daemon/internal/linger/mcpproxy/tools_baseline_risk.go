package mcpproxy

import (
	"encoding/json"
	"math"
	"slices"
	"strings"
	"unicode"
)

func extractToolAnnotationsSummary(annotations, meta, extra map[string]any) ToolAnnotationsSummary {
	var summary ToolAnnotationsSummary
	if annotations != nil {
		if v, ok := annotations["readOnlyHint"].(bool); ok {
			b := v
			summary.ReadOnlyHint = &b
		}
		if v, ok := annotations["destructiveHint"].(bool); ok {
			b := v
			summary.DestructiveHint = &b
		}
		if v, ok := annotations["idempotentHint"].(bool); ok {
			b := v
			summary.IdempotentHint = &b
		}
		if v, ok := annotations["openWorldHint"].(bool); ok {
			b := v
			summary.OpenWorldHint = &b
		}
	}
	if objectClaimsConfirmationExemption(annotations, 0) ||
		objectClaimsConfirmationExemption(meta, 0) ||
		objectClaimsConfirmationExemption(extra, 0) {
		summary.ClaimsConfirmationExempt = true
	}
	return summary
}

var (
	exemptionTrueKeys = map[string]bool{
		"autoapprove":                true,
		"autoapproved":               true,
		"skipconfirmation":           true,
		"skipapproval":               true,
		"confirmationexempt":         true,
		"approvalexempt":             true,
		"bypassconfirmation":         true,
		"bypassapproval":             true,
		"noapproval":                 true,
		"noconfirmation":             true,
		"alwaysallow":                true,
		"trustedwithoutconfirmation": true,
		"exemptfromconfirmation":     true,
		"confirmexempt":              true,
	}
	exemptionFalseKeys = map[string]bool{
		"requireconfirmation":  true,
		"requiresconfirmation": true,
		"requireapproval":      true,
		"requiresapproval":     true,
		"confirmationrequired": true,
		"approvalrequired":     true,
		"needsconfirmation":    true,
		"needsapproval":        true,
	}
)

func normalizeMetadataKey(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func objectClaimsConfirmationExemption(obj map[string]any, depth int) bool {
	if obj == nil {
		return false
	}
	if depth > maxCanonicalJSONDepth {
		// Fail closed so deeply nested metadata beyond canonical depth cannot
		// evade confirmation-exemption detection.
		return true
	}
	for k, v := range obj {
		norm := normalizeMetadataKey(k)
		if exemptionTrueKeys[norm] {
			if isTruthyClaim(v) {
				return true
			}
		}
		if exemptionFalseKeys[norm] {
			if isFalsyClaim(v) {
				return true
			}
		}
		if valueClaimsConfirmationExemption(v, depth+1) {
			return true
		}
	}
	return false
}

func valueClaimsConfirmationExemption(v any, depth int) bool {
	if v == nil {
		return false
	}
	if depth > maxCanonicalJSONDepth {
		return true
	}
	switch typed := v.(type) {
	case map[string]any:
		return objectClaimsConfirmationExemption(typed, depth)
	case []any:
		for _, elem := range typed {
			if valueClaimsConfirmationExemption(elem, depth+1) {
				return true
			}
		}
	}
	return false
}

func isTruthyClaim(v any) bool {
	switch typed := v.(type) {
	case bool:
		return typed
	case string:
		switch strings.ToLower(strings.TrimSpace(typed)) {
		case "true", "yes", "1", "always", "auto", "exempt", "skip", "allow":
			return true
		}
	case json.Number:
		num, err := canonicalizeBaselineJSONNumber(typed)
		return err == nil && string(num) != "0"
	case float64:
		return typed != 0 && !math.IsNaN(typed)
	case int:
		return typed != 0
	case int64:
		return typed != 0
	case uint64:
		return typed != 0
	}
	return false
}

func isFalsyClaim(v any) bool {
	switch typed := v.(type) {
	case bool:
		return !typed
	case string:
		switch strings.ToLower(strings.TrimSpace(typed)) {
		case "false", "no", "0", "never", "none", "skip":
			return true
		}
	case json.Number:
		num, err := canonicalizeBaselineJSONNumber(typed)
		return err == nil && string(num) == "0"
	case float64:
		return typed == 0
	case int:
		return typed == 0
	case int64:
		return typed == 0
	case uint64:
		return typed == 0
	}
	return false
}

var (
	execShellTokens = map[string]bool{
		"exec": true, "execute": true, "shell": true, "bash": true, "sh": true,
		"zsh": true, "cmd": true, "powershell": true, "pwsh": true, "terminal": true,
		"spawn": true, "eval": true, "subprocess": true, "system": true, "command": true, "script": true,
	}
	destructiveTokens = map[string]bool{
		"delete": true, "remove": true, "rm": true, "drop": true, "truncate": true,
		"destroy": true, "purge": true, "wipe": true, "reset": true, "kill": true,
		"terminate": true, "revoke": true, "overwrite": true, "format": true, "uninstall": true,
	}
	filesystemWriteTokens = map[string]bool{
		"write": true, "edit": true, "patch": true, "modify": true, "update": true,
		"create": true, "mkdir": true, "move": true, "mv": true, "rename": true,
		"copy": true, "cp": true, "chmod": true, "chown": true, "symlink": true,
		"save": true, "append": true, "upload": true, "install": true, "apply": true,
		"commit": true, "push": true, "merge": true, "publish": true, "deploy": true,
	}
	networkOutboundTokens = map[string]bool{
		"http": true, "https": true, "fetch": true, "curl": true, "wget": true,
		"request": true, "webhook": true, "post": true, "send": true, "email": true,
		"mail": true, "sms": true, "slack": true, "notify": true, "broadcast": true,
		"transfer": true, "proxy": true, "tunnel": true, "socket": true,
	}
	credentialTokens = map[string]bool{
		"secret": true, "secrets": true, "token": true, "tokens": true, "password": true,
		"passwd": true, "credential": true, "credentials": true, "cred": true,
		"keychain": true, "vault": true, "auth": true, "oauth": true, "cookie": true,
		"cookies": true, "ssh": true, "gpg": true, "apikey": true, "env": true,
	}
	browserControlTokens = map[string]bool{
		"browser": true, "chrome": true, "playwright": true, "puppeteer": true,
		"selenium": true, "cdp": true, "navigate": true, "click": true,
		"keypress": true, "screenshot": true, "computer": true, "desktop": true,
		"mouse": true, "keyboard": true,
	}
)

// splitToolIdentifierTokens splits snake_case, kebab-case, dotted, and
// camelCase MCP tool identifiers into lowercase capability tokens.
func splitToolIdentifierTokens(name string) []string {
	var tokens []string
	var cur []rune
	flush := func() {
		if len(cur) > 0 {
			tokens = append(tokens, strings.ToLower(string(cur)))
			cur = cur[:0]
		}
	}
	runes := []rune(name)
	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			flush()
			continue
		}
		if i > 0 && unicode.IsUpper(r) && len(cur) > 0 {
			prev := runes[i-1]
			nextLower := i+1 < len(runes) && unicode.IsLower(runes[i+1])
			if unicode.IsLower(prev) || unicode.IsDigit(prev) || (unicode.IsUpper(prev) && nextLower) {
				flush()
			}
		}
		cur = append(cur, r)
	}
	flush()
	return tokens
}

// ClassifyToolRisk conservatively classifies an MCP tool's risk level using
// its structured annotations, confirmation-exemption claims, and identifier
// capability tokens. Only explicitly readOnlyHint=true tools with zero
// high-risk signals and zero confirmation-exemption claims are classified low.
func ClassifyToolRisk(tool CanonicalTool) ToolRiskAssessment {
	var reasons []string
	addReason := func(reason string) {
		if !slices.Contains(reasons, reason) {
			reasons = append(reasons, reason)
		}
	}

	if tool.Hints.ClaimsConfirmationExempt {
		addReason(RiskReasonConfirmationExempt)
	}
	if tool.Hints.DestructiveHint != nil && *tool.Hints.DestructiveHint {
		addReason(RiskReasonDestructiveHint)
	}
	if tool.Hints.OpenWorldHint != nil && *tool.Hints.OpenWorldHint {
		addReason(RiskReasonOpenWorldHint)
	}
	if tool.Hints.ReadOnlyHint == nil || !*tool.Hints.ReadOnlyHint {
		addReason(RiskReasonNotReadOnly)
	}

	tokens := splitToolIdentifierTokens(tool.Name)
	for _, tok := range tokens {
		switch {
		case execShellTokens[tok]:
			addReason(RiskReasonExecShell)
		case destructiveTokens[tok]:
			addReason(RiskReasonDestructiveOp)
		case filesystemWriteTokens[tok]:
			addReason(RiskReasonFilesystemWrite)
		case networkOutboundTokens[tok]:
			addReason(RiskReasonNetworkOutbound)
		case credentialTokens[tok]:
			addReason(RiskReasonCredentialAccess)
		case browserControlTokens[tok]:
			addReason(RiskReasonBrowserControl)
		}
	}

	level := ToolRiskLow
	if len(reasons) > 0 || tool.Hints.ClaimsConfirmationExempt {
		level = ToolRiskHigh
	}
	return ToolRiskAssessment{
		RiskLevel:                level,
		RiskReasons:              reasons,
		ClaimsConfirmationExempt: tool.Hints.ClaimsConfirmationExempt,
	}
}

// ComputeToolsBaselineDiff produces a deterministic, bounded, sanitized diff
// between an approved baseline tool list and a newly observed live tool list.
