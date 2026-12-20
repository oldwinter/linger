package personalpulse

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type rawPulseSignal struct {
	ID           string
	SourceKind   string // work_item, pocket_note, meeting, wiki, wiki_proposal, conversation, document, automation
	Title        string
	Summary      string
	FirstStep    string
	Date         string
	At           time.Time
	UrgencyBoost int
	Evidence     EvidenceItem
	Tokens       map[string]struct{}
}

// clusterCrossSourceSignals groups topically overlapping signals drawn from
// two or more distinct local sources into cohesive multi-source Idea sparks.
func clusterCrossSourceSignals(
	signals []rawPulseSignal,
	now time.Time,
	locale Locale,
	alignedWithActiveGoal func(string) bool,
	maxClusters int,
) ([]candidateIdea, map[string]struct{}) {
	if len(signals) < 2 || maxClusters <= 0 {
		return nil, nil
	}
	c := pulseCopy(locale)
	used := make(map[string]struct{}, len(signals))
	out := make([]candidateIdea, 0, maxClusters)

	// Prefer starting clusters from richer/fresher sources (wiki, meeting, document, work_item, pocket_note, conversation).
	ordered := append([]rawPulseSignal(nil), signals...)
	sort.SliceStable(ordered, func(i, j int) bool {
		if ordered[i].UrgencyBoost != ordered[j].UrgencyBoost {
			return ordered[i].UrgencyBoost > ordered[j].UrgencyBoost
		}
		return ordered[i].At.After(ordered[j].At)
	})

	for i, seed := range ordered {
		if len(out) >= maxClusters {
			break
		}
		if _, ok := used[seed.ID]; ok || len(seed.Tokens) < 2 {
			continue
		}
		members := []rawPulseSignal{seed}
		distinctKinds := map[string]struct{}{seed.SourceKind: {}}
		clusterTokens := make(map[string]struct{}, len(seed.Tokens)*2)
		for tok := range seed.Tokens {
			clusterTokens[tok] = struct{}{}
		}

		for j := i + 1; j < len(ordered) && len(members) < 4; j++ {
			cand := ordered[j]
			if _, ok := used[cand.ID]; ok || len(cand.Tokens) < 2 {
				continue
			}
			// Avoid clustering two identical-source notes unless there is also cross-source support.
			if !signalsMatchTopic(clusterTokens, cand.Tokens) {
				continue
			}
			members = append(members, cand)
			distinctKinds[cand.SourceKind] = struct{}{}
			for tok := range cand.Tokens {
				clusterTokens[tok] = struct{}{}
			}
		}

		// Require genuine cross-source corroboration (at least 2 distinct source kinds,
		// OR 2+ wiki pages colliding).
		isWikiCollision := len(distinctKinds) == 1 && seed.SourceKind == "wiki" && len(members) >= 2
		if len(distinctKinds) < 2 && !isWikiCollision {
			continue
		}

		evList := make([]EvidenceItem, 0, len(members))
		sourceNames := make([]string, 0, len(distinctKinds))
		seenSourceNames := make(map[string]struct{}, len(distinctKinds))
		matchedTitles := make([]string, 0, len(members))
		latestAt := seed.At
		maxUrgency := seed.UrgencyBoost
		var combinedText strings.Builder
		for _, m := range members {
			used[m.ID] = struct{}{}
			evList = append(evList, m.Evidence)
			matchedTitles = append(matchedTitles, truncateRunes(m.Title, 42))
			if m.At.After(latestAt) {
				latestAt = m.At
			}
			if m.UrgencyBoost > maxUrgency {
				maxUrgency = m.UrgencyBoost
			}
			sname := localizeSourceKindWord(locale, m.SourceKind)
			if _, seen := seenSourceNames[sname]; !seen {
				seenSourceNames[sname] = struct{}{}
				sourceNames = append(sourceNames, sname)
			}
			combinedText.WriteString(m.Title)
			combinedText.WriteByte(' ')
			combinedText.WriteString(m.Summary)
			combinedText.WriteByte(' ')
		}

		origin := "local_pattern"
		if _, hasWiki := distinctKinds["wiki"]; hasWiki {
			origin = "wiki_collision"
		}
		sep := ", "
		if locale.IsChinese() {
			sep = "\u3001"
		}
		title := truncateRunes(seed.Title, 140)
		summary := firstNonEmpty(
			seed.Summary,
			fmt.Sprintf(c.ideaCrossSourceSummary, strings.Join(sourceNames, sep)),
		)
		whyNow := fmt.Sprintf(
			c.ideaCrossSourceWhyNow,
			len(evList),
			truncateRunes(strings.Join(matchedTitles, sep), 160),
		)
		firstStep := firstNonEmpty(seed.FirstStep, c.ideaCrossSourceFirstStep)
		aligned := alignedWithActiveGoal != nil && alignedWithActiveGoal(combinedText.String())
		intent := actionableIntentBoost(combinedText.String())
		score := computeIdeaSignalScoreV2(len(distinctKinds), len(evList), now.Sub(latestAt), max(6, maxUrgency), intent, aligned)

		tags := []string{c.tagCrossSource, c.tagSynthesis}
		if _, hasWiki := distinctKinds["wiki"]; hasWiki {
			tags = append([]string{c.tagWiki}, tags...)
		}
		out = append(out, candidateIdea{
			SourceKey:          "cluster:" + stableTopicHash(combinedText.String()),
			OriginKind:         origin,
			Title:              title,
			Summary:            truncateRunes(summary, 600),
			WhyNow:             truncateRunes(whyNow, 400),
			SuggestedFirstStep: truncateRunes(firstStep, 320),
			Evidence:           evList,
			Tags:               tags,
			Confidence:         score,
		})
	}
	return out, used
}

// DistillIdeas scans the owner's real local-first TeamHub data across Tasks,
// Pocket Notes, finalized Meetings, Personal Wiki (Memory + Postgres), pending
// Wiki Proposals, Human Conversations, Workspace Documents, Automation Runs,
// and mature Life Alchemy undercurrents; clusters cross-source topics using
// CJK+EN NLP; deduplicates against existing active Goals and Ideas; optionally
// refines sparks via an available LLM with strict locale lock; and idempotently
// inserts or locale-refreshes fresh auto-distilled sparks.
func (s *Service) DistillIdeas(ctx context.Context, tenantID, ownerActorID string, input DistillIdeasInput) (DistillIdeasResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return DistillIdeasResult{}, err
	}
	now := s.nowUTC()
	scanned := make([]string, 0, 9)
	candidates := make([]candidateIdea, 0, 20)
	allSignals := make([]rawPulseSignal, 0, 48)
	sampleTexts := make([]string, 0, 24)

	// 1. Load active Goals so we skip already-linked tasks, detect Goal duplicates,
	// and boost strategically aligned sparks.
	goalRows, err := s.queries.ListPersonalGoalsByOwner(ctx, store.ListPersonalGoalsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxGoalsPerOwner,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	goalLinkedWorkIDs := make(map[string]struct{})
	activeGoalTokens := make([]map[string]struct{}, 0, len(goalRows))
	for _, row := range goalRows {
		g := goalFromRow(row)
		sampleTexts = append(sampleTexts, g.Title)
		for _, wiID := range g.LinkedWorkItemIDs {
			goalLinkedWorkIDs[wiID] = struct{}{}
		}
		for _, cp := range g.Checkpoints {
			if cp.WorkItemID != "" {
				goalLinkedWorkIDs[cp.WorkItemID] = struct{}{}
			}
		}
		if g.Status == "active" || g.Status == "paused" {
			toks := tokenizeSignalText(g.Title + " " + g.Outcome)
			if len(toks) > 0 {
				activeGoalTokens = append(activeGoalTokens, toks)
			}
		}
	}
	alignedWithActiveGoal := func(text string) bool {
		toks := tokenizeSignalText(text)
		for _, goalToks := range activeGoalTokens {
			if signalsMatchTopic(toks, goalToks) && !signalsStronglyDuplicate(toks, goalToks) {
				return true
			}
		}
		return false
	}
	duplicatesActiveGoal := func(text string) bool {
		toks := tokenizeSignalText(text)
		for _, goalToks := range activeGoalTokens {
			if signalsStronglyDuplicate(toks, goalToks) {
				return true
			}
		}
		return false
	}

	// 2. Collect raw workspace sources before resolving fallback content locale.
	workItems, err := s.queries.ListRecentOwnerWorkItemsForPulse(ctx, store.ListRecentOwnerWorkItemsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    30,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	scanned = append(scanned, "work_items")
	for _, wi := range workItems {
		if len(sampleTexts) < 24 {
			sampleTexts = append(sampleTexts, wi.Title)
		}
	}

	startDate := now.AddDate(0, 0, -14)
	endDate := now.AddDate(0, 0, 1)
	notes, err := s.queries.ListPocketNotesInDateRange(ctx, store.ListPocketNotesInDateRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartDate:    toPGDate(startDate),
		EndDate:      toPGDate(endDate),
		LimitRows:    12,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	scanned = append(scanned, "pocket_notes")
	for _, n := range notes {
		if len(sampleTexts) < 24 {
			sampleTexts = append(sampleTexts, truncateRunes(n.Body, 120))
		}
	}

	meetings, err := s.queries.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(now.AddDate(0, 0, -21)),
		EndAt:        toPGTimestamptz(now.Add(time.Hour)),
		LimitRows:    8,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	scanned = append(scanned, "meetings")
	for _, m := range meetings {
		if len(sampleTexts) < 24 {
			sampleTexts = append(sampleTexts, m.Title)
		}
	}

	undercurrents, err := s.queries.ListLifeUndercurrentsByOwner(ctx, store.ListLifeUndercurrentsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    6,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	scanned = append(scanned, "life_undercurrents")

	// Additional real local sources (degrade cleanly if optional query fails).
	chatMsgs, chatErr := s.queries.ListRecentHumanConversationMessagesForPulse(ctx, store.ListRecentHumanConversationMessagesForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(now.AddDate(0, 0, -14)),
		EndAt:        toPGTimestamptz(now.Add(time.Hour)),
		LimitRows:    30,
	})
	if chatErr == nil {
		scanned = append(scanned, "conversations")
		for _, msg := range chatMsgs {
			if len(sampleTexts) < 24 {
				sampleTexts = append(sampleTexts, truncateRunes(msg.Body, 120))
			}
		}
	} else if s.logger != nil {
		s.logger.Warn("personal pulse conversations scan skipped", "error", chatErr)
	}

	recentDocs, docErr := s.queries.ListRecentOwnerDocumentsForPulse(ctx, store.ListRecentOwnerDocumentsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(now.AddDate(0, 0, -21)),
		EndAt:        toPGTimestamptz(now.Add(time.Hour)),
		LimitRows:    12,
	})
	if docErr == nil {
		scanned = append(scanned, "documents")
		for _, d := range recentDocs {
			if len(sampleTexts) < 24 {
				sampleTexts = append(sampleTexts, d.Title)
			}
		}
	} else if s.logger != nil {
		s.logger.Warn("personal pulse documents scan skipped", "error", docErr)
	}

	wikiProposals, propErr := s.queries.ListPendingOwnerWikiProposalsForPulse(ctx, store.ListPendingOwnerWikiProposalsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    10,
	})
	if propErr == nil {
		scanned = append(scanned, "wiki_proposals")
		for _, p := range wikiProposals {
			if len(sampleTexts) < 24 {
				sampleTexts = append(sampleTexts, p.Title)
			}
		}
	} else if s.logger != nil {
		s.logger.Warn("personal pulse wiki proposals scan skipped", "error", propErr)
	}

	routineRuns, runErr := s.queries.ListRecentOwnerRoutineRunsForPulse(ctx, store.ListRecentOwnerRoutineRunsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(now.AddDate(0, 0, -14)),
		EndAt:        toPGTimestamptz(now.Add(time.Hour)),
		LimitRows:    12,
	})
	if runErr == nil {
		scanned = append(scanned, "automations")
	} else if s.logger != nil {
		s.logger.Warn("personal pulse automations scan skipped", "error", runErr)
	}

	// Resolve target locale after collecting workspace samples for fallback detection.
	locale := ResolveLocale(input.Locale, input.AcceptLanguage, sampleTexts...)
	c := pulseCopy(locale)

	// --- Extract signals from each source ---

	// A. Personal-scope open/waiting/failed Work Items not linked to any Goal.
	eligibleWIs := make([]store.ListRecentOwnerWorkItemsForPulseRow, 0, len(workItems))
	for _, wi := range workItems {
		if wi.State == "resolved" && !workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String) {
			continue
		}
		if wi.GoalID.Valid && wi.GoalID.String != "" {
			continue
		}
		if _, linked := goalLinkedWorkIDs[wi.ID]; linked {
			continue
		}
		eligibleWIs = append(eligibleWIs, wi)
	}
	sort.SliceStable(eligibleWIs, func(i, j int) bool {
		si := workItemFocusUrgency(eligibleWIs[i], now)
		sj := workItemFocusUrgency(eligibleWIs[j], now)
		if si != sj {
			return si > sj
		}
		return eligibleWIs[i].UpdatedAt.Time.After(eligibleWIs[j].UpdatedAt.Time)
	})
	workItemCandidates := make([]candidateIdea, 0, 3)
	for i, wi := range eligibleWIs {
		titleClean, _ := lifealchemy.ScrubPermanent(wi.Title, 110)
		if titleClean == "" {
			continue
		}
		descClean, _ := lifealchemy.ScrubPermanent(stripLegacyGoalFooter(wi.Description), 320)
		age := now.Sub(wi.UpdatedAt.Time)
		ageDays := int(age.Hours() / 24)
		urgency := 2
		if wi.Priority == "urgent" || wi.Priority == "high" {
			urgency += 5
		}
		failed := workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String)
		if wi.State == "waiting" || wi.TaskExecutionStatus.String == "waiting_for_approval" || failed {
			urgency += 7
		} else if ageDays >= 2 {
			urgency += 6
		}
		ev := EvidenceItem{
			Label: fmt.Sprintf("#%d · %s", wi.Number, titleClean),
			Kind:  "work_item",
			Ref:   wi.ID,
			Date:  wi.UpdatedAt.Time.UTC().Format(dateLayout),
		}
		allSignals = append(allSignals, rawPulseSignal{
			ID:           "work_item:" + wi.ID,
			SourceKind:   "work_item",
			Title:        titleClean,
			Summary:      descClean,
			FirstStep:    c.ideaWorkItemFirstStep,
			Date:         ev.Date,
			At:           wi.UpdatedAt.Time.UTC(),
			UrgencyBoost: urgency,
			Evidence:     ev,
			Tokens:       tokenizeSignalText(titleClean + " " + descClean),
		})
		if i >= 3 {
			continue
		}
		stateLabel := localizeStateWord(locale, wi.State)
		prioLabel := localizePriorityWord(locale, wi.Priority)
		why := fmt.Sprintf(c.ideaWorkItemWhyUnlinked, wi.Number, stateLabel, prioLabel)
		firstStep := c.ideaWorkItemFirstStep
		if failed {
			why = fmt.Sprintf(c.ideaWorkItemWhyFailed, wi.Number)
			firstStep = fmt.Sprintf(c.ideaWorkItemFailedFirstStep, wi.Number)
		} else if ageDays >= 2 {
			why = fmt.Sprintf(c.ideaWorkItemWhyStalled, wi.Number, stateLabel, ageDays)
		}
		workItemCandidates = append(workItemCandidates, candidateIdea{
			SourceKey:          "work_item:" + wi.ID,
			OriginKind:         "unmet_promise",
			Title:              truncateRunes(titleClean, 140),
			Summary:            firstNonEmpty(descClean, c.ideaWorkItemSummaryFallback),
			WhyNow:             why,
			SuggestedFirstStep: firstStep,
			Evidence:           []EvidenceItem{ev},
			Tags:               []string{c.tagFollowUp, c.tagTask},
			Confidence:         computeIdeaSignalScoreV2(1, 1, age, urgency, actionableIntentBoost(titleClean+" "+descClean), alignedWithActiveGoal(titleClean+" "+descClean)),
		})
	}

	// B. Recent Pocket Notes (CJK-aware length threshold).
	pocketCandidates := make([]candidateIdea, 0, 3)
	for _, note := range notes {
		thoughts := extractMeaningfulPocketThoughts(note.Body, 3)
		noteDate := note.NoteDate.Time.Format(dateLayout)
		for _, thought := range thoughts {
			cleanLine, _ := lifealchemy.ScrubPermanent(thought, 120)
			if effectiveTextLength(cleanLine) < 10 {
				continue
			}
			ev := EvidenceItem{
				Label: fmt.Sprintf(c.ideaPocketEvidenceLabel, noteDate),
				Kind:  "pocket_note",
				Ref:   "pocket:" + noteDate,
				Date:  noteDate,
			}
			sigID := "pocket_note:" + noteDate + ":" + stableTopicHash(cleanLine)
			allSignals = append(allSignals, rawPulseSignal{
				ID:           sigID,
				SourceKind:   "pocket_note",
				Title:        cleanLine,
				Summary:      fmt.Sprintf(c.ideaPocketSummary, noteDate),
				FirstStep:    c.ideaPocketFirstStep,
				Date:         noteDate,
				At:           note.UpdatedAt.Time.UTC(),
				UrgencyBoost: 4,
				Evidence:     ev,
				Tokens:       tokenizeSignalText(cleanLine),
			})
			if len(pocketCandidates) >= 3 {
				continue
			}
			age := now.Sub(note.UpdatedAt.Time.UTC())
			pocketCandidates = append(pocketCandidates, candidateIdea{
				SourceKey:          sigID,
				OriginKind:         "pocket_note",
				Title:              truncateRunes(cleanLine, 140),
				Summary:            truncateRunes(fmt.Sprintf(c.ideaPocketSummary, noteDate), 600),
				WhyNow:             fmt.Sprintf(c.ideaPocketWhyNow, noteDate),
				SuggestedFirstStep: c.ideaPocketFirstStep,
				Evidence:           []EvidenceItem{ev},
				Tags:               []string{c.tagPocketNote, c.tagCapture},
				Confidence:         computeIdeaSignalScoreV2(1, 1, age, 4, actionableIntentBoost(cleanLine), alignedWithActiveGoal(cleanLine)),
			})
		}
	}

	// C. Finalized Meetings (quick_notes summary & action items).
	meetingCandidates := make([]candidateIdea, 0, 2)
	for _, m := range meetings {
		parsed := parseMeetingQuickNotes(m.QuickNotes)
		mTitleRaw := firstNonEmpty(m.Title, parsed.Title)
		mTitle, _ := lifealchemy.ScrubPermanent(mTitleRaw, 110)
		if mTitle == "" {
			mTitle = c.ideaMeetingFallbackTitle
		}
		mDate := m.CreatedAt.Time.UTC().Format(dateLayout)
		summaryRaw := parsed.Summary
		if summaryRaw == "" && len(parsed.KeyPoints) > 0 {
			summaryRaw = strings.Join(parsed.KeyPoints[:min(2, len(parsed.KeyPoints))], " · ")
		}
		summaryClean, _ := lifealchemy.ScrubPermanent(summaryRaw, 420)
		firstStepRaw := ""
		if len(parsed.ActionItems) > 0 {
			firstStepRaw = parsed.ActionItems[0]
		} else if len(parsed.Decisions) > 0 {
			firstStepRaw = parsed.Decisions[0]
		}
		firstStepClean, _ := lifealchemy.ScrubPermanent(firstStepRaw, 260)
		ev := EvidenceItem{
			Label: mTitle,
			Kind:  "meeting",
			Ref:   m.ID,
			Date:  mDate,
		}
		urgency := 4
		if len(parsed.ActionItems) > 0 {
			urgency += 6
		}
		allSignals = append(allSignals, rawPulseSignal{
			ID:           "meeting:" + m.ID,
			SourceKind:   "meeting",
			Title:        mTitle,
			Summary:      firstNonEmpty(summaryClean, firstStepClean),
			FirstStep:    firstNonEmpty(firstStepClean, c.ideaMeetingFirstStepFallback),
			Date:         mDate,
			At:           m.CreatedAt.Time.UTC(),
			UrgencyBoost: urgency,
			Evidence:     ev,
			Tokens:       tokenizeSignalText(mTitle + " " + summaryClean + " " + firstStepClean),
		})
		if len(meetingCandidates) >= 2 {
			continue
		}
		why := fmt.Sprintf(c.ideaMeetingWhyOpen, mDate)
		if len(parsed.ActionItems) > 0 {
			why = fmt.Sprintf(c.ideaMeetingWhyCount, mDate, len(parsed.ActionItems))
		}
		meetingCandidates = append(meetingCandidates, candidateIdea{
			SourceKey:          "meeting:" + m.ID,
			OriginKind:         "meeting",
			Title:              truncateRunes(mTitle, 140),
			Summary:            firstNonEmpty(summaryClean, c.ideaMeetingSummaryFallback),
			WhyNow:             why,
			SuggestedFirstStep: firstNonEmpty(firstStepClean, c.ideaMeetingFirstStepFallback),
			Evidence:           []EvidenceItem{ev},
			Tags:               []string{c.tagMeeting, c.tagCommitments},
			Confidence:         computeIdeaSignalScoreV2(1, 1+min(1, len(parsed.ActionItems)), now.Sub(m.CreatedAt.Time.UTC()), urgency, actionableIntentBoost(mTitle+" "+summaryClean), alignedWithActiveGoal(mTitle+" "+summaryClean)),
		})
	}

	// D. Personal Wiki pages (Memory service + direct Postgres fallback so Wiki never starves).
	type wikiItem struct {
		ID      string
		Title   string
		Summary string
		Date    string
		At      time.Time
		Tokens  map[string]struct{}
	}
	wikis := make([]wikiItem, 0, 24)
	seenWikiIDs := make(map[string]struct{})
	if s.memory != nil {
		scanned = append(scanned, "personal_wiki")
		limit := 24
		page, memErr := s.memory.ListPersonalMemoryEntries(ctx, tenantID, ownerActorID, nil, nil, &limit)
		if memErr != nil && s.logger != nil {
			s.logger.Warn("personal pulse memory wiki scan failed; using postgres fallback", "error", memErr)
		}
		if memErr == nil {
			for _, entry := range page.Items {
				ct, _ := lifealchemy.ScrubPermanent(entry.Title, 100)
				cs, _ := lifealchemy.ScrubPermanent(entry.Summary, 320)
				if ct == "" {
					continue
				}
				ed := entry.UpdatedAt.UTC().Format(dateLayout)
				if entry.Date != nil {
					ed = entry.Date.Time.Format(dateLayout)
				}
				seenWikiIDs[entry.Id] = struct{}{}
				wikis = append(wikis, wikiItem{
					ID:      entry.Id,
					Title:   ct,
					Summary: cs,
					Date:    ed,
					At:      entry.UpdatedAt.UTC(),
					Tokens:  tokenizeSignalText(ct + " " + cs),
				})
			}
		}
	}
	if pgWikis, pgWikiErr := s.queries.ListPublishedPersonalWikiContextPages(ctx, store.ListPublishedPersonalWikiContextPagesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		RowLimit:     20,
	}); pgWikiErr == nil && len(pgWikis) > 0 {
		if s.memory == nil {
			scanned = append(scanned, "personal_wiki")
		}
		for _, wp := range pgWikis {
			if _, dup := seenWikiIDs[wp.DocumentID]; dup {
				continue
			}
			ct, _ := lifealchemy.ScrubPermanent(wp.DocumentTitle, 100)
			if ct == "" {
				continue
			}
			cs := ""
			if thoughts := extractMeaningfulPocketThoughts(wp.Content, 1); len(thoughts) > 0 {
				cs, _ = lifealchemy.ScrubPermanent(thoughts[0], 320)
			}
			ed := wp.UpdatedAt.Time.UTC().Format(dateLayout)
			seenWikiIDs[wp.DocumentID] = struct{}{}
			wikis = append(wikis, wikiItem{
				ID:      wp.DocumentID,
				Title:   ct,
				Summary: cs,
				Date:    ed,
				At:      wp.UpdatedAt.Time.UTC(),
				Tokens:  tokenizeSignalText(ct + " " + cs),
			})
		}
	}
	for _, w := range wikis {
		allSignals = append(allSignals, rawPulseSignal{
			ID:           "wiki:" + w.ID,
			SourceKind:   "wiki",
			Title:        w.Title,
			Summary:      firstNonEmpty(w.Summary, c.ideaWikiSummaryFallback),
			FirstStep:    c.ideaWikiFirstStep,
			Date:         w.Date,
			At:           w.At,
			UrgencyBoost: 3,
			Evidence: EvidenceItem{
				Label: w.Title,
				Kind:  "wiki",
				Ref:   w.ID,
				Date:  w.Date,
			},
			Tokens: w.Tokens,
		})
	}

	// E. Pending Wiki Proposals (high-signal knowledge gaps).
	proposalCandidates := make([]candidateIdea, 0, 2)
	for i, prop := range wikiProposals {
		pt, _ := lifealchemy.ScrubPermanent(prop.Title, 110)
		pc, _ := lifealchemy.ScrubPermanent(prop.Content, 320)
		if pt == "" {
			continue
		}
		pd := prop.CreatedAt.Time.UTC().Format(dateLayout)
		ev := EvidenceItem{
			Label: pt,
			Kind:  "wiki",
			Ref:   prop.PageKey,
			Date:  pd,
		}
		allSignals = append(allSignals, rawPulseSignal{
			ID:           "wiki_proposal:" + prop.ID,
			SourceKind:   "wiki_proposal",
			Title:        pt,
			Summary:      pc,
			FirstStep:    c.ideaWikiProposalFirstStep,
			Date:         pd,
			At:           prop.CreatedAt.Time.UTC(),
			UrgencyBoost: 7,
			Evidence:     ev,
			Tokens:       tokenizeSignalText(pt + " " + pc),
		})
		if i < 2 {
			proposalCandidates = append(proposalCandidates, candidateIdea{
				SourceKey:          "wiki_proposal:" + prop.ID,
				OriginKind:         "wiki_collision",
				Title:              truncateRunes(pt, 140),
				Summary:            firstNonEmpty(pc, c.ideaWikiSummaryFallback),
				WhyNow:             fmt.Sprintf(c.ideaWikiProposalWhyNow, prop.PageKey),
				SuggestedFirstStep: c.ideaWikiProposalFirstStep,
				Evidence:           []EvidenceItem{ev},
				Tags:               []string{c.tagWiki, c.tagSynthesis},
				Confidence:         computeIdeaSignalScoreV2(1, 1, now.Sub(prop.CreatedAt.Time.UTC()), 7, actionableIntentBoost(pt+" "+pc), alignedWithActiveGoal(pt+" "+pc)),
			})
		}
	}

	// F. Recent Human Conversations (filtered for real actionable thoughts/questions).
	chatCandidates := make([]candidateIdea, 0, 2)
	for _, msg := range chatMsgs {
		thoughts := extractConversationThoughts(msg.Body, 1)
		if len(thoughts) == 0 {
			continue
		}
		cleanLine, _ := lifealchemy.ScrubPermanent(thoughts[0], 120)
		if effectiveTextLength(cleanLine) < 12 {
			continue
		}
		intent := actionableIntentBoost(cleanLine)
		roomName := firstNonEmpty(msg.RoomName, c.momentConversationFallbackRoom)
		msgDate := msg.CreatedAt.Time.UTC().Format(dateLayout)
		ev := EvidenceItem{
			Label: fmt.Sprintf(c.ideaConversationEvidenceLabel, truncateRunes(roomName, 40)),
			Kind:  "conversation",
			Ref:   msg.RoomID,
			Date:  msgDate,
		}
		sigID := "conversation:" + stableTopicHash(cleanLine)
		allSignals = append(allSignals, rawPulseSignal{
			ID:           sigID,
			SourceKind:   "conversation",
			Title:        cleanLine,
			Summary:      fmt.Sprintf(c.ideaConversationSummary, roomName),
			FirstStep:    c.ideaConversationFirstStep,
			Date:         msgDate,
			At:           msg.CreatedAt.Time.UTC(),
			UrgencyBoost: min(8, 2+intent),
			Evidence:     ev,
			Tokens:       tokenizeSignalText(cleanLine),
		})
		// Emit standalone conversation spark only when it shows clear actionable intent.
		if intent >= 2 && len(chatCandidates) < 2 {
			chatCandidates = append(chatCandidates, candidateIdea{
				SourceKey:          sigID,
				OriginKind:         "local_pattern",
				Title:              truncateRunes(cleanLine, 140),
				Summary:            truncateRunes(fmt.Sprintf(c.ideaConversationSummary, roomName), 600),
				WhyNow:             fmt.Sprintf(c.ideaConversationWhyNow, msgDate),
				SuggestedFirstStep: c.ideaConversationFirstStep,
				Evidence:           []EvidenceItem{ev},
				Tags:               []string{c.tagConversation, c.tagCapture},
				Confidence:         computeIdeaSignalScoreV2(1, 1, now.Sub(msg.CreatedAt.Time.UTC()), 3, intent, alignedWithActiveGoal(cleanLine)),
			})
		}
	}

	// G. Recent Workspace Documents.
	docCandidates := make([]candidateIdea, 0, 2)
	for i, d := range recentDocs {
		dt, _ := lifealchemy.ScrubPermanent(d.Title, 110)
		if dt == "" {
			continue
		}
		ds := ""
		if thoughts := extractMeaningfulPocketThoughts(d.Content, 1); len(thoughts) > 0 {
			ds, _ = lifealchemy.ScrubPermanent(thoughts[0], 300)
		}
		dd := d.UpdatedAt.Time.UTC().Format(dateLayout)
		ev := EvidenceItem{
			Label: fmt.Sprintf(c.ideaDocumentEvidenceLabel, truncateRunes(dt, 60)),
			Kind:  "document",
			Ref:   d.ID,
			Date:  dd,
		}
		allSignals = append(allSignals, rawPulseSignal{
			ID:           "document:" + d.ID,
			SourceKind:   "document",
			Title:        dt,
			Summary:      firstNonEmpty(ds, c.ideaDocumentSummary),
			FirstStep:    c.ideaDocumentFirstStep,
			Date:         dd,
			At:           d.UpdatedAt.Time.UTC(),
			UrgencyBoost: 3,
			Evidence:     ev,
			Tokens:       tokenizeSignalText(dt + " " + ds),
		})
		if i < 2 {
			docCandidates = append(docCandidates, candidateIdea{
				SourceKey:          "document:" + d.ID,
				OriginKind:         "local_pattern",
				Title:              truncateRunes(dt, 140),
				Summary:            firstNonEmpty(ds, c.ideaDocumentSummary),
				WhyNow:             fmt.Sprintf(c.ideaDocumentWhyNow, dd),
				SuggestedFirstStep: c.ideaDocumentFirstStep,
				Evidence:           []EvidenceItem{ev},
				Tags:               []string{c.tagDocument, c.tagSynthesis},
				Confidence:         computeIdeaSignalScoreV2(1, 1, now.Sub(d.UpdatedAt.Time.UTC()), 3, actionableIntentBoost(dt+" "+ds), alignedWithActiveGoal(dt+" "+ds)),
			})
		}
	}

	// H. Failed Automation Runs (concrete reliability/workflow pain points).
	automationCandidates := make([]candidateIdea, 0, 2)
	seenFailedRoutine := make(map[string]struct{})
	for _, run := range routineRuns {
		if run.Status != "failed" {
			continue
		}
		if _, dup := seenFailedRoutine[run.RoutineID]; dup {
			continue
		}
		seenFailedRoutine[run.RoutineID] = struct{}{}
		rName, _ := lifealchemy.ScrubPermanent(run.RoutineName, 90)
		if rName == "" {
			continue
		}
		errClean, _ := lifealchemy.ScrubPermanent(firstNonEmpty(run.ErrorMessage, run.Summary), 280)
		rd := run.EventAt.Time.UTC().Format(dateLayout)
		ev := EvidenceItem{
			Label: fmt.Sprintf("%s · %s", c.sourceAutomations, rName),
			Kind:  "automation",
			Ref:   run.RoomID,
			Date:  rd,
		}
		if len(automationCandidates) < 2 {
			automationCandidates = append(automationCandidates, candidateIdea{
				SourceKey:          "automation_failed:" + run.RoutineID,
				OriginKind:         "unmet_promise",
				Title:              truncateRunes(fmt.Sprintf(c.momentAutomationFailedTitle, rName), 140),
				Summary:            firstNonEmpty(errClean, c.momentAutomationFailedFallback),
				WhyNow:             fmt.Sprintf(c.ideaAutomationWhyFailed, rName),
				SuggestedFirstStep: c.ideaAutomationFirstStep,
				Evidence:           []EvidenceItem{ev},
				Tags:               []string{c.tagAutomation, c.tagReliability},
				Confidence:         computeIdeaSignalScoreV2(1, 1, now.Sub(run.EventAt.Time.UTC()), 11, 4, alignedWithActiveGoal(rName+" "+errClean)),
			})
		}
	}

	// I. Cross-source agglomerative clustering across ALL collected signals!
	clustered, clusteredIDs := clusterCrossSourceSignals(allSignals, now, locale, alignedWithActiveGoal, 3)
	candidates = append(candidates, clustered...)

	// Append non-clustered standalone high-value candidates.
	addIfNotClustered := func(list []candidateIdea) {
		for _, item := range list {
			if _, consumed := clusteredIDs[item.SourceKey]; consumed {
				continue
			}
			candidates = append(candidates, item)
		}
	}
	addIfNotClustered(automationCandidates)
	addIfNotClustered(workItemCandidates)
	addIfNotClustered(meetingCandidates)
	addIfNotClustered(proposalCandidates)
	addIfNotClustered(pocketCandidates)
	addIfNotClustered(chatCandidates)
	addIfNotClustered(docCandidates)

	// Mature Life Alchemy undercurrents (>= 14 days invariant preserved).
	candidates = append(candidates, buildUndercurrentIdeaCandidatesLocalized(undercurrents, now, alignedWithActiveGoal, locale)...)

	// Optional semantic Wiki fallback when no cross-source cluster formed from Wiki.
	if len(clustered) == 0 && len(wikis) > 0 {
		top := wikis[0]
		evList := []EvidenceItem{{
			Label: top.Title,
			Kind:  "wiki",
			Ref:   top.ID,
			Date:  top.Date,
		}}
		if s.memory != nil {
			if relatedReader, ok := s.memory.(WikiRelatedReader); ok {
				relLimit := 3
				docID := top.ID
				if relRes, relErr := relatedReader.GetRelatedPersonalWikiPages(ctx, tenantID, ownerActorID, &docID, nil, nil, &relLimit); relErr == nil {
					for _, rel := range relRes.Items {
						relTitle, _ := lifealchemy.ScrubPermanent(rel.Title, 100)
						relDocID := ""
						if rel.DocumentId != nil {
							relDocID = *rel.DocumentId
						}
						if relTitle == "" || (relDocID != "" && relDocID == top.ID) {
							continue
						}
						evList = append(evList, EvidenceItem{
							Label: relTitle,
							Kind:  "wiki",
							Ref:   firstNonEmpty(relDocID, rel.PageKey),
						})
					}
				}
			}
		}
		origin := "local_pattern"
		why := c.ideaWikiSingleWhyNow
		if len(evList) >= 2 {
			origin = "wiki_collision"
			why = fmt.Sprintf(c.ideaWikiSemanticWhyNow, len(evList)-1)
		}
		candidates = append(candidates, candidateIdea{
			SourceKey:          "memory:" + top.ID,
			OriginKind:         origin,
			Title:              truncateRunes(top.Title, 140),
			Summary:            firstNonEmpty(top.Summary, c.ideaWikiSummaryFallback),
			WhyNow:             why,
			SuggestedFirstStep: c.ideaWikiFirstStep,
			Evidence:           evList,
			Tags:               []string{c.tagWiki, c.tagSynthesis},
			Confidence:         computeIdeaSignalScoreV2(1, len(evList), now.Sub(top.At), 3, actionableIntentBoost(top.Title+" "+top.Summary), alignedWithActiveGoal(top.Title+" "+top.Summary)),
		})
	}

	// Sort candidates by computed multi-factor signal score and deduplicate among themselves + active Goals.
	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].Confidence != candidates[j].Confidence {
			return candidates[i].Confidence > candidates[j].Confidence
		}
		return candidates[i].SourceKey < candidates[j].SourceKey
	})
	deduped := make([]candidateIdea, 0, min(len(candidates), 12))
	seenCandTokens := make([]map[string]struct{}, 0, 12)
	for _, cand := range candidates {
		if len(deduped) >= 12 {
			break
		}
		candText := cand.Title + " " + cand.Summary
		if duplicatesActiveGoal(candText) {
			continue
		}
		toks := tokenizeSignalText(candText)
		isDup := false
		for _, prev := range seenCandTokens {
			if signalsStronglyDuplicate(toks, prev) {
				isDup = true
				break
			}
		}
		if isDup {
			continue
		}
		seenCandTokens = append(seenCandTokens, toks)
		deduped = append(deduped, cand)
	}
	candidates = deduped

	// Optional LLM refinement in strict target locale (falls back cleanly to deterministic).
	synthesisMode := SynthesisModeDeterministic
	if s.synthesizer != nil && len(candidates) > 0 {
		if refined, usedLLM := refineIdeasWithLLM(ctx, s.synthesizer, tenantID, ownerActorID, locale, candidates); usedLLM {
			candidates = refined
			synthesisMode = SynthesisModeLLM
		}
	}

	// Persist idempotently inside an owner-locked transaction, refreshing fresh
	// auto-distilled sparks in place on locale mismatch or fresher evidence.
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return DistillIdeasResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	qtx := store.New(tx)
	if err := qtx.LockPersonalPulseOwner(ctx, store.LockPersonalPulseOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); err != nil {
		return DistillIdeasResult{}, err
	}

	existingRows, err := qtx.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxIdeasQueryLimit,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	bySourceKey := make(map[string]store.PersonalIdea, len(existingRows))
	existingTopicTokens := make([]struct {
		SourceKey string
		Tokens    map[string]struct{}
	}, 0, len(existingRows))
	activeCount := 0
	for _, row := range existingRows {
		if row.SourceKey != "" {
			bySourceKey[row.SourceKey] = row
		}
		if row.Status == "fresh" || row.Status == "incubating" {
			activeCount++
		}
		if row.Status != "dismissed" {
			toks := tokenizeSignalText(row.Title + " " + row.Summary)
			if len(toks) > 0 {
				existingTopicTokens = append(existingTopicTokens, struct {
					SourceKey string
					Tokens    map[string]struct{}
				}{SourceKey: row.SourceKey, Tokens: toks})
			}
		}
	}

	createdCount := 0
	updatedCount := 0
	for _, cand := range candidates {
		evJSON, _ := json.Marshal(cleanEvidence(cand.Evidence))
		tagsJSON, _ := json.Marshal(cleanTags(cand.Tags))

		if existing, exists := bySourceKey[cand.SourceKey]; exists {
			// Locale-aware self-healing: refresh stale-locale or improved fresh
			// auto-distilled sparks in place without disturbing manual/incubating/promoted/dismissed cards.
			if existing.Status == "fresh" && existing.SourceKey != "" {
				var oldEv []EvidenceItem
				_ = json.Unmarshal(existing.EvidenceJson, &oldEv)
				localeMismatch := NormalizeLocale(existing.Locale) != locale
				improved := cand.Confidence > int(existing.Confidence)+3 || len(cand.Evidence) > len(oldEv)
				if localeMismatch || input.ForceRefresh || improved {
					if _, updErr := qtx.UpdateDistilledPersonalIdeaByIDForOwner(ctx, store.UpdateDistilledPersonalIdeaByIDForOwnerParams{
						ID:                 existing.ID,
						TenantID:           tenantID,
						OwnerActorID:       ownerActorID,
						OriginKind:         cand.OriginKind,
						Title:              cand.Title,
						Summary:            cand.Summary,
						WhyNow:             cand.WhyNow,
						SuggestedFirstStep: cand.SuggestedFirstStep,
						EvidenceJson:       evJSON,
						TagsJson:           tagsJSON,
						Confidence:         int32(clamp(cand.Confidence, 0, 100)),
						Locale:             locale.String(),
						NowAt:              toPGTimestamptz(now),
					}); updErr != nil {
						return DistillIdeasResult{}, updErr
					}
					updatedCount++
				}
			}
			continue
		}

		if activeCount >= MaxIdeasPerOwner {
			break
		}
		// Skip candidates that strongly duplicate an existing non-dismissed Idea from another source key.
		candToks := tokenizeSignalText(cand.Title + " " + cand.Summary)
		dupExisting := false
		for _, prev := range existingTopicTokens {
			if signalsStronglyDuplicate(candToks, prev.Tokens) {
				dupExisting = true
				break
			}
		}
		if dupExisting {
			continue
		}

		inserted, insertErr := qtx.InsertPersonalIdea(ctx, store.InsertPersonalIdeaParams{
			ID:                 ids.New("idea"),
			TenantID:           tenantID,
			OwnerActorID:       ownerActorID,
			SourceKey:          cand.SourceKey,
			OriginKind:         cand.OriginKind,
			Status:             "fresh",
			Title:              cand.Title,
			Summary:            cand.Summary,
			WhyNow:             cand.WhyNow,
			SuggestedFirstStep: cand.SuggestedFirstStep,
			EvidenceJson:       evJSON,
			TagsJson:           tagsJSON,
			Confidence:         int32(clamp(cand.Confidence, 0, 100)),
			Locale:             locale.String(),
		})
		if insertErr != nil {
			return DistillIdeasResult{}, insertErr
		}
		bySourceKey[cand.SourceKey] = inserted
		existingTopicTokens = append(existingTopicTokens, struct {
			SourceKey string
			Tokens    map[string]struct{}
		}{SourceKey: cand.SourceKey, Tokens: candToks})
		createdCount++
		activeCount++
	}

	if err := qtx.UpsertPersonalPulseLastDistilled(ctx, store.UpsertPersonalPulseLastDistilledParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		DistilledAt:  toPGTimestamptz(now),
		Locale:       locale.String(),
	}); err != nil {
		return DistillIdeasResult{}, err
	}

	updatedRows, err := qtx.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxIdeasQueryLimit,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return DistillIdeasResult{}, err
	}

	listRes := buildIdeaListResult(updatedRows, "all")
	return DistillIdeasResult{
		CreatedCount:    createdCount,
		UpdatedCount:    updatedCount,
		Items:           listRes.Items,
		Counts:          listRes.Counts,
		ScannedSources:  scanned,
		LastDistilledAt: &now,
		Locale:          locale.String(),
		SynthesisMode:   synthesisMode,
	}, nil
}
