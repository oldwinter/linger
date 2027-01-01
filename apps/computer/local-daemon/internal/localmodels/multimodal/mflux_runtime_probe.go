package multimodal

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

type cachedMFluxProbe struct {
	binaryPath     string
	modTimeNs      int64
	size           int64
	manifestExists bool
	manifestDigest [32]byte
	probedAt       time.Time
	probe          MFluxRuntimeProbe
}

func manifestDigestForBinary(binaryPath string) (bool, [32]byte) {
	engineRoot, ok := managedMFluxEngineRoot(binaryPath)
	if !ok {
		return false, [32]byte{}
	}
	root, err := os.OpenRoot(engineRoot)
	if err != nil {
		return false, [32]byte{}
	}
	defer func() { _ = root.Close() }()

	info, err := root.Lstat(".installed.json")
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxMFluxManifestBytes {
		return false, [32]byte{}
	}
	f, err := root.Open(".installed.json")
	if err != nil {
		return false, [32]byte{}
	}
	defer func() { _ = f.Close() }()

	raw, err := io.ReadAll(io.LimitReader(f, maxMFluxManifestBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxMFluxManifestBytes {
		return false, [32]byte{}
	}
	return true, sha256.Sum256(raw)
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
	// Fast path: a complete managed .installed.json manifest is tiny and read
	// directly on demand so upgrades or downgrades take effect immediately even
	// on coarse-mtime filesystems when byte length is unchanged.
	if manifestProbe, hasManifest := readManagedMFluxManifestProbe(binaryPath); hasManifest &&
		manifestProbe.MFluxVersion != "" &&
		manifestProbe.PythonVersion != "" &&
		manifestProbe.PillowVersion != "" {
		return manifestProbe, nil
	}

	modNs := info.ModTime().UnixNano()
	size := info.Size()
	mExists, mDigest := manifestDigestForBinary(binaryPath)
	now := a.now()

	a.probeMu.Lock()
	if a.probeCache != nil {
		if cached, ok := a.probeCache[binaryPath]; ok &&
			cached.modTimeNs == modNs &&
			cached.size == size &&
			cached.manifestExists == mExists &&
			cached.manifestDigest == mDigest &&
			now.Sub(cached.probedAt) < defaultMFluxProbeCacheTTL {
			probe := cached.probe
			a.probeMu.Unlock()
			return probe, nil
		}
	}
	a.probeMu.Unlock()

	probed, probeErr := defaultProbeMFluxRuntime(probeCtx, binaryPath, a.extraPathDirs)
	if probeErr != nil {
		return probed, probeErr
	}
	a.probeMu.Lock()
	if a.probeCache == nil || len(a.probeCache) >= 32 {
		a.probeCache = make(map[string]cachedMFluxProbe, 8)
	}
	a.probeCache[binaryPath] = cachedMFluxProbe{
		binaryPath:     binaryPath,
		modTimeNs:      modNs,
		size:           size,
		manifestExists: mExists,
		manifestDigest: mDigest,
		probedAt:       now,
		probe:          probed,
	}
	a.probeMu.Unlock()
	return probed, nil
}

// checkLocalSecurityFloor enforces the Python >= 3.11 and Pillow >= 13.0.0
// (GHSA-5x8w-8jj5-q52h) floor for local managed/one-shot mflux executions
// BEFORE MemoryArbiter.Acquire() so blocked requests never evict a loaded LLM.
func (a *MFluxAdapter) checkLocalSecurityFloor(ctx context.Context, resolvedBin string) error {
	probe, probeErr := a.probeRuntimeForBinary(ctx, resolvedBin)
	if probeErr != nil {
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		if a.cfg.RequireVerifiedSecurityFloor {
			return EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, true).SecurityFloorError()
		}
	}
	floor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
	return floor.SecurityFloorError()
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
		caps := buildMFluxRuntimeCapabilities(floor, nil, nil, nil)
		caps.SecurityFloorOK = nil
		applyCapsToMFluxStatus(st, caps)
		return false, presetAvail
	}

	presetCaps := make(map[string]MFluxPresetCapability, len(presets)+1)
	if a.attachedBaseURL != "" {
		// Attached remote HTTP peers run no local Python/mflux subprocess; do not
		// claim local floor compliance or run local filesystem probes.
		for _, p := range presets {
			presetAvail[p.ID] = true
			presetCaps[p.ID] = buildPresetCapability(MFluxSecurityFloorStatus{}, true, false, EstimatePresetPeakBytes(p, false))
			if p.SupportsEdit {
				presetAvail[p.ID+":edit"] = true
				presetCaps[p.ID+":edit"] = buildPresetCapability(MFluxSecurityFloorStatus{}, true, false, EstimatePresetPeakBytes(p, true))
			}
		}
		caps := MFluxRuntimeCapabilities{
			MinMFluxV025Version:     MinMFluxV025Version,
			MinPythonVersion:        MinMFluxPythonVersion,
			MinPillowVersion:        MinMFluxPillowVersion,
			RecommendedPackageSpecs: []string{MFluxRecommendedPackageSpec, MFluxRecommendedPillowSpec},
			PresetCapabilities:      presetCaps,
		}
		applyCapsToMFluxStatus(st, caps)
		return true, presetAvail
	}

	tracker := newAggregateMFluxFloorTracker()
	installed := false
	for _, p := range presets {
		genBin, genErr := a.ResolveBinaryForPreset(p.ID, false)
		if genErr == nil && strings.TrimSpace(genBin) != "" {
			installed = true
			presetAvail[p.ID] = true
			probe, probeErr := a.probeRuntimeForBinary(context.Background(), genBin)
			if probeErr != nil {
				probe = MFluxRuntimeProbe{Source: "unknown"}
			}
			pFloor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
			tracker.add(pFloor)
			presetCaps[p.ID] = buildPresetCapability(pFloor, true, true, EstimatePresetPeakBytes(p, false))
		} else {
			presetAvail[p.ID] = false
		}
		if p.SupportsEdit {
			editBin, editErr := a.ResolveBinaryForPreset(p.ID, true)
			if editErr == nil && strings.TrimSpace(editBin) != "" {
				installed = true
				presetAvail[p.ID+":edit"] = true
				probe, probeErr := a.probeRuntimeForBinary(context.Background(), editBin)
				if probeErr != nil {
					probe = MFluxRuntimeProbe{Source: "unknown"}
				}
				eFloor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
				tracker.add(eFloor)
				presetCaps[p.ID+":edit"] = buildPresetCapability(eFloor, true, true, EstimatePresetPeakBytes(p, true))
			} else {
				presetAvail[p.ID+":edit"] = false
			}
		}
	}

	aggFloor, v025Capable, pillowVulnPtr := tracker.finalize()
	caps := buildMFluxRuntimeCapabilities(aggFloor, v025Capable, pillowVulnPtr, presetCaps)
	if !installed {
		caps.SecurityFloorOK = nil
		caps.SecurityFloorReason = ""
	}
	applyCapsToMFluxStatus(st, caps)
	return installed, presetAvail
}

func applyCapsToMFluxStatus(st *MFluxStatus, caps MFluxRuntimeCapabilities) {
	st.MFluxVersion = caps.MFluxVersion
	st.PythonVersion = caps.PythonVersion
	st.PillowVersion = caps.PillowVersion
	st.MFluxV025Capable = caps.MFluxV025Capable
	st.PillowVulnerable = caps.PillowVulnerable
	st.SecurityFloorOK = caps.SecurityFloorOK
	st.SecurityFloorReason = caps.SecurityFloorReason
	st.SecurityAdvisories = caps.SecurityAdvisories
	st.SecurityRemediation = caps.SecurityRemediation
	st.Capabilities = &caps
}

const mfluxRuntimeProbePythonSnippet = `import importlib.metadata as m, json, platform
def ver(name):
    try:
        return str(m.version(name) or "").strip()
    except Exception:
        return ""
pil_attr = ""
try:
    import PIL
    pil_attr = str(getattr(PIL, "__version__", "") or "").strip()
except Exception:
    pil_attr = ""
pil_meta = ver("pillow") or ver("Pillow")
print(json.dumps({"python": platform.python_version(), "mflux": ver("mflux"), "pillow_attr": pil_attr, "pillow_meta": pil_meta}))`

func defaultProbeMFluxRuntime(ctx context.Context, binaryPath string, extraPathDirs []string) (MFluxRuntimeProbe, error) {
	// 1. Fast path: inspect managed .installed.json via *os.Root confinement.
	manifestProbe, hasManifest := readManagedMFluxManifestProbe(binaryPath)
	if hasManifest && manifestProbe.MFluxVersion != "" && manifestProbe.PythonVersion != "" && manifestProbe.PillowVersion != "" {
		return manifestProbe, nil
	}

	// 2. Inspect script shebang (never executes compiled Go test binaries or /bin/sh stubs).
	pythonExe := discoverPythonForMFluxScript(binaryPath, extraPathDirs)
	if pythonExe == "" {
		if hasManifest {
			return manifestProbe, nil
		}
		return MFluxRuntimeProbe{Source: "unknown"}, nil
	}

	// Use -I (isolated mode: implies -E -P -s, supported since Python 3.4) so
	// Python 3.10 runtimes can be accurately detected and rejected as < 3.11
	// while still resolving the venv's pyvenv.cfg site-packages safely.
	cmd := exec.Command(pythonExe, "-I", "-c", mfluxRuntimeProbePythonSnippet)
	cmd.Env = buildIsolatedCLIEnv(os.Environ(), []string{
		"PYTHONNOUSERSITE=1",
		"PYTHONDONTWRITEBYTECODE=1",
		"PYTHONUTF8=1",
		"PYTHONIOENCODING=utf-8",
	}, pythonExe, extraPathDirs)
	outLimit := newBoundedOutputBuffer(maxMFluxProbeStdoutBytes)
	cmd.Stdout = outLimit
	cmd.Stderr = io.Discard
	process.Prepare(cmd)
	if err := process.Run(ctx, cmd, defaultMultimodalPipeWaitDelay); err != nil {
		if ctx != nil && ctx.Err() != nil {
			return MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
		}
		if hasManifest {
			return manifestProbe, nil
		}
		return MFluxRuntimeProbe{Source: "unknown"}, nil
	}

	var payload struct {
		Python     string `json:"python"`
		MFlux      string `json:"mflux"`
		Pillow     string `json:"pillow"`
		PillowAttr string `json:"pillow_attr"`
		PillowMeta string `json:"pillow_meta"`
	}
	if err := json.Unmarshal(bytes.TrimSpace([]byte(outLimit.String())), &payload); err != nil {
		if hasManifest {
			return manifestProbe, nil
		}
		return MFluxRuntimeProbe{Source: "unknown"}, nil
	}
	pillowVer := selectConservativePillowVersion(payload.PillowAttr, payload.PillowMeta)
	if pillowVer == "" {
		pillowVer = strings.TrimSpace(payload.Pillow)
	}
	return MFluxRuntimeProbe{
		MFluxVersion:  strings.TrimSpace(payload.MFlux),
		PythonVersion: strings.TrimSpace(payload.Python),
		PillowVersion: pillowVer,
		Source:        "venv_python",
	}, nil
}
