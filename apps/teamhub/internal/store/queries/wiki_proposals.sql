-- name: CreateWikiProposal :one
INSERT INTO public.wiki_proposals (
    id,
    tenant_id,
    owner_actor_id,
    proposer_actor_id,
    page_key,
    kind,
    title,
    target_section,
    content,
    source_refs
)
VALUES (
    sqlc.arg(id),
    sqlc.arg(tenant_id),
    sqlc.arg(owner_actor_id),
    sqlc.arg(proposer_actor_id),
    sqlc.arg(page_key),
    sqlc.arg(kind),
    sqlc.arg(title),
    sqlc.arg(target_section),
    sqlc.arg(content),
    sqlc.arg(source_refs)::text[]
)
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    proposer_actor_id,
    page_key,
    kind,
    title,
    target_section,
    content,
    source_refs,
    status,
    decision_note,
    decided_by_actor_id,
    decided_at,
    merged_annotation_id,
    created_at,
    updated_at;

-- name: CountPendingWikiProposals :one
SELECT count(*)::int
FROM public.wiki_proposals
WHERE tenant_id = sqlc.arg(tenant_id)
  AND owner_actor_id = sqlc.arg(owner_actor_id)
  AND status = 'pending';

-- name: ListWikiProposals :many
SELECT
    p.id,
    p.tenant_id,
    p.owner_actor_id,
    p.proposer_actor_id,
    coalesce(proposer.display_name, '')::text AS proposer_display_name,
    p.page_key,
    p.kind,
    p.title,
    p.target_section,
    p.content,
    p.source_refs,
    p.status,
    p.decision_note,
    p.decided_by_actor_id,
    p.decided_at,
    p.merged_annotation_id,
    p.created_at,
    p.updated_at
FROM public.wiki_proposals p
LEFT JOIN public.actors proposer
    ON proposer.id = p.proposer_actor_id
   AND proposer.tenant_id = p.tenant_id
WHERE p.tenant_id = sqlc.arg(tenant_id)
  AND p.owner_actor_id = sqlc.arg(owner_actor_id)
  AND (sqlc.narg(status)::text IS NULL OR p.status = sqlc.narg(status)::text)
  AND (sqlc.narg(page_key)::text IS NULL OR p.page_key = sqlc.narg(page_key)::text)
ORDER BY
    CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END,
    p.created_at DESC,
    p.id DESC
LIMIT sqlc.arg(row_limit);

-- name: GetWikiProposal :one
SELECT
    p.id,
    p.tenant_id,
    p.owner_actor_id,
    p.proposer_actor_id,
    coalesce(proposer.display_name, '')::text AS proposer_display_name,
    p.page_key,
    p.kind,
    p.title,
    p.target_section,
    p.content,
    p.source_refs,
    p.status,
    p.decision_note,
    p.decided_by_actor_id,
    p.decided_at,
    p.merged_annotation_id,
    p.created_at,
    p.updated_at
FROM public.wiki_proposals p
LEFT JOIN public.actors proposer
    ON proposer.id = p.proposer_actor_id
   AND proposer.tenant_id = p.tenant_id
WHERE p.id = sqlc.arg(id)
  AND p.tenant_id = sqlc.arg(tenant_id)
  AND p.owner_actor_id = sqlc.arg(owner_actor_id);

-- name: DecideWikiProposal :one
UPDATE public.wiki_proposals
SET status = sqlc.arg(status),
    decision_note = sqlc.arg(decision_note),
    decided_by_actor_id = sqlc.arg(decided_by_actor_id),
    decided_at = clock_timestamp(),
    merged_annotation_id = sqlc.narg(merged_annotation_id),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)
  AND tenant_id = sqlc.arg(tenant_id)
  AND owner_actor_id = sqlc.arg(owner_actor_id)
  AND status = 'pending'
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    proposer_actor_id,
    page_key,
    kind,
    title,
    target_section,
    content,
    source_refs,
    status,
    decision_note,
    decided_by_actor_id,
    decided_at,
    merged_annotation_id,
    created_at,
    updated_at;

-- name: ListPublishedPersonalWikiContextPages :many
SELECT
    page.page_key,
    doc.id AS document_id,
    doc.title AS document_title,
    coalesce(nullif(body.markdown, ''), body.search_text)::text AS content,
    body.search_text,
    doc.updated_at
FROM public.personal_wikis wiki
JOIN public.document_wiki_pages page
    ON page.wiki_id = wiki.id
   AND page.tenant_id = wiki.tenant_id
JOIN public.document_context_bindings binding
    ON binding.document_id = page.document_id
   AND binding.wiki_id = wiki.id
   AND binding.tenant_id = wiki.tenant_id
   AND binding.binding_kind = 'wiki_page'
   AND binding.status = 'active'
JOIN public.documents doc
    ON doc.id = page.document_id
   AND doc.tenant_id = wiki.tenant_id
   AND doc.status = 'active'
JOIN public.document_texts body
    ON body.document_id = doc.id
   AND body.source_id = doc.current_version_id
   AND body.status = 'ready'
   AND (body.markdown <> '' OR body.search_text <> '')
LEFT JOIN public.wiki_page_display_states display
    ON display.tenant_id = wiki.tenant_id
   AND display.owner_actor_id = wiki.owner_actor_id
   AND display.page_key = regexp_replace(regexp_replace(trim(leading '/' FROM page.page_key), '\.md$', '', 'i'), '/index$', '', 'i')
WHERE wiki.tenant_id = sqlc.arg(tenant_id)
  AND wiki.owner_actor_id = sqlc.arg(owner_actor_id)
  AND wiki.deleted_at IS NULL
  AND wiki.current_revision_id IS NOT NULL
  AND coalesce(display.state, 'keep') NOT IN ('hidden', 'archived')
  AND (
      page.page_key LIKE 'projects/%'
      OR page.page_key LIKE 'topics/%'
      OR page.page_key LIKE 'adrs/%'
      OR page.page_key LIKE 'runbooks/%'
      OR page.page_key LIKE 'ideas/%'
  )
  AND page.page_key NOT LIKE '%/index.md'
ORDER BY doc.updated_at DESC, page.page_key COLLATE "C"
LIMIT sqlc.arg(row_limit);
