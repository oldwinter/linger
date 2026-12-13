package lifealchemy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	dateLayout  = "2006-01-02"
	monthLayout = "2006-01"
)

var (
	monthKeyPattern  = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])$`)
	sourceRefPattern = regexp.MustCompile(`^[a-z0-9_.:/\-]{1,160}$`)
)

// Service orchestrates personal Life Waste Alchemy reads and deterministic
// ticket, slow-flashback, and silent 14-day undercurrent calculations.
type Service struct {
	pool    *pgxpool.Pool
	queries *store.Queries
	memory  MemoryReader
	logger  *slog.Logger
	nowFn   func() time.Time
}

// NewService constructs a Life Alchemy service backed by TeamHub Postgres and
// an optional personal MemoryReader.
func NewService(pool *pgxpool.Pool, memory MemoryReader, logger *slog.Logger) *Service {
	var q *store.Queries
	if pool != nil {
		q = store.New(pool)
	}
	return &Service{
		pool:    pool,
		queries: q,
		memory:  memory,
		logger:  logger,
		nowFn:   func() time.Time { return time.Now().UTC() },
	}
}

func (s *Service) nowUTC() time.Time {
	if s.nowFn != nil {
		return s.nowFn().UTC()
	}
	return time.Now().UTC()
}

// GetOverview returns the unified overview for Web and Mobile: recent monthly
// perforated ticket stubs (default 6 months, falling back to one zero-privacy
// sample preview stub when no real stubs exist yet), today's single quiet
// slow_flashback card, and the single 14-day undercurrent state ("collecting"
// whenever fewer than 14 distinct active days have accumulated).
func (s *Service) GetOverview(ctx context.Context, tenantID, ownerActorID string, input OverviewInput) (OverviewResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return OverviewResult{}, err
	}
	months := input.Months
	if months <= 0 {
		months = DefaultOverviewMonths
	}
	if months > MaxOverviewMonths {
		return OverviewResult{}, fmt.Errorf("%w: months must be between 1 and %d", ErrInvalidInput, MaxOverviewMonths)
	}
	now := s.nowUTC()
	refDay, err := parseOptionalDay(input.Day, now)
	if err != nil {
		return OverviewResult{}, err
	}
	refDayStr := refDay.Format(dateLayout)

	ticketRows, err := s.queries.ListLifeTicketsByOwner(ctx, store.ListLifeTicketsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    int32(months),
	})
	if err != nil {
		return OverviewResult{}, err
	}

	memEntries := s.fetchPeriodMemoryEntries(ctx, tenantID, ownerActorID)

	// Build trailing activity evidence count (single union query + memory dates).
	since := refDay.AddDate(0, 0, -(UndercurrentLookbackDays - 1))
	activityRows, err := s.queries.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		SinceDate:    toPGDate(since),
		SinceAt:      toPGTimestamptz(since),
	})
	if err != nil {
		return OverviewResult{}, err
	}
	dayCounts := buildTrailingDayCounts(activityRows, memEntries, since)
	evidenceDays := len(dayCounts)

	undercurrentRows, err := s.queries.ListLifeUndercurrentsByOwner(ctx, store.ListLifeUndercurrentsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    12,
	})
	if err != nil {
		return OverviewResult{}, err
	}
	undercurrent := selectUndercurrentSummary(undercurrentRows, evidenceDays)

	flashback, err := s.loadSlowFlashback(ctx, tenantID, ownerActorID, refDay, input.Redact, memEntries)
	if err != nil {
		return OverviewResult{}, err
	}

	if len(ticketRows) == 0 {
		sample := BuildSampleTicket(tenantID, ownerActorID, now)
		return OverviewResult{
			ReferenceDay:  refDayStr,
			Redacted:      input.Redact,
			SamplePreview: true,
			MaxTickets:    MaxTicketsPerOwner,
			Tickets:       []Ticket{sample},
			SlowFlashback: flashback,
			Undercurrent:  undercurrent,
		}, nil
	}

	tickets := make([]Ticket, 0, len(ticketRows))
	for _, row := range ticketRows {
		tickets = append(tickets, ticketFromRow(row, input.Redact))
	}

	return OverviewResult{
		ReferenceDay:  refDayStr,
		Redacted:      input.Redact,
		SamplePreview: false,
		MaxTickets:    MaxTicketsPerOwner,
		Tickets:       tickets,
		SlowFlashback: flashback,
		Undercurrent:  undercurrent,
	}, nil
}

// GenerateTicket deterministically compiles one monthly perforated receipt stub
// from the signed-in Human's own records (strictly excluding Agent memory
// journal logs), permanently scrubs secrets and filesystem paths before
// persistence, enforces MaxTicketsPerOwner, and silently updates trailing
// 14-day undercurrent observations.
func (s *Service) GenerateTicket(ctx context.Context, tenantID, ownerActorID string, input GenerateTicketInput) (Ticket, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return Ticket{}, err
	}
	now := s.nowUTC()
	monthKey, monthStart, monthEnd, err := resolveMonthRange(input.MonthKey, now)
	if err != nil {
		return Ticket{}, err
	}

	pocketNotes, err := s.queries.ListPocketNotesInDateRange(ctx, store.ListPocketNotesInDateRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartDate:    toPGDate(monthStart),
		EndDate:      toPGDate(monthEnd),
		LimitRows:    MaxSourceRowsPerKind,
	})
	if err != nil {
		return Ticket{}, err
	}
	workItems, err := s.queries.ListOwnerWorkItemsInRange(ctx, store.ListOwnerWorkItemsInRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(monthStart),
		EndAt:        toPGTimestamptz(monthEnd),
		LimitRows:    MaxSourceRowsPerKind,
	})
	if err != nil {
		return Ticket{}, err
	}
	trackingItems, err := s.queries.ListOwnerTrackingItemsInRange(ctx, store.ListOwnerTrackingItemsInRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartDate:    toPGDate(monthStart),
		EndDate:      toPGDate(monthEnd),
		LimitRows:    MaxSourceRowsPerKind,
	})
	if err != nil {
		return Ticket{}, err
	}
	meetings, err := s.queries.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(monthStart),
		EndAt:        toPGTimestamptz(monthEnd),
		LimitRows:    MaxSourceRowsPerKind,
	})
	if err != nil {
		return Ticket{}, err
	}

	memEntries := s.fetchPeriodMemoryEntries(ctx, tenantID, ownerActorID)
	dailyEntries, weeklyEntries := filterMemoryEntriesForRange(memEntries, monthStart, monthEnd)

	compiled := compileMonthlyTicket(
		monthKey,
		pocketNotes,
		workItems,
		trackingItems,
		meetings,
		dailyEntries,
		weeklyEntries,
	)

	statsBytes, err := json.Marshal(compiled.Stats)
	if err != nil {
		return Ticket{}, err
	}
	highlightsBytes, err := json.Marshal(compiled.Highlights)
	if err != nil {
		return Ticket{}, err
	}
	redactedHighlightsBytes, err := json.Marshal(compiled.RedactedHighlights)
	if err != nil {
		return Ticket{}, err
	}
	sourceRefsBytes, err := json.Marshal(compiled.SourceRefs)
	if err != nil {
		return Ticket{}, err
	}

	since := startOfUTCDay(now).AddDate(0, 0, -(UndercurrentLookbackDays - 1))
	activityRows, err := s.queries.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		SinceDate:    toPGDate(since),
		SinceAt:      toPGTimestamptz(since),
	})
	if err != nil {
		return Ticket{}, err
	}
	dayCounts := buildTrailingDayCounts(activityRows, memEntries, since)
	candidates := evaluateUndercurrentCandidates(dayCounts, compiled.Stats)

	var saved store.LifeTicket
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if err := q.LockLifeAlchemyOwner(ctx, store.LockLifeAlchemyOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); err != nil {
			return err
		}

		_, existingErr := q.GetLifeTicketByMonthForOwner(ctx, store.GetLifeTicketByMonthForOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			MonthKey:     monthKey,
		})
		if errors.Is(existingErr, pgx.ErrNoRows) {
			total, countErr := q.CountLifeTicketsByOwner(ctx, store.CountLifeTicketsByOwnerParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
			})
			if countErr != nil {
				return countErr
			}
			for total >= MaxTicketsPerOwner {
				if delErr := q.DeleteOldestLifeTicketForOwner(ctx, store.DeleteOldestLifeTicketForOwnerParams{
					TenantID:     tenantID,
					OwnerActorID: ownerActorID,
					KeepMonthKey: monthKey,
				}); delErr != nil {
					return delErr
				}
				total--
			}
		} else if existingErr != nil {
			return existingErr
		}

		row, upsertErr := q.UpsertLifeTicket(ctx, store.UpsertLifeTicketParams{
			ID:                     ids.New("lt"),
			TenantID:               tenantID,
			OwnerActorID:           ownerActorID,
			MonthKey:               monthKey,
			SerialNo:               compiled.SerialNo,
			Title:                  compiled.Title,
			RedactedTitle:          compiled.RedactedTitle,
			Subtitle:               compiled.Subtitle,
			StampKind:              compiled.StampKind,
			StatsJson:              statsBytes,
			HighlightsJson:         highlightsBytes,
			RedactedHighlightsJson: redactedHighlightsBytes,
			SourceRefsJson:         sourceRefsBytes,
			RedactionCount:         int32(compiled.RedactionCount),
			FlippedNote:            "",
			GeneratedAt:            toPGTimestamptz(now),
		})
		if upsertErr != nil {
			return upsertErr
		}
		saved = row

		for _, cand := range candidates {
			sigBytes, sigErr := json.Marshal(cand.Signal)
			if sigErr != nil {
				return sigErr
			}
			status := StatusCollecting
			if cand.EvidenceDays >= cand.RequiredDays {
				status = StatusSurfaced
			}
			if _, upErr := q.UpsertLifeUndercurrentObservation(ctx, store.UpsertLifeUndercurrentObservationParams{
				ID:              ids.New("lue"),
				TenantID:        tenantID,
				OwnerActorID:    ownerActorID,
				PatternKey:      cand.PatternKey,
				Title:           cand.Title,
				Hypothesis:      cand.Hypothesis,
				EvidenceSummary: cand.EvidenceSummary,
				SignalJson:      sigBytes,
				EvidenceDays:    int32(cand.EvidenceDays),
				RequiredDays:    int32(cand.RequiredDays),
				Status:          status,
				StartedAt:       pgtype.Timestamptz{},
				EndsAt:          pgtype.Timestamptz{},
			}); upErr != nil {
				return upErr
			}
		}
		return nil
	})
	if err != nil {
		return Ticket{}, err
	}
	return ticketFromRow(saved, input.Redact), nil
}

// UpdateTicket updates the back-of-stub reflection note or stamp emblem for one
// ticket strictly owned by ownerActorID in tenantID.
func (s *Service) UpdateTicket(ctx context.Context, tenantID, ownerActorID, ticketID string, input UpdateTicketInput) (Ticket, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return Ticket{}, err
	}
	ticketID = strings.TrimSpace(ticketID)
	if ticketID == "" {
		return Ticket{}, fmt.Errorf("%w: ticket_id is required", ErrInvalidInput)
	}
	if input.FlippedNote == nil && input.StampKind == nil {
		return Ticket{}, fmt.Errorf("%w: at least one field must be provided", ErrInvalidInput)
	}

	var nextNote *string
	if input.FlippedNote != nil {
		cleaned, err := ValidateAndScrubUserText(*input.FlippedNote, MaxFlippedNoteRunes)
		if err != nil {
			return Ticket{}, err
		}
		nextNote = &cleaned
	}
	var nextStamp *string
	if input.StampKind != nil {
		stamp := strings.TrimSpace(*input.StampKind)
		if !isValidStampKind(stamp) {
			return Ticket{}, fmt.Errorf("%w: unsupported stamp_kind", ErrInvalidInput)
		}
		nextStamp = &stamp
	}

	var updated store.LifeTicket
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		existing, err := q.GetLifeTicketByIDForOwner(ctx, store.GetLifeTicketByIDForOwnerParams{
			ID:           ticketID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		})
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			return err
		}
		note := existing.FlippedNote
		if nextNote != nil {
			preserveRedacted := false
			if input.Redact && strings.TrimSpace(existing.FlippedNote) != "" {
				projectedExisting, _ := projectText(existing.FlippedNote, MaxFlippedNoteRunes, true)
				if *nextNote == projectedExisting {
					preserveRedacted = true
				}
			}
			if !preserveRedacted {
				note = *nextNote
			}
		}
		stamp := existing.StampKind
		if nextStamp != nil {
			stamp = *nextStamp
		}
		row, err := q.UpdateLifeTicketAnnotation(ctx, store.UpdateLifeTicketAnnotationParams{
			ID:           ticketID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			FlippedNote:  note,
			StampKind:    stamp,
		})
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			return err
		}
		updated = row
		return nil
	})
	if err != nil {
		return Ticket{}, err
	}
	return ticketFromRow(updated, input.Redact), nil
}

// RecordFlashbackAction skips today's slow flashback or appends a permanently
// secret- and path-scrubbed line into today's Pocket Note.
func (s *Service) RecordFlashbackAction(ctx context.Context, tenantID, ownerActorID string, input FlashbackActionInput) (FlashbackActionResult, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return FlashbackActionResult{}, err
	}
	ref := strings.TrimSpace(input.SourceRef)
	if !sourceRefPattern.MatchString(ref) {
		return FlashbackActionResult{}, fmt.Errorf("%w: source_ref is invalid", ErrInvalidInput)
	}
	action := strings.TrimSpace(input.Action)
	if action != FlashbackActionSkip && action != FlashbackActionSaveNote {
		return FlashbackActionResult{}, fmt.Errorf("%w: action must be skip or save_note", ErrInvalidInput)
	}
	refDay, err := parseOptionalDay(input.FlashbackDate, s.nowUTC())
	if err != nil {
		return FlashbackActionResult{}, err
	}

	var scrubbedExcerpt string
	if action == FlashbackActionSaveNote && strings.TrimSpace(input.NoteExcerpt) != "" {
		cleaned, valErr := ValidateAndScrubUserText(input.NoteExcerpt, MaxFlashbackExcerptRunes)
		if valErr != nil {
			return FlashbackActionResult{}, valErr
		}
		scrubbedExcerpt = cleaned
	}

	savedToPocket := false
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if err := q.LockLifeAlchemyOwner(ctx, store.LockLifeAlchemyOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); err != nil {
			return err
		}
		if err := q.UpsertLifeFlashbackDismissal(ctx, store.UpsertLifeFlashbackDismissalParams{
			TenantID:      tenantID,
			OwnerActorID:  ownerActorID,
			FlashbackDate: toPGDate(refDay),
			SourceRef:     ref,
			Action:        action,
		}); err != nil {
			return err
		}
		if action == FlashbackActionSaveNote && scrubbedExcerpt != "" {
			line := fmt.Sprintf("- [Echo %s] %s", refDay.Format(dateLayout), scrubbedExcerpt)
			existingNotes, listErr := q.ListPocketNotesInDateRange(ctx, store.ListPocketNotesInDateRangeParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
				StartDate:    toPGDate(refDay),
				EndDate:      toPGDate(refDay.AddDate(0, 0, 1)),
				LimitRows:    1,
			})
			if listErr != nil {
				return listErr
			}
			body := line
			if len(existingNotes) > 0 && strings.TrimSpace(existingNotes[0].Body) != "" {
				prev := strings.TrimRight(existingNotes[0].Body, "\n")
				if strings.Contains(prev, line) {
					savedToPocket = true
					return nil
				}
				candidateBody := prev + "\n" + line
				if utf8.RuneCountInString(candidateBody) <= MaxPocketNoteRunes {
					body = candidateBody
				} else {
					body = truncateRunes(candidateBody, MaxPocketNoteRunes)
				}
			}
			if _, upErr := q.UpsertPocketNote(ctx, store.UpsertPocketNoteParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
				NoteDate:     toPGDate(refDay),
				Body:         body,
			}); upErr != nil {
				return upErr
			}
			savedToPocket = true
		}
		return nil
	})
	if err != nil {
		return FlashbackActionResult{}, err
	}
	return FlashbackActionResult{
		SourceRef:     ref,
		Action:        action,
		FlashbackDate: refDay.Format(dateLayout),
		SavedToPocket: savedToPocket,
	}, nil
}

// ApplyUndercurrentAction applies a quiet, zero-penalty action ("try",
// "dismiss", or "mute") to one experiment strictly owned by ownerActorID.
// Muting and dismissing are always permitted; starting "try" before 14 evidence
// days have accumulated fails with ErrUndercurrentLocked (HTTP 409).
func (s *Service) ApplyUndercurrentAction(ctx context.Context, tenantID, ownerActorID, experimentID string, input UndercurrentActionInput) (UndercurrentExperiment, error) {
	if err := requireOwner(tenantID, ownerActorID); err != nil {
		return UndercurrentExperiment{}, err
	}
	experimentID = strings.TrimSpace(experimentID)
	if experimentID == "" {
		return UndercurrentExperiment{}, fmt.Errorf("%w: experiment_id is required", ErrInvalidInput)
	}
	var targetStatus string
	switch strings.TrimSpace(input.Action) {
	case UndercurrentActionTry:
		targetStatus = StatusTrying
	case UndercurrentActionDismiss:
		targetStatus = StatusDismissed
	case UndercurrentActionMute:
		targetStatus = StatusMuted
	default:
		return UndercurrentExperiment{}, fmt.Errorf("%w: action must be try, dismiss, or mute", ErrInvalidInput)
	}

	updateNote := false
	feedbackNote := ""
	if input.FeedbackNote != nil {
		cleaned, err := ValidateAndScrubUserText(*input.FeedbackNote, MaxFeedbackNoteRunes)
		if err != nil {
			return UndercurrentExperiment{}, err
		}
		updateNote = true
		feedbackNote = cleaned
	}

	now := s.nowUTC()
	trialEnds := now.AddDate(0, 0, UndercurrentTrialDays)
	row, err := s.queries.ApplyLifeUndercurrentAction(ctx, store.ApplyLifeUndercurrentActionParams{
		ID:           experimentID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Status:       targetStatus,
		NowAt:        toPGTimestamptz(now),
		TrialEndsAt:  toPGTimestamptz(trialEnds),
		UpdateNote:   updateNote,
		FeedbackNote: feedbackNote,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			if _, getErr := s.queries.GetLifeUndercurrentByIDForOwner(ctx, store.GetLifeUndercurrentByIDForOwnerParams{
				ID:           experimentID,
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
			}); getErr == nil {
				return UndercurrentExperiment{}, ErrUndercurrentLocked
			}
			return UndercurrentExperiment{}, ErrNotFound
		}
		return UndercurrentExperiment{}, err
	}
	return undercurrentFromRow(row), nil
}

func (s *Service) loadSlowFlashback(
	ctx context.Context,
	tenantID, ownerActorID string,
	refDay time.Time,
	redact bool,
	memEntries []memoryclient.MemoryEntry,
) (*SlowFlashback, error) {
	dismissedList, err := s.queries.ListLifeFlashbackDismissalsForDate(ctx, store.ListLifeFlashbackDismissalsForDateParams{
		TenantID:      tenantID,
		OwnerActorID:  ownerActorID,
		FlashbackDate: toPGDate(refDay),
	})
	if err != nil {
		return nil, err
	}
	dismissed := make(map[string]struct{}, len(dismissedList))
	for _, r := range dismissedList {
		dismissed[r] = struct{}{}
	}

	cutoff := refDay.AddDate(0, 0, -MinFlashbackAgeDays)
	pocketRows, err := s.queries.ListPocketNotesOlderThanDate(ctx, store.ListPocketNotesOlderThanDateParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		MaxDate:      toPGDate(cutoff),
		LimitRows:    120,
	})
	if err != nil {
		return nil, err
	}

	earliest := refDay.AddDate(-2, 0, 0)
	meetingRows, err := s.queries.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		StartAt:      toPGTimestamptz(earliest),
		EndAt:        toPGTimestamptz(cutoff.AddDate(0, 0, 1)),
		LimitRows:    80,
	})
	if err != nil {
		return nil, err
	}

	candidates := make([]flashbackCandidate, 0, len(pocketRows)+len(meetingRows)+len(memEntries))
	for _, note := range pocketRows {
		if !note.NoteDate.Valid {
			continue
		}
		d := startOfUTCDay(note.NoteDate.Time)
		ref := "pocket_note:" + d.Format(dateLayout)
		if _, skip := dismissed[ref]; skip {
			continue
		}
		line := firstProseLine(note.Body)
		if line == "" {
			continue
		}
		candidates = append(candidates, flashbackCandidate{
			SourceRef:  ref,
			SourceKind: SourcePocketNote,
			Date:       d,
			RawExcerpt: line,
		})
	}
	for _, entry := range memEntries {
		if entry.Date == nil {
			continue
		}
		d := startOfUTCDay(entry.Date.Time)
		if d.After(cutoff) {
			continue
		}
		var kind string
		switch string(entry.Kind) {
		case "daily":
			kind = SourceDailyReport
		case "weekly":
			kind = SourceWeeklyReport
		default:
			continue
		}
		ref := fmt.Sprintf("memory:%s:%s", kind, d.Format(dateLayout))
		if _, skip := dismissed[ref]; skip {
			continue
		}
		raw := strings.TrimSpace(entry.Summary)
		if raw == "" {
			raw = firstProseLine(entry.Content)
		}
		if raw == "" {
			continue
		}
		candidates = append(candidates, flashbackCandidate{
			SourceRef:  ref,
			SourceKind: kind,
			Date:       d,
			RawTitle:   entry.Title,
			RawExcerpt: raw,
		})
	}
	for _, m := range meetingRows {
		if !m.CreatedAt.Valid {
			continue
		}
		d := startOfUTCDay(m.CreatedAt.Time)
		if d.After(cutoff) {
			continue
		}
		title := strings.TrimSpace(m.Title)
		if title == "" {
			continue
		}
		ref := "meeting:" + m.ID
		if _, skip := dismissed[ref]; skip {
			continue
		}
		candidates = append(candidates, flashbackCandidate{
			SourceRef:  ref,
			SourceKind: SourceMeeting,
			Date:       d,
			RawTitle:   title,
			RawExcerpt: title,
		})
	}

	return pickBestFlashback(candidates, refDay, redact), nil
}

func selectUndercurrentSummary(rows []store.LifeUndercurrentExperiment, liveEvidenceDays int) UndercurrentSummary {
	effectiveDays := liveEvidenceDays
	for _, r := range rows {
		if int(r.EvidenceDays) > effectiveDays {
			effectiveDays = int(r.EvidenceDays)
		}
	}
	if effectiveDays < UndercurrentRequiredDays {
		return UndercurrentSummary{
			Status:       StatusCollecting,
			EvidenceDays: effectiveDays,
			RequiredDays: UndercurrentRequiredDays,
		}
	}

	// Priority: trying -> surfaced -> muted/dismissed (silent, no card emitted).
	for _, want := range []string{StatusTrying, StatusSurfaced} {
		for _, r := range rows {
			if r.Status == want && int(r.EvidenceDays) >= int(r.RequiredDays) {
				exp := undercurrentFromRow(r)
				return UndercurrentSummary{
					Status:       exp.Status,
					EvidenceDays: max(effectiveDays, exp.EvidenceDays),
					RequiredDays: exp.RequiredDays,
					Experiment:   &exp,
				}
			}
		}
	}
	for _, r := range rows {
		if r.Status == StatusMuted {
			return UndercurrentSummary{
				Status:       StatusMuted,
				EvidenceDays: effectiveDays,
				RequiredDays: UndercurrentRequiredDays,
			}
		}
	}
	for _, r := range rows {
		if r.Status == StatusDismissed {
			return UndercurrentSummary{
				Status:       StatusDismissed,
				EvidenceDays: effectiveDays,
				RequiredDays: UndercurrentRequiredDays,
			}
		}
	}
	return UndercurrentSummary{
		Status:       StatusCollecting,
		EvidenceDays: effectiveDays,
		RequiredDays: UndercurrentRequiredDays,
	}
}

func (s *Service) fetchPeriodMemoryEntries(ctx context.Context, tenantID, ownerActorID string) []memoryclient.MemoryEntry {
	if s.memory == nil {
		return nil
	}
	out := make([]memoryclient.MemoryEntry, 0, 64)
	for _, kindVal := range []string{"daily", "weekly"} {
		k := kindVal
		limit := 60
		page, err := s.memory.ListPersonalMemoryEntries(ctx, tenantID, ownerActorID, &k, nil, &limit)
		if err != nil {
			if s.logger != nil {
				s.logger.Debug("lifealchemy: optional personal memory read skipped", "kind", kindVal, "error", err)
			}
			continue
		}
		out = append(out, page.Items...)
	}
	return out
}

func filterMemoryEntriesForRange(entries []memoryclient.MemoryEntry, start, end time.Time) (daily, weekly []memoryclient.MemoryEntry) {
	for _, entry := range entries {
		if entry.Date == nil {
			continue
		}
		d := startOfUTCDay(entry.Date.Time)
		if d.Before(start) || !d.Before(end) {
			continue
		}
		switch string(entry.Kind) {
		case "daily":
			daily = append(daily, entry)
		case "weekly":
			weekly = append(weekly, entry)
		}
	}
	return daily, weekly
}

type compiledTicket struct {
	SerialNo           string
	Title              string
	RedactedTitle      string
	Subtitle           string
	StampKind          string
	Stats              Stats
	Highlights         []Highlight
	RedactedHighlights []Highlight
	SourceRefs         []SourceRef
	RedactionCount     int
}

func compileMonthlyTicket(
	monthKey string,
	pocketNotes []store.ListPocketNotesInDateRangeRow,
	workItems []store.ListOwnerWorkItemsInRangeRow,
	trackingItems []store.ListOwnerTrackingItemsInRangeRow,
	meetings []store.ListOwnerFinalizedMeetingsInRangeRow,
	dailyEntries []memoryclient.MemoryEntry,
	weeklyEntries []memoryclient.MemoryEntry,
) compiledTicket {
	activeDaySet := make(map[string]struct{}, 31)
	redactionCount := 0
	type pair struct {
		plain    Highlight
		redacted Highlight
	}
	pairs := make([]pair, 0, MaxHighlightsPerTicket)
	refs := make([]SourceRef, 0, MaxSourceRefsPerTicket)
	seenRefs := make(map[string]struct{}, MaxSourceRefsPerTicket)
	seq := 0

	addRef := func(kind, date, ref string) {
		if len(refs) >= MaxSourceRefsPerTicket || ref == "" {
			return
		}
		if _, dup := seenRefs[ref]; dup {
			return
		}
		seenRefs[ref] = struct{}{}
		refs = append(refs, SourceRef{
			SourceKind: kind,
			SourceDate: date,
			SourceRef:  ref,
		})
	}

	addHighlight := func(raw, sourceKind, sourceDate, ref string) {
		addRef(sourceKind, sourceDate, ref)
		if len(pairs) >= MaxHighlightsPerTicket {
			return
		}
		line := firstProseLine(raw)
		if line == "" {
			return
		}
		perm, permCount := ScrubPermanent(line, MaxHighlightRunes)
		if perm == "" {
			return
		}
		share, shareCount := RedactForShare(perm, MaxHighlightRunes)
		redactionCount += permCount + shareCount
		seq++
		id := fmt.Sprintf("hl_%s_%02d", strings.ReplaceAll(monthKey, "-", ""), seq)
		pairs = append(pairs, pair{
			plain: Highlight{
				ID:         id,
				Text:       perm,
				SourceKind: sourceKind,
				SourceDate: sourceDate,
				SourceRef:  ref,
			},
			redacted: Highlight{
				ID:         id,
				Text:       share,
				SourceKind: sourceKind,
				SourceDate: sourceDate,
				SourceRef:  ref,
			},
		})
	}

	for _, entry := range weeklyEntries {
		if entry.Date == nil {
			continue
		}
		ds := startOfUTCDay(entry.Date.Time).Format(dateLayout)
		activeDaySet[ds] = struct{}{}
		text := strings.TrimSpace(entry.Summary)
		if text == "" {
			text = entry.Content
		}
		addHighlight(text, SourceWeeklyReport, ds, "memory:weekly_report:"+ds)
	}

	for _, entry := range dailyEntries {
		if entry.Date == nil {
			continue
		}
		ds := startOfUTCDay(entry.Date.Time).Format(dateLayout)
		activeDaySet[ds] = struct{}{}
		text := strings.TrimSpace(entry.Summary)
		if text == "" {
			text = entry.Content
		}
		addHighlight(text, SourceDailyReport, ds, "memory:daily_report:"+ds)
	}

	for _, note := range pocketNotes {
		if !note.NoteDate.Valid {
			continue
		}
		ds := startOfUTCDay(note.NoteDate.Time).Format(dateLayout)
		activeDaySet[ds] = struct{}{}
		addHighlight(note.Body, SourcePocketNote, ds, "pocket_note:"+ds)
	}

	tasksResolved := 0
	for _, wi := range workItems {
		if wi.UpdatedAt.Valid {
			activeDaySet[startOfUTCDay(wi.UpdatedAt.Time).Format(dateLayout)] = struct{}{}
		}
		if wi.State == "resolved" && wi.Resolution.Valid && wi.Resolution.String == "completed" {
			tasksResolved++
			ds := monthKey + "-01"
			if wi.UpdatedAt.Valid {
				ds = startOfUTCDay(wi.UpdatedAt.Time).Format(dateLayout)
			}
			addHighlight(wi.Title, SourceWorkItem, ds, "work_item:"+wi.ID)
		}
	}

	trackingDone := 0
	for _, ti := range trackingItems {
		if ti.SourceDate.Valid {
			activeDaySet[startOfUTCDay(ti.SourceDate.Time).Format(dateLayout)] = struct{}{}
		}
		if ti.Status == "done" {
			trackingDone++
			ds := monthKey + "-01"
			if ti.SourceDate.Valid {
				ds = startOfUTCDay(ti.SourceDate.Time).Format(dateLayout)
			}
			addHighlight(ti.Content, SourceTrackingItem, ds, "tracking_item:"+ti.ID)
		}
	}

	for _, m := range meetings {
		ds := monthKey + "-01"
		if m.CreatedAt.Valid {
			ds = startOfUTCDay(m.CreatedAt.Time).Format(dateLayout)
			activeDaySet[ds] = struct{}{}
		}
		addRef(SourceMeeting, ds, "meeting:"+m.ID)
		if strings.TrimSpace(m.Title) != "" {
			addHighlight(m.Title, SourceMeeting, ds, "meeting:"+m.ID)
		}
	}

	sort.SliceStable(pairs, func(i, j int) bool {
		if pairs[i].plain.SourceDate != pairs[j].plain.SourceDate {
			return pairs[i].plain.SourceDate > pairs[j].plain.SourceDate
		}
		return pairs[i].plain.ID < pairs[j].plain.ID
	})

	highlights := make([]Highlight, 0, len(pairs))
	redactedHighlights := make([]Highlight, 0, len(pairs))
	for _, p := range pairs {
		highlights = append(highlights, p.plain)
		redactedHighlights = append(redactedHighlights, p.redacted)
	}

	stats := Stats{
		ActiveDays:    min(len(activeDaySet), 31),
		DailyReports:  len(dailyEntries),
		WeeklyReports: len(weeklyEntries),
		PocketNotes:   len(pocketNotes),
		Meetings:      len(meetings),
		TasksResolved: tasksResolved,
		TrackingDone:  trackingDone,
	}

	stamp := chooseMonthlyStamp(stats)
	title, redactedTitle, subtitle := chooseMonthlyCopy(monthKey, stats)
	serialNo := fmt.Sprintf("LX-%s-%02d", strings.ReplaceAll(monthKey, "-", ""), max(1, stats.ActiveDays))

	return compiledTicket{
		SerialNo:           serialNo,
		Title:              title,
		RedactedTitle:      redactedTitle,
		Subtitle:           subtitle,
		StampKind:          stamp,
		Stats:              stats,
		Highlights:         highlights,
		RedactedHighlights: redactedHighlights,
		SourceRefs:         refs,
		RedactionCount:     redactionCount,
	}
}

func chooseMonthlyStamp(s Stats) string {
	switch {
	case s.TasksResolved+s.TrackingDone >= 10:
		return StampSpark
	case s.Meetings >= 8:
		return StampCompass
	case s.PocketNotes >= 12:
		return StampLantern
	case s.DailyReports+s.WeeklyReports >= 10:
		return StampArchive
	case s.ActiveDays >= 5:
		return StampSprout
	default:
		return StampPaper
	}
}

func chooseMonthlyCopy(monthKey string, s Stats) (title, redactedTitle, subtitle string) {
	total := s.PocketNotes + s.Meetings + s.TasksResolved + s.TrackingDone + s.DailyReports + s.WeeklyReports
	redactedTitle = fmt.Sprintf("Month receipt · %s", monthKey)
	switch {
	case total == 0:
		t := fmt.Sprintf("Blank stub · %s", monthKey)
		return t, t, "Quiet month on record. Notes, recaps, and finished items gather here."
	case s.TasksResolved+s.TrackingDone >= s.Meetings && s.TasksResolved+s.TrackingDone >= 6:
		return fmt.Sprintf("Steady closure · %s", monthKey), redactedTitle, fmt.Sprintf("%d finished items across %d recorded days.", s.TasksResolved+s.TrackingDone, s.ActiveDays)
	case s.Meetings >= 6:
		return fmt.Sprintf("Shared rooms · %s", monthKey), redactedTitle, fmt.Sprintf("%d meetings paired with %d Pocket Notes.", s.Meetings, s.PocketNotes)
	case s.PocketNotes >= 6:
		return fmt.Sprintf("Margin notes · %s", monthKey), redactedTitle, fmt.Sprintf("%d Pocket Notes gathered over %d days.", s.PocketNotes, s.ActiveDays)
	default:
		return redactedTitle, redactedTitle, fmt.Sprintf("%d fragments distilled from %d recorded days.", total, s.ActiveDays)
	}
}

type undercurrentCandidate struct {
	PatternKey      string
	Title           string
	Hypothesis      string
	EvidenceSummary string
	Signal          UndercurrentSignal
	EvidenceDays    int
	RequiredDays    int
}

func buildTrailingDayCounts(rows []store.ListOwnerActivityDatesSinceRow, entries []memoryclient.MemoryEntry, since time.Time) map[string]int {
	counts := make(map[string]int, len(rows))
	for _, r := range rows {
		if r.ActivityDate.Valid {
			d := startOfUTCDay(r.ActivityDate.Time)
			if !d.Before(since) {
				counts[d.Format(dateLayout)] += int(r.EventCount)
			}
		}
	}
	for _, entry := range entries {
		if entry.Date == nil {
			continue
		}
		d := startOfUTCDay(entry.Date.Time)
		if !d.Before(since) {
			counts[d.Format(dateLayout)]++
		}
	}
	return counts
}

func evaluateUndercurrentCandidates(dayCounts map[string]int, stats Stats) []undercurrentCandidate {
	evidenceDays := len(dayCounts)
	if evidenceDays == 0 {
		return nil
	}

	weekdayCounts := [7]int{}
	totalEvents := 0
	for ds, cnt := range dayCounts {
		parsed, err := time.Parse(dateLayout, ds)
		if err != nil {
			continue
		}
		weekdayCounts[parsed.Weekday()] += cnt
		totalEvents += cnt
	}

	peakDay := time.Monday
	peakVal := -1
	for wd := time.Sunday; wd <= time.Saturday; wd++ {
		if weekdayCounts[wd] > peakVal {
			peakVal = weekdayCounts[wd]
			peakDay = wd
		}
	}
	ratio := 0.0
	if totalEvents > 0 {
		ratio = math.Round((float64(peakVal)/float64(totalEvents))*100) / 100
	}

	candidates := make([]undercurrentCandidate, 0, 2)
	rCopy := ratio
	candidates = append(candidates, undercurrentCandidate{
		PatternKey: "weekly_rhythm_peak",
		Title:      fmt.Sprintf("%ss carry the densest trace", peakDay.String()),
		Hypothesis: fmt.Sprintf("Across %d recorded days, %s holds the largest share of your notes and finished items. Worth leaving one quiet block on that day.", evidenceDays, peakDay.String()),
		EvidenceSummary: fmt.Sprintf(
			"%d of %d trailing entries (%.0f%%) landed on %ss across %d evidence days.",
			peakVal,
			totalEvents,
			ratio*100,
			peakDay.String(),
			evidenceDays,
		),
		Signal: UndercurrentSignal{
			Metric:       "weekday_share",
			RequiredDays: UndercurrentRequiredDays,
			EvidenceDays: evidenceDays,
			Ratio:        &rCopy,
			PeakLabel:    peakDay.String(),
		},
		EvidenceDays: evidenceDays,
		RequiredDays: UndercurrentRequiredDays,
	})

	finished := stats.TasksResolved + stats.TrackingDone
	if stats.PocketNotes >= 4 && finished >= 3 {
		finishRatio := math.Round((float64(finished)/float64(stats.PocketNotes))*100) / 100
		fr := finishRatio
		candidates = append(candidates, undercurrentCandidate{
			PatternKey: "notes_to_closure_ratio",
			Title:      "Short notes cluster near finished work",
			Hypothesis: "Days with brief Pocket Notes often overlap with completed tasks. Keeping notes short before wrapping up may make handoffs lighter.",
			EvidenceSummary: fmt.Sprintf(
				"%d Pocket Notes alongside %d finished items in the latest stub window.",
				stats.PocketNotes,
				finished,
			),
			Signal: UndercurrentSignal{
				Metric:       "closure_per_note",
				RequiredDays: UndercurrentRequiredDays,
				EvidenceDays: evidenceDays,
				Ratio:        &fr,
				PeakLabel:    "pocket_notes",
			},
			EvidenceDays: evidenceDays,
			RequiredDays: UndercurrentRequiredDays,
		})
	}

	return candidates
}

type flashbackCandidate struct {
	SourceRef  string
	SourceKind string
	Date       time.Time
	RawTitle   string
	RawExcerpt string
}

func pickBestFlashback(candidates []flashbackCandidate, refDay time.Time, redact bool) *SlowFlashback {
	if len(candidates) == 0 {
		return nil
	}
	type scored struct {
		cand     flashbackCandidate
		tier     int
		distance int
		daysAgo  int
		kind     string
	}
	ranked := make([]scored, 0, len(candidates))
	for _, c := range candidates {
		daysAgo := int(refDay.Sub(c.Date).Hours() / 24)
		if daysAgo < MinFlashbackAgeDays {
			continue
		}
		tier, dist, kind := classifyFlashbackDistance(daysAgo)
		ranked = append(ranked, scored{
			cand:     c,
			tier:     tier,
			distance: dist,
			daysAgo:  daysAgo,
			kind:     kind,
		})
	}
	if len(ranked) == 0 {
		return nil
	}
	sort.SliceStable(ranked, func(i, j int) bool {
		if ranked[i].tier != ranked[j].tier {
			return ranked[i].tier < ranked[j].tier
		}
		if ranked[i].distance != ranked[j].distance {
			return ranked[i].distance < ranked[j].distance
		}
		if !ranked[i].cand.Date.Equal(ranked[j].cand.Date) {
			return ranked[i].cand.Date.After(ranked[j].cand.Date)
		}
		return ranked[i].cand.SourceRef < ranked[j].cand.SourceRef
	})

	for _, pick := range ranked {
		excerpt, redCount := projectText(pick.cand.RawExcerpt, MaxFlashbackExcerptRunes, redact)
		if excerpt == "" {
			continue
		}
		title := ""
		if strings.TrimSpace(pick.cand.RawTitle) != "" {
			t, tCount := projectText(pick.cand.RawTitle, 120, redact)
			title = t
			redCount += tCount
		}
		return &SlowFlashback{
			SourceRef:      pick.cand.SourceRef,
			SourceKind:     pick.cand.SourceKind,
			SourceDate:     pick.cand.Date.Format(dateLayout),
			DistanceKind:   pick.kind,
			DaysAgo:        pick.daysAgo,
			Title:          title,
			Excerpt:        excerpt,
			Redacted:       redact,
			RedactionCount: redCount,
		}
	}
	return nil
}

func classifyFlashbackDistance(daysAgo int) (tier, distance int, kind string) {
	switch {
	case absInt(daysAgo-365) <= 7:
		return 0, absInt(daysAgo - 365), DistanceOneYear
	case absInt(daysAgo-182) <= 7:
		return 1, absInt(daysAgo - 182), DistanceSixMonths
	case absInt(daysAgo-90) <= 5:
		return 2, absInt(daysAgo - 90), DistanceThreeMonths
	case absInt(daysAgo-30) <= 4:
		return 3, absInt(daysAgo - 30), DistanceOneMonth
	case daysAgo >= 14 && daysAgo <= 21:
		return 4, absInt(daysAgo - 14), DistanceTwoWeeks
	default:
		return 5, daysAgo, DistanceEarlier
	}
}

func projectText(raw string, maxRunes int, redact bool) (string, int) {
	if redact {
		return RedactForShare(raw, maxRunes)
	}
	// Secrets and filesystem paths remain permanently scrubbed even when redact=false.
	return ScrubPermanent(raw, maxRunes)
}

// BuildSampleTicket constructs a zero-privacy deterministic sample preview stub
// returned only when the owner has zero real generated monthly stubs yet.
func BuildSampleTicket(tenantID, ownerActorID string, now time.Time) Ticket {
	monthKey := now.UTC().Format(monthLayout)
	stampTime := now.UTC().Truncate(time.Second)
	title := fmt.Sprintf("Sample receipt · %s", monthKey)
	return Ticket{
		ID:            "lt_sample_preview",
		TenantID:      tenantID,
		OwnerActorID:  ownerActorID,
		MonthKey:      monthKey,
		SerialNo:      fmt.Sprintf("SAMPLE-%s", strings.ReplaceAll(monthKey, "-", "")),
		Title:         title,
		RedactedTitle: title,
		Subtitle:      "Zero-privacy preview stub showing how monthly scraps settle into a quiet receipt.",
		StampKind:     StampLantern,
		Stats: Stats{
			ActiveDays:    18,
			DailyReports:  9,
			WeeklyReports: 2,
			PocketNotes:   14,
			Meetings:      7,
			TasksResolved: 8,
			TrackingDone:  4,
		},
		Highlights: []Highlight{
			{
				ID:         "hl_sample_01",
				Text:       "Trimmed one recurring checklist down to three quiet morning steps.",
				SourceKind: SourcePocketNote,
				SourceDate: monthKey + "-04",
				SourceRef:  "pocket_note:" + monthKey + "-04",
			},
			{
				ID:         "hl_sample_02",
				Text:       "Wrapped [title] review early and parked open follow-ups for next week.",
				SourceKind: SourceMeeting,
				SourceDate: monthKey + "-11",
				SourceRef:  "meeting:sample_01",
			},
			{
				ID:         "hl_sample_03",
				Text:       "Closed [ref] after writing a two-line note in [path].",
				SourceKind: SourceWorkItem,
				SourceDate: monthKey + "-19",
				SourceRef:  "work_item:sample_01",
			},
		},
		SourceRefs: []SourceRef{
			{SourceKind: SourcePocketNote, SourceDate: monthKey + "-04", SourceRef: "pocket_note:" + monthKey + "-04"},
			{SourceKind: SourceMeeting, SourceDate: monthKey + "-11", SourceRef: "meeting:sample_01"},
			{SourceKind: SourceWorkItem, SourceDate: monthKey + "-19", SourceRef: "work_item:sample_01"},
		},
		RedactionCount: 3,
		FlippedNote:    "Example back-of-stub reflection. Press stamp to compile your own month.",
		IsSample:       true,
		Redacted:       true,
		GeneratedAt:    stampTime,
		UpdatedAt:      stampTime,
	}
}

func ticketFromRow(row store.LifeTicket, redact bool) Ticket {
	var stats Stats
	if len(row.StatsJson) > 0 {
		_ = json.Unmarshal(row.StatsJson, &stats)
	}
	var rawHighlights []Highlight
	if redact {
		_ = json.Unmarshal(row.RedactedHighlightsJson, &rawHighlights)
	} else {
		_ = json.Unmarshal(row.HighlightsJson, &rawHighlights)
	}
	highlights := make([]Highlight, 0, len(rawHighlights))
	for _, h := range rawHighlights {
		// Defense-in-depth re-scrub on read: secrets and paths can never be restored.
		text, _ := projectText(h.Text, MaxHighlightRunes, redact)
		highlights = append(highlights, Highlight{
			ID:         h.ID,
			Text:       text,
			SourceKind: h.SourceKind,
			SourceDate: h.SourceDate,
			SourceRef:  h.SourceRef,
		})
	}
	var refs []SourceRef
	if len(row.SourceRefsJson) > 0 {
		_ = json.Unmarshal(row.SourceRefsJson, &refs)
	}
	if refs == nil {
		refs = []SourceRef{}
	}

	displayTitle := row.Title
	if redact {
		displayTitle = row.RedactedTitle
	}
	displayTitle, _ = projectText(displayTitle, 120, redact)
	redactedTitle, _ := RedactForShare(row.RedactedTitle, 120)
	if redactedTitle == "" {
		redactedTitle = fmt.Sprintf("Month receipt · %s", row.MonthKey)
	}
	if displayTitle == "" {
		displayTitle = redactedTitle
	}

	note := ""
	if strings.TrimSpace(row.FlippedNote) != "" {
		note, _ = projectText(row.FlippedNote, MaxFlippedNoteRunes, redact)
	}

	return Ticket{
		ID:             row.ID,
		TenantID:       row.TenantID,
		OwnerActorID:   row.OwnerActorID,
		MonthKey:       row.MonthKey,
		SerialNo:       row.SerialNo,
		Title:          displayTitle,
		RedactedTitle:  redactedTitle,
		Subtitle:       row.Subtitle,
		StampKind:      row.StampKind,
		Stats:          stats,
		Highlights:     highlights,
		SourceRefs:     refs,
		RedactionCount: int(row.RedactionCount),
		FlippedNote:    note,
		IsSample:       false,
		Redacted:       redact,
		GeneratedAt:    row.GeneratedAt.Time.UTC(),
		UpdatedAt:      row.UpdatedAt.Time.UTC(),
	}
}

func undercurrentFromRow(row store.LifeUndercurrentExperiment) UndercurrentExperiment {
	var sig UndercurrentSignal
	if len(row.SignalJson) > 0 {
		_ = json.Unmarshal(row.SignalJson, &sig)
	}
	if sig.RequiredDays < UndercurrentRequiredDays {
		sig.RequiredDays = int(row.RequiredDays)
	}
	if sig.EvidenceDays < int(row.EvidenceDays) {
		sig.EvidenceDays = int(row.EvidenceDays)
	}
	var startedAt, endsAt *time.Time
	if row.StartedAt.Valid {
		t := row.StartedAt.Time.UTC()
		startedAt = &t
	}
	if row.EndsAt.Valid {
		t := row.EndsAt.Time.UTC()
		endsAt = &t
	}
	feedbackNote := ""
	if strings.TrimSpace(row.FeedbackNote) != "" {
		feedbackNote, _ = ScrubPermanent(row.FeedbackNote, MaxFeedbackNoteRunes)
	}
	return UndercurrentExperiment{
		ID:              row.ID,
		TenantID:        row.TenantID,
		OwnerActorID:    row.OwnerActorID,
		PatternKey:      row.PatternKey,
		Title:           row.Title,
		Hypothesis:      row.Hypothesis,
		EvidenceSummary: row.EvidenceSummary,
		EvidenceDays:    int(row.EvidenceDays),
		RequiredDays:    int(row.RequiredDays),
		Status:          row.Status,
		Signal:          sig,
		StartedAt:       startedAt,
		EndsAt:          endsAt,
		FeedbackNote:    feedbackNote,
		UpdatedAt:       row.UpdatedAt.Time.UTC(),
	}
}

func resolveMonthRange(raw string, now time.Time) (string, time.Time, time.Time, error) {
	currentMonth := time.Date(now.UTC().Year(), now.UTC().Month(), 1, 0, 0, 0, 0, time.UTC)
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return currentMonth.Format(monthLayout), currentMonth, currentMonth.AddDate(0, 1, 0), nil
	}
	if !monthKeyPattern.MatchString(trimmed) {
		return "", time.Time{}, time.Time{}, fmt.Errorf("%w: month_key must be YYYY-MM", ErrInvalidInput)
	}
	parsed, err := time.Parse(monthLayout, trimmed)
	if err != nil {
		return "", time.Time{}, time.Time{}, fmt.Errorf("%w: month_key is invalid", ErrInvalidInput)
	}
	monthStart := time.Date(parsed.Year(), parsed.Month(), 1, 0, 0, 0, 0, time.UTC)
	if monthStart.After(currentMonth) {
		return "", time.Time{}, time.Time{}, fmt.Errorf("%w: future month_key is not allowed", ErrInvalidInput)
	}
	minMonth := currentMonth.AddDate(0, -(MaxLookbackMonths - 1), 0)
	if monthStart.Before(minMonth) {
		return "", time.Time{}, time.Time{}, fmt.Errorf("%w: month_key exceeds %d-month lookback window", ErrInvalidInput, MaxLookbackMonths)
	}
	return trimmed, monthStart, monthStart.AddDate(0, 1, 0), nil
}

func parseOptionalDay(raw string, now time.Time) (time.Time, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return startOfUTCDay(now), nil
	}
	if len(trimmed) != len(dateLayout) {
		return time.Time{}, fmt.Errorf("%w: day must be YYYY-MM-DD", ErrInvalidInput)
	}
	for _, r := range trimmed {
		if !unicode.IsDigit(r) && r != '-' {
			return time.Time{}, fmt.Errorf("%w: day must be YYYY-MM-DD", ErrInvalidInput)
		}
	}
	parsed, err := time.Parse(dateLayout, trimmed)
	if err != nil {
		return time.Time{}, fmt.Errorf("%w: day is invalid", ErrInvalidInput)
	}
	return startOfUTCDay(parsed), nil
}

func requireOwner(tenantID, ownerActorID string) error {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" {
		return fmt.Errorf("%w: tenant_id and owner_actor_id are required", ErrInvalidInput)
	}
	return nil
}

func startOfUTCDay(t time.Time) time.Time {
	u := t.UTC()
	return time.Date(u.Year(), u.Month(), u.Day(), 0, 0, 0, 0, time.UTC)
}

func toPGDate(t time.Time) pgtype.Date {
	return pgtype.Date{Time: startOfUTCDay(t), Valid: true}
}

func toPGTimestamptz(t time.Time) pgtype.Timestamptz {
	return pgtype.Timestamptz{Time: t.UTC(), Valid: true}
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}
