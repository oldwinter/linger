package edgemodel

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
)

func (m *EdgeModel) buildScenarioTextRequest(modelID ModelID, systemPrompt, userPrompt string, maxTokens int, temperature float32) TextRequest {
	hint := m.resolveModelFamilyHint(modelID, "")
	thinking := ThinkingDefault
	if IsQwen3ModelHint(string(modelID), hint) {
		thinking = ThinkingDisabled
	}
	return m.prepareRequestWithTemplate(TextRequest{
		Model:        modelID,
		ModelFamily:  hint,
		SystemPrompt: systemPrompt,
		Prompt:       userPrompt,
		MaxTokens:    maxTokens,
		Temperature:  temperature,
		ThinkingMode: thinking,
	})
}

func cleanScenarioCompletion(raw string, stops []string) string {
	s := StripThinkingBlock(raw)
	s = truncateAtEarliestStop(s, stops)
	return strings.TrimSpace(s)
}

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
		req := m.buildScenarioTextRequest(
			ModelTinyText05B,
			"Return strict JSON {\"title\":\"...\",\"cleaned_text\":\"...\",\"tags\":[\"...\"],\"todos\":[\"...\"]} for this mobile voice note.",
			trimmed,
			280,
			0.1,
		)
		resp, err := bridge.GenerateText(bCtx, req)
		cleanedResp := cleanScenarioCompletion(resp.Text, req.Stop)
		if err == nil && cleanedResp != "" {
			var parsed struct {
				Title       string   `json:"title"`
				CleanedText string   `json:"cleaned_text"`
				Tags        []string `json:"tags"`
				Todos       []string `json:"todos"`
			}
			if json.Unmarshal([]byte(extractJSONBlock(cleanedResp)), &parsed) == nil && strings.TrimSpace(parsed.Title) != "" {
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
		req := m.buildScenarioTextRequest(
			ModelEdgeChat15B,
			"You are Mini Emergency Another Me running offline on a phone. Answer ONLY from the numbered local cache sources below; cite [1], [2], etc. Never invent facts outside the provided sources.",
			"Question: "+q+"\n\nLocal cache sources:\n"+ctxBuf.String(),
			240,
			0.1,
		)
		resp, err := bridge.GenerateText(bCtx, req)
		cleanedResp := cleanScenarioCompletion(resp.Text, req.Stop)
		if err == nil && cleanedResp != "" {
			answer = cleanedResp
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

// StreamOfflineEmergency answers an offline user question grounded in local
// SQLite cached records, streaming incremental tokens over loopback SSE when
// ModelEdgeChat15B is active on the local bridge and falling back cleanly to
// deterministic grounded synthesis when offline or throttled by guardrails.
func (m *EdgeModel) StreamOfflineEmergency(ctx context.Context, question string, grounding []GroundingItem, onDelta TextStreamCallback) (EmergencyAnswer, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return EmergencyAnswer{}, err
	}
	start := time.Now()
	q := strings.TrimSpace(question)
	if q == "" {
		return EmergencyAnswer{
			Backend:   BackendBuiltin,
			LatencyMs: time.Since(start).Milliseconds(),
		}, nil
	}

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
		if onDelta != nil {
			if err := onDelta(TextStreamDelta{
				Delta:        ans,
				FinishReason: "stop",
				Backend:      BackendBuiltin,
				Done:         true,
			}); err != nil {
				return EmergencyAnswer{}, err
			}
		}
		return EmergencyAnswer{
			Question:        q,
			Answer:          ans,
			Grounded:        false,
			HandoffMarkdown: buildEmergencyHandoffMarkdown(q, ans, nil),
			Backend:         BackendBuiltin,
			LatencyMs:       time.Since(start).Milliseconds(),
		}, nil
	}

	var ctxBuf strings.Builder
	for i, c := range cited {
		ctxBuf.WriteString(fmt.Sprintf("[%d] (%s) %s: %s\n", i+1, c.SourceType, c.Title, compactSnippet(c.Snippet, 220)))
	}
	req := m.buildScenarioTextRequest(
		ModelEdgeChat15B,
		"You are Mini Emergency Another Me running offline on a phone. Answer ONLY from the numbered local cache sources below; cite [1], [2], etc. Never invent facts outside the provided sources.",
		"Question: "+q+"\n\nLocal cache sources:\n"+ctxBuf.String(),
		240,
		0.1,
	)

	if bridge, kind, release := m.acquireBridgeForModel(ctx, ModelEdgeChat15B); bridge != nil {
		defer release()
		var resp TextResponse
		var err error
		if streamer, ok := bridge.(TextStreamEngine); ok {
			resp, err = streamer.StreamText(ctx, req, onDelta)
		} else {
			resp, err = bridge.GenerateText(ctx, req)
			if err == nil && onDelta != nil {
				err = onDelta(TextStreamDelta{
					Delta:        resp.Text,
					FinishReason: "stop",
					Model:        resp.Model,
					Backend:      kind,
					Done:         true,
				})
			}
		}
		if err != nil {
			return EmergencyAnswer{}, err
		}
		cleaned := cleanScenarioCompletion(resp.Text, req.Stop)
		if cleaned == "" {
			cleaned = synthesizeGroundedAnswer(q, cited)
		}
		return EmergencyAnswer{
			Question:        q,
			Answer:          cleaned,
			Citations:       cited,
			Grounded:        true,
			HandoffMarkdown: buildEmergencyHandoffMarkdown(q, cleaned, cited),
			Backend:         kind,
			LatencyMs:       time.Since(start).Milliseconds(),
		}, nil
	}

	if err := ctx.Err(); err != nil {
		return EmergencyAnswer{}, err
	}
	fallback := synthesizeGroundedAnswer(q, cited)
	if onDelta != nil {
		if err := onDelta(TextStreamDelta{
			Delta:        fallback,
			FinishReason: "stop",
			Backend:      BackendBuiltin,
			Done:         true,
		}); err != nil {
			return EmergencyAnswer{}, err
		}
	}
	return EmergencyAnswer{
		Question:        q,
		Answer:          fallback,
		Citations:       cited,
		Grounded:        true,
		HandoffMarkdown: buildEmergencyHandoffMarkdown(q, fallback, cited),
		Backend:         BackendBuiltin,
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
