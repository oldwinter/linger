package document

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestEnterpriseAgentAndProvisionerDocumentIsolation1398Postgres(t *testing.T) {
	databaseURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if databaseURL == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	defer pool.Close()

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	tenantID := "ten_1398_" + suffix
	accAlice := "acc_1398_a_" + suffix
	accBob := "acc_1398_b_" + suffix
	actorAlice := "act_1398_a_" + suffix
	actorBob := "act_1398_b_" + suffix
	actorBobAgent := "act_1398_ba_" + suffix
	actorAliceAgent := "act_1398_aa_" + suffix
	agentBobMgmt := "agent_1398_b_" + suffix
	agentAliceMgmt := "agent_1398_a_" + suffix
	alicePrivDoc := "doc_1398_apriv_" + suffix
	bobAgentDoc := "doc_1398_bapriv_" + suffix
	sharedDoc := "doc_1398_shared_" + suffix
	aliceSecretRoom := "room_1398_sec_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{`DELETE FROM document_direct_collaborators WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM document_context_bindings WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM document_recent_opens WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM documents WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM room_members WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM rooms WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM agent_registrations WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM actors WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM accounts WHERE id IN ($1,$2)`, []any{accAlice, accBob}},
		} {
			_, _ = pool.Exec(cleanCtx, stmt.sql, stmt.args...)
		}
	})

	stmts := []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO accounts(id,email,password_hash) VALUES
			($1,$2,'hash'),($3,$4,'hash')`,
			[]any{accAlice, "alice1398_" + suffix + "@example.com", accBob, "bob1398_" + suffix + "@example.com"}},
		{`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
			($1,$5,'human','Alice',$2,NULL),
			($3,$5,'human','Bob',$4,NULL),
			($6,$5,'agent','Alice Bot',NULL,$7),
			($8,$5,'agent','Bob AnotherMe',NULL,$9)`,
			[]any{actorAlice, accAlice, actorBob, accBob, tenantID,
				actorAliceAgent, "alicebot1398_" + suffix,
				actorBobAgent, "bobam1398_" + suffix}},
		// Alice owns Alice Bot. Admin Alice provisions Bob's AnotherMe
		// (created_by=Alice, represented_human=Bob, user_artifact_owner=Bob).
		{`INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
			created_by_actor_id,agent_type,represented_human_actor_id,user_artifact_owner_actor_id,
			computer_id,local_runtime_type,workspace_grant_id
		) VALUES
			($1,$3,$2,'active','Alice Bot','test-model',$4,'anotherme',$4,$4,'comp_1','codex','grant_1'),
			($5,$3,$6,'active','Bob AnotherMe','test-model',$4,'anotherme',$7,$7,'comp_2','codex','grant_2')`,
			[]any{actorAliceAgent, agentAliceMgmt, tenantID, actorAlice, actorBobAgent, agentBobMgmt, actorBob}},
		{`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'SECRET_LAYOFF_LIST_2026',$3)`,
			[]any{aliceSecretRoom, tenantID, actorAlice}},
		{`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES($1,$2,$3,'owner',$3)`,
			[]any{aliceSecretRoom, tenantID, actorAlice}},
		{`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status) VALUES
			($1,$4,'Alice M&A Confidential','plain_text',$5,'human',$5,'human','active'),
			($2,$4,'Bob AnotherMe Private','plain_text',$6,'agent',$6,'agent','active'),
			($3,$4,'Shared Briefing','plain_text',$5,'human',$5,'human','active')`,
			[]any{alicePrivDoc, bobAgentDoc, sharedDoc, tenantID, actorAlice, actorBobAgent}},
		{`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,role,status)
			VALUES($1,$2,$3,'room',$4,'editor','active')`,
			[]any{"bind_1398_" + suffix, tenantID, sharedDoc, aliceSecretRoom}},
		{`INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version)
			VALUES($1,$2,$3,$4,'viewer','active',$5,1)`,
			[]any{"collab_1398_" + suffix, tenantID, sharedDoc, actorBob, actorAlice}},
	}
	for _, st := range stmts {
		if _, err := pool.Exec(ctx, st.sql, st.args...); err != nil {
			t.Fatalf("seed %s: %v", st.sql, err)
		}
	}

	svc := New(pool)

	// 1. P0: Bob's Agent must not resolve, list, or comment-read Alice's private document.
	var bobAgentRows int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM resolve_agent_document_access_v2($1,$2)`, agentBobMgmt, alicePrivDoc).Scan(&bobAgentRows); err != nil {
		t.Fatalf("resolve_agent_document_access_v2(bobAgent, alicePrivDoc): %v", err)
	}
	if bobAgentRows != 0 {
		t.Fatalf("Bob's Agent got %d access rows on Alice's private document, want 0", bobAgentRows)
	}
	var commentReadable bool
	if err := pool.QueryRow(ctx, `SELECT document_comment_agent_readable($1,$2,$3)`, tenantID, alicePrivDoc, actorBobAgent).Scan(&commentReadable); err != nil {
		t.Fatalf("document_comment_agent_readable: %v", err)
	}
	if commentReadable {
		t.Fatal("document_comment_agent_readable leaked Alice's private document to Bob's Agent")
	}
	bobFiles, err := svc.ListAgentFiles(ctx, tenantID, agentBobMgmt, "", 100, false)
	if err != nil {
		t.Fatalf("ListAgentFiles(bobAgent): %v", err)
	}
	for _, f := range bobFiles {
		if f.DocumentID == alicePrivDoc {
			t.Fatalf("ListAgentFiles leaked Alice's private doc to Bob's Agent: %+v", f)
		}
	}
	// Sanity: Alice's own Agent keeps owner access to Alice's private document.
	var aliceAgentRole string
	if err := pool.QueryRow(ctx, `SELECT content_role FROM resolve_agent_document_access_v2($1,$2) WHERE can_read AND can_write`, agentAliceMgmt, alicePrivDoc).Scan(&aliceAgentRole); err != nil || aliceAgentRole != "owner" {
		t.Fatalf("Alice's Agent access to Alice's doc = (%q, %v), want (owner, nil)", aliceAgentRole, err)
	}

	// 2. P1: Provisioning Admin Alice must not inherit access to Bob's AnotherMe document.
	if _, err := svc.Get(ctx, accAlice, bobAgentDoc); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Provisioning Admin Alice Get(bobAgentDoc) err = %v, want ErrNotFound", err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	aliceAccess, err := currentActorAccess(ctx, tx, tenantID, bobAgentDoc, actorAlice)
	_ = tx.Rollback(ctx)
	if err != nil {
		t.Fatalf("currentActorAccess(alice, bobAgentDoc): %v", err)
	}
	if aliceAccess.CanRead || aliceAccess.CanWrite {
		t.Fatalf("Provisioning Admin Alice leaked access via currentActorAccess: %+v", aliceAccess)
	}
	if docBob, err := svc.Get(ctx, accBob, bobAgentDoc); err != nil || docBob.ID != bobAgentDoc {
		t.Fatalf("Bob Get(bobAgentDoc) = (%q, %v), want owner access", docBob.ID, err)
	}

	// 3. P1: Bob reading directly-shared doc must not see Alice's unshared private room name in sources.
	docForBob, err := svc.Get(ctx, accBob, sharedDoc)
	if err != nil {
		t.Fatalf("Bob Get(sharedDoc): %v", err)
	}
	for _, src := range docForBob.From {
		if src.ContextID == aliceSecretRoom || strings.Contains(src.Label, "SECRET_LAYOFF_LIST") {
			t.Fatalf("Bob Get(sharedDoc) leaked unshared private room source: %+v", src)
		}
	}
	docForAlice, err := svc.Get(ctx, accAlice, sharedDoc)
	if err != nil {
		t.Fatalf("Alice Get(sharedDoc): %v", err)
	}
	foundAliceRoom := false
	for _, src := range docForAlice.From {
		if src.ContextID == aliceSecretRoom {
			foundAliceRoom = true
		}
	}
	if !foundAliceRoom {
		t.Fatalf("Alice Get(sharedDoc) missing her own room source: %+v", docForAlice.From)
	}
}
