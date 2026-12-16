package document

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

type countingObjectStore struct {
	artifactstore.ObjectStore
	putCalls atomic.Int32
}

func (c *countingObjectStore) Put(ctx context.Context, r io.Reader) (artifactstore.Object, error) {
	c.putCalls.Add(1)
	return c.ObjectStore.Put(ctx, r)
}

type stubDocumentRuntime struct {
	applyFn func(context.Context, ApplyRequest) (ApplyResult, error)
}

func (r stubDocumentRuntime) Import(context.Context, ImportRequest) (ImportedState, error) {
	return ImportedState{}, errors.New("not implemented")
}

func (r stubDocumentRuntime) Apply(ctx context.Context, req ApplyRequest) (ApplyResult, error) {
	if r.applyFn != nil {
		return r.applyFn(ctx, req)
	}
	return ApplyResult{}, errors.New("not implemented")
}

func (r stubDocumentRuntime) Export(context.Context, ExportRuntimeRequest) (ExportRuntimeResult, error) {
	return ExportRuntimeResult{}, errors.New("not implemented")
}

func TestDocumentSecurityHardeningPostgres(t *testing.T) {
	dbURL := os.Getenv("TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

	suffix := fmt.Sprintf("sec_%d", time.Now().UnixNano())
	tenantA := "tenant_a_" + suffix
	tenantB := "tenant_b_" + suffix
	accAlice := "acc_alice_" + suffix
	accBob := "acc_bob_" + suffix
	actorAlice := "actor_alice_" + suffix
	actorBob := "actor_bob_" + suffix
	actorAgent := "actor_agent_" + suffix
	agentMgmt := "agent_mgmt_" + suffix
	credID := "cred_" + suffix
	roomBound := "room_bound_" + suffix
	roomUnbound := "room_unbound_" + suffix
	roomDeleting := "room_deleting_" + suffix
	roomTenantB := "room_tenant_b_" + suffix
	wikiID := "wiki_" + suffix
	docBlocknote := "doc_bn_" + suffix
	revBlocknote := "rev_bn_" + suffix
	docFile := "doc_file_" + suffix
	verFile := "ver_file_" + suffix
	docWiki := "doc_wiki_" + suffix
	revWiki := "rev_wiki_" + suffix
	docTrashed := "doc_trashed_" + suffix
	docAgentShared := "doc_shared_" + suffix
	revAgentShared := "rev_shared_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{`DELETE FROM room_document_comment_reactions WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM room_document_comments WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM room_document_comment_threads WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM room_events WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM document_events WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM document_assets WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM document_placements WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM document_context_bindings WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM document_bodies WHERE document_id IN ($1,$2,$3)`, []any{docBlocknote, docWiki, docAgentShared}},
			{`DELETE FROM document_revisions WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`UPDATE documents SET current_version_id=NULL WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM document_versions WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM documents WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM personal_wikis WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM room_members WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM rooms WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_access_credentials WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_registrations WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM idempotency_keys WHERE scope_key LIKE $1 OR scope_key LIKE $2`, []any{"%" + accAlice + "%", "%" + actorAgent + "%"}},
			{`DELETE FROM actors WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM accounts WHERE id IN ($1,$2)`, []any{accAlice, accBob}},
		} {
			_, _ = pool.Exec(cleanCtx, stmt.sql, stmt.args...)
		}
	})

	credHash := sha256.Sum256([]byte(credID))
	zeroByteSHA := documentBytesHash([]byte{0})
	seedQueries := []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO accounts(id,email,password_hash) VALUES($1,$1||'@example.com','x'),($2,$2||'@example.com','x')`, []any{accAlice, accBob}},
		{`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
			($1,$2,'human','Alice',$3,NULL),
			($4,$5,'human','Bob',$6,NULL),
			($7,$2,'agent','Agent A',NULL,'agent-'||$7)`, []any{actorAlice, tenantA, accAlice, actorBob, tenantB, accBob, actorAgent}},
		{`INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
			computer_id,local_runtime_type,workspace_grant_id
		) VALUES($1,$2,$3,'active','sec test','test-model',$4,'comp_sec','codex','grant_sec')`, []any{actorAgent, tenantA, agentMgmt, actorAlice}},
		{`INSERT INTO agent_access_credentials(id,token_hash,tenant_id,agent_actor_id,agent_management_id,label,expires_at)
			VALUES($1,$2,$3,$4,$5,'sec-test',clock_timestamp()+interval '1 hour')`, []any{credID, credHash[:], tenantA, actorAgent, agentMgmt}},
		{`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES
			($1,$2,'Bound Room',$3),
			($4,$2,'Unbound Room',$3),
			($5,$2,'Deleting Room',$3),
			($6,$7,'Tenant B Room',$8)`, []any{roomBound, tenantA, actorAlice, roomUnbound, roomDeleting, roomTenantB, tenantB, actorBob}},
		{`UPDATE rooms SET deletion_started_at=clock_timestamp(),deletion_started_by_actor_id=$2 WHERE id=$1`, []any{roomDeleting, actorAlice}},
		{`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),
			($4,$2,$3,'owner',$3),
			($5,$2,$3,'owner',$3),
			($6,$7,$8,'owner',$8)`, []any{roomBound, tenantA, actorAlice, roomUnbound, roomDeleting, roomTenantB, tenantB, actorBob}},
		{`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES($1,$2,$3)`, []any{wikiID, tenantA, actorAlice}},
		{`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status) VALUES
			($1,$2,'BlockNote Doc','blocknote',$3,'human',$3,'human','active'),
			($4,$2,'File Doc','plain_text',$3,'human',$3,'human','active'),
			($5,$2,'Wiki Page','blocknote',$6,'agent',$6,'agent','active'),
			($7,$2,'Trashed Doc','blocknote',$3,'human',$3,'human','active'),
			($8,$2,'Agent Shared Doc','blocknote',$6,'agent',$6,'agent','active')`,
			[]any{docBlocknote, tenantA, actorAlice, docFile, docWiki, actorAgent, docTrashed, docAgentShared}},
		{`INSERT INTO document_revisions(id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id,history_trigger,history_recorded_at) VALUES
			($1,$2,$3,1,'\x00',repeat('c',64),'\x00',$4,'[]'::jsonb,$5,'idle',clock_timestamp()),
			($6,$2,$7,0,'\x00',repeat('d',64),'\x00',$4,'[]'::jsonb,$8,NULL,NULL),
			($9,$2,$10,0,'\x00',repeat('e',64),'\x00',$4,'[]'::jsonb,$8,NULL,NULL)`,
			[]any{revBlocknote, tenantA, docBlocknote, zeroByteSHA, actorAlice, revWiki, docWiki, actorAgent, revAgentShared, docAgentShared}},
		{`INSERT INTO document_bodies(document_id,seq,state,state_vector,asset_ids,thread_ids,last_editor_ids) VALUES
			($1,1,'\x00','\x00',ARRAY[]::text[],ARRAY[]::text[],ARRAY[$2]::text[]),
			($3,0,'\x00','\x00',ARRAY[]::text[],ARRAY[]::text[],ARRAY[$4]::text[]),
			($5,0,'\x00','\x00',ARRAY[]::text[],ARRAY[]::text[],ARRAY[$4]::text[])`,
			[]any{docBlocknote, actorAlice, docWiki, actorAgent, docAgentShared}},
		{`INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
			VALUES($1,$2,$3,1,'file.txt','plain_text','text/plain',5,repeat('b',64),'obj_file_1','ordinary_upload',$4)`,
			[]any{verFile, tenantA, docFile, actorAlice}},
		{`UPDATE documents SET current_version_id=$1 WHERE id=$2`, []any{verFile, docFile}},
		{`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role) VALUES
			('bind_bn_'||$1,$2,$3,'room',$4,'active','editor'),
			('bind_del_'||$1,$2,$3,'room',$7,'active','editor'),
			('bind_wiki_room_'||$1,$2,$5,'room',$4,'active','manager'),
			('bind_shared_'||$1,$2,$6,'room',$4,'active','editor')`,
			[]any{suffix, tenantA, docBlocknote, roomBound, docWiki, docAgentShared, roomDeleting}},
		{`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status,role)
			VALUES('bind_wiki_page_'||$1,$2,$3,'wiki_page',$4,'active','manager')`,
			[]any{suffix, tenantA, docWiki, wikiID}},
	}
	for i, q := range seedQueries {
		if _, err := pool.Exec(ctx, q.sql, q.args...); err != nil {
			t.Fatalf("seed query %d failed: %v", i, err)
		}
	}

	rawObjects, err := artifactstore.NewLocalStore(t.TempDir(), 4<<20)
	if err != nil {
		t.Fatal(err)
	}
	objects := &countingObjectStore{ObjectStore: rawObjects}
	var runtimeApplyCalls atomic.Int32
	runtime := stubDocumentRuntime{
		applyFn: func(ctx context.Context, req ApplyRequest) (ApplyResult, error) {
			runtimeApplyCalls.Add(1)
			nextSeq := int64(2)
			nextState := []byte("updated-state")
			nextSHA := documentBytesHash(nextState)
			revID := "rev_applied_" + suffix
			if _, err := pool.Exec(ctx, `INSERT INTO document_revisions(
				id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
				state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id
			) VALUES($1,$2,$3,$4,'\x01',repeat('f',64),$5,$6,'[]'::jsonb,$7)`,
				revID, tenantA, req.DocumentID, nextSeq, nextState, nextSHA, req.ActorID); err != nil {
				return ApplyResult{}, err
			}
			if _, err := pool.Exec(ctx, `UPDATE document_bodies SET seq=$2,state=$3,state_vector='\x01',updated_at=clock_timestamp()
				WHERE document_id=$1`, req.DocumentID, nextSeq, nextState); err != nil {
				return ApplyResult{}, err
			}
			return ApplyResult{Applied: true, Seq: nextSeq, Title: "BlockNote Doc"}, nil
		},
	}

	svc := NewWithRuntime(pool, runtime, objects)
	svc.ConfigureAssets(AssetOptions{StorageReserveBytes: 1})
	comments := NewCommentService(pool, runtime)
	t.Run("reject invalid IDs on duplicate, version thread, and reply", func(t *testing.T) {
		segments := []Segment{{Type: "text", Content: "A comment"}}
		for _, bad := range []string{"invalid\x00id", "invalid\xffid"} {
			if _, err := svc.Duplicate(ctx, DuplicateDocumentInput{AccountID: accAlice, DocumentID: docFile, TargetFolderID: &bad}); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("target folder = %v", err)
			}
			if _, err := comments.CreateThread(ctx, CreateThreadInput{AccountID: accAlice, DocumentID: docFile, DocumentVersionID: bad, Segments: segments}); !errors.Is(err, ErrCommentInvalidInput) {
				t.Fatalf("version = %v", err)
			}
			if _, err := comments.Reply(ctx, ReplyInput{AccountID: accAlice, ThreadID: "thread", ParentCommentID: &bad, Segments: segments}); !errors.Is(err, ErrCommentInvalidInput) {
				t.Fatalf("parent = %v", err)
			}
		}
	})

	t.Run("comment current_context blocks unbound deleting and cross-tenant rooms", func(t *testing.T) {
		countRoomEvents := func(roomID string) int {
			var n int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM room_events WHERE room_id=$1`, roomID).Scan(&n); err != nil {
				t.Fatal(err)
			}
			return n
		}
		for name, badRoom := range map[string]string{
			"unbound":      roomUnbound,
			"deleting":     roomDeleting,
			"cross-tenant": roomTenantB,
		} {
			_, err := comments.CreateThread(ctx, CreateThreadInput{
				AccountID:      accAlice,
				DocumentID:     docBlocknote,
				CurrentContext: &CurrentContextSelector{BindingKind: "room", ContextID: badRoom},
				Anchor:         &AnchorInput{QuotedText: "quote", BlockID: "blk_1"},
				Segments:       []Segment{{Type: "text", Content: "spoofed room event"}},
			})
			if !errors.Is(err, ErrCommentInvalidInput) {
				t.Fatalf("CreateThread(%s) error=%v want ErrCommentInvalidInput", name, err)
			}
			if got := countRoomEvents(badRoom); got != 0 {
				t.Fatalf("CreateThread(%s) injected %d room_events into %s", name, got, badRoom)
			}
		}

		// Legitimate bound room succeeds.
		created, err := comments.CreateThread(ctx, CreateThreadInput{
			AccountID:      accAlice,
			DocumentID:     docBlocknote,
			CurrentContext: &CurrentContextSelector{BindingKind: "room", ContextID: roomBound},
			Anchor:         &AnchorInput{QuotedText: "quote", BlockID: "blk_1"},
			Segments:       []Segment{{Type: "text", Content: "legit room comment"}},
		})
		if err != nil {
			t.Fatalf("legitimate CreateThread failed: %v", err)
		}
		if countRoomEvents(roomBound) == 0 {
			t.Fatal("expected legitimate comment to emit room event")
		}

		// Reply and Update must also block spoofed CurrentContext rooms.
		if _, err := comments.Reply(ctx, ReplyInput{
			AccountID:      accAlice,
			ThreadID:       created.Thread.ID,
			CurrentContext: &CurrentContextSelector{BindingKind: "room", ContextID: roomUnbound},
			Segments:       []Segment{{Type: "text", Content: "reply spoof"}},
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("Reply spoof error=%v want ErrCommentInvalidInput", err)
		}
		if _, err := comments.Update(ctx, UpdateInput{
			AccountID:       accAlice,
			CommentID:       created.Thread.Comments[0].ID,
			ExpectedVersion: 1,
			CurrentContext:  &CurrentContextSelector{BindingKind: "room", ContextID: roomTenantB},
			Segments:        []Segment{{Type: "text", Content: "update spoof"}},
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("Update spoof error=%v want ErrCommentInvalidInput", err)
		}
		if countRoomEvents(roomUnbound) != 0 || countRoomEvents(roomTenantB) != 0 {
			t.Fatal("spoofed Reply/Update injected room events")
		}
	})

	t.Run("folder and shared folder trees enforce max depth 64", func(t *testing.T) {
		var parentID *string
		var depth63ID string
		for level := 1; level <= maxFolderTreeDepth; level++ {
			f, err := svc.CreateFolder(ctx, CreateFolderInput{
				AccountID: accAlice, TenantID: tenantA,
				Name: fmt.Sprintf("f-%d", level), ParentID: parentID,
			})
			if err != nil {
				t.Fatalf("CreateFolder level %d failed: %v", level, err)
			}
			id := f.ID
			if level == maxFolderTreeDepth-1 {
				depth63ID = id
			}
			parentID = &id
		}
		if _, err := svc.CreateFolder(ctx, CreateFolderInput{
			AccountID: accAlice, TenantID: tenantA,
			Name: "f-65", ParentID: parentID,
		}); !errors.Is(err, ErrConflict) {
			t.Fatalf("CreateFolder depth 65 error=%v want ErrConflict", err)
		}
		// Moving a 2-level subtree under depth 63 would create depth 65.
		subRoot, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantA, Name: "sub-root"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantA, Name: "sub-child", ParentID: &subRoot.ID}); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.UpdatePlacement(ctx, UpdatePlacementInput{
			AccountID: accAlice, TenantID: tenantA, PlacementID: subRoot.ID, ParentID: &depth63ID,
		}); !errors.Is(err, ErrConflict) {
			t.Fatalf("UpdatePlacement exceeding depth error=%v want ErrConflict", err)
		}

		// Shared folder tree enforces the same depth cap.
		var sharedParent *string
		var sharedDepth63 string
		for level := 1; level <= maxFolderTreeDepth; level++ {
			sf, err := svc.CreateSharedFolder(ctx, SharedFolderInput{
				AccountID: accAlice, TenantID: tenantA,
				Name: fmt.Sprintf("sf-%d", level), ParentID: sharedParent,
			})
			if err != nil {
				t.Fatalf("CreateSharedFolder level %d failed: %v", level, err)
			}
			id := sf.ID
			if level == maxFolderTreeDepth-1 {
				sharedDepth63 = id
			}
			sharedParent = &id
		}
		if _, err := svc.CreateSharedFolder(ctx, SharedFolderInput{
			AccountID: accAlice, TenantID: tenantA,
			Name: "sf-65", ParentID: sharedParent,
		}); !errors.Is(err, ErrConflict) {
			t.Fatalf("CreateSharedFolder depth 65 error=%v want ErrConflict", err)
		}
		sharedSub, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: accAlice, TenantID: tenantA, Name: "shared-sub"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: accAlice, TenantID: tenantA, Name: "shared-sub-child", ParentID: &sharedSub.ID}); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.UpdateSharedFolder(ctx, UpdateSharedFolderInput{
			AccountID: accAlice, TenantID: tenantA, FolderID: sharedSub.ID, ParentID: &sharedDepth63,
		}); !errors.Is(err, ErrConflict) {
			t.Fatalf("UpdateSharedFolder exceeding depth error=%v want ErrConflict", err)
		}
	})

	t.Run("wiki read-only access trashed access and RemoveFromRoom error mapping", func(t *testing.T) {
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docTrashed}); err != nil {
			t.Fatalf("Trash active doc failed: %v", err)
		}
		tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(ctx) }()

		trashedAccess, err := currentActorAccess(ctx, tx, tenantA, docTrashed, actorAlice)
		if err != nil || trashedAccess.CanRead || trashedAccess.CanWrite {
			t.Fatalf("trashed doc access=%+v err=%v want read=false write=false", trashedAccess, err)
		}
		wikiAccess, err := currentActorAccess(ctx, tx, tenantA, docWiki, actorAlice)
		if err != nil || !wikiAccess.CanRead || wikiAccess.CanWrite {
			t.Fatalf("wiki page access=%+v err=%v want read=true write=false", wikiAccess, err)
		}
		_ = tx.Rollback(ctx)

		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docWiki}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("Trash wiki page error=%v want ErrNotFound", err)
		}
		if _, err := svc.RemoveFromRoom(ctx, RemoveRoomBindingInput{
			AccountID: accBob, DocumentID: docBlocknote, RoomID: roomBound, ExpectedVersion: 1,
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("cross-tenant RemoveFromRoom error=%v want ErrNotFound", err)
		}
	})

	t.Run("UploadVersion preflights authority before object store write", func(t *testing.T) {
		beforePuts := objects.putCalls.Load()
		if _, err := svc.UploadVersion(ctx, UploadDocumentVersionInput{
			AccountID: accBob, DocumentID: docFile, ExpectedCurrentVersionID: verFile,
			IdempotencyKey: "ver-unauth-12345", Filename: "evil.txt",
			RepresentationFormat: "plain_text", MediaType: "text/plain",
			Content: strings.NewReader("unauthorized payload"),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("unauthorized UploadVersion error=%v want ErrNotFound", err)
		}
		if _, err := svc.UploadVersion(ctx, UploadDocumentVersionInput{
			AccountID: accAlice, DocumentID: docBlocknote, ExpectedCurrentVersionID: verFile,
			IdempotencyKey: "ver-bn-12345678", Filename: "doc.md",
			RepresentationFormat: "markdown", MediaType: "text/markdown",
			Content: strings.NewReader("not for blocknote"),
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("blocknote UploadVersion error=%v want ErrInvalidInput", err)
		}
		if objects.putCalls.Load() != beforePuts {
			t.Fatalf("UploadVersion called ObjectStore.Put %d times despite failing preflight", objects.putCalls.Load()-beforePuts)
		}
	})

	t.Run("UploadAsset rejects HTML polyglot claiming image/png and releases lease", func(t *testing.T) {
		htmlPayload := []byte("<html><body><script>alert(1)</script></body></html>")
		sum := sha256.Sum256(htmlPayload)
		planned, err := svc.PlanAsset(ctx, PlanAssetInput{
			AccountID: accAlice, DocumentID: docBlocknote,
			Filename: "polyglot.png", MediaType: "image/png",
			SizeBytes: int64(len(htmlPayload)), SHA256: hex.EncodeToString(sum[:]),
			IdempotencyKey: "asset-polyglot-1",
		})
		if err != nil {
			t.Fatalf("PlanAsset failed: %v", err)
		}
		if _, err := svc.UploadAsset(ctx, UploadAssetInput{
			AccountID: accAlice, AssetID: planned.Asset.ID,
			Contents: bytes.NewReader(htmlPayload),
		}); !errors.Is(err, ErrAssetContentMismatch) {
			t.Fatalf("UploadAsset polyglot error=%v want ErrAssetContentMismatch", err)
		}
		var status string
		if err := pool.QueryRow(ctx, `SELECT status FROM document_assets WHERE id=$1`, planned.Asset.ID).Scan(&status); err != nil {
			t.Fatal(err)
		}
		if status != "planned" {
			t.Fatalf("polyglot asset status=%q want planned after lease release", status)
		}
	})

	t.Run("ApplySemanticMutation refuses replay after agent credential revocation", func(t *testing.T) {
		principal := &agentcredential.Principal{
			CredentialID: credID,
			TenantID:     tenantA,
			AgentActorID: actorAgent,
			AgentID:      agentMgmt,
		}
		input := ApplySemanticMutationInput{
			Principal:          principal,
			TargetKind:         "document",
			TargetID:           docBlocknote,
			DocumentID:         docBlocknote,
			SourceInvocationID: "inv-revoke-replay-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"BlockNote Doc"}]`),
		}
		first, err := svc.ApplySemanticMutation(ctx, input)
		if err != nil || first.Status != SemanticMutationApplied {
			t.Fatalf("initial semantic mutation=%+v err=%v", first, err)
		}
		if _, err := pool.Exec(ctx, `UPDATE agent_access_credentials SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`, credID); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.ApplySemanticMutation(ctx, input); !errors.Is(err, ErrNotFound) {
			t.Fatalf("replayed semantic mutation with expired/revoked credential error=%v want ErrNotFound", err)
		}
	})

	t.Run("RestoreHistoryEntry verifies state_bytes SHA-256 before runtime apply", func(t *testing.T) {
		corruptRevID := "rev_corrupt_" + suffix
		if _, err := pool.Exec(ctx, `INSERT INTO document_revisions(
			id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
			state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id,
			history_trigger,history_recorded_at
		) VALUES($1,$2,$3,3,'\x03',repeat('a',64),'\xdeadbeef',repeat('0',64),'[]'::jsonb,$4,'idle',clock_timestamp())`,
			corruptRevID, tenantA, docBlocknote, actorAlice); err != nil {
			t.Fatal(err)
		}
		beforeCalls := runtimeApplyCalls.Load()
		if _, err := svc.RestoreHistoryEntry(ctx, RestoreHistoryEntryInput{
			AccountID: accAlice, DocumentID: docBlocknote, HistoryEntryID: corruptRevID,
		}); !errors.Is(err, ErrRevisionUnavailable) {
			t.Fatalf("corrupted RestoreHistoryEntry error=%v want ErrRevisionUnavailable", err)
		}
		if runtimeApplyCalls.Load() != beforeCalls {
			t.Fatal("RestoreHistoryEntry called Runtime.Apply with corrupted state_bytes")
		}
	})

	t.Run("concurrent CreateFolder and DeleteFolder remain race and error clean", func(t *testing.T) {
		var wg sync.WaitGroup
		for i := range 6 {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				f, err := svc.CreateFolder(ctx, CreateFolderInput{
					AccountID: accAlice, TenantID: tenantA,
					Name: fmt.Sprintf("race-folder-%d", idx),
				})
				if err != nil {
					if !errors.Is(err, ErrConflict) {
						t.Errorf("CreateFolder %d unexpected error: %v", idx, err)
					}
					return
				}
				if delErr := svc.DeleteFolder(ctx, DeleteFolderInput{
					AccountID: accAlice, TenantID: tenantA, PlacementID: f.ID,
				}); delErr != nil && !errors.Is(delErr, ErrConflict) {
					t.Errorf("DeleteFolder %d unexpected error: %v", idx, delErr)
				}
			}(i)
		}
		wg.Wait()
	})
}
