package workitem

import (
	"context"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ListForAgent returns a page of Work Items visible to the authenticated Agent.
func (s *Service) ListForAgent(ctx context.Context, agentManagementID string, filter ListFilter) (Page, error) {
	if filter.Limit < 1 || filter.Limit > 200 || len(filter.Cursor) > 512 ||
		containsInvalidText(filter.ParentWorkItemID) || containsInvalidText(filter.WorkRoomID) ||
		!validOptional(filter.Kind, "issue", "task") ||
		!validOptional(filter.State, "open", "in_progress", "waiting", "resolved") {
		return Page{}, ErrInvalid
	}
	cursorTime, cursorID, err := decodePageCursor(filter.Cursor)
	if err != nil {
		return Page{}, ErrInvalid
	}
	queries := store.New(s.pool)
	actor, err := agentActor(ctx, queries, agentManagementID)
	if err != nil {
		return Page{}, err
	}
	records, err := queries.ListWorkItemsForAgent(ctx, store.ListWorkItemsForAgentParams{
		TenantID: actor.TenantID, AgentActorID: actor.ID, StateFilter: filter.State, KindFilter: filter.Kind,
		ParentWorkItemIDFilter: filter.ParentWorkItemID,
		WorkRoomID:             filter.WorkRoomID, IncludeArchived: filter.IncludeArchived, HasCursor: filter.Cursor != "",
		CursorUpdatedAt: pgtype.Timestamptz{Time: cursorTime, Valid: filter.Cursor != ""},
		CursorID:        cursorID, PageLimit: filter.Limit + 1,
	})
	if err != nil {
		return Page{}, err
	}
	hasMore := len(records) > int(filter.Limit)
	if hasMore {
		records = records[:filter.Limit]
	}
	items, err := loadItemsForAgentViewer(ctx, queries, records, actor.ID)
	if err != nil {
		return Page{}, err
	}
	page := Page{Items: items, HasMore: hasMore}
	if hasMore {
		page.NextCursor = encodePageCursor(records[len(records)-1])
	}
	return page, nil
}

func (s *Service) GetForAgent(ctx context.Context, agentManagementID, workItemID string) (Item, error) {
	if containsInvalidText(workItemID) {
		return Item{}, ErrInvalid
	}
	queries := store.New(s.pool)
	actor, err := agentActor(ctx, queries, agentManagementID)
	if err != nil {
		return Item{}, err
	}
	record, err := queries.GetWorkItemForAgent(ctx, store.GetWorkItemForAgentParams{
		ID: workItemID, TenantID: actor.TenantID, AgentActorID: actor.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Item{}, ErrNotFound
	}
	if err != nil {
		return Item{}, err
	}
	return loadItemForAgentViewer(ctx, queries, record, actor.ID)
}

func (s *Service) CreateForAgent(ctx context.Context, agentManagementID, key string, input CreateInput) (Result[Item], error) {
	normalized, err := normalizeCreate(input)
	if err != nil {
		return Result[Item]{}, err
	}
	if normalized.Kind == "task" {
		return Result[Item]{}, ErrUnavailable
	}
	if (normalized.AssigneeActorIDsSet || len(normalized.AssigneeActorIDs) > 0) && normalized.OriginRoomID == "" {
		return Result[Item]{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Result[Item]{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	actor, err := agentActor(ctx, queries, agentManagementID)
	if err != nil {
		return Result[Item]{}, err
	}
	tenantID := actor.TenantID
	operation := "create:" + tenantID
	hash := requestHash(normalized)
	if err := idempotency.Lock(ctx, tx, idempotency.ActorKey(actor.ID, operation, key)); err != nil {
		return Result[Item]{}, err
	}
	if replay, found, err := lookupReplay[Item](ctx, tx, actor.ID, operation, key, hash); err != nil {
		return Result[Item]{}, err
	} else if found {
		return replay, commitResult(ctx, tx, replay)
	}
	result, err := createAgentItem(ctx, queries, actor, normalized, nil)
	if err != nil {
		return Result[Item]{}, err
	}
	if err := createReplay(ctx, tx, actor.ID, operation, key, hash, result.Value.ID, http.StatusCreated, result.Value); err != nil {
		return Result[Item]{}, err
	}
	return result, commitResult(ctx, tx, result)
}

// CreateForAgentInTx creates a Work Item for the Agent in the caller's
// transaction and records the Mandate it acts under with it, before its Room
// Events. The caller owns idempotency.
func CreateForAgentInTx(ctx context.Context, tx pgx.Tx, agentManagementID string, input CreateInput, mandate Mandate) (Item, error) {
	normalized, err := normalizeCreate(input)
	if err != nil {
		return Item{}, err
	}
	if normalized.Kind == "task" {
		return Item{}, ErrUnavailable
	}
	queries := store.New(tx)
	actor, err := agentActor(ctx, queries, agentManagementID)
	if err != nil {
		return Item{}, err
	}
	result, err := createAgentItem(ctx, queries, actor, normalized, &mandate)
	return result.Value, err
}

func createAgentItem(ctx context.Context, queries *store.Queries, actor store.Actor, normalized CreateInput, mandate *Mandate) (Result[Item], error) {
	tenantID := actor.TenantID
	if normalized.ParentWorkItemID != "" {
		if err := queries.LockWorkItemHierarchy(ctx, tenantID); err != nil {
			return Result[Item]{}, err
		}
	}
	if normalized.OriginRoomID != "" {
		if err := roomcreation.LockMembership(ctx, queries, normalized.OriginRoomID); err != nil {
			return Result[Item]{}, err
		}
	}
	if err := validateOriginLink(ctx, queries, tenantID, actor.ID, normalized); err != nil {
		return Result[Item]{}, err
	}
	if _, err := resolveActors(ctx, queries, tenantID, normalized.ReferencedActorIDs); err != nil {
		return Result[Item]{}, err
	}
	if _, err := resolveAgentCreateAssignees(ctx, queries, tenantID, normalized); err != nil {
		return Result[Item]{}, err
	}
	record, err := insertWorkItemInTx(ctx, queries, actor, normalized)
	if err != nil {
		return Result[Item]{}, err
	}
	if err := createOriginLink(ctx, queries, record, actor.ID, normalized); err != nil {
		return Result[Item]{}, err
	}
	if err := createDescriptionReferences(ctx, queries, record, normalized.ReferencedActorIDs); err != nil {
		return Result[Item]{}, err
	}
	for _, actorID := range normalized.AssigneeActorIDs {
		if _, err := queries.CreateWorkItemAssignment(ctx, store.CreateWorkItemAssignmentParams{
			WorkItemID: record.ID, TenantID: tenantID, ActorID: actorID, AssignedByActorID: actor.ID,
		}); err != nil {
			return Result[Item]{}, err
		}
	}
	if err := createActivity(ctx, queries, record.ID, tenantID, "created", actor.ID, "", "", ""); err != nil {
		return Result[Item]{}, err
	}
	if mandate != nil {
		if err := RecordMandateInTx(ctx, queries, record.ID, tenantID, actor.ID, *mandate); err != nil {
			return Result[Item]{}, err
		}
	}
	item, err := loadItemForAgentViewer(ctx, queries, record, actor.ID)
	if err != nil {
		return Result[Item]{}, err
	}
	result := Result[Item]{Value: item}
	if result.Value.OriginRoomID != nil {
		if err := appendChangedEvents(ctx, queries, result.Value, actor.ID); err != nil {
			return Result[Item]{}, err
		}
	}
	return result, nil
}

func resolveAgentCreateAssignees(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	input CreateInput,
) (map[string]store.Actor, error) {
	actors := make(map[string]store.Actor, len(input.AssigneeActorIDs))
	for _, actorID := range input.AssigneeActorIDs {
		actor, err := queries.GetRoomActorMember(ctx, store.GetRoomActorMemberParams{
			RoomID:  input.OriginRoomID,
			ActorID: actorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		if err != nil {
			return nil, err
		}
		if actor.TenantID != tenantID {
			return nil, ErrNotFound
		}
		if actor.Kind == "agent" {
			if err := requireActiveAgent(ctx, queries, tenantID, actor.ID); err != nil {
				return nil, err
			}
		}
		actors[actorID] = actor
	}
	return actors, nil
}

// UpdateForAgent updates mutable metadata, parent linkage, external links, and
// deliverables on an assigned Work Item on behalf of an Agent.
func (s *Service) UpdateForAgent(
	ctx context.Context,
	agentManagementID, workItemID, key string,
	input UpdateInput,
) (Result[Item], error) {
	if containsInvalidText(workItemID) {
		return Result[Item]{}, ErrInvalid
	}
	normalized, err := normalizeUpdate(input)
	if err != nil {
		return Result[Item]{}, err
	}
	command, err := s.beginAgentCommentCommandWithOptions(ctx, agentManagementID, workItemID, normalized.touchesHierarchy())
	if err != nil {
		return Result[Item]{}, err
	}
	defer command.tx.Rollback(ctx)
	operation := "update:" + workItemID
	hash := requestHash(normalized)
	if err := idempotency.Lock(ctx, command.tx, idempotency.ActorKey(command.actor.ID, operation, key)); err != nil {
		return Result[Item]{}, err
	}
	if replay, found, err := lookupReplay[Item](ctx, command.tx, command.actor.ID, operation, key, hash); err != nil {
		return Result[Item]{}, err
	} else if found {
		return replay, commitResult(ctx, command.tx, replay)
	}
	if err := lockDeliveryScope(ctx, command.tx, command.queries, command.item); err != nil {
		return Result[Item]{}, err
	}
	assigned, err := command.queries.IsWorkItemAssignedToActor(ctx, store.IsWorkItemAssignedToActorParams{
		WorkItemID: workItemID, ActorID: command.actor.ID,
	})
	if err != nil {
		return Result[Item]{}, err
	}
	if !assigned && command.item.CreatedByActorID != command.actor.ID {
		return Result[Item]{}, ErrForbidden
	}
	if command.item.Version != normalized.ExpectedVersion {
		return Result[Item]{}, ErrConflict
	}
	record, err := applyWorkItemMetadataUpdateInTx(ctx, command.queries, command.item, command.actor, normalized, false)
	if err != nil {
		return Result[Item]{}, err
	}
	if err := createActivity(ctx, command.queries, record.ID, record.TenantID, "metadata_updated", command.actor.ID, "", "", ""); err != nil {
		return Result[Item]{}, err
	}
	result, err := itemCommandResult(ctx, command.queries, record, command.actor)
	if err != nil {
		return Result[Item]{}, err
	}
	if err := createReplay(ctx, command.tx, command.actor.ID, operation, key, hash, workItemID, http.StatusOK, result.Value); err != nil {
		return Result[Item]{}, err
	}
	return result, commitResult(ctx, command.tx, result)
}

// TransitionForAgent transitions an assigned Work Item's lifecycle state on behalf of an Agent.
func (s *Service) TransitionForAgent(ctx context.Context, agentManagementID, workItemID, key string, input TransitionInput) (Result[Item], error) {
	if containsInvalidText(workItemID) {
		return Result[Item]{}, ErrInvalid
	}
	normalized, err := normalizeTransition(input)
	if err != nil {
		return Result[Item]{}, err
	}
	command, err := s.beginAgentCommentCommand(ctx, agentManagementID, workItemID)
	if err != nil {
		return Result[Item]{}, err
	}
	defer command.tx.Rollback(ctx)
	operation := "transition:" + workItemID
	hash := requestHash(normalized)
	if err := idempotency.Lock(ctx, command.tx, idempotency.ActorKey(command.actor.ID, operation, key)); err != nil {
		return Result[Item]{}, err
	}
	if replay, found, err := lookupReplay[Item](ctx, command.tx, command.actor.ID, operation, key, hash); err != nil {
		return Result[Item]{}, err
	} else if found {
		return replay, commitResult(ctx, command.tx, replay)
	}
	if err := lockDeliveryScope(ctx, command.tx, command.queries, command.item); err != nil {
		return Result[Item]{}, err
	}
	assigned, err := command.queries.IsWorkItemAssignedToActor(ctx, store.IsWorkItemAssignedToActorParams{
		WorkItemID: workItemID, ActorID: command.actor.ID,
	})
	if err != nil {
		return Result[Item]{}, err
	}
	if !assigned {
		return Result[Item]{}, ErrForbidden
	}
	if command.item.Version != normalized.ExpectedVersion {
		return Result[Item]{}, ErrConflict
	}
	if err := requireAcceptance(ctx, command.queries, command.item, normalized); err != nil {
		return Result[Item]{}, err
	}
	closeBlockers, err := enforceTransitionCloseGuardInTx(ctx, command.queries, command.item, command.actor.ID, normalized, false)
	if err != nil {
		return Result[Item]{}, err
	}
	record, err := applyWorkItemTransitionInTx(ctx, command.tx, command.queries, command.item, command.actor, normalized, closeBlockers, false)
	if err != nil {
		return Result[Item]{}, err
	}
	result, err := itemCommandResult(ctx, command.queries, record, command.actor)
	if err != nil {
		return Result[Item]{}, err
	}
	if err := createReplay(ctx, command.tx, command.actor.ID, operation, key, hash, workItemID, http.StatusOK, result.Value); err != nil {
		return Result[Item]{}, err
	}
	return result, commitResult(ctx, command.tx, result)
}

func createDescriptionReferences(ctx context.Context, queries *store.Queries, item store.WorkItem, orderedActorIDs []string) error {
	for ordinal, actorID := range orderedActorIDs {
		if err := queries.CreateWorkItemDescriptionReference(ctx, store.CreateWorkItemDescriptionReferenceParams{
			WorkItemID: item.ID, TenantID: item.TenantID, ActorID: actorID, Ordinal: int32(ordinal),
		}); err != nil {
			return err
		}
	}
	return nil
}

func agentActor(ctx context.Context, queries *store.Queries, agentManagementID string) (store.Actor, error) {
	actor, err := queries.GetActiveWorkItemAgentAuthority(ctx, agentManagementID)
	if errors.Is(err, pgx.ErrNoRows) {
		return store.Actor{}, ErrNotFound
	}
	return actor, err
}
