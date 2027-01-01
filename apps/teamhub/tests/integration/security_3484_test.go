package integration_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func seedNativeLatestProjectionAndSearchText(
	t *testing.T,
	env *testEnv,
	docID, filename, content string,
) {
	t.Helper()
	ctx := t.Context()
	objects, err := artifactstore.NewLocalStore(env.artifactRoot, 32<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	obj, err := objects.Put(ctx, strings.NewReader(content))
	if err != nil {
		t.Fatalf("put native projection object: %v", err)
	}
	objSHA := hex.EncodeToString(obj.SHA256[:])
	var revID, fingerprint string
	var persistedSeq int64
	if err := env.pool.QueryRow(ctx, `SELECT id, persisted_seq, full_state_fingerprint
		FROM document_revisions WHERE document_id=$1 ORDER BY persisted_seq DESC LIMIT 1`,
		docID).Scan(&revID, &persistedSeq, &fingerprint); err != nil {
		t.Fatalf("read native revision(%s): %v", docID, err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO document_latest_projections(
			tenant_id,document_id,revision_id,persisted_seq,full_state_fingerprint,
			filename,media_type,representation_format,content_object_id,sha256,size_bytes,input_schema_version
		) VALUES($1,$2,$3,$4,$5,$6,'text/markdown','markdown',$7,$8,$9,1)
		ON CONFLICT (tenant_id, document_id, representation_format) DO UPDATE SET
			revision_id=EXCLUDED.revision_id,
			persisted_seq=EXCLUDED.persisted_seq,
			full_state_fingerprint=EXCLUDED.full_state_fingerprint,
			filename=EXCLUDED.filename,
			media_type=EXCLUDED.media_type,
			content_object_id=EXCLUDED.content_object_id,
			sha256=EXCLUDED.sha256,
			size_bytes=EXCLUDED.size_bytes,
			input_schema_version=EXCLUDED.input_schema_version`,
		acmeTenant, docID, revID, persistedSeq, fingerprint, filename, obj.Key, objSHA, obj.Size); err != nil {
		t.Fatalf("seed native projection(%s): %v", docID, err)
	}
	seedReadyDocumentText(t, env, docID, "native_body", strconv.FormatInt(persistedSeq, 10), content)
}

func setupSec3484RoomWithQueuedAgent(t *testing.T, env *testEnv, alice *http.Client, suffix string) (roomID, contextKey string) {
	t.Helper()
	ctx := t.Context()
	runtime := agentruntimestate.New(env.pool)
	startRuntimeEpoch(t, runtime, "sec3484-epoch-"+suffix)

	roomID = createPrivateRoom(t, env, alice, "Sec 3484 Room "+suffix, "sec3484-room-"+suffix)
	if st, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add Bob: %d %s", st, body)
	}
	if st, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); st != http.StatusOK {
		t.Fatalf("add Agent: %d %s", st, body)
	}
	ensured, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
		Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: roomID},
		TargetResidency: "active",
	})
	if err != nil {
		t.Fatalf("EnsureContext: %v", err)
	}
	return roomID, ensured.Context.ContextKey
}

func TestSecurity3484F1PersonalLibraryWithdrawnAttachmentRevocationHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newSearchTextEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID, contextKey := setupSec3484RoomWithQueuedAgent(t, env, alice, "f1-"+suffix)

	// F1A (write-time cancel + read-time-only cancel): private personal Library
	// uploaded documents attached via context_document_version_ids in queued messages.
	uploadPersonalDoc := func(key, filename, secret string) (docID, verID string) {
		t.Helper()
		st, _, raw := requestUnifiedDocumentMultipart(
			t, env, alice, "/v0/tenants/"+acmeTenant+"/documents/uploads", key,
			map[string]string{"filename": filename, "representation_format": "plain_text", "media_type": "text/plain"},
			filename, []byte(secret),
		)
		if st != http.StatusCreated {
			t.Fatalf("personal upload %s: %d %s", key, st, raw)
		}
		var doc struct {
			ID             string `json:"id"`
			CurrentVersion *struct {
				ID string `json:"id"`
			} `json:"current_version"`
		}
		decode(t, raw, &doc)
		seedReadyDocumentText(t, env, doc.ID, "file_version", doc.CurrentVersion.ID, secret)
		return doc.ID, doc.CurrentVersion.ID
	}

	postQueuedContextVersion := func(key, verID, text string) string {
		t.Helper()
		st, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
			"raw_message": "@official " + text,
			"segments": []map[string]any{
				{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
				{"type": "text", "content": " " + text},
			},
			"context_document_version_ids": []string{verID},
		}, key)
		if st != http.StatusCreated {
			t.Fatalf("post queued context doc %s: %d %s", key, st, raw)
		}
		var msg struct {
			ID string `json:"id"`
		}
		decode(t, raw, &msg)
		return msg.ID
	}

	f1aCancelSecret := "F1A_PERSONAL_CANCEL_SECRET_" + suffix
	f1aCancelDoc, f1aCancelVer := uploadPersonalDoc("f1a-up-cancel-"+suffix, "f1a-cancel.txt", f1aCancelSecret)
	f1aCancelMsg := postQueuedContextVersion("f1a-msg-cancel-"+suffix, f1aCancelVer, "attach private cancel")

	f1aDirectSecret := "F1A_PERSONAL_DIRECT_SECRET_" + suffix
	f1aDirectDoc, f1aDirectVer := uploadPersonalDoc("f1a-up-direct-"+suffix, "f1a-direct.txt", f1aDirectSecret)
	f1aDirectMsg := postQueuedContextVersion("f1a-msg-direct-"+suffix, f1aDirectVer, "attach private direct")

	// F1B: personal private Library native blocknote doc attached via document segment.
	f1bSecret := "F1B_PERSONAL_NATIVE_SECRET_" + suffix
	st, _, natRaw := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/documents", map[string]any{}, "f1b-nat-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create personal native doc: %d %s", st, natRaw)
	}
	var f1bDoc struct {
		ID string `json:"id"`
	}
	decode(t, natRaw, &f1bDoc)
	seedNativeLatestProjectionAndSearchText(t, env, f1bDoc.ID, "f1b-native.md", f1bSecret)

	st, _, f1bMsgRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "@official review private note",
		"segments": []map[string]any{
			{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
			{"type": "text", "content": " review "},
			{"type": "document", "content": "private note", "document_id": f1bDoc.ID},
		},
	}, "f1b-msg-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("post queued native doc segment: %d %s", st, f1bMsgRaw)
	}
	var f1bMsg struct {
		ID string `json:"id"`
	}
	decode(t, f1bMsgRaw, &f1bMsg)

	// F1 Benign Control: document independently uploaded directly to the Room,
	// then referenced by a queued message that is later canceled.
	benignSecret := "F1_BENIGN_ROOM_UPLOAD_SECRET_" + suffix
	st, _, benignRaw := requestUnifiedDocumentMultipart(
		t, env, alice, "/v0/rooms/"+roomID+"/documents/uploads", "f1-benign-up-"+suffix,
		map[string]string{"filename": "f1-room-standalone.txt", "representation_format": "plain_text", "media_type": "text/plain"},
		"f1-room-standalone.txt", []byte(benignSecret),
	)
	if st != http.StatusCreated {
		t.Fatalf("standalone room upload: %d %s", st, benignRaw)
	}
	var benignDoc struct {
		ID             string `json:"id"`
		CurrentVersion *struct {
			ID string `json:"id"`
		} `json:"current_version"`
	}
	decode(t, benignRaw, &benignDoc)
	seedReadyDocumentText(t, env, benignDoc.ID, "file_version", benignDoc.CurrentVersion.ID, benignSecret)
	benignMsg := postQueuedContextVersion("f1-benign-msg-"+suffix, benignDoc.CurrentVersion.ID, "ref standalone room doc")

	// Execute withdrawals:
	// 1) Official HTTP cancel for F1A-cancel, F1B, and F1-benign.
	for _, msgID := range []string{f1aCancelMsg, f1bMsg.ID, benignMsg} {
		if code, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+msgID+"/cancel", nil, ""); code != http.StatusOK || !bytes.Contains(raw, []byte(`"canceled"`)) {
			t.Fatalf("cancel %s: %d %s", msgID, code, raw)
		}
	}
	// 2) Read-time-only withdrawal for F1A-direct (leaving active binding row in DB).
	queuedDirect := queuedRuntimeInbox(t, env.pool, contextKey, f1aDirectMsg)
	if changed, err := store.New(env.pool).MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
		ContextKey: contextKey, InputID: queuedDirect.InputID,
	}); err != nil || changed != 1 {
		t.Fatalf("MarkQueuedInboxInputCanceled(f1aDirect): changed=%d err=%v", changed, err)
	}

	// Verify DB binding status: F1A-cancel and F1B revoked ('suspended'), benign stays 'active'.
	for _, tc := range []struct {
		name, docID, want string
	}{
		{"f1a_cancel", f1aCancelDoc, "suspended"},
		{"f1b_native", f1bDoc.ID, "suspended"},
		{"f1_benign_room_upload", benignDoc.ID, "active"},
	} {
		var status string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM document_context_bindings
			WHERE document_id=$1 AND binding_kind='room' AND room_id=$2`, tc.docID, roomID).Scan(&status); err != nil {
			t.Fatalf("%s query binding: %v", tc.name, err)
		}
		if status != tc.want {
			t.Fatalf("%s binding status=%q want %q", tc.name, status, tc.want)
		}
	}

	// Bob MUST be denied on F1A-cancel, F1A-direct, and F1B across downloads,
	// version content, document metadata, search, and storage summary.
	for _, tc := range []struct {
		name, docID, verID, secret string
	}{
		{"f1a_cancel", f1aCancelDoc, f1aCancelVer, f1aCancelSecret},
		{"f1a_direct", f1aDirectDoc, f1aDirectVer, f1aDirectSecret},
		{"f1b_native", f1bDoc.ID, "", f1bSecret},
	} {
		if code, _, raw := env.request(bob, http.MethodGet, "/v0/documents/"+tc.docID+"/downloads", nil, ""); code != http.StatusNotFound {
			t.Fatalf("%s Bob /downloads status=%d want 404 body=%s", tc.name, code, raw)
		}
		if code, _, raw := env.request(bob, http.MethodGet, "/v0/documents/"+tc.docID, nil, ""); code != http.StatusNotFound {
			t.Fatalf("%s Bob /documents/:id status=%d want 404 body=%s", tc.name, code, raw)
		}
		if tc.verID != "" {
			if code, _, raw := env.request(bob, http.MethodGet, "/v0/document-versions/"+tc.verID+"/content", nil, ""); code != http.StatusNotFound {
				t.Fatalf("%s Bob /document-versions/:v/content status=%d want 404 body=%s", tc.name, code, raw)
			}
		}
		searchURL := "/v0/library/documents/search?tenant_id=" + url.QueryEscape(acmeTenant) + "&q=" + url.QueryEscape(tc.secret)
		if code, _, raw := env.request(bob, http.MethodGet, searchURL, nil, ""); code != http.StatusOK || bytes.Contains(raw, []byte(tc.docID)) {
			t.Fatalf("%s Bob search leaked doc: status=%d body=%s", tc.name, code, raw)
		}
	}

	code, _, sumRaw := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/storage/summary", nil, "")
	if code != http.StatusOK {
		t.Fatalf("Bob storage summary: %d %s", code, sumRaw)
	}
	for _, forbidden := range []string{f1aCancelDoc, f1aDirectDoc, f1bDoc.ID} {
		if bytes.Contains(sumRaw, []byte(forbidden)) {
			t.Fatalf("Bob storage summary leaked %s: %s", forbidden, sumRaw)
		}
	}
	if !bytes.Contains(sumRaw, []byte(benignDoc.ID)) {
		t.Fatalf("Bob storage summary missing benign standalone room upload %s: %s", benignDoc.ID, sumRaw)
	}

	// Benign control: Bob STILL gets 200 OK on standalone Room upload across all read surfaces.
	if code, _, raw := env.request(bob, http.MethodGet, "/v0/documents/"+benignDoc.ID+"/downloads", nil, ""); code != http.StatusOK || !bytes.Contains(raw, []byte(benignSecret)) {
		t.Fatalf("benign Bob /downloads status=%d body=%s", code, raw)
	}
	if code, _, raw := env.request(bob, http.MethodGet, "/v0/document-versions/"+benignDoc.CurrentVersion.ID+"/content", nil, ""); code != http.StatusOK || !bytes.Contains(raw, []byte(benignSecret)) {
		t.Fatalf("benign Bob /document-versions/:v/content status=%d body=%s", code, raw)
	}
	if code, _, raw := env.request(bob, http.MethodGet, "/v0/documents/"+benignDoc.ID, nil, ""); code != http.StatusOK {
		t.Fatalf("benign Bob /documents/:id status=%d body=%s", code, raw)
	}
	benignSearchURL := "/v0/library/documents/search?tenant_id=" + url.QueryEscape(acmeTenant) + "&q=" + url.QueryEscape(benignSecret)
	if code, _, raw := env.request(bob, http.MethodGet, benignSearchURL, nil, ""); code != http.StatusOK || !bytes.Contains(raw, []byte(benignDoc.ID)) {
		t.Fatalf("benign Bob search status=%d body=%s", code, raw)
	}

	// Owner parity: Alice retains full access to her own private Library documents.
	for _, docID := range []string{f1aCancelDoc, f1aDirectDoc, f1bDoc.ID} {
		if code, _, raw := env.request(alice, http.MethodGet, "/v0/documents/"+docID+"/downloads", nil, ""); code != http.StatusOK {
			t.Fatalf("Alice owner /downloads(%s) status=%d body=%s", docID, code, raw)
		}
	}
}

func TestSecurity3484F2DualWithdrawalAndSuppressedBindingHijackHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newSearchTextEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID, contextKey := setupSec3484RoomWithQueuedAgent(t, env, alice, "f2-"+suffix)

	// F2A: Dual queued messages M1 (attachment_upload_ids) + M2 (context_document_version_ids).
	f2aSecret := "F2A_DUAL_WITHDRAWN_SECRET_" + suffix
	up1 := uploadMessageAttachment(t, alice, env.server.URL, roomID, "f2a-up-"+suffix, "f2a-dual.txt", []byte(f2aSecret))
	st, _, m1Raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "@official dual m1",
		"segments": []map[string]any{
			{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
			{"type": "text", "content": " dual m1"},
		},
		"attachment_upload_ids": []string{up1.ID},
	}, "f2a-m1-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("post M1: %d %s", st, m1Raw)
	}
	var m1 attachmentMessageResponse
	decode(t, m1Raw, &m1)
	if len(m1.Attachments) != 1 {
		t.Fatalf("M1 attachments=%+v", m1.Attachments)
	}
	f2aDocID := m1.Attachments[0].DocumentID
	f2aVerID := m1.Attachments[0].DocumentVersionID
	seedReadyDocumentText(t, env, f2aDocID, "file_version", f2aVerID, f2aSecret)

	st, _, m2Raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "@official dual m2",
		"segments": []map[string]any{
			{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
			{"type": "text", "content": " dual m2"},
		},
		"context_document_version_ids": []string{f2aVerID},
	}, "f2a-m2-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("post M2: %d %s", st, m2Raw)
	}
	var m2 struct {
		ID string `json:"id"`
	}
	decode(t, m2Raw, &m2)

	// Cancel M1 first: M2 is still active so binding stays active and Bob retains 200 OK.
	if code, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+m1.ID+"/cancel", nil, ""); code != http.StatusOK || !bytes.Contains(raw, []byte(`"canceled"`)) {
		t.Fatalf("cancel M1: %d %s", code, raw)
	}
	if code, _, raw := env.request(bob, http.MethodGet, "/v0/documents/"+f2aDocID+"/downloads", nil, ""); code != http.StatusOK || !bytes.Contains(raw, []byte(f2aSecret)) {
		t.Fatalf("Bob while M2 still active /downloads status=%d body=%s", code, raw)
	}

	// Cancel M2: zero non-withdrawn messages remain -> binding MUST be revoked ('suspended').
	if code, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+m2.ID+"/cancel", nil, ""); code != http.StatusOK || !bytes.Contains(raw, []byte(`"canceled"`)) {
		t.Fatalf("cancel M2: %d %s", code, raw)
	}
	var f2aStatus string
	if err := env.pool.QueryRow(ctx, `SELECT status FROM document_context_bindings
		WHERE document_id=$1 AND binding_kind='room' AND room_id=$2`, f2aDocID, roomID).Scan(&f2aStatus); err != nil {
		t.Fatalf("query f2a binding status: %v", err)
	}
	if f2aStatus != "suspended" {
		t.Fatalf("F2A binding status=%q want suspended", f2aStatus)
	}

	// F2B: Legacy unrevoked withdrawn attachment row (status='active' in DB via
	// direct MarkQueuedInboxInputCanceled without write-time revocation).
	f2bSecret := "F2B_LEGACY_UNREVOKED_SECRET_" + suffix
	up2 := uploadMessageAttachment(t, alice, env.server.URL, roomID, "f2b-up-"+suffix, "f2b-legacy.txt", []byte(f2bSecret))
	st, _, mLegRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "@official legacy withdrawn",
		"segments": []map[string]any{
			{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
			{"type": "text", "content": " legacy withdrawn"},
		},
		"attachment_upload_ids": []string{up2.ID},
	}, "f2b-m-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("post legacy message: %d %s", st, mLegRaw)
	}
	var mLeg attachmentMessageResponse
	decode(t, mLegRaw, &mLeg)
	f2bDocID := mLeg.Attachments[0].DocumentID
	f2bVerID := mLeg.Attachments[0].DocumentVersionID
	seedReadyDocumentText(t, env, f2bDocID, "file_version", f2bVerID, f2bSecret)

	queuedLeg := queuedRuntimeInbox(t, env.pool, contextKey, mLeg.ID)
	if changed, err := store.New(env.pool).MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
		ContextKey: contextKey, InputID: queuedLeg.InputID,
	}); err != nil || changed != 1 {
		t.Fatalf("MarkQueuedInboxInputCanceled(legacy): changed=%d err=%v", changed, err)
	}

	// Confirm legacy row really has status='active' in DB before hijack attempts.
	var f2bStatus string
	if err := env.pool.QueryRow(ctx, `SELECT status FROM document_context_bindings
		WHERE document_id=$1 AND binding_kind='room' AND room_id=$2`, f2bDocID, roomID).Scan(&f2bStatus); err != nil || f2bStatus != "active" {
		t.Fatalf("F2B setup binding status=%q err=%v want active", f2bStatus, err)
	}

	// Bob attempts to hijack BOTH F2A (revoked) and F2B (legacy unrevoked suppressed)
	// via POST /v0/rooms/:r/messages using document segment, file segment, and context_document_version_ids.
	for _, tc := range []struct {
		name, docID, verID, secret string
	}{
		{"f2a_dual_revoked", f2aDocID, f2aVerID, f2aSecret},
		{"f2b_legacy_suppressed", f2bDocID, f2bVerID, f2bSecret},
	} {
		attempts := []struct {
			kind     string
			wantCode string
			body     map[string]any
		}{
			{
				kind:     "document_segment",
				wantCode: "INVALID_DOCUMENT_REFERENCE",
				body: map[string]any{
					"raw_message": "hijack doc",
					"segments": []map[string]any{
						{"type": "text", "content": "hijack "},
						{"type": "document", "content": "doc", "document_id": tc.docID},
					},
				},
			},
			{
				kind:     "file_segment",
				wantCode: "INVALID_DOCUMENT_REFERENCE",
				body: map[string]any{
					"raw_message": "hijack file.txt",
					"segments": []map[string]any{
						{"type": "text", "content": "hijack "},
						{"type": "file", "content": "file.txt", "document_id": tc.docID, "document_version_id": tc.verID},
					},
				},
			},
			{
				kind:     "context_document_version_ids",
				wantCode: "INVALID_ATTACHMENT",
				body: map[string]any{
					"raw_message":                  "hijack context",
					"segments":                     []map[string]any{{"type": "text", "content": "hijack context"}},
					"context_document_version_ids": []string{tc.verID},
				},
			},
		}
		for _, att := range attempts {
			code, _, raw := env.request(bob, http.MethodPost, "/v0/rooms/"+roomID+"/messages", att.body, tc.name+"-"+att.kind+"-"+suffix)
			if code != http.StatusBadRequest || !bytes.Contains(raw, []byte(att.wantCode)) {
				t.Fatalf("%s Bob hijack(%s) status=%d want 400/%s body=%s", tc.name, att.kind, code, att.wantCode, raw)
			}
		}
		// Downloads, version downloads, and search remain completely blocked after hijack attempts.
		if code, _, raw := env.request(bob, http.MethodGet, "/v0/documents/"+tc.docID+"/downloads", nil, ""); code != http.StatusNotFound {
			t.Fatalf("%s Bob /downloads status=%d want 404 body=%s", tc.name, code, raw)
		}
		if code, _, raw := env.request(bob, http.MethodGet, "/v0/document-versions/"+tc.verID+"/content", nil, ""); code != http.StatusNotFound {
			t.Fatalf("%s Bob /document-versions/:v/content status=%d want 404 body=%s", tc.name, code, raw)
		}
		searchURL := "/v0/library/documents/search?tenant_id=" + url.QueryEscape(acmeTenant) + "&q=" + url.QueryEscape(tc.secret)
		if code, _, raw := env.request(bob, http.MethodGet, searchURL, nil, ""); code != http.StatusOK || bytes.Contains(raw, []byte(tc.docID)) {
			t.Fatalf("%s Bob search leaked doc: status=%d body=%s", tc.name, code, raw)
		}
	}

	// Verify store-level attachment queries directly exclude the legacy unrevoked suppressed binding.
	q := store.New(env.pool)
	if rows, err := q.GetMessageAttachmentDocumentVersions(ctx, store.GetMessageAttachmentDocumentVersionsParams{
		Ids: []string{f2bVerID}, TenantID: acmeTenant, RoomID: roomID,
	}); err != nil || len(rows) != 0 {
		t.Fatalf("GetMessageAttachmentDocumentVersions(suppressed) = (len=%d, err=%v), want 0", len(rows), err)
	}
	if rows, err := q.LockCurrentMessageFileDocumentVersions(ctx, store.LockCurrentMessageFileDocumentVersionsParams{
		DocumentIds: []string{f2bDocID}, TenantID: acmeTenant, RoomID: roomID,
	}); err != nil || len(rows) != 0 {
		t.Fatalf("LockCurrentMessageFileDocumentVersions(suppressed) = (len=%d, err=%v), want 0", len(rows), err)
	}
	if rows, err := q.GetAuthorizedMessageContextDocumentVersions(ctx, store.GetAuthorizedMessageContextDocumentVersionsParams{
		Ids: []string{f2bVerID}, TenantID: acmeTenant, AccountID: "account_bob",
	}); err != nil || len(rows) != 0 {
		t.Fatalf("GetAuthorizedMessageContextDocumentVersions(Bob, suppressed) = (len=%d, err=%v), want 0", len(rows), err)
	}

	// Benign control: non-owner Bob CAN still reference an active non-withdrawn Room attachment in a new message.
	upBenign := uploadMessageAttachment(t, alice, env.server.URL, roomID, "f2-benign-up-"+suffix, "f2-benign.txt", []byte("F2_BENIGN_VISIBLE_"+suffix))
	st, _, mVisRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message":           "visible attachment",
		"segments":              []map[string]any{{"type": "text", "content": "visible attachment"}},
		"attachment_upload_ids": []string{upBenign.ID},
	}, "f2-benign-m-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("post benign visible attachment: %d %s", st, mVisRaw)
	}
	var mVis attachmentMessageResponse
	decode(t, mVisRaw, &mVis)
	if rows, err := q.GetMessageAttachmentDocumentVersions(ctx, store.GetMessageAttachmentDocumentVersionsParams{
		Ids: []string{mVis.Attachments[0].DocumentVersionID}, TenantID: acmeTenant, RoomID: roomID,
	}); err != nil || len(rows) != 1 {
		t.Fatalf("GetMessageAttachmentDocumentVersions(benign) = (len=%d, err=%v), want 1", len(rows), err)
	}
	if rows, err := q.GetAuthorizedMessageContextDocumentVersions(ctx, store.GetAuthorizedMessageContextDocumentVersionsParams{
		Ids: []string{mVis.Attachments[0].DocumentVersionID}, TenantID: acmeTenant, AccountID: "account_bob",
	}); err != nil || len(rows) != 1 {
		t.Fatalf("GetAuthorizedMessageContextDocumentVersions(Bob, benign) = (len=%d, err=%v), want 1", len(rows), err)
	}
	if code, _, raw := env.request(bob, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
		"raw_message": "re-reference f2-benign.txt",
		"segments": []map[string]any{
			{"type": "text", "content": "re-reference "},
			{"type": "file", "content": "f2-benign.txt", "document_id": mVis.Attachments[0].DocumentID, "document_version_id": mVis.Attachments[0].DocumentVersionID},
		},
	}, "f2-benign-bob-ref-"+suffix); code != http.StatusCreated {
		t.Fatalf("benign Bob reference active room attachment status=%d want 201 body=%s", code, raw)
	}
}

func TestSecurity3484F3HocuspocusCredentialsEnterpriseAndWithdrawnHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newSearchTextEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID, contextKey := setupSec3484RoomWithQueuedAgent(t, env, alice, "f3-"+suffix)

	// 1. Standalone native blocknote Room doc for enterprise tests + benign control.
	st, _, roomDocRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "f3-room-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create room native doc: %d %s", st, roomDocRaw)
	}
	var roomDoc struct {
		ID string `json:"id"`
	}
	decode(t, roomDocRaw, &roomDoc)

	// 2. Two private native blocknote docs attached in queued messages (one canceled via HTTP,
	// one withdrawn directly via MarkQueuedInboxInputCanceled leaving active binding row in DB).
	createPrivateNativeQueued := func(keySuffix string) (docID, msgID string) {
		t.Helper()
		st, _, raw := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/documents", map[string]any{}, "f3-priv-"+keySuffix+"-"+suffix)
		if st != http.StatusCreated {
			t.Fatalf("create private native doc %s: %d %s", keySuffix, st, raw)
		}
		var doc struct {
			ID string `json:"id"`
		}
		decode(t, raw, &doc)
		st, _, mRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
			"raw_message": "@official native " + keySuffix + " doc",
			"segments": []map[string]any{
				{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
				{"type": "text", "content": " native " + keySuffix + " "},
				{"type": "document", "content": "doc", "document_id": doc.ID},
			},
		}, "f3-msg-"+keySuffix+"-"+suffix)
		if st != http.StatusCreated {
			t.Fatalf("post native queued msg %s: %d %s", keySuffix, st, mRaw)
		}
		var msg struct {
			ID string `json:"id"`
		}
		decode(t, mRaw, &msg)
		return doc.ID, msg.ID
	}

	withdrawnCancelDoc, withdrawnCancelMsg := createPrivateNativeQueued("cancel")
	withdrawnDirectDoc, withdrawnDirectMsg := createPrivateNativeQueued("direct")

	if code, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+withdrawnCancelMsg+"/cancel", nil, ""); code != http.StatusOK {
		t.Fatalf("cancel native msg: %d %s", code, raw)
	}
	queuedNat := queuedRuntimeInbox(t, env.pool, contextKey, withdrawnDirectMsg)
	if changed, err := store.New(env.pool).MarkQueuedInboxInputCanceled(ctx, store.MarkQueuedInboxInputCanceledParams{
		ContextKey: contextKey, InputID: queuedNat.InputID,
	}); err != nil || changed != 1 {
		t.Fatalf("MarkQueuedInboxInputCanceled(native direct): changed=%d err=%v", changed, err)
	}

	// Seed enterprise org with active Alice and active Bob.
	orgID := "org_sec3484_f3_" + suffix
	memAlice := "mem_sec3484_f3_a_" + suffix
	memBob := "mem_sec3484_f3_b_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_organizations(id,tenant_id,slug,display_name,status)
		VALUES($1,$2,$3,'Org F3','active')`, orgID, acmeTenant, "org-f3-"+suffix); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_memberships(id,org_id,tenant_id,account_id,actor_id,role,status,seat_occupied) VALUES
		($1,$2,$3,'account_alice','actor_acme_alice','owner','active',true),
		($4,$2,$3,'account_bob','actor_acme_bob','member','active',true)`,
		memAlice, orgID, acmeTenant, memBob); err != nil {
		t.Fatalf("seed memberships: %v", err)
	}

	credPaths := []string{
		"/collaboration-credentials",
		"/read-session-credentials",
	}

	// F3 Benign Control: active Enterprise members Alice and Bob receive 201 Created on BOTH endpoints.
	for _, tc := range []struct {
		name   string
		client *http.Client
	}{
		{"active_alice", alice},
		{"active_bob", bob},
	} {
		for _, pathSuffix := range credPaths {
			code, _, raw := env.request(tc.client, http.MethodPost, "/v0/documents/"+roomDoc.ID+pathSuffix, nil, "")
			if code != http.StatusCreated {
				t.Fatalf("%s POST %s status=%d want 201 body=%s", tc.name, pathSuffix, code, raw)
			}
		}
	}

	// F3B: Withdrawn native blocknote doc (both write-time canceled AND read-time suppressed)
	// MUST return 404 for Bob on BOTH credential endpoints.
	for _, tc := range []struct {
		name, docID string
	}{
		{"withdrawn_cancel_native", withdrawnCancelDoc},
		{"withdrawn_direct_native", withdrawnDirectDoc},
	} {
		for _, pathSuffix := range credPaths {
			code, _, raw := env.request(bob, http.MethodPost, "/v0/documents/"+tc.docID+pathSuffix, nil, "")
			if code != http.StatusNotFound {
				t.Fatalf("F3B %s Bob POST %s status=%d want 404 body=%s", tc.name, pathSuffix, code, raw)
			}
		}
	}

	// F3A: All 4 enterprise suspended/offboarded states (actor_id NULL and non-NULL)
	// MUST return 404 for Alice (even as document owner!) on BOTH credential endpoints.
	states := []struct {
		name     string
		status   string
		actorArg any
	}{
		{"suspended_actor_NULL", "suspended", nil},
		{"suspended_actor_SET", "suspended", "actor_acme_alice"},
		{"offboarded_actor_NULL", "offboarded", nil},
		{"offboarded_actor_SET", "offboarded", "actor_acme_alice"},
	}
	for _, stCase := range states {
		var offboardedAt any
		if stCase.status == "offboarded" {
			offboardedAt = time.Now().UTC()
		}
		if _, err := env.pool.Exec(ctx, `UPDATE enterprise_memberships
			SET status=$2, actor_id=$3, seat_occupied=false, offboarded_at=$4
			WHERE id=$1`, memAlice, stCase.status, stCase.actorArg, offboardedAt); err != nil {
			t.Fatalf("update enterprise state %s: %v", stCase.name, err)
		}
		for _, pathSuffix := range credPaths {
			code, _, raw := env.request(alice, http.MethodPost, "/v0/documents/"+roomDoc.ID+pathSuffix, nil, "")
			if code != http.StatusNotFound {
				t.Fatalf("F3A %s Alice POST %s status=%d want 404 body=%s", stCase.name, pathSuffix, code, raw)
			}
		}
	}

	// Active member Bob still receives 201 Created on BOTH credential endpoints.
	for _, pathSuffix := range credPaths {
		code, _, raw := env.request(bob, http.MethodPost, "/v0/documents/"+roomDoc.ID+pathSuffix, nil, "")
		if code != http.StatusCreated {
			t.Fatalf("F3 benign active Bob POST %s status=%d want 201 body=%s", pathSuffix, code, raw)
		}
	}
}

func TestSecurity3484F4PlanAssetPreIdempotencyAuthzBypassHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newSearchTextEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := createPrivateRoom(t, env, alice, "Sec 3484 F4 Room "+suffix, "sec3484-f4-"+suffix)
	if st, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add Bob: %d %s", st, body)
	}
	st, _, docRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/documents", map[string]any{}, "f4-doc-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create room native doc: %d %s", st, docRaw)
	}
	var doc struct {
		ID string `json:"id"`
	}
	decode(t, docRaw, &doc)

	payloadBytes := []byte("plan-asset-replay-payload-" + suffix)
	digest := sha256.Sum256(payloadBytes)
	reqBody := map[string]any{
		"filename":   "diagram.txt",
		"media_type": "text/plain",
		"size_bytes": len(payloadBytes),
		"sha256":     hex.EncodeToString(digest[:]),
	}
	bobKey := "f4a-bob-asset-key-" + suffix
	aliceKey := "f4b-alice-asset-key-" + suffix
	assetPath := "/v0/documents/" + doc.ID + "/assets"

	// Seed active Enterprise org for Alice and Bob.
	orgID := "org_sec3484_f4_" + suffix
	memAlice := "mem_sec3484_f4_a_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_organizations(id,tenant_id,slug,display_name,status)
		VALUES($1,$2,$3,'Org F4','active')`, orgID, acmeTenant, "org-f4-"+suffix); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_memberships(id,org_id,tenant_id,account_id,actor_id,role,status,seat_occupied) VALUES
		($1,$2,$3,'account_alice','actor_acme_alice','owner','active',true),
		($4,$2,$3,'account_bob','actor_acme_bob','member','active',true)`,
		memAlice, orgID, acmeTenant, "mem_sec3484_f4_b_"+suffix); err != nil {
		t.Fatalf("seed memberships: %v", err)
	}

	// Both Bob and Alice plan an asset while authorized and verify benign idempotent replay works.
	for _, tc := range []struct {
		name   string
		client *http.Client
		key    string
	}{
		{"bob_initial", bob, bobKey},
		{"alice_initial", alice, aliceKey},
	} {
		code, hdr, raw := env.request(tc.client, http.MethodPost, assetPath, reqBody, tc.key)
		if code != http.StatusCreated || hdr.Get("Idempotent-Replay") != "" {
			t.Fatalf("%s initial PlanAsset status=%d replay=%q body=%s", tc.name, code, hdr.Get("Idempotent-Replay"), raw)
		}
		code, hdr, raw = env.request(tc.client, http.MethodPost, assetPath, reqBody, tc.key)
		if code != http.StatusCreated || hdr.Get("Idempotent-Replay") != "true" {
			t.Fatalf("%s authorized replay PlanAsset status=%d replay=%q body=%s", tc.name, code, hdr.Get("Idempotent-Replay"), raw)
		}
	}

	// F4A: Bob departs the Room -> replaying bobKey MUST return 404 (never 201 / Idempotent-Replay: true).
	if code, _, raw := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{"status": "left"}, "f4a-leave-"+suffix); code != http.StatusOK {
		t.Fatalf("Bob leave room: %d %s", code, raw)
	}
	if code, hdr, raw := env.request(bob, http.MethodPost, assetPath, reqBody, bobKey); code != http.StatusNotFound || hdr.Get("Idempotent-Replay") != "" {
		t.Fatalf("F4A departed Bob PlanAsset replay status=%d replay=%q want 404 body=%s", code, hdr.Get("Idempotent-Replay"), raw)
	}

	// Benign control: Alice is still active -> replaying aliceKey STILL returns 201 Created + Idempotent-Replay: true.
	if code, hdr, raw := env.request(alice, http.MethodPost, assetPath, reqBody, aliceKey); code != http.StatusCreated || hdr.Get("Idempotent-Replay") != "true" {
		t.Fatalf("F4 benign active Alice replay status=%d replay=%q want 201/true body=%s", code, hdr.Get("Idempotent-Replay"), raw)
	}

	// F4B: Alice is suspended in Enterprise with actor_id = NULL -> replaying aliceKey MUST return 404.
	if _, err := env.pool.Exec(ctx, `UPDATE enterprise_memberships SET status='suspended', actor_id=NULL, seat_occupied=false WHERE id=$1`, memAlice); err != nil {
		t.Fatalf("suspend Alice: %v", err)
	}
	if code, hdr, raw := env.request(alice, http.MethodPost, assetPath, reqBody, aliceKey); code != http.StatusNotFound || hdr.Get("Idempotent-Replay") != "" {
		t.Fatalf("F4B suspended Alice (actor_id NULL) PlanAsset replay status=%d replay=%q want 404 body=%s", code, hdr.Get("Idempotent-Replay"), raw)
	}
}
