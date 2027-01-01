package meetingworkspace_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
)

// TestR5ContinuationSourceAuthSubjectParityPostgres verifies [P1-2]:
// Bind (ResumeMeetingCapture), Audio Export (ExportMeetingAudioClip), and
// Retranscribe (RetranscribeMeeting) MUST authorize every continuation audio
// source strictly for the current requester (never substituting seg.OwnerActorID),
// enforcing departed/rejoined membership floors and room document bindings.
func TestR5ContinuationSourceAuthSubjectParityPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID = "tenant_r5_p1_2"
		roomID   = "room_r5_p1_2"
		aliceAcc = "acc_r5_alice"
		aliceAct = "act_r5_alice"
		bobAcc   = "acc_r5_bob"
		bobAct   = "act_r5_bob"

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
	seedTenantHumanRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
	if _, err := pool.Exec(ctx, `
		INSERT INTO accounts(id, email, password_hash) VALUES ($1, $1 || '@example.test', 'hash')
	`, bobAcc); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Bob', $3)
	`, bobAct, tenantID, bobAcc); err != nil {
		t.Fatal(err)
	}

	// Bob departed at now-3h and rejoined at now-1h with a rejoin event floor.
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

	// Seed pre-rejoin continuation capture (created_at = now-2h < rejoinAt) and
	// post-rejoin primary meeting (created_at = now-20m > rejoinAt, authorized for Bob).
	seedFinalizedCapture(t, pool, tenantID, roomID, aliceAct, capPreRejoinID, "vs_r5_pre", preRejoinContKey, "", "", now.Add(-2*time.Hour), true)
	seedFinalizedCapture(t, pool, tenantID, roomID, aliceAct, capPostRejoinID, "vs_r5_post", seg0Key, "", "", now.Add(-20*time.Minute), true)
	seedFinalizedCapture(t, pool, tenantID, roomID, aliceAct, capPostRejoin2ID, "vs_r5_post2", seg0Post2Key, "", "", now.Add(-15*time.Minute), true)

	// Seed Alice's unshared private audio doc, a pre-rejoin room-bound audio doc,
	// and a post-rejoin room-bound audio doc (document_versions is immutable after insert).
	seedAudioDocVersion(t, pool, tenantID, aliceAct, "doc_r5_priv", "dver_r5_priv", alicePrivateKey, "audio/wav", "priv.wav")
	for _, docSpec := range []struct {
		docID, verID, objKey, filename string
		createdAt                      time.Time
	}{
		{"doc_r5_room_pre", "dver_r5_room_pre", roomPreRejoinKey, "pre.wav", now.Add(-2 * time.Hour)},
		{"doc_r5_room_post", "dver_r5_room_post", roomPostRejoinKey, "post.wav", now.Add(-10 * time.Minute)},
	} {
		if _, err := pool.Exec(ctx, `
			INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
			VALUES ($1, $2, $3, 'file', $4, 'human', $4, 'human', 'active')
		`, docSpec.docID, tenantID, docSpec.filename, aliceAct); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `
			INSERT INTO document_versions(
				id, tenant_id, document_id, version_number, filename, representation_format,
				media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, created_at
			) VALUES (
				$1, $2, $3, 1, $4, 'file',
				'audio/wav', 2048, repeat('e', 64), $5, 'ordinary_upload', $6, $7
			)
		`, docSpec.verID, tenantID, docSpec.docID, docSpec.filename, docSpec.objKey, aliceAct, docSpec.createdAt); err != nil {
			t.Fatal(err)
		}
	}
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
	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		DecodeAudioSegmentSlice: func(_ context.Context, sl meetingworkspace.AudioSegmentTrimSlice) ([]byte, error) {
			decodeKeysMu.Lock()
			decodedKeys = append(decodedKeys, sl.AudioObjectKey)
			decodeKeysMu.Unlock()
			durMS := sl.LocalEndMS - sl.LocalStartMS
			return bytes.Repeat([]byte{0x11, 0x00}, int(durMS*int64(meetingworkspace.ExportAudioSampleRate)/1000)), nil
		},
		RetranscribeAudio: func(_ context.Context, req meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances: []meetingworkspace.RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 4000, Text: "OK", CaptureSegmentIndex: 0},
				},
			}, nil
		},
	})

	// 1. BIND PATH: Bob MUST NOT bind pre-rejoin capture, pre-rejoin room doc, or Alice's private doc.
	for _, tc := range []struct {
		name  string
		input meetingworkspace.ResumeCaptureInput
	}{
		{
			name: "pre_rejoin_capture",
			input: meetingworkspace.ResumeCaptureInput{
				AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capPostRejoinID,
				IdempotencyKey: "r5-bind-pre-cap", ContinuationCaptureSessionID: capPreRejoinID, Complete: true,
			},
		},
		{
			name: "pre_rejoin_room_doc",
			input: meetingworkspace.ResumeCaptureInput{
				AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capPostRejoinID,
				IdempotencyKey: "r5-bind-pre-doc", Complete: true,
				Audio: meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r5_room_pre", DurationMS: 10_000},
			},
		},
		{
			name: "alice_private_doc",
			input: meetingworkspace.ResumeCaptureInput{
				AccountID: bobAcc, TenantID: tenantID, OwnerActorID: bobAct, MeetingID: capPostRejoinID,
				IdempotencyKey: "r5-bind-priv-doc", Complete: true,
				Audio: meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r5_priv", DurationMS: 10_000},
			},
		},
	} {
		if _, err := svc.ResumeMeetingCapture(ctx, tc.input); !errors.Is(err, meetingworkspace.ErrInvalidInput) {
			t.Fatalf("P1-2 BIND VIOLATION (%s): expected ErrInvalidInput, got %v", tc.name, err)
		}
	}

	// Alice (continuous member) legitimately binds capPreRejoinID onto capPostRejoinID (seg.OwnerActorID = aliceAct).
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:                    aliceAcc,
		TenantID:                     tenantID,
		OwnerActorID:                 aliceAct,
		MeetingID:                    capPostRejoinID,
		IdempotencyKey:               "r5-alice-bind-pre-cap",
		ContinuationCaptureSessionID: capPreRejoinID,
		Complete:                     true,
	}); err != nil {
		t.Fatalf("Alice bind pre-rejoin capture failed: %v", err)
	}

	// 2. AUDIO EXPORT PATH: Bob MUST NOT export across segment 1 (pre-rejoin capture owned by seg.OwnerActorID=Alice)!
	if _, err := svc.ExportMeetingAudioClip(ctx, meetingworkspace.ExportAudioClipInput{
		TenantID:     tenantID,
		OwnerActorID: bobAct,
		MeetingID:    capPostRejoinID,
		Ranges:       []meetingworkspace.AudioTrimRange{{StartOffsetMS: 55_000, EndOffsetMS: 65_000}},
	}); !errors.Is(err, meetingworkspace.ErrAudioNotRetained) {
		t.Fatalf("P1-2 EXPORT VIOLATION: expected ErrAudioNotRetained for Bob on pre-rejoin continuation, got %v", err)
	}
	decodeKeysMu.Lock()
	for _, k := range decodedKeys {
		if k == preRejoinContKey {
			t.Fatalf("P1-2 EXPORT VIOLATION: decoder accessed unauthorized pre-rejoin key %s", k)
		}
	}
	decodeKeysMu.Unlock()

	// Alice CAN export across seg0 + seg1.
	expAlice, err := svc.ExportMeetingAudioClip(ctx, meetingworkspace.ExportAudioClipInput{
		TenantID:     tenantID,
		OwnerActorID: aliceAct,
		MeetingID:    capPostRejoinID,
		Ranges:       []meetingworkspace.AudioTrimRange{{StartOffsetMS: 55_000, EndOffsetMS: 65_000}},
	})
	if err != nil || expAlice.DurationMS != 10_000 {
		t.Fatalf("Alice export across seg0+seg1 failed: res=%+v err=%v", expAlice, err)
	}

	// 3. RETRANSCRIBE PATH: Bob MUST NOT retranscribe capPostRejoinID because requester Bob is NOT authorized on seg 1!
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                bobAcc,
		TenantID:                 tenantID,
		OwnerActorID:             bobAct,
		MeetingID:                capPostRejoinID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "r5-bob-retranscribe-denied",
	}); !errors.Is(err, meetingworkspace.ErrAudioNotRetained) {
		t.Fatalf("P1-2 RETRANSCRIBE VIOLATION: expected ErrAudioNotRetained for Bob, got %v", err)
	}
	if sttCalls.Load() != 0 {
		t.Fatalf("P1-2 RETRANSCRIBE VIOLATION: STT ran %d times for unauthorized requester Bob", sttCalls.Load())
	}

	// Alice CAN retranscribe capPostRejoinID.
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                aliceAcc,
		TenantID:                 tenantID,
		OwnerActorID:             aliceAct,
		MeetingID:                capPostRejoinID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "r5-alice-retranscribe-ok",
	}); err != nil || sttCalls.Load() != 1 {
		t.Fatalf("Alice retranscribe failed: err=%v sttCalls=%d", err, sttCalls.Load())
	}

	// 4. Positive parity check: Alice binds post-rejoin room-bound doc onto capPostRejoin2ID ->
	// Bob (different requester than seg.OwnerActorID=Alice) CAN export and retranscribe it!
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      aliceAcc,
		TenantID:       tenantID,
		OwnerActorID:   aliceAct,
		MeetingID:      capPostRejoin2ID,
		IdempotencyKey: "r5-alice-bind-post-doc",
		Complete:       true,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r5_room_post", DurationMS: 20_000},
	}); err != nil {
		t.Fatalf("Alice bind post-rejoin room doc: %v", err)
	}
	if expBob, err := svc.ExportMeetingAudioClip(ctx, meetingworkspace.ExportAudioClipInput{
		TenantID:     tenantID,
		OwnerActorID: bobAct,
		MeetingID:    capPostRejoin2ID,
		Ranges:       []meetingworkspace.AudioTrimRange{{StartOffsetMS: 55_000, EndOffsetMS: 65_000}},
	}); err != nil || expBob.DurationMS != 10_000 {
		t.Fatalf("Bob export on authorized post-rejoin room doc failed: res=%+v err=%v", expBob, err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                bobAcc,
		TenantID:                 tenantID,
		OwnerActorID:             bobAct,
		MeetingID:                capPostRejoin2ID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "r5-bob-retranscribe-post-ok",
	}); err != nil || sttCalls.Load() != 2 {
		t.Fatalf("Bob retranscribe on authorized post-rejoin room doc failed: err=%v sttCalls=%d", err, sttCalls.Load())
	}
}

// TestR5SeriesUpdateAndSummaryConfirmLockOrderNoDeadlockPostgres verifies [P2-4]:
// Concurrent SetMeetingSeries and ConfirmWebSummaryConfig on the same meeting
// acquire capture_sessions (FOR UPDATE) -> LockMeetingSummaryConfig in one
// canonical order with zero PostgreSQL deadlocks (SQLSTATE 40P01).
func TestR5SeriesUpdateAndSummaryConfirmLockOrderNoDeadlockPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_r5_p2_4"
		accountID = "acc_r5_p2_4"
		actorID   = "act_r5_p2_4"
		roomID    = "room_r5_p2_4"
		meetingID = "cap_r5_p2_4"
	)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingID, "vs_r5_p2_4", "object_51000000000000000000000000000001", "", "", time.Now().UTC().Add(-time.Hour), true)

	svc := meetingworkspace.New(meetingworkspace.Config{Pool: pool})
	tpl, err := svc.CreateTemplate(ctx, tenantID, actorID, meetingworkspace.CreateTemplateInput{
		Slug:               "deadlock_test_template",
		NameEn:             "Deadlock Test Template",
		Sections:           []meetingworkspace.TemplateSection{{Key: "decisions", HeadingEn: "Decisions"}},
		PromptInstructions: "Summarize key decisions.",
	})
	if err != nil {
		t.Fatalf("CreateTemplate: %v", err)
	}

	for round := range 20 {
		prep, prepErr := svc.PrepareWebSummaryRegenerateOptions(ctx, tenantID, actorID, meetingID, tpl.ID, "detailed", fmt.Sprintf("series_confirm_%d", round))
		if prepErr != nil {
			t.Fatalf("round %d prepare: %v", round, prepErr)
		}
		start := make(chan struct{})
		var wg sync.WaitGroup
		var errSeries, errConfirm error
		wg.Add(2)
		go func(r int) {
			defer wg.Done()
			<-start
			_, errSeries = svc.SetMeetingSeries(ctx, tenantID, actorID, meetingID, fmt.Sprintf("series_direct_%d", r))
		}(round)
		go func() {
			defer wg.Done()
			<-start
			ts := time.Now().UTC()
			_, errConfirm = svc.ConfirmWebSummaryConfig(ctx, tenantID, actorID, meetingID, prep, &ts)
		}()
		close(start)
		wg.Wait()
		if errSeries != nil || errConfirm != nil {
			t.Fatalf("P2-4 DEADLOCK/ERROR on round %d: setSeriesErr=%v confirmErr=%v", round, errSeries, errConfirm)
		}
	}
}

// TestR5StaleFirstConfirmDoesNotOverwriteNewerSeriesPostgres verifies [P2-5]:
// When NO meeting_summary_configs row exists yet (first confirm!), a newer
// SetMeetingSeries (set OR clear) increments calendar_series_version so an
// in-flight stale first confirm NEVER overwrites capture_sessions or inserts
// the stale series into meeting_summary_configs — even under clock skew.
func TestR5StaleFirstConfirmDoesNotOverwriteNewerSeriesPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_r5_p2_5"
		accountID = "acc_r5_p2_5"
		actorID   = "act_r5_p2_5"
		roomID    = "room_r5_p2_5"
		meetingA  = "cap_r5_p2_5_set"
		meetingB  = "cap_r5_p2_5_clear"
	)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingA, "vs_r5_p2_5_a", "object_52000000000000000000000000000001", "", "", time.Now().UTC().Add(-time.Hour), true)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingB, "vs_r5_p2_5_b", "object_52000000000000000000000000000002", "series_initial", "", time.Now().UTC().Add(-time.Hour), true)

	svc := meetingworkspace.New(meetingworkspace.Config{Pool: pool})

	// Case 1: No meeting_summary_configs row exists yet. Stale first confirm prepared
	// with series_stale BEFORE SetMeetingSeries updates the meeting to series_newer.
	prepStale, err := svc.PrepareWebSummaryRegenerateOptions(ctx, tenantID, actorID, meetingA, "one_on_one", "detailed", "series_stale")
	if err != nil {
		t.Fatalf("prepare stale A: %v", err)
	}
	if _, err := svc.SetMeetingSeries(ctx, tenantID, actorID, meetingA, "series_newer"); err != nil {
		t.Fatalf("SetMeetingSeries(series_newer): %v", err)
	}
	// Even with a clock-skewed future acceptedAt, version mismatch MUST block stale series!
	skewedAcceptedAt := time.Now().UTC().Add(5 * time.Minute)
	savedA, err := svc.ConfirmWebSummaryConfig(ctx, tenantID, actorID, meetingA, prepStale, &skewedAcceptedAt)
	if err != nil {
		t.Fatalf("ConfirmWebSummaryConfig(stale first confirm): %v", err)
	}
	var capSeriesA pgtype.Text
	if err := pool.QueryRow(ctx, `SELECT calendar_series_id FROM capture_sessions WHERE id=$1`, meetingA).Scan(&capSeriesA); err != nil {
		t.Fatal(err)
	}
	if !capSeriesA.Valid || capSeriesA.String != "series_newer" || !savedA.CalendarSeriesID.Valid || savedA.CalendarSeriesID.String != "series_newer" {
		t.Fatalf("P2-5 VIOLATION: stale first confirm overwrote newer series: capture=%+v cfg=%+v", capSeriesA, savedA.CalendarSeriesID)
	}

	// Case 2: No summary config row exists; SetMeetingSeries CLEARS series to NULL
	// before stale first confirm arrives -> both capture and summary config stay NULL!
	prepStaleClear, err := svc.PrepareWebSummaryRegenerateOptions(ctx, tenantID, actorID, meetingB, "decisions_actions", "concise", "series_initial")
	if err != nil {
		t.Fatalf("prepare stale B: %v", err)
	}
	if _, err := svc.SetMeetingSeries(ctx, tenantID, actorID, meetingB, ""); err != nil {
		t.Fatalf("SetMeetingSeries(clear): %v", err)
	}
	tsB := time.Now().UTC()
	savedB, err := svc.ConfirmWebSummaryConfig(ctx, tenantID, actorID, meetingB, prepStaleClear, &tsB)
	if err != nil {
		t.Fatalf("ConfirmWebSummaryConfig(stale clear): %v", err)
	}
	var capSeriesB pgtype.Text
	if err := pool.QueryRow(ctx, `SELECT calendar_series_id FROM capture_sessions WHERE id=$1`, meetingB).Scan(&capSeriesB); err != nil {
		t.Fatal(err)
	}
	if capSeriesB.Valid || savedB.CalendarSeriesID.Valid {
		t.Fatalf("P2-5 VIOLATION: stale first confirm resurrected cleared series: capture=%+v cfg=%+v", capSeriesB, savedB.CalendarSeriesID)
	}
}

// TestR5AudioRetentionStatusSubjectErrorsAndRealAudioResolutionPostgres verifies [P2-6]:
// (1) Policy reflects capture creator/cleanup subject (not viewer);
// (2) DB/checker errors propagate explicitly instead of falling back to "forever";
// (3) Bare non-audio document_id or missing backing object reports AudioRetained=false.
func TestR5AudioRetentionStatusSubjectErrorsAndRealAudioResolutionPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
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
	seedTenantHumanRoom(t, pool, tenantID, aliceAcc, aliceAct, "Alice", roomID)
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

	seedFinalizedCapture(t, pool, tenantID, roomID, aliceAct, meetingOK, "vs_r5_p2_6_ok", seg0Key, "", "", time.Now().UTC().Add(-time.Hour), true)

	// Seed a capture that ONLY has a bare non-audio document_id (no capture_media_outputs, no audio/* version).
	seedFinalizedCapture(t, pool, tenantID, roomID, aliceAct, meetingDoc, "vs_r5_p2_6_doc", "", "", "", time.Now().UTC().Add(-time.Hour), true)
	seedAudioDocVersion(t, pool, tenantID, aliceAct, "doc_r5_md_only", "dver_r5_md_only", "object_53000000000000000000000000000002", "text/markdown", "notes.md")
	if _, err := pool.Exec(ctx, `
		UPDATE capture_sessions SET document_id='doc_r5_md_only', document_version_id='dver_r5_md_only' WHERE id=$1
	`, meetingDoc); err != nil {
		t.Fatal(err)
	}

	// 1. Viewer Bob ('forever') viewing Alice's ('7d') meeting MUST see policy='7d' (cleanup subject)!
	svc := meetingworkspace.New(meetingworkspace.Config{Pool: pool})
	stBob, err := svc.GetAudioRetentionStatus(ctx, tenantID, bobAct, meetingOK)
	if err != nil {
		t.Fatalf("GetAudioRetentionStatus(bob): %v", err)
	}
	if stBob.Policy != meetingworkspace.AudioRetentionPolicy7D || !stBob.AudioRetained || stBob.RetainedSegmentCount != 1 {
		t.Fatalf("P2-6 VIOLATION: expected creator cleanup policy '7d' + retained=1, got %+v", stBob)
	}

	// 2. Bare non-audio document_id MUST report AudioRetained=false, RetainedSegmentCount=0!
	stDoc, err := svc.GetAudioRetentionStatus(ctx, tenantID, aliceAct, meetingDoc)
	if err != nil {
		t.Fatalf("GetAudioRetentionStatus(doconly): %v", err)
	}
	if stDoc.AudioRetained || stDoc.RetainedSegmentCount != 0 {
		t.Fatalf("P2-6 VIOLATION: bare non-audio document_id falsely reported AudioRetained=true: %+v", stDoc)
	}

	// 3. Missing disk object via AudioObjectExists=(false, nil) reports AudioRetained=false;
	// storage/DB error propagates explicitly (never swallowed as "forever").
	svcMissing := meetingworkspace.New(meetingworkspace.Config{
		Pool:              pool,
		AudioObjectExists: func(_ context.Context, _ string) (bool, error) { return false, nil },
	})
	stMissing, err := svcMissing.GetAudioRetentionStatus(ctx, tenantID, aliceAct, meetingOK)
	if err != nil || stMissing.AudioRetained || stMissing.RetainedSegmentCount != 0 {
		t.Fatalf("P2-6 VIOLATION: missing backing object must report AudioRetained=false: st=%+v err=%v", stMissing, err)
	}

	svcErr := meetingworkspace.New(meetingworkspace.Config{
		Pool:              pool,
		AudioObjectExists: func(_ context.Context, _ string) (bool, error) { return false, errors.New("storage stat EIO") },
	})
	if _, err := svcErr.GetAudioRetentionStatus(ctx, tenantID, aliceAct, meetingOK); err == nil || !strings.Contains(err.Error(), "storage stat EIO") {
		t.Fatalf("P2-6 VIOLATION: expected storage checker error propagation, got %v", err)
	}

	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := svc.GetAudioRetentionStatus(canceledCtx, tenantID, aliceAct, meetingOK); err == nil {
		t.Fatalf("P2-6 VIOLATION: expected DB/context error propagation, got nil")
	}
}

// TestR5AudioRetentionReconcilesOnCancelAfterFinalExternalDeletePostgres verifies [P2-7]:
// If caller context is canceled immediately after the final external audio object
// delete succeeds (deleteErr == nil), detached reconciliation MUST mark the capture
// and all deleted segments purged so externally deleted audio is never stranded.
func TestR5AudioRetentionReconcilesOnCancelAfterFinalExternalDeletePostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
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
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy) VALUES ($1, $2, '1d')
	`, accountID, tenantID); err != nil {
		t.Fatal(err)
	}
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingID, "vs_r5_p2_7", seg0Key, "", "", now.Add(-48*time.Hour), true)
	seedAudioDocVersion(t, pool, tenantID, actorID, "doc_r5_p2_7_s1", "dver_r5_p2_7_s1", seg1Key, "audio/wav", "s1.wav")

	var (
		mu                    sync.Mutex
		deleteCalls           = make(map[string]int)
		sweepCtx, cancelSweep = context.WithCancel(ctx)
	)
	defer cancelSweep()

	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			deleteCalls[key]++
			totalDeleted := len(deleteCalls)
			mu.Unlock()
			if totalDeleted == 2 {
				// Final external object deletion succeeded, then caller ctx cancels right before DB commit!
				cancelSweep()
			}
			return nil
		},
	})

	seg1Res, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "r5-p2-7-seg1",
		Complete:       true,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r5_p2_7_s1", DurationMS: 20_000},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE meeting_capture_segments SET ended_at=$2, updated_at=$2 WHERE id=$1`, seg1Res.Segment.SegmentID, now.Add(-30*time.Hour)); err != nil {
		t.Fatal(err)
	}

	report, sweepErr := svc.SweepAudioRetentionAt(sweepCtx, now)
	if sweepErr != nil || report.Deleted != 1 || report.Failed != 0 {
		t.Fatalf("P2-7 VIOLATION: expected detached reconciliation Deleted=1 Failed=0 err=nil, got report=%+v err=%v", report, sweepErr)
	}

	status, err := svc.GetAudioRetentionStatus(ctx, tenantID, actorID, meetingID)
	if err != nil {
		t.Fatal(err)
	}
	if status.AudioDeletedAt == nil || status.AudioRetained || status.RetainedSegmentCount != 0 || status.AudioDeletionLastError != "" {
		t.Fatalf("P2-7 VIOLATION: externally deleted audio was stranded as retained: %+v", status)
	}
	var segDeletedAt *time.Time
	var keysRaw []byte
	if err := pool.QueryRow(ctx, `SELECT audio_deleted_object_keys FROM capture_sessions WHERE id=$1`, meetingID).Scan(&keysRaw); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT audio_deleted_at FROM meeting_capture_segments WHERE id=$1`, seg1Res.Segment.SegmentID).Scan(&segDeletedAt); err != nil {
		t.Fatal(err)
	}
	if segDeletedAt == nil || !strings.Contains(string(keysRaw), seg0Key) || !strings.Contains(string(keysRaw), seg1Key) {
		t.Fatalf("P2-7 VIOLATION: segment deleted_at=%v keys=%s", segDeletedAt, string(keysRaw))
	}

	// Subsequent sweep performs 0 redundant deletes.
	report2, sweepErr2 := svc.SweepAudioRetentionAt(ctx, now.Add(time.Hour))
	if sweepErr2 != nil || report2.Evaluated != 0 || report2.Deleted != 0 {
		t.Fatalf("expected 0 candidates on follow-up sweep, got %+v err=%v", report2, sweepErr2)
	}
}

// TestR5RetranscribeRejectsUnreadyTranscriptPreSTTAndCommitTimePostgres verifies [P2-8]:
// RetranscribeMeeting returns 409 ErrMeetingCaptureInProgress both BEFORE calling STT
// and INSIDE the commit transaction when original transcript_document_id/version is
// missing or transcript_recovery_status is pending/running.
func TestR5RetranscribeRejectsUnreadyTranscriptPreSTTAndCommitTimePostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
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
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, capNoDoc, "vs_r5_p2_8_1", "object_55000000000000000000000000000001", "", "", now.Add(-time.Hour), false)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, capRecov, "vs_r5_p2_8_2", "object_55000000000000000000000000000002", "", "", now.Add(-time.Hour), true)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, capCommitRac, "vs_r5_p2_8_3", "object_55000000000000000000000000000003", "", "", now.Add(-time.Hour), true)

	if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET transcript_recovery_status='running', transcript_recovery_total_ms=60000 WHERE id=$1`, capRecov); err != nil {
		t.Fatal(err)
	}

	var sttCalls atomic.Int32
	var mutateDuringSTT func()
	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, _ meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			if mutateDuringSTT != nil {
				mutateDuringSTT()
			}
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []meetingworkspace.RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 4000, Text: "SHOULD_NOT_COMMIT"}},
			}, nil
		},
	})

	// 1. Pre-STT rejection: finalized capture without transcript_document_id/version -> 409, 0 STT calls!
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: capNoDoc,
		ConfirmReplaceTranscript: true, IdempotencyKey: "r5-p2-8-nodoc",
	}); !errors.Is(err, meetingworkspace.ErrMeetingCaptureInProgress) || sttCalls.Load() != 0 {
		t.Fatalf("P2-8 pre-STT missing transcript doc: err=%v sttCalls=%d", err, sttCalls.Load())
	}

	// 2. Pre-STT rejection: transcript_recovery_status='running' and 'pending' -> 409, 0 STT calls!
	for _, recState := range []string{"running", "pending"} {
		if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET transcript_recovery_status=$2 WHERE id=$1`, capRecov, recState); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
			AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: capRecov,
			ConfirmReplaceTranscript: true, IdempotencyKey: "r5-p2-8-rec-" + recState,
		}); !errors.Is(err, meetingworkspace.ErrMeetingCaptureInProgress) || sttCalls.Load() != 0 {
			t.Fatalf("P2-8 pre-STT recovery=%s: err=%v sttCalls=%d", recState, err, sttCalls.Load())
		}
	}

	// 3. Commit-time rejection: recovery flips to 'running' WHILE STT is executing -> 409, 0 DB mutations!
	mutateDuringSTT = func() {
		_, _ = pool.Exec(ctx, `UPDATE capture_sessions SET transcript_recovery_status='running', transcript_recovery_total_ms=60000 WHERE id=$1`, capCommitRac)
	}
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID: accountID, TenantID: tenantID, OwnerActorID: actorID, MeetingID: capCommitRac,
		ConfirmReplaceTranscript: true, IdempotencyKey: "r5-p2-8-commit-race",
	}); !errors.Is(err, meetingworkspace.ErrMeetingCaptureInProgress) {
		t.Fatalf("P2-8 commit-time recovery race: expected ErrMeetingCaptureInProgress, got %v", err)
	}
	var retCount int
	if err := pool.QueryRow(ctx, `SELECT retranscribe_count FROM capture_sessions WHERE id=$1`, capCommitRac).Scan(&retCount); err != nil {
		t.Fatal(err)
	}
	if retCount != 0 {
		t.Fatalf("P2-8 VIOLATION: commit-time rejected retranscribe incremented retranscribe_count=%d", retCount)
	}
}
