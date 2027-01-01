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

	var capturedGenReq map[string]any
	mockMFlux := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/images/generations" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&capturedGenReq)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]string{
				{"b64_json": base64.StdEncoding.EncodeToString(testPNGBytes)},
			},
			"quantization":           capturedGenReq["quantization"],
			"small_text_encoder":     capturedGenReq["small_text_encoder"],
			"prequantized_fast_path": true,
			"resolved_repo_id":       "mflux-community/qwen-image-2-1-mflux-q3",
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

	// Generate qwen-image-2.1 via HTTP API and check wire forwarding + peer-confirmed LocalMediaJobRecord fields.
	genReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc.GatewayURL()+"/v1/local-media/images/generations",
		bytes.NewReader([]byte(`{"model":"qwen-image-2.1","prompt":"minimalist mountain poster","quantization":"q3"}`)),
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
	if capturedGenReq["quantization"] != multimodal.MFluxQuantTierQ3 || capturedGenReq["small_text_encoder"] != true {
		t.Fatalf("expected attached request to send quantization and small_text_encoder, got %+v", capturedGenReq)
	}
	var job LocalMediaJobRecord
	if err := json.Unmarshal(genRaw, &job); err != nil {
		t.Fatalf("decode job: %v", err)
	}
	if job.Model != multimodal.PresetQwenImage21ID ||
		job.Quantization != multimodal.MFluxQuantTierQ3 ||
		!job.SmallTextEncoder ||
		!job.PrequantizedFastPath ||
		job.ResolvedRepoID != "mflux-community/qwen-image-2-1-mflux-q3" {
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

func TestLocalMediaMFluxV025R2StatusProjectionAndAttachedWireParity(t *testing.T) {
	t.Parallel()

	var capturedBody map[string]any
	mockPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/images/generations" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&capturedBody)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]string{
				{"b64_json": base64.StdEncoding.EncodeToString(testPNGBytes)},
			},
			"quantization":           capturedBody["quantization"],
			"small_text_encoder":     capturedBody["small_text_encoder"],
			"prequantized_fast_path": true,
			"resolved_repo_id":       "mflux-community/qwen-image-2-1-mflux-q3",
		})
	}))
	defer mockPeer.Close()

	// P3 #13: Legacy 0.24.0 status must preserve known-false booleans identically
	// in BOTH direct MFluxStatus JSON and /v1/local-media/status map.
	arb24 := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
	})
	mflux024, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BaseURL:    mockPeer.URL,
		HTTPClient: mockPeer.Client(),
		Arbiter:    arb24,
		RuntimeProbe: func(context.Context, string) (multimodal.MFluxRuntimeProbe, error) {
			return multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.24.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter 0.24: %v", err)
	}
	directRaw, _ := json.Marshal(mflux024.Status())
	var directMap map[string]any
	_ = json.Unmarshal(directRaw, &directMap)

	svc024, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb24,
		MFlux:          mflux024,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService 0.24: %v", err)
	}
	if err := svc024.Start(); err != nil {
		t.Fatalf("Start 0.24: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = svc024.Close(ctx)
	}()

	client := &http.Client{Timeout: 5 * time.Second}
	stReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, svc024.GatewayURL()+"/v1/local-media/status", nil)
	stReq.Header.Set("Authorization", "Bearer "+svc024.BearerToken())
	stResp, err := client.Do(stReq)
	if err != nil {
		t.Fatalf("GET status 0.24: %v", err)
	}
	stRaw, _ := io.ReadAll(stResp.Body)
	_ = stResp.Body.Close()
	var httpMap map[string]any
	_ = json.Unmarshal(stRaw, &httpMap)

	for _, key := range []string{"prequantized_supported", "small_text_encoder_default", "pillow_vulnerable"} {
		dv, dOK := directMap[key]
		hv, hOK := httpMap[key]
		if !dOK || !hOK || dv != false || hv != false {
			t.Fatalf("projection mismatch for known-false %q: direct=(%v,%v) http=(%v,%v)", key, dv, dOK, hv, hOK)
		}
	}

	// P2 #9 over HTTP: attached 0.24.0 must reject iris-3b with HTTP 503 MFLUX_VERSION_UNSUPPORTED.
	irisReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc024.GatewayURL()+"/v1/local-media/images/generations",
		bytes.NewReader([]byte(`{"model":"iris-3b","prompt":"should reject on attached 0.24.0"}`)),
	)
	irisReq.Header.Set("Authorization", "Bearer "+svc024.BearerToken())
	irisReq.Header.Set("Content-Type", "application/json")
	irisResp, err := client.Do(irisReq)
	if err != nil {
		t.Fatalf("POST iris 0.24: %v", err)
	}
	irisRaw, _ := io.ReadAll(irisResp.Body)
	_ = irisResp.Body.Close()
	if irisResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("attached 0.24.0 iris-3b status = %d, want 503; body=%s", irisResp.StatusCode, string(irisRaw))
	}
	if capturedBody != nil {
		t.Fatalf("attached 0.24.0 must reject iris-3b before HTTP POST, got body=%+v", capturedBody)
	}

	// P2 #8 over HTTP: attached 0.25.0 Qwen q3 sends options on the wire and records peer-confirmed values.
	mflux025, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BaseURL:    mockPeer.URL,
		HTTPClient: mockPeer.Client(),
		Arbiter:    arb24,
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
		t.Fatalf("NewMFluxAdapter 0.25: %v", err)
	}
	svc025, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb24,
		MFlux:          mflux025,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService 0.25: %v", err)
	}
	if err := svc025.Start(); err != nil {
		t.Fatalf("Start 0.25: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = svc025.Close(ctx)
	}()

	qwenReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc025.GatewayURL()+"/v1/local-media/images/generations",
		bytes.NewReader([]byte(`{"model":"qwen-image-2.1","prompt":"minimalist mountain poster","quantization":"q3"}`)),
	)
	qwenReq.Header.Set("Authorization", "Bearer "+svc025.BearerToken())
	qwenReq.Header.Set("Content-Type", "application/json")
	qwenResp, err := client.Do(qwenReq)
	if err != nil {
		t.Fatalf("POST qwen 0.25: %v", err)
	}
	qwenRaw, _ := io.ReadAll(qwenResp.Body)
	_ = qwenResp.Body.Close()
	if qwenResp.StatusCode != http.StatusOK {
		t.Fatalf("POST qwen 0.25 = %d body=%s", qwenResp.StatusCode, string(qwenRaw))
	}
	if capturedBody["quantization"] != multimodal.MFluxQuantTierQ3 || capturedBody["small_text_encoder"] != true {
		t.Fatalf("attached wire request omitted options: %+v", capturedBody)
	}
	var job LocalMediaJobRecord
	if err := json.Unmarshal(qwenRaw, &job); err != nil {
		t.Fatalf("decode job: %v", err)
	}
	if job.Quantization != multimodal.MFluxQuantTierQ3 || !job.SmallTextEncoder || !job.PrequantizedFastPath || job.ResolvedRepoID != "mflux-community/qwen-image-2-1-mflux-q3" {
		t.Fatalf("unexpected confirmed job record: %+v", job)
	}
}
