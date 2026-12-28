package document

import (
	"context"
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
)

func TestCommentMutationAndReplyAuthorizeBeforeMentionResolutionPostgres(t *testing.T) {
	dbURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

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
	actorAgentCharlie := "actor_2987_agent_c_" + suffix
	actorAgentBob := "actor_2987_agent_b_" + suffix

	agentMgmtAlice := "agent_2987_a_" + suffix
	agentMgmtCharlie := "agent_2987_c_" + suffix
	agentMgmtBob := "agent_2987_b_" + suffix

	roomA := "room_2987_a_" + suffix
	docID := "doc_2987_" + suffix
	revID := "rev_2987_" + suffix
	collabDaveID := "collab_2987_dave_" + suffix
	credAliceID := "cred_2987_a_" + suffix
	credBobID := "cred_2987_b_" + suffix
	credRevokedID := "cred_2987_rev_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{`DELETE FROM river_job WHERE args->>'run_id' IN (
				SELECT run_id FROM agent_local_runs WHERE context_key IN (
					SELECT context_key FROM agent_execution_contexts WHERE tenant_id IN ($1,$2)
				)
			)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_local_run_inputs WHERE context_key IN (
				SELECT context_key FROM agent_execution_contexts WHERE tenant_id IN ($1,$2)
			)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_runtime_inputs WHERE context_key IN (
				SELECT context_key FROM agent_execution_contexts WHERE tenant_id IN ($1,$2)
			)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_local_runs WHERE context_key IN (
				SELECT context_key FROM agent_execution_contexts WHERE tenant_id IN ($1,$2)
			)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_execution_contexts WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM command_replays WHERE scope LIKE $1`, []any{"%" + suffix + "%"}},
			{`DELETE FROM room_document_comment_reactions WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`UPDATE room_document_comments SET parent_comment_id=NULL WHERE tenant_id IN ($1,$2) AND parent_comment_id IS NOT NULL`, []any{tenantA, tenantB}},
			{`DELETE FROM room_document_comments WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM room_document_comment_threads WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM room_member_states WHERE room_id=$1`, []any{roomA}},
			{`DELETE FROM room_events WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM document_events WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM document_direct_collaborators WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM document_context_bindings WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM document_bodies WHERE document_id=$1`, []any{docID}},
			{`DELETE FROM document_revisions WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM documents WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM room_members WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM rooms WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_access_credentials WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM agent_registrations WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM actors WHERE tenant_id IN ($1,$2)`, []any{tenantA, tenantB}},
			{`DELETE FROM accounts WHERE id IN ($1,$2,$3,$4)`, []any{accAlice, accDave, accCharlie, accBob}},
		} {
			_, _ = pool.Exec(cleanCtx, stmt.sql, stmt.args...)
		}
	})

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
			($11,$5,'agent','Agent Alice',NULL,'agent-a-'||$14),
			($12,$5,'agent','Agent Charlie',NULL,'agent-c-'||$14),
			($13,$9,'agent','Agent Bob',NULL,'agent-b-'||$14)`,
			[]any{
				actorAlice, accAlice, actorDave, accDave, tenantA,
				actorCharlie, accCharlie, actorBob, tenantB, accBob,
				actorAgentAlice, actorAgentCharlie, actorAgentBob, suffix,
			}},
		{`INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
			created_by_actor_id,visibility_scope,computer_id,local_runtime_type,workspace_grant_id
		) VALUES
			($1,$4,$2,'active','agent a','test-model',$5,'workspace','comp_a','codex','grant_a'),
			($3,$4,$6,'active','agent c','test-model',$7,'sponsor','comp_c','codex','grant_c'),
			($8,$9,$10,'active','agent b','test-model',$11,'sponsor','comp_b','codex','grant_b')`,
			[]any{
				actorAgentAlice, agentMgmtAlice, actorAgentCharlie, tenantA, actorAlice,
				agentMgmtCharlie, actorCharlie, actorAgentBob, tenantB, agentMgmtBob, actorBob,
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
			($1,$2,$4,'member',$3)`,
			[]any{roomA, tenantA, actorAlice, actorAgentAlice}},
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
		var s snapshot
		if err := pool.QueryRow(ctx, `SELECT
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
	validHumanRefSegments := []Segment{
		{Type: "text", Content: "ping "},
		{Type: "reference", Content: "@alice", ActorID: actorAlice},
	}

	t.Run("Update returns uniform pgx.ErrNoRows for unauthorized, cross-tenant, missing, and orphaned targets", func(t *testing.T) {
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
			{"orphaned thread unknown ref by author", accAlice, orphanedCommentID, unknownRefSegments},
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

	t.Run("ReplyForAgent returns uniform pgx.ErrNoRows for unauthorized, cross-tenant, missing, and orphaned targets", func(t *testing.T) {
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

	t.Run("authorized callers preserve error precedence, mention semantics, and durable writes", func(t *testing.T) {
		before := takeSnapshot()

		// Non-author with read access gets ErrCommentForbidden before reference checks.
		if _, err := comments.Update(ctx, UpdateInput{
			AccountID:       accDave,
			CommentID:       activeCommentID,
			ExpectedVersion: 1,
			Segments:        unknownRefSegments,
			DurableHead:     durableHead,
		}); !errors.Is(err, ErrCommentForbidden) {
			t.Fatalf("non-author Update err=%v want ErrCommentForbidden", err)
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

		// Soft-deleted comment returns ErrCommentConflict even when segments include an unknown reference.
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
			Segments:        unknownRefSegments,
			DurableHead:     durableHead,
		}); !errors.Is(err, ErrCommentConflict) {
			t.Fatalf("Update(deleted comment, unknown ref) err=%v want ErrCommentConflict", err)
		}
		if afterDeletedEdit := takeSnapshot(); afterDeletedEdit != beforeDeletedEdit {
			t.Fatalf("rejected deleted Update mutated state: before=%+v after=%+v", beforeDeletedEdit, afterDeletedEdit)
		}
	})

	t.Run("revoking caller access while blocked on LockAgents rejects Reply and Update cleanly", func(t *testing.T) {
		// Seed a comment authored by Dave while Dave still has collaborator access.
		daveReply, err := comments.Reply(ctx, ReplyInput{
			AccountID: accDave,
			ThreadID:  activeThreadID,
			Segments:  []Segment{{Type: "text", Content: "Dave initial comment"}},
		})
		if err != nil {
			t.Fatalf("Dave initial Reply: %v", err)
		}
		daveCommentID := daveReply.Comment.ID

		waitForAdvisoryLockWaiter := func(blockerPID int) {
			t.Helper()
			deadline := time.Now().Add(10 * time.Second)
			for time.Now().Before(deadline) {
				var waiting bool
				if err := pool.QueryRow(ctx, `SELECT EXISTS(
					SELECT 1 FROM pg_stat_activity
					WHERE datname = current_database()
					  AND pid <> pg_backend_pid()
					  AND wait_event_type = 'Lock'
					  AND wait_event = 'advisory'
					  AND $1 = ANY(pg_blocking_pids(pid))
				)`, blockerPID).Scan(&waiting); err != nil {
					t.Fatalf("poll advisory waiter: %v", err)
				}
				if waiting {
					return
				}
				time.Sleep(15 * time.Millisecond)
			}
			t.Fatalf("timed out waiting for goroutine to block on agent-authority advisory lock held by pid %d", blockerPID)
		}

		// 1. Reply blocked on LockAgents while Dave's access is revoked must fail with pgx.ErrNoRows.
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

		replyErrCh := make(chan error, 1)
		go func() {
			_, callErr := comments.Reply(ctx, ReplyInput{
				AccountID:   accDave,
				ThreadID:    activeThreadID,
				Segments:    validAgentRefSegments,
				DurableHead: durableHead,
			})
			replyErrCh <- callErr
		}()
		waitForAdvisoryLockWaiter(blockerPID)
		if err := revokerTx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if callErr := <-replyErrCh; !errors.Is(callErr, pgx.ErrNoRows) {
			t.Fatalf("Reply after concurrent access revocation err=%v want pgx.ErrNoRows", callErr)
		}
		if afterReply := takeSnapshot(); afterReply != beforeReply {
			t.Fatalf("revoked Reply mutated state: before=%+v after=%+v", beforeReply, afterReply)
		}

		// Re-grant Dave access so we can test the same race for Update.
		if _, err := pool.Exec(ctx, `INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version)
			VALUES($1,$2,$3,$4,'viewer','active',$5,1)`,
			collabDaveID, tenantA, docID, actorDave, actorAlice); err != nil {
			t.Fatal(err)
		}

		// 2. Update blocked on LockAgents while Dave's access is revoked must fail with pgx.ErrNoRows.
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

		updateErrCh := make(chan error, 1)
		go func() {
			_, callErr := comments.Update(ctx, UpdateInput{
				AccountID:       accDave,
				CommentID:       daveCommentID,
				ExpectedVersion: 1,
				Segments:        validAgentRefSegments,
				DurableHead:     durableHead,
			})
			updateErrCh <- callErr
		}()
		waitForAdvisoryLockWaiter(blockerPID)
		if err := revokerTx2.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if callErr := <-updateErrCh; !errors.Is(callErr, pgx.ErrNoRows) {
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
	})

	t.Run("concurrent Update, Reply, and CreateThread mentioning same agent complete without deadlock", func(t *testing.T) {
		baseReply, err := comments.Reply(ctx, ReplyInput{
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
			_, callErr := comments.Update(ctx, UpdateInput{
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
			_, callErr := comments.Reply(ctx, ReplyInput{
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
			_, callErr := comments.CreateThread(ctx, CreateThreadInput{
				AccountID:      accAlice,
				DocumentID:     docID,
				Anchor:         &AnchorInput{QuotedText: "concurrent quote", BlockID: "blk_concurrent"},
				Segments:       validAgentRefSegments,
				DurableHead:    durableHead,
				CurrentContext: roomCtx,
			})
			errCh <- callErr
		}()
		wg.Wait()
		close(errCh)
		for callErr := range errCh {
			if callErr != nil {
				t.Fatalf("concurrent Update/Reply/CreateThread with @agent failed: %v", callErr)
			}
		}
	})
}
