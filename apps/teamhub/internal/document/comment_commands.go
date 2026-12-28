package document

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type UpdateInput struct {
	AccountID       string
	CommentID       string
	ExpectedVersion int64
	Segments        []Segment
	DurableHead     *DurableHeadSelector
	CurrentContext  *CurrentContextSelector
}

type DeleteInput struct {
	AccountID       string
	CommentID       string
	ExpectedVersion int64
}

// Update edits one Comment.
func (s *CommentService) Update(ctx context.Context, input UpdateInput) (CommentResult, error) {
	body, referenceActorIDs, err := validateContent(input.Segments)
	if err != nil || input.AccountID == "" || input.CommentID == "" || input.ExpectedVersion < 1 || !validCurrentContextInput(input.CurrentContext) {
		return CommentResult{}, ErrCommentInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return CommentResult{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	var preflightThreadID, preflightDocumentID, preflightTenantID string
	var referenceActors []store.ListCurrentRoomDocumentCommentReferenceActorsRow
	if len(referenceActorIDs) > 0 {
		var commentThreadID, commentDocumentID, commentTenantID string
		if err := tx.QueryRow(ctx,
			`SELECT thread_id,document_id,tenant_id FROM room_document_comments WHERE id=$1`,
			input.CommentID,
		).Scan(&commentThreadID, &commentDocumentID, &commentTenantID); err != nil {
			return CommentResult{}, err
		}
		thread, err := queries.GetRoomDocumentCommentThreadForAccount(ctx, store.GetRoomDocumentCommentThreadForAccountParams{
			AccountID: input.AccountID, ThreadID: commentThreadID,
		})
		if err != nil {
			return CommentResult{}, err
		}
		if thread.DocumentID != commentDocumentID || thread.CreatorTenantID != commentTenantID {
			return CommentResult{}, pgx.ErrNoRows
		}
		if err := requireActiveHumanEnterpriseMembership(ctx, tx, thread.CreatorTenantID, input.AccountID, ""); err != nil {
			return CommentResult{}, err
		}
		preflightThreadID = thread.ID
		preflightDocumentID = thread.DocumentID
		preflightTenantID = thread.CreatorTenantID
		referenceActors, err = prepareHumanAgentMentionReferences(
			ctx, queries, thread.DocumentID, input.CurrentContext,
			mentionPrincipal{Kind: "human", ID: input.AccountID}, referenceActorIDs,
		)
		if err != nil {
			return CommentResult{}, err
		}
	}
	candidateRoomID := ""
	if input.CurrentContext != nil {
		candidateRoomID = input.CurrentContext.ContextID
	}
	authority, err := lockAndConfirmCommentMutationAuthority(
		ctx, tx, queries, input.AccountID, input.CommentID, candidateRoomID, false,
	)
	if err != nil {
		return CommentResult{}, err
	}
	if preflightDocumentID != "" && (authority.DocumentID != preflightDocumentID || authority.ThreadID != preflightThreadID || authority.TenantID != preflightTenantID) {
		return CommentResult{}, pgx.ErrNoRows
	}
	if authority.CallerActorID != authority.AuthorActorID {
		return CommentResult{}, ErrCommentForbidden
	}
	if authority.DeletedAt.Valid || authority.VersionNumber != input.ExpectedVersion {
		return CommentResult{}, ErrCommentConflict
	}
	roomID, err := resolveMentionRoomID(ctx, tx, authority.TenantID, authority.DocumentID, authority.CallerActorID, input.CurrentContext)
	if err != nil {
		return CommentResult{}, err
	}
	segments, err := json.Marshal(input.Segments)
	if err != nil {
		return CommentResult{}, err
	}
	updated, err := queries.UpdateRoomDocumentCommentBody(ctx, store.UpdateRoomDocumentCommentBodyParams{
		Body: body, Segments: segments, CommentID: authority.ID,
	})
	if err != nil {
		return CommentResult{}, err
	}
	comment := commentFromMutation(authority, updated.VersionNumber, body, input.Segments, updated.UpdatedAt.Time, nil)
	err = recordCommentChange(ctx, tx, queries, commentChange{
		Kind: "comment_updated", TenantID: authority.TenantID,
		RoomID:     roomID,
		DocumentID: authority.DocumentID, ThreadID: authority.ThreadID,
		CommentID: authority.ID, VersionNumber: updated.VersionNumber,
		AnchorID: authority.CurrentAnchorID, DurableHead: input.DurableHead,
		ActorID: authority.CallerActorID, ActorKind: "human",
	}, referenceActors)
	if err != nil {
		return CommentResult{}, err
	}
	return finishCommentMutation(ctx, tx, queries, commentCommitAuthority{
		TenantID: authority.TenantID, DocumentID: authority.DocumentID, ThreadID: authority.ThreadID,
		ActorID: authority.CallerActorID, ActorKind: "human", AccountID: input.AccountID,
		CurrentContext: input.CurrentContext,
	}, comment)
}

// Delete removes one Comment.
func (s *CommentService) Delete(ctx context.Context, input DeleteInput) (CommentResult, error) {
	if input.AccountID == "" || input.CommentID == "" || input.ExpectedVersion < 1 {
		return CommentResult{}, ErrCommentInvalidInput
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return CommentResult{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	authority, err := lockAndConfirmCommentMutationAuthority(
		ctx, tx, queries, input.AccountID, input.CommentID, "", true,
	)
	if err != nil {
		return CommentResult{}, err
	}
	if authority.CallerActorID != authority.AuthorActorID {
		return CommentResult{}, ErrCommentForbidden
	}
	if authority.DeletedAt.Valid || authority.VersionNumber != input.ExpectedVersion {
		return CommentResult{}, ErrCommentConflict
	}
	deleted, err := queries.SoftDeleteRoomDocumentComment(ctx, authority.ID)
	if err != nil {
		return CommentResult{}, err
	}
	comment := commentFromMutation(authority, deleted.VersionNumber, "", []Segment{}, deleted.UpdatedAt.Time, &deleted.DeletedAt.Time)
	if err := recordCommentChange(ctx, tx, queries, commentChange{
		Kind: "comment_deleted", TenantID: authority.TenantID, RoomID: legacyRoomID(authority.RoomID),
		DocumentID: authority.DocumentID, ThreadID: authority.ThreadID,
		CommentID: authority.ID, VersionNumber: deleted.VersionNumber,
		ActorID: authority.CallerActorID, ActorKind: "human",
	}, nil); err != nil {
		return CommentResult{}, err
	}
	return finishCommentMutation(ctx, tx, queries, commentCommitAuthority{
		TenantID: authority.TenantID, DocumentID: authority.DocumentID, ThreadID: authority.ThreadID,
		ActorID: authority.CallerActorID, ActorKind: "human", AccountID: input.AccountID,
	}, comment)
}

// lockAndConfirmCommentMutationAuthority acquires the canonical row locks
// (Thread + Comment -> Room -> active Document KEY SHARE), then re-reads
// mutation authority and active Enterprise membership in separate READ
// COMMITTED statements so membership, Room, or Document changes committed
// while waiting on any row lock are observed before writing.
func lockAndConfirmCommentMutationAuthority(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	accountID, commentID, roomID string,
	useLegacyRoom bool,
) (store.GetRoomDocumentCommentMutationAuthorityRow, error) {
	params := store.GetRoomDocumentCommentMutationAuthorityParams{
		AccountID: accountID, CommentID: commentID,
	}
	locked, err := queries.GetRoomDocumentCommentMutationAuthority(ctx, params)
	if err != nil {
		return store.GetRoomDocumentCommentMutationAuthorityRow{}, err
	}
	lockRoomID := roomID
	if useLegacyRoom {
		lockRoomID = legacyRoomID(locked.RoomID)
	}
	if err := lockCommentScopeRows(ctx, tx, queries, locked.TenantID, lockRoomID, locked.DocumentID, true); err != nil {
		return store.GetRoomDocumentCommentMutationAuthorityRow{}, err
	}
	confirmed, err := queries.GetRoomDocumentCommentMutationAuthority(ctx, params)
	if err != nil {
		return store.GetRoomDocumentCommentMutationAuthorityRow{}, err
	}
	if confirmed.ID != locked.ID ||
		confirmed.ThreadID != locked.ThreadID ||
		confirmed.DocumentID != locked.DocumentID ||
		confirmed.TenantID != locked.TenantID ||
		confirmed.CurrentAnchorID != locked.CurrentAnchorID ||
		confirmed.AuthorActorID != locked.AuthorActorID ||
		confirmed.AuthorKind != locked.AuthorKind ||
		confirmed.CallerActorID != locked.CallerActorID ||
		confirmed.VersionNumber != locked.VersionNumber ||
		confirmed.DeletedAt.Valid != locked.DeletedAt.Valid ||
		(confirmed.DeletedAt.Valid && !confirmed.DeletedAt.Time.Equal(locked.DeletedAt.Time)) {
		return store.GetRoomDocumentCommentMutationAuthorityRow{}, pgx.ErrNoRows
	}
	if err := requireActiveHumanEnterpriseMembership(ctx, tx, confirmed.TenantID, accountID, confirmed.CallerActorID); err != nil {
		return store.GetRoomDocumentCommentMutationAuthorityRow{}, err
	}
	return confirmed, nil
}

func finishCommentMutation(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	commitCheck commentCommitAuthority,
	comment Comment,
) (CommentResult, error) {
	if _, err := queries.TouchRoomDocumentCommentThread(ctx, comment.ThreadID); err != nil {
		return CommentResult{}, err
	}
	body, err := json.Marshal(comment)
	if err != nil {
		return CommentResult{}, err
	}
	if err := confirmCommentCommitAuthority(ctx, tx, queries, commitCheck); err != nil {
		return CommentResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return CommentResult{}, err
	}
	return CommentResult{Comment: comment, Body: body, Status: http.StatusOK, DocumentID: commitCheck.DocumentID}, nil
}

func commentFromMutation(
	authority store.GetRoomDocumentCommentMutationAuthorityRow,
	versionNumber int64,
	body string,
	segments []Segment,
	updatedAt time.Time,
	deletedAt *time.Time,
) Comment {
	comment := Comment{
		ID: authority.ID, ThreadID: authority.ThreadID,
		Author: CommentActor{ID: authority.AuthorActorID, TenantID: authority.TenantID, Kind: authority.AuthorKind, DisplayName: authority.AuthorDisplayName},
		Body:   body, Segments: append([]Segment{}, segments...),
		VersionNumber: versionNumber, Reactions: []Reaction{}, DeletedAt: deletedAt,
		CreatedAt: authority.CreatedAt.Time, UpdatedAt: updatedAt,
	}
	if authority.ParentCommentID.Valid {
		comment.ParentCommentID = &authority.ParentCommentID.String
	}
	return comment
}
