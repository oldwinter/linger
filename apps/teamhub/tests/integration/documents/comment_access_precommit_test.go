package documents_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

// TestCommentPreCommitAuthorizationRecheckAndRollback deterministically pauses
// each affected comment write path on lock_document_event_scopes (inside
// recordCommentChange, after pre-write row locks and table mutations, before
// tx.Commit). Under READ COMMITTED, the final lock-free pre-commit authority
// check observes any revocation, Room unbinding, or Enterprise suspension
// committed while waiting and rolls back all uncommitted writes and events,
// while never falsely rejecting normal commits after own-transaction writes.
func TestCommentPreCommitAuthorizationRecheckAndRollback(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	f := newCommentAccessFixture(t, ctx)

	// Grant Dave membership in roomA so CurrentContext room-scoped mutations
	// succeed when active, and tag activeThreadID with legacy room_id=roomA.
	if _, err := f.pool.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id)
		VALUES($1,$2,$3,'member',$4)`, f.roomA, f.tenantA, f.actorDave, f.actorAlice); err != nil {
		t.Fatalf("add Dave to roomA: %v", err)
	}
	if _, err := f.pool.Exec(ctx, `UPDATE room_document_comment_threads SET room_id=$1 WHERE id=$2`, f.roomA, f.activeThreadID); err != nil {
		t.Fatalf("set legacy room_id on thread: %v", err)
	}

	countThreads := func() int {
		t.Helper()
		qCtx, qCancel := context.WithTimeout(ctx, 5*time.Second)
		defer qCancel()
		var n int
		if err := f.pool.QueryRow(qCtx, `SELECT count(*) FROM room_document_comment_threads WHERE document_id=$1`, f.docID).Scan(&n); err != nil {
			t.Fatalf("count threads: %v", err)
		}
		return n
	}

	roomOnlyCtx := func(base context.Context) context.Context {
		return agentcredential.WithPrincipal(base, agentcredential.Principal{
			CredentialID: f.credRoomOnlyID, TenantID: f.tenantA,
			AgentActorID: f.actorAgentRoomOnly, AgentID: f.agentMgmtRoomOnly,
		})
	}

	// runPausedAtEventLock holds ONLY lock_document_event_scopes (advisory lock)
	// so the comment write acquires all pre-write row locks, passes pre-write
	// checks, executes its comment/thread SQL writes, and blocks inside
	// recordCommentChange before the final pre-commit re-check and tx.Commit.
	runPausedAtEventLock := func(
		label string,
		call func(context.Context) error,
		mutateDuringWait func(context.Context) error,
		wantErr error,
	) {
		t.Helper()
		beforeSnap := f.takeSnapshot(t, ctx)
		beforeThreads := countThreads()

		holderTx, err := f.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatalf("%s begin holder: %v", label, err)
		}
		defer holderTx.Rollback(ctx)
		var holderPID int
		if err := holderTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPID); err != nil {
			t.Fatalf("%s holder pid: %v", label, err)
		}
		if _, err := holderTx.Exec(ctx, `SELECT lock_document_event_scopes(ARRAY[$1::text])`, f.docID); err != nil {
			t.Fatalf("%s lock document event scope: %v", label, err)
		}

		opCtx, opCancel := context.WithTimeout(ctx, 15*time.Second)
		defer opCancel()
		errCh := make(chan error, 1)
		go func() { errCh <- call(opCtx) }()

		if early, waitErr := f.waitForLockWaiter(ctx, holderPID, []string{"advisory"}, errCh); early || waitErr != nil {
			_ = holderTx.Rollback(ctx)
			opCancel()
			if !early {
				_ = awaitCommentResult(t, label+"(abort)", errCh)
			}
			t.Fatalf("%s failed waiting on lock_document_event_scopes (early=%v): %v", label, early, waitErr)
		}

		if mutateDuringWait != nil {
			mutCtx, mutCancel := context.WithTimeout(ctx, 5*time.Second)
			mutErr := mutateDuringWait(mutCtx)
			mutCancel()
			if mutErr != nil {
				_ = holderTx.Rollback(ctx)
				opCancel()
				_ = awaitCommentResult(t, label+"(mut abort)", errCh)
				t.Fatalf("%s mutate during event-lock wait: %v", label, mutErr)
			}
		}

		if err := holderTx.Commit(ctx); err != nil {
			opCancel()
			_ = awaitCommentResult(t, label+"(commit abort)", errCh)
			t.Fatalf("%s commit holder: %v", label, err)
		}

		gotErr := awaitCommentResult(t, label, errCh)
		if wantErr == nil {
			if gotErr != nil {
				t.Fatalf("%s err=%v want nil", label, gotErr)
			}
			return
		}
		if !errors.Is(gotErr, wantErr) {
			t.Fatalf("%s err=%v want %v", label, gotErr, wantErr)
		}
		if afterSnap := f.takeSnapshot(t, ctx); afterSnap != beforeSnap {
			t.Fatalf("%s did not roll back all writes/events: before=%+v after=%+v", label, beforeSnap, afterSnap)
		}
		if afterThreads := countThreads(); afterThreads != beforeThreads {
			t.Fatalf("%s leaked thread rows: before=%d after=%d", label, beforeThreads, afterThreads)
		}
	}

	restoreAll := func() {
		t.Helper()
		stmts := []struct {
			sql  string
			args []any
		}{
			{`UPDATE document_direct_collaborators SET status='active', revoked_at=NULL, version=version+1 WHERE id=$1 AND status<>'active'`, []any{f.collabDaveID}},
			{`UPDATE enterprise_memberships SET status='active' WHERE id IN ($1,$2) AND status<>'active'`, []any{f.memberDaveID, f.memberCharlieID}},
			{`UPDATE document_context_bindings SET status='active', access_epoch=access_epoch+1, updated_at=clock_timestamp() WHERE document_id=$1 AND room_id=$2 AND status<>'active'`, []any{f.docID, f.roomA}},
		}
		for _, stmt := range stmts {
			if _, err := f.pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
				t.Fatalf("restore fixture (%s): %v", stmt.sql, err)
			}
		}
	}

	revokeDaveCollab := func(mutCtx context.Context) error {
		_, err := f.pool.Exec(mutCtx, `UPDATE document_direct_collaborators SET status='revoked', revoked_at=now(), version=version+1 WHERE id=$1`, f.collabDaveID)
		return err
	}
	suspendDaveEnterprise := func(mutCtx context.Context) error {
		_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberDaveID)
		return err
	}
	suspendRoomBinding := func(mutCtx context.Context) error {
		_, err := f.pool.Exec(mutCtx, `UPDATE document_context_bindings SET status='suspended', access_epoch=access_epoch+1, updated_at=clock_timestamp() WHERE document_id=$1 AND room_id=$2`, f.docID, f.roomA)
		return err
	}
	suspendAgentOwnerEnterprise := func(mutCtx context.Context) error {
		_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberCharlieID)
		return err
	}

	t.Run("normal commits succeed across all six paths without falsely rejecting own writes", func(t *testing.T) {
		var createdThreadID, createdCommentID string
		runPausedAtEventLock("CreateThread(normal pre-commit)",
			func(callCtx context.Context) error {
				res, callErr := f.comments.CreateThread(callCtx, document.CreateThreadInput{
					AccountID: f.accDave, DocumentID: f.docID, CurrentContext: f.roomCtx,
					DurableHead: f.durableHead,
					Anchor:      &document.AnchorInput{QuotedText: "normal precommit", BlockID: "blk_pc_norm"},
					Segments:    f.validAgentRefSegments,
				})
				if callErr == nil {
					if res.Status != http.StatusCreated {
						return errors.New("unexpected create status")
					}
					createdThreadID = res.Thread.ID
					createdCommentID = res.Thread.Comments[0].ID
				}
				return callErr
			},
			nil, nil,
		)

		runPausedAtEventLock("Update(normal pre-commit after version bump)",
			func(callCtx context.Context) error {
				res, callErr := f.comments.Update(callCtx, document.UpdateInput{
					AccountID: f.accDave, CommentID: createdCommentID, ExpectedVersion: 1,
					CurrentContext: f.roomCtx, DurableHead: f.durableHead,
					Segments: []document.Segment{{Type: "text", Content: "normal edit v2"}},
				})
				if callErr == nil && (res.Status != http.StatusOK || res.Comment.VersionNumber != 2) {
					return errors.New("unexpected update result")
				}
				return callErr
			},
			nil, nil,
		)

		runPausedAtEventLock("Reply(normal pre-commit)",
			func(callCtx context.Context) error {
				res, callErr := f.comments.Reply(callCtx, document.ReplyInput{
					AccountID: f.accDave, ThreadID: createdThreadID, CurrentContext: f.roomCtx,
					Segments: []document.Segment{{Type: "text", Content: "normal human reply"}},
				})
				if callErr == nil && res.Status != http.StatusCreated {
					return errors.New("unexpected reply status")
				}
				return callErr
			},
			nil, nil,
		)

		runPausedAtEventLock("ReplyForAgent(normal pre-commit with credential and idempotency)",
			func(callCtx context.Context) error {
				res, callErr := f.comments.ReplyForAgent(roomOnlyCtx(callCtx), document.AgentReplyInput{
					AgentManagementID: f.agentMgmtRoomOnly, ThreadID: createdThreadID,
					IdempotencyKey: "precommit-agent-ok-" + f.suffix,
					Segments:       []document.Segment{{Type: "text", Content: "normal agent reply"}},
				})
				if callErr == nil && res.Status != http.StatusCreated {
					return errors.New("unexpected agent reply status")
				}
				return callErr
			},
			nil, nil,
		)

		runPausedAtEventLock("Resolve(normal pre-commit after resolved_at write)",
			func(callCtx context.Context) error {
				res, callErr := f.comments.Resolve(callCtx, document.ResolutionInput{
					AccountID: f.accDave, ThreadID: createdThreadID,
				})
				if callErr == nil && (res.Status != http.StatusOK || !res.Thread.Resolved) {
					return errors.New("unexpected resolve result")
				}
				return callErr
			},
			nil, nil,
		)

		runPausedAtEventLock("Reopen(normal pre-commit after resolved_at clear)",
			func(callCtx context.Context) error {
				res, callErr := f.comments.Reopen(callCtx, document.ResolutionInput{
					AccountID: f.accDave, ThreadID: createdThreadID,
				})
				if callErr == nil && (res.Status != http.StatusOK || res.Thread.Resolved) {
					return errors.New("unexpected reopen result")
				}
				return callErr
			},
			nil, nil,
		)

		runPausedAtEventLock("Delete(normal pre-commit after deleted_at and version bump)",
			func(callCtx context.Context) error {
				res, callErr := f.comments.Delete(callCtx, document.DeleteInput{
					AccountID: f.accDave, CommentID: createdCommentID, ExpectedVersion: 2,
				})
				if callErr == nil && (res.Status != http.StatusOK || res.Comment.DeletedAt == nil || res.Comment.VersionNumber != 3) {
					return errors.New("unexpected delete result")
				}
				return callErr
			},
			nil, nil,
		)
	})

	t.Run("revocation, suspension, or room unbinding during event-lock wait rolls back all writes and events", func(t *testing.T) {
		seed, err := f.comments.Reply(ctx, document.ReplyInput{
			AccountID: f.accDave, ThreadID: f.activeThreadID, CurrentContext: f.roomCtx,
			Segments: []document.Segment{{Type: "text", Content: "precommit rollback seed"}},
		})
		if err != nil {
			t.Fatalf("seed Dave rollback comment: %v", err)
		}
		daveCommentID := seed.Comment.ID

		// 1. CreateThread (with CurrentContext + Agent mention)
		createCall := func(callCtx context.Context) error {
			_, callErr := f.comments.CreateThread(callCtx, document.CreateThreadInput{
				AccountID: f.accDave, DocumentID: f.docID, CurrentContext: f.roomCtx,
				DurableHead: f.durableHead,
				Anchor:      &document.AnchorInput{QuotedText: "rollback create", BlockID: "blk_pc_rb"},
				Segments:    f.validAgentRefSegments,
			})
			return callErr
		}
		// Remove Dave from roomA temporarily only when testing direct-collaborator revocation,
		// so revoking collabDaveID removes Dave's sole document access.
		if _, err := f.pool.Exec(ctx, `DELETE FROM room_members WHERE room_id=$1 AND actor_id=$2`, f.roomA, f.actorDave); err != nil {
			t.Fatal(err)
		}
		runPausedAtEventLock("CreateThread(event-lock collaborator revocation)",
			func(callCtx context.Context) error {
				_, callErr := f.comments.CreateThread(callCtx, document.CreateThreadInput{
					AccountID: f.accDave, DocumentID: f.docID, DurableHead: f.durableHead,
					Anchor:   &document.AnchorInput{QuotedText: "rollback create collab", BlockID: "blk_pc_rb_c"},
					Segments: f.validAgentRefSegments,
				})
				return callErr
			},
			revokeDaveCollab, pgx.ErrNoRows,
		)
		restoreAll()
		if _, err := f.pool.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES($1,$2,$3,'member',$4)`, f.roomA, f.tenantA, f.actorDave, f.actorAlice); err != nil {
			t.Fatal(err)
		}
		runPausedAtEventLock("CreateThread(event-lock enterprise suspension)", createCall, suspendDaveEnterprise, pgx.ErrNoRows)
		restoreAll()
		runPausedAtEventLock("CreateThread(event-lock room binding suspension)",
			func(callCtx context.Context) error {
				_, callErr := f.comments.CreateThread(callCtx, document.CreateThreadInput{
					AccountID: f.accDave, DocumentID: f.docID, CurrentContext: f.roomCtx,
					Anchor:   &document.AnchorInput{QuotedText: "rollback create room", BlockID: "blk_pc_rb_r"},
					Segments: []document.Segment{{Type: "text", Content: "stale room create"}},
				})
				return callErr
			},
			suspendRoomBinding, document.ErrCommentInvalidInput,
		)
		restoreAll()

		// 2. Update (with CurrentContext + Agent mention for enterprise suspension;
		// plain text with CurrentContext for room binding suspension so the rollback
		// exercises confirmCommentCommitAuthority's resolveMentionRoomID check).
		updateWithRoomMention := func(callCtx context.Context) error {
			_, callErr := f.comments.Update(callCtx, document.UpdateInput{
				AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1,
				CurrentContext: f.roomCtx, DurableHead: f.durableHead,
				Segments: f.validAgentRefSegments,
			})
			return callErr
		}
		runPausedAtEventLock("Update(event-lock enterprise suspension)", updateWithRoomMention, suspendDaveEnterprise, pgx.ErrNoRows)
		restoreAll()
		runPausedAtEventLock("Update(event-lock room binding suspension)",
			func(callCtx context.Context) error {
				_, callErr := f.comments.Update(callCtx, document.UpdateInput{
					AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1,
					CurrentContext: f.roomCtx,
					Segments:       []document.Segment{{Type: "text", Content: "stale room edit"}},
				})
				return callErr
			},
			suspendRoomBinding, document.ErrCommentInvalidInput,
		)
		restoreAll()
		var bodyAfter string
		var versionAfter int64
		if err := f.pool.QueryRow(ctx, `SELECT body,version_number FROM room_document_comments WHERE id=$1`, daveCommentID).Scan(&bodyAfter, &versionAfter); err != nil {
			t.Fatal(err)
		}
		if bodyAfter != "precommit rollback seed" || versionAfter != 1 {
			t.Fatalf("rolled-back Update mutated comment=(%q, v%d) want unchanged v1", bodyAfter, versionAfter)
		}

		// 3. Reply (human, with CurrentContext + Agent mention for enterprise suspension;
		// plain text with CurrentContext for room binding suspension).
		replyWithRoomMention := func(callCtx context.Context) error {
			_, callErr := f.comments.Reply(callCtx, document.ReplyInput{
				AccountID: f.accDave, ThreadID: f.activeThreadID,
				CurrentContext: f.roomCtx, DurableHead: f.durableHead,
				Segments: f.validAgentRefSegments,
			})
			return callErr
		}
		runPausedAtEventLock("Reply(event-lock enterprise suspension)", replyWithRoomMention, suspendDaveEnterprise, pgx.ErrNoRows)
		restoreAll()
		runPausedAtEventLock("Reply(event-lock room binding suspension)",
			func(callCtx context.Context) error {
				_, callErr := f.comments.Reply(callCtx, document.ReplyInput{
					AccountID: f.accDave, ThreadID: f.activeThreadID,
					CurrentContext: f.roomCtx,
					Segments:       []document.Segment{{Type: "text", Content: "stale room reply"}},
				})
				return callErr
			},
			suspendRoomBinding, document.ErrCommentInvalidInput,
		)
		restoreAll()

		// 4. Delete (enterprise suspension + sole-access collaborator revocation)
		deleteCall := func(callCtx context.Context) error {
			_, callErr := f.comments.Delete(callCtx, document.DeleteInput{
				AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1,
			})
			return callErr
		}
		runPausedAtEventLock("Delete(event-lock enterprise suspension)", deleteCall, suspendDaveEnterprise, pgx.ErrNoRows)
		restoreAll()
		var deletedAt *time.Time
		if err := f.pool.QueryRow(ctx, `SELECT deleted_at,version_number FROM room_document_comments WHERE id=$1`, daveCommentID).Scan(&deletedAt, &versionAfter); err != nil {
			t.Fatal(err)
		}
		if deletedAt != nil || versionAfter != 1 {
			t.Fatalf("rolled-back Delete mutated comment=(deleted_at=%v, v%d) want undeleted v1", deletedAt, versionAfter)
		}

		// 5. Resolve & Reopen (enterprise suspension + collaborator revocation)
		runPausedAtEventLock("Resolve(event-lock enterprise suspension)",
			func(callCtx context.Context) error {
				_, callErr := f.comments.Resolve(callCtx, document.ResolutionInput{
					AccountID: f.accDave, ThreadID: f.activeThreadID,
				})
				return callErr
			},
			suspendDaveEnterprise, pgx.ErrNoRows,
		)
		restoreAll()
		var resolvedAt *time.Time
		if err := f.pool.QueryRow(ctx, `SELECT resolved_at FROM room_document_comment_threads WHERE id=$1`, f.activeThreadID).Scan(&resolvedAt); err != nil {
			t.Fatal(err)
		}
		if resolvedAt != nil {
			t.Fatalf("rolled-back Resolve persisted resolved_at=%v want nil", resolvedAt)
		}

		// Resolve via Alice, remove Dave from roomA so collab revocation removes sole doc access,
		// then verify Reopen rolls back on collaborator revocation during event-lock wait.
		if _, err := f.comments.Resolve(ctx, document.ResolutionInput{AccountID: f.accAlice, ThreadID: f.activeThreadID}); err != nil {
			t.Fatalf("seed resolved thread for Reopen rollback: %v", err)
		}
		if _, err := f.pool.Exec(ctx, `DELETE FROM room_members WHERE room_id=$1 AND actor_id=$2`, f.roomA, f.actorDave); err != nil {
			t.Fatal(err)
		}
		runPausedAtEventLock("Reopen(event-lock collaborator revocation)",
			func(callCtx context.Context) error {
				_, callErr := f.comments.Reopen(callCtx, document.ResolutionInput{
					AccountID: f.accDave, ThreadID: f.activeThreadID,
				})
				return callErr
			},
			revokeDaveCollab, pgx.ErrNoRows,
		)
		restoreAll()
		if err := f.pool.QueryRow(ctx, `SELECT resolved_at FROM room_document_comment_threads WHERE id=$1`, f.activeThreadID).Scan(&resolvedAt); err != nil {
			t.Fatal(err)
		}
		if resolvedAt == nil {
			t.Fatal("rolled-back Reopen cleared resolved_at; want thread to remain resolved")
		}
		if _, err := f.comments.Reopen(ctx, document.ResolutionInput{AccountID: f.accAlice, ThreadID: f.activeThreadID}); err != nil {
			t.Fatalf("restore open thread: %v", err)
		}

		// 6. ReplyForAgent (with credential + idempotency key): room binding suspension
		// -> pgx.ErrNoRows and enterprise owner suspension -> ErrCommentForbidden,
		// rolling back comment, document_events, AND command_replays.
		runPausedAtEventLock("ReplyForAgent(event-lock room binding suspension)",
			func(callCtx context.Context) error {
				_, callErr := f.comments.ReplyForAgent(roomOnlyCtx(callCtx), document.AgentReplyInput{
					AgentManagementID: f.agentMgmtRoomOnly, ThreadID: f.activeThreadID,
					IdempotencyKey: "precommit-agent-binding-rb-" + f.suffix,
					Segments:       []document.Segment{{Type: "text", Content: "stale agent reply after binding suspend"}},
				})
				return callErr
			},
			suspendRoomBinding, pgx.ErrNoRows,
		)
		restoreAll()
		runPausedAtEventLock("ReplyForAgent(event-lock enterprise owner suspension)",
			func(callCtx context.Context) error {
				_, callErr := f.comments.ReplyForAgent(roomOnlyCtx(callCtx), document.AgentReplyInput{
					AgentManagementID: f.agentMgmtRoomOnly, ThreadID: f.activeThreadID,
					IdempotencyKey: "precommit-agent-ent-rb-" + f.suffix,
					Segments:       []document.Segment{{Type: "text", Content: "stale agent reply after owner suspend"}},
				})
				return callErr
			},
			suspendAgentOwnerEnterprise, document.ErrCommentForbidden,
		)
		restoreAll()
	})

	if failures := f.tracer.Failures(); failures != 0 {
		t.Fatalf("observed %d serialization or deadlock failures", failures)
	}
}

type lateWriteSnapshot struct {
	base                    commentAccessSnapshot
	threads                 int
	roomNextSeq             int64
	readThroughRoomSeq      int64
	execContextCount        int
	execContextStateRev     int64
	execContextNextInputSeq int64
	localRuns               int
	localRunInputs          int
	riverJobs               int
}

func (f *commentAccessFixture) takeLateWriteSnapshot(
	t *testing.T,
	ctx context.Context,
	readStateActorID string,
	contextKey string,
) lateWriteSnapshot {
	t.Helper()
	snapCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	s := lateWriteSnapshot{base: f.takeSnapshot(t, snapCtx)}
	if err := f.pool.QueryRow(snapCtx, `SELECT
		(SELECT count(*) FROM room_document_comment_threads WHERE document_id=$1),
		(SELECT next_room_seq FROM rooms WHERE id=$2),
		COALESCE((SELECT read_through_room_seq FROM room_member_states WHERE room_id=$2 AND actor_id=$3), -1),
		(SELECT count(*) FROM agent_execution_contexts WHERE context_key=$4),
		COALESCE((SELECT state_revision FROM agent_execution_contexts WHERE context_key=$4), -1),
		COALESCE((SELECT next_input_sequence FROM agent_execution_contexts WHERE context_key=$4), -1),
		(SELECT count(*) FROM agent_local_runs WHERE context_key=$4),
		(SELECT count(*) FROM agent_local_run_inputs WHERE context_key=$4),
		(SELECT count(*) FROM river_job)`,
		f.docID, f.roomA, readStateActorID, contextKey,
	).Scan(
		&s.threads,
		&s.roomNextSeq,
		&s.readThroughRoomSeq,
		&s.execContextCount,
		&s.execContextStateRev,
		&s.execContextNextInputSeq,
		&s.localRuns,
		&s.localRunInputs,
		&s.riverJobs,
	); err != nil {
		t.Fatalf("late-write snapshot query: %v", err)
	}
	return s
}

// waitForLockWaiterOnQuery observes pg_stat_activity + pg_blocking_pids through
// the dedicated observer connection until a backend blocked by blockerPID is
// executing a query containing every marker in requiredSubstrings. It fails
// early if the operation exits, the context expires, or the backend blocks on a
// different SQL statement.
func (f *commentAccessFixture) waitForLockWaiterOnQuery(
	ctx context.Context,
	blockerPID int,
	waitEvents []string,
	requiredSubstrings []string,
	earlyErrCh <-chan error,
) (string, bool, error) {
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case earlyErr := <-earlyErrCh:
			return "", true, earlyErr
		case <-ctx.Done():
			return "", false, ctx.Err()
		default:
		}
		pollCtx, pollCancel := context.WithTimeout(ctx, 2*time.Second)
		var observedQuery string
		err := f.observerConn.QueryRow(pollCtx, `SELECT a.query
			FROM pg_stat_activity a
			WHERE a.datname = current_database()
			  AND a.pid <> pg_backend_pid()
			  AND a.wait_event_type = 'Lock'
			  AND a.wait_event = ANY($2::text[])
			  AND $1 = ANY(pg_blocking_pids(a.pid))
			LIMIT 1`, blockerPID, waitEvents).Scan(&observedQuery)
		pollCancel()
		if err == nil {
			for _, sub := range requiredSubstrings {
				if !strings.Contains(observedQuery, sub) {
					return observedQuery, false, fmt.Errorf(
						"waiter blocked on pid %d with unexpected query %q (missing %q)",
						blockerPID, observedQuery, sub,
					)
				}
			}
			return observedQuery, false, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return "", false, fmt.Errorf("poll lock waiter query (pid=%d events=%v): %w", blockerPID, waitEvents, err)
		}
		timer := time.NewTimer(15 * time.Millisecond)
		select {
		case earlyErr := <-earlyErrCh:
			timer.Stop()
			return "", true, earlyErr
		case <-ctx.Done():
			timer.Stop()
			return "", false, ctx.Err()
		case <-timer.C:
		}
	}
	return "", false, fmt.Errorf("timed out waiting for backend to block on pid %d (events=%v markers=%v)", blockerPID, waitEvents, requiredSubstrings)
}

func commentDocumentContextKey(t *testing.T, agentMgmtID, docID string) string {
	t.Helper()
	raw, err := json.Marshal([]string{"document", agentMgmtID, docID})
	if err != nil {
		t.Fatalf("marshal document context key: %v", err)
	}
	return string(raw)
}

func runPausedAtLateWriteRowLock(
	t *testing.T,
	ctx context.Context,
	f *commentAccessFixture,
	label string,
	readStateActorID string,
	contextKey string,
	acquireRowLock func(context.Context, pgx.Tx) error,
	requiredQueryMarkers []string,
	call func(context.Context) error,
	mutateDuringWait func(context.Context) error,
	wantErr error,
) {
	t.Helper()
	before := f.takeLateWriteSnapshot(t, ctx, readStateActorID, contextKey)

	holderTx, err := f.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		t.Fatalf("%s begin holder: %v", label, err)
	}
	holderSettled := false
	defer func() {
		if !holderSettled {
			rbCtx, rbCancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = holderTx.Rollback(rbCtx)
			rbCancel()
		}
	}()

	var holderPID int
	if err := holderTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPID); err != nil {
		t.Fatalf("%s holder pid: %v", label, err)
	}
	if err := acquireRowLock(ctx, holderTx); err != nil {
		t.Fatalf("%s acquire holder row lock: %v", label, err)
	}

	opCtx, opCancel := context.WithTimeout(ctx, 15*time.Second)
	defer opCancel()
	errCh := make(chan error, 1)
	go func() { errCh <- call(opCtx) }()

	abortWaiter := func(alreadySettled bool) {
		if !holderSettled {
			rbCtx, rbCancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = holderTx.Rollback(rbCtx)
			rbCancel()
			holderSettled = true
		}
		opCancel()
		if !alreadySettled {
			select {
			case <-errCh:
			case <-time.After(5 * time.Second):
			}
		}
	}

	observedQuery, early, waitErr := f.waitForLockWaiterOnQuery(
		ctx, holderPID, []string{"transactionid", "tuple"}, requiredQueryMarkers, errCh,
	)
	if early || waitErr != nil {
		abortWaiter(early)
		t.Fatalf("%s failed waiting at target write site (early=%v): %v", label, early, waitErr)
	}
	t.Logf("%s observed blocked SQL on pid %d: %.140s", label, holderPID, strings.ReplaceAll(observedQuery, "\n", " "))

	mutCtx, mutCancel := context.WithTimeout(ctx, 5*time.Second)
	mutErr := mutateDuringWait(mutCtx)
	mutCancel()
	if mutErr != nil {
		abortWaiter(false)
		t.Fatalf("%s mutate during wait: %v", label, mutErr)
	}

	if err := holderTx.Commit(ctx); err != nil {
		abortWaiter(false)
		t.Fatalf("%s commit holder: %v", label, err)
	}
	holderSettled = true

	gotErr := awaitCommentResult(t, label, errCh)
	if !errors.Is(gotErr, wantErr) {
		t.Fatalf("%s err=%v want %v", label, gotErr, wantErr)
	}
	after := f.takeLateWriteSnapshot(t, ctx, readStateActorID, contextKey)
	if after != before {
		t.Fatalf("%s did not roll back all late-write mutations: before=%+v after=%+v", label, before, after)
	}
}

// TestCommentPreCommitLateWriteWaitRecheckAndRollback verifies that blocking on
// late post-event-lock write sites -- specifically comment_mentions.go:218
// (AdvanceRoomMemberReadState UPSERT on room_member_states) and
// input_runtime.go:58 (LockAgentExecutionContext on agent_execution_contexts) --
// still observes concurrent suspension or revocation in
// confirmCommentCommitAuthority and rolls back read_through_room_seq,
// agent_execution_contexts, agent_local_runs, river_job, and all comment/event
// rows. Each leaf subtest initializes an isolated database fixture and can run
// independently.
func TestCommentPreCommitLateWriteWaitRecheckAndRollback(t *testing.T) {
	t.Run("room_member_states_upsert_wait_enterprise_suspension", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
		defer cancel()
		f := newCommentAccessFixture(t, ctx)

		if _, err := f.pool.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id)
			VALUES($1,$2,$3,'member',$4)`, f.roomA, f.tenantA, f.actorDave, f.actorAlice); err != nil {
			t.Fatalf("add Dave to roomA: %v", err)
		}
		// Legitimately seed room_member_states and agent_execution_contexts via normal mention reply.
		if _, err := f.comments.Reply(ctx, document.ReplyInput{
			AccountID: f.accDave, ThreadID: f.activeThreadID,
			CurrentContext: f.roomCtx, DurableHead: f.durableHead,
			Segments: f.validAgentRefSegments,
		}); err != nil {
			t.Fatalf("seed room_member_states and execution context: %v", err)
		}

		contextKey := commentDocumentContextKey(t, f.agentMgmtAlice, f.docID)
		seeded := f.takeLateWriteSnapshot(t, ctx, f.actorDave, contextKey)
		if seeded.readThroughRoomSeq < 1 || seeded.execContextCount != 1 || seeded.localRuns < 1 || seeded.riverJobs < 1 {
			t.Fatalf("unexpected seeded state before room_member_states wait: %+v", seeded)
		}

		runPausedAtLateWriteRowLock(
			t, ctx, f,
			"CreateThread(room_member_states UPSERT wait + enterprise suspension)",
			f.actorDave, contextKey,
			func(lockCtx context.Context, tx pgx.Tx) error {
				var seq int64
				return tx.QueryRow(lockCtx,
					`SELECT read_through_room_seq FROM room_member_states WHERE room_id=$1 AND actor_id=$2 FOR UPDATE`,
					f.roomA, f.actorDave,
				).Scan(&seq)
			},
			[]string{"AdvanceRoomMemberReadState", "INSERT INTO room_member_states", "ON CONFLICT (room_id,actor_id) DO UPDATE"},
			func(callCtx context.Context) error {
				_, callErr := f.comments.CreateThread(callCtx, document.CreateThreadInput{
					AccountID: f.accDave, DocumentID: f.docID,
					CurrentContext: f.roomCtx, DurableHead: f.durableHead,
					Anchor:   &document.AnchorInput{QuotedText: "late rms wait", BlockID: "blk_rms_susp"},
					Segments: f.validAgentRefSegments,
				})
				return callErr
			},
			func(mutCtx context.Context) error {
				_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberDaveID)
				return err
			},
			pgx.ErrNoRows,
		)

		if failures := f.tracer.Failures(); failures != 0 {
			t.Fatalf("observed %d serialization or deadlock failures", failures)
		}
	})

	t.Run("room_member_states_upsert_wait_collaborator_revocation", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
		defer cancel()
		f := newCommentAccessFixture(t, ctx)

		if _, err := f.pool.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id)
			VALUES($1,$2,$3,'member',$4)`, f.roomA, f.tenantA, f.actorDave, f.actorAlice); err != nil {
			t.Fatalf("add Dave to roomA: %v", err)
		}
		if _, err := f.pool.Exec(ctx, `UPDATE room_document_comment_threads SET room_id=$1 WHERE id=$2`, f.roomA, f.activeThreadID); err != nil {
			t.Fatalf("tag legacy room_id on thread: %v", err)
		}
		// Seed room_member_states and queued comment run so Resolve also exercises EnqueueCommentInputsForThreadsTx (river_job).
		if _, err := f.comments.Reply(ctx, document.ReplyInput{
			AccountID: f.accDave, ThreadID: f.activeThreadID,
			CurrentContext: f.roomCtx, DurableHead: f.durableHead,
			Segments: f.validAgentRefSegments,
		}); err != nil {
			t.Fatalf("seed room_member_states and queued run: %v", err)
		}
		// Remove Dave from roomA so direct collaborator grant is Dave's sole document access while room_member_states remains.
		if _, err := f.pool.Exec(ctx, `DELETE FROM room_members WHERE room_id=$1 AND actor_id=$2`, f.roomA, f.actorDave); err != nil {
			t.Fatalf("remove Dave from roomA: %v", err)
		}

		contextKey := commentDocumentContextKey(t, f.agentMgmtAlice, f.docID)
		seeded := f.takeLateWriteSnapshot(t, ctx, f.actorDave, contextKey)
		if seeded.readThroughRoomSeq < 1 || seeded.localRuns < 1 || seeded.riverJobs < 1 {
			t.Fatalf("unexpected seeded state before Resolve room_member_states wait: %+v", seeded)
		}

		runPausedAtLateWriteRowLock(
			t, ctx, f,
			"Resolve(room_member_states UPSERT wait + collaborator revocation)",
			f.actorDave, contextKey,
			func(lockCtx context.Context, tx pgx.Tx) error {
				var seq int64
				return tx.QueryRow(lockCtx,
					`SELECT read_through_room_seq FROM room_member_states WHERE room_id=$1 AND actor_id=$2 FOR UPDATE`,
					f.roomA, f.actorDave,
				).Scan(&seq)
			},
			[]string{"AdvanceRoomMemberReadState", "INSERT INTO room_member_states", "ON CONFLICT (room_id,actor_id) DO UPDATE"},
			func(callCtx context.Context) error {
				_, callErr := f.comments.Resolve(callCtx, document.ResolutionInput{
					AccountID: f.accDave, ThreadID: f.activeThreadID,
				})
				return callErr
			},
			func(mutCtx context.Context) error {
				_, err := f.pool.Exec(mutCtx, `UPDATE document_direct_collaborators SET status='revoked', revoked_at=now(), version=version+1 WHERE id=$1`, f.collabDaveID)
				return err
			},
			pgx.ErrNoRows,
		)

		var resolvedAt *time.Time
		if err := f.pool.QueryRow(ctx, `SELECT resolved_at FROM room_document_comment_threads WHERE id=$1`, f.activeThreadID).Scan(&resolvedAt); err != nil {
			t.Fatal(err)
		}
		if resolvedAt != nil {
			t.Fatalf("rolled-back Resolve persisted resolved_at=%v want nil", resolvedAt)
		}
		if failures := f.tracer.Failures(); failures != 0 {
			t.Fatalf("observed %d serialization or deadlock failures", failures)
		}
	})

	t.Run("agent_execution_context_lock_wait_enterprise_suspension", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
		defer cancel()
		f := newCommentAccessFixture(t, ctx)

		if _, err := f.pool.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id)
			VALUES($1,$2,$3,'member',$4)`, f.roomA, f.tenantA, f.actorDave, f.actorAlice); err != nil {
			t.Fatalf("add Dave to roomA: %v", err)
		}
		// Legitimately seed agent_execution_contexts and room_member_states via a prior room mention reply.
		if _, err := f.comments.Reply(ctx, document.ReplyInput{
			AccountID: f.accDave, ThreadID: f.activeThreadID,
			CurrentContext: f.roomCtx, DurableHead: f.durableHead,
			Segments: f.validAgentRefSegments,
		}); err != nil {
			t.Fatalf("seed agent_execution_contexts: %v", err)
		}

		contextKey := commentDocumentContextKey(t, f.agentMgmtAlice, f.docID)
		seeded := f.takeLateWriteSnapshot(t, ctx, f.actorDave, contextKey)
		if seeded.readThroughRoomSeq < 1 || seeded.execContextCount != 1 ||
			seeded.execContextStateRev < 2 || seeded.execContextNextInputSeq < 1 ||
			seeded.localRuns < 1 || seeded.localRunInputs < 1 || seeded.riverJobs < 1 {
			t.Fatalf("unexpected seeded state before agent_execution_contexts wait: %+v", seeded)
		}

		runPausedAtLateWriteRowLock(
			t, ctx, f,
			"Reply(agent_execution_contexts lock wait + enterprise suspension)",
			f.actorDave, contextKey,
			func(lockCtx context.Context, tx pgx.Tx) error {
				var key string
				return tx.QueryRow(lockCtx,
					`SELECT context_key FROM agent_execution_contexts WHERE context_key=$1 FOR NO KEY UPDATE`,
					contextKey,
				).Scan(&key)
			},
			[]string{"LockAgentExecutionContext", "FROM agent_execution_contexts", "FOR NO KEY UPDATE"},
			func(callCtx context.Context) error {
				_, callErr := f.comments.Reply(callCtx, document.ReplyInput{
					AccountID: f.accDave, ThreadID: f.activeThreadID,
					CurrentContext: f.roomCtx, DurableHead: f.durableHead,
					Segments: f.validAgentRefSegments,
				})
				return callErr
			},
			func(mutCtx context.Context) error {
				_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberDaveID)
				return err
			},
			pgx.ErrNoRows,
		)

		if failures := f.tracer.Failures(); failures != 0 {
			t.Fatalf("observed %d serialization or deadlock failures", failures)
		}
	})

	t.Run("agent_execution_context_lock_wait_collaborator_revocation", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
		defer cancel()
		f := newCommentAccessFixture(t, ctx)

		// Legitimately seed agent_execution_contexts via Alice's mention reply, and seed Dave's plain comment to Update.
		if _, err := f.comments.Reply(ctx, document.ReplyInput{
			AccountID: f.accAlice, ThreadID: f.activeThreadID,
			DurableHead: f.durableHead, Segments: f.validAgentRefSegments,
		}); err != nil {
			t.Fatalf("seed agent_execution_contexts via Alice: %v", err)
		}
		daveSeed, err := f.comments.Reply(ctx, document.ReplyInput{
			AccountID: f.accDave, ThreadID: f.activeThreadID,
			Segments: []document.Segment{{Type: "text", Content: "late-write update seed"}},
		})
		if err != nil {
			t.Fatalf("seed Dave update target: %v", err)
		}
		daveCommentID := daveSeed.Comment.ID

		contextKey := commentDocumentContextKey(t, f.agentMgmtAlice, f.docID)
		seeded := f.takeLateWriteSnapshot(t, ctx, f.actorDave, contextKey)
		if seeded.execContextCount != 1 || seeded.execContextStateRev < 2 ||
			seeded.execContextNextInputSeq < 1 || seeded.localRuns < 1 ||
			seeded.localRunInputs < 1 || seeded.riverJobs < 1 {
			t.Fatalf("unexpected seeded state before Update agent_execution_contexts wait: %+v", seeded)
		}

		runPausedAtLateWriteRowLock(
			t, ctx, f,
			"Update(agent_execution_contexts lock wait + collaborator revocation)",
			f.actorDave, contextKey,
			func(lockCtx context.Context, tx pgx.Tx) error {
				var key string
				return tx.QueryRow(lockCtx,
					`SELECT context_key FROM agent_execution_contexts WHERE context_key=$1 FOR NO KEY UPDATE`,
					contextKey,
				).Scan(&key)
			},
			[]string{"LockAgentExecutionContext", "FROM agent_execution_contexts", "FOR NO KEY UPDATE"},
			func(callCtx context.Context) error {
				_, callErr := f.comments.Update(callCtx, document.UpdateInput{
					AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1,
					DurableHead: f.durableHead, Segments: f.validAgentRefSegments,
				})
				return callErr
			},
			func(mutCtx context.Context) error {
				_, err := f.pool.Exec(mutCtx, `UPDATE document_direct_collaborators SET status='revoked', revoked_at=now(), version=version+1 WHERE id=$1`, f.collabDaveID)
				return err
			},
			pgx.ErrNoRows,
		)

		var bodyAfter string
		var versionAfter int64
		if err := f.pool.QueryRow(ctx, `SELECT body,version_number FROM room_document_comments WHERE id=$1`, daveCommentID).Scan(&bodyAfter, &versionAfter); err != nil {
			t.Fatal(err)
		}
		if bodyAfter != "late-write update seed" || versionAfter != 1 {
			t.Fatalf("rolled-back Update mutated comment=(%q, v%d) want unchanged v1", bodyAfter, versionAfter)
		}
		if failures := f.tracer.Failures(); failures != 0 {
			t.Fatalf("observed %d serialization or deadlock failures", failures)
		}
	})
}
