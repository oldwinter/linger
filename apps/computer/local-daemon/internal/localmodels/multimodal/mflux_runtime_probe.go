package multimodal

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type cachedMFluxProbe struct {
	binaryPath string
	modTimeNs  int64
	size       int64
	probedAt   time.Time
	probe      MFluxRuntimeProbe
}

func (a *MFluxAdapter) effectiveHostMemoryBytes() uint64 {
	if a == nil {
		return 0
	}
	if a.cfg.HostTotalMemoryBytes > 0 {
		return a.cfg.HostTotalMemoryBytes
	}
	if a.arbiter != nil {
		return a.arbiter.hostTotalMemoryBytes
	}
	return 0
}

func (a *MFluxAdapter) effectiveSafeBudgetAndPinned() (safeBudget, pinned uint64) {
	if a == nil {
		return 0, 0
	}
	if a.arbiter != nil {
		return a.arbiter.safeBudgetBytes, a.arbiter.pinnedBaselineBytes
	}
	if a.cfg.HostTotalMemoryBytes > 0 {
		return ComputeSafeMultimodalBudget(a.cfg.HostTotalMemoryBytes, 0), 0
	}
	return 0, 0
}

func (a *MFluxAdapter) probeRuntimeForBinary(ctx context.Context, binaryPath string) (MFluxRuntimeProbe, error) {
	if a == nil {
		return MFluxRuntimeProbe{Source: "unknown"}, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	timeout := a.cfg.ProbeTimeout
	if timeout <= 0 {
		timeout = defaultMFluxProbeTimeout
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	if a.cfg.RuntimeProbe != nil {
		return a.cfg.RuntimeProbe(probeCtx, binaryPath)
	}
	if strings.TrimSpace(binaryPath) == "" {
		return MFluxRuntimeProbe{Source: "unknown"}, nil
	}

	info, err := os.Stat(binaryPath)
	if err != nil || info.IsDir() || !info.Mode().IsRegular() {
		return MFluxRuntimeProbe{Source: "unknown"}, nil
	}
	modNs := info.ModTime().UnixNano()
	size := info.Size()
	now := a.now()

	a.probeMu.Lock()
	if a.probeCache != nil {
		if cached, ok := a.probeCache[binaryPath]; ok &&
			cached.modTimeNs == modNs &&
			cached.size == size &&
			now.Sub(cached.probedAt) < defaultMFluxProbeCacheTTL {
			probe := cached.probe
			a.probeMu.Unlock()
			return probe, nil
		}
	}
	a.probeMu.Unlock()

	probed := defaultProbeMFluxRuntime(probeCtx, binaryPath, a.extraPathDirs)
	a.probeMu.Lock()
	if a.probeCache == nil || len(a.probeCache) >= 32 {
		a.probeCache = make(map[string]cachedMFluxProbe, 8)
	}
	a.probeCache[binaryPath] = cachedMFluxProbe{
		binaryPath: binaryPath,
		modTimeNs:  modNs,
		size:       size,
		probedAt:   now,
		probe:      probed,
	}
	a.probeMu.Unlock()
	return probed, nil
}

func (a *MFluxAdapter) populateStatusFromProbes(st *MFluxStatus, presets []ImagePreset) (bool, map[string]bool) {
	presetAvail := make(map[string]bool, len(presets)+1)
	if a == nil {
		for _, p := range presets {
			presetAvail[p.ID] = false
			if p.SupportsEdit {
				presetAvail[p.ID+":edit"] = false
			}
		}
		floor := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, false)
		caps := buildMFluxRuntimeCapabilitiesForPolicy(floor, MFluxPolicyContext{}, nil, nil, nil)
		applyCapsToMFluxStatus(st, caps)
		return false, presetAvail
	}

	hostMem := a.effectiveHostMemoryBytes()
	safeBudget, pinnedBytes := a.effectiveSafeBudgetAndPinned()
	tracker := newAggregateMFluxFloorTracker()
	presetCaps := make(map[string]MFluxPresetCapability, len(presets)+1)
	installed := a.attachedBaseURL != ""

	if a.attachedBaseURL != "" {
		var probe MFluxRuntimeProbe
		if a.cfg.RuntimeProbe != nil {
			probe, _ = a.probeRuntimeForBinary(context.Background(), a.attachedBaseURL)
		} else {
			probe = MFluxRuntimeProbe{Source: "attached"}
		}
		floor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
		tracker.add(floor)
		for _, p := range presets {
			avail := floor.OK && presetSupportedByVersion(p, floor)
			presetAvail[p.ID] = avail
			policy := MFluxPolicyContext{
				HostTotalMemoryBytes:       hostMem,
				SafeBudgetBytes:            safeBudget,
				PinnedBaselineBytes:        pinnedBytes,
				MFluxVersion:               floor.MFluxVersion,
				MFluxV025Supported:         floor.MFluxV025Supported,
				AttachedMode:               true,
				AttachedQuantSupported:     probe.SupportsRequestQuantization,
				AttachedPrequantized:       probe.SupportsPrequantizedFastPath,
				AttachedConfirmedQuantTier: probe.ConfirmedQuantTier,
			}
			availBudget, hasBudget := effectiveAvailableImageBudget(policy)
			computeAttachedTier := func(isEdit bool) string {
				req := ImageGenerateRequest{
					Model:  p.ID,
					Prompt: "status",
					Width:  p.DefaultWidth,
					Height: p.DefaultHeight,
					Steps:  p.DefaultSteps,
				}
				if isEdit {
					req.ReferenceImageBytes = []byte{1}
				}
				plan, err := ResolveMFluxExecutionPlan(p, req, policy)
				if err != nil {
					return ""
				}
				if hasBudget && plan.EstimatedPeakBytes > availBudget {
					return ""
				}
				return plan.QuantTier
			}
			effTier := computeAttachedTier(false)
			presetCaps[p.ID] = buildPresetCapability(floor, true, avail && effTier != "", effTier, nil)
			if p.SupportsEdit {
				presetAvail[p.ID+":edit"] = avail
				editEffTier := computeAttachedTier(true)
				presetCaps[p.ID+":edit"] = buildPresetCapability(floor, true, avail && editEffTier != "", editEffTier, nil)
			}
		}
	} else {
		for _, p := range presets {
			genBin, genErr := a.ResolveBinaryForPreset(p.ID, false)
			if genErr == nil && strings.TrimSpace(genBin) != "" {
				installed = true
				probe, _ := a.probeRuntimeForBinary(context.Background(), genBin)
				pFloor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
				tracker.add(pFloor)
				avail := pFloor.OK && presetSupportedByVersion(p, pFloor)
				presetAvail[p.ID] = avail
				effTier, availTiers := a.effectiveStatusQuantForPreset(p, genBin, pFloor, hostMem, safeBudget, pinnedBytes, false)
				presetCaps[p.ID] = buildPresetCapability(pFloor, true, avail && effTier != "", effTier, availTiers)
			} else {
				presetAvail[p.ID] = false
			}
			if p.SupportsEdit {
				editBin, editErr := a.ResolveBinaryForPreset(p.ID, true)
				if editErr == nil && strings.TrimSpace(editBin) != "" {
					installed = true
					probe, _ := a.probeRuntimeForBinary(context.Background(), editBin)
					eFloor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
					tracker.add(eFloor)
					avail := eFloor.OK && presetSupportedByVersion(p, eFloor)
					presetAvail[p.ID+":edit"] = avail
					effTier, availTiers := a.effectiveStatusQuantForPreset(p, editBin, eFloor, hostMem, safeBudget, pinnedBytes, true)
					presetCaps[p.ID+":edit"] = buildPresetCapability(eFloor, true, avail && effTier != "", effTier, availTiers)
				} else {
					presetAvail[p.ID+":edit"] = false
				}
			}
		}
	}

	aggFloor, prequantPtr, pillowVulnPtr := tracker.finalize(a.cfg.RequireVerifiedSecurityFloor)
	caps := buildMFluxRuntimeCapabilitiesForPolicy(aggFloor, MFluxPolicyContext{
		HostTotalMemoryBytes: hostMem,
		SafeBudgetBytes:      safeBudget,
		PinnedBaselineBytes:  pinnedBytes,
		MFluxVersion:         aggFloor.MFluxVersion,
		MFluxV025Supported:   aggFloor.MFluxV025Supported,
		AttachedMode:         a.attachedBaseURL != "",
	}, prequantPtr, pillowVulnPtr, presetCaps)
	if !installed {
		caps.SecurityFloorOK = nil
	}
	applyCapsToMFluxStatus(st, caps)
	return installed, presetAvail
}

func managedLocalWeightsMap(weights []localMFluxWeights) map[string]string {
	if len(weights) == 0 {
		return nil
	}
	out := make(map[string]string, len(weights))
	for _, w := range weights {
		if _, dup := out[w.QuantTier]; !dup {
			out[w.QuantTier] = w.RepoID
		}
	}
	return out
}

func (a *MFluxAdapter) effectiveStatusQuantForPreset(
	preset ImagePreset,
	resolvedBin string,
	floor MFluxSecurityFloorStatus,
	hostMem, safeBudget, pinnedBytes uint64,
	isEdit bool,
) (effectiveTier string, installedTiers []string) {
	managed := a.resolveAllLocalModelWeights(preset)
	basePolicy := MFluxPolicyContext{
		HostTotalMemoryBytes: hostMem,
		SafeBudgetBytes:      safeBudget,
		PinnedBaselineBytes:  pinnedBytes,
		MFluxVersion:         floor.MFluxVersion,
		MFluxV025Supported:   floor.MFluxV025Supported,
		ManagedLocalWeights:  managedLocalWeightsMap(managed),
	}
	sampleReq := ImageGenerateRequest{
		Model:  preset.ID,
		Prompt: "status",
		Width:  preset.DefaultWidth,
		Height: preset.DefaultHeight,
		Steps:  preset.DefaultSteps,
	}
	if isEdit {
		sampleReq.ReferenceImageBytes = []byte{1}
	}
	cliEnv := buildTrackedMultimodalCLIEnv(os.Environ(), a.cfg.Env, resolvedBin, a.extraPathDirs)
	hfHubCache := resolveHFHubCacheDir(cliEnv)
	artifacts := a.discoverOfflineArtifacts(preset, basePolicy, hfHubCache, airgap.Enabled())
	if len(artifacts) > 0 {
		installedTiers = make([]string, 0, len(artifacts))
		for _, art := range artifacts {
			if !slices.Contains(installedTiers, art.QuantTier) {
				installedTiers = append(installedTiers, art.QuantTier)
			}
		}
	}
	plan, err := ResolveMFluxExecutionPlan(preset, sampleReq, basePolicy)
	if err != nil {
		return "", installedTiers
	}
	_, resolvedPlan, resolveErr := a.resolveOfflineArtifactForPlan(preset, sampleReq, basePolicy, plan, floor, hfHubCache)
	if resolveErr != nil {
		return "", installedTiers
	}
	if availBudget, hasBudget := effectiveAvailableImageBudget(basePolicy); hasBudget && resolvedPlan.EstimatedPeakBytes > availBudget {
		return "", installedTiers
	}
	return resolvedPlan.QuantTier, installedTiers
}

func applyCapsToMFluxStatus(st *MFluxStatus, caps MFluxRuntimeCapabilities) {
	st.MFluxVersion = caps.MFluxVersion
	st.PythonVersion = caps.PythonVersion
	st.PillowVersion = caps.PillowVersion
	st.PillowVulnerable = caps.PillowVulnerable
	st.SecurityFloorOK = caps.SecurityFloorOK
	st.SecurityAdvisories = caps.SecurityAdvisories
	st.SecurityRemediation = caps.SecurityRemediation
	st.PrequantizedSupported = caps.PrequantizedSupported
	st.RecommendedQuantTier = caps.RecommendedQuantTier
	st.Capabilities = &caps
}

type offlineMFluxArtifact struct {
	Path      string
	QuantTier string
	RepoID    string
	IsManaged bool
}

type resolvedMFluxExecution struct {
	binaryPath     string
	localModelPath string
	hfHubCache     string
	plan           MFluxExecutionPlan
}

func (a *MFluxAdapter) discoverOfflineArtifacts(
	preset ImagePreset,
	policy MFluxPolicyContext,
	hfHubCache string,
	airgapOnly bool,
) []offlineMFluxArtifact {
	managed := a.resolveAllLocalModelWeights(preset)
	out := make([]offlineMFluxArtifact, 0, len(managed)+len(quantClampDescendingOrder))
	seenManagedTier := make(map[string]struct{}, len(managed))
	for _, w := range managed {
		seenManagedTier[w.QuantTier] = struct{}{}
		out = append(out, offlineMFluxArtifact{
			Path:      w.Path,
			QuantTier: w.QuantTier,
			RepoID:    w.RepoID,
			IsManaged: true,
		})
	}
	if !airgapOnly && strings.TrimSpace(hfHubCache) != "" {
		for _, tier := range quantClampDescendingOrder {
			if _, ok := seenManagedTier[tier]; ok {
				continue
			}
			repoID, _ := ResolvePreQuantizedRepoID(preset, tier, policy.MFluxV025Supported)
			if repoID == "" {
				continue
			}
			if _, ok := resolveCachedHFRepoSnapshot(hfHubCache, preset, repoID); ok {
				out = append(out, offlineMFluxArtifact{
					QuantTier: tier,
					RepoID:    repoID,
					IsManaged: false,
				})
			}
		}
	}
	return out
}

func rankOfflineFallbackCandidates(artifacts []offlineMFluxArtifact, idealTier string) []offlineMFluxArtifact {
	idealRank := quantTierRank(idealTier)
	var atOrBelow []offlineMFluxArtifact
	var above []offlineMFluxArtifact
	for _, art := range artifacts {
		if quantTierRank(art.QuantTier) <= idealRank {
			atOrBelow = append(atOrBelow, art)
		} else {
			above = append(above, art)
		}
	}
	// Prefer highest-quality tier <= idealTier (managed weights ahead of Hub
	// cache at the same tier), then fall back to lightest fitting tier > ideal.
	slices.SortFunc(atOrBelow, func(a, b offlineMFluxArtifact) int {
		if ra, rb := quantTierRank(a.QuantTier), quantTierRank(b.QuantTier); ra != rb {
			return rb - ra
		}
		if a.IsManaged != b.IsManaged {
			if a.IsManaged {
				return -1
			}
			return 1
		}
		return 0
	})
	slices.SortFunc(above, func(a, b offlineMFluxArtifact) int {
		if ra, rb := quantTierRank(a.QuantTier), quantTierRank(b.QuantTier); ra != rb {
			return ra - rb
		}
		if a.IsManaged != b.IsManaged {
			if a.IsManaged {
				return -1
			}
			return 1
		}
		return 0
	})
	return append(atOrBelow, above...)
}

func (a *MFluxAdapter) resolveOfflineArtifactForPlan(
	preset ImagePreset,
	normalized ImageGenerateRequest,
	basePolicy MFluxPolicyContext,
	plan MFluxExecutionPlan,
	floor MFluxSecurityFloorStatus,
	hfHubCache string,
) (localModelPath string, finalPlan MFluxExecutionPlan, err error) {
	airgapOn := airgap.Enabled()

	// 1. Direct match in managed local weights for the planned quantization tier.
	if localW, ok := a.resolveLocalModelWeightsForTier(preset, plan.QuantTier); ok {
		boundPolicy := basePolicy
		boundPolicy.HasLocalWeights = true
		boundPolicy.LocalWeightsRepoID = localW.RepoID
		boundReq := normalized
		boundReq.Quantization = localW.QuantTier
		boundPlan, berr := ResolveMFluxExecutionPlan(preset, boundReq, boundPolicy)
		if berr != nil {
			return "", MFluxExecutionPlan{}, berr
		}
		boundPlan.RequestedQuantTier = plan.RequestedQuantTier
		boundPlan.QuantClamped = plan.QuantClamped
		boundPlan.QuantWarning = plan.QuantWarning
		return localW.Path, boundPlan, nil
	}

	// 2. Direct match in local Hugging Face Hub cache (when airgap is disabled).
	if !airgapOn && plan.ResolvedRepoID != "" {
		if _, ok := resolveCachedHFRepoSnapshot(hfHubCache, preset, plan.ResolvedRepoID); ok {
			return "", plan, nil
		}
	}

	// One-shot mflux children always run with HF_HUB_OFFLINE=1. Enforce offline
	// admission whenever managed weights, a verified mflux runtime, an explicit
	// Hub/XDG cache path, or airgap is active; unverified non-Python mock test
	// binaries with no ModelBaseDir/HF cache retain legacy test passthrough.
	enforceOffline := airgapOn ||
		strings.TrimSpace(a.cfg.ModelBaseDir) != "" ||
		floor.Verified ||
		hasExplicitHFCacheEnv(a.cfg.Env)
	if !enforceOffline {
		return "", plan, nil
	}

	// 3. Automatic requests prefer the best available fitting local artifact,
	//    recompute the lease for that tier, and disclose the change.
	if normalized.Quantization == "" {
		availBudget, hasBudget := effectiveAvailableImageBudget(basePolicy)
		candidates := rankOfflineFallbackCandidates(
			a.discoverOfflineArtifacts(preset, basePolicy, hfHubCache, airgapOn),
			plan.QuantTier,
		)
		for _, cand := range candidates {
			fbPolicy := basePolicy
			if cand.IsManaged {
				fbPolicy.HasLocalWeights = true
				fbPolicy.LocalWeightsRepoID = cand.RepoID
			}
			fbReq := normalized
			fbReq.Quantization = cand.QuantTier
			fbPlan, fberr := ResolveMFluxExecutionPlan(preset, fbReq, fbPolicy)
			if fberr != nil || fbPlan.QuantTier != cand.QuantTier {
				continue
			}
			if hasBudget && fbPlan.EstimatedPeakBytes > availBudget {
				continue
			}
			fbPlan.RequestedQuantTier = ""
			fbPlan.QuantClamped = true
			switch {
			case airgapOn:
				fbPlan.QuantWarning = fmt.Sprintf(
					"offline airgap fallback: using locally installed %s weights for %s instead of %s",
					cand.QuantTier, preset.ID, plan.QuantTier,
				)
			case cand.IsManaged:
				fbPlan.QuantWarning = fmt.Sprintf(
					"offline local-weights fallback: using locally installed %s weights for %s instead of uncached %s",
					cand.QuantTier, preset.ID, plan.QuantTier,
				)
			default:
				fbPlan.QuantWarning = fmt.Sprintf(
					"offline cache fallback: using cached %s repository for %s instead of uncached %s",
					cand.QuantTier, preset.ID, plan.QuantTier,
				)
			}
			return cand.Path, fbPlan, nil
		}
	}

	// 4. Explicit unavailable tier or no fitting offline artifact: fail before
	//    MemoryArbiter.Acquire so resident LLMs are never evicted.
	if airgapOn {
		airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "image_inference_weight_fetch", "huggingface.co")
		if normalized.Quantization != "" && plan.QuantClamped && plan.QuantTier != normalized.Quantization {
			return "", MFluxExecutionPlan{}, fmt.Errorf(
				"%w: %s: requested %s weights (clamped to %s for safe memory budget) for %s are not installed locally",
				ErrMFluxSidecarFailed, airgap.ErrorCodeBlocked, normalized.Quantization, plan.QuantTier, preset.ID,
			)
		}
		return "", MFluxExecutionPlan{}, fmt.Errorf(
			"%w: %s: local %s weights for %s are not installed locally",
			ErrMFluxSidecarFailed, airgap.ErrorCodeBlocked, plan.QuantTier, preset.ID,
		)
	}
	if normalized.Quantization != "" {
		if plan.QuantClamped && plan.QuantTier != normalized.Quantization {
			return "", MFluxExecutionPlan{}, fmt.Errorf(
				"%w: requested %s weights (clamped to %s for safe memory budget) for %s are not installed or cached locally (one-shot mflux runs offline with HF_HUB_OFFLINE=1); install %s weights or retry with quantization=auto",
				ErrMFluxLocalWeightsUnavailable, normalized.Quantization, plan.QuantTier, preset.ID, plan.QuantTier,
			)
		}
		return "", MFluxExecutionPlan{}, fmt.Errorf(
			"%w: requested %s weights for %s are not installed or cached locally (one-shot mflux runs offline with HF_HUB_OFFLINE=1); install %s weights or retry with quantization=auto",
			ErrMFluxLocalWeightsUnavailable, normalized.Quantization, preset.ID, normalized.Quantization,
		)
	}
	return "", MFluxExecutionPlan{}, fmt.Errorf(
		"%w: no fitting offline local or cached weights are available for %s (planned tier %s; one-shot mflux runs with HF_HUB_OFFLINE=1); install %s weights before retrying",
		ErrMFluxLocalWeightsUnavailable, preset.ID, plan.QuantTier, preset.ID,
	)
}

func (a *MFluxAdapter) preflightGeneratePlan(
	ctx context.Context,
	preset ImagePreset,
	normalized ImageGenerateRequest,
	isEdit bool,
) (resolvedMFluxExecution, error) {
	var resolvedBin string
	var probe MFluxRuntimeProbe
	var floor MFluxSecurityFloorStatus
	if a.attachedBaseURL == "" {
		var err error
		resolvedBin, err = a.ResolveBinaryForPreset(preset.ID, isEdit)
		if err != nil {
			return resolvedMFluxExecution{}, err
		}
		var probeErr error
		probe, probeErr = a.probeRuntimeForBinary(ctx, resolvedBin)
		if probeErr != nil && a.cfg.RequireVerifiedSecurityFloor {
			return resolvedMFluxExecution{}, EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, true).SecurityFloorError()
		}
		floor = EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
	} else {
		probe = MFluxRuntimeProbe{Source: "attached"}
		if a.cfg.RuntimeProbe != nil {
			var probeErr error
			probe, probeErr = a.probeRuntimeForBinary(ctx, a.attachedBaseURL)
			if probeErr != nil && a.cfg.RequireVerifiedSecurityFloor {
				return resolvedMFluxExecution{}, EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, true).SecurityFloorError()
			}
		}
		floor = EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
	}
	if floorErr := floor.SecurityFloorError(); floorErr != nil {
		return resolvedMFluxExecution{}, floorErr
	}
	if !presetSupportedByVersion(preset, floor) {
		return resolvedMFluxExecution{}, fmt.Errorf(
			"%w: preset %s requires mflux >= %s (detected %s)",
			ErrMFluxVersionUnsupported, preset.ID, preset.MinMFluxVersion, floor.MFluxVersion,
		)
	}

	hostMem := a.effectiveHostMemoryBytes()
	safeBudget, pinnedBytes := a.effectiveSafeBudgetAndPinned()
	basePolicy := MFluxPolicyContext{
		HostTotalMemoryBytes:       hostMem,
		SafeBudgetBytes:            safeBudget,
		PinnedBaselineBytes:        pinnedBytes,
		MFluxVersion:               floor.MFluxVersion,
		MFluxV025Supported:         floor.MFluxV025Supported,
		AttachedMode:               a.attachedBaseURL != "",
		AttachedQuantSupported:     a.attachedBaseURL != "" && probe.SupportsRequestQuantization,
		AttachedPrequantized:       a.attachedBaseURL != "" && probe.SupportsPrequantizedFastPath,
		AttachedConfirmedQuantTier: probe.ConfirmedQuantTier,
	}
	if a.attachedBaseURL == "" {
		basePolicy.ManagedLocalWeights = managedLocalWeightsMap(a.resolveAllLocalModelWeights(preset))
	}
	plan, err := ResolveMFluxExecutionPlan(preset, normalized, basePolicy)
	if err != nil {
		return resolvedMFluxExecution{}, err
	}
	if a.attachedBaseURL != "" {
		return resolvedMFluxExecution{plan: plan}, nil
	}

	cliEnv := buildTrackedMultimodalCLIEnv(os.Environ(), a.cfg.Env, resolvedBin, a.extraPathDirs)
	hfHubCache := resolveHFHubCacheDir(cliEnv)
	localModelPath, plan, err := a.resolveOfflineArtifactForPlan(preset, normalized, basePolicy, plan, floor, hfHubCache)
	if err != nil {
		return resolvedMFluxExecution{}, err
	}
	return resolvedMFluxExecution{
		binaryPath:     resolvedBin,
		localModelPath: localModelPath,
		hfHubCache:     hfHubCache,
		plan:           plan,
	}, nil
}

func envValueFromSlice(env []string, key string) string {
	val := ""
	for _, entry := range env {
		k, v, ok := strings.Cut(entry, "=")
		if ok && strings.EqualFold(strings.TrimSpace(k), key) {
			val = strings.TrimSpace(v)
		}
	}
	return val
}

func hasExplicitHFCacheEnv(env []string) bool {
	for _, key := range []string{"HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE", "HF_HOME", "XDG_CACHE_HOME"} {
		if envValueFromSlice(env, key) != "" {
			return true
		}
	}
	return false
}

func expandEnvHomeTilde(raw, home string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || home == "" {
		return trimmed
	}
	if trimmed == "~" {
		return filepath.Clean(home)
	}
	if strings.HasPrefix(trimmed, "~/") || strings.HasPrefix(trimmed, `~\`) {
		return filepath.Join(home, trimmed[2:])
	}
	return trimmed
}

// resolveHFHubCacheDir mirrors huggingface_hub constants.py precedence:
// HF_HUB_CACHE > HUGGINGFACE_HUB_CACHE > HF_HOME/hub >
// XDG_CACHE_HOME/huggingface/hub > HOME/.cache/huggingface/hub.
func resolveHFHubCacheDir(cliEnv []string) string {
	home := envValueFromSlice(cliEnv, "HOME")
	if home == "" {
		home = envValueFromSlice(cliEnv, "USERPROFILE")
	}
	if v := expandEnvHomeTilde(envValueFromSlice(cliEnv, "HF_HUB_CACHE"), home); v != "" {
		return filepath.Clean(v)
	}
	if v := expandEnvHomeTilde(envValueFromSlice(cliEnv, "HUGGINGFACE_HUB_CACHE"), home); v != "" {
		return filepath.Clean(v)
	}
	if hfHome := expandEnvHomeTilde(envValueFromSlice(cliEnv, "HF_HOME"), home); hfHome != "" {
		return filepath.Join(filepath.Clean(hfHome), "hub")
	}
	if xdg := expandEnvHomeTilde(envValueFromSlice(cliEnv, "XDG_CACHE_HOME"), home); xdg != "" {
		return filepath.Join(filepath.Clean(xdg), "huggingface", "hub")
	}
	if home != "" {
		return filepath.Join(filepath.Clean(home), ".cache", "huggingface", "hub")
	}
	return ""
}

func withPinnedHFHubCacheEnv(env []string, hfHubCache string) []string {
	cleanCache := strings.TrimSpace(hfHubCache)
	if cleanCache == "" {
		return env
	}
	cleanCache = filepath.Clean(cleanCache)
	out := make([]string, 0, len(env)+1)
	for _, entry := range env {
		key, _, ok := strings.Cut(entry, "=")
		if ok {
			upper := strings.ToUpper(strings.TrimSpace(key))
			if upper == "HF_HUB_CACHE" || upper == "HUGGINGFACE_HUB_CACHE" {
				continue
			}
		}
		out = append(out, entry)
	}
	return append(out, "HF_HUB_CACHE="+cleanCache)
}

func pinnedMFluxModelRevision(repoID string) string {
	switch strings.TrimSpace(repoID) {
	case "black-forest-labs/FLUX.2-klein-4B":
		return "e7b7dc27f91deacad38e78976d1f2b499d76a294"
	case "Tongyi-MAI/Z-Image-Turbo":
		return "f332072aa78be7aecdf3ee76d5c247082da564a6"
	default:
		return ""
	}
}

func requiredMFluxComponentSubdirs(_ ImagePreset) []string {
	return []string{"vae", "transformer", "text_encoder"}
}

func isCompleteHFHubSnapshot(root *os.Root, snapPrefix string, requiredSubdirs []string) bool {
	snapFile, err := root.Open(filepath.FromSlash(snapPrefix))
	if err != nil {
		return false
	}
	topEntries, err := snapFile.ReadDir(128)
	_ = snapFile.Close()
	if err != nil {
		return false
	}
	for _, entry := range topEntries {
		lower := strings.ToLower(entry.Name())
		if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".incomplete") {
			return false
		}
	}
	isRegularNonEmpty := func(rel string) bool {
		info, statErr := root.Stat(filepath.FromSlash(rel))
		return statErr == nil && info.Mode().IsRegular() && info.Size() > 0
	}
	for _, sub := range requiredSubdirs {
		subRel := snapPrefix + "/" + sub
		st, statErr := root.Stat(filepath.FromSlash(subRel))
		if statErr != nil || !st.IsDir() {
			return false
		}
		d, openErr := root.Open(filepath.FromSlash(subRel))
		if openErr != nil {
			return false
		}
		entries, readErr := d.ReadDir(256)
		_ = d.Close()
		if readErr != nil {
			return false
		}
		hasSafetensors := false
		var indexFiles []string
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			name := entry.Name()
			lower := strings.ToLower(name)
			if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".incomplete") {
				return false
			}
			if strings.HasSuffix(lower, ".safetensors.index.json") {
				indexFiles = append(indexFiles, name)
				continue
			}
			if strings.HasSuffix(lower, ".safetensors") && isRegularNonEmpty(subRel+"/"+name) {
				hasSafetensors = true
			}
		}
		if !hasSafetensors {
			return false
		}
		for _, idxName := range indexFiles {
			shards, ok := readIndexedShardsFromRoot(root, subRel, idxName)
			if !ok {
				return false
			}
			for _, shard := range shards {
				if !isRegularNonEmpty(subRel + "/" + shard) {
					return false
				}
			}
		}
	}
	return true
}

// resolveCachedHFRepoSnapshot mirrors mflux PathResolution._find_complete_cached_snapshot
// under *os.Root confinement: pinned repos require their exact pinned commit;
// unpinned repos inspect snapshots newest-first and validate the first
// structurally complete snapshot for components, indexed shards, and precision.
func resolveCachedHFRepoSnapshot(hfHubCacheDir string, preset ImagePreset, repoID string) (string, bool) {
	if strings.TrimSpace(hfHubCacheDir) == "" || !IsSafeHFRepoID(repoID) {
		return "", false
	}
	expectedTier, repoUnsupported := classifyMFluxQuantTierFromRepoID(repoID, preset)
	if repoUnsupported {
		return "", false
	}
	owner, name, ok := strings.Cut(strings.TrimSpace(repoID), "/")
	if !ok {
		return "", false
	}
	repoDir := filepath.Join(filepath.Clean(hfHubCacheDir), "models--"+owner+"--"+name)
	root, err := os.OpenRoot(repoDir)
	if err != nil {
		return "", false
	}
	defer func() { _ = root.Close() }()
	if st, statErr := root.Stat("snapshots"); statErr != nil || !st.IsDir() {
		return "", false
	}
	var revisions []string
	if pinned := pinnedMFluxModelRevision(repoID); pinned != "" {
		revisions = []string{pinned}
	} else {
		snapDir, dirErr := root.Open("snapshots")
		if dirErr != nil {
			return "", false
		}
		entries, _ := snapDir.ReadDir(64)
		_ = snapDir.Close()
		type datedRev struct {
			name  string
			mtime int64
		}
		dated := make([]datedRev, 0, len(entries))
		for _, entry := range entries {
			revName := strings.TrimSpace(entry.Name())
			if revName == "" || strings.ContainsAny(revName, "/\\\x00") || revName == "." || revName == ".." {
				continue
			}
			info, statErr := root.Stat("snapshots/" + revName)
			if statErr != nil || !info.IsDir() {
				continue
			}
			dated = append(dated, datedRev{name: revName, mtime: info.ModTime().UnixNano()})
		}
		slices.SortFunc(dated, func(a, b datedRev) int {
			if a.mtime != b.mtime {
				if a.mtime > b.mtime {
					return -1
				}
				return 1
			}
			return strings.Compare(b.name, a.name)
		})
		revisions = make([]string, 0, len(dated))
		for _, d := range dated {
			revisions = append(revisions, d.name)
		}
	}
	requiredSubdirs := requiredMFluxComponentSubdirs(preset)
	for _, rev := range revisions {
		snapPrefix := "snapshots/" + rev
		if !isCompleteHFHubSnapshot(root, snapPrefix, requiredSubdirs) {
			continue
		}
		stTier, stUnsupported := inspectSafetensorsQuantInRoot(root, snapPrefix)
		if stUnsupported || (stTier != "" && expectedTier != "" && stTier != expectedTier) || (stTier == "" && expectedTier == "") {
			return "", false
		}
		return filepath.Join(repoDir, "snapshots", rev), true
	}
	return "", false
}

func hasCachedHFRepoSnapshot(hfHubCacheDir, repoID string) bool {
	preset, _ := LookupImagePreset(PresetFlux2Klein4BID)
	for _, p := range BuiltinImagePresets() {
		if strings.EqualFold(strings.TrimSpace(repoID), strings.TrimSpace(p.UpstreamRepoID)) {
			preset = p
			break
		}
	}
	_, ok := resolveCachedHFRepoSnapshot(hfHubCacheDir, preset, repoID)
	return ok
}

const mfluxRuntimeProbePythonSnippet = `import importlib.metadata as m, json, platform
def ver(name):
    try:
        return m.version(name)
    except Exception:
        return ""
print(json.dumps({"python": platform.python_version(), "mflux": ver("mflux"), "pillow": ver("pillow") or ver("Pillow")}))`

func defaultProbeMFluxRuntime(ctx context.Context, binaryPath string, extraPathDirs []string) MFluxRuntimeProbe {
	// 1. Fast path: inspect managed .installed.json via *os.Root confinement.
	manifestProbe, hasManifest := readManagedMFluxManifestProbe(binaryPath)
	if hasManifest && manifestProbe.MFluxVersion != "" && manifestProbe.PythonVersion != "" && manifestProbe.PillowVersion != "" {
		return manifestProbe
	}

	// 2. Inspect script shebang (never executes compiled Go test binaries or /bin/sh stubs).
	pythonExe := discoverPythonForMFluxScript(binaryPath, extraPathDirs)
	if pythonExe == "" {
		if hasManifest {
			return manifestProbe
		}
		return MFluxRuntimeProbe{Source: "unknown"}
	}

	cmd := exec.CommandContext(ctx, pythonExe, "-P", "-s", "-c", mfluxRuntimeProbePythonSnippet)
	cmd.WaitDelay = defaultMultimodalPipeWaitDelay
	cmd.Env = buildIsolatedCLIEnv(os.Environ(), []string{
		"PYTHONNOUSERSITE=1",
		"PYTHONDONTWRITEBYTECODE=1",
		"PYTHONUTF8=1",
		"PYTHONIOENCODING=utf-8",
	}, pythonExe, extraPathDirs)
	outLimit := &boundedOutputBuffer{limit: maxMFluxProbeStdoutBytes}
	cmd.Stdout = outLimit
	cmd.Stderr = io.Discard
	process.Prepare(cmd)
	if err := process.Start(cmd); err != nil {
		if hasManifest {
			return manifestProbe
		}
		return MFluxRuntimeProbe{Source: "unknown"}
	}
	waitErr := process.Wait(cmd)
	process.Release(cmd)
	if waitErr != nil {
		if hasManifest {
			return manifestProbe
		}
		return MFluxRuntimeProbe{Source: "unknown"}
	}

	var payload struct {
		Python string `json:"python"`
		MFlux  string `json:"mflux"`
		Pillow string `json:"pillow"`
	}
	if err := json.Unmarshal(bytes.TrimSpace([]byte(outLimit.String())), &payload); err != nil {
		if hasManifest {
			return manifestProbe
		}
		return MFluxRuntimeProbe{Source: "unknown"}
	}
	return MFluxRuntimeProbe{
		MFluxVersion:  strings.TrimSpace(payload.MFlux),
		PythonVersion: strings.TrimSpace(payload.Python),
		PillowVersion: strings.TrimSpace(payload.Pillow),
		Source:        "venv_python",
	}
}
