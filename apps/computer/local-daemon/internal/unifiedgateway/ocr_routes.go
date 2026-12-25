package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
)

const (
	// defaultOCRModelID is the canonical cross-platform PP-OCRv6 model ID.
	defaultOCRModelID = "pp-ocrv6-medium"
	// maxOCRImageBytes caps decoded image inputs accepted by POST /v1/ocr at 12 MiB.
	maxOCRImageBytes = 12 << 20
	// maxOCRMultipartBodyBytes adds bounded multipart framing headroom above 12 MiB.
	maxOCRMultipartBodyBytes = maxOCRImageBytes + (1 << 20)
	// maxOCRMultipartMemoryBytes bounds in-RAM multipart buffering; excess spills
	// safely to temporary files removed in defer RemoveAll().
	maxOCRMultipartMemoryBytes = 4 << 20
	// maxOCRJSONBodyBytes accommodates up to a 12 MiB image encoded as base64
	// (~16 MiB) plus bounded JSON envelope fields.
	maxOCRJSONBodyBytes = 17 << 20
)

type parsedOCRRequest struct {
	ModelID        string
	ResponseFormat string
	Image          []byte
	MimeType       string
	Filename       string
	RequestBytes   int64
}

// detectGatewayOCRImageMimeType validates PNG, JPEG, WebP, BMP, and TIFF magic bytes.
func detectGatewayOCRImageMimeType(raw []byte) (string, bool) {
	if len(raw) < 2 {
		return "", false
	}
	if len(raw) >= 8 && bytes.HasPrefix(raw, []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}) {
		return "image/png", true
	}
	if len(raw) >= 3 && bytes.HasPrefix(raw, []byte{0xff, 0xd8, 0xff}) {
		return "image/jpeg", true
	}
	if len(raw) >= 12 && bytes.Equal(raw[:4], []byte("RIFF")) && bytes.Equal(raw[8:12], []byte("WEBP")) {
		return "image/webp", true
	}
	if bytes.HasPrefix(raw, []byte("BM")) {
		return "image/bmp", true
	}
	if len(raw) >= 4 && (bytes.HasPrefix(raw, []byte{'I', 'I', '*', 0x00}) || bytes.HasPrefix(raw, []byte{'M', 'M', 0x00, '*'})) {
		return "image/tiff", true
	}
	return "", false
}

func isAllowedRawOCRImageMediaType(mediaType string) bool {
	switch strings.ToLower(strings.TrimSpace(mediaType)) {
	case "image/png", "image/jpeg", "image/webp", "image/bmp", "image/tiff":
		return true
	default:
		return false
	}
}

func decodeGatewayOCRBase64(raw string) ([]byte, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("field 'image_base64' is required")
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "data:") {
		idx := strings.IndexByte(trimmed, ',')
		if idx < 0 {
			return nil, errors.New("field 'image_base64' has malformed data URI prefix")
		}
		trimmed = strings.TrimSpace(trimmed[idx+1:])
	}
	if trimmed == "" {
		return nil, errors.New("field 'image_base64' must not be empty")
	}
	if base64.StdEncoding.DecodedLen(len(trimmed)) > maxOCRImageBytes+4 {
		return nil, errPayloadTooLarge
	}
	decoded, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil {
		return nil, errors.New("field 'image_base64' must be valid standard base64")
	}
	if len(decoded) == 0 {
		return nil, errors.New("decoded OCR image must not be empty")
	}
	if len(decoded) > maxOCRImageBytes {
		return nil, errPayloadTooLarge
	}
	return decoded, nil
}

// handleOCR implements POST /v1/ocr with strict 12 MiB payload bounds,
// image magic-byte verification, Air-Gap zero-outbound enforcement, per-model
// exposure/capability/concurrency checks, and privacy-safe networkactivity telemetry.
//
// Supported request encodings:
//   - multipart/form-data: file or image field (+ optional model, response_format)
//   - application/json: {image_base64, mime_type?, model?, response_format?}
//   - raw image binary: image/png, image/jpeg, image/webp, image/bmp, image/tiff
func (s *Service) handleOCR(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	cw := newCountingResponseWriter(w, s.clientWriteTimeout, nil)

	parsed, parseStatus, parseErrType, parseCode, parseMsg, cancelled := s.parseOCRGatewayRequest(cw, r)
	if cancelled {
		s.recordRequestMetric(started, "ocr", "cancelled", boundary, 499, 0, 0, 0, parsed.RequestBytes, cw.written, "cancelled")
		return
	}
	if parseStatus != 0 {
		writeProtocolError(cw, protoOpenAIChat, parseStatus, parseErrType, parseCode, parseMsg)
		s.recordRequestMetric(started, "ocr", "invalid_request", boundary, parseStatus, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}

	responseFormat := strings.ToLower(strings.TrimSpace(parsed.ResponseFormat))
	if responseFormat == "" {
		responseFormat = "json"
	}
	if responseFormat != "json" && responseFormat != "text" {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_response_format", "Field 'response_format' must be 'json' or 'text'.")
		s.recordRequestMetric(started, "ocr", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}

	if len(parsed.Image) == 0 {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "empty_image", "Uploaded image must not be empty.")
		s.recordRequestMetric(started, "ocr", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}
	if len(parsed.Image) > maxOCRImageBytes {
		writeProtocolError(cw, protoOpenAIChat, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Image exceeds the 12 MiB gateway OCR limit.")
		s.recordRequestMetric(started, "ocr", "invalid_request", boundary, http.StatusRequestEntityTooLarge, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}
	detectedMime, ok := detectGatewayOCRImageMimeType(parsed.Image)
	if !ok {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_image", "Image must be a valid PNG, JPEG, WebP, BMP, or TIFF file.")
		s.recordRequestMetric(started, "ocr", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}

	if s.ocr == nil {
		if s.isAirgapActive() {
			writeProtocolError(cw, protoOpenAIChat, http.StatusConflict, "conflict_error", "airgap_blocked", "Air-Gapped Mode is active and the local OCR engine is unavailable locally.")
			s.recordRequestMetric(started, "ocr", "unknown", boundary, http.StatusConflict, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "service_unavailable", "ocr_unavailable", "Local OCR engine is unavailable on this computer.")
		s.recordRequestMetric(started, "ocr", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}

	modelID := strings.TrimSpace(parsed.ModelID)
	if modelID == "" {
		resolved, resolveErr := s.resolveDefaultOCRModelID(r.Context())
		if resolveErr != nil {
			writeProtocolError(cw, protoOpenAIChat, resolveErr.Status, resolveErr.ErrType, resolveErr.Code, resolveErr.Message)
			s.recordRequestMetric(started, "ocr", resolveErr.MetricTarget, boundary, resolveErr.Status, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
			return
		}
		modelID = resolved
	}

	prepared, prepErr := s.prepareAuxiliaryModel(r.Context(), modelID, CapabilityOCR)
	if prepErr != nil {
		var rErr *resolutionError
		if errors.As(prepErr, &rErr) {
			if rErr.Code == "model_not_found" && s.isAirgapActive() {
				writeProtocolError(cw, protoOpenAIChat, http.StatusConflict, "conflict_error", "airgap_blocked", "Air-Gapped Mode is active: requested local OCR model is not installed locally.")
				s.recordRequestMetric(started, "ocr", "unknown", boundary, http.StatusConflict, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
				return
			}
			writeProtocolError(cw, protoOpenAIChat, rErr.Status, rErr.ErrType, rErr.Code, rErr.Message)
			s.recordRequestMetric(started, "ocr", rErr.MetricTarget, boundary, rErr.Status, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
			return
		}
		if r.Context().Err() != nil {
			s.recordRequestMetric(started, "ocr", "cancelled", boundary, 499, 0, 0, 0, parsed.RequestBytes, cw.written, "cancelled")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "service_unavailable", "ocr_unavailable", prepErr.Error())
		s.recordRequestMetric(started, "ocr", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}
	defer prepared.Release()
	model := prepared.Model

	out, ocrErr := s.ocr.Recognize(r.Context(), OCRRecognizeInput{
		ModelID:  model.ID,
		Image:    parsed.Image,
		MimeType: detectedMime,
		Filename: parsed.Filename,
	})
	ttftMs := s.now().Sub(started).Milliseconds()
	if ocrErr != nil {
		if r.Context().Err() != nil {
			s.recordRequestMetric(started, "ocr", model.ID, boundary, 499, ttftMs, 0, 0, parsed.RequestBytes, cw.written, "cancelled")
			return
		}
		var gErr *GatewayError
		if errors.As(ocrErr, &gErr) && gErr.Status >= 400 && gErr.Status < 600 {
			writeProtocolError(cw, protoOpenAIChat, gErr.Status, gatewayErrorType(gErr.Status), gErr.Code, gErr.Message)
			s.recordRequestMetric(started, "ocr", model.ID, boundary, gErr.Status, ttftMs, 0, 0, parsed.RequestBytes, cw.written, "failed")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "ocr_failed", ocrErr.Error())
		s.recordRequestMetric(started, "ocr", model.ID, boundary, http.StatusBadGateway, ttftMs, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}

	if out.Lines == nil {
		out.Lines = []OCRLine{}
	}
	if strings.TrimSpace(out.Model) == "" {
		out.Model = model.ID
	}

	cw.Header().Set("Cache-Control", "no-store")
	cw.Header().Set("X-Content-Type-Options", "nosniff")
	var writeErr error
	if responseFormat == "text" {
		cw.Header().Set("Content-Type", "text/plain; charset=utf-8")
		cw.WriteHeader(http.StatusOK)
		_, writeErr = cw.WriteString(out.Text)
	} else {
		cw.Header().Set("Content-Type", "application/json")
		cw.WriteHeader(http.StatusOK)
		writeErr = json.NewEncoder(cw).Encode(map[string]any{
			"object":     "ocr",
			"model":      out.Model,
			"text":       out.Text,
			"lines":      out.Lines,
			"latency_ms": out.LatencyMs,
			"provider":   out.Provider,
		})
	}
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
	s.recordRequestMetric(started, "ocr", model.ID, boundary, status, ttftMs, 0, 0, parsed.RequestBytes, cw.written, state)
}

func (s *Service) resolveDefaultOCRModelID(ctx context.Context) (string, *resolutionError) {
	cfg := s.Config()
	var candidates []ModelInfo
	for _, m := range s.listAllModels(ctx) {
		if !isValidCatalogModel(m) || !m.HasCapability(CapabilityOCR) {
			continue
		}
		if !cfg.IsModelExposed(m.ID) {
			continue
		}
		candidates = append(candidates, m)
	}
	if len(candidates) == 1 {
		return candidates[0].ID, nil
	}
	if len(candidates) > 1 {
		for _, c := range candidates {
			if c.ID == defaultOCRModelID {
				return c.ID, nil
			}
		}
		return "", &resolutionError{
			Status:       http.StatusBadRequest,
			ErrType:      "invalid_request_error",
			Code:         "ambiguous_model",
			Message:      "Multiple local OCR models are installed; specify field 'model'.",
			MetricTarget: "invalid_request",
		}
	}
	if s.isAirgapActive() {
		return "", &resolutionError{
			Status:       http.StatusConflict,
			ErrType:      "conflict_error",
			Code:         "airgap_blocked",
			Message:      "Air-Gapped Mode is active and no local OCR model is installed locally.",
			MetricTarget: "unknown",
		}
	}
	return "", &resolutionError{
		Status:       http.StatusServiceUnavailable,
		ErrType:      "service_unavailable",
		Code:         "ocr_unavailable",
		Message:      "No local OCR model is installed on this computer.",
		MetricTarget: "unknown",
	}
}

func (s *Service) parseOCRGatewayRequest(
	cw *countingResponseWriter,
	r *http.Request,
) (parsed parsedOCRRequest, status int, errType, code, msg string, cancelled bool) {
	mediaType, _, parseErr := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if parseErr != nil {
		return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_content_type", "Content-Type must be multipart/form-data, application/json, or a supported image/* type.", false
	}
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))

	switch {
	case mediaType == "multipart/form-data":
		countedBody := newCountingDeadlineReader(cw, r.Body, s.clientReadTimeout)
		defer countedBody.ClearDeadline()
		r.Body = http.MaxBytesReader(cw, countedBody, maxOCRMultipartBodyBytes)
		if err := r.ParseMultipartForm(maxOCRMultipartMemoryBytes); err != nil {
			parsed.RequestBytes = countedBody.BytesRead()
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				return parsed, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Image upload exceeds the 12 MiB gateway OCR limit.", false
			}
			if countedBody.TimedOut() || isReadTimeoutError(err) {
				return parsed, http.StatusRequestTimeout, "timeout_error", "request_timeout", "Timed out reading OCR image upload.", false
			}
			if r.Context().Err() != nil {
				return parsed, 0, "", "", "", true
			}
			return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_multipart", "Invalid multipart/form-data request.", false
		}
		countedBody.ClearDeadline()
		parsed.RequestBytes = countedBody.BytesRead()
		defer func() {
			if r.MultipartForm != nil {
				_ = r.MultipartForm.RemoveAll()
			}
		}()

		parsed.ModelID = strings.TrimSpace(r.FormValue("model"))
		parsed.ResponseFormat = strings.TrimSpace(r.FormValue("response_format"))
		parsed.MimeType = strings.TrimSpace(r.FormValue("mime_type"))

		file, header, fileErr := r.FormFile("file")
		if fileErr != nil {
			file, header, fileErr = r.FormFile("image")
		}
		if fileErr != nil {
			return parsed, http.StatusBadRequest, "invalid_request_error", "missing_file", "Multipart field 'file' or 'image' is required.", false
		}
		imgBytes, readErr := io.ReadAll(io.LimitReader(file, maxOCRImageBytes+1))
		_ = file.Close()
		if readErr != nil {
			return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_image", "Unable to read uploaded OCR image.", false
		}
		if len(imgBytes) > maxOCRImageBytes {
			return parsed, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Uploaded image exceeds the 12 MiB gateway OCR limit.", false
		}
		parsed.Image = imgBytes
		if header != nil {
			parsed.Filename = header.Filename
		}
		return parsed, 0, "", "", "", false

	case mediaType == "application/json":
		rawBody, err := readBoundedJSONObjectBodyWithDeadline(cw, r, maxOCRJSONBodyBytes, s.clientReadTimeout)
		parsed.RequestBytes = int64(len(rawBody))
		if err != nil {
			if errors.Is(err, errPayloadTooLarge) {
				return parsed, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "OCR JSON request body exceeds the 12 MiB image limit.", false
			}
			if r.Context().Err() != nil {
				return parsed, 0, "", "", "", true
			}
			return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.", false
		}
		if err := validateStrictUpstreamJSONObject(rawBody); err != nil {
			return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body contains malformed or duplicate JSON keys.", false
		}
		var body struct {
			ImageBase64    string `json:"image_base64"`
			MimeType       string `json:"mime_type,omitempty"`
			Model          string `json:"model,omitempty"`
			ResponseFormat string `json:"response_format,omitempty"`
		}
		dec := json.NewDecoder(bytes.NewReader(rawBody))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&body); err != nil {
			return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_request", "Invalid OCR JSON request payload.", false
		}
		imgBytes, decErr := decodeGatewayOCRBase64(body.ImageBase64)
		if decErr != nil {
			if errors.Is(decErr, errPayloadTooLarge) {
				return parsed, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Decoded image exceeds the 12 MiB gateway OCR limit.", false
			}
			return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_image", decErr.Error(), false
		}
		parsed.ModelID = strings.TrimSpace(body.Model)
		parsed.ResponseFormat = strings.TrimSpace(body.ResponseFormat)
		parsed.MimeType = strings.TrimSpace(body.MimeType)
		parsed.Image = imgBytes
		return parsed, 0, "", "", "", false

	case isAllowedRawOCRImageMediaType(mediaType):
		countedBody := newCountingDeadlineReader(cw, r.Body, s.clientReadTimeout)
		defer countedBody.ClearDeadline()
		limited := http.MaxBytesReader(cw, countedBody, maxOCRImageBytes+1)
		imgBytes, readErr := io.ReadAll(io.LimitReader(limited, maxOCRImageBytes+1))
		countedBody.ClearDeadline()
		parsed.RequestBytes = countedBody.BytesRead()
		if readErr != nil {
			var maxErr *http.MaxBytesError
			if errors.As(readErr, &maxErr) {
				return parsed, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Image payload exceeds the 12 MiB gateway OCR limit.", false
			}
			if countedBody.TimedOut() || isReadTimeoutError(readErr) {
				return parsed, http.StatusRequestTimeout, "timeout_error", "request_timeout", "Timed out reading OCR image payload.", false
			}
			if r.Context().Err() != nil {
				return parsed, 0, "", "", "", true
			}
			return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_image", "Unable to read raw OCR image payload.", false
		}
		if len(imgBytes) > maxOCRImageBytes {
			return parsed, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Image payload exceeds the 12 MiB gateway OCR limit.", false
		}
		parsed.ModelID = strings.TrimSpace(r.URL.Query().Get("model"))
		parsed.ResponseFormat = strings.TrimSpace(r.URL.Query().Get("response_format"))
		parsed.MimeType = mediaType
		parsed.Image = imgBytes
		return parsed, 0, "", "", "", false

	default:
		return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_content_type", "Content-Type must be multipart/form-data, application/json, or a supported image/* type.", false
	}
}
