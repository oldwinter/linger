package document

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestGetMyTreeRejectsInvalidInputs2996(t *testing.T) {
	t.Parallel()
	svc := &Service{}
	ctx := context.Background()
	for _, tc := range []struct {
		name      string
		accountID string
		tenantID  string
	}{
		{"empty account", "", "tenant_1"},
		{"empty tenant", "acct_1", ""},
		{"nul account", "acct\x00evil", "tenant_1"},
		{"nul tenant", "acct_1", "tenant\x00evil"},
		{"invalid utf8 account", "acct\xffbad", "tenant_1"},
		{"invalid utf8 tenant", "acct_1", "tenant\xffbad"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := svc.GetMyTree(ctx, tc.accountID, tc.tenantID); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("GetMyTree(%q, %q) err=%v want ErrInvalidInput", tc.accountID, tc.tenantID, err)
			}
		})
	}
}

func TestEnterpriseMembershipExclusionParity2996Postgres(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	env := seedGalleryFixture(t, pool)
	ctx := t.Context()

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	pngBytes := encodeTestPNG(t, 64, 64)
	baseTime := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)

	imgUpload := env.putAndPostImage("msg_2996_upload", env.roomPub, false, "alice-photo.png", "image/png", pngBytes, baseTime, 1)
	imgAgent := env.putAndPostImage("msg_2996_agent", env.roomPub, true, "agent-art.png", "image/png", pngBytes, baseTime.Add(time.Minute), 2)

	// Seed enterprise organization and an active membership for Alice, while Bob
	// remains a non-enterprise actor in the same tenant and Carol lives in a
	// completely standalone tenant with zero enterprise rows.
	const (
		orgID            = "org_2996"
		memAliceID       = "mem_alice_2996"
		tenantStandalone = "tenant_standalone_2996"
		accStandalone    = "acc_standalone_2996"
		actorStandalone  = "actor_standalone_2996"
		agentStandalone  = "actor_standalone_agent_2996"
		roomStandalone   = "room_standalone_2996"
	)
	mustExec(`INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status)
		VALUES($1, $2, 'org-2996', 'Org 2996', 'active')`, orgID, env.tenantID)
	mustExec(`INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied)
		VALUES($1, $2, $3, $4, $5, 'member', 'active', true)`,
		memAliceID, orgID, env.tenantID, env.accountA, env.actorA)

	// Seed personal folder, personal doc, trashed doc, and shared folder for Alice.
	aliceFolder, err := env.svc.CreateFolder(ctx, CreateFolderInput{
		AccountID: env.accountA, TenantID: env.tenantID, Name: "Alice Personal",
	})
	if err != nil {
		t.Fatalf("CreateFolder(Alice): %v", err)
	}
	const alicePersonalDoc = "doc_alice_personal_2996"
	const aliceTrashedDoc = "doc_alice_trashed_2996"
	mustExec(`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES($1, $2, 'Alice Note', 'blocknote', $3, 'human', $3, 'human', 'active'),
		      ($4, $2, 'Alice Trashed', 'blocknote', $3, 'human', $3, 'human', 'active')`,
		alicePersonalDoc, env.tenantID, env.actorA, aliceTrashedDoc)
	mustExec(`INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, document_id, parent_id, sort_key)
		VALUES('pl_alice_personal_2996', $1, 'personal', $2, 'document', $3, $4, $3),
		      ('pl_alice_trashed_2996', $1, 'personal', $2, 'document', $5, NULL, $5)`,
		env.tenantID, env.actorA, alicePersonalDoc, aliceFolder.ID, aliceTrashedDoc)
	if err := env.svc.Trash(ctx, TrashDocumentInput{AccountID: env.accountA, DocumentID: aliceTrashedDoc}); err != nil {
		t.Fatalf("Trash(aliceTrashedDoc): %v", err)
	}
	aliceSharedFolder, err := env.svc.CreateSharedFolder(ctx, SharedFolderInput{
		AccountID: env.accountA, TenantID: env.tenantID, Name: "Alice Shared",
	})
	if err != nil {
		t.Fatalf("CreateSharedFolder(Alice): %v", err)
	}
	if _, err := env.svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentID: imgAgent.DocumentID, ParentID: &aliceSharedFolder.ID,
	}); err != nil {
		t.Fatalf("MoveSharedDocument(Alice): %v", err)
	}

	// Seed standalone tenant (no enterprise_organizations / enterprise_memberships).
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES($1, 'carol@standalone.test', 'hash_c')`, accStandalone)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $2, 'human', 'Carol', $3, NULL),
		($4, $2, 'agent', 'Carol Bot', NULL, 'carol_bot')`,
		actorStandalone, tenantStandalone, accStandalone, agentStandalone)
	mustExec(`INSERT INTO agent_registrations(
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id
	) VALUES($1, $2, 'agm_carol_2996', 'active', 'Generate', 'local/mflux', $3, 'comp_c_2996', 'codex', 'grant_c_2996')`,
		agentStandalone, tenantStandalone, actorStandalone)
	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES($1, $2, 'Carol Room', $3)`,
		roomStandalone, tenantStandalone, actorStandalone)
	mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, 'ep_c_h'),
		($1, $2, $4, 'member', $3, 'ep_c_a')`,
		roomStandalone, tenantStandalone, actorStandalone, agentStandalone)
	standaloneEnv := &gallerySeedEnv{
		t: t, ctx: ctx, pool: pool, objects: env.objects, svc: env.svc,
		tenantID: tenantStandalone, accountA: accStandalone, actorA: actorStandalone,
		agentID: agentStandalone, roomPub: roomStandalone,
	}
	standaloneImg := standaloneEnv.putAndPostImage(
		"msg_standalone_2996", roomStandalone, true, "carol-art.png", "image/png", pngBytes, baseTime.Add(2*time.Minute), 3,
	)
	standaloneFolder, err := env.svc.CreateFolder(ctx, CreateFolderInput{
		AccountID: accStandalone, TenantID: tenantStandalone, Name: "Carol Personal",
	})
	if err != nil {
		t.Fatalf("CreateFolder(Carol): %v", err)
	}
	const standalonePersonalDoc = "doc_carol_personal_2996"
	const standaloneTrashedDoc = "doc_carol_trashed_2996"
	mustExec(`INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES($1, $2, 'Carol Note', 'blocknote', $3, 'human', $3, 'human', 'active'),
		      ($4, $2, 'Carol Trashed', 'blocknote', $3, 'human', $3, 'human', 'active')`,
		standalonePersonalDoc, tenantStandalone, actorStandalone, standaloneTrashedDoc)
	mustExec(`INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, document_id, parent_id, sort_key)
		VALUES('pl_carol_personal_2996', $1, 'personal', $2, 'document', $3, $4, $3),
		      ('pl_carol_trashed_2996', $1, 'personal', $2, 'document', $5, NULL, $5)`,
		tenantStandalone, actorStandalone, standalonePersonalDoc, standaloneFolder.ID, standaloneTrashedDoc)
	if err := env.svc.Trash(ctx, TrashDocumentInput{AccountID: accStandalone, DocumentID: standaloneTrashedDoc}); err != nil {
		t.Fatalf("Trash(standaloneTrashedDoc): %v", err)
	}
	standaloneSharedFolder, err := env.svc.CreateSharedFolder(ctx, SharedFolderInput{
		AccountID: accStandalone, TenantID: tenantStandalone, Name: "Carol Shared",
	})
	if err != nil {
		t.Fatalf("CreateSharedFolder(Carol): %v", err)
	}

	assertAllowed := func(t *testing.T, label, accountID, tenantID, versionID, personalFolderID, sharedFolderID, sharedDocID, replayOpID string) {
		t.Helper()
		if trash, err := env.svc.ListTrash(ctx, ListTrashInput{AccountID: accountID, TenantID: tenantID, Limit: 20}); err != nil || trash.TotalCount < 1 {
			t.Fatalf("%s ListTrash=(count=%d, err=%v) want >=1, nil", label, trash.TotalCount, err)
		}
		if page, err := env.svc.ListGallery(ctx, ListGalleryInput{AccountID: accountID, TenantID: tenantID, Limit: 20}); err != nil || len(page.Items) < 1 {
			t.Fatalf("%s ListGallery=(len=%d, err=%v) want >=1, nil", label, len(page.Items), err)
		}
		if _, err := env.svc.InspectGalleryItem(ctx, accountID, tenantID, versionID); err != nil {
			t.Fatalf("%s InspectGalleryItem err=%v", label, err)
		}
		if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{AccountID: accountID, TenantID: tenantID, DocumentVersionID: versionID}); err != nil {
			t.Fatalf("%s HideGalleryItem err=%v", label, err)
		}
		if res, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{AccountID: accountID, TenantID: tenantID, DocumentVersionID: versionID}); err != nil || !res.Restored {
			t.Fatalf("%s RestoreGalleryItem=(%+v, %v) want restored=true", label, res, err)
		}
		if clearRes, err := env.svc.ClearGallery(ctx, ClearGalleryInput{AccountID: accountID, TenantID: tenantID}); err != nil || clearRes.HiddenCount < 1 {
			t.Fatalf("%s ClearGallery=(%+v, %v) want >=1", label, clearRes, err)
		}
		if raRes, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{AccountID: accountID, TenantID: tenantID}); err != nil || raRes.RestoredCount < 1 {
			t.Fatalf("%s RestoreAllGallery=(%+v, %v) want >=1", label, raRes, err)
		}
		if _, err := env.svc.HideAgentGalleryItem(ctx, HideAgentGalleryItemInput{
			AccountID: accountID, TenantID: tenantID, DocumentVersionID: versionID, OperationID: replayOpID,
		}); err != nil {
			t.Fatalf("%s HideAgentGalleryItem err=%v", label, err)
		}
		if _, err := env.svc.RestoreAgentGalleryItem(ctx, RestoreAgentGalleryItemInput{
			AccountID: accountID, TenantID: tenantID, DocumentVersionID: versionID, OperationID: replayOpID + "_restore",
		}); err != nil {
			t.Fatalf("%s RestoreAgentGalleryItem err=%v", label, err)
		}
		if myTree, err := env.svc.GetMyTree(ctx, accountID, tenantID); err != nil || len(myTree) < 2 {
			t.Fatalf("%s GetMyTree=(len=%d, err=%v) want >=2, nil", label, len(myTree), err)
		}
		if sharedTree, err := env.svc.GetSharedTree(ctx, accountID, tenantID); err != nil || len(sharedTree) < 2 {
			t.Fatalf("%s GetSharedTree=(len=%d, err=%v) want >=2, nil", label, len(sharedTree), err)
		}
		checkTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("%s begin check tx: %v", label, err)
		}
		if _, err := getPersonalPlacement(ctx, checkTx, accountID, personalFolderID, true, tenantID); err != nil {
			_ = checkTx.Rollback(ctx)
			t.Fatalf("%s getPersonalPlacement err=%v", label, err)
		}
		if _, err := getSharedFolder(ctx, checkTx, accountID, tenantID, sharedFolderID); err != nil {
			_ = checkTx.Rollback(ctx)
			t.Fatalf("%s getSharedFolder err=%v", label, err)
		}
		_ = checkTx.Rollback(ctx)
		if _, err := env.svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{
			AccountID: accountID, TenantID: tenantID, DocumentID: sharedDocID, ParentID: &sharedFolderID,
		}); err != nil {
			t.Fatalf("%s MoveSharedDocument err=%v", label, err)
		}
	}

	t.Run("standalone non-enterprise user remains allowed", func(t *testing.T) {
		assertAllowed(t, "standalone", accStandalone, tenantStandalone, standaloneImg.DocumentVersionID,
			standaloneFolder.ID, standaloneSharedFolder.ID, standaloneImg.DocumentID, "op_standalone_2996")
	})

	t.Run("active enterprise member remains allowed", func(t *testing.T) {
		assertAllowed(t, "active-enterprise", env.accountA, env.tenantID, imgUpload.DocumentVersionID,
			aliceFolder.ID, aliceSharedFolder.ID, imgAgent.DocumentID, "op_alice_replay_2996")
	})

	// Hide imgUpload while active so restore/hidden-only queries have live rows to guard.
	if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: imgUpload.DocumentVersionID,
	}); err != nil {
		t.Fatalf("HideGalleryItem pre-suspension: %v", err)
	}
	clearPlan, err := env.svc.PlanClearGallery(ctx, ClearGalleryInput{AccountID: env.accountA, TenantID: env.tenantID})
	if err != nil || clearPlan.VisibleCount < 1 {
		t.Fatalf("PlanClearGallery pre-suspension=(%+v, %v)", clearPlan, err)
	}
	restorePlan, err := env.svc.PlanRestoreAllGallery(ctx, env.accountA, env.tenantID)
	if err != nil || restorePlan.HiddenCount < 1 {
		t.Fatalf("PlanRestoreAllGallery pre-suspension=(%+v, %v)", restorePlan, err)
	}

	blockedCases := []struct {
		name      string
		updateSQL string
		args      []any
	}{
		{
			name:      "suspended enterprise member",
			updateSQL: `UPDATE enterprise_memberships SET status='suspended', actor_id=$2, seat_occupied=true, offboarded_at=NULL WHERE id=$1`,
			args:      []any{memAliceID, env.actorA},
		},
		{
			name:      "suspended enterprise member with NULL actor_id",
			updateSQL: `UPDATE enterprise_memberships SET status='suspended', actor_id=NULL, seat_occupied=true, offboarded_at=NULL WHERE id=$1`,
			args:      []any{memAliceID},
		},
		{
			name:      "offboarded enterprise member",
			updateSQL: `UPDATE enterprise_memberships SET status='offboarded', actor_id=$2, seat_occupied=false, offboarded_at=now() WHERE id=$1`,
			args:      []any{memAliceID, env.actorA},
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			mustExec(tc.updateSQL, tc.args...)

			// Control: ListTrash must return ErrNotFound.
			if _, err := env.svc.ListTrash(ctx, ListTrashInput{AccountID: env.accountA, TenantID: env.tenantID, Limit: 20}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("ListTrash err=%v want ErrNotFound", err)
			}

			// Gallery read, plan, and write paths must all return ErrNotFound.
			if _, err := env.svc.ListGallery(ctx, ListGalleryInput{AccountID: env.accountA, TenantID: env.tenantID, Limit: 20}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("ListGallery(visible) err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.ListGallery(ctx, ListGalleryInput{AccountID: env.accountA, TenantID: env.tenantID, HiddenOnly: true, Limit: 20}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("ListGallery(hidden) err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.InspectGalleryItem(ctx, env.accountA, env.tenantID, imgAgent.DocumentVersionID); !errors.Is(err, ErrNotFound) {
				t.Fatalf("InspectGalleryItem err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.PlanClearGallery(ctx, ClearGalleryInput{AccountID: env.accountA, TenantID: env.tenantID}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("PlanClearGallery err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.PlanRestoreAllGallery(ctx, env.accountA, env.tenantID); !errors.Is(err, ErrNotFound) {
				t.Fatalf("PlanRestoreAllGallery err=%v want ErrNotFound", err)
			}
			if err := env.svc.HideGalleryItem(ctx, HideGalleryItemInput{AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: imgAgent.DocumentVersionID}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("HideGalleryItem err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.RestoreGalleryItem(ctx, RestoreGalleryItemInput{AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: imgUpload.DocumentVersionID}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("RestoreGalleryItem err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.ClearGallery(ctx, ClearGalleryInput{AccountID: env.accountA, TenantID: env.tenantID}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("ClearGallery err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.RestoreAllGallery(ctx, RestoreAllGalleryInput{AccountID: env.accountA, TenantID: env.tenantID}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("RestoreAllGallery err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.HideAgentGalleryItem(ctx, HideAgentGalleryItemInput{
				AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: imgUpload.DocumentVersionID, OperationID: "op_alice_replay_2996",
			}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("HideAgentGalleryItem(replay) err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.HideAgentGalleryItem(ctx, HideAgentGalleryItemInput{
				AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: imgAgent.DocumentVersionID, OperationID: "op_blocked_hide_2996",
			}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("HideAgentGalleryItem(new) err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.RestoreAgentGalleryItem(ctx, RestoreAgentGalleryItemInput{
				AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: imgUpload.DocumentVersionID, OperationID: "op_alice_replay_2996_restore",
			}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("RestoreAgentGalleryItem(replay) err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.RestoreAllAgentGallery(ctx, RestoreAllAgentGalleryInput{
				AccountID: env.accountA, TenantID: env.tenantID, ExpectedStateVersion: restorePlan.StateVersion, OperationID: "op_blocked_ra_2996",
			}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("RestoreAllAgentGallery err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.ClearAgentGallery(ctx, ClearAgentGalleryInput{
				AccountID: env.accountA, TenantID: env.tenantID, ExpectedStateVersion: clearPlan.StateVersion,
			}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("ClearAgentGallery err=%v want ErrNotFound", err)
			}

			// Personal tree and batch move paths must all return ErrNotFound.
			if _, err := env.svc.GetMyTree(ctx, env.accountA, env.tenantID); !errors.Is(err, ErrNotFound) {
				t.Fatalf("GetMyTree err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.CreateFolder(ctx, CreateFolderInput{AccountID: env.accountA, TenantID: env.tenantID, Name: "Blocked"}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("CreateFolder err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.UpdatePlacement(ctx, UpdatePlacementInput{AccountID: env.accountA, TenantID: env.tenantID, PlacementID: aliceFolder.ID, Name: "Renamed"}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("UpdatePlacement err=%v want ErrNotFound", err)
			}
			if err := env.svc.DeleteFolder(ctx, DeleteFolderInput{AccountID: env.accountA, TenantID: env.tenantID, PlacementID: aliceFolder.ID}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("DeleteFolder err=%v want ErrNotFound", err)
			}
			if err := env.svc.MoveLibraryDocuments(ctx, LibrarySelection{
				AccountID: env.accountA, TenantID: env.tenantID, View: ViewOwned, SourceFolderID: &aliceFolder.ID, DocumentIDs: []string{alicePersonalDoc},
			}, nil, true); !errors.Is(err, ErrNotFound) {
				t.Fatalf("MoveLibraryDocuments(owned->root) err=%v want ErrNotFound", err)
			}

			// Shared tree read/write helpers must all return ErrNotFound.
			if _, err := env.svc.GetSharedTree(ctx, env.accountA, env.tenantID); !errors.Is(err, ErrNotFound) {
				t.Fatalf("GetSharedTree err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.CreateSharedFolder(ctx, SharedFolderInput{AccountID: env.accountA, TenantID: env.tenantID, Name: "Blocked Shared"}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("CreateSharedFolder err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.UpdateSharedFolder(ctx, UpdateSharedFolderInput{AccountID: env.accountA, TenantID: env.tenantID, FolderID: aliceSharedFolder.ID, Name: "Blocked Rename"}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("UpdateSharedFolder err=%v want ErrNotFound", err)
			}
			if _, err := env.svc.MoveSharedDocument(ctx, MoveSharedDocumentInput{AccountID: env.accountA, TenantID: env.tenantID, DocumentID: imgAgent.DocumentID, MoveToRoot: true}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("MoveSharedDocument(root) err=%v want ErrNotFound", err)
			}
			if err := env.svc.DeleteSharedFolder(ctx, DeleteSharedFolderInput{AccountID: env.accountA, TenantID: env.tenantID, FolderID: aliceSharedFolder.ID}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("DeleteSharedFolder err=%v want ErrNotFound", err)
			}
			if err := env.svc.MoveLibraryDocuments(ctx, LibrarySelection{
				AccountID: env.accountA, TenantID: env.tenantID, View: ViewShared, SourceFolderID: &aliceSharedFolder.ID, DocumentIDs: []string{imgAgent.DocumentID},
			}, nil, true); !errors.Is(err, ErrNotFound) {
				t.Fatalf("MoveLibraryDocuments(shared->root) err=%v want ErrNotFound", err)
			}

			// Direct SQL / helper defense-in-depth checks.
			assertBlockedSQLParity2996(t, ctx, pool, env, aliceFolder.ID, aliceSharedFolder.ID, imgUpload.DocumentVersionID, imgAgent.DocumentVersionID)

			// Co-tenant non-enterprise user Bob remains completely unaffected.
			if bobGallery, err := env.svc.ListGallery(ctx, ListGalleryInput{AccountID: env.accountB, TenantID: env.tenantID, Limit: 20}); err != nil || len(bobGallery.Items) < 1 {
				t.Fatalf("Bob ListGallery=(len=%d, err=%v) want unaffected", len(bobGallery.Items), err)
			}
			if _, err := env.svc.GetMyTree(ctx, env.accountB, env.tenantID); err != nil {
				t.Fatalf("Bob GetMyTree err=%v want nil", err)
			}
			if bobShared, err := env.svc.GetSharedTree(ctx, env.accountB, env.tenantID); err != nil || len(bobShared) < 1 {
				t.Fatalf("Bob GetSharedTree=(len=%d, err=%v) want unaffected", len(bobShared), err)
			}
		})
	}
}

func assertBlockedSQLParity2996(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	env *gallerySeedEnv,
	personalFolderID, sharedFolderID, hiddenVerID, visibleVerID string,
) {
	t.Helper()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin direct check tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := getPersonalPlacement(ctx, tx, env.accountA, personalFolderID, true, env.tenantID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("direct getPersonalPlacement err=%v want ErrNotFound", err)
	}
	if _, err := getSharedFolder(ctx, tx, env.accountA, env.tenantID, sharedFolderID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("direct getSharedFolder err=%v want ErrNotFound", err)
	}
	rows, err := tx.Query(ctx, getSharedTreeSQL, env.accountA, env.tenantID)
	if err != nil {
		t.Fatalf("direct getSharedTreeSQL: %v", err)
	}
	if rows.Next() {
		rows.Close()
		t.Fatal("direct getSharedTreeSQL leaked row for blocked enterprise member")
	}
	rows.Close()

	q := store.New(tx)
	if _, err := q.ResolveGalleryHumanActor(ctx, store.ResolveGalleryHumanActorParams{
		AccountID: env.accountA, TenantID: env.tenantID,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("ResolveGalleryHumanActor err=%v want pgx.ErrNoRows", err)
	}
	if imgs, err := q.ListLibraryGalleryImages(ctx, store.ListLibraryGalleryImagesParams{
		AccountID: env.accountA, TenantID: env.tenantID, ActorID: env.actorA, OriginFilter: "all", PageLimit: 20, IncludeRooms: true,
	}); err != nil || len(imgs) != 0 {
		t.Fatalf("direct ListLibraryGalleryImages=(len=%d, err=%v) want 0, nil", len(imgs), err)
	}
	if cnt, err := q.CountLibraryGalleryImages(ctx, store.CountLibraryGalleryImagesParams{
		AccountID: env.accountA, TenantID: env.tenantID, ActorID: env.actorA, OriginFilter: "all",
	}); err != nil || cnt != 0 {
		t.Fatalf("direct CountLibraryGalleryImages=(%d, %v) want 0, nil", cnt, err)
	}
	if rooms, err := q.ListLibraryGalleryRooms(ctx, store.ListLibraryGalleryRoomsParams{
		AccountID: env.accountA, TenantID: env.tenantID, ActorID: env.actorA, OriginFilter: "all",
	}); err != nil || len(rooms) != 0 {
		t.Fatalf("direct ListLibraryGalleryRooms=(len=%d, err=%v) want 0, nil", len(rooms), err)
	}
	if _, err := q.GetLibraryGalleryItemState(ctx, store.GetLibraryGalleryItemStateParams{
		AccountID: env.accountA, TenantID: env.tenantID, ActorID: env.actorA, DocumentVersionID: visibleVerID,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("direct GetLibraryGalleryItemState err=%v want pgx.ErrNoRows", err)
	}
	if _, err := q.GetLibraryGalleryAccessibleRoomName(ctx, store.GetLibraryGalleryAccessibleRoomNameParams{
		ActorID: env.actorA, RoomID: env.roomPub, TenantID: env.tenantID,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("direct GetLibraryGalleryAccessibleRoomName err=%v want pgx.ErrNoRows", err)
	}
	if hidCnt, err := q.CountLibraryGalleryHiddenImages(ctx, store.CountLibraryGalleryHiddenImagesParams{
		AccountID: env.accountA, TenantID: env.tenantID, ActorID: env.actorA,
	}); err != nil || hidCnt != 0 {
		t.Fatalf("direct CountLibraryGalleryHiddenImages=(%d, %v) want 0, nil", hidCnt, err)
	}
	if canRestore, err := q.CanRestoreGalleryDocumentVersion(ctx, store.CanRestoreGalleryDocumentVersionParams{
		AccountID: env.accountA, TenantID: env.tenantID, ActorID: env.actorA, DocumentVersionID: hiddenVerID,
	}); err != nil || canRestore {
		t.Fatalf("direct CanRestoreGalleryDocumentVersion=(%t, %v) want false, nil", canRestore, err)
	}
	if ids, err := q.ListClearableLibraryGalleryVersionIDs(ctx, store.ListClearableLibraryGalleryVersionIDsParams{
		AccountID: env.accountA, TenantID: env.tenantID, ActorID: env.actorA, OriginFilter: "all",
	}); err != nil || len(ids) != 0 {
		t.Fatalf("direct ListClearableLibraryGalleryVersionIDs=(len=%d, err=%v) want 0, nil", len(ids), err)
	}
	if ids, err := q.ListRestorableLibraryGalleryVersionIDs(ctx, store.ListRestorableLibraryGalleryVersionIDsParams{
		AccountID: env.accountA, TenantID: env.tenantID, ActorID: env.actorA,
	}); err != nil || len(ids) != 0 {
		t.Fatalf("direct ListRestorableLibraryGalleryVersionIDs=(len=%d, err=%v) want 0, nil", len(ids), err)
	}
	if cleared, err := q.ClearLibraryGalleryItems(ctx, store.ClearLibraryGalleryItemsParams{
		AccountID: env.accountA, TenantID: env.tenantID, ActorID: env.actorA, OriginFilter: "all",
	}); err != nil || cleared != 0 {
		t.Fatalf("direct ClearLibraryGalleryItems=(%d, %v) want 0, nil", cleared, err)
	}
	if restoredAll, err := q.RestoreAllLibraryGalleryItems(ctx, store.RestoreAllLibraryGalleryItemsParams{
		AccountID: env.accountA, TenantID: env.tenantID, ActorID: env.actorA,
	}); err != nil || restoredAll != 0 {
		t.Fatalf("direct RestoreAllLibraryGalleryItems=(%d, %v) want 0, nil", restoredAll, err)
	}
	if hidByID, err := q.HideLibraryGalleryItemsByID(ctx, store.HideLibraryGalleryItemsByIDParams{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionIds: []string{visibleVerID},
	}); err != nil || hidByID != 0 {
		t.Fatalf("direct HideLibraryGalleryItemsByID=(%d, %v) want 0, nil", hidByID, err)
	}
	if restByID, err := q.RestoreLibraryGalleryItemsByID(ctx, store.RestoreLibraryGalleryItemsByIDParams{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionIds: []string{hiddenVerID},
	}); err != nil || restByID != 0 {
		t.Fatalf("direct RestoreLibraryGalleryItemsByID=(%d, %v) want 0, nil", restByID, err)
	}
	if restOne, err := q.RestoreLibraryGalleryItem(ctx, store.RestoreLibraryGalleryItemParams{
		AccountID: env.accountA, TenantID: env.tenantID, DocumentVersionID: hiddenVerID,
	}); err != nil || restOne != 0 {
		t.Fatalf("direct RestoreLibraryGalleryItem=(%d, %v) want 0, nil", restOne, err)
	}
}
