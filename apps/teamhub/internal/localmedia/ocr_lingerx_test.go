package localmedia

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

var testPNGHeader = []byte{
	0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
	0x00, 0x00, 0x00, 0x0D, 'I', 'H', 'D', 'R',
}

func TestDetectOCRImageMimeType(t *testing.T) {
	cases := []struct {
		name string
		data []byte
		want string
		ok   bool
	}{
		{name: "png", data: testPNGHeader, want: "image/png", ok: true},
		{name: "jpeg", data: []byte{0xFF, 0xD8, 0xFF, 0xE0}, want: "image/jpeg", ok: true},
		{name: "webp", data: []byte("RIFF\x10\x00\x00\x00WEBP"), want: "image/webp", ok: true},
		{name: "bmp", data: []byte{'B', 'M', 0x00, 0x01}, want: "image/bmp", ok: true},
		{name: "tiff_le", data: []byte{'I', 'I', 0x2A, 0x00}, want: "image/tiff", ok: true},
		{name: "tiff_be", data: []byte{'M', 'M', 0x00, 0x2A}, want: "image/tiff", ok: true},
		{name: "plain_text", data: []byte("hello world"), want: "", ok: false},
		{name: "empty", data: nil, want: "", ok: false},
	}
	for _, tc := range cases {
		got, ok := DetectOCRImageMimeType(tc.data)
		if ok != tc.ok || got != tc.want {
			t.Fatalf("%s: got (%q, %v), want (%q, %v)", tc.name, got, ok, tc.want, tc.ok)
		}
	}
}

func TestRunOCRSuccessAndErrors(t *testing.T) {
	var (
		gotAuth  string
		gotModel string
		gotMime  string
		gotB64   string
		failMode string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/local-media/ocr" {
			http.NotFound(w, r)
			return
		}
		gotAuth = r.Header.Get("Authorization")
		var payload struct {
			ImageBase64 string `json:"image_base64"`
			MimeType    string `json:"mime_type"`
			Model       string `json:"model"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		gotB64 = payload.ImageBase64
		gotMime = payload.MimeType
		gotModel = payload.Model

		switch failMode {
		case "not_installed":
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "OCR_MODEL_NOT_INSTALLED",
					"message": "PP-OCRv6 model is not downloaded.",
				},
			})
			return
		case "airgap":
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "AIRGAP_BLOCKED",
					"message": "Air-gapped mode blocks downloading missing PP-OCRv6 weights.",
				},
			})
			return
		case "too_large":
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "PAYLOAD_TOO_LARGE",
					"message": "Image exceeds size limit.",
				},
			})
			return
		case "timeout":
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "LOCAL_MEDIA_TIMEOUT",
					"message": "Local OCR timed out.",
				},
			})
			return
		case "busy":
			w.WriteHeader(http.StatusTooManyRequests)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "LOCAL_MEDIA_BUSY",
					"message": "OCR worker busy.",
				},
			})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"text": "LingerX OCR 2026",
			"lines": []map[string]any{
				{
					"text":       "LingerX OCR 2026",
					"confidence": 0.992,
					"box":        [][]float64{{10, 10}, {200, 10}, {200, 42}, {10, 42}},
				},
			},
			"latency_ms": 184.5,
			"provider":   "CoreMLExecutionProvider",
			"model":      "pp-ocrv6-medium",
		})
	}))
	defer srv.Close()

	svc := NewService(Config{
		GatewayURL:        srv.URL,
		GatewayToken:      "ocr-token-123",
		GatewayComputerID: "comp_1",
	})
	scope := OwnerScope{TenantID: "tenant_1", AgentID: "agent_1", ComputerID: "comp_1"}

	res, err := svc.RunOCR(context.Background(), scope, OCRRequest{
		ImageBytes: testPNGHeader,
	})
	if err != nil {
		t.Fatalf("RunOCR failed: %v", err)
	}
	if gotAuth != "Bearer ocr-token-123" {
		t.Fatalf("auth header = %q, want Bearer ocr-token-123", gotAuth)
	}
	if gotModel != DefaultOCRModel || gotMime != "image/png" {
		t.Fatalf("model=%q mime=%q, want %q image/png", gotModel, gotMime, DefaultOCRModel)
	}
	if gotB64 != base64.StdEncoding.EncodeToString(testPNGHeader) {
		t.Fatalf("unexpected image_base64 forwarded")
	}
	if res.Text != "LingerX OCR 2026" || len(res.Lines) != 1 || res.Provider != "CoreMLExecutionProvider" {
		t.Fatalf("unexpected OCR result: %+v", res)
	}

	// Reject non-image bytes without calling gateway.
	if _, err := svc.RunOCR(context.Background(), scope, OCRRequest{ImageBytes: []byte("not an image")}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("non-image err = %v, want ErrInvalidInput", err)
	}

	// Missing model maps to ErrNotInstalled.
	failMode = "not_installed"
	if _, err := svc.RunOCR(context.Background(), scope, OCRRequest{ImageBytes: testPNGHeader}); !errors.Is(err, ErrNotInstalled) {
		t.Fatalf("not_installed err = %v, want ErrNotInstalled", err)
	}

	// Busy maps to ErrTooManyRequests.
	failMode = "busy"
	if _, err := svc.RunOCR(context.Background(), scope, OCRRequest{ImageBytes: testPNGHeader}); !errors.Is(err, ErrTooManyRequests) {
		t.Fatalf("busy err = %v, want ErrTooManyRequests", err)
	}

	// Structured error parity: AIRGAP_BLOCKED -> ErrAirgapBlocked, 413 -> ErrPayloadTooLarge, 504 -> ErrTimeout.
	failMode = "airgap"
	if _, err := svc.RunOCR(context.Background(), scope, OCRRequest{ImageBytes: testPNGHeader}); !errors.Is(err, ErrAirgapBlocked) {
		t.Fatalf("airgap err = %v, want ErrAirgapBlocked", err)
	}
	failMode = "too_large"
	if _, err := svc.RunOCR(context.Background(), scope, OCRRequest{ImageBytes: testPNGHeader}); !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("too_large err = %v, want ErrPayloadTooLarge", err)
	}
	failMode = "timeout"
	if _, err := svc.RunOCR(context.Background(), scope, OCRRequest{ImageBytes: testPNGHeader}); !errors.Is(err, ErrTimeout) {
		t.Fatalf("timeout err = %v, want ErrTimeout", err)
	}

	// Unknown OCR model ID must be rejected upfront (never echoed or forwarded).
	failMode = ""
	if _, err := svc.RunOCR(context.Background(), scope, OCRRequest{ImageBytes: testPNGHeader, Model: "alternative-ocr"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("unknown model err = %v, want ErrInvalidInput", err)
	}
}

func TestRunOCRStrictTargetComputerIDMatchOnDescriptor(t *testing.T) {
	called := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		called++
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"text":       "Local A OK",
			"lines":      []any{},
			"latency_ms": 12.0,
			"provider":   "CPUExecutionProvider",
			"model":      DefaultOCRModel,
		})
	}))
	defer srv.Close()

	dir := t.TempDir()
	descPath := filepath.Join(dir, "gateway.json")

	// 1. Descriptor without computer_id MUST NOT match any computer (fail closed to Runner routing).
	if err := os.WriteFile(descPath, []byte(`{"url":"`+srv.URL+`","token":"tok-abc"}`), 0o600); err != nil {
		t.Fatalf("write legacy descriptor: %v", err)
	}
	svc := NewService(Config{GatewayDescriptorFile: descPath})
	if _, err := svc.RunOCR(context.Background(), OwnerScope{TenantID: "t1", AgentID: "a1", ComputerID: "comp_B"}, OCRRequest{ImageBytes: testPNGHeader}); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("missing computer_id err = %v, want ErrComputerMismatch", err)
	}
	if called != 0 {
		t.Fatalf("local gateway must not be called when descriptor lacks computer_id, called=%d", called)
	}

	// 2. Descriptor bound to comp_A rejects comp_B with ErrComputerMismatch and allows comp_A.
	if err := os.WriteFile(descPath, []byte(`{"url":"`+srv.URL+`","token":"tok-abc","computer_id":"comp_A"}`), 0o600); err != nil {
		t.Fatalf("write bound descriptor: %v", err)
	}
	if _, err := svc.RunOCR(context.Background(), OwnerScope{TenantID: "t1", AgentID: "a1", ComputerID: "comp_B"}, OCRRequest{ImageBytes: testPNGHeader}); !errors.Is(err, ErrComputerMismatch) {
		t.Fatalf("mismatched computer_id err = %v, want ErrComputerMismatch", err)
	}
	if called != 0 {
		t.Fatalf("local gateway A must never be called for target comp_B, called=%d", called)
	}
	res, err := svc.RunOCR(context.Background(), OwnerScope{TenantID: "t1", AgentID: "a1", ComputerID: "comp_A"}, OCRRequest{ImageBytes: testPNGHeader})
	if err != nil || res.Text != "Local A OK" || called != 1 {
		t.Fatalf("expected direct local gateway A hit, res=%+v err=%v called=%d", res, err, called)
	}
}

func TestRunOCRBodyReadTimeoutReturnsErrTimeoutAndMalformedJSONReturnsUpstreamFailed(t *testing.T) {
	var mu sync.Mutex
	mode := "stall_body"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		curMode := mode
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		if curMode == "malformed" {
			_, _ = w.Write([]byte(`{"text":`))
			return
		}
		_, _ = w.Write([]byte(`{"text":"partial`))
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		select {
		case <-time.After(320 * time.Millisecond):
		case <-r.Context().Done():
			return
		}
		_, _ = w.Write([]byte(`","lines":[],"latency_ms":320,"provider":"CPUExecutionProvider","model":"pp-ocrv6-medium"}`))
	}))
	defer srv.Close()

	svc := NewService(Config{
		GatewayURL:        srv.URL,
		GatewayToken:      "ocr-token-timeout",
		GatewayComputerID: "comp_1",
	})
	scope := OwnerScope{TenantID: "tenant_1", AgentID: "agent_1", ComputerID: "comp_1"}

	// 1. 200 OK headers + partial flushed JSON + 320ms body stall with 150ms deadline -> ErrTimeout (504), NOT ErrUpstreamFailed (502).
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	_, err := svc.RunOCR(ctx, scope, OCRRequest{ImageBytes: testPNGHeader})
	if !errors.Is(err, ErrTimeout) {
		t.Fatalf("body read timeout err = %v, want ErrTimeout", err)
	}

	// 2. Genuine malformed JSON (EOF without timeout) stays ErrUpstreamFailed (502).
	mu.Lock()
	mode = "malformed"
	mu.Unlock()
	_, err = svc.RunOCR(context.Background(), scope, OCRRequest{ImageBytes: testPNGHeader})
	if !errors.Is(err, ErrUpstreamFailed) || errors.Is(err, ErrTimeout) {
		t.Fatalf("malformed JSON err = %v, want ErrUpstreamFailed (not ErrTimeout)", err)
	}
}
