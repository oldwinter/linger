package integration_test

import (
	"bytes"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

func TestSuspendedWikiPageOwnerVersionDownload(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	const data = "wiki page content"
	page := uploadTestDocument(t, env, alice, "wiki-upload", "page.txt", "plain_text", "text/plain", data)
	if _, err := env.pool.Exec(t.Context(), `WITH wiki AS (
		INSERT INTO personal_wikis(id,tenant_id,owner_actor_id)
		VALUES('wiki_download',$1,'actor_acme_alice') RETURNING id
	)
	INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status,role)
	SELECT 'binding_download',$1,$2,'wiki_page',id,'suspended','viewer' FROM wiki`, acmeTenant, page.ID); err != nil {
		t.Fatal(err)
	}
	doc, err := document.New(env.pool).Get(t.Context(), "account_alice", page.ID)
	if err != nil {
		t.Fatal(err)
	}
	if doc.Owner.ID != "actor_acme_alice" || doc.AccessV2.ContentRole != "viewer" || len(doc.From) != 0 {
		t.Fatalf("expected a read-only owner without active bindings, got owner=%s role=%s sources=%d", doc.Owner.ID, doc.AccessV2.ContentRole, len(doc.From))
	}
	var hasCollaborator bool
	if err := env.pool.QueryRow(t.Context(), `SELECT EXISTS (
		SELECT 1 FROM document_direct_collaborators WHERE document_id=$1
	)`, page.ID).Scan(&hasCollaborator); err != nil || hasCollaborator {
		t.Fatalf("expected no direct collaborators, present=%t err=%v", hasCollaborator, err)
	}

	url := env.server.URL + "/v0/document-versions/" + page.CurrentVersion.ID
	if status, _, _ := artifactContentRequest(t, alice, url, http.MethodGet, nil); status != http.StatusOK {
		t.Errorf("owner version metadata status=%d", status)
	}
	etag := `"` + unifiedDocumentDigest([]byte(data)) + `"`
	for _, tc := range []struct {
		method  string
		headers map[string]string
		status  int
		body    string
	}{
		{http.MethodGet, nil, http.StatusOK, data},
		{http.MethodHead, nil, http.StatusOK, ""},
		{http.MethodGet, map[string]string{"Range": "bytes=0-3"}, http.StatusPartialContent, data[:4]},
		{http.MethodGet, map[string]string{"If-None-Match": etag}, http.StatusNotModified, ""},
	} {
		status, headers, body := artifactContentRequest(t, alice, url+"/content", tc.method, tc.headers)
		if status != tc.status || headers.Get("ETag") != etag || string(body) != tc.body {
			t.Errorf("%s content expected %d, got %d with ETag=%q length=%d", tc.method, tc.status, status, headers.Get("ETag"), len(body))
		}
	}
}

func TestRoomAttachmentDownload(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	otherTenant := seedOtherTenantHuman(t, env)
	room := createPrivateRoom(t, env, alice, "Attachments", "attachment-room")
	otherRoom := createPrivateRoom(t, env, alice, "Other Room", "other-room")
	data := []byte("private attachment bytes")
	upload := uploadMessageAttachment(t, alice, env.server.URL, room, "upload-file", "notes.txt", data)
	status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+room+"/messages", map[string]any{
		"raw_message": "", "segments": []any{}, "attachment_upload_ids": []string{upload.ID},
	}, "attach-file")
	if status != http.StatusCreated {
		t.Fatalf("publish attachment status=%d", status)
	}
	var message attachmentMessageResponse
	decode(t, body, &message)
	if len(message.Attachments) != 1 {
		t.Fatal("expected one attachment")
	}
	url := env.server.URL + "/v0/document-versions/" + message.Attachments[0].DocumentVersionID + "/content"
	digest := unifiedDocumentDigest(data)
	etag := `"` + digest + `"`
	assertHidden := func(t *testing.T, client *http.Client, want int) {
		t.Helper()
		code := "NOT_FOUND"
		if want == http.StatusUnauthorized {
			code = "UNAUTHENTICATED"
		}
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			for _, headers := range []map[string]string{
				nil, {"If-None-Match": "*"}, {"Range": "bytes=0-0", "If-Range": etag}, {"Range": "bytes=999-"},
			} {
				status, h, body := artifactContentRequest(t, client, url, method, headers)
				if method == http.MethodGet && !bytes.Contains(body, []byte(`"code":"`+code+`"`)) {
					t.Fatalf("expected %s in error response, status=%d", code, status)
				}
				if status != want || h.Get("ETag") != "" || h.Get("Content-Range") != "" ||
					h.Get("Accept-Ranges") != "" || h.Get("Content-Disposition") != "" ||
					h.Get("Content-Length") == strconv.Itoa(len(data)) || bytes.Contains(body, data) ||
					bytes.Contains(body, []byte(digest)) || bytes.Contains(body, []byte("size_bytes")) {
					t.Fatalf("%s expected hidden attachment (%d), got %d with ETag=%q range=%q", method, want, status, h.Get("ETag"), h.Get("Content-Range"))
				}
			}
		}
	}
	assertPartial := func(t *testing.T) {
		t.Helper()
		status, h, body := artifactContentRequest(t, bob, url, http.MethodGet, map[string]string{
			"Range": "bytes=8-", "If-Range": etag,
		})
		if status != http.StatusPartialContent || h.Get("ETag") != etag || !bytes.Equal(body, data[8:]) {
			t.Fatalf("member resume status=%d length=%d", status, len(body))
		}
	}
	addBob := func(roomID string) {
		t.Helper()
		if code, _ := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
			t.Fatalf("add member status=%d", code)
		}
	}
	t.Run("unauthenticated", func(t *testing.T) { assertHidden(t, &http.Client{}, http.StatusUnauthorized) })
	t.Run("other tenant", func(t *testing.T) { assertHidden(t, otherTenant, http.StatusNotFound) })
	t.Run("nonmember", func(t *testing.T) { assertHidden(t, bob, http.StatusNotFound) })
	addBob(otherRoom)
	t.Run("other room only", func(t *testing.T) { assertHidden(t, bob, http.StatusNotFound) })
	addBob(room)
	t.Run("member", assertPartial)
	for _, state := range []string{"left", "joined"} {
		code, _, _ := env.request(bob, http.MethodPut, "/v0/rooms/"+room+"/participation", map[string]string{"status": state}, "member-"+state)
		if code != http.StatusOK {
			t.Fatalf("participation %s status=%d", state, code)
		}
		if state == "left" {
			t.Run("left", func(t *testing.T) { assertHidden(t, bob, http.StatusNotFound) })
		} else {
			t.Run("rejoined", assertPartial)
		}
	}
	assertMemberRemovalSucceeds(t, env, alice, room, "actor_acme_bob")
	t.Run("removed", func(t *testing.T) { assertHidden(t, bob, http.StatusNotFound) })

	// A missing object makes an accidental precondition-time Head or Open observable.
	object := filepath.Join(env.artifactRoot, attachmentUploadObjectKey(t, upload.ID))
	if err := os.Remove(object); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		status, h, body := artifactContentRequest(t, alice, url, method, map[string]string{"If-None-Match": etag, "Range": "bytes=-0"})
		if status != http.StatusNotModified || h.Get("ETag") != etag || len(body) != 0 {
			t.Errorf("%s revalidation status=%d length=%d", method, status, len(body))
		}
	}
	status, h, body := artifactContentRequest(t, alice, url, http.MethodGet, map[string]string{"Range": "bytes=999-"})
	if status != http.StatusRequestedRangeNotSatisfiable || h.Get("Content-Range") != "bytes */"+strconv.Itoa(len(data)) || len(body) != 0 {
		t.Errorf("invalid range status=%d range=%q", status, h.Get("Content-Range"))
	}
	if err := os.WriteFile(object, data[:12], 0o600); err != nil {
		t.Fatal(err)
	}
	for _, headers := range []map[string]string{nil, {"Range": "bytes=0-1"}} {
		status, h, body := artifactContentRequest(t, alice, url, http.MethodGet, headers)
		if status != http.StatusServiceUnavailable || h.Get("Content-Range") != "" || h.Get("ETag") != "" ||
			!bytes.Contains(body, []byte("DOCUMENT_OBJECT_STORE_UNAVAILABLE")) || bytes.Contains(body, []byte(object)) {
			t.Fatalf("inconsistent size status=%d range=%q", status, h.Get("Content-Range"))
		}
	}
}
