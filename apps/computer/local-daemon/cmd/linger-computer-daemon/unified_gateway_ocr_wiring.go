package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const defaultOCRProbeTimeout = 2 * time.Second

func newLoopbackOnlyGatewayClient(timeout time.Duration) *http.Client {
	var tr *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		tr = base.Clone()
	} else {
		tr = &http.Transport{
			MaxIdleConns:    16,
			IdleConnTimeout: 60 * time.Second,
		}
	}
	tr.Proxy = nil
	tr.DialContext = netaddr.DialContext(netaddr.PolicyLoopbackOnly, 10*time.Second)
	return &http.Client{
		Transport: tr,
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

type ocrGatewayAdapter struct {
	stateDir     string
	client       *http.Client
	probeTimeout time.Duration
}

type localMediaGatewayDescriptorFile struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

func (a *ocrGatewayAdapter) readLoopbackDescriptor() (endpoint string, token string, ok bool) {
	if a == nil || strings.TrimSpace(a.stateDir) == "" {
		return "", "", false
	}
	cleanState := filepath.Clean(a.stateDir)
	mediaDir := filepath.Join(cleanState, "local-media")
	if info, err := os.Lstat(mediaDir); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", "", false
	}
	descPath := filepath.Join(mediaDir, "gateway.json")
	info, err := os.Lstat(descPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > 64<<10 {
		return "", "", false
	}
	raw, err := os.ReadFile(descPath)
	if err != nil {
		return "", "", false
	}
	var desc localMediaGatewayDescriptorFile
	if err := json.Unmarshal(raw, &desc); err != nil {
		return "", "", false
	}
	validatedURL := validateDirectLoopbackHTTPOrigin(desc.URL)
	tok := strings.TrimSpace(desc.Token)
	if validatedURL == "" || len(tok) < 16 {
		return "", "", false
	}
	return validatedURL, tok, true
}

func validateDirectLoopbackHTTPOrigin(raw string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" || strings.ContainsAny(trimmed, "?#") {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(parsed.Scheme, "http") || parsed.Host == "" || parsed.User != nil {
		return ""
	}
	if parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Port() == "" {
		return ""
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return ""
	}
	return "http://" + parsed.Host
}

func (a *ocrGatewayAdapter) httpClient() *http.Client {
	if a != nil && a.client != nil {
		return a.client
	}
	return newLoopbackOnlyGatewayClient(65 * time.Second)
}

func (a *ocrGatewayAdapter) effectiveProbeTimeout() time.Duration {
	if a != nil && a.probeTimeout > 0 {
		return a.probeTimeout
	}
	return defaultOCRProbeTimeout
}

func isOCRTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func (a *ocrGatewayAdapter) ListOCRModels(ctx context.Context) ([]unifiedgateway.ModelInfo, error) {
	if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
		return nil, context.Canceled
	}
	endpoint, token, ok := a.readLoopbackDescriptor()
	if !ok {
		return nil, &unifiedgateway.GatewayError{
			Code:    "ocr_unavailable",
			Message: "Local OCR runtime is unavailable on this computer.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	probeCtx, cancel := context.WithTimeout(ctx, a.effectiveProbeTimeout())
	defer cancel()
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, endpoint+"/v1/local-media/status?scope=ocr", nil)
	if err != nil {
		return nil, &unifiedgateway.GatewayError{
			Code:    "ocr_unavailable",
			Message: "Local OCR runtime status probe failed.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := a.httpClient().Do(req)
	if err != nil {
		if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
			return nil, context.Canceled
		}
		if errors.Is(probeCtx.Err(), context.DeadlineExceeded) || isOCRTimeoutError(err) {
			return nil, &unifiedgateway.GatewayError{
				Code:    "ocr_probe_timeout",
				Message: "Timed out probing local OCR status.",
				Status:  http.StatusGatewayTimeout,
			}
		}
		if ctx != nil && ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &unifiedgateway.GatewayError{
			Code:    "ocr_unavailable",
			Message: "Local OCR runtime status probe failed.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusGatewayTimeout {
			return nil, &unifiedgateway.GatewayError{
				Code:    "ocr_probe_timeout",
				Message: "Timed out probing local OCR status.",
				Status:  http.StatusGatewayTimeout,
			}
		}
		return nil, &unifiedgateway.GatewayError{
			Code:    "ocr_unavailable",
			Message: "Local OCR runtime status probe failed.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	var status struct {
		OCR struct {
			Installed      bool   `json:"installed"`
			Loaded         bool   `json:"loaded"`
			Model          string `json:"model"`
			ActiveProvider string `json:"active_provider"`
		} `json:"ocr"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 512<<10)).Decode(&status); err != nil {
		if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
			return nil, context.Canceled
		}
		if errors.Is(probeCtx.Err(), context.DeadlineExceeded) || isOCRTimeoutError(err) {
			return nil, &unifiedgateway.GatewayError{
				Code:    "ocr_probe_timeout",
				Message: "Timed out probing local OCR status.",
				Status:  http.StatusGatewayTimeout,
			}
		}
		return nil, &unifiedgateway.GatewayError{
			Code:    "ocr_unavailable",
			Message: "Local OCR runtime status probe failed.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	if !status.OCR.Installed {
		return nil, nil
	}
	modelID := strings.TrimSpace(status.OCR.Model)
	if modelID == "" {
		modelID = "pp-ocrv6-medium"
	}
	state := "idle"
	if status.OCR.Loaded {
		state = "loaded"
	}
	return []unifiedgateway.ModelInfo{{
		ID:             modelID,
		Name:           "PP-OCRv6 Medium (ONNX)",
		Kind:           unifiedgateway.ModelKindOCR,
		Capabilities:   []string{unifiedgateway.CapabilityOCR},
		State:          state,
		Engine:         "onnx-runtime",
		MaxConcurrency: 2,
		Installed:      true,
	}}, nil
}

func (a *ocrGatewayAdapter) Recognize(ctx context.Context, req unifiedgateway.OCRRecognizeInput) (unifiedgateway.OCRRecognizeOutput, error) {
	if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
		return unifiedgateway.OCRRecognizeOutput{}, context.Canceled
	}
	endpoint, token, ok := a.readLoopbackDescriptor()
	if !ok {
		return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "ocr_unavailable",
			Message: "Local OCR runtime is unavailable on this computer.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	encoded, err := json.Marshal(map[string]any{
		"image_base64": base64.StdEncoding.EncodeToString(req.Image),
		"mime_type":    req.MimeType,
		"model":        req.ModelID,
	})
	if err != nil {
		return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "ocr_failed",
			Message: "Local OCR inference failed.",
			Status:  http.StatusBadGateway,
		}
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint+"/v1/local-media/ocr", bytes.NewReader(encoded))
	if err != nil {
		return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "ocr_failed",
			Message: "Local OCR inference failed.",
			Status:  http.StatusBadGateway,
		}
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := a.httpClient().Do(httpReq)
	if err != nil {
		if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
			return unifiedgateway.OCRRecognizeOutput{}, context.Canceled
		}
		if isOCRTimeoutError(err) {
			return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
				Code:    "ocr_timeout",
				Message: "Local OCR inference timed out.",
				Status:  http.StatusGatewayTimeout,
			}
		}
		if ctx != nil && ctx.Err() != nil {
			return unifiedgateway.OCRRecognizeOutput{}, ctx.Err()
		}
		return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "ocr_unavailable",
			Message: "Local OCR worker on this computer is unreachable.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	defer func() { _ = resp.Body.Close() }()

	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if readErr != nil {
		if ctx != nil && errors.Is(ctx.Err(), context.Canceled) {
			return unifiedgateway.OCRRecognizeOutput{}, context.Canceled
		}
		if isOCRTimeoutError(readErr) {
			return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
				Code:    "ocr_timeout",
				Message: "Local OCR inference timed out.",
				Status:  http.StatusGatewayTimeout,
			}
		}
		return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "ocr_failed",
			Message: "Local OCR inference failed.",
			Status:  http.StatusBadGateway,
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return unifiedgateway.OCRRecognizeOutput{}, mapLocalMediaOCRError(resp.StatusCode, rawBody)
	}
	var out unifiedgateway.OCRRecognizeOutput
	if err := json.Unmarshal(rawBody, &out); err != nil {
		return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "ocr_failed",
			Message: "Local OCR inference failed.",
			Status:  http.StatusBadGateway,
		}
	}
	if out.Lines == nil {
		out.Lines = []unifiedgateway.OCRLine{}
	}
	if strings.TrimSpace(out.Model) == "" {
		out.Model = req.ModelID
	}
	return out, nil
}

func mapLocalMediaOCRError(status int, rawBody []byte) error {
	var envelope struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.Unmarshal(rawBody, &envelope)
	code := strings.ToLower(strings.TrimSpace(envelope.Error.Code))
	switch code {
	case "airgap_blocked":
		return &unifiedgateway.GatewayError{
			Code:    "airgap_blocked",
			Message: "Air-Gapped Mode blocked the local OCR request because required local assets are missing.",
			Status:  http.StatusConflict,
		}
	case "payload_too_large":
		return &unifiedgateway.GatewayError{
			Code:    "payload_too_large",
			Message: "Image exceeds the 12 MiB gateway OCR limit.",
			Status:  http.StatusRequestEntityTooLarge,
		}
	case "invalid_input":
		return &unifiedgateway.GatewayError{
			Code:    "invalid_input",
			Message: "Invalid OCR request payload or image.",
			Status:  http.StatusBadRequest,
		}
	case "unknown_ocr_model":
		return &unifiedgateway.GatewayError{
			Code:    "unknown_ocr_model",
			Message: "Requested local OCR model is not supported.",
			Status:  http.StatusBadRequest,
		}
	case "onnx_engine_not_installed":
		return &unifiedgateway.GatewayError{
			Code:    "onnx_engine_not_installed",
			Message: "Local ONNX Runtime engine is not installed on this computer.",
			Status:  http.StatusServiceUnavailable,
		}
	case "ocr_model_not_installed":
		return &unifiedgateway.GatewayError{
			Code:    "ocr_model_not_installed",
			Message: "Required local OCR model weights are not installed on this computer.",
			Status:  http.StatusServiceUnavailable,
		}
	case "model_files_missing":
		return &unifiedgateway.GatewayError{
			Code:    "model_files_missing",
			Message: "Required local OCR model weights are not installed on this computer.",
			Status:  http.StatusServiceUnavailable,
		}
	case "ocr_unavailable", "local_media_not_installed", "local_media_unavailable":
		return &unifiedgateway.GatewayError{
			Code:    "ocr_unavailable",
			Message: "Local OCR runtime is unavailable on this computer.",
			Status:  http.StatusServiceUnavailable,
		}
	case "local_media_timeout":
		return &unifiedgateway.GatewayError{
			Code:    "ocr_timeout",
			Message: "Local OCR inference timed out.",
			Status:  http.StatusGatewayTimeout,
		}
	case "local_media_busy":
		return &unifiedgateway.GatewayError{
			Code:    "ocr_busy",
			Message: "Local OCR worker is busy; retry shortly.",
			Status:  http.StatusTooManyRequests,
		}
	case "memory_budget_exceeded":
		return &unifiedgateway.GatewayError{
			Code:    "memory_budget_exceeded",
			Message: "Local OCR request exceeds available memory budget.",
			Status:  http.StatusConflict,
		}
	case "memory_arbiter_exclusive_lease_active":
		return &unifiedgateway.GatewayError{
			Code:    "memory_arbiter_exclusive_lease_active",
			Message: localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterExclusiveLeaseActive),
			Status:  http.StatusServiceUnavailable,
		}
	case "memory_arbiter_insufficient_headroom":
		return &unifiedgateway.GatewayError{
			Code:    "memory_arbiter_insufficient_headroom",
			Message: localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterInsufficientHeadroom),
			Status:  http.StatusServiceUnavailable,
		}
	default:
		switch status {
		case http.StatusRequestEntityTooLarge:
			return &unifiedgateway.GatewayError{
				Code:    "payload_too_large",
				Message: "Image exceeds the 12 MiB gateway OCR limit.",
				Status:  http.StatusRequestEntityTooLarge,
			}
		case http.StatusBadRequest:
			return &unifiedgateway.GatewayError{
				Code:    "invalid_input",
				Message: "Invalid OCR request payload or image.",
				Status:  http.StatusBadRequest,
			}
		case http.StatusTooManyRequests:
			return &unifiedgateway.GatewayError{
				Code:    "ocr_busy",
				Message: "Local OCR worker is busy; retry shortly.",
				Status:  http.StatusTooManyRequests,
			}
		case http.StatusGatewayTimeout:
			return &unifiedgateway.GatewayError{
				Code:    "ocr_timeout",
				Message: "Local OCR inference timed out.",
				Status:  http.StatusGatewayTimeout,
			}
		case http.StatusServiceUnavailable:
			return &unifiedgateway.GatewayError{
				Code:    "ocr_unavailable",
				Message: "Local OCR runtime is unavailable on this computer.",
				Status:  http.StatusServiceUnavailable,
			}
		default:
			return &unifiedgateway.GatewayError{
				Code:    "ocr_failed",
				Message: "Local OCR inference failed.",
				Status:  http.StatusBadGateway,
			}
		}
	}
}
