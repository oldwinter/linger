package integration_test

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

// The Space's Human reads every active Document, whoever owns it and however
// it is bound; Get, the Library, search, the folder preview check and the SQL
// resolver agree. A Wiki page stays read-only, and the trash ends access.
func TestHumanReadsEveryActiveDocumentOfTheSpace(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _ := newRoomDocumentRealtimeEnv(t)
	ctx := context.Background()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	service := document.New(env.pool)
	wikiID := "wiki_read_rule_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO personal_wikis(id,tenant_id,owner_actor_id)
		VALUES($1,$2,'actor_acme_alice')`, wikiID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name, ownerID, ownerKind string
		wikiPage, writable       bool
	}{
		{name: "human", ownerID: "actor_acme_alice", ownerKind: "human", writable: true},
		{name: "agent", ownerID: "actor_acme_official", ownerKind: "agent", writable: true},
		{name: "wiki_page", ownerID: "actor_acme_official", ownerKind: "agent", wikiPage: true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			documentID := "document_read_rule_" + testCase.name + "_" + suffix
			if _, err := env.pool.Exec(ctx, `INSERT INTO documents(
				id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status
			) VALUES($1,$2,$3,'txt',$4,$5,$4,$5,'active')`,
				documentID, acmeTenant, "Read rule "+testCase.name+" "+suffix,
				testCase.ownerID, testCase.ownerKind); err != nil {
				t.Fatal(err)
			}
			if testCase.wikiPage {
				if _, err := env.pool.Exec(ctx, `INSERT INTO document_context_bindings(
					id,tenant_id,document_id,binding_kind,wiki_id,status,role
				) VALUES($1,$2,$3,'wiki_page',$4,'active','viewer')`,
					"binding_read_rule_"+suffix, acmeTenant, documentID, wikiID); err != nil {
					t.Fatal(err)
				}
			}
			assertHumanDocumentReader(t, env, service, documentID, true, testCase.writable)
			if _, err := env.pool.Exec(ctx, `UPDATE documents SET status='trashed',
				trashed_at=GREATEST(updated_at,clock_timestamp()),updated_at=GREATEST(updated_at,clock_timestamp())
				WHERE id=$1`, documentID); err != nil {
				t.Fatal(err)
			}
			assertHumanDocumentReader(t, env, service, documentID, false, false)
		})
	}
}

func assertHumanDocumentReader(
	t *testing.T, env *testEnv, service *document.Service, documentID string, readable, writable bool,
) {
	t.Helper()
	ctx := context.Background()
	value, getErr := service.Get(ctx, "account_alice", documentID)
	if readable != (getErr == nil) || (getErr != nil && !errors.Is(getErr, document.ErrNotFound)) {
		t.Fatalf("Get readable=%t error=%v", readable, getErr)
	}
	if getErr == nil && value.Capabilities.Write != writable {
		t.Fatalf("Get write=%t want %t", value.Capabilities.Write, writable)
	}
	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	preview, err := document.CanReadInTx(ctx, tx, "account_alice", documentID)
	if err != nil || preview != readable {
		t.Fatalf("CanReadInTx=%t error=%v want %t", preview, err, readable)
	}
	var title string
	if err := tx.QueryRow(ctx, `SELECT title FROM documents WHERE id=$1`, documentID).Scan(&title); err != nil {
		t.Fatal(err)
	}
	hits, err := service.Search(ctx, document.SearchInput{AccountID: "account_alice", Query: title, Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	if searched := slices.ContainsFunc(hits.Items, func(item document.Document) bool {
		return item.ID == documentID
	}); searched != readable {
		t.Fatalf("search contains=%t want %t", searched, readable)
	}
	var resolverRead, resolverWrite bool
	if err := tx.QueryRow(ctx, `SELECT coalesce(bool_or(can_read),false),coalesce(bool_or(can_write),false)
		FROM resolve_human_document_access_v2('account_alice',$1)`,
		documentID).Scan(&resolverRead, &resolverWrite); err != nil {
		t.Fatal(err)
	}
	if resolverRead != readable || resolverWrite != writable {
		t.Fatalf("resolver read=%t write=%t want %t %t", resolverRead, resolverWrite, readable, writable)
	}
}

// TestEnterpriseMultiHumanDocumentIsolation verifies #1398 against real PostgreSQL:
// in a multi-human tenant, a peer Human (Bob) MUST NOT receive implicit owner/read/write/delete
// access to another Human's (Alice's) unshared documents or Alice's Agent-owned documents,
// while explicit direct collaborator grants and active shared Room bindings grant only
// their declared role and immediately disappear on revocation.
func TestEnterpriseMultiHumanDocumentIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	service := document.New(env.pool)

	seedDoc := func(id, title, ownerID, ownerKind string) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO documents (
				id, tenant_id, title, format, owner_actor_id, owner_actor_kind,
				creator_actor_id, creator_actor_kind, status
			) VALUES ($1, $2, $3, 'txt', $4, $5, $4, $5, 'active')
		`, id, acmeTenant, title, ownerID, ownerKind); err != nil {
			t.Fatalf("seed document %s: %v", id, err)
		}
	}

	alicePrivateDoc := "doc_alice_private_" + suffix
	aliceAgentDoc := "doc_alice_agent_" + suffix
	directViewerDoc := "doc_direct_viewer_" + suffix
	sharedRoomDoc := "doc_shared_room_" + suffix

	seedDoc(alicePrivateDoc, "Alice Secret Payroll "+suffix, "actor_acme_alice", "human")
	seedDoc(aliceAgentDoc, "Alice Agent Draft "+suffix, "actor_acme_official", "agent")
	seedDoc(directViewerDoc, "Shared Viewer Spec "+suffix, "actor_acme_alice", "human")
	seedDoc(sharedRoomDoc, "Shared Room Plan "+suffix, "actor_acme_alice", "human")

	// Direct viewer collaborator grant for Bob on directViewerDoc (read-only, NOT write/owner).
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO document_direct_collaborators (
			id, tenant_id, document_id, target_actor_id, role, status, grantor_actor_id, version
		) VALUES ($1, $2, $3, 'actor_acme_bob', 'viewer', 'active', 'actor_acme_alice', 1)
	`, "collab_direct_viewer_"+suffix, acmeTenant, directViewerDoc); err != nil {
		t.Fatalf("grant direct viewer collaborator: %v", err)
	}

	// Shared Room with Alice + Bob, binding sharedRoomDoc as viewer.
	sharedRoomID := env.createRoom(alice, acmeTenant, "Doc Share Room "+suffix, "doc-share-room-"+suffix)
	if st, body := putRoomMember(t, env, alice, sharedRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add Bob to shared room: status=%d body=%s", st, body)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO document_context_bindings (
			id, tenant_id, document_id, binding_kind, room_id, status, role
		) VALUES ($1, $2, $3, 'room', $4, 'active', 'viewer')
	`, "bind_shared_room_"+suffix, acmeTenant, sharedRoomDoc, sharedRoomID); err != nil {
		t.Fatalf("bind document to shared room: %v", err)
	}

	// 1. Bob MUST NOT read, search, list, update, or delete Alice's unshared documents (human or agent owned).
	for _, isolatedDocID := range []string{alicePrivateDoc, aliceAgentDoc} {
		if _, err := service.Get(ctx, "account_bob", isolatedDocID); !errors.Is(err, document.ErrNotFound) {
			t.Fatalf("Bob service.Get(%s) err=%v, want ErrNotFound", isolatedDocID, err)
		}
		tx, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		canRead, err := document.CanReadInTx(ctx, tx, "account_bob", isolatedDocID)
		if err != nil || canRead {
			_ = tx.Rollback(ctx)
			t.Fatalf("Bob CanReadInTx(%s) = (%t, %v), want (false, nil)", isolatedDocID, canRead, err)
		}
		var resolverRead, resolverWrite bool
		if err := tx.QueryRow(ctx, `
			SELECT coalesce(bool_or(can_read), false), coalesce(bool_or(can_write), false)
			FROM resolve_human_document_access_v2('account_bob', $1)
		`, isolatedDocID).Scan(&resolverRead, &resolverWrite); err != nil {
			_ = tx.Rollback(ctx)
			t.Fatal(err)
		}
		_ = tx.Rollback(ctx)
		if resolverRead || resolverWrite {
			t.Fatalf("Bob resolve_human_document_access_v2(%s) = (read=%t, write=%t), want (false, false)", isolatedDocID, resolverRead, resolverWrite)
		}

		if st, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+isolatedDocID, nil, ""); st != http.StatusNotFound {
			t.Fatalf("Bob GET /v0/documents/%s status=%d want 404 body=%s", isolatedDocID, st, body)
		}
		if st, _, body := env.request(bob, http.MethodPatch, "/v0/documents/"+isolatedDocID, map[string]any{"title": "Pwned"}, ""); st != http.StatusNotFound {
			t.Fatalf("Bob PATCH /v0/documents/%s status=%d want 404 body=%s", isolatedDocID, st, body)
		}
		if st, _, body := env.request(bob, http.MethodDelete, "/v0/documents/"+isolatedDocID, nil, "bob-del-"+isolatedDocID); st != http.StatusNotFound {
			t.Fatalf("Bob DELETE /v0/documents/%s status=%d want 404 body=%s", isolatedDocID, st, body)
		}
	}

	// Bob's Library listing and search MUST NOT include Alice's unshared documents.
	for _, endpoint := range []string{
		"/v0/library/documents?view=shared&limit=100",
		"/v0/tenants/" + acmeTenant + "/me/shared-document-tree",
	} {
		if st, _, body := env.request(bob, http.MethodGet, endpoint, nil, ""); st != http.StatusOK ||
			strings.Contains(string(body), alicePrivateDoc) || strings.Contains(string(body), aliceAgentDoc) {
			t.Fatalf("Bob GET %s leaked Alice docs: status=%d body=%s", endpoint, st, body)
		}
	}
	bobHits, err := service.Search(ctx, document.SearchInput{AccountID: "account_bob", Query: suffix, Limit: 100})
	if err != nil {
		t.Fatalf("Bob service.Search: %v", err)
	}
	for _, item := range bobHits.Items {
		if item.ID == alicePrivateDoc || item.ID == aliceAgentDoc {
			t.Fatalf("Bob service.Search leaked unshared Alice document: %s", item.ID)
		}
	}

	// 2. Direct viewer collaborator grants Bob read-only access (GET 200 write=false; PATCH/DELETE 403).
	val, err := service.Get(ctx, "account_bob", directViewerDoc)
	if err != nil || val.Capabilities.Write || val.Capabilities.Delete {
		t.Fatalf("Bob direct viewer Get = (write=%t delete=%t err=%v), want read-only", val.Capabilities.Write, val.Capabilities.Delete, err)
	}
	if st, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+directViewerDoc, nil, ""); st != http.StatusOK {
		t.Fatalf("Bob GET direct viewer doc status=%d want 200 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPatch, "/v0/documents/"+directViewerDoc, map[string]any{"title": "Illegal Edit"}, ""); st != http.StatusNotFound && st != http.StatusForbidden {
		t.Fatalf("Bob PATCH direct viewer doc status=%d want 404/403 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodDelete, "/v0/documents/"+directViewerDoc, nil, "bob-del-viewer-"+suffix); st != http.StatusNotFound && st != http.StatusForbidden {
		t.Fatalf("Bob DELETE direct viewer doc status=%d want 404/403 body=%s", st, body)
	}

	// 3. Shared Room binding grants Bob access while an active Room member, and revoking membership ends access.
	if st, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+sharedRoomDoc, nil, ""); st != http.StatusOK {
		t.Fatalf("Bob GET shared room doc status=%d want 200 body=%s", st, body)
	}
	assertMemberRemovalSucceeds(t, env, alice, sharedRoomID, "actor_acme_bob")
	if st, _, body := env.request(bob, http.MethodGet, "/v0/documents/"+sharedRoomDoc, nil, ""); st != http.StatusNotFound {
		t.Fatalf("Bob GET shared room doc after removal status=%d want 404 body=%s", st, body)
	}

	// 4. Positive control: Alice retains full owner read/write access on both her own and her Agent's documents.
	assertHumanDocumentReader(t, env, service, alicePrivateDoc, true, true)
	assertHumanDocumentReader(t, env, service, aliceAgentDoc, true, true)
}
