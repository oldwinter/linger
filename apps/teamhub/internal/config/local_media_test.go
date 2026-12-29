package config

import "testing"

func clearLocalMediaEnvironment(t *testing.T) {
	t.Helper()
	clearTeamHubEnvironment(t)
	for _, name := range []string{
		"TEAMHUB_LOCAL_MEDIA_GATEWAY_URL",
		"TEAMHUB_LOCAL_MEDIA_GATEWAY_TOKEN",
		"TEAMHUB_LOCAL_MEDIA_GATEWAY_COMPUTER_ID",
		"TEAMHUB_LOCAL_MEDIA_GATEWAY_FILE",
	} {
		t.Setenv(name, "")
	}
}

func TestLoadLocalMediaGatewayConfig(t *testing.T) {
	t.Run("defaults to empty local media settings", func(t *testing.T) {
		clearLocalMediaEnvironment(t)
		t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load() unexpected error: %v", err)
		}
		if cfg.LocalMedia != (LocalMediaConfig{}) {
			t.Fatalf("LocalMedia = %+v, want zero value", cfg.LocalMedia)
		}
	})

	t.Run("parses gateway env vars and trims GatewayComputerID", func(t *testing.T) {
		clearLocalMediaEnvironment(t)
		t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
		t.Setenv("TEAMHUB_LOCAL_MEDIA_GATEWAY_URL", "http://127.0.0.1:18080")
		t.Setenv("TEAMHUB_LOCAL_MEDIA_GATEWAY_TOKEN", "local-media-secret")
		t.Setenv("TEAMHUB_LOCAL_MEDIA_GATEWAY_COMPUTER_ID", "  comp_owner_1 \t ")
		t.Setenv("TEAMHUB_LOCAL_MEDIA_GATEWAY_FILE", "/tmp/gateway.json")

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load() unexpected error: %v", err)
		}
		if cfg.LocalMedia.GatewayURL != "http://127.0.0.1:18080" ||
			cfg.LocalMedia.GatewayToken != "local-media-secret" ||
			cfg.LocalMedia.GatewayComputerID != "comp_owner_1" ||
			cfg.LocalMedia.GatewayDescriptorFile != "/tmp/gateway.json" {
			t.Fatalf("unexpected LocalMedia config: %+v", cfg.LocalMedia)
		}
	})

	t.Run("whitespace-only GatewayComputerID normalizes to empty", func(t *testing.T) {
		clearLocalMediaEnvironment(t)
		t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
		t.Setenv("TEAMHUB_LOCAL_MEDIA_GATEWAY_URL", "http://127.0.0.1:18080")
		t.Setenv("TEAMHUB_LOCAL_MEDIA_GATEWAY_TOKEN", "local-media-secret")
		t.Setenv("TEAMHUB_LOCAL_MEDIA_GATEWAY_COMPUTER_ID", "   \t\n ")

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load() unexpected error: %v", err)
		}
		if cfg.LocalMedia.GatewayComputerID != "" {
			t.Fatalf("GatewayComputerID = %q, want empty", cfg.LocalMedia.GatewayComputerID)
		}
	})

	t.Run("caller edit overrides GatewayComputerID and is trimmed", func(t *testing.T) {
		clearLocalMediaEnvironment(t)
		t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
		t.Setenv("TEAMHUB_LOCAL_MEDIA_GATEWAY_COMPUTER_ID", "comp_from_env")

		cfg, err := Load(func(c *Config) {
			c.LocalMedia.GatewayComputerID = "  comp_from_edit  "
		})
		if err != nil {
			t.Fatalf("Load() unexpected error: %v", err)
		}
		if cfg.LocalMedia.GatewayComputerID != "comp_from_edit" {
			t.Fatalf("GatewayComputerID = %q, want comp_from_edit", cfg.LocalMedia.GatewayComputerID)
		}
	})
}
