package daemon

import (
	"context"
	"errors"
	"net/http"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

func applyMFluxSecurityStatusToPayload(payload map[string]any, mf multimodal.MFluxStatus) {
	if payload == nil {
		return
	}
	if mf.MFluxVersion != "" {
		payload["mflux_version"] = mf.MFluxVersion
	}
	if mf.PythonVersion != "" {
		payload["python_version"] = mf.PythonVersion
	}
	if mf.PillowVersion != "" {
		payload["pillow_version"] = mf.PillowVersion
	}
	if mf.MFluxV025Capable != nil {
		payload["mflux_v025_capable"] = *mf.MFluxV025Capable
	}
	if mf.PillowVulnerable != nil {
		payload["pillow_vulnerable"] = *mf.PillowVulnerable
	}
	if mf.SecurityFloorOK != nil {
		payload["security_floor_ok"] = *mf.SecurityFloorOK
	}
	if mf.SecurityFloorReason != "" {
		payload["security_floor_reason"] = mf.SecurityFloorReason
	}
	if len(mf.SecurityAdvisories) > 0 {
		payload["security_advisories"] = mf.SecurityAdvisories
	}
	if mf.SecurityRemediation != "" {
		payload["security_remediation"] = mf.SecurityRemediation
	}
	if mf.Capabilities != nil {
		payload["mflux_capabilities"] = mf.Capabilities
	}
}

func classifyMFluxSecurityError(err error) (int, string, bool) {
	if errors.Is(err, multimodal.ErrMFluxSecurityFloorBlocked) {
		return http.StatusServiceUnavailable, multimodal.CodeImageSecurityFloorBlocked, true
	}
	if errors.Is(err, multimodal.ErrMFluxOfflineCacheMiss) {
		return http.StatusServiceUnavailable, multimodal.CodeImageOfflineCacheMiss, true
	}
	if errors.Is(err, multimodal.ErrMFluxVersionUnsupported) {
		return http.StatusServiceUnavailable, multimodal.CodeImageVersionUnsupported, true
	}
	return 0, "", false
}

// ImageAvailabilityContext reports lightweight mflux binary/attachment
// availability for presetID (or all presets when empty) without launching
// local Python runtime probes.
func (s *LocalMediaService) ImageAvailabilityContext(ctx context.Context, presetID string) multimodal.MFluxStatus {
	if s == nil || s.mflux == nil {
		return multimodal.MFluxStatus{
			Installed:      false,
			InstallHint:    multimodal.MFluxInstallHint,
			IdleTTLSeconds: int(multimodal.DefaultMFluxIdleTTL.Seconds()),
			Presets:        multimodal.BuiltinImagePresets(),
		}
	}
	return s.mflux.AvailabilityContext(ctx, presetID)
}

// ImageStatusForGatewayContext reports mflux availability and generation-mode
// security-floor status for presetID (or all presets when empty), propagating
// ctx so runtime probes stop immediately when the caller cancels.
func (s *LocalMediaService) ImageStatusForGatewayContext(ctx context.Context, presetID string) multimodal.MFluxStatus {
	if s == nil || s.mflux == nil {
		return multimodal.MFluxStatus{
			Installed:      false,
			InstallHint:    multimodal.MFluxInstallHint,
			IdleTTLSeconds: int(multimodal.DefaultMFluxIdleTTL.Seconds()),
			Presets:        multimodal.BuiltinImagePresets(),
		}
	}
	return s.mflux.StatusForGatewayContext(ctx, presetID)
}
