"""Custom user-registered multimodal models (remote HF/ModelScope & local import)."""

from __future__ import annotations

import hashlib
import os
import re
import signal
import stat
import sys
import threading
import time
import urllib.error
import urllib.parse
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import SCHEMA_EVENT
from .catalog import CROSS_PLATFORM_TARGETS, ENGINES_BY_ID, MODELS_BY_ID, ArtifactSpec, ModelSpec
from .engines import MultimodalError
from .models import (
    NETWORK_READ_CHUNK_BYTES,
    WEIGHT_FILE_SUFFIXES,
    EmitFn,
    _TransferTracker,
    _dir_has_weights,
    _fetch_repo_tree,
    _probe_managed_model,
    cancel_model,
    download_model,
    ordered_endpoints,
    resolve_region,
)
from .state import (
    RuntimePaths,
    TargetLock,
    assert_no_symlink_in_tree,
    atomic_write_json,
    clear_job_record,
    directory_size_bytes,
    read_active_job,
    read_json_bounded,
    recover_interrupted_swap,
    safe_rmtree,
    utc_now_iso,
)

CUSTOM_REGISTRY_SCHEMA_VERSION = 1
CUSTOM_REGISTRY_MAX_ENTRIES = 128
CUSTOM_REGISTRY_MAX_BYTES = 1024 * 1024
CUSTOM_LOCAL_IMPORT_MAX_FILES = 20_000
CUSTOM_ENGINE_STORAGE_BUCKET = "custom"

CUSTOM_MODEL_ID_RE = re.compile(r"^custom-[a-z0-9][a-z0-9._-]{1,62}$")
CUSTOM_REPO_ID_RE = re.compile(
    r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"
)

VALID_CUSTOM_CATEGORIES = frozenset(
    {
        "llm",
        "vlm",
        "embedding",
        "reranker",
        "asr",
        "tts",
        "ocr",
        "image",
        "video",
        "other",
    }
)
VALID_CUSTOM_SOURCES = frozenset({"huggingface", "modelscope", "auto"})

_DARWIN_OS_SYMLINK_ROOTS = frozenset({"/var", "/tmp", "/etc"})


def is_builtin_id(target_id: str) -> bool:
    cleaned = target_id.strip()
    return cleaned in MODELS_BY_ID or cleaned in ENGINES_BY_ID


def validate_custom_model_id(raw_id: str) -> str:
    cleaned = raw_id.strip()
    if is_builtin_id(cleaned):
        raise MultimodalError(
            "BUILTIN_MODEL_PROTECTED",
            f"Built-in model or engine {cleaned!r} cannot be modified or removed via custom registry.",
        )
    if not cleaned or ".." in cleaned or not CUSTOM_MODEL_ID_RE.match(cleaned):
        raise MultimodalError(
            "INVALID_CUSTOM_MODEL_ID",
            "Custom model ID must match ^custom-[a-z0-9][a-z0-9._-]{1,62}$ without path traversal.",
        )
    return cleaned


def validate_repo_id(raw_repo: str) -> str:
    cleaned = raw_repo.strip()
    if not cleaned:
        raise MultimodalError("INVALID_REPO_ID", "Repository ID is required (owner/name).")
    if any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in cleaned):
        raise MultimodalError("INVALID_REPO_ID", "Repository ID must not contain whitespace or control characters.")
    if "://" in cleaned or "@" in cleaned or "\\" in cleaned or "?" in cleaned or "#" in cleaned:
        raise MultimodalError(
            "INVALID_REPO_ID",
            "Repository ID must be in owner/name format without URLs or embedded credentials.",
        )
    if ".." in cleaned or not CUSTOM_REPO_ID_RE.match(cleaned):
        raise MultimodalError(
            "INVALID_REPO_ID",
            "Repository ID must match safe owner/name format.",
        )
    owner, name = cleaned.split("/", 1)
    if owner in (".", "..") or name in (".", ".."):
        raise MultimodalError("INVALID_REPO_ID", "Repository ID contains invalid path segment.")
    return cleaned


def validate_category(raw: Optional[str], *, default: Optional[str] = None) -> Optional[str]:
    if raw is None or not str(raw).strip():
        return default
    cleaned = str(raw).strip().lower()
    if cleaned not in VALID_CUSTOM_CATEGORIES:
        raise MultimodalError(
            "INVALID_CATEGORY",
            f"Unsupported category {cleaned!r}; must be one of {', '.join(sorted(VALID_CUSTOM_CATEGORIES))}.",
        )
    return cleaned


def validate_source(raw: Optional[str], *, default: str = "auto") -> str:
    if raw is None or not str(raw).strip():
        return default
    cleaned = str(raw).strip().lower()
    if cleaned not in VALID_CUSTOM_SOURCES:
        raise MultimodalError(
            "INVALID_SOURCE",
            f"Unsupported source {cleaned!r}; must be huggingface, modelscope, or auto.",
        )
    return cleaned


def derive_custom_model_id(seed: str) -> str:
    raw = seed.strip().lower()
    slug = re.sub(r"[^a-z0-9._-]+", "-", raw)
    slug = re.sub(r"\.{2,}", ".", slug)
    slug = re.sub(r"-{2,}", "-", slug).strip(".-_")
    if not slug or not slug[0].isalnum():
        slug = "model"
    suffix = hashlib.sha256(seed.strip().encode("utf-8")).hexdigest()[:6]
    max_slug_len = 62 - len(suffix) - 1
    trimmed = slug[:max_slug_len].rstrip(".-_") or "model"
    candidate = f"custom-{trimmed}-{suffix}"
    if not CUSTOM_MODEL_ID_RE.match(candidate):
        candidate = f"custom-model-{suffix}"
    return candidate


def _suggest_category(hint_text: str, file_paths: Sequence[str]) -> str:
    haystack = (hint_text + " " + " ".join(file_paths[:64])).lower()
    if "rerank" in haystack or "cross-encoder" in haystack:
        return "reranker"
    if any(k in haystack for k in ("embed", "bge-", "bge_", "e5-", "gte-", "nomic-embed", "sentence-transformer")):
        return "embedding"
    if any(k in haystack for k in ("pp-ocr", "ppocr", "paddleocr", "trocr", "got-ocr", "-ocr", "_ocr", "/ocr")):
        return "ocr"
    if any(k in haystack for k in ("kokoro", "cosyvoice", "chattts", "f5-tts", "fish-speech", "parler-tts", "piper", "-tts", "_tts", "/tts", "vits")):
        return "tts"
    if any(k in haystack for k in ("whisper", "funasr", "sensevoice", "sense-voice", "paraformer", "zipformer", "moonshine", "wav2vec", "-asr", "_asr", "/asr", "-stt", "_stt")):
        return "asr"
    if any(k in haystack for k in ("t2v", "i2v", "wan2", "cogvideo", "ltx-video", "hunyuanvideo", "mlx-video", "text-to-video")):
        return "video"
    if any(k in haystack for k in ("flux", "z-image", "mflux", "sdxl", "stable-diffusion", "text-to-image", "t2i", "kolors")):
        return "image"
    if any(k in haystack for k in ("-vl", "_vl", "vlm", "llava", "minicpm-v", "internvl", "pixtral", "mmproj", "vision-instruct")):
        return "vlm"
    if any(k in haystack for k in (".gguf", "instruct", "chat", "qwen", "llama", "gemma", "mistral", "deepseek", "phi-", "glm", "smollm")):
        return "llm"
    return "other"


def detect_model_profile(
    hint_text: str,
    files: Sequence[Dict[str, Any]],
) -> Dict[str, Any]:
    """Detect weight format, suggested category, compatible engine, and disk size."""
    paths = [str(f.get("path") or "") for f in files if isinstance(f, dict)]
    lower_paths = [p.lower() for p in paths]
    lower_hint = hint_text.strip().lower()

    total_bytes = 0
    weight_files: List[str] = []
    has_onnx = False
    has_gguf = False
    has_safetensors = False
    has_mlx_ext = False
    has_pytorch = False
    has_tokens_txt = False

    for item in files:
        if not isinstance(item, dict):
            continue
        rel = str(item.get("path") or "")
        low = rel.lower()
        size = int(item.get("size") or 0)
        if size > 0:
            total_bytes += size
        if low.endswith("tokens.txt"):
            has_tokens_txt = True
        if low.endswith(WEIGHT_FILE_SUFFIXES):
            weight_files.append(rel)
            if low.endswith((".onnx", ".ort")):
                has_onnx = True
            elif low.endswith(".gguf"):
                has_gguf = True
            elif low.endswith(".mlx"):
                has_mlx_ext = True
            elif low.endswith((".safetensors", ".npz")):
                has_safetensors = True
            elif low.endswith((".bin", ".pth")):
                has_pytorch = True

    suggested_category = _suggest_category(hint_text, paths)
    is_mlx_repo = (
        has_mlx_ext
        or "mlx" in lower_hint
        or "mflux" in lower_hint
        or "omlx" in lower_hint
        or any("weights.00.safetensors" in p for p in lower_paths)
    )
    is_sherpa_repo = (
        "sherpa" in lower_hint
        or (has_onnx and has_tokens_txt)
        or (has_onnx and suggested_category in ("asr", "tts"))
    )

    if has_onnx:
        detected_format = "onnx"
        suggested_engine = "sherpa-onnx" if is_sherpa_repo else "onnx-runtime"
    elif has_gguf:
        detected_format = "gguf"
        suggested_engine = "gguf"
    elif has_safetensors or has_mlx_ext:
        if is_mlx_repo:
            detected_format = "mlx"
            if suggested_category == "image":
                suggested_engine = "mflux"
            elif suggested_category == "video":
                suggested_engine = "mlx-video"
            elif suggested_category in ("asr", "tts"):
                suggested_engine = "mlx-audio"
            else:
                suggested_engine = "omlx"
        else:
            detected_format = "safetensors"
            suggested_engine = "custom"
    elif has_pytorch:
        detected_format = "pytorch"
        suggested_engine = "custom"
    else:
        detected_format = "unknown"
        suggested_engine = "custom"

    estimated_peak_bytes = 0
    if total_bytes > 0:
        overhead = max(256 * 1024 * 1024, int(total_bytes * 0.2))
        estimated_peak_bytes = total_bytes + overhead

    return {
        "detected_format": detected_format,
        "suggested_category": suggested_category,
        "suggested_engine": suggested_engine,
        "estimated_disk_bytes": total_bytes,
        "estimated_peak_bytes": estimated_peak_bytes,
        "file_count": len(files),
        "weight_file_count": len(weight_files),
        "has_weights": len(weight_files) > 0,
        "sample_files": weight_files[:8] if weight_files else paths[:8],
    }


def read_custom_registry(paths: RuntimePaths, *, strict: bool = False) -> List[Dict[str, Any]]:
    """Load custom-models.json without writing or creating directories on disk.

    When strict=True (used by all mutating paths), only genuine ENOENT yields an
    empty list; any I/O error (such as EIO/EACCES), symlink, oversize payload,
    corrupt JSON, or invalid structure raises MultimodalError so existing
    registrations are never silently wiped on write.
    """
    try:
        record = read_json_bounded(
            paths.custom_models_file,
            max_bytes=CUSTOM_REGISTRY_MAX_BYTES,
            trusted_root=paths.state_dir,
            raise_on_io_error=strict,
            raise_on_corrupt=strict,
        )
    except ValueError as exc:
        msg = str(exc)
        if "symlink" in msg.lower() or "escapes trusted root" in msg.lower():
            raise MultimodalError("SYMLINK_FORBIDDEN", msg) from exc
        raise MultimodalError("REGISTRY_CORRUPTED", msg) from exc
    except OSError as exc:
        raise MultimodalError("REGISTRY_READ_FAILED", f"Failed to read custom model registry: {exc}") from exc

    if record is None:
        return []
    raw_entries = record.get("models")
    if not isinstance(raw_entries, list):
        if strict:
            raise MultimodalError(
                "REGISTRY_CORRUPTED",
                "Custom model registry has invalid structure (expected 'models' list).",
            )
        return []
    entries: List[Dict[str, Any]] = []
    seen = set()
    for item in raw_entries:
        if not isinstance(item, dict):
            if strict:
                raise MultimodalError(
                    "REGISTRY_CORRUPTED",
                    "Custom model registry contains a malformed non-object entry.",
                )
            continue
        model_id = str(item.get("id") or "").strip()
        origin = str(item.get("origin") or "").strip()
        if (
            not model_id
            or model_id in seen
            or is_builtin_id(model_id)
            or not CUSTOM_MODEL_ID_RE.match(model_id)
            or origin not in ("remote", "local_import")
        ):
            if strict:
                raise MultimodalError(
                    "REGISTRY_CORRUPTED",
                    f"Custom model registry contains an invalid entry ({model_id!r}).",
                )
            continue
        seen.add(model_id)
        entries.append(dict(item))
    return entries


def _write_custom_registry_locked(paths: RuntimePaths, entries: List[Dict[str, Any]]) -> None:
    """Atomically persist custom-models.json (0600) while holding TargetLock.

    Uses compact UTF-8 serialization with a symmetric byte cap matching
    read_custom_registry so a written registry can never exceed the read limit.
    """
    payload = {
        "schema_version": CUSTOM_REGISTRY_SCHEMA_VERSION,
        "updated_at": utc_now_iso(),
        "models": entries,
    }
    try:
        atomic_write_json(
            paths.custom_models_file,
            payload,
            trusted_root=paths.state_dir,
            compact=True,
            ensure_ascii=False,
            max_bytes=CUSTOM_REGISTRY_MAX_BYTES,
        )
    except ValueError as exc:
        msg = str(exc)
        if "exceeds maximum size" in msg.lower():
            raise MultimodalError("CUSTOM_REGISTRY_TOO_LARGE", msg) from exc
        raise MultimodalError("SYMLINK_FORBIDDEN", msg) from exc


def _custom_remote_model_spec(entry: Dict[str, Any]) -> ModelSpec:
    model_id = str(entry["id"])
    repo_id = str(entry.get("repo_id") or "")
    source = str(entry.get("source") or "auto")
    category = str(entry.get("category") or "other")
    name = str(entry.get("name") or repo_id or model_id)
    est_disk = int(entry.get("estimated_disk_bytes") or 0)
    est_peak = int(entry.get("estimated_peak_bytes") or 0)
    ms_repo = repo_id if source in ("modelscope", "auto") else ""
    return ModelSpec(
        id=model_id,
        name=name,
        engine=CUSTOM_ENGINE_STORAGE_BUCKET,
        modality=category,
        role=category,
        license=str(entry.get("license") or "custom"),
        quantization=str(entry.get("format") or "custom").upper(),
        repo_id=repo_id,
        upstream_repo_id=repo_id,
        artifact_repo_id=repo_id,
        modelscope_repo_id=ms_repo,
        dir_name=model_id,
        estimated_disk_bytes=max(0, est_disk),
        estimated_peak_bytes=max(0, est_peak),
        supported_platforms=CROSS_PLATFORM_TARGETS,
        artifacts=(
            ArtifactSpec(
                repo_id=repo_id,
                modelscope_repo_id=ms_repo,
            ),
        ),
    )


def _assert_no_user_symlinks_in_external_path(target: Path) -> None:
    """Verify neither target nor any user-created ancestor component is a symlink,
    permitting macOS OS-level root firmlinks (/var, /tmp, /etc)."""
    abs_path = Path(os.path.abspath(str(target)))
    cur = Path(abs_path.anchor or "/")
    for part in abs_path.parts[1:]:
        cur = cur / part
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            raise MultimodalError("LOCAL_PATH_NOT_FOUND", f"Directory does not exist: {target}")
        if stat.S_ISLNK(st.st_mode):
            if sys.platform == "darwin" and str(cur) in _DARWIN_OS_SYMLINK_ROOTS and cur != abs_path:
                continue
            raise MultimodalError(
                "SYMLINK_FORBIDDEN",
                f"Refusing to traverse symlink component in local import path: {cur}",
            )


def _validate_local_import_dir(raw_path: str) -> Tuple[str, Dict[str, Any]]:
    cleaned = raw_path.strip()
    if not cleaned or "\x00" in cleaned:
        raise MultimodalError("INVALID_LOCAL_PATH", "Local directory path is required.")
    expanded = os.path.expanduser(cleaned)
    if not os.path.isabs(expanded):
        raise MultimodalError("INVALID_LOCAL_PATH", "Local import path must be an absolute directory path.")
    target = Path(os.path.abspath(expanded))
    _assert_no_user_symlinks_in_external_path(target)

    try:
        st = os.lstat(target)
    except FileNotFoundError as exc:
        raise MultimodalError("LOCAL_PATH_NOT_FOUND", f"Directory does not exist: {target}") from exc
    except OSError as exc:
        raise MultimodalError("INVALID_LOCAL_PATH", f"Cannot access directory: {exc}") from exc

    if stat.S_ISLNK(st.st_mode):
        raise MultimodalError("SYMLINK_FORBIDDEN", "Refusing to import a symlinked directory.")
    if not stat.S_ISDIR(st.st_mode):
        raise MultimodalError("INVALID_LOCAL_PATH", "Local import path must be a directory.")

    root_real = Path(os.path.realpath(str(target)))
    files_meta: List[Dict[str, Any]] = []
    scanned = 0

    def _on_walk_error(exc: OSError) -> None:
        raise MultimodalError("INVALID_LOCAL_PATH", f"Could not scan directory: {exc}") from exc

    for root, dirs, files in os.walk(target, followlinks=False, onerror=_on_walk_error):
        root_path = Path(root)
        for dname in dirs:
            d_path = root_path / dname
            try:
                d_st = os.lstat(d_path)
            except OSError as exc:
                raise MultimodalError("INVALID_LOCAL_PATH", f"Cannot inspect subdirectory: {exc}") from exc
            if stat.S_ISLNK(d_st.st_mode):
                raise MultimodalError(
                    "SYMLINK_FORBIDDEN",
                    f"Refusing to import directory containing symlinked subdirectory: {d_path.name}",
                )
        for fname in files:
            scanned += 1
            if scanned > CUSTOM_LOCAL_IMPORT_MAX_FILES:
                raise MultimodalError(
                    "INVALID_LOCAL_PATH",
                    f"Directory contains too many files (limit {CUSTOM_LOCAL_IMPORT_MAX_FILES}); choose a model folder.",
                )
            f_path = root_path / fname
            try:
                f_st = os.lstat(f_path)
            except OSError as exc:
                raise MultimodalError("INVALID_LOCAL_PATH", f"Cannot inspect file: {exc}") from exc
            if stat.S_ISLNK(f_st.st_mode):
                raise MultimodalError(
                    "SYMLINK_FORBIDDEN",
                    f"Refusing to import directory containing symlinked file: {f_path.name}",
                )
            if not stat.S_ISREG(f_st.st_mode):
                continue
            f_real = Path(os.path.realpath(str(f_path)))
            try:
                f_real.relative_to(root_real)
            except ValueError as exc:
                raise MultimodalError(
                    "SYMLINK_FORBIDDEN",
                    f"File path escapes imported directory root: {f_path.name}",
                ) from exc
            rel = f_path.relative_to(target).as_posix()
            if f_st.st_size > 0 or not rel.lower().endswith(WEIGHT_FILE_SUFFIXES):
                files_meta.append({"path": rel, "size": f_st.st_size})

    # Require at least one non-empty regular non-symlink weight file.
    non_empty_weights = [
        f
        for f in files_meta
        if int(f["size"]) > 0 and str(f["path"]).lower().endswith(WEIGHT_FILE_SUFFIXES)
    ]
    if not non_empty_weights:
        raise MultimodalError(
            "NO_WEIGHT_FILES",
            "Directory contains no non-empty model weight files (.onnx, .ort, .safetensors, .gguf, .bin, .pth, .npz, .mlx).",
        )

    profile = detect_model_profile(target.name, files_meta)
    return str(root_real), profile


def _probe_local_import_readonly(local_path_str: str) -> Tuple[bool, int]:
    """Read-only check whether a locally imported directory still exists and has weights."""
    if not local_path_str:
        return False, 0
    target = Path(local_path_str)
    try:
        _assert_no_user_symlinks_in_external_path(target)
        st = os.lstat(target)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            return False, 0
        if not _dir_has_weights(target):
            return False, 0
        return True, directory_size_bytes(target)
    except (OSError, MultimodalError):
        return False, 0


def probe_custom_model(
    entry: Dict[str, Any],
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
) -> Dict[str, Any]:
    """Project one custom registry entry into its live status view without writing disk."""
    model_id = str(entry["id"])
    origin = str(entry.get("origin") or "remote")
    name = str(entry.get("name") or model_id)
    category = str(entry.get("category") or "other")
    fmt = str(entry.get("format") or "unknown")
    engine = str(entry.get("engine") or "custom")
    source = str(entry.get("source") or "")
    repo_id = str(entry.get("repo_id") or "")
    created_at = str(entry.get("created_at") or "")
    est_disk = int(entry.get("estimated_disk_bytes") or 0)
    est_peak = int(entry.get("estimated_peak_bytes") or 0)
    file_count = int(entry.get("file_count") or 0)

    if origin == "local_import":
        local_path = str(entry.get("local_path") or "")
        intact, measured_bytes = _probe_local_import_readonly(local_path)
        disk_bytes = measured_bytes if intact else int(entry.get("disk_bytes") or 0)
        return {
            "id": model_id,
            "name": name,
            "origin": "local_import",
            "category": category,
            "format": fmt,
            "engine": engine,
            "source": "local",
            "repo_id": "",
            "local_path": local_path,
            "disk_bytes": disk_bytes,
            "estimated_disk_bytes": disk_bytes or est_disk,
            "estimated_peak_bytes": est_peak,
            "file_count": file_count,
            "state": "installed" if intact else "missing",
            "installed": intact,
            "can_remove": True,
            "deletes_files_on_remove": False,
            "created_at": created_at,
            "job": None,
            "error": None
            if intact
            else {
                "code": "LOCAL_PATH_MISSING",
                "message": "Imported folder is missing or no longer contains readable weight files.",
            },
        }

    spec = _custom_remote_model_spec(entry)
    managed_path, manifest = _probe_managed_model(spec, paths)
    job = read_active_job(paths, "model", model_id)

    installed = managed_path is not None
    local_path = str(managed_path) if managed_path is not None else ""
    disk_bytes = 0
    if managed_path is not None:
        if manifest and isinstance(manifest.get("total_bytes"), int) and manifest["total_bytes"] > 0:
            disk_bytes = int(manifest["total_bytes"])
        else:
            disk_bytes = directory_size_bytes(managed_path)
        if manifest and isinstance(manifest.get("file_count"), int) and manifest["file_count"] > 0:
            file_count = int(manifest["file_count"])

    active_job_status = job.get("status") if isinstance(job, dict) else None
    active_job_action = job.get("action") if isinstance(job, dict) else None
    if active_job_status == "running":
        state = "removing" if active_job_action == "remove" else "downloading"
    elif installed:
        state = "installed"
    elif active_job_status == "failed":
        state = "failed"
    else:
        state = "absent"

    error_obj = None
    if state == "failed" and isinstance(job, dict) and isinstance(job.get("error"), dict):
        error_obj = {
            "code": str(job["error"].get("code") or "DOWNLOAD_FAILED"),
            "message": str(job["error"].get("message") or "Custom model download failed."),
        }

    job_view = None
    if active_job_status == "running" and isinstance(job, dict):
        job_view = {
            "id": str(job.get("id") or ""),
            "action": str(job.get("action") or "download"),
            "status": "running",
            "phase": str(job.get("phase") or "download"),
            "done_bytes": int(job.get("done_bytes") or 0),
            "total_bytes": int(job.get("total_bytes") or 0),
            "bytes_per_second": int(job.get("bytes_per_second") or 0),
            "source": str(job.get("source") or ""),
            "started_at": str(job.get("started_at") or ""),
        }

    return {
        "id": model_id,
        "name": name,
        "origin": "remote",
        "category": category,
        "format": fmt,
        "engine": engine,
        "source": source or "auto",
        "repo_id": repo_id,
        "local_path": local_path,
        "disk_bytes": disk_bytes,
        "estimated_disk_bytes": est_disk or disk_bytes,
        "estimated_peak_bytes": est_peak,
        "file_count": file_count,
        "state": state,
        "installed": installed,
        "can_remove": state not in ("removing",),
        "deletes_files_on_remove": True,
        "created_at": created_at,
        "job": job_view,
        "error": error_obj,
    }


def probe_all_custom_models(
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
) -> List[Dict[str, Any]]:
    """Read-only probe of all custom models. Never mutates disk."""
    entries = read_custom_registry(paths)
    return [probe_custom_model(entry, paths, platform_info) for entry in entries]


def probe_custom_repo(
    repo_id: str,
    paths: RuntimePaths,
    *,
    source: str = "auto",
    region: Optional[str] = None,
    hf_endpoint: Optional[str] = None,
    emit: Optional[EmitFn] = None,
) -> Dict[str, Any]:
    """Fetch remote repository tree and detect format, category, engine, and size.

    Streams exact 16 KiB received byte progress when emit is provided and
    flushes terminal transfer_summary on SIGTERM/cancellation so callers always
    observe real network bytes received prior to airgap cutoff or timeout.
    """
    clean_repo = validate_repo_id(repo_id)
    clean_source = validate_source(source, default="auto")
    resolved_region = resolve_region(region)
    endpoints = ordered_endpoints(
        resolved_region,
        explicit_endpoint=hf_endpoint,
        include_modelscope=(clean_source in ("modelscope", "auto")),
        source_override=clean_source,
    )

    last_emit_bytes = 0
    last_emit_at = 0.0

    def _on_transfer_delta(host: str, _delta: int) -> None:
        nonlocal last_emit_bytes, last_emit_at
        if emit is None:
            return
        total = tracker.total_bytes()
        now = time.monotonic()
        crossed_chunk = (total // NETWORK_READ_CHUNK_BYTES) > (
            last_emit_bytes // NETWORK_READ_CHUNK_BYTES
        )
        if last_emit_bytes > 0 and not crossed_chunk and (now - last_emit_at) < 0.25:
            return
        last_emit_bytes = total
        last_emit_at = now
        emit(
            {
                "schema": SCHEMA_EVENT,
                "event": "progress",
                "target_type": "custom_model",
                "target_id": clean_repo,
                "source_host": host,
                "done_bytes": total,
                "transfers": tracker.snapshot("partial", estimated=False),
            }
        )

    tracker = _TransferTracker(on_delta=_on_transfer_delta if emit is not None else None)
    files: List[Dict[str, Any]] = []
    chosen_source = ""
    chosen_endpoint = ""
    fetch_errors: List[str] = []
    cancelled = False

    def _handle_term(_signum: int, _frame: Any) -> None:
        nonlocal cancelled
        cancelled = True
        raise KeyboardInterrupt("cancelled")

    prev_term: Any = None
    on_main_thread = threading.current_thread() is threading.main_thread()
    if on_main_thread:
        prev_term = signal.signal(signal.SIGTERM, _handle_term)

    try:
        for endpoint, ep_source in endpoints:
            try:
                files = _fetch_repo_tree(
                    endpoint,
                    clean_repo,
                    source=ep_source,
                    revision="main",
                    tracker=tracker,
                )
                chosen_source = ep_source
                chosen_endpoint = endpoint
                break
            except MultimodalError as exc:
                if exc.code in ("REDIRECT_BLOCKED", "INVALID_ENDPOINT", "SYMLINK_FORBIDDEN"):
                    transfers = tracker.snapshot("failed", estimated=False)
                    if emit is not None and transfers:
                        emit(
                            {
                                "schema": SCHEMA_EVENT,
                                "event": "transfer_summary",
                                "target_type": "custom_model",
                                "target_id": clean_repo,
                                "transfers": transfers,
                            }
                        )
                    exc.transfers = transfers
                    raise
                fetch_errors.append(f"{ep_source}: {exc.message}")
            except (urllib.error.URLError, OSError) as exc:
                fetch_errors.append(f"{ep_source}: {exc}")

        if not files or not chosen_endpoint:
            transfers = tracker.snapshot("failed", estimated=False)
            if emit is not None and transfers:
                emit(
                    {
                        "schema": SCHEMA_EVENT,
                        "event": "transfer_summary",
                        "target_type": "custom_model",
                        "target_id": clean_repo,
                        "transfers": transfers,
                    }
                )
            raise MultimodalError(
                "NETWORK_UNAVAILABLE",
                f"Could not inspect repository {clean_repo} ({'; '.join(fetch_errors)})",
                transfers=transfers,
            )

        profile = detect_model_profile(clean_repo, files)
        suggested_id = derive_custom_model_id(clean_repo)
        return {
            "repo_id": clean_repo,
            "source": chosen_source,
            "source_host": (urllib.parse.urlparse(chosen_endpoint).hostname or "").lower(),
            "suggested_id": suggested_id,
            "suggested_name": clean_repo.split("/", 1)[1],
            "detected_format": profile["detected_format"],
            "suggested_category": profile["suggested_category"],
            "suggested_engine": profile["suggested_engine"],
            "estimated_disk_bytes": profile["estimated_disk_bytes"],
            "estimated_peak_bytes": profile["estimated_peak_bytes"],
            "file_count": profile["file_count"],
            "weight_file_count": profile["weight_file_count"],
            "has_weights": profile["has_weights"],
            "sample_files": profile["sample_files"],
            "transfers": tracker.snapshot("complete", estimated=False),
        }
    except KeyboardInterrupt as exc:
        transfers = tracker.snapshot("cancelled", estimated=False)
        if emit is not None and transfers:
            emit(
                {
                    "schema": SCHEMA_EVENT,
                    "event": "transfer_summary",
                    "target_type": "custom_model",
                    "target_id": clean_repo,
                    "transfers": transfers,
                }
            )
        code = "CANCELLED" if cancelled else "INTERRUPTED"
        raise MultimodalError(
            code,
            f"Repository probe for {clean_repo} was cancelled.",
            transfers=transfers,
        ) from exc
    finally:
        if on_main_thread and prev_term is not None:
            signal.signal(signal.SIGTERM, prev_term)


def install_custom_remote(
    repo_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
    emit: EmitFn,
    *,
    source: str = "auto",
    category: Optional[str] = None,
    name: Optional[str] = None,
    model_id: Optional[str] = None,
    region: Optional[str] = None,
    hf_endpoint: Optional[str] = None,
    job_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Register and download a remote HuggingFace/ModelScope custom model using Phase 1-3 downloader.

    Global lock order is strictly TargetLock('model', model_id) FIRST, then
    short-lived TargetLock('custom', 'registry') SECOND (never held across
    network I/O). This eliminates install/remove interleaving and orphan weights.
    """
    clean_repo = validate_repo_id(repo_id)
    clean_source = validate_source(source, default="auto")
    explicit_category = validate_category(category, default=None)
    resolved_id = validate_custom_model_id(model_id) if (model_id and model_id.strip()) else derive_custom_model_id(clean_repo)
    display_name = (name or "").strip()[:128] or clean_repo.split("/", 1)[1]
    initial_category = explicit_category or _suggest_category(clean_repo, [])
    install_token = uuid.uuid4().hex

    model_lock = TargetLock(paths, "model", resolved_id)
    try:
        if not model_lock.acquire():
            raise MultimodalError("JOB_RUNNING", f"Custom model {resolved_id!r} already has an active operation.")
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

    try:
        reg_lock = TargetLock(paths, "custom", "registry")
        try:
            if not reg_lock.acquire():
                raise MultimodalError("JOB_RUNNING", "Custom model registry is busy; retry shortly.")
        except ValueError as exc:
            raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

        try:
            entries = read_custom_registry(paths, strict=True)
            existing_idx: Optional[int] = None
            for idx, item in enumerate(entries):
                if item["id"] == resolved_id:
                    existing_idx = idx
                    break
            if existing_idx is not None:
                existing = entries[existing_idx]
                if existing.get("origin") != "remote" or existing.get("repo_id") != clean_repo:
                    raise MultimodalError(
                        "CUSTOM_MODEL_EXISTS",
                        f"Custom model ID {resolved_id!r} already exists for a different source.",
                    )
                entry = dict(existing)
                entry["name"] = display_name
                entry["source"] = clean_source
                entry["install_gen"] = int(existing.get("install_gen") or 0) + 1
                entry["install_token"] = install_token
                if explicit_category is not None:
                    entry["category"] = explicit_category
                entries[existing_idx] = entry
            else:
                if len(entries) >= CUSTOM_REGISTRY_MAX_ENTRIES:
                    raise MultimodalError(
                        "CUSTOM_REGISTRY_FULL",
                        f"Custom model registry reached its limit ({CUSTOM_REGISTRY_MAX_ENTRIES} entries).",
                    )
                entry = {
                    "id": resolved_id,
                    "name": display_name,
                    "origin": "remote",
                    "repo_id": clean_repo,
                    "source": clean_source,
                    "category": initial_category,
                    "format": "unknown",
                    "engine": "custom",
                    "estimated_disk_bytes": 0,
                    "estimated_peak_bytes": 0,
                    "file_count": 0,
                    "install_gen": 1,
                    "install_token": install_token,
                    "created_at": utc_now_iso(),
                }
                entries.append(entry)
            _write_custom_registry_locked(paths, entries)
            expected_gen = int(entry.get("install_gen") or 0)
        finally:
            reg_lock.release()

        spec = _custom_remote_model_spec(entry)
        # Capture download_model's result event so we can enrich custom-models.json
        # before emitting the final result with the full custom_model view.
        buffered_result: List[Dict[str, Any]] = []

        def _intercept_emit(ev: Dict[str, Any]) -> None:
            if ev.get("event") == "result":
                buffered_result.append(ev)
                return
            emit(ev)

        def _verify_entry_before_swap() -> None:
            verify_lock = TargetLock(paths, "custom", "registry")
            try:
                if not verify_lock.acquire():
                    raise MultimodalError("JOB_RUNNING", "Custom model registry is busy during activation.")
            except ValueError as exc:
                raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
            try:
                cur_entries = read_custom_registry(paths, strict=True)
                matched = next((item for item in cur_entries if item["id"] == resolved_id), None)
                matched_gen = int(matched.get("install_gen") or 0) if matched is not None else -1
                if (
                    matched is None
                    or matched.get("origin") != "remote"
                    or matched.get("repo_id") != clean_repo
                    or matched.get("install_token") != install_token
                    or matched_gen != expected_gen
                ):
                    raise MultimodalError(
                        "CUSTOM_MODEL_CONFLICT",
                        f"Custom model {resolved_id!r} registration changed during download; aborting activation.",
                    )
            finally:
                verify_lock.release()

        download_model(
            resolved_id,
            paths,
            platform_info,
            _intercept_emit,
            region=region,
            hf_endpoint=hf_endpoint,
            spec_override=spec,
            source_override=clean_source,
            job_id=job_id,
            model_lock_held=True,
            before_swap=_verify_entry_before_swap,
        )

        # Refresh detected format, engine, category, and size from downloaded directory.
        final_dir = paths.model_dir(CUSTOM_ENGINE_STORAGE_BUCKET, resolved_id)
        scanned_files: List[Dict[str, Any]] = []
        if final_dir.is_dir() and not final_dir.is_symlink():
            for root, dirs, files in os.walk(final_dir, followlinks=False):
                dirs[:] = [d for d in dirs if not (Path(root) / d).is_symlink()]
                for fname in files:
                    if fname == ".complete.json":
                        continue
                    fp = Path(root) / fname
                    try:
                        st = fp.lstat()
                        if stat.S_ISREG(st.st_mode):
                            scanned_files.append(
                                {"path": fp.relative_to(final_dir).as_posix(), "size": st.st_size}
                            )
                    except OSError:
                        continue
        profile = detect_model_profile(clean_repo, scanned_files)

        reg_lock2 = TargetLock(paths, "custom", "registry")
        updated_entry = entry
        if reg_lock2.acquire():
            try:
                entries = read_custom_registry(paths, strict=True)
                for idx, item in enumerate(entries):
                    if (
                        item["id"] == resolved_id
                        and item.get("install_token") == install_token
                        and int(item.get("install_gen") or 0) == expected_gen
                    ):
                        updated_entry = dict(item)
                        updated_entry["format"] = profile["detected_format"]
                        updated_entry["engine"] = profile["suggested_engine"]
                        if explicit_category is None:
                            updated_entry["category"] = profile["suggested_category"]
                        updated_entry["estimated_disk_bytes"] = profile["estimated_disk_bytes"]
                        updated_entry["estimated_peak_bytes"] = profile["estimated_peak_bytes"]
                        updated_entry["file_count"] = profile["file_count"]
                        entries[idx] = updated_entry
                        _write_custom_registry_locked(paths, entries)
                        break
            finally:
                reg_lock2.release()

        view = probe_custom_model(updated_entry, paths, platform_info)
        if buffered_result:
            final_ev = dict(buffered_result[-1])
            final_ev["custom_model"] = view
            emit(final_ev)
        else:
            emit(
                {
                    "schema": SCHEMA_EVENT,
                    "event": "result",
                    "target_type": "custom_model",
                    "target_id": resolved_id,
                    "custom_model": view,
                }
            )
        return view
    finally:
        model_lock.release()


def import_custom_local(
    local_path: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
    *,
    category: Optional[str] = None,
    name: Optional[str] = None,
    model_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Safely register an existing local weights directory in read-only reference mode."""
    real_dir, profile = _validate_local_import_dir(local_path)
    explicit_category = validate_category(category, default=None)
    resolved_category = explicit_category or str(profile["suggested_category"])
    folder_name = Path(real_dir).name or "local-model"
    display_name = (name or "").strip()[:128] or folder_name
    resolved_id = (
        validate_custom_model_id(model_id)
        if (model_id and model_id.strip())
        else derive_custom_model_id(f"local-{folder_name}-{real_dir}")
    )

    model_lock = TargetLock(paths, "model", resolved_id)
    try:
        if not model_lock.acquire():
            raise MultimodalError("JOB_RUNNING", f"Custom model {resolved_id!r} already has an active operation.")
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

    try:
        reg_lock = TargetLock(paths, "custom", "registry")
        try:
            if not reg_lock.acquire():
                raise MultimodalError("JOB_RUNNING", "Custom model registry is busy; retry shortly.")
        except ValueError as exc:
            raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

        try:
            entries = read_custom_registry(paths, strict=True)
            for item in entries:
                if item["id"] == resolved_id:
                    raise MultimodalError(
                        "CUSTOM_MODEL_EXISTS",
                        f"Custom model ID {resolved_id!r} is already registered.",
                    )
                if item.get("origin") == "local_import" and item.get("local_path") == real_dir:
                    raise MultimodalError(
                        "CUSTOM_MODEL_EXISTS",
                        f"Directory is already imported as {item['id']!r}.",
                    )
            if len(entries) >= CUSTOM_REGISTRY_MAX_ENTRIES:
                raise MultimodalError(
                    "CUSTOM_REGISTRY_FULL",
                    f"Custom model registry reached its limit ({CUSTOM_REGISTRY_MAX_ENTRIES} entries).",
                )
            entry: Dict[str, Any] = {
                "id": resolved_id,
                "name": display_name,
                "origin": "local_import",
                "category": resolved_category,
                "format": profile["detected_format"],
                "engine": profile["suggested_engine"],
                "source": "local",
                "repo_id": "",
                "local_path": real_dir,
                "disk_bytes": int(profile["estimated_disk_bytes"]),
                "estimated_disk_bytes": int(profile["estimated_disk_bytes"]),
                "estimated_peak_bytes": int(profile["estimated_peak_bytes"]),
                "file_count": int(profile["file_count"]),
                "created_at": utc_now_iso(),
            }
            entries.append(entry)
            _write_custom_registry_locked(paths, entries)
        finally:
            reg_lock.release()
    finally:
        model_lock.release()

    return probe_custom_model(entry, paths, platform_info)


def cancel_custom_model(
    model_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
) -> Dict[str, Any]:
    """Cancel only an in-flight remote download without deleting installed weights or registry entries."""
    clean_id = validate_custom_model_id(model_id)
    entries = read_custom_registry(paths, strict=True)
    matched = next((item for item in entries if item["id"] == clean_id), None)
    if matched is None:
        raise MultimodalError("MODEL_UNKNOWN", f"Unknown custom model: {clean_id}")
    origin = str(matched.get("origin") or "remote")
    cancelled_job = False
    if origin == "remote":
        job = read_active_job(paths, "model", clean_id)
        if isinstance(job, dict) and job.get("status") == "running":
            cancelled_job = True
            spec = _custom_remote_model_spec(matched)
            cancel_model(clean_id, paths, platform_info, spec_override=spec)
    view = probe_custom_model(matched, paths, platform_info)
    return {
        "id": clean_id,
        "origin": origin,
        "removed": False,
        "deleted_files": False,
        "cancelled": cancelled_job,
        "already_installed": bool(view.get("installed")) and not cancelled_job,
        "model": view,
    }


def remove_custom_model(
    model_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
) -> Dict[str, Any]:
    """Remove a custom model entry.

    Uses the same global lock order as install_custom_remote: TargetLock('model', id)
    FIRST, then TargetLock('custom', 'registry') SECOND. Never races an in-flight
    install (returns JOB_RUNNING while install holds the model lock).

    - For origin == 'local_import': ONLY deletes the registry entry in
      custom-models.json. NEVER deletes or modifies the user's external folder!
    - For origin == 'remote': deletes managed weights under
      <baseDir>/multimodal/custom/<model_id> and deletes the registry entry.
    """
    clean_id = validate_custom_model_id(model_id)

    model_lock = TargetLock(paths, "model", clean_id)
    try:
        if not model_lock.acquire():
            raise MultimodalError("JOB_RUNNING", f"Custom model {clean_id!r} has an active operation.")
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

    try:
        reg_lock = TargetLock(paths, "custom", "registry")
        try:
            if not reg_lock.acquire():
                raise MultimodalError("JOB_RUNNING", "Custom model registry is busy; retry shortly.")
        except ValueError as exc:
            raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

        try:
            entries = read_custom_registry(paths, strict=True)
            matched = next((item for item in entries if item["id"] == clean_id), None)
            if matched is None:
                raise MultimodalError("MODEL_UNKNOWN", f"Unknown custom model: {clean_id}")

            origin = str(matched.get("origin") or "remote")
            deleted_files = False
            if origin == "remote":
                final_dir = paths.model_dir(CUSTOM_ENGINE_STORAGE_BUCKET, clean_id)
                trusted_root = paths.trusted_root_for(final_dir, paths.base_dir)
                recover_interrupted_swap(final_dir, trusted_root, clean_id)
                if final_dir.exists() or final_dir.is_symlink():
                    try:
                        safe_rmtree(final_dir, trusted_root)
                        deleted_files = True
                    except ValueError as exc:
                        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
            # For origin == "local_import": strictly ZERO filesystem operations on local_path!

            clear_job_record(paths, "model", clean_id)
            remaining = [item for item in entries if item["id"] != clean_id]
            _write_custom_registry_locked(paths, remaining)
            return {
                "id": clean_id,
                "origin": origin,
                "removed": True,
                "deleted_files": deleted_files,
            }
        finally:
            reg_lock.release()
    finally:
        model_lock.release()
