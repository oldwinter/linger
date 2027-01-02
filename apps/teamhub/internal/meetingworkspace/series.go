package meetingworkspace

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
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

// AudioObjectChecker checks whether a verified raw-audio object currently
// exists in artifact storage without reading its full payload.
type AudioObjectChecker func(ctx context.Context, objectKey string) (bool, error)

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
	if capture.CreatedByActorID != ownerActorID {
		return MeetingSeriesLinkResult{}, ErrForbidden
	}

	var updatedAt time.Time
	err = s.runTx(ctx, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		// Strict canonical lock order shared with ConfirmWebSummaryConfig and
		// ConfirmAgentSummaryConfig:
		// capture_sessions (FOR NO KEY UPDATE via non-key UPDATE) ->
		// LockMeetingSummaryConfig -> meeting_summary_configs.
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
		if s.confirmLockHook != nil {
			s.confirmLockHook("series_after_capture_lock")
		}
		if err := q.LockMeetingSummaryConfig(ctx, store.LockMeetingSummaryConfigParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: capture.ID,
		}); err != nil {
			return fmt.Errorf("lock meeting summary config: %w", err)
		}
		if err := q.UpdateMeetingSummaryConfigCalendarSeriesID(ctx, store.UpdateMeetingSummaryConfigCalendarSeriesIDParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: capture.ID,
			CalendarSeriesID: optionalText(seriesID),
		}); err != nil {
			return fmt.Errorf("sync summary config calendar_series_id: %w", err)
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

	// Resolve verified retained audio object keys for the whole page in one
	// batched query (never treating non-audio documents or duration_ms alone as
	// retained raw audio, and avoiding N+1 queries).
	candidateCaptureIDs := make([]string, 0, len(rows))
	for _, row := range rows {
		if !row.AudioDeletedAt.Valid {
			candidateCaptureIDs = append(candidateCaptureIDs, row.ID)
		}
	}
	verifiedAudioKeysByCapture := make(map[string][]string, len(candidateCaptureIDs))
	if len(candidateCaptureIDs) > 0 {
		keyRows, keyErr := s.queries.ListVerifiedAudioObjectKeysForCaptures(ctx, store.ListVerifiedAudioObjectKeysForCapturesParams{
			TenantID:          tenantID,
			CaptureSessionIds: candidateCaptureIDs,
		})
		if keyErr != nil {
			return SeriesHistoryPage{}, fmt.Errorf("list verified series audio keys: %w", keyErr)
		}
		for _, kr := range keyRows {
			verifiedAudioKeysByCapture[kr.CaptureSessionID] = append(verifiedAudioKeysByCapture[kr.CaptureSessionID], kr.ObjectKey)
		}
	}

	objectExistsCache := make(map[string]bool)
	hasVerifiedRetainedAudio := func(captureID string, audioDeleted bool) (bool, error) {
		if audioDeleted {
			return false, nil
		}
		keys := verifiedAudioKeysByCapture[captureID]
		if len(keys) == 0 {
			return false, nil
		}
		if s.audioObjectExists == nil {
			return true, nil
		}
		for _, key := range keys {
			exists, cached := objectExistsCache[key]
			if !cached {
				ok, checkErr := s.audioObjectExists(ctx, key)
				if checkErr != nil {
					if errors.Is(checkErr, os.ErrNotExist) {
						ok = false
					} else {
						return false, fmt.Errorf("check retained audio object %s: %w", key, checkErr)
					}
				}
				exists = ok
				objectExistsCache[key] = exists
			}
			if exists {
				return true, nil
			}
		}
		return false, nil
	}

	items := make([]SeriesMeetingItem, 0, len(rows))
	for _, row := range rows {
		title := ""
		summaryExcerpt := ""
		summaryAvailable := false
		// Per B1.4, NEVER expose memo-fused quick notes title or excerpt in
		// series listings to ANY viewer (including the creator).
		if !row.QuickNotesMemoFused && row.QuickNotesState == "ready" {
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
		durationMS := saturatingAddInt64(row.BaseAudioDurationMs, row.ContinuationDurationMs)
		if durationMS <= 0 && row.TranscriptStartOffsetMs.Valid && row.TranscriptEndOffsetMs.Valid && row.TranscriptEndOffsetMs.Int64 > row.TranscriptStartOffsetMs.Int64 {
			durationMS = row.TranscriptEndOffsetMs.Int64 - row.TranscriptStartOffsetMs.Int64
		}
		hasAudio, audioErr := hasVerifiedRetainedAudio(row.ID, row.AudioDeletedAt.Valid)
		if audioErr != nil {
			return SeriesHistoryPage{}, audioErr
		}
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

func quickNotesFallbackSummary(raw []byte) (title string, summary string) {
	if len(raw) == 0 {
		return "", ""
	}
	var notes struct {
		Title    string `json:"title"`
		Sections []struct {
			Heading string   `json:"heading"`
			Bullets []string `json:"bullets"`
		} `json:"sections"`
	}
	if err := json.Unmarshal(raw, &notes); err != nil {
		return "", ""
	}
	var out strings.Builder
	for _, sec := range notes.Sections {
		if strings.TrimSpace(sec.Heading) == "" || len(sec.Bullets) == 0 {
			continue
		}
		if out.Len() > 0 {
			out.WriteString("\n\n")
		}
		out.WriteString("## ")
		out.WriteString(strings.TrimSpace(sec.Heading))
		out.WriteString("\n")
		for _, b := range sec.Bullets {
			if trimmed := strings.TrimSpace(b); trimmed != "" {
				out.WriteString("- ")
				out.WriteString(trimmed)
				out.WriteString("\n")
			}
		}
	}
	return strings.TrimSpace(notes.Title), strings.TrimSpace(out.String())
}

func formatDurationLabel(durationMS int64) string {
	if durationMS <= 0 {
		return ""
	}
	totalSeconds := durationMS / 1000
	hours := totalSeconds / 3600
	minutes := (totalSeconds % 3600) / 60
	seconds := totalSeconds % 60
	if hours > 0 {
		return fmt.Sprintf("%dh %02dm %02ds", hours, minutes, seconds)
	}
	return fmt.Sprintf("%dm %02ds", minutes, seconds)
}

func clipMeetingRunes(text string, limit int) string {
	if limit <= 0 || utf8.RuneCountInString(text) <= limit {
		return text
	}
	runes := []rune(text)
	return string(runes[:limit])
}
