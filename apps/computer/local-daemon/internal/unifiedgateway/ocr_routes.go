package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"mime"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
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
	// maxOCRJSONBodyBytes accommodates up to a 12 MiB image encoded as standard
	// or 64/76-column CRLF-wrapped base64 plus bounded JSON envelope fields.
	maxOCRJSONBodyBytes = 18 << 20
)

type parsedOCRRequest struct {
	ModelID        string
	ResponseFormat string
	Image          []byte
	MimeType       string
	Filename       string
	RequestBytes   int64
}

type ocrJSONRequestBody struct {
	ImageBase64    string
	MimeType       string
	Model          string
	ResponseFormat string
}

// decodeStrictOCRJSONObject parses the flat /v1/ocr JSON body in a single pass
// while rejecting malformed JSON, duplicate keys (case-insensitive), unknown
// fields, non-string values, and trailing tokens.
func decodeStrictOCRJSONObject(trimmed []byte) (ocrJSONRequestBody, string, string) {
	var body ocrJSONRequestBody
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	firstTok, err := dec.Token()
	if err != nil {
		return body, "invalid_json", "Request body contains malformed or duplicate JSON keys."
	}
	if delim, ok := firstTok.(json.Delim); !ok || delim != '{' {
		return body, "invalid_json", "Request body must be a valid JSON object."
	}
	seen := make(map[string]struct{}, 4)
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return body, "invalid_json", "Request body contains malformed or duplicate JSON keys."
		}
		key, ok := keyTok.(string)
		if !ok {
			return body, "invalid_json", "Request body contains malformed or duplicate JSON keys."
		}
		canon := canonicalEqualFoldKey(key)
		if _, dup := seen[canon]; dup {
			return body, "invalid_json", "Request body contains malformed or duplicate JSON keys."
		}
		seen[canon] = struct{}{}

		valTok, err := dec.Token()
		if err != nil {
			return body, "invalid_json", "Request body contains malformed or duplicate JSON keys."
		}
		val, ok := valTok.(string)
		if !ok {
			return body, "invalid_request", "Invalid OCR JSON request payload."
		}
		switch key {
		case "image_base64":
			body.ImageBase64 = val
		case "mime_type":
			body.MimeType = val
		case "model":
			body.Model = val
		case "response_format":
			body.ResponseFormat = val
		default:
			return body, "invalid_request", "Invalid OCR JSON request payload."
		}
	}
	endTok, err := dec.Token()
	if err != nil || endTok != json.Delim('}') {
		return body, "invalid_json", "Request body contains malformed or duplicate JSON keys."
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return body, "invalid_json", "Request body contains malformed or duplicate JSON keys."
	}
	return body, "", ""
}

// detectGatewayOCRImageMimeType validates PNG, JPEG, WebP, BMP, and TIFF
// headers and positive dimensions so truncated magic-only stubs fail closed
// before reaching the OCR worker.
func detectGatewayOCRImageMimeType(raw []byte) (string, bool) {
	if len(raw) < 2 {
		return "", false
	}
	if len(raw) >= 8 && bytes.HasPrefix(raw, []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}) {
		cfg, err := png.DecodeConfig(bytes.NewReader(raw))
		if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
			return "", false
		}
		return "image/png", true
	}
	if len(raw) >= 3 && bytes.HasPrefix(raw, []byte{0xff, 0xd8, 0xff}) {
		cfg, err := jpeg.DecodeConfig(bytes.NewReader(raw))
		if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
			return "", false
		}
		return "image/jpeg", true
	}
	if len(raw) >= 12 && bytes.Equal(raw[:4], []byte("RIFF")) && bytes.Equal(raw[8:12], []byte("WEBP")) {
		if !hasValidWebPConfig(raw) {
			return "", false
		}
		return "image/webp", true
	}
	if bytes.HasPrefix(raw, []byte("BM")) {
		if !hasValidBMPConfig(raw) {
			return "", false
		}
		return "image/bmp", true
	}
	if len(raw) >= 4 && (bytes.HasPrefix(raw, []byte{'I', 'I', '*', 0x00}) || bytes.HasPrefix(raw, []byte{'M', 'M', 0x00, '*'})) {
		if !hasValidTIFFConfig(raw) {
			return "", false
		}
		return "image/tiff", true
	}
	return "", false
}

func hasValidWebPConfig(raw []byte) bool {
	if len(raw) < 20 {
		return false
	}
	rawLen := uint64(len(raw))
	riffSize := uint64(binary.LittleEndian.Uint32(raw[4:8]))
	if riffSize < 12 || riffSize+8 > rawLen {
		return false
	}
	chunkType := string(raw[12:16])
	chunkSize := uint64(binary.LittleEndian.Uint32(raw[16:20]))
	if 12+chunkSize > riffSize || 20+chunkSize > rawLen {
		return false
	}
	switch chunkType {
	case "VP8 ":
		if chunkSize < 10 || len(raw) < 30 {
			return false
		}
		if raw[20]&0x01 != 0 {
			return false
		}
		if raw[23] != 0x9d || raw[24] != 0x01 || raw[25] != 0x2a {
			return false
		}
		w := binary.LittleEndian.Uint16(raw[26:28]) & 0x3fff
		h := binary.LittleEndian.Uint16(raw[28:30]) & 0x3fff
		return w > 0 && h > 0
	case "VP8L":
		if chunkSize < 5 || len(raw) < 25 || raw[20] != 0x2f {
			return false
		}
		bits := binary.LittleEndian.Uint32(raw[21:25])
		w := (bits & 0x3fff) + 1
		h := ((bits >> 14) & 0x3fff) + 1
		return w > 0 && h > 0
	case "VP8X":
		if chunkSize < 10 || len(raw) < 30 {
			return false
		}
		w := (uint32(raw[24]) | uint32(raw[25])<<8 | uint32(raw[26])<<16) + 1
		h := (uint32(raw[27]) | uint32(raw[28])<<8 | uint32(raw[29])<<16) + 1
		return w > 0 && h > 0
	default:
		return false
	}
}

func hasValidBMPConfig(raw []byte) bool {
	if len(raw) < 26 {
		return false
	}
	dibSize := binary.LittleEndian.Uint32(raw[14:18])
	if dibSize == 12 {
		w := binary.LittleEndian.Uint16(raw[18:20])
		h := binary.LittleEndian.Uint16(raw[20:22])
		return w > 0 && h > 0
	}
	if dibSize < 40 || dibSize > 256 || uint64(len(raw)) < 14+uint64(dibSize) {
		return false
	}
	w := int32(binary.LittleEndian.Uint32(raw[18:22]))
	h := int32(binary.LittleEndian.Uint32(raw[22:26]))
	return w > 0 && h != 0 && h != math.MinInt32
}

func hasValidTIFFConfig(raw []byte) bool {
	if len(raw) < 8 {
		return false
	}
	var bo binary.ByteOrder
	switch {
	case bytes.HasPrefix(raw, []byte{'I', 'I', '*', 0x00}):
		bo = binary.LittleEndian
	case bytes.HasPrefix(raw, []byte{'M', 'M', 0x00, '*'}):
		bo = binary.BigEndian
	default:
		return false
	}
	rawLen := uint64(len(raw))
	ifdOffset := uint64(bo.Uint32(raw[4:8]))
	if ifdOffset < 8 || ifdOffset+2 > rawLen {
		return false
	}
	entryCount := uint64(bo.Uint16(raw[ifdOffset : ifdOffset+2]))
	if entryCount == 0 || entryCount > 4096 {
		return false
	}
	ifdEnd := ifdOffset + 2 + entryCount*12 + 4
	if ifdEnd < ifdOffset || ifdEnd > rawLen {
		return false
	}
	var width, height uint32
	for i := uint64(0); i < entryCount; i++ {
		off := ifdOffset + 2 + i*12
		tag := bo.Uint16(raw[off : off+2])
		if tag != 256 && tag != 257 {
			continue
		}
		fieldType := bo.Uint16(raw[off+2 : off+4])
		count := bo.Uint32(raw[off+4 : off+8])
		if count != 1 {
			continue
		}
		var val uint32
		switch fieldType {
		case 3: // SHORT
			val = uint32(bo.Uint16(raw[off+8 : off+10]))
		case 4: // LONG
			val = bo.Uint32(raw[off+8 : off+12])
		default:
			continue
		}
		if tag == 256 {
			width = val
		} else {
			height = val
		}
		if width > 0 && height > 0 {
			return true
		}
	}
	return width > 0 && height > 0
}

func validateOCRRecognizeOutput(out OCRRecognizeOutput) error {
	if out.LatencyMs < 0 {
		return errors.New("local OCR engine returned negative latency")
	}
	for _, line := range out.Lines {
		if math.IsNaN(line.Confidence) || math.IsInf(line.Confidence, 0) || line.Confidence < 0 || line.Confidence > 1 {
			return errors.New("local OCR engine returned an invalid confidence score")
		}
	}
	return nil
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
	// Exclude CR/LF characters ignored by Go's base64 decoder before
	// estimating decoded size so line-wrapped 12 MiB payloads are accepted.
	effectiveLen := len(trimmed)
	if strings.ContainsAny(trimmed, "\r\n") {
		effectiveLen -= strings.Count(trimmed, "\r") + strings.Count(trimmed, "\n")
	}
	if effectiveLen == 0 {
		return nil, errors.New("field 'image_base64' must not be empty")
	}
	if base64.StdEncoding.DecodedLen(effectiveLen) > maxOCRImageBytes+4 {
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

	modelID := strings.TrimSpace(parsed.ModelID)
	if s.ocr == nil {
		if modelID != "" && !s.isRecognizedOCRModelID(modelID) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusNotFound, "invalid_request_error", "model_not_found", "Requested local model is not installed.")
			s.recordRequestMetric(started, "ocr", "unknown", boundary, http.StatusNotFound, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
			return
		}
		if s.isAirgapActive() {
			writeProtocolError(cw, protoOpenAIChat, http.StatusConflict, "conflict_error", "airgap_blocked", "Air-Gapped Mode is active and the local OCR engine is unavailable locally.")
			s.recordRequestMetric(started, "ocr", "unknown", boundary, http.StatusConflict, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "service_unavailable", "ocr_unavailable", "Local OCR engine is unavailable on this computer.")
		s.recordRequestMetric(started, "ocr", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}

	if modelID == "" {
		resolved, resolveErr := s.resolveDefaultOCRModelID(r.Context())
		if resolveErr != nil {
			if errors.Is(resolveErr, context.Canceled) || errors.Is(r.Context().Err(), context.Canceled) {
				s.recordRequestMetric(started, "ocr", "cancelled", boundary, 499, 0, 0, 0, parsed.RequestBytes, cw.written, "cancelled")
				return
			}
			var rErr *resolutionError
			if errors.As(resolveErr, &rErr) {
				writeProtocolError(cw, protoOpenAIChat, rErr.Status, rErr.ErrType, rErr.Code, rErr.Message)
				s.recordRequestMetric(started, "ocr", rErr.MetricTarget, boundary, rErr.Status, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
				return
			}
			errStatus, errCode, errMsg := publicOCRError(resolveErr)
			writeProtocolError(cw, protoOpenAIChat, errStatus, gatewayErrorType(errStatus), errCode, errMsg)
			s.recordRequestMetric(started, "ocr", "unknown", boundary, errStatus, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
			return
		}
		modelID = resolved
	}

	prepared, prepErr := s.prepareAuxiliaryModel(r.Context(), modelID, CapabilityOCR)
	if prepErr != nil {
		if errors.Is(prepErr, context.Canceled) || errors.Is(r.Context().Err(), context.Canceled) {
			s.recordRequestMetric(started, "ocr", "cancelled", boundary, 499, 0, 0, 0, parsed.RequestBytes, cw.written, "cancelled")
			return
		}
		var rErr *resolutionError
		if errors.As(prepErr, &rErr) {
			if rErr.Code == "model_not_found" && s.isAirgapActive() && (s.isRecognizedOCRModelID(modelID) || strings.EqualFold(modelID, defaultOCRModelID)) {
				writeProtocolError(cw, protoOpenAIChat, http.StatusConflict, "conflict_error", "airgap_blocked", "Air-Gapped Mode is active: requested local OCR model is not installed locally.")
				s.recordRequestMetric(started, "ocr", "unknown", boundary, http.StatusConflict, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
				return
			}
			writeProtocolError(cw, protoOpenAIChat, rErr.Status, rErr.ErrType, rErr.Code, rErr.Message)
			s.recordRequestMetric(started, "ocr", rErr.MetricTarget, boundary, rErr.Status, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
			return
		}
		errStatus, errCode, errMsg := publicOCRError(prepErr)
		writeProtocolError(cw, protoOpenAIChat, errStatus, gatewayErrorType(errStatus), errCode, errMsg)
		s.recordRequestMetric(started, "ocr", "unknown", boundary, errStatus, 0, 0, 0, parsed.RequestBytes, cw.written, "failed")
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
		if errors.Is(ocrErr, context.Canceled) || errors.Is(r.Context().Err(), context.Canceled) {
			s.recordRequestMetric(started, "ocr", model.ID, boundary, 499, ttftMs, 0, 0, parsed.RequestBytes, cw.written, "cancelled")
			return
		}
		errStatus, errCode, errMsg := publicOCRError(ocrErr)
		writeProtocolError(cw, protoOpenAIChat, errStatus, gatewayErrorType(errStatus), errCode, errMsg)
		s.recordRequestMetric(started, "ocr", model.ID, boundary, errStatus, ttftMs, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}

	if out.Lines == nil {
		out.Lines = []OCRLine{}
	}
	if strings.TrimSpace(out.Model) == "" {
		out.Model = model.ID
	}
	if valErr := validateOCRRecognizeOutput(out); valErr != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "ocr_failed", "Local OCR engine returned an invalid response payload.")
		s.recordRequestMetric(started, "ocr", model.ID, boundary, http.StatusBadGateway, ttftMs, 0, 0, parsed.RequestBytes, cw.written, "failed")
		return
	}

	var writeErr error
	if responseFormat == "text" {
		cw.Header().Set("Cache-Control", "no-store")
		cw.Header().Set("X-Content-Type-Options", "nosniff")
		cw.Header().Set("Content-Type", "text/plain; charset=utf-8")
		cw.WriteHeader(http.StatusOK)
		_, writeErr = cw.WriteString(out.Text)
	} else {
		encoded, encErr := marshalJSONResponse(map[string]any{
			"object":     "ocr",
			"model":      out.Model,
			"text":       out.Text,
			"lines":      out.Lines,
			"latency_ms": out.LatencyMs,
			"provider":   out.Provider,
		})
		if encErr != nil {
			writeProtocolError(cw, protoOpenAIChat, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode OCR response.")
			s.recordRequestMetric(started, "ocr", model.ID, boundary, http.StatusInternalServerError, ttftMs, 0, 0, parsed.RequestBytes, cw.written, "failed")
			return
		}
		cw.Header().Set("Cache-Control", "no-store")
		cw.Header().Set("X-Content-Type-Options", "nosniff")
		cw.Header().Set("Content-Type", "application/json")
		cw.WriteHeader(http.StatusOK)
		_, writeErr = cw.Write(encoded)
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

func normalizeOCRProbeError(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
		return context.Canceled
	}
	if errors.Is(err, context.Canceled) {
		return context.Canceled
	}
	var gErr *GatewayError
	if errors.As(err, &gErr) {
		status, code, msg := publicOCRError(gErr)
		return &GatewayError{Code: code, Message: msg, Status: status}
	}
	if errors.Is(err, context.DeadlineExceeded) || isReadTimeoutError(err) {
		return &GatewayError{
			Code:    "ocr_probe_timeout",
			Message: "Timed out probing local OCR status.",
			Status:  http.StatusGatewayTimeout,
		}
	}
	return &GatewayError{
		Code:    "ocr_unavailable",
		Message: "Local OCR runtime status probe failed.",
		Status:  http.StatusServiceUnavailable,
	}
}

func publicOCRError(err error) (status int, code, message string) {
	if arbCode, _, isArb := localmodels.IsMemoryArbiterError(err); isArb {
		return http.StatusServiceUnavailable, strings.ToLower(arbCode), localmodels.MemoryArbiterSafeMessage(arbCode)
	}
	var gErr *GatewayError
	if errors.As(err, &gErr) {
		if localmodels.IsMemoryArbiterRefusalCode(gErr.Code) {
			norm := strings.ToLower(strings.TrimSpace(gErr.Code))
			return http.StatusServiceUnavailable, norm, localmodels.MemoryArbiterSafeMessage(gErr.Code)
		}
		switch strings.ToLower(strings.TrimSpace(gErr.Code)) {
		case "airgap_blocked":
			return http.StatusConflict, "airgap_blocked", "Air-Gapped Mode blocked the local OCR request because required local assets are missing."
		case "payload_too_large":
			return http.StatusRequestEntityTooLarge, "payload_too_large", "Image exceeds the 12 MiB gateway OCR limit."
		case "invalid_input":
			return http.StatusBadRequest, "invalid_input", "Invalid OCR request payload or image."
		case "unknown_ocr_model":
			return http.StatusBadRequest, "unknown_ocr_model", "Requested local OCR model is not supported."
		case "onnx_engine_not_installed":
			return http.StatusServiceUnavailable, "onnx_engine_not_installed", "Local ONNX Runtime engine is not installed on this computer."
		case "ocr_model_not_installed":
			return http.StatusServiceUnavailable, "ocr_model_not_installed", "Required local OCR model weights are not installed on this computer."
		case "model_files_missing":
			return http.StatusServiceUnavailable, "model_files_missing", "Required local OCR model weights are not installed on this computer."
		case "ocr_unavailable", "local_media_not_installed", "local_media_unavailable":
			return http.StatusServiceUnavailable, "ocr_unavailable", "Local OCR runtime is unavailable on this computer."
		case "ocr_probe_timeout":
			return http.StatusGatewayTimeout, "ocr_probe_timeout", "Timed out probing local OCR status."
		case "ocr_timeout":
			return http.StatusGatewayTimeout, "ocr_timeout", "Local OCR inference timed out."
		case "ocr_busy":
			return http.StatusTooManyRequests, "ocr_busy", "Local OCR worker is busy; retry shortly."
		case "memory_budget_exceeded":
			return http.StatusConflict, "memory_budget_exceeded", "Local OCR request exceeds available memory budget."
		case "ocr_failed":
			return http.StatusBadGateway, "ocr_failed", "Local OCR inference failed."
		default:
			switch gErr.Status {
			case http.StatusBadRequest:
				return http.StatusBadRequest, "invalid_input", "Invalid OCR request payload or image."
			case http.StatusConflict:
				return http.StatusConflict, "ocr_conflict", "Local OCR request could not be completed."
			case http.StatusRequestEntityTooLarge:
				return http.StatusRequestEntityTooLarge, "payload_too_large", "Image exceeds the 12 MiB gateway OCR limit."
			case http.StatusTooManyRequests:
				return http.StatusTooManyRequests, "ocr_busy", "Local OCR worker is busy; retry shortly."
			case http.StatusServiceUnavailable:
				return http.StatusServiceUnavailable, "ocr_unavailable", "Local OCR runtime is unavailable on this computer."
			case http.StatusGatewayTimeout:
				return http.StatusGatewayTimeout, "ocr_timeout", "Local OCR inference timed out."
			default:
				return http.StatusBadGateway, "ocr_failed", "Local OCR inference failed."
			}
		}
	}
	if errors.Is(err, context.DeadlineExceeded) || isReadTimeoutError(err) {
		return http.StatusGatewayTimeout, "ocr_timeout", "Local OCR inference timed out."
	}
	return http.StatusBadGateway, "ocr_failed", "Local OCR inference failed."
}

func (s *Service) resolveDefaultOCRModelID(ctx context.Context) (string, error) {
	cfg := s.Config()
	all, probeErr := s.listModelsForResolution(ctx, "")
	if probeErr != nil {
		return "", normalizeOCRProbeError(ctx, probeErr)
	}
	var candidates []ModelInfo
	for _, m := range all {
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
		if r.Body == nil {
			return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.", false
		}
		countedBody := newCountingDeadlineReader(cw, r.Body, s.clientReadTimeout)
		defer countedBody.ClearDeadline()
		rawBody, err := io.ReadAll(io.LimitReader(countedBody, maxOCRJSONBodyBytes+1))
		countedBody.ClearDeadline()
		parsed.RequestBytes = countedBody.BytesRead()
		if err != nil {
			if countedBody.TimedOut() || isReadTimeoutError(err) {
				return parsed, http.StatusRequestTimeout, "timeout_error", "request_timeout", "Timed out reading OCR JSON request.", false
			}
			if r.Context().Err() != nil {
				return parsed, 0, "", "", "", true
			}
			return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.", false
		}
		if int64(len(rawBody)) > maxOCRJSONBodyBytes {
			return parsed, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "OCR JSON request body exceeds the 12 MiB image limit.", false
		}
		trimmedBody := bytes.TrimSpace(rawBody)
		if len(trimmedBody) == 0 || trimmedBody[0] != '{' {
			return parsed, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.", false
		}
		body, jsonCode, jsonMsg := decodeStrictOCRJSONObject(trimmedBody)
		if jsonCode != "" {
			return parsed, http.StatusBadRequest, "invalid_request_error", jsonCode, jsonMsg, false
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
