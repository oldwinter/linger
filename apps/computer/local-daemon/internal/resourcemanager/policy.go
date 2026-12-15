package resourcemanager

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const policyFileName = "resource-manager-policy.json"

// ErrInvalidPolicy reports an out-of-range or malformed ResourcePolicy update.
var ErrInvalidPolicy = errors.New("invalid resource manager policy")

// DefaultPolicy returns the Phase 2 baseline governance configuration matching
// Phase 1 defaults.
func DefaultPolicy() ResourcePolicy {
	return ResourcePolicy{
		ChildResourceGuard:     "balanced",
		PressureStaggerEnabled: true,
		SwapWarningGB:          4,
		SwapCriticalGB:         8,
		RAMWarningAvailPct:     15,
		RAMCriticalAvailPct:    8,
		ResidentIdleTTLMinutes: 15,
		SharedResidentIdleCap:  6,
	}
}

// ValidatePolicy validates and normalizes an incoming ResourcePolicy.
func ValidatePolicy(in ResourcePolicy) (ResourcePolicy, error) {
	out := in
	switch strings.ToLower(strings.TrimSpace(out.ChildResourceGuard)) {
	case "", "balanced":
		out.ChildResourceGuard = "balanced"
	case "conservative":
		out.ChildResourceGuard = "conservative"
	case "off":
		out.ChildResourceGuard = "off"
	default:
		return ResourcePolicy{}, fmt.Errorf("%w: unsupported child_resource_guard %q", ErrInvalidPolicy, in.ChildResourceGuard)
	}

	if math.IsNaN(out.SwapWarningGB) || math.IsInf(out.SwapWarningGB, 0) || out.SwapWarningGB < 0.5 || out.SwapWarningGB > 64 {
		return ResourcePolicy{}, fmt.Errorf("%w: swap_warning_gb must be between 0.5 and 64", ErrInvalidPolicy)
	}
	if math.IsNaN(out.SwapCriticalGB) || math.IsInf(out.SwapCriticalGB, 0) || out.SwapCriticalGB <= out.SwapWarningGB || out.SwapCriticalGB > 128 {
		return ResourcePolicy{}, fmt.Errorf("%w: swap_critical_gb must exceed swap_warning_gb and be <= 128", ErrInvalidPolicy)
	}
	out.SwapWarningGB = math.Round(out.SwapWarningGB*10) / 10
	out.SwapCriticalGB = math.Round(out.SwapCriticalGB*10) / 10

	if out.RAMWarningAvailPct < 5 || out.RAMWarningAvailPct > 60 {
		return ResourcePolicy{}, fmt.Errorf("%w: ram_warning_avail_pct must be between 5 and 60", ErrInvalidPolicy)
	}
	if out.RAMCriticalAvailPct < 2 || out.RAMCriticalAvailPct >= out.RAMWarningAvailPct {
		return ResourcePolicy{}, fmt.Errorf("%w: ram_critical_avail_pct must be between 2 and ram_warning_avail_pct-1", ErrInvalidPolicy)
	}
	if out.ResidentIdleTTLMinutes < 1 || out.ResidentIdleTTLMinutes > 120 {
		return ResourcePolicy{}, fmt.Errorf("%w: resident_idle_ttl_minutes must be between 1 and 120", ErrInvalidPolicy)
	}
	if out.SharedResidentIdleCap < 0 || out.SharedResidentIdleCap > 16 {
		return ResourcePolicy{}, fmt.Errorf("%w: shared_resident_idle_cap must be between 0 and 16", ErrInvalidPolicy)
	}
	return out, nil
}

func (s *Service) policyPath() string {
	if strings.TrimSpace(s.deps.StateDirectory) == "" {
		return ""
	}
	return filepath.Join(s.deps.StateDirectory, policyFileName)
}

func (s *Service) loadPolicyFromDisk() ResourcePolicy {
	p := DefaultPolicy()
	path := s.policyPath()
	if path == "" {
		return p
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return p
	}
	var loaded ResourcePolicy
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return p
	}
	validated, err := ValidatePolicy(loaded)
	if err != nil {
		return p
	}
	validated.UpdatedAtMs = loaded.UpdatedAtMs
	return validated
}

func (s *Service) persistPolicyToDisk(policy ResourcePolicy) error {
	path := s.policyPath()
	if path == "" {
		return nil
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	encoded, err := json.MarshalIndent(policy, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".resource-policy-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func (s *Service) applyLivePolicy(policy ResourcePolicy) {
	if s.deps.ApplyChildGuardPolicy != nil {
		s.deps.ApplyChildGuardPolicy(policy.ChildResourceGuard)
	}
	if s.deps.ApplyResidentTTL != nil {
		s.deps.ApplyResidentTTL(time.Duration(policy.ResidentIdleTTLMinutes) * time.Minute)
	}
	if s.deps.ApplyResidentCap != nil {
		s.deps.ApplyResidentCap(policy.SharedResidentIdleCap)
	}
	if s.deps.ApplyPressurePolicy != nil {
		const gib = float64(1 << 30)
		s.deps.ApplyPressurePolicy(
			policy.PressureStaggerEnabled,
			int64(policy.SwapWarningGB*gib),
			int64(policy.SwapCriticalGB*gib),
			float64(policy.RAMWarningAvailPct),
			float64(policy.RAMCriticalAvailPct),
		)
	}
}

// GetPolicy returns the current active ResourcePolicy.
func (s *Service) GetPolicy() ResourcePolicy {
	s.policyMu.RLock()
	defer s.policyMu.RUnlock()
	return s.policy
}

// SetPolicy validates, persists, and immediately applies a new ResourcePolicy.
func (s *Service) SetPolicy(in ResourcePolicy) (ResourcePolicy, error) {
	validated, err := ValidatePolicy(in)
	if err != nil {
		return ResourcePolicy{}, err
	}
	validated.UpdatedAtMs = s.now().UnixMilli()

	s.policyMu.Lock()
	defer s.policyMu.Unlock()
	if err := s.persistPolicyToDisk(validated); err != nil {
		return ResourcePolicy{}, err
	}
	s.policy = validated
	s.applyLivePolicy(validated)
	return validated, nil
}
