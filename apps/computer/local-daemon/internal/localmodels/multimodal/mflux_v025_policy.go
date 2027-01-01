package multimodal

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math/bits"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

const (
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

	mfluxTier16GiBBytes uint64 = 16 * mfluxGiB
	mfluxTier32GiBBytes uint64 = 32 * mfluxGiB
	mfluxTier64GiBBytes uint64 = 64 * mfluxGiB

	maxSafetensorsInspectFiles = 8
	maxSafetensorsHeaderBytes  = 256 << 10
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

// MFluxPolicyContext captures host memory, probed mflux version, local weight
// provenance, and attached-peer capability inputs used to construct an
// MFluxExecutionPlan.
type MFluxPolicyContext struct {
	HostTotalMemoryBytes   uint64
	SafeBudgetBytes        uint64
	PinnedBaselineBytes    uint64
	MFluxVersion           string
	MFluxV025Supported     bool
	HasLocalWeights        bool
	LocalWeightsRepoID     string
	AttachedMode           bool
	AttachedQuantSupported bool
	AttachedPrequantized   bool
}

// MFluxExecutionPlan describes the deterministic quantization, repository,
// and MemoryArbiter peak-memory plan for one image generation.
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
	ForwardQuantToPeer      bool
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

// ResolveMFluxExecutionPlan computes the quantization tier, safe redline
// clamping, pre-quantized repo fast-path, and overflow-free peak memory
// estimate for preset and req.
func ResolveMFluxExecutionPlan(
	preset ImagePreset,
	req ImageGenerateRequest,
	policy MFluxPolicyContext,
) (MFluxExecutionPlan, error) {
	explicitQuant, err := ParseMFluxQuantTier(req.Quantization)
	if err != nil {
		return MFluxExecutionPlan{}, err
	}

	// Attached HTTP peers do not automatically support per-request quantization
	// overrides merely because a version string was probed. Reject explicit
	// overrides before Acquire and refuse discounted q3 leases unless the peer
	// explicitly advertises quantization-override support.
	if policy.AttachedMode && !policy.AttachedQuantSupported {
		if explicitQuant != "" {
			return MFluxExecutionPlan{}, fmt.Errorf(
				"%w: attached mflux HTTP peer does not confirm support for per-request quantization override %q",
				ErrMFluxVersionUnsupported, explicitQuant,
			)
		}
		tier := RecommendedMFluxQuantTier(policy.HostTotalMemoryBytes)
		if quantTierRank(tier) < quantTierRank(MFluxQuantTierQ4) {
			tier = MFluxQuantTierQ4
		}
		cand := MFluxExecutionPlan{
			PresetID:           preset.ID,
			QuantTier:          tier,
			QuantBits:          MFluxQuantBitsForTier(tier),
			MFluxV025Supported: policy.MFluxV025Supported,
			ForwardQuantToPeer: false,
		}
		peak, peakErr := EstimateImagePeakBytesForPlan(preset, req, cand)
		if peakErr != nil {
			return MFluxExecutionPlan{}, peakErr
		}
		cand.EstimatedPeakBytes = peak
		return cand, nil
	}

	tier := explicitQuant
	if tier == "" {
		tier = RecommendedMFluxQuantTier(policy.HostTotalMemoryBytes)
	}
	knownRuntime := strings.TrimSpace(policy.MFluxVersion) != ""

	buildCandidate := func(candidateTier string) (MFluxExecutionPlan, error) {
		bitsVal := MFluxQuantBitsForTier(candidateTier)
		var repoID string
		var prequant bool
		var conversionSpike bool
		var forwardQuant bool
		switch {
		case policy.AttachedMode:
			// Peer confirmed per-request quantization override support. Keep
			// conversion allowance conservative unless peer also confirms
			// pre-quantized fast-path execution.
			repoID = ""
			prequant = policy.AttachedPrequantized && bitsVal > 0
			conversionSpike = !prequant && bitsVal > 0
			forwardQuant = true
		case policy.HasLocalWeights:
			prequant = bitsVal > 0
			conversionSpike = false
			// Retain unknown provenance when no repository was established.
			if IsSafeHFRepoID(policy.LocalWeightsRepoID) {
				repoID = strings.TrimSpace(policy.LocalWeightsRepoID)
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
			ForwardQuantToPeer:      forwardQuant,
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
// peak reservation for preset, req, and plan, accounting for quantization tier,
// pre-quantized fast-path vs on-the-fly quantization RAM spike, pixel-area
// scaling above baseline resolution, and edit-mode reference latent overhead.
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

	if plan.LegacyQuantSpikeApplies && !plan.PrequantizedFastPath && MFluxQuantBitsForTier(tier) > 0 {
		spike := 2 * mfluxGiB
		if prof, ok := presetMemoryProfiles[preset.ID]; ok && prof.legacyQuantSpike > 0 {
			spike = prof.legacyQuantSpike
		}
		peak = saturatingAddPeakBytes(peak, spike)
	}

	if reqPixels > basePixels {
		extraPixels := reqPixels - basePixels
		resExtra := mulDivCeilUint64(extraPixels, extraImageBytesPerMegapixel, basePixels)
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
	args := make([]string, 0, 24+len(extra))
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
	args = append(args, "--output", outputPath)
	if req.Seed != nil {
		args = append(args, "--seed", strconv.FormatInt(*req.Seed, 10))
	}
	// Distilled FLUX.2 checkpoints reject any --guidance != 1.0.
	if preset.ID == PresetFlux2Klein4BID && req.Guidance != nil && *req.Guidance == 1.0 {
		args = append(args, "--guidance", "1.0")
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

func classifyTrailingQuantSuffix(lower string) (tier string, unsupported bool) {
	switch {
	case strings.HasSuffix(lower, "-q3"), strings.HasSuffix(lower, "-3bit"):
		return MFluxQuantTierQ3, false
	case strings.HasSuffix(lower, "-q4"), strings.HasSuffix(lower, "-4bit"):
		return MFluxQuantTierQ4, false
	case strings.HasSuffix(lower, "-q8"), strings.HasSuffix(lower, "-8bit"):
		return MFluxQuantTierQ8, false
	case strings.HasSuffix(lower, "-bf16"), strings.HasSuffix(lower, "-fp16"), strings.HasSuffix(lower, "-16bit"):
		return MFluxQuantTierBF16, false
	}
	if idx := strings.LastIndex(lower, "-q"); idx >= 0 && idx+2 < len(lower) {
		digits := lower[idx+2:]
		if isAllASCIIDigits(digits) {
			return "", true
		}
	}
	if strings.HasSuffix(lower, "bit") {
		prefix := strings.TrimSuffix(lower, "bit")
		if idx := strings.LastIndexByte(prefix, '-'); idx >= 0 && idx+1 < len(prefix) {
			if isAllASCIIDigits(prefix[idx+1:]) {
				return "", true
			}
		}
	}
	for _, bad := range []string{"-fp8", "-fp32", "-int2", "-int5", "-int6"} {
		if strings.HasSuffix(lower, bad) {
			return "", true
		}
	}
	return "", false
}

func isAllASCIIDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func classifyMFluxQuantTierFromRepoID(repoID string, preset ImagePreset) (tier string, unsupported bool) {
	lower := strings.ToLower(strings.TrimSpace(repoID))
	if lower == "" {
		return "", false
	}
	if preset.UpstreamRepoID != "" && strings.EqualFold(lower, strings.TrimSpace(preset.UpstreamRepoID)) {
		return MFluxQuantTierBF16, false
	}
	return classifyTrailingQuantSuffix(lower)
}

func classifyMFluxQuantTierFromDirName(dirName string) (tier string, unsupported bool) {
	lower := strings.ToLower(strings.TrimSpace(dirName))
	if lower == "" {
		return "", false
	}
	return classifyTrailingQuantSuffix(lower)
}

func classifyMFluxQuantLabel(raw string) (tier string, unsupported bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	firstToken := trimmed
	if fields := strings.Fields(trimmed); len(fields) > 0 {
		firstToken = fields[0]
	}
	if parsed, err := ParseMFluxQuantTier(firstToken); err == nil && parsed != "" {
		return parsed, false
	}
	return "", true
}

func classifySafetensorsQuantLevel(raw string) (tier string, unsupported bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	switch strings.ToLower(trimmed) {
	case "3", "q3":
		return MFluxQuantTierQ3, false
	case "4", "q4":
		return MFluxQuantTierQ4, false
	case "8", "q8":
		return MFluxQuantTierQ8, false
	case "16", "bf16", "none", "null", "0":
		return MFluxQuantTierBF16, false
	default:
		return "", true
	}
}

func readSafetensorsQuantFromRoot(root *os.Root, rel string) (tier string, unsupported bool) {
	f, err := root.Open(filepath.FromSlash(rel))
	if err != nil {
		return "", false
	}
	defer func() { _ = f.Close() }()

	var lenBuf [8]byte
	if _, err := io.ReadFull(f, lenBuf[:]); err != nil {
		return "", false
	}
	hdrLen := binary.LittleEndian.Uint64(lenBuf[:])
	if hdrLen == 0 || hdrLen > maxSafetensorsHeaderBytes {
		return "", false
	}
	hdrBytes := make([]byte, hdrLen)
	if _, err := io.ReadFull(f, hdrBytes); err != nil {
		return "", false
	}
	var parsed struct {
		Metadata map[string]any `json:"__metadata__"`
	}
	if json.Unmarshal(hdrBytes, &parsed) != nil || parsed.Metadata == nil {
		return "", false
	}
	rawVal, ok := parsed.Metadata["quantization_level"]
	if !ok || rawVal == nil {
		return "", false
	}
	var strVal string
	switch v := rawVal.(type) {
	case string:
		strVal = strings.TrimSpace(v)
	case float64:
		strVal = strconv.FormatInt(int64(v), 10)
	default:
		strVal = strings.TrimSpace(fmt.Sprint(v))
	}
	if strVal == "" {
		return "", false
	}
	return classifySafetensorsQuantLevel(strVal)
}

func collectSafetensorsCandidates(root *os.Root, prefix string) []string {
	seen := make(map[string]struct{}, maxSafetensorsInspectFiles)
	out := make([]string, 0, maxSafetensorsInspectFiles)
	addRel := func(rel string) {
		if len(out) >= maxSafetensorsInspectFiles {
			return
		}
		clean := strings.TrimPrefix(strings.TrimSpace(rel), "./")
		if prefix != "" {
			clean = prefix + "/" + clean
		}
		if !isSafeRelModelPath(clean) {
			return
		}
		if _, dup := seen[clean]; dup {
			return
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
	}

	// Read sharded transformer index when present so multi-shard checkpoints
	// such as diffusion_pytorch_model-00001-of-00002.safetensors are inspected.
	indexRel := "transformer/model.safetensors.index.json"
	if prefix != "" {
		indexRel = prefix + "/" + indexRel
	}
	if f, err := root.Open(filepath.FromSlash(indexRel)); err == nil {
		raw, rerr := io.ReadAll(io.LimitReader(f, maxSafetensorsHeaderBytes+1))
		_ = f.Close()
		if rerr == nil && len(raw) > 0 && len(raw) <= maxSafetensorsHeaderBytes {
			var idxDoc struct {
				WeightMap map[string]string `json:"weight_map"`
			}
			if json.Unmarshal(raw, &idxDoc) == nil && len(idxDoc.WeightMap) > 0 {
				shards := make([]string, 0, len(idxDoc.WeightMap))
				shardSeen := make(map[string]struct{}, 8)
				for _, shard := range idxDoc.WeightMap {
					trimmed := strings.TrimSpace(shard)
					if trimmed == "" || !strings.HasSuffix(strings.ToLower(trimmed), ".safetensors") {
						continue
					}
					if _, dup := shardSeen[trimmed]; dup {
						continue
					}
					shardSeen[trimmed] = struct{}{}
					shards = append(shards, trimmed)
				}
				slices.Sort(shards)
				for _, shard := range shards {
					addRel("transformer/" + shard)
				}
			}
		}
	}

	for _, rel := range []string{
		"transformer/0.safetensors",
		"transformer/model.safetensors",
		"model.safetensors",
	} {
		addRel(rel)
	}

	scanDir := func(sub string) {
		dirRel := sub
		if prefix != "" {
			if dirRel == "" {
				dirRel = prefix
			} else {
				dirRel = prefix + "/" + dirRel
			}
		}
		openTarget := "."
		if dirRel != "" {
			openTarget = filepath.FromSlash(dirRel)
		}
		d, err := root.Open(openTarget)
		if err != nil {
			return
		}
		entries, err := d.ReadDir(64)
		_ = d.Close()
		if err != nil {
			return
		}
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasSuffix(strings.ToLower(entry.Name()), ".safetensors") {
				names = append(names, entry.Name())
			}
		}
		slices.Sort(names)
		for _, name := range names {
			if sub == "" {
				addRel(name)
			} else {
				addRel(sub + "/" + name)
			}
		}
	}
	scanDir("transformer")
	scanDir("")
	return out
}

func inspectSafetensorsQuantInRoot(root *os.Root, prefix string) (tier string, unsupported bool) {
	candidates := collectSafetensorsCandidates(root, prefix)
	detected := ""
	for _, rel := range candidates {
		t, bad := readSafetensorsQuantFromRoot(root, rel)
		if bad {
			return "", true
		}
		if t == "" {
			continue
		}
		if detected != "" && detected != t {
			return "", true
		}
		detected = t
	}
	return detected, false
}

func inspectLocalModelWeights(trustedRoot, candidateDir string, preset ImagePreset) (localMFluxWeights, bool) {
	if !verifyLocalModelWeightsDir(trustedRoot, candidateDir) {
		return localMFluxWeights{}, false
	}
	root, err := os.OpenRoot(candidateDir)
	if err != nil {
		return localMFluxWeights{}, false
	}
	defer func() { _ = root.Close() }()

	info := localMFluxWeights{Path: candidateDir}
	var manifestTier string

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
					repoCandidates := []string{doc.ArtifactRepoID, doc.RepoID}
					if len(doc.Artifacts) > 0 {
						repoCandidates = append(repoCandidates, doc.Artifacts[0].ResolvedRepoID, doc.Artifacts[0].RepoID)
					}
					for _, candRepo := range repoCandidates {
						trimmedRepo := strings.TrimSpace(candRepo)
						if trimmedRepo == "" {
							continue
						}
						if info.RepoID == "" && IsSafeHFRepoID(trimmedRepo) {
							info.RepoID = trimmedRepo
						}
						rTier, rUnsupported := classifyMFluxQuantTierFromRepoID(trimmedRepo, preset)
						if rUnsupported {
							return localMFluxWeights{}, false
						}
						if rTier != "" {
							if manifestTier != "" && manifestTier != rTier {
								return localMFluxWeights{}, false
							}
							manifestTier = rTier
						}
					}
					if strings.TrimSpace(doc.Quantization) != "" {
						qTier, qUnsupported := classifyMFluxQuantLabel(doc.Quantization)
						if qUnsupported {
							return localMFluxWeights{}, false
						}
						if manifestTier != "" && qTier != "" && manifestTier != qTier {
							return localMFluxWeights{}, false
						}
						if manifestTier == "" {
							manifestTier = qTier
						}
					}
				}
			}
		}
	}

	dirTier, dirUnsupported := classifyMFluxQuantTierFromDirName(filepath.Base(candidateDir))
	if dirUnsupported {
		return localMFluxWeights{}, false
	}
	if manifestTier != "" && dirTier != "" && manifestTier != dirTier {
		return localMFluxWeights{}, false
	}

	// Always inspect safetensors metadata so unsupported stored precision (such
	// as q5 or q6) or mismatched checkpoints are rejected instead of falling
	// back to q4.
	stTier, stUnsupported := inspectSafetensorsQuantInRoot(root, "")
	if stUnsupported {
		return localMFluxWeights{}, false
	}
	if manifestTier != "" && stTier != "" && manifestTier != stTier {
		return localMFluxWeights{}, false
	}
	if dirTier != "" && stTier != "" && dirTier != stTier {
		return localMFluxWeights{}, false
	}

	establishedTier := manifestTier
	if establishedTier == "" {
		establishedTier = dirTier
	}
	if establishedTier == "" {
		establishedTier = stTier
	}
	// Decline unverified local weights whose quantization cannot be established
	// from the manifest, directory tier suffix, or safetensors metadata.
	if establishedTier == "" {
		return localMFluxWeights{}, false
	}
	info.QuantTier = establishedTier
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
