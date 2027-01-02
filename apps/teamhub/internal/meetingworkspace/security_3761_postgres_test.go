package meetingworkspace

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func seedSecurity3761Member(t *testing.T, pool *pgxpool.Pool, tenantID, roomID, accID, actID, name, addedBy string) {
	t.Helper()
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $1 || '@example.test', 'hash') ON CONFLICT (id) DO NOTHING`, accID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', $3, $4) ON CONFLICT (id) DO NOTHING`, actID, tenantID, name, accID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id) VALUES ($1, $2, $3, 'member', $4) ON CONFLICT DO NOTHING`, roomID, tenantID, actID, addedBy); err != nil {
		t.Fatal(err)
	}
}

func TestSecurity3761P1_1ExportAudioClipInt64OverflowAndByteCapPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "ten_sec3761_p1_1"
		aliceAcc  = "acc_sec3761_p1_1"
		aliceAct  = "act_sec3761_p1_1"
		roomID    = "rm_sec3761_p1_1"
		meetingID = "cap_sec3761_p1_1"
		seg0Key   = "object_1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a01"
	)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, meetingID, "vs_sec3761_p1_1", seg0Key, "", "", time.Now().UTC().Add(-time.Hour), true)

	var decoderCalls atomic.Int32
	svc := New(Config{
		Pool: pool,
		DecodeAudioSegmentSlice: func(_ context.Context, sl AudioSegmentTrimSlice) ([]byte, error) {
			decoderCalls.Add(1)
			return bytes.Repeat([]byte{0x11, 0x00}, int((sl.LocalEndMS-sl.LocalStartMS)*int64(ExportAudioSampleRate)/1000)), nil
		},
	})

	// Exact signed int64 overflow bypass payload: [0,1], [0, MaxInt64], + 181 x [0, 10000].
	overflowRanges := make([]AudioTrimRange, 0, 183)
	overflowRanges = append(overflowRanges,
		AudioTrimRange{StartOffsetMS: 0, EndOffsetMS: 1},
		AudioTrimRange{StartOffsetMS: 0, EndOffsetMS: math.MaxInt64},
	)
	for range 181 {
		overflowRanges = append(overflowRanges, AudioTrimRange{StartOffsetMS: 0, EndOffsetMS: 10_000})
	}
	if _, err := svc.ExportMeetingAudioClip(ctx, ExportAudioClipInput{
		TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID, Ranges: overflowRanges,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("P1-1 overflow payload expected ErrInvalidInput, got %v", err)
	}
	if decoderCalls.Load() != 0 {
		t.Fatalf("P1-1 overflow payload invoked decoder %d times, want 0", decoderCalls.Load())
	}

	// Single range exceeding MaxExportAudioTotalMS.
	if _, err := svc.ExportMeetingAudioClip(ctx, ExportAudioClipInput{
		TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		Ranges: []AudioTrimRange{{StartOffsetMS: 0, EndOffsetMS: MaxExportAudioTotalMS + 1}},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("P1-1 over-limit single range expected ErrInvalidInput, got %v", err)
	}

	// Cumulative decoded PCM byte ceiling inside decode loop catches oversized decoder output.
	svcOversized := New(Config{
		Pool: pool,
		DecodeAudioSegmentSlice: func(_ context.Context, _ AudioSegmentTrimSlice) ([]byte, error) {
			return make([]byte, (MaxExportAudioTotalMS*ExportAudioSampleRate*2/1000)+2), nil
		},
	})
	if _, err := svcOversized.ExportMeetingAudioClip(ctx, ExportAudioClipInput{
		TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		Ranges: []AudioTrimRange{{StartOffsetMS: 0, EndOffsetMS: 1_000}},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("P1-1 oversized decoded PCM expected ErrInvalidInput, got %v", err)
	}
}

func TestSecurity3761P1_2ASegmentHijackASRPoisoningAndPrivateDocLockoutPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID   = "ten_sec3761_p1_2a"
		roomID     = "rm_sec3761_p1_2a"
		aliceAcc   = "acc_sec3761_2a_alice"
		aliceAct   = "act_sec3761_2a_alice"
		bobAcc     = "acc_sec3761_2a_bob"
		bobAct     = "act_sec3761_2a_bob"
		meetingID  = "cap_sec3761_2a"
		seg0Key    = "object_2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a01"
		aliceKey1  = "object_2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a02"
		bobPrivKey = "object_2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a03"
	)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSecurity3761Member(t, pool, tenantID, roomID, bobAcc, bobAct, "Bob", aliceAct)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, meetingID, "vs_sec3761_2a", seg0Key, "", "", time.Now().UTC().Add(-time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, "doc_sec3761_2a_alice", "dver_sec3761_2a_alice", aliceKey1, "audio/wav", "alice-seg1.wav")
	seedSlice2AudioDocVersion(t, pool, tenantID, bobAct, "doc_sec3761_2a_bob_priv", "dver_sec3761_2a_bob_priv", bobPrivKey, "audio/wav", "bob-private.wav")

	var sttCalls atomic.Int32
	svc := New(Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, req RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances: []RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "Clean retranscribed seg 0", CaptureSegmentIndex: 0},
					{StartOffsetMS: 61000, EndOffsetMS: 66000, SpeakerID: "spk_1", Text: "Clean retranscribed seg 1", CaptureSegmentIndex: 1},
				},
			}, nil
		},
	})

	// Alice starts segment 1 without binding audio yet (normal step 1).
	started, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		IdempotencyKey: "sec3761-2a-alice-start", Complete: false,
	})
	if err != nil {
		t.Fatalf("Alice ResumeMeetingCapture start: %v", err)
	}

	// Bob attempts to hijack Alice's active segment with forged ASR utterances -> MUST fail with ErrForbidden!
	if _, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingID,
		SegmentID: started.Segment.SegmentID, IdempotencyKey: "sec3761-2a-bob-hijack",
		TranscriptSegments: []ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 4000, SpeakerID: "spk_1", Text: "FORGED_ASR_POISON_BY_BOB"},
		},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("P1-2A VIOLATION: Bob hijack of Alice segment got err=%v, want ErrForbidden", err)
	}

	// Alice's transcript remains unpoisoned and Alice completes her segment cleanly.
	wsBefore, err := svc.GetTranscript(ctx, tenantID, aliceAct, meetingID)
	if err != nil || strings.Contains(wsBefore.RenderedMarkdown, "FORGED_ASR_POISON_BY_BOB") {
		t.Fatalf("P1-2A VIOLATION: forged ASR leaked into transcript: err=%v\n%s", err, wsBefore.RenderedMarkdown)
	}

	completed, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		SegmentID: started.Segment.SegmentID, IdempotencyKey: "sec3761-2a-alice-complete",
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_sec3761_2a_alice", DurationMS: 20_000},
		TranscriptSegments: []ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "Alice authentic continuation."},
		},
	})
	if err != nil || completed.Segment.Status != "finalized" {
		t.Fatalf("Alice complete segment failed: res=%+v err=%v", completed, err)
	}

	// Bob (non-creator) tries to bind his private non-room-bound audio doc onto Alice's meeting -> MUST fail with ErrForbidden!
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingID,
		IdempotencyKey: "sec3761-2a-bob-priv-bind", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_sec3761_2a_bob_priv", DurationMS: 10_000},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("P1-2A VIOLATION: non-creator Bob bound private audio doc unreadable to Alice, got err=%v want ErrForbidden", err)
	}

	// Alice retranscribes cleanly with both segments retained.
	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		ConfirmReplaceTranscript: true, IdempotencyKey: "sec3761-2a-alice-retranscribe",
	}); err != nil || sttCalls.Load() != 1 {
		t.Fatalf("Alice retranscribe after rejected hijack failed: err=%v sttCalls=%d", err, sttCalls.Load())
	}
}

func TestSecurity3761P1_2BStaleAndNonCreatorRecordingNeverLocksRetentionOrCreatorPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID   = "ten_sec3761_p1_2b"
		roomID     = "rm_sec3761_p1_2b"
		aliceAcc   = "acc_sec3761_2b_alice"
		aliceAct   = "act_sec3761_2b_alice"
		bobAcc     = "acc_sec3761_2b_bob"
		bobAct     = "act_sec3761_2b_bob"
		capDontSav = "cap_sec3761_2b_dontsave"
		capForever = "cap_sec3761_2b_forever"
		capStaleDS = "cap_sec3761_2b_staleds"
		capBobMain = "cap_sec3761_2b_bobmain"
		keyDontSav = "object_2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b01"
		keyForever = "object_2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b02"
		keyStaleDS = "object_2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b03"
		keyBobMain = "object_2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b04"
		keyAliceS1 = "object_2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b05"
	)
	now := time.Now().UTC()
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSecurity3761Member(t, pool, tenantID, roomID, bobAcc, bobAct, "Bob", aliceAct)
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ($1, $3, 'dont_save'), ($2, $3, 'forever')
	`, aliceAcc, bobAcc, tenantID); err != nil {
		t.Fatal(err)
	}

	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, capDontSav, "vs_2b_ds", keyDontSav, "", "", now.Add(-10*time.Minute), true)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, capStaleDS, "vs_2b_stale", keyStaleDS, "", "", now.Add(-6*time.Hour), true)
	seedSlice2Capture(t, pool, tenantID, roomID, bobAct, capBobMain, "vs_2b_bob", keyBobMain, "", "", now.Add(-10*time.Minute), true)

	// Separate creator with 'forever' for resume/retranscribe eviction checks.
	const (
		carolAcc = "acc_sec3761_2b_carol"
		carolAct = "act_sec3761_2b_carol"
	)
	seedSecurity3761Member(t, pool, tenantID, roomID, carolAcc, carolAct, "Carol", aliceAct)
	if _, err := pool.Exec(ctx, `INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy) VALUES ($1, $2, 'forever')`, carolAcc, tenantID); err != nil {
		t.Fatal(err)
	}
	seedSlice2Capture(t, pool, tenantID, roomID, carolAct, capForever, "vs_2b_for", keyForever, "", "", now.Add(-time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, carolAct, "doc_2b_carol_s1", "dver_2b_carol_s1", keyAliceS1, "audio/wav", "carol-s1.wav")

	var mu sync.Mutex
	deletedKeys := map[string]bool{}
	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			deletedKeys[key] = true
			mu.Unlock()
			return nil
		},
		RetranscribeAudio: func(_ context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 5000, Text: "Retranscribed OK", CaptureSegmentIndex: 0}},
			}, nil
		},
	})

	// 1. Non-creator Bob is rejected with ErrForbidden when attempting to start
	// a segment directly on Alice's dont_save capture, while a legacy non-creator
	// recording row plus a cross-meeting reference on Bob's own capture still
	// never block Alice's dont_save cleanup.
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capDontSav,
		IdempotencyKey: "sec3761-2b-bob-sabotage-direct", Complete: false,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-creator Bob direct resume start expected ErrForbidden, got %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO meeting_capture_segments(
			id, tenant_id, owner_actor_id, meeting_capture_session_id, segment_index,
			status, timeline_offset_ms, duration_ms, transcript_segments, started_at, updated_at
		) VALUES (
			'mcseg_legacy_2b_ds', $1, $2, $3, 1, 'recording', 60000, 0, '[]'::jsonb, $4, $4
		)
	`, tenantID, bobAct, capDontSav, now); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capBobMain,
		IdempotencyKey: "sec3761-2b-bob-sabotage-ref", ContinuationCaptureSessionID: capDontSav, Complete: false,
	}); err != nil {
		t.Fatalf("Bob referencing resume start: %v", err)
	}

	// 2. Alice also starts an abandoned complete:false segment on capStaleDS and backdates it past DefaultActiveCaptureSegmentTTL.
	staleSeg, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: capStaleDS,
		IdempotencyKey: "sec3761-2b-alice-abandoned", Complete: false,
	})
	if err != nil {
		t.Fatalf("Alice abandoned start: %v", err)
	}
	// While fresh, Alice's own recording segment defers capStaleDS sweep, while Bob's non-creator segments MUST NOT block capDontSav!
	rep1, err := svc.SweepAudioRetentionAt(ctx, now)
	if err != nil {
		t.Fatalf("first sweep err: %v", err)
	}
	mu.Lock()
	dsDeleted := deletedKeys[keyDontSav]
	staleDeletedEarly := deletedKeys[keyStaleDS]
	mu.Unlock()
	if !dsDeleted {
		t.Fatalf("P1-2B VIOLATION: non-creator Bob recording segment blocked Alice dont_save cleanup (report=%+v)", rep1)
	}
	if staleDeletedEarly {
		t.Fatalf("fresh creator recording segment should defer dont_save until TTL expires")
	}

	// Backdate Alice's abandoned segment past DefaultActiveCaptureSegmentTTL -> sweep reclaims & deletes capStaleDS!
	if _, err := pool.Exec(ctx, `
		UPDATE meeting_capture_segments SET started_at=$2, updated_at=$2 WHERE id=$1
	`, staleSeg.Segment.SegmentID, now.Add(-DefaultActiveCaptureSegmentTTL-10*time.Minute)); err != nil {
		t.Fatal(err)
	}
	rep2, err := svc.SweepAudioRetentionAt(ctx, now)
	if err != nil {
		t.Fatalf("second sweep err: %v", err)
	}
	mu.Lock()
	staleDeletedAfterTTL := deletedKeys[keyStaleDS]
	mu.Unlock()
	if !staleDeletedAfterTTL {
		t.Fatalf("P1-2B VIOLATION: expired creator recording segment permanently blocked dont_save sweep (report=%+v)", rep2)
	}

	// 3. Non-creator Bob is rejected with ErrForbidden on Carol's forever meeting,
	// AND legacy non-creator recording rows still never lock creator Carol out of
	// RetranscribeMeeting or ResumeMeetingCapture!
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capForever,
		IdempotencyKey: "sec3761-2b-bob-lock-carol-1", Complete: false,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-creator Bob resume on Carol meeting expected ErrForbidden, got %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO meeting_capture_segments(
			id, tenant_id, owner_actor_id, meeting_capture_session_id, segment_index,
			status, timeline_offset_ms, duration_ms, transcript_segments, started_at, updated_at
		) VALUES (
			'mcseg_legacy_2b_carol_1', $1, $2, $3, 1, 'recording', 60000, 0, '[]'::jsonb, $4, $4
		)
	`, tenantID, bobAct, capForever, now); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: carolAcc, TenantID: tenantID, OwnerActorID: carolAct, MeetingID: capForever,
		ConfirmReplaceTranscript: true, IdempotencyKey: "sec3761-2b-carol-retranscribe",
	}); err != nil {
		t.Fatalf("P1-2B VIOLATION: legacy non-creator segment locked creator Carol out of RetranscribeMeeting: %v", err)
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO meeting_capture_segments(
			id, tenant_id, owner_actor_id, meeting_capture_session_id, segment_index,
			status, timeline_offset_ms, duration_ms, transcript_segments, started_at, updated_at
		) VALUES (
			'mcseg_legacy_2b_carol_2', $1, $2, $3, 1, 'recording', 60000, 0, '[]'::jsonb, $4, $4
		)
	`, tenantID, bobAct, capForever, now); err != nil {
		t.Fatal(err)
	}
	carolRes, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: carolAcc, TenantID: tenantID, OwnerActorID: carolAct, MeetingID: capForever,
		IdempotencyKey: "sec3761-2b-carol-resume-ok", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_2b_carol_s1", DurationMS: 15_000},
	})
	if err != nil || carolRes.Segment.SegmentIndex != 1 {
		t.Fatalf("P1-2B VIOLATION: legacy non-creator segment locked creator Carol out of ResumeMeetingCapture: res=%+v err=%v", carolRes, err)
	}
}

func TestSecurity3761P1_3DurationAndOffsetInt64OverflowBoundsPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "ten_sec3761_p1_3"
		aliceAcc  = "acc_sec3761_p1_3"
		aliceAct  = "act_sec3761_p1_3"
		roomID    = "rm_sec3761_p1_3"
		meetingID = "cap_sec3761_p1_3"
		seriesID  = "cal_sec3761_p1_3"
		seg0Key   = "object_3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a01"
	)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, meetingID, "vs_sec3761_p1_3", seg0Key, seriesID, "", time.Now().UTC().Add(-time.Hour), true)

	svc := New(Config{Pool: pool})

	// 3A: Huge duration_ms (5e18) rejected cleanly with ErrInvalidInput (400), never poisoning SUM::bigint!
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		IdempotencyKey: "sec3761-3a-huge-dur", Complete: true,
		Audio: ContinuationAudioMetadata{DurationMS: 5_000_000_000_000_000_000},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("P1-3A huge duration_ms expected ErrInvalidInput, got %v", err)
	}

	// 3B: Near-MaxInt64 utterance offsets rejected cleanly with ErrInvalidInput (400), never hitting SQLSTATE 23514!
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		IdempotencyKey: "sec3761-3b-max-offset", Complete: true,
		TranscriptSegments: []ContinuationTranscriptUtterance{
			{StartOffsetMS: math.MaxInt64 - 10, EndOffsetMS: math.MaxInt64, SpeakerID: "spk_1", Text: "Overflow test"},
		},
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("P1-3B near-MaxInt64 offset expected ErrInvalidInput, got %v", err)
	}

	// Series history query stays 100% healthy (zero SQLSTATE 22003).
	page, err := svc.GetSeriesHistory(ctx, tenantID, aliceAct, seriesID, "", 10)
	if err != nil || len(page.Items) != 1 {
		t.Fatalf("GetSeriesHistory after rejected overflow probes failed: items=%d err=%v", len(page.Items), err)
	}
}

func TestSecurity3761P1_4SweepVsConcurrentResumeNoTOCTOUOrDeadlockPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID = "ten_sec3761_p1_4"
		roomID   = "rm_sec3761_p1_4"
		aliceAcc = "acc_sec3761_4_alice"
		aliceAct = "act_sec3761_4_alice"
		bobAcc   = "acc_sec3761_4_bob"
		bobAct   = "act_sec3761_4_bob"
	)
	now := time.Now().UTC()
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSecurity3761Member(t, pool, tenantID, roomID, bobAcc, bobAct, "Bob", aliceAct)
	// Alice=forever (main meetings stay retained), Bob=dont_save (continuation source captures are due for sweep!).
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ($1, $3, 'forever'), ($2, $3, 'dont_save')
	`, aliceAcc, bobAcc, tenantID); err != nil {
		t.Fatal(err)
	}

	var (
		mu          sync.Mutex
		deletedKeys = map[string]bool{}
	)
	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			deletedKeys[key] = true
			mu.Unlock()
			return nil
		},
	})

	isPGDeadlock := func(err error) bool {
		var pgErr *pgconn.PgError
		return errors.As(err, &pgErr) && pgErr.Code == "40P01"
	}

	const iterations = 16
	for i := range iterations {
		// Alternate ID ordering so BOTH mainID < contID and contID < mainID are stressed!
		var mainID, contID string
		if i%2 == 0 {
			mainID = fmt.Sprintf("cap_4_a_main_%02d", i)
			contID = fmt.Sprintf("cap_4_z_cont_%02d", i)
		} else {
			mainID = fmt.Sprintf("cap_4_z_main_%02d", i)
			contID = fmt.Sprintf("cap_4_a_cont_%02d", i)
		}
		mainKey := fmt.Sprintf("object_41%030x", i+1)
		contKey := fmt.Sprintf("object_42%030x", i+1)

		seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, mainID, "vs_"+mainID, mainKey, "", "", now.Add(-time.Hour), true)
		seedSlice2Capture(t, pool, tenantID, roomID, bobAct, contID, "vs_"+contID, contKey, "", "", now.Add(-time.Hour), true)

		twoStep := i%4 >= 2
		var preSegID string
		if twoStep {
			st, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
				AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: mainID,
				IdempotencyKey: fmt.Sprintf("sec3761-4-step1-%02d", i), ContinuationCaptureSessionID: contID, Complete: false,
			})
			if err != nil {
				t.Fatalf("iter %d step1: %v", i, err)
			}
			preSegID = st.Segment.SegmentID
		}

		start := make(chan struct{})
		var wg sync.WaitGroup
		var sweepErr, resumeErr error

		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, sweepErr = svc.SweepAudioRetentionAt(ctx, now)
		}()
		go func() {
			defer wg.Done()
			<-start
			if twoStep {
				_, resumeErr = svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
					AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: mainID,
					SegmentID: preSegID, IdempotencyKey: fmt.Sprintf("sec3761-4-step2-%02d", i),
				})
			} else {
				_, resumeErr = svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
					AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: mainID,
					IdempotencyKey: fmt.Sprintf("sec3761-4-one-%02d", i), ContinuationCaptureSessionID: contID, Complete: true,
				})
			}
		}()
		close(start)
		wg.Wait()

		if isPGDeadlock(sweepErr) || isPGDeadlock(resumeErr) {
			t.Fatalf("P1-4 DEADLOCK (40P01) on iter %d: sweepErr=%v resumeErr=%v", i, sweepErr, resumeErr)
		}
		if sweepErr != nil {
			t.Fatalf("iter %d sweepErr: %v", i, sweepErr)
		}
		if resumeErr != nil && !errors.Is(resumeErr, ErrForbidden) && !errors.Is(resumeErr, ErrAudioNotRetained) {
			t.Fatalf("iter %d unexpected resumeErr: %v", i, resumeErr)
		}

		// INVARIANT: Never have a finalized segment with audio_deleted_at IS NULL pointing at a deleted object!
		var danglingCount int
		if err := pool.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM meeting_capture_segments seg
			JOIN capture_sessions cont ON cont.id = seg.continuation_capture_session_id
			WHERE seg.meeting_capture_session_id = $1
			  AND seg.status = 'finalized'
			  AND seg.audio_deleted_at IS NULL
			  AND cont.audio_deleted_at IS NOT NULL
		`, mainID).Scan(&danglingCount); err != nil {
			t.Fatal(err)
		}
		if danglingCount > 0 {
			t.Fatalf("P1-4 TOCTOU VIOLATION on iter %d (main=%s cont=%s): finalized segment has audio_deleted_at IS NULL while cont audio deleted", i, mainID, contID)
		}
		mu.Lock()
		objWasDeleted := deletedKeys[contKey]
		mu.Unlock()
		if objWasDeleted {
			var liveRefCount int
			if err := pool.QueryRow(ctx, `
				SELECT COUNT(*)
				FROM meeting_capture_segments
				WHERE meeting_capture_session_id = $1
				  AND continuation_capture_session_id = $2
				  AND status = 'finalized'
				  AND audio_deleted_at IS NULL
			`, mainID, contID).Scan(&liveRefCount); err != nil {
				t.Fatal(err)
			}
			if liveRefCount > 0 {
				t.Fatalf("P1-4 TOCTOU VIOLATION on iter %d: object %s deleted yet finalized segment still claims audio_deleted_at IS NULL", i, contKey)
			}
		}
	}
}

func TestSecurity3761P1_6EnterpriseSuspendedOffboardedAuthZPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID   = "ten_sec3761_p1_6"
		roomID     = "rm_sec3761_p1_6"
		suspAcc    = "acc_sec3761_6_susp"
		suspAct    = "act_sec3761_6_susp"
		nullAccAct = "act_sec3761_6_nullacc"
		misAcc     = "acc_sec3761_6_mis"
		misAct     = "act_sec3761_6_mis"
		otherAcc   = "acc_sec3761_6_other"
		capID      = "cap_sec3761_6"
	)
	seedSlice1ActorRoom(t, pool, tenantID, suspAcc, suspAct, "SuspendedUser", roomID)
	seedSlice2Capture(t, pool, tenantID, roomID, suspAct, capID, "vs_sec3761_6", "object_6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a01", "cal_sec3761_6", "", time.Now().UTC().Add(-time.Hour), true)

	// Seed a Personal Wiki contact page owned by suspAct to prove Probe 4A cannot leak it or call LLM.
	if _, err := pool.Exec(ctx, `
		INSERT INTO personal_wikis(id, tenant_id, owner_actor_id)
		VALUES ('wiki_sec3761_6', $1, $2)
	`, tenantID, suspAct); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ('doc_sec3761_6_wiki', $1, 'Secret Executive Contact', 'markdown', $2, 'human', $2, 'human', 'active')
	`, tenantID, suspAct); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, wiki_id, status, role)
		VALUES ('bind_doc_sec3761_6_wiki', $1, 'doc_sec3761_6_wiki', 'wiki_page', 'wiki_sec3761_6', 'active', 'viewer')
	`, tenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_wiki_pages(tenant_id, wiki_id, page_key, document_id)
		VALUES ($1, 'wiki_sec3761_6', 'contacts/secret-exec.md', 'doc_sec3761_6_wiki')
	`, tenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_texts(document_id, tenant_id, source_kind, source_id, status, search_text, markdown, markdown_sha256)
		VALUES ('doc_sec3761_6_wiki', $1, 'native_body', 'seq:1', 'ready', 'CONFIDENTIAL_WIKI_DOSSIER_4A', 'CONFIDENTIAL_WIKI_DOSSIER_4A', repeat('a', 64))
	`, tenantID); err != nil {
		t.Fatal(err)
	}

	// Suspend suspAct via enterprise_memberships.
	if _, err := pool.Exec(ctx, `
		INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name)
		VALUES ('org_sec3761_6', $1, 'org-sec3761-6', 'Sec 3761 Org')
	`, tenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status)
		VALUES ('em_sec3761_6_susp', 'org_sec3761_6', $1, $2, $3, 'member', 'suspended')
	`, tenantID, suspAcc, suspAct); err != nil {
		t.Fatal(err)
	}

	// Probe 4A: fresh GeneratePreMeetingBrief MUST return ErrForbidden, 0 LLM calls, 0 DB rows!
	synth := &stubPreBriefSynthesizer{}
	svc := New(Config{Pool: pool, PreBriefLocalSynthesizer: synth})
	if _, err := svc.GeneratePreMeetingBrief(ctx, GeneratePreBriefInput{
		AccountID:        suspAcc,
		TenantID:         tenantID,
		OwnerActorID:     suspAct,
		CalendarSeriesID: "cal_sec3761_6",
		MeetingTitle:     "Suspended Brief Probe",
		Attendees:        []string{"Secret Executive Contact"},
		LocalOnly:        true,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("P1-6A Probe 4A expected ErrForbidden for suspended actor fresh pre-brief, got %v", err)
	}
	if synth.calls.Load() != 0 {
		t.Fatalf("P1-6A Probe 4A violated: LLM synthesizer called %d times for suspended actor", synth.calls.Load())
	}
	var briefCount int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM meeting_pre_briefs WHERE tenant_id=$1 AND owner_actor_id=$2`, tenantID, suspAct).Scan(&briefCount); err != nil || briefCount != 0 {
		t.Fatalf("P1-6A Probe 4A violated: persisted %d meeting_pre_briefs rows for suspended actor (err=%v)", briefCount, err)
	}

	// Probe C3: actor_id-scoped suspension with NULL account_id AND mismatched account_id!
	const otherAcc2 = "acc_sec3761_6_other2"
	if _, err := pool.Exec(ctx, `
		INSERT INTO accounts(id, email, password_hash)
		VALUES ($1, $1 || '@example.test', 'hash'), ($2, $2 || '@example.test', 'hash'), ($3, $3 || '@example.test', 'hash')
	`, misAcc, otherAcc, otherAcc2); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, account_id)
		VALUES ($1, $3, 'human', 'NullAccActor', NULL), ($2, $3, 'human', 'MismatchAccActor', $4)
	`, nullAccAct, misAct, tenantID, misAcc); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'member', $5), ($1, $2, $4, 'member', $5)
	`, roomID, tenantID, nullAccAct, misAct, suspAct); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied, offboarded_at)
		VALUES ('em_sec3761_6_null', 'org_sec3761_6', $1, $4, $2, 'member', 'suspended', true, NULL),
		       ('em_sec3761_6_mis', 'org_sec3761_6', $1, $5, $3, 'member', 'offboarded', false, now())
	`, tenantID, nullAccAct, misAct, otherAcc, otherAcc2); err != nil {
		t.Fatal(err)
	}

	q := store.New(pool)
	for _, tc := range []struct {
		name    string
		actorID string
	}{
		{"null_account_id_actor_scoped_suspended", nullAccAct},
		{"mismatched_account_id_actor_scoped_offboarded", misAct},
	} {
		if _, err := svc.GetMemo(ctx, tenantID, tc.actorID, capID); !errors.Is(err, ErrNotFound) {
			t.Fatalf("P1-6B Probe C3 (%s) AuthorizeMeetingWorkspaceCapture expected ErrNotFound, got %v", tc.name, err)
		}
		if _, err := q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{
			ID: capID, TenantID: tenantID, OwnerActorID: tc.actorID,
		}); err == nil {
			t.Fatalf("P1-6B Probe C3 (%s) ForceMarkCaptureQuickNotesPending unexpectedly succeeded", tc.name)
		}
	}
}

func TestSecurity3761P2HardeningAllFiveItemsPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID  = "ten_sec3761_p2"
		roomID    = "rm_sec3761_p2"
		aliceAcc  = "acc_sec3761_p2_alice"
		aliceAct  = "act_sec3761_p2_alice"
		bobAcc    = "acc_sec3761_p2_bob"
		bobAct    = "act_sec3761_p2_bob"
		meetingID = "cap_sec3761_p2_main"
		seg0Key   = "object_7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a01"
	)
	now := time.Now().UTC()
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSecurity3761Member(t, pool, tenantID, roomID, bobAcc, bobAct, "Bob", aliceAct)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, meetingID, "vs_sec3761_p2", seg0Key, "cal_p2_orig", "", now.Add(-time.Hour), true)

	// P2-1: Retranscribe lease-preemption cancellation maps to ErrIdempotencyInProgress (409), never raw context.Canceled (500).
	t.Run("P2_1_retranscribe_lease_preemption_maps_to_409", func(t *testing.T) {
		entered := make(chan struct{})
		svc := New(Config{
			Pool: pool,
			RetranscribeAudio: func(workCtx context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
				close(entered)
				<-workCtx.Done()
				return RetranscribeAudioResult{}, fmt.Errorf("provider interrupted: %w", workCtx.Err())
			},
		})
		svc.preBrief.idemStaleTTL = 150 * time.Millisecond
		svc.preBrief.idemRenewInterval = 40 * time.Millisecond

		errCh := make(chan error, 1)
		go func() {
			_, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
				AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
				ConfirmReplaceTranscript: true, IdempotencyKey: "sec3761-p2-1-lease-loss",
			})
			errCh <- err
		}()
		<-entered
		// Preempt the reservation token so the next heartbeat triggers ErrIdempotencyOwnershipLost.
		if _, err := pool.Exec(ctx, `
			UPDATE command_replays
			SET resource_id = 'mpb_res_replacement_owner'
			WHERE operation = $1 AND key = 'sec3761-p2-1-lease-loss' AND state = 'reserved'
		`, "retranscribeMeeting:"+meetingID); err != nil {
			t.Fatal(err)
		}
		gotErr := <-errCh
		if !errors.Is(gotErr, ErrIdempotencyInProgress) {
			t.Fatalf("P2-1 VIOLATION: lease preemption returned %v, want ErrIdempotencyInProgress", gotErr)
		}
	})

	// P2-2: Concurrent target_meeting_id deletion during GeneratePreMeetingBrief maps SQLSTATE 23503 to ErrNotFound (404).
	t.Run("P2_2_pre_brief_deleted_target_maps_23503_to_404", func(t *testing.T) {
		const targetCap = "cap_sec3761_p2_target"
		const priorCap = "cap_sec3761_p2_prior"
		seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, priorCap, "vs_p2_prior", "object_7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b01", "cal_p2_2_series", `{"title":"Prior","sections":[{"heading":"H","bullets":["B"]}]}`, now.Add(-2*time.Hour), true)
		seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, targetCap, "vs_p2_target", "object_7b7b7b7b7b7b7b7b7b7b7b7b7b7b7b02", "cal_p2_2_series", "", now.Add(-10*time.Minute), true)

		synth := &stubPreBriefSynthesizer{
			fn: func(callCtx context.Context, _ int32, _ PreBriefSynthesisRequest) (PreBriefSynthesisOutput, error) {
				if _, err := pool.Exec(callCtx, `DELETE FROM capture_sessions WHERE id = $1`, targetCap); err != nil {
					return PreBriefSynthesisOutput{}, err
				}
				return PreBriefSynthesisOutput{
					Headline:        "Deleted Target Brief",
					Sections:        []PreBriefSection{{Heading: "S", Bullets: []string{"B"}}},
					SuggestedAgenda: []string{"Agenda"},
				}, nil
			},
		}
		svc := New(Config{Pool: pool, PreBriefLocalSynthesizer: synth})
		if _, err := svc.GeneratePreMeetingBrief(ctx, GeneratePreBriefInput{
			AccountID:        aliceAcc,
			TenantID:         tenantID,
			OwnerActorID:     aliceAct,
			CalendarSeriesID: "cal_p2_2_series",
			TargetMeetingID:  targetCap,
			LocalOnly:        true,
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("P2-2 VIOLATION: deleted target_meeting_id during synthesis returned %v, want ErrNotFound", err)
		}
	})

	// P2-3: Non-creator Bob cannot mutate shared calendar_series_id or bump shared retranscribe_count.
	t.Run("P2_3_non_creator_cannot_mutate_shared_series_or_retranscribe_count", func(t *testing.T) {
		svc := New(Config{
			Pool: pool,
			RetranscribeAudio: func(_ context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
				return RetranscribeAudioResult{
					STTProvider: "local",
					Utterances:  []RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 4000, Text: "Bob private retranscribe"}},
				}, nil
			},
		})
		if _, err := svc.SetMeetingSeries(ctx, tenantID, bobAct, meetingID, "cal_bob_hijacked"); !errors.Is(err, ErrForbidden) {
			t.Fatalf("P2-3 VIOLATION: non-creator SetMeetingSeries returned %v, want ErrForbidden", err)
		}
		var seriesAfter string
		if err := pool.QueryRow(ctx, `SELECT calendar_series_id FROM capture_sessions WHERE id=$1`, meetingID).Scan(&seriesAfter); err != nil || seriesAfter != "cal_p2_orig" {
			t.Fatalf("P2-3 VIOLATION: calendar_series_id mutated to %q (err=%v)", seriesAfter, err)
		}
		if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
			AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingID,
			ConfirmReplaceTranscript: true, IdempotencyKey: "sec3761-p2-3-bob-ret",
		}); err != nil {
			t.Fatalf("Bob private RetranscribeMeeting failed: %v", err)
		}
		var sharedCount int32
		var lastRetAt *time.Time
		if err := pool.QueryRow(ctx, `SELECT retranscribe_count, last_retranscribed_at FROM capture_sessions WHERE id=$1`, meetingID).Scan(&sharedCount, &lastRetAt); err != nil {
			t.Fatal(err)
		}
		if sharedCount != 0 || lastRetAt != nil {
			t.Fatalf("P2-3 VIOLATION: non-creator retranscribe mutated shared metadata: count=%d lastAt=%v", sharedCount, lastRetAt)
		}
	})

	// P2-4: Seg 0 swept under dont_save while external seg 1 stays retained -> audio_retained=true AND export seg 1 works!
	t.Run("P2_4_partial_retention_reconciles_audio_retained_and_exports_seg1", func(t *testing.T) {
		const (
			dsMain = "cap_sec3761_p2_4_main"
			bobSrc = "cap_sec3761_p2_4_bobsrc"
			dsKey  = "object_7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c01"
			bobKey = "object_7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c02"
		)
		if _, err := pool.Exec(ctx, `
			INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
			VALUES ($1, $3, 'dont_save'), ($2, $3, 'forever')
			ON CONFLICT (account_id, tenant_id) DO UPDATE SET audio_retention_policy = EXCLUDED.audio_retention_policy
		`, aliceAcc, bobAcc, tenantID); err != nil {
			t.Fatal(err)
		}
		seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, dsMain, "vs_p2_4_m", dsKey, "", "", now.Add(-time.Hour), true)
		seedSlice2Capture(t, pool, tenantID, roomID, bobAct, bobSrc, "vs_p2_4_b", bobKey, "", "", now.Add(-time.Hour), true)

		var deletedKeys []string
		svc := New(Config{
			Pool: pool,
			DeleteAudioObject: func(_ context.Context, key string) error {
				deletedKeys = append(deletedKeys, key)
				return nil
			},
			DecodeAudioSegmentSlice: func(_ context.Context, sl AudioSegmentTrimSlice) ([]byte, error) {
				return bytes.Repeat([]byte{0x22, 0x00}, int((sl.LocalEndMS-sl.LocalStartMS)*int64(ExportAudioSampleRate)/1000)), nil
			},
		})
		if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
			AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: dsMain,
			IdempotencyKey: "sec3761-p2-4-link", ContinuationCaptureSessionID: bobSrc, Complete: true,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.SweepAudioRetentionAt(ctx, now); err != nil {
			t.Fatal(err)
		}
		st, err := svc.GetAudioRetentionStatus(ctx, tenantID, aliceAct, dsMain)
		if err != nil {
			t.Fatal(err)
		}
		if !st.AudioRetained || st.RetainedSegmentCount != 1 || st.AudioDeletedAt == nil {
			t.Fatalf("P2-4 VIOLATION: AudioRetained=%t RetainedSegmentCount=%d AudioDeletedAt=%v (want true, 1, non-nil)", st.AudioRetained, st.RetainedSegmentCount, st.AudioDeletedAt)
		}
		// Exporting seg 0 must still fail with ErrAudioNotRetained.
		if _, err := svc.ExportMeetingAudioClip(ctx, ExportAudioClipInput{
			TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: dsMain,
			Ranges: []AudioTrimRange{{StartOffsetMS: 0, EndOffsetMS: 5_000}},
		}); !errors.Is(err, ErrAudioNotRetained) {
			t.Fatalf("P2-4 expected ErrAudioNotRetained for swept seg 0, got %v", err)
		}
		// Exporting retained seg 1 [60s, 70s) MUST succeed!
		clip, err := svc.ExportMeetingAudioClip(ctx, ExportAudioClipInput{
			TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: dsMain,
			Ranges: []AudioTrimRange{{StartOffsetMS: 60_000, EndOffsetMS: 70_000}},
		})
		if err != nil || clip.DurationMS != 10_000 || len(clip.Slices) != 1 || clip.Slices[0].SegmentIndex != 1 {
			t.Fatalf("P2-4 VIOLATION: export of retained seg 1 failed: clip=%+v err=%v", clip, err)
		}
	})

	// P2-5: AutoPrepareMeetingBriefs persisted in UpdatePreferencesAgent & included with DefaultFolderID in version hashes.
	t.Run("P2_5_preferences_agent_and_state_version_hashes", func(t *testing.T) {
		ts := now.UTC()
		pTrue := WorkspacePreferences{AutoSummarizeMeetings: true, AutoPrepareMeetingBriefs: true, DefaultTemplateID: "auto", DefaultLengthMode: LengthModeStandard, UpdatedAt: &ts}
		pFalse := pTrue
		pFalse.AutoPrepareMeetingBriefs = false
		if PreferencesStateVersion(pTrue) == PreferencesStateVersion(pFalse) {
			t.Fatalf("P2-5 VIOLATION: PreferencesStateVersion ignored AutoPrepareMeetingBriefs")
		}

		d1 := &SeriesTemplateDefault{CalendarSeriesID: "cal_hash", TemplateID: "auto", LengthMode: LengthModeStandard, DefaultFolderID: "fld_1", UpdatedAt: ts}
		d2 := *d1
		d2.DefaultFolderID = "fld_2"
		if SeriesDefaultStateVersion("cal_hash", d1) == SeriesDefaultStateVersion("cal_hash", &d2) {
			t.Fatalf("P2-5 VIOLATION: SeriesDefaultStateVersion ignored DefaultFolderID")
		}

		svc := New(Config{Pool: pool})
		autoFalse := false
		savedFalse, err := svc.UpdatePreferencesAgent(ctx, UpdatePreferencesAgentInput{
			OwnerAccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct,
			Update: UpdatePreferencesInput{AutoPrepareMeetingBriefs: &autoFalse},
		})
		if err != nil || savedFalse.AutoPrepareMeetingBriefs {
			t.Fatalf("P2-5 VIOLATION: UpdatePreferencesAgent(auto_prepare=false) got %+v err=%v", savedFalse, err)
		}
		reRead, err := svc.GetPreferencesAgent(ctx, tenantID, aliceAct)
		if err != nil || reRead.AutoPrepareMeetingBriefs {
			t.Fatalf("P2-5 VIOLATION: persisted AutoPrepareMeetingBriefs did not stay false: %+v err=%v", reRead, err)
		}
		autoTrue := true
		savedTrue, err := svc.UpdatePreferencesAgent(ctx, UpdatePreferencesAgentInput{
			OwnerAccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct,
			Update:               UpdatePreferencesInput{AutoPrepareMeetingBriefs: &autoTrue},
			ExpectedStateVersion: PreferencesStateVersion(reRead),
		})
		if err != nil || !savedTrue.AutoPrepareMeetingBriefs {
			t.Fatalf("P2-5 VIOLATION: UpdatePreferencesAgent(auto_prepare=true) got %+v err=%v", savedTrue, err)
		}
	})
}
