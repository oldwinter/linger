package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

func TestLocalMediaMFluxV025StatusContractAndPillowSecurityFloor(t *testing.T) {
	t.Parallel()

	var capturedGenReq map[string]any
	var capturedEditQuant string
	mockMFlux := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/images/generations":
			capturedGenReq = nil
			_ = json.NewDecoder(r.Body).Decode(&capturedGenReq)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{
					{"b64_json": base64.StdEncoding.EncodeToString(testPNGBytes)},
				},
				"quantization":           capturedGenReq["quantization"],
				"prequantized_fast_path": true,
				"resolved_repo_id":       "mflux-community/flux2-klein-4b-mflux-q4",
			})
		case "/v1/images/edits":
			if err := r.ParseMultipartForm(4 << 20); err == nil {
				capturedEditQuant = r.FormValue("quantization")
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{
					{"b64_json": base64.StdEncoding.EncodeToString(testPNGBytes)},
				},
				"quantization":           capturedEditQuant,
				"prequantized_fast_path": true,
				"resolved_repo_id":       "mflux-community/flux2-klein-4b-mflux-q3",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockMFlux.Close()

	// 1. Healthy mflux 0.25.0 + Python 3.12.8 + Pillow 13.0.0 on 24 GiB host
	//    with confirmed attached peer quantization-override capability.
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
				MFluxVersion:                 "0.25.0",
				PythonVersion:                "3.12.8",
				PillowVersion:                "13.0.0",
				Source:                       "injected",
				SupportsRequestQuantization:  true,
				SupportsPrequantizedFastPath: true,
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
		statusDoc["pillow_vulnerable"] != false ||
		statusDoc["security_floor_ok"] != true ||
		statusDoc["prequantized_supported"] != true ||
		statusDoc["recommended_quant_tier"] != multimodal.MFluxQuantTierQ4 {
		t.Fatalf("unexpected v0.25.0 status payload: %s", string(statusRaw))
	}
	if statusDoc["mflux_capabilities"] == nil {
		t.Fatalf("missing mflux_capabilities in %s", string(statusRaw))
	}

	// JSON generation with flux2-klein-4b forwards quantization and records job metadata.
	genReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc.GatewayURL()+"/v1/local-media/images/generations",
		bytes.NewReader([]byte(`{"model":"flux2-klein-4b","prompt":"minimalist mountain poster","quantization":"q4"}`)),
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
	if capturedGenReq["quantization"] != multimodal.MFluxQuantTierQ4 {
		t.Fatalf("expected attached request to send quantization=q4, got %+v", capturedGenReq)
	}
	var job LocalMediaJobRecord
	if err := json.Unmarshal(genRaw, &job); err != nil {
		t.Fatalf("decode job: %v", err)
	}
	if job.Model != multimodal.PresetFlux2Klein4BID ||
		job.Quantization != multimodal.MFluxQuantTierQ4 ||
		!job.PrequantizedFastPath ||
		job.ResolvedRepoID != "mflux-community/flux2-klein-4b-mflux-q4" {
		t.Fatalf("unexpected LocalMediaJobRecord v0.25.0 fields: %+v", job)
	}

	// Multipart edit request forwards quantization field cleanly.
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	_ = mw.WriteField("model", multimodal.PresetFlux2Klein4BID)
	_ = mw.WriteField("prompt", "warm studio lighting")
	_ = mw.WriteField("quantization", "q3")
	part, _ := mw.CreateFormFile("image", "ref.png")
	_, _ = part.Write(testPNGBytes)
	_ = mw.Close()

	editReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, svc.GatewayURL()+"/v1/local-media/images/generations", &mp)
	editReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	editReq.Header.Set("Content-Type", mw.FormDataContentType())
	editResp, err := client.Do(editReq)
	if err != nil {
		t.Fatalf("POST multipart edit: %v", err)
	}
	editRaw, _ := io.ReadAll(editResp.Body)
	_ = editResp.Body.Close()
	if editResp.StatusCode != http.StatusOK || capturedEditQuant != multimodal.MFluxQuantTierQ3 {
		t.Fatalf("multipart edit status=%d capturedEditQuant=%q body=%s", editResp.StatusCode, capturedEditQuant, string(editRaw))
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
		bytes.NewReader([]byte(`{"model":"z-image-turbo","prompt":"should block vulnerable pillow"}`)),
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

func TestLocalMediaMFluxV025StatusParityAndOffline503Classification(t *testing.T) {
	t.Parallel()

	mockPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]string{{"b64_json": base64.StdEncoding.EncodeToString(testPNGBytes)}},
		})
	}))
	defer mockPeer.Close()

	// 1. Legacy 0.24.0 status must preserve known-false booleans identically in
	//    direct MFluxStatus JSON and /v1/local-media/status, and reject
	//    unconfirmed attached quantization overrides with HTTP 503.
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

	for _, key := range []string{"prequantized_supported", "pillow_vulnerable"} {
		dv, dOK := directMap[key]
		hv, hOK := httpMap[key]
		if !dOK || !hOK || dv != false || hv != false {
			t.Fatalf("projection mismatch for known-false %q: direct=(%v,%v) http=(%v,%v)", key, dv, dOK, hv, hOK)
		}
	}

	overrideReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc024.GatewayURL()+"/v1/local-media/images/generations",
		bytes.NewReader([]byte(`{"model":"flux2-klein-4b","prompt":"override on unconfirmed peer","quantization":"q3"}`)),
	)
	overrideReq.Header.Set("Authorization", "Bearer "+svc024.BearerToken())
	overrideReq.Header.Set("Content-Type", "application/json")
	overrideResp, err := client.Do(overrideReq)
	if err != nil {
		t.Fatalf("POST override 0.24: %v", err)
	}
	overrideRaw, _ := io.ReadAll(overrideResp.Body)
	_ = overrideResp.Body.Close()
	if overrideResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("unconfirmed peer override status = %d, want 503; body=%s", overrideResp.StatusCode, string(overrideRaw))
	}

	// 2. One-shot CLI missing offline weights maps cleanly to HTTP 503 MFLUX_LOCAL_WEIGHTS_UNAVAILABLE.
	stubBin := filepath.Join(t.TempDir(), "mflux-stub")
	if err := os.WriteFile(stubBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write stub: %v", err)
	}
	offlineMFlux, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BinaryPath:   stubBin,
		ModelBaseDir: t.TempDir(),
		Arbiter:      arb24,
		Env:          []string{"HF_HUB_CACHE=" + t.TempDir()},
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
		t.Fatalf("NewMFluxAdapter offline: %v", err)
	}
	offlineSvc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb24,
		MFlux:          offlineMFlux,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService offline: %v", err)
	}
	if err := offlineSvc.Start(); err != nil {
		t.Fatalf("Start offline: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = offlineSvc.Close(ctx)
	}()

	offReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		offlineSvc.GatewayURL()+"/v1/local-media/images/generations",
		bytes.NewReader([]byte(`{"model":"flux2-klein-4b","prompt":"missing local weights"}`)),
	)
	offReq.Header.Set("Authorization", "Bearer "+offlineSvc.BearerToken())
	offReq.Header.Set("Content-Type", "application/json")
	offResp, err := client.Do(offReq)
	if err != nil {
		t.Fatalf("POST offline: %v", err)
	}
	offRaw, _ := io.ReadAll(offResp.Body)
	_ = offResp.Body.Close()
	if offResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("missing offline weights status = %d, want 503; body=%s", offResp.StatusCode, string(offRaw))
	}
	var offErr struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(offRaw, &offErr); err != nil {
		t.Fatalf("decode offline error: %v", err)
	}
	if offErr.Error.Code != multimodal.CodeMFluxLocalWeightsUnavailable {
		t.Fatalf("error.code = %q, want %q", offErr.Error.Code, multimodal.CodeMFluxLocalWeightsUnavailable)
	}
}
