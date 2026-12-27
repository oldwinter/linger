package meetingworkspace

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// DefaultSeriesHistoryLimit is the default page size for series history queries.
	DefaultSeriesHistoryLimit = 20
	// MaxSeriesHistoryLimit is the maximum page size for series history queries.
	MaxSeriesHistoryLimit = 100
	// MinPreBriefPriorMeetings is the minimum bounded lookback window for prior published summaries.
	MinPreBriefPriorMeetings = 3
	// MaxPreBriefPriorMeetings is the maximum bounded lookback window for prior published summaries.
	MaxPreBriefPriorMeetings = 5
	// MaxPreBriefAttendees bounds caller-supplied attendee names per pre-brief request.
	MaxPreBriefAttendees = 50
	// MaxPreBriefAttendeeContext bounds Personal Wiki attendee context cards returned.
	MaxPreBriefAttendeeContext = 10
	// MaxPreBriefActionItems bounds open action items carried into a pre-brief.
	MaxPreBriefActionItems = 12
	// MaxPreBriefWikiExcerptRunes caps each Personal Wiki excerpt included in a pre-brief.
	MaxPreBriefWikiExcerptRunes = 600
	// MaxPreBriefSummaryExcerptRunes caps each prior published summary excerpt.
	MaxPreBriefSummaryExcerptRunes = 2_400

	preBriefLocalTimeout   = 12 * time.Second
	preBriefRuntimeTimeout = 25 * time.Second
)

// preBriefOutputSchema strictly complies with OpenAI/Codex Strict JSON Schema
// (Guard 64 / #1747): every object with additionalProperties:false lists 100%
// of its properties in required.
var preBriefOutputSchema = json.RawMessage(`{"type":"object","additionalProperties":false,"required":["headline","sections","suggested_agenda"],"properties":{"headline":{"type":"string"},"sections":{"type":"array","maxItems":4,"items":{"type":"object","additionalProperties":false,"required":["heading","bullets"],"properties":{"heading":{"type":"string"},"bullets":{"type":"array","maxItems":6,"items":{"type":"string"}}}}},"suggested_agenda":{"type":"array","maxItems":6,"items":{"type":"string"}}}}`)

var idempotencyKeyRegexp = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$`)

// PreBriefSynthesisRequest carries isolated prompt instructions and evidence
// blocks for one pre-meeting brief LLM call.
type PreBriefSynthesisRequest struct {
	TenantID     string
	OwnerActorID string
	Key          string
	Instructions string
	Input        string
	SchemaName   string
	Schema       json.RawMessage
}

// PreBriefSynthesisOutput carries the validated structured brief returned by a
// local loopback or runtime model synthesizer.
type PreBriefSynthesisOutput struct {
	Headline        string            `json:"headline"`
	Sections        []PreBriefSection `json:"sections"`
	SuggestedAgenda []string          `json:"suggested_agenda"`
	ModelName       string            `json:"-"`
}

// PreBriefSynthesizer produces structured JSON matching preBriefOutputSchema.
type PreBriefSynthesizer interface {
	SynthesizePreBrief(ctx context.Context, req PreBriefSynthesisRequest) (PreBriefSynthesisOutput, error)
}

// LocalTextCompleter executes one local-loopback completion call with zero
// external network traffic (adapted from local oMLX / OpenAI-compatible loopback).
type LocalTextCompleter func(ctx context.Context, systemPrompt, userPrompt string, maxTokens int) (string, error)

// LoopbackPreBriefSynthesizer runs pre-meeting brief synthesis strictly against
// a local loopback OpenAI-compatible server (zero cloud traffic).
type LoopbackPreBriefSynthesizer struct {
	complete LocalTextCompleter
	timeout  time.Duration
}

// NewLoopbackPreBriefSynthesizer wraps a local loopback completion function.
func NewLoopbackPreBriefSynthesizer(complete LocalTextCompleter) *LoopbackPreBriefSynthesizer {
	if complete == nil {
		return nil
	}
	return &LoopbackPreBriefSynthesizer{
		complete: complete,
		timeout:  preBriefLocalTimeout,
	}
}

// SynthesizePreBrief invokes the local loopback model and validates JSON output.
func (s *LoopbackPreBriefSynthesizer) SynthesizePreBrief(ctx context.Context, req PreBriefSynthesisRequest) (PreBriefSynthesisOutput, error) {
	if s == nil || s.complete == nil {
		return PreBriefSynthesisOutput{}, errors.New("local pre-brief synthesizer is unavailable")
	}
	callCtx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	raw, err := s.complete(
		callCtx,
		req.Instructions+"\nReturn strictly valid raw JSON matching the requested keys (headline, sections, suggested_agenda) with no markdown fences or commentary.",
		req.Input,
		1200,
	)
	if err != nil {
		return PreBriefSynthesisOutput{}, err
	}
	parsed, err := parsePreBriefJSON([]byte(extractFirstJSONObject(raw)))
	if err != nil {
		return PreBriefSynthesisOutput{}, err
	}
	parsed.ModelName = "local-loopback"
	return parsed, nil
}

// RuntimePreBriefSynthesizer uses TeamHub's Agent Service ModelCallClient when
// Air-Gap / local-only mode is disabled.
type RuntimePreBriefSynthesizer struct {
	models  *roomagent.ModelCallClient
	timeout time.Duration
}

// NewRuntimePreBriefSynthesizer wraps a roomagent.ModelCallClient.
func NewRuntimePreBriefSynthesizer(models *roomagent.ModelCallClient) *RuntimePreBriefSynthesizer {
	if models == nil {
		return nil
	}
	return &RuntimePreBriefSynthesizer{
		models:  models,
		timeout: preBriefRuntimeTimeout,
	}
}

// SynthesizePreBrief calls the owner's configured Agent Runtime using the
// strict Guard-64-compliant preBriefOutputSchema.
func (s *RuntimePreBriefSynthesizer) SynthesizePreBrief(ctx context.Context, req PreBriefSynthesisRequest) (PreBriefSynthesisOutput, error) {
	if s == nil || s.models == nil {
		return PreBriefSynthesisOutput{}, errors.New("runtime pre-brief synthesizer is unavailable")
	}
	callCtx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	raw, modelName, err := s.models.Structured(callCtx, roomagent.ModelCallRequest{
		Kind:         roomagent.KindMeetingNotes,
		Key:          req.Key,
		Owner:        roomagent.ModelCallOwner{TenantID: req.TenantID, OwnerActorID: req.OwnerActorID},
		Effort:       roomagent.EffortLow,
		Instructions: req.Instructions,
		Input:        req.Input,
		Timeout:      s.timeout,
	}, req.SchemaName, req.Schema)
	if err != nil {
		return PreBriefSynthesisOutput{}, err
	}
	parsed, err := parsePreBriefJSON(raw)
	if err != nil {
		return PreBriefSynthesisOutput{}, err
	}
	parsed.ModelName = strings.TrimSpace(modelName)
	return parsed, nil
}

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

// PreBriefSection is one structured section inside a pre-meeting brief.
type PreBriefSection struct {
	Heading string   `json:"heading"`
	Bullets []string `json:"bullets"`
}

// PreBriefPriorSummary is one sanitized published prior meeting summary used as
// pre-brief source evidence.
type PreBriefPriorSummary struct {
	MeetingID       string `json:"meeting_id"`
	Title           string `json:"title"`
	MeetingDate     string `json:"meeting_date"`
	SummaryMarkdown string `json:"summary_markdown"`
}

// PreBriefActionItem is one open / incomplete action item carried forward from
// prior sessions in the same recurring series.
type PreBriefActionItem struct {
	ID              string `json:"id,omitempty"`
	Source          string `json:"source"`
	SourceMeetingID string `json:"source_meeting_id,omitempty"`
	Content         string `json:"content"`
	DueText         string `json:"due_text,omitempty"`
}

// PreBriefAttendeeContext holds read-only Personal Wiki entity context for one
// meeting attendee, strictly scoped to the requesting user and tenant.
type PreBriefAttendeeContext struct {
	DisplayName string `json:"display_name"`
	PageKey     string `json:"page_key"`
	DocumentID  string `json:"document_id"`
	Excerpt     string `json:"excerpt"`
}

// GeneratePreBriefInput specifies an on-demand or scheduled pre-meeting brief request.
type GeneratePreBriefInput struct {
	AccountID        string
	TenantID         string
	OwnerActorID     string
	CalendarSeriesID string
	MeetingTitle     string
	TargetMeetingID  string
	Attendees        []string
	ScheduledFor     *time.Time
	MaxPriorMeetings int
	TriggerKind      string
	ForceRegenerate  bool
	LocalOnly        bool
	OutputLanguage   string
	IdempotencyKey   string
}

// PreMeetingBriefResult is the persisted or skipped result of pre-brief synthesis.
type PreMeetingBriefResult struct {
	ID               string                    `json:"id"`
	CalendarSeriesID string                    `json:"calendar_series_id"`
	TargetMeetingID  string                    `json:"target_meeting_id,omitempty"`
	ScheduledFor     *time.Time                `json:"scheduled_for,omitempty"`
	Headline         string                    `json:"headline"`
	BriefMarkdown    string                    `json:"brief_markdown"`
	Sections         []PreBriefSection         `json:"sections"`
	SuggestedAgenda  []string                  `json:"suggested_agenda"`
	OpenActionItems  []PreBriefActionItem      `json:"open_action_items"`
	AttendeeContext  []PreBriefAttendeeContext `json:"attendee_context"`
	SourceMeetingIDs []string                  `json:"source_meeting_ids"`
	GenerationMode   string                    `json:"generation_mode"`
	ModelName        string                    `json:"model_name,omitempty"`
	TriggerKind      string                    `json:"trigger_kind"`
	OfflineEnforced  bool                      `json:"offline_enforced"`
	Skipped          bool                      `json:"skipped"`
	SkipReason       string                    `json:"skip_reason,omitempty"`
	CreatedAt        time.Time                 `json:"created_at"`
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

// GeneratePreMeetingBrief synthesizes a concise pre-meeting brief for a
// recurring calendar series from:
//  1. the latest 3-5 published summaries in the same calendar_series_id (never
//     reading any private memo_markdown),
//  2. open / incomplete action items from those prior sessions, and
//  3. read-only Personal Wiki entity context for the meeting's attendees
//     strictly scoped to (tenant_id, owner_actor_id).
//
// In Air-Gap / local-only mode, cloud LLMs and external web search are never
// invoked; synthesis runs strictly via local loopback or deterministic fallback.
func (s *Service) GeneratePreMeetingBrief(ctx context.Context, input GeneratePreBriefInput) (PreMeetingBriefResult, error) {
	seriesID := strings.TrimSpace(input.CalendarSeriesID)
	if seriesID == "" || utf8.RuneCountInString(seriesID) > MaxCalendarSeriesIDRunes {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: calendar_series_id is required and must be <= %d characters", ErrInvalidInput, MaxCalendarSeriesIDRunes)
	}
	meetingTitle := strings.TrimSpace(input.MeetingTitle)
	if utf8.RuneCountInString(meetingTitle) > MaxShareTitleRunes {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: meeting_title exceeds max length", ErrInvalidInput)
	}
	targetMeetingID := strings.TrimSpace(input.TargetMeetingID)
	if targetMeetingID != "" {
		if _, err := s.authorizeCapture(ctx, input.TenantID, input.OwnerActorID, targetMeetingID); err != nil {
			return PreMeetingBriefResult{}, err
		}
	}
	if len(input.Attendees) > MaxPreBriefAttendees {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: attendees exceeds maximum of %d", ErrInvalidInput, MaxPreBriefAttendees)
	}
	attendees := make([]string, 0, len(input.Attendees))
	for _, raw := range input.Attendees {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if utf8.RuneCountInString(trimmed) > MaxSpeakerDisplayNameRunes {
			return PreMeetingBriefResult{}, fmt.Errorf("%w: attendee name exceeds max length", ErrInvalidInput)
		}
		attendees = append(attendees, trimmed)
	}
	triggerKind := strings.TrimSpace(input.TriggerKind)
	if triggerKind == "" {
		triggerKind = "on_demand"
	}
	if triggerKind != "on_demand" && triggerKind != "scheduled" {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: invalid trigger_kind %q", ErrInvalidInput, input.TriggerKind)
	}
	maxPrior := input.MaxPriorMeetings
	if maxPrior == 0 {
		maxPrior = MaxPreBriefPriorMeetings
	}
	if maxPrior < MinPreBriefPriorMeetings || maxPrior > MaxPreBriefPriorMeetings {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: max_prior_meetings must be between %d and %d", ErrInvalidInput, MinPreBriefPriorMeetings, MaxPreBriefPriorMeetings)
	}

	idemKeyStr := strings.TrimSpace(input.IdempotencyKey)
	if idemKeyStr != "" && !idempotencyKeyRegexp.MatchString(idemKeyStr) {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: invalid idempotency_key", ErrInvalidInput)
	}
	var idemKey idempotency.Key
	var reqHash []byte
	if idemKeyStr != "" && s.pool != nil {
		idemKey = idempotency.ActorKey(input.OwnerActorID, "generatePreMeetingBrief:"+seriesID, idemKeyStr)
		reqHash = idempotency.HashRequest(struct {
			TenantID         string   `json:"tenant_id"`
			CalendarSeriesID string   `json:"calendar_series_id"`
			TargetMeetingID  string   `json:"target_meeting_id"`
			MeetingTitle     string   `json:"meeting_title"`
			Attendees        []string `json:"attendees"`
			MaxPriorMeetings int      `json:"max_prior_meetings"`
			TriggerKind      string   `json:"trigger_kind"`
			ForceRegenerate  bool     `json:"force_regenerate"`
			LocalOnly        bool     `json:"local_only"`
		}{
			TenantID:         input.TenantID,
			CalendarSeriesID: seriesID,
			TargetMeetingID:  targetMeetingID,
			MeetingTitle:     meetingTitle,
			Attendees:        attendees,
			MaxPriorMeetings: maxPrior,
			TriggerKind:      triggerKind,
			ForceRegenerate:  input.ForceRegenerate,
			LocalOnly:        input.LocalOnly,
		})
		if rec, found, err := idempotency.Lookup(ctx, s.pool, idemKey, reqHash); err != nil {
			if errors.Is(err, idempotency.ErrConflict) {
				return PreMeetingBriefResult{}, ErrIdempotencyConflict
			}
			return PreMeetingBriefResult{}, fmt.Errorf("lookup pre-brief idempotency: %w", err)
		} else if found && !rec.Reserved && len(rec.Body) > 0 {
			var cached PreMeetingBriefResult
			if unmarshalErr := json.Unmarshal(rec.Body, &cached); unmarshalErr == nil {
				return cached, nil
			}
		}
	}

	prefs, err := s.readPreferencesTx(ctx, s.queries, input.TenantID, input.OwnerActorID)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	if triggerKind == "scheduled" && !prefs.AutoPrepareMeetingBriefs {
		return PreMeetingBriefResult{
			CalendarSeriesID: seriesID,
			TargetMeetingID:  targetMeetingID,
			ScheduledFor:     input.ScheduledFor,
			Sections:         []PreBriefSection{},
			SuggestedAgenda:  []string{},
			OpenActionItems:  []PreBriefActionItem{},
			AttendeeContext:  []PreBriefAttendeeContext{},
			SourceMeetingIDs: []string{},
			GenerationMode:   "deterministic",
			TriggerKind:      triggerKind,
			OfflineEnforced:  s.offlineRequired(ctx, input.TenantID, input.LocalOnly),
			Skipped:          true,
			SkipReason:       "auto_prepare_disabled",
			CreatedAt:        time.Now().UTC(),
		}, nil
	}

	// 1. Collect latest 3-5 published summaries in calendar_series_id.
	// HARD PRIVACY INVARIANT: Never query meeting_memos, never read another
	// tenant's records, and never read memo-fused summaries from any user.
	priorSummaries, sourceCaptureIDs, summaryActions, err := s.collectPublishedSeriesSummaries(
		ctx, input.TenantID, input.OwnerActorID, seriesID, targetMeetingID, maxPrior,
	)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}

	// 2. Collect open / incomplete action items for the requesting owner.
	openActions, err := s.collectSeriesOpenActionItems(ctx, input.TenantID, input.OwnerActorID, sourceCaptureIDs, summaryActions)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}

	// 3. Collect read-only Personal Wiki attendee entity context strictly scoped
	// to (tenant_id, owner_actor_id).
	attendeeCtx, err := s.collectPersonalWikiAttendeeContext(ctx, input.TenantID, input.OwnerActorID, sourceCaptureIDs, attendees)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}

	offlineEnforced := s.offlineRequired(ctx, input.TenantID, input.LocalOnly)
	scheduledLabel := ""
	if input.ScheduledFor != nil {
		scheduledLabel = input.ScheduledFor.UTC().Format(time.RFC3339)
	}
	instructions, evidencePayload := BuildPreMeetingBriefPrompt(PreBriefPromptInput{
		CalendarSeriesID: seriesID,
		MeetingTitle:     meetingTitle,
		ScheduledFor:     scheduledLabel,
		OutputLanguage:   input.OutputLanguage,
		PriorSummaries:   priorSummaries,
		OpenActionItems:  openActions,
		AttendeeContext:  attendeeCtx,
	})

	briefID := idgen.New("mpbrief")
	synthReq := PreBriefSynthesisRequest{
		TenantID:     input.TenantID,
		OwnerActorID: input.OwnerActorID,
		Key:          "meeting-pre-brief:" + briefID,
		Instructions: instructions,
		Input:        evidencePayload,
		SchemaName:   "meeting_pre_brief",
		Schema:       preBriefOutputSchema,
	}

	var output PreBriefSynthesisOutput
	generationMode := "deterministic"
	synthesized := false

	// Prefer local loopback model first (100% air-gap safe).
	if s.preBriefLocalSynthesizer != nil {
		if res, localErr := s.preBriefLocalSynthesizer.SynthesizePreBrief(ctx, synthReq); localErr == nil && res.Headline != "" {
			output = res
			generationMode = "local_llm"
			synthesized = true
		} else if localErr != nil && s.logger != nil {
			s.logger.Info("meeting_pre_brief.local_synthesizer_fallback", "calendar_series_id", seriesID, "error", localErr)
		}
	}

	// Cloud/runtime LLM is strictly forbidden when Air-Gap, enterprise cloud
	// block, or local_only is active.
	if !synthesized && !offlineEnforced && s.preBriefRuntimeSynthesizer != nil {
		if res, rtErr := s.preBriefRuntimeSynthesizer.SynthesizePreBrief(ctx, synthReq); rtErr == nil && res.Headline != "" {
			output = res
			generationMode = "runtime_llm"
			synthesized = true
		} else if rtErr != nil && s.logger != nil {
			s.logger.Info("meeting_pre_brief.runtime_synthesizer_fallback", "calendar_series_id", seriesID, "error", rtErr)
		}
	}

	if !synthesized {
		output = buildDeterministicPreBrief(seriesID, meetingTitle, priorSummaries, openActions, attendeeCtx)
		generationMode = "deterministic"
	}

	briefMarkdown := renderPreBriefMarkdown(output, openActions, attendeeCtx)
	now := time.Now().UTC()

	result := PreMeetingBriefResult{
		ID:               briefID,
		CalendarSeriesID: seriesID,
		TargetMeetingID:  targetMeetingID,
		ScheduledFor:     input.ScheduledFor,
		Headline:         output.Headline,
		BriefMarkdown:    briefMarkdown,
		Sections:         nonNilSections(output.Sections),
		SuggestedAgenda:  nonNilStrings(output.SuggestedAgenda),
		OpenActionItems:  nonNilActionItems(openActions),
		AttendeeContext:  nonNilAttendeeContext(attendeeCtx),
		SourceMeetingIDs: nonNilStrings(sourceCaptureIDs),
		GenerationMode:   generationMode,
		ModelName:        output.ModelName,
		TriggerKind:      triggerKind,
		OfflineEnforced:  offlineEnforced,
		Skipped:          false,
		CreatedAt:        now,
	}

	sectionsJSON, err := json.Marshal(result.Sections)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	agendaJSON, err := json.Marshal(result.SuggestedAgenda)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	actionsJSON, err := json.Marshal(result.OpenActionItems)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	attendeesJSON, err := json.Marshal(result.AttendeeContext)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	sourcesJSON, err := json.Marshal(result.SourceMeetingIDs)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}

	var scheduledParam pgtype.Timestamptz
	if input.ScheduledFor != nil {
		scheduledParam = pgtype.Timestamptz{Time: input.ScheduledFor.UTC(), Valid: true}
	}

	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if idemKeyStr != "" {
			if lockErr := idempotency.Lock(ctx, tx, idemKey); lockErr != nil {
				return lockErr
			}
			if rec, found, lookErr := idempotency.Lookup(ctx, tx, idemKey, reqHash); lookErr != nil {
				if errors.Is(lookErr, idempotency.ErrConflict) {
					return ErrIdempotencyConflict
				}
				return lookErr
			} else if found && !rec.Reserved && len(rec.Body) > 0 {
				var cached PreMeetingBriefResult
				if unmarshalErr := json.Unmarshal(rec.Body, &cached); unmarshalErr == nil {
					result = cached
					return nil
				}
			}
		}

		row, insErr := s.queries.WithTx(tx).InsertMeetingPreBrief(ctx, store.InsertMeetingPreBriefParams{
			ID:               briefID,
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CalendarSeriesID: seriesID,
			TargetMeetingID:  optionalText(targetMeetingID),
			ScheduledFor:     scheduledParam,
			Headline:         result.Headline,
			BriefMarkdown:    result.BriefMarkdown,
			Sections:         sectionsJSON,
			SuggestedAgenda:  agendaJSON,
			OpenActionItems:  actionsJSON,
			AttendeeContext:  attendeesJSON,
			SourceCaptureIds: sourcesJSON,
			GenerationMode:   result.GenerationMode,
			ModelName:        result.ModelName,
			TriggerKind:      result.TriggerKind,
		})
		if insErr != nil {
			return fmt.Errorf("persist pre-meeting brief: %w", insErr)
		}
		if row.CreatedAt.Valid {
			result.CreatedAt = row.CreatedAt.Time.UTC()
		}
		if idemKeyStr != "" {
			encodedResp, encErr := json.Marshal(result)
			if encErr != nil {
				return encErr
			}
			if saveErr := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: result.ID,
				Status:     http.StatusOK,
				Body:       encodedResp,
			}); saveErr != nil {
				return saveErr
			}
		}
		return nil
	})
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	return result, nil
}

func (s *Service) offlineRequired(ctx context.Context, tenantID string, localOnly bool) bool {
	if localOnly {
		return true
	}
	if s.isAirgapped != nil && s.isAirgapped() {
		return true
	}
	if s.isCloudBlocked != nil && s.isCloudBlocked(ctx, tenantID) {
		return true
	}
	return false
}

func (s *Service) collectPublishedSeriesSummaries(
	ctx context.Context,
	tenantID, ownerActorID, seriesID, excludeMeetingID string,
	maxPrior int,
) ([]PreBriefPriorSummary, []string, []PreBriefActionItem, error) {
	rows, err := s.queries.ListRecentPublishedSeriesCaptures(ctx, store.ListRecentPublishedSeriesCapturesParams{
		OwnerActorID:     ownerActorID,
		TenantID:         tenantID,
		CalendarSeriesID: seriesID,
		ExcludeMeetingID: optionalText(excludeMeetingID),
		LimitRows:        int32(maxPrior),
	})
	if err != nil {
		return nil, nil, nil, fmt.Errorf("list recent series captures: %w", err)
	}

	summaries := make([]PreBriefPriorSummary, 0, len(rows))
	sourceIDs := make([]string, 0, len(rows))
	var parsedActions []PreBriefActionItem

	for _, row := range rows {
		sourceIDs = append(sourceIDs, row.ID)
		title := ""
		summaryMD := ""

		// Strictly NEVER read meeting_memos or memo-fused summaries from any user
		// so private memos can never leak into a pre-meeting brief.
		if !row.LastSummaryMemoFused && !row.QuickNotesMemoFused && s.loadMemorySummary != nil {
			if loadedTitle, loadedSummary, loadErr := s.loadMemorySummary(ctx, tenantID, ownerActorID, row.ID); loadErr == nil {
				title = strings.TrimSpace(loadedTitle)
				summaryMD = strings.TrimSpace(loadedSummary)
			}
		}
		if summaryMD == "" && !row.QuickNotesMemoFused && row.QuickNotesState.Valid && row.QuickNotesState.String == "ready" {
			qnTitle, qnSummary := quickNotesFallbackSummary(row.QuickNotes)
			if title == "" {
				title = qnTitle
			}
			summaryMD = qnSummary
			parsedActions = append(parsedActions, extractActionItemsFromQuickNotes(row.ID, row.QuickNotes)...)
		}
		if summaryMD == "" {
			continue
		}
		if title == "" {
			if rn := strings.TrimSpace(row.RoomName); rn != "" {
				title = rn
			} else {
				title = "Meeting " + row.CreatedAt.Time.UTC().Format(time.DateOnly)
			}
		}
		summaries = append(summaries, PreBriefPriorSummary{
			MeetingID:       row.ID,
			Title:           clipMeetingRunes(title, MaxShareTitleRunes),
			MeetingDate:     row.CreatedAt.Time.UTC().Format(time.DateOnly),
			SummaryMarkdown: clipMeetingRunes(summaryMD, MaxPreBriefSummaryExcerptRunes),
		})
	}
	return summaries, sourceIDs, parsedActions, nil
}

func (s *Service) collectSeriesOpenActionItems(
	ctx context.Context,
	tenantID, ownerActorID string,
	sourceCaptureIDs []string,
	summaryActions []PreBriefActionItem,
) ([]PreBriefActionItem, error) {
	items := make([]PreBriefActionItem, 0, MaxPreBriefActionItems)
	seen := make(map[string]struct{})
	add := func(item PreBriefActionItem) {
		if len(items) >= MaxPreBriefActionItems {
			return
		}
		key := strings.ToLower(strings.TrimSpace(item.Content))
		if key == "" {
			return
		}
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		items = append(items, item)
	}

	if len(sourceCaptureIDs) > 0 {
		trackingRows, err := s.queries.ListOwnerOpenTrackingItemsForMeetings(ctx, store.ListOwnerOpenTrackingItemsForMeetingsParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			LimitRows:    100,
		})
		if err != nil {
			return nil, fmt.Errorf("list open tracking items: %w", err)
		}
		for _, row := range trackingRows {
			matchedCaptureID := matchTrackingSourceCapture(row.SourceRef, sourceCaptureIDs)
			if matchedCaptureID == "" {
				continue
			}
			dueText := strings.TrimSpace(row.DueText.String)
			if dueText == "" && row.DueAt.Valid {
				dueText = row.DueAt.Time.UTC().Format(time.DateOnly)
			}
			add(PreBriefActionItem{
				ID:              row.ID,
				Source:          "tracking_" + row.Kind,
				SourceMeetingID: matchedCaptureID,
				Content:         clipMeetingRunes(strings.TrimSpace(row.Content), 240),
				DueText:         clipMeetingRunes(dueText, 80),
			})
		}
	}

	for _, action := range summaryActions {
		add(action)
	}
	return items, nil
}

func (s *Service) collectPersonalWikiAttendeeContext(
	ctx context.Context,
	tenantID, ownerActorID string,
	sourceCaptureIDs []string,
	requestedAttendees []string,
) ([]PreBriefAttendeeContext, error) {
	targetNames := make([]string, 0, len(requestedAttendees)+8)
	targetPageKeys := make(map[string]struct{})
	targetDocIDs := make(map[string]struct{})
	addName := func(raw string) {
		n := strings.TrimSpace(raw)
		if n != "" && !slices.ContainsFunc(targetNames, func(existing string) bool {
			return strings.EqualFold(existing, n)
		}) {
			targetNames = append(targetNames, n)
		}
	}
	for _, a := range requestedAttendees {
		addName(a)
	}

	if len(sourceCaptureIDs) > 0 {
		bindings, err := s.queries.ListSeriesSpeakerBindingsForOwner(ctx, store.ListSeriesSpeakerBindingsForOwnerParams{
			TenantID:          tenantID,
			OwnerActorID:      ownerActorID,
			CaptureSessionIds: sourceCaptureIDs,
		})
		if err != nil {
			return nil, fmt.Errorf("list series speaker bindings: %w", err)
		}
		for _, b := range bindings {
			if b.IsSelf {
				continue
			}
			addName(b.DisplayName)
			if b.WikiContactID.Valid && strings.TrimSpace(b.WikiContactID.String) != "" {
				targetPageKeys[strings.ToLower(strings.TrimSpace(b.WikiContactID.String))] = struct{}{}
			}
			if b.ContactDocumentID.Valid && strings.TrimSpace(b.ContactDocumentID.String) != "" {
				targetDocIDs[strings.TrimSpace(b.ContactDocumentID.String)] = struct{}{}
			}
		}
	}

	if len(targetNames) == 0 && len(targetPageKeys) == 0 && len(targetDocIDs) == 0 {
		return []PreBriefAttendeeContext{}, nil
	}

	wikiRows, err := s.queries.ListOwnerPersonalWikiAttendeePages(ctx, store.ListOwnerPersonalWikiAttendeePagesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    200,
	})
	if err != nil {
		return nil, fmt.Errorf("list owner Personal Wiki attendee pages: %w", err)
	}

	out := make([]PreBriefAttendeeContext, 0, min(len(wikiRows), MaxPreBriefAttendeeContext))
	for _, page := range wikiRows {
		if len(out) >= MaxPreBriefAttendeeContext {
			break
		}
		matchedName := matchAttendeeWikiPage(page, targetNames, targetPageKeys, targetDocIDs)
		if matchedName == "" {
			continue
		}
		excerpt := summarizeWikiPageForBrief(page.Title, page.Markdown)
		if excerpt == "" {
			excerpt = strings.TrimSpace(page.Title)
		}
		out = append(out, PreBriefAttendeeContext{
			DisplayName: matchedName,
			PageKey:     page.PageKey,
			DocumentID:  page.DocumentID,
			Excerpt:     clipMeetingRunes(excerpt, MaxPreBriefWikiExcerptRunes),
		})
	}
	return out, nil
}

func matchTrackingSourceCapture(sourceRef string, captureIDs []string) string {
	ref := strings.TrimSpace(sourceRef)
	if ref == "" {
		return ""
	}
	for _, cid := range captureIDs {
		if cid != "" && strings.Contains(ref, cid) {
			return cid
		}
	}
	return ""
}

func extractActionItemsFromQuickNotes(meetingID string, raw []byte) []PreBriefActionItem {
	if len(raw) == 0 {
		return nil
	}
	var notes struct {
		Sections []struct {
			Heading string   `json:"heading"`
			Bullets []string `json:"bullets"`
		} `json:"sections"`
	}
	if err := json.Unmarshal(raw, &notes); err != nil {
		return nil
	}
	var out []PreBriefActionItem
	for _, sec := range notes.Sections {
		h := strings.ToLower(strings.TrimSpace(sec.Heading))
		if !strings.Contains(h, "action") && !strings.Contains(h, "next step") && !strings.Contains(h, "follow") && !strings.Contains(h, "todo") && !strings.Contains(h, "open question") {
			continue
		}
		for _, bullet := range sec.Bullets {
			trimmed := strings.TrimSpace(bullet)
			if trimmed == "" {
				continue
			}
			out = append(out, PreBriefActionItem{
				Source:          "prior_summary",
				SourceMeetingID: meetingID,
				Content:         clipMeetingRunes(trimmed, 240),
			})
		}
	}
	return out
}

func matchAttendeeWikiPage(
	page store.ListOwnerPersonalWikiAttendeePagesRow,
	targetNames []string,
	targetPageKeys map[string]struct{},
	targetDocIDs map[string]struct{},
) string {
	lowerKey := strings.ToLower(strings.TrimSpace(page.PageKey))
	if _, ok := targetPageKeys[lowerKey]; ok {
		if strings.TrimSpace(page.Title) != "" {
			return strings.TrimSpace(page.Title)
		}
		return page.PageKey
	}
	if _, ok := targetDocIDs[page.DocumentID]; ok {
		if strings.TrimSpace(page.Title) != "" {
			return strings.TrimSpace(page.Title)
		}
		return page.PageKey
	}
	lowerTitle := strings.ToLower(strings.TrimSpace(page.Title))
	for _, name := range targetNames {
		lowerName := strings.ToLower(strings.TrimSpace(name))
		if lowerName == "" {
			continue
		}
		slugName := strings.ReplaceAll(lowerName, " ", "-")
		if (lowerTitle != "" && (lowerTitle == lowerName || strings.Contains(lowerTitle, lowerName))) ||
			strings.Contains(lowerKey, slugName) ||
			strings.Contains(lowerKey, lowerName) {
			return name
		}
	}
	return ""
}

func summarizeWikiPageForBrief(title, markdown string) string {
	normalized := strings.ReplaceAll(markdown, "\r\n", "\n")
	if strings.HasPrefix(normalized, "---\n") {
		if idx := strings.Index(normalized[4:], "\n---"); idx >= 0 {
			normalized = normalized[4+idx+4:]
		}
	}
	lines := make([]string, 0, 6)
	for _, line := range strings.Split(normalized, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "# ") {
			continue
		}
		lines = append(lines, trimmed)
		if len(lines) >= 6 {
			break
		}
	}
	if len(lines) == 0 {
		return strings.TrimSpace(title)
	}
	return strings.Join(lines, " ")
}

func parsePreBriefJSON(raw []byte) (PreBriefSynthesisOutput, error) {
	var parsed PreBriefSynthesisOutput
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return PreBriefSynthesisOutput{}, fmt.Errorf("decode pre-brief json: %w", err)
	}
	parsed.Headline = clipMeetingRunes(strings.TrimSpace(parsed.Headline), 160)
	if parsed.Headline == "" {
		return PreBriefSynthesisOutput{}, errors.New("pre-brief headline is empty")
	}
	cleanSections := make([]PreBriefSection, 0, min(len(parsed.Sections), 4))
	for _, sec := range parsed.Sections {
		if len(cleanSections) >= 4 {
			break
		}
		h := clipMeetingRunes(strings.TrimSpace(sec.Heading), 100)
		bullets := make([]string, 0, min(len(sec.Bullets), 6))
		for _, b := range sec.Bullets {
			if len(bullets) >= 6 {
				break
			}
			if trimmed := clipMeetingRunes(strings.TrimSpace(b), 280); trimmed != "" {
				bullets = append(bullets, trimmed)
			}
		}
		if h != "" && len(bullets) > 0 {
			cleanSections = append(cleanSections, PreBriefSection{Heading: h, Bullets: bullets})
		}
	}
	parsed.Sections = cleanSections
	cleanAgenda := make([]string, 0, min(len(parsed.SuggestedAgenda), 6))
	for _, item := range parsed.SuggestedAgenda {
		if len(cleanAgenda) >= 6 {
			break
		}
		if trimmed := clipMeetingRunes(strings.TrimSpace(item), 200); trimmed != "" {
			cleanAgenda = append(cleanAgenda, trimmed)
		}
	}
	parsed.SuggestedAgenda = cleanAgenda
	return parsed, nil
}

func buildDeterministicPreBrief(
	seriesID, meetingTitle string,
	priorSummaries []PreBriefPriorSummary,
	openActions []PreBriefActionItem,
	attendeeCtx []PreBriefAttendeeContext,
) PreBriefSynthesisOutput {
	headline := "Pre-Meeting Brief"
	if strings.TrimSpace(meetingTitle) != "" {
		headline = "Pre-Meeting Brief: " + strings.TrimSpace(meetingTitle)
	} else if len(priorSummaries) > 0 && strings.TrimSpace(priorSummaries[0].Title) != "" {
		headline = "Pre-Meeting Brief: " + strings.TrimSpace(priorSummaries[0].Title)
	} else if seriesID != "" {
		headline = "Pre-Meeting Brief: " + seriesID
	}

	var sections []PreBriefSection
	if len(priorSummaries) > 0 {
		bullets := make([]string, 0, len(priorSummaries))
		for _, ps := range priorSummaries {
			firstLine := firstConciseLine(ps.SummaryMarkdown)
			bullets = append(bullets, fmt.Sprintf("%s (%s): %s", ps.Title, ps.MeetingDate, clipMeetingRunes(firstLine, 200)))
		}
		sections = append(sections, PreBriefSection{
			Heading: "Recent Series Context",
			Bullets: bullets,
		})
	}
	if len(openActions) > 0 {
		bullets := make([]string, 0, min(len(openActions), 6))
		for i := range min(len(openActions), 6) {
			line := openActions[i].Content
			if openActions[i].DueText != "" {
				line += " (Due: " + openActions[i].DueText + ")"
			}
			bullets = append(bullets, line)
		}
		sections = append(sections, PreBriefSection{
			Heading: "Open Action Items",
			Bullets: bullets,
		})
	}
	if len(attendeeCtx) > 0 {
		bullets := make([]string, 0, min(len(attendeeCtx), 6))
		for i := range min(len(attendeeCtx), 6) {
			bullets = append(bullets, fmt.Sprintf("%s: %s", attendeeCtx[i].DisplayName, clipMeetingRunes(attendeeCtx[i].Excerpt, 180)))
		}
		sections = append(sections, PreBriefSection{
			Heading: "Attendee Context (Personal Wiki)",
			Bullets: bullets,
		})
	}
	if len(sections) == 0 {
		sections = append(sections, PreBriefSection{
			Heading: "Preparation Status",
			Bullets: []string{"No prior published series summaries or open action items were found yet."},
		})
	}

	agenda := make([]string, 0, 4)
	if len(openActions) > 0 {
		agenda = append(agenda, "Review status of "+fmt.Sprintf("%d", len(openActions))+" open action item(s) carried from prior sessions")
	}
	if len(priorSummaries) > 0 {
		agenda = append(agenda, "Follow up on decisions and open questions from "+priorSummaries[0].Title)
	}
	agenda = append(agenda, "Align on priorities, owners, and target dates for the upcoming cycle")

	return PreBriefSynthesisOutput{
		Headline:        headline,
		Sections:        sections,
		SuggestedAgenda: agenda,
	}
}

func renderPreBriefMarkdown(output PreBriefSynthesisOutput, openActions []PreBriefActionItem, attendeeCtx []PreBriefAttendeeContext) string {
	var out strings.Builder
	out.WriteString("# ")
	out.WriteString(strings.ReplaceAll(strings.ReplaceAll(output.Headline, "\r", " "), "\n", " "))
	for _, sec := range output.Sections {
		if strings.TrimSpace(sec.Heading) == "" || len(sec.Bullets) == 0 {
			continue
		}
		out.WriteString("\n\n## ")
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
	if len(output.SuggestedAgenda) > 0 {
		out.WriteString("\n\n## Suggested Agenda\n")
		for i, item := range output.SuggestedAgenda {
			fmt.Fprintf(&out, "%d. %s\n", i+1, strings.TrimSpace(item))
		}
	}
	if len(openActions) == 0 && len(attendeeCtx) == 0 && len(output.Sections) == 0 {
		out.WriteString("\n\nNo prior series context available yet.\n")
	}
	return strings.TrimSpace(out.String())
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

func extractFirstJSONObject(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "```") {
		if nl := strings.IndexByte(trimmed, '\n'); nl >= 0 {
			trimmed = trimmed[nl+1:]
		}
		if end := strings.LastIndex(trimmed, "```"); end >= 0 {
			trimmed = trimmed[:end]
		}
		trimmed = strings.TrimSpace(trimmed)
	}
	start := strings.IndexByte(trimmed, '{')
	end := strings.LastIndexByte(trimmed, '}')
	if start < 0 || end <= start {
		return ""
	}
	return trimmed[start : end+1]
}

func firstConciseLine(md string) string {
	fallback := ""
	for _, line := range strings.Split(strings.ReplaceAll(md, "\r\n", "\n"), "\n") {
		raw := strings.TrimSpace(line)
		if raw == "" {
			continue
		}
		trimmed := strings.TrimSpace(strings.TrimLeft(raw, "#-* "))
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(raw, "#") {
			if fallback == "" {
				fallback = trimmed
			}
			continue
		}
		return trimmed
	}
	if fallback != "" {
		return fallback
	}
	return strings.TrimSpace(md)
}

func clipMeetingRunes(text string, limit int) string {
	if limit <= 0 || utf8.RuneCountInString(text) <= limit {
		return text
	}
	runes := []rune(text)
	return string(runes[:limit])
}

func nonNilSections(in []PreBriefSection) []PreBriefSection {
	if in == nil {
		return []PreBriefSection{}
	}
	return in
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func nonNilActionItems(in []PreBriefActionItem) []PreBriefActionItem {
	if in == nil {
		return []PreBriefActionItem{}
	}
	return in
}

func nonNilAttendeeContext(in []PreBriefAttendeeContext) []PreBriefAttendeeContext {
	if in == nil {
		return []PreBriefAttendeeContext{}
	}
	return in
}
