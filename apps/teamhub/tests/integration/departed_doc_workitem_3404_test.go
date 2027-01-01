package integration_test

import (
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestDepartedMemberDocumentAndOriginWorkItemIsolation3404(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// 1. Departed Room via pure public HTTP API: Alice creates room, adds Bob,
	//    Bob leaves via PUT /v0/rooms/{id}/participation {"status":"left"},
	//    then Alice uploads alicePostDepDoc into the room.
	departedRoomID := createPrivateRoom(t, env, alice, "Departed Doc Room 3404 "+suffix, "doc3404-dep-room-"+suffix)
	if st, body := putRoomMember(t, env, alice, departedRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add bob to departed room status=%d body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+departedRoomID+"/participation", map[string]any{
		"status": "left",
	}, "doc3404-bob-leave-"+suffix); st != http.StatusOK {
		t.Fatalf("bob leave departed room status=%d body=%s", st, body)
	}

	uploadRoomTextDoc := func(client *http.Client, roomID, key, filename, payload string) (docID, verID string) {
		t.Helper()
		st, _, body := requestUnifiedDocumentMultipart(
			t, env, client, "/v0/rooms/"+roomID+"/documents/uploads", key,
			map[string]string{
				"filename": filename, "representation_format": "plain_text", "media_type": "text/plain",
			}, filename, []byte(payload),
		)
		if st != http.StatusCreated {
			t.Fatalf("upload room doc %s status=%d body=%s", filename, st, body)
		}
		var resp struct {
			ID             string `json:"id"`
			CurrentVersion *struct {
				ID string `json:"id"`
			} `json:"current_version"`
		}
		decode(t, body, &resp)
		if resp.ID == "" || resp.CurrentVersion == nil || resp.CurrentVersion.ID == "" {
			t.Fatalf("unexpected upload response: %s", body)
		}
		return resp.ID, resp.CurrentVersion.ID
	}

	alicePostDepDocID, alicePostDepVerID := uploadRoomTextDoc(
		alice, departedRoomID, "doc3404-alice-postdep-"+suffix,
		"alice-postdep-"+suffix+".txt", "CONFIDENTIAL_POST_DEPARTURE_BODY_"+suffix,
	)

	// Upload Bob's personal doc for room-binding abuse tests.
	st, _, bobUpBody := requestUnifiedDocumentMultipart(
		t, env, bob, "/v0/tenants/"+acmeTenant+"/documents/uploads", "doc3404-bob-personal-"+suffix,
		map[string]string{
			"filename": "bob-personal.txt", "representation_format": "plain_text", "media_type": "text/plain",
		}, "bob-personal.txt", []byte("bob personal doc"),
	)
	if st != http.StatusCreated {
		t.Fatalf("bob personal upload status=%d body=%s", st, bobUpBody)
	}
	var bobPersonalDoc struct {
		ID string `json:"id"`
	}
	decode(t, bobUpBody, &bobPersonalDoc)

	// Pure public HTTP departed member assertions (all MUST return 404).
	if st, _, body := env.request(bob, http.MethodGet, "/v0/document-versions/"+alicePostDepVerID+"/content", nil, ""); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob GET version content status=%d want 404 body=%s", st, body)
	}
	if st, _, body := requestUnifiedDocumentMultipart(
		t, env, bob, "/v0/documents/"+alicePostDepDocID+"/versions", "doc3404-bob-overwrite-"+suffix,
		map[string]string{
			"expected_current_version_id": alicePostDepVerID,
			"filename":                    "pwned.txt",
			"representation_format":       "plain_text",
			"media_type":                  "text/plain",
		}, "pwned.txt", []byte("OVERWRITTEN_BY_DEPARTED_BOB"),
	); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob POST /v0/documents/{id}/versions status=%d want 404 body=%s", st, body)
	}
	if verCount := countRows(t, env, `SELECT count(*) FROM document_versions WHERE document_id=$1`, alicePostDepDocID); verCount != 1 {
		t.Fatalf("P1-1 bypass: departed Bob created extra document version, count=%d want 1", verCount)
	}
	if st, _, body := env.request(bob, http.MethodGet, "/v0/rooms/"+departedRoomID+"/documents", nil, ""); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob GET /v0/rooms/{id}/documents status=%d want 404 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+alicePostDepDocID, nil, ""); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob GET /v0/documents/{id} status=%d want 404 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+alicePostDepDocID+"/versions", nil, ""); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob GET /v0/documents/{id}/versions status=%d want 404 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPatch, "/v0/documents/"+alicePostDepDocID, map[string]any{
		"title": "Hijacked Title",
	}, ""); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob PATCH /v0/documents/{id} status=%d want 404 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodDelete, "/v0/documents/"+alicePostDepDocID, nil, "doc3404-bob-del-"+suffix); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob DELETE /v0/documents/{id} status=%d want 404 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPost, "/v0/documents/"+alicePostDepDocID+"/room-bindings/"+departedRoomID+"/remove", map[string]any{
		"expected_version": 1,
	}, ""); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob unbind departed room doc status=%d want 404 body=%s", st, body)
	}
	if st, _, body := requestUnifiedDocumentMultipart(
		t, env, bob, "/v0/rooms/"+departedRoomID+"/documents/uploads", "doc3404-bob-room-up-"+suffix,
		map[string]string{
			"filename": "injected.txt", "representation_format": "plain_text", "media_type": "text/plain",
		}, "injected.txt", []byte("injected into departed room"),
	); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob POST /v0/rooms/{id}/documents/uploads status=%d want 404 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+departedRoomID+"/documents/"+bobPersonalDoc.ID, nil, ""); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob PUT /v0/rooms/{id}/documents/{docId} status=%d want 404 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+departedRoomID+"/documents", map[string]any{}, ""); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob POST /v0/rooms/{id}/documents status=%d want 404 body=%s", st, body)
	}
	if roomDocBindings := countRows(t, env, `SELECT count(*) FROM document_context_bindings WHERE room_id=$1 AND binding_kind='room'`, departedRoomID); roomDocBindings != 1 {
		t.Fatalf("P1-1 bypass: departed Bob injected room bindings, count=%d want 1", roomDocBindings)
	}
	beforeDepEvents := countRows(t, env, `SELECT count(*) FROM room_events WHERE room_id=$1`, departedRoomID)
	if st, _, body := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":           "issue",
		"title":          "Departed Injection " + suffix,
		"origin_room_id": departedRoomID,
	}, "doc3404-bob-dep-wi-"+suffix); st != http.StatusNotFound {
		t.Fatalf("P1-1 bypass: departed Bob POST work-item origin_room_id=departedRoomID status=%d want 404 body=%s", st, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM work_item_room_links WHERE room_id=$1`, departedRoomID); got != 0 {
		t.Fatalf("P1-1 bypass: departed Bob created %d work_item_room_links in departedRoomID", got)
	}
	if afterDepEvents := countRows(t, env, `SELECT count(*) FROM room_events WHERE room_id=$1`, departedRoomID); afterDepEvents != beforeDepEvents {
		t.Fatalf("P1-1 bypass: departed Bob emitted room events (%d -> %d)", beforeDepEvents, afterDepEvents)
	}

	// 2. Orphan thread (parent root room deleted, stale direct room_members row on thread).
	deletedParentID := createPrivateRoom(t, env, alice, "Deleted Parent Doc 3404 "+suffix, "doc3404-delp-"+suffix)
	if st, body := putRoomMember(t, env, alice, deletedParentID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add bob to deletedParentID status=%d body=%s", st, body)
	}
	orphanThreadID := "rm_3404_orphan_th_" + suffix
	orphanRootMsgID := "msg_3404_orphan_root_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'root', '[{"type":"text","text":"root"}]'::jsonb)
	`, orphanRootMsgID, acmeTenant, deletedParentID); err != nil {
		t.Fatalf("seed orphan root msg: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Orphan Thread 3404', 'actor_acme_alice', $3, $4)
	`, orphanThreadID, acmeTenant, deletedParentID, orphanRootMsgID); err != nil {
		t.Fatalf("seed orphan thread: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, 'actor_acme_bob', 'member', 'actor_acme_alice'),
		       ($1, $2, 'actor_acme_alice', 'owner', 'actor_acme_alice')
	`, orphanThreadID, acmeTenant); err != nil {
		t.Fatalf("seed stale thread membership: %v", err)
	}
	orphanDocID, orphanVerID := uploadRoomTextDoc(
		alice, orphanThreadID, "doc3404-orphan-doc-"+suffix,
		"orphan-doc.txt", "ORPHAN_THREAD_DOC_"+suffix,
	)
	if _, err := env.pool.Exec(ctx, `
		UPDATE rooms
		SET deletion_started_at = now(), deletion_started_by_actor_id = 'actor_acme_alice',
		    deleted_at = now(), deleted_by_actor_id = 'actor_acme_alice'
		WHERE id = $1
	`, deletedParentID); err != nil {
		t.Fatalf("delete parent room: %v", err)
	}

	assertRoomDenied := func(label, roomID, docID, verID string) {
		t.Helper()
		if st, _, body := requestUnifiedDocumentMultipart(
			t, env, bob, "/v0/rooms/"+roomID+"/documents/uploads", "doc3404-"+label+"-up-"+suffix,
			map[string]string{"filename": label + ".txt", "representation_format": "plain_text", "media_type": "text/plain"},
			label+".txt", []byte("blocked "+label),
		); st != http.StatusNotFound {
			t.Fatalf("P1-1 (%s): Bob roomUpload status=%d want 404 body=%s", label, st, body)
		}
		if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/documents/"+bobPersonalDoc.ID, nil, ""); st != http.StatusNotFound {
			t.Fatalf("P1-1 (%s): Bob roomBind status=%d want 404 body=%s", label, st, body)
		}
		if st, _, body := env.request(bob, http.MethodGet, "/v0/rooms/"+roomID+"/documents", nil, ""); st != http.StatusNotFound {
			t.Fatalf("P1-1 (%s): Bob roomListDocs status=%d want 404 body=%s", label, st, body)
		}
		if st, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, ""); st != http.StatusNotFound {
			t.Fatalf("P1-1 (%s): Bob roomCreateDoc status=%d want 404 body=%s", label, st, body)
		}
		if st, _, body := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
			"kind": "issue", "title": "Blocked " + label + " " + suffix, "origin_room_id": roomID,
		}, "doc3404-"+label+"-wi-"+suffix); st != http.StatusNotFound {
			t.Fatalf("P1-1 (%s): Bob createOriginWI status=%d want 404 body=%s", label, st, body)
		}
		if docID != "" {
			if st, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+docID, nil, ""); st != http.StatusNotFound {
				t.Fatalf("P1-1 (%s): Bob GET doc status=%d want 404 body=%s", label, st, body)
			}
			if st, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+docID+"/versions", nil, ""); st != http.StatusNotFound {
				t.Fatalf("P1-1 (%s): Bob GET doc versions status=%d want 404 body=%s", label, st, body)
			}
			if st, _, body := requestUnifiedDocumentMultipart(
				t, env, bob, "/v0/documents/"+docID+"/versions", "doc3404-"+label+"-ver-"+suffix,
				map[string]string{
					"expected_current_version_id": verID,
					"filename":                    "blocked-ver.txt",
					"representation_format":       "plain_text",
					"media_type":                  "text/plain",
				}, "blocked-ver.txt", []byte("blocked version"),
			); st != http.StatusNotFound {
				t.Fatalf("P1-1 (%s): Bob POST doc version status=%d want 404 body=%s", label, st, body)
			}
		}
	}

	assertRoomDenied("orphan_thread", orphanThreadID, orphanDocID, orphanVerID)

	// 3. Depth-2 grandchild thread (grandchild -> child -> root, residual room_members on child).
	gcRootID := createPrivateRoom(t, env, alice, "GC Root Doc 3404 "+suffix, "doc3404-gcr-"+suffix)
	gcChildID := "rm_3404_gc_child_" + suffix
	gcGrandchildID := "rm_3404_gc_leaf_" + suffix
	gcMsg1 := "msg_3404_gc1_" + suffix
	gcMsg2 := "msg_3404_gc2_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'r1', '[{"type":"text","text":"r1"}]'::jsonb)
	`, gcMsg1, acmeTenant, gcRootID); err != nil {
		t.Fatalf("seed gcMsg1: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'GC Child 3404', 'actor_acme_alice', $3, $4)
	`, gcChildID, acmeTenant, gcRootID, gcMsg1); err != nil {
		t.Fatalf("seed gcChildID: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'r2', '[{"type":"text","text":"r2"}]'::jsonb)
	`, gcMsg2, acmeTenant, gcChildID); err != nil {
		t.Fatalf("seed gcMsg2: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'GC Grandchild 3404', 'actor_acme_alice', $3, $4)
	`, gcGrandchildID, acmeTenant, gcChildID, gcMsg2); err != nil {
		t.Fatalf("seed gcGrandchildID: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, 'actor_acme_bob', 'member', 'actor_acme_alice'),
		       ($3, $2, 'actor_acme_bob', 'member', 'actor_acme_alice'),
		       ($3, $2, 'actor_acme_alice', 'owner', 'actor_acme_alice')
	`, gcChildID, acmeTenant, gcGrandchildID); err != nil {
		t.Fatalf("seed grandchild memberships: %v", err)
	}
	// Seed a document bound directly to gcGrandchildID.
	st, _, gcAliceUp := requestUnifiedDocumentMultipart(
		t, env, alice, "/v0/tenants/"+acmeTenant+"/documents/uploads", "doc3404-gc-doc-"+suffix,
		map[string]string{"filename": "gc-secret.txt", "representation_format": "plain_text", "media_type": "text/plain"},
		"gc-secret.txt", []byte("GRANDCHILD_SECRET_"+suffix),
	)
	if st != http.StatusCreated {
		t.Fatalf("alice upload gc doc status=%d body=%s", st, gcAliceUp)
	}
	var gcDoc struct {
		ID             string `json:"id"`
		CurrentVersion *struct {
			ID string `json:"id"`
		} `json:"current_version"`
	}
	decode(t, gcAliceUp, &gcDoc)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO document_context_bindings (id, tenant_id, document_id, binding_kind, room_id, status, role)
		VALUES ($1, $2, $3, 'room', $4, 'active', 'editor')
	`, "bind_3404_gc_"+suffix, acmeTenant, gcDoc.ID, gcGrandchildID); err != nil {
		t.Fatalf("bind gcDoc: %v", err)
	}
	assertRoomDenied("grandchild_thread", gcGrandchildID, gcDoc.ID, gcDoc.CurrentVersion.ID)

	// 4. /btw private side-chat owned by Alice (with residual room_members row
	//    for Bob to prove explicit /btw owner isolation even under stale rows).
	sharedGroupID := createPrivateRoom(t, env, alice, "Shared BTW Host 3404 "+suffix, "doc3404-btw-host-"+suffix)
	if st, body := putRoomMember(t, env, alice, sharedGroupID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add bob to sharedGroupID status=%d body=%s", st, body)
	}
	btwRoomID := "rm_3404_btw_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO rooms (
			id, tenant_id, name, created_by_actor_id,
			side_chat_of_room_id, side_chat_kind, owner_human_actor_id,
			memory_excluded, mute_notifications
		) VALUES (
			$1, $2, 'Alice BTW Private 3404', 'actor_acme_alice',
			$3, 'btw', 'actor_acme_alice', true, true
		)
	`, btwRoomID, acmeTenant, sharedGroupID); err != nil {
		t.Fatalf("seed btw room: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'owner', 'actor_acme_alice'),
		       ($1, $2, 'actor_acme_bob', 'member', 'actor_acme_alice')
	`, btwRoomID, acmeTenant); err != nil {
		t.Fatalf("seed btw memberships: %v", err)
	}
	btwDocID, btwVerID := uploadRoomTextDoc(
		alice, btwRoomID, "doc3404-btw-doc-"+suffix,
		"btw-secret.txt", "BTW_SECRET_"+suffix,
	)
	assertRoomDenied("btw_private", btwRoomID, btwDocID, btwVerID)

	// Owner Alice succeeds on her own /btw room.
	if st, _, body := env.request(alice, http.MethodGet, "/v0/rooms/"+btwRoomID+"/documents", nil, ""); st != http.StatusOK || !strings.Contains(string(body), btwDocID) {
		t.Fatalf("Alice GET /btw room documents status=%d body=%s", st, body)
	}

	// 5. Benign Controls:
	//    (a) Active member Alice succeeds on all endpoints for departedRoomID.
	if st, _, body := env.request(alice, http.MethodGet, "/v0/rooms/"+departedRoomID+"/documents", nil, ""); st != http.StatusOK || !strings.Contains(string(body), alicePostDepDocID) {
		t.Fatalf("Alice GET departedRoomID documents status=%d body=%s", st, body)
	}
	if st, _, body := env.request(alice, http.MethodGet, "/v0/documents/"+alicePostDepDocID, nil, ""); st != http.StatusOK {
		t.Fatalf("Alice GET alicePostDepDoc status=%d body=%s", st, body)
	}
	if st, _, body := env.request(alice, http.MethodGet, "/v0/documents/"+alicePostDepDocID+"/versions", nil, ""); st != http.StatusOK {
		t.Fatalf("Alice GET alicePostDepDoc versions status=%d body=%s", st, body)
	}
	if st, _, body := requestUnifiedDocumentMultipart(
		t, env, alice, "/v0/documents/"+alicePostDepDocID+"/versions", "doc3404-alice-v2-"+suffix,
		map[string]string{
			"expected_current_version_id": alicePostDepVerID,
			"filename":                    "alice-postdep-v2.txt",
			"representation_format":       "plain_text",
			"media_type":                  "text/plain",
		}, "alice-postdep-v2.txt", []byte("ALICE_V2_OK"),
	); st != http.StatusCreated {
		t.Fatalf("Alice POST alicePostDepDoc version v2 status=%d body=%s", st, body)
	}
	if st, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+departedRoomID+"/documents", map[string]any{}, ""); st != http.StatusCreated {
		t.Fatalf("Alice POST /v0/rooms/{id}/documents status=%d body=%s", st, body)
	}
	if st, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind": "issue", "title": "Alice Legit Origin WI " + suffix, "origin_room_id": departedRoomID,
	}, "doc3404-alice-wi-"+suffix); st != http.StatusCreated {
		t.Fatalf("Alice POST origin work-item status=%d body=%s", st, body)
	}

	//    (b) Multi-room document bound to BOTH departedRoomID (editor) AND
	//        secondActiveRoomID (where Bob IS active, viewer):
	//        Bob keeps read access via secondActiveRoomID, loses write elevation
	//        from departedRoomID, and From only reports secondActiveRoomID.
	secondActiveRoomID := createPrivateRoom(t, env, alice, "Second Active Room 3404 "+suffix, "doc3404-act2-"+suffix)
	if st, body := putRoomMember(t, env, alice, secondActiveRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add bob to secondActiveRoomID status=%d body=%s", st, body)
	}
	multiDocID, multiVerID := uploadRoomTextDoc(
		alice, departedRoomID, "doc3404-multi-doc-"+suffix,
		"multi-room.txt", "MULTI_ROOM_PAYLOAD_"+suffix,
	)
	if st, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+secondActiveRoomID+"/documents/"+multiDocID, nil, ""); st != http.StatusOK {
		t.Fatalf("Alice bind multiDocID to secondActiveRoomID status=%d body=%s", st, body)
	}
	st, _, multiBody := env.request(bob, http.MethodGet, "/v0/documents/"+multiDocID, nil, "")
	if st != http.StatusOK {
		t.Fatalf("Benign multi-room control: Bob GET multiDocID status=%d want 200 body=%s", st, multiBody)
	}
	var multiResp struct {
		ID           string `json:"id"`
		Capabilities struct {
			Read  bool `json:"read"`
			Write bool `json:"write"`
		} `json:"capabilities"`
		From []struct {
			BindingKind string `json:"binding_kind"`
			ContextID   string `json:"context_id"`
		} `json:"from"`
	}
	decode(t, multiBody, &multiResp)
	if !multiResp.Capabilities.Read || multiResp.Capabilities.Write {
		t.Fatalf("Benign multi-room role downgrade failed: capabilities=%+v want read=true write=false", multiResp.Capabilities)
	}
	if len(multiResp.From) != 1 || multiResp.From[0].ContextID != secondActiveRoomID {
		t.Fatalf("Benign multi-room From=%+v want only [%s]", multiResp.From, secondActiveRoomID)
	}
	if st, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+multiDocID+"/versions", nil, ""); st != http.StatusOK {
		t.Fatalf("Benign multi-room control: Bob GET versions status=%d want 200 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodGet, "/v0/document-versions/"+multiVerID+"/content", nil, ""); st != http.StatusOK {
		t.Fatalf("Benign multi-room control: Bob GET version content status=%d want 200 body=%s", st, body)
	}
	if st, _, body := requestUnifiedDocumentMultipart(
		t, env, bob, "/v0/documents/"+multiDocID+"/versions", "doc3404-multi-viewer-write-"+suffix,
		map[string]string{
			"expected_current_version_id": multiVerID,
			"filename":                    "multi-viewer-write.txt",
			"representation_format":       "plain_text",
			"media_type":                  "text/plain",
		}, "multi-viewer-write.txt", []byte("should not elevate from departed room"),
	); st != http.StatusNotFound {
		t.Fatalf("Role-escalation leak: Bob wrote version using departed editor binding status=%d want 404 body=%s", st, body)
	}

	//    (c) Multi-room document bound to BOTH secondActiveRoomID (editor,
	//        where Bob IS active) AND departedRoomID (viewer): Bob retains full
	//        write access via secondActiveRoomID, and Bob retains access to his
	//        own personal document.
	multiEditDocID, multiEditVerID := uploadRoomTextDoc(
		alice, secondActiveRoomID, "doc3404-multi-edit-"+suffix,
		"multi-edit.txt", "MULTI_EDIT_V1_"+suffix,
	)
	if st, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+departedRoomID+"/documents/"+multiEditDocID, nil, ""); st != http.StatusOK {
		t.Fatalf("Alice bind multiEditDocID to departedRoomID status=%d body=%s", st, body)
	}
	if st, _, body := requestUnifiedDocumentMultipart(
		t, env, bob, "/v0/documents/"+multiEditDocID+"/versions", "doc3404-multi-editor-write-"+suffix,
		map[string]string{
			"expected_current_version_id": multiEditVerID,
			"filename":                    "multi-edit-v2.txt",
			"representation_format":       "plain_text",
			"media_type":                  "text/plain",
		}, "multi-edit-v2.txt", []byte("MULTI_EDIT_V2_BY_BOB"),
	); st != http.StatusCreated {
		t.Fatalf("Benign multi-room editor control: Bob POST version status=%d want 201 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+bobPersonalDoc.ID, nil, ""); st != http.StatusOK {
		t.Fatalf("Benign owner control: Bob GET own personal doc status=%d want 200 body=%s", st, body)
	}
}

func TestGrandchildThreadAndBtwWorkItemIsolation3404(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	queries := store.New(env.pool)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Shared active room + shared parent Work Item visible to both Alice and Bob.
	sharedRoomID := createPrivateRoom(t, env, alice, "Shared WI Room 3404 "+suffix, "wi3404-shared-"+suffix)
	if st, body := putRoomMember(t, env, alice, sharedRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add bob to sharedRoomID status=%d body=%s", st, body)
	}
	st, _, parentBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":           "issue",
		"title":          "Shared Parent 3404 " + suffix,
		"origin_room_id": sharedRoomID,
	}, "wi3404-shared-parent-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create sharedParent status=%d body=%s", st, parentBody)
	}
	var sharedParent workItemResponse
	decode(t, parentBody, &sharedParent)

	// Helper to seed a depth-2 thread chain: grandchild -> child -> root,
	// with Bob having a residual room_members row on child.
	seedGrandchildChain := func(tag string) (rootID, childID, grandchildID string) {
		t.Helper()
		rootID = createPrivateRoom(t, env, alice, "GC Root "+tag+" "+suffix, "wi3404-gcr-"+tag+"-"+suffix)
		if st, body := putRoomMember(t, env, alice, rootID, "actor_acme_bob", "member"); st != http.StatusOK {
			t.Fatalf("add bob to %s root status=%d body=%s", tag, st, body)
		}
		childID = "rm_3404_" + tag + "_child_" + suffix
		grandchildID = "rm_3404_" + tag + "_gc_" + suffix
		msg1 := "msg_3404_" + tag + "_1_" + suffix
		msg2 := "msg_3404_" + tag + "_2_" + suffix
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
			VALUES ($1, $2, $3, 'actor_acme_alice', 'm1', '[{"type":"text","text":"m1"}]'::jsonb)
		`, msg1, acmeTenant, rootID); err != nil {
			t.Fatalf("seed %s msg1: %v", tag, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
			VALUES ($1, $2, $3, 'actor_acme_alice', $4, $5)
		`, childID, acmeTenant, "Child "+tag, rootID, msg1); err != nil {
			t.Fatalf("seed %s child: %v", tag, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
			VALUES ($1, $2, $3, 'actor_acme_alice', 'm2', '[{"type":"text","text":"m2"}]'::jsonb)
		`, msg2, acmeTenant, childID); err != nil {
			t.Fatalf("seed %s msg2: %v", tag, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
			VALUES ($1, $2, $3, 'actor_acme_alice', $4, $5)
		`, grandchildID, acmeTenant, "Grandchild "+tag, childID, msg2); err != nil {
			t.Fatalf("seed %s grandchild: %v", tag, err)
		}
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
			VALUES ($1, $2, 'actor_acme_bob', 'member', 'actor_acme_alice')
		`, childID, acmeTenant); err != nil {
			t.Fatalf("seed %s residual child membership: %v", tag, err)
		}
		return rootID, childID, grandchildID
	}

	// Case A: gc_deleted_root (root deleted, Bob has residual membership on child).
	delRootID, _, gcDelID := seedGrandchildChain("delroot")
	if _, err := env.pool.Exec(ctx, `
		UPDATE rooms
		SET deletion_started_at = now(), deletion_started_by_actor_id = 'actor_acme_alice',
		    deleted_at = now(), deleted_by_actor_id = 'actor_acme_alice'
		WHERE id = $1
	`, delRootID); err != nil {
		t.Fatalf("delete delRootID: %v", err)
	}
	gcDelTaskID := "wi_3404_gc_del_" + suffix
	gcDelTitle := "GC_DELETED_ROOT_SECRET_" + suffix
	seedPrivateTaskRow3135(t, env, gcDelTaskID, 934041, gcDelTitle, "actor_acme_alice", &sharedParent.ID, "open")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
		VALUES ($1, $2, 'origin', $3, 'actor_acme_alice')
	`, gcDelTaskID, acmeTenant, gcDelID); err != nil {
		t.Fatalf("link gcDelTaskID: %v", err)
	}

	// Case B: gc_departed_root (Bob departed from root, residual membership on child).
	depRootID, _, gcDepID := seedGrandchildChain("deproot")
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+depRootID+"/participation", map[string]any{
		"status": "left",
	}, "wi3404-bob-leave-deproot-"+suffix); st != http.StatusOK {
		t.Fatalf("bob leave depRootID status=%d body=%s", st, body)
	}
	gcDepTaskID := "wi_3404_gc_dep_" + suffix
	gcDepTitle := "GC_DEPARTED_ROOT_SECRET_" + suffix
	seedPrivateTaskRow3135(t, env, gcDepTaskID, 934042, gcDepTitle, "actor_acme_alice", &sharedParent.ID, "open")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
		VALUES ($1, $2, 'origin', $3, 'actor_acme_alice')
	`, gcDepTaskID, acmeTenant, gcDepID); err != nil {
		t.Fatalf("link gcDepTaskID: %v", err)
	}

	// Case C: Alice's /btw private side-chat task (even with residual room_members
	// row for Bob on the /btw room).
	btwRoomID := "rm_3404_wi_btw_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO rooms (
			id, tenant_id, name, created_by_actor_id,
			side_chat_of_room_id, side_chat_kind, owner_human_actor_id,
			memory_excluded, mute_notifications
		) VALUES (
			$1, $2, 'Alice BTW Task Cabin 3404', 'actor_acme_alice',
			$3, 'btw', 'actor_acme_alice', true, true
		)
	`, btwRoomID, acmeTenant, sharedRoomID); err != nil {
		t.Fatalf("seed btw room for task: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'owner', 'actor_acme_alice'),
		       ($1, $2, 'actor_acme_bob', 'member', 'actor_acme_alice')
	`, btwRoomID, acmeTenant); err != nil {
		t.Fatalf("seed btw room members: %v", err)
	}
	btwTaskID := "wi_3404_btw_" + suffix
	btwTitle := "BTW_PRIVATE_TASK_SECRET_" + suffix
	seedPrivateTaskRow3135(t, env, btwTaskID, 934043, btwTitle, "actor_acme_alice", &sharedParent.ID, "open")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
		VALUES ($1, $2, 'origin', $3, 'actor_acme_alice')
	`, btwTaskID, acmeTenant, btwRoomID); err != nil {
		t.Fatalf("link btwTaskID: %v", err)
	}

	// Case D (Benign Control): Active depth-1 thread under active sharedRoomID
	// where Bob IS actively participating.
	activeThreadID := "rm_3404_active_th_" + suffix
	activeRootMsgID := "msg_3404_active_root_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'active root', '[{"type":"text","text":"active root"}]'::jsonb)
	`, activeRootMsgID, acmeTenant, sharedRoomID); err != nil {
		t.Fatalf("seed activeRootMsgID: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Active Depth-1 Thread 3404', 'actor_acme_alice', $3, $4)
	`, activeThreadID, acmeTenant, sharedRoomID, activeRootMsgID); err != nil {
		t.Fatalf("seed activeThreadID: %v", err)
	}
	activeThreadTaskID := "wi_3404_active_th_" + suffix
	activeThreadTitle := "ACTIVE_DEPTH1_THREAD_TASK_" + suffix
	seedPrivateTaskRow3135(t, env, activeThreadTaskID, 934044, activeThreadTitle, "actor_acme_alice", &sharedParent.ID, "open")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
		VALUES ($1, $2, 'origin', $3, 'actor_acme_alice')
	`, activeThreadTaskID, acmeTenant, activeThreadID); err != nil {
		t.Fatalf("link activeThreadTaskID: %v", err)
	}

	// Assert ALL 7 surfaces deny Bob on gc_deleted_root, gc_departed_root, and /btw!
	forbiddenCases := []struct {
		name  string
		id    string
		title string
	}{
		{"gc_deleted_root", gcDelTaskID, gcDelTitle},
		{"gc_departed_root", gcDepTaskID, gcDepTitle},
		{"btw_private", btwTaskID, btwTitle},
	}

	for _, tc := range forbiddenCases {
		// 1. GET /v0/work-items/{id}
		if st, _, body := env.request(bob, http.MethodGet, "/v0/work-items/"+tc.id, nil, ""); st != http.StatusNotFound {
			t.Fatalf("P1-2 (%s): Bob GET /v0/work-items/%s status=%d want 404 body=%s", tc.name, tc.id, st, body)
		}
		// 2. PATCH /v0/work-items/{id}
		if st, _, body := env.request(bob, http.MethodPatch, "/v0/work-items/"+tc.id, map[string]any{
			"expected_version": 1, "title": "PWNED_" + tc.name,
		}, "wi3404-patch-"+tc.name+"-"+suffix); st != http.StatusNotFound {
			t.Fatalf("P1-2 (%s): Bob PATCH /v0/work-items/%s status=%d want 404 body=%s", tc.name, tc.id, st, body)
		}
		var dbTitle string
		if err := env.pool.QueryRow(ctx, `SELECT title FROM work_items WHERE id=$1`, tc.id).Scan(&dbTitle); err != nil || dbTitle != tc.title {
			t.Fatalf("P1-2 (%s): title mutated to %q want %q err=%v", tc.name, dbTitle, tc.title, err)
		}
		// 3. POST /v0/work-items/{id}/comments
		if st, _, body := env.request(bob, http.MethodPost, "/v0/work-items/"+tc.id+"/comments", map[string]any{
			"body":     "Unauthorized comment " + tc.name,
			"segments": []map[string]any{{"type": "text", "content": "Unauthorized comment " + tc.name}},
		}, "wi3404-cmt-"+tc.name+"-"+suffix); st != http.StatusNotFound {
			t.Fatalf("P1-2 (%s): Bob POST comment status=%d want 404 body=%s", tc.name, st, body)
		}
		if cmtCount := countRows(t, env, `SELECT count(*) FROM work_item_comments WHERE work_item_id=$1`, tc.id); cmtCount != 0 {
			t.Fatalf("P1-2 (%s): Bob created %d unauthorized comments", tc.name, cmtCount)
		}
		// 4. GET /v0/work-items/{id}/timeline
		if st, _, body := env.request(bob, http.MethodGet, "/v0/work-items/"+tc.id+"/timeline", nil, ""); st != http.StatusNotFound {
			t.Fatalf("P1-2 (%s): Bob GET timeline status=%d want 404 body=%s", tc.name, st, body)
		}
		// 6. CanAccountAccessWorkItemForRouting
		canRoute, err := queries.CanAccountAccessWorkItemForRouting(ctx, store.CanAccountAccessWorkItemForRoutingParams{
			AccountID: "account_bob", WorkItemID: tc.id, TenantID: acmeTenant,
		})
		if err != nil {
			t.Fatalf("CanAccountAccessWorkItemForRouting(%s): %v", tc.name, err)
		}
		if canRoute {
			t.Fatalf("P1-2 (%s): CanAccountAccessWorkItemForRouting returned true for Bob", tc.name)
		}
	}

	// 5. GET /v0/tenants/{tid}/work-items?kind=task
	st, _, listBody := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/work-items?kind=task&limit=100", nil, "")
	if st != http.StatusOK {
		t.Fatalf("Bob GET task list status=%d body=%s", st, listBody)
	}
	listRaw := string(listBody)
	for _, tc := range forbiddenCases {
		if strings.Contains(listRaw, tc.id) || strings.Contains(listRaw, tc.title) {
			t.Fatalf("P1-2 (%s): Bob task list leaked %s: %s", tc.name, tc.id, listRaw)
		}
	}
	if !strings.Contains(listRaw, activeThreadTaskID) {
		t.Fatalf("Benign control: Bob task list missing active depth-1 thread task %s: %s", activeThreadTaskID, listRaw)
	}

	// 7. GET /v0/work-items/{sharedParent} (child hierarchy) + ListVisibleWorkItemSummariesByIDsForHuman
	st, _, spBody := env.request(bob, http.MethodGet, "/v0/work-items/"+sharedParent.ID, nil, "")
	if st != http.StatusOK {
		t.Fatalf("Bob GET sharedParent status=%d body=%s", st, spBody)
	}
	spRaw := string(spBody)
	for _, tc := range forbiddenCases {
		if strings.Contains(spRaw, tc.id) || strings.Contains(spRaw, tc.title) {
			t.Fatalf("P1-2 (%s): Bob sharedParent leaked unauthorized child %s: %s", tc.name, tc.id, spRaw)
		}
	}
	if !strings.Contains(spRaw, activeThreadTaskID) {
		t.Fatalf("Benign control: Bob sharedParent missing active depth-1 thread child %s: %s", activeThreadTaskID, spRaw)
	}
	visSummaries, err := queries.ListVisibleWorkItemSummariesByIDsForHuman(ctx, store.ListVisibleWorkItemSummariesByIDsForHumanParams{
		TenantID:     acmeTenant,
		WorkItemIds:  []string{gcDelTaskID, gcDepTaskID, btwTaskID, activeThreadTaskID},
		HumanActorID: "actor_acme_bob",
	})
	if err != nil {
		t.Fatalf("ListVisibleWorkItemSummariesByIDsForHuman: %v", err)
	}
	if len(visSummaries) != 1 || visSummaries[0].ID != activeThreadTaskID {
		t.Fatalf("P1-2: ListVisibleWorkItemSummariesByIDsForHuman = %+v want only [%s]", visSummaries, activeThreadTaskID)
	}

	// Owner control: Alice gets 200 on GET and PATCH of her /btw task.
	if st, _, body := env.request(alice, http.MethodGet, "/v0/work-items/"+btwTaskID, nil, ""); st != http.StatusOK {
		t.Fatalf("Owner Alice GET btwTask status=%d want 200 body=%s", st, body)
	}
	if st, _, body := env.request(alice, http.MethodPatch, "/v0/work-items/"+btwTaskID, map[string]any{
		"expected_version": 1, "title": btwTitle + " Updated",
	}, "wi3404-alice-btw-patch-"+suffix); st != http.StatusOK {
		t.Fatalf("Owner Alice PATCH btwTask status=%d want 200 body=%s", st, body)
	}

	// Benign control: Bob gets 200 on active depth-1 thread task across all surfaces.
	if st, _, body := env.request(bob, http.MethodGet, "/v0/work-items/"+activeThreadTaskID, nil, ""); st != http.StatusOK {
		t.Fatalf("Benign control: Bob GET activeThreadTask status=%d want 200 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodGet, "/v0/work-items/"+activeThreadTaskID+"/timeline", nil, ""); st != http.StatusOK {
		t.Fatalf("Benign control: Bob GET activeThreadTask timeline status=%d want 200 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPost, "/v0/work-items/"+activeThreadTaskID+"/comments", map[string]any{
		"body":     "Legitimate comment on depth-1 thread task",
		"segments": []map[string]any{{"type": "text", "content": "Legitimate comment on depth-1 thread task"}},
	}, "wi3404-bob-active-cmt-"+suffix); st != http.StatusCreated {
		t.Fatalf("Benign control: Bob POST activeThreadTask comment status=%d want 201 body=%s", st, body)
	}
	if canRoute, err := queries.CanAccountAccessWorkItemForRouting(ctx, store.CanAccountAccessWorkItemForRoutingParams{
		AccountID: "account_bob", WorkItemID: activeThreadTaskID, TenantID: acmeTenant,
	}); err != nil || !canRoute {
		t.Fatalf("Benign control: Bob CanAccountAccessWorkItemForRouting(activeThreadTask) = (%v, %v), want (true, nil)", canRoute, err)
	}
}
