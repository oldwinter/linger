package documents_test

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

func TestCommentResolutionAuthorizationAndRowLockConsistency(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	f := newCommentAccessFixture(t, ctx)

	t.Run("Resolve and Reopen reject unauthorized, missing, orphaned, and suspended callers with pgx.ErrNoRows", func(t *testing.T) {
		before := f.takeSnapshot(t, ctx)
		cases := []struct {
			name      string
			accountID string
			threadID  string
		}{
			{"cross-tenant", f.accBob, f.activeThreadID},
			{"same-tenant no-access", f.accCharlie, f.activeThreadID},
			{"missing thread", f.accAlice, "document_thread_missing_" + f.suffix},
			{"orphaned thread by author", f.accAlice, f.orphanedThreadID},
			{"suspended enterprise human", f.accSuspended, f.activeThreadID},
		}
		for _, tc := range cases {
			if _, err := f.comments.Resolve(ctx, document.ResolutionInput{AccountID: tc.accountID, ThreadID: tc.threadID}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("Resolve(%s) err=%v want pgx.ErrNoRows", tc.name, err)
			}
			if _, err := f.comments.Reopen(ctx, document.ResolutionInput{AccountID: tc.accountID, ThreadID: tc.threadID}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("Reopen(%s) err=%v want pgx.ErrNoRows", tc.name, err)
			}
		}
		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("rejected Resolve/Reopen calls mutated state: before=%+v after=%+v", before, after)
		}
	})

	t.Run("active enterprise human Resolve and Reopen preserve idempotent contract", func(t *testing.T) {
		first, err := f.comments.Resolve(ctx, document.ResolutionInput{AccountID: f.accDave, ThreadID: f.activeThreadID})
		if err != nil || first.Status != http.StatusOK || !first.Thread.Resolved {
			t.Fatalf("Resolve(first) = (%+v, %v), want 200 resolved", first, err)
		}
		afterFirst := f.takeSnapshot(t, ctx)
		second, err := f.comments.Resolve(ctx, document.ResolutionInput{AccountID: f.accDave, ThreadID: f.activeThreadID})
		if err != nil || second.Status != http.StatusOK || !second.Thread.Resolved {
			t.Fatalf("Resolve(idempotent) = (%+v, %v), want 200 resolved", second, err)
		}
		if f.takeSnapshot(t, ctx) != afterFirst {
			t.Fatal("idempotent Resolve wrote extra events")
		}

		reopened, err := f.comments.Reopen(ctx, document.ResolutionInput{AccountID: f.accDave, ThreadID: f.activeThreadID})
		if err != nil || reopened.Status != http.StatusOK || reopened.Thread.Resolved {
			t.Fatalf("Reopen(first) = (%+v, %v), want 200 open", reopened, err)
		}
		afterReopen := f.takeSnapshot(t, ctx)
		reopenedAgain, err := f.comments.Reopen(ctx, document.ResolutionInput{AccountID: f.accDave, ThreadID: f.activeThreadID})
		if err != nil || reopenedAgain.Status != http.StatusOK || reopenedAgain.Thread.Resolved {
			t.Fatalf("Reopen(idempotent) = (%+v, %v), want 200 open", reopenedAgain, err)
		}
		if f.takeSnapshot(t, ctx) != afterReopen {
			t.Fatal("idempotent Reopen wrote extra events")
		}
	})

	t.Run("Resolve and Reopen re-verify access and enterprise membership after thread row-lock wait", func(t *testing.T) {
		runUnderThreadLock := func(label string, call func(context.Context) error, mutate func(context.Context) error) {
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
			if _, err := holderTx.Exec(ctx, `UPDATE room_document_comment_threads SET updated_at=now() WHERE id=$1`, f.activeThreadID); err != nil {
				t.Fatalf("%s lock thread: %v", label, err)
			}
			opCtx, opCancel := context.WithTimeout(ctx, 15*time.Second)
			defer opCancel()
			errCh := make(chan error, 1)
			go func() { errCh <- call(opCtx) }()

			if early, waitErr := f.waitForLockWaiter(ctx, holderPID, []string{"transactionid", "tuple"}, errCh); early || waitErr != nil {
				_ = holderTx.Rollback(ctx)
				opCancel()
				if !early {
					_ = awaitCommentResult(t, label+"(abort)", errCh)
				}
				t.Fatalf("%s failed waiting on thread row lock (early=%v): %v", label, early, waitErr)
			}
			mutCtx, mutCancel := context.WithTimeout(ctx, 5*time.Second)
			mutErr := mutate(mutCtx)
			mutCancel()
			if mutErr != nil {
				_ = holderTx.Rollback(ctx)
				opCancel()
				_ = awaitCommentResult(t, label+"(mut abort)", errCh)
				t.Fatalf("%s mutate during wait: %v", label, mutErr)
			}
			if err := holderTx.Commit(ctx); err != nil {
				opCancel()
				_ = awaitCommentResult(t, label+"(commit abort)", errCh)
				t.Fatalf("%s commit holder: %v", label, err)
			}
			if gotErr := awaitCommentResult(t, label, errCh); !errors.Is(gotErr, pgx.ErrNoRows) {
				t.Fatalf("%s err=%v want pgx.ErrNoRows", label, gotErr)
			}
			if after := f.takeSnapshot(t, ctx); after != before {
				t.Fatalf("%s mutated state: before=%+v after=%+v", label, before, after)
			}
		}

		// 1. Collaborator revocation while Resolve waits on thread row lock.
		runUnderThreadLock("Resolve(thread row-lock collaborator revocation)",
			func(callCtx context.Context) error {
				_, callErr := f.comments.Resolve(callCtx, document.ResolutionInput{AccountID: f.accDave, ThreadID: f.activeThreadID})
				return callErr
			},
			func(mutCtx context.Context) error {
				_, err := f.pool.Exec(mutCtx, `UPDATE document_direct_collaborators SET status='revoked', revoked_at=now(), version=version+1 WHERE id=$1`, f.collabDaveID)
				return err
			},
		)
		var resolvedAt *time.Time
		if err := f.pool.QueryRow(ctx, `SELECT resolved_at FROM room_document_comment_threads WHERE id=$1`, f.activeThreadID).Scan(&resolvedAt); err != nil {
			t.Fatal(err)
		}
		if resolvedAt != nil {
			t.Fatalf("revoked Resolve persisted resolved_at=%v want nil", resolvedAt)
		}

		// Restore Dave access, resolve via Alice, then suspend Dave during Reopen row-lock wait.
		if _, err := f.pool.Exec(ctx, `UPDATE document_direct_collaborators SET status='active', revoked_at=NULL, version=version+1 WHERE id=$1`, f.collabDaveID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.comments.Resolve(ctx, document.ResolutionInput{AccountID: f.accAlice, ThreadID: f.activeThreadID}); err != nil {
			t.Fatalf("seed resolved thread: %v", err)
		}
		runUnderThreadLock("Reopen(thread row-lock enterprise suspension)",
			func(callCtx context.Context) error {
				_, callErr := f.comments.Reopen(callCtx, document.ResolutionInput{AccountID: f.accDave, ThreadID: f.activeThreadID})
				return callErr
			},
			func(mutCtx context.Context) error {
				_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberDaveID)
				return err
			},
		)
		if err := f.pool.QueryRow(ctx, `SELECT resolved_at FROM room_document_comment_threads WHERE id=$1`, f.activeThreadID).Scan(&resolvedAt); err != nil {
			t.Fatal(err)
		}
		if resolvedAt == nil {
			t.Fatal("suspended Reopen cleared resolved_at; want thread to remain resolved")
		}
	})

	if failures := f.tracer.Failures(); failures != 0 {
		t.Fatalf("observed %d serialization or deadlock failures", failures)
	}
}

func TestCommentRoomRowLockWaitRechecksBeforeAnyWrite(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	f := newCommentAccessFixture(t, ctx)

	// Make Dave a member of roomA so room-scoped operations pass initial checks,
	// and tag activeThreadID with legacy room_id=roomA so Delete/Resolve lock roomA.
	if _, err := f.pool.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id)
		VALUES($1,$2,$3,'member',$4)`, f.roomA, f.tenantA, f.actorDave, f.actorAlice); err != nil {
		t.Fatalf("add Dave to roomA: %v", err)
	}
	if _, err := f.pool.Exec(ctx, `UPDATE room_document_comment_threads SET room_id=$1 WHERE id=$2`, f.roomA, f.activeThreadID); err != nil {
		t.Fatalf("set legacy room_id on thread: %v", err)
	}
	daveSeed, err := f.comments.Reply(ctx, document.ReplyInput{
		AccountID: f.accDave, ThreadID: f.activeThreadID, CurrentContext: f.roomCtx,
		Segments: []document.Segment{{Type: "text", Content: "Dave room-lock seed"}},
	})
	if err != nil {
		t.Fatalf("seed Dave room-locked comment: %v", err)
	}
	daveCommentID := daveSeed.Comment.ID

	runUnderRoomLock := func(
		label string,
		call func(context.Context) error,
		mutateDuringWait func(context.Context) error,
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
		if _, err := holderTx.Exec(ctx, `SELECT id FROM rooms WHERE id=$1 FOR NO KEY UPDATE`, f.roomA); err != nil {
			t.Fatalf("%s lock roomA: %v", label, err)
		}
		opCtx, opCancel := context.WithTimeout(ctx, 15*time.Second)
		defer opCancel()
		errCh := make(chan error, 1)
		go func() { errCh <- call(opCtx) }()

		if early, waitErr := f.waitForLockWaiter(ctx, holderPID, []string{"transactionid", "tuple"}, errCh); early || waitErr != nil {
			_ = holderTx.Rollback(ctx)
			opCancel()
			if !early {
				_ = awaitCommentResult(t, label+"(abort)", errCh)
			}
			t.Fatalf("%s failed waiting on room row lock (early=%v): %v", label, early, waitErr)
		}
		mutCtx, mutCancel := context.WithTimeout(ctx, 5*time.Second)
		mutErr := mutateDuringWait(mutCtx)
		mutCancel()
		if mutErr != nil {
			_ = holderTx.Rollback(ctx)
			opCancel()
			_ = awaitCommentResult(t, label+"(mut abort)", errCh)
			t.Fatalf("%s mutate during room wait: %v", label, mutErr)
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
			t.Fatalf("%s mutated state after room-lock wait rejection: before=%+v after=%+v", label, before, after)
		}
	}

	suspendDave := func(mutCtx context.Context) error {
		_, err := f.pool.Exec(mutCtx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, f.memberDaveID)
		return err
	}
	restoreDave := func() {
		t.Helper()
		if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status='active' WHERE id=$1`, f.memberDaveID); err != nil {
			t.Fatal(err)
		}
	}

	// 1. CreateThread waiting on roomA lock rejects on concurrent enterprise suspension with zero writes.
	runUnderRoomLock("CreateThread(room-lock enterprise suspension)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.CreateThread(callCtx, document.CreateThreadInput{
				AccountID: f.accDave, DocumentID: f.docID, CurrentContext: f.roomCtx,
				Anchor:   &document.AnchorInput{QuotedText: "room wait quote", BlockID: "blk_room_wait"},
				Segments: []document.Segment{{Type: "text", Content: "stale create after room wait"}},
			})
			return callErr
		},
		suspendDave, pgx.ErrNoRows,
	)
	restoreDave()

	// 2. Reply waiting on roomA lock rejects on concurrent enterprise suspension with zero writes.
	runUnderRoomLock("Reply(room-lock enterprise suspension)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Reply(callCtx, document.ReplyInput{
				AccountID: f.accDave, ThreadID: f.activeThreadID, CurrentContext: f.roomCtx,
				Segments: []document.Segment{{Type: "text", Content: "stale reply after room wait"}},
			})
			return callErr
		},
		suspendDave, pgx.ErrNoRows,
	)
	restoreDave()

	// 3. Update waiting on roomA lock rejects on concurrent enterprise suspension with unchanged body/version.
	runUnderRoomLock("Update(room-lock enterprise suspension)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Update(callCtx, document.UpdateInput{
				AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1, CurrentContext: f.roomCtx,
				Segments: []document.Segment{{Type: "text", Content: "stale edit after room wait"}},
			})
			return callErr
		},
		suspendDave, pgx.ErrNoRows,
	)
	var bodyAfter string
	var versionAfter int64
	if err := f.pool.QueryRow(ctx, `SELECT body,version_number FROM room_document_comments WHERE id=$1`, daveCommentID).Scan(&bodyAfter, &versionAfter); err != nil {
		t.Fatal(err)
	}
	if bodyAfter != "Dave room-lock seed" || versionAfter != 1 {
		t.Fatalf("room-lock rejected Update modified comment=(%q, %d) want unchanged", bodyAfter, versionAfter)
	}
	restoreDave()

	// 4. Delete waiting on legacy roomA lock rejects on concurrent enterprise suspension without soft-deleting.
	runUnderRoomLock("Delete(room-lock enterprise suspension)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Delete(callCtx, document.DeleteInput{
				AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1,
			})
			return callErr
		},
		suspendDave, pgx.ErrNoRows,
	)
	var deletedAt *time.Time
	if err := f.pool.QueryRow(ctx, `SELECT deleted_at,version_number FROM room_document_comments WHERE id=$1`, daveCommentID).Scan(&deletedAt, &versionAfter); err != nil {
		t.Fatal(err)
	}
	if deletedAt != nil || versionAfter != 1 {
		t.Fatalf("room-lock rejected Delete modified comment=(deleted_at=%v, version=%d) want undeleted v1", deletedAt, versionAfter)
	}
	restoreDave()

	// 5. Resolve waiting on legacy roomA lock rejects on concurrent enterprise suspension without resolving.
	runUnderRoomLock("Resolve(room-lock enterprise suspension)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Resolve(callCtx, document.ResolutionInput{
				AccountID: f.accDave, ThreadID: f.activeThreadID,
			})
			return callErr
		},
		suspendDave, pgx.ErrNoRows,
	)
	var resolvedAt *time.Time
	if err := f.pool.QueryRow(ctx, `SELECT resolved_at FROM room_document_comment_threads WHERE id=$1`, f.activeThreadID).Scan(&resolvedAt); err != nil {
		t.Fatal(err)
	}
	if resolvedAt != nil {
		t.Fatalf("room-lock rejected Resolve set resolved_at=%v want nil", resolvedAt)
	}
	restoreDave()

	// 6. Reply waiting on roomA lock when Dave loses roomA membership (while keeping direct collaborator grant)
	// fails with ErrCommentInvalidInput (400) and zero writes.
	runUnderRoomLock("Reply(room-lock room membership removed)",
		func(callCtx context.Context) error {
			_, callErr := f.comments.Reply(callCtx, document.ReplyInput{
				AccountID: f.accDave, ThreadID: f.activeThreadID, CurrentContext: f.roomCtx,
				Segments: []document.Segment{{Type: "text", Content: "stale room reply after removal"}},
			})
			return callErr
		},
		func(mutCtx context.Context) error {
			// Suspend the room binding so CurrentContext becomes invalid without blocking on roomA's trigger lock.
			_, err := f.pool.Exec(mutCtx, `UPDATE document_context_bindings SET status='suspended', access_epoch=access_epoch+1, updated_at=clock_timestamp() WHERE document_id=$1 AND room_id=$2`, f.docID, f.roomA)
			return err
		},
		document.ErrCommentInvalidInput,
	)

	if failures := f.tracer.Failures(); failures != 0 {
		t.Fatalf("observed %d serialization or deadlock failures", failures)
	}
}

func TestCommentLifecycleKeyShareOrderPreventsTrashDeadlock(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	f := newCommentAccessFixture(t, ctx)

	daveSeed, err := f.comments.Reply(ctx, document.ReplyInput{
		AccountID: f.accDave, ThreadID: f.activeThreadID,
		Segments: []document.Segment{{Type: "text", Content: "Dave lifecycle seed"}},
	})
	if err != nil {
		t.Fatalf("seed Dave lifecycle comment: %v", err)
	}
	daveCommentID := daveSeed.Comment.ID

	// Prove deterministic lock-order alignment with lifecycle Trash
	// (FOR UPDATE OF document -> lock_document_event_scopes):
	// Each non-create comment write must wait on documents KEY SHARE BEFORE
	// taking lock_document_event_scopes, so the Trash-shaped holder can take
	// lock_document_event_scopes without deadlocking (40P01) and commit status='trashed'.
	assertNoDeadlockWithTrashOrder := func(label string, call func(context.Context) error) {
		t.Helper()
		if _, err := f.pool.Exec(ctx, `UPDATE documents
			SET status='active',
			    restored_at=GREATEST(updated_at,clock_timestamp()),
			    updated_at=GREATEST(updated_at,clock_timestamp())
			WHERE id=$1 AND status='trashed'`, f.docID); err != nil {
			t.Fatalf("%s reset active doc: %v", label, err)
		}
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
		if _, err := holderTx.Exec(ctx, `SELECT id FROM documents WHERE id=$1 FOR UPDATE`, f.docID); err != nil {
			t.Fatalf("%s lock document FOR UPDATE: %v", label, err)
		}
		opCtx, opCancel := context.WithTimeout(ctx, 15*time.Second)
		defer opCancel()
		errCh := make(chan error, 1)
		go func() { errCh <- call(opCtx) }()

		if early, waitErr := f.waitForLockWaiter(ctx, holderPID, []string{"transactionid", "tuple"}, errCh); early || waitErr != nil {
			_ = holderTx.Rollback(ctx)
			opCancel()
			if !early {
				_ = awaitCommentResult(t, label+"(abort)", errCh)
			}
			t.Fatalf("%s did not block on documents KEY SHARE before event lock (early=%v): %v", label, early, waitErr)
		}
		// Taking the Document event advisory lock here would immediately
		// deadlock (40P01) if the comment write had acquired it before locking documents.
		eventCtx, eventCancel := context.WithTimeout(ctx, 5*time.Second)
		_, eventErr := holderTx.Exec(eventCtx, `SELECT lock_document_event_scopes(ARRAY[$1::text])`, f.docID)
		if eventErr == nil {
			_, eventErr = holderTx.Exec(eventCtx, `UPDATE documents
				SET status='trashed',
				    trashed_at=GREATEST(clock_timestamp(),updated_at,COALESCE(trashed_at+interval '1 microsecond','-infinity'::timestamptz)),
				    updated_at=GREATEST(clock_timestamp(),updated_at,COALESCE(trashed_at+interval '1 microsecond','-infinity'::timestamptz))
				WHERE id=$1 AND status='active'`, f.docID)
		}
		eventCancel()
		if eventErr != nil {
			_ = holderTx.Rollback(ctx)
			opCancel()
			_ = awaitCommentResult(t, label+"(event abort)", errCh)
			t.Fatalf("%s holder failed taking event lock / trashing doc: %v", label, eventErr)
		}
		if err := holderTx.Commit(ctx); err != nil {
			opCancel()
			_ = awaitCommentResult(t, label+"(commit abort)", errCh)
			t.Fatalf("%s commit holder: %v", label, err)
		}
		if gotErr := awaitCommentResult(t, label, errCh); !errors.Is(gotErr, pgx.ErrNoRows) {
			t.Fatalf("%s after doc trash err=%v want pgx.ErrNoRows", label, gotErr)
		}
		if after := f.takeSnapshot(t, ctx); after != before {
			t.Fatalf("%s mutated state after doc trash: before=%+v after=%+v", label, before, after)
		}
	}

	assertNoDeadlockWithTrashOrder("Update(vs Trash lock order)", func(callCtx context.Context) error {
		_, callErr := f.comments.Update(callCtx, document.UpdateInput{
			AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1,
			Segments: []document.Segment{{Type: "text", Content: "edit vs trash"}},
		})
		return callErr
	})
	assertNoDeadlockWithTrashOrder("Delete(vs Trash lock order)", func(callCtx context.Context) error {
		_, callErr := f.comments.Delete(callCtx, document.DeleteInput{
			AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1,
		})
		return callErr
	})
	assertNoDeadlockWithTrashOrder("Reply(vs Trash lock order)", func(callCtx context.Context) error {
		_, callErr := f.comments.Reply(callCtx, document.ReplyInput{
			AccountID: f.accDave, ThreadID: f.activeThreadID,
			Segments: []document.Segment{{Type: "text", Content: "reply vs trash"}},
		})
		return callErr
	})
	assertNoDeadlockWithTrashOrder("Resolve(vs Trash lock order)", func(callCtx context.Context) error {
		_, callErr := f.comments.Resolve(callCtx, document.ResolutionInput{
			AccountID: f.accDave, ThreadID: f.activeThreadID,
		})
		return callErr
	})
	assertNoDeadlockWithTrashOrder("CreateThread(vs Trash lock order)", func(callCtx context.Context) error {
		_, callErr := f.comments.CreateThread(callCtx, document.CreateThreadInput{
			AccountID: f.accDave, DocumentID: f.docID,
			Anchor:   &document.AnchorInput{QuotedText: "trash order quote", BlockID: "blk_trash_ord"},
			Segments: []document.Segment{{Type: "text", Content: "create vs trash"}},
		})
		return callErr
	})
	if failures := f.tracer.Failures(); failures != 0 {
		t.Fatalf("deterministic Trash lock-order checks triggered %d serialization or deadlock failures", failures)
	}

	// Concurrent live document.Service.Trash alongside Update/Reply/Resolve/CreateThread
	// must complete cleanly with zero deadlocks on the comment pool.
	if _, err := f.pool.Exec(ctx, `UPDATE documents
		SET status='active',
		    restored_at=GREATEST(updated_at,clock_timestamp()),
		    updated_at=GREATEST(updated_at,clock_timestamp())
		WHERE id=$1 AND status='trashed'`, f.docID); err != nil {
		t.Fatal(err)
	}
	trashCfg := f.pool.Config().Copy()
	trashCfg.ConnConfig.Tracer = nil
	trashCfg.MaxConns = 2
	trashPool, err := pgxpool.NewWithConfig(ctx, trashCfg)
	if err != nil {
		t.Fatalf("open trash pool: %v", err)
	}
	t.Cleanup(trashPool.Close)
	trashSvc := document.New(trashPool)
	concCtx, concCancel := context.WithTimeout(ctx, 15*time.Second)
	defer concCancel()
	f.tracer.Reset()
	var wg sync.WaitGroup
	errCh := make(chan error, 5)
	wg.Add(5)
	go func() {
		defer wg.Done()
		errCh <- trashSvc.Trash(concCtx, document.TrashDocumentInput{AccountID: f.accAlice, DocumentID: f.docID})
	}()
	go func() {
		defer wg.Done()
		_, callErr := f.comments.Update(concCtx, document.UpdateInput{
			AccountID: f.accDave, CommentID: daveCommentID, ExpectedVersion: 1,
			Segments: []document.Segment{{Type: "text", Content: "concurrent edit vs real trash"}},
		})
		if errors.Is(callErr, pgx.ErrNoRows) {
			callErr = nil
		}
		errCh <- callErr
	}()
	go func() {
		defer wg.Done()
		_, callErr := f.comments.Reply(concCtx, document.ReplyInput{
			AccountID: f.accDave, ThreadID: f.activeThreadID,
			Segments: []document.Segment{{Type: "text", Content: "concurrent reply vs real trash"}},
		})
		if errors.Is(callErr, pgx.ErrNoRows) {
			callErr = nil
		}
		errCh <- callErr
	}()
	go func() {
		defer wg.Done()
		_, callErr := f.comments.Resolve(concCtx, document.ResolutionInput{
			AccountID: f.accDave, ThreadID: f.activeThreadID,
		})
		if errors.Is(callErr, pgx.ErrNoRows) {
			callErr = nil
		}
		errCh <- callErr
	}()
	go func() {
		defer wg.Done()
		_, callErr := f.comments.CreateThread(concCtx, document.CreateThreadInput{
			AccountID: f.accDave, DocumentID: f.docID,
			Anchor:   &document.AnchorInput{QuotedText: "conc trash quote", BlockID: "blk_conc_trash"},
			Segments: []document.Segment{{Type: "text", Content: "concurrent create vs real trash"}},
		})
		if errors.Is(callErr, pgx.ErrNoRows) {
			callErr = nil
		}
		errCh <- callErr
	}()
	wg.Wait()
	close(errCh)
	for callErr := range errCh {
		if callErr != nil {
			t.Fatalf("concurrent Trash vs comment writes failed: %v", callErr)
		}
	}
	if failures := f.tracer.Failures(); failures != 0 {
		t.Fatalf("concurrent live Trash vs comment writes triggered %d serialization or deadlock failures on comment pool", failures)
	}
}
