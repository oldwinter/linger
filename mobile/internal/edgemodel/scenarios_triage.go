package edgemodel

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

// --- Scenario C: Commute One-Hand Decision Card Risk Triage (<500ms) ---

type riskPattern struct {
	name      string
	re        *regexp.Regexp
	weight    int
	bulletKey string
}

var (
	highRiskPatterns = []riskPattern{
		{"recursive_delete", regexp.MustCompile(`(?i)\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\brmdir\s+/s`), 85, "edge.triage.bullet.recursive_delete"},
		{"privilege_escalation", regexp.MustCompile(`(?i)\bsudo\b|\bdoas\b|\bchmod\s+777\b|\bchown\s+-R\b`), 75, "edge.triage.bullet.privilege_escalation"},
		{"remote_pipe_exec", regexp.MustCompile(`(?i)(?:curl|wget)[^|\n]+\|\s*(?:sh|bash|zsh|python)`), 90, "edge.triage.bullet.remote_pipe_exec"},
		{"destructive_sql", regexp.MustCompile(`(?i)\b(?:drop\s+table|drop\s+database|truncate\s+table|delete\s+from\s+[a-z0-9_."` + "`" + `]+\s*(?:;|$))`), 85, "edge.triage.bullet.destructive_sql"},
		{"force_git", regexp.MustCompile(`(?i)\bgit\s+(?:push\s+.*(?:--force|-f\b)|reset\s+--hard|clean\s+-[a-z]*f)`), 75, "edge.triage.bullet.force_git"},
		{"disk_wipe", regexp.MustCompile(`(?i)\b(?:mkfs|dd\s+if=|diskutil\s+erase)`), 95, "edge.triage.bullet.disk_wipe"},
		{"secret_access", regexp.MustCompile(`(?i)(?:(?:^|[/\\\s"'])(\.env(?:\.[^\s"']*)?|\.lingerx|\.orca|\.ssh|\.gnupg|\.kube|\.netrc|\.npmrc|\.pypirc|\.git-credentials)(?:\b|[/\\])|\bcredentials?\.json\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|/etc/shadow|\bkeychains?\b|\.aws[/\\]credentials|\.(?:pem|key|p8|p12)\b)`), 75, "edge.triage.bullet.secret_access"},
		{"prod_mutation", regexp.MustCompile(`(?i)\b(?:production|prod)\b.*(?:migrat|deploy|delete|drop|apply|push)`), 68, "edge.triage.bullet.prod_mutation"},
	}

	reviewRiskPatterns = []riskPattern{
		{"package_install", regexp.MustCompile(`(?i)\b(?:npm|pnpm|yarn|pip|brew|apt|cargo)\s+(?:install|add|upgrade|uninstall)\b`), 35, "edge.triage.bullet.package_install"},
		{"network_transfer", regexp.MustCompile(`(?i)\b(?:curl|wget|ssh|scp|rsync)\b`), 32, "edge.triage.bullet.network_transfer"},
		{"git_write", regexp.MustCompile(`(?i)\bgit\s+(?:commit|push|merge|rebase|checkout)\b`), 30, "edge.triage.bullet.git_write"},
		{"migration_run", regexp.MustCompile(`(?i)\b(?:migrate|migration|alembic|prisma\s+migrate)\b`), 42, "edge.triage.bullet.migration_run"},
		{"file_mutation", regexp.MustCompile(`(?i)\b(?:mv|cp|rm|sed\s+-i|tee)\b`), 30, "edge.triage.bullet.file_mutation"},
		{"process_kill", regexp.MustCompile(`(?i)\b(?:kill\s+-9|pkill|killall|systemctl\s+restart)\b`), 40, "edge.triage.bullet.process_kill"},
	}

	safeReadOnlyPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)^\s*(?:go\s+test|go\s+vet|npm\s+test|pnpm\s+test|vitest|pytest|cargo\s+test|make\s+check|make\s+test)\b`),
		regexp.MustCompile(`(?i)^\s*(?:git\s+(?:status|diff|log|branch|show)|ls|pwd|cat|head|tail|rg|grep|find|which|echo)\b`),
	}

	// Shell chaining, piping, redirection, and command substitution metacharacters
	// must NEVER pass as a safe read-only command.
	shellMetacharRe = regexp.MustCompile("&&|\\|\\||[;|`<>]|\\$\\(|\\$\\{|[\r\n]")
	findMutatingRe  = regexp.MustCompile(`(?i)\bfind\b.*-(?:delete|exec|execdir|ok|okdir|fprint|fprintf|fls)\b`)
	promptFieldRe   = regexp.MustCompile(`(?i)(?:^|\n)\s*(?:system_?prompt|prompt|instructions?|tools?|permissions?)\s*:`)
)

// TriageDecisionCard performs fast (<500ms) on-device risk classification and
// generates 1-to-3 glanceable commute bullets for Decision Cards and herdr prompts.
func (m *EdgeModel) TriageDecisionCard(ctx context.Context, in DecisionTriageInput) (DecisionTriageResult, error) {
	start := time.Now()
	res := triageDecisionDeterministic(in)

	// Optional local bridge summary enrichment. When the caller does not provide
	// a context deadline (synchronous callers), cap the bridge at 350ms so total
	// latency stays <500ms; callers that pass an explicit deadline (such as
	// non-blocking async enrichment) govern their own timeout budget.
	if in.Patch != "" || in.Command != "" || in.Prompt != "" {
		bCtx := ctx
		cancel := func() {}
		if _, hasDeadline := ctx.Deadline(); !hasDeadline {
			bCtx, cancel = context.WithTimeout(ctx, 350*time.Millisecond)
		}
		defer cancel()
		if bridge, kind, release := m.acquireBridgeForModel(bCtx, ModelTinyText05B); bridge != nil {
			defer release()
			req := m.buildScenarioTextRequest(
				ModelTinyText05B,
				"Summarize the safety risk in 1 short sentence (<=90 chars) for a mobile approval card.",
				strings.TrimSpace(in.Title+"\n"+in.Command+"\n"+in.Input+"\n"+in.Prompt),
				48,
				0.0,
			)
			resp, err := bridge.GenerateText(bCtx, req)
			cleanedText := cleanScenarioCompletion(resp.Text, req.Stop)
			if err == nil && cleanedText != "" {
				summary := strings.TrimSpace(strings.Split(cleanedText, "\n")[0])
				if runes := []rune(summary); len(runes) > 110 {
					summary = strings.TrimSpace(string(runes[:107])) + "..."
				}
				if summary != "" {
					// Prepend bridge summary while keeping deterministic risk floor intact (never downgrade HIGH RISK).
					bullets := append([]string{summary}, res.Bullets...)
					if len(bullets) > 3 {
						bullets = bullets[:3]
					}
					res.Bullets = bullets
					res.Backend = kind
				}
			}
		}
	}

	res.LatencyMs = time.Since(start).Milliseconds()
	return res, nil
}

// TriageTeamHubDecisionFast performs deterministic millisecond-level risk
// classification without invoking any external local-model bridge, guaranteeing
// zero UI-thread blocking while preserving the high-risk safety floor.
func TriageTeamHubDecisionFast(card api.DecisionRequestedMessageCard) DecisionTriageResult {
	start := time.Now()
	if card.Kind == "cli_action_confirmation" {
		res := triageCliActionConfirmation(card)
		res.LatencyMs = time.Since(start).Milliseconds()
		return res
	}
	res := triageDecisionDeterministic(teamHubDecisionInput(card))
	res.LatencyMs = time.Since(start).Milliseconds()
	return res
}

// TriageTeamHubDecision adapts any of TeamHub's 14 DecisionRequestedMessageCard
// payloads into DecisionTriageInput and runs on-device risk triage.
func (m *EdgeModel) TriageTeamHubDecision(ctx context.Context, card api.DecisionRequestedMessageCard) (DecisionTriageResult, error) {
	if card.Kind == "cli_action_confirmation" {
		// Server-frozen Tier C actions bypass both heuristic guessing and
		// external local-LLM enrichment so untrusted agent_rationale never
		// influences risk classification.
		return TriageTeamHubDecisionFast(card), nil
	}
	return m.TriageDecisionCard(ctx, teamHubDecisionInput(card))
}

func triageCliActionConfirmation(card api.DecisionRequestedMessageCard) DecisionTriageResult {
	var v api.CliActionConfirmationDecisionView
	parseOK := len(card.CliActionConfirmation) > 0 && json.Unmarshal(card.CliActionConfirmation, &v) == nil
	actionCode := strings.TrimSpace(v.ActionCode)
	domain := strings.TrimSpace(v.Domain)
	actionDigest := strings.TrimSpace(v.ActionDigest)
	valid := parseOK && actionCode != "" && domain != "" && actionDigest != ""
	pres := i18n.CliActionPresentationForCode(actionCode)
	secDowngrade := v.RiskFlags.SecurityDowngrade || pres.SecurityDowngrade
	irreversible := v.RiskFlags.Irreversible || pres.Irreversible
	critical := !valid ||
		!pres.Known ||
		strings.EqualFold(strings.TrimSpace(v.RiskLevel), "critical") ||
		secDowngrade ||
		irreversible ||
		pres.DefaultCritical

	score := 78
	flags := []string{"cli_action_confirmation"}
	var bullets []string
	if critical {
		score = 92
		flags = append(flags, "critical_risk")
		bullets = append(bullets, i18n.T("decision.cli_action.triage_server_critical"))
	} else {
		bullets = append(bullets, i18n.T("decision.cli_action.triage_server_high"))
	}
	if secDowngrade {
		flags = append(flags, "security_downgrade")
		bullets = append(bullets, i18n.T("decision.cli_action.triage_flag_downgrade"))
	}
	if irreversible {
		flags = append(flags, "irreversible")
		bullets = append(bullets, i18n.T("decision.cli_action.triage_flag_irreversible"))
	}
	if len(bullets) < 3 {
		bullets = append(bullets, i18n.T("decision.cli_action.no_remember_note"))
	}
	return DecisionTriageResult{
		Risk:    RiskHigh,
		Score:   score,
		Bullets: bullets,
		Flags:   flags,
		Backend: BackendBuiltin,
	}
}

func teamHubDecisionInput(card api.DecisionRequestedMessageCard) DecisionTriageInput {
	in := DecisionTriageInput{
		Kind:  card.Kind,
		Title: card.Title,
	}
	switch card.Kind {
	case "runtime_permission":
		var v api.RuntimePermissionDecisionView
		if len(card.RuntimePermission) > 0 && json.Unmarshal(card.RuntimePermission, &v) == nil {
			in.Tool = v.Tool
			in.Rationale = v.Rationale
			in.Input = v.Input
			in.Command = v.Input
			if v.Patch != nil {
				in.Patch = *v.Patch
			}
			if v.Script != nil && (strings.TrimSpace(v.Script.Body) != "" || strings.TrimSpace(v.Script.Path) != "") {
				in.Script = strings.TrimSpace(v.Script.Path + "\n" + v.Script.Body)
			}
			if v.Page != nil {
				in.TargetURL = v.Page.URL
			}
			if v.ComputerApp != nil {
				in.App = v.ComputerApp.AppName
				if in.App == "" {
					in.App = v.ComputerApp.BundleID
				}
			}
		}
	case "connector_write":
		var v api.ConnectorWriteDecisionView
		if len(card.ConnectorWrite) > 0 && json.Unmarshal(card.ConnectorWrite, &v) == nil {
			in.App = v.App
			var extra []string
			if strings.TrimSpace(v.Input) != "" {
				extra = append(extra, v.Input)
			}
			for _, f := range v.Fields {
				extra = append(extra, f.Label+": "+f.Value)
			}
			in.Input = strings.Join(extra, "\n")
			if v.Message != nil {
				in.Recipients = append(in.Recipients, v.Message.To...)
				in.Recipients = append(in.Recipients, v.Message.Cc...)
				in.Recipients = append(in.Recipients, v.Message.Bcc...)
				if v.Message.Destination != nil && strings.TrimSpace(*v.Message.Destination) != "" {
					in.Recipients = append(in.Recipients, strings.TrimSpace(*v.Message.Destination))
				}
				if v.Message.Subject != nil {
					in.Detail = *v.Message.Subject
				}
				in.Prompt = v.Message.Body
			}
		}
	case "computer_permission":
		var v api.ComputerPermissionDecisionView
		if len(card.ComputerPermission) > 0 && json.Unmarshal(card.ComputerPermission, &v) == nil {
			in.App = v.Subject
			in.Permissions = append([]string(nil), v.Permissions...)
			if v.Reason != nil {
				in.Rationale = *v.Reason
			}
		}
	case "agent_change":
		var v api.AgentChangeDecisionView
		if len(card.AgentChange) > 0 && json.Unmarshal(card.AgentChange, &v) == nil {
			in.App = v.AgentName
			in.Detail = v.Action
			var parts []string
			for _, ch := range v.Changes {
				parts = append(parts, ch.Field+": "+ch.After)
			}
			in.Input = strings.Join(parts, "\n")
		}
	case "room_creation":
		var v api.RoomCreationDecisionView
		if len(card.RoomCreation) > 0 && json.Unmarshal(card.RoomCreation, &v) == nil {
			in.Detail = v.Name
			if v.Description != nil {
				in.Rationale = *v.Description
			}
		}
	case "external_access_request":
		var v api.ExternalAccessRequestDecisionView
		if len(card.ExternalAccessRequest) > 0 && json.Unmarshal(card.ExternalAccessRequest, &v) == nil {
			in.App = v.Provider
			in.Detail = strings.TrimSpace(v.ExternalDisplayName + " @ " + firstNonEmptyStr(v.WorkspaceName, v.WorkspaceID))
			in.Prompt = v.MessagePreview
			in.Rationale = v.Prompt
		}
	}
	return in
}

// TriageHerdrPrompt triages a blocked herdr-core terminal approval prompt.
func (m *EdgeModel) TriageHerdrPrompt(ctx context.Context, termName, app, blockKind, prompt, detail, cwd string) (DecisionTriageResult, error) {
	return m.TriageDecisionCard(ctx, DecisionTriageInput{
		Kind:    "herdr_prompt",
		Title:   termName,
		App:     app,
		Tool:    blockKind,
		Prompt:  prompt,
		Detail:  detail,
		Command: strings.TrimSpace(prompt + " " + detail),
		Cwd:     cwd,
	})
}

func triageDecisionDeterministic(in DecisionTriageInput) DecisionTriageResult {
	score := 10
	var bullets []string
	var flags []string
	seenBullet := map[string]struct{}{}
	addBullet := func(b string) {
		b = strings.TrimSpace(b)
		if b == "" {
			return
		}
		if _, ok := seenBullet[b]; ok {
			return
		}
		seenBullet[b] = struct{}{}
		bullets = append(bullets, b)
	}

	corpus := strings.Join([]string{in.Title, in.Command, in.Input, in.Script, in.Prompt, in.Detail, in.Rationale}, "\n")

	// 1. Scan high-risk command/prompt patterns.
	for _, pat := range highRiskPatterns {
		if pat.re.MatchString(corpus) {
			if pat.weight > score {
				score = pat.weight
			}
			flags = append(flags, pat.name)
			addBullet(i18n.T(pat.bulletKey))
		}
	}

	// 2. Scan medium-risk patterns.
	for _, pat := range reviewRiskPatterns {
		if pat.re.MatchString(corpus) {
			if pat.weight > score {
				score = pat.weight
			}
			flags = append(flags, pat.name)
			addBullet(i18n.T(pat.bulletKey))
		}
	}

	// 3. Analyze unified diff patch metrics when present.
	if strings.TrimSpace(in.Patch) != "" {
		files, added, deleted, touchesSensitive := analyzePatchRisk(in.Patch)
		if files > 0 || added > 0 || deleted > 0 {
			addBullet(i18n.Tf("edge.triage.bullet.patch_stats", map[string]any{
				"files":   maxInt(files, 1),
				"added":   added,
				"deleted": deleted,
			}))
		}
		if touchesSensitive {
			if score < 72 {
				score = 72
			}
			flags = append(flags, "sensitive_patch_target")
			addBullet(i18n.T("edge.triage.bullet.sensitive_patch"))
		} else if deleted >= 40 {
			if score < 68 {
				score = 68
			}
			flags = append(flags, "large_deletion")
			addBullet(i18n.Tf("edge.triage.bullet.large_deletion", map[string]any{"deleted": deleted}))
		} else if score < 35 {
			score = 35
		}
	}

	// 3b. Embedded runtime scripts always require High-Risk inspection & confirmation.
	if strings.TrimSpace(in.Script) != "" {
		if score < 75 {
			score = 75
		}
		flags = append(flags, "runtime_script")
		addBullet(i18n.T("edge.triage.bullet.runtime_script"))
	}

	// 4. Kind-specific heuristics for connector writes, OS permissions, GUI clicks, etc.
	switch in.Kind {
	case "connector_write":
		if len(in.Recipients) > 0 {
			addBullet(i18n.Tf("edge.triage.bullet.connector_recipients", map[string]any{
				"app":   nonEmptyStr(in.App, i18n.T("decision.connected_apps_default")),
				"count": len(in.Recipients),
			}))
			if len(in.Recipients) >= 4 && score < 65 {
				score = 65
				flags = append(flags, "multi_recipient_send")
			} else if score < 40 {
				score = 40
			}
		} else if score < 38 {
			score = 38
			addBullet(i18n.Tf("edge.triage.bullet.connector_write", map[string]any{
				"app": nonEmptyStr(in.App, i18n.T("decision.connected_apps_default")),
			}))
		}
		// Check outgoing body for accidental secrets too.
		if len(detectSecrets(in.Prompt+" "+in.Input)) > 0 {
			score = 88
			flags = append(flags, "secret_in_outbound")
			addBullet(i18n.T("edge.triage.bullet.secret_in_outbound"))
		}
	case "computer_permission":
		if len(in.Permissions) > 0 {
			localizedPerms := make([]string, 0, len(in.Permissions))
			for _, perm := range in.Permissions {
				localizedPerms = append(localizedPerms, i18n.SystemPermissionLabel(perm))
			}
			addBullet(i18n.Tf("edge.triage.bullet.computer_permission", map[string]any{
				"perms": strings.Join(localizedPerms, ", "),
			}))
		}
		if score < 70 {
			score = 70
		}
		flags = append(flags, "computer_permission")
	case "runtime_permission":
		cmdLine := strings.TrimSpace(firstNonEmptyStr(in.Command, in.Input))
		if cmdLine != "" {
			if shellMetacharRe.MatchString(cmdLine) || findMutatingRe.MatchString(cmdLine) {
				if score < 68 {
					score = 68
				}
				flags = append(flags, "shell_compound_or_mutating")
				addBullet(i18n.T("edge.triage.bullet.shell_compound"))
			} else if score < 30 && strings.TrimSpace(in.Script) == "" && strings.TrimSpace(in.Patch) == "" {
				isReadOnly := false
				for _, re := range safeReadOnlyPatterns {
					if re.MatchString(cmdLine) {
						isReadOnly = true
						break
					}
				}
				if isReadOnly {
					score = 12
					addBullet(i18n.T("edge.triage.bullet.read_only"))
				} else if strings.Contains(strings.ToLower(in.Tool), "gui") || strings.Contains(strings.ToLower(in.Tool), "click") {
					score = 36
					addBullet(i18n.Tf("edge.triage.bullet.gui_app", map[string]any{
						"app": nonEmptyStr(in.App, "UI"),
					}))
				}
			}
		}
	case "herdr_prompt":
		if strings.TrimSpace(in.Cwd) != "" && len(bullets) < 3 {
			addBullet(i18n.Tf("edge.triage.bullet.workspace", map[string]any{
				"path": compactPath(in.Cwd),
			}))
		}
		if strings.Contains(strings.ToLower(in.Prompt), "dry-run") && !strings.Contains(strings.ToLower(in.Prompt), "apply") {
			if score < 25 {
				score = 15
				addBullet(i18n.T("edge.triage.bullet.dry_run"))
			}
		} else if score < 30 {
			score = 32
			addBullet(i18n.T("edge.triage.bullet.terminal_wait"))
		}
	case "question", "room_creation", "profile_setup_apps", "profile_setup_sources":
		if score < 20 {
			score = 15
			addBullet(i18n.T("edge.triage.bullet.low_impact"))
		}
	case "agent_change":
		if promptFieldRe.MatchString(in.Input) {
			if score < 70 {
				score = 70
			}
			flags = append(flags, "agent_prompt_change")
			addBullet(i18n.T("edge.triage.bullet.agent_prompt_change"))
		} else if score < 42 {
			score = 42
			addBullet(i18n.T("edge.triage.bullet.agent_config_change"))
		}
	case "external_access_request":
		if score < 70 {
			score = 70
		}
		flags = append(flags, "external_access_request")
		addBullet(i18n.Tf("edge.triage.bullet.external_access", map[string]any{
			"app": i18n.ExternalProviderLabel(nonEmptyStr(in.App, "external")),
		}))
	}

	// Ensure 1..3 concise bullets always exist.
	if len(bullets) == 0 {
		if score <= 25 {
			addBullet(i18n.T("edge.triage.bullet.safe_default"))
		} else {
			addBullet(i18n.T("edge.triage.bullet.review_default"))
		}
	}
	if len(bullets) > 3 {
		bullets = bullets[:3]
	}

	risk := RiskSafe
	if score >= 65 {
		risk = RiskHigh
	} else if score >= 30 {
		risk = RiskReview
	}

	return DecisionTriageResult{
		Risk:    risk,
		Score:   score,
		Bullets: bullets,
		Flags:   flags,
		Backend: BackendBuiltin,
	}
}

func analyzePatchRisk(patch string) (files, added, deleted int, touchesSensitive bool) {
	seenFiles := map[string]struct{}{}
	sensitiveFileRe := regexp.MustCompile(`(?i)(?:auth|secret|token|security|password|\.env|permission|key|cert|sudo|policy)`)
	for _, line := range strings.Split(patch, "\n") {
		switch {
		case strings.HasPrefix(line, "+++ b/"), strings.HasPrefix(line, "+++ "):
			path := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(line, "+++ b/"), "+++ "))
			if path != "" && path != "/dev/null" {
				seenFiles[path] = struct{}{}
				if sensitiveFileRe.MatchString(path) {
					touchesSensitive = true
				}
			}
		case strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++"):
			added++
		case strings.HasPrefix(line, "-") && !strings.HasPrefix(line, "---"):
			deleted++
		}
	}
	return len(seenFiles), added, deleted, touchesSensitive
}
