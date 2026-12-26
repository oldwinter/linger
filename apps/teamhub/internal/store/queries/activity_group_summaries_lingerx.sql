-- name: GetActivityGroupSummariesByKeys :many
SELECT
    tenant_id,
    room_id,
    segment_key,
    entry_signature,
    summary_zh,
    summary_en,
    model,
    created_at,
    updated_at
FROM public.activity_group_summaries
WHERE tenant_id = $1
  AND room_id = $2
  AND segment_key = ANY($3::text[]);

-- name: GetActivityGroupSummaryByKey :one
SELECT
    tenant_id,
    room_id,
    segment_key,
    entry_signature,
    summary_zh,
    summary_en,
    model,
    created_at,
    updated_at
FROM public.activity_group_summaries
WHERE tenant_id = $1
  AND room_id = $2
  AND segment_key = $3;

-- name: UpsertActivityGroupSummary :exec
INSERT INTO public.activity_group_summaries (
    tenant_id,
    room_id,
    segment_key,
    entry_signature,
    summary_zh,
    summary_en,
    model,
    created_at,
    updated_at
) VALUES (
    $1,
    $2,
    $3,
    $4,
    $5,
    $6,
    $7,
    now(),
    now()
)
ON CONFLICT (tenant_id, room_id, segment_key) DO UPDATE SET
    entry_signature = EXCLUDED.entry_signature,
    summary_zh = EXCLUDED.summary_zh,
    summary_en = EXCLUDED.summary_en,
    model = EXCLUDED.model,
    updated_at = now();
