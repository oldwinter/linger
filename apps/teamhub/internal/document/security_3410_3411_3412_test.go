package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func putSecTestObject(t *testing.T, ctx context.Context, objects *artifactstore.LocalStore, body string) artifactstore.Object {
	t.Helper()
	obj, err := objects.Put(ctx, strings.NewReader(body))
	if err != nil {
		t.Fatalf("objects.Put: %v", err)
	}
	return obj
}

func seedSecFileDocument(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	objects *artifactstore.LocalStore,
	tenantID, docID, verID, ownerActorID, title, searchBody string,
	createdAt time.Time,
) (artifactstore.Object, string) {
	t.Helper()
	obj := putSecTestObject(t, ctx, objects, searchBody)
	shaHex := hex.EncodeToString(obj.SHA256[:])
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{
			`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status,created_at,updated_at)
			 VALUES($1,$2,$3,'plain_text',$4,'human',$4,'human','active',$5,$5)`,
			[]any{docID, tenantID, title, ownerActorID, createdAt},
		},
		{
			`INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id,created_at)
			 VALUES($1,$2,$3,1,$4,'plain_text','text/plain',$5,$6,$7,'ordinary_upload',$8,$9)`,
			[]any{verID, tenantID, docID, title, obj.Size, shaHex, obj.Key, ownerActorID, createdAt},
		},
		{
			`UPDATE documents SET current_version_id=$2 WHERE id=$1 AND tenant_id=$3`,
			[]any{docID, verID, tenantID},
		},
		{
			`INSERT INTO document_texts(document_id,tenant_id,status,markdown,markdown_sha256,search_text,longest_line_bytes,source_kind,source_id)
			 VALUES($1,$2,'ready',$3,$4,$3,64,'file_version',$5)`,
			[]any{docID, tenantID, searchBody, shaHex, verID},
		},
	} {
		if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seedSecFileDocument %s: %v", docID, err)
		}
	}
	return obj, shaHex
}

func seedSecRoomAttachmentMessage(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	tenantID, roomID, msgID, authorActorID, body, docID, verID, filename, shaHex string,
	sizeBytes int64,
	roomSeq int64,
	createdAt time.Time,
) {
	t.Helper()
	segmentsJSON, err := json.Marshal([]map[string]any{
		{"type": "text", "content": body},
		{"type": "file", "content": filename, "document_id": docID, "document_version_id": verID},
	})
	if err != nil {
		t.Fatalf("marshal segments: %v", err)
	}
	attachmentsJSON, err := json.Marshal([]map[string]any{{
		"id":                  "att_" + msgID,
		"document_id":         docID,
		"document_version_id": verID,
		"filename":            filename,
		"media_type":          "text/plain",
		"size_bytes":          sizeBytes,
		"sha256":              shaHex,
	}})
	if err != nil {
		t.Fatalf("marshal attachments: %v", err)
	}
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`UPDATE rooms SET next_room_seq=GREATEST(next_room_seq,$2) WHERE id=$1`, []any{roomID, roomSeq}},
		{
			`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,attachments,message_kind,created_at)
			 VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,'conversation',$8)`,
			[]any{msgID, tenantID, roomID, authorActorID, body, segmentsJSON, attachmentsJSON, createdAt},
		},
		{
			`INSERT INTO room_events(event_id,tenant_id,room_id,room_seq,event_type,actor_id,resource_id,payload,occurred_at)
			 VALUES($1,$2,$3,$4,'message.created',$5,$6,jsonb_build_object('kind','message.created','message',jsonb_build_object('id',$6::text,'raw_message',$7::text)),$8)`,
			[]any{"evt_" + msgID, tenantID, roomID, roomSeq, authorActorID, msgID, body, createdAt},
		},
		{`UPDATE messages SET room_seq=$2 WHERE id=$1`, []any{msgID, roomSeq}},
	} {
		if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seedSecRoomAttachmentMessage %s: %v", msgID, err)
		}
	}
}

func seedSecQueuedInboxInput(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	contextKey, inputID, roomID, msgID, runID string,
) {
	t.Helper()
	payload := []byte(`{"acceptedNotification":{"messages":[{"id":"` + msgID + `"}]}}`)
	sum := sha256.Sum256(payload)
	var runIDArg any
	if runID != "" {
		if _, err := pool.Exec(ctx, `
			INSERT INTO agent_local_runs(run_id,context_key,status,status_room_id)
			VALUES($1,$2,'queued',$3)
			ON CONFLICT (run_id) DO NOTHING`, runID, contextKey, roomID); err != nil {
			t.Fatalf("seed agent_local_runs %s: %v", runID, err)
		}
		runIDArg = runID
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO agent_runtime_inputs(
			context_key,input_id,payload,payload_hash,source_kind,source_message_id,source_inbox_id,status,selection_result,local_run_id
		) VALUES($1,$2,$3::jsonb,$4,'inbox',$5,$6,'handled','{"selected":"trusted_inbox_notification"}'::jsonb,$7)`,
		contextKey, inputID, payload, sum[:], msgID, "room:"+roomID, runIDArg); err != nil {
		t.Fatalf("seed agent_runtime_inputs %s: %v", inputID, err)
	}
	if runID != "" {
		if _, err := pool.Exec(ctx, `
			INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal)
			VALUES($1,$2,$3,'initial',0)`, runID, contextKey, inputID); err != nil {
			t.Fatalf("seed agent_local_run_inputs %s: %v", inputID, err)
		}
	}
}

func TestSecurity3410WithdrawnQueuedAttachmentRevocationPostgres(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	ctx := t.Context()
	objects, err := artifactstore.NewLocalStore(t.TempDir(), 32<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	svc := NewWithObjectStore(pool, objects)
	rtSvc := agentruntimestate.New(pool)
	q := store.New(pool)

	const (
		tenantID   = "ten_sec3410"
		accAlice   = "acc_sec3410_alice"
		accBob     = "acc_sec3410_bob"
		actorAlice = "act_sec3410_alice"
		actorBob   = "act_sec3410_bob"
		actorAgA   = "act_sec3410_ag_a"
		actorAgB   = "act_sec3410_ag_b"
		mgmtAgA    = "mgmt_sec3410_a"
		mgmtAgB    = "mgmt_sec3410_b"
		roomPub    = "rm_sec3410_pub"
		ctxAgA     = "ctx_sec3410_a"
		ctxAgB     = "ctx_sec3410_b"
	)
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,'alice3410@example.test','h'),($2,'bob3410@example.test','h')`, accAlice, accBob)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$3,'human','Alice 3410',$2,NULL),
		($4,$3,'human','Bob 3410',$5,NULL),
		($6,$3,'agent','Agent Alpha',NULL,'ag3410_a'),
		($7,$3,'agent','Agent Beta',NULL,'ag3410_b')`,
		actorAlice, accAlice, tenantID, actorBob, accBob, actorAgA, actorAgB)
	mustExec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id) VALUES
		($1,$3,$2,'active','inst','m',$4,'comp_3410','codex','grant_3410'),
		($5,$3,$6,'active','inst','m',$4,'comp_3410','codex','grant_3410')`,
		actorAgA, mgmtAgA, tenantID, actorAlice, actorAgB, mgmtAgB)
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'Shared Sec 3410 Room',$3)`,
		roomPub, tenantID, actorAlice)
	mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id,membership_epoch_id) VALUES
		($1,$2,$3,'owner',$3,'ep_3410_a'),
		($1,$2,$4,'member',$3,'ep_3410_b'),
		($1,$2,$5,'member',$3,'ep_3410_aga'),
		($1,$2,$6,'member',$3,'ep_3410_agb')`,
		roomPub, tenantID, actorAlice, actorBob, actorAgA, actorAgB)
	mustExec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,membership_epoch_id,room_kind) VALUES
		($1,$2,$3,$4,'meta','active',$5,'ep_3410_aga','collaboration'),
		($6,$2,$7,$8,'meta','active',$5,'ep_3410_agb','collaboration')`,
		ctxAgA, tenantID, actorAgA, mgmtAgA, roomPub, ctxAgB, actorAgB, mgmtAgB)

	tBase := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)

	// 1. Withdrawn directly via MarkQueuedInboxInputCanceled (no write-time cleanup).
	objDirect, shaDirect := seedSecFileDocument(t, ctx, pool, objects, tenantID,
		"doc_3410_w_direct", "ver_3410_w_direct", actorAlice,
		"withdrawn-direct.txt", "SECRET_DIRECT_WITHDRAWN_3410_TOKEN", tBase.Add(time.Minute))
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role,created_at,updated_at)
		VALUES('bnd_3410_w_direct',$1,'doc_3410_w_direct','room',$2,'active','manager',$3,$3)`,
		tenantID, roomPub, tBase.Add(time.Minute))
	seedSecRoomAttachmentMessage(t, ctx, pool, tenantID, roomPub, "msg_3410_w_direct", actorAlice,
		"direct withdrawn", "doc_3410_w_direct", "ver_3410_w_direct", "withdrawn-direct.txt",
		shaDirect, objDirect.Size, 1, tBase.Add(time.Minute))
	seedSecQueuedInboxInput(t, ctx, pool, ctxAgA, "in_3410_w_direct", roomPub, "msg_3410_w_direct", "run_3410_w_direct")

	// 2. Withdrawn via CancelQueuedRoomMessage (write-time + read-time).
	objCancel, shaCancel := seedSecFileDocument(t, ctx, pool, objects, tenantID,
		"doc_3410_w_cancel", "ver_3410_w_cancel", actorAlice,
		"withdrawn-cancel.txt", "SECRET_CANCEL_WITHDRAWN_3410_TOKEN", tBase.Add(2*time.Minute))
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role,created_at,updated_at)
		VALUES('bnd_3410_w_cancel',$1,'doc_3410_w_cancel','room',$2,'active','manager',$3,$3)`,
		tenantID, roomPub, tBase.Add(2*time.Minute))
	seedSecRoomAttachmentMessage(t, ctx, pool, tenantID, roomPub, "msg_3410_w_cancel", actorAlice,
		"cancel withdrawn", "doc_3410_w_cancel", "ver_3410_w_cancel", "withdrawn-cancel.txt",
		shaCancel, objCancel.Size, 2, tBase.Add(2*time.Minute))
	seedSecQueuedInboxInput(t, ctx, pool, ctxAgA, "in_3410_w_cancel", roomPub, "msg_3410_w_cancel", "run_3410_w_cancel")

	// 3. Benign: normal non-withdrawn message attachment.
	objBenign, shaBenign := seedSecFileDocument(t, ctx, pool, objects, tenantID,
		"doc_3410_benign", "ver_3410_benign", actorAlice,
		"benign-visible.txt", "BENIGN_VISIBLE_3410_TOKEN", tBase.Add(3*time.Minute))
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role,created_at,updated_at)
		VALUES('bnd_3410_benign',$1,'doc_3410_benign','room',$2,'active','manager',$3,$3)`,
		tenantID, roomPub, tBase.Add(3*time.Minute))
	seedSecRoomAttachmentMessage(t, ctx, pool, tenantID, roomPub, "msg_3410_benign", actorAlice,
		"benign attachment", "doc_3410_benign", "ver_3410_benign", "benign-visible.txt",
		shaBenign, objBenign.Size, 3, tBase.Add(3*time.Minute))

	// 4. Benign: doc attached in BOTH a visible message and a withdrawn queued message.
	objDual, shaDual := seedSecFileDocument(t, ctx, pool, objects, tenantID,
		"doc_3410_dual", "ver_3410_dual", actorAlice,
		"dual-shared.txt", "DUAL_SHARED_3410_TOKEN", tBase.Add(4*time.Minute))
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role,created_at,updated_at)
		VALUES('bnd_3410_dual',$1,'doc_3410_dual','room',$2,'active','manager',$3,$3)`,
		tenantID, roomPub, tBase.Add(4*time.Minute))
	seedSecRoomAttachmentMessage(t, ctx, pool, tenantID, roomPub, "msg_3410_dual_vis", actorAlice,
		"dual visible", "doc_3410_dual", "ver_3410_dual", "dual-shared.txt",
		shaDual, objDual.Size, 4, tBase.Add(4*time.Minute))
	seedSecRoomAttachmentMessage(t, ctx, pool, tenantID, roomPub, "msg_3410_dual_w", actorAlice,
		"dual withdrawn", "doc_3410_dual", "ver_3410_dual", "dual-shared.txt",
		shaDual, objDual.Size, 5, tBase.Add(5*time.Minute))
	seedSecQueuedInboxInput(t, ctx, pool, ctxAgA, "in_3410_dual_w", roomPub, "msg_3410_dual_w", "run_3410_dual_w")

	// 5. Benign: pre-existing standalone room doc also referenced by a withdrawn message.
	objStand, shaStand := seedSecFileDocument(t, ctx, pool, objects, tenantID,
		"doc_3410_stand", "ver_3410_stand", actorAlice,
		"standalone-bound.txt", "STANDALONE_BOUND_3410_TOKEN", tBase)
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role,created_at,updated_at)
		VALUES('bnd_3410_stand',$1,'doc_3410_stand','room',$2,'active','editor',$3,$3)`,
		tenantID, roomPub, tBase)
	mustExec(`INSERT INTO document_events(id,tenant_id,document_id,sequence,event_type,actor_id,resource_kind,resource_id,projection_version,occurred_at)
		VALUES('evt_doc_stand_3410',$1,'doc_3410_stand',1,'document.created',$2,'document_version','ver_3410_stand',1,$3)`,
		tenantID, actorAlice, tBase)
	seedSecRoomAttachmentMessage(t, ctx, pool, tenantID, roomPub, "msg_3410_stand_w", actorAlice,
		"standalone ref withdrawn", "doc_3410_stand", "ver_3410_stand", "standalone-bound.txt",
		shaStand, objStand.Size, 6, tBase.Add(6*time.Minute))
	seedSecQueuedInboxInput(t, ctx, pool, ctxAgA, "in_3410_stand_w", roomPub, "msg_3410_stand_w", "run_3410_stand_w")

	// 6. Benign: active non-withdrawn queued message + partially canceled message.
	objActiveQ, shaActiveQ := seedSecFileDocument(t, ctx, pool, objects, tenantID,
		"doc_3410_active_q", "ver_3410_active_q", actorAlice,
		"active-queued.txt", "ACTIVE_QUEUED_3410_TOKEN", tBase.Add(7*time.Minute))
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role,created_at,updated_at)
		VALUES('bnd_3410_active_q',$1,'doc_3410_active_q','room',$2,'active','manager',$3,$3)`,
		tenantID, roomPub, tBase.Add(7*time.Minute))
	seedSecRoomAttachmentMessage(t, ctx, pool, tenantID, roomPub, "msg_3410_active_q", actorAlice,
		"active queued", "doc_3410_active_q", "ver_3410_active_q", "active-queued.txt",
		shaActiveQ, objActiveQ.Size, 7, tBase.Add(7*time.Minute))
	seedSecQueuedInboxInput(t, ctx, pool, ctxAgA, "in_3410_active_q", roomPub, "msg_3410_active_q", "run_3410_active_q")

	objPartial, shaPartial := seedSecFileDocument(t, ctx, pool, objects, tenantID,
		"doc_3410_partial", "ver_3410_partial", actorAlice,
		"partial-cancel.txt", "PARTIAL_CANCEL_3410_TOKEN", tBase.Add(8*time.Minute))
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role,created_at,updated_at)
		VALUES('bnd_3410_partial',$1,'doc_3410_partial','room',$2,'active','manager',$3,$3)`,
		tenantID, roomPub, tBase.Add(8*time.Minute))
	seedSecRoomAttachmentMessage(t, ctx, pool, tenantID, roomPub, "msg_3410_partial", actorAlice,
		"partial cancel", "doc_3410_partial", "ver_3410_partial", "partial-cancel.txt",
		shaPartial, objPartial.Size, 8, tBase.Add(8*time.Minute))
	seedSecQueuedInboxInput(t, ctx, pool, ctxAgA, "in_3410_partial_a", roomPub, "msg_3410_partial", "run_3410_partial_a")
	seedSecQueuedInboxInput(t, ctx, pool, ctxAgB, "in_3410_partial_b", roomPub, "msg_3410_partial", "run_3410_partial_b")

	// Execute withdrawals:
	// (a) Direct MarkQueuedInboxInputCanceled on msg_3410_w_direct (binding remains active in DB).
	if changed, err := q.MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
		ContextKey: ctxAgA, InputID: "in_3410_w_direct",
	}); err != nil || changed != 1 {
		t.Fatalf("MarkQueuedInboxInputCanceled(direct): changed=%d err=%v", changed, err)
	}
	// (b) Partial cancel on Beta only for msg_3410_partial.
	if changed, err := q.MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
		ContextKey: ctxAgB, InputID: "in_3410_partial_b",
	}); err != nil || changed != 1 {
		t.Fatalf("MarkQueuedInboxInputCanceled(partial): changed=%d err=%v", changed, err)
	}
	// (c) Official CancelQueuedRoomMessage on msg_3410_w_cancel, msg_3410_dual_w, and msg_3410_stand_w.
	for _, msgID := range []string{"msg_3410_w_cancel", "msg_3410_dual_w", "msg_3410_stand_w"} {
		res, err := rtSvc.CancelQueuedRoomMessage(ctx, tenantID, roomPub, msgID)
		if err != nil || res.Status != "canceled" {
			t.Fatalf("CancelQueuedRoomMessage(%s) = (%+v, %v), want canceled", msgID, res, err)
		}
	}

	// Verify write-time cleanup state in document_context_bindings.
	var cancelStatus, dualStatus, standStatus string
	var cancelEpoch int64
	if err := pool.QueryRow(ctx, `SELECT status, access_epoch FROM document_context_bindings WHERE id='bnd_3410_w_cancel'`).Scan(&cancelStatus, &cancelEpoch); err != nil {
		t.Fatalf("read bnd_3410_w_cancel: %v", err)
	}
	if cancelStatus != "suspended" || cancelEpoch != 2 {
		t.Fatalf("bnd_3410_w_cancel=(status=%q epoch=%d), want suspended/2", cancelStatus, cancelEpoch)
	}
	if err := pool.QueryRow(ctx, `SELECT status FROM document_context_bindings WHERE id='bnd_3410_dual'`).Scan(&dualStatus); err != nil || dualStatus != "active" {
		t.Fatalf("bnd_3410_dual status=%q err=%v, want active", dualStatus, err)
	}
	if err := pool.QueryRow(ctx, `SELECT status FROM document_context_bindings WHERE id='bnd_3410_stand'`).Scan(&standStatus); err != nil || standStatus != "active" {
		t.Fatalf("bnd_3410_stand status=%q err=%v, want active", standStatus, err)
	}

	// Bob MUST be denied on BOTH direct-canceled and CancelQueuedRoomMessage-withdrawn attachments.
	for _, tc := range []struct {
		docID, verID, token string
	}{
		{"doc_3410_w_direct", "ver_3410_w_direct", "SECRET_DIRECT_WITHDRAWN_3410_TOKEN"},
		{"doc_3410_w_cancel", "ver_3410_w_cancel", "SECRET_CANCEL_WITHDRAWN_3410_TOKEN"},
	} {
		if _, err := svc.GetVersionDownload(ctx, accBob, tc.verID); !errors.Is(err, ErrNotFound) {
			t.Fatalf("Bob GetVersionDownload(%s) err=%v want ErrNotFound", tc.verID, err)
		}
		if _, err := svc.GetLatestDownloadContent(ctx, LatestDownloadInput{AccountID: accBob, DocumentID: tc.docID}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("Bob GetLatestDownloadContent(%s) err=%v want ErrNotFound", tc.docID, err)
		}
		if _, err := q.ResolveHumanDocumentAccessV2Strict(ctx, store.ResolveHumanDocumentAccessV2StrictParams{
			AccountID: accBob, DocumentID: tc.docID,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob ResolveHumanDocumentAccessV2Strict(%s) err=%v want pgx.ErrNoRows", tc.docID, err)
		}
		page, err := svc.Search(ctx, SearchInput{AccountID: accBob, TenantID: tenantID, Query: tc.token, Limit: 20})
		if err != nil || len(page.Items) != 0 {
			t.Fatalf("Bob Search(%s) = (len=%d, err=%v), want 0 hits", tc.token, len(page.Items), err)
		}
	}

	// Bob's GetStorageSummary must count ONLY the 5 benign docs (never either withdrawn doc).
	bobSummary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{AccountID: accBob, TenantID: tenantID})
	if err != nil {
		t.Fatalf("Bob GetStorageSummary: %v", err)
	}
	if bobSummary.ActiveDocumentsCount != 5 {
		t.Fatalf("Bob ActiveDocumentsCount=%d want 5 (top=%+v)", bobSummary.ActiveDocumentsCount, bobSummary.TopLargeDocuments)
	}
	for _, top := range bobSummary.TopLargeDocuments {
		if top.ID == "doc_3410_w_direct" || top.ID == "doc_3410_w_cancel" {
			t.Fatalf("Bob GetStorageSummary leaked withdrawn doc %s", top.ID)
		}
	}

	// Benign parity: Bob can still download and search all 5 legitimate docs.
	for _, tc := range []struct {
		docID, verID, token string
	}{
		{"doc_3410_benign", "ver_3410_benign", "BENIGN_VISIBLE_3410_TOKEN"},
		{"doc_3410_dual", "ver_3410_dual", "DUAL_SHARED_3410_TOKEN"},
		{"doc_3410_stand", "ver_3410_stand", "STANDALONE_BOUND_3410_TOKEN"},
		{"doc_3410_active_q", "ver_3410_active_q", "ACTIVE_QUEUED_3410_TOKEN"},
		{"doc_3410_partial", "ver_3410_partial", "PARTIAL_CANCEL_3410_TOKEN"},
	} {
		if _, err := svc.GetVersionDownload(ctx, accBob, tc.verID); err != nil {
			t.Fatalf("Bob benign GetVersionDownload(%s): %v", tc.verID, err)
		}
		if _, err := svc.GetLatestDownloadContent(ctx, LatestDownloadInput{AccountID: accBob, DocumentID: tc.docID}); err != nil {
			t.Fatalf("Bob benign GetLatestDownloadContent(%s): %v", tc.docID, err)
		}
		page, err := svc.Search(ctx, SearchInput{AccountID: accBob, TenantID: tenantID, Query: tc.token, Limit: 20})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.docID {
			t.Fatalf("Bob benign Search(%s) = (len=%d, err=%v), want 1 hit", tc.token, len(page.Items), err)
		}
	}

	// Owner parity: Alice retains access to her own library documents.
	for _, tc := range []struct{ docID, verID, token string }{
		{"doc_3410_w_direct", "ver_3410_w_direct", "SECRET_DIRECT_WITHDRAWN_3410_TOKEN"},
		{"doc_3410_w_cancel", "ver_3410_w_cancel", "SECRET_CANCEL_WITHDRAWN_3410_TOKEN"},
	} {
		if _, err := svc.GetVersionDownload(ctx, accAlice, tc.verID); err != nil {
			t.Fatalf("Alice owner GetVersionDownload(%s): %v", tc.verID, err)
		}
		page, err := svc.Search(ctx, SearchInput{AccountID: accAlice, TenantID: tenantID, Query: tc.token, Limit: 20})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.docID {
			t.Fatalf("Alice owner Search(%s) = (len=%d, err=%v), want 1 hit", tc.token, len(page.Items), err)
		}
	}
}

func TestSecurity3411SuspendedEnterpriseAuthzAndReplayPostgres(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	ctx := t.Context()
	objects, err := artifactstore.NewLocalStore(t.TempDir(), 32<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	svc := NewWithObjectStore(pool, objects)
	credSvc := agentcredential.NewWithSigningKey(pool, []byte("sec-3411-signing-key-32-bytes!!!"))

	const (
		tenantEnt    = "ten_sec3411_ent"
		tenantSolo   = "ten_sec3411_solo"
		orgID        = "org_sec3411"
		accAlice     = "acc_sec3411_alice"
		accCarol     = "acc_sec3411_carol"
		accDave      = "acc_sec3411_dave"
		actorAlice   = "act_sec3411_alice"
		actorCarol   = "act_sec3411_carol"
		actorDave    = "act_sec3411_dave"
		actorAgAlice = "act_sec3411_ag_alice"
		actorAgComp  = "act_sec3411_ag_comp"
		actorAgCarol = "act_sec3411_ag_carol"
		actorAgDave  = "act_sec3411_ag_dave"
		mgmtAgAlice  = "mgmt_sec3411_alice"
		mgmtAgComp   = "mgmt_sec3411_comp"
		mgmtAgCarol  = "mgmt_sec3411_carol"
		mgmtAgDave   = "mgmt_sec3411_dave"
		compAlice    = "comp_sec3411_alice"
		memAlice     = "mem_sec3411_alice"
		memCarol     = "mem_sec3411_carol"
	)
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,'alice3411@ent.test','h'),($2,'carol3411@ent.test','h'),($3,'dave3411@solo.test','h')`,
		accAlice, accCarol, accDave)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$4,'human','Alice Ent',$2,NULL),
		($3,$4,'human','Carol Ent',$5,NULL),
		($6,$4,'agent','Alice Agent',NULL,'ag3411_a'),
		($7,$4,'agent','Comp Agent',NULL,'ag3411_comp'),
		($8,$4,'agent','Carol Agent',NULL,'ag3411_c'),
		($9,$10,'human','Dave Solo',$11,NULL),
		($12,$10,'agent','Dave Agent',NULL,'ag3411_d')`,
		actorAlice, accAlice, actorCarol, tenantEnt, accCarol,
		actorAgAlice, actorAgComp, actorAgCarol,
		actorDave, tenantSolo, accDave, actorAgDave)
	mustExec(`INSERT INTO enterprise_organizations(id,tenant_id,slug,display_name,status)
		VALUES($1,$2,'org-sec3411','Org 3411','active')`, orgID, tenantEnt)
	mustExec(`INSERT INTO enterprise_memberships(id,org_id,tenant_id,account_id,actor_id,role,status,seat_occupied) VALUES
		($1,$2,$3,$4,$5,'member','active',true),
		($6,$2,$3,$7,$8,'member','active',true)`,
		memAlice, orgID, tenantEnt, accAlice, actorAlice,
		memCarol, accCarol, actorCarol)
	mustExec(`INSERT INTO local_computers(computer_id,display_name,status,owner_tenant_id,owner_actor_id,last_seen_at)
		VALUES($1,'Alice Mac','online',$2,$3,now())`, compAlice, tenantEnt, actorAlice)
	mustExec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id) VALUES
		($1,$2,$3,'active','inst','m',$4,'comp_other','codex','g1'),
		($5,$2,$6,'active','inst','m',$7,$8,'codex','g2'),
		($9,$2,$10,'active','inst','m',$7,'comp_carol','codex','g3'),
		($11,$12,$13,'active','inst','m',$14,'comp_dave','codex','g4')`,
		actorAgAlice, tenantEnt, mgmtAgAlice, actorAlice,
		actorAgComp, mgmtAgComp, actorCarol, compAlice,
		actorAgCarol, mgmtAgCarol,
		actorAgDave, tenantSolo, mgmtAgDave, actorDave)

	now := time.Now().UTC().Truncate(time.Second)
	seedSecFileDocument(t, ctx, pool, objects, tenantEnt, "doc_3411_alice", "ver_3411_alice", actorAlice,
		"alice-secret.txt", "ENTERPRISE_ALICE_SECRET_3411", now)
	seedSecFileDocument(t, ctx, pool, objects, tenantEnt, "doc_3411_carol", "ver_3411_carol", actorCarol,
		"carol-active.txt", "ENTERPRISE_CAROL_ACTIVE_3411", now)
	seedSecFileDocument(t, ctx, pool, objects, tenantSolo, "doc_3411_dave", "ver_3411_dave", actorDave,
		"dave-solo.txt", "SOLO_DAVE_ACTIVE_3411", now)

	issuedAlice, err := credSvc.IssueManaged(ctx, mgmtAgAlice, "alice-3411")
	if err != nil {
		t.Fatalf("IssueManaged(alice): %v", err)
	}
	issuedComp, err := credSvc.IssueManaged(ctx, mgmtAgComp, "comp-3411")
	if err != nil {
		t.Fatalf("IssueManaged(comp): %v", err)
	}
	issuedCarol, err := credSvc.IssueManaged(ctx, mgmtAgCarol, "carol-3411")
	if err != nil {
		t.Fatalf("IssueManaged(carol): %v", err)
	}
	issuedDave, err := credSvc.IssueManaged(ctx, mgmtAgDave, "dave-3411")
	if err != nil {
		t.Fatalf("IssueManaged(dave): %v", err)
	}

	alicePrincipal, err := credSvc.Authenticate(ctx, issuedAlice.AccessToken)
	if err != nil {
		t.Fatalf("pre-suspend Authenticate(alice): %v", err)
	}
	compPrincipal, err := credSvc.Authenticate(ctx, issuedComp.AccessToken)
	if err != nil {
		t.Fatalf("pre-suspend Authenticate(comp): %v", err)
	}

	// Record valid idempotent Move + Restore operations for Alice, Carol, and Dave BEFORE suspension.
	moveInAlice := MoveAgentLibraryDocumentsToTrashInput{
		AccountID: accAlice, TenantID: tenantEnt, AgentActorID: actorAgAlice, OwnerActorID: actorAlice,
		DocumentIDs: []string{"doc_3411_alice"}, OperationID: "op_3411_move_alice",
	}
	if res, err := svc.MoveAgentLibraryDocumentsToTrash(ctx, moveInAlice); err != nil || len(res.Succeeded) != 1 {
		t.Fatalf("pre-suspend Move(alice) = (%+v, %v)", res, err)
	}
	restoreInAlice := RestoreAgentLibraryTrashInput{
		AccountID: accAlice, TenantID: tenantEnt, AgentActorID: actorAgAlice, OwnerActorID: actorAlice,
		DocumentID: "doc_3411_alice", OperationID: "op_3411_restore_alice",
	}
	if res, err := svc.RestoreAgentLibraryTrashDocument(ctx, restoreInAlice); err != nil || !res.Restored {
		t.Fatalf("pre-suspend Restore(alice) = (%+v, %v)", res, err)
	}
	moveInCarol := MoveAgentLibraryDocumentsToTrashInput{
		AccountID: accCarol, TenantID: tenantEnt, AgentActorID: actorAgCarol, OwnerActorID: actorCarol,
		DocumentIDs: []string{"doc_3411_carol"}, OperationID: "op_3411_move_carol",
	}
	if _, err := svc.MoveAgentLibraryDocumentsToTrash(ctx, moveInCarol); err != nil {
		t.Fatalf("Move(carol): %v", err)
	}
	restoreInCarol := RestoreAgentLibraryTrashInput{
		AccountID: accCarol, TenantID: tenantEnt, AgentActorID: actorAgCarol, OwnerActorID: actorCarol,
		DocumentID: "doc_3411_carol", OperationID: "op_3411_restore_carol",
	}
	if _, err := svc.RestoreAgentLibraryTrashDocument(ctx, restoreInCarol); err != nil {
		t.Fatalf("Restore(carol): %v", err)
	}
	moveInDave := MoveAgentLibraryDocumentsToTrashInput{
		AccountID: accDave, TenantID: tenantSolo, AgentActorID: actorAgDave, OwnerActorID: actorDave,
		DocumentIDs: []string{"doc_3411_dave"}, OperationID: "op_3411_move_dave",
	}
	if _, err := svc.MoveAgentLibraryDocumentsToTrash(ctx, moveInDave); err != nil {
		t.Fatalf("Move(dave): %v", err)
	}
	restoreInDave := RestoreAgentLibraryTrashInput{
		AccountID: accDave, TenantID: tenantSolo, AgentActorID: actorAgDave, OwnerActorID: actorDave,
		DocumentID: "doc_3411_dave", OperationID: "op_3411_restore_dave",
	}
	if _, err := svc.RestoreAgentLibraryTrashDocument(ctx, restoreInDave); err != nil {
		t.Fatalf("Restore(dave): %v", err)
	}

	assertAliceDenied := func(t *testing.T, label string) {
		t.Helper()
		if _, err := credSvc.Authenticate(ctx, issuedAlice.AccessToken); !errors.Is(err, agentcredential.ErrInvalid) {
			t.Fatalf("%s Authenticate(alice) err=%v want ErrInvalid", label, err)
		}
		if _, err := credSvc.Authenticate(ctx, issuedComp.AccessToken); !errors.Is(err, agentcredential.ErrInvalid) {
			t.Fatalf("%s Authenticate(comp-owner) err=%v want ErrInvalid", label, err)
		}
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin tx: %v", err)
		}
		if err := agentcredential.RevalidateInTx(ctx, tx, alicePrincipal); !errors.Is(err, agentcredential.ErrInvalid) {
			_ = tx.Rollback(ctx)
			t.Fatalf("%s RevalidateInTx(alice) err=%v want ErrInvalid", label, err)
		}
		if err := agentcredential.RevalidateInTx(ctx, tx, compPrincipal); !errors.Is(err, agentcredential.ErrInvalid) {
			_ = tx.Rollback(ctx)
			t.Fatalf("%s RevalidateInTx(comp-owner) err=%v want ErrInvalid", label, err)
		}
		_ = tx.Rollback(ctx)
		if _, err := credSvc.IssueManaged(ctx, mgmtAgAlice, "reissue-"+label); !errors.Is(err, agentcredential.ErrForbidden) {
			t.Fatalf("%s IssueManaged(alice) err=%v want ErrForbidden", label, err)
		}
		searchPage, err := svc.Search(ctx, SearchInput{
			AccountID: accAlice, TenantID: tenantEnt, Query: "ENTERPRISE_ALICE_SECRET_3411", Limit: 20,
		})
		if err != nil || len(searchPage.Items) != 0 {
			t.Fatalf("%s Search(alice) = (len=%d, err=%v), want 0 hits", label, len(searchPage.Items), err)
		}
		if _, err := svc.GetVersionDownload(ctx, accAlice, "ver_3411_alice"); !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s GetVersionDownload(alice) err=%v want ErrNotFound", label, err)
		}
		if _, err := svc.GetLatestDownloadContent(ctx, LatestDownloadInput{AccountID: accAlice, DocumentID: "doc_3411_alice"}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s GetLatestDownloadContent(alice) err=%v want ErrNotFound", label, err)
		}
		if summary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{AccountID: accAlice, TenantID: tenantEnt}); !errors.Is(err, ErrNotFound) || summary.ActiveDocumentsCount != 0 {
			t.Fatalf("%s GetStorageSummary(alice) = (count=%d, err=%v), want 0, ErrNotFound", label, summary.ActiveDocumentsCount, err)
		}
		// Replayed Move / Restore MUST fail closed BEFORE returning cached idempotency receipts.
		if _, err := svc.MoveAgentLibraryDocumentsToTrash(ctx, moveInAlice); !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s replayed MoveAgentLibraryDocumentsToTrash err=%v want ErrNotFound", label, err)
		}
		if _, err := svc.RestoreAgentLibraryTrashDocument(ctx, restoreInAlice); !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s replayed RestoreAgentLibraryTrashDocument err=%v want ErrNotFound", label, err)
		}
	}

	// Case 1: Suspended with actor_id = NULL.
	mustExec(`UPDATE enterprise_memberships SET status='suspended', actor_id=NULL WHERE id=$1`, memAlice)
	t.Run("suspended_actor_id_NULL", func(t *testing.T) { assertAliceDenied(t, "suspended_actor_id_NULL") })

	// Case 2: Suspended with actor_id = actorAlice.
	mustExec(`UPDATE enterprise_memberships SET status='suspended', actor_id=$2 WHERE id=$1`, memAlice, actorAlice)
	t.Run("suspended_actor_id_SET", func(t *testing.T) { assertAliceDenied(t, "suspended_actor_id_SET") })

	// Case 3: Offboarded with actor_id = NULL.
	mustExec(`UPDATE enterprise_memberships SET status='offboarded', actor_id=NULL, seat_occupied=false, offboarded_at=now() WHERE id=$1`, memAlice)
	t.Run("offboarded_actor_id_NULL", func(t *testing.T) { assertAliceDenied(t, "offboarded_actor_id_NULL") })

	// Benign controls: active enterprise Carol and non-enterprise Dave still succeed and replay idempotently.
	for _, tc := range []struct {
		name, accID, tenID, docID, verID, token, accessTok string
		moveIn                                             MoveAgentLibraryDocumentsToTrashInput
		restoreIn                                          RestoreAgentLibraryTrashInput
	}{
		{"active_enterprise_carol", accCarol, tenantEnt, "doc_3411_carol", "ver_3411_carol", "ENTERPRISE_CAROL_ACTIVE_3411", issuedCarol.AccessToken, moveInCarol, restoreInCarol},
		{"non_enterprise_dave", accDave, tenantSolo, "doc_3411_dave", "ver_3411_dave", "SOLO_DAVE_ACTIVE_3411", issuedDave.AccessToken, moveInDave, restoreInDave},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := credSvc.Authenticate(ctx, tc.accessTok); err != nil {
				t.Fatalf("Authenticate: %v", err)
			}
			if page, err := svc.Search(ctx, SearchInput{AccountID: tc.accID, TenantID: tc.tenID, Query: tc.token, Limit: 20}); err != nil || len(page.Items) != 1 {
				t.Fatalf("Search = (len=%d, err=%v), want 1", len(page.Items), err)
			}
			if _, err := svc.GetVersionDownload(ctx, tc.accID, tc.verID); err != nil {
				t.Fatalf("GetVersionDownload: %v", err)
			}
			if _, err := svc.GetLatestDownloadContent(ctx, LatestDownloadInput{AccountID: tc.accID, DocumentID: tc.docID}); err != nil {
				t.Fatalf("GetLatestDownloadContent: %v", err)
			}
			if summary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{AccountID: tc.accID, TenantID: tc.tenID}); err != nil || summary.ActiveDocumentsCount != 1 {
				t.Fatalf("GetStorageSummary = (count=%d, err=%v), want 1", summary.ActiveDocumentsCount, err)
			}
			if res, err := svc.MoveAgentLibraryDocumentsToTrash(ctx, tc.moveIn); err != nil || len(res.Succeeded) != 1 {
				t.Fatalf("replayed Move = (%+v, %v), want cached replay", res, err)
			}
			if res, err := svc.RestoreAgentLibraryTrashDocument(ctx, tc.restoreIn); err != nil || !res.Restored {
				t.Fatalf("replayed Restore = (%+v, %v), want cached replay", res, err)
			}
		})
	}
}

func TestSecurity3412DepartedRoomSearchSummaryAndNativeDownloadPostgres(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	ctx := t.Context()
	objects, err := artifactstore.NewLocalStore(t.TempDir(), 32<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	svc := NewWithObjectStore(pool, objects)

	const (
		tenantID   = "ten_sec3412"
		accAlice   = "acc_sec3412_alice"
		accBob     = "acc_sec3412_bob"
		actorAlice = "act_sec3412_alice"
		actorBob   = "act_sec3412_bob"
		roomPub    = "rm_sec3412_pub"
		roomBTW    = "rm_sec3412_btw"
		docUp      = "doc_3412_uploaded"
		verUp      = "ver_3412_uploaded"
		docNative  = "doc_3412_native"
		revNative  = "rev_3412_native"
		docBTW     = "doc_3412_btw"
		verBTW     = "ver_3412_btw"
	)
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,'alice3412@example.test','h'),($2,'bob3412@example.test','h')`, accAlice, accBob)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$3,'human','Alice 3412',$2,NULL),
		($4,$3,'human','Bob 3412',$5,NULL)`,
		actorAlice, accAlice, tenantID, actorBob, accBob)
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES
		($1,$2,'Departed Strategy Room 3412',$3)`, roomPub, tenantID, actorAlice)
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,side_chat_of_room_id,side_chat_kind,owner_human_actor_id,memory_excluded,mute_notifications) VALUES
		($1,$2,'Alice Private BTW 3412',$3,$4,'btw',$3,true,true)`, roomBTW, tenantID, actorAlice, roomPub)
	mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id,membership_epoch_id) VALUES
		($1,$2,$3,'owner',$3,'ep_3412_a'),
		($1,$2,$4,'member',$3,'ep_3412_b'),
		($5,$2,$3,'owner',$3,'ep_3412_btw_a'),
		($5,$2,$4,'member',$3,'ep_3412_btw_b')`,
		roomPub, tenantID, actorAlice, actorBob, roomBTW)
	// Bob departed roomPub 1 hour ago.
	mustExec(`INSERT INTO room_member_states(room_id,actor_id,read_through_room_seq,left_at,left_room_seq,participation_epoch_id)
		VALUES($1,$2,0,now() - interval '1 hour',0,'ep_3412_b')`, roomPub, actorBob)

	now := time.Now().UTC().Truncate(time.Second)

	// 1. Post-departure uploaded file bound to roomPub.
	seedSecFileDocument(t, ctx, pool, objects, tenantID, docUp, verUp, actorAlice,
		"postdep-uploaded.txt", "POST_DEPARTURE_UPLOAD_SECRET_3412", now)
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role)
		VALUES('bnd_3412_up',$1,$2,'room',$3,'active','editor')`, tenantID, docUp, roomPub)

	// 2. Post-departure native format='blocknote' doc with body, revision, search_text, and latest projection.
	nativeMarkdown := "# Post-Departure Native Plan\nPOST_DEPARTURE_NATIVE_SECRET_3412\n"
	nativeObj := putSecTestObject(t, ctx, objects, nativeMarkdown)
	nativeSHA := hex.EncodeToString(nativeObj.SHA256[:])
	bodyBytes := []byte("synthetic-yjs-state-bytes-3412")
	bodySum := sha256.Sum256(bodyBytes)
	bodySHA := hex.EncodeToString(bodySum[:])
	mustExec(`INSERT INTO documents(id,tenant_id,title,format,native_representation_format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status,created_at,updated_at)
		VALUES($1,$2,'Post-Departure Native Doc','blocknote','markdown',$3,'human',$3,'human','active',$4,$4)`,
		docNative, tenantID, actorAlice, now)
	mustExec(`INSERT INTO document_bodies(document_id,seq,state,state_vector,updated_at)
		VALUES($1,1,$2,'\x01'::bytea,$3)`, docNative, bodyBytes, now)
	mustExec(`INSERT INTO document_revisions(id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,state_status,state_bytes,state_bytes_sha256,asset_manifest,thread_manifest,created_by_actor_id)
		VALUES($1,$2,$3,1,'\x01'::bytea,$4,'available',$5,$4,'[]'::jsonb,'{}'::text[],$6)`,
		revNative, tenantID, docNative, bodySHA, bodyBytes, actorAlice)
	mustExec(`INSERT INTO document_latest_projections(tenant_id,document_id,revision_id,persisted_seq,full_state_fingerprint,filename,media_type,representation_format,content_object_id,sha256,size_bytes,input_schema_version)
		VALUES($1,$2,$3,1,$4,'postdep-native.md','text/markdown','markdown',$5,$6,$7,1)`,
		tenantID, docNative, revNative, bodySHA, nativeObj.Key, nativeSHA, nativeObj.Size)
	mustExec(`INSERT INTO document_texts(document_id,tenant_id,status,markdown,markdown_sha256,search_text,longest_line_bytes,source_kind,source_id)
		VALUES($1,$2,'ready',$3,$4,$3,64,'native_body',$5)`,
		docNative, tenantID, nativeMarkdown, nativeSHA, revNative)
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role)
		VALUES('bnd_3412_native',$1,$2,'room',$3,'active','editor')`, tenantID, docNative, roomPub)

	// 3. /btw private doc owned by Alice with residual room_members row for Bob.
	seedSecFileDocument(t, ctx, pool, objects, tenantID, docBTW, verBTW, actorAlice,
		"btw-private.txt", "BTW_PRIVATE_SECRET_3412", now)
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role)
		VALUES('bnd_3412_btw',$1,$2,'room',$3,'active','editor')`, tenantID, docBTW, roomBTW)

	// Departed Bob MUST get 0 hits in Search across body tokens, titles, and room names.
	for _, query := range []string{
		"POST_DEPARTURE_UPLOAD_SECRET_3412",
		"POST_DEPARTURE_NATIVE_SECRET_3412",
		"Departed Strategy Room 3412",
		"BTW_PRIVATE_SECRET_3412",
	} {
		page, err := svc.Search(ctx, SearchInput{AccountID: accBob, TenantID: tenantID, Query: query, Limit: 20})
		if err != nil || len(page.Items) != 0 {
			t.Fatalf("departed Bob Search(%q) = (len=%d, err=%v), want 0", query, len(page.Items), err)
		}
	}

	// Departed Bob MUST see 0 docs in GetStorageSummary.
	bobSummary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{AccountID: accBob, TenantID: tenantID})
	if err != nil {
		t.Fatalf("departed Bob GetStorageSummary: %v", err)
	}
	if bobSummary.ActiveDocumentsCount != 0 || len(bobSummary.TopLargeDocuments) != 0 {
		t.Fatalf("departed Bob GetStorageSummary leaked docs: count=%d top=%+v", bobSummary.ActiveDocumentsCount, bobSummary.TopLargeDocuments)
	}

	// Departed Bob MUST get ErrNotFound on GetLatestDownloadContent for BOTH uploaded and native blocknote docs.
	for _, docID := range []string{docUp, docNative, docBTW} {
		if _, err := svc.GetLatestDownloadContent(ctx, LatestDownloadInput{AccountID: accBob, DocumentID: docID}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("departed Bob GetLatestDownloadContent(%s) err=%v want ErrNotFound", docID, err)
		}
	}

	// Benign control: active member Alice searches, sees storage summary, and downloads BOTH uploaded & native docs.
	for _, tc := range []struct {
		query, docID string
		wantProj     bool
	}{
		{"POST_DEPARTURE_UPLOAD_SECRET_3412", docUp, false},
		{"POST_DEPARTURE_NATIVE_SECRET_3412", docNative, true},
	} {
		page, err := svc.Search(ctx, SearchInput{AccountID: accAlice, TenantID: tenantID, Query: tc.query, Limit: 20})
		if err != nil || len(page.Items) != 1 || page.Items[0].ID != tc.docID {
			t.Fatalf("Alice Search(%q) = (len=%d, err=%v), want [%s]", tc.query, len(page.Items), err, tc.docID)
		}
		dl, err := svc.GetLatestDownloadContent(ctx, LatestDownloadInput{AccountID: accAlice, DocumentID: tc.docID})
		if err != nil || dl.IsProjection != tc.wantProj {
			t.Fatalf("Alice GetLatestDownloadContent(%s) = (proj=%v, err=%v), want proj=%v", tc.docID, dl.IsProjection, err, tc.wantProj)
		}
	}
	aliceSummary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{AccountID: accAlice, TenantID: tenantID})
	if err != nil || aliceSummary.ActiveDocumentsCount != 3 {
		t.Fatalf("Alice GetStorageSummary = (count=%d, err=%v), want 3", aliceSummary.ActiveDocumentsCount, err)
	}

	// Rejoin parity: once Bob rejoins roomPub (left_at = NULL), he regains roomPub docs while still denied /btw.
	mustExec(`UPDATE room_member_states SET left_at=NULL WHERE room_id=$1 AND actor_id=$2`, roomPub, actorBob)
	for _, tc := range []struct {
		docID    string
		wantProj bool
	}{
		{docUp, false},
		{docNative, true},
	} {
		dl, err := svc.GetLatestDownloadContent(ctx, LatestDownloadInput{AccountID: accBob, DocumentID: tc.docID})
		if err != nil || dl.IsProjection != tc.wantProj {
			t.Fatalf("rejoined Bob GetLatestDownloadContent(%s) = (proj=%v, err=%v), want proj=%v", tc.docID, dl.IsProjection, err, tc.wantProj)
		}
	}
	if _, err := svc.GetLatestDownloadContent(ctx, LatestDownloadInput{AccountID: accBob, DocumentID: docBTW}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("rejoined Bob GetLatestDownloadContent(btw) err=%v want ErrNotFound", err)
	}
}
