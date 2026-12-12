package personalpulse

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

const dateLayout = "2006-01-02"

// Service owns personal Ideas, Host-Verified Goals, and the Moments editorial
// edition backed by TeamHub Postgres, Proactive Rules, Pocket Notes, and Wiki.
type Service struct {
	pool      *pgxpool.Pool
	queries   *store.Queries
	proactive ProactiveBridge
	memory    MemoryReader
	workItems WorkItemCreator
	logger    *slog.Logger
	nowFn     func() time.Time
}

// NewService creates a Personal Pulse domain service.
func NewService(pool *pgxpool.Pool, proactiveBridge ProactiveBridge, memory MemoryReader, workItems WorkItemCreator, logger *slog.Logger) *Service {
	var q *store.Queries
	if pool != nil {
		q = store.New(pool)
	}
	return &Service{
		pool:      pool,
		queries:   q,
		proactive: proactiveBridge,
		memory:    memory,
		workItems: workItems,
		logger:    logger,
		nowFn:     func() time.Time { return time.Now().UTC() },
	}
}

func (s *Service) nowUTC() time.Time {
	if s.nowFn != nil {
		return s.nowFn().UTC()
	}
	return time.Now().UTC()
}

func requireOwner(tenantID, ownerActorID string) error {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" {
		return fmt.Errorf("%w: tenant and owner actor are required", ErrInvalidInput)
	}
	return nil
}

// --- Ideas ---

// ListIdeas lists the owner's Ideas filtered by lifecycle status alongside total counts.
func (s *Service) ListIdeas(ctx context.Context, tenantID, ownerActorID, statusFilter string) (IdeaListResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return IdeaListResult{}, err
	}
	if statusFilter == "" {
		statusFilter = "all"
	}
	if !validIdeaFilter(statusFilter) {
		return IdeaListResult{}, fmt.Errorf("%w: unsupported idea status filter", ErrInvalidInput)
	}
	rows, err := s.queries.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxIdeasQueryLimit,
	})
	if err != nil {
		return IdeaListResult{}, err
	}
	res := buildIdeaListResult(rows, statusFilter)
	if stateRow, stateErr := s.queries.GetPersonalPulseState(ctx, store.GetPersonalPulseStateParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); stateErr == nil && stateRow.LastDistilledAt.Valid {
		ts := stateRow.LastDistilledAt.Time.UTC()
		res.LastDistilledAt = &ts
	}
	return res, nil
}

// CreateIdea scrubs and stores one new manual or local-context Idea spark.
func (s *Service) CreateIdea(ctx context.Context, tenantID, ownerActorID string, input CreateIdeaInput) (Idea, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return Idea{}, err
	}
	title, _ := lifealchemy.ScrubPermanent(input.Title, 140)
	if title == "" {
		return Idea{}, fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	origin := strings.TrimSpace(input.OriginKind)
	if origin == "" {
		origin = "manual"
	}
	if !validIdeaOrigin(origin) {
		return Idea{}, fmt.Errorf("%w: invalid idea origin_kind", ErrInvalidInput)
	}
	summary, _ := lifealchemy.ScrubPermanent(input.Summary, 600)
	whyNow, _ := lifealchemy.ScrubPermanent(input.WhyNow, 400)
	firstStep, _ := lifealchemy.ScrubPermanent(input.SuggestedFirstStep, 320)
	tags := cleanTags(input.Tags)
	evidence := cleanEvidence(input.Evidence)

	existing, err := s.queries.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxIdeasQueryLimit,
	})
	if err != nil {
		return Idea{}, err
	}
	activeIdeas := countActiveIdeas(existing)
	if activeIdeas >= MaxIdeasPerOwner {
		return Idea{}, fmt.Errorf("%w: keep at most %d active ideas", ErrLimitReached, MaxIdeasPerOwner)
	}

	evJSON, err := json.Marshal(evidence)
	if err != nil {
		return Idea{}, err
	}
	tagsJSON, err := json.Marshal(tags)
	if err != nil {
		return Idea{}, err
	}

	row, err := s.queries.InsertPersonalIdea(ctx, store.InsertPersonalIdeaParams{
		ID:                 ids.New("idea"),
		TenantID:           tenantID,
		OwnerActorID:       ownerActorID,
		SourceKey:          "",
		OriginKind:         origin,
		Status:             "fresh",
		Title:              title,
		Summary:            summary,
		WhyNow:             whyNow,
		SuggestedFirstStep: firstStep,
		EvidenceJson:       evJSON,
		TagsJson:           tagsJSON,
		Confidence:         int32(computeIdeaSignalScore(max(1, len(evidence)), 0, 6, false)),
	})
	if err != nil {
		return Idea{}, err
	}
	return ideaFromRow(row), nil
}

type candidateIdea struct {
	SourceKey          string
	OriginKind         string
	Title              string
	Summary            string
	WhyNow             string
	SuggestedFirstStep string
	Evidence           []EvidenceItem
	Tags               []string
	Confidence         int
}

// DistillIdeas scans the owner's real local-first TeamHub data (personal-scope
// Work Items, Pocket Notes, finalized Meetings with quick notes, Life Alchemy
// undercurrents, and Personal Wiki/Memory entries), detects genuine cross-source
// topic collisions, scores each spark transparently, and idempotently stores
// fresh sparks without polluting the table with synthetic starter blueprints.
func (s *Service) DistillIdeas(ctx context.Context, tenantID, ownerActorID string) (DistillIdeasResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return DistillIdeasResult{}, err
	}
	now := s.nowUTC()
	scanned := make([]string, 0, 5)
	candidates := make([]candidateIdea, 0, 16)

	// Load active Goals first so we skip Work Items already linked to a Goal
	// and can boost signals topically aligned with active Goals.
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
		for _, wiID := range g.LinkedWorkItemIDs {
			goalLinkedWorkIDs[wiID] = struct{}{}
		}
		for _, cp := range g.Checkpoints {
			if cp.WorkItemID != "" {
				goalLinkedWorkIDs[cp.WorkItemID] = struct{}{}
			}
		}
		if g.Status == "active" {
			toks := tokenizeSignalText(g.Title + " " + g.Outcome)
			if len(toks) > 0 {
				activeGoalTokens = append(activeGoalTokens, toks)
			}
		}
	}
	alignedWithActiveGoal := func(text string) bool {
		toks := tokenizeSignalText(text)
		for _, goalToks := range activeGoalTokens {
			sim, shared := signalOverlap(toks, goalToks)
			if shared >= 2 || sim >= 0.2 {
				return true
			}
		}
		return false
	}

	type crossSignal struct {
		Kind     string
		Title    string
		Summary  string
		Ref      string
		Date     string
		At       time.Time
		Tokens   map[string]struct{}
		Evidence EvidenceItem
	}
	noteAndMeetingSignals := make([]crossSignal, 0, 16)

	// 1. Personal-scope open/waiting/failed Work Items not already linked to a Goal.
	workItems, err := s.queries.ListRecentOwnerWorkItemsForPulse(ctx, store.ListRecentOwnerWorkItemsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    30,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	scanned = append(scanned, "work_items")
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
	for i, wi := range eligibleWIs {
		if i >= 3 {
			break
		}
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
		if wi.State == "waiting" || wi.TaskExecutionStatus.String == "waiting_for_approval" || workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String) {
			urgency += 7
		} else if ageDays >= 2 {
			urgency += 6
		}
		why := fmt.Sprintf("Task #%d (%s, %s priority) has no linked Goal yet.", wi.Number, wi.State, wi.Priority)
		if workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String) {
			why = fmt.Sprintf("Task #%d failed and needs a clearer recovery contract or retry step.", wi.Number)
		} else if ageDays >= 2 {
			why = fmt.Sprintf("Task #%d has stayed %s for %d days without closing the loop.", wi.Number, wi.State, ageDays)
		}
		candidates = append(candidates, candidateIdea{
			SourceKey:          "work_item:" + wi.ID,
			OriginKind:         "unmet_promise",
			Title:              truncateRunes(titleClean, 140),
			Summary:            firstNonEmpty(descClean, "Promote this recurring or stalled task into a scoped Goal with explicit checkpoints and guardrails."),
			WhyNow:             why,
			SuggestedFirstStep: "Define verifiable completion criteria or assign the next concrete step to Another Me.",
			Evidence: []EvidenceItem{{
				Label: fmt.Sprintf("#%d · %s", wi.Number, titleClean),
				Kind:  "work_item",
				Ref:   wi.ID,
				Date:  wi.UpdatedAt.Time.UTC().Format(dateLayout),
			}},
			Tags:       []string{"follow-up", "task"},
			Confidence: computeIdeaSignalScore(1, age, urgency, alignedWithActiveGoal(titleClean+" "+descClean)),
		})
	}

	// 2. Recent Pocket Notes (skipping date/frontmatter boilerplate lines).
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
	noteSparks := 0
	for _, note := range notes {
		thoughts := extractMeaningfulPocketThoughts(note.Body, 2)
		noteDate := note.NoteDate.Time.Format(dateLayout)
		for _, thought := range thoughts {
			cleanLine, _ := lifealchemy.ScrubPermanent(thought, 120)
			if utf8.RuneCountInString(cleanLine) < 8 {
				continue
			}
			ev := EvidenceItem{
				Label: "Pocket Note · " + noteDate,
				Kind:  "pocket_note",
				Ref:   "pocket:" + noteDate,
				Date:  noteDate,
			}
			noteAndMeetingSignals = append(noteAndMeetingSignals, crossSignal{
				Kind:     "pocket_note",
				Title:    cleanLine,
				Summary:  cleanLine,
				Ref:      ev.Ref,
				Date:     noteDate,
				At:       note.UpdatedAt.Time.UTC(),
				Tokens:   tokenizeSignalText(cleanLine),
				Evidence: ev,
			})
			if noteSparks >= 3 {
				continue
			}
			age := now.Sub(note.UpdatedAt.Time.UTC())
			candidates = append(candidates, candidateIdea{
				SourceKey:          "pocket_note:" + noteDate + ":" + stableTopicHash(cleanLine),
				OriginKind:         "pocket_note",
				Title:              truncateRunes(cleanLine, 140),
				Summary:            truncateRunes("Captured in Pocket Notes on "+noteDate+". Expand this hunch into a scoped local brief or Goal.", 600),
				WhyNow:             fmt.Sprintf("Recent Pocket Note from %s not yet linked to a Goal or task.", noteDate),
				SuggestedFirstStep: "Ask Another Me to gather related Personal Wiki notes and draft a minimal 3-step plan.",
				Evidence:           []EvidenceItem{ev},
				Tags:               []string{"pocket-note", "capture"},
				Confidence:         computeIdeaSignalScore(1, age, 4, alignedWithActiveGoal(cleanLine)),
			})
			noteSparks++
		}
	}

	// 3. Finalized Meetings (reading real quick_notes summary & action items).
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
	meetingSparks := 0
	for _, m := range meetings {
		parsed := parseMeetingQuickNotes(m.QuickNotes)
		mTitleRaw := firstNonEmpty(m.Title, parsed.Title)
		mTitle, _ := lifealchemy.ScrubPermanent(mTitleRaw, 110)
		if mTitle == "" {
			mTitle = "Recent recorded meeting"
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
		noteAndMeetingSignals = append(noteAndMeetingSignals, crossSignal{
			Kind:     "meeting",
			Title:    mTitle,
			Summary:  firstNonEmpty(summaryClean, firstStepClean),
			Ref:      m.ID,
			Date:     mDate,
			At:       m.CreatedAt.Time.UTC(),
			Tokens:   tokenizeSignalText(mTitle + " " + summaryClean + " " + firstStepClean),
			Evidence: ev,
		})
		if meetingSparks >= 2 {
			continue
		}
		urgency := 4
		if len(parsed.ActionItems) > 0 {
			urgency += 6
		}
		why := fmt.Sprintf("Finalized meeting from %s with open follow-ups.", mDate)
		if len(parsed.ActionItems) > 0 {
			why = fmt.Sprintf("Finalized meeting from %s surfaced %d action %s.", mDate, len(parsed.ActionItems), pluralWord(len(parsed.ActionItems), "item", "items"))
		}
		candidates = append(candidates, candidateIdea{
			SourceKey:          "meeting:" + m.ID,
			OriginKind:         "meeting",
			Title:              truncateRunes(mTitle, 140),
			Summary:            firstNonEmpty(summaryClean, "Turn the decisions and follow-ups from this meeting into verifiable checkpoints."),
			WhyNow:             why,
			SuggestedFirstStep: firstNonEmpty(firstStepClean, "Extract the top commitments from the meeting notes and verify each with evidence."),
			Evidence:           []EvidenceItem{ev},
			Tags:               []string{"meeting", "commitments"},
			Confidence:         computeIdeaSignalScore(1+min(1, len(parsed.ActionItems)), now.Sub(m.CreatedAt.Time.UTC()), urgency, alignedWithActiveGoal(mTitle+" "+summaryClean)),
		})
		meetingSparks++
	}

	// 4. Life Alchemy Undercurrents (14-day local behavioral observations).
	undercurrents, err := s.queries.ListLifeUndercurrentsByOwner(ctx, store.ListLifeUndercurrentsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    6,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	scanned = append(scanned, "life_undercurrents")
	undercurrentSparks := 0
	for _, u := range undercurrents {
		if u.Status == "dismissed" || u.Status == "muted" {
			continue
		}
		uTitle, _ := lifealchemy.ScrubPermanent(u.Title, 110)
		uHyp, _ := lifealchemy.ScrubPermanent(u.Hypothesis, 400)
		if uTitle == "" {
			continue
		}
		urgency := 4
		if u.RequiredDays > 0 && u.EvidenceDays >= u.RequiredDays {
			urgency += 6
		}
		candidates = append(candidates, candidateIdea{
			SourceKey:          "undercurrent:" + u.PatternKey,
			OriginKind:         "undercurrent",
			Title:              uTitle,
			Summary:            uHyp,
			WhyNow:             fmt.Sprintf("Observed across %d/%d active days in Life Alchemy.", u.EvidenceDays, u.RequiredDays),
			SuggestedFirstStep: "Promote to a quiet weekly Goal with calm review boundaries.",
			Evidence: []EvidenceItem{{
				Label: fmt.Sprintf("Undercurrent · %s", u.PatternKey),
				Kind:  "undercurrent",
				Ref:   u.ID,
				Date:  u.UpdatedAt.Time.UTC().Format(dateLayout),
			}},
			Tags:       []string{"rhythm", "undercurrent"},
			Confidence: computeIdeaSignalScore(2, now.Sub(u.UpdatedAt.Time.UTC()), urgency, alignedWithActiveGoal(uTitle+" "+uHyp)),
		})
		undercurrentSparks++
		if undercurrentSparks >= 2 {
			break
		}
	}

	// 5. Personal Memory / Wiki cross-source collisions (real lexical + semantic overlap).
	if s.memory != nil {
		scanned = append(scanned, "personal_wiki")
		limit := 24
		page, memErr := s.memory.ListPersonalMemoryEntries(ctx, tenantID, ownerActorID, nil, nil, &limit)
		if memErr == nil && len(page.Items) > 0 {
			type wikiItem struct {
				ID      string
				Title   string
				Summary string
				Date    string
				At      time.Time
				Tokens  map[string]struct{}
			}
			wikis := make([]wikiItem, 0, len(page.Items))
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
				wikis = append(wikis, wikiItem{
					ID:      entry.Id,
					Title:   ct,
					Summary: cs,
					Date:    ed,
					At:      entry.UpdatedAt.UTC(),
					Tokens:  tokenizeSignalText(ct + " " + cs),
				})
			}

			// First look for genuine cross-source collisions (Wiki <-> Pocket Note / Meeting / Wiki).
			collisionCount := 0
			usedWiki := make(map[string]struct{})
			for i, w := range wikis {
				if collisionCount >= 2 {
					break
				}
				evList := []EvidenceItem{{
					Label: w.Title,
					Kind:  "wiki",
					Ref:   w.ID,
					Date:  w.Date,
				}}
				matchedLabels := make([]string, 0, 3)

				// Match against Pocket Notes and Meetings.
				for _, sig := range noteAndMeetingSignals {
					sim, shared := signalOverlap(w.Tokens, sig.Tokens)
					if shared >= 2 && sim >= 0.12 {
						evList = append(evList, sig.Evidence)
						matchedLabels = append(matchedLabels, sig.Title)
						if len(evList) >= 4 {
							break
						}
					}
				}
				// Match against other Wiki pages.
				for j := i + 1; j < len(wikis) && len(evList) < 4; j++ {
					other := wikis[j]
					if _, used := usedWiki[other.ID]; used {
						continue
					}
					sim, shared := signalOverlap(w.Tokens, other.Tokens)
					if shared >= 2 && sim >= 0.14 {
						evList = append(evList, EvidenceItem{
							Label: other.Title,
							Kind:  "wiki",
							Ref:   other.ID,
							Date:  other.Date,
						})
						matchedLabels = append(matchedLabels, other.Title)
					}
				}

				if len(evList) >= 2 {
					usedWiki[w.ID] = struct{}{}
					candidates = append(candidates, candidateIdea{
						SourceKey:          "wiki_collision:" + w.ID + ":" + stableTopicHash(strings.Join(matchedLabels, " ")),
						OriginKind:         "wiki_collision",
						Title:              truncateRunes(w.Title, 140),
						Summary:            firstNonEmpty(w.Summary, "Multiple local sources converged on this topic across your Wiki, notes, and meetings."),
						WhyNow:             fmt.Sprintf("Cross-source overlap detected across %d local records (%s).", len(evList), truncateRunes(strings.Join(matchedLabels, ", "), 180)),
						SuggestedFirstStep: "Ask Another Me to synthesize these linked local sources into one actionable brief.",
						Evidence:           evList,
						Tags:               []string{"wiki", "synthesis", "cross-source"},
						Confidence:         computeIdeaSignalScore(len(evList), now.Sub(w.At), 6, alignedWithActiveGoal(w.Title+" "+w.Summary)),
					})
					collisionCount++
				}
			}

			// Optional semantic related-pages collision via Memory hybrid search.
			if collisionCount == 0 && len(wikis) > 0 {
				top := wikis[0]
				evList := []EvidenceItem{{
					Label: top.Title,
					Kind:  "wiki",
					Ref:   top.ID,
					Date:  top.Date,
				}}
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
				origin := "local_pattern"
				why := "Recent Personal Wiki entry ready to connect with your active Goals."
				if len(evList) >= 2 {
					origin = "wiki_collision"
					why = fmt.Sprintf("Semantically linked with %d related Personal Wiki pages.", len(evList)-1)
				}
				candidates = append(candidates, candidateIdea{
					SourceKey:          "memory:" + top.ID,
					OriginKind:         origin,
					Title:              truncateRunes(top.Title, 140),
					Summary:            firstNonEmpty(top.Summary, "Your Personal Wiki captured notes on this topic. Turn it into a living local brief."),
					WhyNow:             why,
					SuggestedFirstStep: "Ask Another Me to cross-link related Wiki pages and propose a concise next step.",
					Evidence:           evList,
					Tags:               []string{"wiki", "synthesis"},
					Confidence:         computeIdeaSignalScore(len(evList), now.Sub(top.At), 3, alignedWithActiveGoal(top.Title+" "+top.Summary)),
				})
			}
		}
	}

	// Sort candidates by computed signal score so the strongest sparks enter first.
	sort.SliceStable(candidates, func(i, j int) bool {
		return candidates[i].Confidence > candidates[j].Confidence
	})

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
	knownKeys := make(map[string]struct{}, len(existingRows))
	activeCount := 0
	for _, row := range existingRows {
		if row.SourceKey != "" {
			knownKeys[row.SourceKey] = struct{}{}
		}
		if row.Status == "fresh" || row.Status == "incubating" {
			activeCount++
		}
	}

	createdCount := 0
	for _, cand := range candidates {
		if activeCount >= MaxIdeasPerOwner {
			break
		}
		if _, exists := knownKeys[cand.SourceKey]; exists {
			continue
		}
		evJSON, _ := json.Marshal(cleanEvidence(cand.Evidence))
		tagsJSON, _ := json.Marshal(cleanTags(cand.Tags))
		_, insertErr := qtx.InsertPersonalIdea(ctx, store.InsertPersonalIdeaParams{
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
		})
		if insertErr != nil {
			return DistillIdeasResult{}, insertErr
		}
		knownKeys[cand.SourceKey] = struct{}{}
		createdCount++
		activeCount++
	}

	if err := qtx.UpsertPersonalPulseLastDistilled(ctx, store.UpsertPersonalPulseLastDistilledParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		DistilledAt:  toPGTimestamptz(now),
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
		Items:           listRes.Items,
		Counts:          listRes.Counts,
		ScannedSources:  scanned,
		LastDistilledAt: &now,
	}, nil
}

// UpdateIdea updates an Idea's status, copy, tags, or last Another Me run room.
func (s *Service) UpdateIdea(ctx context.Context, tenantID, ownerActorID, ideaID string, input UpdateIdeaInput) (Idea, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return Idea{}, err
	}
	currentRow, err := s.queries.GetPersonalIdeaByIDForOwner(ctx, store.GetPersonalIdeaByIDForOwnerParams{
		ID:           ideaID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Idea{}, ErrNotFound
	}
	if err != nil {
		return Idea{}, err
	}
	current := ideaFromRow(currentRow)

	if input.Status != nil {
		st := strings.TrimSpace(*input.Status)
		if !validIdeaStatus(st) || st == "promoted" {
			return Idea{}, fmt.Errorf("%w: status must be fresh, incubating, or dismissed (use promote endpoint to promote)", ErrInvalidInput)
		}
		current.Status = st
	}
	if input.Title != nil {
		cleaned, _ := lifealchemy.ScrubPermanent(*input.Title, 140)
		if cleaned == "" {
			return Idea{}, fmt.Errorf("%w: title cannot be empty", ErrInvalidInput)
		}
		current.Title = cleaned
	}
	if input.Summary != nil {
		current.Summary, _ = lifealchemy.ScrubPermanent(*input.Summary, 600)
	}
	if input.WhyNow != nil {
		current.WhyNow, _ = lifealchemy.ScrubPermanent(*input.WhyNow, 400)
	}
	if input.SuggestedFirstStep != nil {
		current.SuggestedFirstStep, _ = lifealchemy.ScrubPermanent(*input.SuggestedFirstStep, 320)
	}
	if input.Tags != nil {
		current.Tags = cleanTags(*input.Tags)
	}
	if input.LastRunRoomID != nil {
		current.LastRunRoomID = truncateRunes(strings.TrimSpace(*input.LastRunRoomID), 128)
	}

	tagsJSON, err := json.Marshal(current.Tags)
	if err != nil {
		return Idea{}, err
	}
	var promotedGoal pgtype.Text
	if current.PromotedGoalID != "" {
		promotedGoal = pgtype.Text{String: current.PromotedGoalID, Valid: true}
	}
	updated, err := s.queries.UpdatePersonalIdeaByIDForOwner(ctx, store.UpdatePersonalIdeaByIDForOwnerParams{
		ID:                 ideaID,
		TenantID:           tenantID,
		OwnerActorID:       ownerActorID,
		Status:             current.Status,
		Title:              current.Title,
		Summary:            current.Summary,
		WhyNow:             current.WhyNow,
		SuggestedFirstStep: current.SuggestedFirstStep,
		TagsJson:           tagsJSON,
		PromotedGoalID:     promotedGoal,
		LastRunRoomID:      current.LastRunRoomID,
		NowAt:              toPGTimestamptz(s.nowUTC()),
	})
	if err != nil {
		return Idea{}, err
	}
	return ideaFromRow(updated), nil
}

// DeleteIdea permanently removes one Idea belonging to the owner.
func (s *Service) DeleteIdea(ctx context.Context, tenantID, ownerActorID, ideaID string) error {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return err
	}
	affected, err := s.queries.DeletePersonalIdeaByIDForOwner(ctx, store.DeletePersonalIdeaByIDForOwnerParams{
		ID:           ideaID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return err
	}
	if affected == 0 {
		return ErrNotFound
	}
	return nil
}

// PromoteIdeaToGoal atomically converts an Idea spark into a Host-Verified Goal
// Brief, preserving provenance in both directions.
func (s *Service) PromoteIdeaToGoal(ctx context.Context, tenantID, ownerActorID, ideaID string, input PromoteIdeaInput) (PromoteIdeaResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return PromoteIdeaResult{}, err
	}
	now := s.nowUTC()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return PromoteIdeaResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	qtx := store.New(tx)
	if err := qtx.LockPersonalPulseOwner(ctx, store.LockPersonalPulseOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); err != nil {
		return PromoteIdeaResult{}, err
	}

	ideaRow, err := qtx.GetPersonalIdeaByIDForOwner(ctx, store.GetPersonalIdeaByIDForOwnerParams{
		ID:           ideaID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return PromoteIdeaResult{}, ErrNotFound
	}
	if err != nil {
		return PromoteIdeaResult{}, err
	}
	idea := ideaFromRow(ideaRow)
	if idea.Status == "promoted" && idea.PromotedGoalID != "" {
		return PromoteIdeaResult{}, ErrIdeaAlreadyPromoted
	}

	existingGoals, err := qtx.ListPersonalGoalsByOwner(ctx, store.ListPersonalGoalsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxGoalsPerOwner,
	})
	if err != nil {
		return PromoteIdeaResult{}, err
	}
	if len(existingGoals) >= MaxGoalsPerOwner {
		return PromoteIdeaResult{}, fmt.Errorf("%w: keep at most %d goals", ErrLimitReached, MaxGoalsPerOwner)
	}

	title := idea.Title
	if input.Title != nil {
		if cleaned, _ := lifealchemy.ScrubPermanent(*input.Title, 140); cleaned != "" {
			title = cleaned
		}
	}
	outcome := firstNonEmpty(idea.Summary, idea.WhyNow)
	if input.Outcome != nil {
		outcome, _ = lifealchemy.ScrubPermanent(*input.Outcome, 800)
	}
	cadence := "weekly"
	if input.Cadence != nil && validGoalCadence(strings.TrimSpace(*input.Cadence)) {
		cadence = strings.TrimSpace(*input.Cadence)
	}
	var targetDate pgtype.Date
	if input.TargetDate != nil && strings.TrimSpace(*input.TargetDate) != "" {
		parsed, parseErr := parseRequiredDate(*input.TargetDate)
		if parseErr != nil {
			return PromoteIdeaResult{}, parseErr
		}
		targetDate = toPGDate(parsed)
	}
	contractLocked := true
	if input.ContractLocked != nil {
		contractLocked = *input.ContractLocked
	}
	var lockedAt pgtype.Timestamptz
	if contractLocked {
		lockedAt = toPGTimestamptz(now)
	}

	goalID := ids.New("goal")
	var checkpoints []GoalCheckpoint
	if input.Checkpoints != nil && len(*input.Checkpoints) > 0 {
		checkpoints, err = normalizeCheckpointInputs(goalID, *input.Checkpoints, now)
		if err != nil {
			return PromoteIdeaResult{}, err
		}
	} else {
		firstStep := firstNonEmpty(idea.SuggestedFirstStep, "Complete the initial local baseline check and capture evidence")
		checkpoints = []GoalCheckpoint{
			{
				ID:    ids.New("cp"),
				Title: truncateRunes(firstStep, 180),
				Kind:  "work_item",
			},
			{
				ID:    ids.New("cp"),
				Title: "Verify final outcome with host-side local evidence",
				Kind:  "local_evidence",
			},
		}
	}

	boundaries := GoalBoundaries{
		WritePolicy: "Draft locally; ask before sending externally",
		QuietHours:  "22:00 - 08:00 local",
	}
	if input.Boundaries != nil {
		boundaries = cleanBoundaries(*input.Boundaries)
	}

	cpJSON, err := json.Marshal(checkpoints)
	if err != nil {
		return PromoteIdeaResult{}, err
	}
	boundsJSON, err := json.Marshal(boundaries)
	if err != nil {
		return PromoteIdeaResult{}, err
	}
	linkedJSON := []byte("[]")

	goalRow, err := qtx.InsertPersonalGoal(ctx, store.InsertPersonalGoalParams{
		ID:                    goalID,
		TenantID:              tenantID,
		OwnerActorID:          ownerActorID,
		SourceIdeaID:          pgtype.Text{String: idea.ID, Valid: true},
		Title:                 title,
		Outcome:               outcome,
		Status:                "active",
		Health:                "on_track",
		Cadence:               cadence,
		TargetDate:            targetDate,
		ContractLocked:        contractLocked,
		ContractRevision:      1,
		ContractLockedAt:      lockedAt,
		CheckpointsJson:       cpJSON,
		BoundariesJson:        boundsJSON,
		LinkedWorkItemIdsJson: linkedJSON,
		LastCheckinAt:         toPGTimestamptz(now),
	})
	if err != nil {
		return PromoteIdeaResult{}, err
	}

	tagsJSON, _ := json.Marshal(idea.Tags)
	updatedIdeaRow, err := qtx.UpdatePersonalIdeaByIDForOwner(ctx, store.UpdatePersonalIdeaByIDForOwnerParams{
		ID:                 idea.ID,
		TenantID:           tenantID,
		OwnerActorID:       ownerActorID,
		Status:             "promoted",
		Title:              idea.Title,
		Summary:            idea.Summary,
		WhyNow:             idea.WhyNow,
		SuggestedFirstStep: idea.SuggestedFirstStep,
		TagsJson:           tagsJSON,
		PromotedGoalID:     pgtype.Text{String: goalID, Valid: true},
		LastRunRoomID:      idea.LastRunRoomID,
		NowAt:              toPGTimestamptz(now),
	})
	if err != nil {
		return PromoteIdeaResult{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return PromoteIdeaResult{}, err
	}
	return PromoteIdeaResult{
		Idea: ideaFromRow(updatedIdeaRow),
		Goal: goalFromRow(goalRow),
	}, nil
}

// --- Goals (Host-Verified Autonomous Goals) ---

// ListGoals lists the owner's Goals filtered by status alongside summary metrics
// and live hydrated LinkedWorkItems / derived Health.
func (s *Service) ListGoals(ctx context.Context, tenantID, ownerActorID, statusFilter string) (GoalListResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return GoalListResult{}, err
	}
	if statusFilter == "" {
		statusFilter = "all"
	}
	if !validGoalFilter(statusFilter) {
		return GoalListResult{}, fmt.Errorf("%w: unsupported goal status filter", ErrInvalidInput)
	}
	rows, err := s.queries.ListPersonalGoalsByOwner(ctx, store.ListPersonalGoalsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxGoalsPerOwner,
	})
	if err != nil {
		return GoalListResult{}, err
	}
	now := s.nowUTC()
	goals := make([]Goal, 0, len(rows))
	for _, row := range rows {
		goals = append(goals, goalFromRow(row))
	}
	hydrated, err := s.hydrateGoals(ctx, s.queries, tenantID, goals, now)
	if err != nil {
		return GoalListResult{}, err
	}
	return buildGoalListResultFromGoals(hydrated, statusFilter), nil
}

// CreateGoal creates a new Goal brief with optional host-locked acceptance criteria.
func (s *Service) CreateGoal(ctx context.Context, tenantID, ownerActorID string, input CreateGoalInput) (Goal, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return Goal{}, err
	}
	now := s.nowUTC()
	title, _ := lifealchemy.ScrubPermanent(input.Title, 140)
	if title == "" {
		return Goal{}, fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	outcome, _ := lifealchemy.ScrubPermanent(input.Outcome, 800)
	cadence := strings.TrimSpace(input.Cadence)
	if cadence == "" {
		cadence = "weekly"
	}
	if !validGoalCadence(cadence) {
		return Goal{}, fmt.Errorf("%w: invalid cadence", ErrInvalidInput)
	}
	var targetDate pgtype.Date
	if strings.TrimSpace(input.TargetDate) != "" {
		parsed, err := parseRequiredDate(input.TargetDate)
		if err != nil {
			return Goal{}, err
		}
		targetDate = toPGDate(parsed)
	}
	existing, err := s.queries.ListPersonalGoalsByOwner(ctx, store.ListPersonalGoalsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxGoalsPerOwner,
	})
	if err != nil {
		return Goal{}, err
	}
	if len(existing) >= MaxGoalsPerOwner {
		return Goal{}, fmt.Errorf("%w: keep at most %d goals", ErrLimitReached, MaxGoalsPerOwner)
	}

	goalID := ids.New("goal")
	checkpoints, err := normalizeCheckpointInputs(goalID, input.Checkpoints, now)
	if err != nil {
		return Goal{}, err
	}
	boundaries := cleanBoundaries(input.Boundaries)
	var lockedAt pgtype.Timestamptz
	if input.ContractLocked {
		lockedAt = toPGTimestamptz(now)
	}

	cpJSON, err := json.Marshal(checkpoints)
	if err != nil {
		return Goal{}, err
	}
	boundsJSON, err := json.Marshal(boundaries)
	if err != nil {
		return Goal{}, err
	}

	row, err := s.queries.InsertPersonalGoal(ctx, store.InsertPersonalGoalParams{
		ID:                    goalID,
		TenantID:              tenantID,
		OwnerActorID:          ownerActorID,
		SourceIdeaID:          pgtype.Text{},
		Title:                 title,
		Outcome:               outcome,
		Status:                "active",
		Health:                "on_track",
		Cadence:               cadence,
		TargetDate:            targetDate,
		ContractLocked:        input.ContractLocked,
		ContractRevision:      1,
		ContractLockedAt:      lockedAt,
		CheckpointsJson:       cpJSON,
		BoundariesJson:        boundsJSON,
		LinkedWorkItemIdsJson: []byte("[]"),
		LastCheckinAt:         toPGTimestamptz(now),
	})
	if err != nil {
		return Goal{}, err
	}
	return goalFromRow(row), nil
}

// UpdateGoal updates Goal metadata, enforces Host Contract Lock, verifies checkpoints, or links Work Items.
func (s *Service) UpdateGoal(ctx context.Context, tenantID, ownerActorID, goalID string, input UpdateGoalInput) (Goal, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return Goal{}, err
	}
	now := s.nowUTC()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Goal{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	qtx := store.New(tx)
	if err := qtx.LockPersonalPulseOwner(ctx, store.LockPersonalPulseOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); err != nil {
		return Goal{}, err
	}

	currentRow, err := qtx.GetPersonalGoalByIDForOwner(ctx, store.GetPersonalGoalByIDForOwnerParams{
		ID:           goalID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Goal{}, ErrNotFound
	}
	if err != nil {
		return Goal{}, err
	}
	current := goalFromRow(currentRow)

	if input.ExpectedContractRevision != nil && *input.ExpectedContractRevision != current.ContractRevision {
		return Goal{}, ErrContractRevisionConflict
	}

	unlocking := input.ContractLocked != nil && !*input.ContractLocked
	contractDefinitionChanged := false

	// Host-Owned Contract Lock guard: rewriting checkpoints or outcome while
	// locked requires an explicit host unlock.
	if current.ContractLocked && !unlocking && (input.Checkpoints != nil || input.Outcome != nil) {
		return Goal{}, ErrContractLocked
	}

	if input.Title != nil {
		cleaned, _ := lifealchemy.ScrubPermanent(*input.Title, 140)
		if cleaned == "" {
			return Goal{}, fmt.Errorf("%w: title cannot be empty", ErrInvalidInput)
		}
		current.Title = cleaned
	}
	if input.Outcome != nil {
		cleaned, _ := lifealchemy.ScrubPermanent(*input.Outcome, 800)
		if cleaned != current.Outcome {
			current.Outcome = cleaned
			contractDefinitionChanged = true
		}
	}
	if input.Status != nil {
		st := strings.TrimSpace(*input.Status)
		if !validGoalStatus(st) {
			return Goal{}, fmt.Errorf("%w: invalid goal status", ErrInvalidInput)
		}
		current.Status = st
		if st == "achieved" {
			current.Health = "achieved"
		} else if st == "paused" {
			current.Health = "paused"
		}
	}
	if input.Health != nil {
		h := strings.TrimSpace(*input.Health)
		if !validGoalHealth(h) {
			return Goal{}, fmt.Errorf("%w: invalid goal health", ErrInvalidInput)
		}
		current.Health = h
	}
	if input.Cadence != nil {
		c := strings.TrimSpace(*input.Cadence)
		if !validGoalCadence(c) {
			return Goal{}, fmt.Errorf("%w: invalid cadence", ErrInvalidInput)
		}
		current.Cadence = c
	}
	if input.TargetDate != nil {
		rawDate := strings.TrimSpace(*input.TargetDate)
		if rawDate == "" {
			current.TargetDate = ""
		} else {
			if _, parseErr := parseRequiredDate(rawDate); parseErr != nil {
				return Goal{}, parseErr
			}
			current.TargetDate = rawDate
		}
	}
	if input.Boundaries != nil {
		current.Boundaries = cleanBoundaries(*input.Boundaries)
		contractDefinitionChanged = true
	}
	if input.Checkpoints != nil {
		nextCPs, cpErr := normalizeCheckpointInputs(goalID, *input.Checkpoints, now)
		if cpErr != nil {
			return Goal{}, cpErr
		}
		current.Checkpoints = nextCPs
		contractDefinitionChanged = true
	}

	// Host evidence verification is always permitted (even when contract is
	// locked) because it records proof against fixed criteria rather than
	// weakening criteria.
	if input.CheckpointVerification != nil {
		v := input.CheckpointVerification
		found := false
		for i := range current.Checkpoints {
			if current.Checkpoints[i].ID != v.CheckpointID {
				continue
			}
			found = true
			current.Checkpoints[i].Verified = v.Verified
			noteClean, _ := lifealchemy.ScrubPermanent(v.EvidenceNote, 320)
			if noteClean != "" || !v.Verified {
				current.Checkpoints[i].EvidenceNote = noteClean
			}
			if wi := strings.TrimSpace(v.WorkItemID); wi != "" {
				current.Checkpoints[i].WorkItemID = wi
				current.LinkedWorkItemIDs = appendUniqueID(current.LinkedWorkItemIDs, wi, MaxLinkedWorkItems)
			}
			if v.Verified {
				ts := now
				current.Checkpoints[i].VerifiedAt = &ts
				current.Checkpoints[i].EvidenceDigest = computeEvidenceDigest(goalID, current.Checkpoints[i].ID, current.Checkpoints[i].Title, current.Checkpoints[i].EvidenceNote, current.Checkpoints[i].WorkItemID)
			} else {
				current.Checkpoints[i].VerifiedAt = nil
				current.Checkpoints[i].EvidenceDigest = ""
			}
			break
		}
		if !found {
			return Goal{}, fmt.Errorf("%w: checkpoint not found", ErrNotFound)
		}
		// Auto-advance goal status when every checkpoint is verified.
		if len(current.Checkpoints) > 0 && computeGoalProgress(current.Checkpoints) == 100 && current.Status == "active" {
			current.Status = "achieved"
			current.Health = "achieved"
		}
		ts := now
		current.LastCheckinAt = &ts
	}

	if input.LinkWorkItemID != nil {
		wi := strings.TrimSpace(*input.LinkWorkItemID)
		if wi != "" {
			affected, linkErr := qtx.SetWorkItemGoalIDForTenant(ctx, store.SetWorkItemGoalIDForTenantParams{
				GoalID:     pgtype.Text{String: goalID, Valid: true},
				WorkItemID: wi,
				TenantID:   tenantID,
			})
			if linkErr != nil {
				return Goal{}, linkErr
			}
			if affected == 0 {
				return Goal{}, fmt.Errorf("%w: work item not found", ErrNotFound)
			}
			current.LinkedWorkItemIDs = appendUniqueID(current.LinkedWorkItemIDs, wi, MaxLinkedWorkItems)
		}
	}
	if input.UnlinkWorkItemID != nil {
		wi := strings.TrimSpace(*input.UnlinkWorkItemID)
		if wi != "" {
			if err := qtx.ClearWorkItemGoalIDForGoal(ctx, store.ClearWorkItemGoalIDForGoalParams{
				WorkItemID: wi,
				TenantID:   tenantID,
				GoalID:     goalID,
			}); err != nil {
				return Goal{}, err
			}
			current.LinkedWorkItemIDs = removeID(current.LinkedWorkItemIDs, wi)
			for i := range current.Checkpoints {
				if current.Checkpoints[i].WorkItemID == wi {
					current.Checkpoints[i].WorkItemID = ""
				}
			}
		}
	}
	if input.RecordCheckin {
		ts := now
		current.LastCheckinAt = &ts
	}

	if input.ContractLocked != nil {
		nextLocked := *input.ContractLocked
		if nextLocked != current.ContractLocked {
			current.ContractLocked = nextLocked
			current.ContractRevision++
			if nextLocked {
				ts := now
				current.ContractLockedAt = &ts
			} else {
				current.ContractLockedAt = nil
			}
		} else if contractDefinitionChanged {
			current.ContractRevision++
		}
	} else if contractDefinitionChanged {
		current.ContractRevision++
	}

	var targetDate pgtype.Date
	if current.TargetDate != "" {
		parsed, _ := parseRequiredDate(current.TargetDate)
		targetDate = toPGDate(parsed)
	}
	var lockedAt pgtype.Timestamptz
	if current.ContractLockedAt != nil {
		lockedAt = toPGTimestamptz(*current.ContractLockedAt)
	}
	var checkinAt pgtype.Timestamptz
	if current.LastCheckinAt != nil {
		checkinAt = toPGTimestamptz(*current.LastCheckinAt)
	}
	cpJSON, err := json.Marshal(current.Checkpoints)
	if err != nil {
		return Goal{}, err
	}
	boundsJSON, err := json.Marshal(current.Boundaries)
	if err != nil {
		return Goal{}, err
	}
	linkedJSON, err := json.Marshal(current.LinkedWorkItemIDs)
	if err != nil {
		return Goal{}, err
	}

	updatedRow, err := qtx.UpdatePersonalGoalByIDForOwner(ctx, store.UpdatePersonalGoalByIDForOwnerParams{
		ID:                    goalID,
		TenantID:              tenantID,
		OwnerActorID:          ownerActorID,
		Title:                 current.Title,
		Outcome:               current.Outcome,
		Status:                current.Status,
		Health:                current.Health,
		Cadence:               current.Cadence,
		TargetDate:            targetDate,
		ContractLocked:        current.ContractLocked,
		ContractRevision:      int32(current.ContractRevision),
		ContractLockedAt:      lockedAt,
		CheckpointsJson:       cpJSON,
		BoundariesJson:        boundsJSON,
		LinkedWorkItemIdsJson: linkedJSON,
		LastCheckinAt:         checkinAt,
		NowAt:                 toPGTimestamptz(now),
	})
	if err != nil {
		return Goal{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Goal{}, err
	}
	hydrated, hydrateErr := s.hydrateGoals(ctx, s.queries, tenantID, []Goal{goalFromRow(updatedRow)}, now)
	if hydrateErr != nil || len(hydrated) == 0 {
		return goalFromRow(updatedRow), nil
	}
	return hydrated[0], nil
}

// SpawnGoalWorkItem atomically creates a human-authored Work Item bound to the
// Goal (and optional checkpoint) via work_items.goal_id, optionally assigns it
// to the owner's Another Me with Goal boundary context, and updates Goal links
// in one database transaction.
func (s *Service) SpawnGoalWorkItem(
	ctx context.Context,
	accountID, tenantID, ownerActorID, goalID string,
	input SpawnGoalWorkItemInput,
) (SpawnGoalWorkItemResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return SpawnGoalWorkItemResult{}, err
	}
	if s.workItems == nil {
		return SpawnGoalWorkItemResult{}, ErrWorkItemUnavailable
	}
	title, _ := lifealchemy.ScrubPermanent(input.Title, 240)
	if title == "" {
		return SpawnGoalWorkItemResult{}, fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	priority := strings.TrimSpace(input.Priority)
	if priority == "" {
		priority = "medium"
	}
	switch priority {
	case "low", "medium", "high", "urgent":
	default:
		return SpawnGoalWorkItemResult{}, fmt.Errorf("%w: invalid work item priority", ErrInvalidInput)
	}
	now := s.nowUTC()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return SpawnGoalWorkItemResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	qtx := store.New(tx)
	if err := qtx.LockPersonalPulseOwner(ctx, store.LockPersonalPulseOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); err != nil {
		return SpawnGoalWorkItemResult{}, err
	}

	goalRow, err := qtx.GetPersonalGoalByIDForOwner(ctx, store.GetPersonalGoalByIDForOwnerParams{
		ID:           goalID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return SpawnGoalWorkItemResult{}, ErrNotFound
	}
	if err != nil {
		return SpawnGoalWorkItemResult{}, err
	}
	goal := goalFromRow(goalRow)

	checkpointIdx := -1
	if cpID := strings.TrimSpace(input.CheckpointID); cpID != "" {
		for i := range goal.Checkpoints {
			if goal.Checkpoints[i].ID == cpID {
				checkpointIdx = i
				break
			}
		}
		if checkpointIdx < 0 {
			return SpawnGoalWorkItemResult{}, fmt.Errorf("%w: checkpoint not found", ErrNotFound)
		}
	}

	originRoomID := strings.TrimSpace(input.OriginRoomID)
	assignees := make([]string, 0, 1)
	if input.AssignAnotherMe || originRoomID == "" {
		if chat, chatErr := qtx.GetAnotherMeChat(ctx, store.GetAnotherMeChatParams{
			TenantID:     tenantID,
			HumanActorID: ownerActorID,
		}); chatErr == nil {
			if originRoomID == "" && chat.RoomID.Valid {
				originRoomID = chat.RoomID.String
			}
			if input.AssignAnotherMe && chat.AgentActorID != "" {
				assignees = append(assignees, chat.AgentActorID)
			}
		}
	}

	createdWI, err := s.workItems.CreateForHumanTx(ctx, tx, accountID, tenantID, workitem.CreateInput{
		Kind:             "issue",
		Title:            title,
		Description:      cleanGoalDescriptionForSpawn(goal, input.Description),
		Priority:         priority,
		OriginRoomID:     originRoomID,
		AssigneeActorIDs: assignees,
		GoalID:           goalID,
	})
	if err != nil {
		return SpawnGoalWorkItemResult{}, err
	}

	goal.LinkedWorkItemIDs = appendUniqueID(goal.LinkedWorkItemIDs, createdWI.ID, MaxLinkedWorkItems)
	if checkpointIdx >= 0 {
		goal.Checkpoints[checkpointIdx].WorkItemID = createdWI.ID
	}
	ts := now
	goal.LastCheckinAt = &ts

	var targetDate pgtype.Date
	if goal.TargetDate != "" {
		parsed, _ := parseRequiredDate(goal.TargetDate)
		targetDate = toPGDate(parsed)
	}
	var lockedAt pgtype.Timestamptz
	if goal.ContractLockedAt != nil {
		lockedAt = toPGTimestamptz(*goal.ContractLockedAt)
	}
	cpJSON, err := json.Marshal(goal.Checkpoints)
	if err != nil {
		return SpawnGoalWorkItemResult{}, err
	}
	boundsJSON, err := json.Marshal(goal.Boundaries)
	if err != nil {
		return SpawnGoalWorkItemResult{}, err
	}
	linkedJSON, err := json.Marshal(goal.LinkedWorkItemIDs)
	if err != nil {
		return SpawnGoalWorkItemResult{}, err
	}

	updatedRow, err := qtx.UpdatePersonalGoalByIDForOwner(ctx, store.UpdatePersonalGoalByIDForOwnerParams{
		ID:                    goalID,
		TenantID:              tenantID,
		OwnerActorID:          ownerActorID,
		Title:                 goal.Title,
		Outcome:               goal.Outcome,
		Status:                goal.Status,
		Health:                goal.Health,
		Cadence:               goal.Cadence,
		TargetDate:            targetDate,
		ContractLocked:        goal.ContractLocked,
		ContractRevision:      int32(goal.ContractRevision),
		ContractLockedAt:      lockedAt,
		CheckpointsJson:       cpJSON,
		BoundariesJson:        boundsJSON,
		LinkedWorkItemIdsJson: linkedJSON,
		LastCheckinAt:         toPGTimestamptz(now),
		NowAt:                 toPGTimestamptz(now),
	})
	if err != nil {
		return SpawnGoalWorkItemResult{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return SpawnGoalWorkItemResult{}, err
	}
	hydrated, hydrateErr := s.hydrateGoals(ctx, s.queries, tenantID, []Goal{goalFromRow(updatedRow)}, now)
	resultGoal := goalFromRow(updatedRow)
	if hydrateErr == nil && len(hydrated) > 0 {
		resultGoal = hydrated[0]
	}
	return SpawnGoalWorkItemResult{
		Goal:     resultGoal,
		WorkItem: createdWI,
	}, nil
}

// ReconcileActiveGoalHealths recomputes persisted health on active Goals
// during periodic maintenance sweeps so background readers and SQL diagnostics
// observe accurate drifting and waiting_on_you states.
func (s *Service) ReconcileActiveGoalHealths(ctx context.Context) (int, error) {
	if s.queries == nil {
		return 0, nil
	}
	rows, err := s.queries.ListActivePersonalGoalsForHealthSweep(ctx, 200)
	if err != nil {
		return 0, err
	}
	if len(rows) == 0 {
		return 0, nil
	}
	now := s.nowUTC()
	byTenant := make(map[string][]Goal)
	for _, row := range rows {
		g := goalFromRow(row)
		byTenant[g.TenantID] = append(byTenant[g.TenantID], g)
	}
	updated := 0
	for tenantID, tenantGoals := range byTenant {
		hydrated, err := s.hydrateGoals(ctx, s.queries, tenantID, tenantGoals, now)
		if err != nil {
			return updated, err
		}
		for i, g := range hydrated {
			if g.Health != tenantGoals[i].Health {
				if err := s.queries.UpdatePersonalGoalHealthOnly(ctx, store.UpdatePersonalGoalHealthOnlyParams{
					Health:   g.Health,
					ID:       g.ID,
					TenantID: g.TenantID,
				}); err != nil {
					return updated, err
				}
				updated++
			}
		}
	}
	return updated, nil
}

// DeleteGoal permanently removes one Goal belonging to the owner.
func (s *Service) DeleteGoal(ctx context.Context, tenantID, ownerActorID, goalID string) error {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return err
	}
	affected, err := s.queries.DeletePersonalGoalByIDForOwner(ctx, store.DeletePersonalGoalByIDForOwnerParams{
		ID:           goalID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return err
	}
	if affected == 0 {
		return ErrNotFound
	}
	return nil
}

// --- Moments (Private Editorial Edition + Proof-of-Work Stream) ---

// GetMomentsEdition compiles the owner's live editorial edition and proof-of-work stream,
// applying full-source day filtering, read watermark tracking, snooze/mute suppression,
// dynamic Goal health & checkpoint-ready alerts, accurate Work Item resolution handling,
// and priority-weighted ranking.
func (s *Service) GetMomentsEdition(ctx context.Context, tenantID, ownerActorID string, input MomentsEditionInput) (MomentsEditionResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return MomentsEditionResult{}, err
	}
	category := strings.TrimSpace(input.Category)
	if category == "" {
		category = "all"
	}
	if !validMomentCategoryFilter(category) {
		return MomentsEditionResult{}, fmt.Errorf("%w: invalid moments category", ErrInvalidInput)
	}
	now := s.nowUTC()
	refDay := now
	hasExplicitPastDay := false
	if strings.TrimSpace(input.Day) != "" {
		parsed, err := parseRequiredDate(input.Day)
		if err != nil {
			return MomentsEditionResult{}, err
		}
		refDay = parsed
		if parsed.Format(dateLayout) < now.Format(dateLayout) {
			hasExplicitPastDay = true
		}
	}
	refDayStr := refDay.Format(dateLayout)
	refDayEnd := time.Date(refDay.Year(), refDay.Month(), refDay.Day(), 0, 0, 0, 0, time.UTC).Add(24 * time.Hour)
	withinRefDay := func(ts time.Time) bool {
		if !hasExplicitPastDay {
			return true
		}
		return !ts.UTC().After(refDayEnd)
	}

	var lastSeenAt *time.Time
	if stateRow, stateErr := s.queries.GetPersonalPulseState(ctx, store.GetPersonalPulseStateParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); stateErr == nil && stateRow.LastMomentsSeenAt.Valid {
		ts := stateRow.LastMomentsSeenAt.Time.UTC()
		lastSeenAt = &ts
	}

	goalRows, err := s.queries.ListPersonalGoalsByOwner(ctx, store.ListPersonalGoalsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxGoalsPerOwner,
	})
	if err != nil {
		return MomentsEditionResult{}, err
	}
	ideaRows, err := s.queries.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxIdeasQueryLimit,
	})
	if err != nil {
		return MomentsEditionResult{}, err
	}
	workItems, err := s.queries.ListRecentOwnerWorkItemsForPulse(ctx, store.ListRecentOwnerWorkItemsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    30,
	})
	if err != nil {
		return MomentsEditionResult{}, err
	}
	feedbackRows, err := s.queries.ListPersonalMomentFeedbackByOwner(ctx, store.ListPersonalMomentFeedbackByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    160,
	})
	if err != nil {
		return MomentsEditionResult{}, err
	}
	feedbackByKey := make(map[string]store.ListPersonalMomentFeedbackByOwnerRow, len(feedbackRows))
	for _, fb := range feedbackRows {
		feedbackByKey[fb.MomentKey] = fb
	}

	notes, err := s.queries.ListPocketNotesInDateRange(ctx, store.ListPocketNotesInDateRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartDate:    toPGDate(refDay.AddDate(0, 0, -14)),
		EndDate:      toPGDate(refDay.AddDate(0, 0, 1)),
		LimitRows:    6,
	})
	if err != nil {
		return MomentsEditionResult{}, err
	}
	meetings, err := s.queries.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(refDay.AddDate(0, 0, -14)),
		EndAt:        toPGTimestamptz(refDayEnd),
		LimitRows:    6,
	})
	if err != nil {
		return MomentsEditionResult{}, err
	}
	undercurrents, err := s.queries.ListLifeUndercurrentsByOwner(ctx, store.ListLifeUndercurrentsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    4,
	})
	if err != nil {
		return MomentsEditionResult{}, err
	}

	var ruleBook proactive.RuleBook
	if s.proactive != nil {
		if rb, rbErr := s.proactive.Rules(ctx, proactive.Owner{TenantID: tenantID, ActorID: ownerActorID}); rbErr == nil {
			ruleBook = rb
		}
	}

	rawGoals := make([]Goal, 0, len(goalRows))
	for _, row := range goalRows {
		rawGoals = append(rawGoals, goalFromRow(row))
	}
	goals, err := s.hydrateGoals(ctx, s.queries, tenantID, rawGoals, now)
	if err != nil {
		return MomentsEditionResult{}, err
	}
	ideas := make([]Idea, 0, len(ideaRows))
	for _, row := range ideaRows {
		ideas = append(ideas, ideaFromRow(row))
	}

	metrics := MomentsMetrics{}
	for _, g := range goals {
		if g.Status == "active" {
			metrics.ActiveGoals++
		}
		if g.ContractLocked {
			metrics.LockedContracts++
		}
		for _, cp := range g.Checkpoints {
			if cp.Verified {
				metrics.VerifiedCheckpoints++
			}
		}
	}
	for _, idea := range ideas {
		if idea.Status == "fresh" {
			metrics.FreshIdeas++
		}
	}
	for _, wi := range workItems {
		if !withinRefDay(wi.UpdatedAt.Time) {
			continue
		}
		if workItemIsCompleted(wi.State, wi.Resolution.String) {
			metrics.CompletedWorkItems++
		}
	}
	dreamingRules := make([]DreamingRuleView, 0, MaxDreamingRulesInFeed)
	for _, r := range ruleBook.Rules {
		if r.Status == proactive.RuleActive {
			metrics.ActiveProactiveRule++
		}
		if len(dreamingRules) < MaxDreamingRulesInFeed {
			ts := r.CreatedAt
			dreamingRules = append(dreamingRules, DreamingRuleView{
				ID:        r.ID,
				Text:      r.Text,
				Status:    r.Status,
				Source:    r.Source,
				CreatedAt: &ts,
			})
		}
	}

	// Build Top 3 editorial focus priorities using real urgency & signal fit.
	focus := buildFocusPriorities(tenantID, goals, workItems, ideas, now)

	// Assemble Proof-of-Work & reflection moments stream.
	moments := make([]MomentItem, 0, 36)

	// A. Goal verified checkpoints, ready-to-verify checkpoints, and drifting/waiting goals.
	for _, g := range goals {
		for _, cp := range g.Checkpoints {
			if cp.Verified {
				ts := g.UpdatedAt
				if cp.VerifiedAt != nil {
					ts = *cp.VerifiedAt
				}
				if !withinRefDay(ts) {
					continue
				}
				key := fmt.Sprintf("goal_cp:%s:%s", g.ID, cp.ID)
				moments = append(moments, MomentItem{
					Key:         key,
					Category:    "goal_proof",
					Kind:        "goal_checkpoint",
					Title:       truncateRunes(fmt.Sprintf("%s · %s", g.Title, cp.Title), 160),
					Summary:     firstNonEmpty(cp.EvidenceNote, fmt.Sprintf("Verified against contract rev #%d (%d%% goal progress).", g.ContractRevision, g.ProgressPercent)),
					Timestamp:   ts,
					SourceLabel: "Goal Contract",
					SourceRef:   g.ID,
					GoalID:      g.ID,
					RoutePath:   fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
					Proof: &MomentProof{
						Label:  fmt.Sprintf("Contract rev #%d", g.ContractRevision),
						Status: "verified",
						Digest: cp.EvidenceDigest,
						Detail: cp.EvidenceNote,
					},
				})
			} else if cp.ReadyToVerify && cp.LinkedWorkItem != nil {
				ts := cp.LinkedWorkItem.UpdatedAt
				if !withinRefDay(ts) {
					continue
				}
				key := fmt.Sprintf("goal_cp_ready:%s:%s", g.ID, cp.ID)
				moments = append(moments, MomentItem{
					Key:         key,
					Category:    "needs_you",
					Kind:        "checkpoint_ready",
					Title:       truncateRunes(fmt.Sprintf("%s · %s", g.Title, cp.Title), 160),
					Summary:     fmt.Sprintf("Linked task #%d (%s) completed — verify and seal local proof on this Goal.", cp.LinkedWorkItem.Number, cp.LinkedWorkItem.Title),
					Timestamp:   ts,
					SourceLabel: "Goal Contract",
					SourceRef:   g.ID,
					GoalID:      g.ID,
					RoutePath:   fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
					Proof: &MomentProof{
						Label:  fmt.Sprintf("Task #%d completed", cp.LinkedWorkItem.Number),
						Status: "waiting_on_you",
						Detail: fmt.Sprintf("Verify checkpoint %q against contract rev #%d.", cp.Title, g.ContractRevision),
					},
				})
			}
		}
		if g.Status == "active" && (g.Health == "drifting" || g.Health == "waiting_on_you") && withinRefDay(g.UpdatedAt) {
			key := "goal_drift:" + g.ID
			moments = append(moments, MomentItem{
				Key:         key,
				Category:    "needs_you",
				Kind:        "goal_drift",
				Title:       truncateRunes(g.Title, 160),
				Summary:     firstNonEmpty(goalHealthSummaryText(g), g.Outcome, "Goal rhythm needs your steer or checkpoint evidence."),
				Timestamp:   g.UpdatedAt,
				SourceLabel: "Goals",
				SourceRef:   g.ID,
				GoalID:      g.ID,
				RoutePath:   fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
				Proof: &MomentProof{
					Label:  fmt.Sprintf("%d%% complete", g.ProgressPercent),
					Status: g.Health,
					Detail: fmt.Sprintf("Cadence: %s · Reason: %s", g.Cadence, firstNonEmpty(g.HealthReason, g.Health)),
				},
			})
		}
	}

	// B. Work Items (accurately distinguishing completed, failed, dismissed, waiting, running).
	wiEmitted := 0
	for _, wi := range workItems {
		if wiEmitted >= 12 {
			break
		}
		if !withinRefDay(wi.UpdatedAt.Time) {
			continue
		}
		if workItemIsDismissedResolution(wi.State, wi.Resolution.String) {
			continue
		}
		titleClean, _ := lifealchemy.ScrubPermanent(wi.Title, 130)
		descClean, _ := lifealchemy.ScrubPermanent(stripLegacyGoalFooter(wi.Description), 240)
		if titleClean == "" {
			continue
		}

		kind := "work_running"
		cat := "agent_work"
		proofStatus := wi.State
		switch {
		case workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String):
			kind = "work_failed"
			cat = "needs_you"
			proofStatus = "failed"
		case workItemIsCompleted(wi.State, wi.Resolution.String):
			kind = "work_completed"
			cat = "agent_work"
			proofStatus = "verified"
		case wi.TaskExecutionStatus.String == "waiting_for_approval":
			cat = "needs_you"
			proofStatus = "waiting_for_approval"
		case wi.State == "waiting":
			cat = "needs_you"
			proofStatus = "waiting"
		case wi.TaskExecutionStatus.String == "running":
			proofStatus = "running"
		}

		summary := descClean
		if summary == "" {
			if wi.WaitReason.Valid && wi.WaitReason.String != "" {
				summary, _ = lifealchemy.ScrubPermanent(wi.WaitReason.String, 220)
			} else {
				summary = fmt.Sprintf("Task #%d · %s (%s priority).", wi.Number, proofStatus, wi.Priority)
			}
		}
		key := "work_item:" + wi.ID
		moments = append(moments, MomentItem{
			Key:         key,
			Category:    cat,
			Kind:        kind,
			Title:       titleClean,
			Summary:     summary,
			Timestamp:   wi.UpdatedAt.Time.UTC(),
			SourceLabel: "Work Items",
			SourceRef:   wi.ID,
			GoalID:      wi.GoalID.String,
			RoutePath:   fmt.Sprintf("/t/%s/dashboard/%s", tenantID, wi.ID),
			Proof: &MomentProof{
				Label:  fmt.Sprintf("Task #%d", wi.Number),
				Status: proofStatus,
				Digest: shortHash(wi.ID + ":" + wi.State + ":" + wi.Resolution.String),
				Detail: fmt.Sprintf("State: %s · Priority: %s", proofStatus, wi.Priority),
			},
		})
		wiEmitted++
	}

	// C. High-signal Fresh Ideas sparked locally (top 3 by signal score).
	ideaLimit := 0
	for _, idea := range ideas {
		if idea.Status != "fresh" || ideaLimit >= 3 || !withinRefDay(idea.UpdatedAt) {
			continue
		}
		key := "idea:" + idea.ID
		moments = append(moments, MomentItem{
			Key:         key,
			Category:    "reflections",
			Kind:        "idea_spark",
			Title:       truncateRunes(idea.Title, 160),
			Summary:     firstNonEmpty(idea.WhyNow, idea.Summary),
			Timestamp:   idea.UpdatedAt,
			SourceLabel: "Ideas Desk",
			SourceRef:   idea.ID,
			RoutePath:   fmt.Sprintf("/t/%s/ideas", tenantID),
			Proof: &MomentProof{
				Label:  fmt.Sprintf("%d%% signal fit", idea.Confidence),
				Status: idea.OriginKind,
				Detail: idea.SuggestedFirstStep,
			},
		})
		ideaLimit++
	}

	// D. Meetings & Pocket Notes reflections (using parsed quick_notes & smart thought extraction).
	for i, m := range meetings {
		if i >= 2 {
			break
		}
		parsed := parseMeetingQuickNotes(m.QuickNotes)
		mTitle, _ := lifealchemy.ScrubPermanent(firstNonEmpty(m.Title, parsed.Title), 120)
		if mTitle == "" {
			mTitle = "Finalized local meeting"
		}
		mSummary, _ := lifealchemy.ScrubPermanent(parsed.Summary, 280)
		if mSummary == "" && len(parsed.ActionItems) > 0 {
			mSummary, _ = lifealchemy.ScrubPermanent("Action items: "+strings.Join(parsed.ActionItems[:min(2, len(parsed.ActionItems))], " · "), 280)
		}
		moments = append(moments, MomentItem{
			Key:         "meeting:" + m.ID,
			Category:    "agent_work",
			Kind:        "meeting_digest",
			Title:       mTitle,
			Summary:     firstNonEmpty(mSummary, "Meeting audio transcribed and archived locally in your Library."),
			Timestamp:   m.CreatedAt.Time.UTC(),
			SourceLabel: "Meetings",
			SourceRef:   m.ID,
			RoutePath:   fmt.Sprintf("/t/%s/library/meetings?entry=%s", tenantID, m.ID),
			Proof: &MomentProof{
				Label:  "Local transcript",
				Status: "archived",
			},
		})
	}
	for i, n := range notes {
		if i >= 2 {
			break
		}
		thoughts := extractMeaningfulPocketThoughts(n.Body, 1)
		if len(thoughts) == 0 {
			continue
		}
		cleanLine, _ := lifealchemy.ScrubPermanent(thoughts[0], 180)
		if cleanLine == "" {
			continue
		}
		nd := n.NoteDate.Time.Format(dateLayout)
		moments = append(moments, MomentItem{
			Key:         "pocket:" + nd,
			Category:    "reflections",
			Kind:        "pocket_reflection",
			Title:       truncateRunes("Pocket Note · "+nd, 160),
			Summary:     cleanLine,
			Timestamp:   n.UpdatedAt.Time.UTC(),
			SourceLabel: "Pocket Notes",
			SourceRef:   nd,
			RoutePath:   fmt.Sprintf("/t/%s/library/day", tenantID),
			Proof: &MomentProof{
				Label:  "Local scratchpad",
				Status: "recorded",
			},
		})
	}

	// E. Life Alchemy undercurrents.
	for i, u := range undercurrents {
		if i >= 1 || u.Status == "dismissed" || u.Status == "muted" || !withinRefDay(u.UpdatedAt.Time) {
			continue
		}
		uTitle, _ := lifealchemy.ScrubPermanent(u.Title, 130)
		uHyp, _ := lifealchemy.ScrubPermanent(u.Hypothesis, 260)
		moments = append(moments, MomentItem{
			Key:         "undercurrent:" + u.ID,
			Category:    "reflections",
			Kind:        "undercurrent",
			Title:       uTitle,
			Summary:     uHyp,
			Timestamp:   u.UpdatedAt.Time.UTC(),
			SourceLabel: "Life Alchemy",
			SourceRef:   u.ID,
			RoutePath:   fmt.Sprintf("/t/%s/library/life-alchemy", tenantID),
			Proof: &MomentProof{
				Label:  fmt.Sprintf("%d/%d days observed", u.EvidenceDays, u.RequiredDays),
				Status: u.Status,
			},
		})
	}

	// Attach persisted feedback, snooze/mute suppression, read watermark, and priority ranking.
	filtered := make([]MomentItem, 0, len(moments))
	hiddenCount := 0
	newCount := 0
	for _, item := range moments {
		if category != "all" && item.Category != category {
			continue
		}
		if fb, ok := feedbackByKey[item.Key]; ok {
			item.FeedbackAction = fb.Action
			item.FeedbackRuleID = fb.AppliedRuleID
			item.Muted = fb.Muted
			if fb.SnoozedUntil.Valid {
				ts := fb.SnoozedUntil.Time.UTC()
				item.SnoozedUntil = &ts
			}
		}
		isSnoozed := item.SnoozedUntil != nil && item.SnoozedUntil.After(now)
		isHidden := item.Muted || isSnoozed
		if isHidden {
			hiddenCount++
			if !input.IncludeHidden {
				continue
			}
		}
		item.IsNew = lastSeenAt == nil || item.Timestamp.After(*lastSeenAt)
		if item.IsNew && !isHidden {
			newCount++
		}
		item.PriorityScore = scoreMomentItem(item, now)
		filtered = append(filtered, item)
	}
	sort.SliceStable(filtered, func(i, j int) bool {
		if filtered[i].PriorityScore != filtered[j].PriorityScore {
			return filtered[i].PriorityScore > filtered[j].PriorityScore
		}
		if filtered[i].Timestamp.Equal(filtered[j].Timestamp) {
			return filtered[i].Key < filtered[j].Key
		}
		return filtered[i].Timestamp.After(filtered[j].Timestamp)
	})
	if len(filtered) > MaxMomentsPerEdition {
		filtered = filtered[:MaxMomentsPerEdition]
	}

	slot := editionSlotForTime(now)
	headline := buildEditionHeadline(slot, metrics, len(filtered))
	narration := buildEditionNarration(slot, metrics, focus, filtered)

	return MomentsEditionResult{
		EditionSlot:      slot,
		ReferenceDay:     refDayStr,
		GeneratedAt:      now,
		Headline:         headline,
		SummaryNarration: narration,
		Metrics:          metrics,
		FocusPriorities:  focus,
		Moments:          filtered,
		DreamingRules:    dreamingRules,
		LastSeenAt:       lastSeenAt,
		HiddenCount:      hiddenCount,
		NewCount:         newCount,
		CluesCount:       len(ruleBook.Clues),
	}, nil
}

// MarkMomentsSeen advances the owner's Moments read watermark to now so future
// visits highlight genuinely new updates cleanly.
func (s *Service) MarkMomentsSeen(ctx context.Context, tenantID, ownerActorID string) (time.Time, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return time.Time{}, err
	}
	now := s.nowUTC()
	row, err := s.queries.UpsertPersonalPulseMomentsSeen(ctx, store.UpsertPersonalPulseMomentsSeenParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		SeenAt:       toPGTimestamptz(now),
	})
	if err != nil {
		return time.Time{}, err
	}
	if row.LastMomentsSeenAt.Valid {
		return row.LastMomentsSeenAt.Time.UTC(), nil
	}
	return now, nil
}

// RecordMomentFeedback stores the user's preference on a Moment card:
//   - follow_up_later snoozes the card (default 8h) and logs a Dreaming clue;
//   - stay_silent mutes the card and logs a Dreaming clue;
//   - tell_sooner boosts the card and logs a Dreaming clue;
//   - permanent Proactive Rules are written ONLY when input.PromoteToRule is true,
//     replacing any prior rule on the same moment_key so conflicting rules never accumulate.
func (s *Service) RecordMomentFeedback(ctx context.Context, tenantID, ownerActorID string, input RecordMomentFeedbackInput) (RecordMomentFeedbackResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return RecordMomentFeedbackResult{}, err
	}
	momentKey := strings.TrimSpace(input.MomentKey)
	if momentKey == "" || utf8.RuneCountInString(momentKey) > 160 {
		return RecordMomentFeedbackResult{}, fmt.Errorf("%w: moment_key is required", ErrInvalidInput)
	}
	action := strings.TrimSpace(input.Action)
	if !validMomentFeedbackAction(action) {
		return RecordMomentFeedbackResult{}, fmt.Errorf("%w: invalid feedback action", ErrInvalidInput)
	}
	subject, _ := lifealchemy.ScrubPermanent(input.SubjectTitle, 110)
	if subject == "" {
		subject = "Moments update"
	}
	note, _ := lifealchemy.ScrubPermanent(input.Note, 240)
	now := s.nowUTC()
	owner := proactive.Owner{TenantID: tenantID, ActorID: ownerActorID}

	priorRuleID := ""
	if prev, prevErr := s.queries.GetPersonalMomentFeedbackByKey(ctx, store.GetPersonalMomentFeedbackByKeyParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		MomentKey:    momentKey,
	}); prevErr == nil {
		priorRuleID = prev.AppliedRuleID
	}

	var appliedRuleID string
	var appliedRuleText string
	var recordedClue bool
	var savedToPocketNote bool
	var snoozedUntil *time.Time
	var muted bool
	clearAppliedRule := false

	switch action {
	case "follow_up_later":
		hours := input.SnoozeHours
		if hours <= 0 {
			hours = DefaultSnoozeHours
		}
		hours = clamp(hours, 1, 168)
		ts := now.Add(time.Duration(hours) * time.Hour)
		snoozedUntil = &ts
	case "stay_silent":
		muted = true
	}

	if s.proactive != nil && (action == "tell_sooner" || action == "follow_up_later" || action == "stay_silent") {
		if leaning := clueLeaningForFeedback(action); leaning != "" {
			if _, clueErr := s.proactive.RecordMomentClue(ctx, owner, proactive.Clue{
				Matter:  subject,
				Kind:    inferMomentKindFromKey(momentKey, input.MomentKind),
				Leaning: leaning,
			}, "clue from Moments feedback: "+action); clueErr != nil {
				if s.logger != nil {
					s.logger.Warn("moments feedback clue write skipped", "error", clueErr)
				}
			} else {
				recordedClue = true
			}
		}

		if input.PromoteToRule {
			ruleText := strings.TrimSpace(input.RuleText)
			if ruleText != "" {
				ruleText, _ = lifealchemy.ScrubPermanent(ruleText, 190)
			}
			if ruleText == "" {
				ruleText = buildRuleTextFromFeedback(subject, action)
			}
			createdRule, ruleErr := s.proactive.UpsertHumanRuleReplacing(
				ctx,
				owner,
				priorRuleID,
				ruleText,
				"promoted from Moments feedback: "+action,
			)
			if ruleErr != nil {
				if s.logger != nil {
					s.logger.Warn("moments feedback rule write skipped", "error", ruleErr)
				}
			} else {
				appliedRuleID = createdRule.ID
				appliedRuleText = createdRule.Text
			}
		} else if priorRuleID != "" {
			if delErr := s.proactive.DeleteRuleIfExists(ctx, owner, priorRuleID); delErr != nil && s.logger != nil {
				s.logger.Warn("moments feedback prior rule cleanup skipped", "error", delErr)
			}
			clearAppliedRule = true
		}
	} else if s.proactive != nil && priorRuleID != "" && action == "acknowledge" {
		if delErr := s.proactive.DeleteRuleIfExists(ctx, owner, priorRuleID); delErr != nil && s.logger != nil {
			s.logger.Warn("moments feedback prior rule cleanup skipped", "error", delErr)
		}
		clearAppliedRule = true
	}

	if action == "keep_note" {
		today := toPGDate(now)
		existingNotes, listErr := s.queries.ListPocketNotes(ctx, store.ListPocketNotesParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			RowLimit:     1,
		})
		if listErr == nil {
			prefix := ""
			todayStr := now.Format(dateLayout)
			if len(existingNotes) > 0 && existingNotes[0].NoteDate.Time.Format(dateLayout) == todayStr {
				prefix = strings.TrimSpace(existingNotes[0].Body)
			}
			line := "- [Moment] " + subject
			if note != "" {
				line += " — " + note
			}
			body := line
			if prefix != "" {
				body = prefix + "\n" + line
			}
			if _, upErr := s.queries.UpsertPocketNote(ctx, store.UpsertPocketNoteParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
				NoteDate:     today,
				Body:         body,
			}); upErr == nil {
				savedToPocketNote = true
			}
		}
	}

	var pgSnoozed pgtype.Timestamptz
	if snoozedUntil != nil {
		pgSnoozed = toPGTimestamptz(*snoozedUntil)
	}
	row, err := s.queries.UpsertPersonalMomentFeedback(ctx, store.UpsertPersonalMomentFeedbackParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		MomentKey:        momentKey,
		Action:           action,
		Note:             note,
		AppliedRuleID:    appliedRuleID,
		SnoozedUntil:     pgSnoozed,
		Muted:            muted,
		ClearAppliedRule: clearAppliedRule,
		NowAt:            toPGTimestamptz(now),
	})
	if err != nil {
		return RecordMomentFeedbackResult{}, err
	}

	var outSnoozed *time.Time
	if row.SnoozedUntil.Valid {
		ts := row.SnoozedUntil.Time.UTC()
		outSnoozed = &ts
	}
	return RecordMomentFeedbackResult{
		MomentKey:         row.MomentKey,
		Action:            row.Action,
		AppliedRuleID:     row.AppliedRuleID,
		AppliedRuleText:   appliedRuleText,
		RecordedClue:      recordedClue,
		SnoozedUntil:      outSnoozed,
		Muted:             row.Muted,
		SavedToPocketNote: savedToPocketNote,
		UpdatedAt:         row.UpdatedAt.Time.UTC(),
	}, nil
}

// --- Helpers ---

func (s *Service) hydrateGoals(ctx context.Context, queries *store.Queries, tenantID string, goals []Goal, now time.Time) ([]Goal, error) {
	if len(goals) == 0 {
		return goals, nil
	}
	goalIDs := make([]string, 0, len(goals))
	workItemIDSet := make(map[string]struct{})
	for _, g := range goals {
		goalIDs = append(goalIDs, g.ID)
		for _, wiID := range g.LinkedWorkItemIDs {
			if wiID != "" {
				workItemIDSet[wiID] = struct{}{}
			}
		}
		for _, cp := range g.Checkpoints {
			if cp.WorkItemID != "" {
				workItemIDSet[cp.WorkItemID] = struct{}{}
			}
		}
	}
	workItemIDs := make([]string, 0, len(workItemIDSet))
	for id := range workItemIDSet {
		workItemIDs = append(workItemIDs, id)
	}

	workItemsByID := make(map[string]LinkedWorkItemSummary)
	workItemsByGoal := make(map[string][]LinkedWorkItemSummary)
	if queries != nil {
		rows, err := queries.ListPulseWorkItemsByGoalOrIDs(ctx, store.ListPulseWorkItemsByGoalOrIDsParams{
			TenantID:    tenantID,
			GoalIds:     goalIDs,
			WorkItemIds: workItemIDs,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			if row.ArchivedAt.Valid {
				continue
			}
			summary := LinkedWorkItemSummary{
				ID:              row.ID,
				Number:          row.Number,
				Kind:            row.Kind,
				Title:           row.Title,
				State:           row.State,
				Resolution:      row.Resolution.String,
				Priority:        row.Priority,
				ExecutionStatus: row.TaskExecutionStatus.String,
				UpdatedAt:       row.UpdatedAt.Time.UTC(),
			}
			workItemsByID[row.ID] = summary
			if row.GoalID.Valid && row.GoalID.String != "" {
				workItemsByGoal[row.GoalID.String] = append(workItemsByGoal[row.GoalID.String], summary)
			}
		}
	}

	out := make([]Goal, len(goals))
	for i, g := range goals {
		out[i] = hydrateGoalLinks(g, workItemsByID, workItemsByGoal, now)
	}
	return out, nil
}

func countActiveIdeas(rows []store.PersonalIdea) int {
	n := 0
	for _, row := range rows {
		if row.Status == "fresh" || row.Status == "incubating" {
			n++
		}
	}
	return n
}

func goalHealthSummaryText(g Goal) string {
	switch g.HealthReason {
	case "approval_needed":
		return "A linked task is waiting for your approval."
	case "work_item_failed":
		return "A linked task failed and needs your review."
	case "work_item_waiting":
		return "A linked task is currently waiting on input."
	case "checkpoint_ready_to_verify":
		return "A linked task completed — verify the checkpoint with local proof."
	case "past_target_date":
		return fmt.Sprintf("Target date %s has passed with %d%% verified.", g.TargetDate, g.ProgressPercent)
	case "cadence_overdue":
		return fmt.Sprintf("No recent %s check-in recorded for this Goal.", g.Cadence)
	case "behind_schedule":
		return fmt.Sprintf("Progress (%d%%) is trailing behind the %s target date.", g.ProgressPercent, g.TargetDate)
	default:
		return ""
	}
}

func buildGoalListResultFromGoals(goals []Goal, statusFilter string) GoalListResult {
	summary := GoalSummary{}
	filtered := make([]Goal, 0, len(goals))
	for _, g := range goals {
		if g.Status == "active" {
			summary.Active++
		} else if g.Status == "achieved" {
			summary.Achieved++
		}
		if g.ContractLocked {
			summary.LockedContracts++
		}
		summary.TotalCheckpoints += len(g.Checkpoints)
		for _, cp := range g.Checkpoints {
			if cp.Verified {
				summary.VerifiedCheckpoints++
			}
		}
		if statusFilter == "all" || g.Status == statusFilter {
			filtered = append(filtered, g)
		}
	}
	return GoalListResult{Items: filtered, Summary: summary}
}

func buildIdeaListResult(rows []store.PersonalIdea, statusFilter string) IdeaListResult {
	counts := IdeaCounts{}
	filtered := make([]Idea, 0, len(rows))
	var latestDistilled *time.Time
	for _, row := range rows {
		idea := ideaFromRow(row)
		switch idea.Status {
		case "fresh":
			counts.Fresh++
		case "incubating":
			counts.Incubating++
		case "promoted":
			counts.Promoted++
		case "dismissed":
			counts.Dismissed++
		}
		if idea.SourceKey != "" {
			if latestDistilled == nil || idea.CreatedAt.After(*latestDistilled) {
				ts := idea.CreatedAt
				latestDistilled = &ts
			}
		}
		if statusFilter == "all" || idea.Status == statusFilter {
			filtered = append(filtered, idea)
		}
	}
	return IdeaListResult{
		Items:           filtered,
		Counts:          counts,
		LastDistilledAt: latestDistilled,
	}
}

func ideaFromRow(row store.PersonalIdea) Idea {
	var evidence []EvidenceItem
	_ = json.Unmarshal(row.EvidenceJson, &evidence)
	if evidence == nil {
		evidence = []EvidenceItem{}
	}
	var tags []string
	_ = json.Unmarshal(row.TagsJson, &tags)
	if tags == nil {
		tags = []string{}
	}
	return Idea{
		ID:                 row.ID,
		TenantID:           row.TenantID,
		OwnerActorID:       row.OwnerActorID,
		SourceKey:          row.SourceKey,
		OriginKind:         row.OriginKind,
		Status:             row.Status,
		Title:              row.Title,
		Summary:            row.Summary,
		WhyNow:             row.WhyNow,
		SuggestedFirstStep: row.SuggestedFirstStep,
		Evidence:           evidence,
		Tags:               tags,
		Confidence:         int(row.Confidence),
		PromotedGoalID:     row.PromotedGoalID.String,
		LastRunRoomID:      row.LastRunRoomID,
		CreatedAt:          row.CreatedAt.Time.UTC(),
		UpdatedAt:          row.UpdatedAt.Time.UTC(),
	}
}

func goalFromRow(row store.PersonalGoal) Goal {
	var checkpoints []GoalCheckpoint
	_ = json.Unmarshal(row.CheckpointsJson, &checkpoints)
	if checkpoints == nil {
		checkpoints = []GoalCheckpoint{}
	}
	var boundaries GoalBoundaries
	_ = json.Unmarshal(row.BoundariesJson, &boundaries)
	var linked []string
	_ = json.Unmarshal(row.LinkedWorkItemIdsJson, &linked)
	if linked == nil {
		linked = []string{}
	}
	var targetDate string
	if row.TargetDate.Valid {
		targetDate = row.TargetDate.Time.Format(dateLayout)
	}
	var lockedAt *time.Time
	if row.ContractLockedAt.Valid {
		ts := row.ContractLockedAt.Time.UTC()
		lockedAt = &ts
	}
	var checkinAt *time.Time
	if row.LastCheckinAt.Valid {
		ts := row.LastCheckinAt.Time.UTC()
		checkinAt = &ts
	}
	return Goal{
		ID:                row.ID,
		TenantID:          row.TenantID,
		OwnerActorID:      row.OwnerActorID,
		SourceIdeaID:      row.SourceIdeaID.String,
		Title:             row.Title,
		Outcome:           row.Outcome,
		Status:            row.Status,
		Health:            row.Health,
		Cadence:           row.Cadence,
		TargetDate:        targetDate,
		ContractLocked:    row.ContractLocked,
		ContractRevision:  int(row.ContractRevision),
		ContractLockedAt:  lockedAt,
		Checkpoints:       checkpoints,
		Boundaries:        boundaries,
		LinkedWorkItemIDs: linked,
		ProgressPercent:   computeGoalProgress(checkpoints),
		LastCheckinAt:     checkinAt,
		CreatedAt:         row.CreatedAt.Time.UTC(),
		UpdatedAt:         row.UpdatedAt.Time.UTC(),
	}
}

func computeGoalProgress(checkpoints []GoalCheckpoint) int {
	if len(checkpoints) == 0 {
		return 0
	}
	verified := 0
	for _, cp := range checkpoints {
		if cp.Verified {
			verified++
		}
	}
	return (verified * 100) / len(checkpoints)
}

func normalizeCheckpointInputs(goalID string, inputs []GoalCheckpointInput, now time.Time) ([]GoalCheckpoint, error) {
	if len(inputs) > MaxCheckpointsPerGoal {
		return nil, fmt.Errorf("%w: at most %d checkpoints per goal", ErrInvalidInput, MaxCheckpointsPerGoal)
	}
	out := make([]GoalCheckpoint, 0, len(inputs))
	seen := make(map[string]struct{}, len(inputs))
	for _, item := range inputs {
		title, _ := lifealchemy.ScrubPermanent(item.Title, 180)
		if title == "" {
			continue
		}
		kind := strings.TrimSpace(item.Kind)
		if kind == "" {
			kind = "manual"
		}
		if !validCheckpointKind(kind) {
			return nil, fmt.Errorf("%w: invalid checkpoint kind", ErrInvalidInput)
		}
		id := strings.TrimSpace(item.ID)
		if id == "" {
			id = ids.New("cp")
		}
		if _, dup := seen[id]; dup {
			id = ids.New("cp")
		}
		seen[id] = struct{}{}
		note, _ := lifealchemy.ScrubPermanent(item.EvidenceNote, 320)
		cp := GoalCheckpoint{
			ID:           id,
			Title:        title,
			Kind:         kind,
			Verified:     item.Verified,
			EvidenceNote: note,
			WorkItemID:   strings.TrimSpace(item.WorkItemID),
		}
		if cp.Verified {
			ts := now
			cp.VerifiedAt = &ts
			cp.EvidenceDigest = computeEvidenceDigest(goalID, cp.ID, cp.Title, cp.EvidenceNote, cp.WorkItemID)
		}
		out = append(out, cp)
	}
	return out, nil
}

func cleanBoundaries(b GoalBoundaries) GoalBoundaries {
	wp, _ := lifealchemy.ScrubPermanent(b.WritePolicy, 120)
	bc, _ := lifealchemy.ScrubPermanent(b.BudgetCap, 120)
	qh, _ := lifealchemy.ScrubPermanent(b.QuietHours, 80)
	notes, _ := lifealchemy.ScrubPermanent(b.Notes, 400)
	return GoalBoundaries{
		WritePolicy: wp,
		BudgetCap:   bc,
		QuietHours:  qh,
		Notes:       notes,
	}
}

func cleanTags(tags []string) []string {
	out := make([]string, 0, min(len(tags), MaxTagsPerIdea))
	seen := make(map[string]struct{})
	for _, raw := range tags {
		cleaned, _ := lifealchemy.ScrubPermanent(strings.ToLower(strings.TrimSpace(raw)), 32)
		if cleaned == "" {
			continue
		}
		if _, ok := seen[cleaned]; ok {
			continue
		}
		seen[cleaned] = struct{}{}
		out = append(out, cleaned)
		if len(out) >= MaxTagsPerIdea {
			break
		}
	}
	return out
}

func cleanEvidence(items []EvidenceItem) []EvidenceItem {
	out := make([]EvidenceItem, 0, min(len(items), MaxEvidencePerIdea))
	for _, item := range items {
		label, _ := lifealchemy.ScrubPermanent(item.Label, 160)
		kind, _ := lifealchemy.ScrubPermanent(item.Kind, 40)
		if label == "" || kind == "" {
			continue
		}
		ref := truncateRunes(strings.TrimSpace(item.Ref), 160)
		out = append(out, EvidenceItem{
			Label: label,
			Kind:  kind,
			Ref:   ref,
			Date:  truncateRunes(strings.TrimSpace(item.Date), 32),
		})
		if len(out) >= MaxEvidencePerIdea {
			break
		}
	}
	return out
}

func buildFocusPriorities(tenantID string, goals []Goal, workItems []store.ListRecentOwnerWorkItemsForPulseRow, ideas []Idea, now time.Time) []FocusPriority {
	out := make([]FocusPriority, 0, 3)
	// 1. Prioritize active goals (waiting_on_you > drifting > nearest deadline / lowest progress).
	sortedGoals := make([]Goal, 0, len(goals))
	for _, g := range goals {
		if g.Status == "active" {
			sortedGoals = append(sortedGoals, g)
		}
	}
	sort.SliceStable(sortedGoals, func(i, j int) bool {
		si, sj := goalUrgencyScore(sortedGoals[i]), goalUrgencyScore(sortedGoals[j])
		if si != sj {
			return si > sj
		}
		if sortedGoals[i].TargetDate != sortedGoals[j].TargetDate {
			if sortedGoals[i].TargetDate == "" {
				return false
			}
			if sortedGoals[j].TargetDate == "" {
				return true
			}
			return sortedGoals[i].TargetDate < sortedGoals[j].TargetDate
		}
		return sortedGoals[i].ProgressPercent < sortedGoals[j].ProgressPercent
	})
	for _, g := range sortedGoals {
		if len(out) >= 2 {
			break
		}
		sub := fmt.Sprintf("%d%% verified · %s cadence", g.ProgressPercent, g.Cadence)
		if g.ContractLocked {
			sub = fmt.Sprintf("Contract v%d locked · %s", g.ContractRevision, sub)
		}
		out = append(out, FocusPriority{
			Rank:        len(out) + 1,
			Kind:        "goal",
			Title:       g.Title,
			Subtitle:    truncateRunes(sub, 200),
			StatusLabel: g.Health,
			RoutePath:   fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
		})
	}
	// 2. Highest-urgency open, waiting, approval-blocked, or failed Work Item.
	if len(out) < 3 {
		bestIdx := -1
		bestScore := -1
		for i, wi := range workItems {
			score := workItemFocusUrgency(wi, now)
			if score > bestScore {
				bestScore = score
				bestIdx = i
			}
		}
		if bestIdx >= 0 {
			wi := workItems[bestIdx]
			cleanTitle, _ := lifealchemy.ScrubPermanent(wi.Title, 140)
			if cleanTitle != "" {
				statusLabel := wi.State
				if workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String) {
					statusLabel = "failed"
				} else if wi.TaskExecutionStatus.String == "waiting_for_approval" {
					statusLabel = "waiting_for_approval"
				}
				out = append(out, FocusPriority{
					Rank:        len(out) + 1,
					Kind:        "work_item",
					Title:       cleanTitle,
					Subtitle:    fmt.Sprintf("Task #%d · %s priority", wi.Number, wi.Priority),
					StatusLabel: statusLabel,
					RoutePath:   fmt.Sprintf("/t/%s/dashboard/%s", tenantID, wi.ID),
				})
			}
		}
	}
	// 3. Highest-signal fresh Idea spark if room remains.
	freshIdeas := make([]Idea, 0, len(ideas))
	for _, idea := range ideas {
		if idea.Status == "fresh" {
			freshIdeas = append(freshIdeas, idea)
		}
	}
	sort.SliceStable(freshIdeas, func(i, j int) bool {
		if freshIdeas[i].Confidence != freshIdeas[j].Confidence {
			return freshIdeas[i].Confidence > freshIdeas[j].Confidence
		}
		return freshIdeas[i].UpdatedAt.After(freshIdeas[j].UpdatedAt)
	})
	for _, idea := range freshIdeas {
		if len(out) >= 3 {
			break
		}
		out = append(out, FocusPriority{
			Rank:        len(out) + 1,
			Kind:        "idea",
			Title:       idea.Title,
			Subtitle:    truncateRunes(firstNonEmpty(idea.WhyNow, idea.Summary), 200),
			StatusLabel: "fresh_spark",
			RoutePath:   fmt.Sprintf("/t/%s/ideas", tenantID),
		})
	}
	return out
}

func goalUrgencyScore(g Goal) int {
	switch g.Health {
	case "waiting_on_you":
		return 3
	case "drifting":
		return 2
	default:
		return 1
	}
}

func editionSlotForTime(t time.Time) string {
	hour := t.Hour()
	switch {
	case hour >= 5 && hour < 11:
		return "morning"
	case hour >= 11 && hour < 17:
		return "midday"
	case hour >= 17 && hour < 22:
		return "evening"
	default:
		return "late"
	}
}

func pluralWord(n int, singular, plural string) string {
	if n == 1 {
		return singular
	}
	return plural
}

func buildEditionHeadline(slot string, m MomentsMetrics, momentCount int) string {
	if m.ActiveGoals == 0 && m.FreshIdeas == 0 && momentCount == 0 {
		return "Your private desk is quiet — capture a spark or lock your first Goal."
	}
	if m.ActiveGoals > 0 && m.VerifiedCheckpoints > 0 {
		return fmt.Sprintf("%d active %s moving forward with %d host-verified %s.",
			m.ActiveGoals, pluralWord(m.ActiveGoals, "goal", "goals"),
			m.VerifiedCheckpoints, pluralWord(m.VerifiedCheckpoints, "checkpoint", "checkpoints"))
	}
	if m.FreshIdeas > 0 {
		return fmt.Sprintf("%d fresh local %s ready on your desk alongside %d active %s.",
			m.FreshIdeas, pluralWord(m.FreshIdeas, "spark", "sparks"),
			m.ActiveGoals, pluralWord(m.ActiveGoals, "goal", "goals"))
	}
	return fmt.Sprintf("Your %s edition brings %d verified %s across your local workspace.",
		slot, momentCount, pluralWord(momentCount, "update", "updates"))
}

func buildEditionNarration(slot string, m MomentsMetrics, focus []FocusPriority, moments []MomentItem) string {
	parts := []string{
		fmt.Sprintf("Good %s. Here is your private Linger edition.", slot),
		fmt.Sprintf("You have %d active goals, %d locked acceptance contracts, %d fresh ideas, and %d active proactive rules.",
			m.ActiveGoals, m.LockedContracts, m.FreshIdeas, m.ActiveProactiveRule),
	}
	if len(focus) > 0 {
		parts = append(parts, fmt.Sprintf("Top focus right now: %s.", focus[0].Title))
	}
	if len(moments) > 0 {
		parts = append(parts, fmt.Sprintf("Latest verified update: %s.", moments[0].Title))
	}
	return truncateRunes(strings.Join(parts, " "), 1200)
}

func buildRuleTextFromFeedback(subject, action string) string {
	switch action {
	case "tell_sooner":
		return truncateRunes(subject+" -> Tell now", 190)
	case "follow_up_later":
		return truncateRunes(subject+" -> Follow up later", 190)
	case "stay_silent":
		return truncateRunes(subject+" -> Stay silent", 190)
	default:
		return truncateRunes(subject, 190)
	}
}

func computeEvidenceDigest(goalID, cpID, title, note, workItemID string) string {
	sum := sha256.Sum256([]byte(goalID + "|" + cpID + "|" + title + "|" + note + "|" + workItemID))
	return "sha256:" + hex.EncodeToString(sum[:6])
}

func shortHash(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:6])
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func truncateRunes(s string, limit int) string {
	if limit <= 0 || utf8.RuneCountInString(s) <= limit {
		return s
	}
	runes := []rune(s)
	return strings.TrimSpace(string(runes[:limit]))
}

func appendUniqueID(list []string, id string, maxLen int) []string {
	for _, existing := range list {
		if existing == id {
			return list
		}
	}
	if len(list) >= maxLen {
		return list
	}
	return append(list, id)
}

func removeID(list []string, target string) []string {
	out := make([]string, 0, len(list))
	for _, existing := range list {
		if existing != target {
			out = append(out, existing)
		}
	}
	return out
}

func parseRequiredDate(raw string) (time.Time, error) {
	parsed, err := time.Parse(dateLayout, strings.TrimSpace(raw))
	if err != nil {
		return time.Time{}, fmt.Errorf("%w: date must use YYYY-MM-DD format", ErrInvalidInput)
	}
	return parsed.UTC(), nil
}

func toPGDate(t time.Time) pgtype.Date {
	y, m, d := t.UTC().Date()
	return pgtype.Date{Time: time.Date(y, m, d, 0, 0, 0, 0, time.UTC), Valid: true}
}

func toPGTimestamptz(t time.Time) pgtype.Timestamptz {
	return pgtype.Timestamptz{Time: t.UTC(), Valid: true}
}

func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func validIdeaFilter(v string) bool {
	return v == "all" || validIdeaStatus(v)
}

func validIdeaStatus(v string) bool {
	switch v {
	case "fresh", "incubating", "promoted", "dismissed":
		return true
	default:
		return false
	}
}

func validIdeaOrigin(v string) bool {
	switch v {
	case "manual", "wiki_collision", "local_pattern", "pocket_note", "unmet_promise", "undercurrent", "meeting":
		return true
	default:
		return false
	}
}

func validGoalFilter(v string) bool {
	return v == "all" || validGoalStatus(v)
}

func validGoalStatus(v string) bool {
	switch v {
	case "active", "paused", "achieved", "archived":
		return true
	default:
		return false
	}
}

func validGoalHealth(v string) bool {
	switch v {
	case "on_track", "drifting", "waiting_on_you", "achieved", "paused":
		return true
	default:
		return false
	}
}

func validGoalCadence(v string) bool {
	switch v {
	case "daily", "weekly", "on_change", "manual":
		return true
	default:
		return false
	}
}

func validCheckpointKind(v string) bool {
	switch v {
	case "manual", "work_item", "local_evidence":
		return true
	default:
		return false
	}
}

func validMomentCategoryFilter(v string) bool {
	switch v {
	case "all", "agent_work", "goal_proof", "needs_you", "reflections":
		return true
	default:
		return false
	}
}

func validMomentFeedbackAction(v string) bool {
	switch v {
	case "tell_sooner", "follow_up_later", "stay_silent", "keep_note", "acknowledge":
		return true
	default:
		return false
	}
}
