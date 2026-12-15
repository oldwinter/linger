-- +goose Up
-- Add the secure_form TypedCard decision kind for zero-plaintext inline local
-- browser credential filling. Secret values never touch TeamHub; only card
-- schema metadata and final fill status (filled | page_changed_retry | deny)
-- are recorded.
ALTER TABLE public.decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE public.decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_sources', 'connection_auth', 'provider_key', 'browser_connection',
    'room_creation', 'computer_permission', 'search_key', 'external_access_request',
    'cli_action_confirmation', 'cloud_escalation_privacy', 'secure_form'
]));

-- +goose Down
DELETE FROM public.decisions WHERE kind = 'secure_form';
ALTER TABLE public.decisions DROP CONSTRAINT decisions_kind_check;
ALTER TABLE public.decisions ADD CONSTRAINT decisions_kind_check CHECK (kind = ANY (ARRAY[
    'connector_write', 'agent_change', 'question', 'runtime_permission', 'profile_setup_apps',
    'profile_setup_sources', 'connection_auth', 'provider_key', 'browser_connection',
    'room_creation', 'computer_permission', 'search_key', 'external_access_request',
    'cli_action_confirmation', 'cloud_escalation_privacy'
]));
