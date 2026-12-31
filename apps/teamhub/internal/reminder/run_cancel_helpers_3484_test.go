package reminder

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func setupIsolatedReminderCancelPool(t *testing.T) *pgxpool.Pool {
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
	dbName := "reminder_cancel_it_" + hex.EncodeToString(randBuf[:])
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
		t.Fatalf("migrate isolated reminder db: %v", err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated reminder db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestReminderCancelRevokesWithdrawnAttachmentBindings(t *testing.T) {
	pool := setupIsolatedReminderCancelPool(t)
	ctx := t.Context()

	const (
		tenantID   = "ten_rem_cancel_3484"
		accAlice   = "acc_rem_alice"
		actorAlice = "act_rem_alice"
		actorAgA   = "act_rem_aga"
		actorAgB   = "act_rem_agb"
		mgmtAgA    = "mgmt_rem_aga"
		mgmtAgB    = "mgmt_rem_agb"
		roomID     = "rm_rem_cancel_3484"
		ctxAgA     = "ctx_rem_aga"
		ctxAgB     = "ctx_rem_agb"
	)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES($1,'alice@rem.test','h')`, accAlice)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$3,'human','Alice',$2,NULL),
		($4,$3,'agent','Agent A',NULL,'rem_ag_a'),
		($5,$3,'agent','Agent B',NULL,'rem_ag_b')`,
		actorAlice, accAlice, tenantID, actorAgA, actorAgB)
	mustExec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id) VALUES
		($1,$2,$3,'active','inst','m',$4,'comp_rem','codex','grant_rem'),
		($5,$2,$6,'active','inst','m',$4,'comp_rem','codex','grant_rem')`,
		actorAgA, tenantID, mgmtAgA, actorAlice, actorAgB, mgmtAgB)
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'Reminder Cancel Room',$3)`,
		roomID, tenantID, actorAlice)
	mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id,membership_epoch_id) VALUES
		($1,$2,$3,'owner',$3,'ep_a'),
		($1,$2,$4,'member',$3,'ep_aga'),
		($1,$2,$5,'member',$3,'ep_agb')`,
		roomID, tenantID, actorAlice, actorAgA, actorAgB)
	mustExec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,membership_epoch_id,room_kind) VALUES
		($1,$2,$3,$4,'meta','active',$5,'ep_aga','collaboration'),
		($6,$2,$7,$8,'meta','active',$5,'ep_agb','collaboration')`,
		ctxAgA, tenantID, actorAgA, mgmtAgA, roomID, ctxAgB, actorAgB, mgmtAgB)

	tBase := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	seedDocMsgInput := func(suffix, role string, standalone bool, seq int64, runID string, addSecondContext bool) (docID, bindingID, msgID string) {
		t.Helper()
		docID = "doc_rem_" + suffix
		verID := "ver_rem_" + suffix
		bindingID = "bnd_rem_" + suffix
		msgID = "msg_rem_" + suffix
		docTime := tBase.Add(time.Duration(seq) * time.Minute)
		msgTime := docTime.Add(30 * time.Second)
		if !standalone {
			docTime = msgTime
		}
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status,created_at,updated_at)
			VALUES($1,$2,$3,'plain_text',$4,'human',$4,'human','active',$5,$5)`,
			docID, tenantID, suffix+".txt", actorAlice, docTime)
		mustExec(`INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id,created_at)
			VALUES($1,$2,$3,1,$4,'plain_text','text/plain',32,$5,$6,'ordinary_upload',$7,$8)`,
			verID, tenantID, docID, suffix+".txt", strings.Repeat("a", 64), "obj_"+suffix, actorAlice, docTime)
		mustExec(`UPDATE documents SET current_version_id=$2 WHERE id=$1 AND tenant_id=$3`, docID, verID, tenantID)
		mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role,created_at,updated_at)
			VALUES($1,$2,$3,'room',$4,'active',$5,$6,$6)`,
			bindingID, tenantID, docID, roomID, role, docTime)
		if standalone {
			mustExec(`INSERT INTO document_events(id,tenant_id,document_id,sequence,event_type,actor_id,resource_kind,resource_id,projection_version,occurred_at)
				VALUES($1,$2,$3,1,'document.created',$4,'document_version',$5,1,$6)`,
				"de_rem_"+suffix, tenantID, docID, actorAlice, verID, docTime)
		} else {
			mustExec(`INSERT INTO document_events(id,tenant_id,document_id,sequence,event_type,actor_id,resource_kind,resource_id,projection_version,occurred_at)
				VALUES($1,$2,$3,1,'document.binding_updated',$4,'binding_context',$5,1,$6)`,
				"de_rem_"+suffix, tenantID, docID, actorAlice, "room_message_attachment:"+roomID+"|"+suffix, docTime)
		}
		segs, _ := json.Marshal([]map[string]any{
			{"type": "text", "content": "routine trigger " + suffix},
			{"type": "document", "document_id": docID, "presentation": "card"},
		})
		atts, _ := json.Marshal([]map[string]any{{
			"id": "att_" + suffix, "document_id": docID, "document_version_id": verID,
			"filename": suffix + ".txt", "media_type": "text/plain", "size_bytes": 32, "sha256": strings.Repeat("a", 64),
		}})
		mustExec(`UPDATE rooms SET next_room_seq=GREATEST(next_room_seq,$2) WHERE id=$1`, roomID, seq)
		mustExec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,attachments,message_kind,created_at)
			VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,'conversation',$8)`,
			msgID, tenantID, roomID, actorAlice, "routine "+suffix, segs, atts, msgTime)
		mustExec(`INSERT INTO room_events(event_id,tenant_id,room_id,room_seq,event_type,actor_id,resource_id,payload,occurred_at)
			VALUES($1,$2,$3,$4,'message.created',$5,$6,'{"kind":"message.created"}'::jsonb,$7)`,
			"re_rem_"+suffix, tenantID, roomID, seq, actorAlice, msgID, msgTime)
		mustExec(`UPDATE messages SET room_seq=$2 WHERE id=$1`, msgID, seq)

		payload := []byte(`{"acceptedNotification":{"messages":[{"id":"` + msgID + `"}]}}`)
		sum := sha256.Sum256(payload)
		var runArg any
		if runID != "" {
			mustExec(`INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id) VALUES($1,$2,'queued',$3)`,
				runID, ctxAgA, roomID)
			runArg = runID
		}
		mustExec(`INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,status,selection_result,local_run_id)
			VALUES($1,$2,$3::jsonb,$4,'inbox',$5,$6,'handled','{"selected":"trusted_inbox_notification"}'::jsonb,$7)`,
			ctxAgA, "in_"+suffix+"_a", payload, sum[:], msgID, "room:"+roomID, runArg)
		if runID != "" {
			mustExec(`INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal) VALUES($1,$2,$3,'initial',0)`,
				runID, ctxAgA, "in_"+suffix+"_a")
		}
		if addSecondContext {
			mustExec(`INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,status,selection_result)
				VALUES($1,$2,$3::jsonb,$4,'inbox',$5,$6,'handled','{"selected":"trusted_inbox_notification"}'::jsonb)`,
				ctxAgB, "in_"+suffix+"_b", payload, sum[:], msgID, "room:"+roomID)
		}
		return docID, bindingID, msgID
	}

	// 1. Pre-local-run routine withdrawal revokes message-only room binding and bumps permission_count.
	docPre, bndPre, msgPre := seedDocMsgInput("pre", "manager", false, 1, "", false)
	// 2. Queued local-run cancellation with explicit messageIDs revokes message-only room binding.
	docRun, bndRun, msgRun := seedDocMsgInput("run", "manager", false, 2, "run_rem_2", false)
	// 3. Queued local-run cancellation with empty messageIDs revokes inbox message attachment binding.
	docBare, bndBare, _ := seedDocMsgInput("bare", "manager", false, 3, "run_rem_3", false)
	// 4. Benign control: partial cancellation (second context still holds non-canceled input) keeps binding active.
	_, bndPartial, msgPartial := seedDocMsgInput("partial", "manager", false, 4, "", true)
	// 5. Benign control: standalone room doc referenced by canceled routine message keeps binding active.
	_, bndStand, msgStand := seedDocMsgInput("stand", "editor", true, 5, "", false)

	lockedOnlyA := []store.LockAgentExecutionContextsForUpdateRow{{
		ContextKey: ctxAgA, TenantID: tenantID, AgentActorID: actorAgA, AgentManagementID: mgmtAgA, RoomID: roomID,
	}}

	runInTx := func(t *testing.T, fn func(q *store.Queries) error) {
		t.Helper()
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin tx: %v", err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if err := fn(store.New(tx)); err != nil {
			t.Fatalf("tx op: %v", err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatalf("commit tx: %v", err)
		}
	}

	runInTx(t, func(q *store.Queries) error {
		return withdrawPreLocalRunRoutineMessagesTx(ctx, q, tenantID, []string{msgPre, msgPartial, msgStand}, lockedOnlyA)
	})
	runInTx(t, func(q *store.Queries) error {
		return cancelQueuedLocalRunForRoutineTx(ctx, q, tenantID, []string{msgRun}, lockedOnlyA, store.GetRoutineRunActiveLocalRunRow{
			RunID: "run_rem_2", ContextKey: ctxAgA, Status: "queued", ContextRoomID: roomID,
		})
	})
	runInTx(t, func(q *store.Queries) error {
		return cancelQueuedLocalRunForRoutineTx(ctx, q, tenantID, nil, lockedOnlyA, store.GetRoutineRunActiveLocalRunRow{
			RunID: "run_rem_3", ContextKey: ctxAgA, Status: "queued", ContextRoomID: roomID,
		})
	})

	assertBinding := func(name, bindingID, docID, wantStatus string, wantEpoch, wantPerm int64) {
		t.Helper()
		var status string
		var epoch, permCount int64
		if err := pool.QueryRow(ctx, `SELECT b.status, b.access_epoch, pc.permission_count
			FROM document_context_bindings b
			JOIN document_permission_counts pc ON pc.document_id = b.document_id
			WHERE b.id = $1`, bindingID).Scan(&status, &epoch, &permCount); err != nil {
			t.Fatalf("%s query binding %s: %v", name, bindingID, err)
		}
		if status != wantStatus || epoch != wantEpoch || permCount != wantPerm {
			t.Fatalf("%s (%s/%s): got status=%q epoch=%d perm=%d, want status=%q epoch=%d perm=%d",
				name, bindingID, docID, status, epoch, permCount, wantStatus, wantEpoch, wantPerm)
		}
	}

	assertBinding("pre_local_run", bndPre, docPre, "suspended", 2, 1)
	assertBinding("queued_local_run", bndRun, docRun, "suspended", 2, 1)
	assertBinding("bare_local_run", bndBare, docBare, "suspended", 2, 1)
	assertBinding("partial_cancel_benign", bndPartial, "doc_rem_partial", "active", 1, 0)
	assertBinding("standalone_doc_benign", bndStand, "doc_rem_stand", "active", 1, 0)
}
