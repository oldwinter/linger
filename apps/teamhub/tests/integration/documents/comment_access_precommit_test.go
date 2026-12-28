package documents_test

import (
	"context"
	"errors"
	"net/http"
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
