package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

// AgentBriefScope scopes composite read-only Agent views strictly to the
// authenticated Agent's Tenant, Actor, and optional Task/Room confinement.
type AgentBriefScope struct {
	TenantID       string
	AgentActorID   string
	RoomID         string
	AlterEgoTaskID string
}

// AgentBriefWorkItemRecord is one active Work Item visible to the Agent.
type AgentBriefWorkItemRecord struct {
	ID        string
	RoomID    string
	Title     string
	Status    string
	UpdatedAt time.Time
}

// AgentBriefWorkItemsPage holds bounded active Work Items plus exact total
// count and truncation metadata.
type AgentBriefWorkItemsPage struct {
	Items      []AgentBriefWorkItemRecord
	TotalCount int
	Truncated  bool
}

// AgentBriefFailedRunRecord is one recently failed Agent Run in an authorized Room.
type AgentBriefFailedRunRecord struct {
	RunID        string
	RoomID       string
	Status       string
	ErrorSummary string
	UpdatedAt    time.Time
}

// AgentBriefFailedRunsPage holds bounded failed Runs plus exact total count
// and truncation metadata.
type AgentBriefFailedRunsPage struct {
	Items      []AgentBriefFailedRunRecord
	TotalCount int
	Truncated  bool
}

// AgentCatchupRoomInfo describes an authorized Room targeted by room/catchup.
type AgentCatchupRoomInfo struct {
	ID   string
	Name string
	Kind string
}

// AgentCatchupHighlightRecord is one noise-filtered recent Room message.
type AgentCatchupHighlightRecord struct {
	MessageID         string
	AuthorActorID     string
	AuthorDisplayName string
	AuthorKind        string
	MessageKind       string
	Excerpt           string
	CreatedAt         time.Time
}

// AgentCatchupHighlightsPage holds bounded chronological Room highlights plus
// exact window count and truncation state.
type AgentCatchupHighlightsPage struct {
	Items      []AgentCatchupHighlightRecord
	TotalCount int
	Truncated  bool
}

// AgentCatchupRunRecord is one recent Run summary inside an authorized Room.
type AgentCatchupRunRecord struct {
	RunID        string
	AgentActorID string
	Status       string
	Summary      string
	UpdatedAt    time.Time
}

// ListAgentBriefActiveWorkItems lists active (non-archived, non-resolved) Work
// Items authorized for the authenticated Agent within scope.TenantID.
func (s *Service) ListAgentBriefActiveWorkItems(
	ctx context.Context,
	scope AgentBriefScope,
	limit int,
) (AgentBriefWorkItemsPage, error) {
	if s == nil || s.pool == nil {
		return AgentBriefWorkItemsPage{Items: []AgentBriefWorkItemRecord{}}, nil
	}
	return listAgentBriefActiveWorkItems(ctx, s.pool, scope, limit)
}

func listAgentBriefActiveWorkItems(
	ctx context.Context,
	q agentEventQuerier,
	scope AgentBriefScope,
	limit int,
) (AgentBriefWorkItemsPage, error) {
	empty := AgentBriefWorkItemsPage{Items: []AgentBriefWorkItemRecord{}}
	tenantID := strings.TrimSpace(scope.TenantID)
	agentActorID := strings.TrimSpace(scope.AgentActorID)
	roomID := strings.TrimSpace(scope.RoomID)
	taskID := strings.TrimSpace(scope.AlterEgoTaskID)
	if q == nil || tenantID == "" || agentActorID == "" {
		return empty, nil
	}
	if limit <= 0 {
		limit = 10
	}
	if limit > 25 {
		limit = 25
	}

	rows, err := q.Query(ctx, `SELECT wi.id,
       coalesce((
         SELECT link.room_id
           FROM work_item_room_links link
          WHERE link.work_item_id = wi.id
            AND link.tenant_id = wi.tenant_id
            AND link.link_type IN ('work', 'origin')
          ORDER BY CASE link.link_type WHEN 'work' THEN 0 ELSE 1 END, link.room_id
          LIMIT 1
       ), '')::text AS room_id,
       wi.title,
       wi.state,
       wi.updated_at,
       COUNT(*) OVER()::integer AS total_count
  FROM work_items wi
 WHERE wi.tenant_id = $1
   AND wi.archived_at IS NULL
   AND wi.state IN ('open', 'in_progress', 'waiting')
   AND (
     ($3 <> '' AND (
       wi.id = $4
       OR EXISTS (
         SELECT 1
           FROM work_item_room_links link
           JOIN rooms r ON r.id = link.room_id AND r.tenant_id = wi.tenant_id
           JOIN rooms parent
             ON parent.id = collaboration_membership_room_id(r.id)
            AND parent.tenant_id = r.tenant_id
           JOIN active_room_members membership
             ON membership.room_id = parent.id
            AND membership.tenant_id = r.tenant_id
            AND membership.actor_id = $2
          WHERE link.work_item_id = wi.id
            AND link.tenant_id = wi.tenant_id
            AND link.room_id = $3
            AND link.link_type IN ('origin', 'work')
            AND r.deleted_at IS NULL
            AND r.deletion_started_at IS NULL
            AND parent.parent_room_id IS NULL
            AND parent.deleted_at IS NULL
            AND parent.deletion_started_at IS NULL
            AND (r.side_chat_kind <> 'btw' OR membership.room_id = r.id)`+agentActiveParticipationSQL+`
       )
     ))
     OR ($3 = '' AND (
       wi.created_by_actor_id = $2
       OR EXISTS (
         SELECT 1
           FROM work_item_assignments a
          WHERE a.work_item_id = wi.id
            AND a.tenant_id = wi.tenant_id
            AND a.actor_id = $2
       )
       OR EXISTS (
         SELECT 1
           FROM work_item_access_grants g
          WHERE g.work_item_id = wi.id
            AND g.tenant_id = wi.tenant_id
            AND g.actor_id = $2
       )
       OR EXISTS (
         SELECT 1
           FROM work_item_room_links link
           JOIN rooms r ON r.id = link.room_id AND r.tenant_id = wi.tenant_id
           JOIN rooms parent
             ON parent.id = collaboration_membership_room_id(r.id)
            AND parent.tenant_id = r.tenant_id
           JOIN active_room_members membership
             ON membership.room_id = parent.id
            AND membership.tenant_id = r.tenant_id
            AND membership.actor_id = $2
          WHERE link.work_item_id = wi.id
            AND link.tenant_id = wi.tenant_id
            AND link.link_type IN ('origin', 'work')
            AND r.deleted_at IS NULL
            AND r.deletion_started_at IS NULL
            AND parent.parent_room_id IS NULL
            AND parent.deleted_at IS NULL
            AND parent.deletion_started_at IS NULL
            AND (r.side_chat_kind <> 'btw' OR membership.room_id = r.id)`+agentActiveParticipationSQL+`
       )
     ))
   )
 ORDER BY wi.updated_at DESC, wi.id DESC
 LIMIT $5`,
		tenantID, agentActorID, roomID, taskID, limit,
	)
	if err != nil {
		return empty, err
	}
	defer rows.Close()

	items := make([]AgentBriefWorkItemRecord, 0, min(limit, 16))
	totalCount := 0
	for rows.Next() {
		var (
			item      AgentBriefWorkItemRecord
			updatedAt pgtype.Timestamptz
			rowTotal  int
		)
		if scanErr := rows.Scan(&item.ID, &item.RoomID, &item.Title, &item.Status, &updatedAt, &rowTotal); scanErr != nil {
			return empty, scanErr
		}
		if updatedAt.Valid {
			item.UpdatedAt = updatedAt.Time.UTC()
		}
		if rowTotal > totalCount {
			totalCount = rowTotal
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return empty, err
	}
	if totalCount < len(items) {
		totalCount = len(items)
	}
	return AgentBriefWorkItemsPage{
		Items:      items,
		TotalCount: totalCount,
		Truncated:  totalCount > len(items),
	}, nil
}

// ListAgentBriefFailedRuns lists recent failed Agent Runs within [since, until]
// strictly inside Rooms authorized for the authenticated Agent.
func (s *Service) ListAgentBriefFailedRuns(
	ctx context.Context,
	scope AgentBriefScope,
	since, until time.Time,
	limit int,
) (AgentBriefFailedRunsPage, error) {
	if s == nil || s.pool == nil {
		return AgentBriefFailedRunsPage{Items: []AgentBriefFailedRunRecord{}}, nil
	}
	return listAgentBriefFailedRuns(ctx, s.pool, scope, since, until, limit)
}

func listAgentBriefFailedRuns(
	ctx context.Context,
	q agentEventQuerier,
	scope AgentBriefScope,
	since, until time.Time,
	limit int,
) (AgentBriefFailedRunsPage, error) {
	empty := AgentBriefFailedRunsPage{Items: []AgentBriefFailedRunRecord{}}
	tenantID := strings.TrimSpace(scope.TenantID)
	agentActorID := strings.TrimSpace(scope.AgentActorID)
	roomID := strings.TrimSpace(scope.RoomID)
	if q == nil || tenantID == "" || agentActorID == "" {
		return empty, nil
	}
	if limit <= 0 {
		limit = 10
	}
	if limit > 25 {
		limit = 25
	}

	rows, err := q.Query(ctx, `SELECT run.run_id,
       coalesce(run.status_room_id, context.room_id, '')::text AS room_id,
       run.status,
       run.terminal,
       coalesce(run.visibility_title, '')::text AS visibility_title,
       coalesce(run.finished_at, run.updated_at) AS updated_at,
       COUNT(*) OVER()::integer AS total_count
  FROM agent_local_runs run
  JOIN agent_execution_contexts context
    ON context.context_key = run.context_key
   AND context.tenant_id = $1
  JOIN rooms r
    ON r.id = coalesce(run.status_room_id, context.room_id)
   AND r.tenant_id = context.tenant_id
  JOIN rooms parent
    ON parent.id = collaboration_membership_room_id(r.id)
   AND parent.tenant_id = r.tenant_id
  JOIN active_room_members membership
    ON membership.room_id = parent.id
   AND membership.tenant_id = r.tenant_id
   AND membership.actor_id = $2
 WHERE run.status = 'failed'
   AND coalesce(run.finished_at, run.updated_at) >= $3
   AND coalesce(run.finished_at, run.updated_at) <= $4
   AND ($5 = '' OR r.id = $5)
   AND r.deleted_at IS NULL
   AND r.deletion_started_at IS NULL
   AND parent.parent_room_id IS NULL
   AND parent.deleted_at IS NULL
   AND parent.deletion_started_at IS NULL
   AND (r.side_chat_kind <> 'btw' OR membership.room_id = r.id)`+agentActiveParticipationSQL+`
 ORDER BY coalesce(run.finished_at, run.updated_at) DESC, run.run_id DESC
 LIMIT $6`,
		tenantID, agentActorID, since.UTC(), until.UTC(), roomID, limit,
	)
	if err != nil {
		return empty, err
	}
	defer rows.Close()

	items := make([]AgentBriefFailedRunRecord, 0, min(limit, 16))
	totalCount := 0
	for rows.Next() {
		var (
			item            AgentBriefFailedRunRecord
			terminalJSON    []byte
			visibilityTitle string
			updatedAt       pgtype.Timestamptz
			rowTotal        int
		)
		if scanErr := rows.Scan(
			&item.RunID,
			&item.RoomID,
			&item.Status,
			&terminalJSON,
			&visibilityTitle,
			&updatedAt,
			&rowTotal,
		); scanErr != nil {
			return empty, scanErr
		}
		if updatedAt.Valid {
			item.UpdatedAt = updatedAt.Time.UTC()
		}
		item.ErrorSummary = extractAgentRunSummary(item.Status, terminalJSON, visibilityTitle)
		if rowTotal > totalCount {
			totalCount = rowTotal
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return empty, err
	}
	if totalCount < len(items) {
		totalCount = len(items)
	}
	return AgentBriefFailedRunsPage{
		Items:      items,
		TotalCount: totalCount,
		Truncated:  totalCount > len(items),
	}, nil
}

// GetAgentCatchupRoom verifies caller membership in a live non-deleted Room
// inside tenantID and returns its basic metadata, or pgx.ErrNoRows fail-closed.
func (s *Service) GetAgentCatchupRoom(
	ctx context.Context,
	tenantID, agentActorID, roomID string,
) (AgentCatchupRoomInfo, error) {
	if s == nil || s.pool == nil {
		return AgentCatchupRoomInfo{}, pgx.ErrNoRows
	}
	return getAgentCatchupRoom(ctx, s.pool, tenantID, agentActorID, roomID)
}

func getAgentCatchupRoom(
	ctx context.Context,
	q agentEventQuerier,
	tenantID, agentActorID, roomID string,
) (AgentCatchupRoomInfo, error) {
	tenantID = strings.TrimSpace(tenantID)
	agentActorID = strings.TrimSpace(agentActorID)
	roomID = strings.TrimSpace(roomID)
	if q == nil || tenantID == "" || agentActorID == "" || roomID == "" {
		return AgentCatchupRoomInfo{}, pgx.ErrNoRows
	}
	var (
		info     AgentCatchupRoomInfo
		isDirect bool
		isThread bool
	)
	err := q.QueryRow(ctx, `SELECT r.id,
       coalesce(r.name, '')::text AS name,
       (r.direct_human_actor_id IS NOT NULL OR r.direct_agent_actor_id IS NOT NULL)::boolean AS is_direct,
       (r.parent_room_id IS NOT NULL)::boolean AS is_thread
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
   AND parent.parent_room_id IS NULL
   AND parent.deleted_at IS NULL
   AND parent.deletion_started_at IS NULL
   AND (r.side_chat_kind <> 'btw' OR membership.room_id = r.id)`+agentActiveParticipationSQL,
		tenantID, agentActorID, roomID,
	).Scan(&info.ID, &info.Name, &isDirect, &isThread)
	if errors.Is(err, pgx.ErrNoRows) {
		return AgentCatchupRoomInfo{}, pgx.ErrNoRows
	}
	if err != nil {
		return AgentCatchupRoomInfo{}, err
	}
	switch {
	case isDirect:
		info.Kind = "direct"
	case isThread:
		info.Kind = "thread"
	default:
		info.Kind = "room"
	}
	return info, nil
}

// ListAgentRoomCatchupMessages reads noise-filtered recent messages in an
// authorized Room within [since, until], returning the most recent limit items
// ordered chronologically ascending.
func (s *Service) ListAgentRoomCatchupMessages(
	ctx context.Context,
	tenantID, agentActorID, roomID string,
	since, until time.Time,
	limit int,
) (AgentCatchupHighlightsPage, error) {
	if s == nil || s.pool == nil {
		return AgentCatchupHighlightsPage{Items: []AgentCatchupHighlightRecord{}}, nil
	}
	return listAgentRoomCatchupMessages(ctx, s.pool, tenantID, agentActorID, roomID, since, until, limit)
}

func listAgentRoomCatchupMessages(
	ctx context.Context,
	q agentEventQuerier,
	tenantID, agentActorID, roomID string,
	since, until time.Time,
	limit int,
) (AgentCatchupHighlightsPage, error) {
	empty := AgentCatchupHighlightsPage{Items: []AgentCatchupHighlightRecord{}}
	tenantID = strings.TrimSpace(tenantID)
	agentActorID = strings.TrimSpace(agentActorID)
	roomID = strings.TrimSpace(roomID)
	if q == nil || tenantID == "" || agentActorID == "" || roomID == "" {
		return empty, nil
	}
	if limit <= 0 {
		limit = 30
	}
	if limit > 100 {
		limit = 100
	}

	rows, err := q.Query(ctx, `SELECT m.id,
       m.author_actor_id,
       coalesce(author.display_name, '')::text AS author_display_name,
       coalesce(author.kind, '')::text AS author_kind,
       m.message_kind,
       coalesce(m.body, '')::text AS body,
       coalesce(m.card_title, '')::text AS card_title,
       m.created_at,
       COUNT(*) OVER()::integer AS total_count
  FROM messages m
  JOIN rooms r ON r.id = m.room_id AND r.tenant_id = m.tenant_id
  JOIN rooms parent
    ON parent.id = collaboration_membership_room_id(r.id)
   AND parent.tenant_id = r.tenant_id
  JOIN active_room_members membership
    ON membership.room_id = parent.id
   AND membership.tenant_id = r.tenant_id
   AND membership.actor_id = $2
  JOIN actors author
    ON author.id = m.author_actor_id
   AND author.tenant_id = m.tenant_id
 WHERE m.tenant_id = $1
   AND m.room_id = $3
   AND m.created_at >= $4
   AND m.created_at <= $5
   AND m.message_kind IN ('conversation', 'task_terminal_notice')
   AND NOT EXISTS (
       SELECT 1 FROM agent_runtime_inputs withdrawn
       WHERE withdrawn.source_kind = 'inbox'
         AND withdrawn.source_message_id = m.id
         AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
         AND NOT EXISTS (
             SELECT 1 FROM agent_runtime_inputs remaining
             WHERE remaining.source_kind = 'inbox'
               AND remaining.source_message_id = withdrawn.source_message_id
               AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
         )
   )
   AND (btrim(coalesce(m.body, '')) <> '' OR btrim(coalesce(m.card_title, '')) <> '')
   AND r.deleted_at IS NULL
   AND r.deletion_started_at IS NULL
   AND parent.parent_room_id IS NULL
   AND parent.deleted_at IS NULL
   AND parent.deletion_started_at IS NULL
   AND (r.side_chat_kind <> 'btw' OR membership.room_id = r.id)`+agentActiveParticipationSQL+`
   AND (
     m.room_seq IS NULL
     OR m.room_seq > GREATEST(
       coalesce((
         SELECT f.floor_room_seq
           FROM public.room_membership_event_floors f
          WHERE f.membership_epoch_id = membership.membership_epoch_id
            AND f.room_id = r.id
       ), 0),
       `+anotherMeOwnerFloorForMembershipSQL+`
     )
   )
 ORDER BY m.created_at DESC, m.id DESC
 LIMIT $6`,
		tenantID, agentActorID, roomID, since.UTC(), until.UTC(), limit,
	)
	if err != nil {
		return empty, err
	}
	defer rows.Close()

	items := make([]AgentCatchupHighlightRecord, 0, min(limit, 32))
	totalCount := 0
	for rows.Next() {
		var (
			item      AgentCatchupHighlightRecord
			body      string
			cardTitle string
			createdAt pgtype.Timestamptz
			rowTotal  int
		)
		if scanErr := rows.Scan(
			&item.MessageID,
			&item.AuthorActorID,
			&item.AuthorDisplayName,
			&item.AuthorKind,
			&item.MessageKind,
			&body,
			&cardTitle,
			&createdAt,
			&rowTotal,
		); scanErr != nil {
			return empty, scanErr
		}
		if createdAt.Valid {
			item.CreatedAt = createdAt.Time.UTC()
		}
		excerpt := strings.TrimSpace(body)
		if excerpt == "" {
			excerpt = strings.TrimSpace(cardTitle)
		}
		item.Excerpt = excerpt
		if rowTotal > totalCount {
			totalCount = rowTotal
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return empty, err
	}
	slices.Reverse(items)
	if totalCount < len(items) {
		totalCount = len(items)
	}
	return AgentCatchupHighlightsPage{
		Items:      items,
		TotalCount: totalCount,
		Truncated:  totalCount > len(items),
	}, nil
}

// ListAgentRoomCatchupWorkItems lists active Work Items linked to roomID when
// agentActorID is actively authorized on that Room inside tenantID.
func (s *Service) ListAgentRoomCatchupWorkItems(
	ctx context.Context,
	tenantID, agentActorID, roomID string,
	limit int,
) ([]AgentBriefWorkItemRecord, error) {
	if s == nil || s.pool == nil {
		return []AgentBriefWorkItemRecord{}, nil
	}
	page, err := listAgentBriefActiveWorkItems(ctx, s.pool, AgentBriefScope{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
		RoomID:       roomID,
	}, limit)
	if err != nil {
		return nil, err
	}
	return page.Items, nil
}

// ListAgentRoomCatchupRuns lists recent Agent Runs inside roomID within
// [since, until] when agentActorID is authorized on roomID.
func (s *Service) ListAgentRoomCatchupRuns(
	ctx context.Context,
	tenantID, agentActorID, roomID string,
	since, until time.Time,
	limit int,
) ([]AgentCatchupRunRecord, error) {
	if s == nil || s.pool == nil {
		return []AgentCatchupRunRecord{}, nil
	}
	return listAgentRoomCatchupRuns(ctx, s.pool, tenantID, agentActorID, roomID, since, until, limit)
}

func listAgentRoomCatchupRuns(
	ctx context.Context,
	q agentEventQuerier,
	tenantID, agentActorID, roomID string,
	since, until time.Time,
	limit int,
) ([]AgentCatchupRunRecord, error) {
	tenantID = strings.TrimSpace(tenantID)
	agentActorID = strings.TrimSpace(agentActorID)
	roomID = strings.TrimSpace(roomID)
	if q == nil || tenantID == "" || agentActorID == "" || roomID == "" {
		return []AgentCatchupRunRecord{}, nil
	}
	if limit <= 0 {
		limit = 10
	}
	if limit > 25 {
		limit = 25
	}

	rows, err := q.Query(ctx, `SELECT run.run_id,
       context.agent_actor_id,
       run.status,
       run.terminal,
       coalesce(run.visibility_title, '')::text AS visibility_title,
       coalesce(run.finished_at, run.updated_at) AS updated_at
  FROM agent_local_runs run
  JOIN agent_execution_contexts context
    ON context.context_key = run.context_key
   AND context.tenant_id = $1
  JOIN rooms r
    ON r.id = coalesce(run.status_room_id, context.room_id)
   AND r.tenant_id = context.tenant_id
  JOIN rooms parent
    ON parent.id = collaboration_membership_room_id(r.id)
   AND parent.tenant_id = r.tenant_id
  JOIN active_room_members membership
    ON membership.room_id = parent.id
   AND membership.tenant_id = r.tenant_id
   AND membership.actor_id = $2
 WHERE r.id = $3
   AND coalesce(run.finished_at, run.updated_at) >= $4
   AND coalesce(run.finished_at, run.updated_at) <= $5
   AND r.deleted_at IS NULL
   AND r.deletion_started_at IS NULL
   AND parent.parent_room_id IS NULL
   AND parent.deleted_at IS NULL
   AND parent.deletion_started_at IS NULL
   AND (r.side_chat_kind <> 'btw' OR membership.room_id = r.id)`+agentActiveParticipationSQL+`
 ORDER BY coalesce(run.finished_at, run.updated_at) DESC, run.run_id DESC
 LIMIT $6`,
		tenantID, agentActorID, roomID, since.UTC(), until.UTC(), limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	items := make([]AgentCatchupRunRecord, 0, min(limit, 16))
	for rows.Next() {
		var (
			item            AgentCatchupRunRecord
			terminalJSON    []byte
			visibilityTitle string
			updatedAt       pgtype.Timestamptz
		)
		if scanErr := rows.Scan(
			&item.RunID,
			&item.AgentActorID,
			&item.Status,
			&terminalJSON,
			&visibilityTitle,
			&updatedAt,
		); scanErr != nil {
			return nil, scanErr
		}
		if updatedAt.Valid {
			item.UpdatedAt = updatedAt.Time.UTC()
		}
		item.Summary = extractAgentRunSummary(item.Status, terminalJSON, visibilityTitle)
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return items, nil
}

func extractAgentRunSummary(status string, terminalJSON []byte, visibilityTitle string) string {
	if failure := agentruntimestate.ExtractPublicRuntimeFailure(terminalJSON); failure != nil {
		if detail := strings.TrimSpace(failure.Detail); detail != "" {
			return detail
		}
		if code := strings.TrimSpace(failure.Code); code != "" {
			return code
		}
	}
	if len(terminalJSON) > 0 {
		var terminal struct {
			Reason  string `json:"reason"`
			Error   string `json:"error"`
			Message string `json:"message"`
			Failure struct {
				Detail string `json:"detail"`
				Code   string `json:"code"`
			} `json:"failure"`
		}
		if json.Unmarshal(terminalJSON, &terminal) == nil {
			for _, candidate := range []string{
				terminal.Failure.Detail,
				terminal.Failure.Code,
				terminal.Error,
				terminal.Message,
				terminal.Reason,
			} {
				if trimmed := strings.TrimSpace(candidate); trimmed != "" {
					return trimmed
				}
			}
		}
	}
	if title := strings.TrimSpace(visibilityTitle); title != "" {
		return title
	}
	return strings.TrimSpace(status)
}
