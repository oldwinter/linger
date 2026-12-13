package config

import (
	"crypto/ed25519"
	"encoding/base64"
	"testing"
)

func TestLoadCompanionConfigDefaultsAndValidation(t *testing.T) {
	clearTeamHubEnvironment(t)
	t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.Companion.Endpoint != "" {
		t.Fatalf("Companion.Endpoint = %q, want empty default", cfg.Companion.Endpoint)
	}
	if cfg.Companion.AirGapped {
		t.Fatal("Companion.AirGapped = true, want false default")
	}
	if cfg.Companion.EntitlementPublicKey != "" {
		t.Fatalf("Companion.EntitlementPublicKey = %q, want empty default", cfg.Companion.EntitlementPublicKey)
	}

	pub, _, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.RawURLEncoding.EncodeToString(pub)

	t.Setenv("TEAMHUB_COMPANION_ENDPOINT", "https://companion.selfhosted.example/")
	t.Setenv("TEAMHUB_COMPANION_AIR_GAPPED", "true")
	t.Setenv("TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY", "self-v1:"+pubB64)

	cfg, err = Load()
	if err != nil {
		t.Fatalf("Load() with valid companion env error = %v", err)
	}
	if cfg.Companion.Endpoint != "https://companion.selfhosted.example" {
		t.Fatalf("Companion.Endpoint = %q, want trimmed URL", cfg.Companion.Endpoint)
	}
	if !cfg.Companion.AirGapped {
		t.Fatal("Companion.AirGapped = false, want true")
	}
	if cfg.Companion.EntitlementPublicKey != "self-v1:"+pubB64 {
		t.Fatalf("Companion.EntitlementPublicKey = %q", cfg.Companion.EntitlementPublicKey)
	}
}

func TestLoadCompanionConfigRejectsInvalidValues(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
	}{
		{"invalid endpoint scheme", map[string]string{"TEAMHUB_COMPANION_ENDPOINT": "ftp://companion.example"}},
		{"endpoint with creds", map[string]string{"TEAMHUB_COMPANION_ENDPOINT": "https://user:pass@companion.example"}},
		{"endpoint with query", map[string]string{"TEAMHUB_COMPANION_ENDPOINT": "https://companion.example?a=1"}},
		{"invalid airgap bool", map[string]string{"TEAMHUB_COMPANION_AIR_GAPPED": "maybe"}},
		{"invalid public key", map[string]string{"TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY": "not-base64!!!"}},
		{"short public key", map[string]string{"TEAMHUB_COMPANION_ENTITLEMENT_PUBLIC_KEY": base64.RawURLEncoding.EncodeToString([]byte("short"))}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clearTeamHubEnvironment(t)
			t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
			for k, v := range tc.env {
				t.Setenv(k, v)
			}
			if _, err := Load(); err == nil {
				t.Fatalf("Load() succeeded for %s, want error", tc.name)
			}
		})
	}
}
