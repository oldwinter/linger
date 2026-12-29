package localmedia

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

const (
	// DefaultOCRModel is the curated cross-platform PP-OCRv6 local model ID.
	DefaultOCRModel = "pp-ocrv6-medium"
	// MaxOCRImageBytes caps image bytes accepted by the local OCR loopback relay (12 MiB).
	MaxOCRImageBytes = 12 << 20
	// MaxOCRControlPlaneImageBytes caps raw image bytes forwarded through the
	// 4 MiB Runner Gateway WebSocket control channel (~3.33 MiB base64).
	MaxOCRControlPlaneImageBytes = (5 * 1024 * 1024) / 2 // 2.5 MiB
	// DefaultOCRTimeout bounds a single local OCR inference call (including cold worker start).
	DefaultOCRTimeout = 60 * time.Second
)

// OCRRequest describes one image recognition request forwarded to the daemon's
// local ONNX Runtime PP-OCRv6 worker.
type OCRRequest struct {
	ImageBytes []byte
	MimeType   string
	Model      string
}

// OCRLine is one recognized text line with confidence and polygon coordinates.
type OCRLine struct {
	Text       string      `json:"text"`
	Confidence float64     `json:"confidence"`
	Box        [][]float64 `json:"box"`
}

// OCRResult is the structured recognition payload returned by local PP-OCRv6.
type OCRResult struct {
	Text      string    `json:"text"`
	Lines     []OCRLine `json:"lines"`
	LatencyMS float64   `json:"latency_ms"`
	Provider  string    `json:"provider"`
	Model     string    `json:"model"`
}

// DetectOCRImageMimeType sniffs PNG, JPEG, WebP, BMP, and TIFF magic bytes.
func DetectOCRImageMimeType(data []byte) (string, bool) {
	if mimeType, ok := detectImageMimeType(data); ok {
		return mimeType, true
	}
	// BMP: "BM"
	if len(data) >= 2 && data[0] == 'B' && data[1] == 'M' {
		return "image/bmp", true
	}
	// TIFF little-endian ("II*\x00") or big-endian ("MM\x00*")
	if len(data) >= 4 &&
		((data[0] == 'I' && data[1] == 'I' && data[2] == 0x2A && data[3] == 0x00) ||
			(data[0] == 'M' && data[1] == 'M' && data[2] == 0x00 && data[3] == 0x2A)) {
		return "image/tiff", true
	}
	return "", false
}

// ValidateOCRRequest checks image size, image magic bytes, and curated local OCR model ID.
func ValidateOCRRequest(req OCRRequest, maxBytes int) (OCRRequest, error) {
	if maxBytes <= 0 {
		maxBytes = MaxOCRImageBytes
	}
	if len(req.ImageBytes) == 0 {
		return OCRRequest{}, fmt.Errorf("%w: image payload is required", ErrInvalidInput)
	}
	if len(req.ImageBytes) > maxBytes {
		return OCRRequest{}, fmt.Errorf("%w: image exceeds the %d byte limit", ErrPayloadTooLarge, maxBytes)
	}
	detectedMime, ok := DetectOCRImageMimeType(req.ImageBytes)
	if !ok {
		return OCRRequest{}, fmt.Errorf("%w: image must be a valid PNG, JPEG, WebP, BMP, or TIFF file", ErrInvalidInput)
	}
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = DefaultOCRModel
	}
	if model != DefaultOCRModel {
		return OCRRequest{}, fmt.Errorf("%w: unsupported local OCR model %q (supported: %s)", ErrInvalidInput, model, DefaultOCRModel)
	}
	return OCRRequest{
		ImageBytes: req.ImageBytes,
		MimeType:   detectedMime,
		Model:      model,
	}, nil
}

// RunOCR forwards an authenticated local OCR request to the co-located Local
// Computer Daemon loopback gateway (`POST /v1/local-media/ocr`) strictly when
// the descriptor's computer_id matches scope.ComputerID.
func (s *Service) RunOCR(ctx context.Context, scope OwnerScope, req OCRRequest) (OCRResult, error) {
	normScope, err := normalizeOwnerScope(scope)
	if err != nil {
		return OCRResult{}, err
	}
	normalized, err := ValidateOCRRequest(req, MaxOCRImageBytes)
	if err != nil {
		return OCRResult{}, err
	}
	endpoint, token, err := s.resolveGatewayForComputer(normScope.ComputerID)
	if err != nil {
		return OCRResult{}, err
	}
	releaseSlot, err := s.acquireGenerationSlot()
	if err != nil {
		return OCRResult{}, err
	}
	defer releaseSlot()

	timeout := DefaultOCRTimeout
	if s.requestTimeout > 0 && s.requestTimeout < timeout {
		timeout = s.requestTimeout
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	encoded, err := json.Marshal(map[string]any{
		"image_base64": base64.StdEncoding.EncodeToString(normalized.ImageBytes),
		"mime_type":    normalized.MimeType,
		"model":        normalized.Model,
	})
	if err != nil {
		return OCRResult{}, err
	}
	httpReq, err := http.NewRequestWithContext(callCtx, http.MethodPost, endpoint+"/v1/local-media/ocr", bytes.NewReader(encoded))
	if err != nil {
		return OCRResult{}, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", "application/json")

	httpResp, err := s.client.Do(httpReq)
	if err != nil {
		if isOCRTimeoutError(callCtx, err) {
			return OCRResult{}, &UpstreamError{
				Sentinel: ErrTimeout,
				Code:     "LOCAL_MEDIA_TIMEOUT",
				Message:  "Local OCR request timed out.",
			}
		}
		return OCRResult{}, &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  "Local media gateway on this computer is unreachable.",
		}
	}
	defer func() { _ = httpResp.Body.Close() }()

	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		return OCRResult{}, parseDaemonOCRError(callCtx, httpResp)
	}

	var result OCRResult
	if err := json.NewDecoder(io.LimitReader(httpResp.Body, 4<<20)).Decode(&result); err != nil {
		if isOCRTimeoutError(callCtx, err) {
			return OCRResult{}, &UpstreamError{
				Sentinel: ErrTimeout,
				Code:     "LOCAL_MEDIA_TIMEOUT",
				Message:  "Local OCR response timed out.",
			}
		}
		return OCRResult{}, fmt.Errorf("%w: decode daemon OCR response", ErrUpstreamFailed)
	}
	if result.Lines == nil {
		result.Lines = []OCRLine{}
	}
	if strings.TrimSpace(result.Model) == "" {
		result.Model = DefaultOCRModel
	}
	return result, nil
}

func isOCRTimeoutError(ctx context.Context, err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	if ctx != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func parseDaemonOCRError(ctx context.Context, resp *http.Response) error {
	var envelope struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 8192))
	if readErr != nil && isOCRTimeoutError(ctx, readErr) {
		return &UpstreamError{
			Sentinel: ErrTimeout,
			Code:     "LOCAL_MEDIA_TIMEOUT",
			Message:  "Local OCR error response timed out.",
		}
	}
	_ = json.Unmarshal(body, &envelope)
	code := strings.TrimSpace(envelope.Error.Code)
	msg := sanitizeUpstreamMessage(envelope.Error.Message)
	if msg == "" {
		msg = fmt.Sprintf("Local OCR gateway returned HTTP %d.", resp.StatusCode)
	}
	switch code {
	case "AIRGAP_BLOCKED":
		return &UpstreamError{Sentinel: ErrAirgapBlocked, Code: "AIRGAP_BLOCKED", Message: msg}
	case "ONNX_ENGINE_NOT_INSTALLED", "OCR_MODEL_NOT_INSTALLED", "MODEL_FILES_MISSING", "OCR_UNAVAILABLE", "LOCAL_MEDIA_NOT_INSTALLED":
		return &UpstreamError{Sentinel: ErrNotInstalled, Code: code, Message: msg}
	case "PAYLOAD_TOO_LARGE":
		return &UpstreamError{Sentinel: ErrPayloadTooLarge, Code: "PAYLOAD_TOO_LARGE", Message: msg}
	case "INVALID_INPUT", "UNKNOWN_OCR_MODEL":
		return &UpstreamError{Sentinel: ErrInvalidInput, Code: code, Message: msg}
	case "LOCAL_MEDIA_TIMEOUT":
		return &UpstreamError{Sentinel: ErrTimeout, Code: "LOCAL_MEDIA_TIMEOUT", Message: msg}
	case "LOCAL_MEDIA_BUSY":
		return &UpstreamError{Sentinel: ErrTooManyRequests, Code: code, Message: msg}
	default:
		switch resp.StatusCode {
		case http.StatusRequestEntityTooLarge:
			return &UpstreamError{Sentinel: ErrPayloadTooLarge, Code: "PAYLOAD_TOO_LARGE", Message: msg}
		case http.StatusGatewayTimeout:
			return &UpstreamError{Sentinel: ErrTimeout, Code: "LOCAL_MEDIA_TIMEOUT", Message: msg}
		case http.StatusTooManyRequests:
			return &UpstreamError{Sentinel: ErrTooManyRequests, Code: "LOCAL_MEDIA_BUSY", Message: msg}
		case http.StatusServiceUnavailable:
			return &UpstreamError{Sentinel: ErrUnavailable, Code: "LOCAL_MEDIA_UNAVAILABLE", Message: msg}
		default:
			return &UpstreamError{Sentinel: ErrUpstreamFailed, Code: "LOCAL_OCR_FAILED", Message: msg}
		}
	}
}
