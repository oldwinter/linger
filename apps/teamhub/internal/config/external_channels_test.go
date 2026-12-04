package config

import (
	"bytes"
	"encoding/base64"
	"strings"
	"testing"
)

func TestLoadExternalChannelsTunnelConfig(t *testing.T) {
	t.Run("unset by default is disabled with no error", func(t *testing.T) {
		clearTeamHubEnvironment(t)
		t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load() error = %v", err)
		}
		if cfg.ExternalChannels.TunnelEnabled() {
			t.Fatalf("expected connector tunnel disabled when env unset, got %+v", cfg.ExternalChannels)
		}
	})

	t.Run("url without secret stays disabled", func(t *testing.T) {
		clearTeamHubEnvironment(t)
		t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
		t.Setenv("TEAMHUB_CONNECTOR_RELAY_URL", "https://relay.example.com/")

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load() error = %v", err)
		}
		if cfg.ExternalChannels.RelayURL != "https://relay.example.com" {
			t.Fatalf("RelayURL = %q, want trimmed URL", cfg.ExternalChannels.RelayURL)
		}
		if cfg.ExternalChannels.TunnelEnabled() {
			t.Fatal("expected connector tunnel disabled when secret is unset")
		}
	})

	t.Run("valid url secret and host id enables tunnel", func(t *testing.T) {
		clearTeamHubEnvironment(t)
		t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
		secret := bytes.Repeat([]byte{0x42}, 32)
		t.Setenv("TEAMHUB_CONNECTOR_RELAY_URL", "https://relay.example.com/")
		t.Setenv("TEAMHUB_CONNECTOR_RELAY_SECRET", base64.StdEncoding.EncodeToString(secret))
		t.Setenv("TEAMHUB_CONNECTOR_RELAY_HOST_ID", "host_studio_01")

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load() error = %v", err)
		}
		if !cfg.ExternalChannels.TunnelEnabled() {
			t.Fatal("expected TunnelEnabled() = true")
		}
		if cfg.ExternalChannels.RelayURL != "https://relay.example.com" ||
			!bytes.Equal(cfg.ExternalChannels.RelaySecret, secret) ||
			cfg.ExternalChannels.RelayHostID != "host_studio_01" {
			t.Fatalf("unexpected ExternalChannels config: %+v", cfg.ExternalChannels)
		}
	})

	t.Run("rejects invalid url secret and host id", func(t *testing.T) {
		cases := []struct {
			name    string
			envKey  string
			envVal  string
			wantErr string
		}{
			{"bad url scheme", "TEAMHUB_CONNECTOR_RELAY_URL", "ws://relay.example.com", "TEAMHUB_CONNECTOR_RELAY_URL"},
			{"bad secret length", "TEAMHUB_CONNECTOR_RELAY_SECRET", base64.StdEncoding.EncodeToString([]byte("short")), "TEAMHUB_CONNECTOR_RELAY_SECRET"},
			{"bad host id", "TEAMHUB_CONNECTOR_RELAY_HOST_ID", "bad/host", "TEAMHUB_CONNECTOR_RELAY_HOST_ID"},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				clearTeamHubEnvironment(t)
				t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
				t.Setenv(tc.envKey, tc.envVal)
				_, err := Load()
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("Load() error = %v, want substring %q", err, tc.wantErr)
				}
			})
		}
	})
}
