package personalpulse

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var (
	dateOnlyHeadingRe       = regexp.MustCompile(`^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{4}\p{Han}\d{1,2}\p{Han}\d{1,2}\p{Han}?|\d{1,2}[-/.]\d{1,2})(?:\s+.*)?$`)
	markdownCheckboxRe      = regexp.MustCompile(`^\[[ xX]\]\s*`)
	goalFooterRe            = regexp.MustCompile(`(?m)\n*\s*Goal:\s+.*?\(goal_[a-zA-Z0-9_]+\)\s*$`)
	goalBoundariesBlockRe   = regexp.MustCompile(`(?s)\n*\s*Goal contract rev #\d+ boundaries:.*$`)
	goalBoundariesBlockZhRe = regexp.MustCompile(`(?s)\n*\s*\x{76ee}\x{6807}\x{6807}\x{51c6}\s*v\d+\s*\x{6267}\x{884c}\x{8fb9}\x{754c}\x{ff1a}.*$`)
	leadingMentionRe        = regexp.MustCompile(`^(?:@[\p{L}\p{N}_.-]+\s+)+`)
	bareURLRe               = regexp.MustCompile(`^https?://\S+$`)
	stopWords               = map[string]struct{}{
		"the": {}, "and": {}, "for": {}, "with": {}, "that": {}, "this": {}, "from": {},
		"into": {}, "your": {}, "have": {}, "will": {}, "been": {}, "about": {}, "before": {},
		"after": {}, "when": {}, "what": {}, "where": {}, "which": {}, "their": {}, "there": {},
		"should": {}, "would": {}, "could": {}, "also": {}, "just": {}, "some": {}, "more": {},
		"than": {}, "then": {}, "them": {}, "they": {}, "here": {}, "need": {}, "needs": {},
		"make": {}, "made": {}, "like": {}, "over": {}, "only": {}, "very": {}, "much": {},
		"local": {}, "note": {}, "notes": {}, "daily": {}, "weekly": {}, "meeting": {},
		"update": {}, "updates": {}, "check": {}, "item": {}, "items": {}, "work": {},
		"goal": {}, "goals": {}, "task": {}, "tasks": {}, "idea": {}, "ideas": {},
	}
	techShortTokens = map[string]struct{}{
		"ai": {}, "ui": {}, "ux": {}, "db": {}, "pr": {}, "ci": {}, "cd": {},
		"go": {}, "ts": {}, "js": {}, "qa": {}, "os": {}, "io": {}, "ml": {},
		"kv": {}, "im": {}, "ip": {}, "v2": {}, "v3": {}, "v4": {},
	}
)

// tokenizeSignalText extracts normalized Latin words/tech acronyms and
// particle-segmented CJK bigrams & short compound phrases so mixed Chinese and
// English workspace signals cluster accurately offline without false collisions.
func tokenizeSignalText(text string) map[string]struct{} {
	tokens := make(map[string]struct{})
	var latinBuf strings.Builder
	var cjkSeg []rune

	flushLatin := func() {
		if latinBuf.Len() == 0 {
			return
		}
		word := strings.ToLower(latinBuf.String())
		latinBuf.Reset()
		if len(word) < 2 {
			return
		}
		if len(word) == 2 {
			if _, ok := techShortTokens[word]; !ok {
				return
			}
			tokens[word] = struct{}{}
			return
		}
		if _, stop := stopWords[word]; stop {
			return
		}
		tokens[word] = struct{}{}
	}
	flushCJK := func() {
		n := len(cjkSeg)
		if n < 2 {
			cjkSeg = cjkSeg[:0]
			return
		}
		// Keep compact 2..4-rune domain phrases intact when not stopwords.
		if n <= 4 {
			phrase := string(cjkSeg)
			if _, stop := cjkStopWords[phrase]; !stop {
				tokens[phrase] = struct{}{}
			}
		}
		for i := 0; i < n-1; i++ {
			bg := string(cjkSeg[i : i+2])
			if _, stop := cjkStopWords[bg]; stop {
				continue
			}
			tokens[bg] = struct{}{}
		}
		// Emit 3-rune phrases for longer domain compounds (3-4 char CJK terms).
		if n >= 3 && n <= 8 {
			for i := 0; i < n-2; i++ {
				tg := string(cjkSeg[i : i+3])
				if _, stop := cjkStopWords[tg]; stop {
					continue
				}
				tokens[tg] = struct{}{}
			}
		}
		cjkSeg = cjkSeg[:0]
	}

	for _, r := range text {
		switch {
		case unicode.Is(unicode.Han, r):
			flushLatin()
			if _, boundary := cjkBoundaryRunes[r]; boundary {
				flushCJK()
				continue
			}
			cjkSeg = append(cjkSeg, r)
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			flushCJK()
			latinBuf.WriteRune(unicode.ToLower(r))
		default:
			flushLatin()
			flushCJK()
		}
	}
	flushLatin()
	flushCJK()
	return tokens
}

// signalSimilarity computes Jaccard similarity, overlap containment
// (shared / min(|a|, |b|)), and shared token count between two token sets.
func signalSimilarity(a, b map[string]struct{}) (float64, float64, int) {
	if len(a) == 0 || len(b) == 0 {
		return 0, 0, 0
	}
	smaller, larger := a, b
	if len(a) > len(b) {
		smaller, larger = b, a
	}
	shared := 0
	for tok := range smaller {
		if _, ok := larger[tok]; ok {
			shared++
		}
	}
	if shared == 0 {
		return 0, 0, 0
	}
	union := len(a) + len(b) - shared
	if union <= 0 {
		return 0, 0, shared
	}
	jaccard := float64(shared) / float64(union)
	containment := float64(shared) / float64(len(smaller))
	return jaccard, containment, shared
}

// signalOverlap computes Jaccard similarity and shared token count between two
// normalized signal token sets.
func signalOverlap(a, b map[string]struct{}) (float64, int) {
	jaccard, _, shared := signalSimilarity(a, b)
	return jaccard, shared
}

// signalsMatchTopic reports whether two signals genuinely refer to the same
// topic using both Jaccard and containment thresholds so short titles still
// match richer summaries while avoiding spurious single-token noise.
func signalsMatchTopic(a, b map[string]struct{}) bool {
	jaccard, containment, shared := signalSimilarity(a, b)
	if shared < 2 {
		return false
	}
	return jaccard >= 0.14 || (shared >= 2 && containment >= 0.40)
}

// signalsStronglyDuplicate reports whether a candidate closely duplicates an
// existing Goal or Idea topic so redundant cards are suppressed.
func signalsStronglyDuplicate(a, b map[string]struct{}) bool {
	jaccard, containment, shared := signalSimilarity(a, b)
	if shared < 2 {
		return false
	}
	return jaccard >= 0.55 || (shared >= 3 && containment >= 0.72)
}

// effectiveTextLength weights CJK Han runes at 2 units and non-whitespace
// Latin/numeric runes at 1 unit so concise Chinese thoughts are not dropped.
func effectiveTextLength(s string) int {
	score := 0
	for _, r := range s {
		switch {
		case unicode.Is(unicode.Han, r):
			score += 2
		case unicode.IsSpace(r) || unicode.IsPunct(r) || unicode.IsSymbol(r):
			continue
		default:
			score++
		}
	}
	return score
}

// isLowSignalChatNoise filters slash commands, pure URLs, self-generated Pulse
// steer/idea prompts, short acknowledgements, and empty boilerplate.
func isLowSignalChatNoise(raw string) bool {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return true
	}
	if strings.HasPrefix(cleaned, "/") || bareURLRe.MatchString(cleaned) {
		return true
	}
	lower := strings.ToLower(cleaned)
	for _, prefix := range selfGeneratedPromptPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	stripped := strings.Trim(lower, " \t\r\n.,!?~:;\"'`()[]{}<>")
	if _, noise := lowSignalChatPhrases[stripped]; noise {
		return true
	}
	return effectiveTextLength(cleaned) < 10
}

// actionableIntentBoost scores pain-point, blocker, planning, or opportunity
// cues in mixed Chinese/English text in [0, 8].
func actionableIntentBoost(text string) int {
	lower := strings.ToLower(text)
	hits := 0
	for _, cue := range actionableIntentCuesZH {
		if strings.Contains(text, cue) {
			hits++
			if hits >= 4 {
				return 8
			}
		}
	}
	for _, cue := range actionableIntentCuesEN {
		if strings.Contains(lower, cue) {
			hits++
			if hits >= 4 {
				return 8
			}
		}
	}
	return hits * 2
}

// extractMeaningfulPocketThoughts skips frontmatter, date-only headings,
// horizontal rules, code fences, and short noise lines to return up to maxCount
// real actionable lines from a Pocket Note body (CJK-aware length threshold).
func extractMeaningfulPocketThoughts(body string, maxCount int) []string {
	if maxCount <= 0 {
		return nil
	}
	lines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	inFrontmatter := false
	inCodeBlock := false
	bodyThoughts := make([]string, 0, maxCount)
	headingThoughts := make([]string, 0, maxCount)
	seenNorm := make(map[string]struct{}, maxCount)

	for idx, raw := range lines {
		trimmedRaw := strings.TrimSpace(raw)
		if idx == 0 && trimmedRaw == "---" {
			inFrontmatter = true
			continue
		}
		if inFrontmatter {
			if trimmedRaw == "---" {
				inFrontmatter = false
			}
			continue
		}
		if strings.HasPrefix(trimmedRaw, "```") {
			inCodeBlock = !inCodeBlock
			continue
		}
		if inCodeBlock {
			continue
		}
		if trimmedRaw == "" || trimmedRaw == "---" || trimmedRaw == "***" {
			continue
		}
		isHeading := strings.HasPrefix(trimmedRaw, "#")
		cleaned := strings.TrimSpace(strings.TrimLeft(trimmedRaw, "-*#•> "))
		cleaned = strings.TrimSpace(markdownCheckboxRe.ReplaceAllString(cleaned, ""))
		if cleaned == "" {
			continue
		}
		if isHeading && dateOnlyHeadingRe.MatchString(cleaned) {
			continue
		}
		if bareURLRe.MatchString(cleaned) || effectiveTextLength(cleaned) < 10 {
			continue
		}
		normKey := strings.ToLower(cleaned)
		if _, dup := seenNorm[normKey]; dup {
			continue
		}
		seenNorm[normKey] = struct{}{}
		if isHeading {
			if len(headingThoughts) < maxCount {
				headingThoughts = append(headingThoughts, cleaned)
			}
			continue
		}
		bodyThoughts = append(bodyThoughts, cleaned)
		if len(bodyThoughts) >= maxCount {
			break
		}
	}
	out := append(make([]string, 0, maxCount), bodyThoughts...)
	for _, h := range headingThoughts {
		if len(out) >= maxCount {
			break
		}
		out = append(out, h)
	}
	return out
}

// extractConversationThoughts extracts high-signal lines from a Human chat
// message, skipping code blocks, blockquotes, slash commands, and noise.
func extractConversationThoughts(body string, maxCount int) []string {
	if maxCount <= 0 || isLowSignalChatNoise(body) {
		return nil
	}
	lines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	inCode := false
	out := make([]string, 0, maxCount)
	seen := make(map[string]struct{}, maxCount)
	for _, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		if strings.HasPrefix(trimmed, "```") {
			inCode = !inCode
			continue
		}
		if inCode || trimmed == "" || strings.HasPrefix(trimmed, ">") {
			continue
		}
		cleaned := strings.TrimSpace(strings.TrimLeft(trimmed, "-*#• "))
		cleaned = strings.TrimSpace(markdownCheckboxRe.ReplaceAllString(cleaned, ""))
		cleaned = strings.TrimSpace(leadingMentionRe.ReplaceAllString(cleaned, ""))
		if isLowSignalChatNoise(cleaned) {
			continue
		}
		norm := strings.ToLower(cleaned)
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, cleaned)
		if len(out) >= maxCount {
			break
		}
	}
	return out
}

// stableTopicHash builds a topic fingerprint resilient to minor punctuation or
// single-word edits by hashing sorted top signal tokens.
func stableTopicHash(text string) string {
	tokens := tokenizeSignalText(text)
	if len(tokens) == 0 {
		return shortHash(strings.ToLower(strings.TrimSpace(text)))
	}
	ordered := make([]string, 0, len(tokens))
	for tok := range tokens {
		ordered = append(ordered, tok)
	}
	sort.Strings(ordered)
	if len(ordered) > 6 {
		ordered = ordered[:6]
	}
	return shortHash(strings.Join(ordered, "|"))
}

type parsedMeetingNotes struct {
	Title       string
	Summary     string
	ActionItems []string
	Decisions   []string
	KeyPoints   []string
}

// parseMeetingQuickNotes extracts structured fields from capture_sessions.quick_notes JSONB.
func parseMeetingQuickNotes(raw []byte) parsedMeetingNotes {
	if len(raw) == 0 {
		return parsedMeetingNotes{}
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil || doc == nil {
		return parsedMeetingNotes{}
	}
	return parsedMeetingNotes{
		Title:       stringField(doc, "title"),
		Summary:     firstNonEmpty(stringField(doc, "summary"), stringField(doc, "overview"), stringField(doc, "tldr")),
		ActionItems: stringSliceField(doc, "action_items", "actionItems", "follow_ups", "next_steps", "commitments"),
		Decisions:   stringSliceField(doc, "decisions", "key_decisions"),
		KeyPoints:   stringSliceField(doc, "key_points", "highlights", "topics", "bullets"),
	}
}

func stringField(m map[string]any, key string) string {
	v, ok := m[key]
	if !ok || v == nil {
		return ""
	}
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(s)
}

func stringSliceField(m map[string]any, keys ...string) []string {
	for _, key := range keys {
		raw, ok := m[key]
		if !ok || raw == nil {
			continue
		}
		arr, ok := raw.([]any)
		if !ok || len(arr) == 0 {
			continue
		}
		out := make([]string, 0, len(arr))
		for _, elem := range arr {
			switch val := elem.(type) {
			case string:
				if trimmed := strings.TrimSpace(val); trimmed != "" {
					out = append(out, trimmed)
				}
			case map[string]any:
				if text := firstNonEmpty(
					stringField(val, "title"),
					stringField(val, "text"),
					stringField(val, "description"),
					stringField(val, "summary"),
					stringField(val, "action"),
				); text != "" {
					out = append(out, text)
				}
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	return nil
}

// computeIdeaSignalScoreV2 scores an Idea spark transparently in [42, 98]
// using cross-source corroboration, recency decay, urgency, pain/opportunity
// intent cues, and strategic Goal alignment.
func computeIdeaSignalScoreV2(
	distinctSources int,
	evidenceCount int,
	age time.Duration,
	urgencyBoost int,
	intentBoost int,
	alignedWithGoal bool,
) int {
	score := 46
	if distinctSources > 1 {
		crossBonus := (distinctSources - 1) * 12
		if crossBonus > 24 {
			crossBonus = 24
		}
		score += crossBonus
	}
	extraEv := max(0, evidenceCount-max(1, distinctSources))
	if extraEv > 0 {
		score += min(8, extraEv*4)
	}
	switch {
	case age <= 24*time.Hour:
		score += 14
	case age <= 72*time.Hour:
		score += 10
	case age <= 7*24*time.Hour:
		score += 6
	case age <= 14*24*time.Hour:
		score += 2
	}
	score += clamp(urgencyBoost, 0, 14)
	score += clamp(intentBoost, 0, 8)
	if alignedWithGoal {
		score += 6
	}
	return clamp(score, 42, 98)
}

// computeIdeaSignalScore preserves the simpler 4-argument scoring helper.
func computeIdeaSignalScore(
	evidenceCount int,
	age time.Duration,
	urgencyBoost int,
	alignedWithGoal bool,
) int {
	return computeIdeaSignalScoreV2(max(1, evidenceCount), max(1, evidenceCount), age, urgencyBoost, 0, alignedWithGoal)
}

// stripLegacyGoalFooter removes the legacy "Goal: <title> (goal_...)" line and
// injected English or Chinese Goal contract boundary blocks so Work Item
// summaries render cleanly in Moments.
func stripLegacyGoalFooter(description string) string {
	cleaned := goalBoundariesBlockRe.ReplaceAllString(description, "")
	cleaned = goalBoundariesBlockZhRe.ReplaceAllString(cleaned, "")
	cleaned = goalFooterRe.ReplaceAllString(cleaned, "")
	return strings.TrimSpace(cleaned)
}

// workItemIsCompleted returns true only when a Work Item is resolved with
// resolution == "completed".
func workItemIsCompleted(state string, resolution string) bool {
	return state == "resolved" && resolution == "completed"
}

// workItemIsFailed returns true when a Work Item resolved as failed or its
// managed task execution is failed.
func workItemIsFailed(state string, resolution string, execStatus string) bool {
	return (state == "resolved" && resolution == "failed") || execStatus == "failed"
}

// workItemIsDismissedResolution returns true for resolved outcomes that should
// not be celebrated as verified completions.
func workItemIsDismissedResolution(state string, resolution string) bool {
	return state == "resolved" && (resolution == "not_planned" || resolution == "duplicate")
}

// deriveGoalProgress computes Goal progress from checkpoints when present,
// falling back to linked Work Item completion ratio for checkpoint-less Goals.
func deriveGoalProgress(g Goal) int {
	if len(g.Checkpoints) > 0 {
		return computeGoalProgress(g.Checkpoints)
	}
	if len(g.LinkedWorkItems) == 0 {
		return 0
	}
	completed := 0
	for _, wi := range g.LinkedWorkItems {
		if workItemIsCompleted(wi.State, wi.Resolution) {
			completed++
		}
	}
	return (completed * 100) / len(g.LinkedWorkItems)
}

// deriveGoalHealth dynamically derives a Goal's real health and structured
// health_reason from its checkpoints, linked Work Items, cadence, and target date.
func deriveGoalHealth(g Goal, now time.Time) (string, string) {
	switch g.Status {
	case "achieved":
		return "achieved", "achieved"
	case "paused":
		return "paused", "paused"
	case "archived":
		if g.Health != "" {
			return g.Health, "archived"
		}
		return "paused", "archived"
	}

	// 1. Linked Work Items requiring immediate human intervention.
	for _, wi := range g.LinkedWorkItems {
		if wi.ExecutionStatus == "waiting_for_approval" {
			return "waiting_on_you", "approval_needed"
		}
		if workItemIsFailed(wi.State, wi.Resolution, wi.ExecutionStatus) {
			return "waiting_on_you", "work_item_failed"
		}
	}
	for _, wi := range g.LinkedWorkItems {
		if wi.State == "waiting" {
			return "waiting_on_you", "work_item_waiting"
		}
	}

	// 2. Any linked checkpoint whose Work Item completed and awaits host verification.
	for _, cp := range g.Checkpoints {
		if cp.ReadyToVerify {
			return "waiting_on_you", "checkpoint_ready_to_verify"
		}
	}

	// 3. Target date deadline and schedule drift checks.
	if g.TargetDate != "" && g.ProgressPercent < 100 {
		if target, err := time.Parse(dateLayout, g.TargetDate); err == nil {
			targetEnd := target.UTC().Add(24 * time.Hour)
			if now.After(targetEnd) {
				return "drifting", "past_target_date"
			}
			totalSpan := targetEnd.Sub(g.CreatedAt)
			if totalSpan >= 48*time.Hour {
				elapsed := now.Sub(g.CreatedAt)
				if elapsed > 0 {
					elapsedPct := int((elapsed.Seconds() / totalSpan.Seconds()) * 100)
					if elapsedPct >= 35 && g.ProgressPercent+20 < elapsedPct {
						return "drifting", "behind_schedule"
					}
				}
			}
		}
	}

	// 4. Cadence check-in and stagnation checks.
	lastActivity := g.CreatedAt
	if g.LastCheckinAt != nil && g.LastCheckinAt.After(lastActivity) {
		lastActivity = *g.LastCheckinAt
	}
	hasUnfinishedWork := false
	for _, wi := range g.LinkedWorkItems {
		if wi.UpdatedAt.After(lastActivity) {
			lastActivity = wi.UpdatedAt
		}
		if wi.State != "resolved" {
			hasUnfinishedWork = true
		}
	}
	hasUnverifiedCP := false
	for _, cp := range g.Checkpoints {
		if !cp.Verified {
			hasUnverifiedCP = true
			break
		}
	}
	since := now.Sub(lastActivity)
	switch g.Cadence {
	case "daily":
		if since > 36*time.Hour {
			return "drifting", "cadence_overdue"
		}
	case "weekly":
		if since > 9*24*time.Hour {
			return "drifting", "cadence_overdue"
		}
	case "on_change", "manual":
		if since > 21*24*time.Hour && (hasUnverifiedCP || hasUnfinishedWork) {
			return "drifting", "cadence_overdue"
		}
	}

	return "on_track", "on_track"
}

// deriveGoalNextStep computes one localized, actionable next-step cue for an
// active Goal based on its live checkpoints, linked Work Items, and health.
func deriveGoalNextStep(g Goal, locale Locale) (string, string) {
	if g.Status != "active" {
		return "", ""
	}
	c := pulseCopy(locale)

	// 1. Linked checkpoint completed and ready to verify.
	for _, cp := range g.Checkpoints {
		if cp.ReadyToVerify && cp.LinkedWorkItem != nil {
			return "verify_checkpoint", truncateRunes(fmt.Sprintf(c.goalNextVerifyCheckpoint, cp.LinkedWorkItem.Number, cp.Title), 280)
		}
	}
	// 2. Linked Work Item needs approval, failed, or waiting.
	for _, wi := range g.LinkedWorkItems {
		if wi.ExecutionStatus == "waiting_for_approval" {
			return "approve_task", truncateRunes(fmt.Sprintf(c.goalNextApproveTask, wi.Number, wi.Title), 280)
		}
		if workItemIsFailed(wi.State, wi.Resolution, wi.ExecutionStatus) {
			return "review_failed_task", truncateRunes(fmt.Sprintf(c.goalNextReviewFailed, wi.Number, wi.Title), 280)
		}
	}
	for _, wi := range g.LinkedWorkItems {
		if wi.State == "waiting" {
			return "unblock_task", truncateRunes(fmt.Sprintf(c.goalNextUnblockTask, wi.Number, wi.Title), 280)
		}
	}
	// 3. All checkpoints already verified -> mark achieved.
	if len(g.Checkpoints) > 0 && computeGoalProgress(g.Checkpoints) == 100 {
		return "mark_achieved", c.goalNextMarkAchieved
	}
	// 4. Drifting goal -> check in / steer.
	if g.Health == "drifting" {
		reasonText := goalHealthSummaryTextLocalized(g, locale)
		return "checkin", truncateRunes(fmt.Sprintf(c.goalNextCheckin, firstNonEmpty(reasonText, g.HealthReason)), 280)
	}
	// 5. Unlocked contract with checkpoints ready to lock.
	if !g.ContractLocked && len(g.Checkpoints) > 0 {
		return "lock_contract", c.goalNextLockContract
	}
	// 6. Active running linked task -> monitor.
	for _, wi := range g.LinkedWorkItems {
		if wi.State == "in_progress" || wi.ExecutionStatus == "running" {
			return "monitor", truncateRunes(fmt.Sprintf(c.goalNextMonitor, wi.Number, wi.Title), 280)
		}
	}
	// 7. Unverified checkpoint without a linked Work Item -> spawn task.
	for _, cp := range g.Checkpoints {
		if !cp.Verified && cp.WorkItemID == "" {
			return "spawn_task", truncateRunes(fmt.Sprintf(c.goalNextSpawnTask, cp.Title), 280)
		}
	}
	if len(g.LinkedWorkItems) == 0 {
		return "spawn_task", c.goalNextSpawnFirstTask
	}
	return "", ""
}

// hydrateGoalLinks attaches live LinkedWorkItems, checkpoint ReadyToVerify
// flags, live derived Progress/Health, and localized next-step cues onto a Goal.
func hydrateGoalLinks(g Goal, workItemsByID map[string]LinkedWorkItemSummary, workItemsByGoal map[string][]LinkedWorkItemSummary, now time.Time) Goal {
	return hydrateGoalLinksLocalized(g, workItemsByID, workItemsByGoal, now, LocaleEn)
}

func hydrateGoalLinksLocalized(g Goal, workItemsByID map[string]LinkedWorkItemSummary, workItemsByGoal map[string][]LinkedWorkItemSummary, now time.Time, locale Locale) Goal {
	seen := make(map[string]struct{}, len(g.LinkedWorkItemIDs)+4)
	linked := make([]LinkedWorkItemSummary, 0, len(g.LinkedWorkItemIDs)+4)
	mergedIDs := make([]string, 0, len(g.LinkedWorkItemIDs)+4)

	addSummary := func(item LinkedWorkItemSummary) {
		if _, ok := seen[item.ID]; ok {
			return
		}
		seen[item.ID] = struct{}{}
		linked = append(linked, item)
		mergedIDs = append(mergedIDs, item.ID)
	}

	for _, item := range workItemsByGoal[g.ID] {
		addSummary(item)
	}
	for _, wiID := range g.LinkedWorkItemIDs {
		if item, ok := workItemsByID[wiID]; ok {
			addSummary(item)
		} else if _, dup := seen[wiID]; !dup {
			seen[wiID] = struct{}{}
			mergedIDs = append(mergedIDs, wiID)
		}
	}
	sort.SliceStable(linked, func(i, j int) bool {
		if linked[i].UpdatedAt.Equal(linked[j].UpdatedAt) {
			return linked[i].ID < linked[j].ID
		}
		return linked[i].UpdatedAt.After(linked[j].UpdatedAt)
	})
	if len(linked) > MaxLinkedWorkItems {
		linked = linked[:MaxLinkedWorkItems]
	}
	if len(mergedIDs) > MaxLinkedWorkItems {
		mergedIDs = mergedIDs[:MaxLinkedWorkItems]
	}
	g.LinkedWorkItems = linked
	g.LinkedWorkItemIDs = mergedIDs

	cps := make([]GoalCheckpoint, len(g.Checkpoints))
	copy(cps, g.Checkpoints)
	for i := range cps {
		if cps[i].WorkItemID == "" {
			continue
		}
		if wi, ok := workItemsByID[cps[i].WorkItemID]; ok {
			copied := wi
			cps[i].LinkedWorkItem = &copied
			if !cps[i].Verified && workItemIsCompleted(wi.State, wi.Resolution) {
				cps[i].ReadyToVerify = true
			}
		}
	}
	g.Checkpoints = cps
	g.ProgressPercent = deriveGoalProgress(g)
	g.Health, g.HealthReason = deriveGoalHealth(g, now)
	g.RecommendedNextAction, g.RecommendedNextStep = deriveGoalNextStep(g, locale)
	return g
}

// scoreMomentItem ranks Moments by actionable importance and time decay:
// Needs You > Ready to Verify > Verified Proofs/Completions > Active Work >
// Reflections, boosting unread items and decaying stale low-urgency cards.
func scoreMomentItem(item MomentItem, now time.Time) int {
	base := 100
	switch item.Category {
	case "needs_you":
		base = 400
		if item.Kind == "work_failed" || (item.Proof != nil && item.Proof.Status == "waiting_for_approval") {
			base += 55
		} else if item.Kind == "checkpoint_ready" {
			base += 42
		} else if item.Kind == "goal_drift" && item.Proof != nil && item.Proof.Status == "waiting_on_you" {
			base += 35
		}
	case "goal_proof":
		base = 310
	case "agent_work":
		if item.Kind == "work_completed" || item.Kind == "meeting_digest" {
			base = 290
		} else {
			base = 210
		}
	case "reflections":
		base = 125
	}

	if item.IsNew {
		base += 35
	}
	age := now.Sub(item.Timestamp)
	switch {
	case age < 0:
		base += 20
	case age <= 12*time.Hour:
		base += 28
	case age <= 48*time.Hour:
		base += 16
	case age <= 7*24*time.Hour:
		base += 6
	case age <= 14*24*time.Hour:
		if item.Category != "needs_you" {
			base -= 22
		}
	default:
		if item.Category != "needs_you" {
			base -= 50
		}
	}

	switch item.FeedbackAction {
	case "tell_sooner":
		base += 25
	case "acknowledge":
		base -= 240
	}
	return base
}

func workItemFocusUrgency(wi store.ListRecentOwnerWorkItemsForPulseRow, now time.Time) int {
	if wi.State == "resolved" {
		if workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String) {
			return 95
		}
		return -1
	}
	score := 20
	switch wi.TaskExecutionStatus.String {
	case "waiting_for_approval":
		score += 75
	case "failed":
		score += 70
	case "running":
		score += 15
	}
	switch wi.Priority {
	case "urgent":
		score += 40
	case "high":
		score += 25
	case "medium":
		score += 10
	}
	if wi.State == "waiting" {
		score += 30
	} else if wi.State == "in_progress" {
		score += 12
	}
	// Unmet promise boost: open item untouched since an earlier calendar day.
	if wi.State == "open" && wi.CreatedAt.Time.UTC().Format(dateLayout) < now.UTC().Format(dateLayout) {
		score += 22
	}
	return score
}

func clueLeaningForFeedback(action string) string {
	switch action {
	case "tell_sooner":
		return "remind_directly"
	case "follow_up_later":
		return "track_for_follow_up"
	case "stay_silent":
		return "stay_silent"
	default:
		return ""
	}
}

func normalizeMomentKind(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !utf8.ValidString(trimmed) {
		return ""
	}
	for _, r := range trimmed {
		if r == 0 || unicode.IsControl(r) {
			return ""
		}
	}
	return truncateRunes(trimmed, 48)
}

func inferMomentKindFromKey(momentKey, providedKind string) string {
	if kind := normalizeMomentKind(providedKind); kind != "" {
		return kind
	}
	if idx := strings.IndexByte(momentKey, ':'); idx > 0 {
		if kind := normalizeMomentKind(momentKey[:idx]); kind != "" {
			return kind
		}
	}
	return "moment"
}

func cleanGoalDescriptionForSpawn(goal Goal, userDescription string, locale Locale) string {
	c := pulseCopy(locale)
	parts := make([]string, 0, 5)
	if cleaned := strings.TrimSpace(userDescription); cleaned != "" {
		parts = append(parts, cleaned)
	} else if cleaned := strings.TrimSpace(goal.Outcome); cleaned != "" {
		parts = append(parts, cleaned)
	}
	guardrails := make([]string, 0, 4)
	if goal.Boundaries.WritePolicy != "" {
		guardrails = append(guardrails, fmt.Sprintf(c.goalSpawnWritePolicy, goal.Boundaries.WritePolicy))
	}
	if goal.Boundaries.BudgetCap != "" {
		guardrails = append(guardrails, fmt.Sprintf(c.goalSpawnBudgetCap, goal.Boundaries.BudgetCap))
	}
	if goal.Boundaries.QuietHours != "" {
		guardrails = append(guardrails, fmt.Sprintf(c.goalSpawnQuietHours, goal.Boundaries.QuietHours))
	}
	if goal.Boundaries.Notes != "" {
		guardrails = append(guardrails, fmt.Sprintf(c.goalSpawnNotes, goal.Boundaries.Notes))
	}
	if len(guardrails) > 0 {
		parts = append(parts, fmt.Sprintf(c.goalSpawnBoundariesHeader, goal.ContractRevision, strings.Join(guardrails, "\n- ")))
	}
	joined := strings.Join(parts, "\n\n")
	scrubbed, _ := lifealchemy.ScrubPermanent(joined, 4000)
	return scrubbed
}
