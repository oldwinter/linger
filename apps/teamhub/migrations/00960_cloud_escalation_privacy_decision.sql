-- +goose Up
-- Add the cloud_escalation_privacy TypedCard decision kind for Level 2 Mode A
-- cloud escalations that require explicit human privacy review before dispatch.
ALTER TABLE public.decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE public.decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_sources', 'connection_auth', 'provider_key', 'browser_connection',
    'room_creation', 'computer_permission', 'search_key', 'external_access_request',
    'cli_action_confirmation', 'cloud_escalation_privacy'
]));

-- +goose Down
DELETE FROM public.decisions WHERE kind = 'cloud_escalation_privacy';
ALTER TABLE public.decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE public.decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_sources', 'connection_auth', 'provider_key', 'browser_connection',
    'room_creation', 'computer_permission', 'search_key', 'external_access_request',
    'cli_action_confirmation'
]));
