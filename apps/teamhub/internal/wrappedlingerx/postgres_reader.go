// Package wrappedlingerx aggregates read-only, tenant-scoped LingerX Wrapped summaries.
package wrappedlingerx

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type postgresReader struct {
	pool   *pgxpool.Pool
	logger *slog.Logger
}

func newPostgresReader(pool *pgxpool.Pool, logger *slog.Logger) *postgresReader {
	return &postgresReader{pool: pool, logger: logger}
}

func isUndefinedTableOrColumn(err error) bool {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		// 42P01 = undefined_table, 42703 = undefined_column
		return pgErr.Code == "42P01" || pgErr.Code == "42703"
	}
	return false
}

// accessibleRoomsCTE selects all non-deleted, non-archived rooms visible to
// ($1 = tenantID, $2 = humanActorID) matching TeamHub's canonical room access
// rules (active room_members membership on access_room = COALESCE(parent_room_id, id),
// direct-room owner match, stealth /btw owner match, and non-deleted/non-archived
// side-chat parent). Never grants access solely via created_by_actor_id.
//
// Departure semantics (matching TeamHub search.sql & room_actor_participating):
//   - Departure is tracked on access_room (COALESCE(parent_room_id, id)), while
//     frozen left_room_seq is tracked per room r.id so child threads never reuse
//     their parent room's sequence space.
//   - Queries backed by messages.room_seq (messages, highlight thread, top duo,
//     legacy routine triggers, and message-linked routine_runs) strictly enforce
//     room_seq <= left_room_seq when left_at IS NOT NULL.
//   - Room-scoped tables without room_seq linkage (agent_local_runs,
//     agent_usage_buckets, room-bound documents, room-linked work items,
//     voice_sessions, and unlinked routine_runs) fail closed by requiring
//     ar.left_at IS NULL (active participation).
const accessibleRoomsCTE = `
WITH accessible_rooms AS (
	SELECT r.id AS room_id,
	       COALESCE(r.name, '') AS room_title,
	       (r.direct_human_actor_id IS NOT NULL) AS is_direct_room,
	       departure.left_at AS left_at,
	       frozen.left_room_seq AS left_room_seq
	FROM rooms r
	JOIN rooms access_room
	  ON access_room.id = COALESCE(r.parent_room_id, r.id)
	 AND access_room.tenant_id = r.tenant_id
	 AND access_room.deleted_at IS NULL
	 AND access_room.deletion_started_at IS NULL
	 AND access_room.archived_at IS NULL
	LEFT JOIN rooms side_parent
	  ON side_parent.id = r.side_chat_of_room_id
	 AND side_parent.tenant_id = r.tenant_id
	JOIN room_members membership
	  ON membership.room_id = access_room.id
	 AND membership.tenant_id = access_room.tenant_id
	 AND membership.actor_id = $2
	LEFT JOIN room_member_states departure
	  ON departure.room_id = access_room.id
	 AND departure.actor_id = $2
	 AND departure.participation_epoch_id = membership.membership_epoch_id
	 AND departure.left_at IS NOT NULL
	LEFT JOIN room_member_states frozen
	  ON frozen.room_id = r.id
	 AND frozen.actor_id = $2
	 AND frozen.participation_epoch_id = membership.membership_epoch_id
	 AND frozen.left_at IS NOT NULL
	WHERE r.tenant_id = $1
	  AND r.deleted_at IS NULL
	  AND r.deletion_started_at IS NULL
	  AND r.archived_at IS NULL
	  AND (r.direct_human_actor_id IS NULL OR r.direct_human_actor_id = $2)
	  AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = $2)
	  AND (
	      side_parent.id IS NULL
	      OR (
	          side_parent.deleted_at IS NULL
	          AND side_parent.deletion_started_at IS NULL
	          AND side_parent.archived_at IS NULL
	      )
	  )
)`

const visibleMessageCutoff = `(ar.left_at IS NULL OR (ar.left_room_seq IS NOT NULL AND m.room_seq IS NOT NULL AND m.room_seq <= ar.left_room_seq))`

const notWithdrawnMessagePredicate = `NOT EXISTS (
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
)`

// visibleAgentPredicate restricts an agent_registrations alias to active agents
// visible to the calling human actor (own Another Me, workspace-scoped general
// agents, or sponsor/artifact-owned agents).
func visibleAgentPredicate(alias, humanParam string) string {
	return fmt.Sprintf(`(
		%s.status = 'active'
		AND (
			(%s.agent_type = 'anotherme' AND %s.represented_human_actor_id = %s)
			OR (
				%s.agent_type <> 'anotherme'
				AND (
					%s.visibility_scope = 'workspace'
					OR %s.created_by_actor_id = %s
					OR %s.user_artifact_owner_actor_id = %s
				)
			)
		)
	)`, alias, alias, alias, humanParam, alias, alias, alias, humanParam, alias, humanParam)
}

// visibleMessageAuthorPredicate restricts a conversation messages query that
// LEFT JOINs actors and agent_registrations so messages authored by hidden,
// private, archived, or revoked agents are excluded consistently across
// join-date, available-years, and message aggregate queries.
func visibleMessageAuthorPredicate(actorAlias, regAlias, humanParam string) string {
	return fmt.Sprintf(
		"(%s.kind IS DISTINCT FROM 'agent' OR (%s.actor_id IS NOT NULL AND %s))",
		actorAlias,
		regAlias,
		visibleAgentPredicate(regAlias, humanParam),
	)
}

func localTimestampSQL(col string, paramIndex int, bounds WindowBounds) (string, any) {
	if bounds.TimeZone != "" {
		return fmt.Sprintf("(%s AT TIME ZONE $%d::text)", col, paramIndex), bounds.TimeZone
	}
	return fmt.Sprintf("((%s AT TIME ZONE 'UTC') - ($%d::int * interval '1 minute'))", col, paramIndex), bounds.TZOffsetMinutes
}

func (r *postgresReader) ReadSnapshot(ctx context.Context, input QueryInput, bounds WindowBounds) (RawSnapshot, error) {
	if r.pool == nil {
		return RawSnapshot{}, nil
	}

	var snap RawSnapshot

	// 1. InstalledAt (earliest of human actor creation or first accessible conversation message).
	installedAt, err := r.readInstalledAt(ctx, input.TenantID, input.HumanActorID)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read installed_at: %w", err)
	}
	snap.InstalledAt = installedAt

	// 2. Available years via SQL GROUP BY over accessible conversation messages.
	years, err := r.readAvailableYears(ctx, input.TenantID, input.HumanActorID, bounds)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read available years: %w", err)
	}
	snap.AvailableYears = years

	// 3. Conversation message aggregates (strictly accessible non-deleted/non-archived rooms, never reads message body).
	msgBuckets, msgAgents, roomSummaries, roomAgents, err := r.readMessageAggregates(ctx, input.TenantID, input.HumanActorID, bounds)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read messages: %w", err)
	}
	snap.ActivityBuckets = append(snap.ActivityBuckets, msgBuckets...)
	snap.AgentCounts = append(snap.AgentCounts, msgAgents...)
	snap.RoomSummaries = roomSummaries
	snap.RoomAgentCounts = roomAgents

	// 4. Agent runs aggregates (strictly visible agents / accessible rooms).
	runBuckets, runAgents, err := r.readAgentRunAggregates(ctx, input.TenantID, input.HumanActorID, bounds)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read agent runs: %w", err)
	}
	snap.ActivityBuckets = append(snap.ActivityBuckets, runBuckets...)
	snap.AgentCounts = append(snap.AgentCounts, runAgents...)

	// 5. Automation run aggregates (excludes skipped_*; legacy triggers never assumed succeeded).
	autoBuckets, autoStats, err := r.readAutomationAggregates(ctx, input.TenantID, input.HumanActorID, bounds)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read automation runs: %w", err)
	}
	snap.ActivityBuckets = append(snap.ActivityBuckets, autoBuckets...)
	snap.AutomationStats = autoStats

	// 6. Model usage buckets (exact UTC date range, NO pre-aggregation LIMIT).
	models, err := r.readModelUsage(ctx, input.TenantID, input.HumanActorID, bounds)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read model usage: %w", err)
	}
	snap.ModelUsage = models

	// 7. Period-scoped knowledge growth + work items + voice sessions (strictly excludes point-in-time skills).
	knowledge, err := r.readKnowledgeGrowth(ctx, input.TenantID, input.HumanActorID, bounds.StartUTC, bounds.EndUTC)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read knowledge growth: %w", err)
	}
	snap.Knowledge = knowledge

	// 8. Current workspace enabled skills count (separate config field, excluded from historical period totals).
	enabledSkills, err := r.readEnabledSkillsCount(ctx, input.TenantID, input.HumanActorID)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read enabled skills: %w", err)
	}
	snap.EnabledSkillsCount = enabledSkills

	// 9. Channels used (IM bindings + paired phones).
	channels, err := r.readChannels(ctx, input.TenantID, input.AccountID, input.HumanActorID)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read channels: %w", err)
	}
	snap.Channels = channels

	// 10. Connected devices (local computers + paired phones) for Story Deck hardware slide.
	devices, err := r.readDevices(ctx, input.TenantID, input.AccountID, input.HumanActorID)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read devices: %w", err)
	}
	snap.Devices = devices

	// 11. Highlight room daily message cadence for Story Deck folded thread ribbon.
	if bestRoomID := selectHighlightRoomID(roomSummaries); bestRoomID != "" {
		roomDaily, dailyErr := r.readHighlightRoomDaily(ctx, input.TenantID, input.HumanActorID, bestRoomID, bounds)
		if dailyErr != nil {
			return RawSnapshot{}, fmt.Errorf("wrapped read highlight room daily: %w", dailyErr)
		}
		snap.HighlightRoomDaily = roomDaily
	}

	// 12. Bounded agent run durations for Story Deck busiest workday orbital clock.
	runDurations, err := r.readRunDurations(ctx, input.TenantID, input.HumanActorID, bounds)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read run durations: %w", err)
	}
	snap.RunDurations = runDurations

	return snap, nil
}

func (r *postgresReader) readInstalledAt(ctx context.Context, tenantID, humanActorID string) (*time.Time, error) {
	var actorCreated *time.Time
	err := r.pool.QueryRow(ctx, `
		SELECT created_at
		FROM actors
		WHERE tenant_id = $1 AND id = $2
	`, tenantID, humanActorID).Scan(&actorCreated)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}

	authorVis := visibleMessageAuthorPredicate("a", "reg", "$2")
	var firstMsg *time.Time
	err = r.pool.QueryRow(ctx, accessibleRoomsCTE+fmt.Sprintf(`
		SELECT MIN(m.created_at)
		FROM accessible_rooms ar
		JOIN messages m
		  ON m.room_id = ar.room_id
		 AND m.tenant_id = $1
		LEFT JOIN actors a
		  ON a.id = m.author_actor_id
		 AND a.tenant_id = m.tenant_id
		LEFT JOIN agent_registrations reg
		  ON reg.actor_id = m.author_actor_id
		 AND reg.tenant_id = m.tenant_id
		WHERE m.message_kind = 'conversation'
		  AND %s
		  AND %s
		  AND %s
	`, visibleMessageCutoff, notWithdrawnMessagePredicate, authorVis), tenantID, humanActorID).Scan(&firstMsg)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}

	if actorCreated != nil && firstMsg != nil {
		if firstMsg.Before(*actorCreated) {
			return firstMsg, nil
		}
		return actorCreated, nil
	}
	if firstMsg != nil {
		return firstMsg, nil
	}
	return actorCreated, nil
}

func (r *postgresReader) readAvailableYears(ctx context.Context, tenantID, humanActorID string, bounds WindowBounds) ([]int, error) {
	localTS, tzArg := localTimestampSQL("m.created_at", 3, bounds)
	authorVis := visibleMessageAuthorPredicate("a", "reg", "$2")
	query := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT EXTRACT(YEAR FROM %s)::int AS local_year
		FROM accessible_rooms ar
		JOIN messages m
		  ON m.room_id = ar.room_id
		 AND m.tenant_id = $1
		LEFT JOIN actors a
		  ON a.id = m.author_actor_id
		 AND a.tenant_id = m.tenant_id
		LEFT JOIN agent_registrations reg
		  ON reg.actor_id = m.author_actor_id
		 AND reg.tenant_id = m.tenant_id
		WHERE m.message_kind = 'conversation'
		  AND %s
		  AND %s
		  AND %s
		GROUP BY 1
	`, localTS, visibleMessageCutoff, notWithdrawnMessagePredicate, authorVis)

	rows, err := r.pool.Query(ctx, query, tenantID, humanActorID, tzArg)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var years []int
	for rows.Next() {
		var y int
		if err := rows.Scan(&y); err != nil {
			return nil, err
		}
		years = append(years, y)
	}
	return years, rows.Err()
}

func (r *postgresReader) readMessageAggregates(
	ctx context.Context,
	tenantID, humanActorID string,
	bounds WindowBounds,
) ([]ActivityBucketFact, []AgentActivityFact, []RoomActivityFact, []RoomAgentActivityFact, error) {
	localTS, tzArg := localTimestampSQL("m.created_at", 5, bounds)
	agentVis := visibleAgentPredicate("reg", "$2")
	authorVis := visibleMessageAuthorPredicate("a", "reg", "$2")

	// 1. Time-bucketed conversation message totals (strictly message_kind = 'conversation',
	//    user_messages scoped solely to requesting humanActorID, and agent_messages scoped
	//    strictly to agents visible to humanActorID).
	bucketQuery := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT to_char(%s, 'YYYY-MM-DD') AS local_date,
		       EXTRACT(HOUR FROM %s)::int AS local_hour,
		       COUNT(*)::int AS total_messages,
		       COUNT(*) FILTER (WHERE m.author_actor_id = $2 AND a.kind = 'human')::int AS user_messages,
		       COUNT(*) FILTER (WHERE a.kind = 'agent' AND reg.actor_id IS NOT NULL AND %s)::int AS agent_messages
		FROM accessible_rooms ar
		JOIN messages m
		  ON m.room_id = ar.room_id
		 AND m.tenant_id = $1
		LEFT JOIN actors a
		  ON a.id = m.author_actor_id
		 AND a.tenant_id = m.tenant_id
		LEFT JOIN agent_registrations reg
		  ON reg.actor_id = m.author_actor_id
		 AND reg.tenant_id = m.tenant_id
		WHERE m.message_kind = 'conversation'
		  AND m.created_at >= $3
		  AND m.created_at < $4
		  AND %s
		  AND %s
		  AND %s
		GROUP BY 1, 2
	`, localTS, localTS, agentVis, visibleMessageCutoff, notWithdrawnMessagePredicate, authorVis)

	bucketRows, err := r.pool.Query(ctx, bucketQuery, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC, tzArg)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	defer bucketRows.Close()

	var buckets []ActivityBucketFact
	for bucketRows.Next() {
		var b ActivityBucketFact
		if err := bucketRows.Scan(&b.LocalDate, &b.LocalHour, &b.TotalMessages, &b.UserMessages, &b.AgentMessages); err != nil {
			return nil, nil, nil, nil, err
		}
		b.AutonomyEvents = b.AgentMessages
		buckets = append(buckets, b)
	}
	if err := bucketRows.Err(); err != nil {
		return nil, nil, nil, nil, err
	}

	// 2. Per-agent message aggregates (direct vs delegated), strictly enforcing visibleAgentPredicate
	//    so private agents and another user's Another Me never appear in the leaderboard.
	agentQuery := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT m.author_actor_id,
		       COALESCE(a.display_name, '') AS author_name,
		       COALESCE(reg.avatar_key, '') AS author_avatar,
		       COALESCE(reg.agent_type, 'general') AS agent_type,
		       COUNT(*) FILTER (WHERE COALESCE(reg.agent_type, 'general') = 'anotherme' OR ar.is_direct_room)::int AS direct_count,
		       COUNT(*) FILTER (WHERE COALESCE(reg.agent_type, 'general') <> 'anotherme' AND NOT ar.is_direct_room)::int AS delegated_count
		FROM accessible_rooms ar
		JOIN messages m
		  ON m.room_id = ar.room_id
		 AND m.tenant_id = $1
		JOIN actors a
		  ON a.id = m.author_actor_id
		 AND a.tenant_id = m.tenant_id
		 AND a.kind = 'agent'
		JOIN agent_registrations reg
		  ON reg.actor_id = m.author_actor_id
		 AND reg.tenant_id = m.tenant_id
		WHERE m.message_kind = 'conversation'
		  AND m.created_at >= $3
		  AND m.created_at < $4
		  AND %s
		  AND %s
		  AND %s
		GROUP BY 1, 2, 3, 4
	`, visibleMessageCutoff, notWithdrawnMessagePredicate, agentVis)
	agentRows, err := r.pool.Query(ctx, agentQuery, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	defer agentRows.Close()

	var agents []AgentActivityFact
	for agentRows.Next() {
		var ag AgentActivityFact
		if err := agentRows.Scan(&ag.AgentActorID, &ag.AgentName, &ag.AgentAvatar, &ag.AgentType, &ag.DirectCount, &ag.DelegatedCount); err != nil {
			return nil, nil, nil, nil, err
		}
		agents = append(agents, ag)
	}
	if err := agentRows.Err(); err != nil {
		return nil, nil, nil, nil, err
	}

	// 3. Per-room conversation totals for highlight room selection (strictly bounded by left_room_seq
	//    and excluding messages authored by agents invisible to humanActorID).
	roomQuery := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT ar.room_id,
		       ar.room_title,
		       COUNT(*)::int AS message_count
		FROM accessible_rooms ar
		JOIN messages m
		  ON m.room_id = ar.room_id
		 AND m.tenant_id = $1
		LEFT JOIN actors a
		  ON a.id = m.author_actor_id
		 AND a.tenant_id = m.tenant_id
		LEFT JOIN agent_registrations reg
		  ON reg.actor_id = m.author_actor_id
		 AND reg.tenant_id = m.tenant_id
		WHERE m.message_kind = 'conversation'
		  AND m.created_at >= $3
		  AND m.created_at < $4
		  AND %s
		  AND %s
		  AND %s
		GROUP BY 1, 2
	`, visibleMessageCutoff, notWithdrawnMessagePredicate, authorVis)
	roomRows, err := r.pool.Query(ctx, roomQuery, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	defer roomRows.Close()

	var rooms []RoomActivityFact
	for roomRows.Next() {
		var rm RoomActivityFact
		if err := roomRows.Scan(&rm.RoomID, &rm.RoomTitle, &rm.MessageCount); err != nil {
			return nil, nil, nil, nil, err
		}
		rooms = append(rooms, rm)
	}
	if err := roomRows.Err(); err != nil {
		return nil, nil, nil, nil, err
	}

	// 4. Per-(room, agent) counts for top collaborating duo & highlight room agent names,
	//    strictly enforcing visibleAgentPredicate and left_room_seq.
	roomAgentQuery := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT ar.room_id,
		       m.author_actor_id,
		       COALESCE(a.display_name, '') AS author_name,
		       COUNT(*)::int AS agent_msg_count
		FROM accessible_rooms ar
		JOIN messages m
		  ON m.room_id = ar.room_id
		 AND m.tenant_id = $1
		JOIN actors a
		  ON a.id = m.author_actor_id
		 AND a.tenant_id = m.tenant_id
		 AND a.kind = 'agent'
		JOIN agent_registrations reg
		  ON reg.actor_id = m.author_actor_id
		 AND reg.tenant_id = m.tenant_id
		WHERE m.message_kind = 'conversation'
		  AND m.created_at >= $3
		  AND m.created_at < $4
		  AND %s
		  AND %s
		  AND %s
		GROUP BY 1, 2, 3
	`, visibleMessageCutoff, notWithdrawnMessagePredicate, agentVis)
	roomAgentRows, err := r.pool.Query(ctx, roomAgentQuery, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	defer roomAgentRows.Close()

	var roomAgents []RoomAgentActivityFact
	for roomAgentRows.Next() {
		var ra RoomAgentActivityFact
		if err := roomAgentRows.Scan(&ra.RoomID, &ra.AgentActorID, &ra.AgentName, &ra.Count); err != nil {
			return nil, nil, nil, nil, err
		}
		roomAgents = append(roomAgents, ra)
	}
	if err := roomAgentRows.Err(); err != nil {
		return nil, nil, nil, nil, err
	}

	return buckets, agents, rooms, roomAgents, nil
}

func (r *postgresReader) readAgentRunAggregates(
	ctx context.Context,
	tenantID, humanActorID string,
	bounds WindowBounds,
) ([]ActivityBucketFact, []AgentActivityFact, error) {
	localTS, tzArg := localTimestampSQL("run.created_at", 5, bounds)
	agentVis := visibleAgentPredicate("reg", "$2")

	// Visible runs: strictly enforce visibleAgentPredicate (no private agent or other-user
	// Another Me leaks). Because agent_local_runs has no room_seq linkage, room-scoped runs
	// require active participation (ar.left_at IS NULL) in an accessible room.
	visibleRunsCTE := accessibleRoomsCTE + fmt.Sprintf(`,
visible_runs AS (
	SELECT run.created_at,
	       ctx.agent_actor_id,
	       COALESCE(a.display_name, '') AS agent_name,
	       COALESCE(reg.avatar_key, '') AS agent_avatar,
	       COALESCE(reg.agent_type, 'general') AS agent_type,
	       COALESCE(ctx.context_kind, '') AS context_kind
	FROM agent_local_runs run
	JOIN agent_execution_contexts ctx
	  ON ctx.context_key = run.context_key
	JOIN agent_registrations reg
	  ON reg.actor_id = ctx.agent_actor_id
	 AND reg.tenant_id = ctx.tenant_id
	LEFT JOIN actors a
	  ON a.id = ctx.agent_actor_id
	 AND a.tenant_id = ctx.tenant_id
	LEFT JOIN accessible_rooms ar
	  ON ar.room_id = COALESCE(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''))
	WHERE ctx.tenant_id = $1
	  AND run.created_at >= $3
	  AND run.created_at < $4
	  AND %s
	  AND (
	      COALESCE(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, '')) IS NULL
	      OR (ar.room_id IS NOT NULL AND ar.left_at IS NULL)
	  )
)`, agentVis)

	bucketQuery := visibleRunsCTE + fmt.Sprintf(`
		SELECT to_char(%s, 'YYYY-MM-DD') AS local_date,
		       EXTRACT(HOUR FROM %s)::int AS local_hour,
		       COUNT(*)::int AS run_count
		FROM visible_runs run
		GROUP BY 1, 2
	`, localTS, localTS)

	bucketRows, err := r.pool.Query(ctx, bucketQuery, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC, tzArg)
	if err != nil {
		if isUndefinedTableOrColumn(err) {
			r.logger.Debug("wrapped: optional agent_local_runs table skipped", "error", err)
			return nil, nil, nil
		}
		return nil, nil, err
	}
	defer bucketRows.Close()

	var buckets []ActivityBucketFact
	for bucketRows.Next() {
		var b ActivityBucketFact
		var c int
		if err := bucketRows.Scan(&b.LocalDate, &b.LocalHour, &c); err != nil {
			return nil, nil, err
		}
		b.AgentRuns = c
		b.AutonomyEvents = c
		buckets = append(buckets, b)
	}
	if err := bucketRows.Err(); err != nil {
		return nil, nil, err
	}

	agentQuery := visibleRunsCTE + `
		SELECT agent_actor_id,
		       agent_name,
		       agent_avatar,
		       agent_type,
		       COUNT(*) FILTER (WHERE agent_type = 'anotherme' OR context_kind = 'meta')::int AS direct_count,
		       COUNT(*) FILTER (WHERE agent_type <> 'anotherme' AND context_kind <> 'meta')::int AS delegated_count
		FROM visible_runs
		GROUP BY 1, 2, 3, 4
	`
	agentRows, err := r.pool.Query(ctx, agentQuery, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC)
	if err != nil {
		if isUndefinedTableOrColumn(err) {
			return buckets, nil, nil
		}
		return nil, nil, err
	}
	defer agentRows.Close()

	var agents []AgentActivityFact
	for agentRows.Next() {
		var ag AgentActivityFact
		if err := agentRows.Scan(&ag.AgentActorID, &ag.AgentName, &ag.AgentAvatar, &ag.AgentType, &ag.DirectCount, &ag.DelegatedCount); err != nil {
			return nil, nil, err
		}
		agents = append(agents, ag)
	}
	return buckets, agents, agentRows.Err()
}

func (r *postgresReader) readAutomationAggregates(
	ctx context.Context,
	tenantID, humanActorID string,
	bounds WindowBounds,
) ([]ActivityBucketFact, []AutomationSummaryFact, error) {
	var buckets []ActivityBucketFact
	var stats []AutomationSummaryFact

	hasRoutineRunsTable := true
	localRunTS, tzArg := localTimestampSQL("rr.started_at", 5, bounds)

	// 1. Primary routine_runs table: strictly exclude skipped_* rows, scope to accessible rooms,
	//    and enforce left_room_seq cutoff on message-linked runs (failing closed on unlinked runs
	//    after departure where no room_seq linkage exists).
	runCutoff := `(ar.left_at IS NULL OR (ar.left_room_seq IS NOT NULL AND rm.room_seq IS NOT NULL AND rm.room_seq <= ar.left_room_seq))`
	runBucketQuery := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT to_char(%s, 'YYYY-MM-DD') AS local_date,
		       EXTRACT(HOUR FROM %s)::int AS local_hour,
		       COUNT(*)::int AS executed_count
		FROM accessible_rooms ar
		JOIN routine_runs rr
		  ON rr.room_id = ar.room_id
		 AND rr.tenant_id = $1
		LEFT JOIN messages rm
		  ON rm.id = rr.message_id
		 AND rm.tenant_id = rr.tenant_id
		 AND rm.room_id = ar.room_id
		WHERE rr.started_at >= $3
		  AND rr.started_at < $4
		  AND rr.status NOT LIKE 'skipped_%%'
		  AND %s
		GROUP BY 1, 2
	`, localRunTS, localRunTS, runCutoff)

	runBucketRows, err := r.pool.Query(ctx, runBucketQuery, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC, tzArg)
	if err != nil {
		if isUndefinedTableOrColumn(err) {
			hasRoutineRunsTable = false
		} else {
			return nil, nil, err
		}
	} else {
		defer runBucketRows.Close()
		for runBucketRows.Next() {
			var b ActivityBucketFact
			var c int
			if scanErr := runBucketRows.Scan(&b.LocalDate, &b.LocalHour, &c); scanErr != nil {
				return nil, nil, scanErr
			}
			b.AutomationsExecuted = c
			b.AutonomyEvents = c
			buckets = append(buckets, b)
		}
		if rowsErr := runBucketRows.Err(); rowsErr != nil {
			return nil, nil, rowsErr
		}
	}

	if hasRoutineRunsTable {
		runStatsQuery := accessibleRoomsCTE + fmt.Sprintf(`
			SELECT rr.routine_id,
			       COALESCE(rem.name, 'Automation') AS routine_name,
			       rr.status,
			       COUNT(*)::int AS run_count
			FROM accessible_rooms ar
			JOIN routine_runs rr
			  ON rr.room_id = ar.room_id
			 AND rr.tenant_id = $1
			LEFT JOIN messages rm
			  ON rm.id = rr.message_id
			 AND rm.tenant_id = rr.tenant_id
			 AND rm.room_id = ar.room_id
			LEFT JOIN room_reminders rem
			  ON rem.id = rr.routine_id
			 AND rem.tenant_id = rr.tenant_id
			WHERE rr.started_at >= $3
			  AND rr.started_at < $4
			  AND rr.status NOT LIKE 'skipped_%%'
			  AND %s
			GROUP BY 1, 2, 3
		`, runCutoff)
		statRows, statErr := r.pool.Query(ctx, runStatsQuery, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC)
		if statErr != nil {
			return nil, nil, statErr
		}
		defer statRows.Close()
		for statRows.Next() {
			var st AutomationSummaryFact
			if scanErr := statRows.Scan(&st.RoutineID, &st.RoutineName, &st.Status, &st.Count); scanErr != nil {
				return nil, nil, scanErr
			}
			stats = append(stats, st)
		}
		if rowsErr := statRows.Err(); rowsErr != nil {
			return nil, nil, rowsErr
		}
	}

	// 2. Legacy fired_routine_id trigger messages without a linked routine_runs or
	//    routine_run_messages record (so folded follow-up trigger messages are never
	//    double-counted as legacy runs). NEVER mark legacy triggers as "succeeded".
	dedupeClause := ""
	if hasRoutineRunsTable {
		dedupeClause = `
		  AND NOT EXISTS (
		      SELECT 1
		      FROM routine_runs rr
		      WHERE rr.tenant_id = m.tenant_id
		        AND rr.message_id = m.id
		  )`
		var runMsgTable *string
		if tblErr := r.pool.QueryRow(ctx, `SELECT to_regclass('public.routine_run_messages')::text`).Scan(&runMsgTable); tblErr != nil {
			return nil, nil, tblErr
		}
		if runMsgTable != nil && *runMsgTable != "" {
			dedupeClause += `
		  AND NOT EXISTS (
		      SELECT 1
		      FROM public.routine_run_messages rrm
		      WHERE rrm.tenant_id = m.tenant_id
		        AND rrm.message_id = m.id
		  )`
		}
	}

	localMsgTS, msgTzArg := localTimestampSQL("m.created_at", 5, bounds)
	legacyBucketQuery := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT to_char(%s, 'YYYY-MM-DD') AS local_date,
		       EXTRACT(HOUR FROM %s)::int AS local_hour,
		       COUNT(*)::int AS executed_count
		FROM accessible_rooms ar
		JOIN messages m
		  ON m.room_id = ar.room_id
		 AND m.tenant_id = $1
		WHERE m.fired_routine_id IS NOT NULL
		  AND m.created_at >= $3
		  AND m.created_at < $4
		  AND %s
		  AND %s
		  %s
		GROUP BY 1, 2
	`, localMsgTS, localMsgTS, visibleMessageCutoff, notWithdrawnMessagePredicate, dedupeClause)

	legacyBucketRows, fbErr := r.pool.Query(ctx, legacyBucketQuery, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC, msgTzArg)
	if fbErr != nil {
		if isUndefinedTableOrColumn(fbErr) {
			return buckets, stats, nil
		}
		return nil, nil, fbErr
	}
	defer legacyBucketRows.Close()
	for legacyBucketRows.Next() {
		var b ActivityBucketFact
		var c int
		if scanErr := legacyBucketRows.Scan(&b.LocalDate, &b.LocalHour, &c); scanErr != nil {
			return nil, nil, scanErr
		}
		b.AutomationsExecuted = c
		b.AutonomyEvents = c
		buckets = append(buckets, b)
	}
	if rowsErr := legacyBucketRows.Err(); rowsErr != nil {
		return nil, nil, rowsErr
	}

	legacyStatsQuery := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT m.fired_routine_id,
		       COALESCE(rem.name, 'Automation') AS routine_name,
		       COUNT(*)::int AS trigger_count
		FROM accessible_rooms ar
		JOIN messages m
		  ON m.room_id = ar.room_id
		 AND m.tenant_id = $1
		LEFT JOIN room_reminders rem
		  ON rem.id = m.fired_routine_id
		 AND rem.tenant_id = m.tenant_id
		WHERE m.fired_routine_id IS NOT NULL
		  AND m.created_at >= $3
		  AND m.created_at < $4
		  AND %s
		  AND %s
		  %s
		GROUP BY 1, 2
	`, visibleMessageCutoff, notWithdrawnMessagePredicate, dedupeClause)

	legacyStatRows, fbStatErr := r.pool.Query(ctx, legacyStatsQuery, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC)
	if fbStatErr != nil {
		if isUndefinedTableOrColumn(fbStatErr) {
			return buckets, stats, nil
		}
		return nil, nil, fbStatErr
	}
	defer legacyStatRows.Close()
	for legacyStatRows.Next() {
		var st AutomationSummaryFact
		st.Status = "legacy_triggered"
		if scanErr := legacyStatRows.Scan(&st.RoutineID, &st.RoutineName, &st.Count); scanErr != nil {
			return nil, nil, scanErr
		}
		stats = append(stats, st)
	}
	if rowsErr := legacyStatRows.Err(); rowsErr != nil {
		return nil, nil, rowsErr
	}

	return buckets, stats, nil
}

func (r *postgresReader) readModelUsage(ctx context.Context, tenantID, humanActorID string, bounds WindowBounds) ([]ModelUsageFact, error) {
	// Query the exact period's UTC daily buckets cleanly without spurious +/-1 day padding,
	// and return ALL matching (provider, model) groups (no pre-aggregation LIMIT) so totals
	// are computed across every matching row before top-N display slicing.
	startDay := bounds.StartLocalDate.Format("2006-01-02")
	endDay := bounds.EndLocalDate.Format("2006-01-02")
	agentVis := visibleAgentPredicate("reg", "$2")

	query := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT to_char(b.bucket_day, 'YYYY-MM-DD') AS bucket_day,
		       b.provider,
		       b.model,
		       COALESCE(SUM(b.run_count), 0)::int AS run_count,
		       COALESCE(SUM(b.local_tokens), 0)::bigint AS local_tokens,
		       COALESCE(SUM(b.cloud_tokens), 0)::bigint AS cloud_tokens,
		       COALESCE(SUM(b.input_tokens + b.cache_read_tokens + b.cache_write_tokens + b.output_tokens), 0)::bigint AS total_tokens,
		       COALESCE(SUM(b.estimated_cost_microusd), 0)::bigint AS estimated_cost_microusd
		FROM agent_usage_buckets b
		LEFT JOIN agent_registrations reg
		  ON reg.actor_id = b.agent_actor_id
		 AND reg.tenant_id = b.tenant_id
		LEFT JOIN accessible_rooms ar
		  ON b.room_id <> ''
		 AND ar.room_id = b.room_id
		WHERE b.tenant_id = $1
		  AND b.bucket_day >= $3::date
		  AND b.bucket_day <= $4::date
		  AND (
		      b.agent_actor_id = ''
		      OR (reg.actor_id IS NOT NULL AND %s)
		  )
		  AND (
		      b.room_id = ''
		      OR (ar.room_id IS NOT NULL AND ar.left_at IS NULL)
		  )
		GROUP BY b.bucket_day, b.provider, b.model
	`, agentVis)

	rows, err := r.pool.Query(ctx, query, tenantID, humanActorID, startDay, endDay)
	if err != nil {
		if isUndefinedTableOrColumn(err) {
			r.logger.Debug("wrapped: optional agent_usage_buckets table skipped", "error", err)
			return nil, nil
		}
		return nil, err
	}
	defer rows.Close()

	var out []ModelUsageFact
	for rows.Next() {
		var f ModelUsageFact
		if scanErr := rows.Scan(
			&f.BucketDay,
			&f.Provider,
			&f.Model,
			&f.RunCount,
			&f.LocalTokens,
			&f.CloudTokens,
			&f.TotalTokens,
			&f.EstimatedCostMicroUSD,
		); scanErr != nil {
			return nil, scanErr
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

func (r *postgresReader) readKnowledgeGrowth(ctx context.Context, tenantID, humanActorID string, startUTC, endUTC time.Time) (KnowledgeGrowthFacts, error) {
	var facts KnowledgeGrowthFacts
	agentVis := visibleAgentPredicate("reg", "$2")

	userMem, err := r.optionalCount(ctx, `
		SELECT COUNT(*)::int
		FROM user_memory_revisions
		WHERE tenant_id = $1 AND owner_actor_id = $2
		  AND created_at >= $3 AND created_at < $4
	`, tenantID, humanActorID, startUTC, endUTC)
	if err != nil {
		return KnowledgeGrowthFacts{}, err
	}

	agentMem, err := r.optionalCount(ctx, fmt.Sprintf(`
		SELECT COUNT(*)::int
		FROM agent_memory_revisions amr
		JOIN agent_registrations reg
		  ON reg.agent_management_id = amr.agent_id
		 AND reg.tenant_id = $1
		 AND reg.status = 'active'
		WHERE amr.created_at >= $3 AND amr.created_at < $4
		  AND %s
	`, agentVis), tenantID, humanActorID, startUTC, endUTC)
	if err != nil {
		return KnowledgeGrowthFacts{}, err
	}
	facts.MemoriesAdded = userMem + agentMem

	facts.RulesAdded, err = r.optionalCount(ctx, `
		SELECT COUNT(*)::int
		FROM proactive_guidelines
		WHERE tenant_id = $1 AND owner_actor_id = $2
		  AND created_at >= $3 AND created_at < $4
	`, tenantID, humanActorID, startUTC, endUTC)
	if err != nil {
		return KnowledgeGrowthFacts{}, err
	}

	facts.DocsCreated, err = r.optionalCount(ctx, accessibleRoomsCTE+`
		SELECT COUNT(*)::int
		FROM documents d
		WHERE d.tenant_id = $1
		  AND d.status = 'active'
		  AND d.created_at >= $3 AND d.created_at < $4
		  AND (
		      EXISTS (
		          SELECT 1
		          FROM document_context_bindings dcb
		          JOIN accessible_rooms ar
		            ON ar.room_id = dcb.room_id
		          WHERE dcb.document_id = d.id
		            AND dcb.tenant_id = d.tenant_id
		            AND dcb.binding_kind = 'room'
		            AND dcb.status = 'active'
		            AND ar.left_at IS NULL
		      )
		      OR (
		          (d.owner_actor_id = $2 OR d.creator_actor_id = $2)
		          AND NOT EXISTS (
		              SELECT 1
		              FROM document_context_bindings dcb
		              WHERE dcb.document_id = d.id
		                AND dcb.tenant_id = d.tenant_id
		                AND dcb.binding_kind = 'room'
		                AND dcb.status = 'active'
		          )
		      )
		  )
	`, tenantID, humanActorID, startUTC, endUTC)
	if err != nil {
		return KnowledgeGrowthFacts{}, err
	}

	facts.LivePanelsCreated, err = r.optionalCount(ctx, `
		SELECT COUNT(*)::int
		FROM pinned_widgets
		WHERE tenant_id = $1 AND owner_actor_id = $2
		  AND created_at >= $3 AND created_at < $4
	`, tenantID, humanActorID, startUTC, endUTC)
	if err != nil {
		return KnowledgeGrowthFacts{}, err
	}

	facts.WorkItemsCreated, err = r.optionalCount(ctx, accessibleRoomsCTE+`
		SELECT COUNT(*)::int
		FROM work_items wi
		WHERE wi.tenant_id = $1
		  AND wi.archived_at IS NULL
		  AND wi.created_at >= $3 AND wi.created_at < $4
		  AND (
		      EXISTS (
		          SELECT 1
		          FROM work_item_room_links wirl
		          JOIN accessible_rooms ar
		            ON ar.room_id = wirl.room_id
		          WHERE wirl.work_item_id = wi.id
		            AND wirl.tenant_id = wi.tenant_id
		            AND ar.left_at IS NULL
		      )
		      OR (
		          wi.created_by_actor_id = $2
		          AND NOT EXISTS (
		              SELECT 1
		              FROM work_item_room_links wirl
		              WHERE wirl.work_item_id = wi.id
		                AND wirl.tenant_id = wi.tenant_id
		          )
		      )
		  )
	`, tenantID, humanActorID, startUTC, endUTC)
	if err != nil {
		return KnowledgeGrowthFacts{}, err
	}

	facts.VoiceSessions, err = r.optionalCount(ctx, accessibleRoomsCTE+`
		SELECT COUNT(*)::int
		FROM voice_sessions vs
		JOIN accessible_rooms ar
		  ON ar.room_id = vs.room_id
		WHERE vs.tenant_id = $1
		  AND vs.created_at >= $3 AND vs.created_at < $4
		  AND ar.left_at IS NULL
	`, tenantID, humanActorID, startUTC, endUTC)
	if err != nil {
		return KnowledgeGrowthFacts{}, err
	}

	return facts, nil
}

func (r *postgresReader) readEnabledSkillsCount(ctx context.Context, tenantID, humanActorID string) (int, error) {
	agentVis := visibleAgentPredicate("reg", "$2")
	return r.optionalCount(ctx, fmt.Sprintf(`
		SELECT COUNT(DISTINCT b.skill_id)::int
		FROM agent_skill_bindings b
		JOIN agent_registrations reg
		  ON reg.actor_id = b.agent_actor_id
		 AND reg.tenant_id = b.tenant_id
		 AND reg.status = 'active'
		WHERE b.tenant_id = $1
		  AND b.enabled = true
		  AND b.deleted_at IS NULL
		  AND %s
	`, agentVis), tenantID, humanActorID)
}

func (r *postgresReader) readChannels(ctx context.Context, tenantID, accountID, humanActorID string) ([]ChannelFact, error) {
	var channels []ChannelFact

	rows, err := r.pool.Query(ctx, `
		SELECT provider
		FROM im_channel_bindings
		WHERE tenant_id = $1
		  AND human_actor_id = $2
		  AND enabled = true
		GROUP BY provider
		ORDER BY provider ASC
	`, tenantID, humanActorID)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var provider string
			if scanErr := rows.Scan(&provider); scanErr != nil {
				return nil, scanErr
			}
			channels = append(channels, ChannelFact{
				ID:     provider,
				Label:  channelDisplayName(provider),
				Active: true,
			})
		}
		if rowsErr := rows.Err(); rowsErr != nil {
			return nil, rowsErr
		}
	} else if !isUndefinedTableOrColumn(err) {
		return nil, err
	}

	if strings.TrimSpace(accountID) != "" {
		phones, phoneErr := r.optionalCount(ctx, `
			SELECT COUNT(*)::int
			FROM paired_phones
			WHERE account_id = $1 AND approved_at IS NOT NULL AND removed_at IS NULL
		`, accountID)
		if phoneErr != nil {
			return nil, phoneErr
		}
		if phones > 0 {
			channels = append(channels, ChannelFact{
				ID:     "mobile_app",
				Label:  "Mobile App",
				Active: true,
			})
		}
	}

	return channels, nil
}

func selectHighlightRoomID(rooms []RoomActivityFact) string {
	var best RoomActivityFact
	for _, rm := range rooms {
		if rm.MessageCount <= 0 || strings.TrimSpace(rm.RoomID) == "" {
			continue
		}
		if best.RoomID == "" || rm.MessageCount > best.MessageCount ||
			(rm.MessageCount == best.MessageCount && rm.RoomID < best.RoomID) {
			best = rm
		}
	}
	return best.RoomID
}

func deviceKindFromPlatform(platform string) string {
	switch strings.ToLower(strings.TrimSpace(platform)) {
	case "darwin":
		return DeviceKindLaptop
	case "win32":
		return DeviceKindDesktop
	case "linux":
		return DeviceKindServer
	default:
		return DeviceKindLaptop
	}
}

func (r *postgresReader) readDevices(ctx context.Context, tenantID, accountID, humanActorID string) ([]DeviceFact, error) {
	var devices []DeviceFact

	rows, err := r.pool.Query(ctx, `
		SELECT computer_id,
		       display_name,
		       COALESCE(platform, '') AS platform,
		       COALESCE(status, 'offline') AS status
		FROM local_computers
		WHERE owner_tenant_id = $1
		  AND owner_actor_id = $2
		  AND removed_at IS NULL
		ORDER BY (status = 'online') DESC, last_seen_at DESC NULLS LAST, computer_id ASC
		LIMIT 12
	`, tenantID, humanActorID)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var id, label, platform, status string
			if scanErr := rows.Scan(&id, &label, &platform, &status); scanErr != nil {
				return nil, scanErr
			}
			normStatus := "offline"
			if strings.EqualFold(strings.TrimSpace(status), "online") {
				normStatus = "online"
			}
			devices = append(devices, DeviceFact{
				ID:     id,
				Label:  strings.TrimSpace(label),
				Kind:   deviceKindFromPlatform(platform),
				Status: normStatus,
			})
		}
		if rowsErr := rows.Err(); rowsErr != nil {
			return nil, rowsErr
		}
	} else if !isUndefinedTableOrColumn(err) {
		return nil, err
	}

	if strings.TrimSpace(accountID) != "" {
		phones, phoneErr := r.optionalCount(ctx, `
			SELECT COUNT(*)::int
			FROM paired_phones
			WHERE account_id = $1 AND approved_at IS NOT NULL AND removed_at IS NULL
		`, accountID)
		if phoneErr != nil {
			return nil, phoneErr
		}
		if phones > 0 {
			devices = append(devices, DeviceFact{
				ID:     "paired_mobile",
				Label:  "Mobile App",
				Kind:   DeviceKindMobile,
				Status: "online",
			})
		}
	}

	return devices, nil
}

func (r *postgresReader) readHighlightRoomDaily(
	ctx context.Context,
	tenantID, humanActorID, roomID string,
	bounds WindowBounds,
) ([]RoomDailyCountFact, error) {
	localTS, tzArg := localTimestampSQL("m.created_at", 6, bounds)
	authorVis := visibleMessageAuthorPredicate("a", "reg", "$2")
	query := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT to_char(%s, 'YYYY-MM-DD') AS local_date,
		       COUNT(*)::int AS msg_count
		FROM accessible_rooms ar
		JOIN messages m
		  ON m.room_id = ar.room_id
		 AND m.tenant_id = $1
		LEFT JOIN actors a
		  ON a.id = m.author_actor_id
		 AND a.tenant_id = m.tenant_id
		LEFT JOIN agent_registrations reg
		  ON reg.actor_id = m.author_actor_id
		 AND reg.tenant_id = m.tenant_id
		WHERE ar.room_id = $3
		  AND m.message_kind = 'conversation'
		  AND m.created_at >= $4
		  AND m.created_at < $5
		  AND %s
		  AND %s
		  AND %s
		GROUP BY 1
		ORDER BY 1 ASC
	`, localTS, visibleMessageCutoff, notWithdrawnMessagePredicate, authorVis)

	rows, err := r.pool.Query(ctx, query, tenantID, humanActorID, roomID, bounds.StartUTC, bounds.EndUTC, tzArg)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []RoomDailyCountFact
	for rows.Next() {
		var item RoomDailyCountFact
		if scanErr := rows.Scan(&item.LocalDate, &item.Count); scanErr != nil {
			return nil, scanErr
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (r *postgresReader) readRunDurations(
	ctx context.Context,
	tenantID, humanActorID string,
	bounds WindowBounds,
) ([]RunDurationFact, error) {
	localTS, tzArg := localTimestampSQL("COALESCE(run.started_at, run.created_at)", 5, bounds)
	agentVis := visibleAgentPredicate("reg", "$2")
	// Exclude runs longer than 3 hours (likely waiting for external/user input rather than active work).
	query := accessibleRoomsCTE + fmt.Sprintf(`
		SELECT to_char(%s, 'YYYY-MM-DD') AS local_date,
		       COALESCE(NULLIF(btrim(ar.room_title), ''), NULLIF(btrim(a.display_name), ''), 'Agent') AS seg_label,
		       COALESCE(SUM(EXTRACT(EPOCH FROM (run.finished_at - run.started_at)) / 3600.0), 0)::double precision AS total_hours,
		       COUNT(*)::int AS run_count
		FROM agent_local_runs run
		JOIN agent_execution_contexts ctx
		  ON ctx.context_key = run.context_key
		JOIN agent_registrations reg
		  ON reg.actor_id = ctx.agent_actor_id
		 AND reg.tenant_id = ctx.tenant_id
		LEFT JOIN actors a
		  ON a.id = ctx.agent_actor_id
		 AND a.tenant_id = ctx.tenant_id
		LEFT JOIN accessible_rooms ar
		  ON ar.room_id = COALESCE(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''))
		WHERE ctx.tenant_id = $1
		  AND run.created_at >= $3
		  AND run.created_at < $4
		  AND run.started_at IS NOT NULL
		  AND run.finished_at IS NOT NULL
		  AND run.finished_at > run.started_at
		  AND (run.finished_at - run.started_at) <= interval '3 hours'
		  AND %s
		  AND (
		      COALESCE(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, '')) IS NULL
		      OR (ar.room_id IS NOT NULL AND ar.left_at IS NULL)
		  )
		GROUP BY 1, 2
	`, localTS, agentVis)

	rows, err := r.pool.Query(ctx, query, tenantID, humanActorID, bounds.StartUTC, bounds.EndUTC, tzArg)
	if err != nil {
		if isUndefinedTableOrColumn(err) {
			r.logger.Debug("wrapped: optional agent_local_runs duration query skipped", "error", err)
			return nil, nil
		}
		return nil, err
	}
	defer rows.Close()

	var out []RunDurationFact
	for rows.Next() {
		var item RunDurationFact
		if scanErr := rows.Scan(&item.LocalDate, &item.Label, &item.Hours, &item.Count); scanErr != nil {
			return nil, scanErr
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// optionalCount returns 0 only when the queried optional table/column does not exist
// or yields pgx.ErrNoRows. All unexpected database errors are propagated cleanly.
func (r *postgresReader) optionalCount(ctx context.Context, query string, args ...any) (int, error) {
	var count int
	err := r.pool.QueryRow(ctx, query, args...).Scan(&count)
	if err != nil {
		if isUndefinedTableOrColumn(err) || errors.Is(err, pgx.ErrNoRows) {
			return 0, nil
		}
		return 0, err
	}
	return count, nil
}

func channelDisplayName(provider string) string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "wechat":
		return "WeChat"
	case "telegram":
		return "Telegram"
	case "discord":
		return "Discord"
	case "feishu":
		return "Feishu"
	case "slack":
		return "Slack"
	case "dingtalk":
		return "DingTalk"
	case "matrix":
		return "Matrix"
	case "mattermost":
		return "Mattermost"
	case "imessage":
		return "iMessage"
	default:
		if provider == "" {
			return "Channel"
		}
		return strings.ToUpper(provider[:1]) + provider[1:]
	}
}
