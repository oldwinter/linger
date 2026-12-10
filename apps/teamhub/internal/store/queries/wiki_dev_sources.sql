-- name: GetWikiDevSourcePolicy :one
SELECT
    tenant_id,
    owner_actor_id,
    enabled_kinds,
    allowed_github_repos,
    allowed_web_domains,
    blocked_extensions,
    max_content_bytes,
    min_prose_bytes,
    require_finalized_reports,
    updated_at
FROM public.wiki_dev_source_policies
WHERE tenant_id = $1
  AND owner_actor_id = $2;

-- name: UpsertWikiDevSourcePolicy :one
INSERT INTO public.wiki_dev_source_policies (
    tenant_id,
    owner_actor_id,
    enabled_kinds,
    allowed_github_repos,
    allowed_web_domains,
    blocked_extensions,
    max_content_bytes,
    min_prose_bytes,
    require_finalized_reports,
    updated_at
) VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp()
)
ON CONFLICT (tenant_id, owner_actor_id)
DO UPDATE SET
    enabled_kinds = EXCLUDED.enabled_kinds,
    allowed_github_repos = EXCLUDED.allowed_github_repos,
    allowed_web_domains = EXCLUDED.allowed_web_domains,
    blocked_extensions = EXCLUDED.blocked_extensions,
    max_content_bytes = EXCLUDED.max_content_bytes,
    min_prose_bytes = EXCLUDED.min_prose_bytes,
    require_finalized_reports = EXCLUDED.require_finalized_reports,
    updated_at = clock_timestamp()
RETURNING
    tenant_id,
    owner_actor_id,
    enabled_kinds,
    allowed_github_repos,
    allowed_web_domains,
    blocked_extensions,
    max_content_bytes,
    min_prose_bytes,
    require_finalized_reports,
    updated_at;
