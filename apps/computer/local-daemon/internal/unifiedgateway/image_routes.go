package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

const (
	// maxImageGenerationRequestBytes bounds POST /v1/images/generations JSON payloads.
	maxImageGenerationRequestBytes = 64 << 10
	// maxImagePromptRunes bounds image generation prompts to prevent runaway input.
	maxImagePromptRunes = 4000
	// maxImageGenerationCount caps images generated per API call.
	maxImageGenerationCount = 4
	// defaultImageGenerationTimeout bounds one local image generation call.
	defaultImageGenerationTimeout = 5 * time.Minute
	// maxImageGenerationTotalTimeout caps batch (n=4) generation duration.
	maxImageGenerationTotalTimeout = 15 * time.Minute
	// maxImageAuxFieldRunes caps optional metadata fields (quality/style/user).
	maxImageAuxFieldRunes = 128
)

type imageSizeSpec struct {
	width  int
	height int
}

// allowedImageSizes restricts pixel dimensions to safe, OOM-resistant presets
// aligned with 24 GiB Apple Silicon unified memory ceilings.
var allowedImageSizes = map[string]imageSizeSpec{
	"256x256":   {width: 256, height: 256},
	"512x512":   {width: 512, height: 512},
	"768x768":   {width: 768, height: 768},
	"1024x1024": {width: 1024, height: 1024},
	"1024x768":  {width: 1024, height: 768},
	"768x1024":  {width: 768, height: 1024},
	"1024x576":  {width: 1024, height: 576},
	"576x1024":  {width: 576, height: 1024},
}

func parseAllowedImageSize(raw string) (width, height int, err error) {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" {
		return 1024, 1024, nil
	}
	spec, ok := allowedImageSizes[trimmed]
	if !ok {
		return 0, 0, errors.New("field 'size' must be one of 256x256, 512x512, 768x768, 1024x1024, 1024x768, 768x1024, 1024x576, or 576x1024")
	}
	return spec.width, spec.height, nil
}

// handleImagesGenerations implements OpenAI-compatible POST /v1/images/generations
// backed strictly by the host's local image generation engine (mflux / LocalMediaService).
//
// Security and privacy invariants:
//   - Strict JSON object validation (rejects duplicate keys, unknown fields, and non-canonical reserved casing).
//   - Accepts ONLY response_format "b64_json" (explicitly rejects "url" so zero external storage is ever needed).
//   - Enforces model exposure, image_generation capability, and exclusive concurrency slot locking.
//   - Never writes or logs prompt content in metrics, errors, or networkactivity.
func (s *Service) handleImagesGenerations(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	cw := newCountingResponseWriter(w, s.clientWriteTimeout, nil)

	if r.Context().Err() != nil {
		s.recordRequestMetric(started, "image_generation", "cancelled", boundary, 499, 0, 0, 0, 0, cw.written, "cancelled")
		return
	}

	if s.images == nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "service_unavailable", "image_generation_unavailable", "Local image generation engine is unavailable on this computer.")
		s.recordRequestMetric(started, "image_generation", "unavailable", boundary, http.StatusServiceUnavailable, 0, 0, 0, 0, cw.written, "failed")
		return
	}

	rawBody, err := readBoundedJSONObjectBodyWithDeadline(cw, r, maxImageGenerationRequestBytes, s.clientReadTimeout)
	if err != nil {
		if errors.Is(err, errPayloadTooLarge) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Image generation request body exceeds maximum allowed size.")
			s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusRequestEntityTooLarge, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}
	reqBytes := int64(len(rawBody))
	if err := validateStrictUpstreamJSONObject(rawBody); err != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body contains malformed or duplicate JSON keys.")
		s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	var rawMap map[string]any
	if err := json.Unmarshal(rawBody, &rawMap); err != nil || rawMap == nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if err := rejectNonCanonicalReservedKeys(rawMap, "model", "prompt", "n", "size", "response_format", "quality", "style", "user"); err != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_request", "Request body contains non-canonical reserved JSON keys.")
		s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	var req struct {
		Model          string `json:"model"`
		Prompt         string `json:"prompt"`
		N              *int   `json:"n,omitempty"`
		Size           string `json:"size,omitempty"`
		ResponseFormat string `json:"response_format,omitempty"`
		Quality        string `json:"quality,omitempty"`
		Style          string `json:"style,omitempty"`
		User           string `json:"user,omitempty"`
	}
	dec := json.NewDecoder(bytes.NewReader(rawBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_request", "Invalid image generation request payload.")
		s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	prompt := strings.TrimSpace(req.Prompt)
	if prompt == "" {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_prompt", "Field 'prompt' is required and must be non-empty.")
		s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if !utf8.ValidString(prompt) || utf8.RuneCountInString(prompt) > maxImagePromptRunes {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_prompt", fmt.Sprintf("Field 'prompt' must be valid UTF-8 of at most %d characters.", maxImagePromptRunes))
		s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	n := 1
	if req.N != nil {
		if *req.N < 1 || *req.N > maxImageGenerationCount {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_n", fmt.Sprintf("Field 'n' must be an integer between 1 and %d.", maxImageGenerationCount))
			s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		n = *req.N
	}

	width, height, sizeErr := parseAllowedImageSize(req.Size)
	if sizeErr != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_size", sizeErr.Error())
		s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	respFormat := strings.ToLower(strings.TrimSpace(req.ResponseFormat))
	if respFormat == "" {
		respFormat = "b64_json"
	}
	if respFormat != "b64_json" {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "unsupported_response_format", "Only response_format 'b64_json' is supported by the local unified gateway; external URL storage is disabled.")
		s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if utf8.RuneCountInString(req.Quality) > maxImageAuxFieldRunes ||
		utf8.RuneCountInString(req.Style) > maxImageAuxFieldRunes ||
		utf8.RuneCountInString(req.User) > maxImageAuxFieldRunes {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_request", "Optional metadata field exceeds maximum allowed length.")
		s.recordRequestMetric(started, "image_generation", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	prepared, prepErr := s.prepareAuxiliaryModel(r.Context(), req.Model, CapabilityImageGeneration)
	if prepErr != nil {
		var rErr *resolutionError
		if errors.As(prepErr, &rErr) {
			writeProtocolError(cw, protoOpenAIChat, rErr.Status, rErr.ErrType, rErr.Code, rErr.Message)
			s.recordRequestMetric(started, "image_generation", rErr.MetricTarget, boundary, rErr.Status, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if arbCode, _, isArb := localmodels.IsMemoryArbiterError(prepErr); isArb {
			writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", strings.ToLower(arbCode), localmodels.MemoryArbiterSafeMessage(arbCode))
			s.recordRequestMetric(started, "image_generation", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if r.Context().Err() != nil {
			s.recordRequestMetric(started, "image_generation", "cancelled", boundary, 499, 0, 0, 0, reqBytes, cw.written, "cancelled")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "api_error", "model_unavailable", "Local image generation model is temporarily unavailable.")
		s.recordRequestMetric(started, "image_generation", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	defer prepared.Release()
	model := prepared.Model

	perImageTimeout := s.imageGenerationTimeout
	if perImageTimeout <= 0 {
		perImageTimeout = defaultImageGenerationTimeout
	}
	totalTimeout := min(perImageTimeout*time.Duration(n), maxImageGenerationTotalTimeout)
	genCtx, cancelGen := context.WithTimeout(r.Context(), totalTimeout)
	defer cancelGen()

	out, genErr := s.images.GenerateImages(genCtx, ImageGenerateInput{
		ModelID:        model.ID,
		Prompt:         prompt,
		Width:          width,
		Height:         height,
		N:              n,
		ResponseFormat: respFormat,
	})
	if genErr != nil {
		if r.Context().Err() != nil {
			s.recordRequestMetric(started, "image_generation", model.ID, boundary, 499, 0, 0, 0, reqBytes, cw.written, "cancelled")
			return
		}
		if errors.Is(genErr, context.DeadlineExceeded) || genCtx.Err() != nil {
			writeProtocolError(cw, protoOpenAIChat, http.StatusGatewayTimeout, "timeout_error", "upstream_timeout", "Local image generation timed out.")
			s.recordRequestMetric(started, "image_generation", model.ID, boundary, http.StatusGatewayTimeout, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if arbCode, _, isArb := localmodels.IsMemoryArbiterError(genErr); isArb {
			writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", strings.ToLower(arbCode), localmodels.MemoryArbiterSafeMessage(arbCode))
			s.recordRequestMetric(started, "image_generation", model.ID, boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		var gErr *GatewayError
		if errors.As(genErr, &gErr) {
			if localmodels.IsMemoryArbiterRefusalCode(gErr.Code) {
				writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", strings.ToLower(strings.TrimSpace(gErr.Code)), localmodels.MemoryArbiterSafeMessage(gErr.Code))
				s.recordRequestMetric(started, "image_generation", model.ID, boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
				return
			}
			status := gErr.Status
			if status < 400 || status > 599 {
				status = http.StatusBadGateway
			}
			errType := "api_error"
			if status >= 400 && status < 500 {
				errType = "invalid_request_error"
			}
			writeProtocolError(cw, protoOpenAIChat, status, errType, gErr.Code, gErr.Message)
			s.recordRequestMetric(started, "image_generation", model.ID, boundary, status, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "image_generation_failed", "Local image generation failed.")
		s.recordRequestMetric(started, "image_generation", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	if len(out.Data) != n {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "invalid_upstream_response", "Local image generation engine returned unexpected image count.")
		s.recordRequestMetric(started, "image_generation", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	items := make([]map[string]any, 0, len(out.Data))
	for _, item := range out.Data {
		b64 := strings.TrimSpace(item.B64JSON)
		if b64 == "" {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "invalid_upstream_response", "Local image generation engine returned empty image data.")
			s.recordRequestMetric(started, "image_generation", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if _, decErr := base64.StdEncoding.DecodeString(b64); decErr != nil {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "invalid_upstream_response", "Local image generation engine returned invalid base64 image data.")
			s.recordRequestMetric(started, "image_generation", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		items = append(items, map[string]any{
			"b64_json": b64,
		})
	}

	created := out.Created
	if created <= 0 {
		created = s.now().Unix()
	}
	respPayload, err := marshalJSONResponse(map[string]any{
		"created": created,
		"data":    items,
	})
	if err != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode image generation response.")
		s.recordRequestMetric(started, "image_generation", model.ID, boundary, http.StatusInternalServerError, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	ttftMs := s.now().Sub(started).Milliseconds()
	cw.Header().Set("Content-Type", "application/json")
	cw.WriteHeader(http.StatusOK)
	_, writeErr := cw.Write(respPayload)
	status := http.StatusOK
	state := "complete"
	if writeErr != nil || cw.writeErr != nil {
		if r.Context().Err() != nil {
			status = 499
			state = "cancelled"
		} else {
			status = http.StatusInternalServerError
			state = "failed"
		}
	}
	s.recordRequestMetric(started, "image_generation", model.ID, boundary, status, ttftMs, 0, 0, reqBytes, cw.written, state)
}
