package integration_test

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

// TestSecurity3460ExplainZeroSpillAllModifiedQueries verifies EXPLAIN (ANALYZE,
// BUFFERS, FORMAT JSON) across all modified and added SQL queries under
// force_custom_plan, force_generic_plan, and warmed auto plan modes asserting
// 0 temp spills (temp_written == 0 and temp_read == 0).
func TestSecurity3460ExplainZeroSpillAllModifiedQueries(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newFixture3328Auth(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := "rm_3460_exp_" + suffix
	capID := "cap_3460_exp_" + suffix
	vsID := "vs_3460_exp_" + suffix
	vsFreeID := "vsfree_3460_exp_" + suffix
	vsLiveID := "vslive_3460_exp_" + suffix
	authSess := loginSessionOf(t, fx.env, "account_bob")
	t0 := now.Add(-4 * time.Hour)
	t1 := now.Add(-3 * time.Hour)
	t2 := now.Add(-2 * time.Hour)
	t3 := now.Add(-1 * time.Hour)

	fx.mustExec(t, `INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Explain 3460 Room', $3, $4)`,
		roomID, acmeTenant, fx.aliceActorID, t0)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomID, acmeTenant, fx.aliceActorID, fx.bobActorID, t0, "ep_3460_ea1_"+suffix, "ep_3460_eb1_"+suffix)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.created', $4, $3, '{"kind":"room.created"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.member.removed', $4, $7, '{"kind":"room.member.removed"}'::jsonb, $8)`,
		"ev_3460_e1_"+suffix, acmeTenant, roomID, fx.aliceActorID, t0,
		"ev_3460_e2_"+suffix, fx.bobActorID, t1)
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomID, fx.bobActorID)
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomID, acmeTenant, fx.bobActorID, fx.aliceActorID, t2, "ep_3460_eb2_"+suffix)
	fx.mustExec(t, `INSERT INTO voice_sessions (
		id, tenant_id, room_id, created_by_actor_id, status, purpose,
		provider_room_name, participant_identity, auth_session_id, created_at, updated_at,
		latest_partial_text, latest_partial_start_offset_ms, latest_partial_end_offset_ms, latest_partial_updated_at
	) VALUES ($1, $2, $3, $4, 'connected', 'hardware_control', $5, $6, $7, $8, $8, 'partial', 0, 500, $8)`,
		vsID, acmeTenant, roomID, fx.bobActorID, "vroom-e-"+suffix, "vp-e-"+suffix, authSess, t3)
	fx.mustExec(t, `INSERT INTO voice_sessions (
		id, tenant_id, room_id, created_by_actor_id, status, purpose,
		provider_room_name, participant_identity, created_at, updated_at
	) VALUES ($1, $2, $3, $4, 'connected', 'hardware_control', $5, $6, $7, $7)`,
		vsFreeID, acmeTenant, roomID, fx.bobActorID, "vroom-efree-"+suffix, "vp-efree-"+suffix, t3)
	var bobAMID string
	if err := fx.env.pool.QueryRow(ctx, `SELECT actor_id FROM agent_registrations WHERE represented_human_actor_id = $1 AND agent_type = 'anotherme' LIMIT 1`, fx.bobActorID).Scan(&bobAMID); err != nil {
		t.Fatalf("lookup bob anotherme: %v", err)
	}
	fx.mustExec(t, `INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'member', $4, $5, $6)`,
		roomID, acmeTenant, bobAMID, fx.aliceActorID, t2, "ep_3460_ebam_"+suffix)
	fx.mustExec(t, `INSERT INTO voice_sessions (
		id, tenant_id, room_id, created_by_actor_id, status, purpose,
		provider_room_name, participant_identity, created_at, updated_at, live_agent_actor_id, live_lease_until
	) VALUES ($1, $2, $3, $4, 'connected', 'chat_live', $5, $6, $7, $7, $8, $9)`,
		vsLiveID, acmeTenant, roomID, fx.bobActorID, "vroom-elive-"+suffix, "vp-elive-"+suffix, t3, bobAMID, now.Add(time.Hour))
	fx.mustExec(t, `INSERT INTO capture_sessions (
		id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
		requested_transcript_start_offset_ms, created_at, updated_at, quick_notes_state, quick_notes
	) VALUES ($1, $2, $3, $4, 'recording', $5, 0, $6, $6, 'ready', '{"title":"Explain Note","sections":[]}'::jsonb)`,
		capID, acmeTenant, roomID, fx.bobActorID, vsID, t3)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
		VALUES ($1, $2, $3, 3, 'capture.session.changed', $4, $5, '{"kind":"capture.session.changed","status":"starting"}'::jsonb, $6)`,
		"ev_3460_e3_"+suffix, acmeTenant, roomID, fx.bobActorID, capID, t3)
	fx.mustExec(t, `INSERT INTO voice_transcript_segments (
		id, event_id, voice_session_id, capture_session_id, media_epoch, lane,
		start_offset_ms, end_offset_ms, text, normalized_text, kind, accepted_at
	) VALUES ($1, $2, $3, $4, 0, 'live', 0, 1000, 'Explain segment', 'explain segment', 'speech', $5)`,
		"seg_3460_e_"+suffix, "vev_3460_e_"+suffix, vsID, capID, t3)
	fx.mustExec(t, `INSERT INTO room_events (event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
		VALUES ($1, $2, $3, 4, 'message.created', $4, $5, '{"kind":"message.created"}'::jsonb, $6)`,
		"ev_3460_e4_"+suffix, acmeTenant, roomID, fx.aliceActorID, "msg_3460_e_"+suffix, t3)
	fx.mustExec(t, `INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at, room_seq)
		VALUES ($1, $2, $3, $4, 'Explain searchable note', jsonb_build_array(jsonb_build_object('type','meeting_notes','capture_id',$5::text)), 'conversation', $6, 4)`,
		"msg_3460_e_"+suffix, acmeTenant, roomID, fx.aliceActorID, capID, t3)
	fx.mustExec(t, `ANALYZE`)

	sinceTS := pgtype.Timestamptz{Time: now.Add(-6 * time.Hour), Valid: true}
	epochZeroTS := pgtype.Timestamptz{Time: time.Unix(0, 0).UTC(), Valid: true}

	probes := []struct {
		name string
		run  func(q *store.Queries)
	}{
		{"CreateVoiceSession", func(q *store.Queries) {
			_, _ = q.CreateVoiceSession(ctx, store.CreateVoiceSessionParams{
				ID: "vs_exp_ins_" + suffix, AccountID: "account_bob", RoomID: roomID,
				ProviderRoomName: "pr-exp-ins-" + suffix, ParticipantIdentity: "pi-exp-ins-" + suffix,
				Purpose: voicemedia.PurposeHardwareControl, Client: voicemedia.ClientWeb,
			})
		}},
		{"GetVoiceSessionForAccount", func(q *store.Queries) {
			_, _ = q.GetVoiceSessionForAccount(ctx, store.GetVoiceSessionForAccountParams{AccountID: "account_bob", ID: vsID})
		}},
		{"GetActiveRecordingSessionForAuthSessionRoom", func(q *store.Queries) {
			_, _ = q.GetActiveRecordingSessionForAuthSessionRoom(ctx, store.GetActiveRecordingSessionForAuthSessionRoomParams{
				AccountID: "account_bob", RoomID: roomID, AuthSessionID: authSess.String,
			})
		}},
		{"InvalidateUnauthorizedVoiceSession", func(q *store.Queries) {
			_, _ = q.InvalidateUnauthorizedVoiceSession(ctx, vsID)
		}},
		{"CreateLiveKitCaptureSession", func(q *store.Queries) {
			_, _ = q.CreateLiveKitCaptureSession(ctx, store.CreateLiveKitCaptureSessionParams{
				ID: "cap_exp_ins_" + suffix, AccountID: "account_bob", VoiceSessionID: vsFreeID, RoomID: roomID, StartOffsetMs: 0,
			})
		}},
		{"GetActiveLiveKitCaptureForAccountRoom", func(q *store.Queries) {
			_, _ = q.GetActiveLiveKitCaptureForAccountRoom(ctx, store.GetActiveLiveKitCaptureForAccountRoomParams{AccountID: "account_bob", RoomID: roomID})
		}},
		{"GetVoiceSessionPartialForAccount", func(q *store.Queries) {
			_, _ = q.GetVoiceSessionPartialForAccount(ctx, store.GetVoiceSessionPartialForAccountParams{AccountID: "account_bob", VoiceSessionID: vsID})
		}},
		{"ListVoiceTranscriptEventsForAccount", func(q *store.Queries) {
			_, _ = q.ListVoiceTranscriptEventsForAccount(ctx, store.ListVoiceTranscriptEventsForAccountParams{
				AccountID: "account_bob", VoiceSessionID: vsID, AfterUpdatedAt: epochZeroTS, AfterID: "",
			})
		}},
		{"GetVoiceStreamState", func(q *store.Queries) {
			_, _ = q.GetVoiceStreamState(ctx, store.GetVoiceStreamStateParams{
				AccountID: "account_bob", VoiceSessionID: vsID, AuthSessionID: authSess.String,
			})
		}},
		{"ListVoiceTranscriptEventsAfterSeq", func(q *store.Queries) {
			_, _ = q.ListVoiceTranscriptEventsAfterSeq(ctx, store.ListVoiceTranscriptEventsAfterSeqParams{
				AccountID: "account_bob", VoiceSessionID: vsID, AfterSeq: 0,
			})
		}},
		{"GetVoiceRuntimeSessionContext", func(q *store.Queries) {
			_, _ = q.GetVoiceRuntimeSessionContext(ctx, vsLiveID)
		}},
		{"GetVoiceLiveReplySessionContext", func(q *store.Queries) {
			_, _ = q.GetVoiceLiveReplySessionContext(ctx, vsLiveID)
		}},
		{"ListVoiceLiveTodayMessages", func(q *store.Queries) {
			_, _ = q.ListVoiceLiveTodayMessages(ctx, store.ListVoiceLiveTodayMessagesParams{
				TenantID: acmeTenant, HumanActorID: fx.bobActorID, Since: sinceTS,
			})
		}},
		{"SearchVoiceLiveMessagesForAccount_single", func(q *store.Queries) {
			_, _ = q.SearchVoiceLiveMessagesForAccount(ctx, store.SearchVoiceLiveMessagesForAccountParams{
				AccountID: "account_bob", TenantID: acmeTenant, RoomID: roomID, Query: "searchable", PageLimit: 8,
			})
		}},
		{"SearchVoiceLiveMessagesForAccount_all", func(q *store.Queries) {
			_, _ = q.SearchVoiceLiveMessagesForAccount(ctx, store.SearchVoiceLiveMessagesForAccountParams{
				AccountID: "account_bob", TenantID: acmeTenant, RoomID: "", Query: "searchable", PageLimit: 8,
			})
		}},
		{"ListActiveBtwSideChatIDsByParentRoomAndMember", func(q *store.Queries) {
			_, _ = q.ListActiveBtwSideChatIDsByParentRoomAndMember(ctx, store.ListActiveBtwSideChatIDsByParentRoomAndMemberParams{
				ActorID: fx.bobActorID, ParentRoomID: roomID,
			})
		}},
		{"ListActiveSideChatIDsForParticipation", func(q *store.Queries) {
			_, _ = q.ListActiveSideChatIDsForParticipation(ctx, store.ListActiveSideChatIDsForParticipationParams{
				ParentRoomID: roomID, HumanActorID: fx.bobActorID,
			})
		}},
		{"ListHumanAnotherMeActorIDs", func(q *store.Queries) {
			_, _ = q.ListHumanAnotherMeActorIDs(ctx, store.ListHumanAnotherMeActorIDsParams{
				TenantID: acmeTenant, HumanActorID: fx.bobActorID,
			})
		}},
		{"AdvanceRoomParticipationEventFloors", func(q *store.Queries) {
			_ = q.AdvanceRoomParticipationEventFloors(ctx, store.AdvanceRoomParticipationEventFloorsParams{
				RoomID: roomID, RoomSeq: 4, ActorID: fx.bobActorID, HumanActorID: fx.bobActorID,
			})
		}},
		{"SetBtwSideChatParticipationReadStates", func(q *store.Queries) {
			_ = q.SetBtwSideChatParticipationReadStates(ctx, store.SetBtwSideChatParticipationReadStatesParams{
				ActorID: fx.bobActorID, HasLeft: false, RoomID: roomID, HumanActorID: fx.bobActorID,
			})
		}},
		{"ReactivateSuspendedMetaContextsForParticipation", func(q *store.Queries) {
			_ = q.ReactivateSuspendedMetaContextsForParticipation(ctx, store.ReactivateSuspendedMetaContextsForParticipationParams{
				AgentActorID: "actor_acme_official", RoomIds: []string{roomID},
			})
		}},
	}

	for probeIdx, p := range probes {
		capDB := &sqlCaptureDB3194{}
		p.run(store.New(capDB))
		for _, mode := range []string{"force_custom_plan", "force_generic_plan", "auto"} {
			t.Run(p.name+"/"+mode, func(t *testing.T) {
				planJSON, genPlans, custPlans := explainPlanMode3460(t, ctx, fx.env, probeIdx, p.name, mode, capDB.sql, capDB.args...)
				summary := summarizeExplain3194(t, planJSON)
				t.Logf("EXPLAIN %s [%s]: root=%s time=%.3fms shared_blocks=%d temp_written=%d generic_plans=%d custom_plans=%d",
					p.name, mode, summary.rootType, summary.totalMs, summary.sharedBlocks, summary.tempWritten, genPlans, custPlans)
				assertZeroTempReadBlocks3328(t, p.name+"/"+mode, planJSON)
				if summary.tempWritten != 0 {
					t.Fatalf("%s [%s] temp_written=%d want 0:\n%s", p.name, mode, summary.tempWritten, planJSON)
				}
			})
		}
	}
}

func explainSQLLiteral3460(t *testing.T, v any) string {
	t.Helper()
	switch x := v.(type) {
	case bool:
		if x {
			return "true::boolean"
		}
		return "false::boolean"
	case []string:
		parts := make([]string, len(x))
		for i, s := range x {
			parts[i] = "'" + strings.ReplaceAll(s, "'", "''") + "'"
		}
		return "ARRAY[" + strings.Join(parts, ",") + "]::text[]"
	case []byte:
		if len(x) == 0 {
			return "NULL::jsonb"
		}
		return "'" + strings.ReplaceAll(string(x), "'", "''") + "'::jsonb"
	default:
		return explainSQLLiteral3428(t, v)
	}
}

func explainPlanMode3460(t *testing.T, ctx context.Context, env *testEnv, probeIdx int, queryName, mode, sqlText string, args ...any) (string, int64, int64) {
	t.Helper()
	conn, err := env.pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire explain conn: %v", err)
	}
	defer conn.Release()
	stmtName := fmt.Sprintf("exp3460_q%d_%s", probeIdx, mode)
	defer func() {
		_, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName)
	}()

	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatalf("begin explain tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, "SET LOCAL plan_cache_mode = "+mode); err != nil {
		t.Fatalf("SET LOCAL plan_cache_mode=%s: %v", mode, err)
	}
	if _, err := tx.Exec(ctx, "PREPARE "+stmtName+" AS "+sqlText); err != nil {
		t.Fatalf("PREPARE %s (%s): %v\nSQL:\n%s", stmtName, mode, err, sqlText)
	}

	litArgs := make([]string, len(args))
	for i, arg := range args {
		litArgs[i] = explainSQLLiteral3460(t, arg)
	}
	execClause := fmt.Sprintf("EXECUTE %s(%s)", stmtName, strings.Join(litArgs, ", "))

	warmup := 1
	if mode == "auto" {
		warmup = 6
	}
	for i := 0; i < warmup; i++ {
		if _, err := tx.Exec(ctx, "SAVEPOINT sp_warm"); err != nil {
			t.Fatalf("SAVEPOINT (%s): %v", mode, err)
		}
		if _, err := tx.Exec(ctx, execClause); err != nil {
			t.Fatalf("warmup %s iter %d: %v", execClause, i, err)
		}
		if _, err := tx.Exec(ctx, "ROLLBACK TO SAVEPOINT sp_warm"); err != nil {
			t.Fatalf("ROLLBACK TO SAVEPOINT (%s): %v", mode, err)
		}
	}

	var plan string
	if _, err := tx.Exec(ctx, "SAVEPOINT sp_explain"); err != nil {
		t.Fatalf("SAVEPOINT sp_explain (%s): %v", mode, err)
	}
	if err := tx.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execClause).Scan(&plan); err != nil {
		t.Fatalf("EXPLAIN (%s) %s: %v", mode, execClause, err)
	}
	if _, err := tx.Exec(ctx, "ROLLBACK TO SAVEPOINT sp_explain"); err != nil {
		t.Fatalf("ROLLBACK TO SAVEPOINT sp_explain (%s): %v", mode, err)
	}
	var genericPlans, customPlans int64
	if err := tx.QueryRow(ctx, `SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = $1`, stmtName).Scan(&genericPlans, &customPlans); err != nil {
		t.Fatalf("pg_prepared_statements(%s): %v", stmtName, err)
	}
	switch mode {
	case "force_generic_plan":
		if genericPlans < 1 || customPlans != 0 {
			t.Fatalf("%s force_generic_plan violated: generic_plans=%d custom_plans=%d", queryName, genericPlans, customPlans)
		}
	case "force_custom_plan":
		if customPlans < 1 || genericPlans != 0 {
			t.Fatalf("%s force_custom_plan violated: generic_plans=%d custom_plans=%d", queryName, genericPlans, customPlans)
		}
	case "auto":
		if genericPlans+customPlans < 7 {
			t.Fatalf("%s auto warmup violated: generic_plans=%d custom_plans=%d", queryName, genericPlans, customPlans)
		}
	}
	return plan, genericPlans, customPlans
}
