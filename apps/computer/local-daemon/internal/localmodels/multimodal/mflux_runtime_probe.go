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
		return a.arbiter.HostTotalMemoryBytes()
	}
	return 0
}

func (a *MFluxAdapter) effectiveSafeBudgetAndPinned() (safeBudget, pinned uint64) {
	if a == nil {
		return 0, 0
	}
	if a.arbiter != nil {
		return a.arbiter.SafeBudgetBytes(), a.arbiter.PinnedBaselineBytes()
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

func presetSupportedByVersion(preset ImagePreset, floor MFluxSecurityFloorStatus) bool {
	if preset.MinMFluxVersion == "" || floor.MFluxVersion == "" {
		return true
	}
	ok, parsed := VersionAtLeast(floor.MFluxVersion, preset.MinMFluxVersion)
	return parsed && ok
}

func mergeAggregateMFluxFloor(agg *MFluxSecurityFloorStatus, hasAgg *bool, candidate MFluxSecurityFloorStatus) {
	if !*hasAgg {
		*agg = candidate
		*hasAgg = true
		return
	}
	if !candidate.OK {
		agg.OK = false
		if candidate.PillowVulnerable {
			agg.PillowVulnerable = true
			agg.PillowFloorOK = false
			if agg.PillowVersion == "" || !candidate.PillowFloorOK {
				agg.PillowVersion = candidate.PillowVersion
			}
		}
		if !candidate.PythonFloorOK && candidate.PythonVersion != "" {
			agg.PythonFloorOK = false
			agg.PythonVersion = candidate.PythonVersion
		}
		seenAdv := make(map[string]struct{}, len(agg.Advisories))
		for _, existing := range agg.Advisories {
			seenAdv[existing.ID+":"+existing.DetectedVersion] = struct{}{}
		}
		for _, adv := range candidate.Advisories {
			key := adv.ID + ":" + adv.DetectedVersion
			if _, dup := seenAdv[key]; !dup {
				seenAdv[key] = struct{}{}
				agg.Advisories = append(agg.Advisories, adv)
			}
		}
		if agg.Remediation == "" {
			agg.Remediation = candidate.Remediation
		} else if candidate.Remediation != "" && !strings.Contains(agg.Remediation, candidate.Remediation) {
			agg.Remediation += " " + candidate.Remediation
		}
	}
	if agg.MFluxVersion == "" && candidate.MFluxVersion != "" {
		agg.MFluxVersion = candidate.MFluxVersion
		agg.MFluxV025Supported = candidate.MFluxV025Supported
	}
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
		caps := buildMFluxRuntimeCapabilitiesForPolicy(floor, MFluxPolicyContext{}, nil)
		applyCapsToMFluxStatus(st, caps)
		return false, presetAvail
	}

	var aggFloor MFluxSecurityFloorStatus
	hasAggFloor := false
	var qwenFloor MFluxSecurityFloorStatus
	hasQwenFloor := false
	installed := a.attachedBaseURL != ""

	if a.attachedBaseURL != "" {
		var probe MFluxRuntimeProbe
		if a.cfg.RuntimeProbe != nil {
			probe, _ = a.probeRuntimeForBinary(context.Background(), a.attachedBaseURL)
		} else {
			probe = MFluxRuntimeProbe{Source: "attached"}
		}
		floor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
		mergeAggregateMFluxFloor(&aggFloor, &hasAggFloor, floor)
		qwenFloor = floor
		hasQwenFloor = true
		for _, p := range presets {
			avail := floor.OK && presetSupportedByVersion(p, floor)
			presetAvail[p.ID] = avail
			if p.SupportsEdit {
				presetAvail[p.ID+":edit"] = avail
			}
		}
	} else {
		for _, p := range presets {
			genBin, genErr := a.ResolveBinaryForPreset(p.ID, false)
			if genErr == nil && strings.TrimSpace(genBin) != "" {
				installed = true
				probe, _ := a.probeRuntimeForBinary(context.Background(), genBin)
				pFloor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
				mergeAggregateMFluxFloor(&aggFloor, &hasAggFloor, pFloor)
				if p.ID == PresetQwenImage21ID {
					qwenFloor = pFloor
					hasQwenFloor = true
				}
				presetAvail[p.ID] = pFloor.OK && presetSupportedByVersion(p, pFloor)
			} else {
				presetAvail[p.ID] = false
			}
			if p.SupportsEdit {
				editBin, editErr := a.ResolveBinaryForPreset(p.ID, true)
				if editErr == nil && strings.TrimSpace(editBin) != "" {
					probe, _ := a.probeRuntimeForBinary(context.Background(), editBin)
					eFloor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
					mergeAggregateMFluxFloor(&aggFloor, &hasAggFloor, eFloor)
					presetAvail[p.ID+":edit"] = eFloor.OK && presetSupportedByVersion(p, eFloor)
				} else {
					presetAvail[p.ID+":edit"] = false
				}
			}
		}
	}

	if !hasAggFloor {
		aggFloor = EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, a.cfg.RequireVerifiedSecurityFloor)
	}
	effectiveQwenFloor := aggFloor
	if hasQwenFloor {
		effectiveQwenFloor = qwenFloor
	}

	readyFrontiers := make([]string, 0, len(SupportedFrontierImageModels()))
	for _, id := range SupportedFrontierImageModels() {
		if presetAvail[id] {
			readyFrontiers = append(readyFrontiers, id)
		}
	}
	hostMem := a.effectiveHostMemoryBytes()
	safeBudget, pinnedBytes := a.effectiveSafeBudgetAndPinned()
	caps := buildMFluxRuntimeCapabilitiesForPolicy(aggFloor, MFluxPolicyContext{
		HostTotalMemoryBytes: hostMem,
		SafeBudgetBytes:      safeBudget,
		PinnedBaselineBytes:  pinnedBytes,
		MFluxVersion:         effectiveQwenFloor.MFluxVersion,
		MFluxV025Supported:   effectiveQwenFloor.MFluxV025Supported,
		AttachedMode:         a.attachedBaseURL != "",
	}, readyFrontiers)
	applyCapsToMFluxStatus(st, caps)
	return installed, presetAvail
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
	st.SmallTextEncoderDefault = caps.SmallTextEncoderDefault
	st.SupportedFrontierModels = caps.SupportedFrontierModels
	st.Capabilities = &caps
}

func (a *MFluxAdapter) preflightGeneratePlan(
	ctx context.Context,
	preset ImagePreset,
	normalized ImageGenerateRequest,
	isEdit bool,
) (resolvedBin string, localModelPath string, plan MFluxExecutionPlan, err error) {
	var floor MFluxSecurityFloorStatus
	if a.attachedBaseURL == "" {
		resolvedBin, err = a.ResolveBinaryForPreset(preset.ID, isEdit)
		if err != nil {
			return "", "", MFluxExecutionPlan{}, err
		}
		probe, probeErr := a.probeRuntimeForBinary(ctx, resolvedBin)
		if probeErr != nil && a.cfg.RequireVerifiedSecurityFloor {
			return "", "", MFluxExecutionPlan{}, EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, true).SecurityFloorError()
		}
		floor = EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
	} else {
		probe := MFluxRuntimeProbe{Source: "attached"}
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
		HostTotalMemoryBytes: hostMem,
		SafeBudgetBytes:      safeBudget,
		PinnedBaselineBytes:  pinnedBytes,
		MFluxVersion:         floor.MFluxVersion,
		MFluxV025Supported:   floor.MFluxV025Supported,
		AttachedMode:         a.attachedBaseURL != "",
	}
	plan, err = ResolveMFluxExecutionPlan(preset, normalized, basePolicy)
	if err != nil {
		return "", "", MFluxExecutionPlan{}, err
	}
	if a.attachedBaseURL != "" {
		return "", "", plan, nil
	}

	// Bind local weights strictly to the planned quantization tier so one
	// installed q4 directory never satisfies q3/q8/bf16 or disables clamping.
	if localW, ok := a.resolveLocalModelWeightsForTier(preset, plan.QuantTier); ok {
		localModelPath = localW.Path
		boundPolicy := basePolicy
		boundPolicy.HasLocalWeights = true
		boundPolicy.LocalWeightsRepoID = localW.RepoID
		boundReq := normalized
		boundReq.Quantization = localW.QuantTier
		boundPlan, berr := ResolveMFluxExecutionPlan(preset, boundReq, boundPolicy)
		if berr != nil {
			return "", "", MFluxExecutionPlan{}, berr
		}
		boundPlan.RequestedQuantTier = plan.RequestedQuantTier
		boundPlan.QuantClamped = plan.QuantClamped
		boundPlan.QuantWarning = plan.QuantWarning
		plan = boundPlan
	} else if airgap.Enabled() {
		fallbackBound := false
		if normalized.Quantization == "" {
			availBudget, hasBudget := effectiveAvailableImageBudget(basePolicy)
			for _, candidate := range a.resolveAllLocalModelWeights(preset) {
				fbPolicy := basePolicy
				fbPolicy.HasLocalWeights = true
				fbPolicy.LocalWeightsRepoID = candidate.RepoID
				fbReq := normalized
				fbReq.Quantization = candidate.QuantTier
				fbPlan, fberr := ResolveMFluxExecutionPlan(preset, fbReq, fbPolicy)
				if fberr != nil {
					continue
				}
				if hasBudget && fbPlan.EstimatedPeakBytes > availBudget {
					continue
				}
				fbPlan.RequestedQuantTier = ""
				fbPlan.QuantClamped = true
				fbPlan.QuantWarning = fmt.Sprintf(
					"offline airgap fallback: using locally installed %s weights for %s instead of %s",
					candidate.QuantTier, preset.ID, plan.QuantTier,
				)
				plan = fbPlan
				localModelPath = candidate.Path
				fallbackBound = true
				break
			}
		}
		if !fallbackBound {
			airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "image_inference_weight_fetch", "huggingface.co")
			return "", "", MFluxExecutionPlan{}, fmt.Errorf(
				"%w: %s: local %s weights for %s are not installed locally",
				ErrMFluxSidecarFailed, airgap.ErrorCodeBlocked, plan.QuantTier, preset.ID,
			)
		}
	}

	// Qwen-Image-2.1 --small-text-encoder requires both the pinned
	// AiArtLab/zen-image-edit snapshot and extracted text_fusion.safetensors.
	// Verify readiness before acquiring a MemoryArbiter lease whenever running
	// offline or with managed local weights so a missing companion asset never
	// evicts a resident LLM or triggers an unexpected 2.1 GB download.
	if preset.ID == PresetQwenImage21ID && plan.SmallTextEncoder && (airgap.Enabled() || strings.TrimSpace(localModelPath) != "") {
		ready, detail := a.verifyQwenSmallTextEncoderReady(resolvedBin)
		if !ready {
			if airgap.Enabled() {
				airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "image_inference_weight_fetch", "huggingface.co")
			}
			return "", "", MFluxExecutionPlan{}, fmt.Errorf(
				"%w: %s --small-text-encoder requires cached %s@%s snapshot and %s (%s)",
				ErrMFluxSmallTextEncoderMissing, preset.ID, QwenSmallTextEncoderRepoID, QwenSmallTextEncoderRevision, QwenSmallTextEncoderFusionFile, detail,
			)
		}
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

func resolveQwenSmallEncoderCacheDirs(cliEnv []string) (hfHubCacheDir, mfluxCacheDir string) {
	home := envValueFromSlice(cliEnv, "HOME")
	if home == "" {
		home = envValueFromSlice(cliEnv, "USERPROFILE")
	}
	hfHubCacheDir = envValueFromSlice(cliEnv, "HF_HUB_CACHE")
	if hfHubCacheDir == "" {
		hfHubCacheDir = envValueFromSlice(cliEnv, "HUGGINGFACE_HUB_CACHE")
	}
	if hfHubCacheDir == "" {
		if hfHome := envValueFromSlice(cliEnv, "HF_HOME"); hfHome != "" {
			hfHubCacheDir = filepath.Join(hfHome, "hub")
		} else if home != "" {
			hfHubCacheDir = filepath.Join(home, ".cache", "huggingface", "hub")
		}
	}
	mfluxCacheDir = envValueFromSlice(cliEnv, "MFLUX_CACHE_DIR")
	if mfluxCacheDir == "" {
		switch runtime.GOOS {
		case "darwin":
			if home != "" {
				mfluxCacheDir = filepath.Join(home, "Library", "Caches", "mflux")
			}
		case "windows":
			if localAppData := envValueFromSlice(cliEnv, "LOCALAPPDATA"); localAppData != "" {
				mfluxCacheDir = filepath.Join(localAppData, "mflux", "Cache")
			}
		default:
			if xdg := envValueFromSlice(cliEnv, "XDG_CACHE_HOME"); xdg != "" {
				mfluxCacheDir = filepath.Join(xdg, "mflux")
			} else if home != "" {
				mfluxCacheDir = filepath.Join(home, ".cache", "mflux")
			}
		}
	}
	return hfHubCacheDir, mfluxCacheDir
}

func hasRegularNonEmptyFileInRoot(dir, rel string) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return false
	}
	defer func() { _ = root.Close() }()
	info, err := root.Lstat(filepath.FromSlash(rel))
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 {
		return false
	}
	return true
}

func (a *MFluxAdapter) verifyQwenSmallTextEncoderReady(resolvedBin string) (bool, string) {
	cliEnv := buildTrackedMultimodalCLIEnv(os.Environ(), a.cfg.Env, resolvedBin, a.extraPathDirs)
	hfHubCache, mfluxCache := resolveQwenSmallEncoderCacheDirs(cliEnv)
	if hfHubCache == "" || mfluxCache == "" {
		return false, "HF_HUB_CACHE or MFLUX_CACHE_DIR is unavailable"
	}

	snapDir := filepath.Join(hfHubCache, "models--AiArtLab--zen-image-edit", "snapshots", QwenSmallTextEncoderRevision)
	requiredSnapshotFiles := []string{
		"text_encoder/config.json",
		"text_encoder/model.safetensors",
		"transformer/config.json",
		"transformer/diffusion_pytorch_model.safetensors.index.json",
		"processor/tokenizer_config.json",
	}
	for _, rel := range requiredSnapshotFiles {
		if !hasRegularNonEmptyFileInRoot(snapDir, rel) {
			return false, fmt.Sprintf("missing snapshot file %s under %s", rel, snapDir)
		}
	}
	fusionDir := filepath.Join(mfluxCache, "zen-image-edit", QwenSmallTextEncoderRevision)
	if !hasRegularNonEmptyFileInRoot(fusionDir, QwenSmallTextEncoderFusionFile) {
		return false, fmt.Sprintf("missing cached fusion adapter %s under %s", QwenSmallTextEncoderFusionFile, fusionDir)
	}
	return true, ""
}

const mfluxRuntimeProbePythonSnippet = `import importlib.metadata as m, json, platform
def ver(name):
    try:
        return m.version(name)
    except Exception:
        return ""
print(json.dumps({"python": platform.python_version(), "mflux": ver("mflux"), "pillow": ver("pillow") or ver("Pillow")}))`

func defaultProbeMFluxRuntime(ctx context.Context, binaryPath string, extraPathDirs []string) MFluxRuntimeProbe {
	// 1. Fast path: inspect LingerX managed .installed.json via *os.Root confinement.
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
