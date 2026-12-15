-- +goose Up
-- Track T10: E2EE Trusted Person A2A Network & Enterprise Intranet Shared Team Bots.
-- Dynamically allocated at origin/main max_migration + 1 (01004 + 1 = 01005).

-- ============================================================================
-- Part 1: C-side E2EE Trusted Person A2A Network
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.trust_local_identities (
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    host_id text NOT NULL CHECK (host_id ~ '^[0-9a-f]{32}$'),
    public_key_b64 text NOT NULL CHECK (char_length(public_key_b64) BETWEEN 32 AND 128),
    private_key_sealed bytea NOT NULL,
    display_name text NOT NULL DEFAULT '' CHECK (char_length(display_name) <= 120),
    require_owner_approval boolean NOT NULL DEFAULT true,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, account_id),
    UNIQUE (tenant_id, host_id)
);

CREATE TABLE IF NOT EXISTS public.trust_peer_invites (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    invite_code_hash text NOT NULL UNIQUE CHECK (invite_code_hash ~ '^[0-9a-f]{64}$'),
    label text NOT NULL DEFAULT '' CHECK (char_length(label) <= 120),
    relay_url text NOT NULL DEFAULT '' CHECK (char_length(relay_url) <= 512),
    creator_host_id text NOT NULL CHECK (creator_host_id ~ '^[0-9a-f]{32}$'),
    creator_public_key_b64 text NOT NULL CHECK (char_length(creator_public_key_b64) BETWEEN 32 AND 128),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'revoked', 'expired')),
    claimed_by_peer_id text NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT trust_peer_invites_expiry_check CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS trust_peer_invites_owner_idx
    ON public.trust_peer_invites (tenant_id, account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.trust_peers (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    peer_host_id text NOT NULL CHECK (peer_host_id ~ '^[0-9a-f]{32}$'),
    peer_public_key_b64 text NOT NULL CHECK (char_length(peer_public_key_b64) BETWEEN 32 AND 128),
    display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120),
    safety_fingerprint text NOT NULL CHECK (char_length(btrim(safety_fingerprint)) BETWEEN 8 AND 128),
    relay_url text NOT NULL DEFAULT '' CHECK (char_length(relay_url) <= 512),
    status text NOT NULL DEFAULT 'pending_local_consent' CHECK (
        status IN ('pending_local_consent', 'pending_remote_consent', 'active', 'revoked')
    ),
    local_consent text NOT NULL DEFAULT 'pending' CHECK (local_consent IN ('pending', 'approved', 'rejected')),
    remote_consent text NOT NULL DEFAULT 'pending' CHECK (remote_consent IN ('pending', 'approved', 'rejected')),
    require_owner_approval boolean NOT NULL DEFAULT true,
    invite_id text NULL REFERENCES public.trust_peer_invites(id) ON DELETE SET NULL,
    established_at timestamp with time zone NULL,
    revoked_at timestamp with time zone NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (tenant_id, account_id, peer_host_id),
    CONSTRAINT trust_peers_active_requires_mutual_consent CHECK (
        status <> 'active' OR (local_consent = 'approved' AND remote_consent = 'approved')
    ),
    CONSTRAINT trust_peers_revoked_shape CHECK (
        (status = 'revoked') = (revoked_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS trust_peers_owner_status_idx
    ON public.trust_peers (tenant_id, account_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.trust_group_contexts (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
    purpose text NOT NULL DEFAULT '' CHECK (char_length(purpose) <= 500),
    member_peer_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
    isolation_mode text NOT NULL DEFAULT 'strict_ephemeral' CHECK (isolation_mode = 'strict_ephemeral'),
    allow_personal_memory boolean NOT NULL DEFAULT false CHECK (allow_personal_memory = false),
    allow_local_vault boolean NOT NULL DEFAULT false CHECK (allow_local_vault = false),
    allow_personal_connectors boolean NOT NULL DEFAULT false CHECK (allow_personal_connectors = false),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
    expires_at timestamp with time zone NULL,
    closed_at timestamp with time zone NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT trust_group_contexts_closed_shape CHECK (
        (status = 'closed') = (closed_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS trust_group_contexts_owner_status_idx
    ON public.trust_group_contexts (tenant_id, account_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.trust_group_messages (
    id text PRIMARY KEY,
    group_context_id text NOT NULL REFERENCES public.trust_group_contexts(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    sender_label text NOT NULL CHECK (char_length(btrim(sender_label)) BETWEEN 1 AND 120),
    sender_peer_id text NULL REFERENCES public.trust_peers(id) ON DELETE SET NULL,
    body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 16000),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS trust_group_messages_group_created_idx
    ON public.trust_group_messages (group_context_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS public.trust_a2a_exchanges (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    peer_id text NOT NULL REFERENCES public.trust_peers(id) ON DELETE CASCADE,
    group_context_id text NULL REFERENCES public.trust_group_contexts(id) ON DELETE SET NULL,
    direction text NOT NULL CHECK (direction IN ('outbound', 'inbound')),
    protocol text NOT NULL CHECK (protocol IN ('schedule_availability', 'file_transfer', 'task_sync')),
    status text NOT NULL CHECK (status IN (
        'pending_owner_approval',
        'approved_and_sent',
        'rejected_by_owner',
        'blocked_airgap',
        'received_pending_accept',
        'accepted',
        'rejected'
    )),
    disclosure_summary text NOT NULL CHECK (char_length(btrim(disclosure_summary)) BETWEEN 1 AND 512),
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    payload_sealed bytea NOT NULL,
    wire_envelope_b64 text NOT NULL DEFAULT '',
    remote_envelope_id text NOT NULL DEFAULT '' CHECK (char_length(remote_envelope_id) <= 128),
    file_name text NOT NULL DEFAULT '' CHECK (char_length(file_name) <= 255),
    file_size_bytes bigint NOT NULL DEFAULT 0 CHECK (file_size_bytes >= 0),
    file_sha256 text NOT NULL DEFAULT '' CHECK (file_sha256 = '' OR file_sha256 ~ '^[0-9a-f]{64}$'),
    approved_at timestamp with time zone NULL,
    decided_at timestamp with time zone NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS trust_a2a_exchanges_owner_idx
    ON public.trust_a2a_exchanges (tenant_id, account_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS trust_a2a_exchanges_peer_idx
    ON public.trust_a2a_exchanges (peer_id, status, created_at DESC);

-- ============================================================================
-- Part 2: B-side Enterprise Intranet Shared Team Bots (Two-Layer Isolation)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.team_bots (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    org_id text NOT NULL DEFAULT '',
    source_agent_actor_id text NULL,
    slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
    display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120),
    description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
    visibility_scope text NOT NULL DEFAULT 'organization' CHECK (visibility_scope IN ('organization', 'groups')),
    allowed_groups text[] NOT NULL DEFAULT ARRAY[]::text[],
    shared_instructions text NOT NULL CHECK (char_length(btrim(shared_instructions)) BETWEEN 1 AND 50000),
    shared_skill_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
    shared_document_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
    enterprise_connector_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
    leak_guard_mode text NOT NULL DEFAULT 'strict_block' CHECK (leak_guard_mode IN ('strict_block', 'redact_and_audit')),
    knowledge_revision bigint NOT NULL DEFAULT 1 CHECK (knowledge_revision >= 1),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_by_account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE RESTRICT,
    updated_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (tenant_id, slug)
);

CREATE INDEX IF NOT EXISTS team_bots_tenant_status_idx
    ON public.team_bots (tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS team_bots_source_agent_idx
    ON public.team_bots (tenant_id, source_agent_actor_id)
    WHERE source_agent_actor_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.team_bot_private_sessions (
    id text PRIMARY KEY,
    team_bot_id text NOT NULL REFERENCES public.team_bots(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    member_account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (team_bot_id, member_account_id)
);

CREATE INDEX IF NOT EXISTS team_bot_private_sessions_member_idx
    ON public.team_bot_private_sessions (tenant_id, member_account_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.team_bot_private_messages (
    id text PRIMARY KEY,
    session_id text NOT NULL REFERENCES public.team_bot_private_sessions(id) ON DELETE CASCADE,
    team_bot_id text NOT NULL REFERENCES public.team_bots(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    member_account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    sender_role text NOT NULL CHECK (sender_role IN ('member', 'bot')),
    body_sealed bytea NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS team_bot_private_messages_session_idx
    ON public.team_bot_private_messages (session_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS public.team_bot_private_memories (
    id text PRIMARY KEY,
    team_bot_id text NOT NULL REFERENCES public.team_bots(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    member_account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    memory_key text NOT NULL CHECK (char_length(btrim(memory_key)) BETWEEN 1 AND 120),
    content_sealed bytea NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (team_bot_id, member_account_id, memory_key)
);

CREATE INDEX IF NOT EXISTS team_bot_private_memories_member_idx
    ON public.team_bot_private_memories (team_bot_id, member_account_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.team_bot_private_connectors (
    id text PRIMARY KEY,
    team_bot_id text NOT NULL REFERENCES public.team_bots(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    member_account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    connector_id text NOT NULL CHECK (char_length(btrim(connector_id)) BETWEEN 1 AND 128),
    connector_label text NOT NULL CHECK (char_length(btrim(connector_label)) BETWEEN 1 AND 120),
    scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (team_bot_id, member_account_id, connector_id)
);

CREATE INDEX IF NOT EXISTS team_bot_private_connectors_member_idx
    ON public.team_bot_private_connectors (team_bot_id, member_account_id);

CREATE TABLE IF NOT EXISTS public.team_bot_knowledge_contributions (
    id text PRIMARY KEY,
    team_bot_id text NOT NULL REFERENCES public.team_bots(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    contributor_account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
    summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 500),
    content_markdown text NOT NULL CHECK (char_length(btrim(content_markdown)) BETWEEN 1 AND 32000),
    tags text[] NOT NULL DEFAULT ARRAY[]::text[],
    status text NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval', 'approved', 'rejected')),
    privacy_precheck_passed boolean NOT NULL DEFAULT true,
    privacy_precheck_warnings text[] NOT NULL DEFAULT ARRAY[]::text[],
    reviewed_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    review_note text NOT NULL DEFAULT '' CHECK (char_length(review_note) <= 500),
    reviewed_at timestamp with time zone NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT team_bot_knowledge_contributions_review_shape CHECK (
        (status = 'pending_approval' AND reviewed_at IS NULL)
        OR (status IN ('approved', 'rejected') AND reviewed_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS team_bot_knowledge_contributions_bot_status_idx
    ON public.team_bot_knowledge_contributions (team_bot_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.team_bot_shared_knowledge (
    id text PRIMARY KEY,
    team_bot_id text NOT NULL REFERENCES public.team_bots(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    source_contribution_id text NULL REFERENCES public.team_bot_knowledge_contributions(id) ON DELETE SET NULL,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
    summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 500),
    content_markdown text NOT NULL CHECK (char_length(btrim(content_markdown)) BETWEEN 1 AND 32000),
    tags text[] NOT NULL DEFAULT ARRAY[]::text[],
    approved_by_account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE RESTRICT,
    approved_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS team_bot_shared_knowledge_bot_idx
    ON public.team_bot_shared_knowledge (team_bot_id, approved_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS public.team_bot_leak_audit_events (
    id text PRIMARY KEY,
    team_bot_id text NOT NULL REFERENCES public.team_bots(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    room_id text NOT NULL DEFAULT '' CHECK (char_length(room_id) <= 128),
    action text NOT NULL CHECK (action IN ('blocked', 'redacted')),
    detector_kinds text[] NOT NULL DEFAULT ARRAY[]::text[],
    match_count integer NOT NULL DEFAULT 0 CHECK (match_count >= 0),
    protected_member_count integer NOT NULL DEFAULT 0 CHECK (protected_member_count >= 0),
    occurred_at timestamp with time zone NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS team_bot_leak_audit_events_bot_idx
    ON public.team_bot_leak_audit_events (team_bot_id, occurred_at DESC, id DESC);

-- +goose Down
DROP TABLE IF EXISTS public.team_bot_leak_audit_events;
DROP TABLE IF EXISTS public.team_bot_shared_knowledge;
DROP TABLE IF EXISTS public.team_bot_knowledge_contributions;
DROP TABLE IF EXISTS public.team_bot_private_connectors;
DROP TABLE IF EXISTS public.team_bot_private_memories;
DROP TABLE IF EXISTS public.team_bot_private_messages;
DROP TABLE IF EXISTS public.team_bot_private_sessions;
DROP TABLE IF EXISTS public.team_bots;

DROP TABLE IF EXISTS public.trust_a2a_exchanges;
DROP TABLE IF EXISTS public.trust_group_messages;
DROP TABLE IF EXISTS public.trust_group_contexts;
DROP TABLE IF EXISTS public.trust_peers;
DROP TABLE IF EXISTS public.trust_peer_invites;
DROP TABLE IF EXISTS public.trust_local_identities;
