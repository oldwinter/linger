package document

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func registerCleanupStep(register func(func()), reportErr func(string, ...any), label string, fn func() error) {
	register(func() {
		if err := fn(); err != nil {
			reportErr("%s: %v", label, err)
		}
	})
}

func TestIsolatedCommentAccessCleanupOrderAndErrorPropagation(t *testing.T) {
	var stack []func()
	register := func(fn func()) { stack = append(stack, fn) }
	var events []string
	var reported []string
	reportErr := func(format string, args ...any) {
		reported = append(reported, fmt.Sprintf(format, args...))
	}

	register(func() { events = append(events, "close_control") })
	registerCleanupStep(register, reportErr, "drop isolated test db", func() error {
		events = append(events, "drop_db")
		return errors.New("simulated drop failure")
	})
	register(func() { events = append(events, "close_pool") })
	registerCleanupStep(register, reportErr, "close observer conn", func() error {
		events = append(events, "close_observer")
		return errors.New("simulated observer close failure")
	})

	for i := len(stack) - 1; i >= 0; i-- {
		stack[i]()
	}

	wantOrder := "close_observer,close_pool,drop_db,close_control"
	if got := strings.Join(events, ","); got != wantOrder {
		t.Fatalf("cleanup LIFO order=%s want=%s", got, wantOrder)
	}
	if len(reported) != 2 ||
		!strings.Contains(reported[0], "simulated observer close failure") ||
		!strings.Contains(reported[1], "simulated drop failure") {
		t.Fatalf("cleanup reported errors=%v want both observer and drop errors", reported)
	}
}

// setupIsolatedCommentAccessPool creates a private migrated PostgreSQL database
// with an explicit connection budget and a dedicated lock-observer connection.
// Cleanups run in LIFO order: close observer/test pool -> DROP DATABASE ->
// close control pool, propagating any teardown failure to t.
func setupIsolatedCommentAccessPool(t *testing.T) (*pgxpool.Pool, *pgx.Conn) {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}

	setupCtx, setupCancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer setupCancel()

	controlCfg, err := pgxpool.ParseConfig(controlURL)
	if err != nil {
		t.Fatalf("parse control db url: %v", err)
	}
	controlCfg.MaxConns = 2
	controlPool, err := pgxpool.NewWithConfig(setupCtx, controlCfg)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "comment_access_2987_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(setupCtx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	registerCleanupStep(t.Cleanup, t.Errorf, "drop isolated test db "+dbName, func() error {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, dropErr := controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
		return dropErr
	})

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	if err := migrations.Up(setupCtx, testDBURL); err != nil {
		t.Fatalf("migrations.Up(%s): %v", dbName, err)
	}

	poolCfg, err := pgxpool.ParseConfig(testDBURL)
	if err != nil {
		t.Fatalf("parse isolated test db url: %v", err)
	}
	// Reserve explicit headroom above GOMAXPROCS=2 defaults so concurrent
	// writers and lock-holding transactions cannot starve each other.
	poolCfg.MaxConns = 12
	pool, err := pgxpool.NewWithConfig(setupCtx, poolCfg)
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)

	// Dedicated connection outside the pool so lock observation cannot block on
	// pool exhaustion.
	observerConn, err := pgx.Connect(setupCtx, testDBURL)
	if err != nil {
		t.Fatalf("connect dedicated observer conn: %v", err)
	}
	registerCleanupStep(t.Cleanup, t.Errorf, "close observer conn", func() error {
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return observerConn.Close(closeCtx)
	})

	return pool, observerConn
}

func TestCommentMutationAndReplyAuthorizeBeforeMentionResolutionPostgres(t *testing.T) {
	pool, observerConn := setupIsolatedCommentAccessPool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	tenantA := "tenant_2987_a_" + suffix
	tenantB := "tenant_2987_b_" + suffix

	accAlice := "acc_2987_alice_" + suffix
	accDave := "acc_2987_dave_" + suffix
	accCharlie := "acc_2987_charlie_" + suffix
	accBob := "acc_2987_bob_" + suffix

	actorAlice := "actor_2987_alice_" + suffix
	actorDave := "actor_2987_dave_" + suffix
	actorCharlie := "actor_2987_charlie_" + suffix
	actorBob := "actor_2987_bob_" + suffix

	actorAgentAlice := "actor_2987_agent_a_" + suffix
	actorAgentRevoked := "actor_2987_agent_rev_" + suffix
	actorAgentCharlie := "actor_2987_agent_c_" + suffix
	actorAgentBob := "actor_2987_agent_b_" + suffix

	agentMgmtAlice := "agent_2987_a_" + suffix
	agentMgmtRevoked := "agent_2987_rev_" + suffix
	agentMgmtCharlie := "agent_2987_c_" + suffix
	agentMgmtBob := "agent_2987_b_" + suffix

	roomA := "room_2987_a_" + suffix
	docID := "doc_2987_" + suffix
	revID := "rev_2987_" + suffix
	collabDaveID := "collab_2987_dave_" + suffix
	credAliceID := "cred_2987_a_" + suffix
	credBobID := "cred_2987_b_" + suffix
	credRevokedID := "cred_2987_rev_" + suffix

	stateBytes := []byte("synthetic-body-2987")
	stateSum := sha256.Sum256(stateBytes)
	stateHash := hex.EncodeToString(stateSum[:])
	credAliceHash := sha256.Sum256([]byte(credAliceID))
	credBobHash := sha256.Sum256([]byte(credBobID))
	credRevokedHash := sha256.Sum256([]byte(credRevokedID))

	seedQueries := []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO accounts(id,email,password_hash) VALUES
			($1,$1||'@example.invalid','x'),
			($2,$2||'@example.invalid','x'),
			($3,$3||'@example.invalid','x'),
			($4,$4||'@example.invalid','x')`,
			[]any{accAlice, accDave, accCharlie, accBob}},
		{`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
			($1,$5,'human','Alice',$2,NULL),
			($3,$5,'human','Dave',$4,NULL),
			($6,$5,'human','Charlie',$7,NULL),
			($8,$9,'human','Bob',$10,NULL),
			($11,$5,'agent','Agent Alice',NULL,'agent-a-'||$15),
			($12,$5,'agent','Agent Revoked',NULL,'agent-r-'||$15),
			($13,$5,'agent','Agent Charlie',NULL,'agent-c-'||$15),
			($14,$9,'agent','Agent Bob',NULL,'agent-b-'||$15)`,
			[]any{
				actorAlice, accAlice, actorDave, accDave, tenantA,
				actorCharlie, accCharlie, actorBob, tenantB, accBob,
				actorAgentAlice, actorAgentRevoked, actorAgentCharlie, actorAgentBob, suffix,
			}},
		{`INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
			created_by_actor_id,visibility_scope,computer_id,local_runtime_type,workspace_grant_id
		) VALUES
			($1,$5,$2,'active','agent a','test-model',$6,'workspace','comp_a','codex','grant_a'),
			($3,$5,$4,'revoked','agent rev','test-model',$6,'workspace','comp_r','codex','grant_r'),
			($7,$5,$8,'active','agent c','test-model',$9,'sponsor','comp_c','codex','grant_c'),
			($10,$11,$12,'active','agent b','test-model',$13,'sponsor','comp_b','codex','grant_b')`,
			[]any{
				actorAgentAlice, agentMgmtAlice,
				actorAgentRevoked, agentMgmtRevoked,
				tenantA, actorAlice,
				actorAgentCharlie, agentMgmtCharlie, actorCharlie,
				actorAgentBob, tenantB, agentMgmtBob, actorBob,
			}},
		{`INSERT INTO agent_access_credentials(id,token_hash,tenant_id,agent_actor_id,agent_management_id,label,expires_at) VALUES
			($1,$2,$3,$4,$5,'test-2987-a',clock_timestamp()+interval '1 hour'),
			($6,$7,$8,$9,$10,'test-2987-b',clock_timestamp()+interval '1 hour'),
			($11,$12,$3,$4,$5,'test-2987-rev',clock_timestamp()-interval '1 minute')`,
			[]any{
				credAliceID, credAliceHash[:], tenantA, actorAgentAlice, agentMgmtAlice,
				credBobID, credBobHash[:], tenantB, actorAgentBob, agentMgmtBob,
				credRevokedID, credRevokedHash[:],
			}},
		{`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'Room A',$3)`,
			[]any{roomA, tenantA, actorAlice}},
		{`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),
			($1,$2,$4,'member',$3),
			($1,$2,$5,'member',$3)`,
			[]any{roomA, tenantA, actorAlice, actorAgentAlice, actorAgentRevoked}},
		{`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,'Comment Access Doc','blocknote',$3,'human',$3,'human','active')`,
			[]any{docID, tenantA, actorAlice}},
		{`INSERT INTO document_revisions(
			id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
			state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id
		) VALUES($1,$2,$3,1,'\x01',repeat('a',64),$4,$5,'[]'::jsonb,$6)`,
			[]any{revID, tenantA, docID, stateBytes, stateHash, actorAlice}},
		{`INSERT INTO document_bodies(document_id,seq,state,state_vector,asset_ids,thread_ids,last_editor_ids)
			VALUES($1,1,$2,'\x01',ARRAY[]::text[],ARRAY[]::text[],ARRAY[$3]::text[])`,
			[]any{docID, stateBytes, actorAlice}},
		{`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role)
			VALUES('bind_2987_'||$1,$2,$3,'room',$4,'active','editor')`,
			[]any{suffix, tenantA, docID, roomA}},
		{`INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version)
			VALUES($1,$2,$3,$4,'viewer','active',$5,1)`,
			[]any{collabDaveID, tenantA, docID, actorDave, actorAlice}},
	}
	for i, q := range seedQueries {
		if _, err := pool.Exec(ctx, q.sql, q.args...); err != nil {
			t.Fatalf("seed query %d failed: %v", i, err)
		}
	}

	comments := NewCommentService(pool, nil)
	durableHead := &DurableHeadSelector{
		PersistedSeq:     1,
		StateHash:        stateHash,
		StateHashVersion: 1,
	}
	roomCtx := &CurrentContextSelector{BindingKind: "room", ContextID: roomA}

	created, err := comments.CreateThread(ctx, CreateThreadInput{
		AccountID:      accAlice,
		DocumentID:     docID,
		CurrentContext: roomCtx,
		Anchor:         &AnchorInput{QuotedText: "anchor quote", BlockID: "blk_1"},
		Segments:       []Segment{{Type: "text", Content: "Initial comment"}},
	})
	if err != nil {
		t.Fatalf("CreateThread(active): %v", err)
	}
	activeThreadID := created.Thread.ID
	activeCommentID := created.Thread.Comments[0].ID

	secondThread, err := comments.CreateThread(ctx, CreateThreadInput{
		AccountID:  accAlice,
		DocumentID: docID,
		Anchor:     &AnchorInput{QuotedText: "other thread quote", BlockID: "blk_other"},
		Segments:   []Segment{{Type: "text", Content: "Other thread comment"}},
	})
	if err != nil {
		t.Fatalf("CreateThread(second): %v", err)
	}
	otherThreadCommentID := secondThread.Thread.Comments[0].ID

	orphanedCreated, err := comments.CreateThread(ctx, CreateThreadInput{
		AccountID:  accAlice,
		DocumentID: docID,
		Anchor:     &AnchorInput{QuotedText: "orphan quote", BlockID: "blk_orphan"},
		Segments:   []Segment{{Type: "text", Content: "Orphaned comment"}},
	})
	if err != nil {
		t.Fatalf("CreateThread(orphaned): %v", err)
	}
	orphanedThreadID := orphanedCreated.Thread.ID
	orphanedCommentID := orphanedCreated.Thread.Comments[0].ID
	if _, err := pool.Exec(ctx, `UPDATE room_document_comment_threads SET anchor_status='orphaned' WHERE id=$1`, orphanedThreadID); err != nil {
		t.Fatalf("mark thread orphaned: %v", err)
	}

	type snapshot struct {
		comments       int
		docEvents      int
		roomEvents     int
		runtimeInputs  int
		commandReplays int
	}
	takeSnapshot := func() snapshot {
		t.Helper()
		snapCtx, snapCancel := context.WithTimeout(ctx, 5*time.Second)
		defer snapCancel()
		var s snapshot
		if err := pool.QueryRow(snapCtx, `SELECT
			(SELECT count(*) FROM room_document_comments WHERE document_id=$1),
			(SELECT count(*) FROM document_events WHERE document_id=$1),
			(SELECT count(*) FROM room_events WHERE room_id=$2),
			(SELECT count(*) FROM agent_runtime_inputs WHERE source_inbox_id='document:'||$1),
			(SELECT count(*) FROM command_replays WHERE scope LIKE $3)`,
			docID, roomA, "%"+suffix+"%",
		).Scan(&s.comments, &s.docEvents, &s.roomEvents, &s.runtimeInputs, &s.commandReplays); err != nil {
			t.Fatalf("snapshot query: %v", err)
		}
		return s
	}

	unknownRefSegments := []Segment{
		{Type: "text", Content: "ping "},
		{Type: "reference", Content: "@missing", ActorID: "actor_nonexistent_" + suffix},
	}
	validAgentRefSegments := []Segment{
		{Type: "text", Content: "ping "},
		{Type: "reference", Content: "@agent", ActorID: actorAgentAlice},
	}
	revokedAgentRefSegments := []Segment{
		{Type: "text", Content: "ping "},
		{Type: "reference", Content: "@revoked", ActorID: actorAgentRevoked},
	}
	validHumanRefSegments := []Segment{
		{Type: "text", Content: "ping "},
		{Type: "reference", Content: "@alice", ActorID: actorAlice},
	}

	t.Run("Update returns uniform pgx.ErrNoRows for unauthorized, cross-tenant, and missing targets", func(t *testing.T) {
		before := takeSnapshot()
		cases := []struct {
			name      string
			accountID string
			commentID string
			segments  []Segment
		}{
			{"cross-tenant unknown ref", accBob, activeCommentID, unknownRefSegments},
			{"cross-tenant valid tenantA ref", accBob, activeCommentID, validAgentRefSegments},
			{"same-tenant no-access unknown ref", accCharlie, activeCommentID, unknownRefSegments},
			{"missing comment unknown ref", accBob, "document_comment_missing_" + suffix, unknownRefSegments},
			{"cross-tenant orphaned thread unknown ref", accBob, orphanedCommentID, unknownRefSegments},
			{"authorized author orphaned thread plain", accAlice, orphanedCommentID, []Segment{{Type: "text", Content: "plain"}}},
			{"authorized author orphaned thread valid ref", accAlice, orphanedCommentID, validAgentRefSegments},
		}
		for _, tc := range cases {
			if _, err := comments.Update(ctx, UpdateInput{
				AccountID:       tc.accountID,
				CommentID:       tc.commentID,
				ExpectedVersion: 1,
				Segments:        tc.segments,
				DurableHead:     durableHead,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("Update(%s) err=%v want pgx.ErrNoRows", tc.name, err)
			}
		}
		if after := takeSnapshot(); after != before {
			t.Fatalf("rejected Update calls mutated state: before=%+v after=%+v", before, after)
		}
	})

	t.Run("Reply returns uniform pgx.ErrNoRows for unauthorized, cross-tenant, missing, and orphaned targets", func(t *testing.T) {
		before := takeSnapshot()
		cases := []struct {
			name      string
			accountID string
			threadID  string
			segments  []Segment
		}{
			{"cross-tenant unknown ref", accBob, activeThreadID, unknownRefSegments},
			{"cross-tenant valid tenantA ref", accBob, activeThreadID, validAgentRefSegments},
			{"same-tenant no-access unknown ref", accCharlie, activeThreadID, unknownRefSegments},
			{"missing thread unknown ref", accBob, "document_thread_missing_" + suffix, unknownRefSegments},
			{"orphaned thread unknown ref by authorized human", accAlice, orphanedThreadID, unknownRefSegments},
		}
		for _, tc := range cases {
			if _, err := comments.Reply(ctx, ReplyInput{
				AccountID:   tc.accountID,
				ThreadID:    tc.threadID,
				Segments:    tc.segments,
				DurableHead: durableHead,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("Reply(%s) err=%v want pgx.ErrNoRows", tc.name, err)
			}
		}
		if after := takeSnapshot(); after != before {
			t.Fatalf("rejected Reply calls mutated state: before=%+v after=%+v", before, after)
		}
	})

	t.Run("ReplyForAgent returns uniform pgx.ErrNoRows for unauthorized, cross-tenant, revoked-agent, missing, and orphaned targets", func(t *testing.T) {
		before := takeSnapshot()
		cases := []struct {
			name      string
			agentMgmt string
			threadID  string
			segments  []Segment
		}{
			{"cross-tenant agent unknown ref", agentMgmtBob, activeThreadID, unknownRefSegments},
			{"cross-tenant agent valid tenantA human ref", agentMgmtBob, activeThreadID, validHumanRefSegments},
			{"same-tenant no-access agent unknown ref", agentMgmtCharlie, activeThreadID, unknownRefSegments},
			{"revoked agent valid human ref", agentMgmtRevoked, activeThreadID, validHumanRefSegments},
			{"revoked agent unknown ref", agentMgmtRevoked, activeThreadID, unknownRefSegments},
			{"missing thread unknown ref", agentMgmtBob, "document_thread_missing_" + suffix, unknownRefSegments},
			{"orphaned thread unknown ref by authorized agent", agentMgmtAlice, orphanedThreadID, unknownRefSegments},
		}
		for i, tc := range cases {
			callCtx := ctx
			if tc.agentMgmt == agentMgmtBob {
				callCtx = agentcredential.WithPrincipal(ctx, agentcredential.Principal{
					CredentialID: credBobID, TenantID: tenantB, AgentActorID: actorAgentBob, AgentID: agentMgmtBob,
				})
			}
			if _, err := comments.ReplyForAgent(callCtx, AgentReplyInput{
				AgentManagementID: tc.agentMgmt,
				ThreadID:          tc.threadID,
				IdempotencyKey:    fmt.Sprintf("unauth-agent-reply-%d-%s", i, suffix),
				Segments:          tc.segments,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("ReplyForAgent(%s) err=%v want pgx.ErrNoRows", tc.name, err)
			}
		}
		// Revoked agent credential still fails with ErrCommentForbidden before authority or mention checks.
		revokedCtx := agentcredential.WithPrincipal(ctx, agentcredential.Principal{
			CredentialID: credRevokedID, TenantID: tenantA, AgentActorID: actorAgentAlice, AgentID: agentMgmtAlice,
		})
		if _, err := comments.ReplyForAgent(revokedCtx, AgentReplyInput{
			AgentManagementID: agentMgmtAlice,
			ThreadID:          activeThreadID,
			IdempotencyKey:    "revoked-agent-reply-" + suffix,
			Segments:          unknownRefSegments,
		}); !errors.Is(err, ErrCommentForbidden) {
			t.Fatalf("ReplyForAgent(revoked credential) err=%v want ErrCommentForbidden", err)
		}
		if after := takeSnapshot(); after != before {
			t.Fatalf("rejected ReplyForAgent calls mutated state: before=%+v after=%+v", before, after)
		}
	})

	t.Run("normal input controls reject empty body, invalid parent IDs, and inactive agents", func(t *testing.T) {
		before := takeSnapshot()

		// Empty segments or empty content -> ErrCommentInvalidInput across Update, Reply, and ReplyForAgent.
		for name, emptySegs := range map[string][]Segment{
			"nil segments":   nil,
			"empty slice":    {},
			"empty text seg": {{Type: "text", Content: ""}},
		} {
			if _, err := comments.Update(ctx, UpdateInput{
				AccountID:       accAlice,
				CommentID:       activeCommentID,
				ExpectedVersion: 1,
				Segments:        emptySegs,
			}); !errors.Is(err, ErrCommentInvalidInput) {
				t.Fatalf("Update(%s) err=%v want ErrCommentInvalidInput", name, err)
			}
			if _, err := comments.Reply(ctx, ReplyInput{
				AccountID: accAlice,
				ThreadID:  activeThreadID,
				Segments:  emptySegs,
			}); !errors.Is(err, ErrCommentInvalidInput) {
				t.Fatalf("Reply(%s) err=%v want ErrCommentInvalidInput", name, err)
			}
			if _, err := comments.ReplyForAgent(ctx, AgentReplyInput{
				AgentManagementID: agentMgmtAlice,
				ThreadID:          activeThreadID,
				IdempotencyKey:    "empty-agent-reply-" + name + "-" + suffix,
				Segments:          emptySegs,
			}); !errors.Is(err, ErrCommentInvalidInput) {
				t.Fatalf("ReplyForAgent(%s) err=%v want ErrCommentInvalidInput", name, err)
			}
		}

		// Invalid parent comment IDs: malformed syntax -> ErrCommentInvalidInput;
		// missing or cross-thread parent -> pgx.ErrNoRows.
		malformedParent := "bad\x00parent"
		if _, err := comments.Reply(ctx, ReplyInput{
			AccountID:       accAlice,
			ThreadID:        activeThreadID,
			ParentCommentID: &malformedParent,
			Segments:        []Segment{{Type: "text", Content: "bad parent syntax"}},
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("Reply(malformed parent) err=%v want ErrCommentInvalidInput", err)
		}
		if _, err := comments.ReplyForAgent(ctx, AgentReplyInput{
			AgentManagementID: agentMgmtAlice,
			ThreadID:          activeThreadID,
			IdempotencyKey:    "malformed-parent-agent-" + suffix,
			ParentCommentID:   &malformedParent,
			Segments:          []Segment{{Type: "text", Content: "bad parent syntax"}},
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("ReplyForAgent(malformed parent) err=%v want ErrCommentInvalidInput", err)
		}

		missingParent := "document_comment_missing_parent_" + suffix
		for label, parentID := range map[string]string{
			"missing parent":      missingParent,
			"cross-thread parent": otherThreadCommentID,
		} {
			pid := parentID
			if _, err := comments.Reply(ctx, ReplyInput{
				AccountID:       accAlice,
				ThreadID:        activeThreadID,
				ParentCommentID: &pid,
				Segments:        []Segment{{Type: "text", Content: "invalid parent"}},
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("Reply(%s) err=%v want pgx.ErrNoRows", label, err)
			}
			if _, err := comments.ReplyForAgent(ctx, AgentReplyInput{
				AgentManagementID: agentMgmtAlice,
				ThreadID:          activeThreadID,
				IdempotencyKey:    "invalid-parent-agent-" + label + "-" + suffix,
				ParentCommentID:   &pid,
				Segments:          []Segment{{Type: "text", Content: "invalid parent"}},
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("ReplyForAgent(%s) err=%v want pgx.ErrNoRows", label, err)
			}
		}

		// Mentioning an inactive (revoked) agent is rejected with ErrCommentInvalidInput.
		if _, err := comments.Update(ctx, UpdateInput{
			AccountID:       accAlice,
			CommentID:       activeCommentID,
			ExpectedVersion: 1,
			Segments:        revokedAgentRefSegments,
			DurableHead:     durableHead,
			CurrentContext:  roomCtx,
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("Update(revoked agent mention) err=%v want ErrCommentInvalidInput", err)
		}
		if _, err := comments.Reply(ctx, ReplyInput{
			AccountID:      accAlice,
			ThreadID:       activeThreadID,
			Segments:       revokedAgentRefSegments,
			DurableHead:    durableHead,
			CurrentContext: roomCtx,
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("Reply(revoked agent mention) err=%v want ErrCommentInvalidInput", err)
		}

		if after := takeSnapshot(); after != before {
			t.Fatalf("normal control rejections mutated state: before=%+v after=%+v", before, after)
		}
	})

	t.Run("authorized callers preserve error semantics, mention handling, and durable writes", func(t *testing.T) {
		before := takeSnapshot()

		// Non-author with read access gets ErrCommentForbidden on plain or valid-mention Update,
		// while preserving ErrCommentInvalidInput when mention resolution fails.
		if _, err := comments.Update(ctx, UpdateInput{
			AccountID:       accDave,
			CommentID:       activeCommentID,
			ExpectedVersion: 1,
			Segments:        []Segment{{Type: "text", Content: "non-author edit"}},
		}); !errors.Is(err, ErrCommentForbidden) {
			t.Fatalf("non-author Update(plain) err=%v want ErrCommentForbidden", err)
		}
		if _, err := comments.Update(ctx, UpdateInput{
			AccountID:       accDave,
			CommentID:       activeCommentID,
			ExpectedVersion: 1,
			Segments:        validAgentRefSegments,
			DurableHead:     durableHead,
		}); !errors.Is(err, ErrCommentForbidden) {
			t.Fatalf("non-author Update(valid ref) err=%v want ErrCommentForbidden", err)
		}
		if _, err := comments.Update(ctx, UpdateInput{
			AccountID:       accDave,
			CommentID:       activeCommentID,
			ExpectedVersion: 1,
			Segments:        unknownRefSegments,
			DurableHead:     durableHead,
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("non-author Update(unknown ref) err=%v want ErrCommentInvalidInput", err)
		}

		// Authorized author with invalid reference gets ErrCommentInvalidInput with no writes.
		if _, err := comments.Update(ctx, UpdateInput{
			AccountID:       accAlice,
			CommentID:       activeCommentID,
			ExpectedVersion: 1,
			Segments:        unknownRefSegments,
			DurableHead:     durableHead,
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("authorized author Update(invalid ref) err=%v want ErrCommentInvalidInput", err)
		}

		// Authorized author with stale version gets ErrCommentConflict.
		if _, err := comments.Update(ctx, UpdateInput{
			AccountID:       accAlice,
			CommentID:       activeCommentID,
			ExpectedVersion: 99,
			Segments:        validAgentRefSegments,
			DurableHead:     durableHead,
		}); !errors.Is(err, ErrCommentConflict) {
			t.Fatalf("authorized author Update(stale version) err=%v want ErrCommentConflict", err)
		}

		// Authorized human Reply with invalid reference gets ErrCommentInvalidInput.
		if _, err := comments.Reply(ctx, ReplyInput{
			AccountID:   accAlice,
			ThreadID:    activeThreadID,
			Segments:    unknownRefSegments,
			DurableHead: durableHead,
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("authorized Reply(invalid ref) err=%v want ErrCommentInvalidInput", err)
		}

		// Authorized agent ReplyForAgent mentioning an agent gets ErrCommentInvalidInput.
		if _, err := comments.ReplyForAgent(ctx, AgentReplyInput{
			AgentManagementID: agentMgmtAlice,
			ThreadID:          activeThreadID,
			IdempotencyKey:    "agent-invalid-ref-" + suffix,
			Segments:          validAgentRefSegments,
		}); !errors.Is(err, ErrCommentInvalidInput) {
			t.Fatalf("authorized ReplyForAgent(agent ref) err=%v want ErrCommentInvalidInput", err)
		}

		if after := takeSnapshot(); after != before {
			t.Fatalf("failed authorized calls mutated state: before=%+v after=%+v", before, after)
		}

		// Authorized Update with valid @agent mention persists body, bumps version, and enqueues input.
		updated, err := comments.Update(ctx, UpdateInput{
			AccountID:       accAlice,
			CommentID:       activeCommentID,
			ExpectedVersion: 1,
			Segments:        validAgentRefSegments,
			DurableHead:     durableHead,
			CurrentContext:  roomCtx,
		})
		if err != nil || updated.Status != http.StatusOK || updated.Comment.VersionNumber != 2 {
			t.Fatalf("authorized Update(@agent) = (%+v, %v), want status 200 version 2", updated, err)
		}
		var storedBody string
		var storedVersion int64
		if err := pool.QueryRow(ctx, `SELECT body,version_number FROM room_document_comments WHERE id=$1`, activeCommentID).Scan(&storedBody, &storedVersion); err != nil {
			t.Fatalf("read updated comment: %v", err)
		}
		if storedBody != "ping @agent" || storedVersion != 2 {
			t.Fatalf("stored comment=(%q, %d) want (%q, 2)", storedBody, storedVersion, "ping @agent")
		}

		// Authorized human Reply with valid @agent mention persists reply and enqueues input.
		replied, err := comments.Reply(ctx, ReplyInput{
			AccountID:       accAlice,
			ThreadID:        activeThreadID,
			ParentCommentID: &activeCommentID,
			Segments:        validAgentRefSegments,
			DurableHead:     durableHead,
			CurrentContext:  roomCtx,
		})
		if err != nil || replied.Status != http.StatusCreated || replied.Comment.ID == "" {
			t.Fatalf("authorized Reply(@agent) = (%+v, %v), want 201", replied, err)
		}
		var runtimeInputCount int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM agent_runtime_inputs WHERE source_message_id IN ($1,$2) AND source_kind='inbox'`,
			activeCommentID, replied.Comment.ID).Scan(&runtimeInputCount); err != nil {
			t.Fatalf("count agent_runtime_inputs: %v", err)
		}
		if runtimeInputCount != 2 {
			t.Fatalf("agent_runtime_inputs count=%d want=2", runtimeInputCount)
		}

		// Authorized agent ReplyForAgent mentioning a human succeeds and replays idempotently.
		agentCtx := agentcredential.WithPrincipal(ctx, agentcredential.Principal{
			CredentialID: credAliceID, TenantID: tenantA, AgentActorID: actorAgentAlice, AgentID: agentMgmtAlice,
		})
		agentKey := "agent-valid-human-ref-" + suffix
		agentFirst, err := comments.ReplyForAgent(agentCtx, AgentReplyInput{
			AgentManagementID: agentMgmtAlice,
			ThreadID:          activeThreadID,
			IdempotencyKey:    agentKey,
			Segments:          validHumanRefSegments,
		})
		if err != nil || agentFirst.Status != http.StatusCreated || agentFirst.Replay {
			t.Fatalf("authorized ReplyForAgent(first) = (%+v, %v), want 201 non-replay", agentFirst, err)
		}
		agentReplay, err := comments.ReplyForAgent(agentCtx, AgentReplyInput{
			AgentManagementID: agentMgmtAlice,
			ThreadID:          activeThreadID,
			IdempotencyKey:    agentKey,
			Segments:          validHumanRefSegments,
		})
		if err != nil || !agentReplay.Replay || agentReplay.Comment.ID != agentFirst.Comment.ID {
			t.Fatalf("authorized ReplyForAgent(replay) = (%+v, %v), want replay of %s", agentReplay, err, agentFirst.Comment.ID)
		}

		// Soft-deleted comment returns ErrCommentConflict on valid mention edit.
		if _, err := comments.Delete(ctx, DeleteInput{
			AccountID:       accAlice,
			CommentID:       replied.Comment.ID,
			ExpectedVersion: 1,
		}); err != nil {
			t.Fatalf("Delete reply: %v", err)
		}
		beforeDeletedEdit := takeSnapshot()
		if _, err := comments.Update(ctx, UpdateInput{
			AccountID:       accAlice,
			CommentID:       replied.Comment.ID,
			ExpectedVersion: 2,
			Segments:        validAgentRefSegments,
			DurableHead:     durableHead,
		}); !errors.Is(err, ErrCommentConflict) {
			t.Fatalf("Update(deleted comment, valid ref) err=%v want ErrCommentConflict", err)
		}
		if afterDeletedEdit := takeSnapshot(); afterDeletedEdit != beforeDeletedEdit {
			t.Fatalf("rejected deleted Update mutated state: before=%+v after=%+v", beforeDeletedEdit, afterDeletedEdit)
		}
	})

	t.Run("preflight holds no row locks while waiting on LockAgents and rechecks concurrent revocation or deletion", func(t *testing.T) {
		daveReply, err := comments.Reply(ctx, ReplyInput{
			AccountID: accDave,
			ThreadID:  activeThreadID,
			Segments:  []Segment{{Type: "text", Content: "Dave initial comment"}},
		})
		if err != nil {
			t.Fatalf("Dave initial Reply: %v", err)
		}
		daveCommentID := daveReply.Comment.ID

		// waitForAdvisoryLockWaiter uses the dedicated observer connection with
		// bounded per-query and overall deadlines so pool saturation cannot hang.
		waitForAdvisoryLockWaiter := func(blockerPID int) error {
			deadline := time.Now().Add(10 * time.Second)
			for time.Now().Before(deadline) {
				pollCtx, pollCancel := context.WithTimeout(ctx, 2*time.Second)
				var waiting bool
				err := observerConn.QueryRow(pollCtx, `SELECT EXISTS(
					SELECT 1 FROM pg_stat_activity
					WHERE datname = current_database()
					  AND pid <> pg_backend_pid()
					  AND wait_event_type = 'Lock'
					  AND wait_event = 'advisory'
					  AND $1 = ANY(pg_blocking_pids(pid))
				)`, blockerPID).Scan(&waiting)
				pollCancel()
				if err != nil {
					return fmt.Errorf("poll advisory waiter: %w", err)
				}
				if waiting {
					return nil
				}
				time.Sleep(15 * time.Millisecond)
			}
			return fmt.Errorf("timed out waiting for goroutine to block on agent-authority advisory lock held by pid %d", blockerPID)
		}

		// assertRowsUnlockedNowait verifies that preflight/mention locking does
		// not hold FOR UPDATE locks on thread or comment rows while blocked on
		// LockAgents.
		assertRowsUnlockedNowait := func(threadID, commentID string) {
			t.Helper()
			checkCtx, checkCancel := context.WithTimeout(ctx, 3*time.Second)
			defer checkCancel()
			tx, err := pool.BeginTx(checkCtx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
			if err != nil {
				t.Fatalf("begin nowait check tx: %v", err)
			}
			defer tx.Rollback(checkCtx)
			var got string
			if err := tx.QueryRow(checkCtx, `SELECT id FROM room_document_comment_threads WHERE id=$1 FOR UPDATE NOWAIT`, threadID).Scan(&got); err != nil {
				t.Fatalf("thread row %s was locked while caller waited on LockAgents: %v", threadID, err)
			}
			if commentID != "" {
				if err := tx.QueryRow(checkCtx, `SELECT id FROM room_document_comments WHERE id=$1 FOR UPDATE NOWAIT`, commentID).Scan(&got); err != nil {
					t.Fatalf("comment row %s was locked while caller waited on LockAgents: %v", commentID, err)
				}
			}
		}

		awaitResult := func(label string, errCh <-chan error) error {
			t.Helper()
			select {
			case callErr := <-errCh:
				return callErr
			case <-time.After(15 * time.Second):
				t.Fatalf("timed out waiting for %s goroutine to settle", label)
				return nil
			}
		}

		// 1. Reply blocked on LockAgents holds no thread row lock and rejects
		// with pgx.ErrNoRows once concurrent access revocation commits.
		beforeReply := takeSnapshot()
		revokerTx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer revokerTx.Rollback(ctx)
		var blockerPID int
		if err := revokerTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&blockerPID); err != nil {
			t.Fatal(err)
		}
		if _, err := revokerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "agent-authority|"+actorAgentAlice); err != nil {
			t.Fatal(err)
		}
		if _, err := revokerTx.Exec(ctx, `DELETE FROM document_direct_collaborators WHERE id=$1`, collabDaveID); err != nil {
			t.Fatal(err)
		}

		replyOpCtx, replyOpCancel := context.WithTimeout(ctx, 15*time.Second)
		defer replyOpCancel()
		replyErrCh := make(chan error, 1)
		go func() {
			_, callErr := comments.Reply(replyOpCtx, ReplyInput{
				AccountID:   accDave,
				ThreadID:    activeThreadID,
				Segments:    validAgentRefSegments,
				DurableHead: durableHead,
			})
			replyErrCh <- callErr
		}()
		if waitErr := waitForAdvisoryLockWaiter(blockerPID); waitErr != nil {
			_ = revokerTx.Rollback(ctx)
			replyOpCancel()
			_ = awaitResult("Reply(wait abort)", replyErrCh)
			t.Fatal(waitErr)
		}
		assertRowsUnlockedNowait(activeThreadID, "")
		if err := revokerTx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if callErr := awaitResult("Reply(revoked)", replyErrCh); !errors.Is(callErr, pgx.ErrNoRows) {
			t.Fatalf("Reply after concurrent access revocation err=%v want pgx.ErrNoRows", callErr)
		}
		if afterReply := takeSnapshot(); afterReply != beforeReply {
			t.Fatalf("revoked Reply mutated state: before=%+v after=%+v", beforeReply, afterReply)
		}

		// Re-grant Dave access for Update revocation check.
		if _, err := pool.Exec(ctx, `INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version)
			VALUES($1,$2,$3,$4,'viewer','active',$5,1)`,
			collabDaveID, tenantA, docID, actorDave, actorAlice); err != nil {
			t.Fatal(err)
		}

		// 2. Update blocked on LockAgents holds no thread/comment row lock and
		// rejects with pgx.ErrNoRows once concurrent access revocation commits.
		beforeUpdate := takeSnapshot()
		revokerTx2, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer revokerTx2.Rollback(ctx)
		if err := revokerTx2.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&blockerPID); err != nil {
			t.Fatal(err)
		}
		if _, err := revokerTx2.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "agent-authority|"+actorAgentAlice); err != nil {
			t.Fatal(err)
		}
		if _, err := revokerTx2.Exec(ctx, `DELETE FROM document_direct_collaborators WHERE id=$1`, collabDaveID); err != nil {
			t.Fatal(err)
		}

		updateOpCtx, updateOpCancel := context.WithTimeout(ctx, 15*time.Second)
		defer updateOpCancel()
		updateErrCh := make(chan error, 1)
		go func() {
			_, callErr := comments.Update(updateOpCtx, UpdateInput{
				AccountID:       accDave,
				CommentID:       daveCommentID,
				ExpectedVersion: 1,
				Segments:        validAgentRefSegments,
				DurableHead:     durableHead,
			})
			updateErrCh <- callErr
		}()
		if waitErr := waitForAdvisoryLockWaiter(blockerPID); waitErr != nil {
			_ = revokerTx2.Rollback(ctx)
			updateOpCancel()
			_ = awaitResult("Update(wait abort)", updateErrCh)
			t.Fatal(waitErr)
		}
		assertRowsUnlockedNowait(activeThreadID, daveCommentID)
		if err := revokerTx2.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if callErr := awaitResult("Update(revoked)", updateErrCh); !errors.Is(callErr, pgx.ErrNoRows) {
			t.Fatalf("Update after concurrent access revocation err=%v want pgx.ErrNoRows", callErr)
		}
		if afterUpdate := takeSnapshot(); afterUpdate != beforeUpdate {
			t.Fatalf("revoked Update mutated state: before=%+v after=%+v", beforeUpdate, afterUpdate)
		}
		var bodyAfter string
		var versionAfter int64
		if err := pool.QueryRow(ctx, `SELECT body,version_number FROM room_document_comments WHERE id=$1`, daveCommentID).Scan(&bodyAfter, &versionAfter); err != nil {
			t.Fatal(err)
		}
		if bodyAfter != "Dave initial comment" || versionAfter != 1 {
			t.Fatalf("revoked Update modified comment=(%q, %d) want unchanged", bodyAfter, versionAfter)
		}

		// 3. Re-grant Dave access and prove concurrent Delete commits while
		// Update waits on LockAgents, then Update observes ErrCommentConflict.
		if _, err := pool.Exec(ctx, `INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version)
			VALUES($1,$2,$3,$4,'viewer','active',$5,1)`,
			collabDaveID, tenantA, docID, actorDave, actorAlice); err != nil {
			t.Fatal(err)
		}
		blockerTx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer blockerTx.Rollback(ctx)
		if err := blockerTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&blockerPID); err != nil {
			t.Fatal(err)
		}
		if _, err := blockerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "agent-authority|"+actorAgentAlice); err != nil {
			t.Fatal(err)
		}

		conflictOpCtx, conflictOpCancel := context.WithTimeout(ctx, 15*time.Second)
		defer conflictOpCancel()
		conflictErrCh := make(chan error, 1)
		go func() {
			_, callErr := comments.Update(conflictOpCtx, UpdateInput{
				AccountID:       accDave,
				CommentID:       daveCommentID,
				ExpectedVersion: 1,
				Segments:        validAgentRefSegments,
				DurableHead:     durableHead,
			})
			conflictErrCh <- callErr
		}()
		if waitErr := waitForAdvisoryLockWaiter(blockerPID); waitErr != nil {
			_ = blockerTx.Rollback(ctx)
			conflictOpCancel()
			_ = awaitResult("Update(conflict wait abort)", conflictErrCh)
			t.Fatal(waitErr)
		}

		// Delete must acquire thread/comment locks immediately without waiting
		// on the blocked Update.
		deleteOpCtx, deleteOpCancel := context.WithTimeout(ctx, 5*time.Second)
		defer deleteOpCancel()
		deleted, err := comments.Delete(deleteOpCtx, DeleteInput{
			AccountID:       accDave,
			CommentID:       daveCommentID,
			ExpectedVersion: 1,
		})
		if err != nil || deleted.Comment.VersionNumber != 2 || deleted.Comment.DeletedAt == nil {
			_ = blockerTx.Rollback(ctx)
			conflictOpCancel()
			_ = awaitResult("Update(after delete failure)", conflictErrCh)
			t.Fatalf("concurrent Delete while Update waited on LockAgents = (%+v, %v), want deleted v2", deleted, err)
		}
		if err := blockerTx.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
		if callErr := awaitResult("Update(after concurrent delete)", conflictErrCh); !errors.Is(callErr, ErrCommentConflict) {
			t.Fatalf("Update after concurrent Delete err=%v want ErrCommentConflict", callErr)
		}
		var mentionInputs int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM agent_runtime_inputs WHERE source_message_id=$1`, daveCommentID).Scan(&mentionInputs); err != nil {
			t.Fatal(err)
		}
		if mentionInputs != 0 {
			t.Fatalf("conflicted Update enqueued %d agent_runtime_inputs, want 0", mentionInputs)
		}
	})

	t.Run("concurrent Update, Reply, and CreateThread mentioning same agent complete without deadlock", func(t *testing.T) {
		concCtx, concCancel := context.WithTimeout(ctx, 15*time.Second)
		defer concCancel()
		baseReply, err := comments.Reply(concCtx, ReplyInput{
			AccountID: accAlice,
			ThreadID:  activeThreadID,
			Segments:  []Segment{{Type: "text", Content: "Concurrent base comment"}},
		})
		if err != nil {
			t.Fatalf("seed concurrent base comment: %v", err)
		}
		var wg sync.WaitGroup
		errCh := make(chan error, 3)
		wg.Add(3)
		go func() {
			defer wg.Done()
			_, callErr := comments.Update(concCtx, UpdateInput{
				AccountID:       accAlice,
				CommentID:       baseReply.Comment.ID,
				ExpectedVersion: 1,
				Segments:        validAgentRefSegments,
				DurableHead:     durableHead,
				CurrentContext:  roomCtx,
			})
			errCh <- callErr
		}()
		go func() {
			defer wg.Done()
			_, callErr := comments.Reply(concCtx, ReplyInput{
				AccountID:      accAlice,
				ThreadID:       activeThreadID,
				Segments:       validAgentRefSegments,
				DurableHead:    durableHead,
				CurrentContext: roomCtx,
			})
			errCh <- callErr
		}()
		go func() {
			defer wg.Done()
			_, callErr := comments.CreateThread(concCtx, CreateThreadInput{
				AccountID:      accAlice,
				DocumentID:     docID,
				Anchor:         &AnchorInput{QuotedText: "concurrent quote", BlockID: "blk_concurrent"},
				Segments:       validAgentRefSegments,
				DurableHead:    durableHead,
				CurrentContext: roomCtx,
			})
			errCh <- callErr
		}()

		doneCh := make(chan struct{})
		go func() {
			wg.Wait()
			close(doneCh)
		}()
		select {
		case <-doneCh:
		case <-time.After(15 * time.Second):
			concCancel()
			t.Fatal("timed out waiting for concurrent Update/Reply/CreateThread")
		}
		close(errCh)
		for callErr := range errCh {
			if callErr != nil {
				t.Fatalf("concurrent Update/Reply/CreateThread with @agent failed: %v", callErr)
			}
		}
	})
}
