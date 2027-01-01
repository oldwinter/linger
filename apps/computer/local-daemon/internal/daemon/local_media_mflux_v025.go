package daemon

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

func applyMFluxCapabilitiesToStatusPayload(payload map[string]any, mf multimodal.MFluxStatus) {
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
	if mf.PillowVulnerable != nil {
		payload["pillow_vulnerable"] = *mf.PillowVulnerable
	}
	if mf.SecurityFloorOK != nil {
		payload["security_floor_ok"] = *mf.SecurityFloorOK
	}
	if len(mf.SecurityAdvisories) > 0 {
		payload["security_advisories"] = mf.SecurityAdvisories
	}
	if mf.SecurityRemediation != "" {
		payload["security_remediation"] = mf.SecurityRemediation
	}
	if mf.PrequantizedSupported != nil {
		payload["prequantized_supported"] = *mf.PrequantizedSupported
	}
	if mf.RecommendedQuantTier != "" {
		payload["recommended_quant_tier"] = mf.RecommendedQuantTier
	}
	if mf.SmallTextEncoderDefault != nil {
		payload["small_text_encoder_default"] = *mf.SmallTextEncoderDefault
	}
	if len(mf.SupportedFrontierModels) > 0 {
		payload["supported_frontier_models"] = mf.SupportedFrontierModels
	}
	if mf.Capabilities != nil {
		payload["mflux_capabilities"] = mf.Capabilities
	}
}

func applyMFluxResultMetadataToJobRecord(record *LocalMediaJobRecord, res multimodal.ImageGenerateResult) {
	if record == nil {
		return
	}
	record.Quantization = res.Quantization
	record.QuantizationClamped = res.QuantizationClamped
	record.QuantizationWarning = res.QuantizationWarning
	record.PrequantizedFastPath = res.PrequantizedFastPath
	record.ResolvedRepoID = res.ResolvedRepoID
	record.SmallTextEncoder = res.SmallTextEncoder
}

func parseMFluxMultipartOptionField(req *multimodal.ImageGenerateRequest, name, val string) error {
	switch name {
	case "quantization":
		req.Quantization = val
	case "small_text_encoder":
		if val != "" {
			v, convErr := strconv.ParseBool(val)
			if convErr != nil {
				return errors.New("small_text_encoder must be a boolean")
			}
			req.SmallTextEncoder = &v
		}
	}
	return nil
}

func classifyMFluxSecurityError(err error) (int, string, bool) {
	var floorErr *multimodal.MFluxSecurityFloorError
	if errors.As(err, &floorErr) && floorErr.Code != "" {
		return http.StatusServiceUnavailable, floorErr.Code, true
	}
	switch {
	case errors.Is(err, multimodal.ErrMFluxPillowVulnerable):
		return http.StatusServiceUnavailable, multimodal.CodeMFluxPillowVulnerable, true
	case errors.Is(err, multimodal.ErrMFluxPythonTooOld):
		return http.StatusServiceUnavailable, multimodal.CodeMFluxPythonTooOld, true
	case errors.Is(err, multimodal.ErrMFluxSecurityFloorBlocked):
		return http.StatusServiceUnavailable, multimodal.CodeMFluxSecurityFloorBlocked, true
	case errors.Is(err, multimodal.ErrMFluxVersionUnsupported):
		return http.StatusServiceUnavailable, multimodal.CodeMFluxVersionUnsupported, true
	case errors.Is(err, multimodal.ErrMFluxSmallTextEncoderMissing):
		return http.StatusServiceUnavailable, multimodal.CodeMFluxSmallTextEncoderMissing, true
	default:
		return 0, "", false
	}
}
