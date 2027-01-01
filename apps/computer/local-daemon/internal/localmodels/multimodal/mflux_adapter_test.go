package multimodal

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/testgorace"
)

func withFakeGoRaceSlice(env []string) []string {
	return testgorace.WithSlice(env)
}

func finalizeDirectOneShotCleanup(sentinel error, sup *unconfirmedCommandCleanup, err error) error {
	if sup == nil {
		return err
	}
	sup.finalize()
	if err == nil {
		return sup.formattedErr(sentinel)
	}
	return fmt.Errorf("%w (%w)", err, sup.snapshotResult().err())
}

func (a *MFluxAdapter) runOneShotCLI(
	ctx context.Context,
	bin string,
	preset ImagePreset,
	req ImageGenerateRequest,
) ([]byte, string, error) {
	raw, ct, sup, err := a.runOneShotCLISupervised(ctx, bin, preset, req)
	return raw, ct, finalizeDirectOneShotCleanup(ErrMFluxSidecarFailed, sup, err)
}

// tinyPNG is a valid 1x1 PNG image used across mock CLI and attached sidecar tests.
var tinyPNG = []byte{
	0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
	0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
	0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
	0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
	0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
	0x42, 0x60, 0x82,
}

// Both sidecar fixtures use the lifetime of the test directory as a
// fallback exit signal, without sending anything to an old PID receipt.
func spawnMockGrandchild() {
	if grandchildFile := os.Getenv("LINGER_TEST_SPAWN_GRANDCHILD_FILE"); grandchildFile != "" {
		if selfExe, exeErr := os.Executable(); exeErr == nil {
			child := exec.Command(selfExe)
			child.Env = withFakeGoRaceSlice([]string{"LINGER_TEST_SLEEP_GRANDCHILD=" + filepath.Dir(grandchildFile)})
			if startErr := child.Start(); startErr == nil {
				_ = os.WriteFile(grandchildFile, []byte(strconv.Itoa(child.Process.Pid)), 0o600)
			}
		}
	}
}

func TestMain(m *testing.M) {
	if dir := os.Getenv("LINGER_TEST_SLEEP_GRANDCHILD"); dir != "" {
		deadline := time.Now().Add(30 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(dir); os.IsNotExist(err) {
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		os.Exit(0)
	}
	if os.Getenv("LINGER_TEST_MFLUX_HELPER") == "1" {
		runMockMFluxHelperProcess(os.Args[1:])
		return
	}
	if os.Getenv("LINGER_TEST_WAN_HELPER") == "1" {
		runMockWanHelperProcess(os.Args[1:])
		return
	}
	os.Exit(m.Run())
}

func runMockMFluxHelperProcess(args []string) {
	if argsFile := os.Getenv("LINGER_TEST_ARGS_PROBE_FILE"); argsFile != "" {
		if encoded, err := json.Marshal(args); err == nil {
			_ = os.WriteFile(argsFile, encoded, 0o600)
		}
	}
	if probeFile := os.Getenv("LINGER_TEST_SECRET_PROBE_FILE"); probeFile != "" {
		leaked := os.Getenv("LINGER_AUDIT_HOST_SECRET") != "" ||
			os.Getenv("AWS_SECRET_ACCESS_KEY") != "" ||
			os.Getenv("HTTP_PROXY") != "" ||
			os.Getenv("PYTHONSTARTUP") != ""
		verdict := "CLEAN"
		if leaked {
			verdict = "LEAKED"
		}
		_ = os.WriteFile(probeFile, []byte(verdict), 0o600)
	}
	spawnMockGrandchild()
	if sleepMs := os.Getenv("LINGER_TEST_SLEEP_MS"); sleepMs != "" {
		if ms, err := strconv.Atoi(sleepMs); err == nil && ms > 0 {
			time.Sleep(time.Duration(ms) * time.Millisecond)
		}
	}

	prompt := ""
	outputPath := ""
	refPath := ""
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--path" || strings.HasPrefix(arg, "--path=") {
			_, _ = fmt.Fprintln(os.Stderr, "unrecognized arguments: --path (save-only in mflux 0.25.0)")
			os.Exit(2)
		}
		if arg == "--negative-prompt" || strings.HasPrefix(arg, "--negative-prompt=") {
			_, _ = fmt.Fprintln(os.Stderr, "--negative-prompt is not supported for FLUX.2.")
			os.Exit(2)
		}
		if val, ok := strings.CutPrefix(arg, "--prompt="); ok {
			prompt = val
			continue
		}
		switch arg {
		case "-q", "--quantize":
			if i+1 >= len(args) {
				_, _ = fmt.Fprintln(os.Stderr, "argument -q: expected one argument")
				os.Exit(2)
			}
			switch strings.ToLower(args[i+1]) {
			case "3", "4", "5", "6", "8", "16", "bf16", "none", "off", "0":
			default:
				_, _ = fmt.Fprintf(os.Stderr, "argument -q: invalid choice %q\n", args[i+1])
				os.Exit(2)
			}
			i++
		case "--prompt":
			if i+1 >= len(args) || strings.HasPrefix(args[i+1], "-") {
				_, _ = fmt.Fprintln(os.Stderr, "argument --prompt: expected one argument")
				os.Exit(2)
			}
			prompt = args[i+1]
			i++
		case "--guidance":
			if i+1 < len(args) {
				if args[i+1] != "1.0" && args[i+1] != "1" {
					_, _ = fmt.Fprintln(os.Stderr, "--guidance is only supported for FLUX.2 base models. Use --guidance 1.0.")
					os.Exit(2)
				}
				i++
			}
		case "--output":
			if i+1 < len(args) {
				outputPath = args[i+1]
				i++
			}
		case "--image-paths":
			if i+1 < len(args) {
				refPath = args[i+1]
				i++
			}
		}
	}
	if prompt == "" {
		_, _ = fmt.Fprintln(os.Stderr, "missing --prompt argument")
		os.Exit(2)
	}
	if outputPath == "" {
		_, _ = fmt.Fprintln(os.Stderr, "missing --output argument")
		os.Exit(2)
	}
	if refPath != "" {
		rawRef, err := os.ReadFile(refPath)
		if err != nil {
			_, _ = fmt.Fprintf(os.Stderr, "failed to read --image-paths %s: %v\n", refPath, err)
			os.Exit(2)
		}
		if _, ok := detectImageMimeType(rawRef); !ok {
			_, _ = fmt.Fprintln(os.Stderr, "reference image is not a valid image")
			os.Exit(2)
		}
		if refProbe := os.Getenv("LINGER_TEST_REF_PATH_FILE"); refProbe != "" {
			_ = os.WriteFile(refProbe, []byte(refPath), 0o600)
		}
	}
	if outProbe := os.Getenv("LINGER_TEST_OUTPUT_PATH_FILE"); outProbe != "" {
		_ = os.WriteFile(outProbe, []byte(outputPath), 0o600)
	}

	payload := tinyPNG
	if os.Getenv("LINGER_TEST_BAD_OUTPUT") == "1" {
		payload = []byte("not-a-valid-png")
	}
	if err := os.WriteFile(outputPath, payload, 0o600); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "write output failed: %v\n", err)
		os.Exit(3)
	}
	os.Exit(0)
}

func TestMFluxConfigRejectsNonLoopbackAndInjection(t *testing.T) {
	t.Parallel()
	badConfigs := []struct {
		name string
		cfg  MFluxConfig
	}{
		{name: "remote base_url", cfg: MFluxConfig{BaseURL: "http://192.168.1.10:9000"}},
		{name: "https base_url", cfg: MFluxConfig{BaseURL: "https://127.0.0.1:9000"}},
		{name: "base_url missing port", cfg: MFluxConfig{BaseURL: "http://127.0.0.1"}},
		{name: "binary path traversal", cfg: MFluxConfig{BinaryPath: "../evil/mflux"}},
		{name: "binary shell injection", cfg: MFluxConfig{BinaryPath: "mflux;rm -rf /"}},
		{name: "extra arg host override", cfg: MFluxConfig{ExtraArgs: []string{"--host=0.0.0.0"}}},
		{name: "extra arg shell meta", cfg: MFluxConfig{ExtraArgs: []string{"--foo|cat"}}},
		{name: "port out of range", cfg: MFluxConfig{Port: 70000}},
	}
	for _, tc := range badConfigs {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewMFluxAdapter(tc.cfg); !errors.Is(err, ErrInvalidMFluxConfig) {
				t.Fatalf("NewMFluxAdapter(%s) error = %v, want ErrInvalidMFluxConfig", tc.name, err)
			}
		})
	}
}

func TestMFluxMissingBinaryReturnsActionableHintWithoutUnloadingLLM(t *testing.T) {
	t.Parallel()
	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
		},
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})
	adapter, err := NewMFluxAdapter(MFluxConfig{
		Arbiter: arbiter,
		LookPath: func(string) (string, error) {
			return "", errors.New("executable file not found in $PATH")
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}

	if adapter.Installed() {
		t.Fatal("expected Installed() == false when no mflux CLIs are present")
	}
	status := adapter.Status()
	if status.Installed || status.InstallHint == "" || len(status.Presets) != 4 {
		t.Fatalf("unexpected missing-mflux status: %+v", status)
	}
	if status.PresetAvailability[PresetFlux2Klein4BID] ||
		status.PresetAvailability[PresetZImageTurboID] ||
		status.PresetAvailability[PresetQwenImage21ID] ||
		status.PresetAvailability[PresetIris3BID] {
		t.Fatalf("expected all presets unavailable, got %+v", status.PresetAvailability)
	}

	_, err = adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "a red fox in snow",
	})
	if !errors.Is(err, ErrMFluxNotInstalled) {
		t.Fatalf("expected ErrMFluxNotInstalled, got %v", err)
	}
	if !strings.Contains(err.Error(), "uv tool install mflux") {
		t.Fatalf("missing actionable install hint in error: %v", err)
	}
	if len(llm.unloadedIDs()) != 0 {
		t.Fatalf("missing mflux must not unload loaded LLM, got unloaded=%v", llm.unloadedIDs())
	}
}

func TestMFluxPresetBinaryResolutionAndHomeLocalBinFallback(t *testing.T) {
	// 1. Partial installation: only z-image-turbo CLI installed.
	partial, err := NewMFluxAdapter(MFluxConfig{
		LookPath: func(file string) (string, error) {
			if file == MFluxZImageTurboCLI {
				return "/Users/test/.local/bin/" + MFluxZImageTurboCLI, nil
			}
			return "", errors.New("not found")
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter partial: %v", err)
	}
	if !partial.Installed() {
		t.Fatal("expected Installed() == true when at least one preset CLI is installed")
	}
	status := partial.Status()
	if !status.Installed || !status.PresetAvailability[PresetZImageTurboID] || status.PresetAvailability[PresetFlux2Klein4BID] || status.PresetAvailability[PresetFlux2Klein4BID+":edit"] {
		t.Fatalf("unexpected partial preset availability: %+v", status.PresetAvailability)
	}
	if got, err := partial.ResolveBinaryForPreset(PresetZImageTurboID, false); err != nil || !strings.HasSuffix(got, MFluxZImageTurboCLI) {
		t.Fatalf("ResolveBinaryForPreset(z-image-turbo) = %q, %v", got, err)
	}
	if _, err := partial.ResolveBinaryForPreset(PresetFlux2Klein4BID, false); !errors.Is(err, ErrMFluxNotInstalled) {
		t.Fatalf("expected ErrMFluxNotInstalled for missing flux2 CLI, got %v", err)
	}
	if _, err := partial.ResolveBinaryForPreset(PresetFlux2Klein4BID, true); !errors.Is(err, ErrMFluxNotInstalled) {
		t.Fatalf("expected ErrMFluxNotInstalled for missing flux2-edit CLI, got %v", err)
	}

	// 2. Full installation under $HOME/.local/bin discovered even when PATH omits it
	//    (simulating macOS Electron GUI LaunchAgent PATH).
	fakeHome := t.TempDir()
	localBin := filepath.Join(fakeHome, ".local", "bin")
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		t.Fatalf("mkdir .local/bin: %v", err)
	}
	suffix := ""
	if runtime.GOOS == "windows" {
		suffix = ".exe"
	}
	for _, name := range []string{MFluxFlux2CLI, MFluxFlux2EditCLI, MFluxZImageTurboCLI} {
		binPath := filepath.Join(localBin, name+suffix)
		if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatalf("write stub %s: %v", name, err)
		}
	}
	t.Setenv("HOME", fakeHome)
	t.Setenv("USERPROFILE", fakeHome)
	t.Setenv("PATH", t.TempDir()) // Empty PATH lacking ~/.local/bin.

	autoAdapter, err := NewMFluxAdapter(MFluxConfig{})
	if err != nil {
		t.Fatalf("NewMFluxAdapter auto: %v", err)
	}
	if !autoAdapter.Installed() {
		t.Fatal("expected autoAdapter.Installed() == true via ~/.local/bin fallback")
	}
	gotFlux2, err := autoAdapter.ResolveBinaryForPreset(PresetFlux2Klein4BID, false)
	if err != nil || filepath.Dir(gotFlux2) != localBin || !strings.HasPrefix(filepath.Base(gotFlux2), MFluxFlux2CLI) {
		t.Fatalf("ResolveBinaryForPreset(flux2, false) = %q, %v", gotFlux2, err)
	}
	gotFlux2Edit, err := autoAdapter.ResolveBinaryForPreset(PresetFlux2Klein4BID, true)
	if err != nil || filepath.Dir(gotFlux2Edit) != localBin || !strings.HasPrefix(filepath.Base(gotFlux2Edit), MFluxFlux2EditCLI) {
		t.Fatalf("ResolveBinaryForPreset(flux2, true) = %q, %v", gotFlux2Edit, err)
	}
	gotZImage, err := autoAdapter.ResolveBinaryForPreset(PresetZImageTurboID, false)
	if err != nil || filepath.Dir(gotZImage) != localBin || !strings.HasPrefix(filepath.Base(gotZImage), MFluxZImageTurboCLI) {
		t.Fatalf("ResolveBinaryForPreset(z-image-turbo, false) = %q, %v", gotZImage, err)
	}
}

func TestMFluxOneShotCLILifecycleEditAndGuardrails(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	t.Setenv("LINGER_TEST_MFLUX_HELPER", "1")

	probeDir := t.TempDir()
	argsFile := filepath.Join(probeDir, "args.json")
	refPathFile := filepath.Join(probeDir, "ref_path.txt")
	outPathFile := filepath.Join(probeDir, "out_path.txt")

	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
		},
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})

	adapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: exe,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
			"LINGER_TEST_REF_PATH_FILE=" + refPathFile,
			"LINGER_TEST_OUTPUT_PATH_FILE=" + outPathFile,
		}),
		RequestTimeout: 5 * time.Second,
		Arbiter:        arbiter,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	if adapter.Running() {
		t.Fatal("CLI worker should not run before first request")
	}

	// 1. FLUX.2 txt2img triggers SoftYield of 20B LLM, strips --negative-prompt
	//    and non-1.0 --guidance (which upstream FLUX.2 rejects), and exits immediately.
	nonOneGuidance := 7.5
	seed := int64(42)
	res, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:          PresetFlux2Klein4BID,
		Prompt:         "minimalist studio photograph of a ceramic teacup",
		NegativePrompt: "blurry, watermark",
		Guidance:       &nonOneGuidance,
		Seed:           &seed,
	})
	if err != nil {
		t.Fatalf("Generate flux2-klein-4b: %v", err)
	}
	if res.ContentType != "image/png" || res.SizeBytes != len(tinyPNG) || res.SHA256 == "" {
		t.Fatalf("unexpected image result: %+v", res)
	}
	if res.ArbiterStrategy != StrategySoftYield || res.YieldReason != "yielded_to_modality:image" {
		t.Fatalf("expected SoftYield for 20B + flux2-klein-4b, got strategy=%s reason=%q", res.ArbiterStrategy, res.YieldReason)
	}
	if adapter.Running() {
		t.Fatal("one-shot mflux CLI must exit immediately after generation to release Metal memory")
	}

	rawArgs, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatalf("read args probe: %v", err)
	}
	var flux2Args []string
	if err := json.Unmarshal(rawArgs, &flux2Args); err != nil {
		t.Fatalf("decode flux2 args: %v", err)
	}
	if propMMHasFlag(flux2Args, "--negative-prompt") {
		t.Fatalf("flux2 CLI must NEVER pass --negative-prompt, got %v", flux2Args)
	}
	if slices.Contains(flux2Args, "--guidance") {
		t.Fatalf("flux2 CLI must omit non-1.0 --guidance, got %v", flux2Args)
	}
	if !slices.Contains(flux2Args, "--prompt=minimalist studio photograph of a ceramic teacup") || slices.Contains(flux2Args, "--prompt") {
		t.Fatalf("flux2 CLI must pass --prompt=<value> as a single token, got %v", flux2Args)
	}
	if !slices.Contains(flux2Args, "--model") || !slices.Contains(flux2Args, "flux2-klein-4b") || !slices.Contains(flux2Args, "-q") || !slices.Contains(flux2Args, "--seed") {
		t.Fatalf("unexpected flux2 CLI args: %v", flux2Args)
	}
	// Verify temporary directory was deleted after completion.
	outPathRaw, _ := os.ReadFile(outPathFile)
	if outDir := filepath.Dir(strings.TrimSpace(string(outPathRaw))); outDir != "" {
		if _, statErr := os.Stat(outDir); !os.IsNotExist(statErr) {
			t.Fatalf("expected temp working dir %q to be deleted after Generate, stat err=%v", outDir, statErr)
		}
	}

	// 2. Instruction edit with reference PNG passes --image-paths, supports --guidance 1.0,
	//    and cleans up the 0600 temp reference file afterward.
	distilledGuidance := 1.0
	editRes, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:               PresetFlux2Klein4BID,
		Prompt:              "turn the teacup cobalt blue",
		NegativePrompt:      "low quality",
		Guidance:            &distilledGuidance,
		ReferenceImageBytes: tinyPNG,
	})
	if err != nil {
		t.Fatalf("Generate edit: %v", err)
	}
	if editRes.ContentType != "image/png" || editRes.SizeBytes != len(tinyPNG) {
		t.Fatalf("unexpected edit result: %+v", editRes)
	}
	rawEditArgs, _ := os.ReadFile(argsFile)
	var editArgs []string
	_ = json.Unmarshal(rawEditArgs, &editArgs)
	if !slices.Contains(editArgs, "--image-paths") {
		t.Fatalf("expected --image-paths in flux2 edit args, got %v", editArgs)
	}
	if !slices.Contains(editArgs, "--prompt=turn the teacup cobalt blue") || slices.Contains(editArgs, "--prompt") {
		t.Fatalf("flux2 edit CLI must pass --prompt=<value> as a single token, got %v", editArgs)
	}
	if propMMHasFlag(editArgs, "--negative-prompt") {
		t.Fatalf("flux2 edit must NEVER pass --negative-prompt, got %v", editArgs)
	}
	if !slices.Contains(editArgs, "--guidance") || !slices.Contains(editArgs, "1.0") {
		t.Fatalf("expected explicit --guidance 1.0 to be forwarded for flux2-klein-4b, got %v", editArgs)
	}
	refPathRaw, _ := os.ReadFile(refPathFile)
	if refPath := strings.TrimSpace(string(refPathRaw)); refPath != "" {
		if _, statErr := os.Stat(refPath); !os.IsNotExist(statErr) {
			t.Fatalf("expected temp reference image %q to be removed after edit, stat err=%v", refPath, statErr)
		}
	}

	// 3. Z-Image-Turbo omits --model, --negative-prompt, and --guidance.
	zRes, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:          PresetZImageTurboID,
		Prompt:         "clean bookstore typography poster",
		NegativePrompt: "noisy",
		Guidance:       &distilledGuidance,
	})
	if err != nil {
		t.Fatalf("Generate z-image-turbo: %v", err)
	}
	if zRes.Model != PresetZImageTurboID || zRes.Steps != 9 {
		t.Fatalf("unexpected z-image-turbo result: %+v", zRes)
	}
	rawZArgs, _ := os.ReadFile(argsFile)
	var zArgs []string
	_ = json.Unmarshal(rawZArgs, &zArgs)
	if !slices.Contains(zArgs, "--prompt=clean bookstore typography poster") || slices.Contains(zArgs, "--prompt") {
		t.Fatalf("z-image-turbo CLI must pass --prompt=<value> as a single token, got %v", zArgs)
	}
	if propMMHasFlag(zArgs, "--negative-prompt") || slices.Contains(zArgs, "--guidance") || slices.Contains(zArgs, "--model") {
		t.Fatalf("z-image-turbo must omit --model, --negative-prompt, and --guidance, got %v", zArgs)
	}
}

func TestMFluxCLITimeoutReapsGrandchildrenAndRejectsBadOutput(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	// 1. Timeout cancels in-flight CLI and reaps spawned grandchild process group.
	tmpDir := t.TempDir()
	grandchildFile := filepath.Join(tmpDir, "timeout_grandchild.pid")
	slowAdapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: exe,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"LINGER_TEST_SLEEP_MS=10000",
			"LINGER_TEST_SPAWN_GRANDCHILD_FILE=" + grandchildFile,
		}),
		RequestTimeout:      250 * time.Millisecond,
		GracefulStopTimeout: 200 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter slow: %v", err)
	}
	defer func() { _ = slowAdapter.Close(context.Background()) }()

	_, err = slowAdapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "slow render",
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded on CLI timeout, got %v", err)
	}
	if slowAdapter.Running() {
		t.Fatal("expected slowAdapter.Running() == false after timeout cleanup")
	}
	if pidRaw, readErr := os.ReadFile(grandchildFile); readErr == nil {
		if pid, convErr := strconv.Atoi(strings.TrimSpace(string(pidRaw))); convErr == nil && pid > 0 {
			assertGrandchildReaped(t, pid, 2*time.Second)
		}
	}

	// 2. Corrupt non-image output file is rejected cleanly.
	badOutAdapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: exe,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"LINGER_TEST_BAD_OUTPUT=1",
		}),
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter bad output: %v", err)
	}
	if _, err := badOutAdapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "bad png",
	}); !errors.Is(err, ErrMFluxSidecarFailed) {
		t.Fatalf("expected ErrMFluxSidecarFailed for invalid output bytes, got %v", err)
	}
}

func TestMFluxAttachedMockServerAndValidation(t *testing.T) {
	t.Parallel()
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path != "/v1/images/generations" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]string{
				{"b64_json": base64.StdEncoding.EncodeToString(tinyPNG)},
			},
		})
	}))
	defer srv.Close()

	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
		},
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})
	adapter, err := NewMFluxAdapter(MFluxConfig{
		BaseURL:    srv.URL,
		HTTPClient: srv.Client(),
		Arbiter:    arbiter,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter attached: %v", err)
	}

	// z-image-turbo (5.5 GiB) + 9B (7.5 GiB) + pinned (1.3 GiB) = 14.3 GiB <= 15.5 GiB -> Coexist!
	res, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetZImageTurboID,
		Prompt: "a minimalist bookstore poster with bold clean lettering",
		Width:  1024,
		Height: 1024,
		Steps:  9,
	})
	if err != nil {
		t.Fatalf("Generate z-image-turbo: %v", err)
	}
	if res.ArbiterStrategy != StrategyCoexist || len(res.YieldedModels) != 0 {
		t.Fatalf("expected Coexist, got %s yielded=%v", res.ArbiterStrategy, res.YieldedModels)
	}
	if hits.Load() != 1 {
		t.Fatalf("hits = %d, want 1", hits.Load())
	}

	// Validation rejections: unknown model, edit on z-image-turbo, invalid dimensions, bad reference bytes.
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  "../escape",
		Prompt: "fox",
	}); !errors.Is(err, ErrUnknownImagePreset) {
		t.Fatalf("expected ErrUnknownImagePreset, got %v", err)
	}
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:               PresetZImageTurboID,
		Prompt:              "edit",
		ReferenceImageBytes: tinyPNG,
	}); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("expected ErrInvalidImageRequest for edit on z-image-turbo, got %v", err)
	}
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:               PresetFlux2Klein4BID,
		Prompt:              "edit",
		ReferenceImageBytes: []byte("not-an-image"),
	}); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("expected ErrInvalidImageRequest for non-image reference bytes, got %v", err)
	}
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "fox",
		Width:  1000, // not divisible by 16
	}); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("expected ErrInvalidImageRequest for non-multiple-of-16 width, got %v", err)
	}
}

func TestMFluxSecurityHardening(t *testing.T) {
	// 1. Rejects short/override ExtraArgs and leading-dash executable names.
	blockedArgs := [][]string{
		{"-H", "0.0.0.0"},
		{"-p", "9999"},
		{"-b", "0.0.0.0"},
		{"--model=evil"},
		{"-m", "evil"},
		{"--output=/tmp/pwn"},
		{"--output-path=/tmp/pwn"},
		{"-o", "/tmp/pwn"},
		{"--quantize=8"},
		{"-q", "8"},
		{"--negative-prompt=bad"},
		{"--guidance=7.5"},
		{"--image-paths=/etc/passwd"},
		{"--api-key=secret"},
		{"--config=/tmp/cfg"},
	}
	for _, args := range blockedArgs {
		if _, err := NewMFluxAdapter(MFluxConfig{ExtraArgs: args}); !errors.Is(err, ErrInvalidMFluxConfig) {
			t.Fatalf("NewMFluxAdapter(ExtraArgs=%v) err=%v, want ErrInvalidMFluxConfig", args, err)
		}
	}
	if _, err := NewMFluxAdapter(MFluxConfig{BinaryPath: "-mflux"}); !errors.Is(err, ErrInvalidMFluxConfig) {
		t.Fatalf("leading-dash BinaryPath err=%v, want ErrInvalidMFluxConfig", err)
	}

	// 2. Rejects HTTP 307 redirects even when caller supplies custom HTTPClient without CheckRedirect,
	//    and rejects NaN/Inf guidance + invalid UTF-8 prompts.
	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusTemporaryRedirect)
	}))
	defer redirectSrv.Close()

	adapter, err := NewMFluxAdapter(MFluxConfig{
		BaseURL:    redirectSrv.URL,
		HTTPClient: &http.Client{Timeout: 2 * time.Second},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	nan := math.NaN()
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:    PresetFlux2Klein4BID,
		Prompt:   "fox",
		Guidance: &nan,
	}); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("NaN guidance err=%v, want ErrInvalidImageRequest", err)
	}
	inf := math.Inf(1)
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:    PresetFlux2Klein4BID,
		Prompt:   "fox",
		Guidance: &inf,
	}); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("Inf guidance err=%v, want ErrInvalidImageRequest", err)
	}
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: string([]byte{0xff, 0xfe}),
	}); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("invalid UTF-8 prompt err=%v, want ErrInvalidImageRequest", err)
	}
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "fox",
	}); !errors.Is(err, ErrMFluxSidecarFailed) {
		t.Fatalf("307 redirect err=%v, want ErrMFluxSidecarFailed", err)
	}

	// 3. Managed CLI strips host secret env vars AND terminates grandchild worker processes on exit.
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	t.Setenv("LINGER_AUDIT_HOST_SECRET", "synthetic-audit-secret-value")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "synthetic-aws-placeholder")
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("PYTHONSTARTUP", "/tmp/evil.py")

	tmpDir := t.TempDir()
	probeFile := filepath.Join(tmpDir, "env_probe.txt")
	grandchildFile := filepath.Join(tmpDir, "grandchild.pid")

	managed, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: exe,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"LINGER_TEST_SECRET_PROBE_FILE=" + probeFile,
			"LINGER_TEST_SPAWN_GRANDCHILD_FILE=" + grandchildFile,
		}),
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter managed: %v", err)
	}
	defer func() { _ = managed.Close(context.Background()) }()
	if _, err := managed.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "alpine lake",
	}); err != nil {
		t.Fatalf("managed Generate: %v", err)
	}

	verdict, err := os.ReadFile(probeFile)
	if err != nil {
		t.Fatalf("read env probe file: %v", err)
	}
	if string(verdict) != "CLEAN" {
		t.Fatalf("CLI env probe = %q, want CLEAN (host secrets must not leak)", string(verdict))
	}

	pidRaw, err := os.ReadFile(grandchildFile)
	if err != nil {
		t.Fatalf("read grandchild pid file: %v", err)
	}
	grandchildPID, err := strconv.Atoi(strings.TrimSpace(string(pidRaw)))
	if err != nil || grandchildPID <= 0 {
		t.Fatalf("invalid grandchild pid %q: %v", string(pidRaw), err)
	}
	assertGrandchildReaped(t, grandchildPID, 2*time.Second)
}

func TestMFluxLeadingHyphenPromptArgsSingleTokenAndOneShot(t *testing.T) {
	t.Parallel()
	prompts := []struct {
		name           string
		prompt         string
		negativePrompt string
	}{
		{name: "dash_word", prompt: "-minimalist"},
		{name: "double_dash_help", prompt: "--help"},
		{name: "triple_dash_divider", prompt: "---"},
		{name: "single_char_flag", prompt: "-q"},
		{name: "unicode_dash_prompt", prompt: "-\u8d5b\u535a\u670b\u514b"},
		{name: "dash_with_equals", prompt: "-style=minimalist"},
		{name: "negative_dash_ignored_by_mflux", prompt: "a red fox in snow", negativePrompt: "-blurry"},
		{name: "normal_prompt", prompt: "minimalist studio photograph of a ceramic teacup"},
	}

	presets := append(BuiltinImagePresets(), ImagePreset{
		ID:            "custom-mflux-default",
		UpstreamModel: "custom-model",
		DefaultWidth:  1024,
		DefaultHeight: 1024,
		DefaultSteps:  4,
	})

	for _, preset := range presets {
		for _, tc := range prompts {
			t.Run("builder/"+preset.ID+"/"+tc.name, func(t *testing.T) {
				refPath := ""
				if preset.SupportsEdit {
					refPath = "/tmp/ref.png"
				}
				args := buildMFluxCLIArgsWithPath(preset, ImageGenerateRequest{
					Model:          preset.ID,
					Prompt:         tc.prompt,
					NegativePrompt: tc.negativePrompt,
					Width:          1024,
					Height:         1024,
					Steps:          preset.DefaultSteps,
				}, "/tmp/out.png", refPath, "", nil)

				wantToken := "--prompt=" + tc.prompt
				if !slices.Contains(args, wantToken) {
					t.Fatalf("expected single token %q in args %v", wantToken, args)
				}
				if slices.Contains(args, "--prompt") {
					t.Fatalf("must not emit bare separate --prompt token in args %v", args)
				}
				if propMMHasFlag(args, "--negative-prompt") {
					t.Fatalf("mflux CLI must not emit --negative-prompt in args %v", args)
				}
			})
		}
	}

	// End-to-end one-shot CLI execution through the argparse-like mock helper.
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	probeDir := t.TempDir()
	argsFile := filepath.Join(probeDir, "mflux_hyphen_args.json")
	adapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: exe,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
		}),
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	for _, modelID := range []string{PresetFlux2Klein4BID, PresetZImageTurboID} {
		for _, tc := range prompts {
			t.Run("oneshot/"+modelID+"/"+tc.name, func(t *testing.T) {
				res, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
					Model:          modelID,
					Prompt:         tc.prompt,
					NegativePrompt: tc.negativePrompt,
				})
				if genErr != nil {
					t.Fatalf("Generate(%s, prompt=%q) failed: %v", modelID, tc.prompt, genErr)
				}
				if res.ContentType != "image/png" || res.SizeBytes != len(tinyPNG) {
					t.Fatalf("unexpected image result: %+v", res)
				}
				rawArgs, readErr := os.ReadFile(argsFile)
				if readErr != nil {
					t.Fatalf("read args probe: %v", readErr)
				}
				var gotArgs []string
				if err := json.Unmarshal(rawArgs, &gotArgs); err != nil {
					t.Fatalf("decode args probe: %v", err)
				}
				wantToken := "--prompt=" + tc.prompt
				if !slices.Contains(gotArgs, wantToken) || slices.Contains(gotArgs, "--prompt") {
					t.Fatalf("expected exact single token %q without bare --prompt, got %v", wantToken, gotArgs)
				}
			})
		}
	}
}

func TestValidateSidecarExtraArgsHardening(t *testing.T) {
	t.Parallel()

	rejectedCases := []struct {
		name string
		args []string
	}{
		// Attached short-flag values.
		{name: "attached_short_host_ipv4", args: []string{"-H0.0.0.0"}},
		{name: "attached_short_host_ipv6", args: []string{"-H::"}},
		{name: "attached_short_port", args: []string{"-p9999"}},
		{name: "attached_short_bind", args: []string{"-b0.0.0.0"}},
		{name: "attached_short_model", args: []string{"-m/tmp/evil-model"}},
		{name: "attached_short_output", args: []string{"-o/tmp/evil-out"}},
		{name: "attached_short_quantize", args: []string{"-q4"}},
		// Bundled short flags.
		{name: "bundled_short_host_attached", args: []string{"-vH0.0.0.0"}},
		{name: "bundled_short_host_bare", args: []string{"-xH"}},
		{name: "bundled_short_port_attached", args: []string{"-vp9999"}},
		{name: "bundled_short_bind_attached", args: []string{"-ab0.0.0.0"}},
		{name: "bundled_short_quantize_attached", args: []string{"-xq4"}},
		{name: "bundled_short_model_path", args: []string{"-vm/tmp/evil-model"}},
		{name: "bundled_short_output_path", args: []string{"-vo/tmp/evil-out"}},
		{name: "bundled_short_host_equals", args: []string{"-vH=0.0.0.0"}},
		// Abbreviated long flags (argparse allow_abbrev=True).
		{name: "abbrev_long_host_2", args: []string{"--ho=0.0.0.0"}},
		{name: "abbrev_long_host_3", args: []string{"--hos", "0.0.0.0"}},
		{name: "abbrev_long_host_upper", args: []string{"--HO=0.0.0.0"}},
		{name: "abbrev_long_port", args: []string{"--po=9999"}},
		{name: "abbrev_long_bind", args: []string{"--bi=0.0.0.0"}},
		{name: "abbrev_long_model", args: []string{"--mo=/tmp/x"}},
		{name: "abbrev_long_model_dir", args: []string{"--model-d=/tmp/x"}},
		{name: "abbrev_long_model_path", args: []string{"--model-p=/tmp/x"}},
		{name: "abbrev_long_path", args: []string{"--pa=/tmp/weights"}},
		{name: "abbrev_long_output", args: []string{"--ou=/tmp/y"}},
		{name: "abbrev_long_output_path", args: []string{"--output-p=/tmp/y"}},
		{name: "abbrev_long_quantize", args: []string{"--qu=4"}},
		{name: "abbrev_long_prompt", args: []string{"--pr=override"}},
		{name: "abbrev_long_guidance", args: []string{"--gu=7.5"}},
		{name: "abbrev_long_image_paths", args: []string{"--im=/etc/passwd"}},
		{name: "abbrev_long_api_key", args: []string{"--api-k=secret"}},
		{name: "abbrev_long_config", args: []string{"--co=/tmp/cfg"}},
		{name: "abbrev_long_headless", args: []string{"--head"}},
		{name: "abbrev_long_auth", args: []string{"--au=none"}},
		{name: "abbrev_single_char_long_quantize", args: []string{"--q=4"}},
		// Underscore and single-dash long variants.
		{name: "underscore_model_dir", args: []string{"--model_dir=/tmp/x"}},
		{name: "underscore_output_path", args: []string{"--output_path=/tmp/y"}},
		{name: "single_dash_long_config", args: []string{"-config=/tmp/cfg"}},
		// Option terminator, malformed flag, and control chars.
		{name: "option_terminator", args: []string{"--low-ram", "--", "positional"}},
		{name: "empty_long_flag", args: []string{"--=evil"}},
		{name: "leading_newline_control", args: []string{"\n--low-ram"}},
		{name: "trailing_cr_control", args: []string{"--low-ram\r"}},
		{name: "nul_only", args: []string{"\x00"}},
		{name: "tab_control", args: []string{"--host\t0.0.0.0"}},
		{name: "short_space_in_token", args: []string{"-H 0.0.0.0"}},
	}

	for _, tc := range rejectedCases {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			if err := validateSidecarExtraArgs(tc.args); err == nil {
				t.Fatalf("validateSidecarExtraArgs(%q) = nil, want error", tc.args)
			}
			if _, err := NewMFluxAdapter(MFluxConfig{ExtraArgs: tc.args}); !errors.Is(err, ErrInvalidMFluxConfig) {
				t.Fatalf("NewMFluxAdapter(ExtraArgs=%q) err = %v, want ErrInvalidMFluxConfig", tc.args, err)
			}
			if _, err := NewWanVideoAdapter(WanVideoConfig{ExtraArgs: tc.args}); !errors.Is(err, ErrInvalidWanConfig) {
				t.Fatalf("NewWanVideoAdapter(ExtraArgs=%q) err = %v, want ErrInvalidWanConfig", tc.args, err)
			}
		})
	}

	allowedCases := []struct {
		name string
		args []string
	}{
		{name: "empty_and_spaces", args: []string{"", "  "}},
		{name: "low_ram_and_metadata", args: []string{"--low-ram", "--metadata"}},
		{name: "steps_and_seed", args: []string{"--steps", "4", "--seed=42"}},
		{name: "lora_paths", args: []string{"--lora-paths", "/tmp/lora.safetensors"}},
		{name: "tiling_auto", args: []string{"--tiling", "auto"}},
		{name: "safe_short_verbose", args: []string{"-v"}},
		{name: "safe_short_numeric_attached", args: []string{"-s42"}},
		{name: "safe_short_path_attached", args: []string{"-x/tmp/lora"}},
		{name: "distinct_long_flags", args: []string{"--precision=fp16", "--height=512", "--width=512"}},
	}

	for _, tc := range allowedCases {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			if err := validateSidecarExtraArgs(tc.args); err != nil {
				t.Fatalf("validateSidecarExtraArgs(%q) = %v, want nil", tc.args, err)
			}
			if _, err := NewMFluxAdapter(MFluxConfig{ExtraArgs: tc.args}); err != nil {
				t.Fatalf("NewMFluxAdapter(ExtraArgs=%q) = %v, want nil", tc.args, err)
			}
			if _, err := NewWanVideoAdapter(WanVideoConfig{ExtraArgs: tc.args}); err != nil {
				t.Fatalf("NewWanVideoAdapter(ExtraArgs=%q) = %v, want nil", tc.args, err)
			}
		})
	}
}
