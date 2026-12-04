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

type timelineBatchLoader interface {
	ListCommentsByIDs(ctx context.Context, workItemID string, ids []string) ([]store.WorkItemComment, error)
	ListActivitiesByIDs(ctx context.Context, workItemID string, ids []string) ([]store.GetWorkItemActivityRow, error)
	ListActorsByIDs(ctx context.Context, tenantID string, actorIDs []string) ([]store.Actor, error)
}

type poolTimelineBatchLoader struct {
	pool    store.DBTX
	queries *store.Queries
}

func (l poolTimelineBatchLoader) ListCommentsByIDs(ctx context.Context, workItemID string, ids []string) ([]store.WorkItemComment, error) {
	const query = `
SELECT id, work_item_id, tenant_id, author_actor_id, body, segments,
       version, deleted_at, created_at, updated_at
FROM work_item_comments
WHERE work_item_id = $1::text
  AND id = ANY($2::text[])
`
	rows, err := l.pool.Query(ctx, query, workItemID, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	comments := make([]store.WorkItemComment, 0, len(ids))
	for rows.Next() {
		var record store.WorkItemComment
		if err := rows.Scan(
			&record.ID,
			&record.WorkItemID,
			&record.TenantID,
			&record.AuthorActorID,
			&record.Body,
			&record.Segments,
			&record.Version,
			&record.DeletedAt,
			&record.CreatedAt,
			&record.UpdatedAt,
		); err != nil {
			return nil, err
		}
		comments = append(comments, record)
	}
	return comments, rows.Err()
}

func (l poolTimelineBatchLoader) ListActivitiesByIDs(ctx context.Context, workItemID string, ids []string) ([]store.GetWorkItemActivityRow, error) {
	const query = `
SELECT id, work_item_id, tenant_id, kind, actor_id, from_state, to_state,
       target_actor_id, comment_id, room_id, details, occurred_at
FROM work_item_activities
WHERE work_item_id = $1::text
  AND id = ANY($2::text[])
`
	rows, err := l.pool.Query(ctx, query, workItemID, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	activities := make([]store.GetWorkItemActivityRow, 0, len(ids))
	for rows.Next() {
		var record store.GetWorkItemActivityRow
		if err := rows.Scan(
			&record.ID,
			&record.WorkItemID,
			&record.TenantID,
			&record.Kind,
			&record.ActorID,
			&record.FromState,
			&record.ToState,
			&record.TargetActorID,
			&record.CommentID,
			&record.RoomID,
			&record.Details,
			&record.OccurredAt,
		); err != nil {
			return nil, err
		}
		activities = append(activities, record)
	}
	return activities, rows.Err()
}

func (l poolTimelineBatchLoader) ListActorsByIDs(ctx context.Context, tenantID string, actorIDs []string) ([]store.Actor, error) {
	return l.queries.ListActorsByTenantIDs(ctx, store.ListActorsByTenantIDsParams{
		TenantID: tenantID,
		ActorIds: actorIDs,
	})
}

// ListTimelineForHuman returns a chronological page of comments and activities
// for a Work Item using batched ANY($2::text[]) lookups instead of per-entry queries.
func (s *Service) ListTimelineForHuman(ctx context.Context, accountID, workItemID, cursor string, limit int32) (TimelinePage, error) {
	if limit < 1 || limit > 200 || len(cursor) > 1024 {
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
	references, err := queries.ListWorkItemTimelineRefs(ctx, store.ListWorkItemTimelineRefsParams{
		WorkItemID: workItemID, HasCursor: cursor != "",
		CursorOccurredAt: pgtype.Timestamptz{Time: cursorTime, Valid: cursor != ""},
		CursorID:         cursorID, PageLimit: limit + 1,
	})
	if err != nil {
		return TimelinePage{}, err
	}
	hasMore := len(references) > int(limit)
	if hasMore {
		references = references[:limit]
	}
	entries, err := assembleTimelineEntries(ctx, poolTimelineBatchLoader{pool: s.pool, queries: queries}, item.TenantID, workItemID, references)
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

	activitiesByID := make(map[string]store.GetWorkItemActivityRow, len(activityIDs))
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
	return entries, nil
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

func activityValue(record store.GetWorkItemActivityRow, actor Actor) (Activity, error) {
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
