package multimodal

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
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
	if !preqQ3 || repoQ3 != "mflux-community/qwen-image-2-1-mflux-q3" {
		t.Fatalf("ResolvePreQuantizedRepoID(qwen, q3, v025) = (%q, %v)", repoQ3, preqQ3)
	}
	repoIris, preqIris := ResolvePreQuantizedRepoID(iris, MFluxQuantTierQ4, true)
	if !preqIris || repoIris != "mflux-community/iris-3b-turbo-mflux-q4" {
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
	// is resolved cleanly and passes --model <dir> --base-model <preset> without --path or -q.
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
	if slices.Contains(argsLocal, "--path") || !slices.Contains(argsLocal, "--model") || !slices.Contains(argsLocal, q3Dir) || !slices.Contains(argsLocal, "--base-model") || !slices.Contains(argsLocal, flux2.UpstreamModel) || slices.Contains(argsLocal, "-q") {
		t.Fatalf("expected --model <dir> --base-model <preset> without --path or -q for local prequantized weights, got %v", argsLocal)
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
	if res24.ResolvedRepoID != "mflux-community/qwen-image-2-1-mflux-q4" || res24.Steps != 20 {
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
	if !slices.Contains(got24, "--model") || !slices.Contains(got24, "mflux-community/qwen-image-2-1-mflux-q4") || !slices.Contains(got24, "--base-model") || !slices.Contains(got24, "qwen-image-2.1") || slices.Contains(got24, "-q") {
		t.Fatalf("expected explicit prequantized --model/--base-model without -q on 24GB host, got %v", got24)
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
	q64Idx := slices.Index(got64, "-q")
	if q64Idx < 0 || q64Idx+1 >= len(got64) || got64[q64Idx+1] != "none" {
		t.Fatalf("expected explicit -q none for bf16 on mflux 0.25.0 64GB host, got %v", got64)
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

	// Binary resolution maps iris-3b -> mflux-generate-iris and qwen-image-2.1 -> mflux-generate-qwen-2.1.
	resolverAdapter, err := NewMFluxAdapter(MFluxConfig{
		LookPath: func(file string) (string, error) {
			return "/opt/homebrew/bin/" + file, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter resolver: %v", err)
	}
	if got, err := resolverAdapter.ResolveBinaryForPreset(PresetIris3BID, false); err != nil || !strings.HasSuffix(got, "/mflux-generate-iris") {
		t.Fatalf("ResolveBinaryForPreset(iris-3b) = (%q, %v), want mflux-generate-iris", got, err)
	}
	if got, err := resolverAdapter.ResolveBinaryForPreset(PresetQwenImage21ID, false); err != nil || !strings.HasSuffix(got, "/mflux-generate-qwen-2.1") {
		t.Fatalf("ResolveBinaryForPreset(qwen-image-2.1) = (%q, %v), want mflux-generate-qwen-2.1", got, err)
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
		{"--model", "mflux-community/iris-3b-turbo-mflux-q4"},
		{"--base-model", "iris-3b"},
		{"--steps", "4"},
	}
	for _, pair := range wantPairs {
		idx := slices.Index(gotArgs, pair[0])
		if idx < 0 || idx+1 >= len(gotArgs) || gotArgs[idx+1] != pair[1] {
			t.Fatalf("expected %v in iris-3b args, got %v", pair, gotArgs)
		}
	}
	if slices.Contains(gotArgs, "-q") {
		t.Fatalf("iris-3b explicit prequantized repo must not pass -q: %v", gotArgs)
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

	// Smuggling --small-text-encoder, --base-model, or abbreviated forms via ExtraArgs must be rejected.
	for _, badArgs := range [][]string{
		{"--small-text-encoder"},
		{"--small_text_encoder"},
		{"--small-text"},
		{"--sm"},
		{"--base-model=dev"},
		{"--base_model=dev"},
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
	if st.PrequantizedSupported == nil || *st.PrequantizedSupported || st.MFluxVersion != "0.23.2" {
		t.Fatalf("expected prequantized_supported=false on 0.23.2, got %+v", st)
	}
	if len(st.SupportedFrontierModels) != 0 {
		t.Fatalf("expected empty SupportedFrontierModels on 0.23.2, got %v", st.SupportedFrontierModels)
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

func TestMFluxV025R2RegressionP1P2P3(t *testing.T) {
	t.Parallel()

	t.Run("P1_1_qwen_image_21_selects_qwen_2_1_executable", func(t *testing.T) {
		if MFluxQwenImageCLI != "mflux-generate-qwen-2.1" {
			t.Fatalf("MFluxQwenImageCLI = %q, want %q", MFluxQwenImageCLI, "mflux-generate-qwen-2.1")
		}
		legacyOnly, err := NewMFluxAdapter(MFluxConfig{
			LookPath: func(file string) (string, error) {
				if file == "mflux-generate-qwen" {
					return "/opt/homebrew/bin/mflux-generate-qwen", nil
				}
				return "", errors.New("not found")
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter legacyOnly: %v", err)
		}
		if got, err := legacyOnly.ResolveBinaryForPreset(PresetQwenImage21ID, false); !errors.Is(err, ErrMFluxNotInstalled) {
			t.Fatalf("ResolveBinaryForPreset(qwen-image-2.1) with only legacy mflux-generate-qwen = (%q, %v), want ErrMFluxNotInstalled", got, err)
		}
		v025Only, err := NewMFluxAdapter(MFluxConfig{
			LookPath: func(file string) (string, error) {
				if file == "mflux-generate-qwen-2.1" {
					return "/opt/homebrew/bin/mflux-generate-qwen-2.1", nil
				}
				return "", errors.New("not found")
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter v025Only: %v", err)
		}
		got, err := v025Only.ResolveBinaryForPreset(PresetQwenImage21ID, false)
		if err != nil || got != "/opt/homebrew/bin/mflux-generate-qwen-2.1" {
			t.Fatalf("ResolveBinaryForPreset(qwen-image-2.1) = (%q, %v), want /opt/homebrew/bin/mflux-generate-qwen-2.1", got, err)
		}
	})

	t.Run("P1_2_local_weights_use_model_and_base_model_never_path", func(t *testing.T) {
		for _, preset := range BuiltinImagePresets() {
			localDir := "/tmp/managed/multimodal/mflux/" + preset.ID
			req := ImageGenerateRequest{
				Model:  preset.ID,
				Prompt: "ceramic vase",
				Width:  1024,
				Height: 1024,
				Steps:  preset.DefaultSteps,
			}
			plan := MFluxExecutionPlan{
				PresetID:             preset.ID,
				QuantTier:            MFluxQuantTierQ4,
				QuantBits:            4,
				PrequantizedFastPath: true,
			}
			args := buildMFluxCLIArgsWithPlan(preset, req, "/tmp/out.png", "", localDir, plan, nil)
			if slices.Contains(args, "--path") {
				t.Fatalf("preset %s must NEVER emit save-only --path flag, got %v", preset.ID, args)
			}
			if slices.Contains(args, "-q") {
				t.Fatalf("preset %s with local weights must not emit -q, got %v", preset.ID, args)
			}
			modelIdx := slices.Index(args, "--model")
			if modelIdx < 0 || modelIdx+1 >= len(args) || args[modelIdx+1] != localDir {
				t.Fatalf("preset %s expected --model %q, got %v", preset.ID, localDir, args)
			}
			baseIdx := slices.Index(args, "--base-model")
			if baseIdx < 0 || baseIdx+1 >= len(args) || args[baseIdx+1] != preset.UpstreamModel {
				t.Fatalf("preset %s expected --base-model %q, got %v", preset.ID, preset.UpstreamModel, args)
			}
		}
	})

	t.Run("P1_3_prequantized_plan_explicitly_selects_repo_or_reserves_conversion", func(t *testing.T) {
		for _, tc := range []struct {
			presetID string
			wantRepo string
		}{
			{PresetIris3BID, "mflux-community/iris-3b-turbo-mflux-q4"},
			{PresetQwenImage21ID, "mflux-community/qwen-image-2-1-mflux-q4"},
			{PresetFlux2Klein4BID, "mflux-community/flux2-klein-4b-mflux-q4"},
			{PresetZImageTurboID, "mflux-community/z-image-turbo-mflux-q4"},
		} {
			preset, ok := LookupImagePreset(tc.presetID)
			if !ok {
				t.Fatalf("missing preset %s", tc.presetID)
			}
			req := ImageGenerateRequest{
				Model:  preset.ID,
				Prompt: "alpine ridge",
				Width:  1024,
				Height: 1024,
				Steps:  preset.DefaultSteps,
			}
			plan, err := ResolveMFluxExecutionPlan(preset, req, MFluxPolicyContext{
				HostTotalMemoryBytes: 24 * giB,
				SafeBudgetBytes:      Default24GBSafeBudgetBytes,
				PinnedBaselineBytes:  DefaultPinnedReserveBytes,
				MFluxVersion:         "0.25.0",
				MFluxV025Supported:   true,
			})
			if err != nil {
				t.Fatalf("ResolveMFluxExecutionPlan(%s): %v", preset.ID, err)
			}
			if !plan.PrequantizedFastPath || plan.ResolvedRepoID != tc.wantRepo {
				t.Fatalf("%s plan = %+v, want prequantized fast path repo %q", preset.ID, plan, tc.wantRepo)
			}
			args := buildMFluxCLIArgsWithPlan(preset, req, "/tmp/out.png", "", "", plan, nil)
			modelIdx := slices.Index(args, "--model")
			if modelIdx < 0 || modelIdx+1 >= len(args) || args[modelIdx+1] != tc.wantRepo {
				t.Fatalf("%s v0.25.0 prequantized CLI must explicitly pass --model %q (never alias + -q), got %v", preset.ID, tc.wantRepo, args)
			}
			baseIdx := slices.Index(args, "--base-model")
			if baseIdx < 0 || baseIdx+1 >= len(args) || args[baseIdx+1] != preset.UpstreamModel {
				t.Fatalf("%s v0.25.0 prequantized CLI must pass --base-model %q, got %v", preset.ID, preset.UpstreamModel, args)
			}
			if slices.Contains(args, "-q") {
				t.Fatalf("%s explicit prequantized repo must not pass -q, got %v", preset.ID, args)
			}
		}

		// A preset without a prequantized repo template on mflux 0.25.0 must NOT
		// claim PrequantizedFastPath and must reserve conversion headroom.
		customPreset := ImagePreset{
			ID:                 "custom-no-prequant",
			UpstreamModel:      "custom-model",
			UpstreamRepoID:     "org/custom-model",
			EstimatedPeakBytes: 4 * giB,
			DefaultWidth:       1024,
			DefaultHeight:      1024,
			DefaultSteps:       4,
		}
		customReq := ImageGenerateRequest{Model: customPreset.ID, Prompt: "test", Width: 1024, Height: 1024, Steps: 4}
		customPlan, err := ResolveMFluxExecutionPlan(customPreset, customReq, MFluxPolicyContext{
			HostTotalMemoryBytes: 24 * giB,
			SafeBudgetBytes:      Default24GBSafeBudgetBytes,
			PinnedBaselineBytes:  DefaultPinnedReserveBytes,
			MFluxVersion:         "0.25.0",
			MFluxV025Supported:   true,
		})
		if err != nil {
			t.Fatalf("customPlan: %v", err)
		}
		if customPlan.PrequantizedFastPath || !customPlan.LegacyQuantSpikeApplies {
			t.Fatalf("expected unconfirmed prequant preset to reserve conversion spike and report PrequantizedFastPath=false, got %+v", customPlan)
		}
	})

	t.Run("P1_4_and_P1_5_repos_disk_sizes_and_licenses", func(t *testing.T) {
		qwen, ok := LookupImagePreset(PresetQwenImage21ID)
		if !ok {
			t.Fatal("missing qwen-image-2.1")
		}
		if qwen.PreQuantizedRepoPattern != "mflux-community/qwen-image-2-1-mflux-q{bits}" {
			t.Fatalf("qwen PreQuantizedRepoPattern = %q, want hyphenated mflux-community/qwen-image-2-1-mflux-q{bits}", qwen.PreQuantizedRepoPattern)
		}
		if qwen.UpstreamRepoID != "Qwen/Qwen-Image-2.1" {
			t.Fatalf("qwen UpstreamRepoID = %q", qwen.UpstreamRepoID)
		}
		if qwen.License != "qwen-research" || strings.EqualFold(qwen.License, "Apache-2.0") {
			t.Fatalf("qwen License = %q, want qwen-research (non-commercial research, NOT Apache-2.0)", qwen.License)
		}
		if qwen.EstimatedDiskBytes < 10_627_329_211 {
			t.Fatalf("qwen EstimatedDiskBytes = %d, must be >= published q4 safetensors size 10627329211", qwen.EstimatedDiskBytes)
		}

		iris, ok := LookupImagePreset(PresetIris3BID)
		if !ok {
			t.Fatal("missing iris-3b")
		}
		if iris.UpstreamRepoID != "speridlabs/iris-3b" {
			t.Fatalf("iris UpstreamRepoID = %q, want speridlabs/iris-3b", iris.UpstreamRepoID)
		}
		if iris.PreQuantizedRepoPattern != "mflux-community/iris-3b-turbo-mflux-q{bits}" {
			t.Fatalf("iris PreQuantizedRepoPattern = %q, want mflux-community/iris-3b-turbo-mflux-q{bits}", iris.PreQuantizedRepoPattern)
		}
		if iris.License != "Apache-2.0" {
			t.Fatalf("iris License = %q, want Apache-2.0", iris.License)
		}
		if iris.EstimatedDiskBytes < 5_041_534_419 {
			t.Fatalf("iris EstimatedDiskBytes = %d, must be >= published q4 safetensors size 5041534419", iris.EstimatedDiskBytes)
		}
	})

	t.Run("P2_6_unsuffixed_q4_local_weights_never_satisfy_q3_q8_bf16", func(t *testing.T) {
		modelBase := t.TempDir()
		fluxDir := filepath.Join(modelBase, "multimodal", "mflux", PresetFlux2Klein4BID)
		if err := os.MkdirAll(fluxDir, 0o700); err != nil {
			t.Fatalf("mkdir fluxDir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(fluxDir, "model.safetensors"), []byte("weights"), 0o600); err != nil {
			t.Fatalf("write weights: %v", err)
		}
		manifestRaw, _ := json.Marshal(map[string]any{
			"schema_version":   2,
			"model_id":         PresetFlux2Klein4BID,
			"repo_id":          "mflux-community/flux2-klein-4b-mflux-q4",
			"artifact_repo_id": "mflux-community/flux2-klein-4b-mflux-q4",
			"artifacts": []map[string]any{
				{
					"repo_id": "mflux-community/flux2-klein-4b-mflux-q4",
					"files":   []map[string]any{{"path": "model.safetensors", "size": 7}},
				},
			},
		})
		if err := os.WriteFile(filepath.Join(fluxDir, ".complete.json"), manifestRaw, 0o600); err != nil {
			t.Fatalf("write .complete.json: %v", err)
		}

		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		flux2, _ := LookupImagePreset(PresetFlux2Klein4BID)
		adapter32, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:           exe,
			ModelBaseDir:         modelBase,
			HostTotalMemoryBytes: 32 * giB,
			RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
				return MFluxRuntimeProbe{MFluxVersion: "0.25.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0"}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}

		// q4 matches the installed q4 manifest.
		_, localQ4, planQ4, err := adapter32.preflightGeneratePlan(t.Context(), flux2, ImageGenerateRequest{
			Model: PresetFlux2Klein4BID, Prompt: "test", Width: 1024, Height: 1024, Steps: 4, Quantization: MFluxQuantTierQ4,
		}, false)
		if err != nil || localQ4 != fluxDir || planQ4.QuantTier != MFluxQuantTierQ4 {
			t.Fatalf("q4 preflight = (local=%q, plan=%+v, err=%v), want fluxDir", localQ4, planQ4, err)
		}
		// q3, q8, bf16 must NOT bind the q4 local directory.
		for _, tier := range []string{MFluxQuantTierQ3, MFluxQuantTierQ8, MFluxQuantTierBF16} {
			_, localOther, planOther, err := adapter32.preflightGeneratePlan(t.Context(), flux2, ImageGenerateRequest{
				Model: PresetFlux2Klein4BID, Prompt: "test", Width: 1024, Height: 1024, Steps: 4, Quantization: tier,
			}, false)
			if err != nil {
				t.Fatalf("preflight(%s): %v", tier, err)
			}
			if localOther != "" {
				t.Fatalf("tier %s must NOT bind unsuffixed q4 directory %q (plan=%+v)", tier, localOther, planOther)
			}
		}

		// On 16 GiB (safe budget 10 GiB), installed q4 (10.5 GiB) must NOT disable
		// clamping for an auto request; it must clamp to q3 and leave local empty.
		arb16 := NewMemoryArbiter(ArbiterConfig{HostTotalMemoryBytes: 16 * giB})
		adapter16, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: modelBase,
			Arbiter:      arb16,
			RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
				return MFluxRuntimeProbe{MFluxVersion: "0.25.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0"}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter 16GB: %v", err)
		}
		_, local16, plan16, err := adapter16.preflightGeneratePlan(t.Context(), flux2, ImageGenerateRequest{
			Model: PresetFlux2Klein4BID, Prompt: "test", Width: 1024, Height: 1024, Steps: 4,
		}, false)
		if err != nil {
			t.Fatalf("16GB preflight: %v", err)
		}
		if local16 != "" || !plan16.QuantClamped || plan16.QuantTier != MFluxQuantTierQ3 {
			t.Fatalf("16GB auto with only q4 installed must clamp to q3 without binding q4 dir, got local=%q plan=%+v", local16, plan16)
		}
	})

	t.Run("P2_7_explicit_bf16_emits_q_none_on_v025_and_omits_q_on_legacy", func(t *testing.T) {
		flux2, _ := LookupImagePreset(PresetFlux2Klein4BID)
		req := ImageGenerateRequest{
			Model:        PresetFlux2Klein4BID,
			Prompt:       "studio lighting",
			Width:        1024,
			Height:       1024,
			Steps:        4,
			Quantization: MFluxQuantTierBF16,
		}
		planV025, err := ResolveMFluxExecutionPlan(flux2, req, MFluxPolicyContext{
			HostTotalMemoryBytes: 32 * giB,
			SafeBudgetBytes:      24 * giB,
			PinnedBaselineBytes:  DefaultPinnedReserveBytes,
			MFluxVersion:         "0.25.0",
			MFluxV025Supported:   true,
		})
		if err != nil {
			t.Fatalf("ResolveMFluxExecutionPlan bf16 v025: %v", err)
		}
		argsV025 := buildMFluxCLIArgsWithPlan(flux2, req, "/tmp/out.png", "", "", planV025, nil)
		qIdx := slices.Index(argsV025, "-q")
		if qIdx < 0 || qIdx+1 >= len(argsV025) || (argsV025[qIdx+1] != "none" && argsV025[qIdx+1] != "bf16") {
			t.Fatalf("mflux 0.25.0 explicit bf16 must pass -q none or -q bf16 (never omit -q into AUTO mode), got %v", argsV025)
		}

		planLegacy, err := ResolveMFluxExecutionPlan(flux2, req, MFluxPolicyContext{
			HostTotalMemoryBytes: 64 * giB,
			SafeBudgetBytes:      56 * giB,
			PinnedBaselineBytes:  DefaultPinnedReserveBytes,
			MFluxVersion:         "0.24.0",
			MFluxV025Supported:   false,
		})
		if err != nil {
			t.Fatalf("ResolveMFluxExecutionPlan bf16 legacy: %v", err)
		}
		argsLegacy := buildMFluxCLIArgsWithPlan(flux2, req, "/tmp/out.png", "", "", planLegacy, nil)
		if slices.Contains(argsLegacy, "-q") {
			t.Fatalf("legacy mflux 0.24.0 bf16 must omit -q, got %v", argsLegacy)
		}
	})

	t.Run("P2_8_and_P2_9_attached_mode_version_gate_and_wire_honesty", func(t *testing.T) {
		var postHits int
		var capturedGenBody map[string]any
		var capturedEditQuant string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			postHits++
			switch r.URL.Path {
			case "/v1/images/generations":
				_ = json.NewDecoder(r.Body).Decode(&capturedGenBody)
			case "/v1/images/edits":
				_ = r.ParseMultipartForm(4 << 20)
				capturedEditQuant = r.FormValue("quantization")
			default:
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			// Plain OpenAI response: does NOT confirm quantization / small_text_encoder / prequantized_fast_path.
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{{"b64_json": base64.StdEncoding.EncodeToString(tinyPNG)}},
			})
		}))
		defer srv.Close()

		// P2 #9: Attached 0.24.0 marks iris-3b unavailable and MUST reject Generate before HTTP POST.
		llm := &fakeLLMController{
			models: []LoadedModelInfo{{ID: "qwen3.5-9b", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"}},
		}
		arb := NewMemoryArbiter(ArbiterConfig{HostTotalMemoryBytes: 24 * giB, PinnedBytes: DefaultPinnedReserveBytes, LLM: llm})
		attached024, err := NewMFluxAdapter(MFluxConfig{
			BaseURL:    srv.URL,
			HTTPClient: srv.Client(),
			Arbiter:    arb,
			RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
				return MFluxRuntimeProbe{MFluxVersion: "0.24.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0"}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter attached 0.24: %v", err)
		}
		if attached024.Status().PresetAvailability[PresetIris3BID] {
			t.Fatal("attached 0.24.0 must mark iris-3b unavailable")
		}
		if _, err := attached024.Generate(t.Context(), ImageGenerateRequest{Model: PresetIris3BID, Prompt: "test"}); !errors.Is(err, ErrMFluxVersionUnsupported) {
			t.Fatalf("attached 0.24.0 Generate(iris-3b) err = %v, want ErrMFluxVersionUnsupported", err)
		}
		if postHits != 0 || len(llm.unloadedIDs()) != 0 {
			t.Fatalf("attached 0.24.0 rejected iris-3b must not POST or unload LLM: hits=%d unloaded=%v", postHits, llm.unloadedIDs())
		}

		// P2 #8: Attached 0.25.0 sends quantization + small_text_encoder on the wire,
		// and does NOT claim unconfirmed metadata when the peer returns plain OpenAI JSON.
		arb24 := NewMemoryArbiter(ArbiterConfig{HostTotalMemoryBytes: 24 * giB, PinnedBytes: DefaultPinnedReserveBytes})
		attached025, err := NewMFluxAdapter(MFluxConfig{
			BaseURL:    srv.URL,
			HTTPClient: srv.Client(),
			Arbiter:    arb24,
			RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
				return MFluxRuntimeProbe{MFluxVersion: "0.25.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0"}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter attached 0.25: %v", err)
		}
		resGen, err := attached025.Generate(t.Context(), ImageGenerateRequest{
			Model:        PresetQwenImage21ID,
			Prompt:       "stormy sea",
			Quantization: MFluxQuantTierQ3,
		})
		if err != nil {
			t.Fatalf("attached 0.25.0 Generate(qwen q3): %v", err)
		}
		if capturedGenBody["quantization"] != MFluxQuantTierQ3 || capturedGenBody["small_text_encoder"] != true {
			t.Fatalf("attached JSON POST must transmit quantization and small_text_encoder, got %+v", capturedGenBody)
		}
		if resGen.PrequantizedFastPath || resGen.ResolvedRepoID != "" || resGen.Quantization != "" || resGen.SmallTextEncoder {
			t.Fatalf("attached plain OpenAI response must not fabricate unconfirmed metadata, got %+v", resGen)
		}

		// Multipart edit must also transmit quantization on the wire.
		if _, err := attached025.Generate(t.Context(), ImageGenerateRequest{
			Model:               PresetFlux2Klein4BID,
			Prompt:              "make it blue",
			Quantization:        MFluxQuantTierQ3,
			ReferenceImageBytes: tinyPNG,
		}); err != nil {
			t.Fatalf("attached 0.25.0 edit: %v", err)
		}
		if capturedEditQuant != MFluxQuantTierQ3 {
			t.Fatalf("attached multipart edit must transmit quantization=%q, got %q", MFluxQuantTierQ3, capturedEditQuant)
		}
	})

	t.Run("P2_10_managed_qwen_small_encoder_dependency_checked_before_lease", func(t *testing.T) {
		modelBase := t.TempDir()
		qwenDir := filepath.Join(modelBase, "multimodal", "mflux", PresetQwenImage21ID)
		if err := os.MkdirAll(qwenDir, 0o700); err != nil {
			t.Fatalf("mkdir qwenDir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(qwenDir, "model.safetensors"), []byte("weights"), 0o600); err != nil {
			t.Fatalf("write weights: %v", err)
		}
		manifestRaw, _ := json.Marshal(map[string]any{
			"schema_version":   2,
			"model_id":         PresetQwenImage21ID,
			"repo_id":          "mflux-community/qwen-image-2-1-mflux-q4",
			"artifact_repo_id": "mflux-community/qwen-image-2-1-mflux-q4",
			"artifacts": []map[string]any{
				{
					"repo_id": "mflux-community/qwen-image-2-1-mflux-q4",
					"files":   []map[string]any{{"path": "model.safetensors", "size": 7}},
				},
			},
		})
		if err := os.WriteFile(filepath.Join(qwenDir, ".complete.json"), manifestRaw, 0o600); err != nil {
			t.Fatalf("write manifest: %v", err)
		}

		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		emptyHome := t.TempDir()
		hfCache := filepath.Join(emptyHome, "hf-cache")
		mfluxCache := filepath.Join(emptyHome, "mflux-cache")
		llm := &fakeLLMController{
			models: []LoadedModelInfo{{ID: "gpt-oss-20b", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"}},
		}
		arb := NewMemoryArbiter(ArbiterConfig{HostTotalMemoryBytes: 24 * giB, PinnedBytes: DefaultPinnedReserveBytes, LLM: llm})
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: modelBase,
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"HOME=" + emptyHome,
				"HF_HUB_CACHE=" + hfCache,
				"MFLUX_CACHE_DIR=" + mfluxCache,
			}),
			RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
				return MFluxRuntimeProbe{MFluxVersion: "0.25.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0"}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		// Missing AiArtLab/zen-image-edit snapshot + text_fusion.safetensors must
		// fail BEFORE acquiring memory lease (0 LLMs unloaded!).
		_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetQwenImage21ID,
			Prompt: "rainy neon street",
		})
		if genErr == nil {
			t.Fatal("expected preflight failure when managed Qwen lacks AiArtLab/zen-image-edit small encoder cache")
		}
		if !strings.Contains(genErr.Error(), "AiArtLab/zen-image-edit") || !strings.Contains(genErr.Error(), "text_fusion.safetensors") {
			t.Fatalf("expected actionable small-encoder dependency error, got: %v", genErr)
		}
		if len(llm.unloadedIDs()) != 0 {
			t.Fatalf("missing small-encoder dependency must stop BEFORE arbiter.Acquire, unloaded=%v", llm.unloadedIDs())
		}

		// Populate both the pinned AiArtLab/zen-image-edit snapshot AND
		// MFLUX_CACHE_DIR/zen-image-edit/<rev>/text_fusion.safetensors -> succeeds!
		snapDir := filepath.Join(hfCache, "models--AiArtLab--zen-image-edit", "snapshots", QwenSmallTextEncoderRevision)
		for _, rel := range []string{
			"text_encoder/config.json",
			"text_encoder/model.safetensors",
			"transformer/config.json",
			"transformer/diffusion_pytorch_model.safetensors.index.json",
			"processor/tokenizer_config.json",
		} {
			full := filepath.Join(snapDir, filepath.FromSlash(rel))
			if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
				t.Fatalf("mkdir snap %s: %v", rel, err)
			}
			if err := os.WriteFile(full, []byte("{}"), 0o600); err != nil {
				t.Fatalf("write snap %s: %v", rel, err)
			}
		}
		fusionPath := filepath.Join(mfluxCache, "zen-image-edit", QwenSmallTextEncoderRevision, QwenSmallTextEncoderFusionFile)
		if err := os.MkdirAll(filepath.Dir(fusionPath), 0o700); err != nil {
			t.Fatalf("mkdir fusionDir: %v", err)
		}
		if err := os.WriteFile(fusionPath, []byte("fusion"), 0o600); err != nil {
			t.Fatalf("write fusion: %v", err)
		}
		resReady, readyErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetQwenImage21ID,
			Prompt: "rainy neon street",
		})
		if readyErr != nil || !resReady.SmallTextEncoder || resReady.ResolvedRepoID != "mflux-community/qwen-image-2-1-mflux-q4" {
			t.Fatalf("expected managed Qwen with cached small encoder to succeed, got res=%+v err=%v", resReady, readyErr)
		}
	})

	t.Run("P3_11_12_13_capabilities_alignment_iris_steps_and_budget_headroom", func(t *testing.T) {
		// P3 #11a: 0.24.0 must not advertise frontier models in SupportedFrontierModels.
		floor024 := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
			MFluxVersion: "0.24.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0",
		}, false)
		caps024 := BuildMFluxRuntimeCapabilities(floor024, 24*giB)
		if len(caps024.SupportedFrontierModels) != 0 {
			t.Fatalf("0.24.0 capabilities must not list frontier models, got %v", caps024.SupportedFrontierModels)
		}

		// P3 #11b: 32 GiB with 0.25.0 must advertise SmallTextEncoderDefault=true
		// matching ResolveMFluxExecutionPlan for default 1024x1024 Qwen-Image-2.1.
		floor025 := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
			MFluxVersion: "0.25.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0",
		}, false)
		caps32 := BuildMFluxRuntimeCapabilities(floor025, 32*giB)
		rawCaps32, _ := json.Marshal(caps32)
		var caps32Map map[string]any
		_ = json.Unmarshal(rawCaps32, &caps32Map)
		if caps32Map["small_text_encoder_default"] != true {
			t.Fatalf("32 GiB capabilities small_text_encoder_default = %v, want true (matching Qwen 1024x1024 plan)", caps32Map["small_text_encoder_default"])
		}

		// P3 #11c: Per-preset probing distinguishes 0.25.0 flux2 from 0.24.0 iris.
		mixedAdapter, err := NewMFluxAdapter(MFluxConfig{
			LookPath: func(file string) (string, error) {
				switch file {
				case MFluxFlux2CLI, MFluxIrisCLI:
					return "/opt/mixed/bin/" + file, nil
				default:
					return "", errors.New("not found")
				}
			},
			RuntimeProbe: func(_ context.Context, binaryPath string) (MFluxRuntimeProbe, error) {
				if strings.HasSuffix(binaryPath, MFluxIrisCLI) {
					return MFluxRuntimeProbe{MFluxVersion: "0.24.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0"}, nil
				}
				return MFluxRuntimeProbe{MFluxVersion: "0.25.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0"}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter mixed: %v", err)
		}
		mixedSt := mixedAdapter.Status()
		if !mixedSt.PresetAvailability[PresetFlux2Klein4BID] || mixedSt.PresetAvailability[PresetIris3BID] {
			t.Fatalf("mixed binary probe availability = %+v, want flux2=true iris=false", mixedSt.PresetAvailability)
		}
		if len(mixedSt.SupportedFrontierModels) != 0 {
			t.Fatalf("mixed probe SupportedFrontierModels = %v, want empty", mixedSt.SupportedFrontierModels)
		}

		// P3 #12: Iris-3B Turbo normalizes requested steps != 4 to its fixed 4-step schedule,
		// both in normalizeImageRequest and end-to-end Generate CLI + result telemetry.
		normIris, _, err := normalizeImageRequest(ImageGenerateRequest{
			Model:  PresetIris3BID,
			Prompt: "ceramic bowl",
			Steps:  15,
		})
		if err != nil {
			t.Fatalf("normalizeImageRequest(iris, steps=15): %v", err)
		}
		if normIris.Steps != 4 {
			t.Fatalf("iris-3b normalized Steps = %d, want 4", normIris.Steps)
		}
		exe, exeErr := os.Executable()
		if exeErr != nil {
			t.Fatalf("os.Executable: %v", exeErr)
		}
		irisStepsArgsFile := filepath.Join(t.TempDir(), "iris_steps.json")
		irisStepsAdapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: exe,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"LINGER_TEST_ARGS_PROBE_FILE=" + irisStepsArgsFile,
			}),
			RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
				return MFluxRuntimeProbe{MFluxVersion: "0.25.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0"}, nil
			},
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter iris steps: %v", err)
		}
		defer func() { _ = irisStepsAdapter.Close(context.Background()) }()
		irisStepsRes, err := irisStepsAdapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetIris3BID,
			Prompt: "ceramic bowl",
			Steps:  15,
		})
		if err != nil || irisStepsRes.Steps != 4 {
			t.Fatalf("Generate(iris, steps=15) = (steps=%d, err=%v), want steps=4", irisStepsRes.Steps, err)
		}
		rawIrisStepsArgs, _ := os.ReadFile(irisStepsArgsFile)
		var irisStepsArgs []string
		_ = json.Unmarshal(rawIrisStepsArgs, &irisStepsArgs)
		sIdx := slices.Index(irisStepsArgs, "--steps")
		if sIdx < 0 || sIdx+1 >= len(irisStepsArgs) || irisStepsArgs[sIdx+1] != "4" {
			t.Fatalf("Generate(iris, steps=15) CLI args must emit --steps 4, got %v", irisStepsArgs)
		}

		// P3 #13: Zero-value MFluxRuntimeCapabilities must omit all optional fields,
		// and known-false fields on 0.24.0 must survive JSON serialization.
		zeroCapsRaw, _ := json.Marshal(MFluxRuntimeCapabilities{})
		if string(zeroCapsRaw) != "{}" {
			t.Fatalf("zero-value MFluxRuntimeCapabilities JSON = %s, want {}", string(zeroCapsRaw))
		}
		rawCaps024, _ := json.Marshal(caps024)
		var caps024Map map[string]any
		_ = json.Unmarshal(rawCaps024, &caps024Map)
		if v, exists := caps024Map["prequantized_supported"]; !exists || v != false {
			t.Fatalf("0.24.0 capabilities must preserve known-false prequantized_supported, got %s", string(rawCaps024))
		}

		// Budget headroom helper must return (0, true) when pinned >= budget (never full budget).
		avail, hasBudget := effectiveAvailableImageBudget(MFluxPolicyContext{
			SafeBudgetBytes:     2 * giB,
			PinnedBaselineBytes: 2 * giB,
		})
		if !hasBudget || avail != 0 {
			t.Fatalf("effectiveAvailableImageBudget(pinned==budget) = (%d, %v), want (0, true)", avail, hasBudget)
		}
	})
}

func TestMFluxV025R2AirgapLocalTierFallbackDisclosesEffectiveTier(t *testing.T) {
	_, _ = airgap.SetEnabled(true, "test-mflux-v025-r2", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test-mflux-v025-r2", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	modelBase := t.TempDir()
	fluxDir := filepath.Join(modelBase, "multimodal", "mflux", PresetFlux2Klein4BID)
	if err := os.MkdirAll(fluxDir, 0o700); err != nil {
		t.Fatalf("mkdir fluxDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(fluxDir, "model.safetensors"), []byte("weights"), 0o600); err != nil {
		t.Fatalf("write weights: %v", err)
	}
	manifestRaw, _ := json.Marshal(map[string]any{
		"schema_version":   2,
		"model_id":         PresetFlux2Klein4BID,
		"repo_id":          "mflux-community/flux2-klein-4b-mflux-q4",
		"artifact_repo_id": "mflux-community/flux2-klein-4b-mflux-q4",
		"artifacts": []map[string]any{
			{
				"repo_id": "mflux-community/flux2-klein-4b-mflux-q4",
				"files":   []map[string]any{{"path": "model.safetensors", "size": 7}},
			},
		},
	})
	if err := os.WriteFile(filepath.Join(fluxDir, ".complete.json"), manifestRaw, 0o600); err != nil {
		t.Fatalf("write .complete.json: %v", err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	flux2, _ := LookupImagePreset(PresetFlux2Klein4BID)
	probe025 := func(context.Context, string) (MFluxRuntimeProbe, error) {
		return MFluxRuntimeProbe{MFluxVersion: "0.25.0", PythonVersion: "3.12.8", PillowVersion: "13.0.0"}, nil
	}

	// 1. 32 GiB airgap auto (wants q8, only q4 installed): falls back cleanly to q4,
	//    recomputes peak to q4 (10.5 GiB), and discloses effective tier + warning.
	adapter32, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:           exe,
		ModelBaseDir:         modelBase,
		HostTotalMemoryBytes: 32 * giB,
		RuntimeProbe:         probe025,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter 32GB: %v", err)
	}
	_, localPath, plan, err := adapter32.preflightGeneratePlan(t.Context(), flux2, ImageGenerateRequest{
		Model: PresetFlux2Klein4BID, Prompt: "offline test", Width: 1024, Height: 1024, Steps: 4,
	}, false)
	if err != nil {
		t.Fatalf("32GB airgap auto fallback failed: %v", err)
	}
	if localPath != fluxDir || plan.QuantTier != MFluxQuantTierQ4 || !plan.QuantClamped || plan.QuantWarning == "" || plan.EstimatedPeakBytes != (10*mfluxGiB)+(512*mfluxMiB) {
		t.Fatalf("unexpected 32GB airgap fallback plan: local=%q plan=%+v", localPath, plan)
	}

	// 2. 16 GiB airgap auto (safe budget 10 GiB, only q4=10.5 GiB installed):
	//    refuses to bind an oversized q4 directory and fails closed with AIRGAP_BLOCKED.
	arb16 := NewMemoryArbiter(ArbiterConfig{HostTotalMemoryBytes: 16 * giB})
	adapter16, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:   exe,
		ModelBaseDir: modelBase,
		Arbiter:      arb16,
		RuntimeProbe: probe025,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter 16GB: %v", err)
	}
	if _, _, _, err := adapter16.preflightGeneratePlan(t.Context(), flux2, ImageGenerateRequest{
		Model: PresetFlux2Klein4BID, Prompt: "offline 16gb", Width: 1024, Height: 1024, Steps: 4,
	}, false); err == nil || !strings.Contains(err.Error(), airgap.ErrorCodeBlocked) {
		t.Fatalf("expected AIRGAP_BLOCKED on 16GB when only oversized q4 is installed, got %v", err)
	}

	// 3. Explicit q3 request in airgap when only q4 is installed: must fail closed.
	if _, _, _, err := adapter32.preflightGeneratePlan(t.Context(), flux2, ImageGenerateRequest{
		Model: PresetFlux2Klein4BID, Prompt: "offline explicit q3", Width: 1024, Height: 1024, Steps: 4, Quantization: MFluxQuantTierQ3,
	}, false); err == nil || !strings.Contains(err.Error(), airgap.ErrorCodeBlocked) {
		t.Fatalf("expected AIRGAP_BLOCKED for explicit q3 when only q4 is installed, got %v", err)
	}
}
