package meetingworkspace

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func updateVoiceRetentionPolicySerialized(
	ctx context.Context,
	pool *pgxpool.Pool,
	accountID, tenantID, policy string,
) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, audioRetentionPolicyLockKey(tenantID, accountID)); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			UPDATE public.voice_settings
			SET audio_retention_policy = $3, updated_at = now()
			WHERE account_id = $1 AND tenant_id = $2
		`, accountID, tenantID, policy)
		return err
	})
}

func seedSlice2Capture(
	t *testing.T,
	pool *pgxpool.Pool,
	tenantID, roomID, actorID, captureID, voiceSessionID, objectKey, seriesID, quickNotesJSON string,
	createdAt time.Time,
	withTranscriptDoc bool,
) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', 'room-' || $1, 'pub-' || $1, $5)
		ON CONFLICT (id) DO NOTHING
	`, voiceSessionID, tenantID, roomID, actorID, createdAt); err != nil {
		t.Fatalf("seed voice_session %s: %v", voiceSessionID, err)
	}

	var transcriptDocID, transcriptVerID *string
	if withTranscriptDoc {
		tdID := "doc_tr_" + captureID
		tvID := "dver_tr_" + captureID
		tObj := "object_0000000000000000000000000000ffff"
		if len(captureID) >= 4 {
			tObj = "object_0000000000000000000000000000" + hex.EncodeToString([]byte(captureID[len(captureID)-2:]))
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
			VALUES ($1, $2, 'Transcript', 'markdown', $3, 'human', $3, 'human', 'active')
		`, tdID, tenantID, actorID); err != nil {
			t.Fatalf("seed transcript doc: %v", err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO document_versions(
				id, tenant_id, document_id, version_number, filename, representation_format,
				media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id
			) VALUES (
				$1, $2, $3, 1, 'transcript.md', 'markdown',
				'text/markdown', 128, repeat('a', 64), $4, 'ordinary_upload', $5
			)
		`, tvID, tenantID, tdID, tObj, actorID); err != nil {
			t.Fatalf("seed transcript version: %v", err)
		}
		transcriptDocID = &tdID
		transcriptVerID = &tvID
	}

	var seriesParam any
	if seriesID != "" {
		seriesParam = seriesID
	}
	var qnState any
	var qnBody any
	if quickNotesJSON != "" {
		qnState = "ready"
		qnBody = quickNotesJSON
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO capture_sessions(
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			transcript_document_id, transcript_document_version_id,
			quick_notes_state, quick_notes, calendar_series_id, created_at, updated_at
		) VALUES (
			$1, $2, $3, $4, 'finalized', $5,
			0, 0, 60000,
			$6, $7,
			$8, $9::jsonb, $10, $11, $11
		)
	`, captureID, tenantID, roomID, actorID, voiceSessionID,
		transcriptDocID, transcriptVerID, qnState, qnBody, seriesParam, createdAt); err != nil {
		t.Fatalf("seed capture_session %s: %v", captureID, err)
	}

	if objectKey != "" {
		if _, err := pool.Exec(ctx, `
			INSERT INTO capture_media_outputs(
				id, capture_session_id, purpose, range_digest, object_key,
				filename, media_type, duration_ms, size_bytes, sha256, created_at
			) VALUES (
				'cmo_' || $1, $1, 'final', repeat('b', 64), $2,
				'recording.m4a', 'audio/mp4', 60000, 4096, repeat('c', 64), $3
			)
		`, captureID, objectKey, createdAt); err != nil {
			t.Fatalf("seed capture_media_outputs %s: %v", captureID, err)
		}
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_transcript_segments(
			id, event_id, voice_session_id, capture_session_id, media_epoch, lane,
			start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id, seq
		) VALUES (
			'vseg_' || $1, 'ev_' || $1, $2, $1, 0, 'live',
			1000, 15000, 'Initial segment transcript line.', 'initial segment transcript line.', 'speech', 'spk_1',
			nextval('public.voice_transcript_segment_seq')
		)
	`, captureID, voiceSessionID); err != nil {
		t.Fatalf("seed voice_transcript_segments %s: %v", captureID, err)
	}
}

func seedSlice2AudioDocVersion(
	t *testing.T,
	pool *pgxpool.Pool,
	tenantID, actorID, docID, verID, objKey, mediaType, filename string,
	createdAt ...time.Time,
) {
	t.Helper()
	ctx := t.Context()
	format := "file"
	if strings.HasPrefix(mediaType, "text/") {
		format = "markdown"
	}
	ts := time.Now().UTC()
	if len(createdAt) > 0 && !createdAt[0].IsZero() {
		ts = createdAt[0].UTC()
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ($1, $2, $3, $4, $5, 'human', $5, 'human', 'active')
		ON CONFLICT (id) DO NOTHING
	`, docID, tenantID, filename, format, actorID); err != nil {
		t.Fatalf("seed doc %s: %v", docID, err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_versions(
			id, tenant_id, document_id, version_number, filename, representation_format,
			media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, created_at
		) VALUES (
			$1, $2, $3, 1, $4, $5,
			$6, 2048, repeat('e', 64), $7, 'ordinary_upload', $8, $9
		)
	`, verID, tenantID, docID, filename, format, mediaType, objKey, actorID, ts); err != nil {
		t.Fatalf("seed doc version %s: %v", verID, err)
	}
}

func TestAudioRetentionWindowAllSixTiers(t *testing.T) {
	t.Parallel()

	cases := []struct {
		policy  string
		wantDur time.Duration
		wantOn  bool
	}{
		{AudioRetentionPolicyDontSave, 0, true},
		{AudioRetentionPolicy1D, 24 * time.Hour, true},
		{AudioRetentionPolicy3D, 3 * 24 * time.Hour, true},
		{AudioRetentionPolicy7D, 7 * 24 * time.Hour, true},
		{AudioRetentionPolicy30D, 30 * 24 * time.Hour, true},
		{AudioRetentionPolicyForever, 0, false},
		{"", 0, false},
		{"invalid_tier", 0, false},
	}
	for _, tc := range cases {
		dur, on := AudioRetentionWindow(tc.policy)
		if dur != tc.wantDur || on != tc.wantOn {
			t.Errorf("AudioRetentionWindow(%q) = (%v, %t), want (%v, %t)", tc.policy, dur, on, tc.wantDur, tc.wantOn)
		}
	}
}

func TestIsAudioRetentionCandidateDueDontSaveAndWindowBoundaries(t *testing.T) {
	t.Parallel()

	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

	stillRecording := store.GetAudioRetentionTargetForUpdateRow{
		Status:               "recording",
		AudioRetentionPolicy: AudioRetentionPolicyDontSave,
		AudioCompletedAt:     pgtype.Timestamptz{Time: base, Valid: true},
	}
	if isLockedAudioRetentionTargetDue(stillRecording, nil, base.Add(time.Hour)) {
		t.Fatal("dont_save must not delete while recording")
	}

	recoveryRunning := store.GetAudioRetentionTargetForUpdateRow{
		Status:                      "finalized",
		AudioRetentionPolicy:        AudioRetentionPolicyDontSave,
		TranscriptRecoveryStatus:    pgtype.Text{String: "running", Valid: true},
		TranscriptDocumentID:        pgtype.Text{String: "doc_t", Valid: true},
		TranscriptDocumentVersionID: pgtype.Text{String: "dver_t", Valid: true},
		AudioCompletedAt:            pgtype.Timestamptz{Time: base, Valid: true},
	}
	if isLockedAudioRetentionTargetDue(recoveryRunning, nil, base.Add(time.Hour)) {
		t.Fatal("dont_save must not delete while transcript recovery is running")
	}

	failedRecovery := store.GetAudioRetentionTargetForUpdateRow{
		Status:                      "finalized",
		AudioRetentionPolicy:        AudioRetentionPolicyDontSave,
		TranscriptDocumentID:        pgtype.Text{String: "doc_t", Valid: true},
		TranscriptDocumentVersionID: pgtype.Text{String: "dver_t", Valid: true},
		TranscriptRecoveryStatus:    pgtype.Text{String: "failed", Valid: true},
		AudioCompletedAt:            pgtype.Timestamptz{Time: base, Valid: true},
	}
	if isLockedAudioRetentionTargetDue(failedRecovery, nil, base.Add(time.Hour)) {
		t.Fatal("dont_save must NEVER delete raw audio when transcript recovery failed")
	}

	missingRecoveredAt := store.GetAudioRetentionTargetForUpdateRow{
		Status:                      "finalized",
		AudioRetentionPolicy:        AudioRetentionPolicyDontSave,
		TranscriptDocumentID:        pgtype.Text{String: "doc_t", Valid: true},
		TranscriptDocumentVersionID: pgtype.Text{String: "dver_t", Valid: true},
		TranscriptRecoveryStatus:    pgtype.Text{String: "succeeded", Valid: true},
		AudioCompletedAt:            pgtype.Timestamptz{Time: base, Valid: true},
	}
	if isLockedAudioRetentionTargetDue(missingRecoveredAt, nil, base.Add(time.Hour)) {
		t.Fatal("dont_save must wait for transcript_recovered_at when recovery succeeded")
	}

	missingTranscriptVersion := store.GetAudioRetentionTargetForUpdateRow{
		Status:               "finalized",
		AudioRetentionPolicy: AudioRetentionPolicyDontSave,
		TranscriptDocumentID: pgtype.Text{String: "doc_t", Valid: true},
		AudioCompletedAt:     pgtype.Timestamptz{Time: base, Valid: true},
	}
	if isLockedAudioRetentionTargetDue(missingTranscriptVersion, nil, base.Add(time.Hour)) {
		t.Fatal("dont_save must require both transcript_document_id and transcript_document_version_id")
	}

	settled := store.GetAudioRetentionTargetForUpdateRow{
		Status:                      "finalized",
		AudioRetentionPolicy:        AudioRetentionPolicyDontSave,
		TranscriptDocumentID:        pgtype.Text{String: "doc_t", Valid: true},
		TranscriptDocumentVersionID: pgtype.Text{String: "dver_t", Valid: true},
		TranscriptRecoveryStatus:    pgtype.Text{String: "succeeded", Valid: true},
		TranscriptRecoveredAt:       pgtype.Timestamptz{Time: base, Valid: true},
		AudioCompletedAt:            pgtype.Timestamptz{Time: base, Valid: true},
	}
	if !isLockedAudioRetentionTargetDue(settled, nil, base) {
		t.Fatal("dont_save should be due once finalized and transcription completed cleanly")
	}

	for _, tc := range []struct {
		policy string
		window time.Duration
	}{
		{AudioRetentionPolicy1D, 24 * time.Hour},
		{AudioRetentionPolicy3D, 3 * 24 * time.Hour},
		{AudioRetentionPolicy7D, 7 * 24 * time.Hour},
		{AudioRetentionPolicy30D, 30 * 24 * time.Hour},
	} {
		row := store.GetAudioRetentionTargetForUpdateRow{
			Status:               "finalized",
			AudioRetentionPolicy: tc.policy,
			AudioCompletedAt:     pgtype.Timestamptz{Time: base, Valid: true},
		}
		if isLockedAudioRetentionTargetDue(row, nil, base.Add(tc.window-time.Second)) {
			t.Fatalf("%s unexpectedly due 1s before expiry", tc.policy)
		}
		if !isLockedAudioRetentionTargetDue(row, nil, base.Add(tc.window)) {
			t.Fatalf("%s expected due at exact window boundary", tc.policy)
		}
	}

	foreverRow := store.GetAudioRetentionTargetForUpdateRow{
		Status:               "finalized",
		AudioRetentionPolicy: AudioRetentionPolicyForever,
		TranscriptDocumentID: pgtype.Text{String: "doc_t", Valid: true},
		AudioCompletedAt:     pgtype.Timestamptz{Time: base, Valid: true},
	}
	if isLockedAudioRetentionTargetDue(foreverRow, nil, base.Add(3650*24*time.Hour)) {
		t.Fatal("forever policy must never be due for deletion")
	}
}

func TestResolveMultiSegmentAudioTrimRangesAndMarkdownDividers(t *testing.T) {
	t.Parallel()

	segments := []CaptureSegmentSummary{
		{
			SegmentID:        "cap_1:segment-0",
			SegmentIndex:     0,
			Status:           "finalized",
			TimelineOffsetMS: 0,
			DurationMS:       60_000,
			AudioRetained:    true,
			AudioObjectKey:   "object_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			AudioDocumentID:  "doc_seg0",
		},
		{
			SegmentID:        "mcseg_1",
			SegmentIndex:     1,
			Status:           "finalized",
			TimelineOffsetMS: 60_000,
			DurationMS:       60_000,
			AudioRetained:    true,
			AudioObjectKey:   "object_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			AudioDocumentID:  "doc_seg1",
		},
		{
			SegmentID:        "mcseg_2",
			SegmentIndex:     2,
			Status:           "finalized",
			TimelineOffsetMS: 120_000,
			DurationMS:       45_000,
			AudioRetained:    true,
			AudioObjectKey:   "object_cccccccccccccccccccccccccccccccc",
			AudioDocumentID:  "doc_seg2",
		},
	}

	s0, err := ResolveMultiSegmentAudioTrimRanges(segments, 5_000, 25_000)
	if err != nil {
		t.Fatalf("segment-0 trim failed: %v", err)
	}
	if len(s0) != 1 || s0[0].SegmentIndex != 0 || s0[0].LocalStartMS != 5_000 || s0[0].LocalEndMS != 25_000 || s0[0].AudioObjectKey != segments[0].AudioObjectKey {
		t.Fatalf("unexpected segment-0 trim slice: %+v", s0)
	}

	cross, err := ResolveMultiSegmentAudioTrimRanges(segments, 45_000, 90_000)
	if err != nil {
		t.Fatalf("cross-segment trim failed: %v", err)
	}
	if len(cross) != 2 ||
		cross[0].SegmentIndex != 0 || cross[0].LocalStartMS != 45_000 || cross[0].LocalEndMS != 60_000 ||
		cross[1].SegmentIndex != 1 || cross[1].LocalStartMS != 0 || cross[1].LocalEndMS != 30_000 {
		t.Fatalf("unexpected cross-segment slices: %+v", cross)
	}

	deletedSegments := append([]CaptureSegmentSummary(nil), segments...)
	deletedSegments[1].AudioRetained = false
	if _, err := ResolveMultiSegmentAudioTrimRanges(deletedSegments, 50_000, 80_000); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained when overlapping deleted audio segment, got %v", err)
	}

	md := RenderResolvedTranscriptMarkdown([]ResolvedSegment{
		{
			StoredSegment: StoredSegment{ID: "u1", StartOffsetMS: 10_000, EndOffsetMS: 20_000, Text: "Initial session agreed on scope.", CaptureSegmentIndex: 0},
			SpeakerName:   "Alice",
		},
		{
			StoredSegment: StoredSegment{ID: "u2", StartOffsetMS: 65_000, EndOffsetMS: 75_000, Text: "Resumed session confirmed launch.", CaptureSegmentIndex: 1},
			SpeakerName:   "Bob",
		},
	}, 0, time.Date(2026, 12, 28, 1, 0, 0, 0, time.UTC))
	if !strings.Contains(md, "[00:00:10 - 00:00:20] Alice: Initial session agreed on scope.") ||
		!strings.Contains(md, "--- Resumed Capture Segment 1 ---") ||
		!strings.Contains(md, "[00:01:05 - 00:01:15] Bob: Resumed session confirmed launch.") {
		t.Fatalf("unexpected multi-segment rendered markdown:\n%s", md)
	}

	driftedSegments := []CaptureSegmentSummary{
		{
			SegmentID:        "cap_1:segment-0",
			SegmentIndex:     0,
			Status:           "finalized",
			TimelineOffsetMS: 0,
			DurationMS:       105_000,
			AudioRetained:    true,
			AudioObjectKey:   "object_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		},
		{
			SegmentID:        "mcseg_1",
			SegmentIndex:     1,
			Status:           "finalized",
			TimelineOffsetMS: 60_000,
			DurationMS:       45_000,
			AudioRetained:    true,
			AudioObjectKey:   "object_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		},
	}
	if _, err := ResolveMultiSegmentAudioTrimRanges(driftedSegments, 50_000, 75_000); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on overlapping segment timelines, got %v", err)
	}
}

func TestRuntimeRestartEpochsAndCrossSegmentMergeRejection(t *testing.T) {
	t.Parallel()

	joined := []store.ListMeetingJoinedOriginalTranscriptSegmentsRow{
		{
			ID:                  "u0",
			StartOffsetMs:       1_000,
			EndOffsetMs:         5_000,
			Text:                "First epoch speech.",
			SpeakerID:           pgtype.Text{String: "spk_1", Valid: true},
			MediaEpoch:          0,
			CaptureSegmentID:    pgtype.Text{Valid: false},
			CaptureSegmentIndex: 0,
		},
		{
			ID:                  "u1",
			StartOffsetMs:       6_000,
			EndOffsetMs:         12_000,
			Text:                "After worker restart epoch 2.",
			SpeakerID:           pgtype.Text{String: "spk_1", Valid: true},
			MediaEpoch:          2,
			CaptureSegmentID:    pgtype.Text{Valid: false},
			CaptureSegmentIndex: 0,
		},
		{
			ID:                  "u2",
			StartOffsetMs:       65_000,
			EndOffsetMs:         75_000,
			Text:                "Continued capture segment 1.",
			SpeakerID:           pgtype.Text{String: "spk_1", Valid: true},
			MediaEpoch:          3,
			CaptureSegmentID:    pgtype.Text{String: "mcseg_1", Valid: true},
			CaptureSegmentIndex: 1,
		},
	}
	segs := SegmentsFromJoinedOriginal(joined, nil)
	if len(segs) != 3 || segs[0].CaptureSegmentIndex != 0 || segs[1].CaptureSegmentIndex != 0 || segs[2].CaptureSegmentIndex != 1 || segs[2].CaptureSegmentID != "mcseg_1" {
		t.Fatalf("runtime restart epochs misclassified: %+v", segs)
	}

	merged, hasEdits, err := ApplyTranscriptEdit(segs, segs, TranscriptEditInput{
		Operation:  "merge_segments",
		SegmentIDs: []string{"u0", "u1"},
	})
	if err != nil || !hasEdits || len(merged) != 2 {
		t.Fatalf("same-segment merge failed: len=%d hasEdits=%t err=%v", len(merged), hasEdits, err)
	}

	if _, _, err := ApplyTranscriptEdit(segs, segs, TranscriptEditInput{
		Operation:  "merge_segments",
		SegmentIDs: []string{"u1", "u2"},
	}); !errors.Is(err, ErrInvalidTranscriptEdit) {
		t.Fatalf("expected ErrInvalidTranscriptEdit on cross-segment merge, got %v", err)
	}
}

func TestValidateContiguousContinuationSegments(t *testing.T) {
	t.Parallel()

	now := pgtype.Timestamptz{Time: time.Date(2026, 12, 28, 1, 0, 0, 0, time.UTC), Valid: true}

	if got, err := validateContiguousContinuationSegments(nil); err != nil || len(got) != 0 {
		t.Fatalf("empty continuations: got=%+v err=%v", got, err)
	}

	ordered, err := validateContiguousContinuationSegments([]store.MeetingCaptureSegment{
		{ID: "mcseg_2", SegmentIndex: 2, Status: "finalized"},
		{ID: "mcseg_1", SegmentIndex: 1, Status: "finalized"},
	})
	if err != nil || len(ordered) != 2 || ordered[0].SegmentIndex != 1 || ordered[1].SegmentIndex != 2 {
		t.Fatalf("contiguous ordering failed: got=%+v err=%v", ordered, err)
	}

	if _, err := validateContiguousContinuationSegments([]store.MeetingCaptureSegment{
		{ID: "mcseg_1", SegmentIndex: 1, Status: "finalized"},
		{ID: "mcseg_2", SegmentIndex: 2, Status: "failed"},
	}); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained for failed segment, got %v", err)
	}

	if _, err := validateContiguousContinuationSegments([]store.MeetingCaptureSegment{
		{ID: "mcseg_1", SegmentIndex: 1, Status: "finalized", AudioDeletedAt: now},
	}); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained for deleted segment, got %v", err)
	}

	if _, err := validateContiguousContinuationSegments([]store.MeetingCaptureSegment{
		{ID: "mcseg_1", SegmentIndex: 1, Status: "finalized"},
		{ID: "mcseg_3", SegmentIndex: 3, Status: "finalized"},
	}); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained for non-contiguous gap [1,3], got %v", err)
	}
}

func TestAudioRetentionSixTiersHonestFailureAndDontSaveGuardPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	type tierCase struct {
		name              string
		accountID         string
		actorID           string
		roomID            string
		captureID         string
		policy            string
		createdAt         time.Time
		withTranscriptDoc bool
		recoveryStatus    string
		wantDeleted       bool
	}
	cases := []tierCase{
		{"forever never deletes", "acc_forever", "act_forever", "room_forever", "cap_forever", "forever", now.Add(-400 * 24 * time.Hour), true, "", false},
		{"1d expired deletes", "acc_1d_old", "act_1d_old", "room_1d_old", "cap_1d_old", "1d", now.Add(-25 * time.Hour), true, "", true},
		{"1d fresh keeps", "acc_1d_new", "act_1d_new", "room_1d_new", "cap_1d_new", "1d", now.Add(-23 * time.Hour), true, "", false},
		{"3d expired deletes", "acc_3d", "act_3d", "room_3d", "cap_3d", "3d", now.Add(-73 * time.Hour), true, "", true},
		{"7d expired deletes", "acc_7d", "act_7d", "room_7d", "cap_7d", "7d", now.Add(-169 * time.Hour), true, "", true},
		{"30d expired deletes", "acc_30d", "act_30d", "room_30d", "cap_30d", "30d", now.Add(-721 * time.Hour), true, "", true},
		{"dont_save settled deletes", "acc_ds_ok", "act_ds_ok", "room_ds_ok", "cap_ds_ok", "dont_save", now.Add(-5 * time.Minute), true, "succeeded", true},
		{"dont_save recovery running keeps", "acc_ds_run", "act_ds_run", "room_ds_run", "cap_ds_run", "dont_save", now.Add(-5 * time.Minute), true, "running", false},
		{"dont_save recovery failed keeps", "acc_ds_fail", "act_ds_fail", "room_ds_fail", "cap_ds_fail", "dont_save", now.Add(-5 * time.Minute), true, "failed", false},
		{"dont_save unsettled transcription keeps", "acc_ds_wait", "act_ds_wait", "room_ds_wait", "cap_ds_wait", "dont_save", now.Add(-5 * time.Minute), false, "", false},
	}

	const tenantID = "tenant_ret"
	objKeys := make(map[string]string)
	for i, tc := range cases {
		seedSlice1ActorRoom(t, pool, tenantID, tc.accountID, tc.actorID, tc.accountID, tc.roomID)
		if _, err := pool.Exec(ctx, `
			INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
			VALUES ($1, $2, $3)
		`, tc.accountID, tenantID, tc.policy); err != nil {
			t.Fatalf("seed voice_settings %s: %v", tc.name, err)
		}
		objKey := "object_" + strings.Repeat(hex.EncodeToString([]byte{byte(i + 1)}), 16)
		objKeys[tc.captureID] = objKey
		qn := `{"title":"Keep Me","sections":[{"heading":"Decisions","bullets":["Preserved summary"]}]}`
		if !tc.withTranscriptDoc {
			qn = ""
		}
		seedSlice2Capture(t, pool, tenantID, tc.roomID, tc.actorID, tc.captureID, "vs_"+tc.captureID, objKey, "", qn, tc.createdAt, tc.withTranscriptDoc)
		if tc.recoveryStatus != "" {
			var recAt any
			if tc.recoveryStatus == "succeeded" {
				recAt = tc.createdAt
			}
			if _, err := pool.Exec(ctx, `
				UPDATE capture_sessions
				SET transcript_recovery_status=$2, transcript_recovery_total_ms=60000, transcript_recovered_at=$3
				WHERE id=$1
			`, tc.captureID, tc.recoveryStatus, recAt); err != nil {
				t.Fatalf("set recovery status: %v", err)
			}
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO meeting_memos(tenant_id, owner_actor_id, capture_session_id, memo_markdown, version)
			VALUES ($1, $2, $3, 'OWNER_MEMO_MUST_SURVIVE_' || $3, 1)
		`, tenantID, tc.actorID, tc.captureID); err != nil {
			t.Fatalf("seed memo: %v", err)
		}
	}

	seedSlice1ActorRoom(t, pool, tenantID, "acc_fail", "act_fail", "FailUser", "room_fail")
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ('acc_fail', $1, '1d')
	`, tenantID); err != nil {
		t.Fatal(err)
	}
	failObjKey := "object_deadbeefdeadbeefdeadbeefdeadbeef"
	seedSlice2Capture(t, pool, tenantID, "room_fail", "act_fail", "cap_fail_io", "vs_fail_io", failObjKey, "", `{"title":"Fail IO","sections":[{"heading":"H","bullets":["B"]}]}`, now.Add(-48*time.Hour), true)

	var mu sync.Mutex
	deletedObjects := make(map[string]bool)
	failOnce := true

	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			defer mu.Unlock()
			if key == failObjKey && failOnce {
				return errors.New("permission denied: EACCES /data/audio")
			}
			deletedObjects[key] = true
			return nil
		},
	})

	report, sweepErr := svc.SweepAudioRetentionAt(ctx, now)
	if sweepErr == nil {
		t.Fatalf("expected error from failing I/O object delete, got nil (report=%+v)", report)
	}
	if report.Deleted != 5 || report.Failed != 1 {
		t.Fatalf("unexpected first sweep report: %+v (want Deleted=5, Failed=1)", report)
	}

	for _, tc := range cases {
		var audioDeletedAt *time.Time
		var memoMD string
		var segCount int
		if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM capture_sessions WHERE id=$1`, tc.captureID).Scan(&audioDeletedAt); err != nil {
			t.Fatal(err)
		}
		if (audioDeletedAt != nil) != tc.wantDeleted {
			t.Fatalf("%s: audio_deleted_at=%v wantDeleted=%t", tc.name, audioDeletedAt, tc.wantDeleted)
		}
		if deletedObjects[objKeys[tc.captureID]] != tc.wantDeleted {
			t.Fatalf("%s: object deleted=%t want %t", tc.name, deletedObjects[objKeys[tc.captureID]], tc.wantDeleted)
		}
		if err := pool.QueryRow(ctx, `SELECT memo_markdown FROM meeting_memos WHERE capture_session_id=$1`, tc.captureID).Scan(&memoMD); err != nil || memoMD != "OWNER_MEMO_MUST_SURVIVE_"+tc.captureID {
			t.Fatalf("%s: private memo corrupted or missing: %q err=%v", tc.name, memoMD, err)
		}
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM voice_transcript_segments WHERE capture_session_id=$1`, tc.captureID).Scan(&segCount); err != nil || segCount != 1 {
			t.Fatalf("%s: transcript segments lost: count=%d err=%v", tc.name, segCount, err)
		}
	}

	status, err := svc.GetAudioRetentionStatus(ctx, tenantID, "act_fail", "cap_fail_io")
	if err != nil {
		t.Fatalf("GetAudioRetentionStatus(cap_fail_io): %v", err)
	}
	if status.AudioDeletedAt != nil || !status.AudioRetained || status.AudioDeletionAttempts != 1 || status.AudioDeletionFailedAt == nil || !strings.Contains(status.AudioDeletionLastError, "EACCES") {
		t.Fatalf("honest failure guardrail violated: %+v", status)
	}

	mu.Lock()
	failOnce = false
	mu.Unlock()
	report2, sweepErr2 := svc.SweepAudioRetentionAt(ctx, now.Add(20*time.Minute))
	if sweepErr2 != nil || report2.Deleted != 1 || report2.Failed != 0 {
		t.Fatalf("retry sweep failed: report=%+v err=%v", report2, sweepErr2)
	}
	statusAfter, err := svc.GetAudioRetentionStatus(ctx, tenantID, "act_fail", "cap_fail_io")
	if err != nil {
		t.Fatal(err)
	}
	if statusAfter.AudioDeletedAt == nil || statusAfter.AudioRetained || statusAfter.AudioDeletionLastError != "" || statusAfter.AudioDeletionFailedAt != nil {
		t.Fatalf("expected clean deletion after retry, got %+v", statusAfter)
	}
}

func TestResumeCaptureIdempotencyMergeAndRetranscribePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_resume"
		accountID = "acc_alice"
		actorID   = "act_alice"
		roomID    = "room_resume"
		meetingID = "cap_resume_1"
	)
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seg0Obj := "object_11111111111111111111111111111111"
	seg1Obj := "object_22222222222222222222222222222222"
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingID, "vs_resume_1", seg0Obj, "series_weekly", `{"title":"Sprint Sync","sections":[{"heading":"Summary","bullets":["Initial wrap"]}]}`, time.Now().UTC().Add(-2*time.Hour), true)

	const ownerPrivateMemo = "# My Private Notes\n- Never overwrite this memo!"
	if _, err := pool.Exec(ctx, `
		INSERT INTO meeting_memos(tenant_id, owner_actor_id, capture_session_id, memo_markdown, version)
		VALUES ($1, $2, $3, $4, 1)
	`, tenantID, actorID, meetingID, ownerPrivateMemo); err != nil {
		t.Fatal(err)
	}

	var (
		summaryTriggerCount int
		capturedSTTReq      RetranscribeAudioRequest
		existingObjects     = map[string]bool{seg0Obj: true, seg1Obj: true}
	)

	svc := New(Config{
		Pool: pool,
		AudioObjectExists: func(_ context.Context, key string) (bool, error) {
			return existingObjects[key], nil
		},
		LoadVoiceSettings: func(_ context.Context, _, _ string) (VoiceSettingsSnapshot, error) {
			return VoiceSettingsSnapshot{
				SpeechProvider:       "local",
				LocalModelID:         "sensevoice-small",
				Language:             "auto",
				SpokenLanguages:      []string{"zh", "en"},
				CustomVocabulary:     []string{"LingerX", "oMLX", "Noise_XK"},
				AudioRetentionPolicy: "forever",
			}, nil
		},
		RetranscribeAudio: func(_ context.Context, req RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			capturedSTTReq = req
			return RetranscribeAudioResult{
				STTProvider: "local",
				STTModelID:  "sensevoice-small",
				Utterances: []RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 8000, SpeakerID: "spk_1", Text: "LingerX oMLX crisp retranscribed line.", CaptureSegmentIndex: 0},
					{StartOffsetMS: 65000, EndOffsetMS: 72000, SpeakerID: "spk_2", Text: "Continued segment retranscribed cleanly.", CaptureSegmentIndex: 1},
				},
			}, nil
		},
		TriggerSummaryRefresh: func(_ context.Context, _, _, _ string) (string, error) {
			summaryTriggerCount++
			return "pending", nil
		},
	})

	res1, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "resume-key-0001",
	})
	if err != nil {
		t.Fatalf("ResumeMeetingCapture start: %v", err)
	}
	if res1.Segment.SegmentIndex != 1 || res1.Segment.Status != "recording" || res1.Segment.TimelineOffsetMS != 60_000 {
		t.Fatalf("unexpected started continuation segment: %+v", res1.Segment)
	}

	res1Replay, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "resume-key-0001",
	})
	if err != nil || res1Replay.Segment.SegmentID != res1.Segment.SegmentID {
		t.Fatalf("idempotent replay mismatch: got=%+v err=%v", res1Replay, err)
	}

	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "resume-key-0001",
		Complete:       true,
	}); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("expected ErrIdempotencyConflict on reused key, got %v", err)
	}

	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "resume-key-0002",
	}); !errors.Is(err, ErrMeetingCaptureInProgress) {
		t.Fatalf("expected ErrMeetingCaptureInProgress while segment 1 recording, got %v", err)
	}

	seedSlice2AudioDocVersion(t, pool, tenantID, actorID, "doc_aud_resume_seg1", "dver_aud_resume_seg1", seg1Obj, "audio/mp4", "continuation-1.m4a")

	completed, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		SegmentID:      res1.Segment.SegmentID,
		IdempotencyKey: "complete-key-0001",
		Audio: ContinuationAudioMetadata{
			DocumentVersionID: "dver_aud_resume_seg1",
			DurationMS:        45_000,
		},
		TranscriptSegments: []ContinuationTranscriptUtterance{
			{StartOffsetMS: 2_000, EndOffsetMS: 12_000, SpeakerID: "spk_2", Text: "Added follow-up decision after resuming."},
		},
	})
	if err != nil {
		t.Fatalf("CompleteResumedCaptureSegment: %v", err)
	}
	if completed.TotalSegmentCount != 2 || completed.MergedTranscriptSegments != 1 || completed.MeetingTimelineDurationMS != 105_000 || !completed.SummaryRefreshTriggered {
		t.Fatalf("unexpected completion result: %+v", completed)
	}

	ws, err := svc.GetTranscript(ctx, tenantID, actorID, meetingID)
	if err != nil {
		t.Fatalf("GetTranscript after resume: %v", err)
	}
	if len(ws.CaptureSegments) != 2 || ws.CaptureSegments[0].AudioObjectKey != seg0Obj || ws.CaptureSegments[1].AudioObjectKey != seg1Obj {
		t.Fatalf("expected immutable segment 0 + segment 1 audio preserved: %+v", ws.CaptureSegments)
	}
	if len(ws.Segments) != 2 || ws.Segments[0].CaptureSegmentIndex != 0 || ws.Segments[1].CaptureSegmentIndex != 1 {
		t.Fatalf("expected merged chronological transcript segments: %+v", ws.Segments)
	}
	if !strings.Contains(ws.RenderedMarkdown, "--- Resumed Capture Segment 1 ---") {
		t.Fatalf("expected visual continuation divider in rendered transcript:\n%s", ws.RenderedMarkdown)
	}
	trimSlices, err := ResolveMultiSegmentAudioTrimRanges(ws.CaptureSegments, 50_000, 75_000)
	if err != nil || len(trimSlices) != 2 || trimSlices[0].AudioObjectKey != seg0Obj || trimSlices[1].AudioObjectKey != seg1Obj {
		t.Fatalf("cross-segment trim compatibility failed: slices=%+v err=%v", trimSlices, err)
	}

	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: false,
		IdempotencyKey:           "retranscribe-0001",
	}); !errors.Is(err, ErrConfirmationRequired) {
		t.Fatalf("expected ErrConfirmationRequired when confirm_replace_transcript=false, got %v", err)
	}

	beforeTriggers := summaryTriggerCount
	retRes, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "retranscribe-0001",
	})
	if err != nil {
		t.Fatalf("RetranscribeMeeting: %v", err)
	}
	if !retRes.MemoPreserved || !retRes.SummaryTriggered || summaryTriggerCount != beforeTriggers+1 || retRes.RetranscribeCount != 1 {
		t.Fatalf("unexpected retranscribe result: %+v", retRes)
	}
	if len(capturedSTTReq.AudioSegments) != 2 || len(capturedSTTReq.CustomVocabulary) != 3 || len(capturedSTTReq.SpokenLanguages) != 2 {
		t.Fatalf("expected both audio segments + custom_vocabulary & spoken_languages forwarded to STT: %+v", capturedSTTReq)
	}

	memo, err := svc.GetMemo(ctx, tenantID, actorID, meetingID)
	if err != nil || memo.MemoMarkdown != ownerPrivateMemo {
		t.Fatalf("private memo was modified by retranscribe: memo=%+v err=%v", memo, err)
	}

	disableAuto := false
	if _, err := svc.UpdatePreferences(ctx, tenantID, actorID, UpdatePreferencesInput{
		AutoSummarizeMeetings: &disableAuto,
	}); err != nil {
		t.Fatal(err)
	}
	beforeTriggers = summaryTriggerCount
	retRes2, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "retranscribe-0002",
	})
	if err != nil || retRes2.SummaryTriggered || summaryTriggerCount != beforeTriggers {
		t.Fatalf("expected auto_summarize_meetings=false to skip summary trigger: res=%+v count=%d", retRes2, summaryTriggerCount)
	}

	if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET audio_deleted_at=now() WHERE id=$1`, meetingID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "retranscribe-0003",
	}); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained after audio_deleted_at set, got %v", err)
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO hidden_meetings(tenant_id, owner_actor_id, capture_session_id)
		VALUES ($1, $2, $3)
	`, tenantID, actorID, meetingID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "resume-archived-01",
	}); !errors.Is(err, ErrMeetingArchived) {
		t.Fatalf("expected ErrMeetingArchived on hidden meeting, got %v", err)
	}
}

func TestP0ProvenCaptureBoundAudioOnlySecurityPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantA   = "tenant_p0_a"
		tenantB   = "tenant_p0_b"
		meetingID = "cap_p0_main"
		seg0Key   = "object_a0000000000000000000000000000001"
		sharedKey = "object_a0000000000000000000000000000002"
		otherKey  = "object_a0000000000000000000000000000003"
		mdKey     = "object_a0000000000000000000000000000004"
	)

	seedSlice1ActorRoom(t, pool, tenantA, "acc_p0_a", "act_p0_a", "Alice", "room_p0_a")
	seedSlice1ActorRoom(t, pool, tenantB, "acc_p0_b", "act_p0_b", "Eve", "room_p0_b")
	seedSlice2Capture(t, pool, tenantA, "room_p0_a", "act_p0_a", meetingID, "vs_p0_main", seg0Key, "", "", time.Now().UTC().Add(-48*time.Hour), true)

	seedSlice2AudioDocVersion(t, pool, tenantA, "act_p0_a", "doc_p0_md", "dver_p0_md", mdKey, "text/markdown", "notes.md")
	seedSlice2AudioDocVersion(t, pool, tenantB, "act_p0_b", "doc_p0_other", "dver_p0_other", otherKey, "audio/wav", "other.wav")
	seedSlice2AudioDocVersion(t, pool, tenantA, "act_p0_a", "doc_p0_shared", "dver_p0_shared", sharedKey, "audio/wav", "shared.wav")
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_assets(id, tenant_id, document_id, content_object_id, filename, media_type, size_bytes, sha256, status, created_by_actor_id)
		VALUES ('dasset_p0_shared', $1, 'doc_p0_md', $2, 'embedded.wav', 'audio/wav', 2048, repeat('f', 64), 'available', 'act_p0_a')
	`, tenantA, sharedKey); err != nil {
		t.Fatalf("seed shared document_asset: %v", err)
	}

	var sttCalls atomic.Int32
	var deletedKeys []string
	var delMu sync.Mutex
	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			delMu.Lock()
			deletedKeys = append(deletedKeys, key)
			delMu.Unlock()
			return nil
		},
		RetranscribeAudio: func(_ context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			return RetranscribeAudioResult{STTProvider: "local"}, nil
		},
	})

	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID:      "acc_p0_a",
		TenantID:       tenantA,
		OwnerActorID:   "act_p0_a",
		MeetingID:      meetingID,
		IdempotencyKey: "p0-bare-objkey-1",
		Complete:       true,
		Audio:          ContinuationAudioMetadata{ObjectKey: otherKey, MediaType: "audio/wav", DurationMS: 10_000},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bare audio_object_key, got %v", err)
	}

	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID:      "acc_p0_a",
		TenantID:       tenantA,
		OwnerActorID:   "act_p0_a",
		MeetingID:      meetingID,
		IdempotencyKey: "p0-non-audio-1",
		Complete:       true,
		Audio:          ContinuationAudioMetadata{DocumentVersionID: "dver_p0_md", DurationMS: 10_000},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for non-audio document_version_id, got %v", err)
	}

	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID:      "acc_p0_a",
		TenantID:       tenantA,
		OwnerActorID:   "act_p0_a",
		MeetingID:      meetingID,
		IdempotencyKey: "p0-cross-tenant-1",
		Complete:       true,
		Audio:          ContinuationAudioMetadata{DocumentVersionID: "dver_p0_other", DurationMS: 10_000},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for cross-tenant audio_document_version_id, got %v", err)
	}

	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID:      "acc_p0_a",
		TenantID:       tenantA,
		OwnerActorID:   "act_p0_a",
		MeetingID:      meetingID,
		IdempotencyKey: "p0-shared-asset-1",
		Complete:       true,
		Audio:          ContinuationAudioMetadata{DocumentVersionID: "dver_p0_shared", DurationMS: 10_000},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for shared audio object, got %v", err)
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO document_assets(id, tenant_id, document_id, content_object_id, filename, media_type, size_bytes, sha256, status, created_by_actor_id)
		VALUES ('dasset_p0_seg0_shared', $1, 'doc_p0_md', $2, 'copied.m4a', 'audio/mp4', 4096, repeat('c', 64), 'available', 'act_p0_a')
	`, tenantA, seg0Key); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ('acc_p0_a', $1, '1d')
	`, tenantA); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID:                "acc_p0_a",
		TenantID:                 tenantA,
		OwnerActorID:             "act_p0_a",
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "p0-retranscribe-shared-1",
	}); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained when audio object has external reference before STT, got %v", err)
	}
	if sttCalls.Load() != 0 {
		t.Fatalf("STT provider must not be called for shared audio object, calls=%d", sttCalls.Load())
	}

	report, sweepErr := svc.SweepAudioRetentionAt(ctx, time.Now().UTC())
	if sweepErr == nil || report.Deleted != 0 || report.Failed != 1 {
		t.Fatalf("expected sweep to refuse deleting shared audio object: report=%+v err=%v", report, sweepErr)
	}
	delMu.Lock()
	gotDeleted := append([]string(nil), deletedKeys...)
	delMu.Unlock()
	if len(gotDeleted) != 0 {
		t.Fatalf("shared object was deleted: deletedKeys=%v", gotDeleted)
	}
}

func TestP1_2ConcurrentSameKeyRetranscribeSingleProviderInvocationPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p1_2"
		accountID = "acc_p1_2"
		actorID   = "act_p1_2"
		roomID    = "room_p1_2"
		meetingID = "cap_p1_2"
		seg0Key   = "object_b0000000000000000000000000000001"
	)
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingID, "vs_p1_2", seg0Key, "", `{"title":"Concurrent Sync","sections":[{"key":"decisions","heading":"Decisions","bullets":["Proceed"]}]}`, time.Now().UTC().Add(-2*time.Hour), true)

	var sttCalls atomic.Int32
	var summaryCalls atomic.Int32

	svc := New(Config{
		Pool: pool,
		RetranscribeAudio: func(ctx context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			select {
			case <-time.After(150 * time.Millisecond):
			case <-ctx.Done():
				return RetranscribeAudioResult{}, ctx.Err()
			}
			return RetranscribeAudioResult{
				STTProvider: "local",
				STTModelID:  "sensevoice-small",
				Utterances: []RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "Single execution retranscribe."},
				},
			}, nil
		},
		TriggerSummaryRefresh: func(_ context.Context, _, _, _ string) (string, error) {
			summaryCalls.Add(1)
			return "pending", nil
		},
	})

	const workers = 6
	retResults := make([]RetranscribeMeetingResult, workers)
	retErrs := make([]error, workers)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			retResults[idx], retErrs[idx] = svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
				AccountID:                accountID,
				TenantID:                 tenantID,
				OwnerActorID:             actorID,
				MeetingID:                meetingID,
				ConfirmReplaceTranscript: true,
				IdempotencyKey:           "concurrent-retranscribe-key-1",
			})
		}(i)
	}
	close(start)
	wg.Wait()

	if sttCalls.Load() != 1 || summaryCalls.Load() != 1 {
		t.Fatalf("expected strictly 1 STT and 1 summary invocation under concurrent retries, got stt=%d summary=%d", sttCalls.Load(), summaryCalls.Load())
	}
	sawSummaryTriggered := false
	for i := range workers {
		if retErrs[i] != nil {
			t.Fatalf("concurrent retranscribe worker %d failed: %v", i, retErrs[i])
		}
		if retResults[i].RetranscribeCount != 1 || !retResults[i].MemoPreserved || retResults[i].RevisionVersion != retResults[0].RevisionVersion {
			t.Fatalf("worker %d mismatch: got=%+v want=%+v", i, retResults[i], retResults[0])
		}
		if retResults[i].SummaryTriggered && retResults[i].SummaryStatus == "pending" {
			sawSummaryTriggered = true
		}
	}
	if !sawSummaryTriggered {
		t.Fatalf("expected leader worker to report SummaryTriggered=true with SummaryStatus=pending")
	}

	postReplay, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "concurrent-retranscribe-key-1",
	})
	if err != nil || !postReplay.SummaryTriggered || postReplay.SummaryStatus != "pending" || sttCalls.Load() != 1 || summaryCalls.Load() != 1 {
		t.Fatalf("post-completion replay mismatch: res=%+v stt=%d summary=%d err=%v", postReplay, sttCalls.Load(), summaryCalls.Load(), err)
	}
}

func TestP1_3RetranscribeConcurrentEditAndContinuationReturn409Postgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p1_3"
		accountID = "acc_p1_3"
		actorID   = "act_p1_3"
		roomID    = "room_p1_3"
		meetingA  = "cap_p1_3_edit"
		meetingB  = "cap_p1_3_resume"
		seg0KeyA  = "object_c0000000000000000000000000000001"
		seg0KeyB  = "object_c0000000000000000000000000000002"
		seg1KeyB  = "object_c0000000000000000000000000000003"
	)
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingA, "vs_p1_3_a", seg0KeyA, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingB, "vs_p1_3_b", seg0KeyB, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, actorID, "doc_p1_3_seg1", "dver_p1_3_seg1", seg1KeyB, "audio/wav", "cont.wav")

	inFlightA := make(chan struct{})
	releaseA := make(chan struct{})
	svcA := New(Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			close(inFlightA)
			<-releaseA
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 5000, Text: "STALE_OVERWRITE"}},
			}, nil
		},
	})

	errChA := make(chan error, 1)
	go func() {
		_, err := svcA.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
			AccountID:                accountID,
			TenantID:                 tenantID,
			OwnerActorID:             actorID,
			MeetingID:                meetingA,
			ConfirmReplaceTranscript: true,
			IdempotencyKey:           "p1-3-edit-race-1",
		})
		errChA <- err
	}()
	<-inFlightA
	wsBefore, err := svcA.GetTranscript(ctx, tenantID, actorID, meetingA)
	if err != nil || len(wsBefore.Segments) == 0 {
		t.Fatalf("GetTranscript: %v", err)
	}
	if _, err := svcA.ApplyTranscriptEdit(ctx, tenantID, actorID, meetingA, TranscriptEditInput{
		ExpectedVersion: wsBefore.RevisionVersion,
		Operation:       "edit_text",
		SegmentID:       wsBefore.Segments[0].ID,
		Text:            "MANUAL_EDIT_MUST_SURVIVE",
	}); err != nil {
		t.Fatalf("concurrent ApplyTranscriptEdit: %v", err)
	}
	close(releaseA)
	if retErr := <-errChA; !errors.Is(retErr, ErrTranscriptConflict) {
		t.Fatalf("expected ErrTranscriptConflict when edit committed during STT, got %v", retErr)
	}
	wsAfterA, err := svcA.GetTranscript(ctx, tenantID, actorID, meetingA)
	if err != nil || !strings.Contains(wsAfterA.RenderedMarkdown, "MANUAL_EDIT_MUST_SURVIVE") || strings.Contains(wsAfterA.RenderedMarkdown, "STALE_OVERWRITE") {
		t.Fatalf("concurrent edit was clobbered: markdown=\n%s", wsAfterA.RenderedMarkdown)
	}

	inFlightB := make(chan struct{})
	releaseB := make(chan struct{})
	svcB := New(Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			close(inFlightB)
			<-releaseB
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 5000, Text: "STALE_WITHOUT_SEG1"}},
			}, nil
		},
	})
	errChB := make(chan error, 1)
	go func() {
		_, err := svcB.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
			AccountID:                accountID,
			TenantID:                 tenantID,
			OwnerActorID:             actorID,
			MeetingID:                meetingB,
			ConfirmReplaceTranscript: true,
			IdempotencyKey:           "p1-3-resume-race-1",
		})
		errChB <- err
	}()
	<-inFlightB
	if _, err := svcB.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingB,
		IdempotencyKey: "p1-3-cont-during-stt",
		Complete:       true,
		Audio:          ContinuationAudioMetadata{DocumentVersionID: "dver_p1_3_seg1", DurationMS: 20_000},
		TranscriptSegments: []ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 6000, SpeakerID: "spk_2", Text: "CONTINUATION_MUST_SURVIVE"},
		},
	}); err != nil {
		t.Fatalf("concurrent ResumeMeetingCapture: %v", err)
	}
	close(releaseB)
	if retErr := <-errChB; !errors.Is(retErr, ErrTranscriptConflict) {
		t.Fatalf("expected ErrTranscriptConflict when continuation committed during STT, got %v", retErr)
	}
	wsAfterB, err := svcB.GetTranscript(ctx, tenantID, actorID, meetingB)
	if err != nil || !strings.Contains(wsAfterB.RenderedMarkdown, "CONTINUATION_MUST_SURVIVE") || strings.Contains(wsAfterB.RenderedMarkdown, "STALE_WITHOUT_SEG1") {
		t.Fatalf("concurrent continuation was clobbered: markdown=\n%s", wsAfterB.RenderedMarkdown)
	}
}

func TestP1_4AndR3_P1_2RetranscribeStrictContiguousSegmentCoveragePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p1_4"
		accountID = "acc_p1_4"
		actorID   = "act_p1_4"
		roomID    = "room_p1_4"
		meetingID = "cap_p1_4"
		seg0Key   = "object_d0000000000000000000000000000001"
		seg1Key   = "object_d0000000000000000000000000000002"
		seg2Key   = "object_d0000000000000000000000000000003"
		seg3Key   = "object_d0000000000000000000000000000004"
	)
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingID, "vs_p1_4", seg0Key, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, actorID, "doc_p1_4_seg1", "dver_p1_4_seg1", seg1Key, "audio/wav", "seg1.wav")
	seedSlice2AudioDocVersion(t, pool, tenantID, actorID, "doc_p1_4_seg2", "dver_p1_4_seg2", seg2Key, "audio/wav", "seg2.wav")
	seedSlice2AudioDocVersion(t, pool, tenantID, actorID, "doc_p1_4_seg3", "dver_p1_4_seg3", seg3Key, "audio/wav", "seg3.wav")

	var sttCalls atomic.Int32
	var gotRefs []RetainedAudioSegmentRef
	svc := New(Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, req RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			gotRefs = append([]RetainedAudioSegmentRef(nil), req.AudioSegments...)
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances: []RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 4000, Text: "Seg 0", CaptureSegmentIndex: 0},
					{StartOffsetMS: 61000, EndOffsetMS: 64000, Text: "Seg 1", CaptureSegmentIndex: 1},
					{StartOffsetMS: 91000, EndOffsetMS: 94000, Text: "Seg 2", CaptureSegmentIndex: 2},
				},
			}, nil
		},
	})

	seg1Res, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingID,
		IdempotencyKey: "p1-4-seg1", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_p1_4_seg1", DurationMS: 30_000},
	})
	if err != nil {
		t.Fatal(err)
	}
	seg2Res, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingID,
		IdempotencyKey: "p1-4-seg2", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_p1_4_seg2", DurationMS: 20_000},
	})
	if err != nil {
		t.Fatal(err)
	}

	okRes, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingID,
		ConfirmReplaceTranscript: true, IdempotencyKey: "p1-4-all-3",
	})
	if err != nil || len(gotRefs) != 3 || gotRefs[0].ObjectKey != seg0Key || gotRefs[1].ObjectKey != seg1Key || gotRefs[2].ObjectKey != seg2Key {
		t.Fatalf("unexpected strict ordered audio refs: res=%+v refs=%+v err=%v", okRes, gotRefs, err)
	}
	revBeforeFail := okRes.RevisionVersion

	// Deleted middle segment fails closed.
	if _, err := pool.Exec(ctx, `UPDATE meeting_capture_segments SET audio_deleted_at=now() WHERE id=$1`, seg1Res.Segment.SegmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingID,
		ConfirmReplaceTranscript: true, IdempotencyKey: "p1-4-partial-missing",
	}); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained when segment 1 audio missing, got %v", err)
	}

	// Restore seg1, mark seg2 failed -> fails closed.
	if _, err := pool.Exec(ctx, `UPDATE meeting_capture_segments SET audio_deleted_at=NULL WHERE id=$1`, seg1Res.Segment.SegmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE meeting_capture_segments SET status='failed' WHERE id=$1`, seg2Res.Segment.SegmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingID,
		ConfirmReplaceTranscript: true, IdempotencyKey: "p1-4-failed-seg2",
	}); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained for failed continuation segment, got %v", err)
	}

	// Restore seg2, append seg3, delete seg2 creating gap [1, 3] -> fails closed.
	if _, err := pool.Exec(ctx, `UPDATE meeting_capture_segments SET status='finalized' WHERE id=$1`, seg2Res.Segment.SegmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingID,
		IdempotencyKey: "p1-4-seg3", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_p1_4_seg3", DurationMS: 20_000},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM meeting_capture_segments WHERE id=$1`, seg2Res.Segment.SegmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingID,
		ConfirmReplaceTranscript: true, IdempotencyKey: "p1-4-gap-1-3",
	}); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained for non-contiguous gap [1,3], got %v", err)
	}
	if sttCalls.Load() != 1 {
		t.Fatalf("STT must NOT run on invalid segment coverage (calls=%d)", sttCalls.Load())
	}
	wsAfter, err := svc.GetTranscript(ctx, tenantID, actorID, meetingID)
	if err != nil || wsAfter.RevisionVersion != revBeforeFail {
		t.Fatalf("rejected retranscribe unexpectedly mutated transcript: rev=%d want=%d err=%v", wsAfter.RevisionVersion, revBeforeFail, err)
	}
}

func TestP1_6_7_9RetentionPolicySwitchAndResumeGuardsPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID   = "tenant_p1_6"
		accountID  = "acc_p1_6"
		actorID    = "act_p1_6"
		roomID     = "room_p1_6"
		incomplete = "cap_p1_9_incomplete"
		policyCap  = "cap_p1_6_policy"
		objIncomp  = "object_e0000000000000000000000000000001"
		objPolicy  = "object_e0000000000000000000000000000002"
	)
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, incomplete, "vs_p1_9", objIncomp, "", "", time.Now().UTC().Add(-10*time.Minute), false)
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ($1, $2, '1d')
	`, accountID, tenantID); err != nil {
		t.Fatal(err)
	}
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, policyCap, "vs_p1_6", objPolicy, "", "", time.Now().UTC().Add(-48*time.Hour), true)

	var deleted []string
	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			deleted = append(deleted, key)
			return nil
		},
	})

	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: incomplete,
		IdempotencyKey: "p1-9-incomplete-1",
	}); !errors.Is(err, ErrMeetingCaptureInProgress) {
		t.Fatalf("expected ErrMeetingCaptureInProgress before original transcript doc completes, got %v", err)
	}

	if err := updateVoiceRetentionPolicySerialized(ctx, pool, accountID, tenantID, AudioRetentionPolicyForever); err != nil {
		t.Fatalf("updateVoiceRetentionPolicySerialized(forever): %v", err)
	}
	report, err := svc.SweepAudioRetentionAt(ctx, time.Now().UTC())
	if err != nil || report.Deleted != 0 || len(deleted) != 0 {
		t.Fatalf("expected 0 deletions after switching to forever: report=%+v deleted=%v err=%v", report, deleted, err)
	}

	if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET audio_deleted_at=now() WHERE id=$1`, policyCap); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: policyCap,
		IdempotencyKey: "p1-7-after-delete-1",
	}); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained when resuming after audio_deleted_at set, got %v", err)
	}
}

func TestP1_10AudioRetention210FailingOldestRowsDoNotStarveNewerDuePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const tenantID = "tenant_p1_10"
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	seedSlice1ActorRoom(t, pool, tenantID, "acc_forever_bulk", "act_forever_bulk", "ForeverUser", "room_forever_bulk")
	seedSlice1ActorRoom(t, pool, tenantID, "acc_1d_bulk", "act_1d_bulk", "OneDayUser", "room_1d_bulk")
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ('acc_forever_bulk', $1, 'forever'), ('acc_1d_bulk', $1, '1d')
	`, tenantID); err != nil {
		t.Fatal(err)
	}

	for i := range 205 {
		cid := fmt.Sprintf("cap_old_forever_%03d", i)
		key := fmt.Sprintf("object_%032x", i+1)
		seedSlice2Capture(t, pool, tenantID, "room_forever_bulk", "act_forever_bulk", cid, "vs_"+cid, key, "", "", now.Add(-time.Duration(500-i)*time.Hour), true)
	}

	failingKeys := make(map[string]bool)
	for i := range 5 {
		cid := fmt.Sprintf("cap_old_fail_%02d", i)
		key := fmt.Sprintf("object_f0%030x", i+1)
		failingKeys[key] = true
		seedSlice2Capture(t, pool, tenantID, "room_1d_bulk", "act_1d_bulk", cid, "vs_"+cid, key, "", "", now.Add(-time.Duration(100-i)*time.Hour), true)
	}

	healthyKeys := make(map[string]bool)
	for i := range 3 {
		cid := fmt.Sprintf("cap_new_healthy_%02d", i)
		key := fmt.Sprintf("object_a0%030x", i+1)
		healthyKeys[key] = true
		seedSlice2Capture(t, pool, tenantID, "room_1d_bulk", "act_1d_bulk", cid, "vs_"+cid, key, "", "", now.Add(-time.Duration(30-i)*time.Hour), true)
	}

	var mu sync.Mutex
	deletedHealthy := 0
	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			defer mu.Unlock()
			if failingKeys[key] {
				return errors.New("simulated persistent I/O error")
			}
			if healthyKeys[key] {
				deletedHealthy++
			}
			return nil
		},
	})

	report, sweepErr := svc.SweepAudioRetentionAt(ctx, now)
	if sweepErr == nil || report.Deleted != 3 || report.Failed != 5 || deletedHealthy != 3 {
		t.Fatalf("starvation detected: report=%+v deletedHealthy=%d err=%v", report, deletedHealthy, sweepErr)
	}

	extraKey := "object_a0ffffffffffffffffffffffffffffff"
	healthyKeys[extraKey] = true
	seedSlice2Capture(t, pool, tenantID, "room_1d_bulk", "act_1d_bulk", "cap_new_healthy_extra", "vs_extra", extraKey, "", "", now.Add(-25*time.Hour), true)

	report2, sweepErr2 := svc.SweepAudioRetentionAt(ctx, now.Add(5*time.Minute))
	if sweepErr2 != nil || report2.Deleted != 1 || report2.Failed != 0 {
		t.Fatalf("backoff rotation failed: report=%+v err=%v", report2, sweepErr2)
	}
}

func TestP2_1PartialMultiObjectDeletionAndCancelPersistencePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p2_1"
		accountID = "acc_p2_1"
		actorID   = "act_p2_1"
		roomID    = "room_p2_1"
		meetingID = "cap_p2_1_multi"
		seg0Key   = "object_10000000000000000000000000000001"
		seg1Key   = "object_10000000000000000000000000000002"
	)
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ($1, $2, '1d')
	`, accountID, tenantID); err != nil {
		t.Fatal(err)
	}
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingID, "vs_p2_1", seg0Key, "", "", now.Add(-48*time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, actorID, "doc_p2_1_seg1", "dver_p2_1_seg1", seg1Key, "audio/wav", "seg1.wav")

	var (
		mu                    sync.Mutex
		deleteAttempts        = make(map[string]int)
		failSeg1              = true
		sweepCtx, cancelSweep = context.WithCancel(ctx)
	)
	defer cancelSweep()

	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			deleteAttempts[key]++
			shouldFail := key == seg1Key && failSeg1
			mu.Unlock()
			if shouldFail {
				cancelSweep()
				return errors.New("simulated EIO on second object during shutdown")
			}
			return nil
		},
	})

	seg1Res, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingID,
		IdempotencyKey: "p2-1-resume", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_p2_1_seg1", DurationMS: 30_000},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		UPDATE meeting_capture_segments SET ended_at=$2, updated_at=$2 WHERE id=$1
	`, seg1Res.Segment.SegmentID, now.Add(-30*time.Hour)); err != nil {
		t.Fatal(err)
	}

	report1, sweepErr1 := svc.SweepAudioRetentionAt(sweepCtx, now)
	if sweepErr1 == nil || report1.Deleted != 0 || report1.Failed != 1 {
		t.Fatalf("expected partial failure report Deleted=0 Failed=1, got %+v err=%v", report1, sweepErr1)
	}

	status1, err := svc.GetAudioRetentionStatus(ctx, tenantID, actorID, meetingID)
	if err != nil {
		t.Fatalf("GetAudioRetentionStatus after partial failure: %v", err)
	}
	if status1.AudioDeletedAt != nil || !status1.AudioRetained ||
		status1.AudioDeletionFailedAt == nil || status1.AudioDeletionAttempts != 1 ||
		!strings.Contains(status1.AudioDeletionLastError, "simulated EIO") ||
		status1.SegmentCount != 2 || status1.RetainedSegmentCount != 1 {
		t.Fatalf("partial failure metadata not persisted accurately on cancel: %+v", status1)
	}

	mu.Lock()
	failSeg1 = false
	mu.Unlock()
	report2, sweepErr2 := svc.SweepAudioRetentionAt(ctx, now.Add(2*time.Hour))
	if sweepErr2 != nil || report2.Deleted != 1 || report2.Failed != 0 {
		t.Fatalf("retry sweep failed: report=%+v err=%v", report2, sweepErr2)
	}
	mu.Lock()
	seg0Calls := deleteAttempts[seg0Key]
	seg1Calls := deleteAttempts[seg1Key]
	mu.Unlock()
	if seg0Calls != 1 || seg1Calls != 2 {
		t.Fatalf("expected seg0 deleted once and seg1 retried once (calls seg0=%d seg1=%d)", seg0Calls, seg1Calls)
	}
	status2, err := svc.GetAudioRetentionStatus(ctx, tenantID, actorID, meetingID)
	if err != nil || status2.AudioDeletedAt == nil || status2.AudioRetained || status2.RetainedSegmentCount != 0 || status2.AudioDeletionLastError != "" {
		t.Fatalf("expected full deletion after retry: %+v err=%v", status2, err)
	}
}

func TestP2_3AndP2_4DuplicateWindowsPriorEditorOverlayAndReplayFlagsPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p2_34"
		roomID    = "room_p2_34"
		meetingID = "cap_p2_34"
		seg0Key   = "object_20000000000000000000000000000001"
		seg1Key   = "object_20000000000000000000000000000002"
	)
	seedSlice1ActorRoom(t, pool, tenantID, "acc_alice_34", "act_alice_34", "Alice", roomID)
	seedSlice1ActorRoom(t, pool, tenantID, "acc_bob_34", "act_bob_34", "Bob", "room_bob_private_34")
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, 'act_bob_34', 'member', 'act_alice_34')
	`, roomID, tenantID); err != nil {
		t.Fatal(err)
	}
	seedSlice2Capture(t, pool, tenantID, roomID, "act_alice_34", meetingID, "vs_p2_34", seg0Key, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, "act_alice_34", "doc_p2_34_seg1", "dver_p2_34_seg1", seg1Key, "audio/wav", "seg1.wav")

	var summaryTriggers atomic.Int32
	svc := New(Config{
		Pool: pool,
		TriggerSummaryRefresh: func(_ context.Context, _, _, _ string) (string, error) {
			summaryTriggers.Add(1)
			return "pending", nil
		},
		RetranscribeAudio: func(_ context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 4000, Text: "Retranscribed line."}},
			}, nil
		},
	})

	bobWS0, err := svc.GetTranscript(ctx, tenantID, "act_bob_34", meetingID)
	if err != nil || len(bobWS0.Segments) != 1 {
		t.Fatalf("Bob initial GetTranscript: %+v err=%v", bobWS0, err)
	}
	if _, err := svc.ApplyTranscriptEdit(ctx, tenantID, "act_bob_34", meetingID, TranscriptEditInput{
		ExpectedVersion: bobWS0.RevisionVersion,
		Operation:       "edit_text",
		SegmentID:       bobWS0.Segments[0].ID,
		Text:            "Bob edited segment 0 text.",
	}); err != nil {
		t.Fatalf("Bob edit segment 0: %v", err)
	}

	resumeInput := ResumeCaptureInput{
		AccountID: "acc_alice_34", TenantID: tenantID, OwnerActorID: "act_alice_34", MeetingID: meetingID,
		IdempotencyKey: "p2-3-triple-window-1", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_p2_34_seg1", DurationMS: 30_000},
		TranscriptSegments: []ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 2000, SpeakerID: "spk_1", Text: "Window one exact timestamp."},
			{StartOffsetMS: 1000, EndOffsetMS: 2000, SpeakerID: "spk_1", Text: "Window two exact timestamp."},
			{StartOffsetMS: 1000, EndOffsetMS: 2000, SpeakerID: "spk_1", Text: "Window three exact timestamp."},
		},
	}
	res1, err := svc.ResumeMeetingCapture(ctx, resumeInput)
	if err != nil || res1.MergedTranscriptSegments != 3 || !res1.SummaryRefreshTriggered {
		t.Fatalf("ResumeMeetingCapture triple identical windows failed: res=%+v err=%v", res1, err)
	}

	res1Replay, err := svc.ResumeMeetingCapture(ctx, resumeInput)
	if err != nil || !res1Replay.SummaryRefreshTriggered || res1Replay.Segment.SegmentID != res1.Segment.SegmentID || summaryTriggers.Load() != 1 {
		t.Fatalf("replay omitted summary flag or double-triggered: replay=%+v triggers=%d err=%v", res1Replay, summaryTriggers.Load(), err)
	}

	var identicalCount int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM voice_transcript_segments
		WHERE capture_session_id=$1 AND capture_segment_id=$2 AND start_offset_ms=61000 AND end_offset_ms=62000
	`, meetingID, res1.Segment.SegmentID).Scan(&identicalCount); err != nil || identicalCount != 3 {
		t.Fatalf("expected 3 identical windows persisted unmodified, got %d err=%v", identicalCount, err)
	}

	bobWS1, err := svc.GetTranscript(ctx, tenantID, "act_bob_34", meetingID)
	if err != nil || len(bobWS1.Segments) != 4 || bobWS1.Segments[0].Text != "Bob edited segment 0 text." || !strings.Contains(bobWS1.RenderedMarkdown, "Window three exact timestamp.") {
		t.Fatalf("Bob transcript missing edit or overlaid continuations: len=%d err=%v\n%s", len(bobWS1.Segments), err, bobWS1.RenderedMarkdown)
	}

	if _, err := svc.ApplyTranscriptEdit(ctx, tenantID, "act_bob_34", meetingID, TranscriptEditInput{
		ExpectedVersion: bobWS1.RevisionVersion,
		Operation:       "merge_segments",
		SegmentIDs:      []string{bobWS1.Segments[0].ID, bobWS1.Segments[1].ID},
	}); !errors.Is(err, ErrInvalidTranscriptEdit) {
		t.Fatalf("expected ErrInvalidTranscriptEdit on cross-segment merge, got %v", err)
	}

	retInput := RetranscribeMeetingInput{
		AccountID: "acc_alice_34", TenantID: tenantID, OwnerActorID: "act_alice_34", MeetingID: meetingID,
		ConfirmReplaceTranscript: true, IdempotencyKey: "p2-6-retranscribe-replay",
	}
	ret1, err := svc.RetranscribeMeeting(ctx, retInput)
	if err != nil || !ret1.SummaryTriggered || ret1.SummaryStatus != "pending" {
		t.Fatalf("RetranscribeMeeting initial: %+v err=%v", ret1, err)
	}
	retReplay, err := svc.RetranscribeMeeting(ctx, retInput)
	if err != nil || !retReplay.SummaryTriggered || retReplay.SummaryStatus != "pending" || summaryTriggers.Load() != 2 {
		t.Fatalf("retranscribe replay lost summary flags: replay=%+v triggers=%d err=%v", retReplay, summaryTriggers.Load(), err)
	}
}

func TestR3_P1_1AtomicIdempotencyCompletionNeverStucksOnPostCommitFailurePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_r3_p1_1"
		accountID = "acc_r3_p1_1"
		actorID   = "act_r3_p1_1"
		roomID    = "room_r3_p1_1"
		meetingA  = "cap_r3_p1_1_sumfail"
		meetingB  = "cap_r3_p1_1_updfail"
		meetingC  = "cap_r3_p1_1_resume"
		seg0KeyA  = "object_31000000000000000000000000000001"
		seg0KeyB  = "object_31000000000000000000000000000002"
		seg0KeyC  = "object_31000000000000000000000000000003"
		seg1KeyC  = "object_31000000000000000000000000000004"
		seg2KeyC  = "object_31000000000000000000000000000005"
	)
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingA, "vs_r3_p1_1a", seg0KeyA, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingB, "vs_r3_p1_1b", seg0KeyB, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingC, "vs_r3_p1_1c", seg0KeyC, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, actorID, "doc_r3_c1", "dver_r3_c1", seg1KeyC, "audio/wav", "c1.wav")
	seedSlice2AudioDocVersion(t, pool, tenantID, actorID, "doc_r3_c2", "dver_r3_c2", seg2KeyC, "audio/wav", "c2.wav")

	assertReplayCompleted := func(op, key string) {
		t.Helper()
		var state string
		var bodyLen int
		if err := pool.QueryRow(ctx, `
			SELECT state, octet_length(response_body)
			FROM public.command_replays
			WHERE scope=$1 AND operation=$2 AND key=$3
		`, "account:"+accountID, op, key).Scan(&state, &bodyLen); err != nil {
			t.Fatalf("read command_replays (%s/%s): %v", op, key, err)
		}
		if state != "completed" || bodyLen == 0 {
			t.Fatalf("command_replays (%s/%s) state=%q bodyLen=%d, want completed + non-empty body", op, key, state, bodyLen)
		}
	}

	var sttCallsA atomic.Int32
	svcA := New(Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			sttCallsA.Add(1)
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 5000, Text: "Committed despite summary failure."}},
			}, nil
		},
		TriggerSummaryRefresh: func(_ context.Context, _, _, _ string) (string, error) {
			return "", errors.New("memory service 503 unavailable")
		},
	})
	const keyA = "r3-p1-1-summary-fail-01"
	resA1, err := svcA.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingA,
		ConfirmReplaceTranscript: true, IdempotencyKey: keyA,
	})
	if err != nil || resA1.RetranscribeCount != 1 || resA1.SummaryTriggered {
		t.Fatalf("Subcase A initial retranscribe unexpected: res=%+v err=%v", resA1, err)
	}
	assertReplayCompleted("retranscribeMeeting:"+meetingA, keyA)

	retryCtxA, cancelA := context.WithTimeout(ctx, 2*time.Second)
	defer cancelA()
	resA2, err := svcA.RetranscribeMeeting(retryCtxA, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingA,
		ConfirmReplaceTranscript: true, IdempotencyKey: keyA,
	})
	if err != nil || resA2.RevisionVersion != resA1.RevisionVersion || sttCallsA.Load() != 1 {
		t.Fatalf("Subcase A same-key retry failed: res=%+v sttCalls=%d err=%v", resA2, sttCallsA.Load(), err)
	}

	var sttCallsB atomic.Int32
	var updateHookCallsB atomic.Int32
	svcB := New(Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			sttCallsB.Add(1)
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 5000, Text: "Committed despite replay update failure."}},
			}, nil
		},
		TriggerSummaryRefresh: func(_ context.Context, _, _, _ string) (string, error) {
			return "pending", nil
		},
	})
	SetUpdateCompletedReplayBodyHookForTest(svcB, func(_ context.Context, _, _, _ string, _ []byte) error {
		updateHookCallsB.Add(1)
		return errors.New("simulated post-commit DB timeout")
	})

	const keyB = "r3-p1-1-post-update-fail-01"
	resB1, err := svcB.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingB,
		ConfirmReplaceTranscript: true, IdempotencyKey: keyB,
	})
	if err != nil || !resB1.SummaryTriggered || updateHookCallsB.Load() != 1 {
		t.Fatalf("Subcase B initial retranscribe unexpected: res=%+v hookCalls=%d err=%v", resB1, updateHookCallsB.Load(), err)
	}
	assertReplayCompleted("retranscribeMeeting:"+meetingB, keyB)

	retryCtxB, cancelB := context.WithTimeout(ctx, 2*time.Second)
	defer cancelB()
	resB2, err := svcB.RetranscribeMeeting(retryCtxB, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingB,
		ConfirmReplaceTranscript: true, IdempotencyKey: keyB,
	})
	if err != nil || resB2.RevisionVersion != resB1.RevisionVersion || sttCallsB.Load() != 1 {
		t.Fatalf("Subcase B same-key retry failed: res=%+v sttCalls=%d err=%v", resB2, sttCallsB.Load(), err)
	}

	const keyC1 = "r3-p1-1-resume-complete-fail-01"
	const keyC2Start = "r3-p1-1-resume-start-02"
	const keyC2Complete = "r3-p1-1-complete-seg-fail-02"
	resC1, err := svcB.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingC,
		IdempotencyKey: keyC1, Complete: true,
		Audio:              ContinuationAudioMetadata{DocumentVersionID: "dver_r3_c1", DurationMS: 15_000},
		TranscriptSegments: []ContinuationTranscriptUtterance{{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "Resume segment 1 atomic."}},
	})
	if err != nil || !resC1.SummaryRefreshTriggered {
		t.Fatalf("Subcase C1 resume complete failed: res=%+v err=%v", resC1, err)
	}
	assertReplayCompleted("resumeMeetingCapture:"+meetingC, keyC1)

	resC2Start, err := svcB.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingC,
		IdempotencyKey: keyC2Start,
	})
	if err != nil {
		t.Fatalf("Subcase C2 start failed: %v", err)
	}
	resC2Comp, err := svcB.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingC,
		SegmentID: resC2Start.Segment.SegmentID, IdempotencyKey: keyC2Complete,
		Audio:              ContinuationAudioMetadata{DocumentVersionID: "dver_r3_c2", DurationMS: 20_000},
		TranscriptSegments: []ContinuationTranscriptUtterance{{StartOffsetMS: 1000, EndOffsetMS: 6000, SpeakerID: "spk_2", Text: "Resume segment 2 atomic."}},
	})
	if err != nil || !resC2Comp.SummaryRefreshTriggered {
		t.Fatalf("Subcase C2 complete failed: res=%+v err=%v", resC2Comp, err)
	}
	assertReplayCompleted("completeResumedCaptureSegment:"+meetingC+":"+resC2Start.Segment.SegmentID, keyC2Complete)
}

func TestR5ContinuationSourceAuthSubjectParityPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID          = "tenant_r5_p1_2"
		roomID            = "room_r5_p1_2"
		aliceAcc          = "acc_r5_alice"
		aliceAct          = "act_r5_alice"
		bobAcc            = "acc_r5_bob"
		bobAct            = "act_r5_bob"
		capPostRejoinID   = "cap_r5_post_rejoin"
		capPreRejoinID    = "cap_r5_pre_rejoin_cont"
		capPostRejoin2ID  = "cap_r5_post_rejoin_2"
		seg0Key           = "object_50000000000000000000000000000001"
		preRejoinContKey  = "object_50000000000000000000000000000002"
		alicePrivateKey   = "object_50000000000000000000000000000003"
		roomPreRejoinKey  = "object_50000000000000000000000000000004"
		roomPostRejoinKey = "object_50000000000000000000000000000005"
		seg0Post2Key      = "object_50000000000000000000000000000006"
	)

	now := time.Now().UTC()
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $1 || '@example.test', 'hash')`, bobAcc); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Bob', $3)`, bobAct, tenantID, bobAcc); err != nil {
		t.Fatal(err)
	}

	rejoinAt := now.Add(-1 * time.Hour)
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_member_states(room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
		VALUES ($1, $2, $3, 10, 'ep_bob_old')
	`, roomID, bobAct, now.Add(-3*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, 'ep_bob_rejoin')
	`, roomID, tenantID, bobAct, aliceAct, rejoinAt); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_membership_event_floors(membership_epoch_id, room_id, floor_room_seq)
		VALUES ('ep_bob_rejoin', $1, 12)
		ON CONFLICT (membership_epoch_id, room_id) DO UPDATE SET floor_room_seq = EXCLUDED.floor_room_seq
	`, roomID); err != nil {
		t.Fatal(err)
	}

	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, capPreRejoinID, "vs_r5_pre", preRejoinContKey, "", "", now.Add(-2*time.Hour), true)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, capPostRejoinID, "vs_r5_post", seg0Key, "", "", now.Add(-20*time.Minute), true)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, capPostRejoin2ID, "vs_r5_post2", seg0Post2Key, "", "", now.Add(-15*time.Minute), true)

	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, "doc_r5_priv", "dver_r5_priv", alicePrivateKey, "audio/wav", "priv.wav")
	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, "doc_r5_room_pre", "dver_r5_room_pre", roomPreRejoinKey, "audio/wav", "pre.wav", now.Add(-2*time.Hour))
	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, "doc_r5_room_post", "dver_r5_room_post", roomPostRejoinKey, "audio/wav", "post.wav", now.Add(-10*time.Minute))
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status)
		VALUES
			('dcb_r5_pre', $1, 'doc_r5_room_pre', 'room', $2, 'active'),
			('dcb_r5_post', $1, 'doc_r5_room_post', 'room', $2, 'active')
	`, tenantID, roomID); err != nil {
		t.Fatal(err)
	}

	var sttCalls atomic.Int32
	var decodeKeysMu sync.Mutex
	var decodedKeys []string
	svc := New(Config{
		Pool: pool,
		DecodeAudioSegmentSlice: func(_ context.Context, sl AudioSegmentTrimSlice) ([]byte, error) {
			decodeKeysMu.Lock()
			decodedKeys = append(decodedKeys, sl.AudioObjectKey)
			decodeKeysMu.Unlock()
			durMS := sl.LocalEndMS - sl.LocalStartMS
			return bytes.Repeat([]byte{0x11, 0x00}, int(durMS*int64(ExportAudioSampleRate)/1000)), nil
		},
		RetranscribeAudio: func(_ context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 4000, Text: "OK", CaptureSegmentIndex: 0}},
			}, nil
		},
	})

	for _, tc := range []struct {
		name  string
		input ResumeCaptureInput
	}{
		{
			name: "pre_rejoin_capture",
			input: ResumeCaptureInput{
				AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capPostRejoinID,
				IdempotencyKey: "r5-bind-pre-cap", ContinuationCaptureSessionID: capPreRejoinID, Complete: true,
			},
		},
		{
			name: "pre_rejoin_room_doc",
			input: ResumeCaptureInput{
				AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capPostRejoinID,
				IdempotencyKey: "r5-bind-pre-doc", Complete: true,
				Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_r5_room_pre", DurationMS: 10_000},
			},
		},
		{
			name: "alice_private_doc",
			input: ResumeCaptureInput{
				AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capPostRejoinID,
				IdempotencyKey: "r5-bind-priv-doc", Complete: true,
				Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_r5_priv", DurationMS: 10_000},
			},
		},
	} {
		if _, err := svc.ResumeMeetingCapture(ctx, tc.input); !errors.Is(err, ErrForbidden) {
			t.Fatalf("bind (%s): expected ErrForbidden, got %v", tc.name, err)
		}
	}

	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: capPostRejoinID,
		IdempotencyKey: "r5-alice-bind-pre-cap", ContinuationCaptureSessionID: capPreRejoinID, Complete: true,
	}); err != nil {
		t.Fatalf("Alice bind pre-rejoin capture failed: %v", err)
	}

	if _, err := svc.ExportMeetingAudioClip(ctx, ExportAudioClipInput{
		TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capPostRejoinID,
		Ranges: []AudioTrimRange{{StartOffsetMS: 55_000, EndOffsetMS: 65_000}},
	}); !errors.Is(err, ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained for Bob export on pre-rejoin continuation, got %v", err)
	}
	decodeKeysMu.Lock()
	for _, k := range decodedKeys {
		if k == preRejoinContKey {
			t.Fatalf("decoder accessed unauthorized pre-rejoin key %s", k)
		}
	}
	decodeKeysMu.Unlock()

	if expAlice, err := svc.ExportMeetingAudioClip(ctx, ExportAudioClipInput{
		TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: capPostRejoinID,
		Ranges: []AudioTrimRange{{StartOffsetMS: 55_000, EndOffsetMS: 65_000}},
	}); err != nil || expAlice.DurationMS != 10_000 {
		t.Fatalf("Alice export across seg0+seg1 failed: res=%+v err=%v", expAlice, err)
	}

	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capPostRejoinID,
		ConfirmReplaceTranscript: true, IdempotencyKey: "r5-bob-retranscribe-denied",
	}); !errors.Is(err, ErrAudioNotRetained) || sttCalls.Load() != 0 {
		t.Fatalf("expected ErrAudioNotRetained and 0 STT calls for Bob, got err=%v calls=%d", err, sttCalls.Load())
	}

	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: capPostRejoinID,
		ConfirmReplaceTranscript: true, IdempotencyKey: "r5-alice-retranscribe-ok",
	}); err != nil || sttCalls.Load() != 1 {
		t.Fatalf("Alice retranscribe failed: err=%v sttCalls=%d", err, sttCalls.Load())
	}

	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: capPostRejoin2ID,
		IdempotencyKey: "r5-alice-bind-post-doc", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_r5_room_post", DurationMS: 20_000},
	}); err != nil {
		t.Fatalf("Alice bind post-rejoin room doc: %v", err)
	}
	if expBob, err := svc.ExportMeetingAudioClip(ctx, ExportAudioClipInput{
		TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capPostRejoin2ID,
		Ranges: []AudioTrimRange{{StartOffsetMS: 55_000, EndOffsetMS: 65_000}},
	}); err != nil || expBob.DurationMS != 10_000 {
		t.Fatalf("Bob export on authorized post-rejoin room doc failed: res=%+v err=%v", expBob, err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capPostRejoin2ID,
		ConfirmReplaceTranscript: true, IdempotencyKey: "r5-bob-retranscribe-post-ok",
	}); err != nil || sttCalls.Load() != 2 {
		t.Fatalf("Bob retranscribe on authorized post-rejoin room doc failed: err=%v sttCalls=%d", err, sttCalls.Load())
	}
}

func TestR5AudioRetentionStatusSubjectErrorsAndRealAudioResolutionPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID   = "tenant_r5_p2_6"
		roomID     = "room_r5_p2_6"
		aliceAcc   = "acc_r5_p2_6_alice"
		aliceAct   = "act_r5_p2_6_alice"
		bobAcc     = "acc_r5_p2_6_bob"
		bobAct     = "act_r5_p2_6_bob"
		meetingOK  = "cap_r5_p2_6_ok"
		meetingDoc = "cap_r5_p2_6_doconly"
		seg0Key    = "object_53000000000000000000000000000001"
	)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $1 || '@example.test', 'hash')`, bobAcc); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Bob', $3)`, bobAct, tenantID, bobAcc); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES ($1, $2, $3, 'member', $4)`, roomID, tenantID, bobAct, aliceAct); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy) VALUES ($1, $2, '7d'), ($3, $2, 'forever')`, aliceAcc, tenantID, bobAcc); err != nil {
		t.Fatal(err)
	}

	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, meetingOK, "vs_r5_p2_6_ok", seg0Key, "", "", time.Now().UTC().Add(-time.Hour), true)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, meetingDoc, "vs_r5_p2_6_doc", "", "", "", time.Now().UTC().Add(-time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, "doc_r5_md_only", "dver_r5_md_only", "object_53000000000000000000000000000002", "text/markdown", "notes.md")
	if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET document_id='doc_r5_md_only', document_version_id='dver_r5_md_only' WHERE id=$1`, meetingDoc); err != nil {
		t.Fatal(err)
	}

	svc := New(Config{Pool: pool})
	stBob, err := svc.GetAudioRetentionStatus(ctx, tenantID, bobAct, meetingOK)
	if err != nil || stBob.Policy != AudioRetentionPolicy7D || !stBob.AudioRetained || stBob.RetainedSegmentCount != 1 {
		t.Fatalf("expected creator cleanup policy '7d' + retained=1, got %+v err=%v", stBob, err)
	}

	stDoc, err := svc.GetAudioRetentionStatus(ctx, tenantID, aliceAct, meetingDoc)
	if err != nil || stDoc.AudioRetained || stDoc.RetainedSegmentCount != 0 {
		t.Fatalf("bare non-audio document_id falsely reported AudioRetained=true: %+v err=%v", stDoc, err)
	}

	svcMissing := New(Config{
		Pool:              pool,
		AudioObjectExists: func(_ context.Context, _ string) (bool, error) { return false, nil },
	})
	stMissing, err := svcMissing.GetAudioRetentionStatus(ctx, tenantID, aliceAct, meetingOK)
	if err != nil || stMissing.AudioRetained || stMissing.RetainedSegmentCount != 0 {
		t.Fatalf("missing backing object must report AudioRetained=false: st=%+v err=%v", stMissing, err)
	}

	svcErr := New(Config{
		Pool:              pool,
		AudioObjectExists: func(_ context.Context, _ string) (bool, error) { return false, errors.New("storage stat EIO") },
	})
	if _, err := svcErr.GetAudioRetentionStatus(ctx, tenantID, aliceAct, meetingOK); err == nil || !strings.Contains(err.Error(), "storage stat EIO") {
		t.Fatalf("expected storage checker error propagation, got %v", err)
	}

	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := svc.GetAudioRetentionStatus(canceledCtx, tenantID, aliceAct, meetingOK); err == nil {
		t.Fatalf("expected DB/context error propagation, got nil")
	}
}

func TestR5AudioRetentionReconcilesOnCancelAfterFinalExternalDeletePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_r5_p2_7"
		accountID = "acc_r5_p2_7"
		actorID   = "act_r5_p2_7"
		roomID    = "room_r5_p2_7"
		meetingID = "cap_r5_p2_7"
		seg0Key   = "object_54000000000000000000000000000001"
		seg1Key   = "object_54000000000000000000000000000002"
	)
	now := time.Now().UTC()
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	if _, err := pool.Exec(ctx, `INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy) VALUES ($1, $2, '1d')`, accountID, tenantID); err != nil {
		t.Fatal(err)
	}
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingID, "vs_r5_p2_7", seg0Key, "", "", now.Add(-48*time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, actorID, "doc_r5_p2_7_s1", "dver_r5_p2_7_s1", seg1Key, "audio/wav", "s1.wav")

	var (
		mu                    sync.Mutex
		deleteCalls           = make(map[string]int)
		sweepCtx, cancelSweep = context.WithCancel(ctx)
	)
	defer cancelSweep()

	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			deleteCalls[key]++
			totalDeleted := len(deleteCalls)
			mu.Unlock()
			if totalDeleted == 2 {
				cancelSweep()
			}
			return nil
		},
	})

	seg1Res, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: meetingID,
		IdempotencyKey: "r5-p2-7-seg1", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_r5_p2_7_s1", DurationMS: 20_000},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE meeting_capture_segments SET ended_at=$2, updated_at=$2 WHERE id=$1`, seg1Res.Segment.SegmentID, now.Add(-30*time.Hour)); err != nil {
		t.Fatal(err)
	}

	report, sweepErr := svc.SweepAudioRetentionAt(sweepCtx, now)
	if sweepErr != nil || report.Deleted != 1 || report.Failed != 0 {
		t.Fatalf("expected detached reconciliation Deleted=1 Failed=0 err=nil, got report=%+v err=%v", report, sweepErr)
	}

	status, err := svc.GetAudioRetentionStatus(ctx, tenantID, actorID, meetingID)
	if err != nil || status.AudioDeletedAt == nil || status.AudioRetained || status.RetainedSegmentCount != 0 || status.AudioDeletionLastError != "" {
		t.Fatalf("externally deleted audio was stranded as retained: %+v err=%v", status, err)
	}

	report2, sweepErr2 := svc.SweepAudioRetentionAt(ctx, now.Add(time.Hour))
	if sweepErr2 != nil || report2.Evaluated != 0 || report2.Deleted != 0 {
		t.Fatalf("expected 0 candidates on follow-up sweep, got %+v err=%v", report2, sweepErr2)
	}
}

func TestR5RetranscribeRejectsUnreadyTranscriptPreSTTAndCommitTimePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID     = "tenant_r5_p2_8"
		accountID    = "acc_r5_p2_8"
		actorID      = "act_r5_p2_8"
		roomID       = "room_r5_p2_8"
		capNoDoc     = "cap_r5_p2_8_nodoc"
		capRecov     = "cap_r5_p2_8_recov"
		capCommitRac = "cap_r5_p2_8_commit"
	)
	now := time.Now().UTC()
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, capNoDoc, "vs_r5_p2_8_1", "object_55000000000000000000000000000001", "", "", now.Add(-time.Hour), false)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, capRecov, "vs_r5_p2_8_2", "object_55000000000000000000000000000002", "", "", now.Add(-time.Hour), true)
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, capCommitRac, "vs_r5_p2_8_3", "object_55000000000000000000000000000003", "", "", now.Add(-time.Hour), true)

	if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET transcript_recovery_status='running', transcript_recovery_total_ms=60000 WHERE id=$1`, capRecov); err != nil {
		t.Fatal(err)
	}

	var sttCalls atomic.Int32
	svc := New(Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, req RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			if req.CaptureSessionID == capCommitRac {
				if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET transcript_recovery_status='running', transcript_recovery_total_ms=60000 WHERE id=$1`, capCommitRac); err != nil {
					return RetranscribeAudioResult{}, err
				}
			}
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 4000, Text: "Unready commit"}},
			}, nil
		},
	})

	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: capNoDoc,
		ConfirmReplaceTranscript: true, IdempotencyKey: "r5-p2-8-nodoc-1",
	}); !errors.Is(err, ErrMeetingCaptureInProgress) {
		t.Fatalf("expected ErrMeetingCaptureInProgress when transcript doc missing, got %v", err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: capRecov,
		ConfirmReplaceTranscript: true, IdempotencyKey: "r5-p2-8-recov-1",
	}); !errors.Is(err, ErrMeetingCaptureInProgress) {
		t.Fatalf("expected ErrMeetingCaptureInProgress while recovery running, got %v", err)
	}
	if sttCalls.Load() != 0 {
		t.Fatalf("STT ran %d times on unready captures", sttCalls.Load())
	}

	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: capCommitRac,
		ConfirmReplaceTranscript: true, IdempotencyKey: "r5-p2-8-commit-1",
	}); !errors.Is(err, ErrMeetingCaptureInProgress) {
		t.Fatalf("expected ErrMeetingCaptureInProgress at commit time when recovery started mid-flight, got %v", err)
	}
}

// TestF2MainShortRetentionNeverDeletesOtherCreatorForeverContinuationSourcePostgres
// verifies that a main meeting's short retention sweep (e.g. 7d) NEVER deletes
// another creator's independent continuation source capture or room-shared audio
// document whose owner keeps forever (or switches to forever mid-flight), while
// cleanly sweeping the main meeting's own audio and syncing linked segments when
// the source capture itself expires under its own creator's retention policy.
func TestF2MainShortRetentionNeverDeletesOtherCreatorForeverContinuationSourcePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_f2_cross_creator"
		roomID    = "room_f2_shared"
		aliceAcc  = "acc_f2_alice"
		aliceAct  = "act_f2_alice"
		bobAcc    = "acc_f2_bob"
		bobAct    = "act_f2_bob"
		carolAcc  = "acc_f2_carol"
		carolAct  = "act_f2_carol"
		mainCapA  = "cap_f2_main_a"
		bobSrcCap = "cap_f2_bob_src"
		mainCapB  = "cap_f2_main_b"
		carolSrc  = "cap_f2_carol_src"
		mainCapC  = "cap_f2_main_c"
		aliceKeyA = "object_f2000000000000000000000000000001"
		bobSrcKey = "object_f2000000000000000000000000000002"
		aliceKeyB = "object_f2000000000000000000000000000003"
		carolKey  = "object_f2000000000000000000000000000004"
		aliceKeyC = "object_f2000000000000000000000000000005"
		bobDocKey = "object_f2000000000000000000000000000006"
	)

	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	for _, member := range []struct{ acc, act, name string }{
		{bobAcc, bobAct, "Bob"},
		{carolAcc, carolAct, "Carol"},
	} {
		if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $1 || '@example.test', 'hash')`, member.acc); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', $3, $4)`, member.act, tenantID, member.name, member.acc); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES ($1, $2, $3, 'member', $4)`, roomID, tenantID, member.act, aliceAct); err != nil {
			t.Fatal(err)
		}
	}

	// Alice = 7d (expired), Bob = forever, Carol = initially 7d (will switch to forever before sweep).
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ($1, $4, '7d'), ($2, $4, 'forever'), ($3, $4, '7d')
	`, aliceAcc, bobAcc, carolAcc, tenantID); err != nil {
		t.Fatal(err)
	}

	expiredAt := now.Add(-14 * 24 * time.Hour)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, mainCapA, "vs_f2_main_a", aliceKeyA, "", "", expiredAt, true)
	seedSlice2Capture(t, pool, tenantID, roomID, bobAct, bobSrcCap, "vs_f2_bob_src", bobSrcKey, "", "", expiredAt, true)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, mainCapB, "vs_f2_main_b", aliceKeyB, "", "", expiredAt, true)
	seedSlice2Capture(t, pool, tenantID, roomID, carolAct, carolSrc, "vs_f2_carol_src", carolKey, "", "", expiredAt, true)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, mainCapC, "vs_f2_main_c", aliceKeyC, "", "", expiredAt, true)

	// Bob also uploads a room-shared audio document owned by Bob.
	seedSlice2AudioDocVersion(t, pool, tenantID, bobAct, "doc_f2_bob_room", "dver_f2_bob_room", bobDocKey, "audio/wav", "bob-shared.wav", expiredAt)
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status)
		VALUES ('dcb_f2_bob_room', $1, 'doc_f2_bob_room', 'room', $2, 'active')
	`, tenantID, roomID); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	deletedKeys := make(map[string]int)
	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			deletedKeys[key]++
			mu.Unlock()
			return nil
		},
	})

	// Bind Bob's forever capture onto Alice's 7d mainCapA, Carol's capture onto mainCapB, and Bob's room doc onto mainCapC.
	segA, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: mainCapA,
		IdempotencyKey: "f2-bind-bob-src", ContinuationCaptureSessionID: bobSrcCap, Complete: true,
	})
	if err != nil {
		t.Fatalf("bind bobSrcCap onto mainCapA: %v", err)
	}
	segB, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: mainCapB,
		IdempotencyKey: "f2-bind-carol-src", ContinuationCaptureSessionID: carolSrc, Complete: true,
	})
	if err != nil {
		t.Fatalf("bind carolSrc onto mainCapB: %v", err)
	}
	segC, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: mainCapC,
		IdempotencyKey: "f2-bind-bob-doc", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_f2_bob_room", DurationMS: 15_000},
	})
	if err != nil {
		t.Fatalf("bind bob room doc onto mainCapC: %v", err)
	}
	for _, segID := range []string{segA.Segment.SegmentID, segB.Segment.SegmentID, segC.Segment.SegmentID} {
		if _, err := pool.Exec(ctx, `UPDATE meeting_capture_segments SET ended_at=$2, updated_at=$2 WHERE id=$1`, segID, expiredAt.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
	}

	// Subtest 2 setup: Carol switches her retention policy from 7d -> forever before sweep runs.
	if err := updateVoiceRetentionPolicySerialized(ctx, pool, carolAcc, tenantID, AudioRetentionPolicyForever); err != nil {
		t.Fatalf("Carol switch to forever: %v", err)
	}

	report, sweepErr := svc.SweepAudioRetentionAt(ctx, now)
	if sweepErr != nil || report.Deleted != 3 || report.Failed != 0 {
		t.Fatalf("F2 sweep failed: report=%+v err=%v", report, sweepErr)
	}

	mu.Lock()
	gotBobSrc := deletedKeys[bobSrcKey]
	gotCarolSrc := deletedKeys[carolKey]
	gotBobDoc := deletedKeys[bobDocKey]
	gotAliceA := deletedKeys[aliceKeyA]
	gotAliceB := deletedKeys[aliceKeyB]
	gotAliceC := deletedKeys[aliceKeyC]
	mu.Unlock()

	if gotBobSrc != 0 || gotCarolSrc != 0 || gotBobDoc != 0 {
		t.Fatalf("F2 VIOLATION: other creator audio entered delete callback! bobSrc=%d carolSrc=%d bobDoc=%d", gotBobSrc, gotCarolSrc, gotBobDoc)
	}
	if gotAliceA != 1 || gotAliceB != 1 || gotAliceC != 1 {
		t.Fatalf("expected Alice's own 3 main audio objects deleted once each, got A=%d B=%d C=%d", gotAliceA, gotAliceB, gotAliceC)
	}

	// Verify Bob's and Carol's source captures remain intact (audio_deleted_at IS NULL),
	// AND Alice's main meetings are marked deleted while external segment rows stay audio_deleted_at IS NULL!
	for _, srcID := range []string{bobSrcCap, carolSrc} {
		var delAt *time.Time
		if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM capture_sessions WHERE id=$1`, srcID).Scan(&delAt); err != nil {
			t.Fatal(err)
		}
		if delAt != nil {
			t.Fatalf("F2 VIOLATION: source capture %s was marked audio_deleted_at=%v", srcID, delAt)
		}
	}
	for _, mainID := range []string{mainCapA, mainCapB, mainCapC} {
		var delAt *time.Time
		if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM capture_sessions WHERE id=$1`, mainID).Scan(&delAt); err != nil {
			t.Fatal(err)
		}
		if delAt == nil {
			t.Fatalf("expected main capture %s audio_deleted_at set after sweep", mainID)
		}
	}
	for _, segID := range []string{segA.Segment.SegmentID, segB.Segment.SegmentID, segC.Segment.SegmentID} {
		var segDelAt *time.Time
		if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM meeting_capture_segments WHERE id=$1`, segID).Scan(&segDelAt); err != nil {
			t.Fatal(err)
		}
		if segDelAt != nil {
			t.Fatalf("F2 VIOLATION: externally owned continuation segment %s was falsely marked deleted: %v", segID, segDelAt)
		}
	}

	// Now switch Bob's policy to 7d and run a second sweep -> Bob's OWN sweep deletes bobSrcKey,
	// marks bobSrcCap deleted, AND syncs linked continuation segment segA to audio_deleted_at IS NOT NULL!
	if err := updateVoiceRetentionPolicySerialized(ctx, pool, bobAcc, tenantID, AudioRetentionPolicy7D); err != nil {
		t.Fatalf("Bob switch to 7d: %v", err)
	}
	reportBob, errBob := svc.SweepAudioRetentionAt(ctx, now.Add(time.Minute))
	if errBob != nil || reportBob.Deleted != 1 || reportBob.Failed != 0 {
		t.Fatalf("Bob own retention sweep failed: report=%+v err=%v", reportBob, errBob)
	}
	var bobDelAt, segADelAt *time.Time
	if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM capture_sessions WHERE id=$1`, bobSrcCap).Scan(&bobDelAt); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM meeting_capture_segments WHERE id=$1`, segA.Segment.SegmentID).Scan(&segADelAt); err != nil {
		t.Fatal(err)
	}
	if bobDelAt == nil || segADelAt == nil {
		t.Fatalf("expected bobSrcCap (%v) and linked segment segA (%v) to sync deleted cleanly under Bob's own sweep", bobDelAt, segADelAt)
	}
}

// TestF3TwoStepResumeCompletionRevalidatesBoundDocAndRejectsCrossSourceMixPostgres
// verifies that two-step completion (CompleteResumedCaptureSegment) re-validates
// step-1 bound audio sources inside the lock against the current requester even
// when step 2 omits audio fields, rejects unauthorized sources with ErrForbidden
// (403) leaving segment and transcript unchanged, and forbids mixing fields from
// two different sources on the same segment row.
func TestF3TwoStepResumeCompletionRevalidatesBoundDocAndRejectsCrossSourceMixPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID   = "tenant_f3_reval"
		roomID     = "room_f3_shared"
		aliceAcc   = "acc_f3_alice"
		aliceAct   = "act_f3_alice"
		bobAcc     = "acc_f3_bob"
		bobAct     = "act_f3_bob"
		meetingRev = "cap_f3_revoked_bind"
		meetingSw  = "cap_f3_switch_req"
		meetingMix = "cap_f3_cross_mix"
	)

	now := time.Now().UTC()
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $1 || '@example.test', 'hash')`, bobAcc); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Bob', $3)`, bobAct, tenantID, bobAcc); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES ($1, $2, $3, 'member', $4)`, roomID, tenantID, bobAct, aliceAct); err != nil {
		t.Fatal(err)
	}

	seedSlice2Capture(t, pool, tenantID, roomID, bobAct, meetingRev, "vs_f3_rev", "object_f3000000000000000000000000000001", "", "", now.Add(-2*time.Hour), true)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, meetingSw, "vs_f3_sw", "object_f3000000000000000000000000000002", "", "", now.Add(-2*time.Hour), true)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, meetingMix, "vs_f3_mix", "object_f3000000000000000000000000000003", "", "", now.Add(-2*time.Hour), true)

	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, "doc_f3_room", "dver_f3_room", "object_f3000000000000000000000000000004", "audio/wav", "room-bound.wav")
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status)
		VALUES ('dcb_f3_room', $1, 'doc_f3_room', 'room', $2, 'active')
	`, tenantID, roomID); err != nil {
		t.Fatal(err)
	}
	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, "doc_f3_priv", "dver_f3_priv", "object_f3000000000000000000000000000005", "audio/wav", "alice-private.wav")
	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, "doc_f3_other", "dver_f3_other", "object_f3000000000000000000000000000006", "audio/wav", "alice-other.wav")

	svc := New(Config{Pool: pool})

	// Subcase 1: Bob binds room-shared audio doc in step 1 -> room binding revoked -> step 2 omits audio fields -> MUST reject with ErrForbidden and leave DB unchanged!
	step1Rev, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingRev,
		IdempotencyKey: "f3-rev-step1", Complete: false,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_f3_room", DurationMS: 12_000},
	})
	if err != nil {
		t.Fatalf("F3 step 1 (room bound doc): %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE document_context_bindings SET status='suspended', access_epoch = access_epoch + 1 WHERE id='dcb_f3_room'`); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingRev,
		SegmentID: step1Rev.Segment.SegmentID, IdempotencyKey: "f3-rev-step2",
		TranscriptSegments: []ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "MUST_NOT_MERGE_REVOKED"},
		},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("F3 VIOLATION (revoked binding): expected ErrForbidden, got %v", err)
	}
	var segStatusRev string
	if err := pool.QueryRow(ctx, `SELECT status FROM meeting_capture_segments WHERE id=$1`, step1Rev.Segment.SegmentID).Scan(&segStatusRev); err != nil || segStatusRev != "recording" {
		t.Fatalf("F3 VIOLATION: segment row mutated after rejected step 2: status=%q err=%v", segStatusRev, err)
	}
	wsRev, err := svc.GetTranscript(ctx, tenantID, aliceAct, meetingRev)
	if err != nil || strings.Contains(wsRev.RenderedMarkdown, "MUST_NOT_MERGE_REVOKED") {
		t.Fatalf("F3 VIOLATION: transcript mutated after rejected step 2:\n%s", wsRev.RenderedMarkdown)
	}

	// Subcase 2: Alice binds her PRIVATE audio doc in step 1 -> Bob (can read meeting, NOT doc) calls step 2 omitting audio fields -> MUST reject with ErrForbidden and leave DB unchanged!
	step1Sw, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingSw,
		IdempotencyKey: "f3-sw-step1", Complete: false,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_f3_priv", DurationMS: 15_000},
	})
	if err != nil {
		t.Fatalf("F3 step 1 (Alice private doc): %v", err)
	}
	if _, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingSw,
		SegmentID: step1Sw.Segment.SegmentID, IdempotencyKey: "f3-sw-step2-bob",
		TranscriptSegments: []ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_2", Text: "MUST_NOT_MERGE_OTHER_REQ"},
		},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("F3 VIOLATION (other requester without doc access): expected ErrForbidden, got %v", err)
	}
	var segStatusSw string
	if err := pool.QueryRow(ctx, `SELECT status FROM meeting_capture_segments WHERE id=$1`, step1Sw.Segment.SegmentID).Scan(&segStatusSw); err != nil || segStatusSw != "recording" {
		t.Fatalf("F3 VIOLATION: segment row mutated by unauthorized requester: status=%q err=%v", segStatusSw, err)
	}
	wsSw, err := svc.GetTranscript(ctx, tenantID, aliceAct, meetingSw)
	if err != nil || strings.Contains(wsSw.RenderedMarkdown, "MUST_NOT_MERGE_OTHER_REQ") {
		t.Fatalf("F3 VIOLATION: transcript mutated by unauthorized requester:\n%s", wsSw.RenderedMarkdown)
	}

	// Subcase 3: Cross-source mixing on same segment row is forbidden!
	step1Mix, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingMix,
		IdempotencyKey: "f3-mix-step1", Complete: false,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_f3_other", DurationMS: 10_000},
	})
	if err != nil {
		t.Fatalf("F3 step 1 (mix): %v", err)
	}
	if _, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingMix,
		SegmentID: step1Mix.Segment.SegmentID, IdempotencyKey: "f3-mix-step2",
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_f3_priv", DurationMS: 10_000},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("F3 VIOLATION (cross-source mix): expected ErrInvalidInput, got %v", err)
	}
}

// TestF4UnauthorizedContinuationSourceMetadataRedactedOnTranscriptAndResumePostgres
// verifies that when a requester can read a meeting but is NOT authorized for a
// bound continuation source, ALL source metadata (filename, document ID, version
// ID, object key, AudioRetained=false) is completely redacted on BOTH GetTranscript
// and ResumeMeetingCapture/CompleteResumedCaptureSegment responses, while the
// authorized owner still receives full metadata.
func TestF4UnauthorizedContinuationSourceMetadataRedactedOnTranscriptAndResumePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID      = "tenant_f4_redact"
		roomID        = "room_f4_shared"
		aliceAcc      = "acc_f4_alice"
		aliceAct      = "act_f4_alice"
		bobAcc        = "acc_f4_bob"
		bobAct        = "act_f4_bob"
		meetingID     = "cap_f4_main"
		secretFile    = "exec-comp-board-private-2026.wav"
		privDocID     = "doc_f4_secret_priv"
		privVerID     = "dver_f4_secret_priv"
		privObjKey    = "object_f4000000000000000000000000000002"
		bobRoomObjKey = "object_f4000000000000000000000000000003"
	)

	now := time.Now().UTC()
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $1 || '@example.test', 'hash')`, bobAcc); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Bob', $3)`, bobAct, tenantID, bobAcc); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES ($1, $2, $3, 'member', $4)`, roomID, tenantID, bobAct, aliceAct); err != nil {
		t.Fatal(err)
	}

	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, meetingID, "vs_f4_main", "object_f4000000000000000000000000000001", "", "", now.Add(-time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, privDocID, privVerID, privObjKey, "audio/wav", secretFile)
	seedSlice2AudioDocVersion(t, pool, tenantID, bobAct, "doc_f4_bob_seg2", "dver_f4_bob_seg2", bobRoomObjKey, "audio/wav", "bob-continuation.wav")
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status)
		VALUES ('dcb_f4_bob_seg2', $1, 'doc_f4_bob_seg2', 'room', $2, 'active')
	`, tenantID, roomID); err != nil {
		t.Fatal(err)
	}

	svc := New(Config{Pool: pool})
	seg1Res, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		IdempotencyKey: "f4-alice-bind-priv", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: privVerID, DurationMS: 20_000},
		TranscriptSegments: []ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 4000, SpeakerID: "spk_1", Text: "Continuation line."},
		},
	})
	if err != nil {
		t.Fatalf("Alice bind private audio doc: %v", err)
	}
	if seg1Res.Segment.AudioFilename != secretFile || seg1Res.Segment.AudioDocumentID != privDocID || seg1Res.Segment.AudioVersionID != privVerID || !seg1Res.Segment.AudioRetained {
		t.Fatalf("owner Alice missing expected metadata on resume response: %+v", seg1Res.Segment)
	}

	// Owner Alice receives full metadata on GetTranscript.
	aliceWS, err := svc.GetTranscript(ctx, tenantID, aliceAct, meetingID)
	if err != nil || len(aliceWS.CaptureSegments) != 2 {
		t.Fatalf("Alice GetTranscript: len=%d err=%v", len(aliceWS.CaptureSegments), err)
	}
	aliceSeg1 := aliceWS.CaptureSegments[1]
	if aliceSeg1.AudioFilename != secretFile || aliceSeg1.AudioDocumentID != privDocID || aliceSeg1.AudioVersionID != privVerID || aliceSeg1.AudioObjectKey != privObjKey || !aliceSeg1.AudioRetained {
		t.Fatalf("owner Alice missing expected metadata on GetTranscript: %+v", aliceSeg1)
	}

	assertRedacted := func(label string, seg CaptureSegmentSummary) {
		t.Helper()
		if seg.AudioFilename != "" || seg.AudioDocumentID != "" || seg.AudioVersionID != "" || seg.AudioObjectKey != "" || seg.AudioRetained {
			t.Fatalf("F4 METADATA LEAK (%s): expected all source metadata redacted for unauthorized Bob, got %+v", label, seg)
		}
	}

	// Peer Bob receives fully redacted segment 1 metadata on GetTranscript,
	// and is strictly forbidden from resuming Alice's meeting!
	bobWS, err := svc.GetTranscript(ctx, tenantID, bobAct, meetingID)
	if err != nil || len(bobWS.CaptureSegments) != 2 {
		t.Fatalf("Bob GetTranscript: len=%d err=%v", len(bobWS.CaptureSegments), err)
	}
	assertRedacted("bob_get_transcript", bobWS.CaptureSegments[1])

	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingID,
		IdempotencyKey: "f4-bob-noncreator-denied", Complete: false,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-creator Bob ResumeMeetingCapture on Alice meeting expected ErrForbidden, got %v", err)
	}

	// On Bob's OWN meeting, when an earlier room-shared segment's room binding is
	// revoked, Bob's ResumeMeetingCapture & CompleteResumedCaptureSegment STILL
	// redact segment 1's unauthorized metadata!
	const (
		bobMeetingID   = "cap_f4_bob_main"
		revokedDocID   = "doc_f4_revoked_room"
		revokedVerID   = "dver_f4_revoked_room"
		revokedObjKey  = "object_f4000000000000000000000000000005"
		revokedSecFile = "alice-room-revoked-secret.wav"
	)
	seedSlice2Capture(t, pool, tenantID, roomID, bobAct, bobMeetingID, "vs_f4_bob_main", "object_f4000000000000000000000000000004", "", "", now.Add(-time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, revokedDocID, revokedVerID, revokedObjKey, "audio/wav", revokedSecFile)
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status)
		VALUES ('dcb_f4_revoked_room', $1, $2, 'room', $3, 'active')
	`, tenantID, revokedDocID, roomID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: bobMeetingID,
		IdempotencyKey: "f4-bob-own-seg1", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: revokedVerID, DurationMS: 10_000},
	}); err != nil {
		t.Fatalf("Bob bind room-shared doc on own meeting: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE document_context_bindings SET status='suspended', access_epoch = access_epoch + 1 WHERE id='dcb_f4_revoked_room'`); err != nil {
		t.Fatal(err)
	}

	bobResumeStart, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: bobMeetingID,
		IdempotencyKey: "f4-bob-seg2-start", Complete: false,
	})
	if err != nil || len(bobResumeStart.CaptureSegments) != 3 {
		t.Fatalf("Bob resume start: len=%d err=%v", len(bobResumeStart.CaptureSegments), err)
	}
	assertRedacted("bob_resume_start", bobResumeStart.CaptureSegments[1])

	bobResumeComp, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: bobMeetingID,
		SegmentID: bobResumeStart.Segment.SegmentID, IdempotencyKey: "f4-bob-seg2-complete",
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_f4_bob_seg2", DurationMS: 10_000},
	})
	if err != nil || len(bobResumeComp.CaptureSegments) != 3 {
		t.Fatalf("Bob resume complete: len=%d err=%v", len(bobResumeComp.CaptureSegments), err)
	}
	assertRedacted("bob_resume_complete", bobResumeComp.CaptureSegments[1])
	if bobResumeComp.CaptureSegments[2].AudioFilename != "bob-continuation.wav" {
		t.Fatalf("Bob should still see his own segment 2 metadata: %+v", bobResumeComp.CaptureSegments[2])
	}

	// Even after segment 1 is marked audio_deleted_at IS NOT NULL, unauthorized Bob STILL receives redacted metadata!
	if _, err := pool.Exec(ctx, `UPDATE meeting_capture_segments SET audio_deleted_at=now() WHERE id=$1`, seg1Res.Segment.SegmentID); err != nil {
		t.Fatal(err)
	}
	bobWSAfterDel, err := svc.GetTranscript(ctx, tenantID, bobAct, meetingID)
	if err != nil || len(bobWSAfterDel.CaptureSegments) != 2 {
		t.Fatalf("Bob GetTranscript after delete: len=%d err=%v", len(bobWSAfterDel.CaptureSegments), err)
	}
	assertRedacted("bob_get_transcript_after_delete", bobWSAfterDel.CaptureSegments[1])
}

// TestF7NonAudioMarkdownRowsNeverStarveRetentionSweepBatchPostgres verifies that
// 200+ older expired Markdown-only (non-audio document_version_id) captures NEVER
// occupy the LIMIT 200 retention batch or starve a newer expired real audio capture.
func TestF7NonAudioMarkdownRowsNeverStarveRetentionSweepBatchPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_f7_starve"
		accountID = "acc_f7_user"
		actorID   = "act_f7_user"
		roomID    = "room_f7_user"
		realCapID = "cap_f7_real_audio"
		realKey   = "object_f7000000000000000000000000000099"
	)
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ($1, $2, '1d')
	`, accountID, tenantID); err != nil {
		t.Fatal(err)
	}

	// Seed 205 older expired Markdown-only captures (> DefaultAudioRetentionSweepBatch = 200!).
	for i := range 205 {
		cid := fmt.Sprintf("cap_f7_md_%03d", i)
		docID := fmt.Sprintf("doc_f7_md_%03d", i)
		verID := fmt.Sprintf("dver_f7_md_%03d", i)
		mdKey := fmt.Sprintf("object_f7aa%028x", i+1)
		createdAt := now.Add(-time.Duration(300-i) * 24 * time.Hour)
		seedSlice2Capture(t, pool, tenantID, roomID, actorID, cid, "vs_"+cid, "", "", "", createdAt, true)
		seedSlice2AudioDocVersion(t, pool, tenantID, actorID, docID, verID, mdKey, "text/markdown", fmt.Sprintf("notes-%03d.md", i), createdAt)
		if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET document_id=$2, document_version_id=$3 WHERE id=$1`, cid, docID, verID); err != nil {
			t.Fatal(err)
		}
	}

	// Seed 1 newer expired real audio recording.
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, realCapID, "vs_f7_real", realKey, "", "", now.Add(-48*time.Hour), true)

	var deleted []string
	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			deleted = append(deleted, key)
			return nil
		},
	})

	report, err := svc.SweepAudioRetentionAt(ctx, now)
	if err != nil {
		t.Fatalf("F7 sweep failed: %v (report=%+v)", err, report)
	}
	if report.Deleted != 1 || report.Failed != 0 || report.Evaluated != 1 || len(deleted) != 1 || deleted[0] != realKey {
		t.Fatalf("F7 STARVATION DETECTED: expected Evaluated=1 Deleted=1 key=%s, got report=%+v deleted=%v", realKey, report, deleted)
	}
	var delAt *time.Time
	if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM capture_sessions WHERE id=$1`, realCapID).Scan(&delAt); err != nil || delAt == nil {
		t.Fatalf("F7 newer expired real audio capture was not marked deleted: delAt=%v err=%v", delAt, err)
	}
}

// TestF8PostFinalDeleteReconciliationPreservesNewlyStartedContinuationSegmentPostgres
// verifies that if the original retention transaction rolls back after deleting
// the last audio object and a brand-new recording continuation segment starts
// before detached reconciliation acquires locks, reconciliation records partial
// progress ONLY (never marking the new segment or main meeting deleted), lets
// the new continuation segment complete cleanly, and never re-deletes previously
// deleted keys on a subsequent sweep.
func TestF8PostFinalDeleteReconciliationPreservesNewlyStartedContinuationSegmentPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_f8_reconcile"
		accountID = "acc_f8_alice"
		actorID   = "act_f8_alice"
		roomID    = "room_f8_alice"
		meetingID = "cap_f8_main"
		seg0Key   = "object_f8000000000000000000000000000001"
		seg1Key   = "object_f8000000000000000000000000000002"
	)
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	seedSlice1ActorRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ($1, $2, '1d')
	`, accountID, tenantID); err != nil {
		t.Fatal(err)
	}
	seedSlice2Capture(t, pool, tenantID, roomID, actorID, meetingID, "vs_f8_main", seg0Key, "", "", now.Add(-48*time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, actorID, "doc_f8_seg1", "dver_f8_seg1", seg1Key, "audio/wav", "f8-seg1.wav")

	var (
		mu                    sync.Mutex
		deleteCalls           = make(map[string]int)
		sweepCtx, cancelSweep = context.WithCancel(ctx)
		startedSegID          string
		hookResumeErr         error
	)
	defer cancelSweep()

	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			deleteCalls[key]++
			mu.Unlock()
			if key == seg0Key {
				// Last target object deleted, then cancel original sweep tx right before commit.
				cancelSweep()
			}
			return nil
		},
	})

	// At the exact sync point after original tx rollback (locks released) and BEFORE
	// detached reconciliation acquires locks, start a brand-new recording continuation segment!
	SetAudioRetentionBeforeReconcileHookForTest(svc, func(capID string) {
		if capID != meetingID {
			return
		}
		res, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
			AccountID:      accountID,
			TenantID:       tenantID,
			OwnerActorID:   actorID,
			MeetingID:      meetingID,
			IdempotencyKey: "f8-start-new-seg-in-window",
			Complete:       false,
		})
		hookResumeErr = err
		if err == nil {
			startedSegID = res.Segment.SegmentID
		}
	})

	report1, sweepErr1 := svc.SweepAudioRetentionAt(sweepCtx, now)
	if hookResumeErr != nil || startedSegID == "" {
		t.Fatalf("F8 hook ResumeMeetingCapture failed: segID=%q err=%v", startedSegID, hookResumeErr)
	}
	if sweepErr1 == nil || report1.Deleted != 0 || report1.Failed != 1 {
		t.Fatalf("F8 expected reconciliation to record partial progress only (Deleted=0 Failed=1), got report=%+v err=%v", report1, sweepErr1)
	}

	// Assert main meeting is NOT prematurely marked all-deleted, new segment is NOT marked deleted,
	// and seg0Key IS persisted in audio_deleted_object_keys!
	var mainDelAt, seg1DelAt *time.Time
	var seg1Status string
	var deletedKeysJSON []byte
	if err := pool.QueryRow(ctx, `SELECT audio_deleted_at, audio_deleted_object_keys FROM capture_sessions WHERE id=$1`, meetingID).Scan(&mainDelAt, &deletedKeysJSON); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT status, audio_deleted_at FROM meeting_capture_segments WHERE id=$1`, startedSegID).Scan(&seg1Status, &seg1DelAt); err != nil {
		t.Fatal(err)
	}
	if mainDelAt != nil {
		t.Fatalf("F8 VIOLATION: main meeting was prematurely marked audio_deleted_at=%v while new segment %s active", mainDelAt, startedSegID)
	}
	if seg1Status != "recording" || seg1DelAt != nil {
		t.Fatalf("F8 VIOLATION: newly started continuation segment corrupted: status=%q audio_deleted_at=%v", seg1Status, seg1DelAt)
	}
	if !strings.Contains(string(deletedKeysJSON), seg0Key) {
		t.Fatalf("F8 expected seg0Key persisted in audio_deleted_object_keys, got %s", string(deletedKeysJSON))
	}

	// Clear the test hook and verify the newly started continuation segment can complete cleanly!
	SetAudioRetentionBeforeReconcileHookForTest(svc, nil)
	compRes, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		SegmentID:      startedSegID,
		IdempotencyKey: "f8-complete-new-seg",
		Audio:          ContinuationAudioMetadata{DocumentVersionID: "dver_f8_seg1", DurationMS: 25_000},
		TranscriptSegments: []ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 8000, SpeakerID: "spk_1", Text: "Completed cleanly after reconciliation!"},
		},
	})
	if err != nil || compRes.Segment.Status != "finalized" || compRes.MergedTranscriptSegments != 1 {
		t.Fatalf("F8 VIOLATION: newly started continuation segment failed to complete: res=%+v err=%v", compRes, err)
	}

	// Backdate segment 1 past retention window and run a clean sweep ->
	// seg0Key MUST NOT be re-deleted, seg1Key deletes once, and main meeting marks all-deleted cleanly!
	if _, err := pool.Exec(ctx, `UPDATE meeting_capture_segments SET ended_at=$2, updated_at=$2 WHERE id=$1`, startedSegID, now.Add(-30*time.Hour)); err != nil {
		t.Fatal(err)
	}
	report2, sweepErr2 := svc.SweepAudioRetentionAt(ctx, now.Add(2*time.Hour))
	if sweepErr2 != nil || report2.Deleted != 1 || report2.Failed != 0 {
		t.Fatalf("F8 follow-up sweep failed: report=%+v err=%v", report2, sweepErr2)
	}
	mu.Lock()
	seg0Calls := deleteCalls[seg0Key]
	seg1Calls := deleteCalls[seg1Key]
	mu.Unlock()
	if seg0Calls != 1 || seg1Calls != 1 {
		t.Fatalf("F8 VIOLATION: expected seg0 deleted once (not re-deleted) and seg1 deleted once, got seg0=%d seg1=%d", seg0Calls, seg1Calls)
	}
	if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM capture_sessions WHERE id=$1`, meetingID).Scan(&mainDelAt); err != nil || mainDelAt == nil {
		t.Fatalf("F8 expected main meeting marked deleted after follow-up sweep, got %v err=%v", mainDelAt, err)
	}
}
