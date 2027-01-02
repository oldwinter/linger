package meetingworkspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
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

const (
	// DefaultActiveCaptureSegmentTTL bounds how long an uncompleted
	// continuation segment ('recording' or 'finalizing') may hold an active
	// capture lock before being reclaimed as abandoned.
	DefaultActiveCaptureSegmentTTL = 4 * time.Hour

	// MaxContinuationSegmentDurationMS caps one resumed continuation segment's
	// declared duration and utterance offsets (24 hours).
	MaxContinuationSegmentDurationMS int64 = 24 * 60 * 60 * 1000

	// MaxMeetingTimelineDurationMS caps cumulative meeting timeline duration
	// across all segments (30 days), safely preventing int64 and SQL SUM overflow.
	MaxMeetingTimelineDurationMS int64 = 30 * 24 * 60 * 60 * 1000

	maxLinkedAudioSyncAttempts = 5
	linkedAudioSyncRetryStep   = 15 * time.Millisecond
)

func continuationGraphLockKey(tenantID string) string {
	return "meeting_continuation_graph:" + tenantID
}

func isPGRetryableLockErr(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && (pgErr.Code == "40P01" || pgErr.Code == "40001")
}

func ensureContinuationAcyclicTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, sourceCaptureID, targetCaptureID string,
) error {
	target := strings.TrimSpace(targetCaptureID)
	if target == "" {
		return nil
	}
	if target == sourceCaptureID {
		return fmt.Errorf("%w: continuation_capture_session_id cannot reference the same meeting", ErrInvalidInput)
	}
	createsCycle, err := q.CheckContinuationCaptureCreatesCycle(ctx, store.CheckContinuationCaptureCreatesCycleParams{
		SourceCaptureSessionID: sourceCaptureID,
		TargetCaptureSessionID: target,
		TenantID:               tenantID,
	})
	if err != nil {
		return fmt.Errorf("check continuation capture graph acyclicity: %w", err)
	}
	if createsCycle {
		return fmt.Errorf("%w: continuation_capture_session_id would create a continuation cycle", ErrInvalidInput)
	}
	return nil
}

type audioRetentionSegmentSnapshot struct {
	Status                       string
	SegmentIndex                 int32
	OwnerActorID                 string
	ContinuationCaptureSessionID string
	ContinuationValid            bool
	AudioObjectKey               string
	AudioObjectKeyValid          bool
	AudioDocumentID              string
	AudioDocumentIDValid         bool
	AudioDocumentVersionID       string
	AudioDocumentVersionIDValid  bool
	DurationMS                   int64
	TimelineOffsetMS             int64
	EndedAt                      time.Time
	EndedAtValid                 bool
}

func snapshotAudioRetentionSegments(segs []store.MeetingCaptureSegment) map[string]audioRetentionSegmentSnapshot {
	out := make(map[string]audioRetentionSegmentSnapshot, len(segs))
	for _, seg := range segs {
		out[seg.ID] = audioRetentionSegmentSnapshot{
			Status:                       seg.Status,
			SegmentIndex:                 seg.SegmentIndex,
			OwnerActorID:                 seg.OwnerActorID,
			ContinuationCaptureSessionID: seg.ContinuationCaptureSessionID.String,
			ContinuationValid:            seg.ContinuationCaptureSessionID.Valid,
			AudioObjectKey:               seg.AudioObjectKey.String,
			AudioObjectKeyValid:          seg.AudioObjectKey.Valid,
			AudioDocumentID:              seg.AudioDocumentID.String,
			AudioDocumentIDValid:         seg.AudioDocumentID.Valid,
			AudioDocumentVersionID:       seg.AudioDocumentVersionID.String,
			AudioDocumentVersionIDValid:  seg.AudioDocumentVersionID.Valid,
			DurationMS:                   seg.DurationMs,
			TimelineOffsetMS:             seg.TimelineOffsetMs,
			EndedAt:                      seg.EndedAt.Time.UTC(),
			EndedAtValid:                 seg.EndedAt.Valid,
		}
	}
	return out
}

func segmentMatchesAudioRetentionSnapshot(seg store.MeetingCaptureSegment, snap audioRetentionSegmentSnapshot) bool {
	if seg.Status != snap.Status ||
		seg.SegmentIndex != snap.SegmentIndex ||
		seg.OwnerActorID != snap.OwnerActorID ||
		seg.DurationMs != snap.DurationMS ||
		seg.TimelineOffsetMs != snap.TimelineOffsetMS ||
		seg.ContinuationCaptureSessionID.Valid != snap.ContinuationValid ||
		seg.ContinuationCaptureSessionID.String != snap.ContinuationCaptureSessionID ||
		seg.AudioObjectKey.Valid != snap.AudioObjectKeyValid ||
		seg.AudioObjectKey.String != snap.AudioObjectKey ||
		seg.AudioDocumentID.Valid != snap.AudioDocumentIDValid ||
		seg.AudioDocumentID.String != snap.AudioDocumentID ||
		seg.AudioDocumentVersionID.Valid != snap.AudioDocumentVersionIDValid ||
		seg.AudioDocumentVersionID.String != snap.AudioDocumentVersionID ||
		seg.EndedAt.Valid != snap.EndedAtValid {
		return false
	}
	if snap.EndedAtValid && !seg.EndedAt.Time.UTC().Equal(snap.EndedAt) {
		return false
	}
	return true
}

func (s *Service) syncLinkedContinuationSegmentsAudioDeletedDetached(
	parent context.Context,
	tenantID, captureID string,
	now time.Time,
) error {
	if parent == nil {
		parent = context.Background()
	}
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(parent), audioRetentionDetachedPersistTimeout)
	defer cancel()

	ts := pgtype.Timestamptz{Time: now.UTC(), Valid: true}
	var lastErr error
	for attempt := range maxLinkedAudioSyncAttempts {
		lastErr = pgx.BeginFunc(persistCtx, s.pool, func(tx pgx.Tx) error {
			return s.queries.WithTx(tx).MarkLinkedContinuationSegmentsAudioDeleted(persistCtx, store.MarkLinkedContinuationSegmentsAudioDeletedParams{
				TenantID:                     tenantID,
				DeletedAt:                    ts,
				ContinuationCaptureSessionID: captureID,
			})
		})
		if lastErr == nil || !isPGRetryableLockErr(lastErr) {
			return lastErr
		}
		timer := time.NewTimer(time.Duration(attempt+1) * linkedAudioSyncRetryStep)
		select {
		case <-persistCtx.Done():
			timer.Stop()
			return persistCtx.Err()
		case <-timer.C:
		}
	}
	return lastErr
}

func checkedAddInt64(a, b int64) (int64, bool) {
	if b > 0 && a > math.MaxInt64-b {
		return 0, false
	}
	if b < 0 && a < math.MinInt64-b {
		return 0, false
	}
	return a + b, true
}

func saturatingAddInt64(a, b int64) int64 {
	if sum, ok := checkedAddInt64(a, b); ok {
		return sum
	}
	if b < 0 {
		return math.MinInt64
	}
	return math.MaxInt64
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

// lockCaptureSessionsAscendingTx acquires FOR UPDATE row locks on distinct
// capture_sessions IDs in strict ascending lexical order so concurrent
// ResumeMeetingCapture, CompleteResumedCaptureSegment, and SweepAudioRetention
// transactions serialize without AB/BA deadlocks.
func lockCaptureSessionsAscendingTx(ctx context.Context, tx pgx.Tx, rawIDs ...string) ([]string, error) {
	ids := make([]string, 0, len(rawIDs))
	for _, raw := range rawIDs {
		id := strings.TrimSpace(raw)
		if id == "" || slices.Contains(ids, id) {
			continue
		}
		ids = append(ids, id)
	}
	slices.Sort(ids)
	for _, id := range ids {
		if _, err := tx.Exec(ctx, "SELECT id FROM public.capture_sessions WHERE id=$1 FOR UPDATE", id); err != nil {
			return nil, err
		}
	}
	return ids, nil
}

func isActiveSegmentExpired(seg store.MeetingCaptureSegment, now time.Time) bool {
	if seg.Status != "recording" && seg.Status != "finalizing" {
		return false
	}
	staleBefore := now.UTC().Add(-DefaultActiveCaptureSegmentTTL)
	refTime := seg.UpdatedAt.Time.UTC()
	if !seg.UpdatedAt.Valid {
		if !seg.StartedAt.Valid {
			return false
		}
		refTime = seg.StartedAt.Time.UTC()
	}
	return !refTime.After(staleBefore)
}

func hasReclaimableActiveSegment(
	segs []store.MeetingCaptureSegment,
	creatorActorID string,
	now time.Time,
	evictNonCreator bool,
) bool {
	for _, seg := range segs {
		if seg.Status != "recording" && seg.Status != "finalizing" {
			continue
		}
		if isActiveSegmentExpired(seg, now) {
			return true
		}
		if evictNonCreator && seg.OwnerActorID != creatorActorID {
			return true
		}
	}
	return false
}

func reclaimBlockingActiveSegmentsTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, captureID, creatorActorID string,
	now time.Time,
	evictNonCreator bool,
) error {
	return q.ReclaimBlockingActiveMeetingCaptureSegments(ctx, store.ReclaimBlockingActiveMeetingCaptureSegmentsParams{
		TenantID:                tenantID,
		MeetingCaptureSessionID: captureID,
		StaleBefore:             pgtype.Timestamptz{Time: now.UTC().Add(-DefaultActiveCaptureSegmentTTL), Valid: true},
		EvictNonCreator:         evictNonCreator,
		MeetingCreatorActorID:   creatorActorID,
	})
}

func validateContinuationTimelineBudget(
	timelineOffsetMS, durationMS int64,
	priorSegments []store.MeetingCaptureSegment,
) error {
	if timelineOffsetMS < 0 || durationMS < 0 || durationMS > MaxContinuationSegmentDurationMS {
		return fmt.Errorf("%w: continuation duration_ms must be between 0 and %d", ErrInvalidInput, MaxContinuationSegmentDurationMS)
	}
	timelineEnd, ok := checkedAddInt64(timelineOffsetMS, durationMS)
	if !ok || timelineEnd > MaxMeetingTimelineDurationMS {
		return fmt.Errorf("%w: meeting timeline duration exceeds limit of %d ms", ErrInvalidInput, MaxMeetingTimelineDurationMS)
	}
	totalContinuationMS := durationMS
	for _, seg := range priorSegments {
		if seg.Status != "finalized" || seg.DurationMs <= 0 {
			continue
		}
		nextTotal, sumOK := checkedAddInt64(totalContinuationMS, seg.DurationMs)
		if !sumOK || nextTotal > MaxMeetingTimelineDurationMS {
			return fmt.Errorf("%w: cumulative continuation duration exceeds limit of %d ms", ErrInvalidInput, MaxMeetingTimelineDurationMS)
		}
		totalContinuationMS = nextTotal
	}
	return nil
}

func validateContinuationPayload(
	continuationCaptureID string,
	audio ContinuationAudioMetadata,
	utterances []ContinuationTranscriptUtterance,
) error {
	if cid := strings.TrimSpace(continuationCaptureID); cid != "" && !openAPIIDPattern.MatchString(cid) {
		return fmt.Errorf("%w: invalid continuation_capture_session_id", ErrInvalidInput)
	}
	if audio.DurationMS < 0 || audio.DurationMS > MaxContinuationSegmentDurationMS || audio.SizeBytes < 0 {
		return fmt.Errorf("%w: audio duration_ms must be 0..%d and size_bytes >= 0", ErrInvalidInput, MaxContinuationSegmentDurationMS)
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
		if u.StartOffsetMS < 0 || u.EndOffsetMS <= u.StartOffsetMS || u.EndOffsetMS > MaxContinuationSegmentDurationMS {
			return fmt.Errorf("%w: transcript utterance requires 0 <= start_offset_ms < end_offset_ms <= %d", ErrInvalidInput, MaxContinuationSegmentDurationMS)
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
) (int64, []StoredSegment, error) {
	if timelineOffsetMS < 0 || declaredDurationMS < 0 || declaredDurationMS > MaxContinuationSegmentDurationMS {
		return 0, nil, fmt.Errorf("%w: continuation duration_ms exceeds bounds", ErrInvalidInput)
	}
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
		if u.StartOffsetMS < 0 || u.EndOffsetMS <= u.StartOffsetMS || u.EndOffsetMS > MaxContinuationSegmentDurationMS {
			return 0, nil, fmt.Errorf("%w: utterance offsets exceed continuation bounds", ErrInvalidInput)
		}
		absStart, ok1 := checkedAddInt64(timelineOffsetMS, u.StartOffsetMS)
		absEnd, ok2 := checkedAddInt64(timelineOffsetMS, u.EndOffsetMS)
		if !ok1 || !ok2 || absEnd > MaxMeetingTimelineDurationMS {
			return 0, nil, fmt.Errorf("%w: utterance offset overflows meeting timeline", ErrInvalidInput)
		}
		durationMS = max(durationMS, u.EndOffsetMS)
		id := fmt.Sprintf("vseg_%s_%d", segID, i)
		out = append(out, StoredSegment{
			ID: id, SourceSegmentIDs: []string{id},
			StartOffsetMS: absStart, EndOffsetMS: absEnd,
			SpeakerID: strings.TrimSpace(u.SpeakerID), Text: strings.TrimSpace(u.Text),
			CaptureSegmentID: segID, CaptureSegmentIndex: segmentIndex,
		})
	}
	return durationMS, out, nil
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
			return cmpInt64(a.StartOffsetMS, b.StartOffsetMS)
		}
		return cmpInt64(a.EndOffsetMS, b.EndOffsetMS)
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
			StartOffsetMS:       saturatingAddInt64(baseOffsetMS, localStart),
			EndOffsetMS:         saturatingAddInt64(baseOffsetMS, localEnd),
			SpeakerID:           strings.TrimSpace(u.SpeakerID),
			Text:                text,
			Edited:              false,
			CaptureSegmentID:    capSegID,
			CaptureSegmentIndex: segIdx,
		})
	}
	return out
}

// resolveRetranscribeOwnershipLoss mirrors resolvePreBriefOwnershipLoss when a
// retranscribe worker loses its reservation lease mid-flight: if a replacement
// completed and the caller remains authorized, it replays the winner's result;
// otherwise it returns ErrIdempotencyInProgress (HTTP 409) instead of 500.
func (s *Service) resolveRetranscribeOwnershipLoss(
	ctx context.Context,
	tenantID, ownerActorID, captureID string,
	idemKey idempotency.Key,
	reqHash []byte,
) (RetranscribeMeetingResult, error) {
	if ctx.Err() != nil {
		return RetranscribeMeetingResult{}, ctx.Err()
	}
	if idemKey.Key == "" || s.pool == nil {
		return RetranscribeMeetingResult{}, ErrIdempotencyInProgress
	}
	rec, found, lookErr := idempotency.Lookup(ctx, s.pool, idemKey, reqHash)
	if errors.Is(lookErr, idempotency.ErrConflict) {
		return RetranscribeMeetingResult{}, ErrIdempotencyConflict
	}
	if lookErr == nil && found && !rec.Reserved && len(rec.Body) > 0 {
		var winner RetranscribeMeetingResult
		if unmarshalErr := json.Unmarshal(rec.Body, &winner); unmarshalErr == nil {
			if _, authErr := s.authorizeLifecycleCapture(ctx, tenantID, ownerActorID, captureID); authErr != nil {
				return RetranscribeMeetingResult{}, authErr
			}
			winner.SpokenLanguages = nonNilStrings(winner.SpokenLanguages)
			return winner, nil
		}
	}
	return RetranscribeMeetingResult{}, ErrIdempotencyInProgress
}
