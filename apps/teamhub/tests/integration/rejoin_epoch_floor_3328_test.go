package integration_test

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalpulse"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TestRejoinEpochFloorBlocksGapWindowRecords3328 proves Finding 4 on real PG17:
// when a member departs (or is removed) at t1 and rejoins at t3 under a new
// membership_epoch_id with room_membership_event_floors.floor_room_seq > 0,
// gap-window confidential captures, messages, and routine runs from t2 are
// excluded across UI, Agent API, Personal Pulse, and Life Alchemy (including
// gap-window child threads), while post-rejoin t4 records and single-epoch
// members pass with zero EXPLAIN temp spills.
func TestRejoinEpochFloorBlocksGapWindowRecords3328(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newFixture3328Auth(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Distinct UTC days so ListOwnerActivityDatesSince separates gap vs post-rejoin cleanly.
	dayAt := func(daysAgo, hour int) time.Time {
		d := time.Date(now.Year(), now.Month(), now.Day(), hour, 0, 0, 0, time.UTC)
		return d.AddDate(0, 0, -daysAgo)
	}
	t0 := dayAt(5, 10)
	t1 := dayAt(4, 10)
	t2 := dayAt(3, 12)
	t3 := dayAt(2, 10)
	t4 := dayAt(1, 12)

	// Room A: Departure via room_member_states.left_at on epoch_1 -> rejoin on epoch_2 (floor_room_seq = 2).
	roomA := "rm_3328_rejoin_a_" + suffix
	threadAGap := "rm_3328_rejoin_agap_" + suffix
	threadAAfter := "rm_3328_rejoin_aaft_" + suffix
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Rejoin Room A', $3, $4)`,
		roomA, acmeTenant, fx.aliceActorID, t0)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomA, acmeTenant, fx.aliceActorID, fx.bobActorID, t0, "ep_alice_a_"+suffix, "ep_bob_a1_"+suffix)

	// t1: Bob departs roomA on epoch_1.
	fx.mustExec(t, `INSERT INTO room_member_states (room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
		VALUES ($1, $2, $3, 1, $4)`, roomA, fx.bobActorID, t1, "ep_bob_a1_"+suffix)

	// t2 (gap window): events seq=1..2, confidential capGap, msgGap (seq=2), msgGapNoSeq (NULL seq),
	// runGap, plus a gap-window child thread threadAGap.
	msgGapA := "msg_3328_gap_a_" + suffix
	msgGapANoSeq := "msg_3328_gap_anoseq_" + suffix
	msgGapABob := "msg_3328_gap_abob_" + suffix
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.participation.changed', $4, $4, '{"kind":"room.participation.changed","status":"left"}'::jsonb, $5),
		($6, $2, $3, 2, 'message.created', $7, $8, '{"kind":"message.created"}'::jsonb, $9)`,
		"ev_a1_"+suffix, acmeTenant, roomA, fx.bobActorID, t1,
		"ev_a2_"+suffix, fx.aliceActorID, msgGapA, t2)
	fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, created_at) VALUES
		($1, $2, $3, $4, 'SECRET_GAP_MSG_SEQ2', '[{"type":"text","text":"SECRET_GAP_MSG_SEQ2"}]'::jsonb, 'conversation', 2, $5),
		($6, $2, $3, $4, 'SECRET_GAP_MSG_NOSEQ', '[{"type":"text","text":"SECRET_GAP_MSG_NOSEQ"}]'::jsonb, 'conversation', NULL, $5),
		($7, $2, $3, $8, 'SECRET_GAP_MSG_BOB_OWN', '[{"type":"text","text":"SECRET_GAP_MSG_BOB_OWN"}]'::jsonb, 'conversation', 1, $5)`,
		msgGapA, acmeTenant, roomA, fx.aliceActorID, t2,
		msgGapANoSeq, msgGapABob, fx.bobActorID)

	capGapA := "cap_3328_gap_a_" + suffix
	fx.seedCapture(t, capGapA, roomA, fx.aliceActorID, "SECRET_GAP_MEETING_A", t2, nil)

	// Gap child thread created at t2 under roomA.
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, 'Gap Thread A', $3, $4, $5, $6)`,
		threadAGap, acmeTenant, fx.aliceActorID, roomA, msgGapA, t2)
	capGapThreadA := "cap_3328_gap_tha_" + suffix
	fx.seedCapture(t, capGapThreadA, threadAGap, fx.aliceActorID, "SECRET_GAP_THREAD_MEETING_A", t2, nil)

	seedRun := func(runID, roomID, name, summary string, at time.Time) {
		t.Helper()
		remID := "rem_" + runID
		fx.mustExec(t, `INSERT INTO room_reminders (id, tenant_id, room_id, name, cadence_kind, timezone, hour, minute, next_run_at, instruction, enabled, created_by_actor_id)
			VALUES ($1, $2, $3, $4, 'daily', 'UTC', 9, 0, $5, 'Prompt', true, $6)`,
			remID, acmeTenant, roomID, name, at.Add(24*time.Hour), fx.aliceActorID)
		fx.mustExec(t, `INSERT INTO routine_runs (id, tenant_id, room_id, routine_id, trigger_kind, status, started_at, finished_at, summary)
			VALUES ($1, $2, $3, $4, 'scheduled', 'succeeded', $5, $5, $6)`,
			runID, acmeTenant, roomID, remID, at, summary)
	}
	runGapA := "run_3328_gap_a_" + suffix
	seedRun(runGapA, roomA, "SECRET_GAP_ROUTINE_A", "SECRET_GAP_ROUTINE_SUMMARY_A", t2)

	// t3: Bob rejoins roomA under NEW membership_epoch_id -> trigger snapshots floor_room_seq = 2!
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomA, fx.bobActorID)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomA, acmeTenant, fx.bobActorID, fx.aliceActorID, t3, "ep_bob_a2_"+suffix)

	var recordedFloor int64
	if err := fx.env.pool.QueryRow(ctx, `
		SELECT floor_room_seq FROM room_membership_event_floors WHERE membership_epoch_id = $1 AND room_id = $2
	`, "ep_bob_a2_"+suffix, roomA).Scan(&recordedFloor); err != nil || recordedFloor != 2 {
		t.Fatalf("recorded floor_room_seq=%d err=%v, want 2", recordedFloor, err)
	}

	// t4 (post-rejoin): capAfter, msgAfter (seq=3), msgAfterBob (seq=4), runAfter, and new thread threadAAfter.
	msgAfterA := "msg_3328_after_a_" + suffix
	msgAfterABob := "msg_3328_after_abob_" + suffix
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 3, 'message.created', $4, $5, '{"kind":"message.created"}'::jsonb, $6),
		($7, $2, $3, 4, 'message.created', $8, $9, '{"kind":"message.created"}'::jsonb, $6)`,
		"ev_a3_"+suffix, acmeTenant, roomA, fx.aliceActorID, msgAfterA, t4,
		"ev_a4_"+suffix, fx.bobActorID, msgAfterABob)
	fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, created_at) VALUES
		($1, $2, $3, $4, 'VISIBLE_AFTER_REJOIN_PEER', '[{"type":"text","text":"VISIBLE_AFTER_REJOIN_PEER"}]'::jsonb, 'conversation', 3, $5),
		($6, $2, $3, $7, 'VISIBLE_AFTER_REJOIN_BOB', '[{"type":"text","text":"VISIBLE_AFTER_REJOIN_BOB"}]'::jsonb, 'conversation', 4, $5)`,
		msgAfterA, acmeTenant, roomA, fx.aliceActorID, t4, msgAfterABob, fx.bobActorID)

	capAfterA := "cap_3328_after_a_" + suffix
	fx.seedCapture(t, capAfterA, roomA, fx.aliceActorID, "VISIBLE_AFTER_REJOIN_MEETING_A", t4, nil)

	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, 'After Thread A', $3, $4, $5, $6)`,
		threadAAfter, acmeTenant, fx.aliceActorID, roomA, msgAfterA, t4)
	capAfterThreadA := "cap_3328_after_tha_" + suffix
	fx.seedCapture(t, capAfterThreadA, threadAAfter, fx.aliceActorID, "VISIBLE_AFTER_THREAD_A", t4, nil)

	runAfterA := "run_3328_after_a_" + suffix
	seedRun(runAfterA, roomA, "VISIBLE_AFTER_ROUTINE_A", "Post-rejoin routine completed cleanly", t4)

	// Room B: Removal via room.member.removed event at t1 (NO room_member_states.left_at) -> gap at t2 -> rejoin at t3.
	roomB := "rm_3328_rejoin_b_" + suffix
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Rejoin Room B', $3, $4)`,
		roomB, acmeTenant, fx.aliceActorID, t0)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $4, $5)`,
		roomB, acmeTenant, fx.aliceActorID, t0, "ep_alice_b_"+suffix)
	msgGapB := "msg_3328_gap_b_" + suffix
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.member.removed', $4, $5, '{"kind":"room.member.removed"}'::jsonb, $6),
		($7, $2, $3, 2, 'message.created', $4, $8, '{"kind":"message.created"}'::jsonb, $9)`,
		"ev_b1_"+suffix, acmeTenant, roomB, fx.aliceActorID, fx.bobActorID, t1,
		"ev_b2_"+suffix, msgGapB, t2)
	fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, created_at) VALUES
		($1, $2, $3, $4, 'SECRET_REMOVED_GAP_MSG_B', '[{"type":"text","text":"SECRET_REMOVED_GAP_MSG_B"}]'::jsonb, 'conversation', 2, $5)`,
		msgGapB, acmeTenant, roomB, fx.aliceActorID, t2)
	capGapB := "cap_3328_gap_b_" + suffix
	fx.seedCapture(t, capGapB, roomB, fx.aliceActorID, "SECRET_REMOVED_GAP_MEETING_B", t2, nil)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomB, acmeTenant, fx.bobActorID, fx.aliceActorID, t3, "ep_bob_b2_"+suffix)
	capAfterB := "cap_3328_after_b_" + suffix
	fx.seedCapture(t, capAfterB, roomB, fx.aliceActorID, "VISIBLE_AFTER_REMOVAL_REJOIN_B", t4, nil)

	// 1. Group 1 (Store + all 9 UI + all 8 Agent endpoints): gap captures denied, post-rejoin allowed.
	for _, tc := range []struct {
		label string
		capID string
	}{
		{"gap_room_a", capGapA},
		{"gap_thread_a", capGapThreadA},
		{"gap_removed_room_b", capGapB},
	} {
		t.Run("group1/denied/"+tc.label, func(t *testing.T) {
			fx.assertAllDenied(t, tc.label, fx.bobActorID, fx.bob, fx.bobAgentToken, tc.capID)
		})
	}
	q := store.New(fx.env.pool)
	for _, capID := range []string{capAfterA, capAfterThreadA, capAfterB} {
		if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			OwnerActorID: fx.bobActorID, CaptureSessionID: capID, TenantID: acmeTenant,
		}); err != nil {
			t.Fatalf("post-rejoin Bob AuthorizeMeetingWorkspaceCapture(%s): %v", capID, err)
		}
		if status, _, body := fx.env.request(fx.bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+capID+"/transcript", nil, ""); status != http.StatusOK {
			t.Fatalf("post-rejoin Bob UI transcript(%s)=%d want 200 body=%s", capID, status, body)
		}
		if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodGet, "/api/agent/v1/meetings/transcript?capture_id="+capID, nil); status != http.StatusOK {
			t.Fatalf("post-rejoin Bob Agent transcript(%s)=%d want 200 body=%s", capID, status, body)
		}
	}

	// Single-epoch owner Alice (floor_room_seq = 0) retains full access to capGapA and capGapB.
	for _, capID := range []string{capGapA, capGapThreadA, capGapB} {
		if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
			OwnerActorID: fx.aliceActorID, CaptureSessionID: capID, TenantID: acmeTenant,
		}); err != nil {
			t.Fatalf("single-epoch Alice AuthorizeMeetingWorkspaceCapture(%s): %v", capID, err)
		}
	}

	// 2. Group 2 Store queries: Pulse + Life Alchemy exclude all gap records and keep post-rejoin records.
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
	seenPulseMtgs := map[string]bool{}
	for _, m := range pulseMtgs {
		seenPulseMtgs[m.ID] = true
	}
	for _, leaked := range []string{capGapA, capGapThreadA, capGapB} {
		if seenPulseMtgs[leaked] {
			t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange leaked gap capture %s", leaked)
		}
	}
	for _, want := range []string{capAfterA, capAfterThreadA, capAfterB} {
		if !seenPulseMtgs[want] {
			t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange missing post-rejoin capture %s", want)
		}
	}

	pulseRuns, err := q.ListRecentOwnerRoutineRunsForPulse(ctx, store.ListRecentOwnerRoutineRunsForPulseParams{
		TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListRecentOwnerRoutineRunsForPulse: %v", err)
	}
	seenRuns := map[string]bool{}
	for _, r := range pulseRuns {
		seenRuns[r.ID] = true
	}
	if seenRuns[runGapA] {
		t.Errorf("ListRecentOwnerRoutineRunsForPulse leaked gap run %s", runGapA)
	}
	if !seenRuns[runAfterA] {
		t.Errorf("ListRecentOwnerRoutineRunsForPulse missing post-rejoin run %s", runAfterA)
	}

	biMsgs, err := q.ListRecentBidirectionalConversationsForPulse(ctx, store.ListRecentBidirectionalConversationsForPulseParams{
		TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListRecentBidirectionalConversationsForPulse: %v", err)
	}
	seenBi := map[string]bool{}
	for _, m := range biMsgs {
		seenBi[m.ID] = true
	}
	for _, leaked := range []string{msgGapA, msgGapANoSeq, msgGapABob, msgGapB} {
		if seenBi[leaked] {
			t.Errorf("ListRecentBidirectionalConversationsForPulse leaked gap msg %s", leaked)
		}
	}
	if !seenBi[msgAfterA] || !seenBi[msgAfterABob] {
		t.Errorf("ListRecentBidirectionalConversationsForPulse missing post-rejoin msgs: %+v", seenBi)
	}

	humanMsgs, err := q.ListRecentHumanConversationMessagesForPulse(ctx, store.ListRecentHumanConversationMessagesForPulseParams{
		TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50,
	})
	if err != nil {
		t.Fatalf("ListRecentHumanConversationMessagesForPulse: %v", err)
	}
	seenHuman := map[string]bool{}
	for _, m := range humanMsgs {
		seenHuman[m.ID] = true
	}
	if seenHuman[msgGapABob] {
		t.Errorf("ListRecentHumanConversationMessagesForPulse leaked gap msg %s", msgGapABob)
	}
	if !seenHuman[msgAfterABob] {
		t.Errorf("ListRecentHumanConversationMessagesForPulse missing post-rejoin msg %s", msgAfterABob)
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
	for _, leaked := range []string{capGapA, capGapThreadA, capGapB} {
		if seenAlch[leaked] {
			t.Errorf("ListOwnerFinalizedMeetingsInRange leaked gap capture %s", leaked)
		}
	}
	for _, want := range []string{capAfterA, capAfterThreadA, capAfterB} {
		if !seenAlch[want] {
			t.Errorf("ListOwnerFinalizedMeetingsInRange missing post-rejoin capture %s", want)
		}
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
	if c := dateCounts[t2.UTC().Format("2006-01-02")]; c > 0 {
		t.Errorf("ListOwnerActivityDatesSince leaked gap day count=%d on %s", c, t2.UTC().Format("2006-01-02"))
	}
	if c := dateCounts[t4.UTC().Format("2006-01-02")]; c < 3 {
		t.Errorf("ListOwnerActivityDatesSince missing post-rejoin day counts=%d want >=3 on %s", c, t4.UTC().Format("2006-01-02"))
	}

	// 3. Service layer: Personal Pulse & Life Alchemy payloads contain zero gap secrets.
	pulseSvc := personalpulse.NewService(fx.env.pool, nil, nil, nil, nil)
	edition, err := pulseSvc.GetMomentsEdition(ctx, acmeTenant, fx.bobActorID, personalpulse.MomentsEditionInput{Refresh: true})
	if err != nil {
		t.Fatalf("personalpulse.GetMomentsEdition(bob): %v", err)
	}
	pulseJSON, err := json.Marshal(edition)
	if err != nil {
		t.Fatalf("marshal pulse: %v", err)
	}
	for _, secret := range []string{"SECRET_GAP_", "SECRET_REMOVED_GAP_"} {
		if strings.Contains(string(pulseJSON), secret) {
			t.Errorf("Personal Pulse leaked %q in payload", secret)
		}
	}

	alchemySvc := lifealchemy.NewService(fx.env.pool, nil, nil)
	ticket, err := alchemySvc.GenerateTicket(ctx, acmeTenant, fx.bobActorID, lifealchemy.GenerateTicketInput{
		MonthKey: t4.Format("2006-01"),
	})
	if err != nil {
		t.Fatalf("lifealchemy.GenerateTicket(bob): %v", err)
	}
	ticketJSON, err := json.Marshal(ticket)
	if err != nil {
		t.Fatalf("marshal ticket: %v", err)
	}
	for _, secret := range []string{"SECRET_GAP_", "SECRET_REMOVED_GAP_"} {
		if strings.Contains(string(ticketJSON), secret) {
			t.Errorf("Life Alchemy ticket leaked %q", secret)
		}
	}

	// 4. EXPLAIN (ANALYZE, BUFFERS) verification on the active rejoin-floor path: 0 temp spills.
	if _, err := fx.env.pool.Exec(ctx, "ANALYZE"); err != nil {
		t.Fatalf("ANALYZE: %v", err)
	}
	probes := []struct {
		name string
		run  func(q *store.Queries)
	}{
		{"AuthorizeMeetingWorkspaceCapture", func(q *store.Queries) {
			_, _ = q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{OwnerActorID: fx.bobActorID, CaptureSessionID: capGapA, TenantID: acmeTenant})
		}},
		{"ForceMarkCaptureQuickNotesPending", func(q *store.Queries) {
			_, _ = q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{ID: capGapA, TenantID: acmeTenant, OwnerActorID: fx.bobActorID})
		}},
		{"HideMeeting", func(q *store.Queries) {
			_, _ = q.HideMeeting(ctx, store.HideMeetingParams{CaptureSessionID: capGapA, TenantID: acmeTenant, OwnerActorID: fx.bobActorID})
		}},
		{"ListPulseFinalizedMeetingsWithNotesInRange", func(q *store.Queries) {
			_, _ = q.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 20})
		}},
		{"ListRecentOwnerRoutineRunsForPulse", func(q *store.Queries) {
			_, _ = q.ListRecentOwnerRoutineRunsForPulse(ctx, store.ListRecentOwnerRoutineRunsForPulseParams{TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 20})
		}},
		{"ListRecentBidirectionalConversationsForPulse", func(q *store.Queries) {
			_, _ = q.ListRecentBidirectionalConversationsForPulse(ctx, store.ListRecentBidirectionalConversationsForPulseParams{TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 40})
		}},
		{"ListRecentHumanConversationMessagesForPulse", func(q *store.Queries) {
			_, _ = q.ListRecentHumanConversationMessagesForPulse(ctx, store.ListRecentHumanConversationMessagesForPulseParams{TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 20})
		}},
		{"ListOwnerFinalizedMeetingsInRange", func(q *store.Queries) {
			_, _ = q.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{TenantID: acmeTenant, OwnerActorID: fx.bobActorID, StartAt: startAt, EndAt: endAt, LimitRows: 50})
		}},
		{"ListOwnerActivityDatesSince", func(q *store.Queries) {
			_, _ = q.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{TenantID: acmeTenant, OwnerActorID: fx.bobActorID, SinceDate: sinceDate, SinceAt: sinceAt})
		}},
	}
	for _, p := range probes {
		t.Run("explain/"+p.name, func(t *testing.T) {
			capDB := &sqlCaptureDB3194{}
			p.run(store.New(capDB))
			planJSON := explainPlanJSON3194(t, ctx, fx.env, capDB.sql, capDB.args...)
			summary := summarizeExplain3194(t, planJSON)
			t.Logf("EXPLAIN rejoin %s: root=%s time=%.3fms shared_blocks=%d temp_written=%d",
				p.name, summary.rootType, summary.totalMs, summary.sharedBlocks, summary.tempWritten)
			if summary.tempWritten != 0 {
				t.Fatalf("%s spilled %d temp blocks:\n%s", p.name, summary.tempWritten, planJSON)
			}
			if summary.sharedBlocks > 300 {
				t.Fatalf("%s shared_blocks=%d exceeded budget 300:\n%s", p.name, summary.sharedBlocks, planJSON)
			}
		})
	}
}
