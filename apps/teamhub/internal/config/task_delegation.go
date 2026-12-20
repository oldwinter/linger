package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

const (
	// DefaultMaxRunningTasks is the default per-Agent cap on concurrent
	// delegated Tasks when TEAMHUB_MAX_RUNNING_TASKS is unset.
	DefaultMaxRunningTasks = 30
	// MinMaxRunningTasks is the smallest permitted per-Agent delegated Task cap.
	MinMaxRunningTasks = 1
	// MaxAllowedRunningTasks is the largest permitted per-Agent delegated Task cap.
	MaxAllowedRunningTasks = 100
)

// applyMaxRunningTasks reads TEAMHUB_MAX_RUNNING_TASKS; unset or blank keeps
// DefaultMaxRunningTasks (30).
func applyMaxRunningTasks(cfg *Config) error {
	value := strings.TrimSpace(os.Getenv("TEAMHUB_MAX_RUNNING_TASKS"))
	if value == "" {
		return nil
	}
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed < MinMaxRunningTasks || parsed > MaxAllowedRunningTasks {
		return fmt.Errorf("TEAMHUB_MAX_RUNNING_TASKS must be an integer between %d and %d", MinMaxRunningTasks, MaxAllowedRunningTasks)
	}
	cfg.MaxRunningTasks = parsed
	return nil
}

func validateMaxRunningTasks(cfg *Config) error {
	if cfg.MaxRunningTasks < MinMaxRunningTasks || cfg.MaxRunningTasks > MaxAllowedRunningTasks {
		return fmt.Errorf("TEAMHUB_MAX_RUNNING_TASKS must be an integer between %d and %d", MinMaxRunningTasks, MaxAllowedRunningTasks)
	}
	return nil
}
