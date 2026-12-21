package document

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

type failingDeleteObjectStore struct {
	artifactstore.ObjectStore
	failDelete atomic.Bool
	deleteErr  error
}

func (f *failingDeleteObjectStore) Delete(ctx context.Context, key string) error {
	if f.failDelete.Load() {
		if f.deleteErr != nil {
			return f.deleteErr
		}
		return errors.New("injected disk delete failure")
	}
	return f.ObjectStore.Delete(ctx, key)
}

type failPutKeyObjectStore struct {
	artifactstore.ObjectStore
	failKey string
	putErr  error
}

func (f *failPutKeyObjectStore) PutIfAbsent(
	ctx context.Context,
	key string,
	contents io.Reader,
	expectedSize int64,
	expectedSHA256 [sha256.Size]byte,
) (artifactstore.Object, bool, error) {
	if key == f.failKey {
		return artifactstore.Object{}, false, f.putErr
	}
	return f.ObjectStore.PutIfAbsent(ctx, key, contents, expectedSize, expectedSHA256)
}

// waitForAdvisoryLockWaiter polls pg_locks until another PostgreSQL backend is
// actively blocked (NOT granted) waiting for pg_advisory_xact_lock(hashtextextended(lockKey, 0)).
func waitForAdvisoryLockWaiter(ctx context.Context, pool *pgxpool.Pool, lockKey string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		var waiting bool
		err := pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1
				FROM pg_locks l
				WHERE l.locktype = 'advisory'
				  AND l.objsubid = 1
				  AND NOT l.granted
				  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
				  AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended($1, 0)
			)
		`, lockKey).Scan(&waiting)
		if err != nil {
			return err
		}
		if waiting {
			return nil
		}
		time.Sleep(5 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for pg_locks waiter on advisory key %q", lockKey)
}

func splitGooseMigration(raw string) (upSQL, downSQL string) {
	upIdx := strings.Index(raw, "-- +goose Up")
	downIdx := strings.Index(raw, "-- +goose Down")
	if upIdx < 0 || downIdx < 0 || downIdx <= upIdx {
		return "", ""
	}
	stripDirectives := func(section string) string {
		lines := strings.Split(section, "\n")
		out := make([]string, 0, len(lines))
		for _, line := range lines {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "-- +goose") {
				continue
			}
			out = append(out, line)
		}
		return strings.Join(out, "\n")
	}
	return stripDirectives(raw[upIdx:downIdx]), stripDirectives(raw[downIdx:])
}

// setupIsolatedLibraryTrashPool creates a fresh isolated PostgreSQL database
// and runs all migrations so table-wide sweeps (GC, AssetCollector, 01033 Down)
// cannot interfere with any other test running against TEST_DATABASE_URL.
func setupIsolatedLibraryTrashPool(t *testing.T) (*pgxpool.Pool, string) {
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
	dbName := "library_trash_it_" + hex.EncodeToString(randBuf[:])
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
	return pool, testDBURL
}

func TestLibraryBatchTrashRecursiveDeleteAndPurgePostgres(t *testing.T) {
	ctx := context.Background()
	pool, testDBURL := setupIsolatedLibraryTrashPool(t)

	objStore, err := artifactstore.NewLocalStore(t.TempDir(), 64<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	svc := NewWithObjectStore(pool, objStore)

	suffix := fmt.Sprintf("p1_%d", time.Now().UnixNano())
	tenantID := "ten_" + suffix
	accAlice := "acc_a_" + suffix
	accBob := "acc_b_" + suffix
	accCharlie := "acc_c_" + suffix
	actorAlice := "act_a_" + suffix
	actorBob := "act_b_" + suffix
	actorCharlie := "act_c_" + suffix
	actorAgent := "act_ag_" + suffix
	actorBobAgent := "act_bag_" + suffix
	agentMgmt := "agm_" + suffix
	bobAgentMgmt := "agm_b_" + suffix
	wikiID := "wiki_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,$1||'@example.com','x'),
		($2,$2||'@example.com','x'),
		($3,$3||'@example.com','x')`, accAlice, accBob, accCharlie)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$2,'human','Alice',$3,NULL),
		($4,$2,'human','Bob',$5,NULL),
		($6,$2,'human','Charlie',$7,NULL),
		($8,$2,'agent','Research Agent',NULL,'agent-'||$8),
		($9,$2,'agent','Bob AnotherMe',NULL,'agent-'||$9)`,
		actorAlice, tenantID, accAlice,
		actorBob, accBob,
		actorCharlie, accCharlie,
		actorAgent, actorBobAgent)
	mustExec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
		computer_id,local_runtime_type,workspace_grant_id
	) VALUES($1,$2,$3,'active','test','test-model',$4,'comp_1','codex','grant_1')`,
		actorAgent, tenantID, agentMgmt, actorAlice)
	mustExec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
		created_by_actor_id,agent_type,represented_human_actor_id,user_artifact_owner_actor_id,
		computer_id,local_runtime_type,workspace_grant_id
	) VALUES($1,$2,$3,'active','Bob AnotherMe','test-model',$4,'anotherme',$5,$5,'comp_2','codex','grant_2')`,
		actorBobAgent, tenantID, bobAgentMgmt, actorAlice, actorBob)
	mustExec(`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES($1,$2,$3)`, wikiID, tenantID, actorAlice)

	putObject := func(content string) artifactstore.Object {
		t.Helper()
		obj, putErr := objStore.Put(ctx, strings.NewReader(content))
		if putErr != nil {
			t.Fatalf("objStore.Put: %v", putErr)
		}
		return obj
	}

	insertFileDoc := func(id, title, ownerID, ownerKind string, obj artifactstore.Object, parentPlacementID *string) string {
		t.Helper()
		shaHex := hex.EncodeToString(obj.SHA256[:])
		verID := "ver_" + id
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,$3,'pdf',$4,$5,$4,$5,'active')`, id, tenantID, title, ownerID, ownerKind)
		mustExec(`INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
			VALUES($1,$2,$3,1,$4,'pdf','application/pdf',$5,$6,$7,'ordinary_upload',$8)`,
			verID, tenantID, id, title, obj.Size, shaHex, obj.Key, ownerID)
		mustExec(`UPDATE documents SET current_version_id=$1 WHERE id=$2`, verID, id)
		if ownerKind == "human" {
			plID := "pl_" + id
			mustExec(`INSERT INTO document_placements(id,tenant_id,scope_kind,owner_human_actor_id,node_kind,document_id,parent_id,sort_key)
				VALUES($1,$2,'personal',$3,'document',$4,$5,$4)`, plID, tenantID, ownerID, id, parentPlacementID)
		}
		return verID
	}

	// 1. Ghost-child folder deletion bug fix + safe restore to root.
	t.Run("ghost child folder deletion and restore to root", func(t *testing.T) {
		folder, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "GhostTest"})
		if err != nil {
			t.Fatalf("CreateFolder: %v", err)
		}
		docID := "doc_ghost_" + suffix
		insertFileDoc(docID, "ghost.pdf", actorAlice, "human", putObject("ghost-bytes"), &folder.ID)

		if err := svc.DeleteFolder(ctx, DeleteFolderInput{AccountID: accAlice, TenantID: tenantID, PlacementID: folder.ID}); !errors.Is(err, ErrFolderNotEmpty) {
			t.Fatalf("DeleteFolder non-empty err=%v want ErrFolderNotEmpty", err)
		}
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docID}); err != nil {
			t.Fatalf("Trash: %v", err)
		}
		if err := svc.DeleteFolder(ctx, DeleteFolderInput{AccountID: accAlice, TenantID: tenantID, PlacementID: folder.ID}); err != nil {
			t.Fatalf("DeleteFolder after trashing all docs failed: %v", err)
		}
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, DocumentID: docID}); err != nil {
			t.Fatalf("Restore after folder delete failed: %v", err)
		}
		tree, err := svc.GetMyTree(ctx, accAlice, tenantID)
		if err != nil {
			t.Fatalf("GetMyTree: %v", err)
		}
		found := false
		for _, node := range tree {
			if node.DocumentID == docID {
				found = true
				if node.ParentID != nil {
					t.Fatalf("restored doc parent_id=%v want nil", *node.ParentID)
				}
				if node.Document == nil || node.Document.SizeBytes != int64(len("ghost-bytes")) {
					t.Fatalf("restored doc size=%+v want %d", node.Document, len("ghost-bytes"))
				}
				if !node.Document.Capabilities.CanRestore {
					t.Fatalf("owner restored doc should have CanRestore=true")
				}
			}
		}
		if !found {
			t.Fatalf("restored doc %s not found in GetMyTree", docID)
		}
	})

	// 2. Personal folder summary + recursive deletion with wiki_page protection.
	t.Run("personal folder summary and recursive delete", func(t *testing.T) {
		rootF, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "RecRoot"})
		if err != nil {
			t.Fatalf("CreateFolder root: %v", err)
		}
		subF, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "RecSub", ParentID: &rootF.ID})
		if err != nil {
			t.Fatalf("CreateFolder sub: %v", err)
		}
		doc1 := "doc_rec1_" + suffix
		doc2 := "doc_rec2_" + suffix
		docTrashed := "doc_rectrash_" + suffix
		docWiki := "doc_recwiki_" + suffix
		insertFileDoc(doc1, "one.pdf", actorAlice, "human", putObject(strings.Repeat("a", 100)), &rootF.ID)
		insertFileDoc(doc2, "two.pdf", actorAlice, "human", putObject(strings.Repeat("b", 250)), &subF.ID)
		insertFileDoc(docTrashed, "already-trashed.pdf", actorAlice, "human", putObject(strings.Repeat("c", 500)), &subF.ID)
		insertFileDoc(docWiki, "wiki-locked.pdf", actorAlice, "human", putObject(strings.Repeat("w", 50)), &rootF.ID)
		mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,role,status)
			VALUES($1,$2,$3,'wiki_page',$4,'viewer','active')`, "bind_wiki_"+suffix, tenantID, docWiki, wikiID)
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docTrashed}); err != nil {
			t.Fatalf("Trash docTrashed: %v", err)
		}

		summary, err := svc.GetFolderSummary(ctx, FolderSummaryInput{AccountID: accAlice, TenantID: tenantID, PlacementID: rootF.ID})
		if err != nil {
			t.Fatalf("GetFolderSummary: %v", err)
		}
		if summary.FolderCount != 1 || summary.DocumentCount != 3 || summary.DeletableDocumentCount != 2 || summary.TotalSizeBytes != 400 {
			t.Fatalf("unexpected summary=%+v want folders=1 docs=3 deletable=2 bytes=400", summary)
		}

		delRes, err := svc.DeleteFolderWithResult(ctx, DeleteFolderInput{AccountID: accAlice, TenantID: tenantID, PlacementID: rootF.ID, Recursive: true})
		if err != nil {
			t.Fatalf("DeleteFolderWithResult recursive: %v", err)
		}
		if delRes.DeletedFolders != 2 || delRes.TrashedDocuments != 2 || delRes.KeptDocuments != 1 {
			t.Fatalf("unexpected delRes=%+v want folders=2 trashed=2 kept=1", delRes)
		}
		if len(delRes.TrashedDocumentIDs) != 2 || !slices.Contains(delRes.TrashedDocumentIDs, doc1) || !slices.Contains(delRes.TrashedDocumentIDs, doc2) {
			t.Fatalf("unexpected TrashedDocumentIDs=%v want [%s %s]", delRes.TrashedDocumentIDs, doc1, doc2)
		}
		var wikiParent *string
		var wikiStatus string
		if err := pool.QueryRow(ctx, `SELECT p.parent_id, d.status FROM document_placements p JOIN documents d ON d.id=p.document_id WHERE d.id=$1`, docWiki).Scan(&wikiParent, &wikiStatus); err != nil {
			t.Fatalf("query wiki doc: %v", err)
		}
		if wikiParent != nil || wikiStatus != "active" {
			t.Fatalf("wiki doc parent=%v status=%s want nil/active", wikiParent, wikiStatus)
		}
	})

	// 3. Shared folder summary + recursive deletion (both folder_only and include_deletable_documents).
	t.Run("shared folder summary and recursive delete modes", func(t *testing.T) {
		docAgent1 := "doc_sh_ag1_" + suffix
		docAgent2 := "doc_sh_ag2_" + suffix
		docBobReadOnly := "doc_sh_bob_" + suffix
		insertFileDoc(docAgent1, "agent-out-1.pdf", actorAgent, "agent", putObject(strings.Repeat("x", 300)), nil)
		insertFileDoc(docAgent2, "agent-out-2.pdf", actorAgent, "agent", putObject(strings.Repeat("y", 400)), nil)
		insertFileDoc(docBobReadOnly, "bob-handbook.pdf", actorBob, "human", putObject(strings.Repeat("z", 150)), nil)
		mustExec(`INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version)
			VALUES($1,$2,$3,$4,'viewer','active',$5,1)`, "col_bob_"+suffix, tenantID, docBobReadOnly, actorAlice, actorBob)

		sf1, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "SharedFolderOnly"})
		if err != nil {
			t.Fatalf("CreateSharedFolder sf1: %v", err)
		}
		if _, err := svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{AccountID: accAlice, TenantID: tenantID, DocumentID: docAgent1, ParentID: &sf1.ID}); err != nil {
			t.Fatalf("MoveSharedDocument docAgent1: %v", err)
		}
		resOnly, err := svc.DeleteSharedFolderWithResult(ctx, DeleteSharedFolderInput{
			AccountID: accAlice, TenantID: tenantID, FolderID: sf1.ID, Recursive: true, Mode: SharedFolderDeleteFolderOnly,
		})
		if err != nil {
			t.Fatalf("DeleteSharedFolderWithResult folder_only: %v", err)
		}
		if resOnly.DeletedFolders != 1 || resOnly.TrashedDocuments != 0 || resOnly.KeptDocuments != 1 || len(resOnly.TrashedDocumentIDs) != 0 {
			t.Fatalf("folder_only res=%+v want folders=1 trashed=0 kept=1 ids=[]", resOnly)
		}

		sfRoot, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "AgentOutputs"})
		if err != nil {
			t.Fatalf("CreateSharedFolder sfRoot: %v", err)
		}
		sfChild, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "NestedScrapes", ParentID: &sfRoot.ID})
		if err != nil {
			t.Fatalf("CreateSharedFolder sfChild: %v", err)
		}
		for _, mv := range []struct{ docID, parentID string }{
			{docAgent1, sfRoot.ID},
			{docAgent2, sfChild.ID},
			{docBobReadOnly, sfRoot.ID},
		} {
			pid := mv.parentID
			if _, err := svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{AccountID: accAlice, TenantID: tenantID, DocumentID: mv.docID, ParentID: &pid}); err != nil {
				t.Fatalf("MoveSharedDocument %s: %v", mv.docID, err)
			}
		}

		summary, err := svc.GetSharedFolderSummary(ctx, SharedFolderSummaryInput{AccountID: accAlice, TenantID: tenantID, FolderID: sfRoot.ID})
		if err != nil {
			t.Fatalf("GetSharedFolderSummary: %v", err)
		}
		if summary.FolderCount != 1 || summary.DocumentCount != 3 || summary.DeletableDocumentCount != 2 || summary.TotalSizeBytes != 850 {
			t.Fatalf("shared summary=%+v want folders=1 docs=3 deletable=2 bytes=850", summary)
		}

		resInclude, err := svc.DeleteSharedFolderWithResult(ctx, DeleteSharedFolderInput{
			AccountID: accAlice, TenantID: tenantID, FolderID: sfRoot.ID, Recursive: true, Mode: SharedFolderDeleteIncludeDeletableDocuments,
		})
		if err != nil {
			t.Fatalf("DeleteSharedFolderWithResult include_deletable_documents: %v", err)
		}
		if resInclude.DeletedFolders != 2 || resInclude.TrashedDocuments != 2 || resInclude.KeptDocuments != 1 {
			t.Fatalf("include_deletable res=%+v want folders=2 trashed=2 kept=1", resInclude)
		}
		if len(resInclude.TrashedDocumentIDs) != 2 || !slices.Contains(resInclude.TrashedDocumentIDs, docAgent1) || !slices.Contains(resInclude.TrashedDocumentIDs, docAgent2) {
			t.Fatalf("include_deletable TrashedDocumentIDs=%v", resInclude.TrashedDocumentIDs)
		}
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, DocumentID: docAgent1}); err != nil {
			t.Fatalf("Restore Agent-owned doc by effective human owner failed: %v", err)
		}
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accBob, DocumentID: docAgent2}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("Bob Restore of Alice Agent doc err=%v want ErrNotFound", err)
		}
	})

	// 4. BatchTrash partial outcomes & deduplication.
	t.Run("batch trash partial outcomes", func(t *testing.T) {
		docOK := "doc_bt_ok_" + suffix
		docForbidden := "doc_bt_forb_" + suffix
		insertFileDoc(docOK, "ok.pdf", actorAlice, "human", putObject("ok-data"), nil)
		insertFileDoc(docForbidden, "forb.pdf", actorBob, "human", putObject("forb-data"), nil)

		res, err := svc.BatchTrash(ctx, BatchTrashInput{
			AccountID:   accAlice,
			DocumentIDs: []string{docOK, docOK, docForbidden, "doc_missing_" + suffix},
		})
		if err != nil {
			t.Fatalf("BatchTrash: %v", err)
		}
		if len(res.Succeeded) != 1 || res.Succeeded[0] != docOK {
			t.Fatalf("BatchTrash succeeded=%v want [%s]", res.Succeeded, docOK)
		}
		if len(res.Failed) != 2 {
			t.Fatalf("BatchTrash failed=%+v want 2 items", res.Failed)
		}
	})

	// 5. Trash listing, physical purge, shared-object protection, tombstone retention, active-run skip.
	t.Run("trash list and physical purge with shared object and tombstone guards", func(t *testing.T) {
		sharedObj := putObject(strings.Repeat("S", 2048))
		uniqueObj := putObject(strings.Repeat("U", 4096))
		assetObj := putObject(strings.Repeat("A", 1024))
		runningObj := putObject(strings.Repeat("R", 512))

		docSharedA := "doc_psh_a_" + suffix
		docSharedB := "doc_psh_b_" + suffix
		docUnique := "doc_puniq_" + suffix
		docNative := "doc_pnat_" + suffix
		docRunning := "doc_prun_" + suffix

		insertFileDoc(docSharedA, "shared-a.pdf", actorAlice, "human", sharedObj, nil)
		insertFileDoc(docSharedB, "shared-b.pdf", actorAlice, "human", sharedObj, nil)
		insertFileDoc(docUnique, "unique.pdf", actorAlice, "human", uniqueObj, nil)
		insertFileDoc(docRunning, "running.pdf", actorAlice, "human", runningObj, nil)

		zeroSHA := sha256.Sum256([]byte{1, 2, 3})
		zeroSHAHex := hex.EncodeToString(zeroSHA[:])
		assetSHAHex := hex.EncodeToString(assetObj.SHA256[:])
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,'native-notes','blocknote',$3,'human',$3,'human','active')`, docNative, tenantID, actorAlice)
		mustExec(`INSERT INTO document_revisions(id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id)
			VALUES($1,$2,$3,1,$4,repeat('a',64),$5,$6,'[]'::jsonb,$7)`,
			"rev_"+docNative, tenantID, docNative, []byte{1}, []byte{1, 2, 3}, zeroSHAHex, actorAlice)
		mustExec(`INSERT INTO document_bodies(document_id,seq,state,state_vector,asset_ids,thread_ids,last_editor_ids)
			VALUES($1,1,$2,$3,ARRAY[]::text[],ARRAY[]::text[],ARRAY[$4]::text[])`, docNative, []byte{1, 2, 3}, []byte{1}, actorAlice)
		mustExec(`INSERT INTO document_texts(document_id,tenant_id,source_kind,source_id,status,search_text,markdown,markdown_sha256)
			VALUES($1,$2,'native_body','seq:1','ready','hello','hello',$3)`, docNative, tenantID, zeroSHAHex)
		mustExec(`INSERT INTO document_assets(id,tenant_id,document_id,created_by_actor_id,filename,media_type,sha256,size_bytes,content_object_id,status)
			VALUES($1,$2,$3,$4,'pic.png','image/png',$5,$6,$7,'available')`,
			"ast_"+docNative, tenantID, docNative, actorAlice, assetSHAHex, assetObj.Size, assetObj.Key)

		mustExec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,document_id)
			VALUES($1,$2,$3,$4,'document','active',$5)`, "ctx_run_"+suffix, tenantID, actorAgent, agentMgmt, docRunning)

		for _, id := range []string{docSharedA, docUnique, docNative, docRunning} {
			if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: id}); err != nil {
				t.Fatalf("Trash %s: %v", id, err)
			}
		}

		bobTrash, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accBob, TenantID: tenantID, Limit: 20})
		if err != nil {
			t.Fatalf("Bob ListTrash: %v", err)
		}
		if bobTrash.TotalCount != 0 || len(bobTrash.Items) != 0 {
			t.Fatalf("Bob should not see Alice trash: %+v", bobTrash)
		}

		aliceTrash, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accAlice, TenantID: tenantID, Limit: 20})
		if err != nil {
			t.Fatalf("Alice ListTrash: %v", err)
		}
		if aliceTrash.TotalCount < 4 || aliceTrash.SnapshotToken == "" || aliceTrash.LogicalSizeBytes < aliceTrash.TotalSizeBytes {
			t.Fatalf("Alice ListTrash unexpected summary: %+v", aliceTrash)
		}

		purgeRes, err := svc.PurgeTrash(ctx, PurgeTrashInput{
			AccountID:   accAlice,
			TenantID:    tenantID,
			DocumentIDs: []string{docSharedA, docUnique, docNative, docRunning},
		})
		if err != nil {
			t.Fatalf("PurgeTrash: %v", err)
		}
		if purgeRes.PurgedDocuments != 3 || purgeRes.SkippedDocuments != 1 {
			t.Fatalf("PurgeTrash counts=%+v want purged=3 skipped=1", purgeRes)
		}
		wantFreed := uniqueObj.Size + assetObj.Size
		if purgeRes.FreedBytes != wantFreed {
			t.Fatalf("PurgeTrash FreedBytes=%d want %d (sharedObj must NOT be deleted)", purgeRes.FreedBytes, wantFreed)
		}

		if _, headErr := objStore.Head(ctx, sharedObj.Key); headErr != nil {
			t.Fatalf("shared object was erroneously deleted while active docSharedB still references it: %v", headErr)
		}
		if _, headErr := objStore.Head(ctx, uniqueObj.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("unique object still exists after purge: err=%v", headErr)
		}
		if _, headErr := objStore.Head(ctx, assetObj.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("asset object still exists after purge: err=%v", headErr)
		}
		if _, headErr := objStore.Head(ctx, runningObj.Key); headErr != nil {
			t.Fatalf("running doc object should not have been deleted: %v", headErr)
		}

		var purgedAt *time.Time
		if err := pool.QueryRow(ctx, `SELECT purged_at FROM documents WHERE id=$1`, docUnique).Scan(&purgedAt); err != nil {
			t.Fatalf("tombstone query failed: %v", err)
		}
		if purgedAt == nil {
			t.Fatalf("expected purged_at NOT NULL on purged tombstone")
		}
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, DocumentID: docUnique}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("Restore on purged tombstone err=%v want ErrNotFound", err)
		}
		if _, delErr := pool.Exec(ctx, `DELETE FROM documents WHERE id=$1`, docUnique); delErr == nil {
			t.Fatalf("DELETE FROM documents should still be rejected by protect_document_identity()")
		}
		for _, tbl := range []string{"document_bodies", "document_revisions", "document_texts", "document_assets"} {
			var cnt int
			if err := pool.QueryRow(ctx, "SELECT COUNT(*) FROM "+tbl+" WHERE document_id=$1", docNative).Scan(&cnt); err != nil {
				t.Fatalf("count %s: %v", tbl, err)
			}
			if cnt != 0 {
				t.Fatalf("%s still has %d rows for purged docNative", tbl, cnt)
			}
		}

		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docSharedB}); err != nil {
			t.Fatalf("Trash docSharedB: %v", err)
		}
		purgeRes2, err := svc.PurgeTrash(ctx, PurgeTrashInput{
			AccountID:   accAlice,
			TenantID:    tenantID,
			DocumentIDs: []string{docSharedB},
		})
		if err != nil {
			t.Fatalf("PurgeTrash docSharedB: %v", err)
		}
		if purgeRes2.PurgedDocuments != 1 || purgeRes2.FreedBytes != sharedObj.Size {
			t.Fatalf("PurgeTrash docSharedB=%+v want purged=1 freed=%d", purgeRes2, sharedObj.Size)
		}
		if _, headErr := objStore.Head(ctx, sharedObj.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("shared object should now be deleted after last reference purged: err=%v", headErr)
		}
	})

	// 6. [P0-1] Dual-connection barrier using pg_locks verification + suspended wiki duplicate ban.
	t.Run("P0-1 object key republication vs purge GC barrier and suspended wiki duplicate ban", func(t *testing.T) {
		putDeterministicWikiObj := func(markdown []byte) artifactstore.Object {
			t.Helper()
			digest := sha256.Sum256(markdown)
			shaHex := hex.EncodeToString(digest[:])
			key := stableCreateID("object_", "wiki_page", tenantID, shaHex)
			obj, _, putErr := objStore.PutIfAbsent(ctx, key, bytes.NewReader(markdown), int64(len(markdown)), digest)
			if putErr != nil {
				t.Fatalf("PutIfAbsent %s: %v", key, putErr)
			}
			return obj
		}
		readObjectBytes := func(key string) []byte {
			t.Helper()
			rc, openErr := objStore.Open(ctx, key)
			if openErr != nil {
				t.Fatalf("objStore.Open(%s): %v", key, openErr)
			}
			defer rc.Close()
			data, readErr := io.ReadAll(rc)
			if readErr != nil {
				t.Fatalf("read %s: %v", key, readErr)
			}
			return data
		}

		// Interleaving A: Purge GC pauses BEFORE locking key K; Companion publishes K and commits.
		contentA := []byte("# Race Interleaving A " + suffix + "\n")
		objA := putDeterministicWikiObj(contentA)
		docRaceA := "doc_race_a_" + suffix
		insertFileDoc(docRaceA, "race-a.md", actorAlice, "human", objA, nil)
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docRaceA}); err != nil {
			t.Fatalf("Trash docRaceA: %v", err)
		}

		enteredBeforeLock := make(chan struct{})
		releaseBeforeLock := make(chan struct{})
		svcBarrierA := NewWithObjectStore(pool, objStore)
		svcBarrierA.testHooks.beforePurgeGCLock = func(key string) {
			if key == objA.Key {
				close(enteredBeforeLock)
				<-releaseBeforeLock
			}
		}

		purgeDoneA := make(chan struct {
			res PurgeTrashResult
			err error
		}, 1)
		go func() {
			res, pErr := svcBarrierA.PurgeTrash(ctx, PurgeTrashInput{
				AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docRaceA},
			})
			purgeDoneA <- struct {
				res PurgeTrashResult
				err error
			}{res, pErr}
		}()

		<-enteredBeforeLock
		if err := svc.ApplyCompanionWikiPages(ctx, tenantID, accAlice, []CompanionWikiPageWrite{
			{PageKey: "notes/race-a.md", Markdown: contentA},
		}); err != nil {
			close(releaseBeforeLock)
			t.Fatalf("ApplyCompanionWikiPages interleaving A: %v", err)
		}
		close(releaseBeforeLock)
		outA := <-purgeDoneA
		if outA.err != nil {
			t.Fatalf("PurgeTrash interleaving A: %v", outA.err)
		}
		if outA.res.FreedBytes != 0 {
			t.Fatalf("interleaving A FreedBytes=%d want 0 (object republished by wiki)", outA.res.FreedBytes)
		}
		if got := readObjectBytes(objA.Key); !bytes.Equal(got, contentA) {
			t.Fatalf("interleaving A object corrupted or missing: got=%q want=%q", got, contentA)
		}

		// Interleaving B: Purge GC acquires artifact-object|K2 and pauses right before disk delete;
		// verify via pg_locks that Companion is genuinely blocked on the advisory lock before releasing GC.
		contentB := []byte("# Race Interleaving B " + suffix + "\n")
		objB := putDeterministicWikiObj(contentB)
		docRaceB := "doc_race_b_" + suffix
		insertFileDoc(docRaceB, "race-b.md", actorAlice, "human", objB, nil)
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docRaceB}); err != nil {
			t.Fatalf("Trash docRaceB: %v", err)
		}

		enteredBeforeDelete := make(chan struct{})
		releaseBeforeDelete := make(chan struct{})
		svcBarrierB := NewWithObjectStore(pool, objStore)
		svcBarrierB.testHooks.beforePurgeGCDelete = func(key string) {
			if key == objB.Key {
				close(enteredBeforeDelete)
				<-releaseBeforeDelete
			}
		}

		purgeDoneB := make(chan struct {
			res PurgeTrashResult
			err error
		}, 1)
		go func() {
			res, pErr := svcBarrierB.PurgeTrash(ctx, PurgeTrashInput{
				AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docRaceB},
			})
			purgeDoneB <- struct {
				res PurgeTrashResult
				err error
			}{res, pErr}
		}()

		<-enteredBeforeDelete
		wikiDoneB := make(chan error, 1)
		go func() {
			wikiDoneB <- svc.ApplyCompanionWikiPages(ctx, tenantID, accAlice, []CompanionWikiPageWrite{
				{PageKey: "notes/race-b.md", Markdown: contentB},
			})
		}()
		// Deterministic pg_locks barrier: wait until Companion's backend is actively NOT granted on artifact-object|K2.
		if waitErr := waitForAdvisoryLockWaiter(ctx, pool, "artifact-object|"+objB.Key, 5*time.Second); waitErr != nil {
			close(releaseBeforeDelete)
			t.Fatalf("pg_locks barrier failed: %v", waitErr)
		}
		select {
		case err := <-wikiDoneB:
			close(releaseBeforeDelete)
			t.Fatalf("Companion unexpectedly finished before GC released artifact-object lock: err=%v", err)
		default:
		}
		close(releaseBeforeDelete)

		outB := <-purgeDoneB
		if outB.err != nil {
			t.Fatalf("PurgeTrash interleaving B: %v", outB.err)
		}
		if err := <-wikiDoneB; err != nil {
			t.Fatalf("ApplyCompanionWikiPages interleaving B: %v", err)
		}
		if got := readObjectBytes(objB.Key); !bytes.Equal(got, contentB) {
			t.Fatalf("interleaving B object missing after concurrent GC+republish: got=%q want=%q", got, contentB)
		}

		var wikiDocID string
		if err := pool.QueryRow(ctx, `
			SELECT document_id FROM document_wiki_pages
			WHERE tenant_id=$1 AND wiki_id=$2 AND page_key='notes/race-a.md'
		`, tenantID, wikiID).Scan(&wikiDocID); err != nil {
			t.Fatalf("find wiki doc: %v", err)
		}
		if err := svc.ApplyCompanionWikiPages(ctx, tenantID, accAlice, []CompanionWikiPageWrite{
			{PageKey: "notes/race-a.md", Deleted: true},
		}); err != nil {
			t.Fatalf("suspend wiki page: %v", err)
		}
		gotDoc, err := svc.Get(ctx, accAlice, wikiDocID)
		if err != nil {
			t.Fatalf("Get suspended wiki doc: %v", err)
		}
		if gotDoc.Capabilities.Duplicate || gotDoc.Capabilities.Delete || gotDoc.Capabilities.CanRestore {
			t.Fatalf("suspended wiki doc capabilities=%+v want Duplicate=false Delete=false CanRestore=false", gotDoc.Capabilities)
		}
		if _, err := svc.Duplicate(ctx, DuplicateDocumentInput{AccountID: accAlice, DocumentID: wikiDocID}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("Duplicate suspended wiki doc err=%v want ErrNotFound", err)
		}
	})

	// 7. Dual concurrent PurgeTrash and concurrent Restore vs PurgeTrash.
	t.Run("concurrent dual purge and restore vs purge", func(t *testing.T) {
		objDual := putObject(strings.Repeat("D", 1500))
		docDual := "doc_dual_" + suffix
		insertFileDoc(docDual, "dual.pdf", actorAlice, "human", objDual, nil)
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docDual}); err != nil {
			t.Fatalf("Trash docDual: %v", err)
		}

		start := make(chan struct{})
		var wg sync.WaitGroup
		results := make([]PurgeTrashResult, 2)
		errs := make([]error, 2)
		for i := 0; i < 2; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				results[idx], errs[idx] = svc.PurgeTrash(ctx, PurgeTrashInput{
					AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docDual},
				})
			}(i)
		}
		close(start)
		wg.Wait()
		if errs[0] != nil || errs[1] != nil {
			t.Fatalf("dual purge errs=%v", errs)
		}
		if results[0].PurgedDocuments+results[1].PurgedDocuments != 1 {
			t.Fatalf("dual purge counts=%+v want sum=1", results)
		}
		if results[0].FreedBytes+results[1].FreedBytes != objDual.Size {
			t.Fatalf("dual purge freed=%d+%d want %d", results[0].FreedBytes, results[1].FreedBytes, objDual.Size)
		}
		if _, headErr := objStore.Head(ctx, objDual.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("dual purged object still exists: err=%v", headErr)
		}

		objRace := putObject(strings.Repeat("E", 900))
		docRace := "doc_rest_purge_" + suffix
		insertFileDoc(docRace, "restore-vs-purge.pdf", actorAlice, "human", objRace, nil)
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docRace}); err != nil {
			t.Fatalf("Trash docRace: %v", err)
		}
		start2 := make(chan struct{})
		var restoreErr, purgeErr error
		var purgeRes PurgeTrashResult
		var wg2 sync.WaitGroup
		wg2.Add(2)
		go func() {
			defer wg2.Done()
			<-start2
			restoreErr = svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, DocumentID: docRace})
		}()
		go func() {
			defer wg2.Done()
			<-start2
			purgeRes, purgeErr = svc.PurgeTrash(ctx, PurgeTrashInput{
				AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docRace},
			})
		}()
		close(start2)
		wg2.Wait()
		if purgeErr != nil {
			t.Fatalf("concurrent purgeErr=%v", purgeErr)
		}
		var finalStatus string
		var finalPurgedAt *time.Time
		if err := pool.QueryRow(ctx, `SELECT status, purged_at FROM documents WHERE id=$1`, docRace).Scan(&finalStatus, &finalPurgedAt); err != nil {
			t.Fatalf("query final state: %v", err)
		}
		if restoreErr == nil {
			if finalStatus != "active" || finalPurgedAt != nil || purgeRes.PurgedDocuments != 0 {
				t.Fatalf("restore won but state inconsistent: status=%s purgedAt=%v purgeRes=%+v", finalStatus, finalPurgedAt, purgeRes)
			}
			if _, headErr := objStore.Head(ctx, objRace.Key); headErr != nil {
				t.Fatalf("restore won but object missing: %v", headErr)
			}
		} else {
			if !errors.Is(restoreErr, ErrNotFound) || finalStatus != "trashed" || finalPurgedAt == nil || purgeRes.PurgedDocuments != 1 {
				t.Fatalf("purge won but state inconsistent: restoreErr=%v status=%s purgedAt=%v purgeRes=%+v", restoreErr, finalStatus, finalPurgedAt, purgeRes)
			}
			if _, headErr := objStore.Head(ctx, objRace.Key); !errors.Is(headErr, os.ErrNotExist) {
				t.Fatalf("purge won but object still exists: err=%v", headErr)
			}
		}
	})

	// 8. [P1-2] In-flight document_assets upload lease skips purge until expired.
	t.Run("P1-2 active asset upload lease skips purge until lease expires", func(t *testing.T) {
		docLease := "doc_lease_" + suffix
		leaseObj := putObject(strings.Repeat("L", 777))
		leaseSHAHex := hex.EncodeToString(leaseObj.SHA256[:])
		tokenHash := sha256.Sum256([]byte("lease-token-" + suffix))
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,'uploading-doc','blocknote',$3,'human',$3,'human','active')`, docLease, tenantID, actorAlice)
		mustExec(`INSERT INTO document_assets(
			id,tenant_id,document_id,created_by_actor_id,filename,media_type,sha256,size_bytes,content_object_id,status,
			upload_attempt_count,upload_attempt_id,upload_lease_token_hash,upload_lease_expires_at,upload_started_at
		) VALUES($1,$2,$3,$4,'upload.bin','application/octet-stream',$5,$6,$7,'planned',1,'att_1',$8,clock_timestamp()+interval '5 minutes',clock_timestamp())`,
			"ast_lease_"+suffix, tenantID, docLease, actorAlice, leaseSHAHex, leaseObj.Size, leaseObj.Key, tokenHash[:])

		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docLease}); err != nil {
			t.Fatalf("Trash docLease: %v", err)
		}
		res1, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docLease}})
		if err != nil {
			t.Fatalf("PurgeTrash with active lease: %v", err)
		}
		if res1.PurgedDocuments != 0 || res1.SkippedDocuments != 1 || res1.FreedBytes != 0 {
			t.Fatalf("active lease purge=%+v want purged=0 skipped=1 freed=0", res1)
		}
		if _, headErr := objStore.Head(ctx, leaseObj.Key); headErr != nil {
			t.Fatalf("active lease object should still exist: %v", headErr)
		}

		mustExec(`UPDATE document_assets SET upload_lease_expires_at = clock_timestamp() - interval '1 minute' WHERE id=$1`, "ast_lease_"+suffix)
		res2, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docLease}})
		if err != nil {
			t.Fatalf("PurgeTrash after lease expired: %v", err)
		}
		if res2.PurgedDocuments != 1 || res2.SkippedDocuments != 0 || res2.FreedBytes != leaseObj.Size {
			t.Fatalf("expired lease purge=%+v want purged=1 skipped=0 freed=%d", res2, leaseObj.Size)
		}
		if _, headErr := objStore.Head(ctx, leaseObj.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("expired lease object still exists: err=%v", headErr)
		}
	})

	// 9. [P1-1 & P1-4] Persistent GC queue retry, next_attempt_at scheduling, and periodic sweep takeover.
	t.Run("P1-1 and P1-4 persistent GC queue retry, next_attempt_at guard, and periodic sweep", func(t *testing.T) {
		flaky := &failingDeleteObjectStore{ObjectStore: objStore}
		flaky.failDelete.Store(true)
		flakySvc := NewWithObjectStore(pool, flaky)

		objFlaky := putObject(strings.Repeat("F", 1234))
		docFlaky := "doc_flaky_" + suffix
		insertFileDoc(docFlaky, "flaky.pdf", actorAlice, "human", objFlaky, nil)
		if err := flakySvc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docFlaky}); err != nil {
			t.Fatalf("Trash docFlaky: %v", err)
		}
		res, err := flakySvc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docFlaky}})
		if err != nil {
			t.Fatalf("PurgeTrash with flaky store: %v", err)
		}
		if res.PurgedDocuments != 1 || res.FreedBytes != 0 {
			t.Fatalf("flaky PurgeTrash=%+v want purged=1 freed=0 (physical delete failed)", res)
		}
		var attempts int
		var lastErr string
		if err := pool.QueryRow(ctx, `SELECT attempts, COALESCE(last_error,'') FROM document_purge_object_gc WHERE object_key=$1`, objFlaky.Key).Scan(&attempts, &lastErr); err != nil {
			t.Fatalf("query persistent GC row: %v", err)
		}
		if attempts < 1 || !strings.Contains(lastErr, "injected disk delete failure") {
			t.Fatalf("GC row attempts=%d lastErr=%q want >=1 and injected error", attempts, lastErr)
		}

		// Simulate River job discarded/absent while next_attempt_at is still in the future.
		mustExec(`DELETE FROM river_job WHERE kind=$1 AND args->>'object_key'=$2`, documentPurgeObjectGCKind, objFlaky.Key)
		flaky.failDelete.Store(false)

		// Worker must honor next_attempt_at and snooze rather than running early.
		worker := &documentPurgeObjectGCWorker{service: flakySvc}
		workErr := worker.Work(ctx, &river.Job[DocumentPurgeObjectGCArgs]{Args: DocumentPurgeObjectGCArgs{ObjectKey: objFlaky.Key}})
		if workErr == nil || !strings.Contains(workErr.Error(), "JobSnooze") {
			t.Fatalf("worker before next_attempt_at err=%v want JobSnooze", workErr)
		}
		// Periodic sweep also respects next_attempt_at and does not reclaim premature rows.
		if _, err := flakySvc.RunPurgedObjectGCSweepOnce(ctx); err != nil {
			t.Fatalf("RunPurgedObjectGCSweepOnce premature: %v", err)
		}
		if _, headErr := objStore.Head(ctx, objFlaky.Key); headErr != nil {
			t.Fatalf("premature sweep deleted object before next_attempt_at: %v", headErr)
		}

		// Once next_attempt_at becomes due, periodic sweep reclaims even with zero River jobs left.
		mustExec(`UPDATE document_purge_object_gc SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE object_key=$1`, objFlaky.Key)
		if _, err := flakySvc.RunPurgedObjectGCSweepOnce(ctx); err != nil {
			t.Fatalf("RunPurgedObjectGCSweepOnce due: %v", err)
		}
		var remaining int
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_purge_object_gc WHERE object_key=$1`, objFlaky.Key).Scan(&remaining); err != nil {
			t.Fatalf("count remaining GC row: %v", err)
		}
		if remaining != 0 {
			t.Fatalf("GC row still present after periodic sweep: %d", remaining)
		}
		if _, headErr := objStore.Head(ctx, objFlaky.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("object still on disk after periodic sweep: %v", headErr)
		}
	})

	// 10. [P1-3] Purge cleans document_version-anchored comment threads without constraint violation.
	t.Run("P1-3 purge cleans document_version anchored comment threads without constraint violation", func(t *testing.T) {
		objCmt := putObject(strings.Repeat("C", 640))
		docCmt := "doc_cmt_" + suffix
		verID := insertFileDoc(docCmt, "commented.pdf", actorAlice, "human", objCmt, nil)
		threadID := "thr_" + suffix
		cmtParent := "cmt_p_" + suffix
		cmtReply := "cmt_r_" + suffix
		mustExec(`INSERT INTO room_document_comment_threads(
			id,tenant_id,document_id,current_anchor_id,anchor_status,created_by_actor_id,
			anchor_kind,anchor_document_version_id,anchor_quoted_text,anchor_block_id,
			anchor_context_before,anchor_context_after,anchor_version_number,anchor_created_by_actor_id
		) VALUES($1,$2,$3,'anc_1','attached',$4,'document_version',$5,'page 1','','','',1,$4)`,
			threadID, tenantID, docCmt, actorAlice, verID)
		mustExec(`INSERT INTO room_document_comments(
			id,tenant_id,document_id,thread_id,parent_comment_id,author_actor_id,body,segments
		) VALUES
			($1,$2,$3,$4,NULL,$5,'top comment','[{"type":"text","text":"top comment"}]'::jsonb),
			($6,$2,$3,$4,$1,$5,'reply comment','[{"type":"text","text":"reply comment"}]'::jsonb)`,
			cmtParent, tenantID, docCmt, threadID, actorAlice, cmtReply)
		mustExec(`INSERT INTO room_document_comment_reactions(
			tenant_id,document_id,thread_id,comment_id,actor_id,emoji
		) VALUES($1,$2,$3,$4,$5,'thumbs_up')`,
			tenantID, docCmt, threadID, cmtParent, actorAlice)

		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docCmt}); err != nil {
			t.Fatalf("Trash docCmt: %v", err)
		}
		res, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docCmt}})
		if err != nil {
			t.Fatalf("PurgeTrash commented doc: %v", err)
		}
		if res.PurgedDocuments != 1 || res.FreedBytes != objCmt.Size {
			t.Fatalf("PurgeTrash commented doc=%+v want purged=1 freed=%d", res, objCmt.Size)
		}
		for _, tbl := range []string{"room_document_comment_reactions", "room_document_comments", "room_document_comment_threads", "document_versions"} {
			var cnt int
			if err := pool.QueryRow(ctx, "SELECT COUNT(*) FROM "+tbl+" WHERE document_id=$1", docCmt).Scan(&cnt); err != nil {
				t.Fatalf("count %s: %v", tbl, err)
			}
			if cnt != 0 {
				t.Fatalf("%s still has %d rows for purged docCmt", tbl, cnt)
			}
		}
		if _, headErr := objStore.Head(ctx, objCmt.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("commented doc object still on disk: %v", headErr)
		}
	})

	// 11. [P1-4] Recursive delete of /A containing /A/X when root /X already exists (personal & shared).
	t.Run("P1-4 recursive delete avoids unique name collision with root sibling folder", func(t *testing.T) {
		rootX, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "CollisionX"})
		if err != nil {
			t.Fatalf("CreateFolder rootX: %v", err)
		}
		rootA, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "CollisionA"})
		if err != nil {
			t.Fatalf("CreateFolder rootA: %v", err)
		}
		subX, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "CollisionX", ParentID: &rootA.ID})
		if err != nil {
			t.Fatalf("CreateFolder subX: %v", err)
		}
		subDeep, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "Deep", ParentID: &subX.ID})
		if err != nil {
			t.Fatalf("CreateFolder subDeep: %v", err)
		}
		docA1 := "doc_col_a1_" + suffix
		docA2 := "doc_col_a2_" + suffix
		insertFileDoc(docA1, "col-a1.pdf", actorAlice, "human", putObject("a1"), &subX.ID)
		insertFileDoc(docA2, "col-a2.pdf", actorAlice, "human", putObject("a2"), &subDeep.ID)

		delRes, err := svc.DeleteFolderWithResult(ctx, DeleteFolderInput{
			AccountID: accAlice, TenantID: tenantID, PlacementID: rootA.ID, Recursive: true,
		})
		if err != nil {
			t.Fatalf("personal recursive delete with /X + /A/X collision failed: %v", err)
		}
		if delRes.DeletedFolders != 3 || delRes.TrashedDocuments != 2 || len(delRes.TrashedDocumentIDs) != 2 {
			t.Fatalf("personal collision delRes=%+v want folders=3 trashed=2", delRes)
		}
		var rootXActive int
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_placements WHERE id=$1 AND deleted_at IS NULL`, rootX.ID).Scan(&rootXActive); err != nil || rootXActive != 1 {
			t.Fatalf("rootX should remain active: count=%d err=%v", rootXActive, err)
		}

		sRootX, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "SharedColX"})
		if err != nil {
			t.Fatalf("CreateSharedFolder sRootX: %v", err)
		}
		sRootA, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "SharedColA"})
		if err != nil {
			t.Fatalf("CreateSharedFolder sRootA: %v", err)
		}
		sSubX, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "SharedColX", ParentID: &sRootA.ID})
		if err != nil {
			t.Fatalf("CreateSharedFolder sSubX: %v", err)
		}
		docShDel := "doc_shcol_del_" + suffix
		docShKeep := "doc_shcol_keep_" + suffix
		insertFileDoc(docShDel, "sh-del.pdf", actorAgent, "agent", putObject("shdel"), nil)
		insertFileDoc(docShKeep, "sh-keep.pdf", actorBob, "human", putObject("shkeep"), nil)
		mustExec(`INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version)
			VALUES($1,$2,$3,$4,'viewer','active',$5,1)`, "col_shkeep_"+suffix, tenantID, docShKeep, actorAlice, actorBob)
		for _, id := range []string{docShDel, docShKeep} {
			if _, err := svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{AccountID: accAlice, TenantID: tenantID, DocumentID: id, ParentID: &sSubX.ID}); err != nil {
				t.Fatalf("MoveSharedDocument %s: %v", id, err)
			}
		}

		sDelRes, err := svc.DeleteSharedFolderWithResult(ctx, DeleteSharedFolderInput{
			AccountID: accAlice, TenantID: tenantID, FolderID: sRootA.ID, Recursive: true, Mode: SharedFolderDeleteIncludeDeletableDocuments,
		})
		if err != nil {
			t.Fatalf("shared recursive delete with /X + /A/X collision failed: %v", err)
		}
		if sDelRes.DeletedFolders != 2 || sDelRes.TrashedDocuments != 1 || sDelRes.KeptDocuments != 1 {
			t.Fatalf("shared collision delRes=%+v want folders=2 trashed=1 kept=1", sDelRes)
		}
		if len(sDelRes.TrashedDocumentIDs) != 1 || sDelRes.TrashedDocumentIDs[0] != docShDel {
			t.Fatalf("shared collision TrashedDocumentIDs=%v want [%s]", sDelRes.TrashedDocumentIDs, docShDel)
		}
		var sRootXActive int
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_placements WHERE id=$1 AND deleted_at IS NULL`, sRootX.ID).Scan(&sRootXActive); err != nil || sRootXActive != 1 {
			t.Fatalf("sRootX should remain active: count=%d err=%v", sRootXActive, err)
		}
	})

	// 12. [P1-3, P1-5, P2-3, P2-4] Target generation guard, snapshot conflict, and reclaimable accuracy.
	t.Run("P1-3 P1-5 P2-3 P2-4 target generation guard snapshot guard and reclaimable accuracy", func(t *testing.T) {
		objDup := putObject(strings.Repeat("Q", 1000))
		objSharedActive := putObject(strings.Repeat("W", 2000))
		objProtected := putObject(strings.Repeat("P", 3000))
		docT1 := "doc_bob_t1_" + suffix
		docT2 := "doc_bob_t2_" + suffix
		docT3 := "doc_bob_t3_" + suffix
		docActive := "doc_bob_act_" + suffix
		docProtected := "doc_bob_prot_" + suffix
		docPlannedAsset := "doc_bob_plan_" + suffix
		docLate := "doc_bob_late_" + suffix

		insertFileDoc(docT1, "t1.pdf", actorBob, "human", objDup, nil)
		insertFileDoc(docT2, "t2.pdf", actorBob, "human", objDup, nil)
		insertFileDoc(docT3, "t3.pdf", actorBob, "human", objSharedActive, nil)
		insertFileDoc(docActive, "act.pdf", actorBob, "human", objSharedActive, nil)
		insertFileDoc(docProtected, "prot.pdf", actorBob, "human", objProtected, nil)
		insertFileDoc(docLate, "late.pdf", actorBob, "human", putObject(strings.Repeat("Z", 500)), nil)

		// docProtected is tied to an active execution context -> excluded from reclaimable TotalSizeBytes.
		mustExec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,document_id)
			VALUES($1,$2,$3,$4,'document','active',$5)`, "ctx_bob_prot_"+suffix, tenantID, actorBobAgent, bobAgentMgmt, docProtected)

		// docPlannedAsset has an un-uploaded 'planned' asset (5000 bytes never written to disk) -> excluded from both sizes.
		plannedSHA := hex.EncodeToString(sha256.New().Sum(nil))
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,'planned-only','blocknote',$3,'human',$3,'human','active')`, docPlannedAsset, tenantID, actorBob)
		mustExec(`INSERT INTO document_assets(id,tenant_id,document_id,created_by_actor_id,filename,media_type,sha256,size_bytes,content_object_id,status)
			VALUES($1,$2,$3,$4,'unloaded.png','image/png',$5,5000,'object_00000000000000000000000000000001','planned')`,
			"ast_plan_"+suffix, tenantID, docPlannedAsset, actorBob, plannedSHA)

		for _, id := range []string{docT1, docT2, docT3, docProtected, docPlannedAsset} {
			if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accBob, DocumentID: id}); err != nil {
				t.Fatalf("Bob Trash %s: %v", id, err)
			}
		}

		page1, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accBob, TenantID: tenantID, Limit: 20})
		if err != nil {
			t.Fatalf("Bob ListTrash: %v", err)
		}
		// Reclaimable: only objDup counted once (1000); objSharedActive excluded (active doc),
		// objProtected excluded (active context), planned asset excluded (not stored/available).
		// Logical: 1000 + 1000 + 2000 + 3000 + 0 = 7000.
		if page1.TotalCount != 5 || page1.TotalSizeBytes != 1000 || page1.LogicalSizeBytes != 7000 {
			t.Fatalf("Bob ListTrash sizes=(count=%d reclaimable=%d logical=%d) want (5, 1000, 7000)",
				page1.TotalCount, page1.TotalSizeBytes, page1.LogicalSizeBytes)
		}

		// [P1-3] Generation check on selective purge: capture docT1's first trashed_at,
		// then restore and re-trash docT1 so its trashed_at advances.
		var docT1FirstTrashedAt time.Time
		for _, item := range page1.Items {
			if item.ID == docT1 {
				docT1FirstTrashedAt = item.TrashedAt
			}
		}
		if docT1FirstTrashedAt.IsZero() {
			t.Fatalf("docT1 missing from page1")
		}
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accBob, DocumentID: docT1}); err != nil {
			t.Fatalf("Restore docT1: %v", err)
		}
		time.Sleep(5 * time.Millisecond)
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accBob, DocumentID: docT1}); err != nil {
			t.Fatalf("Re-Trash docT1: %v", err)
		}
		if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
			AccountID:      accBob,
			TenantID:       tenantID,
			TargetsPresent: true,
			Targets:        []PurgeTrashTarget{{DocumentID: docT1, ExpectedTrashedAt: docT1FirstTrashedAt}},
		}); !errors.Is(err, ErrTrashSnapshotChanged) {
			t.Fatalf("selective PurgeTrash with stale trashed_at err=%v want ErrTrashSnapshotChanged", err)
		}

		// Refresh list and verify fresh target succeeds, and stale snapshot_token still blocks purge_all.
		pageMid, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accBob, TenantID: tenantID, Limit: 20})
		if err != nil {
			t.Fatalf("Bob ListTrash mid: %v", err)
		}
		staleToken := pageMid.SnapshotToken
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accBob, DocumentID: docLate}); err != nil {
			t.Fatalf("Bob Trash docLate: %v", err)
		}
		if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
			AccountID: accBob, TenantID: tenantID, PurgeAll: true, ExpectedSnapshotToken: staleToken,
		}); !errors.Is(err, ErrTrashSnapshotChanged) {
			t.Fatalf("PurgeTrash with stale snapshot err=%v want ErrTrashSnapshotChanged", err)
		}

		page2, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accBob, TenantID: tenantID, Limit: 20})
		if err != nil {
			t.Fatalf("Bob ListTrash refreshed: %v", err)
		}
		var docT1FreshAt time.Time
		for _, item := range page2.Items {
			if item.ID == docT1 {
				docT1FreshAt = item.TrashedAt
			}
		}
		selRes, err := svc.PurgeTrash(ctx, PurgeTrashInput{
			AccountID:      accBob,
			TenantID:       tenantID,
			TargetsPresent: true,
			Targets:        []PurgeTrashTarget{{DocumentID: docT1, ExpectedTrashedAt: docT1FreshAt}},
		})
		if err != nil || selRes.PurgedDocuments != 1 {
			t.Fatalf("selective PurgeTrash fresh target=(%+v, %v) want purged=1", selRes, err)
		}

		page3, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accBob, TenantID: tenantID, Limit: 20})
		if err != nil {
			t.Fatalf("Bob ListTrash page3: %v", err)
		}
		emptyRes, err := svc.PurgeTrash(ctx, PurgeTrashInput{
			AccountID: accBob, TenantID: tenantID, PurgeAll: true, ExpectedSnapshotToken: page3.SnapshotToken,
		})
		if err != nil {
			t.Fatalf("PurgeTrash with fresh snapshot: %v", err)
		}
		// Remaining 5 docs: docT2, docT3, docPlannedAsset, docLate purged (4), docProtected skipped (1).
		if emptyRes.PurgedDocuments != 4 || emptyRes.SkippedDocuments != 1 || emptyRes.FreedBytes != 1500 {
			t.Fatalf("emptyRes=%+v want purged=4 skipped=1 freed=1500", emptyRes)
		}
		if _, headErr := objStore.Head(ctx, objSharedActive.Key); headErr != nil {
			t.Fatalf("active-referenced object should still exist: %v", headErr)
		}
	})

	// 13. [P1-6] Deactivated enterprise member, proxy-provisioned Agent owner isolation, non-owner manager can_restore=false.
	t.Run("P1-6 deactivated member proxy agent isolation and manager can_restore=false", func(t *testing.T) {
		orgID := "org_" + suffix
		mustExec(`INSERT INTO enterprise_organizations(id,tenant_id,slug,display_name,status)
			VALUES($1,$2,$3,'Test Org','active')`, orgID, tenantID, "org-"+strings.ReplaceAll(suffix, "_", "-"))
		docCharlie := "doc_charlie_" + suffix
		insertFileDoc(docCharlie, "charlie.pdf", actorCharlie, "human", putObject("charlie"), nil)
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accCharlie, DocumentID: docCharlie}); err != nil {
			t.Fatalf("active Charlie Trash: %v", err)
		}
		mustExec(`INSERT INTO enterprise_memberships(id,org_id,tenant_id,account_id,actor_id,role,status,seat_occupied,offboarded_at)
			VALUES($1,$2,$3,$4,$5,'member','offboarded',false,now())`,
			"mem_off_"+suffix, orgID, tenantID, accCharlie, actorCharlie)

		if _, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accCharlie, TenantID: tenantID, Limit: 20}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("offboarded member ListTrash err=%v want ErrNotFound", err)
		}
		if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accCharlie, TenantID: tenantID, DocumentIDs: []string{docCharlie}}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("offboarded member PurgeTrash err=%v want ErrNotFound", err)
		}
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accCharlie, DocumentID: docCharlie}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("offboarded member Restore err=%v want ErrNotFound", err)
		}

		docBobAnotherMe := "doc_bob_am_" + suffix
		insertFileDoc(docBobAnotherMe, "bob-anotherme.pdf", actorBobAgent, "agent", putObject("anotherme"), nil)
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docBobAnotherMe}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("provisioning admin Alice Trash(bobAnotherMe) err=%v want ErrNotFound", err)
		}
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accBob, DocumentID: docBobAnotherMe}); err != nil {
			t.Fatalf("Bob Trash(bobAnotherMe): %v", err)
		}
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, DocumentID: docBobAnotherMe}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("provisioning admin Alice Restore(bobAnotherMe) err=%v want ErrNotFound", err)
		}
		aliceTrash, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accAlice, TenantID: tenantID, Limit: 100})
		if err != nil {
			t.Fatalf("Alice ListTrash: %v", err)
		}
		for _, item := range aliceTrash.Items {
			if item.ID == docBobAnotherMe {
				t.Fatalf("Alice ListTrash leaked Bob's AnotherMe document %s", docBobAnotherMe)
			}
		}
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accBob, DocumentID: docBobAnotherMe}); err != nil {
			t.Fatalf("Bob Restore(bobAnotherMe): %v", err)
		}

		docManaged := "doc_mgr_" + suffix
		insertFileDoc(docManaged, "managed-spec.pdf", actorAlice, "human", putObject("managed"), nil)
		mustExec(`INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version)
			VALUES($1,$2,$3,$4,'manager','active',$5,1)`, "col_mgr_"+suffix, tenantID, docManaged, actorBob, actorAlice)

		gotAsMgr, err := svc.Get(ctx, accBob, docManaged)
		if err != nil {
			t.Fatalf("Bob Get(docManaged): %v", err)
		}
		if !gotAsMgr.Capabilities.Delete || gotAsMgr.Capabilities.CanRestore {
			t.Fatalf("manager Get capabilities=%+v want Delete=true CanRestore=false", gotAsMgr.Capabilities)
		}
		bobShared, err := svc.GetSharedTree(ctx, accBob, tenantID)
		if err != nil {
			t.Fatalf("Bob GetSharedTree: %v", err)
		}
		foundMgrNode := false
		for _, node := range bobShared {
			if node.DocumentID == docManaged {
				foundMgrNode = true
				if node.Document == nil || !node.Document.Capabilities.Delete || node.Document.Capabilities.CanRestore {
					t.Fatalf("manager SharedTree capabilities=%+v want Delete=true CanRestore=false", node.Document)
				}
			}
		}
		if !foundMgrNode {
			t.Fatalf("docManaged not found in Bob's SharedTree")
		}
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accBob, DocumentID: docManaged}); err != nil {
			t.Fatalf("manager Bob Trash(docManaged): %v", err)
		}
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accBob, DocumentID: docManaged}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("non-owner manager Restore err=%v want ErrNotFound", err)
		}
		bobPurgeRes, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accBob, TenantID: tenantID, DocumentIDs: []string{docManaged}})
		if err != nil {
			t.Fatalf("manager Bob PurgeTrash: %v", err)
		}
		if bobPurgeRes.PurgedDocuments != 0 {
			t.Fatalf("non-owner manager should not purge owner's trashed doc: %+v", bobPurgeRes)
		}
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, DocumentID: docManaged}); err != nil {
			t.Fatalf("owner Alice Restore(docManaged): %v", err)
		}
	})

	// 14. [P2-7] Real messagecreation.Persist write path keeps historical message attachment available=false after Purge,
	// and legacy malformed/overflow JSONB degrades safely.
	t.Run("P2-7 real messagecreation write path preserves attachment metadata as available=false after purge", func(t *testing.T) {
		objMsg := putObject(strings.Repeat("M", 321))
		shaHex := hex.EncodeToString(objMsg.SHA256[:])
		docMsg := "doc_msg_" + suffix
		verID := insertFileDoc(docMsg, "report.pdf", actorAlice, "human", objMsg, nil)
		roomID := "room_msg_" + suffix
		msgID := "msg_" + suffix
		mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'MsgRoom',$3)`, roomID, tenantID, actorAlice)
		mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES($1,$2,$3,'owner',$3)`, roomID, tenantID, actorAlice)
		mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,role,status)
			VALUES($1,$2,$3,'room',$4,'editor','active')`, "bind_msg_"+suffix, tenantID, docMsg, roomID)

		content, err := messagecreation.Normalize([]messagecreation.Segment{
			{Type: "text", Content: "See attached report"},
			{Type: "file", Content: "report.pdf", DocumentID: docMsg, DocumentVersionID: verID},
		})
		if err != nil {
			t.Fatalf("messagecreation.Normalize: %v", err)
		}
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin messagecreation tx: %v", err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if _, err := messagecreation.Persist(ctx, store.New(tx), messagecreation.Draft{
			ID:                   msgID,
			TenantID:             tenantID,
			RoomID:               roomID,
			Author:               store.Actor{ID: actorAlice, TenantID: tenantID, Kind: "human", DisplayName: "Alice", AccountID: pgtype.Text{String: accAlice, Valid: true}},
			Content:              content,
			AttachmentVersionIDs: []string{verID},
			AttachmentRule:       messagecreation.FileAttachments,
			Validated:            true,
		}); err != nil {
			t.Fatalf("messagecreation.Persist: %v", err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatalf("commit messagecreation tx: %v", err)
		}

		queries := store.New(pool)
		rowsActive, err := queries.ListMessageAttachments(ctx, []string{msgID})
		if err != nil || len(rowsActive) != 1 || !rowsActive[0].Available {
			t.Fatalf("active attachment rows=%+v err=%v want 1 available=true", rowsActive, err)
		}
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docMsg}); err != nil {
			t.Fatalf("Trash docMsg: %v", err)
		}
		rowsTrashed, err := queries.ListMessageAttachments(ctx, []string{msgID})
		if err != nil || len(rowsTrashed) != 1 || rowsTrashed[0].Available {
			t.Fatalf("trashed attachment rows=%+v err=%v want 1 available=false", rowsTrashed, err)
		}
		if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docMsg}}); err != nil {
			t.Fatalf("PurgeTrash docMsg: %v", err)
		}
		rowsPurged, err := queries.ListMessageAttachments(ctx, []string{msgID})
		if err != nil || len(rowsPurged) != 1 {
			t.Fatalf("purged attachment rows=%+v err=%v want 1 preserved disabled row", rowsPurged, err)
		}
		if rowsPurged[0].Available || rowsPurged[0].Filename != "report.pdf" || rowsPurged[0].MediaType != "application/pdf" || rowsPurged[0].SizeBytes != objMsg.Size || rowsPurged[0].Sha256 != shaHex {
			t.Fatalf("purged attachment metadata mismatch: %+v", rowsPurged[0])
		}

		// Legacy malformed/overflow JSONB size_bytes and non-string metadata must not fail SQL cast.
		legacyMsgID := "msg_legacy_" + suffix
		mustExec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,attachments)
			VALUES($1,$2,$3,$4,'legacy',$5::jsonb,$6::jsonb)`,
			legacyMsgID, tenantID, roomID, actorAlice,
			fmt.Sprintf(`[{"type":"file","document_id":%q,"document_version_id":%q}]`, docMsg, verID),
			fmt.Sprintf(`[{"id":"att_leg","document_id":%q,"document_version_id":%q,"filename":123,"media_type":true,"size_bytes":99999999999999999999999,"sha256":"bad"}]`, docMsg, verID))
		rowsLegacy, err := queries.ListMessageAttachments(ctx, []string{legacyMsgID})
		if err != nil || len(rowsLegacy) != 1 || rowsLegacy[0].Available || rowsLegacy[0].SizeBytes != 0 || rowsLegacy[0].Filename != "report.pdf" || rowsLegacy[0].MediaType != "application/octet-stream" {
			t.Fatalf("legacy malformed attachment rows=%+v err=%v want safe fallback", rowsLegacy, err)
		}
	})

	// 15. [P1-5] Late asset upload (>5m expired lease after Purge) and agent_create concurrent replay after Purge leave zero orphans.
	t.Run("P1-5 late asset upload after purge and agent_create replay after purge leave zero orphans", func(t *testing.T) {
		// 15a. Late asset upload: lease expires, doc is trashed & purged, then slow upload completes PutIfAbsent + finalize + cleanup.
		docLateAsset := "doc_late_ast_" + suffix
		assetPayload := []byte("late-upload-payload-" + suffix)
		assetDigest := sha256.Sum256(assetPayload)
		assetSHAHex := hex.EncodeToString(assetDigest[:])
		assetID := "ast_late_" + suffix
		objectKey := assetObjectID(assetID)
		tokenHash := sha256.Sum256([]byte("late-token-" + suffix))

		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,'late-asset-doc','blocknote',$3,'human',$3,'human','active')`, docLateAsset, tenantID, actorAlice)
		mustExec(`INSERT INTO document_assets(
			id,tenant_id,document_id,created_by_actor_id,filename,media_type,sha256,size_bytes,content_object_id,status,
			upload_attempt_count,upload_attempt_id,upload_lease_token_hash,upload_lease_expires_at,upload_started_at
		) VALUES($1,$2,$3,$4,'late.bin','application/octet-stream',$5,$6,$7,'planned',1,'att_late',$8,clock_timestamp()-interval '1 minute',clock_timestamp()-interval '6 minutes')`,
			assetID, tenantID, docLateAsset, actorAlice, assetSHAHex, int64(len(assetPayload)), objectKey, tokenHash[:])

		// Purge runs while upload is still streaming (disk has no file yet, asset row deleted).
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docLateAsset}); err != nil {
			t.Fatalf("Trash docLateAsset: %v", err)
		}
		purgeRes, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docLateAsset}})
		if err != nil || purgeRes.PurgedDocuments != 1 {
			t.Fatalf("PurgeTrash docLateAsset=(%+v, %v)", purgeRes, err)
		}

		// Now the slow upload finishes writing to disk and runs storeAssetUpload's finalize + cleanup path.
		rec := assetRecord{
			Asset:    Asset{ID: assetID, DocumentID: docLateAsset, Filename: "late.bin", MediaType: "application/octet-stream", SHA256: assetSHAHex, SizeBytes: int64(len(assetPayload)), Status: "planned"},
			TenantID: tenantID,
			ObjectID: objectKey,
		}
		if _, err := svc.storeAssetUpload(ctx, bytes.NewReader(assetPayload), rec, "att_late", tokenHash[:], false); !errors.Is(err, ErrAssetUnavailable) {
			t.Fatalf("late storeAssetUpload err=%v want ErrAssetUnavailable", err)
		}
		// Critical: the late-written object MUST have been reclaimed (zero orphan on disk).
		if _, headErr := objStore.Head(ctx, objectKey); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("late upload left orphan object on disk: err=%v", headErr)
		}

		// 15b. agent_create concurrent replay after Purge must hit idempotency replay before PutIfAbsent, leaving zero orphan.
		roomAgent := "room_agcreate_" + suffix
		mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'AgCreateRoom',$3)`, roomAgent, tenantID, actorAlice)
		mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, roomAgent, tenantID, actorAlice, actorAgent)
		invID := "inv_replay_" + suffix
		pngBytes := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\x0f\x00\x00\x01\x01\x00\x05\x18\xd8N\x00\x00\x00\x00IEND\xaeB`\x82")
		md := fmt.Sprintf("![pic](data:image/png;base64,%s)\n", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4DwAAAQEBAQUY2E4AAAAASUVORK5CYII=")
		_ = pngBytes
		cmdID := stableCreateID("document_agent_creation_", actorAgent, invID)
		docAgentID := stableCreateID("document_", actorAgent, invID)
		prepared, err := PrepareImport([]byte(md))
		if err != nil {
			t.Fatalf("PrepareImport: %v", err)
		}
		_, plannedAssets, err := svc.planAgentDocumentAssets(cmdID, docAgentID, md, prepared)
		if err != nil || len(plannedAssets) != 1 {
			t.Fatalf("planAgentDocumentAssets=(%d, %v)", len(plannedAssets), err)
		}
		expectedAssetKey := assetObjectID(plannedAssets[0].Plan.IdempotencyKey)

		svcAg := NewWithRuntime(pool, stubAgentImportRuntime{assetID: plannedAssets[0].Plan.IdempotencyKey}, objStore)
		credID := "cred_ag_" + suffix
		credHash := sha256.Sum256([]byte("cred-secret-" + suffix))
		if _, err := pool.Exec(ctx, `INSERT INTO agent_access_credentials(id,token_hash,tenant_id,agent_actor_id,agent_management_id,label,expires_at)
			VALUES($1,$2,$3,$4,$5,'replay-test',clock_timestamp()+interval '1 hour')`,
			credID, credHash[:], tenantID, actorAgent, agentMgmt); err != nil {
			t.Fatalf("insert agent_access_credentials: %v", err)
		}
		principal := &agentcredential.Principal{
			TenantID:     tenantID,
			AgentActorID: actorAgent,
			AgentID:      agentMgmt,
			CredentialID: credID,
		}
		createInput := CreateAgentDocumentInput{
			Principal:          principal,
			SourceInvocationID: invID,
			TargetKind:         "room",
			TargetID:           roomAgent,
			Title:              "Agent Replay Doc",
			Markdown:           md,
		}
		// First creation succeeds and writes expectedAssetKey.
		created, err := svcAg.CreateAgentDocument(ctx, createInput)
		if err != nil || created.Replayed || created.DocumentID != docAgentID {
			t.Fatalf("first CreateAgentDocument=(%+v, %v)", created, err)
		}
		if _, headErr := objStore.Head(ctx, expectedAssetKey); headErr != nil {
			t.Fatalf("expected agent asset on disk after create: %v", headErr)
		}
		// User trashes and permanently purges the agent document -> expectedAssetKey removed.
		if err := svcAg.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docAgentID}); err != nil {
			t.Fatalf("Trash docAgentID: %v", err)
		}
		if _, err := svcAg.PurgeTrash(ctx, PurgeTrashInput{AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docAgentID}}); err != nil {
			t.Fatalf("PurgeTrash docAgentID: %v", err)
		}
		if _, headErr := objStore.Head(ctx, expectedAssetKey); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("expected agent asset removed after purge: %v", headErr)
		}
		// Now simulate a concurrent/late replay of CreateAgentDocument (bypassing preflight replay by running commitAgentDocumentCreation directly!).
		reqHash, err := validateAgentDocumentCreateInput(createInput)
		if err != nil {
			t.Fatalf("validateAgentDocumentCreateInput: %v", err)
		}
		replayRes, err := svcAg.commitAgentDocumentCreation(ctx, createInput, reqHash, agentDocumentCreationAuthority{
			TenantID: tenantID, AgentActorID: actorAgent, ContextKind: "room", ContextID: roomAgent,
		}, cmdID, docAgentID, plannedAssets, ImportedState{
			StateBytes: []byte{1, 2, 3}, StateVector: []byte{1}, FullStateFingerprint: strings.Repeat("a", 64),
			StateBytesSHA256: strings.Repeat("b", 64), CompleteAssetIDs: []string{plannedAssets[0].Plan.IdempotencyKey},
		})
		if err != nil || !replayRes.Replayed {
			t.Fatalf("concurrent commitAgentDocumentCreation replay=(%+v, %v) want Replayed=true", replayRes, err)
		}
		// Critical: expectedAssetKey must STILL NOT exist on disk!
		if _, headErr := objStore.Head(ctx, expectedAssetKey); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("agent_create replay after purge orphaned object on disk: err=%v", headErr)
		}
	})

	// 16. [P1-6] Concurrent sibling folder deletes under Serializable retry cleanly without premature ErrConflict.
	t.Run("P1-6 concurrent sibling personal folder deletes retry serializable conflicts cleanly", func(t *testing.T) {
		sibA, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "ConcSibA"})
		if err != nil {
			t.Fatalf("CreateFolder sibA: %v", err)
		}
		sibB, err := svc.CreateFolder(ctx, CreateFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "ConcSibB"})
		if err != nil {
			t.Fatalf("CreateFolder sibB: %v", err)
		}
		insertFileDoc("doc_sib_a_"+suffix, "siba.pdf", actorAlice, "human", putObject("siba"), &sibA.ID)
		insertFileDoc("doc_sib_b_"+suffix, "sibb.pdf", actorAlice, "human", putObject("sibb"), &sibB.ID)

		start := make(chan struct{})
		var wg sync.WaitGroup
		var errA, errB error
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, errA = svc.DeleteFolderWithResult(ctx, DeleteFolderInput{AccountID: accAlice, TenantID: tenantID, PlacementID: sibA.ID, Recursive: true})
		}()
		go func() {
			defer wg.Done()
			<-start
			_, errB = svc.DeleteFolderWithResult(ctx, DeleteFolderInput{AccountID: accAlice, TenantID: tenantID, PlacementID: sibB.ID, Recursive: true})
		}()
		close(start)
		wg.Wait()
		if errA != nil || errB != nil {
			t.Fatalf("concurrent sibling folder deletes failed: errA=%v errB=%v", errA, errB)
		}
	})

	// 17. [P2-1] AssetCollector deleting-state coordination with PurgeTrash.
	t.Run("P2-1 AssetCollector deleting claim skips PurgeTrash and completes under canonical lock", func(t *testing.T) {
		docAC := "doc_ac_" + suffix
		acObj := putObject(strings.Repeat("K", 888))
		acSHA := hex.EncodeToString(acObj.SHA256[:])
		assetID := "ast_ac_" + suffix
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,'ac-doc','blocknote',$3,'human',$3,'human','active')`, docAC, tenantID, actorAlice)
		mustExec(`INSERT INTO document_assets(
			id,tenant_id,document_id,created_by_actor_id,filename,media_type,sha256,size_bytes,content_object_id,status,
			deleting_at,deletion_identity,deletion_result,updated_at
		) VALUES($1,$2,$3,$4,'ac.bin','application/octet-stream',$5,$6,$7,'deleting',clock_timestamp(),'del_ac','pending',clock_timestamp())`,
			assetID, tenantID, docAC, actorAlice, acSHA, acObj.Size, acObj.Key)

		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docAC}); err != nil {
			t.Fatalf("Trash docAC: %v", err)
		}
		// While AssetCollector actively holds a fresh 'deleting' claim, PurgeTrash must skip docAC.
		resSkip, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docAC}})
		if err != nil {
			t.Fatalf("PurgeTrash while deleting: %v", err)
		}
		if resSkip.PurgedDocuments != 0 || resSkip.SkippedDocuments != 1 || resSkip.FreedBytes != 0 {
			t.Fatalf("PurgeTrash during AssetCollector claim=%+v want purged=0 skipped=1 freed=0", resSkip)
		}
		// Age the deleting claim past recovery grace and let AssetCollector finish under artifact-object|<key>.
		mustExec(`UPDATE document_assets SET updated_at = clock_timestamp() - interval '10 minutes' WHERE id=$1`, assetID)
		collector := NewAssetCollector(svc, AssetCollectorOptions{})
		worked, err := collector.RunOne(ctx)
		if err != nil || !worked {
			t.Fatalf("AssetCollector.RunOne=(%v, %v) want (true, nil)", worked, err)
		}
		if _, headErr := objStore.Head(ctx, acObj.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("AssetCollector did not delete object: %v", headErr)
		}
		// Now docAC purges cleanly with FreedBytes=0 (no double-counting!).
		resAfter, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docAC}})
		if err != nil || resAfter.PurgedDocuments != 1 || resAfter.FreedBytes != 0 {
			t.Fatalf("PurgeTrash after AssetCollector=(%+v, %v) want purged=1 freed=0", resAfter, err)
		}
	})

	// 18. [P2-2] Execute real 01033_library_trash_purge.sql Down migration:
	// blocks when tombstones exist, and cleanly downgrades + re-upgrades on a clean DB.
	t.Run("P2-2 real migration 01033 down blocks on tombstones and succeeds on clean db", func(t *testing.T) {
		migPath := filepath.Join("..", "..", "migrations", "01033_library_trash_purge.sql")
		rawBytes, err := os.ReadFile(migPath)
		if err != nil {
			t.Fatalf("read migration 01033: %v", err)
		}
		upSQL, downSQL := splitGooseMigration(string(rawBytes))
		if upSQL == "" || downSQL == "" {
			t.Fatalf("failed to parse Up/Down sections from %s", migPath)
		}

		// 18a. Execute actual Down SQL inside a rolled-back tx on current DB (which has purged tombstones).
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin tx: %v", err)
		}
		_, downErr := tx.Exec(ctx, downSQL)
		_ = tx.Rollback(ctx)
		if downErr == nil || !strings.Contains(downErr.Error(), "Cannot downgrade migration 01033") {
			t.Fatalf("expected real 01033 Down guard error, got: %v", downErr)
		}

		// 18b. Verify protect_document_version still retains 00855 retention guard.
		var fnSrc string
		if err := pool.QueryRow(ctx, `SELECT prosrc FROM pg_proc WHERE proname='protect_document_version'`).Scan(&fnSrc); err != nil {
			t.Fatalf("inspect protect_document_version: %v", err)
		}
		if !strings.Contains(fnSrc, "teamhub.document_retention") {
			t.Fatalf("protect_document_version lost 00855 retention guard: %s", fnSrc)
		}

		// 18c. Execute real Down + Up inside a rolled-back transaction after clearing tombstones/GC rows in that tx.
		tx2, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin tx2: %v", err)
		}
		defer func() { _ = tx2.Rollback(ctx) }()
		// Temporarily disable trigger only inside this rolled-back test tx to simulate a pre-purge clean DB.
		if _, err := tx2.Exec(ctx, `ALTER TABLE public.documents DISABLE TRIGGER USER`); err != nil {
			t.Fatalf("disable triggers in tx2: %v", err)
		}
		if _, err := tx2.Exec(ctx, `UPDATE public.documents SET purged_at=NULL WHERE purged_at IS NOT NULL`); err != nil {
			t.Fatalf("clear purged_at in tx2: %v", err)
		}
		if _, err := tx2.Exec(ctx, `ALTER TABLE public.documents ENABLE TRIGGER USER`); err != nil {
			t.Fatalf("re-enable triggers in tx2: %v", err)
		}
		if _, err := tx2.Exec(ctx, `DELETE FROM public.document_purge_object_gc`); err != nil {
			t.Fatalf("clear gc queue in tx2: %v", err)
		}
		if _, err := tx2.Exec(ctx, downSQL); err != nil {
			t.Fatalf("real 01033 Down SQL failed on clean DB: %v", err)
		}
		var colExists, tblExists bool
		if err := tx2.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='documents' AND column_name='purged_at')`).Scan(&colExists); err != nil || colExists {
			t.Fatalf("purged_at column should be dropped after Down: exists=%v err=%v", colExists, err)
		}
		if err := tx2.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='document_purge_object_gc')`).Scan(&tblExists); err != nil || tblExists {
			t.Fatalf("document_purge_object_gc should be dropped after Down: exists=%v err=%v", tblExists, err)
		}
		// Re-run real Up SQL cleanly.
		if _, err := tx2.Exec(ctx, upSQL); err != nil {
			t.Fatalf("real 01033 Up SQL failed after Down: %v", err)
		}
	})

	// 19. [P1-3] finalizeAssetUpload context cancellation / non-ErrAssetUnavailable failure
	// runs WithoutCancel orphan/lease cleanup and leaves zero orphan on disk.
	t.Run("P1-3 finalizeAssetUpload cancellation and non-ErrAssetUnavailable errors clean up objects", func(t *testing.T) {
		// 19a. Client cancels ctx right after PutIfAbsent writes bytes to disk (row still exists).
		docCancel := "doc_ast_cancel_" + suffix
		payloadA := []byte("cancel-after-put-payload-" + suffix)
		sumA := sha256.Sum256(payloadA)
		shaA := hex.EncodeToString(sumA[:])
		assetA := "ast_cancel_a_" + suffix
		objKeyA := assetObjectID(assetA)
		tokA := sha256.Sum256([]byte("tok-cancel-a-" + suffix))

		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,'cancel-asset-a','blocknote',$3,'human',$3,'human','active')`, docCancel, tenantID, actorAlice)
		mustExec(`INSERT INTO document_assets(
			id,tenant_id,document_id,created_by_actor_id,filename,media_type,sha256,size_bytes,content_object_id,status,
			upload_attempt_count,upload_attempt_id,upload_lease_token_hash,upload_lease_expires_at,upload_started_at
		) VALUES($1,$2,$3,$4,'a.bin','application/octet-stream',$5,$6,$7,'planned',1,'att_ca',$8,clock_timestamp()+interval '5 minutes',clock_timestamp())`,
			assetA, tenantID, docCancel, actorAlice, shaA, int64(len(payloadA)), objKeyA, tokA[:])

		cancelCtxA, cancelA := context.WithCancel(ctx)
		svcCancel := NewWithObjectStore(pool, objStore)
		svcCancel.testHooks.afterAssetPutIfAbsent = func(id string) {
			if id == assetA {
				cancelA()
			}
		}
		recA := assetRecord{
			Asset:    Asset{ID: assetA, DocumentID: docCancel, Filename: "a.bin", MediaType: "application/octet-stream", SHA256: shaA, SizeBytes: int64(len(payloadA)), Status: "planned"},
			TenantID: tenantID,
			ObjectID: objKeyA,
		}
		if _, err := svcCancel.storeAssetUpload(cancelCtxA, bytes.NewReader(payloadA), recA, "att_ca", tokA[:], false); !errors.Is(err, context.Canceled) {
			t.Fatalf("storeAssetUpload cancel A err=%v want context.Canceled", err)
		}
		if _, headErr := objStore.Head(ctx, objKeyA); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("canceled upload A left orphan object on disk: %v", headErr)
		}
		var leaseAfter pgtype.Text
		if err := pool.QueryRow(ctx, `SELECT upload_attempt_id FROM document_assets WHERE id=$1`, assetA).Scan(&leaseAfter); err != nil || leaseAfter.Valid {
			t.Fatalf("canceled upload A did not clear lease: valid=%v err=%v", leaseAfter.Valid, err)
		}

		// 19b. Late write after lease expiry + Purge deleted asset row, AND ctx canceled before finalize!
		docCancelPurged := "doc_ast_cancel_p_" + suffix
		payloadB := []byte("cancel-after-purge-payload-" + suffix)
		sumB := sha256.Sum256(payloadB)
		shaB := hex.EncodeToString(sumB[:])
		assetB := "ast_cancel_b_" + suffix
		objKeyB := assetObjectID(assetB)
		tokB := sha256.Sum256([]byte("tok-cancel-b-" + suffix))

		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,'cancel-asset-b','blocknote',$3,'human',$3,'human','active')`, docCancelPurged, tenantID, actorAlice)
		mustExec(`INSERT INTO document_assets(
			id,tenant_id,document_id,created_by_actor_id,filename,media_type,sha256,size_bytes,content_object_id,status,
			upload_attempt_count,upload_attempt_id,upload_lease_token_hash,upload_lease_expires_at,upload_started_at
		) VALUES($1,$2,$3,$4,'b.bin','application/octet-stream',$5,$6,$7,'planned',1,'att_cb',$8,clock_timestamp()-interval '1 minute',clock_timestamp()-interval '6 minutes')`,
			assetB, tenantID, docCancelPurged, actorAlice, shaB, int64(len(payloadB)), objKeyB, tokB[:])
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docCancelPurged}); err != nil {
			t.Fatalf("Trash docCancelPurged: %v", err)
		}
		if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{AccountID: accAlice, TenantID: tenantID, DocumentIDs: []string{docCancelPurged}}); err != nil {
			t.Fatalf("PurgeTrash docCancelPurged: %v", err)
		}

		cancelCtxB, cancelB := context.WithCancel(ctx)
		svcCancel.testHooks.afterAssetPutIfAbsent = func(id string) {
			if id == assetB {
				cancelB()
			}
		}
		recB := assetRecord{
			Asset:    Asset{ID: assetB, DocumentID: docCancelPurged, Filename: "b.bin", MediaType: "application/octet-stream", SHA256: shaB, SizeBytes: int64(len(payloadB)), Status: "planned"},
			TenantID: tenantID,
			ObjectID: objKeyB,
		}
		if _, err := svcCancel.storeAssetUpload(cancelCtxB, bytes.NewReader(payloadB), recB, "att_cb", tokB[:], false); !errors.Is(err, context.Canceled) {
			t.Fatalf("storeAssetUpload cancel B err=%v want context.Canceled", err)
		}
		if _, headErr := objStore.Head(ctx, objKeyB); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("canceled late upload B after purge left orphan object on disk: %v", headErr)
		}
	})

	// 20. [P2-1] Monotonic trashed_at prevents same-document generation collision even if clock steps backward.
	t.Run("P2-1 monotonic trashed_at advances strictly under backward clock skew", func(t *testing.T) {
		docClock := "doc_clock_skew_" + suffix
		objClock := putObject("clock-skew-body-" + suffix)
		insertFileDoc(docClock, "clock.txt", actorAlice, "human", objClock, nil)

		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docClock}); err != nil {
			t.Fatalf("first Trash: %v", err)
		}
		// Simulate wall clock stepping backward by shifting stored trashed_at + updated_at 10 seconds into the future.
		futureTS := time.Now().UTC().Add(10 * time.Second).Truncate(time.Microsecond)
		mustExec(`ALTER TABLE public.documents DISABLE TRIGGER USER`)
		mustExec(`UPDATE public.documents SET trashed_at=$2, updated_at=$2 WHERE id=$1`, docClock, futureTS)
		mustExec(`ALTER TABLE public.documents ENABLE TRIGGER USER`)

		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, DocumentID: docClock}); err != nil {
			t.Fatalf("Restore after clock skew: %v", err)
		}
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docClock}); err != nil {
			t.Fatalf("second Trash under backward clock skew: %v", err)
		}
		var secondTrashedAt time.Time
		if err := pool.QueryRow(ctx, `SELECT trashed_at FROM documents WHERE id=$1`, docClock).Scan(&secondTrashedAt); err != nil {
			t.Fatalf("read second trashed_at: %v", err)
		}
		if !secondTrashedAt.After(futureTS) {
			t.Fatalf("second trashed_at=%v must be strictly after prior future trashed_at=%v", secondTrashedAt, futureTS)
		}
		// Stale selective purge with generation 1 (futureTS) must fail with 409 ErrTrashSnapshotChanged.
		if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
			AccountID:      accAlice,
			TenantID:       tenantID,
			Targets:        []PurgeTrashTarget{{DocumentID: docClock, ExpectedTrashedAt: futureTS}},
			TargetsPresent: true,
		}); !errors.Is(err, ErrTrashSnapshotChanged) {
			t.Fatalf("selective purge with stale pre-skew trashed_at err=%v want ErrTrashSnapshotChanged", err)
		}
	})

	// 21. [P2-5] agent_create pre-registers GC guard before PutIfAbsent and cleans up orphan on rollback.
	t.Run("P2-5 agent_create rollback pre-registers GC guard and reclaims disk object", func(t *testing.T) {
		roomRB := "room_ag_rb_" + suffix
		mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'AgRollbackRoom',$3)`, roomRB, tenantID, actorAlice)
		mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, roomRB, tenantID, actorAlice, actorAgent)
		credRB := "cred_ag_rb_" + suffix
		credRBHash := sha256.Sum256([]byte("cred-rb-" + suffix))
		mustExec(`INSERT INTO agent_access_credentials(id,token_hash,tenant_id,agent_actor_id,agent_management_id,label,expires_at)
			VALUES($1,$2,$3,$4,$5,'rb-test',clock_timestamp()+interval '1 hour')`,
			credRB, credRBHash[:], tenantID, actorAgent, agentMgmt)

		invRB := "inv_rb_" + suffix
		mdRB := "![rb](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4DwAAAQEBAQUY2E4AAAAASUVORK5CYII=)\n"
		cmdRB := stableCreateID("document_agent_creation_", actorAgent, invRB)
		docRB := stableCreateID("document_", actorAgent, invRB)
		preparedRB, err := PrepareImport([]byte(mdRB))
		if err != nil {
			t.Fatalf("PrepareImport rb: %v", err)
		}
		_, plannedRB, err := svc.planAgentDocumentAssets(cmdRB, docRB, mdRB, preparedRB)
		if err != nil || len(plannedRB) != 1 {
			t.Fatalf("planAgentDocumentAssets rb=(%d, %v)", len(plannedRB), err)
		}
		expectedKeyRB := assetObjectID(plannedRB[0].Plan.IdempotencyKey)

		var sawPreRegisteredRow bool
		injectedErr := errors.New("simulated failure after PutIfAbsent")
		svcRB := NewWithRuntime(pool, stubAgentImportRuntime{assetID: plannedRB[0].Plan.IdempotencyKey}, objStore)
		svcRB.testHooks.afterAgentAssetsStored = func(docID string) error {
			if docID == docRB {
				_ = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM document_purge_object_gc WHERE object_key=$1)`, expectedKeyRB).Scan(&sawPreRegisteredRow)
				return injectedErr
			}
			return nil
		}
		_, err = svcRB.CreateAgentDocument(ctx, CreateAgentDocumentInput{
			Principal:          &agentcredential.Principal{TenantID: tenantID, AgentActorID: actorAgent, AgentID: agentMgmt, CredentialID: credRB},
			SourceInvocationID: invRB,
			TargetKind:         "room",
			TargetID:           roomRB,
			Title:              "Agent Rollback Doc",
			Markdown:           mdRB,
		})
		if !errors.Is(err, injectedErr) {
			t.Fatalf("CreateAgentDocument rollback err=%v want %v", err, injectedErr)
		}
		if !sawPreRegisteredRow {
			t.Fatalf("expected pre-registered GC guard row in document_purge_object_gc before rollback")
		}
		if _, headErr := objStore.Head(ctx, expectedKeyRB); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("agent_create rollback left orphan object on disk: %v", headErr)
		}
	})

	// 22. [P1-2 + P2-1] agent_create with MaxConns=1 pool must never self-deadlock
	// and must atomically clear pre-registered document_purge_object_gc guard rows
	// on both commit and rollback.
	t.Run("P1-2 and P2-1 agent_create succeeds and rolls back on MaxConns=1 pool with zero residual GC guards", func(t *testing.T) {
		singleCfg, err := pgxpool.ParseConfig(testDBURL)
		if err != nil {
			t.Fatalf("ParseConfig(testDBURL): %v", err)
		}
		singleCfg.MaxConns = 1
		singlePool, err := pgxpool.NewWithConfig(ctx, singleCfg)
		if err != nil {
			t.Fatalf("NewWithConfig(MaxConns=1): %v", err)
		}
		defer singlePool.Close()

		roomSingle := "room_ag_single_" + suffix
		mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'SingleConnRoom',$3)`, roomSingle, tenantID, actorAlice)
		mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, roomSingle, tenantID, actorAlice, actorAgent)
		credSingle := "cred_ag_single_" + suffix
		credSingleHash := sha256.Sum256([]byte("cred-single-" + suffix))
		mustExec(`INSERT INTO agent_access_credentials(id,token_hash,tenant_id,agent_actor_id,agent_management_id,label,expires_at)
			VALUES($1,$2,$3,$4,$5,'single-conn-test',clock_timestamp()+interval '1 hour')`,
			credSingle, credSingleHash[:], tenantID, actorAgent, agentMgmt)

		mdSingle := "![px](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4DwAAAQEBAQUY2E4AAAAASUVORK5CYII=)\n"
		preparedSingle, err := PrepareImport([]byte(mdSingle))
		if err != nil {
			t.Fatalf("PrepareImport single: %v", err)
		}

		// 22a. Commit path on MaxConns=1 pool: zero deadlock, object stored, 0 guard rows left!
		invOK := "inv_single_ok_" + suffix
		cmdOK := stableCreateID("document_agent_creation_", actorAgent, invOK)
		docOK := stableCreateID("document_", actorAgent, invOK)
		_, plannedOK, err := svc.planAgentDocumentAssets(cmdOK, docOK, mdSingle, preparedSingle)
		if err != nil || len(plannedOK) != 1 {
			t.Fatalf("planAgentDocumentAssets ok=(%d, %v)", len(plannedOK), err)
		}
		keyOK := assetObjectID(plannedOK[0].Plan.IdempotencyKey)

		boundedCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		svcSingle := NewWithRuntime(singlePool, stubAgentImportRuntime{assetID: plannedOK[0].Plan.IdempotencyKey}, objStore)
		created, err := svcSingle.CreateAgentDocument(boundedCtx, CreateAgentDocumentInput{
			Principal:          &agentcredential.Principal{TenantID: tenantID, AgentActorID: actorAgent, AgentID: agentMgmt, CredentialID: credSingle},
			SourceInvocationID: invOK,
			TargetKind:         "room",
			TargetID:           roomSingle,
			Title:              "Single Conn Commit",
			Markdown:           mdSingle,
		})
		if err != nil || created.DocumentID != docOK {
			t.Fatalf("MaxConns=1 CreateAgentDocument commit=(%+v, %v)", created, err)
		}
		var remainingGuardCount int
		if err := singlePool.QueryRow(boundedCtx, `SELECT COUNT(*) FROM document_purge_object_gc WHERE object_key=$1`, keyOK).Scan(&remainingGuardCount); err != nil {
			t.Fatalf("check remaining guard count: %v", err)
		}
		if remainingGuardCount != 0 {
			t.Fatalf("committed agent_create left %d residual guard row(s) in document_purge_object_gc", remainingGuardCount)
		}
		if _, headErr := objStore.Head(boundedCtx, keyOK); headErr != nil {
			t.Fatalf("expected committed object on disk: %v", headErr)
		}

		// 22b. Rollback path on MaxConns=1 pool: zero deadlock, orphan drained, 0 guard rows left!
		invFail := "inv_single_fail_" + suffix
		cmdFail := stableCreateID("document_agent_creation_", actorAgent, invFail)
		docFail := stableCreateID("document_", actorAgent, invFail)
		_, plannedFail, err := svc.planAgentDocumentAssets(cmdFail, docFail, mdSingle, preparedSingle)
		if err != nil || len(plannedFail) != 1 {
			t.Fatalf("planAgentDocumentAssets fail=(%d, %v)", len(plannedFail), err)
		}
		keyFail := assetObjectID(plannedFail[0].Plan.IdempotencyKey)

		injectedFail := errors.New("rollback after store on MaxConns=1")
		svcSingleFail := NewWithRuntime(singlePool, stubAgentImportRuntime{assetID: plannedFail[0].Plan.IdempotencyKey}, objStore)
		svcSingleFail.testHooks.afterAgentAssetsStored = func(docID string) error {
			if docID == docFail {
				return injectedFail
			}
			return nil
		}
		if _, err := svcSingleFail.CreateAgentDocument(boundedCtx, CreateAgentDocumentInput{
			Principal:          &agentcredential.Principal{TenantID: tenantID, AgentActorID: actorAgent, AgentID: agentMgmt, CredentialID: credSingle},
			SourceInvocationID: invFail,
			TargetKind:         "room",
			TargetID:           roomSingle,
			Title:              "Single Conn Rollback",
			Markdown:           mdSingle,
		}); !errors.Is(err, injectedFail) {
			t.Fatalf("MaxConns=1 CreateAgentDocument rollback err=%v want %v", err, injectedFail)
		}
		if _, headErr := objStore.Head(boundedCtx, keyFail); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("MaxConns=1 rollback left orphan object on disk: %v", headErr)
		}
		if err := singlePool.QueryRow(boundedCtx, `SELECT COUNT(*) FROM document_purge_object_gc WHERE object_key=$1`, keyFail).Scan(&remainingGuardCount); err != nil {
			t.Fatalf("check remaining rollback guard count: %v", err)
		}
		if remainingGuardCount != 0 {
			t.Fatalf("rolled-back agent_create left %d residual guard row(s) in document_purge_object_gc", remainingGuardCount)
		}
	})

	// 23. [Round 5 P1] Slow agent_create pre-registers guard row, PurgeTrash upgrades it
	// to a real GC task (with transient disk delete failure), and slow replay hits
	// idempotency replay: MUST NOT delete the upgraded GC row, and object MUST be
	// reclaimed cleanly once disk delete recovers.
	t.Run("Round 5 P1 slow agent_create replay preserves PurgeTrash-upgraded GC row until object is reclaimed", func(t *testing.T) {
		roomSlow := "room_ag_slow_replay_" + suffix
		mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'SlowReplayRoom',$3)`, roomSlow, tenantID, actorAlice)
		mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, roomSlow, tenantID, actorAlice, actorAgent)
		credSlow := "cred_ag_slow_" + suffix
		credSlowHash := sha256.Sum256([]byte("cred-slow-" + suffix))
		mustExec(`INSERT INTO agent_access_credentials(id,token_hash,tenant_id,agent_actor_id,agent_management_id,label,expires_at)
			VALUES($1,$2,$3,$4,$5,'slow-replay-test',clock_timestamp()+interval '1 hour')`,
			credSlow, credSlowHash[:], tenantID, actorAgent, agentMgmt)

		mdSlow := "![slow](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4DwAAAQEBAQUY2E4AAAAASUVORK5CYII=)\n"
		invSlow := "inv_slow_replay_" + suffix
		cmdSlow := stableCreateID("document_agent_creation_", actorAgent, invSlow)
		docSlow := stableCreateID("document_", actorAgent, invSlow)
		preparedSlow, err := PrepareImport([]byte(mdSlow))
		if err != nil {
			t.Fatalf("PrepareImport slow: %v", err)
		}
		_, plannedSlow, err := svc.planAgentDocumentAssets(cmdSlow, docSlow, mdSlow, preparedSlow)
		if err != nil || len(plannedSlow) != 1 {
			t.Fatalf("planAgentDocumentAssets slow=(%d, %v)", len(plannedSlow), err)
		}
		keySlow := assetObjectID(plannedSlow[0].Plan.IdempotencyKey)

		failStore := &failingDeleteObjectStore{ObjectStore: objStore}
		svcFast := NewWithRuntime(pool, stubAgentImportRuntime{assetID: plannedSlow[0].Plan.IdempotencyKey}, failStore)
		principalSlow := &agentcredential.Principal{
			TenantID:     tenantID,
			AgentActorID: actorAgent,
			AgentID:      agentMgmt,
			CredentialID: credSlow,
		}
		inputSlow := CreateAgentDocumentInput{
			Principal:          principalSlow,
			SourceInvocationID: invSlow,
			TargetKind:         "room",
			TargetID:           roomSlow,
			Title:              "Slow Replay Target",
			Markdown:           mdSlow,
		}

		// Step 1: Fast request commits the document and writes keySlow to disk.
		createdFast, err := svcFast.CreateAgentDocument(ctx, inputSlow)
		if err != nil || createdFast.Replayed || createdFast.DocumentID != docSlow {
			t.Fatalf("fast CreateAgentDocument=(%+v, %v)", createdFast, err)
		}
		// Step 2: Owner moves docSlow to Trash (not yet purged).
		if err := svcFast.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docSlow}); err != nil {
			t.Fatalf("Trash docSlow: %v", err)
		}

		// Step 3: Simulate a slow duplicate request that already passed preflight,
		// pre-registers its guard row for keySlow, and then BEFORE its BeginTx
		// runs, PurgeTrash upgrades that same keySlow row into a real GC task
		// while disk delete temporarily fails!
		reqHash, err := validateAgentDocumentCreateInput(inputSlow)
		if err != nil {
			t.Fatalf("validateAgentDocumentCreateInput: %v", err)
		}
		strippedInput := inputSlow
		strippedInput.Markdown = stripLeadingTitle(strippedInput.Markdown)
		reqSlow, assetsSlow, err := svcFast.planAgentDocumentAssets(cmdSlow, docSlow, strippedInput.Markdown, preparedSlow)
		if err != nil {
			t.Fatalf("planAgentDocumentAssets slow 2: %v", err)
		}
		computedSlow, err := stubAgentImportRuntime{assetID: plannedSlow[0].Plan.IdempotencyKey}.Import(ctx, reqSlow)
		if err != nil {
			t.Fatalf("Import slow: %v", err)
		}
		authoritySlow := agentDocumentCreationAuthority{
			TenantID:     tenantID,
			AgentActorID: actorAgent,
			ManagementID: agentMgmt,
			ContextKind:  "room",
			ContextID:    roomSlow,
		}

		svcSlow := NewWithRuntime(pool, stubAgentImportRuntime{assetID: plannedSlow[0].Plan.IdempotencyKey}, failStore)
		var purgeTriggered bool
		svcSlow.testHooks.afterAgentOrphanGuardRegistered = func(docID string) {
			if docID != docSlow {
				return
			}
			failStore.failDelete.Store(true)
			purgeRes, purgeErr := svcFast.PurgeTrash(ctx, PurgeTrashInput{
				AccountID:   accAlice,
				TenantID:    tenantID,
				DocumentIDs: []string{docSlow},
			})
			if purgeErr != nil || purgeRes.PurgedDocuments != 1 {
				t.Errorf("PurgeTrash during slow replay window=(%+v, %v)", purgeRes, purgeErr)
				return
			}
			purgeTriggered = true
		}

		replayRes, err := svcSlow.commitAgentDocumentCreation(
			ctx, strippedInput, reqHash, authoritySlow, cmdSlow, docSlow, assetsSlow, computedSlow,
		)
		if err != nil || !replayRes.Replayed || replayRes.DocumentID != docSlow {
			t.Fatalf("slow commitAgentDocumentCreation replay=(%+v, %v)", replayRes, err)
		}
		if !purgeTriggered {
			t.Fatalf("expected PurgeTrash hook to run after pre-registration")
		}
		// Disk delete was still failing -> real GC row MUST still be persisted (never blindly deleted by replay!).
		var gcRowsRemaining int
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_purge_object_gc WHERE object_key=$1`, keySlow).Scan(&gcRowsRemaining); err != nil {
			t.Fatalf("query gc rows after slow replay: %v", err)
		}
		if gcRowsRemaining != 1 {
			t.Fatalf("slow replay deleted PurgeTrash-upgraded GC row! remaining=%d want 1", gcRowsRemaining)
		}
		if _, headErr := objStore.Head(ctx, keySlow); headErr != nil {
			t.Fatalf("expected object still on disk while failDelete=true: %v", headErr)
		}

		// Step 4: Disk delete recovers -> GC drains cleanly, deleting object from disk and clearing queue row.
		failStore.failDelete.Store(false)
		freed := svcFast.DrainPurgedObjectGC(ctx, []string{keySlow})
		if freed <= 0 {
			t.Fatalf("DrainPurgedObjectGC after recovery freed=%d want >0", freed)
		}
		if _, headErr := objStore.Head(ctx, keySlow); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("purged object leaked after recovery: %v", headErr)
		}
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_purge_object_gc WHERE object_key=$1`, keySlow).Scan(&gcRowsRemaining); err != nil || gcRowsRemaining != 0 {
			t.Fatalf("expected 0 gc rows after recovery drain: count=%d err=%v", gcRowsRemaining, err)
		}
	})

	// 24. [Round 5 P2] Multi-asset agent_create failing on asset 2 cleans up BOTH
	// asset 1's written disk file AND all pre-registered GC guard rows (zero residue).
	t.Run("Round 5 P2 multi-asset agent_create partial write failure cleans up all disk files and GC guard rows", func(t *testing.T) {
		roomMulti := "room_ag_multi_" + suffix
		mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'MultiAssetRoom',$3)`, roomMulti, tenantID, actorAlice)
		mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, roomMulti, tenantID, actorAlice, actorAgent)
		credMulti := "cred_ag_multi_" + suffix
		credMultiHash := sha256.Sum256([]byte("cred-multi-" + suffix))
		mustExec(`INSERT INTO agent_access_credentials(id,token_hash,tenant_id,agent_actor_id,agent_management_id,label,expires_at)
			VALUES($1,$2,$3,$4,$5,'multi-asset-test',clock_timestamp()+interval '1 hour')`,
			credMulti, credMultiHash[:], tenantID, actorAgent, agentMgmt)

		// Two distinct valid 1x1 PNGs so PrepareImport produces 2 distinct asset keys.
		png1 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4DwAAAQEBAQUY2E4AAAAASUVORK5CYII="
		png2 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
		mdMulti := fmt.Sprintf("![one](data:image/png;base64,%s)\n\n![two](data:image/png;base64,%s)\n", png1, png2)
		invMulti := "inv_multi_fail_" + suffix
		cmdMulti := stableCreateID("document_agent_creation_", actorAgent, invMulti)
		docMulti := stableCreateID("document_", actorAgent, invMulti)
		preparedMulti, err := PrepareImport([]byte(mdMulti))
		if err != nil {
			t.Fatalf("PrepareImport multi: %v", err)
		}
		_, plannedMulti, err := svc.planAgentDocumentAssets(cmdMulti, docMulti, mdMulti, preparedMulti)
		if err != nil || len(plannedMulti) != 2 {
			t.Fatalf("planAgentDocumentAssets multi=(%d, %v) want 2", len(plannedMulti), err)
		}
		keysMulti := []string{
			assetObjectID(plannedMulti[0].Plan.IdempotencyKey),
			assetObjectID(plannedMulti[1].Plan.IdempotencyKey),
		}
		slices.Sort(keysMulti)
		firstKey, secondKey := keysMulti[0], keysMulti[1]

		putFailErr := errors.New("injected put failure on second asset")
		partialObjStore := &failPutKeyObjectStore{
			ObjectStore: objStore,
			failKey:     secondKey,
			putErr:      putFailErr,
		}
		svcMulti := NewWithRuntime(pool, stubAgentImportRuntime{}, partialObjStore)
		_, err = svcMulti.CreateAgentDocument(ctx, CreateAgentDocumentInput{
			Principal:          &agentcredential.Principal{TenantID: tenantID, AgentActorID: actorAgent, AgentID: agentMgmt, CredentialID: credMulti},
			SourceInvocationID: invMulti,
			TargetKind:         "room",
			TargetID:           roomMulti,
			Title:              "Multi Asset Partial Failure",
			Markdown:           mdMulti,
		})
		if !errors.Is(err, putFailErr) {
			t.Fatalf("multi-asset CreateAgentDocument err=%v want %v", err, putFailErr)
		}
		// Asset 1 was written before asset 2 failed -> BOTH disk files must be absent!
		for _, k := range []string{firstKey, secondKey} {
			if _, headErr := objStore.Head(ctx, k); !errors.Is(headErr, os.ErrNotExist) {
				t.Fatalf("multi-asset failure left orphan object %s on disk: %v", k, headErr)
			}
		}
		// BOTH pre-registered GC guard rows must be cleaned up (zero residue blocking 01033 Down)!
		var residualRows int
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_purge_object_gc WHERE object_key = ANY($1)`, keysMulti).Scan(&residualRows); err != nil {
			t.Fatalf("check multi-asset GC residue: %v", err)
		}
		if residualRows != 0 {
			t.Fatalf("multi-asset partial failure left %d residual guard row(s) in document_purge_object_gc", residualRows)
		}
	})

	// 25. [Round 6 P2] Concurrent retry B skips pre-registration because attempt A
	// already registered the guard rows; A then fails on asset 2 and clears both
	// guard rows while B is paused at afterAgentOrphanGuardRegistered. When B
	// resumes, storeAgentDocumentAssetsTx detects missing guard rows under FOR UPDATE,
	// rolls back without calling PutIfAbsent, retries from pre-registration, verifies
	// guard rows exist during PutIfAbsent, commits cleanly, and leaves zero residue.
	t.Run("Round 6 P2 concurrent retry detects cleared guard rows, re-registers, and commits with zero orphans", func(t *testing.T) {
		roomR6 := "room_ag_r6_" + suffix
		mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'R6GuardRetryRoom',$3)`, roomR6, tenantID, actorAlice)
		mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, roomR6, tenantID, actorAlice, actorAgent)
		credR6 := "cred_ag_r6_" + suffix
		credR6Hash := sha256.Sum256([]byte("cred-r6-" + suffix))
		mustExec(`INSERT INTO agent_access_credentials(id,token_hash,tenant_id,agent_actor_id,agent_management_id,label,expires_at)
			VALUES($1,$2,$3,$4,$5,'r6-retry-test',clock_timestamp()+interval '1 hour')`,
			credR6, credR6Hash[:], tenantID, actorAgent, agentMgmt)

		png1 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4DwAAAQEBAQUY2E4AAAAASUVORK5CYII="
		png2 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="
		mdR6 := fmt.Sprintf("![one](data:image/png;base64,%s)\n\n![two](data:image/png;base64,%s)\n", png1, png2)
		invR6 := "inv_r6_guard_retry_" + suffix
		cmdR6 := stableCreateID("document_agent_creation_", actorAgent, invR6)
		docR6 := stableCreateID("document_", actorAgent, invR6)
		preparedR6, err := PrepareImport([]byte(mdR6))
		if err != nil {
			t.Fatalf("PrepareImport r6: %v", err)
		}
		_, plannedR6, err := svc.planAgentDocumentAssets(cmdR6, docR6, mdR6, preparedR6)
		if err != nil || len(plannedR6) != 2 {
			t.Fatalf("planAgentDocumentAssets r6=(%d, %v) want 2", len(plannedR6), err)
		}
		keysR6 := []string{
			assetObjectID(plannedR6[0].Plan.IdempotencyKey),
			assetObjectID(plannedR6[1].Plan.IdempotencyKey),
		}
		slices.Sort(keysR6)
		secondKeyR6 := keysR6[1]

		principalR6 := &agentcredential.Principal{
			TenantID:     tenantID,
			AgentActorID: actorAgent,
			AgentID:      agentMgmt,
			CredentialID: credR6,
		}
		inputR6 := CreateAgentDocumentInput{
			Principal:          principalR6,
			SourceInvocationID: invR6,
			TargetKind:         "room",
			TargetID:           roomR6,
			Title:              "Concurrent Guard Retry",
			Markdown:           mdR6,
		}

		// Synchronize attempt A (pre-registers -> lets B pre-register & skip -> A fails on asset 2 & clears guards -> releases B).
		aRegistered := make(chan struct{})
		bSkippedPreReg := make(chan struct{})
		aFinishedCleanup := make(chan struct{})

		putFailErr := errors.New("attempt A failed on second asset")
		svcA := NewWithRuntime(pool, stubAgentImportRuntime{}, &failPutKeyObjectStore{
			ObjectStore: objStore,
			failKey:     secondKeyR6,
			putErr:      putFailErr,
		})
		svcA.testHooks.afterAgentOrphanGuardRegistered = func(docID string) {
			if docID == docR6 {
				close(aRegistered)
				<-bSkippedPreReg
			}
		}

		var bPreRegCalls atomic.Int32
		var guardCountAtBWrite atomic.Int32
		svcB := NewWithRuntime(pool, stubAgentImportRuntime{}, objStore)
		svcB.testHooks.afterAgentOrphanGuardRegistered = func(docID string) {
			if docID != docR6 {
				return
			}
			call := bPreRegCalls.Add(1)
			if call == 1 {
				// First attempt of B ran while A still held the guard rows (so B skipped inserting them).
				close(bSkippedPreReg)
				// Pause B until A fails on asset 2 and wipes both guard rows!
				<-aFinishedCleanup
			}
		}
		svcB.testHooks.afterAgentAssetsStored = func(docID string) error {
			if docID == docR6 {
				// Confirm BOTH guard rows exist on disk/DB when B writes assets!
				var count int
				if qErr := pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_purge_object_gc WHERE object_key = ANY($1)`, keysR6).Scan(&count); qErr != nil {
					return qErr
				}
				guardCountAtBWrite.Store(int32(count))
			}
			return nil
		}

		var (
			wg   sync.WaitGroup
			errA error
			resB CreateAgentDocumentResult
			errB error
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, errA = svcA.CreateAgentDocument(ctx, inputR6)
			close(aFinishedCleanup)
		}()
		go func() {
			defer wg.Done()
			<-aRegistered
			resB, errB = svcB.CreateAgentDocument(ctx, inputR6)
		}()
		wg.Wait()

		if !errors.Is(errA, putFailErr) {
			t.Fatalf("attempt A err=%v want %v", errA, putFailErr)
		}
		if errB != nil || resB.DocumentID != docR6 || resB.Replayed {
			t.Fatalf("attempt B=(%+v, %v) want committed doc %s", resB, errB, docR6)
		}
		if got := bPreRegCalls.Load(); got != 2 {
			t.Fatalf("expected attempt B to retry pre-registration once after guard rows vanished, calls=%d want 2", got)
		}
		if got := guardCountAtBWrite.Load(); got != 2 {
			t.Fatalf("expected both guard rows present during B's PutIfAbsent, got=%d want 2", got)
		}
		for _, k := range keysR6 {
			if _, headErr := objStore.Head(ctx, k); headErr != nil {
				t.Fatalf("expected committed asset %s on disk: %v", k, headErr)
			}
		}
		var residual int
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_purge_object_gc WHERE object_key = ANY($1)`, keysR6).Scan(&residual); err != nil || residual != 0 {
			t.Fatalf("expected 0 residual guard rows after B committed: count=%d err=%v", residual, err)
		}
	})
}

type stubAgentImportRuntime struct {
	assetID string
}

func (r stubAgentImportRuntime) Import(_ context.Context, req ImportRequest) (ImportedState, error) {
	stateBytes := []byte{1, 2, 3, 4}
	sum := sha256.Sum256(stateBytes)
	fp := sha256.Sum256([]byte("fp"))
	return ImportedState{
		StateBytes:           stateBytes,
		StateVector:          []byte{1},
		StateHashVersion:     1,
		FullStateFingerprint: hex.EncodeToString(fp[:]),
		StateBytesSHA256:     hex.EncodeToString(sum[:]),
		CompleteAssetIDs:     append([]string(nil), req.AllowedAssetIDs...),
		CompleteThreadIDs:    []string{},
	}, nil
}

func (stubAgentImportRuntime) Apply(context.Context, ApplyRequest) (ApplyResult, error) {
	return ApplyResult{}, errors.New("not implemented")
}

func (stubAgentImportRuntime) Export(context.Context, ExportRuntimeRequest) (ExportRuntimeResult, error) {
	return ExportRuntimeResult{}, errors.New("not implemented")
}
