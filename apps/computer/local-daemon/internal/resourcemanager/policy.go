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

// Shared policy bounds aligned across Go daemon, Desktop IPC Zod, and Web UI.
const (
	PolicySwapWarnMinGB     = 0.5
	PolicySwapWarnMaxGB     = 64.0
	PolicySwapCritMinGB     = 1.0
	PolicySwapCritMaxGB     = 128.0
	PolicyRAMWarnMinPct     = 5
	PolicyRAMWarnMaxPct     = 60
	PolicyRAMCritMinPct     = 2
	PolicyRAMCritMaxPct     = 59
	PolicyResidentTTLMinMin = 1
	PolicyResidentTTLMaxMin = 120
	PolicyResidentCapMin    = 0
	PolicyResidentCapMax    = 16
)

// ErrInvalidPolicy reports an out-of-range or malformed ResourcePolicy update.
var ErrInvalidPolicy = errors.New("invalid resource manager policy")

// DefaultPolicy returns the Phase 2 baseline governance configuration.
// Pressure staggering defaults to off so memory pressure surfaces alerts and
// recycles idle residents without queueing conversations.
func DefaultPolicy() ResourcePolicy {
	return ResourcePolicy{
		ChildResourceGuard:     "balanced",
		PressureStaggerEnabled: false,
		SwapWarningGB:          4,
		SwapCriticalGB:         8,
		RAMWarningAvailPct:     15,
		RAMCriticalAvailPct:    8,
		ResidentIdleTTLMinutes: 15,
		SharedResidentIdleCap:  6,
		PolicySource:           "default",
	}
}

// ValidatePolicy normalizes (rounds) thresholds FIRST and then validates all
// bounds and strict warn/crit ordering so persisted values can never violate
// invariants on reload.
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

	if math.IsNaN(out.SwapWarningGB) || math.IsInf(out.SwapWarningGB, 0) {
		return ResourcePolicy{}, fmt.Errorf("%w: swap_warning_gb must be finite", ErrInvalidPolicy)
	}
	if math.IsNaN(out.SwapCriticalGB) || math.IsInf(out.SwapCriticalGB, 0) {
		return ResourcePolicy{}, fmt.Errorf("%w: swap_critical_gb must be finite", ErrInvalidPolicy)
	}

	// Normalize precision to 0.1 GB BEFORE validating bounds and warn < crit so
	// inputs such as 4.01 and 4.04 cannot both round to 4.0 after validation.
	out.SwapWarningGB = math.Round(out.SwapWarningGB*10) / 10
	out.SwapCriticalGB = math.Round(out.SwapCriticalGB*10) / 10

	if out.SwapWarningGB < PolicySwapWarnMinGB || out.SwapWarningGB > PolicySwapWarnMaxGB {
		return ResourcePolicy{}, fmt.Errorf("%w: swap_warning_gb must be between %.1f and %.0f", ErrInvalidPolicy, PolicySwapWarnMinGB, PolicySwapWarnMaxGB)
	}
	if out.SwapCriticalGB < PolicySwapCritMinGB || out.SwapCriticalGB > PolicySwapCritMaxGB || out.SwapCriticalGB <= out.SwapWarningGB {
		return ResourcePolicy{}, fmt.Errorf("%w: swap_critical_gb must be between %.0f and %.0f and exceed swap_warning_gb", ErrInvalidPolicy, PolicySwapCritMinGB, PolicySwapCritMaxGB)
	}

	if out.RAMWarningAvailPct < PolicyRAMWarnMinPct || out.RAMWarningAvailPct > PolicyRAMWarnMaxPct {
		return ResourcePolicy{}, fmt.Errorf("%w: ram_warning_avail_pct must be between %d and %d", ErrInvalidPolicy, PolicyRAMWarnMinPct, PolicyRAMWarnMaxPct)
	}
	if out.RAMCriticalAvailPct < PolicyRAMCritMinPct || out.RAMCriticalAvailPct > PolicyRAMCritMaxPct || out.RAMCriticalAvailPct >= out.RAMWarningAvailPct {
		return ResourcePolicy{}, fmt.Errorf("%w: ram_critical_avail_pct must be between %d and ram_warning_avail_pct-1", ErrInvalidPolicy, PolicyRAMCritMinPct)
	}
	if out.ResidentIdleTTLMinutes < PolicyResidentTTLMinMin || out.ResidentIdleTTLMinutes > PolicyResidentTTLMaxMin {
		return ResourcePolicy{}, fmt.Errorf("%w: resident_idle_ttl_minutes must be between %d and %d", ErrInvalidPolicy, PolicyResidentTTLMinMin, PolicyResidentTTLMaxMin)
	}
	if out.SharedResidentIdleCap < PolicyResidentCapMin || out.SharedResidentIdleCap > PolicyResidentCapMax {
		return ResourcePolicy{}, fmt.Errorf("%w: shared_resident_idle_cap must be between %d and %d", ErrInvalidPolicy, PolicyResidentCapMin, PolicyResidentCapMax)
	}
	return out, nil
}

func (s *Service) policyPath() string {
	if strings.TrimSpace(s.deps.StateDirectory) == "" {
		return ""
	}
	return filepath.Join(s.deps.StateDirectory, policyFileName)
}

func (s *Service) loadPolicyFromDisk() (ResourcePolicy, bool) {
	p := DefaultPolicy()
	path := s.policyPath()
	if path == "" {
		return p, false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return p, false
	}
	var loaded ResourcePolicy
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return p, false
	}
	validated, err := ValidatePolicy(loaded)
	if err != nil {
		return p, false
	}
	validated.UpdatedAtMs = loaded.UpdatedAtMs
	validated.PolicySource = "file"
	return validated, true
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
			int64(math.Round(policy.SwapWarningGB*gib)),
			int64(math.Round(policy.SwapCriticalGB*gib)),
			float64(policy.RAMWarningAvailPct),
			float64(policy.RAMCriticalAvailPct),
		)
	}
}

// GetPolicy returns the current effective ResourcePolicy. When no policy file
// has been persisted yet, environment-configured defaults (such as
// LINGERX_CHILD_RESOURCE_GUARD) remain authoritative and are reflected here.
func (s *Service) GetPolicy() ResourcePolicy {
	s.policyMu.RLock()
	out := s.policy
	persisted := s.policyPersisted
	s.policyMu.RUnlock()

	if !persisted {
		out.PolicySource = "default"
		if s.deps.ResolveDefaultChildGuard != nil {
			if resolved := strings.ToLower(strings.TrimSpace(s.deps.ResolveDefaultChildGuard())); resolved == "off" || resolved == "conservative" || resolved == "balanced" {
				if resolved != out.ChildResourceGuard {
					out.ChildResourceGuard = resolved
					out.PolicySource = "env"
				}
			}
		}
	}
	return out
}

// SetPolicy validates, persists, and immediately applies a new ResourcePolicy.
func (s *Service) SetPolicy(in ResourcePolicy) (ResourcePolicy, error) {
	validated, err := ValidatePolicy(in)
	if err != nil {
		return ResourcePolicy{}, err
	}
	validated.UpdatedAtMs = s.now().UnixMilli()
	validated.PolicySource = "file"

	s.policyMu.Lock()
	defer s.policyMu.Unlock()
	if err := s.persistPolicyToDisk(validated); err != nil {
		return ResourcePolicy{}, err
	}
	s.policy = validated
	s.policyPersisted = true
	s.applyLivePolicy(validated)
	return validated, nil
}
