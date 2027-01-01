package multimodal

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func boolPtr(v bool) *bool { return &v }

func TestMFluxQuantTierBoundariesAndParsing(t *testing.T) {
	t.Parallel()

	tierCases := []struct {
		name           string
		hostTotalBytes uint64
		wantTier       string
		wantBits       int
		wantSmallTE    bool
	}{
		{name: "unknown_zero_defaults_q4", hostTotalBytes: 0, wantTier: MFluxQuantTierQ4, wantBits: 4, wantSmallTE: true},
		{name: "8gib_under_16", hostTotalBytes: 8 * giB, wantTier: MFluxQuantTierQ3, wantBits: 3, wantSmallTE: true},
		{name: "16gib_minus_1", hostTotalBytes: 16*giB - 1, wantTier: MFluxQuantTierQ3, wantBits: 3, wantSmallTE: true},
		{name: "exact_16gib", hostTotalBytes: 16 * giB, wantTier: MFluxQuantTierQ4, wantBits: 4, wantSmallTE: true},
		{name: "exact_24gib", hostTotalBytes: 24 * giB, wantTier: MFluxQuantTierQ4, wantBits: 4, wantSmallTE: true},
		{name: "32gib_minus_1", hostTotalBytes: 32*giB - 1, wantTier: MFluxQuantTierQ4, wantBits: 4, wantSmallTE: false},
		{name: "exact_32gib", hostTotalBytes: 32 * giB, wantTier: MFluxQuantTierQ8, wantBits: 8, wantSmallTE: false},
		{name: "exact_48gib", hostTotalBytes: 48 * giB, wantTier: MFluxQuantTierQ8, wantBits: 8, wantSmallTE: false},
		{name: "64gib_minus_1", hostTotalBytes: 64*giB - 1, wantTier: MFluxQuantTierQ8, wantBits: 8, wantSmallTE: false},
		{name: "exact_64gib", hostTotalBytes: 64 * giB, wantTier: MFluxQuantTierBF16, wantBits: 0, wantSmallTE: false},
		{name: "128gib", hostTotalBytes: 128 * giB, wantTier: MFluxQuantTierBF16, wantBits: 0, wantSmallTE: false},
	}
	for _, tc := range tierCases {
		t.Run(tc.name, func(t *testing.T) {
			if got := RecommendedMFluxQuantTier(tc.hostTotalBytes); got != tc.wantTier {
				t.Fatalf("RecommendedMFluxQuantTier(%d) = %q, want %q", tc.hostTotalBytes, got, tc.wantTier)
			}
			if bitsVal := MFluxQuantBitsForTier(tc.wantTier); bitsVal != tc.wantBits {
				t.Fatalf("MFluxQuantBitsForTier(%q) = %d, want %d", tc.wantTier, bitsVal, tc.wantBits)
			}
			if gotTE := DefaultSmallTextEncoderForHost(tc.hostTotalBytes); gotTE != tc.wantSmallTE {
				t.Fatalf("DefaultSmallTextEncoderForHost(%d) = %v, want %v", tc.hostTotalBytes, gotTE, tc.wantSmallTE)
			}
		})
	}

	validParses := map[string]string{
		"":            "",
		"auto":        "",
		"AUTO":        "",
		"q3":          MFluxQuantTierQ3,
		"3":           MFluxQuantTierQ3,
		"3-bit":       MFluxQuantTierQ3,
		"q4":          MFluxQuantTierQ4,
		"4":           MFluxQuantTierQ4,
		"4bit":        MFluxQuantTierQ4,
		"q8":          MFluxQuantTierQ8,
		"8":           MFluxQuantTierQ8,
		"8-bit":       MFluxQuantTierQ8,
		"bf16":        MFluxQuantTierBF16,
		"16":          MFluxQuantTierBF16,
		"unquantized": MFluxQuantTierBF16,
		"none":        MFluxQuantTierBF16,
	}
	for raw, want := range validParses {
		got, err := ParseMFluxQuantTier(raw)
		if err != nil || got != want {
			t.Fatalf("ParseMFluxQuantTier(%q) = (%q, %v), want (%q, nil)", raw, got, err, want)
		}
	}

	invalidParses := []string{
		"q2", "q5", "q16", "fp32",
		"4 --host=0.0.0.0", "q4;rm -rf /", "q4\n", "q4\x00", "--small-text-encoder",
	}
	for _, raw := range invalidParses {
		if got, err := ParseMFluxQuantTier(raw); !errors.Is(err, ErrInvalidImageRequest) {
			t.Fatalf("ParseMFluxQuantTier(%q) = (%q, %v), want ErrInvalidImageRequest", raw, got, err)
		}
	}
}

func TestMFluxQuantPreQuantizedRepoResolutionAndMemoryMath(t *testing.T) {
	t.Parallel()

	flux2, ok := LookupImagePreset(PresetFlux2Klein4BID)
	if !ok {
		t.Fatal("missing flux2-klein-4b preset")
	}
	zTurbo, ok := LookupImagePreset(PresetZImageTurboID)
	if !ok {
		t.Fatal("missing z-image-turbo preset")
	}
	qwen, ok := LookupImagePreset(PresetQwenImage21ID)
	if !ok {
		t.Fatal("missing qwen-image-2.1 preset")
	}
	iris, ok := LookupImagePreset(PresetIris3BID)
	if !ok {
		t.Fatal("missing iris-3b preset")
	}

	// mflux >= 0.25.0 resolves mflux-community/<model>-mflux-q<N> prequantized repos.
	repo, preq := ResolvePreQuantizedRepoID(flux2, MFluxQuantTierQ4, true)
	if !preq || repo != "mflux-community/flux2-klein-4b-mflux-q4" {
		t.Fatalf("ResolvePreQuantizedRepoID(flux2, q4, v025) = (%q, %v)", repo, preq)
	}
	repoQ3, preqQ3 := ResolvePreQuantizedRepoID(qwen, MFluxQuantTierQ3, true)
	if !preqQ3 || repoQ3 != "mflux-community/qwen-image-2.1-mflux-q3" {
		t.Fatalf("ResolvePreQuantizedRepoID(qwen, q3, v025) = (%q, %v)", repoQ3, preqQ3)
	}
	repoIris, preqIris := ResolvePreQuantizedRepoID(iris, MFluxQuantTierQ4, true)
	if !preqIris || repoIris != "mflux-community/iris-3b-mflux-q4" {
		t.Fatalf("ResolvePreQuantizedRepoID(iris, q4, v025) = (%q, %v)", repoIris, preqIris)
	}
	// bf16 or legacy mflux < 0.25.0 resolves upstream unquantized repo.
	repoBF16, preqBF16 := ResolvePreQuantizedRepoID(flux2, MFluxQuantTierBF16, true)
	if preqBF16 || repoBF16 != "black-forest-labs/FLUX.2-klein-4B" {
		t.Fatalf("ResolvePreQuantizedRepoID(flux2, bf16, v025) = (%q, %v)", repoBF16, preqBF16)
	}
	repoLegacy, preqLegacy := ResolvePreQuantizedRepoID(zTurbo, MFluxQuantTierQ4, false)
	if preqLegacy || repoLegacy != "Tongyi-MAI/Z-Image-Turbo" {
		t.Fatalf("ResolvePreQuantizedRepoID(z-image-turbo, q4, legacy) = (%q, %v)", repoLegacy, preqLegacy)
	}

	// Repo ID validation rejects traversal, smuggling, and malformed values.
	for _, badRepo := range []string{"", "../evil/repo", "org/../repo", "-bad/repo", "org/-bad", "org/repo;id", "onlyone", "a/b/c", "org/repo\n"} {
		if IsSafeHFRepoID(badRepo) {
			t.Fatalf("IsSafeHFRepoID(%q) = true, want false", badRepo)
		}
	}

	// Pre-quantized v0.25.0 fast-path has strictly lower peak RAM than legacy mflux < 0.25.0.
	baseReq := ImageGenerateRequest{Model: PresetFlux2Klein4BID, Prompt: "fox", Width: 1024, Height: 1024, Steps: 4}
	v025Plan, err := ResolveMFluxExecutionPlan(flux2, baseReq, MFluxPolicyContext{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBaselineBytes:  DefaultPinnedReserveBytes,
		MFluxVersion:         "0.25.0",
		MFluxV025Supported:   true,
	})
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan v025: %v", err)
	}
	legacyPlan, err := ResolveMFluxExecutionPlan(flux2, baseReq, MFluxPolicyContext{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBaselineBytes:  DefaultPinnedReserveBytes,
		MFluxVersion:         "0.23.2",
		MFluxV025Supported:   false,
	})
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan legacy: %v", err)
	}
	if !v025Plan.PrequantizedFastPath || legacyPlan.PrequantizedFastPath {
		t.Fatalf("unexpected prequantized flags: v025=%+v legacy=%+v", v025Plan, legacyPlan)
	}
	if v025Plan.EstimatedPeakBytes >= legacyPlan.EstimatedPeakBytes {
		t.Fatalf("expected v025 pre-quantized peak (%d) < legacy peak (%d)", v025Plan.EstimatedPeakBytes, legacyPlan.EstimatedPeakBytes)
	}

	// Explicit bf16 override on a constrained 24 GiB host clamps safely inside the redline with a warning.
	bf16Req := baseReq
	bf16Req.Quantization = MFluxQuantTierBF16
	clampedPlan, err := ResolveMFluxExecutionPlan(flux2, bf16Req, MFluxPolicyContext{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBaselineBytes:  DefaultPinnedReserveBytes,
		MFluxVersion:         "0.25.0",
		MFluxV025Supported:   true,
	})
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan clamped bf16: %v", err)
	}
	if !clampedPlan.QuantClamped || clampedPlan.QuantTier != MFluxQuantTierQ4 || clampedPlan.QuantWarning == "" {
		t.Fatalf("expected bf16 on 24 GiB to clamp to q4 with warning, got %+v", clampedPlan)
	}
	if clampedPlan.EstimatedPeakBytes+DefaultPinnedReserveBytes > Default24GBSafeBudgetBytes {
		t.Fatalf("clamped peak (%d) + pinned (%d) exceeds 24 GiB safe budget (%d)",
			clampedPlan.EstimatedPeakBytes, DefaultPinnedReserveBytes, Default24GBSafeBudgetBytes)
	}

	// Explicit bf16 override on 64 GiB host is honored without clamping.
	bf16On64, err := ResolveMFluxExecutionPlan(flux2, bf16Req, MFluxPolicyContext{
		HostTotalMemoryBytes: 64 * giB,
		SafeBudgetBytes:      56 * giB,
		PinnedBaselineBytes:  DefaultPinnedReserveBytes,
		MFluxVersion:         "0.25.0",
		MFluxV025Supported:   true,
	})
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan bf16 on 64 GiB: %v", err)
	}
	if bf16On64.QuantClamped || bf16On64.QuantTier != MFluxQuantTierBF16 || bf16On64.QuantBits != 0 {
		t.Fatalf("expected bf16 honored on 64 GiB, got %+v", bf16On64)
	}

	// Overflow-free saturation on extreme synthetic presets.
	hugePreset := ImagePreset{
		ID:                       "synthetic-huge",
		EstimatedPeakBytes:       math.MaxUint64 - 16,
		DefaultWidth:             256,
		DefaultHeight:            256,
		SupportsSmallTextEncoder: true,
	}
	satPeak, err := EstimateImagePeakBytesForPlan(hugePreset, ImageGenerateRequest{
		Width:               2048,
		Height:              2048,
		Steps:               4,
		ReferenceImageBytes: tinyPNG,
	}, MFluxExecutionPlan{
		QuantTier:        MFluxQuantTierBF16,
		SmallTextEncoder: false,
	})
	if err != nil || satPeak != math.MaxUint64 {
		t.Fatalf("EstimateImagePeakBytesForPlan overflow saturation = (%d, %v), want MaxUint64", satPeak, err)
	}

	// 16 GiB host (safeBudget=10 GiB): flux2-klein-4b q4 (10.5 GiB) auto-clamps to q3 (8.5 GiB).
	clamped16, err := ResolveMFluxExecutionPlan(flux2, baseReq, MFluxPolicyContext{
		HostTotalMemoryBytes: 16 * giB,
		SafeBudgetBytes:      10 * giB,
		PinnedBaselineBytes:  0,
		MFluxVersion:         "0.25.0",
		MFluxV025Supported:   true,
	})
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan 16GB: %v", err)
	}
	if !clamped16.QuantClamped || clamped16.QuantTier != MFluxQuantTierQ3 || clamped16.QuantBits != 3 || clamped16.QuantWarning == "" {
		t.Fatalf("expected 16GB flux2-klein-4b to auto-clamp to q3 with warning, got %+v", clamped16)
	}
	if clamped16.EstimatedPeakBytes > 10*giB {
		t.Fatalf("clamped 16GB peak %d exceeds 10 GiB budget", clamped16.EstimatedPeakBytes)
	}

	// Quant-specific local weight directory (<ModelBaseDir>/multimodal/mflux/<preset>-q3)
	// is resolved cleanly and skips -q on the CLI.
	modelBase := t.TempDir()
	q3Dir := filepath.Join(modelBase, "multimodal", "mflux", PresetFlux2Klein4BID+"-q3")
	if err := os.MkdirAll(q3Dir, 0o700); err != nil {
		t.Fatalf("mkdir q3Dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(q3Dir, "model.safetensors"), []byte("weights"), 0o600); err != nil {
		t.Fatalf("write weights: %v", err)
	}
	localAdapter, err := NewMFluxAdapter(MFluxConfig{ModelBaseDir: modelBase})
	if err != nil {
		t.Fatalf("NewMFluxAdapter local: %v", err)
	}
	gotLocal := localAdapter.resolveLocalModelPathForQuant(flux2, MFluxQuantTierQ3)
	if gotLocal != q3Dir {
		t.Fatalf("resolveLocalModelPathForQuant(q3) = %q, want %q", gotLocal, q3Dir)
	}
	argsLocal := buildMFluxCLIArgsWithPlan(flux2, baseReq, "/tmp/out.png", "", gotLocal, clamped16, nil)
	if !slices.Contains(argsLocal, "--path") || !slices.Contains(argsLocal, q3Dir) || slices.Contains(argsLocal, "-q") {
		t.Fatalf("expected --path without -q for local prequantized weights, got %v", argsLocal)
	}
}

func TestMFluxQwenImage21SmallTextEncoder24GBVs64GB(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	v025Probe := func(context.Context, string) (MFluxRuntimeProbe, error) {
		return MFluxRuntimeProbe{
			MFluxVersion:  "0.25.0",
			PythonVersion: "3.12.8",
			PillowVersion: "13.0.0",
			Source:        "injected",
		}, nil
	}

	// 1. 24 GiB host: automatically enables --small-text-encoder and -q 4 so
	//    Qwen-Image-2.1 fits cleanly inside 15.5 GiB (soft-yielding 20B LLM).
	argsFile24 := filepath.Join(t.TempDir(), "qwen_24gb_args.json")
	llm24 := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
		},
	}
	arb24 := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          DefaultPinnedReserveBytes,
		LLM:                  llm24,
	})
	adapter24, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: exe,
		Arbiter:    arb24,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile24,
		}),
		RuntimeProbe:   v025Probe,
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter 24GB: %v", err)
	}
	defer func() { _ = adapter24.Close(context.Background()) }()

	res24, err := adapter24.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetQwenImage21ID,
		Prompt: "--small-text-encoder cybernetic library in rain",
	})
	if err != nil {
		t.Fatalf("Generate qwen-image-2.1 on 24GB: %v", err)
	}
	if !res24.SmallTextEncoder || res24.Quantization != MFluxQuantTierQ4 || !res24.PrequantizedFastPath {
		t.Fatalf("unexpected 24GB qwen-image-2.1 result metadata: %+v", res24)
	}
	if res24.ResolvedRepoID != "mflux-community/qwen-image-2.1-mflux-q4" || res24.Steps != 20 {
		t.Fatalf("unexpected repo/steps: repo=%q steps=%d", res24.ResolvedRepoID, res24.Steps)
	}
	if res24.ArbiterStrategy != StrategySoftYield {
		t.Fatalf("expected SoftYield on 24GB with 20B LLM, got %s", res24.ArbiterStrategy)
	}
	raw24, err := os.ReadFile(argsFile24)
	if err != nil {
		t.Fatalf("read 24GB args: %v", err)
	}
	var got24 []string
	if err := json.Unmarshal(raw24, &got24); err != nil {
		t.Fatalf("decode 24GB args: %v", err)
	}
	if !slices.Contains(got24, "--small-text-encoder") {
		t.Fatalf("expected --small-text-encoder on 24GB host, got %v", got24)
	}
	if !slices.Contains(got24, "-q") || !slices.Contains(got24, "4") {
		t.Fatalf("expected -q 4 on 24GB host, got %v", got24)
	}
	if !slices.Contains(got24, "--prompt=--small-text-encoder cybernetic library in rain") || slices.Contains(got24, "--prompt") {
		t.Fatalf("expected single-token --prompt= hardening, got %v", got24)
	}

	// 2. Explicitly disabling --small-text-encoder on 24 GiB exceeds the 15.5 GiB
	//    safe redline (~25.8 GiB) and is rejected by MemoryArbiter!
	if _, err := adapter24.Generate(t.Context(), ImageGenerateRequest{
		Model:            PresetQwenImage21ID,
		Prompt:           "full text encoder on 24gb must reject",
		SmallTextEncoder: boolPtr(false),
	}); !errors.Is(err, ErrExceedsMemoryBudget) {
		t.Fatalf("expected ErrExceedsMemoryBudget when disabling --small-text-encoder on 24GB, got %v", err)
	}

	// 3. 64 GiB host: defaults to full text encoder (no --small-text-encoder) and bf16 (no -q).
	argsFile64 := filepath.Join(t.TempDir(), "qwen_64gb_args.json")
	arb64 := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 64 * giB,
		PinnedBytes:          DefaultPinnedReserveBytes,
	})
	adapter64, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: exe,
		Arbiter:    arb64,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile64,
		}),
		RuntimeProbe:   v025Probe,
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter 64GB: %v", err)
	}
	defer func() { _ = adapter64.Close(context.Background()) }()

	res64, err := adapter64.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetQwenImage21ID,
		Prompt: "studio portrait on 64gb mac",
	})
	if err != nil {
		t.Fatalf("Generate qwen-image-2.1 on 64GB: %v", err)
	}
	if res64.SmallTextEncoder || res64.Quantization != MFluxQuantTierBF16 {
		t.Fatalf("expected 64GB default full text encoder + bf16, got %+v", res64)
	}
	raw64, _ := os.ReadFile(argsFile64)
	var got64 []string
	_ = json.Unmarshal(raw64, &got64)
	if slices.Contains(got64, "--small-text-encoder") {
		t.Fatalf("did not expect --small-text-encoder by default on 64GB, got %v", got64)
	}
	if slices.Contains(got64, "-q") {
		t.Fatalf("did not expect -q for bf16 on 64GB, got %v", got64)
	}

	// 4. Explicit SmallTextEncoder=true on 64 GiB honors caller override.
	res64Small, err := adapter64.Generate(t.Context(), ImageGenerateRequest{
		Model:            PresetQwenImage21ID,
		Prompt:           "fast small text encoder on 64gb",
		SmallTextEncoder: boolPtr(true),
	})
	if err != nil {
		t.Fatalf("Generate qwen-image-2.1 explicit small TE on 64GB: %v", err)
	}
	if !res64Small.SmallTextEncoder {
		t.Fatalf("expected SmallTextEncoder=true when explicitly requested, got %+v", res64Small)
	}
	raw64Small, _ := os.ReadFile(argsFile64)
	var got64Small []string
	_ = json.Unmarshal(raw64Small, &got64Small)
	if !slices.Contains(got64Small, "--small-text-encoder") {
		t.Fatalf("expected --small-text-encoder when explicitly requested on 64GB, got %v", got64Small)
	}
}

func TestMFluxIris3BFourStepArgsAnd24GBCoexist(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	// Binary resolution maps iris-3b -> mflux-generate-iris and qwen-image-2.1 -> mflux-generate-qwen.
	resolverAdapter, err := NewMFluxAdapter(MFluxConfig{
		LookPath: func(file string) (string, error) {
			return "/opt/homebrew/bin/" + file, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter resolver: %v", err)
	}
	if got, err := resolverAdapter.ResolveBinaryForPreset(PresetIris3BID, false); err != nil || !strings.HasSuffix(got, MFluxIrisCLI) {
		t.Fatalf("ResolveBinaryForPreset(iris-3b) = (%q, %v), want %s", got, err, MFluxIrisCLI)
	}
	if got, err := resolverAdapter.ResolveBinaryForPreset(PresetQwenImage21ID, false); err != nil || !strings.HasSuffix(got, MFluxQwenImageCLI) {
		t.Fatalf("ResolveBinaryForPreset(qwen-image-2.1) = (%q, %v), want %s", got, err, MFluxQwenImageCLI)
	}

	// Iris-3B (4.5 GiB) + 9B LLM (7.5 GiB) + pinned (1.3 GiB) = 13.3 GiB <= 15.5 GiB -> Coexist!
	argsFile := filepath.Join(t.TempDir(), "iris_args.json")
	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
		},
	}
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          DefaultPinnedReserveBytes,
		LLM:                  llm,
	})
	adapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: exe,
		Arbiter:    arb,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
		}),
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter iris: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	res, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetIris3BID,
		Prompt: "-minimalist geometric ceramic vase",
	})
	if err != nil {
		t.Fatalf("Generate iris-3b: %v", err)
	}
	if res.Steps != 4 || !res.Preset.NoVAE || res.Quantization != MFluxQuantTierQ4 || !res.PrequantizedFastPath {
		t.Fatalf("unexpected iris-3b result: %+v", res)
	}
	if res.ArbiterStrategy != StrategyCoexist || len(llm.unloadedIDs()) != 0 {
		t.Fatalf("expected iris-3b to Coexist with 9B LLM on 24GB, got strategy=%s unloaded=%v", res.ArbiterStrategy, llm.unloadedIDs())
	}

	rawArgs, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatalf("read iris args: %v", err)
	}
	var gotArgs []string
	if err := json.Unmarshal(rawArgs, &gotArgs); err != nil {
		t.Fatalf("decode iris args: %v", err)
	}
	wantPairs := [][]string{
		{"--model", "iris-3b"},
		{"--steps", "4"},
		{"-q", "4"},
	}
	for _, pair := range wantPairs {
		idx := slices.Index(gotArgs, pair[0])
		if idx < 0 || idx+1 >= len(gotArgs) || gotArgs[idx+1] != pair[1] {
			t.Fatalf("expected %v in iris-3b args, got %v", pair, gotArgs)
		}
	}
	if slices.Contains(gotArgs, "--small-text-encoder") || propMMHasFlag(gotArgs, "--negative-prompt") {
		t.Fatalf("iris-3b must not pass --small-text-encoder or --negative-prompt: %v", gotArgs)
	}
	if !slices.Contains(gotArgs, "--prompt=-minimalist geometric ceramic vase") || slices.Contains(gotArgs, "--prompt") {
		t.Fatalf("iris-3b must use single-token --prompt=, got %v", gotArgs)
	}

	// Reference image edit on no-VAE iris-3b is rejected cleanly.
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:               PresetIris3BID,
		Prompt:              "edit",
		ReferenceImageBytes: tinyPNG,
	}); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("expected ErrInvalidImageRequest for edit on iris-3b, got %v", err)
	}
}

func TestMFluxV025BackwardCompatWithMFlux023AndArgparseHardening(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	// Smuggling --small-text-encoder or abbreviated forms via ExtraArgs must be rejected.
	for _, badArgs := range [][]string{
		{"--small-text-encoder"},
		{"--small_text_encoder"},
		{"--small-text"},
		{"--sm"},
	} {
		if _, err := NewMFluxAdapter(MFluxConfig{ExtraArgs: badArgs}); !errors.Is(err, ErrInvalidMFluxConfig) {
			t.Fatalf("NewMFluxAdapter(ExtraArgs=%v) = %v, want ErrInvalidMFluxConfig", badArgs, err)
		}
	}

	// Legacy mflux 0.23.2 with safe Python 3.11.9 & Pillow 13.0.0:
	// - flux2-klein-4b and z-image-turbo continue working without v0.25.0-only flags.
	// - qwen-image-2.1 and iris-3b fail cleanly with ErrMFluxVersionUnsupported without evicting LLMs.
	argsFile := filepath.Join(t.TempDir(), "legacy_023_args.json")
	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
		},
	}
	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          DefaultPinnedReserveBytes,
		LLM:                  llm,
	})
	legacyAdapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: exe,
		Arbiter:    arb,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
		}),
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{
				MFluxVersion:  "0.23.2",
				PythonVersion: "3.11.9",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter legacy 0.23: %v", err)
	}
	defer func() { _ = legacyAdapter.Close(context.Background()) }()

	st := legacyAdapter.Status()
	if st.PrequantizedSupported || st.MFluxVersion != "0.23.2" {
		t.Fatalf("expected prequantized_supported=false on 0.23.2, got %+v", st)
	}
	if !st.PresetAvailability[PresetFlux2Klein4BID] || !st.PresetAvailability[PresetZImageTurboID] {
		t.Fatalf("expected legacy presets available on 0.23.2, got %+v", st.PresetAvailability)
	}
	if st.PresetAvailability[PresetQwenImage21ID] || st.PresetAvailability[PresetIris3BID] {
		t.Fatalf("expected v0.25.0 presets unavailable on 0.23.2, got %+v", st.PresetAvailability)
	}

	// v0.25.0 presets must reject BEFORE touching MemoryArbiter / unloading LLM.
	for _, v025Model := range []string{PresetQwenImage21ID, PresetIris3BID} {
		if _, genErr := legacyAdapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  v025Model,
			Prompt: "test",
		}); !errors.Is(genErr, ErrMFluxVersionUnsupported) {
			t.Fatalf("Generate(%s) on mflux 0.23.2 err = %v, want ErrMFluxVersionUnsupported", v025Model, genErr)
		}
	}
	if len(llm.unloadedIDs()) != 0 {
		t.Fatalf("unsupported v0.25.0 preset must not evict loaded LLM, got unloaded=%v", llm.unloadedIDs())
	}

	// Legacy z-image-turbo still runs cleanly on mflux 0.23.2 with zero v0.25.0 flags.
	res, err := legacyAdapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetZImageTurboID,
		Prompt: "autumn forest trail",
	})
	if err != nil {
		t.Fatalf("Generate z-image-turbo on mflux 0.23.2: %v", err)
	}
	if res.PrequantizedFastPath {
		t.Fatalf("expected PrequantizedFastPath=false on mflux 0.23.2 without local weights, got %+v", res)
	}
	rawArgs, _ := os.ReadFile(argsFile)
	var gotArgs []string
	_ = json.Unmarshal(rawArgs, &gotArgs)
	if slices.Contains(gotArgs, "--small-text-encoder") {
		t.Fatalf("legacy mflux 0.23.2 must never receive --small-text-encoder, got %v", gotArgs)
	}
	if !slices.Contains(gotArgs, "-q") || !slices.Contains(gotArgs, "4") {
		t.Fatalf("expected -q 4 on legacy mflux 0.23.2, got %v", gotArgs)
	}
}
