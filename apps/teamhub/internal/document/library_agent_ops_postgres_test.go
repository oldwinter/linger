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

func TestLibraryAgentOpsTenantPinningIdempotencyAndPurgePostgres(t *testing.T) {
	ctx := context.Background()
	pool, _ := setupIsolatedLibraryTrashPool(t)

	objStore, err := artifactstore.NewLocalStore(t.TempDir(), 64<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	svc := NewWithObjectStore(pool, objStore)

	suffix := fmt.Sprintf("ag_%d", time.Now().UnixNano())
	tenantA := "ten_a_" + suffix
	tenantB := "ten_b_" + suffix
	accAlice := "acc_a_" + suffix
	accBob := "acc_b_" + suffix
	actorAliceA := "act_aa_" + suffix
	actorBobB := "act_bb_" + suffix
	actorAgentA := "act_ag_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES($1,$1||'@example.com','x'),($2,$2||'@example.com','x')`, accAlice, accBob)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$2,'human','Alice A',$5,NULL),
		($3,$4,'human','Bob B',$6,NULL),
		($7,$2,'agent','Alice AnotherMe',NULL,'agent-'||$7)`,
		actorAliceA, tenantA, actorBobB, tenantB, accAlice, accBob, actorAgentA)
	mustExec(`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES($1,$2,$3)`, "wiki_"+suffix, tenantA, actorAliceA)

	insertDoc := func(tenantID, docID, title, ownerID string, body string) {
		t.Helper()
		obj, putErr := objStore.Put(ctx, strings.NewReader(body))
		if putErr != nil {
			t.Fatalf("objStore.Put: %v", putErr)
		}
		verID := "ver_" + docID
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,$3,'pdf',$4,'human',$4,'human','active')`, docID, tenantID, title, ownerID)
		mustExec(`INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
			VALUES($1,$2,$3,1,$4,'pdf','application/pdf',$5,$6,$7,'ordinary_upload',$8)`,
			verID, tenantID, docID, title, obj.Size, hex.EncodeToString(obj.SHA256[:]), obj.Key, ownerID)
		mustExec(`UPDATE documents SET current_version_id=$1 WHERE id=$2`, verID, docID)
	}

	docA1 := "doc_a1_" + suffix
	docA2Protected := "doc_a2_" + suffix
	docB1 := "doc_b1_" + suffix
	insertDoc(tenantA, docA1, "Tenant A Report", actorAliceA, "report payload tenant A")
	insertDoc(tenantA, docA2Protected, "Tenant A Protected Source", actorAliceA, "protected wiki source payload")
	insertDoc(tenantB, docB1, "Tenant B Secret", actorBobB, "secret payload tenant B")

	// Mark docA2Protected as referenced by wiki_source_items so purge skips it.
	mustExec(`INSERT INTO wiki_source_items(tenant_id,owner_actor_id,source_key,content_sha256,document_id,document_version_id)
		VALUES($1,$2,$3,$4,$5,$6)`,
		tenantA, actorAliceA, "src:"+suffix, strings.Repeat("a", 64), docA2Protected, "ver_"+docA2Protected)

	// 1. Tenant pinning in Trash / BatchTrash / Restore prevents crossing Tenants even when AccountID owns the document in another Tenant.
	if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, TenantID: tenantB, DocumentID: docA1}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("wrong-tenant Trash of own doc got %v want ErrNotFound", err)
	}
	if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, TenantID: tenantA, DocumentID: docB1}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant Trash got %v want ErrNotFound", err)
	}
	batchCross, err := svc.BatchTrash(ctx, BatchTrashInput{AccountID: accAlice, TenantID: tenantB, DocumentIDs: []string{docA1}})
	if err != nil || len(batchCross.Succeeded) != 0 || len(batchCross.Failed) != 1 || batchCross.Failed[0].Code != "NOT_FOUND" {
		t.Fatalf("wrong-tenant BatchTrash unexpected result: %+v err=%v", batchCross, err)
	}
	if _, err := svc.PlanMoveLibraryDocumentsToTrash(ctx, PlanMoveLibraryDocumentsToTrashInput{
		AccountID: accAlice, TenantID: tenantB, DocumentIDs: []string{docA1},
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("wrong-tenant PlanMove got %v want ErrNotFound", err)
	}

	// Trash docB1 legitimately in tenantB as Bob, then verify Alice in tenantA cannot restore it, and Alice in tenantB cannot restore her own docA1 once trashed.
	if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accBob, TenantID: tenantB, DocumentID: docB1}); err != nil {
		t.Fatalf("tenantB Trash: %v", err)
	}
	if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, TenantID: tenantA, DocumentID: docB1}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant Restore got %v want ErrNotFound", err)
	}
	if _, err := svc.InspectLibraryTrashRestoreDocument(ctx, InspectLibraryTrashRestoreInput{
		AccountID: accAlice, TenantID: tenantA, DocumentID: docB1,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant InspectRestore got %v want ErrNotFound", err)
	}

	// 2. Tier B PlanMove -> stale version conflict -> Move with operation_id -> Restore -> Move replay -> cross-op conflict.
	movePlan, err := svc.PlanMoveLibraryDocumentsToTrash(ctx, PlanMoveLibraryDocumentsToTrashInput{
		AccountID: accAlice, TenantID: tenantA, DocumentIDs: []string{docA1, docA2Protected},
	})
	if err != nil || movePlan.EligibleCount != 2 || !strings.HasPrefix(movePlan.StateVersion, "ltrashv1:") {
		t.Fatalf("PlanMove unexpected: %+v err=%v", movePlan, err)
	}
	_, err = svc.MoveAgentLibraryDocumentsToTrash(ctx, MoveAgentLibraryDocumentsToTrashInput{
		AccountID: accAlice, TenantID: tenantA, AgentActorID: actorAgentA, OwnerActorID: actorAliceA,
		DocumentIDs: []string{docA1, docA2Protected}, HasExpectedStateVersion: true, ExpectedStateVersion: "ltrashv1:stale",
	})
	var vcErr *VersionConflictError
	if !errors.As(err, &vcErr) || vcErr.CurrentStateVersion != movePlan.StateVersion {
		t.Fatalf("stale move expected VersionConflictError with %q, got %v", movePlan.StateVersion, err)
	}
	moveRes, err := svc.MoveAgentLibraryDocumentsToTrash(ctx, MoveAgentLibraryDocumentsToTrashInput{
		AccountID: accAlice, TenantID: tenantA, AgentActorID: actorAgentA, OwnerActorID: actorAliceA,
		DocumentIDs: []string{docA1, docA2Protected}, HasExpectedStateVersion: true, ExpectedStateVersion: movePlan.StateVersion,
		OperationID: "op_pg_move_1",
	})
	if err != nil || len(moveRes.Succeeded) != 2 || len(moveRes.AlreadyTrashed) != 0 || len(moveRes.Failed) != 0 {
		t.Fatalf("MoveAgent unexpected: %+v err=%v", moveRes, err)
	}
	// Moving already-trashed documents with a fresh op ID records them in AlreadyTrashed (0 newly Succeeded).
	noopMoveRes, err := svc.MoveAgentLibraryDocumentsToTrash(ctx, MoveAgentLibraryDocumentsToTrashInput{
		AccountID: accAlice, TenantID: tenantA, AgentActorID: actorAgentA, OwnerActorID: actorAliceA,
		DocumentIDs: []string{docA1, docA2Protected}, OperationID: "op_pg_move_noop",
	})
	if err != nil || len(noopMoveRes.Succeeded) != 0 || len(noopMoveRes.AlreadyTrashed) != 2 || len(noopMoveRes.Failed) != 0 {
		t.Fatalf("MoveAgent already-trashed no-op unexpected: %+v err=%v", noopMoveRes, err)
	}
	if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, TenantID: tenantB, DocumentID: docA1}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("wrong-tenant Restore of own trashed doc got %v want ErrNotFound", err)
	}

	// Restore docA1 with a new op ID, then replay op_pg_move_1 -> returns original result without re-trashing.
	restorePlan, err := svc.InspectLibraryTrashRestoreDocument(ctx, InspectLibraryTrashRestoreInput{
		AccountID: accAlice, TenantID: tenantA, DocumentID: docA1,
	})
	if err != nil || restorePlan.Status != "trashed" {
		t.Fatalf("InspectRestore unexpected: %+v err=%v", restorePlan, err)
	}
	restoreRes, err := svc.RestoreAgentLibraryTrashDocument(ctx, RestoreAgentLibraryTrashInput{
		AccountID: accAlice, TenantID: tenantA, AgentActorID: actorAgentA, OwnerActorID: actorAliceA,
		DocumentID: docA1, HasExpectedStateVersion: true, ExpectedStateVersion: restorePlan.StateVersion,
		OperationID: "op_pg_restore_1",
	})
	if err != nil || !restoreRes.Restored {
		t.Fatalf("RestoreAgent unexpected: %+v err=%v", restoreRes, err)
	}
	replayMove, err := svc.MoveAgentLibraryDocumentsToTrash(ctx, MoveAgentLibraryDocumentsToTrashInput{
		AccountID: accAlice, TenantID: tenantA, AgentActorID: actorAgentA, OwnerActorID: actorAliceA,
		DocumentIDs: []string{docA1, docA2Protected}, HasExpectedStateVersion: true, ExpectedStateVersion: movePlan.StateVersion,
		OperationID: "op_pg_move_1",
	})
	if err != nil || replayMove.StateVersion != moveRes.StateVersion {
		t.Fatalf("MoveAgent replay unexpected: %+v err=%v", replayMove, err)
	}
	// Cross-action operation_id reuse fails closed with ErrIdempotencyConflict.
	if _, err := svc.RestoreAgentLibraryTrashDocument(ctx, RestoreAgentLibraryTrashInput{
		AccountID: accAlice, TenantID: tenantA, AgentActorID: actorAgentA, OwnerActorID: actorAliceA,
		DocumentID: docA1, OperationID: "op_pg_move_1",
	}); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("cross-action op_id reuse got %v want ErrIdempotencyConflict", err)
	}

	// 3. PlanPurgeTrash + restore+re-trash TOCTOU + protected-item skipping execution.
	if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, TenantID: tenantA, DocumentID: docA1}); err != nil {
		t.Fatalf("re-trash docA1: %v", err)
	}
	purgePlan1, err := svc.PlanPurgeTrash(ctx, PlanPurgeTrashInput{
		AccountID: accAlice, TenantID: tenantA, DocumentIDs: []string{docA1, docA2Protected},
	})
	if err != nil || purgePlan1.EligibleCount != 1 || purgePlan1.ProtectedCount != 1 || purgePlan1.ReclaimableBytes <= 0 || !strings.HasPrefix(purgePlan1.StateVersion, "lpurgev1:") {
		t.Fatalf("PlanPurgeTrash selective unexpected: %+v err=%v", purgePlan1, err)
	}
	staleTargets := make([]PurgeTrashTarget, 0, len(purgePlan1.Targets))
	for _, tgt := range purgePlan1.Targets {
		staleTargets = append(staleTargets, PurgeTrashTarget{DocumentID: tgt.DocumentID, ExpectedTrashedAt: tgt.TrashedAt})
	}
	// Restore and re-trash docA1 so trashed_at advances -> frozen targets fail with ErrTrashSnapshotChanged!
	if err := svc.Restore(ctx, RestoreDocumentInput{AccountID: accAlice, TenantID: tenantA, DocumentID: docA1}); err != nil {
		t.Fatalf("restore before re-trash: %v", err)
	}
	if err := svc.Trash(ctx, TrashDocumentInput{AccountID: accAlice, TenantID: tenantA, DocumentID: docA1}); err != nil {
		t.Fatalf("second trash: %v", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID: accAlice, TenantID: tenantA, Targets: staleTargets, TargetsPresent: true,
	}); !errors.Is(err, ErrTrashSnapshotChanged) {
		t.Fatalf("PurgeTrash after restore+re-trash got %v want ErrTrashSnapshotChanged", err)
	}

	// Re-plan and purge -> purges docA1, skips protected docA2Protected!
	purgePlan2, err := svc.PlanPurgeTrash(ctx, PlanPurgeTrashInput{
		AccountID: accAlice, TenantID: tenantA, DocumentIDs: []string{docA1, docA2Protected},
	})
	if err != nil || purgePlan2.StateVersion == purgePlan1.StateVersion {
		t.Fatalf("PlanPurgeTrash after re-trash must produce new version: p1=%q p2=%q err=%v", purgePlan1.StateVersion, purgePlan2.StateVersion, err)
	}
	freshTargets := make([]PurgeTrashTarget, 0, len(purgePlan2.Targets))
	for _, tgt := range purgePlan2.Targets {
		freshTargets = append(freshTargets, PurgeTrashTarget{DocumentID: tgt.DocumentID, ExpectedTrashedAt: tgt.TrashedAt})
	}
	purgeRes, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID: accAlice, TenantID: tenantA, Targets: freshTargets, TargetsPresent: true,
		ExpectedEligibleDigest: purgePlan2.EligibleDigest,
	})
	if err != nil || purgeRes.PurgedDocuments != 1 || purgeRes.SkippedDocuments != 1 || purgeRes.FreedBytes <= 0 {
		t.Fatalf("PurgeTrash unexpected result: %+v err=%v", purgeRes, err)
	}
}

func TestLibraryAgentPurgeEligibilityDriftFailsClosedPostgres(t *testing.T) {
	ctx := context.Background()
	pool, _ := setupIsolatedLibraryTrashPool(t)

	objStore, err := artifactstore.NewLocalStore(t.TempDir(), 64<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	svc := NewWithObjectStore(pool, objStore)

	suffix := fmt.Sprintf("elig_%d", time.Now().UnixNano())
	tenantID := "ten_el_" + suffix
	accountID := "acc_el_" + suffix
	actorID := "act_el_" + suffix
	docEligible := "doc_elig_" + suffix
	docProtected := "doc_prot_" + suffix
	assetID := "ast_lease_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES($1,$1||'@example.com','x')`, accountID)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES($1,$2,'human','Alice Elig',$3,NULL)`, actorID, tenantID, accountID)

	insertTrashedDoc := func(docID, title, payload string) {
		t.Helper()
		obj, putErr := objStore.Put(ctx, strings.NewReader(payload))
		if putErr != nil {
			t.Fatalf("objStore.Put: %v", putErr)
		}
		verID := "ver_" + docID
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,$3,'pdf',$4,'human',$4,'human','active')`, docID, tenantID, title, actorID)
		mustExec(`INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
			VALUES($1,$2,$3,1,$4,'pdf','application/pdf',$5,$6,$7,'ordinary_upload',$8)`,
			verID, tenantID, docID, title, obj.Size, hex.EncodeToString(obj.SHA256[:]), obj.Key, actorID)
		mustExec(`UPDATE documents SET current_version_id=$1 WHERE id=$2`, verID, docID)
		if trashErr := svc.Trash(ctx, TrashDocumentInput{AccountID: accountID, TenantID: tenantID, DocumentID: docID}); trashErr != nil {
			t.Fatalf("Trash(%s): %v", docID, trashErr)
		}
	}

	insertTrashedDoc(docEligible, "Eligible Trash Report", "eligible payload bytes")
	insertTrashedDoc(docProtected, "Protected Upload Lease Doc", "protected payload bytes")

	// Protect docProtected via an active upload lease in document_assets.
	mustExec(`INSERT INTO document_assets(
		id, tenant_id, document_id, created_by_actor_id, filename, media_type,
		sha256, size_bytes, content_object_id, status,
		upload_attempt_count, upload_attempt_id, upload_lease_token_hash,
		upload_lease_expires_at, upload_started_at
	) VALUES (
		$1, $2, $3, $4, 'lease.bin', 'application/octet-stream',
		$5, 1024, 'obj_lease_'||$1, 'planned',
		1, 'att_'||$1, decode(repeat('ab', 32), 'hex'),
		clock_timestamp() + interval '1 hour', clock_timestamp()
	)`, assetID, tenantID, docProtected, actorID, strings.Repeat("a", 64))

	// Plan BOTH purge_all and selective modes while docProtected has an active lease.
	planAll, err := svc.PlanPurgeTrash(ctx, PlanPurgeTrashInput{
		AccountID: accountID, TenantID: tenantID, PurgeAll: true,
	})
	if err != nil {
		t.Fatalf("PlanPurgeTrash(purge_all): %v", err)
	}
	wantDigest := ComputePurgeEligibleDigest([]string{docEligible})
	if planAll.EligibleCount != 1 || planAll.ProtectedCount != 1 ||
		planAll.EligibleDigest != wantDigest ||
		!strings.HasPrefix(planAll.SnapshotToken, "trash_") ||
		!strings.HasPrefix(planAll.StateVersion, "lpurgeallv1:") {
		t.Fatalf("unexpected purge_all plan: %+v", planAll)
	}
	if len(planAll.Targets) != 1 || planAll.Targets[0].DocumentID != docEligible || !planAll.Targets[0].Eligible {
		t.Fatalf("purge_all preview targets must contain only eligible docs, got %+v", planAll.Targets)
	}

	planSel, err := svc.PlanPurgeTrash(ctx, PlanPurgeTrashInput{
		AccountID: accountID, TenantID: tenantID, DocumentIDs: []string{docEligible, docProtected},
	})
	if err != nil {
		t.Fatalf("PlanPurgeTrash(selective): %v", err)
	}
	if planSel.EligibleCount != 1 || planSel.ProtectedCount != 1 ||
		planSel.EligibleDigest != wantDigest ||
		!strings.HasPrefix(planSel.StateVersion, "lpurgev1:") {
		t.Fatalf("unexpected selective plan: %+v", planSel)
	}
	frozenTargets := make([]PurgeTrashTarget, 0, len(planSel.Targets))
	for _, tgt := range planSel.Targets {
		frozenTargets = append(frozenTargets, PurgeTrashTarget{DocumentID: tgt.DocumentID, ExpectedTrashedAt: tgt.TrashedAt})
	}

	// Expire the upload lease WITHOUT touching documents.trashed_at -> docProtected flips from protected to eligible!
	mustExec(`UPDATE document_assets SET upload_lease_expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1`, assetID)

	// Re-planning MUST observe 2 eligible, 0 protected, AND a changed StateVersion & EligibleDigest (TOCTOU catches it).
	planAllAfter, err := svc.PlanPurgeTrash(ctx, PlanPurgeTrashInput{
		AccountID: accountID, TenantID: tenantID, PurgeAll: true,
	})
	if err != nil || planAllAfter.EligibleCount != 2 || planAllAfter.ProtectedCount != 0 ||
		planAllAfter.SnapshotToken != planAll.SnapshotToken ||
		planAllAfter.EligibleDigest == planAll.EligibleDigest ||
		planAllAfter.StateVersion == planAll.StateVersion {
		t.Fatalf("purge_all plan after lease expiry did not detect eligibility drift: before=%+v after=%+v err=%v", planAll, planAllAfter, err)
	}
	planSelAfter, err := svc.PlanPurgeTrash(ctx, PlanPurgeTrashInput{
		AccountID: accountID, TenantID: tenantID, DocumentIDs: []string{docEligible, docProtected},
	})
	if err != nil || planSelAfter.EligibleCount != 2 || planSelAfter.ProtectedCount != 0 ||
		planSelAfter.EligibleDigest == planSel.EligibleDigest ||
		planSelAfter.StateVersion == planSel.StateVersion {
		t.Fatalf("selective plan after lease expiry did not detect eligibility drift: before=%+v after=%+v err=%v", planSel, planSelAfter, err)
	}

	// Under transaction lock, BOTH purge_all AND selective PurgeTrash with the pre-expiry frozen ExpectedEligibleDigest
	// MUST fail closed with ErrTrashSnapshotChanged and delete 0 documents!
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID:              accountID,
		TenantID:               tenantID,
		PurgeAll:               true,
		ExpectedSnapshotToken:  planAll.SnapshotToken,
		ExpectedEligibleDigest: planAll.EligibleDigest,
	}); !errors.Is(err, ErrTrashSnapshotChanged) {
		t.Fatalf("purge_all after lease expiry: got %v want ErrTrashSnapshotChanged", err)
	}
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID:              accountID,
		TenantID:               tenantID,
		Targets:                frozenTargets,
		TargetsPresent:         true,
		ExpectedEligibleDigest: planSel.EligibleDigest,
	}); !errors.Is(err, ErrTrashSnapshotChanged) {
		t.Fatalf("selective PurgeTrash after lease expiry: got %v want ErrTrashSnapshotChanged", err)
	}

	// Verify 0 deletions: BOTH documents remain status='trashed' AND purged_at IS NULL.
	var survivingTrashed int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*)::int FROM documents
		WHERE tenant_id=$1 AND id=ANY($2::text[]) AND status='trashed' AND purged_at IS NULL
	`, tenantID, []string{docEligible, docProtected}).Scan(&survivingTrashed); err != nil {
		t.Fatalf("query surviving docs: %v", err)
	}
	if survivingTrashed != 2 {
		t.Fatalf("expected 0 deletions (2 surviving trashed docs), got %d", survivingTrashed)
	}

	// Reverse drift: re-protect docProtected while using planAllAfter (expecting 2 eligible) -> MUST also fail closed with 0 deletions!
	mustExec(`UPDATE document_assets SET upload_lease_expires_at = clock_timestamp() + interval '1 hour' WHERE id = $1`, assetID)
	if _, err := svc.PurgeTrash(ctx, PurgeTrashInput{
		AccountID:              accountID,
		TenantID:               tenantID,
		PurgeAll:               true,
		ExpectedSnapshotToken:  planAllAfter.SnapshotToken,
		ExpectedEligibleDigest: planAllAfter.EligibleDigest,
	}); !errors.Is(err, ErrTrashSnapshotChanged) {
		t.Fatalf("purge_all after reverse protection drift: got %v want ErrTrashSnapshotChanged", err)
	}
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*)::int FROM documents
		WHERE tenant_id=$1 AND id=ANY($2::text[]) AND status='trashed' AND purged_at IS NULL
	`, tenantID, []string{docEligible, docProtected}).Scan(&survivingTrashed); err != nil || survivingTrashed != 2 {
		t.Fatalf("expected 0 deletions after reverse drift, got count=%d err=%v", survivingTrashed, err)
	}
}

func TestLibraryAgentPurgeSingleEvaluationConsistencyPostgres(t *testing.T) {
	ctx := context.Background()
	pool, _ := setupIsolatedLibraryTrashPool(t)

	objStore, err := artifactstore.NewLocalStore(t.TempDir(), 64<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	svc := NewWithObjectStore(pool, objStore)

	suffix := fmt.Sprintf("seval_%d", time.Now().UnixNano())
	tenantID := "ten_se_" + suffix
	accountID := "acc_se_" + suffix
	actorID := "act_se_" + suffix
	docA := "doc_a_" + suffix
	docB := "doc_b_" + suffix
	assetB := "ast_b_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES($1,$1||'@example.com','x')`, accountID)
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES($1,$2,'human','Alice SingleEval',$3,NULL)`, actorID, tenantID, accountID)

	// Empty trash plan check: 0 matched, 0 eligible, empty digest, 0 targets.
	emptyPlan, err := svc.PlanPurgeTrash(ctx, PlanPurgeTrashInput{
		AccountID: accountID, TenantID: tenantID, PurgeAll: true,
	})
	if err != nil || emptyPlan.TotalMatched != 0 || emptyPlan.EligibleCount != 0 || emptyPlan.ProtectedCount != 0 ||
		len(emptyPlan.Targets) != 0 || emptyPlan.EligibleDigest != ComputePurgeEligibleDigest(nil) {
		t.Fatalf("empty trash plan unexpected: %+v err=%v", emptyPlan, err)
	}

	insertTrashedDoc := func(docID, title, payload string) int64 {
		t.Helper()
		obj, putErr := objStore.Put(ctx, strings.NewReader(payload))
		if putErr != nil {
			t.Fatalf("objStore.Put: %v", putErr)
		}
		verID := "ver_" + docID
		mustExec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,$3,'pdf',$4,'human',$4,'human','active')`, docID, tenantID, title, actorID)
		mustExec(`INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
			VALUES($1,$2,$3,1,$4,'pdf','application/pdf',$5,$6,$7,'ordinary_upload',$8)`,
			verID, tenantID, docID, title, obj.Size, hex.EncodeToString(obj.SHA256[:]), obj.Key, actorID)
		mustExec(`UPDATE documents SET current_version_id=$1 WHERE id=$2`, verID, docID)
		if trashErr := svc.Trash(ctx, TrashDocumentInput{AccountID: accountID, TenantID: tenantID, DocumentID: docID}); trashErr != nil {
			t.Fatalf("Trash(%s): %v", docID, trashErr)
		}
		return obj.Size
	}

	sizeA := insertTrashedDoc(docA, "Single Eval A", "payload_A_distinct_bytes")
	sizeB := insertTrashedDoc(docB, "Single Eval B", "payload_B_distinct_bytes_longer")

	// Give docB a short upload lease (300ms) and hammer PlanPurgeTrash across the
	// exact clock_timestamp() expiry boundary to prove BOTH pre-expiry (1 eligible,
	// 1 protected) and post-expiry (2 eligible, 0 protected) states are observed
	// and every returned field comes from ONE materialized eligibility evaluation.
	mustExec(`INSERT INTO document_assets(
		id, tenant_id, document_id, created_by_actor_id, filename, media_type,
		sha256, size_bytes, content_object_id, status,
		upload_attempt_count, upload_attempt_id, upload_lease_token_hash,
		upload_lease_expires_at, upload_started_at
	) VALUES (
		$1, $2, $3, $4, 'short.bin', 'application/octet-stream',
		$5, 256, 'obj_se_'||$1, 'planned',
		1, 'att_'||$1, decode(repeat('cd', 32), 'hex'),
		clock_timestamp() + interval '300 milliseconds', clock_timestamp()
	)`, assetB, tenantID, docB, actorID, strings.Repeat("b", 64))

	sawOneEligible := false
	sawTwoEligible := false
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		plan, planErr := svc.PlanPurgeTrash(ctx, PlanPurgeTrashInput{
			AccountID: accountID, TenantID: tenantID, PurgeAll: true,
		})
		if planErr != nil {
			t.Fatalf("PlanPurgeTrash(purge_all): %v", planErr)
		}
		if plan.TotalMatched != 2 || plan.EligibleCount+plan.ProtectedCount != plan.TotalMatched {
			t.Fatalf("counts inconsistent: %+v", plan)
		}
		if len(plan.Targets) != plan.EligibleCount {
			t.Fatalf("targets count (%d) != eligible_count (%d): %+v", len(plan.Targets), plan.EligibleCount, plan)
		}
		targetIDs := make([]string, 0, len(plan.Targets))
		for _, tgt := range plan.Targets {
			if !tgt.Eligible {
				t.Fatalf("purge_all preview target must be eligible: %+v", tgt)
			}
			targetIDs = append(targetIDs, tgt.DocumentID)
		}
		if gotDigest, wantDigest := plan.EligibleDigest, ComputePurgeEligibleDigest(targetIDs); gotDigest != wantDigest {
			t.Fatalf("single-evaluation violation: EligibleDigest=%q does not match preview Targets=%v (want %q)", gotDigest, targetIDs, wantDigest)
		}
		switch plan.EligibleCount {
		case 1:
			sawOneEligible = true
			if plan.ProtectedCount != 1 || plan.ReclaimableBytes != sizeA {
				t.Fatalf("1-eligible state inconsistent: bytes=%d want=%d plan=%+v", plan.ReclaimableBytes, sizeA, plan)
			}
		case 2:
			sawTwoEligible = true
			if plan.ProtectedCount != 0 || plan.ReclaimableBytes != sizeA+sizeB {
				t.Fatalf("2-eligible state inconsistent: bytes=%d want=%d plan=%+v", plan.ReclaimableBytes, sizeA+sizeB, plan)
			}
		default:
			t.Fatalf("unexpected eligible_count: %+v", plan)
		}
		if sawOneEligible && sawTwoEligible {
			break
		}
	}
	if !sawOneEligible || !sawTwoEligible {
		t.Fatalf("expected to observe BOTH pre-expiry (1 eligible) and post-expiry (2 eligible) plans across live clock_timestamp() transition: sawOne=%v sawTwo=%v", sawOneEligible, sawTwoEligible)
	}

	// Verify selective mode also yields consistent single-evaluation counts, digest, and bytes.
	selPlan, err := svc.PlanPurgeTrash(ctx, PlanPurgeTrashInput{
		AccountID: accountID, TenantID: tenantID, DocumentIDs: []string{docA, docB},
	})
	if err != nil {
		t.Fatalf("PlanPurgeTrash(selective): %v", err)
	}
	if selPlan.TotalMatched != 2 || selPlan.EligibleCount != 2 || selPlan.ProtectedCount != 0 ||
		selPlan.ReclaimableBytes != sizeA+sizeB ||
		selPlan.EligibleDigest != ComputePurgeEligibleDigest([]string{docA, docB}) {
		t.Fatalf("selective single-evaluation plan unexpected: %+v", selPlan)
	}
}
