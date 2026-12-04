-- +goose Up
-- Tenant-scoped Direct Google OAuth (BYO Google Cloud OAuth credentials)
-- configuration and sealed client secrets. Coexists cleanly alongside
-- Composio-managed connections in public.external_connections while never
-- storing or echoing plaintext client secrets.

CREATE TABLE public.google_direct_oauth_configs (
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    auth_mode text NOT NULL DEFAULT 'direct_oauth'
        CHECK (auth_mode IN ('direct_oauth', 'composio')),
    client_id text NOT NULL DEFAULT ''
        CHECK (length(client_id) <= 512),
    client_secret_ciphertext bytea,
    scopes_json jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(scopes_json) = 'array'),
    status text NOT NULL DEFAULT 'not_configured'
        CHECK (status IN ('not_configured', 'configured', 'connected', 'expired', 'error')),
    account_email text NOT NULL DEFAULT ''
        CHECK (length(account_email) <= 320),
    token_expires_at timestamp with time zone,
    last_error text NOT NULL DEFAULT ''
        CHECK (length(last_error) <= 500),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, account_id)
);

CREATE INDEX google_direct_oauth_configs_account_idx
    ON public.google_direct_oauth_configs (account_id, tenant_id);

-- +goose Down
DROP TABLE IF EXISTS public.google_direct_oauth_configs;
