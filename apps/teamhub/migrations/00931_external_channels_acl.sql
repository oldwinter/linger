-- +goose Up
-- External channel bidirectional bridge (Slack / GitHub / Linear), per-agent
-- "Who can ask" external asker allowlist, encrypted channel bindings,
-- bidirectional external thread links, read-only untrusted context entries for
-- non-allowlisted comments, and the external_access_request TypedCard decision
-- kind locked to the Agent's Sponsor.

CREATE TABLE public.agent_external_askers (
    id text PRIMARY KEY CHECK (id ~ '^eask_[a-f0-9]{32}$'),
    tenant_id text NOT NULL,
    agent_actor_id text NOT NULL,
    provider text NOT NULL CHECK (provider IN ('slack', 'github', 'linear')),
    workspace_id text NOT NULL CHECK (length(workspace_id) BETWEEN 1 AND 160),
    external_user_id text NOT NULL CHECK (length(external_user_id) BETWEEN 1 AND 160),
    display_name text NOT NULL DEFAULT '' CHECK (length(display_name) <= 160),
    granted_by_actor_id text NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    revoked_at timestamp with time zone,
    CONSTRAINT agent_external_askers_agent_fk
        FOREIGN KEY (agent_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT agent_external_askers_granted_by_fk
        FOREIGN KEY (granted_by_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id)
);

CREATE UNIQUE INDEX agent_external_askers_unique_idx
    ON public.agent_external_askers (tenant_id, agent_actor_id, provider, workspace_id, external_user_id);

CREATE INDEX agent_external_askers_agent_status_idx
    ON public.agent_external_askers (tenant_id, agent_actor_id, status, provider, created_at DESC, id DESC);

CREATE TABLE public.external_channel_bindings (
    id text PRIMARY KEY CHECK (id ~ '^echb_[a-f0-9]{32}$'),
    tenant_id text NOT NULL,
    agent_actor_id text NOT NULL,
    provider text NOT NULL CHECK (provider IN ('slack', 'github', 'linear')),
    workspace_id text NOT NULL CHECK (length(workspace_id) BETWEEN 1 AND 160),
    workspace_name text NOT NULL DEFAULT '' CHECK (length(workspace_name) <= 160),
    external_bot_id text NOT NULL DEFAULT '' CHECK (length(external_bot_id) <= 160),
    external_bot_handle text NOT NULL DEFAULT '' CHECK (length(external_bot_handle) <= 120),
    owner_external_user_id text NOT NULL DEFAULT '' CHECK (length(owner_external_user_id) <= 160),
    default_room_id text,
    relay_route_id text NOT NULL UNIQUE CHECK (relay_route_id ~ '^ecrt_[a-f0-9]{24,32}$'),
    credentials_ciphertext bytea,
    credential_metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(credential_metadata_json) = 'object'),
    mirror_owner_replies boolean NOT NULL DEFAULT true,
    enabled boolean NOT NULL DEFAULT true,
    created_by_actor_id text NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT external_channel_bindings_agent_fk
        FOREIGN KEY (agent_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT external_channel_bindings_created_by_fk
        FOREIGN KEY (created_by_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id),
    CONSTRAINT external_channel_bindings_default_room_fk
        FOREIGN KEY (default_room_id, tenant_id) REFERENCES public.rooms(id, tenant_id) ON DELETE SET NULL (default_room_id)
);

CREATE UNIQUE INDEX external_channel_bindings_agent_workspace_idx
    ON public.external_channel_bindings (tenant_id, agent_actor_id, provider, workspace_id);

CREATE INDEX external_channel_bindings_agent_enabled_idx
    ON public.external_channel_bindings (tenant_id, agent_actor_id, enabled, created_at DESC, id DESC);

CREATE TABLE public.external_conversation_links (
    id text PRIMARY KEY CHECK (id ~ '^ecl_[a-f0-9]{32}$'),
    tenant_id text NOT NULL,
    binding_id text REFERENCES public.external_channel_bindings(id) ON DELETE SET NULL,
    agent_actor_id text NOT NULL,
    provider text NOT NULL CHECK (provider IN ('slack', 'github', 'linear')),
    workspace_id text NOT NULL CHECK (length(workspace_id) BETWEEN 1 AND 160),
    channel_id text NOT NULL CHECK (length(channel_id) BETWEEN 1 AND 160),
    thread_id text NOT NULL CHECK (length(thread_id) BETWEEN 1 AND 200),
    room_id text NOT NULL,
    thread_root_message_id text,
    task_id text,
    trigger_external_user_id text NOT NULL DEFAULT '' CHECK (length(trigger_external_user_id) <= 160),
    trigger_display_name text NOT NULL DEFAULT '' CHECK (length(trigger_display_name) <= 160),
    triggered_by_owner boolean NOT NULL DEFAULT false,
    external_url text NOT NULL DEFAULT '' CHECK (length(external_url) <= 2000),
    muted_at timestamp with time zone,
    muted_by_actor_id text,
    last_inbound_at timestamp with time zone,
    last_outbound_at timestamp with time zone,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT external_conversation_links_agent_fk
        FOREIGN KEY (agent_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT external_conversation_links_room_fk
        FOREIGN KEY (room_id, tenant_id) REFERENCES public.rooms(id, tenant_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX external_conversation_links_thread_idx
    ON public.external_conversation_links (tenant_id, agent_actor_id, provider, workspace_id, channel_id, thread_id);

CREATE INDEX external_conversation_links_room_idx
    ON public.external_conversation_links (tenant_id, room_id, updated_at DESC, id DESC);

CREATE INDEX external_conversation_links_task_idx
    ON public.external_conversation_links (tenant_id, task_id)
    WHERE task_id IS NOT NULL;

CREATE TABLE public.external_conversation_context (
    id text PRIMARY KEY CHECK (id ~ '^ectx_[a-f0-9]{32}$'),
    link_id text NOT NULL REFERENCES public.external_conversation_links(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    external_user_id text NOT NULL CHECK (length(external_user_id) BETWEEN 1 AND 160),
    display_name text NOT NULL DEFAULT '' CHECK (length(display_name) <= 160),
    external_message_id text NOT NULL DEFAULT '' CHECK (length(external_message_id) <= 200),
    body text NOT NULL CHECK (length(body) <= 8000),
    can_authorize boolean NOT NULL DEFAULT false CHECK (can_authorize = false),
    received_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX external_conversation_context_link_time_idx
    ON public.external_conversation_context (link_id, received_at DESC, id DESC);

-- An external_access_request card lets an Agent's Sponsor grant or decline
-- an unauthorized external asker from Web or Mobile Needs You inbox.
ALTER TABLE public.decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE public.decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_sources', 'connection_auth', 'provider_key', 'browser_connection',
    'room_creation', 'computer_permission', 'search_key', 'external_access_request'
]));

-- +goose Down
DELETE FROM public.decisions WHERE kind = 'external_access_request';
ALTER TABLE public.decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE public.decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_sources', 'connection_auth', 'provider_key', 'browser_connection',
    'room_creation', 'computer_permission', 'search_key'
]));
DROP TABLE public.external_conversation_context;
DROP TABLE public.external_conversation_links;
DROP TABLE public.external_channel_bindings;
DROP TABLE public.agent_external_askers;
