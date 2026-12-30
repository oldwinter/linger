-- --- Personal Pulse v2 Engine Queries ---

-- name: GetPersonalPulseEdition :one
SELECT
    tenant_id,
    owner_actor_id,
    edition_day,
    locale,
    edition_slot,
    headline,
    summary_narration,
    highlights_json,
    cards_json,
    overflow_cards_json,
    idea_suggestions_json,
    goal_recommendations_json,
    active_goal_nudges_json,
    generation_source,
    model_name,
    input_fingerprint,
    generated_at,
    updated_at
FROM public.personal_pulse_editions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND edition_day = sqlc.arg(edition_day)::date
  AND locale = sqlc.arg(locale)::text;

-- name: GetLatestPersonalPulseEditionForOwner :one
SELECT
    tenant_id,
    owner_actor_id,
    edition_day,
    locale,
    edition_slot,
    headline,
    summary_narration,
    highlights_json,
    cards_json,
    overflow_cards_json,
    idea_suggestions_json,
    goal_recommendations_json,
    active_goal_nudges_json,
    generation_source,
    model_name,
    input_fingerprint,
    generated_at,
    updated_at
FROM public.personal_pulse_editions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY generated_at DESC, edition_day DESC
LIMIT 1;

-- name: UpsertPersonalPulseEdition :one
INSERT INTO public.personal_pulse_editions (
    tenant_id,
    owner_actor_id,
    edition_day,
    locale,
    edition_slot,
    headline,
    summary_narration,
    highlights_json,
    cards_json,
    overflow_cards_json,
    idea_suggestions_json,
    goal_recommendations_json,
    active_goal_nudges_json,
    generation_source,
    model_name,
    input_fingerprint,
    generated_at,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(edition_day)::date,
    sqlc.arg(locale)::text,
    sqlc.arg(edition_slot)::text,
    sqlc.arg(headline)::text,
    sqlc.arg(summary_narration)::text,
    sqlc.arg(highlights_json)::jsonb,
    sqlc.arg(cards_json)::jsonb,
    sqlc.arg(overflow_cards_json)::jsonb,
    sqlc.arg(idea_suggestions_json)::jsonb,
    sqlc.arg(goal_recommendations_json)::jsonb,
    sqlc.arg(active_goal_nudges_json)::jsonb,
    sqlc.arg(generation_source)::text,
    sqlc.arg(model_name)::text,
    sqlc.arg(input_fingerprint)::text,
    sqlc.arg(generated_at)::timestamptz,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, edition_day, locale) DO UPDATE
SET edition_slot = excluded.edition_slot,
    headline = excluded.headline,
    summary_narration = excluded.summary_narration,
    highlights_json = excluded.highlights_json,
    cards_json = excluded.cards_json,
    overflow_cards_json = excluded.overflow_cards_json,
    idea_suggestions_json = excluded.idea_suggestions_json,
    goal_recommendations_json = excluded.goal_recommendations_json,
    active_goal_nudges_json = excluded.active_goal_nudges_json,
    generation_source = excluded.generation_source,
    model_name = excluded.model_name,
    input_fingerprint = excluded.input_fingerprint,
    generated_at = excluded.generated_at,
    updated_at = excluded.updated_at
RETURNING
    tenant_id,
    owner_actor_id,
    edition_day,
    locale,
    edition_slot,
    headline,
    summary_narration,
    highlights_json,
    cards_json,
    overflow_cards_json,
    idea_suggestions_json,
    goal_recommendations_json,
    active_goal_nudges_json,
    generation_source,
    model_name,
    input_fingerprint,
    generated_at,
    updated_at;

-- name: GetPersonalPulseCuration :one
SELECT
    tenant_id,
    owner_actor_id,
    focus_prompt,
    muted_topics,
    auto_nightly_enabled,
    local_morning_hour,
    timezone,
    updated_at
FROM public.personal_pulse_curation
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: UpsertPersonalPulseCuration :one
INSERT INTO public.personal_pulse_curation (
    tenant_id,
    owner_actor_id,
    focus_prompt,
    muted_topics,
    auto_nightly_enabled,
    local_morning_hour,
    timezone,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(focus_prompt)::text,
    sqlc.arg(muted_topics)::jsonb,
    sqlc.arg(auto_nightly_enabled)::boolean,
    sqlc.arg(local_morning_hour)::smallint,
    sqlc.arg(timezone)::text,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id) DO UPDATE
SET focus_prompt = excluded.focus_prompt,
    muted_topics = excluded.muted_topics,
    auto_nightly_enabled = excluded.auto_nightly_enabled,
    local_morning_hour = excluded.local_morning_hour,
    timezone = excluded.timezone,
    updated_at = excluded.updated_at
RETURNING
    tenant_id,
    owner_actor_id,
    focus_prompt,
    muted_topics,
    auto_nightly_enabled,
    local_morning_hour,
    timezone,
    updated_at;

-- name: ListPersonalPulseSuppressionsByOwner :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at
FROM public.personal_pulse_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY updated_at DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListActivePersonalPulseSuppressions :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at
FROM public.personal_pulse_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND suppressed_until > sqlc.arg(now_at)::timestamptz
ORDER BY suppressed_until DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: UpsertPersonalPulseSuppression :one
INSERT INTO public.personal_pulse_suppressions (
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(topic_key)::text,
    sqlc.arg(entity_anchors)::jsonb,
    sqlc.arg(reason)::text,
    sqlc.arg(exposure_count)::integer,
    sqlc.arg(suppressed_until)::timestamptz,
    sqlc.arg(now_at)::timestamptz,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, topic_key) DO UPDATE
SET entity_anchors = CASE
        WHEN excluded.reason = 'curation_mute'
             AND personal_pulse_suppressions.reason IN ('dismissed', 'exposure_fatigue', 'muted', 'not_interested')
        THEN personal_pulse_suppressions.entity_anchors
        ELSE excluded.entity_anchors
    END,
    reason = CASE
        WHEN excluded.reason = 'curation_mute'
             AND personal_pulse_suppressions.reason IN ('dismissed', 'exposure_fatigue', 'muted', 'not_interested')
        THEN personal_pulse_suppressions.reason
        ELSE excluded.reason
    END,
    exposure_count = GREATEST(personal_pulse_suppressions.exposure_count, excluded.exposure_count),
    suppressed_until = CASE
        WHEN excluded.reason = 'curation_mute'
             AND personal_pulse_suppressions.reason IN ('dismissed', 'exposure_fatigue', 'muted', 'not_interested')
        THEN personal_pulse_suppressions.suppressed_until
        ELSE GREATEST(personal_pulse_suppressions.suppressed_until, excluded.suppressed_until)
    END,
    updated_at = excluded.updated_at
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at;

-- name: RecordPersonalPulseTopicExposure :one
INSERT INTO public.personal_pulse_suppressions (
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(topic_key)::text,
    sqlc.arg(entity_anchors)::jsonb,
    'exposure_fatigue',
    1,
    sqlc.arg(initial_until)::timestamptz,
    sqlc.arg(now_at)::timestamptz,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, topic_key) DO UPDATE
SET exposure_count = personal_pulse_suppressions.exposure_count + 1,
    entity_anchors = CASE
        WHEN jsonb_array_length(excluded.entity_anchors) > 0 THEN excluded.entity_anchors
        ELSE personal_pulse_suppressions.entity_anchors
    END,
    suppressed_until = CASE
        WHEN personal_pulse_suppressions.exposure_count + 1 >= 2
             AND personal_pulse_suppressions.reason = 'exposure_fatigue'
        THEN GREATEST(personal_pulse_suppressions.suppressed_until, sqlc.arg(fatigue_until)::timestamptz)
        ELSE personal_pulse_suppressions.suppressed_until
    END,
    updated_at = excluded.updated_at
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at;

-- name: DeletePersonalPulseSuppressionByTopic :exec
DELETE FROM public.personal_pulse_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND topic_key = sqlc.arg(topic_key)::text;

-- name: DeleteStalePersonalPulseCurationMutes :exec
-- Reconciles curation-sourced muted topics on UpdateCuration without touching
-- user-dismissed ideas, explicit moment mutes, or exposure-fatigue records.
DELETE FROM public.personal_pulse_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND reason = 'curation_mute'
  AND NOT (topic_key = ANY(sqlc.arg(keep_topic_keys)::text[]));

-- name: ListPulseSynthesisCandidateOwners :many
-- Active human actors that have Pulse state, curation, goals, or ideas and may
-- be due for scheduled morning or incremental async synthesis. Excludes owners
-- ineligible for both paths (nightly disabled without an eligible incremental
-- window), currently in-flight synthesis watermarks, and owners with an active
-- River synthesis job, using deterministic NULL-safe keyset pagination.
--
-- Avoids scanning historical editions linearly (O(total_editions)) by using
-- single-entry Index-Only probes on personal_pulse_editions_owner_generated_idx
-- (tenant_id, owner_actor_id, generated_at DESC) and splitting cursor shapes
-- via mutually exclusive One-Time Filters:
--   1. NULL/mixed prefix (NOT (has_cursor AND cursor_has_generated_at)):
--      streams eligible owners in (null_window_eligible DESC, tenant_id, id)
--      order and stops probing via WindowAgg Run Condition as soon as
--      limit_rows NULL-history candidates are found, while probing each owner
--      at most once when fewer than limit_rows NULL-history candidates remain.
--   2. Timed cursor (has_cursor AND cursor_has_generated_at):
--      skips the NULL sort/window completely, drops disabled owners whenever
--      cursor_generated_at > incremental_cutoff, and pushes generated_at >=
--      cursor_generated_at directly into the Index-Only probe.
-- Accounts and tie-broken edition_day lookups run only on the <= limit_rows
-- winners after LIMIT using personal_pulse_editions_owner_generated_idx.
WITH null_or_mixed_candidates AS (
    SELECT
        p.tenant_id,
        p.owner_actor_id,
        p.account_id,
        p.auto_nightly_enabled,
        p.local_morning_hour,
        p.timezone,
        p.last_generated_at,
        p.synthesis_requested_at
    FROM (
        SELECT
            oo.tenant_id,
            oo.owner_actor_id,
            oo.account_id,
            oo.auto_nightly_enabled,
            oo.local_morning_hour,
            oo.timezone,
            latest.generated_at AS last_generated_at,
            oo.synthesis_requested_at,
            oo.null_window_eligible,
            count(CASE WHEN oo.null_window_eligible AND latest.generated_at IS NULL THEN 1 END) OVER (
                ORDER BY
                    oo.null_window_eligible DESC,
                    oo.tenant_id COLLATE "C" ASC,
                    oo.owner_actor_id COLLATE "C" ASC
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ) AS null_seen
        FROM (
            SELECT
                actor.tenant_id,
                actor.id AS owner_actor_id,
                actor.account_id,
                coalesce(cur.auto_nightly_enabled, true)::boolean AS auto_nightly_enabled,
                coalesce(cur.local_morning_hour, 7)::smallint AS local_morning_hour,
                coalesce(cur.timezone, 'UTC')::text AS timezone,
                st.synthesis_requested_at,
                (
                    coalesce(cur.auto_nightly_enabled, true) = true
                    AND (st.synthesis_requested_at IS NULL OR st.synthesis_requested_at < sqlc.arg(in_flight_cutoff)::timestamptz)
                    AND (
                        NOT sqlc.arg(has_cursor)::boolean
                        OR (actor.tenant_id COLLATE "C", actor.id COLLATE "C")
                           > (sqlc.arg(cursor_tenant_id)::text COLLATE "C", sqlc.arg(cursor_owner_actor_id)::text COLLATE "C")
                    )
                ) AS null_window_eligible
            FROM public.actors actor
            LEFT JOIN public.personal_pulse_curation cur
              ON cur.tenant_id = actor.tenant_id
             AND cur.owner_actor_id = actor.id
            LEFT JOIN public.personal_pulse_state st
              ON st.tenant_id = actor.tenant_id
             AND st.owner_actor_id = actor.id
            WHERE NOT (sqlc.arg(has_cursor)::boolean AND sqlc.arg(cursor_has_generated_at)::boolean)
              AND actor.kind = 'human'
              AND (
                  cur.owner_actor_id IS NOT NULL
                  OR st.owner_actor_id IS NOT NULL
                  OR EXISTS (
                      SELECT 1 FROM public.personal_goals g
                      WHERE g.tenant_id = actor.tenant_id AND g.owner_actor_id = actor.id AND g.status = 'active'
                  )
                  OR EXISTS (
                      SELECT 1 FROM public.personal_ideas i
                      WHERE i.tenant_id = actor.tenant_id AND i.owner_actor_id = actor.id AND i.status IN ('fresh', 'incubating')
                  )
              )
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.river_job job
                  WHERE job.kind = 'maintenance.personal_pulse_synthesize'
                    AND job.args->>'tenant_id' = actor.tenant_id
                    AND job.args->>'owner_actor_id' = actor.id
                    AND job.state IN ('available', 'pending', 'retryable', 'running', 'scheduled')
              )
            ORDER BY
                (
                    coalesce(cur.auto_nightly_enabled, true) = true
                    AND (st.synthesis_requested_at IS NULL OR st.synthesis_requested_at < sqlc.arg(in_flight_cutoff)::timestamptz)
                    AND (
                        NOT sqlc.arg(has_cursor)::boolean
                        OR (actor.tenant_id COLLATE "C", actor.id COLLATE "C")
                           > (sqlc.arg(cursor_tenant_id)::text COLLATE "C", sqlc.arg(cursor_owner_actor_id)::text COLLATE "C")
                    )
                ) DESC,
                actor.tenant_id COLLATE "C" ASC,
                actor.id COLLATE "C" ASC
            OFFSET 0
        ) oo
        LEFT JOIN LATERAL (
            SELECT e.generated_at
            FROM public.personal_pulse_editions e
            WHERE e.tenant_id = oo.tenant_id
              AND e.owner_actor_id = oo.owner_actor_id
            ORDER BY e.generated_at DESC
            LIMIT 1
        ) latest ON true
    ) p
    WHERE p.null_seen < coalesce(sqlc.arg(limit_rows)::integer::bigint, 9223372036854775807::bigint)
      AND (
          p.auto_nightly_enabled = true
          OR (
              p.last_generated_at IS NOT NULL
              AND p.last_generated_at <= sqlc.arg(incremental_cutoff)::timestamptz
          )
      )
      AND NOT (
          p.synthesis_requested_at IS NOT NULL
          AND p.synthesis_requested_at >= sqlc.arg(in_flight_cutoff)::timestamptz
          AND (p.last_generated_at IS NULL OR p.synthesis_requested_at >= p.last_generated_at)
      )
      AND (
          NOT sqlc.arg(has_cursor)::boolean
          OR p.last_generated_at IS NOT NULL
          OR p.null_window_eligible
      )
    ORDER BY
        (p.last_generated_at IS NOT NULL) ASC,
        p.last_generated_at ASC NULLS FIRST,
        p.tenant_id COLLATE "C" ASC,
        p.owner_actor_id COLLATE "C" ASC
    LIMIT sqlc.arg(limit_rows)::integer
),
timed_cursor_candidates AS (
    SELECT
        eo.tenant_id,
        eo.owner_actor_id,
        eo.account_id,
        eo.auto_nightly_enabled,
        eo.local_morning_hour,
        eo.timezone,
        latest.generated_at AS last_generated_at,
        eo.synthesis_requested_at
    FROM (
        SELECT
            actor.tenant_id,
            actor.id AS owner_actor_id,
            actor.account_id,
            coalesce(cur.auto_nightly_enabled, true)::boolean AS auto_nightly_enabled,
            coalesce(cur.local_morning_hour, 7)::smallint AS local_morning_hour,
            coalesce(cur.timezone, 'UTC')::text AS timezone,
            st.synthesis_requested_at
        FROM public.actors actor
        LEFT JOIN public.personal_pulse_curation cur
          ON cur.tenant_id = actor.tenant_id
         AND cur.owner_actor_id = actor.id
        LEFT JOIN public.personal_pulse_state st
          ON st.tenant_id = actor.tenant_id
         AND st.owner_actor_id = actor.id
        WHERE (sqlc.arg(has_cursor)::boolean AND sqlc.arg(cursor_has_generated_at)::boolean)
          AND sqlc.narg(cursor_generated_at)::timestamptz IS NOT NULL
          AND actor.kind = 'human'
          AND (
              cur.owner_actor_id IS NOT NULL
              OR st.owner_actor_id IS NOT NULL
              OR EXISTS (
                  SELECT 1 FROM public.personal_goals g
                  WHERE g.tenant_id = actor.tenant_id AND g.owner_actor_id = actor.id AND g.status = 'active'
              )
              OR EXISTS (
                  SELECT 1 FROM public.personal_ideas i
                  WHERE i.tenant_id = actor.tenant_id AND i.owner_actor_id = actor.id AND i.status IN ('fresh', 'incubating')
              )
          )
          AND (
              coalesce(cur.auto_nightly_enabled, true) = true
              OR sqlc.narg(cursor_generated_at)::timestamptz <= sqlc.arg(incremental_cutoff)::timestamptz
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.river_job job
              WHERE job.kind = 'maintenance.personal_pulse_synthesize'
                AND job.args->>'tenant_id' = actor.tenant_id
                AND job.args->>'owner_actor_id' = actor.id
                AND job.state IN ('available', 'pending', 'retryable', 'running', 'scheduled')
          )
        OFFSET 0
    ) eo
    CROSS JOIN LATERAL (
        SELECT e.generated_at
        FROM public.personal_pulse_editions e
        WHERE e.tenant_id = eo.tenant_id
          AND e.owner_actor_id = eo.owner_actor_id
          AND e.generated_at >= sqlc.narg(cursor_generated_at)::timestamptz
        ORDER BY e.generated_at DESC
        LIMIT 1
    ) latest
    WHERE (
          eo.auto_nightly_enabled = true
          OR latest.generated_at <= sqlc.arg(incremental_cutoff)::timestamptz
      )
      AND (
          eo.synthesis_requested_at IS NULL
          OR eo.synthesis_requested_at < sqlc.arg(in_flight_cutoff)::timestamptz
          OR eo.synthesis_requested_at < latest.generated_at
      )
      AND (
          latest.generated_at > sqlc.narg(cursor_generated_at)::timestamptz
          OR (eo.tenant_id COLLATE "C", eo.owner_actor_id COLLATE "C")
             > (sqlc.arg(cursor_tenant_id)::text COLLATE "C", sqlc.arg(cursor_owner_actor_id)::text COLLATE "C")
      )
    ORDER BY
        latest.generated_at ASC,
        eo.tenant_id COLLATE "C" ASC,
        eo.owner_actor_id COLLATE "C" ASC
    LIMIT sqlc.arg(limit_rows)::integer
),
ranked AS (
    SELECT * FROM null_or_mixed_candidates
    UNION ALL
    SELECT * FROM timed_cursor_candidates
)
SELECT
    r.tenant_id,
    r.owner_actor_id,
    coalesce(account.generation_language, '')::text AS generation_language,
    r.auto_nightly_enabled,
    r.local_morning_hour,
    r.timezone,
    r.last_generated_at,
    latest_ed.edition_day AS last_edition_day,
    r.synthesis_requested_at
FROM ranked r
LEFT JOIN public.accounts account
  ON account.id = r.account_id
LEFT JOIN LATERAL (
    SELECT e.edition_day
    FROM public.personal_pulse_editions e
    WHERE r.last_generated_at IS NOT NULL
      AND e.tenant_id = r.tenant_id
      AND e.owner_actor_id = r.owner_actor_id
      AND e.generated_at >= r.last_generated_at
    ORDER BY e.generated_at DESC, e.edition_day DESC, e.locale ASC
    LIMIT 1
) latest_ed ON true
ORDER BY
    (r.last_generated_at IS NOT NULL) ASC,
    r.last_generated_at ASC NULLS FIRST,
    r.tenant_id COLLATE "C" ASC,
    r.owner_actor_id COLLATE "C" ASC;
