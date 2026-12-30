package integration_test

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalpulse"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fixture3194PulseAlchemy struct {
	env                 *testEnv
	aliceActorID        string
	bobActorID          string
	parentRoomID        string
	threadRoomID        string
	deletingRoomID      string
	delParentRoomID     string
	threadUnderDelID    string
	deletedParentRoomID string
	threadUnderGoneID   string
	bobActiveRoomID     string
	now                 time.Time

	capParentID         string
	capThreadID         string
	capDeletingID       string
	capThreadUnderDelID string
	capThreadUnderGone  string
	capBobActiveID      string

	runParentID         string
	runThreadID         string
	runDeletingID       string
	runThreadUnderDelID string
	runBobActiveID      string

	msgParentPeerID     string
	msgParentBobID      string
	msgThreadPeerID     string
	msgThreadBobID      string
	msgDeletingPeerID   string
	msgDeletingBobID    string
	msgThUnderDelPeerID string
	msgThUnderDelBobID  string
	msgBobActivePeerID  string
	msgBobActiveBobID   string
}

func seedDepartedMemberPulseAlchemy3194(t *testing.T) *fixture3194PulseAlchemy {
	t.Helper()
	env := newRoomMembershipEnv(t)
	_ = env.login("alice", alicePassword)
	_ = seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	var aliceActorID string
	if err := env.pool.QueryRow(ctx, `
		SELECT id FROM actors WHERE tenant_id = $1 AND account_id = 'account_alice' AND kind = 'human'
	`, acmeTenant).Scan(&aliceActorID); err != nil {
		t.Fatalf("resolve alice actor: %v", err)
	}
	const bobActorID = "actor_acme_bob"

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	now := time.Now().UTC().Truncate(time.Second)
	parentRoomID := "rm_pa3194_parent_" + suffix
	threadRoomID := "rm_pa3194_thread_" + suffix
	deletingRoomID := "rm_pa3194_deleting_" + suffix
	delParentRoomID := "rm_pa3194_delparent_" + suffix
	threadUnderDelID := "rm_pa3194_th_del_" + suffix
	deletedParentRoomID := "rm_pa3194_goneparent_" + suffix
	threadUnderGoneID := "rm_pa3194_th_gone_" + suffix
	bobActiveRoomID := "rm_pa3194_bob_active_" + suffix

	// 1. Departed parent room + post-departure child thread.
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
		VALUES ($1, $2, 'Departed Parent Room', $3)
	`, parentRoomID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, parentRoomID, acmeTenant, aliceActorID, bobActorID)
	mustExec(`
		INSERT INTO room_member_states (room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
		SELECT m.room_id, m.actor_id, $3, 5, m.membership_epoch_id
		FROM room_members m
		WHERE m.room_id = $1 AND m.actor_id = $2
	`, parentRoomID, bobActorID, now.Add(-2*time.Hour))

	rootParentMsg := "msg_pa3194_root_parent_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb, $5)
	`, rootParentMsg, acmeTenant, parentRoomID, aliceActorID, now.Add(-3*time.Hour))
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Departed Child Thread', $3, $4, $5)
	`, threadRoomID, acmeTenant, aliceActorID, parentRoomID, rootParentMsg)

	// 2. Deleting room (deletion_started_at IS NOT NULL, deleted_at IS NULL).
	mustExec(`
		INSERT INTO rooms (
			id, tenant_id, name, created_by_actor_id,
			deletion_started_at, deletion_started_by_actor_id
		) VALUES ($1, $2, 'Deleting Room', $3, $4, $3)
	`, deletingRoomID, acmeTenant, aliceActorID, now.Add(-30*time.Minute))
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, deletingRoomID, acmeTenant, aliceActorID, bobActorID)

	// 3. Thread under deleting parent room.
	mustExec(`
		INSERT INTO rooms (
			id, tenant_id, name, created_by_actor_id,
			deletion_started_at, deletion_started_by_actor_id
		) VALUES ($1, $2, 'Deleting Parent Room', $3, $4, $3)
	`, delParentRoomID, acmeTenant, aliceActorID, now.Add(-30*time.Minute))
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, delParentRoomID, acmeTenant, aliceActorID, bobActorID)
	rootDelParentMsg := "msg_pa3194_root_delparent_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb, $5)
	`, rootDelParentMsg, acmeTenant, delParentRoomID, aliceActorID, now.Add(-3*time.Hour))
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Thread Under Deleting Parent', $3, $4, $5)
	`, threadUnderDelID, acmeTenant, aliceActorID, delParentRoomID, rootDelParentMsg)

	// 4. Thread under soft-deleted parent room.
	mustExec(`
		INSERT INTO rooms (
			id, tenant_id, name, created_by_actor_id,
			deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id
		) VALUES ($1, $2, 'Deleted Parent Room', $3, $4, $3, $5, $3)
	`, deletedParentRoomID, acmeTenant, aliceActorID, now.Add(-45*time.Minute), now.Add(-30*time.Minute))
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, deletedParentRoomID, acmeTenant, aliceActorID, bobActorID)
	rootGoneParentMsg := "msg_pa3194_root_goneparent_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb, $5)
	`, rootGoneParentMsg, acmeTenant, deletedParentRoomID, aliceActorID, now.Add(-3*time.Hour))
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Thread Under Deleted Parent', $3, $4, $5)
	`, threadUnderGoneID, acmeTenant, aliceActorID, deletedParentRoomID, rootGoneParentMsg)

	// 5. Bob's own active room (positive control for Bob).
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
		VALUES ($1, $2, 'Bob Active Room', $3)
	`, bobActiveRoomID, acmeTenant, bobActorID)
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, bobActiveRoomID, acmeTenant, bobActorID, aliceActorID)

	// Seed finalized captures on distinct UTC days so ListOwnerActivityDatesSince
	// distinguishes every single room cleanly.
	dayOffset := func(daysAgo int) time.Time {
		d := time.Date(now.Year(), now.Month(), now.Day(), 12, 0, 0, 0, time.UTC)
		return d.AddDate(0, 0, -daysAgo)
	}
	seedCap := func(capID, roomID, creatorID, title string, createdAt time.Time) {
		t.Helper()
		vsID := "vs_" + capID
		mustExec(`
			INSERT INTO voice_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, purpose,
				provider_room_name, participant_identity, closed_at
			) VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, $7)
		`, vsID, acmeTenant, roomID, creatorID, "vroom-"+capID, "vp-"+capID, createdAt)
		mustExec(`
			INSERT INTO capture_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				requested_transcript_start_offset_ms, quick_notes_state, quick_notes, created_at, updated_at
			) VALUES (
				$1, $2, $3, $4, 'finalized', $5, 0, 'ready',
				jsonb_build_object('title', $6::text, 'sections', jsonb_build_array(jsonb_build_object('heading', 'Action Items', 'bullets', jsonb_build_array('Secret bullet for ' || $6::text)))),
				$7, $7
			)
		`, capID, acmeTenant, roomID, creatorID, vsID, title, createdAt)
	}

	fx := &fixture3194PulseAlchemy{
		env:                 env,
		aliceActorID:        aliceActorID,
		bobActorID:          bobActorID,
		parentRoomID:        parentRoomID,
		threadRoomID:        threadRoomID,
		deletingRoomID:      deletingRoomID,
		delParentRoomID:     delParentRoomID,
		threadUnderDelID:    threadUnderDelID,
		deletedParentRoomID: deletedParentRoomID,
		threadUnderGoneID:   threadUnderGoneID,
		bobActiveRoomID:     bobActiveRoomID,
		now:                 now,
		capParentID:         "cap_pa3194_parent_" + suffix,
		capThreadID:         "cap_pa3194_thread_" + suffix,
		capDeletingID:       "cap_pa3194_deleting_" + suffix,
		capThreadUnderDelID: "cap_pa3194_th_del_" + suffix,
		capThreadUnderGone:  "cap_pa3194_th_gone_" + suffix,
		capBobActiveID:      "cap_pa3194_bob_act_" + suffix,
		runParentID:         "rrun_pa3194_parent_" + suffix,
		runThreadID:         "rrun_pa3194_thread_" + suffix,
		runDeletingID:       "rrun_pa3194_deleting_" + suffix,
		runThreadUnderDelID: "rrun_pa3194_th_del_" + suffix,
		runBobActiveID:      "rrun_pa3194_bob_act_" + suffix,
		msgParentPeerID:     "msg_pa3194_p_peer_" + suffix,
		msgParentBobID:      "msg_pa3194_p_bob_" + suffix,
		msgThreadPeerID:     "msg_pa3194_th_peer_" + suffix,
		msgThreadBobID:      "msg_pa3194_th_bob_" + suffix,
		msgDeletingPeerID:   "msg_pa3194_del_peer_" + suffix,
		msgDeletingBobID:    "msg_pa3194_del_bob_" + suffix,
		msgThUnderDelPeerID: "msg_pa3194_td_peer_" + suffix,
		msgThUnderDelBobID:  "msg_pa3194_td_bob_" + suffix,
		msgBobActivePeerID:  "msg_pa3194_ba_peer_" + suffix,
		msgBobActiveBobID:   "msg_pa3194_ba_bob_" + suffix,
	}

	seedCap(fx.capBobActiveID, bobActiveRoomID, bobActorID, "Bob Active Sync", dayOffset(1))
	seedCap(fx.capParentID, parentRoomID, aliceActorID, "SECRET_DEPARTED_PARENT_MEETING", dayOffset(2))
	seedCap(fx.capThreadID, threadRoomID, aliceActorID, "SECRET_DEPARTED_THREAD_MEETING", dayOffset(3))
	seedCap(fx.capDeletingID, deletingRoomID, aliceActorID, "SECRET_DELETING_ROOM_MEETING", dayOffset(4))
	seedCap(fx.capThreadUnderDelID, threadUnderDelID, aliceActorID, "SECRET_THREAD_UNDER_DELETING_MEETING", dayOffset(5))
	seedCap(fx.capThreadUnderGone, threadUnderGoneID, aliceActorID, "SECRET_THREAD_UNDER_DELETED_MEETING", dayOffset(6))

	// Seed routine runs in each room.
	seedRoutineRun := func(runID, roomID, routineName, summary string, at time.Time) {
		t.Helper()
		remID := "rem_" + runID
		mustExec(`
			INSERT INTO room_reminders (
				id, tenant_id, room_id, name, cadence_kind, timezone, hour, minute, next_run_at,
				instruction, enabled, created_by_actor_id
			) VALUES (
				$1, $2, $3, $4, 'daily', 'UTC', 9, 0, $5,
				'Run summary prompt', true, $6
			)
		`, remID, acmeTenant, roomID, routineName, at.Add(24*time.Hour), aliceActorID)
		mustExec(`
			INSERT INTO routine_runs (
				id, tenant_id, room_id, routine_id, trigger_kind, status,
				started_at, finished_at, summary
			) VALUES (
				$1, $2, $3, $4, 'scheduled', 'succeeded',
				$5, $5, $6
			)
		`, runID, acmeTenant, roomID, remID, at, summary)
	}
	seedRoutineRun(fx.runBobActiveID, bobActiveRoomID, "Bob Active Routine", "Bob active routine finished cleanly today", now.Add(-20*time.Minute))
	seedRoutineRun(fx.runParentID, parentRoomID, "SECRET_DEPARTED_PARENT_ROUTINE", "Post-departure parent routine confidential report", now.Add(-25*time.Minute))
	seedRoutineRun(fx.runThreadID, threadRoomID, "SECRET_DEPARTED_THREAD_ROUTINE", "Post-departure thread routine confidential report", now.Add(-30*time.Minute))
	seedRoutineRun(fx.runDeletingID, deletingRoomID, "SECRET_DELETING_ROOM_ROUTINE", "Deleting room routine confidential report", now.Add(-35*time.Minute))
	seedRoutineRun(fx.runThreadUnderDelID, threadUnderDelID, "SECRET_THREAD_UNDER_DELETING_ROUTINE", "Deleting parent thread routine confidential report", now.Add(-40*time.Minute))

	// Seed conversation messages (both Alice peer messages and Bob-authored messages).
	seedMsg := func(msgID, roomID, authorID, body string, at time.Time) {
		t.Helper()
		mustExec(`
			INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
			VALUES ($1, $2, $3, $4, $5, jsonb_build_array(jsonb_build_object('type', 'text', 'text', $5::text)), 'conversation', $6)
		`, msgID, acmeTenant, roomID, authorID, body, at)
	}
	seedMsg(fx.msgBobActivePeerID, bobActiveRoomID, aliceActorID, "Alice active room note for Bob", now.Add(-10*time.Minute))
	seedMsg(fx.msgBobActiveBobID, bobActiveRoomID, bobActorID, "Bob active room update message", now.Add(-11*time.Minute))
	seedMsg(fx.msgParentPeerID, parentRoomID, aliceActorID, "SECRET_POST_DEPARTURE_PARENT_MSG", now.Add(-12*time.Minute))
	seedMsg(fx.msgParentBobID, parentRoomID, bobActorID, "Bob historical parent room message", now.Add(-3*time.Hour))
	seedMsg(fx.msgThreadPeerID, threadRoomID, aliceActorID, "SECRET_POST_DEPARTURE_THREAD_MSG", now.Add(-14*time.Minute))
	seedMsg(fx.msgThreadBobID, threadRoomID, bobActorID, "Bob message inside departed thread", now.Add(-15*time.Minute))
	seedMsg(fx.msgDeletingPeerID, deletingRoomID, aliceActorID, "SECRET_DELETING_ROOM_MSG", now.Add(-16*time.Minute))
	seedMsg(fx.msgDeletingBobID, deletingRoomID, bobActorID, "Bob message inside deleting room", now.Add(-17*time.Minute))
	seedMsg(fx.msgThUnderDelPeerID, threadUnderDelID, aliceActorID, "SECRET_THREAD_UNDER_DELETING_MSG", now.Add(-18*time.Minute))
	seedMsg(fx.msgThUnderDelBobID, threadUnderDelID, bobActorID, "Bob message inside thread under deleting parent", now.Add(-19*time.Minute))

	return fx
}

func TestPersonalPulseAndLifeAlchemyExcludeDepartedAndDeletingRooms3194(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := seedDepartedMemberPulseAlchemy3194(t)
	ctx := t.Context()
	q := store.New(fx.env.pool)

	startAt := pgtype.Timestamptz{Time: fx.now.AddDate(0, 0, -14), Valid: true}
	endAt := pgtype.Timestamptz{Time: fx.now.Add(1 * time.Hour), Valid: true}
	sinceDate := pgtype.Date{Time: time.Date(fx.now.Year(), fx.now.Month(), fx.now.Day(), 0, 0, 0, 0, time.UTC).AddDate(0, 0, -14), Valid: true}
	sinceAt := pgtype.Timestamptz{Time: sinceDate.Time, Valid: true}

	// 1. ListPulseFinalizedMeetingsWithNotesInRange
	t.Run("ListPulseFinalizedMeetingsWithNotesInRange", func(t *testing.T) {
		bobPulseMeetings, err := q.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{
			TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
		})
		if err != nil {
			t.Fatalf("ListPulseFinalizedMeetingsWithNotesInRange(bob): %v", err)
		}
		bobPulseMeetingIDs := map[string]bool{}
		for _, m := range bobPulseMeetings {
			bobPulseMeetingIDs[m.ID] = true
		}
		if !bobPulseMeetingIDs[fx.capBobActiveID] {
			t.Fatalf("ListPulseFinalizedMeetingsWithNotesInRange(bob) missing active capture %s; got %+v", fx.capBobActiveID, bobPulseMeetings)
		}
		for _, leaked := range []string{fx.capParentID, fx.capThreadID, fx.capDeletingID, fx.capThreadUnderDelID, fx.capThreadUnderGone} {
			if bobPulseMeetingIDs[leaked] {
				t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange(bob) leaked %s", leaked)
			}
		}

		alicePulseMeetings, err := q.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{
			TenantID: acmeTenant, OwnerActorID: fx.aliceActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
		})
		if err != nil {
			t.Fatalf("ListPulseFinalizedMeetingsWithNotesInRange(alice): %v", err)
		}
		alicePulseMeetingIDs := map[string]bool{}
		for _, m := range alicePulseMeetings {
			alicePulseMeetingIDs[m.ID] = true
		}
		for _, want := range []string{fx.capParentID, fx.capThreadID, fx.capBobActiveID} {
			if !alicePulseMeetingIDs[want] {
				t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange(alice) missing active capture %s", want)
			}
		}
		for _, leaked := range []string{fx.capDeletingID, fx.capThreadUnderDelID, fx.capThreadUnderGone} {
			if alicePulseMeetingIDs[leaked] {
				t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange(alice) leaked deleting/deleted capture %s", leaked)
			}
		}
	})

	// 2. ListRecentOwnerRoutineRunsForPulse
	t.Run("ListRecentOwnerRoutineRunsForPulse", func(t *testing.T) {
		bobRuns, err := q.ListRecentOwnerRoutineRunsForPulse(ctx, store.ListRecentOwnerRoutineRunsForPulseParams{
			TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
		})
		if err != nil {
			t.Fatalf("ListRecentOwnerRoutineRunsForPulse(bob): %v", err)
		}
		bobRunIDs := map[string]bool{}
		for _, r := range bobRuns {
			bobRunIDs[r.ID] = true
		}
		if !bobRunIDs[fx.runBobActiveID] {
			t.Fatalf("ListRecentOwnerRoutineRunsForPulse(bob) missing active run %s", fx.runBobActiveID)
		}
		for _, leaked := range []string{fx.runParentID, fx.runThreadID, fx.runDeletingID, fx.runThreadUnderDelID} {
			if bobRunIDs[leaked] {
				t.Errorf("ListRecentOwnerRoutineRunsForPulse(bob) leaked %s", leaked)
			}
		}

		aliceRuns, err := q.ListRecentOwnerRoutineRunsForPulse(ctx, store.ListRecentOwnerRoutineRunsForPulseParams{
			TenantID: acmeTenant, OwnerActorID: fx.aliceActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
		})
		if err != nil {
			t.Fatalf("ListRecentOwnerRoutineRunsForPulse(alice): %v", err)
		}
		aliceRunIDs := map[string]bool{}
		for _, r := range aliceRuns {
			aliceRunIDs[r.ID] = true
		}
		for _, want := range []string{fx.runParentID, fx.runThreadID, fx.runBobActiveID} {
			if !aliceRunIDs[want] {
				t.Errorf("ListRecentOwnerRoutineRunsForPulse(alice) missing active run %s", want)
			}
		}
		for _, leaked := range []string{fx.runDeletingID, fx.runThreadUnderDelID} {
			if aliceRunIDs[leaked] {
				t.Errorf("ListRecentOwnerRoutineRunsForPulse(alice) leaked deleting run %s", leaked)
			}
		}
	})

	// 3. ListRecentBidirectionalConversationsForPulse
	t.Run("ListRecentBidirectionalConversationsForPulse", func(t *testing.T) {
		bobBiMsgs, err := q.ListRecentBidirectionalConversationsForPulse(ctx, store.ListRecentBidirectionalConversationsForPulseParams{
			TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
		})
		if err != nil {
			t.Fatalf("ListRecentBidirectionalConversationsForPulse(bob): %v", err)
		}
		bobBiIDs := map[string]bool{}
		for _, m := range bobBiMsgs {
			bobBiIDs[m.ID] = true
		}
		if !bobBiIDs[fx.msgBobActivePeerID] || !bobBiIDs[fx.msgBobActiveBobID] {
			t.Fatalf("ListRecentBidirectionalConversationsForPulse(bob) missing active room messages; got %+v", bobBiMsgs)
		}
		for _, leaked := range []string{
			fx.msgParentPeerID, fx.msgParentBobID, fx.msgThreadPeerID, fx.msgThreadBobID,
			fx.msgDeletingPeerID, fx.msgDeletingBobID, fx.msgThUnderDelPeerID, fx.msgThUnderDelBobID,
		} {
			if bobBiIDs[leaked] {
				t.Errorf("ListRecentBidirectionalConversationsForPulse(bob) leaked %s", leaked)
			}
		}

		aliceBiMsgs, err := q.ListRecentBidirectionalConversationsForPulse(ctx, store.ListRecentBidirectionalConversationsForPulseParams{
			TenantID: acmeTenant, OwnerActorID: fx.aliceActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
		})
		if err != nil {
			t.Fatalf("ListRecentBidirectionalConversationsForPulse(alice): %v", err)
		}
		aliceBiIDs := map[string]bool{}
		for _, m := range aliceBiMsgs {
			aliceBiIDs[m.ID] = true
		}
		for _, want := range []string{fx.msgParentPeerID, fx.msgThreadPeerID, fx.msgBobActivePeerID} {
			if !aliceBiIDs[want] {
				t.Errorf("ListRecentBidirectionalConversationsForPulse(alice) missing active msg %s", want)
			}
		}
		for _, leaked := range []string{fx.msgDeletingPeerID, fx.msgThUnderDelPeerID} {
			if aliceBiIDs[leaked] {
				t.Errorf("ListRecentBidirectionalConversationsForPulse(alice) leaked deleting msg %s", leaked)
			}
		}
	})

	// 4. ListRecentHumanConversationMessagesForPulse (deep-audit sibling query)
	t.Run("ListRecentHumanConversationMessagesForPulse", func(t *testing.T) {
		bobHumanMsgs, err := q.ListRecentHumanConversationMessagesForPulse(ctx, store.ListRecentHumanConversationMessagesForPulseParams{
			TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
		})
		if err != nil {
			t.Fatalf("ListRecentHumanConversationMessagesForPulse(bob): %v", err)
		}
		bobHumanIDs := map[string]bool{}
		for _, m := range bobHumanMsgs {
			bobHumanIDs[m.ID] = true
		}
		if !bobHumanIDs[fx.msgBobActiveBobID] {
			t.Fatalf("ListRecentHumanConversationMessagesForPulse(bob) missing active msg %s", fx.msgBobActiveBobID)
		}
		for _, leaked := range []string{fx.msgParentBobID, fx.msgThreadBobID, fx.msgDeletingBobID, fx.msgThUnderDelBobID} {
			if bobHumanIDs[leaked] {
				t.Errorf("ListRecentHumanConversationMessagesForPulse(bob) leaked %s", leaked)
			}
		}
	})

	// 5. ListOwnerFinalizedMeetingsInRange (Life Alchemy)
	t.Run("ListOwnerFinalizedMeetingsInRange", func(t *testing.T) {
		bobAlchemyMeetings, err := q.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{
			TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
		})
		if err != nil {
			t.Fatalf("ListOwnerFinalizedMeetingsInRange(bob): %v", err)
		}
		bobAlchemyIDs := map[string]bool{}
		for _, m := range bobAlchemyMeetings {
			bobAlchemyIDs[m.ID] = true
		}
		if !bobAlchemyIDs[fx.capBobActiveID] {
			t.Fatalf("ListOwnerFinalizedMeetingsInRange(bob) missing active capture %s", fx.capBobActiveID)
		}
		for _, leaked := range []string{fx.capParentID, fx.capThreadID, fx.capDeletingID, fx.capThreadUnderDelID, fx.capThreadUnderGone} {
			if bobAlchemyIDs[leaked] {
				t.Errorf("ListOwnerFinalizedMeetingsInRange(bob) leaked %s", leaked)
			}
		}
	})

	// 6. ListOwnerActivityDatesSince (Life Alchemy)
	t.Run("ListOwnerActivityDatesSince", func(t *testing.T) {
		bobDates, err := q.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{
			TenantID: acmeTenant, OwnerActorID: fx.bobActorID, SinceDate: sinceDate, SinceAt: sinceAt,
		})
		if err != nil {
			t.Fatalf("ListOwnerActivityDatesSince(bob): %v", err)
		}
		bobDateSet := map[string]int64{}
		for _, d := range bobDates {
			bobDateSet[d.ActivityDate.Time.UTC().Format("2006-01-02")] = d.EventCount
		}
		dayStr := func(daysAgo int) string {
			d := time.Date(fx.now.Year(), fx.now.Month(), fx.now.Day(), 0, 0, 0, 0, time.UTC)
			return d.AddDate(0, 0, -daysAgo).Format("2006-01-02")
		}
		if bobDateSet[dayStr(1)] < 1 {
			t.Fatalf("ListOwnerActivityDatesSince(bob) missing active capture date %s; got %+v", dayStr(1), bobDateSet)
		}
		for _, forbiddenDay := range []int{2, 3, 4, 5, 6} {
			if count := bobDateSet[dayStr(forbiddenDay)]; count > 0 {
				t.Errorf("ListOwnerActivityDatesSince(bob) leaked activity count=%d on day -%d (%s)", count, forbiddenDay, dayStr(forbiddenDay))
			}
		}

		aliceDates, err := q.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{
			TenantID: acmeTenant, OwnerActorID: fx.aliceActorID, SinceDate: sinceDate, SinceAt: sinceAt,
		})
		if err != nil {
			t.Fatalf("ListOwnerActivityDatesSince(alice): %v", err)
		}
		aliceDateSet := map[string]int64{}
		for _, d := range aliceDates {
			aliceDateSet[d.ActivityDate.Time.UTC().Format("2006-01-02")] = d.EventCount
		}
		for _, activeDay := range []int{1, 2, 3} {
			if aliceDateSet[dayStr(activeDay)] < 1 {
				t.Errorf("ListOwnerActivityDatesSince(alice) missing active capture on day -%d (%s); got %+v", activeDay, dayStr(activeDay), aliceDateSet)
			}
		}
		for _, forbiddenDay := range []int{4, 5, 6} {
			if count := aliceDateSet[dayStr(forbiddenDay)]; count > 0 {
				t.Errorf("ListOwnerActivityDatesSince(alice) leaked deleting/deleted capture count=%d on day -%d (%s)", count, forbiddenDay, dayStr(forbiddenDay))
			}
		}
	})

	// 7. Service-layer verification: Personal Pulse & Life Alchemy services must not
	// serialize any departed or deleting-room secret text into Bob's outputs.
	t.Run("services/PersonalPulseAndLifeAlchemy", func(t *testing.T) {
		pulseSvc := personalpulse.NewService(fx.env.pool, nil, nil, nil, nil)
		edition, err := pulseSvc.GetMomentsEdition(ctx, acmeTenant, fx.bobActorID, personalpulse.MomentsEditionInput{
			Refresh: true,
		})
		if err != nil {
			t.Fatalf("personalpulse.GetMomentsEdition(bob): %v", err)
		}
		pulseJSON, err := json.Marshal(edition)
		if err != nil {
			t.Fatalf("marshal pulse edition: %v", err)
		}
		for _, secret := range []string{
			"SECRET_DEPARTED_PARENT",
			"SECRET_DEPARTED_THREAD",
			"SECRET_DELETING_ROOM",
			"SECRET_THREAD_UNDER_DELETING",
			"SECRET_THREAD_UNDER_DELETED",
			"SECRET_POST_DEPARTURE",
		} {
			if strings.Contains(string(pulseJSON), secret) {
				t.Errorf("personalpulse.GetMomentsEdition(bob) leaked %q in payload", secret)
			}
		}

		alchemySvc := lifealchemy.NewService(fx.env.pool, nil, nil)
		ticket, err := alchemySvc.GenerateTicket(ctx, acmeTenant, fx.bobActorID, lifealchemy.GenerateTicketInput{
			MonthKey: fx.now.Format("2006-01"),
		})
		if err != nil {
			t.Fatalf("lifealchemy.GenerateTicket(bob): %v", err)
		}
		ticketJSON, err := json.Marshal(ticket)
		if err != nil {
			t.Fatalf("marshal life alchemy ticket: %v", err)
		}
		for _, secret := range []string{
			"SECRET_DEPARTED_PARENT",
			"SECRET_DEPARTED_THREAD",
			"SECRET_DELETING_ROOM",
			"SECRET_THREAD_UNDER_DELETING",
			"SECRET_THREAD_UNDER_DELETED",
		} {
			if strings.Contains(string(ticketJSON), secret) {
				t.Errorf("lifealchemy.GenerateTicket(bob) leaked %q in ticket", secret)
			}
		}
		if ticket.Stats.Meetings != 1 {
			t.Errorf("lifealchemy.GenerateTicket(bob) Stats.Meetings = %d, want 1 (only Bob active room)", ticket.Stats.Meetings)
		}
		overview, err := alchemySvc.GetOverview(ctx, acmeTenant, fx.bobActorID, lifealchemy.OverviewInput{
			Day: fx.now.Format("2006-01-02"),
		})
		if err != nil {
			t.Fatalf("lifealchemy.GetOverview(bob): %v", err)
		}
		if overview.Undercurrent.EvidenceDays != 1 {
			t.Errorf("lifealchemy.GetOverview(bob) EvidenceDays = %d, want 1 (only active day -1)", overview.Undercurrent.EvidenceDays)
		}
	})
}

func explainPlanJSON3194(t *testing.T, ctx context.Context, env *testEnv, sqlText string, args ...any) string {
	t.Helper()
	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin explain tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	rows, err := tx.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sqlText, args...)
	if err != nil {
		t.Fatalf("EXPLAIN failed: %v\nSQL:\n%s", err, sqlText)
	}
	defer rows.Close()
	var plan string
	if !rows.Next() {
		t.Fatalf("EXPLAIN returned 0 rows")
	}
	if err := rows.Scan(&plan); err != nil {
		t.Fatalf("scan EXPLAIN JSON: %v", err)
	}
	return plan
}

func TestModified3194QueriesExplainPlansHaveNoLegacyFunctionOrSubplanRegressions(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := seedDepartedMemberPulseAlchemy3194(t)
	ctx := t.Context()

	// Bulk-seed 600 unrelated rooms and captures/messages/routine_runs in the same tenant
	// so PG17 statistics reflect a realistic non-trivial table where index plans matter.
	if _, err := fx.env.pool.Exec(ctx, `
		WITH bulk_rooms AS (
			INSERT INTO public.rooms (id, tenant_id, name, created_by_actor_id)
			SELECT 'rm_bulk3194_' || g, $1, 'Bulk Room ' || g, $2
			FROM generate_series(1, 200) AS g
			RETURNING id
		),
		bulk_vs AS (
			INSERT INTO public.voice_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, purpose,
				provider_room_name, participant_identity, closed_at
			)
			SELECT 'vs_bulk3194_' || r.id, $1, r.id, $2, 'closed', 'hardware_control',
				'vr_' || r.id, 'vp_' || r.id, now()
			FROM bulk_rooms r
			RETURNING id, room_id
		),
		bulk_caps AS (
			INSERT INTO public.capture_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				requested_transcript_start_offset_ms, quick_notes_state, quick_notes
			)
			SELECT 'cap_bulk3194_' || v.room_id || '_' || k, $1, v.room_id, $2, 'finalized', v.id,
				0, 'ready', '{"title":"Bulk"}'::jsonb
			FROM bulk_vs v, generate_series(1, 5) AS k
			RETURNING id
		),
		bulk_msgs AS (
			INSERT INTO public.messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind)
			SELECT 'msg_bulk3194_' || r.id || '_' || k, $1, r.id, $2, 'Bulk conversation line ' || k,
				'[{"type":"text","text":"Bulk conversation line"}]'::jsonb, 'conversation'
			FROM bulk_rooms r, generate_series(1, 10) AS k
			RETURNING id
		)
		SELECT (SELECT count(*) FROM bulk_caps) + (SELECT count(*) FROM bulk_msgs);
	`, acmeTenant, fx.aliceActorID); err != nil {
		t.Fatalf("seed bulk explain workload: %v", err)
	}
	if _, err := fx.env.pool.Exec(ctx, "ANALYZE"); err != nil {
		t.Fatalf("ANALYZE: %v", err)
	}

	// Capture actual sqlc-generated SQL by running queries with an intercepting DB wrapper.
	type probe struct {
		name string
		run  func(q *store.Queries)
	}
	startAt := pgtype.Timestamptz{Time: fx.now.AddDate(0, 0, -14), Valid: true}
	endAt := pgtype.Timestamptz{Time: fx.now.Add(1 * time.Hour), Valid: true}
	sinceDate := pgtype.Date{Time: time.Date(fx.now.Year(), fx.now.Month(), fx.now.Day(), 0, 0, 0, 0, time.UTC).AddDate(0, 0, -14), Valid: true}
	sinceAt := pgtype.Timestamptz{Time: sinceDate.Time, Valid: true}

	probes := []probe{
		{
			name: "AuthorizeMeetingWorkspaceCapture",
			run: func(q *store.Queries) {
				_, _ = q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
					OwnerActorID: fx.bobActorID, CaptureSessionID: fx.capThreadID, TenantID: acmeTenant,
				})
			},
		},
		{
			name: "ForceMarkCaptureQuickNotesPending",
			run: func(q *store.Queries) {
				_, _ = q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{
					ID: fx.capThreadID, TenantID: acmeTenant, OwnerActorID: fx.bobActorID,
				})
			},
		},
		{
			name: "HideMeeting",
			run: func(q *store.Queries) {
				_, _ = q.HideMeeting(ctx, store.HideMeetingParams{
					CaptureSessionID: fx.capThreadID, TenantID: acmeTenant, OwnerActorID: fx.bobActorID,
				})
			},
		},
		{
			name: "ListPulseFinalizedMeetingsWithNotesInRange",
			run: func(q *store.Queries) {
				_, _ = q.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{
					TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 10,
				})
			},
		},
		{
			name: "ListRecentOwnerRoutineRunsForPulse",
			run: func(q *store.Queries) {
				_, _ = q.ListRecentOwnerRoutineRunsForPulse(ctx, store.ListRecentOwnerRoutineRunsForPulseParams{
					TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 20,
				})
			},
		},
		{
			name: "ListRecentBidirectionalConversationsForPulse",
			run: func(q *store.Queries) {
				_, _ = q.ListRecentBidirectionalConversationsForPulse(ctx, store.ListRecentBidirectionalConversationsForPulseParams{
					TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 40,
				})
			},
		},
		{
			name: "ListRecentHumanConversationMessagesForPulse",
			run: func(q *store.Queries) {
				_, _ = q.ListRecentHumanConversationMessagesForPulse(ctx, store.ListRecentHumanConversationMessagesForPulseParams{
					TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 20,
				})
			},
		},
		{
			name: "ListOwnerFinalizedMeetingsInRange",
			run: func(q *store.Queries) {
				_, _ = q.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{
					TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
				})
			},
		},
		{
			name: "ListOwnerActivityDatesSince",
			run: func(q *store.Queries) {
				_, _ = q.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{
					TenantID: acmeTenant, OwnerActorID: fx.bobActorID, SinceDate: sinceDate, SinceAt: sinceAt,
				})
			},
		},
	}

	for _, p := range probes {
		t.Run(p.name, func(t *testing.T) {
			capDB := &sqlCaptureDB3194{}
			p.run(store.New(capDB))
			if capDB.sql == "" {
				t.Fatalf("failed to capture SQL for %s", p.name)
			}
			if strings.Contains(capDB.sql, "collaboration_membership_room_id") {
				t.Fatalf("%s still invokes per-row collaboration_membership_room_id:\n%s", p.name, capDB.sql)
			}
			planJSON := explainPlanJSON3194(t, ctx, fx.env, capDB.sql, capDB.args...)
			if strings.Contains(planJSON, "collaboration_membership_room_id") {
				t.Fatalf("%s EXPLAIN plan references collaboration_membership_room_id:\n%s", p.name, planJSON)
			}
			summary := summarizeExplain3194(t, planJSON)
			t.Logf("EXPLAIN %s: root=%s time=%.3fms shared_blocks=%d temp_written=%d max_seq_loops=%.0f indexes=[%s]",
				p.name, summary.rootType, summary.totalMs, summary.sharedBlocks, summary.tempWritten,
				summary.maxSeqScanLoops, strings.Join(summary.indexesUsed, ","))
			if summary.tempWritten != 0 {
				t.Fatalf("%s spilled %d temp blocks:\n%s", p.name, summary.tempWritten, planJSON)
			}
			if summary.maxSeqScanLoops > 1 {
				t.Fatalf("%s repeated Seq Scan %.0f loops:\n%s", p.name, summary.maxSeqScanLoops, planJSON)
			}
			if summary.sharedBlocks > 300 {
				t.Fatalf("%s shared_blocks=%d exceeded budget 300:\n%s", p.name, summary.sharedBlocks, planJSON)
			}
		})
	}
}

type explainSummary3194 struct {
	rootType        string
	totalMs         float64
	sharedBlocks    int64
	tempWritten     int64
	maxSeqScanLoops float64
	indexesUsed     []string
}

func summarizeExplain3194(t *testing.T, planJSON string) explainSummary3194 {
	t.Helper()
	var raw []map[string]any
	if err := json.Unmarshal([]byte(planJSON), &raw); err != nil || len(raw) == 0 {
		t.Fatalf("parse explain JSON: %v\n%s", err, planJSON)
	}
	root, _ := raw[0]["Plan"].(map[string]any)
	if root == nil {
		t.Fatalf("missing Plan root in explain JSON:\n%s", planJSON)
	}
	toInt64 := func(v any) int64 {
		if f, ok := v.(float64); ok {
			return int64(f)
		}
		return 0
	}
	out := explainSummary3194{
		rootType:     fmt.Sprint(root["Node Type"]),
		sharedBlocks: toInt64(root["Shared Hit Blocks"]) + toInt64(root["Shared Read Blocks"]),
		tempWritten:  toInt64(root["Temp Written Blocks"]),
	}
	if ms, ok := root["Actual Total Time"].(float64); ok {
		out.totalMs = ms
	}
	seenIdx := map[string]bool{}
	var walk func(node map[string]any)
	walk = func(node map[string]any) {
		if node == nil {
			return
		}
		if nt, _ := node["Node Type"].(string); nt == "Seq Scan" {
			if loops, ok := node["Actual Loops"].(float64); ok && loops > out.maxSeqScanLoops {
				out.maxSeqScanLoops = loops
			}
		}
		if idx, ok := node["Index Name"].(string); ok && idx != "" && !seenIdx[idx] {
			seenIdx[idx] = true
			out.indexesUsed = append(out.indexesUsed, idx)
		}
		if plans, ok := node["Plans"].([]any); ok {
			for _, child := range plans {
				if cm, ok := child.(map[string]any); ok {
					walk(cm)
				}
			}
		}
	}
	walk(root)
	return out
}

type sqlCaptureDB3194 struct {
	sql  string
	args []any
}

func (c *sqlCaptureDB3194) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	c.sql = sql
	c.args = args
	return pgconn.CommandTag{}, fmt.Errorf("capture")
}

func (c *sqlCaptureDB3194) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	c.sql = sql
	c.args = args
	return nil, fmt.Errorf("capture")
}

func (c *sqlCaptureDB3194) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	c.sql = sql
	c.args = args
	return errRow3194{}
}

type errRow3194 struct{}

func (errRow3194) Scan(...any) error { return fmt.Errorf("capture") }
