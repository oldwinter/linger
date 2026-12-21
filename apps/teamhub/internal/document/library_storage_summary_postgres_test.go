package document

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

func TestGetStorageSummaryPostgres(t *testing.T) {
	ctx := context.Background()
	pool, _ := setupIsolatedLibraryTrashPool(t)

	objStore, err := artifactstore.NewLocalStore(t.TempDir(), 64<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	svc := NewWithObjectStore(pool, objStore)

	suffix := fmt.Sprintf("p2_%d", time.Now().UnixNano())
	tenantA := "ten_a_" + suffix
	tenantB := "ten_b_" + suffix
	accAlice := "acc_a_" + suffix
	accBob := "acc_b_" + suffix
	accOtherTenant := "acc_o_" + suffix
	actorAlice := "act_a_" + suffix
	actorBob := "act_b_" + suffix
	actorAgent := "act_ag_" + suffix
	actorOther := "act_o_" + suffix
	agentMgmt := "agm_" + suffix
	roomShared := "room_sh_" + suffix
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
		($3,$3||'@example.com','x')`, accAlice, accBob, accOtherTenant)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$2,'human','Alice',$3,NULL),
		($4,$2,'human','Bob',$5,NULL),
		($6,$2,'agent','Research Helper',NULL,'agent-'||$6),
		($7,$8,'human','Mallory',$9,NULL)`,
		actorAlice, tenantA, accAlice,
		actorBob, accBob,
		actorAgent,
		actorOther, tenantB, accOtherTenant)
	mustExec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
		computer_id,local_runtime_type,workspace_grant_id
	) VALUES($1,$2,$3,'active','test','test-model',$4,'comp_1','codex','grant_1')`,
		actorAgent, tenantA, agentMgmt, actorAlice)
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'Shared Room',$3)`,
		roomShared, tenantA, actorAlice)
	mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),
		($1,$2,$4,'member',$3),
		($1,$2,$5,'member',$3)`,
		roomShared, tenantA, actorAlice, actorBob, actorAgent)
	mustExec(`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES($1,$2,$3)`, wikiID, tenantA, actorAlice)

	putObject := func(content string) artifactstore.Object {
		t.Helper()
		obj, putErr := objStore.Put(ctx, strings.NewReader(content))
		if putErr != nil {
			t.Fatalf("objStore.Put: %v", putErr)
		}
		return obj
	}

	insertFileDoc := func(id, tenID, title, ownerID, ownerKind string, obj artifactstore.Object) string {
		t.Helper()
		shaHex := hex.EncodeToString(obj.SHA256[:])
		verID := "ver_" + id
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,$3,'pdf',$4,$5,$4,$5,'active')`, id, tenID, title, ownerID, ownerKind)
		mustExec(`INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
			VALUES($1,$2,$3,1,$4,'pdf','application/pdf',$5,$6,$7,'ordinary_upload',$8)`,
			verID, tenID, id, title, obj.Size, shaHex, obj.Key, ownerID)
		mustExec(`UPDATE documents SET current_version_id=$1 WHERE id=$2`, verID, id)
		return verID
	}

	// 1. Alice's owned files, including two docs sharing the exact same dedup object.
	dupObj := putObject(strings.Repeat("D", 4096))
	bigOwnedObj := putObject(strings.Repeat("A", 12000))
	docAlice1 := "doc_a1_" + suffix
	docAlice2 := "doc_a2_" + suffix
	docAliceBig := "doc_abig_" + suffix
	insertFileDoc(docAlice1, tenantA, "Duplicate-1.pdf", actorAlice, "human", dupObj)
	insertFileDoc(docAlice2, tenantA, "Duplicate-2.pdf", actorAlice, "human", dupObj)
	insertFileDoc(docAliceBig, tenantA, "Big-Owned.pdf", actorAlice, "human", bigOwnedObj)

	// 2. Research Helper (Alice's Agent) creates a large doc bound to Shared Room.
	// Scope = shared (owner != Alice human), Capabilities: delete=true, can_restore=true (effective owner).
	agentObj := putObject(strings.Repeat("H", 9000))
	docAgent := "doc_ag_" + suffix
	insertFileDoc(docAgent, tenantA, "Helper-Brief.pdf", actorAgent, "agent", agentObj)
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,role,status)
		VALUES($1,$2,$3,'room',$4,'editor','active')`, "bind_ag_"+suffix, tenantA, docAgent, roomShared)

	// 3. Bob's doc shared into Shared Room where Alice is Room owner (manager on doc, NOT effective owner).
	// Scope = shared, Capabilities: delete=true, can_restore=false.
	bobSharedObj := putObject(strings.Repeat("S", 7000))
	docBobShared := "doc_bsh_" + suffix
	insertFileDoc(docBobShared, tenantA, "Bob-Shared.pdf", actorBob, "human", bobSharedObj)
	mustExec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,role,status)
		VALUES($1,$2,$3,'room',$4,'manager','active')`, "bind_bsh_"+suffix, tenantA, docBobShared, roomShared)

	// 4. Bob's PRIVATE doc in Tenant A (must NOT leak to Alice!).
	bobPrivateObj := putObject(strings.Repeat("P", 99999))
	docBobPrivate := "doc_bpriv_" + suffix
	insertFileDoc(docBobPrivate, tenantA, "Bob-Secret.pdf", actorBob, "human", bobPrivateObj)

	// 5. Mallory's doc in Tenant B (must NOT leak to Alice, and Tenant B query by Alice must fail with ErrNotFound!).
	otherObj := putObject(strings.Repeat("M", 88888))
	docOther := "doc_other_" + suffix
	insertFileDoc(docOther, tenantB, "TenantB-Secret.pdf", actorOther, "human", otherObj)

	// 6. Add 20 extra small owned docs so total accessible docs > 20, verifying Top 20 cap.
	for i := 0; i < 20; i++ {
		smallObj := putObject(fmt.Sprintf("small-doc-%02d-%s", i, strings.Repeat("x", i+1)))
		insertFileDoc(fmt.Sprintf("doc_sm_%02d_%s", i, suffix), tenantA, fmt.Sprintf("Small-%02d.pdf", i), actorAlice, "human", smallObj)
	}

	// 7. Trash one doc owned by Alice so Trash metrics + snapshot token are non-empty.
	trashObj := putObject(strings.Repeat("T", 5500))
	docTrash := "doc_trash_" + suffix
	insertFileDoc(docTrash, tenantA, "Trashed-File.pdf", actorAlice, "human", trashObj)
	if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, DocumentID: docTrash}); err != nil {
		t.Fatalf("Trash: %v", err)
	}

	// Cross-tenant isolation check.
	if _, err := svc.GetStorageSummary(ctx, StorageSummaryInput{
		AccountID: accAlice,
		TenantID:  tenantB,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant GetStorageSummary err=%v want ErrNotFound", err)
	}

	// Invalid tenant ID rejection.
	if _, err := svc.GetStorageSummary(ctx, StorageSummaryInput{
		AccountID: accAlice,
		TenantID:  " " + tenantA,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("whitespace tenantID err=%v want ErrInvalidInput", err)
	}

	// Remote mode (IncludeDatabaseSize=false): database_size_bytes must be nil.
	summary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{
		AccountID:           accAlice,
		TenantID:            tenantA,
		IncludeDatabaseSize: false,
	})
	if err != nil {
		t.Fatalf("GetStorageSummary: %v", err)
	}
	if summary.DatabaseSizeBytes != nil {
		t.Fatalf("expected nil DatabaseSizeBytes when IncludeDatabaseSize=false, got %d", *summary.DatabaseSizeBytes)
	}

	// Verify counts: Alice owns 3 + 20 = 23 active docs; shared accessible = 2 (docAgent + docBobShared); total = 25.
	// Neither Bob's private doc nor Tenant B's doc may be counted.
	if summary.ActiveDocumentsCount != 25 {
		t.Fatalf("ActiveDocumentsCount=%d want 25", summary.ActiveDocumentsCount)
	}
	if summary.Owned.DocumentsCount != 23 || summary.Shared.DocumentsCount != 2 {
		t.Fatalf("scope counts owned=%d shared=%d want 23, 2", summary.Owned.DocumentsCount, summary.Shared.DocumentsCount)
	}
	// Verify deduplication: docAlice1 and docAlice2 share dupObj (4096 bytes), so logical - unique == 4096.
	if summary.ActiveLogicalBytes-summary.ActiveUniqueBytes != dupObj.Size {
		t.Fatalf("dedup delta=%d (logical=%d unique=%d) want %d",
			summary.ActiveLogicalBytes-summary.ActiveUniqueBytes,
			summary.ActiveLogicalBytes, summary.ActiveUniqueBytes, dupObj.Size)
	}
	if summary.Owned.LogicalBytes-summary.Owned.UniqueBytes != dupObj.Size {
		t.Fatalf("owned dedup delta=%d want %d", summary.Owned.LogicalBytes-summary.Owned.UniqueBytes, dupObj.Size)
	}
	if summary.Shared.LogicalBytes != agentObj.Size+bobSharedObj.Size || summary.Shared.UniqueBytes != agentObj.Size+bobSharedObj.Size {
		t.Fatalf("shared bytes logical=%d unique=%d want %d", summary.Shared.LogicalBytes, summary.Shared.UniqueBytes, agentObj.Size+bobSharedObj.Size)
	}

	// Verify Top 20 large documents order, no private/cross-tenant leaks, and exact capabilities.
	if len(summary.TopLargeDocuments) != 20 {
		t.Fatalf("len(TopLargeDocuments)=%d want 20", len(summary.TopLargeDocuments))
	}
	for _, item := range summary.TopLargeDocuments {
		if item.ID == docBobPrivate || item.ID == docOther || item.ID == docTrash {
			t.Fatalf("unexpected inaccessible or trashed document leaked into TopLargeDocuments: %+v", item)
		}
	}
	if summary.TopLargeDocuments[0].ID != docAliceBig || summary.TopLargeDocuments[0].Scope != StorageDocumentScopeOwned || !summary.TopLargeDocuments[0].Capabilities.Delete || !summary.TopLargeDocuments[0].Capabilities.CanRestore {
		t.Fatalf("top[0]=%+v want docAliceBig owned delete=true can_restore=true", summary.TopLargeDocuments[0])
	}
	if summary.TopLargeDocuments[1].ID != docAgent || summary.TopLargeDocuments[1].Scope != StorageDocumentScopeShared || !summary.TopLargeDocuments[1].Capabilities.Delete || !summary.TopLargeDocuments[1].Capabilities.CanRestore {
		t.Fatalf("top[1]=%+v want docAgent shared delete=true can_restore=true", summary.TopLargeDocuments[1])
	}
	if summary.TopLargeDocuments[2].ID != docBobShared || summary.TopLargeDocuments[2].Scope != StorageDocumentScopeShared || !summary.TopLargeDocuments[2].Capabilities.Delete || summary.TopLargeDocuments[2].Capabilities.CanRestore {
		t.Fatalf("top[2]=%+v want docBobShared shared delete=true can_restore=false", summary.TopLargeDocuments[2])
	}

	// Verify by_owner ordering (Alice > Research Helper > Bob).
	if len(summary.ByOwner) != 3 {
		t.Fatalf("len(ByOwner)=%d want 3: %+v", len(summary.ByOwner), summary.ByOwner)
	}
	if summary.ByOwner[0].Owner.ID != actorAlice || summary.ByOwner[0].Scope != StorageDocumentScopeOwned || summary.ByOwner[0].DocumentsCount != 23 {
		t.Fatalf("by_owner[0]=%+v want Alice owned 23", summary.ByOwner[0])
	}
	if summary.ByOwner[1].Owner.ID != actorAgent || summary.ByOwner[1].Scope != StorageDocumentScopeShared || summary.ByOwner[1].UniqueBytes != agentObj.Size {
		t.Fatalf("by_owner[1]=%+v want Research Helper", summary.ByOwner[1])
	}
	if summary.ByOwner[2].Owner.ID != actorBob || summary.ByOwner[2].Scope != StorageDocumentScopeShared || summary.ByOwner[2].UniqueBytes != bobSharedObj.Size {
		t.Fatalf("by_owner[2]=%+v want Bob shared only (no private doc bytes)", summary.ByOwner[2])
	}

	// Verify 1:1 parity with ListTrash and end-to-end PurgeTrash using trash_snapshot_token.
	trashPage, err := svc.ListTrash(ctx, ListTrashInput{AccountID: accAlice, TenantID: tenantA, Limit: 50})
	if err != nil {
		t.Fatalf("ListTrash: %v", err)
	}
	if summary.TrashDocumentsCount != trashPage.TotalCount ||
		summary.TrashReclaimableBytes != trashPage.TotalSizeBytes ||
		summary.TrashLogicalBytes != trashPage.LogicalSizeBytes ||
		summary.TrashSnapshotToken != trashPage.SnapshotToken {
		t.Fatalf("trash mismatch summary=(%d,%d,%d,%s) listTrash=(%d,%d,%d,%s)",
			summary.TrashDocumentsCount, summary.TrashReclaimableBytes, summary.TrashLogicalBytes, summary.TrashSnapshotToken,
			trashPage.TotalCount, trashPage.TotalSizeBytes, trashPage.LogicalSizeBytes, trashPage.SnapshotToken)
	}
	purgeRes, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID:             accAlice,
		TenantID:              tenantA,
		PurgeAll:              true,
		ExpectedSnapshotToken: summary.TrashSnapshotToken,
	})
	if err != nil {
		t.Fatalf("PurgeTrash with summary snapshot token: %v", err)
	}
	if purgeRes.PurgedDocuments != 1 || purgeRes.FreedBytes != trashObj.Size {
		t.Fatalf("purgeRes=%+v want purged=1 freed=%d", purgeRes, trashObj.Size)
	}

	// Local mode (IncludeDatabaseSize=true) in a multi-tenant DB (tenantA + tenantB):
	// database_size_bytes MUST remain nil so whole-DB size is never leaked or
	// misattributed across Tenants.
	localMultiTenantSummary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{
		AccountID:           accAlice,
		TenantID:            tenantA,
		IncludeDatabaseSize: true,
	})
	if err != nil {
		t.Fatalf("GetStorageSummary(local multi-tenant): %v", err)
	}
	if localMultiTenantSummary.DatabaseSizeBytes != nil {
		t.Fatalf("expected nil DatabaseSizeBytes in multi-tenant DB, got %d", *localMultiTenantSummary.DatabaseSizeBytes)
	}
	if localMultiTenantSummary.TrashDocumentsCount != 0 || localMultiTenantSummary.TrashReclaimableBytes != 0 {
		t.Fatalf("expected empty trash after purge, got count=%d bytes=%d", localMultiTenantSummary.TrashDocumentsCount, localMultiTenantSummary.TrashReclaimableBytes)
	}
}

func TestGetStorageSummarySingleTenantLocalDatabaseSizePostgres(t *testing.T) {
	ctx := context.Background()
	pool, _ := setupIsolatedLibraryTrashPool(t)
	svc := New(pool)

	suffix := fmt.Sprintf("st_%d", time.Now().UnixNano())
	tenantA := "ten_single_" + suffix
	tenantB := "ten_second_" + suffix
	accA := "acc_single_" + suffix
	accB := "acc_second_" + suffix
	actorA := "act_single_" + suffix
	actorB := "act_second_" + suffix

	if _, err := pool.Exec(ctx, `INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x'),($2,$2||'@example.com','x')`, accA, accB); err != nil {
		t.Fatalf("insert accounts: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES ($1,$2,'human','Solo',$3,NULL)`, actorA, tenantA, accA); err != nil {
		t.Fatalf("insert actorA: %v", err)
	}

	// Exclusive single-tenant local DB returns positive database_size_bytes.
	singleSummary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{
		AccountID:           accA,
		TenantID:            tenantA,
		IncludeDatabaseSize: true,
	})
	if err != nil {
		t.Fatalf("GetStorageSummary(single-tenant local): %v", err)
	}
	if singleSummary.DatabaseSizeBytes == nil || *singleSummary.DatabaseSizeBytes <= 0 {
		t.Fatalf("expected positive DatabaseSizeBytes for exclusive single-tenant local DB, got %v", singleSummary.DatabaseSizeBytes)
	}

	// P1-5: Adding a suspended, completely empty second enterprise organization
	// (zero actors, zero documents, zero rooms) MUST suppress whole-DB size.
	orgSuspendedID := "org_susp_" + suffix
	tenantSuspended := "ten_susp_" + suffix
	if _, err := pool.Exec(ctx, `
		INSERT INTO enterprise_organizations(id,tenant_id,slug,display_name,status)
		VALUES ($1,$2,$3,'Suspended Org','suspended')
	`, orgSuspendedID, tenantSuspended, "susp-"+suffix); err != nil {
		t.Fatalf("insert suspended enterprise_organization: %v", err)
	}
	withSuspendedOrgSummary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{
		AccountID:           accA,
		TenantID:            tenantA,
		IncludeDatabaseSize: true,
	})
	if err != nil {
		t.Fatalf("GetStorageSummary(with suspended second org): %v", err)
	}
	if withSuspendedOrgSummary.DatabaseSizeBytes != nil {
		t.Fatalf("expected nil DatabaseSizeBytes when suspended empty second org exists, got %d", *withSuspendedOrgSummary.DatabaseSizeBytes)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM enterprise_organizations WHERE id=$1`, orgSuspendedID); err != nil {
		t.Fatalf("delete suspended enterprise_organization: %v", err)
	}

	// Adding a second Tenant actor also suppresses whole-DB size reporting.
	if _, err := pool.Exec(ctx, `INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES ($1,$2,'human','Second',$3,NULL)`, actorB, tenantB, accB); err != nil {
		t.Fatalf("insert actorB: %v", err)
	}
	multiSummary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{
		AccountID:           accA,
		TenantID:            tenantA,
		IncludeDatabaseSize: true,
	})
	if err != nil {
		t.Fatalf("GetStorageSummary(after second tenant added): %v", err)
	}
	if multiSummary.DatabaseSizeBytes != nil {
		t.Fatalf("expected nil DatabaseSizeBytes once second Tenant exists, got %d", *multiSummary.DatabaseSizeBytes)
	}
}
