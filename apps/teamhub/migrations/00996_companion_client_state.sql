-- +goose Up
-- LingerX Companion client state, E2EE sync conflict records, local pre-rollback
-- protection snapshots, hosted Public Garden deployment tracking, and default-off
-- policy for legacy upstream mobile relay settings.

ALTER TABLE public.mobile_relay_settings
    ALTER COLUMN enabled SET DEFAULT false;

ALTER TABLE public.mobile_relay_nodes
    ALTER COLUMN enabled SET DEFAULT false;

CREATE TABLE IF NOT EXISTS public.companion_client_state (
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    endpoint_url text NOT NULL DEFAULT '' CHECK (char_length(endpoint_url) <= 512),
    mode text NOT NULL DEFAULT 'local_only' CHECK (mode IN ('local_only', 'self_hosted', 'official')),
    vault_id text NOT NULL DEFAULT '' CHECK (char_length(vault_id) <= 128),
    device_id text NOT NULL DEFAULT '' CHECK (char_length(device_id) <= 128),
    device_name text NOT NULL DEFAULT '' CHECK (char_length(device_name) <= 128),
    sync_enabled boolean NOT NULL DEFAULT false,
    relay_enabled boolean NOT NULL DEFAULT false,
    air_gapped boolean NOT NULL DEFAULT false,
    auth_token_sealed bytea,
    master_key_sealed bytea,
    recovery_salt bytea,
    entitlement_token_sealed bytea,
    custom_entitlement_public_key text NOT NULL DEFAULT '' CHECK (char_length(custom_entitlement_public_key) <= 256),
    relay_url text NOT NULL DEFAULT '' CHECK (char_length(relay_url) <= 512),
    relay_static_public_key text NOT NULL DEFAULT '' CHECK (char_length(relay_static_public_key) <= 128),
    relay_spki_pins jsonb NOT NULL DEFAULT '[]'::jsonb,
    last_head_commit_id text NOT NULL DEFAULT '' CHECK (char_length(last_head_commit_id) <= 128),
    last_server_seq bigint NOT NULL DEFAULT 0 CHECK (last_server_seq >= 0),
    vector_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
    last_synced_at timestamp with time zone,
    last_sync_error text NOT NULL DEFAULT '' CHECK (char_length(last_sync_error) <= 1024),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, account_id)
);

CREATE INDEX IF NOT EXISTS companion_client_state_relay_active_idx
    ON public.companion_client_state (updated_at DESC)
    WHERE relay_enabled = true AND air_gapped = false AND relay_url <> '';

CREATE TABLE IF NOT EXISTS public.companion_sync_conflicts (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    source_path text NOT NULL CHECK (char_length(source_path) BETWEEN 1 AND 512),
    conflict_path text NOT NULL CHECK (char_length(conflict_path) BETWEEN 1 AND 640),
    local_commit_id text NOT NULL DEFAULT '' CHECK (char_length(local_commit_id) <= 128),
    remote_commit_id text NOT NULL DEFAULT '' CHECK (char_length(remote_commit_id) <= 128),
    remote_device_id text NOT NULL DEFAULT '' CHECK (char_length(remote_device_id) <= 128),
    local_content text NOT NULL DEFAULT '',
    remote_content text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved_local', 'resolved_remote', 'resolved_merged', 'dismissed')),
    resolved_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS companion_sync_conflicts_owner_status_idx
    ON public.companion_sync_conflicts (tenant_id, account_id, status, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS public.companion_local_snapshots (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('pre_rollback', 'manual', 'sync_checkpoint')),
    source_commit_id text NOT NULL DEFAULT '' CHECK (char_length(source_commit_id) <= 128),
    target_commit_id text NOT NULL DEFAULT '' CHECK (char_length(target_commit_id) <= 128),
    summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 512),
    file_count integer NOT NULL DEFAULT 0 CHECK (file_count >= 0),
    total_bytes bigint NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
    manifest_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    payload_zstd bytea NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS companion_local_snapshots_owner_created_idx
    ON public.companion_local_snapshots (tenant_id, account_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS public.companion_garden_deployments (
    slug text NOT NULL CHECK (char_length(slug) BETWEEN 1 AND 160),
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    title text NOT NULL DEFAULT '' CHECK (char_length(title) <= 200),
    public_url text NOT NULL DEFAULT '' CHECK (char_length(public_url) <= 512),
    custom_domain text NOT NULL DEFAULT '' CHECK (char_length(custom_domain) <= 255),
    custom_domain_status text NOT NULL DEFAULT 'none' CHECK (custom_domain_status IN ('none', 'pending', 'verified', 'failed')),
    verification_token text NOT NULL DEFAULT '' CHECK (char_length(verification_token) <= 256),
    page_count integer NOT NULL DEFAULT 0 CHECK (page_count >= 0),
    bundle_sha256 text NOT NULL DEFAULT '' CHECK (char_length(bundle_sha256) <= 64),
    status text NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'unpublished')),
    published_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, account_id, slug)
);

-- +goose Down
DROP TABLE IF EXISTS public.companion_garden_deployments;
DROP INDEX IF EXISTS public.companion_local_snapshots_owner_created_idx;
DROP TABLE IF EXISTS public.companion_local_snapshots;
DROP INDEX IF EXISTS public.companion_sync_conflicts_owner_status_idx;
DROP TABLE IF EXISTS public.companion_sync_conflicts;
DROP INDEX IF EXISTS public.companion_client_state_relay_active_idx;
DROP TABLE IF EXISTS public.companion_client_state;
ALTER TABLE public.mobile_relay_nodes
    ALTER COLUMN enabled SET DEFAULT true;
ALTER TABLE public.mobile_relay_settings
    ALTER COLUMN enabled SET DEFAULT true;
