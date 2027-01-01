package integration_test

import (
	"errors"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

// TestFinding1LateSettlementDoesNotUnlockRejoinGapCapture3428 proves Finding 1
// (PR #3420 direct regression): a capture started during a departed gap whose
// first (or subsequent) non-starting capture.session.changed event (finalized,
// failed, or quick-notes settlement) lands AFTER rejoin (room_seq > floor)
// must stay 100% blocked across all 6 capture queries, UI /transcript, and
// Agent /api/agent/v1/meetings/transcript, while BeginCapture emits status =
// "starting" atomically so concurrent post-rejoin captures (starting room_seq
// > floor even with created_at < joined_at) and single-epoch 01050-backfilled
// members keep full access.
func TestFinding1LateSettlementDoesNotUnlockRejoinGapCapture3428(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newFixture3328Auth(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	q := store.New(fx.env.pool)

	dayAt := func(daysAgo, hour int) time.Time {
		d := time.Date(now.Year(), now.Month(), now.Day(), hour, 0, 0, 0, time.UTC)
		return d.AddDate(0, 0, -daysAgo)
	}
	t0 := dayAt(6, 10)
	t2Gap := dayAt(4, 12)
	t3Rejoin := dayAt(3, 10)
	t4LateSettle := dayAt(2, 12)
	tConcSkew := dayAt(5, 15) // T0 < t3Rejoin (concurrent BeginCapture skew)

	roomID := "rm_3428_f1_" + suffix
	threadID := "rm_3428_f1_th_" + suffix
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at)
		VALUES ($1, $2, 'Finding1 Late Settle Room', $3, $4)`,
		roomID, acmeTenant, fx.aliceActorID, t0)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomID, acmeTenant, fx.aliceActorID, fx.bobActorID, t0, "ep_3428_f1_a1_"+suffix, "ep_3428_f1_b1_"+suffix)

	// Seed root message + depth-1 child thread created before departure.
	rootMsgID := "msg_3428_f1_root_" + suffix
	fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'Thread root', '[{"type":"text","text":"Thread root"}]'::jsonb, $5)`,
		rootMsgID, acmeTenant, roomID, fx.aliceActorID, t0)
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, 'Finding1 Thread', $3, $4, $5, $6)`,
		threadID, acmeTenant, fx.aliceActorID, roomID, rootMsgID, t0)

	// Ensure rooms.next_room_seq stays in sync with room_events before BeginCapture runs.
	if _, err := roomevent.Append(ctx, q, roomevent.Input{
		TenantID: acmeTenant, RoomID: roomID, EventType: "room.created",
		ActorID: fx.aliceActorID, ResourceID: roomID, Payload: map[string]any{"kind": "room.created"},
	}); err != nil {
		t.Fatalf("append room.created: %v", err)
	}
	if _, err := roomevent.Append(ctx, q, roomevent.Input{
		TenantID: acmeTenant, RoomID: roomID, EventType: "room.member.added",
		ActorID: fx.aliceActorID, ResourceID: fx.bobActorID, Payload: map[string]any{"kind": "room.member.added"},
	}); err != nil {
		t.Fatalf("append room.member.added: %v", err)
	}
	if _, err := roomevent.Append(ctx, q, roomevent.Input{
		TenantID: acmeTenant, RoomID: threadID, EventType: "room.created",
		ActorID: fx.aliceActorID, ResourceID: threadID, Payload: map[string]any{"kind": "room.created"},
	}); err != nil {
		t.Fatalf("append thread room.created: %v", err)
	}

	// t1: Bob departs roomID (removed + room.member.removed event).
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomID, fx.bobActorID)
	if _, err := roomevent.Append(ctx, q, roomevent.Input{
		TenantID: acmeTenant, RoomID: roomID, EventType: "room.member.removed",
		ActorID: fx.aliceActorID, ResourceID: fx.bobActorID, Payload: map[string]any{"kind": "room.member.removed"},
	}); err != nil {
		t.Fatalf("append room.member.removed: %v", err)
	}

	// t2 (gap): Case 1A - Real voicemedia.Service.BeginCapture during Bob's gap!
	vsLiveID := "vs_3428_f1_live_" + suffix
	fx.mustExec(t, `INSERT INTO voice_sessions (
		id, tenant_id, room_id, created_by_actor_id, status, purpose,
		provider_room_name, participant_identity
	) VALUES ($1, $2, $3, $4, 'connected', 'hardware_control', $5, $6)`,
		vsLiveID, acmeTenant, roomID, fx.aliceActorID, "vroom-f1-"+suffix, "vp-f1-"+suffix)
	vmSvc := voicemedia.New(fx.env.pool, nil, nil)
	startedCap, beginErr := vmSvc.BeginCapture(ctx, voicemedia.BeginCaptureRequest{
		AccountID: "account_alice", VoiceSessionID: vsLiveID, RoomID: roomID, StartOffsetMS: 0,
	})
	if !errors.Is(beginErr, voicemedia.ErrProviderUnavailable) || startedCap.ID == "" {
		t.Fatalf("BeginCapture=(%q, %v), want committed capture with ErrProviderUnavailable", startedCap.ID, beginErr)
	}
	capGapBegin := startedCap.ID
	var startingEventCount int
	if err := fx.env.pool.QueryRow(ctx, `
		SELECT count(*)
		FROM room_events
		WHERE room_id = $1 AND event_type = 'capture.session.changed'
		  AND resource_id = $2 AND payload ->> 'status' = 'starting'
	`, roomID, capGapBegin).Scan(&startingEventCount); err != nil {
		t.Fatalf("query starting event: %v", err)
	}
	if startingEventCount != 1 {
		t.Errorf("BeginCapture emitted %d starting capture.session.changed events, want 1", startingEventCount)
	}
	// Backdate capGapBegin.created_at to t2Gap and finalize it with quick notes + speech.
	fx.mustExec(t, `UPDATE capture_sessions
		SET status = 'finalized', created_at = $2, updated_at = $3,
		    transcript_start_offset_ms = 0, transcript_end_offset_ms = 30000,
		    quick_notes_state = 'ready',
		    quick_notes = '{"title":"SECRET_F1_BEGIN_GAP","sections":[{"heading":"Notes","bullets":["Secret gap"]}]}'::jsonb
		WHERE id = $1`, capGapBegin, t2Gap, t4LateSettle)
	fx.mustExec(t, `INSERT INTO voice_transcript_segments (
		id, event_id, voice_session_id, capture_session_id, media_epoch, lane,
		start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id
	) VALUES ($1, $2, $3, $4, 0, 'live', 1000, 5000, 'SECRET_F1_BEGIN_GAP', 'secret_f1_begin_gap', 'speech', 'spk_1')`,
		"seg_"+capGapBegin, "ev_"+capGapBegin, vsLiveID, capGapBegin)

	// t2 (gap): Case 1B - Legacy/pre-upgrade gap capture with NO starting event at all.
	capGapLegacy := "cap_3428_f1_legacy_" + suffix
	fx.seedCapture(t, capGapLegacy, roomID, fx.aliceActorID, "SECRET_F1_LEGACY_GAP", t2Gap, nil)

	// t2 (gap): Case 1C - Child thread gap capture with NO starting event at all.
	capGapThread := "cap_3428_f1_thgap_" + suffix
	fx.seedCapture(t, capGapThread, threadID, fx.aliceActorID, "SECRET_F1_THREAD_GAP", t2Gap, nil)

	// t3: Bob rejoins roomID under a NEW epoch -> trigger snapshots floor_room_seq on roomID & threadID!
	epBobRejoin := "ep_3428_f1_b2_" + suffix
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomID, acmeTenant, fx.bobActorID, fx.aliceActorID, t3Rejoin, epBobRejoin)
	if _, err := roomevent.Append(ctx, q, roomevent.Input{
		TenantID: acmeTenant, RoomID: roomID, EventType: "room.member.added",
		ActorID: fx.aliceActorID, ResourceID: fx.bobActorID, Payload: map[string]any{"kind": "room.member.added"},
	}); err != nil {
		t.Fatalf("append rejoin room.member.added: %v", err)
	}

	// t4 (AFTER rejoin!): Async materialization / quick-notes settlement writes
	// capture.session.changed (status='finalized') at room_seq > floor_room_seq!
	for _, tc := range []struct {
		rID   string
		capID string
	}{
		{roomID, capGapBegin},
		{roomID, capGapLegacy},
		{threadID, capGapThread},
	} {
		if err := roomevent.AppendCaptureSessionChanged(ctx, q, acmeTenant, tc.rID, fx.aliceActorID, tc.capID, "finalized"); err != nil {
			t.Fatalf("append late finalized event(%s): %v", tc.capID, err)
		}
	}

	// Positive Control 1: Concurrent post-rejoin capture whose created_at = tConcSkew < t3Rejoin
	// BUT whose BeginCapture starting event commits at room_seq > floor_room_seq!
	capConcPost := "cap_3428_f1_conc_" + suffix
	fx.seedCapture(t, capConcPost, roomID, fx.aliceActorID, "VISIBLE_F1_CONCURRENT_POST", tConcSkew, nil)
	if err := roomevent.AppendCaptureSessionChanged(ctx, q, acmeTenant, roomID, fx.aliceActorID, capConcPost, "starting"); err != nil {
		t.Fatalf("append concurrent starting event: %v", err)
	}
	if err := roomevent.AppendCaptureSessionChanged(ctx, q, acmeTenant, roomID, fx.aliceActorID, capConcPost, "finalized"); err != nil {
		t.Fatalf("append concurrent finalized event: %v", err)
	}

	// Assert ALL 3 late-settled gap captures stay 100% DENIED across Store + UI + Agent API!
	for _, tc := range []struct {
		label string
		capID string
	}{
		{"late_settle_begin_gap", capGapBegin},
		{"late_settle_legacy_gap", capGapLegacy},
		{"late_settle_thread_gap", capGapThread},
	} {
		t.Run("denied/"+tc.label, func(t *testing.T) {
			fx.assertAllDenied(t, tc.label, fx.bobActorID, fx.bob, fx.bobAgentToken, tc.capID)
		})
	}

	// Assert ALL 3 late-settled gap captures stay 100% EXCLUDED from Pulse & Life Alchemy!
	startAt := pgtype.Timestamptz{Time: dayAt(10, 0), Valid: true}
	endAt := pgtype.Timestamptz{Time: now.Add(24 * time.Hour), Valid: true}
	sinceDate := pgtype.Date{Time: dayAt(10, 0), Valid: true}
	sinceAt := pgtype.Timestamptz{Time: dayAt(10, 0), Valid: true}

	pulseMtgs, err := q.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{
		TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListPulseFinalizedMeetingsWithNotesInRange: %v", err)
	}
	seenPulse := map[string]bool{}
	for _, m := range pulseMtgs {
		seenPulse[m.ID] = true
	}
	for _, deny := range []string{capGapBegin, capGapLegacy, capGapThread} {
		if seenPulse[deny] {
			t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange unlocked late-settled gap capture %s", deny)
		}
	}
	if !seenPulse[capConcPost] {
		t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange dropped concurrent post-rejoin capture %s", capConcPost)
	}

	alchemyMtgs, err := q.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{
		TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListOwnerFinalizedMeetingsInRange: %v", err)
	}
	seenAlch := map[string]bool{}
	for _, m := range alchemyMtgs {
		seenAlch[m.ID] = true
	}
	for _, deny := range []string{capGapBegin, capGapLegacy, capGapThread} {
		if seenAlch[deny] {
			t.Errorf("ListOwnerFinalizedMeetingsInRange unlocked late-settled gap capture %s", deny)
		}
	}
	if !seenAlch[capConcPost] {
		t.Errorf("ListOwnerFinalizedMeetingsInRange dropped concurrent post-rejoin capture %s", capConcPost)
	}

	dates, err := q.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{
		TenantID: acmeTenant, OwnerActorID: fx.bobActorID, SinceDate: sinceDate, SinceAt: sinceAt,
	})
	if err != nil {
		t.Fatalf("ListOwnerActivityDatesSince: %v", err)
	}
	dateCounts := map[string]int64{}
	for _, d := range dates {
		dateCounts[d.ActivityDate.Time.UTC().Format("2006-01-02")] = d.EventCount
	}
	if c := dateCounts[t2Gap.UTC().Format("2006-01-02")]; c != 0 {
		t.Errorf("ListOwnerActivityDatesSince unlocked late-settled gap day count=%d want 0", c)
	}
	if c := dateCounts[tConcSkew.UTC().Format("2006-01-02")]; c != 1 {
		t.Errorf("ListOwnerActivityDatesSince dropped concurrent post-rejoin day count=%d want 1", c)
	}

	// Positive Control: concurrent post-rejoin capture passes Workspace + ForceQuickNotes + HideMeeting.
	assertMeetingWorkspaceAllowedAndHideable3328(t, fx, q, capConcPost)

	// Positive Control: single-epoch Alice retains full access to capGapBegin/Legacy/Thread.
	for _, capID := range []string{capGapBegin, capGapLegacy, capGapThread} {
		if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			OwnerActorID: fx.aliceActorID, CaptureSessionID: capID, TenantID: acmeTenant,
		}); err != nil {
			t.Errorf("single-epoch Alice AuthorizeMeetingWorkspaceCapture(%s): %v", capID, err)
		}
	}
}

// TestFinding2ADeleteRoomMemberRevokesAnotherMe3428 proves Finding 2A:
// removing a Human via DELETE /v0/rooms/:r/members/:member atomically revokes
// both the Human and their auto-admitted AnotherMe Agent from the parent Room
// and its active standard Side Chats, suspends the AnotherMe's execution
// contexts, records room.member.removed for both, and preserves atomicity when
// last-owner validation rejects the removal.
func TestFinding2ADeleteRoomMemberRevokesAnotherMe3428(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	bobAgentID := "actor_bob_am_3428_" + suffix
	aliceAgentID := "actor_alice_am_3428_" + suffix
	seedAnotherMe := func(agentID, humanID, label string) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO actors(id, tenant_id, kind, display_name, handle)
			VALUES ($1, $2, 'agent', $3, $4)`,
			agentID, acmeTenant, label+" AnotherMe", "@"+agentID); err != nil {
			t.Fatalf("insert actor %s: %v", agentID, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO agent_registrations(
				actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
				created_by_actor_id, visibility_scope, agent_type, represented_human_actor_id,
				computer_id, local_runtime_type, workspace_grant_id
			) VALUES ($1, $2, $3, 'active', 'Delegate safely', 'openai/gpt-5.4',
				$4, 'sponsor', 'anotherme', $4, 'computer_fixture', 'codex', 'grant_files')`,
			agentID, acmeTenant, "mgmt-"+agentID, humanID); err != nil {
			t.Fatalf("insert anotherme registration %s: %v", agentID, err)
		}
	}
	seedAnotherMe(bobAgentID, "actor_acme_bob", "Bob")
	seedAnotherMe(aliceAgentID, "actor_acme_alice", "Alice")

	roomID := createPrivateRoom(t, env, alice, "Finding2A Room "+suffix, "f2a-room-"+suffix)
	// Seed a standard Side Chat under roomID to verify mirrored revocation.
	sideChatID := "rm_3428_f2a_sc_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, side_chat_of_room_id, side_chat_kind)
		VALUES ($1, $2, 'Standard Side Chat', 'actor_acme_alice', $3, 'standard')`,
		sideChatID, acmeTenant, roomID); err != nil {
		t.Fatalf("insert standard side chat: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'owner', 'actor_acme_alice')`,
		sideChatID, acmeTenant); err != nil {
		t.Fatalf("insert alice in side chat: %v", err)
	}

	// Admit Bob -> auto-admits Bob + Bob's AnotherMe into roomID and sideChatID.
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add Bob status=%d body=%s", status, body)
	}
	for _, rID := range []string{roomID, sideChatID} {
		for _, aID := range []string{"actor_acme_bob", bobAgentID} {
			if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id=$1 AND actor_id=$2`, rID, aID); got != 1 {
				t.Fatalf("before removal room=%s actor=%s active_room_members=%d want 1", rID, aID, got)
			}
		}
	}

	// Remove Bob via DELETE /v0/rooms/:r/members/:member.
	status, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+roomID+"/members/actor_acme_bob", nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("remove Bob status=%d body=%s", status, body)
	}

	// Assert BOTH Bob AND Bob's AnotherMe are revoked from roomID AND sideChatID!
	for _, rID := range []string{roomID, sideChatID} {
		for _, aID := range []string{"actor_acme_bob", bobAgentID} {
			if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id=$1 AND actor_id=$2`, rID, aID); got != 0 {
				t.Errorf("after removal room=%s actor=%s active_room_members=%d want 0 (bob_agent_still_in_room=%v)",
					rID, aID, got, aID == bobAgentID)
			}
			if got := countRows(t, env, `SELECT count(*) FROM room_events WHERE room_id=$1 AND resource_id=$2 AND event_type='room.member.removed'`, rID, aID); got != 1 {
				t.Errorf("after removal room=%s actor=%s room.member.removed events=%d want 1", rID, aID, got)
			}
		}
	}
	// Assert Bob's AnotherMe execution contexts in roomID/sideChatID were suspended.
	if got := countRows(t, env, `SELECT count(*) FROM agent_execution_contexts WHERE room_id IN ($1, $2) AND agent_actor_id=$3 AND target_residency='active'`,
		roomID, sideChatID, bobAgentID); got != 0 {
		t.Errorf("after removal Bob AnotherMe active contexts=%d want 0", got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM agent_execution_contexts WHERE room_id IN ($1, $2) AND agent_actor_id=$3 AND target_residency='suspended'`,
		roomID, sideChatID, bobAgentID); got < 1 {
		t.Errorf("after removal Bob AnotherMe suspended contexts=%d want >= 1", got)
	}

	// Negative control: last-owner removal fails with 409 and leaves owner + Alice AnotherMe untouched.
	if status, body := putRoomMember(t, env, alice, roomID, aliceAgentID, "member"); status != http.StatusOK {
		t.Fatalf("add Alice AnotherMe status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodDelete, "/v0/rooms/"+roomID+"/members/actor_acme_alice", nil, "")
	if status != http.StatusConflict {
		t.Fatalf("last-owner removal status=%d want 409 body=%s", status, body)
	}
	for _, aID := range []string{"actor_acme_alice", aliceAgentID} {
		if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id=$1 AND actor_id=$2`, roomID, aID); got != 1 {
			t.Errorf("failed last-owner removal altered actor=%s rows=%d want 1", aID, got)
		}
	}

	// Edge case: removing a Human with NO AnotherMe succeeds cleanly (204).
	carolAcc := "acc_carol_3428_" + suffix
	carolAct := "act_carol_3428_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'h')`,
		carolAcc, "carol-3428-"+suffix+"@example.test"); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Carol', $3)`,
		carolAct, acmeTenant, carolAcc); err != nil {
		t.Fatal(err)
	}
	if status, body := putRoomMember(t, env, alice, roomID, carolAct, "member"); status != http.StatusOK {
		t.Fatalf("add Carol status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+roomID+"/members/"+carolAct, nil, ""); status != http.StatusNoContent {
		t.Fatalf("remove Human without AnotherMe status=%d body=%s", status, body)
	}

	// Re-admitting Bob later creates fresh membership epochs + floors for BOTH Bob and Bob's AnotherMe.
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("re-add Bob status=%d body=%s", status, body)
	}
	for _, aID := range []string{"actor_acme_bob", bobAgentID} {
		var floorSeq int64
		if err := env.pool.QueryRow(ctx, `
			SELECT f.floor_room_seq
			FROM room_members m
			JOIN room_membership_event_floors f
			  ON f.membership_epoch_id = m.membership_epoch_id AND f.room_id = m.room_id
			WHERE m.room_id = $1 AND m.actor_id = $2`, roomID, aID).Scan(&floorSeq); err != nil || floorSeq <= 0 {
			t.Errorf("re-admitted actor=%s floor_room_seq=%d err=%v, want > 0", aID, floorSeq, err)
		}
	}
}
