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
	dateOnlyHeadingRe     = regexp.MustCompile(`^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{4}\p{Han}\d{1,2}\p{Han}\d{1,2}\p{Han}?|\d{1,2}[-/.]\d{1,2})(?:\s+.*)?$`)
	markdownCheckboxRe    = regexp.MustCompile(`^\[[ xX]\]\s*`)
	goalFooterRe          = regexp.MustCompile(`(?m)\n*\s*Goal:\s+.*?\(goal_[a-zA-Z0-9_]+\)\s*$`)
	goalBoundariesBlockRe = regexp.MustCompile(`(?s)\n*\s*Goal contract rev #\d+ boundaries:.*$`)
	stopWords             = map[string]struct{}{
		"the": {}, "and": {}, "for": {}, "with": {}, "that": {}, "this": {}, "from": {},
		"into": {}, "your": {}, "have": {}, "will": {}, "been": {}, "about": {}, "before": {},
		"after": {}, "when": {}, "what": {}, "where": {}, "which": {}, "their": {}, "there": {},
		"local": {}, "note": {}, "notes": {}, "daily": {}, "weekly": {}, "meeting": {},
		"update": {}, "check": {}, "item": {}, "work": {}, "goal": {}, "task": {},
	}
)

// tokenizeSignalText extracts normalized Latin words and CJK bigrams so English
// and Chinese local signals can be clustered offline with zero token spend.
func tokenizeSignalText(text string) map[string]struct{} {
	tokens := make(map[string]struct{})
	var latinBuf strings.Builder
	var cjkRun []rune

	flushLatin := func() {
		if latinBuf.Len() == 0 {
			return
		}
		word := strings.ToLower(latinBuf.String())
		latinBuf.Reset()
		if len(word) < 3 {
			return
		}
		if _, stop := stopWords[word]; stop {
			return
		}
		tokens[word] = struct{}{}
	}
	flushCJK := func() {
		if len(cjkRun) == 0 {
			return
		}
		if len(cjkRun) == 1 {
			cjkRun = cjkRun[:0]
			return
		}
		for i := 0; i < len(cjkRun)-1; i++ {
			tokens[string(cjkRun[i:i+2])] = struct{}{}
		}
		cjkRun = cjkRun[:0]
	}

	for _, r := range text {
		switch {
		case unicode.Is(unicode.Han, r):
			flushLatin()
			cjkRun = append(cjkRun, r)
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

// signalOverlap computes Jaccard similarity and shared token count between two
// normalized signal token sets.
func signalOverlap(a, b map[string]struct{}) (float64, int) {
	if len(a) == 0 || len(b) == 0 {
		return 0, 0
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
		return 0, 0
	}
	union := len(a) + len(b) - shared
	if union <= 0 {
		return 0, shared
	}
	return float64(shared) / float64(union), shared
}

// extractMeaningfulPocketThoughts skips frontmatter, date-only headings,
// horizontal rules, and short noise lines to return up to maxCount real
// actionable lines from a Pocket Note body.
func extractMeaningfulPocketThoughts(body string, maxCount int) []string {
	if maxCount <= 0 {
		return nil
	}
	lines := strings.Split(body, "\n")
	inFrontmatter := false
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
		if trimmedRaw == "" || trimmedRaw == "---" || trimmedRaw == "***" || strings.HasPrefix(trimmedRaw, "```") {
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
		if utf8.RuneCountInString(cleaned) < 8 {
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
	out := parsedMeetingNotes{
		Title:       stringField(doc, "title"),
		Summary:     firstNonEmpty(stringField(doc, "summary"), stringField(doc, "overview"), stringField(doc, "tldr")),
		ActionItems: stringSliceField(doc, "action_items", "actionItems", "follow_ups", "next_steps", "commitments"),
		Decisions:   stringSliceField(doc, "decisions", "key_decisions"),
		KeyPoints:   stringSliceField(doc, "key_points", "highlights", "topics", "bullets"),
	}
	return out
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

// computeIdeaSignalScore replaces hardcoded source constants with a transparent
// multi-factor signal score in [48, 97].
func computeIdeaSignalScore(
	evidenceCount int,
	age time.Duration,
	urgencyBoost int,
	alignedWithGoal bool,
) int {
	score := 54
	if evidenceCount > 1 {
		extra := (evidenceCount - 1) * 11
		if extra > 22 {
			extra = 22
		}
		score += extra
	}
	switch {
	case age <= 48*time.Hour:
		score += 12
	case age <= 7*24*time.Hour:
		score += 7
	case age <= 14*24*time.Hour:
		score += 2
	}
	score += clamp(urgencyBoost, 0, 14)
	if alignedWithGoal {
		score += 8
	}
	return clamp(score, 48, 97)
}

// stripLegacyGoalFooter removes the legacy "Goal: <title> (goal_...)" line and
// injected Goal contract boundary block so Work Item summaries render cleanly
// in Moments while full guardrails remain on the Work Item description itself.
func stripLegacyGoalFooter(description string) string {
	cleaned := goalBoundariesBlockRe.ReplaceAllString(description, "")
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

	// 4. Cadence check-in staleness.
	lastActivity := g.CreatedAt
	if g.LastCheckinAt != nil && g.LastCheckinAt.After(lastActivity) {
		lastActivity = *g.LastCheckinAt
	}
	for _, wi := range g.LinkedWorkItems {
		if wi.UpdatedAt.After(lastActivity) {
			lastActivity = wi.UpdatedAt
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
	}

	return "on_track", "on_track"
}

// hydrateGoalLinks attaches live LinkedWorkItems, checkpoint ReadyToVerify
// flags, and live derived Health onto a Goal.
func hydrateGoalLinks(g Goal, workItemsByID map[string]LinkedWorkItemSummary, workItemsByGoal map[string][]LinkedWorkItemSummary, now time.Time) Goal {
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
	g.ProgressPercent = computeGoalProgress(g.Checkpoints)
	g.Health, g.HealthReason = deriveGoalHealth(g, now)
	return g
}

// scoreMomentItem ranks Moments by actionable importance instead of pure
// timestamp order: Needs You > Ready to Verify > Verified Proofs/Completions >
// Active Work > Reflections, boosting new unseen items and demoting acknowledged ones.
func scoreMomentItem(item MomentItem, now time.Time) int {
	base := 100
	switch item.Category {
	case "needs_you":
		base = 400
		if item.Kind == "work_failed" || (item.Proof != nil && item.Proof.Status == "waiting_for_approval") {
			base += 55
		} else if item.Kind == "checkpoint_ready" {
			base += 40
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
		base = 120
	}

	if item.IsNew {
		base += 35
	}
	age := now.Sub(item.Timestamp)
	switch {
	case age < 0:
		base += 20
	case age <= 12*time.Hour:
		base += 24
	case age <= 48*time.Hour:
		base += 14
	case age <= 7*24*time.Hour:
		base += 6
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

func inferMomentKindFromKey(momentKey, providedKind string) string {
	if trimmed := strings.TrimSpace(providedKind); trimmed != "" {
		return truncateRunes(trimmed, 48)
	}
	if idx := strings.IndexByte(momentKey, ':'); idx > 0 {
		return truncateRunes(momentKey[:idx], 48)
	}
	return "moment"
}

func cleanGoalDescriptionForSpawn(goal Goal, userDescription string) string {
	parts := make([]string, 0, 5)
	if cleaned := strings.TrimSpace(userDescription); cleaned != "" {
		parts = append(parts, cleaned)
	} else if cleaned := strings.TrimSpace(goal.Outcome); cleaned != "" {
		parts = append(parts, cleaned)
	}
	guardrails := make([]string, 0, 4)
	if goal.Boundaries.WritePolicy != "" {
		guardrails = append(guardrails, "Write policy: "+goal.Boundaries.WritePolicy)
	}
	if goal.Boundaries.BudgetCap != "" {
		guardrails = append(guardrails, "Budget cap: "+goal.Boundaries.BudgetCap)
	}
	if goal.Boundaries.QuietHours != "" {
		guardrails = append(guardrails, "Quiet hours: "+goal.Boundaries.QuietHours)
	}
	if goal.Boundaries.Notes != "" {
		guardrails = append(guardrails, "Notes: "+goal.Boundaries.Notes)
	}
	if len(guardrails) > 0 {
		parts = append(parts, fmt.Sprintf("Goal contract rev #%d boundaries:\n- %s", goal.ContractRevision, strings.Join(guardrails, "\n- ")))
	}
	joined := strings.Join(parts, "\n\n")
	scrubbed, _ := lifealchemy.ScrubPermanent(joined, 4000)
	return scrubbed
}
