-- +goose Up
-- Add the cli_action_confirmation TypedCard decision kind for Tier C high-risk
-- Agent CLI actions that require explicit one-time Sponsor confirmation.
ALTER TABLE public.decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE public.decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_sources', 'connection_auth', 'provider_key', 'browser_connection',
    'room_creation', 'computer_permission', 'search_key', 'external_access_request',
    'cli_action_confirmation'
]));

-- +goose Down
DELETE FROM public.decisions WHERE kind = 'cli_action_confirmation';
ALTER TABLE public.decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE public.decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_sources', 'connection_auth', 'provider_key', 'browser_connection',
    'room_creation', 'computer_permission', 'search_key', 'external_access_request'
]));
