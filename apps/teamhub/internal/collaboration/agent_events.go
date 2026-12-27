package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// AgentRoomEventScope scopes authorized Room Event reads and decision-card
// enrichment to the exact authenticated Agent identity, Tenant, Sponsor, and
// optional Task context.
type AgentRoomEventScope struct {
	TenantID       string
	AgentActorID   string
	SponsorActorID string
	AlterEgoTaskID string
}

// AgentRoomEventBaseline captures the committed room_seq watermark, parent Room
// relationship, and the caller's latest room.member.added sequence for one Room
// actively authorized to an Agent.
type AgentRoomEventBaseline struct {
	Watermark     int64
	MemberJoinSeq int64
	ParentRoomID  string
}

// AgentStreamRoomEvent is one persisted Room Event row visible to an active
// Agent member for projection onto GET /api/agent/v1/events/stream.
type AgentStreamRoomEvent struct {
	EventID    string
	TenantID   string
	RoomID     string
	RoomSeq    int64
	EventType  string
	ActorID    string
	ResourceID string
	Payload    json.RawMessage
	OccurredAt time.Time

	// Authorized, sanitized confirmation-card metadata populated for
	// card.changed events ONLY when the card belongs to this exact Agent,
	// Tenant, Sponsor, and Task scope (never exposes raw request params).
	DecisionID          string
	DecisionKind        string
	DecisionStatus      string
	DecisionAction      string
	DecisionSummary     string
	DecisionOutcomeCode string
	DecisionExpiresAt   *time.Time

	// Authorized Work Item state and title populated for work_item.changed
	// events in the authorized Room and Tenant.
	WorkItemState               string
	WorkItemTaskExecutionStatus string
	WorkItemTitle               string
}

type agentEventQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// IsAgentAuthorizedEventRoom reports whether agentActorID is an active member
// of a live, non-deleted Room (or its parent Room for a thread, excluding
// private /btw cabins where the Agent is not a direct member) inside tenantID.
func (s *Service) IsAgentAuthorizedEventRoom(ctx context.Context, tenantID, agentActorID, roomID string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, nil
	}
	return isAgentAuthorizedEventRoom(ctx, s.pool, tenantID, agentActorID, roomID)
}

func isAgentAuthorizedEventRoom(ctx context.Context, q agentEventQuerier, tenantID, agentActorID, roomID string) (bool, error) {
	tenantID = strings.TrimSpace(tenantID)
	agentActorID = strings.TrimSpace(agentActorID)
	roomID = strings.TrimSpace(roomID)
	if q == nil || tenantID == "" || agentActorID == "" || roomID == "" {
		return false, nil
	}
	var allowed bool
	err := q.QueryRow(ctx, `SELECT EXISTS (
  SELECT 1
    FROM rooms r
    JOIN rooms parent
      ON parent.id = collaboration_membership_room_id(r.id)
     AND parent.tenant_id = r.tenant_id
    JOIN active_room_members membership
      ON membership.room_id = parent.id
     AND membership.tenant_id = r.tenant_id
     AND membership.actor_id = $2
   WHERE r.id = $3
     AND r.tenant_id = $1
     AND r.deleted_at IS NULL
     AND r.deletion_started_at IS NULL
     AND parent.deleted_at IS NULL
     AND parent.deletion_started_at IS NULL
     AND (r.side_chat_kind <> 'btw' OR membership.room_id = r.id)
)`, tenantID, agentActorID, roomID).Scan(&allowed)
	if err != nil {
		return false, err
	}
	return allowed, nil
}

// AgentRoomEventWatermark returns the latest committed room_seq for roomID when
// agentActorID is authorized to read that Room in tenantID.
func (s *Service) AgentRoomEventWatermark(ctx context.Context, tenantID, agentActorID, roomID string) (int64, error) {
	if s == nil || s.pool == nil {
		return 0, pgx.ErrNoRows
	}
	return agentRoomEventWatermark(ctx, s.pool, tenantID, agentActorID, roomID)
}

func agentRoomEventWatermark(ctx context.Context, q agentEventQuerier, tenantID, agentActorID, roomID string) (int64, error) {
	tenantID = strings.TrimSpace(tenantID)
	agentActorID = strings.TrimSpace(agentActorID)
	roomID = strings.TrimSpace(roomID)
	if q == nil || tenantID == "" || agentActorID == "" || roomID == "" {
		return 0, pgx.ErrNoRows
	}
	var seq int64
	err := q.QueryRow(ctx, `SELECT coalesce((SELECT max(e.room_seq) FROM room_events e WHERE e.room_id = r.id AND e.tenant_id = r.tenant_id), 0)::bigint
  FROM rooms r
  JOIN rooms parent
    ON parent.id = collaboration_membership_room_id(r.id)
   AND parent.tenant_id = r.tenant_id
  JOIN active_room_members membership
    ON membership.room_id = parent.id
   AND membership.tenant_id = r.tenant_id
   AND membership.actor_id = $2
 WHERE r.id = $3
   AND r.tenant_id = $1
   AND r.deleted_at IS NULL
   AND r.deletion_started_at IS NULL
   AND parent.deleted_at IS NULL
   AND parent.deletion_started_at IS NULL
   AND (r.side_chat_kind <> 'btw' OR membership.room_id = r.id)`, tenantID, agentActorID, roomID).Scan(&seq)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, pgx.ErrNoRows
	}
	if err != nil {
		return 0, err
	}
	return seq, nil
}

// AgentAuthorizedRoomEventWatermarks returns the committed room_seq baseline
// for every live, non-deleted Room inside tenantID that agentActorID is
// actively authorized to read (matching IsAgentAuthorizedEventRoom's membership
// and /btw cabin visibility rules).
func (s *Service) AgentAuthorizedRoomEventWatermarks(ctx context.Context, tenantID, agentActorID string) (map[string]AgentRoomEventBaseline, error) {
	if s == nil || s.pool == nil {
		return map[string]AgentRoomEventBaseline{}, nil
	}
	return agentAuthorizedRoomEventWatermarks(ctx, s.pool, tenantID, agentActorID)
}

func agentAuthorizedRoomEventWatermarks(ctx context.Context, q agentEventQuerier, tenantID, agentActorID string) (map[string]AgentRoomEventBaseline, error) {
	tenantID = strings.TrimSpace(tenantID)
	agentActorID = strings.TrimSpace(agentActorID)
	if q == nil || tenantID == "" || agentActorID == "" {
		return map[string]AgentRoomEventBaseline{}, nil
	}
	rows, err := q.Query(ctx, `WITH authorized_rooms AS (
  SELECT r.id, r.tenant_id, coalesce(r.parent_room_id, '')::text AS parent_room_id
    FROM active_room_members membership
    JOIN rooms r
      ON r.id = membership.room_id
     AND r.tenant_id = membership.tenant_id
   WHERE membership.tenant_id = $1
     AND membership.actor_id = $2
     AND r.deleted_at IS NULL
     AND r.deletion_started_at IS NULL
     AND (
       r.parent_room_id IS NULL
       OR NOT EXISTS (
         SELECT 1
           FROM rooms parent
          WHERE parent.id = r.parent_room_id
            AND parent.tenant_id = r.tenant_id
            AND parent.deleted_at IS NULL
       )
     )
  UNION
  SELECT child.id, child.tenant_id, coalesce(child.parent_room_id, '')::text AS parent_room_id
    FROM active_room_members membership
    JOIN rooms parent
      ON parent.id = membership.room_id
     AND parent.tenant_id = membership.tenant_id
    JOIN rooms child
      ON child.parent_room_id = parent.id
     AND child.tenant_id = parent.tenant_id
   WHERE membership.tenant_id = $1
     AND membership.actor_id = $2
     AND parent.deleted_at IS NULL
     AND parent.deletion_started_at IS NULL
     AND child.deleted_at IS NULL
     AND child.deletion_started_at IS NULL
     AND child.side_chat_kind <> 'btw'
)
SELECT r.id,
       r.parent_room_id,
       coalesce((SELECT max(e.room_seq) FROM room_events e WHERE e.room_id = r.id AND e.tenant_id = r.tenant_id), 0)::bigint AS watermark,
       coalesce((
         SELECT max(e.room_seq)
           FROM room_events e
          WHERE e.room_id = r.id
            AND e.tenant_id = r.tenant_id
            AND e.event_type = 'room.member.added'
            AND e.resource_id = $2
       ), 0)::bigint AS member_join_seq
  FROM authorized_rooms r
 ORDER BY r.id`, tenantID, agentActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	baselines := make(map[string]AgentRoomEventBaseline)
	for rows.Next() {
		var (
			roomID   string
			baseline AgentRoomEventBaseline
		)
		if scanErr := rows.Scan(&roomID, &baseline.ParentRoomID, &baseline.Watermark, &baseline.MemberJoinSeq); scanErr != nil {
			return nil, scanErr
		}
		baselines[roomID] = baseline
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return baselines, nil
}

// ReadAgentRoomEventsThrough reads committed Room Events strictly within
// (afterSeq, throughSeq] for a live Room the Agent is actively authorized to
// read in scope.TenantID, joining strictly scoped decision-card and Work Item
// metadata without exposing raw request parameters or cross-actor cards.
func (s *Service) ReadAgentRoomEventsThrough(
	ctx context.Context,
	scope AgentRoomEventScope,
	roomID string,
	afterSeq, throughSeq int64,
	limit int32,
) ([]AgentStreamRoomEvent, error) {
	if s == nil || s.pool == nil {
		return nil, nil
	}
	return readAgentRoomEventsThrough(ctx, s.pool, scope, roomID, afterSeq, throughSeq, limit)
}

func readAgentRoomEventsThrough(
	ctx context.Context,
	q agentEventQuerier,
	scope AgentRoomEventScope,
	roomID string,
	afterSeq, throughSeq int64,
	limit int32,
) ([]AgentStreamRoomEvent, error) {
	tenantID := strings.TrimSpace(scope.TenantID)
	agentActorID := strings.TrimSpace(scope.AgentActorID)
	sponsorActorID := strings.TrimSpace(scope.SponsorActorID)
	alterEgoTaskID := strings.TrimSpace(scope.AlterEgoTaskID)
	roomID = strings.TrimSpace(roomID)
	if q == nil || tenantID == "" || agentActorID == "" || roomID == "" || throughSeq <= afterSeq || limit <= 0 {
		return nil, nil
	}
	if limit > 500 {
		limit = 500
	}
	rows, err := q.Query(ctx, `SELECT e.event_id, e.tenant_id, e.room_id, e.room_seq,
       e.event_type, e.actor_id, e.resource_id, e.payload, e.occurred_at,
       coalesce(d.id, '')::text AS decision_id,
       coalesce(d.kind, '')::text AS decision_kind,
       coalesce(d.status, '')::text AS decision_status,
       coalesce(
         nullif(d.view->>'action_code', ''),
         nullif(d.request->>'action_code', ''),
         d.kind,
         ''
       )::text AS decision_action,
       coalesce(
         nullif(d.result->>'outcome', ''),
         nullif(d.view->>'target_summary', ''),
         nullif(d.view->>'title', ''),
         nullif(d.view->>'prompt', ''),
         ''
       )::text AS decision_summary,
       coalesce(d.result->>'outcome_code', '')::text AS decision_outcome_code,
       d.expires_at AS decision_expires_at,
       coalesce(wi.state, '')::text AS work_item_state,
       coalesce(wi.task_execution_status, '')::text AS work_item_task_execution_status,
       coalesce(wi.title, '')::text AS work_item_title
  FROM room_events e
  JOIN rooms r ON r.id = e.room_id AND r.tenant_id = e.tenant_id
  JOIN rooms parent
    ON parent.id = collaboration_membership_room_id(r.id)
   AND parent.tenant_id = r.tenant_id
  JOIN active_room_members membership
    ON membership.room_id = parent.id
   AND membership.tenant_id = r.tenant_id
   AND membership.actor_id = $2
  LEFT JOIN decisions d
    ON e.event_type = 'card.changed'
   AND d.message_id = e.resource_id
   AND d.tenant_id = e.tenant_id
   AND d.room_id = e.room_id
   AND d.requested_by_actor_id = $2
   AND $7 <> ''
   AND d.decider_actor_id = $7
   AND coalesce(d.alter_ego_task_id, '') = $8
   AND (d.kind <> 'cli_action_confirmation' OR coalesce(d.request->>'sponsor_actor_id', '') = $7)
  LEFT JOIN work_items wi
    ON e.event_type = 'work_item.changed'
   AND wi.id = e.resource_id
   AND wi.tenant_id = e.tenant_id
 WHERE e.tenant_id = $1
   AND e.room_id = $3
   AND r.deleted_at IS NULL
   AND r.deletion_started_at IS NULL
   AND parent.deleted_at IS NULL
   AND parent.deletion_started_at IS NULL
   AND (r.side_chat_kind <> 'btw' OR membership.room_id = r.id)
   AND e.room_seq > $4
   AND e.room_seq <= $5
 ORDER BY e.room_seq
 LIMIT $6`, tenantID, agentActorID, roomID, afterSeq, throughSeq, limit, sponsorActorID, alterEgoTaskID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	events := make([]AgentStreamRoomEvent, 0, min(int(limit), 32))
	for rows.Next() {
		var (
			item              AgentStreamRoomEvent
			payload           []byte
			occurredAt        pgtype.Timestamptz
			decisionExpiresAt pgtype.Timestamptz
		)
		if scanErr := rows.Scan(
			&item.EventID,
			&item.TenantID,
			&item.RoomID,
			&item.RoomSeq,
			&item.EventType,
			&item.ActorID,
			&item.ResourceID,
			&payload,
			&occurredAt,
			&item.DecisionID,
			&item.DecisionKind,
			&item.DecisionStatus,
			&item.DecisionAction,
			&item.DecisionSummary,
			&item.DecisionOutcomeCode,
			&decisionExpiresAt,
			&item.WorkItemState,
			&item.WorkItemTaskExecutionStatus,
			&item.WorkItemTitle,
		); scanErr != nil {
			return nil, scanErr
		}
		if len(payload) > 0 {
			item.Payload = append(json.RawMessage(nil), payload...)
		}
		if occurredAt.Valid {
			item.OccurredAt = occurredAt.Time.UTC()
		}
		if decisionExpiresAt.Valid {
			ts := decisionExpiresAt.Time.UTC()
			item.DecisionExpiresAt = &ts
		}
		events = append(events, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return events, nil
}
