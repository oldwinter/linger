package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

func TestLocalMediaMFluxV025StatusContractAndPillowSecurityFloor(t *testing.T) {
	t.Parallel()

	mockMFlux := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/images/generations" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]string{
				{"b64_json": base64.StdEncoding.EncodeToString(testPNGBytes)},
			},
		})
	}))
	defer mockMFlux.Close()

	// 1. Healthy mflux 0.25.0 + Python 3.12.8 + Pillow 13.0.0 on 24 GiB host.
	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
	})
	healthyMFlux, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BaseURL:    mockMFlux.URL,
		HTTPClient: mockMFlux.Client(),
		Arbiter:    arbiter,
		RuntimeProbe: func(context.Context, string) (multimodal.MFluxRuntimeProbe, error) {
			return multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter healthy: %v", err)
	}
	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arbiter,
		MFlux:          healthyMFlux,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	if err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = svc.Close(ctx)
	}()

	client := &http.Client{Timeout: 5 * time.Second}
	statusReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, svc.GatewayURL()+"/v1/local-media/status", nil)
	statusReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	statusResp, err := client.Do(statusReq)
	if err != nil {
		t.Fatalf("GET status: %v", err)
	}
	statusRaw, _ := io.ReadAll(statusResp.Body)
	_ = statusResp.Body.Close()
	if statusResp.StatusCode != http.StatusOK {
		t.Fatalf("GET status = %d body=%s", statusResp.StatusCode, string(statusRaw))
	}
	var statusDoc map[string]any
	if err := json.Unmarshal(statusRaw, &statusDoc); err != nil {
		t.Fatalf("decode status JSON: %v", err)
	}
	if statusDoc["mflux_version"] != "0.25.0" ||
		statusDoc["python_version"] != "3.12.8" ||
		statusDoc["pillow_version"] != "13.0.0" ||
		statusDoc["security_floor_ok"] != true ||
		statusDoc["prequantized_supported"] != true ||
		statusDoc["recommended_quant_tier"] != multimodal.MFluxQuantTierQ4 ||
		statusDoc["small_text_encoder_default"] != true {
		t.Fatalf("unexpected v0.25.0 status payload: %s", string(statusRaw))
	}
	if statusDoc["mflux_capabilities"] == nil || statusDoc["supported_frontier_models"] == nil {
		t.Fatalf("missing mflux_capabilities or supported_frontier_models in %s", string(statusRaw))
	}

	// Generate qwen-image-2.1 via HTTP API and check additive LocalMediaJobRecord fields.
	genReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc.GatewayURL()+"/v1/local-media/images/generations",
		bytes.NewReader([]byte(`{"model":"qwen-image-2.1","prompt":"minimalist mountain poster","quantization":"q4"}`)),
	)
	genReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	genReq.Header.Set("Content-Type", "application/json")
	genResp, err := client.Do(genReq)
	if err != nil {
		t.Fatalf("POST generate: %v", err)
	}
	genRaw, _ := io.ReadAll(genResp.Body)
	_ = genResp.Body.Close()
	if genResp.StatusCode != http.StatusOK {
		t.Fatalf("POST generate = %d body=%s", genResp.StatusCode, string(genRaw))
	}
	var job LocalMediaJobRecord
	if err := json.Unmarshal(genRaw, &job); err != nil {
		t.Fatalf("decode job: %v", err)
	}
	if job.Model != multimodal.PresetQwenImage21ID ||
		job.Quantization != multimodal.MFluxQuantTierQ4 ||
		!job.SmallTextEncoder ||
		!job.PrequantizedFastPath ||
		job.ResolvedRepoID != "mflux-community/qwen-image-2.1-mflux-q4" {
		t.Fatalf("unexpected LocalMediaJobRecord v0.25.0 fields: %+v", job)
	}

	// 2. Vulnerable Pillow 12.1.0 returns HTTP 503 with structured MFLUX_PILLOW_VULNERABLE error code.
	vulnMFlux, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BaseURL:    mockMFlux.URL,
		HTTPClient: mockMFlux.Client(),
		Arbiter:    arbiter,
		RuntimeProbe: func(context.Context, string) (multimodal.MFluxRuntimeProbe, error) {
			return multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "12.1.0",
				Source:        "injected",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter vulnerable: %v", err)
	}
	vulnSvc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arbiter,
		MFlux:          vulnMFlux,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService vuln: %v", err)
	}
	if err := vulnSvc.Start(); err != nil {
		t.Fatalf("Start vuln: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = vulnSvc.Close(ctx)
	}()

	vulnReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		vulnSvc.GatewayURL()+"/v1/local-media/images/generations",
		bytes.NewReader([]byte(`{"model":"iris-3b","prompt":"should block vulnerable pillow"}`)),
	)
	vulnReq.Header.Set("Authorization", "Bearer "+vulnSvc.BearerToken())
	vulnReq.Header.Set("Content-Type", "application/json")
	vulnResp, err := client.Do(vulnReq)
	if err != nil {
		t.Fatalf("POST vuln generate: %v", err)
	}
	vulnRaw, _ := io.ReadAll(vulnResp.Body)
	_ = vulnResp.Body.Close()
	if vulnResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("vulnerable Pillow status = %d, want 503; body=%s", vulnResp.StatusCode, string(vulnRaw))
	}
	var errEnv struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(vulnRaw, &errEnv); err != nil {
		t.Fatalf("decode vuln error: %v", err)
	}
	if errEnv.Error.Code != multimodal.CodeMFluxPillowVulnerable {
		t.Fatalf("error.code = %q, want %q", errEnv.Error.Code, multimodal.CodeMFluxPillowVulnerable)
	}
}
