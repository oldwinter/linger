package meetingworkspace

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestSecurity3799P1_BNonCreatorZeroAudioResumeCaptureBlockedPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID   = "ten_sec3799_p1b"
		roomID     = "rm_sec3799_p1b"
		aliceAcc   = "acc_sec3799_p1b_alice"
		aliceAct   = "act_sec3799_p1b_alice"
		bobAcc     = "acc_sec3799_p1b_bob"
		bobAct     = "act_sec3799_p1b_bob"
		meetingID  = "cap_sec3799_p1b_main"
		seg0Key    = "object_b1b1b1b1b1b1b1b1b1b1b1b1b1b1b101"
		aliceKey1  = "object_b1b1b1b1b1b1b1b1b1b1b1b1b1b1b102"
		bobRoomKey = "object_b1b1b1b1b1b1b1b1b1b1b1b1b1b1b103"
	)
	now := time.Now().UTC()
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSecurity3761Member(t, pool, tenantID, roomID, bobAcc, bobAct, "Bob", aliceAct)
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, meetingID, "vs_sec3799_p1b", seg0Key, "", "", now.Add(-time.Hour), true)
	seedSlice2AudioDocVersion(t, pool, tenantID, aliceAct, "doc_3799_p1b_alice", "dver_3799_p1b_alice", aliceKey1, "audio/wav", "alice-cont.wav")
	seedSlice2AudioDocVersion(t, pool, tenantID, bobAct, "doc_3799_p1b_bob", "dver_3799_p1b_bob", bobRoomKey, "audio/wav", "bob-room.wav")
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status)
		VALUES ('dcb_3799_p1b_bob', $1, 'doc_3799_p1b_bob', 'room', $2, 'active')
	`, tenantID, roomID); err != nil {
		t.Fatal(err)
	}

	var sttCalls atomic.Int32
	svc := New(Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, _ RetranscribeAudioRequest) (RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			return RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 4000, SpeakerID: "spk_1", Text: "Clean retranscribed line", CaptureSegmentIndex: 0}},
			}, nil
		},
	})

	var origEndOffset int64
	if err := pool.QueryRow(ctx, `SELECT COALESCE(transcript_end_offset_ms, 0) FROM capture_sessions WHERE id=$1`, meetingID).Scan(&origEndOffset); err != nil {
		t.Fatal(err)
	}

	// 1. Non-creator Bob attempts zero-audio complete:true poisoning + 24h timeline exhaustion (30x loop!).
	for i := range 30 {
		if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
			AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingID,
			IdempotencyKey: fmt.Sprintf("sec3799-p1b-bob-poison-%02d", i),
			Complete:       true,
			Audio:          ContinuationAudioMetadata{DurationMS: MaxContinuationSegmentDurationMS},
			TranscriptSegments: []ContinuationTranscriptUtterance{
				{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "FORGED_ZERO_AUDIO_POISON_3799"},
			},
		}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("P1-B VIOLATION (iter %d): non-creator zero-audio complete:true got err=%v, want ErrForbidden", i, err)
		}
	}

	// 2. Non-creator Bob with complete:false or with a room-bound audio doc ALSO returns ErrForbidden.
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingID,
		IdempotencyKey: "sec3799-p1b-bob-start-false", Complete: false,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("P1-B VIOLATION: non-creator complete:false got err=%v, want ErrForbidden", err)
	}
	if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingID,
		IdempotencyKey: "sec3799-p1b-bob-room-audio", Complete: true,
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_3799_p1b_bob", DurationMS: 10_000},
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("P1-B VIOLATION: non-creator room-audio resume got err=%v, want ErrForbidden", err)
	}

	// Verify 0 segments, 0 poisoned transcript rows, 0 timeline quota consumed.
	var segCount, poisonedCount int
	var curEndOffset int64
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM meeting_capture_segments WHERE meeting_capture_session_id=$1`, meetingID).Scan(&segCount); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM voice_transcript_segments WHERE capture_session_id=$1 AND text LIKE '%FORGED_ZERO_AUDIO_POISON_3799%'`, meetingID).Scan(&poisonedCount); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT COALESCE(transcript_end_offset_ms, 0) FROM capture_sessions WHERE id=$1`, meetingID).Scan(&curEndOffset); err != nil {
		t.Fatal(err)
	}
	if segCount != 0 || poisonedCount != 0 || curEndOffset != origEndOffset {
		t.Fatalf("P1-B VIOLATION: DB mutated by rejected non-creator calls: segCount=%d poisoned=%d endOffset=%d (orig=%d)", segCount, poisonedCount, curEndOffset, origEndOffset)
	}

	// Creator Alice's transcript is untouched, RetranscribeMeeting succeeds, and creator ResumeMeetingCapture succeeds!
	ws, err := svc.GetTranscript(ctx, tenantID, aliceAct, meetingID)
	if err != nil || strings.Contains(ws.RenderedMarkdown, "FORGED_ZERO_AUDIO_POISON_3799") {
		t.Fatalf("creator transcript polluted: err=%v\n%s", err, ws.RenderedMarkdown)
	}
	if _, err := svc.RetranscribeMeeting(ctx, RetranscribeMeetingInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		ConfirmReplaceTranscript: true, IdempotencyKey: "sec3799-p1b-alice-retranscribe",
	}); err != nil || sttCalls.Load() != 1 {
		t.Fatalf("creator RetranscribeMeeting failed after rejected non-creator attacks: err=%v calls=%d", err, sttCalls.Load())
	}
	started, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		IdempotencyKey: "sec3799-p1b-alice-start", Complete: false,
	})
	if err != nil {
		t.Fatalf("creator ResumeMeetingCapture start failed: %v", err)
	}
	if _, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: meetingID,
		SegmentID: started.Segment.SegmentID, IdempotencyKey: "sec3799-p1b-bob-complete",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("non-creator CompleteResumedCaptureSegment got err=%v, want ErrForbidden", err)
	}
	completed, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
		AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: meetingID,
		SegmentID: started.Segment.SegmentID, IdempotencyKey: "sec3799-p1b-alice-complete",
		Audio: ContinuationAudioMetadata{DocumentVersionID: "dver_3799_p1b_alice", DurationMS: 15_000},
	})
	if err != nil || completed.Segment.Status != "finalized" {
		t.Fatalf("creator CompleteResumedCaptureSegment failed: res=%+v err=%v", completed, err)
	}
}

func TestSecurity3799P1_CContinuationCyclePreventionSerialAndConcurrentPostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID = "ten_sec3799_p1c_cycle"
		roomID   = "rm_sec3799_p1c_cycle"
		aliceAcc = "acc_sec3799_p1c_alice"
		aliceAct = "act_sec3799_p1c_alice"
		bobAcc   = "acc_sec3799_p1c_bob"
		bobAct   = "act_sec3799_p1c_bob"
		carolAcc = "acc_sec3799_p1c_carol"
		carolAct = "act_sec3799_p1c_carol"
	)
	now := time.Now().UTC()
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSecurity3761Member(t, pool, tenantID, roomID, bobAcc, bobAct, "Bob", aliceAct)
	seedSecurity3761Member(t, pool, tenantID, roomID, carolAcc, carolAct, "Carol", aliceAct)

	svc := New(Config{Pool: pool})
	isPGDeadlock := func(err error) bool {
		var pgErr *pgconn.PgError
		return errors.As(err, &pgErr) && pgErr.Code == "40P01"
	}

	// 1. Serial self-loop, 2-cycle (A <-> B), 3-cycle (A -> B -> C -> A), and two-step cycle rejection.
	t.Run("serial_1_2_3_and_two_step_cycles_rejected", func(t *testing.T) {
		seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, "cap_3799_s_a", "vs_3799_s_a", "object_c1000000000000000000000000000001", "", "", now.Add(-time.Hour), true)
		seedSlice2Capture(t, pool, tenantID, roomID, bobAct, "cap_3799_s_b", "vs_3799_s_b", "object_c1000000000000000000000000000002", "", "", now.Add(-time.Hour), true)
		seedSlice2Capture(t, pool, tenantID, roomID, carolAct, "cap_3799_s_c", "vs_3799_s_c", "object_c1000000000000000000000000000003", "", "", now.Add(-time.Hour), true)

		// Self-loop: A -> A
		if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
			AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: "cap_3799_s_a",
			IdempotencyKey: "sec3799-serial-self", ContinuationCaptureSessionID: "cap_3799_s_a", Complete: true,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("self-loop A->A expected ErrInvalidInput, got %v", err)
		}

		// Link A -> B (valid), then B -> A (2-cycle -> rejected!)
		if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
			AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: "cap_3799_s_a",
			IdempotencyKey: "sec3799-serial-ab", ContinuationCaptureSessionID: "cap_3799_s_b", Complete: true,
		}); err != nil {
			t.Fatalf("link A->B: %v", err)
		}
		if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
			AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: "cap_3799_s_b",
			IdempotencyKey: "sec3799-serial-ba", ContinuationCaptureSessionID: "cap_3799_s_a", Complete: true,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("2-cycle B->A expected ErrInvalidInput, got %v", err)
		}

		// Two-step 2-cycle: Bob starts recording segment on B, then tries to complete with A -> rejected!
		bobStart, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
			AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: "cap_3799_s_b",
			IdempotencyKey: "sec3799-serial-b-step1", Complete: false,
		})
		if err != nil {
			t.Fatalf("Bob step1 on B: %v", err)
		}
		if _, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
			AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: "cap_3799_s_b",
			SegmentID: bobStart.Segment.SegmentID, IdempotencyKey: "sec3799-serial-b-step2-cycle",
			ContinuationCaptureSessionID: "cap_3799_s_a",
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("two-step 2-cycle B->A expected ErrInvalidInput, got %v", err)
		}

		// Complete B -> C (valid chain A -> B -> C), then Carol tries C -> A (3-cycle -> rejected!)
		if _, err := svc.CompleteResumedCaptureSegment(ctx, CompleteResumedSegmentInput{
			AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: "cap_3799_s_b",
			SegmentID: bobStart.Segment.SegmentID, IdempotencyKey: "sec3799-serial-b-step2-c",
			ContinuationCaptureSessionID: "cap_3799_s_c",
		}); err != nil {
			t.Fatalf("complete B->C: %v", err)
		}
		if _, err := svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
			AccountID: carolAcc, TenantID: tenantID, OwnerActorID: carolAct, MeetingID: "cap_3799_s_c",
			IdempotencyKey: "sec3799-serial-ca", ContinuationCaptureSessionID: "cap_3799_s_a", Complete: true,
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("3-cycle C->A expected ErrInvalidInput, got %v", err)
		}
	})

	// 2. Concurrent 2-cycle race (Alice links A->B while Bob links B->A): 0 deadlocks, at most 1 succeeds, 0 cycles!
	t.Run("concurrent_2_cycle_race_no_cycle_no_deadlock", func(t *testing.T) {
		for i := range 12 {
			capA := fmt.Sprintf("cap_3799_r2_a_%02d", i)
			capB := fmt.Sprintf("cap_3799_r2_b_%02d", i)
			seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, capA, "vs_"+capA, fmt.Sprintf("object_c2a%029x", i+1), "", "", now.Add(-time.Hour), true)
			seedSlice2Capture(t, pool, tenantID, roomID, bobAct, capB, "vs_"+capB, fmt.Sprintf("object_c2b%029x", i+1), "", "", now.Add(-time.Hour), true)

			start := make(chan struct{})
			var wg sync.WaitGroup
			var errAB, errBA error
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				_, errAB = svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
					AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: capA,
					IdempotencyKey: fmt.Sprintf("sec3799-r2-ab-%02d", i), ContinuationCaptureSessionID: capB, Complete: true,
				})
			}()
			go func() {
				defer wg.Done()
				<-start
				_, errBA = svc.ResumeMeetingCapture(ctx, ResumeCaptureInput{
					AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capB,
					IdempotencyKey: fmt.Sprintf("sec3799-r2-ba-%02d", i), ContinuationCaptureSessionID: capA, Complete: true,
				})
			}()
			close(start)
			wg.Wait()

			if isPGDeadlock(errAB) || isPGDeadlock(errBA) {
				t.Fatalf("iter %d PG 40P01 deadlock: errAB=%v errBA=%v", i, errAB, errBA)
			}
			succeeded := 0
			for _, e := range []error{errAB, errBA} {
				if e == nil {
					succeeded++
				} else if !errors.Is(e, ErrInvalidInput) {
					t.Fatalf("iter %d unexpected error (want ErrInvalidInput): errAB=%v errBA=%v", i, errAB, errBA)
				}
			}
			if succeeded != 1 {
				t.Fatalf("iter %d expected exactly 1 winner and 1 cycle rejection, got succeeded=%d (errAB=%v errBA=%v)", i, succeeded, errAB, errBA)
			}

			var edgeCount int
			if err := pool.QueryRow(ctx, `
				SELECT COUNT(*) FROM meeting_capture_segments
				WHERE tenant_id=$1
				  AND ((meeting_capture_session_id=$2 AND continuation_capture_session_id=$3)
				    OR (meeting_capture_session_id=$3 AND continuation_capture_session_id=$2))
			`, tenantID, capA, capB).Scan(&edgeCount); err != nil {
				t.Fatal(err)
			}
			if edgeCount != 1 {
				t.Fatalf("iter %d cycle formed in DB! edgeCount=%d", i, edgeCount)
			}
		}
	})

	// 3. Concurrent 3-cycle race (A->B, B->C, C->A): 0 deadlocks, at most 2 succeed, 0 cycles!
	t.Run("concurrent_3_cycle_race_no_cycle_no_deadlock", func(t *testing.T) {
		for i := range 8 {
			capA := fmt.Sprintf("cap_3799_r3_a_%02d", i)
			capB := fmt.Sprintf("cap_3799_r3_b_%02d", i)
			capC := fmt.Sprintf("cap_3799_r3_c_%02d", i)
			seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, capA, "vs_"+capA, fmt.Sprintf("object_c3a%029x", i+1), "", "", now.Add(-time.Hour), true)
			seedSlice2Capture(t, pool, tenantID, roomID, bobAct, capB, "vs_"+capB, fmt.Sprintf("object_c3b%029x", i+1), "", "", now.Add(-time.Hour), true)
			seedSlice2Capture(t, pool, tenantID, roomID, carolAct, capC, "vs_"+capC, fmt.Sprintf("object_c3c%029x", i+1), "", "", now.Add(-time.Hour), true)

			start := make(chan struct{})
			var wg sync.WaitGroup
			errs := make([]error, 3)
			reqs := []ResumeCaptureInput{
				{AccountID: aliceAcc, TenantID: tenantID, OwnerActorID: aliceAct, MeetingID: capA, IdempotencyKey: fmt.Sprintf("sec3799-r3-ab-%02d", i), ContinuationCaptureSessionID: capB, Complete: true},
				{AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capB, IdempotencyKey: fmt.Sprintf("sec3799-r3-bc-%02d", i), ContinuationCaptureSessionID: capC, Complete: true},
				{AccountID: carolAcc, TenantID: tenantID, OwnerActorID: carolAct, MeetingID: capC, IdempotencyKey: fmt.Sprintf("sec3799-r3-ca-%02d", i), ContinuationCaptureSessionID: capA, Complete: true},
			}
			for idx, req := range reqs {
				wg.Add(1)
				go func(idx int, r ResumeCaptureInput) {
					defer wg.Done()
					<-start
					_, errs[idx] = svc.ResumeMeetingCapture(ctx, r)
				}(idx, req)
			}
			close(start)
			wg.Wait()

			succeeded := 0
			for _, e := range errs {
				if isPGDeadlock(e) {
					t.Fatalf("iter %d PG 40P01 deadlock in 3-cycle race: %v", i, errs)
				}
				if e == nil {
					succeeded++
				} else if !errors.Is(e, ErrInvalidInput) {
					t.Fatalf("iter %d unexpected error in 3-cycle race: %v", i, errs)
				}
			}
			if succeeded != 2 {
				t.Fatalf("iter %d expected exactly 2 edges and 1 cycle rejection, got succeeded=%d errs=%v", i, succeeded, errs)
			}
		}
	})
}

func TestSecurity3799P1_CLegacyCyclicSweepNoDeadlockAndReconcileResiliencePostgres(t *testing.T) {
	t.Parallel()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	const (
		tenantID = "ten_sec3799_p1c_sweep"
		roomID   = "rm_sec3799_p1c_sweep"
		aliceAcc = "acc_sec3799_sw_alice"
		aliceAct = "act_sec3799_sw_alice"
		bobAcc   = "acc_sec3799_sw_bob"
		bobAct   = "act_sec3799_sw_bob"
		capA     = "cap_3799_legacy_a"
		capB     = "cap_3799_legacy_b"
		keyA     = "object_d1d1d1d1d1d1d1d1d1d1d1d1d1d1d101"
		keyB     = "object_d1d1d1d1d1d1d1d1d1d1d1d1d1d1d102"
	)
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	seedSlice1ActorRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	seedSecurity3761Member(t, pool, tenantID, roomID, bobAcc, bobAct, "Bob", aliceAct)

	// Alice starts at '1d' (due now); Bob starts at 'forever' so Worker A deterministically
	// locks capA first, then Bob switches to '1d' and capB (older created_at) sorts FIRST
	// for Worker B so both hold their own capture + segment locks simultaneously!
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ($1, $3, '1d'), ($2, $3, 'forever')
	`, aliceAcc, bobAcc, tenantID); err != nil {
		t.Fatal(err)
	}
	seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, capA, "vs_3799_leg_a", keyA, "", "", now.Add(-26*time.Hour), true)
	seedSlice2Capture(t, pool, tenantID, roomID, bobAct, capB, "vs_3799_leg_b", keyB, "", "", now.Add(-27*time.Hour), true)

	// Directly seed a legacy cyclic pair capA <-> capB in meeting_capture_segments.
	if _, err := pool.Exec(ctx, `
		INSERT INTO meeting_capture_segments(
			id, tenant_id, owner_actor_id, meeting_capture_session_id, continuation_capture_session_id,
			segment_index, status, timeline_offset_ms, duration_ms, audio_object_key, audio_media_type,
			transcript_segments, started_at, ended_at, updated_at
		) VALUES
			('mcseg_3799_leg_a1', $1, $2, $4, $5, 1, 'finalized', 60000, 15000, $7, 'audio/mp4', '[]'::jsonb, $8, $8, $8),
			('mcseg_3799_leg_b1', $1, $3, $5, $4, 1, 'finalized', 60000, 15000, $6, 'audio/mp4', '[]'::jsonb, $9, $9, $9)
	`, tenantID, aliceAct, bobAct, capA, capB, keyA, keyB, now.Add(-26*time.Hour), now.Add(-27*time.Hour)); err != nil {
		t.Fatal(err)
	}

	workerAInDelete := make(chan struct{})
	workerBInDelete := make(chan struct{})
	releaseBoth := make(chan struct{})

	var mu sync.Mutex
	deleteCalls := make(map[string]int)

	svc := New(Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			deleteCalls[key]++
			mu.Unlock()
			switch key {
			case keyA:
				close(workerAInDelete)
				<-releaseBoth
			case keyB:
				close(workerBInDelete)
				<-releaseBoth
			}
			return nil
		},
	})

	var (
		wg              sync.WaitGroup
		repA, repB      AudioRetentionSweepReport
		sweepErrA, errB error
	)
	wg.Add(1)
	go func() {
		defer wg.Done()
		repA, sweepErrA = svc.SweepAudioRetentionAt(ctx, now)
	}()

	<-workerAInDelete
	if err := updateVoiceRetentionPolicySerialized(ctx, pool, bobAcc, tenantID, AudioRetentionPolicy1D); err != nil {
		t.Fatalf("switch Bob policy to 1d: %v", err)
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		repB, errB = svc.SweepAudioRetentionAt(ctx, now)
	}()

	<-workerBInDelete
	close(releaseBoth)
	wg.Wait()

	if sweepErrA != nil || errB != nil {
		t.Fatalf("P1-C VIOLATION: concurrent legacy cyclic sweep failed (deadlock or reconcile error): repA=%+v errA=%v repB=%+v errB=%v", repA, sweepErrA, repB, errB)
	}

	mu.Lock()
	callsA := deleteCalls[keyA]
	callsB := deleteCalls[keyB]
	mu.Unlock()
	if callsA != 1 || callsB != 1 {
		t.Fatalf("expected each audio object deleted once, got keyA=%d keyB=%d", callsA, callsB)
	}

	for _, capID := range []string{capA, capB} {
		var delAt *time.Time
		var attempts int32
		if err := pool.QueryRow(ctx, `SELECT audio_deleted_at, audio_deletion_attempts FROM capture_sessions WHERE id=$1`, capID).Scan(&delAt, &attempts); err != nil {
			t.Fatal(err)
		}
		if delAt == nil || attempts != 0 {
			t.Fatalf("P1-C VIOLATION: capture %s after legacy cyclic sweep has audio_deleted_at=%v attempts=%d (want non-nil, 0)", capID, delAt, attempts)
		}
	}
	for _, segID := range []string{"mcseg_3799_leg_a1", "mcseg_3799_leg_b1"} {
		var segDelAt *time.Time
		if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM meeting_capture_segments WHERE id=$1`, segID).Scan(&segDelAt); err != nil {
			t.Fatal(err)
		}
		if segDelAt == nil {
			t.Fatalf("P1-C VIOLATION: linked continuation segment %s audio_deleted_at is NULL after cyclic sweep", segID)
		}
	}

	// Subtest: Detached reconciliation MUST succeed even if an external sweep marks
	// seg.audio_deleted_at AND bumps seg.updated_at (mixed-version rolling deploy).
	t.Run("reconcile_survives_external_segment_audio_deleted_and_updated_at_bump", func(t *testing.T) {
		const (
			capMain = "cap_3799_rec_main"
			capCont = "cap_3799_rec_cont"
			keyMain = "object_d2d2d2d2d2d2d2d2d2d2d2d2d2d2d201"
			keyCont = "object_d2d2d2d2d2d2d2d2d2d2d2d2d2d2d202"
		)
		seedSlice2Capture(t, pool, tenantID, roomID, aliceAct, capMain, "vs_3799_rec_m", keyMain, "", "", now.Add(-48*time.Hour), true)
		seedSlice2Capture(t, pool, tenantID, roomID, bobAct, capCont, "vs_3799_rec_c", keyCont, "", "", now.Add(-48*time.Hour), true)
		// Keep capCont forever so only capMain enters this sweep.
		if err := updateVoiceRetentionPolicySerialized(ctx, pool, bobAcc, tenantID, AudioRetentionPolicyForever); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO meeting_capture_segments(
				id, tenant_id, owner_actor_id, meeting_capture_session_id, continuation_capture_session_id,
				segment_index, status, timeline_offset_ms, duration_ms, audio_object_key, audio_media_type,
				transcript_segments, started_at, ended_at, updated_at
			) VALUES (
				'mcseg_3799_rec_m1', $1, $2, $3, $4, 1, 'finalized', 60000, 10000, $5, 'audio/mp4', '[]'::jsonb, $6, $6, $6
			)
		`, tenantID, aliceAct, capMain, capCont, keyCont, now.Add(-48*time.Hour)); err != nil {
			t.Fatal(err)
		}

		sweepCtx, cancelSweep := context.WithCancel(ctx)
		defer cancelSweep()
		recSvc := New(Config{
			Pool: pool,
			DeleteAudioObject: func(_ context.Context, key string) error {
				if key == keyMain {
					cancelSweep()
				}
				return nil
			},
		})
		SetAudioRetentionBeforeReconcileHookForTest(recSvc, func(capID string) {
			if capID != capMain {
				return
			}
			_, _ = pool.Exec(ctx, `
				UPDATE meeting_capture_segments
				SET audio_deleted_at = $1, updated_at = $2
				WHERE id = 'mcseg_3799_rec_m1'
			`, now, now.Add(5*time.Second))
		})

		rep, recErr := recSvc.SweepAudioRetentionAt(sweepCtx, now)
		if recErr != nil || rep.Deleted != 1 || rep.Failed != 0 {
			t.Fatalf("P1-C RECONCILE VIOLATION: external retention + updated_at bump aborted reconciliation: rep=%+v err=%v", rep, recErr)
		}
		var delAt *time.Time
		var attempts int32
		if err := pool.QueryRow(ctx, `SELECT audio_deleted_at, audio_deletion_attempts FROM capture_sessions WHERE id=$1`, capMain).Scan(&delAt, &attempts); err != nil {
			t.Fatal(err)
		}
		if delAt == nil || attempts != 0 {
			t.Fatalf("P1-C RECONCILE VIOLATION: capMain stranded after disk delete: delAt=%v attempts=%d", delAt, attempts)
		}
	})
}
