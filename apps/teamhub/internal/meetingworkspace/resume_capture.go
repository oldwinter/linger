package meetingworkspace

import (
	"context"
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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// MaxContinuationTranscriptSegments bounds utterances merged in one resumed capture segment.
	MaxContinuationTranscriptSegments = 5_000
)

var (
	canonicalASRSpeakerPattern = regexp.MustCompile(`^spk_[1-9][0-9]*$`)
	audioObjectKeyPattern      = regexp.MustCompile(`^object_[a-f0-9]{32}$`)
	sha256HexPattern           = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

func validAudioObjectKey(key string) bool {
	return audioObjectKeyPattern.MatchString(strings.TrimSpace(key))
}

func isAudioMediaType(mt string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(mt)), "audio/")
}

// ContinuationTranscriptUtterance describes one ASR utterance captured during a
// resumed capture segment (segment-local millisecond offsets).
type ContinuationTranscriptUtterance struct {
	StartOffsetMS int64  `json:"start_offset_ms"`
	EndOffsetMS   int64  `json:"end_offset_ms"`
	SpeakerID     string `json:"speaker_id,omitempty"`
	Text          string `json:"text"`
}

// ContinuationAudioMetadata holds immutable audio file metadata for one
// resumed capture segment. Audio object keys are ALWAYS derived server-side
// from an authorized continuation_capture_session_id or audio_document_version_id;
// raw unverified caller-supplied object keys are rejected fail-closed.
type ContinuationAudioMetadata struct {
	ObjectKey         string `json:"audio_object_key,omitempty"`
	DocumentID        string `json:"audio_document_id,omitempty"`
	DocumentVersionID string `json:"audio_document_version_id,omitempty"`
	Filename          string `json:"audio_filename,omitempty"`
	MediaType         string `json:"audio_media_type,omitempty"`
	SizeBytes         int64  `json:"audio_size_bytes,omitempty"`
	SHA256            string `json:"audio_sha256,omitempty"`
	DurationMS        int64  `json:"duration_ms,omitempty"`
}

// CaptureSegmentSummary describes one immutable audio/capture segment belonging
// to a meeting (segment_index=0 for the original recording, 1..N for resumed segments).
type CaptureSegmentSummary struct {
	SegmentID         string     `json:"segment_id"`
	SegmentIndex      int        `json:"segment_index"`
	Status            string     `json:"status"`
	TimelineOffsetMS  int64      `json:"timeline_offset_ms"`
	DurationMS        int64      `json:"duration_ms"`
	AudioRetained     bool       `json:"audio_retained"`
	AudioObjectKey    string     `json:"audio_object_key,omitempty"`
	AudioDocumentID   string     `json:"audio_document_id,omitempty"`
	AudioVersionID    string     `json:"audio_document_version_id,omitempty"`
	AudioFilename     string     `json:"audio_filename,omitempty"`
	AudioMediaType    string     `json:"-"`
	AudioDeletedAt    *time.Time `json:"audio_deleted_at,omitempty"`
	StartedAt         time.Time  `json:"started_at"`
	EndedAt           *time.Time `json:"ended_at,omitempty"`
	TranscriptEntries int        `json:"transcript_entries"`
}

// ResumeCaptureInput starts (or immediately completes) a continuation capture
// segment on an existing finalized, non-archived meeting.
type ResumeCaptureInput struct {
	AccountID                    string
	TenantID                     string
	OwnerActorID                 string
	MeetingID                    string
	IdempotencyKey               string
	ContinuationCaptureSessionID string
	Complete                     bool
	Audio                        ContinuationAudioMetadata
	TranscriptSegments           []ContinuationTranscriptUtterance
}

// CompleteResumedSegmentInput finalizes an active resumed capture segment and
// merges its audio metadata and transcript chronologically into the meeting.
type CompleteResumedSegmentInput struct {
	AccountID                    string
	TenantID                     string
	OwnerActorID                 string
	MeetingID                    string
	SegmentID                    string
	IdempotencyKey               string
	ContinuationCaptureSessionID string
	Audio                        ContinuationAudioMetadata
	TranscriptSegments           []ContinuationTranscriptUtterance
}

// ResumeCaptureResult reports the created or finalized continuation segment and
// updated meeting multi-segment timeline state.
type ResumeCaptureResult struct {
	MeetingID                 string                  `json:"meeting_id"`
	Segment                   CaptureSegmentSummary   `json:"segment"`
	TotalSegmentCount         int                     `json:"total_segment_count"`
	MergedTranscriptSegments  int                     `json:"merged_transcript_segments"`
	MeetingTimelineDurationMS int64                   `json:"meeting_timeline_duration_ms"`
	SummaryRefreshTriggered   bool                    `json:"summary_refresh_triggered"`
	CaptureSegments           []CaptureSegmentSummary `json:"capture_segments"`
}

func (s *Service) authorizeLifecycleCapture(ctx context.Context, tenantID, ownerActorID, captureID string) (store.AuthorizeMeetingLifecycleCaptureRow, error) {
	if s.queries == nil {
		return store.AuthorizeMeetingLifecycleCaptureRow{}, errors.New("meeting workspace store is unavailable")
	}
	row, err := s.queries.AuthorizeMeetingLifecycleCapture(ctx, store.AuthorizeMeetingLifecycleCaptureParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.AuthorizeMeetingLifecycleCaptureRow{}, ErrNotFound
	}
	if err != nil {
		return store.AuthorizeMeetingLifecycleCaptureRow{}, fmt.Errorf("authorize meeting lifecycle capture: %w", err)
	}
	return row, nil
}

func (s *Service) loadCaptureSegmentsForWorkspaceTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, ownerActorID, captureID string,
) []CaptureSegmentSummary {
	if s.pool == nil {
		return nil
	}
	lc, err := q.AuthorizeMeetingLifecycleCapture(ctx, store.AuthorizeMeetingLifecycleCaptureParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CaptureSessionID: captureID,
	})
	if err != nil {
		return nil
	}
	segs, err := s.listCaptureSegmentsSummaryTx(ctx, q, ownerActorID, lc)
	if err != nil {
		return nil
	}
	return segs
}

// ResumeMeetingCapture appends a new monotonic continuation capture segment to
// a finalized, non-archived meeting whose original transcript document has
// completed and whose raw audio has not been deleted.
func (s *Service) ResumeMeetingCapture(ctx context.Context, input ResumeCaptureInput) (ResumeCaptureResult, error) {
	idemKeyStr := strings.TrimSpace(input.IdempotencyKey)
	if !idempotencyKeyRegexp.MatchString(idemKeyStr) {
		return ResumeCaptureResult{}, fmt.Errorf("%w: a valid idempotency key is required", ErrInvalidIdempotencyKey)
	}
	if err := validateContinuationPayload(input.ContinuationCaptureSessionID, input.Audio, input.TranscriptSegments); err != nil {
		return ResumeCaptureResult{}, err
	}
	capture, err := s.authorizeLifecycleCapture(ctx, input.TenantID, input.OwnerActorID, input.MeetingID)
	if err != nil {
		return ResumeCaptureResult{}, err
	}
	idemKey := idempotency.AccountKey(nonEmptyScopeID(input.AccountID, input.OwnerActorID), "resumeMeetingCapture:"+capture.ID, idemKeyStr)
	reqHash := idempotency.HashRequest(map[string]any{
		"tenant_id": input.TenantID, "meeting_id": capture.ID,
		"continuation_capture_session_id": strings.TrimSpace(input.ContinuationCaptureSessionID),
		"complete":                        input.Complete, "audio": input.Audio, "transcript_segments": input.TranscriptSegments,
	})
	return s.runResumeCaptureIdempotent(ctx, input.TenantID, input.OwnerActorID, capture.ID, idemKey, reqHash, "meeting_resume_capture", func(
		tx pgx.Tx, q *store.Queries, lockedCapture store.AuthorizeMeetingLifecycleCaptureRow,
	) (ResumeCaptureResult, string, bool, error) {
		if err := ensureCaptureResumable(ctx, q, lockedCapture); err != nil {
			return ResumeCaptureResult{}, "", false, err
		}
		resolvedAudio, hasAudio, resErr := resolveAuthoritativeContinuationAudioTx(ctx, q, lockedCapture, input.OwnerActorID, input.ContinuationCaptureSessionID, input.Audio)
		if resErr != nil {
			return ResumeCaptureResult{}, "", false, resErr
		}
		baseDurationMS, priorSegments, freezeErr := freezeBaseDurationForResumeTx(ctx, q, &lockedCapture)
		if freezeErr != nil {
			return ResumeCaptureResult{}, "", false, freezeErr
		}
		maxIndex, maxErr := q.GetMeetingCaptureSegmentMaxIndex(ctx, lockedCapture.ID)
		if maxErr != nil {
			return ResumeCaptureResult{}, "", false, fmt.Errorf("compute next capture segment index: %w", maxErr)
		}
		nextIndex := int(maxIndex) + 1
		timelineOffsetMS := computeMeetingTimelineEndFromRows(baseDurationMS, priorSegments)
		segID, status := idgen.New("mcseg"), "recording"
		var endedAt pgtype.Timestamptz
		durationMS := max(int64(0), resolvedAudio.DurationMS)
		var storedUtterances []StoredSegment
		if input.Complete {
			status = "finalized"
			endedAt = pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
			durationMS, storedUtterances = normalizeContinuationUtterances(segID, nextIndex, timelineOffsetMS, durationMS, input.TranscriptSegments)
		}
		transcriptJSON, err := json.Marshal(nonNilStoredSegments(storedUtterances))
		if err != nil {
			return ResumeCaptureResult{}, "", false, err
		}
		row, insErr := q.InsertMeetingCaptureSegment(ctx, store.InsertMeetingCaptureSegmentParams{
			ID: segID, TenantID: input.TenantID, OwnerActorID: input.OwnerActorID, MeetingCaptureSessionID: lockedCapture.ID,
			ContinuationCaptureSessionID: optionalText(input.ContinuationCaptureSessionID), SegmentIndex: int32(nextIndex),
			Status: status, TimelineOffsetMs: timelineOffsetMS, DurationMs: durationMS,
			AudioObjectKey: optionalText(resolvedAudio.ObjectKey), AudioDocumentID: optionalText(resolvedAudio.DocumentID),
			AudioDocumentVersionID: optionalText(resolvedAudio.DocumentVersionID), AudioFilename: optionalText(resolvedAudio.Filename),
			AudioMediaType: optionalText(resolvedAudio.MediaType), AudioSizeBytes: positiveInt8(resolvedAudio.SizeBytes),
			AudioSha256: optionalText(strings.ToLower(strings.TrimSpace(resolvedAudio.SHA256))), TranscriptSegments: transcriptJSON, EndedAt: endedAt,
		})
		if insErr != nil {
			return ResumeCaptureResult{}, "", false, classifySegmentInsertErr(insErr)
		}
		if err := verifyContinuationExclusiveOwnershipTx(ctx, q, lockedCapture.ID, resolvedAudio.ObjectKey, hasAudio); err != nil {
			return ResumeCaptureResult{}, "", false, err
		}
		mergedCount := 0
		if input.Complete {
			if mergedCount, err = s.mergeContinuationTranscriptTx(ctx, q, lockedCapture, row, storedUtterances); err != nil {
				return ResumeCaptureResult{}, "", false, err
			}
		}
		res, willTrigger, buildErr := s.buildResumeCaptureResultTx(ctx, q, input.TenantID, input.OwnerActorID, lockedCapture, row, storedUtterances, resolvedAudio, hasAudio, mergedCount, input.Complete)
		return res, row.ID, willTrigger, buildErr
	})
}

// CompleteResumedCaptureSegment seals an active resumed capture segment and
// merges its immutable audio metadata and chronological transcript utterances
// into the same meeting without splitting meetings or altering prior segments.
func (s *Service) CompleteResumedCaptureSegment(ctx context.Context, input CompleteResumedSegmentInput) (ResumeCaptureResult, error) {
	idemKeyStr := strings.TrimSpace(input.IdempotencyKey)
	if !idempotencyKeyRegexp.MatchString(idemKeyStr) {
		return ResumeCaptureResult{}, fmt.Errorf("%w: a valid idempotency key is required", ErrInvalidIdempotencyKey)
	}
	if !openAPIIDPattern.MatchString(strings.TrimSpace(input.SegmentID)) {
		return ResumeCaptureResult{}, fmt.Errorf("%w: invalid segment_id", ErrInvalidInput)
	}
	if err := validateContinuationPayload(input.ContinuationCaptureSessionID, input.Audio, input.TranscriptSegments); err != nil {
		return ResumeCaptureResult{}, err
	}
	capture, err := s.authorizeLifecycleCapture(ctx, input.TenantID, input.OwnerActorID, input.MeetingID)
	if err != nil {
		return ResumeCaptureResult{}, err
	}
	if capture.IsHidden || capture.HiddenAt.Valid {
		return ResumeCaptureResult{}, ErrMeetingArchived
	}
	idemKey := idempotency.AccountKey(nonEmptyScopeID(input.AccountID, input.OwnerActorID), "completeResumedCaptureSegment:"+capture.ID+":"+input.SegmentID, idemKeyStr)
	reqHash := idempotency.HashRequest(map[string]any{
		"tenant_id": input.TenantID, "meeting_id": capture.ID, "segment_id": input.SegmentID,
		"continuation_capture_session_id": strings.TrimSpace(input.ContinuationCaptureSessionID),
		"audio":                           input.Audio, "transcript_segments": input.TranscriptSegments,
	})
	return s.runResumeCaptureIdempotent(ctx, input.TenantID, input.OwnerActorID, capture.ID, idemKey, reqHash, "meeting_complete_resumed_capture", func(
		tx pgx.Tx, q *store.Queries, lockedCapture store.AuthorizeMeetingLifecycleCaptureRow,
	) (ResumeCaptureResult, string, bool, error) {
		if lockedCapture.IsHidden || lockedCapture.HiddenAt.Valid {
			return ResumeCaptureResult{}, "", false, ErrMeetingArchived
		}
		if lockedCapture.AudioDeletedAt.Valid {
			return ResumeCaptureResult{}, "", false, ErrAudioNotRetained
		}
		if err := ensureOriginalTranscriptReady(lockedCapture); err != nil {
			return ResumeCaptureResult{}, "", false, err
		}
		existing, getErr := q.GetMeetingCaptureSegmentForUpdate(ctx, store.GetMeetingCaptureSegmentForUpdateParams{
			ID: input.SegmentID, TenantID: input.TenantID, MeetingCaptureSessionID: lockedCapture.ID,
		})
		if errors.Is(getErr, pgx.ErrNoRows) {
			return ResumeCaptureResult{}, "", false, ErrNotFound
		}
		if getErr != nil {
			return ResumeCaptureResult{}, "", false, getErr
		}
		if existing.Status != "recording" && existing.Status != "finalizing" {
			return ResumeCaptureResult{}, "", false, ErrMeetingNotEligible
		}
		effectiveContID, effectiveAudio, srcErr := resolveEffectiveCompletionSource(existing, input.ContinuationCaptureSessionID, input.Audio)
		if srcErr != nil {
			return ResumeCaptureResult{}, "", false, srcErr
		}
		resolvedAudio, hasAudio, resErr := resolveAuthoritativeContinuationAudioTx(ctx, q, lockedCapture, input.OwnerActorID, effectiveContID, effectiveAudio)
		if resErr != nil {
			return ResumeCaptureResult{}, "", false, resErr
		}
		if _, _, freezeErr := freezeBaseDurationForResumeTx(ctx, q, &lockedCapture); freezeErr != nil {
			return ResumeCaptureResult{}, "", false, freezeErr
		}
		durationMS, storedUtterances := normalizeContinuationUtterances(existing.ID, int(existing.SegmentIndex), existing.TimelineOffsetMs, max(int64(0), resolvedAudio.DurationMS), input.TranscriptSegments)
		transcriptJSON, err := json.Marshal(nonNilStoredSegments(storedUtterances))
		if err != nil {
			return ResumeCaptureResult{}, "", false, err
		}
		completed, compErr := q.CompleteMeetingCaptureSegment(ctx, store.CompleteMeetingCaptureSegmentParams{
			ID: existing.ID, TenantID: input.TenantID, MeetingCaptureSessionID: lockedCapture.ID,
			ContinuationCaptureSessionID: optionalText(effectiveContID), DurationMs: durationMS,
			AudioObjectKey: optionalText(resolvedAudio.ObjectKey), AudioDocumentID: optionalText(resolvedAudio.DocumentID),
			AudioDocumentVersionID: optionalText(resolvedAudio.DocumentVersionID), AudioFilename: optionalText(resolvedAudio.Filename),
			AudioMediaType: optionalText(resolvedAudio.MediaType), AudioSizeBytes: positiveInt8(resolvedAudio.SizeBytes),
			AudioSha256: optionalText(strings.ToLower(strings.TrimSpace(resolvedAudio.SHA256))), TranscriptSegments: transcriptJSON,
		})
		if errors.Is(compErr, pgx.ErrNoRows) {
			return ResumeCaptureResult{}, "", false, ErrMeetingNotEligible
		}
		if compErr != nil {
			return ResumeCaptureResult{}, "", false, classifySegmentInsertErr(compErr)
		}
		if err := verifyContinuationExclusiveOwnershipTx(ctx, q, lockedCapture.ID, resolvedAudio.ObjectKey, hasAudio); err != nil {
			return ResumeCaptureResult{}, "", false, err
		}
		mergedCount, mergeErr := s.mergeContinuationTranscriptTx(ctx, q, lockedCapture, completed, storedUtterances)
		if mergeErr != nil {
			return ResumeCaptureResult{}, "", false, mergeErr
		}
		res, willTrigger, buildErr := s.buildResumeCaptureResultTx(ctx, q, input.TenantID, input.OwnerActorID, lockedCapture, completed, storedUtterances, resolvedAudio, hasAudio, mergedCount, true)
		return res, completed.ID, willTrigger, buildErr
	})
}

func (s *Service) runResumeCaptureIdempotent(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	idemKey idempotency.Key,
	reqHash []byte,
	logPrefix string,
	txBody func(tx pgx.Tx, q *store.Queries, lockedCapture store.AuthorizeMeetingLifecycleCaptureRow) (ResumeCaptureResult, string, bool, error),
) (ResumeCaptureResult, error) {
	acq, acqErr := s.acquireOrWaitIdempotency(ctx, idemKey, reqHash)
	if acqErr != nil {
		return ResumeCaptureResult{}, acqErr
	}
	if acq.Replayed {
		var cached ResumeCaptureResult
		if unmarshalErr := json.Unmarshal(acq.Body, &cached); unmarshalErr != nil {
			return ResumeCaptureResult{}, fmt.Errorf("decode cached %s response: %w", logPrefix, unmarshalErr)
		}
		if cached.CaptureSegments == nil {
			cached.CaptureSegments = []CaptureSegmentSummary{}
		}
		return cached, nil
	}

	committedDB := false
	defer func() {
		if acq.Reserved && !committedDB {
			s.releaseIdempotencyReservationDetached(ctx, idemKey, acq.OwnerToken)
		}
	}()

	var result ResumeCaptureResult
	var willTriggerSummary bool
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if lockErr := idempotency.Lock(ctx, tx, idemKey); lockErr != nil {
			return lockErr
		}
		q := s.queries.WithTx(tx)
		if _, lockCapErr := tx.Exec(ctx, "SELECT id FROM public.capture_sessions WHERE id=$1 FOR UPDATE", captureID); lockCapErr != nil {
			return lockCapErr
		}
		lockedCapture, authErr := q.AuthorizeMeetingLifecycleCapture(ctx, store.AuthorizeMeetingLifecycleCaptureParams{
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CaptureSessionID: captureID,
		})
		if errors.Is(authErr, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if authErr != nil {
			return authErr
		}
		res, resourceID, willTrigger, bodyErr := txBody(tx, q, lockedCapture)
		if bodyErr != nil {
			return bodyErr
		}
		result = res
		willTriggerSummary = willTrigger
		encoded, encErr := json.Marshal(result)
		if encErr != nil {
			return encErr
		}
		if acq.Reserved && acq.OwnerToken != "" {
			changed, compErr := q.CompleteOwnedPreBriefCommandReplay(ctx, store.CompleteOwnedPreBriefCommandReplayParams{
				BriefID:        resourceID,
				ResponseStatus: http.StatusOK,
				ResponseBody:   encoded,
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
			ResourceID: resourceID,
			Status:     http.StatusOK,
			Body:       encoded,
		})
	})
	if err != nil {
		return ResumeCaptureResult{}, err
	}
	committedDB = true

	if willTriggerSummary {
		result.SummaryRefreshTriggered = s.maybeTriggerAutoSummaryRefresh(ctx, tenantID, ownerActorID, captureID)
		if result.SummaryRefreshTriggered {
			if encoded, encErr := json.Marshal(result); encErr == nil {
				if updErr := s.updateCompletedIdempotencyBodyDetached(ctx, idemKey, encoded); updErr != nil && s.logger != nil {
					s.logger.Warn(logPrefix+".update_replay_summary_flag_failed", "capture_session_id", captureID, "error", updErr)
				}
			}
		}
	}
	return result, nil
}

// resolveEffectiveCompletionSource combines step-1 bound segment source columns
// with step-2 incoming fields, forbidding cross-source mixing while ensuring any
// previously bound source is explicitly re-validated against the current requester.
func resolveEffectiveCompletionSource(
	existing store.MeetingCaptureSegment,
	inContID string,
	inAudio ContinuationAudioMetadata,
) (string, ContinuationAudioMetadata, error) {
	existContID := strings.TrimSpace(existing.ContinuationCaptureSessionID.String)
	existVerID := strings.TrimSpace(existing.AudioDocumentVersionID.String)
	existDocID := strings.TrimSpace(existing.AudioDocumentID.String)
	existObjKey := strings.TrimSpace(existing.AudioObjectKey.String)

	contID := strings.TrimSpace(inContID)
	verID := strings.TrimSpace(inAudio.DocumentVersionID)
	docID := strings.TrimSpace(inAudio.DocumentID)
	objKey := strings.TrimSpace(inAudio.ObjectKey)

	if existContID != "" {
		if contID != "" && contID != existContID {
			return "", ContinuationAudioMetadata{}, fmt.Errorf("%w: cannot switch continuation_capture_session_id on an active segment", ErrInvalidInput)
		}
		if verID != "" && existVerID != "" && verID != existVerID {
			return "", ContinuationAudioMetadata{}, fmt.Errorf("%w: cannot mix a different audio_document_version_id with a bound continuation capture", ErrInvalidInput)
		}
		if docID != "" && existDocID != "" && docID != existDocID {
			return "", ContinuationAudioMetadata{}, fmt.Errorf("%w: cannot mix a different audio_document_id with a bound continuation capture", ErrInvalidInput)
		}
		if objKey != "" && existObjKey != "" && objKey != existObjKey {
			return "", ContinuationAudioMetadata{}, fmt.Errorf("%w: cannot mix a different audio_object_key with a bound continuation capture", ErrInvalidInput)
		}
		effAudio := inAudio
		if effAudio.DurationMS == 0 && existing.DurationMs > 0 {
			effAudio.DurationMS = existing.DurationMs
		}
		return existContID, effAudio, nil
	}

	if existVerID != "" {
		if contID != "" {
			return "", ContinuationAudioMetadata{}, fmt.Errorf("%w: cannot bind continuation_capture_session_id on a segment already bound to audio_document_version_id", ErrInvalidInput)
		}
		if verID != "" && verID != existVerID {
			return "", ContinuationAudioMetadata{}, fmt.Errorf("%w: cannot replace previously bound audio_document_version_id", ErrInvalidInput)
		}
		if docID != "" && existDocID != "" && docID != existDocID {
			return "", ContinuationAudioMetadata{}, fmt.Errorf("%w: audio_document_id conflicts with previously bound audio_document_version_id", ErrInvalidInput)
		}
		if objKey != "" && existObjKey != "" && objKey != existObjKey {
			return "", ContinuationAudioMetadata{}, fmt.Errorf("%w: audio_object_key conflicts with previously bound audio_document_version_id", ErrInvalidInput)
		}
		effAudio := inAudio
		effAudio.DocumentVersionID = existVerID
		if strings.TrimSpace(effAudio.DocumentID) == "" {
			effAudio.DocumentID = existDocID
		}
		if strings.TrimSpace(effAudio.ObjectKey) == "" {
			effAudio.ObjectKey = existObjKey
		}
		if effAudio.DurationMS == 0 && existing.DurationMs > 0 {
			effAudio.DurationMS = existing.DurationMs
		}
		return "", effAudio, nil
	}

	if existObjKey != "" || existDocID != "" {
		// Unverified bare audio fields stored on the segment must never be
		// silently preserved via completion; force fail-closed resolution.
		effAudio := inAudio
		if strings.TrimSpace(effAudio.ObjectKey) == "" {
			effAudio.ObjectKey = existObjKey
		}
		if strings.TrimSpace(effAudio.DocumentID) == "" {
			effAudio.DocumentID = existDocID
		}
		return contID, effAudio, nil
	}

	return contID, inAudio, nil
}

func freezeBaseDurationForResumeTx(
	ctx context.Context,
	q *store.Queries,
	lockedCapture *store.AuthorizeMeetingLifecycleCaptureRow,
) (int64, []store.MeetingCaptureSegment, error) {
	priorSegments, err := q.ListMeetingCaptureSegments(ctx, store.ListMeetingCaptureSegmentsParams{
		TenantID:                lockedCapture.TenantID,
		MeetingCaptureSessionID: lockedCapture.ID,
	})
	if err != nil {
		return 0, nil, fmt.Errorf("list continuation segments: %w", err)
	}
	baseOutputs, err := q.ListCaptureMediaOutputsForMeeting(ctx, lockedCapture.ID)
	if err != nil {
		return 0, nil, fmt.Errorf("list base capture media outputs: %w", err)
	}
	baseDurationMS := computeBaseSegmentDurationFromRows(*lockedCapture, baseOutputs, priorSegments)
	if err := q.FreezeCaptureBaseTimelineDuration(ctx, store.FreezeCaptureBaseTimelineDurationParams{
		CaptureSessionID: lockedCapture.ID,
		TenantID:         lockedCapture.TenantID,
		BaseDurationMs:   baseDurationMS,
	}); err != nil {
		return 0, nil, fmt.Errorf("freeze base timeline duration: %w", err)
	}
	if !lockedCapture.BaseTimelineDurationMs.Valid {
		lockedCapture.BaseTimelineDurationMs = pgtype.Int8{Int64: baseDurationMS, Valid: true}
	}
	return baseDurationMS, priorSegments, nil
}

func verifyContinuationExclusiveOwnershipTx(
	ctx context.Context,
	q *store.Queries,
	captureID, objectKey string,
	hasAudio bool,
) error {
	if !hasAudio {
		return nil
	}
	extRefs, refErr := q.CheckAudioObjectExternalReferenceCount(ctx, store.CheckAudioObjectExternalReferenceCountParams{
		CaptureSessionID: captureID,
		ObjectKey:        objectKey,
	})
	if refErr != nil {
		return fmt.Errorf("verify continuation audio exclusive ownership: %w", refErr)
	}
	if extRefs > 0 {
		return fmt.Errorf("%w: audio object is referenced by another document or capture", ErrInvalidInput)
	}
	return nil
}

func (s *Service) buildResumeCaptureResultTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, ownerActorID string,
	lockedCapture store.AuthorizeMeetingLifecycleCaptureRow,
	row store.MeetingCaptureSegment,
	storedUtterances []StoredSegment,
	resolvedAudio ContinuationAudioMetadata,
	hasAudio bool,
	mergedCount int,
	complete bool,
) (ResumeCaptureResult, bool, error) {
	allSegments, listErr := s.listCaptureSegmentsSummaryTx(ctx, q, ownerActorID, lockedCapture)
	if listErr != nil {
		return ResumeCaptureResult{}, false, listErr
	}
	timelineEnd := row.TimelineOffsetMs + row.DurationMs
	for _, seg := range allSegments {
		if end := seg.TimelineOffsetMS + seg.DurationMS; end > timelineEnd {
			timelineEnd = end
		}
	}
	resStatus := continuationAudioNone
	if hasAudio {
		resStatus = continuationAudioRetained
	}
	segSummary := captureSegmentSummaryFromRow(row, len(storedUtterances), RetainedAudioSegmentRef{
		ObjectKey:         resolvedAudio.ObjectKey,
		DocumentID:        resolvedAudio.DocumentID,
		DocumentVersionID: resolvedAudio.DocumentVersionID,
		Filename:          resolvedAudio.Filename,
		MediaType:         resolvedAudio.MediaType,
	}, resStatus)
	for _, seg := range allSegments {
		if seg.SegmentID == row.ID {
			segSummary = seg
			break
		}
	}
	result := ResumeCaptureResult{
		MeetingID:                 lockedCapture.ID,
		Segment:                   segSummary,
		TotalSegmentCount:         len(allSegments),
		MergedTranscriptSegments:  mergedCount,
		MeetingTimelineDurationMS: timelineEnd,
		CaptureSegments:           allSegments,
	}
	willTrigger := false
	if complete && s.triggerSummaryRefresh != nil {
		prefs, prefErr := s.readPreferencesTx(ctx, q, tenantID, ownerActorID)
		if prefErr != nil {
			return ResumeCaptureResult{}, false, prefErr
		}
		willTrigger = prefs.AutoSummarizeMeetings
	}
	return result, willTrigger, nil
}

func verifyClaimedContinuationAudio(
	sourceLabel string,
	claimedObjKey, claimedDocID, claimedVerID, claimedSHA string,
	resolvedObjKey, resolvedDocID, resolvedVerID, resolvedSHA, resolvedMediaType string,
) error {
	if !validAudioObjectKey(resolvedObjKey) || !isAudioMediaType(resolvedMediaType) {
		return fmt.Errorf("%w: %s does not hold valid raw audio", ErrInvalidInput, sourceLabel)
	}
	if claimedObjKey != "" && claimedObjKey != resolvedObjKey {
		return fmt.Errorf("%w: audio_object_key does not match %s", ErrInvalidInput, sourceLabel)
	}
	if claimedDocID != "" && resolvedDocID != "" && claimedDocID != resolvedDocID {
		return fmt.Errorf("%w: audio_document_id does not match %s", ErrInvalidInput, sourceLabel)
	}
	if claimedVerID != "" && resolvedVerID != "" && claimedVerID != resolvedVerID {
		return fmt.Errorf("%w: audio_document_version_id does not match %s", ErrInvalidInput, sourceLabel)
	}
	if claimedSHA != "" && resolvedSHA != "" && claimedSHA != strings.ToLower(resolvedSHA) {
		return fmt.Errorf("%w: audio_sha256 does not match %s", ErrInvalidInput, sourceLabel)
	}
	return nil
}

// resolveAuthoritativeContinuationAudioTx derives continuation audio metadata
// strictly from server-owned, authorized capture_sessions or audio/*
// document_versions rows. Unauthorized sources fail closed with ErrForbidden.
func resolveAuthoritativeContinuationAudioTx(
	ctx context.Context,
	q *store.Queries,
	meeting store.AuthorizeMeetingLifecycleCaptureRow,
	ownerActorID string,
	continuationCaptureID string,
	claimed ContinuationAudioMetadata,
) (ContinuationAudioMetadata, bool, error) {
	contID := strings.TrimSpace(continuationCaptureID)
	claimedObjKey := strings.TrimSpace(claimed.ObjectKey)
	claimedDocID := strings.TrimSpace(claimed.DocumentID)
	claimedVerID := strings.TrimSpace(claimed.DocumentVersionID)
	claimedSHA := strings.ToLower(strings.TrimSpace(claimed.SHA256))
	claimedMediaType := strings.ToLower(strings.TrimSpace(claimed.MediaType))

	if contID == "" && claimedObjKey == "" && claimedDocID == "" && claimedVerID == "" {
		return ContinuationAudioMetadata{DurationMS: max(int64(0), claimed.DurationMS)}, false, nil
	}
	if claimedMediaType != "" && !isAudioMediaType(claimedMediaType) {
		return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: continuation audio_media_type must be audio/*", ErrInvalidInput)
	}
	if contID != "" {
		resolved, err := q.ResolveAuthorizedContinuationCaptureAudio(ctx, store.ResolveAuthorizedContinuationCaptureAudioParams{
			ContinuationCaptureSessionID: contID, TenantID: meeting.TenantID, RoomID: meeting.RoomID,
			MeetingCaptureSessionID: meeting.ID, OwnerActorID: ownerActorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: continuation_capture_session_id has no authorized retained audio", ErrForbidden)
		}
		if err != nil {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("resolve continuation capture audio: %w", err)
		}
		if err := verifyClaimedContinuationAudio("continuation capture", claimedObjKey, claimedDocID, claimedVerID, claimedSHA,
			resolved.AudioObjectKey, resolved.AudioDocumentID, resolved.AudioDocumentVersionID, resolved.AudioSha256, resolved.AudioMediaType); err != nil {
			return ContinuationAudioMetadata{}, false, err
		}
		durMS := resolved.DurationMs
		if durMS <= 0 {
			durMS = max(int64(0), claimed.DurationMS)
		}
		return ContinuationAudioMetadata{
			ObjectKey: resolved.AudioObjectKey, DocumentID: resolved.AudioDocumentID, DocumentVersionID: resolved.AudioDocumentVersionID,
			Filename: resolved.AudioFilename, MediaType: resolved.AudioMediaType, SizeBytes: resolved.AudioSizeBytes,
			SHA256: strings.ToLower(resolved.AudioSha256), DurationMS: durMS,
		}, true, nil
	}
	if claimedVerID != "" {
		resolved, err := q.ResolveAuthorizedAudioDocumentVersion(ctx, store.ResolveAuthorizedAudioDocumentVersionParams{
			DocumentVersionID: claimedVerID, TenantID: meeting.TenantID, OwnerActorID: ownerActorID,
			RoomID: meeting.RoomID, MeetingCaptureSessionID: meeting.ID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: audio_document_version_id is not an authorized capture-bound audio version", ErrForbidden)
		}
		if err != nil {
			return ContinuationAudioMetadata{}, false, fmt.Errorf("resolve continuation audio document version: %w", err)
		}
		if err := verifyClaimedContinuationAudio("audio_document_version_id", claimedObjKey, claimedDocID, "", claimedSHA,
			resolved.AudioObjectKey, resolved.AudioDocumentID, resolved.AudioDocumentVersionID, resolved.AudioSha256, resolved.AudioMediaType); err != nil {
			return ContinuationAudioMetadata{}, false, err
		}
		return ContinuationAudioMetadata{
			ObjectKey: resolved.AudioObjectKey, DocumentID: resolved.AudioDocumentID, DocumentVersionID: resolved.AudioDocumentVersionID,
			Filename: resolved.AudioFilename, MediaType: resolved.AudioMediaType, SizeBytes: resolved.AudioSizeBytes,
			SHA256: strings.ToLower(resolved.AudioSha256), DurationMS: max(int64(0), claimed.DurationMS),
		}, true, nil
	}
	return ContinuationAudioMetadata{}, false, fmt.Errorf("%w: continuation audio requires an authorized continuation_capture_session_id or audio_document_version_id", ErrInvalidInput)
}

func ensureOriginalTranscriptReady(capture store.AuthorizeMeetingLifecycleCaptureRow) error {
	if !capture.TranscriptDocumentID.Valid || !capture.TranscriptDocumentVersionID.Valid {
		return ErrMeetingCaptureInProgress
	}
	if capture.TranscriptRecoveryStatus.Valid &&
		(capture.TranscriptRecoveryStatus.String == "pending" || capture.TranscriptRecoveryStatus.String == "running") {
		return ErrMeetingCaptureInProgress
	}
	return nil
}

func ensureCaptureResumable(ctx context.Context, q *store.Queries, capture store.AuthorizeMeetingLifecycleCaptureRow) error {
	if capture.IsHidden || capture.HiddenAt.Valid {
		return ErrMeetingArchived
	}
	if capture.AudioDeletedAt.Valid {
		return ErrAudioNotRetained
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
	active, err := q.HasActiveMeetingCaptureSegment(ctx, capture.ID)
	if err != nil {
		return fmt.Errorf("check active continuation segment: %w", err)
	}
	if active {
		return ErrMeetingCaptureInProgress
	}
	return nil
}

func computeBaseSegmentDurationFromRows(
	capture store.AuthorizeMeetingLifecycleCaptureRow,
	outputs []store.CaptureMediaOutput,
	continuations []store.MeetingCaptureSegment,
) int64 {
	if capture.BaseTimelineDurationMs.Valid && capture.BaseTimelineDurationMs.Int64 > 0 {
		return capture.BaseTimelineDurationMs.Int64
	}
	var outputDur int64
	for _, out := range outputs {
		if out.DurationMs > outputDur {
			outputDur = out.DurationMs
		}
	}
	if outputDur > 0 {
		return outputDur
	}
	if len(continuations) > 0 {
		minOffset := continuations[0].TimelineOffsetMs
		for _, seg := range continuations[1:] {
			if seg.TimelineOffsetMs < minOffset {
				minOffset = seg.TimelineOffsetMs
			}
		}
		if minOffset > 0 {
			return minOffset
		}
	}
	baseOffset := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffset = capture.TranscriptStartOffsetMs.Int64
	}
	if capture.TranscriptEndOffsetMs.Valid && capture.TranscriptEndOffsetMs.Int64 > baseOffset {
		return capture.TranscriptEndOffsetMs.Int64 - baseOffset
	}
	return 0
}

func computeMeetingTimelineEndFromRows(baseDurationMS int64, segments []store.MeetingCaptureSegment) int64 {
	endMS := max(int64(0), baseDurationMS)
	for _, seg := range segments {
		if seg.Status == "failed" {
			continue
		}
		if segEnd := seg.TimelineOffsetMs + seg.DurationMs; segEnd > endMS {
			endMS = segEnd
		}
	}
	return endMS
}

func (s *Service) mergeContinuationTranscriptTx(
	ctx context.Context,
	q *store.Queries,
	capture store.AuthorizeMeetingLifecycleCaptureRow,
	segment store.MeetingCaptureSegment,
	utterances []StoredSegment,
) (int, error) {
	baseOffset := capture.RequestedTranscriptStartOffsetMs
	if capture.TranscriptStartOffsetMs.Valid {
		baseOffset = capture.TranscriptStartOffsetMs.Int64
	}
	maxAbsoluteEnd := baseOffset + segment.TimelineOffsetMs + segment.DurationMs

	var baseEpoch int32
	if capture.VoiceSessionID.Valid {
		maxEp, epErr := q.GetVoiceSessionMaxMediaEpoch(ctx, capture.VoiceSessionID.String)
		if epErr != nil {
			return 0, fmt.Errorf("read voice session max media_epoch: %w", epErr)
		}
		baseEpoch = maxEp + 1
	}
	windowEpochOffset := make(map[[2]int64]int32, len(utterances))

	insertedCount := 0
	for i, utt := range utterances {
		absStart := baseOffset + utt.StartOffsetMS
		absEnd := baseOffset + utt.EndOffsetMS
		if absEnd <= absStart {
			absEnd = absStart + 1
		}
		if absEnd > maxAbsoluteEnd {
			maxAbsoluteEnd = absEnd
		}
		var speakerParam pgtype.Text
		if canonicalASRSpeakerPattern.MatchString(utt.SpeakerID) {
			speakerParam = pgtype.Text{String: utt.SpeakerID, Valid: true}
		}
		if capture.VoiceSessionID.Valid {
			winKey := [2]int64{absStart, absEnd}
			epoch := baseEpoch + windowEpochOffset[winKey]
			windowEpochOffset[winKey]++
			if _, insErr := q.InsertMergedVoiceTranscriptSegment(ctx, store.InsertMergedVoiceTranscriptSegmentParams{
				ID:               utt.ID,
				EventID:          fmt.Sprintf("ev_%s_%d", segment.ID, i),
				VoiceSessionID:   capture.VoiceSessionID.String,
				CaptureSessionID: capture.ID,
				CaptureSegmentID: segment.ID,
				MediaEpoch:       epoch,
				StartOffsetMs:    absStart,
				EndOffsetMs:      absEnd,
				Text:             utt.Text,
				NormalizedText:   strings.ToLower(strings.TrimSpace(utt.Text)),
				SpeakerID:        speakerParam,
			}); insErr != nil {
				return 0, fmt.Errorf("insert merged voice transcript segment: %w", insErr)
			}
			insertedCount++
		}
	}
	if err := q.AdvanceCaptureTranscriptEndOffset(ctx, store.AdvanceCaptureTranscriptEndOffsetParams{
		CaptureSessionID: capture.ID,
		TenantID:         capture.TenantID,
		MinEndOffsetMs:   maxAbsoluteEnd,
	}); err != nil {
		return 0, fmt.Errorf("advance capture transcript end offset: %w", err)
	}
	return insertedCount, nil
}

func validateContinuationPayload(
	continuationCaptureID string,
	audio ContinuationAudioMetadata,
	utterances []ContinuationTranscriptUtterance,
) error {
	if cid := strings.TrimSpace(continuationCaptureID); cid != "" && !openAPIIDPattern.MatchString(cid) {
		return fmt.Errorf("%w: invalid continuation_capture_session_id", ErrInvalidInput)
	}
	if audio.DurationMS < 0 || audio.SizeBytes < 0 {
		return fmt.Errorf("%w: audio duration_ms and size_bytes must be >= 0", ErrInvalidInput)
	}
	if objKey := strings.TrimSpace(audio.ObjectKey); objKey != "" && !validAudioObjectKey(objKey) {
		return fmt.Errorf("%w: invalid audio_object_key", ErrInvalidInput)
	}
	if sha := strings.TrimSpace(strings.ToLower(audio.SHA256)); sha != "" && !sha256HexPattern.MatchString(sha) {
		return fmt.Errorf("%w: invalid audio_sha256", ErrInvalidInput)
	}
	if docID := strings.TrimSpace(audio.DocumentID); docID != "" && !openAPIIDPattern.MatchString(docID) {
		return fmt.Errorf("%w: invalid audio_document_id", ErrInvalidInput)
	}
	if verID := strings.TrimSpace(audio.DocumentVersionID); verID != "" && !openAPIIDPattern.MatchString(verID) {
		return fmt.Errorf("%w: invalid audio_document_version_id", ErrInvalidInput)
	}
	if len(utterances) > MaxContinuationTranscriptSegments {
		return fmt.Errorf("%w: transcript_segments exceeds limit of %d", ErrInvalidInput, MaxContinuationTranscriptSegments)
	}
	for _, u := range utterances {
		if u.StartOffsetMS < 0 || u.EndOffsetMS <= u.StartOffsetMS {
			return fmt.Errorf("%w: transcript utterance requires 0 <= start_offset_ms < end_offset_ms", ErrInvalidInput)
		}
		text := strings.TrimSpace(u.Text)
		if text == "" || utf8.RuneCountInString(text) > MaxSegmentTextRunes {
			return fmt.Errorf("%w: transcript utterance text must be 1..%d runes", ErrInvalidInput, MaxSegmentTextRunes)
		}
		if spk := strings.TrimSpace(u.SpeakerID); spk != "" && !speakerIDPattern.MatchString(spk) {
			return fmt.Errorf("%w: invalid utterance speaker_id %q", ErrInvalidInput, spk)
		}
	}
	return nil
}

func normalizeContinuationUtterances(
	segID string,
	segmentIndex int,
	timelineOffsetMS, declaredDurationMS int64,
	utterances []ContinuationTranscriptUtterance,
) (int64, []StoredSegment) {
	sorted := slices.Clone(utterances)
	slices.SortStableFunc(sorted, func(a, b ContinuationTranscriptUtterance) int {
		if a.StartOffsetMS != b.StartOffsetMS {
			return cmpInt64(a.StartOffsetMS, b.StartOffsetMS)
		}
		return cmpInt64(a.EndOffsetMS, b.EndOffsetMS)
	})
	durationMS := declaredDurationMS
	out := make([]StoredSegment, 0, len(sorted))
	for i, u := range sorted {
		durationMS = max(durationMS, u.EndOffsetMS)
		id := fmt.Sprintf("vseg_%s_%d", segID, i)
		out = append(out, StoredSegment{
			ID: id, SourceSegmentIDs: []string{id},
			StartOffsetMS: timelineOffsetMS + u.StartOffsetMS, EndOffsetMS: timelineOffsetMS + u.EndOffsetMS,
			SpeakerID: strings.TrimSpace(u.SpeakerID), Text: strings.TrimSpace(u.Text),
			CaptureSegmentID: segID, CaptureSegmentIndex: segmentIndex,
		})
	}
	return durationMS, out
}

func cmpInt64(a, b int64) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func (s *Service) maybeTriggerAutoSummaryRefresh(ctx context.Context, tenantID, ownerActorID, captureID string) bool {
	if s.triggerSummaryRefresh == nil {
		return false
	}
	autoSummarize, err := s.ShouldAutoSummarize(ctx, tenantID, ownerActorID)
	if err != nil || !autoSummarize {
		return false
	}
	if _, trigErr := s.triggerSummaryRefresh(ctx, tenantID, ownerActorID, captureID); trigErr != nil {
		if s.logger != nil {
			s.logger.Warn("meeting_workspace.auto_summary_refresh_failed", "capture_session_id", captureID, "error", trigErr)
		}
		return false
	}
	return true
}
