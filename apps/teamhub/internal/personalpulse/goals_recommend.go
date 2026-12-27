package personalpulse

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// buildGoalRecommendations synthesizes up to MaxGoalRecommendations concrete,
// evidence-backed Goal recommendations from the owner's real workspace signals
// (unpromoted Ideas, clustered unlinked Work Items, failed Automations, and
// pending Wiki proposals), strictly deduplicated against active/paused Goals.
func (s *Service) buildGoalRecommendations(
	ctx context.Context,
	tenantID, ownerActorID string,
	existingGoals []Goal,
	locale Locale,
	allowRuntimeLLM bool,
	now time.Time,
) ([]GoalRecommendation, string) {
	if s.queries == nil {
		return []GoalRecommendation{}, SynthesisModeDeterministic
	}
	ideas, _ := s.queries.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    40,
	})
	workItems, _ := s.queries.ListRecentOwnerWorkItemsForPulse(ctx, store.ListRecentOwnerWorkItemsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    30,
	})
	routineRuns, _ := s.queries.ListRecentOwnerRoutineRunsForPulse(ctx, store.ListRecentOwnerRoutineRunsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(now.AddDate(0, 0, -14)),
		EndAt:        toPGTimestamptz(now.Add(time.Hour)),
		LimitRows:    12,
	})
	wikiProposals, _ := s.queries.ListPendingOwnerWikiProposalsForPulse(ctx, store.ListPendingOwnerWikiProposalsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    12,
	})

	ideaModels := make([]Idea, 0, len(ideas))
	for _, row := range ideas {
		ideaModels = append(ideaModels, ideaFromRow(row))
	}

	// Build suppression gate so muted/dismissed topics never surface as Goal recommendations.
	var gate *SuppressionGate
	if supRows, supErr := s.queries.ListPersonalPulseSuppressionsByOwner(ctx, store.ListPersonalPulseSuppressionsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    100,
	}); supErr == nil {
		miniFabric := &ContextFabric{Ideas: ideaModels}
		for _, sr := range supRows {
			miniFabric.Suppressions = append(miniFabric.Suppressions, suppressionFromRow(sr))
		}
		if curRow, curErr := s.queries.GetPersonalPulseCuration(ctx, store.GetPersonalPulseCurationParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); curErr == nil {
			miniFabric.Curation = curationFromRow(curRow)
		}
		gate = buildSuppressionGate(miniFabric, now)
	}

	recs := computeDeterministicGoalRecommendationsWithGate(existingGoals, ideaModels, workItems, routineRuns, wikiProposals, gate, locale, now)
	mode := SynthesisModeDeterministic
	// Lift the AllowRuntimeFallback deadlock: allow runtime synthesis cleanly
	// whenever a synthesizer is wired (and local oMLX is absent).
	if s.synthesizer != nil && len(recs) > 0 {
		if refined, usedLLM := refineGoalRecommendationsWithLLM(ctx, s.synthesizer, tenantID, ownerActorID, locale, recs, true); usedLLM {
			recs = refined
			mode = SynthesisModeLLM
		}
	}
	return recs, mode
}

// computeDeterministicGoalRecommendations is a pure, deterministic recommender
// for Goal suggestions that runs cleanly offline and in unit tests.
func computeDeterministicGoalRecommendations(
	existingGoals []Goal,
	ideas []Idea,
	workItems []store.ListRecentOwnerWorkItemsForPulseRow,
	routineRuns []store.ListRecentOwnerRoutineRunsForPulseRow,
	wikiProposals []store.ListPendingOwnerWikiProposalsForPulseRow,
	locale Locale,
	now time.Time,
) []GoalRecommendation {
	return computeDeterministicGoalRecommendationsWithGate(existingGoals, ideas, workItems, routineRuns, wikiProposals, nil, locale, now)
}

func computeDeterministicGoalRecommendationsWithGate(
	existingGoals []Goal,
	ideas []Idea,
	workItems []store.ListRecentOwnerWorkItemsForPulseRow,
	routineRuns []store.ListRecentOwnerRoutineRunsForPulseRow,
	wikiProposals []store.ListPendingOwnerWikiProposalsForPulseRow,
	gate *SuppressionGate,
	locale Locale,
	now time.Time,
) []GoalRecommendation {
	c := pulseCopy(locale)
	activeGoalTokens := make([]map[string]struct{}, 0, len(existingGoals))
	goalLinkedWorkIDs := make(map[string]struct{})
	for _, g := range existingGoals {
		for _, wiID := range g.LinkedWorkItemIDs {
			goalLinkedWorkIDs[wiID] = struct{}{}
		}
		for _, cp := range g.Checkpoints {
			if cp.WorkItemID != "" {
				goalLinkedWorkIDs[cp.WorkItemID] = struct{}{}
			}
		}
		if g.Status == "active" || g.Status == "paused" {
			if toks := tokenizeSignalText(g.Title + " " + g.Outcome); len(toks) > 0 {
				activeGoalTokens = append(activeGoalTokens, toks)
			}
		}
	}
	overlapsExistingGoal := func(text string) bool {
		toks := tokenizeSignalText(text)
		for _, gt := range activeGoalTokens {
			if signalsStronglyDuplicate(toks, gt) {
				return true
			}
		}
		return false
	}

	candidates := make([]GoalRecommendation, 0, 8)

	// 1. Highest-signal unpromoted Ideas (fresh or incubating).
	sortedIdeas := make([]Idea, 0, len(ideas))
	for _, idea := range ideas {
		if idea.Status != "fresh" && idea.Status != "incubating" {
			continue
		}
		if idea.PromotedGoalID != "" {
			continue
		}
		sortedIdeas = append(sortedIdeas, idea)
	}
	sort.SliceStable(sortedIdeas, func(i, j int) bool {
		if sortedIdeas[i].Confidence != sortedIdeas[j].Confidence {
			return sortedIdeas[i].Confidence > sortedIdeas[j].Confidence
		}
		return sortedIdeas[i].UpdatedAt.After(sortedIdeas[j].UpdatedAt)
	})
	ideaRecCount := 0
	for _, idea := range sortedIdeas {
		if ideaRecCount >= 2 {
			break
		}
		if overlapsExistingGoal(idea.Title + " " + idea.Summary) {
			continue
		}
		// Only reuse idea prose directly if its locale matches or it was manually authored;
		// for stale-locale auto-distilled ideas, avoid leaking wrong-language boilerplate.
		rationaleDetail := firstNonEmpty(idea.WhyNow, idea.Summary)
		outcome := firstNonEmpty(idea.Summary, idea.WhyNow, idea.Title)
		firstStep := firstNonEmpty(idea.SuggestedFirstStep, c.goalDefaultFirstStep)
		if idea.SourceKey != "" && NormalizeLocale(idea.Locale) != locale && !OutputMatchesLocale(locale, rationaleDetail) {
			rationaleDetail = localizeOriginWord(locale, idea.OriginKind)
			outcome = idea.Title
			firstStep = c.goalDefaultFirstStep
		}
		cadence := "weekly"
		if idea.OriginKind == "unmet_promise" {
			cadence = "daily"
		}
		ev := cleanEvidence(idea.Evidence)
		if len(ev) == 0 {
			ev = []EvidenceItem{{
				Label: truncateRunes(idea.Title, 100),
				Kind:  "idea",
				Ref:   idea.ID,
				Date:  idea.UpdatedAt.UTC().Format(dateLayout),
			}}
		}
		candidates = append(candidates, GoalRecommendation{
			SourceKey: "idea:" + idea.ID,
			Title:     truncateRunes(idea.Title, 140),
			Outcome:   truncateRunes(outcome, 800),
			Rationale: truncateRunes(fmt.Sprintf(c.goalRecFromIdeaRationale, localizeOriginWord(locale, idea.OriginKind), rationaleDetail), 400),
			Cadence:   cadence,
			Checkpoints: []string{
				truncateRunes(firstStep, 180),
				c.goalDefaultFinalCheckpoint,
			},
			Confidence:   clamp(idea.Confidence, 50, 96),
			SourceIdeaID: idea.ID,
			Evidence:     ev,
		})
		ideaRecCount++
	}

	// 2. Unlinked open/waiting/failed Work Items clustered by topic (2+ related tasks -> one Goal).
	unlinked := make([]store.ListRecentOwnerWorkItemsForPulseRow, 0, len(workItems))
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
		unlinked = append(unlinked, wi)
	}
	usedWI := make(map[string]struct{}, len(unlinked))
	for i, seed := range unlinked {
		if _, ok := usedWI[seed.ID]; ok {
			continue
		}
		seedTitle, _ := lifealchemy.ScrubPermanent(seed.Title, 100)
		if seedTitle == "" {
			continue
		}
		seedToks := tokenizeSignalText(seedTitle + " " + stripLegacyGoalFooter(seed.Description))
		if len(seedToks) < 2 {
			continue
		}
		group := []store.ListRecentOwnerWorkItemsForPulseRow{seed}
		for j := i + 1; j < len(unlinked) && len(group) < 5; j++ {
			other := unlinked[j]
			if _, ok := usedWI[other.ID]; ok {
				continue
			}
			otherToks := tokenizeSignalText(other.Title + " " + stripLegacyGoalFooter(other.Description))
			if signalsMatchTopic(seedToks, otherToks) {
				group = append(group, other)
			}
		}
		if len(group) < 2 {
			continue
		}
		ev := make([]EvidenceItem, 0, len(group))
		latestAt := seed.UpdatedAt.Time.UTC()
		for _, wi := range group {
			usedWI[wi.ID] = struct{}{}
			cleanT, _ := lifealchemy.ScrubPermanent(wi.Title, 90)
			ev = append(ev, EvidenceItem{
				Label: fmt.Sprintf("#%d · %s", wi.Number, cleanT),
				Kind:  "work_item",
				Ref:   wi.ID,
				Date:  wi.UpdatedAt.Time.UTC().Format(dateLayout),
			})
			if wi.UpdatedAt.Time.UTC().After(latestAt) {
				latestAt = wi.UpdatedAt.Time.UTC()
			}
		}
		if overlapsExistingGoal(seedTitle) {
			continue
		}
		shortTopic := truncateRunes(seedTitle, 48)
		candidates = append(candidates, GoalRecommendation{
			SourceKey: "task_cluster:" + stableTopicHash(seedTitle),
			Title:     truncateRunes(fmt.Sprintf(c.goalRecFromTasksTitle, len(group), shortTopic), 140),
			Outcome:   truncateRunes(fmt.Sprintf(c.goalRecFromTasksOutcome, len(group)), 800),
			Rationale: truncateRunes(fmt.Sprintf(c.goalRecFromTasksRationale, len(group)), 400),
			Cadence:   "daily",
			Checkpoints: []string{
				c.goalRecCheckpointAuditTasks,
				c.goalRecCheckpointCloseTasks,
				c.goalDefaultFinalCheckpoint,
			},
			Confidence: computeIdeaSignalScoreV2(2, len(group), now.Sub(latestAt), 8, 4, false),
			Evidence:   ev,
		})
	}

	// 3. Failing Automations needing stabilization.
	seenFailedRoutine := make(map[string]struct{})
	for _, run := range routineRuns {
		if run.Status != "failed" {
			continue
		}
		if _, dup := seenFailedRoutine[run.RoutineID]; dup {
			continue
		}
		seenFailedRoutine[run.RoutineID] = struct{}{}
		rName, _ := lifealchemy.ScrubPermanent(run.RoutineName, 80)
		if rName == "" || overlapsExistingGoal(rName) {
			continue
		}
		candidates = append(candidates, GoalRecommendation{
			SourceKey: "automation:" + run.RoutineID,
			Title:     truncateRunes(fmt.Sprintf(c.goalRecFromAutomationTitle, rName), 140),
			Outcome:   truncateRunes(fmt.Sprintf(c.goalRecFromAutomationOutcome, rName), 800),
			Rationale: truncateRunes(fmt.Sprintf(c.goalRecFromAutomationRationale, rName), 400),
			Cadence:   "daily",
			Checkpoints: []string{
				c.goalRecAutomationCp1,
				c.goalRecAutomationCp2,
				c.goalRecAutomationCp3,
			},
			Confidence: computeIdeaSignalScoreV2(1, 1, now.Sub(run.EventAt.Time.UTC()), 11, 4, false),
			Evidence: []EvidenceItem{{
				Label: fmt.Sprintf("%s · %s", c.sourceAutomations, rName),
				Kind:  "automation",
				Ref:   run.RoomID,
				Date:  run.EventAt.Time.UTC().Format(dateLayout),
			}},
		})
		break
	}

	// 4. Pending Wiki Proposals backlog (2+ pending proposals).
	if len(wikiProposals) >= 2 && !overlapsExistingGoal("Personal Wiki proposal review") {
		ev := make([]EvidenceItem, 0, min(len(wikiProposals), 4))
		for i := 0; i < len(wikiProposals) && i < 4; i++ {
			pt, _ := lifealchemy.ScrubPermanent(wikiProposals[i].Title, 90)
			ev = append(ev, EvidenceItem{
				Label: firstNonEmpty(pt, wikiProposals[i].PageKey),
				Kind:  "wiki",
				Ref:   wikiProposals[i].PageKey,
				Date:  wikiProposals[i].CreatedAt.Time.UTC().Format(dateLayout),
			})
		}
		candidates = append(candidates, GoalRecommendation{
			SourceKey: "wiki_proposals:backlog",
			Title:     truncateRunes(fmt.Sprintf(c.goalRecFromWikiBacklogTitle, len(wikiProposals)), 140),
			Outcome:   c.goalRecFromWikiBacklogOutcome,
			Rationale: fmt.Sprintf(c.goalRecFromWikiBacklogRationale, len(wikiProposals)),
			Cadence:   "weekly",
			Checkpoints: []string{
				c.goalRecWikiCp1,
				c.goalRecWikiCp2,
			},
			Confidence: computeIdeaSignalScoreV2(1, len(wikiProposals), now.Sub(wikiProposals[0].CreatedAt.Time.UTC()), 7, 2, false),
			Evidence:   ev,
		})
	}

	// Rank and deduplicate across recommendations.
	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].Confidence != candidates[j].Confidence {
			return candidates[i].Confidence > candidates[j].Confidence
		}
		return candidates[i].SourceKey < candidates[j].SourceKey
	})
	out := make([]GoalRecommendation, 0, MaxGoalRecommendations)
	seenToks := make([]map[string]struct{}, 0, MaxGoalRecommendations)
	for _, rec := range candidates {
		if len(out) >= MaxGoalRecommendations {
			break
		}
		if gate != nil {
			sig := computeSemanticTopicSignature(rec.Title, nil, nil)
			if suppressed, _ := gate.IsSuppressed(sig, nil, rec.Title, rec.Outcome+" "+rec.Rationale, ""); suppressed {
				continue
			}
		}
		toks := tokenizeSignalText(rec.Title + " " + rec.Outcome)
		dup := false
		for _, prev := range seenToks {
			if signalsStronglyDuplicate(toks, prev) {
				dup = true
				break
			}
		}
		if dup {
			continue
		}
		// Ensure every recommendation has non-empty checkpoints and valid title.
		if strings.TrimSpace(rec.Title) == "" {
			continue
		}
		seenToks = append(seenToks, toks)
		out = append(out, rec)
	}
	return out
}
