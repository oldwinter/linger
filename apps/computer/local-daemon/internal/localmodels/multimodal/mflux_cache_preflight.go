package multimodal

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type mfluxRequestCachePreflightKey struct {
	adapter                *MFluxAdapter
	binaryPath             string
	presetID               string
	requestedQuantBits     int
	smallTextEncoderActive bool
}

type mfluxRequestCachePreflightEntry struct {
	result MFluxCachePreflightResult
	err    error
}

func (c *mfluxRequestProbeCache) getCachePreflight(key mfluxRequestCachePreflightKey) (mfluxRequestCachePreflightEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.cachePreflight[key]
	return entry, ok
}

func (c *mfluxRequestProbeCache) setCachePreflight(key mfluxRequestCachePreflightKey, entry mfluxRequestCachePreflightEntry) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cachePreflight == nil {
		c.cachePreflight = make(map[mfluxRequestCachePreflightKey]mfluxRequestCachePreflightEntry, 4)
	}
	c.cachePreflight[key] = entry
}

// MFluxCacheCandidate describes one ordered candidate repo checked by the
// authoritative Python huggingface_hub local_files_only=True preflight.
type MFluxCacheCandidate struct {
	Variant      string `json:"variant"`
	QuantBits    int    `json:"quant_bits"`
	RepoID       string `json:"repo_id"`
	UseQuantFlag bool   `json:"use_quant_flag"`
}

// MFluxCachePreflightRequest is passed to the authoritative Python preflight.
type MFluxCachePreflightRequest struct {
	PresetID                 string                `json:"preset_id"`
	RecommendedQuantBits     int                   `json:"recommended_quant_bits"`
	RequestedQuantBits       int                   `json:"requested_quant_bits"`
	SmallTextEncoderActive   bool                  `json:"small_text_encoder_active"`
	SmallTextEncoderRepo     string                `json:"small_text_encoder_repo,omitempty"`
	SmallTextEncoderPatterns []string              `json:"small_text_encoder_patterns,omitempty"`
	Candidates               []MFluxCacheCandidate `json:"candidates"`
}

// MFluxCachePreflightResult holds the authoritative huggingface_hub
// local_files_only=True preflight verdict.
type MFluxCachePreflightResult struct {
	Source                  string `json:"source"`
	HuggingFaceHubAvailable bool   `json:"huggingface_hub_available"`
	OfflineCacheReady       bool   `json:"offline_cache_ready"`
	SelectedVariant         string `json:"selected_variant,omitempty"`
	SelectedQuantBits       int    `json:"selected_quant_bits,omitempty"`
	SelectedRepo            string `json:"selected_repo,omitempty"`
	UseQuantFlag            bool   `json:"use_quant_flag"`
	SmallTextEncoderCached  bool   `json:"small_text_encoder_cached,omitempty"`
	Reason                  string `json:"reason,omitempty"`
}

// BuildMFluxCachePreflightRequest builds the ordered candidate repo list for
// authoritative huggingface_hub local_files_only=True offline verification.
func BuildMFluxCachePreflightRequest(preset ImagePreset, plan MFluxExecutionPlan, requestedQuantBits int) MFluxCachePreflightRequest {
	candidates := make([]MFluxCacheCandidate, 0, 4)
	seen := make(map[string]struct{}, 4)
	add := func(variant string, bits int, repo string, useQuant bool) {
		trimmed := strings.TrimSpace(repo)
		if trimmed == "" {
			return
		}
		if _, dup := seen[trimmed]; dup {
			return
		}
		seen[trimmed] = struct{}{}
		candidates = append(candidates, MFluxCacheCandidate{Variant: variant, QuantBits: bits, RepoID: trimmed, UseQuantFlag: useQuant})
	}
	if plan.PrequantRepo != "" {
		add("prequant_q"+strconv.Itoa(plan.SelectedQuantBits), plan.SelectedQuantBits, plan.PrequantRepo, true)
	}
	if requestedQuantBits == 0 {
		for _, bits := range []int{6, 5, 4, 3} {
			if bits < plan.SelectedQuantBits && slices.Contains(preset.SupportedQuantBits, bits) {
				if lowerRepo := PrequantRepoForPreset(preset, bits); lowerRepo != "" {
					add("prequant_q"+strconv.Itoa(bits), bits, lowerRepo, true)
				}
			}
		}
	}
	if preset.UpstreamRepo != "" {
		add("upstream_full", plan.SelectedQuantBits, preset.UpstreamRepo, true)
	}
	var stePatterns []string
	if plan.SmallTextEncoderActive && plan.SmallTextEncoderRepo != "" {
		stePatterns = MFluxSmallTextEncoderSnapshotPatterns()
	}
	return MFluxCachePreflightRequest{
		PresetID: preset.ID, RecommendedQuantBits: plan.RecommendedQuantBits, RequestedQuantBits: requestedQuantBits,
		SmallTextEncoderActive: plan.SmallTextEncoderActive, SmallTextEncoderRepo: plan.SmallTextEncoderRepo,
		SmallTextEncoderPatterns: stePatterns, Candidates: candidates,
	}
}

const mfluxCachePreflightPythonSnippet = `import fnmatch, json, os, sys
from pathlib import Path
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
req = json.loads(sys.argv[1])
src = "huggingface_hub_local_files_only"
def emit(obj):
    obj.setdefault("source", src)
    print(json.dumps(obj))
    sys.exit(0)
try:
    import huggingface_hub as hf
except Exception:
    emit({"huggingface_hub_available": False, "offline_cache_ready": False, "use_quant_flag": True, "reason": "huggingface_hub_unavailable"})
snap_fn = getattr(hf, "snapshot_download", None)
if not callable(snap_fn):
    emit({"huggingface_hub_available": False, "offline_cache_ready": False, "use_quant_flag": True, "reason": "huggingface_hub_snapshot_download_unavailable"})
PINNED = {
    "Qwen/Qwen-Image-2.1": "d26bb61231c349cf6b7896fa83353113880e1ba3",
    "speridlabs/iris-3b": "adc05b909fb05d4276d26aae5a52b36406b2ef26",
    "AiArtLab/zen-image-edit": "3d5717559ff5bd8b431e66032b285a3fa4a1b20c",
    "black-forest-labs/FLUX.1-dev": "3de623fc3c33e44ffbe2bad470d0f45bccf2eb21",
    "black-forest-labs/FLUX.1-schnell": "741f7c3ce8b383c54771c7003378a50191e9efe9",
    "black-forest-labs/FLUX.1-Kontext-dev": "24e9dedc4ef646698dc8eb4e18ae2cec3c9fea0d",
    "black-forest-labs/FLUX.2-klein-4B": "e7b7dc27f91deacad38e78976d1f2b499d76a294",
    "black-forest-labs/FLUX.2-klein-9B": "92196c8e11f7b6cf2b7493e037d8c5345c559216",
    "Qwen/Qwen-Image-2512": "25468b98e3276ca6700de15c6628e51b7de54a26",
    "Qwen/Qwen-Image-Edit-2509": "d3968ef930e841f4c73640fb8afa3b306a78167e",
    "Qwen/Qwen-Image-Edit-2511": "6f3ccc0b56e431dc6a0c2b2039706d7d26f22cb9",
    "Tongyi-MAI/Z-Image": "04cc4abb7c5069926f75c9bfde9ef43d49423021",
    "Tongyi-MAI/Z-Image-Turbo": "f332072aa78be7aecdf3ee76d5c247082da564a6",
}
def rev_for(repo):
    try:
        from mflux.models.common.resolution.model_revisions import ModelRevisions
        v = ModelRevisions.get(repo)
        return (str(v).strip() or None) if v is not None else None
    except Exception:
        return PINNED.get(repo)
def mflux_cache_dir():
    e = os.environ.get("MFLUX_CACHE_DIR", "").strip()
    if e:
        return Path(e).expanduser().resolve()
    try:
        from mflux.cli.defaults.defaults import MFLUX_CACHE_DIR as d
        if d:
            return Path(d)
    except Exception:
        pass
    try:
        import platformdirs
        return Path(platformdirs.user_cache_dir(appname="mflux"))
    except Exception:
        pass
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Caches" / "mflux"
    x = os.environ.get("XDG_CACHE_HOME", "").strip()
    return (Path(x) / "mflux") if x else (Path.home() / ".cache" / "mflux")
def zen_fusion_ok(repo):
    if repo != "AiArtLab/zen-image-edit":
        return True
    rv = (rev_for(repo) or "main").strip()
    if not rv or "/" in rv or "\\" in rv or ".." in rv:
        return False
    p = mflux_cache_dir() / "zen-image-edit" / rv / "text_fusion.safetensors"
    try:
        return p.is_file() and p.stat().st_size > 0
    except OSError:
        return False
wsuf = (".safetensors", ".bin", ".npz", ".gguf", ".mlx", ".pt", ".pth")
def snap_ready(d, pats):
    if not d or not os.path.isdir(d):
        return False
    rels, has_w = [], False
    for r, _, fs in os.walk(d):
        for fn in fs:
            full = os.path.join(r, fn)
            try:
                if not os.path.isfile(full) or os.path.getsize(full) <= 0:
                    continue
            except OSError:
                continue
            rels.append(os.path.relpath(full, d).replace(os.sep, "/"))
            if fn.lower().endswith(wsuf):
                has_w = True
    if not has_w:
        return False
    for pat in (pats or []):
        p = str(pat or "").strip().replace("\\", "/")
        if p and not any(fnmatch.fnmatch(x, p) for x in rels):
            return False
    return True
def is_cached(repo, pats=None):
    if not repo:
        return False
    kw = {"repo_id": repo, "revision": rev_for(repo), "local_files_only": True}
    if pats:
        kw["allow_patterns"] = list(pats)
    try:
        p = snap_fn(**kw)
        if isinstance(p, (str, os.PathLike)):
            return snap_ready(os.fspath(p), pats)
    except Exception:
        pass
    return False
ste_on = bool(req.get("small_text_encoder_active"))
ste_repo = str(req.get("small_text_encoder_repo") or "")
ste_ok = (is_cached(ste_repo, req.get("small_text_encoder_patterns") or []) and zen_fusion_ok(ste_repo)) if (ste_on and ste_repo) else True
chosen = next((c for c in (req.get("candidates") or []) if is_cached(str(c.get("repo_id") or ""))), None)
if chosen is None:
    emit({"huggingface_hub_available": True, "offline_cache_ready": False, "use_quant_flag": True, "small_text_encoder_cached": ste_ok, "reason": "not_cached_locally"})
base = {"huggingface_hub_available": True, "selected_variant": str(chosen.get("variant") or ""), "selected_quant_bits": int(chosen.get("quant_bits") or 0), "selected_repo": str(chosen.get("repo_id") or ""), "use_quant_flag": bool(chosen.get("use_quant_flag", True))}
if ste_on and ste_repo and not ste_ok:
    emit({**base, "offline_cache_ready": False, "small_text_encoder_cached": False, "reason": "small_text_encoder_not_cached_locally"})
emit({**base, "offline_cache_ready": True, "small_text_encoder_cached": ste_ok, "reason": ""})`

func defaultProbeMFluxCachePreflight(
	ctx context.Context, binaryPath string, req MFluxCachePreflightRequest, extraPathDirs, extraEnv []string,
) (MFluxCachePreflightResult, error) {
	failRes := MFluxCachePreflightResult{Source: MFluxCachePreflightSource, UseQuantFlag: true, Reason: "python_runtime_unavailable"}
	if ctx != nil && ctx.Err() != nil {
		return failRes, ctx.Err()
	}
	launchable, pythonExe := inspectMFluxLauncher(binaryPath, extraPathDirs)
	if !launchable || pythonExe == "" {
		return failRes, nil
	}
	encodedReq, err := json.Marshal(req)
	if err != nil {
		return failRes, err
	}
	cmd := exec.Command(pythonExe, "-I", "-c", mfluxCachePreflightPythonSnippet, string(encodedReq))
	cmd.Env = appendOfflineInferenceEnv(buildIsolatedCLIEnv(os.Environ(), append(slices.Clone(extraEnv),
		"PYTHONNOUSERSITE=1", "PYTHONDONTWRITEBYTECODE=1", "PYTHONUTF8=1", "PYTHONIOENCODING=utf-8",
	), pythonExe, extraPathDirs))
	outLimit := newBoundedOutputBuffer(maxMFluxProbeStdoutBytes)
	cmd.Stdout = outLimit
	cmd.Stderr = io.Discard
	process.Prepare(cmd)
	if runErr := process.Run(ctx, cmd, defaultMultimodalPipeWaitDelay); runErr != nil {
		if ctx != nil && ctx.Err() != nil {
			return failRes, ctx.Err()
		}
		failRes.Reason = "preflight_exec_failed"
		return failRes, nil
	}
	var parsed MFluxCachePreflightResult
	if json.Unmarshal(bytes.TrimSpace([]byte(outLimit.String())), &parsed) == nil {
		if parsed.Source == "" {
			parsed.Source = MFluxCachePreflightSource
		}
		return parsed, nil
	}
	failRes.Reason = "preflight_decode_failed"
	return failRes, nil
}

func (a *MFluxAdapter) probeCachePreflight(ctx context.Context, binaryPath string, req MFluxCachePreflightRequest) (MFluxCachePreflightResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return MFluxCachePreflightResult{Source: MFluxCachePreflightSource}, err
	}
	reqCache, _ := ctx.Value(mfluxRequestProbeCacheKey{}).(*mfluxRequestProbeCache)
	var key mfluxRequestCachePreflightKey
	if reqCache != nil {
		cleanBin := strings.TrimSpace(binaryPath)
		if cleanBin != "" {
			cleanBin = filepath.Clean(cleanBin)
		}
		key = mfluxRequestCachePreflightKey{
			adapter: a, binaryPath: cleanBin, presetID: req.PresetID,
			requestedQuantBits: req.RequestedQuantBits, smallTextEncoderActive: req.SmallTextEncoderActive,
		}
		if entry, ok := reqCache.getCachePreflight(key); ok {
			return entry.result, entry.err
		}
	}
	timeout := a.cfg.ProbeTimeout
	if timeout <= 0 {
		timeout = defaultMFluxProbeTimeout
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var (
		res MFluxCachePreflightResult
		err error
	)
	if a.cfg.CachePreflight != nil {
		res, err = a.cfg.CachePreflight(probeCtx, binaryPath, req)
		if res.Source == "" {
			res.Source = MFluxCachePreflightSource
		}
	} else {
		res, err = defaultProbeMFluxCachePreflight(probeCtx, binaryPath, req, a.extraPathDirs, a.cfg.Env)
	}
	if reqCache != nil && ctx.Err() == nil {
		reqCache.setCachePreflight(key, mfluxRequestCachePreflightEntry{result: res, err: err})
	}
	return res, err
}

func (a *MFluxAdapter) isVerifiedManagedDir(localModelPath string) bool {
	trimmed := strings.TrimSpace(localModelPath)
	return trimmed != "" && verifyLocalModelWeightsDir(a.cfg.ModelBaseDir, trimmed)
}

func (a *MFluxAdapter) ensureOfflineCacheReady(
	ctx context.Context, resolvedBin string, preset ImagePreset, req ImageGenerateRequest, localModelPath string, plan *MFluxExecutionPlan,
) (bool, error) {
	airgapOn := airgap.Enabled()
	offlineRequired := airgapOn || req.LocalFilesOnly || a.cfg.LocalFilesOnly
	if !offlineRequired && a.cfg.CachePreflight == nil {
		return false, nil
	}
	managedReady := a.isVerifiedManagedDir(localModelPath)
	managedIsPrequant := managedReady && PrequantRepoForPreset(preset, 4) != ""
	if managedReady && !plan.SmallTextEncoderActive {
		if managedIsPrequant {
			plan.UseQuantFlag = false
		}
		return false, nil
	}
	preflightReq := BuildMFluxCachePreflightRequest(preset, *plan, req.QuantBits)
	res, err := a.probeCachePreflight(ctx, resolvedBin, preflightReq)
	if err != nil {
		if ctx != nil && ctx.Err() != nil {
			return false, ctx.Err()
		}
		res = MFluxCachePreflightResult{Source: MFluxCachePreflightSource, Reason: "preflight_error"}
	}
	if managedReady && plan.SmallTextEncoderActive {
		if res.SmallTextEncoderCached || !offlineRequired {
			if managedIsPrequant {
				plan.UseQuantFlag = false
			}
			return err == nil, nil
		}
		if airgapOn {
			airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "image_inference_weight_fetch", "huggingface.co")
		}
		return true, &MFluxOfflineCacheMissError{
			Code: CodeImageOfflineCacheMiss, PresetID: preset.ID, QuantBits: plan.SelectedQuantBits,
			RepoID: plan.SmallTextEncoderRepo, SmallTextEncoderMissing: true, AirgapBlocked: airgapOn, Reason: res.Reason,
		}
	}
	if res.OfflineCacheReady {
		if res.SelectedQuantBits > 0 && ValidateMFluxQuantBits(res.SelectedQuantBits, preset.SupportedQuantBits) == nil {
			plan.SelectedQuantBits = res.SelectedQuantBits
			plan.EffectivePeakBytes = computePlanPeakBytes(preset, plan.SelectedQuantBits, plan.SmallTextEncoderActive)
		}
		if strings.TrimSpace(res.SelectedRepo) != "" {
			plan.SelectedRepo = strings.TrimSpace(res.SelectedRepo)
		}
		plan.UseQuantFlag = res.UseQuantFlag
		return true, nil
	}
	if !offlineRequired {
		return err == nil, nil
	}
	if airgapOn {
		airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "image_inference_weight_fetch", "huggingface.co")
	}
	missingRepo := plan.SelectedRepo
	if missingRepo == "" {
		missingRepo = preset.UpstreamRepo
	}
	return true, &MFluxOfflineCacheMissError{
		Code: CodeImageOfflineCacheMiss, PresetID: preset.ID, QuantBits: plan.SelectedQuantBits,
		RepoID: missingRepo, SmallTextEncoderMissing: res.Reason == "small_text_encoder_not_cached_locally",
		AirgapBlocked: airgapOn, Reason: res.Reason,
	}
}

func enrichPresetStatusMetadata(
	ctx context.Context,
	a *MFluxAdapter,
	preset *ImagePreset,
	binPath string,
	floor MFluxSecurityFloorStatus,
	attached bool,
) MFluxExecutionPlan {
	hostMem := a.effectiveHostMemoryBytes()
	v025 := true
	if !attached && binPath != "" {
		v025 = effectiveV025Capability(floor)
	}
	plan, err := ResolveMFluxExecutionPlan(*preset, ImageGenerateRequest{Model: preset.ID}, hostMem, v025)
	if err != nil {
		return MFluxExecutionPlan{
			RecommendedQuantBits: preset.PrequantQuantBits, SelectedQuantBits: preset.PrequantQuantBits,
			PrequantRepo: preset.PrequantRepo, SelectedRepo: preset.UpstreamRepo, UseQuantFlag: true,
			SmallTextEncoderActive: preset.SmallTextEncoderActive, EffectivePeakBytes: preset.EstimatedPeakBytes,
		}
	}
	preset.RecommendedQuantBits = plan.RecommendedQuantBits
	preset.PrequantQuantBits = plan.SelectedQuantBits
	preset.PrequantRepo = plan.PrequantRepo
	preset.SmallTextEncoderActive = plan.SmallTextEncoderActive
	preset.EstimatedPeakBytes = plan.EffectivePeakBytes
	if preset.SupportsEdit {
		preset.EstimatedEditPeakBytes = saturatingAddPeakBytes(plan.EffectivePeakBytes, extraImageEditReferenceBytes)
	}
	preset.CachePreflightSource = ""
	if attached || a == nil {
		return plan
	}
	if a.resolveLocalModelPath(*preset) != "" {
		preset.OfflineCacheReady = optionalBoolPtr(true)
		return plan
	}
	if binPath != "" && (a.cfg.CachePreflight != nil || a.cfg.LocalFilesOnly || airgap.Enabled()) && ctx.Err() == nil {
		preflightReq := BuildMFluxCachePreflightRequest(*preset, plan, 0)
		if res, pfErr := a.probeCachePreflight(ctx, binPath, preflightReq); pfErr == nil {
			preset.CachePreflightSource = MFluxCachePreflightSource
			preset.OfflineCacheReady = optionalBoolPtr(res.OfflineCacheReady)
			if res.OfflineCacheReady && res.SelectedQuantBits > 0 && ValidateMFluxQuantBits(res.SelectedQuantBits, preset.SupportedQuantBits) == nil {
				preset.PrequantQuantBits = res.SelectedQuantBits
				plan.SelectedQuantBits = res.SelectedQuantBits
				plan.EffectivePeakBytes = computePlanPeakBytes(*preset, plan.SelectedQuantBits, plan.SmallTextEncoderActive)
				preset.EstimatedPeakBytes = plan.EffectivePeakBytes
			}
			if res.OfflineCacheReady && strings.HasPrefix(res.SelectedVariant, "prequant_") && strings.TrimSpace(res.SelectedRepo) != "" {
				preset.PrequantRepo = strings.TrimSpace(res.SelectedRepo)
			}
		}
	}
	return plan
}

func (a *MFluxAdapter) effectiveHostMemoryBytes() uint64 {
	if a == nil {
		return 0
	}
	if a.cfg.HostTotalMemoryBytes > 0 {
		return a.cfg.HostTotalMemoryBytes
	}
	if a.arbiter != nil {
		return a.arbiter.Status().HostTotalMemoryBytes
	}
	return 0
}

func effectiveV025Capability(floor MFluxSecurityFloorStatus) bool {
	return floor.MFluxVersion != "" && floor.MFluxV025Capable
}

func checkPresetMinMFluxVersion(preset ImagePreset, req ImageGenerateRequest, floor MFluxSecurityFloorStatus) error {
	minVer := preset.MinMFluxVersion
	if minVer == "" && req.SmallTextEncoder != nil && *req.SmallTextEncoder {
		minVer = MinMFluxV025Version
	}
	if minVer == "" {
		return nil
	}
	ver := strings.TrimSpace(floor.MFluxVersion)
	if atLeast, ok := VersionAtLeast(ver, minVer); ver == "" || !ok || !atLeast {
		return &MFluxVersionUnsupportedError{Code: CodeImageVersionUnsupported, PresetID: preset.ID, DetectedVersion: ver, MinimumVersion: minVer}
	}
	return nil
}
