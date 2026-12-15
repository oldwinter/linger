"""Region-aware Hugging Face weight downloader, verifier, and removal for non-LLM models."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import signal
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from . import SCHEMA_EVENT
from .catalog import MODELS, MODELS_BY_ID, ModelSpec
from .engines import MultimodalError
from .state import (
    RuntimePaths,
    TargetLock,
    atomic_write_json,
    clear_job_record,
    directory_size_bytes,
    ensure_private_dir,
    read_active_job,
    read_json_bounded,
    safe_rmtree,
    terminate_process_group,
    utc_now_iso,
    write_job_record,
)

EmitFn = Callable[[Dict[str, Any]], None]

DISK_HEADROOM_BYTES = 512 * 1024 * 1024
CHUNK_SIZE_BYTES = 256 * 1024
PROGRESS_EMIT_INTERVAL_SECONDS = 0.35
MAX_TREE_RESPONSE_BYTES = 8 * 1024 * 1024
HTTP_TIMEOUT_SECONDS = 30
MAX_REDIRECTS = 5

ALLOWED_HF_HOSTS = frozenset(
    {
        "huggingface.co",
        "www.huggingface.co",
        "hf-mirror.com",
        "www.hf-mirror.com",
    }
)


def _is_loopback_host(host: str) -> bool:
    lower = host.strip().lower().strip("[]")
    return lower in ("127.0.0.1", "localhost", "::1")


def _validate_hf_endpoint(raw_url: str, allow_loopback: bool = False) -> Tuple[str, str]:
    parsed = urllib.parse.urlparse(raw_url.strip())
    host = (parsed.hostname or "").lower()
    if parsed.username or parsed.password:
        raise MultimodalError("INVALID_ENDPOINT", "Download endpoint must not embed credentials.")
    if allow_loopback and _is_loopback_host(host) and parsed.scheme in ("http", "https"):
        source = "huggingface"
        return raw_url.rstrip("/"), source
    if parsed.scheme != "https" or host not in ALLOWED_HF_HOSTS:
        raise MultimodalError("INVALID_ENDPOINT", f"Disallowed download endpoint host: {host or 'empty'}")
    source = "hf-mirror" if "hf-mirror" in host else "huggingface"
    return f"https://{host}", source


def resolve_region(explicit_region: Optional[str] = None) -> str:
    if explicit_region and explicit_region.strip().lower() in ("cn", "global"):
        return explicit_region.strip().lower()
    env_region = os.environ.get("SIMPLEX_REGION", "").strip().lower()
    if env_region in ("cn", "global"):
        return env_region
    region_file = os.environ.get("SIMPLEX_REGION_FILE", "").strip()
    if region_file:
        rec = read_json_bounded(Path(region_file), max_bytes=64 * 1024)
        if isinstance(rec, dict) and str(rec.get("region", "")).lower() in ("cn", "global"):
            return str(rec["region"]).lower()
    return "global"


def ordered_endpoints(region: str, explicit_endpoint: Optional[str] = None) -> List[Tuple[str, str]]:
    if explicit_endpoint and explicit_endpoint.strip():
        return [_validate_hf_endpoint(explicit_endpoint.strip(), allow_loopback=True)]
    if region == "cn":
        return [
            ("https://hf-mirror.com", "hf-mirror"),
            ("https://huggingface.co", "huggingface"),
        ]
    return [
        ("https://huggingface.co", "huggingface"),
        ("https://hf-mirror.com", "hf-mirror"),
    ]


def _safe_rel_path(raw: str) -> Optional[Path]:
    cleaned = raw.strip()
    if not cleaned or cleaned.startswith("/") or "\\" in cleaned or "\x00" in cleaned:
        return None
    parts = cleaned.split("/")
    for part in parts:
        if part in ("", ".", "..") or ":" in part:
            return None
    return Path(*parts)


def _dir_has_weights(directory: Path) -> bool:
    if not directory.is_dir() or directory.is_symlink():
        return False
    for root, dirs, files in os.walk(directory, followlinks=False):
        dirs[:] = [d for d in dirs if not (Path(root) / d).is_symlink()]
        for name in files:
            lower = name.lower()
            if lower.endswith((".safetensors", ".bin", ".pth", ".gguf", ".npz", ".mlx")):
                return True
    return False


def _probe_external_model(spec: ModelSpec, home: Path) -> Optional[Path]:
    # 1. Check standalone oMLX / Linger cache model directories.
    candidate_roots: List[Path] = []
    if spec.engine == "omlx":
        candidate_roots.append(home / ".omlx" / "models")
    elif spec.engine == "mlx-video":
        for direct in (
            home / ".cache" / "linger" / "models" / "Wan2.1-T2V-1.3B-MLX",
            home / ".omlx" / "models" / "Wan2.1-T2V-1.3B-MLX",
        ):
            if _dir_has_weights(direct):
                return direct

    for root in candidate_roots:
        if not root.is_dir():
            continue
        try:
            for entry in sorted(root.iterdir(), key=lambda p: p.name.lower()):
                if not entry.is_dir() or entry.is_symlink():
                    continue
                lower_name = entry.name.lower()
                if any(pat in lower_name for pat in spec.external_patterns) and _dir_has_weights(entry):
                    return entry
        except OSError:
            continue

    # 2. Check standard Hugging Face hub cache.
    hf_hub = home / ".cache" / "huggingface" / "hub"
    if hf_hub.is_dir():
        for repo in spec.hf_cache_repos:
            cache_dir = hf_hub / ("models--" + repo.replace("/", "--")) / "snapshots"
            if not cache_dir.is_dir():
                continue
            try:
                for snap in sorted(cache_dir.iterdir(), key=lambda p: p.name, reverse=True):
                    if _dir_has_weights(snap):
                        return snap
            except OSError:
                continue
    return None


def _probe_managed_model(spec: ModelSpec, paths: RuntimePaths) -> Tuple[Optional[Path], Optional[Dict[str, Any]]]:
    target = paths.model_dir(spec.engine, spec.dir_name)
    if not target.is_dir() or target.is_symlink():
        return None, None
    manifest = read_json_bounded(paths.model_manifest(target))
    if manifest is not None:
        return target, manifest
    if _dir_has_weights(target):
        return target, None
    return None, None


def probe_model(
    spec: ModelSpec,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
) -> Dict[str, Any]:
    managed_path, manifest = _probe_managed_model(spec, paths)
    external_path = None if managed_path is not None else _probe_external_model(spec, paths.resolved_home())
    job = read_active_job(paths, "model", spec.id)

    origin = "none"
    local_path = ""
    disk_bytes = 0
    if managed_path is not None:
        origin = "managed"
        local_path = str(managed_path)
        if manifest and isinstance(manifest.get("total_bytes"), int) and manifest["total_bytes"] > 0:
            disk_bytes = manifest["total_bytes"]
        else:
            disk_bytes = directory_size_bytes(managed_path)
    elif external_path is not None:
        origin = "external"
        local_path = str(external_path)
        disk_bytes = directory_size_bytes(external_path)

    installed = origin != "none"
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
            "message": str(job["error"].get("message") or "Model download failed."),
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

    busy = state in ("downloading", "removing")
    supported = bool(platform_info.get("supported"))
    return {
        "id": spec.id,
        "name": spec.name,
        "engine": spec.engine,
        "modality": spec.modality,
        "role": spec.role,
        "license": spec.license,
        "quantization": spec.quantization,
        "repo_id": spec.repo_id,
        "estimated_disk_bytes": spec.estimated_disk_bytes,
        "estimated_peak_bytes": spec.estimated_peak_bytes,
        "disk_bytes": disk_bytes,
        "local_path": local_path,
        "state": state,
        "origin": origin,
        "installed": installed,
        "can_download": supported and not installed and not busy,
        "can_remove": origin == "managed" and not busy,
        "resident": spec.resident,
        "supports_edit": spec.supports_edit,
        "requires_exclusive_lease": spec.requires_exclusive_lease,
        "description": spec.description,
        "job": job_view,
        "error": error_obj,
    }


def probe_all_models(paths: RuntimePaths, platform_info: Dict[str, Any]) -> List[Dict[str, Any]]:
    return [probe_model(spec, paths, platform_info) for spec in MODELS]


def _fetch_repo_tree(endpoint: str, repo_id: str) -> List[Dict[str, Any]]:
    url = f"{endpoint}/api/models/{repo_id}/tree/main?recursive=1"
    req = urllib.request.Request(url, headers={"User-Agent": "linger-localmodels-multimodal/0.1"})
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:
        raw = resp.read(MAX_TREE_RESPONSE_BYTES + 1)
        if len(raw) > MAX_TREE_RESPONSE_BYTES:
            raise MultimodalError("DOWNLOAD_FAILED", "Repository metadata response exceeded size cap.")
        parsed = json.loads(raw.decode("utf-8"))
        if not isinstance(parsed, list):
            raise MultimodalError("DOWNLOAD_FAILED", "Unexpected repository tree response shape.")
        files: List[Dict[str, Any]] = []
        for item in parsed:
            if not isinstance(item, dict):
                continue
            if item.get("type") != "file":
                continue
            rel = str(item.get("path") or "")
            if not rel or rel.startswith(".git"):
                continue
            if _safe_rel_path(rel) is None:
                raise MultimodalError("DOWNLOAD_FAILED", f"Unsafe repository file path: {rel}")
            size = int(item.get("size") or 0)
            lfs = item.get("lfs")
            sha256 = ""
            if isinstance(lfs, dict):
                if isinstance(lfs.get("size"), int) and lfs["size"] > 0:
                    size = int(lfs["size"])
                if isinstance(lfs.get("oid"), str) and len(lfs["oid"]) == 64:
                    sha256 = lfs["oid"].lower()
            files.append({"path": rel, "size": max(0, size), "sha256": sha256})
        if not files:
            raise MultimodalError("DOWNLOAD_FAILED", f"Repository {repo_id} returned no downloadable files.")
        return files


def _check_disk_space(target_parent: Path, required_bytes: int) -> None:
    ensure_private_dir(target_parent)
    usage = shutil.disk_usage(target_parent)
    needed = required_bytes + DISK_HEADROOM_BYTES
    if usage.free < needed:
        free_gb = usage.free / (1024**3)
        need_gb = needed / (1024**3)
        raise MultimodalError(
            "DISK_INSUFFICIENT",
            f"Not enough free disk space ({free_gb:.1f} GB free, need ~{need_gb:.1f} GB).",
        )


def _download_file(
    endpoint: str,
    repo_id: str,
    rel_path: str,
    dest: Path,
    expected_size: int,
    expected_sha256: str,
    on_bytes: Callable[[int], None],
) -> int:
    encoded = "/".join(urllib.parse.quote(part, safe="") for part in rel_path.split("/"))
    url = f"{endpoint}/{repo_id}/resolve/main/{encoded}?download=true"
    dest.parent.mkdir(parents=True, exist_ok=True)
    part_path = dest.with_name(dest.name + ".part")

    existing = 0
    if dest.is_file() and expected_size > 0 and dest.stat().st_size == expected_size:
        on_bytes(expected_size)
        return expected_size
    if part_path.is_file():
        existing = part_path.stat().st_size
        if expected_size > 0 and existing > expected_size:
            part_path.unlink(missing_ok=True)
            existing = 0

    headers = {"User-Agent": "linger-localmodels-multimodal/0.1"}
    if existing > 0:
        headers["Range"] = f"bytes={existing}-"

    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:
        status = getattr(resp, "status", 200)
        if existing > 0 and status == 206:
            mode = "ab"
            written = existing
            on_bytes(existing)
        else:
            mode = "wb"
            written = 0
            existing = 0

        digest = hashlib.sha256() if expected_sha256 else None
        hashed_in_flight = False
        if digest is not None:
            if mode == "wb":
                hashed_in_flight = True
            elif mode == "ab":
                prefix_bytes = 0
                with open(part_path, "rb") as existing_handle:
                    while True:
                        buf = existing_handle.read(CHUNK_SIZE_BYTES)
                        if not buf:
                            break
                        digest.update(buf)
                        prefix_bytes += len(buf)
                hashed_in_flight = prefix_bytes == existing

        with open(part_path, mode) as out:
            while True:
                chunk = resp.read(CHUNK_SIZE_BYTES)
                if not chunk:
                    break
                out.write(chunk)
                if digest is not None and hashed_in_flight:
                    digest.update(chunk)
                written += len(chunk)
                on_bytes(len(chunk))

    if expected_size > 0 and written != expected_size:
        raise MultimodalError(
            "DOWNLOAD_FAILED",
            f"Size mismatch for {rel_path}: got {written} bytes, expected {expected_size}.",
        )
    if expected_sha256:
        if digest is None or not hashed_in_flight:
            digest = hashlib.sha256()
            with open(part_path, "rb") as handle:
                while True:
                    buf = handle.read(CHUNK_SIZE_BYTES)
                    if not buf:
                        break
                    digest.update(buf)
        if digest.hexdigest().lower() != expected_sha256.lower():
            part_path.unlink(missing_ok=True)
            raise MultimodalError("CHECKSUM_MISMATCH", f"SHA-256 mismatch for {rel_path}.")

    os.replace(part_path, dest)
    return written


def download_model(
    model_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
    emit: EmitFn,
    *,
    region: Optional[str] = None,
    hf_endpoint: Optional[str] = None,
) -> Dict[str, Any]:
    spec = MODELS_BY_ID.get(model_id)
    if spec is None:
        raise MultimodalError("MODEL_UNKNOWN", f"Unknown model: {model_id}")
    if not platform_info.get("supported"):
        raise MultimodalError(
            "PLATFORM_UNSUPPORTED",
            f"Model {spec.name} requires Apple Silicon macOS (arm64).",
        )

    existing_managed, _ = _probe_managed_model(spec, paths)
    if existing_managed is not None:
        status = probe_model(spec, paths, platform_info)
        emit({"schema": SCHEMA_EVENT, "event": "result", "target_type": "model", "target_id": spec.id, "model": status})
        return status

    lock = TargetLock(paths, "model", spec.id)
    if not lock.acquire():
        raise MultimodalError("JOB_RUNNING", f"Model {spec.name} already has an active operation.")

    job_id = f"mdl-{uuid.uuid4().hex[:12]}"
    started_at = utc_now_iso()
    final_dir = paths.model_dir(spec.engine, spec.dir_name)
    managed_root = final_dir.parent
    ensure_private_dir(managed_root)
    staging_dir = managed_root / f".{spec.dir_name}.tmp-{job_id}"

    resolved_region = resolve_region(region)
    endpoints = ordered_endpoints(resolved_region, explicit_endpoint=hf_endpoint)

    last_emit = 0.0
    started_mono = time.monotonic()

    def record_progress(phase: str, done: int, total: int, source: str, force: bool = False) -> None:
        nonlocal last_emit
        now = time.monotonic()
        if not force and (now - last_emit) < PROGRESS_EMIT_INTERVAL_SECONDS:
            return
        last_emit = now
        elapsed = max(0.001, now - started_mono)
        bps = int(done / elapsed) if done > 0 else 0
        write_job_record(
            paths,
            "model",
            spec.id,
            {
                "id": job_id,
                "pid": os.getpid(),
                "target_type": "model",
                "target_id": spec.id,
                "action": "download",
                "status": "running",
                "phase": phase,
                "done_bytes": done,
                "total_bytes": total,
                "bytes_per_second": bps,
                "source": source,
                "started_at": started_at,
            },
        )
        emit(
            {
                "schema": SCHEMA_EVENT,
                "event": "progress",
                "target_type": "model",
                "target_id": spec.id,
                "job_id": job_id,
                "step": phase,
                "done_bytes": done,
                "total_bytes": total,
                "bytes_per_second": bps,
                "source": source,
            }
        )

    cancelled = False

    def handle_term(_signum: int, _frame: Any) -> None:
        nonlocal cancelled
        cancelled = True
        raise KeyboardInterrupt("cancelled")

    prev_term = signal.signal(signal.SIGTERM, handle_term)
    try:
        record_progress("resolve", 0, spec.estimated_disk_bytes, endpoints[0][1], force=True)

        chosen_endpoint = ""
        chosen_source = ""
        files: List[Dict[str, Any]] = []
        fetch_errors: List[str] = []
        for endpoint, source in endpoints:
            try:
                files = _fetch_repo_tree(endpoint, spec.repo_id)
                chosen_endpoint = endpoint
                chosen_source = source
                break
            except (urllib.error.URLError, OSError, MultimodalError) as exc:
                fetch_errors.append(f"{source}: {exc}")

        if not files or not chosen_endpoint:
            raise MultimodalError(
                "NETWORK_UNAVAILABLE",
                f"Could not fetch file list for {spec.repo_id} ({'; '.join(fetch_errors)})",
            )

        total_bytes = sum(int(f["size"]) for f in files)
        if total_bytes <= 0:
            total_bytes = spec.estimated_disk_bytes
        _check_disk_space(managed_root, total_bytes)

        ensure_private_dir(staging_dir)
        done_bytes = 0
        record_progress("download", 0, total_bytes, chosen_source, force=True)

        for file_entry in files:
            rel_obj = _safe_rel_path(str(file_entry["path"]))
            if rel_obj is None:
                raise MultimodalError("DOWNLOAD_FAILED", f"Unsafe path in repo: {file_entry['path']}")
            dest = staging_dir / rel_obj

            def on_chunk(delta: int) -> None:
                nonlocal done_bytes
                done_bytes += delta
                record_progress("download", min(done_bytes, total_bytes), total_bytes, chosen_source)

            _download_file(
                chosen_endpoint,
                spec.repo_id,
                str(file_entry["path"]),
                dest,
                int(file_entry["size"]),
                str(file_entry["sha256"]),
                on_chunk,
            )

        record_progress("verify", total_bytes, total_bytes, chosen_source, force=True)
        actual_bytes = directory_size_bytes(staging_dir)
        atomic_write_json(
            paths.model_manifest(staging_dir),
            {
                "model_id": spec.id,
                "repo_id": spec.repo_id,
                "engine": spec.engine,
                "source": chosen_source,
                "file_count": len(files),
                "total_bytes": actual_bytes,
                "downloaded_at": utc_now_iso(),
            },
        )

        if final_dir.exists():
            safe_rmtree(final_dir, managed_root)
        os.replace(staging_dir, final_dir)
        clear_job_record(paths, "model", spec.id)

        status = probe_model(spec, paths, platform_info)
        emit(
            {
                "schema": SCHEMA_EVENT,
                "event": "result",
                "target_type": "model",
                "target_id": spec.id,
                "job_id": job_id,
                "model": status,
            }
        )
        return status
    except KeyboardInterrupt:
        safe_rmtree(staging_dir, managed_root)
        clear_job_record(paths, "model", spec.id)
        code = "CANCELLED" if cancelled else "INTERRUPTED"
        raise MultimodalError(code, f"Download for {spec.name} cancelled.")
    except MultimodalError as exc:
        safe_rmtree(staging_dir, managed_root)
        write_job_record(
            paths,
            "model",
            spec.id,
            {
                "id": job_id,
                "pid": 0,
                "target_type": "model",
                "target_id": spec.id,
                "action": "download",
                "status": "failed",
                "phase": "failed",
                "error": {"code": exc.code, "message": exc.message},
                "started_at": started_at,
            },
        )
        raise
    except Exception as exc:
        safe_rmtree(staging_dir, managed_root)
        write_job_record(
            paths,
            "model",
            spec.id,
            {
                "id": job_id,
                "pid": 0,
                "target_type": "model",
                "target_id": spec.id,
                "action": "download",
                "status": "failed",
                "phase": "failed",
                "error": {"code": "DOWNLOAD_FAILED", "message": str(exc)},
                "started_at": started_at,
            },
        )
        raise MultimodalError("DOWNLOAD_FAILED", str(exc)) from exc
    finally:
        signal.signal(signal.SIGTERM, prev_term)
        lock.release()


def remove_model(
    model_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
) -> Dict[str, Any]:
    spec = MODELS_BY_ID.get(model_id)
    if spec is None:
        raise MultimodalError("MODEL_UNKNOWN", f"Unknown model: {model_id}")

    lock = TargetLock(paths, "model", spec.id)
    if not lock.acquire():
        raise MultimodalError("JOB_RUNNING", f"Model {spec.name} already has an active operation.")

    try:
        final_dir = paths.model_dir(spec.engine, spec.dir_name)
        managed_root = final_dir.parent
        if not final_dir.exists():
            status = probe_model(spec, paths, platform_info)
            if status["origin"] == "external":
                raise MultimodalError(
                    "EXTERNAL_MODEL_UNMANAGED",
                    f"{spec.name} is stored externally ({status['local_path']}) and is not managed by LingerX.",
                )
            clear_job_record(paths, "model", spec.id)
            return probe_model(spec, paths, platform_info)

        safe_rmtree(final_dir, managed_root)
        clear_job_record(paths, "model", spec.id)
        return probe_model(spec, paths, platform_info)
    finally:
        lock.release()


def cancel_model(
    model_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
) -> Dict[str, Any]:
    spec = MODELS_BY_ID.get(model_id)
    if spec is None:
        raise MultimodalError("MODEL_UNKNOWN", f"Unknown model: {model_id}")

    job = read_active_job(paths, "model", spec.id)
    if isinstance(job, dict) and job.get("status") == "running":
        pid = job.get("pid")
        if isinstance(pid, int) and pid > 0 and pid != os.getpid():
            terminate_process_group(pid)

    final_dir = paths.model_dir(spec.engine, spec.dir_name)
    managed_root = final_dir.parent
    if managed_root.is_dir():
        prefix = f".{spec.dir_name}.tmp-"
        for entry in managed_root.iterdir():
            if entry.name.startswith(prefix):
                try:
                    safe_rmtree(entry, managed_root)
                except (OSError, ValueError):
                    pass
    clear_job_record(paths, "model", spec.id)
    return probe_model(spec, paths, platform_info)
