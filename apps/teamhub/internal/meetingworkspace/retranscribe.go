package meetingworkspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// RetainedAudioSegmentRef names one immutable audio object retained for a
// meeting capture segment (0 for original, 1..N for resumed captures).
type RetainedAudioSegmentRef struct {
	SegmentIndex     int
	TimelineOffsetMS int64
	DurationMS       int64
	ObjectKey        string
	Filename         string
	MediaType        string
}

// RetranscribeAudioRequest passes all retained audio segments and the caller's
// current STT configuration (including PR #2756 custom_vocabulary and
// spoken_languages) into the injected AudioRetranscriber.
type RetranscribeAudioRequest struct {
	AccountID        string
	TenantID         string
	OwnerActorID     string
	CaptureSessionID string
	AudioSegments    []RetainedAudioSegmentRef
	SpeechProvider   string
	LocalComputerID  string
	LocalModelID     string
	Language         string
	SpokenLanguages  []string
	CustomVocabulary []string
	AirgapEnabled    bool
}

// RetranscribedUtterance is one fresh transcript segment produced by STT.
type RetranscribedUtterance struct {
	StartOffsetMS       int64
	EndOffsetMS         int64
	SpeakerID           string
	Text                string
	CaptureSegmentIndex int
}

// RetranscribeAudioResult carries fresh utterances and actual STT provenance.
type RetranscribeAudioResult struct {
	STTProvider string
	STTModelID  string
	Utterances  []RetranscribedUtterance
}

// AudioRetranscriber re-transcribes retained meeting audio using the caller's
// current configured STT engine, spoken language hints, and custom vocabulary.
type AudioRetranscriber func(ctx context.Context, req RetranscribeAudioRequest) (RetranscribeAudioResult, error)

// RetranscribeMeetingInput requests one-click re-transcription of a meeting's
// retained audio. ConfirmReplaceTranscript MUST be true and IdempotencyKey is required.
type RetranscribeMeetingInput struct {
	AccountID                string
	TenantID                 string
	OwnerActorID             string
	MeetingID                string
	ConfirmReplaceTranscript bool
	IdempotencyKey           string
}

// RetranscribeMeetingResult summarizes a completed re-transcription while
// attesting that the owner's private memo_markdown remained 100% untouched.
type RetranscribeMeetingResult struct {
	MeetingID             string    `json:"meeting_id"`
	RetranscribeCount     int       `json:"retranscribe_count"`
	RetranscribedAt       time.Time `json:"retranscribed_at"`
	STTProvider           string    `json:"stt_provider"`
	STTModelID            string    `json:"stt_model_id,omitempty"`
	SpokenLanguages       []string  `json:"spoken_languages"`
	CustomVocabularyCount int       `json:"custom_vocabulary_count"`
	SegmentCount          int       `json:"segment_count"`
	RevisionVersion       int       `json:"revision_version"`
	MemoPreserved         bool      `json:"memo_preserved"`
	SummaryTriggered      bool      `json:"summary_triggered"`
	SummaryStatus         string    `json:"summary_status,omitempty"`
}

// RetranscribeMeeting re-transcribes a meeting's retained audio with explicit
// confirmation and idempotency-key protection.
//
// Invariants:
//   - Unconfirmed calls (ConfirmReplaceTranscript != true) return ErrConfirmationRequired (400).
//   - Missing or deleted audio (audio_deleted_at != nil or missing objects) returns ErrAudioNotRetained (409 AUDIO_NOT_RETAINED).
//   - Passes the user's current STT settings + PR #2756 custom_vocabulary and spoken_languages.
//   - 100% preserves public.meeting_memos (memo_markdown) untouched.
//   - Respects auto_summarize_meetings to decide whether to trigger a fresh AI summary.
func (s *Service) RetranscribeMeeting(ctx context.Context, input RetranscribeMeetingInput) (RetranscribeMeetingResult, error) {
	if !input.ConfirmReplaceTranscript {
		return RetranscribeMeetingResult{}, ErrConfirmationRequired
	}
	idemKeyStr := strings.TrimSpace(input.IdempotencyKey)
	if !idempotencyKeyRegexp.MatchString(idemKeyStr) {
		return RetranscribeMeetingResult{}, fmt.Errorf("%w: a valid idempotency key is required", ErrInvalidInput)
	}

	capture, err := s.authorizeCapture(ctx, input.TenantID, input.OwnerActorID, input.MeetingID)
	if err != nil {
		return RetranscribeMeetingResult{}, err
	}

	idemKey := idempotency.AccountKey(
		nonEmptyScopeID(input.AccountID, input.OwnerActorID),
		"retranscribeMeeting:"+capture.ID,
		idemKeyStr,
	)
	reqHash := idempotency.HashRequest(struct {
		TenantID                 string `json:"tenant_id"`
		MeetingID                string `json:"meeting_id"`
		ConfirmReplaceTranscript bool   `json:"confirm_replace_transcript"`
	}{
		TenantID:                 input.TenantID,
		MeetingID:                capture.ID,
		ConfirmReplaceTranscript: input.ConfirmReplaceTranscript,
	})

	if rec, found, lookErr := idempotency.Lookup(ctx, s.pool, idemKey, reqHash); lookErr != nil {
		if errors.Is(lookErr, idempotency.ErrConflict) {
			return RetranscribeMeetingResult{}, ErrIdempotencyConflict
		}
		return RetranscribeMeetingResult{}, fmt.Errorf("lookup retranscribe idempotency: %w", lookErr)
	} else if found && !rec.Reserved && len(rec.Body) > 0 {
		var cached RetranscribeMeetingResult
		if unmarshalErr := json.Unmarshal(rec.Body, &cached); unmarshalErr == nil {
			return cached, nil
		}
	}

	if capture.IsHidden || capture.HiddenAt.Valid {
		return RetranscribeMeetingResult{}, ErrMeetingArchived
	}
	switch capture.Status {
	case "starting", "recording", "finalizing", "recovering":
		return RetranscribeMeetingResult{}, ErrMeetingCaptureInProgress
	case "finalized":
		// Eligible.
	default:
		return RetranscribeMeetingResult{}, ErrMeetingNotEligible
	}
	activeSeg, err := s.queries.HasActiveMeetingCaptureSegment(ctx, capture.ID)
	if err != nil {
		return RetranscribeMeetingResult{}, fmt.Errorf("check active continuation segment: %w", err)
	}
	if activeSeg {
		return RetranscribeMeetingResult{}, ErrMeetingCaptureInProgress
	}

	// Hard check: if raw audio has already been deleted or no audio object is
	// retained, return explicit 409 AUDIO_NOT_RETAINED.
	if capture.AudioDeletedAt.Valid {
		return RetranscribeMeetingResult{}, ErrAudioNotRetained
	}
	retainedRefs, err := s.collectRetainedAudioSegments(ctx, capture)
	if err != nil {
		return RetranscribeMeetingResult{}, err
	}
	if len(retainedRefs) == 0 {
		return RetranscribeMeetingResult{}, ErrAudioNotRetained
	}
	if s.audioObjectExists != nil {
		for _, ref := range retainedRefs {
			exists, checkErr := s.audioObjectExists(ctx, ref.ObjectKey)
			if checkErr != nil {
				return RetranscribeMeetingResult{}, fmt.Errorf("check retained audio object %s: %w", ref.ObjectKey, checkErr)
			}
			if !exists {
				return RetranscribeMeetingResult{}, ErrAudioNotRetained
			}
		}
	}

	voiceCfg := VoiceSettingsSnapshot{
		SpeechProvider:       "auto",
		Language:             "auto",
		SpokenLanguages:      []string{},
		CustomVocabulary:     []string{},
		AudioRetentionPolicy: AudioRetentionPolicyForever,
	}
	if s.loadVoiceSettings != nil {
		loaded, loadErr := s.loadVoiceSettings(ctx, input.AccountID, input.TenantID)
		if loadErr != nil {
			return RetranscribeMeetingResult{}, fmt.Errorf("load voice settings for retranscribe: %w", loadErr)
		}
		voiceCfg = loaded
	}

	airgapActive := s.offlineRequired(ctx, input.TenantID, false)
	if airgapActive && voiceCfg.SpeechProvider == "cloud" {
		return RetranscribeMeetingResult{}, ErrAirgapBlocked
	}
	if s.retranscribeAudio == nil {
		return RetranscribeMeetingResult{}, ErrSTTUnavailable
	}

	effectiveSpoken := slices.Clone(voiceCfg.SpokenLanguages)
	if len(effectiveSpoken) == 0 && voiceCfg.Language != "" && voiceCfg.Language != "auto" {
		effectiveSpoken = []string{voiceCfg.Language}
	}
	effectiveVocab := slices.Clone(voiceCfg.CustomVocabulary)

	transcribed, err := s.retranscribeAudio(ctx, RetranscribeAudioRequest{
		AccountID:        input.AccountID,
		TenantID:         input.TenantID,
		OwnerActorID:     input.OwnerActorID,
		CaptureSessionID: capture.ID,
		AudioSegments:    retainedRefs,
		SpeechProvider:   voiceCfg.SpeechProvider,
		LocalComputerID:  voiceCfg.LocalComputerID,
		LocalModelID:     voiceCfg.LocalModelID,
		Language:         voiceCfg.Language,
		SpokenLanguages:  effectiveSpoken,
		CustomVocabulary: effectiveVocab,
		AirgapEnabled:    airgapActive,
	})
	if err != nil {
		return RetranscribeMeetingResult{}, err
	}

	baseOffset := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffset = capture.TranscriptStartOffsetMs.Int64
	}
	storedSegments := normalizeRetranscribedSegments(baseOffset, transcribed.Utterances)
	encodedSegments, err := json.Marshal(storedSegments)
	if err != nil {
		return RetranscribeMeetingResult{}, err
	}

	var result RetranscribeMeetingResult
	var replayed bool
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if lockErr := idempotency.Lock(ctx, tx, idemKey); lockErr != nil {
			return lockErr
		}
		if rec, found, lookErr := idempotency.Lookup(ctx, tx, idemKey, reqHash); lookErr != nil {
			if errors.Is(lookErr, idempotency.ErrConflict) {
				return ErrIdempotencyConflict
			}
			return lookErr
		} else if found && !rec.Reserved && len(rec.Body) > 0 {
			if unmarshalErr := json.Unmarshal(rec.Body, &result); unmarshalErr != nil {
				return fmt.Errorf("decode cached retranscribe response: %w", unmarshalErr)
			}
			replayed = true
			return nil
		}

		q := s.queries.WithTx(tx)
		// Re-verify capture row under lock so a concurrent audio deletion sweep
		// cannot race with re-transcription persistence.
		if _, lockCapErr := tx.Exec(ctx, "SELECT id FROM public.capture_sessions WHERE id=$1 FOR UPDATE", capture.ID); lockCapErr != nil {
			return lockCapErr
		}
		recRow, recErr := q.RecordCaptureRetranscribed(ctx, store.RecordCaptureRetranscribedParams{
			CaptureSessionID: capture.ID,
			TenantID:         input.TenantID,
		})
		if errors.Is(recErr, pgx.ErrNoRows) {
			return ErrAudioNotRetained
		}
		if recErr != nil {
			return fmt.Errorf("record capture retranscribe metadata: %w", recErr)
		}

		// Persist the fresh transcript revision without EVER touching public.meeting_memos.
		revRow, revErr := q.UpsertMeetingTranscriptRevisionRetranscribed(ctx, store.UpsertMeetingTranscriptRevisionRetranscribedParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: capture.ID,
			Segments:         encodedSegments,
		})
		if revErr != nil {
			return fmt.Errorf("save retranscribed transcript revision: %w", revErr)
		}

		retranscribedAt := time.Now().UTC()
		if recRow.LastRetranscribedAt.Valid {
			retranscribedAt = recRow.LastRetranscribedAt.Time.UTC()
		}
		result = RetranscribeMeetingResult{
			MeetingID:             capture.ID,
			RetranscribeCount:     int(recRow.RetranscribeCount),
			RetranscribedAt:       retranscribedAt,
			STTProvider:           strings.TrimSpace(transcribed.STTProvider),
			STTModelID:            strings.TrimSpace(transcribed.STTModelID),
			SpokenLanguages:       nonNilStrings(effectiveSpoken),
			CustomVocabularyCount: len(effectiveVocab),
			SegmentCount:          len(storedSegments),
			RevisionVersion:       int(revRow.Version),
			MemoPreserved:         true,
		}
		encodedResp, encErr := json.Marshal(result)
		if encErr != nil {
			return encErr
		}
		return idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
			ResourceID: capture.ID,
			Status:     http.StatusOK,
			Body:       encodedResp,
		})
	})
	if err != nil {
		return RetranscribeMeetingResult{}, err
	}

	if !replayed {
		autoSummarize, prefErr := s.ShouldAutoSummarize(ctx, input.TenantID, input.OwnerActorID)
		if prefErr == nil && autoSummarize && s.triggerSummaryRefresh != nil {
			summaryStatus, trigErr := s.triggerSummaryRefresh(ctx, input.TenantID, input.OwnerActorID, capture.ID)
			if trigErr != nil {
				if s.logger != nil {
					s.logger.Warn("meeting_retranscribe.summary_refresh_failed", "capture_session_id", capture.ID, "error", trigErr)
				}
			} else {
				result.SummaryTriggered = true
				result.SummaryStatus = strings.TrimSpace(summaryStatus)
			}
		}
	}
	return result, nil
}

func (s *Service) collectRetainedAudioSegments(
	ctx context.Context,
	capture store.AuthorizeMeetingWorkspaceCaptureRow,
) ([]RetainedAudioSegmentRef, error) {
	refs := make([]RetainedAudioSegmentRef, 0, 4)
	seenKeys := make(map[string]struct{})

	// Segment 0: prefer source audio output, falling back to final output or
	// capture document version object keys.
	outputs, err := s.queries.ListCaptureMediaOutputsForMeeting(ctx, capture.ID)
	if err != nil {
		return nil, fmt.Errorf("list capture media outputs: %w", err)
	}
	var preferred *store.CaptureMediaOutput
	for i := range outputs {
		if outputs[i].Purpose == "source" && strings.TrimSpace(outputs[i].ObjectKey) != "" {
			preferred = &outputs[i]
			break
		}
	}
	if preferred == nil {
		for i := range outputs {
			if strings.TrimSpace(outputs[i].ObjectKey) != "" {
				preferred = &outputs[i]
				break
			}
		}
	}
	if preferred != nil {
		refs = append(refs, RetainedAudioSegmentRef{
			SegmentIndex:     0,
			TimelineOffsetMS: 0,
			DurationMS:       preferred.DurationMs,
			ObjectKey:        preferred.ObjectKey,
			Filename:         preferred.Filename,
			MediaType:        preferred.MediaType,
		})
		seenKeys[preferred.ObjectKey] = struct{}{}
	}

	// Resumed capture segments (1..N) in chronological segment_index order.
	resumedRows, err := s.queries.ListMeetingCaptureSegments(ctx, store.ListMeetingCaptureSegmentsParams{
		TenantID:                capture.TenantID,
		MeetingCaptureSessionID: capture.ID,
	})
	if err != nil {
		return nil, fmt.Errorf("list resumed segments for retranscribe: %w", err)
	}
	for _, seg := range resumedRows {
		if seg.Status != "finalized" || seg.AudioDeletedAt.Valid {
			continue
		}
		key := strings.TrimSpace(seg.AudioObjectKey.String)
		if key == "" {
			continue
		}
		if _, dup := seenKeys[key]; dup {
			continue
		}
		seenKeys[key] = struct{}{}
		refs = append(refs, RetainedAudioSegmentRef{
			SegmentIndex:     int(seg.SegmentIndex),
			TimelineOffsetMS: seg.TimelineOffsetMs,
			DurationMS:       seg.DurationMs,
			ObjectKey:        key,
			Filename:         seg.AudioFilename.String,
			MediaType:        seg.AudioMediaType.String,
		})
	}

	// Fallback to any remaining audio document version object keys when a capture
	// has document versions without capture_media_outputs rows.
	if len(refs) == 0 {
		keys, keyErr := s.queries.ListCaptureRetainedAudioObjectKeys(ctx, capture.ID)
		if keyErr != nil {
			return nil, fmt.Errorf("list retained audio object keys: %w", keyErr)
		}
		for idx, key := range keys {
			refs = append(refs, RetainedAudioSegmentRef{
				SegmentIndex: idx,
				ObjectKey:    key,
				MediaType:    "audio/mp4",
			})
		}
	}
	return refs, nil
}

func normalizeRetranscribedSegments(baseOffsetMS int64, utterances []RetranscribedUtterance) []StoredSegment {
	sorted := slices.Clone(utterances)
	slices.SortFunc(sorted, func(a, b RetranscribedUtterance) int {
		if a.StartOffsetMS != b.StartOffsetMS {
			if a.StartOffsetMS < b.StartOffsetMS {
				return -1
			}
			return 1
		}
		if a.EndOffsetMS < b.EndOffsetMS {
			return -1
		}
		if a.EndOffsetMS > b.EndOffsetMS {
			return 1
		}
		return 0
	})
	out := make([]StoredSegment, 0, len(sorted))
	for _, u := range sorted {
		text := strings.TrimSpace(u.Text)
		if text == "" {
			continue
		}
		if utf8.RuneCountInString(text) > MaxSegmentTextRunes {
			text = clipMeetingRunes(text, MaxSegmentTextRunes)
		}
		localStart := max(int64(0), u.StartOffsetMS)
		localEnd := max(localStart+1, u.EndOffsetMS)
		startMS := baseOffsetMS + localStart
		endMS := baseOffsetMS + localEnd
		id := idgen.New("rseg")
		out = append(out, StoredSegment{
			ID:                  id,
			SourceSegmentIDs:    []string{id},
			StartOffsetMS:       startMS,
			EndOffsetMS:         endMS,
			SpeakerID:           strings.TrimSpace(u.SpeakerID),
			Text:                text,
			Edited:              false,
			CaptureSegmentIndex: max(0, u.CaptureSegmentIndex),
		})
	}
	return out
}
