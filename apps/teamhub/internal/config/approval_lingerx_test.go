package config

import (
	"testing"
	"time"
)

func TestBackgroundApprovalTTLConfig(t *testing.T) {
	clearTeamHubEnvironment(t)
	cfg, err := Load(func(c *Config) {
		c.DatabaseURL = "postgres://test.example/teamhub"
	})
	if err != nil {
		t.Fatalf("Load default: %v", err)
	}
	if cfg.BackgroundApprovalTTL != DefaultBackgroundApprovalTTL {
		t.Fatalf("default BackgroundApprovalTTL = %s, want %s", cfg.BackgroundApprovalTTL, DefaultBackgroundApprovalTTL)
	}

	for _, tc := range []struct {
		raw  string
		want time.Duration
	}{
		{raw: "1m", want: time.Minute},
		{raw: "15m", want: 15 * time.Minute},
		{raw: "45m", want: 45 * time.Minute},
		{raw: "24h", want: 24 * time.Hour},
	} {
		t.Setenv("TEAMHUB_BACKGROUND_APPROVAL_TTL", tc.raw)
		loaded, err := Load(func(c *Config) {
			c.DatabaseURL = "postgres://test.example/teamhub"
		})
		if err != nil || loaded.BackgroundApprovalTTL != tc.want {
			t.Fatalf("TEAMHUB_BACKGROUND_APPROVAL_TTL=%q got %s err=%v, want %s", tc.raw, loaded.BackgroundApprovalTTL, err, tc.want)
		}
	}

	for _, bad := range []string{"0s", "30s", "-5m", "25h", "not-a-duration"} {
		t.Setenv("TEAMHUB_BACKGROUND_APPROVAL_TTL", bad)
		if _, err := Load(func(c *Config) {
			c.DatabaseURL = "postgres://test.example/teamhub"
		}); err == nil {
			t.Fatalf("TEAMHUB_BACKGROUND_APPROVAL_TTL=%q must fail validation", bad)
		}
	}
}
