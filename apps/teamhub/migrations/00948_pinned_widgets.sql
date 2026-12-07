-- +goose Up
-- Personal Pinned Live Cards synced across Web, Desktop floating windows, and
-- Mobile companion widgets. Each card belongs strictly to one Human Actor in
-- one Tenant and references a conversation Message the owner can read.
CREATE TABLE public.pinned_widgets (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    source_room_id text NOT NULL,
    source_message_id text NOT NULL,
    title text NOT NULL,
    html_fragment text NOT NULL,
    summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    size_preset text NOT NULL DEFAULT 'compact',
    desktop_pinned boolean NOT NULL DEFAULT false,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT pinned_widgets_owner_actor_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT pinned_widgets_source_room_fkey
        FOREIGN KEY (source_room_id, tenant_id) REFERENCES public.rooms(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT pinned_widgets_source_message_fkey
        FOREIGN KEY (source_message_id, tenant_id, source_room_id) REFERENCES public.messages(id, tenant_id, room_id) ON DELETE CASCADE,
    CONSTRAINT pinned_widgets_title_len_check
        CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
    CONSTRAINT pinned_widgets_html_bytes_check
        CHECK (octet_length(html_fragment) BETWEEN 1 AND 131072),
    CONSTRAINT pinned_widgets_summary_json_check
        CHECK (jsonb_typeof(summary_json) = 'object' AND octet_length(summary_json::text) <= 8192),
    CONSTRAINT pinned_widgets_size_preset_check
        CHECK (size_preset IN ('compact', 'medium', 'wide'))
);

CREATE INDEX pinned_widgets_owner_created_idx
    ON public.pinned_widgets USING btree (tenant_id, owner_actor_id, created_at DESC, id DESC);

-- +goose Down
DROP TABLE public.pinned_widgets;
