-- +goose Up
-- Evolve personal Pinned Live Cards into persistent Live Panels & Interactive
-- Pages with optional standalone creation (nullable source room/message),
-- multi-surface persistent docking (Home dock, Right Sidebar tab, Desktop
-- floating window), declarative panel specifications, Automation auto-refresh
-- bindings, and read-only / team-live-refresh Public Garden shares.
ALTER TABLE public.pinned_widgets
    ALTER COLUMN source_room_id DROP NOT NULL,
    ALTER COLUMN source_message_id DROP NOT NULL,
    ADD COLUMN panel_kind text NOT NULL DEFAULT 'widget',
    ADD COLUMN template_kind text NOT NULL DEFAULT 'custom',
    ADD COLUMN dock_home boolean NOT NULL DEFAULT false,
    ADD COLUMN dock_sidebar boolean NOT NULL DEFAULT false,
    ADD COLUMN panel_spec_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN bound_routine_id text NULL,
    ADD COLUMN last_refreshed_at timestamp with time zone NULL,
    ADD COLUMN refresh_status text NOT NULL DEFAULT 'idle',
    ADD COLUMN refresh_error_code text NOT NULL DEFAULT '',
    ADD CONSTRAINT pinned_widgets_source_pair_check
        CHECK ((source_room_id IS NULL) = (source_message_id IS NULL)),
    ADD CONSTRAINT pinned_widgets_panel_kind_check
        CHECK (panel_kind IN ('widget', 'briefing', 'live_panel')),
    ADD CONSTRAINT pinned_widgets_template_kind_check
        CHECK (template_kind IN ('custom', 'daily_todo', 'habit_tracker', 'briefing_dashboard', 'quick_actions')),
    ADD CONSTRAINT pinned_widgets_panel_spec_json_check
        CHECK (jsonb_typeof(panel_spec_json) = 'object' AND octet_length(panel_spec_json::text) <= 65536),
    ADD CONSTRAINT pinned_widgets_refresh_status_check
        CHECK (refresh_status IN ('idle', 'refreshing', 'succeeded', 'failed')),
    ADD CONSTRAINT pinned_widgets_refresh_error_code_check
        CHECK (char_length(refresh_error_code) <= 64),
    ADD CONSTRAINT pinned_widgets_bound_routine_fkey
        FOREIGN KEY (bound_routine_id) REFERENCES public.room_reminders(id) ON DELETE SET NULL;

CREATE INDEX pinned_widgets_bound_routine_idx
    ON public.pinned_widgets USING btree (bound_routine_id)
    WHERE bound_routine_id IS NOT NULL;

CREATE TABLE public.live_panel_shares (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    widget_id text NOT NULL,
    owner_actor_id text NOT NULL,
    token_hash bytea NOT NULL UNIQUE,
    title text NOT NULL,
    description text NOT NULL DEFAULT '',
    snapshot_spec_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    snapshot_html text NOT NULL,
    companion_slug text NOT NULL DEFAULT '',
    companion_public_url text NOT NULL DEFAULT '',
    allow_team_live_refresh boolean NOT NULL DEFAULT false,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    revoked_at timestamp with time zone NULL,
    CONSTRAINT live_panel_shares_widget_fkey
        FOREIGN KEY (widget_id) REFERENCES public.pinned_widgets(id) ON DELETE CASCADE,
    CONSTRAINT live_panel_shares_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT live_panel_shares_token_hash_len_check
        CHECK (octet_length(token_hash) = 32),
    CONSTRAINT live_panel_shares_title_len_check
        CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
    CONSTRAINT live_panel_shares_description_len_check
        CHECK (char_length(description) <= 400),
    CONSTRAINT live_panel_shares_snapshot_spec_check
        CHECK (jsonb_typeof(snapshot_spec_json) = 'object' AND octet_length(snapshot_spec_json::text) <= 65536),
    CONSTRAINT live_panel_shares_snapshot_html_bytes_check
        CHECK (octet_length(snapshot_html) BETWEEN 1 AND 131072),
    CONSTRAINT live_panel_shares_companion_slug_len_check
        CHECK (char_length(companion_slug) <= 160),
    CONSTRAINT live_panel_shares_companion_url_len_check
        CHECK (char_length(companion_public_url) <= 1024)
);

CREATE INDEX live_panel_shares_widget_idx
    ON public.live_panel_shares USING btree (tenant_id, owner_actor_id, widget_id, created_at DESC, id DESC);

-- +goose Down
DROP TABLE public.live_panel_shares;
DROP INDEX public.pinned_widgets_bound_routine_idx;
DELETE FROM public.pinned_widgets WHERE source_room_id IS NULL OR source_message_id IS NULL;
ALTER TABLE public.pinned_widgets
    DROP CONSTRAINT pinned_widgets_bound_routine_fkey,
    DROP CONSTRAINT pinned_widgets_refresh_error_code_check,
    DROP CONSTRAINT pinned_widgets_refresh_status_check,
    DROP CONSTRAINT pinned_widgets_panel_spec_json_check,
    DROP CONSTRAINT pinned_widgets_template_kind_check,
    DROP CONSTRAINT pinned_widgets_panel_kind_check,
    DROP CONSTRAINT pinned_widgets_source_pair_check,
    DROP COLUMN refresh_error_code,
    DROP COLUMN refresh_status,
    DROP COLUMN last_refreshed_at,
    DROP COLUMN bound_routine_id,
    DROP COLUMN panel_spec_json,
    DROP COLUMN dock_sidebar,
    DROP COLUMN dock_home,
    DROP COLUMN template_kind,
    DROP COLUMN panel_kind,
    ALTER COLUMN source_message_id SET NOT NULL,
    ALTER COLUMN source_room_id SET NOT NULL;
