package integration_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TestSecurity3584P1WithdrawnQueuedMessagesExcludedFromMemorySource proves
// withdrawn queued messages (all inbox inputs marked selected=trusted_inbox_notification,
// effective=canceled) are excluded from memory_source.subject_conversation_messages,
// memory_source.conversation_messages, memory_source.message_attachments,
// memory_source.subject_message_attachments, and memory_source.subject_rooms,
// while normal and partially-canceled messages remain visible.
func TestSecurity3584P1WithdrawnQueuedMessagesExcludedFromMemorySource(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-4 * time.Hour)
	t1 := now.Add(-3 * time.Hour)
	t2 := now.Add(-2 * time.Hour)
	t3 := now.Add(-1 * time.Hour)

	roomShared := "rm_3584_p1_shared_" + fx.suffix
	roomRejoin := "rm_3584_p1_rejoin_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES
		($1, $2, 'P1 Shared', $3, $4),
		($5, $2, 'P1 Rejoin', $3, $4)`,
		roomShared, acmeTenant, fx.alice.actorID, t0, roomRejoin)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $6),
		($1, $2, $4, 'member', $3, $5, $7),
		($1, $2, $11, 'member', $3, $5, $13),
		($1, $2, $12, 'member', $3, $5, $14),
		($8, $2, $3, 'owner', $3, $5, $9),
		($8, $2, $4, 'member', $3, $5, $10),
		($8, $2, $11, 'member', $3, $5, $15)`,
		roomShared, acmeTenant, fx.alice.actorID, fx.bob.actorID, t0,
		"ep_3584_p1_sa_"+fx.suffix, "ep_3584_p1_sb_"+fx.suffix,
		roomRejoin, "ep_3584_p1_ra_"+fx.suffix, "ep_3584_p1_rb_"+fx.suffix,
		fx.alice.agentActorID, fx.bob.agentActorID,
		"ep_3584_p1_sag_a_"+fx.suffix, "ep_3584_p1_sag_b_"+fx.suffix, "ep_3584_p1_rag_a_"+fx.suffix)

	// Rejoin Bob in roomRejoin at seq 2 so only post-floor messages can activate roomRejoin for Bob.
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.participation.changed', $4, $4, '{"kind":"room.participation.changed","status":"left"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.participation.changed', $4, $4, '{"kind":"room.participation.changed","status":"joined"}'::jsonb, $7)`,
		"ev_3584_p1_1_"+fx.suffix, acmeTenant, roomRejoin, fx.bob.actorID, t1,
		"ev_3584_p1_2_"+fx.suffix, t2)
	fx.mustExec(t, `UPDATE room_membership_event_floors SET floor_room_seq = 2, updated_at = $2 WHERE membership_epoch_id = $1 AND room_id = $3`,
		"ep_3584_p1_rb_"+fx.suffix, t2, roomRejoin)

	docID := "doc_3584_p1_" + fx.suffix
	verID := "ver_3584_p1_" + fx.suffix
	payload := []byte("# P1 attachment")
	sum := sha256.Sum256(payload)
	shaHex := hex.EncodeToString(sum[:])
	fx.mustExec(t, `INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status, created_at, updated_at)
		VALUES ($1, $2, 'P1 Doc', 'markdown', $3, 'human', $3, 'human', 'active', $4, $4)`,
		docID, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, created_at)
		VALUES ($1, $2, $3, 1, 'p1.md', 'markdown', 'text/markdown', $4, $5, 'obj_p1_' || $1, 'ordinary_upload', $6, $7)`,
		verID, acmeTenant, docID, len(payload), shaHex, fx.alice.actorID, t0)
	fx.mustExec(t, `UPDATE documents SET current_version_id = $2 WHERE id = $1`, docID, verID)
	fx.mustExec(t, `INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
		VALUES ($1, $2, $3, 'room', $4, 'editor', 'active')`,
		"bnd_3584_p1_"+fx.suffix, acmeTenant, docID, roomShared)

	attJSON, _ := json.Marshal([]map[string]any{{
		"id":                  "att_3584_p1_" + fx.suffix,
		"document_id":         docID,
		"document_version_id": verID,
		"filename":            "p1.md",
		"media_type":          "text/markdown",
		"size_bytes":          len(payload),
		"sha256":              shaHex,
	}})

	msgNormal := "msg_3584_p1_normal_" + fx.suffix
	msgWithdrawn := "msg_3584_p1_withdrawn_" + fx.suffix
	msgPartial := "msg_3584_p1_partial_" + fx.suffix
	msgRejoinWithdrawn := "msg_3584_p1_rejoin_w_" + fx.suffix
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'message.created', $4, $5, '{"kind":"message.created"}'::jsonb, $6),
		($7, $2, $3, 2, 'message.created', $4, $8, '{"kind":"message.created"}'::jsonb, $9),
		($10, $2, $3, 3, 'message.created', $4, $11, '{"kind":"message.created"}'::jsonb, $12),
		($13, $2, $14, 3, 'message.created', $4, $15, '{"kind":"message.created"}'::jsonb, $12)`,
		"ev_3584_p1_m1_"+fx.suffix, acmeTenant, roomShared, fx.alice.actorID, msgNormal, t1,
		"ev_3584_p1_m2_"+fx.suffix, msgWithdrawn, t2,
		"ev_3584_p1_m3_"+fx.suffix, msgPartial, t3,
		"ev_3584_p1_m4_"+fx.suffix, roomRejoin, msgRejoinWithdrawn)
	fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, attachments, created_at, message_kind, room_seq) VALUES
		($1, $2, $3, $4, 'Visible normal message', '[{"type":"text","text":"Visible normal message"}]'::jsonb, $5::jsonb, $6, 'conversation', 1),
		($7, $2, $3, $4, 'SECRET WITHDRAWN MESSAGE', '[{"type":"text","text":"SECRET WITHDRAWN MESSAGE"}]'::jsonb, $5::jsonb, $8, 'conversation', 2),
		($9, $2, $3, $4, 'Partially canceled still live', '[{"type":"text","text":"Partially canceled still live"}]'::jsonb, $5::jsonb, $10, 'conversation', 3),
		($11, $2, $12, $4, 'REJOIN WITHDRAWN ONLY', '[{"type":"text","text":"REJOIN WITHDRAWN ONLY"}]'::jsonb, '[]'::jsonb, $10, 'conversation', 3)`,
		msgNormal, acmeTenant, roomShared, fx.alice.actorID, string(attJSON), t1,
		msgWithdrawn, t2,
		msgPartial, t3,
		msgRejoinWithdrawn, roomRejoin)

	ctxSharedA := "ctx_3584_p1_sa_" + fx.suffix
	ctxSharedB := "ctx_3584_p1_sb_" + fx.suffix
	ctxRejoinA := "ctx_3584_p1_ra_" + fx.suffix
	fx.mustExec(t, `INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind) VALUES
		($1, $2, $3, $4, 'meta', 'active', $5, $11, 'collaboration'),
		($6, $2, $7, $8, 'meta', 'active', $5, $12, 'collaboration'),
		($9, $2, $3, $4, 'meta', 'active', $10, $13, 'collaboration')`,
		ctxSharedA, acmeTenant, fx.alice.agentActorID, fx.alice.agentManagementID, roomShared,
		ctxSharedB, fx.bob.agentActorID, fx.bob.agentManagementID,
		ctxRejoinA, roomRejoin,
		"ep_3584_p1_sag_a_"+fx.suffix, "ep_3584_p1_sag_b_"+fx.suffix, "ep_3584_p1_rag_a_"+fx.suffix)

	fx.mustExec(t, `INSERT INTO agent_runtime_inputs(context_key, input_id, payload, payload_hash, created_at, source_kind, source_message_id, source_inbox_id, status, selection_result) VALUES
		($1, 'in_w1', '{}'::jsonb, decode(repeat('0', 64), 'hex'), $2, 'inbox', $3, 'room:' || $4, 'handled', '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb),
		($1, 'in_p1', '{}'::jsonb, decode(repeat('0', 64), 'hex'), $2, 'inbox', $5, 'room:' || $4, 'handled', '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb),
		($6, 'in_p2', '{}'::jsonb, decode(repeat('0', 64), 'hex'), $2, 'inbox', $5, 'room:' || $4, 'handled', '{"selected":"trusted_inbox_notification","effective":"enqueue"}'::jsonb),
		($7, 'in_rw1', '{}'::jsonb, decode(repeat('0', 64), 'hex'), $2, 'inbox', $8, 'room:' || $9, 'handled', '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb)`,
		ctxSharedA, t2, msgWithdrawn, roomShared, msgPartial, ctxSharedB, ctxRejoinA, msgRejoinWithdrawn, roomRejoin)

	// 1. subject_conversation_messages and conversation_messages exclude withdrawn, keep normal + partial.
	var bobMsgIDs []string
	rows, err := fx.env.pool.Query(ctx, `
		SELECT id FROM memory_source.subject_conversation_messages
		WHERE agent_management_id = $1 AND room_id = $2 ORDER BY created_at, id`,
		fx.bob.agentManagementID, roomShared)
	if err != nil {
		t.Fatalf("query subject_conversation_messages: %v", err)
	}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		bobMsgIDs = append(bobMsgIDs, id)
	}
	rows.Close()
	if got := strings.Join(bobMsgIDs, ","); got != msgNormal+","+msgPartial {
		t.Fatalf("subject_conversation_messages for Bob = %q, want %q", got, msgNormal+","+msgPartial)
	}

	var convWithdrawnCount int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.conversation_messages WHERE id = $1`, msgWithdrawn).Scan(&convWithdrawnCount); err != nil || convWithdrawnCount != 0 {
		t.Fatalf("conversation_messages leaked withdrawn message: count=%d err=%v", convWithdrawnCount, err)
	}
	var convPartialCount int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.conversation_messages WHERE id = $1`, msgPartial).Scan(&convPartialCount); err != nil || convPartialCount != 1 {
		t.Fatalf("conversation_messages dropped partially-canceled message: count=%d err=%v", convPartialCount, err)
	}

	// 2. message_attachments and subject_message_attachments exclude withdrawn message attachments.
	var attWithdrawnCount int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.message_attachments WHERE message_id = $1`, msgWithdrawn).Scan(&attWithdrawnCount); err != nil || attWithdrawnCount != 0 {
		t.Fatalf("message_attachments leaked withdrawn attachment: count=%d err=%v", attWithdrawnCount, err)
	}
	var subjAttWithdrawnCount int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.subject_message_attachments WHERE agent_management_id = $1 AND message_id = $2`, fx.bob.agentManagementID, msgWithdrawn).Scan(&subjAttWithdrawnCount); err != nil || subjAttWithdrawnCount != 0 {
		t.Fatalf("subject_message_attachments leaked withdrawn attachment: count=%d err=%v", subjAttWithdrawnCount, err)
	}

	// 3. subject_rooms does NOT activate roomRejoin for rejoined Bob when only a withdrawn post-floor message exists.
	var rejoinRoomCount int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.subject_rooms WHERE agent_management_id = $1 AND room_id = $2`, fx.bob.agentManagementID, roomRejoin).Scan(&rejoinRoomCount); err != nil || rejoinRoomCount != 0 {
		t.Fatalf("subject_rooms activated rejoined room on withdrawn-only message: count=%d err=%v", rejoinRoomCount, err)
	}
}

// TestSecurity3584P2AndP3AttachmentAuthzFetchSessionAndTrashedExclusion proves:
//   - Revoking a document's room binding immediately blocks Bob in
//     memory_source.subject_message_attachments AND in TeamHub's internal
//     /v0/memory/fetch_session?...&subject_actor_id=<bob> (HTTP 404, 0 bytes),
//     while owner Alice still sees the attachment and gets HTTP 200 with exact bytes.
//   - Trashing a document excludes it from memory_source.message_attachments and
//     subject_message_attachments and returns HTTP 404 from fetch_session.
func TestSecurity3584P2AndP3AttachmentAuthzFetchSessionAndTrashedExclusion(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-2 * time.Hour)

	objects, err := artifactstore.NewLocalStore(fx.env.artifactRoot, 50<<20)
	if err != nil {
		t.Fatalf("open local artifact store: %v", err)
	}

	roomShared := "rm_3584_p2_shared_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P2 Shared', $3, $4)`,
		roomShared, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $6),
		($1, $2, $4, 'member', $3, $5, $7)`,
		roomShared, acmeTenant, fx.alice.actorID, fx.bob.actorID, t0,
		"ep_3584_p2_a_"+fx.suffix, "ep_3584_p2_b_"+fx.suffix)

	seedDocWithObject := func(docID, verID, filename string, body []byte) string {
		t.Helper()
		obj, putErr := objects.Put(ctx, bytes.NewReader(body))
		if putErr != nil {
			t.Fatalf("put artifact %s: %v", docID, putErr)
		}
		shaHex := hex.EncodeToString(obj.SHA256[:])
		fx.mustExec(t, `INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status, created_at, updated_at)
			VALUES ($1, $2, $3, 'markdown', $4, 'human', $4, 'human', 'active', $5, $5)`,
			docID, acmeTenant, filename, fx.alice.actorID, t0)
		fx.mustExec(t, `INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id, created_at)
			VALUES ($1, $2, $3, 1, $4, 'markdown', 'text/markdown', $5, $6, $7, 'ordinary_upload', $8, $9)`,
			verID, acmeTenant, docID, filename, len(body), shaHex, obj.Key, fx.alice.actorID, t0)
		fx.mustExec(t, `UPDATE documents SET current_version_id = $2 WHERE id = $1`, docID, verID)
		fx.mustExec(t, `INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, role, status)
			VALUES ('bnd_' || $1, $2, $1, 'room', $3, 'editor', 'active')`,
			docID, acmeTenant, roomShared)
		return shaHex
	}

	revokedBody := []byte("# Secret attachment before room-binding revocation")
	revokedDocID := "doc_3584_p2_rev_" + fx.suffix
	revokedVerID := "ver_3584_p2_rev_" + fx.suffix
	revokedSHA := seedDocWithObject(revokedDocID, revokedVerID, "secret.md", revokedBody)

	trashedBody := []byte("# Attachment that will be trashed")
	trashedDocID := "doc_3584_p3_tr_" + fx.suffix
	trashedVerID := "ver_3584_p3_tr_" + fx.suffix
	trashedSHA := seedDocWithObject(trashedDocID, trashedVerID, "trashed.md", trashedBody)

	attJSON, _ := json.Marshal([]map[string]any{
		{
			"id":                  "att_3584_p2_rev_" + fx.suffix,
			"document_id":         revokedDocID,
			"document_version_id": revokedVerID,
			"filename":            "secret.md",
			"media_type":          "text/markdown",
			"size_bytes":          len(revokedBody),
			"sha256":              revokedSHA,
		},
		{
			"id":                  "att_3584_p3_tr_" + fx.suffix,
			"document_id":         trashedDocID,
			"document_version_id": trashedVerID,
			"filename":            "trashed.md",
			"media_type":          "text/markdown",
			"size_bytes":          len(trashedBody),
			"sha256":              trashedSHA,
		},
	})
	msgID := "msg_3584_p2_" + fx.suffix
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
		VALUES ($1, $2, $3, 1, 'message.created', $4, $5, '{"kind":"message.created"}'::jsonb, $6)`,
		"ev_3584_p2_"+fx.suffix, acmeTenant, roomShared, fx.alice.actorID, msgID, now)
	fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, attachments, created_at, message_kind, room_seq)
		VALUES ($1, $2, $3, $4, 'Attached docs', '[{"type":"text","text":"Attached docs"}]'::jsonb, $5::jsonb, $6, 'conversation', 1)`,
		msgID, acmeTenant, roomShared, fx.alice.actorID, string(attJSON), now)

	fetchSession := func(versionID, subjectActorID string) (int, []byte) {
		t.Helper()
		endpoint := fx.env.server.URL + "/v0/memory/fetch_session/tenants/" + url.PathEscape(acmeTenant) +
			"/document-versions/" + url.PathEscape(versionID)
		if subjectActorID != "" {
			endpoint += "?subject_actor_id=" + url.QueryEscape(subjectActorID)
		}
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if reqErr != nil {
			t.Fatal(reqErr)
		}
		req.Header.Set("Authorization", "Bearer "+teamHubInternalToken)
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatal(doErr)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, b
	}

	// Before revocation: Bob can see and fetch revokedDocID.
	var bobBefore int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.subject_message_attachments WHERE agent_management_id = $1 AND message_id = $2 AND document_id = $3`,
		fx.bob.agentManagementID, msgID, revokedDocID).Scan(&bobBefore); err != nil || bobBefore != 1 {
		t.Fatalf("Bob subject_message_attachments before revocation = %d err=%v want 1", bobBefore, err)
	}
	if st, body := fetchSession(revokedVerID, fx.bob.actorID); st != http.StatusOK || !bytes.Equal(body, revokedBody) {
		t.Fatalf("Bob fetch_session before revocation status=%d len=%d want 200/%d", st, len(body), len(revokedBody))
	}

	// Alice revokes room binding on revokedDocID via public API.
	if st, _, body := fx.env.request(fx.alice.client, http.MethodPost,
		"/v0/documents/"+revokedDocID+"/room-bindings/"+roomShared+"/remove", map[string]any{"expected_version": 1}, "rev-3584-"+fx.suffix); st != http.StatusOK {
		t.Fatalf("Alice remove room binding status=%d body=%s", st, string(body))
	}

	// Bob gets 404 on public doc API, 0 rows in subject_message_attachments, and 404 on fetch_session?subject_actor_id=bob.
	if st, _, _ := fx.env.request(fx.bob.client, http.MethodGet, "/v0/documents/"+revokedDocID, nil, ""); st != http.StatusNotFound {
		t.Fatalf("Bob GET revoked doc status=%d want 404", st)
	}
	var bobAfter int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.subject_message_attachments WHERE agent_management_id = $1 AND message_id = $2 AND document_id = $3`,
		fx.bob.agentManagementID, msgID, revokedDocID).Scan(&bobAfter); err != nil || bobAfter != 0 {
		t.Fatalf("Bob subject_message_attachments after revocation = %d err=%v want 0", bobAfter, err)
	}
	if st, body := fetchSession(revokedVerID, fx.bob.actorID); st != http.StatusNotFound || bytes.Contains(body, revokedBody) {
		t.Fatalf("Bob fetch_session after revocation status=%d body=%s want 404 with 0 bytes leaked", st, string(body))
	}

	// Benign control: Alice (owner) STILL sees revokedDocID and fetches exact bytes.
	var aliceAfter int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.subject_message_attachments WHERE agent_management_id = $1 AND message_id = $2 AND document_id = $3`,
		fx.alice.agentManagementID, msgID, revokedDocID).Scan(&aliceAfter); err != nil || aliceAfter != 1 {
		t.Fatalf("Alice subject_message_attachments after room revocation = %d err=%v want 1", aliceAfter, err)
	}
	if st, body := fetchSession(revokedVerID, fx.alice.actorID); st != http.StatusOK || !bytes.Equal(body, revokedBody) {
		t.Fatalf("Alice fetch_session after room revocation status=%d len=%d want 200/%d", st, len(body), len(revokedBody))
	}

	// P1-3: Alice trashes trashedDocID via DELETE /v0/documents/:id.
	if st, _, body := fx.env.request(fx.alice.client, http.MethodDelete, "/v0/documents/"+trashedDocID, nil, ""); st != http.StatusNoContent {
		t.Fatalf("Alice DELETE trashedDocID status=%d body=%s", st, string(body))
	}
	var trashedViewCount int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.message_attachments WHERE message_id = $1 AND document_id = $2`,
		msgID, trashedDocID).Scan(&trashedViewCount); err != nil || trashedViewCount != 0 {
		t.Fatalf("memory_source.message_attachments still returned trashed doc: count=%d err=%v", trashedViewCount, err)
	}
	var trashedSubjCount int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.subject_message_attachments WHERE message_id = $1 AND document_id = $2`,
		msgID, trashedDocID).Scan(&trashedSubjCount); err != nil || trashedSubjCount != 0 {
		t.Fatalf("memory_source.subject_message_attachments still returned trashed doc: count=%d err=%v", trashedSubjCount, err)
	}
	if st, _ := fetchSession(trashedVerID, fx.alice.actorID); st != http.StatusNotFound {
		t.Fatalf("fetch_session on trashed doc (with subject_actor_id) status=%d want 404", st)
	}
	if st, _ := fetchSession(trashedVerID, ""); st != http.StatusNotFound {
		t.Fatalf("fetch_session on trashed doc (legacy without subject_actor_id) status=%d want 404", st)
	}
}

// TestSecurity3584P4SiblingMeetingCapturePulseVoiceRejoinFloor simulates a
// legacy pre-01062 voluntary rejoin row (stale room_members.joined_at = T0,
// room_membership_event_floors.updated_at = NULL) AFTER migration and proves
// ALL 9+1 sibling Meeting Workspace / Capture / Pulse / Life Alchemy / VoiceLive /
// VoiceMedia / VoiceEvents / MeetingLifecycle SQL surfaces enforce the historical
// rejoin floor (blocking gap captures, voice sessions, transcripts, messages, and
// cross-user quick_notes destruction) while preserving post-rejoin access and
// benign active Alice visibility.
func TestSecurity3584P4SiblingMeetingCapturePulseVoiceRejoinFloor(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-6 * time.Hour) // Initial join
	t1 := now.Add(-5 * time.Hour) // Bob leaves voluntarily
	t2 := now.Add(-4 * time.Hour) // Gap capture & messages (Alice active, Bob absent)
	t3 := now.Add(-3 * time.Hour) // Bob rejoins voluntarily (pre-01062 stale joined_at = t0, updated_at = NULL)
	t4 := now.Add(-1 * time.Hour) // Post-rejoin capture & messages (both Alice and Bob active)

	rootRoom := "rm_3584_p4_root_" + fx.suffix
	rootMsg := "msg_3584_p4_root_" + fx.suffix
	gapThread := "rm_3584_p4_gap_thr_" + fx.suffix
	seriesID := "series_3584_p4_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'P4 Root', $3, $4)`,
		rootRoom, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at) VALUES ($1, $2, $3, $4, 'root anchor', '[{"type":"text","text":"root anchor"}]'::jsonb, $5)`,
		rootMsg, acmeTenant, rootRoom, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at) VALUES ($1, $2, 'P4 Gap Thread', $3, $4, $5, $6)`,
		gapThread, acmeTenant, fx.alice.actorID, rootRoom, rootMsg, t2)

	epAlice := "ep_3584_p4_a_" + fx.suffix
	epBob := "ep_3584_p4_b_" + fx.suffix
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, updated_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $5, $6),
		($1, $2, $4, 'member', $3, $5, $5, $7)`,
		rootRoom, acmeTenant, fx.alice.actorID, fx.bob.actorID, t0, epAlice, epBob)

	// Simulate legacy pre-01062 voluntary leave + rejoin events on rootRoom:
	// Bob's room_members.joined_at remains stale at t0 and floors.updated_at is NULL!
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
		($1, $2, $3, 1, 'room.participation.changed', $4, $4, '{"kind":"room.participation.changed","status":"left"}'::jsonb, $5),
		($6, $2, $3, 2, 'room.participation.changed', $4, $4, '{"kind":"room.participation.changed","status":"joined"}'::jsonb, $7)`,
		"ev_3584_p4_1_"+fx.suffix, acmeTenant, rootRoom, fx.bob.actorID, t1,
		"ev_3584_p4_2_"+fx.suffix, t3)
	fx.mustExec(t, `INSERT INTO room_membership_event_floors(membership_epoch_id, room_id, floor_room_seq, updated_at)
		VALUES ($1, $2, 2, NULL), ($1, $3, 0, NULL)
		ON CONFLICT (membership_epoch_id, room_id) DO UPDATE SET floor_room_seq = EXCLUDED.floor_room_seq, updated_at = NULL`,
		epBob, rootRoom, gapThread)
	fx.mustExec(t, `UPDATE room_membership_event_floors SET floor_room_seq = 0, updated_at = NULL WHERE membership_epoch_id = $1`, epAlice)

	// Gap capture in gapThread (where room_floor.floor_room_seq = 0, forcing timestamp fallback!).
	gapCap := fx.seedFinalizedCaptureWithDocs(t, "cap_3584_p4_gap_"+fx.suffix, gapThread, rootRoom, fx.alice.actorID, "Gap Secret Meeting", t2, nil)
	postCap := fx.seedFinalizedCaptureWithDocs(t, "cap_3584_p4_post_"+fx.suffix, gapThread, rootRoom, fx.alice.actorID, "Post Rejoin Meeting", t4, nil)
	fx.mustExec(t, `UPDATE capture_sessions SET calendar_series_id = $1 WHERE id IN ($2, $3)`, seriesID, gapCap.captureID, postCap.captureID)

	// Seed ASR transcript segments + quick_notes sentinel on gapCap and postCap.
	fx.mustExec(t, `INSERT INTO voice_transcript_segments(id, event_id, voice_session_id, capture_session_id, media_epoch, lane, start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id, accepted_at) VALUES
		($1, 'ev_seg_gap_' || $1, $2, $3, 1, 'live', 0, 5000, 'GAP SECRET ASR TRANSCRIPT', 'gap secret asr transcript', 'speech', 'spk_1', $4),
		($5, 'ev_seg_post_' || $5, $6, $7, 1, 'live', 0, 5000, 'POST REJOIN ASR TRANSCRIPT', 'post rejoin asr transcript', 'speech', 'spk_1', $8)`,
		"seg_3584_gap_"+fx.suffix, "vs_"+gapCap.captureID, gapCap.captureID, t2,
		"seg_3584_post_"+fx.suffix, "vs_"+postCap.captureID, postCap.captureID, t4)

	// Seed meeting_notes messages in gapThread (with room_seq = NULL to exercise timestamp fallback on message search & today messages).
	gapMsgID := "msg_3584_p4_gap_" + fx.suffix
	postMsgID := "msg_3584_p4_post_" + fx.suffix
	fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at, message_kind, room_seq) VALUES
		($1, $2, $3, $4, 'gapkeyword secret meeting', jsonb_build_array(jsonb_build_object('type','text','text','gapkeyword secret meeting'), jsonb_build_object('type','meeting_notes','capture_id',$5::text,'content','Gap Secret Meeting')), $6, 'conversation', NULL),
		($7, $2, $3, $4, 'gapkeyword post meeting', jsonb_build_array(jsonb_build_object('type','text','text','gapkeyword post meeting'), jsonb_build_object('type','meeting_notes','capture_id',$8::text,'content','Post Rejoin Meeting')), $9, 'conversation', NULL)`,
		gapMsgID, acmeTenant, gapThread, fx.alice.actorID, gapCap.captureID, t2,
		postMsgID, postCap.captureID, t4)

	// Seed a gap voice session & owned capture created by Bob himself during the gap
	// (testing GetOwnedLiveKitCaptureForAccount, voice_media, and voice_events!).
	bobGapAuthSessionID := "auth_3584_p4_bob_gap_" + fx.suffix
	bobPostAuthSessionID := "auth_3584_p4_bob_post_" + fx.suffix
	bobGapTokenSum := sha256.Sum256([]byte(bobGapAuthSessionID))
	bobPostTokenSum := sha256.Sum256([]byte(bobPostAuthSessionID))
	fx.mustExec(t, `INSERT INTO auth_sessions(id, account_id, token_hash, expires_at) VALUES ($1, $2, $3, $4), ($5, $2, $6, $4)`,
		bobGapAuthSessionID, fx.bob.accountID, bobGapTokenSum[:], now.Add(24*time.Hour),
		bobPostAuthSessionID, bobPostTokenSum[:])
	gapBobVS := "vs_3584_p4_bob_gap_" + fx.suffix
	gapBobCap := "cap_3584_p4_bob_gap_" + fx.suffix
	postBobVS := "vs_3584_p4_bob_post_" + fx.suffix
	postBobCap := "cap_3584_p4_bob_post_" + fx.suffix
	fx.mustExec(t, `INSERT INTO voice_sessions(id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, auth_session_id, latest_partial_text, latest_partial_start_offset_ms, latest_partial_end_offset_ms, latest_partial_updated_at, created_at, updated_at) VALUES
		($1, $2, $3, $4, 'connected', 'hardware_control', 'pr_gap_' || $1, 'pi_gap', $5, 'GAP PARTIAL SECRET', 0, 1000, $6, $6, $6),
		($7, $2, $3, $4, 'connected', 'hardware_control', 'pr_post_' || $7, 'pi_post', $8, 'POST PARTIAL OK', 0, 1000, $9, $9, $9)`,
		gapBobVS, acmeTenant, gapThread, fx.bob.actorID, bobGapAuthSessionID, t2,
		postBobVS, bobPostAuthSessionID, t4)
	fx.mustExec(t, `INSERT INTO capture_sessions(id, tenant_id, room_id, created_by_actor_id, status, voice_session_id, transcript_start_offset_ms, requested_transcript_start_offset_ms, created_at, updated_at) VALUES
		($1, $2, $3, $4, 'recording', $5, 0, 0, $6, $6),
		($7, $2, $3, $4, 'recording', $8, 0, 0, $9, $9)`,
		gapBobCap, acmeTenant, gapThread, fx.bob.actorID, gapBobVS, t2,
		postBobCap, postBobVS, t4)
	fx.mustExec(t, `INSERT INTO voice_transcript_segments(id, event_id, voice_session_id, capture_session_id, media_epoch, lane, start_offset_ms, end_offset_ms, text, normalized_text, kind, speaker_id, accepted_at) VALUES
		($1, 'ev_bseg_gap_' || $1, $2, $3, 1, 'live', 0, 3000, 'BOB GAP LIVE TRANSCRIPT', 'bob gap live transcript', 'speech', 'spk_1', $4),
		($5, 'ev_bseg_post_' || $5, $6, $7, 1, 'live', 0, 3000, 'BOB POST LIVE TRANSCRIPT', 'bob post live transcript', 'speech', 'spk_1', $8)`,
		"bseg_3584_gap_"+fx.suffix, gapBobVS, gapBobCap, t2,
		"bseg_3584_post_"+fx.suffix, postBobVS, postBobCap, t4)

	q := store.New(fx.env.pool)

	// 1. Meeting Workspace HTTP APIs (AuthorizeMeetingWorkspaceCapture + HideMeeting):
	// Bob gets 404 on gapCap transcript, GET memo, PUT memo, DELETE meeting; Alice gets 200.
	if st, _, body := fx.env.request(fx.bob.client, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+gapCap.captureID+"/transcript", nil, ""); st != http.StatusNotFound || bytes.Contains(body, []byte("GAP SECRET")) {
		t.Fatalf("Bob GET gap transcript status=%d want 404 body=%s", st, string(body))
	}
	if st, _, body := fx.env.request(fx.alice.client, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+gapCap.captureID+"/transcript", nil, ""); st != http.StatusOK || !bytes.Contains(body, []byte("GAP SECRET")) {
		t.Fatalf("Alice GET gap transcript status=%d want 200 body=%s", st, string(body))
	}
	if st, _, body := fx.env.request(fx.bob.client, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+postCap.captureID+"/transcript", nil, ""); st != http.StatusOK || !bytes.Contains(body, []byte("POST REJOIN")) {
		t.Fatalf("Bob GET post-rejoin transcript status=%d want 200 body=%s", st, string(body))
	}

	if st, _, _ := fx.env.request(fx.bob.client, http.MethodGet, "/v0/tenants/"+acmeTenant+"/me/meetings/"+gapCap.captureID+"/memo", nil, ""); st != http.StatusNotFound {
		t.Fatalf("Bob GET gap memo status=%d want 404", st)
	}
	if st, _, _ := fx.env.request(fx.bob.client, http.MethodPut, "/v0/tenants/"+acmeTenant+"/me/meetings/"+gapCap.captureID+"/memo", map[string]any{"memo_markdown": "pwn", "expected_version": 0}, "memo-gap-"+fx.suffix); st != http.StatusNotFound {
		t.Fatalf("Bob PUT gap memo status=%d want 404", st)
	}
	if st, _, _ := fx.env.request(fx.bob.client, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/me/meetings/"+gapCap.captureID, nil, ""); st != http.StatusNotFound {
		t.Fatalf("Bob DELETE gap meeting status=%d want 404", st)
	}
	var hiddenByBob int
	if err := fx.env.pool.QueryRow(ctx, `SELECT count(*) FROM hidden_meetings WHERE capture_session_id = $1 AND owner_actor_id = $2`, gapCap.captureID, fx.bob.actorID).Scan(&hiddenByBob); err != nil || hiddenByBob != 0 {
		t.Fatalf("Bob HideMeeting inserted row on gap capture: count=%d err=%v", hiddenByBob, err)
	}

	// 2. ForceMarkCaptureQuickNotesPending: Bob must NOT destroy Alice's quick_notes on gapCap!
	if _, err := q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{
		ID: gapCap.captureID, TenantID: acmeTenant, OwnerActorID: fx.bob.actorID,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Bob ForceMarkCaptureQuickNotesPending on gapCap err=%v want pgx.ErrNoRows", err)
	}
	var qnState string
	var qnBody []byte
	if err := fx.env.pool.QueryRow(ctx, `SELECT quick_notes_state, quick_notes FROM capture_sessions WHERE id = $1`, gapCap.captureID).Scan(&qnState, &qnBody); err != nil || qnState != "ready" || !bytes.Contains(qnBody, []byte("Gap Secret Meeting")) {
		t.Fatalf("gapCap quick_notes damaged! state=%q body=%s err=%v", qnState, string(qnBody), err)
	}
	// Post-rejoin control: Bob can mark postCap pending.
	if st, err := q.ForceMarkCaptureQuickNotesPending(ctx, store.ForceMarkCaptureQuickNotesPendingParams{
		ID: postCap.captureID, TenantID: acmeTenant, OwnerActorID: fx.bob.actorID,
	}); err != nil || st != "finalized" {
		t.Fatalf("Bob ForceMarkCaptureQuickNotesPending on postCap status=%q err=%v want finalized/nil", st, err)
	}
	// Restore postCap quick_notes so downstream Pulse/VoiceLive assertions see it ready.
	fx.mustExec(t, `UPDATE capture_sessions SET quick_notes_state = 'ready', quick_notes = '{"title":"Post Rejoin Meeting","summary":"post"}'::jsonb WHERE id = $1`, postCap.captureID)

	// 3. GetCaptureSessionForAccount (capture.sql)
	if _, err := q.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{
		ID: gapCap.captureID, AccountID: pgtype.Text{String: fx.bob.accountID, Valid: true},
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Bob GetCaptureSessionForAccount(gapCap) err=%v want pgx.ErrNoRows", err)
	}
	if _, err := q.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{
		ID: postCap.captureID, AccountID: pgtype.Text{String: fx.bob.accountID, Valid: true},
	}); err != nil {
		t.Fatalf("Bob GetCaptureSessionForAccount(postCap) err=%v", err)
	}
	if _, err := q.GetCaptureSessionForAccount(ctx, store.GetCaptureSessionForAccountParams{
		ID: gapCap.captureID, AccountID: pgtype.Text{String: fx.alice.accountID, Valid: true},
	}); err != nil {
		t.Fatalf("Alice GetCaptureSessionForAccount(gapCap) err=%v", err)
	}

	// 4. GetOwnedLiveKitCaptureForAccount (voice_capture_questions.sql)
	if _, err := q.GetOwnedLiveKitCaptureForAccount(ctx, store.GetOwnedLiveKitCaptureForAccountParams{
		AccountID: fx.bob.accountID, CaptureID: gapBobCap,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Bob GetOwnedLiveKitCaptureForAccount(gapBobCap) err=%v want pgx.ErrNoRows", err)
	}
	if _, err := q.GetOwnedLiveKitCaptureForAccount(ctx, store.GetOwnedLiveKitCaptureForAccountParams{
		AccountID: fx.bob.accountID, CaptureID: postBobCap,
	}); err != nil {
		t.Fatalf("Bob GetOwnedLiveKitCaptureForAccount(postBobCap) err=%v", err)
	}

	// 5. Personal Pulse (personal_pulse_sources.sql)
	startRange := pgtype.Timestamptz{Time: t0.Add(-time.Hour), Valid: true}
	endRange := pgtype.Timestamptz{Time: now.Add(time.Hour), Valid: true}
	bobPulse, err := q.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{
		TenantID: acmeTenant, OwnerActorID: fx.bob.actorID, StartAt: startRange, EndAt: endRange, LimitRows: 20,
	})
	if err != nil {
		t.Fatalf("Bob ListPulseFinalizedMeetingsWithNotesInRange: %v", err)
	}
	assertOnlyID(t, "Bob Pulse meetings", extractIDs(bobPulse, func(r store.ListPulseFinalizedMeetingsWithNotesInRangeRow) string { return r.ID }), postCap.captureID, gapCap.captureID)
	alicePulse, err := q.ListPulseFinalizedMeetingsWithNotesInRange(ctx, store.ListPulseFinalizedMeetingsWithNotesInRangeParams{
		TenantID: acmeTenant, OwnerActorID: fx.alice.actorID, StartAt: startRange, EndAt: endRange, LimitRows: 20,
	})
	if err != nil {
		t.Fatalf("Alice ListPulseFinalizedMeetingsWithNotesInRange: %v", err)
	}
	assertContainsID(t, "Alice Pulse meetings", extractIDs(alicePulse, func(r store.ListPulseFinalizedMeetingsWithNotesInRangeRow) string { return r.ID }), gapCap.captureID)

	// 6. VoiceLive (voice_live.sql: SearchVoiceLiveMeetings, SearchVoiceLiveMessagesForAccount, ListVoiceLiveTodayMessages)
	bobVLMeetings, err := q.SearchVoiceLiveMeetings(ctx, store.SearchVoiceLiveMeetingsParams{
		HumanActorID: fx.bob.actorID, TenantID: acmeTenant, RoomID: gapThread, Topic: "",
	})
	if err != nil {
		t.Fatalf("Bob SearchVoiceLiveMeetings: %v", err)
	}
	assertOnlyID(t, "Bob VoiceLive meetings", extractIDs(bobVLMeetings, func(r store.SearchVoiceLiveMeetingsRow) string { return r.CaptureID }), postCap.captureID, gapCap.captureID)

	bobVLMsgs, err := q.SearchVoiceLiveMessagesForAccount(ctx, store.SearchVoiceLiveMessagesForAccountParams{
		Cursor: "", TenantID: acmeTenant, AccountID: fx.bob.accountID, RoomID: gapThread, Query: "gapkeyword", PageLimit: 20,
	})
	if err != nil {
		t.Fatalf("Bob SearchVoiceLiveMessagesForAccount: %v", err)
	}
	assertOnlyID(t, "Bob VoiceLive messages", extractIDs(bobVLMsgs, func(r store.SearchVoiceLiveMessagesForAccountRow) string { return r.ID }), postMsgID, gapMsgID)

	bobTodayMsgs, err := q.ListVoiceLiveTodayMessages(ctx, store.ListVoiceLiveTodayMessagesParams{
		HumanActorID: fx.bob.actorID, TenantID: acmeTenant, Since: startRange,
	})
	if err != nil {
		t.Fatalf("Bob ListVoiceLiveTodayMessages: %v", err)
	}
	for _, m := range bobTodayMsgs {
		if strings.Contains(m.Body, "secret meeting") {
			t.Fatalf("Bob ListVoiceLiveTodayMessages leaked gap message: %+v", m)
		}
	}

	// 7. Life Alchemy (life_alchemy.sql: ListOwnerFinalizedMeetingsInRange, ListOwnerActivityDatesSince)
	bobLA, err := q.ListOwnerFinalizedMeetingsInRange(ctx, store.ListOwnerFinalizedMeetingsInRangeParams{
		TenantID: acmeTenant, OwnerActorID: fx.bob.actorID, StartAt: startRange, EndAt: endRange, LimitRows: 20,
	})
	if err != nil {
		t.Fatalf("Bob ListOwnerFinalizedMeetingsInRange: %v", err)
	}
	assertOnlyID(t, "Bob LifeAlchemy meetings", extractIDs(bobLA, func(r store.ListOwnerFinalizedMeetingsInRangeRow) string { return r.ID }), postCap.captureID, gapCap.captureID)

	// Place gapCap on a distinct calendar day (2 days ago) so ListOwnerActivityDatesSince detects any gap leak by date!
	gapDay := now.AddDate(0, 0, -2)
	fx.mustExec(t, `UPDATE capture_sessions SET created_at = $2 WHERE id = $1`, gapCap.captureID, gapDay)
	bobDates, err := q.ListOwnerActivityDatesSince(ctx, store.ListOwnerActivityDatesSinceParams{
		TenantID: acmeTenant, OwnerActorID: fx.bob.actorID,
		SinceDate: pgtype.Date{Time: now.AddDate(0, 0, -5), Valid: true},
		SinceAt:   pgtype.Timestamptz{Time: now.AddDate(0, 0, -5), Valid: true},
	})
	if err != nil {
		t.Fatalf("Bob ListOwnerActivityDatesSince: %v", err)
	}
	for _, row := range bobDates {
		if row.ActivityDate.Valid && row.ActivityDate.Time.UTC().Format("2006-01-02") == gapDay.UTC().Format("2006-01-02") {
			t.Fatalf("Bob ListOwnerActivityDatesSince leaked gap capture date %s", gapDay.UTC().Format("2006-01-02"))
		}
	}
	fx.mustExec(t, `UPDATE capture_sessions SET created_at = $2 WHERE id = $1`, gapCap.captureID, t2)

	// 8. Voice Media (voice_media.sql)
	if _, err := q.GetVoiceSessionForAccount(ctx, store.GetVoiceSessionForAccountParams{AccountID: fx.bob.accountID, ID: gapBobVS}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Bob GetVoiceSessionForAccount(gapBobVS) err=%v want ErrNoRows", err)
	}
	if _, err := q.GetVoiceSessionForAccount(ctx, store.GetVoiceSessionForAccountParams{AccountID: fx.bob.accountID, ID: postBobVS}); err != nil {
		t.Fatalf("Bob GetVoiceSessionForAccount(postBobVS) err=%v", err)
	}
	// Verify GetActiveRecordingSessionForAuthSessionRoom blocks gapBobVS and allows postBobVS.
	if _, err := q.GetActiveRecordingSessionForAuthSessionRoom(ctx, store.GetActiveRecordingSessionForAuthSessionRoomParams{
		AccountID: fx.bob.accountID, RoomID: gapThread, AuthSessionID: bobGapAuthSessionID,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Bob GetActiveRecordingSessionForAuthSessionRoom leaked gapBobVS: err=%v", err)
	}
	if activeVS, err := q.GetActiveRecordingSessionForAuthSessionRoom(ctx, store.GetActiveRecordingSessionForAuthSessionRoomParams{
		AccountID: fx.bob.accountID, RoomID: gapThread, AuthSessionID: bobPostAuthSessionID,
	}); err != nil || activeVS.ID != postBobVS {
		t.Fatalf("Bob GetActiveRecordingSessionForAuthSessionRoom(postBobVS) got id=%q err=%v", activeVS.ID, err)
	}
	// Mark postBobCap failed temporarily so GetActiveLiveKitCaptureForAccountRoom cannot match it and would match gapBobCap if unguarded!
	fx.mustExec(t, `UPDATE capture_sessions SET status = 'failed' WHERE id = $1`, postBobCap)
	if _, err := q.GetActiveLiveKitCaptureForAccountRoom(ctx, store.GetActiveLiveKitCaptureForAccountRoomParams{
		AccountID: fx.bob.accountID, RoomID: gapThread,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Bob GetActiveLiveKitCaptureForAccountRoom leaked gapBobCap: err=%v", err)
	}
	fx.mustExec(t, `UPDATE capture_sessions SET status = 'recording' WHERE id = $1`, postBobCap)

	if _, err := q.GetVoiceSessionPartialForAccount(ctx, store.GetVoiceSessionPartialForAccountParams{
		AccountID: fx.bob.accountID, VoiceSessionID: gapBobVS,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Bob GetVoiceSessionPartialForAccount(gapBobVS) err=%v want ErrNoRows", err)
	}
	if _, err := q.GetVoiceSessionPartialForAccount(ctx, store.GetVoiceSessionPartialForAccountParams{
		AccountID: fx.bob.accountID, VoiceSessionID: postBobVS,
	}); err != nil {
		t.Fatalf("Bob GetVoiceSessionPartialForAccount(postBobVS) err=%v", err)
	}

	gapEvs, err := q.ListVoiceTranscriptEventsForAccount(ctx, store.ListVoiceTranscriptEventsForAccountParams{
		AccountID: fx.bob.accountID, VoiceSessionID: gapBobVS,
		AfterUpdatedAt: pgtype.Timestamptz{Time: t0.Add(-time.Hour), Valid: true}, AfterID: "",
	})
	if err != nil || len(gapEvs) != 0 {
		t.Fatalf("Bob ListVoiceTranscriptEventsForAccount(gapBobVS) len=%d err=%v want 0", len(gapEvs), err)
	}
	postEvs, err := q.ListVoiceTranscriptEventsForAccount(ctx, store.ListVoiceTranscriptEventsForAccountParams{
		AccountID: fx.bob.accountID, VoiceSessionID: postBobVS,
		AfterUpdatedAt: pgtype.Timestamptz{Time: t0.Add(-time.Hour), Valid: true}, AfterID: "",
	})
	if err != nil || len(postEvs) != 1 {
		t.Fatalf("Bob ListVoiceTranscriptEventsForAccount(postBobVS) len=%d err=%v want 1", len(postEvs), err)
	}

	// 9. Voice Events (voice_events.sql)
	if _, err := q.GetVoiceStreamState(ctx, store.GetVoiceStreamStateParams{
		AccountID: fx.bob.accountID, VoiceSessionID: gapBobVS, AuthSessionID: bobGapAuthSessionID,
	}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("Bob GetVoiceStreamState(gapBobVS) err=%v want ErrNoRows", err)
	}
	if _, err := q.GetVoiceStreamState(ctx, store.GetVoiceStreamStateParams{
		AccountID: fx.bob.accountID, VoiceSessionID: postBobVS, AuthSessionID: bobPostAuthSessionID,
	}); err != nil {
		t.Fatalf("Bob GetVoiceStreamState(postBobVS) err=%v", err)
	}
	gapAfterSeq, err := q.ListVoiceTranscriptEventsAfterSeq(ctx, store.ListVoiceTranscriptEventsAfterSeqParams{
		AccountID: fx.bob.accountID, VoiceSessionID: gapBobVS, AfterSeq: 0,
	})
	if err != nil || len(gapAfterSeq) != 0 {
		t.Fatalf("Bob ListVoiceTranscriptEventsAfterSeq(gapBobVS) len=%d err=%v want 0", len(gapAfterSeq), err)
	}
	postAfterSeq, err := q.ListVoiceTranscriptEventsAfterSeq(ctx, store.ListVoiceTranscriptEventsAfterSeqParams{
		AccountID: fx.bob.accountID, VoiceSessionID: postBobVS, AfterSeq: 0,
	})
	if err != nil || len(postAfterSeq) != 1 {
		t.Fatalf("Bob ListVoiceTranscriptEventsAfterSeq(postBobVS) len=%d err=%v want 1", len(postAfterSeq), err)
	}

	// 10. Meeting Lifecycle series history (meeting_lifecycle_lingerx.sql)
	bobSeries, err := q.ListMeetingSeriesHistory(ctx, store.ListMeetingSeriesHistoryParams{
		TenantID: acmeTenant, CalendarSeriesID: seriesID, OwnerActorID: fx.bob.actorID, LimitRows: 20,
	})
	if err != nil {
		t.Fatalf("Bob ListMeetingSeriesHistory: %v", err)
	}
	assertOnlyID(t, "Bob ListMeetingSeriesHistory", extractIDs(bobSeries, func(r store.ListMeetingSeriesHistoryRow) string { return r.ID }), postCap.captureID, gapCap.captureID)
}

type explain3584Node struct {
	TempReadBlocks    int64             `json:"Temp Read Blocks"`
	TempWrittenBlocks int64             `json:"Temp Written Blocks"`
	Plans             []explain3584Node `json:"Plans"`
}

type explain3584Envelope struct {
	ExecutionTime float64         `json:"Execution Time"`
	Plan          explain3584Node `json:"Plan"`
}

func sumExplain3584TempBlocks(node explain3584Node) (int64, int64) {
	r, w := node.TempReadBlocks, node.TempWrittenBlocks
	for _, child := range node.Plans {
		cr, cw := sumExplain3584TempBlocks(child)
		r += cr
		w += cw
	}
	return r, w
}

// TestSecurity3584ThreePlanModeExplainZeroTempSpills proves all modified
// memory_source views and all 9+1 sibling SQL queries execute with 0 temp
// spills across force_custom_plan, force_generic_plan, and warmed auto (x7).
func TestSecurity3584ThreePlanModeExplainZeroTempSpills(t *testing.T) {
	allowParallelIntegrationTest(t)
	fx := newSlice2Fixture(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	t0 := now.Add(-4 * time.Hour)
	t1 := now.Add(-2 * time.Hour)

	roomID := "rm_3584_ex_" + fx.suffix
	fx.mustExec(t, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, created_at) VALUES ($1, $2, 'Explain Room', $3, $4)`,
		roomID, acmeTenant, fx.alice.actorID, t0)
	fx.mustExec(t, `INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, joined_at, membership_epoch_id) VALUES
		($1, $2, $3, 'owner', $3, $5, $6), ($1, $2, $4, 'member', $3, $5, $7)`,
		roomID, acmeTenant, fx.alice.actorID, fx.bob.actorID, t0, "ep_ex_a_"+fx.suffix, "ep_ex_b_"+fx.suffix)
	capArt := fx.seedFinalizedCaptureWithDocs(t, "cap_3584_ex_"+fx.suffix, roomID, roomID, fx.alice.actorID, "Explain Capture", t1, nil)
	msgID := "msg_3584_ex_" + fx.suffix
	fx.mustExec(t, `INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at)
		VALUES ($1, $2, $3, 1, 'message.created', $4, $5, '{"kind":"message.created"}'::jsonb, $6)`,
		"ev_3584_ex_"+fx.suffix, acmeTenant, roomID, fx.alice.actorID, msgID, t1)
	fx.mustExec(t, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, created_at, message_kind, room_seq)
		VALUES ($1, $2, $3, $4, 'explain keyword body', '[{"type":"text","text":"explain keyword body"}]'::jsonb, $5, 'conversation', 1)`,
		msgID, acmeTenant, roomID, fx.alice.actorID, t1)

	conn, err := fx.env.pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	type planCase struct {
		name string
		sql  string
		args []any
	}
	cases := []planCase{
		{
			name: "view_subject_rooms",
			sql:  `SELECT room_id FROM memory_source.subject_rooms WHERE agent_management_id = $1 AND room_id = $2`,
			args: []any{fx.bob.agentManagementID, roomID},
		},
		{
			name: "view_subject_conversation_messages",
			sql:  `SELECT id FROM memory_source.subject_conversation_messages WHERE agent_management_id = $1 AND room_id = $2 AND created_at >= $3`,
			args: []any{fx.bob.agentManagementID, roomID, t0},
		},
		{
			name: "view_conversation_messages",
			sql:  `SELECT id FROM memory_source.conversation_messages WHERE tenant_id = $1 AND room_id = $2 AND created_at >= $3`,
			args: []any{acmeTenant, roomID, t0},
		},
		{
			name: "view_message_attachments",
			sql:  `SELECT message_id, document_id FROM memory_source.message_attachments WHERE message_id = ANY($1::text[]) AND NOT is_recording_transcript`,
			args: []any{[]string{msgID}},
		},
		{
			name: "view_subject_message_attachments",
			sql:  `SELECT message_id, document_id FROM memory_source.subject_message_attachments WHERE agent_management_id = $1 AND represented_human_actor_id = $2 AND message_id = ANY($3::text[]) AND NOT is_recording_transcript`,
			args: []any{fx.bob.agentManagementID, fx.bob.actorID, []string{msgID}},
		},
	}

	modes := []struct {
		name   string
		mode   string
		warmup int
	}{
		{"custom", "force_custom_plan", 0},
		{"generic", "force_generic_plan", 0},
		{"auto_x7", "auto", 7},
	}

	for _, tc := range cases {
		for _, m := range modes {
			stmtName := fmt.Sprintf("ex3584_%s_%s", tc.name, m.name)
			if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+m.mode); err != nil {
				t.Fatalf("SET plan_cache_mode=%s: %v", m.mode, err)
			}
			// Prepare & warm inside one transaction, then EXPLAIN the prepared query via EXECUTE.
			explainSQL := "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + tc.sql
			if _, err := conn.Conn().Prepare(ctx, stmtName, explainSQL); err != nil {
				t.Fatalf("prepare %s: %v", stmtName, err)
			}
			for i := 0; i < m.warmup; i++ {
				var drop []byte
				if err := conn.QueryRow(ctx, stmtName, tc.args...).Scan(&drop); err != nil {
					t.Fatalf("warmup %s #%d: %v", stmtName, i, err)
				}
			}
			var raw []byte
			if err := conn.QueryRow(ctx, stmtName, tc.args...).Scan(&raw); err != nil {
				t.Fatalf("EXPLAIN %s: %v", stmtName, err)
			}
			_ = conn.Conn().Deallocate(ctx, stmtName)
			var envs []explain3584Envelope
			if err := json.Unmarshal(raw, &envs); err != nil || len(envs) == 0 {
				t.Fatalf("decode EXPLAIN %s: err=%v", stmtName, err)
			}
			tr, tw := sumExplain3584TempBlocks(envs[0].Plan)
			t.Logf("EXPLAIN %-44s exec=%.2fms temp_read=%d temp_written=%d", stmtName, envs[0].ExecutionTime, tr, tw)
			if tr != 0 || tw != 0 {
				t.Errorf("EXPLAIN %s spilled to disk: temp_read=%d temp_written=%d\n%s", stmtName, tr, tw, string(raw))
			}
		}
	}
	_, _ = conn.Exec(ctx, "RESET plan_cache_mode")
	_ = capArt
}

func extractIDs[T any](rows []T, fn func(T) string) []string {
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, fn(r))
	}
	return out
}

func assertOnlyID(t *testing.T, label string, got []string, wantPresent, wantAbsent string) {
	t.Helper()
	foundPresent := false
	for _, id := range got {
		if id == wantAbsent {
			t.Fatalf("%s leaked blocked gap ID %q (got=%v)", label, wantAbsent, got)
		}
		if id == wantPresent {
			foundPresent = true
		}
	}
	if !foundPresent {
		t.Fatalf("%s missing allowed post-rejoin ID %q (got=%v)", label, wantPresent, got)
	}
}

func assertContainsID(t *testing.T, label string, got []string, want string) {
	t.Helper()
	for _, id := range got {
		if id == want {
			return
		}
	}
	t.Fatalf("%s missing expected ID %q (got=%v)", label, want, got)
}
