package multimodal

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const maxMFluxLauncherReadBytes = 1024

type mfluxRequestProbeCacheKey struct{}

type mfluxRequestProbeKey struct {
	adapter    *MFluxAdapter
	binaryPath string
}

type mfluxRequestProbeEntry struct {
	probe MFluxRuntimeProbe
	err   error
}

type mfluxRequestProbeCache struct {
	mu             sync.Mutex
	entries        map[mfluxRequestProbeKey]mfluxRequestProbeEntry
	cachePreflight map[mfluxRequestCachePreflightKey]mfluxRequestCachePreflightEntry
}

func (c *mfluxRequestProbeCache) get(key mfluxRequestProbeKey) (mfluxRequestProbeEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		return mfluxRequestProbeEntry{}, false
	}
	entry, ok := c.entries[key]
	return entry, ok
}

func (c *mfluxRequestProbeCache) set(key mfluxRequestProbeKey, entry mfluxRequestProbeEntry) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[mfluxRequestProbeKey]mfluxRequestProbeEntry, 4)
	}
	c.entries[key] = entry
}

// WithMFluxRequestProbeScope binds a fresh, request-scoped probe cache to ctx
// so multiple status/resolution/generation checks within a single HTTP request
// probe each local mflux binary at most once, while never sharing timeouts or
// failures across independent concurrent or subsequent requests.
func WithMFluxRequestProbeScope(ctx context.Context) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, mfluxRequestProbeCacheKey{}, &mfluxRequestProbeCache{})
}

// EnsureMFluxRequestProbeScope returns ctx unchanged if it already carries a
// request-scoped probe cache, or binds a fresh scope otherwise.
func EnsureMFluxRequestProbeScope(ctx context.Context) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	if _, ok := ctx.Value(mfluxRequestProbeCacheKey{}).(*mfluxRequestProbeCache); ok {
		return ctx
	}
	return WithMFluxRequestProbeScope(ctx)
}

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
	if err := ctx.Err(); err != nil {
		return MFluxRuntimeProbe{Source: "unknown"}, err
	}
	reqCache, _ := ctx.Value(mfluxRequestProbeCacheKey{}).(*mfluxRequestProbeCache)
	var reqKey mfluxRequestProbeKey
	if reqCache != nil {
		cleanBin := strings.TrimSpace(binaryPath)
		if cleanBin != "" {
			cleanBin = filepath.Clean(cleanBin)
		}
		reqKey = mfluxRequestProbeKey{
			adapter:    a,
			binaryPath: cleanBin,
		}
		if entry, ok := reqCache.get(reqKey); ok {
			return entry.probe, entry.err
		}
	}
	probed, probeErr := a.probeRuntimeForBinaryUncached(ctx, binaryPath)
	if reqCache != nil && ctx.Err() == nil {
		reqCache.set(reqKey, mfluxRequestProbeEntry{probe: probed, err: probeErr})
	}
	return probed, probeErr
}

func (a *MFluxAdapter) probeRuntimeForBinaryUncached(ctx context.Context, binaryPath string) (MFluxRuntimeProbe, error) {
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
	// Verify that the activated launcher and its interpreter can actually start
	// BEFORE trusting install-time .installed.json metadata or cached probes so
	// broken/relocated venv scripts fail closed before MemoryArbiter.Acquire().
	if launchable, _ := inspectMFluxLauncher(binaryPath, a.extraPathDirs); !launchable {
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
			cached.manifestDigest == mDigest {
			if elapsed := now.Sub(cached.probedAt); elapsed >= 0 && elapsed < defaultMFluxProbeCacheTTL {
				probe := cached.probe
				a.probeMu.Unlock()
				return probe, nil
			}
		}
	}
	a.probeMu.Unlock()

	probed, probeErr := defaultProbeMFluxRuntime(probeCtx, binaryPath, a.extraPathDirs)
	if probeErr != nil {
		return probed, probeErr
	}
	// Cache only passing, non-unknown probes so transient subprocess crashes,
	// timeouts, or blocked runtimes are never shared across unrelated requests.
	if probed.Source != "unknown" && EvaluateMFluxSecurityFloor(probed, a.cfg.RequireVerifiedSecurityFloor).OK {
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
	}
	return probed, nil
}

// checkLocalSecurityFloor enforces the Python >= 3.11 and Pillow >= 13.0.0
// (GHSA-5x8w-8jj5-q52h) floor for local managed/one-shot mflux executions
// BEFORE MemoryArbiter.Acquire() so blocked requests never evict a loaded LLM.
func (a *MFluxAdapter) checkLocalSecurityFloor(ctx context.Context, resolvedBin string) (MFluxSecurityFloorStatus, error) {
	if ctx != nil && ctx.Err() != nil {
		return MFluxSecurityFloorStatus{}, ctx.Err()
	}
	probe, probeErr := a.probeRuntimeForBinary(ctx, resolvedBin)
	if probeErr != nil {
		if ctx != nil && ctx.Err() != nil {
			return MFluxSecurityFloorStatus{}, ctx.Err()
		}
		if a.cfg.RequireVerifiedSecurityFloor {
			st := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{}, true)
			return st, st.SecurityFloorError()
		}
		probe = MFluxRuntimeProbe{Source: "unknown"}
	}
	st := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
	return st, st.SecurityFloorError()
}

func selectImagePresetsForQuery(presetID string) ([]ImagePreset, bool) {
	all := BuiltinImagePresets()
	trimmed := strings.TrimSpace(presetID)
	if trimmed == "" {
		return all, true
	}
	for _, p := range all {
		if strings.EqualFold(p.ID, trimmed) {
			return []ImagePreset{p}, true
		}
	}
	return nil, false
}

// AvailabilityContext reports mflux attachment and binary installation state
// for presetID (or all built-in presets when empty) without launching Python
// runtime security-floor probes. It aborts immediately when ctx is canceled.
func (a *MFluxAdapter) AvailabilityContext(ctx context.Context, presetID string) MFluxStatus {
	if ctx == nil {
		ctx = context.Background()
	}
	presets, matched := selectImagePresetsForQuery(presetID)
	if !matched {
		return MFluxStatus{
			Attached: a != nil && a.attachedBaseURL != "",
		}
	}
	if a == nil {
		return MFluxStatus{
			Installed:      false,
			InstallHint:    MFluxInstallHint,
			IdleTTLSeconds: int(DefaultMFluxIdleTTL.Seconds()),
			Presets:        presets,
		}
	}
	st := MFluxStatus{
		Attached:           a.attachedBaseURL != "",
		IdleTTLSeconds:     max(1, int(a.idleTTL.Seconds())),
		Presets:            presets,
		PresetAvailability: make(map[string]bool, len(presets)),
	}
	if ctx.Err() != nil {
		return st
	}
	installed := false
	if a.attachedBaseURL != "" {
		installed = len(presets) > 0
		for _, p := range presets {
			st.PresetAvailability[p.ID] = true
		}
	} else {
		for _, p := range presets {
			if ctx.Err() != nil {
				break
			}
			if genBin, genErr := a.ResolveBinaryForPreset(p.ID, false); genErr == nil && strings.TrimSpace(genBin) != "" {
				installed = true
				st.PresetAvailability[p.ID] = true
			}
		}
	}
	a.mu.Lock()
	running := a.cmd != nil || (!a.closed && a.attachedBaseURL != "")
	activeModel := a.activeModel
	a.mu.Unlock()

	st.Installed = installed
	if !installed {
		st.InstallHint = MFluxInstallHint
	}
	st.Running = running
	st.ActiveModel = activeModel
	return st
}

// StatusForGatewayContext reports mflux availability and generation-mode
// security-floor status for presetID (or all built-in presets when empty),
// skipping edit-only binaries not exposed on Unified Gateway /v1/models and
// honoring ctx cancellation immediately.
func (a *MFluxAdapter) StatusForGatewayContext(ctx context.Context, presetID string) MFluxStatus {
	if ctx == nil {
		ctx = context.Background()
	}
	presets, matched := selectImagePresetsForQuery(presetID)
	if !matched {
		return MFluxStatus{
			Attached: a != nil && a.attachedBaseURL != "",
		}
	}
	if a == nil {
		st := MFluxStatus{
			Installed:      false,
			InstallHint:    MFluxInstallHint,
			IdleTTLSeconds: int(DefaultMFluxIdleTTL.Seconds()),
			Presets:        presets,
		}
		_, avail := a.populateStatusFromProbesWithEdit(ctx, &st, presets, false)
		st.PresetAvailability = avail
		return st
	}
	st := MFluxStatus{
		Attached:       a.attachedBaseURL != "",
		IdleTTLSeconds: max(1, int(a.idleTTL.Seconds())),
		Presets:        presets,
	}
	if ctx.Err() != nil {
		return st
	}
	installed, presetAvail := a.populateStatusFromProbesWithEdit(ctx, &st, presets, false)

	a.mu.Lock()
	running := a.cmd != nil || (!a.closed && a.attachedBaseURL != "")
	activeModel := a.activeModel
	a.mu.Unlock()

	st.Installed = installed
	if !installed {
		st.InstallHint = MFluxInstallHint
	}
	st.Running = running
	st.ActiveModel = activeModel
	st.PresetAvailability = presetAvail
	return st
}

func (a *MFluxAdapter) populateStatusFromProbes(ctx context.Context, st *MFluxStatus, presets []ImagePreset) (bool, map[string]bool) {
	return a.populateStatusFromProbesWithEdit(ctx, st, presets, true)
}

func (a *MFluxAdapter) populateStatusFromProbesWithEdit(ctx context.Context, st *MFluxStatus, presets []ImagePreset, includeEdit bool) (bool, map[string]bool) {
	if ctx == nil {
		ctx = context.Background()
	}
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

	presetCaps := make(map[string]MFluxPresetCapability, len(presets)+2)
	if a.attachedBaseURL != "" {
		// Attached remote HTTP peers run no local Python/mflux subprocess; do not
		// claim local floor compliance or run local filesystem probes.
		for i := range presets {
			p := &presets[i]
			enrichPresetStatusMetadata(ctx, a, p, "", MFluxSecurityFloorStatus{}, true)
			presetAvail[p.ID] = true
			pc := buildPresetCapability(MFluxSecurityFloorStatus{}, true, false, EstimatePresetPeakBytes(*p, false))
			applyPresetFeaturesToCapability(&pc, *p)
			presetCaps[p.ID] = pc
			if p.SupportsEdit {
				presetAvail[p.ID+":edit"] = true
				epc := buildPresetCapability(MFluxSecurityFloorStatus{}, true, false, EstimatePresetPeakBytes(*p, true))
				applyPresetFeaturesToCapability(&epc, *p)
				presetCaps[p.ID+":edit"] = epc
			}
		}
		st.Presets = presets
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
		presetAvail[p.ID] = false
		if p.SupportsEdit {
			presetAvail[p.ID+":edit"] = false
		}
	}
	// Reuse each resolved binary path's probe outcome strictly within this
	// single status call so a timed-out or failing single-path probe is not
	// repeated across presets, while never sharing transient failures across
	// concurrent or subsequent requests.
	callFloors := make(map[string]MFluxSecurityFloorStatus, len(presets)+1)
	probeForBin := func(binPath string) MFluxSecurityFloorStatus {
		key := filepath.Clean(binPath)
		if cached, ok := callFloors[key]; ok {
			return cached
		}
		if ctx.Err() != nil {
			return EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{Source: "unknown"}, a.cfg.RequireVerifiedSecurityFloor)
		}
		probe, probeErr := a.probeRuntimeForBinary(ctx, binPath)
		if probeErr != nil {
			probe = MFluxRuntimeProbe{Source: "unknown"}
		}
		floor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
		callFloors[key] = floor
		return floor
	}

	for i := range presets {
		if ctx.Err() != nil {
			break
		}
		p := &presets[i]
		genBin, genErr := a.ResolveBinaryForPreset(p.ID, false)
		if genErr == nil && strings.TrimSpace(genBin) != "" {
			installed = true
			presetAvail[p.ID] = true
			pFloor := probeForBin(genBin)
			tracker.add(pFloor)
			enrichPresetStatusMetadata(ctx, a, p, genBin, pFloor, false)
			pc := buildPresetCapability(pFloor, true, true, EstimatePresetPeakBytes(*p, false))
			applyPresetFeaturesToCapability(&pc, *p)
			presetCaps[p.ID] = pc
		} else {
			enrichPresetStatusMetadata(ctx, a, p, "", MFluxSecurityFloorStatus{}, false)
		}
		if ctx.Err() != nil {
			break
		}
		if includeEdit && p.SupportsEdit {
			editBin, editErr := a.ResolveBinaryForPreset(p.ID, true)
			if editErr == nil && strings.TrimSpace(editBin) != "" {
				installed = true
				presetAvail[p.ID+":edit"] = true
				eFloor := probeForBin(editBin)
				tracker.add(eFloor)
				editPreset := *p
				enrichPresetStatusMetadata(ctx, a, &editPreset, editBin, eFloor, false)
				epc := buildPresetCapability(eFloor, true, true, EstimatePresetPeakBytes(editPreset, true))
				applyPresetFeaturesToCapability(&epc, editPreset)
				presetCaps[p.ID+":edit"] = epc
			}
		}
	}
	st.Presets = presets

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
        v = m.version(name)
        return "" if v is None else str(v)
    except Exception:
        return ""
pil_attr = ""
try:
    import PIL
    raw_attr = getattr(PIL, "__version__", "")
    pil_attr = "" if raw_attr is None else str(raw_attr)
except Exception:
    pil_attr = ""
pil_meta = ver("pillow") or ver("Pillow")
print(json.dumps({"python": platform.python_version(), "mflux": ver("mflux"), "pillow_attr": pil_attr, "pillow_meta": pil_meta}))`

func defaultProbeMFluxRuntime(ctx context.Context, binaryPath string, extraPathDirs []string) (MFluxRuntimeProbe, error) {
	// 1. Validate that the launcher and its configured interpreter are executable
	// before trusting install-time manifest data or spawning a subprocess.
	launchable, pythonExe := inspectMFluxLauncher(binaryPath, extraPathDirs)
	if !launchable {
		return MFluxRuntimeProbe{Source: "unknown"}, nil
	}

	// 2. Fast path: inspect managed .installed.json via *os.Root confinement.
	manifestProbe, hasManifest := readManagedMFluxManifestProbe(binaryPath)
	if hasManifest && manifestProbe.MFluxVersion != "" && manifestProbe.PythonVersion != "" && manifestProbe.PillowVersion != "" {
		return manifestProbe, nil
	}

	if pythonExe == "" {
		if hasManifest {
			return manifestProbe, nil
		}
		return MFluxRuntimeProbe{Source: "unknown"}, nil
	}

	if ctx != nil && ctx.Err() != nil {
		return MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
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
	// Strip only outer stdout framing around the JSON object; decoded version
	// fields remain verbatim so EvaluateMFluxSecurityFloor rejects malformed
	// trailing newlines or whitespace consistently with ParseMFluxVersion.
	if err := json.Unmarshal(bytes.TrimSpace([]byte(outLimit.String())), &payload); err != nil {
		if hasManifest {
			return manifestProbe, nil
		}
		return MFluxRuntimeProbe{Source: "unknown"}, nil
	}
	pillowVer := selectConservativePillowVersion(payload.PillowAttr, payload.PillowMeta)
	if pillowVer == "" {
		pillowVer = payload.Pillow
	}
	return MFluxRuntimeProbe{
		MFluxVersion:  payload.MFlux,
		PythonVersion: payload.Python,
		PillowVersion: pillowVer,
		Source:        "venv_python",
	}, nil
}

// inspectMFluxLauncher verifies that binaryPath and any script interpreter it
// references (direct #! shebang, /usr/bin/env target, or pip/uv POSIX shell
// exec wrapper) actually exist and are executable, returning whether the
// launcher can start and any discovered Python interpreter path.
func inspectMFluxLauncher(binaryPath string, extraPathDirs []string) (bool, string) {
	realPath := filepath.Clean(binaryPath)
	if resolved, err := filepath.EvalSymlinks(realPath); err == nil && strings.TrimSpace(resolved) != "" {
		realPath = filepath.Clean(resolved)
	}
	if !isRegularExecutableBinary(realPath) {
		return false, ""
	}
	dir := filepath.Dir(realPath)
	if runtime.GOOS == "windows" {
		return true, discoverVenvSiblingPython(dir)
	}

	base := filepath.Base(realPath)
	root, err := os.OpenRoot(dir)
	if err != nil {
		return false, ""
	}
	defer func() { _ = root.Close() }()

	f, err := root.Open(base)
	if err != nil {
		return false, ""
	}
	buf := make([]byte, maxMFluxLauncherReadBytes)
	n, _ := io.ReadFull(f, buf)
	_ = f.Close()
	header := buf[:n]

	// Compiled Mach-O/ELF binaries do not use a #! interpreter; fall back to
	// sibling venv Python lookup only inside explicit venv/{bin,Scripts} dirs.
	if len(header) < 3 || header[0] != '#' || header[1] != '!' {
		return true, discoverVenvSiblingPython(dir)
	}

	text := string(header[2:])
	line1 := text
	rest := ""
	if nl := strings.IndexAny(text, "\r\n"); nl >= 0 {
		line1 = text[:nl]
		rest = text[nl+1:]
	}
	fields := strings.Fields(strings.TrimSpace(line1))
	if len(fields) == 0 {
		return false, ""
	}

	interp := fields[0]
	if !filepath.IsAbs(interp) || validateExecutableToken(interp) != nil || !isRegularExecutableBinary(interp) {
		return false, ""
	}

	if filepath.Base(interp) == "env" {
		if len(fields) < 2 {
			return false, ""
		}
		target := fields[1]
		if target == "-S" {
			if len(fields) < 3 {
				return false, ""
			}
			target = fields[2]
		}
		if validateExecutableToken(target) != nil {
			return false, ""
		}
		resolved, lookErr := LookPathWithFallback(target, extraPathDirs)
		if lookErr != nil || !isRegularExecutableBinary(resolved) {
			return false, ""
		}
		if isPythonExecutableName(target) {
			return true, resolved
		}
		if isPOSIXShellName(filepath.Base(resolved)) {
			return inspectPOSIXShellLauncherBody(rest, dir)
		}
		return true, ""
	}

	if isPythonExecutableName(filepath.Base(interp)) {
		return true, interp
	}
	if isPOSIXShellName(filepath.Base(interp)) {
		return inspectPOSIXShellLauncherBody(rest, dir)
	}
	return true, ""
}

func inspectPOSIXShellLauncherBody(rest, dir string) (bool, string) {
	lines := strings.Split(rest, "\n")
	firstNonEmpty := ""
	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(strings.TrimSuffix(rawLine, "\r"))
		if trimmed != "" {
			firstNonEmpty = trimmed
			break
		}
	}

	// Standard pip / uv / relocatable Python console-script wrapper:
	//   #!/bin/sh
	//   '''exec' <python-expr> "$0" "$@"
	//   ' '''
	if strings.HasPrefix(firstNonEmpty, "'''exec'") {
		after := strings.TrimSpace(strings.TrimPrefix(firstNonEmpty, "'''exec'"))
		if pyName, ok := extractRelocatableWrapperPythonName(after); ok {
			cand := filepath.Join(dir, pyName)
			if isRegularExecutableBinary(cand) {
				return true, cand
			}
			return false, ""
		}
		target, ok := extractPOSIXFirstPathToken(after)
		if !ok || !filepath.IsAbs(target) || strings.ContainsAny(target, "\x00\r\n") || !isRegularExecutableBinary(target) {
			return false, ""
		}
		if isPythonExecutableName(filepath.Base(target)) {
			return true, target
		}
		return true, ""
	}

	// Managed _write_engine_launcher shell wrapper: exec "$DIR/python" ...
	for _, rawLine := range lines {
		trimmed := strings.TrimSpace(strings.TrimSuffix(rawLine, "\r"))
		if !strings.HasPrefix(trimmed, "exec ") {
			continue
		}
		for _, pyName := range []string{"python", "python3"} {
			if strings.Contains(trimmed, `"$DIR/`+pyName+`"`) {
				cand := filepath.Join(dir, pyName)
				if isRegularExecutableBinary(cand) {
					return true, cand
				}
				return false, ""
			}
		}
	}

	return true, ""
}

func extractRelocatableWrapperPythonName(afterExec string) (string, bool) {
	idx := strings.LastIndex(afterExec, ` "$0"`)
	if idx <= 0 {
		idx = strings.LastIndex(afterExec, ` '$0'`)
	}
	if idx <= 0 {
		idx = strings.LastIndex(afterExec, ` $0`)
	}
	if idx <= 0 {
		return "", false
	}
	expr := strings.TrimSpace(afterExec[:idx])
	if !strings.Contains(expr, "dirname") || !strings.Contains(expr, "$0") {
		return "", false
	}
	slash := strings.LastIndexByte(expr, '/')
	if slash < 0 || slash+1 >= len(expr) {
		return "", false
	}
	name := strings.Trim(expr[slash+1:], `'"`)
	if !isPythonExecutableName(name) {
		return "", false
	}
	return name, true
}

func extractPOSIXFirstPathToken(s string) (string, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", false
	}
	var out strings.Builder
	i := 0
	for i < len(s) {
		ch := s[i]
		if ch == ' ' || ch == '\t' {
			break
		}
		switch ch {
		case '\'':
			i++
			start := i
			for i < len(s) && s[i] != '\'' {
				i++
			}
			if i >= len(s) {
				return "", false
			}
			out.WriteString(s[start:i])
			i++
		case '"':
			i++
			for i < len(s) && s[i] != '"' {
				if s[i] == '\\' && i+1 < len(s) {
					i++
				}
				out.WriteByte(s[i])
				i++
			}
			if i >= len(s) {
				return "", false
			}
			i++
		case '\\':
			if i+1 < len(s) {
				i++
				out.WriteByte(s[i])
				i++
			} else {
				return "", false
			}
		default:
			out.WriteByte(ch)
			i++
		}
	}
	token := out.String()
	if token == "" {
		return "", false
	}
	return token, true
}

func isPOSIXShellName(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "sh", "bash", "zsh", "dash":
		return true
	default:
		return false
	}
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
