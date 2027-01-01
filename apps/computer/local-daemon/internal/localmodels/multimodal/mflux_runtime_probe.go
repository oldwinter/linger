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
	"runtime"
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
				HostTotalMemoryBytes:   hostMem,
				SafeBudgetBytes:        safeBudget,
				PinnedBaselineBytes:    pinnedBytes,
				MFluxVersion:           floor.MFluxVersion,
				MFluxV025Supported:     floor.MFluxV025Supported,
				AttachedMode:           true,
				AttachedQuantSupported: probe.SupportsRequestQuantization,
				AttachedPrequantized:   probe.SupportsPrequantizedFastPath,
			}
			effTier := ""
			if plan, err := ResolveMFluxExecutionPlan(p, ImageGenerateRequest{
				Model:  p.ID,
				Prompt: "status",
				Width:  p.DefaultWidth,
				Height: p.DefaultHeight,
				Steps:  p.DefaultSteps,
			}, policy); err == nil {
				effTier = plan.QuantTier
			}
			presetCaps[p.ID] = buildPresetCapability(floor, effTier, nil)
			if p.SupportsEdit {
				presetAvail[p.ID+":edit"] = avail
				presetCaps[p.ID+":edit"] = buildPresetCapability(floor, effTier, nil)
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
				presetAvail[p.ID] = pFloor.OK && presetSupportedByVersion(p, pFloor)
				effTier, availTiers := a.effectiveStatusQuantForPreset(p, genBin, pFloor, hostMem, safeBudget, pinnedBytes)
				presetCaps[p.ID] = buildPresetCapability(pFloor, effTier, availTiers)
			} else {
				presetAvail[p.ID] = false
			}
			if p.SupportsEdit {
				editBin, editErr := a.ResolveBinaryForPreset(p.ID, true)
				if editErr == nil && strings.TrimSpace(editBin) != "" {
					probe, _ := a.probeRuntimeForBinary(context.Background(), editBin)
					eFloor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
					tracker.add(eFloor)
					presetAvail[p.ID+":edit"] = eFloor.OK && presetSupportedByVersion(p, eFloor)
					effTier, availTiers := a.effectiveStatusQuantForPreset(p, editBin, eFloor, hostMem, safeBudget, pinnedBytes)
					presetCaps[p.ID+":edit"] = buildPresetCapability(eFloor, effTier, availTiers)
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
	applyCapsToMFluxStatus(st, caps)
	return installed, presetAvail
}

func (a *MFluxAdapter) effectiveStatusQuantForPreset(
	preset ImagePreset,
	resolvedBin string,
	floor MFluxSecurityFloorStatus,
	hostMem, safeBudget, pinnedBytes uint64,
) (effectiveTier string, installedTiers []string) {
	basePolicy := MFluxPolicyContext{
		HostTotalMemoryBytes: hostMem,
		SafeBudgetBytes:      safeBudget,
		PinnedBaselineBytes:  pinnedBytes,
		MFluxVersion:         floor.MFluxVersion,
		MFluxV025Supported:   floor.MFluxV025Supported,
	}
	sampleReq := ImageGenerateRequest{
		Model:  preset.ID,
		Prompt: "status",
		Width:  preset.DefaultWidth,
		Height: preset.DefaultHeight,
		Steps:  preset.DefaultSteps,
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
			if hasCachedHFRepoSnapshot(hfHubCache, repoID) {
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
	if !airgapOn && plan.ResolvedRepoID != "" && hasCachedHFRepoSnapshot(hfHubCache, plan.ResolvedRepoID) {
		return "", plan, nil
	}

	// One-shot mflux children always run with HF_HUB_OFFLINE=1. Enforce offline
	// admission whenever managed weights, a verified mflux runtime, an explicit
	// Hub cache path, or airgap is active; unverified non-Python mock test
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
		return "", MFluxExecutionPlan{}, fmt.Errorf(
			"%w: %s: local %s weights for %s are not installed locally",
			ErrMFluxSidecarFailed, airgap.ErrorCodeBlocked, plan.QuantTier, preset.ID,
		)
	}
	if normalized.Quantization != "" {
		return "", MFluxExecutionPlan{}, fmt.Errorf(
			"%w: requested %s weights for %s are not installed or cached locally (one-shot mflux runs offline with HF_HUB_OFFLINE=1); install %s weights or retry with quantization=auto",
			ErrMFluxLocalWeightsUnavailable, plan.QuantTier, preset.ID, plan.QuantTier,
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
) (resolvedBin string, localModelPath string, plan MFluxExecutionPlan, err error) {
	var probe MFluxRuntimeProbe
	var floor MFluxSecurityFloorStatus
	if a.attachedBaseURL == "" {
		resolvedBin, err = a.ResolveBinaryForPreset(preset.ID, isEdit)
		if err != nil {
			return "", "", MFluxExecutionPlan{}, err
		}
		var probeErr error
		probe, probeErr = a.probeRuntimeForBinary(ctx, resolvedBin)
		if probeErr != nil && a.cfg.RequireVerifiedSecurityFloor {
			return "", "", MFluxExecutionPlan{}, EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, true).SecurityFloorError()
		}
		floor = EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
	} else {
		probe = MFluxRuntimeProbe{Source: "attached"}
		if a.cfg.RuntimeProbe != nil {
			var probeErr error
			probe, probeErr = a.probeRuntimeForBinary(ctx, a.attachedBaseURL)
			if probeErr != nil && a.cfg.RequireVerifiedSecurityFloor {
				return "", "", MFluxExecutionPlan{}, EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, true).SecurityFloorError()
			}
		}
		floor = EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
	}
	if floorErr := floor.SecurityFloorError(); floorErr != nil {
		return "", "", MFluxExecutionPlan{}, floorErr
	}
	if !presetSupportedByVersion(preset, floor) {
		return "", "", MFluxExecutionPlan{}, fmt.Errorf(
			"%w: preset %s requires mflux >= %s (detected %s)",
			ErrMFluxVersionUnsupported, preset.ID, preset.MinMFluxVersion, floor.MFluxVersion,
		)
	}

	hostMem := a.effectiveHostMemoryBytes()
	safeBudget, pinnedBytes := a.effectiveSafeBudgetAndPinned()
	basePolicy := MFluxPolicyContext{
		HostTotalMemoryBytes:   hostMem,
		SafeBudgetBytes:        safeBudget,
		PinnedBaselineBytes:    pinnedBytes,
		MFluxVersion:           floor.MFluxVersion,
		MFluxV025Supported:     floor.MFluxV025Supported,
		AttachedMode:           a.attachedBaseURL != "",
		AttachedQuantSupported: a.attachedBaseURL != "" && probe.SupportsRequestQuantization,
		AttachedPrequantized:   a.attachedBaseURL != "" && probe.SupportsPrequantizedFastPath,
	}
	plan, err = ResolveMFluxExecutionPlan(preset, normalized, basePolicy)
	if err != nil {
		return "", "", MFluxExecutionPlan{}, err
	}
	if a.attachedBaseURL != "" {
		return "", "", plan, nil
	}

	cliEnv := buildTrackedMultimodalCLIEnv(os.Environ(), a.cfg.Env, resolvedBin, a.extraPathDirs)
	hfHubCache := resolveHFHubCacheDir(cliEnv)
	localModelPath, plan, err = a.resolveOfflineArtifactForPlan(preset, normalized, basePolicy, plan, floor, hfHubCache)
	if err != nil {
		return "", "", MFluxExecutionPlan{}, err
	}
	return resolvedBin, localModelPath, plan, nil
}

func envValueFromSlice(env []string, key string) string {
	for _, entry := range env {
		k, v, ok := strings.Cut(entry, "=")
		if ok && strings.EqualFold(strings.TrimSpace(k), key) {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func hasExplicitHFCacheEnv(env []string) bool {
	for _, key := range []string{"HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE", "HF_HOME"} {
		if envValueFromSlice(env, key) != "" {
			return true
		}
	}
	return false
}

func resolveHFHubCacheDir(cliEnv []string) string {
	if v := envValueFromSlice(cliEnv, "HF_HUB_CACHE"); v != "" {
		return v
	}
	if v := envValueFromSlice(cliEnv, "HUGGINGFACE_HUB_CACHE"); v != "" {
		return v
	}
	if hfHome := envValueFromSlice(cliEnv, "HF_HOME"); hfHome != "" {
		return filepath.Join(hfHome, "hub")
	}
	home := envValueFromSlice(cliEnv, "HOME")
	if home == "" {
		home = envValueFromSlice(cliEnv, "USERPROFILE")
	}
	if home != "" {
		return filepath.Join(home, ".cache", "huggingface", "hub")
	}
	return ""
}

// hasCachedHFRepoSnapshot reports whether hfHubCacheDir contains a populated,
// repo-confined Hugging Face Hub snapshot for repoID. Standard Hub snapshot
// symlinks into ../../blobs/<sha> are permitted strictly inside the repository
// cache root via *os.Root confinement; symlinks escaping the repository root
// are rejected by os.Root.
func hasCachedHFRepoSnapshot(hfHubCacheDir, repoID string) bool {
	if strings.TrimSpace(hfHubCacheDir) == "" || !IsSafeHFRepoID(repoID) {
		return false
	}
	owner, name, ok := strings.Cut(strings.TrimSpace(repoID), "/")
	if !ok {
		return false
	}
	repoDir := filepath.Join(filepath.Clean(hfHubCacheDir), "models--"+owner+"--"+name)
	root, err := os.OpenRoot(repoDir)
	if err != nil {
		return false
	}
	defer func() { _ = root.Close() }()

	if st, statErr := root.Stat("snapshots"); statErr != nil || !st.IsDir() {
		return false
	}

	revisions := make([]string, 0, 8)
	seen := make(map[string]struct{}, 8)
	addRev := func(rev string) {
		trimmed := strings.TrimSpace(rev)
		if trimmed == "" || strings.ContainsAny(trimmed, "/\\\x00") || trimmed == "." || trimmed == ".." {
			return
		}
		if _, dup := seen[trimmed]; dup {
			return
		}
		seen[trimmed] = struct{}{}
		revisions = append(revisions, trimmed)
	}

	if refFile, refErr := root.Open(filepath.FromSlash("refs/main")); refErr == nil {
		rawRef, _ := io.ReadAll(io.LimitReader(refFile, 256))
		_ = refFile.Close()
		addRev(string(rawRef))
	}
	if snapDir, dirErr := root.Open("snapshots"); dirErr == nil {
		entries, _ := snapDir.ReadDir(32)
		_ = snapDir.Close()
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			if entry.IsDir() {
				names = append(names, entry.Name())
			}
		}
		slices.Sort(names)
		for i := len(names) - 1; i >= 0; i-- {
			addRev(names[i])
		}
	}

	for _, rev := range revisions {
		snapPrefix := "snapshots/" + rev
		if snapshotHasConfinedWeights(root, snapPrefix) {
			if _, unsupported := inspectSafetensorsQuantInRoot(root, snapPrefix); unsupported {
				continue
			}
			return true
		}
	}
	return false
}

func snapshotHasConfinedWeights(root *os.Root, snapPrefix string) bool {
	snapFile, err := root.Open(filepath.FromSlash(snapPrefix))
	if err != nil {
		return false
	}
	topEntries, err := snapFile.ReadDir(128)
	_ = snapFile.Close()
	if err != nil {
		return false
	}

	checkWeightFile := func(rel string) bool {
		info, statErr := root.Stat(filepath.FromSlash(rel))
		return statErr == nil && info.Mode().IsRegular() && info.Size() > 0
	}

	subDirs := make([]string, 0, 8)
	for _, entry := range topEntries {
		name := entry.Name()
		lower := strings.ToLower(name)
		if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".incomplete") {
			return false
		}
		rel := snapPrefix + "/" + name
		if entry.IsDir() {
			if len(subDirs) < 8 {
				subDirs = append(subDirs, rel)
			}
			continue
		}
		if hasLocalWeightExtension(lower) && checkWeightFile(rel) {
			return true
		}
	}
	for _, sub := range subDirs {
		d, openErr := root.Open(filepath.FromSlash(sub))
		if openErr != nil {
			continue
		}
		entries, readErr := d.ReadDir(128)
		_ = d.Close()
		if readErr != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			lower := strings.ToLower(entry.Name())
			if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".incomplete") {
				return false
			}
			if hasLocalWeightExtension(lower) && checkWeightFile(sub+"/"+entry.Name()) {
				return true
			}
		}
	}
	return false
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
	if manifestProbe, ok := readManagedMFluxManifestProbe(binaryPath); ok {
		if manifestProbe.MFluxVersion != "" && manifestProbe.PythonVersion != "" && manifestProbe.PillowVersion != "" {
			return manifestProbe
		}
	}

	// 2. Inspect script shebang (never executes compiled Go test binaries or /bin/sh stubs).
	pythonExe := discoverPythonForMFluxScript(binaryPath, extraPathDirs)
	if pythonExe == "" {
		if manifestProbe, ok := readManagedMFluxManifestProbe(binaryPath); ok {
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
		return MFluxRuntimeProbe{Source: "unknown"}
	}
	waitErr := process.Wait(cmd)
	process.Release(cmd)
	if waitErr != nil {
		return MFluxRuntimeProbe{Source: "unknown"}
	}

	var payload struct {
		Python string `json:"python"`
		MFlux  string `json:"mflux"`
		Pillow string `json:"pillow"`
	}
	if err := json.Unmarshal(bytes.TrimSpace([]byte(outLimit.String())), &payload); err != nil {
		return MFluxRuntimeProbe{Source: "unknown"}
	}
	return MFluxRuntimeProbe{
		MFluxVersion:  strings.TrimSpace(payload.MFlux),
		PythonVersion: strings.TrimSpace(payload.Python),
		PillowVersion: strings.TrimSpace(payload.Pillow),
		Source:        "venv_python",
	}
}

func readManagedMFluxManifestProbe(binaryPath string) (MFluxRuntimeProbe, bool) {
	binDir := filepath.Dir(filepath.Clean(binaryPath))
	binBase := strings.ToLower(filepath.Base(binDir))
	if binBase != "bin" && binBase != "scripts" {
		return MFluxRuntimeProbe{}, false
	}
	venvDir := filepath.Dir(binDir)
	if strings.ToLower(filepath.Base(venvDir)) != "venv" {
		return MFluxRuntimeProbe{}, false
	}
	engineRoot := filepath.Dir(venvDir)
	root, err := os.OpenRoot(engineRoot)
	if err != nil {
		return MFluxRuntimeProbe{}, false
	}
	defer func() { _ = root.Close() }()

	info, err := root.Lstat(".installed.json")
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxMFluxManifestBytes {
		return MFluxRuntimeProbe{}, false
	}
	f, err := root.Open(".installed.json")
	if err != nil {
		return MFluxRuntimeProbe{}, false
	}
	defer func() { _ = f.Close() }()

	raw, err := io.ReadAll(io.LimitReader(f, maxMFluxManifestBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxMFluxManifestBytes {
		return MFluxRuntimeProbe{}, false
	}
	var doc struct {
		Version       string `json:"version"`
		PythonVersion string `json:"python_version"`
		PillowVersion string `json:"pillow_version"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return MFluxRuntimeProbe{}, false
	}
	if strings.TrimSpace(doc.Version) == "" && strings.TrimSpace(doc.PythonVersion) == "" && strings.TrimSpace(doc.PillowVersion) == "" {
		return MFluxRuntimeProbe{}, false
	}
	return MFluxRuntimeProbe{
		MFluxVersion:  strings.TrimSpace(doc.Version),
		PythonVersion: strings.TrimSpace(doc.PythonVersion),
		PillowVersion: strings.TrimSpace(doc.PillowVersion),
		Source:        "manifest",
	}, true
}

func discoverPythonForMFluxScript(binaryPath string, extraPathDirs []string) string {
	dir := filepath.Dir(filepath.Clean(binaryPath))
	base := filepath.Base(filepath.Clean(binaryPath))
	root, err := os.OpenRoot(dir)
	if err != nil {
		return ""
	}
	defer func() { _ = root.Close() }()

	f, err := root.Open(base)
	if err != nil {
		return ""
	}
	buf := make([]byte, maxMFluxShebangReadBytes)
	n, _ := io.ReadFull(f, buf)
	_ = f.Close()
	header := buf[:n]

	// Only inspect #! scripts; compiled Mach-O/ELF/PE binaries fall back to
	// sibling venv Python lookup only inside explicit venv/{bin,Scripts} dirs.
	if len(header) < 3 || header[0] != '#' || header[1] != '!' {
		return discoverVenvSiblingPython(dir)
	}
	line := string(header[2:])
	if nl := strings.IndexAny(line, "\r\n"); nl >= 0 {
		line = line[:nl]
	}
	fields := strings.Fields(strings.TrimSpace(line))
	if len(fields) == 0 {
		return ""
	}

	interp := fields[0]
	if filepath.Base(interp) == "env" && len(fields) >= 2 {
		target := fields[1]
		if target == "-S" && len(fields) >= 3 {
			target = fields[2]
		}
		if !isPythonExecutableName(target) || validateExecutableToken(target) != nil {
			return ""
		}
		resolved, lookErr := LookPathWithFallback(target, extraPathDirs)
		if lookErr != nil {
			return ""
		}
		return resolved
	}

	if !filepath.IsAbs(interp) || validateExecutableToken(interp) != nil {
		return ""
	}
	if !isPythonExecutableName(filepath.Base(interp)) {
		return ""
	}
	if !isRegularExecutableBinary(interp) {
		return ""
	}
	return interp
}

func discoverVenvSiblingPython(binDir string) string {
	binBase := strings.ToLower(filepath.Base(binDir))
	if binBase != "bin" && binBase != "scripts" {
		return ""
	}
	if strings.ToLower(filepath.Base(filepath.Dir(binDir))) != "venv" {
		return ""
	}
	candidates := []string{"python3", "python"}
	if runtime.GOOS == "windows" {
		candidates = []string{"python.exe"}
	}
	for _, name := range candidates {
		cand := filepath.Join(binDir, name)
		if isRegularExecutableBinary(cand) {
			return cand
		}
	}
	return ""
}

func isPythonExecutableName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if runtime.GOOS == "windows" {
		lower = strings.TrimSuffix(lower, ".exe")
	}
	if lower == "python" || lower == "python3" {
		return true
	}
	if strings.HasPrefix(lower, "python3.") {
		rest := lower[len("python3."):]
		if rest == "" {
			return false
		}
		for i := 0; i < len(rest); i++ {
			if rest[i] < '0' || rest[i] > '9' {
				return false
			}
		}
		return true
	}
	return false
}
