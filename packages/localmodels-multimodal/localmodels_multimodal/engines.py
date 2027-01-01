"""Isolated engine installation, uninstallation, and detection for non-LLM runtimes."""

from __future__ import annotations

import os
import shutil
import signal
import subprocess
import sys
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from . import SCHEMA_EVENT
from .catalog import ENGINES, ENGINES_BY_ID, EngineSpec
from .state import (
    RuntimePaths,
    TargetLock,
    assert_no_symlink_in_tree,
    atomic_swap_directory,
    atomic_write_json,
    clear_job_record,
    default_user_bin_dirs,
    directory_size_bytes,
    ensure_private_dir,
    is_platform_supported,
    normalize_job_id,
    read_active_job,
    read_json_bounded,
    recover_interrupted_swap,
    safe_rmtree,
    sanitized_subprocess_env,
    terminate_process_group,
    utc_now_iso,
    write_job_record,
)

EmitFn = Callable[[Dict[str, Any]], None]


class MultimodalError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        transfers: Optional[List[Dict[str, Any]]] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.transfers: List[Dict[str, Any]] = list(transfers) if transfers else []


def _is_executable(path: Path) -> bool:
    try:
        st = path.stat()
    except OSError:
        return False
    if path.is_dir():
        return False
    if os.name == "nt":
        return True
    return bool(st.st_mode & 0o111)


def _find_in_dir(directory: Path, names: Tuple[str, ...]) -> Optional[Path]:
    if not directory.is_dir():
        return None
    for name in names:
        candidate = directory / name
        if _is_executable(candidate):
            return candidate
        if os.name == "nt":
            for suffix in (".exe", ".cmd", ".bat"):
                win_cand = directory / f"{name}{suffix}"
                if _is_executable(win_cand):
                    return win_cand
    return None


def _resolve_external_binary(spec: EngineSpec, home: Path, extra_path_dirs: Optional[List[Path]] = None) -> Optional[Path]:
    for raw in spec.external_paths:
        expanded = Path(raw.replace("~", str(home), 1)) if raw.startswith("~") else Path(raw)
        if _is_executable(expanded):
            return expanded

    search_dirs: List[Path] = []
    if extra_path_dirs:
        search_dirs.extend(extra_path_dirs)
    env_path = os.environ.get("PATH", "")
    for item in env_path.split(os.pathsep):
        if item:
            search_dirs.append(Path(item))
    search_dirs.extend(default_user_bin_dirs(home))

    seen = set()
    for directory in search_dirs:
        key = str(directory)
        if key in seen:
            continue
        seen.add(key)
        found = _find_in_dir(directory, spec.executables)
        if found is not None:
            return found
    return None


def _probe_managed_binary(spec: EngineSpec, paths: RuntimePaths) -> Tuple[Optional[Path], Optional[Dict[str, Any]]]:
    bin_dir = paths.engine_bin_dir(spec.id)
    try:
        assert_no_symlink_in_tree(bin_dir, paths.tools_dir)
    except ValueError:
        return None, None
    found = _find_in_dir(bin_dir, spec.executables)
    if found is None:
        return None, None
    manifest = read_json_bounded(paths.engine_manifest(spec.id), trusted_root=paths.tools_dir)
    return found, manifest


def probe_engine(
    spec: EngineSpec,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
    extra_path_dirs: Optional[List[Path]] = None,
) -> Dict[str, Any]:
    home = paths.resolved_home()
    managed_bin, manifest = _probe_managed_binary(spec, paths)
    external_bin = None if managed_bin is not None else _resolve_external_binary(spec, home, extra_path_dirs)
    job = read_active_job(paths, "engine", spec.id)

    origin = "none"
    binary_path = ""
    version = ""
    if managed_bin is not None:
        origin = "managed"
        binary_path = str(managed_bin)
        if manifest and isinstance(manifest.get("version"), str):
            version = manifest["version"]
    elif external_bin is not None:
        origin = "external"
        binary_path = str(external_bin)

    installed = origin != "none"
    active_job_status = job.get("status") if isinstance(job, dict) else None
    active_job_action = job.get("action") if isinstance(job, dict) else None

    if active_job_status == "running":
        state = "uninstalling" if active_job_action == "uninstall" else "installing"
    elif installed:
        state = "installed"
    elif active_job_status == "failed":
        state = "failed"
    else:
        state = "absent"

    error_obj = None
    if state == "failed" and isinstance(job, dict) and isinstance(job.get("error"), dict):
        error_obj = {
            "code": str(job["error"].get("code") or "INSTALL_FAILED"),
            "message": str(job["error"].get("message") or "Engine installation failed."),
        }

    job_view = None
    if active_job_status == "running" and isinstance(job, dict):
        job_view = {
            "id": str(job.get("id") or ""),
            "action": str(job.get("action") or "install"),
            "status": "running",
            "phase": str(job.get("phase") or "install"),
            "message": str(job.get("message") or ""),
            "started_at": str(job.get("started_at") or ""),
        }

    busy = state in ("installing", "uninstalling")
    supported, unsupported_reason = is_platform_supported(spec.supported_platforms, platform_info)
    return {
        "id": spec.id,
        "name": spec.name,
        "modality": spec.modality,
        "state": state,
        "origin": origin,
        "installed": installed,
        "running": False,
        "supported": supported,
        "unsupported_reason": unsupported_reason,
        "supported_platforms": list(spec.supported_platforms),
        "can_install": supported and not installed and not busy,
        "can_uninstall": origin == "managed" and not busy,
        "supports_service_control": spec.supports_service_control,
        "binary_path": binary_path,
        "managed_bin_dir": str(paths.engine_bin_dir(spec.id)),
        "version": version,
        "package_spec": spec.package_spec,
        "install_hint": spec.install_hint,
        "description": spec.description,
        "job": job_view,
        "error": error_obj,
    }


def probe_all_engines(
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
    extra_path_dirs: Optional[List[Path]] = None,
) -> List[Dict[str, Any]]:
    return [probe_engine(spec, paths, platform_info, extra_path_dirs) for spec in ENGINES]


def _find_uv(home: Path) -> Optional[str]:
    found = shutil.which("uv")
    if found:
        return found
    for directory in default_user_bin_dirs(home):
        candidate = _find_in_dir(directory, ("uv",))
        if candidate is not None:
            return str(candidate)
    return None


def _run_checked(argv: List[str], env: Dict[str, str]) -> str:
    proc = subprocess.Popen(
        argv,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        stdout_text, _ = proc.communicate()
    except BaseException:
        try:
            proc.terminate()
            try:
                proc.wait(timeout=0.15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=1.0)
        except OSError:
            pass
        raise
    output = (stdout_text or "").strip()
    if proc.returncode != 0:
        tail = output[-600:] if len(output) > 600 else output
        raise MultimodalError(
            "INSTALL_FAILED",
            f"Command `{' '.join(argv[:3])}` failed (exit {proc.returncode}): {tail or 'no output'}",
        )
    return output


def _probe_installed_package_version(venv_python: Path, package_name: str, env: Dict[str, str]) -> str:
    probe_name = package_name.split()[0].split("==")[0].split(">=")[0].split("<=")[0].split("<")[0].strip()
    if probe_name.startswith("git+"):
        probe_name = "mlx-video"
    try:
        proc = subprocess.run(
            [
                str(venv_python),
                "-c",
                f"import importlib.metadata as m; print(m.version({probe_name!r}))",
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=10,
            check=False,
        )
        if proc.returncode == 0:
            return (proc.stdout or "").strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def _probe_venv_python_version(venv_python: Path, env: Dict[str, str]) -> str:
    try:
        proc = subprocess.run(
            [
                str(venv_python),
                "-c",
                "import platform; print(platform.python_version())",
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=10,
            check=False,
        )
        if proc.returncode == 0:
            return (proc.stdout or "").strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def _probe_pillow_version(venv_python: Path, env: Dict[str, str]) -> str:
    meta_ver = _probe_installed_package_version(venv_python, "pillow", env)
    if meta_ver:
        return meta_ver
    try:
        proc = subprocess.run(
            [
                str(venv_python),
                "-c",
                "import PIL; print(getattr(PIL, '__version__', ''))",
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=10,
            check=False,
        )
        if proc.returncode == 0:
            return (proc.stdout or "").strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return ""


def _python_fits_version_bounds(
    python_exe: str,
    min_ver: Optional[Tuple[int, int]],
    max_exclusive: Optional[Tuple[int, int]],
) -> bool:
    if min_ver is None and max_exclusive is None:
        return True
    try:
        if os.path.abspath(python_exe) == os.path.abspath(sys.executable):
            cur = (sys.version_info.major, sys.version_info.minor)
        else:
            proc = subprocess.run(
                [python_exe, "-c", "import sys; print(sys.version_info[0], sys.version_info[1])"],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=5,
                check=False,
            )
            if proc.returncode != 0:
                return False
            parts = (proc.stdout or "").strip().split()
            if len(parts) != 2:
                return False
            cur = (int(parts[0]), int(parts[1]))
    except (OSError, ValueError, subprocess.SubprocessError):
        return False
    if min_ver is not None and cur < min_ver:
        return False
    if max_exclusive is not None and cur >= max_exclusive:
        return False
    return True


def _parse_python_version_bounds(spec_str: str) -> Tuple[Optional[Tuple[int, int]], Optional[Tuple[int, int]]]:
    min_ver: Optional[Tuple[int, int]] = None
    max_exc: Optional[Tuple[int, int]] = None
    for part in spec_str.split(","):
        token = part.strip()
        if token.startswith(">="):
            nums = token[2:].strip().split(".")
            if len(nums) >= 2 and nums[0].isdigit() and nums[1].isdigit():
                min_ver = (int(nums[0]), int(nums[1]))
        elif token.startswith("<") and not token.startswith("<="):
            nums = token[1:].strip().split(".")
            if len(nums) >= 2 and nums[0].isdigit() and nums[1].isdigit():
                max_exc = (int(nums[0]), int(nums[1]))
    return min_ver, max_exc


def _effective_python_version_spec(spec: EngineSpec, platform_info: Dict[str, Any]) -> str:
    os_name = str(platform_info.get("os") or "").strip().lower()
    raw_arch = str(platform_info.get("arch") or "").strip().lower()
    arch = "x86_64" if raw_arch in ("x64", "amd64", "x86_64") else ("arm64" if raw_arch in ("aarch64", "arm64") else raw_arch)
    key = f"{os_name}/{arch}"
    for plat, py_spec in spec.platform_python_version_specs:
        if plat.strip().lower() == key and py_spec.strip():
            return py_spec.strip()
    if spec.python_version_spec.strip():
        return spec.python_version_spec.strip()
    if spec.min_python.strip():
        return f">={spec.min_python.strip()}"
    return ""


def _find_compatible_system_python(
    min_ver: Optional[Tuple[int, int]],
    max_exc: Optional[Tuple[int, int]],
) -> Optional[str]:
    candidates: List[str] = []
    # Prefer the highest supported Python 3.x minor version within bounds.
    preferred_names = ["python3.13", "python3.12", "python3.11", "python3"]
    if max_exc is not None and max_exc >= (3, 15):
        preferred_names.insert(0, "python3.14")
    for name in preferred_names:
        found = shutil.which(name)
        if found:
            candidates.append(found)
    if sys.platform == "darwin":
        for prefix in ("/usr/local/bin", "/opt/homebrew/bin", "/Library/Frameworks/Python.framework/Versions/3.13/bin", "/Library/Frameworks/Python.framework/Versions/3.12/bin", "/Library/Frameworks/Python.framework/Versions/3.11/bin"):
            for name in ("python3.13", "python3.12", "python3.11"):
                cand = os.path.join(prefix, name)
                if os.path.isfile(cand) and os.access(cand, os.X_OK):
                    candidates.append(cand)
    seen = set()
    for cand in candidates:
        norm = os.path.abspath(cand)
        if norm in seen:
            continue
        seen.add(norm)
        if _python_fits_version_bounds(norm, min_ver, max_exc):
            return norm
    return None


def _resolve_engine_python_selector(
    spec: EngineSpec,
    platform_info: Dict[str, Any],
    *,
    python_bin: Optional[str],
    uv_path: Optional[str],
) -> Tuple[str, str]:
    """Return (base_python, venv_python_selector) enforcing per-platform Python bounds.

    Raises MultimodalError(PYTHON_VERSION_UNSUPPORTED) when no compatible Python
    exists and uv cannot provision one (e.g. Intel Mac running Python 3.14
    without uv, where onnxruntime has no cp314 wheel).
    """
    base_python = python_bin or sys.executable
    effective_spec = _effective_python_version_spec(spec, platform_info)
    if not effective_spec:
        return base_python, base_python

    min_v, max_v = _parse_python_version_bounds(effective_spec)
    if _python_fits_version_bounds(base_python, min_v, max_v):
        return base_python, base_python

    if uv_path and not python_bin:
        return base_python, effective_spec

    if not python_bin:
        alt = _find_compatible_system_python(min_v, max_v)
        if alt:
            return alt, alt

    os_name = str(platform_info.get("os") or "").strip().lower()
    raw_arch = str(platform_info.get("arch") or "").strip().lower()
    arch = "x86_64" if raw_arch in ("x64", "amd64", "x86_64") else raw_arch
    raise MultimodalError(
        "PYTHON_VERSION_UNSUPPORTED",
        f"{spec.name} on {os_name}/{arch} requires Python {effective_spec} for prebuilt wheels; install uv or a compatible Python version (e.g. Python 3.11-3.13) and retry.",
    )


def _write_engine_launcher(
    venv_bin: Path,
    launcher_name: str,
    launcher_module: str,
    trusted_root: Path,
) -> Path:
    if os.name == "nt":
        launcher_path = venv_bin / f"{launcher_name}.cmd"
        body = f'@echo off\r\n"%~dp0python.exe" -P -s -m {launcher_module} %*\r\n'
    else:
        launcher_path = venv_bin / launcher_name
        body = (
            "#!/bin/sh\n"
            'DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n'
            f'exec "$DIR/python" -P -s -m {launcher_module} "$@"\n'
        )
    assert_no_symlink_in_tree(launcher_path, trusted_root)
    launcher_path.write_text(body, encoding="utf-8")
    if os.name != "nt":
        os.chmod(launcher_path, 0o700)
    return launcher_path


def _resolve_install_host(pkg_spec: str, env: Dict[str, str]) -> str:
    trimmed = pkg_spec.strip()
    if trimmed.startswith("git+"):
        parsed = urllib.parse.urlparse(trimmed[4:])
        if parsed.hostname:
            return parsed.hostname.lower()
    for env_key in ("UV_DEFAULT_INDEX", "PIP_INDEX_URL"):
        raw = env.get(env_key, "").strip()
        if raw:
            parsed = urllib.parse.urlparse(raw)
            if parsed.hostname:
                return parsed.hostname.lower()
    return "pypi.org"


def install_engine(
    engine_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
    emit: EmitFn,
    *,
    python_bin: Optional[str] = None,
    package_override: Optional[str] = None,
    disable_uv: bool = False,
    job_id: Optional[str] = None,
) -> Dict[str, Any]:
    spec = ENGINES_BY_ID.get(engine_id)
    if spec is None:
        raise MultimodalError("ENGINE_UNKNOWN", f"Unknown engine: {engine_id}")
    supported, unsupported_reason = is_platform_supported(spec.supported_platforms, platform_info)
    if not supported:
        raise MultimodalError(
            "PLATFORM_UNSUPPORTED",
            f"Engine {spec.name} is not supported on this computer: {unsupported_reason}",
        )

    existing_managed, _ = _probe_managed_binary(spec, paths)
    if existing_managed is not None:
        status = probe_engine(spec, paths, platform_info)
        emit({"schema": SCHEMA_EVENT, "event": "result", "target_type": "engine", "target_id": spec.id, "engine": status})
        return status

    try:
        resolved_job_id = normalize_job_id(job_id, "eng")
    except ValueError as exc:
        raise MultimodalError("INVALID_JOB_ID", str(exc)) from exc

    lock = TargetLock(paths, "engine", spec.id)
    try:
        acquired = lock.acquire()
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
    if not acquired:
        raise MultimodalError("JOB_RUNNING", f"Engine {spec.name} already has an active operation.")

    job_id = resolved_job_id
    started_at = utc_now_iso()
    final_root = paths.engine_root(spec.id)
    staging_root = paths.multimodal_tools_root / f".{spec.id}.tmp-{job_id}"
    trusted_tools_root = paths.trusted_root_for(final_root, paths.tools_dir)
    try:
        ensure_private_dir(paths.multimodal_tools_root, trusted_root=trusted_tools_root)
        assert_no_symlink_in_tree(final_root, trusted_tools_root)
        assert_no_symlink_in_tree(staging_root, trusted_tools_root)
        recover_interrupted_swap(final_root, trusted_tools_root, spec.id)
    except ValueError as exc:
        lock.release()
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

    env = sanitized_subprocess_env()
    pkg_spec = package_override or spec.package_spec
    source_host = _resolve_install_host(pkg_spec, env)

    def _emit_engine_transfer(status: str, est_bytes: int) -> List[Dict[str, Any]]:
        transfers = [
            {
                "host": source_host,
                "bytes_received": max(0, int(est_bytes)),
                "status": status,
                "estimated": True,
            }
        ]
        emit(
            {
                "schema": SCHEMA_EVENT,
                "event": "transfer_summary",
                "target_type": "engine",
                "target_id": spec.id,
                "job_id": job_id,
                "transfers": transfers,
            }
        )
        return transfers

    def record_progress(phase: str, message: str) -> None:
        write_job_record(
            paths,
            "engine",
            spec.id,
            {
                "id": job_id,
                "pid": os.getpid(),
                "target_type": "engine",
                "target_id": spec.id,
                "action": "install",
                "status": "running",
                "phase": phase,
                "message": message,
                "started_at": started_at,
            },
        )
        emit(
            {
                "schema": SCHEMA_EVENT,
                "event": "progress",
                "target_type": "engine",
                "target_id": spec.id,
                "job_id": job_id,
                "step": phase,
                "message": message,
            }
        )

    cancelled = False
    install_attempted = False

    def handle_term(_signum: int, _frame: Any) -> None:
        nonlocal cancelled
        cancelled = True
        raise KeyboardInterrupt("cancelled")

    prev_term = signal.signal(signal.SIGTERM, handle_term)
    try:
        record_progress("venv", f"Creating isolated Python environment for {spec.name}")
        ensure_private_dir(staging_root, trusted_root=paths.tools_dir)
        staging_venv = staging_root / "venv"
        venv_bin = staging_venv / ("Scripts" if os.name == "nt" else "bin")
        venv_python = venv_bin / ("python.exe" if os.name == "nt" else "python")

        uv_path = None if disable_uv else _find_uv(paths.resolved_home())
        if package_override:
            base_python = python_bin or sys.executable
            venv_python_selector = base_python
        else:
            base_python, venv_python_selector = _resolve_engine_python_selector(
                spec,
                platform_info,
                python_bin=python_bin,
                uv_path=uv_path,
            )

        install_packages: List[str] = (
            [package_override]
            if package_override
            else (list(spec.packages) if spec.packages else [pkg_spec, *spec.extra_packages])
        )
        prefer_wheels = bool(spec.prefer_binary_wheels and not package_override)

        if uv_path:
            _run_checked([uv_path, "venv", "--python", venv_python_selector, str(staging_venv)], env)
            record_progress("install", f"Installing {spec.name} via uv")
            install_attempted = True
            uv_install_argv = [uv_path, "pip", "install", "--python", str(venv_python)]
            if prefer_wheels:
                uv_install_argv.append("--only-binary=:all:")
            uv_install_argv.extend(install_packages)
            _run_checked(uv_install_argv, env)
        else:
            _run_checked([base_python, "-m", "venv", str(staging_venv)], env)
            pip_bin = venv_bin / ("pip.exe" if os.name == "nt" else "pip")
            record_progress("install", f"Installing {spec.name} via pip")
            install_attempted = True
            pip_install_argv = [str(pip_bin), "install", "--no-cache-dir"]
            if prefer_wheels:
                pip_install_argv.append("--only-binary=:all:")
            pip_install_argv.extend(install_packages)
            _run_checked(pip_install_argv, env)

        if spec.verify_imports and not package_override:
            record_progress("verify", f"Verifying {spec.name} Python runtime imports")
            import_stmt = "; ".join(f"import {mod}" for mod in spec.verify_imports)
            _run_checked([str(venv_python), "-c", import_stmt], env)

        if spec.launcher_name and spec.launcher_module:
            _write_engine_launcher(venv_bin, spec.launcher_name, spec.launcher_module, trusted_tools_root)

        record_progress("verify", f"Verifying {spec.name} CLI executables")
        found_bin = _find_in_dir(venv_bin, spec.executables)
        if found_bin is None:
            raise MultimodalError(
                "INSTALL_VERIFY_FAILED",
                f"Installed {spec.name}, but none of the expected executables ({', '.join(spec.executables)}) were found.",
            )

        version_target = install_packages[0] if install_packages else pkg_spec
        version = _probe_installed_package_version(venv_python, version_target, env)
        manifest_doc: Dict[str, Any] = {
            "engine_id": spec.id,
            "package_spec": pkg_spec,
            "version": version,
            "installer": "uv" if uv_path else "pip",
            "installed_at": utc_now_iso(),
        }
        if spec.id == "mflux" and not package_override:
            py_ver = _probe_venv_python_version(venv_python, env)
            pil_ver = _probe_pillow_version(venv_python, env)
            if py_ver:
                manifest_doc["python_version"] = py_ver
            if pil_ver:
                manifest_doc["pillow_version"] = pil_ver
        atomic_write_json(
            staging_root / ".installed.json",
            manifest_doc,
            trusted_root=paths.tools_dir,
        )

        atomic_swap_directory(staging_root, final_root, trusted_tools_root, f".{spec.id}.bak-{job_id}")
        clear_job_record(paths, "engine", spec.id)

        installed_bytes = directory_size_bytes(final_root)
        transfers = [
            {
                "host": source_host,
                "bytes_received": installed_bytes,
                "status": "complete",
                "estimated": True,
            }
        ]
        status = probe_engine(spec, paths, platform_info)
        emit(
            {
                "schema": SCHEMA_EVENT,
                "event": "result",
                "target_type": "engine",
                "target_id": spec.id,
                "job_id": job_id,
                "source_host": source_host,
                "transferred_bytes": installed_bytes,
                "estimated": True,
                "transfers": transfers,
                "engine": status,
            }
        )
        return status
    except KeyboardInterrupt:
        partial_bytes = directory_size_bytes(staging_root) if staging_root.exists() else 0
        transfers = _emit_engine_transfer("cancelled", partial_bytes) if install_attempted else []
        try:
            safe_rmtree(staging_root, trusted_tools_root)
        except (OSError, ValueError):
            pass
        clear_job_record(paths, "engine", spec.id)
        code = "CANCELLED" if cancelled else "INTERRUPTED"
        raise MultimodalError(code, f"Engine {spec.name} installation cancelled.", transfers=transfers)
    except MultimodalError as exc:
        partial_bytes = directory_size_bytes(staging_root) if staging_root.exists() else 0
        transfers = exc.transfers or (
            _emit_engine_transfer("failed", partial_bytes) if install_attempted else []
        )
        try:
            safe_rmtree(staging_root, trusted_tools_root)
        except (OSError, ValueError):
            pass
        write_job_record(
            paths,
            "engine",
            spec.id,
            {
                "id": job_id,
                "pid": 0,
                "target_type": "engine",
                "target_id": spec.id,
                "action": "install",
                "status": "failed",
                "phase": "failed",
                "error": {"code": exc.code, "message": exc.message},
                "started_at": started_at,
            },
        )
        exc.transfers = transfers
        raise
    except Exception as exc:
        partial_bytes = directory_size_bytes(staging_root) if staging_root.exists() else 0
        transfers = _emit_engine_transfer("failed", partial_bytes) if install_attempted else []
        try:
            safe_rmtree(staging_root, trusted_tools_root)
        except (OSError, ValueError):
            pass
        write_job_record(
            paths,
            "engine",
            spec.id,
            {
                "id": job_id,
                "pid": 0,
                "target_type": "engine",
                "target_id": spec.id,
                "action": "install",
                "status": "failed",
                "phase": "failed",
                "error": {"code": "INSTALL_FAILED", "message": str(exc)},
                "started_at": started_at,
            },
        )
        raise MultimodalError("INSTALL_FAILED", str(exc), transfers=transfers) from exc
    finally:
        signal.signal(signal.SIGTERM, prev_term)
        lock.release()


def uninstall_engine(
    engine_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
) -> Dict[str, Any]:
    spec = ENGINES_BY_ID.get(engine_id)
    if spec is None:
        raise MultimodalError("ENGINE_UNKNOWN", f"Unknown engine: {engine_id}")

    lock = TargetLock(paths, "engine", spec.id)
    try:
        acquired = lock.acquire()
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
    if not acquired:
        raise MultimodalError("JOB_RUNNING", f"Engine {spec.name} already has an active operation.")

    try:
        managed_root = paths.engine_root(spec.id)
        trusted_tools_root = paths.trusted_root_for(managed_root, paths.tools_dir)
        recover_interrupted_swap(managed_root, trusted_tools_root, spec.id)
        if not managed_root.exists():
            status = probe_engine(spec, paths, platform_info)
            if status["origin"] == "external":
                raise MultimodalError(
                    "EXTERNAL_ENGINE_UNMANAGED",
                    f"{spec.name} is installed externally ({status['binary_path']}) and is not managed by LingerX.",
                )
            clear_job_record(paths, "engine", spec.id)
            return probe_engine(spec, paths, platform_info)

        safe_rmtree(managed_root, paths.tools_dir)
        clear_job_record(paths, "engine", spec.id)
        return probe_engine(spec, paths, platform_info)
    finally:
        lock.release()


def cancel_engine(
    engine_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
) -> Dict[str, Any]:
    spec = ENGINES_BY_ID.get(engine_id)
    if spec is None:
        raise MultimodalError("ENGINE_UNKNOWN", f"Unknown engine: {engine_id}")

    job = read_active_job(paths, "engine", spec.id)
    if isinstance(job, dict) and job.get("status") == "running":
        pid = job.get("pid")
        if isinstance(pid, int) and pid > 0 and pid != os.getpid():
            terminate_process_group(pid)
    # Remove any abandoned staging directories for this engine.
    if paths.multimodal_tools_root.is_dir():
        prefix = f".{spec.id}.tmp-"
        for entry in paths.multimodal_tools_root.iterdir():
            if entry.name.startswith(prefix):
                try:
                    safe_rmtree(entry, paths.multimodal_tools_root)
                except (OSError, ValueError):
                    pass
    clear_job_record(paths, "engine", spec.id)
    return probe_engine(spec, paths, platform_info)
