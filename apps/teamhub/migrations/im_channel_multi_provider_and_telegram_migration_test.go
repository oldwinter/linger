package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestIMChannelMultiProviderAndTelegramMigration(t *testing.T) {
	raw, err := os.ReadFile("01014_im_channel_multi_provider_and_telegram.sql")
	if err != nil {
		t.Fatalf("read 01014_im_channel_multi_provider_and_telegram.sql: %v", err)
	}
	sql := string(raw)
	upPart, downPart, ok := strings.Cut(sql, "-- +goose Down")
	if !ok {
		t.Fatal("migration missing -- +goose Down section")
	}
	for _, needle := range []string{
		"DROP CONSTRAINT IF EXISTS rooms_channel_kind_check",
		"'telegram'::text",
		"'discord'::text",
		"'feishu'::text",
		"'slack'::text",
		"'dingtalk'::text",
		"'matrix'::text",
		"'mattermost'::text",
		"DROP CONSTRAINT IF EXISTS im_channel_bindings_provider_check",
		"ADD COLUMN pairing_code_hash text",
		"ADD COLUMN pairing_expires_at timestamp with time zone",
		"ADD COLUMN pairing_failed_attempts integer NOT NULL DEFAULT 0",
		"ADD COLUMN pairing_locked_at timestamp with time zone",
		"ADD COLUMN outbound_room_epoch bigint NOT NULL DEFAULT 0",
		"CREATE UNIQUE INDEX idx_im_channel_bindings_active_provider_bot",
		"WHERE enabled = true AND btrim(COALESCE(config_json->>'bot_id', '')) <> ''",
		"CREATE TABLE im_channel_pending_revokes",
		"CREATE INDEX idx_im_channel_pending_revokes_actor_provider",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}
	for _, needle := range []string{
		"DROP TABLE IF EXISTS im_channel_pending_revokes",
		"DROP INDEX IF EXISTS idx_im_channel_bindings_active_provider_bot",
		"DROP COLUMN IF EXISTS outbound_room_epoch",
		"DROP COLUMN IF EXISTS pairing_locked_at",
		"DROP COLUMN IF EXISTS pairing_failed_attempts",
		"DROP COLUMN IF EXISTS pairing_expires_at",
		"DROP COLUMN IF EXISTS pairing_code_hash",
		"DROP CONSTRAINT IF EXISTS im_channel_bindings_provider_check",
		"CHECK (provider IN ('wechat')) NOT VALID",
		"DROP CONSTRAINT IF EXISTS rooms_channel_kind_check",
		"CHECK (channel_kind IS NULL OR channel_kind = ANY (ARRAY['imessage'::text, 'wechat'::text])) NOT VALID",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("Down migration missing %q", needle)
		}
	}
}
