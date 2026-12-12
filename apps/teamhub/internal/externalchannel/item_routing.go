package externalchannel

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// resolveItemBoundRoomForAgent deterministically selects the owning Room or
// dedicated Side Chat for workItemID in tenantID that agentActorID is an active
// member of. Priority:
//  1. Active non-archived standard Side Chat bound to the Work Item
//  2. Active non-archived work Room of a non-task Work Item
//  3. Active non-archived origin Room
//  4. Archived fallback in the same order (never a hidden task work room)
func (s *Service) resolveItemBoundRoomForAgent(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID, workItemID string,
) (string, bool, error) {
	workItemID = strings.TrimSpace(workItemID)
	if workItemID == "" {
		return "", false, nil
	}
	rows, err := queries.ListActiveWorkItemBoundRoomsForAgent(ctx, store.ListActiveWorkItemBoundRoomsForAgentParams{
		TenantID:     tenantID,
		WorkItemID:   workItemID,
		AgentActorID: agentActorID,
	})
	if err != nil {
		return "", false, err
	}
	return selectAgentItemBoundRoom(rows)
}

func selectAgentItemBoundRoom(rows []store.ListActiveWorkItemBoundRoomsForAgentRow) (string, bool, error) {
	bestRank := 999
	bestRoomID := ""
	for _, row := range rows {
		if row.WorkItemKind == "task" && row.LinkType == "work" {
			continue
		}
		isSideChat := row.SideChatOfRoomID != ""
		if isSideChat && row.SideChatKind != "standard" {
			continue
		}
		rank := 100
		switch {
		case isSideChat:
			rank = 0
		case row.WorkItemKind != "task" && row.LinkType == "work":
			rank = 10
		case row.LinkType == "origin":
			rank = 20
		}
		if row.ArchivedAt.Valid {
			rank += 50
		}
		if rank < bestRank {
			bestRank = rank
			bestRoomID = row.RoomID
		}
	}
	if bestRank == 999 || bestRoomID == "" {
		return "", false, nil
	}
	return bestRoomID, true, nil
}

// ResolveItemBoundRoom resolves the active Room or dedicated Side Chat bound to
// workItemID for agentActorID inside tenantID.
func (s *Service) ResolveItemBoundRoom(
	ctx context.Context,
	tenantID, agentActorID, workItemID string,
) (string, bool, error) {
	if s == nil || s.pool == nil {
		return "", false, ErrNotFound
	}
	return s.resolveItemBoundRoomForAgent(ctx, store.New(s.pool), tenantID, agentActorID, workItemID)
}

// BindThreadToWorkItem binds an existing external conversation link to
// workItemID and routes it to the Work Item's dedicated Room or Side Chat when
// one is bound for the Agent.
func (s *Service) BindThreadToWorkItem(
	ctx context.Context,
	accountID, tenantID, agentActorID, linkID, workItemID string,
) (ConversationLink, error) {
	if s == nil || s.pool == nil {
		return ConversationLink{}, ErrNotFound
	}
	linkID = strings.TrimSpace(linkID)
	workItemID = strings.TrimSpace(workItemID)
	if linkID == "" || workItemID == "" {
		return ConversationLink{}, ErrInvalid
	}
	queries := store.New(s.pool)
	_, err := authorizeHumanWrite(ctx, queries, accountID, tenantID, agentActorID)
	if err != nil {
		return ConversationLink{}, err
	}
	allowed, err := queries.CanAccountAccessWorkItemForRouting(ctx, store.CanAccountAccessWorkItemForRoutingParams{
		TenantID:   tenantID,
		WorkItemID: workItemID,
		AccountID:  accountID,
	})
	if err != nil {
		return ConversationLink{}, err
	}
	if !allowed {
		return ConversationLink{}, ErrNotFound
	}
	return s.bindThreadToWorkItem(ctx, queries, tenantID, agentActorID, linkID, workItemID)
}

// BindThreadToWorkItemForAgent binds a linked external thread to a Work Item
// via Agent CLI (rejected for non-Owner tainted external contexts).
func (s *Service) BindThreadToWorkItemForAgent(
	ctx context.Context,
	authz agentauth.Authorizer,
	token, linkID, workItemID string,
) (ConversationLink, error) {
	if s == nil || s.pool == nil {
		return ConversationLink{}, ErrNotFound
	}
	linkID = strings.TrimSpace(linkID)
	workItemID = strings.TrimSpace(workItemID)
	if linkID == "" || workItemID == "" {
		return ConversationLink{}, ErrInvalid
	}
	auth, err := authz.Authorize(ctx, token, ActionBindExternalThread)
	if err != nil {
		return ConversationLink{}, err
	}
	if err := s.rejectIfExternalNonOwnerContext(ctx, auth); err != nil {
		return ConversationLink{}, err
	}
	return s.bindThreadToWorkItem(ctx, store.New(s.pool), auth.TenantID, auth.AgentActorID, linkID, workItemID)
}

func (s *Service) bindThreadToWorkItem(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID, linkID, workItemID string,
) (ConversationLink, error) {
	if _, err := queries.GetWorkItemForRouting(ctx, store.GetWorkItemForRoutingParams{
		WorkItemID: workItemID,
		TenantID:   tenantID,
	}); errors.Is(err, pgx.ErrNoRows) {
		return ConversationLink{}, ErrNotFound
	} else if err != nil {
		return ConversationLink{}, err
	}
	resolvedRoomID, _, err := s.resolveItemBoundRoomForAgent(ctx, queries, tenantID, agentActorID, workItemID)
	if err != nil {
		return ConversationLink{}, err
	}
	updated, err := queries.BindExternalConversationLinkWorkItem(ctx, store.BindExternalConversationLinkWorkItemParams{
		ID:             linkID,
		TenantID:       tenantID,
		AgentActorID:   agentActorID,
		WorkItemID:     workItemID,
		ResolvedRoomID: resolvedRoomID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ConversationLink{}, ErrNotFound
	}
	if err != nil {
		return ConversationLink{}, err
	}
	return s.linkFromRow(updated), nil
}

func firstWorkItemFilter(workItemIDs ...string) string {
	if len(workItemIDs) == 0 {
		return ""
	}
	return strings.TrimSpace(workItemIDs[0])
}

// resolveExistingLinkTargetRoom prefers the Work Item's dedicated Room or Side
// Chat when an external conversation link is bound to a Work Item, falling back
// to the link's stored room_id.
func (s *Service) resolveExistingLinkTargetRoom(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID string,
	link store.ExternalConversationLink,
) (string, error) {
	if !link.TaskID.Valid || strings.TrimSpace(link.TaskID.String) == "" {
		return link.RoomID, nil
	}
	itemRoomID, found, err := s.resolveItemBoundRoomForAgent(
		ctx, queries, tenantID, agentActorID, link.TaskID.String,
	)
	if err != nil {
		return "", err
	}
	if found {
		return itemRoomID, nil
	}
	return link.RoomID, nil
}
