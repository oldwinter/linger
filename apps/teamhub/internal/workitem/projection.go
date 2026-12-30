package workitem

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func loadItems(ctx context.Context, queries *store.Queries, records []store.WorkItem) ([]Item, error) {
	return loadItemsForViewerWithScope(ctx, queries, records, "", "")
}

func loadItemForViewer(ctx context.Context, queries *store.Queries, record store.WorkItem, viewerActorID string) (Item, error) {
	items, err := loadItemsForViewerWithScope(ctx, queries, []store.WorkItem{record}, viewerActorID, "")
	if err != nil {
		return Item{}, err
	}
	return items[0], nil
}

func loadItemForAgentViewer(ctx context.Context, queries *store.Queries, record store.WorkItem, agentActorID string) (Item, error) {
	items, err := loadItemsForViewerWithScope(ctx, queries, []store.WorkItem{record}, agentActorID, agentActorID)
	if err != nil {
		return Item{}, err
	}
	return items[0], nil
}

func loadItemsForViewer(ctx context.Context, queries *store.Queries, records []store.WorkItem, viewerActorID string) ([]Item, error) {
	return loadItemsForViewerWithScope(ctx, queries, records, viewerActorID, "")
}

func loadItemsForAgentViewer(ctx context.Context, queries *store.Queries, records []store.WorkItem, agentActorID string) ([]Item, error) {
	return loadItemsForViewerWithScope(ctx, queries, records, agentActorID, agentActorID)
}

func loadItemsForViewerWithScope(ctx context.Context, queries *store.Queries, records []store.WorkItem, viewerActorID, agentViewerActorID string) ([]Item, error) {
	if len(records) == 0 {
		return []Item{}, nil
	}
	workItemIDs := make([]string, 0, len(records))
	actorIDs := map[string]struct{}{}
	goalIDSet := map[string]struct{}{}
	for _, record := range records {
		workItemIDs = append(workItemIDs, record.ID)
		actorIDs[record.CreatedByActorID] = struct{}{}
		actorIDs[record.UpdatedByActorID] = struct{}{}
		if record.GoalID.Valid && record.GoalID.String != "" {
			goalIDSet[record.GoalID.String] = struct{}{}
		}
	}
	references, err := queries.ListWorkItemDescriptionReferencesByItems(ctx, workItemIDs)
	if err != nil {
		return nil, err
	}
	assignments, err := queries.ListWorkItemAssignmentsByItems(ctx, workItemIDs)
	if err != nil {
		return nil, err
	}
	grants, err := queries.ListWorkItemAccessGrantsByItems(ctx, workItemIDs)
	if err != nil {
		return nil, err
	}
	roomLinks, err := queries.ListWorkItemRoomLinksByItems(ctx, workItemIDs)
	if err != nil {
		return nil, err
	}
	automationMap := make(map[string][]ActiveAutomationSummary, len(records))
	if viewerActorID != "" {
		automationRows, err := queries.ListActiveAutomationsForWorkItems(ctx, store.ListActiveAutomationsForWorkItemsParams{
			TenantID:      records[0].TenantID,
			WorkItemIds:   workItemIDs,
			ViewerActorID: viewerActorID,
		})
		if err != nil {
			return nil, err
		}
		for _, row := range automationRows {
			if !row.WorkItemID.Valid || row.WorkItemID.String == "" {
				continue
			}
			summary := ActiveAutomationSummary{
				ID:          row.ID,
				RoomID:      row.RoomID,
				Name:        row.Name,
				CadenceKind: row.CadenceKind.String,
				Enabled:     row.Enabled,
			}
			if row.NextRunAt.Valid {
				next := row.NextRunAt.Time.UTC()
				summary.NextRunAt = &next
			}
			if row.LastFireStatus.Valid {
				st := row.LastFireStatus.String
				summary.LastFireStatus = &st
			}
			automationMap[row.WorkItemID.String] = append(automationMap[row.WorkItemID.String], summary)
		}
	}
	mandates, err := loadMandates(ctx, queries, workItemIDs)
	if err != nil {
		return nil, err
	}
	parentRefs, childRefs, err := loadHierarchySummaries(ctx, queries, records[0].TenantID, records, workItemIDs, viewerActorID, agentViewerActorID)
	if err != nil {
		return nil, err
	}
	goalTitles := map[string]string{}
	if len(goalIDSet) > 0 {
		goalIDs := make([]string, 0, len(goalIDSet))
		for gid := range goalIDSet {
			goalIDs = append(goalIDs, gid)
		}
		goalRows, goalErr := queries.ListPersonalGoalTitlesByIDs(ctx, store.ListPersonalGoalTitlesByIDsParams{
			TenantID: records[0].TenantID,
			GoalIds:  goalIDs,
		})
		if goalErr != nil {
			return nil, goalErr
		}
		for _, g := range goalRows {
			if viewerActorID == "" || g.OwnerActorID == viewerActorID {
				goalTitles[g.ID] = g.Title
			}
		}
	}
	for _, reference := range references {
		actorIDs[reference.ActorID] = struct{}{}
	}
	for _, assignment := range assignments {
		actorIDs[assignment.ActorID] = struct{}{}
		actorIDs[assignment.AssignedByActorID] = struct{}{}
	}
	for _, grant := range grants {
		actorIDs[grant.ActorID] = struct{}{}
		actorIDs[grant.GrantedByActorID] = struct{}{}
	}
	ids := make([]string, 0, len(actorIDs))
	for actorID := range actorIDs {
		ids = append(ids, actorID)
	}
	actors, err := queries.ListActorsByTenantIDs(ctx, store.ListActorsByTenantIDsParams{TenantID: records[0].TenantID, ActorIds: ids})
	if err != nil {
		return nil, err
	}
	actorMap := make(map[string]Actor, len(actors))
	for _, actor := range actors {
		actorMap[actor.ID] = actorValue(actor)
	}
	if len(actorMap) != len(actorIDs) {
		return nil, errors.New("work item projection references a missing actor")
	}
	referenceMap := make(map[string][]Actor, len(records))
	for _, reference := range references {
		referenceMap[reference.WorkItemID] = append(referenceMap[reference.WorkItemID], actorMap[reference.ActorID])
	}
	assignmentMap := make(map[string][]Assignment, len(records))
	for _, assignment := range assignments {
		assignmentMap[assignment.WorkItemID] = append(assignmentMap[assignment.WorkItemID], Assignment{
			Actor: actorMap[assignment.ActorID], AssignedBy: actorMap[assignment.AssignedByActorID],
			AssignedAt: assignment.AssignedAt.Time,
		})
	}
	grantMap := make(map[string][]AccessGrant, len(records))
	for _, grant := range grants {
		grantMap[grant.WorkItemID] = append(grantMap[grant.WorkItemID], AccessGrant{
			Actor: actorMap[grant.ActorID], GrantedBy: actorMap[grant.GrantedByActorID],
			GrantedAt: grant.GrantedAt.Time,
		})
	}
	roomLinkMap := make(map[string][]store.WorkItemRoomLink, len(records))
	for _, link := range roomLinks {
		roomLinkMap[link.WorkItemID] = append(roomLinkMap[link.WorkItemID], link)
	}
	items := make([]Item, 0, len(records))
	for _, record := range records {
		item := Item{
			ID: record.ID, TenantID: record.TenantID, Number: record.Number, Kind: record.Kind,
			Title: record.Title, Description: record.Description, Priority: record.Priority,
			State: record.State, Version: record.Version,
			ExternalLinks:     DecodeExternalLinks(record.ExternalLinks),
			Deliverables:      DecodeDeliverables(record.DeliverablesJson),
			ActiveAutomations: automationMap[record.ID],
			ChildWorkItems:    nonNilHierarchyRefs(childRefs[record.ID]),
			CreatedBy:         actorMap[record.CreatedByActorID], UpdatedBy: actorMap[record.UpdatedByActorID],
			ReferencedActors:     nonNilActors(referenceMap[record.ID]),
			Assignees:            nonNilAssignments(assignmentMap[record.ID]),
			ExplicitAccessGrants: nonNilAccessGrants(grantMap[record.ID]),
			CreatedAt:            record.CreatedAt.Time, UpdatedAt: record.UpdatedAt.Time,
			Mandate: mandates[record.ID],
		}
		if record.Resolution.Valid {
			item.Resolution = &record.Resolution.String
		}
		if record.WaitReason.Valid {
			item.WaitReason = &record.WaitReason.String
		}
		if record.WakeSource.Valid {
			item.WakeSource = &record.WakeSource.String
		}
		if record.SnoozedUntil.Valid {
			snoozedAt := record.SnoozedUntil.Time
			item.SnoozedUntil = &snoozedAt
		}
		if record.ParentWorkItemID.Valid && record.ParentWorkItemID.String != "" {
			parentID := record.ParentWorkItemID.String
			if ref, ok := parentRefs[parentID]; ok {
				item.ParentWorkItemID = &parentID
				item.ParentWorkItem = ref
			} else if viewerActorID == "" {
				item.ParentWorkItemID = &parentID
			}
		}
		if record.WaitingWatchdogNotifiedAt.Valid {
			notifiedAt := record.WaitingWatchdogNotifiedAt.Time
			item.WaitingWatchdogNotifiedAt = &notifiedAt
		}
		if record.ArchivedAt.Valid {
			item.ArchivedAt = &record.ArchivedAt.Time
		}
		if record.GoalID.Valid && record.GoalID.String != "" {
			if title, ok := goalTitles[record.GoalID.String]; ok {
				gid := record.GoalID.String
				item.GoalID = &gid
				if title != "" {
					t := title
					item.GoalTitle = &t
				}
			} else if viewerActorID == "" {
				gid := record.GoalID.String
				item.GoalID = &gid
			}
		}
		if record.TaskExecutionGeneration.Valid {
			item.TaskExecution = &TaskExecutionSummary{
				Generation:             record.TaskExecutionGeneration.Int64,
				Status:                 record.TaskExecutionStatus.String,
				ExecutionRevision:      record.TaskExecutionRevision.Int64,
				ReasonCode:             optionalProjectionText(record.TaskExecutionReasonCode),
				DesiredControl:         record.TaskDesiredControl.String,
				ControlRevision:        record.TaskControlRevision.Int64,
				ControlSettledRevision: record.TaskControlSettledRevision.Int64,
				PendingControl:         record.TaskControlRevision.Int64 > record.TaskControlSettledRevision.Int64,
				ControlOutcome:         optionalProjectionText(record.TaskControlOutcome),
				ExecutionUpdatedAt:     record.TaskExecutionUpdatedAt.Time,
			}
		}
		for _, link := range roomLinkMap[record.ID] {
			roomID := link.RoomID
			switch link.LinkType {
			case "origin":
				item.OriginRoomID = &roomID
				if link.OriginMessageID.Valid {
					messageID := link.OriginMessageID.String
					item.OriginMessageID = &messageID
				}
			case "work":
				item.WorkRoomID = &roomID
			}
		}
		items = append(items, item)
	}
	return items, nil
}

func optionalProjectionText(value pgtype.Text) string {
	if !value.Valid {
		return ""
	}
	return value.String
}

func actorValue(actor store.Actor) Actor {
	return Actor{ID: actor.ID, TenantID: actor.TenantID, Kind: actor.Kind, DisplayName: actor.DisplayName}
}

func nonNilActors(values []Actor) []Actor {
	if values == nil {
		return []Actor{}
	}
	return values
}

func nonNilAssignments(values []Assignment) []Assignment {
	if values == nil {
		return []Assignment{}
	}
	return values
}

func nonNilAccessGrants(values []AccessGrant) []AccessGrant {
	if values == nil {
		return []AccessGrant{}
	}
	return values
}
