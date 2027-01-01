package document

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type AgentReplyInput struct {
	AgentManagementID string
	ThreadID          string
	IdempotencyKey    string
	ParentCommentID   *string
	Segments          []Segment
}

// GetThreadForAgent reads one Comment Thread for an Agent.
func (s *CommentService) GetThreadForAgent(ctx context.Context, agentManagementID, threadID string) (Thread, error) {
	queries := store.New(s.pool)
	record, err := queries.GetRoomDocumentCommentThreadForAgent(ctx, store.GetRoomDocumentCommentThreadForAgentParams{
		AgentManagementID: agentManagementID, ThreadID: threadID,
	})
	if err != nil {
		return Thread{}, err
	}
	threads, err := projectThreads(ctx, queries, []threadProjection{threadProjectionFromAgent(record)})
	if err != nil {
		return Thread{}, err
	}
	return threads[0], nil
}

// ReplyForAgent appends an Agent reply to an existing Comment Thread.
func (s *CommentService) ReplyForAgent(ctx context.Context, input AgentReplyInput) (CommentResult, error) {
	return s.reply(ctx, replyMutationInput{
		PrincipalID: "agent:" + input.AgentManagementID, AgentManagementID: input.AgentManagementID,
		ThreadID: input.ThreadID, IdempotencyKey: input.IdempotencyKey,
		ParentCommentID: input.ParentCommentID, Segments: input.Segments,
	}, func(ctx context.Context, tx pgx.Tx, queries *store.Queries, threadID string, referenceActorIDs []string) (string, []store.ListCurrentRoomDocumentCommentReferenceActorsRow, error) {
		if err := revalidateAgentCommentAuthority(ctx, tx, "", input.AgentManagementID); err != nil {
			return "", nil, err
		}
		thread, err := queries.GetRoomDocumentCommentThreadForAgent(ctx, store.GetRoomDocumentCommentThreadForAgentParams{
			AgentManagementID: input.AgentManagementID, ThreadID: threadID,
		})
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				if entErr := revalidateAgentCommentAuthority(ctx, tx, "", input.AgentManagementID); entErr != nil {
					return "", nil, entErr
				}
			}
			return "", nil, err
		}
		referenceActors, err := prepareHumanAgentMentionReferences(
			ctx, queries, thread.DocumentID, nil,
			mentionPrincipal{Kind: "agent", ID: input.AgentManagementID}, referenceActorIDs,
		)
		if err != nil {
			return "", nil, err
		}
		return thread.DocumentID, referenceActors, nil
	}, func(ctx context.Context, queries *store.Queries, threadID string) (replyAuthority, error) {
		record, err := queries.GetRoomDocumentCommentReplyAuthorityForAgent(ctx, store.GetRoomDocumentCommentReplyAuthorityForAgentParams{
			AgentManagementID: input.AgentManagementID, ThreadID: threadID,
		})
		if err != nil {
			return replyAuthority{}, err
		}
		return replyAuthority{
			ThreadID: record.ThreadID, DocumentID: record.DocumentID,
			TenantID: record.TenantID, RoomID: legacyRoomID(record.RoomID),
			CurrentAnchorID: record.CurrentAnchorID,
			ActorID:         record.ActorID, ActorKind: record.ActorKind,
			ActorDisplayName: record.ActorDisplayName,
		}, nil
	})
}

func threadProjectionFromAgent(record store.GetRoomDocumentCommentThreadForAgentRow) threadProjection {
	return threadProjection{
		ID: record.ID, DocumentID: record.DocumentID, AnchorStatus: record.AnchorStatus,
		CreatedAt: record.CreatedAt, UpdatedAt: record.UpdatedAt, ResolvedAt: record.ResolvedAt,
		Creator:  CommentActor{ID: record.CreatorID, TenantID: record.CreatorTenantID, Kind: record.CreatorKind, DisplayName: record.CreatorDisplayName},
		Resolver: CommentActor{ID: record.ResolverID.String, TenantID: record.CreatorTenantID, Kind: record.ResolverKind.String, DisplayName: record.ResolverDisplayName.String},
		AnchorID: record.AnchorID, AnchorKind: record.AnchorKind,
		AnchorDocumentVersionID: record.DocumentVersionID.String,
		QuotedText:              record.QuotedText, BlockID: record.BlockID,
		ContextBefore: record.ContextBefore, ContextAfter: record.ContextAfter, AnchorCreatedAt: record.AnchorCreatedAt,
		AnchorCreator: CommentActor{ID: record.AnchorCreatorID, TenantID: record.CreatorTenantID, Kind: record.AnchorCreatorKind, DisplayName: record.AnchorCreatorDisplayName},
	}
}

// revalidateAgentCommentAuthority verifies that an Agent caller's credential
// (when bound in ctx) and Enterprise membership remain active. Running this
// before document_comment_agent_readable / resolve_agent_document_access_v2
// queries (which also filter suspended Enterprise members) keeps suspended
// Agent replies returning ErrCommentForbidden (403) consistently across entry,
// replay, post-lock, and pre-commit checks without inspecting thread state.
func revalidateAgentCommentAuthority(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, agentManagementID string,
) error {
	if p, ok := agentcredential.PrincipalFromContext(ctx); ok {
		if p.AgentID != agentManagementID || agentcredential.RevalidateInTx(ctx, tx, p) != nil {
			return ErrCommentForbidden
		}
	}
	return requireActiveAgentEnterpriseMembership(ctx, tx, tenantID, agentManagementID)
}

// requireActiveAgentEnterpriseMembership performs an independent READ COMMITTED
// check mirroring agentcredential's Enterprise membership predicate so both
// credential-bound and direct Agent comment replies stop on suspended owners.
func requireActiveAgentEnterpriseMembership(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, agentManagementID string,
) error {
	var blocked bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM agent_registrations registration
		WHERE ($1::text = '' OR registration.tenant_id = $1::text)
		  AND registration.agent_management_id = $2
		  AND registration.status = 'active'
		  AND (
		      EXISTS (
		          SELECT 1 FROM enterprise_memberships em
		          WHERE em.tenant_id = registration.tenant_id
		            AND em.actor_id IN (
		                registration.created_by_actor_id,
		                registration.represented_human_actor_id,
		                registration.user_artifact_owner_actor_id
		            )
		            AND em.status <> 'active'
		      )
		      OR EXISTS (
		          SELECT 1 FROM actors owner_actor
		          JOIN enterprise_memberships em
		            ON em.tenant_id = owner_actor.tenant_id
		           AND em.account_id = owner_actor.account_id
		          WHERE owner_actor.tenant_id = registration.tenant_id
		            AND owner_actor.id IN (
		                registration.created_by_actor_id,
		                registration.represented_human_actor_id,
		                registration.user_artifact_owner_actor_id
		            )
		            AND owner_actor.account_id IS NOT NULL
		            AND em.status <> 'active'
		      )
		      OR EXISTS (
		          SELECT 1 FROM local_computers lc
		          JOIN enterprise_memberships em
		            ON em.tenant_id = lc.owner_tenant_id
		           AND em.actor_id = lc.owner_actor_id
		          WHERE lc.computer_id = registration.computer_id
		            AND lc.owner_tenant_id = registration.tenant_id
		            AND em.status <> 'active'
		      )
		      OR EXISTS (
		          SELECT 1 FROM local_computers lc
		          JOIN actors comp_owner
		            ON comp_owner.tenant_id = lc.owner_tenant_id
		           AND comp_owner.id = lc.owner_actor_id
		          JOIN enterprise_memberships em
		            ON em.tenant_id = comp_owner.tenant_id
		           AND em.account_id = comp_owner.account_id
		          WHERE lc.computer_id = registration.computer_id
		            AND lc.owner_tenant_id = registration.tenant_id
		            AND comp_owner.account_id IS NOT NULL
		            AND em.status <> 'active'
		      )
		  )
	)`, tenantID, agentManagementID).Scan(&blocked); err != nil {
		return err
	}
	if blocked {
		return ErrCommentForbidden
	}
	return nil
}
