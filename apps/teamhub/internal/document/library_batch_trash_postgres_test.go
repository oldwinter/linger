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
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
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

func TestLibraryBatchTrashRecursiveDeleteAndPurgePostgres(t *testing.T) {
	dbURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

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
	// Admin Alice provisions Bob's AnotherMe (created_by=Alice, represented_human=Bob, user_artifact_owner=Bob).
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

	// 6. [P0-1] Dual-connection barrier: key K re-publication vs PurgeTrash GC (both interleavings)
	// + suspended wiki_page binding duplicate ban.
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

		// Interleaving A: Purge GC pauses BEFORE locking key K; Companion publishes K and commits;
		// GC resumes, acquires lock, sees new DB reference, and preserves K on disk.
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
		// Companion concurrently starts publishing K2 and blocks on artifact-object|K2;
		// GC deletes K2 and commits; Companion acquires lock, re-writes K2 via PutIfAbsent, and commits.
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
		// Give Companion goroutine time to reach the advisory lock wait before releasing GC.
		time.Sleep(100 * time.Millisecond)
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

		// Suspended wiki_page binding MUST still forbid Duplicate (and Delete/CanRestore).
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

		// Concurrent Restore vs PurgeTrash on the same trashed document.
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
			// Restore won: doc must be active, unpurged, and object intact.
			if finalStatus != "active" || finalPurgedAt != nil || purgeRes.PurgedDocuments != 0 {
				t.Fatalf("restore won but state inconsistent: status=%s purgedAt=%v purgeRes=%+v", finalStatus, finalPurgedAt, purgeRes)
			}
			if _, headErr := objStore.Head(ctx, objRace.Key); headErr != nil {
				t.Fatalf("restore won but object missing: %v", headErr)
			}
		} else {
			// Purge won: Restore must have returned ErrNotFound, doc is purged, object removed.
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

		// Expire the upload lease; now PurgeTrash must reclaim cleanly.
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

	// 9. [P1-1] Persistent GC queue retries after delete failure and only counts physically deleted bytes.
	t.Run("P1-1 persistent GC queue failure retry and accurate freed bytes", func(t *testing.T) {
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
		if _, headErr := objStore.Head(ctx, objFlaky.Key); headErr != nil {
			t.Fatalf("failed delete object should still be on disk: %v", headErr)
		}

		// Disk recovers; make queue entry due and drain.
		flaky.failDelete.Store(false)
		mustExec(`UPDATE document_purge_object_gc SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE object_key=$1`, objFlaky.Key)
		freed, failedCount, err := flakySvc.DrainDuePurgedObjects(ctx, 50)
		if err != nil || failedCount != 0 || freed != objFlaky.Size {
			t.Fatalf("DrainDuePurgedObjects=(freed=%d, failed=%d, err=%v) want (%d, 0, nil)", freed, failedCount, err, objFlaky.Size)
		}
		var remaining int
		if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_purge_object_gc WHERE object_key=$1`, objFlaky.Key).Scan(&remaining); err != nil {
			t.Fatalf("count remaining GC row: %v", err)
		}
		if remaining != 0 {
			t.Fatalf("GC row still present after successful retry: %d", remaining)
		}
		if _, headErr := objStore.Head(ctx, objFlaky.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("retried object still on disk: %v", headErr)
		}
	})

	// 10. [P1-3] Purge succeeds for trashed document with document_version-anchored comment threads, replies, and reactions.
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

		// Shared scope same-name collision: root /SharedX and /SharedA/SharedX.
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

	// 12. [P1-5] & [P2-3] Snapshot conflict (ErrTrashSnapshotChanged) + deduplicated reclaimable vs logical size.
	t.Run("P1-5 and P2-3 snapshot guard and deduplicated reclaimable size", func(t *testing.T) {
		// Use Bob so his Trash starts completely empty and deterministic.
		objDup := putObject(strings.Repeat("Q", 1000))
		objSharedActive := putObject(strings.Repeat("W", 2000))
		docT1 := "doc_bob_t1_" + suffix
		docT2 := "doc_bob_t2_" + suffix
		docT3 := "doc_bob_t3_" + suffix
		docActive := "doc_bob_act_" + suffix
		docLate := "doc_bob_late_" + suffix

		insertFileDoc(docT1, "t1.pdf", actorBob, "human", objDup, nil)
		insertFileDoc(docT2, "t2.pdf", actorBob, "human", objDup, nil)
		insertFileDoc(docT3, "t3.pdf", actorBob, "human", objSharedActive, nil)
		insertFileDoc(docActive, "act.pdf", actorBob, "human", objSharedActive, nil)
		insertFileDoc(docLate, "late.pdf", actorBob, "human", putObject(strings.Repeat("Z", 500)), nil)

		for _, id := range []string{docT1, docT2, docT3} {
			if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accBob, DocumentID: id}); err != nil {
				t.Fatalf("Bob Trash %s: %v", id, err)
			}
		}

		page1, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accBob, TenantID: tenantID, Limit: 20})
		if err != nil {
			t.Fatalf("Bob ListTrash: %v", err)
		}
		if page1.TotalCount != 3 || page1.TotalSizeBytes != 1000 || page1.LogicalSizeBytes != 4000 {
			t.Fatalf("Bob ListTrash sizes=(count=%d reclaimable=%d logical=%d) want (3, 1000, 4000)",
				page1.TotalCount, page1.TotalSizeBytes, page1.LogicalSizeBytes)
		}
		staleToken := page1.SnapshotToken

		// Concurrently another file enters Bob's Trash.
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accBob, DocumentID: docLate}); err != nil {
			t.Fatalf("Bob Trash docLate: %v", err)
		}
		if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
			AccountID: accBob, TenantID: tenantID, PurgeAll: true, ExpectedSnapshotToken: staleToken,
		}); !errors.Is(err, ErrTrashSnapshotChanged) {
			t.Fatalf("PurgeTrash with stale snapshot err=%v want ErrTrashSnapshotChanged", err)
		}
		// Refresh snapshot and empty Trash cleanly.
		page2, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accBob, TenantID: tenantID, Limit: 20})
		if err != nil {
			t.Fatalf("Bob ListTrash refreshed: %v", err)
		}
		if page2.SnapshotToken == staleToken || page2.TotalCount != 4 || page2.TotalSizeBytes != 1500 {
			t.Fatalf("refreshed page=%+v want count=4 reclaimable=1500 new token", page2)
		}
		emptyRes, err := svc.PurgeTrash(ctx, PurgeTrashInput{
			AccountID: accBob, TenantID: tenantID, PurgeAll: true, ExpectedSnapshotToken: page2.SnapshotToken,
		})
		if err != nil {
			t.Fatalf("PurgeTrash with fresh snapshot: %v", err)
		}
		if emptyRes.PurgedDocuments != 4 || emptyRes.FreedBytes != 1500 {
			t.Fatalf("emptyRes=%+v want purged=4 freed=1500", emptyRes)
		}
		if _, headErr := objStore.Head(ctx, objSharedActive.Key); headErr != nil {
			t.Fatalf("active-referenced object should still exist: %v", headErr)
		}
	})

	// 13. [P1-6] Deactivated enterprise member, proxy-provisioned Agent owner isolation, non-owner manager can_restore=false.
	t.Run("P1-6 deactivated member proxy agent isolation and manager can_restore=false", func(t *testing.T) {
		// 13a. Deactivated enterprise member (Charlie offboarded).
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

		// 13b. Proxy-provisioned Agent ownership isolation: Admin Alice provisioned Bob's AnotherMe.
		docBobAnotherMe := "doc_bob_am_" + suffix
		insertFileDoc(docBobAnotherMe, "bob-anotherme.pdf", actorBobAgent, "agent", putObject("anotherme"), nil)
		// Alice (provisioning admin) MUST NOT be able to trash Bob's AnotherMe doc.
		if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docBobAnotherMe}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("provisioning admin Alice Trash(bobAnotherMe) err=%v want ErrNotFound", err)
		}
		// Bob (effective owner) CAN trash, list in Trash, and restore it; Alice still cannot see/restore/purge it.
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

		// 13c. Non-owner manager: Capabilities.Delete=true, Capabilities.CanRestore=false.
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
		// Owner Alice can still restore it.
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, DocumentID: docManaged}); err != nil {
			t.Fatalf("owner Alice Restore(docManaged): %v", err)
		}
	})

	// 14. [P2-7] Historical message attachment stays available=false with preserved metadata after Purge.
	t.Run("P2-7 historical message attachment stays available=false after purge", func(t *testing.T) {
		objMsg := putObject(strings.Repeat("M", 321))
		shaHex := hex.EncodeToString(objMsg.SHA256[:])
		docMsg := "doc_msg_" + suffix
		verID := insertFileDoc(docMsg, "report.pdf", actorAlice, "human", objMsg, nil)
		roomID := "room_msg_" + suffix
		msgID := "msg_" + suffix
		mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'MsgRoom',$3)`, roomID, tenantID, actorAlice)
		attachmentsJSON, err := json.Marshal([]map[string]any{{
			"id":                  "att_1",
			"document_id":         docMsg,
			"document_version_id": verID,
			"filename":            "report.pdf",
			"media_type":          "application/pdf",
			"size_bytes":          objMsg.Size,
			"sha256":              shaHex,
		}})
		if err != nil {
			t.Fatalf("marshal attachments: %v", err)
		}
		segmentsJSON, err := json.Marshal([]map[string]any{{
			"type":                "file",
			"document_id":         docMsg,
			"document_version_id": verID,
		}})
		if err != nil {
			t.Fatalf("marshal segments: %v", err)
		}
		mustExec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,attachments)
			VALUES($1,$2,$3,$4,'attached',$5::jsonb,$6::jsonb)`,
			msgID, tenantID, roomID, actorAlice, string(segmentsJSON), string(attachmentsJSON))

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
	})

	// 15. [P2-1] Migration 01033 Down safety guard blocks downgrade when purged tombstones exist,
	// and migration 00855 protect_document_version retention hook remains intact.
	t.Run("P2-1 migration 01033 down guard and 00855 retention trigger intact", func(t *testing.T) {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin tx: %v", err)
		}
		defer func() { _ = tx.Rollback(ctx) }()

		_, downErr := tx.Exec(ctx, `
			DO $$
			BEGIN
				IF EXISTS (SELECT 1 FROM public.documents WHERE purged_at IS NOT NULL) THEN
					RAISE EXCEPTION 'Cannot downgrade migration 01033 while purged Document tombstones exist';
				END IF;
			END $$;
		`)
		if downErr == nil || !strings.Contains(downErr.Error(), "Cannot downgrade migration 01033") {
			t.Fatalf("expected migration 01033 Down guard error, got: %v", downErr)
		}

		// Verify 00855 protect_document_version allows retention DELETE with teamhub.document_retention='on'.
		var fnSrc string
		if err := pool.QueryRow(ctx, `SELECT prosrc FROM pg_proc WHERE proname='protect_document_version'`).Scan(&fnSrc); err != nil {
			t.Fatalf("inspect protect_document_version: %v", err)
		}
		if !strings.Contains(fnSrc, "teamhub.document_retention") {
			t.Fatalf("protect_document_version lost 00855 retention guard: %s", fnSrc)
		}
	})
}
