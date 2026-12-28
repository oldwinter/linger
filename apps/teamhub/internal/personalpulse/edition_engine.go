package personalpulse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// GetCuration reads the owner's explicit Personal Pulse curation preferences
// (focus prompt, muted topics, nightly/morning synthesis schedule).
func (s *Service) GetCuration(ctx context.Context, tenantID, ownerActorID string) (Curation, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return Curation{}, err
	}
	if s.queries == nil {
		return defaultCuration(), nil
	}
	row, err := s.queries.GetPersonalPulseCuration(ctx, store.GetPersonalPulseCurationParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return defaultCuration(), nil
	}
	if err != nil {
		return Curation{}, err
	}
	return curationFromRow(row), nil
}

// UpdateCuration validates and persists the owner's explicit curation focus,
// muted topics, and nightly/morning synthesis schedule.
func (s *Service) UpdateCuration(ctx context.Context, tenantID, ownerActorID string, input UpdateCurationInput) (Curation, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return Curation{}, err
	}
	current, err := s.GetCuration(ctx, tenantID, ownerActorID)
	if err != nil {
		return Curation{}, err
	}

	if input.FocusPrompt != nil {
		cleaned, _ := lifealchemy.ScrubPermanent(*input.FocusPrompt, maxCurationPromptRunes)
		current.FocusPrompt = cleaned
	}
	if input.MutedTopics != nil {
		if len(*input.MutedTopics) > 32 {
			return Curation{}, fmt.Errorf("%w: at most 32 muted topics allowed", ErrInvalidInput)
		}
		cleanedMuted := make([]string, 0, len(*input.MutedTopics))
		seen := make(map[string]struct{}, len(*input.MutedTopics))
		for _, raw := range *input.MutedTopics {
			item, _ := lifealchemy.ScrubPermanent(raw, 120)
			if item == "" {
				continue
			}
			key := strings.ToLower(item)
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			cleanedMuted = append(cleanedMuted, item)
		}
		current.MutedTopics = cleanedMuted
	}
	if input.AutoNightlyEnabled != nil {
		current.AutoNightlyEnabled = *input.AutoNightlyEnabled
	}
	if input.LocalMorningHour != nil {
		if *input.LocalMorningHour < 0 || *input.LocalMorningHour > 23 {
			return Curation{}, fmt.Errorf("%w: local_morning_hour must be between 0 and 23", ErrInvalidInput)
		}
		current.LocalMorningHour = *input.LocalMorningHour
	}
	if input.Timezone != nil {
		tz := strings.TrimSpace(*input.Timezone)
		if tz == "" || len(tz) > 64 {
			return Curation{}, fmt.Errorf("%w: timezone must be a valid IANA name", ErrInvalidInput)
		}
		if _, tzErr := time.LoadLocation(tz); tzErr != nil {
			return Curation{}, fmt.Errorf("%w: unknown timezone %q", ErrInvalidInput, tz)
		}
		current.Timezone = tz
	}

	mutedJSON, err := json.Marshal(current.MutedTopics)
	if err != nil {
		return Curation{}, err
	}
	now := s.nowUTC()
	var row store.PersonalPulseCuration
	applyCuration := func(q *store.Queries) error {
		var upErr error
		row, upErr = q.UpsertPersonalPulseCuration(ctx, store.UpsertPersonalPulseCurationParams{
			TenantID:           tenantID,
			OwnerActorID:       ownerActorID,
			FocusPrompt:        current.FocusPrompt,
			MutedTopics:        mutedJSON,
			AutoNightlyEnabled: current.AutoNightlyEnabled,
			LocalMorningHour:   int16(current.LocalMorningHour),
			Timezone:           current.Timezone,
			NowAt:              toPGTimestamptz(now),
		})
		if upErr != nil {
			return upErr
		}

		// Mirror explicitly muted topics into the suppression ledger under
		// reason='curation_mute' and remove stale curation mutes when unmuted
		// without touching user-dismissed or exposure-fatigue rows.
		activeTopicKeys := make([]string, 0, len(current.MutedTopics))
		for _, topic := range current.MutedTopics {
			sig := computeSemanticTopicSignature(topic, nil, nil)
			if sig == "" {
				continue
			}
			activeTopicKeys = append(activeTopicKeys, sig)
			anchorsJSON, mErr := json.Marshal([]string{"muted:" + strings.ToLower(topic)})
			if mErr != nil {
				return mErr
			}
			if _, supErr := q.UpsertPersonalPulseSuppression(ctx, store.UpsertPersonalPulseSuppressionParams{
				ID:              ids.New("psup"),
				TenantID:        tenantID,
				OwnerActorID:    ownerActorID,
				TopicKey:        sig,
				EntityAnchors:   anchorsJSON,
				Reason:          "curation_mute",
				ExposureCount:   0,
				SuppressedUntil: toPGTimestamptz(now.AddDate(0, 0, SuppressionCooldownDays)),
				NowAt:           toPGTimestamptz(now),
			}); supErr != nil {
				return supErr
			}
		}
		return q.DeleteStalePersonalPulseCurationMutes(ctx, store.DeleteStalePersonalPulseCurationMutesParams{
			TenantID:      tenantID,
			OwnerActorID:  ownerActorID,
			KeepTopicKeys: activeTopicKeys,
		})
	}

	if s.pool != nil {
		tx, txErr := s.pool.Begin(ctx)
		if txErr != nil {
			return Curation{}, txErr
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if err := applyCuration(s.queries.WithTx(tx)); err != nil {
			return Curation{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return Curation{}, err
		}
	} else if err := applyCuration(s.queries); err != nil {
		return Curation{}, err
	}
	return curationFromRow(row), nil
}

// GetDreamCurationStatus returns a lightweight summary of nightly Dreaming
// rules, queued clues, and Pulse synthesis schedule status without reading or
// building full Moments editions.
func (s *Service) GetDreamCurationStatus(ctx context.Context, tenantID, ownerActorID string) (DreamCurationStatus, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return DreamCurationStatus{}, err
	}
	curation, err := s.GetCuration(ctx, tenantID, ownerActorID)
	if err != nil {
		return DreamCurationStatus{}, err
	}

	var ruleBook proactive.RuleBook
	if s.proactive != nil {
		if rb, rbErr := s.proactive.Rules(ctx, proactive.Owner{TenantID: tenantID, ActorID: ownerActorID}); rbErr == nil {
			ruleBook = rb
		}
	}
	activeCount := 0
	shadowCount := 0
	dreamingRules := make([]DreamingRuleView, 0, MaxDreamingRulesInFeed)
	for _, r := range ruleBook.Rules {
		switch r.Status {
		case proactive.RuleActive:
			activeCount++
		case proactive.RuleShadow:
			shadowCount++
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

	var lastSynthAt *time.Time
	generating := false
	if s.queries != nil {
		if latest, edErr := s.queries.GetLatestPersonalPulseEditionForOwner(ctx, store.GetLatestPersonalPulseEditionForOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); edErr == nil {
			ts := latest.GeneratedAt.Time.UTC()
			lastSynthAt = &ts
		}
		if st, stErr := s.queries.GetPersonalPulseState(ctx, store.GetPersonalPulseStateParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); stErr == nil {
			generating = isSynthesisGenerating(st.SynthesisRequestedAt, lastSynthAt, s.nowUTC())
		}
	}

	return DreamCurationStatus{
		ActiveProactiveRules: activeCount,
		ShadowProactiveRules: shadowCount,
		CluesCount:           len(ruleBook.Clues),
		DreamingRules:        dreamingRules,
		AutoNightlyEnabled:   curation.AutoNightlyEnabled,
		LocalMorningHour:     curation.LocalMorningHour,
		Timezone:             curation.Timezone,
		LastSynthesizedAt:    lastSynthAt,
		Generating:           generating,
	}, nil
}

func isSynthesisGenerating(requestedAt pgtype.Timestamptz, lastGeneratedAt *time.Time, now time.Time) bool {
	if !requestedAt.Valid {
		return false
	}
	reqAt := requestedAt.Time.UTC()
	if now.Sub(reqAt) > GeneratingInFlightWindow {
		return false
	}
	if lastGeneratedAt != nil && reqAt.Before(*lastGeneratedAt) {
		return false
	}
	return true
}

const (
	defaultSynthesisPageSize      = 100
	defaultSynthesisEnqueueBudget = 100
	defaultSynthesisMaxScanRows   = 500
)

type synthesisCursor struct {
	hasGeneratedAt bool
	generatedAt    time.Time
	tenantID       string
	ownerActorID   string
}

type synthesisSweepStats struct {
	PagesFetched int
	RowsScanned  int
	Enqueued     int
	Wrapped      bool
	ReachedEOF   bool
}

type synthesisOwnerKey struct {
	tenantID     string
	ownerActorID string
}

func cursorFromCandidate(owner store.ListPulseSynthesisCandidateOwnersRow) synthesisCursor {
	cur := synthesisCursor{
		hasGeneratedAt: owner.LastGeneratedAt.Valid,
		tenantID:       owner.TenantID,
		ownerActorID:   owner.OwnerActorID,
	}
	if owner.LastGeneratedAt.Valid {
		cur.generatedAt = owner.LastGeneratedAt.Time.UTC()
	}
	return cur
}

func compareSynthesisCursor(a, b synthesisCursor) int {
	if a.hasGeneratedAt != b.hasGeneratedAt {
		if !a.hasGeneratedAt {
			return -1
		}
		return 1
	}
	if a.hasGeneratedAt {
		if a.generatedAt.Before(b.generatedAt) {
			return -1
		}
		if a.generatedAt.After(b.generatedAt) {
			return 1
		}
	}
	if a.tenantID != b.tenantID {
		if a.tenantID < b.tenantID {
			return -1
		}
		return 1
	}
	if a.ownerActorID != b.ownerActorID {
		if a.ownerActorID < b.ownerActorID {
			return -1
		}
		return 1
	}
	return 0
}

func (s *Service) acquireSynthesisSweepLock(ctx context.Context) (func(), error) {
	s.synthesisScheduleMu.Lock()
	if s.synthesisSweepSem == nil {
		s.synthesisSweepSem = make(chan struct{}, 1)
	}
	sem := s.synthesisSweepSem
	s.synthesisScheduleMu.Unlock()

	select {
	case sem <- struct{}{}:
		return func() { <-sem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *Service) synthesisScheduleConfig() (pageSize, enqueueBudget, maxScanRows int, startCursor *synthesisCursor) {
	s.synthesisScheduleMu.Lock()
	defer s.synthesisScheduleMu.Unlock()

	pageSize = s.synthesisPageSize
	if pageSize <= 0 {
		pageSize = defaultSynthesisPageSize
	}
	enqueueBudget = s.synthesisEnqueueBudget
	if enqueueBudget <= 0 {
		enqueueBudget = defaultSynthesisEnqueueBudget
	}
	maxScanRows = s.synthesisMaxScanRows
	if maxScanRows <= 0 {
		maxScanRows = defaultSynthesisMaxScanRows
	}
	if pageSize > maxScanRows {
		pageSize = maxScanRows
	}
	if s.synthesisCursor != nil {
		cp := *s.synthesisCursor
		startCursor = &cp
	}
	return pageSize, enqueueBudget, maxScanRows, startCursor
}

func (s *Service) saveSynthesisScheduleState(nextCursor *synthesisCursor, stats synthesisSweepStats) {
	s.synthesisScheduleMu.Lock()
	defer s.synthesisScheduleMu.Unlock()

	if nextCursor != nil {
		cp := *nextCursor
		s.synthesisCursor = &cp
	} else {
		s.synthesisCursor = nil
	}
	s.lastSynthesisSweepStat = stats
}

func (s *Service) setSynthesisScheduleBudgets(pageSize, enqueueBudget, maxScanRows int) {
	s.synthesisScheduleMu.Lock()
	defer s.synthesisScheduleMu.Unlock()

	s.synthesisPageSize = pageSize
	s.synthesisEnqueueBudget = enqueueBudget
	s.synthesisMaxScanRows = maxScanRows
}

func (s *Service) lastSynthesisSweepStats() synthesisSweepStats {
	s.synthesisScheduleMu.Lock()
	defer s.synthesisScheduleMu.Unlock()

	return s.lastSynthesisSweepStat
}

// EnqueueDueSynthesisJobs scans eligible owners for nightly/local-morning
// synthesis windows and 6-hour throttled significant-signal refreshes,
// enqueuing maintenance.personal_pulse_synthesize jobs via the configured enqueuer.
// Candidates are traversed via bounded NULL-safe keyset pagination with a
// wrap-around round-robin cursor so ineligible or not-yet-due owners ahead in
// sort order cannot starve due owners in other tenants or timezones.
func (s *Service) EnqueueDueSynthesisJobs(ctx context.Context) (int, error) {
	if s.queries == nil || s.enqueuer == nil {
		return 0, nil
	}
	release, err := s.acquireSynthesisSweepLock(ctx)
	if err != nil {
		return 0, err
	}
	defer release()

	pageSize, enqueueBudget, maxScanRows, startCursor := s.synthesisScheduleConfig()
	now := s.nowUTC()
	inFlightCutoff := now.Add(-GeneratingInFlightWindow)
	incrementalCutoff := now.Add(-IncrementalSynthesisCooldown)

	var cur *synthesisCursor
	if startCursor != nil {
		cp := *startCursor
		cur = &cp
	}
	var nextCursor *synthesisCursor
	wrapped := false
	reachedEOF := false
	pagesFetched := 0
	rowsScanned := 0
	enqueued := 0
	seenOwners := make(map[synthesisOwnerKey]struct{})

	for rowsScanned < maxScanRows && enqueued < enqueueBudget {
		if ctxErr := ctx.Err(); ctxErr != nil {
			s.saveSynthesisScheduleState(cur, synthesisSweepStats{
				PagesFetched: pagesFetched,
				RowsScanned:  rowsScanned,
				Enqueued:     enqueued,
				Wrapped:      wrapped,
				ReachedEOF:   reachedEOF,
			})
			return enqueued, ctxErr
		}

		fetchLimit := pageSize
		if remainingScan := maxScanRows - rowsScanned; remainingScan < fetchLimit {
			fetchLimit = remainingScan
		}

		params := store.ListPulseSynthesisCandidateOwnersParams{
			IncrementalCutoff: toPGTimestamptz(incrementalCutoff),
			InFlightCutoff:    toPGTimestamptz(inFlightCutoff),
			LimitRows:         int32(fetchLimit),
		}
		if cur != nil {
			params.HasCursor = true
			params.CursorHasGeneratedAt = cur.hasGeneratedAt
			if cur.hasGeneratedAt {
				params.CursorGeneratedAt = toPGTimestamptz(cur.generatedAt)
			}
			params.CursorTenantID = cur.tenantID
			params.CursorOwnerActorID = cur.ownerActorID
		}

		candidates, queryErr := s.queries.ListPulseSynthesisCandidateOwners(ctx, params)
		if queryErr != nil {
			s.saveSynthesisScheduleState(cur, synthesisSweepStats{
				PagesFetched: pagesFetched,
				RowsScanned:  rowsScanned,
				Enqueued:     enqueued,
				Wrapped:      wrapped,
				ReachedEOF:   reachedEOF,
			})
			return enqueued, queryErr
		}
		pagesFetched++

		if len(candidates) == 0 {
			reachedEOF = true
			if startCursor != nil && !wrapped {
				wrapped = true
				cur = nil
				continue
			}
			nextCursor = nil
			break
		}

		stoppedByBudget := false
		caughtUpToStart := false
		for _, owner := range candidates {
			if ctxErr := ctx.Err(); ctxErr != nil {
				s.saveSynthesisScheduleState(cur, synthesisSweepStats{
					PagesFetched: pagesFetched,
					RowsScanned:  rowsScanned,
					Enqueued:     enqueued,
					Wrapped:      wrapped,
					ReachedEOF:   reachedEOF,
				})
				return enqueued, ctxErr
			}

			ownerCur := cursorFromCandidate(owner)
			if wrapped && startCursor != nil && compareSynthesisCursor(ownerCur, *startCursor) > 0 {
				caughtUpToStart = true
				nextCursor = nil
				break
			}

			rowsScanned++
			cur = &ownerCur

			key := synthesisOwnerKey{tenantID: owner.TenantID, ownerActorID: owner.OwnerActorID}
			if _, dup := seenOwners[key]; !dup {
				seenOwners[key] = struct{}{}
				if s.tryEnqueueCandidateOwner(ctx, owner, now) {
					enqueued++
				}
			}

			if wrapped && startCursor != nil && compareSynthesisCursor(ownerCur, *startCursor) == 0 {
				caughtUpToStart = true
				nextCursor = nil
				break
			}
			if enqueued >= enqueueBudget || rowsScanned >= maxScanRows {
				stoppedByBudget = true
				nextCursor = &ownerCur
				break
			}
		}

		if caughtUpToStart || stoppedByBudget {
			break
		}

		if len(candidates) < fetchLimit {
			reachedEOF = true
			if startCursor != nil && !wrapped {
				wrapped = true
				cur = nil
				continue
			}
			nextCursor = nil
			break
		}
	}

	s.saveSynthesisScheduleState(nextCursor, synthesisSweepStats{
		PagesFetched: pagesFetched,
		RowsScanned:  rowsScanned,
		Enqueued:     enqueued,
		Wrapped:      wrapped,
		ReachedEOF:   reachedEOF,
	})
	return enqueued, nil
}

func (s *Service) tryEnqueueCandidateOwner(ctx context.Context, owner store.ListPulseSynthesisCandidateOwnersRow, now time.Time) bool {
	var lastGen *time.Time
	if owner.LastGeneratedAt.Valid {
		ts := owner.LastGeneratedAt.Time.UTC()
		lastGen = &ts
	}
	if isSynthesisGenerating(owner.SynthesisRequestedAt, lastGen, now) {
		return false
	}
	loc, locErr := time.LoadLocation(strings.TrimSpace(owner.Timezone))
	if locErr != nil || loc == nil {
		loc = time.UTC
	}
	localNow := now.In(loc)
	localDay := localNow.Format(dateLayout)
	lastDay := ""
	if owner.LastEditionDay.Valid {
		lastDay = owner.LastEditionDay.Time.Format(dateLayout)
	}
	locale := ResolveLocaleWithAccount("", owner.GenerationLanguage, "").String()

	// 1. Nightly / local-morning scheduled window respecting auto_nightly_enabled & local_morning_hour.
	if owner.AutoNightlyEnabled && localNow.Hour() >= int(owner.LocalMorningHour) && lastDay < localDay {
		if err := s.enqueueOwnerSynthesis(ctx, SynthesisJobRequest{
			TenantID:     owner.TenantID,
			OwnerActorID: owner.OwnerActorID,
			EditionDay:   localDay,
			Locale:       locale,
			Reason:       "morning_schedule",
		}, now); err != nil {
			if s.logger != nil {
				s.logger.Warn("personal pulse morning synthesis enqueue failed",
					"tenant_id", owner.TenantID,
					"owner_actor_id", owner.OwnerActorID,
					"edition_day", localDay,
					"locale", locale,
					"error", err,
				)
			}
			return false
		}
		return true
	}

	// 2. Significant-signal throttled incremental refresh (minimum 6h cooldown).
	if lastGen != nil && now.Sub(*lastGen) >= IncrementalSynthesisCooldown {
		sigCount, sigErr := s.queries.CountOwnerPulseSignalsSince(ctx, store.CountOwnerPulseSignalsSinceParams{
			TenantID:     owner.TenantID,
			OwnerActorID: owner.OwnerActorID,
			SinceAt:      toPGTimestamptz(*lastGen),
		})
		if sigErr != nil {
			if s.logger != nil {
				s.logger.Warn("personal pulse incremental signal count failed",
					"tenant_id", owner.TenantID,
					"owner_actor_id", owner.OwnerActorID,
					"error", sigErr,
				)
			}
			return false
		}
		if sigCount > 0 {
			if err := s.enqueueOwnerSynthesis(ctx, SynthesisJobRequest{
				TenantID:     owner.TenantID,
				OwnerActorID: owner.OwnerActorID,
				EditionDay:   localDay,
				Locale:       locale,
				Reason:       "incremental_signal",
			}, now); err != nil {
				if s.logger != nil {
					s.logger.Warn("personal pulse incremental synthesis enqueue failed",
						"tenant_id", owner.TenantID,
						"owner_actor_id", owner.OwnerActorID,
						"edition_day", localDay,
						"locale", locale,
						"error", err,
					)
				}
				return false
			}
			return true
		}
	}
	return false
}

func (s *Service) enqueueOwnerSynthesis(ctx context.Context, req SynthesisJobRequest, now time.Time) error {
	if s.enqueuer == nil {
		return nil
	}
	if s.queries != nil {
		if err := s.queries.SetPersonalPulseSynthesisRequested(ctx, store.SetPersonalPulseSynthesisRequestedParams{
			TenantID:     req.TenantID,
			OwnerActorID: req.OwnerActorID,
			RequestedAt:  toPGTimestamptz(now),
			NowAt:        toPGTimestamptz(now),
		}); err != nil {
			if s.logger != nil {
				s.logger.Warn("personal pulse failed to set synthesis_requested_at watermark",
					"tenant_id", req.TenantID,
					"owner_actor_id", req.OwnerActorID,
					"reason", req.Reason,
					"error", err,
				)
			}
			return err
		}
	}
	if err := s.enqueuer.EnqueuePersonalPulseSynthesis(ctx, req); err != nil {
		// Roll back the watermark so generating never remains dangling true when enqueue fails.
		if s.queries != nil {
			if clearErr := s.queries.SetPersonalPulseSynthesisRequested(ctx, store.SetPersonalPulseSynthesisRequestedParams{
				TenantID:     req.TenantID,
				OwnerActorID: req.OwnerActorID,
				RequestedAt:  pgtype.Timestamptz{},
				NowAt:        toPGTimestamptz(now),
			}); clearErr != nil && s.logger != nil {
				s.logger.Warn("personal pulse failed to roll back synthesis_requested_at after enqueue error",
					"tenant_id", req.TenantID,
					"owner_actor_id", req.OwnerActorID,
					"error", clearErr,
				)
			}
		}
		if s.logger != nil {
			s.logger.Warn("personal pulse async synthesis enqueue failed",
				"tenant_id", req.TenantID,
				"owner_actor_id", req.OwnerActorID,
				"edition_day", req.EditionDay,
				"locale", req.Locale,
				"reason", req.Reason,
				"error", err,
			)
		}
		return err
	}
	return nil
}

// SynthesisRequestedAt returns the owner's current synthesis_requested_at
// watermark so the River worker can bound pending/offline retries.
func (s *Service) SynthesisRequestedAt(ctx context.Context, tenantID, ownerActorID string) (time.Time, bool, error) {
	if s.queries == nil {
		return time.Time{}, false, nil
	}
	st, err := s.queries.GetPersonalPulseState(ctx, store.GetPersonalPulseStateParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, err
	}
	if !st.SynthesisRequestedAt.Valid {
		return time.Time{}, false, nil
	}
	return st.SynthesisRequestedAt.Time.UTC(), true, nil
}

// FinalizeDegradedSynthesis completes a River synthesis job whose bounded
// pending/offline retry window has expired. Any existing cached edition (such
// as a prior LLM edition) is preserved untouched; if no edition exists yet, a
// warm jargon-free fallback is persisted; synthesis_requested_at is cleared so
// frontend polling exits cleanly.
func (s *Service) FinalizeDegradedSynthesis(ctx context.Context, req SynthesisJobRequest, reason string) error {
	if err := requireOwner(req.TenantID, req.OwnerActorID); err != nil {
		return err
	}
	now := s.nowUTC()
	refDay := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	if strings.TrimSpace(req.EditionDay) != "" {
		if parsed, err := parseRequiredDate(req.EditionDay); err == nil {
			refDay = parsed
		}
	}
	refDayStr := refDay.Format(dateLayout)
	refDayEndUTC := refDay.Add(24 * time.Hour)

	unlock := s.lockEdition(editionLockKey(req.TenantID, req.OwnerActorID, refDayStr, NormalizeLocale(req.Locale).String()))
	defer unlock()

	if s.queries != nil {
		_, edErr := s.queries.GetPersonalPulseEdition(ctx, store.GetPersonalPulseEditionParams{
			TenantID:     req.TenantID,
			OwnerActorID: req.OwnerActorID,
			EditionDay:   toPGDate(refDay),
			Locale:       NormalizeLocale(req.Locale).String(),
		})
		if errors.Is(edErr, pgx.ErrNoRows) {
			fabric, fabErr := s.loadContextFabric(ctx, req.TenantID, req.OwnerActorID, req.Locale, "", refDay, refDayEndUTC, now)
			if fabErr != nil {
				return fabErr
			}
			slotTime := now
			if loc, locErr := time.LoadLocation(strings.TrimSpace(fabric.Curation.Timezone)); locErr == nil && loc != nil {
				slotTime = now.In(loc)
			}
			fallbackBundle, _, _ := s.buildFallbackEditionBundle(fabric, refDayStr, refDayEndUTC, editionSlotForTime(slotTime), now)
			fallbackBundle.FallbackReason = reason
			if err := s.persistEditionBundle(ctx, req.TenantID, req.OwnerActorID, refDay, fallbackBundle, now); err != nil {
				return err
			}
		} else if edErr != nil {
			return edErr
		}

		if err := s.queries.SetPersonalPulseSynthesisRequested(ctx, store.SetPersonalPulseSynthesisRequestedParams{
			TenantID:     req.TenantID,
			OwnerActorID: req.OwnerActorID,
			RequestedAt:  pgtype.Timestamptz{},
			NowAt:        toPGTimestamptz(now),
		}); err != nil {
			return err
		}
	}
	return nil
}

// SynthesizeAndPersistEdition executes the full 4-layer async synthesis
// pipeline (Layer 1 Context Fabric -> Layer 2-3 Semantic Clustering, Eviction
// & Suppression -> Layer 4 Async LLM Synthesis with Evidence Grounding &
// Anti-Jargon Guard) and persists the resulting edition to personal_pulse_editions.
func (s *Service) SynthesizeAndPersistEdition(ctx context.Context, req SynthesisJobRequest) (SynthesisRunSummary, error) {
	if err := requireOwner(req.TenantID, req.OwnerActorID); err != nil {
		return SynthesisRunSummary{}, err
	}
	start := time.Now()
	now := s.nowUTC()

	refDay := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	if strings.TrimSpace(req.EditionDay) != "" {
		if parsed, err := parseRequiredDate(req.EditionDay); err == nil {
			refDay = parsed
		}
	}
	refDayStr := refDay.Format(dateLayout)
	refDayEndUTC := refDay.Add(24 * time.Hour)

	// Serialize concurrent in-process synthesis runs for the same edition tuple
	// without holding any database transaction open across the 90s model call.
	unlock := s.lockEdition(editionLockKey(req.TenantID, req.OwnerActorID, refDayStr, NormalizeLocale(req.Locale).String()))
	defer unlock()

	// Load Layer 1 Context Fabric (all 5 foundations + live sources + curation/suppressions).
	fabric, err := s.loadContextFabric(ctx, req.TenantID, req.OwnerActorID, req.Locale, "", refDay, refDayEndUTC, now)
	if err != nil {
		return SynthesisRunSummary{}, err
	}

	// Respect owner's timezone for edition slot.
	slotTime := now
	if loc, locErr := time.LoadLocation(strings.TrimSpace(fabric.Curation.Timezone)); locErr == nil && loc != nil {
		slotTime = now.In(loc)
	}
	slot := editionSlotForTime(slotTime)

	// Build fallback edition via Layer 2-3 semantic engine (evicted, suppressed, deduplicated, warm human copy).
	fallbackBundle, _, clusters := s.buildFallbackEditionBundle(fabric, refDayStr, refDayEndUTC, slot, now)

	// Run Layer 4 full-edition LLM synthesis (90s async budget, KindPersonalPulse, grounding + jargon guards).
	bundle := synthesizeFullEditionWithLLM(ctx, s.synthesizer, s.logger, fabric, clusters, fallbackBundle, true)

	// Handle transient pending/offline runtime states cleanly: return the sentinel
	// to River without overwriting an existing cached edition or clearing the watermark.
	if bundle.FallbackReason == "model_call_pending" || bundle.FallbackReason == "computer_offline" {
		retErr := roomagent.ErrModelCallPending
		if bundle.FallbackReason == "computer_offline" {
			retErr = roomagent.ErrModelCallComputerOffline
		}
		return SynthesisRunSummary{
			TenantID:         req.TenantID,
			OwnerActorID:     req.OwnerActorID,
			EditionDay:       refDayStr,
			Locale:           fabric.Locale.String(),
			GenerationSource: GenerationSourceFallback,
			FallbackReason:   bundle.FallbackReason,
			Duration:         time.Since(start),
		}, retErr
	}

	// Persist synthesized edition into public.personal_pulse_editions (serialized under short tx lock).
	if err := s.persistEditionBundle(ctx, req.TenantID, req.OwnerActorID, refDay, bundle, now); err != nil {
		return SynthesisRunSummary{}, err
	}

	// Persist distilled idea suggestions idempotently (respecting dismissed topics & suppressions!).
	if len(bundle.IdeaSuggestions) > 0 {
		gate := buildSuppressionGate(fabric, now)
		if _, _, ideaErr := s.persistIdeaCandidatesTx(ctx, req.TenantID, req.OwnerActorID, fabric.Locale, bundle.IdeaSuggestions, gate, req.Force, now); ideaErr != nil {
			if s.logger != nil {
				s.logger.Warn("personal pulse failed to persist synthesized ideas",
					"tenant_id", req.TenantID,
					"owner_actor_id", req.OwnerActorID,
					"edition_day", refDayStr,
					"error", ideaErr,
				)
			}
			return SynthesisRunSummary{}, ideaErr
		}
	}

	// Track topic exposure counts so ignored topics enter 7-day quiet suppression after 2 editions.
	s.recordEditionTopicExposures(ctx, req.TenantID, req.OwnerActorID, bundle.CuratedCards, now)

	// Clear synthesis_requested_at watermark now that the edition is persisted.
	if s.queries != nil {
		if clearErr := s.queries.SetPersonalPulseSynthesisRequested(ctx, store.SetPersonalPulseSynthesisRequestedParams{
			TenantID:     req.TenantID,
			OwnerActorID: req.OwnerActorID,
			RequestedAt:  pgtype.Timestamptz{},
			NowAt:        toPGTimestamptz(now),
		}); clearErr != nil {
			if s.logger != nil {
				s.logger.Warn("personal pulse failed to clear synthesis_requested_at watermark",
					"tenant_id", req.TenantID,
					"owner_actor_id", req.OwnerActorID,
					"edition_day", refDayStr,
					"error", clearErr,
				)
			}
			return SynthesisRunSummary{}, clearErr
		}
	}

	return SynthesisRunSummary{
		TenantID:          req.TenantID,
		OwnerActorID:      req.OwnerActorID,
		EditionDay:        refDayStr,
		Locale:            fabric.Locale.String(),
		GenerationSource:  bundle.GenerationSource,
		ModelPath:         bundle.ModelPath,
		ModelName:         bundle.ModelName,
		Duration:          time.Since(start),
		CuratedCardsCount: len(bundle.CuratedCards),
		IdeasCount:        len(bundle.IdeaSuggestions),
		GoalRecsCount:     len(bundle.GoalRecommendations),
		DroppedUngrounded: bundle.DroppedUngrounded,
		JargonRewrites:    bundle.JargonRewrites,
		FallbackReason:    bundle.FallbackReason,
	}, nil
}

func marshalBoundedMomentSlice(items []MomentItem, maxBytes int) ([]byte, error) {
	if len(items) == 0 {
		return []byte("[]"), nil
	}
	slice := items
	for len(slice) > 0 {
		b, err := json.Marshal(slice)
		if err != nil {
			return nil, err
		}
		if len(b) <= maxBytes {
			return b, nil
		}
		slice = slice[:len(slice)-1]
	}
	return []byte("[]"), nil
}

func (s *Service) persistEditionBundle(
	ctx context.Context,
	tenantID, ownerActorID string,
	editionDay time.Time,
	bundle PersistedEditionBundle,
	now time.Time,
) error {
	if s.queries == nil {
		return nil
	}
	highlightsJSON, err := json.Marshal(bundle.Highlights)
	if err != nil {
		return err
	}
	if len(highlightsJSON) == 0 || string(highlightsJSON) == "null" {
		highlightsJSON = []byte("[]")
	}
	cardsJSON, err := marshalBoundedMomentSlice(bundle.CuratedCards, 60000)
	if err != nil {
		return err
	}
	overflowCardsJSON, err := marshalBoundedMomentSlice(bundle.OverflowMoments, 60000)
	if err != nil {
		return err
	}
	ideasJSON, err := json.Marshal(bundle.IdeaSuggestions)
	if err != nil {
		return err
	}
	if len(ideasJSON) == 0 || string(ideasJSON) == "null" {
		ideasJSON = []byte("[]")
	}
	goalRecsJSON, err := json.Marshal(bundle.GoalRecommendations)
	if err != nil {
		return err
	}
	if len(goalRecsJSON) == 0 || string(goalRecsJSON) == "null" {
		goalRecsJSON = []byte("[]")
	}
	nudges := bundle.ActiveGoalNudges
	if nudges == nil {
		nudges = map[string]string{}
	}
	nudgesJSON, err := json.Marshal(nudges)
	if err != nil {
		return err
	}

	genSource := bundle.GenerationSource
	if genSource != GenerationSourceLLM {
		genSource = GenerationSourceFallback
	}
	slot := bundle.EditionSlot
	if slot != "morning" && slot != "midday" && slot != "evening" && slot != "late" {
		slot = "morning"
	}

	params := store.UpsertPersonalPulseEditionParams{
		TenantID:                tenantID,
		OwnerActorID:            ownerActorID,
		EditionDay:              toPGDate(editionDay),
		Locale:                  bundle.Locale,
		EditionSlot:             slot,
		Headline:                truncateRunes(bundle.Headline, 200),
		SummaryNarration:        truncateRunes(bundle.SummaryNarration, 1200),
		HighlightsJson:          highlightsJSON,
		CardsJson:               cardsJSON,
		OverflowCardsJson:       overflowCardsJSON,
		IdeaSuggestionsJson:     ideasJSON,
		GoalRecommendationsJson: goalRecsJSON,
		ActiveGoalNudgesJson:    nudgesJSON,
		GenerationSource:        genSource,
		ModelName:               truncateRunes(bundle.ModelName, 160),
		InputFingerprint:        truncateRunes(bundle.InputFingerprint, 128),
		GeneratedAt:             toPGTimestamptz(bundle.GeneratedAt),
		NowAt:                   toPGTimestamptz(now),
	}

	writeWithGuard := func(q *store.Queries) error {
		existing, getErr := q.GetPersonalPulseEdition(ctx, store.GetPersonalPulseEditionParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			EditionDay:   toPGDate(editionDay),
			Locale:       bundle.Locale,
		})
		if getErr == nil {
			existingAt := existing.GeneratedAt.Time.UTC()
			if existingAt.After(bundle.GeneratedAt) && !(existing.GenerationSource == GenerationSourceFallback && genSource == GenerationSourceLLM) {
				if s.logger != nil {
					s.logger.Info("personal pulse skipping stale edition overwrite",
						"tenant_id", tenantID,
						"owner_actor_id", ownerActorID,
						"edition_day", editionDay.Format(dateLayout),
						"locale", bundle.Locale,
						"existing_generated_at", existingAt,
						"candidate_generated_at", bundle.GeneratedAt,
					)
				}
				return nil
			}
		} else if !errors.Is(getErr, pgx.ErrNoRows) {
			return getErr
		}
		_, upErr := q.UpsertPersonalPulseEdition(ctx, params)
		return upErr
	}

	if s.pool != nil {
		tx, txErr := s.pool.Begin(ctx)
		if txErr != nil {
			return txErr
		}
		defer func() { _ = tx.Rollback(ctx) }()
		qtx := s.queries.WithTx(tx)
		if err := qtx.LockPersonalPulseOwner(ctx, store.LockPersonalPulseOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); err != nil {
			return err
		}
		if err := writeWithGuard(qtx); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	return writeWithGuard(s.queries)
}

func (s *Service) recordEditionTopicExposures(ctx context.Context, tenantID, ownerActorID string, cards []MomentItem, now time.Time) {
	if s.queries == nil || len(cards) == 0 {
		return
	}
	seen := make(map[string]struct{}, len(cards))
	for _, card := range cards {
		sig := strings.TrimSpace(card.TopicSignature)
		if sig == "" {
			sig = computeSemanticTopicSignature(card.Title, card.EntityAnchors, nil)
		}
		if sig == "" {
			continue
		}
		if _, dup := seen[sig]; dup {
			continue
		}
		seen[sig] = struct{}{}
		anchorsJSON, mErr := json.Marshal(card.EntityAnchors)
		if mErr != nil || len(anchorsJSON) == 0 || string(anchorsJSON) == "null" {
			anchorsJSON = []byte("[]")
		}
		// Initial exposure sets suppressed_until = now (not yet suppressed); the
		// 2nd consecutive exposure triggers 7-day quiet suppression in SQL!
		if _, expErr := s.queries.RecordPersonalPulseTopicExposure(ctx, store.RecordPersonalPulseTopicExposureParams{
			ID:            ids.New("psup"),
			TenantID:      tenantID,
			OwnerActorID:  ownerActorID,
			TopicKey:      sig,
			EntityAnchors: anchorsJSON,
			InitialUntil:  toPGTimestamptz(now),
			FatigueUntil:  toPGTimestamptz(now.AddDate(0, 0, ExposureFatigueQuietDays)),
			NowAt:         toPGTimestamptz(now),
		}); expErr != nil && s.logger != nil {
			s.logger.Warn("personal pulse failed to record topic exposure",
				"tenant_id", tenantID,
				"owner_actor_id", ownerActorID,
				"topic_key", sig,
				"error", expErr,
			)
		}
	}
}

// buildFallbackEditionBundle runs Layer 2-3 semantic clustering, active
// resolution eviction, suppression gating, hard quotas (<=5 curated Moments +
// overflow, 3-6 Ideas, <=3 Goal recommendations), and warm human-voice copy.
func (s *Service) buildFallbackEditionBundle(
	fabric *ContextFabric,
	refDayStr string,
	refDayEndUTC time.Time,
	slot string,
	now time.Time,
) (PersistedEditionBundle, []MomentItem, []TopicCluster) {
	locale := fabric.Locale
	c := pulseCopy(locale)
	tenantID := fabric.TenantID

	resolved := buildResolvedIndex(fabric)
	gate := buildSuppressionGate(fabric, now)
	signals := collectLayer1Signals(fabric, now)
	clusters := buildSemanticTopicClusters(signals, resolved, gate, now, 12)

	// Build candidate Moments from live Goals, Work Items, Real Commitments,
	// Compiled Memory, Anarlog Meeting Memos, Full-Dir Personal Wiki, Pocket Notes,
	// Bidirectional Conversations, Automations, and Mature Undercurrents.
	allMoments := buildLayer2Moments(fabric, clusters, resolved, gate, refDayEndUTC, now)

	// Separate curated top-5 (max 1 card per topic_signature per edition day) vs overflow.
	curated, overflow := partitionCuratedMoments(allMoments, MaxCuratedMomentsPerEdition)

	// Build 3-6 actionable Idea candidates from semantic clusters (evicted & suppressed!).
	ideaCandidates := buildIdeaCandidatesFromClusters(fabric, clusters, resolved, gate, now)

	// Build <=3 Goal recommendations (deduplicated against existing Goals & suppressed topics).
	goalRecs := computeDeterministicGoalRecommendationsWithGate(fabric.Goals, fabric.Ideas, fabric.WorkItems, fabric.RoutineRuns, fabric.WikiProposals, gate, locale, now)

	// Build warm active goal nudges.
	nudges := make(map[string]string, len(fabric.Goals))
	for _, g := range fabric.Goals {
		if g.Status == "active" && g.RecommendedNextStep != "" {
			nudges[g.ID] = g.RecommendedNextStep
		}
	}

	metrics := computeMomentsMetrics(fabric, now)
	focus := buildFocusPrioritiesLocalized(tenantID, fabric.Goals, fabric.WorkItems, fabric.Ideas, now, locale)
	headline := buildEditionHeadlineLocalized(slot, metrics, curated, locale)
	narration := buildEditionNarrationLocalized(slot, metrics, focus, curated, locale)
	highlights := buildEditionHighlightsLocalized(fabric.Goals, fabric.Ideas, curated, locale)

	// Ensure even fallback narration & headline satisfy anti-jargon guard.
	headline, _ = EnforceHumanVoice(headline, c.headlineQuiet)
	narration, _ = EnforceHumanVoice(narration, fmt.Sprintf(c.narrationQuiet, localizeGreetingWord(locale, slot)))

	bundle := PersistedEditionBundle{
		EditionDay:          refDayStr,
		Locale:              locale.String(),
		EditionSlot:         slot,
		Headline:            headline,
		SummaryNarration:    narration,
		Highlights:          highlights,
		CuratedCards:        curated,
		OverflowMoments:     overflow,
		IdeaSuggestions:     ideaCandidates,
		GoalRecommendations: goalRecs,
		ActiveGoalNudges:    nudges,
		GenerationSource:    GenerationSourceFallback,
		ModelPath:           "fallback",
		InputFingerprint:    computeMomentsFingerprint(slot, metrics, focus, curated),
		GeneratedAt:         now,
	}
	return bundle, overflow, clusters
}

func computeMomentsMetrics(fabric *ContextFabric, now time.Time) MomentsMetrics {
	m := MomentsMetrics{}
	if fabric == nil {
		return m
	}
	recencyCutoff := now.AddDate(0, 0, -30)
	for _, g := range fabric.Goals {
		if g.Status == "active" {
			m.ActiveGoals++
		}
		if g.ContractLocked {
			m.LockedContracts++
		}
		for _, cp := range g.Checkpoints {
			if cp.Verified {
				m.VerifiedCheckpoints++
			}
		}
	}
	for _, idea := range fabric.Ideas {
		if idea.Status == "fresh" {
			m.FreshIdeas++
		}
	}
	for _, wi := range fabric.WorkItems {
		if !wi.UpdatedAt.Time.UTC().Before(recencyCutoff) && workItemIsCompleted(wi.State, wi.Resolution.String) {
			m.CompletedWorkItems++
		}
	}
	for _, r := range fabric.RuleBook.Rules {
		if r.Status == proactive.RuleActive {
			m.ActiveProactiveRule++
		}
	}
	return m
}

func buildLayer2Moments(
	fabric *ContextFabric,
	clusters []TopicCluster,
	resolved *ResolvedIndex,
	gate *SuppressionGate,
	refDayEndUTC time.Time,
	now time.Time,
) []MomentItem {
	locale := fabric.Locale
	c := pulseCopy(locale)
	tenantID := fabric.TenantID
	recencyCutoff := now.AddDate(0, 0, -30)
	withinWindow := func(ts time.Time) bool {
		u := ts.UTC()
		return !u.After(refDayEndUTC) && !u.Before(recencyCutoff)
	}

	moments := make([]MomentItem, 0, 32)
	coveredWorkIDs := make(map[string]struct{})

	// 1. Real Commitments (memory_index.tracking_items - open only).
	for i, ti := range fabric.TrackingItems {
		if ti.Status != "open" || i >= 4 {
			continue
		}
		if resolved.IsResolved("tracking:"+ti.ID, ti.Content, ti.DueText) {
			continue
		}
		sig := computeSemanticTopicSignature(ti.Content, []string{"tracking:" + ti.ID}, nil)
		if suppressed, _ := gate.IsSuppressed(sig, []string{"tracking:" + ti.ID}, ti.Content, ti.DueText, "due_followup.tracking_"+ti.Kind); suppressed {
			continue
		}
		summary := c.momentTrackingOpenSummary
		dateStr := ti.UpdatedAt.Format(dateLayout)
		if ti.DueAt != nil {
			dateStr = ti.DueAt.Format(dateLayout)
			summary = fmt.Sprintf(c.momentTrackingDueSummary, firstNonEmpty(ti.DueText, dateStr))
		} else if ti.DueText != "" {
			summary = fmt.Sprintf(c.momentTrackingDueSummary, ti.DueText)
		}
		cat := "agent_work"
		if ti.DueAt != nil && !ti.DueAt.After(now.Add(24*time.Hour)) {
			cat = "needs_you"
		}
		moments = append(moments, MomentItem{
			Key:            "tracking:" + ti.ID,
			Category:       cat,
			Kind:           "work_running",
			Title:          truncateRunes(fmt.Sprintf(c.momentTrackingTitle, ti.Content), 160),
			Summary:        summary,
			Timestamp:      ti.UpdatedAt,
			SourceLabel:    c.sourceTrackingItems,
			SourceRef:      ti.ID,
			RoutePath:      fmt.Sprintf("/t/%s/dashboard", tenantID),
			TopicSignature: sig,
			EntityAnchors:  []string{"tracking:" + ti.ID},
			EvidenceRefs: []EvidenceItem{{
				Label: truncateRunes(ti.Content, 100),
				Kind:  "tracking_item",
				Ref:   ti.ID,
				Date:  dateStr,
			}},
			RecommendedAction: &MomentRecommendedAction{
				Label:      c.actionDelegate,
				ActionKind: "delegate",
				RoutePath:  fmt.Sprintf("/t/%s/dashboard", tenantID),
				RunPrompt:  ti.Content,
			},
			Proof: &MomentProof{
				Label:  c.momentTrackingProofLabel,
				Status: "open",
				Detail: firstNonEmpty(ti.DueText, dateStr),
			},
		})
	}

	// 2. Compiled Daily Memory Tomorrow Focus & Unresolved items (evicting anything resolved!).
	for i, focusItem := range fabric.CompiledMemory.TomorrowFocus {
		if i >= 2 || resolved.IsResolved("", focusItem, "") {
			continue
		}
		sig := computeSemanticTopicSignature(focusItem, nil, nil)
		if suppressed, _ := gate.IsSuppressed(sig, nil, focusItem, "", ""); suppressed {
			continue
		}
		evID := fmt.Sprintf("compiled_memory:focus_%d:%s", i, shortHash(focusItem))
		moments = append(moments, MomentItem{
			Key:            evID,
			Category:       "needs_you",
			Kind:           "idea_spark",
			Title:          truncateRunes(fmt.Sprintf(c.momentCompiledFocusTitle, focusItem), 160),
			Summary:        focusItem,
			Timestamp:      now,
			SourceLabel:    c.sourceCompiledMemory,
			SourceRef:      evID,
			RoutePath:      fmt.Sprintf("/t/%s/library/wiki", tenantID),
			TopicSignature: sig,
			EvidenceRefs: []EvidenceItem{{
				Label: truncateRunes(focusItem, 100),
				Kind:  "compiled_memory",
				Ref:   evID,
				Date:  now.Format(dateLayout),
			}},
			RecommendedAction: &MomentRecommendedAction{
				Label:      c.actionChat,
				ActionKind: "chat",
				RoutePath:  fmt.Sprintf("/t/%s/library/wiki", tenantID),
				RunPrompt:  focusItem,
			},
			Proof: &MomentProof{
				Label:  c.momentCompiledFocusProofLabel,
				Status: "recorded",
			},
		})
	}

	// 3. Goal checkpoints ready / verified & drifting goals.
	for _, g := range fabric.Goals {
		for _, cp := range g.Checkpoints {
			if cp.ReadyToVerify && cp.LinkedWorkItem != nil {
				coveredWorkIDs[cp.LinkedWorkItem.ID] = struct{}{}
				sig := computeSemanticTopicSignature(g.Title+" "+cp.Title, []string{"goal:" + g.ID}, nil)
				if suppressed, _ := gate.IsSuppressed(sig, []string{"goal:" + g.ID}, g.Title, cp.Title, ""); suppressed {
					continue
				}
				moments = append(moments, MomentItem{
					Key:            fmt.Sprintf("goal_cp_ready:%s:%s", g.ID, cp.ID),
					Category:       "needs_you",
					Kind:           "checkpoint_ready",
					Title:          truncateRunes(fmt.Sprintf("%s \u00b7 %s", g.Title, cp.Title), 160),
					Summary:        fmt.Sprintf(c.momentCheckpointReadySummary, cp.LinkedWorkItem.Title),
					Timestamp:      cp.LinkedWorkItem.UpdatedAt,
					SourceLabel:    c.sourceGoals,
					SourceRef:      g.ID,
					GoalID:         g.ID,
					RoutePath:      fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
					TopicSignature: sig,
					EntityAnchors:  []string{"goal:" + g.ID, "work_item:" + cp.LinkedWorkItem.ID},
					EvidenceRefs: []EvidenceItem{{
						Label: truncateRunes(cp.LinkedWorkItem.Title, 100),
						Kind:  "work_item",
						Ref:   cp.LinkedWorkItem.ID,
						Date:  cp.LinkedWorkItem.UpdatedAt.Format(dateLayout),
					}},
					RecommendedAction: &MomentRecommendedAction{
						Label:      c.actionVerify,
						ActionKind: "verify",
						RoutePath:  fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
					},
					Proof: &MomentProof{
						Label:  fmt.Sprintf(c.momentCheckpointReadyProofLabel, cp.LinkedWorkItem.Number),
						Status: "waiting_on_you",
						Detail: fmt.Sprintf(c.momentCheckpointReadyProofDetail, cp.Title),
					},
				})
			} else if cp.Verified {
				ts := g.UpdatedAt
				if cp.VerifiedAt != nil {
					ts = *cp.VerifiedAt
				}
				if !withinWindow(ts) {
					continue
				}
				sig := computeSemanticTopicSignature(g.Title+" "+cp.Title, []string{"goal:" + g.ID}, nil)
				moments = append(moments, MomentItem{
					Key:            fmt.Sprintf("goal_cp:%s:%s", g.ID, cp.ID),
					Category:       "goal_proof",
					Kind:           "goal_checkpoint",
					Title:          truncateRunes(fmt.Sprintf("%s \u00b7 %s", g.Title, cp.Title), 160),
					Summary:        firstNonEmpty(cp.EvidenceNote, fmt.Sprintf(c.momentCheckpointVerifiedSummary, g.ProgressPercent)),
					Timestamp:      ts,
					SourceLabel:    c.sourceGoals,
					SourceRef:      g.ID,
					GoalID:         g.ID,
					RoutePath:      fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
					TopicSignature: sig,
					EntityAnchors:  []string{"goal:" + g.ID},
					EvidenceRefs: []EvidenceItem{{
						Label: truncateRunes(cp.Title, 100),
						Kind:  "goal",
						Ref:   g.ID,
						Date:  ts.Format(dateLayout),
					}},
					RecommendedAction: &MomentRecommendedAction{
						Label:      c.actionOpen,
						ActionKind: "open",
						RoutePath:  fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
					},
					Proof: &MomentProof{
						Label:  c.momentContractRevLabel,
						Status: "verified",
						Detail: cp.EvidenceNote,
					},
				})
			}
		}
		if g.Status == "active" && (g.Health == "drifting" || g.Health == "waiting_on_you") {
			sig := computeSemanticTopicSignature(g.Title, []string{"goal:" + g.ID}, nil)
			if suppressed, _ := gate.IsSuppressed(sig, []string{"goal:" + g.ID}, g.Title, g.Outcome, ""); suppressed {
				continue
			}
			healthDesc := goalHealthSummaryTextLocalized(g, locale)
			moments = append(moments, MomentItem{
				Key:            "goal_drift:" + g.ID,
				Category:       "needs_you",
				Kind:           "goal_drift",
				Title:          truncateRunes(g.Title, 160),
				Summary:        firstNonEmpty(healthDesc, g.Outcome, c.momentGoalDriftFallback),
				Timestamp:      g.UpdatedAt,
				SourceLabel:    c.sourceGoals,
				SourceRef:      g.ID,
				GoalID:         g.ID,
				RoutePath:      fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
				TopicSignature: sig,
				EntityAnchors:  []string{"goal:" + g.ID},
				EvidenceRefs: []EvidenceItem{{
					Label: truncateRunes(g.Title, 100),
					Kind:  "goal",
					Ref:   g.ID,
					Date:  g.UpdatedAt.Format(dateLayout),
				}},
				RecommendedAction: &MomentRecommendedAction{
					Label:      c.actionChat,
					ActionKind: "chat",
					RoutePath:  fmt.Sprintf("/t/%s/goals?goal=%s", tenantID, g.ID),
				},
				Proof: &MomentProof{
					Label:  fmt.Sprintf(c.momentPercentComplete, g.ProgressPercent),
					Status: g.Health,
					Detail: fmt.Sprintf(c.momentGoalDriftDetail, localizeCadenceWord(locale, g.Cadence), firstNonEmpty(healthDesc, g.Health)),
				},
			})
		}
	}

	// 4. Anarlog Wave 1 Meetings + owner-private memos + is_self commitments.
	for i, m := range fabric.Meetings {
		if i >= 3 {
			break
		}
		mTitle := firstNonEmpty(m.Title, c.momentMeetingFallbackTitle)
		mSummary := firstNonEmpty(m.PrivateMemo, m.QuickNotes.Summary)
		if mSummary == "" && len(m.SelfCommitments) > 0 {
			mSummary = fmt.Sprintf(c.momentMeetingActionPrefix, strings.Join(m.SelfCommitments[:min(2, len(m.SelfCommitments))], " \u00b7 "))
		} else if mSummary == "" && len(m.QuickNotes.ActionItems) > 0 {
			mSummary = fmt.Sprintf(c.momentMeetingActionPrefix, strings.Join(m.QuickNotes.ActionItems[:min(2, len(m.QuickNotes.ActionItems))], " \u00b7 "))
		}
		if resolved.IsResolved("meeting:"+m.CaptureID, mTitle, mSummary) {
			continue
		}
		anchors := append([]string{"meeting:" + m.CaptureID}, m.ContactAnchors...)
		sig := computeSemanticTopicSignature(mTitle, anchors, nil)
		if suppressed, _ := gate.IsSuppressed(sig, anchors, mTitle, mSummary, ""); suppressed {
			continue
		}
		srcLabel := c.sourceMeetings
		evKind := "meeting"
		if m.PrivateMemo != "" {
			srcLabel = c.sourceMeetingMemo
			evKind = "meeting_memo"
		}
		moments = append(moments, MomentItem{
			Key:            "meeting:" + m.CaptureID,
			Category:       "agent_work",
			Kind:           "meeting_digest",
			Title:          truncateRunes(mTitle, 160),
			Summary:        truncateRunes(firstNonEmpty(mSummary, c.momentMeetingFallbackSummary), 480),
			Timestamp:      m.CreatedAt,
			SourceLabel:    srcLabel,
			SourceRef:      m.CaptureID,
			RoutePath:      fmt.Sprintf("/t/%s/library/meetings?entry=%s", tenantID, m.CaptureID),
			TopicSignature: sig,
			EntityAnchors:  anchors,
			EvidenceRefs: []EvidenceItem{{
				Label: truncateRunes(mTitle, 100),
				Kind:  evKind,
				Ref:   m.CaptureID,
				Date:  m.CreatedAt.Format(dateLayout),
			}},
			RecommendedAction: &MomentRecommendedAction{
				Label:      c.actionOpen,
				ActionKind: "open",
				RoutePath:  fmt.Sprintf("/t/%s/library/meetings?entry=%s", tenantID, m.CaptureID),
			},
			Proof: &MomentProof{
				Label:  c.momentLocalTranscript,
				Status: "archived",
			},
		})
	}

	// 5. Personal Wiki highlights wired directly into Moments (multi-paragraph digests!).
	wikiEmitted := 0
	for _, wp := range fabric.WikiPages {
		if wp.Directory == "daily" || wp.Directory == "weekly" || wikiEmitted >= 2 {
			continue
		}
		if !withinWindow(wp.UpdatedAt) {
			continue
		}
		if resolved.IsResolved("wiki:"+wp.DocumentID, wp.Title, wp.Digest) {
			continue
		}
		wikiRefs := append([]string{normalizeWikiPageKey(wp.PageKey)}, wp.LinkedPages...)
		wikiRefs = append(wikiRefs, wp.InferredRefs...)
		anchors := wikiRefAnchors(wikiRefs)
		sig := computeSemanticTopicSignature(wp.Title, anchors, wikiRefs)
		if suppressed, _ := gate.IsSuppressed(sig, anchors, wp.Title, wp.Digest, ""); suppressed {
			continue
		}
		moments = append(moments, MomentItem{
			Key:            "wiki:" + wp.DocumentID,
			Category:       "reflections",
			Kind:           "idea_spark",
			Title:          truncateRunes(wp.Title, 160),
			Summary:        truncateRunes(firstNonEmpty(wp.Digest, fmt.Sprintf(c.momentWikiNoteSummary, wp.PageKey)), 480),
			Timestamp:      wp.UpdatedAt,
			SourceLabel:    c.sourcePersonalWiki,
			SourceRef:      wp.DocumentID,
			RoutePath:      fmt.Sprintf("/t/%s/library/wiki", tenantID),
			TopicSignature: sig,
			EntityAnchors:  anchors,
			EvidenceRefs: []EvidenceItem{{
				Label: truncateRunes(wp.Title, 100),
				Kind:  "wiki",
				Ref:   wp.DocumentID,
				Date:  wp.UpdatedAt.Format(dateLayout),
			}},
			RecommendedAction: &MomentRecommendedAction{
				Label:      c.actionOpen,
				ActionKind: "open",
				RoutePath:  fmt.Sprintf("/t/%s/library/wiki", tenantID),
			},
			Proof: &MomentProof{
				Label:  c.momentWikiNoteProofLabel,
				Status: "recorded",
			},
		})
		wikiEmitted++
	}

	// 6. Active/waiting/failed Work Items (skipping resolved completions already covered).
	wiEmitted := 0
	for _, wi := range fabric.WorkItems {
		if wiEmitted >= 8 || workItemIsDismissedResolution(wi.State, wi.Resolution.String) {
			continue
		}
		titleClean, _ := lifealchemy.ScrubPermanent(wi.Title, 130)
		if titleClean == "" {
			continue
		}
		descClean, _ := lifealchemy.ScrubPermanent(stripLegacyGoalFooter(wi.Description), 240)
		kind := "work_running"
		cat := "agent_work"
		proofStatus := wi.State
		actionKind := "open"
		actionLabel := c.actionOpen
		actionHomeCat := ""
		switch {
		case workItemIsFailed(wi.State, wi.Resolution.String, wi.TaskExecutionStatus.String):
			kind = "work_failed"
			cat = "needs_you"
			proofStatus = "failed"
			actionKind = "review"
			actionLabel = c.actionReview
		case workItemIsCompleted(wi.State, wi.Resolution.String):
			if _, covered := coveredWorkIDs[wi.ID]; covered {
				continue
			}
			kind = "work_completed"
			cat = "agent_work"
			proofStatus = "verified"
		case wi.TaskExecutionStatus.String == "waiting_for_approval":
			cat = "needs_you"
			proofStatus = "waiting_for_approval"
			actionKind = "review"
			actionLabel = c.actionReview
		case wi.State == "waiting":
			cat = "needs_you"
			proofStatus = "waiting"
			actionKind = "review"
			actionLabel = c.actionReview
			actionHomeCat = "needs_you.waiting_work_item"
		}
		if cat != "needs_you" && !withinWindow(wi.UpdatedAt.Time) {
			continue
		}
		anchors := []string{"work_item:" + wi.ID}
		if wi.GoalID.Valid && wi.GoalID.String != "" {
			anchors = append(anchors, "goal:"+wi.GoalID.String)
		}
		sig := computeSemanticTopicSignature(titleClean, anchors, nil)
		if suppressed, _ := gate.IsSuppressed(sig, anchors, titleClean, descClean, actionHomeCat); suppressed {
			continue
		}
		summary := descClean
		if summary == "" {
			if wi.WaitReason.Valid && wi.WaitReason.String != "" {
				summary, _ = lifealchemy.ScrubPermanent(wi.WaitReason.String, 220)
			} else {
				summary = fmt.Sprintf(c.momentTaskSummary, wi.Number, localizeStateWord(locale, proofStatus), localizePriorityWord(locale, wi.Priority))
			}
		}
		moments = append(moments, MomentItem{
			Key:            "work_item:" + wi.ID,
			Category:       cat,
			Kind:           kind,
			Title:          titleClean,
			Summary:        summary,
			Timestamp:      wi.UpdatedAt.Time.UTC(),
			SourceLabel:    c.sourceWorkItems,
			SourceRef:      wi.ID,
			GoalID:         wi.GoalID.String,
			RoutePath:      fmt.Sprintf("/t/%s/dashboard/%s", tenantID, wi.ID),
			TopicSignature: sig,
			EntityAnchors:  anchors,
			EvidenceRefs: []EvidenceItem{{
				Label: fmt.Sprintf("#%d \u00b7 %s", wi.Number, titleClean),
				Kind:  "work_item",
				Ref:   wi.ID,
				Date:  wi.UpdatedAt.Time.UTC().Format(dateLayout),
			}},
			RecommendedAction: &MomentRecommendedAction{
				Label:      actionLabel,
				ActionKind: actionKind,
				RoutePath:  fmt.Sprintf("/t/%s/dashboard/%s", tenantID, wi.ID),
			},
			Proof: &MomentProof{
				Label:  fmt.Sprintf(c.momentTaskLabel, wi.Number),
				Status: proofStatus,
				Detail: fmt.Sprintf(c.momentTaskDetail, localizeStateWord(locale, proofStatus), localizePriorityWord(locale, wi.Priority)),
			},
		})
		wiEmitted++
	}

	// 7. Pending Wiki Proposals, Failed/Completed Automations, Pocket Notes, Bidirectional Chats, Fresh Ideas.
	for i, prop := range fabric.WikiProposals {
		if i >= 2 {
			continue
		}
		pt, _ := lifealchemy.ScrubPermanent(prop.Title, 120)
		if pt == "" {
			continue
		}
		pc, _ := lifealchemy.ScrubPermanent(prop.Content, 240)
		sig := computeSemanticTopicSignature(pt, []string{"wiki:" + normalizeWikiPageKey(prop.PageKey)}, []string{prop.PageKey})
		if suppressed, _ := gate.IsSuppressed(sig, []string{"wiki:" + normalizeWikiPageKey(prop.PageKey)}, pt, pc, ""); suppressed {
			continue
		}
		moments = append(moments, MomentItem{
			Key:            "wiki_proposal:" + prop.ID,
			Category:       "needs_you",
			Kind:           "checkpoint_ready",
			Title:          truncateRunes(fmt.Sprintf(c.momentWikiProposalTitle, pt), 160),
			Summary:        firstNonEmpty(pc, fmt.Sprintf(c.momentWikiProposalSummary, prop.PageKey)),
			Timestamp:      prop.CreatedAt.Time.UTC(),
			SourceLabel:    c.sourcePersonalWiki,
			SourceRef:      prop.ID,
			RoutePath:      fmt.Sprintf("/t/%s/library/wiki", tenantID),
			TopicSignature: sig,
			EvidenceRefs: []EvidenceItem{{
				Label: pt,
				Kind:  "wiki",
				Ref:   prop.PageKey,
				Date:  prop.CreatedAt.Time.UTC().Format(dateLayout),
			}},
			RecommendedAction: &MomentRecommendedAction{
				Label:      c.actionReview,
				ActionKind: "review",
				RoutePath:  fmt.Sprintf("/t/%s/library/wiki", tenantID),
			},
			Proof: &MomentProof{
				Label:  c.momentWikiProposalProofLabel,
				Status: "waiting_on_you",
			},
		})
	}

	for i, conv := range fabric.Conversations {
		if i >= 2 {
			break
		}
		if resolved.IsResolved("conversation:"+conv.LatestMsgID, firstLineOf(conv.Digest, 120), conv.Digest) {
			continue
		}
		roomName := firstNonEmpty(conv.RoomName, c.momentConversationFallbackRoom)
		sig := computeSemanticTopicSignature(firstLineOf(conv.Digest, 120), []string{"room:" + conv.RoomID}, nil)
		if suppressed, _ := gate.IsSuppressed(sig, []string{"room:" + conv.RoomID}, roomName, conv.Digest, ""); suppressed {
			continue
		}
		moments = append(moments, MomentItem{
			Key:            "conversation:" + conv.LatestMsgID,
			Category:       "reflections",
			Kind:           "pocket_reflection",
			Title:          truncateRunes(fmt.Sprintf(c.momentConversationTitle, truncateRunes(roomName, 60)), 160),
			Summary:        truncateRunes(conv.Digest, 360),
			Timestamp:      conv.LatestAt,
			SourceLabel:    c.sourceConversations,
			SourceRef:      conv.RoomID,
			RoutePath:      fmt.Sprintf("/t/%s/rooms/%s/chat", tenantID, conv.RoomID),
			TopicSignature: sig,
			EvidenceRefs: []EvidenceItem{{
				Label: truncateRunes(roomName, 80),
				Kind:  "conversation",
				Ref:   conv.RoomID,
				Date:  conv.LatestAt.Format(dateLayout),
			}},
			RecommendedAction: &MomentRecommendedAction{
				Label:      c.actionChat,
				ActionKind: "chat",
				RoutePath:  fmt.Sprintf("/t/%s/rooms/%s/chat", tenantID, conv.RoomID),
			},
			Proof: &MomentProof{
				Label:  c.momentConversationProofLabel,
				Status: "recorded",
			},
		})
	}

	// Score with curation focus boost, guideline preferences, and fatigue downranking.
	for i := range moments {
		base := scoreMomentItem(moments[i], now)
		boost, _ := gate.FocusAndGuidelineBoost(moments[i].TopicSignature, moments[i].Title, moments[i].Summary)
		moments[i].PriorityScore = base + boost
	}
	sort.SliceStable(moments, func(i, j int) bool {
		if moments[i].PriorityScore != moments[j].PriorityScore {
			return moments[i].PriorityScore > moments[j].PriorityScore
		}
		if moments[i].Timestamp.Equal(moments[j].Timestamp) {
			return moments[i].Key < moments[j].Key
		}
		return moments[i].Timestamp.After(moments[j].Timestamp)
	})
	_ = clusters
	return moments
}

// partitionCuratedMoments enforces the hard Moment quotas across the entire
// Moments response:
// - at most maxCurated (5) cards in the primary stream
// - at most 1 card per topic_signature per edition day across BOTH moments and overflow_moments
// - remaining distinct-topic items placed cleanly in overflow_moments.
func partitionCuratedMoments(items []MomentItem, maxCurated int) (curated []MomentItem, overflow []MomentItem) {
	if maxCurated <= 0 {
		maxCurated = MaxCuratedMomentsPerEdition
	}
	curated = make([]MomentItem, 0, min(len(items), maxCurated))
	overflow = make([]MomentItem, 0, max(0, len(items)-maxCurated))
	seenTopics := make(map[string]struct{}, len(items))
	seenKeys := make(map[string]struct{}, len(items))
	for _, item := range items {
		if _, dupKey := seenKeys[item.Key]; dupKey {
			continue
		}
		seenKeys[item.Key] = struct{}{}
		sig := strings.TrimSpace(item.TopicSignature)
		if sig == "" {
			sig = computeSemanticTopicSignature(item.Title, item.EntityAnchors, nil)
			item.TopicSignature = sig
		}
		if _, dupTopic := seenTopics[sig]; dupTopic {
			continue
		}
		seenTopics[sig] = struct{}{}
		if len(curated) < maxCurated {
			curated = append(curated, item)
			continue
		}
		if len(overflow) < MaxMomentsPerEdition-maxCurated {
			overflow = append(overflow, item)
		}
	}
	return curated, overflow
}

func buildIdeaCandidatesFromClusters(
	fabric *ContextFabric,
	clusters []TopicCluster,
	resolved *ResolvedIndex,
	gate *SuppressionGate,
	now time.Time,
) []candidateIdea {
	locale := fabric.Locale
	c := pulseCopy(locale)

	// Avoid duplicating active/paused Goals.
	activeGoalToks := make([]map[string]struct{}, 0, len(fabric.Goals))
	for _, g := range fabric.Goals {
		if g.Status == "active" || g.Status == "paused" {
			if toks := tokenizeSignalText(g.Title + " " + g.Outcome); len(toks) > 0 {
				activeGoalToks = append(activeGoalToks, toks)
			}
		}
	}
	dupGoal := func(text string) bool {
		toks := tokenizeSignalText(text)
		for _, gt := range activeGoalToks {
			if signalsStronglyDuplicate(toks, gt) {
				return true
			}
		}
		return false
	}

	candidates := make([]candidateIdea, 0, MaxDistilledIdeasPerEdition)
	for _, cl := range clusters {
		if len(candidates) >= MaxDistilledIdeasPerEdition {
			break
		}
		if resolved.IsResolved("", cl.CanonicalTitle, cl.Summary) {
			continue
		}
		if suppressed, _ := gate.IsSuppressed(cl.TopicSignature, cl.EntityAnchors, cl.CanonicalTitle, cl.Summary, ""); suppressed {
			continue
		}
		if dupGoal(cl.CanonicalTitle + " " + cl.Summary) {
			continue
		}

		origin := originKindForCluster(cl)
		sep := ", "
		if locale.IsChinese() {
			sep = "\u3001"
		}
		srcNames := make([]string, 0, len(cl.DistinctSources))
		for k := range cl.DistinctSources {
			srcNames = append(srcNames, localizeSourceKindWord(locale, k))
		}
		sort.Strings(srcNames)

		whyNow := fmt.Sprintf(c.ideaCrossSourceWhyNow, len(cl.Evidence), truncateRunes(strings.Join(srcNames, sep), 120))
		if len(cl.Signals) == 1 {
			sig := cl.Signals[0]
			switch sig.SourceKind {
			case "meeting", "meeting_memo":
				whyNow = fmt.Sprintf(c.ideaMeetingWhyOpen, sig.Date)
			case "pocket_note":
				whyNow = fmt.Sprintf(c.ideaPocketWhyNow, sig.Date)
			case "wiki":
				whyNow = c.ideaWikiSingleWhyNow
			case "wiki_proposal":
				whyNow = fmt.Sprintf(c.ideaWikiProposalWhyNow, sig.Evidence.Ref)
			case "conversation":
				whyNow = fmt.Sprintf(c.ideaConversationWhyNow, sig.Date)
			case "automation":
				whyNow = fmt.Sprintf(c.ideaAutomationWhyFailed, sig.Title)
			case "document":
				whyNow = fmt.Sprintf(c.ideaDocumentWhyNow, sig.Date)
			default:
				whyNow = firstNonEmpty(sig.Body, c.ideaWorkItemSummaryFallback)
			}
		}
		summary := firstNonEmpty(cl.Summary, fmt.Sprintf(c.ideaCrossSourceSummary, strings.Join(srcNames, sep)))
		firstStep := firstNonEmpty(cl.FirstStep, c.ideaCrossSourceFirstStep)
		runPrompt := buildDefaultRunPrompt(locale, cl.CanonicalTitle, firstStep)

		tags := []string{c.tagFollowUp}
		if len(cl.WikiPageRefs) > 0 {
			tags = append(tags, c.tagWiki)
		}
		if len(cl.DistinctSources) >= 2 {
			tags = append(tags, c.tagCrossSource)
		}

		sourceKey := "cluster:" + strings.TrimPrefix(cl.TopicSignature, "topic:")
		if len(cl.Signals) == 1 {
			sourceKey = cl.Signals[0].EvidenceID
		}
		candidates = append(candidates, candidateIdea{
			SourceKey:          truncateRunes(sourceKey, 160),
			OriginKind:         origin,
			Title:              truncateRunes(cl.CanonicalTitle, 140),
			Summary:            truncateRunes(summary, 600),
			WhyNow:             truncateRunes(whyNow, 400),
			SuggestedFirstStep: truncateRunes(firstStep, 320),
			Evidence:           cleanEvidence(cl.Evidence),
			Tags:               cleanTags(tags),
			Confidence:         clamp(cl.Score, 42, 98),
			SuggestionCategory: firstNonEmpty(cl.SuggestionCategory, "errand"),
			RunPrompt:          truncateRunes(runPrompt, 1200),
			TopicSignature:     cl.TopicSignature,
			EntityAnchors:      cl.EntityAnchors,
		})
	}
	return candidates
}

func originKindForCluster(cl TopicCluster) string {
	if _, hasWiki := cl.DistinctSources["wiki"]; hasWiki {
		return "wiki_collision"
	}
	if _, hasProp := cl.DistinctSources["wiki_proposal"]; hasProp {
		return "wiki_collision"
	}
	if _, hasMeeting := cl.DistinctSources["meeting_memo"]; hasMeeting {
		return "meeting"
	}
	if _, hasMeeting := cl.DistinctSources["meeting"]; hasMeeting {
		return "meeting"
	}
	if _, hasTracking := cl.DistinctSources["tracking_item"]; hasTracking {
		return "unmet_promise"
	}
	if _, hasWI := cl.DistinctSources["work_item"]; hasWI {
		return "unmet_promise"
	}
	if _, hasPocket := cl.DistinctSources["pocket_note"]; hasPocket {
		return "pocket_note"
	}
	return "local_pattern"
}

func buildDefaultRunPrompt(locale Locale, title, firstStep string) string {
	if locale.IsChinese() {
		return truncateRunes(fmt.Sprintf("\u5e2e\u6211\u63a8\u8fdb\u300c%s\u300d\uff1a%s", title, firstStep), 1200)
	}
	return truncateRunes(fmt.Sprintf("Help me move %q forward: %s", title, firstStep), 1200)
}
