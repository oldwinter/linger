package config

import (
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
)

const (
	// DefaultEnterpriseCommunitySeatCap is the default seat limit in enterprise
	// mode before a commercial offline license is installed.
	DefaultEnterpriseCommunitySeatCap = license.DefaultCommunitySeatCap
	// MaxEnterpriseCommunitySeatCap bounds TEAMHUB_ENTERPRISE_COMMUNITY_SEAT_CAP.
	MaxEnterpriseCommunitySeatCap = 10000
	// DefaultEnterpriseAuditRetentionDays is the default audit retention window.
	DefaultEnterpriseAuditRetentionDays = 365
	// MinEnterpriseAuditRetentionDays is the minimum allowed audit retention window.
	MinEnterpriseAuditRetentionDays = 30
	// MaxEnterpriseAuditRetentionDays is the maximum allowed audit retention window.
	MaxEnterpriseAuditRetentionDays = 3650
	// MinEnterpriseClockRollbackThreshold is the minimum allowed rollback threshold.
	MinEnterpriseClockRollbackThreshold = time.Minute
	// MaxEnterpriseClockRollbackThreshold is the maximum allowed rollback threshold.
	MaxEnterpriseClockRollbackThreshold = 30 * 24 * time.Hour
)

var enterpriseOrgSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,62}$`)

// EnterpriseConfig configures the on-premises Team Edition (Enterprise) features.
// Mode defaults to false so personal single-user installations stay unaffected.
type EnterpriseConfig struct {
	// Mode is TEAMHUB_ENTERPRISE_MODE; defaults to false.
	Mode bool
	// OrgSlug is TEAMHUB_ENTERPRISE_ORG_SLUG; optional default organization slug.
	OrgSlug string
	// OrgName is TEAMHUB_ENTERPRISE_ORG_NAME; optional default organization display name.
	OrgName string
	// CommunitySeatCap is TEAMHUB_ENTERPRISE_COMMUNITY_SEAT_CAP; defaults to 5.
	CommunitySeatCap int
	// LicenseFile is TEAMHUB_ENTERPRISE_LICENSE_FILE; optional path to a local
	// offline .lingerx-license JSON envelope.
	LicenseFile string
	// LicensePublicKey is TEAMHUB_ENTERPRISE_LICENSE_PUBLIC_KEY; optional Ed25519
	// public key override (single base64/hex key or comma-separated key_id=key
	// entries) for integration tests and self-signed on-premises deployments.
	LicensePublicKey string
	// LicenseGracePeriodDays is TEAMHUB_ENTERPRISE_LICENSE_GRACE_DAYS; defaults to 14.
	LicenseGracePeriodDays int
	// ClockRollbackThreshold is TEAMHUB_ENTERPRISE_CLOCK_ROLLBACK_THRESHOLD;
	// backward clock jumps exceeding this trigger an audit warning (default 24h).
	ClockRollbackThreshold time.Duration
	// DeploymentFingerprint is TEAMHUB_ENTERPRISE_DEPLOYMENT_FINGERPRINT;
	// optional deployment binding identifier matched against offline licenses.
	DeploymentFingerprint string
	// AuditRetentionDays is TEAMHUB_ENTERPRISE_AUDIT_RETENTION_DAYS; defaults to 365.
	AuditRetentionDays int
	// StrictAirgap is TEAMHUB_ENTERPRISE_STRICT_AIRGAP; defaults to false.
	StrictAirgap bool
}

func defaultEnterpriseConfig() EnterpriseConfig {
	return EnterpriseConfig{
		Mode:                   false,
		CommunitySeatCap:       DefaultEnterpriseCommunitySeatCap,
		LicenseGracePeriodDays: license.DefaultGracePeriodDays,
		ClockRollbackThreshold: license.DefaultClockRollbackThreshold,
		AuditRetentionDays:     DefaultEnterpriseAuditRetentionDays,
		StrictAirgap:           false,
	}
}

func applyEnterpriseEnvironment(cfg *Config) error {
	target := &cfg.Enterprise
	if value := strings.TrimSpace(os.Getenv("TEAMHUB_ENTERPRISE_MODE")); value != "" {
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return errors.New("TEAMHUB_ENTERPRISE_MODE must be true or false")
		}
		target.Mode = enabled
	}
	setNonemptyEnvironment(&target.OrgSlug, "TEAMHUB_ENTERPRISE_ORG_SLUG")
	setNonemptyEnvironment(&target.OrgName, "TEAMHUB_ENTERPRISE_ORG_NAME")
	if value := strings.TrimSpace(os.Getenv("TEAMHUB_ENTERPRISE_COMMUNITY_SEAT_CAP")); value != "" {
		capValue, err := strconv.Atoi(value)
		if err != nil {
			return errors.New("TEAMHUB_ENTERPRISE_COMMUNITY_SEAT_CAP must be an integer")
		}
		target.CommunitySeatCap = capValue
	}
	setNonemptyEnvironment(&target.LicenseFile, "TEAMHUB_ENTERPRISE_LICENSE_FILE")
	setNonemptyEnvironment(&target.LicensePublicKey, "TEAMHUB_ENTERPRISE_LICENSE_PUBLIC_KEY")
	if value := strings.TrimSpace(os.Getenv("TEAMHUB_ENTERPRISE_LICENSE_GRACE_DAYS")); value != "" {
		days, err := strconv.Atoi(value)
		if err != nil {
			return errors.New("TEAMHUB_ENTERPRISE_LICENSE_GRACE_DAYS must be an integer")
		}
		target.LicenseGracePeriodDays = days
	}
	if value := strings.TrimSpace(os.Getenv("TEAMHUB_ENTERPRISE_CLOCK_ROLLBACK_THRESHOLD")); value != "" {
		threshold, err := time.ParseDuration(value)
		if err != nil {
			return errors.New("TEAMHUB_ENTERPRISE_CLOCK_ROLLBACK_THRESHOLD must be a valid Go duration")
		}
		target.ClockRollbackThreshold = threshold
	}
	setNonemptyEnvironment(&target.DeploymentFingerprint, "TEAMHUB_ENTERPRISE_DEPLOYMENT_FINGERPRINT")
	if value := strings.TrimSpace(os.Getenv("TEAMHUB_ENTERPRISE_AUDIT_RETENTION_DAYS")); value != "" {
		days, err := strconv.Atoi(value)
		if err != nil {
			return errors.New("TEAMHUB_ENTERPRISE_AUDIT_RETENTION_DAYS must be an integer")
		}
		target.AuditRetentionDays = days
	}
	if value := strings.TrimSpace(os.Getenv("TEAMHUB_ENTERPRISE_STRICT_AIRGAP")); value != "" {
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return errors.New("TEAMHUB_ENTERPRISE_STRICT_AIRGAP must be true or false")
		}
		target.StrictAirgap = enabled
	}
	return nil
}

func validateEnterprise(cfg *EnterpriseConfig) error {
	cfg.OrgSlug = strings.TrimSpace(cfg.OrgSlug)
	cfg.OrgName = strings.TrimSpace(cfg.OrgName)
	cfg.LicenseFile = strings.TrimSpace(cfg.LicenseFile)
	cfg.LicensePublicKey = strings.TrimSpace(cfg.LicensePublicKey)
	cfg.DeploymentFingerprint = strings.TrimSpace(cfg.DeploymentFingerprint)

	if cfg.OrgSlug != "" && !enterpriseOrgSlugPattern.MatchString(cfg.OrgSlug) {
		return errors.New("TEAMHUB_ENTERPRISE_ORG_SLUG must match ^[a-z0-9][a-z0-9_-]{1,62}$")
	}
	if len([]rune(cfg.OrgName)) > 120 {
		return errors.New("TEAMHUB_ENTERPRISE_ORG_NAME must be at most 120 characters")
	}
	if cfg.CommunitySeatCap < 1 || cfg.CommunitySeatCap > MaxEnterpriseCommunitySeatCap {
		return fmt.Errorf("TEAMHUB_ENTERPRISE_COMMUNITY_SEAT_CAP must be between 1 and %d", MaxEnterpriseCommunitySeatCap)
	}
	if cfg.LicenseGracePeriodDays < 0 || cfg.LicenseGracePeriodDays > license.MaxGracePeriodDays {
		return fmt.Errorf("TEAMHUB_ENTERPRISE_LICENSE_GRACE_DAYS must be between 0 and %d", license.MaxGracePeriodDays)
	}
	if cfg.ClockRollbackThreshold < MinEnterpriseClockRollbackThreshold || cfg.ClockRollbackThreshold > MaxEnterpriseClockRollbackThreshold {
		return fmt.Errorf("TEAMHUB_ENTERPRISE_CLOCK_ROLLBACK_THRESHOLD must be between %s and %s", MinEnterpriseClockRollbackThreshold, MaxEnterpriseClockRollbackThreshold)
	}
	if len(cfg.DeploymentFingerprint) > 128 {
		return errors.New("TEAMHUB_ENTERPRISE_DEPLOYMENT_FINGERPRINT must be at most 128 characters")
	}
	if cfg.AuditRetentionDays < MinEnterpriseAuditRetentionDays || cfg.AuditRetentionDays > MaxEnterpriseAuditRetentionDays {
		return fmt.Errorf("TEAMHUB_ENTERPRISE_AUDIT_RETENTION_DAYS must be between %d and %d", MinEnterpriseAuditRetentionDays, MaxEnterpriseAuditRetentionDays)
	}
	if cfg.LicensePublicKey != "" {
		if _, err := license.NewKeyRing(cfg.LicensePublicKey); err != nil {
			return fmt.Errorf("TEAMHUB_ENTERPRISE_LICENSE_PUBLIC_KEY is invalid: %w", err)
		}
	}
	return nil
}
