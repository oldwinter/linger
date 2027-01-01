package integration_test

import (
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TestGrandchildThreadsUnderDeletingOrDeletedAncestorsBlocked3194 proves that
// when a user holds a direct room_members row on an active child room C whose
// parent room P is deleting or soft-deleted, Branch 2 of accessible_rooms /
// accessible_capture_rooms (mr.parent_room_id IS NULL) blocks an active
// grandchild thread G (G.parent_room_id = C.id) across all 6 Personal Pulse
// and Life Alchemy queries, while preserving active root and depth-1 thread
// visibility.
func TestGrandchildThreadsUnderDeletingOrDeletedAncestorsBlocked3194(t *testing.T) {
	allowParallelIntegrationTest(t)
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
	dayOffset := func(daysAgo int) time.Time {
		d := time.Date(now.Year(), now.Month(), now.Day(), 12, 0, 0, 0, time.UTC)
		return d.AddDate(0, 0, -daysAgo)
	}

	// Control hierarchy: active root R -> active depth-1 thread T (Bob active member of R).
	activeRootID := "rm_gc3194_root_" + suffix
	activeThreadID := "rm_gc3194_thread_" + suffix
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
		VALUES ($1, $2, 'Active Root 3194', $3)
	`, activeRootID, acmeTenant, aliceActorID)
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3), ($1, $2, $4, 'member', $3)
	`, activeRootID, acmeTenant, aliceActorID, bobActorID)
	rootMsgActive := "msg_gc3194_root_active_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb, $5)
	`, rootMsgActive, acmeTenant, activeRootID, aliceActorID, now.Add(-3*time.Hour))
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Active Depth-1 Thread 3194', $3, $4, $5)
	`, activeThreadID, acmeTenant, aliceActorID, activeRootID, rootMsgActive)

	// Grandchild leak vector A: deleting parent P_del -> active child C_del
	// (Bob holds direct room_members row on C_del) -> active grandchild G_del.
	pDeletingID := "rm_gc3194_p_del_" + suffix
	cDeletingID := "rm_gc3194_c_del_" + suffix
	gDeletingID := "rm_gc3194_g_del_" + suffix
	mustExec(`
		INSERT INTO rooms (
			id, tenant_id, name, created_by_actor_id,
			deletion_started_at, deletion_started_by_actor_id
		) VALUES ($1, $2, 'Deleting Ancestor P', $3, $4, $3)
	`, pDeletingID, acmeTenant, aliceActorID, now.Add(-30*time.Minute))
	msgPDelRoot := "msg_gc3194_pdel_root_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb, $5)
	`, msgPDelRoot, acmeTenant, pDeletingID, aliceActorID, now.Add(-3*time.Hour))
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Active Child C Under Deleting P', $3, $4, $5)
	`, cDeletingID, acmeTenant, aliceActorID, pDeletingID, msgPDelRoot)
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'member', $4)
	`, cDeletingID, acmeTenant, bobActorID, aliceActorID)
	msgCDelRoot := "msg_gc3194_cdel_root_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb, $5)
	`, msgCDelRoot, acmeTenant, cDeletingID, aliceActorID, now.Add(-2*time.Hour))
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Active Grandchild G Under Deleting P', $3, $4, $5)
	`, gDeletingID, acmeTenant, aliceActorID, cDeletingID, msgCDelRoot)

	// Grandchild leak vector B: soft-deleted parent P_gone -> active child C_gone
	// (Bob holds direct room_members row on C_gone) -> active grandchild G_gone.
	pDeletedID := "rm_gc3194_p_gone_" + suffix
	cDeletedID := "rm_gc3194_c_gone_" + suffix
	gDeletedID := "rm_gc3194_g_gone_" + suffix
	mustExec(`
		INSERT INTO rooms (
			id, tenant_id, name, created_by_actor_id,
			deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id
		) VALUES ($1, $2, 'Deleted Ancestor P', $3, $4, $3, $5, $3)
	`, pDeletedID, acmeTenant, aliceActorID, now.Add(-45*time.Minute), now.Add(-30*time.Minute))
	msgPGoneRoot := "msg_gc3194_pgone_root_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb, $5)
	`, msgPGoneRoot, acmeTenant, pDeletedID, aliceActorID, now.Add(-3*time.Hour))
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Active Child C Under Deleted P', $3, $4, $5)
	`, cDeletedID, acmeTenant, aliceActorID, pDeletedID, msgPGoneRoot)
	mustExec(`
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'member', $4)
	`, cDeletedID, acmeTenant, bobActorID, aliceActorID)
	msgCGoneRoot := "msg_gc3194_cgone_root_" + suffix
	mustExec(`
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'root', '[{"type":"text","text":"root"}]'::jsonb, $5)
	`, msgCGoneRoot, acmeTenant, cDeletedID, aliceActorID, now.Add(-2*time.Hour))
	mustExec(`
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Active Grandchild G Under Deleted P', $3, $4, $5)
	`, gDeletedID, acmeTenant, aliceActorID, cDeletedID, msgCGoneRoot)

	seedCap := func(capID, roomID, title string, createdAt time.Time) {
		t.Helper()
		vsID := "vs_" + capID
		mustExec(`
			INSERT INTO voice_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, purpose,
				provider_room_name, participant_identity, closed_at
			) VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, $7)
		`, vsID, acmeTenant, roomID, aliceActorID, "vroom-"+capID, "vp-"+capID, createdAt)
		mustExec(`
			INSERT INTO capture_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
				requested_transcript_start_offset_ms, quick_notes_state, quick_notes, created_at, updated_at
			) VALUES (
				$1, $2, $3, $4, 'finalized', $5, 0, 'ready',
				jsonb_build_object('title', $6::text), $7, $7
			)
		`, capID, acmeTenant, roomID, aliceActorID, vsID, title, createdAt)
	}
	seedRun := func(runID, roomID, name, summary string, at time.Time) {
		t.Helper()
		remID := "rem_" + runID
		mustExec(`
			INSERT INTO room_reminders (
				id, tenant_id, room_id, name, cadence_kind, timezone, hour, minute, next_run_at,
				instruction, enabled, created_by_actor_id
			) VALUES ($1, $2, $3, $4, 'daily', 'UTC', 9, 0, $5, 'Prompt', true, $6)
		`, remID, acmeTenant, roomID, name, at.Add(24*time.Hour), aliceActorID)
		mustExec(`
			INSERT INTO routine_runs (
				id, tenant_id, room_id, routine_id, trigger_kind, status,
				started_at, finished_at, summary
			) VALUES ($1, $2, $3, $4, 'scheduled', 'succeeded', $5, $5, $6)
		`, runID, acmeTenant, roomID, remID, at, summary)
	}
	seedMsg := func(msgID, roomID, authorID, body string, at time.Time) {
		t.Helper()
		mustExec(`
			INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
			VALUES ($1, $2, $3, $4, $5, jsonb_build_array(jsonb_build_object('type', 'text', 'text', $5::text)), 'conversation', $6)
		`, msgID, acmeTenant, roomID, authorID, body, at)
	}

	capActiveID := "cap_gc3194_active_" + suffix
	capGDelID := "cap_gc3194_gdel_" + suffix
	capGGoneID := "cap_gc3194_ggone_" + suffix
	seedCap(capActiveID, activeThreadID, "Active Thread Meeting", dayOffset(1))
	seedCap(capGDelID, gDeletingID, "Grandchild Deleting Meeting", dayOffset(2))
	seedCap(capGGoneID, gDeletedID, "Grandchild Deleted Meeting", dayOffset(3))

	runActiveID := "run_gc3194_active_" + suffix
	runGDelID := "run_gc3194_gdel_" + suffix
	runGGoneID := "run_gc3194_ggone_" + suffix
	seedRun(runActiveID, activeThreadID, "Active Thread Routine", "Active thread routine completed cleanly", now.Add(-15*time.Minute))
	seedRun(runGDelID, gDeletingID, "Grandchild Deleting Routine", "Grandchild deleting routine secret summary", now.Add(-20*time.Minute))
	seedRun(runGGoneID, gDeletedID, "Grandchild Deleted Routine", "Grandchild deleted routine secret summary", now.Add(-25*time.Minute))

	msgActivePeerID := "msg_gc3194_act_peer_" + suffix
	msgActiveBobID := "msg_gc3194_act_bob_" + suffix
	msgGDelPeerID := "msg_gc3194_gdel_peer_" + suffix
	msgGDelBobID := "msg_gc3194_gdel_bob_" + suffix
	msgGGonePeerID := "msg_gc3194_ggone_peer_" + suffix
	msgGGoneBobID := "msg_gc3194_ggone_bob_" + suffix
	seedMsg(msgActivePeerID, activeThreadID, aliceActorID, "Alice active depth-1 thread message", now.Add(-10*time.Minute))
	seedMsg(msgActiveBobID, activeThreadID, bobActorID, "Bob active depth-1 thread message", now.Add(-11*time.Minute))
	seedMsg(msgGDelPeerID, gDeletingID, aliceActorID, "Secret grandchild under deleting parent peer", now.Add(-12*time.Minute))
	seedMsg(msgGDelBobID, gDeletingID, bobActorID, "Secret grandchild under deleting parent bob", now.Add(-13*time.Minute))
	seedMsg(msgGGonePeerID, gDeletedID, aliceActorID, "Secret grandchild under deleted parent peer", now.Add(-14*time.Minute))
	seedMsg(msgGGoneBobID, gDeletedID, bobActorID, "Secret grandchild under deleted parent bob", now.Add(-15*time.Minute))

	q := store.New(env.pool)
	startAt := pgtype.Timestamptz{Time: now.AddDate(0, 0, -14), Valid: true}
	endAt := pgtype.Timestamptz{Time: now.Add(1 * time.Hour), Valid: true}
	sinceDate := pgtype.Date{Time: time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC).AddDate(0, 0, -14), Valid: true}
	sinceAt := pgtype.Timestamptz{Time: sinceDate.Time, Valid: true}

	// 1. ListPulseFinalizedMeetingsWithNotesInRange
	pulseMeetings, err := q.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{
		TenantID: acmeTenant, OwnerActorID: bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListPulseFinalizedMeetingsWithNotesInRange: %v", err)
	}
	seenPulseMeetings := map[string]bool{}
	for _, m := range pulseMeetings {
		seenPulseMeetings[m.ID] = true
	}
	if !seenPulseMeetings[capActiveID] {
		t.Fatalf("ListPulseFinalizedMeetingsWithNotesInRange missing active thread capture %s", capActiveID)
	}
	for _, leaked := range []string{capGDelID, capGGoneID} {
		if seenPulseMeetings[leaked] {
			t.Fatalf("ListPulseFinalizedMeetingsWithNotesInRange leaked grandchild capture %s", leaked)
		}
	}

	// 2. ListRecentOwnerRoutineRunsForPulse
	runs, err := q.ListRecentOwnerRoutineRunsForPulse(ctx, store.ListRecentOwnerRoutineRunsForPulseParams{
		TenantID: acmeTenant, OwnerActorID: bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListRecentOwnerRoutineRunsForPulse: %v", err)
	}
	seenRuns := map[string]bool{}
	for _, r := range runs {
		seenRuns[r.ID] = true
	}
	if !seenRuns[runActiveID] {
		t.Fatalf("ListRecentOwnerRoutineRunsForPulse missing active thread run %s", runActiveID)
	}
	for _, leaked := range []string{runGDelID, runGGoneID} {
		if seenRuns[leaked] {
			t.Fatalf("ListRecentOwnerRoutineRunsForPulse leaked grandchild run %s", leaked)
		}
	}

	// 3. ListRecentBidirectionalConversationsForPulse
	biMsgs, err := q.ListRecentBidirectionalConversationsForPulse(ctx, store.ListRecentBidirectionalConversationsForPulseParams{
		TenantID: acmeTenant, OwnerActorID: bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListRecentBidirectionalConversationsForPulse: %v", err)
	}
	seenBi := map[string]bool{}
	for _, m := range biMsgs {
		seenBi[m.ID] = true
	}
	if !seenBi[msgActivePeerID] || !seenBi[msgActiveBobID] {
		t.Fatalf("ListRecentBidirectionalConversationsForPulse missing active depth-1 thread messages")
	}
	for _, leaked := range []string{msgGDelPeerID, msgGDelBobID, msgGGonePeerID, msgGGoneBobID} {
		if seenBi[leaked] {
			t.Fatalf("ListRecentBidirectionalConversationsForPulse leaked grandchild msg %s", leaked)
		}
	}

	// 4. ListRecentHumanConversationMessagesForPulse
	humanMsgs, err := q.ListRecentHumanConversationMessagesForPulse(ctx, store.ListRecentHumanConversationMessagesForPulseParams{
		TenantID: acmeTenant, OwnerActorID: bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListRecentHumanConversationMessagesForPulse: %v", err)
	}
	seenHuman := map[string]bool{}
	for _, m := range humanMsgs {
		seenHuman[m.ID] = true
	}
	if !seenHuman[msgActiveBobID] {
		t.Fatalf("ListRecentHumanConversationMessagesForPulse missing active depth-1 thread msg %s", msgActiveBobID)
	}
	for _, leaked := range []string{msgGDelBobID, msgGGoneBobID} {
		if seenHuman[leaked] {
			t.Fatalf("ListRecentHumanConversationMessagesForPulse leaked grandchild msg %s", leaked)
		}
	}

	// 5. ListOwnerFinalizedMeetingsInRange
	alchemyMeetings, err := q.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{
		TenantID: acmeTenant, OwnerActorID: bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListOwnerFinalizedMeetingsInRange: %v", err)
	}
	seenAlchemy := map[string]bool{}
	for _, m := range alchemyMeetings {
		seenAlchemy[m.ID] = true
	}
	if !seenAlchemy[capActiveID] {
		t.Fatalf("ListOwnerFinalizedMeetingsInRange missing active thread capture %s", capActiveID)
	}
	for _, leaked := range []string{capGDelID, capGGoneID} {
		if seenAlchemy[leaked] {
			t.Fatalf("ListOwnerFinalizedMeetingsInRange leaked grandchild capture %s", leaked)
		}
	}

	// 6. ListOwnerActivityDatesSince
	dates, err := q.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{
		TenantID: acmeTenant, OwnerActorID: bobActorID, SinceDate: sinceDate, SinceAt: sinceAt,
	})
	if err != nil {
		t.Fatalf("ListOwnerActivityDatesSince: %v", err)
	}
	dateCounts := map[string]int64{}
	for _, d := range dates {
		dateCounts[d.ActivityDate.Time.UTC().Format("2006-01-02")] = d.EventCount
	}
	dayStr := func(daysAgo int) string {
		d := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
		return d.AddDate(0, 0, -daysAgo).Format("2006-01-02")
	}
	if dateCounts[dayStr(1)] < 1 {
		t.Fatalf("ListOwnerActivityDatesSince missing active depth-1 thread capture on %s", dayStr(1))
	}
	for _, forbiddenDay := range []int{2, 3} {
		if count := dateCounts[dayStr(forbiddenDay)]; count > 0 {
			t.Fatalf("ListOwnerActivityDatesSince leaked grandchild activity count=%d on day -%d (%s)", count, forbiddenDay, dayStr(forbiddenDay))
		}
	}
}
