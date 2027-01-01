package multimodal

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math/bits"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

const (
	// PresetQwenImage21ID is the Qwen-Image-2.1 (qwen-research non-commercial
	// license) local MLX preset supporting mflux v0.25.0 --small-text-encoder
	// (2.1 GB vs 17.5 GB) so it fits cleanly inside constrained Apple Silicon.
	PresetQwenImage21ID = "qwen-image-2.1"
	// PresetIris3BID is the Apache-2.0 compact 4-step no-VAE text-to-image MLX
	// preset introduced in mflux v0.25.0 (#899) for fast 16-24 GiB generation.
	PresetIris3BID = "iris-3b"

	// MFluxQwenImageCLI is the upstream filipstrand/mflux v0.25.0 CLI entrypoint
	// for Qwen-Image-2.1 text-to-image generation.
	MFluxQwenImageCLI = "mflux-generate-qwen-2.1"
	// MFluxIrisCLI is the upstream filipstrand/mflux v0.25.0 CLI entrypoint
	// for Iris-3B 4-step no-VAE text-to-image generation.
	MFluxIrisCLI = "mflux-generate-iris"

	// QwenSmallTextEncoderRepoID is the companion Hugging Face repo required by
	// mflux v0.25.0 Qwen21SmallTextEncoder (--small-text-encoder).
	QwenSmallTextEncoderRepoID = "AiArtLab/zen-image-edit"
	// QwenSmallTextEncoderRevision is the exact Hugging Face commit pinned by
	// mflux v0.25.0 ModelRevisions for AiArtLab/zen-image-edit.
	QwenSmallTextEncoderRevision = "3d5717559ff5bd8b431e66032b285a3fa4a1b20c"
	// QwenSmallTextEncoderFusionFile is the extracted text_fusion adapter file
	// cached by mflux under $MFLUX_CACHE_DIR/zen-image-edit/<revision>/.
	QwenSmallTextEncoderFusionFile = "text_fusion.safetensors"

	// MFluxQuantTierAuto delegates quantization selection to host UMA tiering.
	MFluxQuantTierAuto = "auto"
	// MFluxQuantTierQ3 selects 3-bit quantization for < 16 GiB unified memory.
	MFluxQuantTierQ3 = "q3"
	// MFluxQuantTierQ4 selects 4-bit quantization for 16-24 GiB Apple Silicon.
	MFluxQuantTierQ4 = "q4"
	// MFluxQuantTierQ8 selects 8-bit quantization for 32-48 GiB Apple Silicon.
	MFluxQuantTierQ8 = "q8"
	// MFluxQuantTierBF16 selects unquantized bf16 weights for >= 64 GiB hosts.
	MFluxQuantTierBF16 = "bf16"

	// MFluxQuantBitsBF16 denotes unquantized bf16 (-q none on mflux >= 0.25.0;
	// omit -q on legacy mflux < 0.25.0).
	MFluxQuantBitsBF16 = 0
	// MFluxQuantBitsQ3 denotes 3-bit quantization (-q 3).
	MFluxQuantBitsQ3 = 3
	// MFluxQuantBitsQ4 denotes 4-bit quantization (-q 4).
	MFluxQuantBitsQ4 = 4
	// MFluxQuantBitsQ8 denotes 8-bit quantization (-q 8).
	MFluxQuantBitsQ8 = 8

	mfluxGiB uint64 = 1 << 30
	mfluxMiB uint64 = 1 << 20

	// mfluxTier16GiBBytes is the lower bound of the 16-24 GiB q4 memory tier.
	mfluxTier16GiBBytes uint64 = 16 * mfluxGiB
	// mfluxTier32GiBBytes is the lower bound of the 32-48 GiB q8 memory tier.
	mfluxTier32GiBBytes uint64 = 32 * mfluxGiB
	// mfluxTier64GiBBytes is the lower bound of the >= 64 GiB bf16 memory tier.
	mfluxTier64GiBBytes uint64 = 64 * mfluxGiB

	// qwenImageFullTextEncoderDeltaBytes captures the additional memory footprint
	// of the full 17.5 GB Qwen-Image text encoder over the 2.1 GB Qwen3.5-0.8B
	// --small-text-encoder option (17.5 GB - 2.1 GB = 15.4 GB).
	qwenImageFullTextEncoderDeltaBytes uint64 = 15_400_000_000

	// extraImageNoVAEBytesPerMegapixel accounts for DiT sequence working-set
	// growth above baseline resolution on no-VAE architectures such as Iris-3B.
	extraImageNoVAEBytesPerMegapixel uint64 = 512 * mfluxMiB
)

type presetMemoryProfile struct {
	q3PeakBytes          uint64
	q4PeakBytes          uint64
	q8PeakBytes          uint64
	bf16PeakBytes        uint64
	legacyQuantSpike     uint64
	prequantRepoTemplate string
}

var presetMemoryProfiles = map[string]presetMemoryProfile{
	PresetFlux2Klein4BID: {
		q3PeakBytes:          (8 * mfluxGiB) + (512 * mfluxMiB),  // 8.5 GiB
		q4PeakBytes:          (10 * mfluxGiB) + (512 * mfluxMiB), // 10.5 GiB
		q8PeakBytes:          (14 * mfluxGiB) + (512 * mfluxMiB), // 14.5 GiB
		bf16PeakBytes:        (20 * mfluxGiB) + (512 * mfluxMiB), // 20.5 GiB
		legacyQuantSpike:     4 * mfluxGiB,
		prequantRepoTemplate: "mflux-community/flux2-klein-4b-mflux-q{bits}",
	},
	PresetZImageTurboID: {
		q3PeakBytes:          (4 * mfluxGiB) + (512 * mfluxMiB), // 4.5 GiB
		q4PeakBytes:          (5 * mfluxGiB) + (512 * mfluxMiB), // 5.5 GiB
		q8PeakBytes:          (8 * mfluxGiB) + (512 * mfluxMiB), // 8.5 GiB
		bf16PeakBytes:        14 * mfluxGiB,                     // 14.0 GiB
		legacyQuantSpike:     3 * mfluxGiB,
		prequantRepoTemplate: "mflux-community/z-image-turbo-mflux-q{bits}",
	},
	PresetQwenImage21ID: {
		// Baseline peak values assume --small-text-encoder (2.1 GB Qwen3.5-0.8B).
		// Disabling --small-text-encoder adds qwenImageFullTextEncoderDeltaBytes.
		q3PeakBytes:          (9 * mfluxGiB) + (512 * mfluxMiB),  // 9.5 GiB
		q4PeakBytes:          (11 * mfluxGiB) + (512 * mfluxMiB), // 11.5 GiB
		q8PeakBytes:          (15 * mfluxGiB) + (512 * mfluxMiB), // 15.5 GiB
		bf16PeakBytes:        22 * mfluxGiB,                      // 22.0 GiB
		legacyQuantSpike:     4 * mfluxGiB,
		prequantRepoTemplate: "mflux-community/qwen-image-2-1-mflux-q{bits}",
	},
	PresetIris3BID: {
		// Compact 4-step no-VAE Turbo architecture (mflux #899).
		q3PeakBytes:          (3 * mfluxGiB) + (768 * mfluxMiB), // 3.75 GiB
		q4PeakBytes:          (4 * mfluxGiB) + (512 * mfluxMiB), // 4.5 GiB
		q8PeakBytes:          (6 * mfluxGiB) + (512 * mfluxMiB), // 6.5 GiB
		bf16PeakBytes:        10 * mfluxGiB,                     // 10.0 GiB
		legacyQuantSpike:     2 * mfluxGiB,
		prequantRepoTemplate: "mflux-community/iris-3b-turbo-mflux-q{bits}",
	},
}

func frontierImagePresets() []ImagePreset {
	return []ImagePreset{
		{
			ID:                       PresetQwenImage21ID,
			Name:                     "Qwen-Image-2.1 (4-bit MLX)",
			UpstreamModel:            "qwen-image-2.1",
			UpstreamRepoID:           "Qwen/Qwen-Image-2.1",
			PreQuantizedRepoPattern:  "mflux-community/qwen-image-2-1-mflux-q{bits}",
			License:                  "qwen-research",
			Quantization:             "4-bit",
			EstimatedDiskBytes:       12_728_305_793,                     // ~11.85 GiB (q4 + AiArtLab/zen-image-edit small encoder + text_fusion)
			EstimatedPeakBytes:       (11 * mfluxGiB) + (512 * mfluxMiB), // 11.5 GiB with --small-text-encoder
			DefaultWidth:             1024,
			DefaultHeight:            1024,
			DefaultSteps:             20,
			SupportsEdit:             false,
			SupportsSmallTextEncoder: true,
			NoVAE:                    false,
			MinMFluxVersion:          MinMFluxV025Version,
			Default:                  false,
			Description:              "Qwen-Image-2.1 MLX preset (qwen-research non-commercial license) with automatic --small-text-encoder (2.1 GB vs 17.5 GB) on constrained Apple Silicon Macs.",
		},
		{
			ID:                       PresetIris3BID,
			Name:                     "Iris-3B (4-Step No-VAE MLX)",
			UpstreamModel:            "iris-3b",
			UpstreamRepoID:           "speridlabs/iris-3b",
			PreQuantizedRepoPattern:  "mflux-community/iris-3b-turbo-mflux-q{bits}",
			License:                  "Apache-2.0",
			Quantization:             "4-bit",
			EstimatedDiskBytes:       5_053_078_772,                     // ~4.71 GiB (mflux-community/iris-3b-turbo-mflux-q4)
			EstimatedPeakBytes:       (4 * mfluxGiB) + (512 * mfluxMiB), // 4.5 GiB peak (coexists with 9B LLM on 24 GiB)
			DefaultWidth:             1024,
			DefaultHeight:            1024,
			DefaultSteps:             4,
			SupportsEdit:             false,
			SupportsSmallTextEncoder: false,
			NoVAE:                    true,
			MinMFluxVersion:          MinMFluxV025Version,
			Default:                  false,
			Description:              "Compact Apache-2.0 4-step no-VAE Turbo text-to-image MLX preset (4.5 GiB peak) tuned for fast 16-24 GiB Apple Silicon generation.",
		},
	}
}

// SupportedFrontierImageModels returns the canonical IDs of the mflux v0.25.0
// frontier image presets supported by this backend.
func SupportedFrontierImageModels() []string {
	return []string{PresetQwenImage21ID, PresetIris3BID}
}

// RecommendedMFluxQuantTier returns the deterministic default quantization tier
// for a host's physical unified memory size:
//   - < 16 GiB: q3
//   - 16-24 GiB (up to < 32 GiB): q4
//   - 32-48 GiB (up to < 64 GiB): q8
//   - >= 64 GiB: bf16 (unquantized)
//
// When hostTotalBytes is 0 (unknown/unconfigured), it conservatively selects q4.
func RecommendedMFluxQuantTier(hostTotalBytes uint64) string {
	if hostTotalBytes == 0 {
		return MFluxQuantTierQ4
	}
	switch {
	case hostTotalBytes < mfluxTier16GiBBytes:
		return MFluxQuantTierQ3
	case hostTotalBytes < mfluxTier32GiBBytes:
		return MFluxQuantTierQ4
	case hostTotalBytes < mfluxTier64GiBBytes:
		return MFluxQuantTierQ8
	default:
		return MFluxQuantTierBF16
	}
}

// MFluxQuantBitsForTier returns the numeric -q argument for a canonical quant
// tier (3, 4, 8) or 0 for unquantized bf16.
func MFluxQuantBitsForTier(tier string) int {
	switch tier {
	case MFluxQuantTierQ3:
		return MFluxQuantBitsQ3
	case MFluxQuantTierQ4:
		return MFluxQuantBitsQ4
	case MFluxQuantTierQ8:
		return MFluxQuantBitsQ8
	case MFluxQuantTierBF16:
		return MFluxQuantBitsBF16
	default:
		return MFluxQuantBitsQ4
	}
}

// ParseMFluxQuantTier validates and normalizes a caller-provided quantization
// string into one of "", "q3", "q4", "q8", or "bf16". Empty or "auto" yields
// ("", nil) to request automatic memory-tier selection.
func ParseMFluxQuantTier(raw string) (string, error) {
	if strings.ContainsAny(raw, "\x00\r\n\t;|&$`<>") {
		return "", fmt.Errorf("%w: quantization contains forbidden characters", ErrInvalidImageRequest)
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if strings.ContainsAny(trimmed, " ") {
		return "", fmt.Errorf("%w: quantization contains forbidden characters", ErrInvalidImageRequest)
	}
	switch strings.ToLower(trimmed) {
	case MFluxQuantTierAuto:
		return "", nil
	case "q3", "3", "3-bit", "3bit":
		return MFluxQuantTierQ3, nil
	case "q4", "4", "4-bit", "4bit":
		return MFluxQuantTierQ4, nil
	case "q8", "8", "8-bit", "8bit":
		return MFluxQuantTierQ8, nil
	case "bf16", "16", "16-bit", "16bit", "unquantized", "none":
		return MFluxQuantTierBF16, nil
	default:
		return "", fmt.Errorf("%w: unsupported quantization %q (supported: auto, q3, q4, q8, bf16)", ErrInvalidImageRequest, trimmed)
	}
}

// DefaultSmallTextEncoderForHost reports whether Qwen-Image-2.1 should enable
// --small-text-encoder by default on a host with hostTotalBytes physical RAM.
// Hosts with <= 24 GiB unified memory (or unknown RAM = 0) default to true so
// Qwen-Image-2.1 uses the 2.1 GB Qwen3.5-0.8B text encoder instead of 17.5 GB.
func DefaultSmallTextEncoderForHost(hostTotalBytes uint64) bool {
	if hostTotalBytes == 0 {
		return true
	}
	return hostTotalBytes <= localmodels.UnifiedMemory24GiBThresholdBytes
}

// IsSafeHFRepoID validates that repoID has the strict <owner>/<name> form
// using only safe ASCII characters without traversal or leading hyphens.
func IsSafeHFRepoID(repoID string) bool {
	if strings.ContainsAny(repoID, "\x00\r\n\t") {
		return false
	}
	trimmed := strings.TrimSpace(repoID)
	if trimmed == "" || len(trimmed) > 160 {
		return false
	}
	parts := strings.Split(trimmed, "/")
	if len(parts) != 2 {
		return false
	}
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." || strings.HasPrefix(seg, "-") || strings.Contains(seg, "..") {
			return false
		}
		for i := 0; i < len(seg); i++ {
			ch := seg[i]
			ok := (ch >= 'a' && ch <= 'z') ||
				(ch >= 'A' && ch <= 'Z') ||
				(ch >= '0' && ch <= '9') ||
				ch == '.' || ch == '_' || ch == '-'
			if !ok {
				return false
			}
		}
	}
	return true
}

// ResolvePreQuantizedRepoID returns the validated Hugging Face repo ID for
// preset at quantTier when mflux >= 0.25.0 pre-quantized repos are used, or
// the preset's upstream repo ID for bf16 or legacy mflux < 0.25.0 runtimes.
func ResolvePreQuantizedRepoID(preset ImagePreset, quantTier string, mfluxV025 bool) (repoID string, prequantized bool) {
	bitsVal := MFluxQuantBitsForTier(quantTier)
	if mfluxV025 && bitsVal > 0 {
		tmpl := strings.TrimSpace(preset.PreQuantizedRepoPattern)
		if tmpl == "" {
			if prof, ok := presetMemoryProfiles[preset.ID]; ok {
				tmpl = prof.prequantRepoTemplate
			}
		}
		if tmpl != "" {
			candidate := strings.ReplaceAll(tmpl, "{bits}", strconv.Itoa(bitsVal))
			if IsSafeHFRepoID(candidate) {
				return candidate, true
			}
		}
	}
	if IsSafeHFRepoID(preset.UpstreamRepoID) {
		return preset.UpstreamRepoID, false
	}
	return "", false
}

// MFluxPolicyContext captures host memory and probed mflux version inputs used
// to construct an MFluxExecutionPlan.
type MFluxPolicyContext struct {
	HostTotalMemoryBytes uint64
	SafeBudgetBytes      uint64
	PinnedBaselineBytes  uint64
	MFluxVersion         string
	MFluxV025Supported   bool
	HasLocalWeights      bool
	LocalWeightsRepoID   string
	AttachedMode         bool
}

// MFluxExecutionPlan describes the deterministic quantization, repository,
// text-encoder, and MemoryArbiter peak-memory plan for one image generation.
type MFluxExecutionPlan struct {
	PresetID                string
	RequestedQuantTier      string
	QuantTier               string
	QuantBits               int
	QuantClamped            bool
	QuantWarning            string
	MFluxV025Supported      bool
	PrequantizedFastPath    bool
	LegacyQuantSpikeApplies bool
	ResolvedRepoID          string
	SmallTextEncoder        bool
	EstimatedPeakBytes      uint64
}

var quantClampDescendingOrder = []string{
	MFluxQuantTierBF16,
	MFluxQuantTierQ8,
	MFluxQuantTierQ4,
	MFluxQuantTierQ3,
}

func quantTierRank(tier string) int {
	switch tier {
	case MFluxQuantTierQ3:
		return 0
	case MFluxQuantTierQ4:
		return 1
	case MFluxQuantTierQ8:
		return 2
	case MFluxQuantTierBF16:
		return 3
	default:
		return 1
	}
}

func effectiveAvailableImageBudget(policy MFluxPolicyContext) (uint64, bool) {
	budget := policy.SafeBudgetBytes
	if budget == 0 && policy.HostTotalMemoryBytes > 0 {
		budget = ComputeSafeMultimodalBudget(policy.HostTotalMemoryBytes, 0)
	}
	if budget == 0 {
		return 0, false
	}
	if policy.PinnedBaselineBytes >= budget {
		return 0, true
	}
	return budget - policy.PinnedBaselineBytes, true
}

// DefaultSmallTextEncoderForPolicy reports whether Qwen-Image-2.1 enables
// --small-text-encoder by default under policy, using the exact same runtime
// version and safe memory-budget math as ResolveMFluxExecutionPlan.
func DefaultSmallTextEncoderForPolicy(policy MFluxPolicyContext) bool {
	if !policy.MFluxV025Supported {
		return false
	}
	if DefaultSmallTextEncoderForHost(policy.HostTotalMemoryBytes) {
		return true
	}
	qwen, ok := LookupImagePreset(PresetQwenImage21ID)
	if !ok {
		return false
	}
	req := ImageGenerateRequest{
		Model:  qwen.ID,
		Prompt: "default",
		Width:  qwen.DefaultWidth,
		Height: qwen.DefaultHeight,
		Steps:  qwen.DefaultSteps,
	}
	return shouldUseSmallTextEncoderForBudget(qwen, req, RecommendedMFluxQuantTier(policy.HostTotalMemoryBytes), policy)
}

func shouldUseSmallTextEncoderForBudget(
	preset ImagePreset,
	req ImageGenerateRequest,
	tier string,
	policy MFluxPolicyContext,
) bool {
	if !preset.SupportsSmallTextEncoder || !policy.MFluxV025Supported {
		return false
	}
	if DefaultSmallTextEncoderForHost(policy.HostTotalMemoryBytes) {
		return true
	}
	availBudget, hasBudget := effectiveAvailableImageBudget(policy)
	if !hasBudget {
		return false
	}
	bitsVal := MFluxQuantBitsForTier(tier)
	knownRuntime := strings.TrimSpace(policy.MFluxVersion) != ""
	_, repoPrequant := ResolvePreQuantizedRepoID(preset, tier, policy.MFluxV025Supported)
	prequant := !policy.AttachedMode && ((policy.HasLocalWeights && bitsVal > 0) || repoPrequant)
	fullPeak, fullErr := EstimateImagePeakBytesForPlan(preset, req, MFluxExecutionPlan{
		PresetID:                preset.ID,
		QuantTier:               tier,
		QuantBits:               bitsVal,
		MFluxV025Supported:      policy.MFluxV025Supported,
		PrequantizedFastPath:    prequant,
		LegacyQuantSpikeApplies: knownRuntime && !prequant && bitsVal > 0,
		SmallTextEncoder:        false,
	})
	return fullErr == nil && fullPeak > availBudget
}

// ResolveMFluxExecutionPlan computes the quantization tier, safe redline
// clamping, pre-quantized repo fast-path, Qwen-Image --small-text-encoder
// choice, and overflow-free peak memory estimate for preset and req.
func ResolveMFluxExecutionPlan(
	preset ImagePreset,
	req ImageGenerateRequest,
	policy MFluxPolicyContext,
) (MFluxExecutionPlan, error) {
	explicitQuant, err := ParseMFluxQuantTier(req.Quantization)
	if err != nil {
		return MFluxExecutionPlan{}, err
	}
	tier := explicitQuant
	if tier == "" {
		tier = RecommendedMFluxQuantTier(policy.HostTotalMemoryBytes)
	}

	knownRuntime := strings.TrimSpace(policy.MFluxVersion) != ""

	smallTE := false
	if preset.SupportsSmallTextEncoder {
		if req.SmallTextEncoder != nil {
			if *req.SmallTextEncoder && !policy.MFluxV025Supported {
				return MFluxExecutionPlan{}, fmt.Errorf(
					"%w: --small-text-encoder for %s requires mflux >= %s",
					ErrMFluxVersionUnsupported, preset.ID, MinMFluxV025Version,
				)
			}
			smallTE = *req.SmallTextEncoder && policy.MFluxV025Supported
		} else {
			smallTE = shouldUseSmallTextEncoderForBudget(preset, req, tier, policy)
		}
	}

	buildCandidate := func(candidateTier string) (MFluxExecutionPlan, error) {
		bitsVal := MFluxQuantBitsForTier(candidateTier)
		var repoID string
		var prequant bool
		var conversionSpike bool
		switch {
		case policy.AttachedMode:
			// Attached HTTP peers do not confirm pre-quantized provenance before admission.
			repoID = ""
			prequant = false
			conversionSpike = knownRuntime && bitsVal > 0
		case policy.HasLocalWeights:
			prequant = bitsVal > 0
			conversionSpike = false
			if IsSafeHFRepoID(policy.LocalWeightsRepoID) {
				repoID = policy.LocalWeightsRepoID
			} else {
				repoID, _ = ResolvePreQuantizedRepoID(preset, candidateTier, policy.MFluxV025Supported || bitsVal > 0)
			}
		default:
			var repoPrequant bool
			repoID, repoPrequant = ResolvePreQuantizedRepoID(preset, candidateTier, policy.MFluxV025Supported)
			prequant = repoPrequant
			conversionSpike = knownRuntime && !prequant && bitsVal > 0
		}
		cand := MFluxExecutionPlan{
			PresetID:                preset.ID,
			RequestedQuantTier:      explicitQuant,
			QuantTier:               candidateTier,
			QuantBits:               bitsVal,
			MFluxV025Supported:      policy.MFluxV025Supported,
			PrequantizedFastPath:    prequant,
			LegacyQuantSpikeApplies: conversionSpike,
			ResolvedRepoID:          repoID,
			SmallTextEncoder:        smallTE,
		}
		peak, peakErr := EstimateImagePeakBytesForPlan(preset, req, cand)
		if peakErr != nil {
			return MFluxExecutionPlan{}, peakErr
		}
		cand.EstimatedPeakBytes = peak
		return cand, nil
	}

	plan, err := buildCandidate(tier)
	if err != nil {
		return MFluxExecutionPlan{}, err
	}

	// Clamp to a lighter quant tier when the chosen tier would breach the
	// MemoryArbiter redline and a lighter quant tier fits safely.
	availBudget, hasBudget := effectiveAvailableImageBudget(policy)
	if hasBudget && plan.EstimatedPeakBytes > availBudget && !policy.HasLocalWeights {
		origRank := quantTierRank(tier)
		for _, lowerTier := range quantClampDescendingOrder {
			if quantTierRank(lowerTier) >= origRank {
				continue
			}
			cand, candErr := buildCandidate(lowerTier)
			if candErr != nil {
				continue
			}
			if cand.EstimatedPeakBytes <= availBudget {
				cand.QuantClamped = true
				if explicitQuant != "" {
					cand.QuantWarning = fmt.Sprintf(
						"requested quantization %s exceeds safe unified memory redline for %s; clamped to %s",
						explicitQuant, preset.ID, lowerTier,
					)
				} else {
					cand.QuantWarning = fmt.Sprintf(
						"auto quantization %s adjusted to %s to fit within safe unified memory redline for %s",
						tier, lowerTier, preset.ID,
					)
				}
				return cand, nil
			}
		}
	}

	return plan, nil
}

// EstimateImagePeakBytesForPlan computes an overflow-free uint64 unified-memory
// peak reservation for preset, req, and plan, accounting for:
//   - quantization tier (q3 / q4 / q8 / bf16),
//   - pre-quantized fast-path vs legacy on-the-fly quantization RAM spike,
//   - Qwen-Image-2.1 full (17.5 GB) vs --small-text-encoder (2.1 GB),
//   - pixel-area scaling above the preset's baseline resolution, and
//   - edit-mode reference-image latent overhead.
func EstimateImagePeakBytesForPlan(
	preset ImagePreset,
	req ImageGenerateRequest,
	plan MFluxExecutionPlan,
) (uint64, error) {
	if req.Width <= 0 || req.Height <= 0 || req.Steps <= 0 {
		return 0, fmt.Errorf("%w: image dimensions and steps must be positive", ErrInvalidImageRequest)
	}
	hi, reqPixels := bits.Mul64(uint64(req.Width), uint64(req.Height))
	if hi != 0 || reqPixels == 0 {
		return 0, fmt.Errorf("%w: image dimensions overflow", ErrInvalidImageRequest)
	}
	baseW := uint64(max(1, preset.DefaultWidth))
	baseH := uint64(max(1, preset.DefaultHeight))
	_, basePixels := bits.Mul64(baseW, baseH)
	if basePixels == 0 {
		basePixels = 1024 * 1024
	}

	tier := plan.QuantTier
	if tier == "" {
		tier = MFluxQuantTierQ4
	}
	peak := presetPeakBytesForQuantTier(preset, tier)

	// Unverified pre-quantization or legacy mflux < 0.25.0 without local weights
	// incurs an on-the-fly quantization RAM spike when quantizing bf16 checkpoints.
	if plan.LegacyQuantSpikeApplies && !plan.PrequantizedFastPath && MFluxQuantBitsForTier(tier) > 0 {
		spike := 2 * mfluxGiB
		if prof, ok := presetMemoryProfiles[preset.ID]; ok && prof.legacyQuantSpike > 0 {
			spike = prof.legacyQuantSpike
		}
		peak = saturatingAddPeakBytes(peak, spike)
	}

	// Qwen-Image-2.1 baseline peak assumes --small-text-encoder (2.1 GB).
	// When running without --small-text-encoder, add the 15.4 GB delta.
	if preset.SupportsSmallTextEncoder && !plan.SmallTextEncoder {
		peak = saturatingAddPeakBytes(peak, qwenImageFullTextEncoderDeltaBytes)
	}

	if reqPixels > basePixels {
		extraPixels := reqPixels - basePixels
		perMP := extraImageBytesPerMegapixel
		if preset.NoVAE {
			perMP = extraImageNoVAEBytesPerMegapixel
		}
		resExtra := mulDivCeilUint64(extraPixels, perMP, basePixels)
		peak = saturatingAddPeakBytes(peak, resExtra)
	}
	if len(req.ReferenceImageBytes) > 0 {
		peak = saturatingAddPeakBytes(peak, extraImageEditReferenceBytes)
	}
	return peak, nil
}

func presetPeakBytesForQuantTier(preset ImagePreset, tier string) uint64 {
	if prof, ok := presetMemoryProfiles[preset.ID]; ok {
		switch tier {
		case MFluxQuantTierQ3:
			return prof.q3PeakBytes
		case MFluxQuantTierQ4:
			return prof.q4PeakBytes
		case MFluxQuantTierQ8:
			return prof.q8PeakBytes
		case MFluxQuantTierBF16:
			return prof.bf16PeakBytes
		}
	}
	// Generic fallback scaling for synthetic/custom presets (baseline = q4).
	base := preset.EstimatedPeakBytes
	switch tier {
	case MFluxQuantTierQ3:
		return mulDivCeilUint64(base, 82, 100)
	case MFluxQuantTierQ8:
		return mulDivCeilUint64(base, 145, 100)
	case MFluxQuantTierBF16:
		return mulDivCeilUint64(base, 210, 100)
	default:
		return base
	}
}

// buildMFluxCLIArgsWithPlan builds validated mflux CLI arguments using the
// resolved v0.25.0 execution plan while preserving backward compatibility for
// older mflux < 0.25.0 runtimes and single-token --prompt=<value> hardening.
//
// In mflux 0.24.0 and 0.25.0, --path is save-only (mflux-save); generation CLIs
// load local checkpoints or explicit pre-quantized repos via --model <target>
// --base-model <preset> without -q. Explicit bf16 on mflux >= 0.25.0 emits
// -q none to avoid upstream AUTO quantization selection.
func buildMFluxCLIArgsWithPlan(
	preset ImagePreset,
	req ImageGenerateRequest,
	outputPath string,
	refImagePath string,
	localModelPath string,
	plan MFluxExecutionPlan,
	extra []string,
) []string {
	args := make([]string, 0, 26+len(extra))
	cleanLocal := strings.TrimSpace(localModelPath)
	hasLocalPath := cleanLocal != ""
	explicitPrequantRepo := !hasLocalPath &&
		plan.MFluxV025Supported &&
		plan.PrequantizedFastPath &&
		IsSafeHFRepoID(plan.ResolvedRepoID)

	switch {
	case hasLocalPath:
		args = append(args, "--model", cleanLocal, "--base-model", preset.UpstreamModel)
	case explicitPrequantRepo:
		args = append(args, "--model", plan.ResolvedRepoID, "--base-model", preset.UpstreamModel)
	default:
		if preset.ID != PresetZImageTurboID {
			args = append(args, "--model", preset.UpstreamModel)
		}
	}
	if preset.ID == PresetFlux2Klein4BID && refImagePath != "" {
		args = append(args, "--image-paths", refImagePath)
	}
	args = append(args,
		"--prompt="+req.Prompt,
		"--width", strconv.Itoa(req.Width),
		"--height", strconv.Itoa(req.Height),
		"--steps", strconv.Itoa(req.Steps),
	)
	if !hasLocalPath && !explicitPrequantRepo {
		if plan.QuantBits > 0 {
			args = append(args, "-q", strconv.Itoa(plan.QuantBits))
		} else if plan.MFluxV025Supported && plan.QuantTier == MFluxQuantTierBF16 {
			args = append(args, "-q", "none")
		}
	}
	if preset.SupportsSmallTextEncoder && plan.SmallTextEncoder {
		args = append(args, "--small-text-encoder")
	}
	args = append(args, "--output", outputPath)
	if req.Seed != nil {
		args = append(args, "--seed", strconv.FormatInt(*req.Seed, 10))
	}
	switch preset.ID {
	case PresetFlux2Klein4BID:
		// Distilled FLUX.2 checkpoints reject any --guidance != 1.0.
		if req.Guidance != nil && *req.Guidance == 1.0 {
			args = append(args, "--guidance", "1.0")
		}
	case PresetQwenImage21ID:
		if req.Guidance != nil {
			args = append(args, "--guidance", strconv.FormatFloat(*req.Guidance, 'f', -1, 64))
		}
	}
	for _, arg := range extra {
		if trimmed := strings.TrimSpace(arg); trimmed != "" {
			args = append(args, trimmed)
		}
	}
	return args
}

type localMFluxWeights struct {
	Path      string
	QuantTier string
	RepoID    string
}

func inferMFluxQuantTierFromRepoID(repoID string, preset ImagePreset) string {
	lower := strings.ToLower(strings.TrimSpace(repoID))
	if lower == "" {
		return ""
	}
	if preset.UpstreamRepoID != "" && strings.EqualFold(lower, strings.TrimSpace(preset.UpstreamRepoID)) {
		return MFluxQuantTierBF16
	}
	switch {
	case strings.HasSuffix(lower, "-q3"), strings.HasSuffix(lower, "-3bit"):
		return MFluxQuantTierQ3
	case strings.HasSuffix(lower, "-q4"), strings.HasSuffix(lower, "-4bit"):
		return MFluxQuantTierQ4
	case strings.HasSuffix(lower, "-q8"), strings.HasSuffix(lower, "-8bit"):
		return MFluxQuantTierQ8
	case strings.HasSuffix(lower, "-bf16"), strings.HasSuffix(lower, "-fp16"), strings.HasSuffix(lower, "-16bit"):
		return MFluxQuantTierBF16
	default:
		return ""
	}
}

func inferMFluxQuantTierFromDirName(dirName string) string {
	lower := strings.ToLower(strings.TrimSpace(dirName))
	switch {
	case strings.HasSuffix(lower, "-q3"):
		return MFluxQuantTierQ3
	case strings.HasSuffix(lower, "-q4"):
		return MFluxQuantTierQ4
	case strings.HasSuffix(lower, "-q8"):
		return MFluxQuantTierQ8
	case strings.HasSuffix(lower, "-bf16"):
		return MFluxQuantTierBF16
	default:
		return ""
	}
}

func readLocalWeightsSafetensorsQuantTier(candidateDir string) string {
	root, err := os.OpenRoot(candidateDir)
	if err != nil {
		return ""
	}
	defer func() { _ = root.Close() }()

	candidates := []string{
		"transformer/0.safetensors",
		"transformer/model.safetensors",
		"model.safetensors",
	}
	for _, rel := range candidates {
		f, openErr := root.Open(rel)
		if openErr != nil {
			continue
		}
		var lenBuf [8]byte
		_, readLenErr := io.ReadFull(f, lenBuf[:])
		if readLenErr != nil {
			_ = f.Close()
			continue
		}
		hdrLen := binary.LittleEndian.Uint64(lenBuf[:])
		if hdrLen == 0 || hdrLen > 256<<10 {
			_ = f.Close()
			continue
		}
		hdrBytes := make([]byte, hdrLen)
		_, readHdrErr := io.ReadFull(f, hdrBytes)
		_ = f.Close()
		if readHdrErr != nil {
			continue
		}
		var parsed struct {
			Metadata struct {
				QuantizationLevel string `json:"quantization_level"`
			} `json:"__metadata__"`
		}
		if json.Unmarshal(hdrBytes, &parsed) != nil {
			continue
		}
		if q := strings.TrimSpace(parsed.Metadata.QuantizationLevel); q != "" {
			if tier, parseErr := ParseMFluxQuantTier(q); parseErr == nil && tier != "" {
				return tier
			}
		}
	}
	return ""
}

func inspectLocalModelWeights(trustedRoot, candidateDir string, preset ImagePreset) (localMFluxWeights, bool) {
	if !verifyLocalModelWeightsDir(trustedRoot, candidateDir) {
		return localMFluxWeights{}, false
	}
	info := localMFluxWeights{Path: candidateDir}

	if root, err := os.OpenRoot(candidateDir); err == nil {
		defer func() { _ = root.Close() }()
		if st, lerr := root.Lstat(".complete.json"); lerr == nil && st.Mode()&os.ModeSymlink == 0 && st.Mode().IsRegular() && st.Size() > 0 && st.Size() <= 256<<10 {
			if f, ferr := root.Open(".complete.json"); ferr == nil {
				raw, rerr := io.ReadAll(io.LimitReader(f, (256<<10)+1))
				_ = f.Close()
				if rerr == nil && len(raw) > 0 && len(raw) <= 256<<10 {
					var doc struct {
						RepoID         string `json:"repo_id"`
						ArtifactRepoID string `json:"artifact_repo_id"`
						Quantization   string `json:"quantization"`
						Artifacts      []struct {
							RepoID         string `json:"repo_id"`
							ResolvedRepoID string `json:"resolved_repo_id"`
						} `json:"artifacts"`
					}
					if json.Unmarshal(raw, &doc) == nil {
						for _, candRepo := range []string{doc.ArtifactRepoID, doc.RepoID} {
							if info.RepoID == "" && IsSafeHFRepoID(candRepo) {
								info.RepoID = strings.TrimSpace(candRepo)
							}
							if info.QuantTier == "" {
								info.QuantTier = inferMFluxQuantTierFromRepoID(candRepo, preset)
							}
						}
						if len(doc.Artifacts) > 0 {
							for _, candRepo := range []string{doc.Artifacts[0].ResolvedRepoID, doc.Artifacts[0].RepoID} {
								if info.RepoID == "" && IsSafeHFRepoID(candRepo) {
									info.RepoID = strings.TrimSpace(candRepo)
								}
								if info.QuantTier == "" {
									info.QuantTier = inferMFluxQuantTierFromRepoID(candRepo, preset)
								}
							}
						}
						if info.QuantTier == "" && strings.TrimSpace(doc.Quantization) != "" {
							if parsed, perr := ParseMFluxQuantTier(doc.Quantization); perr == nil && parsed != "" {
								info.QuantTier = parsed
							}
						}
					}
				}
			}
		}
	}

	if info.QuantTier == "" {
		info.QuantTier = inferMFluxQuantTierFromDirName(filepath.Base(candidateDir))
	}
	if info.QuantTier == "" {
		info.QuantTier = readLocalWeightsSafetensorsQuantTier(candidateDir)
	}
	if info.QuantTier == "" {
		// Unmanifested local checkpoint directory defaults to the preset's
		// declared baseline quantization tier (4-bit for built-in presets).
		if parsed, perr := ParseMFluxQuantTier(preset.Quantization); perr == nil && parsed != "" {
			info.QuantTier = parsed
		} else {
			info.QuantTier = MFluxQuantTierQ4
		}
	}
	return info, true
}

func (a *MFluxAdapter) resolveLocalModelWeightsForTier(preset ImagePreset, quantTier string) (localMFluxWeights, bool) {
	baseDir := strings.TrimSpace(a.cfg.ModelBaseDir)
	if baseDir == "" {
		return localMFluxWeights{}, false
	}
	cleanBase := filepath.Clean(baseDir)
	targetTier := strings.TrimSpace(quantTier)
	if targetTier == "" {
		targetTier = MFluxQuantTierQ4
	}

	var suffixed string
	if bitsVal := MFluxQuantBitsForTier(targetTier); bitsVal > 0 {
		suffixed = filepath.Join(cleanBase, "multimodal", "mflux", fmt.Sprintf("%s-q%d", preset.ID, bitsVal))
	} else if targetTier == MFluxQuantTierBF16 {
		suffixed = filepath.Join(cleanBase, "multimodal", "mflux", preset.ID+"-bf16")
	}
	if suffixed != "" {
		if w, ok := inspectLocalModelWeights(cleanBase, suffixed, preset); ok && w.QuantTier == targetTier {
			return w, true
		}
	}

	unsuffixed := filepath.Join(cleanBase, "multimodal", "mflux", preset.ID)
	if w, ok := inspectLocalModelWeights(cleanBase, unsuffixed, preset); ok && w.QuantTier == targetTier {
		return w, true
	}
	return localMFluxWeights{}, false
}

func (a *MFluxAdapter) resolveAllLocalModelWeights(preset ImagePreset) []localMFluxWeights {
	baseDir := strings.TrimSpace(a.cfg.ModelBaseDir)
	if baseDir == "" {
		return nil
	}
	cleanBase := filepath.Clean(baseDir)
	candidates := []string{
		filepath.Join(cleanBase, "multimodal", "mflux", preset.ID+"-bf16"),
		filepath.Join(cleanBase, "multimodal", "mflux", preset.ID+"-q8"),
		filepath.Join(cleanBase, "multimodal", "mflux", preset.ID+"-q4"),
		filepath.Join(cleanBase, "multimodal", "mflux", preset.ID+"-q3"),
		filepath.Join(cleanBase, "multimodal", "mflux", preset.ID),
	}
	seenTiers := make(map[string]struct{}, len(candidates))
	out := make([]localMFluxWeights, 0, len(candidates))
	for _, cand := range candidates {
		w, ok := inspectLocalModelWeights(cleanBase, cand, preset)
		if !ok {
			continue
		}
		if _, dup := seenTiers[w.QuantTier]; dup {
			continue
		}
		seenTiers[w.QuantTier] = struct{}{}
		out = append(out, w)
	}
	return out
}

func (a *MFluxAdapter) resolveLocalModelPathForQuant(preset ImagePreset, quantTier string) string {
	w, ok := a.resolveLocalModelWeightsForTier(preset, quantTier)
	if !ok {
		return ""
	}
	return w.Path
}
