"""Owner-only state persistence, job locking, platform probing, and disk helpers."""

from __future__ import annotations

import errno
import json
import os
import platform
import shutil
import signal
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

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


def utc_now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def ensure_private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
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
    if target.is_symlink():
        raise ValueError(f"refusing to delete symlinked path: {target}")
    if not is_within(target, allowed_root):
        raise ValueError(f"refusing to delete path outside managed root: {target}")
    if target.resolve() == allowed_root.resolve():
        raise ValueError("refusing to delete managed root directory itself")
    shutil.rmtree(target)


def atomic_write_json(path: Path, payload: Dict[str, Any]) -> None:
    ensure_private_dir(path.parent)
    data = json.dumps(payload, indent=2, sort_keys=True).encode("utf-8") + b"\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        if os.name != "nt":
            os.fchmod(fd, PRIVATE_FILE_MODE)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def read_json_bounded(path: Path, max_bytes: int = MAX_STATE_FILE_BYTES) -> Optional[Dict[str, Any]]:
    try:
        st = path.lstat()
    except OSError:
        return None
    if not path.is_file() or path.is_symlink() or st.st_size > max_bytes:
        return None
    try:
        raw = path.read_bytes()
        if len(raw) > max_bytes:
            return None
        parsed = json.loads(raw.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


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


def detect_platform(allow_unsupported: bool = False) -> Dict[str, Any]:
    os_name = sys.platform
    arch = platform.machine().lower()
    apple_silicon = os_name == "darwin" and arch in ("arm64", "aarch64")
    return {
        "os": os_name,
        "arch": arch,
        "apple_silicon": apple_silicon,
        "supported": apple_silicon or allow_unsupported,
    }


def read_active_job(paths: RuntimePaths, target_type: str, target_id: str) -> Optional[Dict[str, Any]]:
    job_path = paths.job_file(target_type, target_id)
    record = read_json_bounded(job_path)
    if not record:
        return None
    status = record.get("status")
    if status == "running":
        pid = record.get("pid")
        if isinstance(pid, int) and pid > 0 and not is_pid_alive(pid):
            record = dict(record)
            record["status"] = "failed"
            record["error"] = {
                "code": "INTERRUPTED",
                "message": "The background task exited unexpectedly before finishing.",
            }
            record["updated_at"] = utc_now_iso()
            try:
                atomic_write_json(job_path, record)
            except OSError:
                pass
    return record


def write_job_record(paths: RuntimePaths, target_type: str, target_id: str, record: Dict[str, Any]) -> None:
    record = dict(record)
    record["updated_at"] = utc_now_iso()
    atomic_write_json(paths.job_file(target_type, target_id), record)


def clear_job_record(paths: RuntimePaths, target_type: str, target_id: str) -> None:
    try:
        paths.job_file(target_type, target_id).unlink(missing_ok=True)
    except OSError:
        pass


class TargetLock:
    """Non-blocking per-target file lock preventing concurrent mutations."""

    def __init__(self, paths: RuntimePaths, target_type: str, target_id: str) -> None:
        self._path = paths.lock_file(target_type, target_id)
        self._fd: Optional[int] = None

    def acquire(self) -> bool:
        ensure_private_dir(self._path.parent)
        fd = os.open(str(self._path), os.O_CREAT | os.O_RDWR, PRIVATE_FILE_MODE)
        if fcntl is not None:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                os.close(fd)
                return False
        self._fd = fd
        return True

    def release(self) -> None:
        if self._fd is None:
            return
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
