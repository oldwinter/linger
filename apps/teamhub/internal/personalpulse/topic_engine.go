package personalpulse

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
)

// PulseSignal is one normalized grounded signal entering the Layer 2 semantic
// topic engine before clustering, resolution eviction, and ranking.
type PulseSignal struct {
	EvidenceID         string
	SourceKind         string // tracking_item, meeting_memo, meeting, wiki, compiled_memory, work_item, pocket_note, conversation, document, automation, wiki_proposal
	Title              string
	Body               string
	FirstStep          string
	Date               string
	At                 time.Time
	UrgencyBoost       int
	Evidence           EvidenceItem
	EntityAnchors      []string
	WikiPageRefs       []string
	TopicSignature     string
	SeedTokens         map[string]struct{}
	SuggestionCategory string // errand, connection, unblock, wiki_gap, manual
	RoutePath          string
	GoalID             string
	ActionHomeCategory string
}

// TopicCluster groups semantically linked signals around shared entities, wiki
// links, RRF hits, or an immutable seed signature without snowball drift.
type TopicCluster struct {
	TopicSignature     string
	CanonicalTitle     string
	Summary            string
	FirstStep          string
	SuggestionCategory string
	EntityAnchors      []string
	WikiPageRefs       []string
	Signals            []PulseSignal
	Evidence           []EvidenceItem
	EvidenceIDs        []string
	DistinctSources    map[string]struct{}
	LatestAt           time.Time
	Score              int
	ExposureFatigue    int
	FocusBoost         int
	RoutePath          string
	GoalID             string
}

// ResolvedIndex holds completed tasks, done commitments, achieved goals, and
// Daily/Weekly resolved items so already-finished matters never resurface.
type ResolvedIndex struct {
	ResolvedIDs    map[string]struct{}
	ResolvedTexts  []string
	ResolvedTokens []map[string]struct{}
}

// buildResolvedIndex collects resolved items from CompiledMemory.ResolvedItems,
// completed Work Items, done Tracking Items, and achieved Goals.
func buildResolvedIndex(fabric *ContextFabric) *ResolvedIndex {
	idx := &ResolvedIndex{
		ResolvedIDs: make(map[string]struct{}),
	}
	if fabric == nil {
		return idx
	}
	addText := func(text string) {
		norm := strings.ToLower(strings.TrimSpace(text))
		if norm == "" {
			return
		}
		idx.ResolvedTexts = append(idx.ResolvedTexts, norm)
		if toks := tokenizeSignalText(norm); len(toks) > 0 {
			idx.ResolvedTokens = append(idx.ResolvedTokens, toks)
		}
	}
	for _, item := range fabric.CompiledMemory.ResolvedItems {
		addText(item)
	}
	for _, wi := range fabric.WorkItems {
		if workItemIsCompleted(wi.State, wi.Resolution.String) {
			idx.ResolvedIDs["work_item:"+wi.ID] = struct{}{}
			addText(wi.Title)
		}
	}
	for _, ti := range fabric.TrackingItems {
		if ti.Status == "done" {
			idx.ResolvedIDs["tracking:"+ti.ID] = struct{}{}
			addText(ti.Content)
		}
	}
	for _, g := range fabric.Goals {
		if g.Status == "achieved" {
			idx.ResolvedIDs["goal:"+g.ID] = struct{}{}
			addText(g.Title)
		}
	}
	return idx
}

// IsResolved reports whether a signal refers to an already-resolved item.
func (r *ResolvedIndex) IsResolved(evidenceID, title, body string) bool {
	if r == nil {
		return false
	}
	if _, ok := r.ResolvedIDs[evidenceID]; ok {
		return true
	}
	combined := strings.ToLower(strings.TrimSpace(title + " " + body))
	if combined == "" {
		return false
	}
	titleLower := strings.ToLower(strings.TrimSpace(title))
	for _, resolvedText := range r.ResolvedTexts {
		if titleLower != "" && len([]rune(titleLower)) >= 4 && strings.Contains(resolvedText, titleLower) {
			return true
		}
		if len([]rune(resolvedText)) >= 4 && strings.Contains(combined, resolvedText) {
			return true
		}
	}
	sigToks := tokenizeSignalText(title + " " + truncateRunes(body, 160))
	if len(sigToks) == 0 {
		return false
	}
	for _, rToks := range r.ResolvedTokens {
		if signalsStronglyDuplicate(sigToks, rToks) {
			return true
		}
	}
	return false
}

// SuppressionGate enforces hard negative-feedback cooldowns, exposure fatigue,
// muted curation topics, proactive stay_silent rules/clues, dismissed Idea
// signatures, and ActionHome mute parity.
type SuppressionGate struct {
	now                time.Time
	suppressedTopics   map[string]SuppressionEntry
	suppressedAnchors  map[string]time.Time
	exposureByTopic    map[string]int
	mutedTopicPhrases  []string
	mutedTopicTokens   []map[string]struct{}
	dismissedIdeaToks  []map[string]struct{}
	dismissedTopicSigs map[string]struct{}
	staySilentTerms    []string
	remindDirectTerms  []string
	focusPromptTokens  map[string]struct{}
	focusPromptLower   string
	actionHomeMutes    map[string]ActionHomeMute
	actionHomeLabels   []string
}

func buildSuppressionGate(fabric *ContextFabric, now time.Time) *SuppressionGate {
	gate := &SuppressionGate{
		now:                now,
		suppressedTopics:   make(map[string]SuppressionEntry),
		suppressedAnchors:  make(map[string]time.Time),
		exposureByTopic:    make(map[string]int),
		dismissedTopicSigs: make(map[string]struct{}),
		actionHomeMutes:    make(map[string]ActionHomeMute),
	}
	if fabric == nil {
		return gate
	}

	// 1. Persisted personal_pulse_suppressions ledger (30-day cooldown + 7-day exposure fatigue).
	for _, sup := range fabric.Suppressions {
		gate.exposureByTopic[sup.TopicKey] = sup.ExposureCount
		if sup.SuppressedUntil.After(now) {
			gate.suppressedTopics[sup.TopicKey] = sup
			for _, anchor := range sup.EntityAnchors {
				norm := normalizeEntityAnchor(anchor)
				if norm == "" {
					continue
				}
				if prev, ok := gate.suppressedAnchors[norm]; !ok || sup.SuppressedUntil.After(prev) {
					gate.suppressedAnchors[norm] = sup.SuppressedUntil
				}
			}
		}
	}

	// 2. Dismissed Ideas (fixes ideas_distill.go:978 resurrection bug!).
	for _, idea := range fabric.Ideas {
		if idea.Status != "dismissed" {
			continue
		}
		if sig := strings.TrimSpace(idea.TopicSignature); sig != "" {
			gate.dismissedTopicSigs[sig] = struct{}{}
		}
		derivedSig := computeSemanticTopicSignature(idea.Title, nil, nil)
		if derivedSig != "" {
			gate.dismissedTopicSigs[derivedSig] = struct{}{}
		}
		if toks := tokenizeSignalText(idea.Title + " " + idea.Summary); len(toks) > 0 {
			gate.dismissedIdeaToks = append(gate.dismissedIdeaToks, toks)
		}
	}

	// 3. Explicit curation focus_prompt and muted_topics.
	gate.focusPromptLower = strings.ToLower(strings.TrimSpace(fabric.Curation.FocusPrompt))
	if gate.focusPromptLower != "" {
		gate.focusPromptTokens = tokenizeSignalText(gate.focusPromptLower)
	}
	for _, topic := range fabric.Curation.MutedTopics {
		norm := strings.ToLower(strings.TrimSpace(topic))
		if norm == "" {
			continue
		}
		gate.mutedTopicPhrases = append(gate.mutedTopicPhrases, norm)
		if toks := tokenizeSignalText(norm); len(toks) > 0 {
			gate.mutedTopicTokens = append(gate.mutedTopicTokens, toks)
		}
	}

	// 4. Proactive Guidelines rules & clues fed back into ranking and suppression.
	for _, clue := range fabric.RuleBook.Clues {
		matter := strings.ToLower(strings.TrimSpace(clue.Matter))
		if matter == "" {
			continue
		}
		switch clue.Leaning {
		case "stay_silent":
			gate.staySilentTerms = append(gate.staySilentTerms, matter)
		case "remind_directly":
			gate.remindDirectTerms = append(gate.remindDirectTerms, matter)
		}
	}
	for _, rule := range fabric.RuleBook.Rules {
		if rule.Status != proactive.RuleActive {
			continue
		}
		text := strings.ToLower(strings.TrimSpace(rule.Text))
		if text == "" {
			continue
		}
		subject := text
		if lhs, _, ok := strings.Cut(text, "->"); ok {
			subject = strings.TrimSpace(lhs)
		}
		if strings.Contains(text, "stay silent") || strings.Contains(text, "\u9759\u9ed8") || strings.Contains(text, "\u522b\u63d0\u9192") {
			gate.staySilentTerms = append(gate.staySilentTerms, subject)
		} else if strings.Contains(text, "tell now") || strings.Contains(text, "\u7acb\u5373\u63d0\u9192") {
			gate.remindDirectTerms = append(gate.remindDirectTerms, subject)
		}
	}

	// 5. ActionHome mute parity.
	for _, mute := range fabric.ActionHomeMutes {
		key := strings.ToLower(strings.TrimSpace(mute.RuleKey))
		if key != "" {
			gate.actionHomeMutes[key] = mute
		}
		if cat := strings.ToLower(strings.TrimSpace(mute.Category)); cat != "" {
			gate.actionHomeMutes[cat] = mute
		}
		if label := strings.ToLower(strings.TrimSpace(mute.Label)); label != "" {
			gate.actionHomeLabels = append(gate.actionHomeLabels, label)
		}
	}

	return gate
}

// IsSuppressed checks whether a candidate topic, anchors, title, summary, or
// ActionHome category is currently suppressed by any negative-feedback rule.
func (g *SuppressionGate) IsSuppressed(topicSig string, anchors []string, title, summary, actionHomeCat string) (bool, string) {
	if g == nil {
		return false, ""
	}
	if topicSig != "" {
		if sup, ok := g.suppressedTopics[topicSig]; ok {
			return true, sup.Reason
		}
		if _, ok := g.dismissedTopicSigs[topicSig]; ok {
			return true, "dismissed"
		}
	}
	for _, a := range anchors {
		norm := normalizeEntityAnchor(a)
		if norm == "" {
			continue
		}
		if until, ok := g.suppressedAnchors[norm]; ok && until.After(g.now) {
			return true, "suppressed_anchor"
		}
	}
	if actionHomeCat != "" {
		if _, muted := g.actionHomeMutes[strings.ToLower(actionHomeCat)]; muted {
			return true, "actionhome_muted"
		}
	}

	combined := strings.ToLower(strings.TrimSpace(title + " " + summary))
	candToks := tokenizeSignalText(title + " " + summary)

	for _, phrase := range g.mutedTopicPhrases {
		if phrase != "" && strings.Contains(combined, phrase) {
			return true, "muted_topic"
		}
	}
	for _, mToks := range g.mutedTopicTokens {
		if signalsMatchTopic(candToks, mToks) {
			return true, "muted_topic"
		}
	}
	for _, dToks := range g.dismissedIdeaToks {
		if signalsStronglyDuplicate(candToks, dToks) {
			return true, "dismissed"
		}
	}
	for _, term := range g.staySilentTerms {
		if len([]rune(term)) >= 3 && strings.Contains(combined, term) {
			return true, "proactive_stay_silent"
		}
	}
	for _, label := range g.actionHomeLabels {
		if len([]rune(label)) >= 4 && strings.Contains(combined, label) {
			return true, "actionhome_muted"
		}
	}
	return false, ""
}

// FocusAndGuidelineBoost scores alignment with the owner's focus_prompt and
// proactive remind_directly preferences, minus exposure fatigue penalty.
func (g *SuppressionGate) FocusAndGuidelineBoost(topicSig, title, summary string) (boost int, fatigueCount int) {
	if g == nil {
		return 0, 0
	}
	combined := strings.ToLower(strings.TrimSpace(title + " " + summary))
	candToks := tokenizeSignalText(title + " " + summary)

	if g.focusPromptLower != "" {
		if strings.Contains(combined, g.focusPromptLower) ||
			(len(g.focusPromptTokens) > 0 && signalsMatchTopic(candToks, g.focusPromptTokens)) {
			boost += 18
		} else {
			// Even single key domain token match with explicit focus prompt gets mild lift.
			for tok := range g.focusPromptTokens {
				if _, hit := candToks[tok]; hit {
					boost += 8
					break
				}
			}
		}
	}
	for _, term := range g.remindDirectTerms {
		if len([]rune(term)) >= 3 && strings.Contains(combined, term) {
			boost += 12
			break
		}
	}
	if exp := g.exposureByTopic[topicSig]; exp > 0 {
		fatigueCount = exp
		boost -= min(24, exp*12)
	}
	return boost, fatigueCount
}

func normalizeEntityAnchor(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" || len(s) > 120 {
		return ""
	}
	return s
}

// computeSemanticTopicSignature builds a stable semantic signature from explicit
// anchors (wiki page keys, contacts, goals) combined with canonical title terms
// so cross-source items about the same entity produce consistent signatures.
func computeSemanticTopicSignature(title string, entityAnchors, wikiRefs []string) string {
	parts := make([]string, 0, len(entityAnchors)+len(wikiRefs)+4)
	seen := make(map[string]struct{})
	add := func(v string) {
		norm := normalizeEntityAnchor(v)
		if norm == "" {
			return
		}
		if _, dup := seen[norm]; dup {
			return
		}
		seen[norm] = struct{}{}
		parts = append(parts, norm)
	}
	for _, w := range wikiRefs {
		add("wiki:" + normalizeWikiPageKey(w))
	}
	for _, a := range entityAnchors {
		add(a)
	}
	if len(parts) > 0 {
		sort.Strings(parts)
		if len(parts) > 4 {
			parts = parts[:4]
		}
		return "topic:" + shortHash(strings.Join(parts, "|"))
	}
	return "topic:" + stableTopicHash(title)
}

// collectLayer1Signals turns all Layer 1 ContextFabric sources into grounded
// PulseSignals with explicit entity anchors, wiki links, and multi-paragraph bodies.
func collectLayer1Signals(fabric *ContextFabric, now time.Time) []PulseSignal {
	if fabric == nil {
		return nil
	}
	c := pulseCopy(fabric.Locale)
	tenantID := fabric.TenantID
	signals := make([]PulseSignal, 0, 64)

	// Index Wiki pages by normalized page_key and title for cross-source linking.
	wikiByKey := make(map[string]WikiContextPage, len(fabric.WikiPages))
	for _, wp := range fabric.WikiPages {
		wikiByKey[normalizeWikiPageKey(wp.PageKey)] = wp
	}
	findRelatedWikiRefs := func(text string) []string {
		refs := extractWikiLinks(text)
		lower := strings.ToLower(text)
		for _, wp := range fabric.WikiPages {
			titleLow := strings.ToLower(strings.TrimSpace(wp.Title))
			if len([]rune(titleLow)) >= 3 && strings.Contains(lower, titleLow) {
				refs = appendUniqueString(refs, normalizeWikiPageKey(wp.PageKey), 6)
			}
		}
		for q, hits := range fabric.WikiRRFHits {
			if q != "" && signalsMatchTopic(tokenizeSignalText(text), tokenizeSignalText(q)) {
				for _, hit := range hits {
					refs = appendUniqueString(refs, hit, 6)
				}
			}
		}
		return refs
	}

	// 1. Real Commitments (memory_index.tracking_items).
	for _, ti := range fabric.TrackingItems {
		if ti.Status != "open" {
			continue
		}
		urgency := 9
		dateStr := ti.UpdatedAt.Format(dateLayout)
		body := ti.Content
		if ti.DueAt != nil {
			dateStr = ti.DueAt.Format(dateLayout)
			if !ti.DueAt.After(now.Add(24 * time.Hour)) {
				urgency = 13
			}
			body = fmt.Sprintf("%s (%s)", ti.Content, firstNonEmpty(ti.DueText, dateStr))
		} else if ti.DueText != "" {
			body = fmt.Sprintf("%s (%s)", ti.Content, ti.DueText)
		}
		wikiRefs := findRelatedWikiRefs(ti.Content)
		anchors := append([]string{"tracking:" + ti.ID}, wikiRefAnchors(wikiRefs)...)
		signals = append(signals, PulseSignal{
			EvidenceID:         "tracking:" + ti.ID,
			SourceKind:         "tracking_item",
			Title:              truncateRunes(ti.Content, 120),
			Body:               truncateRunes(body, 320),
			FirstStep:          c.ideaTrackingFirstStep,
			Date:               dateStr,
			At:                 ti.UpdatedAt,
			UrgencyBoost:       urgency,
			EntityAnchors:      anchors,
			WikiPageRefs:       wikiRefs,
			TopicSignature:     computeSemanticTopicSignature(ti.Content, anchors, wikiRefs),
			SeedTokens:         tokenizeSignalText(ti.Content),
			SuggestionCategory: "errand",
			RoutePath:          fmt.Sprintf("/t/%s/dashboard", tenantID),
			ActionHomeCategory: "due_followup.tracking_" + ti.Kind,
			Evidence: EvidenceItem{
				Label: truncateRunes(ti.Content, 100),
				Kind:  "tracking_item",
				Ref:   ti.ID,
				Date:  dateStr,
			},
		})
	}

	// 2. Compiled Daily/Weekly Memory (tomorrow_focus & unresolved_items).
	for i, focusItem := range fabric.CompiledMemory.TomorrowFocus {
		wikiRefs := findRelatedWikiRefs(focusItem)
		anchors := wikiRefAnchors(wikiRefs)
		evID := fmt.Sprintf("compiled_memory:focus_%d:%s", i, shortHash(focusItem))
		signals = append(signals, PulseSignal{
			EvidenceID:         evID,
			SourceKind:         "compiled_memory",
			Title:              truncateRunes(focusItem, 120),
			Body:               focusItem,
			FirstStep:          c.ideaCompiledMemoryFirstStep,
			Date:               now.Format(dateLayout),
			At:                 now,
			UrgencyBoost:       9,
			EntityAnchors:      anchors,
			WikiPageRefs:       wikiRefs,
			TopicSignature:     computeSemanticTopicSignature(focusItem, anchors, wikiRefs),
			SeedTokens:         tokenizeSignalText(focusItem),
			SuggestionCategory: "errand",
			RoutePath:          fmt.Sprintf("/t/%s/library/wiki", tenantID),
			Evidence: EvidenceItem{
				Label: truncateRunes(focusItem, 100),
				Kind:  "compiled_memory",
				Ref:   evID,
				Date:  now.Format(dateLayout),
			},
		})
	}
	for i, unresolved := range fabric.CompiledMemory.UnresolvedItems {
		wikiRefs := findRelatedWikiRefs(unresolved)
		anchors := wikiRefAnchors(wikiRefs)
		evID := fmt.Sprintf("compiled_memory:unresolved_%d:%s", i, shortHash(unresolved))
		signals = append(signals, PulseSignal{
			EvidenceID:         evID,
			SourceKind:         "compiled_memory",
			Title:              truncateRunes(unresolved, 120),
			Body:               unresolved,
			FirstStep:          c.ideaCompiledMemoryFirstStep,
			Date:               now.Format(dateLayout),
			At:                 now.Add(-2 * time.Hour),
			UrgencyBoost:       7,
			EntityAnchors:      anchors,
			WikiPageRefs:       wikiRefs,
			TopicSignature:     computeSemanticTopicSignature(unresolved, anchors, wikiRefs),
			SeedTokens:         tokenizeSignalText(unresolved),
			SuggestionCategory: "unblock",
			RoutePath:          fmt.Sprintf("/t/%s/library/wiki", tenantID),
			Evidence: EvidenceItem{
				Label: truncateRunes(unresolved, 100),
				Kind:  "compiled_memory",
				Ref:   evID,
				Date:  now.Format(dateLayout),
			},
		})
	}

	// 3. Anarlog Wave 1 Meetings + Owner-Private Memos + is_self Speaker Commitments.
	for _, m := range fabric.Meetings {
		mTitle := firstNonEmpty(m.Title, c.ideaMeetingFallbackTitle)
		mDate := m.CreatedAt.Format(dateLayout)
		bodyParts := make([]string, 0, 3)
		if m.PrivateMemo != "" {
			bodyParts = append(bodyParts, m.PrivateMemo)
		}
		if m.QuickNotes.Summary != "" {
			bodyParts = append(bodyParts, m.QuickNotes.Summary)
		} else if len(m.QuickNotes.KeyPoints) > 0 {
			bodyParts = append(bodyParts, strings.Join(m.QuickNotes.KeyPoints[:min(2, len(m.QuickNotes.KeyPoints))], " · "))
		}
		if len(m.SelfCommitments) > 0 {
			bodyParts = append(bodyParts, strings.Join(m.SelfCommitments[:min(2, len(m.SelfCommitments))], " · "))
		}
		body := truncateRunes(strings.Join(bodyParts, "\n"), 560)
		firstStep := c.ideaMeetingFirstStepFallback
		if len(m.SelfCommitments) > 0 {
			firstStep = m.SelfCommitments[0]
		} else if len(m.QuickNotes.ActionItems) > 0 {
			firstStep = m.QuickNotes.ActionItems[0]
		}
		wikiRefs := findRelatedWikiRefs(mTitle + " " + body)
		anchors := append([]string{"meeting:" + m.CaptureID}, m.ContactAnchors...)
		anchors = append(anchors, wikiRefAnchors(wikiRefs)...)
		urgency := 5
		if m.PrivateMemo != "" {
			urgency += 4
		}
		if len(m.SelfCommitments) > 0 {
			urgency += 4
		}
		sourceKind := "meeting"
		if m.PrivateMemo != "" {
			sourceKind = "meeting_memo"
		}
		signals = append(signals, PulseSignal{
			EvidenceID:         "meeting:" + m.CaptureID,
			SourceKind:         sourceKind,
			Title:              truncateRunes(mTitle, 120),
			Body:               firstNonEmpty(body, c.ideaMeetingSummaryFallback),
			FirstStep:          truncateRunes(firstStep, 260),
			Date:               mDate,
			At:                 m.CreatedAt,
			UrgencyBoost:       min(13, urgency),
			EntityAnchors:      anchors,
			WikiPageRefs:       wikiRefs,
			TopicSignature:     computeSemanticTopicSignature(mTitle, anchors, wikiRefs),
			SeedTokens:         tokenizeSignalText(mTitle + " " + body),
			SuggestionCategory: "errand",
			RoutePath:          fmt.Sprintf("/t/%s/library/meetings?entry=%s", tenantID, m.CaptureID),
			Evidence: EvidenceItem{
				Label: truncateRunes(mTitle, 100),
				Kind:  sourceKind,
				Ref:   m.CaptureID,
				Date:  mDate,
			},
		})
	}

	// 4. Full-Directory Personal Wiki Pages (multi-paragraph digest + wikilinks + inferred edges).
	for _, wp := range fabric.WikiPages {
		if wp.Directory == "daily" || wp.Directory == "weekly" {
			// Already consumed as structured CompiledMemory above.
			continue
		}
		wikiRefs := append([]string{normalizeWikiPageKey(wp.PageKey)}, wp.LinkedPages...)
		wikiRefs = append(wikiRefs, wp.InferredRefs...)
		anchors := wikiRefAnchors(wikiRefs)
		if wp.Directory == "people" || wp.Directory == "contacts" || wp.Directory == "clients" {
			anchors = appendUniqueString(anchors, "person:"+strings.ToLower(wp.Title), 12)
		}
		evDate := wp.UpdatedAt.Format(dateLayout)
		signals = append(signals, PulseSignal{
			EvidenceID:         "wiki:" + wp.DocumentID,
			SourceKind:         "wiki",
			Title:              truncateRunes(wp.Title, 120),
			Body:               firstNonEmpty(wp.Digest, c.ideaWikiSummaryFallback),
			FirstStep:          c.ideaWikiFirstStep,
			Date:               evDate,
			At:                 wp.UpdatedAt,
			UrgencyBoost:       4 + min(3, len(wp.InferredRefs)+len(wp.LinkedPages)),
			EntityAnchors:      anchors,
			WikiPageRefs:       wikiRefs,
			TopicSignature:     computeSemanticTopicSignature(wp.Title, anchors, wikiRefs),
			SeedTokens:         tokenizeSignalText(wp.Title + " " + wp.Digest),
			SuggestionCategory: "connection",
			RoutePath:          fmt.Sprintf("/t/%s/library/wiki", tenantID),
			Evidence: EvidenceItem{
				Label: truncateRunes(wp.Title, 100),
				Kind:  "wiki",
				Ref:   wp.DocumentID,
				Date:  evDate,
			},
		})
	}

	// 5. Work Items (unlinked open / waiting / failed).
	for _, wi := range fabric.WorkItems {
		if wi.State == "resolved" && !workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String) {
			continue
		}
		titleClean, _ := lifealchemy.ScrubPermanent(wi.Title, 110)
		if titleClean == "" {
			continue
		}
		descClean, _ := lifealchemy.ScrubPermanent(stripLegacyGoalFooter(wi.Description), 320)
		failed := workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String)
		urgency := 3
		if wi.Priority == "urgent" || wi.Priority == "high" {
			urgency += 4
		}
		if failed || wi.State == "waiting" || wi.TaskExecutionStatus.String == "waiting_for_approval" {
			urgency += 7
		}
		wikiRefs := findRelatedWikiRefs(titleClean + " " + descClean)
		anchors := append([]string{"work_item:" + wi.ID}, wikiRefAnchors(wikiRefs)...)
		if wi.GoalID.Valid && wi.GoalID.String != "" {
			anchors = append(anchors, "goal:"+wi.GoalID.String)
		}
		cat := "errand"
		actionHomeCat := ""
		if failed || wi.State == "waiting" {
			cat = "unblock"
			if wi.State == "waiting" {
				actionHomeCat = "needs_you.waiting_work_item"
			}
		}
		signals = append(signals, PulseSignal{
			EvidenceID:         "work_item:" + wi.ID,
			SourceKind:         "work_item",
			Title:              titleClean,
			Body:               firstNonEmpty(descClean, c.ideaWorkItemSummaryFallback),
			FirstStep:          c.ideaWorkItemFirstStep,
			Date:               wi.UpdatedAt.Time.UTC().Format(dateLayout),
			At:                 wi.UpdatedAt.Time.UTC(),
			UrgencyBoost:       min(14, urgency),
			EntityAnchors:      anchors,
			WikiPageRefs:       wikiRefs,
			TopicSignature:     computeSemanticTopicSignature(titleClean, anchors, wikiRefs),
			SeedTokens:         tokenizeSignalText(titleClean + " " + descClean),
			SuggestionCategory: cat,
			RoutePath:          fmt.Sprintf("/t/%s/dashboard/%s", tenantID, wi.ID),
			GoalID:             wi.GoalID.String,
			ActionHomeCategory: actionHomeCat,
			Evidence: EvidenceItem{
				Label: fmt.Sprintf("#%d · %s", wi.Number, titleClean),
				Kind:  "work_item",
				Ref:   wi.ID,
				Date:  wi.UpdatedAt.Time.UTC().Format(dateLayout),
			},
		})
	}

	// 6. Pocket Notes (up to 600 runes per note).
	for _, note := range fabric.PocketNotes {
		noteDate := note.NoteDate.Time.Format(dateLayout)
		thoughts := extractMeaningfulPocketThoughts(note.Body, 4)
		for _, thought := range thoughts {
			cleanLine, _ := lifealchemy.ScrubPermanent(thought, 140)
			if effectiveTextLength(cleanLine) < 10 {
				continue
			}
			wikiRefs := findRelatedWikiRefs(cleanLine)
			anchors := wikiRefAnchors(wikiRefs)
			evID := "pocket_note:" + noteDate + ":" + shortHash(cleanLine)
			signals = append(signals, PulseSignal{
				EvidenceID:         evID,
				SourceKind:         "pocket_note",
				Title:              cleanLine,
				Body:               truncateRunes(extractMultiParagraphDigest(note.Body, 3, 420), 420),
				FirstStep:          c.ideaPocketFirstStep,
				Date:               noteDate,
				At:                 note.UpdatedAt.Time.UTC(),
				UrgencyBoost:       5,
				EntityAnchors:      anchors,
				WikiPageRefs:       wikiRefs,
				TopicSignature:     computeSemanticTopicSignature(cleanLine, anchors, wikiRefs),
				SeedTokens:         tokenizeSignalText(cleanLine),
				SuggestionCategory: "errand",
				RoutePath:          fmt.Sprintf("/t/%s/library/day", tenantID),
				Evidence: EvidenceItem{
					Label: fmt.Sprintf(c.ideaPocketEvidenceLabel, noteDate),
					Kind:  "pocket_note",
					Ref:   "pocket:" + noteDate,
					Date:  noteDate,
				},
			})
		}
	}

	// 7. Bidirectional Room Conversations.
	for _, conv := range fabric.Conversations {
		roomName := firstNonEmpty(conv.RoomName, c.momentConversationFallbackRoom)
		wikiRefs := findRelatedWikiRefs(conv.Digest)
		anchors := append([]string{"room:" + conv.RoomID}, wikiRefAnchors(wikiRefs)...)
		evDate := conv.LatestAt.Format(dateLayout)
		titleLine := firstLineOf(conv.Digest, 120)
		signals = append(signals, PulseSignal{
			EvidenceID:         "conversation:" + conv.LatestMsgID,
			SourceKind:         "conversation",
			Title:              titleLine,
			Body:               conv.Digest,
			FirstStep:          c.ideaConversationFirstStep,
			Date:               evDate,
			At:                 conv.LatestAt,
			UrgencyBoost:       min(9, 3+actionableIntentBoost(conv.Digest)),
			EntityAnchors:      anchors,
			WikiPageRefs:       wikiRefs,
			TopicSignature:     computeSemanticTopicSignature(titleLine, anchors, wikiRefs),
			SeedTokens:         tokenizeSignalText(conv.Digest),
			SuggestionCategory: "connection",
			RoutePath:          fmt.Sprintf("/t/%s/rooms/%s/chat", tenantID, conv.RoomID),
			Evidence: EvidenceItem{
				Label: fmt.Sprintf(c.ideaConversationEvidenceLabel, truncateRunes(roomName, 40)),
				Kind:  "conversation",
				Ref:   conv.RoomID,
				Date:  evDate,
			},
		})
	}

	// 8. Pending Wiki Proposals (wiki_gap).
	for _, prop := range fabric.WikiProposals {
		pt, _ := lifealchemy.ScrubPermanent(prop.Title, 110)
		pc, _ := lifealchemy.ScrubPermanent(prop.Content, 360)
		if pt == "" {
			continue
		}
		pk := normalizeWikiPageKey(prop.PageKey)
		wikiRefs := []string{pk}
		anchors := wikiRefAnchors(wikiRefs)
		pd := prop.CreatedAt.Time.UTC().Format(dateLayout)
		signals = append(signals, PulseSignal{
			EvidenceID:         "wiki_proposal:" + prop.ID,
			SourceKind:         "wiki_proposal",
			Title:              pt,
			Body:               pc,
			FirstStep:          c.ideaWikiProposalFirstStep,
			Date:               pd,
			At:                 prop.CreatedAt.Time.UTC(),
			UrgencyBoost:       7,
			EntityAnchors:      anchors,
			WikiPageRefs:       wikiRefs,
			TopicSignature:     computeSemanticTopicSignature(pt, anchors, wikiRefs),
			SeedTokens:         tokenizeSignalText(pt + " " + pc),
			SuggestionCategory: "wiki_gap",
			RoutePath:          fmt.Sprintf("/t/%s/library/wiki", tenantID),
			Evidence: EvidenceItem{
				Label: pt,
				Kind:  "wiki",
				Ref:   prop.PageKey,
				Date:  pd,
			},
		})
	}

	// 9. Workspace Documents (multi-paragraph digest!).
	for _, d := range fabric.Documents {
		dt, _ := lifealchemy.ScrubPermanent(d.Title, 110)
		if dt == "" {
			continue
		}
		ds, _ := lifealchemy.ScrubPermanent(extractMultiParagraphDigest(d.Content, 3, 420), 420)
		wikiRefs := findRelatedWikiRefs(dt + " " + ds)
		anchors := append([]string{"document:" + d.ID}, wikiRefAnchors(wikiRefs)...)
		dd := d.UpdatedAt.Time.UTC().Format(dateLayout)
		signals = append(signals, PulseSignal{
			EvidenceID:         "document:" + d.ID,
			SourceKind:         "document",
			Title:              dt,
			Body:               firstNonEmpty(ds, c.ideaDocumentSummary),
			FirstStep:          c.ideaDocumentFirstStep,
			Date:               dd,
			At:                 d.UpdatedAt.Time.UTC(),
			UrgencyBoost:       4,
			EntityAnchors:      anchors,
			WikiPageRefs:       wikiRefs,
			TopicSignature:     computeSemanticTopicSignature(dt, anchors, wikiRefs),
			SeedTokens:         tokenizeSignalText(dt + " " + ds),
			SuggestionCategory: "connection",
			RoutePath:          fmt.Sprintf("/t/%s/library/wiki", tenantID),
			Evidence: EvidenceItem{
				Label: fmt.Sprintf(c.ideaDocumentEvidenceLabel, truncateRunes(dt, 60)),
				Kind:  "document",
				Ref:   d.ID,
				Date:  dd,
			},
		})
	}

	// 10. Failed Automation Runs (unblock).
	seenFailed := make(map[string]struct{})
	for _, run := range fabric.RoutineRuns {
		if run.Status != "failed" {
			continue
		}
		if _, dup := seenFailed[run.RoutineID]; dup {
			continue
		}
		seenFailed[run.RoutineID] = struct{}{}
		rName, _ := lifealchemy.ScrubPermanent(run.RoutineName, 90)
		if rName == "" {
			continue
		}
		errClean, _ := lifealchemy.ScrubPermanent(firstNonEmpty(run.ErrorMessage, run.Summary), 280)
		rd := run.EventAt.Time.UTC().Format(dateLayout)
		anchors := []string{"routine:" + run.RoutineID}
		signals = append(signals, PulseSignal{
			EvidenceID:         "automation:" + run.RoutineID,
			SourceKind:         "automation",
			Title:              rName,
			Body:               firstNonEmpty(errClean, c.momentAutomationFailedFallback),
			FirstStep:          c.ideaAutomationFirstStep,
			Date:               rd,
			At:                 run.EventAt.Time.UTC(),
			UrgencyBoost:       11,
			EntityAnchors:      anchors,
			TopicSignature:     computeSemanticTopicSignature(rName, anchors, nil),
			SeedTokens:         tokenizeSignalText(rName + " " + errClean),
			SuggestionCategory: "unblock",
			RoutePath:          fmt.Sprintf("/t/%s/rooms/%s/chat", tenantID, run.RoomID),
			Evidence: EvidenceItem{
				Label: fmt.Sprintf("%s · %s", c.sourceAutomations, rName),
				Kind:  "automation",
				Ref:   run.RoomID,
				Date:  rd,
			},
		})
	}

	_ = wikiByKey
	return signals
}

// buildSemanticTopicClusters groups Layer 1 signals using semantic entity/wiki
// anchors and immutable seed matching (ZERO 2-gram snowball token mutation!),
// evicting already-resolved items and applying the negative-feedback gate.
func buildSemanticTopicClusters(
	signals []PulseSignal,
	resolved *ResolvedIndex,
	gate *SuppressionGate,
	now time.Time,
	maxClusters int,
) []TopicCluster {
	if len(signals) == 0 || maxClusters <= 0 {
		return nil
	}

	// Step 1: Evict resolved items and suppressed topics BEFORE clustering.
	eligible := make([]PulseSignal, 0, len(signals))
	for _, sig := range signals {
		if resolved != nil && resolved.IsResolved(sig.EvidenceID, sig.Title, sig.Body) {
			continue
		}
		if gate != nil {
			if suppressed, _ := gate.IsSuppressed(sig.TopicSignature, sig.EntityAnchors, sig.Title, sig.Body, sig.ActionHomeCategory); suppressed {
				continue
			}
		}
		eligible = append(eligible, sig)
	}
	if len(eligible) == 0 {
		return nil
	}

	// Step 2: Order by urgency then recency so strongest anchors seed clusters.
	sort.SliceStable(eligible, func(i, j int) bool {
		if eligible[i].UrgencyBoost != eligible[j].UrgencyBoost {
			return eligible[i].UrgencyBoost > eligible[j].UrgencyBoost
		}
		if eligible[i].At.Equal(eligible[j].At) {
			return eligible[i].EvidenceID < eligible[j].EvidenceID
		}
		return eligible[i].At.After(eligible[j].At)
	})

	used := make(map[string]struct{}, len(eligible))
	clusters := make([]TopicCluster, 0, min(len(eligible), maxClusters*2))
	seenTopicSigs := make(map[string]struct{}, maxClusters*2)

	for i, seed := range eligible {
		if _, ok := used[seed.EvidenceID]; ok {
			continue
		}
		// Keep seed's entity/wiki anchors and seed tokens IMMUTABLE so cluster
		// matching NEVER suffers from snowball drift!
		seedAnchorSet := toAnchorSet(seed.EntityAnchors, seed.WikiPageRefs)
		seedTokens := seed.SeedTokens

		members := []PulseSignal{seed}
		used[seed.EvidenceID] = struct{}{}
		distinctSources := map[string]struct{}{seed.SourceKind: {}}
		allAnchors := append([]string(nil), seed.EntityAnchors...)
		allWikiRefs := append([]string(nil), seed.WikiPageRefs...)
		evList := []EvidenceItem{seed.Evidence}
		evIDs := []string{seed.EvidenceID}
		latestAt := seed.At
		maxUrgency := seed.UrgencyBoost

		for j := i + 1; j < len(eligible) && len(members) < 4; j++ {
			cand := eligible[j]
			if _, ok := used[cand.EvidenceID]; ok {
				continue
			}
			if !signalMatchesImmutableSeed(seedAnchorSet, seedTokens, cand) {
				continue
			}
			used[cand.EvidenceID] = struct{}{}
			members = append(members, cand)
			distinctSources[cand.SourceKind] = struct{}{}
			evList = append(evList, cand.Evidence)
			evIDs = append(evIDs, cand.EvidenceID)
			for _, a := range cand.EntityAnchors {
				allAnchors = appendUniqueString(allAnchors, a, 16)
			}
			for _, w := range cand.WikiPageRefs {
				allWikiRefs = appendUniqueString(allWikiRefs, w, 12)
			}
			if cand.At.After(latestAt) {
				latestAt = cand.At
			}
			if cand.UrgencyBoost > maxUrgency {
				maxUrgency = cand.UrgencyBoost
			}
		}

		topicSig := seed.TopicSignature
		if topicSig == "" {
			topicSig = computeSemanticTopicSignature(seed.Title, allAnchors, allWikiRefs)
		}
		// Hard diversity: max 1 cluster per canonical topic signature.
		if _, dupSig := seenTopicSigs[topicSig]; dupSig {
			continue
		}
		seenTopicSigs[topicSig] = struct{}{}

		// Re-check cluster-level suppression across aggregated anchors.
		if gate != nil {
			if suppressed, _ := gate.IsSuppressed(topicSig, allAnchors, seed.Title, seed.Body, seed.ActionHomeCategory); suppressed {
				continue
			}
		}

		focusBoost := 0
		fatigueCount := 0
		if gate != nil {
			focusBoost, fatigueCount = gate.FocusAndGuidelineBoost(topicSig, seed.Title, seed.Body)
		}
		score := computeIdeaSignalScoreV2(
			len(distinctSources),
			len(members),
			now.Sub(latestAt),
			maxUrgency,
			actionableIntentBoost(seed.Title+" "+seed.Body),
			seed.GoalID != "",
		) + focusBoost
		score = clamp(score, 20, 100)

		category := seed.SuggestionCategory
		if len(distinctSources) >= 2 && category == "errand" && len(allWikiRefs) > 0 {
			category = "connection"
		}
		clusters = append(clusters, TopicCluster{
			TopicSignature:     topicSig,
			CanonicalTitle:     seed.Title,
			Summary:            seed.Body,
			FirstStep:          seed.FirstStep,
			SuggestionCategory: category,
			EntityAnchors:      allAnchors,
			WikiPageRefs:       allWikiRefs,
			Signals:            members,
			Evidence:           evList,
			EvidenceIDs:        evIDs,
			DistinctSources:    distinctSources,
			LatestAt:           latestAt,
			Score:              score,
			ExposureFatigue:    fatigueCount,
			FocusBoost:         focusBoost,
			RoutePath:          seed.RoutePath,
			GoalID:             seed.GoalID,
		})
	}

	sort.SliceStable(clusters, func(i, j int) bool {
		if clusters[i].Score != clusters[j].Score {
			return clusters[i].Score > clusters[j].Score
		}
		if clusters[i].LatestAt.Equal(clusters[j].LatestAt) {
			return clusters[i].TopicSignature < clusters[j].TopicSignature
		}
		return clusters[i].LatestAt.After(clusters[j].LatestAt)
	})
	if len(clusters) > maxClusters {
		clusters = clusters[:maxClusters]
	}
	return clusters
}

func toAnchorSet(anchors, wikiRefs []string) map[string]struct{} {
	set := make(map[string]struct{}, len(anchors)+len(wikiRefs))
	for _, a := range anchors {
		norm := normalizeEntityAnchor(a)
		if norm == "" {
			continue
		}
		// Only group on cross-source semantic anchors (wiki/person/contact/goal/routine),
		// not unique per-row IDs like work_item:wi_1 or meeting:cap_1.
		if isGroupableAnchor(norm) {
			set[norm] = struct{}{}
		}
	}
	for _, w := range wikiRefs {
		if norm := normalizeWikiPageKey(w); norm != "" {
			set["wiki:"+norm] = struct{}{}
		}
	}
	return set
}

func isGroupableAnchor(anchor string) bool {
	return strings.HasPrefix(anchor, "wiki:") ||
		strings.HasPrefix(anchor, "person:") ||
		strings.HasPrefix(anchor, "contact:") ||
		strings.HasPrefix(anchor, "goal:") ||
		strings.HasPrefix(anchor, "routine:")
}

// signalMatchesImmutableSeed checks whether cand belongs to the seed's semantic
// topic via shared entity/wiki anchors or strict immutable seed overlap.
func signalMatchesImmutableSeed(seedAnchors map[string]struct{}, seedTokens map[string]struct{}, cand PulseSignal) bool {
	if len(seedAnchors) > 0 {
		for _, a := range cand.EntityAnchors {
			norm := normalizeEntityAnchor(a)
			if _, hit := seedAnchors[norm]; hit {
				return true
			}
		}
		for _, w := range cand.WikiPageRefs {
			if _, hit := seedAnchors["wiki:"+normalizeWikiPageKey(w)]; hit {
				return true
			}
		}
	}
	// Secondary semantic overlap strictly against the IMMUTABLE seedTokens
	// (never against an expanding cluster token bag), requiring stronger
	// containment so unrelated signals never snowball together.
	if len(seedTokens) < 2 || len(cand.SeedTokens) < 2 {
		return false
	}
	jaccard, containment, shared := signalSimilarity(seedTokens, cand.SeedTokens)
	return shared >= 2 && (jaccard >= 0.28 || containment >= 0.55)
}

func wikiRefAnchors(wikiRefs []string) []string {
	out := make([]string, 0, len(wikiRefs))
	for _, w := range wikiRefs {
		if norm := normalizeWikiPageKey(w); norm != "" {
			out = appendUniqueString(out, "wiki:"+norm, 12)
		}
	}
	return out
}

func firstLineOf(text string, maxRunes int) string {
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			return truncateRunes(trimmed, maxRunes)
		}
	}
	return truncateRunes(strings.TrimSpace(text), maxRunes)
}
