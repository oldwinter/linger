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
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func allocateLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("allocate loopback port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func writeCopyPNGStub(t *testing.T, path, fixturePNG string) {
	t.Helper()
	script := "#!/bin/sh\n" +
		"out=\"\"\n" +
		"while [ \"$#\" -gt 0 ]; do\n" +
		"  if [ \"$1\" = \"--output\" ]; then out=\"$2\"; shift 2; continue; fi\n" +
		"  shift\n" +
		"done\n" +
		"cp \"" + fixturePNG + "\" \"$out\"\n"
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatalf("write stub %s: %v", path, err)
	}
}

func startTestUnifiedGatewayWithMedia(
	t *testing.T,
	mediaSvc *daemon.LocalMediaService,
	expose map[string]bool,
) (*unifiedgateway.Service, http.Handler, unifiedgateway.StatusSnapshot, string) {
	t.Helper()
	gwSvc, ctrlHandler := newDaemonUnifiedGateway(t.TempDir(), nil, nil, "", nil, nil, mediaSvc)
	if gwSvc == nil {
		t.Fatal("newDaemonUnifiedGateway returned nil")
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		gwSvc.Close(ctx)
	})
	port := allocateLoopbackPort(t)
	if _, err := gwSvc.UpdateConfig(context.Background(), unifiedgateway.ConfigPatch{
		Port:          &port,
		ModelExposure: expose,
	}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	snap, err := gwSvc.Start()
	if err != nil {
		t.Fatalf("gwSvc.Start: %v", err)
	}
	apiKey, _ := gwSvc.SecretAPIKey()
	if apiKey == "" {
		t.Fatal("SecretAPIKey returned empty key")
	}
	return gwSvc, ctrlHandler, snap, apiKey
}

func TestUnifiedGatewayMFluxSecurityFloor503ZeroEvictionAndExposure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	pngBytes := minimalValidTestPNG(t)
	fixturePNG := filepath.Join(tmp, "fixture.png")
	if err := os.WriteFile(fixturePNG, pngBytes, 0o600); err != nil {
		t.Fatalf("write fixture png: %v", err)
	}
	stubBin := filepath.Join(tmp, multimodal.MFluxFlux2CLI)
	writeCopyPNGStub(t, stubBin, fixturePNG)

	var probeState atomic.Value
	probeState.Store(multimodal.MFluxRuntimeProbe{
		MFluxVersion:  "0.25.0",
		PythonVersion: "3.12.8",
		PillowVersion: "12.1.1",
		Source:        "injected",
	})

	var unloadCount atomic.Int32
	var arbiterEvents atomic.Int32
	var llmLoaded atomic.Bool
	llmLoaded.Store(true)
	var llmPinned atomic.Bool

	llmCtrl := multimodal.NewSnapshotLLMController(
		func() *wire.LocalModelsSnapshot {
			if !llmLoaded.Load() {
				return &wire.LocalModelsSnapshot{Available: true}
			}
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "resident-20b-llm", Engine: localmodels.EngineOMLX, State: "loaded", MemoryBytes: 14 << 30},
				},
			}
		},
		func(context.Context, string) error {
			unloadCount.Add(1)
			llmLoaded.Store(false)
			return nil
		},
	)
	llmCtrl.WithPinnedCheck(func(string) bool {
		return llmPinned.Load()
	})

	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      14 << 30,
		PinnedBytes:          1 << 30,
		LLM:                  llmCtrl,
	})
	defer arbiter.Close()

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BinaryPath:                   stubBin,
		Arbiter:                      arbiter,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(context.Context, string) (multimodal.MFluxRuntimeProbe, error) {
			p, _ := probeState.Load().(multimodal.MFluxRuntimeProbe)
			return p, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		Arbiter:        arbiter,
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	mediaSvc.SetArbiterEventSink(func(multimodal.ArbiterEvent) {
		arbiterEvents.Add(1)
	})
	if err := mediaSvc.Start(); err != nil {
		t.Fatalf("mediaSvc.Start: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = mediaSvc.Close(ctx)
	}()

	gwSvc, ctrlHandler, snap, apiKey := startTestUnifiedGatewayWithMedia(t, mediaSvc, map[string]bool{
		multimodal.PresetFlux2Klein4BID: true,
	})

	client := &http.Client{Timeout: 5 * time.Second}
	postPublicGen := func(modelID string) (int, string, string) {
		body := `{"model":"` + modelID + `","prompt":"gateway security floor check","response_format":"b64_json"}`
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, snap.Endpoints.ImagesGenerations, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := client.Do(req)
		if doErr != nil {
			t.Fatalf("POST /v1/images/generations: %v", doErr)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		var errDoc struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(raw, &errDoc)
		return resp.StatusCode, errDoc.Error.Code, string(raw)
	}
	postLocalEdit := func(modelID string) (int, string, string) {
		body := `{"model":"` + modelID + `","prompt":"gateway edit floor check","reference_image_base64":"` + base64.StdEncoding.EncodeToString(pngBytes) + `"}`
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, mediaSvc.GatewayURL()+"/v1/local-media/images/generations", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+mediaSvc.BearerToken())
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := client.Do(req)
		if doErr != nil {
			t.Fatalf("POST /v1/local-media/images/generations (edit): %v", doErr)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		var errDoc struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(raw, &errDoc)
		return resp.StatusCode, errDoc.Error.Code, string(raw)
	}
	getJSON := func(url string) (int, string) {
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, url, nil)
		req.Header.Set("Authorization", "Bearer "+apiKey)
		resp, doErr := client.Do(req)
		if doErr != nil {
			t.Fatalf("GET %s: %v", url, doErr)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp.StatusCode, string(raw)
	}

	const rawUntrustedSecret = "/private/untrusted/secret-token-xyz"
	blockedCases := []struct {
		name       string
		probe      multimodal.MFluxRuntimeProbe
		wantReason string
	}{
		{
			name: "pillow_vulnerable_12_1_1",
			probe: multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "12.1.1",
				Source:        "injected",
			},
			wantReason: multimodal.ReasonMFluxPillowVulnerable,
		},
		{
			name: "python_outdated_3_10_14",
			probe: multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.10.14",
				PillowVersion: "13.0.0",
				Source:        "injected",
			},
			wantReason: multimodal.ReasonMFluxPythonTooOld,
		},
		{
			name:       "runtime_unverified",
			probe:      multimodal.MFluxRuntimeProbe{Source: "unknown"},
			wantReason: multimodal.ReasonMFluxRuntimeUnverified,
		},
		{
			name: "malformed_raw_version_never_echoed",
			probe: multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0 " + rawUntrustedSecret,
				PythonVersion: "3.12.8\n" + rawUntrustedSecret,
				PillowVersion: "13.0.0;" + rawUntrustedSecret,
				Source:        "injected",
			},
			wantReason: multimodal.ReasonMFluxRuntimeUnverified,
		},
	}

	for _, tc := range blockedCases {
		probeState.Store(tc.probe)

		// 1. GET /v1/models and GET /v1/models/{id} surface state="failed" and
		//    additive Track B security_floor fields without echoing raw untrusted strings.
		for _, url := range []string{
			snap.BaseURL + "/models",
			snap.BaseURL + "/models/" + multimodal.PresetFlux2Klein4BID,
		} {
			stCode, stBody := getJSON(url)
			if stCode != http.StatusOK {
				t.Fatalf("%s GET %s status=%d body=%s", tc.name, url, stCode, stBody)
			}
			if !strings.Contains(stBody, `"state":"failed"`) ||
				!strings.Contains(stBody, `"security_floor_ok":false`) ||
				!strings.Contains(stBody, `"security_floor_reason":"`+tc.wantReason+`"`) {
				t.Fatalf("%s GET %s missing expected security-floor metadata: %s", tc.name, url, stBody)
			}
			if strings.Contains(stBody, rawUntrustedSecret) {
				t.Fatalf("%s GET %s echoed raw untrusted string: %s", tc.name, url, stBody)
			}
		}

		// 2. Control socket /v1/unified-gateway/models and /catalog surface image_security_floor.
		for _, ctrlPath := range []string{"/v1/unified-gateway/models", "/v1/unified-gateway/catalog"} {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "http://localhost"+ctrlPath, nil)
			ctrlHandler.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("%s GET %s status=%d body=%s", tc.name, ctrlPath, rec.Code, rec.Body.String())
			}
			ctrlBody := rec.Body.String()
			if !strings.Contains(ctrlBody, `"security_floor_ok":false`) ||
				!strings.Contains(ctrlBody, `"security_floor_reason":"`+tc.wantReason+`"`) {
				t.Fatalf("%s GET %s missing image_security_floor: %s", tc.name, ctrlPath, ctrlBody)
			}
			if strings.Contains(ctrlBody, rawUntrustedSecret) {
				t.Fatalf("%s GET %s echoed raw untrusted string: %s", tc.name, ctrlPath, ctrlBody)
			}
		}

		// 3. Public POST /v1/images/generations fails closed with HTTP 503 image_security_floor_blocked.
		genStatus, genCode, genBody := postPublicGen(multimodal.PresetFlux2Klein4BID)
		if genStatus != http.StatusServiceUnavailable || genCode != multimodal.CodeImageSecurityFloorBlocked {
			t.Fatalf("%s public POST = (%d, %q) body=%s, want (503, %s)",
				tc.name, genStatus, genCode, genBody, multimodal.CodeImageSecurityFloorBlocked)
		}
		if strings.Contains(genBody, rawUntrustedSecret) {
			t.Fatalf("%s public POST echoed raw untrusted string: %s", tc.name, genBody)
		}

		// 4. Local edit endpoint also fails closed with HTTP 503 image_security_floor_blocked.
		editStatus, editCode, editBody := postLocalEdit(multimodal.PresetFlux2Klein4BID)
		if editStatus != http.StatusServiceUnavailable || editCode != multimodal.CodeImageSecurityFloorBlocked {
			t.Fatalf("%s edit POST = (%d, %q) body=%s, want (503, %s)",
				tc.name, editStatus, editCode, editBody, multimodal.CodeImageSecurityFloorBlocked)
		}
		if strings.Contains(editBody, rawUntrustedSecret) {
			t.Fatalf("%s edit POST echoed raw untrusted string: %s", tc.name, editBody)
		}
	}

	if unloadCount.Load() != 0 || arbiterEvents.Load() != 0 {
		t.Fatalf("blocked security-floor requests triggered arbiter/eviction (unloads=%d arbiterEvents=%d), want (0, 0)",
			unloadCount.Load(), arbiterEvents.Load())
	}

	// Unexposed + blocked preserves exposure policy (404 model_not_exposed).
	if _, err := gwSvc.UpdateConfig(context.Background(), unifiedgateway.ConfigPatch{
		ModelExposure: map[string]bool{multimodal.PresetFlux2Klein4BID: false},
	}); err != nil {
		t.Fatalf("unexpose flux2: %v", err)
	}
	unexpStatus, unexpCode, _ := postPublicGen(multimodal.PresetFlux2Klein4BID)
	if unexpStatus != http.StatusNotFound || unexpCode != "model_not_exposed" {
		t.Fatalf("unexposed blocked = (%d, %q), want (404, model_not_exposed)", unexpStatus, unexpCode)
	}

	// Re-expose + compliant runtime restores state="idle", additive fields, and HTTP 200.
	if _, err := gwSvc.UpdateConfig(context.Background(), unifiedgateway.ConfigPatch{
		ModelExposure: map[string]bool{multimodal.PresetFlux2Klein4BID: true},
	}); err != nil {
		t.Fatalf("re-expose flux2: %v", err)
	}
	probeState.Store(multimodal.MFluxRuntimeProbe{
		MFluxVersion:  "0.25.0",
		PythonVersion: "3.12.8",
		PillowVersion: "13.0.0",
		Source:        "injected",
	})
	okModelsStatus, okModelsBody := getJSON(snap.BaseURL + "/models/" + multimodal.PresetFlux2Klein4BID)
	if okModelsStatus != http.StatusOK ||
		!strings.Contains(okModelsBody, `"state":"idle"`) ||
		!strings.Contains(okModelsBody, `"security_floor_ok":true`) ||
		!strings.Contains(okModelsBody, `"mflux_version":"0.25.0"`) ||
		!strings.Contains(okModelsBody, `"mflux_v025_capable":true`) ||
		!strings.Contains(okModelsBody, `"python_version":"3.12.8"`) ||
		!strings.Contains(okModelsBody, `"pillow_version":"13.0.0"`) ||
		!strings.Contains(okModelsBody, `"pillow_vulnerable":false`) ||
		strings.Contains(okModelsBody, `"security_floor_reason"`) {
		t.Fatalf("compliant GET /v1/models/{id} = %d body=%s", okModelsStatus, okModelsBody)
	}

	okStatus, okCode, okBody := postPublicGen(multimodal.PresetFlux2Klein4BID)
	if okStatus != http.StatusOK || okCode != "" {
		t.Fatalf("compliant public POST = (%d, %q) body=%s, want (200, \"\")", okStatus, okCode, okBody)
	}
	if unloadCount.Load() != 1 {
		t.Fatalf("compliant generation unloadCount = %d, want 1", unloadCount.Load())
	}

	// Existing MemoryArbiter 503 budget refusal is preserved when compliant LLM is pinned.
	llmLoaded.Store(true)
	llmPinned.Store(true)
	budgetStatus, budgetCode, budgetBody := postPublicGen(multimodal.PresetFlux2Klein4BID)
	if budgetStatus != http.StatusServiceUnavailable ||
		budgetCode != strings.ToLower(localmodels.CodeMemoryArbiterInsufficientHeadroom) ||
		!strings.Contains(budgetBody, `"retryable":true`) {
		t.Fatalf("pinned-LLM budget refusal = (%d, %q) body=%s, want 503 retryable %s",
			budgetStatus, budgetCode, budgetBody, strings.ToLower(localmodels.CodeMemoryArbiterInsufficientHeadroom))
	}

	// Truly absent preset returns 404 model_not_found.
	missStatus, missCode, _ := postPublicGen("nonexistent-image-model")
	if missStatus != http.StatusNotFound || missCode != "model_not_found" {
		t.Fatalf("absent preset = (%d, %q), want (404, model_not_found)", missStatus, missCode)
	}
}

func TestUnifiedGatewayMFluxBrokenManagedLauncher503ZeroEviction(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX launcher shebang test")
	}
	t.Parallel()

	toolsDir := t.TempDir()
	engineRoot := filepath.Join(toolsDir, "multimodal", "mflux")
	binDir := filepath.Join(engineRoot, "venv", "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatalf("mkdir binDir: %v", err)
	}
	stalePy := filepath.Join(toolsDir, "multimodal", ".mflux.tmp-stale", "venv", "bin", "python")
	staleScript := "#!" + stalePy + "\nprint('broken')\n"
	bins := map[string]string{}
	for _, name := range []string{
		multimodal.MFluxFlux2CLI,
		multimodal.MFluxFlux2EditCLI,
		multimodal.MFluxZImageTurboCLI,
	} {
		p := filepath.Join(binDir, name)
		if err := os.WriteFile(p, []byte(staleScript), 0o700); err != nil {
			t.Fatalf("write launcher %s: %v", name, err)
		}
		bins[name] = p
	}
	manifestRaw, _ := json.Marshal(map[string]any{
		"engine_id":      "mflux",
		"version":        "0.25.0",
		"python_version": "3.12.8",
		"pillow_version": "13.0.0",
	})
	if err := os.WriteFile(filepath.Join(engineRoot, ".installed.json"), manifestRaw, 0o600); err != nil {
		t.Fatalf("write manifest: %v", err)
	}

	var unloadCount atomic.Int32
	var arbiterEvents atomic.Int32
	llmCtrl := multimodal.NewSnapshotLLMController(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "resident-20b-llm", Engine: localmodels.EngineOMLX, State: "loaded", MemoryBytes: 14 << 30},
				},
			}
		},
		func(context.Context, string) error {
			unloadCount.Add(1)
			return nil
		},
	)
	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
		LLM:                  llmCtrl,
	})
	defer arbiter.Close()

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		LookPath: func(file string) (string, error) {
			if p, ok := bins[file]; ok {
				return p, nil
			}
			return "", errors.New("not found")
		},
		Arbiter:                      arbiter,
		RequireVerifiedSecurityFloor: true,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		Arbiter:        arbiter,
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	mediaSvc.SetArbiterEventSink(func(multimodal.ArbiterEvent) {
		arbiterEvents.Add(1)
	})
	if err := mediaSvc.Start(); err != nil {
		t.Fatalf("mediaSvc.Start: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = mediaSvc.Close(ctx)
	}()

	_, _, snap, apiKey := startTestUnifiedGatewayWithMedia(t, mediaSvc, map[string]bool{
		multimodal.PresetFlux2Klein4BID: true,
	})

	client := &http.Client{Timeout: 5 * time.Second}

	// Public POST /v1/images/generations fails closed with 503 image_security_floor_blocked.
	req, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		snap.Endpoints.ImagesGenerations,
		strings.NewReader(`{"model":"flux2-klein-4b","prompt":"broken launcher public test","response_format":"b64_json"}`),
	)
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/images/generations: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("broken launcher public status = %d, want 503; body=%s", resp.StatusCode, string(raw))
	}
	var errDoc struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &errDoc); err != nil {
		t.Fatalf("decode error JSON: %v", err)
	}
	if errDoc.Error.Code != multimodal.CodeImageSecurityFloorBlocked {
		t.Fatalf("broken launcher public code = %q, want %q", errDoc.Error.Code, multimodal.CodeImageSecurityFloorBlocked)
	}

	// Edit mode on LocalMediaService also fails closed with 503 image_security_floor_blocked.
	editBody := `{"model":"flux2-klein-4b","prompt":"broken launcher edit","reference_image_base64":"` +
		base64.StdEncoding.EncodeToString(minimalValidTestPNG(t)) + `"}`
	editReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		mediaSvc.GatewayURL()+"/v1/local-media/images/generations",
		strings.NewReader(editBody),
	)
	editReq.Header.Set("Authorization", "Bearer "+mediaSvc.BearerToken())
	editReq.Header.Set("Content-Type", "application/json")
	editResp, err := client.Do(editReq)
	if err != nil {
		t.Fatalf("POST edit: %v", err)
	}
	editRaw, _ := io.ReadAll(editResp.Body)
	_ = editResp.Body.Close()
	if editResp.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(editRaw), multimodal.CodeImageSecurityFloorBlocked) {
		t.Fatalf("broken launcher edit = (%d, %s), want 503 %s", editResp.StatusCode, string(editRaw), multimodal.CodeImageSecurityFloorBlocked)
	}
	if unloadCount.Load() != 0 || arbiterEvents.Load() != 0 {
		t.Fatalf("broken launcher evicted resident LLM (unloads=%d arbiterEvents=%d), want (0, 0)",
			unloadCount.Load(), arbiterEvents.Load())
	}
}

func TestUnifiedGatewayMFluxSingleProbePerPostRequest(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	fixturePNG := filepath.Join(tmp, "fixture.png")
	if err := os.WriteFile(fixturePNG, minimalValidTestPNG(t), 0o600); err != nil {
		t.Fatalf("write fixture png: %v", err)
	}
	fluxBin := filepath.Join(tmp, multimodal.MFluxFlux2CLI)
	editBin := filepath.Join(tmp, multimodal.MFluxFlux2EditCLI)
	zBin := filepath.Join(tmp, multimodal.MFluxZImageTurboCLI)
	writeCopyPNGStub(t, fluxBin, fixturePNG)
	writeCopyPNGStub(t, editBin, fixturePNG)
	writeCopyPNGStub(t, zBin, fixturePNG)

	bins := map[string]string{
		multimodal.MFluxFlux2CLI:       fluxBin,
		multimodal.MFluxFlux2EditCLI:   editBin,
		multimodal.MFluxZImageTurboCLI: zBin,
	}

	var totalProbes atomic.Int32
	var fluxProbes atomic.Int32
	var editProbes atomic.Int32
	var zProbes atomic.Int32
	var mode atomic.Int32 // 0 = blocked pillow, 1 = z-image timeout, 2 = healthy

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		LookPath: func(file string) (string, error) {
			if p, ok := bins[file]; ok {
				return p, nil
			}
			return "", errors.New("not found")
		},
		ProbeTimeout:                 120 * time.Millisecond,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(ctx context.Context, bin string) (multimodal.MFluxRuntimeProbe, error) {
			totalProbes.Add(1)
			switch filepath.Clean(bin) {
			case filepath.Clean(fluxBin):
				fluxProbes.Add(1)
			case filepath.Clean(editBin):
				editProbes.Add(1)
			case filepath.Clean(zBin):
				zProbes.Add(1)
			}
			switch mode.Load() {
			case 0:
				return multimodal.MFluxRuntimeProbe{
					MFluxVersion:  "0.25.0",
					PythonVersion: "3.12.8",
					PillowVersion: "12.1.1",
					Source:        "injected",
				}, nil
			case 1:
				if filepath.Clean(bin) == filepath.Clean(zBin) {
					<-ctx.Done()
					return multimodal.MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
				}
				return multimodal.MFluxRuntimeProbe{
					MFluxVersion:  "0.25.0",
					PythonVersion: "3.12.8",
					PillowVersion: "13.0.0",
					Source:        "injected",
				}, nil
			default:
				return multimodal.MFluxRuntimeProbe{
					MFluxVersion:  "0.25.0",
					PythonVersion: "3.12.8",
					PillowVersion: "13.0.0",
					Source:        "injected",
				}, nil
			}
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = mediaSvc.Close(ctx)
	}()

	_, _, snap, apiKey := startTestUnifiedGatewayWithMedia(t, mediaSvc, map[string]bool{
		multimodal.PresetFlux2Klein4BID: true,
		multimodal.PresetZImageTurboID:  true,
	})

	client := &http.Client{Timeout: 5 * time.Second}
	resetCounters := func() {
		totalProbes.Store(0)
		fluxProbes.Store(0)
		editProbes.Store(0)
		zProbes.Store(0)
	}
	postGen := func(body string) (int, string) {
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, snap.Endpoints.ImagesGenerations, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := client.Do(req)
		if doErr != nil {
			t.Fatalf("POST /v1/images/generations: %v", doErr)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp.StatusCode, string(raw)
	}

	// 1. Single blocked POST for flux2-klein-4b runs <= 1 probe total and 0 on edit/z-image.
	mode.Store(0)
	resetCounters()
	st, body := postGen(`{"model":"flux2-klein-4b","prompt":"single probe blocked","response_format":"b64_json"}`)
	if st != http.StatusServiceUnavailable || !strings.Contains(body, multimodal.CodeImageSecurityFloorBlocked) {
		t.Fatalf("blocked POST = (%d, %s), want 503 %s", st, body, multimodal.CodeImageSecurityFloorBlocked)
	}
	if totalProbes.Load() != 1 || fluxProbes.Load() != 1 || editProbes.Load() != 0 || zProbes.Load() != 0 {
		t.Fatalf("blocked POST probes = (total=%d flux=%d edit=%d z=%d), want (1, 1, 0, 0)",
			totalProbes.Load(), fluxProbes.Load(), editProbes.Load(), zProbes.Load())
	}

	// 2. Single timed-out POST for z-image-turbo runs <= 1 probe total (no 3x timeout multiplication).
	mode.Store(1)
	resetCounters()
	st, body = postGen(`{"model":"z-image-turbo","prompt":"single probe timeout","response_format":"b64_json"}`)
	if st != http.StatusServiceUnavailable || !strings.Contains(body, multimodal.CodeImageSecurityFloorBlocked) {
		t.Fatalf("timed-out z-image POST = (%d, %s), want 503 %s", st, body, multimodal.CodeImageSecurityFloorBlocked)
	}
	if totalProbes.Load() != 1 || zProbes.Load() != 1 || fluxProbes.Load() != 0 || editProbes.Load() != 0 {
		t.Fatalf("timed-out z-image POST probes = (total=%d flux=%d edit=%d z=%d), want (1, 0, 0, 1)",
			totalProbes.Load(), fluxProbes.Load(), editProbes.Load(), zProbes.Load())
	}

	// 3. Single healthy POST with n=2 runs <= 1 probe total (request-scoped memoization across batch).
	mode.Store(2)
	resetCounters()
	st, body = postGen(`{"model":"flux2-klein-4b","prompt":"single probe batch n=2","n":2,"response_format":"b64_json"}`)
	if st != http.StatusOK {
		t.Fatalf("healthy n=2 POST = (%d, %s), want 200", st, body)
	}
	if totalProbes.Load() > 1 || fluxProbes.Load() > 1 || editProbes.Load() != 0 || zProbes.Load() != 0 {
		t.Fatalf("healthy n=2 POST probes = (total=%d flux=%d edit=%d z=%d), want (<=1, <=1, 0, 0)",
			totalProbes.Load(), fluxProbes.Load(), editProbes.Load(), zProbes.Load())
	}

	// 4. GET /v1/models/flux2-klein-4b probes only flux2-klein-4b (<= 1 probe, 0 z-image/edit probes).
	resetCounters()
	getReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, snap.BaseURL+"/models/flux2-klein-4b", nil)
	getReq.Header.Set("Authorization", "Bearer "+apiKey)
	getResp, err := client.Do(getReq)
	if err != nil {
		t.Fatalf("GET /v1/models/flux2-klein-4b: %v", err)
	}
	_, _ = io.ReadAll(getResp.Body)
	_ = getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/models/flux2-klein-4b status = %d, want 200", getResp.StatusCode)
	}
	if totalProbes.Load() != 1 || fluxProbes.Load() != 1 || editProbes.Load() != 0 || zProbes.Load() != 0 {
		t.Fatalf("GET /v1/models/flux2-klein-4b probes = (total=%d flux=%d edit=%d z=%d), want (1, 1, 0, 0)",
			totalProbes.Load(), fluxProbes.Load(), editProbes.Load(), zProbes.Load())
	}

	// 5. GET /v1/models probes each exposed gen preset at most once and skips edit-only binary.
	resetCounters()
	listReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, snap.BaseURL+"/models", nil)
	listReq.Header.Set("Authorization", "Bearer "+apiKey)
	listResp, err := client.Do(listReq)
	if err != nil {
		t.Fatalf("GET /v1/models: %v", err)
	}
	_, _ = io.ReadAll(listResp.Body)
	_ = listResp.Body.Close()
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/models status = %d, want 200", listResp.StatusCode)
	}
	if fluxProbes.Load() != 1 || zProbes.Load() != 1 || editProbes.Load() != 0 {
		t.Fatalf("GET /v1/models probes = (flux=%d edit=%d z=%d), want (1, 0, 1)",
			fluxProbes.Load(), editProbes.Load(), zProbes.Load())
	}
}

func TestUnifiedGatewayMFluxContextCancellationZeroTrailingWork(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	bins := map[string]string{
		multimodal.MFluxFlux2CLI:       filepath.Join(tmp, multimodal.MFluxFlux2CLI),
		multimodal.MFluxFlux2EditCLI:   filepath.Join(tmp, multimodal.MFluxFlux2EditCLI),
		multimodal.MFluxZImageTurboCLI: filepath.Join(tmp, multimodal.MFluxZImageTurboCLI),
	}
	for _, p := range bins {
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write stub %s: %v", p, err)
		}
	}

	var lookPathCalls atomic.Int32
	var probeCalls atomic.Int32
	var lookupsAtCancel atomic.Int32
	var probeEntered chan struct{}
	var probeCanceled chan struct{}
	var probeGateMu sync.Mutex

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		LookPath: func(file string) (string, error) {
			lookPathCalls.Add(1)
			if p, ok := bins[file]; ok {
				return p, nil
			}
			return "", errors.New("not found")
		},
		ProbeTimeout:                 3 * time.Second,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(ctx context.Context, _ string) (multimodal.MFluxRuntimeProbe, error) {
			probeCalls.Add(1)
			lookupsAtCancel.Store(lookPathCalls.Load())
			probeGateMu.Lock()
			entered := probeEntered
			canceled := probeCanceled
			probeGateMu.Unlock()
			if entered != nil {
				select {
				case entered <- struct{}{}:
				default:
				}
			}
			<-ctx.Done()
			if canceled != nil {
				select {
				case canceled <- struct{}{}:
				default:
				}
			}
			return multimodal.MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = mediaSvc.Close(ctx)
	}()

	gwSvc, ctrlHandler, snap, apiKey := startTestUnifiedGatewayWithMedia(t, mediaSvc, map[string]bool{
		multimodal.PresetFlux2Klein4BID: true,
		multimodal.PresetZImageTurboID:  true,
	})

	// 1. Pre-canceled context on imageGatewayAdapter, control HTTP, and Service methods
	//    triggers 0 LookPath calls and 0 probes.
	lookPathCalls.Store(0)
	probeCalls.Store(0)

	preCanceled, cancelPre := context.WithCancel(context.Background())
	cancelPre()

	imgAdapter := &imageGatewayAdapter{media: mediaSvc}
	if models := imgAdapter.ListImageModels(preCanceled); len(models) != 0 {
		t.Fatalf("pre-canceled ListImageModels = %+v, want empty", models)
	}
	if _, genErr := imgAdapter.GenerateImages(preCanceled, unifiedgateway.ImageGenerateInput{
		ModelID: multimodal.PresetFlux2Klein4BID,
		Prompt:  "pre-canceled",
		Width:   512,
		Height:  512,
		N:       1,
	}); !errors.Is(genErr, context.Canceled) {
		t.Fatalf("pre-canceled GenerateImages err = %v, want context.Canceled", genErr)
	}
	_ = gwSvc.Models(preCanceled)
	_ = gwSvc.Status(preCanceled)
	_ = gwSvc.Catalog(preCanceled, false)
	for _, ctrlPath := range []string{"/v1/unified-gateway/status", "/v1/unified-gateway/models", "/v1/unified-gateway/catalog"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "http://localhost"+ctrlPath, nil).WithContext(preCanceled)
		ctrlHandler.ServeHTTP(rec, req)
	}
	if lookPathCalls.Load() != 0 || probeCalls.Load() != 0 {
		t.Fatalf("pre-canceled context performed LookPath=%d probes=%d, want (0, 0)",
			lookPathCalls.Load(), probeCalls.Load())
	}

	// 2. Mid-flight client cancellation during GET /v1/models stops after probe 1 with
	//    0 trailing LookPath calls and 0 trailing probes.
	lookPathCalls.Store(0)
	probeCalls.Store(0)
	enteredCh := make(chan struct{}, 2)
	canceledCh := make(chan struct{}, 2)
	probeGateMu.Lock()
	probeEntered = enteredCh
	probeCanceled = canceledCh
	probeGateMu.Unlock()

	midCtx, cancelMid := context.WithCancel(context.Background())
	doneGet := make(chan struct{})
	go func() {
		defer close(doneGet)
		req, _ := http.NewRequestWithContext(midCtx, http.MethodGet, snap.BaseURL+"/models", nil)
		req.Header.Set("Authorization", "Bearer "+apiKey)
		resp, doErr := http.DefaultClient.Do(req)
		if doErr == nil {
			_ = resp.Body.Close()
		}
	}()
	select {
	case <-enteredCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for GET /v1/models probe 1 to start")
	}
	cancelMid()
	select {
	case <-canceledCh:
	case <-time.After(3 * time.Second):
		t.Fatal("GET /v1/models probe did not observe r.Context() cancellation")
	}
	<-doneGet
	// Wait briefly for server goroutine to unwind and verify zero trailing calls.
	deadline := time.Now().Add(2 * time.Second)
	for gwSvc.ActiveRequestCount() > 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("mid-flight canceled GET /v1/models started %d probes, want 1", probeCalls.Load())
	}
	if trailing := lookPathCalls.Load() - lookupsAtCancel.Load(); trailing != 0 {
		t.Fatalf("mid-flight canceled GET /v1/models performed %d trailing LookPath calls, want 0", trailing)
	}

	// 3. Mid-flight client cancellation during POST /v1/images/generations aborts probe
	//    immediately with 0 trailing LookPath calls and 0 trailing probes.
	lookPathCalls.Store(0)
	probeCalls.Store(0)
	enteredPost := make(chan struct{}, 2)
	canceledPost := make(chan struct{}, 2)
	probeGateMu.Lock()
	probeEntered = enteredPost
	probeCanceled = canceledPost
	probeGateMu.Unlock()

	postCtx, cancelPost := context.WithCancel(context.Background())
	donePost := make(chan struct{})
	go func() {
		defer close(donePost)
		req, _ := http.NewRequestWithContext(
			postCtx,
			http.MethodPost,
			snap.Endpoints.ImagesGenerations,
			strings.NewReader(`{"model":"flux2-klein-4b","prompt":"mid-flight cancel","response_format":"b64_json"}`),
		)
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr == nil {
			_ = resp.Body.Close()
		}
	}()
	select {
	case <-enteredPost:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for POST /v1/images/generations probe to start")
	}
	cancelPost()
	select {
	case <-canceledPost:
	case <-time.After(3 * time.Second):
		t.Fatal("POST /v1/images/generations probe did not observe r.Context() cancellation")
	}
	<-donePost
	deadline = time.Now().Add(2 * time.Second)
	for gwSvc.ActiveRequestCount() > 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("mid-flight canceled POST /v1/images/generations started %d probes, want 1", probeCalls.Load())
	}
	if trailing := lookPathCalls.Load() - lookupsAtCancel.Load(); trailing != 0 {
		t.Fatalf("mid-flight canceled POST /v1/images/generations performed %d trailing LookPath calls, want 0", trailing)
	}
}

func TestUnifiedGatewayMFluxConcurrentZImageTimeoutNeverPoisonsHealthyFlux(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	fixturePNG := filepath.Join(tmp, "fixture.png")
	if err := os.WriteFile(fixturePNG, minimalValidTestPNG(t), 0o600); err != nil {
		t.Fatalf("write fixture png: %v", err)
	}
	fluxBin := filepath.Join(tmp, multimodal.MFluxFlux2CLI)
	zBin := filepath.Join(tmp, multimodal.MFluxZImageTurboCLI)
	writeCopyPNGStub(t, fluxBin, fixturePNG)
	writeCopyPNGStub(t, zBin, fixturePNG)

	bins := map[string]string{
		multimodal.MFluxFlux2CLI:       fluxBin,
		multimodal.MFluxZImageTurboCLI: zBin,
	}

	zProbeStarted := make(chan struct{})
	var markZStarted sync.Once

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		LookPath: func(file string) (string, error) {
			if p, ok := bins[file]; ok {
				return p, nil
			}
			return "", errors.New("not found")
		},
		ProbeTimeout:                 120 * time.Millisecond,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(ctx context.Context, bin string) (multimodal.MFluxRuntimeProbe, error) {
			if filepath.Clean(bin) == filepath.Clean(zBin) {
				markZStarted.Do(func() { close(zProbeStarted) })
				<-ctx.Done()
				return multimodal.MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
			}
			return multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = mediaSvc.Close(ctx)
	}()

	_, _, snap, apiKey := startTestUnifiedGatewayWithMedia(t, mediaSvc, map[string]bool{
		multimodal.PresetFlux2Klein4BID: true,
		multimodal.PresetZImageTurboID:  true,
	})

	client := &http.Client{Timeout: 5 * time.Second}
	postGen := func(modelID string) (int, []byte, error) {
		body := `{"model":"` + modelID + `","prompt":"concurrent isolation","response_format":"b64_json"}`
		req, reqErr := http.NewRequestWithContext(t.Context(), http.MethodPost, snap.Endpoints.ImagesGenerations, strings.NewReader(body))
		if reqErr != nil {
			return 0, nil, reqErr
		}
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := client.Do(req)
		if doErr != nil {
			return 0, nil, doErr
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp.StatusCode, raw, nil
	}

	var wg sync.WaitGroup
	var zStatus int
	var zBody []byte
	var zErr error
	wg.Add(1)
	go func() {
		defer wg.Done()
		zStatus, zBody, zErr = postGen(multimodal.PresetZImageTurboID)
	}()

	select {
	case <-zProbeStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for z-image probe to start")
	}

	var fluxStatus int
	var fluxBody []byte
	var fluxErr error
	var modelsStatus int
	var modelsBody []byte
	var modelsErr error
	var fluxModelStatus int
	var fluxModelBody []byte
	var fluxModelErr error
	wg.Add(3)
	go func() {
		defer wg.Done()
		fluxStatus, fluxBody, fluxErr = postGen(multimodal.PresetFlux2Klein4BID)
	}()
	go func() {
		defer wg.Done()
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, snap.BaseURL+"/models", nil)
		req.Header.Set("Authorization", "Bearer "+apiKey)
		resp, doErr := client.Do(req)
		if doErr != nil {
			modelsErr = doErr
			return
		}
		modelsStatus = resp.StatusCode
		modelsBody, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
	}()
	go func() {
		defer wg.Done()
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, snap.BaseURL+"/models/"+multimodal.PresetFlux2Klein4BID, nil)
		req.Header.Set("Authorization", "Bearer "+apiKey)
		resp, doErr := client.Do(req)
		if doErr != nil {
			fluxModelErr = doErr
			return
		}
		fluxModelStatus = resp.StatusCode
		fluxModelBody, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
	}()
	wg.Wait()

	if zErr != nil {
		t.Fatalf("z-image POST error: %v", zErr)
	}
	if zStatus != http.StatusServiceUnavailable || !strings.Contains(string(zBody), multimodal.CodeImageSecurityFloorBlocked) {
		t.Fatalf("z-image POST = (%d, %s), want 503 %s", zStatus, string(zBody), multimodal.CodeImageSecurityFloorBlocked)
	}
	if fluxErr != nil {
		t.Fatalf("concurrent healthy Flux POST error: %v", fluxErr)
	}
	if fluxStatus != http.StatusOK {
		t.Fatalf("concurrent healthy Flux POST status = %d (false-positive 503?), body=%s", fluxStatus, string(fluxBody))
	}
	if fluxModelErr != nil || fluxModelStatus != http.StatusOK || !strings.Contains(string(fluxModelBody), `"security_floor_ok":true`) {
		t.Fatalf("concurrent GET /v1/models/flux2-klein-4b = (%d, %v, %s)", fluxModelStatus, fluxModelErr, string(fluxModelBody))
	}

	// Verify mixed-health GET /v1/models keeps flux2-klein-4b healthy without
	// leaking z-image-turbo's security_floor_ok=false or advisories.
	if modelsErr != nil || modelsStatus != http.StatusOK {
		t.Fatalf("concurrent GET /v1/models = (%d, %v)", modelsStatus, modelsErr)
	}
	var listDoc struct {
		Data []struct {
			ID     string         `json:"id"`
			Linger map[string]any `json:"linger"`
		} `json:"data"`
	}
	if err := json.Unmarshal(modelsBody, &listDoc); err != nil {
		t.Fatalf("decode /v1/models: %v", err)
	}
	byID := make(map[string]map[string]any, len(listDoc.Data))
	for _, row := range listDoc.Data {
		byID[row.ID] = row.Linger
	}
	fluxMeta := byID[multimodal.PresetFlux2Klein4BID]
	if ok, _ := fluxMeta["security_floor_ok"].(bool); !ok {
		t.Fatalf("flux2-klein-4b in mixed /v1/models expected security_floor_ok=true, got %+v", fluxMeta)
	}
	if _, hasAdv := fluxMeta["security_advisories"]; hasAdv {
		t.Fatalf("healthy flux2-klein-4b leaked z-image advisories: %+v", fluxMeta)
	}
	zMeta := byID[multimodal.PresetZImageTurboID]
	if ok, has := zMeta["security_floor_ok"].(bool); !has || ok {
		t.Fatalf("z-image-turbo in mixed /v1/models expected security_floor_ok=false, got %+v", zMeta)
	}
	if zMeta["state"] != "failed" {
		t.Fatalf("z-image-turbo state = %v, want failed", zMeta["state"])
	}
}

func TestUnifiedGatewayMFluxOverlappingSameBinaryTransientTimeoutIsolated(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	fixturePNG := filepath.Join(tmp, "fixture.png")
	if err := os.WriteFile(fixturePNG, minimalValidTestPNG(t), 0o600); err != nil {
		t.Fatalf("write fixture png: %v", err)
	}
	fluxBin := filepath.Join(tmp, multimodal.MFluxFlux2CLI)
	writeCopyPNGStub(t, fluxBin, fixturePNG)

	var probeSeq atomic.Int32
	firstProbeStarted := make(chan struct{})
	var markFirst sync.Once

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BinaryPath:                   fluxBin,
		ProbeTimeout:                 100 * time.Millisecond,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(ctx context.Context, _ string) (multimodal.MFluxRuntimeProbe, error) {
			if probeSeq.Add(1) == 1 {
				markFirst.Do(func() { close(firstProbeStarted) })
				<-ctx.Done()
				return multimodal.MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
			}
			return multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = mediaSvc.Close(ctx)
	}()

	_, _, snap, apiKey := startTestUnifiedGatewayWithMedia(t, mediaSvc, map[string]bool{
		multimodal.PresetFlux2Klein4BID: true,
	})
	client := &http.Client{Timeout: 5 * time.Second}

	// Request 1 hits a transient timeout on GET /v1/models/flux2-klein-4b while
	// Request 2 concurrently runs POST /v1/images/generations on the same binary.
	var wg sync.WaitGroup
	var st1 int
	var body1 []byte
	wg.Add(1)
	go func() {
		defer wg.Done()
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, snap.BaseURL+"/models/"+multimodal.PresetFlux2Klein4BID, nil)
		req.Header.Set("Authorization", "Bearer "+apiKey)
		resp, doErr := client.Do(req)
		if doErr == nil {
			st1 = resp.StatusCode
			body1, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
		}
	}()

	select {
	case <-firstProbeStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for request 1 probe to start")
	}

	req2, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		snap.Endpoints.ImagesGenerations,
		bytes.NewReader([]byte(`{"model":"flux2-klein-4b","prompt":"independent request 2","response_format":"b64_json"}`)),
	)
	req2.Header.Set("Authorization", "Bearer "+apiKey)
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := client.Do(req2)
	if err != nil {
		t.Fatalf("request 2 POST: %v", err)
	}
	body2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	wg.Wait()

	if st1 != http.StatusOK || !strings.Contains(string(body1), `"security_floor_ok":false`) {
		t.Fatalf("request 1 expected timed-out security_floor_ok=false, got (%d, %s)", st1, string(body1))
	}
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("request 2 inherited request 1 transient timeout: status=%d body=%s", resp2.StatusCode, string(body2))
	}
}

func TestUnifiedGatewayMFluxAttachedRemotePeerBypassesLocalProbes(t *testing.T) {
	t.Parallel()

	pngBytes := minimalValidTestPNG(t)
	remotePeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/images/generations" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(pngBytes)
	}))
	defer remotePeer.Close()

	var lookPathCalls atomic.Int32
	var probeCalls atomic.Int32

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BaseURL:                      remotePeer.URL,
		RequireVerifiedSecurityFloor: true,
		LookPath: func(string) (string, error) {
			lookPathCalls.Add(1)
			return "", errors.New("LookPath must not be called for attached remote peer")
		},
		RuntimeProbe: func(context.Context, string) (multimodal.MFluxRuntimeProbe, error) {
			probeCalls.Add(1)
			return multimodal.MFluxRuntimeProbe{Source: "unknown"}, errors.New("RuntimeProbe must not be called for attached remote peer")
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = mediaSvc.Close(ctx)
	}()

	_, _, snap, apiKey := startTestUnifiedGatewayWithMedia(t, mediaSvc, map[string]bool{
		multimodal.PresetFlux2Klein4BID: true,
	})
	client := &http.Client{Timeout: 5 * time.Second}

	// 1. GET /v1/models advertises attached peer as loaded without local floor claims.
	mReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, snap.BaseURL+"/models", nil)
	mReq.Header.Set("Authorization", "Bearer "+apiKey)
	mResp, err := client.Do(mReq)
	if err != nil {
		t.Fatalf("GET /v1/models: %v", err)
	}
	mRaw, _ := io.ReadAll(mResp.Body)
	_ = mResp.Body.Close()
	if mResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/models status = %d body=%s", mResp.StatusCode, string(mRaw))
	}
	mBody := string(mRaw)
	if !strings.Contains(mBody, `"id":"flux2-klein-4b"`) || !strings.Contains(mBody, `"state":"loaded"`) {
		t.Fatalf("attached peer /v1/models missing loaded flux2-klein-4b: %s", mBody)
	}
	for _, forbidden := range []string{`"security_floor_ok"`, `"python_version"`, `"pillow_version"`, `"mflux_version"`} {
		if strings.Contains(mBody, forbidden) {
			t.Fatalf("attached remote peer must omit local floor field %s: %s", forbidden, mBody)
		}
	}

	// 2. POST /v1/images/generations succeeds with HTTP 200 and 0 local probes.
	gReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		snap.Endpoints.ImagesGenerations,
		strings.NewReader(`{"model":"flux2-klein-4b","prompt":"attached remote peer ok","response_format":"b64_json"}`),
	)
	gReq.Header.Set("Authorization", "Bearer "+apiKey)
	gReq.Header.Set("Content-Type", "application/json")
	gResp, err := client.Do(gReq)
	if err != nil {
		t.Fatalf("POST /v1/images/generations: %v", err)
	}
	gRaw, _ := io.ReadAll(gResp.Body)
	_ = gResp.Body.Close()
	if gResp.StatusCode != http.StatusOK || !strings.Contains(string(gRaw), `"b64_json"`) {
		t.Fatalf("attached remote peer POST = (%d, %s), want 200 with b64_json", gResp.StatusCode, string(gRaw))
	}
	if lookPathCalls.Load() != 0 || probeCalls.Load() != 0 {
		t.Fatalf("attached remote peer triggered local LookPath=%d probes=%d, want (0, 0)",
			lookPathCalls.Load(), probeCalls.Load())
	}
}

func TestUnifiedGatewayMFluxPrequantQwenIrisAndOffline503ZeroEviction(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	pngBytes := minimalValidTestPNG(t)
	fixturePNG := filepath.Join(tmp, "fixture.png")
	if err := os.WriteFile(fixturePNG, pngBytes, 0o600); err != nil {
		t.Fatalf("write fixture png: %v", err)
	}
	qwenBin := filepath.Join(tmp, multimodal.MFluxQwenImage21CLI)
	irisBin := filepath.Join(tmp, multimodal.MFluxIris3BCLI)
	writeCopyPNGStub(t, qwenBin, fixturePNG)
	writeCopyPNGStub(t, irisBin, fixturePNG)

	var unloadCount atomic.Int32
	var cacheReady atomic.Bool
	cacheReady.Store(true)

	llmCtrl := multimodal.NewSnapshotLLMController(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "resident-9b-llm", Engine: localmodels.EngineOMLX, State: "loaded", MemoryBytes: 7 << 30},
				},
			}
		},
		func(context.Context, string) error {
			unloadCount.Add(1)
			return nil
		},
	)
	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      multimodal.Default24GBSafeBudgetBytes,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
		LLM:                  llmCtrl,
	})
	defer arbiter.Close()

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		LookPath: func(file string) (string, error) {
			switch file {
			case multimodal.MFluxQwenImage21CLI:
				return qwenBin, nil
			case multimodal.MFluxIris3BCLI:
				return irisBin, nil
			default:
				return "", errors.New("not found")
			}
		},
		Arbiter:                      arbiter,
		HostTotalMemoryBytes:         24 << 30,
		LocalFilesOnly:               true,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(context.Context, string) (multimodal.MFluxRuntimeProbe, error) {
			return multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
		CachePreflight: func(_ context.Context, _ string, req multimodal.MFluxCachePreflightRequest) (multimodal.MFluxCachePreflightResult, error) {
			ready := cacheReady.Load()
			repo := ""
			variant := "upstream_full"
			if len(req.Candidates) > 0 {
				repo = req.Candidates[0].RepoID
				variant = req.Candidates[0].Variant
			}
			return multimodal.MFluxCachePreflightResult{
				Source:                  multimodal.MFluxCachePreflightSource,
				HuggingFaceHubAvailable: true,
				OfflineCacheReady:       ready,
				SelectedVariant:         variant,
				SelectedQuantBits:       4,
				SelectedRepo:            repo,
				UseQuantFlag:            true,
				SmallTextEncoderCached:  ready,
				Reason:                  "not_cached_locally",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		Arbiter:        arbiter,
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = mediaSvc.Close(ctx)
	}()

	_, ctrlHandler, snap, apiKey := startTestUnifiedGatewayWithMedia(t, mediaSvc, map[string]bool{
		multimodal.PresetQwenImage21ID: true,
		multimodal.PresetIris3BID:      true,
	})
	client := &http.Client{Timeout: 5 * time.Second}

	// 1. GET /v1/models/qwen-image-2.1 and /v1/models/iris-3b expose additive Track B->A contract fields
	// and omit prequant_repo because mflux 0.25.0 sets mflux_repo_stem=None for both models.
	for _, tc := range []struct {
		id     string
		wants  []string
		forbid []string
	}{
		{
			id: multimodal.PresetQwenImage21ID,
			wants: []string{
				`"prequant_quant_bits":4`,
				`"recommended_quant_bits":4`,
				`"supports_small_text_encoder":true`,
				`"small_text_encoder_active":true`,
				`"small_text_encoder_savings_gb":15.4`,
				`"default_steps":20`,
				`"offline_cache_ready":true`,
				`"cache_preflight_source":"huggingface_hub_local_files_only"`,
			},
			forbid: []string{`"prequant_repo"`},
		},
		{
			id: multimodal.PresetIris3BID,
			wants: []string{
				`"prequant_quant_bits":4`,
				`"default_steps":4`,
				`"no_vae":true`,
				`"offline_cache_ready":true`,
				`"cache_preflight_source":"huggingface_hub_local_files_only"`,
			},
			forbid: []string{`"prequant_repo"`},
		},
	} {
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, snap.BaseURL+"/models/"+tc.id, nil)
		req.Header.Set("Authorization", "Bearer "+apiKey)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("GET /v1/models/%s: %v", tc.id, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /v1/models/%s status = %d body=%s", tc.id, resp.StatusCode, string(raw))
		}
		body := string(raw)
		for _, want := range tc.wants {
			if !strings.Contains(body, want) {
				t.Fatalf("/v1/models/%s missing %s in %s", tc.id, want, body)
			}
		}
		for _, bad := range tc.forbid {
			if strings.Contains(body, bad) {
				t.Fatalf("/v1/models/%s must not contain %s in %s", tc.id, bad, body)
			}
		}
	}

	// 2. Control /v1/unified-gateway/catalog surfaces image_model_features.
	catRec := httptest.NewRecorder()
	ctrlHandler.ServeHTTP(catRec, httptest.NewRequest(http.MethodGet, "/v1/unified-gateway/catalog", nil))
	if catRec.Code != http.StatusOK || !strings.Contains(catRec.Body.String(), `"image_model_features"`) {
		t.Fatalf("control catalog = (%d, %s), want 200 with image_model_features", catRec.Code, catRec.Body.String())
	}

	// 3. POST /v1/images/generations succeeds for Iris-3B with 0 LLM evictions (coexists with 9B LLM).
	genReq, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		snap.Endpoints.ImagesGenerations,
		strings.NewReader(`{"model":"iris-3b","prompt":"fast 4-step pixel space","response_format":"b64_json"}`),
	)
	genReq.Header.Set("Authorization", "Bearer "+apiKey)
	genReq.Header.Set("Content-Type", "application/json")
	genResp, err := client.Do(genReq)
	if err != nil {
		t.Fatalf("POST /v1/images/generations iris-3b: %v", err)
	}
	genRaw, _ := io.ReadAll(genResp.Body)
	_ = genResp.Body.Close()
	if genResp.StatusCode != http.StatusOK || !strings.Contains(string(genRaw), `"b64_json"`) {
		t.Fatalf("iris-3b POST = (%d, %s), want 200", genResp.StatusCode, string(genRaw))
	}
	if unloadCount.Load() != 0 {
		t.Fatalf("iris-3b evicted resident 9B LLM %d times, want 0", unloadCount.Load())
	}

	// 4. Concurrent offline cache misses return HTTP 503 image_offline_cache_miss with 0 LLM evictions.
	cacheReady.Store(false)
	const workers = 4
	var wg sync.WaitGroup
	errCh := make(chan string, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, _ := http.NewRequestWithContext(
				t.Context(),
				http.MethodPost,
				snap.Endpoints.ImagesGenerations,
				strings.NewReader(`{"model":"qwen-image-2.1","prompt":"offline cache miss","response_format":"b64_json"}`),
			)
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "application/json")
			resp, doErr := client.Do(req)
			if doErr != nil {
				errCh <- doErr.Error()
				return
			}
			raw, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(raw), multimodal.CodeImageOfflineCacheMiss) {
				errCh <- string(raw)
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for failure := range errCh {
		t.Fatalf("expected 503 %s on offline cache miss, got: %s", multimodal.CodeImageOfflineCacheMiss, failure)
	}
	if unloadCount.Load() != 0 {
		t.Fatalf("offline cache miss evicted resident LLM %d times, want 0", unloadCount.Load())
	}
}
