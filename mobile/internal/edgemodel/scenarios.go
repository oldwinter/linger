package edgemodel

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

// --- Scenario A: Offline Voice-to-Structured Pocket Notes ---

var (
	fillerPhraseRe = regexp.MustCompile(`(?i)\b(?:you know|i mean|sort of|kind of|so yeah|actually|basically|literally|honestly|umm+|uhh+|um|uh|er|ah)\b[,\s]*`)
	multiSpaceRe   = regexp.MustCompile(`[ \t]{2,}`)
	explicitTagRe  = regexp.MustCompile(`(?:^|\s)#([a-zA-Z0-9][a-zA-Z0-9_-]{1,28})`)
	todoPrefixRe   = regexp.MustCompile(`(?i)^(?:-\s*\[\s*\]\s*|todo[:\s-]+|action(?:\s+item)?[:\s-]+|remember\s+to\s+|don't\s+forget\s+to\s+|dont\s+forget\s+to\s+|need\s+to\s+|needs\s+to\s+|must\s+|should\s+|please\s+|follow\s+up\s+(?:with|on)\s+|make\s+sure\s+to\s+)`)
	imperativeRe   = regexp.MustCompile(`(?i)^(?:send|email|call|ping|ask|schedule|book|review|fix|update|deploy|ship|check|verify|rotate|buy|order|prepare|draft|write|finish|sync|share|audit|test|create|merge|clean|backup)\b`)
)

// StructurePocketNote transforms raw offline voice dictation or messy scratchpad
// text into a clean titled Markdown note with tags and actionable todo checkboxes.
func (m *EdgeModel) StructurePocketNote(ctx context.Context, rawText string) (StructuredPocketNote, error) {
	start := time.Now()
	trimmed := strings.TrimSpace(rawText)
	if trimmed == "" {
		return StructuredPocketNote{
			Backend:   BackendBuiltin,
			LatencyMs: time.Since(start).Milliseconds(),
		}, nil
	}

	// Deterministic fast pass always runs first so output is guaranteed clean and structured.
	res := structurePocketNoteDeterministic(trimmed)

	// Optional local bridge enrichment when available and within guardrails.
	bCtx, cancel := context.WithTimeout(ctx, 1800*time.Millisecond)
	defer cancel()
	if bridge, kind, release := m.acquireBridgeForModel(bCtx, ModelTinyText05B); bridge != nil {
		defer release()
		resp, err := bridge.GenerateText(bCtx, TextRequest{
			Model:        ModelTinyText05B,
			SystemPrompt: "Return strict JSON {\"title\":\"...\",\"cleaned_text\":\"...\",\"tags\":[\"...\"],\"todos\":[\"...\"]} for this mobile voice note.",
			Prompt:       trimmed,
			MaxTokens:    280,
			Temperature:  0.1,
		})
		if err == nil {
			var parsed struct {
				Title       string   `json:"title"`
				CleanedText string   `json:"cleaned_text"`
				Tags        []string `json:"tags"`
				Todos       []string `json:"todos"`
			}
			if json.Unmarshal([]byte(extractJSONBlock(resp.Text)), &parsed) == nil && strings.TrimSpace(parsed.Title) != "" {
				res.Title = strings.TrimSpace(parsed.Title)
				if strings.TrimSpace(parsed.CleanedText) != "" {
					res.CleanedText = strings.TrimSpace(parsed.CleanedText)
				}
				if len(parsed.Tags) > 0 {
					res.Tags = normalizeTags(parsed.Tags)
				}
				if len(parsed.Todos) > 0 {
					res.Todos = normalizeTodos(parsed.Todos)
				}
				res.Markdown = formatStructuredPocketMarkdown(res.Title, res.CleanedText, res.Todos, res.Tags)
				res.Backend = kind
			}
		}
	}

	res.LatencyMs = time.Since(start).Milliseconds()
	return res, nil
}

func structurePocketNoteDeterministic(raw string) StructuredPocketNote {
	// 1. Capture explicit hashtags before filler cleanup.
	tagSet := map[string]struct{}{}
	var tags []string
	addTag := func(t string) {
		t = strings.ToLower(strings.TrimLeft(strings.TrimSpace(t), "#"))
		if t == "" || len(t) > 28 {
			return
		}
		if _, ok := tagSet[t]; ok {
			return
		}
		tagSet[t] = struct{}{}
		tags = append(tags, t)
	}
	for _, match := range explicitTagRe.FindAllStringSubmatch(raw, -1) {
		if len(match) >= 2 {
			addTag(match[1])
		}
	}

	// 2. Strip spoken filler words & repeated stutters.
	fillersRemoved := len(fillerPhraseRe.FindAllStringIndex(raw, -1))
	cleaned := fillerPhraseRe.ReplaceAllString(raw, " ")
	cleaned, stutters := collapseImmediateRepeats(cleaned)
	fillersRemoved += stutters
	cleaned = normalizeWhitespaceLines(cleaned)

	// 3. Split clauses/sentences to extract actionable todos and prose summary.
	clauses := splitNoteClauses(cleaned)
	var todos []string
	todoSeen := map[string]struct{}{}
	addTodo := func(item string) {
		item = strings.TrimSpace(strings.TrimRight(item, ".,;"))
		item = capitalizeFirst(item)
		if len(item) < 3 {
			return
		}
		key := strings.ToLower(item)
		if _, ok := todoSeen[key]; ok {
			return
		}
		todoSeen[key] = struct{}{}
		todos = append(todos, item)
	}

	var proseClauses []string
	for _, clause := range clauses {
		c := strings.TrimSpace(clause)
		if c == "" {
			continue
		}
		if loc := todoPrefixRe.FindStringIndex(c); loc != nil {
			action := strings.TrimSpace(c[loc[1]:])
			// Preserve "Follow up with ..." phrasing cleanly.
			low := strings.ToLower(c)
			if strings.HasPrefix(low, "follow up ") {
				action = c
			}
			addTodo(action)
			continue
		}
		if imperativeRe.MatchString(c) {
			addTodo(c)
			continue
		}
		proseClauses = append(proseClauses, capitalizeFirst(c))
	}

	cleanedText := strings.Join(proseClauses, ". ")
	if cleanedText != "" && !strings.HasSuffix(cleanedText, ".") && !strings.HasSuffix(cleanedText, "!") && !strings.HasSuffix(cleanedText, "?") {
		cleanedText += "."
	}
	if cleanedText == "" {
		cleanedText = capitalizeFirst(cleaned)
	}

	// 4. Derive a concise title from the first meaningful clause or todo.
	var titleSource string
	if len(proseClauses) > 0 {
		titleSource = proseClauses[0]
	} else if len(todos) > 0 {
		titleSource = todos[0]
	} else {
		titleSource = cleanedText
	}
	title := deriveNoteTitle(titleSource)

	// 5. Infer domain tags from normalized text when fewer than 3 tags exist.
	lowAll := strings.ToLower(cleaned)
	inferredRules := []struct {
		tag      string
		keywords []string
	}{
		{"release", []string{"deploy", "release", "rollout", "launch", "ship", "migration"}},
		{"meeting", []string{"meeting", "standup", "sync", "call", "agenda", "client"}},
		{"security", []string{"token", "tls", "secret", "password", "auth", "rotate", "key"}},
		{"bug", []string{"bug", "crash", "error", "fix", "incident", "hotfix"}},
		{"followup", []string{"follow up", "email", "ping", "reply", "remind"}},
		{"mobile", []string{"ios", "android", "mobile", "phone", "offline", "commute"}},
		{"work", []string{"pr", "review", "sprint", "ticket", "roadmap", "spec"}},
	}
	for _, rule := range inferredRules {
		if len(tags) >= 4 {
			break
		}
		for _, kw := range rule.keywords {
			if strings.Contains(lowAll, kw) {
				addTag(rule.tag)
				break
			}
		}
	}
	if len(tags) == 0 {
		addTag("note")
	}

	md := formatStructuredPocketMarkdown(title, cleanedText, todos, tags)
	return StructuredPocketNote{
		Title:          title,
		CleanedText:    cleanedText,
		Tags:           tags,
		Todos:          todos,
		Markdown:       md,
		RemovedFillers: fillersRemoved,
		Backend:        BackendBuiltin,
	}
}

func formatStructuredPocketMarkdown(title, cleanedText string, todos, tags []string) string {
	var b strings.Builder
	if title != "" {
		b.WriteString("# ")
		b.WriteString(title)
		b.WriteString("\n\n")
	}
	if cleanedText != "" {
		b.WriteString(cleanedText)
		b.WriteString("\n")
	}
	if len(todos) > 0 {
		b.WriteString("\n## Action Items\n")
		for _, td := range todos {
			b.WriteString("- [ ] ")
			b.WriteString(td)
			b.WriteByte('\n')
		}
	}
	if len(tags) > 0 {
		b.WriteString("\n")
		for i, tg := range tags {
			if i > 0 {
				b.WriteByte(' ')
			}
			b.WriteByte('#')
			b.WriteString(tg)
		}
		b.WriteByte('\n')
	}
	return strings.TrimSpace(b.String())
}

func collapseImmediateRepeats(s string) (string, int) {
	words := strings.Fields(s)
	if len(words) < 2 {
		return s, 0
	}
	out := make([]string, 0, len(words))
	removed := 0
	for _, w := range words {
		if len(out) > 0 && strings.EqualFold(strings.Trim(out[len(out)-1], ",.;:"), strings.Trim(w, ",.;:")) {
			removed++
			continue
		}
		out = append(out, w)
	}
	return strings.Join(out, " "), removed
}

func normalizeWhitespaceLines(s string) string {
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		l := strings.TrimSpace(multiSpaceRe.ReplaceAllString(line, " "))
		l = strings.ReplaceAll(l, " ,", ",")
		l = strings.ReplaceAll(l, " .", ".")
		l = strings.TrimLeft(l, ",; ")
		if l != "" {
			out = append(out, l)
		}
	}
	return strings.Join(out, "\n")
}

func splitNoteClauses(s string) []string {
	// Split on newlines, sentence delimiters, and coordinating " and also " / " also " boundaries.
	replacer := strings.NewReplacer(
		"\r\n", "\n",
		"; ", "\n",
		". ", "\n",
		"! ", "\n",
		"? ", "\n",
		" and also ", "\n",
		", also ", "\n",
		" also ", "\n",
		", and remember to ", "\nremember to ",
		" and remember to ", "\nremember to ",
		", and need to ", "\nneed to ",
		" and need to ", "\nneed to ",
		", and don't forget to ", "\ndon't forget to ",
		" and don't forget to ", "\ndon't forget to ",
		", and follow up ", "\nfollow up ",
		" and follow up ", "\nfollow up ",
	)
	expanded := replacer.Replace(s)
	rawLines := strings.Split(expanded, "\n")
	var out []string
	for _, ln := range rawLines {
		ln = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(ln), "- "))
		ln = strings.TrimRight(ln, ".,;")
		if ln != "" {
			out = append(out, ln)
		}
	}
	return out
}

func deriveNoteTitle(src string) string {
	s := strings.TrimSpace(explicitTagRe.ReplaceAllString(src, ""))
	s = strings.Trim(s, "#*:- ")
	words := strings.Fields(s)
	if len(words) == 0 {
		return "Pocket Note"
	}
	if len(words) > 7 {
		words = words[:7]
	}
	title := capitalizeFirst(strings.Join(words, " "))
	if runes := []rune(title); len(runes) > 54 {
		title = strings.TrimSpace(string(runes[:51])) + "..."
	}
	return title
}

func normalizeTags(in []string) []string {
	seen := map[string]struct{}{}
	var out []string
	for _, t := range in {
		t = strings.ToLower(strings.TrimLeft(strings.TrimSpace(t), "#"))
		if t == "" {
			continue
		}
		if _, ok := seen[t]; !ok {
			seen[t] = struct{}{}
			out = append(out, t)
		}
	}
	return out
}

func normalizeTodos(in []string) []string {
	seen := map[string]struct{}{}
	var out []string
	for _, t := range in {
		t = capitalizeFirst(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(t), "- [ ]")))
		if t == "" {
			continue
		}
		k := strings.ToLower(t)
		if _, ok := seen[k]; !ok {
			seen[k] = struct{}{}
			out = append(out, t)
		}
	}
	return out
}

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
			resp, err := bridge.GenerateText(bCtx, TextRequest{
				Model:        ModelTinyText05B,
				SystemPrompt: "Summarize the safety risk in 1 short sentence (<=90 chars) for a mobile approval card.",
				Prompt:       strings.TrimSpace(in.Title + "\n" + in.Command + "\n" + in.Input + "\n" + in.Prompt),
				MaxTokens:    48,
				Temperature:  0.0,
			})
			if err == nil && strings.TrimSpace(resp.Text) != "" {
				summary := strings.TrimSpace(strings.Split(resp.Text, "\n")[0])
				if runes := []rune(summary); len(runes) > 110 {
					summary = strings.TrimSpace(string(runes[:107])) + "..."
				}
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

// --- Scenario D: Pre-Send Polish & Local Secret Guard ---

type secretRule struct {
	kind     string
	label    string
	severity string
	re       *regexp.Regexp
}

var secretRules = []secretRule{
	{"private_key", "Private Key", "high", regexp.MustCompile(`-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----`)},
	{"openai_key", "OpenAI API Key", "high", regexp.MustCompile(`\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b`)},
	{"anthropic_key", "Anthropic API Key", "high", regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{16,}\b`)},
	{"github_token", "GitHub Token", "high", regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b`)},
	{"aws_access_key", "AWS Access Key", "high", regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`)},
	{"slack_token", "Slack Token", "high", regexp.MustCompile(`\bxox[baprs]-[A-Za-z0-9-]{10,}\b`)},
	{"google_api_key", "Google API Key", "high", regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}\b`)},
	{"stripe_key", "Stripe Live Key", "high", regexp.MustCompile(`\b(?:sk|rk)_live_[0-9a-zA-Z]{16,}\b`)},
	{"companion_token", "LingerX Companion Token", "high", regexp.MustCompile(`\blmc_[A-Za-z0-9_-]{16,}\b`)},
	{"jwt_token", "JWT Bearer Token", "high", regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)},
	{"bearer_header", "Bearer Authorization", "high", regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b`)},
	{"credential_url", "Credential URL", "high", regexp.MustCompile(`\b(?:postgres|postgresql|mysql|mongodb|redis|https?)://[^/\s:@]+:[^/\s@]{4,}@[^\s]+`)},
	{"generic_secret", "Secret Assignment", "medium", regexp.MustCompile(`(?i)\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|db_pass)\s*[:=]\s*["']?[^\s"']{8,}["']?`)},
}

//nolint:misspell // intentional mobile typo correction dictionary keys
var mobileTypoDict = map[string]string{
	"teh":         "the",
	"becuase":     "because",
	"beacuse":     "because",
	"thier":       "their",
	"recieve":     "receive",
	"seperate":    "separate",
	"occured":     "occurred",
	"definately":  "definitely",
	"acheive":     "achieve",
	"untill":      "until",
	"wierd":       "weird",
	"adress":      "address",
	"enviroment":  "environment",
	"deply":       "deploy",
	"deployemnt":  "deployment",
	"dont":        "don't",
	"cant":        "can't",
	"wont":        "won't",
	"didnt":       "didn't",
	"doesnt":      "doesn't",
	"isnt":        "isn't",
	"arent":       "aren't",
	"wasnt":       "wasn't",
	"werent":      "weren't",
	"shouldnt":    "shouldn't",
	"wouldnt":     "wouldn't",
	"couldnt":     "couldn't",
	"im":          "I'm",
	"ive":         "I've",
	"id":          "id",
	"thats":       "that's",
	"theres":      "there's",
	"lets":        "let's",
	"pls":         "please",
	"plz":         "please",
	"thx":         "thanks",
	"tommorrow":   "tomorrow",
	"tomorow":     "tomorrow",
	"calender":    "calendar",
	"mesage":      "message",
	"repsonse":    "response",
	"permisson":   "permission",
	"docuemnt":    "document",
	"succesfully": "successfully",
}

// GuardAndPolishDraft checks an outgoing chat draft locally for accidental secrets
// and produces both a redacted copy and an offline typo/punctuation polish suggestion.
func (m *EdgeModel) GuardAndPolishDraft(ctx context.Context, draft string) (DraftGuardResult, error) {
	start := time.Now()
	prefs := m.Preferences()
	findings := detectSecrets(draft)
	redacted := redactSecrets(draft, findings)
	polished, notes := polishDraftOffline(draft)

	backend := BackendBuiltin
	// Never send a draft containing detected secrets even to a local bridge unless redacted.
	if len(findings) == 0 && strings.TrimSpace(draft) != "" {
		bCtx, cancel := context.WithTimeout(ctx, 1600*time.Millisecond)
		defer cancel()
		if bridge, kind, release := m.acquireBridgeForModel(bCtx, ModelTinyText05B); bridge != nil {
			defer release()
			resp, err := bridge.GenerateText(bCtx, TextRequest{
				Model:        ModelTinyText05B,
				SystemPrompt: "Fix typos and polish tone concisely while preserving @mentions, /skills, URLs, and code verbatim. Return only the polished message.",
				Prompt:       draft,
				MaxTokens:    240,
				Temperature:  0.1,
			})
			if err == nil && strings.TrimSpace(resp.Text) != "" {
				polished = strings.TrimSpace(resp.Text)
				backend = kind
				if polished != strings.TrimSpace(draft) && len(notes) == 0 {
					notes = append(notes, "Tone & clarity refined on-device")
				}
			}
		}
	}

	mode := prefs.EffectiveSecretGuardMode()
	blocked := len(findings) > 0 && mode != "warn"
	warnOnly := len(findings) > 0 && mode == "warn"

	return DraftGuardResult{
		Original:      draft,
		Polished:      polished,
		Redacted:      redacted,
		PolishChanged: strings.TrimSpace(polished) != strings.TrimSpace(draft),
		PolishNotes:   notes,
		Findings:      findings,
		Blocked:       blocked,
		WarnOnly:      warnOnly,
		Backend:       backend,
		LatencyMs:     time.Since(start).Milliseconds(),
	}, nil
}

func detectSecrets(text string) []SecretFinding {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	var raw []SecretFinding
	for _, rule := range secretRules {
		locs := rule.re.FindAllStringIndex(text, -1)
		for _, loc := range locs {
			snippet := text[loc[0]:loc[1]]
			raw = append(raw, SecretFinding{
				Kind:     rule.kind,
				Label:    rule.label,
				Masked:   maskSecretValue(snippet),
				Start:    loc[0],
				End:      loc[1],
				Severity: rule.severity,
			})
		}
	}
	if len(raw) == 0 {
		return nil
	}
	// Sort by start offset and drop overlapping lower-priority spans.
	sort.Slice(raw, func(i, j int) bool {
		if raw[i].Start != raw[j].Start {
			return raw[i].Start < raw[j].Start
		}
		return (raw[i].End - raw[i].Start) > (raw[j].End - raw[j].Start)
	})
	var out []SecretFinding
	for _, f := range raw {
		if len(out) > 0 && f.Start < out[len(out)-1].End {
			continue
		}
		out = append(out, f)
	}
	return out
}

func redactSecrets(text string, findings []SecretFinding) string {
	if len(findings) == 0 {
		return text
	}
	var b strings.Builder
	cursor := 0
	for _, f := range findings {
		if f.Start < cursor || f.End > len(text) {
			continue
		}
		b.WriteString(text[cursor:f.Start])
		b.WriteString("[REDACTED:")
		b.WriteString(strings.ToUpper(f.Kind))
		b.WriteByte(']')
		cursor = f.End
	}
	b.WriteString(text[cursor:])
	return b.String()
}

func maskSecretValue(s string) string {
	s = strings.TrimSpace(s)
	if len(s) <= 8 {
		return "****"
	}
	if strings.HasPrefix(s, "-----BEGIN") {
		return "-----BEGIN ... PRIVATE KEY-----"
	}
	return s[:4] + "..." + s[len(s)-4:]
}

func polishDraftOffline(draft string) (string, []string) {
	trimmed := strings.TrimSpace(draft)
	if trimmed == "" {
		return "", nil
	}
	var notes []string
	fixedTypos := 0
	collapsedSpaces := false
	capitalized := false

	// Preserve inline code spans verbatim by splitting on backticks.
	segments := strings.Split(trimmed, "`")
	for si := 0; si < len(segments); si += 2 {
		lines := strings.Split(segments[si], "\n")
		for li, line := range lines {
			origLine := line
			if strings.Contains(line, "  ") {
				line = multiSpaceRe.ReplaceAllString(line, " ")
				if line != origLine {
					collapsedSpaces = true
				}
			}
			tokens := strings.Split(line, " ")
			for ti, tok := range tokens {
				if tok == "" || strings.HasPrefix(tok, "@") || strings.HasPrefix(tok, "/") ||
					strings.HasPrefix(tok, "http://") || strings.HasPrefix(tok, "https://") ||
					strings.Contains(tok, "://") {
					continue
				}
				lead, core, trail := splitPunctuation(tok)
				if core == "" {
					continue
				}
				low := strings.ToLower(core)
				if repl, ok := mobileTypoDict[low]; ok && repl != low {
					tokens[ti] = lead + matchWordCase(core, repl) + trail
					fixedTypos++
				} else if core == "i" && (ti > 0 || len(tokens) > 1) {
					tokens[ti] = lead + "I" + trail
					fixedTypos++
				}
			}
			joined := strings.TrimSpace(strings.Join(tokens, " "))
			if joined != "" && li == 0 && si == 0 && !strings.HasPrefix(joined, "@") && !strings.HasPrefix(joined, "/") && !strings.HasPrefix(joined, "http") {
				capLine := capitalizeFirst(joined)
				if capLine != joined {
					joined = capLine
					capitalized = true
				}
			}
			lines[li] = joined
		}
		segments[si] = strings.Join(lines, "\n")
	}

	out := strings.Join(segments, "`")
	// Add clean terminal period for multi-word plain prose sentences (never touching slash commands or URLs).
	if len(strings.Fields(out)) >= 4 && !strings.HasPrefix(out, "/") && !strings.HasSuffix(out, "`") {
		last := out[len(out)-1]
		if !strings.ContainsRune(".!?:;)\"'", rune(last)) && !strings.Contains(out[maxInt(0, len(out)-20):], "http") {
			out += "."
			notes = append(notes, "Added terminal punctuation")
		}
	}
	if fixedTypos > 0 {
		notes = append(notes, fmt.Sprintf("Fixed %d typo(s)", fixedTypos))
	}
	if collapsedSpaces {
		notes = append(notes, "Normalized extra spacing")
	}
	if capitalized {
		notes = append(notes, "Capitalized sentence start")
	}
	return out, notes
}

func splitPunctuation(tok string) (lead, core, trail string) {
	runes := []rune(tok)
	start := 0
	for start < len(runes) && !unicode.IsLetter(runes[start]) && !unicode.IsDigit(runes[start]) {
		start++
	}
	end := len(runes)
	for end > start && !unicode.IsLetter(runes[end-1]) && !unicode.IsDigit(runes[end-1]) {
		end--
	}
	return string(runes[:start]), string(runes[start:end]), string(runes[end:])
}

func matchWordCase(orig, repl string) string {
	runes := []rune(orig)
	if len(runes) == 0 {
		return repl
	}
	if unicode.IsUpper(runes[0]) && !strings.HasPrefix(repl, "I'") {
		return capitalizeFirst(repl)
	}
	return repl
}

// --- Scenario E: Offline Desktop-Asleep "Mini Emergency Another Me" ---

// AnswerOfflineEmergency answers a quick user question grounded strictly in
// local SQLite cached Memory, Wiki, Routines, Documents, Work Items, and Pocket Notes,
// and generates a structured handoff Markdown note for automatic relay to full
// Another Me once the paired Desktop host reconnects.
func (m *EdgeModel) AnswerOfflineEmergency(ctx context.Context, question string, grounding []GroundingItem) (EmergencyAnswer, error) {
	start := time.Now()
	q := strings.TrimSpace(question)
	if q == "" {
		return EmergencyAnswer{
			Backend:   BackendBuiltin,
			LatencyMs: time.Since(start).Milliseconds(),
		}, nil
	}

	// Keep up to top 4 strongest grounded records.
	cited := make([]GroundingItem, 0, minInt(len(grounding), 4))
	for _, g := range grounding {
		if strings.TrimSpace(g.Title) == "" && strings.TrimSpace(g.Snippet) == "" {
			continue
		}
		cited = append(cited, g)
		if len(cited) >= 4 {
			break
		}
	}

	if len(cited) == 0 {
		ans := "Desktop host is offline and no matching records were found in your local SQLite cache (Memory, Wiki, Routines, or Pocket Notes). Queue a handoff below so full Another Me answers as soon as your Desktop reconnects."
		handoff := buildEmergencyHandoffMarkdown(q, ans, nil)
		return EmergencyAnswer{
			Question:        q,
			Answer:          ans,
			Grounded:        false,
			HandoffMarkdown: handoff,
			Backend:         BackendBuiltin,
			LatencyMs:       time.Since(start).Milliseconds(),
		}, nil
	}

	answer := synthesizeGroundedAnswer(q, cited)
	backend := BackendBuiltin

	bCtx, cancel := context.WithTimeout(ctx, 2200*time.Millisecond)
	defer cancel()
	if bridge, kind, release := m.acquireBridgeForModel(bCtx, ModelEdgeChat15B); bridge != nil {
		defer release()
		var ctxBuf strings.Builder
		for i, c := range cited {
			ctxBuf.WriteString(fmt.Sprintf("[%d] (%s) %s: %s\n", i+1, c.SourceType, c.Title, compactSnippet(c.Snippet, 220)))
		}
		resp, err := bridge.GenerateText(bCtx, TextRequest{
			Model:        ModelEdgeChat15B,
			SystemPrompt: "You are Mini Emergency Another Me running offline on a phone. Answer ONLY from the numbered local cache sources below; cite [1], [2], etc. Never invent facts outside the provided sources.",
			Prompt:       "Question: " + q + "\n\nLocal cache sources:\n" + ctxBuf.String(),
			MaxTokens:    240,
			Temperature:  0.1,
		})
		if err == nil && strings.TrimSpace(resp.Text) != "" {
			answer = strings.TrimSpace(resp.Text)
			backend = kind
		}
	}

	handoff := buildEmergencyHandoffMarkdown(q, answer, cited)
	return EmergencyAnswer{
		Question:        q,
		Answer:          answer,
		Citations:       cited,
		Grounded:        true,
		HandoffMarkdown: handoff,
		Backend:         backend,
		LatencyMs:       time.Since(start).Milliseconds(),
	}, nil
}

func synthesizeGroundedAnswer(question string, cited []GroundingItem) string {
	var b strings.Builder
	b.WriteString(fmt.Sprintf("Based on %d cached local record(s) while Desktop is offline:\n", len(cited)))
	for i, item := range cited {
		src := formatSourceTypeLabel(item.SourceType)
		snip := compactSnippet(item.Snippet, 160)
		if snip == "" {
			snip = item.Title
		}
		b.WriteString(fmt.Sprintf("[%d] %s — %s: %s\n", i+1, src, nonEmptyStr(item.Title, item.SourceID), snip))
	}
	_ = question
	return strings.TrimSpace(b.String())
}

func buildEmergencyHandoffMarkdown(question, localAnswer string, cited []GroundingItem) string {
	var b strings.Builder
	b.WriteString("## Offline Mobile Handoff (Mini Another Me)\n")
	b.WriteString("- **Captured At**: ")
	b.WriteString(time.Now().UTC().Format(time.RFC3339))
	b.WriteString("\n- **Question**: ")
	b.WriteString(question)
	b.WriteString("\n\n### On-Device Grounded Summary\n")
	b.WriteString(localAnswer)
	b.WriteByte('\n')
	if len(cited) > 0 {
		b.WriteString("\n### Local Cache Sources Referenced\n")
		for i, c := range cited {
			b.WriteString(fmt.Sprintf("%d. [%s] %s\n", i+1, formatSourceTypeLabel(c.SourceType), nonEmptyStr(c.Title, c.SourceID)))
		}
	}
	b.WriteString("\nPlease follow up with full Desktop context and latest synced workspace state.")
	return strings.TrimSpace(b.String())
}

func formatSourceTypeLabel(src string) string {
	switch strings.ToLower(strings.TrimSpace(src)) {
	case "memory":
		return "Memory"
	case "wiki":
		return "Wiki"
	case "routine":
		return "Routine"
	case "pocket_note":
		return "Pocket Note"
	case "document":
		return "Document"
	case "work_item":
		return "Work Item"
	case "message":
		return "Message"
	default:
		return "Cache"
	}
}

func compactSnippet(s string, maxChars int) string {
	s = strings.Join(strings.Fields(strings.TrimSpace(s)), " ")
	if maxChars <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxChars {
		return s
	}
	if maxChars == 1 {
		return string(runes[:1])
	}
	return strings.TrimSpace(string(runes[:maxChars-1])) + "..."
}

func compactPath(p string) string {
	p = strings.TrimSpace(p)
	runes := []rune(p)
	if len(runes) <= 44 {
		return p
	}
	return "..." + string(runes[len(runes)-41:])
}

func capitalizeFirst(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	runes := []rune(s)
	runes[0] = unicode.ToUpper(runes[0])
	return string(runes)
}

func extractJSONBlock(s string) string {
	start := strings.IndexByte(s, '{')
	end := strings.LastIndexByte(s, '}')
	if start >= 0 && end > start {
		return s[start : end+1]
	}
	return s
}

func nonEmptyStr(s, fallback string) string {
	if strings.TrimSpace(s) != "" {
		return strings.TrimSpace(s)
	}
	return fallback
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
