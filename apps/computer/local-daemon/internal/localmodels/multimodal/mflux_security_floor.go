package multimodal

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const (
	// MinMFluxV025Version is the minimum mflux release enabling v0.25.0+
	// runtime capability reporting.
	MinMFluxV025Version = "0.25.0"
	// MinMFluxPythonVersion is the minimum supported Python runtime floor
	// enforced by mflux v0.25.0+.
	MinMFluxPythonVersion = "3.11.0"
	// MinMFluxPillowVersion is the minimum safe Pillow release closing
	// GHSA-5x8w-8jj5-q52h (heap buffer overflow in older Pillow releases).
	MinMFluxPillowVersion = "13.0.0"

	// MFluxPillowAdvisoryID is the GitHub Security Advisory closed by Pillow >= 13.0.0.
	MFluxPillowAdvisoryID = "GHSA-5x8w-8jj5-q52h"
	// MFluxPythonFloorAdvisoryID identifies the Python >= 3.11 runtime floor check.
	MFluxPythonFloorAdvisoryID = "MFLUX-PYTHON-311-FLOOR"
	// MFluxRuntimeUnverifiedAdvisoryID identifies an unverified or malformed
	// runtime probe when RequireVerifiedSecurityFloor is enforced.
	MFluxRuntimeUnverifiedAdvisoryID = "MFLUX-SECURITY-FLOOR-UNVERIFIED"

	// MFluxRecommendedPackageSpec is the pinned mflux package specification.
	MFluxRecommendedPackageSpec = "mflux>=0.25.0"
	// MFluxRecommendedPillowSpec is the pinned Pillow security-floor specification.
	MFluxRecommendedPillowSpec = "pillow>=13.0.0"
	// MFluxRecommendedPythonSpec is the pinned Python runtime floor specification.
	MFluxRecommendedPythonSpec = ">=3.11"

	// CodeImageSecurityFloorBlocked is the machine-readable HTTP 503 error code
	// returned across daemon and public gateway handlers when local image
	// generation is refused by the Python/Pillow security floor.
	CodeImageSecurityFloorBlocked = "image_security_floor_blocked"

	// ReasonMFluxPillowVulnerable identifies a Pillow < 13.0.0 security refusal.
	ReasonMFluxPillowVulnerable = "pillow_below_minimum"
	// ReasonMFluxPythonTooOld identifies a Python < 3.11 runtime floor refusal.
	ReasonMFluxPythonTooOld = "python_below_minimum"
	// ReasonMFluxRuntimeUnverified identifies an unverified or malformed local
	// runtime probe refused in fail-closed mode.
	ReasonMFluxRuntimeUnverified = "runtime_unverified"

	defaultMFluxProbeTimeout      = 2 * time.Second
	defaultMFluxProbeCacheTTL     = 30 * time.Second
	maxMFluxShebangReadBytes      = 256
	maxMFluxManifestBytes         = 64 << 10
	maxMFluxProbeStdoutBytes      = 4096
	maxSemverComponentValue       = 1_000_000
	mfluxPillowUpgradeRemediation = "Upgrade the mflux runtime with `uv tool install --force 'mflux>=0.25.0' --with 'pillow>=13.0.0'` (Python >= 3.11 required) to remediate GHSA-5x8w-8jj5-q52h."
	mfluxPythonUpgradeRemediation = "Install Python >= 3.11 and reinstall mflux with `uv tool install --python '>=3.11' 'mflux>=0.25.0' --with 'pillow>=13.0.0'`."
)

var (
	// ErrMFluxSecurityFloorBlocked reports that the detected local mflux Python
	// or Pillow runtime failed the mandatory security or runtime floor.
	ErrMFluxSecurityFloorBlocked = errors.New("mflux runtime failed security floor check")
	// ErrMFluxPythonTooOld reports that the detected local mflux Python runtime
	// is below 3.11.
	ErrMFluxPythonTooOld = errors.New("mflux requires Python >= 3.11")
	// ErrMFluxPillowVulnerable reports that the detected local Pillow version is
	// below 13.0.0 and vulnerable to GHSA-5x8w-8jj5-q52h.
	ErrMFluxPillowVulnerable = errors.New("mflux Pillow runtime is vulnerable to GHSA-5x8w-8jj5-q52h (requires >= 13.0.0)")
)

// MFluxSecurityFloorError carries structured advisory and remediation metadata
// when local image generation is blocked by the Python or Pillow security floor.
type MFluxSecurityFloorError struct {
	Code            string
	Reason          string
	Sentinel        error
	AdvisoryID      string
	Component       string
	DetectedVersion string
	MinimumVersion  string
	Remediation     string
}

// Error returns a sanitized, actionable diagnostic message without local paths.
func (e *MFluxSecurityFloorError) Error() string {
	if e == nil {
		return ErrMFluxSecurityFloorBlocked.Error()
	}
	base := ErrMFluxSecurityFloorBlocked.Error()
	if e.Sentinel != nil {
		base = e.Sentinel.Error()
	}
	if e.DetectedVersion != "" {
		return fmt.Sprintf("%s: detected %s=%s (minimum %s); %s",
			base, e.Component, e.DetectedVersion, e.MinimumVersion, e.Remediation)
	}
	if e.Remediation != "" {
		return fmt.Sprintf("%s: %s", base, e.Remediation)
	}
	return base
}

// Unwrap exposes ErrMFluxSecurityFloorBlocked and any component-specific sentinel.
func (e *MFluxSecurityFloorError) Unwrap() []error {
	if e == nil {
		return nil
	}
	if e.Sentinel != nil && !errors.Is(e.Sentinel, ErrMFluxSecurityFloorBlocked) {
		return []error{ErrMFluxSecurityFloorBlocked, e.Sentinel}
	}
	return []error{ErrMFluxSecurityFloorBlocked}
}

// MFluxSemver represents a parsed Semver or PEP 440 version triple with
// optional prerelease/dev and post-release qualifiers.
type MFluxSemver struct {
	Major      int
	Minor      int
	Patch      int
	Prerelease string
	PreStage   int // 0=final, -2=dev, -1=alpha/beta/rc/pre, +1=post
	PreNumber  int
	Post       int
	Raw        string
}

// ParseMFluxVersion parses a strict 7-bit ASCII Semver or PEP 440 version
// string such as "0.25.0", "v0.25.0", "0.25.0.dev1", "13.0.0rc1",
// "13.0.0.post1", or "3.11".
func ParseMFluxVersion(raw string) (MFluxSemver, bool) {
	if strings.ContainsAny(raw, "\x00\r\n\t") {
		return MFluxSemver{}, false
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 128 {
		return MFluxSemver{}, false
	}
	for _, r := range trimmed {
		if r > 0x7f || unicode.IsControl(r) || unicode.IsSpace(r) {
			return MFluxSemver{}, false
		}
	}

	s := trimmed
	if s[0] == 'v' || s[0] == 'V' {
		s = s[1:]
		if len(s) >= 2 && s[0] == '.' && s[1] >= '0' && s[1] <= '9' {
			s = s[1:]
		}
	}
	if s == "" || s[0] < '0' || s[0] > '9' {
		return MFluxSemver{}, false
	}

	if core, build, hasBuild := strings.Cut(s, "+"); hasBuild {
		if build == "" || !isSafeVersionSuffix(build) {
			return MFluxSemver{}, false
		}
		s = core
	}

	parts := make([]int, 0, 3)
	idx := 0
	for len(parts) < 3 && idx < len(s) {
		start := idx
		for idx < len(s) && s[idx] >= '0' && s[idx] <= '9' {
			idx++
		}
		if idx == start {
			return MFluxSemver{}, false
		}
		val, err := strconv.Atoi(s[start:idx])
		if err != nil || val < 0 || val > maxSemverComponentValue {
			return MFluxSemver{}, false
		}
		parts = append(parts, val)
		if idx < len(s) && s[idx] == '.' {
			if idx+1 < len(s) && s[idx+1] >= '0' && s[idx+1] <= '9' {
				if len(parts) == 3 {
					break
				}
				idx++
				continue
			}
			break
		}
		break
	}
	if len(parts) == 0 {
		return MFluxSemver{}, false
	}
	for len(parts) < 3 {
		parts = append(parts, 0)
	}

	v := MFluxSemver{Major: parts[0], Minor: parts[1], Patch: parts[2], Raw: trimmed}
	rem := s[idx:]
	if rem == "" {
		return v, true
	}
	if strings.HasPrefix(rem, "..") || strings.HasPrefix(rem, "--") {
		return MFluxSemver{}, false
	}
	norm := strings.ToLower(strings.TrimLeft(rem, ".-_"))
	if norm == "" || !isSafeVersionSuffix(norm) {
		return MFluxSemver{}, false
	}
	return parseVersionQualifier(v, norm)
}

func parseVersionQualifier(v MFluxSemver, norm string) (MFluxSemver, bool) {
	prefixes := []struct {
		prefix string
		stage  int
	}{
		{"post", 1},
		{"dev", -2},
		{"alpha", -1},
		{"beta", -1},
		{"rc", -1},
		{"pre", -1},
	}
	for _, spec := range prefixes {
		if strings.HasPrefix(norm, spec.prefix) {
			num, ok := parseOptionalSuffixInt(norm[len(spec.prefix):])
			if !ok {
				return MFluxSemver{}, false
			}
			v.PreStage = spec.stage
			if spec.stage == 1 {
				v.Post = max(1, num)
			} else {
				v.PreNumber = num
				v.Prerelease = norm
			}
			return v, true
		}
	}
	if len(norm) >= 2 && (norm[0] == 'a' || norm[0] == 'b') && norm[1] >= '0' && norm[1] <= '9' {
		num, ok := parseOptionalSuffixInt(norm[1:])
		if !ok {
			return MFluxSemver{}, false
		}
		v.PreStage = -1
		v.PreNumber = num
		v.Prerelease = norm
		return v, true
	}
	return MFluxSemver{}, false
}

func isSafeVersionSuffix(s string) bool {
	for i := 0; i < len(s); i++ {
		ch := s[i]
		ok := (ch >= 'a' && ch <= 'z') ||
			(ch >= 'A' && ch <= 'Z') ||
			(ch >= '0' && ch <= '9') ||
			ch == '.' || ch == '-' || ch == '_'
		if !ok {
			return false
		}
	}
	return true
}

func parseOptionalSuffixInt(rest string) (int, bool) {
	cleaned := strings.TrimLeft(rest, ".-_")
	if cleaned == "" {
		return 0, true
	}
	for i := 0; i < len(cleaned); i++ {
		if cleaned[i] < '0' || cleaned[i] > '9' {
			return 0, false
		}
	}
	val, err := strconv.Atoi(cleaned)
	if err != nil || val < 0 || val > maxSemverComponentValue {
		return 0, false
	}
	return val, true
}

// Compare returns -1 if v < other, 0 if equal, and +1 if v > other.
// Dev and prerelease versions sort strictly before their corresponding final
// release (for example 0.25.0.dev1 < 0.25.0 and 13.0.0rc1 < 13.0.0), while
// post releases sort after final releases (13.0.0.post1 > 13.0.0).
func (v MFluxSemver) Compare(other MFluxSemver) int {
	if v.Major != other.Major {
		return compareInts(v.Major, other.Major)
	}
	if v.Minor != other.Minor {
		return compareInts(v.Minor, other.Minor)
	}
	if v.Patch != other.Patch {
		return compareInts(v.Patch, other.Patch)
	}
	if v.PreStage != other.PreStage {
		return compareInts(v.PreStage, other.PreStage)
	}
	if v.PreStage == 1 {
		return compareInts(v.Post, other.Post)
	}
	if v.PreStage < 0 {
		if rankA, rankB := preTagRank(v.Prerelease), preTagRank(other.Prerelease); rankA != rankB {
			return compareInts(rankA, rankB)
		}
		if v.PreNumber != other.PreNumber {
			return compareInts(v.PreNumber, other.PreNumber)
		}
		return strings.Compare(v.Prerelease, other.Prerelease)
	}
	return 0
}

func preTagRank(pre string) int {
	switch {
	case strings.HasPrefix(pre, "dev"):
		return 0
	case strings.HasPrefix(pre, "a"):
		return 1
	case strings.HasPrefix(pre, "b"):
		return 2
	case strings.HasPrefix(pre, "pre"):
		return 3
	case strings.HasPrefix(pre, "rc"):
		return 4
	default:
		return 5
	}
}

func compareInts(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

// VersionAtLeast reports whether detected parses as a valid version >= minimum.
func VersionAtLeast(detected, minimum string) (bool, bool) {
	det, okDet := ParseMFluxVersion(detected)
	minVer, okMin := ParseMFluxVersion(minimum)
	if !okDet || !okMin {
		return false, false
	}
	return det.Compare(minVer) >= 0, true
}

// MFluxRuntimeProbe holds probed local Python, Pillow, and mflux versions for
// a local mflux CLI executable.
type MFluxRuntimeProbe struct {
	MFluxVersion  string `json:"mflux_version,omitempty"`
	PythonVersion string `json:"python_version,omitempty"`
	PillowVersion string `json:"pillow_version,omitempty"`
	Source        string `json:"source,omitempty"`
}

// MFluxSecurityAdvisory describes one actionable runtime or vulnerability finding.
type MFluxSecurityAdvisory struct {
	ID              string `json:"id"`
	Component       string `json:"component"`
	Severity        string `json:"severity"`
	DetectedVersion string `json:"detected_version,omitempty"`
	MinimumVersion  string `json:"minimum_version"`
	Summary         string `json:"summary"`
	Remediation     string `json:"remediation"`
}

// MFluxSecurityFloorStatus reports the evaluated Python >= 3.11, Pillow >= 13.0.0,
// and mflux >= 0.25.0 capability checks for one local runtime probe.
type MFluxSecurityFloorStatus struct {
	OK               bool                    `json:"ok"`
	Verified         bool                    `json:"verified"`
	Reason           string                  `json:"reason,omitempty"`
	PythonVersion    string                  `json:"python_version,omitempty"`
	PythonFloorOK    bool                    `json:"python_floor_ok"`
	PythonMinimum    string                  `json:"python_minimum"`
	PillowVersion    string                  `json:"pillow_version,omitempty"`
	PillowFloorOK    bool                    `json:"pillow_floor_ok"`
	PillowVulnerable bool                    `json:"pillow_vulnerable"`
	PillowMinimum    string                  `json:"pillow_minimum"`
	MFluxVersion     string                  `json:"mflux_version,omitempty"`
	MFluxV025Capable bool                    `json:"mflux_v025_capable"`
	Advisories       []MFluxSecurityAdvisory `json:"advisories,omitempty"`
	Remediation      string                  `json:"remediation,omitempty"`
}

// MFluxPresetCapability summarizes per-preset runtime versions, security-floor
// status, and estimated peak memory (including +0.5 GiB reference latent
// overhead for edit mode).
type MFluxPresetCapability struct {
	MFluxVersion        string `json:"mflux_version,omitempty"`
	PythonVersion       string `json:"python_version,omitempty"`
	PillowVersion       string `json:"pillow_version,omitempty"`
	MFluxV025Capable    *bool  `json:"mflux_v025_capable,omitempty"`
	RuntimeInstalled    *bool  `json:"runtime_installed,omitempty"`
	SecurityFloorOK     *bool  `json:"security_floor_ok,omitempty"`
	SecurityFloorReason string `json:"security_floor_reason,omitempty"`
	EstimatedPeakBytes  uint64 `json:"estimated_peak_bytes,omitempty"`
}

// MFluxRuntimeCapabilities is the additive Track B status payload describing
// local mflux v0.25.0+ probe details, security-floor compliance, and per-preset
// memory estimates. Boolean pointers preserve known-false values while omitting
// unknown, absent, attached-peer, or mixed-version ambiguous state.
type MFluxRuntimeCapabilities struct {
	MFluxVersion            string                           `json:"mflux_version,omitempty"`
	MinMFluxV025Version     string                           `json:"min_mflux_v025_version,omitempty"`
	MFluxV025Capable        *bool                            `json:"mflux_v025_capable,omitempty"`
	PythonVersion           string                           `json:"python_version,omitempty"`
	MinPythonVersion        string                           `json:"min_python_version,omitempty"`
	PillowVersion           string                           `json:"pillow_version,omitempty"`
	MinPillowVersion        string                           `json:"min_pillow_version,omitempty"`
	PillowVulnerable        *bool                            `json:"pillow_vulnerable,omitempty"`
	SecurityFloorOK         *bool                            `json:"security_floor_ok,omitempty"`
	SecurityFloorReason     string                           `json:"security_floor_reason,omitempty"`
	SecurityAdvisories      []MFluxSecurityAdvisory          `json:"security_advisories,omitempty"`
	SecurityRemediation     string                           `json:"security_remediation,omitempty"`
	RecommendedPackageSpecs []string                         `json:"recommended_package_specs,omitempty"`
	PresetCapabilities      map[string]MFluxPresetCapability `json:"preset_capabilities,omitempty"`
}

func optionalBoolPtr(v bool) *bool { return &v }

// EstimatePresetPeakBytes returns the baseline or edit-mode peak memory
// estimate for preset using EstimateImagePeakBytes as the single source of
// truth so status payloads preserve the exact +0.5 GiB edit reference overhead.
func EstimatePresetPeakBytes(preset ImagePreset, isEdit bool) uint64 {
	req := ImageGenerateRequest{
		Model:  preset.ID,
		Prompt: "estimate",
		Width:  max(MinImageDimension, preset.DefaultWidth),
		Height: max(MinImageDimension, preset.DefaultHeight),
		Steps:  max(1, preset.DefaultSteps),
	}
	if isEdit {
		req.ReferenceImageBytes = []byte{1}
	}
	peak, err := EstimateImagePeakBytes(preset, req)
	if err != nil {
		if isEdit {
			return saturatingAddPeakBytes(preset.EstimatedPeakBytes, extraImageEditReferenceBytes)
		}
		return preset.EstimatedPeakBytes
	}
	return peak
}

// EvaluateMFluxSecurityFloor evaluates probe against the mandatory Python >= 3.11
// and Pillow >= 13.0.0 (GHSA-5x8w-8jj5-q52h) security floors plus mflux >= 0.25.0
// capability detection. When requireVerified is true, missing or unparseable
// Python or Pillow versions fail closed. Malformed version strings are never
// echoed into status fields or errors.
func EvaluateMFluxSecurityFloor(probe MFluxRuntimeProbe, requireVerified bool) MFluxSecurityFloorStatus {
	st := MFluxSecurityFloorStatus{
		OK:            true,
		PythonMinimum: MinMFluxPythonVersion,
		PillowMinimum: MinMFluxPillowVersion,
	}

	rawMFlux := strings.TrimSpace(probe.MFluxVersion)
	rawPython := strings.TrimSpace(probe.PythonVersion)
	rawPillow := strings.TrimSpace(probe.PillowVersion)

	mfluxParsed := false
	if rawMFlux != "" {
		if parsed, ok := ParseMFluxVersion(rawMFlux); ok {
			mfluxParsed = true
			st.MFluxVersion = parsed.Raw
			if atLeast, valid := VersionAtLeast(parsed.Raw, MinMFluxV025Version); valid && atLeast {
				st.MFluxV025Capable = true
			}
		}
	}

	pythonValid := false
	pythonMalformed := false
	if rawPython != "" {
		if parsed, ok := ParseMFluxVersion(rawPython); ok {
			pythonValid = true
			st.PythonVersion = parsed.Raw
			if atLeast, valid := VersionAtLeast(parsed.Raw, MinMFluxPythonVersion); !valid || !atLeast {
				st.PythonFloorOK = false
				st.OK = false
				st.Advisories = append(st.Advisories, MFluxSecurityAdvisory{
					ID:              MFluxPythonFloorAdvisoryID,
					Component:       "python",
					Severity:        "medium",
					DetectedVersion: st.PythonVersion,
					MinimumVersion:  MinMFluxPythonVersion,
					Summary:         fmt.Sprintf("Detected Python %s is below the mflux minimum floor (%s).", st.PythonVersion, MinMFluxPythonVersion),
					Remediation:     mfluxPythonUpgradeRemediation,
				})
			} else {
				st.PythonFloorOK = true
			}
		} else {
			pythonMalformed = true
			st.PythonFloorOK = false
			st.OK = false
		}
	} else {
		st.PythonFloorOK = !requireVerified
	}

	pillowValid := false
	pillowMalformed := false
	if rawPillow != "" {
		if parsed, ok := ParseMFluxVersion(rawPillow); ok {
			pillowValid = true
			st.PillowVersion = parsed.Raw
			if atLeast, valid := VersionAtLeast(parsed.Raw, MinMFluxPillowVersion); !valid || !atLeast {
				st.PillowFloorOK = false
				st.PillowVulnerable = true
				st.OK = false
				st.Advisories = append(st.Advisories, MFluxSecurityAdvisory{
					ID:              MFluxPillowAdvisoryID,
					Component:       "pillow",
					Severity:        "high",
					DetectedVersion: st.PillowVersion,
					MinimumVersion:  MinMFluxPillowVersion,
					Summary:         fmt.Sprintf("Detected Pillow %s is below %s and vulnerable to %s (heap buffer overflow).", st.PillowVersion, MinMFluxPillowVersion, MFluxPillowAdvisoryID),
					Remediation:     mfluxPillowUpgradeRemediation,
				})
			} else {
				st.PillowFloorOK = true
			}
		} else {
			pillowMalformed = true
			st.PillowFloorOK = false
			st.OK = false
		}
	} else {
		st.PillowFloorOK = !requireVerified
	}

	st.Verified = pythonValid && pillowValid
	_ = mfluxParsed

	if pythonMalformed || pillowMalformed || (requireVerified && (!pythonValid || !pillowValid)) {
		st.OK = false
		st.Advisories = append(st.Advisories, MFluxSecurityAdvisory{
			ID:             MFluxRuntimeUnverifiedAdvisoryID,
			Component:      "runtime",
			Severity:       "high",
			MinimumVersion: MinMFluxPillowVersion,
			Summary:        "Unable to verify mflux Python >= 3.11 and Pillow >= 13.0.0 runtime versions in fail-closed security-floor mode.",
			Remediation:    mfluxPillowUpgradeRemediation,
		})
	}

	if !st.OK {
		switch {
		case st.PillowVulnerable:
			st.Reason = ReasonMFluxPillowVulnerable
		case !st.PythonFloorOK && st.PythonVersion != "":
			st.Reason = ReasonMFluxPythonTooOld
		default:
			st.Reason = ReasonMFluxRuntimeUnverified
		}
	}

	if len(st.Advisories) > 0 {
		rems := make([]string, 0, len(st.Advisories))
		seen := make(map[string]struct{}, len(st.Advisories))
		for _, adv := range st.Advisories {
			if _, dup := seen[adv.Remediation]; !dup && adv.Remediation != "" {
				seen[adv.Remediation] = struct{}{}
				rems = append(rems, adv.Remediation)
			}
		}
		st.Remediation = strings.Join(rems, " ")
	}
	return st
}

// SecurityFloorError returns a structured fail-closed error when st failed the
// security or Python runtime floor, or nil when allowed.
func (st MFluxSecurityFloorStatus) SecurityFloorError() error {
	if st.OK {
		return nil
	}
	if st.PillowVulnerable {
		return &MFluxSecurityFloorError{
			Code:            CodeImageSecurityFloorBlocked,
			Reason:          ReasonMFluxPillowVulnerable,
			Sentinel:        ErrMFluxPillowVulnerable,
			AdvisoryID:      MFluxPillowAdvisoryID,
			Component:       "pillow",
			DetectedVersion: st.PillowVersion,
			MinimumVersion:  MinMFluxPillowVersion,
			Remediation:     mfluxPillowUpgradeRemediation,
		}
	}
	if !st.PythonFloorOK && st.PythonVersion != "" {
		return &MFluxSecurityFloorError{
			Code:            CodeImageSecurityFloorBlocked,
			Reason:          ReasonMFluxPythonTooOld,
			Sentinel:        ErrMFluxPythonTooOld,
			AdvisoryID:      MFluxPythonFloorAdvisoryID,
			Component:       "python",
			DetectedVersion: st.PythonVersion,
			MinimumVersion:  MinMFluxPythonVersion,
			Remediation:     mfluxPythonUpgradeRemediation,
		}
	}
	return &MFluxSecurityFloorError{
		Code:           CodeImageSecurityFloorBlocked,
		Reason:         ReasonMFluxRuntimeUnverified,
		Sentinel:       ErrMFluxSecurityFloorBlocked,
		AdvisoryID:     MFluxRuntimeUnverifiedAdvisoryID,
		Component:      "runtime",
		MinimumVersion: MinMFluxPillowVersion,
		Remediation:    st.Remediation,
	}
}

func buildMFluxRuntimeCapabilities(
	floor MFluxSecurityFloorStatus,
	v025Capable *bool,
	pillowVulnerable *bool,
	presetCaps map[string]MFluxPresetCapability,
) MFluxRuntimeCapabilities {
	caps := MFluxRuntimeCapabilities{
		MFluxVersion:            floor.MFluxVersion,
		MinMFluxV025Version:     MinMFluxV025Version,
		MFluxV025Capable:        v025Capable,
		PythonVersion:           floor.PythonVersion,
		MinPythonVersion:        MinMFluxPythonVersion,
		PillowVersion:           floor.PillowVersion,
		MinPillowVersion:        MinMFluxPillowVersion,
		PillowVulnerable:        pillowVulnerable,
		SecurityFloorOK:         optionalBoolPtr(floor.OK),
		SecurityFloorReason:     floor.Reason,
		SecurityAdvisories:      floor.Advisories,
		SecurityRemediation:     floor.Remediation,
		RecommendedPackageSpecs: []string{MFluxRecommendedPackageSpec, MFluxRecommendedPillowSpec},
	}
	if len(presetCaps) > 0 {
		caps.PresetCapabilities = presetCaps
	}
	return caps
}

func buildPresetCapability(
	floor MFluxSecurityFloorStatus,
	runtimeInstalled bool,
	includeSecurityFloor bool,
	estimatedPeakBytes uint64,
) MFluxPresetCapability {
	pc := MFluxPresetCapability{
		MFluxVersion:       floor.MFluxVersion,
		PythonVersion:      floor.PythonVersion,
		PillowVersion:      floor.PillowVersion,
		RuntimeInstalled:   optionalBoolPtr(runtimeInstalled),
		EstimatedPeakBytes: estimatedPeakBytes,
	}
	if includeSecurityFloor {
		pc.SecurityFloorOK = optionalBoolPtr(floor.OK)
		pc.SecurityFloorReason = floor.Reason
	}
	if floor.MFluxVersion != "" {
		pc.MFluxV025Capable = optionalBoolPtr(floor.MFluxV025Capable)
	}
	return pc
}

type aggregateMFluxFloorTracker struct {
	hasAny                bool
	floor                 MFluxSecurityFloorStatus
	mfluxVersions         map[string]struct{}
	pythonVersions        map[string]struct{}
	pillowVersions        map[string]struct{}
	v025Values            map[bool]struct{}
	pillowVulnerableKnown bool
	pillowVulnerableAny   bool
}

func newAggregateMFluxFloorTracker() *aggregateMFluxFloorTracker {
	return &aggregateMFluxFloorTracker{
		mfluxVersions:  make(map[string]struct{}, 2),
		pythonVersions: make(map[string]struct{}, 2),
		pillowVersions: make(map[string]struct{}, 2),
		v025Values:     make(map[bool]struct{}, 2),
	}
}

func (tr *aggregateMFluxFloorTracker) add(candidate MFluxSecurityFloorStatus) {
	if candidate.MFluxVersion != "" {
		tr.mfluxVersions[candidate.MFluxVersion] = struct{}{}
		tr.v025Values[candidate.MFluxV025Capable] = struct{}{}
	}
	if candidate.PythonVersion != "" {
		tr.pythonVersions[candidate.PythonVersion] = struct{}{}
	}
	if candidate.PillowVersion != "" {
		tr.pillowVersions[candidate.PillowVersion] = struct{}{}
		tr.pillowVulnerableKnown = true
		if candidate.PillowVulnerable {
			tr.pillowVulnerableAny = true
		}
	}

	if !tr.hasAny {
		tr.floor = candidate
		tr.hasAny = true
		return
	}
	if !candidate.OK {
		tr.floor.OK = false
		if candidate.PillowVulnerable {
			tr.floor.PillowVulnerable = true
			tr.floor.PillowFloorOK = false
			tr.floor.Reason = ReasonMFluxPillowVulnerable
			if tr.floor.PillowVersion == "" || !candidate.PillowFloorOK {
				tr.floor.PillowVersion = candidate.PillowVersion
			}
		} else if !candidate.PythonFloorOK && candidate.PythonVersion != "" {
			tr.floor.PythonFloorOK = false
			tr.floor.PythonVersion = candidate.PythonVersion
			if tr.floor.Reason == "" || tr.floor.Reason == ReasonMFluxRuntimeUnverified {
				tr.floor.Reason = ReasonMFluxPythonTooOld
			}
		} else if tr.floor.Reason == "" {
			tr.floor.Reason = ReasonMFluxRuntimeUnverified
		}
		seenAdv := make(map[string]struct{}, len(tr.floor.Advisories))
		for _, existing := range tr.floor.Advisories {
			seenAdv[existing.ID+":"+existing.DetectedVersion] = struct{}{}
		}
		for _, adv := range candidate.Advisories {
			key := adv.ID + ":" + adv.DetectedVersion
			if _, dup := seenAdv[key]; !dup {
				seenAdv[key] = struct{}{}
				tr.floor.Advisories = append(tr.floor.Advisories, adv)
			}
		}
		if tr.floor.Remediation == "" {
			tr.floor.Remediation = candidate.Remediation
		} else if candidate.Remediation != "" && !strings.Contains(tr.floor.Remediation, candidate.Remediation) {
			tr.floor.Remediation += " " + candidate.Remediation
		}
	}
	if tr.floor.MFluxVersion == "" && candidate.MFluxVersion != "" {
		tr.floor.MFluxVersion = candidate.MFluxVersion
		tr.floor.MFluxV025Capable = candidate.MFluxV025Capable
	}
}

func (tr *aggregateMFluxFloorTracker) finalize() (floor MFluxSecurityFloorStatus, v025Capable *bool, pillowVulnPtr *bool) {
	if !tr.hasAny {
		return EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, false), nil, nil
	}
	floor = tr.floor

	// Omit ambiguous aggregate version or capability booleans when distinct
	// preset entrypoints disagree (per-preset details live in PresetCapabilities).
	if len(tr.mfluxVersions) == 1 {
		for v := range tr.mfluxVersions {
			floor.MFluxVersion = v
		}
	} else if len(tr.mfluxVersions) > 1 {
		floor.MFluxVersion = ""
	}
	if len(tr.v025Values) == 1 {
		for v := range tr.v025Values {
			floor.MFluxV025Capable = v
			v025Capable = optionalBoolPtr(v)
		}
	} else {
		floor.MFluxV025Capable = false
		v025Capable = nil
	}
	if len(tr.pythonVersions) > 1 && floor.PythonFloorOK {
		floor.PythonVersion = ""
	}
	if len(tr.pillowVersions) > 1 && floor.PillowFloorOK {
		floor.PillowVersion = ""
	}
	if tr.pillowVulnerableKnown {
		pillowVulnPtr = optionalBoolPtr(tr.pillowVulnerableAny)
	}
	return floor, v025Capable, pillowVulnPtr
}

func managedMFluxEngineRoot(binaryPath string) (string, bool) {
	binDir := filepath.Dir(filepath.Clean(binaryPath))
	binBase := strings.ToLower(filepath.Base(binDir))
	if binBase != "bin" && binBase != "scripts" {
		return "", false
	}
	venvDir := filepath.Dir(binDir)
	if strings.ToLower(filepath.Base(venvDir)) != "venv" {
		return "", false
	}
	return filepath.Dir(venvDir), true
}

func readManagedMFluxManifestProbe(binaryPath string) (MFluxRuntimeProbe, bool) {
	engineRoot, ok := managedMFluxEngineRoot(binaryPath)
	if !ok {
		return MFluxRuntimeProbe{}, false
	}
	root, err := os.OpenRoot(engineRoot)
	if err != nil {
		return MFluxRuntimeProbe{}, false
	}
	defer func() { _ = root.Close() }()

	info, err := root.Lstat(".installed.json")
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxMFluxManifestBytes {
		return MFluxRuntimeProbe{}, false
	}
	f, err := root.Open(".installed.json")
	if err != nil {
		return MFluxRuntimeProbe{}, false
	}
	defer func() { _ = f.Close() }()

	raw, err := io.ReadAll(io.LimitReader(f, maxMFluxManifestBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxMFluxManifestBytes {
		return MFluxRuntimeProbe{}, false
	}
	var doc struct {
		Version       string `json:"version"`
		PythonVersion string `json:"python_version"`
		PillowVersion string `json:"pillow_version"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return MFluxRuntimeProbe{}, false
	}
	if strings.TrimSpace(doc.Version) == "" && strings.TrimSpace(doc.PythonVersion) == "" && strings.TrimSpace(doc.PillowVersion) == "" {
		return MFluxRuntimeProbe{}, false
	}
	return MFluxRuntimeProbe{
		MFluxVersion:  strings.TrimSpace(doc.Version),
		PythonVersion: strings.TrimSpace(doc.PythonVersion),
		PillowVersion: strings.TrimSpace(doc.PillowVersion),
		Source:        "manifest",
	}, true
}

func discoverPythonForMFluxScript(binaryPath string, extraPathDirs []string) string {
	realPath := filepath.Clean(binaryPath)
	if resolved, err := filepath.EvalSymlinks(realPath); err == nil && strings.TrimSpace(resolved) != "" {
		realPath = filepath.Clean(resolved)
	}
	if !isRegularExecutableBinary(realPath) {
		return ""
	}
	dir := filepath.Dir(realPath)
	base := filepath.Base(realPath)
	root, err := os.OpenRoot(dir)
	if err != nil {
		return ""
	}
	defer func() { _ = root.Close() }()

	f, err := root.Open(base)
	if err != nil {
		return ""
	}
	buf := make([]byte, maxMFluxShebangReadBytes)
	n, _ := io.ReadFull(f, buf)
	_ = f.Close()
	header := buf[:n]

	// Only inspect #! scripts; compiled Mach-O/ELF/PE binaries fall back to
	// sibling venv Python lookup only inside explicit venv/{bin,Scripts} dirs.
	if len(header) < 3 || header[0] != '#' || header[1] != '!' {
		return discoverVenvSiblingPython(dir)
	}
	line := string(header[2:])
	if nl := strings.IndexAny(line, "\r\n"); nl >= 0 {
		line = line[:nl]
	}
	fields := strings.Fields(strings.TrimSpace(line))
	if len(fields) == 0 {
		return ""
	}

	interp := fields[0]
	if filepath.Base(interp) == "env" && len(fields) >= 2 {
		target := fields[1]
		if target == "-S" && len(fields) >= 3 {
			target = fields[2]
		}
		if !isPythonExecutableName(target) || validateExecutableToken(target) != nil {
			return ""
		}
		resolved, lookErr := LookPathWithFallback(target, extraPathDirs)
		if lookErr != nil {
			return ""
		}
		return resolved
	}

	if !filepath.IsAbs(interp) || validateExecutableToken(interp) != nil {
		return ""
	}
	if !isPythonExecutableName(filepath.Base(interp)) {
		return ""
	}
	if !isRegularExecutableBinary(interp) {
		return ""
	}
	return interp
}

func discoverVenvSiblingPython(binDir string) string {
	binBase := strings.ToLower(filepath.Base(binDir))
	if binBase != "bin" && binBase != "scripts" {
		return ""
	}
	if strings.ToLower(filepath.Base(filepath.Dir(binDir))) != "venv" {
		return ""
	}
	candidates := []string{"python3", "python"}
	if runtime.GOOS == "windows" {
		candidates = []string{"python.exe"}
	}
	for _, name := range candidates {
		cand := filepath.Join(binDir, name)
		if isRegularExecutableBinary(cand) {
			return cand
		}
	}
	return ""
}

func isPythonExecutableName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if runtime.GOOS == "windows" {
		lower = strings.TrimSuffix(lower, ".exe")
	}
	if lower == "python" || lower == "python3" {
		return true
	}
	if strings.HasPrefix(lower, "python3.") {
		rest := lower[len("python3."):]
		if rest == "" {
			return false
		}
		for i := 0; i < len(rest); i++ {
			if rest[i] < '0' || rest[i] > '9' {
				return false
			}
		}
		return true
	}
	return false
}

func selectConservativePillowVersion(pilAttr, metaVer string) string {
	attr := strings.TrimSpace(pilAttr)
	meta := strings.TrimSpace(metaVer)
	switch {
	case attr == "" && meta == "":
		return ""
	case attr == "":
		return meta
	case meta == "":
		return attr
	}
	vAttr, okAttr := ParseMFluxVersion(attr)
	vMeta, okMeta := ParseMFluxVersion(meta)
	if !okAttr {
		return attr
	}
	if !okMeta {
		return meta
	}
	if vAttr.Compare(vMeta) <= 0 {
		return attr
	}
	return meta
}
