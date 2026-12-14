package workitem

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const maxParentHierarchyDepth = 32

func (u UpdateInput) touchesHierarchy() bool {
	return u.ParentWorkItemID != nil || u.ClearParent
}

// HierarchyRef is a lightweight summary of a parent or child Work Item.
type HierarchyRef struct {
	ID         string  `json:"id"`
	Number     int64   `json:"number"`
	Title      string  `json:"title"`
	State      string  `json:"state"`
	Resolution *string `json:"resolution,omitempty"`
}

func validateParentWorkItemInTx(
	ctx context.Context,
	queries *store.Queries,
	caller store.Actor,
	selfID, parentID string,
) error {
	if parentID == "" {
		return nil
	}
	if containsInvalidText(parentID) {
		return ErrInvalid
	}
	if selfID != "" && parentID == selfID {
		return ErrInvalid
	}
	var parentArchived bool
	switch caller.Kind {
	case "agent":
		parent, err := queries.GetWorkItemForAgent(ctx, store.GetWorkItemForAgentParams{
			ID:           parentID,
			TenantID:     caller.TenantID,
			AgentActorID: caller.ID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		parentArchived = parent.ArchivedAt.Valid
	case "human":
		if !caller.AccountID.Valid || caller.AccountID.String == "" {
			return ErrNotFound
		}
		parent, err := queries.GetWorkItemForHuman(ctx, store.GetWorkItemForHumanParams{
			ID:        parentID,
			AccountID: caller.AccountID.String,
		})
		if errors.Is(err, pgx.ErrNoRows) || parent.TenantID != caller.TenantID {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		parentArchived = parent.ArchivedAt.Valid
	default:
		return ErrForbidden
	}
	if parentArchived {
		return ErrConflict
	}
	ancestors, err := queries.ListWorkItemAncestorIDs(ctx, store.ListWorkItemAncestorIDsParams{
		StartID:  parentID,
		TenantID: caller.TenantID,
	})
	if err != nil {
		return err
	}
	if selfID != "" && slices.Contains(ancestors, selfID) {
		return ErrConflict
	}
	if len(ancestors) >= maxParentHierarchyDepth {
		return ErrConflict
	}
	return nil
}

func resolveUpdatedParentID(
	ctx context.Context,
	queries *store.Queries,
	item store.WorkItem,
	caller store.Actor,
	parentID *string,
	clearParent bool,
) (pgtype.Text, error) {
	if clearParent {
		return pgtype.Text{}, nil
	}
	if parentID == nil {
		return item.ParentWorkItemID, nil
	}
	if err := validateParentWorkItemInTx(ctx, queries, caller, item.ID, *parentID); err != nil {
		return pgtype.Text{}, err
	}
	return optionalText(*parentID), nil
}

func loadHierarchySummaries(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	records []store.WorkItem,
	workItemIDs []string,
	agentViewerActorID string,
) (map[string]*HierarchyRef, map[string][]HierarchyRef, error) {
	parentIDSet := map[string]struct{}{}
	for _, record := range records {
		if record.ParentWorkItemID.Valid && record.ParentWorkItemID.String != "" {
			parentIDSet[record.ParentWorkItemID.String] = struct{}{}
		}
	}
	parentRefs := make(map[string]*HierarchyRef, len(parentIDSet))
	if len(parentIDSet) > 0 {
		parentIDs := make([]string, 0, len(parentIDSet))
		for id := range parentIDSet {
			parentIDs = append(parentIDs, id)
		}
		if agentViewerActorID != "" {
			rows, err := queries.ListVisibleWorkItemSummariesByIDsForAgent(ctx, store.ListVisibleWorkItemSummariesByIDsForAgentParams{
				TenantID:     tenantID,
				WorkItemIds:  parentIDs,
				AgentActorID: agentViewerActorID,
			})
			if err != nil {
				return nil, nil, err
			}
			for _, row := range rows {
				ref := hierarchyRefFromRow(row.ID, row.Number, row.Title, row.State, row.Resolution)
				parentRefs[row.ID] = &ref
			}
		} else {
			rows, err := queries.ListWorkItemSummariesByIDs(ctx, store.ListWorkItemSummariesByIDsParams{
				TenantID:    tenantID,
				WorkItemIds: parentIDs,
			})
			if err != nil {
				return nil, nil, err
			}
			for _, row := range rows {
				ref := hierarchyRefFromRow(row.ID, row.Number, row.Title, row.State, row.Resolution)
				parentRefs[row.ID] = &ref
			}
		}
	}
	childMap := make(map[string][]HierarchyRef, len(records))
	if agentViewerActorID != "" {
		childRows, err := queries.ListVisibleChildWorkItemSummariesByParentsForAgent(ctx, store.ListVisibleChildWorkItemSummariesByParentsForAgentParams{
			TenantID:     tenantID,
			ParentIds:    workItemIDs,
			AgentActorID: agentViewerActorID,
		})
		if err != nil {
			return nil, nil, err
		}
		for _, row := range childRows {
			ref := hierarchyRefFromRow(row.ID, row.Number, row.Title, row.State, row.Resolution)
			childMap[row.ParentWorkItemID] = append(childMap[row.ParentWorkItemID], ref)
		}
		return parentRefs, childMap, nil
	}
	childRows, err := queries.ListChildWorkItemSummariesByParents(ctx, store.ListChildWorkItemSummariesByParentsParams{
		TenantID:  tenantID,
		ParentIds: workItemIDs,
	})
	if err != nil {
		return nil, nil, err
	}
	for _, row := range childRows {
		ref := hierarchyRefFromRow(row.ID, row.Number, row.Title, row.State, row.Resolution)
		childMap[row.ParentWorkItemID] = append(childMap[row.ParentWorkItemID], ref)
	}
	return parentRefs, childMap, nil
}

func hierarchyRefFromRow(id string, number int64, title, state string, resolution pgtype.Text) HierarchyRef {
	ref := HierarchyRef{
		ID:     id,
		Number: number,
		Title:  title,
		State:  state,
	}
	if resolution.Valid {
		val := resolution.String
		ref.Resolution = &val
	}
	return ref
}

func nonNilHierarchyRefs(values []HierarchyRef) []HierarchyRef {
	if values == nil {
		return []HierarchyRef{}
	}
	return values
}
