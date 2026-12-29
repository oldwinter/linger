package localhealth

import (
	"fmt"
	"net/url"
	"path"
	"strconv"
	"strings"
)

// Rule IDs for deterministic oMLX v0.8.6-v0.8.9 security, native-kernel, and
// 24 GiB unified-memory KV compression recommendations.
const (
	RuleOMLXSecurityVersion      = "omlx_security_version"
	RuleOMLXMissingNativeKernels = "omlx_missing_native_kernels"
	RuleOMLXRecommendKVAffine8   = "omlx_recommend_kv_affine8"
)

// Knob keys used by the oMLX Wave 1 health rules.
const (
	KnobOMLXKVCacheCompressionPrefix = "daemon.omlx.kv_cache_compression:"
	KnobExternalOMLXUpgradeVersion   = "external.omlx.upgrade_version"
	KnobExternalOMLXNativeKernels    = "external.omlx.native_kernels"
)

// Canonical version thresholds and read-only upgrade references for oMLX.
const (
	OMLXMinSafeVersion             = "0.8.6"
	OMLXRecommendedVersion         = "0.8.9"
	OMLXOfficialReleasesURL        = "https://github.com/jundot/omlx/releases/latest"
	OMLXRecommendedUpgradeBrewCmd  = "brew install --cask omlx"
	OMLXRecommendedUpgradeCLICmd   = "pip install --upgrade 'omlx>=0.8.9'"
	OMLXCustomKernelInstallCLICmd  = "pip install --force-reinstall --no-binary omlx omlx --config-settings=--with-custom-kernel"
	omlxMaxMemoryGBForAffine8Rec   = 26.0
	omlxSecurityFixesMissingIn085  = 5
	omlxSecuritySummaryDescription = "oMLX versions prior to v0.8.6 miss 5 security fixes (unauthenticated Admin Key takeover, 6 VLM template sandbox escapes, and TRACE log Admin Key leak). Upgrade to oMLX >= v0.8.9."
)

// OMLXSemver represents a parsed SemVer 2.0.0 version tuple for strict oMLX
// version boundary comparisons.
type OMLXSemver struct {
	Major      int
	Minor      int
	Patch      int
	Prerelease string
}

// String formats the canonical SemVer string without leading "v".
func (v OMLXSemver) String() string {
	base := fmt.Sprintf("%d.%d.%d", v.Major, v.Minor, v.Patch)
	if v.Prerelease != "" {
		return base + "-" + v.Prerelease
	}
	return base
}

// ParseOMLXSemver strictly parses an oMLX SemVer 2.0.0 version string such as
// "0.8.5", "v0.8.5-rc1", "0.8.6", or "0.10.0+build.1". Leading or trailing
// whitespace, leading zeros on numeric core or prerelease identifiers, empty
// dot-separated segments, multiple "+" separators, and invalid characters all
// return ok=false so malformed or dev strings never trigger false alarms.
func ParseOMLXSemver(raw string) (OMLXSemver, bool) {
	if raw == "" || raw != strings.TrimSpace(raw) {
		return OMLXSemver{}, false
	}
	s := raw
	if strings.HasPrefix(s, "v") || strings.HasPrefix(s, "V") {
		s = s[1:]
	}
	if s == "" {
		return OMLXSemver{}, false
	}
	// Build metadata (+...) does not participate in SemVer precedence, but must
	// still conform strictly to SemVer 2.0.0 dot-separated [0-9A-Za-z-]+ identifiers.
	if beforeBuild, build, hasBuild := strings.Cut(s, "+"); hasBuild {
		if !validSemverDotIdentifiers(build, false) {
			return OMLXSemver{}, false
		}
		s = beforeBuild
	}
	core, prerelease, hasPre := strings.Cut(s, "-")
	if hasPre && !validSemverDotIdentifiers(prerelease, true) {
		return OMLXSemver{}, false
	}
	parts := strings.Split(core, ".")
	if len(parts) != 3 {
		return OMLXSemver{}, false
	}
	nums := make([]int, 3)
	for i, part := range parts {
		if !validSemverNumericIdentifier(part) {
			return OMLXSemver{}, false
		}
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 {
			return OMLXSemver{}, false
		}
		nums[i] = n
	}
	return OMLXSemver{
		Major:      nums[0],
		Minor:      nums[1],
		Patch:      nums[2],
		Prerelease: prerelease,
	}, true
}

func validSemverNumericIdentifier(s string) bool {
	if !allASCIIDigits(s) {
		return false
	}
	if len(s) > 1 && s[0] == '0' {
		return false
	}
	return true
}

func validSemverDotIdentifiers(s string, forbidNumericLeadingZero bool) bool {
	if s == "" {
		return false
	}
	segments := strings.Split(s, ".")
	for _, seg := range segments {
		if seg == "" {
			return false
		}
		for i := 0; i < len(seg); i++ {
			c := seg[i]
			isDigit := c >= '0' && c <= '9'
			isUpper := c >= 'A' && c <= 'Z'
			isLower := c >= 'a' && c <= 'z'
			if !isDigit && !isUpper && !isLower && c != '-' {
				return false
			}
		}
		if forbidNumericLeadingZero && allASCIIDigits(seg) && len(seg) > 1 && seg[0] == '0' {
			return false
		}
	}
	return true
}

// SanitizeOfficialOMLXReleaseURL validates that raw is an official HTTPS
// GitHub release link under https://github.com/jundot/omlx/releases (or a clean
// subpath under /jundot/omlx/releases/...), rejecting query strings, fragments,
// userinfo, explicit ports, path traversal, double slashes, and non-release
// repository paths. It returns the canonical URL or "" when rejected.
func SanitizeOfficialOMLXReleaseURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 256 {
		return ""
	}
	if strings.ContainsAny(trimmed, "?#\\ \t\r\n") {
		return ""
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] >= 0x7f {
			return ""
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "https" {
		return ""
	}
	if parsed.User != nil || !strings.EqualFold(parsed.Host, "github.com") {
		return ""
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" || parsed.ForceQuery || parsed.Opaque != "" {
		return ""
	}
	escaped := parsed.EscapedPath()
	if escaped == "" || !strings.HasPrefix(escaped, "/") || strings.Contains(escaped, "//") {
		return ""
	}
	lowerEscaped := strings.ToLower(escaped)
	if strings.Contains(lowerEscaped, "%2f") ||
		strings.Contains(lowerEscaped, "%5c") ||
		strings.Contains(lowerEscaped, "%2e") ||
		strings.Contains(lowerEscaped, "%00") {
		return ""
	}
	if parsed.Path == "" || strings.Contains(parsed.Path, "\\") || path.Clean(parsed.Path) != parsed.Path {
		return ""
	}
	for _, seg := range strings.Split(strings.TrimPrefix(parsed.Path, "/"), "/") {
		if seg == "" || seg == "." || seg == ".." {
			return ""
		}
	}
	lowerPath := strings.ToLower(parsed.Path)
	if lowerPath != "/jundot/omlx/releases" && !strings.HasPrefix(lowerPath, "/jundot/omlx/releases/") {
		return ""
	}
	return "https://github.com" + escaped
}

func allASCIIDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// CompareOMLXSemver compares two parsed SemVer 2.0.0 values, returning -1 if
// a < b, 0 if a == b, and +1 if a > b. Normal releases outrank prereleases of
// the same MAJOR.MINOR.PATCH (e.g. 0.8.6-rc1 < 0.8.6).
func CompareOMLXSemver(a, b OMLXSemver) int {
	if a.Major != b.Major {
		if a.Major < b.Major {
			return -1
		}
		return 1
	}
	if a.Minor != b.Minor {
		if a.Minor < b.Minor {
			return -1
		}
		return 1
	}
	if a.Patch != b.Patch {
		if a.Patch < b.Patch {
			return -1
		}
		return 1
	}
	if a.Prerelease == b.Prerelease {
		return 0
	}
	if a.Prerelease == "" {
		return 1
	}
	if b.Prerelease == "" {
		return -1
	}
	aParts := strings.Split(a.Prerelease, ".")
	bParts := strings.Split(b.Prerelease, ".")
	limit := min(len(aParts), len(bParts))
	for i := 0; i < limit; i++ {
		ap, bp := aParts[i], bParts[i]
		if ap == bp {
			continue
		}
		aNum := allASCIIDigits(ap)
		bNum := allASCIIDigits(bp)
		switch {
		case aNum && bNum:
			ai, errA := strconv.Atoi(ap)
			bi, errB := strconv.Atoi(bp)
			if errA == nil && errB == nil && ai != bi {
				if ai < bi {
					return -1
				}
				return 1
			}
		case aNum && !bNum:
			return -1
		case !aNum && bNum:
			return 1
		default:
			if ap < bp {
				return -1
			}
			return 1
		}
	}
	if len(aParts) < len(bParts) {
		return -1
	}
	if len(aParts) > len(bParts) {
		return 1
	}
	return 0
}

// IsOMLXSecurityVulnerableVersion reports whether raw parses as a valid SemVer
// strictly below 0.8.6 (missing the 5 oMLX v0.8.6 security fixes).
func IsOMLXSecurityVulnerableVersion(raw string) (bool, string) {
	parsed, ok := ParseOMLXSemver(raw)
	if !ok {
		return false, ""
	}
	minSafe := OMLXSemver{Major: 0, Minor: 8, Patch: 6}
	return CompareOMLXSemver(parsed, minSafe) < 0, parsed.String()
}

func isOMLXEngineKind(kind string) bool {
	return kind == EngineKindOMLXManaged || kind == EngineKindOMLXAttached
}

func resolveHostPlatformArch(in EvalInput) (platform, arch string) {
	platform = strings.ToLower(strings.TrimSpace(in.Host.HostPlatform))
	arch = strings.ToLower(strings.TrimSpace(in.Host.HostArch))
	if platform == "" || arch == "" {
		parts := strings.Split(strings.ToLower(strings.TrimSpace(in.HardwareFingerprint)), "-")
		if len(parts) >= 2 {
			if platform == "" {
				platform = parts[0]
			}
			if arch == "" {
				arch = parts[1]
			}
		}
	}
	switch platform {
	case "macos", "osx":
		platform = "darwin"
	}
	switch arch {
	case "aarch64":
		arch = "arm64"
	case "x86_64", "x64":
		arch = "amd64"
	}
	return platform, arch
}

func evalOMLXSecurityVersion(in EvalInput) (plannedFinding, bool) {
	platform, _ := resolveHostPlatformArch(in)
	if platform != "darwin" || !isOMLXEngineKind(in.EngineKind) || !in.Host.OMLXRuntimeActive {
		return plannedFinding{}, false
	}
	vulnerable, normalized := IsOMLXSecurityVulnerableVersion(in.Host.OMLXVersion)
	if !vulnerable {
		return plannedFinding{}, false
	}
	parsedCur, _ := ParseOMLXSemver(normalized)
	recommended := OMLXRecommendedVersion
	var updateAvailable bool
	if latest, ok := ParseOMLXSemver(in.Host.OMLXLatestVersion); ok {
		updateAvailable = CompareOMLXSemver(parsedCur, latest) < 0
		recVer, _ := ParseOMLXSemver(OMLXRecommendedVersion)
		if CompareOMLXSemver(latest, recVer) > 0 {
			recommended = latest.String()
		}
	} else {
		updateAvailable = in.Host.OMLXUpdateAvailable
	}
	releaseURL := OMLXOfficialReleasesURL
	if sanitized := SanitizeOfficialOMLXReleaseURL(in.Host.OMLXReleaseURL); sanitized != "" {
		releaseURL = sanitized
	}
	modelID := nonEmpty(in.ActiveModel.ModelID, "omlx")
	thFixes := float64(omlxSecurityFixesMissingIn085)
	return plannedFinding{
		finding: Finding{
			RuleID:          RuleOMLXSecurityVersion,
			Severity:        FindingSeverityCritical,
			Confidence:      ConfidenceHigh,
			ImpactCategory:  ImpactStability,
			ModelID:         modelID,
			Engine:          in.EngineKind,
			EvidenceRuleIDs: []string{RuleOMLXSecurityVersion},
			BottleneckCode:  RuleOMLXSecurityVersion,
			ActionKind:      ActionKindManualGuide,
			Writable:        false,
			RiskLevel:       RiskHigh,
			ApplyPolicy:     ApplyPolicyConfirmRequired,
			AutoRollbackGuard: AutoRollbackGuard{
				WindowSec:                 3600,
				MinTurns:                  5,
				MaxErrorRateDeltaPct:      8.0,
				MaxDecodeTokSDropPct:      20.0,
				MaxTTFTMsIncreasePct:      35.0,
				MaxNewOOMStepdowns:        2,
				MaxUserCancelRateDeltaPct: 10.0,
			},
			EvidenceMetrics: []EvidenceMetric{
				{Key: "security_fixes_missing", Value: float64(omlxSecurityFixesMissingIn085), Unit: "count", Threshold: &thFixes},
				{Key: "omlx_version_minor", Value: float64(parsedCur.Minor), Unit: "version"},
				{Key: "omlx_version_patch", Value: float64(parsedCur.Patch), Unit: "version"},
			},
			ParamDiffs: []ParamDiff{{
				KnobKey:     KnobExternalOMLXUpgradeVersion,
				Layer:       LayerExternal,
				BeforeValue: normalized,
				AfterValue:  ">=" + recommended,
			}},
			ManualCommands: []ManualCommand{
				{
					Engine:    in.EngineKind,
					LabelCode: "local_health.manual.omlx_upgrade_dmg",
					Command:   releaseURL,
					Kind:      ManualCommandKindUIInstruction,
				},
				{
					Engine:    in.EngineKind,
					LabelCode: "local_health.manual.omlx_upgrade_brew",
					Command:   OMLXRecommendedUpgradeBrewCmd,
					Kind:      ManualCommandKindShell,
				},
				{
					Engine:    in.EngineKind,
					LabelCode: "local_health.manual.omlx_upgrade_cli",
					Command:   OMLXRecommendedUpgradeCLICmd,
					Kind:      ManualCommandKindShell,
				},
			},
			BenefitCode: "local_health.benefit.omlx_security_upgrade",
			BenefitParams: map[string]any{
				"current_version":     normalized,
				"min_safe_version":    OMLXMinSafeVersion,
				"recommended_version": recommended,
				"security_fix_count":  omlxSecurityFixesMissingIn085,
				"security_fixes": []string{
					"unauthenticated_admin_key_takeover",
					"vlm_template_sandbox_escapes_x6",
					"trace_log_admin_key_leak",
				},
				"download_url":     releaseURL,
				"brew_command":     OMLXRecommendedUpgradeBrewCmd,
				"update_available": updateAvailable,
				"summary":          omlxSecuritySummaryDescription,
			},
			CostCode:   "local_health.cost.manual_engine_restart",
			CostParams: map[string]any{"engine": "omlx", "recommended_version": recommended},
		},
		primaryMetric: float64(omlxSecurityFixesMissingIn085),
	}, true
}

func evalOMLXMissingNativeKernels(in EvalInput) (plannedFinding, bool) {
	platform, arch := resolveHostPlatformArch(in)
	if platform != "darwin" || arch != "arm64" || !isOMLXEngineKind(in.EngineKind) || !in.Host.OMLXRuntimeActive {
		return plannedFinding{}, false
	}
	// Strictly require explicit presence of custom_kernels in /api/status so
	// older oMLX builds that omit the field never produce false alarms.
	if !in.Host.OMLXCustomKernelsReported || in.Host.OMLXCustomKernelsAvailable > 0 {
		return plannedFinding{}, false
	}
	modelID := nonEmpty(in.ActiveModel.ModelID, "omlx")
	thKernels := 1.0
	return plannedFinding{
		finding: Finding{
			RuleID:            RuleOMLXMissingNativeKernels,
			Severity:          FindingSeverityAdvisory,
			Confidence:        ConfidenceHigh,
			ImpactCategory:    ImpactLatency,
			ModelID:           modelID,
			Engine:            in.EngineKind,
			EvidenceRuleIDs:   []string{RuleOMLXMissingNativeKernels},
			BottleneckCode:    RuleOMLXMissingNativeKernels,
			ActionKind:        ActionKindManualGuide,
			Writable:          false,
			RiskLevel:         RiskLow,
			ApplyPolicy:       ApplyPolicyConfirmRequired,
			AutoRollbackGuard: defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics: []EvidenceMetric{
				{Key: "omlx_custom_kernels_available", Value: 0, Unit: "count", Threshold: &thKernels},
			},
			ParamDiffs: []ParamDiff{{
				KnobKey:     KnobExternalOMLXNativeKernels,
				Layer:       LayerExternal,
				BeforeValue: "0",
				AfterValue:  "enabled",
			}},
			ManualCommands: []ManualCommand{
				{
					Engine:    in.EngineKind,
					LabelCode: "local_health.manual.omlx_install_dmg",
					Command:   OMLXOfficialReleasesURL,
					Kind:      ManualCommandKindUIInstruction,
				},
				{
					Engine:    in.EngineKind,
					LabelCode: "local_health.manual.omlx_build_custom_kernel",
					Command:   OMLXCustomKernelInstallCLICmd,
					Kind:      ManualCommandKindShell,
				},
			},
			BenefitCode: "local_health.benefit.omlx_enable_native_kernels",
			BenefitParams: map[string]any{
				"custom_kernels_available": 0,
				"download_url":             OMLXOfficialReleasesURL,
				"build_flag":               "--with-custom-kernel",
			},
			CostCode:   "local_health.cost.manual_engine_restart",
			CostParams: map[string]any{"engine": "omlx"},
		},
		primaryMetric: 1.0,
	}, true
}

func evalOMLXRecommendKVAffine8(in EvalInput) (plannedFinding, bool) {
	platform, _ := resolveHostPlatformArch(in)
	if platform != "darwin" || !isManagedOMLX(in.EngineKind) || !in.Host.OMLXRuntimeActive {
		return plannedFinding{}, false
	}
	if in.Host.TotalMemoryGB <= 0 || in.Host.TotalMemoryGB > omlxMaxMemoryGBForAffine8Rec {
		return plannedFinding{}, false
	}
	modelID := strings.TrimSpace(in.ActiveModel.ModelID)
	if modelID == "" {
		return plannedFinding{}, false
	}
	curKV := in.Host.OMLXKVCacheCompression
	if curKV == "affine8" || curKV == "affine4" {
		return plannedFinding{}, false
	}

	oomCount := max(in.Window24h.Metrics.OOMStepdownCount, in.Window7d.Metrics.OOMStepdownCount)
	hasOOM := oomCount >= 1 || in.Window24h.ForcedOvercommit >= 1
	pressure := strings.ToLower(strings.TrimSpace(in.Host.MemoryPressure))
	highPressure := pressure == "warn" || pressure == "warning" || pressure == "high" || pressure == "critical" ||
		in.Window7d.MemPressureHours >= 2 || in.Host.SwapMB >= 4096
	if !hasOOM && !highPressure {
		return plannedFinding{}, false
	}

	// Retain exact prior persisted value ("" when unset vs "off" when explicitly
	// "off") so Saga rollback restores the exact original preset state.
	beforeKV := curKV
	knobKey := KnobOMLXKVCacheCompressionPrefix + modelID
	diffs := []ParamDiff{{
		KnobKey:     knobKey,
		Layer:       LayerDaemon,
		TargetID:    ptrString(modelID),
		BeforeValue: beforeKV,
		AfterValue:  "affine8",
	}}
	steps := []MutationStep{{
		KnobKey:     knobKey,
		Layer:       LayerDaemon,
		TargetID:    modelID,
		BeforeValue: beforeKV,
		AfterValue:  "affine8",
		Payload: map[string]any{
			"model_id":             modelID,
			"kv_cache_compression": "affine8",
		},
	}}

	thMemGB := omlxMaxMemoryGBForAffine8Rec
	metrics := []EvidenceMetric{
		{Key: "host_total_memory_gb", Value: round1(in.Host.TotalMemoryGB), Unit: "GB", Threshold: &thMemGB},
		{Key: "oom_stepdown_count", Value: float64(oomCount), Unit: "count"},
		{Key: "mem_pressure_hours", Value: float64(in.Window7d.MemPressureHours), Unit: "h"},
	}
	primaryMetric := max(float64(oomCount)*10.0, float64(in.Window7d.MemPressureHours), in.Host.SwapMB/1024.0, 1.0)
	return plannedFinding{
		finding: Finding{
			RuleID:             RuleOMLXRecommendKVAffine8,
			Severity:           FindingSeverityAdvisory,
			Confidence:         ConfidenceHigh,
			ImpactCategory:     ImpactMemory,
			ModelID:            modelID,
			Engine:             in.EngineKind,
			EvidenceRuleIDs:    []string{RuleOMLXRecommendKVAffine8},
			BottleneckCode:     "omlx_kv_memory_pressure",
			ActionKind:         ActionKindApplyTuning,
			Writable:           true,
			RequiresReload:     true,
			EstimatedReloadSec: 12,
			RiskLevel:          RiskLow,
			ApplyPolicy:        ApplyPolicyConfirmRequired,
			AutoRollbackGuard:  defaultAutoRollbackGuard(172800, 15),
			EvidenceMetrics:    metrics,
			SparklinePoints:    in.Window7d.HourlyDecodeSeries,
			ParamDiffs:         diffs,
			BenefitCode:        "local_health.benefit.enable_kv_cache_compression",
			BenefitParams: map[string]any{
				"model":           modelID,
				"mode":            "affine8",
				"total_memory_gb": round1(in.Host.TotalMemoryGB),
				"oom_count":       oomCount,
			},
			CostCode: "local_health.cost.kv_compression_reload_and_prefix_cache",
			CostParams: map[string]any{
				"model":                           modelID,
				"invalidates_legacy_prefix_cache": true,
			},
		},
		steps:         steps,
		primaryMetric: primaryMetric,
	}, true
}
