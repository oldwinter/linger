package multimodal

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	// PresetQwenImage21ID is the Qwen-Image-2.1 local MLX preset supporting
	// --small-text-encoder (2.1 GB vs 17.5 GB) on mflux >= 0.25.0.
	PresetQwenImage21ID = "qwen-image-2.1"
	// PresetIris3BID is the Iris-3B 4-step pixel-space diffusion preset (no VAE).
	PresetIris3BID = "iris-3b"

	MFluxQwenImage21CLI     = "mflux-generate-qwen-2.1"
	MFluxQwenImage21EditCLI = "mflux-generate-qwen-2.1-edit"
	MFluxIris3BCLI          = "mflux-generate-iris"

	// MFluxSmallTextEncoderRepoID is the real HF repo fetched by mflux 0.25.0
	// zen_image_edit_weights.py:39 when --small-text-encoder is active.
	MFluxSmallTextEncoderRepoID = "AiArtLab/zen-image-edit"
	// MFluxCachePreflightSource identifies huggingface_hub local_files_only=True.
	MFluxCachePreflightSource = "huggingface_hub_local_files_only"

	CodeImageOfflineCacheMiss   = "image_offline_cache_miss"
	CodeImageVersionUnsupported = "image_engine_version_unsupported"

	// MFlux24GBMemoryTierBytes is the 24 GiB unified memory ceiling at or below
	// which LingerX defaults to -q 4 and enables --small-text-encoder.
	MFlux24GBMemoryTierBytes       uint64 = 24 << 30
	MFluxSmallTextEncoderSavingsGB        = 15.4
	mfluxQ8PeakUpliftBytes         uint64 = 3 << 30
	mfluxIrisQ8PeakUpliftBytes     uint64 = 2 << 30
)

var (
	// ErrMFluxOfflineCacheMiss reports that no compatible local weights are
	// cached in huggingface_hub (local_files_only=True) or managed storage.
	ErrMFluxOfflineCacheMiss = errors.New("mflux model weights are not cached locally for offline execution")
	// ErrMFluxVersionUnsupported reports that the detected local mflux version
	// is older than the requested preset's minimum required mflux version.
	ErrMFluxVersionUnsupported = errors.New("mflux runtime version does not support requested model")

	mfluxValidQuantBits = []int{3, 4, 5, 6, 8}

	// Verified from mflux 0.25.0 model_config.py / prequantized_resolution.py:
	// only models with a non-None mflux_repo_stem publish mflux-community/<stem>-mflux-q<N>
	// repos. qwen-image-2.1 and iris-3b have mflux_repo_stem=None and quantize
	// in-memory from their upstream repo when -q N is passed.
	mfluxV025RepoStems = map[string]string{
		"dev":                  "flux-1-dev",
		"schnell":              "flux-1-schnell",
		"dev-kontext":          "flux-1-dev-kontext",
		"flux2-klein-4b":       "flux2-klein-4b",
		"flux2-klein-9b":       "flux2-klein-9b",
		"qwen-image":           "qwen-image-2512",
		"qwen-image-edit":      "qwen-image-edit-2509",
		"qwen-image-edit-2511": "qwen-image-edit-2511",
		"z-image":              "z-image-base",
		"z-image-turbo":        "z-image-turbo",
	}

	mfluxSmallTextEncoderSnapshotPatterns = []string{
		"processor/*",
		"text_encoder/config.json",
		"text_encoder/model.safetensors",
		"transformer/config.json",
		"transformer/diffusion_pytorch_model.safetensors.index.json",
	}
)

// MFluxSmallTextEncoderSnapshotPatterns returns a copy of the exact
// SNAPSHOT_PATTERNS used by mflux 0.25.0 zen_image_edit_weights.py.
func MFluxSmallTextEncoderSnapshotPatterns() []string {
	return slices.Clone(mfluxSmallTextEncoderSnapshotPatterns)
}

// MFluxOfflineCacheMissError carries structured preflight failure metadata and
// unwraps both ErrMFluxOfflineCacheMiss and ErrMFluxSidecarFailed.
type MFluxOfflineCacheMissError struct {
	Code                    string
	PresetID                string
	QuantBits               int
	RepoID                  string
	SmallTextEncoderMissing bool
	AirgapBlocked           bool
	Reason                  string
}

// Error returns a sanitized diagnostic describing the offline cache miss.
func (e *MFluxOfflineCacheMissError) Error() string {
	if e == nil {
		return ErrMFluxOfflineCacheMiss.Error()
	}
	prefix := ErrMFluxOfflineCacheMiss.Error()
	if e.AirgapBlocked {
		prefix = fmt.Sprintf("%s: %s", ErrMFluxSidecarFailed.Error(), airgap.ErrorCodeBlocked)
	}
	if e.SmallTextEncoderMissing {
		return fmt.Sprintf("%s: small text encoder (%s) for %s is not cached locally", prefix, MFluxSmallTextEncoderRepoID, e.PresetID)
	}
	if e.RepoID != "" {
		return fmt.Sprintf("%s: local weights for %s (%s, -q %d) are not cached locally", prefix, e.PresetID, e.RepoID, e.QuantBits)
	}
	return fmt.Sprintf("%s: local weights for %s are not installed locally", prefix, e.PresetID)
}

// Unwrap exposes ErrMFluxOfflineCacheMiss and ErrMFluxSidecarFailed.
func (e *MFluxOfflineCacheMissError) Unwrap() []error {
	return []error{ErrMFluxOfflineCacheMiss, ErrMFluxSidecarFailed}
}

// MFluxVersionUnsupportedError reports that the local mflux version is below a
// preset's minimum capability version (or could not be verified).
type MFluxVersionUnsupportedError struct {
	Code            string
	PresetID        string
	DetectedVersion string
	MinimumVersion  string
}

// Error returns a sanitized upgrade diagnostic without exposing local paths.
func (e *MFluxVersionUnsupportedError) Error() string {
	if e == nil {
		return ErrMFluxVersionUnsupported.Error()
	}
	if e.DetectedVersion != "" {
		return fmt.Sprintf("model %s requires mflux >= %s (detected %s); upgrade with %s and %s",
			e.PresetID, e.MinimumVersion, e.DetectedVersion, MFluxRecommendedPackageSpec, MFluxRecommendedPillowSpec)
	}
	return fmt.Sprintf("model %s requires verified mflux >= %s; upgrade with %s and %s",
		e.PresetID, e.MinimumVersion, MFluxRecommendedPackageSpec, MFluxRecommendedPillowSpec)
}

// Unwrap exposes ErrMFluxVersionUnsupported.
func (e *MFluxVersionUnsupportedError) Unwrap() error {
	return ErrMFluxVersionUnsupported
}

// MFluxExecutionPlan captures resolved quantization, small-text-encoder gating,
// repo selection, and unified memory peak estimate for one generation request.
type MFluxExecutionPlan struct {
	RecommendedQuantBits   int
	SelectedQuantBits      int
	PrequantRepo           string
	SelectedRepo           string
	UseQuantFlag           bool
	SmallTextEncoderActive bool
	SmallTextEncoderRepo   string
	EffectivePeakBytes     uint64
}

func builtinImagePresetsV025() []ImagePreset {
	return []ImagePreset{
		{
			ID:                     PresetFlux2Klein4BID,
			Name:                   "FLUX.2 Klein 4B (4-bit MLX)",
			UpstreamModel:          "flux2-klein-4b",
			License:                "Apache-2.0",
			Quantization:           "4-bit",
			EstimatedDiskBytes:     4617089843,
			EstimatedPeakBytes:     (10 << 30) + (512 << 20),
			EstimatedEditPeakBytes: 11 << 30,
			DefaultWidth:           1024,
			DefaultHeight:          1024,
			DefaultSteps:           4,
			SupportsEdit:           true,
			Default:                true,
			Description:            "Fast 4-bit MLX default for 24 GB Apple Silicon (~15-16s for 1024x1024). Supports text-to-image and instruction-based image editing.",
			PrequantQuantBits:      4,
			RecommendedQuantBits:   4,
			SupportedQuantBits:     []int{4, 8},
			PrequantRepo:           "mflux-community/flux2-klein-4b-mflux-q4",
			UpstreamRepo:           "black-forest-labs/FLUX.2-klein-4B",
		},
		{
			ID:                   PresetZImageTurboID,
			Name:                 "Z-Image-Turbo (4-bit MLX)",
			UpstreamModel:        "z-image-turbo",
			License:              "Apache-2.0",
			Quantization:         "4-bit",
			EstimatedDiskBytes:   5905580032,
			EstimatedPeakBytes:   (5 << 30) + (512 << 20),
			DefaultWidth:         1024,
			DefaultHeight:        1024,
			DefaultSteps:         9,
			SupportsEdit:         false,
			Default:              false,
			Description:          "Low-memory 4-bit MLX preset (5.5 GiB peak, coexists with a 9B LLM on 24 GB Macs) with strong Chinese and English text rendering.",
			PrequantQuantBits:    4,
			RecommendedQuantBits: 4,
			SupportedQuantBits:   []int{4, 8},
			PrequantRepo:         "mflux-community/z-image-turbo-mflux-q4",
			UpstreamRepo:         "Tongyi-MAI/Z-Image-Turbo",
		},
		{
			ID:                        PresetQwenImage21ID,
			Name:                      "Qwen-Image-2.1 (MLX)",
			UpstreamModel:             "qwen-image-2.1",
			License:                   "Apache-2.0",
			Quantization:              "4-bit (runtime -q 4)",
			EstimatedDiskBytes:        16106127360,
			EstimatedPeakBytes:        13 << 30,
			EstimatedEditPeakBytes:    (13 << 30) + (512 << 20),
			FullTextEncoderPeakBytes:  24 << 30,
			DefaultWidth:              1024,
			DefaultHeight:             1024,
			DefaultSteps:              20,
			SupportsEdit:              true,
			Default:                   false,
			Description:               "High-fidelity MLX image generation and editing with --small-text-encoder (AiArtLab/zen-image-edit, 2.1 GB vs 17.5 GB) for 24 GB Apple Silicon.",
			PrequantQuantBits:         4,
			RecommendedQuantBits:      4,
			SupportedQuantBits:        []int{4, 8},
			PrequantRepo:              "",
			UpstreamRepo:              "Qwen/Qwen-Image-2.1",
			SupportsSmallTextEncoder:  true,
			SmallTextEncoderActive:    true,
			SmallTextEncoderSavingsGB: MFluxSmallTextEncoderSavingsGB,
			SmallTextEncoderRepo:      MFluxSmallTextEncoderRepoID,
			MinMFluxVersion:           MinMFluxV025Version,
		},
		{
			ID:                   PresetIris3BID,
			Name:                 "Iris-3B (4-Step No-VAE MLX)",
			UpstreamModel:        "iris-3b",
			License:              "Apache-2.0",
			Quantization:         "4-bit (runtime -q 4)",
			EstimatedDiskBytes:   6442450944,
			EstimatedPeakBytes:   5 << 30,
			DefaultWidth:         1024,
			DefaultHeight:        1024,
			DefaultSteps:         4,
			SupportsEdit:         false,
			Default:              false,
			Description:          "Ultra-fast 4-step pixel-space 3B diffusion transformer with no separate VAE overhead (5.0 GiB peak with runtime -q 4 on 16-24 GB Macs).",
			PrequantQuantBits:    4,
			RecommendedQuantBits: 4,
			SupportedQuantBits:   []int{4, 8},
			PrequantRepo:         "",
			UpstreamRepo:         "speridlabs/iris-3b",
			NoVAE:                true,
			MinMFluxVersion:      MinMFluxV025Version,
		},
	}
}

// PrequantRepoForModelName resolves the canonical mflux-community pre-quantized
// repository for any model that defines a real mflux_repo_stem in mflux 0.25.0.
// Returns "" for models without a pre-quantized repo (e.g., qwen-image-2.1, iris-3b).
func PrequantRepoForModelName(modelName string, quantBits int) string {
	if !slices.Contains(mfluxValidQuantBits, quantBits) {
		return ""
	}
	stem, ok := mfluxV025RepoStems[strings.ToLower(strings.TrimSpace(modelName))]
	if !ok || stem == "" {
		return ""
	}
	return fmt.Sprintf("mflux-community/%s-mflux-q%d", stem, quantBits)
}

// PrequantRepoForPreset resolves the canonical mflux-community pre-quantized
// repository for preset at the requested quantization bit width, or "" when
// mflux 0.25.0 quantizes the upstream repository in-memory on load.
func PrequantRepoForPreset(preset ImagePreset, quantBits int) string {
	if repo := PrequantRepoForModelName(preset.ID, quantBits); repo != "" {
		return repo
	}
	if repo := PrequantRepoForModelName(preset.UpstreamModel, quantBits); repo != "" {
		return repo
	}
	return ""
}

// ValidateMFluxQuantBits rejects unsupported or out-of-range -q values.
func ValidateMFluxQuantBits(bits int, supported []int) error {
	if bits == 0 {
		return nil
	}
	allowed := supported
	if len(allowed) == 0 {
		allowed = []int{4, 8}
	}
	if !slices.Contains(mfluxValidQuantBits, bits) || !slices.Contains(allowed, bits) {
		return fmt.Errorf("%w: unsupported quantization bits %d (supported: %v)", ErrInvalidImageRequest, bits, allowed)
	}
	return nil
}

// SelectMFluxQuantBits selects the recommended and effective quantization bits
// for hostMemoryBytes (defaulting to 4-bit on <= 24 GiB Apple Silicon Macs and
// 8-bit on > 24 GiB hosts unless explicitly overridden).
func SelectMFluxQuantBits(hostMemoryBytes uint64, requestedBits int, supported []int) (recommended int, selected int, err error) {
	allowed := supported
	if len(allowed) == 0 {
		allowed = []int{4, 8}
	}
	if err := ValidateMFluxQuantBits(requestedBits, allowed); err != nil {
		return 0, 0, err
	}
	if hostMemoryBytes == 0 || hostMemoryBytes <= MFlux24GBMemoryTierBytes {
		if slices.Contains(allowed, 4) {
			recommended = 4
		} else {
			recommended = allowed[0]
		}
	} else {
		if slices.Contains(allowed, 8) {
			recommended = 8
		} else {
			recommended = allowed[len(allowed)-1]
		}
	}
	if requestedBits > 0 {
		return recommended, requestedBits, nil
	}
	return recommended, recommended, nil
}

// ShouldEnableSmallTextEncoder gates --small-text-encoder by preset capability,
// detected mflux >= 0.25.0 capability, host unified memory tier, and override.
func ShouldEnableSmallTextEncoder(preset ImagePreset, hostMemoryBytes uint64, v025Capable bool, requested *bool) bool {
	if !preset.SupportsSmallTextEncoder || !v025Capable {
		return false
	}
	if requested != nil {
		return *requested
	}
	return hostMemoryBytes == 0 || hostMemoryBytes <= MFlux24GBMemoryTierBytes
}

func computePlanPeakBytes(preset ImagePreset, quantBits int, steActive bool) uint64 {
	base := preset.EstimatedPeakBytes
	if preset.SupportsSmallTextEncoder && !steActive && preset.FullTextEncoderPeakBytes > base {
		base = preset.FullTextEncoderPeakBytes
	}
	if quantBits >= 8 {
		uplift := mfluxQ8PeakUpliftBytes
		if preset.NoVAE {
			uplift = mfluxIrisQ8PeakUpliftBytes
		}
		base = saturatingAddPeakBytes(base, uplift)
	}
	return base
}

// ResolveMFluxExecutionPlan computes the validated quantization tier, repo,
// --small-text-encoder flag state, and baseline unified-memory peak bytes.
func ResolveMFluxExecutionPlan(
	preset ImagePreset,
	req ImageGenerateRequest,
	hostMemoryBytes uint64,
	v025Capable bool,
) (MFluxExecutionPlan, error) {
	recommended, selected, err := SelectMFluxQuantBits(hostMemoryBytes, req.QuantBits, preset.SupportedQuantBits)
	if err != nil {
		return MFluxExecutionPlan{}, err
	}
	steActive := ShouldEnableSmallTextEncoder(preset, hostMemoryBytes, v025Capable, req.SmallTextEncoder)
	prequantRepo := PrequantRepoForPreset(preset, selected)
	selectedRepo := prequantRepo
	if selectedRepo == "" {
		selectedRepo = preset.UpstreamRepo
	}
	steRepo := ""
	if steActive {
		steRepo = preset.SmallTextEncoderRepo
		if steRepo == "" {
			steRepo = MFluxSmallTextEncoderRepoID
		}
	}
	return MFluxExecutionPlan{
		RecommendedQuantBits:   recommended,
		SelectedQuantBits:      selected,
		PrequantRepo:           prequantRepo,
		SelectedRepo:           selectedRepo,
		UseQuantFlag:           true,
		SmallTextEncoderActive: steActive,
		SmallTextEncoderRepo:   steRepo,
		EffectivePeakBytes:     computePlanPeakBytes(preset, selected, steActive),
	}, nil
}

func upstreamMFluxBinaryForPreset(presetID string, isEdit bool) string {
	switch presetID {
	case PresetZImageTurboID:
		return MFluxZImageTurboCLI
	case PresetQwenImage21ID:
		if isEdit {
			return MFluxQwenImage21EditCLI
		}
		return MFluxQwenImage21CLI
	case PresetIris3BID:
		return MFluxIris3BCLI
	case PresetFlux2Klein4BID:
		if isEdit {
			return MFluxFlux2EditCLI
		}
		return MFluxFlux2CLI
	default:
		return MFluxFlux2CLI
	}
}

// buildMFluxCLIArgsWithPath builds CLI args without a verified mflux >= 0.25.0
// runtime probe, so --small-text-encoder is gated off by default. Callers with
// a probed runtime should use ResolveMFluxExecutionPlan + buildMFluxCLIArgsWithPlan.
func buildMFluxCLIArgsWithPath(
	preset ImagePreset,
	req ImageGenerateRequest,
	outputPath string,
	refImagePath string,
	localModelPath string,
	extra []string,
) []string {
	plan := MFluxExecutionPlan{
		SelectedQuantBits:      4,
		UseQuantFlag:           true,
		SmallTextEncoderActive: ShouldEnableSmallTextEncoder(preset, 0, false, req.SmallTextEncoder),
	}
	if req.QuantBits > 0 {
		plan.SelectedQuantBits = req.QuantBits
	}
	return buildMFluxCLIArgsWithPlan(preset, req, outputPath, refImagePath, localModelPath, plan, extra)
}

// buildMFluxCLIArgsWithPlan builds mflux 0.25.0 generate CLI arguments.
// Per mflux 0.25.0 parsers.py:175-190, mflux-generate-* accepts
// --model <local_path> (with --base-model <builtin_alias> when needed) and
// NEVER accepts --path (which is mflux-save only). Prompts use `--prompt=<val>`
// so leading-hyphen prompts are never parsed as options.
func buildMFluxCLIArgsWithPlan(
	preset ImagePreset,
	req ImageGenerateRequest,
	outputPath string,
	refImagePath string,
	localModelPath string,
	plan MFluxExecutionPlan,
	extra []string,
) []string {
	args := make([]string, 0, 28+len(extra))
	cleanLocalPath := strings.TrimSpace(localModelPath)
	hasLocalPath := cleanLocalPath != ""
	if hasLocalPath {
		args = append(args, "--model", cleanLocalPath)
		if preset.ID != PresetZImageTurboID && preset.ID != PresetIris3BID && preset.UpstreamModel != "" {
			args = append(args, "--base-model", preset.UpstreamModel)
		}
	} else if preset.ID != PresetZImageTurboID && preset.ID != PresetIris3BID {
		args = append(args, "--model", preset.UpstreamModel)
	}
	if preset.SupportsEdit && refImagePath != "" {
		args = append(args, "--image-paths", refImagePath)
	}
	if plan.SmallTextEncoderActive {
		args = append(args, "--small-text-encoder")
	}
	args = append(args,
		"--prompt="+req.Prompt,
		"--width", strconv.Itoa(req.Width),
		"--height", strconv.Itoa(req.Height),
		"--steps", strconv.Itoa(req.Steps),
	)
	localIsPrequant := hasLocalPath && PrequantRepoForPreset(preset, 4) != ""
	if !localIsPrequant && plan.UseQuantFlag {
		qBits := plan.SelectedQuantBits
		if qBits <= 0 {
			qBits = 4
		}
		args = append(args, "-q", strconv.Itoa(qBits))
	}
	args = append(args, "--output", outputPath)
	if req.Seed != nil {
		args = append(args, "--seed", strconv.FormatInt(*req.Seed, 10))
	}
	if preset.ID == PresetQwenImage21ID {
		if req.Guidance != nil {
			args = append(args, "--guidance", strconv.FormatFloat(*req.Guidance, 'f', -1, 64))
		}
	} else if preset.ID == PresetFlux2Klein4BID && req.Guidance != nil && *req.Guidance == 1.0 {
		// Distilled FLUX.2 checkpoints reject any --guidance != 1.0.
		args = append(args, "--guidance", "1.0")
	}
	for _, arg := range extra {
		if trimmed := strings.TrimSpace(arg); trimmed != "" {
			args = append(args, trimmed)
		}
	}
	return args
}
