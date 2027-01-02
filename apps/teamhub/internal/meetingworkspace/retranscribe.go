package meetingworkspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// AudioObjectDeleter removes one raw audio object from backing storage.
type AudioObjectDeleter func(ctx context.Context, objectKey string) error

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

// RetainedAudioSegmentRef names one immutable audio object retained for a
// meeting capture segment (0 for original, 1..N for resumed captures).
type RetainedAudioSegmentRef struct {
	SegmentID         string
	SegmentIndex      int
	TimelineOffsetMS  int64
	DurationMS        int64
	ObjectKey         string
	DocumentID        string
	DocumentVersionID string
	Filename          string
	MediaType         string
}

type continuationAudioResolution int

const (
	continuationAudioNone continuationAudioResolution = iota
	continuationAudioRetained
	continuationAudioDeleted
	continuationAudioUnauthorized
)

// RetranscribeAudioRequest passes all retained audio segments and the caller's
// current STT configuration (including custom_vocabulary and spoken_languages)
// into the injected AudioRetranscriber.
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
	CaptureSegmentID    string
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

type retranscribePreSnapshot struct {
	RevisionVersion    int32
	RetranscribeCount  int32
	SegmentFingerprint string
	TranscriptEndMS    int64
	HasTranscriptEndMS bool
}

// SetUpdateCompletedReplayBodyHookForTest overrides the best-effort post-commit
// completed-replay body update inside tests so failure paths are verified
// deterministically without altering the production Service API.
func SetUpdateCompletedReplayBodyHookForTest(
	s *Service,
	fn func(ctx context.Context, scope, operation, key string, body []byte) error,
) {
	s.updateCompletedReplayBodyHook = fn
}

func (s *Service) updateCompletedIdempotencyBodyDetached(
	parent context.Context,
	key idempotency.Key,
	body []byte,
) error {
	if key.Key == "" || s.pool == nil {
		return nil
	}
	if s.updateCompletedReplayBodyHook != nil {
		return s.updateCompletedReplayBodyHook(parent, key.Scope, key.Operation, key.Key, body)
	}
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), idempotencyDetachedTimeout)
	defer cancel()
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := idempotency.Lock(ctx, tx, key); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			UPDATE public.command_replays
			SET response_body = $4
			WHERE scope = $1
			  AND operation = $2
			  AND key = $3
			  AND state = 'completed'
		`, key.Scope, key.Operation, key.Key, body)
		return err
	})
}

func positiveInt8(v int64) pgtype.Int8 {
	if v > 0 {
		return pgtype.Int8{Int64: v, Valid: true}
	}
	return pgtype.Int8{}
}

func classifySegmentInsertErr(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		if strings.Contains(pgErr.ConstraintName, "continuation") || strings.Contains(pgErr.ConstraintName, "audio_doc_ver") {
			return fmt.Errorf("%w: audio media source is already attached to a capture segment", ErrInvalidInput)
		}
		return ErrMeetingCaptureInProgress
	}
	return fmt.Errorf("persist meeting capture segment: %w", err)
}

func nonNilStoredSegments(in []StoredSegment) []StoredSegment {
	if in == nil {
		return []StoredSegment{}
	}
	return in
}

func nonEmptyScopeID(primary, fallback string) string {
	if strings.TrimSpace(primary) != "" {
		return strings.TrimSpace(primary)
	}
	return strings.TrimSpace(fallback)
}

// RetranscribeMeeting re-transcribes a meeting's retained audio with explicit
// confirmation, atomic Postgres idempotency reservation, full contiguous
// segment coverage verification, and CAS conflict protection while preserving
// public.meeting_memos untouched.
func (s *Service) RetranscribeMeeting(ctx context.Context, input RetranscribeMeetingInput) (RetranscribeMeetingResult, error) {
	if !input.ConfirmReplaceTranscript {
		return RetranscribeMeetingResult{}, ErrConfirmationRequired
	}
	idemKeyStr := strings.TrimSpace(input.IdempotencyKey)
	if !idempotencyKeyRegexp.MatchString(idemKeyStr) {
		return RetranscribeMeetingResult{}, fmt.Errorf("%w: a valid idempotency key is required", ErrInvalidIdempotencyKey)
	}
	capture, err := s.authorizeLifecycleCapture(ctx, input.TenantID, input.OwnerActorID, input.MeetingID)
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

	acq, acqErr := s.acquireOrWaitIdempotency(ctx, idemKey, reqHash)
	if acqErr != nil {
		return RetranscribeMeetingResult{}, acqErr
	}
	if acq.Replayed {
		var cached RetranscribeMeetingResult
		if unmarshalErr := json.Unmarshal(acq.Body, &cached); unmarshalErr != nil {
			return RetranscribeMeetingResult{}, fmt.Errorf("decode cached retranscribe response: %w", unmarshalErr)
		}
		cached.SpokenLanguages = nonNilStrings(cached.SpokenLanguages)
		return cached, nil
	}

	committedDB := false
	lease := s.startPreBriefLease(ctx, idemKey, acq.OwnerToken, acq.AcquiredAt)
	defer lease.Close()
	defer func() {
		if acq.Reserved && !committedDB {
			s.releaseIdempotencyReservationDetached(ctx, idemKey, acq.OwnerToken)
		}
	}()

	var (
		snapshot     retranscribePreSnapshot
		retainedRefs []RetainedAudioSegmentRef
	)
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		q := s.queries.WithTx(tx)
		freshCapture, authErr := q.AuthorizeMeetingLifecycleCapture(ctx, store.AuthorizeMeetingLifecycleCaptureParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: capture.ID,
		})
		if errors.Is(authErr, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if authErr != nil {
			return authErr
		}
		capture = freshCapture
		if err := validateRetranscribeCaptureState(capture); err != nil {
			return err
		}
		segRows, segErr := q.ListMeetingCaptureSegments(ctx, store.ListMeetingCaptureSegmentsParams{
			TenantID:                capture.TenantID,
			MeetingCaptureSessionID: capture.ID,
		})
		if segErr != nil {
			return fmt.Errorf("list capture segments for retranscribe: %w", segErr)
		}
		for _, seg := range segRows {
			if seg.Status == "recording" || seg.Status == "finalizing" {
				return ErrMeetingCaptureInProgress
			}
		}
		refs, refErr := s.collectStrictRetainedAudioSegmentsTx(ctx, q, input.OwnerActorID, capture, segRows)
		if refErr != nil {
			return refErr
		}
		retainedRefs = refs

		var revVersion int32
		if revRow, revErr := q.GetMeetingTranscriptRevision(ctx, store.GetMeetingTranscriptRevisionParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: capture.ID,
		}); revErr == nil {
			revVersion = revRow.Version
		} else if !errors.Is(revErr, pgx.ErrNoRows) {
			return fmt.Errorf("snapshot transcript revision before retranscribe: %w", revErr)
		}

		snapshot = retranscribePreSnapshot{
			RevisionVersion:    revVersion,
			RetranscribeCount:  capture.RetranscribeCount,
			SegmentFingerprint: captureSegmentsFingerprint(segRows),
			TranscriptEndMS:    capture.TranscriptEndOffsetMs.Int64,
			HasTranscriptEndMS: capture.TranscriptEndOffsetMs.Valid,
		}
		return nil
	})
	if err != nil {
		return RetranscribeMeetingResult{}, err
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

	if err := lease.RevalidateBeforeProviderCall(); err != nil {
		return RetranscribeMeetingResult{}, err
	}
	transcribed, err := s.retranscribeAudio(lease.WorkCtx(), RetranscribeAudioRequest{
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

	segIDByIndex := make(map[int]string, len(retainedRefs))
	for _, ref := range retainedRefs {
		if ref.SegmentIndex > 0 {
			segIDByIndex[ref.SegmentIndex] = ref.SegmentID
		}
	}
	baseOffset := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffset = capture.TranscriptStartOffsetMs.Int64
	}
	storedSegments := normalizeRetranscribedSegments(baseOffset, transcribed.Utterances, segIDByIndex)
	encodedSegments, err := json.Marshal(storedSegments)
	if err != nil {
		return RetranscribeMeetingResult{}, err
	}

	var result RetranscribeMeetingResult
	var willTriggerSummary bool
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if lockErr := idempotency.Lock(ctx, tx, idemKey); lockErr != nil {
			return lockErr
		}
		q := s.queries.WithTx(tx)
		if _, lockCapErr := tx.Exec(ctx, "SELECT id FROM public.capture_sessions WHERE id=$1 FOR UPDATE", capture.ID); lockCapErr != nil {
			return lockCapErr
		}
		lockedCapture, authErr := q.AuthorizeMeetingLifecycleCapture(ctx, store.AuthorizeMeetingLifecycleCaptureParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CaptureSessionID: capture.ID,
		})
		if errors.Is(authErr, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if authErr != nil {
			return authErr
		}
		if err := validateRetranscribeCaptureState(lockedCapture); err != nil {
			return err
		}
		lockedSegs, segErr := q.ListMeetingCaptureSegmentsForUpdate(ctx, store.ListMeetingCaptureSegmentsForUpdateParams{
			TenantID:                lockedCapture.TenantID,
			MeetingCaptureSessionID: lockedCapture.ID,
		})
		if segErr != nil {
			return fmt.Errorf("recheck capture segments under lock: %w", segErr)
		}
		for _, seg := range lockedSegs {
			if seg.Status == "recording" || seg.Status == "finalizing" {
				return ErrMeetingCaptureInProgress
			}
		}
		if lockedCapture.RetranscribeCount != snapshot.RetranscribeCount ||
			captureSegmentsFingerprint(lockedSegs) != snapshot.SegmentFingerprint ||
			lockedCapture.TranscriptEndOffsetMs.Valid != snapshot.HasTranscriptEndMS ||
			(snapshot.HasTranscriptEndMS && lockedCapture.TranscriptEndOffsetMs.Int64 != snapshot.TranscriptEndMS) {
			return ErrTranscriptConflict
		}

		var revRow store.MeetingTranscriptRevision
		if snapshot.RevisionVersion == 0 {
			var insErr error
			revRow, insErr = q.InsertMeetingTranscriptRevisionInitial(ctx, store.InsertMeetingTranscriptRevisionInitialParams{
				TenantID:         input.TenantID,
				OwnerActorID:     input.OwnerActorID,
				CaptureSessionID: capture.ID,
				Segments:         encodedSegments,
				HasEdits:         false,
			})
			if errors.Is(insErr, pgx.ErrNoRows) {
				return ErrTranscriptConflict
			}
			if insErr != nil {
				return fmt.Errorf("insert retranscribed transcript revision: %w", insErr)
			}
		} else {
			var upErr error
			revRow, upErr = q.UpdateMeetingTranscriptRevisionCAS(ctx, store.UpdateMeetingTranscriptRevisionCASParams{
				TenantID:         input.TenantID,
				OwnerActorID:     input.OwnerActorID,
				CaptureSessionID: capture.ID,
				Segments:         encodedSegments,
				HasEdits:         false,
				ExpectedVersion:  snapshot.RevisionVersion,
			})
			if errors.Is(upErr, pgx.ErrNoRows) {
				return ErrTranscriptConflict
			}
			if upErr != nil {
				return fmt.Errorf("update retranscribed transcript revision CAS: %w", upErr)
			}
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

		prefs, prefErr := s.readPreferencesTx(ctx, q, input.TenantID, input.OwnerActorID)
		if prefErr != nil {
			return prefErr
		}
		willTriggerSummary = prefs.AutoSummarizeMeetings && s.triggerSummaryRefresh != nil

		encodedResp, encErr := json.Marshal(result)
		if encErr != nil {
			return encErr
		}
		if acq.Reserved && acq.OwnerToken != "" {
			changed, compErr := q.CompleteOwnedPreBriefCommandReplay(ctx, store.CompleteOwnedPreBriefCommandReplayParams{
				BriefID:        capture.ID,
				ResponseStatus: http.StatusOK,
				ResponseBody:   encodedResp,
				Scope:          idemKey.Scope,
				Operation:      idemKey.Operation,
				Key:            idemKey.Key,
				OwnerToken:     acq.OwnerToken,
			})
			if compErr != nil {
				return compErr
			}
			if changed != 1 {
				return ErrIdempotencyOwnershipLost
			}
			return nil
		}
		return idempotency.Complete(ctx, tx, idemKey, idempotency.Record{
			ResourceID: capture.ID,
			Status:     http.StatusOK,
			Body:       encodedResp,
		})
	})
	if err != nil {
		return RetranscribeMeetingResult{}, err
	}
	committedDB = true

	if willTriggerSummary {
		summaryStatus, trigErr := s.triggerSummaryRefresh(ctx, input.TenantID, input.OwnerActorID, capture.ID)
		if trigErr != nil {
			if s.logger != nil {
				s.logger.Warn("meeting_retranscribe.summary_refresh_failed", "capture_session_id", capture.ID, "error", trigErr)
			}
		} else {
			result.SummaryTriggered = true
			result.SummaryStatus = strings.TrimSpace(summaryStatus)
			if encodedResp, encErr := json.Marshal(result); encErr == nil {
				if updErr := s.updateCompletedIdempotencyBodyDetached(ctx, idemKey, encodedResp); updErr != nil && s.logger != nil {
					s.logger.Warn("meeting_retranscribe.update_replay_summary_flags_failed", "capture_session_id", capture.ID, "error", updErr)
				}
			}
		}
	}
	return result, nil
}

func validateRetranscribeCaptureState(capture store.AuthorizeMeetingLifecycleCaptureRow) error {
	if capture.IsHidden || capture.HiddenAt.Valid {
		return ErrMeetingArchived
	}
	switch capture.Status {
	case "starting", "recording", "finalizing", "recovering":
		return ErrMeetingCaptureInProgress
	case "finalized":
	default:
		return ErrMeetingNotEligible
	}
	if err := ensureOriginalTranscriptReady(capture); err != nil {
		return err
	}
	if capture.AudioDeletedAt.Valid {
		return ErrAudioNotRetained
	}
	return nil
}

// validateContiguousContinuationSegments enforces strict 100% contiguous 1..N
// chronological continuation segment coverage with zero gaps, zero duplicate
// indexes, no in-progress continuations, and no failed or audio-deleted segments.
func validateContiguousContinuationSegments(resumedRows []store.MeetingCaptureSegment) ([]store.MeetingCaptureSegment, error) {
	orderedSegs := slices.Clone(resumedRows)
	slices.SortFunc(orderedSegs, func(a, b store.MeetingCaptureSegment) int {
		if a.SegmentIndex < b.SegmentIndex {
			return -1
		}
		if a.SegmentIndex > b.SegmentIndex {
			return 1
		}
		return strings.Compare(a.ID, b.ID)
	})
	for _, seg := range orderedSegs {
		if seg.Status == "recording" || seg.Status == "finalizing" {
			return nil, ErrMeetingCaptureInProgress
		}
	}
	for idx, seg := range orderedSegs {
		if int(seg.SegmentIndex) != idx+1 || seg.Status != "finalized" || seg.AudioDeletedAt.Valid {
			return nil, ErrAudioNotRetained
		}
	}
	return orderedSegs, nil
}

func (s *Service) collectStrictRetainedAudioSegmentsTx(
	ctx context.Context,
	q *store.Queries,
	requesterActorID string,
	capture store.AuthorizeMeetingLifecycleCaptureRow,
	resumedRows []store.MeetingCaptureSegment,
) ([]RetainedAudioSegmentRef, error) {
	if capture.AudioDeletedAt.Valid {
		return nil, ErrAudioNotRetained
	}
	orderedSegs, validErr := validateContiguousContinuationSegments(resumedRows)
	if validErr != nil {
		return nil, validErr
	}
	deletedKeys := deletedObjectKeySet(capture.AudioDeletedObjectKeys)

	seg0, ok, err := s.resolveSingleCaptureAudioRefTx(
		ctx, q, capture.TenantID, capture.ID,
		pgTextAdapter{s: capture.SourceAudioDocumentVersionID.String, valid: capture.SourceAudioDocumentVersionID.Valid},
		pgTextAdapter{s: capture.DocumentVersionID.String, valid: capture.DocumentVersionID.Valid},
		pgTextAdapter{s: capture.TranscriptDocumentVersionID.String, valid: capture.TranscriptDocumentVersionID.Valid},
		deletedKeys,
	)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrAudioNotRetained
	}
	if extRefs, refErr := q.CheckAudioObjectExternalReferenceCount(ctx, store.CheckAudioObjectExternalReferenceCountParams{
		CaptureSessionID: capture.ID,
		ObjectKey:        seg0.ObjectKey,
	}); refErr != nil {
		return nil, fmt.Errorf("verify exclusive audio ownership for segment 0: %w", refErr)
	} else if extRefs > 0 {
		return nil, ErrAudioNotRetained
	}
	seg0.SegmentID = capture.ID + ":segment-0"
	seg0.SegmentIndex = 0
	seg0.TimelineOffsetMS = 0
	if seg0.DurationMS <= 0 {
		seg0.DurationMS = computeBaseSegmentDurationFromRows(capture, nil, orderedSegs)
	}

	refs := make([]RetainedAudioSegmentRef, 0, 1+len(orderedSegs))
	refs = append(refs, seg0)
	seenKeys := map[string]struct{}{seg0.ObjectKey: {}}

	for _, seg := range orderedSegs {
		ref, resolution, segErr := s.resolveContinuationSegmentAudioRefTx(ctx, q, requesterActorID, capture, seg, deletedKeys)
		if segErr != nil {
			return nil, segErr
		}
		if resolution != continuationAudioRetained {
			return nil, ErrAudioNotRetained
		}
		if extRefs, refErr := q.CheckAudioObjectExternalReferenceCount(ctx, store.CheckAudioObjectExternalReferenceCountParams{
			CaptureSessionID: capture.ID,
			ObjectKey:        ref.ObjectKey,
		}); refErr != nil {
			return nil, fmt.Errorf("verify exclusive audio ownership for segment %d: %w", seg.SegmentIndex, refErr)
		} else if extRefs > 0 {
			return nil, ErrAudioNotRetained
		}
		if _, dup := seenKeys[ref.ObjectKey]; dup {
			return nil, ErrAudioNotRetained
		}
		seenKeys[ref.ObjectKey] = struct{}{}
		ref.SegmentID = seg.ID
		ref.SegmentIndex = int(seg.SegmentIndex)
		ref.TimelineOffsetMS = seg.TimelineOffsetMs
		if seg.DurationMs > 0 {
			ref.DurationMS = seg.DurationMs
		}
		refs = append(refs, ref)
	}
	return refs, nil
}

func (s *Service) resolveSingleCaptureAudioRefTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, captureID string,
	sourceVerID, finalVerID, transcriptVerID interface{ ValidValue() (string, bool) },
	deletedKeys map[string]struct{},
) (RetainedAudioSegmentRef, bool, error) {
	outputs, err := q.ListCaptureMediaOutputsForMeeting(ctx, captureID)
	if err != nil {
		return RetainedAudioSegmentRef{}, false, fmt.Errorf("list capture media outputs: %w", err)
	}
	var preferred *store.CaptureMediaOutput
	for i := range outputs {
		if outputs[i].Purpose == "source" && isVerifiedAudioOutput(outputs[i]) {
			preferred = &outputs[i]
			break
		}
	}
	if preferred == nil {
		for i := range outputs {
			if isVerifiedAudioOutput(outputs[i]) {
				preferred = &outputs[i]
				break
			}
		}
	}
	if preferred != nil {
		if _, gone := deletedKeys[preferred.ObjectKey]; gone {
			return RetainedAudioSegmentRef{}, false, nil
		}
		return RetainedAudioSegmentRef{
			DurationMS:        preferred.DurationMs,
			ObjectKey:         preferred.ObjectKey,
			DocumentID:        preferred.DocumentID.String,
			DocumentVersionID: preferred.DocumentVersionID.String,
			Filename:          preferred.Filename,
			MediaType:         preferred.MediaType,
		}, true, nil
	}

	transcriptID, _ := transcriptVerID.ValidValue()
	for _, ver := range []interface{ ValidValue() (string, bool) }{sourceVerID, finalVerID} {
		verID, valid := ver.ValidValue()
		if !valid || verID == "" || (transcriptID != "" && verID == transcriptID) {
			continue
		}
		dv, dvErr := q.GetVerifiedAudioDocumentVersion(ctx, store.GetVerifiedAudioDocumentVersionParams{
			DocumentVersionID: verID,
			TenantID:          tenantID,
		})
		if errors.Is(dvErr, pgx.ErrNoRows) {
			continue
		}
		if dvErr != nil {
			return RetainedAudioSegmentRef{}, false, fmt.Errorf("read verified audio document version: %w", dvErr)
		}
		if _, gone := deletedKeys[dv.ContentObjectID]; gone {
			return RetainedAudioSegmentRef{}, false, nil
		}
		return RetainedAudioSegmentRef{
			ObjectKey:         dv.ContentObjectID,
			DocumentID:        dv.DocumentID,
			DocumentVersionID: dv.ID,
			Filename:          dv.Filename,
			MediaType:         dv.MediaType,
		}, true, nil
	}
	return RetainedAudioSegmentRef{}, false, nil
}

// resolveContinuationSegmentAudioRefTx classifies a continuation segment's
// audio source for requesterActorID, strictly distinguishing unauthorized
// sources (which MUST be redacted) from deleted or retained authorized sources.
func (s *Service) resolveContinuationSegmentAudioRefTx(
	ctx context.Context,
	q *store.Queries,
	requesterActorID string,
	capture store.AuthorizeMeetingLifecycleCaptureRow,
	seg store.MeetingCaptureSegment,
	deletedKeys map[string]struct{},
) (RetainedAudioSegmentRef, continuationAudioResolution, error) {
	if contID := strings.TrimSpace(seg.ContinuationCaptureSessionID.String); seg.ContinuationCaptureSessionID.Valid && contID != "" {
		visibleIDs, visErr := q.ListAuthorizedVisibleMeetingCaptureIDs(ctx, store.ListAuthorizedVisibleMeetingCaptureIDsParams{
			TenantID:          capture.TenantID,
			OwnerActorID:      requesterActorID,
			CaptureSessionIds: []string{contID},
		})
		if visErr != nil {
			return RetainedAudioSegmentRef{}, continuationAudioUnauthorized, fmt.Errorf("authorize continuation capture visibility: %w", visErr)
		}
		if !slices.Contains(visibleIDs, contID) {
			return RetainedAudioSegmentRef{}, continuationAudioUnauthorized, nil
		}
		if seg.AudioDeletedAt.Valid {
			return RetainedAudioSegmentRef{}, continuationAudioDeleted, nil
		}
		resolved, err := q.ResolveAuthorizedContinuationCaptureAudio(ctx, store.ResolveAuthorizedContinuationCaptureAudioParams{
			ContinuationCaptureSessionID: contID,
			TenantID:                     capture.TenantID,
			RoomID:                       capture.RoomID,
			MeetingCaptureSessionID:      capture.ID,
			OwnerActorID:                 requesterActorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return RetainedAudioSegmentRef{}, continuationAudioDeleted, nil
		}
		if err != nil {
			return RetainedAudioSegmentRef{}, continuationAudioUnauthorized, fmt.Errorf("resolve continuation capture audio: %w", err)
		}
		if !validAudioObjectKey(resolved.AudioObjectKey) || !isAudioMediaType(resolved.AudioMediaType) {
			return RetainedAudioSegmentRef{}, continuationAudioDeleted, nil
		}
		if _, gone := deletedKeys[resolved.AudioObjectKey]; gone {
			return RetainedAudioSegmentRef{}, continuationAudioDeleted, nil
		}
		return RetainedAudioSegmentRef{
			DurationMS:        resolved.DurationMs,
			ObjectKey:         resolved.AudioObjectKey,
			DocumentID:        resolved.AudioDocumentID,
			DocumentVersionID: resolved.AudioDocumentVersionID,
			Filename:          resolved.AudioFilename,
			MediaType:         resolved.AudioMediaType,
		}, continuationAudioRetained, nil
	}

	if verID := strings.TrimSpace(seg.AudioDocumentVersionID.String); seg.AudioDocumentVersionID.Valid && verID != "" {
		resolved, err := q.ResolveAuthorizedAudioDocumentVersion(ctx, store.ResolveAuthorizedAudioDocumentVersionParams{
			DocumentVersionID:       verID,
			TenantID:                capture.TenantID,
			OwnerActorID:            requesterActorID,
			RoomID:                  capture.RoomID,
			MeetingCaptureSessionID: capture.ID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return RetainedAudioSegmentRef{}, continuationAudioUnauthorized, nil
		}
		if err != nil {
			return RetainedAudioSegmentRef{}, continuationAudioUnauthorized, fmt.Errorf("resolve continuation audio document version: %w", err)
		}
		ref := RetainedAudioSegmentRef{
			ObjectKey:         resolved.AudioObjectKey,
			DocumentID:        resolved.AudioDocumentID,
			DocumentVersionID: resolved.AudioDocumentVersionID,
			Filename:          resolved.AudioFilename,
			MediaType:         resolved.AudioMediaType,
		}
		if seg.AudioDeletedAt.Valid {
			return ref, continuationAudioDeleted, nil
		}
		if !validAudioObjectKey(resolved.AudioObjectKey) || !isAudioMediaType(resolved.AudioMediaType) {
			return ref, continuationAudioDeleted, nil
		}
		if seg.AudioObjectKey.Valid && strings.TrimSpace(seg.AudioObjectKey.String) != "" &&
			strings.TrimSpace(seg.AudioObjectKey.String) != resolved.AudioObjectKey {
			return RetainedAudioSegmentRef{}, continuationAudioUnauthorized, nil
		}
		if _, gone := deletedKeys[resolved.AudioObjectKey]; gone {
			return ref, continuationAudioDeleted, nil
		}
		return ref, continuationAudioRetained, nil
	}

	if seg.AudioObjectKey.Valid || seg.AudioDocumentID.Valid || seg.AudioFilename.Valid {
		return RetainedAudioSegmentRef{}, continuationAudioUnauthorized, nil
	}
	return RetainedAudioSegmentRef{}, continuationAudioNone, nil
}

type pgTextAdapter struct {
	s     string
	valid bool
}

func (p pgTextAdapter) ValidValue() (string, bool) {
	return strings.TrimSpace(p.s), p.valid && strings.TrimSpace(p.s) != ""
}

func isVerifiedAudioOutput(out store.CaptureMediaOutput) bool {
	return validAudioObjectKey(out.ObjectKey) && isAudioMediaType(out.MediaType)
}

func captureSegmentsFingerprint(rows []store.MeetingCaptureSegment) string {
	var sb strings.Builder
	sb.WriteString(strconv.Itoa(len(rows)))
	for _, r := range rows {
		sb.WriteByte('|')
		sb.WriteString(r.ID)
		sb.WriteByte(':')
		sb.WriteString(strconv.Itoa(int(r.SegmentIndex)))
		sb.WriteByte(':')
		sb.WriteString(r.Status)
		sb.WriteByte(':')
		sb.WriteString(strconv.FormatInt(r.TimelineOffsetMs, 10))
		sb.WriteByte(':')
		sb.WriteString(strconv.FormatInt(r.DurationMs, 10))
		sb.WriteByte(':')
		if r.AudioDeletedAt.Valid {
			sb.WriteString("del")
		} else {
			sb.WriteString("ret")
		}
		if r.UpdatedAt.Valid {
			sb.WriteByte(':')
			sb.WriteString(strconv.FormatInt(r.UpdatedAt.Time.UTC().UnixNano(), 10))
		}
	}
	return sb.String()
}

func normalizeRetranscribedSegments(
	baseOffsetMS int64,
	utterances []RetranscribedUtterance,
	segIDByIndex map[int]string,
) []StoredSegment {
	sorted := slices.Clone(utterances)
	slices.SortFunc(sorted, func(a, b RetranscribedUtterance) int {
		if a.CaptureSegmentIndex != b.CaptureSegmentIndex {
			return a.CaptureSegmentIndex - b.CaptureSegmentIndex
		}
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
		segIdx := max(0, u.CaptureSegmentIndex)
		capSegID := strings.TrimSpace(u.CaptureSegmentID)
		if capSegID == "" && segIdx > 0 {
			capSegID = segIDByIndex[segIdx]
		}
		id := idgen.New("rseg")
		out = append(out, StoredSegment{
			ID:                  id,
			SourceSegmentIDs:    []string{id},
			StartOffsetMS:       baseOffsetMS + localStart,
			EndOffsetMS:         baseOffsetMS + localEnd,
			SpeakerID:           strings.TrimSpace(u.SpeakerID),
			Text:                text,
			Edited:              false,
			CaptureSegmentID:    capSegID,
			CaptureSegmentIndex: segIdx,
		})
	}
	return out
}
