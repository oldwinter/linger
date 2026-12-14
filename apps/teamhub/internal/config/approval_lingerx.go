package config

import (
	"errors"
	"os"
	"strings"
	"time"
)

const (
	// DefaultBackgroundApprovalTTL is how long an approval card triggered by a
	// background or automation run waits before auto-expiring (30 minutes).
	DefaultBackgroundApprovalTTL = 30 * time.Minute
	// MinBackgroundApprovalTTL is the shortest permitted background approval TTL.
	MinBackgroundApprovalTTL = 1 * time.Minute
	// MaxBackgroundApprovalTTL is the longest permitted background approval TTL.
	MaxBackgroundApprovalTTL = 24 * time.Hour
)

// applyBackgroundApprovalTTL reads TEAMHUB_BACKGROUND_APPROVAL_TTL; unset keeps
// DefaultBackgroundApprovalTTL (30m).
func applyBackgroundApprovalTTL(cfg *Config) error {
	value := strings.TrimSpace(os.Getenv("TEAMHUB_BACKGROUND_APPROVAL_TTL"))
	if value == "" {
		return nil
	}
	ttl, err := time.ParseDuration(value)
	if err != nil || ttl < MinBackgroundApprovalTTL || ttl > MaxBackgroundApprovalTTL {
		return errors.New("TEAMHUB_BACKGROUND_APPROVAL_TTL must be a duration between 1m and 24h")
	}
	cfg.BackgroundApprovalTTL = ttl
	return nil
}

func validateBackgroundApprovalTTL(cfg *Config) error {
	if cfg.BackgroundApprovalTTL == 0 {
		cfg.BackgroundApprovalTTL = DefaultBackgroundApprovalTTL
		return nil
	}
	if cfg.BackgroundApprovalTTL < MinBackgroundApprovalTTL || cfg.BackgroundApprovalTTL > MaxBackgroundApprovalTTL {
		return errors.New("TEAMHUB_BACKGROUND_APPROVAL_TTL must be a duration between 1m and 24h")
	}
	return nil
}
