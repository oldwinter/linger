-- +goose Up
-- Per-account, per-tenant left sidebar room ordering and custom section layout
-- synchronized across Web, Desktop, and Mobile clients.
CREATE TABLE public.room_sidebar_organizations (
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    organization jsonb NOT NULL CHECK (jsonb_typeof(organization) = 'object'),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account_id, tenant_id)
);

-- +goose Down
DROP TABLE public.room_sidebar_organizations;
