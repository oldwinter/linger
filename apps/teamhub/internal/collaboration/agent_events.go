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

// ReadAgentRoomEventsThrough reads committed Room Events strictly within
// (afterSeq, throughSeq] for a live Room the Agent is actively authorized to
// read in tenantID.
func (s *Service) ReadAgentRoomEventsThrough(
	ctx context.Context,
	tenantID, agentActorID, roomID string,
	afterSeq, throughSeq int64,
	limit int32,
) ([]AgentStreamRoomEvent, error) {
	if s == nil || s.pool == nil {
		return nil, nil
	}
	return readAgentRoomEventsThrough(ctx, s.pool, tenantID, agentActorID, roomID, afterSeq, throughSeq, limit)
}

func readAgentRoomEventsThrough(
	ctx context.Context,
	q agentEventQuerier,
	tenantID, agentActorID, roomID string,
	afterSeq, throughSeq int64,
	limit int32,
) ([]AgentStreamRoomEvent, error) {
	tenantID = strings.TrimSpace(tenantID)
	agentActorID = strings.TrimSpace(agentActorID)
	roomID = strings.TrimSpace(roomID)
	if q == nil || tenantID == "" || agentActorID == "" || roomID == "" || throughSeq <= afterSeq || limit <= 0 {
		return nil, nil
	}
	if limit > 500 {
		limit = 500
	}
	rows, err := q.Query(ctx, `SELECT e.event_id, e.tenant_id, e.room_id, e.room_seq,
       e.event_type, e.actor_id, e.resource_id, e.payload, e.occurred_at
  FROM room_events e
  JOIN rooms r ON r.id = e.room_id AND r.tenant_id = e.tenant_id
  JOIN rooms parent
    ON parent.id = collaboration_membership_room_id(r.id)
   AND parent.tenant_id = r.tenant_id
  JOIN active_room_members membership
    ON membership.room_id = parent.id
   AND membership.tenant_id = r.tenant_id
   AND membership.actor_id = $2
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
 LIMIT $6`, tenantID, agentActorID, roomID, afterSeq, throughSeq, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	events := make([]AgentStreamRoomEvent, 0, min(int(limit), 32))
	for rows.Next() {
		var (
			item       AgentStreamRoomEvent
			payload    []byte
			occurredAt pgtype.Timestamptz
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
		); scanErr != nil {
			return nil, scanErr
		}
		if len(payload) > 0 {
			item.Payload = append(json.RawMessage(nil), payload...)
		}
		if occurredAt.Valid {
			item.OccurredAt = occurredAt.Time.UTC()
		}
		events = append(events, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return events, nil
}
