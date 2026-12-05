-- +goose Up
-- Add dense vector embedding storage for memory_index.chunks to enable local
-- hybrid (lexical + semantic + rerank) retrieval on Apple Silicon hosts while
-- remaining idempotent and compatible with databases without pgvector installed.
-- +goose StatementBegin
DO $$
DECLARE
    has_pgvector boolean;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM pg_available_extensions
        WHERE name = 'vector'
    ) INTO has_pgvector;

    IF has_pgvector THEN
        EXECUTE 'CREATE EXTENSION IF NOT EXISTS vector';

        EXECUTE $ddl$
            CREATE TABLE IF NOT EXISTS memory_index.memory_chunk_embeddings (
                source_id text NOT NULL,
                chunk_id text NOT NULL,
                tenant_id text NOT NULL,
                owner_id text NOT NULL,
                agent_id text NOT NULL,
                content_sha256 text NOT NULL,
                model_id text NOT NULL,
                dimensions integer NOT NULL,
                embedding halfvec(1024) NOT NULL,
                created_at timestamp with time zone DEFAULT now() NOT NULL,
                updated_at timestamp with time zone DEFAULT now() NOT NULL,
                CONSTRAINT memory_chunk_embeddings_pkey PRIMARY KEY (source_id, chunk_id, model_id),
                CONSTRAINT memory_chunk_embeddings_content_sha256_check CHECK (content_sha256 ~ '^[a-f0-9]{64}$'::text),
                CONSTRAINT memory_chunk_embeddings_model_id_check CHECK (length(model_id) >= 1 AND length(model_id) <= 200),
                CONSTRAINT memory_chunk_embeddings_dimensions_check CHECK (dimensions = 1024),
                CONSTRAINT memory_chunk_embeddings_chunk_fkey
                    FOREIGN KEY (source_id, chunk_id)
                    REFERENCES memory_index.chunks (source_id, id)
                    ON DELETE CASCADE
            )
        $ddl$;

        EXECUTE $idx$
            CREATE INDEX IF NOT EXISTS memory_index_chunk_embeddings_hnsw_idx
                ON memory_index.memory_chunk_embeddings
                USING hnsw (embedding halfvec_cosine_ops)
                WITH (m = 16, ef_construction = 64)
        $idx$;
    ELSE
        EXECUTE $ddl$
            CREATE TABLE IF NOT EXISTS memory_index.memory_chunk_embeddings (
                source_id text NOT NULL,
                chunk_id text NOT NULL,
                tenant_id text NOT NULL,
                owner_id text NOT NULL,
                agent_id text NOT NULL,
                content_sha256 text NOT NULL,
                model_id text NOT NULL,
                dimensions integer NOT NULL,
                embedding real[] NOT NULL,
                created_at timestamp with time zone DEFAULT now() NOT NULL,
                updated_at timestamp with time zone DEFAULT now() NOT NULL,
                CONSTRAINT memory_chunk_embeddings_pkey PRIMARY KEY (source_id, chunk_id, model_id),
                CONSTRAINT memory_chunk_embeddings_content_sha256_check CHECK (content_sha256 ~ '^[a-f0-9]{64}$'::text),
                CONSTRAINT memory_chunk_embeddings_model_id_check CHECK (length(model_id) >= 1 AND length(model_id) <= 200),
                CONSTRAINT memory_chunk_embeddings_dimensions_check CHECK (dimensions = 1024),
                CONSTRAINT memory_chunk_embeddings_chunk_fkey
                    FOREIGN KEY (source_id, chunk_id)
                    REFERENCES memory_index.chunks (source_id, id)
                    ON DELETE CASCADE
            )
        $ddl$;
    END IF;

    EXECUTE $idx$
        CREATE INDEX IF NOT EXISTS memory_index_chunk_embeddings_scope_idx
            ON memory_index.memory_chunk_embeddings (tenant_id, owner_id, agent_id, model_id)
    $idx$;
END
$$;
-- +goose StatementEnd

-- +goose Down
DROP TABLE IF EXISTS memory_index.memory_chunk_embeddings;
