package collaboration

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func setupIsolatedReplyTelemetryPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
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
	dbName := "reply_telemetry_it_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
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

func TestReplyTelemetryPostgreSQLHydrationAndInvariants(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	pool := setupIsolatedReplyTelemetryPool(t)

	objects, err := artifactstore.NewLocalStore(t.TempDir(), 4<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	docs := document.NewWithObjectStore(pool, objects)
	cards := typedcard.New(pool)
	svc := New(pool, objects, docs, cards, make([]byte, 32), slog.Default())

	suffix := fmt.Sprintf("rt_%d", time.Now().UnixNano())
	tenantID := "ten_" + suffix
	accountID := "acc_" + suffix
	humanActorID := "act_h_" + suffix
	agentActorID := "act_a_" + suffix
	agentMgmtID := "agm_" + suffix
	parentRoomID := "room_parent_" + suffix
	threadRoomID := "room_thread_" + suffix
	threadRootID := "msg_root_" + suffix
	ctxKey := "ctx_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES($1,$2,'x')`, accountID, accountID+"@example.com")
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$3,'human','Owner',$4,NULL),
		($2,$3,'agent','Linger',NULL,'@linger-'||$2)`,
		humanActorID, agentActorID, tenantID, accountID)
	mustExec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
		created_by_actor_id,agent_type,computer_id,local_runtime_type,workspace_grant_id
	) VALUES($1,$2,$3,'active','Test instructions.','localmodels-lib-qwen/Qwen3-14B',$4,'general','comp_1','pi','grant_1')`,
		agentActorID, tenantID, agentMgmtID, humanActorID)
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'Parent',$3)`,
		parentRoomID, tenantID, humanActorID)
	mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),
		($1,$2,$4,'member',$3)`,
		parentRoomID, tenantID, humanActorID, agentActorID)
	mustExec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind)
		VALUES($1,$2,$3,$4,'Thread root','[{"type":"text","content":"Thread root"}]'::jsonb,'conversation')`,
		threadRootID, tenantID, parentRoomID, humanActorID)
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,parent_room_id,root_message_id)
		VALUES($1,$2,'Thread',$3,$4,$5)`,
		threadRoomID, tenantID, humanActorID, parentRoomID, threadRootID)
	var membershipEpochID string
	if err := pool.QueryRow(ctx, `SELECT membership_epoch_id FROM active_room_members WHERE room_id=$1 AND actor_id=$2`, parentRoomID, agentActorID).Scan(&membershipEpochID); err != nil {
		t.Fatalf("read membership_epoch_id: %v", err)
	}
	mustExec(`INSERT INTO agent_execution_contexts(
		context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,membership_epoch_id
	) VALUES($1,$2,$3,$4,'meta','active',$5,$6)`,
		ctxKey, tenantID, agentActorID, agentMgmtID, parentRoomID, membershipEpochID)

	baseTime := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)

	// Run 1: sends an interim `continues=true` message in parent Room, a non-continuing
	// reply in parent Room, and then a later non-continuing final reply in Thread Room.
	// Only the Thread Room reply may receive Run 1's telemetry (no cross-room duplication),
	// and the interim message must preserve `continues: true` on reload without telemetry.
	run1 := "run_cross_room_" + suffix
	mustExec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id)
		VALUES($1,$2,'succeeded','{"outcome":"completed"}'::jsonb,$3,$4,$3,$4,$5)`,
		run1, ctxKey, baseTime, baseTime.Add(3200*time.Millisecond), parentRoomID)
	mustExec(`INSERT INTO agent_runtime_status_events(local_run_id,event_ordinal,command_id,event_type,payload,segment_id)
		VALUES($1,1,'cmd-usage-1','usage.updated',$2::jsonb,'seg-1')`,
		run1, `{
			"type":"usage.updated",
			"model":"localmodels-lib-qwen/Qwen3-14B",
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"first_item_at_unix_ms":1400,
			"responded_at_unix_ms":4200,
			"last_usage":{"input":180,"cache_read":820,"cache_write":0,"output":242},
			"cumulative_usage":{"input":180,"cache_read":820,"cache_write":0,"output":242},
			"request_count":1,
			"tool_count":0,
			"tool_error_count":0,
			"tool_total_ms":0,
			"kv_hit_ratio":0.82,
			"cumulative_kv_hit_ratio":0.82,
			"engine":"llama.cpp",
			"is_local":true,
			"decode_ms":2800,
			"tokens_per_second":86.4,
			"final":true
		}`)

	msgInterim := "msg_interim_" + suffix
	msgParentReply := "msg_parent_reply_" + suffix
	msgThreadFinal := "msg_thread_final_" + suffix
	mustExec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,local_run_id,continues,created_at) VALUES
		($1,$4,$5,$7,'Working...','[{"type":"text","content":"Working..."}]'::jsonb,'conversation',$8,true,$9),
		($2,$4,$5,$7,'Parent summary','[{"type":"text","content":"Parent summary"}]'::jsonb,'conversation',$8,false,$10),
		($3,$4,$6,$7,'Thread final answer','[{"type":"text","content":"Thread final answer"}]'::jsonb,'conversation',$8,false,$11)`,
		msgInterim, msgParentReply, msgThreadFinal, tenantID, parentRoomID, threadRoomID, agentActorID, run1,
		baseTime.Add(500*time.Millisecond), baseTime.Add(1500*time.Millisecond), baseTime.Add(3000*time.Millisecond))

	// Run 2: legacy run with no usage.updated event (fallback to agent_local_runs.usage).
	run2 := "run_legacy_" + suffix
	mustExec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id,usage)
		VALUES($1,$2,'succeeded','{"outcome":"completed"}'::jsonb,$3,$4,$3,$4,$5,$6::jsonb)`,
		run2, ctxKey, baseTime.Add(10*time.Second), baseTime.Add(14500*time.Millisecond), parentRoomID,
		`{"op-1":[{"provider":"omlx","model":"localmodels-lib-omlx-qwen/Qwen3-8B","input":300,"cache_read":700,"cache_write":0,"output":150}]}`)
	msgLegacy := "msg_legacy_" + suffix
	mustExec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,local_run_id,continues,created_at)
		VALUES($1,$2,$3,$4,'Legacy reply','[{"type":"text","content":"Legacy reply"}]'::jsonb,'conversation',$5,false,$6)`,
		msgLegacy, tenantID, parentRoomID, agentActorID, run2, baseTime.Add(14*time.Second))

	// Run 3: no-usage.updated ACP fallback with pure context_used occupancy (8192) must omit tokens.
	run3 := "run_acp_occ_only_" + suffix
	mustExec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id,usage)
		VALUES($1,$2,'succeeded','{"outcome":"completed"}'::jsonb,$3,$4,$3,$4,$5,$6::jsonb)`,
		run3, ctxKey, baseTime.Add(20*time.Second), baseTime.Add(22*time.Second), parentRoomID,
		`{"op-1":[{"provider":"gemini","model":"gemini-2.5-pro","input":8192,"cache_read":0,"cache_write":0,"output":0,"last":{"input":8192,"cache_read":0,"cache_write":0,"output":0}}]}`)
	msgACPOcc := "msg_acp_occ_" + suffix
	mustExec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,local_run_id,continues,created_at)
		VALUES($1,$2,$3,$4,'ACP occupancy reply','[{"type":"text","content":"ACP occupancy reply"}]'::jsonb,'conversation',$5,false,$6)`,
		msgACPOcc, tenantID, parentRoomID, agentActorID, run3, baseTime.Add(21*time.Second))

	// Run 4: no-usage.updated cross-op ACP fallback (op-1 occupancy 8192 + op-2 real 100/50) must yield 150, never 8342.
	run4 := "run_acp_mixed_ops_" + suffix
	mustExec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id,usage)
		VALUES($1,$2,'succeeded','{"outcome":"completed"}'::jsonb,$3,$4,$3,$4,$5,$6::jsonb)`,
		run4, ctxKey, baseTime.Add(30*time.Second), baseTime.Add(33*time.Second), parentRoomID,
		`{"op-1":[{"provider":"gemini","model":"gemini-2.5-pro","input":8192,"cache_read":0,"cache_write":0,"output":0,"last":{"input":8192,"cache_read":0,"cache_write":0,"output":0}}],"op-2":[{"provider":"gemini","model":"gemini-2.5-pro","input":100,"cache_read":0,"cache_write":0,"output":50,"last":{"input":100,"cache_read":0,"cache_write":0,"output":50}}]}`)
	msgACPMixed := "msg_acp_mixed_" + suffix
	mustExec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,local_run_id,continues,created_at)
		VALUES($1,$2,$3,$4,'ACP mixed ops reply','[{"type":"text","content":"ACP mixed ops reply"}]'::jsonb,'conversation',$5,false,$6)`,
		msgACPMixed, tenantID, parentRoomID, agentActorID, run4, baseTime.Add(32*time.Second))

	// Mutate live agent_registrations AFTER both runs completed: historical messages
	// must NOT be re-labeled with the new registration model or runtime type.
	mustExec(`UPDATE agent_registrations SET runtime_model='claude-opus-4-6', local_runtime_type='claude' WHERE actor_id=$1`, agentActorID)

	parentPage, err := svc.ListMessages(ctx, accountID, parentRoomID, Page{Limit: 20}, nil)
	if err != nil {
		t.Fatalf("ListMessages(parent): %v", err)
	}
	byID := make(map[string]httpapi.Message, len(parentPage.Items))
	for _, m := range parentPage.Items {
		byID[m.Id] = m
	}

	interimLoaded, ok := byID[msgInterim]
	if !ok {
		t.Fatalf("missing interim message %s", msgInterim)
	}
	if interimLoaded.Continues == nil || !*interimLoaded.Continues {
		t.Fatalf("ListMessages lost continues=true on %s: %+v", msgInterim, interimLoaded.Continues)
	}
	if interimLoaded.ReplyTelemetry != nil {
		t.Fatalf("interim continues=true message unexpectedly received telemetry: %+v", interimLoaded.ReplyTelemetry)
	}
	if got := byID[msgParentReply].ReplyTelemetry; got != nil {
		t.Fatalf("parent reply must not duplicate telemetry when Thread holds Run 1's later final reply, got %+v", got)
	}
	legacyLoaded := byID[msgLegacy].ReplyTelemetry
	if legacyLoaded == nil || legacyLoaded.TotalTokens == nil || *legacyLoaded.TotalTokens != 1150 {
		t.Fatalf("legacy fallback telemetry = %+v, want total_tokens=1150", legacyLoaded)
	}
	if legacyLoaded.Model == nil || *legacyLoaded.Model != "localmodels-lib-omlx-qwen/Qwen3-8B" || legacyLoaded.IsLocal == nil || !*legacyLoaded.IsLocal {
		t.Fatalf("legacy telemetry mutated by later agent_registrations update: %+v", legacyLoaded)
	}
	acpOccLoaded := byID[msgACPOcc].ReplyTelemetry
	if acpOccLoaded == nil || acpOccLoaded.TotalTokens != nil || acpOccLoaded.InputTokens != nil {
		t.Fatalf("PostgreSQL ACP occupancy fallback leaked 8192: %+v", acpOccLoaded)
	}
	acpMixedLoaded := byID[msgACPMixed].ReplyTelemetry
	if acpMixedLoaded == nil || acpMixedLoaded.TotalTokens == nil || *acpMixedLoaded.TotalTokens != 150 {
		t.Fatalf("PostgreSQL cross-op ACP fallback = %+v, want total_tokens=150 (never 8342)", acpMixedLoaded)
	}

	// GetMessage must also preserve continues=true on reload.
	gotInterim, err := svc.GetMessage(ctx, accountID, parentRoomID, msgInterim)
	if err != nil {
		t.Fatalf("GetMessage(interim): %v", err)
	}
	if gotInterim.Continues == nil || !*gotInterim.Continues {
		t.Fatalf("GetMessage lost continues=true: %+v", gotInterim.Continues)
	}

	// Thread Room carries the sole final telemetry for Run 1, keeping Qwen3-14B (not mutated to claude-opus-4-6).
	threadPage, err := svc.ListMessages(ctx, accountID, threadRoomID, Page{Limit: 20}, nil)
	if err != nil {
		t.Fatalf("ListMessages(thread): %v", err)
	}
	if len(threadPage.Items) != 1 || threadPage.Items[0].Id != msgThreadFinal {
		t.Fatalf("unexpected thread items: %+v", threadPage.Items)
	}
	threadTel := threadPage.Items[0].ReplyTelemetry
	if threadTel == nil {
		t.Fatal("expected Thread final message to receive Run 1 telemetry")
	}
	if threadTel.Model == nil || *threadTel.Model != "localmodels-lib-qwen/Qwen3-14B" {
		t.Fatalf("thread model = %v, want localmodels-lib-qwen/Qwen3-14B (must not mutate to updated registration)", threadTel.Model)
	}
	if threadTel.IsLocal == nil || !*threadTel.IsLocal {
		t.Fatalf("thread is_local = %v, want true", threadTel.IsLocal)
	}
	if threadTel.TotalTokens == nil || *threadTel.TotalTokens != 1242 || threadTel.TokensPerSecond == nil || *threadTel.TokensPerSecond != 86.4 {
		t.Fatalf("thread telemetry mismatch: %+v", threadTel)
	}
}
