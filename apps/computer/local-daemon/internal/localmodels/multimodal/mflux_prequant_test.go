package multimodal

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func writeMockMFluxArgCaptureBin(t *testing.T, dir, name, argsProbeFile string) string {
	t.Helper()
	binPath := filepath.Join(dir, name)
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	script := "#!/bin/sh\n" +
		"export LINGER_TEST_MFLUX_HELPER=1\n" +
		"export LINGER_TEST_ARGS_PROBE_FILE=\"" + argsProbeFile + "\"\n" +
		"exec \"" + selfExe + "\" \"$@\"\n"
	if err := os.WriteFile(binPath, []byte(script), 0o700); err != nil {
		t.Fatalf("write mock mflux bin %s: %v", binPath, err)
	}
	return binPath
}

func TestMFluxMemoryTierQuantSelectionAndValidation(t *testing.T) {
	t.Parallel()

	const giB uint64 = 1 << 30
	rec16, sel16, err := SelectMFluxQuantBits(16*giB, 0, []int{4, 8})
	if err != nil || rec16 != 4 || sel16 != 4 {
		t.Fatalf("16 GiB tier = (%d, %d, %v), want (4, 4, nil)", rec16, sel16, err)
	}
	rec24, sel24, err := SelectMFluxQuantBits(24*giB, 0, []int{4, 8})
	if err != nil || rec24 != 4 || sel24 != 4 {
		t.Fatalf("24 GiB tier = (%d, %d, %v), want (4, 4, nil)", rec24, sel24, err)
	}
	rec32, sel32, err := SelectMFluxQuantBits(32*giB, 0, []int{4, 8})
	if err != nil || rec32 != 8 || sel32 != 8 {
		t.Fatalf("32 GiB tier = (%d, %d, %v), want (8, 8, nil)", rec32, sel32, err)
	}
	recOv, selOv, err := SelectMFluxQuantBits(24*giB, 8, []int{4, 8})
	if err != nil || recOv != 4 || selOv != 8 {
		t.Fatalf("24 GiB override q=8 = (%d, %d, %v), want (4, 8, nil)", recOv, selOv, err)
	}
	for _, badQ := range []int{-1, 2, 7, 16} {
		if _, _, badErr := SelectMFluxQuantBits(24*giB, badQ, []int{4, 8}); !errors.Is(badErr, ErrInvalidImageRequest) {
			t.Fatalf("SelectMFluxQuantBits(%d) err = %v, want ErrInvalidImageRequest", badQ, badErr)
		}
	}
	for _, blocked := range []string{"--small-text-encoder", "--base-model", "--path"} {
		if _, err := NewMFluxAdapter(MFluxConfig{ExtraArgs: []string{blocked}}); !errors.Is(err, ErrInvalidMFluxConfig) {
			t.Fatalf("expected %s in ExtraArgs to be blocked, got %v", blocked, err)
		}
	}

	// P1-1 & P1-2: Verify real mflux 0.25.0 mflux_repo_stem & upstream repos.
	if got := PrequantRepoForModelName("flux2-klein-4b", 4); got != "mflux-community/flux2-klein-4b-mflux-q4" {
		t.Fatalf("flux2-klein-4b q4 repo = %q", got)
	}
	if got := PrequantRepoForModelName("z-image", 4); got != "mflux-community/z-image-base-mflux-q4" {
		t.Fatalf("z-image q4 repo = %q", got)
	}
	if got := PrequantRepoForModelName("qwen-image", 8); got != "mflux-community/qwen-image-2512-mflux-q8" {
		t.Fatalf("qwen-image q8 repo = %q", got)
	}
	qwen, _ := LookupImagePreset(PresetQwenImage21ID)
	iris, _ := LookupImagePreset(PresetIris3BID)
	if PrequantRepoForPreset(qwen, 4) != "" || qwen.UpstreamRepo != "Qwen/Qwen-Image-2.1" || qwen.SmallTextEncoderRepo != MFluxSmallTextEncoderRepoID {
		t.Fatalf("unexpected qwen-image-2.1 repos: prequant=%q upstream=%q ste=%q", qwen.PrequantRepo, qwen.UpstreamRepo, qwen.SmallTextEncoderRepo)
	}
	if PrequantRepoForPreset(iris, 4) != "" || iris.UpstreamRepo != "speridlabs/iris-3b" {
		t.Fatalf("unexpected iris-3b repos: prequant=%q upstream=%q", iris.PrequantRepo, iris.UpstreamRepo)
	}

	// P3-5: buildMFluxCLIArgsWithPath gates --small-text-encoder off without a verified v0.25 probe.
	steTrue := true
	legacyArgs := buildMFluxCLIArgsWithPath(qwen, ImageGenerateRequest{
		Prompt:           "no probe gate",
		Width:            1024,
		Height:           1024,
		Steps:            20,
		SmallTextEncoder: &steTrue,
	}, "/tmp/out.png", "", "", nil)
	if slices.Contains(legacyArgs, "--small-text-encoder") {
		t.Fatalf("buildMFluxCLIArgsWithPath must gate --small-text-encoder off without v0.25 probe: %v", legacyArgs)
	}
}

func TestMFluxRealPythonHFHubLocalFilesOnlyPreflight(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX launcher Python preflight test")
	}
	python3, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not available")
	}
	t.Parallel()

	tmp := t.TempDir()
	venvBin := filepath.Join(tmp, "venv", "bin")
	siteDir := filepath.Join(tmp, "fake-site")
	snapQ4 := filepath.Join(tmp, "snap-q4")
	snapMarkerOnly := filepath.Join(tmp, "snap-marker-only")
	snapQwen := filepath.Join(tmp, "snap-qwen")
	snapZen := filepath.Join(tmp, "snap-zen-image-edit")
	for _, dir := range []string{venvBin, filepath.Join(siteDir, "huggingface_hub"), snapQ4, snapMarkerOnly, snapQwen, snapZen} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	if err := os.WriteFile(filepath.Join(snapQ4, "transformer.safetensors"), []byte("weights"), 0o600); err != nil {
		t.Fatalf("write snapQ4 weight: %v", err)
	}
	// P2-1: Marker JSON only (missing weights) must NOT count as cached.
	if err := os.WriteFile(filepath.Join(snapMarkerOnly, "model_index.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatalf("write marker json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(snapMarkerOnly, "config.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatalf("write config json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(snapQwen, "model.safetensors"), []byte("qwen"), 0o600); err != nil {
		t.Fatalf("write snapQwen weight: %v", err)
	}
	for rel, content := range map[string]string{
		"processor/preprocessor_config.json":                         "{}",
		"text_encoder/config.json":                                   "{}",
		"text_encoder/model.safetensors":                             "ste-weights",
		"transformer/config.json":                                    "{}",
		"transformer/diffusion_pytorch_model.safetensors.index.json": "{}",
	} {
		full := filepath.Join(snapZen, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatalf("mkdir zen subdir: %v", err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatalf("write zen file %s: %v", rel, err)
		}
	}

	// Fake huggingface_hub verifies HF_HUB_OFFLINE=1, local_files_only=True,
	// exact mflux 0.25.0 pinned revisions (rejecting "main"-only caches for
	// pinned repos, and requiring revision=None for unpinned prequant repos),
	// and real allow_patterns for AiArtLab/zen-image-edit.
	const (
		qwenRev = "d26bb61231c349cf6b7896fa83353113880e1ba3"
		irisRev = "adc05b909fb05d4276d26aae5a52b36406b2ef26"
		zenRev  = "3d5717559ff5bd8b431e66032b285a3fa4a1b20c"
	)
	mfluxCacheDir := filepath.Join(tmp, "mflux-cache")
	fakeHF := "import os\n" +
		"CACHED = {\n" +
		"    (\"mflux-community/flux2-klein-4b-mflux-q4\", None): " + strconvQuote(snapQ4) + ",\n" +
		"    (\"speridlabs/iris-3b\", \"main\"): " + strconvQuote(snapQ4) + ",\n" +
		"    (\"speridlabs/iris-3b\", " + strconvQuote(irisRev) + "): " + strconvQuote(snapMarkerOnly) + ",\n" +
		"    (\"Qwen/Qwen-Image-2.1\", " + strconvQuote(qwenRev) + "): " + strconvQuote(snapQwen) + ",\n" +
		"    (\"AiArtLab/zen-image-edit\", " + strconvQuote(zenRev) + "): " + strconvQuote(snapZen) + ",\n" +
		"}\n" +
		"def snapshot_download(repo_id, revision='main', local_files_only=False, cache_dir=None, allow_patterns=None):\n" +
		"    if not local_files_only or os.environ.get('HF_HUB_OFFLINE') != '1':\n" +
		"        raise RuntimeError('network pull forbidden')\n" +
		"    if repo_id == 'AiArtLab/zen-image-edit' and (not allow_patterns or 'text_encoder/model.safetensors' not in allow_patterns):\n" +
		"        raise RuntimeError('missing zen-image-edit SNAPSHOT_PATTERNS')\n" +
		"    key = (repo_id, revision)\n" +
		"    if key in CACHED:\n" +
		"        return CACHED[key]\n" +
		"    raise FileNotFoundError(str(key))\n"
	if err := os.WriteFile(filepath.Join(siteDir, "huggingface_hub", "__init__.py"), []byte(fakeHF), 0o600); err != nil {
		t.Fatalf("write fake huggingface_hub: %v", err)
	}

	fakePython := filepath.Join(venvBin, "python")
	pyWrapper := "#!/bin/sh\n" +
		"if [ \"$1\" = \"-I\" ]; then shift; fi\n" +
		"export PYTHONPATH=\"" + siteDir + "\"\n" +
		"exec \"" + python3 + "\" \"$@\"\n"
	if err := os.WriteFile(fakePython, []byte(pyWrapper), 0o700); err != nil {
		t.Fatalf("write fake python: %v", err)
	}
	launcher := filepath.Join(venvBin, MFluxFlux2CLI)
	launcherBody := "#!" + fakePython + "\nprint('ok')\n"
	if err := os.WriteFile(launcher, []byte(launcherBody), 0o700); err != nil {
		t.Fatalf("write launcher: %v", err)
	}
	preflightEnv := []string{"MFLUX_CACHE_DIR=" + mfluxCacheDir}

	flux2, ok := LookupImagePreset(PresetFlux2Klein4BID)
	if !ok {
		t.Fatal("missing flux2-klein-4b")
	}
	// 1. On a 32 GiB Mac (auto tier q8), preflight falls back cleanly to cached q4 (revision=None).
	plan32, err := ResolveMFluxExecutionPlan(flux2, ImageGenerateRequest{Model: flux2.ID}, 32<<30, true)
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan: %v", err)
	}
	req32 := BuildMFluxCachePreflightRequest(flux2, plan32, 0)
	res32, err := defaultProbeMFluxCachePreflight(context.Background(), launcher, req32, nil, preflightEnv)
	if err != nil {
		t.Fatalf("defaultProbeMFluxCachePreflight(hit): %v", err)
	}
	if !res32.OfflineCacheReady || !res32.HuggingFaceHubAvailable || res32.Source != MFluxCachePreflightSource {
		t.Fatalf("unexpected preflight hit result: %+v", res32)
	}
	if res32.SelectedQuantBits != 4 || res32.SelectedRepo != "mflux-community/flux2-klein-4b-mflux-q4" {
		t.Fatalf("expected offline q4 fallback, got bits=%d repo=%q", res32.SelectedQuantBits, res32.SelectedRepo)
	}

	// 2. P1/P2-1: Pinned iris-3b ignores a valid "main" snapshot and rejects marker-only pinned snapshot.
	iris, _ := LookupImagePreset(PresetIris3BID)
	irisPlan, err := ResolveMFluxExecutionPlan(iris, ImageGenerateRequest{Model: iris.ID}, 24<<30, true)
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan(iris): %v", err)
	}
	irisRes, err := defaultProbeMFluxCachePreflight(context.Background(), launcher, BuildMFluxCachePreflightRequest(iris, irisPlan, 0), nil, preflightEnv)
	if err != nil {
		t.Fatalf("defaultProbeMFluxCachePreflight(marker-only): %v", err)
	}
	if irisRes.OfflineCacheReady || irisRes.Reason != "not_cached_locally" {
		t.Fatalf("marker-only pinned snapshot must fail closed as cache miss, got %+v", irisRes)
	}

	// 3. R2 P2: Qwen-Image-2.1 with --small-text-encoder MUST fail closed when
	// AiArtLab/zen-image-edit 5 patterns are cached at pinned rev 3d571755...
	// BUT MFLUX_CACHE_DIR/zen-image-edit/<rev>/text_fusion.safetensors is missing.
	qwen, _ := LookupImagePreset(PresetQwenImage21ID)
	qwenPlan, err := ResolveMFluxExecutionPlan(qwen, ImageGenerateRequest{Model: qwen.ID}, 24<<30, true)
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan(qwen): %v", err)
	}
	qwenMissFusion, err := defaultProbeMFluxCachePreflight(context.Background(), launcher, BuildMFluxCachePreflightRequest(qwen, qwenPlan, 0), nil, preflightEnv)
	if err != nil {
		t.Fatalf("defaultProbeMFluxCachePreflight(missing text_fusion): %v", err)
	}
	if qwenMissFusion.OfflineCacheReady || qwenMissFusion.SmallTextEncoderCached || qwenMissFusion.Reason != "small_text_encoder_not_cached_locally" {
		t.Fatalf("missing text_fusion.safetensors must fail closed as small_text_encoder_not_cached_locally, got %+v", qwenMissFusion)
	}

	// Prove end-to-end Generate with missing text_fusion.safetensors fails closed
	// BEFORE MemoryArbiter.Acquire() (0 LLM evictions).
	var fusionUnloadCount atomic.Int32
	fusionArb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          DefaultPinnedReserveBytes,
		LLM: NewSnapshotLLMController(
			func() *wire.LocalModelsSnapshot {
				return &wire.LocalModelsSnapshot{
					Available: true,
					Models:    []wire.LocalModel{{ID: "resident-20b-llm", Engine: localmodels.EngineOMLX, State: "loaded", MemoryBytes: 14 << 30}},
				}
			},
			func(context.Context, string) error {
				fusionUnloadCount.Add(1)
				return nil
			},
		),
	})
	defer fusionArb.Close()
	fusionAdapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:                   launcher,
		Arbiter:                      fusionArb,
		Env:                          preflightEnv,
		HostTotalMemoryBytes:         24 << 30,
		LocalFilesOnly:               true,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{MFluxVersion: "0.25.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0", Source: "injected"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter(fusion check): %v", err)
	}
	defer func() { _ = fusionAdapter.Close(context.Background()) }()
	if _, genErr := fusionAdapter.Generate(WithMFluxRequestProbeScope(context.Background()), ImageGenerateRequest{
		Model:          PresetQwenImage21ID,
		Prompt:         "missing text_fusion must not evict llm",
		LocalFilesOnly: true,
	}); !errors.Is(genErr, ErrMFluxOfflineCacheMiss) {
		t.Fatalf("expected ErrMFluxOfflineCacheMiss when text_fusion.safetensors missing, got %v", genErr)
	}
	if fusionUnloadCount.Load() != 0 {
		t.Fatalf("missing text_fusion.safetensors evicted LLM %d times, want 0", fusionUnloadCount.Load())
	}

	// Materialize non-empty text_fusion.safetensors -> Qwen-Image-2.1 preflight now passes!
	fusionPath := filepath.Join(mfluxCacheDir, "zen-image-edit", zenRev, "text_fusion.safetensors")
	if err := os.MkdirAll(filepath.Dir(fusionPath), 0o700); err != nil {
		t.Fatalf("mkdir fusion dir: %v", err)
	}
	if err := os.WriteFile(fusionPath, []byte("fusion-weights"), 0o600); err != nil {
		t.Fatalf("write text_fusion.safetensors: %v", err)
	}
	qwenRes, err := defaultProbeMFluxCachePreflight(context.Background(), launcher, BuildMFluxCachePreflightRequest(qwen, qwenPlan, 0), nil, preflightEnv)
	if err != nil {
		t.Fatalf("defaultProbeMFluxCachePreflight(qwen ready): %v", err)
	}
	if !qwenRes.OfflineCacheReady || !qwenRes.SmallTextEncoderCached || qwenRes.SelectedRepo != "Qwen/Qwen-Image-2.1" {
		t.Fatalf("expected Qwen/Qwen-Image-2.1 + AiArtLab/zen-image-edit + text_fusion hit, got %+v", qwenRes)
	}
}

func strconvQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestMFluxOfflineCacheMissZeroLLMEvictionsConcurrent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX mock binary test")
	}
	tmp := t.TempDir()
	argsFile := filepath.Join(tmp, "args.json")
	stubBin := writeMockMFluxArgCaptureBin(t, tmp, MFluxQwenImage21CLI, argsFile)

	var unloadCount atomic.Int32
	var llmLoaded atomic.Bool
	llmLoaded.Store(true)
	llmCtrl := NewSnapshotLLMController(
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
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          DefaultPinnedReserveBytes,
		LLM:                  llmCtrl,
	})
	defer arbiter.Close()

	adapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:                   stubBin,
		Arbiter:                      arbiter,
		HostTotalMemoryBytes:         24 << 30,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
		CachePreflight: func(_ context.Context, _ string, _ MFluxCachePreflightRequest) (MFluxCachePreflightResult, error) {
			return MFluxCachePreflightResult{
				Source:                  MFluxCachePreflightSource,
				HuggingFaceHubAvailable: true,
				OfflineCacheReady:       false,
				Reason:                  "not_cached_locally",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	const workers = 6
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx := WithMFluxRequestProbeScope(context.Background())
			_, genErr := adapter.Generate(ctx, ImageGenerateRequest{
				Model:          PresetQwenImage21ID,
				Prompt:         "offline cache miss must not evict llm",
				LocalFilesOnly: true,
			})
			errCh <- genErr
		}()
	}
	wg.Wait()
	close(errCh)
	for genErr := range errCh {
		if !errors.Is(genErr, ErrMFluxOfflineCacheMiss) {
			t.Fatalf("expected ErrMFluxOfflineCacheMiss, got %v", genErr)
		}
	}
	if unloadCount.Load() != 0 {
		t.Fatalf("offline cache miss evicted resident LLM %d times, want 0", unloadCount.Load())
	}

	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(true, "test", false)
	defer func() { _, _ = airgap.SetEnabled(false, "test", false) }()

	_, agErr := adapter.Generate(WithMFluxRequestProbeScope(context.Background()), ImageGenerateRequest{
		Model:  PresetQwenImage21ID,
		Prompt: "airgap cache miss",
	})
	if !errors.Is(agErr, ErrMFluxOfflineCacheMiss) || !strings.Contains(agErr.Error(), airgap.ErrorCodeBlocked) {
		t.Fatalf("airgap cache miss err = %v, want ErrMFluxOfflineCacheMiss + %s", agErr, airgap.ErrorCodeBlocked)
	}
	if unloadCount.Load() != 0 {
		t.Fatalf("airgap cache miss evicted resident LLM %d times, want 0", unloadCount.Load())
	}
}

func TestMFluxManagedDirVerificationAndNoPathFlag(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX mock binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	argsFile := filepath.Join(tmp, "managed-args.json")
	fluxBin := writeMockMFluxArgCaptureBin(t, tmp, MFluxFlux2CLI, argsFile)

	var unloadCount atomic.Int32
	llmCtrl := NewSnapshotLLMController(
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
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          DefaultPinnedReserveBytes,
		LLM:                  llmCtrl,
	})
	defer arb.Close()

	// P1-3: A non-existent or weightless managed dir MUST NOT skip HF preflight.
	var preflightCalled atomic.Int32
	adapter, err := NewMFluxAdapter(MFluxConfig{
		LookPath: func(file string) (string, error) {
			if file == MFluxFlux2CLI {
				return fluxBin, nil
			}
			return "", errors.New("not found")
		},
		Arbiter:                      arb,
		ModelBaseDir:                 tmp,
		HostTotalMemoryBytes:         24 << 30,
		LocalFilesOnly:               true,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{MFluxVersion: "0.25.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0", Source: "injected"}, nil
		},
		CachePreflight: func(context.Context, string, MFluxCachePreflightRequest) (MFluxCachePreflightResult, error) {
			preflightCalled.Add(1)
			return MFluxCachePreflightResult{Source: MFluxCachePreflightSource, HuggingFaceHubAvailable: true, OfflineCacheReady: false, Reason: "not_cached_locally"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	// Empty managed directory (no weights) -> falls through to HF preflight -> 0 evictions.
	managedFluxDir := filepath.Join(tmp, "multimodal", "mflux", PresetFlux2Klein4BID)
	if err := os.MkdirAll(managedFluxDir, 0o700); err != nil {
		t.Fatalf("mkdir managed dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(managedFluxDir, "config.json"), []byte("{}"), 0o600); err != nil {
		t.Fatalf("write config.json: %v", err)
	}
	fluxPreset, _ := LookupImagePreset(PresetFlux2Klein4BID)
	plan, _ := ResolveMFluxExecutionPlan(fluxPreset, ImageGenerateRequest{Model: PresetFlux2Klein4BID}, 24<<30, true)
	_, errMiss := adapter.ensureOfflineCacheReady(context.Background(), fluxBin, fluxPreset, ImageGenerateRequest{Model: PresetFlux2Klein4BID, LocalFilesOnly: true}, managedFluxDir, &plan)
	if !errors.Is(errMiss, ErrMFluxOfflineCacheMiss) {
		t.Fatalf("weightless managed dir must fail offline preflight, got %v", errMiss)
	}
	if preflightCalled.Load() == 0 {
		t.Fatal("expected HF cache preflight to run for weightless managed dir")
	}
	if unloadCount.Load() != 0 {
		t.Fatalf("weightless managed dir evicted LLM %d times, want 0", unloadCount.Load())
	}

	// Materialize real weights -> bypasses HF preflight and passes --model <dir> --base-model flux2-klein-4b (NEVER --path).
	if err := os.WriteFile(filepath.Join(managedFluxDir, "model.safetensors"), []byte("weights"), 0o600); err != nil {
		t.Fatalf("write weight: %v", err)
	}
	built := buildMFluxCLIArgsWithPlan(fluxPreset, ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "managed local weights",
		Width:  1024,
		Height: 1024,
		Steps:  4,
	}, "/tmp/out.png", "", managedFluxDir, plan, nil)
	if slices.Contains(built, "--path") {
		t.Fatalf("mflux-generate-* must NEVER emit --path: %v", built)
	}
	modelIdx := slices.Index(built, "--model")
	if modelIdx < 0 || modelIdx+1 >= len(built) || built[modelIdx+1] != managedFluxDir {
		t.Fatalf("expected --model %s in %v", managedFluxDir, built)
	}
	baseIdx := slices.Index(built, "--base-model")
	if baseIdx < 0 || baseIdx+1 >= len(built) || built[baseIdx+1] != "flux2-klein-4b" {
		t.Fatalf("expected --base-model flux2-klein-4b in %v", built)
	}
}

func TestMFluxQwenImage21SmallTextEncoderSizingAndCapabilityGating(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX mock binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	argsFile := filepath.Join(tmp, "qwen-args.json")
	qwenBin := writeMockMFluxArgCaptureBin(t, tmp, MFluxQwenImage21CLI, argsFile)

	var unloadCount atomic.Int32
	var llmLoaded atomic.Bool
	llmLoaded.Store(true)
	llmCtrl := NewSnapshotLLMController(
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
	arb24 := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes, // 15.5 GiB
		PinnedBytes:          DefaultPinnedReserveBytes,  // ~1.3 GiB
		LLM:                  llmCtrl,
	})
	defer arb24.Close()

	var mfluxVer atomic.Value
	mfluxVer.Store("0.25.0")

	adapter24, err := NewMFluxAdapter(MFluxConfig{
		LookPath: func(file string) (string, error) {
			if file == MFluxQwenImage21CLI {
				return qwenBin, nil
			}
			return "", errors.New("not found")
		},
		Arbiter:                      arb24,
		HostTotalMemoryBytes:         24 << 30,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			v, _ := mfluxVer.Load().(string)
			return MFluxRuntimeProbe{
				MFluxVersion:  v,
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
		CachePreflight: func(_ context.Context, _ string, _ MFluxCachePreflightRequest) (MFluxCachePreflightResult, error) {
			return MFluxCachePreflightResult{
				Source:                  MFluxCachePreflightSource,
				HuggingFaceHubAvailable: true,
				OfflineCacheReady:       true,
				SelectedVariant:         "upstream_full",
				SelectedQuantBits:       4,
				SelectedRepo:            "Qwen/Qwen-Image-2.1",
				UseQuantFlag:            true,
				SmallTextEncoderCached:  true,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter24.Close(context.Background()) }()

	// 1. On 24 GiB Mac with mflux 0.25.0, Qwen-Image-2.1 auto-enables
	// --small-text-encoder (13 GiB peak -> fits inside 15.5 GiB safe budget).
	res, err := adapter24.Generate(WithMFluxRequestProbeScope(context.Background()), ImageGenerateRequest{
		Model:          "Qwen-Image-2.1",
		Prompt:         "handcrafted Kyoto ceramic bowl",
		NegativePrompt: "blurry",
		LocalFilesOnly: true,
	})
	if err != nil {
		t.Fatalf("Qwen-Image-2.1 on 24 GiB Mac failed: %v", err)
	}
	if !res.SmallTextEncoderActive || res.PrequantQuantBits != 4 || res.Model != PresetQwenImage21ID || res.CachePreflightSource != MFluxCachePreflightSource {
		t.Fatalf("unexpected Qwen-Image-2.1 result: model=%q q=%d ste=%v src=%q", res.Model, res.PrequantQuantBits, res.SmallTextEncoderActive, res.CachePreflightSource)
	}
	rawArgs, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatalf("read captured args: %v", err)
	}
	var args []string
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		t.Fatalf("unmarshal captured args: %v", err)
	}
	if !slices.Contains(args, "--small-text-encoder") {
		t.Fatalf("expected --small-text-encoder in CLI args: %v", args)
	}
	if !slices.Contains(args, "-q") || args[slices.Index(args, "-q")+1] != "4" {
		t.Fatalf("expected -q 4 in CLI args: %v", args)
	}
	if slices.Contains(args, "--negative-prompt=blurry") || slices.Contains(args, "--negative-prompt") {
		t.Fatalf("mflux CLI must not emit --negative-prompt: %v", args)
	}

	// 2. Explicitly disabling --small-text-encoder on 24 GiB Mac charges full
	// 24 GiB peak -> rejected by MemoryArbiter with ErrExceedsMemoryBudget.
	disableSTE := false
	_, fullErr := adapter24.Generate(WithMFluxRequestProbeScope(context.Background()), ImageGenerateRequest{
		Model:            PresetQwenImage21ID,
		Prompt:           "full text encoder exceeds 24g budget",
		SmallTextEncoder: &disableSTE,
	})
	if !errors.Is(fullErr, ErrExceedsMemoryBudget) {
		t.Fatalf("expected ErrExceedsMemoryBudget without --small-text-encoder on 24 GiB Mac, got %v", fullErr)
	}

	// 3. Older mflux 0.24.0, empty version, and unparseable version (P3-3) all
	// fail closed BEFORE MemoryArbiter.Acquire (0 extra evictions).
	qwenPreset, _ := LookupImagePreset(PresetQwenImage21ID)
	for _, badVer := range []string{"0.24.0", "", "not-a-version"} {
		if verErr := checkPresetMinMFluxVersion(qwenPreset, ImageGenerateRequest{Model: PresetQwenImage21ID}, MFluxSecurityFloorStatus{MFluxVersion: badVer}); !errors.Is(verErr, ErrMFluxVersionUnsupported) {
			t.Fatalf("checkPresetMinMFluxVersion(%q) = %v, want ErrMFluxVersionUnsupported", badVer, verErr)
		}
		prevUnloads := unloadCount.Load()
		mfluxVer.Store(badVer)
		_, oldErr := adapter24.Generate(WithMFluxRequestProbeScope(context.Background()), ImageGenerateRequest{
			Model:  PresetQwenImage21ID,
			Prompt: "version gated",
		})
		if !errors.Is(oldErr, ErrMFluxVersionUnsupported) && !errors.Is(oldErr, ErrMFluxSecurityFloorBlocked) {
			t.Fatalf("mfluxVersion=%q err = %v, want ErrMFluxVersionUnsupported or ErrMFluxSecurityFloorBlocked", badVer, oldErr)
		}
		if unloadCount.Load() != prevUnloads {
			t.Fatalf("version-gated refusal (%q) evicted LLM: before=%d after=%d", badVer, prevUnloads, unloadCount.Load())
		}
	}
}

func TestMFluxIris3BFourStepNoVAESizingAndCoexistence(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX mock binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	argsFile := filepath.Join(tmp, "iris-args.json")
	irisBin := writeMockMFluxArgCaptureBin(t, tmp, MFluxIris3BCLI, argsFile)

	var unloadCount atomic.Int32
	// 9B LLM resident (~7 GiB) + pinned (~1.3 GiB) + Iris-3B (5.0 GiB) = 13.3 GiB <= 15.5 GiB.
	llmCtrl := NewSnapshotLLMController(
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
	arb24 := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          DefaultPinnedReserveBytes,
		LLM:                  llmCtrl,
	})
	defer arb24.Close()

	adapter, err := NewMFluxAdapter(MFluxConfig{
		LookPath: func(file string) (string, error) {
			if file == MFluxIris3BCLI {
				return irisBin, nil
			}
			return "", errors.New("not found")
		},
		Arbiter:                      arb24,
		HostTotalMemoryBytes:         24 << 30,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
		CachePreflight: func(context.Context, string, MFluxCachePreflightRequest) (MFluxCachePreflightResult, error) {
			return MFluxCachePreflightResult{
				Source:                  MFluxCachePreflightSource,
				HuggingFaceHubAvailable: true,
				OfflineCacheReady:       true,
				SelectedVariant:         "upstream_full",
				SelectedQuantBits:       4,
				SelectedRepo:            "speridlabs/iris-3b",
				UseQuantFlag:            true,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	res, err := adapter.Generate(WithMFluxRequestProbeScope(context.Background()), ImageGenerateRequest{
		Model:          "Iris-3B",
		Prompt:         "minimalist alpine cabin at dawn",
		LocalFilesOnly: true,
	})
	if err != nil {
		t.Fatalf("Iris-3B Generate: %v", err)
	}
	if res.Model != PresetIris3BID || res.Steps != 4 || !res.Preset.NoVAE {
		t.Fatalf("unexpected Iris-3B result: model=%q steps=%d no_vae=%v", res.Model, res.Steps, res.Preset.NoVAE)
	}
	if res.ArbiterStrategy != StrategyCoexist || unloadCount.Load() != 0 {
		t.Fatalf("Iris-3B should coexist with 9B LLM on 24 GiB Mac: strategy=%s unloads=%d", res.ArbiterStrategy, unloadCount.Load())
	}

	rawArgs, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatalf("read iris args: %v", err)
	}
	var args []string
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		t.Fatalf("unmarshal iris args: %v", err)
	}
	if slices.Contains(args, "--model") || slices.Contains(args, "--path") {
		t.Fatalf("mflux-generate-iris must not pass --model or --path: %v", args)
	}
	if !slices.Contains(args, "--steps") || args[slices.Index(args, "--steps")+1] != "4" {
		t.Fatalf("expected --steps 4 for Iris-3B: %v", args)
	}

	irisPreset, _ := LookupImagePreset(PresetIris3BID)
	est2048, err := EstimateImagePeakBytes(irisPreset, ImageGenerateRequest{Width: 2048, Height: 2048, Steps: 4})
	if err != nil {
		t.Fatalf("EstimateImagePeakBytes(iris 2048): %v", err)
	}
	// Base 5.0 GiB + 3 extra MP * 0.5 GiB = 6.5 GiB.
	const want2048 uint64 = (6 << 30) + (512 << 20)
	if est2048 != want2048 {
		t.Fatalf("Iris-3B 2048x2048 peak = %d, want %d (no-VAE 512 MiB/MP)", est2048, want2048)
	}

	if _, editErr := adapter.Generate(context.Background(), ImageGenerateRequest{
		Model:               PresetIris3BID,
		Prompt:              "unsupported edit",
		ReferenceImageBytes: tinyPNG,
	}); !errors.Is(editErr, ErrInvalidImageRequest) {
		t.Fatalf("expected ErrInvalidImageRequest for Iris-3B edit, got %v", editErr)
	}
}

func TestMFluxAttachedLoopbackBaseURLPreAcquireGatesAndPayload(t *testing.T) {
	t.Parallel()

	var capturedBody atomic.Value
	var sidecarHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sidecarHits.Add(1)
		raw, _ := io.ReadAll(r.Body)
		capturedBody.Store(string(raw))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"b64_json":"` + base64.StdEncoding.EncodeToString(tinyPNG) + `"}]}`))
	}))
	defer srv.Close()

	var unloadCount atomic.Int32
	var llmLoaded atomic.Bool
	llmLoaded.Store(true)
	llmCtrl := NewSnapshotLLMController(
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
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          DefaultPinnedReserveBytes,
		LLM:                  llmCtrl,
	})
	defer arb.Close()

	var cacheReady atomic.Bool

	adapter, err := NewMFluxAdapter(MFluxConfig{
		BaseURL:              srv.URL,
		HTTPClient:           srv.Client(),
		Arbiter:              arb,
		HostTotalMemoryBytes: 24 << 30,
		LocalFilesOnly:       true,
		CachePreflight: func(context.Context, string, MFluxCachePreflightRequest) (MFluxCachePreflightResult, error) {
			ok := cacheReady.Load()
			return MFluxCachePreflightResult{
				Source:                  MFluxCachePreflightSource,
				HuggingFaceHubAvailable: true,
				OfflineCacheReady:       ok,
				SelectedVariant:         "upstream_full",
				SelectedQuantBits:       4,
				SelectedRepo:            "Qwen/Qwen-Image-2.1",
				UseQuantFlag:            true,
				SmallTextEncoderCached:  ok,
				Reason:                  "not_cached_locally",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter(BaseURL): %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	// 1. Offline cache miss in attached BaseURL mode blocks BEFORE Acquire -> 0 evictions, 0 HTTP calls.
	if _, err := adapter.Generate(WithMFluxRequestProbeScope(context.Background()), ImageGenerateRequest{
		Model:  PresetQwenImage21ID,
		Prompt: "blocked by offline cache miss",
	}); !errors.Is(err, ErrMFluxOfflineCacheMiss) {
		t.Fatalf("expected ErrMFluxOfflineCacheMiss, got %v", err)
	}
	if unloadCount.Load() != 0 || sidecarHits.Load() != 0 {
		t.Fatalf("offline miss refusal leaked: unloads=%d hits=%d", unloadCount.Load(), sidecarHits.Load())
	}

	// 2. When offline preflight passes, forwards quant_bits, small_text_encoder, and local_files_only in JSON payload.
	cacheReady.Store(true)
	res, err := adapter.Generate(WithMFluxRequestProbeScope(context.Background()), ImageGenerateRequest{
		Model:  PresetQwenImage21ID,
		Prompt: "allowed loopback call",
	})
	if err != nil {
		t.Fatalf("allowed loopback Generate: %v", err)
	}
	if !res.SmallTextEncoderActive || res.PrequantQuantBits != 4 || res.CachePreflightSource != MFluxCachePreflightSource {
		t.Fatalf("unexpected loopback result: q=%d ste=%v src=%q", res.PrequantQuantBits, res.SmallTextEncoderActive, res.CachePreflightSource)
	}
	var payload map[string]any
	bodyStr, _ := capturedBody.Load().(string)
	if err := json.Unmarshal([]byte(bodyStr), &payload); err != nil {
		t.Fatalf("unmarshal sidecar payload %q: %v", bodyStr, err)
	}
	if payload["quant_bits"] != float64(4) || payload["small_text_encoder"] != true || payload["local_files_only"] != true {
		t.Fatalf("sidecar payload missing F2b fields: %+v", payload)
	}

	// 3. R2 P3-1: When preflight did NOT execute (online attached peer without
	// LocalFilesOnly / CachePreflight), CachePreflightSource must be empty.
	onlinePeer, err := NewMFluxAdapter(MFluxConfig{
		BaseURL:              srv.URL,
		HTTPClient:           srv.Client(),
		HostTotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter(online BaseURL): %v", err)
	}
	defer func() { _ = onlinePeer.Close(context.Background()) }()
	onlineRes, err := onlinePeer.Generate(WithMFluxRequestProbeScope(context.Background()), ImageGenerateRequest{
		Model:  PresetQwenImage21ID,
		Prompt: "online peer skips preflight",
	})
	if err != nil {
		t.Fatalf("onlinePeer Generate: %v", err)
	}
	if onlineRes.CachePreflightSource != "" {
		t.Fatalf("expected empty CachePreflightSource when preflight did not run, got %q", onlineRes.CachePreflightSource)
	}
}

func TestMFluxRequestScopedCachePreflightIsolationConcurrent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX mock binary test")
	}
	t.Parallel()

	tmp := t.TempDir()
	argsFile := filepath.Join(tmp, "iso-args.json")
	irisBin := writeMockMFluxArgCaptureBin(t, tmp, MFluxIris3BCLI, argsFile)

	var preflightCalls atomic.Int32
	reqAEntered := make(chan struct{})
	slowGate := make(chan struct{})
	adapter, err := NewMFluxAdapter(MFluxConfig{
		LookPath: func(file string) (string, error) {
			if file == MFluxIris3BCLI {
				return irisBin, nil
			}
			return "", errors.New("not found")
		},
		HostTotalMemoryBytes:         24 << 30,
		LocalFilesOnly:               true,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
		CachePreflight: func(ctx context.Context, _ string, _ MFluxCachePreflightRequest) (MFluxCachePreflightResult, error) {
			n := preflightCalls.Add(1)
			if n == 1 {
				close(reqAEntered)
				select {
				case <-ctx.Done():
					return MFluxCachePreflightResult{Source: MFluxCachePreflightSource}, ctx.Err()
				case <-slowGate:
				}
			}
			return MFluxCachePreflightResult{
				Source:                  MFluxCachePreflightSource,
				HuggingFaceHubAvailable: true,
				OfflineCacheReady:       true,
				SelectedVariant:         "upstream_full",
				SelectedQuantBits:       4,
				SelectedRepo:            "speridlabs/iris-3b",
				UseQuantFlag:            true,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	ctxA, cancelA := context.WithTimeout(WithMFluxRequestProbeScope(context.Background()), 30*time.Millisecond)
	defer cancelA()

	var wg sync.WaitGroup
	wg.Add(2)
	var errA, errB error
	go func() {
		defer wg.Done()
		_, errA = adapter.Generate(ctxA, ImageGenerateRequest{Model: PresetIris3BID, Prompt: "req A timeout"})
	}()
	go func() {
		defer wg.Done()
		<-reqAEntered
		ctxB := WithMFluxRequestProbeScope(context.Background())
		_, errB = adapter.Generate(ctxB, ImageGenerateRequest{Model: PresetIris3BID, Prompt: "req B healthy"})
	}()
	wg.Wait()
	close(slowGate)

	if errA == nil {
		t.Fatal("expected request A to fail on short timeout")
	}
	if errB != nil {
		t.Fatalf("request B was poisoned by request A timeout: %v", errB)
	}

	beforeCalls := preflightCalls.Load()
	sharedCtx := WithMFluxRequestProbeScope(context.Background())
	_ = adapter.StatusForGatewayContext(sharedCtx, PresetIris3BID)
	if _, err := adapter.Generate(sharedCtx, ImageGenerateRequest{Model: PresetIris3BID, Prompt: "memoized check"}); err != nil {
		t.Fatalf("sharedCtx Generate: %v", err)
	}
	if delta := preflightCalls.Load() - beforeCalls; delta != 1 {
		t.Fatalf("expected 1 memoized cache preflight in shared request scope, got %d", delta)
	}
}
