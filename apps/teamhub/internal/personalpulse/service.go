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
)

const dateLayout = "2006-01-02"

// Service owns personal Ideas, Host-Verified Goals, and the Moments editorial
// edition backed by TeamHub Postgres, Proactive Rules, Pocket Notes, and Wiki.
type Service struct {
	pool      *pgxpool.Pool
	queries   *store.Queries
	proactive ProactiveBridge
	memory    MemoryReader
	logger    *slog.Logger
	nowFn     func() time.Time
}

// NewService creates a Personal Pulse domain service.
func NewService(pool *pgxpool.Pool, proactiveBridge ProactiveBridge, memory MemoryReader, logger *slog.Logger) *Service {
	var q *store.Queries
	if pool != nil {
		q = store.New(pool)
	}
	return &Service{
		pool:      pool,
		queries:   q,
		proactive: proactiveBridge,
		memory:    memory,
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
		LimitRows:    MaxIdeasPerOwner,
	})
	if err != nil {
		return IdeaListResult{}, err
	}
	return buildIdeaListResult(rows, statusFilter), nil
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
		LimitRows:    MaxIdeasPerOwner,
	})
	if err != nil {
		return Idea{}, err
	}
	if len(existing) >= MaxIdeasPerOwner {
		return Idea{}, fmt.Errorf("%w: keep at most %d ideas", ErrLimitReached, MaxIdeasPerOwner)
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
		Confidence:         85,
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

// DistillIdeas scans the owner's real local-first TeamHub data (Work Items,
// Pocket Notes, finalized Meetings, Tracking Items, Life Alchemy undercurrents,
// and Personal Wiki/Memory entries) and idempotently creates fresh actionable
// Idea sparks while honoring any previously dismissed or promoted source keys.
func (s *Service) DistillIdeas(ctx context.Context, tenantID, ownerActorID string) (DistillIdeasResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return DistillIdeasResult{}, err
	}
	now := s.nowUTC()
	scanned := make([]string, 0, 6)
	candidates := make([]candidateIdea, 0, 12)

	// 1. Open or waiting Work Items (unmet promises / unfinished loops).
	workItems, err := s.queries.ListRecentOwnerWorkItemsForPulse(ctx, store.ListRecentOwnerWorkItemsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    25,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	scanned = append(scanned, "work_items")
	staleCount := 0
	for _, wi := range workItems {
		if wi.State == "resolved" || wi.State == "closed" {
			continue
		}
		if staleCount >= 2 {
			break
		}
		titleClean, _ := lifealchemy.ScrubPermanent(wi.Title, 90)
		if titleClean == "" {
			continue
		}
		ageDays := int(now.Sub(wi.UpdatedAt.Time).Hours() / 24)
		why := fmt.Sprintf("Work Item has remained in %s state.", wi.State)
		if ageDays >= 2 {
			why = fmt.Sprintf("Open for %d days without closing the loop; promoting to a locked Goal keeps momentum.", ageDays)
		}
		candidates = append(candidates, candidateIdea{
			SourceKey:          "work_item:" + wi.ID,
			OriginKind:         "unmet_promise",
			Title:              truncateRunes("Close loop on: "+titleClean, 140),
			Summary:            truncateRunes("Turn this open work item into a scoped Goal with explicit checkpoints and an Another Me check-in cadence.", 600),
			WhyNow:             why,
			SuggestedFirstStep: "Confirm the definition of done and assign the next concrete step to Another Me.",
			Evidence: []EvidenceItem{{
				Label: titleClean,
				Kind:  "work_item",
				Ref:   wi.ID,
				Date:  wi.UpdatedAt.Time.UTC().Format(dateLayout),
			}},
			Tags:       []string{"follow-up", "work-item"},
			Confidence: 88,
		})
		staleCount++
	}

	// 2. Recent Pocket Notes (quick thoughts worth fermenting into action).
	startDate := now.AddDate(0, 0, -14)
	endDate := now.AddDate(0, 0, 1)
	notes, err := s.queries.ListPocketNotesInDateRange(ctx, store.ListPocketNotesInDateRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartDate:    toPGDate(startDate),
		EndDate:      toPGDate(endDate),
		LimitRows:    10,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	scanned = append(scanned, "pocket_notes")
	noteSparks := 0
	for _, note := range notes {
		if noteSparks >= 2 {
			break
		}
		line := extractFirstMeaningfulLine(note.Body)
		cleanLine, _ := lifealchemy.ScrubPermanent(line, 110)
		if utf8.RuneCountInString(cleanLine) < 8 {
			continue
		}
		noteDate := note.NoteDate.Time.Format(dateLayout)
		candidates = append(candidates, candidateIdea{
			SourceKey:          "pocket_note:" + noteDate + ":" + shortHash(cleanLine),
			OriginKind:         "pocket_note",
			Title:              truncateRunes("Develop note: "+cleanLine, 140),
			Summary:            truncateRunes("Captured in your Pocket Notes on "+noteDate+". Ready to expand into a structured brief or quick local research run.", 600),
			WhyNow:             "Recent Pocket Note scratchpad entry not yet turned into a Goal or Work Item.",
			SuggestedFirstStep: "Ask Another Me to gather related Personal Wiki pages and propose a 3-step plan.",
			Evidence: []EvidenceItem{{
				Label: "Pocket Note · " + noteDate,
				Kind:  "pocket_note",
				Ref:   "pocket:" + noteDate,
				Date:  noteDate,
			}},
			Tags:       []string{"pocket-note", "capture"},
			Confidence: 82,
		})
		noteSparks++
	}

	// 3. Finalized Meetings (actionable follow-ups from real recordings).
	meetings, err := s.queries.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(now.AddDate(0, 0, -21)),
		EndAt:        toPGTimestamptz(now.Add(time.Hour)),
		LimitRows:    6,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	scanned = append(scanned, "meetings")
	if len(meetings) > 0 {
		m := meetings[0]
		mTitle, _ := lifealchemy.ScrubPermanent(m.Title, 90)
		if mTitle == "" {
			mTitle = "Recent recorded session"
		}
		mDate := m.CreatedAt.Time.UTC().Format(dateLayout)
		candidates = append(candidates, candidateIdea{
			SourceKey:          "meeting:" + m.ID,
			OriginKind:         "meeting",
			Title:              truncateRunes("Follow through after: "+mTitle, 140),
			Summary:            "Convert the open decisions from this finalized meeting transcript into host-verified checkpoints so commitments do not decay.",
			WhyNow:             fmt.Sprintf("Finalized meeting from %s detected in your local Library.", mDate),
			SuggestedFirstStep: "Extract the top 3 commitments from the meeting transcript and verify each with evidence.",
			Evidence: []EvidenceItem{{
				Label: mTitle,
				Kind:  "meeting",
				Ref:   m.ID,
				Date:  mDate,
			}},
			Tags:       []string{"meeting", "commitments"},
			Confidence: 84,
		})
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
	for _, u := range undercurrents {
		if u.Status == "dismissed" || u.Status == "muted" {
			continue
		}
		uTitle, _ := lifealchemy.ScrubPermanent(u.Title, 110)
		uHyp, _ := lifealchemy.ScrubPermanent(u.Hypothesis, 400)
		if uTitle == "" {
			continue
		}
		candidates = append(candidates, candidateIdea{
			SourceKey:          "undercurrent:" + u.PatternKey,
			OriginKind:         "undercurrent",
			Title:              uTitle,
			Summary:            uHyp,
			WhyNow:             fmt.Sprintf("Observed across %d/%d active days in Life Alchemy.", u.EvidenceDays, u.RequiredDays),
			SuggestedFirstStep: "Promote to a quiet weekly Goal with zero-anxiety boundaries.",
			Evidence: []EvidenceItem{{
				Label: fmt.Sprintf("Undercurrent · %s", u.PatternKey),
				Kind:  "undercurrent",
				Ref:   u.ID,
				Date:  u.UpdatedAt.Time.UTC().Format(dateLayout),
			}},
			Tags:       []string{"rhythm", "undercurrent"},
			Confidence: 86,
		})
		break
	}

	// 5. Personal Memory / Wiki entries (cross-time knowledge collision).
	if s.memory != nil {
		scanned = append(scanned, "personal_wiki")
		limit := 12
		page, memErr := s.memory.ListPersonalMemoryEntries(ctx, tenantID, ownerActorID, nil, nil, &limit)
		if memErr == nil && len(page.Items) > 0 {
			entry := page.Items[0]
			cleanTitle, _ := lifealchemy.ScrubPermanent(entry.Title, 90)
			cleanPreview, _ := lifealchemy.ScrubPermanent(entry.Summary, 320)
			entryDate := entry.UpdatedAt.UTC().Format(dateLayout)
			if entry.Date != nil {
				entryDate = entry.Date.Time.Format(dateLayout)
			}
			if cleanTitle != "" {
				candidates = append(candidates, candidateIdea{
					SourceKey:          "memory:" + entry.Id,
					OriginKind:         "wiki_collision",
					Title:              truncateRunes("Synthesize Wiki thread: "+cleanTitle, 140),
					Summary:            firstNonEmpty(cleanPreview, "Your local Personal Wiki captured recurring notes on this topic. Turn it into a living local brief."),
					WhyNow:             "High-signal local memory entry ready to connect with active goals.",
					SuggestedFirstStep: "Ask Another Me to cross-link related Wiki entities and draft an actionable brief.",
					Evidence: []EvidenceItem{{
						Label: cleanTitle,
						Kind:  "wiki",
						Ref:   entry.Id,
						Date:  entryDate,
					}},
					Tags:       []string{"wiki", "synthesis"},
					Confidence: 80,
				})
			}
		}
	}

	// 6. Local-First Starter Blueprints (only when fewer than 3 live ideas exist
	//    so brand-new workspaces still show genuinely useful local-first sparks).
	scanned = append(scanned, "local_blueprints")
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
		LimitRows:    MaxIdeasPerOwner,
	})
	if err != nil {
		return DistillIdeasResult{}, err
	}
	knownKeys := make(map[string]struct{}, len(existingRows))
	liveCount := 0
	for _, row := range existingRows {
		if row.SourceKey != "" {
			knownKeys[row.SourceKey] = struct{}{}
		}
		if row.Status == "fresh" || row.Status == "incubating" {
			liveCount++
		}
	}

	if liveCount+len(candidates) < 3 {
		candidates = append(candidates, localFirstStarterBlueprints()...)
	}

	createdCount := 0
	totalRows := len(existingRows)
	for _, cand := range candidates {
		if totalRows >= MaxIdeasPerOwner {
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
		totalRows++
	}

	updatedRows, err := qtx.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxIdeasPerOwner,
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

	var checkpoints []GoalCheckpoint
	if input.Checkpoints != nil && len(*input.Checkpoints) > 0 {
		checkpoints, err = normalizeCheckpointInputs(*input.Checkpoints, now)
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

	goalID := ids.New("goal")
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

// ListGoals lists the owner's Goals filtered by status alongside summary metrics.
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
	return buildGoalListResult(rows, statusFilter), nil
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

	checkpoints, err := normalizeCheckpointInputs(input.Checkpoints, now)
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
		ID:                    ids.New("goal"),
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
		nextCPs, cpErr := normalizeCheckpointInputs(*input.Checkpoints, now)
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
			current.LinkedWorkItemIDs = appendUniqueID(current.LinkedWorkItemIDs, wi, MaxLinkedWorkItems)
		}
	}
	if input.UnlinkWorkItemID != nil {
		wi := strings.TrimSpace(*input.UnlinkWorkItemID)
		if wi != "" {
			current.LinkedWorkItemIDs = removeID(current.LinkedWorkItemIDs, wi)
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
	return goalFromRow(updatedRow), nil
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

// GetMomentsEdition compiles the owner's live editorial edition and proof-of-work stream.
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
	if strings.TrimSpace(input.Day) != "" {
		parsed, err := parseRequiredDate(input.Day)
		if err != nil {
			return MomentsEditionResult{}, err
		}
		refDay = parsed
	}
	refDayStr := refDay.Format(dateLayout)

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
		LimitRows:    MaxIdeasPerOwner,
	})
	if err != nil {
		return MomentsEditionResult{}, err
	}
	workItems, err := s.queries.ListRecentOwnerWorkItemsForPulse(ctx, store.ListRecentOwnerWorkItemsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    24,
	})
	if err != nil {
		return MomentsEditionResult{}, err
	}
	feedbackRows, err := s.queries.ListPersonalMomentFeedbackByOwner(ctx, store.ListPersonalMomentFeedbackByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    120,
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
	meetings, err := s.queries.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(refDay.AddDate(0, 0, -14)),
		EndAt:        toPGTimestamptz(refDay.Add(24 * time.Hour)),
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

	goals := make([]Goal, 0, len(goalRows))
	for _, row := range goalRows {
		goals = append(goals, goalFromRow(row))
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
		if wi.State == "resolved" || wi.State == "closed" {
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

	// Build Top 3 editorial focus priorities.
	focus := buildFocusPriorities(tenantID, goals, workItems, ideas)

	// Assemble Proof-of-Work & reflection moments stream.
	moments := make([]MomentItem, 0, 32)

	// A. Goal verified checkpoints & drifting/waiting goals.
	for _, g := range goals {
		for _, cp := range g.Checkpoints {
			if !cp.Verified {
				continue
			}
			ts := g.UpdatedAt
			if cp.VerifiedAt != nil {
				ts = *cp.VerifiedAt
			}
			key := fmt.Sprintf("goal_cp:%s:%s", g.ID, cp.ID)
			moments = append(moments, MomentItem{
				Key:         key,
				Category:    "goal_proof",
				Kind:        "goal_checkpoint",
				Title:       truncateRunes(fmt.Sprintf("%s · %s", g.Title, cp.Title), 160),
				Summary:     firstNonEmpty(cp.EvidenceNote, fmt.Sprintf("Verified against host contract rev #%d (%d%% goal progress).", g.ContractRevision, g.ProgressPercent)),
				Timestamp:   ts,
				SourceLabel: "Goal Contract",
				SourceRef:   g.ID,
				RoutePath:   fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
				Proof: &MomentProof{
					Label:  fmt.Sprintf("Contract rev #%d", g.ContractRevision),
					Status: "verified",
					Digest: cp.EvidenceDigest,
					Detail: cp.EvidenceNote,
				},
			})
		}
		if g.Status == "active" && (g.Health == "drifting" || g.Health == "waiting_on_you") {
			key := "goal_drift:" + g.ID
			moments = append(moments, MomentItem{
				Key:         key,
				Category:    "needs_you",
				Kind:        "goal_drift",
				Title:       truncateRunes("Check-in needed: "+g.Title, 160),
				Summary:     firstNonEmpty(g.Outcome, "Goal rhythm needs your steer or checkpoint evidence."),
				Timestamp:   g.UpdatedAt,
				SourceLabel: "Goals",
				SourceRef:   g.ID,
				RoutePath:   fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
				Proof: &MomentProof{
					Label:  fmt.Sprintf("%d%% complete", g.ProgressPercent),
					Status: g.Health,
					Detail: fmt.Sprintf("Cadence: %s", g.Cadence),
				},
			})
		}
	}

	// B. Work Items (completed & running agent/human work).
	for i, wi := range workItems {
		if i >= 10 {
			break
		}
		titleClean, _ := lifealchemy.ScrubPermanent(wi.Title, 130)
		descClean, _ := lifealchemy.ScrubPermanent(wi.Description, 240)
		if titleClean == "" {
			continue
		}
		isDone := wi.State == "resolved" || wi.State == "closed"
		kind := "work_running"
		cat := "agent_work"
		proofStatus := wi.State
		if isDone {
			kind = "work_completed"
			proofStatus = "verified"
		} else if wi.State == "waiting" {
			cat = "needs_you"
		}
		key := "work_item:" + wi.ID
		moments = append(moments, MomentItem{
			Key:         key,
			Category:    cat,
			Kind:        kind,
			Title:       titleClean,
			Summary:     firstNonEmpty(descClean, fmt.Sprintf("Work Item currently in %s state (%s priority).", wi.State, wi.Priority)),
			Timestamp:   wi.UpdatedAt.Time.UTC(),
			SourceLabel: "Work Items",
			SourceRef:   wi.ID,
			RoutePath:   fmt.Sprintf("/t/%s/work-items/%s", tenantID, wi.ID),
			Proof: &MomentProof{
				Label:  "Work Item " + shortTail(wi.ID, 8),
				Status: proofStatus,
				Digest: shortHash(wi.ID + ":" + wi.State),
				Detail: fmt.Sprintf("State: %s · Priority: %s", wi.State, wi.Priority),
			},
		})
	}

	// C. Dreaming / Proactive Rules learned recently.
	for i, r := range ruleBook.Rules {
		if i >= 4 {
			break
		}
		key := "proactive_rule:" + r.ID
		moments = append(moments, MomentItem{
			Key:         key,
			Category:    "reflections",
			Kind:        "dreaming_rule",
			Title:       truncateRunes("Rule learned: "+r.Text, 160),
			Summary:     fmt.Sprintf("Guideline v%d · %s rule governing how Another Me filters interruptions.", r.GuidelineVersion, r.Status),
			Timestamp:   r.CreatedAt.UTC(),
			SourceLabel: "Dreaming Rules",
			SourceRef:   r.ID,
			RoutePath:   fmt.Sprintf("/t/%s/settings/general", tenantID),
			Proof: &MomentProof{
				Label:  fmt.Sprintf("Guideline v%d", r.GuidelineVersion),
				Status: r.Status,
				Detail: fmt.Sprintf("Source: %s", r.Source),
			},
		})
	}

	// D. Fresh Ideas sparked locally.
	ideaLimit := 0
	for _, idea := range ideas {
		if idea.Status != "fresh" || ideaLimit >= 3 {
			continue
		}
		key := "idea:" + idea.ID
		moments = append(moments, MomentItem{
			Key:         key,
			Category:    "reflections",
			Kind:        "idea_spark",
			Title:       truncateRunes("Spark surfaced: "+idea.Title, 160),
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

	// E. Meetings & Pocket Notes reflections.
	for i, m := range meetings {
		if i >= 2 {
			break
		}
		mTitle, _ := lifealchemy.ScrubPermanent(m.Title, 120)
		if mTitle == "" {
			mTitle = "Finalized local meeting"
		}
		moments = append(moments, MomentItem{
			Key:         "meeting:" + m.ID,
			Category:    "agent_work",
			Kind:        "meeting_digest",
			Title:       mTitle,
			Summary:     "Meeting audio transcribed and archived locally in your Library.",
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
		line := extractFirstMeaningfulLine(n.Body)
		cleanLine, _ := lifealchemy.ScrubPermanent(line, 140)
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

	// F. Life Alchemy undercurrents.
	for i, u := range undercurrents {
		if i >= 1 || u.Status == "dismissed" || u.Status == "muted" {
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

	// Attach persisted feedback & filter by requested category.
	filtered := make([]MomentItem, 0, len(moments))
	for _, item := range moments {
		if fb, ok := feedbackByKey[item.Key]; ok {
			item.FeedbackAction = fb.Action
			item.FeedbackRuleID = fb.AppliedRuleID
		}
		if category != "all" && item.Category != category {
			continue
		}
		filtered = append(filtered, item)
	}
	sort.SliceStable(filtered, func(i, j int) bool {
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
	}, nil
}

// RecordMomentFeedback stores the user's preference on a Moment card and closes
// the loop directly with real Proactive Rules (Dreaming) or Pocket Notes.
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

	var appliedRuleID string
	var appliedRuleText string
	var savedToPocketNote bool

	if s.proactive != nil && (action == "tell_sooner" || action == "follow_up_later" || action == "stay_silent") {
		ruleText := buildRuleTextFromFeedback(subject, action)
		createdRule, ruleErr := s.proactive.AddHumanRule(ctx, proactive.Owner{
			TenantID: tenantID,
			ActorID:  ownerActorID,
		}, ruleText, "tuned from Moments feedback: "+action)
		if ruleErr != nil {
			if s.logger != nil {
				s.logger.Warn("moments feedback rule write skipped", "error", ruleErr)
			}
		} else {
			appliedRuleID = createdRule.ID
			appliedRuleText = createdRule.Text
		}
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

	row, err := s.queries.UpsertPersonalMomentFeedback(ctx, store.UpsertPersonalMomentFeedbackParams{
		TenantID:      tenantID,
		OwnerActorID:  ownerActorID,
		MomentKey:     momentKey,
		Action:        action,
		Note:          note,
		AppliedRuleID: appliedRuleID,
		NowAt:         toPGTimestamptz(now),
	})
	if err != nil {
		return RecordMomentFeedbackResult{}, err
	}

	return RecordMomentFeedbackResult{
		MomentKey:         row.MomentKey,
		Action:            row.Action,
		AppliedRuleID:     row.AppliedRuleID,
		AppliedRuleText:   appliedRuleText,
		SavedToPocketNote: savedToPocketNote,
		UpdatedAt:         row.UpdatedAt.Time.UTC(),
	}, nil
}

// --- Helpers ---

func localFirstStarterBlueprints() []candidateIdea {
	return []candidateIdea{
		{
			SourceKey:          "blueprint:weekly_wiki_synthesis",
			OriginKind:         "wiki_collision",
			Title:              "Weekly Local Wiki & Meeting Synthesis",
			Summary:            "Use idle local GPU cycles every Sunday night to cross-link your Personal Wiki notes, meetings, and Pocket Notes into one zero-token-cost Monday brief.",
			WhyNow:             "Runs 100% locally via PolyStrata ModelQueue when your machine is quiet — zero cloud token spend and private by default.",
			SuggestedFirstStep: "Promote to a locked Goal and verify your first Sunday night brief in Library.",
			Evidence: []EvidenceItem{
				{Label: "Personal Wiki & Nightly Refresh", Kind: "wiki", Ref: "library/wiki"},
				{Label: "Local ModelQueue Idle Scheduling", Kind: "local_pattern", Ref: "settings/models"},
			},
			Tags:       []string{"local-first", "wiki", "weekly"},
			Confidence: 92,
		},
		{
			SourceKey:          "blueprint:zero_drop_followups",
			OriginKind:         "unmet_promise",
			Title:              "Zero-Drop Follow-Up Radar",
			Summary:            "Track outgoing commitments across Work Items, meetings, and connected mail, surfacing quiet reminders before anything goes cold for 48 hours.",
			WhyNow:             "Combines Proactive Rules with host-verified checkpoints so follow-ups are drafted locally and only sent after your approval.",
			SuggestedFirstStep: "Create one boundary-locked Goal with write policy 'Draft only; never send without approval'.",
			Evidence: []EvidenceItem{
				{Label: "Proactive Another Me & Dreaming Rules", Kind: "local_pattern", Ref: "proactive/rules"},
			},
			Tags:       []string{"proactive", "follow-up", "approval"},
			Confidence: 89,
		},
		{
			SourceKey:          "blueprint:deep_work_rhythm",
			OriginKind:         "local_pattern",
			Title:              "Protected Deep-Work & Quiet Hours Guard",
			Summary:            "Pair Ambient Sentinel with quiet-hours rules so routine updates wait for your Midday or Evening Moments edition instead of breaking focus.",
			WhyNow:             "Turns passive notifications into two calm daily editorial check-ins you can read or listen to via Bot FM.",
			SuggestedFirstStep: "Set quiet hours on a Goal boundary and tune two Moments cards with 'Follow up later'.",
			Evidence: []EvidenceItem{
				{Label: "Ambient Sentinel & Quiet Hours", Kind: "local_pattern", Ref: "settings/ambient-recall"},
			},
			Tags:       []string{"focus", "quiet-hours", "bot-fm"},
			Confidence: 85,
		},
	}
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

func buildGoalListResult(rows []store.PersonalGoal, statusFilter string) GoalListResult {
	summary := GoalSummary{}
	filtered := make([]Goal, 0, len(rows))
	for _, row := range rows {
		g := goalFromRow(row)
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

func normalizeCheckpointInputs(inputs []GoalCheckpointInput, now time.Time) ([]GoalCheckpoint, error) {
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
			cp.EvidenceDigest = computeEvidenceDigest("draft", cp.ID, cp.Title, cp.EvidenceNote, cp.WorkItemID)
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

func buildFocusPriorities(tenantID string, goals []Goal, workItems []store.ListRecentOwnerWorkItemsForPulseRow, ideas []Idea) []FocusPriority {
	out := make([]FocusPriority, 0, 3)
	// 1. Prioritize active goals (drifting/waiting first).
	sortedGoals := make([]Goal, 0, len(goals))
	for _, g := range goals {
		if g.Status == "active" {
			sortedGoals = append(sortedGoals, g)
		}
	}
	sort.SliceStable(sortedGoals, func(i, j int) bool {
		return goalUrgencyScore(sortedGoals[i]) > goalUrgencyScore(sortedGoals[j])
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
	// 2. Open work item if room remains.
	for _, wi := range workItems {
		if len(out) >= 3 {
			break
		}
		if wi.State == "resolved" || wi.State == "closed" {
			continue
		}
		cleanTitle, _ := lifealchemy.ScrubPermanent(wi.Title, 140)
		if cleanTitle == "" {
			continue
		}
		out = append(out, FocusPriority{
			Rank:        len(out) + 1,
			Kind:        "work_item",
			Title:       cleanTitle,
			Subtitle:    fmt.Sprintf("Work Item · %s priority", wi.Priority),
			StatusLabel: wi.State,
			RoutePath:   fmt.Sprintf("/t/%s/work-items/%s", tenantID, wi.ID),
		})
		break
	}
	// 3. Top fresh idea spark if room remains.
	for _, idea := range ideas {
		if len(out) >= 3 {
			break
		}
		if idea.Status != "fresh" {
			continue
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

func shortTail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

func extractFirstMeaningfulLine(body string) string {
	for _, raw := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(strings.TrimLeft(raw, "-*#• "))
		if utf8.RuneCountInString(trimmed) >= 6 {
			return trimmed
		}
	}
	return strings.TrimSpace(body)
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
