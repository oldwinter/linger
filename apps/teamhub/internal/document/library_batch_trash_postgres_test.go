package document

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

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

	store, err := artifactstore.NewLocalStore(t.TempDir(), 64<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	svc := NewWithObjectStore(pool, store)

	suffix := fmt.Sprintf("p1_%d", time.Now().UnixNano())
	tenantID := "ten_" + suffix
	accAlice := "acc_a_" + suffix
	accBob := "acc_b_" + suffix
	actorAlice := "act_a_" + suffix
	actorBob := "act_b_" + suffix
	actorAgent := "act_ag_" + suffix
	agentMgmt := "agm_" + suffix
	wikiID := "wiki_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES($1,$1||'@example.com','x'),($2,$2||'@example.com','x')`, accAlice, accBob)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$2,'human','Alice',$3,NULL),
		($4,$2,'human','Bob',$5,NULL),
		($6,$2,'agent','Research Agent',NULL,'agent-'||$6)`,
		actorAlice, tenantID, accAlice, actorBob, accBob, actorAgent)
	mustExec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
		computer_id,local_runtime_type,workspace_grant_id
	) VALUES($1,$2,$3,'active','test','test-model',$4,'comp_1','codex','grant_1')`,
		actorAgent, tenantID, agentMgmt, actorAlice)
	mustExec(`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES($1,$2,$3)`, wikiID, tenantID, actorAlice)

	putObject := func(content string) artifactstore.Object {
		t.Helper()
		obj, putErr := store.Put(ctx, strings.NewReader(content))
		if putErr != nil {
			t.Fatalf("store.Put: %v", putErr)
		}
		return obj
	}

	insertFileDoc := func(id, title, ownerID, ownerKind string, obj artifactstore.Object, parentPlacementID *string) {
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
		// Now folder looks empty; non-recursive delete must succeed despite trashed placement row.
		if err := svc.DeleteFolder(ctx, DeleteFolderInput{AccountID: accAlice, TenantID: tenantID, PlacementID: folder.ID}); err != nil {
			t.Fatalf("DeleteFolder after trashing all docs failed: %v", err)
		}
		// Restoring the doc must succeed and put it at root (parent_id=nil).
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
		// Wiki doc must remain active and moved safely to root.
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

		// Test folder_only mode first.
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
		if resOnly.DeletedFolders != 1 || resOnly.TrashedDocuments != 0 || resOnly.KeptDocuments != 1 {
			t.Fatalf("folder_only res=%+v want folders=1 trashed=0 kept=1", resOnly)
		}

		// Now test include_deletable_documents with nested folder + mixed deletable/read-only docs.
		sfRoot, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "AgentOutputs"})
		if err != nil {
			t.Fatalf("CreateSharedFolder sfRoot: %v", err)
		}
		sfChild, err := svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: accAlice, TenantID: tenantID, Name: "NestedScrapes", ParentID: &sfRoot.ID})
		if err != nil {
			t.Fatalf("CreateSharedFolder sfChild: %v", err)
		}
		for _, mv := range []struct {
			docID, parentID string
		}{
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
		// Bob's doc must remain active and Alice can still restore her Agent's doc.
		if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, DocumentID: docAgent1}); err != nil {
			t.Fatalf("Restore Agent-owned doc by effective human owner failed: %v", err)
		}
		// Bob must NOT be able to restore Alice's Agent's doc.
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

		// Create native BlockNote doc with body, revision, text, and asset.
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

		// Attach an active execution context to docRunning so PurgeTrash must skip it.
		mustExec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,document_id)
			VALUES($1,$2,$3,$4,'document','active',$5)`, "ctx_run_"+suffix, tenantID, actorAgent, agentMgmt, docRunning)

		// Trash docSharedA, docUnique, docNative, docRunning — leave docSharedB ACTIVE!
		for _, id := range []string{docSharedA, docUnique, docNative, docRunning} {
			if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: id}); err != nil {
				t.Fatalf("Trash %s: %v", id, err)
			}
		}

		// Bob's trash must be isolated and empty.
		bobTrash, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accBob, TenantID: tenantID, Limit: 20})
		if err != nil {
			t.Fatalf("Bob ListTrash: %v", err)
		}
		if bobTrash.TotalCount != 0 || len(bobTrash.Items) != 0 {
			t.Fatalf("Bob should not see Alice trash: %+v", bobTrash)
		}

		// Alice sees her trashed items.
		aliceTrash, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accAlice, TenantID: tenantID, Limit: 20})
		if err != nil {
			t.Fatalf("Alice ListTrash: %v", err)
		}
		if aliceTrash.TotalCount < 4 {
			t.Fatalf("Alice ListTrash total=%d want >=4", aliceTrash.TotalCount)
		}

		// Purge [docSharedA, docUnique, docNative, docRunning].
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

		// CRITICAL: sharedObj MUST still exist on disk because docSharedB still references it!
		if _, headErr := store.Head(ctx, sharedObj.Key); headErr != nil {
			t.Fatalf("shared object was erroneously deleted while active docSharedB still references it: %v", headErr)
		}
		// uniqueObj and assetObj MUST be physically removed from disk.
		if _, headErr := store.Head(ctx, uniqueObj.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("unique object still exists after purge: err=%v", headErr)
		}
		if _, headErr := store.Head(ctx, assetObj.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("asset object still exists after purge: err=%v", headErr)
		}
		// runningObj MUST still exist because docRunning was skipped.
		if _, headErr := store.Head(ctx, runningObj.Key); headErr != nil {
			t.Fatalf("running doc object should not have been deleted: %v", headErr)
		}

		// Tombstone row MUST remain on documents with purged_at NOT NULL and cannot be restored or hard-deleted.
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
		// Native doc payload tables must be empty.
		for _, tbl := range []string{"document_bodies", "document_revisions", "document_texts", "document_assets"} {
			var cnt int
			if err := pool.QueryRow(ctx, "SELECT COUNT(*) FROM "+tbl+" WHERE document_id=$1", docNative).Scan(&cnt); err != nil {
				t.Fatalf("count %s: %v", tbl, err)
			}
			if cnt != 0 {
				t.Fatalf("%s still has %d rows for purged docNative", tbl, cnt)
			}
		}

		// Now trash and purge docSharedB -> sharedObj has zero remaining refs and MUST be freed!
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
		if _, headErr := store.Head(ctx, sharedObj.Key); !errors.Is(headErr, os.ErrNotExist) {
			t.Fatalf("shared object should now be deleted after last reference purged: err=%v", headErr)
		}
		// Silence unused import check for bytes if needed.
		_ = bytes.Equal(nil, nil)
	})
}
