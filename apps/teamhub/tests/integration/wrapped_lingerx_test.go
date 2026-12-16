package integration_test

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/wrappedlingerx"
)

func TestWrappedLingerxPostgresInvariants(t *testing.T) {
	allowParallelIntegrationTest(t)

	databaseURL := newIntegrationDatabaseWithoutSkills(t)
	ctx := t.Context()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("connect integration db: %v", err)
	}
	t.Cleanup(pool.Close)

	nowUTC := time.Now().UTC()
	year := nowUTC.Year()
	prevYear := year - 1
	olderYear := year - 2
	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]

	tenantA := "ten_wrp_a_" + suffix
	tenantB := "ten_wrp_b_" + suffix
	accAlice := "acc_wrp_alice_" + suffix
	accBob := "acc_wrp_bob_" + suffix
	accOther := "acc_wrp_other_" + suffix
	actorAlice := "act_wrp_alice_" + suffix
	actorBob := "act_wrp_bob_" + suffix
	actorOther := "act_wrp_other_" + suffix

	agentAliceAM := "ag_wrp_alice_am_" + suffix
	agentShared := "ag_wrp_shared_" + suffix
	agentBobAM := "ag_wrp_bob_am_" + suffix
	agentBobPrivate := "ag_wrp_bob_priv_" + suffix
	agentBobArchived := "ag_wrp_bob_arch_" + suffix
	agentBobRevoked := "ag_wrp_bob_rev_" + suffix

	roomShared := "room_wrp_shared_" + suffix
	roomDeparted := "room_wrp_dep_" + suffix
	roomDepartedThread := "room_wrp_dep_thr_" + suffix
	roomArchived := "room_wrp_arch_" + suffix
	roomDeleted := "room_wrp_del_" + suffix
	roomRemovedCreator := "room_wrp_rem_" + suffix
	roomBobPrivate := "room_wrp_bobpriv_" + suffix
	roomBobDirect := "room_wrp_bobdir_" + suffix
	roomBobBtw := "room_wrp_bobbtw_" + suffix
	roomOtherTenant := "room_wrp_tenb_" + suffix

	remShared := "rem_wrp_shared_" + suffix
	remLegacy := "rem_wrp_legacy_" + suffix
	remDeparted := "rem_wrp_dep_" + suffix
	remBobPrivate := "rem_wrp_bobpriv_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec failed: %v\nSQL: %s", execErr, sql)
		}
	}

	// 1. Seed accounts, human actors, and agent registrations (visible + private + other-user anotherme).
	mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES
		($1, $1 || '@example.com', 'hash'),
		($2, $2 || '@example.com', 'hash'),
		($3, $3 || '@example.com', 'hash')`,
		accAlice, accBob, accOther)

	actorCreated := time.Date(prevYear, 11, 1, 10, 0, 0, 0, time.UTC)
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id, created_at) VALUES
		($1, $4, 'human', 'Alice', $6, $9),
		($2, $4, 'human', 'Bob', $7, $9),
		($3, $5, 'human', 'Other', $8, $9)`,
		actorAlice, actorBob, actorOther, tenantA, tenantB, accAlice, accBob, accOther, actorCreated)

	seedAgent := func(id, displayName, handle, agentType, visibility, createdBy string, representedHuman *string) {
		mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, handle) VALUES ($1, $2, 'agent', $3, $4)`,
			id, tenantA, displayName, handle)
		mustExec(`INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, agent_type, visibility_scope,
			represented_human_actor_id, user_artifact_owner_actor_id,
			computer_id, local_runtime_type, workspace_grant_id
		) VALUES ($1, $2, $3, 'active', 'wrapped test', 'test-model', $4, $5, $6, $7, $8, 'comp_wrp', 'codex', 'grant_wrp')`,
			id, tenantA, "mgmt_"+id, createdBy, agentType, visibility, representedHuman, representedHuman)
	}
	seedAgent(agentAliceAM, "Another Me", "am_"+suffix, "anotherme", "sponsor", actorAlice, &actorAlice)
	seedAgent(agentShared, "Shared Architect", "sh_"+suffix, "general", "workspace", actorAlice, nil)
	seedAgent(agentBobAM, "Bob Another Me", "bam_"+suffix, "anotherme", "sponsor", actorBob, &actorBob)
	seedAgent(agentBobPrivate, "Bob Secret Agent", "bp_"+suffix, "general", "sponsor", actorBob, nil)

	// Another user's archived and revoked workspace-scoped agents MUST NEVER leak
	// via roomless runs, usage buckets, messages, join-date, or available years.
	agentArchTS := time.Date(year, 3, 15, 0, 0, 0, 0, time.UTC)
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, handle) VALUES
		($1, $3, 'agent', 'Bob Archived Workspace Agent', $4),
		($2, $3, 'agent', 'Bob Revoked Workspace Agent', $5)`,
		agentBobArchived, agentBobRevoked, tenantA, "ba_"+suffix, "br_"+suffix)
	mustExec(`INSERT INTO agent_registrations (
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, agent_type, visibility_scope,
		computer_id, local_runtime_type, workspace_grant_id,
		archived_at, archived_by_actor_id
	) VALUES
		($1, $3, $4, 'archived', 'archived test', 'test-model', $6, 'general', 'workspace', 'comp_wrp', 'codex', 'grant_wrp', $7, $6),
		($2, $3, $5, 'revoked', 'revoked test', 'test-model', $6, 'general', 'workspace', NULL, NULL, NULL, NULL, NULL)`,
		agentBobArchived, agentBobRevoked, tenantA, "mgmt_"+agentBobArchived, "mgmt_"+agentBobRevoked, actorBob, agentArchTS)

	// 2. Seed rooms covering every visibility, AuthZ, and left_room_seq branch.
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES
		($1, $2, 'Shared Engineering', $3),
		($4, $2, 'Departed Room', $3),
		($5, $2, 'Archived Secret Room', $3),
		($6, $2, 'Deleted Secret Room', $3),
		($7, $2, 'Creator Removed Room', $3),
		($8, $2, 'Bob Private Room', $9)`,
		roomShared, tenantA, actorAlice, roomDeparted, roomArchived, roomDeleted, roomRemovedCreator, roomBobPrivate, actorBob)

	archTS := time.Date(year, 4, 1, 0, 0, 0, 0, time.UTC)
	mustExec(`UPDATE rooms SET archived_at = $1, archived_by_actor_id = $2 WHERE id = $3`, archTS, actorAlice, roomArchived)
	mustExec(`UPDATE rooms SET deletion_started_at = $1, deletion_started_by_actor_id = $2, deleted_at = $1, deleted_by_actor_id = $2 WHERE id = $3`,
		archTS, actorAlice, roomDeleted)

	// Bob's direct room (direct_human_actor_id = Bob) and stealth /btw side chat.
	mustExec(`INSERT INTO rooms (
		id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id
	) VALUES ($1, $2, 'Bob Direct Room', $3, $3, $4)`,
		roomBobDirect, tenantA, actorBob, agentBobAM)
	mustExec(`INSERT INTO rooms (
		id, tenant_id, name, created_by_actor_id,
		side_chat_of_room_id, side_chat_kind, owner_human_actor_id,
		memory_excluded, mute_notifications
	) VALUES ($1, $2, 'Bob Stealth BTW', $3, $4, 'btw', $3, true, true)`,
		roomBobBtw, tenantA, actorBob, roomShared)
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Tenant B Secret', $3)`,
		roomOtherTenant, tenantB, actorOther)

	addMember := func(roomID, tenantID, actorID, addedBy string) string {
		epochID := "ep_" + roomID + "_" + actorID
		mustExec(`INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES ($1, $2, $3, 'member', $4, $5)`,
			roomID, tenantID, actorID, addedBy, epochID)
		return epochID
	}
	addMember(roomShared, tenantA, actorAlice, actorAlice)
	addMember(roomShared, tenantA, actorBob, actorAlice)
	addMember(roomShared, tenantA, agentAliceAM, actorAlice)
	addMember(roomShared, tenantA, agentShared, actorAlice)
	depAliceEpoch := addMember(roomDeparted, tenantA, actorAlice, actorAlice)
	addMember(roomDeparted, tenantA, actorBob, actorAlice)
	addMember(roomDeparted, tenantA, agentShared, actorAlice)
	addMember(roomArchived, tenantA, actorAlice, actorAlice)
	addMember(roomDeleted, tenantA, actorAlice, actorAlice)
	addMember(roomRemovedCreator, tenantA, actorBob, actorAlice)
	addMember(roomBobPrivate, tenantA, actorBob, actorBob)
	addMember(roomBobDirect, tenantA, actorBob, actorBob)
	addMember(roomBobDirect, tenantA, actorAlice, actorBob) // direct_human_actor_id = Bob MUST still block Alice
	addMember(roomBobBtw, tenantA, actorBob, actorBob)
	addMember(roomBobBtw, tenantA, actorAlice, actorBob) // owner_human_actor_id = Bob MUST still block Alice
	addMember(roomOtherTenant, tenantB, actorOther, actorOther)

	// Mark Alice as having left roomDeparted at room_seq = 3.
	departedAt := time.Date(year, 5, 1, 12, 0, 0, 0, time.UTC)
	mustExec(`INSERT INTO room_member_states (
		room_id, actor_id, read_through_room_seq, left_at, left_room_seq, participation_epoch_id
	) VALUES ($1, $2, 3, $3, 3, $4)`,
		roomDeparted, actorAlice, departedAt, depAliceEpoch)

	// 3. Seed messages helper.
	insertMsg := func(id, tenantID, roomID, authorID, kind string, createdAt time.Time, seq int64, noticeJSON *string, firedRoutineID *string) {
		t.Helper()
		var firedInstr *string
		if firedRoutineID != nil {
			s := "Run check"
			firedInstr = &s
		}
		mustExec(`INSERT INTO room_events (
			event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at
		) VALUES ($1, $2, $3, $4, 'message.created', $5, $6, '{}'::jsonb, $7)`,
			"ev_"+id, tenantID, roomID, seq, authorID, id, createdAt)
		mustExec(`INSERT INTO messages (
			id, tenant_id, room_id, author_actor_id, body, segments,
			message_kind, created_at, room_seq, notice, fired_routine_id, fired_routine_instruction
		) VALUES ($1, $2, $3, $4, 'body', '[{"type":"text","text":"hi"}]'::jsonb, $5, $6, $7, $8::jsonb, $9, $10)`,
			id, tenantID, roomID, authorID, kind, createdAt, seq, noticeJSON, firedRoutineID, firedInstr)
	}

	// Prior-year message in roomShared -> proves readAvailableYears returns [prevYear, year].
	insertMsg("msg_prev_"+suffix, tenantA, roomShared, actorAlice, "conversation", time.Date(prevYear, 12, 20, 15, 0, 0, 0, time.UTC), 1, nil, nil)

	// Winter EST (UTC-5): Jan 15 03:30Z -> Jan 14 22:30 EST (hour 22, NOT after-hours).
	insertMsg("msg_alice_win_"+suffix, tenantA, roomShared, actorAlice, "conversation", time.Date(year, 1, 15, 3, 30, 0, 0, time.UTC), 2, nil, nil)
	// Summer EDT (UTC-4): Jul 15 03:30Z -> Jul 14 23:30 EDT (hour 23, after-hours!).
	insertMsg("msg_am_sum_"+suffix, tenantA, roomShared, agentAliceAM, "conversation", time.Date(year, 7, 15, 3, 30, 0, 0, time.UTC), 3, nil, nil)
	// Bob human conversation message in shared room: counts in totalMessages, NOT totalUserMessages.
	insertMsg("msg_bob_shared_"+suffix, tenantA, roomShared, actorBob, "conversation", time.Date(year, 7, 15, 16, 0, 0, 0, time.UTC), 4, nil, nil)
	// Workspace agent conversation message -> forms TopPair (Another Me x Shared Architect).
	insertMsg("msg_sh_shared_"+suffix, tenantA, roomShared, agentShared, "conversation", time.Date(year, 7, 15, 16, 5, 0, 0, time.UTC), 5, nil, nil)

	// Non-conversation notices MUST be excluded from messages.
	noticePayload := `{"type":"member_added"}`
	insertMsg("msg_notice_"+suffix, tenantA, roomShared, actorAlice, "room_notice", time.Date(year, 7, 15, 17, 0, 0, 0, time.UTC), 6, &noticePayload, nil)
	insertMsg("msg_term_"+suffix, tenantA, roomShared, agentShared, "task_terminal_notice", time.Date(year, 7, 15, 17, 1, 0, 0, time.UTC), 7, nil, nil)

	// Adversarial private-agent, other-user anotherme, archived, and revoked agent messages in roomShared MUST NEVER leak.
	insertMsg("msg_bpriv_shared_"+suffix, tenantA, roomShared, agentBobPrivate, "conversation", time.Date(year, 7, 15, 18, 0, 0, 0, time.UTC), 8, nil, nil)
	insertMsg("msg_bam_shared_"+suffix, tenantA, roomShared, agentBobAM, "conversation", time.Date(year, 7, 15, 18, 5, 0, 0, time.UTC), 9, nil, nil)
	insertMsg("msg_barch_shared_"+suffix, tenantA, roomShared, agentBobArchived, "conversation", time.Date(year, 7, 15, 18, 10, 0, 0, time.UTC), 15, nil, nil)
	insertMsg("msg_brev_shared_"+suffix, tenantA, roomShared, agentBobRevoked, "conversation", time.Date(year, 7, 15, 18, 15, 0, 0, time.UTC), 16, nil, nil)

	// Older messages authored by hidden/private/archived/revoked agents in accessible roomShared
	// MUST NOT shift workspace join date (InstalledAt) earlier than actorCreated or add olderYear to AvailableYears.
	olderHiddenTS := time.Date(olderYear, 5, 1, 12, 0, 0, 0, time.UTC)
	insertMsg("msg_old_bpriv_"+suffix, tenantA, roomShared, agentBobPrivate, "conversation", olderHiddenTS, 17, nil, nil)
	insertMsg("msg_old_brev_"+suffix, tenantA, roomShared, agentBobRevoked, "conversation", olderHiddenTS.Add(time.Minute), 18, nil, nil)
	insertMsg("msg_old_barch_"+suffix, tenantA, roomShared, agentBobArchived, "conversation", olderHiddenTS.Add(2*time.Minute), 19, nil, nil)

	// roomDeparted messages: seq 1 & 2 (<= left_room_seq 3) VISIBLE; seq 4..9 (> left_room_seq 3) EXCLUDED.
	depRootMsgID := "msg_dep_pre1_" + suffix
	insertMsg(depRootMsgID, tenantA, roomDeparted, actorAlice, "conversation", time.Date(year, 4, 10, 15, 0, 0, 0, time.UTC), 1, nil, nil)
	insertMsg("msg_dep_pre2_"+suffix, tenantA, roomDeparted, agentShared, "conversation", time.Date(year, 4, 10, 15, 5, 0, 0, time.UTC), 2, nil, nil)
	for i := 0; i < 6; i++ {
		insertMsg(fmt.Sprintf("msg_dep_post_%d_%s", i, suffix), tenantA, roomDeparted, actorBob, "conversation",
			time.Date(year, 6, 1, 15, i, 0, 0, time.UTC), int64(4+i), nil, nil)
	}

	// Post-departure child thread under roomDeparted (no frozen row for Alice) -> MUST be excluded.
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Post-Departure Thread', $3, $4, $5)`,
		roomDepartedThread, tenantA, actorBob, roomDeparted, depRootMsgID)
	for i := 0; i < 5; i++ {
		insertMsg(fmt.Sprintf("msg_dep_thr_%d_%s", i, suffix), tenantA, roomDepartedThread, actorBob, "conversation",
			time.Date(year, 6, 2, 15, i, 0, 0, time.UTC), int64(i+1), nil, nil)
	}

	// High-volume trap messages in all forbidden rooms (6 each).
	for i := 0; i < 6; i++ {
		ts := time.Date(year, 6, 10, 12, i, 0, 0, time.UTC)
		seq := int64(i + 1)
		insertMsg(fmt.Sprintf("msg_arch_%d_%s", i, suffix), tenantA, roomArchived, actorAlice, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_del_%d_%s", i, suffix), tenantA, roomDeleted, actorAlice, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_rem_%d_%s", i, suffix), tenantA, roomRemovedCreator, actorBob, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_bpriv_%d_%s", i, suffix), tenantA, roomBobPrivate, actorBob, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_bdir_%d_%s", i, suffix), tenantA, roomBobDirect, actorBob, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_bbtw_%d_%s", i, suffix), tenantA, roomBobBtw, actorBob, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_tenb_%d_%s", i, suffix), tenantB, roomOtherTenant, actorOther, "conversation", ts, seq, nil, nil)
	}

	// 4. Seed agent_local_runs (1 visible in roomShared, traps in roomDeparted + Bob's private/anotherme agents).
	seedAgentRun := func(ctxKey, runID, agentID, roomID string, createdAt time.Time) {
		mustExec(`INSERT INTO agent_execution_contexts (
			context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
			target_residency, room_id, membership_epoch_id, room_kind
		) VALUES ($1, $2, $3, $4, 'meta', 'active', $5, $6, 'collaboration')`,
			ctxKey, tenantA, agentID, "mgmt_"+agentID, roomID, "ep_"+roomID+"_"+agentID)
		mustExec(`INSERT INTO agent_local_runs (
			run_id, context_key, status, created_at, started_at, finished_at, terminal, status_room_id
		) VALUES ($1, $2, 'succeeded', $3, $3, $3, '{"outcome":"succeeded"}'::jsonb, $4)`,
			runID, ctxKey, createdAt, roomID)
	}
	runTS := time.Date(year, 7, 16, 15, 0, 0, 0, time.UTC)
	seedAgentRun("ctx_shared_"+suffix, "run_shared_"+suffix, agentShared, roomShared, runTS)
	seedAgentRun("ctx_dep_"+suffix, "run_dep_"+suffix, agentShared, roomDeparted, runTS)
	seedAgentRun("ctx_bpriv_"+suffix, "run_bpriv_"+suffix, agentBobPrivate, roomShared, runTS)
	seedAgentRun("ctx_bam_"+suffix, "run_bam_"+suffix, agentBobAM, roomShared, runTS)

	// 5. Seed automations: failed_missing_source + routine_run_messages folded dedup + skipped_* + left_room_seq cutoff.
	mustExec(`INSERT INTO room_reminders (
		id, tenant_id, room_id, created_by_actor_id, name, instruction,
		cadence_kind, timezone, hour, minute, enabled
	) VALUES
		($1, $5, $6, $9, 'Shared Digest', 'Summarize updates', 'daily', 'UTC', 9, 0, false),
		($2, $5, $6, $9, 'Legacy Trigger', 'Check status', 'daily', 'UTC', 10, 0, false),
		($3, $5, $7, $9, 'Departed Job', 'Sync departed', 'daily', 'UTC', 11, 0, false),
		($4, $5, $8, $10, 'Bob Private Auto', 'Secret job', 'daily', 'UTC', 12, 0, false)`,
		remShared, remLegacy, remDeparted, remBobPrivate, tenantA, roomShared, roomDeparted, roomBobPrivate, actorAlice, actorBob)

	autoTS := time.Date(year, 8, 10, 14, 0, 0, 0, time.UTC)
	msgRROk := "msg_rr_ok_" + suffix
	msgRRFolded := "msg_rr_folded_" + suffix
	msgRRFms := "msg_rr_fms_" + suffix
	msgLegacyAuto := "msg_legacy_auto_" + suffix
	msgLegacyPrev := "msg_legacy_prev_" + suffix
	msgDepRRPre := "msg_dep_rr_pre_" + suffix
	msgDepRRPost := "msg_dep_rr_post_" + suffix
	msgDepLegacyPost := "msg_dep_leg_post_" + suffix

	insertMsg(msgRROk, tenantA, roomShared, agentShared, "agent_runtime", autoTS, 10, nil, &remShared)
	insertMsg(msgRRFolded, tenantA, roomShared, agentShared, "agent_runtime", autoTS.Add(5*time.Minute), 11, nil, &remShared)
	insertMsg(msgRRFms, tenantA, roomShared, agentShared, "agent_runtime", autoTS.Add(time.Hour), 12, nil, &remShared)
	insertMsg(msgLegacyAuto, tenantA, roomShared, agentShared, "agent_runtime", time.Date(year, 8, 11, 14, 0, 0, 0, time.UTC), 13, nil, &remLegacy)
	insertMsg(msgLegacyPrev, tenantA, roomShared, agentShared, "agent_runtime", time.Date(prevYear, 12, 21, 14, 0, 0, 0, time.UTC), 14, nil, &remLegacy)

	// roomDeparted routine messages: seq 3 (<= left_room_seq 3) vs seq 10 & 11 (> left_room_seq 3).
	insertMsg(msgDepRRPre, tenantA, roomDeparted, agentShared, "agent_runtime", time.Date(year, 4, 12, 14, 0, 0, 0, time.UTC), 3, nil, &remDeparted)
	insertMsg(msgDepRRPost, tenantA, roomDeparted, agentShared, "agent_runtime", time.Date(year, 6, 12, 14, 0, 0, 0, time.UTC), 10, nil, &remDeparted)
	insertMsg(msgDepLegacyPost, tenantA, roomDeparted, agentShared, "agent_runtime", time.Date(year, 6, 13, 14, 0, 0, 0, time.UTC), 11, nil, &remDeparted)

	rrOkID := "rr_ok_" + suffix
	insertRoutineRun := func(id, roomID, routineID, status string, startedAt time.Time, msgID *string) {
		t.Helper()
		mustExec(`INSERT INTO routine_runs (id, tenant_id, room_id, routine_id, trigger_kind, status, started_at, message_id)
			VALUES ($1, $2, $3, $4, 'scheduled', $5, $6, $7)`,
			id, tenantA, roomID, routineID, status, startedAt, msgID)
	}
	insertRoutineRun(rrOkID, roomShared, remShared, "succeeded", autoTS, &msgRROk)
	insertRoutineRun("rr_fms_"+suffix, roomShared, remShared, "failed_missing_source", autoTS.Add(time.Hour), &msgRRFms)
	insertRoutineRun("rr_sk1_"+suffix, roomShared, remShared, "skipped_precheck", autoTS.Add(2*time.Hour), nil)
	insertRoutineRun("rr_sk2_"+suffix, roomShared, remShared, "skipped_overlap", autoTS.Add(3*time.Hour), nil)
	insertRoutineRun("rr_sk3_"+suffix, roomShared, remShared, "skipped_quiet", autoTS.Add(4*time.Hour), nil)
	insertRoutineRun("rr_dep_pre_"+suffix, roomDeparted, remDeparted, "running", time.Date(year, 4, 12, 14, 0, 0, 0, time.UTC), &msgDepRRPre)
	insertRoutineRun("rr_dep_post_"+suffix, roomDeparted, remDeparted, "succeeded", time.Date(year, 6, 12, 14, 0, 0, 0, time.UTC), &msgDepRRPost)
	insertRoutineRun("rr_dep_unlinked_"+suffix, roomDeparted, remDeparted, "succeeded", time.Date(year, 6, 12, 15, 0, 0, 0, time.UTC), nil)
	insertRoutineRun("rr_bob_"+suffix, roomBobPrivate, remBobPrivate, "succeeded", autoTS, nil)

	// Folded trigger message linked via routine_run_messages MUST NOT be double-counted as a legacy trigger.
	mustExec(`INSERT INTO routine_run_messages (routine_run_id, tenant_id, message_id, fold_key)
		VALUES ($1, $2, $3, 'fold-key-1')`,
		rrOkID, tenantA, msgRRFolded)

	// 6. Seed 25+ model usage buckets + boundary traps + departed room trap + private/archived/revoked agent traps.
	for i := 1; i <= 24; i++ {
		mustExec(`INSERT INTO agent_usage_buckets (
			tenant_id, bucket_day, agent_actor_id, room_id, workload_kind,
			provider, model, input_tokens, output_tokens, local_tokens, cloud_tokens, run_count
		) VALUES ($1, $2::date, $3, $4, 'chat', 'anthropic', $5, 500, 500, 0, 1000, 2)`,
			tenantA, fmt.Sprintf("%04d-06-15", year), agentShared, roomShared, fmt.Sprintf("claude-variant-%02d", i))
	}
	mustExec(`INSERT INTO agent_usage_buckets (
		tenant_id, bucket_day, agent_actor_id, room_id, workload_kind,
		provider, model, input_tokens, output_tokens, local_tokens, cloud_tokens, run_count
	) VALUES
		($1, $2::date, $4, $7, 'chat', 'omlx', 'omlx/qwen3-32b', 20000, 10000, 30000, 0, 52),
		($1, $3::date, $4, $7, 'chat', 'omlx', 'omlx/embed-zero-run', 4000, 1000, 5000, 0, 0),
		($1, $10::date, $5, $7, 'chat', 'openai', 'boundary-prev-year', 5000, 5000, 0, 10000, 99),
		($1, $11::date, $5, $7, 'chat', 'openai', 'boundary-next-year', 5000, 5000, 0, 10000, 99),
		($1, $12::date, $5, $8, 'chat', 'openai', 'departed-room-model', 5000, 5000, 0, 10000, 88),
		($1, $12::date, $6, $7, 'chat', 'openai', 'bob-private-in-shared', 5000, 5000, 0, 10000, 77),
		($1, $12::date, $9, $7, 'chat', 'openai', 'bob-anotherme-in-shared', 5000, 5000, 0, 10000, 66),
		($1, $12::date, $6, '', 'chat', 'openai', 'bob-private-no-room', 5000, 5000, 0, 10000, 55),
		($1, $12::date, $13, '', 'chat', 'openai', 'bob-archived-workspace-no-room', 5000, 5000, 0, 10000, 44),
		($1, $12::date, $14, '', 'chat', 'openai', 'bob-revoked-workspace-no-room', 5000, 5000, 0, 10000, 33)`,
		tenantA,
		fmt.Sprintf("%04d-01-01", year), fmt.Sprintf("%04d-12-31", year),
		agentAliceAM, agentShared, agentBobPrivate,
		roomShared, roomDeparted, agentBobAM,
		fmt.Sprintf("%04d-12-31", prevYear), fmt.Sprintf("%04d-01-01", year+1), fmt.Sprintf("%04d-06-15", year),
		agentBobArchived, agentBobRevoked)

	// 7. Seed room-bound and roomless docs, work items, and voice sessions:
	//    - active roomShared docs/work items: included
	//    - departed roomDeparted docs/work items (including Alice-authored!): excluded
	//    - genuinely roomless Alice-authored doc/work item: included
	//    - genuinely roomless Bob-authored doc/work item: excluded
	resTS := time.Date(year, 7, 20, 12, 0, 0, 0, time.UTC)
	docShared := "doc_wrp_shared_" + suffix
	docDeparted := "doc_wrp_dep_" + suffix
	docAliceDeparted := "doc_wrp_alice_dep_" + suffix
	docAliceRoomless := "doc_wrp_alice_rl_" + suffix
	docBobRoomless := "doc_wrp_bob_rl_" + suffix
	mustExec(`INSERT INTO documents (
		id, tenant_id, title, format, owner_actor_id, owner_actor_kind,
		creator_actor_id, creator_actor_kind, status, created_at
	) VALUES
		($1, $6, 'Shared Spec', 'markdown', $8, 'human', $8, 'human', 'active', $9),
		($2, $6, 'Departed Spec', 'markdown', $8, 'human', $8, 'human', 'active', $9),
		($3, $6, 'Alice Departed Spec', 'markdown', $7, 'human', $7, 'human', 'active', $9),
		($4, $6, 'Alice Roomless Note', 'markdown', $7, 'human', $7, 'human', 'active', $9),
		($5, $6, 'Bob Roomless Note', 'markdown', $8, 'human', $8, 'human', 'active', $9)`,
		docShared, docDeparted, docAliceDeparted, docAliceRoomless, docBobRoomless, tenantA, actorAlice, actorBob, resTS)
	mustExec(`INSERT INTO document_context_bindings (
		id, tenant_id, document_id, binding_kind, room_id, status
	) VALUES
		($1, $4, $5, 'room', $8, 'active'),
		($2, $4, $6, 'room', $9, 'active'),
		($3, $4, $7, 'room', $9, 'active')`,
		"dcb_sh_"+suffix, "dcb_dep_"+suffix, "dcb_adep_"+suffix, tenantA, docShared, docDeparted, docAliceDeparted, roomShared, roomDeparted)

	// Roomless document-context runs for Bob's archived & revoked workspace agents MUST NEVER leak.
	seedRoomlessDocRun := func(ctxKey, runID, agentID, docID string, createdAt time.Time) {
		mustExec(`INSERT INTO agent_execution_contexts (
			context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
			target_residency, document_id
		) VALUES ($1, $2, $3, $4, 'document', 'active', $5)`,
			ctxKey, tenantA, agentID, "mgmt_"+agentID, docID)
		mustExec(`INSERT INTO agent_local_runs (
			run_id, context_key, status, created_at, started_at, finished_at, terminal, status_room_id
		) VALUES ($1, $2, 'succeeded', $3, $3, $3, '{"outcome":"succeeded"}'::jsonb, NULL)`,
			runID, ctxKey, createdAt)
	}
	seedRoomlessDocRun("ctx_barch_rl_"+suffix, "run_barch_rl_"+suffix, agentBobArchived, docShared, runTS)
	seedRoomlessDocRun("ctx_brev_rl_"+suffix, "run_brev_rl_"+suffix, agentBobRevoked, docShared, runTS)

	wiShared := "wi_wrp_shared_" + suffix
	wiDeparted := "wi_wrp_dep_" + suffix
	wiAliceDeparted := "wi_wrp_alice_dep_" + suffix
	wiAliceRoomless := "wi_wrp_alice_rl_" + suffix
	wiBobRoomless := "wi_wrp_bob_rl_" + suffix
	mustExec(`INSERT INTO work_items (
		id, tenant_id, number, kind, title, created_by_actor_id, updated_by_actor_id, created_at
	) VALUES
		($1, $6, 1, 'issue', 'Shared Work Item', $8, $8, $9),
		($2, $6, 2, 'issue', 'Departed Work Item', $8, $8, $9),
		($3, $6, 3, 'issue', 'Alice Departed Work Item', $7, $7, $9),
		($4, $6, 4, 'issue', 'Alice Roomless Work Item', $7, $7, $9),
		($5, $6, 5, 'issue', 'Bob Roomless Work Item', $8, $8, $9)`,
		wiShared, wiDeparted, wiAliceDeparted, wiAliceRoomless, wiBobRoomless, tenantA, actorAlice, actorBob, resTS)
	mustExec(`INSERT INTO work_item_room_links (
		work_item_id, tenant_id, link_type, room_id, linked_by_actor_id
	) VALUES
		($1, $4, 'origin', $5, $7),
		($2, $4, 'origin', $6, $7),
		($3, $4, 'origin', $6, $8)`,
		wiShared, wiDeparted, wiAliceDeparted, tenantA, roomShared, roomDeparted, actorBob, actorAlice)

	mustExec(`INSERT INTO voice_sessions (
		id, tenant_id, room_id, created_by_actor_id, status,
		provider_room_name, participant_identity, purpose, created_at
	) VALUES
		($1, $3, $4, $6, 'connected', 'lk-shared', 'p-1', 'chat_dictation', $7),
		($2, $3, $5, $6, 'connected', 'lk-departed', 'p-2', 'chat_dictation', $7)`,
		"vs_sh_"+suffix, "vs_dep_"+suffix, tenantA, roomShared, roomDeparted, actorBob, resTS)

	// 8. Seed enabled skill bindings (2 on Alice-visible agents; 2 on Bob's invisible agents).
	seedSkillBinding := func(skillID, agentID string) {
		hash := sha256.Sum256([]byte(skillID))
		skillName := strings.ToLower(strings.ReplaceAll(skillID, "_", "-"))
		mustExec(`INSERT INTO skills (skill_id, owner_kind, tenant_id, name, access_scope) VALUES ($1, 'tenant', $2, $3, 'tenant')`,
			skillID, tenantA, skillName)
		mustExec(`INSERT INTO skill_manifests (
			manifest_id, skill_id, manifest_version, description, config_schema,
			content_hash, file_count, size_bytes, package_state, sealed_at
		) VALUES ($1, $2, '1.0.0', 'test skill', '{}'::jsonb, $3, 1, 128, 'uploading', NULL)`,
			"mf_"+skillID, skillID, hash[:])
		mustExec(`INSERT INTO agent_skill_bindings (
			id, tenant_id, agent_actor_id, skill_id, manifest_version, enabled, config, binding_version
		) VALUES ($1, $2, $3, $4, '1.0.0', true, '{}'::jsonb, 1)`,
			"bind_"+skillID, tenantA, agentID, skillID)
	}
	seedSkillBinding("skill_wrp_a1_"+suffix, agentAliceAM)
	seedSkillBinding("skill_wrp_a2_"+suffix, agentShared)
	seedSkillBinding("skill_wrp_b1_"+suffix, agentBobPrivate)
	seedSkillBinding("skill_wrp_b2_"+suffix, agentBobAM)

	// Execute Wrapped summary for Alice in America/New_York.
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := wrappedlingerx.New(pool, logger)

	sum, err := svc.GetSummary(ctx, wrappedlingerx.QueryInput{
		TenantID:        tenantA,
		AccountID:       accAlice,
		HumanActorID:    actorAlice,
		Period:          wrappedlingerx.PeriodYear,
		Year:            year,
		HasExplicitYear: true,
		TimeZone:        "America/New_York",
	})
	if err != nil {
		t.Fatalf("GetSummary(Alice, %d, America/New_York): %v", year, err)
	}

	// Workspace join date (InstalledAt) MUST remain actorCreated (never shifted earlier by
	// hidden/private/archived/revoked agent messages), and AvailableYears MUST exclude olderYear.
	if sum.Meta.InstalledAt == nil || !sum.Meta.InstalledAt.Equal(actorCreated) {
		t.Fatalf("InstalledAt = %v, want %v (hidden/private/archived/revoked agent messages must not shift join date)", sum.Meta.InstalledAt, actorCreated)
	}
	if len(sum.Meta.AvailableYears) != 2 || sum.Meta.AvailableYears[0] != prevYear || sum.Meta.AvailableYears[1] != year {
		t.Fatalf("AvailableYears = %v, want [%d %d] (older hidden/revoked agent year %d must be excluded)", sum.Meta.AvailableYears, prevYear, year, olderYear)
	}

	// Messages: 4 in roomShared + 2 pre-departure in roomDeparted = 6 total; 2 authored by Alice.
	if sum.Rhythm.TotalMessages != 6 {
		t.Fatalf("TotalMessages = %d, want 6", sum.Rhythm.TotalMessages)
	}
	if sum.Rhythm.TotalUserMessages != 2 {
		t.Fatalf("TotalUserMessages = %d, want 2 (Alice only)", sum.Rhythm.TotalUserMessages)
	}
	if sum.Rhythm.TotalAgentRuns != 1 {
		t.Fatalf("TotalAgentRuns = %d, want 1 (roomShared visible agent only; departed & Bob agents excluded)", sum.Rhythm.TotalAgentRuns)
	}

	// Exact IANA DST bucketing in America/New_York (winter EST 22:30 -> 22, summer EDT 23:30 -> 23).
	if sum.Rhythm.HourlyActivity[22] != 1 || sum.Rhythm.HourlyActivity[23] != 1 {
		t.Fatalf("DST hourly buckets [22]=%d [23]=%d, want 1 and 1", sum.Rhythm.HourlyActivity[22], sum.Rhythm.HourlyActivity[23])
	}

	// HighlightRoom MUST be roomShared (4 messages), never roomDeparted (post-seq excluded) or any forbidden room.
	if sum.Crew.HighlightRoom == nil || sum.Crew.HighlightRoom.ID != roomShared || sum.Crew.HighlightRoom.MessageCount != 4 {
		t.Fatalf("HighlightRoom = %+v, want roomShared (4 messages)", sum.Crew.HighlightRoom)
	}
	for _, name := range sum.Crew.HighlightRoom.AgentNames {
		if strings.Contains(name, "Bob") {
			t.Fatalf("private/other-user agent leaked into HighlightRoom.AgentNames: %v", sum.Crew.HighlightRoom.AgentNames)
		}
	}

	// Private, other-user anotherme, archived, and revoked agents MUST NEVER appear in TopAgents or TopPair.
	if len(sum.Crew.TopAgents) != 2 {
		t.Fatalf("len(TopAgents) = %d (%+v), want 2 visible active agents only", len(sum.Crew.TopAgents), sum.Crew.TopAgents)
	}
	for _, ag := range sum.Crew.TopAgents {
		if ag.ID == agentBobPrivate || ag.ID == agentBobAM || ag.ID == agentBobArchived || ag.ID == agentBobRevoked {
			t.Fatalf("invisible/inactive agent leaked into TopAgents: %+v", ag)
		}
	}
	if sum.Crew.TopPair == nil || sum.Crew.TopPair.AgentA != "Another Me" || sum.Crew.TopPair.AgentB != "Shared Architect" {
		t.Fatalf("TopPair = %+v, want Another Me x Shared Architect", sum.Crew.TopPair)
	}

	// Automations:
	// Executed = rr_ok (succeeded) + rr_fms (failed_missing_source) + msg_legacy_auto + rr_dep_pre (running, seq 3 <= left_room_seq) = 4.
	// Folded routine_run_messages row NOT double-counted; skipped_* excluded; post-departure & unlinked excluded.
	// Terminal outcomes = succeeded (1) + failed_missing_source (1) = 2 -> 50% (0.5), NEVER 100%!
	if sum.LocalAutonomy.AutomationsExecuted != 4 || sum.LocalAutonomy.AutomationsSucceeded != 1 {
		t.Fatalf("automations executed/succeeded = %d/%d, want 4/1", sum.LocalAutonomy.AutomationsExecuted, sum.LocalAutonomy.AutomationsSucceeded)
	}
	if sum.LocalAutonomy.AutomationSuccessRate == nil || math.Abs(*sum.LocalAutonomy.AutomationSuccessRate-0.5) > 0.001 {
		t.Fatalf("AutomationSuccessRate = %v, want 0.50", sum.LocalAutonomy.AutomationSuccessRate)
	}

	// Model usage: exact UTC dates, total-before-LIMIT, zero-run preservation, departed & Bob private traps excluded.
	if sum.LocalAutonomy.LocalRuns != 52 || sum.LocalAutonomy.CloudRuns != 48 {
		t.Fatalf("local/cloud runs = %d/%d, want 52/48", sum.LocalAutonomy.LocalRuns, sum.LocalAutonomy.CloudRuns)
	}
	if math.Abs(sum.LocalAutonomy.LocalRatio-0.52) > 0.001 {
		t.Fatalf("LocalRatio = %f, want 0.52", sum.LocalAutonomy.LocalRatio)
	}
	if len(sum.LocalAutonomy.TopModels) != 5 {
		t.Fatalf("len(TopModels) = %d, want 5", len(sum.LocalAutonomy.TopModels))
	}
	for _, mdl := range sum.LocalAutonomy.TopModels {
		if strings.Contains(mdl.Name, "bob-") || strings.Contains(mdl.Name, "departed-") {
			t.Fatalf("excluded usage bucket leaked into TopModels: %+v", mdl)
		}
	}

	// Docs: 2 = docShared (active roomShared) + docAliceRoomless (genuinely roomless);
	// BOTH docDeparted and caller-authored docAliceDeparted (bound only to roomDeparted) and docBobRoomless MUST be excluded.
	if sum.LocalAutonomy.KnowledgeGrowth.DocsCreated != 2 {
		t.Fatalf("DocsCreated = %d, want 2 (active room + roomless caller doc only; departed-room caller doc must be excluded)", sum.LocalAutonomy.KnowledgeGrowth.DocsCreated)
	}
	actionCounts := make(map[string]int, len(sum.Rhythm.TopActions))
	for _, a := range sum.Rhythm.TopActions {
		actionCounts[a.ID] = a.Count
	}
	// Work Items: 2 = wiShared (active roomShared) + wiAliceRoomless (genuinely roomless);
	// BOTH wiDeparted and caller-authored wiAliceDeparted (linked only to roomDeparted) and wiBobRoomless MUST be excluded.
	if actionCounts["work_items"] != 2 {
		t.Fatalf("work_items count = %d, want 2 (active room + roomless caller work item only; departed-room caller work item must be excluded)", actionCounts["work_items"])
	}
	if actionCounts["voice"] != 1 {
		t.Fatalf("voice count = %d, want 1 (departed room voice session must be excluded)", actionCounts["voice"])
	}

	// EnabledSkillsCount = 2 (visible agents only) and EXCLUDED from TotalEvents.
	if sum.LocalAutonomy.EnabledSkillsCount != 2 {
		t.Fatalf("EnabledSkillsCount = %d, want 2", sum.LocalAutonomy.EnabledSkillsCount)
	}
	// TotalEvents = 6 messages + 1 agent run + 4 automations + 2 docs = 13 (excludes EnabledSkillsCount=2).
	if sum.Meta.TotalEvents != 13 {
		t.Fatalf("TotalEvents = %d, want 13", sum.Meta.TotalEvents)
	}

	// Legacy-only prior year -> AutomationSuccessRate MUST be nil.
	sumPrev, err := svc.GetSummary(ctx, wrappedlingerx.QueryInput{
		TenantID:        tenantA,
		AccountID:       accAlice,
		HumanActorID:    actorAlice,
		Period:          wrappedlingerx.PeriodYear,
		Year:            prevYear,
		HasExplicitYear: true,
		TimeZone:        "America/New_York",
	})
	if err != nil {
		t.Fatalf("GetSummary(Alice, %d): %v", prevYear, err)
	}
	if sumPrev.LocalAutonomy.AutomationsExecuted != 1 || sumPrev.LocalAutonomy.AutomationsSucceeded != 0 || sumPrev.LocalAutonomy.AutomationSuccessRate != nil {
		t.Fatalf("prevYear legacy-only automations = executed:%d succeeded:%d rate:%v, want 1/0/nil",
			sumPrev.LocalAutonomy.AutomationsExecuted, sumPrev.LocalAutonomy.AutomationsSucceeded, sumPrev.LocalAutonomy.AutomationSuccessRate)
	}

}

func TestWrappedLingerxPostgresErrorPropagation(t *testing.T) {
	allowParallelIntegrationTest(t)

	databaseURL := newIntegrationDatabaseWithoutSkills(t)
	ctx := t.Context()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("connect isolated integration db: %v", err)
	}
	t.Cleanup(pool.Close)

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	tenantID := "ten_wrp_err_" + suffix
	accountID := "acc_wrp_err_" + suffix
	actorID := "act_wrp_err_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec failed: %v\nSQL: %s", execErr, sql)
		}
	}

	mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES ($1, $1 || '@example.com', 'hash')`, accountID)
	mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Error Probe', $3)`,
		actorID, tenantID, accountID)

	// Replace optional table pinned_widgets with a view backed by a VOLATILE set-returning
	// function that raises a server-side PostgreSQL error (SQLSTATE P0001) whenever queried
	// by optionalCount in readKnowledgeGrowth.
	mustExec(`CREATE FUNCTION public.fail_wrapped_optional_count()
		RETURNS TABLE (
			tenant_id text,
			owner_actor_id text,
			created_at timestamp with time zone
		)
		LANGUAGE plpgsql
		VOLATILE
		AS $$
		BEGIN
			RAISE EXCEPTION 'injected wrapped optionalCount failure' USING ERRCODE = 'P0001';
		END;
		$$`)
	mustExec(`DROP TABLE public.pinned_widgets CASCADE`)
	mustExec(`CREATE VIEW public.pinned_widgets AS
		SELECT tenant_id, owner_actor_id, created_at
		FROM public.fail_wrapped_optional_count()`)

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := wrappedlingerx.New(pool, logger)
	queryInput := wrappedlingerx.QueryInput{
		TenantID:        tenantID,
		AccountID:       accountID,
		HumanActorID:    actorID,
		Period:          wrappedlingerx.PeriodYear,
		Year:            time.Now().UTC().Year(),
		HasExplicitYear: true,
		TimeZone:        "UTC",
	}

	// Real server-side PostgreSQL error (SQLSTATE P0001) MUST propagate cleanly through optionalCount
	// rather than collapsing to zero.
	_, err = svc.GetSummary(ctx, queryInput)
	if err == nil {
		t.Fatal("expected PostgreSQL P0001 error to propagate from ReadSnapshot/optionalCount, got nil")
	}
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		t.Fatalf("expected *pgconn.PgError from ReadSnapshot/optionalCount, got %T: %v", err, err)
	}
	if pgErr.Code != "P0001" {
		t.Fatalf("pgErr.Code = %q, want %q (err=%v)", pgErr.Code, "P0001", err)
	}

	// Contrast: dropping the view altogether yields 42P01 (undefined_table), which optionalCount
	// intentionally degrades to 0 for optional tables.
	mustExec(`DROP VIEW public.pinned_widgets`)
	sum, err := svc.GetSummary(ctx, queryInput)
	if err != nil {
		t.Fatalf("expected absent optional table (42P01) to degrade gracefully, got error: %v", err)
	}
	if sum.LocalAutonomy.KnowledgeGrowth.LivePanelsCreated != 0 {
		t.Fatalf("LivePanelsCreated = %d, want 0 when optional table absent", sum.LocalAutonomy.KnowledgeGrowth.LivePanelsCreated)
	}
}
