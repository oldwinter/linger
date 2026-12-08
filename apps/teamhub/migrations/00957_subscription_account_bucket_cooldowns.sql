-- +goose Up
-- Add per-bucket quota cooldown tracking and redacted native account metadata
-- fields to local_computer_subscription_accounts (zero breaking changes;
-- raw OAuth tokens stay strictly on the host Computer).

ALTER TABLE public.local_computer_subscription_accounts
    ADD COLUMN bucket_cooldowns jsonb NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN account_email text NOT NULL DEFAULT '' CHECK (length(account_email) <= 320),
    ADD COLUMN account_subject text NOT NULL DEFAULT '' CHECK (length(account_subject) <= 256),
    ADD COLUMN is_native_active boolean NOT NULL DEFAULT false,
    ADD COLUMN storage_mode text NOT NULL DEFAULT '' CHECK (storage_mode IN ('', 'keychain', 'secret_service', 'file_store', 'isolated_home'));

-- +goose Down
ALTER TABLE public.local_computer_subscription_accounts
    DROP COLUMN IF EXISTS storage_mode,
    DROP COLUMN IF EXISTS is_native_active,
    DROP COLUMN IF EXISTS account_subject,
    DROP COLUMN IF EXISTS account_email,
    DROP COLUMN IF EXISTS bucket_cooldowns;
