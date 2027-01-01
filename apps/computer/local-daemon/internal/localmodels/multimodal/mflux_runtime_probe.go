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
	if a.probeCache != nil &&
		a.probeCache.binaryPath == binaryPath &&
		a.probeCache.modTimeNs == modNs &&
		a.probeCache.size == size &&
		now.Sub(a.probeCache.probedAt) < defaultMFluxProbeCacheTTL {
		cached := a.probeCache.probe
		a.probeMu.Unlock()
		return cached, nil
	}
	a.probeMu.Unlock()

	probed := defaultProbeMFluxRuntime(probeCtx, binaryPath, a.extraPathDirs)
	a.probeMu.Lock()
	a.probeCache = &cachedMFluxProbe{
		binaryPath: binaryPath,
		modTimeNs:  modNs,
		size:       size,
		probedAt:   now,
		probe:      probed,
	}
	a.probeMu.Unlock()
	return probed, nil
}

func (a *MFluxAdapter) probeFirstInstalledBinary(ctx context.Context) (MFluxRuntimeProbe, error) {
	if a == nil {
		return MFluxRuntimeProbe{Source: "unknown"}, nil
	}
	if a.attachedBaseURL != "" {
		if a.cfg.RuntimeProbe != nil {
			return a.probeRuntimeForBinary(ctx, a.attachedBaseURL)
		}
		return MFluxRuntimeProbe{Source: "attached"}, nil
	}
	for _, preset := range BuiltinImagePresets() {
		if resolved, err := a.ResolveBinaryForPreset(preset.ID, false); err == nil && strings.TrimSpace(resolved) != "" {
			return a.probeRuntimeForBinary(ctx, resolved)
		}
	}
	return MFluxRuntimeProbe{Source: "unknown"}, nil
}

func presetSupportedByVersion(preset ImagePreset, floor MFluxSecurityFloorStatus) bool {
	if preset.MinMFluxVersion == "" || floor.MFluxVersion == "" {
		return true
	}
	ok, parsed := VersionAtLeast(floor.MFluxVersion, preset.MinMFluxVersion)
	return parsed && ok
}

func (a *MFluxAdapter) populateStatusCapabilities(st *MFluxStatus) MFluxSecurityFloorStatus {
	var floor MFluxSecurityFloorStatus
	if a == nil {
		floor = EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, false)
	} else {
		probe, _ := a.probeFirstInstalledBinary(context.Background())
		floor = EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
	}
	caps := BuildMFluxRuntimeCapabilities(floor, a.effectiveHostMemoryBytes())
	secOK := caps.SecurityFloorOK
	st.MFluxVersion = caps.MFluxVersion
	st.PythonVersion = caps.PythonVersion
	st.PillowVersion = caps.PillowVersion
	st.PillowVulnerable = caps.PillowVulnerable
	st.SecurityFloorOK = &secOK
	st.SecurityAdvisories = caps.SecurityAdvisories
	st.SecurityRemediation = caps.SecurityRemediation
	st.PrequantizedSupported = caps.PrequantizedSupported
	st.RecommendedQuantTier = caps.RecommendedQuantTier
	st.SmallTextEncoderDefault = caps.SmallTextEncoderDefault
	st.SupportedFrontierModels = caps.SupportedFrontierModels
	st.Capabilities = &caps
	return floor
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
		if floorErr := floor.SecurityFloorError(); floorErr != nil {
			return "", "", MFluxExecutionPlan{}, floorErr
		}
		if !presetSupportedByVersion(preset, floor) {
			return "", "", MFluxExecutionPlan{}, fmt.Errorf(
				"%w: preset %s requires mflux >= %s (detected %s)",
				ErrMFluxVersionUnsupported, preset.ID, preset.MinMFluxVersion, floor.MFluxVersion,
			)
		}
	} else if a.cfg.RuntimeProbe != nil {
		probe, probeErr := a.probeRuntimeForBinary(ctx, a.attachedBaseURL)
		if probeErr != nil && a.cfg.RequireVerifiedSecurityFloor {
			return "", "", MFluxExecutionPlan{}, EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, true).SecurityFloorError()
		}
		floor = EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
		if floorErr := floor.SecurityFloorError(); floorErr != nil {
			return "", "", MFluxExecutionPlan{}, floorErr
		}
	}

	hostMem := a.effectiveHostMemoryBytes()
	safeBudget, pinnedBytes := a.effectiveSafeBudgetAndPinned()
	initTier := normalized.Quantization
	if initTier == "" {
		initTier = RecommendedMFluxQuantTier(hostMem)
	}
	if a.attachedBaseURL == "" {
		localModelPath = a.resolveLocalModelPathForQuant(preset, initTier)
		if airgap.Enabled() && strings.TrimSpace(localModelPath) == "" {
			airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "image_inference_weight_fetch", "huggingface.co")
			return "", "", MFluxExecutionPlan{}, fmt.Errorf("%w: %s: local weights for %s are not installed locally", ErrMFluxSidecarFailed, airgap.ErrorCodeBlocked, preset.ID)
		}
	}
	plan, err = ResolveMFluxExecutionPlan(preset, normalized, MFluxPolicyContext{
		HostTotalMemoryBytes: hostMem,
		SafeBudgetBytes:      safeBudget,
		PinnedBaselineBytes:  pinnedBytes,
		MFluxVersion:         floor.MFluxVersion,
		MFluxV025Supported:   floor.MFluxV025Supported,
		HasLocalWeights:      strings.TrimSpace(localModelPath) != "",
	})
	if err != nil {
		return "", "", MFluxExecutionPlan{}, err
	}
	if a.attachedBaseURL == "" && localModelPath == "" && plan.QuantTier != initTier {
		localModelPath = a.resolveLocalModelPathForQuant(preset, plan.QuantTier)
	}
	return resolvedBin, localModelPath, plan, nil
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
