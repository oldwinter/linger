package document

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type ResolutionInput struct {
	AccountID string
	ThreadID  string
}

// Resolve marks a Comment Thread resolved; resolving a resolved Thread
// changes nothing.
func (s *CommentService) Resolve(ctx context.Context, input ResolutionInput) (Result, error) {
	return s.setResolution(ctx, input, true)
}

// Reopen marks a resolved Comment Thread open again.
func (s *CommentService) Reopen(ctx context.Context, input ResolutionInput) (Result, error) {
	return s.setResolution(ctx, input, false)
}

func (s *CommentService) setResolution(
	ctx context.Context,
	input ResolutionInput,
	resolved bool,
) (Result, error) {
	if input.AccountID == "" || input.ThreadID == "" {
		return Result{}, ErrCommentInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	authority, err := lockAndConfirmCommentResolutionAuthority(ctx, tx, queries, input.AccountID, input.ThreadID)
	if err != nil {
		return Result{}, err
	}
	result := Result{}
	if resolved {
		var changed int64
		changed, err = queries.ResolveRoomDocumentCommentThread(ctx, store.ResolveRoomDocumentCommentThreadParams{
			ResolvedByActorID: authority.ActorID, ThreadID: input.ThreadID,
		})
		if err == nil && changed > 0 {
			err = recordCommentChange(ctx, tx, queries, commentChange{
				Kind: "resolution_changed", TenantID: authority.TenantID, RoomID: legacyRoomID(authority.RoomID),
				DocumentID: authority.DocumentID, ThreadID: input.ThreadID,
				ActorID: authority.ActorID, ActorKind: "human",
			}, nil)
			if err == nil {
				err = EnqueueCommentInputsForThreadsTx(ctx, tx, []string{input.ThreadID})
			}
		}
	} else {
		var changed int64
		changed, err = queries.ReopenRoomDocumentCommentThread(ctx, input.ThreadID)
		if err == nil && changed > 0 {
			err = recordCommentChange(ctx, tx, queries, commentChange{
				Kind: "resolution_changed", TenantID: authority.TenantID, RoomID: legacyRoomID(authority.RoomID),
				DocumentID: authority.DocumentID, ThreadID: input.ThreadID,
				ActorID: authority.ActorID, ActorKind: "human",
			}, nil)
		}
	}
	if err != nil {
		return Result{}, err
	}
	record, err := queries.GetRoomDocumentCommentThreadForAccount(ctx, store.GetRoomDocumentCommentThreadForAccountParams{
		AccountID: input.AccountID, ThreadID: input.ThreadID,
	})
	if err != nil {
		return Result{}, err
	}
	threads, err := projectThreads(ctx, queries, []threadProjection{threadProjectionFromGet(record)})
	if err != nil {
		return Result{}, err
	}
	result.Thread = threads[0]
	result.Status = http.StatusOK
	result.Body, err = json.Marshal(result.Thread)
	if err != nil {
		return Result{}, err
	}
	if err := confirmCommentCommitAuthority(ctx, tx, queries, commentCommitAuthority{
		TenantID: authority.TenantID, DocumentID: authority.DocumentID, ThreadID: authority.ThreadID,
		ActorID: authority.ActorID, ActorKind: "human", AccountID: input.AccountID,
	}); err != nil {
		return Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	return result, nil
}

// lockAndConfirmCommentResolutionAuthority acquires the canonical row locks
// (Thread -> legacy Room -> active Document KEY SHARE), then re-reads
// resolution authority and active Enterprise membership in independent READ
// COMMITTED statements before writing.
func lockAndConfirmCommentResolutionAuthority(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	accountID, threadID string,
) (store.GetRoomDocumentCommentResolutionAuthorityRow, error) {
	params := store.GetRoomDocumentCommentResolutionAuthorityParams{
		AccountID: accountID, ThreadID: threadID,
	}
	locked, err := queries.GetRoomDocumentCommentResolutionAuthority(ctx, params)
	if err != nil {
		return store.GetRoomDocumentCommentResolutionAuthorityRow{}, err
	}
	if err := lockCommentScopeRows(ctx, tx, queries, locked.TenantID, legacyRoomID(locked.RoomID), locked.DocumentID, true); err != nil {
		return store.GetRoomDocumentCommentResolutionAuthorityRow{}, err
	}
	confirmed, err := queries.GetRoomDocumentCommentResolutionAuthority(ctx, params)
	if err != nil {
		return store.GetRoomDocumentCommentResolutionAuthorityRow{}, err
	}
	if confirmed.ThreadID != locked.ThreadID ||
		confirmed.DocumentID != locked.DocumentID ||
		confirmed.TenantID != locked.TenantID ||
		confirmed.RoomID != locked.RoomID ||
		confirmed.ActorID != locked.ActorID {
		return store.GetRoomDocumentCommentResolutionAuthorityRow{}, pgx.ErrNoRows
	}
	if err := requireActiveHumanEnterpriseMembership(ctx, tx, confirmed.TenantID, accountID, confirmed.ActorID); err != nil {
		return store.GetRoomDocumentCommentResolutionAuthorityRow{}, err
	}
	return confirmed, nil
}
