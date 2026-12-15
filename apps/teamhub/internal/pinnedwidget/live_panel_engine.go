package pinnedwidget

import (
	"context"
	"encoding/json"
	"fmt"
	"html"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/wikisync"
)

func scanLivePanelSecrets(source, content string) []wikisync.SecretFinding {
	findings := wikisync.ScanSecretsForGarden(source, content)
	findings = append(findings, agentpackage.ScanContent(source, content)...)
	return findings
}

// BuildSummaryFromPanelSpec derives a compact, secret-free summary_json for mobile cards and lists.
func BuildSummaryFromPanelSpec(spec *LivePanelSpec, lastRefreshedAt *time.Time) Summary {
	if spec == nil {
		return Summary{}
	}
	out := Summary{
		Headline: truncateRunes(spec.Subtitle, MaxSummaryHeadlineRunes),
	}
	if lastRefreshedAt != nil && !lastRefreshedAt.IsZero() {
		out.UpdatedLabel = lastRefreshedAt.UTC().Format("Jan 2 15:04 UTC")
	}
	metrics := make([]SummaryMetric, 0, 4)
	for _, blk := range spec.Blocks {
		switch blk.Kind {
		case BlockKindTodoList:
			doneCount := 0
			for _, it := range blk.Items {
				if it.Done {
					doneCount++
				}
			}
			metrics = append(metrics, SummaryMetric{
				Label: truncateRunes(blk.Title, MaxSummaryLabelRunes),
				Value: fmt.Sprintf("%d/%d", doneCount, len(blk.Items)),
				Tone:  "positive",
			})
		case BlockKindHabitTracker:
			best := 0
			completedToday := 0
			for _, h := range blk.Habits {
				if h.StreakDays > best {
					best = h.StreakDays
				}
				if h.CurrentToday >= h.TargetPerDay {
					completedToday++
				}
			}
			metrics = append(metrics,
				SummaryMetric{Label: "Checked In", Value: fmt.Sprintf("%d/%d", completedToday, len(blk.Habits)), Tone: "positive"},
				SummaryMetric{Label: "Top Streak", Value: fmt.Sprintf("%dd", best), Tone: "neutral"},
			)
		case BlockKindMetricGrid:
			for _, m := range blk.Metrics {
				if len(metrics) >= 4 {
					break
				}
				metrics = append(metrics, SummaryMetric{
					Label: truncateRunes(m.Label, MaxSummaryLabelRunes),
					Value: truncateRunes(m.Value, MaxSummaryValueRunes),
					Tone:  m.Tone,
				})
			}
		case BlockKindActionBar:
			metrics = append(metrics, SummaryMetric{
				Label: "Actions",
				Value: strconv.Itoa(len(blk.Actions)),
				Tone:  "neutral",
			})
		}
		if len(metrics) >= 4 {
			break
		}
	}
	if len(metrics) > 4 {
		metrics = metrics[:4]
	}
	out.Metrics = metrics
	return out
}

// SanitizePanelSpecForShare removes all private references (room IDs, routine IDs, work item IDs,
// prompts, and internal action payloads) and hard-blocks if any credential/secret remains.
func SanitizePanelSpecForShare(title, description string, spec *LivePanelSpec) (*LivePanelSpec, []wikisync.SecretFinding) {
	var findings []wikisync.SecretFinding
	findings = append(findings, scanLivePanelSecrets("share:title", title)...)
	if description != "" {
		findings = append(findings, scanLivePanelSecrets("share:description", description)...)
	}
	if spec == nil {
		return &LivePanelSpec{Version: 1, TemplateKind: TemplateKindCustom, Blocks: []LivePanelBlock{}}, findings
	}
	sanitized := &LivePanelSpec{
		Version:      1,
		TemplateKind: spec.TemplateKind,
		Subtitle:     spec.Subtitle,
		ActiveTab:    spec.ActiveTab,
		ActiveFilter: spec.ActiveFilter,
		Blocks:       make([]LivePanelBlock, 0, len(spec.Blocks)),
	}
	for _, blk := range spec.Blocks {
		copyBlk := LivePanelBlock{
			ID:          blk.ID,
			Kind:        blk.Kind,
			Title:       blk.Title,
			TabKey:      blk.TabKey,
			FilterTags:  append([]string(nil), blk.FilterTags...),
			ChartType:   blk.ChartType,
			Unit:        blk.Unit,
			Body:        blk.Body,
			SourceLabel: blk.SourceLabel,
		}
		switch blk.Kind {
		case BlockKindTodoList:
			copyBlk.SyncWorkItems = false
			copyBlk.Items = make([]LivePanelTodoItem, 0, len(blk.Items))
			for _, it := range blk.Items {
				// Strip internal work_item_id from public shares.
				copyBlk.Items = append(copyBlk.Items, LivePanelTodoItem{
					ID:       it.ID,
					Text:     it.Text,
					Done:     it.Done,
					Priority: it.Priority,
					DueLabel: it.DueLabel,
				})
			}
		case BlockKindHabitTracker:
			copyBlk.Habits = make([]LivePanelHabitItem, 0, len(blk.Habits))
			for _, h := range blk.Habits {
				hCopy := h
				hCopy.History = cloneHabitDays(h.History)
				copyBlk.Habits = append(copyBlk.Habits, hCopy)
			}
		case BlockKindMetricGrid:
			copyBlk.Metrics = append([]LivePanelMetric(nil), blk.Metrics...)
		case BlockKindChart:
			copyBlk.Points = append([]LivePanelChartPoint(nil), blk.Points...)
		case BlockKindActionBar:
			// Strip private routine_id, room_id, skill_id, and prompts from public snapshots.
			copyBlk.Actions = make([]LivePanelAction, 0, len(blk.Actions))
			for _, act := range blk.Actions {
				copyBlk.Actions = append(copyBlk.Actions, LivePanelAction{
					ID:          act.ID,
					Label:       act.Label,
					Description: act.Description,
					ActionKind:  ActionKindRefreshPanel,
					SafetyLevel: ActionSafetyReadOnly,
				})
			}
		}
		sanitized.Blocks = append(sanitized.Blocks, copyBlk)
	}
	if raw, err := json.Marshal(sanitized); err == nil {
		findings = append(findings, scanLivePanelSecrets("share:spec", string(raw))...)
	}
	return sanitized, findings
}

// RenderPanelSpecHTML generates a strictly escaped, script-free, zero-CDN HTML document
// suitable for Desktop floating windows, Mobile cards, and static Public Garden snapshots.
func RenderPanelSpecHTML(title string, spec *LivePanelSpec) string {
	var b strings.Builder
	b.WriteString(`<div class="lp-root" style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:inherit;display:flex;flex-direction:column;gap:12px;">`)
	b.WriteString(`<header style="display:flex;flex-direction:column;gap:4px;border-bottom:1px solid color-mix(in srgb,currentColor 12%,transparent);padding-bottom:8px;">`)
	b.WriteString(`<h2 style="margin:0;font-size:15px;font-weight:600;">`)
	b.WriteString(html.EscapeString(strings.TrimSpace(title)))
	b.WriteString(`</h2>`)
	if spec != nil && strings.TrimSpace(spec.Subtitle) != "" {
		b.WriteString(`<p style="margin:0;font-size:12px;opacity:.75;">`)
		b.WriteString(html.EscapeString(spec.Subtitle))
		b.WriteString(`</p>`)
	}
	b.WriteString(`</header>`)

	if spec != nil {
		for _, blk := range spec.Blocks {
			b.WriteString(`<section data-block-id="`)
			b.WriteString(html.EscapeString(blk.ID))
			b.WriteString(`" style="border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:10px;padding:10px;">`)
			b.WriteString(`<h3 style="margin:0 0 8px 0;font-size:13px;font-weight:600;">`)
			b.WriteString(html.EscapeString(blk.Title))
			b.WriteString(`</h3>`)

			switch blk.Kind {
			case BlockKindTodoList:
				b.WriteString(`<ul style="list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;font-size:13px;">`)
				for _, item := range blk.Items {
					mark := "☐"
					textStyle := ""
					if item.Done {
						mark = "☑"
						textStyle = "text-decoration:line-through;opacity:.65;"
					}
					b.WriteString(`<li style="display:flex;align-items:center;gap:6px;">`)
					b.WriteString(`<span>` + mark + `</span>`)
					b.WriteString(`<span style="` + textStyle + `">`)
					b.WriteString(html.EscapeString(item.Text))
					b.WriteString(`</span></li>`)
				}
				b.WriteString(`</ul>`)

			case BlockKindHabitTracker:
				b.WriteString(`<div style="display:flex;flex-direction:column;gap:8px;font-size:12px;">`)
				for _, h := range blk.Habits {
					pct := 0
					if h.TargetPerDay > 0 {
						pct = min(100, int(math.Round((h.CurrentToday/h.TargetPerDay)*100)))
					}
					b.WriteString(`<div><div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:3px;"><strong>`)
					b.WriteString(html.EscapeString(h.Name))
					b.WriteString(`</strong><span>`)
					b.WriteString(html.EscapeString(fmt.Sprintf("%g/%g %s · %dd streak", h.CurrentToday, h.TargetPerDay, h.Unit, h.StreakDays)))
					b.WriteString(`</span></div>`)
					b.WriteString(`<div style="height:6px;border-radius:999px;background:color-mix(in srgb,currentColor 12%,transparent);overflow:hidden;">`)
					b.WriteString(fmt.Sprintf(`<div style="height:100%%;width:%d%%;background:currentColor;border-radius:999px;"></div>`, pct))
					b.WriteString(`</div></div>`)
				}
				b.WriteString(`</div>`)

			case BlockKindMetricGrid:
				b.WriteString(`<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;">`)
				for _, m := range blk.Metrics {
					b.WriteString(`<div style="border:1px solid color-mix(in srgb,currentColor 10%,transparent);border-radius:8px;padding:8px;">`)
					b.WriteString(`<div style="font-size:11px;opacity:.7;">` + html.EscapeString(m.Label) + `</div>`)
					b.WriteString(`<div style="font-size:16px;font-weight:700;margin-top:2px;">` + html.EscapeString(m.Value) + `</div>`)
					if m.Delta != "" {
						b.WriteString(`<div style="font-size:11px;opacity:.75;">` + html.EscapeString(m.Delta) + `</div>`)
					}
					b.WriteString(`</div>`)
				}
				b.WriteString(`</div>`)

			case BlockKindChart:
				maxVal := 0.0
				for _, pt := range blk.Points {
					if pt.Value > maxVal {
						maxVal = pt.Value
					}
				}
				if maxVal <= 0 {
					maxVal = 1
				}
				b.WriteString(`<div style="display:flex;flex-direction:column;gap:5px;font-size:12px;">`)
				for _, pt := range blk.Points {
					pct := int(math.Round((pt.Value / maxVal) * 100))
					if pct < 0 {
						pct = 0
					}
					b.WriteString(`<div style="display:grid;grid-template-columns:48px 1fr 48px;align-items:center;gap:6px;">`)
					b.WriteString(`<span>` + html.EscapeString(pt.Label) + `</span>`)
					b.WriteString(`<div style="height:8px;border-radius:999px;background:color-mix(in srgb,currentColor 12%,transparent);overflow:hidden;">`)
					b.WriteString(fmt.Sprintf(`<div style="height:100%%;width:%d%%;background:currentColor;border-radius:999px;"></div>`, pct))
					b.WriteString(`</div>`)
					b.WriteString(`<span style="text-align:right;font-variant-numeric:tabular-nums;">` + html.EscapeString(formatFloatCompact(pt.Value)) + `</span>`)
					b.WriteString(`</div>`)
				}
				b.WriteString(`</div>`)

			case BlockKindActionBar:
				b.WriteString(`<div style="display:flex;flex-wrap:wrap;gap:6px;">`)
				for _, act := range blk.Actions {
					b.WriteString(`<span style="display:inline-block;border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:8px;padding:4px 8px;font-size:12px;font-weight:500;">`)
					b.WriteString(html.EscapeString(act.Label))
					b.WriteString(`</span>`)
				}
				b.WriteString(`</div>`)

			case BlockKindMarkdownNote:
				b.WriteString(`<p style="margin:0;white-space:pre-wrap;font-size:12px;line-height:1.5;">`)
				b.WriteString(html.EscapeString(blk.Body))
				b.WriteString(`</p>`)
			}
			b.WriteString(`</section>`)
		}
	}

	b.WriteString(`</div>`)
	return b.String()
}

// RenderPanelSpecMarkdown renders a sanitized, zero-credential Markdown page for Companion Public Garden publishing.
func RenderPanelSpecMarkdown(title, description string, spec *LivePanelSpec) string {
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("title: " + strconv.Quote(strings.TrimSpace(title)) + "\n")
	b.WriteString("publish: true\n")
	b.WriteString("---\n\n")
	b.WriteString("# " + strings.TrimSpace(title) + "\n\n")
	if strings.TrimSpace(description) != "" {
		b.WriteString(strings.TrimSpace(description) + "\n\n")
	}
	if spec == nil {
		return b.String()
	}
	if strings.TrimSpace(spec.Subtitle) != "" {
		b.WriteString("_" + strings.TrimSpace(spec.Subtitle) + "_\n\n")
	}
	for _, blk := range spec.Blocks {
		b.WriteString("## " + blk.Title + "\n\n")
		switch blk.Kind {
		case BlockKindTodoList:
			for _, it := range blk.Items {
				box := "[ ]"
				if it.Done {
					box = "[x]"
				}
				b.WriteString(fmt.Sprintf("- %s %s\n", box, it.Text))
			}
			b.WriteString("\n")
		case BlockKindHabitTracker:
			b.WriteString("| Habit | Progress | Streak | Best |\n| --- | --- | --- | --- |\n")
			for _, h := range blk.Habits {
				b.WriteString(fmt.Sprintf("| %s | %g/%g %s | %dd | %dd |\n",
					escapeMDCell(h.Name), h.CurrentToday, h.TargetPerDay, escapeMDCell(h.Unit), h.StreakDays, h.BestStreak))
			}
			b.WriteString("\n")
		case BlockKindMetricGrid:
			b.WriteString("| Metric | Value | Delta |\n| --- | --- | --- |\n")
			for _, m := range blk.Metrics {
				b.WriteString(fmt.Sprintf("| %s | %s | %s |\n", escapeMDCell(m.Label), escapeMDCell(m.Value), escapeMDCell(m.Delta)))
			}
			b.WriteString("\n")
		case BlockKindChart:
			b.WriteString("| Label | Value | Note |\n| --- | --- | --- |\n")
			for _, pt := range blk.Points {
				b.WriteString(fmt.Sprintf("| %s | %s %s | %s |\n",
					escapeMDCell(pt.Label), formatFloatCompact(pt.Value), escapeMDCell(blk.Unit), escapeMDCell(pt.Note)))
			}
			b.WriteString("\n")
		case BlockKindActionBar:
			for _, act := range blk.Actions {
				b.WriteString("- **" + act.Label + "**")
				if act.Description != "" {
					b.WriteString(": " + act.Description)
				}
				b.WriteString("\n")
			}
			b.WriteString("\n")
		case BlockKindMarkdownNote:
			b.WriteString(blk.Body + "\n\n")
		}
	}
	return b.String()
}

func escapeMDCell(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(strings.TrimSpace(s), "|", "\\|"), "\n", " ")
}

func formatFloatCompact(v float64) string {
	return strconv.FormatFloat(v, 'f', -1, 64)
}

// ClonePanelSpec returns an independent deep copy of a LivePanelSpec so partial edits never mutate callers.
func ClonePanelSpec(spec *LivePanelSpec) *LivePanelSpec {
	if spec == nil {
		return nil
	}
	raw, err := json.Marshal(spec)
	if err != nil {
		return nil
	}
	var out LivePanelSpec
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil
	}
	return &out
}

// ApplyBlockReply performs surgical single-block revision or data drilldown on one target block,
// guaranteeing every sibling block and its historical state remain byte-for-byte preserved.
func ApplyBlockReply(
	ctx context.Context,
	spec *LivePanelSpec,
	panelTitle string,
	input BlockReplyInput,
	completer agentpackage.PreviewCompleter,
	replyID string,
	now time.Time,
) (*LivePanelSpec, LivePanelBlockReply, bool, error) {
	if spec == nil {
		return nil, LivePanelBlockReply{}, false, ErrBlockNotFound
	}
	prompt := strings.TrimSpace(input.Prompt)
	if prompt == "" {
		return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: prompt is required", ErrInvalidInput)
	}
	if err := validateMultilineField("reply.prompt", prompt, 600); err != nil {
		return nil, LivePanelBlockReply{}, false, err
	}
	if findings := scanLivePanelSecrets("reply:prompt", prompt); len(findings) > 0 {
		return nil, LivePanelBlockReply{}, false, &SecretBlockedError{Findings: findings}
	}
	blockID := strings.TrimSpace(input.BlockID)
	nextSpec := ClonePanelSpec(spec)
	targetIdx := -1
	for i := range nextSpec.Blocks {
		if nextSpec.Blocks[i].ID == blockID {
			targetIdx = i
			break
		}
	}
	if targetIdx < 0 {
		return nil, LivePanelBlockReply{}, false, ErrBlockNotFound
	}
	mode := strings.TrimSpace(input.Mode)
	if mode == "" {
		mode = "auto"
	}
	if mode != "auto" && mode != "revise" && mode != "answer" {
		return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: reply mode must be auto, revise, or answer", ErrInvalidInput)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}

	target := nextSpec.Blocks[targetIdx]
	revised := false
	replyMode := "answer"
	answer := ""
	source := "structured_engine"

	// 1. Explicit structured operation (deterministic, language-independent).
	if input.Operation != nil {
		op := input.Operation
		switch op.Kind {
		case "set_chart_type":
			if target.Kind != BlockKindChart {
				return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: set_chart_type applies only to chart blocks", ErrInvalidInput)
			}
			ct := strings.TrimSpace(op.ChartType)
			if ct != ChartTypeLine && ct != ChartTypeBar && ct != ChartTypeArea && ct != ChartTypeTable {
				return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: invalid chart_type", ErrInvalidInput)
			}
			target.ChartType = ct
			revised = true
			replyMode = "revise"
			answer = fmt.Sprintf("Updated %q visualization to %s chart while preserving all %d data points and sibling modules.", target.Title, ct, len(target.Points))

		case "analyze_data":
			replyMode = "answer"
			answer = buildStructuredBlockAnalysis(target)

		case "add_todo":
			if target.Kind != BlockKindTodoList {
				return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: add_todo applies only to todo_list blocks", ErrInvalidInput)
			}
			todoText := strings.TrimSpace(op.TodoText)
			if todoText == "" {
				todoText = truncateRunes(prompt, 200)
			}
			prio := strings.TrimSpace(op.TodoPriority)
			if prio == "" {
				prio = "medium"
			}
			if len(target.Items) >= MaxTodosPerBlock {
				return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: todo_list has reached maximum capacity", ErrInvalidInput)
			}
			target.Items = append(target.Items, LivePanelTodoItem{
				ID:       fmt.Sprintf("todo_%d", now.UnixNano()),
				Text:     truncateRunes(todoText, 240),
				Done:     false,
				Priority: prio,
				DueLabel: "Today",
			})
			revised = true
			replyMode = "revise"
			answer = fmt.Sprintf("Added %q to %q.", truncateRunes(todoText, 80), target.Title)

		case "clear_completed_todos":
			if target.Kind != BlockKindTodoList {
				return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: clear_completed_todos applies only to todo_list blocks", ErrInvalidInput)
			}
			kept := make([]LivePanelTodoItem, 0, len(target.Items))
			removed := 0
			for _, it := range target.Items {
				if it.Done {
					removed++
					continue
				}
				kept = append(kept, it)
			}
			target.Items = kept
			revised = removed > 0
			replyMode = "revise"
			answer = fmt.Sprintf("Cleared %d completed item(s) from %q; %d remaining.", removed, target.Title, len(kept))

		case "update_title":
			newTitle := strings.TrimSpace(op.Title)
			if newTitle == "" {
				return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: operation.title is required", ErrInvalidInput)
			}
			target.Title = truncateRunes(newTitle, MaxTitleRunes)
			revised = true
			replyMode = "revise"
			answer = fmt.Sprintf("Renamed module to %q.", target.Title)

		case "append_note":
			if target.Kind != BlockKindMarkdownNote {
				return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: append_note applies only to markdown_note blocks", ErrInvalidInput)
			}
			addition := strings.TrimSpace(op.NoteAppend)
			if addition == "" {
				addition = prompt
			}
			if target.Body != "" {
				target.Body = truncateRunes(target.Body+"\n"+addition, 4000)
			} else {
				target.Body = truncateRunes(addition, 4000)
			}
			revised = true
			replyMode = "revise"
			answer = fmt.Sprintf("Appended note update to %q.", target.Title)

		case "set_habit_target":
			if target.Kind != BlockKindHabitTracker || op.TargetPerDay == nil {
				return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: set_habit_target requires a habit_tracker block and target_per_day", ErrInvalidInput)
			}
			updatedHabit := ""
			for i := range target.Habits {
				if op.HabitID == "" || target.Habits[i].ID == op.HabitID {
					target.Habits[i].TargetPerDay = *op.TargetPerDay
					updatedHabit = target.Habits[i].Name
					revised = true
					break
				}
			}
			if !revised {
				return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: habit was not found in block", ErrInvalidInput)
			}
			replyMode = "revise"
			answer = fmt.Sprintf("Updated daily target for %q to %g.", updatedHabit, *op.TargetPerDay)

		default:
			return nil, LivePanelBlockReply{}, false, fmt.Errorf("%w: unsupported reply operation %q", ErrInvalidInput, op.Kind)
		}
	} else if completer != nil {
		// 2. Local loopback model completion returning strict structured JSON for the single target block.
		if llmBlock, llmMode, llmAnswer, ok := tryLocalModelBlockReply(ctx, completer, panelTitle, target, prompt, mode); ok {
			source = "local_model"
			replyMode = llmMode
			answer = llmAnswer
			if llmMode == "revise" && llmBlock != nil {
				llmBlock.ID = target.ID
				llmBlock.Replies = target.Replies
				if validated, valErr := validatePanelBlock(*llmBlock); valErr == nil {
					target = validated
					revised = true
				}
			}
		}
	}

	// 3. Deterministic structured fallback when no local model responded.
	if answer == "" {
		if mode == "revise" && target.Kind == BlockKindMarkdownNote {
			if target.Body != "" {
				target.Body = truncateRunes(target.Body+"\n\n"+prompt, 4000)
			} else {
				target.Body = truncateRunes(prompt, 4000)
			}
			revised = true
			replyMode = "revise"
			answer = fmt.Sprintf("Recorded your revision directly on %q.", target.Title)
		} else {
			replyMode = "answer"
			answer = buildStructuredBlockAnalysis(target)
		}
	}

	reply := LivePanelBlockReply{
		ID:              replyID,
		Prompt:          prompt,
		Mode:            replyMode,
		Answer:          truncateRunes(answer, 2000),
		AssistantSource: source,
		CreatedAt:       now.UTC(),
	}
	target.Replies = append(target.Replies, reply)
	if len(target.Replies) > MaxRepliesPerBlock {
		target.Replies = target.Replies[len(target.Replies)-MaxRepliesPerBlock:]
	}
	nextSpec.Blocks[targetIdx] = target

	_, validatedSpec, err := ValidateAndEncodePanelSpec(nextSpec)
	if err != nil {
		return nil, LivePanelBlockReply{}, false, err
	}
	return validatedSpec, reply, revised, nil
}

func buildStructuredBlockAnalysis(block LivePanelBlock) string {
	switch block.Kind {
	case BlockKindChart:
		if len(block.Points) == 0 {
			return fmt.Sprintf("%q currently has no data points.", block.Title)
		}
		maxPt := block.Points[0]
		minPt := block.Points[0]
		sum := 0.0
		for _, pt := range block.Points {
			sum += pt.Value
			if pt.Value > maxPt.Value {
				maxPt = pt
			}
			if pt.Value < minPt.Value {
				minPt = pt
			}
		}
		avg := sum / float64(len(block.Points))
		unitSuffix := ""
		if block.Unit != "" {
			unitSuffix = " " + block.Unit
		}
		note := ""
		if maxPt.Note != "" {
			note = " (" + maxPt.Note + ")"
		}
		return fmt.Sprintf("%q (%s chart, %d points): highest was %s at %s%s%s; lowest was %s at %s%s; average %.1f%s; total %s%s.",
			block.Title, block.ChartType, len(block.Points),
			maxPt.Label, formatFloatCompact(maxPt.Value), unitSuffix, note,
			minPt.Label, formatFloatCompact(minPt.Value), unitSuffix,
			avg, unitSuffix, formatFloatCompact(sum), unitSuffix)

	case BlockKindHabitTracker:
		if len(block.Habits) == 0 {
			return fmt.Sprintf("%q has no habits tracked yet.", block.Title)
		}
		doneToday := 0
		top := block.Habits[0]
		for _, h := range block.Habits {
			if h.CurrentToday >= h.TargetPerDay {
				doneToday++
			}
			if h.StreakDays > top.StreakDays {
				top = h
			}
		}
		return fmt.Sprintf("%q: %d of %d habits completed today. Longest active streak is %q at %d day(s) (best: %d day(s)).",
			block.Title, doneToday, len(block.Habits), top.Name, top.StreakDays, top.BestStreak)

	case BlockKindTodoList:
		done := 0
		highOpen := 0
		for _, it := range block.Items {
			if it.Done {
				done++
			} else if it.Priority == "high" {
				highOpen++
			}
		}
		remaining := len(block.Items) - done
		return fmt.Sprintf("%q: %d completed, %d remaining (%d high priority).", block.Title, done, remaining, highOpen)

	case BlockKindMetricGrid:
		if len(block.Metrics) == 0 {
			return fmt.Sprintf("%q has no KPI tiles yet.", block.Title)
		}
		parts := make([]string, 0, len(block.Metrics))
		for _, m := range block.Metrics {
			parts = append(parts, fmt.Sprintf("%s=%s", m.Label, m.Value))
		}
		return fmt.Sprintf("%q metrics snapshot: %s.", block.Title, strings.Join(parts, ", "))

	case BlockKindActionBar:
		readOnly := 0
		approval := 0
		for _, a := range block.Actions {
			if a.SafetyLevel == ActionSafetyReadOnly {
				readOnly++
			} else {
				approval++
			}
		}
		return fmt.Sprintf("%q contains %d action(s): %d read-only and %d approval-guarded.", block.Title, len(block.Actions), readOnly, approval)

	default:
		lines := strings.Split(strings.TrimSpace(block.Body), "\n")
		return fmt.Sprintf("%q summary: %d line(s), %d characters.", block.Title, len(lines), utf8.RuneCountInString(block.Body))
	}
}

type llmBlockReplyPayload struct {
	Mode         string          `json:"mode"`
	Answer       string          `json:"answer"`
	RevisedBlock *LivePanelBlock `json:"revised_block,omitempty"`
}

func tryLocalModelBlockReply(
	ctx context.Context,
	completer agentpackage.PreviewCompleter,
	panelTitle string,
	target LivePanelBlock,
	prompt string,
	requestedMode string,
) (*LivePanelBlock, string, string, bool) {
	if completer == nil {
		return nil, "", "", false
	}
	blockCopy := target
	blockCopy.Replies = nil
	blockJSON, err := json.Marshal(blockCopy)
	if err != nil {
		return nil, "", "", false
	}
	sys := "You revise or analyze ONE single JSON block from a LingerX Live Panel. Return ONLY valid JSON matching {\"mode\":\"revise\"|\"answer\",\"answer\":\"concise explanation\",\"revised_block\":<optional full block JSON preserving id and kind>}. Never output scripts, external URLs, or secrets."
	userMsg := fmt.Sprintf("Panel title: %s\nRequested mode: %s\nTarget block JSON:\n%s\n\nUser request:\n%s",
		panelTitle, requestedMode, string(blockJSON), prompt)
	raw, err := completer.Complete(ctx, agentpackage.PreviewCompletionRequest{
		SystemPrompt: sys,
		Messages:     []agentpackage.PreviewMessage{{Role: "user", Content: userMsg}},
		MaxTokens:    768,
	})
	if err != nil || strings.TrimSpace(raw) == "" {
		return nil, "", "", false
	}
	trimmed := extractJSONObject(raw)
	if trimmed == "" {
		return nil, "", "", false
	}
	var parsed llmBlockReplyPayload
	if err := json.Unmarshal([]byte(trimmed), &parsed); err != nil {
		return nil, "", "", false
	}
	mode := strings.TrimSpace(parsed.Mode)
	if mode != "revise" && mode != "answer" {
		if parsed.RevisedBlock != nil {
			mode = "revise"
		} else {
			mode = "answer"
		}
	}
	if requestedMode == "answer" {
		mode = "answer"
		parsed.RevisedBlock = nil
	}
	ans := strings.TrimSpace(parsed.Answer)
	if ans == "" {
		return nil, "", "", false
	}
	if len(scanLivePanelSecrets("reply:llm", trimmed)) > 0 {
		return nil, "", "", false
	}
	return parsed.RevisedBlock, mode, ans, true
}

// TryLocalModelGenerateSpec attempts to synthesize a LivePanelSpec from a natural-language prompt
// via the local loopback completer, falling back cleanly if unavailable or invalid.
func TryLocalModelGenerateSpec(
	ctx context.Context,
	completer agentpackage.PreviewCompleter,
	templateKind string,
	prompt string,
) (*LivePanelSpec, string, bool) {
	if completer == nil || strings.TrimSpace(prompt) == "" {
		return nil, "", false
	}
	sys := "You generate a declarative LingerX Live Panel JSON object. Return ONLY valid JSON matching {\"title\":\"short title\",\"spec\":{\"version\":1,\"template_kind\":\"custom\"|\"daily_todo\"|\"habit_tracker\"|\"briefing_dashboard\"|\"quick_actions\",\"subtitle\":\"...\",\"blocks\":[...]}}. Valid block kinds: todo_list, habit_tracker, metric_grid, chart, action_bar, markdown_note. Never include scripts, external URLs, or secrets."
	userMsg := fmt.Sprintf("Preferred template_kind: %s\nUser request: %s", templateKind, strings.TrimSpace(prompt))
	raw, err := completer.Complete(ctx, agentpackage.PreviewCompletionRequest{
		SystemPrompt: sys,
		Messages:     []agentpackage.PreviewMessage{{Role: "user", Content: userMsg}},
		MaxTokens:    1024,
	})
	if err != nil || strings.TrimSpace(raw) == "" {
		return nil, "", false
	}
	trimmed := extractJSONObject(raw)
	if trimmed == "" {
		return nil, "", false
	}
	var payload struct {
		Title string         `json:"title"`
		Spec  *LivePanelSpec `json:"spec"`
	}
	if err := json.Unmarshal([]byte(trimmed), &payload); err != nil || payload.Spec == nil {
		return nil, "", false
	}
	payload.Spec.Version = 1
	payload.Spec.SourcePrompt = sanitizeMultilineText(prompt, 1000)
	_, validated, err := ValidateAndEncodePanelSpec(payload.Spec)
	if err != nil {
		return nil, "", false
	}
	return validated, strings.TrimSpace(payload.Title), true
}

func extractJSONObject(raw string) string {
	s := strings.TrimSpace(raw)
	if idx := strings.IndexByte(s, '{'); idx >= 0 {
		s = s[idx:]
	} else {
		return ""
	}
	if idx := strings.LastIndexByte(s, '}'); idx >= 0 {
		return s[:idx+1]
	}
	return ""
}
