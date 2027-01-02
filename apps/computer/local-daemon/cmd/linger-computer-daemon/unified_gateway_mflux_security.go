package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
)

func isImagePresetSecurityBlocked(st multimodal.MFluxStatus, presetID string) bool {
	if st.Attached {
		return false
	}
	if st.Capabilities != nil {
		if pc, ok := st.Capabilities.PresetCapabilities[presetID]; ok {
			return pc.SecurityFloorOK != nil && !*pc.SecurityFloorOK
		}
	}
	return st.SecurityFloorOK != nil && !*st.SecurityFloorOK
}

func buildImageSecurityFloorInfo(st multimodal.MFluxStatus, presetID string) *unifiedgateway.ImageSecurityFloorInfo {
	if st.Attached {
		return nil
	}
	var (
		hasCap  bool
		pc      multimodal.MFluxPresetCapability
		floorOK *bool
		reason  string
	)
	if st.Capabilities != nil {
		pc, hasCap = st.Capabilities.PresetCapabilities[presetID]
	}
	if hasCap {
		floorOK = pc.SecurityFloorOK
		reason = pc.SecurityFloorReason
	} else {
		floorOK = st.SecurityFloorOK
		reason = st.SecurityFloorReason
	}
	if floorOK == nil {
		return nil
	}
	okVal := *floorOK
	info := &unifiedgateway.ImageSecurityFloorInfo{
		SecurityFloorOK:     &okVal,
		SecurityFloorReason: reason,
	}
	if hasCap {
		info.MFluxVersion = pc.MFluxVersion
		info.PythonVersion = pc.PythonVersion
		info.PillowVersion = pc.PillowVersion
		if pc.MFluxV025Capable != nil {
			v := *pc.MFluxV025Capable
			info.MFluxV025Capable = &v
		}
	} else {
		info.MFluxVersion = st.MFluxVersion
		info.PythonVersion = st.PythonVersion
		info.PillowVersion = st.PillowVersion
		if st.MFluxV025Capable != nil {
			v := *st.MFluxV025Capable
			info.MFluxV025Capable = &v
		}
	}

	requireVerified := !okVal || reason != ""
	eval := multimodal.EvaluateMFluxSecurityFloor(multimodal.MFluxRuntimeProbe{
		MFluxVersion:  info.MFluxVersion,
		PythonVersion: info.PythonVersion,
		PillowVersion: info.PillowVersion,
	}, requireVerified)
	if info.PillowVersion != "" {
		vuln := eval.PillowVulnerable
		info.PillowVulnerable = &vuln
	}
	if !okVal {
		if len(eval.Advisories) > 0 {
			info.SecurityAdvisories = eval.Advisories
			info.SecurityRemediation = eval.Remediation
		} else {
			fallback := multimodal.EvaluateMFluxSecurityFloor(multimodal.MFluxRuntimeProbe{}, true)
			info.SecurityAdvisories = fallback.Advisories
			info.SecurityRemediation = fallback.Remediation
		}
	}
	return info
}

func buildImageModelFeatures(st multimodal.MFluxStatus, preset multimodal.ImagePreset) *unifiedgateway.ImageModelFeatures {
	feat := &unifiedgateway.ImageModelFeatures{
		PrequantQuantBits:         preset.PrequantQuantBits,
		RecommendedQuantBits:      preset.RecommendedQuantBits,
		PrequantRepo:              preset.PrequantRepo,
		SupportsSmallTextEncoder:  preset.SupportsSmallTextEncoder,
		SmallTextEncoderActive:    preset.SmallTextEncoderActive,
		SmallTextEncoderSavingsGB: preset.SmallTextEncoderSavingsGB,
		DefaultSteps:              preset.DefaultSteps,
		NoVAE:                     preset.NoVAE,
		CachePreflightSource:      preset.CachePreflightSource,
	}
	if preset.OfflineCacheReady != nil {
		v := *preset.OfflineCacheReady
		feat.OfflineCacheReady = &v
	}
	if st.Capabilities != nil {
		if pc, ok := st.Capabilities.PresetCapabilities[preset.ID]; ok {
			if pc.PrequantQuantBits > 0 {
				feat.PrequantQuantBits = pc.PrequantQuantBits
			}
			if pc.RecommendedQuantBits > 0 {
				feat.RecommendedQuantBits = pc.RecommendedQuantBits
			}
			if pc.PrequantRepo != "" {
				feat.PrequantRepo = pc.PrequantRepo
			}
			if pc.SupportsSmallTextEncoder {
				feat.SupportsSmallTextEncoder = true
				feat.SmallTextEncoderActive = pc.SmallTextEncoderActive
				if pc.SmallTextEncoderSavingsGB > 0 {
					feat.SmallTextEncoderSavingsGB = pc.SmallTextEncoderSavingsGB
				}
			}
			if pc.DefaultSteps > 0 {
				feat.DefaultSteps = pc.DefaultSteps
			}
			if pc.NoVAE {
				feat.NoVAE = true
			}
			if pc.OfflineCacheReady != nil {
				v := *pc.OfflineCacheReady
				feat.OfflineCacheReady = &v
			}
			if pc.CachePreflightSource != "" {
				feat.CachePreflightSource = pc.CachePreflightSource
			}
		}
	}
	return feat
}

// ResolveImageModels implements unifiedgateway.ImageModelResolver so routing
// checks avoid launching live Python runtime probes while /v1/models and
// /v1/models/{id} propagate ctx and surface additive Track B floor telemetry.
func (a *imageGatewayAdapter) ResolveImageModels(ctx context.Context, requestedID string, includeStatus bool) []unifiedgateway.ModelInfo {
	if a == nil || a.media == nil {
		return nil
	}
	if ctx != nil && ctx.Err() != nil {
		return nil
	}
	var st multimodal.MFluxStatus
	if includeStatus {
		st = a.media.ImageStatusForGatewayContext(ctx, requestedID)
	} else {
		st = a.media.ImageAvailabilityContext(ctx, requestedID)
	}
	if ctx != nil && ctx.Err() != nil {
		return nil
	}
	out := make([]unifiedgateway.ModelInfo, 0, len(st.Presets))
	for _, preset := range st.Presets {
		installed := st.Attached || st.PresetAvailability[preset.ID]
		if !installed {
			continue
		}
		state := "idle"
		var vram uint64
		if includeStatus && isImagePresetSecurityBlocked(st, preset.ID) {
			state = "failed"
		} else if st.Running && (st.ActiveModel == preset.ID || st.Attached) {
			state = "loaded"
			vram = preset.EstimatedPeakBytes
		}
		var floorInfo *unifiedgateway.ImageSecurityFloorInfo
		var modelFeatures *unifiedgateway.ImageModelFeatures
		if includeStatus {
			floorInfo = buildImageSecurityFloorInfo(st, preset.ID)
			modelFeatures = buildImageModelFeatures(st, preset)
		}
		out = append(out, unifiedgateway.ModelInfo{
			ID:                 preset.ID,
			Name:               preset.Name,
			Kind:               unifiedgateway.ModelKindImageGeneration,
			Capabilities:       []string{unifiedgateway.CapabilityImageGeneration},
			State:              state,
			Engine:             "mflux",
			SizeBytes:          preset.EstimatedDiskBytes,
			VRAMBytes:          vram,
			MaxConcurrency:     1,
			Installed:          true,
			ImageSecurityFloor: floorInfo,
			ImageModelFeatures: modelFeatures,
		})
	}
	return out
}

func mapMFluxOfflineCacheMissGatewayErr(err error) *unifiedgateway.GatewayError {
	var missErr *multimodal.MFluxOfflineCacheMissError
	msg := "Local image model weights are not cached locally for offline execution."
	if errors.As(err, &missErr) && missErr != nil {
		if missErr.SmallTextEncoderMissing {
			msg = fmt.Sprintf("Local image generation is blocked offline: small text encoder for %s is not cached locally.", missErr.PresetID)
		} else if missErr.PresetID != "" {
			msg = fmt.Sprintf("Local image generation is blocked offline: weights for %s are not cached locally.", missErr.PresetID)
		}
	}
	return &unifiedgateway.GatewayError{
		Code:    multimodal.CodeImageOfflineCacheMiss,
		Message: msg,
		Status:  http.StatusServiceUnavailable,
	}
}

func mapMFluxVersionUnsupportedGatewayErr(err error) *unifiedgateway.GatewayError {
	var verErr *multimodal.MFluxVersionUnsupportedError
	msg := fmt.Sprintf("Local image model requires mflux >= %s. Upgrade with %s and %s.",
		multimodal.MinMFluxV025Version, multimodal.MFluxRecommendedPackageSpec, multimodal.MFluxRecommendedPillowSpec)
	if errors.As(err, &verErr) && verErr != nil && verErr.PresetID != "" {
		msg = fmt.Sprintf("Local image model %s requires mflux >= %s. Upgrade with %s and %s.",
			verErr.PresetID, verErr.MinimumVersion, multimodal.MFluxRecommendedPackageSpec, multimodal.MFluxRecommendedPillowSpec)
	}
	return &unifiedgateway.GatewayError{
		Code:    multimodal.CodeImageVersionUnsupported,
		Message: msg,
		Status:  http.StatusServiceUnavailable,
	}
}

func mapMFluxSecurityFloorGatewayErr(err error) *unifiedgateway.GatewayError {
	var floorErr *multimodal.MFluxSecurityFloorError
	hasTyped := errors.As(err, &floorErr) && floorErr != nil
	detVer := ""
	if hasTyped && floorErr.DetectedVersion != "" {
		if parsed, ok := multimodal.ParseMFluxVersion(floorErr.DetectedVersion); ok {
			detVer = parsed.Raw
		}
	}
	var msg string
	switch {
	case errors.Is(err, multimodal.ErrMFluxPillowVulnerable) || (hasTyped && floorErr.Reason == multimodal.ReasonMFluxPillowVulnerable):
		if detVer != "" {
			msg = fmt.Sprintf(
				"Local image generation is blocked: detected Pillow %s is vulnerable to %s (requires >= %s). Upgrade mflux with %s and %s.",
				detVer, multimodal.MFluxPillowAdvisoryID, multimodal.MinMFluxPillowVersion,
				multimodal.MFluxRecommendedPackageSpec, multimodal.MFluxRecommendedPillowSpec,
			)
		} else {
			msg = fmt.Sprintf(
				"Local image generation is blocked: Pillow runtime is vulnerable to %s (requires >= %s). Upgrade mflux with %s and %s.",
				multimodal.MFluxPillowAdvisoryID, multimodal.MinMFluxPillowVersion,
				multimodal.MFluxRecommendedPackageSpec, multimodal.MFluxRecommendedPillowSpec,
			)
		}
	case errors.Is(err, multimodal.ErrMFluxPythonTooOld) || (hasTyped && floorErr.Reason == multimodal.ReasonMFluxPythonTooOld):
		if detVer != "" {
			msg = fmt.Sprintf(
				"Local image generation is blocked: detected Python %s is below the minimum floor (%s). Reinstall mflux with Python %s.",
				detVer, multimodal.MinMFluxPythonVersion, multimodal.MFluxRecommendedPythonSpec,
			)
		} else {
			msg = fmt.Sprintf(
				"Local image generation is blocked: Python runtime is below the minimum floor (%s). Reinstall mflux with Python %s.",
				multimodal.MinMFluxPythonVersion, multimodal.MFluxRecommendedPythonSpec,
			)
		}
	default:
		msg = fmt.Sprintf(
			"Local image generation is blocked: unable to verify mflux Python >= %s and Pillow >= %s security floor. Reinstall with %s and %s.",
			multimodal.MinMFluxPythonVersion, multimodal.MinMFluxPillowVersion,
			multimodal.MFluxRecommendedPackageSpec, multimodal.MFluxRecommendedPillowSpec,
		)
	}
	return &unifiedgateway.GatewayError{
		Code:    multimodal.CodeImageSecurityFloorBlocked,
		Message: msg,
		Status:  http.StatusServiceUnavailable,
	}
}
