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
			remID, acmeTenant, roomID, name, now.Add(24*time.Hour), fx.aliceActorID)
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
	runExplainZeroSpill3328(t, fx, fx.bobActorID, capGapA, startAt, endAt, sinceAt, sinceDate)
}

func assertZeroTempReadBlocks3328(t *testing.T, label, planJSON string) {
	t.Helper()
	var raw []map[string]any
	if err := json.Unmarshal([]byte(planJSON), &raw); err != nil || len(raw) == 0 {
		t.Fatalf("parse explain JSON for %s: %v", label, err)
	}
	var walk func(node map[string]any)
	walk = func(node map[string]any) {
		if node == nil {
			return
		}
		if tr, ok := node["Temp Read Blocks"].(float64); ok && tr != 0 {
			t.Fatalf("%s had Temp Read Blocks=%.0f:\n%s", label, tr, planJSON)
		}
		if tw, ok := node["Temp Written Blocks"].(float64); ok && tw != 0 {
			t.Fatalf("%s had Temp Written Blocks=%.0f:\n%s", label, tw, planJSON)
		}
		if plans, ok := node["Plans"].([]any); ok {
			for _, child := range plans {
				if cm, ok := child.(map[string]any); ok {
					walk(cm)
				}
			}
		}
	}
	if root, ok := raw[0]["Plan"].(map[string]any); ok {
		walk(root)
	}
}

func assertMeetingWorkspaceAllowedAndHideable3328(t *testing.T, fx *fixture3328Auth, q *store.Queries, capID string) {
	t.Helper()
	ctx := t.Context()
	if _, err := q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{
		OwnerActorID: fx.bobActorID, CaptureSessionID: capID, TenantID: acmeTenant,
	}); err != nil {
		t.Fatalf("AuthorizeMeetingWorkspaceCapture(%s): %v", capID, err)
	}
	if status, _, body := fx.env.request(fx.bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+capID+"/transcript", nil, ""); status != http.StatusOK {
		t.Fatalf("UI transcript(%s)=%d want 200 body=%s", capID, status, body)
	}
	if status, body := agentAPIRequest3194(t, fx.env.server.URL, fx.bobAgentToken, http.MethodGet, "/api/agent/v1/meetings/transcript?capture_id="+capID, nil); status != http.StatusOK {
		t.Fatalf("Agent transcript(%s)=%d want 200 body=%s", capID, status, body)
	}
	if st, err := q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{
		ID: capID, TenantID: acmeTenant, OwnerActorID: fx.bobActorID,
	}); err != nil || st != "finalized" {
		t.Fatalf("ForceMarkCaptureQuickNotesPending(%s)=(%q, %v), want finalized", capID, st, err)
	}
	if found, err := q.HideMeeting(ctx, store.HideMeetingParams{
		CaptureSessionID: capID, TenantID: acmeTenant, OwnerActorID: fx.bobActorID,
	}); err != nil || !found {
		t.Fatalf("HideMeeting(%s)=(%v, %v), want (true, nil)", capID, found, err)
	}
}

func runExplainZeroSpill3328(
	t *testing.T,
	fx *fixture3328Auth,
	actorID, capID string,
	startAt, endAt, sinceAt pgtype.Timestamptz,
	sinceDate pgtype.Date,
) {
	t.Helper()
	ctx := t.Context()
	if _, err := fx.env.pool.Exec(ctx, "ANALYZE"); err != nil {
		t.Fatalf("ANALYZE: %v", err)
	}
	probes := []struct {
		name string
		run  func(q *store.Queries)
	}{
		{"AuthorizeMeetingWorkspaceCapture", func(q *store.Queries) {
			_, _ = q.AuthorizeMeetingWorkspaceCapture(ctx, store.AuthorizeMeetingWorkspaceCaptureParams{OwnerActorID: actorID, CaptureSessionID: capID, TenantID: acmeTenant})
		}},
		{"ForceMarkCaptureQuickNotesPending", func(q *store.Queries) {
			_, _ = q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{ID: capID, TenantID: acmeTenant, OwnerActorID: actorID})
		}},
		{"HideMeeting", func(q *store.Queries) {
			_, _ = q.HideMeeting(ctx, store.HideMeetingParams{CaptureSessionID: capID, TenantID: acmeTenant, OwnerActorID: actorID})
		}},
		{"ListPulseFinalizedMeetingsWithNotesInRange", func(q *store.Queries) {
			_, _ = q.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{TenantID: acmeTenant, OwnerActorID: actorID, StartAt: startAt, EndAt: endAt, LimitRows: 20})
		}},
		{"ListRecentOwnerRoutineRunsForPulse", func(q *store.Queries) {
			_, _ = q.ListRecentOwnerRoutineRunsForPulse(ctx, store.ListRecentOwnerRoutineRunsForPulseParams{TenantID: acmeTenant, OwnerActorID: actorID, StartAt: startAt, EndAt: endAt, LimitRows: 20})
		}},
		{"ListRecentBidirectionalConversationsForPulse", func(q *store.Queries) {
			_, _ = q.ListRecentBidirectionalConversationsForPulse(ctx, store.ListRecentBidirectionalConversationsForPulseParams{TenantID: acmeTenant, OwnerActorID: actorID, StartAt: startAt, EndAt: endAt, LimitRows: 40})
		}},
		{"ListRecentHumanConversationMessagesForPulse", func(q *store.Queries) {
			_, _ = q.ListRecentHumanConversationMessagesForPulse(ctx, store.ListRecentHumanConversationMessagesForPulseParams{TenantID: acmeTenant, OwnerActorID: actorID, StartAt: startAt, EndAt: endAt, LimitRows: 20})
		}},
		{"ListOwnerFinalizedMeetingsInRange", func(q *store.Queries) {
			_, _ = q.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{TenantID: acmeTenant, OwnerActorID: actorID, StartAt: startAt, EndAt: endAt, LimitRows: 50})
		}},
		{"ListOwnerActivityDatesSince", func(q *store.Queries) {
			_, _ = q.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{TenantID: acmeTenant, OwnerActorID: actorID, SinceDate: sinceDate, SinceAt: sinceAt})
		}},
	}
	for _, p := range probes {
		t.Run("explain/"+p.name, func(t *testing.T) {
			capDB := &sqlCaptureDB3194{}
			p.run(store.New(capDB))
			planJSON := explainPlanJSON3194(t, ctx, fx.env, capDB.sql, capDB.args...)
			summary := summarizeExplain3194(t, planJSON)
			t.Logf("EXPLAIN %s: root=%s time=%.3fms shared_blocks=%d temp_written=%d",
				p.name, summary.rootType, summary.totalMs, summary.sharedBlocks, summary.tempWritten)
			assertZeroTempReadBlocks3328(t, p.name, planJSON)
			if summary.sharedBlocks > 300 {
				t.Fatalf("%s shared_blocks=%d exceeded budget 300:\n%s", p.name, summary.sharedBlocks, planJSON)
			}
		})
	}
}

// TestSingleEpochBackfilledFloorPreservesHistory3328 proves that a single-epoch
// active member whose room_membership_event_floors row was backfilled to the
// current room_seq watermark (as migration 01050 does for pre-existing members)
// retains full visibility to their pre-backfill message, linked routine run,
// and capture across Meeting Workspace, HideMeeting, Personal Pulse, and Life
// Alchemy, while a true rejoined member with a prior departure/removal event or
// second room.member.added event remains blocked on pre-rejoin gap records.
func TestSingleEpochBackfilledFloorPreservesHistory3328(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newFixture3328Auth(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	dayAt := func(daysAgo, hour int) time.Time {
		d := time.Date(now.Year(), now.Month(), now.Day(), hour, 0, 0, 0, time.UTC)
		return d.AddDate(0, 0, -daysAgo)
	}
	t0 := dayAt(6, 10)
	tBackfill := dayAt(4, 12)
	tGap := dayAt(3, 12)
	tRejoin := dayAt(2, 10)
	tAfter := dayAt(1, 12)

	seedLinkedRun := func(runID, roomID, msgID, name, summary string, at time.Time) {
		t.Helper()
		remID := "rem_" + runID
		fx.mustExec(t, `INSERT INTO room_reminders (id, tenant_id, room_id, name, cadence_kind, timezone, hour, minute, next_run_at, instruction, enabled, created_by_actor_id)
			VALUES ($1, $2, $3, $4, 'daily', 'UTC', 9, 0, $5, 'Prompt', true, $6)`,
			remID, acmeTenant, roomID, name, now.Add(24*time.Hour), fx.aliceActorID)
		fx.mustExec(t, `INSERT INTO routine_runs (id, tenant_id, room_id, routine_id, trigger_kind, status, started_at, finished_at, summary, message_id)
			VALUES ($1, $2, $3, $4, 'scheduled', 'succeeded', $5, $5, $6, $7)`,
			runID, acmeTenant, roomID, remID, at, summary, msgID)
	}

	// 1. Single-epoch active member Bob: initial room.member.added at seq 2,
	// message + linked routine run at seq 3, capture at seq 4, child thread
	// capture at thread seq 2, then migration-01050-style floor backfill to 4/2.
	roomSingle := "rm_3328_single_" + suffix
	threadSingle := "rm_3328_single_th_" + suffix
	epBobSingle := "ep_bob_single_" + suffix
	msgSeq3 := "msg_3328_single_s3_" + suffix
	runSeq3 := "run_3328_single_s3_" + suffix
	capSeq4 := "cap_3328_single_s4_" + suffix
	capThreadSingle := "cap_3328_single_th_" + suffix

	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Single Epoch Room', $3, $4)`,
		roomSingle, acmeTenant, fx.aliceActorID, t0)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomSingle, acmeTenant, fx.aliceActorID, fx.bobActorID, t0, "ep_alice_single_"+suffix, epBobSingle)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.member.added', $4, $7, '{"kind":"room.member.added"}'::jsonb, $5),
		($8, $2, $3, 3, 'message.created', $7, $9, '{"kind":"message.created"}'::jsonb, $10),
		($11, $2, $3, 4, 'capture.session.changed', $7, $12, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $10)`,
		"ev_s1_"+suffix, acmeTenant, roomSingle, fx.aliceActorID, t0,
		"ev_s2_"+suffix, fx.bobActorID,
		"ev_s3_"+suffix, msgSeq3, tBackfill,
		"ev_s4_"+suffix, capSeq4)
	fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, created_at)
		VALUES ($1, $2, $3, $4, 'SINGLE_EPOCH_BOB_MSG_SEQ3', '[{"type":"text","text":"SINGLE_EPOCH_BOB_MSG_SEQ3"}]'::jsonb, 'conversation', 3, $5)`,
		msgSeq3, acmeTenant, roomSingle, fx.bobActorID, tBackfill)
	seedLinkedRun(runSeq3, roomSingle, msgSeq3, "Single Epoch Routine", "Single epoch linked routine summary", tBackfill)
	fx.seedCapture(t, capSeq4, roomSingle, fx.aliceActorID, "SINGLE_EPOCH_CAP_SEQ4", tBackfill, nil)

	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, 'Single Epoch Thread', $3, $4, $5, $6)`,
		threadSingle, acmeTenant, fx.aliceActorID, roomSingle, msgSeq3, tBackfill)
	fx.seedCapture(t, capThreadSingle, threadSingle, fx.aliceActorID, "SINGLE_EPOCH_THREAD_CAP", tBackfill, nil)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'capture.session.changed', $4, $7, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $5)`,
		"ev_sth1_"+suffix, acmeTenant, threadSingle, fx.aliceActorID, tBackfill,
		"ev_sth2_"+suffix, capThreadSingle)

	// Simulate migration 01050:108 and 01050:120 one-time backfill to current max(room_seq).
	fx.mustExec(t, `UPDATE public.room_membership_event_floors SET floor_room_seq = 4 WHERE membership_epoch_id = $1 AND room_id = $2`, epBobSingle, roomSingle)
	fx.mustExec(t, `INSERT INTO public.room_membership_event_floors (membership_epoch_id, room_id, floor_room_seq)
		VALUES ($1, $2, 2) ON CONFLICT (membership_epoch_id, room_id) DO UPDATE SET floor_room_seq = 2`, epBobSingle, threadSingle)

	// 2. Control A: True rejoined member with ONLY 2nd room.member.added (no removed/left event, no departed room_member_states).
	roomTwoAdd := "rm_3328_twoadd_" + suffix
	msgGapTwoAdd := "msg_3328_twoadd_gap_" + suffix
	runGapTwoAdd := "run_3328_twoadd_gap_" + suffix
	capGapTwoAdd := "cap_3328_twoadd_gap_" + suffix
	msgAfterTwoAdd := "msg_3328_twoadd_aft_" + suffix
	capAfterTwoAdd := "cap_3328_twoadd_aft_" + suffix

	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Two Add Room', $3, $4)`,
		roomTwoAdd, acmeTenant, fx.aliceActorID, t0)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomTwoAdd, acmeTenant, fx.aliceActorID, fx.bobActorID, t0, "ep_alice_2a_"+suffix, "ep_bob_2a_1_"+suffix)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.member.added', $4, $7, '{"kind":"room.member.added"}'::jsonb, $5),
		($8, $2, $3, 3, 'message.created', $7, $9, '{"kind":"message.created"}'::jsonb, $10),
		($11, $2, $3, 4, 'capture.session.changed', $4, $12, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $10)`,
		"ev_2a1_"+suffix, acmeTenant, roomTwoAdd, fx.aliceActorID, t0,
		"ev_2a2_"+suffix, fx.bobActorID,
		"ev_2a3_"+suffix, msgGapTwoAdd, tGap,
		"ev_2a4_"+suffix, capGapTwoAdd)
	fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, created_at)
		VALUES ($1, $2, $3, $4, 'SECRET_TWOADD_GAP_MSG', '[{"type":"text","text":"SECRET_TWOADD_GAP_MSG"}]'::jsonb, 'conversation', 3, $5)`,
		msgGapTwoAdd, acmeTenant, roomTwoAdd, fx.bobActorID, tGap)
	seedLinkedRun(runGapTwoAdd, roomTwoAdd, msgGapTwoAdd, "SECRET_TWOADD_GAP_RUN", "Secret two-add gap routine summary", tGap)
	fx.seedCapture(t, capGapTwoAdd, roomTwoAdd, fx.aliceActorID, "SECRET_TWOADD_GAP_CAP", tGap, nil)

	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomTwoAdd, fx.bobActorID)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomTwoAdd, acmeTenant, fx.bobActorID, fx.aliceActorID, tRejoin, "ep_bob_2a_2_"+suffix)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 5, 'room.member.added', $4, $5, '{"kind":"room.member.added"}'::jsonb, $6),
		($7, $2, $3, 6, 'message.created', $5, $8, '{"kind":"message.created"}'::jsonb, $9),
		($10, $2, $3, 7, 'capture.session.changed', $4, $11, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $9)`,
		"ev_2a5_"+suffix, acmeTenant, roomTwoAdd, fx.aliceActorID, fx.bobActorID, tRejoin,
		"ev_2a6_"+suffix, msgAfterTwoAdd, tAfter,
		"ev_2a7_"+suffix, capAfterTwoAdd)
	fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, created_at)
		VALUES ($1, $2, $3, $4, 'VISIBLE_TWOADD_AFTER_MSG', '[{"type":"text","text":"VISIBLE_TWOADD_AFTER_MSG"}]'::jsonb, 'conversation', 6, $5)`,
		msgAfterTwoAdd, acmeTenant, roomTwoAdd, fx.bobActorID, tAfter)
	fx.seedCapture(t, capAfterTwoAdd, roomTwoAdd, fx.aliceActorID, "VISIBLE_TWOADD_AFTER_CAP", tAfter, nil)

	// 3. Control B: True rejoined member whose prior voluntary leave is recorded only in room.participation.changed (status='left'),
	// with room_member_states.left_at cleared on the new epoch.
	roomLeftEv := "rm_3328_leftev_" + suffix
	capGapLeftEv := "cap_3328_leftev_gap_" + suffix
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Left Event Room', $3, $4)`,
		roomLeftEv, acmeTenant, fx.aliceActorID, t0)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomLeftEv, acmeTenant, fx.aliceActorID, fx.bobActorID, t0, "ep_alice_le_"+suffix, "ep_bob_le_1_"+suffix)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.participation.changed', $7, $7, '{"kind":"room.participation.changed","status":"left"}'::jsonb, $5),
		($8, $2, $3, 3, 'capture.session.changed', $4, $9, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $10)`,
		"ev_le1_"+suffix, acmeTenant, roomLeftEv, fx.aliceActorID, t0,
		"ev_le2_"+suffix, fx.bobActorID,
		"ev_le3_"+suffix, capGapLeftEv, tGap)
	fx.seedCapture(t, capGapLeftEv, roomLeftEv, fx.aliceActorID, "SECRET_LEFTEV_GAP_CAP", tGap, nil)
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomLeftEv, fx.bobActorID)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomLeftEv, acmeTenant, fx.bobActorID, fx.aliceActorID, tRejoin, "ep_bob_le_2_"+suffix)
	fx.mustExec(t, `INSERT INTO room_member_states (room_id, actor_id, left_at, participation_epoch_id)
		VALUES ($1, $2, NULL, $3)`, roomLeftEv, fx.bobActorID, "ep_bob_le_2_"+suffix)

	q := store.New(fx.env.pool)
	startAt := pgtype.Timestamptz{Time: dayAt(10, 0), Valid: true}
	endAt := pgtype.Timestamptz{Time: now.Add(24 * time.Hour), Valid: true}
	sinceDate := pgtype.Date{Time: dayAt(10, 0), Valid: true}
	sinceAt := pgtype.Timestamptz{Time: dayAt(10, 0), Valid: true}

	// Verify Personal Pulse & Life Alchemy BEFORE calling HideMeeting on capSeq4.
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
	for _, want := range []string{capSeq4, capThreadSingle, capAfterTwoAdd} {
		if !seenPulseMtgs[want] {
			t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange missing expected capture %s", want)
		}
	}
	for _, deny := range []string{capGapTwoAdd, capGapLeftEv} {
		if seenPulseMtgs[deny] {
			t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange leaked rejoin gap capture %s", deny)
		}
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
	if !seenHuman[msgSeq3] || !seenHuman[msgAfterTwoAdd] {
		t.Errorf("ListRecentHumanConversationMessagesForPulse missing expected msgs: %+v", seenHuman)
	}
	if seenHuman[msgGapTwoAdd] {
		t.Errorf("ListRecentHumanConversationMessagesForPulse leaked 2nd-add gap msg %s", msgGapTwoAdd)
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
	if !seenBi[msgSeq3] || !seenBi[msgAfterTwoAdd] {
		t.Errorf("ListRecentBidirectionalConversationsForPulse missing expected msgs: %+v", seenBi)
	}
	if seenBi[msgGapTwoAdd] {
		t.Errorf("ListRecentBidirectionalConversationsForPulse leaked 2nd-add gap msg %s", msgGapTwoAdd)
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
	if !seenRuns[runSeq3] {
		t.Errorf("ListRecentOwnerRoutineRunsForPulse dropped single-epoch backfilled run %s", runSeq3)
	}
	if seenRuns[runGapTwoAdd] {
		t.Errorf("ListRecentOwnerRoutineRunsForPulse leaked 2nd-add gap run %s", runGapTwoAdd)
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
	for _, want := range []string{capSeq4, capThreadSingle, capAfterTwoAdd} {
		if !seenAlch[want] {
			t.Errorf("ListOwnerFinalizedMeetingsInRange missing expected capture %s", want)
		}
	}
	for _, deny := range []string{capGapTwoAdd, capGapLeftEv} {
		if seenAlch[deny] {
			t.Errorf("ListOwnerFinalizedMeetingsInRange leaked rejoin gap capture %s", deny)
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
	if c := dateCounts[tBackfill.UTC().Format("2006-01-02")]; c < 2 {
		t.Errorf("ListOwnerActivityDatesSince dropped single-epoch backfill day count=%d want >=2", c)
	}
	if c := dateCounts[tGap.UTC().Format("2006-01-02")]; c != 0 {
		t.Errorf("ListOwnerActivityDatesSince leaked rejoin gap day count=%d want 0", c)
	}

	// Verify Meeting Workspace + ForceMarkCaptureQuickNotesPending + HideMeeting for single-epoch captures.
	for _, capID := range []string{capSeq4, capThreadSingle, capAfterTwoAdd} {
		assertMeetingWorkspaceAllowedAndHideable3328(t, fx, q, capID)
	}

	// Verify true rejoined controls stay denied across all Store + UI + Agent endpoints.
	fx.assertAllDenied(t, "twoadd_gap", fx.bobActorID, fx.bob, fx.bobAgentToken, capGapTwoAdd)
	fx.assertAllDenied(t, "leftev_gap", fx.bobActorID, fx.bob, fx.bobAgentToken, capGapLeftEv)

	// Verify EXPLAIN 0 temp spills across all 9 queries on the single-epoch backfilled path.
	runExplainZeroSpill3328(t, fx, fx.bobActorID, capSeq4, startAt, endAt, sinceAt, sinceDate)
}

// TestConcurrentPostRejoinCapturePrefersRoomSeq3328 proves that when a rejoined
// member has floor_room_seq > 0, capture visibility prefers monotonic room_seq
// over wall-clock created_at >= joined_at: a concurrent transaction with
// created_at = T0 < joined_at = T1 and linked capture.session.changed room_seq
// > floor_room_seq is accepted across all 4 query families, a pre-rejoin
// capture with room_seq <= floor_room_seq is rejected even when created_at >=
// T1 (and even if a later event arrives above the floor), and unlinked captures
// without room_events still enforce created_at >= joined_at.
func TestConcurrentPostRejoinCapturePrefersRoomSeq3328(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newFixture3328Auth(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	dayAt := func(daysAgo, hour int) time.Time {
		d := time.Date(now.Year(), now.Month(), now.Day(), hour, 0, 0, 0, time.UTC)
		return d.AddDate(0, 0, -daysAgo)
	}
	tStart := dayAt(8, 10)
	tUnlinkedBefore := dayAt(6, 12)
	t0Concurrent := dayAt(5, 12) // T0 < T1
	t1Joined := dayAt(4, 12)     // T1 (rejoin epoch 3 joined_at)
	t2SkewedPre := dayAt(3, 12)  // T2 > T1 (clock-skewed pre-rejoin capture)
	t3UnlinkedAfter := dayAt(2, 12)

	roomConc := "rm_3328_conc_" + suffix
	threadConc := "rm_3328_conc_th_" + suffix
	capPreSeq6 := "cap_3328_pre_s6_" + suffix
	capConcurrentSeq9 := "cap_3328_conc_s9_" + suffix
	capUnlinkedBefore := "cap_3328_unlk_bef_" + suffix
	capUnlinkedAfter := "cap_3328_unlk_aft_" + suffix
	capThPreSeq3 := "cap_3328_th_pre_s3_" + suffix
	capThConcSeq4 := "cap_3328_th_conc_s4_" + suffix

	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Concurrent Rejoin Room', $3, $4)`,
		roomConc, acmeTenant, fx.aliceActorID, tStart)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomConc, acmeTenant, fx.aliceActorID, fx.bobActorID, tStart, "ep_alice_c_"+suffix, "ep_bob_c1_"+suffix)

	msgRoot := "msg_3328_conc_root_" + suffix
	fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at)
		VALUES ($1, $2, $3, $4, 'Root message for concurrent thread', '[{"type":"text","text":"Root message for concurrent thread"}]'::jsonb, 'conversation', $5)`,
		msgRoot, acmeTenant, roomConc, fx.aliceActorID, tStart)
	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, 'Concurrent Rejoin Thread', $3, $4, $5, $6)`,
		threadConc, acmeTenant, fx.aliceActorID, roomConc, msgRoot, tStart)

	// Seed epoch 1 + removal + epoch 2 + removal + gap events up to seq 7 in roomConc
	// (including pre-rejoin capPreSeq6 at seq 6) and seq 3 in threadConc (capThPreSeq3 at seq 3).
	fx.seedCapture(t, capPreSeq6, roomConc, fx.aliceActorID, "SECRET_PRE_SEQ6_SKEWED", t2SkewedPre, nil)
	fx.seedCapture(t, capThPreSeq3, threadConc, fx.aliceActorID, "SECRET_TH_PRE_SEQ3_SKEWED", t2SkewedPre, nil)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.member.added', $4, $7, '{"kind":"room.member.added"}'::jsonb, $5),
		($8, $2, $3, 3, 'room.member.removed', $4, $7, '{"kind":"room.member.removed"}'::jsonb, $5),
		($9, $2, $3, 4, 'room.member.added', $4, $7, '{"kind":"room.member.added"}'::jsonb, $5),
		($10, $2, $3, 5, 'room.member.removed', $4, $7, '{"kind":"room.member.removed"}'::jsonb, $5),
		($11, $2, $3, 6, 'capture.session.changed', $4, $12, '{"kind":"capture.session.changed","status":"recording"}'::jsonb, $13),
		($14, $2, $3, 7, 'message.created', $4, $15, '{"kind":"message.created"}'::jsonb, $13)`,
		"ev_c1_"+suffix, acmeTenant, roomConc, fx.aliceActorID, tStart,
		"ev_c2_"+suffix, fx.bobActorID,
		"ev_c3_"+suffix,
		"ev_c4_"+suffix,
		"ev_c5_"+suffix,
		"ev_c6_"+suffix, capPreSeq6, t0Concurrent,
		"ev_c7_"+suffix, "msg_c7_"+suffix)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'message.created', $4, $7, '{"kind":"message.created"}'::jsonb, $5),
		($8, $2, $3, 3, 'capture.session.changed', $4, $9, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $10)`,
		"ev_cth1_"+suffix, acmeTenant, threadConc, fx.aliceActorID, tStart,
		"ev_cth2_"+suffix, "msg_cth2_"+suffix,
		"ev_cth3_"+suffix, capThPreSeq3, t0Concurrent)

	// Rejoin epoch 3: trigger snapshots floor_room_seq = 7 on roomConc and 3 on threadConc, joined_at = T1.
	epBobEpoch3 := "ep_bob_c3_" + suffix
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomConc, fx.bobActorID)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomConc, acmeTenant, fx.bobActorID, fx.aliceActorID, t1Joined, epBobEpoch3)

	var rootFloor, threadFloor int64
	if err := fx.env.pool.QueryRow(ctx, `SELECT floor_room_seq FROM room_membership_event_floors WHERE membership_epoch_id = $1 AND room_id = $2`,
		epBobEpoch3, roomConc).Scan(&rootFloor); err != nil || rootFloor != 7 {
		t.Fatalf("rootFloor=%d err=%v, want 7", rootFloor, err)
	}
	if err := fx.env.pool.QueryRow(ctx, `SELECT floor_room_seq FROM room_membership_event_floors WHERE membership_epoch_id = $1 AND room_id = $2`,
		epBobEpoch3, threadConc).Scan(&threadFloor); err != nil || threadFloor != 3 {
		t.Fatalf("threadFloor=%d err=%v, want 3", threadFloor, err)
	}

	// Concurrent txn A commits after rejoin: created_at = T0 < T1, room_seq = 9 > 7 (and thread room_seq = 4 > 3).
	// Also append a post-rejoin seq 10 event for pre-rejoin capPreSeq6 to prove earlier seq 6 still blocks it.
	fx.seedCapture(t, capConcurrentSeq9, roomConc, fx.aliceActorID, "VISIBLE_CONCURRENT_SEQ9", t0Concurrent, nil)
	fx.seedCapture(t, capUnlinkedBefore, roomConc, fx.aliceActorID, "SECRET_UNLINKED_BEFORE", tUnlinkedBefore, nil)
	fx.seedCapture(t, capUnlinkedAfter, roomConc, fx.aliceActorID, "VISIBLE_UNLINKED_AFTER", t3UnlinkedAfter, nil)
	fx.seedCapture(t, capThConcSeq4, threadConc, fx.aliceActorID, "VISIBLE_TH_CONCURRENT_SEQ4", t0Concurrent, nil)

	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 8, 'room.member.added', $4, $5, '{"kind":"room.member.added"}'::jsonb, $6),
		($7, $2, $3, 9, 'capture.session.changed', $4, $8, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $6),
		($9, $2, $3, 10, 'capture.session.changed', $4, $10, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $11)`,
		"ev_c8_"+suffix, acmeTenant, roomConc, fx.aliceActorID, fx.bobActorID, t1Joined,
		"ev_c9_"+suffix, capConcurrentSeq9,
		"ev_c10_"+suffix, capPreSeq6, t2SkewedPre)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 4, 'capture.session.changed', $4, $5, '{"kind":"capture.session.changed","status":"finalized"}'::jsonb, $6)`,
		"ev_cth4_"+suffix, acmeTenant, threadConc, fx.aliceActorID, capThConcSeq4, t1Joined)

	q := store.New(fx.env.pool)
	startAt := pgtype.Timestamptz{Time: dayAt(10, 0), Valid: true}
	endAt := pgtype.Timestamptz{Time: now.Add(24 * time.Hour), Valid: true}
	sinceDate := pgtype.Date{Time: dayAt(10, 0), Valid: true}
	sinceAt := pgtype.Timestamptz{Time: dayAt(10, 0), Valid: true}

	accepted := []string{capConcurrentSeq9, capUnlinkedAfter, capThConcSeq4}
	rejected := []string{capPreSeq6, capUnlinkedBefore, capThPreSeq3}

	// 1. Personal Pulse meetings.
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
	for _, want := range accepted {
		if !seenPulse[want] {
			t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange rejected expected capture %s", want)
		}
	}
	for _, deny := range rejected {
		if seenPulse[deny] {
			t.Errorf("ListPulseFinalizedMeetingsWithNotesInRange accepted forbidden capture %s", deny)
		}
	}

	// 2. Life Alchemy meetings + activity dates.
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
	for _, want := range accepted {
		if !seenAlch[want] {
			t.Errorf("ListOwnerFinalizedMeetingsInRange rejected expected capture %s", want)
		}
	}
	for _, deny := range rejected {
		if seenAlch[deny] {
			t.Errorf("ListOwnerFinalizedMeetingsInRange accepted forbidden capture %s", deny)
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
	if c := dateCounts[t0Concurrent.UTC().Format("2006-01-02")]; c != 2 {
		t.Errorf("ListOwnerActivityDatesSince concurrent T0 day count=%d want 2 (root+thread)", c)
	}
	if c := dateCounts[t3UnlinkedAfter.UTC().Format("2006-01-02")]; c != 1 {
		t.Errorf("ListOwnerActivityDatesSince unlinked-after day count=%d want 1", c)
	}
	if c := dateCounts[t2SkewedPre.UTC().Format("2006-01-02")]; c != 0 {
		t.Errorf("ListOwnerActivityDatesSince leaked pre-rejoin seq<=floor skewed day count=%d want 0", c)
	}
	if c := dateCounts[tUnlinkedBefore.UTC().Format("2006-01-02")]; c != 0 {
		t.Errorf("ListOwnerActivityDatesSince leaked unlinked-before day count=%d want 0", c)
	}

	// 3. Meeting Workspace + ForceMarkCaptureQuickNotesPending + HideMeeting (after Pulse/LifeAlchemy).
	for _, capID := range accepted {
		assertMeetingWorkspaceAllowedAndHideable3328(t, fx, q, capID)
	}
	for _, deny := range rejected {
		fx.assertAllDenied(t, "p2_2_rejected_"+deny, fx.bobActorID, fx.bob, fx.bobAgentToken, deny)
	}

	// 4. Verify EXPLAIN 0 temp spills across all 9 queries on the concurrent room_seq path.
	runExplainZeroSpill3328(t, fx, fx.bobActorID, capConcurrentSeq9, startAt, endAt, sinceAt, sinceDate)
}
