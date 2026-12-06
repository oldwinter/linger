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

	t.Run("allows loopback http for local development", func(t *testing.T) {
		for _, raw := range []string{
			"http://127.0.0.1:8090",
			"http://localhost:8090/",
			"http://[::1]:8090",
		} {
			t.Run(raw, func(t *testing.T) {
				clearTeamHubEnvironment(t)
				t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
				t.Setenv("TEAMHUB_CONNECTOR_RELAY_URL", raw)
				cfg, err := Load()
				if err != nil {
					t.Fatalf("Load(%q) error = %v", raw, err)
				}
				if cfg.ExternalChannels.RelayURL != strings.TrimRight(raw, "/") {
					t.Fatalf("RelayURL = %q, want %q", cfg.ExternalChannels.RelayURL, strings.TrimRight(raw, "/"))
				}
			})
		}
	})

	t.Run("parses and normalizes spki pins with https", func(t *testing.T) {
		clearTeamHubEnvironment(t)
		t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
		t.Setenv("TEAMHUB_CONNECTOR_RELAY_URL", "https://relay.example.com")
		pin1 := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x11}, 32))
		pin2Std := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x22}, 32))
		pin2Want := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x22}, 32))
		t.Setenv("TEAMHUB_CONNECTOR_RELAY_SPKI_PINS", pin1+",sha256/"+pin2Std)

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load() error = %v", err)
		}
		if len(cfg.ExternalChannels.RelaySPKIPins) != 2 ||
			cfg.ExternalChannels.RelaySPKIPins[0] != pin1 ||
			cfg.ExternalChannels.RelaySPKIPins[1] != pin2Want {
			t.Fatalf("RelaySPKIPins = %v, want [%s %s]", cfg.ExternalChannels.RelaySPKIPins, pin1, pin2Want)
		}
	})

	t.Run("rejects invalid url secret host id and non-loopback http", func(t *testing.T) {
		validPin := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x33}, 32))
		cases := []struct {
			name    string
			env     map[string]string
			wantErr string
		}{
			{"bad url scheme", map[string]string{"TEAMHUB_CONNECTOR_RELAY_URL": "ws://relay.example.com"}, "TEAMHUB_CONNECTOR_RELAY_URL"},
			{"non-loopback http domain", map[string]string{"TEAMHUB_CONNECTOR_RELAY_URL": "http://relay.example.com"}, "https"},
			{"non-loopback http private ip", map[string]string{"TEAMHUB_CONNECTOR_RELAY_URL": "http://10.0.0.5:8090"}, "https"},
			{"non-loopback http public ip", map[string]string{"TEAMHUB_CONNECTOR_RELAY_URL": "http://120.26.232.218:7787"}, "https"},
			{"non-loopback http fake localhost subdomain", map[string]string{"TEAMHUB_CONNECTOR_RELAY_URL": "http://localhost.evil.com:8090"}, "https"},
			{"non-loopback http unspecified", map[string]string{"TEAMHUB_CONNECTOR_RELAY_URL": "http://0.0.0.0:8090"}, "https"},
			{"loopback http with spki pin", map[string]string{"TEAMHUB_CONNECTOR_RELAY_URL": "http://127.0.0.1:8090", "TEAMHUB_CONNECTOR_RELAY_SPKI_PINS": validPin}, "https"},
			{"bad spki pin", map[string]string{"TEAMHUB_CONNECTOR_RELAY_URL": "https://relay.example.com", "TEAMHUB_CONNECTOR_RELAY_SPKI_PINS": "not-a-valid-pin"}, "TEAMHUB_CONNECTOR_RELAY_SPKI_PINS"},
			{"bad secret length", map[string]string{"TEAMHUB_CONNECTOR_RELAY_SECRET": base64.StdEncoding.EncodeToString([]byte("short"))}, "TEAMHUB_CONNECTOR_RELAY_SECRET"},
			{"bad host id", map[string]string{"TEAMHUB_CONNECTOR_RELAY_HOST_ID": "bad/host"}, "TEAMHUB_CONNECTOR_RELAY_HOST_ID"},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				clearTeamHubEnvironment(t)
				t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
				for k, v := range tc.env {
					t.Setenv(k, v)
				}
				_, err := Load()
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("Load() error = %v, want substring %q", err, tc.wantErr)
				}
			})
		}
	})
}
