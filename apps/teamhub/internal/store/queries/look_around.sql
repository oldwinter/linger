-- name: AuthorizeAgentLookAroundRead :one
SELECT registration.actor_id, registration.tenant_id, registration.agent_management_id,
       caller.id AS caller_actor_id
FROM agent_registrations registration
JOIN actors caller ON caller.tenant_id = registration.tenant_id
WHERE registration.actor_id = sqlc.arg(agent_actor_id)::text
  AND registration.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.status = 'active'
  AND registration.agent_type IN ('general', 'anotherme')
  AND caller.account_id = sqlc.arg(account_id)::text
  AND caller.kind = 'human'
  AND (
      registration.created_by_actor_id = caller.id
      OR registration.user_artifact_owner_actor_id = caller.id
      OR (registration.agent_type = 'anotherme' AND registration.represented_human_actor_id = caller.id)
      OR (registration.agent_type = 'general' AND registration.visibility_scope = 'workspace')
  );

-- name: AuthorizeAgentLookAroundWrite :one
SELECT registration.actor_id, registration.tenant_id, registration.agent_management_id,
       caller.id AS caller_actor_id
FROM agent_registrations registration
JOIN actors caller ON caller.tenant_id = registration.tenant_id
WHERE registration.actor_id = sqlc.arg(agent_actor_id)::text
  AND registration.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.status = 'active'
  AND registration.agent_type IN ('general', 'anotherme')
  AND caller.account_id = sqlc.arg(account_id)::text
  AND caller.kind = 'human'
  AND (
      registration.created_by_actor_id = caller.id
      OR registration.user_artifact_owner_actor_id = caller.id
      OR registration.represented_human_actor_id = caller.id
  );

-- name: GetAgentLookAroundConfig :one
SELECT agent_actor_id, tenant_id, enabled, cadence_preset, interval_hours, weekdays_only,
       active_hours_start, active_hours_end, timezone, max_duration_sec,
       max_active_suggestions, featured_suggestions_limit, consecutive_failures,
       auto_disabled_at, auto_disabled_reason, scope_repos_json, scope_channels_json,
       next_run_at, last_run_at, last_status, last_error, updated_by_actor_id,
       created_at, updated_at, last_fingerprint, focus_prompt
FROM agent_look_around_configs
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text;

-- name: GetAgentLookAroundConfigForUpdate :one
SELECT agent_actor_id, tenant_id, enabled, cadence_preset, interval_hours, weekdays_only,
       active_hours_start, active_hours_end, timezone, max_duration_sec,
       max_active_suggestions, featured_suggestions_limit, consecutive_failures,
       auto_disabled_at, auto_disabled_reason, scope_repos_json, scope_channels_json,
       next_run_at, last_run_at, last_status, last_error, updated_by_actor_id,
       created_at, updated_at, last_fingerprint, focus_prompt
FROM agent_look_around_configs
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
FOR UPDATE;

-- name: UpsertAgentLookAroundConfig :one
INSERT INTO agent_look_around_configs (
    agent_actor_id, tenant_id, enabled, cadence_preset, interval_hours, weekdays_only,
    active_hours_start, active_hours_end, timezone, max_duration_sec,
    max_active_suggestions, featured_suggestions_limit, consecutive_failures,
    auto_disabled_at, auto_disabled_reason, scope_repos_json, scope_channels_json,
    next_run_at, last_run_at, last_status, last_error, updated_by_actor_id, last_fingerprint,
    focus_prompt
)
VALUES (
    sqlc.arg(agent_actor_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(enabled)::boolean,
    sqlc.arg(cadence_preset)::text,
    sqlc.arg(interval_hours)::integer,
    sqlc.arg(weekdays_only)::boolean,
    sqlc.arg(active_hours_start)::integer,
    sqlc.arg(active_hours_end)::integer,
    sqlc.arg(timezone)::text,
    sqlc.arg(max_duration_sec)::integer,
    sqlc.arg(max_active_suggestions)::integer,
    sqlc.arg(featured_suggestions_limit)::integer,
    sqlc.arg(consecutive_failures)::integer,
    sqlc.narg(auto_disabled_at)::timestamptz,
    sqlc.arg(auto_disabled_reason)::text,
    sqlc.arg(scope_repos_json)::jsonb,
    sqlc.arg(scope_channels_json)::jsonb,
    sqlc.narg(next_run_at)::timestamptz,
    sqlc.narg(last_run_at)::timestamptz,
    sqlc.arg(last_status)::text,
    sqlc.arg(last_error)::text,
    sqlc.narg(updated_by_actor_id)::text,
    sqlc.arg(last_fingerprint)::text,
    sqlc.narg(focus_prompt)::text
)
ON CONFLICT (agent_actor_id) DO UPDATE SET
    enabled = EXCLUDED.enabled,
    cadence_preset = EXCLUDED.cadence_preset,
    interval_hours = EXCLUDED.interval_hours,
    weekdays_only = EXCLUDED.weekdays_only,
    active_hours_start = EXCLUDED.active_hours_start,
    active_hours_end = EXCLUDED.active_hours_end,
    timezone = EXCLUDED.timezone,
    max_duration_sec = EXCLUDED.max_duration_sec,
    max_active_suggestions = EXCLUDED.max_active_suggestions,
    featured_suggestions_limit = EXCLUDED.featured_suggestions_limit,
    consecutive_failures = EXCLUDED.consecutive_failures,
    auto_disabled_at = EXCLUDED.auto_disabled_at,
    auto_disabled_reason = EXCLUDED.auto_disabled_reason,
    scope_repos_json = EXCLUDED.scope_repos_json,
    scope_channels_json = EXCLUDED.scope_channels_json,
    next_run_at = EXCLUDED.next_run_at,
    last_run_at = EXCLUDED.last_run_at,
    last_status = EXCLUDED.last_status,
    last_error = EXCLUDED.last_error,
    updated_by_actor_id = EXCLUDED.updated_by_actor_id,
    last_fingerprint = EXCLUDED.last_fingerprint,
    focus_prompt = EXCLUDED.focus_prompt,
    updated_at = clock_timestamp()
RETURNING agent_actor_id, tenant_id, enabled, cadence_preset, interval_hours, weekdays_only,
          active_hours_start, active_hours_end, timezone, max_duration_sec,
          max_active_suggestions, featured_suggestions_limit, consecutive_failures,
          auto_disabled_at, auto_disabled_reason, scope_repos_json, scope_channels_json,
          next_run_at, last_run_at, last_status, last_error, updated_by_actor_id,
          created_at, updated_at, last_fingerprint, focus_prompt;

-- name: ReclaimExpiredRunningAgentLookAroundConfigs :execrows
UPDATE agent_look_around_configs
SET last_status = 'idle',
    updated_at = clock_timestamp()
WHERE last_status = 'running'
  AND (
      last_run_at IS NULL
      OR last_run_at + make_interval(secs => max_duration_sec + sqlc.arg(grace_seconds)::integer) <= sqlc.arg(now)::timestamptz
  );

-- name: RecoverInterruptedAgentLookAroundRuns :execrows
UPDATE agent_look_around_configs
SET last_status = 'idle',
    updated_at = clock_timestamp()
WHERE last_status = 'running';

-- name: ResumeInterruptedLookAroundJobs :execrows
UPDATE river_job
SET state = 'available',
    attempt = GREATEST(attempt - 1, 0)::smallint
WHERE queue = sqlc.arg(queue)::text
  AND kind = sqlc.arg(kind)::text
  AND state = 'running';

-- name: ListDueAgentLookAroundConfigs :many
SELECT c.agent_actor_id, c.tenant_id, c.enabled, c.cadence_preset, c.interval_hours, c.weekdays_only,
       c.active_hours_start, c.active_hours_end, c.timezone, c.max_duration_sec,
       c.max_active_suggestions, c.featured_suggestions_limit, c.consecutive_failures,
       c.auto_disabled_at, c.auto_disabled_reason, c.scope_repos_json, c.scope_channels_json,
       c.next_run_at, c.last_run_at, c.last_status, c.last_error, c.updated_by_actor_id,
       c.created_at, c.updated_at, c.last_fingerprint, c.focus_prompt
FROM agent_look_around_configs c
JOIN agent_registrations r
  ON r.actor_id = c.agent_actor_id
 AND r.tenant_id = c.tenant_id
 AND r.status = 'active'
WHERE c.enabled = true
  AND c.next_run_at IS NOT NULL
  AND c.next_run_at <= sqlc.arg(now)::timestamptz
  AND c.last_status <> 'running'
ORDER BY c.next_run_at ASC
LIMIT sqlc.arg(max_rows)::integer
FOR UPDATE OF c SKIP LOCKED;

-- name: WakeExpiredSnoozedAgentSuggestions :exec
UPDATE agent_suggestions
SET status = 'open',
    snoozed_until = NULL,
    updated_at = clock_timestamp()
WHERE status = 'snoozed'
  AND snoozed_until IS NOT NULL
  AND snoozed_until <= sqlc.arg(now)::timestamptz;

-- name: WakeExpiredSnoozedAgentSuggestionsForAgent :exec
UPDATE agent_suggestions
SET status = 'open',
    snoozed_until = NULL,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND status = 'snoozed'
  AND snoozed_until IS NOT NULL
  AND snoozed_until <= sqlc.arg(now)::timestamptz;

-- name: ListAgentSuggestions :many
SELECT id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
       dedupe_key, source_url, status, snoozed_until, promoted_work_item_id,
       created_at, updated_at
FROM agent_suggestions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
ORDER BY
    CASE status
        WHEN 'open' THEN 0
        WHEN 'snoozed' THEN 1
        WHEN 'promoted' THEN 2
        ELSE 3
    END,
    CASE priority
        WHEN 'urgent' THEN 0
        WHEN 'high' THEN 1
        WHEN 'medium' THEN 2
        ELSE 3
    END,
    created_at DESC,
    id DESC
LIMIT sqlc.arg(max_rows)::integer;

-- name: ListAgentSuggestionsByStatus :many
-- Uses idx_agent_suggestions_agent_status directly under generic cached plans.
SELECT id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
       dedupe_key, source_url, status, snoozed_until, promoted_work_item_id,
       created_at, updated_at
FROM agent_suggestions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND status = sqlc.arg(status)::text
ORDER BY
    CASE priority
        WHEN 'urgent' THEN 0
        WHEN 'high' THEN 1
        WHEN 'medium' THEN 2
        ELSE 3
    END,
    created_at DESC,
    id DESC
LIMIT sqlc.arg(max_rows)::integer;

-- name: ListOpenAgentSuggestionsForHuman :many
-- Read-only batch query across all active Agents readable by the calling Human.
-- Mirrors AuthorizeAgentLookAroundRead predicates verbatim and splits open vs.
-- due snoozed rows via UNION ALL so PostgreSQL uses idx_agent_suggestions_agent_status
-- and idx_agent_suggestions_snoozed_due without issuing UPDATE writes on GET.
WITH authorized_agents AS (
    SELECT registration.actor_id,
           coalesce(agent.display_name, '')::text AS agent_display_name
    FROM agent_registrations registration
    JOIN actors agent
      ON agent.id = registration.actor_id
     AND agent.tenant_id = registration.tenant_id
    JOIN actors caller
      ON caller.tenant_id = registration.tenant_id
    WHERE registration.tenant_id = sqlc.arg(tenant_id)::text
      AND registration.status = 'active'
      AND registration.agent_type IN ('general', 'anotherme')
      AND caller.account_id = sqlc.arg(account_id)::text
      AND caller.kind = 'human'
      AND (
          registration.created_by_actor_id = caller.id
          OR registration.user_artifact_owner_actor_id = caller.id
          OR (registration.agent_type = 'anotherme' AND registration.represented_human_actor_id = caller.id)
          OR (registration.agent_type = 'general' AND registration.visibility_scope = 'workspace')
      )
),
candidates AS (
    SELECT s.id, s.tenant_id, s.agent_actor_id, a.agent_display_name,
           s.title, s.summary, s.rationale, s.category, s.priority,
           s.dedupe_key, s.source_url,
           'open'::text AS status,
           NULL::timestamptz AS snoozed_until,
           s.promoted_work_item_id, s.created_at, s.updated_at
    FROM agent_suggestions s
    JOIN authorized_agents a ON a.actor_id = s.agent_actor_id
    WHERE s.tenant_id = sqlc.arg(tenant_id)::text
      AND s.status = 'open'
    UNION ALL
    SELECT s.id, s.tenant_id, s.agent_actor_id, a.agent_display_name,
           s.title, s.summary, s.rationale, s.category, s.priority,
           s.dedupe_key, s.source_url,
           'open'::text AS status,
           NULL::timestamptz AS snoozed_until,
           s.promoted_work_item_id, s.created_at, s.updated_at
    FROM agent_suggestions s
    JOIN authorized_agents a ON a.actor_id = s.agent_actor_id
    WHERE s.tenant_id = sqlc.arg(tenant_id)::text
      AND s.status = 'snoozed'
      AND s.snoozed_until IS NOT NULL
      AND s.snoozed_until <= sqlc.arg(now)::timestamptz
)
SELECT id, tenant_id, agent_actor_id, agent_display_name,
       title, summary, rationale, category, priority,
       dedupe_key, source_url, status, snoozed_until,
       promoted_work_item_id, created_at, updated_at
FROM candidates
ORDER BY
    CASE priority
        WHEN 'urgent' THEN 0
        WHEN 'high' THEN 1
        WHEN 'medium' THEN 2
        ELSE 3
    END,
    updated_at DESC,
    created_at DESC,
    id DESC
LIMIT sqlc.arg(max_rows)::integer;

-- name: ListDismissedAgentSuggestionDedupeKeys :many
-- Lightweight index-backed lookup for Look Around sweep prompt deduplication.
SELECT dedupe_key
FROM agent_suggestions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND status = 'dismissed'
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(max_rows)::integer;

-- name: CountActiveAgentSuggestions :one
SELECT count(*)::integer
FROM agent_suggestions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND status = 'open';

-- name: HasDismissedAgentSuggestionDedupeKey :one
SELECT EXISTS(
    SELECT 1
    FROM agent_suggestions
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND agent_actor_id = sqlc.arg(agent_actor_id)::text
      AND dedupe_key = sqlc.arg(dedupe_key)::text
      AND status = 'dismissed'
);

-- name: FindActiveAgentSuggestionByDedupeKey :one
SELECT id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
       dedupe_key, source_url, status, snoozed_until, promoted_work_item_id,
       created_at, updated_at
FROM agent_suggestions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND dedupe_key = sqlc.arg(dedupe_key)::text
  AND status IN ('open', 'snoozed')
ORDER BY created_at DESC
LIMIT 1;

-- name: GetAgentSuggestionByIDForUpdate :one
SELECT id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
       dedupe_key, source_url, status, snoozed_until, promoted_work_item_id,
       created_at, updated_at
FROM agent_suggestions
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
FOR UPDATE;

-- name: InsertAgentSuggestion :one
INSERT INTO agent_suggestions (
    id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
    dedupe_key, source_url, status
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(agent_actor_id)::text,
    sqlc.arg(title)::text,
    sqlc.arg(summary)::text,
    sqlc.arg(rationale)::text,
    sqlc.arg(category)::text,
    sqlc.arg(priority)::text,
    sqlc.arg(dedupe_key)::text,
    sqlc.narg(source_url)::text,
    'open'
)
RETURNING id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
          dedupe_key, source_url, status, snoozed_until, promoted_work_item_id,
          created_at, updated_at;

-- name: RefreshAgentSuggestion :one
UPDATE agent_suggestions
SET title = sqlc.arg(title)::text,
    summary = sqlc.arg(summary)::text,
    rationale = sqlc.arg(rationale)::text,
    category = sqlc.arg(category)::text,
    priority = sqlc.arg(priority)::text,
    source_url = sqlc.narg(source_url)::text,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
RETURNING id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
          dedupe_key, source_url, status, snoozed_until, promoted_work_item_id,
          created_at, updated_at;

-- name: MarkAgentSuggestionPromoted :one
UPDATE agent_suggestions
SET status = 'promoted',
    snoozed_until = NULL,
    promoted_work_item_id = sqlc.arg(promoted_work_item_id)::text,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
RETURNING id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
          dedupe_key, source_url, status, snoozed_until, promoted_work_item_id,
          created_at, updated_at;

-- name: MarkAgentSuggestionDismissed :one
UPDATE agent_suggestions
SET status = 'dismissed',
    snoozed_until = NULL,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
RETURNING id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
          dedupe_key, source_url, status, snoozed_until, promoted_work_item_id,
          created_at, updated_at;

-- name: MarkAgentSuggestionSnoozed :one
UPDATE agent_suggestions
SET status = 'snoozed',
    snoozed_until = sqlc.arg(snoozed_until)::timestamptz,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
RETURNING id, tenant_id, agent_actor_id, title, summary, rationale, category, priority,
          dedupe_key, source_url, status, snoozed_until, promoted_work_item_id,
          created_at, updated_at;

-- name: GetAgentLookAroundTeamHubWatermark :one
-- Lightweight zero-LLM TeamHub watermark for Stage-0 sweep fingerprint comparison.
SELECT
    coalesce((
        SELECT max(m.created_at)
        FROM messages m
        JOIN room_members rm
          ON rm.room_id = m.room_id
         AND rm.tenant_id = m.tenant_id
        WHERE rm.tenant_id = sqlc.arg(tenant_id)::text
          AND rm.actor_id = sqlc.arg(agent_actor_id)::text
          AND m.tenant_id = sqlc.arg(tenant_id)::text
          AND NOT EXISTS (
              SELECT 1 FROM agent_runtime_inputs withdrawn
              WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
                AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
          )
    ), TIMESTAMPTZ 'epoch')::timestamptz AS latest_message_at,
    coalesce((
        SELECT count(*)::bigint
        FROM messages m
        JOIN room_members rm
          ON rm.room_id = m.room_id
         AND rm.tenant_id = m.tenant_id
        WHERE rm.tenant_id = sqlc.arg(tenant_id)::text
          AND rm.actor_id = sqlc.arg(agent_actor_id)::text
          AND m.tenant_id = sqlc.arg(tenant_id)::text
          AND NOT EXISTS (
              SELECT 1 FROM agent_runtime_inputs withdrawn
              WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id
                AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
          )
    ), 0)::bigint AS room_message_count,
    coalesce((
        SELECT count(*)::bigint
        FROM work_items wi
        WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
          AND wi.archived_at IS NULL
          AND wi.state <> 'resolved'
    ), 0)::bigint AS open_work_items_count,
    coalesce((
        SELECT max(wi.updated_at)
        FROM work_items wi
        WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
          AND wi.archived_at IS NULL
          AND wi.state <> 'resolved'
    ), TIMESTAMPTZ 'epoch')::timestamptz AS latest_work_item_at,
    coalesce((
        SELECT count(*)::bigint
        FROM decisions d
        WHERE d.tenant_id = sqlc.arg(tenant_id)::text
          AND d.status = 'pending'
    ), 0)::bigint AS pending_decisions_count,
    coalesce((
        SELECT max(d.created_at)
        FROM decisions d
        WHERE d.tenant_id = sqlc.arg(tenant_id)::text
          AND d.status = 'pending'
    ), TIMESTAMPTZ 'epoch')::timestamptz AS latest_decision_at,
    coalesce((
        SELECT count(*)::bigint
        FROM agent_suggestions s
        WHERE s.tenant_id = sqlc.arg(tenant_id)::text
          AND s.agent_actor_id = sqlc.arg(agent_actor_id)::text
          AND s.status = 'open'
    ), 0)::bigint AS open_suggestions_count,
    coalesce((
        SELECT max(s.updated_at)
        FROM agent_suggestions s
        WHERE s.tenant_id = sqlc.arg(tenant_id)::text
          AND s.agent_actor_id = sqlc.arg(agent_actor_id)::text
    ), TIMESTAMPTZ 'epoch')::timestamptz AS latest_suggestion_at;

-- name: ListAgentSuggestionFeedbackWindow :many
-- Returns bounded 3-window Look Around feedback (3d open, 14d promoted, 30d dismissed)
-- for Stage-1 sweep prompt conditioning.
(
    SELECT status, title, category, priority, dedupe_key, source_url, updated_at
    FROM agent_suggestions
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND agent_actor_id = sqlc.arg(agent_actor_id)::text
      AND status = 'open'
      AND updated_at >= sqlc.arg(open_since)::timestamptz
    ORDER BY updated_at DESC, id DESC
    LIMIT 20
)
UNION ALL
(
    SELECT status, title, category, priority, dedupe_key, source_url, updated_at
    FROM agent_suggestions
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND agent_actor_id = sqlc.arg(agent_actor_id)::text
      AND status = 'promoted'
      AND updated_at >= sqlc.arg(promoted_since)::timestamptz
    ORDER BY updated_at DESC, id DESC
    LIMIT 15
)
UNION ALL
(
    SELECT status, title, category, priority, dedupe_key, source_url, updated_at
    FROM agent_suggestions
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND agent_actor_id = sqlc.arg(agent_actor_id)::text
      AND status = 'dismissed'
      AND updated_at >= sqlc.arg(dismissed_since)::timestamptz
    ORDER BY updated_at DESC, id DESC
    LIMIT 50
);

-- name: CountAgentSuggestionsCreatedSince :one
SELECT count(*)::integer
FROM agent_suggestions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND created_at >= sqlc.arg(since)::timestamptz;

-- name: ListAgentSuggestionsForCanonicalDedupe :many
-- Bounded scan of open, snoozed, and recently dismissed suggestions so canonical
-- URL/title deduplication catches duplicates even across differing explicit keys.
SELECT id, status, title, dedupe_key, source_url, updated_at
FROM agent_suggestions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND (
      status IN ('open', 'snoozed')
      OR (status = 'dismissed' AND updated_at >= sqlc.arg(dismissed_since)::timestamptz)
  )
ORDER BY updated_at DESC, id DESC
LIMIT 200;
