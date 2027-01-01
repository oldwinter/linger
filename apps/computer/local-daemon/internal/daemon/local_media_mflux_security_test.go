package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestLocalMediaMFluxSecurityFloorProductionFailClosedAndNoEviction(t *testing.T) {
	// Not parallel because subtests set LINGER_LOCAL_MEDIA_MFLUX_BIN.
	blockedCases := []struct {
		name       string
		manifest   map[string]any
		wantReason string
	}{
		{
			name:       "unverified_no_manifest",
			manifest:   nil,
			wantReason: multimodal.ReasonMFluxRuntimeUnverified,
		},
		{
			name:       "unverified_mflux_only",
			manifest:   map[string]any{"engine_id": "mflux", "version": "0.25.0"},
			wantReason: multimodal.ReasonMFluxRuntimeUnverified,
		},
		{
			name:       "unverified_python_only",
			manifest:   map[string]any{"engine_id": "mflux", "python_version": "3.12.8"},
			wantReason: multimodal.ReasonMFluxRuntimeUnverified,
		},
		{
			name:       "unverified_pillow_only",
			manifest:   map[string]any{"engine_id": "mflux", "pillow_version": "13.0.0"},
			wantReason: multimodal.ReasonMFluxRuntimeUnverified,
		},
		{
			name: "pillow_12_1_1_vulnerable",
			manifest: map[string]any{
				"engine_id":      "mflux",
				"version":        "0.25.0",
				"python_version": "3.12.8",
				"pillow_version": "12.1.1",
			},
			wantReason: multimodal.ReasonMFluxPillowVulnerable,
		},
		{
			name: "python_3_10_14_too_old",
			manifest: map[string]any{
				"engine_id":      "mflux",
				"version":        "0.25.0",
				"python_version": "3.10.14",
				"pillow_version": "13.0.0",
			},
			wantReason: multimodal.ReasonMFluxPythonTooOld,
		},
	}

	for _, tc := range blockedCases {
		t.Run(tc.name, func(t *testing.T) {
			engineRoot := filepath.Join(t.TempDir(), "multimodal", "mflux")
			binDir := filepath.Join(engineRoot, "venv", "bin")
			if err := os.MkdirAll(binDir, 0o700); err != nil {
				t.Fatalf("mkdir binDir: %v", err)
			}
			binName := multimodal.MFluxFlux2CLI
			if runtime.GOOS == "windows" {
				binName += ".exe"
			}
			binPath := filepath.Join(binDir, binName)
			if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
				t.Fatalf("write stub binary: %v", err)
			}
			if tc.manifest != nil {
				raw, _ := json.Marshal(tc.manifest)
				if err := os.WriteFile(filepath.Join(engineRoot, ".installed.json"), raw, 0o600); err != nil {
					t.Fatalf("write manifest: %v", err)
				}
			}
			t.Setenv("LINGER_LOCAL_MEDIA_MFLUX_BIN", binPath)

			var unloadCount int
			llmCtrl := multimodal.NewSnapshotLLMController(
				func() *wire.LocalModelsSnapshot {
					return &wire.LocalModelsSnapshot{
						Available: true,
						Models: []wire.LocalModel{
							{ID: "gpt-oss-20b-MXFP4-Q8", Engine: "omlx", State: "loaded", MemoryBytes: 14 << 30},
						},
					}
				},
				func(context.Context, string) error {
					unloadCount++
					return nil
				},
			)
			arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
				HostTotalMemoryBytes: 24 << 30,
				PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
				LLM:                  llmCtrl,
			})
			defer arb.Close()

			svc, err := NewLocalMediaService(LocalMediaOptions{
				Arbiter:        arb,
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

			// 1. GET /v1/local-media/status exposes additive Track B security floor fields.
			stReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, svc.GatewayURL()+"/v1/local-media/status", nil)
			stReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
			stResp, err := client.Do(stReq)
			if err != nil {
				t.Fatalf("GET status: %v", err)
			}
			stRaw, _ := io.ReadAll(stResp.Body)
			_ = stResp.Body.Close()
			if stResp.StatusCode != http.StatusOK {
				t.Fatalf("status HTTP = %d body=%s", stResp.StatusCode, string(stRaw))
			}
			var stDoc map[string]any
			if err := json.Unmarshal(stRaw, &stDoc); err != nil {
				t.Fatalf("decode status JSON: %v", err)
			}
			floorOK, hasFloorOK := stDoc["security_floor_ok"].(bool)
			if !hasFloorOK || floorOK {
				t.Fatalf("%s: expected security_floor_ok=false, got %v (payload=%s)", tc.name, stDoc["security_floor_ok"], string(stRaw))
			}
			if reason, _ := stDoc["security_floor_reason"].(string); reason != tc.wantReason {
				t.Fatalf("%s: security_floor_reason = %q, want %q", tc.name, reason, tc.wantReason)
			}

			// 2. POST /v1/local-media/images/generations fails closed with HTTP 503
			//    image_security_floor_blocked and 0 LLM evictions.
			genReq, _ := http.NewRequestWithContext(
				t.Context(),
				http.MethodPost,
				svc.GatewayURL()+"/v1/local-media/images/generations",
				bytes.NewReader([]byte(`{"model":"flux2-klein-4b","prompt":"security floor refusal check"}`)),
			)
			genReq.Header.Set("Authorization", "Bearer "+svc.BearerToken())
			genReq.Header.Set("Content-Type", "application/json")
			genResp, err := client.Do(genReq)
			if err != nil {
				t.Fatalf("POST generate: %v", err)
			}
			genRaw, _ := io.ReadAll(genResp.Body)
			_ = genResp.Body.Close()
			if genResp.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("%s: status = %d, want 503; body=%s", tc.name, genResp.StatusCode, string(genRaw))
			}
			var errDoc struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(genRaw, &errDoc); err != nil {
				t.Fatalf("decode error JSON: %v", err)
			}
			if errDoc.Error.Code != multimodal.CodeImageSecurityFloorBlocked {
				t.Fatalf("%s: error.code = %q, want %q", tc.name, errDoc.Error.Code, multimodal.CodeImageSecurityFloorBlocked)
			}
			if unloadCount != 0 {
				t.Fatalf("%s: security floor refusal evicted resident LLM %d times, want 0", tc.name, unloadCount)
			}
		})
	}

	t.Run("compliant_python_3_12_pillow_13_mflux_0_25_passes_status_and_edit_parity", func(t *testing.T) {
		engineRoot := filepath.Join(t.TempDir(), "multimodal", "mflux")
		binDir := filepath.Join(engineRoot, "venv", "bin")
		if err := os.MkdirAll(binDir, 0o700); err != nil {
			t.Fatalf("mkdir binDir: %v", err)
		}
		binName := multimodal.MFluxFlux2CLI
		if runtime.GOOS == "windows" {
			binName += ".exe"
		}
		binPath := filepath.Join(binDir, binName)
		if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write stub binary: %v", err)
		}
		raw, _ := json.Marshal(map[string]any{
			"engine_id":      "mflux",
			"version":        "0.25.0",
			"python_version": "3.12.8",
			"pillow_version": "13.0.0",
		})
		if err := os.WriteFile(filepath.Join(engineRoot, ".installed.json"), raw, 0o600); err != nil {
			t.Fatalf("write verified manifest: %v", err)
		}
		t.Setenv("LINGER_LOCAL_MEDIA_MFLUX_BIN", binPath)

		svc, err := NewLocalMediaService(LocalMediaOptions{
			StateDirectory: t.TempDir(),
		})
		if err != nil {
			t.Fatalf("NewLocalMediaService verified: %v", err)
		}
		defer func() {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			_ = svc.Close(ctx)
		}()

		payload := svc.StatusPayload()
		if ok, _ := payload["security_floor_ok"].(bool); !ok {
			t.Fatalf("expected security_floor_ok=true, got %+v", payload["security_floor_ok"])
		}
		if _, hasReason := payload["security_floor_reason"]; hasReason {
			t.Fatalf("expected security_floor_reason omitted when compliant, got %+v", payload["security_floor_reason"])
		}
		if py, _ := payload["python_version"].(string); py != "3.12.8" {
			t.Fatalf("python_version = %q, want 3.12.8", py)
		}
		if pil, _ := payload["pillow_version"].(string); pil != "13.0.0" {
			t.Fatalf("pillow_version = %q, want 13.0.0", pil)
		}
		if mfVer, _ := payload["mflux_version"].(string); mfVer != "0.25.0" {
			t.Fatalf("mflux_version = %q, want 0.25.0", mfVer)
		}
		if v025, _ := payload["mflux_v025_capable"].(bool); !v025 {
			t.Fatalf("mflux_v025_capable = %v, want true", payload["mflux_v025_capable"])
		}
		caps, ok := payload["mflux_capabilities"].(*multimodal.MFluxRuntimeCapabilities)
		if !ok || caps == nil {
			t.Fatalf("missing mflux_capabilities in status payload: %+v", payload["mflux_capabilities"])
		}
		genEst := caps.PresetCapabilities[multimodal.PresetFlux2Klein4BID].EstimatedPeakBytes
		editEst := caps.PresetCapabilities[multimodal.PresetFlux2Klein4BID+":edit"].EstimatedPeakBytes
		if genEst != (10<<30)+(512<<20) || editEst != 11<<30 {
			t.Fatalf("edit overhead parity mismatch: gen=%d edit=%d, want (%d, %d)",
				genEst, editEst, uint64((10<<30)+(512<<20)), uint64(11<<30))
		}
	})
}

func TestLocalMediaMFluxSecurityPreservesBudgetAndSoftYield503(t *testing.T) {
	t.Parallel()

	binDir := t.TempDir()
	binName := multimodal.MFluxFlux2CLI
	if runtime.GOOS == "windows" {
		binName += ".exe"
	}
	stubBin := filepath.Join(binDir, binName)
	if err := os.WriteFile(stubBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write stub binary: %v", err)
	}

	snapCtrl := multimodal.NewSnapshotLLMController(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "resident-12gb-llm", Engine: localmodels.EngineOMLX, State: "loaded", MemoryBytes: 12 << 30},
				},
			}
		},
		func(context.Context, string) error { return nil },
	)
	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      14 << 30,
		PinnedBytes:          1 << 30,
		LLM:                  snapCtrl,
	})
	defer arb.Close()

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BinaryPath:                   stubBin,
		Arbiter:                      arb,
		RequireVerifiedSecurityFloor: true,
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
		t.Fatalf("NewMFluxAdapter: %v", err)
	}

	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		MFlux:          mfluxAdapter,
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
	req, _ := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		svc.GatewayURL()+"/v1/local-media/images/generations",
		bytes.NewReader([]byte(`{"model":"flux2-klein-4b","prompt":"budget refusal preserved","disallow_soft_yield":true}`)),
	)
	req.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST generate: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503; body=%s", resp.StatusCode, string(raw))
	}
	var errDoc struct {
		Error struct {
			Code      string `json:"code"`
			Retryable bool   `json:"retryable"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &errDoc); err != nil {
		t.Fatalf("decode error JSON: %v", err)
	}
	if errDoc.Error.Code != localmodels.CodeMemoryArbiterInsufficientHeadroom || !errDoc.Error.Retryable {
		t.Fatalf("expected retryable %s, got %+v (body=%s)",
			localmodels.CodeMemoryArbiterInsufficientHeadroom, errDoc.Error, string(raw))
	}
}

func TestLocalMediaMFluxBrokenManagedLauncherNoEviction(t *testing.T) {
	if runtime.GOOS == "windows" {
		return
	}

	toolsDir := t.TempDir()
	engineRoot := filepath.Join(toolsDir, "multimodal", "mflux")
	binDir := filepath.Join(engineRoot, "venv", "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatalf("mkdir binDir: %v", err)
	}
	staleStagingPy := filepath.Join(toolsDir, "multimodal", ".mflux.tmp-stale", "venv", "bin", "python")
	staleScript := "#!" + staleStagingPy + "\nprint('broken')\n"
	for _, name := range []string{
		multimodal.MFluxFlux2CLI,
		multimodal.MFluxFlux2EditCLI,
		multimodal.MFluxZImageTurboCLI,
	} {
		if err := os.WriteFile(filepath.Join(binDir, name), []byte(staleScript), 0o700); err != nil {
			t.Fatalf("write launcher %s: %v", name, err)
		}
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
	t.Setenv("LINGER_LOCAL_MEDIA_MFLUX_BIN", "")

	var unloadCount int
	llmCtrl := multimodal.NewSnapshotLLMController(
		func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, State: "loaded", MemoryBytes: 14 << 30},
				},
			}
		},
		func(context.Context, string) error {
			unloadCount++
			return nil
		},
	)
	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
		LLM:                  llmCtrl,
	})
	defer arb.Close()

	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		StateDirectory: t.TempDir(),
		ToolsDirectory: toolsDir,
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

	payload := svc.StatusPayload()
	if ok, has := payload["security_floor_ok"].(bool); !has || ok {
		t.Fatalf("broken managed launcher status expected security_floor_ok=false, got %+v", payload["security_floor_ok"])
	}
	if reason, _ := payload["security_floor_reason"].(string); reason != multimodal.ReasonMFluxRuntimeUnverified {
		t.Fatalf("broken managed launcher reason = %q, want %q", reason, multimodal.ReasonMFluxRuntimeUnverified)
	}

	client := &http.Client{Timeout: 5 * time.Second}
	// Minimal 1x1 transparent PNG in base64 for edit mode.
	const tinyPNGB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
	bodies := []struct {
		name string
		body string
	}{
		{name: "generate", body: `{"model":"flux2-klein-4b","prompt":"broken launcher generate"}`},
		{name: "edit", body: `{"model":"flux2-klein-4b","prompt":"broken launcher edit","reference_image_base64":"` + tinyPNGB64 + `"}`},
	}
	for _, tc := range bodies {
		req, _ := http.NewRequestWithContext(
			t.Context(),
			http.MethodPost,
			svc.GatewayURL()+"/v1/local-media/images/generations",
			bytes.NewReader([]byte(tc.body)),
		)
		req.Header.Set("Authorization", "Bearer "+svc.BearerToken())
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := client.Do(req)
		if doErr != nil {
			t.Fatalf("%s POST: %v", tc.name, doErr)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("%s status = %d, want 503; body=%s", tc.name, resp.StatusCode, string(raw))
		}
		var errDoc struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal(raw, &errDoc); err != nil {
			t.Fatalf("%s decode JSON: %v", tc.name, err)
		}
		if errDoc.Error.Code != multimodal.CodeImageSecurityFloorBlocked {
			t.Fatalf("%s error.code = %q, want %q", tc.name, errDoc.Error.Code, multimodal.CodeImageSecurityFloorBlocked)
		}
	}
	if unloadCount != 0 {
		t.Fatalf("broken managed launcher evicted resident LLM %d times, want 0", unloadCount)
	}
}

func TestLocalMediaMFluxSecurityConcurrentZImageTimeoutDoesNotBlockHealthyFlux(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		return
	}

	tmp := t.TempDir()
	const tinyPNGB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
	pngBytes, err := base64.StdEncoding.DecodeString(tinyPNGB64)
	if err != nil {
		t.Fatalf("decode tinyPNG: %v", err)
	}
	pngSrc := filepath.Join(tmp, "out.png")
	if err := os.WriteFile(pngSrc, pngBytes, 0o600); err != nil {
		t.Fatalf("write pngSrc: %v", err)
	}

	fluxBin := filepath.Join(tmp, multimodal.MFluxFlux2CLI)
	fluxScript := "#!/bin/sh\n" +
		"out=\"\"\n" +
		"while [ $# -gt 0 ]; do\n" +
		"  if [ \"$1\" = \"--output\" ]; then shift; out=\"$1\"; break; fi\n" +
		"  shift\n" +
		"done\n" +
		"cp \"$LINGER_TEST_OUT_PNG\" \"$out\"\n"
	if err := os.WriteFile(fluxBin, []byte(fluxScript), 0o700); err != nil {
		t.Fatalf("write fluxBin: %v", err)
	}
	zBin := filepath.Join(tmp, multimodal.MFluxZImageTurboCLI)
	if err := os.WriteFile(zBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write zBin: %v", err)
	}

	bins := map[string]string{
		multimodal.MFluxFlux2CLI:       fluxBin,
		multimodal.MFluxZImageTurboCLI: zBin,
	}

	zProbeStarted := make(chan struct{})
	var markZStarted sync.Once

	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
	})
	defer arb.Close()

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		LookPath: func(file string) (string, error) {
			if p, ok := bins[file]; ok {
				return p, nil
			}
			return "", errors.New("not found")
		},
		Env:                          []string{"LINGER_TEST_OUT_PNG=" + pngSrc},
		Arbiter:                      arb,
		ProbeTimeout:                 150 * time.Millisecond,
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

	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		MFlux:          mfluxAdapter,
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
	postGen := func(body string) (int, []byte, error) {
		req, reqErr := http.NewRequestWithContext(
			t.Context(),
			http.MethodPost,
			svc.GatewayURL()+"/v1/local-media/images/generations",
			bytes.NewReader([]byte(body)),
		)
		if reqErr != nil {
			return 0, nil, reqErr
		}
		req.Header.Set("Authorization", "Bearer "+svc.BearerToken())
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
		zStatus, zBody, zErr = postGen(`{"model":"z-image-turbo","prompt":"concurrent hanging z-image"}`)
	}()

	select {
	case <-zProbeStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for z-image probe to start")
	}

	var fluxStatus int
	var fluxBody []byte
	var fluxErr error
	var stStatus int
	var stErr error
	wg.Add(2)
	go func() {
		defer wg.Done()
		fluxStatus, fluxBody, fluxErr = postGen(`{"model":"flux2-klein-4b","prompt":"concurrent healthy flux"}`)
	}()
	go func() {
		defer wg.Done()
		req, reqErr := http.NewRequestWithContext(t.Context(), http.MethodGet, svc.GatewayURL()+"/v1/local-media/status", nil)
		if reqErr != nil {
			stErr = reqErr
			return
		}
		req.Header.Set("Authorization", "Bearer "+svc.BearerToken())
		resp, doErr := client.Do(req)
		if doErr != nil {
			stErr = doErr
			return
		}
		stStatus = resp.StatusCode
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
	}()

	wg.Wait()

	if zErr != nil {
		t.Fatalf("z-image POST error: %v", zErr)
	}
	if zStatus != http.StatusServiceUnavailable {
		t.Fatalf("z-image status = %d, want 503; body=%s", zStatus, string(zBody))
	}
	var zErrDoc struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(zBody, &zErrDoc); err != nil {
		t.Fatalf("decode z-image error JSON: %v", err)
	}
	if zErrDoc.Error.Code != multimodal.CodeImageSecurityFloorBlocked {
		t.Fatalf("z-image error.code = %q, want %q", zErrDoc.Error.Code, multimodal.CodeImageSecurityFloorBlocked)
	}
	if stErr != nil || stStatus != http.StatusOK {
		t.Fatalf("concurrent status GET = (%d, %v), want (200, nil)", stStatus, stErr)
	}
	if fluxErr != nil {
		t.Fatalf("concurrent healthy Flux POST error: %v", fluxErr)
	}
	if fluxStatus != http.StatusOK {
		t.Fatalf("concurrent healthy Flux status = %d, want 200; body=%s", fluxStatus, string(fluxBody))
	}
}
