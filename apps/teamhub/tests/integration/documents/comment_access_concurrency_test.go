package documents_test

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

// waitForLockWaiter uses the dedicated observer connection with bounded
// per-query and overall deadlines, and exits immediately if earlyErrCh fires.
func (f *commentAccessFixture) waitForLockWaiter(
	ctx context.Context,
	blockerPID int,
	waitEvents []string,
	earlyErrCh <-chan error,
) (bool, error) {
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case earlyErr := <-earlyErrCh:
			return true, earlyErr
		case <-ctx.Done():
			return false, ctx.Err()
		default:
		}
		pollCtx, pollCancel := context.WithTimeout(ctx, 2*time.Second)
		var waiting bool
		err := f.observerConn.QueryRow(pollCtx, `SELECT EXISTS(
			SELECT 1 FROM pg_stat_activity
			WHERE datname = current_database()
			  AND pid <> pg_backend_pid()
			  AND wait_event_type = 'Lock'
			  AND wait_event = ANY($2::text[])
			  AND $1 = ANY(pg_blocking_pids(pid))
		)`, blockerPID, waitEvents).Scan(&waiting)
		pollCancel()
		if err != nil {
			return false, fmt.Errorf("poll lock waiter (pid=%d events=%v): %w", blockerPID, waitEvents, err)
		}
		if waiting {
			return false, nil
		}
		timer := time.NewTimer(15 * time.Millisecond)
		select {
		case earlyErr := <-earlyErrCh:
			timer.Stop()
			return true, earlyErr
		case <-ctx.Done():
			timer.Stop()
			return false, ctx.Err()
		case <-timer.C:
		}
	}
	return false, fmt.Errorf("timed out waiting for goroutine to block on lock held by pid %d (events=%v)", blockerPID, waitEvents)
}

func (f *commentAccessFixture) assertRowsUnlockedNowait(t *testing.T, ctx context.Context, threadID, commentID string) {
	t.Helper()
	checkCtx, checkCancel := context.WithTimeout(ctx, 3*time.Second)
	defer checkCancel()
	tx, err := f.pool.BeginTx(checkCtx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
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

func awaitCommentResult(t *testing.T, label string, errCh <-chan error) error {
	t.Helper()
	select {
	case callErr := <-errCh:
		return callErr
	case <-time.After(15 * time.Second):
		t.Fatalf("timed out waiting for %s goroutine to settle", label)
		return nil
	}
}

func TestCommentPreflightHoldsNoRowLocksAndRechecksLockAgentsWait(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	f := newCommentAccessFixture(t, ctx)

	daveReply, err := f.comments.Reply(ctx, document.ReplyInput{
		AccountID: f.accDave,
		ThreadID:  f.activeThreadID,
		Segments:  []document.Segment{{Type: "text", Content: "Dave initial comment"}},
	})
	if err != nil {
		t.Fatalf("Dave initial Reply: %v", err)
	}
	daveCommentID := daveReply.Comment.ID

	// 1. Reply blocked on LockAgents holds no thread row lock and rejects with
	// pgx.ErrNoRows once concurrent access revocation commits.
	beforeReply := f.takeSnapshot(t, ctx)
	revokerTx, err := f.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		t.Fatal(err)
	}
	defer revokerTx.Rollback(ctx)
	var blockerPID int
	if err := revokerTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&blockerPID); err != nil {
		t.Fatal(err)
	}
	if _, err := revokerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "agent-authority|"+f.actorAgentAlice); err != nil {
		t.Fatal(err)
	}
	if _, err := revokerTx.Exec(ctx, `UPDATE document_direct_collaborators SET status='revoked', revoked_at=now(), version=version+1 WHERE id=$1`, f.collabDaveID); err != nil {
		t.Fatal(err)
	}

	replyOpCtx, replyOpCancel := context.WithTimeout(ctx, 15*time.Second)
	defer replyOpCancel()
	replyErrCh := make(chan error, 1)
	go func() {
		_, callErr := f.comments.Reply(replyOpCtx, document.ReplyInput{
			AccountID:   f.accDave,
			ThreadID:    f.activeThreadID,
			Segments:    f.validAgentRefSegments,
			DurableHead: f.durableHead,
		})
		replyErrCh <- callErr
	}()
	if early, waitErr := f.waitForLockWaiter(ctx, blockerPID, []string{"advisory"}, replyErrCh); early || waitErr != nil {
		_ = revokerTx.Rollback(ctx)
		replyOpCancel()
		if !early {
			_ = awaitCommentResult(t, "Reply(wait abort)", replyErrCh)
		}
		t.Fatalf("Reply wait for advisory lock failed (early=%v): %v", early, waitErr)
	}
	f.assertRowsUnlockedNowait(t, ctx, f.activeThreadID, "")
	if err := revokerTx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if callErr := awaitCommentResult(t, "Reply(revoked)", replyErrCh); !errors.Is(callErr, pgx.ErrNoRows) {
		t.Fatalf("Reply after concurrent access revocation err=%v want pgx.ErrNoRows", callErr)
	}
	if afterReply := f.takeSnapshot(t, ctx); afterReply != beforeReply {
		t.Fatalf("revoked Reply mutated state: before=%+v after=%+v", beforeReply, afterReply)
	}

	// Re-grant Dave access for Update revocation check.
	if _, err := f.pool.Exec(ctx, `UPDATE document_direct_collaborators SET status='active', revoked_at=NULL, version=version+1 WHERE id=$1`, f.collabDaveID); err != nil {
		t.Fatal(err)
	}

	// 2. Update blocked on LockAgents holds no thread/comment row lock and
	// rejects with pgx.ErrNoRows once concurrent access revocation commits.
	beforeUpdate := f.takeSnapshot(t, ctx)
	revokerTx2, err := f.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		t.Fatal(err)
	}
	defer revokerTx2.Rollback(ctx)
	if err := revokerTx2.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&blockerPID); err != nil {
		t.Fatal(err)
	}
	if _, err := revokerTx2.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "agent-authority|"+f.actorAgentAlice); err != nil {
		t.Fatal(err)
	}
	if _, err := revokerTx2.Exec(ctx, `UPDATE document_direct_collaborators SET status='revoked', revoked_at=now(), version=version+1 WHERE id=$1`, f.collabDaveID); err != nil {
		t.Fatal(err)
	}

	updateOpCtx, updateOpCancel := context.WithTimeout(ctx, 15*time.Second)
	defer updateOpCancel()
	updateErrCh := make(chan error, 1)
	go func() {
		_, callErr := f.comments.Update(updateOpCtx, document.UpdateInput{
			AccountID:       f.accDave,
			CommentID:       daveCommentID,
			ExpectedVersion: 1,
			Segments:        f.validAgentRefSegments,
			DurableHead:     f.durableHead,
		})
		updateErrCh <- callErr
	}()
	if early, waitErr := f.waitForLockWaiter(ctx, blockerPID, []string{"advisory"}, updateErrCh); early || waitErr != nil {
		_ = revokerTx2.Rollback(ctx)
		updateOpCancel()
		if !early {
			_ = awaitCommentResult(t, "Update(wait abort)", updateErrCh)
		}
		t.Fatalf("Update wait for advisory lock failed (early=%v): %v", early, waitErr)
	}
	f.assertRowsUnlockedNowait(t, ctx, f.activeThreadID, daveCommentID)
	if err := revokerTx2.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if callErr := awaitCommentResult(t, "Update(revoked)", updateErrCh); !errors.Is(callErr, pgx.ErrNoRows) {
		t.Fatalf("Update after concurrent access revocation err=%v want pgx.ErrNoRows", callErr)
	}
	if afterUpdate := f.takeSnapshot(t, ctx); afterUpdate != beforeUpdate {
		t.Fatalf("revoked Update mutated state: before=%+v after=%+v", beforeUpdate, afterUpdate)
	}
	var bodyAfter string
	var versionAfter int64
	if err := f.pool.QueryRow(ctx, `SELECT body,version_number FROM room_document_comments WHERE id=$1`, daveCommentID).Scan(&bodyAfter, &versionAfter); err != nil {
		t.Fatal(err)
	}
	if bodyAfter != "Dave initial comment" || versionAfter != 1 {
		t.Fatalf("revoked Update modified comment=(%q, %d) want unchanged", bodyAfter, versionAfter)
	}

	// 3. Re-grant Dave access and prove concurrent Delete commits while Update
	// waits on LockAgents, then Update observes ErrCommentConflict.
	if _, err := f.pool.Exec(ctx, `UPDATE document_direct_collaborators SET status='active', revoked_at=NULL, version=version+1 WHERE id=$1`, f.collabDaveID); err != nil {
		t.Fatal(err)
	}
	blockerTx, err := f.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		t.Fatal(err)
	}
	defer blockerTx.Rollback(ctx)
	if err := blockerTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&blockerPID); err != nil {
		t.Fatal(err)
	}
	if _, err := blockerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "agent-authority|"+f.actorAgentAlice); err != nil {
		t.Fatal(err)
	}

	conflictOpCtx, conflictOpCancel := context.WithTimeout(ctx, 15*time.Second)
	defer conflictOpCancel()
	conflictErrCh := make(chan error, 1)
	go func() {
		_, callErr := f.comments.Update(conflictOpCtx, document.UpdateInput{
			AccountID:       f.accDave,
			CommentID:       daveCommentID,
			ExpectedVersion: 1,
			Segments:        f.validAgentRefSegments,
			DurableHead:     f.durableHead,
		})
		conflictErrCh <- callErr
	}()
	if early, waitErr := f.waitForLockWaiter(ctx, blockerPID, []string{"advisory"}, conflictErrCh); early || waitErr != nil {
		_ = blockerTx.Rollback(ctx)
		conflictOpCancel()
		if !early {
			_ = awaitCommentResult(t, "Update(conflict wait abort)", conflictErrCh)
		}
		t.Fatalf("Update conflict wait failed (early=%v): %v", early, waitErr)
	}

	deleteOpCtx, deleteOpCancel := context.WithTimeout(ctx, 5*time.Second)
	defer deleteOpCancel()
	deleted, err := f.comments.Delete(deleteOpCtx, document.DeleteInput{
		AccountID:       f.accDave,
		CommentID:       daveCommentID,
		ExpectedVersion: 1,
	})
	if err != nil || deleted.Comment.VersionNumber != 2 || deleted.Comment.DeletedAt == nil {
		_ = blockerTx.Rollback(ctx)
		conflictOpCancel()
		_ = awaitCommentResult(t, "Update(after delete failure)", conflictErrCh)
		t.Fatalf("concurrent Delete while Update waited on LockAgents = (%+v, %v), want deleted v2", deleted, err)
	}
	if err := blockerTx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if callErr := awaitCommentResult(t, "Update(after concurrent delete)", conflictErrCh); !errors.Is(callErr, document.ErrCommentConflict) {
		t.Fatalf("Update after concurrent Delete err=%v want ErrCommentConflict", callErr)
	}
	var mentionInputs int
	if err := f.pool.QueryRow(ctx, `SELECT count(*) FROM agent_runtime_inputs WHERE source_message_id=$1`, daveCommentID).Scan(&mentionInputs); err != nil {
		t.Fatal(err)
	}
	if mentionInputs != 0 {
		t.Fatalf("conflicted Update enqueued %d agent_runtime_inputs, want 0", mentionInputs)
	}
	if failures := f.tracer.Failures(); failures != 0 {
		t.Fatalf("observed %d serialization or deadlock failures", failures)
	}
}

func TestCommentRowLockWaitRechecksCommittedMembershipChanges(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	f := newCommentAccessFixture(t, ctx)

	daveSeed, err := f.comments.Reply(ctx, document.ReplyInput{
		AccountID: f.accDave,
		ThreadID:  f.activeThreadID,
		Segments:  []document.Segment{{Type: "text", Content: "Dave row-lock seed"}},
	})
	if err != nil {
		t.Fatalf("seed Dave comment: %v", err)
	}
	daveCommentID := daveSeed.Comment.ID

	// runUnderThreadRowLock holds an UPDATE lock on activeThreadID while the
	// caller blocks on FOR UPDATE OF thread, commits mutateDuringWait on an
	// independent connection, then commits the holder so EPQ resumes and our
	// post-lock re-read observes the committed revocation/suspension.
	runUnderThreadRowLock := func(
		t *testing.T,
		label string,
		call func(context.Context) error,
		mutateDuringWait func(context.Context) error,
		wantErr error,
	) {
		t.Helper()
		before := f.takeSnapshot(t, ctx)
		holderTx, err := f.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatalf("%s begin holder tx: %v", label, err)
		}
		defer holderTx.Rollback(ctx)

		var holderPID int
		if err := holderTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPID); err != nil {
			t.Fatalf("%s holder pid: %v", label, err)
		}
		if _, err := holderTx.Exec(ctx, `UPDATE room_document_comment_threads SET updated_at=now() WHERE id=$1`, f.activeThreadID); err != nil {
			t.Fatalf("%s lock thread row: %v", label, err)
		}

		opCtx, opCancel := context.WithTimeout(ctx, 15*time.Second)
		defer opCancel()
		errCh := make(chan error, 1)
		go func() {
			errCh <- call(opCtx)
		}()

		if early, waitErr := f.waitForLockWaiter(ctx, holderPID, []string{"transactionid", "tuple"}, errCh); early || waitErr != nil {
			_ = holderTx.Rollback(ctx)
			opCancel()
			if !early {
				_ = awaitCommentResult(t, label+"(abort)", errCh)
			}
			t.Fatalf("%s failed waiting on thread row lock (early=%v): %v", label, early, waitErr)
		}

		mutCtx, mutCancel := context.WithTimeout(ctx, 5*time.Second)
		mutErr := mutateDuringWait(mutCtx)
		mutCancel()
		if mutErr != nil {
			_ = holderTx.Rollback(ctx)
			opCancel()
			_ = awaitCommentResult(t, label+"(mutate abort)", errCh)
			t.Fatalf("%s mutate during row-lock wait: %v", label, mutErr)
		}

		if err := holderTx.Commit(ctx); err != nil {
			opCancel()
			_ = awaitCommentResult(t, label+"(commit abort)", errCh)
			t.Fatalf("%s commit holder tx: %v", label, err)
		}

		if gotErr := awaitCommentResult(t, label, errCh); !errors.Is(gotErr, wantErr) {
			t.Fatalf("%s err=%v want %v", label, gotErr, wantErr)
		}
		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("%s mutated state after revocation: before=%+v after=%+v", label, before, after)
		}
	}

	// 1. Human plain Reply blocked on FOR UPDATE OF thread while collaborator
	// membership is revoked -> pgx.ErrNoRows, zero writes.
	runUnderThreadRowLock(t, "Reply(row-lock revocation)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Reply(callCtx, document.ReplyInput{
				AccountID: f.accDave,
				ThreadID:  f.activeThreadID,
				Segments:  []document.Segment{{Type: "text", Content: "stale reply after revoke"}},
			})
			return callErr
		},
		func(mutCtx context.Context) error {
			_, err := f.pool.Exec(mutCtx, `UPDATE document_direct_collaborators SET status='revoked', revoked_at=now(), version=version+1 WHERE id=$1`, f.collabDaveID)
			return err
		},
		pgx.ErrNoRows,
	)

	// Re-grant Dave access for Update row-lock revocation.
	if _, err := f.pool.Exec(ctx, `UPDATE document_direct_collaborators SET status='active', revoked_at=NULL, version=version+1 WHERE id=$1`, f.collabDaveID); err != nil {
		t.Fatal(err)
	}

	// 2. Human plain Update blocked on FOR UPDATE OF thread, comment while
	// collaborator membership is revoked -> pgx.ErrNoRows, body/version unchanged.
	runUnderThreadRowLock(t, "Update(row-lock revocation)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Update(callCtx, document.UpdateInput{
				AccountID:       f.accDave,
				CommentID:       daveCommentID,
				ExpectedVersion: 1,
				Segments:        []document.Segment{{Type: "text", Content: "stale edit after revoke"}},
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
	if bodyAfter != "Dave row-lock seed" || versionAfter != 1 {
		t.Fatalf("revoked Update modified comment=(%q, %d) want unchanged", bodyAfter, versionAfter)
	}

	// Re-grant Dave access for Delete row-lock revocation.
	if _, err := f.pool.Exec(ctx, `UPDATE document_direct_collaborators SET status='active', revoked_at=NULL, version=version+1 WHERE id=$1`, f.collabDaveID); err != nil {
		t.Fatal(err)
	}

	// 3. Human Delete blocked on FOR UPDATE OF thread, comment while
	// collaborator membership is revoked -> pgx.ErrNoRows, comment stays undeleted.
	runUnderThreadRowLock(t, "Delete(row-lock revocation)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Delete(callCtx, document.DeleteInput{
				AccountID:       f.accDave,
				CommentID:       daveCommentID,
				ExpectedVersion: 1,
			})
			return callErr
		},
		func(mutCtx context.Context) error {
			_, err := f.pool.Exec(mutCtx, `UPDATE document_direct_collaborators SET status='revoked', revoked_at=now(), version=version+1 WHERE id=$1`, f.collabDaveID)
			return err
		},
		pgx.ErrNoRows,
	)
	var deletedAt *time.Time
	if err := f.pool.QueryRow(ctx, `SELECT deleted_at,version_number FROM room_document_comments WHERE id=$1`, daveCommentID).Scan(&deletedAt, &versionAfter); err != nil {
		t.Fatal(err)
	}
	if deletedAt != nil || versionAfter != 1 {
		t.Fatalf("revoked Delete modified comment=(deleted_at=%v, version=%d) want undeleted v1", deletedAt, versionAfter)
	}

	// 4. Agent ReplyForAgent blocked on FOR UPDATE OF thread while room-only
	// membership is deleted -> pgx.ErrNoRows, zero writes or replays.
	roomOnlyCtx := func(base context.Context) context.Context {
		return agentcredential.WithPrincipal(base, agentcredential.Principal{
			CredentialID: f.credRoomOnlyID, TenantID: f.tenantA,
			AgentActorID: f.actorAgentRoomOnly, AgentID: f.agentMgmtRoomOnly,
		})
	}
	runUnderThreadRowLock(t, "ReplyForAgent(row-lock room removal)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.ReplyForAgent(roomOnlyCtx(callCtx), document.AgentReplyInput{
				AgentManagementID: f.agentMgmtRoomOnly,
				ThreadID:          f.activeThreadID,
				IdempotencyKey:    "row-lock-agent-room-removed-" + f.suffix,
				Segments:          []document.Segment{{Type: "text", Content: "stale agent reply"}},
			})
			return callErr
		},
		func(mutCtx context.Context) error {
			_, err := f.pool.Exec(mutCtx, `DELETE FROM room_members WHERE room_id=$1 AND actor_id=$2`, f.roomA, f.actorAgentRoomOnly)
			return err
		},
		pgx.ErrNoRows,
	)

	// Re-add agentRoomOnly to roomA for enterprise suspension row-lock check.
	if _, err := f.pool.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES($1,$2,$3,'member',$4)`,
		f.roomA, f.tenantA, f.actorAgentRoomOnly, f.actorAlice); err != nil {
		t.Fatal(err)
	}

	// 5. Agent ReplyForAgent with valid non-expired credential blocked on FOR
	// UPDATE OF thread while creator's enterprise membership becomes suspended
	// -> ErrCommentForbidden (403), zero writes or replays.
	runUnderThreadRowLock(t, "ReplyForAgent(row-lock enterprise suspension)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.ReplyForAgent(roomOnlyCtx(callCtx), document.AgentReplyInput{
				AgentManagementID: f.agentMgmtRoomOnly,
				ThreadID:          f.activeThreadID,
				IdempotencyKey:    "row-lock-agent-enterprise-suspended-" + f.suffix,
				Segments:          []document.Segment{{Type: "text", Content: "stale reply after suspension"}},
			})
			return callErr
		},
		func(mutCtx context.Context) error {
			_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberCharlieID)
			return err
		},
		document.ErrCommentForbidden,
	)

	// Restore Charlie active membership and test direct (non-principal) Agent ReplyForAgent suspension during wait.
	if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status='active' WHERE id=$1`, f.memberCharlieID); err != nil {
		t.Fatal(err)
	}
	runUnderThreadRowLock(t, "ReplyForAgent(direct row-lock enterprise suspension)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.ReplyForAgent(callCtx, document.AgentReplyInput{
				AgentManagementID: f.agentMgmtRoomOnly,
				ThreadID:          f.activeThreadID,
				IdempotencyKey:    "row-lock-agent-direct-suspended-" + f.suffix,
				Segments:          []document.Segment{{Type: "text", Content: "stale direct reply after suspension"}},
			})
			return callErr
		},
		func(mutCtx context.Context) error {
			_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberCharlieID)
			return err
		},
		document.ErrCommentForbidden,
	)

	// Re-grant Dave collaborator access to test human enterprise suspension during row-lock waits.
	if _, err := f.pool.Exec(ctx, `UPDATE document_direct_collaborators SET status='active', revoked_at=NULL, version=version+1 WHERE id=$1`, f.collabDaveID); err != nil {
		t.Fatal(err)
	}

	// 6. Human Reply blocked on FOR UPDATE OF thread while enterprise membership
	// transitions active -> suspended -> pgx.ErrNoRows, zero writes.
	runUnderThreadRowLock(t, "Reply(row-lock human enterprise suspension)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Reply(callCtx, document.ReplyInput{
				AccountID: f.accDave, ThreadID: f.activeThreadID,
				Segments: []document.Segment{{Type: "text", Content: "stale human reply after suspension"}},
			})
			return callErr
		},
		func(mutCtx context.Context) error {
			_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberDaveID)
			return err
		},
		pgx.ErrNoRows,
	)

	if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status='active' WHERE id=$1`, f.memberDaveID); err != nil {
		t.Fatal(err)
	}

	// 7. Human Update blocked on FOR UPDATE OF thread, comment while enterprise
	// membership transitions active -> suspended -> pgx.ErrNoRows, body unchanged.
	runUnderThreadRowLock(t, "Update(row-lock human enterprise suspension)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Update(callCtx, document.UpdateInput{
				AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1,
				Segments: []document.Segment{{Type: "text", Content: "stale human edit after suspension"}},
			})
			return callErr
		},
		func(mutCtx context.Context) error {
			_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberDaveID)
			return err
		},
		pgx.ErrNoRows,
	)
	if err := f.pool.QueryRow(ctx, `SELECT body,version_number FROM room_document_comments WHERE id=$1`, daveCommentID).Scan(&bodyAfter, &versionAfter); err != nil {
		t.Fatal(err)
	}
	if bodyAfter != "Dave row-lock seed" || versionAfter != 1 {
		t.Fatalf("suspended Update modified comment=(%q, %d) want unchanged", bodyAfter, versionAfter)
	}

	if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status='active' WHERE id=$1`, f.memberDaveID); err != nil {
		t.Fatal(err)
	}

	// 8. Human Delete blocked on FOR UPDATE OF thread, comment while enterprise
	// membership transitions active -> suspended -> pgx.ErrNoRows, undeleted v1.
	runUnderThreadRowLock(t, "Delete(row-lock human enterprise suspension)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Delete(callCtx, document.DeleteInput{
				AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1,
			})
			return callErr
		},
		func(mutCtx context.Context) error {
			_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberDaveID)
			return err
		},
		pgx.ErrNoRows,
	)
	if err := f.pool.QueryRow(ctx, `SELECT deleted_at,version_number FROM room_document_comments WHERE id=$1`, daveCommentID).Scan(&deletedAt, &versionAfter); err != nil {
		t.Fatal(err)
	}
	if deletedAt != nil || versionAfter != 1 {
		t.Fatalf("suspended Delete modified comment=(deleted_at=%v, version=%d) want undeleted v1", deletedAt, versionAfter)
	}

	if failures := f.tracer.Failures(); failures != 0 {
		t.Fatalf("observed %d serialization or deadlock failures", failures)
	}
}

func TestCommentCreateThreadPreflightAndPostLockConsistency(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	f := newCommentAccessFixture(t, ctx)

	selAnchor := &document.AnchorInput{QuotedText: "conc quote", BlockID: "blk_ct_conc"}

	// 1. CreateThread blocked on LockAgents holds no row lock on documents and
	// rejects with pgx.ErrNoRows when enterprise membership is suspended during wait.
	beforeAdvisory := f.takeSnapshot(t, ctx)
	blockerTx, err := f.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		t.Fatal(err)
	}
	defer blockerTx.Rollback(ctx)
	var blockerPID int
	if err := blockerTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&blockerPID); err != nil {
		t.Fatal(err)
	}
	if _, err := blockerTx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "agent-authority|"+f.actorAgentAlice); err != nil {
		t.Fatal(err)
	}
	if _, err := blockerTx.Exec(ctx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberDaveID); err != nil {
		t.Fatal(err)
	}
	ctOpCtx, ctOpCancel := context.WithTimeout(ctx, 15*time.Second)
	defer ctOpCancel()
	ctErrCh := make(chan error, 1)
	go func() {
		_, callErr := f.comments.CreateThread(ctOpCtx, document.CreateThreadInput{
			AccountID: f.accDave, DocumentID: f.docID, Anchor: selAnchor,
			Segments: f.validAgentRefSegments, DurableHead: f.durableHead,
		})
		ctErrCh <- callErr
	}()
	if early, waitErr := f.waitForLockWaiter(ctx, blockerPID, []string{"advisory"}, ctErrCh); early || waitErr != nil {
		_ = blockerTx.Rollback(ctx)
		ctOpCancel()
		if !early {
			_ = awaitCommentResult(t, "CreateThread(advisory abort)", ctErrCh)
		}
		t.Fatalf("CreateThread advisory wait failed (early=%v): %v", early, waitErr)
	}
	// Document row must remain unlocked while CreateThread waits on LockAgents.
	checkCtx, checkCancel := context.WithTimeout(ctx, 3*time.Second)
	checkTx, err := f.pool.BeginTx(checkCtx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		checkCancel()
		t.Fatal(err)
	}
	var unlockedDoc string
	if err := checkTx.QueryRow(checkCtx, `SELECT id FROM documents WHERE id=$1 FOR UPDATE NOWAIT`, f.docID).Scan(&unlockedDoc); err != nil {
		_ = checkTx.Rollback(checkCtx)
		checkCancel()
		t.Fatalf("document row %s was locked while CreateThread waited on LockAgents: %v", f.docID, err)
	}
	_ = checkTx.Rollback(checkCtx)
	checkCancel()
	if err := blockerTx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if callErr := awaitCommentResult(t, "CreateThread(suspended during LockAgents)", ctErrCh); !errors.Is(callErr, pgx.ErrNoRows) {
		t.Fatalf("CreateThread after concurrent suspension err=%v want pgx.ErrNoRows", callErr)
	}
	if after := f.takeSnapshot(t, ctx); after != beforeAdvisory {
		t.Fatalf("suspended CreateThread mutated state: before=%+v after=%+v", beforeAdvisory, after)
	}

	if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status='active' WHERE id=$1`, f.memberDaveID); err != nil {
		t.Fatal(err)
	}

	// Helper to hold FOR UPDATE on documents or document_versions while CreateThread waits on FOR SHARE.
	runUnderLock := func(
		t *testing.T,
		label string,
		lockSQL string,
		lockArg string,
		input document.CreateThreadInput,
		mutateDuringWait func(context.Context, pgx.Tx) error,
		wantErr error,
	) {
		t.Helper()
		before := f.takeSnapshot(t, ctx)
		holderTx, err := f.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			t.Fatalf("%s begin holder: %v", label, err)
		}
		defer holderTx.Rollback(ctx)
		var holderPID int
		if err := holderTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPID); err != nil {
			t.Fatalf("%s holder pid: %v", label, err)
		}
		if _, err := holderTx.Exec(ctx, lockSQL, lockArg); err != nil {
			t.Fatalf("%s acquire holder lock: %v", label, err)
		}
		opCtx, opCancel := context.WithTimeout(ctx, 15*time.Second)
		defer opCancel()
		errCh := make(chan error, 1)
		go func() {
			_, callErr := f.comments.CreateThread(opCtx, input)
			errCh <- callErr
		}()
		if early, waitErr := f.waitForLockWaiter(ctx, holderPID, []string{"transactionid", "tuple"}, errCh); early || waitErr != nil {
			_ = holderTx.Rollback(ctx)
			opCancel()
			if !early {
				_ = awaitCommentResult(t, label+"(abort)", errCh)
			}
			t.Fatalf("%s wait on row lock failed (early=%v): %v", label, early, waitErr)
		}
		mutCtx, mutCancel := context.WithTimeout(ctx, 5*time.Second)
		mutErr := mutateDuringWait(mutCtx, holderTx)
		mutCancel()
		if mutErr != nil {
			_ = holderTx.Rollback(ctx)
			opCancel()
			_ = awaitCommentResult(t, label+"(mutate abort)", errCh)
			t.Fatalf("%s mutate during wait: %v", label, mutErr)
		}
		if err := holderTx.Commit(ctx); err != nil {
			opCancel()
			_ = awaitCommentResult(t, label+"(commit abort)", errCh)
			t.Fatalf("%s commit holder: %v", label, err)
		}
		if gotErr := awaitCommentResult(t, label, errCh); !errors.Is(gotErr, wantErr) {
			t.Fatalf("%s err=%v want %v", label, gotErr, wantErr)
		}
		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("%s mutated state: before=%+v after=%+v", label, before, after)
		}
	}

	// 2. Version-anchored CreateThread blocked on FOR SHARE OF version, document
	// rejects with pgx.ErrNoRows when enterprise membership is suspended during wait.
	runUnderLock(t, "CreateThread(version row-lock enterprise suspension)",
		`SELECT id FROM documents WHERE id=$1 FOR UPDATE`, f.docID,
		document.CreateThreadInput{
			AccountID: f.accDave, DocumentID: f.docID, DocumentVersionID: f.docVersionID,
			Segments: []document.Segment{{Type: "text", Content: "stale version thread"}},
		},
		func(mutCtx context.Context, _ pgx.Tx) error {
			_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberDaveID)
			return err
		},
		pgx.ErrNoRows,
	)

	if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status='active' WHERE id=$1`, f.memberDaveID); err != nil {
		t.Fatal(err)
	}

	// 3. Selection-anchored CreateThread with DurableHead blocked on FOR SHARE
	// OF document rejects with ErrCommentConflict when document_bodies advances
	// to a newer version during wait, leaving zero persisted rows.
	runUnderLock(t, "CreateThread(document body version advanced during row-lock wait)",
		`SELECT id FROM documents WHERE id=$1 FOR UPDATE`, f.docID,
		document.CreateThreadInput{
			AccountID: f.accDave, DocumentID: f.docID, Anchor: selAnchor,
			Segments: f.validAgentRefSegments, DurableHead: f.durableHead,
		},
		func(mutCtx context.Context, holderTx pgx.Tx) error {
			_, err := holderTx.Exec(mutCtx, `UPDATE document_bodies SET seq=2, state=$2 WHERE document_id=$1`,
				f.docID, []byte("advanced-body-2987"))
			return err
		},
		document.ErrCommentConflict,
	)

	// 4. Version-anchored CreateThread blocked on FOR SHARE OF version, document
	// rejects with pgx.ErrNoRows when collaborator access is revoked during wait.
	runUnderLock(t, "CreateThread(version row-lock collaborator revocation)",
		`SELECT id FROM documents WHERE id=$1 FOR UPDATE`, f.docID,
		document.CreateThreadInput{
			AccountID: f.accDave, DocumentID: f.docID, DocumentVersionID: f.docVersionID,
			Segments: []document.Segment{{Type: "text", Content: "revoked version thread"}},
		},
		func(mutCtx context.Context, _ pgx.Tx) error {
			_, err := f.pool.Exec(mutCtx, `UPDATE document_direct_collaborators SET status='revoked', revoked_at=now(), version=version+1 WHERE id=$1`, f.collabDaveID)
			return err
		},
		pgx.ErrNoRows,
	)

	if _, err := f.pool.Exec(ctx, `UPDATE document_direct_collaborators SET status='active', revoked_at=NULL, version=version+1 WHERE id=$1`, f.collabDaveID); err != nil {
		t.Fatal(err)
	}

	// 5. Version-anchored CreateThread blocked on FOR SHARE OF version, document
	// rejects with pgx.ErrNoRows when the document is trashed during wait.
	runUnderLock(t, "CreateThread(document trashed during version row-lock wait)",
		`SELECT id FROM documents WHERE id=$1 FOR UPDATE`, f.docID,
		document.CreateThreadInput{
			AccountID: f.accDave, DocumentID: f.docID, DocumentVersionID: f.docVersionID,
			Segments: []document.Segment{{Type: "text", Content: "trashed doc version thread"}},
		},
		func(mutCtx context.Context, holderTx pgx.Tx) error {
			_, err := holderTx.Exec(mutCtx, `UPDATE documents SET status='trashed', trashed_at=now() WHERE id=$1`, f.docID)
			return err
		},
		pgx.ErrNoRows,
	)

	if failures := f.tracer.Failures(); failures != 0 {
		t.Fatalf("observed %d serialization or deadlock failures", failures)
	}
}

func TestCommentConcurrentUpdateReplyCreateThreadNoDeadlock(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	f := newCommentAccessFixture(t, ctx)

	concCtx, concCancel := context.WithTimeout(ctx, 15*time.Second)
	defer concCancel()
	baseReply, err := f.comments.Reply(concCtx, document.ReplyInput{
		AccountID: f.accAlice,
		ThreadID:  f.activeThreadID,
		Segments:  []document.Segment{{Type: "text", Content: "Concurrent base comment"}},
	})
	if err != nil {
		t.Fatalf("seed concurrent base comment: %v", err)
	}
	var wg sync.WaitGroup
	errCh := make(chan error, 3)
	wg.Add(3)
	go func() {
		defer wg.Done()
		_, callErr := f.comments.Update(concCtx, document.UpdateInput{
			AccountID:       f.accAlice,
			CommentID:       baseReply.Comment.ID,
			ExpectedVersion: 1,
			Segments:        f.validAgentRefSegments,
			DurableHead:     f.durableHead,
			CurrentContext:  f.roomCtx,
		})
		errCh <- callErr
	}()
	go func() {
		defer wg.Done()
		_, callErr := f.comments.Reply(concCtx, document.ReplyInput{
			AccountID:      f.accAlice,
			ThreadID:       f.activeThreadID,
			Segments:       f.validAgentRefSegments,
			DurableHead:    f.durableHead,
			CurrentContext: f.roomCtx,
		})
		errCh <- callErr
	}()
	go func() {
		defer wg.Done()
		_, callErr := f.comments.CreateThread(concCtx, document.CreateThreadInput{
			AccountID:      f.accAlice,
			DocumentID:     f.docID,
			Anchor:         &document.AnchorInput{QuotedText: "concurrent quote", BlockID: "blk_concurrent"},
			Segments:       f.validAgentRefSegments,
			DurableHead:    f.durableHead,
			CurrentContext: f.roomCtx,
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
	if failures := f.tracer.Failures(); failures != 0 {
		t.Fatalf("concurrent Update/Reply/CreateThread triggered %d serialization or deadlock failures", failures)
	}
}
