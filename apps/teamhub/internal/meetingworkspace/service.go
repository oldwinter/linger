package meetingworkspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
)

const (
	// MaxMemoRunes bounds an owner-private meeting memo.
	MaxMemoRunes = 100_000
	// MaxAutoFormatInstructionRunes bounds custom Auto format instructions.
	MaxAutoFormatInstructionRunes = 2_000
	// MaxTemplatePromptRunes bounds custom template prompt instructions.
	MaxTemplatePromptRunes = 4_000
	// MaxTemplateSections bounds sections per custom template.
	MaxTemplateSections = 12
)

var (
	// ErrNotFound reports a missing or unauthorized meeting workspace resource.
	ErrNotFound = errors.New("meeting workspace resource not found")
	// ErrMemoConflict reports a stale optimistic-lock version on meeting memo save.
	ErrMemoConflict = errors.New("meeting memo version conflict")
	// ErrTranscriptConflict reports a stale optimistic-lock version on transcript edit.
	ErrTranscriptConflict = errors.New("meeting transcript version conflict")
	// ErrInvalidInput reports malformed input outside specific validation errors.
	ErrInvalidInput = errors.New("meeting workspace input is invalid")
	// ErrBuiltinTemplateImmutable reports an attempt to modify or delete a built-in template.
	ErrBuiltinTemplateImmutable = errors.New("built-in summary templates cannot be modified or deleted")
	// ErrTemplateSlugConflict reports a duplicate custom template slug.
	ErrTemplateSlugConflict = errors.New("summary template slug already exists")
)

// RoomMessagePublisher publishes a formatted meeting summary into an authorized Room.
type RoomMessagePublisher func(ctx context.Context, accountID, roomID, markdown string) (string, error)

// SummaryLoader loads the AI-generated summary markdown for one capture when available.
type SummaryLoader func(ctx context.Context, tenantID, ownerActorID, captureSessionID string) (title string, summaryMarkdown string, err error)

// Service implements all Anarlog Wave 1 meeting workspace operations.
type Service struct {
	pool              *pgxpool.Pool
	queries           *store.Queries
	logger            *slog.Logger
	publishToRoom     RoomMessagePublisher
	loadMemorySummary SummaryLoader
}

// Config configures a meetingworkspace Service.
type Config struct {
	Pool              *pgxpool.Pool
	Logger            *slog.Logger
	PublishToRoom     RoomMessagePublisher
	LoadMemorySummary SummaryLoader
}

// New constructs a meetingworkspace Service backed by PostgreSQL.
func New(cfg Config) *Service {
	var q *store.Queries
	if cfg.Pool != nil {
		q = store.New(cfg.Pool)
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		pool:              cfg.Pool,
		queries:           q,
		logger:            logger,
		publishToRoom:     cfg.PublishToRoom,
		loadMemorySummary: cfg.LoadMemorySummary,
	}
}

// Memo is an owner-private meeting memo with optimistic-locking version.
type Memo struct {
	CaptureSessionID string
	MemoMarkdown     string
	Version          int
	UpdatedAt        *time.Time
}

// SelfSpeakerProfile holds actor-level "This is me" speaker attribution defaults.
type SelfSpeakerProfile struct {
	DisplayName      string
	DefaultSpeakerID string
	WikiContactID    string
}

// SpeakerBinding is a resolved meeting speaker entry.
type SpeakerBinding struct {
	SpeakerID         string
	FallbackLabel     string
	DisplayName       string
	WikiContactID     string
	ContactDocumentID string
	IsSelf            bool
	SegmentCount      int
	UpdatedAt         *time.Time
}

// TranscriptWorkspace is the full read model for a meeting's transcript editor.
type TranscriptWorkspace struct {
	CaptureSessionID   string
	RevisionVersion    int
	UpdatedAt          *time.Time
	BaseOffsetMS       int64
	HasEdits           bool
	Segments           []ResolvedSegment
	OriginalSegments   []StoredSegment
	Speakers           []SpeakerBinding
	SelfSpeakerProfile *SelfSpeakerProfile
	RenderedMarkdown   string
	OriginalMarkdown   string
}

// WorkspacePreferences holds per-owner meeting workspace settings.
type WorkspacePreferences struct {
	AutoSummarizeMeetings  bool
	DefaultTemplateID      string
	DefaultLengthMode      LengthMode
	AutoFormatInstructions string
	AutoFormatVariables    []string
	FavoriteTemplateIDs    []string
	SelfSpeakerProfile     *SelfSpeakerProfile
	UpdatedAt              *time.Time
}

// SeriesTemplateDefault maps a recurring calendar series to a default template.
type SeriesTemplateDefault struct {
	CalendarSeriesID string
	TemplateID       string
	LengthMode       LengthMode
	UpdatedAt        time.Time
}

// ShareInput specifies a meeting share or export request.
type ShareInput struct {
	AccountID       string
	TenantID        string
	OwnerActorID    string
	CaptureID       string
	Format          string
	IncludeMemo     bool
	TargetRoomID    string
	SummaryMarkdown string
	Title           string
}

// ShareResult is the formatted output of a meeting share or export operation.
type ShareResult struct {
	CaptureSessionID string
	Title            string
	SummaryMarkdown  string
	MemoIncluded     bool
	ExportedMarkdown string
	Format           string
	SharedMessageID  string
}

// SummaryGenerationContext carries fused generation settings for Quick Notes or
// full meeting summaries.
type SummaryGenerationContext struct {
	AutoSummarizeMeetings  bool
	Template               Template
	LengthMode             LengthMode
	AutoFormatInstructions string
	AutoFormatVariables    []string
	MemoMarkdown           string
	EffectiveTranscript    string
	Attendees              []string
}

// GetMemo reads the caller's private memo for one authorized meeting capture.
func (s *Service) GetMemo(ctx context.Context, tenantID, ownerActorID, captureID string) (Memo, error) {
	if _, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID); err != nil {
		return Memo{}, err
	}
	row, err := s.queries.GetMeetingMemo(ctx, store.GetMeetingMemoParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Memo{
			CaptureSessionID: captureID,
			MemoMarkdown:     "",
			Version:          0,
		}, nil
	}
	if err != nil {
		return Memo{}, fmt.Errorf("read meeting memo: %w", err)
	}
	return memoFromRow(row), nil
}

// PutMemo saves the caller's private memo using atomic optimistic locking.
func (s *Service) PutMemo(
	ctx context.Context,
	tenantID, ownerActorID, captureID, memoMarkdown string,
	expectedVersion int,
	expectedUpdatedAt *time.Time,
) (Memo, error) {
	if expectedVersion < 0 || utf8.RuneCountInString(memoMarkdown) > MaxMemoRunes {
		return Memo{}, fmt.Errorf("%w: memo exceeds bounds or expected_version is negative", ErrInvalidInput)
	}
	if _, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID); err != nil {
		return Memo{}, err
	}

	var saved Memo
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if expectedVersion == 0 {
			row, err := q.InsertMeetingMemoInitial(ctx, store.InsertMeetingMemoInitialParams{
				TenantID:         tenantID,
				OwnerActorID:     ownerActorID,
				CaptureSessionID: captureID,
				MemoMarkdown:     memoMarkdown,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrMemoConflict
			}
			if err != nil {
				return fmt.Errorf("insert meeting memo: %w", err)
			}
			saved = memoFromRow(row)
			return nil
		}

		if expectedUpdatedAt != nil {
			current, err := q.GetMeetingMemo(ctx, store.GetMeetingMemoParams{
				TenantID:         tenantID,
				OwnerActorID:     ownerActorID,
				CaptureSessionID: captureID,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrMemoConflict
			}
			if err != nil {
				return fmt.Errorf("check meeting memo timestamp: %w", err)
			}
			if !current.UpdatedAt.Valid || !current.UpdatedAt.Time.UTC().Truncate(time.Millisecond).Equal(expectedUpdatedAt.UTC().Truncate(time.Millisecond)) {
				return ErrMemoConflict
			}
		}

		row, err := q.UpdateMeetingMemoCAS(ctx, store.UpdateMeetingMemoCASParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: captureID,
			MemoMarkdown:     memoMarkdown,
			ExpectedVersion:  int32(expectedVersion),
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrMemoConflict
		}
		if err != nil {
			return fmt.Errorf("update meeting memo: %w", err)
		}
		saved = memoFromRow(row)
		return nil
	})
	if err != nil {
		return Memo{}, err
	}
	return saved, nil
}

// ShareMeetingSummary formats (and optionally publishes to a Room) a meeting
// summary while enforcing hard private-memo isolation: memo_markdown is NEVER
// read or appended unless input.IncludeMemo is explicitly true.
func (s *Service) ShareMeetingSummary(ctx context.Context, input ShareInput) (ShareResult, error) {
	capture, err := s.authorizeCapture(ctx, input.TenantID, input.OwnerActorID, input.CaptureID)
	if err != nil {
		return ShareResult{}, err
	}

	format := strings.TrimSpace(strings.ToLower(input.Format))
	if format == "" {
		format = "markdown"
	}
	if format != "markdown" && format != "json" {
		return ShareResult{}, fmt.Errorf("%w: unsupported share format %q", ErrInvalidInput, input.Format)
	}

	title := strings.TrimSpace(input.Title)
	summary := strings.TrimSpace(input.SummaryMarkdown)
	if summary == "" && s.loadMemorySummary != nil {
		loadedTitle, loadedSummary, loadErr := s.loadMemorySummary(ctx, input.TenantID, input.OwnerActorID, input.CaptureID)
		if loadErr == nil {
			if title == "" {
				title = strings.TrimSpace(loadedTitle)
			}
			summary = strings.TrimSpace(loadedSummary)
		}
	}
	if summary == "" {
		qnTitle, qnSummary := quickNotesFallbackSummary(capture.QuickNotes)
		if title == "" {
			title = qnTitle
		}
		summary = qnSummary
	}
	if title == "" {
		title = "Meeting Summary"
	}

	var exported strings.Builder
	exported.WriteString("# ")
	exported.WriteString(strings.ReplaceAll(strings.ReplaceAll(title, "\r", " "), "\n", " "))
	if summary != "" {
		exported.WriteString("\n\n")
		exported.WriteString(summary)
	}

	// HARD PRIVACY RED LINE: Never query or attach memo_markdown unless
	// input.IncludeMemo was explicitly set to true by the caller.
	memoIncluded := false
	if input.IncludeMemo {
		memo, memoErr := s.queries.GetMeetingMemo(ctx, store.GetMeetingMemoParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: input.CaptureID,
		})
		if memoErr != nil && !errors.Is(memoErr, pgx.ErrNoRows) {
			return ShareResult{}, fmt.Errorf("read meeting memo for explicit share: %w", memoErr)
		}
		if memoErr == nil && strings.TrimSpace(memo.MemoMarkdown) != "" {
			memoIncluded = true
			exported.WriteString("\n\n## Private Memo\n\n")
			exported.WriteString(strings.TrimSpace(memo.MemoMarkdown))
		}
	}

	finalMarkdown := strings.TrimSpace(exported.String())
	result := ShareResult{
		CaptureSessionID: input.CaptureID,
		Title:            title,
		SummaryMarkdown:  summary,
		MemoIncluded:     memoIncluded,
		ExportedMarkdown: finalMarkdown,
		Format:           format,
	}

	if roomID := strings.TrimSpace(input.TargetRoomID); roomID != "" {
		if s.publishToRoom == nil {
			return ShareResult{}, fmt.Errorf("%w: room sharing is unavailable", ErrInvalidInput)
		}
		msgID, pubErr := s.publishToRoom(ctx, input.AccountID, roomID, finalMarkdown)
		if pubErr != nil {
			return ShareResult{}, pubErr
		}
		result.SharedMessageID = msgID
	}

	return result, nil
}

// GetTranscript reads the meeting's effective revised transcript, immutable
// original ASR segments, and resolved speaker bindings ("This is me").
func (s *Service) GetTranscript(ctx context.Context, tenantID, ownerActorID, captureID string) (TranscriptWorkspace, error) {
	capture, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID)
	if err != nil {
		return TranscriptWorkspace{}, err
	}
	return s.buildTranscriptWorkspace(ctx, s.queries, capture, tenantID, ownerActorID)
}

// ApplyTranscriptEdit applies an optimistic-locked non-destructive edit, split,
// merge, speaker assignment, or reset to the owner's transcript revision.
func (s *Service) ApplyTranscriptEdit(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	input TranscriptEditInput,
) (TranscriptWorkspace, error) {
	if input.ExpectedVersion < 0 {
		return TranscriptWorkspace{}, fmt.Errorf("%w: expected_version must be >= 0", ErrInvalidInput)
	}
	capture, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID)
	if err != nil {
		return TranscriptWorkspace{}, err
	}

	var workspace TranscriptWorkspace
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		origRows, err := q.ListMeetingOriginalTranscriptSegments(ctx, captureID)
		if err != nil {
			return fmt.Errorf("list original transcript segments: %w", err)
		}
		var clipEnd *int64
		if capture.TranscriptEndOffsetMs.Valid {
			v := capture.TranscriptEndOffsetMs.Int64
			clipEnd = &v
		}
		original := SegmentsFromOriginal(origRows, clipEnd)

		revRow, revErr := q.GetMeetingTranscriptRevision(ctx, store.GetMeetingTranscriptRevisionParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: captureID,
		})
		if revErr != nil && !errors.Is(revErr, pgx.ErrNoRows) {
			return fmt.Errorf("read transcript revision: %w", revErr)
		}

		currentVersion := 0
		currentSegments := original
		if revErr == nil {
			currentVersion = int(revRow.Version)
			var decoded []StoredSegment
			if err := json.Unmarshal(revRow.Segments, &decoded); err != nil {
				return fmt.Errorf("decode transcript revision: %w", err)
			}
			currentSegments = decoded
		}
		if currentVersion != input.ExpectedVersion {
			return ErrTranscriptConflict
		}

		nextSegments, hasEdits, editErr := ApplyTranscriptEdit(currentSegments, original, input)
		if editErr != nil {
			return editErr
		}
		encoded, err := json.Marshal(nextSegments)
		if err != nil {
			return fmt.Errorf("encode transcript revision: %w", err)
		}

		if currentVersion == 0 {
			if _, err := q.InsertMeetingTranscriptRevisionInitial(ctx, store.InsertMeetingTranscriptRevisionInitialParams{
				TenantID:         tenantID,
				OwnerActorID:     ownerActorID,
				CaptureSessionID: captureID,
				Segments:         encoded,
				HasEdits:         hasEdits,
			}); errors.Is(err, pgx.ErrNoRows) {
				return ErrTranscriptConflict
			} else if err != nil {
				return fmt.Errorf("insert transcript revision: %w", err)
			}
		} else {
			if _, err := q.UpdateMeetingTranscriptRevisionCAS(ctx, store.UpdateMeetingTranscriptRevisionCASParams{
				TenantID:         tenantID,
				OwnerActorID:     ownerActorID,
				CaptureSessionID: captureID,
				Segments:         encoded,
				HasEdits:         hasEdits,
				ExpectedVersion:  int32(currentVersion),
			}); errors.Is(err, pgx.ErrNoRows) {
				return ErrTranscriptConflict
			} else if err != nil {
				return fmt.Errorf("update transcript revision: %w", err)
			}
		}

		workspace, err = s.buildTranscriptWorkspace(ctx, q, capture, tenantID, ownerActorID)
		return err
	})
	if err != nil {
		return TranscriptWorkspace{}, err
	}
	return workspace, nil
}

// UpsertSpeakerInput describes a meeting-wide speaker rename, Wiki contact link,
// or "This is me" self-speaker binding.
type UpsertSpeakerInput struct {
	SpeakerID         string
	DisplayName       string
	WikiContactID     string
	ContactDocumentID string
	IsSelf            bool
	SaveAsSelfProfile *bool
}

// UpsertSpeaker saves a meeting speaker binding and optionally updates the
// actor-level "This is me" self speaker profile.
func (s *Service) UpsertSpeaker(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	input UpsertSpeakerInput,
) (SpeakerBinding, *SelfSpeakerProfile, error) {
	speakerID := strings.TrimSpace(input.SpeakerID)
	displayName := strings.TrimSpace(input.DisplayName)
	if !speakerIDPattern.MatchString(speakerID) || displayName == "" || utf8.RuneCountInString(displayName) > 120 {
		return SpeakerBinding{}, nil, fmt.Errorf("%w: invalid speaker_id or display_name", ErrInvalidInput)
	}
	if _, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID); err != nil {
		return SpeakerBinding{}, nil, err
	}

	var result SpeakerBinding
	var updatedSelf *SelfSpeakerProfile
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if input.IsSelf {
			if err := q.ClearMeetingSelfSpeaker(ctx, store.ClearMeetingSelfSpeakerParams{
				TenantID:         tenantID,
				OwnerActorID:     ownerActorID,
				CaptureSessionID: captureID,
				KeepSpeakerID:    speakerID,
			}); err != nil {
				return fmt.Errorf("clear previous self speaker: %w", err)
			}
		}
		row, err := q.UpsertMeetingSpeakerBinding(ctx, store.UpsertMeetingSpeakerBindingParams{
			TenantID:          tenantID,
			OwnerActorID:      ownerActorID,
			CaptureSessionID:  captureID,
			SpeakerID:         speakerID,
			DisplayName:       displayName,
			WikiContactID:     optionalText(input.WikiContactID),
			ContactDocumentID: optionalText(input.ContactDocumentID),
			IsSelf:            input.IsSelf,
		})
		if err != nil {
			return fmt.Errorf("upsert speaker binding: %w", err)
		}
		saveSelf := input.IsSelf
		if input.SaveAsSelfProfile != nil {
			saveSelf = *input.SaveAsSelfProfile && input.IsSelf
		}
		if saveSelf {
			prefs, err := s.readPreferencesTx(ctx, q, tenantID, ownerActorID)
			if err != nil {
				return err
			}
			profile := &SelfSpeakerProfile{
				DisplayName:      displayName,
				DefaultSpeakerID: speakerID,
				WikiContactID:    strings.TrimSpace(input.WikiContactID),
			}
			prefs.SelfSpeakerProfile = profile
			if _, err := s.savePreferencesTx(ctx, q, tenantID, ownerActorID, prefs); err != nil {
				return err
			}
			updatedSelf = profile
		}
		ts := row.UpdatedAt.Time.UTC()
		result = SpeakerBinding{
			SpeakerID:         row.SpeakerID,
			FallbackLabel:     fallbackSpeakerLabel(row.SpeakerID),
			DisplayName:       row.DisplayName,
			WikiContactID:     row.WikiContactID.String,
			ContactDocumentID: row.ContactDocumentID.String,
			IsSelf:            row.IsSelf,
			UpdatedAt:         &ts,
		}
		return nil
	})
	if err != nil {
		return SpeakerBinding{}, nil, err
	}
	return result, updatedSelf, nil
}

// DeleteSpeaker removes a custom per-meeting speaker binding.
func (s *Service) DeleteSpeaker(ctx context.Context, tenantID, ownerActorID, captureID, speakerID string) error {
	if _, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID); err != nil {
		return err
	}
	_, err := s.queries.DeleteMeetingSpeakerBinding(ctx, store.DeleteMeetingSpeakerBindingParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
		SpeakerID:        strings.TrimSpace(speakerID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

// GetPreferences reads the owner's meeting workspace preferences.
func (s *Service) GetPreferences(ctx context.Context, tenantID, ownerActorID string) (WorkspacePreferences, error) {
	return s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
}

// UpdatePreferencesInput carries partial updates for WorkspacePreferences.
type UpdatePreferencesInput struct {
	AutoSummarizeMeetings *bool
	DefaultTemplateID     *string
	DefaultLengthMode     *string
	AutoFormatSet         bool
	AutoFormatInstruction string
	AutoFormatVariables   []string
	SelfSpeakerProfileSet bool
	SelfSpeakerProfile    *SelfSpeakerProfile
}

// UpdatePreferences validates and persists owner meeting workspace preferences.
func (s *Service) UpdatePreferences(ctx context.Context, tenantID, ownerActorID string, input UpdatePreferencesInput) (WorkspacePreferences, error) {
	current, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
	if err != nil {
		return WorkspacePreferences{}, err
	}
	if input.AutoSummarizeMeetings != nil {
		current.AutoSummarizeMeetings = *input.AutoSummarizeMeetings
	}
	if input.DefaultTemplateID != nil {
		tplID := strings.TrimSpace(*input.DefaultTemplateID)
		if _, err := s.resolveTemplateTx(ctx, s.queries, tenantID, ownerActorID, tplID, current.FavoriteTemplateIDs); err != nil {
			return WorkspacePreferences{}, fmt.Errorf("%w: unknown default_template_id %q", ErrInvalidInput, tplID)
		}
		current.DefaultTemplateID = tplID
	}
	if input.DefaultLengthMode != nil {
		mode := strings.TrimSpace(*input.DefaultLengthMode)
		if !ValidLengthMode(mode) {
			return WorkspacePreferences{}, fmt.Errorf("%w: invalid default_length_mode %q", ErrInvalidInput, mode)
		}
		current.DefaultLengthMode = LengthMode(mode)
	}
	if input.AutoFormatSet {
		if utf8.RuneCountInString(input.AutoFormatInstruction) > MaxAutoFormatInstructionRunes {
			return WorkspacePreferences{}, fmt.Errorf("%w: auto_format_preference.instructions exceeds max length", ErrInvalidInput)
		}
		if err := ValidateTemplateVariables(input.AutoFormatInstruction, input.AutoFormatVariables); err != nil {
			return WorkspacePreferences{}, err
		}
		current.AutoFormatInstructions = strings.TrimSpace(input.AutoFormatInstruction)
		current.AutoFormatVariables = normalizeStringSlice(input.AutoFormatVariables)
	}
	if input.SelfSpeakerProfileSet {
		if input.SelfSpeakerProfile == nil {
			current.SelfSpeakerProfile = nil
		} else {
			p := *input.SelfSpeakerProfile
			p.DisplayName = strings.TrimSpace(p.DisplayName)
			p.DefaultSpeakerID = strings.TrimSpace(p.DefaultSpeakerID)
			p.WikiContactID = strings.TrimSpace(p.WikiContactID)
			if p.DefaultSpeakerID != "" && !speakerIDPattern.MatchString(p.DefaultSpeakerID) {
				return WorkspacePreferences{}, fmt.Errorf("%w: invalid default_speaker_id", ErrInvalidInput)
			}
			if utf8.RuneCountInString(p.DisplayName) > 120 {
				return WorkspacePreferences{}, fmt.Errorf("%w: self speaker display_name too long", ErrInvalidInput)
			}
			current.SelfSpeakerProfile = &p
		}
	}
	return s.savePreferencesTx(ctx, s.queries, tenantID, ownerActorID, current)
}

// ListTemplates returns the 6 immutable bilingual built-in templates, user custom
// templates, and recurring calendar series default mappings.
func (s *Service) ListTemplates(ctx context.Context, tenantID, ownerActorID string) ([]Template, []SeriesTemplateDefault, error) {
	prefs, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
	if err != nil {
		return nil, nil, err
	}
	customRows, err := s.queries.ListMeetingSummaryTemplates(ctx, store.ListMeetingSummaryTemplatesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, nil, fmt.Errorf("list custom summary templates: %w", err)
	}
	builtins := BuiltinTemplates()
	for i := range builtins {
		builtins[i].IsFavorite = slices.Contains(prefs.FavoriteTemplateIDs, builtins[i].ID)
	}
	templates := make([]Template, 0, len(builtins)+len(customRows))
	templates = append(templates, builtins...)
	for _, row := range customRows {
		tpl, decErr := templateFromRow(row)
		if decErr != nil {
			return nil, nil, decErr
		}
		templates = append(templates, tpl)
	}
	seriesRows, err := s.queries.ListMeetingSeriesTemplateDefaults(ctx, store.ListMeetingSeriesTemplateDefaultsParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, nil, fmt.Errorf("list series template defaults: %w", err)
	}
	defaults := make([]SeriesTemplateDefault, 0, len(seriesRows))
	for _, row := range seriesRows {
		defaults = append(defaults, SeriesTemplateDefault{
			CalendarSeriesID: row.CalendarSeriesID,
			TemplateID:       row.TemplateID,
			LengthMode:       LengthMode(row.LengthMode),
			UpdatedAt:        row.UpdatedAt.Time.UTC(),
		})
	}
	return templates, defaults, nil
}

// CreateTemplateInput describes a new custom summary template.
type CreateTemplateInput struct {
	Slug               string
	NameEn             string
	NameZhCN           string
	DescriptionEn      string
	DescriptionZhCN    string
	Sections           []TemplateSection
	PromptInstructions string
	AllowedVariables   []string
	DefaultLengthMode  string
	IsFavorite         bool
}

// CreateTemplate validates and persists a custom summary template.
func (s *Service) CreateTemplate(ctx context.Context, tenantID, ownerActorID string, input CreateTemplateInput) (Template, error) {
	slug := strings.TrimSpace(strings.ToLower(input.Slug))
	nameEn := strings.TrimSpace(input.NameEn)
	if !templateSlugPattern.MatchString(slug) || nameEn == "" || utf8.RuneCountInString(nameEn) > 120 {
		return Template{}, fmt.Errorf("%w: invalid template slug or name_en", ErrInvalidInput)
	}
	if IsBuiltinTemplate(slug) {
		return Template{}, ErrTemplateSlugConflict
	}
	if len(input.Sections) > MaxTemplateSections || utf8.RuneCountInString(input.PromptInstructions) > MaxTemplatePromptRunes {
		return Template{}, fmt.Errorf("%w: template sections or prompt_instructions exceed bounds", ErrInvalidInput)
	}
	if err := ValidateTemplateVariables(input.PromptInstructions, input.AllowedVariables); err != nil {
		return Template{}, err
	}
	lengthMode := strings.TrimSpace(input.DefaultLengthMode)
	if lengthMode == "" {
		lengthMode = string(LengthModeStandard)
	}
	if !ValidLengthMode(lengthMode) {
		return Template{}, fmt.Errorf("%w: invalid default_length_mode %q", ErrInvalidInput, lengthMode)
	}
	sectionsJSON, err := json.Marshal(normalizeSections(input.Sections))
	if err != nil {
		return Template{}, err
	}
	varsJSON, err := json.Marshal(normalizeStringSlice(input.AllowedVariables))
	if err != nil {
		return Template{}, err
	}
	row, err := s.queries.CreateMeetingSummaryTemplate(ctx, store.CreateMeetingSummaryTemplateParams{
		ID:                 idgen.New("mstpl"),
		TenantID:           tenantID,
		OwnerActorID:       ownerActorID,
		Slug:               slug,
		NameEn:             nameEn,
		NameZhCn:           strings.TrimSpace(input.NameZhCN),
		DescriptionEn:      strings.TrimSpace(input.DescriptionEn),
		DescriptionZhCn:    strings.TrimSpace(input.DescriptionZhCN),
		Sections:           sectionsJSON,
		PromptInstructions: strings.TrimSpace(input.PromptInstructions),
		AllowedVariables:   varsJSON,
		DefaultLengthMode:  lengthMode,
		IsFavorite:         input.IsFavorite,
	})
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return Template{}, ErrTemplateSlugConflict
		}
		return Template{}, fmt.Errorf("create custom summary template: %w", err)
	}
	return templateFromRow(row)
}

// UpdateTemplateInput describes partial updates to a custom summary template.
type UpdateTemplateInput struct {
	NameEn             *string
	NameZhCN           *string
	DescriptionEn      *string
	DescriptionZhCN    *string
	Sections           *[]TemplateSection
	PromptInstructions *string
	AllowedVariables   *[]string
	DefaultLengthMode  *string
	IsFavorite         *bool
}

// UpdateTemplate modifies a user-owned custom template and rejects built-in templates.
func (s *Service) UpdateTemplate(ctx context.Context, tenantID, ownerActorID, templateID string, input UpdateTemplateInput) (Template, error) {
	if IsBuiltinTemplate(templateID) {
		return Template{}, ErrBuiltinTemplateImmutable
	}
	existingRow, err := s.queries.GetMeetingSummaryTemplate(ctx, store.GetMeetingSummaryTemplateParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		ID:           templateID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Template{}, ErrNotFound
	}
	if err != nil {
		return Template{}, fmt.Errorf("read custom template: %w", err)
	}
	existing, err := templateFromRow(existingRow)
	if err != nil {
		return Template{}, err
	}
	if input.NameEn != nil {
		v := strings.TrimSpace(*input.NameEn)
		if v == "" || utf8.RuneCountInString(v) > 120 {
			return Template{}, fmt.Errorf("%w: invalid name_en", ErrInvalidInput)
		}
		existing.Name.En = v
	}
	if input.NameZhCN != nil {
		existing.Name.ZhCN = strings.TrimSpace(*input.NameZhCN)
	}
	if input.DescriptionEn != nil {
		existing.Description.En = strings.TrimSpace(*input.DescriptionEn)
	}
	if input.DescriptionZhCN != nil {
		existing.Description.ZhCN = strings.TrimSpace(*input.DescriptionZhCN)
	}
	if input.Sections != nil {
		if len(*input.Sections) > MaxTemplateSections {
			return Template{}, fmt.Errorf("%w: too many sections", ErrInvalidInput)
		}
		existing.Sections = normalizeSections(*input.Sections)
	}
	if input.PromptInstructions != nil {
		if utf8.RuneCountInString(*input.PromptInstructions) > MaxTemplatePromptRunes {
			return Template{}, fmt.Errorf("%w: prompt_instructions too long", ErrInvalidInput)
		}
		existing.PromptInstructions = strings.TrimSpace(*input.PromptInstructions)
	}
	if input.AllowedVariables != nil {
		existing.AllowedVariables = normalizeStringSlice(*input.AllowedVariables)
	}
	if err := ValidateTemplateVariables(existing.PromptInstructions, existing.AllowedVariables); err != nil {
		return Template{}, err
	}
	if input.DefaultLengthMode != nil {
		m := strings.TrimSpace(*input.DefaultLengthMode)
		if !ValidLengthMode(m) {
			return Template{}, fmt.Errorf("%w: invalid default_length_mode", ErrInvalidInput)
		}
		existing.DefaultLengthMode = LengthMode(m)
	}
	if input.IsFavorite != nil {
		existing.IsFavorite = *input.IsFavorite
	}

	sectionsJSON, err := json.Marshal(existing.Sections)
	if err != nil {
		return Template{}, err
	}
	varsJSON, err := json.Marshal(existing.AllowedVariables)
	if err != nil {
		return Template{}, err
	}
	updated, err := s.queries.UpdateMeetingSummaryTemplate(ctx, store.UpdateMeetingSummaryTemplateParams{
		TenantID:           tenantID,
		OwnerActorID:       ownerActorID,
		ID:                 templateID,
		NameEn:             existing.Name.En,
		NameZhCn:           existing.Name.ZhCN,
		DescriptionEn:      existing.Description.En,
		DescriptionZhCn:    existing.Description.ZhCN,
		Sections:           sectionsJSON,
		PromptInstructions: existing.PromptInstructions,
		AllowedVariables:   varsJSON,
		DefaultLengthMode:  string(existing.DefaultLengthMode),
		IsFavorite:         existing.IsFavorite,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Template{}, ErrNotFound
	}
	if err != nil {
		return Template{}, fmt.Errorf("update custom template: %w", err)
	}
	return templateFromRow(updated)
}

// DeleteTemplate deletes a user-owned custom template and rejects built-in templates.
func (s *Service) DeleteTemplate(ctx context.Context, tenantID, ownerActorID, templateID string) error {
	if IsBuiltinTemplate(templateID) {
		return ErrBuiltinTemplateImmutable
	}
	_, err := s.queries.DeleteMeetingSummaryTemplate(ctx, store.DeleteMeetingSummaryTemplateParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		ID:           templateID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

// SetTemplateFavorite toggles pin/favorite status on either a built-in or custom template.
func (s *Service) SetTemplateFavorite(ctx context.Context, tenantID, ownerActorID, templateID string, favorite bool) (Template, error) {
	if builtin, ok := LookupBuiltinTemplate(templateID); ok {
		prefs, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
		if err != nil {
			return Template{}, err
		}
		var next []string
		for _, id := range prefs.FavoriteTemplateIDs {
			if id != builtin.ID {
				next = append(next, id)
			}
		}
		if favorite {
			next = append(next, builtin.ID)
		}
		prefs.FavoriteTemplateIDs = next
		if _, err := s.savePreferencesTx(ctx, s.queries, tenantID, ownerActorID, prefs); err != nil {
			return Template{}, err
		}
		builtin.IsFavorite = favorite
		return builtin, nil
	}
	return s.UpdateTemplate(ctx, tenantID, ownerActorID, templateID, UpdateTemplateInput{
		IsFavorite: &favorite,
	})
}

// PutSeriesDefault persists the default template and length mode for a recurring calendar series.
func (s *Service) PutSeriesDefault(ctx context.Context, tenantID, ownerActorID, seriesID, templateID, lengthMode string) (SeriesTemplateDefault, error) {
	seriesID = strings.TrimSpace(seriesID)
	templateID = strings.TrimSpace(templateID)
	if seriesID == "" || utf8.RuneCountInString(seriesID) > 256 || templateID == "" {
		return SeriesTemplateDefault{}, fmt.Errorf("%w: invalid calendar_series_id or template_id", ErrInvalidInput)
	}
	prefs, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
	if err != nil {
		return SeriesTemplateDefault{}, err
	}
	tpl, err := s.resolveTemplateTx(ctx, s.queries, tenantID, ownerActorID, templateID, prefs.FavoriteTemplateIDs)
	if err != nil {
		return SeriesTemplateDefault{}, err
	}
	mode := strings.TrimSpace(lengthMode)
	if mode == "" {
		mode = string(tpl.DefaultLengthMode)
	}
	if !ValidLengthMode(mode) {
		return SeriesTemplateDefault{}, fmt.Errorf("%w: invalid length_mode %q", ErrInvalidInput, mode)
	}
	row, err := s.queries.UpsertMeetingSeriesTemplateDefault(ctx, store.UpsertMeetingSeriesTemplateDefaultParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CalendarSeriesID: seriesID,
		TemplateID:       tpl.ID,
		LengthMode:       mode,
	})
	if err != nil {
		return SeriesTemplateDefault{}, fmt.Errorf("upsert series default: %w", err)
	}
	return SeriesTemplateDefault{
		CalendarSeriesID: row.CalendarSeriesID,
		TemplateID:       row.TemplateID,
		LengthMode:       LengthMode(row.LengthMode),
		UpdatedAt:        row.UpdatedAt.Time.UTC(),
	}, nil
}

// DeleteSeriesDefault removes a recurring calendar series default override.
func (s *Service) DeleteSeriesDefault(ctx context.Context, tenantID, ownerActorID, seriesID string) error {
	_, err := s.queries.DeleteMeetingSeriesTemplateDefault(ctx, store.DeleteMeetingSeriesTemplateDefaultParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CalendarSeriesID: strings.TrimSpace(seriesID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

// PrepareManualSummaryResult reports the resolved template, length mode, and
// memo-fusion status recorded before triggering manual summary generation.
type PrepareManualSummaryResult struct {
	TemplateID string
	LengthMode LengthMode
	MemoFused  bool
}

// PrepareManualSummaryGeneration resolves template & length precedence
// (explicit request > series default > workspace default > auto), validates
// inputs, persists manual_requested_at to unlock meetings when
// auto_summarize_meetings is false, and reports whether owner memo will be fused.
func (s *Service) PrepareManualSummaryGeneration(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	templateID, lengthMode, calendarSeriesID string,
) (PrepareManualSummaryResult, error) {
	if _, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID); err != nil {
		return PrepareManualSummaryResult{}, err
	}
	prefs, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
	if err != nil {
		return PrepareManualSummaryResult{}, err
	}

	resolvedTemplateID := strings.TrimSpace(templateID)
	resolvedLengthMode := strings.TrimSpace(lengthMode)
	seriesID := strings.TrimSpace(calendarSeriesID)

	if seriesID != "" && (resolvedTemplateID == "" || resolvedLengthMode == "") {
		seriesRow, sErr := s.queries.GetMeetingSeriesTemplateDefault(ctx, store.GetMeetingSeriesTemplateDefaultParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CalendarSeriesID: seriesID,
		})
		if sErr == nil {
			if resolvedTemplateID == "" {
				resolvedTemplateID = seriesRow.TemplateID
			}
			if resolvedLengthMode == "" {
				resolvedLengthMode = seriesRow.LengthMode
			}
		} else if !errors.Is(sErr, pgx.ErrNoRows) {
			return PrepareManualSummaryResult{}, fmt.Errorf("read series default: %w", sErr)
		}
	}
	if resolvedTemplateID == "" {
		resolvedTemplateID = prefs.DefaultTemplateID
	}
	if resolvedTemplateID == "" {
		resolvedTemplateID = "auto"
	}
	tpl, err := s.resolveTemplateTx(ctx, s.queries, tenantID, ownerActorID, resolvedTemplateID, prefs.FavoriteTemplateIDs)
	if err != nil {
		return PrepareManualSummaryResult{}, fmt.Errorf("%w: unknown template_id %q", ErrInvalidInput, resolvedTemplateID)
	}
	if resolvedLengthMode == "" {
		resolvedLengthMode = string(prefs.DefaultLengthMode)
	}
	if !ValidLengthMode(resolvedLengthMode) {
		return PrepareManualSummaryResult{}, fmt.Errorf("%w: invalid length_mode %q", ErrInvalidInput, resolvedLengthMode)
	}

	now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
	if _, err := s.queries.UpsertMeetingSummaryConfig(ctx, store.UpsertMeetingSummaryConfigParams{
		TenantID:          tenantID,
		OwnerActorID:      ownerActorID,
		CaptureSessionID:  captureID,
		TemplateID:        tpl.ID,
		LengthMode:        resolvedLengthMode,
		CalendarSeriesID:  optionalText(seriesID),
		ManualRequestedAt: now,
	}); err != nil {
		return PrepareManualSummaryResult{}, fmt.Errorf("persist meeting summary config: %w", err)
	}

	memoFused := false
	memoRow, memoErr := s.queries.GetMeetingMemo(ctx, store.GetMeetingMemoParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if memoErr == nil && strings.TrimSpace(memoRow.MemoMarkdown) != "" {
		memoFused = true
	}

	return PrepareManualSummaryResult{
		TemplateID: tpl.ID,
		LengthMode: LengthMode(resolvedLengthMode),
		MemoFused:  memoFused,
	}, nil
}

// ResolveQuickNotesContext resolves auto-summarize settings, owner private memo,
// template, length mode, and revised transcript with speaker names for one
// recording capture.
func (s *Service) ResolveQuickNotesContext(ctx context.Context, tenantID, ownerActorID, captureID string) (SummaryGenerationContext, error) {
	prefs, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
	if err != nil {
		return SummaryGenerationContext{}, err
	}
	templateID := prefs.DefaultTemplateID
	lengthMode := prefs.DefaultLengthMode
	cfgRow, cfgErr := s.queries.GetMeetingSummaryConfig(ctx, store.GetMeetingSummaryConfigParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if cfgErr == nil {
		if cfgRow.TemplateID != "" {
			templateID = cfgRow.TemplateID
		}
		if ValidLengthMode(cfgRow.LengthMode) {
			lengthMode = LengthMode(cfgRow.LengthMode)
		}
	} else if !errors.Is(cfgErr, pgx.ErrNoRows) {
		return SummaryGenerationContext{}, cfgErr
	}

	tpl, err := s.resolveTemplateTx(ctx, s.queries, tenantID, ownerActorID, templateID, prefs.FavoriteTemplateIDs)
	if err != nil {
		tpl, _ = LookupBuiltinTemplate("auto")
	}

	memoMarkdown := ""
	if memoRow, mErr := s.queries.GetMeetingMemo(ctx, store.GetMeetingMemoParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	}); mErr == nil {
		memoMarkdown = strings.TrimSpace(memoRow.MemoMarkdown)
	}

	effectiveTranscript := ""
	var attendees []string
	if capture, authErr := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID); authErr == nil {
		if ws, wsErr := s.buildTranscriptWorkspace(ctx, s.queries, capture, tenantID, ownerActorID); wsErr == nil {
			if ws.HasEdits || len(ws.Speakers) > 0 {
				effectiveTranscript = ws.RenderedMarkdown
			}
			for _, spk := range ws.Speakers {
				if name := strings.TrimSpace(spk.DisplayName); name != "" {
					attendees = append(attendees, name)
				}
			}
		}
	}

	return SummaryGenerationContext{
		AutoSummarizeMeetings:  prefs.AutoSummarizeMeetings,
		Template:               tpl,
		LengthMode:             lengthMode,
		AutoFormatInstructions: prefs.AutoFormatInstructions,
		AutoFormatVariables:    prefs.AutoFormatVariables,
		MemoMarkdown:           memoMarkdown,
		EffectiveTranscript:    effectiveTranscript,
		Attendees:              attendees,
	}, nil
}

// ShouldAutoSummarize reports whether automatic post-meeting summarization is
// enabled for ownerActorID in tenantID (defaults to true for backward compatibility).
func (s *Service) ShouldAutoSummarize(ctx context.Context, tenantID, ownerActorID string) (bool, error) {
	row, err := s.queries.GetMeetingWorkspacePreferences(ctx, store.GetMeetingWorkspacePreferencesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return true, nil
	}
	if err != nil {
		return true, err
	}
	return row.AutoSummarizeMeetings, nil
}

func (s *Service) authorizeCapture(ctx context.Context, tenantID, ownerActorID, captureID string) (store.AuthorizeMeetingWorkspaceCaptureRow, error) {
	row, err := s.queries.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.AuthorizeMeetingWorkspaceCaptureRow{}, ErrNotFound
	}
	if err != nil {
		return store.AuthorizeMeetingWorkspaceCaptureRow{}, fmt.Errorf("authorize meeting capture: %w", err)
	}
	return row, nil
}

func (s *Service) buildTranscriptWorkspace(
	ctx context.Context,
	q *store.Queries,
	capture store.AuthorizeMeetingWorkspaceCaptureRow,
	tenantID, ownerActorID string,
) (TranscriptWorkspace, error) {
	origRows, err := q.ListMeetingOriginalTranscriptSegments(ctx, capture.ID)
	if err != nil {
		return TranscriptWorkspace{}, fmt.Errorf("list original transcript segments: %w", err)
	}
	var clipEnd *int64
	if capture.TranscriptEndOffsetMs.Valid {
		v := capture.TranscriptEndOffsetMs.Int64
		clipEnd = &v
	}
	original := SegmentsFromOriginal(origRows, clipEnd)

	effective := original
	revVersion := 0
	hasEdits := false
	var updatedAt *time.Time
	revRow, revErr := q.GetMeetingTranscriptRevision(ctx, store.GetMeetingTranscriptRevisionParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: capture.ID,
	})
	if revErr == nil {
		revVersion = int(revRow.Version)
		hasEdits = revRow.HasEdits
		if revRow.UpdatedAt.Valid {
			ts := revRow.UpdatedAt.Time.UTC()
			updatedAt = &ts
		}
		var decoded []StoredSegment
		if err := json.Unmarshal(revRow.Segments, &decoded); err != nil {
			return TranscriptWorkspace{}, fmt.Errorf("decode transcript revision: %w", err)
		}
		effective = decoded
	} else if !errors.Is(revErr, pgx.ErrNoRows) {
		return TranscriptWorkspace{}, fmt.Errorf("read transcript revision: %w", revErr)
	}

	bindingRows, err := q.ListMeetingSpeakerBindings(ctx, store.ListMeetingSpeakerBindingsParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: capture.ID,
	})
	if err != nil {
		return TranscriptWorkspace{}, fmt.Errorf("list speaker bindings: %w", err)
	}
	bindingsByID := make(map[string]store.MeetingSpeakerBinding, len(bindingRows))
	hasExplicitSelf := false
	for _, b := range bindingRows {
		bindingsByID[b.SpeakerID] = b
		if b.IsSelf {
			hasExplicitSelf = true
		}
	}

	prefs, err := s.readPreferencesTx(ctx, q, tenantID, ownerActorID)
	if err != nil {
		return TranscriptWorkspace{}, err
	}
	selfProfile := prefs.SelfSpeakerProfile
	if selfProfile != nil && strings.TrimSpace(selfProfile.DisplayName) == "" {
		if actorName, nErr := q.GetHumanActorDisplayName(ctx, store.GetHumanActorDisplayNameParams{
			TenantID: tenantID,
			ActorID:  ownerActorID,
		}); nErr == nil && strings.TrimSpace(actorName) != "" {
			cp := *selfProfile
			cp.DisplayName = strings.TrimSpace(actorName)
			selfProfile = &cp
		}
	}

	speakerCounts := make(map[string]int)
	speakerOrder := make([]string, 0)
	resolved := make([]ResolvedSegment, 0, len(effective))
	for _, seg := range effective {
		if seg.SpeakerID != "" {
			if _, seen := speakerCounts[seg.SpeakerID]; !seen {
				speakerOrder = append(speakerOrder, seg.SpeakerID)
			}
			speakerCounts[seg.SpeakerID]++
		}
		r := resolveSegmentSpeaker(seg, bindingsByID, selfProfile, hasExplicitSelf)
		resolved = append(resolved, r)
	}
	for _, b := range bindingRows {
		if _, seen := speakerCounts[b.SpeakerID]; !seen {
			speakerOrder = append(speakerOrder, b.SpeakerID)
		}
	}

	speakers := make([]SpeakerBinding, 0, len(speakerOrder))
	for _, spkID := range speakerOrder {
		sb := SpeakerBinding{
			SpeakerID:     spkID,
			FallbackLabel: fallbackSpeakerLabel(spkID),
			DisplayName:   fallbackSpeakerLabel(spkID),
			SegmentCount:  speakerCounts[spkID],
		}
		if bound, ok := bindingsByID[spkID]; ok {
			sb.DisplayName = bound.DisplayName
			sb.WikiContactID = bound.WikiContactID.String
			sb.ContactDocumentID = bound.ContactDocumentID.String
			sb.IsSelf = bound.IsSelf
			if bound.UpdatedAt.Valid {
				ts := bound.UpdatedAt.Time.UTC()
				sb.UpdatedAt = &ts
			}
		} else if !hasExplicitSelf && selfProfile != nil && selfProfile.DefaultSpeakerID == spkID && selfProfile.DisplayName != "" {
			sb.DisplayName = selfProfile.DisplayName
			sb.WikiContactID = selfProfile.WikiContactID
			sb.IsSelf = true
		}
		speakers = append(speakers, sb)
	}

	baseOffsetMS := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffsetMS = capture.TranscriptStartOffsetMs.Int64
	}
	generatedAt := capture.UpdatedAt.Time.UTC()

	return TranscriptWorkspace{
		CaptureSessionID:   capture.ID,
		RevisionVersion:    revVersion,
		UpdatedAt:          updatedAt,
		BaseOffsetMS:       baseOffsetMS,
		HasEdits:           hasEdits,
		Segments:           resolved,
		OriginalSegments:   original,
		Speakers:           speakers,
		SelfSpeakerProfile: selfProfile,
		RenderedMarkdown:   RenderResolvedTranscriptMarkdown(resolved, baseOffsetMS, generatedAt),
		OriginalMarkdown:   RenderOriginalTranscriptMarkdown(original, baseOffsetMS, generatedAt),
	}, nil
}

func resolveSegmentSpeaker(
	seg StoredSegment,
	bindings map[string]store.MeetingSpeakerBinding,
	selfProfile *SelfSpeakerProfile,
	hasExplicitSelf bool,
) ResolvedSegment {
	res := ResolvedSegment{StoredSegment: seg}
	if seg.SpeakerID == "" {
		return res
	}
	if bound, ok := bindings[seg.SpeakerID]; ok {
		res.SpeakerName = bound.DisplayName
		res.SpeakerIsSelf = bound.IsSelf
		res.WikiContactID = bound.WikiContactID.String
		res.ContactDocumentID = bound.ContactDocumentID.String
		return res
	}
	if !hasExplicitSelf && selfProfile != nil && selfProfile.DefaultSpeakerID == seg.SpeakerID && selfProfile.DisplayName != "" {
		res.SpeakerName = selfProfile.DisplayName
		res.SpeakerIsSelf = true
		res.WikiContactID = selfProfile.WikiContactID
		return res
	}
	res.SpeakerName = fallbackSpeakerLabel(seg.SpeakerID)
	return res
}

func fallbackSpeakerLabel(speakerID string) string {
	if label := voicetranscription.SpeakerLabel(speakerID); label != "" {
		return label
	}
	return speakerID
}

func (s *Service) readPreferencesTx(ctx context.Context, q *store.Queries, tenantID, ownerActorID string) (WorkspacePreferences, error) {
	row, err := q.GetMeetingWorkspacePreferences(ctx, store.GetMeetingWorkspacePreferencesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return WorkspacePreferences{
			AutoSummarizeMeetings: true,
			DefaultTemplateID:     "auto",
			DefaultLengthMode:     LengthModeStandard,
			AutoFormatVariables:   []string{},
			FavoriteTemplateIDs:   []string{},
		}, nil
	}
	if err != nil {
		return WorkspacePreferences{}, fmt.Errorf("read meeting workspace preferences: %w", err)
	}
	return preferencesFromRow(row), nil
}

func (s *Service) savePreferencesTx(ctx context.Context, q *store.Queries, tenantID, ownerActorID string, prefs WorkspacePreferences) (WorkspacePreferences, error) {
	varsJSON, err := json.Marshal(normalizeStringSlice(prefs.AutoFormatVariables))
	if err != nil {
		return WorkspacePreferences{}, err
	}
	favsJSON, err := json.Marshal(normalizeStringSlice(prefs.FavoriteTemplateIDs))
	if err != nil {
		return WorkspacePreferences{}, err
	}
	var selfDisplay, selfSpeakerID, selfWiki pgtype.Text
	if prefs.SelfSpeakerProfile != nil {
		selfDisplay = optionalText(prefs.SelfSpeakerProfile.DisplayName)
		selfSpeakerID = optionalText(prefs.SelfSpeakerProfile.DefaultSpeakerID)
		selfWiki = optionalText(prefs.SelfSpeakerProfile.WikiContactID)
	}
	row, err := q.UpsertMeetingWorkspacePreferences(ctx, store.UpsertMeetingWorkspacePreferencesParams{
		TenantID:                    tenantID,
		OwnerActorID:                ownerActorID,
		AutoSummarizeMeetings:       prefs.AutoSummarizeMeetings,
		DefaultTemplateID:           prefs.DefaultTemplateID,
		DefaultLengthMode:           string(prefs.DefaultLengthMode),
		AutoFormatInstructions:      prefs.AutoFormatInstructions,
		AutoFormatVariables:         varsJSON,
		FavoriteTemplateIds:         favsJSON,
		SelfSpeakerDisplayName:      selfDisplay,
		SelfSpeakerDefaultSpeakerID: selfSpeakerID,
		SelfSpeakerWikiContactID:    selfWiki,
	})
	if err != nil {
		return WorkspacePreferences{}, fmt.Errorf("save meeting workspace preferences: %w", err)
	}
	return preferencesFromRow(row), nil
}

func (s *Service) resolveTemplateTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, ownerActorID, templateID string,
	favorites []string,
) (Template, error) {
	if builtin, ok := LookupBuiltinTemplate(templateID); ok {
		builtin.IsFavorite = slices.Contains(favorites, builtin.ID)
		return builtin, nil
	}
	row, err := q.GetMeetingSummaryTemplate(ctx, store.GetMeetingSummaryTemplateParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		ID:           templateID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Template{}, ErrNotFound
	}
	if err != nil {
		return Template{}, err
	}
	return templateFromRow(row)
}

func memoFromRow(row store.MeetingMemo) Memo {
	m := Memo{
		CaptureSessionID: row.CaptureSessionID,
		MemoMarkdown:     row.MemoMarkdown,
		Version:          int(row.Version),
	}
	if row.UpdatedAt.Valid {
		ts := row.UpdatedAt.Time.UTC()
		m.UpdatedAt = &ts
	}
	return m
}

func preferencesFromRow(row store.MeetingWorkspacePreference) WorkspacePreferences {
	var vars []string
	_ = json.Unmarshal(row.AutoFormatVariables, &vars)
	var favs []string
	_ = json.Unmarshal(row.FavoriteTemplateIds, &favs)
	prefs := WorkspacePreferences{
		AutoSummarizeMeetings:  row.AutoSummarizeMeetings,
		DefaultTemplateID:      row.DefaultTemplateID,
		DefaultLengthMode:      LengthMode(row.DefaultLengthMode),
		AutoFormatInstructions: row.AutoFormatInstructions,
		AutoFormatVariables:    normalizeStringSlice(vars),
		FavoriteTemplateIDs:    normalizeStringSlice(favs),
	}
	if row.SelfSpeakerDisplayName.Valid || row.SelfSpeakerDefaultSpeakerID.Valid || row.SelfSpeakerWikiContactID.Valid {
		prefs.SelfSpeakerProfile = &SelfSpeakerProfile{
			DisplayName:      row.SelfSpeakerDisplayName.String,
			DefaultSpeakerID: row.SelfSpeakerDefaultSpeakerID.String,
			WikiContactID:    row.SelfSpeakerWikiContactID.String,
		}
	}
	if row.UpdatedAt.Valid {
		ts := row.UpdatedAt.Time.UTC()
		prefs.UpdatedAt = &ts
	}
	return prefs
}

func templateFromRow(row store.MeetingSummaryTemplate) (Template, error) {
	var sections []TemplateSection
	if len(row.Sections) > 0 {
		if err := json.Unmarshal(row.Sections, &sections); err != nil {
			return Template{}, fmt.Errorf("decode template sections: %w", err)
		}
	}
	var vars []string
	if len(row.AllowedVariables) > 0 {
		if err := json.Unmarshal(row.AllowedVariables, &vars); err != nil {
			return Template{}, fmt.Errorf("decode template variables: %w", err)
		}
	}
	if sections == nil {
		sections = []TemplateSection{}
	}
	if vars == nil {
		vars = []string{}
	}
	return Template{
		ID:         row.ID,
		Slug:       row.Slug,
		IsBuiltin:  false,
		IsFavorite: row.IsFavorite,
		Name: LocalizedText{
			En:   row.NameEn,
			ZhCN: row.NameZhCn,
		},
		Description: LocalizedText{
			En:   row.DescriptionEn,
			ZhCN: row.DescriptionZhCn,
		},
		Sections:           sections,
		PromptInstructions: row.PromptInstructions,
		AllowedVariables:   vars,
		DefaultLengthMode:  LengthMode(row.DefaultLengthMode),
	}, nil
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

func optionalText(v string) pgtype.Text {
	trimmed := strings.TrimSpace(v)
	if trimmed == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: trimmed, Valid: true}
}

func normalizeStringSlice(items []string) []string {
	out := make([]string, 0, len(items))
	for _, item := range items {
		trimmed := strings.TrimSpace(item)
		if trimmed != "" && !slices.Contains(out, trimmed) {
			out = append(out, trimmed)
		}
	}
	return out
}

func normalizeSections(items []TemplateSection) []TemplateSection {
	out := make([]TemplateSection, 0, len(items))
	for _, item := range items {
		key := strings.TrimSpace(item.Key)
		headingEn := strings.TrimSpace(item.HeadingEn)
		if key == "" || headingEn == "" {
			continue
		}
		out = append(out, TemplateSection{
			Key:         key,
			HeadingEn:   headingEn,
			HeadingZhCN: strings.TrimSpace(item.HeadingZhCN),
			Guidance:    strings.TrimSpace(item.Guidance),
		})
	}
	return out
}
