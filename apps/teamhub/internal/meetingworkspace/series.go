package meetingworkspace

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// DefaultSeriesHistoryLimit is the default page size for series history queries.
	DefaultSeriesHistoryLimit = 20
	// MaxSeriesHistoryLimit is the maximum page size for series history queries.
	MaxSeriesHistoryLimit = 100
)

// MeetingSeriesLinkResult describes a meeting's recurring series association
// and inherited series defaults.
type MeetingSeriesLinkResult struct {
	MeetingID               string
	CalendarSeriesID        string
	SeriesDefaultTemplateID string
	SeriesDefaultLengthMode LengthMode
	SeriesDefaultFolderID   string
	UpdatedAt               time.Time
}

// SeriesMeetingItem represents one past or current meeting in a recurring series.
type SeriesMeetingItem struct {
	MeetingID              string
	RoomID                 string
	RoomName               string
	Status                 string
	CalendarSeriesID       string
	Title                  string
	SummaryAvailable       bool
	SummaryExcerpt         string
	DurationMS             int64
	HasAudioRetained       bool
	AudioDeletedAt         *time.Time
	AudioDeletionLastError string
	AudioDeletionFailedAt  *time.Time
	AudioDeletionAttempts  int
	CaptureSegmentCount    int
	RetranscribeCount      int
	LastRetranscribedAt    *time.Time
	CreatedAt              time.Time
	UpdatedAt              time.Time
}

// SeriesHistoryPage is one cursor-paginated slice of a recurring meeting series
// alongside its inherited series defaults.
type SeriesHistoryPage struct {
	CalendarSeriesID string
	Items            []SeriesMeetingItem
	NextCursor       string
	SeriesDefaults   *SeriesTemplateDefault
}

// SetMeetingSeries binds or clears calendar_series_id on an authorized meeting
// and returns any inherited series defaults (template, length mode, folder).
func (s *Service) SetMeetingSeries(
	ctx context.Context,
	tenantID, ownerActorID, meetingID, calendarSeriesID string,
) (MeetingSeriesLinkResult, error) {
	seriesID := strings.TrimSpace(calendarSeriesID)
	if utf8.RuneCountInString(seriesID) > MaxCalendarSeriesIDRunes {
		return MeetingSeriesLinkResult{}, fmt.Errorf("%w: calendar_series_id exceeds max length", ErrInvalidInput)
	}
	capture, err := s.authorizeCapture(ctx, tenantID, ownerActorID, meetingID)
	if err != nil {
		return MeetingSeriesLinkResult{}, err
	}
	if capture.IsHidden || capture.HiddenAt.Valid {
		return MeetingSeriesLinkResult{}, ErrMeetingArchived
	}

	var updatedAt time.Time
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		row, setErr := q.SetCaptureCalendarSeriesID(ctx, store.SetCaptureCalendarSeriesIDParams{
			CalendarSeriesID: optionalText(seriesID),
			CaptureSessionID: capture.ID,
			TenantID:         tenantID,
		})
		if setErr != nil {
			return fmt.Errorf("update capture calendar_series_id: %w", setErr)
		}
		if row.UpdatedAt.Valid {
			updatedAt = row.UpdatedAt.Time.UTC()
		}
		existingCfg, cfgErr := q.GetMeetingSummaryConfig(ctx, store.GetMeetingSummaryConfigParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: capture.ID,
		})
		if cfgErr == nil {
			if _, upErr := q.UpsertMeetingSummaryConfig(ctx, store.UpsertMeetingSummaryConfigParams{
				TenantID:             tenantID,
				OwnerActorID:         ownerActorID,
				CaptureSessionID:     capture.ID,
				TemplateID:           existingCfg.TemplateID,
				LengthMode:           existingCfg.LengthMode,
				CalendarSeriesID:     optionalText(seriesID),
				ManualRequestedAt:    existingCfg.ManualRequestedAt,
				LastSummaryMemoFused: existingCfg.LastSummaryMemoFused,
			}); upErr != nil {
				return fmt.Errorf("sync summary config calendar_series_id: %w", upErr)
			}
		} else if !errors.Is(cfgErr, pgx.ErrNoRows) {
			return fmt.Errorf("read summary config for series sync: %w", cfgErr)
		}
		return nil
	})
	if err != nil {
		return MeetingSeriesLinkResult{}, err
	}

	result := MeetingSeriesLinkResult{
		MeetingID:        capture.ID,
		CalendarSeriesID: seriesID,
		UpdatedAt:        updatedAt,
	}
	if seriesID != "" {
		if defRow, defErr := s.queries.GetMeetingSeriesTemplateDefault(ctx, store.GetMeetingSeriesTemplateDefaultParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CalendarSeriesID: seriesID,
		}); defErr == nil {
			result.SeriesDefaultTemplateID = defRow.TemplateID
			result.SeriesDefaultLengthMode = LengthMode(defRow.LengthMode)
			result.SeriesDefaultFolderID = defRow.DefaultFolderID.String
		} else if !errors.Is(defErr, pgx.ErrNoRows) {
			return MeetingSeriesLinkResult{}, fmt.Errorf("read series defaults: %w", defErr)
		}
	}
	return result, nil
}

// GetSeriesHistory returns a reverse-chronologically ordered, cursor-paginated
// list of authorized non-hidden meetings in calendarSeriesID along with any
// configured series default template/folder settings.
func (s *Service) GetSeriesHistory(
	ctx context.Context,
	tenantID, ownerActorID, calendarSeriesID, cursor string,
	limit int,
) (SeriesHistoryPage, error) {
	seriesID := strings.TrimSpace(calendarSeriesID)
	if seriesID == "" || utf8.RuneCountInString(seriesID) > MaxCalendarSeriesIDRunes {
		return SeriesHistoryPage{}, fmt.Errorf("%w: invalid calendar_series_id", ErrInvalidInput)
	}
	if limit <= 0 {
		limit = DefaultSeriesHistoryLimit
	}
	if limit > MaxSeriesHistoryLimit {
		limit = MaxSeriesHistoryLimit
	}

	var cursorCreatedAt pgtype.Timestamptz
	cursorID := ""
	if strings.TrimSpace(cursor) != "" {
		parsedTime, parsedID, err := decodeSeriesHistoryCursor(cursor)
		if err != nil {
			return SeriesHistoryPage{}, fmt.Errorf("%w: invalid series history cursor", ErrInvalidInput)
		}
		cursorCreatedAt = pgtype.Timestamptz{Time: parsedTime, Valid: true}
		cursorID = parsedID
	}

	rows, err := s.queries.ListMeetingSeriesHistory(ctx, store.ListMeetingSeriesHistoryParams{
		OwnerActorID:     ownerActorID,
		TenantID:         tenantID,
		CalendarSeriesID: seriesID,
		CursorCreatedAt:  cursorCreatedAt,
		CursorID:         cursorID,
		LimitRows:        int32(limit + 1),
	})
	if err != nil {
		return SeriesHistoryPage{}, fmt.Errorf("list meeting series history: %w", err)
	}

	var nextCursor string
	if len(rows) > limit {
		last := rows[limit-1]
		nextCursor = encodeSeriesHistoryCursor(last.CreatedAt.Time.UTC(), last.ID)
		rows = rows[:limit]
	}

	items := make([]SeriesMeetingItem, 0, len(rows))
	for _, row := range rows {
		title := ""
		summaryExcerpt := ""
		summaryAvailable := false
		// Never expose another user's memo-fused quick notes in series listings.
		canReadQuickNotes := !row.QuickNotesMemoFused || row.CreatedByActorID == ownerActorID
		if row.QuickNotesState.Valid && row.QuickNotesState.String == "ready" && canReadQuickNotes {
			qnTitle, qnSummary := quickNotesFallbackSummary(row.QuickNotes)
			title = qnTitle
			if qnSummary != "" {
				summaryAvailable = true
				summaryExcerpt = clipMeetingRunes(qnSummary, 600)
			}
		}
		if title == "" {
			if rn := strings.TrimSpace(row.RoomName); rn != "" {
				title = rn
			} else {
				title = "Meeting " + row.CreatedAt.Time.UTC().Format(time.DateOnly)
			}
		}
		durationMS := row.BaseAudioDurationMs + row.ContinuationDurationMs
		if durationMS <= 0 && row.TranscriptStartOffsetMs.Valid && row.TranscriptEndOffsetMs.Valid && row.TranscriptEndOffsetMs.Int64 > row.TranscriptStartOffsetMs.Int64 {
			durationMS = row.TranscriptEndOffsetMs.Int64 - row.TranscriptStartOffsetMs.Int64
		}
		hasAudio := !row.AudioDeletedAt.Valid && (row.DocumentID.Valid || row.SourceAudioDocumentID.Valid || row.BaseAudioDurationMs > 0 || row.ContinuationDurationMs > 0)
		item := SeriesMeetingItem{
			MeetingID:              row.ID,
			RoomID:                 row.RoomID,
			RoomName:               row.RoomName,
			Status:                 row.Status,
			CalendarSeriesID:       row.CalendarSeriesID.String,
			Title:                  title,
			SummaryAvailable:       summaryAvailable,
			SummaryExcerpt:         summaryExcerpt,
			DurationMS:             durationMS,
			HasAudioRetained:       hasAudio,
			AudioDeletionLastError: row.AudioDeletionLastError.String,
			AudioDeletionAttempts:  int(row.AudioDeletionAttempts),
			CaptureSegmentCount:    1 + int(row.ContinuationSegmentCount),
			RetranscribeCount:      int(row.RetranscribeCount),
			CreatedAt:              row.CreatedAt.Time.UTC(),
			UpdatedAt:              row.UpdatedAt.Time.UTC(),
		}
		if row.AudioDeletedAt.Valid {
			ts := row.AudioDeletedAt.Time.UTC()
			item.AudioDeletedAt = &ts
		}
		if row.AudioDeletionFailedAt.Valid {
			ts := row.AudioDeletionFailedAt.Time.UTC()
			item.AudioDeletionFailedAt = &ts
		}
		if row.LastRetranscribedAt.Valid {
			ts := row.LastRetranscribedAt.Time.UTC()
			item.LastRetranscribedAt = &ts
		}
		items = append(items, item)
	}

	page := SeriesHistoryPage{
		CalendarSeriesID: seriesID,
		Items:            items,
		NextCursor:       nextCursor,
	}
	if defRow, defErr := s.queries.GetMeetingSeriesTemplateDefault(ctx, store.GetMeetingSeriesTemplateDefaultParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CalendarSeriesID: seriesID,
	}); defErr == nil {
		page.SeriesDefaults = &SeriesTemplateDefault{
			CalendarSeriesID: defRow.CalendarSeriesID,
			TemplateID:       defRow.TemplateID,
			LengthMode:       LengthMode(defRow.LengthMode),
			DefaultFolderID:  defRow.DefaultFolderID.String,
			UpdatedAt:        defRow.UpdatedAt.Time.UTC(),
		}
	} else if !errors.Is(defErr, pgx.ErrNoRows) {
		return SeriesHistoryPage{}, fmt.Errorf("read series defaults: %w", defErr)
	}
	return page, nil
}

func encodeSeriesHistoryCursor(createdAt time.Time, id string) string {
	raw := createdAt.UTC().Format(time.RFC3339Nano) + "|" + id
	return base64.RawURLEncoding.EncodeToString([]byte(raw))
}

func decodeSeriesHistoryCursor(cursor string) (time.Time, string, error) {
	decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(cursor))
	if err != nil {
		return time.Time{}, "", err
	}
	tsPart, idPart, ok := strings.Cut(string(decoded), "|")
	if !ok || !openAPIIDPattern.MatchString(idPart) {
		return time.Time{}, "", errors.New("malformed cursor")
	}
	ts, err := time.Parse(time.RFC3339Nano, tsPart)
	if err != nil {
		return time.Time{}, "", err
	}
	return ts.UTC(), idPart, nil
}
