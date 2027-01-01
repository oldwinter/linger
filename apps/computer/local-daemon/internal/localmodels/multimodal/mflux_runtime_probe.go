package multimodal

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	maxMFluxLauncherReadBytes         = 1024
	maxActiveRequestMFluxProbeEntries = 64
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

type mfluxBinaryFingerprint struct {
	binaryPath     string
	resolvedPath   string
	fileExists     bool
	modTimeNs      int64
	size           int64
	manifestExists bool
	manifestDigest [32]byte
}

type activeRequestBinProbe struct {
	fp       mfluxBinaryFingerprint
	floor    MFluxSecurityFloorStatus
	probeErr bool
	seq      uint64
	consumed bool
}

type activeRequestMFluxProbes struct {
	ctx         context.Context
	server      *http.Server
	localAddr   string
	createdSeq  uint64
	statusCalls int
	bins        map[string]*activeRequestBinProbe
}

func fingerprintMFluxBinary(binaryPath string) mfluxBinaryFingerprint {
	clean := filepath.Clean(binaryPath)
	fp := mfluxBinaryFingerprint{
		binaryPath:   clean,
		resolvedPath: clean,
	}
	if resolved, err := filepath.EvalSymlinks(clean); err == nil && strings.TrimSpace(resolved) != "" {
		fp.resolvedPath = filepath.Clean(resolved)
	}
	if info, err := os.Stat(clean); err == nil && !info.IsDir() && info.Mode().IsRegular() {
		fp.fileExists = true
		fp.modTimeNs = info.ModTime().UnixNano()
		fp.size = info.Size()
	}
	fp.manifestExists, fp.manifestDigest = manifestDigestForBinary(clean)
	return fp
}

func httpServerAndAddr(ctx context.Context) (*http.Server, string, bool) {
	if ctx == nil {
		return nil, "", false
	}
	srv, ok := ctx.Value(http.ServerContextKey).(*http.Server)
	if !ok || srv == nil {
		return nil, "", false
	}
	localAddr := ""
	if addr, ok := ctx.Value(http.LocalAddrContextKey).(net.Addr); ok && addr != nil {
		localAddr = addr.String()
	}
	return srv, localAddr, true
}

func httpRequestContextMeta(ctx context.Context) (<-chan struct{}, *http.Server, string, bool) {
	if ctx == nil || ctx.Err() != nil {
		return nil, nil, "", false
	}
	done := ctx.Done()
	if done == nil {
		return nil, nil, "", false
	}
	srv, localAddr, ok := httpServerAndAddr(ctx)
	if !ok {
		return nil, nil, "", false
	}
	return done, srv, localAddr, true
}

func (a *MFluxAdapter) pruneCanceledRequestProbesLocked() {
	for key, entry := range a.reqProbeState {
		if entry == nil || entry.ctx == nil || entry.ctx.Err() != nil {
			delete(a.reqProbeState, key)
		}
	}
}

func (a *MFluxAdapter) deleteRequestProbeState(reqKey <-chan struct{}) {
	if a == nil || reqKey == nil {
		return
	}
	a.probeMu.Lock()
	delete(a.reqProbeState, reqKey)
	a.probeMu.Unlock()
}

func (a *MFluxAdapter) lookupRequestBinProbe(reqKey <-chan struct{}, cleanBin string, fp mfluxBinaryFingerprint) (MFluxSecurityFloorStatus, bool) {
	if a == nil || reqKey == nil {
		return MFluxSecurityFloorStatus{}, false
	}
	a.probeMu.Lock()
	defer a.probeMu.Unlock()
	a.pruneCanceledRequestProbesLocked()
	entry, ok := a.reqProbeState[reqKey]
	if !ok || entry == nil || entry.ctx.Err() != nil {
		return MFluxSecurityFloorStatus{}, false
	}
	binState, ok := entry.bins[cleanBin]
	if !ok || binState == nil || binState.fp != fp {
		return MFluxSecurityFloorStatus{}, false
	}
	isBlocked := binState.probeErr || !binState.floor.OK
	if isBlocked && a.binSuccessSeq[cleanBin] > binState.seq {
		return MFluxSecurityFloorStatus{}, false
	}
	return binState.floor, true
}

func (a *MFluxAdapter) recordBinProbeOutcome(
	ctx context.Context,
	reqKey <-chan struct{},
	isHTTPReq bool,
	srv *http.Server,
	localAddr string,
	cleanBin string,
	fp mfluxBinaryFingerprint,
	floor MFluxSecurityFloorStatus,
	probeErr bool,
) {
	if a == nil {
		return
	}
	registerCleanup := false
	a.probeMu.Lock()
	a.pruneCanceledRequestProbesLocked()
	a.reqProbeSeq++
	seq := a.reqProbeSeq
	if !probeErr && floor.OK {
		if a.binSuccessSeq == nil {
			a.binSuccessSeq = make(map[string]uint64, 4)
		}
		a.binSuccessSeq[cleanBin] = seq
	}
	if isHTTPReq && reqKey != nil && ctx != nil && ctx.Err() == nil {
		if a.reqProbeState == nil {
			a.reqProbeState = make(map[<-chan struct{}]*activeRequestMFluxProbes, 8)
		}
		entry, exists := a.reqProbeState[reqKey]
		if !exists {
			if len(a.reqProbeState) >= maxActiveRequestMFluxProbeEntries {
				var oldestKey <-chan struct{}
				var oldestSeq uint64
				for k, e := range a.reqProbeState {
					if oldestKey == nil || e.createdSeq < oldestSeq {
						oldestKey = k
						oldestSeq = e.createdSeq
					}
				}
				if oldestKey != nil {
					delete(a.reqProbeState, oldestKey)
				}
			}
			entry = &activeRequestMFluxProbes{
				ctx:        ctx,
				server:     srv,
				localAddr:  localAddr,
				createdSeq: seq,
				bins:       make(map[string]*activeRequestBinProbe, 4),
			}
			a.reqProbeState[reqKey] = entry
			registerCleanup = true
		}
		entry.bins[cleanBin] = &activeRequestBinProbe{
			fp:       fp,
			floor:    floor,
			probeErr: probeErr,
			seq:      seq,
		}
	}
	a.probeMu.Unlock()
	if registerCleanup {
		context.AfterFunc(ctx, func() {
			a.deleteRequestProbeState(reqKey)
		})
	}
}

func (a *MFluxAdapter) finishRequestStatusCall(ctx context.Context, reqKey <-chan struct{}) {
	if a == nil || reqKey == nil || ctx == nil || ctx.Err() != nil {
		return
	}
	a.probeMu.Lock()
	a.pruneCanceledRequestProbesLocked()
	if entry, ok := a.reqProbeState[reqKey]; ok && entry != nil && entry.ctx.Err() == nil {
		entry.statusCalls++
	}
	a.probeMu.Unlock()
}

func (a *MFluxAdapter) recordBinProbeSuccess(cleanBin string) {
	if a == nil {
		return
	}
	a.probeMu.Lock()
	a.reqProbeSeq++
	if a.binSuccessSeq == nil {
		a.binSuccessSeq = make(map[string]uint64, 4)
	}
	a.binSuccessSeq[cleanBin] = a.reqProbeSeq
	a.probeMu.Unlock()
}

func (a *MFluxAdapter) consumeActiveHTTPRequestBlockedProbe(ctx context.Context, cleanBin string, fp mfluxBinaryFingerprint) (error, bool) {
	if a == nil || !a.cfg.RequireVerifiedSecurityFloor || ctx == nil || ctx.Err() != nil {
		return nil, false
	}
	srv, localAddr, ok := httpServerAndAddr(ctx)
	if !ok {
		return nil, false
	}
	a.probeMu.Lock()
	defer a.probeMu.Unlock()
	a.pruneCanceledRequestProbesLocked()
	successSeq := a.binSuccessSeq[cleanBin]
	var matched *activeRequestBinProbe
	for _, entry := range a.reqProbeState {
		if entry == nil || entry.ctx.Err() != nil || entry.statusCalls < 2 {
			continue
		}
		if entry.server != srv || entry.localAddr != localAddr {
			continue
		}
		binState, exists := entry.bins[cleanBin]
		if !exists || binState == nil || binState.consumed || binState.fp != fp {
			continue
		}
		isBlocked := binState.probeErr || !binState.floor.OK
		if !isBlocked || binState.seq <= successSeq {
			continue
		}
		if matched == nil || binState.seq > matched.seq {
			matched = binState
		}
	}
	if matched == nil {
		return nil, false
	}
	matched.consumed = true
	return matched.floor.SecurityFloorError(), true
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
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	cleanBin := filepath.Clean(resolvedBin)
	fp := fingerprintMFluxBinary(cleanBin)
	if floorErr, ok := a.consumeActiveHTTPRequestBlockedProbe(ctx, cleanBin, fp); ok {
		return floorErr
	}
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
	if probeErr == nil && floor.OK {
		a.recordBinProbeSuccess(cleanBin)
	}
	return floor.SecurityFloorError()
}

func (a *MFluxAdapter) populateStatusFromProbes(ctx context.Context, st *MFluxStatus, presets []ImagePreset) (bool, map[string]bool) {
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
		presetAvail[p.ID] = false
		if p.SupportsEdit {
			presetAvail[p.ID+":edit"] = false
		}
	}
	reqKey, reqSrv, reqLocalAddr, isHTTPReq := httpRequestContextMeta(ctx)
	// Reuse each resolved binary path's probe outcome within a single status
	// listing (and within an active HTTP request for unchanged binary inputs)
	// so a timed-out or failing single-path probe is not repeated across
	// presets or pre/post-slot resolver refreshes, while keeping retries open
	// on the next independent request.
	callFloors := make(map[string]MFluxSecurityFloorStatus, len(presets)+1)
	probeForBin := func(binPath string) MFluxSecurityFloorStatus {
		key := filepath.Clean(binPath)
		if cached, ok := callFloors[key]; ok {
			return cached
		}
		if ctx.Err() != nil {
			return EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{Source: "unknown"}, a.cfg.RequireVerifiedSecurityFloor)
		}
		fp := fingerprintMFluxBinary(key)
		if isHTTPReq {
			if reqFloor, ok := a.lookupRequestBinProbe(reqKey, key, fp); ok {
				callFloors[key] = reqFloor
				return reqFloor
			}
		}
		probe, probeErr := a.probeRuntimeForBinary(ctx, binPath)
		if probeErr != nil {
			probe = MFluxRuntimeProbe{Source: "unknown"}
		}
		floor := EvaluateMFluxSecurityFloor(probe, a.cfg.RequireVerifiedSecurityFloor)
		a.recordBinProbeOutcome(ctx, reqKey, isHTTPReq, reqSrv, reqLocalAddr, key, fp, floor, probeErr != nil)
		callFloors[key] = floor
		return floor
	}

	for _, p := range presets {
		if ctx.Err() != nil {
			break
		}
		genBin, genErr := a.ResolveBinaryForPreset(p.ID, false)
		if genErr == nil && strings.TrimSpace(genBin) != "" {
			installed = true
			presetAvail[p.ID] = true
			pFloor := probeForBin(genBin)
			tracker.add(pFloor)
			presetCaps[p.ID] = buildPresetCapability(pFloor, true, true, EstimatePresetPeakBytes(p, false))
		}
		if ctx.Err() != nil {
			break
		}
		if p.SupportsEdit {
			editBin, editErr := a.ResolveBinaryForPreset(p.ID, true)
			if editErr == nil && strings.TrimSpace(editBin) != "" {
				installed = true
				presetAvail[p.ID+":edit"] = true
				eFloor := probeForBin(editBin)
				tracker.add(eFloor)
				presetCaps[p.ID+":edit"] = buildPresetCapability(eFloor, true, true, EstimatePresetPeakBytes(p, true))
			}
		}
	}
	if isHTTPReq && ctx.Err() == nil && len(callFloors) > 0 {
		a.finishRequestStatusCall(ctx, reqKey)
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
