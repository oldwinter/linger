-- +goose Up
-- Persist the locally-wrapped E2EE master key envelope and verification tag on
-- companion_client_state so offline/local-only/air-gapped unlock unwraps the
-- exact randomly generated master key (never deriving wrappingKey as masterKey),
-- and index active auto-sync targets for the background sync scheduler.

ALTER TABLE public.companion_client_state
    ADD COLUMN IF NOT EXISTS recovery_wrapped_master_key bytea,
    ADD COLUMN IF NOT EXISTS recovery_verify_tag text NOT NULL DEFAULT '' CHECK (char_length(recovery_verify_tag) <= 128);

CREATE INDEX IF NOT EXISTS companion_client_state_autosync_idx
    ON public.companion_client_state (updated_at ASC)
    WHERE sync_enabled = true AND air_gapped = false AND mode <> 'local_only' AND endpoint_url <> '';

-- +goose Down
DROP INDEX IF EXISTS public.companion_client_state_autosync_idx;
ALTER TABLE public.companion_client_state
    DROP COLUMN IF EXISTS recovery_verify_tag,
    DROP COLUMN IF EXISTS recovery_wrapped_master_key;
