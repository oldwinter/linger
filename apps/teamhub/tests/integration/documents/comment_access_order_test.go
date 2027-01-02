package documents_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func registerCommentCleanupStep(register func(func()), reportErr func(string, ...any), label string, fn func() error) {
	register(func() {
		if err := fn(); err != nil {
			reportErr("%s: %v", label, err)
		}
	})
}

func TestCommentAccessObserverCleanupOrderAndErrorPropagation(t *testing.T) {
	var stack []func()
	register := func(fn func()) { stack = append(stack, fn) }
	var events []string
	var reported []string
	reportErr := func(format string, args ...any) {
		reported = append(reported, fmt.Sprintf(format, args...))
	}

	register(func() { events = append(events, "drop_suite_db") })
	register(func() { events = append(events, "close_suite_pool") })
	register(func() { events = append(events, "close_traced_pool") })
	registerCommentCleanupStep(register, reportErr, "close observer conn", func() error {
		events = append(events, "close_observer")
		return errors.New("simulated observer close failure")
	})

	for i := len(stack) - 1; i >= 0; i-- {
		stack[i]()
	}

	wantOrder := "close_observer,close_traced_pool,close_suite_pool,drop_suite_db"
	if got := strings.Join(events, ","); got != wantOrder {
		t.Fatalf("cleanup LIFO order=%s want=%s", got, wantOrder)
	}
	if len(reported) != 1 || !strings.Contains(reported[0], "simulated observer close failure") {
		t.Fatalf("cleanup reported errors=%v want observer close error", reported)
	}
}

type commentAccessSnapshot struct {
	comments       int
	docEvents      int
	roomEvents     int
	runtimeInputs  int
	commandReplays int
}

type commentAccessFixture struct {
	pool         *pgxpool.Pool
	tracer       *database.SerializationFailureTracer
	observerConn *pgx.Conn
	comments     *document.CommentService

	suffix  string
	tenantA string
	tenantB string
	orgID   string

	accAlice     string
	accDave      string
	accCharlie   string
	accBob       string
	accSuspended string

	actorAlice     string
	actorDave      string
	actorCharlie   string
	actorBob       string
	actorSuspended string

	actorAgentAlice          string
	actorAgentRevoked        string
	actorAgentCharlie        string
	actorAgentBob            string
	actorAgentRoomOnly       string
	actorAgentSuspendedOwner string

	agentMgmtAlice          string
	agentMgmtRevoked        string
	agentMgmtCharlie        string
	agentMgmtBob            string
	agentMgmtRoomOnly       string
	agentMgmtSuspendedOwner string

	roomA                  string
	docID                  string
	docVersionID           string
	revID                  string
	collabDaveID           string
	collabSuspendedID      string
	memberDaveID           string
	memberCharlieID        string
	memberSuspendedID      string
	credAliceID            string
	credBobID              string
	credRevokedID          string
	credRoomOnlyID         string
	credSuspendedOwnerID   string
	activeThreadID         string
	activeCommentID        string
	otherThreadCommentID   string
	orphanedThreadID       string
	orphanedCommentID      string
	durableHead            *document.DurableHeadSelector
	roomCtx                *document.CurrentContextSelector
	unknownRefSegments     []document.Segment
	validAgentRefSegments  []document.Segment
	revokedAgentRefSegment []document.Segment
	validHumanRefSegments  []document.Segment
}

func newCommentAccessFixture(t *testing.T, ctx context.Context) *commentAccessFixture {
	t.Helper()
	suitePool := databases.Pool(t)
	tracedPool, tracer := database.TracedPool(t, suitePool, 12)

	// Open a dedicated observer connection outside the traced pool so lock
	// checks never contend for pool slots. Cleanup runs LIFO before
	// tracedPool.Close -> suitePool.Close -> DROP DATABASE.
	observerCfg := suitePool.Config().ConnConfig.Copy()
	observerConn, err := pgx.ConnectConfig(ctx, observerCfg)
	if err != nil {
		t.Fatalf("connect dedicated observer conn: %v", err)
	}
	registerCommentCleanupStep(t.Cleanup, t.Errorf, "close observer conn", func() error {
		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return observerConn.Close(closeCtx)
	})

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	f := &commentAccessFixture{
		pool:                     tracedPool,
		tracer:                   tracer,
		observerConn:             observerConn,
		comments:                 document.NewCommentService(tracedPool, nil),
		suffix:                   suffix,
		tenantA:                  "tenant_2987_a_" + suffix,
		tenantB:                  "tenant_2987_b_" + suffix,
		orgID:                    "org_2987_" + suffix,
		accAlice:                 "acc_2987_alice_" + suffix,
		accDave:                  "acc_2987_dave_" + suffix,
		accCharlie:               "acc_2987_charlie_" + suffix,
		accBob:                   "acc_2987_bob_" + suffix,
		accSuspended:             "acc_2987_susp_" + suffix,
		actorAlice:               "actor_2987_alice_" + suffix,
		actorDave:                "actor_2987_dave_" + suffix,
		actorCharlie:             "actor_2987_charlie_" + suffix,
		actorBob:                 "actor_2987_bob_" + suffix,
		actorSuspended:           "actor_2987_susp_" + suffix,
		actorAgentAlice:          "actor_2987_agent_a_" + suffix,
		actorAgentRevoked:        "actor_2987_agent_rev_" + suffix,
		actorAgentCharlie:        "actor_2987_agent_c_" + suffix,
		actorAgentBob:            "actor_2987_agent_b_" + suffix,
		actorAgentRoomOnly:       "actor_2987_agent_ro_" + suffix,
		actorAgentSuspendedOwner: "actor_2987_agent_so_" + suffix,
		agentMgmtAlice:           "agent_2987_a_" + suffix,
		agentMgmtRevoked:         "agent_2987_rev_" + suffix,
		agentMgmtCharlie:         "agent_2987_c_" + suffix,
		agentMgmtBob:             "agent_2987_b_" + suffix,
		agentMgmtRoomOnly:        "agent_2987_ro_" + suffix,
		agentMgmtSuspendedOwner:  "agent_2987_so_" + suffix,
		roomA:                    "room_2987_a_" + suffix,
		docID:                    "doc_2987_" + suffix,
		docVersionID:             "ver_2987_" + suffix,
		revID:                    "rev_2987_" + suffix,
		collabDaveID:             "collab_2987_dave_" + suffix,
		collabSuspendedID:        "collab_2987_susp_" + suffix,
		memberDaveID:             "mem_2987_dave_" + suffix,
		memberCharlieID:          "mem_2987_charlie_" + suffix,
		memberSuspendedID:        "mem_2987_susp_" + suffix,
		credAliceID:              "cred_2987_a_" + suffix,
		credBobID:                "cred_2987_b_" + suffix,
		credRevokedID:            "cred_2987_rev_" + suffix,
		credRoomOnlyID:           "cred_2987_ro_" + suffix,
		credSuspendedOwnerID:     "cred_2987_so_" + suffix,
	}

	stateBytes := []byte("synthetic-body-2987")
	stateSum := sha256.Sum256(stateBytes)
	stateHash := hex.EncodeToString(stateSum[:])
	credAliceHash := sha256.Sum256([]byte(f.credAliceID))
	credBobHash := sha256.Sum256([]byte(f.credBobID))
	credRevokedHash := sha256.Sum256([]byte(f.credRevokedID))
	credRoomOnlyHash := sha256.Sum256([]byte(f.credRoomOnlyID))
	credSuspendedHash := sha256.Sum256([]byte(f.credSuspendedOwnerID))

	seedQueries := []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO accounts(id,email,password_hash) VALUES
			($1,$1||'@example.invalid','x'),
			($2,$2||'@example.invalid','x'),
			($3,$3||'@example.invalid','x'),
			($4,$4||'@example.invalid','x'),
			($5,$5||'@example.invalid','x')`,
			[]any{f.accAlice, f.accDave, f.accCharlie, f.accBob, f.accSuspended}},
		{`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
			($1,$6,'human','Alice',$2,NULL),
			($3,$6,'human','Dave',$4,NULL),
			($5,$6,'human','Charlie',$7,NULL),
			($8,$9,'human','Bob',$10,NULL),
			($11,$6,'human','Suspended Member',$12,NULL),
			($13,$6,'agent','Agent Alice',NULL,'agent-a-'||$19),
			($14,$6,'agent','Agent Revoked',NULL,'agent-r-'||$19),
			($15,$6,'agent','Agent Charlie',NULL,'agent-c-'||$19),
			($16,$9,'agent','Agent Bob',NULL,'agent-b-'||$19),
			($17,$6,'agent','Agent Room Only',NULL,'agent-ro-'||$19),
			($18,$6,'agent','Agent Suspended Owner',NULL,'agent-so-'||$19)`,
			[]any{
				f.actorAlice, f.accAlice, f.actorDave, f.accDave, f.actorCharlie, f.tenantA,
				f.accCharlie, f.actorBob, f.tenantB, f.accBob, f.actorSuspended, f.accSuspended,
				f.actorAgentAlice, f.actorAgentRevoked, f.actorAgentCharlie, f.actorAgentBob,
				f.actorAgentRoomOnly, f.actorAgentSuspendedOwner, f.suffix,
			}},
		{`INSERT INTO enterprise_organizations(id,tenant_id,slug,display_name,status)
			VALUES($1,$2,'org-2987-'||$3,'Org 2987','active')`,
			[]any{f.orgID, f.tenantA, f.suffix}},
		{`INSERT INTO enterprise_memberships(id,org_id,tenant_id,account_id,actor_id,role,status,seat_occupied) VALUES
			($1,$2,$3,$4,$5,'member','active',true),
			($6,$2,$3,$7,$8,'member','active',true),
			($9,$2,$3,$10,$11,'member','suspended',true)`,
			[]any{
				f.memberDaveID, f.orgID, f.tenantA, f.accDave, f.actorDave,
				f.memberCharlieID, f.accCharlie, f.actorCharlie,
				f.memberSuspendedID, f.accSuspended, f.actorSuspended,
			}},
		{`INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
			created_by_actor_id,visibility_scope,computer_id,local_runtime_type,workspace_grant_id
		) VALUES
			($1,$5,$2,'active','agent a','test-model',$6,'workspace','comp_a','codex','grant_a'),
			($3,$5,$4,'revoked','agent rev','test-model',$6,'workspace','comp_r','codex','grant_r'),
			($7,$5,$8,'active','agent c','test-model',$9,'sponsor','comp_c','codex','grant_c'),
			($10,$11,$12,'active','agent b','test-model',$13,'sponsor','comp_b','codex','grant_b'),
			($14,$5,$15,'active','agent ro','test-model',$9,'sponsor','comp_ro','codex','grant_ro'),
			($16,$5,$17,'active','agent so','test-model',$18,'sponsor','comp_so','codex','grant_so')`,
			[]any{
				f.actorAgentAlice, f.agentMgmtAlice,
				f.actorAgentRevoked, f.agentMgmtRevoked,
				f.tenantA, f.actorAlice,
				f.actorAgentCharlie, f.agentMgmtCharlie, f.actorCharlie,
				f.actorAgentBob, f.tenantB, f.agentMgmtBob, f.actorBob,
				f.actorAgentRoomOnly, f.agentMgmtRoomOnly,
				f.actorAgentSuspendedOwner, f.agentMgmtSuspendedOwner, f.actorSuspended,
			}},
		{`INSERT INTO agent_access_credentials(id,token_hash,tenant_id,agent_actor_id,agent_management_id,label,expires_at) VALUES
			($1,$2,$3,$4,$5,'test-2987-a',clock_timestamp()+interval '1 hour'),
			($6,$7,$8,$9,$10,'test-2987-b',clock_timestamp()+interval '1 hour'),
			($11,$12,$3,$4,$5,'test-2987-rev',clock_timestamp()-interval '1 minute'),
			($13,$14,$3,$15,$16,'test-2987-ro',clock_timestamp()+interval '1 hour'),
			($17,$18,$3,$19,$20,'test-2987-so',clock_timestamp()+interval '1 hour')`,
			[]any{
				f.credAliceID, credAliceHash[:], f.tenantA, f.actorAgentAlice, f.agentMgmtAlice,
				f.credBobID, credBobHash[:], f.tenantB, f.actorAgentBob, f.agentMgmtBob,
				f.credRevokedID, credRevokedHash[:],
				f.credRoomOnlyID, credRoomOnlyHash[:], f.actorAgentRoomOnly, f.agentMgmtRoomOnly,
				f.credSuspendedOwnerID, credSuspendedHash[:], f.actorAgentSuspendedOwner, f.agentMgmtSuspendedOwner,
			}},
		{`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'Room A',$3)`,
			[]any{f.roomA, f.tenantA, f.actorAlice}},
		{`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),
			($1,$2,$4,'member',$3),
			($1,$2,$5,'member',$3),
			($1,$2,$6,'member',$3),
			($1,$2,$7,'member',$3)`,
			[]any{f.roomA, f.tenantA, f.actorAlice, f.actorAgentAlice, f.actorAgentRevoked, f.actorAgentRoomOnly, f.actorAgentSuspendedOwner}},
		{`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,'Comment Access Doc','blocknote',$3,'human',$3,'human','active')`,
			[]any{f.docID, f.tenantA, f.actorAlice}},
		{`INSERT INTO document_revisions(
			id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
			state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id
		) VALUES($1,$2,$3,1,'\x01',repeat('a',64),$4,$5,'[]'::jsonb,$6)`,
			[]any{f.revID, f.tenantA, f.docID, stateBytes, stateHash, f.actorAlice}},
		{`INSERT INTO document_bodies(document_id,seq,state,state_vector,asset_ids,thread_ids,last_editor_ids)
			VALUES($1,1,$2,'\x01',ARRAY[]::text[],ARRAY[]::text[],ARRAY[$3]::text[])`,
			[]any{f.docID, stateBytes, f.actorAlice}},
		{`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role)
			VALUES('bind_2987_'||$1,$2,$3,'room',$4,'active','editor')`,
			[]any{f.suffix, f.tenantA, f.docID, f.roomA}},
		{`INSERT INTO document_versions(
			id,tenant_id,document_id,version_number,filename,representation_format,media_type,
			size_bytes,sha256,content_object_id,source,created_by_actor_id
		) VALUES($1,$2,$3,1,'spec.txt','plain_text','text/plain',1,repeat('b',64),$1||'_obj','ordinary_upload',$4)`,
			[]any{f.docVersionID, f.tenantA, f.docID, f.actorAlice}},
		{`INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version) VALUES
			($1,$2,$3,$4,'viewer','active',$5,1),
			($6,$2,$3,$7,'viewer','active',$5,1)`,
			[]any{f.collabDaveID, f.tenantA, f.docID, f.actorDave, f.actorAlice, f.collabSuspendedID, f.actorSuspended}},
	}
	for i, q := range seedQueries {
		if _, err := f.pool.Exec(ctx, q.sql, q.args...); err != nil {
			t.Fatalf("seed query %d failed: %v", i, err)
		}
	}

	f.durableHead = &document.DurableHeadSelector{
		PersistedSeq:     1,
		StateHash:        stateHash,
		StateHashVersion: 1,
	}
	f.roomCtx = &document.CurrentContextSelector{BindingKind: "room", ContextID: f.roomA}
	f.unknownRefSegments = []document.Segment{
		{Type: "text", Content: "ping "},
		{Type: "reference", Content: "@missing", ActorID: "actor_nonexistent_" + f.suffix},
	}
	f.validAgentRefSegments = []document.Segment{
		{Type: "text", Content: "ping "},
		{Type: "reference", Content: "@agent", ActorID: f.actorAgentAlice},
	}
	f.revokedAgentRefSegment = []document.Segment{
		{Type: "text", Content: "ping "},
		{Type: "reference", Content: "@revoked", ActorID: f.actorAgentRevoked},
	}
	f.validHumanRefSegments = []document.Segment{
		{Type: "text", Content: "ping "},
		{Type: "reference", Content: "@alice", ActorID: f.actorAlice},
	}

	created, err := f.comments.CreateThread(ctx, document.CreateThreadInput{
		AccountID:      f.accAlice,
		DocumentID:     f.docID,
		CurrentContext: f.roomCtx,
		Anchor:         &document.AnchorInput{QuotedText: "anchor quote", BlockID: "blk_1"},
		Segments:       []document.Segment{{Type: "text", Content: "Initial comment"}},
	})
	if err != nil {
		t.Fatalf("CreateThread(active): %v", err)
	}
	f.activeThreadID = created.Thread.ID
	f.activeCommentID = created.Thread.Comments[0].ID

	secondThread, err := f.comments.CreateThread(ctx, document.CreateThreadInput{
		AccountID:  f.accAlice,
		DocumentID: f.docID,
		Anchor:     &document.AnchorInput{QuotedText: "other thread quote", BlockID: "blk_other"},
		Segments:   []document.Segment{{Type: "text", Content: "Other thread comment"}},
	})
	if err != nil {
		t.Fatalf("CreateThread(second): %v", err)
	}
	f.otherThreadCommentID = secondThread.Thread.Comments[0].ID

	orphanedCreated, err := f.comments.CreateThread(ctx, document.CreateThreadInput{
		AccountID:  f.accAlice,
		DocumentID: f.docID,
		Anchor:     &document.AnchorInput{QuotedText: "orphan quote", BlockID: "blk_orphan"},
		Segments:   []document.Segment{{Type: "text", Content: "Orphaned comment"}},
	})
	if err != nil {
		t.Fatalf("CreateThread(orphaned): %v", err)
	}
	f.orphanedThreadID = orphanedCreated.Thread.ID
	f.orphanedCommentID = orphanedCreated.Thread.Comments[0].ID
	if _, err := f.pool.Exec(ctx, `UPDATE room_document_comment_threads SET anchor_status='orphaned' WHERE id=$1`, f.orphanedThreadID); err != nil {
		t.Fatalf("mark thread orphaned: %v", err)
	}

	return f
}

func (f *commentAccessFixture) takeSnapshot(t *testing.T, ctx context.Context) commentAccessSnapshot {
	t.Helper()
	snapCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var s commentAccessSnapshot
	if err := f.pool.QueryRow(snapCtx, `SELECT
		(SELECT count(*) FROM room_document_comments WHERE document_id=$1),
		(SELECT count(*) FROM document_events WHERE document_id=$1),
		(SELECT count(*) FROM room_events WHERE room_id=$2),
		(SELECT count(*) FROM agent_runtime_inputs WHERE source_inbox_id='document:'||$1),
		(SELECT count(*) FROM command_replays WHERE scope LIKE $3)`,
		f.docID, f.roomA, "%"+f.suffix+"%",
	).Scan(&s.comments, &s.docEvents, &s.roomEvents, &s.runtimeInputs, &s.commandReplays); err != nil {
		t.Fatalf("snapshot query: %v", err)
	}
	return s
}

func TestCommentMutationAndReplyAuthorizeBeforeMentionResolution(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	f := newCommentAccessFixture(t, ctx)

	t.Run("Update returns uniform pgx.ErrNoRows for unauthorized, cross-tenant, missing, and orphaned targets", func(t *testing.T) {
		before := f.takeSnapshot(t, ctx)
		cases := []struct {
			name      string
			accountID string
			commentID string
			segments  []document.Segment
		}{
			{"cross-tenant unknown ref", f.accBob, f.activeCommentID, f.unknownRefSegments},
			{"cross-tenant valid tenantA ref", f.accBob, f.activeCommentID, f.validAgentRefSegments},
			{"same-tenant no-access unknown ref", f.accCharlie, f.activeCommentID, f.unknownRefSegments},
			{"missing comment unknown ref", f.accBob, "document_comment_missing_" + f.suffix, f.unknownRefSegments},
			{"orphaned thread unknown ref by author", f.accAlice, f.orphanedCommentID, f.unknownRefSegments},
			{"cross-tenant orphaned thread unknown ref", f.accBob, f.orphanedCommentID, f.unknownRefSegments},
			{"authorized author orphaned thread plain", f.accAlice, f.orphanedCommentID, []document.Segment{{Type: "text", Content: "plain"}}},
			{"authorized author orphaned thread valid ref", f.accAlice, f.orphanedCommentID, f.validAgentRefSegments},
			{"suspended enterprise human unknown ref", f.accSuspended, f.activeCommentID, f.unknownRefSegments},
			{"suspended enterprise human plain", f.accSuspended, f.activeCommentID, []document.Segment{{Type: "text", Content: "plain"}}},
		}
		for _, tc := range cases {
			if _, err := f.comments.Update(ctx, document.UpdateInput{
				AccountID:       tc.accountID,
				CommentID:       tc.commentID,
				ExpectedVersion: 1,
				Segments:        tc.segments,
				DurableHead:     f.durableHead,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("Update(%s) err=%v want pgx.ErrNoRows", tc.name, err)
			}
		}
		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("rejected Update calls mutated state: before=%+v after=%+v", before, after)
		}
	})

	t.Run("Delete returns uniform pgx.ErrNoRows for unauthorized, cross-tenant, missing, and orphaned targets", func(t *testing.T) {
		before := f.takeSnapshot(t, ctx)
		cases := []struct {
			name      string
			accountID string
			commentID string
		}{
			{"cross-tenant", f.accBob, f.activeCommentID},
			{"same-tenant no-access", f.accCharlie, f.activeCommentID},
			{"missing comment", f.accBob, "document_comment_missing_" + f.suffix},
			{"orphaned thread by author", f.accAlice, f.orphanedCommentID},
			{"suspended enterprise human", f.accSuspended, f.activeCommentID},
		}
		for _, tc := range cases {
			if _, err := f.comments.Delete(ctx, document.DeleteInput{
				AccountID:       tc.accountID,
				CommentID:       tc.commentID,
				ExpectedVersion: 1,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("Delete(%s) err=%v want pgx.ErrNoRows", tc.name, err)
			}
		}
		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("rejected Delete calls mutated state: before=%+v after=%+v", before, after)
		}
	})

	t.Run("Reply returns uniform pgx.ErrNoRows for unauthorized, cross-tenant, missing, and orphaned targets", func(t *testing.T) {
		before := f.takeSnapshot(t, ctx)
		cases := []struct {
			name      string
			accountID string
			threadID  string
			segments  []document.Segment
		}{
			{"cross-tenant unknown ref", f.accBob, f.activeThreadID, f.unknownRefSegments},
			{"cross-tenant valid tenantA ref", f.accBob, f.activeThreadID, f.validAgentRefSegments},
			{"same-tenant no-access unknown ref", f.accCharlie, f.activeThreadID, f.unknownRefSegments},
			{"missing thread unknown ref", f.accBob, "document_thread_missing_" + f.suffix, f.unknownRefSegments},
			{"orphaned thread unknown ref by authorized human", f.accAlice, f.orphanedThreadID, f.unknownRefSegments},
			{"suspended enterprise human unknown ref", f.accSuspended, f.activeThreadID, f.unknownRefSegments},
			{"suspended enterprise human plain", f.accSuspended, f.activeThreadID, []document.Segment{{Type: "text", Content: "plain"}}},
		}
		for _, tc := range cases {
			if _, err := f.comments.Reply(ctx, document.ReplyInput{
				AccountID:   tc.accountID,
				ThreadID:    tc.threadID,
				Segments:    tc.segments,
				DurableHead: f.durableHead,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("Reply(%s) err=%v want pgx.ErrNoRows", tc.name, err)
			}
		}
		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("rejected Reply calls mutated state: before=%+v after=%+v", before, after)
		}
	})

	t.Run("ReplyForAgent enforces authority, revoked credentials, and suspended enterprise memberships", func(t *testing.T) {
		before := f.takeSnapshot(t, ctx)
		cases := []struct {
			name      string
			agentMgmt string
			threadID  string
			segments  []document.Segment
		}{
			{"cross-tenant agent unknown ref", f.agentMgmtBob, f.activeThreadID, f.unknownRefSegments},
			{"cross-tenant agent valid tenantA human ref", f.agentMgmtBob, f.activeThreadID, f.validHumanRefSegments},
			{"same-tenant no-access agent unknown ref", f.agentMgmtCharlie, f.activeThreadID, f.unknownRefSegments},
			{"revoked agent valid human ref", f.agentMgmtRevoked, f.activeThreadID, f.validHumanRefSegments},
			{"revoked agent unknown ref", f.agentMgmtRevoked, f.activeThreadID, f.unknownRefSegments},
			{"missing thread unknown ref", f.agentMgmtBob, "document_thread_missing_" + f.suffix, f.unknownRefSegments},
			{"orphaned thread unknown ref by authorized agent", f.agentMgmtAlice, f.orphanedThreadID, f.unknownRefSegments},
		}
		for i, tc := range cases {
			callCtx := ctx
			if tc.agentMgmt == f.agentMgmtBob {
				callCtx = agentcredential.WithPrincipal(ctx, agentcredential.Principal{
					CredentialID: f.credBobID, TenantID: f.tenantB, AgentActorID: f.actorAgentBob, AgentID: f.agentMgmtBob,
				})
			}
			if _, err := f.comments.ReplyForAgent(callCtx, document.AgentReplyInput{
				AgentManagementID: tc.agentMgmt,
				ThreadID:          tc.threadID,
				IdempotencyKey:    fmt.Sprintf("unauth-agent-reply-%d-%s", i, f.suffix),
				Segments:          tc.segments,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("ReplyForAgent(%s) err=%v want pgx.ErrNoRows", tc.name, err)
			}
		}

		// Revoked agent credential fails with ErrCommentForbidden (HTTP 403) before authority or mention checks.
		revokedCtx := agentcredential.WithPrincipal(ctx, agentcredential.Principal{
			CredentialID: f.credRevokedID, TenantID: f.tenantA, AgentActorID: f.actorAgentAlice, AgentID: f.agentMgmtAlice,
		})
		if _, err := f.comments.ReplyForAgent(revokedCtx, document.AgentReplyInput{
			AgentManagementID: f.agentMgmtAlice,
			ThreadID:          f.activeThreadID,
			IdempotencyKey:    "revoked-agent-reply-" + f.suffix,
			Segments:          f.unknownRefSegments,
		}); !errors.Is(err, document.ErrCommentForbidden) {
			t.Fatalf("ReplyForAgent(revoked credential) err=%v want ErrCommentForbidden", err)
		}

		// Valid non-expired credential bound to a suspended enterprise member
		// fails with ErrCommentForbidden (HTTP 403) and zero persisted writes.
		suspendedCtx := agentcredential.WithPrincipal(ctx, agentcredential.Principal{
			CredentialID: f.credSuspendedOwnerID, TenantID: f.tenantA,
			AgentActorID: f.actorAgentSuspendedOwner, AgentID: f.agentMgmtSuspendedOwner,
		})
		for label, segs := range map[string][]document.Segment{
			"plain":           {{Type: "text", Content: "suspended enterprise member reply"}},
			"valid human ref": f.validHumanRefSegments,
			"unknown ref":     f.unknownRefSegments,
		} {
			if _, err := f.comments.ReplyForAgent(suspendedCtx, document.AgentReplyInput{
				AgentManagementID: f.agentMgmtSuspendedOwner,
				ThreadID:          f.activeThreadID,
				IdempotencyKey:    "suspended-member-reply-" + label + "-" + f.suffix,
				Segments:          segs,
			}); !errors.Is(err, document.ErrCommentForbidden) {
				t.Fatalf("ReplyForAgent(suspended enterprise member, %s) err=%v want ErrCommentForbidden", label, err)
			}
			// Direct service call without Principal also enforces active enterprise membership.
			if _, err := f.comments.ReplyForAgent(ctx, document.AgentReplyInput{
				AgentManagementID: f.agentMgmtSuspendedOwner,
				ThreadID:          f.activeThreadID,
				IdempotencyKey:    "suspended-member-direct-" + label + "-" + f.suffix,
				Segments:          segs,
			}); !errors.Is(err, document.ErrCommentForbidden) {
				t.Fatalf("ReplyForAgent(direct suspended enterprise member, %s) err=%v want ErrCommentForbidden", label, err)
			}
		}

		// Missing threads return the same ErrCommentForbidden for suspended owners (no existence oracle).
		for name, callCtx := range map[string]context.Context{"principal": suspendedCtx, "direct": ctx} {
			if _, err := f.comments.ReplyForAgent(callCtx, document.AgentReplyInput{
				AgentManagementID: f.agentMgmtSuspendedOwner,
				ThreadID:          "document_thread_missing_" + f.suffix,
				IdempotencyKey:    "suspended-member-missing-" + name + "-" + f.suffix,
				Segments:          f.unknownRefSegments,
			}); !errors.Is(err, document.ErrCommentForbidden) {
				t.Fatalf("ReplyForAgent(suspended enterprise member missing thread, %s) err=%v want ErrCommentForbidden", name, err)
			}
		}

		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("rejected ReplyForAgent calls mutated state: before=%+v after=%+v", before, after)
		}

		// Positive control: active enterprise member's agent with valid non-expired credential succeeds.
		activeEnterpriseCtx := agentcredential.WithPrincipal(ctx, agentcredential.Principal{
			CredentialID: f.credRoomOnlyID, TenantID: f.tenantA,
			AgentActorID: f.actorAgentRoomOnly, AgentID: f.agentMgmtRoomOnly,
		})
		replayKey := "active-enterprise-member-reply-" + f.suffix
		replaySegs := []document.Segment{{Type: "text", Content: "active enterprise member reply"}}
		okReply, err := f.comments.ReplyForAgent(activeEnterpriseCtx, document.AgentReplyInput{
			AgentManagementID: f.agentMgmtRoomOnly,
			ThreadID:          f.activeThreadID,
			IdempotencyKey:    replayKey,
			Segments:          replaySegs,
		})
		if err != nil || okReply.Status != http.StatusCreated || okReply.Comment.ID == "" {
			t.Fatalf("ReplyForAgent(active enterprise member) = (%+v, %v), want 201", okReply, err)
		}

		// Replaying an idempotent Agent reply after owner Enterprise suspension must return ErrCommentForbidden.
		if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberCharlieID); err != nil {
			t.Fatalf("suspend Charlie for replay check: %v", err)
		}
		for name, callCtx := range map[string]context.Context{"principal": activeEnterpriseCtx, "direct": ctx} {
			if _, err := f.comments.ReplyForAgent(callCtx, document.AgentReplyInput{
				AgentManagementID: f.agentMgmtRoomOnly,
				ThreadID:          f.activeThreadID,
				IdempotencyKey:    replayKey,
				Segments:          replaySegs,
			}); !errors.Is(err, document.ErrCommentForbidden) {
				t.Fatalf("ReplyForAgent(suspended replay, %s) err=%v want ErrCommentForbidden", name, err)
			}
		}
		if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status='active' WHERE id=$1`, f.memberCharlieID); err != nil {
			t.Fatalf("restore Charlie after replay check: %v", err)
		}

		// Direct ReplyForAgent also returns ErrCommentForbidden when the local computer owner
		// is suspended via account_id with enterprise_memberships.actor_id IS NULL.
		if _, err := f.pool.Exec(ctx,
			`INSERT INTO local_computers(computer_id,display_name,status,owner_tenant_id,owner_actor_id,last_seen_at)
			 VALUES('comp_ro','RoomOnly Computer','online',$1,$2,now())`,
			f.tenantA, f.actorSuspended,
		); err != nil {
			t.Fatalf("seed suspended computer owner: %v", err)
		}
		if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET actor_id=NULL WHERE id=$1`, f.memberSuspendedID); err != nil {
			t.Fatalf("clear suspended membership actor_id: %v", err)
		}
		if _, err := f.comments.ReplyForAgent(ctx, document.AgentReplyInput{
			AgentManagementID: f.agentMgmtRoomOnly,
			ThreadID:          f.activeThreadID,
			IdempotencyKey:    "suspended-computer-owner-account-id-" + f.suffix,
			Segments:          []document.Segment{{Type: "text", Content: "computer owner suspended"}},
		}); !errors.Is(err, document.ErrCommentForbidden) {
			t.Fatalf("ReplyForAgent(suspended computer owner via account_id) err=%v want ErrCommentForbidden", err)
		}
		if _, err := f.pool.Exec(ctx, `DELETE FROM local_computers WHERE computer_id='comp_ro'`); err != nil {
			t.Fatalf("cleanup suspended computer owner: %v", err)
		}
		if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET actor_id=$1 WHERE id=$2`, f.actorSuspended, f.memberSuspendedID); err != nil {
			t.Fatalf("restore suspended membership actor_id: %v", err)
		}
	})

	t.Run("normal input controls reject empty body, invalid parent IDs, and inactive agents", func(t *testing.T) {
		before := f.takeSnapshot(t, ctx)

		for name, emptySegs := range map[string][]document.Segment{
			"nil segments":   nil,
			"empty slice":    {},
			"empty text seg": {{Type: "text", Content: ""}},
		} {
			if _, err := f.comments.Update(ctx, document.UpdateInput{
				AccountID: f.accAlice, CommentID: f.activeCommentID, ExpectedVersion: 1, Segments: emptySegs,
			}); !errors.Is(err, document.ErrCommentInvalidInput) {
				t.Fatalf("Update(%s) err=%v want ErrCommentInvalidInput", name, err)
			}
			if _, err := f.comments.Reply(ctx, document.ReplyInput{
				AccountID: f.accAlice, ThreadID: f.activeThreadID, Segments: emptySegs,
			}); !errors.Is(err, document.ErrCommentInvalidInput) {
				t.Fatalf("Reply(%s) err=%v want ErrCommentInvalidInput", name, err)
			}
			if _, err := f.comments.ReplyForAgent(ctx, document.AgentReplyInput{
				AgentManagementID: f.agentMgmtAlice, ThreadID: f.activeThreadID,
				IdempotencyKey: "empty-agent-reply-" + name + "-" + f.suffix, Segments: emptySegs,
			}); !errors.Is(err, document.ErrCommentInvalidInput) {
				t.Fatalf("ReplyForAgent(%s) err=%v want ErrCommentInvalidInput", name, err)
			}
		}

		malformedParent := "bad\x00parent"
		if _, err := f.comments.Reply(ctx, document.ReplyInput{
			AccountID: f.accAlice, ThreadID: f.activeThreadID, ParentCommentID: &malformedParent,
			Segments: []document.Segment{{Type: "text", Content: "bad parent syntax"}},
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("Reply(malformed parent) err=%v want ErrCommentInvalidInput", err)
		}
		if _, err := f.comments.ReplyForAgent(ctx, document.AgentReplyInput{
			AgentManagementID: f.agentMgmtAlice, ThreadID: f.activeThreadID,
			IdempotencyKey: "malformed-parent-agent-" + f.suffix, ParentCommentID: &malformedParent,
			Segments: []document.Segment{{Type: "text", Content: "bad parent syntax"}},
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("ReplyForAgent(malformed parent) err=%v want ErrCommentInvalidInput", err)
		}

		missingParent := "document_comment_missing_parent_" + f.suffix
		for label, parentID := range map[string]string{
			"missing parent":      missingParent,
			"cross-thread parent": f.otherThreadCommentID,
		} {
			pid := parentID
			if _, err := f.comments.Reply(ctx, document.ReplyInput{
				AccountID: f.accAlice, ThreadID: f.activeThreadID, ParentCommentID: &pid,
				Segments: []document.Segment{{Type: "text", Content: "invalid parent"}},
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("Reply(%s) err=%v want pgx.ErrNoRows", label, err)
			}
			if _, err := f.comments.ReplyForAgent(ctx, document.AgentReplyInput{
				AgentManagementID: f.agentMgmtAlice, ThreadID: f.activeThreadID,
				IdempotencyKey: "invalid-parent-agent-" + label + "-" + f.suffix, ParentCommentID: &pid,
				Segments: []document.Segment{{Type: "text", Content: "invalid parent"}},
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("ReplyForAgent(%s) err=%v want pgx.ErrNoRows", label, err)
			}
		}

		if _, err := f.comments.Update(ctx, document.UpdateInput{
			AccountID: f.accAlice, CommentID: f.activeCommentID, ExpectedVersion: 1,
			Segments: f.revokedAgentRefSegment, DurableHead: f.durableHead, CurrentContext: f.roomCtx,
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("Update(revoked agent mention) err=%v want ErrCommentInvalidInput", err)
		}
		if _, err := f.comments.Reply(ctx, document.ReplyInput{
			AccountID: f.accAlice, ThreadID: f.activeThreadID,
			Segments: f.revokedAgentRefSegment, DurableHead: f.durableHead, CurrentContext: f.roomCtx,
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("Reply(revoked agent mention) err=%v want ErrCommentInvalidInput", err)
		}

		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("normal control rejections mutated state: before=%+v after=%+v", before, after)
		}
	})

	t.Run("authorized callers preserve error mapping, mention handling, and durable writes", func(t *testing.T) {
		before := f.takeSnapshot(t, ctx)

		if _, err := f.comments.Update(ctx, document.UpdateInput{
			AccountID: f.accDave, CommentID: f.activeCommentID, ExpectedVersion: 1,
			Segments: []document.Segment{{Type: "text", Content: "non-author edit"}},
		}); !errors.Is(err, document.ErrCommentForbidden) {
			t.Fatalf("non-author Update(plain) err=%v want ErrCommentForbidden", err)
		}
		if _, err := f.comments.Update(ctx, document.UpdateInput{
			AccountID: f.accDave, CommentID: f.activeCommentID, ExpectedVersion: 1,
			Segments: f.validAgentRefSegments, DurableHead: f.durableHead,
		}); !errors.Is(err, document.ErrCommentForbidden) {
			t.Fatalf("non-author Update(valid ref) err=%v want ErrCommentForbidden", err)
		}
		if _, err := f.comments.Update(ctx, document.UpdateInput{
			AccountID: f.accDave, CommentID: f.activeCommentID, ExpectedVersion: 1,
			Segments: f.unknownRefSegments, DurableHead: f.durableHead,
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("non-author Update(unknown ref) err=%v want ErrCommentInvalidInput", err)
		}
		if _, err := f.comments.Delete(ctx, document.DeleteInput{
			AccountID: f.accDave, CommentID: f.activeCommentID, ExpectedVersion: 1,
		}); !errors.Is(err, document.ErrCommentForbidden) {
			t.Fatalf("non-author Delete err=%v want ErrCommentForbidden", err)
		}
		if _, err := f.comments.Update(ctx, document.UpdateInput{
			AccountID: f.accAlice, CommentID: f.activeCommentID, ExpectedVersion: 1,
			Segments: f.unknownRefSegments, DurableHead: f.durableHead,
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("authorized author Update(invalid ref) err=%v want ErrCommentInvalidInput", err)
		}
		if _, err := f.comments.Update(ctx, document.UpdateInput{
			AccountID: f.accAlice, CommentID: f.activeCommentID, ExpectedVersion: 99,
			Segments: f.validAgentRefSegments, DurableHead: f.durableHead,
		}); !errors.Is(err, document.ErrCommentConflict) {
			t.Fatalf("authorized author Update(stale version) err=%v want ErrCommentConflict", err)
		}
		if _, err := f.comments.Delete(ctx, document.DeleteInput{
			AccountID: f.accAlice, CommentID: f.activeCommentID, ExpectedVersion: 99,
		}); !errors.Is(err, document.ErrCommentConflict) {
			t.Fatalf("authorized author Delete(stale version) err=%v want ErrCommentConflict", err)
		}
		if _, err := f.comments.Reply(ctx, document.ReplyInput{
			AccountID: f.accAlice, ThreadID: f.activeThreadID,
			Segments: f.unknownRefSegments, DurableHead: f.durableHead,
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("authorized Reply(invalid ref) err=%v want ErrCommentInvalidInput", err)
		}
		if _, err := f.comments.ReplyForAgent(ctx, document.AgentReplyInput{
			AgentManagementID: f.agentMgmtAlice, ThreadID: f.activeThreadID,
			IdempotencyKey: "agent-invalid-ref-" + f.suffix, Segments: f.validAgentRefSegments,
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("authorized ReplyForAgent(agent ref) err=%v want ErrCommentInvalidInput", err)
		}

		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("failed authorized calls mutated state: before=%+v after=%+v", before, after)
		}

		updated, err := f.comments.Update(ctx, document.UpdateInput{
			AccountID: f.accAlice, CommentID: f.activeCommentID, ExpectedVersion: 1,
			Segments: f.validAgentRefSegments, DurableHead: f.durableHead, CurrentContext: f.roomCtx,
		})
		if err != nil || updated.Status != http.StatusOK || updated.Comment.VersionNumber != 2 {
			t.Fatalf("authorized Update(@agent) = (%+v, %v), want status 200 version 2", updated, err)
		}
		var storedBody string
		var storedVersion int64
		if err := f.pool.QueryRow(ctx, `SELECT body,version_number FROM room_document_comments WHERE id=$1`, f.activeCommentID).Scan(&storedBody, &storedVersion); err != nil {
			t.Fatalf("read updated comment: %v", err)
		}
		if storedBody != "ping @agent" || storedVersion != 2 {
			t.Fatalf("stored comment=(%q, %d) want (%q, 2)", storedBody, storedVersion, "ping @agent")
		}

		replied, err := f.comments.Reply(ctx, document.ReplyInput{
			AccountID: f.accAlice, ThreadID: f.activeThreadID, ParentCommentID: &f.activeCommentID,
			Segments: f.validAgentRefSegments, DurableHead: f.durableHead, CurrentContext: f.roomCtx,
		})
		if err != nil || replied.Status != http.StatusCreated || replied.Comment.ID == "" {
			t.Fatalf("authorized Reply(@agent) = (%+v, %v), want 201", replied, err)
		}
		var runtimeInputCount int
		if err := f.pool.QueryRow(ctx, `SELECT count(*) FROM agent_runtime_inputs WHERE source_message_id IN ($1,$2) AND source_kind='inbox'`,
			f.activeCommentID, replied.Comment.ID).Scan(&runtimeInputCount); err != nil {
			t.Fatalf("count agent_runtime_inputs: %v", err)
		}
		if runtimeInputCount != 2 {
			t.Fatalf("agent_runtime_inputs count=%d want=2", runtimeInputCount)
		}

		agentCtx := agentcredential.WithPrincipal(ctx, agentcredential.Principal{
			CredentialID: f.credAliceID, TenantID: f.tenantA, AgentActorID: f.actorAgentAlice, AgentID: f.agentMgmtAlice,
		})
		agentKey := "agent-valid-human-ref-" + f.suffix
		agentFirst, err := f.comments.ReplyForAgent(agentCtx, document.AgentReplyInput{
			AgentManagementID: f.agentMgmtAlice, ThreadID: f.activeThreadID,
			IdempotencyKey: agentKey, Segments: f.validHumanRefSegments,
		})
		if err != nil || agentFirst.Status != http.StatusCreated || agentFirst.Replay {
			t.Fatalf("authorized ReplyForAgent(first) = (%+v, %v), want 201 non-replay", agentFirst, err)
		}
		agentReplay, err := f.comments.ReplyForAgent(agentCtx, document.AgentReplyInput{
			AgentManagementID: f.agentMgmtAlice, ThreadID: f.activeThreadID,
			IdempotencyKey: agentKey, Segments: f.validHumanRefSegments,
		})
		if err != nil || !agentReplay.Replay || agentReplay.Comment.ID != agentFirst.Comment.ID {
			t.Fatalf("authorized ReplyForAgent(replay) = (%+v, %v), want replay of %s", agentReplay, err, agentFirst.Comment.ID)
		}

		deleted, err := f.comments.Delete(ctx, document.DeleteInput{
			AccountID: f.accAlice, CommentID: replied.Comment.ID, ExpectedVersion: 1,
		})
		if err != nil || deleted.Comment.VersionNumber != 2 || deleted.Comment.DeletedAt == nil {
			t.Fatalf("Delete reply = (%+v, %v), want deleted v2", deleted, err)
		}
		beforeDeletedEdit := f.takeSnapshot(t, ctx)
		if _, err := f.comments.Update(ctx, document.UpdateInput{
			AccountID: f.accAlice, CommentID: replied.Comment.ID, ExpectedVersion: 2,
			Segments: []document.Segment{{Type: "text", Content: "plain on deleted"}},
		}); !errors.Is(err, document.ErrCommentConflict) {
			t.Fatalf("Update(deleted comment, plain) err=%v want ErrCommentConflict", err)
		}
		if _, err := f.comments.Update(ctx, document.UpdateInput{
			AccountID: f.accAlice, CommentID: replied.Comment.ID, ExpectedVersion: 2,
			Segments: f.validAgentRefSegments, DurableHead: f.durableHead,
		}); !errors.Is(err, document.ErrCommentConflict) {
			t.Fatalf("Update(deleted comment, valid ref) err=%v want ErrCommentConflict", err)
		}
		if _, err := f.comments.Update(ctx, document.UpdateInput{
			AccountID: f.accAlice, CommentID: replied.Comment.ID, ExpectedVersion: 2,
			Segments: f.unknownRefSegments, DurableHead: f.durableHead,
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("Update(deleted comment, unknown ref) err=%v want ErrCommentInvalidInput", err)
		}
		if _, err := f.comments.Delete(ctx, document.DeleteInput{
			AccountID: f.accAlice, CommentID: replied.Comment.ID, ExpectedVersion: 2,
		}); !errors.Is(err, document.ErrCommentConflict) {
			t.Fatalf("Delete(already deleted) err=%v want ErrCommentConflict", err)
		}
		if afterDeletedEdit := f.takeSnapshot(t, ctx); afterDeletedEdit != beforeDeletedEdit {
			t.Fatalf("rejected deleted mutations modified state: before=%+v after=%+v", beforeDeletedEdit, afterDeletedEdit)
		}
	})

	t.Run("CreateThread preflights authority and enterprise membership before mention and version anchor checks", func(t *testing.T) {
		before := f.takeSnapshot(t, ctx)
		selAnchor := &document.AnchorInput{QuotedText: "preflight quote", BlockID: "blk_create"}
		unauthCases := []struct {
			name  string
			input document.CreateThreadInput
		}{
			{"cross-tenant unknown ref", document.CreateThreadInput{AccountID: f.accBob, DocumentID: f.docID, Anchor: selAnchor, Segments: f.unknownRefSegments, DurableHead: f.durableHead}},
			{"same-tenant no-access unknown ref", document.CreateThreadInput{AccountID: f.accCharlie, DocumentID: f.docID, Anchor: selAnchor, Segments: f.unknownRefSegments, DurableHead: f.durableHead}},
			{"missing doc unknown ref", document.CreateThreadInput{AccountID: f.accAlice, DocumentID: "doc_missing_" + f.suffix, Anchor: selAnchor, Segments: f.unknownRefSegments, DurableHead: f.durableHead}},
			{"cross-tenant missing version", document.CreateThreadInput{AccountID: f.accBob, DocumentID: f.docID, DocumentVersionID: "ver_missing_" + f.suffix, Segments: []document.Segment{{Type: "text", Content: "hi"}}}},
			{"suspended enterprise human unknown ref", document.CreateThreadInput{AccountID: f.accSuspended, DocumentID: f.docID, Anchor: selAnchor, Segments: f.unknownRefSegments, DurableHead: f.durableHead}},
			{"suspended enterprise human version anchor", document.CreateThreadInput{AccountID: f.accSuspended, DocumentID: f.docID, DocumentVersionID: f.docVersionID, Segments: []document.Segment{{Type: "text", Content: "hi"}}}},
		}
		for _, tc := range unauthCases {
			if _, err := f.comments.CreateThread(ctx, tc.input); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("CreateThread(%s) err=%v want pgx.ErrNoRows", tc.name, err)
			}
		}
		if _, err := f.comments.CreateThread(ctx, document.CreateThreadInput{
			AccountID: f.accAlice, DocumentID: f.docID, Anchor: selAnchor,
			Segments: f.unknownRefSegments, DurableHead: f.durableHead,
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("authorized CreateThread(unknown ref) err=%v want ErrCommentInvalidInput", err)
		}
		if _, err := f.comments.CreateThread(ctx, document.CreateThreadInput{
			AccountID: f.accAlice, DocumentID: f.docID, DocumentVersionID: "ver_missing_" + f.suffix,
			Segments: []document.Segment{{Type: "text", Content: "missing version"}},
		}); !errors.Is(err, document.ErrCommentInvalidInput) {
			t.Fatalf("authorized CreateThread(missing version) err=%v want ErrCommentInvalidInput", err)
		}
		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("rejected CreateThread calls mutated state: before=%+v after=%+v", before, after)
		}
		// Positive controls: version-anchored thread and active enterprise human selection thread succeed.
		verCreated, err := f.comments.CreateThread(ctx, document.CreateThreadInput{
			AccountID: f.accAlice, DocumentID: f.docID, DocumentVersionID: f.docVersionID,
			Segments: []document.Segment{{Type: "text", Content: "Version anchored comment"}},
		})
		if err != nil || verCreated.Status != http.StatusCreated || verCreated.Thread.Anchor.DocumentVersionID != f.docVersionID {
			t.Fatalf("CreateThread(valid version) = (%+v, %v), want 201 with version %s", verCreated, err, f.docVersionID)
		}
		daveCreated, err := f.comments.CreateThread(ctx, document.CreateThreadInput{
			AccountID: f.accDave, DocumentID: f.docID, Anchor: selAnchor,
			Segments: []document.Segment{{Type: "text", Content: "Active enterprise member thread"}},
		})
		if err != nil || daveCreated.Status != http.StatusCreated || daveCreated.Thread.ID == "" {
			t.Fatalf("CreateThread(active enterprise member) = (%+v, %v), want 201", daveCreated, err)
		}
	})

	if failures := f.tracer.Failures(); failures != 0 {
		t.Fatalf("observed %d serialization or deadlock failures", failures)
	}
}
