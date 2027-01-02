"""Owner-only state persistence, job locking, platform probing, and disk helpers."""

from __future__ import annotations

import errno
import json
import os
import platform
import re
import shutil
import signal
import stat
import sys
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

_JOB_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")


def normalize_job_id(raw: Optional[str], default_prefix: str) -> str:
    """Validate an explicit caller-provided job ID or generate a fresh one."""
    if raw is None or not raw.strip():
        return f"{default_prefix}-{uuid.uuid4().hex[:12]}"
    cleaned = raw.strip()
    if not _JOB_ID_RE.match(cleaned):
        raise ValueError(f"invalid job_id: {cleaned!r}")
    return cleaned

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows fallback
    fcntl = None  # type: ignore[assignment]


MAX_STATE_FILE_BYTES = 256 * 1024
PRIVATE_DIR_MODE = 0o700
PRIVATE_FILE_MODE = 0o600


@dataclass(frozen=True)
class RuntimePaths:
    base_dir: Path
    state_dir: Path
    tools_dir: Path
    omlx_model_dir: Optional[Path] = None
    home_dir: Optional[Path] = None

    @property
    def multimodal_models_root(self) -> Path:
        return self.base_dir / "multimodal"

    @property
    def multimodal_tools_root(self) -> Path:
        return self.tools_dir / "multimodal"

    @property
    def multimodal_state_root(self) -> Path:
        return self.state_dir / "multimodal"

    @property
    def jobs_dir(self) -> Path:
        return self.multimodal_state_root / "jobs"

    @property
    def locks_dir(self) -> Path:
        return self.multimodal_state_root / "locks"

    @property
    def hardware_accel_file(self) -> Path:
        return self.multimodal_state_root / "hardware_accel.json"

    @property
    def custom_models_file(self) -> Path:
        return self.multimodal_state_root / "custom-models.json"

    def resolved_home(self) -> Path:
        if self.home_dir is not None:
            return self.home_dir
        return Path.home()

    def engine_root(self, engine_id: str) -> Path:
        return self.multimodal_tools_root / engine_id

    def engine_venv(self, engine_id: str) -> Path:
        return self.engine_root(engine_id) / "venv"

    def engine_bin_dir(self, engine_id: str) -> Path:
        if os.name == "nt":
            return self.engine_venv(engine_id) / "Scripts"
        return self.engine_venv(engine_id) / "bin"

    def engine_manifest(self, engine_id: str) -> Path:
        return self.engine_root(engine_id) / ".installed.json"

    def model_dir(self, engine_id: str, dir_name: str) -> Path:
        if engine_id == "omlx" and self.omlx_model_dir is not None:
            return self.omlx_model_dir / dir_name
        return self.multimodal_models_root / engine_id / dir_name

    def model_manifest(self, model_dir: Path) -> Path:
        return model_dir / ".complete.json"

    def job_file(self, target_type: str, target_id: str) -> Path:
        return self.jobs_dir / f"{target_type}-{target_id}.json"

    def lock_file(self, target_type: str, target_id: str) -> Path:
        return self.locks_dir / f"{target_type}-{target_id}.lock"

    def trusted_root_for(self, target: Path, fallback_root: Path) -> Path:
        """Return a lexical trusted root enclosing fallback_root and target,
        catching parent symlinks between shared workspace roots while avoiding
        OS-level system symlinks such as /var -> /private/var on macOS."""
        roots = [
            os.path.abspath(str(p))
            for p in (self.base_dir, self.state_dir, self.tools_dir, self.omlx_model_dir)
            if p is not None
        ]
        target_abs = os.path.abspath(str(target))
        fallback_abs = os.path.abspath(str(fallback_root))
        try:
            common = os.path.commonpath(roots + [target_abs])
        except ValueError:
            return Path(fallback_abs)
        os_roots = {"/", "/tmp", "/var", "/private", "/private/tmp", "/private/var", "/Users", "/home"}
        if common and common not in os_roots and len(Path(common).parts) >= 2:
            # Ensure target is lexically under common and common is at or above fallback_root.
            try:
                Path(target_abs).relative_to(Path(common))
                Path(fallback_abs).relative_to(Path(common))
                return Path(common)
            except ValueError:
                pass
        return Path(fallback_abs)


def utc_now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def assert_no_symlink_in_tree(target: Path, trusted_root: Path) -> None:
    """Verify neither trusted_root nor any path component down to target is a symlink,
    and that the deepest existing ancestor resolves within trusted_root."""
    root_abs = Path(os.path.abspath(str(trusted_root)))
    target_abs = Path(os.path.abspath(str(target)))
    try:
        rel = target_abs.relative_to(root_abs)
    except ValueError as exc:
        raise ValueError(f"path {target} escapes trusted root {trusted_root}") from exc

    try:
        root_st = os.lstat(root_abs)
        if stat.S_ISLNK(root_st.st_mode):
            raise ValueError(f"refusing to use symlinked trusted root: {root_abs}")
    except FileNotFoundError:
        pass

    cur = root_abs
    deepest_existing: Optional[Path] = root_abs if root_abs.exists() else None
    for part in rel.parts:
        cur = cur / part
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            break
        if stat.S_ISLNK(st.st_mode):
            raise ValueError(f"refusing to traverse symlink component: {cur}")
        deepest_existing = cur

    if deepest_existing is not None and root_abs.exists():
        root_real = Path(os.path.realpath(str(root_abs)))
        deepest_real = Path(os.path.realpath(str(deepest_existing)))
        try:
            deepest_real.relative_to(root_real)
        except ValueError as exc:
            raise ValueError(
                f"resolved path {deepest_real} escapes trusted root {root_real}"
            ) from exc


def ensure_private_dir(path: Path, trusted_root: Optional[Path] = None) -> Path:
    if trusted_root is not None:
        assert_no_symlink_in_tree(path, trusted_root)
    elif path.is_symlink():
        raise ValueError(f"refusing to create directory through symlink: {path}")
    path.mkdir(parents=True, exist_ok=True)
    if trusted_root is not None:
        assert_no_symlink_in_tree(path, trusted_root)
    if os.name != "nt":
        try:
            os.chmod(path, PRIVATE_DIR_MODE)
        except OSError:
            pass
    return path


def is_within(child: Path, root: Path) -> bool:
    try:
        child_resolved = child.resolve()
        root_resolved = root.resolve()
        child_resolved.relative_to(root_resolved)
        return True
    except (OSError, ValueError):
        return False


def safe_rmtree(target: Path, allowed_root: Path) -> None:
    if not target.exists() and not target.is_symlink():
        return
    assert_no_symlink_in_tree(target, allowed_root)
    if target.is_symlink():
        raise ValueError(f"refusing to delete symlinked path: {target}")
    if not is_within(target, allowed_root):
        raise ValueError(f"refusing to delete path outside managed root: {target}")
    if target.resolve() == allowed_root.resolve():
        raise ValueError("refusing to delete managed root directory itself")
    shutil.rmtree(target)


_WINDOWS_TRANSIENT_WINERRORS = frozenset({5, 32})
_WINDOWS_REPLACE_RETRY_DELAYS = (0.01, 0.02, 0.04, 0.08, 0.16)


def _is_windows_transient_replace_error(
    exc: BaseException,
    *,
    os_name: Optional[str] = None,
) -> bool:
    if (os_name if os_name is not None else os.name) != "nt":
        return False
    if not isinstance(exc, PermissionError):
        return False
    return getattr(exc, "winerror", None) in _WINDOWS_TRANSIENT_WINERRORS


def replace_path(
    src: Path,
    dst: Path,
    *,
    replace_fn: Optional[Callable[[Path, Path], None]] = None,
    sleep_fn: Optional[Callable[[float], None]] = None,
    os_name: Optional[str] = None,
) -> None:
    """Atomically replace dst with src, retrying brief Windows AV or reader locks."""
    fn = replace_fn if replace_fn is not None else os.replace
    sleeper = sleep_fn if sleep_fn is not None else time.sleep
    for attempt in range(len(_WINDOWS_REPLACE_RETRY_DELAYS) + 1):
        try:
            fn(src, dst)
            return
        except PermissionError as exc:
            if attempt >= len(_WINDOWS_REPLACE_RETRY_DELAYS) or not _is_windows_transient_replace_error(
                exc,
                os_name=os_name,
            ):
                raise
            sleeper(_WINDOWS_REPLACE_RETRY_DELAYS[attempt])


def recover_interrupted_swap(
    final_dir: Path,
    trusted_root: Path,
    dir_name: str,
) -> bool:
    """Restore a transactional .<dir_name>.bak-* backup if final_dir is missing
    after an abrupt process kill between the two rename steps.

    Callers MUST hold the exclusive TargetLock for this target before invoking
    this function; read-only probe/status paths must never invoke it."""
    try:
        assert_no_symlink_in_tree(final_dir, trusted_root)
    except ValueError:
        return False
    if final_dir.exists() or final_dir.is_symlink() or not final_dir.parent.is_dir():
        return False
    prefix = f".{dir_name}.bak-"
    backups: List[Path] = []
    try:
        for entry in final_dir.parent.iterdir():
            if entry.name.startswith(prefix) and not entry.is_symlink() and entry.is_dir():
                backups.append(entry)
    except OSError:
        return False
    if not backups:
        return False
    backups.sort(key=lambda p: p.stat().st_mtime_ns, reverse=True)
    candidate = backups[0]
    try:
        assert_no_symlink_in_tree(candidate, trusted_root)
        replace_path(candidate, final_dir)
        return True
    except (OSError, ValueError):
        return False


def atomic_swap_directory(
    staging_dir: Path,
    final_dir: Path,
    trusted_root: Path,
    backup_name: str,
    *,
    on_committed: Optional[Callable[[], None]] = None,
) -> None:
    """Signal-safe two-phase transactional directory swap that preserves final_dir
    if activation fails or is interrupted by KeyboardInterrupt / SIGTERM."""
    assert_no_symlink_in_tree(staging_dir, trusted_root)
    assert_no_symlink_in_tree(final_dir, trusted_root)
    backup_dir = final_dir.parent / backup_name
    assert_no_symlink_in_tree(backup_dir, trusted_root)

    had_existing = final_dir.exists()
    if had_existing:
        if backup_dir.exists() or backup_dir.is_symlink():
            safe_rmtree(backup_dir, trusted_root)

    on_main_thread = threading.current_thread() is threading.main_thread()
    pending_signals: List[int] = []
    prev_handlers: Dict[int, Any] = {}

    def _defer_signal(signum: int, _frame: Any) -> None:
        if signum not in pending_signals:
            pending_signals.append(signum)

    if on_main_thread:
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                prev_handlers[sig] = signal.signal(sig, _defer_signal)
            except (OSError, ValueError):
                pass

    moved_to_backup = False
    activated = False
    propagating = False
    try:
        if had_existing:
            replace_path(final_dir, backup_dir)
            moved_to_backup = True
        replace_path(staging_dir, final_dir)
        activated = True
        if on_committed is not None:
            on_committed()
    except BaseException:
        propagating = True
        if moved_to_backup and backup_dir.exists() and not final_dir.exists():
            try:
                replace_path(backup_dir, final_dir)
            except OSError:
                pass
        raise
    finally:
        if activated and moved_to_backup and backup_dir.exists():
            try:
                safe_rmtree(backup_dir, trusted_root)
            except (OSError, ValueError):
                pass
        for sig, prev in prev_handlers.items():
            try:
                signal.signal(sig, prev)
            except (OSError, ValueError):
                pass
        if pending_signals and not propagating:
            # Re-deliver the first deferred termination signal now that final_dir
            # is safely in a consistent state.
            sig_to_raise = pending_signals[0]
            if hasattr(signal, "raise_signal"):
                signal.raise_signal(sig_to_raise)
            else:
                os.kill(os.getpid(), sig_to_raise)


def atomic_write_json(
    path: Path,
    payload: Dict[str, Any],
    trusted_root: Optional[Path] = None,
    *,
    compact: bool = False,
    ensure_ascii: bool = True,
    max_bytes: Optional[int] = None,
) -> None:
    if trusted_root is not None:
        assert_no_symlink_in_tree(path, trusted_root)
    elif path.is_symlink() or path.parent.is_symlink():
        raise ValueError(f"refusing to write JSON through symlink: {path}")
    if compact:
        encoded = json.dumps(
            payload,
            separators=(",", ":"),
            sort_keys=True,
            ensure_ascii=ensure_ascii,
        )
    else:
        encoded = json.dumps(
            payload,
            indent=2,
            sort_keys=True,
            ensure_ascii=ensure_ascii,
        )
    data = encoded.encode("utf-8") + b"\n"
    if max_bytes is not None and len(data) > max_bytes:
        raise ValueError(
            f"JSON payload exceeds maximum size ({len(data)} > {max_bytes} bytes): {path.name}"
        )
    ensure_private_dir(path.parent, trusted_root=trusted_root)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        if os.name != "nt":
            os.fchmod(fd, PRIVATE_FILE_MODE)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if trusted_root is not None:
            assert_no_symlink_in_tree(path, trusted_root)
        replace_path(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def read_json_bounded(
    path: Path,
    max_bytes: int = MAX_STATE_FILE_BYTES,
    trusted_root: Optional[Path] = None,
    *,
    raise_on_io_error: bool = False,
    raise_on_corrupt: bool = False,
) -> Optional[Dict[str, Any]]:
    if trusted_root is not None:
        try:
            assert_no_symlink_in_tree(path, trusted_root)
        except ValueError:
            if raise_on_io_error or raise_on_corrupt:
                raise
            return None
        except OSError:
            if raise_on_io_error:
                raise
            return None
    try:
        st = path.lstat()
    except FileNotFoundError:
        return None
    except OSError:
        if raise_on_io_error:
            raise
        return None
    if stat.S_ISLNK(st.st_mode):
        if raise_on_io_error or raise_on_corrupt:
            raise ValueError(f"refusing to read symlinked JSON file: {path}")
        return None
    if not stat.S_ISREG(st.st_mode):
        if raise_on_corrupt:
            raise ValueError(f"state JSON path is not a regular file: {path}")
        return None
    if st.st_size > max_bytes:
        if raise_on_corrupt:
            raise ValueError(
                f"JSON file exceeds maximum readable size ({st.st_size} > {max_bytes} bytes): {path}"
            )
        return None
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return None
    except OSError:
        if raise_on_io_error:
            raise
        return None
    if len(raw) > max_bytes:
        if raise_on_corrupt:
            raise ValueError(
                f"JSON file exceeds maximum readable size ({len(raw)} > {max_bytes} bytes): {path}"
            )
        return None
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        if raise_on_corrupt:
            raise ValueError(f"corrupted JSON state file {path.name}: {exc}") from exc
        return None
    if not isinstance(parsed, dict):
        if raise_on_corrupt:
            raise ValueError(f"invalid JSON state root in {path.name}: expected object")
        return None
    return parsed


def directory_size_bytes(path: Path) -> int:
    total = 0
    if not path.exists() or path.is_symlink():
        return 0
    for root, dirs, files in os.walk(path, followlinks=False):
        dirs[:] = [d for d in dirs if not (Path(root) / d).is_symlink()]
        for name in files:
            entry = Path(root) / name
            try:
                st = entry.lstat()
                if not entry.is_symlink():
                    total += st.st_size
            except OSError:
                continue
    return total


def is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError as exc:
        return exc.errno == errno.EPERM


def terminate_process_group(pid: int, grace_seconds: float = 2.0) -> bool:
    if pid <= 0 or not is_pid_alive(pid):
        return False
    if os.name != "nt":
        try:
            os.killpg(os.getpgid(pid), signal.SIGTERM)
        except OSError:
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                return False
    else:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            return False

    deadline = time.monotonic() + grace_seconds
    while time.monotonic() < deadline:
        if not is_pid_alive(pid):
            return True
        time.sleep(0.1)

    if os.name != "nt":
        try:
            os.killpg(os.getpgid(pid), signal.SIGKILL)
        except OSError:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
    else:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    return True


def normalize_os_name(raw_os: str) -> str:
    lower = raw_os.strip().lower()
    if lower.startswith("darwin"):
        return "darwin"
    if lower.startswith("win") or lower in ("cygwin", "msys"):
        return "windows"
    if lower.startswith("linux"):
        return "linux"
    return lower or "unknown"


def normalize_arch_name(raw_arch: str) -> str:
    lower = raw_arch.strip().lower()
    if lower in ("arm64", "aarch64"):
        return "arm64"
    if lower in ("x86_64", "amd64", "x64"):
        return "x86_64"
    return lower or "unknown"


def detect_platform(allow_unsupported: bool = False) -> Dict[str, Any]:
    os_name = sys.platform
    norm_os = normalize_os_name(os_name)
    raw_arch = platform.machine().lower()
    norm_arch = normalize_arch_name(raw_arch)
    apple_silicon = norm_os == "darwin" and norm_arch == "arm64"
    platform_key = f"{norm_os}/{norm_arch}"
    desktop_supported = norm_os in ("darwin", "linux", "windows")
    return {
        "os": os_name,
        "arch": raw_arch,
        "platform_key": platform_key,
        "apple_silicon": apple_silicon,
        "allow_unsupported": bool(allow_unsupported),
        "supported": desktop_supported or bool(allow_unsupported),
    }


def is_platform_supported(
    supported_platforms: Sequence[str],
    platform_info: Dict[str, Any],
) -> Tuple[bool, str]:
    """Evaluate per-engine or per-model platform compatibility."""
    if bool(platform_info.get("allow_unsupported")):
        return True, ""
    if not supported_platforms:
        return True, ""
    normalized_targets: List[str] = []
    for raw_target in supported_platforms:
        trimmed = str(raw_target).strip().lower()
        if not trimmed:
            continue
        if "/" in trimmed:
            t_os, t_arch = trimmed.split("/", 1)
            normalized_targets.append(f"{normalize_os_name(t_os)}/{normalize_arch_name(t_arch)}")
        else:
            normalized_targets.append(normalize_os_name(trimmed) if trimmed not in ("all", "*") else trimmed)
    if not normalized_targets or "all" in normalized_targets or "*" in normalized_targets:
        return True, ""

    key = str(platform_info.get("platform_key") or "").strip().lower()
    if not key:
        norm_os = normalize_os_name(str(platform_info.get("os") or sys.platform))
        norm_arch = normalize_arch_name(str(platform_info.get("arch") or platform.machine()))
        key = f"{norm_os}/{norm_arch}"
    host_os = key.split("/", 1)[0]

    if key in normalized_targets or host_os in normalized_targets:
        return True, ""
    if normalized_targets == ["darwin/arm64"]:
        return False, f"Requires Apple Silicon macOS (darwin/arm64); current host is {key}."
    return False, f"Supported on {', '.join(normalized_targets)}; current host is {key}."


def read_hardware_accel_pref(paths: RuntimePaths) -> Dict[str, Any]:
    record = read_json_bounded(paths.hardware_accel_file, trusted_root=paths.state_dir)
    if isinstance(record, dict) and isinstance(record.get("enabled"), bool):
        raw_seq = record.get("seq")
        seq = int(raw_seq) if isinstance(raw_seq, int) and not isinstance(raw_seq, bool) and raw_seq > 0 else 0
        return {
            "version": int(record.get("version") or 1),
            "enabled": bool(record["enabled"]),
            "seq": seq,
            "updated_at": str(record.get("updated_at") or ""),
        }
    return {
        "version": 1,
        "enabled": True,
        "seq": 0,
        "updated_at": "",
    }


def write_hardware_accel_pref(paths: RuntimePaths, enabled: bool) -> Dict[str, Any]:
    existing = read_hardware_accel_pref(paths)
    payload: Dict[str, Any] = {
        "version": 1,
        "enabled": bool(enabled),
        "updated_at": utc_now_iso(),
    }
    if existing.get("seq", 0) > 0:
        payload["seq"] = int(existing["seq"])
    atomic_write_json(paths.hardware_accel_file, payload, trusted_root=paths.state_dir)
    return payload


def _has_nvidia_gpu() -> bool:
    if shutil.which("nvidia-smi"):
        return True
    if os.name != "nt" and Path("/dev/nvidia0").exists():
        return True
    return False


def detect_hardware_accel(
    paths: RuntimePaths,
    platform_info: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    info = platform_info or detect_platform()
    pref = read_hardware_accel_pref(paths)
    key = str(info.get("platform_key") or "").strip().lower()
    if not key:
        norm_os = normalize_os_name(str(info.get("os") or sys.platform))
        norm_arch = normalize_arch_name(str(info.get("arch") or platform.machine()))
        key = f"{norm_os}/{norm_arch}"
    host_os, host_arch = (key.split("/", 1) + [""])[:2]

    if host_os == "darwin" and host_arch == "arm64":
        detected_backend = "metal"
        providers = ["metal", "coreml", "cpu"]
        device_label = "Apple Silicon · Metal / CoreML"
    elif host_os == "darwin":
        detected_backend = "coreml"
        providers = ["coreml", "cpu"]
        device_label = "macOS Intel · CoreML"
    elif host_os == "windows":
        if _has_nvidia_gpu():
            detected_backend = "cuda"
            providers = ["cuda", "directml", "cpu"]
            device_label = "NVIDIA CUDA / DirectML"
        else:
            detected_backend = "directml"
            providers = ["directml", "cpu"]
            device_label = "Windows DirectML"
    elif host_os == "linux" and _has_nvidia_gpu():
        detected_backend = "cuda"
        providers = ["cuda", "cpu"]
        device_label = "NVIDIA CUDA"
    else:
        detected_backend = "cpu"
        providers = ["cpu"]
        device_label = "CPU"

    enabled = bool(pref["enabled"])
    excluded_engines = ["mflux", "mlx-video"] if (host_os == "darwin" and host_arch == "arm64") else []
    return {
        "enabled": enabled,
        "detected_backend": detected_backend,
        "effective_backend": detected_backend if enabled else "cpu",
        "available_providers": providers,
        "device_label": device_label,
        "applies_to": ["voice_asr", "voice_tts", "onnx_extensions"],
        "excluded_engines": excluded_engines,
        "updated_at": str(pref.get("updated_at") or ""),
    }


def read_active_job(paths: RuntimePaths, target_type: str, target_id: str) -> Optional[Dict[str, Any]]:
    """Read-only job status probe. Never mutates disk even when a recorded PID
    is dead, so concurrent read-only status calls cannot clobber a newly started
    job written under TargetLock."""
    job_path = paths.job_file(target_type, target_id)
    record = read_json_bounded(job_path, trusted_root=paths.state_dir)
    if not record:
        return None
    status = record.get("status")
    if status == "running":
        pid = record.get("pid")
        if isinstance(pid, int) and pid > 0 and not is_pid_alive(pid):
            projected = dict(record)
            projected["status"] = "failed"
            projected["error"] = {
                "code": "INTERRUPTED",
                "message": "The background task exited unexpectedly before finishing.",
            }
            return projected
    return record


def write_job_record(paths: RuntimePaths, target_type: str, target_id: str, record: Dict[str, Any]) -> None:
    record = dict(record)
    record["updated_at"] = utc_now_iso()
    atomic_write_json(paths.job_file(target_type, target_id), record, trusted_root=paths.state_dir)


def clear_job_record(paths: RuntimePaths, target_type: str, target_id: str) -> None:
    try:
        job_path = paths.job_file(target_type, target_id)
        assert_no_symlink_in_tree(job_path, paths.state_dir)
        job_path.unlink(missing_ok=True)
    except (OSError, ValueError):
        pass


_IN_PROCESS_LOCKS_GUARD = threading.Lock()
_IN_PROCESS_LOCKS: Dict[str, threading.Lock] = {}


def _in_process_lock_for(path: Path) -> threading.Lock:
    key = os.path.abspath(str(path))
    with _IN_PROCESS_LOCKS_GUARD:
        lock = _IN_PROCESS_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _IN_PROCESS_LOCKS[key] = lock
        return lock


class TargetLock:
    """Non-blocking per-target lock preventing concurrent mutations across threads and processes."""

    def __init__(self, paths: RuntimePaths, target_type: str, target_id: str) -> None:
        self._state_dir = paths.state_dir
        self._path = paths.lock_file(target_type, target_id)
        self._fd: Optional[int] = None
        self._thread_lock: Optional[threading.Lock] = None

    def acquire(self) -> bool:
        ensure_private_dir(self._path.parent, trusted_root=self._state_dir)
        assert_no_symlink_in_tree(self._path, self._state_dir)
        tlock = _in_process_lock_for(self._path)
        if not tlock.acquire(blocking=False):
            return False
        try:
            fd = os.open(str(self._path), os.O_CREAT | os.O_RDWR, PRIVATE_FILE_MODE)
        except Exception:
            tlock.release()
            raise
        if fcntl is not None:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                os.close(fd)
                tlock.release()
                return False
        self._fd = fd
        self._thread_lock = tlock
        return True

    def release(self) -> None:
        if self._fd is not None:
            try:
                if fcntl is not None:
                    fcntl.flock(self._fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(self._fd)
            except OSError:
                pass
            self._fd = None
        if self._thread_lock is not None:
            try:
                self._thread_lock.release()
            except RuntimeError:
                pass
            self._thread_lock = None

    def __enter__(self) -> "TargetLock":
        if not self.acquire():
            raise BlockingIOError("target already has an active job")
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        self.release()


def default_user_bin_dirs(home: Path) -> List[Path]:
    dirs: List[Path] = [home / ".local" / "bin"]
    if os.name != "nt":
        dirs.extend([Path("/opt/homebrew/bin"), Path("/usr/local/bin")])
    return dirs


def sanitized_subprocess_env(extra_bin_dirs: Optional[List[Path]] = None) -> Dict[str, str]:
    allowed = {
        "HOME",
        "USER",
        "LOGNAME",
        "TMPDIR",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "PATH",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "REQUESTS_CA_BUNDLE",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "SIMPLEX_REGION",
        "SIMPLEX_REGION_FILE",
        "UV_DEFAULT_INDEX",
        "PIP_INDEX_URL",
        "PIP_EXTRA_INDEX_URL",
        "HF_ENDPOINT",
        "LINGERX_MANAGED",
        "LINGERX_DAEMON_INSTANCE",
        "LINGERX_DAEMON_PID",
        "LINGERX_OP_ID",
    }
    env = {k: v for k, v in os.environ.items() if k in allowed and v}
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
    env["PIP_NO_INPUT"] = "1"

    existing_parts = [p for p in env.get("PATH", "").split(os.pathsep) if p]
    add_parts: List[str] = []
    if extra_bin_dirs:
        add_parts.extend(str(d) for d in extra_bin_dirs)
    add_parts.extend(str(d) for d in default_user_bin_dirs(Path.home()))
    seen = set()
    merged: List[str] = []
    for item in existing_parts + add_parts:
        if item and item not in seen:
            seen.add(item)
            merged.append(item)
    env["PATH"] = os.pathsep.join(merged)
    return env
