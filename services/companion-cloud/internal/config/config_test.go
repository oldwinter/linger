package config

import "testing"

func TestConfigValidate(t *testing.T) {
	t.Parallel()
	cfg := DefaultConfig()
	if err := cfg.Validate(); err != nil {
		t.Fatalf("default self-hosted config should validate: %v", err)
	}
	if cfg.DatabaseURL == "" {
		t.Fatal("expected default SQLite database URL")
	}

	cloudCfg := DefaultConfig()
	cloudCfg.Mode = ModeCloud
	if err := cloudCfg.Validate(); err == nil {
		t.Fatal("cloud mode without database URL should fail validation")
	}
	cloudCfg.DatabaseURL = "postgres://user:pass@localhost:5432/companion"
	if err := cloudCfg.Validate(); err != nil {
		t.Fatalf("cloud mode with postgres URL should validate: %v", err)
	}
}
