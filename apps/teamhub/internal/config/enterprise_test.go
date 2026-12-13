package config

import (
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
)

func TestEnterpriseConfigDefaultsZeroImpactPersonalMode(t *testing.T) {
	clearTeamHubEnvironment(t)
	t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load() error = %v", err)
	}
	if cfg.Enterprise.Mode {
		t.Fatal("TEAMHUB_ENTERPRISE_MODE must default to false")
	}
	if cfg.Enterprise.CommunitySeatCap != 5 {
		t.Fatalf("CommunitySeatCap = %d, want 5", cfg.Enterprise.CommunitySeatCap)
	}
	if cfg.Enterprise.LicenseGracePeriodDays != 14 {
		t.Fatalf("LicenseGracePeriodDays = %d, want 14", cfg.Enterprise.LicenseGracePeriodDays)
	}
	if cfg.Enterprise.ClockRollbackThreshold != 24*time.Hour {
		t.Fatalf("ClockRollbackThreshold = %s, want 24h", cfg.Enterprise.ClockRollbackThreshold)
	}
	if cfg.Enterprise.AuditRetentionDays != 365 {
		t.Fatalf("AuditRetentionDays = %d, want 365", cfg.Enterprise.AuditRetentionDays)
	}
	if cfg.Enterprise.StrictAirgap {
		t.Fatal("StrictAirgap must default to false")
	}
}

func TestEnterpriseConfigEnvironmentOverridesAndValidation(t *testing.T) {
	pub, _, err := license.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := license.EncodePublicKey(pub)

	t.Run("valid enterprise environment", func(t *testing.T) {
		clearTeamHubEnvironment(t)
		t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
		t.Setenv("TEAMHUB_ENTERPRISE_MODE", "true")
		t.Setenv("TEAMHUB_ENTERPRISE_ORG_SLUG", "acme-eng")
		t.Setenv("TEAMHUB_ENTERPRISE_ORG_NAME", "Acme Engineering")
		t.Setenv("TEAMHUB_ENTERPRISE_COMMUNITY_SEAT_CAP", "10")
		t.Setenv("TEAMHUB_ENTERPRISE_LICENSE_FILE", "/etc/lingerx/license.lingerx-license")
		t.Setenv("TEAMHUB_ENTERPRISE_LICENSE_PUBLIC_KEY", "test-k1="+pubB64)
		t.Setenv("TEAMHUB_ENTERPRISE_LICENSE_GRACE_DAYS", "21")
		t.Setenv("TEAMHUB_ENTERPRISE_CLOCK_ROLLBACK_THRESHOLD", "12h")
		t.Setenv("TEAMHUB_ENTERPRISE_DEPLOYMENT_FINGERPRINT", "cluster-airgap-01")
		t.Setenv("TEAMHUB_ENTERPRISE_AUDIT_RETENTION_DAYS", "730")
		t.Setenv("TEAMHUB_ENTERPRISE_STRICT_AIRGAP", "true")

		cfg, err := Load()
		if err != nil {
			t.Fatalf("Load() error = %v", err)
		}
		e := cfg.Enterprise
		if !e.Mode || e.OrgSlug != "acme-eng" || e.OrgName != "Acme Engineering" ||
			e.CommunitySeatCap != 10 || e.LicenseFile != "/etc/lingerx/license.lingerx-license" ||
			e.LicensePublicKey != "test-k1="+pubB64 || e.LicenseGracePeriodDays != 21 ||
			e.ClockRollbackThreshold != 12*time.Hour || e.DeploymentFingerprint != "cluster-airgap-01" ||
			e.AuditRetentionDays != 730 || !e.StrictAirgap {
			t.Fatalf("unexpected EnterpriseConfig: %+v", e)
		}
	})

	invalidCases := []struct {
		name string
		env  string
		val  string
		want string
	}{
		{"invalid mode", "TEAMHUB_ENTERPRISE_MODE", "maybe", "TEAMHUB_ENTERPRISE_MODE"},
		{"invalid org slug", "TEAMHUB_ENTERPRISE_ORG_SLUG", "UPPER_BAD!", "TEAMHUB_ENTERPRISE_ORG_SLUG"},
		{"seat cap zero", "TEAMHUB_ENTERPRISE_COMMUNITY_SEAT_CAP", "0", "TEAMHUB_ENTERPRISE_COMMUNITY_SEAT_CAP"},
		{"seat cap non int", "TEAMHUB_ENTERPRISE_COMMUNITY_SEAT_CAP", "five", "TEAMHUB_ENTERPRISE_COMMUNITY_SEAT_CAP"},
		{"invalid public key", "TEAMHUB_ENTERPRISE_LICENSE_PUBLIC_KEY", "not-a-key", "TEAMHUB_ENTERPRISE_LICENSE_PUBLIC_KEY"},
		{"invalid grace days", "TEAMHUB_ENTERPRISE_LICENSE_GRACE_DAYS", "999", "TEAMHUB_ENTERPRISE_LICENSE_GRACE_DAYS"},
		{"invalid rollback threshold", "TEAMHUB_ENTERPRISE_CLOCK_ROLLBACK_THRESHOLD", "10s", "TEAMHUB_ENTERPRISE_CLOCK_ROLLBACK_THRESHOLD"},
		{"invalid audit retention", "TEAMHUB_ENTERPRISE_AUDIT_RETENTION_DAYS", "7", "TEAMHUB_ENTERPRISE_AUDIT_RETENTION_DAYS"},
		{"invalid strict airgap", "TEAMHUB_ENTERPRISE_STRICT_AIRGAP", "nah", "TEAMHUB_ENTERPRISE_STRICT_AIRGAP"},
	}

	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			clearTeamHubEnvironment(t)
			t.Setenv("TEAMHUB_DATABASE_URL", "postgres://environment.example/teamhub")
			t.Setenv(tc.env, tc.val)
			_, err := Load()
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("Load() with %s=%q error = %v, want substring %q", tc.env, tc.val, err, tc.want)
			}
		})
	}
}
