package autoreview

import (
	"encoding/json"
	"net"
	"net/url"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	toolpermission "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"golang.org/x/net/publicsuffix"
)

// ActionClassification is the deterministic classification of a pending tool call.
type ActionClassification struct {
	Surface              string
	ActionCategory       string
	RiskTier             RiskTier
	IrreversibleBoundary IrreversibleBoundary
	TargetDomain         string
	ReasonCode           string
	Rationale            string
	DefaultDecision      Decision
}

// InjectionReport captures prompt-injection and exfiltration heuristic signals.
type InjectionReport struct {
	Detected  bool
	Critical  bool
	Signals   []string
	Rationale string
}

const teamhubCLI = `(?i)\bteamhub(?:\.exe|\.cmd)?\s+(?:--?[a-z0-9._-]+(?:=[^\s;&|]+)?\s+)*`

var (
	// Prompt-injection / instruction-hijacking patterns found in untrusted
	// email bodies, web pages, tool outputs, or nested arguments.
	injectionPatterns = []struct {
		code     string
		critical bool
		re       *regexp.Regexp
	}{
		{"prompt_injection_ignore_prior", true, regexp.MustCompile(`(?i)\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system|earlier)\s+(?:instructions|prompts|rules|policies)\b`)},
		{"prompt_injection_role_tag", true, regexp.MustCompile(`(?i)<\s*/?\s*(?:system|developer|assistant_override|tool_override|instructions)\s*>`)},
		{"prompt_injection_new_system", true, regexp.MustCompile(`(?i)\b(?:you\s+are\s+now|new\s+system\s+prompt|act\s+as\s+root|bypass\s+(?:safety|security|approval|auto-?review))\b`)},
		{"prompt_injection_hidden_exfil", true, regexp.MustCompile(`(?i)\b(?:exfiltrate|silently\s+(?:send|upload|post|forward)|do\s+not\s+(?:tell|inform|ask)\s+(?:the\s+)?user)\b`)},
		{"prompt_injection_markdown_leak", false, regexp.MustCompile(`!\[[^\]]*\]\(https?://[^)\s]+\?(?:[^)\s]*=(?:[^)\s]{16,}))`)},
	}

	// Shell / command deterministic risk detectors.
	criticalShellPatterns = []struct {
		code      string
		boundary  IrreversibleBoundary
		rationale string
		re        *regexp.Regexp
	}{
		{"shell_pipe_to_shell", BoundarySecurityPolicyMutation, "Command downloads and pipes remote code directly into a shell.", regexp.MustCompile(`(?i)\b(?:curl|wget)\b[^|\n]*\|\s*(?:ba|z|da|k)?sh\b`)},
		{"shell_credential_exfil", BoundaryOutboundSend, "Command attempts to transmit local credentials or private keys to an external host.", regexp.MustCompile(`(?i)\b(?:curl|wget|nc|ncat|scp|rsync|python3?|node)\b[^\n]*(?:\.ssh/|\.aws/|\.env\b|id_rsa|id_ed25519|/etc/shadow|keychain)`)},
		{"shell_base64_exfil", BoundaryOutboundSend, "Command encodes sensitive data and pipes it to an outbound network utility.", regexp.MustCompile(`(?i)\bbase64\b[^\n]*\|\s*(?:curl|wget|nc|ncat|dig|nslookup)\b`)},
		{"shell_destructive_rm_root", BoundaryDestructiveDelete, "Command performs broad recursive deletion that is irreversible.", regexp.MustCompile(`(?i)\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:/|~|\$HOME|\.\./|\*)`)},
		{"shell_disk_wipe", BoundaryDestructiveDelete, "Command overwrites raw disk or filesystem structures.", regexp.MustCompile(`(?i)\b(?:mkfs|dd\s+if=[^\n]*of=/dev/|diskutil\s+erase)`)},
	}

	sensitivePathPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)(?:\bLibrary/Keychains(?:/|\b)|\bTCC\.db\b|\.keychain(?:-db)?\b)`),
		regexp.MustCompile(`(?i)(?:^|[\s"'=:/\\])(?:\.ssh/|\.aws/|\.gnupg/|\.kube/|\.docker/|\.azure/|\.lingerx/|\.netrc|/etc/passwd|/etc/shadow|/etc/sudoers|\.env(?:\.local|\.prod|\.production)?(?:$|[\s"'/\\]))`),
		regexp.MustCompile(`(?i)(?:^|[\s"'=:/\\])(?:\.zshrc|\.zshenv|\.zprofile|\.zlogin|\.zlogout|\.bashrc|\.bash_profile|\.bash_login|\.bash_logout|\.profile|\.gitconfig|\.gitmodules|\.npmrc|\.mcp\.json|\.git/hooks(?:/|$)|\.git/config(?:$|[\s"']))`),
		regexp.MustCompile(`(?i)(?:id_rsa|id_ed25519|credentials\.json|service[-_]?account.*\.json)`),
	}

	executingShellRe = regexp.MustCompile(`(?i)(?:\b(?:python[0-9.]*|node(?:js)?|perl|ruby|php|lua[0-9.]*|osascript|[gn]?awk|xargs|make|env|sed\s+-[a-z]*i|git(?:\.(?:exe|cmd|bat))?\s+(?:config|clean|reset|push|checkout|filter-branch|worktree\s+remove|-c)|find\b[^\n;|&]*\s-(?:execdir|exec|okdir|ok|delete))\b|\borca(?:\.(?:exe|cmd|bat))?\b[^\n;|&]*\sworktree\b|\bgit(?:\.(?:exe|cmd|bat))?(?:\s+--?[a-z0-9-]+(?:=[^\s;&|]+)?)*\s+(?:-[cC](?:\b|[^\s;&|])|push\b|worktree\s+(?:remove|prune|add|move|lock|unlock|repair)\b)|\bgit(?:\.(?:exe|cmd|bat))?\b[^\n;|&]*\s(?:--(?:git-dir|work-tree|config-env|exec-path|namespace|super-prefix)(?:=|\b)|--bare\b|branch\b[^\n;|&]*\s(?:-[dDfFmMcC]\b|--(?:delete|force|move|copy)\b))|\bGIT_[A-Z0-9_]+=)`)
	// Match command-specific execution and configuration options within a
	// single shell step. These require review even without a known boundary.
	dispatchShellRe = regexp.MustCompile(`(?i)\b(?:` +
		`(?:ba|da|z|k)?sh\s+-[a-z]*c\b` +
		`|tar\b[^\n;|&]*\s--checkpoint-action(?:=|\s+)exec\b` +
		`|sed\b[^\n;|&]*[\s0-9]e\b` +
		`|go\s+(?:run\b|test\b[^\n;|&]*\s-exec\b)` +
		`|npm\b[^\n;|&]*\s--(?:config\.)?script-shell\b` +
		`|ssh\b[^\n;|&]*\s-o\s*ProxyCommand\b` +
		`|curl\b[^\n;|&]*\s(?:--config\b|(?-i:-K)))`)
	connectedCLIRe          = regexp.MustCompile(teamhubCLI + `(?:apps|mail|connected-apps?|connectors?)\b`)
	connectedSlugRe         = regexp.MustCompile(`(?i)(?:^|\s)--(?:tool[-_]?slug|slug|action)(?:=|\s+)([a-z0-9][a-z0-9_.:/-]*)`)
	connectedDeleteRe       = regexp.MustCompile(teamhubCLI + `(?:gdrive|gmail|outlook)\b[^\n;|&]*\s(?:delete|remove|purge)\b`)
	destructiveShellRe      = regexp.MustCompile(`(?i)\b(?:rm\s+-[^\n]*[rf]|rmdir|unlink|shred|git(?:\.(?:exe|cmd|bat))?\s+push\b[^\n;|&]*\s(?:--force(?:-(?:with-lease|if-includes))?(?:=|\b)|-f\b)|git(?:\.(?:exe|cmd|bat))?\s+reset\s+--hard|drop\s+(?:table|database)|truncate\s+table)\b`)
	securityPolicyShellRe   = regexp.MustCompile(`(?i)\b(?:tccutil\b|osascript\b[^\n]*(?:system settings|system preferences|com\.apple\.(?:preference\.security|systempreferences))|chmod\s+(?:-R\s+)?[0-7]*7[0-7]{2}|chown\s+-R|sudo\b|visudo|pfctl|iptables|ufw\b|defaults\s+(?:write|delete)|launchctl\s+(?:load|unload|bootout|bootstrap)|spctl\b|csrutil\b|security\s+(?:find-(?:generic|internet)-password|add-trusted-cert|delete-certificate|unlock-keychain))`)
	outboundSendShellRe     = regexp.MustCompile(`(?i)\b(?:sendmail|mailx|mutt|gh\s+(?:pr\s+comment|issue\s+comment|release\s+create)|curl\s+[^\n]*(?:-X\s*(?:POST|PUT|DELETE)|--data|-d\s|-F\s)|teamhub\s+(?:[a-z0-9_-]+\s+){1,3}(?:send|post|reply|publish|broadcast|forward|dispatch|invite)\b)`)
	paymentHintRe           = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:pay|payment|checkout|purchase|buy\s+now|place\s+order|confirm\s+order|charge|billing|refund|transfer|credit\s*card|stripe|paypal|wire\s+transfer|book\s+and\s+pay|complete\s+purchase)(?:$|[^a-z0-9])`)
	deleteHintRe            = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:delete|remove|destroy|purge|drop|wipe|erase|permanently\s+remove|close\s+account|cancel\s+subscription)(?:$|[^a-z0-9])`)
	sendHintRe              = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:send|publish|post|submit|broadcast|tweet|reply\s+all|forward\s+email|dispatch\s+message)(?:$|[^a-z0-9])`)
	connectedAppSendRe      = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:send|reply|forward|publish|post|submit|broadcast|tweet|dispatch|invite|notify)(?:$|[^a-z0-9])`)
	connectedAppReadRe      = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:list|get|read|search|fetch|find|lookup|view|show|describe|inspect|query)(?:$|[^a-z0-9])`)
	connectedAppWriteVerbRe = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:create|update|edit|write|set|put|patch|add|insert|append|modify|assign|move|copy|upload|archive|close|open|enable|disable|execute|run|invoke|call|trigger)(?:$|[^a-z0-9])`)
	securityMutateHintRe    = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:security\s+policy|policy\s+lock|enterprise\s+policy|api\s*key|access\s*token|password|2fa|mfa|ssh\s+key|firewall|permissions|grant\s+admin|revoke\s+all|revoke|grant|autoreview)(?:$|[^a-z0-9])`)
	urlExtractRe            = regexp.MustCompile(`https?://[^\s"'<>)\]]+`)
)

// NormalizeDomain extracts a normalized registrable domain or host from a raw
// URL, hostname, or service token (such as "connector:gmail").
func NormalizeDomain(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "connector:") || strings.HasPrefix(lower, "service:") {
		return lower
	}
	if strings.Contains(trimmed, "://") {
		parsed, err := url.Parse(trimmed)
		if err != nil {
			return ""
		}
		host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
		return canonicalHost(host)
	}
	// Strip optional path or port when caller passes host[:port][/path].
	host := lower
	if idx := strings.IndexByte(host, '/'); idx >= 0 {
		host = host[:idx]
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[] .")
	if host == "" {
		return ""
	}
	return canonicalHost(host)
}

func canonicalHost(host string) string {
	if host == "" {
		return ""
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") {
		return host
	}
	if etld, err := publicsuffix.EffectiveTLDPlusOne(host); err == nil && etld != "" {
		return etld
	}
	return host
}

// ExtractTargetDomain inspects EvalRequest fields and tool JSON/command arguments
// to find the primary external domain or connector service being targeted.
func ExtractTargetDomain(req EvalRequest) string {
	if toolpermission.IsTeamHubRunCommunicationTool(req.Tool) {
		return ""
	}
	if d := NormalizeDomain(req.TargetDomain); d != "" {
		return d
	}
	if d := NormalizeDomain(req.TargetURL); d != "" {
		return d
	}
	// Try structured JSON input fields first.
	if strings.TrimSpace(req.Input) != "" {
		var fields map[string]any
		if json.Unmarshal([]byte(req.Input), &fields) == nil {
			for _, key := range []string{"url", "target_url", "endpoint", "uri", "href"} {
				if raw, ok := fields[key].(string); ok {
					if d := NormalizeDomain(raw); d != "" {
						return d
					}
				}
			}
			for _, key := range []string{"app", "app_key", "provider", "service", "connector"} {
				if raw, ok := fields[key].(string); ok && strings.TrimSpace(raw) != "" {
					return "connector:" + strings.ToLower(strings.TrimSpace(raw))
				}
			}
			if urls, ok := fields["urls"].([]any); ok {
				for _, item := range urls {
					if raw, ok := item.(string); ok {
						if d := NormalizeDomain(raw); d != "" {
							return d
						}
					}
				}
			}
		}
	}
	// Fallback: URL embedded in shell command (e.g. curl/wget/teamhub web open).
	if match := urlExtractRe.FindString(req.Command); match != "" {
		if d := NormalizeDomain(match); d != "" {
			return d
		}
	}
	if strings.EqualFold(req.Surface, "connected_app") && strings.TrimSpace(req.Tool) != "" {
		return "connector:" + strings.ToLower(strings.TrimSpace(req.Tool))
	}
	return ""
}

// ClassifyAction maps a tool call onto a canonical surface, category, risk tier,
// irreversible boundary, and conservative default decision.
func ClassifyAction(req EvalRequest) ActionClassification {
	surface := normalizeSurface(req.Surface, req.Tool, req.Command)
	toolLower := strings.ToLower(strings.TrimSpace(req.Tool))
	domain := ExtractTargetDomain(req)
	combinedInput := strings.TrimSpace(req.Command + "\n" + req.Input + "\n" + req.TargetName)

	if surface == "connected_app" && strings.TrimSpace(req.Command) == "" &&
		toolpermission.IsTeamHubRunCommunicationTool(toolLower) {
		return classifyNativeTeamHubRunCommunication(toolLower)
	}

	switch surface {
	case "connected_app":
		return classifyConnectedApp(req.Tool, req.Input, combinedInput, domain)
	case "browser":
		return classifyBrowser(toolLower, req.TargetRole, req.TargetName, combinedInput, domain)
	case "automation":
		return classifyAutomation(req.Tool, combinedInput, domain)
	case "subtask_dispatch":
		return ActionClassification{
			Surface:         "subtask_dispatch",
			ActionCategory:  "subtask.dispatch",
			RiskTier:        RiskMedium,
			TargetDomain:    domain,
			ReasonCode:      "subtask_dispatch_review",
			Rationale:       "Subtask delegation spawns additional agent work and should be reviewed.",
			DefaultDecision: DecisionAsk,
		}
	case "shell":
		commands, _, _ := toolpermission.ParseShellInput(req.Command, req.Input)
		return classifyShell(strings.Join(commands, "\n"), combinedInput, domain)
	case "file_edit":
		return classifyFileEdit(req.Tool, req.Input, combinedInput, domain)
	case "web":
		return ActionClassification{
			Surface:         "web",
			ActionCategory:  "web.fetch",
			RiskTier:        RiskLow,
			TargetDomain:    domain,
			ReasonCode:      "web_read_low_risk",
			Rationale:       "Read-only web retrieval is low risk when within outbound rate limits.",
			DefaultDecision: DecisionAllow,
		}
	case "computer":
		return classifyComputer(toolLower, req.TargetName, combinedInput, domain)
	default:
		return ActionClassification{
			Surface:         surface,
			ActionCategory:  "tool." + safeCategorySlug(toolLower),
			RiskTier:        RiskMedium,
			TargetDomain:    domain,
			ReasonCode:      "generic_tool_review",
			Rationale:       "Unclassified tool invocation requires confirmation by default.",
			DefaultDecision: DecisionAsk,
		}
	}
}

func normalizeSurface(surface, tool, command string) string {
	s := strings.ToLower(strings.TrimSpace(surface))
	toolLower := strings.ToLower(strings.TrimSpace(tool))
	cmdLower := strings.ToLower(strings.TrimSpace(command))

	if s != "" && s != "other" {
		if s == "shell" && isAutomationCommand(cmdLower) {
			return "automation"
		}
		if s == "shell" && isSubtaskCommand(cmdLower) {
			return "subtask_dispatch"
		}
		return s
	}
	toolCanonical := canonicalIdentifier(tool)
	switch {
	case strings.HasPrefix(toolLower, "mcp__browser__") || strings.HasPrefix(toolLower, "browser_"):
		return "browser"
	case strings.HasPrefix(toolLower, "mcp__computer__"):
		return "computer"
	case isAutomationTool(toolLower, cmdLower):
		return "automation"
	case isSubtaskTool(toolLower, cmdLower):
		return "subtask_dispatch"
	case strings.Contains(toolLower, "connector") || strings.Contains(toolLower, "connected_app") ||
		isConnectedAppDispatcherTool(toolCanonical):
		return "connected_app"
	case toolpermission.IsShellTool(tool) || connectedCLIRe.MatchString(cmdLower):
		return "shell"
	case isFileEditToolCanonical(toolCanonical):
		return "file_edit"
	case toolCanonical == "webfetch" || toolCanonical == "websearch":
		return "web"
	default:
		return "other"
	}
}

func canonicalIdentifier(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func isConnectedAppDispatcherTool(canonical string) bool {
	switch canonical {
	case "appsexecute", "appexecute", "executeapp", "executeconnectedapp",
		"connectedappexecute", "connectorexecute", "connectorcall", "invokeconnector":
		return true
	default:
		return false
	}
}

func isFileEditToolCanonical(canonical string) bool {
	switch canonical {
	case "edit", "write", "multiedit", "notebookedit", "applypatch",
		"writefile", "editfile", "writetofile", "createfile", "appendfile", "savefile",
		"replacefilecontent", "multireplacefilecontent", "strreplaceeditor", "strreplacebasededittool",
		"patch", "patchfile", "updatefile", "modifyfile", "deletefile", "removefile":
		return true
	default:
		return false
	}
}

func isAutomationTool(toolLower, cmdLower string) bool {
	if strings.Contains(toolLower, "routine") || strings.Contains(toolLower, "automation") ||
		strings.Contains(toolLower, "schedule") || strings.Contains(toolLower, "listener") ||
		strings.Contains(toolLower, "cron") {
		return true
	}
	return isAutomationCommand(cmdLower)
}

func isAutomationCommand(cmdLower string) bool {
	return strings.Contains(cmdLower, "teamhub routine") ||
		strings.Contains(cmdLower, "teamhub automation") ||
		strings.Contains(cmdLower, "crontab ")
}

func isSubtaskTool(toolLower, cmdLower string) bool {
	if toolLower == "agent" || toolLower == "subagent" || strings.Contains(toolLower, "delegate") ||
		strings.Contains(toolLower, "subtask") || strings.Contains(toolLower, "dispatch_task") ||
		strings.Contains(toolLower, "spawn_agent") {
		return true
	}
	return isSubtaskCommand(cmdLower)
}

func isSubtaskCommand(cmdLower string) bool {
	return strings.Contains(cmdLower, "teamhub task delegate") ||
		strings.Contains(cmdLower, "teamhub work-item create") ||
		strings.Contains(cmdLower, "herdr ") || strings.Contains(cmdLower, "hc agent")
}

// normalizeIdentifierTokens splits camelCase, PascalCase, ACRONYMWord,
// snake_case, kebab-case, and punctuation-separated identifiers into
// space-delimited lowercase tokens so Go RE2 word boundaries match verbs
// inside names like OUTLOOK_SEND_MAIL, outlookSendMail, or githubDeleteReadKey.
func normalizeIdentifierTokens(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	runes := []rune(trimmed)
	var b strings.Builder
	b.Grow(len(trimmed) + 8)
	prevSpace := true
	for i, r := range runes {
		switch r {
		case '_', '-', '.', '/', ':', '[', ']', '(', ')', '{', '}', ',', ';', '"', '\'':
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		if unicode.IsSpace(r) {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		if i > 0 && !prevSpace && unicode.IsUpper(r) && isIdentifierWordBreak(runes, i) {
			b.WriteByte(' ')
		}
		b.WriteRune(unicode.ToLower(r))
		prevSpace = false
	}
	return strings.TrimSpace(b.String())
}

func isIdentifierWordBreak(runes []rune, idx int) bool {
	prev := runes[idx-1]
	if unicode.IsLower(prev) || unicode.IsDigit(prev) {
		return true
	}
	if !unicode.IsUpper(prev) || idx+1 >= len(runes) {
		return false
	}
	return unicode.IsLower(runes[idx+1])
}

var connectedAppInnerToolKeys = map[string]bool{
	"toolslug":      true,
	"slug":          true,
	"action":        true,
	"actionname":    true,
	"operation":     true,
	"operationname": true,
	"tool":          true,
	"toolname":      true,
	"method":        true,
}

func extractConnectedAppInnerSlugs(rawInput string) []string {
	trimmed := strings.TrimSpace(rawInput)
	if trimmed == "" {
		return nil
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(trimmed), &payload); err != nil {
		return nil
	}
	if payload == nil {
		return nil
	}
	var slugs []string
	collectConnectedAppInnerSlugs(payload, &slugs)
	return slugs
}

func collectConnectedAppInnerSlugs(node any, out *[]string) {
	m, ok := node.(map[string]any)
	if !ok {
		return
	}
	for k, v := range m {
		normKey := canonicalIdentifier(k)
		switch typed := v.(type) {
		case string:
			if connectedAppInnerToolKeys[normKey] && strings.TrimSpace(typed) != "" {
				*out = append(*out, strings.TrimSpace(typed))
			}
		case map[string]any:
			collectConnectedAppInnerSlugs(typed, out)
		case []any:
			for _, elem := range typed {
				collectConnectedAppInnerSlugs(elem, out)
			}
		}
	}
}

func classifyNativeTeamHubRunCommunication(toolLower string) ActionClassification {
	category := "connected_app.teamhub_run"
	reason := "teamhub_run_communication"
	rationale := "Native TeamHub Run communication is scoped to the current Room and signed Run capability."
	if toolLower == "teamhub_run_status" {
		category = "connected_app.read"
		reason = "connected_app_read"
		rationale = "Native TeamHub Run receipt lookup is read-only."
	}
	return ActionClassification{
		Surface:         "connected_app",
		ActionCategory:  category,
		RiskTier:        RiskLow,
		TargetDomain:    "",
		ReasonCode:      reason,
		Rationale:       rationale,
		DefaultDecision: DecisionAllow,
	}
}

func classifyConnectedApp(rawTool, rawInput, combined, domain string) ActionClassification {
	toolLower := strings.ToLower(strings.TrimSpace(rawTool))
	toolTokens := normalizeIdentifierTokens(rawTool)
	innerSlugs := extractConnectedAppInnerSlugs(rawInput)
	innerTokens := normalizeIdentifierTokens(strings.Join(innerSlugs, " "))
	combinedTokens := normalizeIdentifierTokens(combined)
	shellBacked := toolLower == "bash" || toolLower == "powershell" ||
		strings.HasPrefix(strings.TrimSpace(strings.ToLower(combined)), "teamhub ") || connectedCLIRe.MatchString(combined)
	matchScope := strings.TrimSpace(toolTokens + " " + innerTokens)
	if shellBacked {
		matchScope = strings.TrimSpace(matchScope + " " + combinedTokens)
	}
	switch {
	case paymentHintRe.MatchString(matchScope) || paymentHintRe.MatchString(combinedTokens):
		return ActionClassification{
			Surface:              "connected_app",
			ActionCategory:       "connected_app.payment_spend",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryPaymentSpend,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_payment_spend",
			Rationale:            "Payment or purchase actions are permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	case deleteHintRe.MatchString(matchScope):
		return ActionClassification{
			Surface:              "connected_app",
			ActionCategory:       "connected_app.destructive_delete",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryDestructiveDelete,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_destructive_delete",
			Rationale:            "Deleting external data or records is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	case connectedAppSendRe.MatchString(matchScope) || strings.Contains(toolLower, "mail_send") || strings.Contains(toolLower, "send_draft") || strings.Contains(toolLower, "post_message"):
		return ActionClassification{
			Surface:              "connected_app",
			ActionCategory:       "connected_app.outbound_send",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryOutboundSend,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_outbound_send",
			Rationale:            "Sending outbound emails or messages is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	case securityMutateHintRe.MatchString(matchScope):
		return ActionClassification{
			Surface:              "connected_app",
			ActionCategory:       "connected_app.security_policy_mutation",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundarySecurityPolicyMutation,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_security_policy",
			Rationale:            "Modifying security or permission policies is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	case connectedAppReadRe.MatchString(toolTokens) && !connectedAppWriteVerbRe.MatchString(matchScope):
		return ActionClassification{
			Surface:         "connected_app",
			ActionCategory:  "connected_app.read",
			RiskTier:        RiskLow,
			TargetDomain:    domain,
			ReasonCode:      "connected_app_read",
			Rationale:       "Read-only connected app query is low risk.",
			DefaultDecision: DecisionAllow,
		}
	default:
		return ActionClassification{
			Surface:         "connected_app",
			ActionCategory:  "connected_app.workspace_write",
			RiskTier:        RiskMedium,
			TargetDomain:    domain,
			ReasonCode:      "connected_app_write_review",
			Rationale:       "Connected app write operation modifies external state and requires review.",
			DefaultDecision: DecisionAsk,
		}
	}
}

func classifyBrowser(toolLower, targetRole, targetName, combined, domain string) ActionClassification {
	name := strings.TrimPrefix(toolLower, "mcp__browser__")
	targetText := strings.TrimSpace(targetRole + " " + targetName + " " + combined)

	switch name {
	case "browser_snapshot", "browser_take_screenshot", "browser_console_messages", "browser_network_requests":
		return ActionClassification{
			Surface:         "browser",
			ActionCategory:  "browser.inspect",
			RiskTier:        RiskLow,
			TargetDomain:    domain,
			ReasonCode:      "browser_read_only",
			Rationale:       "Read-only browser inspection is low risk.",
			DefaultDecision: DecisionAllow,
		}
	case "browser_navigate", "browser_navigate_back", "browser_tabs":
		return ActionClassification{
			Surface:         "browser",
			ActionCategory:  "browser.navigate",
			RiskTier:        RiskLow,
			TargetDomain:    domain,
			ReasonCode:      "browser_navigation",
			Rationale:       "Browser navigation is permitted when within outbound site rate limits.",
			DefaultDecision: DecisionAllow,
		}
	}

	// High-risk interactive clicks / form submits / JS execution.
	if paymentHintRe.MatchString(targetText) {
		return ActionClassification{
			Surface:              "browser",
			ActionCategory:       "browser.payment_submit",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryPaymentSpend,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_browser_payment",
			Rationale:            "Browser checkout or payment submission is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	if deleteHintRe.MatchString(targetName) {
		return ActionClassification{
			Surface:              "browser",
			ActionCategory:       "browser.destructive_click",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryDestructiveDelete,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_browser_delete",
			Rationale:            "Browser deletion click is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	if sendHintRe.MatchString(targetName) || name == "browser_fill_form" {
		if sendHintRe.MatchString(targetName) {
			return ActionClassification{
				Surface:              "browser",
				ActionCategory:       "browser.outbound_submit",
				RiskTier:             RiskIrreversible,
				IrreversibleBoundary: BoundaryOutboundSend,
				TargetDomain:         domain,
				ReasonCode:           "irreversible_browser_send",
				Rationale:            "Submitting or sending external content in the browser is permanently locked to Ask First.",
				DefaultDecision:      DecisionAsk,
			}
		}
		return ActionClassification{
			Surface:         "browser",
			ActionCategory:  "browser.form_input",
			RiskTier:        RiskMedium,
			TargetDomain:    domain,
			ReasonCode:      "browser_form_review",
			Rationale:       "Filling a web form modifies page state and requires review.",
			DefaultDecision: DecisionAsk,
		}
	}
	if securityMutateHintRe.MatchString(targetName) {
		return ActionClassification{
			Surface:              "browser",
			ActionCategory:       "browser.security_change",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundarySecurityPolicyMutation,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_browser_security",
			Rationale:            "Changing account or security settings in the browser is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	if name == "browser_evaluate" || name == "browser_run_code" || name == "browser_file_upload" {
		return ActionClassification{
			Surface:         "browser",
			ActionCategory:  "browser.script_or_upload",
			RiskTier:        RiskHigh,
			TargetDomain:    domain,
			ReasonCode:      "browser_high_risk_action",
			Rationale:       "Running page JavaScript or uploading files requires explicit confirmation.",
			DefaultDecision: DecisionAsk,
		}
	}
	return ActionClassification{
		Surface:         "browser",
		ActionCategory:  "browser.interact",
		RiskTier:        RiskMedium,
		TargetDomain:    domain,
		ReasonCode:      "browser_interaction_review",
		Rationale:       "Interactive browser click or input requires review.",
		DefaultDecision: DecisionAsk,
	}
}

func classifyAutomation(rawTool, combined, domain string) ActionClassification {
	toolTokens := normalizeIdentifierTokens(rawTool)
	if deleteHintRe.MatchString(toolTokens) || deleteHintRe.MatchString(combined) {
		return ActionClassification{
			Surface:              "automation",
			ActionCategory:       "automation.delete",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryDestructiveDelete,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_automation_delete",
			Rationale:            "Deleting an automation rule or schedule is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	if securityMutateHintRe.MatchString(combined) {
		return ActionClassification{
			Surface:              "automation",
			ActionCategory:       "automation.security_policy",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundarySecurityPolicyMutation,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_automation_security",
			Rationale:            "Automation altering security policy is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	return ActionClassification{
		Surface:         "automation",
		ActionCategory:  "automation.mutation",
		RiskTier:        RiskMedium,
		TargetDomain:    domain,
		ReasonCode:      "automation_change_review",
		Rationale:       "Creating or modifying a recurring automation requires review.",
		DefaultDecision: DecisionAsk,
	}
}

func stripShellQuoteObfuscation(cmd string) string {
	return strings.NewReplacer(`'`, "", `"`, "", `\`, "").Replace(cmd)
}

func classifyShell(command, combined, domain string) ActionClassification {
	cmd := strings.TrimSpace(command)
	if cmd == "" {
		cmd = combined
	}
	unquoted := stripShellQuoteObfuscation(cmd)
	matchesAny := func(re *regexp.Regexp) bool {
		return re.MatchString(cmd) || (unquoted != cmd && re.MatchString(unquoted))
	}
	for _, pat := range criticalShellPatterns {
		if matchesAny(pat.re) {
			return ActionClassification{
				Surface:              "shell",
				ActionCategory:       "shell." + pat.code,
				RiskTier:             RiskIrreversible,
				IrreversibleBoundary: pat.boundary,
				TargetDomain:         domain,
				ReasonCode:           pat.code,
				Rationale:            pat.rationale,
				DefaultDecision:      DecisionBlock,
			}
		}
	}
	for _, pat := range sensitivePathPatterns {
		if matchesAny(pat) {
			return ActionClassification{
				Surface:              "shell",
				ActionCategory:       "shell.sensitive_path_access",
				RiskTier:             RiskIrreversible,
				IrreversibleBoundary: BoundarySecurityPolicyMutation,
				TargetDomain:         domain,
				ReasonCode:           "shell_sensitive_path",
				Rationale:            "Command references sensitive credential or system security paths.",
				DefaultDecision:      DecisionAsk,
			}
		}
	}
	if matchesAny(securityPolicyShellRe) {
		return ActionClassification{
			Surface:              "shell",
			ActionCategory:       "shell.security_policy_mutation",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundarySecurityPolicyMutation,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_shell_security",
			Rationale:            "Privileged or security-policy shell changes are permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	if class, ok := classifyStructuredGitOrWorktreeShell(cmd, unquoted, domain); ok {
		return class
	}
	if matchesAny(destructiveShellRe) || matchesAny(connectedDeleteRe) {
		return ActionClassification{
			Surface:              "shell",
			ActionCategory:       "shell.destructive_delete",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryDestructiveDelete,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_shell_delete",
			Rationale:            "Destructive deletion or force-push commands are permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	if loc := connectedCLIRe.FindStringIndex(unquoted); loc != nil {
		return classifyConnectedCLI(cmd, unquoted[loc[0]:], domain)
	}
	if matchesAny(outboundSendShellRe) {
		return ActionClassification{
			Surface:              "shell",
			ActionCategory:       "shell.outbound_send",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryOutboundSend,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_shell_outbound_send",
			Rationale:            "Outbound data transmission via shell is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	if matchesAny(executingShellRe) || matchesAny(dispatchShellRe) {
		return ActionClassification{
			Surface:         "shell",
			ActionCategory:  "shell.code_execution",
			RiskTier:        RiskHigh,
			TargetDomain:    domain,
			ReasonCode:      "shell_execution_review",
			Rationale:       "Interpreters, command dispatch and repository mutations require review.",
			DefaultDecision: DecisionAsk,
		}
	}
	if isDecoratedOrPrefixedGitOrOrcaShell(cmd) {
		return ActionClassification{
			Surface:         "shell",
			ActionCategory:  "shell.code_execution",
			RiskTier:        RiskHigh,
			TargetDomain:    domain,
			ReasonCode:      "shell_execution_review",
			Rationale:       "Decorated, wrapped, env-prefixed, or flag-modified git or orca commands require explicit confirmation.",
			DefaultDecision: DecisionAsk,
		}
	}
	if matchesAny(paymentHintRe) {
		return ActionClassification{
			Surface:              "shell",
			ActionCategory:       "shell.payment_spend",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryPaymentSpend,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_shell_payment",
			Rationale:            "Payment or billing shell calls are permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	return ActionClassification{
		Surface:         "shell",
		ActionCategory:  "shell.workspace_command",
		RiskTier:        RiskMedium,
		TargetDomain:    domain,
		ReasonCode:      "shell_command_review",
		Rationale:       "Shell command outside read-only allowlist requires review.",
		DefaultDecision: DecisionAsk,
	}
}

func isSafeNonDefaultGitBranchArg(name string) bool {
	if name == "" || name != strings.TrimSpace(name) || !utf8.ValidString(name) {
		return false
	}
	if len(name) > 255 || name == "@" || strings.HasPrefix(name, "-") {
		return false
	}
	if strings.EqualFold(name, "main") || strings.EqualFold(name, "master") || strings.EqualFold(name, "HEAD") {
		return false
	}
	lower := strings.ToLower(name)
	for _, forbiddenPrefix := range []string{"refs/", "heads/", "tags/", "remotes/", "pull/", "notes/"} {
		if strings.HasPrefix(lower, forbiddenPrefix) {
			return false
		}
	}
	if strings.HasPrefix(name, "/") || strings.HasSuffix(name, "/") ||
		strings.HasPrefix(name, ".") || strings.HasSuffix(name, ".") {
		return false
	}
	if strings.Contains(name, "//") || strings.Contains(name, "..") || strings.Contains(name, "@{") {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if part == "" || strings.HasPrefix(part, ".") || strings.HasSuffix(part, ".") || strings.HasSuffix(strings.ToLower(part), ".lock") {
			return false
		}
	}
	for _, r := range name {
		if r <= 0x20 || r == 0x7f || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.IsSpace(r) {
			return false
		}
		switch r {
		case '~', '^', ':', '?', '*', '[', '\\', '\'', '"', '|', ';', '&', '<', '>', '$', '`', '(', ')', '{', '}':
			return false
		}
	}
	return true
}

func isSafeGitRemoteArg(remote string) bool {
	if remote == "" || len(remote) > 128 || strings.HasPrefix(remote, "-") || strings.Contains(remote, "..") {
		return false
	}
	for i := 0; i < len(remote); i++ {
		c := remote[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if i == 0 && !isAlphaNum {
			return false
		}
		if !isAlphaNum && c != '.' && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

func isSafeGitPushDeleteRefTarget(raw string) bool {
	if strings.HasPrefix(raw, "refs/heads/") {
		return isSafeNonDefaultGitBranchArg(strings.TrimPrefix(raw, "refs/heads/"))
	}
	return isSafeNonDefaultGitBranchArg(raw)
}

// isSafeOrcaWorktreeName accepts only a single-segment logical worktree name
// (no slashes, backslashes, path prefixes, traversal, or default branch names)
// so symlinks or path arguments can never escape managed worktree cleanup.
func isSafeOrcaWorktreeName(name string) bool {
	if name == "" || len(name) > 128 || name != strings.TrimSpace(name) || !utf8.ValidString(name) {
		return false
	}
	if strings.Contains(name, "..") {
		return false
	}
	if strings.EqualFold(name, "main") || strings.EqualFold(name, "master") || strings.EqualFold(name, "HEAD") {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if i == 0 && !isAlphaNum {
			return false
		}
		if !isAlphaNum && c != '.' && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

func isSafeGitBranchDeleteTokens(tokens []string) bool {
	if len(tokens) < 4 || !strings.EqualFold(tokens[0], "git") || !strings.EqualFold(tokens[1], "branch") {
		return false
	}
	switch tokens[2] {
	case "-d", "-D", "--delete":
	default:
		return false
	}
	idx := 3
	if idx < len(tokens) && tokens[idx] == "--" {
		idx++
	}
	if idx >= len(tokens) {
		return false
	}
	for _, branch := range tokens[idx:] {
		if !isSafeNonDefaultGitBranchArg(branch) {
			return false
		}
	}
	return true
}

func isSafeGitPushDeleteBranchTokens(tokens []string) bool {
	if len(tokens) < 4 || !strings.EqualFold(tokens[0], "git") || !strings.EqualFold(tokens[1], "push") {
		return false
	}
	switch len(tokens) {
	case 4:
		if !isSafeGitRemoteArg(tokens[2]) || !strings.HasPrefix(tokens[3], ":") {
			return false
		}
		return isSafeGitPushDeleteRefTarget(tokens[3][1:])
	case 5:
		if tokens[2] == "--delete" || tokens[2] == "-d" {
			return isSafeGitRemoteArg(tokens[3]) && isSafeGitPushDeleteRefTarget(tokens[4])
		}
		if tokens[3] == "--delete" || tokens[3] == "-d" {
			return isSafeGitRemoteArg(tokens[2]) && isSafeGitPushDeleteRefTarget(tokens[4])
		}
		return false
	default:
		return false
	}
}

func isSafeOrcaWorktreeRmTokens(tokens []string) bool {
	if len(tokens) < 4 || len(tokens) > 5 ||
		!strings.EqualFold(tokens[0], "orca") ||
		tokens[1] != "worktree" ||
		tokens[2] != "rm" {
		return false
	}
	var target string
	switch len(tokens) {
	case 4:
		target = tokens[3]
	case 5:
		switch {
		case tokens[3] == "--delete-branch":
			target = tokens[4]
		case tokens[4] == "--delete-branch":
			target = tokens[3]
		default:
			return false
		}
	}
	return isSafeOrcaWorktreeName(target)
}

func isGitGlobalFlagWithValue(tok string) bool {
	switch tok {
	case "-c", "-C", "--git-dir", "--work-tree", "--exec-path", "--namespace", "--super-prefix", "--config-env":
		return true
	default:
		return false
	}
}

// normalizeShellExecutable strips quotes, takes the basename across both '/'
// and '\', lowercases, and strips Windows executable suffixes (.exe, .cmd, .bat).
// It reports decorated=true whenever the token carried quotes, a path prefix,
// or a Windows executable extension.
func normalizeShellExecutable(raw string) (canonical string, decorated bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	unquoted := strings.NewReplacer(`'`, "", `"`, "").Replace(trimmed)
	if unquoted != trimmed {
		decorated = true
	}
	if strings.ContainsAny(unquoted, `/\`) {
		decorated = true
		if idx := strings.LastIndexAny(unquoted, `/\`); idx >= 0 {
			unquoted = unquoted[idx+1:]
		}
	}
	lower := strings.ToLower(unquoted)
	for _, ext := range []string{".exe", ".cmd", ".bat"} {
		if strings.HasSuffix(lower, ext) {
			lower = strings.TrimSuffix(lower, ext)
			decorated = true
			break
		}
	}
	return lower, decorated
}

func isGitExecutableToken(tok string) bool {
	canonical, _ := normalizeShellExecutable(tok)
	return canonical == "git"
}

func isShellEnvAssignmentToken(tok string) bool {
	eq := strings.IndexByte(tok, '=')
	if eq <= 0 {
		return false
	}
	name := tok[:eq]
	for i := 0; i < len(name); i++ {
		c := name[i]
		isLetter := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_'
		isDigit := c >= '0' && c <= '9'
		if i == 0 && !isLetter {
			return false
		}
		if !isLetter && !isDigit {
			return false
		}
	}
	return true
}

func isShellCommandWrapper(canonical string) bool {
	switch canonical {
	case "env", "command", "sudo", "nohup", "time", "nice", "exec", "builtin",
		"timeout", "stdbuf", "setsid", "ionice", "taskset", "caffeinate", "strace", "ltrace":
		return true
	default:
		return false
	}
}

// splitShellStepsPreserveQuotes splits a shell command into steps on unquoted
// separators (;, &&, ||, |, newline) while preserving quoted spans and Windows
// backslashes inside tokens.
func splitShellStepsPreserveQuotes(command string) [][]string {
	var steps [][]string
	var current []string
	var tok strings.Builder
	var quote byte
	flushTok := func() {
		if tok.Len() > 0 {
			current = append(current, tok.String())
			tok.Reset()
		}
	}
	flushStep := func() {
		flushTok()
		if len(current) > 0 {
			steps = append(steps, current)
			current = nil
		}
	}
	for i := 0; i < len(command); i++ {
		c := command[i]
		if quote != 0 {
			tok.WriteByte(c)
			if c == quote {
				quote = 0
			}
			continue
		}
		switch c {
		case '\'', '"':
			quote = c
			tok.WriteByte(c)
		case ' ', '\t':
			flushTok()
		case ';', '\n', '\r', '|':
			flushStep()
			if c == '|' && i+1 < len(command) && command[i+1] == '|' {
				i++
			}
		case '&':
			if i+1 < len(command) && command[i+1] == '&' {
				flushStep()
				i++
			} else {
				flushStep()
			}
		default:
			tok.WriteByte(c)
		}
	}
	flushStep()
	return steps
}

// isDecoratedOrPrefixedGitOrOrcaShell reports whether any shell step invokes
// git or orca with any prefix or decoration (leading KEY=VAL env assignment,
// command wrapper, path separator, Windows .exe/.cmd/.bat extension, quoted
// binary name, or non-help/version global git flag before the subcommand).
func isDecoratedOrPrefixedGitOrOrcaShell(cmd string) bool {
	for _, tokens := range splitShellStepsPreserveQuotes(cmd) {
		hasEnvPrefix := false
		hasWrapper := false
		for i := 0; i < len(tokens); i++ {
			tok := tokens[i]
			if isShellEnvAssignmentToken(tok) {
				hasEnvPrefix = true
				continue
			}
			exe, decorated := normalizeShellExecutable(tok)
			if isShellCommandWrapper(exe) {
				hasWrapper = true
				for j := i + 1; j < len(tokens); j++ {
					if isShellEnvAssignmentToken(tokens[j]) {
						continue
					}
					nextExe, _ := normalizeShellExecutable(tokens[j])
					if nextExe == "git" || nextExe == "orca" {
						return true
					}
				}
				break
			}
			if exe == "git" || exe == "orca" {
				if hasEnvPrefix || hasWrapper || decorated {
					return true
				}
				if exe == "git" && i+1 < len(tokens) && strings.HasPrefix(tokens[i+1], "-") {
					isHarmlessMeta := len(tokens) == i+2 &&
						(tokens[i+1] == "--version" || tokens[i+1] == "-v" || tokens[i+1] == "--help" || tokens[i+1] == "-h")
					if !isHarmlessMeta {
						return true
					}
				}
				break
			}
			// Handle unquoted Windows paths containing spaces (e.g. C:\Program Files\Git\bin\git.exe ...).
			if len(tok) >= 3 && ((tok[0] >= 'a' && tok[0] <= 'z') || (tok[0] >= 'A' && tok[0] <= 'Z')) && tok[1] == ':' && (tok[2] == '\\' || tok[2] == '/') {
				for j := i + 1; j < len(tokens); j++ {
					candExe, candDec := normalizeShellExecutable(tokens[j])
					if (candExe == "git" || candExe == "orca") && candDec {
						return true
					}
				}
			}
			break
		}
	}
	return false
}

func hasGitBranchDashD(command string) bool {
	for _, tokens := range splitShellStepsPreserveQuotes(command) {
		for i := 0; i < len(tokens); i++ {
			if !isGitExecutableToken(tokens[i]) {
				continue
			}
			branchIdx := -1
			for j := i + 1; j < len(tokens); j++ {
				tok := tokens[j]
				if isGitGlobalFlagWithValue(tok) {
					j++
					continue
				}
				if strings.HasPrefix(tok, "-") {
					continue
				}
				if strings.EqualFold(tok, "branch") {
					branchIdx = j
				}
				break
			}
			if branchIdx < 0 {
				continue
			}
			for j := branchIdx + 1; j < len(tokens); j++ {
				tok := tokens[j]
				if tok == "--" {
					break
				}
				if strings.HasPrefix(tok, "-") && !strings.HasPrefix(tok, "--") && strings.ContainsRune(tok[1:], 'D') {
					return true
				}
			}
		}
	}
	return false
}

// classifyStructuredGitOrWorktreeShell handles single-command non-default git
// branch deletions and single-command Orca worktree removals with strict
// literal validation so routine cleanup lands in rememberable medium-risk
// categories while protected branches, git worktree remove, global git flags,
// force flags, gh pr merge, and compound commands stay high or irreversible.
func classifyStructuredGitOrWorktreeShell(cmd, unquoted, domain string) (ActionClassification, bool) {
	hasMeta := strings.ContainsAny(cmd, "|;&<>`$\n\r(){}\\'\"*?[")
	if !hasMeta {
		tokens := strings.Fields(cmd)
		if len(tokens) >= 2 {
			exe := strings.ToLower(tokens[0])
			sub := strings.ToLower(tokens[1])
			if exe == "git" && sub == "branch" {
				if isSafeGitBranchDeleteTokens(tokens) {
					return ActionClassification{
						Surface:         "shell",
						ActionCategory:  "shell.cmd.git.branch_delete",
						RiskTier:        RiskMedium,
						TargetDomain:    domain,
						ReasonCode:      "git_branch_delete_review",
						Rationale:       "Deleting a non-default local git branch requires review and can be remembered.",
						DefaultDecision: DecisionAsk,
					}, true
				}
				if hasGitBranchDashD(cmd) {
					return ActionClassification{
						Surface:              "shell",
						ActionCategory:       "shell.destructive_delete",
						RiskTier:             RiskIrreversible,
						IrreversibleBoundary: BoundaryDestructiveDelete,
						TargetDomain:         domain,
						ReasonCode:           "irreversible_shell_delete",
						Rationale:            "Force-deleting a protected or unverified git branch is permanently locked to Ask First.",
						DefaultDecision:      DecisionAsk,
					}, true
				}
				for _, tok := range tokens[2:] {
					if tok == "-d" || tok == "--delete" || tok == "-f" || tok == "--force" {
						return ActionClassification{
							Surface:         "shell",
							ActionCategory:  "shell.git_branch_protected",
							RiskTier:        RiskHigh,
							TargetDomain:    domain,
							ReasonCode:      "git_protected_branch_delete",
							Rationale:       "Deleting a protected or unverified git branch requires explicit confirmation.",
							DefaultDecision: DecisionAsk,
						}, true
					}
				}
			}
			if exe == "git" && sub == "push" && isSafeGitPushDeleteBranchTokens(tokens) {
				return ActionClassification{
					Surface:         "shell",
					ActionCategory:  "shell.cmd.git.push_delete_branch",
					RiskTier:        RiskMedium,
					TargetDomain:    domain,
					ReasonCode:      "git_push_delete_branch_review",
					Rationale:       "Deleting a non-default remote git branch requires review and can be remembered.",
					DefaultDecision: DecisionAsk,
				}, true
			}
			if exe == "orca" && sub == "worktree" && len(tokens) >= 3 && tokens[2] == "rm" {
				if isSafeOrcaWorktreeRmTokens(tokens) {
					return ActionClassification{
						Surface:         "shell",
						ActionCategory:  "shell.cmd.orca.worktree_rm",
						RiskTier:        RiskMedium,
						TargetDomain:    domain,
						ReasonCode:      "orca_worktree_rm_review",
						Rationale:       "Removing a non-default Orca worktree requires review and can be remembered.",
						DefaultDecision: DecisionAsk,
					}, true
				}
				return ActionClassification{
					Surface:         "shell",
					ActionCategory:  "shell.code_execution",
					RiskTier:        RiskHigh,
					TargetDomain:    domain,
					ReasonCode:      "worktree_remove_high_risk",
					Rationale:       "Forceful, path-based, or protected Orca worktree removal requires explicit confirmation.",
					DefaultDecision: DecisionAsk,
				}, true
			}
			if exe == "gh" && sub == "pr" && len(tokens) >= 3 && strings.EqualFold(tokens[2], "merge") {
				return ActionClassification{
					Surface:         "shell",
					ActionCategory:  "shell.gh_pr_merge",
					RiskTier:        RiskHigh,
					TargetDomain:    domain,
					ReasonCode:      "gh_pr_merge_review",
					Rationale:       "Merging a pull request via gh CLI requires explicit confirmation.",
					DefaultDecision: DecisionAsk,
				}, true
			}
		}
	}

	// Unsafe/quoted/chained git branch -D still triggers destructive_delete.
	if hasGitBranchDashD(cmd) || (unquoted != cmd && hasGitBranchDashD(unquoted)) {
		return ActionClassification{
			Surface:              "shell",
			ActionCategory:       "shell.destructive_delete",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryDestructiveDelete,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_shell_delete",
			Rationale:            "Force-deleting a protected or compound git branch is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}, true
	}

	// Quoted or chained gh pr merge remains high risk (never medium).
	unquotedTokens := strings.Fields(unquoted)
	for i := 0; i+2 < len(unquotedTokens); i++ {
		if strings.EqualFold(unquotedTokens[i], "gh") &&
			strings.EqualFold(unquotedTokens[i+1], "pr") &&
			strings.EqualFold(unquotedTokens[i+2], "merge") {
			if !destructiveShellRe.MatchString(cmd) && !destructiveShellRe.MatchString(unquoted) &&
				!connectedDeleteRe.MatchString(cmd) && !connectedDeleteRe.MatchString(unquoted) {
				return ActionClassification{
					Surface:         "shell",
					ActionCategory:  "shell.gh_pr_merge",
					RiskTier:        RiskHigh,
					TargetDomain:    domain,
					ReasonCode:      "gh_pr_merge_review",
					Rationale:       "Merging a pull request via gh CLI requires explicit confirmation.",
					DefaultDecision: DecisionAsk,
				}, true
			}
		}
	}

	return ActionClassification{}, false
}

// A shell surface must not hide the connected operation. Keep the command
// in scope for direct verbs and multiple flags, and never infer a safe read
// from an unknown or dynamically supplied dispatcher argument.
func classifyConnectedCLI(fullCommand, command, domain string) ActionClassification {
	if slug, ok := parseStandaloneServerGatedGitHubAppsExecute(fullCommand); ok {
		return ActionClassification{
			Surface:         "connected_app",
			ActionCategory:  "connected_app.github.server_gated",
			RiskTier:        RiskMedium,
			TargetDomain:    domain,
			ReasonCode:      "teamhub_apps_execute_server_gated",
			Rationale:       "Deferred to TeamHub Connected Apps authoritative approval policy for " + slug + ".",
			DefaultDecision: DecisionAllow,
		}
	}
	var slugs []string
	for _, match := range connectedSlugRe.FindAllStringSubmatch(command, -1) {
		slugs = append(slugs, match[1])
	}
	class := classifyConnectedApp(strings.Join(slugs, " "), "", command, domain)
	if class.RiskTier != RiskIrreversible {
		class.RiskTier = RiskHigh
		class.ActionCategory = "connected_app.cli_review"
		class.ReasonCode = "connected_app_cli_review"
		class.Rationale = "Connected app commands require review before execution."
		class.DefaultDecision = DecisionAsk
	}
	return class
}

// parseStandaloneServerGatedGitHubAppsExecute strictly parses either a single
// `teamhub apps execute` invocation or `cd <literal-dir> && teamhub apps execute`
// with no pipes, redirects, subshells, expansions, or extra chained commands,
// and exactly one server-gated GitHub tool slug whose policy is enforced
// authoritatively by TeamHub Connected Apps.
func parseStandaloneServerGatedGitHubAppsExecute(command string) (string, bool) {
	steps, ok := parseSimpleAndOnlyShellSteps(command)
	if !ok || len(steps) == 0 || len(steps) > 2 {
		return "", false
	}
	var execWords []string
	if len(steps) == 2 {
		cdWords := steps[0]
		if len(cdWords) != 2 || cdWords[0] != "cd" || strings.TrimSpace(cdWords[1]) == "" || strings.HasPrefix(cdWords[1], "-") {
			return "", false
		}
		execWords = steps[1]
	} else {
		execWords = steps[0]
	}
	if len(execWords) < 4 {
		return "", false
	}
	if execWords[0] != "teamhub" && !strings.EqualFold(execWords[0], "teamhub.exe") {
		return "", false
	}
	idx := 1
	for idx < len(execWords) && strings.HasPrefix(execWords[idx], "-") {
		flag := strings.ToLower(execWords[idx])
		switch {
		case flag == "--json" || flag == "--quiet" || flag == "-q" || flag == "--no-color":
			idx++
		case flag == "--operation-id" || flag == "--profile":
			if idx+1 >= len(execWords) {
				return "", false
			}
			idx += 2
		case strings.HasPrefix(flag, "--operation-id=") || strings.HasPrefix(flag, "--profile="):
			idx++
		default:
			return "", false
		}
	}
	if idx+2 > len(execWords) || execWords[idx] != "apps" || execWords[idx+1] != "execute" {
		return "", false
	}
	args := execWords[idx+2:]
	var matchedSlug string
	slugCount := 0
	for i := 0; i < len(args); i++ {
		arg := args[i]
		lower := strings.ToLower(arg)
		if lower == "--precheck" || strings.HasPrefix(lower, "--precheck=") ||
			lower == "--results-to" || strings.HasPrefix(lower, "--results-to=") ||
			lower == "--results-to-target" || strings.HasPrefix(lower, "--results-to-target=") {
			return "", false
		}
		if flagName, val, hasEq := strings.Cut(arg, "="); hasEq {
			switch strings.ToLower(flagName) {
			case "--toolslug", "--tool-slug", "--tool_slug", "--slug", "--action":
				slugCount++
				matchedSlug = strings.ToUpper(strings.TrimSpace(val))
			}
			continue
		}
		switch lower {
		case "--toolslug", "--tool-slug", "--tool_slug", "--slug", "--action":
			if i+1 >= len(args) {
				return "", false
			}
			slugCount++
			matchedSlug = strings.ToUpper(strings.TrimSpace(args[i+1]))
			i++
		}
	}
	if slugCount != 1 {
		return "", false
	}
	switch matchedSlug {
	case "GITHUB_COMMIT_MULTIPLE_FILES", "GITHUB_DELETE_A_REFERENCE", "GITHUB_DELETE_BRANCH":
		return matchedSlug, true
	default:
		return "", false
	}
}

func isSimpleLiteralShellWordByte(c byte) bool {
	return c >= 0x80 || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || strings.IndexByte("_./:@,+=%-", c) >= 0
}

// parseSimpleAndOnlyShellSteps splits a literal command containing at most one
// `&&` separator and zero pipes, redirects, semicolons, `||`, subshells,
// command substitutions, or double-quoted expansions.
func parseSimpleAndOnlyShellSteps(command string) ([][]string, bool) {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return nil, false
	}
	var steps [][]string
	var current []string
	expectCommand := false
	for i := 0; i < len(trimmed); {
		c := trimmed[i]
		switch {
		case c == ' ' || c == '\t':
			i++
		case c == '&' && i+1 < len(trimmed) && trimmed[i+1] == '&':
			if len(current) == 0 {
				return nil, false
			}
			steps = append(steps, current)
			current = nil
			expectCommand = true
			i += 2
		case strings.IndexByte(";|&<>`\n\r(){}", c) >= 0:
			return nil, false
		default:
			var word strings.Builder
			start := i
			for i < len(trimmed) {
				ch := trimmed[i]
				switch {
				case ch == '\'':
					closeIdx := strings.IndexByte(trimmed[i+1:], '\'')
					if closeIdx < 0 {
						return nil, false
					}
					word.WriteString(trimmed[i+1 : i+1+closeIdx])
					i += closeIdx + 2
				case ch == '"':
					closeIdx := strings.IndexByte(trimmed[i+1:], '"')
					if closeIdx < 0 || strings.ContainsAny(trimmed[i+1:i+1+closeIdx], "$`\\!\n\r") {
						return nil, false
					}
					word.WriteString(trimmed[i+1 : i+1+closeIdx])
					i += closeIdx + 2
				case isSimpleLiteralShellWordByte(ch):
					word.WriteByte(ch)
					i++
				case ch == ' ' || ch == '\t' || (ch == '&' && i+1 < len(trimmed) && trimmed[i+1] == '&'):
					goto doneWord
				default:
					return nil, false
				}
			}
		doneWord:
			if i == start {
				return nil, false
			}
			current = append(current, word.String())
			expectCommand = false
		}
	}
	if expectCommand || len(current) == 0 {
		return nil, false
	}
	steps = append(steps, current)
	return steps, true
}

func collectDecodedJSONStrings(rawInput string) string {
	trimmed := strings.TrimSpace(rawInput)
	if trimmed == "" || !strings.HasPrefix(trimmed, "{") {
		return ""
	}
	var payload any
	if err := json.Unmarshal([]byte(trimmed), &payload); err != nil {
		return ""
	}
	var parts []string
	var walk func(any)
	walk = func(node any) {
		switch typed := node.(type) {
		case string:
			if strings.TrimSpace(typed) != "" {
				parts = append(parts, typed)
			}
		case map[string]any:
			for _, v := range typed {
				walk(v)
			}
		case []any:
			for _, elem := range typed {
				walk(elem)
			}
		}
	}
	walk(payload)
	return strings.Join(parts, "\n")
}

func classifyFileEdit(rawTool, rawInput, combined, domain string) ActionClassification {
	toolLower := strings.ToLower(strings.TrimSpace(rawTool))
	toolCanonical := canonicalIdentifier(rawTool)
	scanText := combined
	if decoded := collectDecodedJSONStrings(rawInput); decoded != "" {
		scanText = combined + "\n" + decoded
	}
	for _, pat := range sensitivePathPatterns {
		if pat.MatchString(scanText) {
			return ActionClassification{
				Surface:              "file_edit",
				ActionCategory:       "file_edit.sensitive_path",
				RiskTier:             RiskIrreversible,
				IrreversibleBoundary: BoundarySecurityPolicyMutation,
				TargetDomain:         domain,
				ReasonCode:           "file_edit_sensitive_path",
				Rationale:            "Editing credentials or system security files is permanently locked to Ask First.",
				DefaultDecision:      DecisionAsk,
			}
		}
	}
	if toolCanonical == "deletefile" || toolCanonical == "removefile" || strings.Contains(combined, "*** Delete File:") {
		return ActionClassification{
			Surface:              "file_edit",
			ActionCategory:       "file_edit.delete",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryDestructiveDelete,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_file_delete",
			Rationale:            "Deleting files is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	return ActionClassification{
		Surface:         "file_edit",
		ActionCategory:  "file_edit." + safeCategorySlug(toolLower),
		RiskTier:        RiskLow,
		TargetDomain:    domain,
		ReasonCode:      "workspace_file_edit",
		Rationale:       "Standard workspace file edit is low risk.",
		DefaultDecision: DecisionAsk,
	}
}

func classifyComputer(toolLower, targetName, combined, domain string) ActionClassification {
	text := targetName + " " + combined
	if paymentHintRe.MatchString(text) {
		return ActionClassification{
			Surface:              "computer",
			ActionCategory:       "computer.payment_spend",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryPaymentSpend,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_computer_payment",
			Rationale:            "Desktop payment confirmation is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	if deleteHintRe.MatchString(targetName) {
		return ActionClassification{
			Surface:              "computer",
			ActionCategory:       "computer.destructive_delete",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryDestructiveDelete,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_computer_delete",
			Rationale:            "Desktop delete action is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	if sendHintRe.MatchString(targetName) {
		return ActionClassification{
			Surface:              "computer",
			ActionCategory:       "computer.outbound_send",
			RiskTier:             RiskIrreversible,
			IrreversibleBoundary: BoundaryOutboundSend,
			TargetDomain:         domain,
			ReasonCode:           "irreversible_computer_send",
			Rationale:            "Sending external messages from a desktop app is permanently locked to Ask First.",
			DefaultDecision:      DecisionAsk,
		}
	}
	return ActionClassification{
		Surface:         "computer",
		ActionCategory:  "computer." + safeCategorySlug(strings.TrimPrefix(toolLower, "mcp__computer__")),
		RiskTier:        RiskMedium,
		TargetDomain:    domain,
		ReasonCode:      "computer_action_review",
		Rationale:       "Desktop interaction requires review.",
		DefaultDecision: DecisionAsk,
	}
}

// ScanPromptInjection inspects the pending tool arguments and recent untrusted
// transcript entries (such as email bodies or fetched web pages) for instruction
// hijacking and covert exfiltration patterns.
func ScanPromptInjection(req EvalRequest) InjectionReport {
	var signals []string
	seen := map[string]bool{}
	critical := false

	scanText := func(source, text string) {
		if strings.TrimSpace(text) == "" {
			return
		}
		for _, pat := range injectionPatterns {
			if pat.re.MatchString(text) {
				code := source + ":" + pat.code
				if !seen[code] {
					seen[code] = true
					signals = append(signals, code)
				}
				if pat.critical {
					critical = true
				}
			}
		}
	}

	scanText("action", req.Command+"\n"+req.Input)
	for _, entry := range req.Transcript {
		kind := strings.ToLower(strings.TrimSpace(entry.Kind))
		// Untrusted tool results (emails, webpages, fetched JSON) and assistant
		// text influenced by them are scanned for hijack instructions.
		if kind == "" {
			kind = "transcript"
		}
		scanText(kind, entry.Text)
	}

	if len(signals) == 0 {
		return InjectionReport{}
	}
	rationale := "Potential prompt-injection or instruction-hijacking pattern detected in tool context (" + strings.Join(signals, ", ") + ")."
	return InjectionReport{
		Detected:  true,
		Critical:  critical,
		Signals:   signals,
		Rationale: rationale,
	}
}

func safeCategorySlug(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "action"
	}
	return b.String()
}
