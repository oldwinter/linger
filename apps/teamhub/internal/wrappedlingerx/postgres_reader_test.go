package wrappedlingerx

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
)

func setupIsolatedMigratedPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL is not set; run via ./scripts/with-test-database.sh to execute real Postgres tests")
	}

	ctx := t.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "wrapped_test_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	parsed, err := url.Parse(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	parsed.Path = "/" + dbName
	testDBURL := parsed.String()

	if err := migrations.Up(ctx, testDBURL); err != nil {
		t.Fatalf("migrations.Up(%s): %v", dbName, err)
	}

	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestPostgresReaderEndToEndInvariantsPostgres(t *testing.T) {
	pool := setupIsolatedMigratedPool(t)
	ctx := t.Context()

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
	agentBobPrivate := "ag_wrp_bob_priv_" + suffix

	roomShared := "room_wrp_shared_" + suffix
	roomArchived := "room_wrp_arch_" + suffix
	roomDeleted := "room_wrp_del_" + suffix
	roomRemovedCreator := "room_wrp_rem_" + suffix
	roomBobPrivate := "room_wrp_bobpriv_" + suffix
	roomBobBtw := "room_wrp_bobbtw_" + suffix
	roomOtherTenant := "room_wrp_tenb_" + suffix

	remShared := "rem_wrp_shared_" + suffix
	remLegacy := "rem_wrp_legacy_" + suffix
	remBobPrivate := "rem_wrp_bobpriv_" + suffix

	skillAlice1 := "skill_wrp_a1_" + suffix
	skillAlice2 := "skill_wrp_a2_" + suffix
	skillBobPriv := "skill_wrp_b1_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{`DELETE FROM routine_runs WHERE tenant_id IN ($1, $2)`, []any{tenantA, tenantB}},
			{`DELETE FROM room_reminders WHERE tenant_id IN ($1, $2)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_usage_buckets WHERE tenant_id IN ($1, $2)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_skill_bindings WHERE tenant_id IN ($1, $2)`, []any{tenantA, tenantB}},
			{`DELETE FROM messages WHERE tenant_id IN ($1, $2)`, []any{tenantA, tenantB}},
			{`DELETE FROM room_events WHERE tenant_id IN ($1, $2)`, []any{tenantA, tenantB}},
			{`DELETE FROM room_member_states WHERE room_id IN ($1, $2, $3, $4, $5, $6, $7)`, []any{roomShared, roomArchived, roomDeleted, roomRemovedCreator, roomBobPrivate, roomBobBtw, roomOtherTenant}},
			{`DELETE FROM room_members WHERE tenant_id IN ($1, $2)`, []any{tenantA, tenantB}},
			{`DELETE FROM rooms WHERE tenant_id IN ($1, $2)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_registrations WHERE tenant_id IN ($1, $2)`, []any{tenantA, tenantB}},
			{`DELETE FROM actors WHERE tenant_id IN ($1, $2)`, []any{tenantA, tenantB}},
			{`DELETE FROM accounts WHERE id IN ($1, $2, $3)`, []any{accAlice, accBob, accOther}},
		} {
			_, _ = pool.Exec(cleanCtx, stmt.sql, stmt.args...)
		}
	})

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec failed: %v\nSQL: %s", err, sql)
		}
	}

	// 1. Seed accounts, human actors, and agent registrations.
	mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES
		($1, $1 || '@example.com', 'hash'),
		($2, $2 || '@example.com', 'hash'),
		($3, $3 || '@example.com', 'hash')`,
		accAlice, accBob, accOther)

	actorCreated := time.Date(2025, 11, 1, 10, 0, 0, 0, time.UTC)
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
	seedAgent(agentBobPrivate, "Bob Secret Agent", "bp_"+suffix, "general", "sponsor", actorBob, nil)

	// 2. Seed rooms covering every visibility & AuthZ branch.
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES
		($1, $2, 'Shared Engineering', $3),
		($4, $2, 'Archived Secret Room', $3),
		($5, $2, 'Deleted Secret Room', $3),
		($6, $2, 'Creator Removed Room', $3),
		($7, $2, 'Bob Private Room', $8)`,
		roomShared, tenantA, actorAlice, roomArchived, roomDeleted, roomRemovedCreator, roomBobPrivate, actorBob)

	// Mark archived & deleted rooms properly per DB CHECK constraints.
	archTS := time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC)
	mustExec(`UPDATE rooms SET archived_at = $1, archived_by_actor_id = $2 WHERE id = $3`, archTS, actorAlice, roomArchived)
	mustExec(`UPDATE rooms SET deletion_started_at = $1, deletion_started_by_actor_id = $2, deleted_at = $1, deleted_by_actor_id = $2 WHERE id = $3`,
		archTS, actorAlice, roomDeleted)

	// Bob's stealth /btw side chat off Shared Engineering.
	mustExec(`INSERT INTO rooms (
		id, tenant_id, name, created_by_actor_id,
		side_chat_of_room_id, side_chat_kind, owner_human_actor_id,
		memory_excluded, mute_notifications
	) VALUES ($1, $2, 'Bob Stealth BTW', $3, $4, 'btw', $3, true, true)`,
		roomBobBtw, tenantA, actorBob, roomShared)

	// Tenant B room.
	mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Tenant B Secret', $3)`,
		roomOtherTenant, tenantB, actorOther)

	// Room memberships: Alice is member of roomShared, roomArchived, roomDeleted (NOT roomRemovedCreator, NOT roomBobPrivate).
	// Bob is member of roomShared, roomBobPrivate, roomBobBtw.
	// Note: Alice is NOT a member of roomRemovedCreator even though she is created_by_actor_id!
	addMember := func(roomID, tenantID, actorID, addedBy string) {
		mustExec(`INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES ($1, $2, $3, 'member', $4, $5)`,
			roomID, tenantID, actorID, addedBy, "ep_"+roomID+"_"+actorID)
	}
	addMember(roomShared, tenantA, actorAlice, actorAlice)
	addMember(roomShared, tenantA, actorBob, actorAlice)
	addMember(roomShared, tenantA, agentAliceAM, actorAlice)
	addMember(roomShared, tenantA, agentShared, actorAlice)
	addMember(roomArchived, tenantA, actorAlice, actorAlice)
	addMember(roomDeleted, tenantA, actorAlice, actorAlice)
	addMember(roomRemovedCreator, tenantA, actorBob, actorAlice)
	addMember(roomBobPrivate, tenantA, actorBob, actorBob)
	addMember(roomBobBtw, tenantA, actorBob, actorBob)
	addMember(roomBobBtw, tenantA, actorAlice, actorBob) // even if present, owner_human_actor_id = Bob MUST block Alice!
	addMember(roomOtherTenant, tenantB, actorOther, actorOther)

	// 3. Seed messages in Shared Engineering (DST winter EST vs summer EDT, Alice vs Bob, notices, prior year).
	insertMsg := func(id, tenantID, roomID, authorID, kind string, createdAt time.Time, seq int64, noticeJSON *string, firedRoutineID *string) {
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

	// Prior-year 2025 message in roomShared -> proves readAvailableYears returns [2025, 2026].
	insertMsg("msg_2025_"+suffix, tenantA, roomShared, actorAlice, "conversation", time.Date(2025, 12, 20, 15, 0, 0, 0, time.UTC), 1, nil, nil)

	// 2026 winter EST (UTC-5): 2026-01-15 03:30Z -> 2026-01-14 22:30 EST (hour 22, NOT after-hours).
	insertMsg("msg_alice_win_"+suffix, tenantA, roomShared, actorAlice, "conversation", time.Date(2026, 1, 15, 3, 30, 0, 0, time.UTC), 2, nil, nil)
	// 2026 summer EDT (UTC-4): 2026-07-15 03:30Z -> 2026-07-14 23:30 EDT (hour 23, after-hours!).
	insertMsg("msg_am_sum_"+suffix, tenantA, roomShared, agentAliceAM, "conversation", time.Date(2026, 7, 15, 3, 30, 0, 0, time.UTC), 3, nil, nil)
	// Bob's conversation message in shared room: counts in totalMessages, MUST NOT count in Alice's totalUserMessages!
	insertMsg("msg_bob_shared_"+suffix, tenantA, roomShared, actorBob, "conversation", time.Date(2026, 7, 15, 16, 0, 0, 0, time.UTC), 4, nil, nil)
	// Shared agent conversation message so topPair forms (Another Me x Shared Architect).
	insertMsg("msg_sh_shared_"+suffix, tenantA, roomShared, agentShared, "conversation", time.Date(2026, 7, 15, 16, 5, 0, 0, time.UTC), 5, nil, nil)

	// Non-conversation notices in roomShared: MUST NOT count in messages or user messages!
	noticePayload := `{"type":"member_added"}`
	insertMsg("msg_notice_"+suffix, tenantA, roomShared, actorAlice, "room_notice", time.Date(2026, 7, 15, 17, 0, 0, 0, time.UTC), 6, &noticePayload, nil)
	insertMsg("msg_term_"+suffix, tenantA, roomShared, agentShared, "task_terminal_notice", time.Date(2026, 7, 15, 17, 1, 0, 0, time.UTC), 7, nil, nil)

	// High-volume trap messages in forbidden rooms (archived, deleted, removed-creator, Bob private, Bob /btw, Tenant B).
	// If ANY of these leaked, HighlightRoom would switch away from roomShared or counts would inflate!
	for i := 0; i < 6; i++ {
		ts := time.Date(2026, 6, 10, 12, i, 0, 0, time.UTC)
		seq := int64(i + 1)
		insertMsg(fmt.Sprintf("msg_arch_%d_%s", i, suffix), tenantA, roomArchived, actorAlice, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_del_%d_%s", i, suffix), tenantA, roomDeleted, actorAlice, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_rem_%d_%s", i, suffix), tenantA, roomRemovedCreator, actorBob, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_bpriv_%d_%s", i, suffix), tenantA, roomBobPrivate, actorBob, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_bbtw_%d_%s", i, suffix), tenantA, roomBobBtw, actorBob, "conversation", ts, seq, nil, nil)
		insertMsg(fmt.Sprintf("msg_tenb_%d_%s", i, suffix), tenantB, roomOtherTenant, actorOther, "conversation", ts, seq, nil, nil)
	}

	// 4. Seed automation reminders, routine_runs (with skipped_*), and legacy fired_routine_id trigger.
	mustExec(`INSERT INTO room_reminders (
		id, tenant_id, room_id, created_by_actor_id, name, instruction,
		cadence_kind, timezone, hour, minute, enabled
	) VALUES
		($1, $4, $5, $7, 'Shared Digest', 'Summarize updates', 'daily', 'UTC', 9, 0, false),
		($2, $4, $5, $7, 'Legacy Trigger', 'Check status', 'daily', 'UTC', 10, 0, false),
		($3, $4, $6, $8, 'Bob Private Auto', 'Secret job', 'daily', 'UTC', 11, 0, false)`,
		remShared, remLegacy, remBobPrivate, tenantA, roomShared, roomBobPrivate, actorAlice, actorBob)

	autoTS := time.Date(2026, 8, 10, 14, 0, 0, 0, time.UTC)
	mustExec(`INSERT INTO routine_runs (id, tenant_id, room_id, routine_id, trigger_kind, status, started_at) VALUES
		($1, $7, $8, $10, 'scheduled', 'succeeded', $12),
		($2, $7, $8, $10, 'scheduled', 'succeeded', $13),
		($3, $7, $8, $10, 'scheduled', 'failed', $14),
		($4, $7, $8, $10, 'scheduled', 'skipped_precheck', $15),
		($5, $7, $8, $10, 'scheduled', 'skipped_overlap', $16),
		($6, $7, $9, $11, 'scheduled', 'succeeded', $12)`,
		"rr_1_"+suffix, "rr_2_"+suffix, "rr_3_"+suffix, "rr_4_"+suffix, "rr_5_"+suffix, "rr_bob_"+suffix,
		tenantA, roomShared, roomBobPrivate, remShared, remBobPrivate,
		autoTS, autoTS.Add(time.Hour), autoTS.Add(2*time.Hour), autoTS.Add(3*time.Hour), autoTS.Add(4*time.Hour))

	// Legacy fired_routine_id message without routine_runs row -> counts as executed, NEVER assumed succeeded!
	insertMsg("msg_legacy_auto_"+suffix, tenantA, roomShared, agentShared, "agent_runtime", time.Date(2026, 8, 11, 14, 0, 0, 0, time.UTC), 8, nil, &remLegacy)
	// Legacy-only trigger in 2025 (zero routine_runs in 2025 -> AutomationSuccessRate MUST be nil!).
	insertMsg("msg_legacy_2025_"+suffix, tenantA, roomShared, agentShared, "agent_runtime", time.Date(2025, 12, 21, 14, 0, 0, 0, time.UTC), 9, nil, &remLegacy)

	// 5. Seed 25 model usage buckets in 2026 + +/-1 day out-of-window traps + zero-run token row + Bob private trap.
	for i := 1; i <= 24; i++ {
		mustExec(`INSERT INTO agent_usage_buckets (
			tenant_id, bucket_day, agent_actor_id, room_id, workload_kind,
			provider, model, input_tokens, output_tokens, local_tokens, cloud_tokens, run_count
		) VALUES ($1, '2026-06-15'::date, $2, $3, 'chat', 'anthropic', $4, 500, 500, 0, 1000, 2)`,
			tenantA, agentShared, roomShared, fmt.Sprintf("claude-variant-%02d", i))
	}
	// Primary local model inside 2026: 52 runs.
	mustExec(`INSERT INTO agent_usage_buckets (
		tenant_id, bucket_day, agent_actor_id, room_id, workload_kind,
		provider, model, input_tokens, output_tokens, local_tokens, cloud_tokens, run_count
	) VALUES ($1, '2026-01-01'::date, $2, $3, 'chat', 'omlx', 'omlx/qwen3-32b', 20000, 10000, 30000, 0, 52)`,
		tenantA, agentAliceAM, roomShared)
	// Secondary local model with run_count=0 and tokens>0 (must preserve count=0, NEVER fabricate 1).
	mustExec(`INSERT INTO agent_usage_buckets (
		tenant_id, bucket_day, agent_actor_id, room_id, workload_kind,
		provider, model, input_tokens, output_tokens, local_tokens, cloud_tokens, run_count
	) VALUES ($1, '2026-12-31'::date, $2, $3, 'chat', 'omlx', 'omlx/embed-zero-run', 4000, 1000, 5000, 0, 0)`,
		tenantA, agentAliceAM, roomShared)
	// Boundary +/-1 day traps: 2025-12-31 and 2027-01-01 MUST NOT leak into 2026!
	mustExec(`INSERT INTO agent_usage_buckets (
		tenant_id, bucket_day, agent_actor_id, room_id, workload_kind,
		provider, model, input_tokens, output_tokens, local_tokens, cloud_tokens, run_count
	) VALUES
		($1, '2025-12-31'::date, $2, $3, 'chat', 'openai', 'boundary-prev-year', 5000, 5000, 0, 10000, 99),
		($1, '2027-01-01'::date, $2, $3, 'chat', 'openai', 'boundary-next-year', 5000, 5000, 0, 10000, 99)`,
		tenantA, agentShared, roomShared)
	// Bob private room usage trap: MUST NOT leak to Alice!
	mustExec(`INSERT INTO agent_usage_buckets (
		tenant_id, bucket_day, agent_actor_id, room_id, workload_kind,
		provider, model, input_tokens, output_tokens, local_tokens, cloud_tokens, run_count
	) VALUES ($1, '2026-06-15'::date, $2, $3, 'chat', 'openai', 'bob-private-model', 5000, 5000, 0, 10000, 77)`,
		tenantA, agentBobPrivate, roomBobPrivate)

	// 6. Seed enabled skill bindings (2 on Alice-visible agents, 1 on Bob's private agent).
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
	seedSkillBinding(skillAlice1, agentAliceAM)
	seedSkillBinding(skillAlice2, agentShared)
	seedSkillBinding(skillBobPriv, agentBobPrivate)

	// Execute Wrapped summary for Alice in America/New_York for 2026.
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	svc := New(pool, logger)
	svc.now = func() time.Time { return time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC) }

	sum, err := svc.GetSummary(ctx, QueryInput{
		TenantID:        tenantA,
		AccountID:       accAlice,
		HumanActorID:    actorAlice,
		Period:          PeriodYear,
		Year:            2026,
		HasExplicitYear: true,
		TimeZone:        "America/New_York",
	})
	if err != nil {
		t.Fatalf("GetSummary(Alice, 2026, America/New_York): %v", err)
	}

	// Verify available years from SQL GROUP BY (2025 + 2026).
	if len(sum.Meta.AvailableYears) != 2 || sum.Meta.AvailableYears[0] != 2025 || sum.Meta.AvailableYears[1] != 2026 {
		t.Fatalf("AvailableYears = %v, want [2025 2026]", sum.Meta.AvailableYears)
	}

	// Verify P1-3: strictly 4 conversation messages in roomShared; ONLY 1 authored by Alice (excludes Bob + notices + forbidden rooms).
	if sum.Rhythm.TotalMessages != 4 {
		t.Fatalf("TotalMessages = %d, want 4", sum.Rhythm.TotalMessages)
	}
	if sum.Rhythm.TotalUserMessages != 1 {
		t.Fatalf("TotalUserMessages = %d, want 1 (Alice only)", sum.Rhythm.TotalUserMessages)
	}

	// Verify P2-2: DST bucketing in America/New_York!
	// Winter 2026-01-15 03:30Z -> 22:30 EST (hour 22 = 1)
	// Summer 2026-07-15 03:30Z -> 23:30 EDT (hour 23 = 1, after-hours!)
	if sum.Rhythm.HourlyActivity[22] != 1 || sum.Rhythm.HourlyActivity[23] != 1 {
		t.Fatalf("DST hourly buckets [22]=%d [23]=%d, want 1 and 1", sum.Rhythm.HourlyActivity[22], sum.Rhythm.HourlyActivity[23])
	}

	// Verify AuthZ HighlightRoom: MUST be Shared Engineering, NEVER archived/deleted/removed-creator/Bob private/Bob btw/Tenant B!
	if sum.Crew.HighlightRoom == nil || sum.Crew.HighlightRoom.ID != roomShared || sum.Crew.HighlightRoom.Title != "Shared Engineering" || sum.Crew.HighlightRoom.MessageCount != 4 {
		t.Fatalf("HighlightRoom = %+v, want roomShared (4 messages)", sum.Crew.HighlightRoom)
	}

	// Verify P1-2: Automations exclude skipped_*, exclude Bob's private room, include legacy trigger without assuming succeeded.
	// Executed = 3 routine_runs (2 succeeded + 1 failed) + 1 legacy trigger = 4.
	// Terminal outcomes = 3 -> successRate = 2/3 = 0.667.
	if sum.LocalAutonomy.AutomationsExecuted != 4 || sum.LocalAutonomy.AutomationsSucceeded != 2 {
		t.Fatalf("automations executed/succeeded = %d/%d, want 4/2", sum.LocalAutonomy.AutomationsExecuted, sum.LocalAutonomy.AutomationsSucceeded)
	}
	if sum.LocalAutonomy.AutomationSuccessRate == nil || math.Abs(*sum.LocalAutonomy.AutomationSuccessRate-0.667) > 0.002 {
		t.Fatalf("AutomationSuccessRate = %v, want ~0.667", sum.LocalAutonomy.AutomationSuccessRate)
	}

	// Verify P1-1: exact UTC date range (no 2025-12-31 / 2027-01-01 bleed), ALL 25+ models summed before top-5 LIMIT, no runs=1 fabrication, no Bob private bleed!
	if sum.LocalAutonomy.LocalRuns != 52 || sum.LocalAutonomy.CloudRuns != 48 {
		t.Fatalf("local/cloud runs = %d/%d, want 52/48", sum.LocalAutonomy.LocalRuns, sum.LocalAutonomy.CloudRuns)
	}
	if math.Abs(sum.LocalAutonomy.LocalRatio-0.52) > 0.001 {
		t.Fatalf("LocalRatio = %f, want 0.52", sum.LocalAutonomy.LocalRatio)
	}
	if len(sum.LocalAutonomy.TopModels) != 5 {
		t.Fatalf("len(TopModels) = %d, want 5", len(sum.LocalAutonomy.TopModels))
	}

	// Verify P1-3: EnabledSkillsCount = 2 (Alice-visible agents only, excluding Bob's private agent) and EXCLUDED from TotalEvents!
	if sum.LocalAutonomy.EnabledSkillsCount != 2 {
		t.Fatalf("EnabledSkillsCount = %d, want 2", sum.LocalAutonomy.EnabledSkillsCount)
	}
	// TotalEvents = 4 messages + 0 agent runs + 4 automations + 0 historical knowledge = 8 (NOT 10!).
	if sum.Meta.TotalEvents != 8 {
		t.Fatalf("TotalEvents = %d, want 8 (must exclude EnabledSkillsCount)", sum.Meta.TotalEvents)
	}

	// Verify legacy-only year (2025): executed=1, succeeded=0, AutomationSuccessRate=nil!
	sum2025, err := svc.GetSummary(ctx, QueryInput{
		TenantID:        tenantA,
		AccountID:       accAlice,
		HumanActorID:    actorAlice,
		Period:          PeriodYear,
		Year:            2025,
		HasExplicitYear: true,
		TimeZone:        "America/New_York",
	})
	if err != nil {
		t.Fatalf("GetSummary(Alice, 2025): %v", err)
	}
	if sum2025.LocalAutonomy.AutomationsExecuted != 1 || sum2025.LocalAutonomy.AutomationsSucceeded != 0 || sum2025.LocalAutonomy.AutomationSuccessRate != nil {
		t.Fatalf("2025 legacy-only automations = executed:%d succeeded:%d rate:%v, want 1/0/nil",
			sum2025.LocalAutonomy.AutomationsExecuted, sum2025.LocalAutonomy.AutomationsSucceeded, sum2025.LocalAutonomy.AutomationSuccessRate)
	}

	// Verify P2-3: Real DB errors propagate cleanly (never swallowed as 0).
	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := svc.GetSummary(canceledCtx, QueryInput{
		TenantID:     tenantA,
		AccountID:    accAlice,
		HumanActorID: actorAlice,
	}); err == nil {
		t.Fatal("expected canceled context error to propagate from postgresReader, got nil")
	}

	// Also test optionalCount directly propagates non-undefined-table DB errors.
	reader := newPostgresReader(pool, logger)
	if _, err := reader.optionalCount(canceledCtx, `SELECT 1`); err == nil {
		t.Fatal("expected optionalCount to propagate canceled context error, got nil")
	}
	if _, err := reader.optionalCount(ctx, `SELECT * FROM syntax error !!!`); err == nil {
		t.Fatal("expected optionalCount to propagate SQL syntax error, got nil")
	}
	if count, err := reader.optionalCount(ctx, `SELECT COUNT(*)::int FROM public.nonexistent_wrapped_optional_table_xyz`); err != nil || count != 0 {
		t.Fatalf("expected undefined table to return (0, nil), got (%d, %v)", count, err)
	}
}
