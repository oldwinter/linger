package workitem

import (
	"context"
	"encoding/json"
	"errors"
	"sort"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	timelineBlockingChildIDsKey      = "blocking_child_work_item_ids"
	timelineRedactedBlockingCountKey = "redacted_blocking_child_count"
)

type timelineBatchLoader interface {
	ListCommentsByIDs(ctx context.Context, workItemID string, ids []string) ([]store.WorkItemComment, error)
	ListActivitiesByIDs(ctx context.Context, workItemID string, ids []string) ([]store.WorkItemActivity, error)
	ListActorsByIDs(ctx context.Context, tenantID string, actorIDs []string) ([]store.Actor, error)
}

type timelineChildVisibilityLoader interface {
	ListVisibleWorkItemIDs(ctx context.Context, tenantID string, workItemIDs []string, viewer store.Actor) (map[string]struct{}, error)
}

type storeTimelineBatchLoader struct {
	queries *store.Queries
}

func (l storeTimelineBatchLoader) ListCommentsByIDs(ctx context.Context, workItemID string, ids []string) ([]store.WorkItemComment, error) {
	return l.queries.ListWorkItemCommentsByIDs(ctx, store.ListWorkItemCommentsByIDsParams{
		WorkItemID: workItemID,
		CommentIds: ids,
	})
}

func (l storeTimelineBatchLoader) ListActivitiesByIDs(ctx context.Context, workItemID string, ids []string) ([]store.WorkItemActivity, error) {
	return l.queries.ListWorkItemActivitiesByIDs(ctx, store.ListWorkItemActivitiesByIDsParams{
		WorkItemID:  workItemID,
		ActivityIds: ids,
	})
}

func (l storeTimelineBatchLoader) ListActorsByIDs(ctx context.Context, tenantID string, actorIDs []string) ([]store.Actor, error) {
	return l.queries.ListActorsByTenantIDs(ctx, store.ListActorsByTenantIDsParams{
		TenantID: tenantID,
		ActorIds: actorIDs,
	})
}

func (l storeTimelineBatchLoader) ListVisibleWorkItemIDs(
	ctx context.Context,
	tenantID string,
	workItemIDs []string,
	viewer store.Actor,
) (map[string]struct{}, error) {
	return visibleCloseGuardChildIDs(ctx, l.queries, tenantID, workItemIDs, viewer)
}

// ListTimelineForHuman returns a chronological page of comments and activities
// for a Work Item using batched ANY($2::text[]) lookups instead of per-entry queries.
func (s *Service) ListTimelineForHuman(ctx context.Context, accountID, workItemID, cursor string, limit int32) (TimelinePage, error) {
	if containsInvalidText(workItemID) || limit < 1 || limit > 200 || len(cursor) > 1024 {
		return TimelinePage{}, ErrInvalid
	}
	cursorTime, cursorID, err := decodePageCursor(cursor)
	if err != nil {
		return TimelinePage{}, ErrInvalid
	}
	queries := store.New(s.pool)
	item, err := queries.GetWorkItemForHuman(ctx, store.GetWorkItemForHumanParams{ID: workItemID, AccountID: accountID})
	if errors.Is(err, pgx.ErrNoRows) {
		return TimelinePage{}, ErrNotFound
	}
	if err != nil {
		return TimelinePage{}, err
	}
	viewer, err := humanActor(ctx, queries, accountID, item.TenantID)
	if err != nil {
		return TimelinePage{}, err
	}
	return listTimelineForViewer(
		ctx,
		queries,
		item.TenantID,
		workItemID,
		cursor,
		pgtype.Timestamptz{Time: cursorTime, Valid: cursor != ""},
		cursorID,
		limit,
		viewer,
	)
}

// ListTimelineForAgent returns a chronological page of comments and activities
// for a Work Item visible to the authenticated Agent, filtering viewer-scoped
// activity details using batched lookups.
func (s *Service) ListTimelineForAgent(ctx context.Context, agentManagementID, workItemID, cursor string, limit int32) (TimelinePage, error) {
	if containsInvalidText(workItemID) || limit < 1 || limit > 200 || len(cursor) > 1024 {
		return TimelinePage{}, ErrInvalid
	}
	cursorTime, cursorID, err := decodePageCursor(cursor)
	if err != nil {
		return TimelinePage{}, ErrInvalid
	}
	queries := store.New(s.pool)
	viewer, err := agentActor(ctx, queries, agentManagementID)
	if err != nil {
		return TimelinePage{}, err
	}
	item, err := queries.GetWorkItemForAgent(ctx, store.GetWorkItemForAgentParams{
		ID: workItemID, TenantID: viewer.TenantID, AgentActorID: viewer.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return TimelinePage{}, ErrNotFound
	}
	if err != nil {
		return TimelinePage{}, err
	}
	return listTimelineForViewer(
		ctx,
		queries,
		item.TenantID,
		workItemID,
		cursor,
		pgtype.Timestamptz{Time: cursorTime, Valid: cursor != ""},
		cursorID,
		limit,
		viewer,
	)
}

func listTimelineForViewer(
	ctx context.Context,
	queries *store.Queries,
	tenantID, workItemID, cursor string,
	cursorTime pgtype.Timestamptz,
	cursorID string,
	limit int32,
	viewer store.Actor,
) (TimelinePage, error) {
	references, err := queries.ListWorkItemTimelineRefs(ctx, store.ListWorkItemTimelineRefsParams{
		WorkItemID: workItemID, HasCursor: cursor != "",
		CursorOccurredAt: cursorTime,
		CursorID:         cursorID, PageLimit: limit + 1,
	})
	if err != nil {
		return TimelinePage{}, err
	}
	hasMore := len(references) > int(limit)
	if hasMore {
		references = references[:limit]
	}
	entries, err := assembleTimelineEntriesForViewer(
		ctx,
		storeTimelineBatchLoader{queries: queries},
		tenantID,
		workItemID,
		references,
		viewer,
	)
	if err != nil {
		return TimelinePage{}, err
	}
	page := TimelinePage{Items: entries, HasMore: hasMore}
	if hasMore {
		last := references[len(references)-1]
		page.NextCursor = encodePageCursorValue(last.OccurredAt.Time, last.EntryID)
	}
	return page, nil
}

func assembleTimelineEntries(
	ctx context.Context,
	loader timelineBatchLoader,
	tenantID, workItemID string,
	references []store.ListWorkItemTimelineRefsRow,
) ([]TimelineEntry, error) {
	return assembleTimelineEntriesForViewer(ctx, loader, tenantID, workItemID, references, store.Actor{})
}

func assembleTimelineEntriesForViewer(
	ctx context.Context,
	loader timelineBatchLoader,
	tenantID, workItemID string,
	references []store.ListWorkItemTimelineRefsRow,
	viewer store.Actor,
) ([]TimelineEntry, error) {
	if len(references) == 0 {
		return []TimelineEntry{}, nil
	}
	commentIDs := make([]string, 0, len(references))
	activityIDs := make([]string, 0, len(references))
	for _, reference := range references {
		switch reference.EntryType {
		case "comment":
			commentIDs = append(commentIDs, reference.EntryID)
		case "activity":
			activityIDs = append(activityIDs, reference.EntryID)
		default:
			return nil, errors.New("unknown Work Item timeline entry type")
		}
	}

	actorIDSet := make(map[string]struct{}, len(references))
	commentsByID := make(map[string]store.WorkItemComment, len(commentIDs))
	if len(commentIDs) > 0 {
		records, err := loader.ListCommentsByIDs(ctx, workItemID, commentIDs)
		if err != nil {
			return nil, err
		}
		for _, record := range records {
			commentsByID[record.ID] = record
			actorIDSet[record.AuthorActorID] = struct{}{}
		}
	}

	activitiesByID := make(map[string]store.WorkItemActivity, len(activityIDs))
	if len(activityIDs) > 0 {
		records, err := loader.ListActivitiesByIDs(ctx, workItemID, activityIDs)
		if err != nil {
			return nil, err
		}
		for _, record := range records {
			activitiesByID[record.ID] = record
			actorIDSet[record.ActorID] = struct{}{}
		}
	}

	actorMap := make(map[string]Actor, len(actorIDSet))
	if len(actorIDSet) > 0 {
		actorIDs := make([]string, 0, len(actorIDSet))
		for id := range actorIDSet {
			actorIDs = append(actorIDs, id)
		}
		sort.Strings(actorIDs)
		actors, err := loader.ListActorsByIDs(ctx, tenantID, actorIDs)
		if err != nil {
			return nil, err
		}
		for _, actor := range actors {
			actorMap[actor.ID] = actorValue(actor)
		}
		if len(actorMap) != len(actorIDSet) {
			return nil, errors.New("Work Item timeline references a missing actor")
		}
	}

	entries := make([]TimelineEntry, 0, len(references))
	for _, reference := range references {
		switch reference.EntryType {
		case "comment":
			record, ok := commentsByID[reference.EntryID]
			if !ok {
				return nil, pgx.ErrNoRows
			}
			comment, err := commentValue(record, actorMap[record.AuthorActorID])
			if err != nil {
				return nil, err
			}
			entries = append(entries, TimelineEntry{Type: "comment", Comment: &comment})
		case "activity":
			record, ok := activitiesByID[reference.EntryID]
			if !ok {
				return nil, pgx.ErrNoRows
			}
			activity, err := activityValue(record, actorMap[record.ActorID])
			if err != nil {
				return nil, err
			}
			entries = append(entries, TimelineEntry{Type: "activity", Activity: &activity})
		}
	}
	if err := filterTimelineEntriesBlockingChildren(ctx, loader, tenantID, viewer, entries); err != nil {
		return nil, err
	}
	return entries, nil
}

func filterTimelineEntriesBlockingChildren(
	ctx context.Context,
	loader timelineBatchLoader,
	tenantID string,
	viewer store.Actor,
	entries []TimelineEntry,
) error {
	var hasBlockingField bool
	uniqueChildIDSet := make(map[string]struct{})
	for _, entry := range entries {
		if entry.Type != "activity" || entry.Activity == nil {
			continue
		}
		childIDs, present := extractBlockingChildWorkItemIDs(entry.Activity.Details)
		if !present {
			continue
		}
		hasBlockingField = true
		for _, id := range childIDs {
			uniqueChildIDSet[id] = struct{}{}
		}
	}
	if !hasBlockingField {
		return nil
	}

	var visibleIDs map[string]struct{}
	if len(uniqueChildIDSet) > 0 && viewer.ID != "" && (viewer.Kind == "human" || viewer.Kind == "agent") {
		if visLoader, ok := loader.(timelineChildVisibilityLoader); ok {
			uniqueChildIDs := make([]string, 0, len(uniqueChildIDSet))
			for id := range uniqueChildIDSet {
				uniqueChildIDs = append(uniqueChildIDs, id)
			}
			sort.Strings(uniqueChildIDs)
			var err error
			visibleIDs, err = visLoader.ListVisibleWorkItemIDs(ctx, tenantID, uniqueChildIDs, viewer)
			if err != nil {
				return err
			}
		}
	}

	for i := range entries {
		if entries[i].Type != "activity" || entries[i].Activity == nil {
			continue
		}
		if _, present := entries[i].Activity.Details[timelineBlockingChildIDsKey]; !present {
			continue
		}
		entries[i].Activity.Details = filterActivityDetailsBlockingChildren(entries[i].Activity.Details, visibleIDs)
	}
	return nil
}

func extractBlockingChildWorkItemIDs(details map[string]any) ([]string, bool) {
	raw, exists := details[timelineBlockingChildIDsKey]
	if !exists {
		return nil, false
	}
	switch typed := raw.(type) {
	case []any:
		ids := make([]string, 0, len(typed))
		for _, item := range typed {
			if id, ok := item.(string); ok && id != "" {
				ids = append(ids, id)
			}
		}
		return ids, true
	case []string:
		ids := make([]string, 0, len(typed))
		for _, id := range typed {
			if id != "" {
				ids = append(ids, id)
			}
		}
		return ids, true
	default:
		return nil, true
	}
}

func filterActivityDetailsBlockingChildren(details map[string]any, visibleIDs map[string]struct{}) map[string]any {
	cloned := make(map[string]any, len(details)+1)
	for k, v := range details {
		cloned[k] = v
	}

	raw := details[timelineBlockingChildIDsKey]
	var kept []string
	var hiddenCount int
	switch typed := raw.(type) {
	case []any:
		kept = make([]string, 0, len(typed))
		for _, item := range typed {
			id, ok := item.(string)
			if ok && id != "" {
				if _, visible := visibleIDs[id]; visible {
					kept = append(kept, id)
					continue
				}
			}
			hiddenCount++
		}
	case []string:
		kept = make([]string, 0, len(typed))
		for _, id := range typed {
			if id != "" {
				if _, visible := visibleIDs[id]; visible {
					kept = append(kept, id)
					continue
				}
			}
			hiddenCount++
		}
	default:
		if raw != nil {
			hiddenCount = 1
		}
	}

	if len(kept) == 0 {
		delete(cloned, timelineBlockingChildIDsKey)
	} else {
		cloned[timelineBlockingChildIDsKey] = kept
	}

	totalRedacted := existingRedactedBlockingChildCount(details) + hiddenCount
	if totalRedacted > 0 {
		cloned[timelineRedactedBlockingCountKey] = totalRedacted
	}
	return cloned
}

func existingRedactedBlockingChildCount(details map[string]any) int {
	raw, ok := details[timelineRedactedBlockingCountKey]
	if !ok || raw == nil {
		return 0
	}
	switch n := raw.(type) {
	case int:
		if n > 0 {
			return n
		}
	case int32:
		if n > 0 {
			return int(n)
		}
	case int64:
		if n > 0 {
			return int(n)
		}
	case float64:
		if n > 0 {
			return int(n)
		}
	case json.Number:
		if parsed, err := n.Int64(); err == nil && parsed > 0 {
			return int(parsed)
		}
	}
	return 0
}

func commentValue(record store.WorkItemComment, author Actor) (Comment, error) {
	var segments []CommentSegment
	if err := json.Unmarshal(record.Segments, &segments); err != nil {
		return Comment{}, err
	}
	if segments == nil {
		segments = []CommentSegment{}
	}
	comment := Comment{
		ID: record.ID, TenantID: record.TenantID, WorkItemID: record.WorkItemID,
		Author: author, Body: record.Body, Segments: segments,
		Version: record.Version, CreatedAt: record.CreatedAt.Time, UpdatedAt: record.UpdatedAt.Time,
	}
	if record.DeletedAt.Valid {
		comment.DeletedAt = &record.DeletedAt.Time
	}
	return comment, nil
}

func activityValue(record store.WorkItemActivity, actor Actor) (Activity, error) {
	details := make(map[string]any)
	if len(record.Details) > 0 {
		if err := json.Unmarshal(record.Details, &details); err != nil {
			return Activity{}, err
		}
	}
	activity := Activity{
		ID: record.ID, WorkItemID: record.WorkItemID, Kind: record.Kind,
		Actor: actor, Details: details, OccurredAt: record.OccurredAt.Time,
	}
	if record.FromState.Valid {
		activity.FromState = &record.FromState.String
	}
	if record.ToState.Valid {
		activity.ToState = &record.ToState.String
	}
	if record.TargetActorID.Valid {
		activity.TargetActorID = &record.TargetActorID.String
	}
	if record.CommentID.Valid {
		activity.CommentID = &record.CommentID.String
	}
	if record.RoomID.Valid {
		activity.RoomID = &record.RoomID.String
	}
	return activity, nil
}
