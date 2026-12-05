-- +goose Up
-- Per-phone Live Activity push grants for Pocket Handoff and active desktop
-- lock/handoff state keyed by account and computer.
ALTER TABLE paired_phones
    ADD COLUMN IF NOT EXISTS push_to_start_grant text NOT NULL DEFAULT ''
        CHECK (char_length(push_to_start_grant) <= 2048),
    ADD COLUMN IF NOT EXISTS active_activity_grant text NOT NULL DEFAULT ''
        CHECK (char_length(active_activity_grant) <= 2048),
    ADD COLUMN IF NOT EXISTS activity_id text NOT NULL DEFAULT ''
        CHECK (char_length(activity_id) <= 128),
    ADD COLUMN IF NOT EXISTS handoff_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS live_activity_updated_at timestamptz;

CREATE INDEX IF NOT EXISTS paired_phones_live_activity_account_idx
    ON paired_phones (account_id)
    WHERE removed_at IS NULL
      AND approved_at IS NOT NULL
      AND handoff_enabled = true
      AND (push_to_start_grant <> '' OR active_activity_grant <> '' OR push_grant IS NOT NULL);

CREATE TABLE IF NOT EXISTS desktop_handoff_states (
    account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    computer_id text NOT NULL DEFAULT '' CHECK (char_length(computer_id) <= 128),
    lock_state text NOT NULL CHECK (lock_state IN ('locked', 'unlocked')),
    handoff_active boolean NOT NULL DEFAULT false,
    content_state jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(content_state) = 'object'),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, computer_id)
);

-- +goose Down
DROP TABLE IF EXISTS desktop_handoff_states;
DROP INDEX IF EXISTS paired_phones_live_activity_account_idx;
ALTER TABLE paired_phones
    DROP COLUMN IF EXISTS live_activity_updated_at,
    DROP COLUMN IF EXISTS handoff_enabled,
    DROP COLUMN IF EXISTS activity_id,
    DROP COLUMN IF EXISTS active_activity_grant,
    DROP COLUMN IF EXISTS push_to_start_grant;
