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
	// MaxShareSummaryRunes bounds caller-supplied summary markdown on share.
	MaxShareSummaryRunes = 200_000
	// MaxShareTitleRunes bounds meeting share title length.
	MaxShareTitleRunes = 240
	// MaxAutoFormatInstructionRunes bounds custom Auto format instructions.
	MaxAutoFormatInstructionRunes = 2_000
	// MaxTemplateNameRunes bounds template English and zh-CN display names.
	MaxTemplateNameRunes = 120
	// MaxTemplateDescriptionRunes bounds template descriptions.
	MaxTemplateDescriptionRunes = 500
	// MaxTemplatePromptRunes bounds custom template prompt instructions.
	MaxTemplatePromptRunes = 4_000
	// MaxTemplateSections bounds sections per custom template.
	MaxTemplateSections = 12
	// MaxSectionKeyRunes bounds a template section key.
	MaxSectionKeyRunes = 64
	// MaxSectionHeadingRunes bounds a template section heading.
	MaxSectionHeadingRunes = 120
	// MaxSectionGuidanceRunes bounds a template section guidance string.
	MaxSectionGuidanceRunes = 500
	// MaxSpeakerDisplayNameRunes bounds a speaker display name.
	MaxSpeakerDisplayNameRunes = 120
	// MaxWikiContactIDRunes bounds a Personal Wiki contact page key.
	MaxWikiContactIDRunes = 256
	// MaxContactDocumentIDRunes bounds a Personal Wiki contact document ID (OpenAPI Id).
	MaxContactDocumentIDRunes = 64
	// MaxCalendarSeriesIDRunes bounds a recurring calendar series ID.
	MaxCalendarSeriesIDRunes = 256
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
	// ErrMeetingNotEligible reports a capture that is not finalized or not eligible for regeneration.
	ErrMeetingNotEligible = errors.New("meeting summary cannot be regenerated for this recording")
	// ErrMeetingArchived reports an operation rejected because the meeting is hidden or archived.
	ErrMeetingArchived = errors.New("meeting is archived or hidden")
	// ErrMeetingCaptureInProgress reports an operation rejected because recording or continuation is active.
	ErrMeetingCaptureInProgress = errors.New("meeting capture is currently in progress")
	// ErrAudioNotRetained reports that raw audio has already been deleted or is unavailable.
	ErrAudioNotRetained = errors.New("meeting audio is no longer retained")
	// ErrConfirmationRequired reports that a destructive or transcript-replacing call lacked explicit confirmation.
	ErrConfirmationRequired = errors.New("explicit confirmation is required")
	// ErrAirgapBlocked reports an operation blocked because Air-Gap / offline mode prohibits cloud calls.
	ErrAirgapBlocked = errors.New("operation blocked in Air-Gap offline mode")
	// ErrSTTUnavailable reports that no configured speech-to-text backend is currently ready.
	ErrSTTUnavailable = errors.New("speech-to-text provider is unavailable")
	// ErrIdempotencyConflict reports an idempotency key reused with a different request payload.
	ErrIdempotencyConflict = errors.New("idempotency key was reused with different input")
)

// RoomMessagePublisher publishes a formatted meeting summary into an authorized Room.
type RoomMessagePublisher func(ctx context.Context, accountID, roomID, markdown string) (string, error)

// SummaryLoader loads the AI-generated summary markdown for one capture when available.
type SummaryLoader func(ctx context.Context, tenantID, ownerActorID, captureSessionID string) (title string, summaryMarkdown string, err error)

// AudioObjectDeleter removes one raw audio object from backing storage.
type AudioObjectDeleter func(ctx context.Context, objectKey string) error

// AudioObjectChecker reports whether one raw audio object currently exists in storage.
type AudioObjectChecker func(ctx context.Context, objectKey string) (bool, error)

// SummaryRefreshTrigger queues a fresh post-meeting summary when auto-summarize is enabled.
type SummaryRefreshTrigger func(ctx context.Context, tenantID, ownerActorID, captureSessionID string) (string, error)

// VoiceSettingsSnapshot carries the caller's effective STT settings needed for
// one-click re-transcription without importing internal/voice directly.
type VoiceSettingsSnapshot struct {
	SpeechProvider        string
	LocalComputerID       string
	LocalModelID          string
	Language              string
	SpokenLanguages       []string
	CustomVocabulary      []string
	SummaryOutputLanguage string
	AudioRetentionPolicy  string
}

// VoiceSettingsLoader loads the caller's current voice settings inside one tenant.
type VoiceSettingsLoader func(ctx context.Context, accountID, tenantID string) (VoiceSettingsSnapshot, error)

// Service implements Anarlog Wave 1 & Wave 2 meeting workspace and lifecycle operations.
type Service struct {
	pool                          *pgxpool.Pool
	queries                       *store.Queries
	logger                        *slog.Logger
	publishToRoom                 RoomMessagePublisher
	loadMemorySummary             SummaryLoader
	isAirgapped                   func() bool
	isCloudBlocked                func(ctx context.Context, tenantID string) bool
	preBriefLocalSynthesizer      PreBriefSynthesizer
	preBriefRuntimeSynthesizer    PreBriefSynthesizer
	deleteAudioObject             AudioObjectDeleter
	audioObjectExists             AudioObjectChecker
	retranscribeAudio             AudioRetranscriber
	decodeAudioSegmentSlice       AudioSegmentSliceDecoder
	triggerSummaryRefresh         SummaryRefreshTrigger
	loadVoiceSettings             VoiceSettingsLoader
	updateCompletedReplayBodyHook func(ctx context.Context, scope, operation, key string, body []byte) error
}

// Config configures a meetingworkspace Service.
type Config struct {
	Pool                       *pgxpool.Pool
	Logger                     *slog.Logger
	PublishToRoom              RoomMessagePublisher
	LoadMemorySummary          SummaryLoader
	IsAirgapped                func() bool
	IsCloudBlocked             func(ctx context.Context, tenantID string) bool
	PreBriefLocalSynthesizer   PreBriefSynthesizer
	PreBriefRuntimeSynthesizer PreBriefSynthesizer
	DeleteAudioObject          AudioObjectDeleter
	AudioObjectExists          AudioObjectChecker
	RetranscribeAudio          AudioRetranscriber
	DecodeAudioSegmentSlice    AudioSegmentSliceDecoder
	TriggerSummaryRefresh      SummaryRefreshTrigger
	LoadVoiceSettings          VoiceSettingsLoader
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
		pool:                       cfg.Pool,
		queries:                    q,
		logger:                     logger,
		publishToRoom:              cfg.PublishToRoom,
		loadMemorySummary:          cfg.LoadMemorySummary,
		isAirgapped:                cfg.IsAirgapped,
		isCloudBlocked:             cfg.IsCloudBlocked,
		preBriefLocalSynthesizer:   cfg.PreBriefLocalSynthesizer,
		preBriefRuntimeSynthesizer: cfg.PreBriefRuntimeSynthesizer,
		deleteAudioObject:          cfg.DeleteAudioObject,
		audioObjectExists:          cfg.AudioObjectExists,
		retranscribeAudio:          cfg.RetranscribeAudio,
		decodeAudioSegmentSlice:    cfg.DecodeAudioSegmentSlice,
		triggerSummaryRefresh:      cfg.TriggerSummaryRefresh,
		loadVoiceSettings:          cfg.LoadVoiceSettings,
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
	CaptureSegments    []CaptureSegmentSummary
	Speakers           []SpeakerBinding
	SelfSpeakerProfile *SelfSpeakerProfile
	RenderedMarkdown   string
	OriginalMarkdown   string
}

// WorkspacePreferences holds per-owner meeting workspace settings.
type WorkspacePreferences struct {
	AutoSummarizeMeetings    bool
	AutoPrepareMeetingBriefs bool
	DefaultTemplateID        string
	DefaultLengthMode        LengthMode
	AutoFormatInstructions   string
	AutoFormatVariables      []string
	FavoriteTemplateIDs      []string
	SelfSpeakerProfile       *SelfSpeakerProfile
	UpdatedAt                *time.Time
}

// SeriesTemplateDefault maps a recurring calendar series to a default template and optional folder.
type SeriesTemplateDefault struct {
	CalendarSeriesID string
	TemplateID       string
	LengthMode       LengthMode
	DefaultFolderID  string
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
	CaptureSessionID        string
	Title                   string
	SummaryMarkdown         string
	MemoIncluded            bool
	MemoExcludedFromSummary bool
	ExportedMarkdown        string
	ExportedJSON            map[string]any
	Format                  string
	SharedMessageID         string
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
	MeetingTitle           string
	DurationLabel          string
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
			if strings.TrimSpace(memoMarkdown) != "" {
				if err := q.MarkMeetingSummaryMemoFused(ctx, store.MarkMeetingSummaryMemoFusedParams{
					TenantID:             tenantID,
					OwnerActorID:         ownerActorID,
					CaptureSessionID:     captureID,
					LastSummaryMemoFused: true,
				}); err != nil {
					return fmt.Errorf("mark meeting memo taint: %w", err)
				}
			}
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
		if strings.TrimSpace(memoMarkdown) != "" {
			if err := q.MarkMeetingSummaryMemoFused(ctx, store.MarkMeetingSummaryMemoFusedParams{
				TenantID:             tenantID,
				OwnerActorID:         ownerActorID,
				CaptureSessionID:     captureID,
				LastSummaryMemoFused: true,
			}); err != nil {
				return fmt.Errorf("mark meeting memo taint: %w", err)
			}
		}
		return nil
	})
	if err != nil {
		return Memo{}, err
	}
	return saved, nil
}

// ShareMeetingSummary formats (and optionally publishes to a Room) a meeting
// summary while enforcing hard private-memo isolation: when input.IncludeMemo
// is false (default), neither raw memo_markdown nor any memo-fused summary or
// quick notes are exported, guaranteeing zero raw or paraphrased memo leakage.
func (s *Service) ShareMeetingSummary(ctx context.Context, input ShareInput) (ShareResult, error) {
	if utf8.RuneCountInString(input.SummaryMarkdown) > MaxShareSummaryRunes {
		return ShareResult{}, fmt.Errorf("%w: summary_markdown exceeds max length", ErrInvalidInput)
	}
	if utf8.RuneCountInString(input.Title) > MaxShareTitleRunes {
		return ShareResult{}, fmt.Errorf("%w: title exceeds max length", ErrInvalidInput)
	}
	if roomID := strings.TrimSpace(input.TargetRoomID); roomID != "" && !openAPIIDPattern.MatchString(roomID) {
		return ShareResult{}, fmt.Errorf("%w: invalid target_room_id", ErrInvalidInput)
	}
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

	cfgRow, cfgErr := s.queries.GetMeetingSummaryConfig(ctx, store.GetMeetingSummaryConfigParams{
		TenantID:         input.TenantID,
		OwnerActorID:     input.OwnerActorID,
		CaptureSessionID: input.CaptureID,
	})
	hasCfg := cfgErr == nil
	if cfgErr != nil && !errors.Is(cfgErr, pgx.ErrNoRows) {
		return ShareResult{}, fmt.Errorf("read meeting summary config: %w", cfgErr)
	}

	// Check whether any memo-fused summary risk exists for this capture without
	// exposing raw memo bytes on the default share path.
	memoRow, memoErr := s.queries.GetMeetingMemo(ctx, store.GetMeetingMemoParams{
		TenantID:         input.TenantID,
		OwnerActorID:     input.OwnerActorID,
		CaptureSessionID: input.CaptureID,
	})
	if memoErr != nil && !errors.Is(memoErr, pgx.ErrNoRows) {
		return ShareResult{}, fmt.Errorf("check meeting memo presence: %w", memoErr)
	}
	hasOwnerMemo := memoErr == nil && strings.TrimSpace(memoRow.MemoMarkdown) != ""
	memorySummaryMemoFused := hasCfg && cfgRow.LastSummaryMemoFused

	title := strings.TrimSpace(input.Title)
	summary := strings.TrimSpace(input.SummaryMarkdown)
	memoExcludedFromSummary := false

	if summary == "" {
		if input.IncludeMemo {
			// Explicit opt-in: caller explicitly authorized memo-fused summary.
			if s.loadMemorySummary != nil {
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
		} else {
			// HARD PRIVACY RED LINE (default include_memo=false):
			// Never read or export a memo-fused Memory summary or memo-fused
			// quick notes so LLM-paraphrased memo facts cannot leak to a Room,
			// even if the user later cleared memo_markdown to "".
			if memorySummaryMemoFused || hasOwnerMemo {
				memoExcludedFromSummary = true
			}
			if !memorySummaryMemoFused && !hasOwnerMemo && s.loadMemorySummary != nil {
				loadedTitle, loadedSummary, loadErr := s.loadMemorySummary(ctx, input.TenantID, input.OwnerActorID, input.CaptureID)
				if loadErr == nil {
					if title == "" {
						title = strings.TrimSpace(loadedTitle)
					}
					summary = strings.TrimSpace(loadedSummary)
				}
			}
			if summary == "" && !capture.QuickNotesMemoFused {
				qnTitle, qnSummary := quickNotesFallbackSummary(capture.QuickNotes)
				if title == "" {
					title = qnTitle
				}
				summary = qnSummary
			}
			if summary == "" && (memorySummaryMemoFused || capture.QuickNotesMemoFused || hasOwnerMemo) {
				// All cached summaries were memo-fused; derive strictly
				// transcript-only share-safe recap with 0% memo input.
				memoExcludedFromSummary = true
				summary = s.buildTranscriptOnlyShareSummary(ctx, capture)
			}
		}
	}

	if title == "" {
		if !capture.QuickNotesMemoFused || input.IncludeMemo {
			if qnTitle, _ := quickNotesFallbackSummary(capture.QuickNotes); qnTitle != "" {
				title = qnTitle
			}
		}
	}
	if title == "" {
		if roomName := strings.TrimSpace(capture.RoomName); roomName != "" {
			title = roomName
		} else {
			title = "Meeting Summary"
		}
	}

	var exported strings.Builder
	exported.WriteString("# ")
	exported.WriteString(strings.ReplaceAll(strings.ReplaceAll(title, "\r", " "), "\n", " "))
	if summary != "" {
		exported.WriteString("\n\n")
		exported.WriteString(summary)
	}

	memoIncluded := false
	privateMemoBody := ""
	if input.IncludeMemo && hasOwnerMemo {
		memoIncluded = true
		privateMemoBody = strings.TrimSpace(memoRow.MemoMarkdown)
		exported.WriteString("\n\n## Private Memo\n\n")
		exported.WriteString(privateMemoBody)
	}

	finalMarkdown := strings.TrimSpace(exported.String())
	var exportedJSON map[string]any
	if format == "json" {
		exportedJSON = map[string]any{
			"capture_session_id":         input.CaptureID,
			"title":                      title,
			"summary_markdown":           summary,
			"memo_included":              memoIncluded,
			"memo_excluded_from_summary": memoExcludedFromSummary,
		}
		if memoIncluded {
			exportedJSON["private_memo_markdown"] = privateMemoBody
		}
		encoded, encErr := json.MarshalIndent(exportedJSON, "", "  ")
		if encErr != nil {
			return ShareResult{}, fmt.Errorf("encode meeting share json: %w", encErr)
		}
		finalMarkdown = string(encoded)
	}

	result := ShareResult{
		CaptureSessionID:        input.CaptureID,
		Title:                   title,
		SummaryMarkdown:         summary,
		MemoIncluded:            memoIncluded,
		MemoExcludedFromSummary: memoExcludedFromSummary,
		ExportedMarkdown:        finalMarkdown,
		ExportedJSON:            exportedJSON,
		Format:                  format,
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

// buildTranscriptOnlyShareSummary extracts a strictly transcript-derived bullet
// summary from immutable voice_transcript_segments when all AI summaries are
// memo-fused and the caller requested default share (include_memo=false).
func (s *Service) buildTranscriptOnlyShareSummary(ctx context.Context, capture store.AuthorizeMeetingWorkspaceCaptureRow) string {
	origRows, err := s.queries.ListMeetingOriginalTranscriptSegments(ctx, capture.ID)
	if err != nil || len(origRows) == 0 {
		return "Transcript-only summary is unavailable; regenerate without private memo or explicitly enable include_memo."
	}
	var out strings.Builder
	out.WriteString("## Transcript Highlights (Private Memo Excluded)\n")
	limit := min(len(origRows), 8)
	for i := range limit {
		text := strings.TrimSpace(origRows[i].Text)
		if text == "" {
			continue
		}
		out.WriteString("- ")
		if origRows[i].SpeakerID.Valid {
			if label := voicetranscription.SpeakerLabel(origRows[i].SpeakerID.String); label != "" {
				out.WriteString(label)
				out.WriteString(": ")
			}
		}
		out.WriteString(text)
		out.WriteString("\n")
	}
	return strings.TrimSpace(out.String())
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
		original := SegmentsFromJoinedOriginal(origRows, clipEnd)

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
			currentSegments = OverlayMissingContinuationSegments(decoded, original)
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

// UpsertSpeaker saves a meeting speaker binding, validates tenant/owner
// ownership of any linked Personal Wiki contact/document, and optionally
// updates the actor-level "This is me" self speaker profile.
func (s *Service) UpsertSpeaker(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	input UpsertSpeakerInput,
) (SpeakerBinding, *SelfSpeakerProfile, error) {
	speakerID := strings.TrimSpace(input.SpeakerID)
	displayName := strings.TrimSpace(input.DisplayName)
	wikiContactID := strings.TrimSpace(input.WikiContactID)
	contactDocID := strings.TrimSpace(input.ContactDocumentID)
	if !speakerIDPattern.MatchString(speakerID) || displayName == "" || utf8.RuneCountInString(displayName) > MaxSpeakerDisplayNameRunes {
		return SpeakerBinding{}, nil, fmt.Errorf("%w: invalid speaker_id or display_name", ErrInvalidInput)
	}
	if utf8.RuneCountInString(wikiContactID) > MaxWikiContactIDRunes || utf8.RuneCountInString(contactDocID) > MaxContactDocumentIDRunes {
		return SpeakerBinding{}, nil, fmt.Errorf("%w: wiki_contact_id or contact_document_id exceeds max length", ErrInvalidInput)
	}
	if contactDocID != "" && !openAPIIDPattern.MatchString(contactDocID) {
		return SpeakerBinding{}, nil, fmt.Errorf("%w: invalid contact_document_id", ErrInvalidInput)
	}
	if _, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID); err != nil {
		return SpeakerBinding{}, nil, err
	}
	if err := s.validateContactReferences(ctx, s.queries, tenantID, ownerActorID, wikiContactID, contactDocID); err != nil {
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
			WikiContactID:     optionalText(wikiContactID),
			ContactDocumentID: optionalText(contactDocID),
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
				WikiContactID:    wikiContactID,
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
	speakerID = strings.TrimSpace(speakerID)
	if !speakerIDPattern.MatchString(speakerID) {
		return fmt.Errorf("%w: invalid speaker_id", ErrInvalidInput)
	}
	if _, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID); err != nil {
		return err
	}
	_, err := s.queries.DeleteMeetingSpeakerBinding(ctx, store.DeleteMeetingSpeakerBindingParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
		SpeakerID:        speakerID,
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
	AutoSummarizeMeetings    *bool
	AutoPrepareMeetingBriefs *bool
	DefaultTemplateID        *string
	DefaultLengthMode        *string
	AutoFormatSet            bool
	AutoFormatInstruction    string
	AutoFormatVariables      []string
	SelfSpeakerProfileSet    bool
	SelfSpeakerProfile       *SelfSpeakerProfile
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
	if input.AutoPrepareMeetingBriefs != nil {
		current.AutoPrepareMeetingBriefs = *input.AutoPrepareMeetingBriefs
	}
	if input.DefaultTemplateID != nil {
		tplID := strings.TrimSpace(*input.DefaultTemplateID)
		if tplID == "" || utf8.RuneCountInString(tplID) > 128 {
			return WorkspacePreferences{}, fmt.Errorf("%w: invalid default_template_id", ErrInvalidInput)
		}
		tpl, err := s.resolveTemplateTx(ctx, s.queries, tenantID, ownerActorID, tplID, current.FavoriteTemplateIDs)
		if err != nil {
			return WorkspacePreferences{}, fmt.Errorf("%w: unknown default_template_id %q", ErrInvalidInput, tplID)
		}
		current.DefaultTemplateID = tpl.ID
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
			if utf8.RuneCountInString(p.DisplayName) > MaxSpeakerDisplayNameRunes {
				return WorkspacePreferences{}, fmt.Errorf("%w: self speaker display_name exceeds max length", ErrInvalidInput)
			}
			if utf8.RuneCountInString(p.WikiContactID) > MaxWikiContactIDRunes {
				return WorkspacePreferences{}, fmt.Errorf("%w: self speaker wiki_contact_id exceeds max length", ErrInvalidInput)
			}
			if p.WikiContactID != "" {
				if err := s.validateContactReferences(ctx, s.queries, tenantID, ownerActorID, p.WikiContactID, ""); err != nil {
					return WorkspacePreferences{}, err
				}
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
			DefaultFolderID:  row.DefaultFolderID.String,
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

// CreateTemplate validates all OpenAPI length bounds and variable allowlists,
// then persists a custom summary template.
func (s *Service) CreateTemplate(ctx context.Context, tenantID, ownerActorID string, input CreateTemplateInput) (Template, error) {
	slug := strings.TrimSpace(strings.ToLower(input.Slug))
	nameEn := strings.TrimSpace(input.NameEn)
	nameZhCN := strings.TrimSpace(input.NameZhCN)
	descEn := strings.TrimSpace(input.DescriptionEn)
	descZhCN := strings.TrimSpace(input.DescriptionZhCN)
	if !templateSlugPattern.MatchString(slug) || nameEn == "" || utf8.RuneCountInString(nameEn) > MaxTemplateNameRunes {
		return Template{}, fmt.Errorf("%w: invalid template slug or name_en", ErrInvalidInput)
	}
	if utf8.RuneCountInString(nameZhCN) > MaxTemplateNameRunes ||
		utf8.RuneCountInString(descEn) > MaxTemplateDescriptionRunes ||
		utf8.RuneCountInString(descZhCN) > MaxTemplateDescriptionRunes {
		return Template{}, fmt.Errorf("%w: template name_zh_cn or description exceeds max length", ErrInvalidInput)
	}
	if IsBuiltinTemplate(slug) {
		return Template{}, ErrTemplateSlugConflict
	}
	if len(input.Sections) > MaxTemplateSections || utf8.RuneCountInString(input.PromptInstructions) > MaxTemplatePromptRunes {
		return Template{}, fmt.Errorf("%w: template sections or prompt_instructions exceed bounds", ErrInvalidInput)
	}
	sections, err := normalizeAndValidateSections(input.Sections)
	if err != nil {
		return Template{}, err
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
	sectionsJSON, err := json.Marshal(sections)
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
		NameZhCn:           nameZhCN,
		DescriptionEn:      descEn,
		DescriptionZhCn:    descZhCN,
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
	templateID = strings.TrimSpace(templateID)
	if templateID == "" || utf8.RuneCountInString(templateID) > 128 {
		return Template{}, fmt.Errorf("%w: invalid template_id", ErrInvalidInput)
	}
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
		if v == "" || utf8.RuneCountInString(v) > MaxTemplateNameRunes {
			return Template{}, fmt.Errorf("%w: invalid name_en", ErrInvalidInput)
		}
		existing.Name.En = v
	}
	if input.NameZhCN != nil {
		v := strings.TrimSpace(*input.NameZhCN)
		if utf8.RuneCountInString(v) > MaxTemplateNameRunes {
			return Template{}, fmt.Errorf("%w: name_zh_cn exceeds max length", ErrInvalidInput)
		}
		existing.Name.ZhCN = v
	}
	if input.DescriptionEn != nil {
		v := strings.TrimSpace(*input.DescriptionEn)
		if utf8.RuneCountInString(v) > MaxTemplateDescriptionRunes {
			return Template{}, fmt.Errorf("%w: description_en exceeds max length", ErrInvalidInput)
		}
		existing.Description.En = v
	}
	if input.DescriptionZhCN != nil {
		v := strings.TrimSpace(*input.DescriptionZhCN)
		if utf8.RuneCountInString(v) > MaxTemplateDescriptionRunes {
			return Template{}, fmt.Errorf("%w: description_zh_cn exceeds max length", ErrInvalidInput)
		}
		existing.Description.ZhCN = v
	}
	if input.Sections != nil {
		if len(*input.Sections) > MaxTemplateSections {
			return Template{}, fmt.Errorf("%w: too many sections", ErrInvalidInput)
		}
		secs, secErr := normalizeAndValidateSections(*input.Sections)
		if secErr != nil {
			return Template{}, secErr
		}
		existing.Sections = secs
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

// DeleteTemplate deletes a user-owned custom template and atomically cleans up
// any dangling references in preferences, recurring series defaults, favorites,
// and per-meeting summary configs. Built-in templates are immutable.
func (s *Service) DeleteTemplate(ctx context.Context, tenantID, ownerActorID, templateID string) error {
	templateID = strings.TrimSpace(templateID)
	if templateID == "" || utf8.RuneCountInString(templateID) > 128 {
		return fmt.Errorf("%w: invalid template_id", ErrInvalidInput)
	}
	if IsBuiltinTemplate(templateID) {
		return ErrBuiltinTemplateImmutable
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		_, err := q.DeleteMeetingSummaryTemplate(ctx, store.DeleteMeetingSummaryTemplateParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			ID:           templateID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("delete custom template: %w", err)
		}
		if err := q.ResetDeletedTemplateFromPreferences(ctx, store.ResetDeletedTemplateFromPreferencesParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			TemplateID:   templateID,
		}); err != nil {
			return fmt.Errorf("clean template from preferences: %w", err)
		}
		if err := q.DeleteSeriesDefaultsForTemplate(ctx, store.DeleteSeriesDefaultsForTemplateParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			TemplateID:   templateID,
		}); err != nil {
			return fmt.Errorf("clean template from series defaults: %w", err)
		}
		if err := q.ResetSummaryConfigsForTemplate(ctx, store.ResetSummaryConfigsForTemplateParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			TemplateID:   templateID,
		}); err != nil {
			return fmt.Errorf("clean template from summary configs: %w", err)
		}
		return nil
	})
}

// SetTemplateFavorite toggles pin/favorite status on either a built-in or custom template.
func (s *Service) SetTemplateFavorite(ctx context.Context, tenantID, ownerActorID, templateID string, favorite bool) (Template, error) {
	templateID = strings.TrimSpace(templateID)
	if templateID == "" || utf8.RuneCountInString(templateID) > 128 {
		return Template{}, fmt.Errorf("%w: invalid template_id", ErrInvalidInput)
	}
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

// PutSeriesDefault persists the default template, length mode, and optional
// default folder for a recurring calendar series.
func (s *Service) PutSeriesDefault(ctx context.Context, tenantID, ownerActorID, seriesID, templateID, lengthMode string, defaultFolderID ...string) (SeriesTemplateDefault, error) {
	seriesID = strings.TrimSpace(seriesID)
	templateID = strings.TrimSpace(templateID)
	folderID := ""
	if len(defaultFolderID) > 0 {
		folderID = strings.TrimSpace(defaultFolderID[0])
	}
	if seriesID == "" || utf8.RuneCountInString(seriesID) > MaxCalendarSeriesIDRunes || templateID == "" || utf8.RuneCountInString(templateID) > 128 {
		return SeriesTemplateDefault{}, fmt.Errorf("%w: invalid calendar_series_id or template_id", ErrInvalidInput)
	}
	if folderID != "" {
		if !openAPIIDPattern.MatchString(folderID) {
			return SeriesTemplateDefault{}, fmt.Errorf("%w: invalid default_folder_id", ErrInvalidInput)
		}
		if _, err := s.queries.VerifyOwnerDocumentFolder(ctx, store.VerifyOwnerDocumentFolderParams{
			FolderID:     folderID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); errors.Is(err, pgx.ErrNoRows) {
			return SeriesTemplateDefault{}, ErrNotFound
		} else if err != nil {
			return SeriesTemplateDefault{}, fmt.Errorf("verify series default folder: %w", err)
		}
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
		DefaultFolderID:  optionalText(folderID),
	})
	if err != nil {
		return SeriesTemplateDefault{}, fmt.Errorf("upsert series default: %w", err)
	}
	return SeriesTemplateDefault{
		CalendarSeriesID: row.CalendarSeriesID,
		TemplateID:       row.TemplateID,
		LengthMode:       LengthMode(row.LengthMode),
		DefaultFolderID:  row.DefaultFolderID.String,
		UpdatedAt:        row.UpdatedAt.Time.UTC(),
	}, nil
}

// DeleteSeriesDefault removes a recurring calendar series default override.
func (s *Service) DeleteSeriesDefault(ctx context.Context, tenantID, ownerActorID, seriesID string) error {
	seriesID = strings.TrimSpace(seriesID)
	if seriesID == "" || utf8.RuneCountInString(seriesID) > MaxCalendarSeriesIDRunes {
		return fmt.Errorf("%w: invalid calendar_series_id", ErrInvalidInput)
	}
	_, err := s.queries.DeleteMeetingSeriesTemplateDefault(ctx, store.DeleteMeetingSeriesTemplateDefaultParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CalendarSeriesID: seriesID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

// PrepareManualSummaryResult reports the resolved template, length mode, and
// memo-fusion status validated before triggering manual summary generation.
type PrepareManualSummaryResult struct {
	TemplateID         string
	LengthMode         LengthMode
	ExplicitTemplateID string
	ExplicitLengthMode string
	CalendarSeriesID   string
	MemoFused          bool
}

// SummaryConfigSnapshot captures the pre-commit state of a capture's summary
// config and capture calendar_series_id so a handler can roll back BOTH rows
// atomically if an upstream enqueue fails.
type SummaryConfigSnapshot struct {
	Existed                 bool
	Row                     store.MeetingSummaryConfig
	CaptureCalendarSeriesID pgtype.Text
	AppliedCalendarSeriesID pgtype.Text
	CaptureSeriesUpdated    bool
}

// ValidateManualSummaryGeneration performs read-only authorization, finalized &
// non-hidden checks, and template/length resolution without mutating state.
// Explicit unknown template_id returns ErrInvalidInput, while a stale stored
// preference gracefully falls back to "auto".
func (s *Service) ValidateManualSummaryGeneration(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	templateID, lengthMode, calendarSeriesID string,
) (PrepareManualSummaryResult, error) {
	capture, err := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID)
	if err != nil {
		return PrepareManualSummaryResult{}, err
	}
	if capture.IsHidden {
		return PrepareManualSummaryResult{}, ErrNotFound
	}
	if capture.Status != "finalized" {
		return PrepareManualSummaryResult{}, ErrMeetingNotEligible
	}
	prefs, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
	if err != nil {
		return PrepareManualSummaryResult{}, err
	}

	explicitTemplateID := strings.TrimSpace(templateID)
	if utf8.RuneCountInString(explicitTemplateID) > 128 {
		return PrepareManualSummaryResult{}, fmt.Errorf("%w: template_id exceeds max length", ErrInvalidInput)
	}
	explicitLengthMode := strings.TrimSpace(lengthMode)
	resolvedTemplateID := explicitTemplateID
	resolvedLengthMode := explicitLengthMode
	seriesID := strings.TrimSpace(calendarSeriesID)
	if utf8.RuneCountInString(seriesID) > MaxCalendarSeriesIDRunes {
		return PrepareManualSummaryResult{}, fmt.Errorf("%w: calendar_series_id exceeds max length", ErrInvalidInput)
	}

	effectiveSeriesID := seriesID
	if effectiveSeriesID == "" && capture.CalendarSeriesID.Valid {
		effectiveSeriesID = strings.TrimSpace(capture.CalendarSeriesID.String)
	}
	if effectiveSeriesID != "" && (resolvedTemplateID == "" || resolvedLengthMode == "") {
		seriesRow, sErr := s.queries.GetMeetingSeriesTemplateDefault(ctx, store.GetMeetingSeriesTemplateDefaultParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CalendarSeriesID: effectiveSeriesID,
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
		if explicitTemplateID != "" {
			return PrepareManualSummaryResult{}, fmt.Errorf("%w: unknown template_id %q", ErrInvalidInput, explicitTemplateID)
		}
		// Gracefully fall back to built-in "auto" if a persisted preference or
		// series default referenced a deleted template.
		tpl, _ = LookupBuiltinTemplate("auto")
	}

	if resolvedLengthMode == "" {
		resolvedLengthMode = string(prefs.DefaultLengthMode)
	}
	if !ValidLengthMode(resolvedLengthMode) {
		return PrepareManualSummaryResult{}, fmt.Errorf("%w: invalid length_mode %q", ErrInvalidInput, resolvedLengthMode)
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

	canonicalExplicitTemplate := ""
	if explicitTemplateID != "" {
		canonicalExplicitTemplate = tpl.ID
	}
	return PrepareManualSummaryResult{
		TemplateID:         tpl.ID,
		LengthMode:         LengthMode(resolvedLengthMode),
		ExplicitTemplateID: canonicalExplicitTemplate,
		ExplicitLengthMode: explicitLengthMode,
		CalendarSeriesID:   seriesID,
		MemoFused:          memoFused,
	}, nil
}

// SnapshotSummaryConfig reads the current summary config row and capture
// calendar_series_id atomically so a caller can roll back cleanly if an
// upstream enqueue fails.
func (s *Service) SnapshotSummaryConfig(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
) (SummaryConfigSnapshot, error) {
	var snap SummaryConfigSnapshot
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		return snapshotSummaryConfigTx(ctx, q, tenantID, ownerActorID, captureID, &snap)
	})
	if err != nil {
		return SummaryConfigSnapshot{}, err
	}
	return snap, nil
}

func snapshotSummaryConfigTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, ownerActorID, captureID string,
	snap *SummaryConfigSnapshot,
) error {
	capSeries, capErr := q.GetCaptureCalendarSeriesIDForUpdate(ctx, store.GetCaptureCalendarSeriesIDForUpdateParams{
		CaptureSessionID: captureID,
		TenantID:         tenantID,
	})
	if capErr != nil && !errors.Is(capErr, pgx.ErrNoRows) {
		return fmt.Errorf("snapshot capture calendar_series_id: %w", capErr)
	}
	if capErr == nil {
		snap.CaptureCalendarSeriesID = capSeries
	}

	row, err := q.GetMeetingSummaryConfig(ctx, store.GetMeetingSummaryConfigParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		snap.Existed = false
		return nil
	}
	if err != nil {
		return fmt.Errorf("snapshot meeting summary config: %w", err)
	}
	snap.Existed = true
	snap.Row = row
	return nil
}

// SnapshotAndCommitManualSummaryConfig snapshots both meeting_summary_configs
// and capture_sessions.calendar_series_id and commits the validated manual
// summary options inside ONE database transaction so rollback on failed enqueue
// restores both rows cleanly and guardedly.
func (s *Service) SnapshotAndCommitManualSummaryConfig(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	prepared PrepareManualSummaryResult,
) (SummaryConfigSnapshot, error) {
	var snap SummaryConfigSnapshot
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if err := snapshotSummaryConfigTx(ctx, q, tenantID, ownerActorID, captureID, &snap); err != nil {
			return err
		}
		return commitManualSummaryConfigTx(ctx, q, tenantID, ownerActorID, captureID, prepared, &snap)
	})
	if err != nil {
		return SummaryConfigSnapshot{}, err
	}
	return snap, nil
}

// CommitManualSummaryConfig persists the validated manual summary options and
// optional capture calendar_series_id atomically inside one transaction before
// enqueueing async generation so workers never read stale preferences.
func (s *Service) CommitManualSummaryConfig(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	prepared PrepareManualSummaryResult,
) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		return commitManualSummaryConfigTx(ctx, q, tenantID, ownerActorID, captureID, prepared, nil)
	})
}

func commitManualSummaryConfigTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, ownerActorID, captureID string,
	prepared PrepareManualSummaryResult,
	snap *SummaryConfigSnapshot,
) error {
	now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
	_, err := q.UpsertMeetingSummaryConfig(ctx, store.UpsertMeetingSummaryConfigParams{
		TenantID:             tenantID,
		OwnerActorID:         ownerActorID,
		CaptureSessionID:     captureID,
		TemplateID:           optionalText(prepared.ExplicitTemplateID),
		LengthMode:           optionalText(prepared.ExplicitLengthMode),
		CalendarSeriesID:     optionalText(prepared.CalendarSeriesID),
		ManualRequestedAt:    now,
		LastSummaryMemoFused: prepared.MemoFused,
	})
	if err != nil {
		return fmt.Errorf("persist meeting summary config: %w", err)
	}
	if prepared.CalendarSeriesID != "" {
		applied := optionalText(prepared.CalendarSeriesID)
		if _, err := q.SetCaptureCalendarSeriesID(ctx, store.SetCaptureCalendarSeriesIDParams{
			CalendarSeriesID: applied,
			CaptureSessionID: captureID,
			TenantID:         tenantID,
		}); err != nil {
			return fmt.Errorf("sync capture calendar_series_id: %w", err)
		}
		if snap != nil {
			snap.AppliedCalendarSeriesID = applied
			snap.CaptureSeriesUpdated = true
		}
	}
	return nil
}

// RestoreSummaryConfig transactionally rolls back both meeting_summary_configs
// and any guarded capture_sessions.calendar_series_id update after a failed
// summary enqueue, without ever clearing a concurrent memo-fusion taint flag or
// clobbering a concurrent SetMeetingSeries mutation.
func (s *Service) RestoreSummaryConfig(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	snap SummaryConfigSnapshot,
) error {
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		if snap.CaptureSeriesUpdated && snap.AppliedCalendarSeriesID.Valid {
			if err := q.RestoreCaptureCalendarSeriesIDGuarded(ctx, store.RestoreCaptureCalendarSeriesIDGuardedParams{
				PreviousCalendarSeriesID:        snap.CaptureCalendarSeriesID,
				CaptureSessionID:                captureID,
				TenantID:                        tenantID,
				ExpectedCurrentCalendarSeriesID: snap.AppliedCalendarSeriesID,
			}); err != nil {
				return fmt.Errorf("restore capture calendar_series_id: %w", err)
			}
		}
		if !snap.Existed {
			if err := q.DeleteUntaintedMeetingSummaryConfig(ctx, store.DeleteUntaintedMeetingSummaryConfigParams{
				TenantID:         tenantID,
				OwnerActorID:     ownerActorID,
				CaptureSessionID: captureID,
			}); err != nil {
				return fmt.Errorf("rollback inserted summary config: %w", err)
			}
			if err := q.ClearUncommittedMeetingSummaryConfig(ctx, store.ClearUncommittedMeetingSummaryConfigParams{
				TenantID:         tenantID,
				OwnerActorID:     ownerActorID,
				CaptureSessionID: captureID,
			}); err != nil {
				return fmt.Errorf("clear tainted uncommitted summary config: %w", err)
			}
			return nil
		}
		if err := q.RestoreMeetingSummaryConfig(ctx, store.RestoreMeetingSummaryConfigParams{
			TenantID:             tenantID,
			OwnerActorID:         ownerActorID,
			CaptureSessionID:     captureID,
			TemplateID:           snap.Row.TemplateID,
			LengthMode:           snap.Row.LengthMode,
			CalendarSeriesID:     snap.Row.CalendarSeriesID,
			ManualRequestedAt:    snap.Row.ManualRequestedAt,
			LastSummaryMemoFused: snap.Row.LastSummaryMemoFused,
			UpdatedAt:            snap.Row.UpdatedAt,
		}); err != nil {
			return fmt.Errorf("restore meeting summary config: %w", err)
		}
		return nil
	})
}

// PrepareManualSummaryGeneration validates and persists manual summary options
// in one call for callers without an external pre-check step.
func (s *Service) PrepareManualSummaryGeneration(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	templateID, lengthMode, calendarSeriesID string,
) (PrepareManualSummaryResult, error) {
	prepared, err := s.ValidateManualSummaryGeneration(ctx, tenantID, ownerActorID, captureID, templateID, lengthMode, calendarSeriesID)
	if err != nil {
		return PrepareManualSummaryResult{}, err
	}
	if err := s.CommitManualSummaryConfig(ctx, tenantID, ownerActorID, captureID, prepared); err != nil {
		return PrepareManualSummaryResult{}, err
	}
	return prepared, nil
}

// RecordQuickNotesMemoFusion records when a summary/quick-notes run fused
// owner memo_markdown without shadowing workspace default template or length
// preferences.
func (s *Service) RecordQuickNotesMemoFusion(ctx context.Context, tenantID, ownerActorID, captureID string, memoFused bool) error {
	if !memoFused {
		return nil
	}
	return s.queries.MarkMeetingSummaryMemoFused(ctx, store.MarkMeetingSummaryMemoFusedParams{
		TenantID:             tenantID,
		OwnerActorID:         ownerActorID,
		CaptureSessionID:     captureID,
		LastSummaryMemoFused: true,
	})
}

// ResolveQuickNotesContext resolves auto-summarize settings, owner private memo,
// template, length mode, title, duration, and revised transcript with speaker
// names for one recording capture.
func (s *Service) ResolveQuickNotesContext(ctx context.Context, tenantID, ownerActorID, captureID string) (SummaryGenerationContext, error) {
	prefs, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
	if err != nil {
		return SummaryGenerationContext{}, err
	}
	capture, authErr := s.authorizeCapture(ctx, tenantID, ownerActorID, captureID)

	templateID := prefs.DefaultTemplateID
	lengthMode := prefs.DefaultLengthMode
	cfgRow, cfgErr := s.queries.GetMeetingSummaryConfig(ctx, store.GetMeetingSummaryConfigParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if cfgErr != nil && !errors.Is(cfgErr, pgx.ErrNoRows) {
		return SummaryGenerationContext{}, cfgErr
	}

	effectiveSeriesID := ""
	if cfgErr == nil && cfgRow.CalendarSeriesID.Valid {
		effectiveSeriesID = strings.TrimSpace(cfgRow.CalendarSeriesID.String)
	}
	if effectiveSeriesID == "" && authErr == nil && capture.CalendarSeriesID.Valid {
		effectiveSeriesID = strings.TrimSpace(capture.CalendarSeriesID.String)
	}
	if effectiveSeriesID != "" {
		if seriesRow, sErr := s.queries.GetMeetingSeriesTemplateDefault(ctx, store.GetMeetingSeriesTemplateDefaultParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CalendarSeriesID: effectiveSeriesID,
		}); sErr == nil {
			if seriesRow.TemplateID != "" {
				templateID = seriesRow.TemplateID
			}
			if ValidLengthMode(seriesRow.LengthMode) {
				lengthMode = LengthMode(seriesRow.LengthMode)
			}
		}
	}
	if cfgErr == nil {
		if cfgRow.TemplateID.Valid && strings.TrimSpace(cfgRow.TemplateID.String) != "" {
			templateID = strings.TrimSpace(cfgRow.TemplateID.String)
		}
		if cfgRow.LengthMode.Valid && ValidLengthMode(cfgRow.LengthMode.String) {
			lengthMode = LengthMode(cfgRow.LengthMode.String)
		}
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
	meetingTitle := ""
	durationLabel := ""
	var attendees []string
	if authErr == nil {
		if qnTitle, _ := quickNotesFallbackSummary(capture.QuickNotes); qnTitle != "" {
			meetingTitle = qnTitle
		} else if rn := strings.TrimSpace(capture.RoomName); rn != "" {
			meetingTitle = rn
		} else {
			meetingTitle = "Meeting " + capture.CreatedAt.Time.UTC().Format(time.DateOnly)
		}
		if capture.TranscriptStartOffsetMs.Valid && capture.TranscriptEndOffsetMs.Valid && capture.TranscriptEndOffsetMs.Int64 > capture.TranscriptStartOffsetMs.Int64 {
			durationLabel = formatDurationLabel(capture.TranscriptEndOffsetMs.Int64 - capture.TranscriptStartOffsetMs.Int64)
		}
		if ws, wsErr := s.buildTranscriptWorkspace(ctx, s.queries, capture, tenantID, ownerActorID); wsErr == nil {
			if ws.HasEdits || ws.RevisionVersion > 0 || len(ws.Speakers) > 0 || len(ws.CaptureSegments) > 1 {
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
		MeetingTitle:           meetingTitle,
		DurationLabel:          durationLabel,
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

func (s *Service) validateContactReferences(ctx context.Context, q *store.Queries, tenantID, ownerActorID, wikiContactID, contactDocID string) error {
	var wikiPageDocID string
	if wikiContactID != "" {
		docID, err := q.VerifyOwnerWikiContact(ctx, store.VerifyOwnerWikiContactParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			PageKey:      wikiContactID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("verify wiki contact reference: %w", err)
		}
		wikiPageDocID = docID
	}
	if contactDocID != "" {
		if _, err := q.VerifyOwnerContactDocument(ctx, store.VerifyOwnerContactDocumentParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			DocumentID:   contactDocID,
		}); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return fmt.Errorf("verify contact document reference: %w", err)
		}
		if wikiPageDocID != "" && wikiPageDocID != contactDocID {
			return fmt.Errorf("%w: contact_document_id does not match wiki_contact_id", ErrInvalidInput)
		}
	}
	return nil
}

func (s *Service) authorizeCapture(ctx context.Context, tenantID, ownerActorID, captureID string) (store.AuthorizeMeetingWorkspaceCaptureRow, error) {
	if !openAPIIDPattern.MatchString(captureID) {
		return store.AuthorizeMeetingWorkspaceCaptureRow{}, fmt.Errorf("%w: invalid capture_session_id", ErrInvalidInput)
	}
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
	original := SegmentsFromJoinedOriginal(origRows, clipEnd)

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
		effective = OverlayMissingContinuationSegments(decoded, original)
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
	captureSegments, segErr := s.listCaptureSegmentsSummaryTx(ctx, q, capture)
	if segErr != nil {
		return TranscriptWorkspace{}, segErr
	}

	return TranscriptWorkspace{
		CaptureSessionID:   capture.ID,
		RevisionVersion:    revVersion,
		UpdatedAt:          updatedAt,
		BaseOffsetMS:       baseOffsetMS,
		HasEdits:           hasEdits,
		Segments:           resolved,
		OriginalSegments:   original,
		CaptureSegments:    captureSegments,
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
			AutoSummarizeMeetings:    true,
			AutoPrepareMeetingBriefs: true,
			DefaultTemplateID:        "auto",
			DefaultLengthMode:        LengthModeStandard,
			AutoFormatVariables:      []string{},
			FavoriteTemplateIDs:      []string{},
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
		AutoPrepareMeetingBriefs:    prefs.AutoPrepareMeetingBriefs,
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
		AutoSummarizeMeetings:    row.AutoSummarizeMeetings,
		AutoPrepareMeetingBriefs: row.AutoPrepareMeetingBriefs,
		DefaultTemplateID:        row.DefaultTemplateID,
		DefaultLengthMode:        LengthMode(row.DefaultLengthMode),
		AutoFormatInstructions:   row.AutoFormatInstructions,
		AutoFormatVariables:      normalizeStringSlice(vars),
		FavoriteTemplateIDs:      normalizeStringSlice(favs),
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

func normalizeAndValidateSections(items []TemplateSection) ([]TemplateSection, error) {
	out := make([]TemplateSection, 0, len(items))
	for _, item := range items {
		key := strings.TrimSpace(item.Key)
		headingEn := strings.TrimSpace(item.HeadingEn)
		headingZhCN := strings.TrimSpace(item.HeadingZhCN)
		guidance := strings.TrimSpace(item.Guidance)
		if key == "" || utf8.RuneCountInString(key) > MaxSectionKeyRunes {
			return nil, fmt.Errorf("%w: section key must be 1..%d characters", ErrInvalidInput, MaxSectionKeyRunes)
		}
		if headingEn == "" || utf8.RuneCountInString(headingEn) > MaxSectionHeadingRunes {
			return nil, fmt.Errorf("%w: section heading_en must be 1..%d characters", ErrInvalidInput, MaxSectionHeadingRunes)
		}
		if utf8.RuneCountInString(headingZhCN) > MaxSectionHeadingRunes {
			return nil, fmt.Errorf("%w: section heading_zh_cn exceeds max length", ErrInvalidInput)
		}
		if utf8.RuneCountInString(guidance) > MaxSectionGuidanceRunes {
			return nil, fmt.Errorf("%w: section guidance exceeds max length", ErrInvalidInput)
		}
		out = append(out, TemplateSection{
			Key:         key,
			HeadingEn:   headingEn,
			HeadingZhCN: headingZhCN,
			Guidance:    guidance,
		})
	}
	return out, nil
}
