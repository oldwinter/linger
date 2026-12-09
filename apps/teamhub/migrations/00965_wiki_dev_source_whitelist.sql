-- +goose Up
-- Extend the Wiki source file-format whitelist to explicitly reject developer
-- noise (patches, diffs, temp files, lockfiles, compiled binaries, and model
-- weights) even when uploaded with text/plain or generic media types, map
-- dev:* wiki_source_items cleanly into memory_source.personal_documents, and
-- persist per-owner dev source whitelist policies.

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.wiki_reads_file_format(media_type text, filename text, representation_format text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    AS $_$
SELECT CASE
    WHEN format.extension = ANY (ARRAY['md', 'markdown', 'txt', 'htm', 'html', 'xhtml', 'mht', 'mhtml', 'eml',
                                       'pdf', 'doc', 'docx', 'dotx', 'pptx', 'potx', 'ppsx', 'odt', 'odp', 'epub'])
        THEN true
    WHEN format.extension = ANY (ARRAY['avif', 'bmp', 'gif', 'heic', 'heif', 'ico', 'jpeg', 'jpg', 'png', 'svg',
                                       'tif', 'tiff', 'webp', 'aac', 'flac', 'm4a', 'mp3', 'ogg', 'wav', 'avi', 'mkv',
                                       'mov', 'mp4', 'webm', '7z', 'gz', 'gzip', 'rar', 'tar', 'tgz', 'zip', 'ppt',
                                       'csv', 'ods', 'tsv', 'xls', 'xlsx', 'xltx', 'json', 'log', 'sql', 'toml', 'xml',
                                       'yaml', 'yml', 'c', 'cpp', 'css', 'go', 'h', 'hpp', 'java', 'js', 'jsx', 'less',
                                       'mmd', 'py', 'rs', 'scss', 'sh', 'ts', 'tsx',
                                       'patch', 'diff', 'rej', 'orig', 'tmp', 'temp', 'bak', 'swp', 'swo', 'part',
                                       'download', 'bin', 'exe', 'dll', 'dylib', 'so', 'o', 'a', 'wasm', 'lock', 'map',
                                       'pyc', 'pyo', 'class', 'jar', 'war', 'dmg', 'pkg', 'deb', 'rpm', 'iso',
                                       'sqlite', 'db', 'parquet', 'pickle', 'pkl', 'safetensors', 'gguf'])
        THEN false
    WHEN format.media_type = ANY (ARRAY[
            'text/markdown', 'text/x-markdown', 'text/plain', 'text/html', 'application/xhtml+xml',
            'message/rfc822', 'multipart/related', 'application/x-mimearchive', 'application/pdf',
            'application/msword', 'application/vnd.ms-word', 'application/x-msword',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
            'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            'application/vnd.openxmlformats-officedocument.presentationml.template',
            'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
            'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.presentation',
            'application/epub+zip'])
        THEN true
    ELSE format.representation = ANY (ARRAY['markdown', 'plain_text', 'html', 'pdf', 'doc', 'docx', 'dotx', 'pptx',
                                             'potx', 'ppsx', 'odt', 'odp', 'epub', 'eml', 'mht', 'mhtml'])
END
FROM (SELECT lower(trim(split_part(coalesce(media_type, ''), ';', 1))) AS media_type,
             lower(substring(coalesce(filename, '') FROM '\.([^./]+)$')) AS extension,
             lower(coalesce(representation_format, '')) AS representation) format
$_$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.personal_documents(p_tenant_id text, p_owner_actor_id text) RETURNS TABLE(folder_path text, origin_kind text, document_id text, text_source_kind text, text_source_id text, title text, filename text, media_type text, markdown_sha256 text, created_at timestamp with time zone)
    LANGUAGE sql STABLE
    AS $$
WITH RECURSIVE tree AS (
    SELECT placement.id, placement.parent_id, placement.node_kind,
        placement.name, placement.document_id,
        CASE WHEN placement.node_kind = 'folder' THEN placement.name ELSE '' END AS folder_path
    FROM document_placements placement
    WHERE placement.tenant_id = p_tenant_id
      AND placement.owner_human_actor_id = p_owner_actor_id
      AND placement.scope_kind = 'personal'
      AND placement.parent_id IS NULL
      AND placement.deleted_at IS NULL
    UNION ALL
    SELECT child.id, child.parent_id, child.node_kind, child.name,
        child.document_id,
        CASE WHEN child.node_kind = 'folder'
            THEN concat_ws('/', nullif(tree.folder_path, ''), child.name)
            ELSE tree.folder_path END
    FROM document_placements child
    JOIN tree ON tree.id = child.parent_id
    WHERE child.tenant_id = p_tenant_id
      AND child.owner_human_actor_id = p_owner_actor_id
      AND child.scope_kind = 'personal'
      AND child.deleted_at IS NULL
), candidates AS (
    SELECT tree.document_id, tree.folder_path, 'my_pages'::text AS origin_kind
    FROM tree
    WHERE tree.node_kind = 'document'
    UNION ALL
    SELECT item.document_id,
        CASE WHEN item.source_key LIKE 'dev:%' THEN split_part(item.source_key, ':', 2) ELSE '' END,
        CASE WHEN item.source_key LIKE 'dev:%' THEN 'my_pages'::text ELSE 'mail'::text END
    FROM wiki_source_items item
    JOIN document_context_bindings binding
      ON binding.document_id = item.document_id
     AND binding.tenant_id = item.tenant_id
     AND binding.binding_kind = 'wiki_source'
     AND binding.status = 'active'
    JOIN personal_wikis wiki
      ON wiki.id = binding.wiki_id
     AND wiki.tenant_id = item.tenant_id
     AND wiki.owner_actor_id = item.owner_actor_id
     AND wiki.deleted_at IS NULL
    WHERE item.tenant_id = p_tenant_id
      AND item.owner_actor_id = p_owner_actor_id
), current_documents AS (
    SELECT DISTINCT ON (candidates.document_id)
        candidates.document_id, candidates.folder_path, candidates.origin_kind
    FROM candidates
    ORDER BY candidates.document_id, candidates.origin_kind, candidates.folder_path
)
SELECT current_documents.folder_path,
    current_documents.origin_kind,
    document.id,
    text.source_kind,
    text.source_id,
    document.title,
    coalesce(version.filename, document.title),
    coalesce(version.media_type, 'text/markdown'),
    text.markdown_sha256,
    coalesce(version.created_at, text.updated_at)
FROM current_documents
JOIN documents document
  ON document.id = current_documents.document_id
 AND document.tenant_id = p_tenant_id
 AND document.status = 'active'
JOIN document_texts text
  ON text.document_id = document.id
 AND text.status = 'ready'
LEFT JOIN document_versions version
  ON text.source_kind = 'file_version'
 AND version.id = text.source_id
 AND version.document_id = document.id
WHERE NOT EXISTS (
    SELECT 1 FROM document_context_bindings page
    WHERE page.document_id = document.id AND page.tenant_id = document.tenant_id
      AND page.binding_kind = 'wiki_page')
  AND (text.source_kind = 'native_body'
       OR EXISTS (SELECT 1 FROM document_text_heads head
                  WHERE head.id = document.id AND head.tenant_id = document.tenant_id))
  AND public.source_rejection_reason(document.native_import_status,
        version.filename, version.representation_format, text.source_kind,
        version.media_type, text.status,
        octet_length(text.markdown)::bigint, text.longest_line_bytes) IS NULL
ORDER BY current_documents.folder_path, document.id
$$;
-- +goose StatementEnd

CREATE TABLE public.wiki_dev_source_policies (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    enabled_kinds text[] NOT NULL DEFAULT ARRAY['agent_report', 'github_pr', 'github_issue', 'web_clip']::text[]
        CHECK (enabled_kinds <@ ARRAY['agent_report', 'github_pr', 'github_issue', 'web_clip']::text[]),
    allowed_github_repos text[] NOT NULL DEFAULT ARRAY[]::text[],
    allowed_web_domains text[] NOT NULL DEFAULT ARRAY[]::text[],
    blocked_extensions text[] NOT NULL DEFAULT ARRAY[]::text[],
    max_content_bytes integer NOT NULL DEFAULT 524288 CHECK (max_content_bytes BETWEEN 1024 AND 4194304),
    min_prose_bytes integer NOT NULL DEFAULT 40 CHECK (min_prose_bytes BETWEEN 0 AND 10000),
    require_finalized_reports boolean NOT NULL DEFAULT true,
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, owner_actor_id),
    FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE
);

-- +goose Down
DROP TABLE public.wiki_dev_source_policies;

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.personal_documents(p_tenant_id text, p_owner_actor_id text) RETURNS TABLE(folder_path text, origin_kind text, document_id text, text_source_kind text, text_source_id text, title text, filename text, media_type text, markdown_sha256 text, created_at timestamp with time zone)
    LANGUAGE sql STABLE
    AS $$
WITH RECURSIVE tree AS (
    SELECT placement.id, placement.parent_id, placement.node_kind,
        placement.name, placement.document_id,
        CASE WHEN placement.node_kind = 'folder' THEN placement.name ELSE '' END AS folder_path
    FROM document_placements placement
    WHERE placement.tenant_id = p_tenant_id
      AND placement.owner_human_actor_id = p_owner_actor_id
      AND placement.scope_kind = 'personal'
      AND placement.parent_id IS NULL
      AND placement.deleted_at IS NULL
    UNION ALL
    SELECT child.id, child.parent_id, child.node_kind, child.name,
        child.document_id,
        CASE WHEN child.node_kind = 'folder'
            THEN concat_ws('/', nullif(tree.folder_path, ''), child.name)
            ELSE tree.folder_path END
    FROM document_placements child
    JOIN tree ON tree.id = child.parent_id
    WHERE child.tenant_id = p_tenant_id
      AND child.owner_human_actor_id = p_owner_actor_id
      AND child.scope_kind = 'personal'
      AND child.deleted_at IS NULL
), candidates AS (
    SELECT tree.document_id, tree.folder_path, 'my_pages'::text AS origin_kind
    FROM tree
    WHERE tree.node_kind = 'document'
    UNION ALL
    SELECT item.document_id, '', 'mail'
    FROM wiki_source_items item
    JOIN document_context_bindings binding
      ON binding.document_id = item.document_id
     AND binding.tenant_id = item.tenant_id
     AND binding.binding_kind = 'wiki_source'
     AND binding.status = 'active'
    JOIN personal_wikis wiki
      ON wiki.id = binding.wiki_id
     AND wiki.tenant_id = item.tenant_id
     AND wiki.owner_actor_id = item.owner_actor_id
     AND wiki.deleted_at IS NULL
    WHERE item.tenant_id = p_tenant_id
      AND item.owner_actor_id = p_owner_actor_id
), current_documents AS (
    SELECT DISTINCT ON (candidates.document_id)
        candidates.document_id, candidates.folder_path, candidates.origin_kind
    FROM candidates
    ORDER BY candidates.document_id, candidates.origin_kind, candidates.folder_path
)
SELECT current_documents.folder_path,
    current_documents.origin_kind,
    document.id,
    text.source_kind,
    text.source_id,
    document.title,
    coalesce(version.filename, document.title),
    coalesce(version.media_type, 'text/markdown'),
    text.markdown_sha256,
    coalesce(version.created_at, text.updated_at)
FROM current_documents
JOIN documents document
  ON document.id = current_documents.document_id
 AND document.tenant_id = p_tenant_id
 AND document.status = 'active'
JOIN document_texts text
  ON text.document_id = document.id
 AND text.status = 'ready'
LEFT JOIN document_versions version
  ON text.source_kind = 'file_version'
 AND version.id = text.source_id
 AND version.document_id = document.id
WHERE NOT EXISTS (
    SELECT 1 FROM document_context_bindings page
    WHERE page.document_id = document.id AND page.tenant_id = document.tenant_id
      AND page.binding_kind = 'wiki_page')
  AND (text.source_kind = 'native_body'
       OR EXISTS (SELECT 1 FROM document_text_heads head
                  WHERE head.id = document.id AND head.tenant_id = document.tenant_id))
  AND public.source_rejection_reason(document.native_import_status,
        version.filename, version.representation_format, text.source_kind,
        version.media_type, text.status,
        octet_length(text.markdown)::bigint, text.longest_line_bytes) IS NULL
ORDER BY current_documents.folder_path, document.id
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.wiki_reads_file_format(media_type text, filename text, representation_format text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    AS $_$
SELECT CASE
    WHEN format.extension = ANY (ARRAY['md', 'markdown', 'txt', 'htm', 'html', 'xhtml', 'mht', 'mhtml', 'eml',
                                       'pdf', 'doc', 'docx', 'dotx', 'pptx', 'potx', 'ppsx', 'odt', 'odp', 'epub'])
        THEN true
    WHEN format.extension = ANY (ARRAY['avif', 'bmp', 'gif', 'heic', 'heif', 'ico', 'jpeg', 'jpg', 'png', 'svg',
                                       'tif', 'tiff', 'webp', 'aac', 'flac', 'm4a', 'mp3', 'ogg', 'wav', 'avi', 'mkv',
                                       'mov', 'mp4', 'webm', '7z', 'gz', 'gzip', 'rar', 'tar', 'tgz', 'zip', 'ppt',
                                       'csv', 'ods', 'tsv', 'xls', 'xlsx', 'xltx', 'json', 'log', 'sql', 'toml', 'xml',
                                       'yaml', 'yml', 'c', 'cpp', 'css', 'go', 'h', 'hpp', 'java', 'js', 'jsx', 'less',
                                       'mmd', 'py', 'rs', 'scss', 'sh', 'ts', 'tsx'])
        THEN false
    WHEN format.media_type = ANY (ARRAY[
            'text/markdown', 'text/x-markdown', 'text/plain', 'text/html', 'application/xhtml+xml',
            'message/rfc822', 'multipart/related', 'application/x-mimearchive', 'application/pdf',
            'application/msword', 'application/vnd.ms-word', 'application/x-msword',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
            'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            'application/vnd.openxmlformats-officedocument.presentationml.template',
            'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
            'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.presentation',
            'application/epub+zip'])
        THEN true
    ELSE format.representation = ANY (ARRAY['markdown', 'plain_text', 'html', 'pdf', 'doc', 'docx', 'dotx', 'pptx',
                                             'potx', 'ppsx', 'odt', 'odp', 'epub', 'eml', 'mht', 'mhtml'])
END
FROM (SELECT lower(trim(split_part(coalesce(media_type, ''), ';', 1))) AS media_type,
             lower(substring(coalesce(filename, '') FROM '\.([^./]+)$')) AS extension,
             lower(coalesce(representation_format, '')) AS representation) format
$_$;
-- +goose StatementEnd
