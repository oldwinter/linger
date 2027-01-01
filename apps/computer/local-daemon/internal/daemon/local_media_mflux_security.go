package daemon

import (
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
	return 0, "", false
}
