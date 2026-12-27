package personalpulse

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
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
			// Match strictly against the immutable seed tokens so clustering
			// never mutates into 2-gram snowball drift.
			if !signalsMatchTopic(seed.Tokens, cand.Tokens) {
				continue
			}
			members = append(members, cand)
			distinctKinds[cand.SourceKind] = struct{}{}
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
	// Load Layer 1 Context Fabric (all 5 foundations + live sources + curation/suppressions).
	refDay := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	fabric, err := s.loadContextFabric(ctx, tenantID, ownerActorID, input.Locale, input.AcceptLanguage, refDay, now.Add(time.Hour), now)
	if err != nil {
		return DistillIdeasResult{}, err
	}
	locale := fabric.Locale
	scanned := append([]string(nil), fabric.ScannedSources...)

	resolved := buildResolvedIndex(fabric)
	gate := buildSuppressionGate(fabric, now)
	signals := collectLayer1Signals(fabric, now)
	clusters := buildSemanticTopicClusters(signals, resolved, gate, now, 12)
	candidates := buildIdeaCandidatesFromClusters(fabric, clusters, resolved, gate, now)

	// Mature Life Alchemy undercurrents (>= 14 days invariant preserved) filtered by suppression gate.
	for _, uc := range buildUndercurrentIdeaCandidatesLocalized(fabric.Undercurrents, now, nil, locale) {
		if len(candidates) >= MaxDistilledIdeasPerEdition {
			break
		}
		sig := computeSemanticTopicSignature(uc.Title, nil, nil)
		uc.TopicSignature = sig
		if uc.SuggestionCategory == "" {
			uc.SuggestionCategory = "connection"
		}
		if uc.RunPrompt == "" {
			uc.RunPrompt = buildDefaultRunPrompt(locale, uc.Title, uc.SuggestedFirstStep)
		}
		if suppressed, _ := gate.IsSuppressed(sig, nil, uc.Title, uc.Summary, ""); suppressed {
			continue
		}
		candidates = append(candidates, uc)
	}

	// Optional LLM refinement with full owner context, curation focus, and anti-jargon guard.
	synthesisMode := SynthesisModeDeterministic
	if s.synthesizer != nil && len(candidates) > 0 {
		if refined, usedLLM := refineIdeasWithContextLLM(ctx, s.synthesizer, s.logger, tenantID, ownerActorID, locale, fabric, candidates); usedLLM {
			candidates = refined
			synthesisMode = SynthesisModeLLM
		}
	}

	createdCount, updatedCount, persistErr := s.persistIdeaCandidatesTx(ctx, tenantID, ownerActorID, locale, candidates, gate, input.ForceRefresh, now)
	if persistErr != nil {
		return DistillIdeasResult{}, persistErr
	}

	updatedRows, err := s.queries.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxIdeasQueryLimit,
	})
	if err != nil {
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

// persistIdeaCandidatesTx idempotently inserts or refreshes fresh distilled
// Ideas inside an owner-locked transaction while permanently blocking
// dismissed topic resurrection (fixes ideas_distill.go:978) and enforcing
// active personal_pulse_suppressions cooldowns.
func (s *Service) persistIdeaCandidatesTx(
	ctx context.Context,
	tenantID, ownerActorID string,
	locale Locale,
	candidates []candidateIdea,
	gate *SuppressionGate,
	forceRefresh bool,
	now time.Time,
) (int, int, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	qtx := store.New(tx)
	if err := qtx.LockPersonalPulseOwner(ctx, store.LockPersonalPulseOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); err != nil {
		return 0, 0, err
	}

	existingRows, err := qtx.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxIdeasQueryLimit,
	})
	if err != nil {
		return 0, 0, err
	}
	bySourceKey := make(map[string]store.PersonalIdea, len(existingRows))
	existingTopicTokens := make([]struct {
		SourceKey string
		Tokens    map[string]struct{}
	}, 0, len(existingRows))
	dismissedTopicSigs := make(map[string]struct{})
	activeCount := 0
	for _, row := range existingRows {
		if row.SourceKey != "" {
			bySourceKey[row.SourceKey] = row
		}
		if row.Status == "fresh" || row.Status == "incubating" {
			activeCount++
		}
		// Include ALL statuses — INCLUDING "dismissed" — in hard topic dedup so
		// dismissed topics NEVER resurrect under a different source_key!
		if row.Status == "dismissed" {
			if sig := strings.TrimSpace(row.TopicSignature); sig != "" {
				dismissedTopicSigs[sig] = struct{}{}
			}
			if derived := computeSemanticTopicSignature(row.Title, nil, nil); derived != "" {
				dismissedTopicSigs[derived] = struct{}{}
			}
		}
		toks := tokenizeSignalText(row.Title + " " + row.Summary)
		if len(toks) > 0 {
			existingTopicTokens = append(existingTopicTokens, struct {
				SourceKey string
				Tokens    map[string]struct{}
			}{SourceKey: row.SourceKey, Tokens: toks})
		}
	}

	createdCount := 0
	updatedCount := 0
	for _, cand := range candidates {
		topicSig := strings.TrimSpace(cand.TopicSignature)
		if topicSig == "" {
			topicSig = computeSemanticTopicSignature(cand.Title, cand.EntityAnchors, nil)
		}
		if _, blocked := dismissedTopicSigs[topicSig]; blocked {
			continue
		}
		if gate != nil {
			if suppressed, _ := gate.IsSuppressed(topicSig, cand.EntityAnchors, cand.Title, cand.Summary, ""); suppressed {
				continue
			}
		}
		sugCat := cand.SuggestionCategory
		if !validSuggestionCategory(sugCat) {
			sugCat = "errand"
		}
		runPrompt := firstNonEmpty(cand.RunPrompt, buildDefaultRunPrompt(locale, cand.Title, cand.SuggestedFirstStep))
		evJSON, _ := json.Marshal(cleanEvidence(cand.Evidence))
		tagsJSON, _ := json.Marshal(cleanTags(cand.Tags))

		if existing, exists := bySourceKey[cand.SourceKey]; exists {
			if existing.Status == "fresh" && existing.SourceKey != "" {
				var oldEv []EvidenceItem
				_ = json.Unmarshal(existing.EvidenceJson, &oldEv)
				localeMismatch := NormalizeLocale(existing.Locale) != locale
				improved := cand.Confidence > int(existing.Confidence)+3 || len(cand.Evidence) > len(oldEv)
				if localeMismatch || forceRefresh || improved {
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
						SuggestionCategory: sugCat,
						RunPrompt:          truncateRunes(runPrompt, 1200),
						TopicSignature:     truncateRunes(topicSig, 160),
						NowAt:              toPGTimestamptz(now),
					}); updErr != nil {
						return 0, 0, updErr
					}
					updatedCount++
				}
			}
			continue
		}

		if activeCount >= MaxIdeasPerOwner {
			break
		}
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
			SuggestionCategory: sugCat,
			RunPrompt:          truncateRunes(runPrompt, 1200),
			TopicSignature:     truncateRunes(topicSig, 160),
		})
		if insertErr != nil {
			return 0, 0, insertErr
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
		return 0, 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, 0, err
	}
	return createdCount, updatedCount, nil
}
