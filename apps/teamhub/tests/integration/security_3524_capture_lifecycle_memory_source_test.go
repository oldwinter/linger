package integration_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

// TestSecurity3524P1CaptureLifecycleDeleteRestoreTreeAndPersonalDocs proves
// P1-1: blocked capture-linked creators (3C removed, 3B voluntarily departed,
// 3D globally hidden) cannot trash, restore, or exfiltrate capture documents
// via DELETE, POST /restore, GetMyTree, ListPersonalWiki, or
// memory_source.personal_documents*, while benign non-capture documents keep
// full trash/restore/tree/personal_documents behavior.
func TestSecurity3524P1CaptureLifecycleDeleteRestoreTreeAndPersonalDocs(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-6 * time.Hour)
	t1 := now.Add(-4 * time.Hour)

	// Shared room for 3C removed creator (Bob) and 3D hidden capture (Alice).
	room3C := "rm_3524_p1_3c_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P1 3C Room', $3, $4)`,
		room3C, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $6, $7),
		($1, $2, $4, 'member', $3, $6, $8),
		($1, $2, $5, 'member', $3, $6, $9)`,
		room3C, acmeTenant, fx.alice.actorID, fx.bob.actorID, fx.bob.agentActorID, t0,
		"ep_3524_3c_a_"+fx.suffix, "ep_3524_3c_b_"+fx.suffix, "ep_3524_3c_bm_"+fx.suffix)
	cap3C := fx.seedFinalizedCaptureWithDocs(t, "cap_3524_p1_3c_"+fx.suffix, room3C, room3C, fx.bob.actorID, "P1 3C Removed Creator", t1, nil)
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, room3C, fx.bob.actorID)

	// Shared room for 3B voluntarily departed creator (Bob).
	room3B := "rm_3524_p1_3b_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P1 3B Room', $3, $4)`,
		room3B, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $6, $7),
		($1, $2, $4, 'member', $3, $6, $8),
		($1, $2, $5, 'member', $3, $6, $9)`,
		room3B, acmeTenant, fx.alice.actorID, fx.bob.actorID, fx.bob.agentActorID, t0,
		"ep_3524_3b_a_"+fx.suffix, "ep_3524_3b_b_"+fx.suffix, "ep_3524_3b_bm_"+fx.suffix)
	cap3B := fx.seedFinalizedCaptureWithDocs(t, "cap_3524_p1_3b_"+fx.suffix, room3B, room3B, fx.bob.actorID, "P1 3B Departed Creator", t1, nil)
	if st, _, body := fx.env.request(fx.bob.client, http.MethodPut, "/v0/rooms/"+room3B+"/participation", map[string]any{"status": "left"}, "p1-3b-leave-"+fx.suffix); st != http.StatusOK {
		t.Fatalf("Bob voluntary leave status=%d body=%s", st, string(body))
	}

	// Globally hidden 3D capture created by active owner Alice.
	hiddenAt := t1
	cap3D := fx.seedFinalizedCaptureWithDocs(t, "cap_3524_p1_3d_"+fx.suffix, room3C, room3C, fx.alice.actorID, "P1 3D Hidden Capture", t1, &hiddenAt)

	assertBlockedLifecycleAndTree := func(t *testing.T, label string, attacker slice2ActorSubject, art slice2CaptureArtifact, intactOwner *slice2ActorSubject) {
		t.Helper()
		// 1. DELETE on active transcript & audio must be denied (404), leaving doc & room bindings intact.
		for _, docID := range []string{art.transcriptDocID, art.audioDocID} {
			st, _, body := fx.env.request(attacker.client, http.MethodDelete, "/v0/documents/"+docID, nil, "")
			if st != http.StatusNotFound {
				t.Errorf("%s DELETE /v0/documents/%s status=%d want 404 body=%s", label, docID, st, string(body))
			}
			var status string
			if err := fx.env.pool.QueryRow(ctx, `SELECT status FROM documents WHERE id = $1`, docID).Scan(&status); err != nil || status != "active" {
				t.Errorf("%s document %s status=%q err=%v want active", label, docID, status, err)
			}
		}
		if intactOwner != nil {
			var activeBindings int
			if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM document_context_bindings WHERE document_id = $1 AND status = 'active'`, art.transcriptDocID).Scan(&activeBindings); err != nil || activeBindings != 1 {
				t.Errorf("%s active room bindings=%d err=%v want 1", label, activeBindings, err)
			}
			if st, _, body := fx.env.request(intactOwner.client, http.MethodGet, "/v0/documents/"+art.transcriptDocID, nil, ""); st != http.StatusOK {
				t.Errorf("%s intact owner GET status=%d want 200 body=%s", label, st, string(body))
			}
		}

		// 2. Even if the transcript was previously trashed, POST /restore and idempotent DELETE must be denied (404).
		fx.mustExec(t, `UPDATE documents SET status = 'trashed', trashed_at = GREATEST(updated_at, now()), updated_at = GREATEST(updated_at, now()) WHERE id = $1`, art.transcriptDocID)
		if st, _, body := fx.env.request(attacker.client, http.MethodPost, "/v0/documents/"+art.transcriptDocID+"/restore", nil, ""); st != http.StatusNotFound {
			t.Errorf("%s POST /restore on pre-trashed blocked capture status=%d want 404 body=%s", label, st, string(body))
		}
		if st, _, body := fx.env.request(attacker.client, http.MethodDelete, "/v0/documents/"+art.transcriptDocID, nil, ""); st != http.StatusNotFound {
			t.Errorf("%s idempotent DELETE on pre-trashed blocked capture status=%d want 404 body=%s", label, st, string(body))
		}
		fx.mustExec(t, `UPDATE documents SET status = 'active', restored_at = GREATEST(updated_at, now()), updated_at = GREATEST(updated_at, now()) WHERE id = $1`, art.transcriptDocID)

		// 3. Even with a pre-existing stale personal placement, GetMyTree and memory_source.personal_documents* must leak 0 rows.
		placementID := "pl_stale_" + art.captureID
		fx.mustExec(t, `
			INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, document_id, sort_key)
			VALUES ($1, $2, 'personal', $3, 'document', $4, $4)
			ON CONFLICT DO NOTHING
		`, placementID, acmeTenant, attacker.actorID, art.transcriptDocID)

		st, _, treeBody := fx.env.request(attacker.client, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/document-tree", nil, "")
		if st != http.StatusOK {
			t.Errorf("%s GetMyTree status=%d want 200 body=%s", label, st, string(treeBody))
		} else if bytes.Contains(treeBody, []byte(art.transcriptDocID)) {
			t.Errorf("%s GetMyTree leaked blocked capture doc %s: %s", label, art.transcriptDocID, string(treeBody))
		}

		var pdCount int
		if err := fx.env.pool.QueryRow(ctx, `
			SELECT count(*) FROM memory_source.personal_documents($1, $2) WHERE document_id = $3
		`, acmeTenant, attacker.actorID, art.transcriptDocID).Scan(&pdCount); err != nil || pdCount != 0 {
			t.Errorf("%s personal_documents count=%d err=%v want 0", label, pdCount, err)
		}
		var pmdCount int
		if err := fx.env.pool.QueryRow(ctx, `
			SELECT count(*) FROM memory_source.personal_document_markdown($1, $2, ARRAY[$3]::text[])
		`, acmeTenant, attacker.actorID, art.transcriptDocID).Scan(&pmdCount); err != nil || pmdCount != 0 {
			t.Errorf("%s personal_document_markdown count=%d err=%v want 0", label, pmdCount, err)
		}
	}

	t.Run("3C_removed_creator_blocked", func(t *testing.T) {
		assertBlockedLifecycleAndTree(t, "3C", fx.bob, cap3C, &fx.alice)
	})
	t.Run("3B_departed_creator_blocked", func(t *testing.T) {
		assertBlockedLifecycleAndTree(t, "3B", fx.bob, cap3B, &fx.alice)
	})
	t.Run("3D_hidden_capture_blocked", func(t *testing.T) {
		assertBlockedLifecycleAndTree(t, "3D", fx.alice, cap3D, nil)
	})

	t.Run("Benign_non_capture_personal_doc_lifecycle_and_authorized_capture_no_personal_placement", func(t *testing.T) {
		benignDocID := "doc_3524_benign_" + fx.suffix
		benignVerID := "ver_3524_benign_" + fx.suffix
		fx.mustExec(t, `
			INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
			VALUES ($1, $2, 'Benign Personal Doc', 'markdown', $3, 'human', $3, 'human', 'active')
		`, benignDocID, acmeTenant, fx.alice.actorID)
		fx.mustExec(t, `
			INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
			VALUES ($1, $2, $3, 1, 'benign.md', 'markdown', 'text/markdown', 16, repeat('c', 64), 'obj_' || $1, 'ordinary_upload', $4)
		`, benignVerID, acmeTenant, benignDocID, fx.alice.actorID)
		fx.mustExec(t, `UPDATE documents SET current_version_id = $2 WHERE id = $1`, benignDocID, benignVerID)
		seedReadyDocumentText(t, fx.env, benignDocID, "file_version", benignVerID, "# Benign Personal Content")

		if st, _, body := fx.env.request(fx.alice.client, http.MethodDelete, "/v0/documents/"+benignDocID, nil, ""); st != http.StatusNoContent {
			t.Fatalf("benign DELETE status=%d want 204 body=%s", st, string(body))
		}
		if st, _, body := fx.env.request(fx.alice.client, http.MethodPost, "/v0/documents/"+benignDocID+"/restore", nil, ""); st != http.StatusNoContent {
			t.Fatalf("benign POST /restore status=%d want 204 body=%s", st, string(body))
		}
		st, _, treeBody := fx.env.request(fx.alice.client, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/document-tree", nil, "")
		if st != http.StatusOK || !bytes.Contains(treeBody, []byte(benignDocID)) {
			t.Fatalf("benign GetMyTree status=%d missing %s body=%s", st, benignDocID, string(treeBody))
		}
		var pdCount, pmdCount int
		if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.personal_documents($1, $2) WHERE document_id = $3`,
			acmeTenant, fx.alice.actorID, benignDocID).Scan(&pdCount); err != nil || pdCount != 1 {
			t.Fatalf("benign personal_documents count=%d err=%v want 1", pdCount, err)
		}
		if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.personal_document_markdown($1, $2, ARRAY[$3]::text[])`,
			acmeTenant, fx.alice.actorID, benignDocID).Scan(&pmdCount); err != nil || pmdCount != 1 {
			t.Fatalf("benign personal_document_markdown count=%d err=%v want 1", pmdCount, err)
		}

		// Restoring an authorized personal-room capture must NOT create a personal placement.
		capAuth := fx.seedFinalizedCaptureWithDocs(t, "cap_3524_auth_restore_"+fx.suffix, fx.alice.directRoomID, fx.alice.directRoomID, fx.alice.actorID, "Authorized Capture", t1, nil)
		if st, _, body := fx.env.request(fx.alice.client, http.MethodDelete, "/v0/documents/"+capAuth.transcriptDocID, nil, ""); st != http.StatusNoContent {
			t.Fatalf("authorized capture DELETE status=%d want 204 body=%s", st, string(body))
		}
		if st, _, body := fx.env.request(fx.alice.client, http.MethodPost, "/v0/documents/"+capAuth.transcriptDocID+"/restore", nil, ""); st != http.StatusNoContent {
			t.Fatalf("authorized capture POST /restore status=%d want 204 body=%s", st, string(body))
		}
		var capPlacements int
		if err := fx.env.pool.QueryRow(ctx, `
			SELECT count(*) FROM document_placements
			WHERE tenant_id = $1 AND scope_kind = 'personal' AND document_id = $2 AND deleted_at IS NULL
		`, acmeTenant, capAuth.transcriptDocID).Scan(&capPlacements); err != nil || capPlacements != 0 {
			t.Fatalf("restored capture doc unexpectedly created %d personal placements", capPlacements)
		}
	})
}

// TestSecurity3524P2LibraryOwnedAndUnfiledNo404DoS proves P1-2: owning a
// blocked capture document (3D globally hidden for Alice, 3C removed creator
// for Bob) never breaks GET /v0/library/documents?view=owned, ?view=unfiled, or
// GET /v0/tenants/:tenantId/personal-wiki/documents with HTTP 404 DoS.
func TestSecurity3524P2LibraryOwnedAndUnfiledNo404DoS(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-6 * time.Hour)
	t1 := now.Add(-4 * time.Hour)

	roomShared := "rm_3524_p2_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P2 Shared Room', $3, $4)`,
		roomShared, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomShared, acmeTenant, fx.alice.actorID, fx.bob.actorID, t0,
		"ep_3524_p2_a_"+fx.suffix, "ep_3524_p2_b_"+fx.suffix)

	seedNormalDoc := func(id, ownerActorID, title string, placed bool) {
		t.Helper()
		fx.mustExec(t, `
			INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status, updated_at)
			VALUES ($1, $2, $3, 'plain_text', $4, 'human', $4, 'human', 'active', now())
		`, id, acmeTenant, title, ownerActorID)
		if placed {
			fx.mustExec(t, `
				INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, document_id, sort_key)
				VALUES ('pl_' || $1, $2, 'personal', $3, 'document', $1, $1)
			`, id, acmeTenant, ownerActorID)
		}
	}

	alicePlaced := "doc_3524_p2_a_placed_" + fx.suffix
	aliceUnfiled := "doc_3524_p2_a_unfiled_" + fx.suffix
	bobPlaced := "doc_3524_p2_b_placed_" + fx.suffix
	bobUnfiled := "doc_3524_p2_b_unfiled_" + fx.suffix
	seedNormalDoc(alicePlaced, fx.alice.actorID, "Alice Placed Doc", true)
	seedNormalDoc(aliceUnfiled, fx.alice.actorID, "Alice Unfiled Doc", false)
	seedNormalDoc(bobPlaced, fx.bob.actorID, "Bob Placed Doc", true)
	seedNormalDoc(bobUnfiled, fx.bob.actorID, "Bob Unfiled Doc", false)

	// Alice owns 1 globally hidden 3D capture; Bob owns 1 3C removed-creator capture.
	hiddenAt := t1
	aliceHiddenCap := fx.seedFinalizedCaptureWithDocs(t, "cap_3524_p2_a_3d_"+fx.suffix, roomShared, roomShared, fx.alice.actorID, "Alice Hidden 3D", t1, &hiddenAt)
	bobRemovedCap := fx.seedFinalizedCaptureWithDocs(t, "cap_3524_p2_b_3c_"+fx.suffix, roomShared, roomShared, fx.bob.actorID, "Bob Removed 3C", t1, nil)
	fx.mustExec(t, `DELETE FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomShared, fx.bob.actorID)

	// Also bind Alice's hidden capture + normal doc as wiki_source in Alice's Personal Wiki to prove ListPersonalWiki does not 404.
	wikiID := "wiki_3524_p2_a_" + fx.suffix
	fx.mustExec(t, `INSERT INTO personal_wikis(id, tenant_id, owner_actor_id) VALUES ($1, $2, $3)`, wikiID, acmeTenant, fx.alice.actorID)
	fx.mustExec(t, `
		INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, wiki_id, role, status) VALUES
			('bnd_wk_ok_' || $1, $2, $3, 'wiki_source', $4, 'editor', 'active'),
			('bnd_wk_hid_' || $1, $2, $5, 'wiki_source', $4, 'editor', 'active')
	`, fx.suffix, acmeTenant, alicePlaced, wikiID, aliceHiddenCap.transcriptDocID)

	checkLibraryView := func(t *testing.T, label string, client *http.Client, path string, wantPresent, wantAbsent []string) {
		t.Helper()
		st, _, body := fx.env.request(client, http.MethodGet, path, nil, "")
		if st != http.StatusOK {
			t.Fatalf("%s GET %s status=%d want 200 body=%s", label, path, st, string(body))
		}
		var page struct {
			Items []struct {
				ID string `json:"id"`
			} `json:"items"`
		}
		if err := json.Unmarshal(body, &page); err != nil {
			t.Fatalf("%s decode %s: %v body=%s", label, path, err, string(body))
		}
		seen := make(map[string]bool, len(page.Items))
		for _, item := range page.Items {
			seen[item.ID] = true
		}
		for _, id := range wantPresent {
			if !seen[id] {
				t.Errorf("%s GET %s missing expected doc %s (items=%v)", label, path, id, page.Items)
			}
		}
		for _, id := range wantAbsent {
			if seen[id] {
				t.Errorf("%s GET %s leaked blocked capture doc %s", label, path, id)
			}
		}
	}

	checkLibraryView(t, "Alice/owned", fx.alice.client, "/v0/library/documents?view=owned&limit=50",
		[]string{alicePlaced, aliceUnfiled},
		[]string{aliceHiddenCap.transcriptDocID, aliceHiddenCap.audioDocID})
	checkLibraryView(t, "Alice/unfiled", fx.alice.client, "/v0/library/documents?view=unfiled&limit=50",
		[]string{aliceUnfiled},
		[]string{alicePlaced, aliceHiddenCap.transcriptDocID, aliceHiddenCap.audioDocID})
	checkLibraryView(t, "Alice/personal_wiki", fx.alice.client, "/v0/tenants/"+acmeTenant+"/personal-wiki/documents?limit=50",
		[]string{alicePlaced},
		[]string{aliceHiddenCap.transcriptDocID, aliceHiddenCap.audioDocID})

	checkLibraryView(t, "Bob/owned", fx.bob.client, "/v0/library/documents?view=owned&limit=50",
		[]string{bobPlaced, bobUnfiled},
		[]string{bobRemovedCap.transcriptDocID, bobRemovedCap.audioDocID})
	checkLibraryView(t, "Bob/unfiled", fx.bob.client, "/v0/library/documents?view=unfiled&limit=50",
		[]string{bobUnfiled},
		[]string{bobPlaced, bobRemovedCap.transcriptDocID, bobRemovedCap.audioDocID})
}

// TestSecurity3524P3VoluntaryRejoinFloorRootAndThreadLegacy proves P1-3:
// voluntary leave -> legacy root & thread gap captures -> voluntary rejoin
// refreshes room_members.joined_at and room_membership_event_floors.updated_at,
// blocks gap captures across all 5 surfaces + HTTP download, STILL blocks them
// on historical pre-01062 rows with stale joined_at & NULL updated_at, and
// preserves benign post-rejoin captures.
func TestSecurity3524P3VoluntaryRejoinFloorRootAndThreadLegacy(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-6 * time.Hour)
	t2Gap := now.Add(-2 * time.Hour)

	roomID := "rm_3524_p3_" + fx.suffix
	threadID := "rm_3524_p3_th_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P3 Rejoin Room', $3, $4)`,
		roomID, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $7, $8),
		($1, $2, $4, 'member', $3, $7, $9),
		($1, $2, $5, 'member', $3, $7, $10),
		($1, $2, $6, 'member', $3, $7, $11)`,
		roomID, acmeTenant, fx.alice.actorID, fx.alice.agentActorID, fx.bob.actorID, fx.bob.agentActorID, t0,
		"ep_3524_p3_a_"+fx.suffix, "ep_3524_p3_am_"+fx.suffix, "ep_3524_p3_b_"+fx.suffix, "ep_3524_p3_bm_"+fx.suffix)
	fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at)
		VALUES ($1, $2, $3, $4, 'root msg', '[{"type":"text","text":"root msg"}]'::jsonb, $5)`,
		"msg_3524_p3_root_"+fx.suffix, acmeTenant, roomID, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, 'P3 Thread', $3, $4, $5, $6)`,
		threadID, acmeTenant, fx.alice.actorID, roomID, "msg_3524_p3_root_"+fx.suffix, t0)

	// 1. Bob voluntarily leaves via HTTP.
	if st, _, body := fx.env.request(fx.bob.client, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{"status": "left"}, "p3-leave-"+fx.suffix); st != http.StatusOK {
		t.Fatalf("Bob leave status=%d body=%s", st, string(body))
	}

	// 2. Gap legacy captures (no starting event) in BOTH root room and depth-1 thread.
	capGapRoot := fx.seedFinalizedCaptureWithDocs(t, "cap_3524_p3_gap_root_"+fx.suffix, roomID, roomID, fx.alice.actorID, "Gap Legacy Root", t2Gap, nil)
	capGapThread := fx.seedFinalizedCaptureWithDocs(t, "cap_3524_p3_gap_th_"+fx.suffix, threadID, roomID, fx.alice.actorID, "Gap Legacy Thread", t2Gap, nil)

	// 3. Bob voluntarily rejoins via HTTP.
	if st, _, body := fx.env.request(fx.bob.client, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{"status": "joined"}, "p3-rejoin-"+fx.suffix); st != http.StatusOK {
		t.Fatalf("Bob rejoin status=%d body=%s", st, string(body))
	}

	// Verify write boundary refreshed room_members.joined_at and room_membership_event_floors.updated_at.
	var bobJoinedAt time.Time
	if err := fx.env.pool.QueryRow(ctx, `SELECT joined_at FROM room_members WHERE room_id = $1 AND actor_id = $2`, roomID, fx.bob.actorID).Scan(&bobJoinedAt); err != nil {
		t.Fatalf("query bob joined_at: %v", err)
	}
	if !bobJoinedAt.After(t2Gap) {
		t.Fatalf("voluntary rejoin did not refresh room_members.joined_at: got %v, want > %v", bobJoinedAt, t2Gap)
	}
	var floorUpdatedAt *time.Time
	if err := fx.env.pool.QueryRow(ctx, `
		SELECT updated_at FROM room_membership_event_floors
		WHERE membership_epoch_id = $1 AND room_id = $2
	`, "ep_3524_p3_b_"+fx.suffix, roomID).Scan(&floorUpdatedAt); err != nil || floorUpdatedAt == nil || !floorUpdatedAt.After(t2Gap) {
		t.Fatalf("voluntary rejoin did not stamp room_membership_event_floors.updated_at: got %v err=%v", floorUpdatedAt, err)
	}

	// Post-rejoin capture created strictly after rejoin.
	capPost := fx.seedFinalizedCaptureWithDocs(t, "cap_3524_p3_post_"+fx.suffix, roomID, roomID, fx.alice.actorID, "Post Rejoin Capture", bobJoinedAt.Add(time.Minute), nil)

	t.Run("Live_voluntary_rejoin_blocks_legacy_root_and_thread_gap_captures", func(t *testing.T) {
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "P3/live_gap_root", fx.bob, capGapRoot, false)
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "P3/live_gap_thread", fx.bob, capGapThread, false)
		// Also verify direct document-version content download endpoint returns 404.
		for _, vid := range []string{capGapRoot.transcriptVerID, capGapThread.transcriptVerID} {
			if st, _, body := fx.env.request(fx.bob.client, http.MethodGet, "/v0/document-versions/"+vid+"/content", nil, ""); st != http.StatusNotFound {
				t.Errorf("P3 live download version %s status=%d want 404 body=%s", vid, st, string(body))
			}
		}
		// Benign controls: Bob sees post-rejoin capture, Alice sees all captures.
		fx.assertCaptureAllowedAcrossAll5Surfaces(t, "P3/benign_bob_post_rejoin", fx.bob, capPost)
		fx.assertCaptureAllowedAcrossAll5Surfaces(t, "P3/benign_alice_gap_root", fx.alice, capGapRoot)
		fx.assertCaptureAllowedAcrossAll5Surfaces(t, "P3/benign_alice_gap_thread", fx.alice, capGapThread)
	})

	t.Run("Historical_pre_01062_stale_joined_at_still_blocked_via_event_floors", func(t *testing.T) {
		// Simulate historical pre-01062 database state: joined_at stuck at t0, updated_at IS NULL.
		fx.mustExec(t, `UPDATE room_members SET joined_at = $3 WHERE room_id = $1 AND actor_id = $2`, roomID, fx.bob.actorID, t0)
		fx.mustExec(t, `UPDATE room_membership_event_floors SET updated_at = NULL WHERE membership_epoch_id = $1`, "ep_3524_p3_b_"+fx.suffix)

		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "P3/historical_gap_root", fx.bob, capGapRoot, false)
		fx.assertCaptureDeniedAcrossAll5Surfaces(t, "P3/historical_gap_thread", fx.bob, capGapThread, false)
		fx.assertCaptureAllowedAcrossAll5Surfaces(t, "P3/historical_benign_post", fx.bob, capPost)
	})
}

// TestSecurity3524P4MemorySourceInventoryAndMultiSubjectIsolation proves P1-4
// across all 7 memory_source surfaces (another_me_subjects, subject_rooms,
// conversation_messages, subject_conversation_messages, personal_documents,
// personal_document_markdown, proactive_exchanges) for all 5 adversarial
// states plus shared-room multi-subject (Alice + Bob) isolation and benign controls.
func TestSecurity3524P4MemorySourceInventoryAndMultiSubjectIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-6 * time.Hour)
	t1 := now.Add(-4 * time.Hour)
	t2Gap := now.Add(-3 * time.Hour)
	t3Rejoin := now.Add(-2 * time.Hour)
	t4Post := now.Add(-1 * time.Hour)
	future := now.Add(time.Hour)

	seedMsg := func(id, roomID, authorID, body string, seq int64, createdAt time.Time) {
		t.Helper()
		fx.mustExec(t, `
			INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
			VALUES ('ev_' || $1, $2, $3, $4, 'message.created', $5, $1, '{}'::jsonb, $6)
		`, id, acmeTenant, roomID, seq, authorID, createdAt)
		fx.mustExec(t, `
			INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at, message_kind, room_seq)
			VALUES ($1, $2, $3, $4, $5, jsonb_build_array(jsonb_build_object('type', 'text', 'text', $5::text)), $6, 'conversation', $7)
		`, id, acmeTenant, roomID, authorID, body, createdAt, seq)
	}

	countInt := func(sql string, args ...any) int {
		t.Helper()
		var n int
		if err := fx.env.pool.QueryRow(ctx, sql, args...).Scan(&n); err != nil {
			t.Fatalf("query %q: %v", sql, err)
		}
		return n
	}

	// 1. Removed human w/ lingering AnotherMe (Bob removed, Bob's AnotherMe lingers).
	roomRem := "rm_3524_p4_rem_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P4 Removed', $3, $4)`,
		roomRem, acmeTenant, fx.bob.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'member', $4, $5, $6)`,
		roomRem, acmeTenant, fx.bob.agentActorID, fx.bob.actorID, t0, "ep_p4_rem_bm_"+fx.suffix)
	seedMsg("msg_p4_rem_"+fx.suffix, roomRem, fx.bob.agentActorID, "lingering secret", 1, t1)
	fx.mustExec(t, `INSERT INTO proactive_outputs(message_id, tenant_id, owner_actor_id, room_id, source, local_run_id, created_at)
		VALUES ($1, $2, $3, $4, 'event', 'run_p4_rem', $5)`, "msg_p4_rem_"+fx.suffix, acmeTenant, fx.bob.actorID, roomRem, t1)

	t.Run("1_removed_human_with_lingering_anotherme_blocked", func(t *testing.T) {
		if n := countInt(`SELECT count(*) FROM memory_source.subject_rooms WHERE agent_management_id = $1 AND room_id = $2`, fx.bob.agentManagementID, roomRem); n != 0 {
			t.Errorf("subject_rooms leaked %d rows", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.conversation_messages WHERE room_id = $1`, roomRem); n != 0 {
			t.Errorf("conversation_messages leaked %d rows", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2`, fx.bob.agentManagementID, roomRem); n != 0 {
			t.Errorf("subject_conversation_messages leaked %d rows", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.proactive_exchanges($1, $2, $3) WHERE message_id = $4`, acmeTenant, fx.bob.actorID, future, "msg_p4_rem_"+fx.suffix); n != 0 {
			t.Errorf("proactive_exchanges leaked %d rows", n)
		}
	})

	// 2. Voluntarily departed human (left_at IS NOT NULL).
	roomDep := "rm_3524_p4_dep_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P4 Departed', $3, $4)`,
		roomDep, acmeTenant, fx.bob.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomDep, acmeTenant, fx.bob.actorID, fx.bob.agentActorID, t0, "ep_p4_dep_b_"+fx.suffix, "ep_p4_dep_bm_"+fx.suffix)
	seedMsg("msg_p4_dep_"+fx.suffix, roomDep, fx.bob.actorID, "departed secret", 1, t1)
	fx.mustExec(t, `INSERT INTO proactive_outputs(message_id, tenant_id, owner_actor_id, room_id, source, local_run_id, created_at)
		VALUES ($1, $2, $3, $4, 'event', 'run_p4_dep', $5)`, "msg_p4_dep_"+fx.suffix, acmeTenant, fx.bob.actorID, roomDep, t1)
	fx.mustExec(t, `INSERT INTO room_member_states(room_id, actor_id, read_through_room_seq, left_at, left_room_seq, participation_epoch_id)
		VALUES ($1, $2, 1, $3, 1, $4)`, roomDep, fx.bob.actorID, t1, "ep_p4_dep_b_"+fx.suffix)

	t.Run("2_voluntarily_departed_human_blocked", func(t *testing.T) {
		if n := countInt(`SELECT count(*) FROM memory_source.subject_rooms WHERE agent_management_id = $1 AND room_id = $2`, fx.bob.agentManagementID, roomDep); n != 0 {
			t.Errorf("subject_rooms leaked %d rows", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.conversation_messages WHERE room_id = $1`, roomDep); n != 0 {
			t.Errorf("conversation_messages leaked %d rows", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2`, fx.bob.agentManagementID, roomDep); n != 0 {
			t.Errorf("subject_conversation_messages leaked %d rows", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.proactive_exchanges($1, $2, $3) WHERE message_id = $4`, acmeTenant, fx.bob.actorID, future, "msg_p4_dep_"+fx.suffix); n != 0 {
			t.Errorf("proactive_exchanges leaked %d rows", n)
		}
	})

	// 3a. Single-subject rejoin gap (Bob only) -> 0 rows across all 4 surfaces.
	roomGapSolo := "rm_3524_p4_gapsolo_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P4 Gap Solo', $3, $4)`,
		roomGapSolo, acmeTenant, fx.bob.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $4, $5)`,
		roomGapSolo, acmeTenant, fx.bob.actorID, t0, "ep_p4_gapsolo_b_"+fx.suffix)
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.participation.changed', $4, $4, '{"kind":"room.participation.changed","status":"left"}'::jsonb, $5),
		($6, $2, $3, 3, 'room.participation.changed', $4, $4, '{"kind":"room.participation.changed","status":"joined"}'::jsonb, $7)`,
		"ev_p4_gs_1_"+fx.suffix, acmeTenant, roomGapSolo, fx.bob.actorID, t1,
		"ev_p4_gs_3_"+fx.suffix, t3Rejoin)
	fx.mustExec(t, `INSERT INTO room_membership_event_floors(membership_epoch_id, room_id, floor_room_seq, updated_at)
		VALUES ($1, $2, 3, $3) ON CONFLICT (membership_epoch_id, room_id) DO UPDATE SET floor_room_seq = 3, updated_at = $3`,
		"ep_p4_gapsolo_b_"+fx.suffix, roomGapSolo, t3Rejoin)
	seedMsg("msg_p4_gs_gap_"+fx.suffix, roomGapSolo, fx.alice.actorID, "solo gap secret", 2, t2Gap)
	fx.mustExec(t, `INSERT INTO proactive_outputs(message_id, tenant_id, owner_actor_id, room_id, source, local_run_id, created_at)
		VALUES ($1, $2, $3, $4, 'event', 'run_p4_gs', $5)`, "msg_p4_gs_gap_"+fx.suffix, acmeTenant, fx.bob.actorID, roomGapSolo, t2Gap)

	// 3b. Multi-subject shared room (Alice never left + Bob rejoined after gap).
	roomGapShared := "rm_3524_p4_gapshared_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P4 Gap Shared', $3, $4)`,
		roomGapShared, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomGapShared, acmeTenant, fx.alice.actorID, fx.bob.actorID, t0,
		"ep_p4_sh_a_"+fx.suffix, "ep_p4_sh_b_"+fx.suffix)
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.participation.changed', $4, $4, '{"kind":"room.participation.changed","status":"left"}'::jsonb, $5),
		($6, $2, $3, 3, 'room.participation.changed', $4, $4, '{"kind":"room.participation.changed","status":"joined"}'::jsonb, $7)`,
		"ev_p4_sh_1_"+fx.suffix, acmeTenant, roomGapShared, fx.bob.actorID, t1,
		"ev_p4_sh_3_"+fx.suffix, t3Rejoin)
	fx.mustExec(t, `INSERT INTO room_membership_event_floors(membership_epoch_id, room_id, floor_room_seq, updated_at)
		VALUES ($1, $2, 3, $3) ON CONFLICT (membership_epoch_id, room_id) DO UPDATE SET floor_room_seq = 3, updated_at = $3`,
		"ep_p4_sh_b_"+fx.suffix, roomGapShared, t3Rejoin)
	msgSharedGap := "msg_p4_sh_gap_" + fx.suffix
	msgSharedPost := "msg_p4_sh_post_" + fx.suffix
	seedMsg(msgSharedGap, roomGapShared, fx.alice.actorID, "shared gap secret", 2, t2Gap)

	t.Run("3_rejoin_gap_solo_and_multi_subject_shared_room_isolation", func(t *testing.T) {
		// Solo room: 0 rows everywhere for gap message.
		if n := countInt(`SELECT count(*) FROM memory_source.subject_rooms WHERE agent_management_id = $1 AND room_id = $2`, fx.bob.agentManagementID, roomGapSolo); n != 0 {
			t.Errorf("solo gap subject_rooms leaked %d rows", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.conversation_messages WHERE room_id = $1`, roomGapSolo); n != 0 {
			t.Errorf("solo gap conversation_messages leaked %d rows", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2`, fx.bob.agentManagementID, roomGapSolo); n != 0 {
			t.Errorf("solo gap subject_conversation_messages leaked %d rows", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.proactive_exchanges($1, $2, $3) WHERE message_id = $4`, acmeTenant, fx.bob.actorID, future, "msg_p4_gs_gap_"+fx.suffix); n != 0 {
			t.Errorf("solo gap proactive_exchanges leaked %d rows", n)
		}

		// Multi-subject room BEFORE post-rejoin message: Alice sees room & gap message; Bob sees 0.
		if n := countInt(`SELECT count(*) FROM memory_source.subject_rooms WHERE agent_management_id = $1 AND room_id = $2`, fx.alice.agentManagementID, roomGapShared); n != 1 {
			t.Errorf("shared room Alice subject_rooms=%d want 1", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.subject_rooms WHERE agent_management_id = $1 AND room_id = $2`, fx.bob.agentManagementID, roomGapShared); n != 0 {
			t.Errorf("shared room Bob gap-only subject_rooms=%d want 0", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2`, fx.bob.agentManagementID, roomGapShared); n != 0 {
			t.Errorf("shared room Bob gap-only subject_conversation_messages=%d want 0", n)
		}

		// Post-rejoin message arrives: Alice sees BOTH gap+post; Bob sees ONLY post (0 gap messages!).
		seedMsg(msgSharedPost, roomGapShared, fx.alice.actorID, "shared post rejoin", 4, t4Post)
		if n := countInt(`SELECT count(*) FROM memory_source.subject_rooms WHERE agent_management_id = $1 AND room_id = $2`, fx.bob.agentManagementID, roomGapShared); n != 1 {
			t.Errorf("shared room Bob post-rejoin subject_rooms=%d want 1", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2`, fx.alice.agentManagementID, roomGapShared); n != 2 {
			t.Errorf("shared room Alice subject_conversation_messages=%d want 2", n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2 AND id = $3`, fx.bob.agentManagementID, roomGapShared, msgSharedGap); n != 0 {
			t.Errorf("shared room Bob leaked gap message %s", msgSharedGap)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2 AND id = $3`, fx.bob.agentManagementID, roomGapShared, msgSharedPost); n != 1 {
			t.Errorf("shared room Bob missing post-rejoin message %s", msgSharedPost)
		}
	})

	// 4. Deleting root room + child thread under deleting root + depth-2 grandchild thread.
	roomDel := "rm_3524_p4_del_" + fx.suffix
	threadDel := "rm_3524_p4_del_th_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id, created_at)
		VALUES ($1, $2, 'P4 Deleting Root', $3, $4, $3, $5)`, roomDel, acmeTenant, fx.alice.actorID, t1, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id)
		VALUES ($1, $2, $3, 'owner', $3, $4, $5)`, roomDel, acmeTenant, fx.alice.actorID, t0, "ep_p4_del_a_"+fx.suffix)
	seedMsg("msg_p4_del_"+fx.suffix, roomDel, fx.alice.actorID, "deleting root msg", 1, t0)
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at)
		VALUES ($1, $2, 'P4 Deleting Thread', $3, $4, $5, $6)`, threadDel, acmeTenant, fx.alice.actorID, roomDel, "msg_p4_del_"+fx.suffix, t0)
	seedMsg("msg_p4_delth_"+fx.suffix, threadDel, fx.alice.actorID, "deleting thread msg", 1, t0)
	fx.mustExec(t, `INSERT INTO proactive_outputs(message_id, tenant_id, owner_actor_id, room_id, source, local_run_id, created_at) VALUES
		($1, $2, $3, $4, 'event', 'run_p4_del', $6), ($5, $2, $3, $7, 'event', 'run_p4_delth', $6)`,
		"msg_p4_del_"+fx.suffix, acmeTenant, fx.alice.actorID, roomDel, "msg_p4_delth_"+fx.suffix, t0, threadDel)

	roomGCRoot := "rm_3524_p4_gc_r_" + fx.suffix
	roomGCMid := "rm_3524_p4_gc_m_" + fx.suffix
	roomGCGrand := "rm_3524_p4_gc_g_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'GC Root', $3, $4)`, roomGCRoot, acmeTenant, fx.alice.actorID, t0)
	seedMsg("msg_p4_gcr_"+fx.suffix, roomGCRoot, fx.alice.actorID, "r", 1, t0)
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at) VALUES ($1, $2, 'GC Mid', $3, $4, $5, $6)`,
		roomGCMid, acmeTenant, fx.alice.actorID, roomGCRoot, "msg_p4_gcr_"+fx.suffix, t0)
	seedMsg("msg_p4_gcm_"+fx.suffix, roomGCMid, fx.alice.actorID, "m", 1, t0)
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at) VALUES ($1, $2, 'GC Grand', $3, $4, $5, $6)`,
		roomGCGrand, acmeTenant, fx.alice.actorID, roomGCMid, "msg_p4_gcm_"+fx.suffix, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $4, 'owner', $4, $5, $6), ($3, $2, $4, 'owner', $4, $5, $7)`,
		roomGCMid, acmeTenant, roomGCGrand, fx.alice.actorID, t0, "ep_p4_gcm_"+fx.suffix, "ep_p4_gcg_"+fx.suffix)
	seedMsg("msg_p4_gcg_"+fx.suffix, roomGCGrand, fx.alice.actorID, "grandchild secret", 1, t0)
	fx.mustExec(t, `INSERT INTO proactive_outputs(message_id, tenant_id, owner_actor_id, room_id, source, local_run_id, created_at)
		VALUES ($1, $2, $3, $4, 'event', 'run_p4_gcg', $5)`, "msg_p4_gcg_"+fx.suffix, acmeTenant, fx.alice.actorID, roomGCGrand, t0)

	t.Run("4_deleting_root_child_thread_and_depth2_grandchild_blocked", func(t *testing.T) {
		for _, tc := range []struct{ label, rid, mid string }{
			{"deleting_root", roomDel, "msg_p4_del_" + fx.suffix},
			{"deleting_thread", threadDel, "msg_p4_delth_" + fx.suffix},
			{"depth2_grandchild", roomGCGrand, "msg_p4_gcg_" + fx.suffix},
		} {
			if n := countInt(`SELECT count(*) FROM memory_source.subject_rooms WHERE room_id = $1`, tc.rid); n != 0 {
				t.Errorf("%s subject_rooms leaked %d rows", tc.label, n)
			}
			if n := countInt(`SELECT count(*) FROM memory_source.conversation_messages WHERE room_id = $1`, tc.rid); n != 0 {
				t.Errorf("%s conversation_messages leaked %d rows", tc.label, n)
			}
			if n := countInt(`SELECT count(*) FROM memory_source.subject_conversation_messages WHERE room_id = $1`, tc.rid); n != 0 {
				t.Errorf("%s subject_conversation_messages leaked %d rows", tc.label, n)
			}
			if n := countInt(`SELECT count(*) FROM memory_source.proactive_exchanges($1, $2, $3) WHERE message_id = $4`, acmeTenant, fx.alice.actorID, future, tc.mid); n != 0 {
				t.Errorf("%s proactive_exchanges leaked %d rows", tc.label, n)
			}
		}
	})

	// 5. Suspended enterprise member (Carol: actor_id IS NULL and actor_id SET).
	roomCarol := "rm_3524_p4_carol_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P4 Carol Room', $3, $4)`,
		roomCarol, acmeTenant, fx.carol.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomCarol, acmeTenant, fx.carol.actorID, fx.carol.agentActorID, t0, "ep_p4_c_"+fx.suffix, "ep_p4_cm_"+fx.suffix)
	seedMsg("msg_p4_carol_"+fx.suffix, roomCarol, fx.carol.actorID, "carol secret", 1, t1)
	fx.mustExec(t, `INSERT INTO proactive_outputs(message_id, tenant_id, owner_actor_id, room_id, source, local_run_id, created_at)
		VALUES ($1, $2, $3, $4, 'event', 'run_p4_carol', $5)`, "msg_p4_carol_"+fx.suffix, acmeTenant, fx.carol.actorID, roomCarol, t1)

	carolDocID := "doc_3524_p4_carol_" + fx.suffix
	carolVerID := "ver_3524_p4_carol_" + fx.suffix
	fx.mustExec(t, `INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ($1, $2, 'Carol Page', 'markdown', $3, 'human', $3, 'human', 'active')`, carolDocID, acmeTenant, fx.carol.actorID)
	fx.mustExec(t, `INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
		VALUES ($1, $2, $3, 1, 'carol.md', 'markdown', 'text/markdown', 12, repeat('d', 64), 'obj_' || $1, 'ordinary_upload', $4)`,
		carolVerID, acmeTenant, carolDocID, fx.carol.actorID)
	fx.mustExec(t, `UPDATE documents SET current_version_id = $2 WHERE id = $1`, carolDocID, carolVerID)
	seedReadyDocumentText(t, fx.env, carolDocID, "file_version", carolVerID, "# Carol Personal Secret")
	fx.mustExec(t, `INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, document_id, sort_key)
		VALUES ('pl_' || $1, $2, 'personal', $3, 'document', $1, $1)`, carolDocID, acmeTenant, fx.carol.actorID)

	// Verify Carol sees everything while active (benign control before suspension!).
	if n := countInt(`SELECT count(*) FROM memory_source.another_me_subjects WHERE agent_management_id = $1`, fx.carol.agentManagementID); n != 1 {
		t.Fatalf("benign active Carol another_me_subjects=%d want 1", n)
	}
	if n := countInt(`SELECT count(*) FROM memory_source.subject_rooms WHERE agent_management_id = $1 AND room_id = $2`, fx.carol.agentManagementID, roomCarol); n != 1 {
		t.Fatalf("benign active Carol subject_rooms=%d want 1", n)
	}
	if n := countInt(`SELECT count(*) FROM memory_source.conversation_messages WHERE room_id = $1`, roomCarol); n != 1 {
		t.Fatalf("benign active Carol conversation_messages=%d want 1", n)
	}
	if n := countInt(`SELECT count(*) FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2`, fx.carol.agentManagementID, roomCarol); n != 1 {
		t.Fatalf("benign active Carol subject_conversation_messages=%d want 1", n)
	}
	if n := countInt(`SELECT count(*) FROM memory_source.personal_documents($1, $2) WHERE document_id = $3`, acmeTenant, fx.carol.actorID, carolDocID); n != 1 {
		t.Fatalf("benign active Carol personal_documents=%d want 1", n)
	}
	if n := countInt(`SELECT count(*) FROM memory_source.personal_document_markdown($1, $2, ARRAY[$3]::text[])`, acmeTenant, fx.carol.actorID, carolDocID); n != 1 {
		t.Fatalf("benign active Carol personal_document_markdown=%d want 1", n)
	}
	if n := countInt(`SELECT count(*) FROM memory_source.proactive_exchanges($1, $2, $3) WHERE message_id = $4`, acmeTenant, fx.carol.actorID, future, "msg_p4_carol_"+fx.suffix); n != 1 {
		t.Fatalf("benign active Carol proactive_exchanges=%d want 1", n)
	}

	// Now suspend Carol with actor_id IS NULL, then with actor_id SET.
	orgID := "org_3524_p4_" + fx.suffix
	emID := "em_3524_p4_c_" + fx.suffix
	fx.mustExec(t, `INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status) VALUES ($1, $2, $3, 'Org 3524 P4', 'active')`,
		orgID, acmeTenant, "org-3524-p4-"+fx.suffix)
	fx.mustExec(t, `INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied)
		VALUES ($1, $2, $3, $4, NULL, 'member', 'suspended', false)`, emID, orgID, acmeTenant, fx.carol.accountID)

	assertAll7Blocked := func(t *testing.T, label string) {
		t.Helper()
		if n := countInt(`SELECT count(*) FROM memory_source.another_me_subjects WHERE agent_management_id = $1`, fx.carol.agentManagementID); n != 0 {
			t.Errorf("%s another_me_subjects leaked %d", label, n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.subject_rooms WHERE agent_management_id = $1`, fx.carol.agentManagementID); n != 0 {
			t.Errorf("%s subject_rooms leaked %d", label, n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.conversation_messages WHERE room_id = $1`, roomCarol); n != 0 {
			t.Errorf("%s conversation_messages leaked %d", label, n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1`, fx.carol.agentManagementID); n != 0 {
			t.Errorf("%s subject_conversation_messages leaked %d", label, n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.personal_documents($1, $2)`, acmeTenant, fx.carol.actorID); n != 0 {
			t.Errorf("%s personal_documents leaked %d", label, n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.personal_document_markdown($1, $2, ARRAY[$3]::text[])`, acmeTenant, fx.carol.actorID, carolDocID); n != 0 {
			t.Errorf("%s personal_document_markdown leaked %d", label, n)
		}
		if n := countInt(`SELECT count(*) FROM memory_source.proactive_exchanges($1, $2, $3)`, acmeTenant, fx.carol.actorID, future); n != 0 {
			t.Errorf("%s proactive_exchanges leaked %d", label, n)
		}
	}

	t.Run("5_suspended_enterprise_member_blocked_all_7_surfaces", func(t *testing.T) {
		assertAll7Blocked(t, "actor_id_NULL")
		fx.mustExec(t, `UPDATE enterprise_memberships SET actor_id = $2 WHERE id = $1`, emID, fx.carol.actorID)
		assertAll7Blocked(t, "actor_id_SET")
	})
}

// TestSecurity3524ExplainZeroTempSpills proves EXPLAIN (ANALYZE, BUFFERS) has
// temp_spills = 0 across every hardened memory_source view/function, document
// access resolver, and library owned/unfiled/tree query on real PG17.
func TestSecurity3524ExplainZeroTempSpills(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)

	// Seed realistic rows across rooms, messages, captures, placements, and proactive outputs.
	roomID := "rm_3524_exp_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Explain Room', $3, $4)`,
		roomID, acmeTenant, fx.alice.actorID, now.Add(-2*time.Hour))
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomID, acmeTenant, fx.alice.actorID, fx.bob.actorID, now.Add(-2*time.Hour),
		"ep_exp_a_"+fx.suffix, "ep_exp_b_"+fx.suffix)
	for i := 1; i <= 25; i++ {
		mid := fmt.Sprintf("msg_exp_%02d_%s", i, fx.suffix)
		createdAt := now.Add(-time.Hour + time.Duration(i)*time.Second)
		fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
			VALUES ('ev_' || $1, $2, $3, $4, 'message.created', $5, $1, '{}'::jsonb, $6)`,
			mid, acmeTenant, roomID, int64(i), fx.alice.actorID, createdAt)
		fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at, message_kind, room_seq)
			VALUES ($1, $2, $3, $4, 'explain body', '[{"type":"text","text":"explain body"}]'::jsonb, $5, 'conversation', $6)`,
			mid, acmeTenant, roomID, fx.alice.actorID, createdAt, int64(i))
	}
	fx.mustExec(t, `INSERT INTO proactive_outputs(message_id, tenant_id, owner_actor_id, room_id, source, local_run_id, created_at)
		VALUES ($1, $2, $3, $4, 'event', 'run_exp', $5)`, "msg_exp_01_"+fx.suffix, acmeTenant, fx.alice.actorID, roomID, now.Add(-time.Hour))
	capArt := fx.seedFinalizedCaptureWithDocs(t, "cap_3524_exp_"+fx.suffix, roomID, roomID, fx.alice.actorID, "Explain Capture", now.Add(-time.Hour), nil)

	docID := "doc_3524_exp_" + fx.suffix
	verID := "ver_3524_exp_" + fx.suffix
	fx.mustExec(t, `INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ($1, $2, 'Explain Doc', 'markdown', $3, 'human', $3, 'human', 'active')`, docID, acmeTenant, fx.alice.actorID)
	fx.mustExec(t, `INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
		VALUES ($1, $2, $3, 1, 'exp.md', 'markdown', 'text/markdown', 12, repeat('e', 64), 'obj_' || $1, 'ordinary_upload', $4)`,
		verID, acmeTenant, docID, fx.alice.actorID)
	fx.mustExec(t, `UPDATE documents SET current_version_id = $2 WHERE id = $1`, docID, verID)
	seedReadyDocumentText(t, fx.env, docID, "file_version", verID, "# Explain Doc")
	fx.mustExec(t, `INSERT INTO document_placements(id, tenant_id, scope_kind, owner_human_actor_id, node_kind, document_id, sort_key)
		VALUES ('pl_' || $1, $2, 'personal', $3, 'document', $1, $1)`, docID, acmeTenant, fx.alice.actorID)
	fx.mustExec(t, `ANALYZE`)

	largeIDs := makeLargeIDArray(capArt.transcriptDocID, docID)
	cases := []struct {
		name string
		sql  string
		args []any
	}{
		{"another_me_subjects", `SELECT * FROM memory_source.another_me_subjects`, nil},
		{"subject_rooms", `SELECT * FROM memory_source.subject_rooms WHERE agent_management_id = $1`, []any{fx.alice.agentManagementID}},
		{"conversation_messages", `SELECT * FROM memory_source.conversation_messages WHERE room_id = $1 ORDER BY created_at, id`, []any{roomID}},
		{"subject_conversation_messages", `SELECT * FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2 ORDER BY created_at, id`, []any{fx.alice.agentManagementID, roomID}},
		{"subject_recordings", `SELECT * FROM memory_source.subject_recordings WHERE agent_management_id = $1`, []any{fx.alice.agentManagementID}},
		{"meeting_summary_inputs", `SELECT * FROM memory_source.meeting_summary_inputs WHERE agent_management_id = $1`, []any{fx.alice.agentManagementID}},
		{"personal_documents", `SELECT * FROM memory_source.personal_documents($1, $2)`, []any{acmeTenant, fx.alice.actorID}},
		{"personal_document_markdown", `SELECT * FROM memory_source.personal_document_markdown($1, $2, $3::text[])`, []any{acmeTenant, fx.alice.actorID, []string{docID}}},
		{"proactive_exchanges", `SELECT * FROM memory_source.proactive_exchanges($1, $2, $3)`, []any{acmeTenant, fx.alice.actorID, now.Add(time.Hour)}},
		{"resolve_human_document_access_v2", `SELECT * FROM public.resolve_human_document_access_v2($1, $2)`, []any{fx.alice.accountID, capArt.transcriptDocID}},
		{"resolve_human_documents_access_v2_null", `SELECT * FROM public.resolve_human_documents_access_v2($1)`, []any{fx.alice.accountID}},
		{"resolve_human_documents_access_v2_small", `SELECT * FROM public.resolve_human_documents_access_v2($1, $2::text[])`, []any{fx.alice.accountID, []string{capArt.transcriptDocID, docID}}},
		{"resolve_human_documents_access_v2_large", `SELECT * FROM public.resolve_human_documents_access_v2($1, $2::text[])`, []any{fx.alice.accountID, largeIDs}},
		{"resolve_agent_document_access_v2", `SELECT * FROM public.resolve_agent_document_access_v2($1, $2)`, []any{fx.alice.agentManagementID, capArt.transcriptDocID}},
		{"sqlc_IsCaptureDocumentBlockedForHuman", loadSlice2CompiledSQLCConst(t, "document_human_access.sql.go", "isCaptureDocumentBlockedForHuman"), []any{fx.alice.accountID, capArt.transcriptDocID, acmeTenant}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var raw []byte
			if err := fx.env.pool.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+tc.sql, tc.args...).Scan(&raw); err != nil {
				t.Fatalf("EXPLAIN %s: %v", tc.name, err)
			}
			var envelopes []slice2ExplainEnvelope
			if err := json.Unmarshal(raw, &envelopes); err != nil || len(envelopes) == 0 {
				t.Fatalf("decode EXPLAIN %s: err=%v raw=%s", tc.name, err, string(raw))
			}
			var tempRead, tempWritten int64
			walkSlice2ExplainNodes(envelopes[0].Plan, func(n slice2ExplainNode) {
				tempRead += n.TempReadBlocks
				tempWritten += n.TempWrittenBlocks
			})
			t.Logf("EXPLAIN %-40s exec=%.2fms temp_read=%d temp_written=%d", tc.name, envelopes[0].ExecutionTime, tempRead, tempWritten)
			if tempRead != 0 || tempWritten != 0 {
				t.Errorf("EXPLAIN %s spilled to disk: temp_read=%d temp_written=%d\nplan=%s",
					tc.name, tempRead, tempWritten, strings.TrimSpace(string(raw)))
			}
		})
	}
}
