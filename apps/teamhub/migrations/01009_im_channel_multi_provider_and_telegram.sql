-- +goose Up
-- Expand Channel Rooms and IM channel bindings for LingerX multi-provider
-- personal IM channels (Telegram in Wave 1A; Wave 1B and Wave 2 providers
-- pre-permitted at the schema layer) and add owner pairing-code challenge
-- columns for single-owner write-once claiming.
ALTER TABLE rooms
  DROP CONSTRAINT IF EXISTS rooms_channel_kind_check,
  ADD CONSTRAINT rooms_channel_kind_check
    CHECK (channel_kind IS NULL OR channel_kind = ANY (ARRAY[
      'imessage'::text,
      'wechat'::text,
      'telegram'::text,
      'discord'::text,
      'feishu'::text,
      'slack'::text,
      'dingtalk'::text,
      'matrix'::text,
      'mattermost'::text
    ]));

ALTER TABLE im_channel_bindings
  DROP CONSTRAINT IF EXISTS im_channel_bindings_provider_check,
  ADD CONSTRAINT im_channel_bindings_provider_check
    CHECK (provider IN (
      'wechat',
      'telegram',
      'discord',
      'feishu',
      'slack',
      'dingtalk',
      'matrix',
      'mattermost'
    )),
  ADD COLUMN pairing_code_hash text,
  ADD COLUMN pairing_expires_at timestamp with time zone,
  ADD COLUMN pairing_failed_attempts integer NOT NULL DEFAULT 0
    CHECK (pairing_failed_attempts >= 0),
  ADD COLUMN pairing_locked_at timestamp with time zone,
  ADD COLUMN outbound_room_epoch bigint NOT NULL DEFAULT 0
    CHECK (outbound_room_epoch >= 0);

-- Enforce exclusive ownership of one verified bot_id per provider across active
-- bindings so different tenants or accounts cannot launch concurrent getUpdates
-- pollers against the same bot token.
CREATE UNIQUE INDEX idx_im_channel_bindings_active_provider_bot
  ON im_channel_bindings (provider, (btrim(config_json->>'bot_id')))
  WHERE enabled = true AND btrim(COALESCE(config_json->>'bot_id', '')) <> '';

-- Persist pending Node Services runner revocations in the same transaction
-- that deletes or rotates an IM channel binding so retries across TeamHub
-- restarts, other replicas, or concurrent Disconnect calls never lose
-- revocation confirmation.
CREATE TABLE im_channel_pending_revokes (
  binding_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  human_actor_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN (
    'wechat',
    'telegram',
    'discord',
    'feishu',
    'slack',
    'dingtalk',
    'matrix',
    'mattermost'
  )),
  reason text NOT NULL DEFAULT 'disconnected',
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX idx_im_channel_pending_revokes_actor_provider
  ON im_channel_pending_revokes (tenant_id, human_actor_id, provider, created_at ASC);

-- +goose Down
DROP TABLE IF EXISTS im_channel_pending_revokes;
DROP INDEX IF EXISTS idx_im_channel_bindings_active_provider_bot;

-- Add narrowed CHECK constraints NOT VALID on downgrade so any pre-existing
-- multi-provider bindings or Channel Rooms do not block rollback while new
-- non-WeChat/iMessage writes remain disallowed.
ALTER TABLE im_channel_bindings
  DROP COLUMN IF EXISTS outbound_room_epoch,
  DROP COLUMN IF EXISTS pairing_locked_at,
  DROP COLUMN IF EXISTS pairing_failed_attempts,
  DROP COLUMN IF EXISTS pairing_expires_at,
  DROP COLUMN IF EXISTS pairing_code_hash,
  DROP CONSTRAINT IF EXISTS im_channel_bindings_provider_check,
  ADD CONSTRAINT im_channel_bindings_provider_check
    CHECK (provider IN ('wechat')) NOT VALID;

ALTER TABLE rooms
  DROP CONSTRAINT IF EXISTS rooms_channel_kind_check,
  ADD CONSTRAINT rooms_channel_kind_check
    CHECK (channel_kind IS NULL OR channel_kind = ANY (ARRAY['imessage'::text, 'wechat'::text])) NOT VALID;
