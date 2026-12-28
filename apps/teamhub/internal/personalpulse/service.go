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
	"sync"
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

type editionLockEntry struct {
	mu   sync.Mutex
	refs int
}

// Service owns personal Ideas, Host-Verified Goals, and the Moments editorial
// edition backed by TeamHub Postgres, Proactive Rules, Pocket Notes, and Wiki.
type Service struct {
	pool            *pgxpool.Pool
	queries         *store.Queries
	proactive       ProactiveBridge
	memory          MemoryReader
	workItems       WorkItemCreator
	actionHomeMutes ActionHomeMuteReader
	enqueuer        SynthesisEnqueuer
	synthesizer     Synthesizer
	logger          *slog.Logger
	nowFn           func() time.Time
	editionLocksMu  sync.Mutex
	editionLocks    map[string]*editionLockEntry

	synthesisScheduleMu    sync.Mutex
	synthesisSweepSem      chan struct{}
	synthesisCursor        *synthesisCursor
	lastSynthesisSweepStat synthesisSweepStats
	synthesisPageSize      int
	synthesisEnqueueBudget int
	synthesisMaxScanRows   int
}

// NewService creates a Personal Pulse domain service.
func NewService(pool *pgxpool.Pool, proactiveBridge ProactiveBridge, memory MemoryReader, workItems WorkItemCreator, logger *slog.Logger) *Service {
	var q *store.Queries
	if pool != nil {
		q = store.New(pool)
	}
	return &Service{
		pool:              pool,
		queries:           q,
		proactive:         proactiveBridge,
		memory:            memory,
		workItems:         workItems,
		logger:            logger,
		nowFn:             func() time.Time { return time.Now().UTC() },
		editionLocks:      make(map[string]*editionLockEntry),
		synthesisSweepSem: make(chan struct{}, 1),
	}
}

func (s *Service) synthesisLogger() *slog.Logger {
	return s.logger
}

func editionLockKey(tenantID, ownerActorID, editionDay, locale string) string {
	return tenantID + "|" + ownerActorID + "|" + editionDay + "|" + locale
}

func (s *Service) lockEdition(key string) func() {
	s.editionLocksMu.Lock()
	if s.editionLocks == nil {
		s.editionLocks = make(map[string]*editionLockEntry)
	}
	entry, ok := s.editionLocks[key]
	if !ok {
		entry = &editionLockEntry{}
		s.editionLocks[key] = entry
	}
	entry.refs++
	s.editionLocksMu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		s.editionLocksMu.Lock()
		entry.refs--
		if entry.refs == 0 && s.editionLocks[key] == entry {
			delete(s.editionLocks, key)
		}
		s.editionLocksMu.Unlock()
	}
}

// SetSynthesizer attaches an optional LLM synthesizer used to refine Ideas,
// Moments editorial digests, and Goal recommendations in the user's locale.
func (s *Service) SetSynthesizer(synth Synthesizer) {
	s.synthesizer = synth
}

// SetActionHomeMuteReader wires Action Home mute preferences so muted
// categories stay silently suppressed in Personal Pulse as well.
func (s *Service) SetActionHomeMuteReader(reader ActionHomeMuteReader) {
	s.actionHomeMutes = reader
}

// SetSynthesisEnqueuer attaches an async job enqueuer (backed by River in
// production) for nightly, incremental, and manual-refresh synthesis.
func (s *Service) SetSynthesisEnqueuer(enqueuer SynthesisEnqueuer) {
	s.enqueuer = enqueuer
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

	sugCat := strings.TrimSpace(input.SuggestionCategory)
	if sugCat == "" {
		sugCat = "manual"
	}
	if !validSuggestionCategory(sugCat) {
		return Idea{}, fmt.Errorf("%w: invalid suggestion_category", ErrInvalidInput)
	}
	runPrompt, _ := lifealchemy.ScrubPermanent(input.RunPrompt, 1200)
	topicSig := computeSemanticTopicSignature(title, nil, nil)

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
		Locale:             DetectContentLocale(title, summary, whyNow, firstStep).String(),
		SuggestionCategory: sugCat,
		RunPrompt:          runPrompt,
		TopicSignature:     topicSig,
	})
	if err != nil {
		return Idea{}, err
	}
	return ideaFromRow(row), nil
}

type candidateIdea struct {
	SourceKey          string         `json:"source_key"`
	OriginKind         string         `json:"origin_kind"`
	Title              string         `json:"title"`
	Summary            string         `json:"summary"`
	WhyNow             string         `json:"why_now"`
	SuggestedFirstStep string         `json:"suggested_first_step"`
	Evidence           []EvidenceItem `json:"evidence"`
	Tags               []string       `json:"tags"`
	Confidence         int            `json:"confidence"`
	SuggestionCategory string         `json:"suggestion_category,omitempty"`
	RunPrompt          string         `json:"run_prompt,omitempty"`
	TopicSignature     string         `json:"topic_signature,omitempty"`
	EntityAnchors      []string       `json:"entity_anchors,omitempty"`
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
	prevStatus := current.Status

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
	if input.SuggestionCategory != nil {
		cat := strings.TrimSpace(*input.SuggestionCategory)
		if !validSuggestionCategory(cat) {
			return Idea{}, fmt.Errorf("%w: invalid suggestion_category", ErrInvalidInput)
		}
		current.SuggestionCategory = cat
	}
	if input.RunPrompt != nil {
		current.RunPrompt, _ = lifealchemy.ScrubPermanent(*input.RunPrompt, 1200)
	}
	if current.SuggestionCategory == "" {
		current.SuggestionCategory = "manual"
	}
	if current.TopicSignature == "" {
		current.TopicSignature = computeSemanticTopicSignature(current.Title, nil, nil)
	}

	tagsJSON, err := json.Marshal(current.Tags)
	if err != nil {
		return Idea{}, err
	}
	var promotedGoal pgtype.Text
	if current.PromotedGoalID != "" {
		promotedGoal = pgtype.Text{String: current.PromotedGoalID, Valid: true}
	}
	now := s.nowUTC()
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
		SuggestionCategory: current.SuggestionCategory,
		RunPrompt:          current.RunPrompt,
		TopicSignature:     current.TopicSignature,
		NowAt:              toPGTimestamptz(now),
	})
	if err != nil {
		return Idea{}, err
	}

	// Negative feedback loop: dismissing an Idea records a 30-day topic+entity
	// cooldown in personal_pulse_suppressions; restoring removes it.
	if current.Status == "dismissed" && prevStatus != "dismissed" {
		anchors := make([]string, 0, len(current.Evidence))
		for _, ev := range current.Evidence {
			if ev.Ref != "" {
				anchors = appendUniqueString(anchors, ev.Kind+":"+ev.Ref, 12)
			}
		}
		anchorsJSON, mErr := json.Marshal(anchors)
		if mErr != nil {
			return Idea{}, mErr
		}
		if _, supErr := s.queries.UpsertPersonalPulseSuppression(ctx, store.UpsertPersonalPulseSuppressionParams{
			ID:              ids.New("psup"),
			TenantID:        tenantID,
			OwnerActorID:    ownerActorID,
			TopicKey:        current.TopicSignature,
			EntityAnchors:   anchorsJSON,
			Reason:          "dismissed",
			ExposureCount:   0,
			SuppressedUntil: toPGTimestamptz(now.AddDate(0, 0, SuppressionCooldownDays)),
			NowAt:           toPGTimestamptz(now),
		}); supErr != nil {
			if s.logger != nil {
				s.logger.Warn("personal pulse failed to persist idea dismiss suppression",
					"tenant_id", tenantID,
					"owner_actor_id", ownerActorID,
					"idea_id", ideaID,
					"topic_key", current.TopicSignature,
					"error", supErr,
				)
			}
			return Idea{}, supErr
		}
	} else if prevStatus == "dismissed" && current.Status != "dismissed" && current.TopicSignature != "" {
		if delErr := s.queries.DeletePersonalPulseSuppressionByTopic(ctx, store.DeletePersonalPulseSuppressionByTopicParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			TopicKey:     current.TopicSignature,
		}); delErr != nil {
			if s.logger != nil {
				s.logger.Warn("personal pulse failed to clear idea dismiss suppression on restore",
					"tenant_id", tenantID,
					"owner_actor_id", ownerActorID,
					"idea_id", ideaID,
					"topic_key", current.TopicSignature,
					"error", delErr,
				)
			}
			return Idea{}, delErr
		}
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

	locale := ResolveLocale(input.Locale, input.AcceptLanguage, idea.Title, idea.Summary, idea.WhyNow)
	c := pulseCopy(locale)

	goalID := ids.New("goal")
	var checkpoints []GoalCheckpoint
	if input.Checkpoints != nil && len(*input.Checkpoints) > 0 {
		checkpoints, err = normalizeCheckpointInputs(goalID, *input.Checkpoints, now)
		if err != nil {
			return PromoteIdeaResult{}, err
		}
	} else {
		firstStep := firstNonEmpty(idea.SuggestedFirstStep, c.goalDefaultFirstStep)
		checkpoints = []GoalCheckpoint{
			{
				ID:    ids.New("cp"),
				Title: truncateRunes(firstStep, 180),
				Kind:  "work_item",
			},
			{
				ID:    ids.New("cp"),
				Title: c.goalDefaultFinalCheckpoint,
				Kind:  "local_evidence",
			},
		}
	}

	boundaries := GoalBoundaries{
		WritePolicy: c.goalDefaultWritePolicy,
		QuietHours:  c.goalDefaultQuietHours,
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
	sugCat := idea.SuggestionCategory
	if sugCat == "" {
		sugCat = "manual"
	}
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
		SuggestionCategory: sugCat,
		RunPrompt:          idea.RunPrompt,
		TopicSignature:     idea.TopicSignature,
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

// ListGoals lists the owner's Goals filtered by status alongside summary metrics,
// live hydrated LinkedWorkItems / derived Health / localized next steps, and
// workspace-grounded Goal recommendations.
func (s *Service) ListGoals(ctx context.Context, tenantID, ownerActorID string, input ListGoalsInput) (GoalListResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return GoalListResult{}, err
	}
	statusFilter := strings.TrimSpace(input.StatusFilter)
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
	samples := make([]string, 0, len(rows))
	for _, row := range rows {
		g := goalFromRow(row)
		goals = append(goals, g)
		samples = append(samples, g.Title, g.Outcome)
	}
	accountLang := ""
	if profileRow, pErr := s.queries.GetOwnerPulseMemoryProfile(ctx, store.GetOwnerPulseMemoryProfileParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); pErr == nil {
		accountLang = strings.TrimSpace(profileRow.GenerationLanguage)
	}
	locale := ResolveLocaleWithAccount(input.Locale, accountLang, input.AcceptLanguage, samples...)
	hydrated, err := s.hydrateGoals(ctx, s.queries, tenantID, goals, now, locale)
	if err != nil {
		return GoalListResult{}, err
	}

	// Overlay cached LLM coaching nudges (active_goal_nudges) and goal
	// recommendations from latest persisted edition when available.
	var cachedRecs []GoalRecommendation
	cachedMode := ""
	if latestEd, edErr := s.queries.GetLatestPersonalPulseEditionForOwner(ctx, store.GetLatestPersonalPulseEditionForOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); edErr == nil && NormalizeLocale(latestEd.Locale) == locale {
		var nudges map[string]string
		if json.Unmarshal(latestEd.ActiveGoalNudgesJson, &nudges) == nil && len(nudges) > 0 {
			for i := range hydrated {
				if nudge := strings.TrimSpace(nudges[hydrated[i].ID]); nudge != "" {
					hydrated[i].NextStepNudge = nudge
				}
			}
		}
		if !input.Refresh && len(latestEd.GoalRecommendationsJson) > 2 {
			if json.Unmarshal(latestEd.GoalRecommendationsJson, &cachedRecs) == nil && len(cachedRecs) > 0 {
				if latestEd.GenerationSource == GenerationSourceLLM {
					cachedMode = SynthesisModeLLM
				} else {
					cachedMode = SynthesisModeDeterministic
				}
			}
		}
	}
	for i := range hydrated {
		if hydrated[i].NextStepNudge == "" && hydrated[i].RecommendedNextStep != "" {
			hydrated[i].NextStepNudge = hydrated[i].RecommendedNextStep
		}
	}

	res := buildGoalListResultFromGoals(hydrated, statusFilter)
	if len(cachedRecs) > 0 {
		res.Recommendations = cachedRecs
		res.SynthesisMode = cachedMode
	} else {
		recs, mode := s.buildGoalRecommendations(ctx, tenantID, ownerActorID, hydrated, locale, input.Refresh, now)
		res.Recommendations = recs
		res.SynthesisMode = mode
	}
	res.Locale = locale.String()
	return res, nil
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

	// Recompute persisted health when active so DB state stays consistent immediately.
	if current.Status == "active" && input.Health == nil {
		if preHydrated, hErr := s.hydrateGoals(ctx, qtx, tenantID, []Goal{current}, now, LocaleEn); hErr == nil && len(preHydrated) > 0 {
			current.Health = preHydrated[0].Health
		}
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
	locale := DetectContentLocale(current.Title, current.Outcome)
	hydrated, hydrateErr := s.hydrateGoals(ctx, s.queries, tenantID, []Goal{goalFromRow(updatedRow)}, now, locale)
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

	spawnLocale := ResolveLocale(input.Locale, input.AcceptLanguage, goal.Title, goal.Outcome, title, input.Description)
	createdWI, err := s.workItems.CreateForHumanTx(ctx, tx, accountID, tenantID, workitem.CreateInput{
		Kind:             "issue",
		Title:            title,
		Description:      cleanGoalDescriptionForSpawn(goal, input.Description, spawnLocale),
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
	hydrated, hydrateErr := s.hydrateGoals(ctx, s.queries, tenantID, []Goal{goalFromRow(updatedRow)}, now, spawnLocale)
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
		hydrated, err := s.hydrateGoals(ctx, s.queries, tenantID, tenantGoals, now, LocaleEn)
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
// applying timezone-aware day boundaries, locale resolution, multi-source signal
// ingestion (Goals, Work Items, Ideas, Meetings, Pocket Notes, Wiki Proposals,
// Automation Runs, Conversations, and mature Undercurrents), cross-entity
// deduplication, read watermark tracking, snooze/mute suppression, priority
// ranking, and locale-aware cached editorial synthesis.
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
	tzOffsetMin := 0
	if input.TZOffsetMinutes != nil {
		tzOffsetMin = clamp(*input.TZOffsetMinutes, -720, 840)
	}
	tzOffset := time.Duration(tzOffsetMin) * time.Minute
	localNow := now.Add(tzOffset)
	localTodayStr := localNow.Format(dateLayout)

	refDay := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), 0, 0, 0, 0, time.UTC)
	hasExplicitPastDay := false
	if strings.TrimSpace(input.Day) != "" {
		parsed, err := parseRequiredDate(input.Day)
		if err != nil {
			return MomentsEditionResult{}, err
		}
		refDay = parsed
		if parsed.Format(dateLayout) < localTodayStr {
			hasExplicitPastDay = true
		}
	}
	refDayStr := refDay.Format(dateLayout)
	refDayEndUTC := time.Date(refDay.Year(), refDay.Month(), refDay.Day(), 0, 0, 0, 0, time.UTC).Add(24 * time.Hour).Add(-tzOffset)
	_ = hasExplicitPastDay

	var lastSeenAt *time.Time
	var pulseState store.PersonalPulseState
	if stateRow, stateErr := s.queries.GetPersonalPulseState(ctx, store.GetPersonalPulseStateParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); stateErr == nil {
		pulseState = stateRow
		if stateRow.LastMomentsSeenAt.Valid {
			ts := stateRow.LastMomentsSeenAt.Time.UTC()
			lastSeenAt = &ts
		}
	}

	// Resolve owner's authoritative locale early using accounts.generation_language
	// so cache-first reads hit personal_pulse_editions in <10ms without heavy scans.
	accountLang := ""
	if profileRow, pErr := s.queries.GetOwnerPulseMemoryProfile(ctx, store.GetOwnerPulseMemoryProfileParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); pErr == nil {
		accountLang = strings.TrimSpace(profileRow.GenerationLanguage)
	}
	fastLocale := ResolveLocaleWithAccount(input.Locale, accountLang, input.AcceptLanguage)

	// Fast cache-first read path from public.personal_pulse_editions (<10ms, zero LLM wait).
	cachedRow, cacheErr := s.queries.GetPersonalPulseEdition(ctx, store.GetPersonalPulseEditionParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		EditionDay:   toPGDate(refDay),
		Locale:       fastLocale.String(),
	})
	hasCached := cacheErr == nil

	// Manual refresh=true enqueues high-priority async synthesis when River is wired.
	var generating bool
	if hasCached {
		genAt := cachedRow.GeneratedAt.Time.UTC()
		generating = isSynthesisGenerating(pulseState.SynthesisRequestedAt, &genAt, now)
	} else {
		generating = isSynthesisGenerating(pulseState.SynthesisRequestedAt, nil, now)
	}

	// Warm cache hit: serve persisted edition immediately (<10ms) and enqueue
	// high-priority async refresh if requested while keeping generating honest.
	if hasCached && (!input.Refresh || s.enqueuer != nil) {
		if input.Refresh && s.enqueuer != nil {
			if enqErr := s.enqueueOwnerSynthesis(ctx, SynthesisJobRequest{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
				EditionDay:   refDayStr,
				Locale:       fastLocale.String(),
				Force:        true,
				Reason:       "manual_refresh",
				HighPriority: true,
			}, now); enqErr == nil {
				generating = true
			} else {
				generating = false
			}
		}
		return s.projectPersistedEdition(ctx, tenantID, ownerActorID, cachedRow, category, input.IncludeHidden, lastSeenAt, generating, now)
	}

	// Cold cache miss (or synchronous refresh when no async queue is wired):
	// assemble Layer 1-3 fallback immediately.
	fabric, err := s.loadContextFabric(ctx, tenantID, ownerActorID, input.Locale, input.AcceptLanguage, refDay, refDayEndUTC, now)
	if err != nil {
		return MomentsEditionResult{}, err
	}
	slot := editionSlotForTime(localNow)
	fallbackBundle, overflow, clusters := s.buildFallbackEditionBundle(fabric, refDayStr, refDayEndUTC, slot, now)

	bundle := fallbackBundle
	if s.enqueuer != nil {
		// Frozen immediate async contract: when an async queue is configured,
		// BOTH normal cold-start AND refresh=true return the instant fallback
		// immediately with generating=true (if enqueue succeeds) without holding
		// the HTTP request open for synchronous LLM inference.
		if pErr := s.persistEditionBundle(ctx, tenantID, ownerActorID, refDay, bundle, now); pErr != nil && s.logger != nil {
			s.logger.Warn("personal pulse failed to seed cold fallback edition cache",
				"tenant_id", tenantID,
				"owner_actor_id", ownerActorID,
				"edition_day", refDayStr,
				"locale", fabric.Locale.String(),
				"error", pErr,
			)
		}
		reason := "cold_start_upgrade"
		if input.Refresh {
			reason = "manual_refresh"
		}
		if enqErr := s.enqueueOwnerSynthesis(ctx, SynthesisJobRequest{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			EditionDay:   refDayStr,
			Locale:       fabric.Locale.String(),
			Force:        input.Refresh,
			Reason:       reason,
			HighPriority: input.Refresh,
		}, now); enqErr == nil {
			generating = true
		} else {
			generating = false
		}
	} else if s.synthesizer != nil {
		// Synchronous synthesis fallback only when no async queue is wired.
		bundle = synthesizeFullEditionWithLLM(ctx, s.synthesizer, s.logger, fabric, clusters, fallbackBundle, false)
		overflow = bundle.OverflowMoments
		if pErr := s.persistEditionBundle(ctx, tenantID, ownerActorID, refDay, bundle, now); pErr != nil && s.logger != nil {
			s.logger.Warn("personal pulse failed to persist synchronous edition",
				"tenant_id", tenantID,
				"owner_actor_id", ownerActorID,
				"edition_day", refDayStr,
				"locale", fabric.Locale.String(),
				"error", pErr,
			)
		}
	} else {
		if pErr := s.persistEditionBundle(ctx, tenantID, ownerActorID, refDay, bundle, now); pErr != nil && s.logger != nil {
			s.logger.Warn("personal pulse failed to persist fallback edition",
				"tenant_id", tenantID,
				"owner_actor_id", ownerActorID,
				"edition_day", refDayStr,
				"locale", fabric.Locale.String(),
				"error", pErr,
			)
		}
	}

	s.recordEditionTopicExposures(ctx, tenantID, ownerActorID, bundle.CuratedCards, now)

	metrics := computeMomentsMetrics(fabric, now)
	focus := buildFocusPrioritiesLocalized(tenantID, fabric.Goals, fabric.WorkItems, fabric.Ideas, now, fabric.Locale)
	dreamingRules := extractDreamingRuleViews(fabric.RuleBook)
	curated, hiddenCount, newCount := applyLiveMomentOverlays(bundle.CuratedCards, fabric.FeedbackByKey, category, input.IncludeHidden, lastSeenAt, now)
	overflowOut, hiddenOverflow, _ := applyLiveMomentOverlays(overflow, fabric.FeedbackByKey, category, input.IncludeHidden, lastSeenAt, now)
	hiddenCount += hiddenOverflow

	synthMode := SynthesisModeDeterministic
	if bundle.GenerationSource == GenerationSourceLLM {
		synthMode = SynthesisModeLLM
	}

	return MomentsEditionResult{
		EditionSlot:      bundle.EditionSlot,
		ReferenceDay:     refDayStr,
		GeneratedAt:      bundle.GeneratedAt,
		Headline:         bundle.Headline,
		SummaryNarration: bundle.SummaryNarration,
		Metrics:          metrics,
		FocusPriorities:  focus,
		Moments:          curated,
		OverflowMoments:  overflowOut,
		CuratedCount:     len(curated),
		DreamingRules:    dreamingRules,
		LastSeenAt:       lastSeenAt,
		HiddenCount:      hiddenCount,
		NewCount:         newCount,
		CluesCount:       len(fabric.RuleBook.Clues),
		Locale:           fabric.Locale.String(),
		SynthesisMode:    synthMode,
		GenerationSource: bundle.GenerationSource,
		Generating:       generating,
		ModelName:        bundle.ModelName,
		Highlights:       bundle.Highlights,
	}, nil
}

func (s *Service) projectPersistedEdition(
	ctx context.Context,
	tenantID, ownerActorID string,
	row store.PersonalPulseEdition,
	category string,
	includeHidden bool,
	lastSeenAt *time.Time,
	generating bool,
	now time.Time,
) (MomentsEditionResult, error) {
	var cards []MomentItem
	if err := json.Unmarshal(row.CardsJson, &cards); err != nil && s.logger != nil {
		s.logger.Warn("personal pulse failed to decode cached cards_json",
			"tenant_id", tenantID,
			"owner_actor_id", ownerActorID,
			"error", err,
		)
	}
	var overflowCards []MomentItem
	if len(row.OverflowCardsJson) > 0 {
		if err := json.Unmarshal(row.OverflowCardsJson, &overflowCards); err != nil && s.logger != nil {
			s.logger.Warn("personal pulse failed to decode cached overflow_cards_json",
				"tenant_id", tenantID,
				"owner_actor_id", ownerActorID,
				"error", err,
			)
		}
	}
	var highlights []string
	if err := json.Unmarshal(row.HighlightsJson, &highlights); err != nil && s.logger != nil {
		s.logger.Warn("personal pulse failed to decode cached highlights_json",
			"tenant_id", tenantID,
			"owner_actor_id", ownerActorID,
			"error", err,
		)
	}

	feedbackByKey := make(map[string]store.ListPersonalMomentFeedbackByOwnerRow)
	if fbRows, fbErr := s.queries.ListPersonalMomentFeedbackByOwner(ctx, store.ListPersonalMomentFeedbackByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    160,
	}); fbErr == nil {
		for _, fb := range fbRows {
			feedbackByKey[fb.MomentKey] = fb
		}
	}

	var ruleBook proactive.RuleBook
	if s.proactive != nil {
		if rb, rbErr := s.proactive.Rules(ctx, proactive.Owner{TenantID: tenantID, ActorID: ownerActorID}); rbErr == nil {
			ruleBook = rb
		}
	}

	// Lightweight metrics & focus overlay.
	locale := ResolveLocale(row.Locale, "")
	goalRows, _ := s.queries.ListPersonalGoalsByOwner(ctx, store.ListPersonalGoalsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxGoalsPerOwner,
	})
	rawGoals := make([]Goal, 0, len(goalRows))
	for _, gr := range goalRows {
		rawGoals = append(rawGoals, goalFromRow(gr))
	}
	goals, _ := s.hydrateGoals(ctx, s.queries, tenantID, rawGoals, now, locale)
	ideaRows, _ := s.queries.ListPersonalIdeasByOwner(ctx, store.ListPersonalIdeasByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxIdeasQueryLimit,
	})
	ideas := make([]Idea, 0, len(ideaRows))
	for _, ir := range ideaRows {
		ideas = append(ideas, ideaFromRow(ir))
	}
	workItems, _ := s.queries.ListRecentOwnerWorkItemsForPulse(ctx, store.ListRecentOwnerWorkItemsForPulseParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    30,
	})
	miniFabric := &ContextFabric{
		TenantID:  tenantID,
		Goals:     goals,
		Ideas:     ideas,
		WorkItems: workItems,
		RuleBook:  ruleBook,
	}
	metrics := computeMomentsMetrics(miniFabric, now)
	focus := buildFocusPrioritiesLocalized(tenantID, goals, workItems, ideas, now, locale)

	curated, hiddenCount, newCount := applyLiveMomentOverlays(cards, feedbackByKey, category, includeHidden, lastSeenAt, now)
	if len(curated) > MaxCuratedMomentsPerEdition {
		curated = curated[:MaxCuratedMomentsPerEdition]
	}
	overflowOut, hiddenOverflow, _ := applyLiveMomentOverlays(overflowCards, feedbackByKey, category, includeHidden, lastSeenAt, now)
	hiddenCount += hiddenOverflow
	if overflowOut == nil {
		overflowOut = []MomentItem{}
	}

	synthMode := SynthesisModeDeterministic
	if row.GenerationSource == GenerationSourceLLM {
		synthMode = SynthesisModeLLM
	}

	return MomentsEditionResult{
		EditionSlot:      row.EditionSlot,
		ReferenceDay:     row.EditionDay.Time.Format(dateLayout),
		GeneratedAt:      row.GeneratedAt.Time.UTC(),
		Headline:         row.Headline,
		SummaryNarration: row.SummaryNarration,
		Metrics:          metrics,
		FocusPriorities:  focus,
		Moments:          curated,
		OverflowMoments:  overflowOut,
		CuratedCount:     len(curated),
		DreamingRules:    extractDreamingRuleViews(ruleBook),
		LastSeenAt:       lastSeenAt,
		HiddenCount:      hiddenCount,
		NewCount:         newCount,
		CluesCount:       len(ruleBook.Clues),
		Locale:           row.Locale,
		SynthesisMode:    synthMode,
		GenerationSource: row.GenerationSource,
		Generating:       generating,
		ModelName:        row.ModelName,
		Highlights:       highlights,
	}, nil
}

func extractDreamingRuleViews(ruleBook proactive.RuleBook) []DreamingRuleView {
	out := make([]DreamingRuleView, 0, MaxDreamingRulesInFeed)
	for _, r := range ruleBook.Rules {
		if len(out) >= MaxDreamingRulesInFeed {
			break
		}
		ts := r.CreatedAt
		out = append(out, DreamingRuleView{
			ID:        r.ID,
			Text:      r.Text,
			Status:    r.Status,
			Source:    r.Source,
			CreatedAt: &ts,
		})
	}
	return out
}

func applyLiveMomentOverlays(
	items []MomentItem,
	feedbackByKey map[string]store.ListPersonalMomentFeedbackByOwnerRow,
	category string,
	includeHidden bool,
	lastSeenAt *time.Time,
	now time.Time,
) ([]MomentItem, int, int) {
	out := make([]MomentItem, 0, len(items))
	hiddenCount := 0
	newCount := 0
	for _, item := range items {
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
			if !includeHidden {
				continue
			}
		}
		item.IsNew = lastSeenAt == nil || item.Timestamp.After(*lastSeenAt)
		if item.IsNew && !isHidden {
			newCount++
		}
		out = append(out, item)
	}
	return out, hiddenCount, newCount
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
	locale := ResolveLocale(input.Locale, input.AcceptLanguage, input.SubjectTitle, input.Note, input.RuleText)
	c := pulseCopy(locale)
	subject, _ := lifealchemy.ScrubPermanent(input.SubjectTitle, 110)
	if subject == "" {
		subject = c.feedbackFallbackSubject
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
				ruleText = buildRuleTextFromFeedbackLocalized(subject, action, locale)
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
			line := c.feedbackPocketPrefix + subject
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

	// Wire negative/positive feedback into the topic suppression ledger so
	// stay_silent imposes a 30-day topic+entity cooldown while positive
	// engagement clears any exposure fatigue suppression. Propagate DB errors
	// honestly rather than claiming success when suppression persistence fails.
	topicSig := strings.TrimSpace(input.TopicSignature)
	if topicSig == "" {
		topicSig = computeSemanticTopicSignature(subject, input.EntityAnchors, nil)
	}
	if action == "stay_silent" && topicSig != "" {
		anchorsJSON, mErr := json.Marshal(input.EntityAnchors)
		if mErr != nil {
			return RecordMomentFeedbackResult{}, mErr
		}
		if len(anchorsJSON) == 0 || string(anchorsJSON) == "null" {
			anchorsJSON = []byte("[]")
		}
		if _, supErr := s.queries.UpsertPersonalPulseSuppression(ctx, store.UpsertPersonalPulseSuppressionParams{
			ID:              ids.New("psup"),
			TenantID:        tenantID,
			OwnerActorID:    ownerActorID,
			TopicKey:        topicSig,
			EntityAnchors:   anchorsJSON,
			Reason:          "muted",
			ExposureCount:   0,
			SuppressedUntil: toPGTimestamptz(now.AddDate(0, 0, SuppressionCooldownDays)),
			NowAt:           toPGTimestamptz(now),
		}); supErr != nil {
			if s.logger != nil {
				s.logger.Warn("personal pulse failed to persist stay_silent suppression",
					"tenant_id", tenantID,
					"owner_actor_id", ownerActorID,
					"moment_key", momentKey,
					"topic_key", topicSig,
					"error", supErr,
				)
			}
			return RecordMomentFeedbackResult{}, supErr
		}
	} else if (action == "tell_sooner" || action == "keep_note") && topicSig != "" {
		if delErr := s.queries.DeletePersonalPulseSuppressionByTopic(ctx, store.DeletePersonalPulseSuppressionByTopicParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			TopicKey:     topicSig,
		}); delErr != nil {
			if s.logger != nil {
				s.logger.Warn("personal pulse failed to clear suppression after positive feedback",
					"tenant_id", tenantID,
					"owner_actor_id", ownerActorID,
					"moment_key", momentKey,
					"topic_key", topicSig,
					"error", delErr,
				)
			}
			return RecordMomentFeedbackResult{}, delErr
		}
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

func (s *Service) hydrateGoals(ctx context.Context, queries *store.Queries, tenantID string, goals []Goal, now time.Time, locale Locale) ([]Goal, error) {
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
		out[i] = hydrateGoalLinksLocalized(g, workItemsByID, workItemsByGoal, now, locale)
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

func goalHealthSummaryTextLocalized(g Goal, locale Locale) string {
	c := pulseCopy(locale)
	switch g.HealthReason {
	case "approval_needed":
		return c.healthApprovalNeeded
	case "work_item_failed":
		return c.healthWorkItemFailed
	case "work_item_waiting":
		return c.healthWorkItemWaiting
	case "checkpoint_ready_to_verify":
		return c.healthCheckpointReady
	case "past_target_date":
		return fmt.Sprintf(c.healthPastTargetDate, g.TargetDate, g.ProgressPercent)
	case "cadence_overdue":
		return fmt.Sprintf(c.healthCadenceOverdue, localizeCadenceWord(locale, g.Cadence))
	case "behind_schedule":
		return fmt.Sprintf(c.healthBehindSchedule, g.ProgressPercent, g.TargetDate)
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
		Locale:             row.Locale,
		SuggestionCategory: row.SuggestionCategory,
		RunPrompt:          row.RunPrompt,
		TopicSignature:     row.TopicSignature,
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
	return buildFocusPrioritiesLocalized(tenantID, goals, workItems, ideas, now, LocaleEn)
}

func buildFocusPrioritiesLocalized(tenantID string, goals []Goal, workItems []store.ListRecentOwnerWorkItemsForPulseRow, ideas []Idea, now time.Time, locale Locale) []FocusPriority {
	c := pulseCopy(locale)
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
		var sub string
		if reasonText := goalHealthSummaryTextLocalized(g, locale); reasonText != "" && (g.Health == "waiting_on_you" || g.Health == "drifting") {
			sub = fmt.Sprintf(c.focusGoalReasonSubtitle, reasonText, g.ProgressPercent)
		} else {
			sub = fmt.Sprintf(c.focusGoalSubtitle, g.ProgressPercent, localizeCadenceWord(locale, g.Cadence))
			if g.ContractLocked {
				sub = fmt.Sprintf(c.focusGoalLockedSubtitle, sub)
			}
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
				prioWord := localizePriorityWord(locale, wi.Priority)
				sub := fmt.Sprintf(c.focusWorkItemSubtitle, wi.Number, prioWord)
				if workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String) {
					statusLabel = "failed"
					sub = fmt.Sprintf(c.focusWorkItemFailedSubtitle, wi.Number, prioWord)
				} else if wi.TaskExecutionStatus.String == "waiting_for_approval" {
					statusLabel = "waiting_for_approval"
					sub = fmt.Sprintf(c.focusWorkItemApprovalSubtitle, wi.Number, prioWord)
				}
				out = append(out, FocusPriority{
					Rank:        len(out) + 1,
					Kind:        "work_item",
					Title:       cleanTitle,
					Subtitle:    truncateRunes(sub, 200),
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
		sub := firstNonEmpty(idea.WhyNow, idea.Summary)
		if idea.SourceKey != "" && NormalizeLocale(idea.Locale) != locale && !OutputMatchesLocale(locale, sub) {
			sub = c.momentIdeaFitLabel
		}
		out = append(out, FocusPriority{
			Rank:        len(out) + 1,
			Kind:        "idea",
			Title:       idea.Title,
			Subtitle:    truncateRunes(sub, 200),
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

func buildEditionHeadlineLocalized(slot string, m MomentsMetrics, moments []MomentItem, locale Locale) string {
	c := pulseCopy(locale)
	if m.ActiveGoals == 0 && m.FreshIdeas == 0 && len(moments) == 0 {
		return c.headlineQuiet
	}
	needsYouCount := 0
	topNeedsYouTitle := ""
	for _, item := range moments {
		if item.Category == "needs_you" {
			needsYouCount++
			if topNeedsYouTitle == "" && item.Title != "" {
				topNeedsYouTitle = truncateRunes(item.Title, 44)
			}
		}
	}
	if needsYouCount > 0 && topNeedsYouTitle != "" {
		return truncateRunes(fmt.Sprintf(c.headlineNeedsYouFocus, needsYouCount, topNeedsYouTitle), 200)
	}
	if m.ActiveGoals > 0 && m.VerifiedCheckpoints > 0 {
		if locale.IsChinese() {
			return fmt.Sprintf(c.headlineGoalsMoving, m.ActiveGoals, m.VerifiedCheckpoints)
		}
		return fmt.Sprintf(c.headlineGoalsMoving,
			m.ActiveGoals, pluralWord(m.ActiveGoals, "goal", "goals"),
			m.VerifiedCheckpoints, pluralWord(m.VerifiedCheckpoints, "checkpoint", "checkpoints"))
	}
	if m.FreshIdeas > 0 {
		if locale.IsChinese() {
			return fmt.Sprintf(c.headlineSparksReady, m.FreshIdeas, m.ActiveGoals)
		}
		return fmt.Sprintf(c.headlineSparksReady,
			m.FreshIdeas, pluralWord(m.FreshIdeas, "spark", "sparks"),
			m.ActiveGoals, pluralWord(m.ActiveGoals, "goal", "goals"))
	}
	slotWord := localizeEditionSlotWord(locale, slot)
	if locale.IsChinese() {
		return fmt.Sprintf(c.headlineEditionUpdates, slotWord, len(moments))
	}
	return fmt.Sprintf(c.headlineEditionUpdates,
		slotWord, len(moments), pluralWord(len(moments), "update", "updates"))
}

func buildEditionNarrationLocalized(slot string, m MomentsMetrics, focus []FocusPriority, moments []MomentItem, locale Locale) string {
	c := pulseCopy(locale)
	greeting := localizeGreetingWord(locale, slot)
	if len(moments) == 0 && len(focus) == 0 && m.ActiveGoals == 0 {
		return fmt.Sprintf(c.narrationQuiet, greeting)
	}
	titles := make([]string, 0, 2)
	for _, item := range moments {
		if t := strings.TrimSpace(item.Title); t != "" {
			titles = append(titles, truncateRunes(t, 44))
			if len(titles) >= 2 {
				break
			}
		}
	}
	for _, f := range focus {
		if len(titles) >= 2 {
			break
		}
		if t := strings.TrimSpace(f.Title); t != "" {
			titles = appendUniqueString(titles, truncateRunes(t, 44), 2)
		}
	}
	var lead string
	switch len(titles) {
	case 2:
		lead = fmt.Sprintf(c.narrationWarmWithTwo, greeting, titles[0], titles[1])
	case 1:
		lead = fmt.Sprintf(c.narrationWarmSingle, greeting, titles[0])
	default:
		lead = fmt.Sprintf(c.narrationWarmToday, greeting, max(1, m.ActiveGoals))
	}
	parts := []string{lead}
	needsYouCount := 0
	for _, item := range moments {
		if item.Category == "needs_you" {
			needsYouCount++
		}
	}
	if needsYouCount > 0 && len(titles) == 0 {
		parts = append(parts, fmt.Sprintf(c.narrationNeedsYou, needsYouCount))
	}
	sep := " "
	if locale.IsChinese() {
		sep = ""
	}
	return truncateRunes(strings.Join(parts, sep), 1200)
}

func buildEditionHighlightsLocalized(goals []Goal, ideas []Idea, moments []MomentItem, locale Locale) []string {
	c := pulseCopy(locale)
	out := make([]string, 0, 3)
	for _, item := range moments {
		if len(out) >= 3 {
			break
		}
		switch {
		case item.Kind == "checkpoint_ready":
			out = append(out, truncateRunes(fmt.Sprintf(c.highlightCheckpointReady, truncateRunes(item.Title, 64)), 240))
		case item.Category == "needs_you":
			out = append(out, truncateRunes(fmt.Sprintf(c.highlightNeedsYou, truncateRunes(item.Title, 64), item.SourceLabel), 240))
		}
	}
	for _, g := range goals {
		if len(out) >= 3 {
			break
		}
		if g.Status == "active" && g.Health == "drifting" {
			reason := goalHealthSummaryTextLocalized(g, locale)
			if reason != "" {
				out = append(out, truncateRunes(fmt.Sprintf(c.highlightGoalDrift, truncateRunes(g.Title, 52), reason), 240))
			}
		}
	}
	for _, idea := range ideas {
		if len(out) >= 3 {
			break
		}
		if idea.Status == "fresh" {
			out = append(out, truncateRunes(fmt.Sprintf(c.highlightTopSpark, truncateRunes(idea.Title, 60)), 240))
			break
		}
	}
	for _, item := range moments {
		if len(out) >= 3 {
			break
		}
		if item.Kind == "work_completed" || item.Kind == "goal_checkpoint" {
			out = append(out, truncateRunes(fmt.Sprintf(c.highlightCompletedWork, truncateRunes(item.Title, 68)), 240))
		}
	}
	return out
}

func computeMomentsFingerprint(slot string, m MomentsMetrics, focus []FocusPriority, moments []MomentItem) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "%s|%d|%d|%d|%d|%d|%d|", slot, m.ActiveGoals, m.LockedContracts, m.VerifiedCheckpoints, m.FreshIdeas, m.CompletedWorkItems, m.ActiveProactiveRule)
	for _, f := range focus {
		sb.WriteString(f.Kind)
		sb.WriteByte(':')
		sb.WriteString(f.Title)
		sb.WriteByte('|')
	}
	for i := 0; i < len(moments) && i < 6; i++ {
		sb.WriteString(moments[i].Key)
		sb.WriteByte(':')
		sb.WriteString(moments[i].Timestamp.UTC().Format(time.RFC3339))
		sb.WriteByte('|')
	}
	return shortHash(sb.String())
}

func buildRuleTextFromFeedback(subject, action string) string {
	return buildRuleTextFromFeedbackLocalized(subject, action, LocaleEn)
}

func buildRuleTextFromFeedbackLocalized(subject, action string, locale Locale) string {
	c := pulseCopy(locale)
	switch action {
	case "tell_sooner":
		return truncateRunes(fmt.Sprintf(c.feedbackRuleTellSooner, subject), 190)
	case "follow_up_later":
		return truncateRunes(fmt.Sprintf(c.feedbackRuleLater, subject), 190)
	case "stay_silent":
		return truncateRunes(fmt.Sprintf(c.feedbackRuleSilent, subject), 190)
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
