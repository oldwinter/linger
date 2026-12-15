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

func (r *postgresReader) ReadSnapshot(ctx context.Context, input QueryInput, bounds WindowBounds) (RawSnapshot, error) {
	if r.pool == nil {
		return RawSnapshot{}, nil
	}

	var snap RawSnapshot

	// 1. InstalledAt (earliest of human actor creation or first message in tenant).
	installedAt, err := r.readInstalledAt(ctx, input.TenantID, input.HumanActorID)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read installed_at: %w", err)
	}
	snap.InstalledAt = installedAt

	// 2. Available years from tenant messages.
	years, err := r.readAvailableYears(ctx, input.TenantID, bounds.TZOffsetMinutes)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read available years: %w", err)
	}
	snap.AvailableYears = years

	// 3. Messages metadata (strictly accessible rooms, never reads message body).
	messages, err := r.readMessages(ctx, input.TenantID, input.HumanActorID, bounds.StartUTC, bounds.EndUTC)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read messages: %w", err)
	}
	snap.Messages = messages

	// 4. Agent runs metadata.
	runs, err := r.readAgentRuns(ctx, input.TenantID, bounds.StartUTC, bounds.EndUTC)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read agent runs: %w", err)
	}
	snap.AgentRuns = runs

	// 5. Automation runs (routine_runs primary; fallback to legacy fired_routine_id messages).
	autos, err := r.readAutomationRuns(ctx, input.TenantID, bounds.StartUTC, bounds.EndUTC)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read automation runs: %w", err)
	}
	snap.AutomationRuns = autos

	// 6. Model usage buckets.
	models, err := r.readModelUsage(ctx, input.TenantID, bounds.StartLocalDate, bounds.EndLocalDate)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read model usage: %w", err)
	}
	snap.ModelUsage = models

	// 7. Knowledge growth + work items + voice sessions.
	knowledge, err := r.readKnowledgeGrowth(ctx, input.TenantID, input.HumanActorID, bounds.StartUTC, bounds.EndUTC)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read knowledge growth: %w", err)
	}
	snap.Knowledge = knowledge

	// 8. Channels used (IM bindings + paired phones).
	channels, err := r.readChannels(ctx, input.TenantID, input.AccountID, input.HumanActorID)
	if err != nil {
		return RawSnapshot{}, fmt.Errorf("wrapped read channels: %w", err)
	}
	snap.Channels = channels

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

	var firstMsg *time.Time
	err = r.pool.QueryRow(ctx, `
		SELECT MIN(created_at)
		FROM messages
		WHERE tenant_id = $1
	`, tenantID).Scan(&firstMsg)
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

func (r *postgresReader) readAvailableYears(ctx context.Context, tenantID string, tzOffsetMinutes int) ([]int, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT DISTINCT EXTRACT(YEAR FROM (created_at - ($2::int * interval '1 minute')))::int AS local_year
		FROM messages
		WHERE tenant_id = $1
		ORDER BY local_year ASC
	`, tenantID, tzOffsetMinutes)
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

func (r *postgresReader) readMessages(ctx context.Context, tenantID, humanActorID string, startUTC, endUTC time.Time) ([]MessageFact, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT m.room_id,
		       COALESCE(r.name, '') AS room_title,
		       m.author_actor_id,
		       COALESCE(a.kind, '') AS author_kind,
		       COALESCE(a.display_name, '') AS author_name,
		       COALESCE(reg.avatar_key, '') AS author_avatar,
		       COALESCE(reg.agent_type, '') AS agent_type,
		       (r.direct_human_actor_id IS NOT NULL) AS is_direct_room,
		       (m.fired_routine_id IS NOT NULL) AS fired_routine,
		       m.created_at
		FROM messages m
		JOIN rooms r
		  ON r.id = m.room_id
		 AND r.tenant_id = m.tenant_id
		 AND r.deleted_at IS NULL
		LEFT JOIN actors a
		  ON a.id = m.author_actor_id
		 AND a.tenant_id = m.tenant_id
		LEFT JOIN agent_registrations reg
		  ON reg.actor_id = m.author_actor_id
		 AND reg.tenant_id = m.tenant_id
		 AND reg.status = 'active'
		WHERE m.tenant_id = $1
		  AND m.created_at >= $2
		  AND m.created_at < $3
		  AND (
		      r.direct_human_actor_id = $4
		      OR r.created_by_actor_id = $4
		      OR EXISTS (
		          SELECT 1
		          FROM room_members rm
		          WHERE rm.tenant_id = m.tenant_id
		            AND rm.room_id = m.room_id
		            AND rm.actor_id = $4
		      )
		  )
		ORDER BY m.created_at ASC
	`, tenantID, startUTC, endUTC, humanActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []MessageFact
	for rows.Next() {
		var f MessageFact
		if err := rows.Scan(
			&f.RoomID,
			&f.RoomTitle,
			&f.AuthorActorID,
			&f.AuthorKind,
			&f.AuthorName,
			&f.AuthorAvatar,
			&f.AgentType,
			&f.IsDirectRoom,
			&f.FiredRoutine,
			&f.CreatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

func (r *postgresReader) readAgentRuns(ctx context.Context, tenantID string, startUTC, endUTC time.Time) ([]AgentRunFact, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT ctx.agent_actor_id,
		       COALESCE(a.display_name, '') AS agent_name,
		       COALESCE(reg.avatar_key, '') AS agent_avatar,
		       COALESCE(reg.agent_type, 'general') AS agent_type,
		       COALESCE(ctx.context_kind, '') AS context_kind,
		       COALESCE(run.status, '') AS status,
		       run.created_at
		FROM agent_local_runs run
		JOIN agent_execution_contexts ctx
		  ON ctx.context_key = run.context_key
		LEFT JOIN actors a
		  ON a.id = ctx.agent_actor_id
		 AND a.tenant_id = ctx.tenant_id
		LEFT JOIN agent_registrations reg
		  ON reg.actor_id = ctx.agent_actor_id
		 AND reg.tenant_id = ctx.tenant_id
		 AND reg.status = 'active'
		WHERE ctx.tenant_id = $1
		  AND run.created_at >= $2
		  AND run.created_at < $3
		ORDER BY run.created_at ASC
	`, tenantID, startUTC, endUTC)
	if err != nil {
		if isUndefinedTableOrColumn(err) {
			r.logger.Debug("wrapped: optional agent_local_runs table skipped", "error", err)
			return nil, nil
		}
		return nil, err
	}
	defer rows.Close()

	var out []AgentRunFact
	for rows.Next() {
		var f AgentRunFact
		if err := rows.Scan(
			&f.AgentActorID,
			&f.AgentName,
			&f.AgentAvatar,
			&f.AgentType,
			&f.ContextKind,
			&f.Status,
			&f.CreatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

func (r *postgresReader) readAutomationRuns(ctx context.Context, tenantID string, startUTC, endUTC time.Time) ([]AutomationRunFact, error) {
	rows, err := r.pool.Query(ctx, `
		SELECT rr.routine_id,
		       COALESCE(rem.name, 'Automation') AS routine_name,
		       rr.status,
		       rr.started_at
		FROM routine_runs rr
		LEFT JOIN room_reminders rem
		  ON rem.id = rr.routine_id
		 AND rem.tenant_id = rr.tenant_id
		WHERE rr.tenant_id = $1
		  AND rr.started_at >= $2
		  AND rr.started_at < $3
		ORDER BY rr.started_at ASC
	`, tenantID, startUTC, endUTC)
	if err == nil {
		defer rows.Close()
		var out []AutomationRunFact
		for rows.Next() {
			var f AutomationRunFact
			if scanErr := rows.Scan(&f.RoutineID, &f.RoutineName, &f.Status, &f.StartedAt); scanErr != nil {
				return nil, scanErr
			}
			out = append(out, f)
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
		if len(out) > 0 {
			return out, nil
		}
	} else if !isUndefinedTableOrColumn(err) {
		return nil, err
	}

	// Fallback to legacy fired_routine_id messages when routine_runs has no entries.
	fallbackRows, fbErr := r.pool.Query(ctx, `
		SELECT m.fired_routine_id,
		       COALESCE(rem.name, 'Automation') AS routine_name,
		       m.created_at
		FROM messages m
		LEFT JOIN room_reminders rem
		  ON rem.id = m.fired_routine_id
		 AND rem.tenant_id = m.tenant_id
		WHERE m.tenant_id = $1
		  AND m.fired_routine_id IS NOT NULL
		  AND m.created_at >= $2
		  AND m.created_at < $3
		ORDER BY m.created_at ASC
	`, tenantID, startUTC, endUTC)
	if fbErr != nil {
		if isUndefinedTableOrColumn(fbErr) {
			return nil, nil
		}
		return nil, fbErr
	}
	defer fallbackRows.Close()

	var fallback []AutomationRunFact
	for fallbackRows.Next() {
		var f AutomationRunFact
		f.Status = "succeeded"
		if scanErr := fallbackRows.Scan(&f.RoutineID, &f.RoutineName, &f.StartedAt); scanErr != nil {
			return nil, scanErr
		}
		fallback = append(fallback, f)
	}
	return fallback, fallbackRows.Err()
}

func (r *postgresReader) readModelUsage(ctx context.Context, tenantID string, startLocalDate, endLocalDate time.Time) ([]ModelUsageFact, error) {
	// Pad bucket_day window by +/-1 day to tolerate UTC vs local boundary offsets cleanly.
	startDay := startLocalDate.AddDate(0, 0, -1).Format("2006-01-02")
	endDay := endLocalDate.AddDate(0, 0, 1).Format("2006-01-02")
	rows, err := r.pool.Query(ctx, `
		SELECT provider,
		       model,
		       COALESCE(SUM(run_count), 0)::int AS run_count,
		       COALESCE(SUM(local_tokens), 0)::bigint AS local_tokens,
		       COALESCE(SUM(cloud_tokens), 0)::bigint AS cloud_tokens,
		       COALESCE(SUM(input_tokens + cache_read_tokens + cache_write_tokens + output_tokens), 0)::bigint AS total_tokens
		FROM agent_usage_buckets
		WHERE tenant_id = $1
		  AND bucket_day >= $2::date
		  AND bucket_day <= $3::date
		GROUP BY provider, model
		ORDER BY run_count DESC, total_tokens DESC
		LIMIT 20
	`, tenantID, startDay, endDay)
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
		if scanErr := rows.Scan(&f.Provider, &f.Model, &f.RunCount, &f.LocalTokens, &f.CloudTokens, &f.TotalTokens); scanErr != nil {
			return nil, scanErr
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

func (r *postgresReader) readKnowledgeGrowth(ctx context.Context, tenantID, humanActorID string, startUTC, endUTC time.Time) (KnowledgeGrowthFacts, error) {
	var facts KnowledgeGrowthFacts

	facts.MemoriesAdded = r.optionalCount(ctx, `
		SELECT COUNT(*)::int
		FROM user_memory_revisions
		WHERE tenant_id = $1 AND owner_actor_id = $2
		  AND created_at >= $3 AND created_at < $4
	`, tenantID, humanActorID, startUTC, endUTC)

	facts.MemoriesAdded += r.optionalCount(ctx, `
		SELECT COUNT(*)::int
		FROM agent_memory_revisions amr
		JOIN agent_registrations reg ON reg.agent_management_id = amr.agent_id
		WHERE reg.tenant_id = $1
		  AND amr.created_at >= $2 AND amr.created_at < $3
	`, tenantID, startUTC, endUTC)

	facts.RulesAdded = r.optionalCount(ctx, `
		SELECT COUNT(*)::int
		FROM proactive_guidelines
		WHERE tenant_id = $1 AND owner_actor_id = $2
		  AND created_at >= $3 AND created_at < $4
	`, tenantID, humanActorID, startUTC, endUTC)

	facts.SkillsUsed = r.optionalCount(ctx, `
		SELECT COUNT(DISTINCT skill_id)::int
		FROM agent_skill_bindings
		WHERE tenant_id = $1 AND enabled = true AND deleted_at IS NULL
	`, tenantID)

	facts.DocsCreated = r.optionalCount(ctx, `
		SELECT COUNT(*)::int
		FROM documents
		WHERE tenant_id = $1
		  AND status <> 'trashed'
		  AND created_at >= $2 AND created_at < $3
	`, tenantID, startUTC, endUTC)

	facts.LivePanelsCreated = r.optionalCount(ctx, `
		SELECT COUNT(*)::int
		FROM pinned_widgets
		WHERE tenant_id = $1 AND owner_actor_id = $2
		  AND created_at >= $3 AND created_at < $4
	`, tenantID, humanActorID, startUTC, endUTC)

	facts.WorkItemsCreated = r.optionalCount(ctx, `
		SELECT COUNT(*)::int
		FROM work_items
		WHERE tenant_id = $1
		  AND created_at >= $2 AND created_at < $3
	`, tenantID, startUTC, endUTC)

	facts.VoiceSessions = r.optionalCount(ctx, `
		SELECT COUNT(*)::int
		FROM voice_sessions
		WHERE tenant_id = $1
		  AND created_at >= $2 AND created_at < $3
	`, tenantID, startUTC, endUTC)

	return facts, nil
}

func (r *postgresReader) readChannels(ctx context.Context, tenantID, accountID, humanActorID string) ([]ChannelFact, error) {
	var channels []ChannelFact

	rows, err := r.pool.Query(ctx, `
		SELECT DISTINCT provider, enabled
		FROM im_channel_bindings
		WHERE tenant_id = $1
		  AND human_actor_id = $2
		  AND enabled = true
		ORDER BY provider ASC
	`, tenantID, humanActorID)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var provider string
			var enabled bool
			if scanErr := rows.Scan(&provider, &enabled); scanErr != nil {
				return nil, scanErr
			}
			channels = append(channels, ChannelFact{
				ID:     provider,
				Label:  channelDisplayName(provider),
				Active: enabled,
			})
		}
		if rowsErr := rows.Err(); rowsErr != nil {
			return nil, rowsErr
		}
	} else if !isUndefinedTableOrColumn(err) {
		return nil, err
	}

	if strings.TrimSpace(accountID) != "" {
		phones := r.optionalCount(ctx, `
			SELECT COUNT(*)::int
			FROM paired_phones
			WHERE account_id = $1 AND approved_at IS NOT NULL AND removed_at IS NULL
		`, accountID)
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

func (r *postgresReader) optionalCount(ctx context.Context, query string, args ...any) int {
	var count int
	err := r.pool.QueryRow(ctx, query, args...).Scan(&count)
	if err != nil {
		if isUndefinedTableOrColumn(err) || errors.Is(err, pgx.ErrNoRows) {
			return 0
		}
		r.logger.Debug("wrapped: optional metric query skipped", "error", err)
		return 0
	}
	return count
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
