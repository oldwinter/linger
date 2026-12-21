package localmedia

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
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

var ocrModelIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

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

// ValidateOCRRequest checks image size, image magic bytes, and optional model ID.
func ValidateOCRRequest(req OCRRequest, maxBytes int) (OCRRequest, error) {
	if maxBytes <= 0 {
		maxBytes = MaxOCRImageBytes
	}
	if len(req.ImageBytes) == 0 {
		return OCRRequest{}, fmt.Errorf("%w: image payload is required", ErrInvalidInput)
	}
	if len(req.ImageBytes) > maxBytes {
		return OCRRequest{}, fmt.Errorf("%w: image exceeds the %d byte limit", ErrInvalidInput, maxBytes)
	}
	detectedMime, ok := DetectOCRImageMimeType(req.ImageBytes)
	if !ok {
		return OCRRequest{}, fmt.Errorf("%w: image must be a valid PNG, JPEG, WebP, BMP, or TIFF file", ErrInvalidInput)
	}
	model := strings.TrimSpace(req.Model)
	if model == "" {
		model = DefaultOCRModel
	}
	if !ocrModelIDPattern.MatchString(model) {
		return OCRRequest{}, fmt.Errorf("%w: invalid OCR model identifier", ErrInvalidInput)
	}
	return OCRRequest{
		ImageBytes: req.ImageBytes,
		MimeType:   detectedMime,
		Model:      model,
	}, nil
}

// RunOCR forwards an authenticated local OCR request to the co-located Local
// Computer Daemon loopback gateway (`POST /v1/local-media/ocr`).
func (s *Service) RunOCR(ctx context.Context, scope OwnerScope, req OCRRequest) (OCRResult, error) {
	if _, err := normalizeOwnerScope(scope); err != nil {
		return OCRResult{}, err
	}
	normalized, err := ValidateOCRRequest(req, MaxOCRImageBytes)
	if err != nil {
		return OCRResult{}, err
	}
	releaseSlot, err := s.acquireGenerationSlot()
	if err != nil {
		return OCRResult{}, err
	}
	defer releaseSlot()

	endpoint, token, err := s.resolveGateway()
	if err != nil {
		return OCRResult{}, err
	}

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
		return OCRResult{}, &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  "Local media gateway on this computer is unreachable.",
		}
	}
	defer func() { _ = httpResp.Body.Close() }()

	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		return OCRResult{}, parseDaemonOCRError(httpResp)
	}

	var result OCRResult
	if err := json.NewDecoder(io.LimitReader(httpResp.Body, 4<<20)).Decode(&result); err != nil {
		return OCRResult{}, fmt.Errorf("%w: decode daemon OCR response", ErrUpstreamFailed)
	}
	if result.Lines == nil {
		result.Lines = []OCRLine{}
	}
	if strings.TrimSpace(result.Model) == "" {
		result.Model = normalized.Model
	}
	return result, nil
}

func parseDaemonOCRError(resp *http.Response) error {
	var envelope struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	_ = json.Unmarshal(body, &envelope)
	code := strings.TrimSpace(envelope.Error.Code)
	msg := sanitizeUpstreamMessage(envelope.Error.Message)
	if msg == "" {
		msg = fmt.Sprintf("Local OCR gateway returned HTTP %d.", resp.StatusCode)
	}
	switch code {
	case "ONNX_ENGINE_NOT_INSTALLED", "OCR_MODEL_NOT_INSTALLED", "MODEL_FILES_MISSING", "OCR_UNAVAILABLE", "LOCAL_MEDIA_NOT_INSTALLED":
		return &UpstreamError{Sentinel: ErrNotInstalled, Code: code, Message: msg}
	case "INVALID_INPUT", "PAYLOAD_TOO_LARGE":
		return &UpstreamError{Sentinel: ErrInvalidInput, Code: code, Message: msg}
	case "LOCAL_MEDIA_BUSY":
		return &UpstreamError{Sentinel: ErrTooManyRequests, Code: code, Message: msg}
	default:
		if resp.StatusCode == http.StatusTooManyRequests {
			return &UpstreamError{Sentinel: ErrTooManyRequests, Code: "LOCAL_MEDIA_BUSY", Message: msg}
		}
		if resp.StatusCode == http.StatusServiceUnavailable {
			return &UpstreamError{Sentinel: ErrUnavailable, Code: "LOCAL_MEDIA_UNAVAILABLE", Message: msg}
		}
		return &UpstreamError{Sentinel: ErrUpstreamFailed, Code: "LOCAL_OCR_FAILED", Message: msg}
	}
}
