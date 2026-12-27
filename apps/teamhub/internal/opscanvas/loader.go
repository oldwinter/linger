package opscanvas

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxLoadedRooms       = 250
	maxLoadedAgents      = 200
	maxLoadedTasks       = 200
	maxLoadedAutomations = 200
	recentDoneWindow     = 30 * time.Minute
)

type postgresReader struct {
	pool     *pgxpool.Pool
	needsYou *needsyouinbox.Service
	logger   *slog.Logger
}

func newPostgresReader(pool *pgxpool.Pool, needsYou *needsyouinbox.Service, logger *slog.Logger) *postgresReader {
	return &postgresReader{
		pool:     pool,
		needsYou: needsYou,
		logger:   logger,
	}
}

func (r *postgresReader) warn(msg string, args ...any) {
	if r != nil && r.logger != nil {
		r.logger.Warn(msg, args...)
	}
}

// LoadRawState loads all authorized real tenant entities for the caller using
// bounded parallel queries enforcing room membership, /btw privacy, and tenant
// isolation.
func (r *postgresReader) LoadRawState(ctx context.Context, scope Scope, now time.Time) (RawState, error) {
	if r == nil || r.pool == nil {
		return RawState{}, nil
	}

	rooms, visibleRoomIDs, visibleRoomSet, directRoomAgents, err := r.loadRooms(ctx, scope)
	if err != nil {
		return RawState{}, fmt.Errorf("load ops canvas rooms: %w", err)
	}

	agents, agentIDs, visibleAgentSet, authorizedAgentIDs, err := r.loadAgents(ctx, scope)
	if err != nil {
		return RawState{}, fmt.Errorf("load ops canvas agents: %w", err)
	}

	var (
		tasks       []TaskRecord
		approvals   []ApprovalRecord
		terminals   []TerminalAlertRecord
		automations []AutomationRecord
		runs        []loadedRunRow
		wg          sync.WaitGroup
	)

	wg.Add(4)
	go func() {
		defer wg.Done()
		var loadErr error
		tasks, loadErr = r.loadTasks(ctx, scope, authorizedAgentIDs, visibleRoomSet, now)
		if loadErr != nil {
			r.warn("ops_canvas.load_tasks_failed", "tenant_id", scope.TenantID, "error", loadErr)
		}
	}()
	go func() {
		defer wg.Done()
		var loadErr error
		runs, loadErr = r.loadRecentRuns(ctx, scope, agentIDs, visibleRoomIDs, authorizedAgentIDs, now)
		if loadErr != nil {
			r.warn("ops_canvas.load_runs_failed", "tenant_id", scope.TenantID, "error", loadErr)
		}
	}()
	go func() {
		defer wg.Done()
		var loadErr error
		automations, loadErr = r.loadAutomations(ctx, scope, visibleRoomIDs)
		if loadErr != nil {
			r.warn("ops_canvas.load_automations_failed", "tenant_id", scope.TenantID, "error", loadErr)
		}
	}()
	go func() {
		defer wg.Done()
		if r.needsYou == nil {
			return
		}
		inbox, inboxErr := r.needsYou.GetInbox(ctx, scope.AccountID, scope.TenantID, false, 100)
		if inboxErr != nil {
			if !errors.Is(inboxErr, needsyouinbox.ErrUnavailable) && !errors.Is(inboxErr, needsyouinbox.ErrNotFound) {
				r.warn("ops_canvas.load_needs_you_failed", "tenant_id", scope.TenantID, "error", inboxErr)
			}
			return
		}
		approvals, terminals = extractInboxRecords(inbox, visibleAgentSet, visibleRoomSet, directRoomAgents)
	}()
	wg.Wait()

	attachRunsToEntities(rooms, agents, tasks, runs)

	return RawState{
		Rooms:       rooms,
		Agents:      agents,
		Tasks:       tasks,
		Approvals:   approvals,
		Automations: automations,
		Terminals:   terminals,
	}, nil
}

// NodeSucceeded reports whether a canonical nodeID inside tenantID is in a
// terminal succeeded ("done") state for event-driven queue-after wakeups.
func (r *postgresReader) NodeSucceeded(ctx context.Context, tenantID, nodeID string) (bool, error) {
	if r == nil || r.pool == nil {
		return false, nil
	}
	kind, rawID, ok := strings.Cut(strings.TrimSpace(nodeID), ":")
	if !ok || rawID == "" {
		return false, nil
	}
	switch NodeKind(kind) {
	case NodeKindTask:
		var state, resolution string
		err := r.pool.QueryRow(ctx, `
SELECT state, coalesce(resolution, '')::text
FROM work_items
WHERE tenant_id = $1 AND id = $2`, tenantID, rawID).Scan(&state, &resolution)
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		return state == "resolved" && !strings.EqualFold(resolution, "failed"), nil
	case NodeKindAgent:
		var hasActive bool
		var latestStatus string
		err := r.pool.QueryRow(ctx, nodeSucceededAgentQuery, tenantID, rawID).Scan(&hasActive, &latestStatus)
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		return !hasActive && latestStatus == "succeeded", nil
	case NodeKindAutomation:
		var status string
		err := r.pool.QueryRow(ctx, `
SELECT coalesce(status, '')::text
FROM routine_runs
WHERE tenant_id = $1 AND routine_id = $2
ORDER BY started_at DESC, id DESC
LIMIT 1`, tenantID, rawID).Scan(&status)
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		return status == "succeeded", nil
	default:
		return false, nil
	}
}

// LatestSettledAgentRun returns the most recent local run observed for
// agentActorID inside tenantID alongside live active-run flags for both the
// agent and that run's room, plus all structured source_message_id values
// linked to the run via agent_runtime_inputs / agent_local_run_inputs (zero
// prose parsing).
func (r *postgresReader) LatestSettledAgentRun(ctx context.Context, tenantID, agentActorID string) (SettledAgentRun, error) {
	if r == nil || r.pool == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(agentActorID) == "" {
		return SettledAgentRun{}, nil
	}
	var out SettledAgentRun
	err := r.pool.QueryRow(ctx, latestSettledAgentRunQuery, tenantID, agentActorID).Scan(
		&out.RunID,
		&out.RoomID,
		&out.TaskID,
		&out.Status,
		&out.AgentHasActiveRuns,
		&out.RoomHasActiveRuns,
		&out.SourceMessageIDs,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return SettledAgentRun{}, nil
	}
	if err != nil {
		return SettledAgentRun{}, err
	}
	out.InputsObserved = true
	return out, nil
}

// CountLiveRunningOnTarget queries the current number of actively running
// executions on a handoff target room or agent directly from PostgreSQL so
// Cut-to-Cancel reports honest post-lock downstream execution counts.
func (r *postgresReader) CountLiveRunningOnTarget(ctx context.Context, tenantID string, target HandoffEndpoint) (int, error) {
	if r == nil || r.pool == nil || strings.TrimSpace(tenantID) == "" {
		return 0, nil
	}
	norm := target.Normalize()
	var count int64
	switch norm.Kind {
	case HandoffEndpointKindRoom:
		err := r.pool.QueryRow(ctx, countLiveRunningOnRoomQuery, tenantID, norm.ID).Scan(&count)
		return int(count), err
	case HandoffEndpointKindAgent:
		err := r.pool.QueryRow(ctx, `
SELECT count(*)::bigint
FROM agent_local_runs run
JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
WHERE ctx.tenant_id = $1
  AND ctx.agent_actor_id = $2
  AND run.status = 'running'`,
			tenantID, norm.ID).Scan(&count)
		return int(count), err
	default:
		return 0, nil
	}
}

// nodeSucceededAgentQuery relies on agent_local_runs_check (running/queued runs
// have finished_at IS NULL; terminal runs have finished_at IS NOT NULL) so each
// branch hits its partial index instead of scanning agent_local_runs.
const nodeSucceededAgentQuery = `
WITH agent_contexts AS MATERIALIZED (
    SELECT ctx.context_key
    FROM agent_execution_contexts ctx
    WHERE ctx.tenant_id = $1
      AND ctx.agent_actor_id = $2
),
agent_active_runs AS MATERIALIZED (
    SELECT 1
    FROM agent_contexts ctx
    JOIN agent_local_runs run
      ON run.context_key = ctx.context_key
     AND run.status = 'running'
    UNION ALL
    SELECT 1
    FROM agent_contexts ctx
    JOIN agent_local_runs run
      ON run.context_key = ctx.context_key
     AND run.status = 'queued'
)
SELECT EXISTS (SELECT 1 FROM agent_active_runs)::boolean,
       CASE
           WHEN EXISTS (SELECT 1 FROM agent_active_runs) THEN ''::text
           ELSE coalesce((
               SELECT fin.status
               FROM agent_contexts ctx
               CROSS JOIN LATERAL (
                   SELECT run.run_id,
                          run.status,
                          run.finished_at
                   FROM agent_local_runs run
                   WHERE run.context_key = ctx.context_key
                     AND run.finished_at IS NOT NULL
                   ORDER BY run.finished_at DESC, run.run_id DESC
                   LIMIT 1
               ) fin
               ORDER BY fin.finished_at DESC, fin.run_id DESC
               LIMIT 1
           ), '')::text
       END`

// latestSettledAgentRunQuery splits active (running/queued) and finished runs
// across their partial indexes and probes agent_execution_contexts via primary
// key so every stage avoids sequential scans.
const latestSettledAgentRunQuery = `
WITH agent_contexts AS MATERIALIZED (
    SELECT ctx.context_key,
           ctx.room_id,
           ctx.task_id
    FROM agent_execution_contexts ctx
    WHERE ctx.tenant_id = $1
      AND ctx.agent_actor_id = $2
),
active_runs AS MATERIALIZED (
    SELECT run.run_id,
           run.context_key,
           run.status,
           run.status_room_id,
           coalesce(run.finished_at, run.updated_at, run.created_at) AS sort_at
    FROM agent_local_runs run
    WHERE run.status = 'running'
    UNION ALL
    SELECT run.run_id,
           run.context_key,
           run.status,
           run.status_room_id,
           coalesce(run.finished_at, run.updated_at, run.created_at) AS sort_at
    FROM agent_local_runs run
    WHERE run.status = 'queued'
),
agent_active_runs AS MATERIALIZED (
    SELECT run.run_id,
           run.context_key,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '')::text AS room_id,
           coalesce(ctx.task_id, '')::text AS task_id,
           run.status,
           run.sort_at
    FROM active_runs run
    JOIN agent_contexts ctx ON ctx.context_key = run.context_key
),
latest AS MATERIALIZED (
    SELECT run_id, context_key, room_id, task_id, status
    FROM (
        SELECT run_id, context_key, room_id, task_id, status, sort_at
        FROM agent_active_runs
        UNION ALL
        SELECT fin.run_id,
               ctx.context_key,
               coalesce(NULLIF(fin.status_room_id, ''), NULLIF(ctx.room_id, ''), '')::text AS room_id,
               coalesce(ctx.task_id, '')::text AS task_id,
               fin.status,
               fin.finished_at AS sort_at
        FROM agent_contexts ctx
        CROSS JOIN LATERAL (
            SELECT run.run_id,
                   run.status_room_id,
                   run.status,
                   run.finished_at
            FROM agent_local_runs run
            WHERE run.context_key = ctx.context_key
              AND run.finished_at IS NOT NULL
            ORDER BY run.finished_at DESC, run.run_id DESC
            LIMIT 1
        ) fin
    ) candidates
    ORDER BY sort_at DESC, run_id DESC
    LIMIT 1
)
SELECT coalesce((SELECT run_id FROM latest), '')::text,
       coalesce((SELECT room_id FROM latest), '')::text,
       coalesce((SELECT task_id FROM latest), '')::text,
       coalesce((SELECT status FROM latest), '')::text,
       EXISTS (SELECT 1 FROM agent_active_runs)::boolean,
       CASE
           WHEN coalesce((SELECT room_id FROM latest), '') = '' THEN false
           ELSE (
               EXISTS (
                   SELECT 1
                   FROM agent_active_runs ar
                   WHERE ar.room_id = (SELECT room_id FROM latest)
               )
               OR EXISTS (
                   SELECT 1
                   FROM active_runs run
                   JOIN LATERAL (
                       SELECT 1
                       FROM agent_execution_contexts ctx
                       WHERE ctx.context_key = run.context_key
                         AND ctx.tenant_id = $1
                         AND coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '') = (SELECT room_id FROM latest)
                       LIMIT 1
                   ) matched ON true
                   WHERE run.status_room_id IS NULL
                      OR run.status_room_id = ''
                      OR run.status_room_id = (SELECT room_id FROM latest)
               )
           )
       END,
       coalesce((
           SELECT array_agg(src.source_message_id ORDER BY src.source_message_id)
           FROM (
               SELECT inp.source_message_id
               FROM agent_runtime_inputs inp
               WHERE inp.context_key = (SELECT context_key FROM latest)
                 AND inp.local_run_id = (SELECT run_id FROM latest)
                 AND inp.source_message_id IS NOT NULL
                 AND inp.source_message_id <> ''
               UNION
               SELECT inp.source_message_id
               FROM agent_local_run_inputs link
               JOIN agent_runtime_inputs inp
                 ON inp.context_key = link.context_key
                AND inp.input_id = link.input_id
               WHERE link.run_id = (SELECT run_id FROM latest)
                 AND link.context_key = (SELECT context_key FROM latest)
                 AND inp.source_message_id IS NOT NULL
                 AND inp.source_message_id <> ''
           ) src
       ), '{}'::text[])`

// countLiveRunningOnRoomQuery drives from the running partial index and probes
// agent_execution_contexts by primary key (context_key is unique, so LIMIT 1
// preserves exact cardinality while preventing a hash join full scan).
const countLiveRunningOnRoomQuery = `
SELECT count(*)::bigint
FROM agent_local_runs run
JOIN LATERAL (
    SELECT 1
    FROM agent_execution_contexts ctx
    WHERE ctx.context_key = run.context_key
      AND ctx.tenant_id = $1
      AND coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '') = $2
    LIMIT 1
) matched ON true
WHERE run.status = 'running'
  AND (run.status_room_id IS NULL OR run.status_room_id = '' OR run.status_room_id = $2)`

type loadedRunRow struct {
	RunID           string
	AgentActorID    string
	RoomID          string
	TaskID          string
	Status          string
	VisibilityTitle string
	ErrorMessage    string
	UpdatedAt       time.Time
}

func (r *postgresReader) loadRooms(
	ctx context.Context,
	scope Scope,
) ([]RoomRecord, []string, map[string]struct{}, map[string]string, error) {
	const query = `
SELECT rm.id,
       rm.name,
       coalesce(rm.side_chat_of_room_id, '')::text AS side_chat_of_room_id,
       coalesce(rm.side_chat_kind, '')::text AS side_chat_kind,
       coalesce(rm.direct_agent_actor_id, '')::text AS direct_agent_actor_id,
       coalesce((
           SELECT link.work_item_id
           FROM work_item_room_links link
           WHERE link.tenant_id = rm.tenant_id AND link.room_id = rm.id
           ORDER BY (link.link_type = 'work') DESC, link.created_at ASC
           LIMIT 1
       ), '')::text AS bound_work_item_id,
       (rm.archived_at IS NOT NULL)::boolean AS archived,
       rm.updated_at
FROM rooms rm
JOIN rooms access_room
  ON access_room.id = COALESCE(rm.parent_room_id, rm.id)
 AND access_room.deleted_at IS NULL
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.actor_id = $2
WHERE rm.tenant_id = $1
  AND rm.deleted_at IS NULL
  AND rm.deletion_started_at IS NULL
  AND (
      rm.side_chat_kind <> 'btw'
      OR rm.owner_human_actor_id = $2
  )
ORDER BY rm.updated_at DESC, rm.id ASC
LIMIT $3`

	rows, err := r.pool.Query(ctx, query, scope.TenantID, scope.HumanActorID, maxLoadedRooms)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	defer rows.Close()

	rooms := make([]RoomRecord, 0)
	roomIDs := make([]string, 0)
	roomSet := make(map[string]struct{})
	directRoomAgents := make(map[string]string)

	for rows.Next() {
		var rec RoomRecord
		var updatedAt pgtype.Timestamptz
		if err := rows.Scan(
			&rec.ID,
			&rec.Name,
			&rec.SideChatOfRoomID,
			&rec.SideChatKind,
			&rec.DirectAgentActorID,
			&rec.BoundWorkItemID,
			&rec.Archived,
			&updatedAt,
		); err != nil {
			return nil, nil, nil, nil, err
		}
		if updatedAt.Valid {
			rec.UpdatedAt = updatedAt.Time.UTC()
		}
		rooms = append(rooms, rec)
		roomIDs = append(roomIDs, rec.ID)
		roomSet[rec.ID] = struct{}{}
		if rec.DirectAgentActorID != "" {
			directRoomAgents[rec.ID] = rec.DirectAgentActorID
		}
	}
	return rooms, roomIDs, roomSet, directRoomAgents, rows.Err()
}

func (r *postgresReader) loadAgents(
	ctx context.Context,
	scope Scope,
) ([]AgentRecord, []string, map[string]struct{}, []string, error) {
	const query = `
SELECT reg.actor_id,
       agent.display_name,
       reg.agent_type,
       coalesce(reg.description, '')::text AS description,
       coalesce(reg.computer_id, '')::text AS computer_id,
       coalesce(comp.display_name, '')::text AS computer_name,
       (coalesce(comp.status, '') = 'online')::boolean AS computer_online,
       coalesce(reg.workspace_grant_id, '')::text AS workspace_grant_id,
       coalesce(comp.workspace_grants, '[]'::jsonb) AS workspace_grants,
       coalesce(reg.local_runtime_type, '')::text AS local_runtime_type,
       coalesce(reg.runtime_model, '')::text AS runtime_model,
       reg.updated_at,
       (
           reg.agent_type IN ('general', 'anotherme')
           AND (
               reg.created_by_actor_id = caller.id
               OR reg.user_artifact_owner_actor_id = caller.id
               OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = caller.id)
               OR (reg.agent_type = 'general' AND reg.visibility_scope = 'workspace')
           )
       )::boolean AS authorized_owner
FROM agent_registrations reg
JOIN actors agent
  ON agent.id = reg.actor_id
 AND agent.tenant_id = reg.tenant_id
JOIN actors caller
  ON caller.tenant_id = reg.tenant_id
 AND caller.id = $3
 AND caller.account_id = $2
 AND caller.kind = 'human'
LEFT JOIN runtime_local_computers comp
  ON comp.computer_id = reg.computer_id
 AND comp.status <> 'removed'
WHERE reg.tenant_id = $1
  AND reg.status = 'active'
  AND (
      reg.visibility_scope = 'workspace'
      OR reg.created_by_actor_id = caller.id
      OR (reg.agent_type = 'anotherme' AND reg.represented_human_actor_id = caller.id)
      OR EXISTS (
          SELECT 1
          FROM active_room_members caller_membership
          JOIN active_room_members agent_membership
            ON agent_membership.room_id = caller_membership.room_id
           AND agent_membership.actor_id = reg.actor_id
          WHERE caller_membership.actor_id = caller.id
      )
  )
ORDER BY reg.created_at ASC, reg.actor_id ASC
LIMIT $4`

	rows, err := r.pool.Query(ctx, query, scope.TenantID, scope.AccountID, scope.HumanActorID, maxLoadedAgents)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	defer rows.Close()

	agents := make([]AgentRecord, 0)
	agentIDs := make([]string, 0)
	visibleSet := make(map[string]struct{})
	authorizedIDs := make([]string, 0)

	for rows.Next() {
		var rec AgentRecord
		var grantsJSON []byte
		var updatedAt pgtype.Timestamptz
		var authorized bool
		if err := rows.Scan(
			&rec.ActorID,
			&rec.DisplayName,
			&rec.AgentType,
			&rec.Description,
			&rec.ComputerID,
			&rec.ComputerName,
			&rec.ComputerOnline,
			&rec.WorkspaceGrantID,
			&grantsJSON,
			&rec.LocalRuntimeType,
			&rec.RuntimeModel,
			&updatedAt,
			&authorized,
		); err != nil {
			return nil, nil, nil, nil, err
		}
		if updatedAt.Valid {
			rec.UpdatedAt = updatedAt.Time.UTC()
		}
		rec.WorkspaceLabel = resolveWorkspaceGrantLabel(grantsJSON, rec.WorkspaceGrantID)
		agents = append(agents, rec)
		agentIDs = append(agentIDs, rec.ActorID)
		visibleSet[rec.ActorID] = struct{}{}
		if authorized {
			authorizedIDs = append(authorizedIDs, rec.ActorID)
		}
	}
	return agents, agentIDs, visibleSet, authorizedIDs, rows.Err()
}

func (r *postgresReader) loadTasks(
	ctx context.Context,
	scope Scope,
	authorizedAgentIDs []string,
	visibleRooms map[string]struct{},
	now time.Time,
) ([]TaskRecord, error) {
	recentCutoff := now.Add(-recentDoneWindow)
	query := `
SELECT wi.id,
       wi.number,
       wi.title,
       wi.state,
       coalesce(wi.resolution, '')::text AS resolution,
       coalesce(wi.wait_reason, '')::text AS wait_reason,
       coalesce(wi.task_execution_status, '')::text AS task_execution_status,
       coalesce(wi.task_execution_reason_code, '')::text AS task_execution_reason_code,
       wi.external_links,
       wi.updated_at,
       coalesce(
           (SELECT array_agg(a.actor_id ORDER BY a.assigned_at ASC, a.actor_id ASC)
            FROM work_item_assignments a
            WHERE a.work_item_id = wi.id),
           '{}'::text[]
       ) AS assignee_actor_ids,
       coalesce(
           (SELECT l.room_id FROM work_item_room_links l
            WHERE l.work_item_id = wi.id AND l.link_type = 'origin'
            LIMIT 1),
           ''
       )::text AS origin_room_id,
       coalesce(
           (SELECT l.room_id FROM work_item_room_links l
            WHERE l.work_item_id = wi.id AND l.link_type = 'work'
            LIMIT 1),
           ''
       )::text AS work_room_id,
       coalesce(
           (SELECT g.spec FROM task_execution_generations g
            WHERE g.task_id = wi.id AND g.tenant_id = wi.tenant_id
            ORDER BY g.generation DESC
            LIMIT 1),
           '{}'::jsonb
       ) AS latest_spec
FROM work_items wi
WHERE wi.tenant_id = $1
  AND wi.archived_at IS NULL
  AND (
      wi.state IN ('open', 'in_progress', 'waiting')
      OR (wi.state = 'resolved' AND wi.updated_at >= $3)
  )
  AND ` + taskVisibilitySQL("wi", "$2", "$5") + `
ORDER BY wi.updated_at DESC, wi.id DESC
LIMIT $4`

	rows, err := r.pool.Query(ctx, query, scope.TenantID, scope.HumanActorID, recentCutoff, maxLoadedTasks, nonNilSlice(authorizedAgentIDs))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	tasks := make([]TaskRecord, 0)
	for rows.Next() {
		var rec TaskRecord
		var externalLinksRaw, latestSpecRaw []byte
		var updatedAt pgtype.Timestamptz
		var originRoomID, workRoomID string
		if err := rows.Scan(
			&rec.ID,
			&rec.Number,
			&rec.Title,
			&rec.State,
			&rec.Resolution,
			&rec.WaitReason,
			&rec.ExecutionStatus,
			&rec.ExecutionReasonCode,
			&externalLinksRaw,
			&updatedAt,
			&rec.AssigneeActorIDs,
			&originRoomID,
			&workRoomID,
			&latestSpecRaw,
		); err != nil {
			return nil, err
		}
		if updatedAt.Valid {
			rec.UpdatedAt = updatedAt.Time.UTC()
		}
		if _, ok := visibleRooms[originRoomID]; ok {
			rec.OriginRoomID = originRoomID
		}
		if _, ok := visibleRooms[workRoomID]; ok {
			rec.WorkRoomID = workRoomID
		}
		extractTaskOccupancyMetadata(&rec, workitem.DecodeExternalLinks(externalLinksRaw), latestSpecRaw)
		tasks = append(tasks, rec)
	}
	return tasks, rows.Err()
}

// loadRecentRunsQuery splits active (running/queued) runs, directly indexed
// per-kind contexts, and status_room_id overrides across partial and composite
// indexes. OFFSET 0 fences the per-agent LATERAL context lookups so PostgreSQL
// keeps probing the per-kind partial indexes rather than pulling them up into
// a sequential scan on agent_execution_contexts.
func loadRecentRunsQuery() string {
	taskVis := taskVisibilitySQL("wi", "$4", "$6")
	return `
WITH target_agents AS MATERIALIZED (
    SELECT DISTINCT actor_id
    FROM unnest($2::text[]) AS a(actor_id)
),
visible_meta_contexts AS MATERIALIZED (
    SELECT context.context_key,
           context.agent_actor_id,
           context.room_id,
           context.task_id
    FROM target_agents agt
    CROSS JOIN LATERAL (
        SELECT ctx.context_key,
               ctx.agent_actor_id,
               ctx.room_id,
               ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_kind = 'meta'
          AND ctx.agent_actor_id = agt.actor_id
          AND ctx.room_id IS NOT NULL
          AND ctx.room_id = ANY($3::text[])
          AND ctx.tenant_id = $1
        OFFSET 0
    ) context
),
direct_finished_contexts AS MATERIALIZED (
    SELECT context_key, agent_actor_id, room_id, task_id, 'meta'::text AS branch_kind
    FROM visible_meta_contexts
    UNION ALL
    SELECT context.context_key,
           context.agent_actor_id,
           context.room_id,
           context.task_id,
           'document'::text AS branch_kind
    FROM target_agents agt
    CROSS JOIN LATERAL (
        SELECT ctx.context_key,
               ctx.agent_actor_id,
               ctx.room_id,
               ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_kind = 'document'
          AND ctx.agent_actor_id = agt.actor_id
          AND ctx.tenant_id = $1
        OFFSET 0
    ) context
    WHERE agt.actor_id = ANY($6::text[])
    UNION ALL
    SELECT context.context_key,
           context.agent_actor_id,
           context.room_id,
           context.task_id,
           'alter_ego'::text AS branch_kind
    FROM target_agents agt
    CROSS JOIN LATERAL (
        SELECT ctx.context_key,
               ctx.agent_actor_id,
               ctx.room_id,
               ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_kind = 'alter_ego'
          AND ctx.agent_actor_id = agt.actor_id
          AND ctx.tenant_id = $1
        OFFSET 0
    ) context
),
direct_finished_runs AS MATERIALIZED (
    SELECT run.run_id,
           context.agent_actor_id,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
           coalesce(context.task_id, '')::text AS task_id,
           run.status,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal,
           run.finished_at AS event_at,
           context.branch_kind
    FROM agent_local_runs run
    JOIN direct_finished_contexts context ON context.context_key = run.context_key
    WHERE run.context_key = ANY(ARRAY(SELECT context_key FROM direct_finished_contexts))
      AND run.finished_at IS NOT NULL
      AND run.finished_at >= $5
      AND (
          (context.branch_kind = 'meta' AND (run.status_room_id IS NULL OR run.status_room_id = '' OR run.status_room_id = ANY($3::text[])))
          OR (context.branch_kind <> 'meta' AND (run.status_room_id IS NULL OR run.status_room_id = ''))
      )
),
active_runs AS MATERIALIZED (
    SELECT run.run_id,
           run.context_key,
           run.status_room_id,
           run.status,
           run.visibility_title,
           run.terminal,
           coalesce(run.finished_at, run.updated_at, run.created_at) AS event_at
    FROM agent_local_runs run
    WHERE run.status = 'running'
      AND (run.status_room_id IS NULL OR run.status_room_id = '' OR run.status_room_id = ANY($3::text[]))
    UNION ALL
    SELECT run.run_id,
           run.context_key,
           run.status_room_id,
           run.status,
           run.visibility_title,
           run.terminal,
           coalesce(run.finished_at, run.updated_at, run.created_at) AS event_at
    FROM agent_local_runs run
    WHERE run.status = 'queued'
      AND (run.status_room_id IS NULL OR run.status_room_id = '' OR run.status_room_id = ANY($3::text[]))
)
SELECT run_id,
       agent_actor_id,
       effective_room_id,
       task_id,
       status,
       visibility_title,
       terminal,
       event_at
FROM (
    SELECT run.run_id,
           context.agent_actor_id,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
           coalesce(context.task_id, '')::text AS task_id,
           run.status,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal,
           run.event_at
    FROM active_runs run
    JOIN LATERAL (
        SELECT ctx.agent_actor_id, ctx.room_id, ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_key = run.context_key
          AND ctx.tenant_id = $1
          AND ctx.agent_actor_id = ANY($2::text[])
        LIMIT 1
    ) context ON true
    WHERE (
        (coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') <> ''
         AND coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = ANY($3::text[]))
        OR (
            coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = ''
            AND (
                (coalesce(context.task_id, '') = '' AND context.agent_actor_id = ANY($6::text[]))
                OR (
                    coalesce(context.task_id, '') <> ''
                    AND EXISTS (
                        SELECT 1
                        FROM work_items wi
                        WHERE wi.id = context.task_id
                          AND wi.tenant_id = $1
                          AND wi.archived_at IS NULL
                          AND ` + taskVis + `
                    )
                )
            )
        )
    )
    UNION ALL
    SELECT dfr.run_id,
           dfr.agent_actor_id,
           dfr.effective_room_id,
           dfr.task_id,
           dfr.status,
           dfr.visibility_title,
           dfr.terminal,
           dfr.event_at
    FROM direct_finished_runs dfr
    WHERE dfr.branch_kind <> 'alter_ego'
       OR EXISTS (
            SELECT 1
            FROM work_items wi
            WHERE wi.id = dfr.task_id
              AND wi.tenant_id = $1
              AND wi.archived_at IS NULL
              AND ` + taskVis + `
       )
    UNION ALL
    SELECT run.run_id,
           context.agent_actor_id,
           run.status_room_id::text AS effective_room_id,
           coalesce(context.task_id, '')::text AS task_id,
           run.status,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal,
           run.finished_at AS event_at
    FROM (
        SELECT run.run_id,
               run.context_key,
               run.status_room_id,
               run.status,
               coalesce(run.visibility_title, '')::text AS visibility_title,
               run.terminal,
               run.finished_at
        FROM agent_local_runs run
        WHERE run.status_room_id IS NOT NULL
          AND run.status_room_id <> ''
          AND run.status_room_id = ANY($3::text[])
          AND run.finished_at IS NOT NULL
          AND run.finished_at >= $5
          AND NOT EXISTS (
              SELECT 1
              FROM visible_meta_contexts m
              WHERE m.context_key = run.context_key
          )
    ) run
    JOIN LATERAL (
        SELECT ctx.agent_actor_id, ctx.room_id, ctx.task_id
        FROM agent_execution_contexts ctx
        WHERE ctx.context_key = run.context_key
          AND ctx.tenant_id = $1
          AND ctx.agent_actor_id = ANY($2::text[])
        LIMIT 1
    ) context ON true
) combined
ORDER BY event_at DESC, run_id DESC
LIMIT 400`
}

func (r *postgresReader) loadRecentRuns(
	ctx context.Context,
	scope Scope,
	agentIDs, visibleRoomIDs, authorizedAgentIDs []string,
	now time.Time,
) ([]loadedRunRow, error) {
	if len(agentIDs) == 0 {
		return nil, nil
	}
	cutoff := now.Add(-24 * time.Hour)
	query := loadRecentRunsQuery()

	rows, err := r.pool.Query(
		ctx,
		query,
		scope.TenantID,
		nonNilSlice(agentIDs),
		nonNilSlice(visibleRoomIDs),
		scope.HumanActorID,
		cutoff,
		nonNilSlice(authorizedAgentIDs),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]loadedRunRow, 0)
	for rows.Next() {
		var row loadedRunRow
		var terminalRaw []byte
		var eventAt pgtype.Timestamptz
		if err := rows.Scan(
			&row.RunID,
			&row.AgentActorID,
			&row.RoomID,
			&row.TaskID,
			&row.Status,
			&row.VisibilityTitle,
			&terminalRaw,
			&eventAt,
		); err != nil {
			return nil, err
		}
		if eventAt.Valid {
			row.UpdatedAt = eventAt.Time.UTC()
		}
		row.ErrorMessage = extractRunTerminalError(terminalRaw)
		out = append(out, row)
	}
	return out, rows.Err()
}

func (r *postgresReader) loadAutomations(
	ctx context.Context,
	scope Scope,
	visibleRoomIDs []string,
) ([]AutomationRecord, error) {
	if len(visibleRoomIDs) == 0 {
		return nil, nil
	}
	const query = `
SELECT rem.id,
       rem.name,
       rem.room_id,
       coalesce(
           event_owner.account_id,
           CASE WHEN creator.kind = 'human' THEN creator.account_id ELSE creator_sponsor.account_id END,
           ''
       )::text AS owner_account_id,
       rem.enabled,
       coalesce(rem.cadence_kind, '')::text AS cadence_kind,
       coalesce(rem.wait_event_source, '')::text AS wait_event_source,
       coalesce(rem.mention_actor_id, '')::text AS mention_actor_id,
       coalesce(rem.template_agent_actor_id, '')::text AS template_agent_actor_id,
       coalesce(rem.work_item_id, '')::text AS work_item_id,
       coalesce(rem.results_to_mode, '')::text AS results_to_mode,
       coalesce(rem.results_to_target, '')::text AS results_to_target,
       coalesce(latest.status, '')::text AS latest_status,
       coalesce(latest.summary, '')::text AS latest_summary,
       coalesce(latest.error_message, '')::text AS latest_error,
       greatest(rem.updated_at, coalesce(latest.updated_at, rem.updated_at)) AS effective_updated_at
FROM room_reminders rem
LEFT JOIN actors event_owner
  ON event_owner.tenant_id = rem.tenant_id
 AND event_owner.id = rem.event_owner_actor_id
 AND event_owner.kind = 'human'
LEFT JOIN actors creator
  ON creator.tenant_id = rem.tenant_id
 AND creator.id = rem.created_by_actor_id
LEFT JOIN agent_registrations creator_reg
  ON creator_reg.tenant_id = rem.tenant_id
 AND creator_reg.actor_id = rem.created_by_actor_id
 AND creator_reg.status = 'active'
LEFT JOIN actors creator_sponsor
  ON creator_sponsor.tenant_id = rem.tenant_id
 AND creator_sponsor.id = creator_reg.created_by_actor_id
 AND creator_sponsor.kind = 'human'
LEFT JOIN LATERAL (
    SELECT rr.status, rr.summary, rr.error_message, rr.updated_at
    FROM routine_runs rr
    WHERE rr.routine_id = rem.id AND rr.tenant_id = rem.tenant_id
    ORDER BY rr.started_at DESC, rr.id DESC
    LIMIT 1
) latest ON true
WHERE rem.tenant_id = $1
  AND rem.room_id = ANY($2::text[])
ORDER BY effective_updated_at DESC, rem.id ASC
LIMIT $3`

	rows, err := r.pool.Query(ctx, query, scope.TenantID, nonNilSlice(visibleRoomIDs), maxLoadedAutomations)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	items := make([]AutomationRecord, 0)
	for rows.Next() {
		var rec AutomationRecord
		var updatedAt pgtype.Timestamptz
		if err := rows.Scan(
			&rec.ID,
			&rec.Name,
			&rec.RoomID,
			&rec.OwnerAccountID,
			&rec.Enabled,
			&rec.CadenceKind,
			&rec.WaitEventSource,
			&rec.MentionAgentID,
			&rec.TemplateAgentID,
			&rec.WorkItemID,
			&rec.ResultsToMode,
			&rec.ResultsToTarget,
			&rec.LatestRunStatus,
			&rec.LatestRunSummary,
			&rec.LatestRunError,
			&updatedAt,
		); err != nil {
			return nil, err
		}
		if updatedAt.Valid {
			rec.UpdatedAt = updatedAt.Time.UTC()
		}
		items = append(items, rec)
	}
	return items, rows.Err()
}

func extractInboxRecords(
	inbox needsyouinbox.Inbox,
	visibleAgents map[string]struct{},
	visibleRooms map[string]struct{},
	directRoomAgents map[string]string,
) ([]ApprovalRecord, []TerminalAlertRecord) {
	approvals := make([]ApprovalRecord, 0, len(inbox.Decisions))
	for _, dec := range inbox.Decisions {
		if dec.Snoozed {
			continue
		}
		var card httpapi.DecisionRequestedMessageCard
		_ = json.Unmarshal(dec.CardJSON, &card)

		roomID := ""
		if _, ok := visibleRooms[dec.RoomID]; ok {
			roomID = dec.RoomID
		}
		agentID := strings.TrimSpace(card.Requester.Id)
		if _, ok := visibleAgents[agentID]; !ok {
			if directAgent, exists := directRoomAgents[dec.RoomID]; exists {
				if _, ok := visibleAgents[directAgent]; ok {
					agentID = directAgent
				} else {
					agentID = ""
				}
			} else {
				agentID = ""
			}
		}
		taskID := ""
		if dec.AlterEgoTaskID != nil {
			taskID = strings.TrimSpace(*dec.AlterEgoTaskID)
		}
		decisionKind := strings.TrimSpace(string(card.Kind))
		defaultTitle, defaultSummary := approvalCategoryTemplates(decisionKind)
		title := defaultTitle
		// Private question prompts live in card.Title and must never be copied
		// verbatim onto the canvas. Non-question approvals keep a short redacted
		// title for the live snapshot while .canvas export still applies strict
		// fixed-template whitelisting.
		if !strings.EqualFold(decisionKind, "question") {
			if candidate := strings.TrimSpace(card.Title); candidate != "" {
				title = candidate
			}
		}
		approvals = append(approvals, ApprovalRecord{
			DecisionID:   dec.DecisionID,
			DecisionKind: decisionKind,
			Title:        title,
			Summary:      defaultSummary,
			RoomID:       roomID,
			TaskID:       taskID,
			AgentID:      agentID,
			CreatedAt:    dec.CreatedAt.UTC(),
		})
	}

	terminals := make([]TerminalAlertRecord, 0, len(inbox.HerdrTerminals))
	for _, term := range inbox.HerdrTerminals {
		if term.Snoozed {
			continue
		}
		roomID := ""
		if term.RoomID != nil {
			if _, ok := visibleRooms[*term.RoomID]; ok {
				roomID = *term.RoomID
			}
		}
		workItemID := ""
		if term.WorkItemID != nil {
			workItemID = strings.TrimSpace(*term.WorkItemID)
		}
		terminals = append(terminals, TerminalAlertRecord{
			ID:          term.ID,
			ComputerID:  term.ComputerID,
			Address:     term.Address,
			Cwd:         term.Cwd,
			Title:       term.Title,
			RoomID:      roomID,
			WorkItemID:  workItemID,
			BlockReason: term.BlockReason,
			UpdatedAt:   term.UpdatedAt.UTC(),
		})
	}
	return approvals, terminals
}

func attachRunsToEntities(rooms []RoomRecord, agents []AgentRecord, tasks []TaskRecord, runs []loadedRunRow) {
	roomIdx := make(map[string]int, len(rooms))
	for i := range rooms {
		roomIdx[rooms[i].ID] = i
	}
	agentIdx := make(map[string]int, len(agents))
	for i := range agents {
		agentIdx[agents[i].ActorID] = i
	}
	taskIdx := make(map[string]int, len(tasks))
	for i := range tasks {
		taskIdx[tasks[i].ID] = i
	}

	for _, run := range runs {
		isRunning := run.Status == "running"
		isActive := isRunning || run.Status == "queued"
		if idx, ok := roomIdx[run.RoomID]; ok {
			if isRunning {
				rooms[idx].ActiveRunCount++
				if rooms[idx].ActiveRunID == "" {
					rooms[idx].ActiveRunID = run.RunID
					rooms[idx].ActiveRunTitle = run.VisibilityTitle
				}
			} else if run.Status == "failed" {
				rooms[idx].FailedRunCount++
			}
			if run.UpdatedAt.After(rooms[idx].UpdatedAt) {
				rooms[idx].UpdatedAt = run.UpdatedAt
			}
		}
		if idx, ok := agentIdx[run.AgentActorID]; ok {
			// runs are sorted newest-first; running takes priority over queued,
			// which takes priority over terminal runs.
			if isRunning && agents[idx].ActiveRunStatus != "running" {
				agents[idx].ActiveRunID = run.RunID
				agents[idx].ActiveRunRoomID = run.RoomID
				agents[idx].ActiveRunTaskID = run.TaskID
				agents[idx].ActiveRunStatus = run.Status
				agents[idx].ActiveRunTitle = run.VisibilityTitle
			} else if isActive && agents[idx].ActiveRunStatus != "running" && agents[idx].ActiveRunStatus != "queued" {
				agents[idx].ActiveRunID = run.RunID
				agents[idx].ActiveRunRoomID = run.RoomID
				agents[idx].ActiveRunTaskID = run.TaskID
				agents[idx].ActiveRunStatus = run.Status
				agents[idx].ActiveRunTitle = run.VisibilityTitle
			} else if agents[idx].ActiveRunStatus == "" {
				agents[idx].ActiveRunID = run.RunID
				agents[idx].ActiveRunRoomID = run.RoomID
				agents[idx].ActiveRunTaskID = run.TaskID
				agents[idx].ActiveRunStatus = run.Status
				agents[idx].ActiveRunTitle = run.VisibilityTitle
				agents[idx].LastError = run.ErrorMessage
			}
			if run.UpdatedAt.After(agents[idx].UpdatedAt) {
				agents[idx].UpdatedAt = run.UpdatedAt
			}
		}
		if run.TaskID != "" {
			if idx, ok := taskIdx[run.TaskID]; ok {
				if isRunning && tasks[idx].ActiveRunStatus != "running" {
					tasks[idx].ActiveRunID = run.RunID
					tasks[idx].ActiveRunAgentID = run.AgentActorID
					tasks[idx].ActiveRunStatus = run.Status
				} else if isActive && tasks[idx].ActiveRunStatus != "running" && tasks[idx].ActiveRunStatus != "queued" {
					tasks[idx].ActiveRunID = run.RunID
					tasks[idx].ActiveRunAgentID = run.AgentActorID
					tasks[idx].ActiveRunStatus = run.Status
				} else if tasks[idx].ActiveRunStatus == "" {
					tasks[idx].ActiveRunID = run.RunID
					tasks[idx].ActiveRunAgentID = run.AgentActorID
					tasks[idx].ActiveRunStatus = run.Status
				}
				if run.UpdatedAt.After(tasks[idx].UpdatedAt) {
					tasks[idx].UpdatedAt = run.UpdatedAt
				}
			}
		}
	}
}

// resolveWorkspaceGrantLabel extracts the human-readable grant label from the
// real local_computers.workspace_grants wire JSON ({grant_id, label, mode}).
// Host filesystem paths are not present on workspace_grants and are never guessed.
func resolveWorkspaceGrantLabel(raw []byte, grantID string) string {
	if len(raw) == 0 || grantID == "" {
		return ""
	}
	var grants []struct {
		GrantID string `json:"grant_id"`
		Label   string `json:"label"`
		Mode    string `json:"mode"`
	}
	if err := json.Unmarshal(raw, &grants); err != nil {
		return ""
	}
	for _, g := range grants {
		if g.GrantID == grantID {
			return strings.TrimSpace(g.Label)
		}
	}
	return ""
}

// extractTaskOccupancyMetadata reads ONLY real persisted task occupancy facts:
// external_links (worktree, herdr_terminal) and the real RunSpecV1 worktree
// isolation flag. BaseBranch is intentionally never treated as an active working
// branch because isolated worktrees branch independently from base_branch.
func extractTaskOccupancyMetadata(rec *TaskRecord, links []workitem.ExternalLink, latestSpecRaw []byte) {
	for _, link := range links {
		switch strings.ToLower(strings.TrimSpace(link.Kind)) {
		case "worktree":
			if ref := strings.TrimSpace(link.Ref); ref != "" {
				rec.WorktreeEnabled = true
				if rec.WorktreeRef == "" {
					rec.WorktreeRef = ref
				}
			}
		case "herdr_terminal":
			if ref := strings.TrimSpace(link.Ref); ref != "" {
				rec.ResourceLocks = append(rec.ResourceLocks, "terminal:"+ref)
			}
		}
	}
	if len(latestSpecRaw) == 0 {
		return
	}
	var spec taskexecution.RunSpecV1
	if err := json.Unmarshal(latestSpecRaw, &spec); err != nil {
		return
	}
	if spec.Worktree != nil && spec.Worktree.Enabled {
		rec.WorktreeEnabled = true
	}
}

func extractRunTerminalError(terminalRaw []byte) string {
	if len(terminalRaw) == 0 {
		return ""
	}
	var payload struct {
		Error   string `json:"error"`
		Message string `json:"message"`
		Reason  string `json:"reason"`
	}
	if err := json.Unmarshal(terminalRaw, &payload); err != nil {
		return ""
	}
	for _, candidate := range []string{payload.Error, payload.Message, payload.Reason} {
		if trimmed := strings.TrimSpace(candidate); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func taskVisibilitySQL(wiAlias, humanParam, authAgentsParam string) string {
	return fmt.Sprintf(`
  NOT EXISTS (
      SELECT 1
      FROM work_item_room_links l
      JOIN rooms r ON r.id = l.room_id
      WHERE l.work_item_id = %[1]s.id
        AND r.direct_human_actor_id IS NOT NULL
        AND r.direct_human_actor_id <> %[2]s
  )
  AND (
      EXISTS (
          SELECT 1
          FROM work_item_room_links origin_link
          JOIN rooms origin_room
            ON origin_room.id = origin_link.room_id
           AND origin_room.deleted_at IS NULL
          LEFT JOIN rooms parent_room
            ON parent_room.id = origin_room.parent_room_id
           AND parent_room.deleted_at IS NULL
          JOIN active_room_members membership
            ON membership.room_id = COALESCE(parent_room.id, origin_room.id)
           AND membership.actor_id = %[2]s
          WHERE origin_link.work_item_id = %[1]s.id
            AND origin_link.link_type = 'origin'
      )
      OR (
          NOT EXISTS (
              SELECT 1
              FROM work_item_room_links origin_link
              WHERE origin_link.work_item_id = %[1]s.id
                AND origin_link.link_type = 'origin'
          )
          AND (
              EXISTS (
                  SELECT 1
                  FROM work_item_room_links work_link
                  JOIN rooms work_room
                    ON work_room.id = work_link.room_id
                   AND work_room.deleted_at IS NULL
                  LEFT JOIN rooms parent_room
                    ON parent_room.id = work_room.parent_room_id
                   AND parent_room.deleted_at IS NULL
                  JOIN active_room_members membership
                    ON membership.room_id = COALESCE(parent_room.id, work_room.id)
                   AND membership.actor_id = %[2]s
                  WHERE work_link.work_item_id = %[1]s.id
                    AND work_link.link_type = 'work'
              )
              OR (
                  NOT EXISTS (
                      SELECT 1
                      FROM work_item_room_links any_link
                      WHERE any_link.work_item_id = %[1]s.id
                  )
                  AND (
                      %[1]s.created_by_actor_id = %[2]s
                      OR %[1]s.created_by_actor_id = ANY(%[3]s::text[])
                      OR EXISTS (
                          SELECT 1
                          FROM work_item_assignments assignment
                          WHERE assignment.work_item_id = %[1]s.id
                            AND (
                                assignment.actor_id = %[2]s
                                OR assignment.actor_id = ANY(%[3]s::text[])
                            )
                      )
                  )
              )
          )
      )
  )`, wiAlias, humanParam, authAgentsParam)
}

func nonNilSlice(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}
