-- +goose Up
-- Phase P2-2: durable daily agent_usage_buckets rollup table for fast 7d/30d/90d
-- tenant usage analytics, plus optional pre-send estimated_context_breakdown JSONB
-- on agent_local_runs (strictly separated from exact provider token counts).

-- 1. Durable daily rollup table keyed cleanly with non-null sentinels ('') for
--    optional agent_actor_id and room_id so ON CONFLICT DO UPDATE is exact for
--    both room/task runs and standalone model_invoke / compaction calls.
CREATE TABLE IF NOT EXISTS public.agent_usage_buckets (
    tenant_id text NOT NULL DEFAULT '',
    bucket_day date NOT NULL,
    agent_actor_id text NOT NULL DEFAULT '',
    room_id text NOT NULL DEFAULT '',
    workload_kind text NOT NULL DEFAULT 'run',
    provider text NOT NULL,
    model text NOT NULL,
    input_tokens bigint NOT NULL DEFAULT 0,
    cache_read_tokens bigint NOT NULL DEFAULT 0,
    cache_write_tokens bigint NOT NULL DEFAULT 0,
    output_tokens bigint NOT NULL DEFAULT 0,
    reasoning_tokens bigint NOT NULL DEFAULT 0,
    local_tokens bigint NOT NULL DEFAULT 0,
    cloud_tokens bigint NOT NULL DEFAULT 0,
    run_count bigint NOT NULL DEFAULT 0,
    succeeded_count bigint NOT NULL DEFAULT 0,
    failed_count bigint NOT NULL DEFAULT 0,
    canceled_count bigint NOT NULL DEFAULT 0,
    compaction_count bigint NOT NULL DEFAULT 0,
    estimated_cost_microusd bigint NOT NULL DEFAULT 0,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, bucket_day, agent_actor_id, room_id, workload_kind, provider, model),
    CONSTRAINT agent_usage_buckets_tenant_id_check CHECK (length(tenant_id) <= 256),
    CONSTRAINT agent_usage_buckets_agent_actor_id_check CHECK (length(agent_actor_id) <= 256),
    CONSTRAINT agent_usage_buckets_room_id_check CHECK (length(room_id) <= 256),
    CONSTRAINT agent_usage_buckets_workload_kind_check CHECK (
        length(btrim(workload_kind)) >= 1 AND length(workload_kind) <= 64
    ),
    CONSTRAINT agent_usage_buckets_provider_check CHECK (
        length(btrim(provider)) >= 1 AND length(provider) <= 64
    ),
    CONSTRAINT agent_usage_buckets_model_check CHECK (
        length(btrim(model)) >= 1 AND length(model) <= 128
    ),
    CONSTRAINT agent_usage_buckets_input_tokens_check CHECK (input_tokens >= 0),
    CONSTRAINT agent_usage_buckets_cache_read_tokens_check CHECK (cache_read_tokens >= 0),
    CONSTRAINT agent_usage_buckets_cache_write_tokens_check CHECK (cache_write_tokens >= 0),
    CONSTRAINT agent_usage_buckets_output_tokens_check CHECK (output_tokens >= 0),
    CONSTRAINT agent_usage_buckets_reasoning_tokens_check CHECK (reasoning_tokens >= 0),
    CONSTRAINT agent_usage_buckets_local_tokens_check CHECK (local_tokens >= 0),
    CONSTRAINT agent_usage_buckets_cloud_tokens_check CHECK (cloud_tokens >= 0),
    CONSTRAINT agent_usage_buckets_run_count_check CHECK (run_count >= 0),
    CONSTRAINT agent_usage_buckets_succeeded_count_check CHECK (succeeded_count >= 0),
    CONSTRAINT agent_usage_buckets_failed_count_check CHECK (failed_count >= 0),
    CONSTRAINT agent_usage_buckets_canceled_count_check CHECK (canceled_count >= 0),
    CONSTRAINT agent_usage_buckets_compaction_count_check CHECK (compaction_count >= 0),
    CONSTRAINT agent_usage_buckets_estimated_cost_microusd_check CHECK (estimated_cost_microusd >= 0)
);

CREATE INDEX IF NOT EXISTS agent_usage_buckets_tenant_day_idx
    ON public.agent_usage_buckets (tenant_id, bucket_day DESC);

CREATE INDEX IF NOT EXISTS agent_usage_buckets_tenant_agent_day_idx
    ON public.agent_usage_buckets (tenant_id, agent_actor_id, bucket_day DESC)
    WHERE agent_actor_id <> '';

CREATE INDEX IF NOT EXISTS agent_usage_buckets_tenant_room_day_idx
    ON public.agent_usage_buckets (tenant_id, room_id, bucket_day DESC)
    WHERE room_id <> '';

-- 2. Optional pre-send estimated_context_breakdown JSONB on agent_local_runs.
ALTER TABLE public.agent_local_runs
    ADD COLUMN IF NOT EXISTS estimated_context_breakdown jsonb;

-- +goose StatementBegin
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'agent_local_runs_estimated_context_breakdown_check'
          AND conrelid = 'public.agent_local_runs'::regclass
    ) THEN
        ALTER TABLE public.agent_local_runs
            ADD CONSTRAINT agent_local_runs_estimated_context_breakdown_check CHECK (
                estimated_context_breakdown IS NULL
                OR jsonb_typeof(estimated_context_breakdown) = 'object'
            );
    END IF;
END $$;
-- +goose StatementEnd

-- 3. Lightweight, idempotent 90-day backfill of pre-migration agent_local_runs
--    into agent_usage_buckets so recent usage history stays intact on upgrade.
WITH recent_runs AS (
    SELECT run.run_id,
           ctx.tenant_id,
           ((run.created_at AT TIME ZONE 'UTC')::date) AS bucket_day,
           ctx.agent_actor_id,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(ctx.room_id, ''), '') AS room_id,
           CASE ctx.context_kind
               WHEN 'meta' THEN 'chat'
               WHEN 'alter_ego' THEN 'task'
               WHEN 'document' THEN 'document'
               ELSE 'run'
           END AS workload_kind,
           coalesce(NULLIF(btrim(reg.local_runtime_type), ''), 'unknown') AS runtime_type,
           coalesce(NULLIF(btrim(reg.runtime_model), ''), 'unknown') AS runtime_model,
           run.status,
           run.usage
    FROM public.agent_local_runs run
    JOIN public.agent_execution_contexts ctx
      ON ctx.context_key = run.context_key
    LEFT JOIN public.agent_registrations reg
      ON reg.actor_id = ctx.agent_actor_id
     AND reg.tenant_id = ctx.tenant_id
     AND reg.status = 'active'
    WHERE run.created_at >= ((date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') - interval '90 days') AT TIME ZONE 'UTC')
),
expanded_usage AS (
    SELECT r.run_id,
           r.tenant_id,
           r.bucket_day,
           r.agent_actor_id,
           r.room_id,
           r.workload_kind,
           r.status,
           left(coalesce(NULLIF(btrim(entry->>'provider'), ''), r.runtime_type, 'unknown'), 64) AS provider,
           left(coalesce(NULLIF(btrim(entry->>'model'), ''), r.runtime_model, 'unknown'), 128) AS model,
           r.runtime_type,
           r.runtime_model,
           greatest(0, coalesce((CASE WHEN (entry->>'input') ~ '^[0-9]+$' THEN (entry->>'input')::bigint END), 0)) AS input_tokens,
           greatest(0, coalesce((CASE WHEN (entry->>'cache_read') ~ '^[0-9]+$' THEN (entry->>'cache_read')::bigint END), 0)) AS cache_read_tokens,
           greatest(0, coalesce((CASE WHEN (entry->>'cache_write') ~ '^[0-9]+$' THEN (entry->>'cache_write')::bigint END), 0)) AS cache_write_tokens,
           greatest(0, coalesce((CASE WHEN (entry->>'output') ~ '^[0-9]+$' THEN (entry->>'output')::bigint END), 0)) AS output_tokens,
           greatest(0, coalesce((CASE WHEN (entry->>'reasoning') ~ '^[0-9]+$' THEN (entry->>'reasoning')::bigint END), 0)) AS reasoning_tokens,
           greatest(0, coalesce((CASE WHEN (entry->>'compaction_count') ~ '^[0-9]+$' THEN (entry->>'compaction_count')::bigint END), 0)) AS compaction_count,
           row_number() OVER (PARTITION BY r.run_id ORDER BY op.key, ord) AS entry_rank
    FROM recent_runs r
    CROSS JOIN LATERAL jsonb_each(r.usage) AS op(key, value)
    CROSS JOIN LATERAL jsonb_array_elements(op.value) WITH ORDINALITY AS elem(entry, ord)
    WHERE r.usage IS NOT NULL
      AND jsonb_typeof(r.usage) = 'object'
      AND jsonb_typeof(op.value) = 'array'
      AND jsonb_typeof(entry) = 'object'
),
runs_without_usage AS (
    SELECT r.run_id,
           r.tenant_id,
           r.bucket_day,
           r.agent_actor_id,
           r.room_id,
           r.workload_kind,
           r.status,
           left(CASE r.runtime_type
               WHEN 'codex' THEN 'openai'
               WHEN 'claude' THEN 'anthropic'
               ELSE r.runtime_type
           END, 64) AS provider,
           left(r.runtime_model, 128) AS model,
           r.runtime_type,
           r.runtime_model,
           0::bigint AS input_tokens,
           0::bigint AS cache_read_tokens,
           0::bigint AS cache_write_tokens,
           0::bigint AS output_tokens,
           0::bigint AS reasoning_tokens,
           0::bigint AS compaction_count,
           1::bigint AS entry_rank
    FROM recent_runs r
    WHERE r.status IN ('succeeded', 'failed', 'canceled')
      AND NOT EXISTS (SELECT 1 FROM expanded_usage eu WHERE eu.run_id = r.run_id)
),
combined AS (
    SELECT * FROM expanded_usage
    UNION ALL
    SELECT * FROM runs_without_usage
),
classified AS (
    SELECT tenant_id,
           bucket_day,
           agent_actor_id,
           room_id,
           workload_kind,
           provider,
           model,
           input_tokens,
           cache_read_tokens,
           cache_write_tokens,
           output_tokens,
           reasoning_tokens,
           CASE
               WHEN lower(model) IN ('pi-default', 'localmodels/localmodels-agent')
                 OR lower(model) LIKE 'localmodels-lib-%'
                 OR lower(model) LIKE 'localmodels-library/%'
                 OR lower(model) LIKE 'local-llama/%'
                 OR lower(model) LIKE 'omlx/%'
                 OR lower(model) LIKE 'omlx-%'
                 OR lower(model) LIKE 'o-mlx/%'
                 OR lower(model) LIKE 'o-mlx-%'
                 OR lower(model) LIKE 'mlx/%'
                 OR lower(model) LIKE 'mlx-%'
                 OR (
                     lower(provider) IN ('pi', 'unknown')
                     AND lower(runtime_type) = 'pi'
                     AND (
                         lower(runtime_model) IN ('pi-default', 'localmodels/localmodels-agent')
                         OR lower(runtime_model) LIKE 'localmodels-lib-%'
                         OR lower(runtime_model) LIKE 'localmodels-library/%'
                         OR lower(runtime_model) LIKE 'omlx/%'
                         OR lower(runtime_model) LIKE 'mlx/%'
                     )
                 )
               THEN (input_tokens + cache_read_tokens + cache_write_tokens + output_tokens)
               ELSE 0::bigint
           END AS local_tokens,
           CASE
               WHEN lower(model) IN ('pi-default', 'localmodels/localmodels-agent')
                 OR lower(model) LIKE 'localmodels-lib-%'
                 OR lower(model) LIKE 'localmodels-library/%'
                 OR lower(model) LIKE 'local-llama/%'
                 OR lower(model) LIKE 'omlx/%'
                 OR lower(model) LIKE 'omlx-%'
                 OR lower(model) LIKE 'o-mlx/%'
                 OR lower(model) LIKE 'o-mlx-%'
                 OR lower(model) LIKE 'mlx/%'
                 OR lower(model) LIKE 'mlx-%'
                 OR (
                     lower(provider) IN ('pi', 'unknown')
                     AND lower(runtime_type) = 'pi'
                     AND (
                         lower(runtime_model) IN ('pi-default', 'localmodels/localmodels-agent')
                         OR lower(runtime_model) LIKE 'localmodels-lib-%'
                         OR lower(runtime_model) LIKE 'localmodels-library/%'
                         OR lower(runtime_model) LIKE 'omlx/%'
                         OR lower(runtime_model) LIKE 'mlx/%'
                     )
                 )
               THEN 0::bigint
               ELSE (input_tokens + cache_read_tokens + cache_write_tokens + output_tokens)
           END AS cloud_tokens,
           CASE WHEN entry_rank = 1 AND status IN ('succeeded', 'failed', 'canceled') THEN 1::bigint ELSE 0::bigint END AS run_count,
           CASE WHEN entry_rank = 1 AND status = 'succeeded' THEN 1::bigint ELSE 0::bigint END AS succeeded_count,
           CASE WHEN entry_rank = 1 AND status = 'failed' THEN 1::bigint ELSE 0::bigint END AS failed_count,
           CASE WHEN entry_rank = 1 AND status = 'canceled' THEN 1::bigint ELSE 0::bigint END AS canceled_count,
           compaction_count
    FROM combined
)
INSERT INTO public.agent_usage_buckets (
    tenant_id, bucket_day, agent_actor_id, room_id, workload_kind, provider, model,
    input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens,
    local_tokens, cloud_tokens,
    run_count, succeeded_count, failed_count, canceled_count,
    compaction_count, estimated_cost_microusd, updated_at
)
SELECT tenant_id,
       bucket_day,
       agent_actor_id,
       room_id,
       workload_kind,
       provider,
       model,
       sum(input_tokens)::bigint,
       sum(cache_read_tokens)::bigint,
       sum(cache_write_tokens)::bigint,
       sum(output_tokens)::bigint,
       sum(reasoning_tokens)::bigint,
       sum(local_tokens)::bigint,
       sum(cloud_tokens)::bigint,
       sum(run_count)::bigint,
       sum(succeeded_count)::bigint,
       sum(failed_count)::bigint,
       sum(canceled_count)::bigint,
       sum(compaction_count)::bigint,
       0::bigint,
       clock_timestamp()
FROM classified
GROUP BY tenant_id, bucket_day, agent_actor_id, room_id, workload_kind, provider, model
ON CONFLICT (tenant_id, bucket_day, agent_actor_id, room_id, workload_kind, provider, model) DO NOTHING;

-- +goose Down
DROP INDEX IF EXISTS public.agent_usage_buckets_tenant_room_day_idx;
DROP INDEX IF EXISTS public.agent_usage_buckets_tenant_agent_day_idx;
DROP INDEX IF EXISTS public.agent_usage_buckets_tenant_day_idx;
DROP TABLE IF EXISTS public.agent_usage_buckets;
ALTER TABLE public.agent_local_runs
    DROP CONSTRAINT IF EXISTS agent_local_runs_estimated_context_breakdown_check;
ALTER TABLE public.agent_local_runs
    DROP COLUMN IF EXISTS estimated_context_breakdown;
