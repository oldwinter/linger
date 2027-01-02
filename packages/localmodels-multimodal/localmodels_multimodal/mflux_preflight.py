"""Authoritative huggingface_hub local_files_only=True preflight and CLI policy for mflux v0.25.0+."""

from __future__ import annotations

import fnmatch
import os
from pathlib import Path
import re
import sys
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from .catalog import GIB, MIB, MODELS_BY_ID, ModelSpec
from .engines import MultimodalError

MFLUX_PREFLIGHT_SOURCE = "huggingface_hub_local_files_only"
MFLUX_SUPPORTED_QUANT_BITS: Tuple[int, ...] = (3, 4, 5, 6, 8)
MFLUX_DEFAULT_24GB_TIER_BYTES = 24 * GIB
MFLUX_SMALL_TEXT_ENCODER_SAVINGS_GB = 15.4
MFLUX_Q8_PEAK_UPLIFT_BYTES = 3 * GIB
MFLUX_IRIS_Q8_PEAK_UPLIFT_BYTES = 2 * GIB
MFLUX_EDIT_REFERENCE_OVERHEAD_BYTES = 512 * MIB

# Verified from mflux 0.25.0 zen_image_edit_weights.py:39.
MFLUX_SMALL_TEXT_ENCODER_REPO_ID = "AiArtLab/zen-image-edit"
MFLUX_SMALL_TEXT_ENCODER_SNAPSHOT_PATTERNS: Tuple[str, ...] = (
    "processor/*",
    "text_encoder/config.json",
    "text_encoder/model.safetensors",
    "transformer/config.json",
    "transformer/diffusion_pytorch_model.safetensors.index.json",
)

# Verified from mflux 0.25.0 model_config.py / prequantized_resolution.py.
MFLUX_V025_REPO_STEMS: Dict[str, str] = {
    "dev": "flux-1-dev", "schnell": "flux-1-schnell", "dev-kontext": "flux-1-dev-kontext",
    "flux2-klein-4b": "flux2-klein-4b", "flux2-klein-9b": "flux2-klein-9b",
    "qwen-image": "qwen-image-2512", "qwen-image-edit": "qwen-image-edit-2509",
    "qwen-image-edit-2511": "qwen-image-edit-2511", "z-image": "z-image-base", "z-image-turbo": "z-image-turbo",
}

# Verified from mflux 0.25.0 mflux/models/common/resolution/model_revisions.py.
MFLUX_V025_PINNED_REVISIONS: Dict[str, str] = {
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

_SAFE_REPO_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$")
_WEIGHT_FILE_SUFFIXES: Tuple[str, ...] = (".safetensors", ".bin", ".npz", ".gguf", ".mlx", ".pt", ".pth")
_BLOCKED_CLI_FLAGS = frozenset({
    "--host", "--bind", "--listen", "--port", "--model", "--base-model", "--model-dir",
    "--model-path", "--path", "--output", "--output-path", "--image-paths", "--prompt",
    "--prompt-file", "--negative-prompt", "--guidance", "--guide-scale", "--quantize",
    "--small-text-encoder", "--mcp-config", "--api-key", "--auth", "--headless",
    "--ssl-keyfile", "--ssl-certfile", "--config", "-H", "-b", "-p", "-m", "-o", "-q",
})


def mflux_prequant_repo_for_model(model_name: str, quant_bits: int) -> str:
    if quant_bits not in MFLUX_SUPPORTED_QUANT_BITS:
        return ""
    stem = MFLUX_V025_REPO_STEMS.get((model_name or "").strip().lower(), "")
    return f"mflux-community/{stem}-mflux-q{quant_bits}" if stem else ""


def resolve_mflux_repo_revision(repo_id: str) -> Optional[str]:
    """Resolve pinned revision from installed mflux ModelRevisions or v0.25.0 fallback."""
    try:
        from mflux.models.common.resolution.model_revisions import ModelRevisions  # type: ignore[import-not-found]
        rev = ModelRevisions.get(repo_id)
        return (str(rev).strip() or None) if rev is not None else None
    except Exception:
        return MFLUX_V025_PINNED_REVISIONS.get(repo_id)


def resolve_mflux_cache_dir() -> Path:
    """Resolve MFLUX_CACHE_DIR identically to mflux 0.25.0 defaults.py."""
    env_dir = os.environ.get("MFLUX_CACHE_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    try:
        from mflux.cli.defaults.defaults import MFLUX_CACHE_DIR as mflux_dir  # type: ignore[import-not-found]
        if mflux_dir:
            return Path(mflux_dir)
    except Exception:
        pass
    try:
        import platformdirs  # type: ignore[import-not-found]
        return Path(platformdirs.user_cache_dir(appname="mflux"))
    except Exception:
        pass
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Caches" / "mflux"
    xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
    return (Path(xdg) / "mflux") if xdg else (Path.home() / ".cache" / "mflux")


def is_zen_text_fusion_cached(zen_revision: Optional[str] = None, mflux_cache_dir: Optional[str] = None) -> bool:
    """Verify MFLUX_CACHE_DIR/zen-image-edit/<rev>/text_fusion.safetensors exists locally."""
    rev = str((zen_revision if zen_revision is not None else resolve_mflux_repo_revision(MFLUX_SMALL_TEXT_ENCODER_REPO_ID)) or "main").strip()
    if not rev or "/" in rev or "\\" in rev or ".." in rev:
        return False
    base = Path(mflux_cache_dir).expanduser().resolve() if mflux_cache_dir else resolve_mflux_cache_dir()
    target = base / "zen-image-edit" / rev / "text_fusion.safetensors"
    try:
        return target.is_file() and target.stat().st_size > 0
    except OSError:
        return False


def is_valid_hf_repo_id(repo_id: str) -> bool:
    if not isinstance(repo_id, str):
        return False
    cleaned = repo_id.strip()
    if not cleaned or len(cleaned) > 160 or not cleaned.isascii() or ".." in cleaned or "\\" in cleaned or cleaned.startswith("-"):
        return False
    return bool(_SAFE_REPO_ID_RE.match(cleaned))


def validate_quant_bits(quant_bits: Optional[int], supported_quant_bits: Sequence[int] = (4, 8)) -> Optional[int]:
    if quant_bits is None:
        return None
    if isinstance(quant_bits, bool) or not isinstance(quant_bits, int):
        raise MultimodalError("INVALID_QUANTIZATION", "Quantization bits must be an integer.")
    allowed = tuple(b for b in supported_quant_bits if b in MFLUX_SUPPORTED_QUANT_BITS) or (4, 8)
    if quant_bits not in allowed:
        raise MultimodalError("INVALID_QUANTIZATION", f"Unsupported mflux quantization bits {quant_bits}; supported values: {', '.join(str(b) for b in allowed)}.")
    return quant_bits


def select_mflux_quant_bits(
    host_memory_bytes: int, requested_quant_bits: Optional[int] = None, supported_quant_bits: Sequence[int] = (4, 8)
) -> int:
    allowed = tuple(sorted({b for b in supported_quant_bits if b in MFLUX_SUPPORTED_QUANT_BITS})) or (4, 8)
    validated = validate_quant_bits(requested_quant_bits, allowed)
    if validated is not None:
        return validated
    if host_memory_bytes <= 0 or host_memory_bytes <= MFLUX_DEFAULT_24GB_TIER_BYTES:
        return 4 if 4 in allowed else allowed[0]
    return 8 if 8 in allowed else allowed[-1]


def should_enable_small_text_encoder(
    supports_small_text_encoder: bool, host_memory_bytes: int, mflux_v025_capable: bool = True, requested: Optional[bool] = None
) -> bool:
    if not supports_small_text_encoder or not mflux_v025_capable:
        return False
    if requested is not None:
        return bool(requested)
    return host_memory_bytes <= 0 or host_memory_bytes <= MFLUX_DEFAULT_24GB_TIER_BYTES


def estimate_mflux_peak_bytes(spec: ModelSpec, quant_bits: int, small_text_encoder_active: bool, is_edit: bool = False) -> int:
    base = spec.estimated_peak_bytes
    if spec.supports_small_text_encoder and not small_text_encoder_active and spec.full_text_encoder_peak_bytes > base:
        base = spec.full_text_encoder_peak_bytes
    if quant_bits >= 8:
        base += MFLUX_IRIS_Q8_PEAK_UPLIFT_BYTES if spec.no_vae else MFLUX_Q8_PEAK_UPLIFT_BYTES
    if is_edit and spec.supports_edit:
        base += MFLUX_EDIT_REFERENCE_OVERHEAD_BYTES
    return base


def _load_hf_hub_module(hf_hub_module: Any = None) -> Any:
    if hf_hub_module is not None:
        return hf_hub_module
    try:
        import huggingface_hub  # type: ignore[import-not-found]
        return huggingface_hub
    except Exception:
        return None


def _snapshot_has_required_files(snap_dir: str, allow_patterns: Optional[Sequence[str]] = None) -> bool:
    if not snap_dir or not os.path.isdir(snap_dir):
        return False
    rel_files: List[str] = []
    has_weight = False
    try:
        for root, _dirs, files in os.walk(snap_dir):
            for fname in files:
                full = os.path.join(root, fname)
                try:
                    if not os.path.isfile(full) or os.path.getsize(full) <= 0:
                        continue
                except OSError:
                    continue
                rel_files.append(os.path.relpath(full, snap_dir).replace(os.sep, "/"))
                if fname.lower().endswith(_WEIGHT_FILE_SUFFIXES):
                    has_weight = True
    except OSError:
        return False
    if not has_weight:
        return False
    for pat in allow_patterns or ():
        norm_pat = str(pat or "").strip().replace("\\", "/")
        if norm_pat and not any(fnmatch.fnmatch(rel, norm_pat) for rel in rel_files):
            return False
    return True


def _dir_has_materialized_weights(directory: str) -> bool:
    cleaned = (directory or "").strip()
    if not cleaned or os.path.islink(cleaned) or not os.path.isdir(cleaned):
        return False
    try:
        for root, dirs, files in os.walk(cleaned, followlinks=False):
            if any(os.path.islink(os.path.join(root, d)) for d in dirs):
                return False
            for fname in files:
                full, lower = os.path.join(root, fname), fname.lower()
                if os.path.islink(full) or lower.endswith((".part", ".part.meta.json")):
                    return False
                if lower.endswith(_WEIGHT_FILE_SUFFIXES):
                    try:
                        if os.path.isfile(full) and os.path.getsize(full) > 0:
                            return True
                    except OSError:
                        continue
    except OSError:
        return False
    return False


def _check_hf_repo_cached_internal(
    repo_id: str, *, revision: Optional[str] = None, cache_dir: Optional[str] = None,
    allow_patterns: Optional[Sequence[str]] = None, hf_hub_module: Any = None,
) -> Dict[str, Any]:
    def _res(cached: bool, avail: bool, reason: str, snap: str = "") -> Dict[str, Any]:
        return {"repo_id": str(repo_id or ""), "cached": cached, "snapshot_path": snap,
                "source": MFLUX_PREFLIGHT_SOURCE, "huggingface_hub_available": avail, "reason": reason}

    if not is_valid_hf_repo_id(repo_id):
        return _res(False, False, "invalid_repo_id")
    hf_hub = _load_hf_hub_module(hf_hub_module)
    if hf_hub is None:
        return _res(False, False, "huggingface_hub_unavailable")
    snapshot_fn = getattr(hf_hub, "snapshot_download", None)
    if not callable(snapshot_fn):
        return _res(False, False, "huggingface_hub_snapshot_download_unavailable")

    effective_rev = revision.strip() if isinstance(revision, str) and revision.strip() else resolve_mflux_repo_revision(repo_id)
    kwargs: Dict[str, Any] = {"repo_id": repo_id, "revision": effective_rev, "local_files_only": True}
    if cache_dir:
        kwargs["cache_dir"] = cache_dir
    if allow_patterns:
        kwargs["allow_patterns"] = list(allow_patterns)

    prev_hf, prev_tf = os.environ.get("HF_HUB_OFFLINE"), os.environ.get("TRANSFORMERS_OFFLINE")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    try:
        snap_path = snapshot_fn(**kwargs)
        if isinstance(snap_path, (str, os.PathLike)):
            snap_str = os.fspath(snap_path).strip()
            if snap_str and _snapshot_has_required_files(snap_str, allow_patterns):
                return _res(True, True, "", snap_str)
            if snap_str and os.path.isdir(snap_str):
                return _res(False, True, "incomplete_snapshot_weights")
    except Exception:
        pass
    finally:
        for key, prev in (("HF_HUB_OFFLINE", prev_hf), ("TRANSFORMERS_OFFLINE", prev_tf)):
            if prev is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = prev
    return _res(False, True, "not_cached_locally")


def check_hf_repo_cached(
    repo_id: str, *, revision: Optional[str] = None, cache_dir: Optional[str] = None,
    allow_patterns: Optional[Sequence[str]] = None, hf_hub_module: Any = None,
) -> Dict[str, Any]:
    res = _check_hf_repo_cached_internal(
        repo_id, revision=revision, cache_dir=cache_dir, allow_patterns=allow_patterns, hf_hub_module=hf_hub_module
    )
    res.pop("snapshot_path", None)
    return res


def _candidate_variants(spec: ModelSpec, recommended_bits: int, requested_bits: Optional[int]) -> List[Tuple[str, int, str, bool]]:
    candidates: List[Tuple[str, int, str, bool]] = []
    seen_repos = set()

    def _add(variant: str, bits: int, repo: str, use_quant: bool) -> None:
        if repo and repo not in seen_repos and is_valid_hf_repo_id(repo):
            seen_repos.add(repo)
            candidates.append((variant, bits, repo, use_quant))

    if requested_bits is not None:
        _add(f"prequant_q{requested_bits}", requested_bits, spec.prequant_repo_for_bits(requested_bits), True)
        _add("upstream_full", requested_bits, spec.effective_upstream_repo_id(), True)
        return candidates
    _add(f"prequant_q{recommended_bits}", recommended_bits, spec.prequant_repo_for_bits(recommended_bits), True)
    for bits, repo in sorted(((b, r) for b, r in spec.prequant_repos if 0 < b < recommended_bits), key=lambda x: x[0], reverse=True):
        _add(f"prequant_q{bits}", bits, repo, True)
    _add("upstream_full", recommended_bits, spec.effective_upstream_repo_id(), True)
    return candidates


def preflight_mflux_model(
    model_id: str, *, host_memory_bytes: int = 0, requested_quant_bits: Optional[int] = None,
    small_text_encoder: Optional[bool] = None, mflux_v025_capable: bool = True, offline: bool = False,
    managed_model_path: str = "", cache_dir: Optional[str] = None, hf_hub_module: Any = None,
) -> Dict[str, Any]:
    spec = MODELS_BY_ID.get((model_id or "").strip().lower())
    if spec is None or spec.engine != "mflux":
        raise MultimodalError("MODEL_UNKNOWN", f"Unknown mflux model: {model_id}")

    supported_bits = spec.supported_quant_bits or (4, 8)
    recommended_bits = select_mflux_quant_bits(host_memory_bytes, None, supported_bits)
    selected_bits = select_mflux_quant_bits(host_memory_bytes, requested_quant_bits, supported_bits)
    ste_active = should_enable_small_text_encoder(
        spec.supports_small_text_encoder, host_memory_bytes, mflux_v025_capable=mflux_v025_capable, requested=small_text_encoder
    )
    target_prequant_repo = spec.prequant_repo_for_bits(selected_bits)
    target_default_repo = target_prequant_repo or spec.effective_upstream_repo_id()
    managed_ready = _dir_has_materialized_weights((managed_model_path or "").strip())

    ste_repo = (spec.small_text_encoder_repo_id or MFLUX_SMALL_TEXT_ENCODER_REPO_ID) if ste_active else ""
    ste_cached, hf_available = True, False
    if ste_active and ste_repo:
        ste_rev = resolve_mflux_repo_revision(ste_repo)
        ste_probe = check_hf_repo_cached(
            ste_repo, revision=ste_rev, cache_dir=cache_dir, allow_patterns=MFLUX_SMALL_TEXT_ENCODER_SNAPSHOT_PATTERNS, hf_hub_module=hf_hub_module
        )
        hf_available = hf_available or bool(ste_probe.get("huggingface_hub_available"))
        ste_cached = bool(ste_probe.get("cached")) and (is_zen_text_fusion_cached(ste_rev) if ste_repo == MFLUX_SMALL_TEXT_ENCODER_REPO_ID else True)

    cached_variants: List[Dict[str, Any]] = []
    chosen_variant = f"prequant_q{selected_bits}" if target_prequant_repo else "upstream_full"
    chosen_repo, chosen_bits = target_default_repo, selected_bits
    use_quant_flag = not (managed_ready and bool(spec.prequant_repos))
    offline_ready, offline_reason = False, ""

    if managed_ready:
        chosen_variant = "managed_local_path"
        if ste_active and ste_repo and not ste_cached:
            offline_reason = "small_text_encoder_not_cached_locally"
        else:
            offline_ready = True
    else:
        for variant_name, bits, repo_id, quant_flag in _candidate_variants(
            spec, recommended_bits, validate_quant_bits(requested_quant_bits, supported_bits)
        ):
            probe = check_hf_repo_cached(repo_id, cache_dir=cache_dir, hf_hub_module=hf_hub_module)
            hf_available = hf_available or bool(probe.get("huggingface_hub_available"))
            if probe.get("cached"):
                cached_variants.append({"variant": variant_name, "quant_bits": bits, "repo_id": repo_id})
                if not offline_ready:
                    chosen_variant, chosen_bits, chosen_repo, use_quant_flag = variant_name, bits, repo_id, quant_flag
                    offline_ready = True
        if offline_ready and ste_active and ste_repo and not ste_cached:
            offline_ready, offline_reason = False, "small_text_encoder_not_cached_locally"
        elif not offline_ready:
            offline_reason = "not_cached_locally" if hf_available else "huggingface_hub_unavailable"

    return {
        "model_id": spec.id,
        "source": MFLUX_PREFLIGHT_SOURCE,
        "cache_preflight_source": MFLUX_PREFLIGHT_SOURCE,
        "huggingface_hub_available": hf_available,
        "offline": bool(offline),
        "recommended_quant_bits": recommended_bits,
        "prequant_quant_bits": chosen_bits,
        "selected_quant_bits": chosen_bits,
        "prequant_repo": target_prequant_repo,
        "selected_repo": chosen_repo,
        "selected_variant": chosen_variant,
        "use_quant_flag": use_quant_flag,
        "supports_small_text_encoder": spec.supports_small_text_encoder,
        "small_text_encoder_active": ste_active,
        "small_text_encoder_savings_gb": spec.small_text_encoder_savings_gb if spec.supports_small_text_encoder else 0.0,
        "small_text_encoder_repo": ste_repo,
        "small_text_encoder_cached": ste_cached if ste_active else None,
        "default_steps": spec.default_steps,
        "no_vae": spec.no_vae,
        "estimated_peak_bytes": estimate_mflux_peak_bytes(spec, chosen_bits, ste_active, is_edit=False),
        "offline_cache_ready": offline_ready,
        "offline_cache_reason": offline_reason,
        "cached_variants": cached_variants,
    }


def _validate_safe_cli_path(label: str, raw: str) -> str:
    cleaned = (raw or "").strip()
    if not cleaned:
        raise MultimodalError("INVALID_INPUT", f"{label} must be non-empty.")
    if "\x00" in cleaned or "\r" in cleaned or "\n" in cleaned:
        raise MultimodalError("INVALID_INPUT", f"{label} contains forbidden control characters.")
    if cleaned.startswith("-"):
        raise MultimodalError("INVALID_INPUT", f"{label} must not start with '-'.")
    if any(seg == ".." for seg in cleaned.replace("\\", "/").split("/")):
        raise MultimodalError("INVALID_INPUT", f"{label} must not contain path traversal segments.")
    return cleaned


def _validate_extra_cli_args(extra_args: Iterable[str]) -> List[str]:
    out: List[str] = []
    for raw in extra_args:
        if not isinstance(raw, str):
            raise MultimodalError("INVALID_INPUT", "Extra CLI argument must be a string.")
        token = raw.strip()
        if not token:
            continue
        if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in token):
            raise MultimodalError("INVALID_INPUT", "Extra CLI argument contains control characters.")
        if token.startswith("@"):
            raise MultimodalError("INVALID_INPUT", "Response-file '@' arguments are forbidden.")
        flag_name = token.split("=", 1)[0]
        if flag_name in _BLOCKED_CLI_FLAGS or (flag_name.startswith("-") and len(flag_name) > 2 and not flag_name.startswith("--") and flag_name[:2] in _BLOCKED_CLI_FLAGS):
            raise MultimodalError("INVALID_INPUT", f"CLI flag {flag_name!r} is managed by LingerX and cannot be overridden.")
        out.append(token)
    return out


def build_mflux_cli_args(
    spec: ModelSpec, *, prompt: str, output_path: str, width: int = 1024, height: int = 1024,
    steps: Optional[int] = None, quant_bits: Optional[int] = None, host_memory_bytes: int = 0,
    small_text_encoder: Optional[bool] = None, mflux_v025_capable: bool = True, managed_model_path: str = "",
    ref_image_path: str = "", negative_prompt: str = "", guidance: Optional[float] = None,
    seed: Optional[int] = None, extra_args: Sequence[str] = (),
) -> List[str]:
    del negative_prompt
    if spec.engine != "mflux":
        raise MultimodalError("MODEL_UNKNOWN", f"Model {spec.id} is not an mflux model.")
    clean_prompt = (prompt or "").strip()
    if not clean_prompt or "\x00" in clean_prompt:
        raise MultimodalError("INVALID_INPUT", "Prompt must be non-empty without NUL bytes.")
    clean_output = _validate_safe_cli_path("output_path", output_path)
    if width < 256 or width > 2048 or width % 16 != 0 or height < 256 or height > 2048 or height % 16 != 0:
        raise MultimodalError("INVALID_INPUT", "Width and height must be in [256, 2048] and divisible by 16.")
    resolved_steps = spec.default_steps if steps is None or steps == 0 else int(steps)
    if resolved_steps < 1 or resolved_steps > 50:
        raise MultimodalError("INVALID_INPUT", "Steps must be between 1 and 50.")

    resolved_bits = select_mflux_quant_bits(host_memory_bytes, quant_bits, spec.supported_quant_bits or (4, 8))
    ste_active = should_enable_small_text_encoder(
        spec.supports_small_text_encoder, host_memory_bytes, mflux_v025_capable=mflux_v025_capable, requested=small_text_encoder
    )
    clean_local = _validate_safe_cli_path("managed_model_path", managed_model_path) if (managed_model_path and managed_model_path.strip()) else ""
    clean_ref = ""
    if ref_image_path and ref_image_path.strip():
        if not spec.supports_edit:
            raise MultimodalError("INVALID_INPUT", f"Model {spec.id} does not support reference image editing.")
        clean_ref = _validate_safe_cli_path("ref_image_path", ref_image_path)

    args: List[str] = []
    if clean_local:
        args.extend(["--model", clean_local])
        if spec.id not in ("z-image-turbo", "iris-3b"):
            args.extend(["--base-model", spec.id])
    elif spec.id not in ("z-image-turbo", "iris-3b"):
        args.extend(["--model", spec.id])
    if clean_ref:
        args.extend(["--image-paths", clean_ref])
    if ste_active:
        args.append("--small-text-encoder")
    args.extend([f"--prompt={clean_prompt}", "--width", str(width), "--height", str(height), "--steps", str(resolved_steps)])
    if not (clean_local and bool(spec.prequant_repos)):
        args.extend(["-q", str(resolved_bits)])
    args.extend(["--output", clean_output])
    if seed is not None:
        if int(seed) < 0:
            raise MultimodalError("INVALID_INPUT", "Seed must be non-negative.")
        args.extend(["--seed", str(int(seed))])
    if spec.id == "qwen-image-2.1" and guidance is not None:
        args.extend(["--guidance", str(guidance)])
    elif spec.id == "flux2-klein-4b" and guidance is not None and float(guidance) == 1.0:
        args.extend(["--guidance", "1.0"])
    args.extend(_validate_extra_cli_args(extra_args))
    return args
