"""Region-aware Hugging Face weight downloader, verifier, and removal for non-LLM models."""

from __future__ import annotations

import hashlib
import http.client
import ipaddress
import json
import os
import re
import secrets
import shutil
import signal
import socket
import ssl
import stat
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from . import SCHEMA_EVENT
from .catalog import MODELS, MODELS_BY_ID, ArtifactSpec, ModelSpec
from .engines import MultimodalError
from .state import (
    RuntimePaths,
    TargetLock,
    assert_no_symlink_in_tree,
    atomic_swap_directory,
    atomic_write_json,
    clear_job_record,
    directory_size_bytes,
    ensure_private_dir,
    is_platform_supported,
    normalize_job_id,
    read_active_job,
    read_json_bounded,
    recover_interrupted_swap,
    replace_path,
    safe_rmtree,
    terminate_process_group,
    utc_now_iso,
    write_job_record,
)

EmitFn = Callable[[Dict[str, Any]], None]

DISK_HEADROOM_BYTES = 512 * 1024 * 1024
CHUNK_SIZE_BYTES = 256 * 1024
NETWORK_READ_CHUNK_BYTES = 16 * 1024
PROGRESS_EMIT_INTERVAL_SECONDS = 0.35
MAX_TREE_RESPONSE_BYTES = 8 * 1024 * 1024
HTTP_TIMEOUT_SECONDS = 30
MAX_REDIRECTS = 5

_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")

ALLOWED_HF_HOSTS = frozenset(
    {
        "huggingface.co",
        "www.huggingface.co",
        "hf-mirror.com",
        "www.hf-mirror.com",
        "modelscope.cn",
        "www.modelscope.cn",
    }
)

ALLOWED_REDIRECT_EXACT_HOSTS = ALLOWED_HF_HOSTS | frozenset(
    {
        "hf.co",
        "cdn-lfs.huggingface.co",
        "cdn-lfs-us-1.huggingface.co",
        "cdn-lfs-eu-1.huggingface.co",
        "cas-bridge.xethub.hf.co",
        "transfer.xethub.hf.co",
        "cdn-lfs.hf-mirror.com",
    }
)

ALLOWED_REDIRECT_SUFFIXES = (
    ".huggingface.co",
    ".hf.co",
    ".hf-mirror.com",
    ".modelscope.cn",
    ".oss-cn-hangzhou.aliyuncs.com",
    ".oss-cn-beijing.aliyuncs.com",
    ".oss-cn-shanghai.aliyuncs.com",
    ".oss-cn-shenzhen.aliyuncs.com",
)

_HOSTNAME_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")

WEIGHT_FILE_SUFFIXES = (
    ".safetensors",
    ".onnx",
    ".ort",
    ".gguf",
    ".bin",
    ".pth",
    ".npz",
    ".mlx",
)


def _default_dns_resolver(host: str, port: int) -> List[str]:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    ips: List[str] = []
    seen = set()
    for info in infos:
        addr = info[4][0]
        if addr and addr not in seen:
            seen.add(addr)
            ips.append(addr)
    return ips


# Injectable resolver hook for deterministic unit tests (production always uses socket.getaddrinfo).
_DNS_RESOLVER: Callable[[str, int], Sequence[str]] = _default_dns_resolver


def _is_loopback_host(host: str) -> bool:
    lower = host.strip().lower().strip("[]")
    return lower in ("127.0.0.1", "localhost", "::1")


def _is_blocked_ip(raw_ip: str) -> bool:
    try:
        ip = ipaddress.ip_address(raw_ip.strip().strip("[]"))
    except ValueError:
        return True
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        mapped = ip.ipv4_mapped
        if (
            mapped.is_loopback
            or mapped.is_private
            or mapped.is_link_local
            or mapped.is_unspecified
            or mapped.is_multicast
            or mapped.is_reserved
        ):
            return True
    return bool(
        ip.is_loopback
        or ip.is_private
        or ip.is_link_local
        or ip.is_unspecified
        or ip.is_multicast
        or ip.is_reserved
    )


def _is_valid_hostname(host: str) -> bool:
    if not host or len(host) > 253 or ".." in host:
        return False
    labels = host.rstrip(".").split(".")
    return all(bool(_HOSTNAME_LABEL_RE.match(label)) for label in labels)


def _is_allowed_download_host(host: str, *, is_redirect: bool) -> bool:
    lower = host.strip().lower().rstrip(".")
    if not _is_valid_hostname(lower):
        return False
    if lower in ALLOWED_HF_HOSTS:
        return True
    if not is_redirect:
        return False
    if lower in ALLOWED_REDIRECT_EXACT_HOSTS:
        return True
    for suffix in ALLOWED_REDIRECT_SUFFIXES:
        if lower.endswith(suffix) and len(lower) > len(suffix):
            return True
    return False


def _resolve_and_validate_request_url(
    raw_url: str,
    *,
    allow_loopback: bool = False,
    pinned_loopback_origin: Optional[Tuple[str, str, int]] = None,
    is_redirect: bool = False,
    prev_scheme: Optional[str] = None,
) -> Tuple[str, str, str]:
    """Validate URL scheme/host/credentials and perform a single DNS lookup,
    returning (validated_url, host, pinned_ip) so connection establishment never
    performs a second DNS resolution (eliminating DNS rebinding TOCTOU)."""
    err_code = "REDIRECT_BLOCKED" if is_redirect else "INVALID_ENDPOINT"
    cleaned = raw_url.strip()
    if not cleaned or any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in cleaned):
        raise MultimodalError(err_code, "Malformed download URL.")
    parsed = urllib.parse.urlparse(cleaned)
    if parsed.username or parsed.password:
        raise MultimodalError(err_code, "Download URL must not embed credentials.")
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower().strip("[]")
    if not host:
        raise MultimodalError(err_code, "Download URL has an empty host.")
    if prev_scheme == "https" and scheme != "https":
        raise MultimodalError("REDIRECT_BLOCKED", f"Refusing HTTPS downgrade redirect to {scheme or 'unknown'}://.")

    port = parsed.port or (443 if scheme == "https" else 80)
    if (
        not is_redirect
        and allow_loopback
        and pinned_loopback_origin is not None
        and _is_loopback_host(host)
        and (scheme, host, port) == pinned_loopback_origin
    ):
        pinned = "127.0.0.1" if host == "localhost" else host
        return cleaned, host, pinned

    if scheme != "https":
        raise MultimodalError(err_code, f"Download URL must use HTTPS (got {scheme or 'empty'}).")
    if not _is_allowed_download_host(host, is_redirect=is_redirect):
        raise MultimodalError(err_code, f"Disallowed download host: {host}")

    try:
        ips = list(_DNS_RESOLVER(host, port))
    except OSError as exc:
        raise MultimodalError("NETWORK_UNAVAILABLE", f"DNS resolution failed for {host}: {exc}") from exc
    if not ips:
        raise MultimodalError("NETWORK_UNAVAILABLE", f"DNS resolution returned no addresses for {host}.")
    for ip_str in ips:
        if _is_blocked_ip(ip_str):
            raise MultimodalError(
                err_code,
                f"Download host {host} resolved to a disallowed private or loopback IP address.",
            )
    return cleaned, host, ips[0].strip().strip("[]")


def _validate_request_url(
    raw_url: str,
    *,
    allow_loopback: bool = False,
    pinned_loopback_origin: Optional[Tuple[str, str, int]] = None,
    is_redirect: bool = False,
    prev_scheme: Optional[str] = None,
) -> Tuple[str, str]:
    cleaned, host, _ = _resolve_and_validate_request_url(
        raw_url,
        allow_loopback=allow_loopback,
        pinned_loopback_origin=pinned_loopback_origin,
        is_redirect=is_redirect,
        prev_scheme=prev_scheme,
    )
    return cleaned, host


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection that connects directly to a pre-validated IP address
    while keeping the original allowlisted hostname for TLS SNI and cert checks."""

    def __init__(self, host: str, port: Optional[int] = None, *, pinned_ip: str, **kwargs: Any) -> None:
        super().__init__(host, port=port, **kwargs)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        if not self._pinned_ip or _is_blocked_ip(self._pinned_ip):
            raise MultimodalError(
                "REDIRECT_BLOCKED",
                f"Refusing connection to disallowed IP: {self._pinned_ip or 'empty'}",
            )
        sock = socket.create_connection(
            (self._pinned_ip, self.port),
            self.timeout,
            self.source_address,
        )
        if self._tunnel_host:
            self.sock = sock
            self._tunnel()
        server_hostname = self._tunnel_host if self._tunnel_host else self.host
        self.sock = self._context.wrap_socket(sock, server_hostname=server_hostname)


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """HTTPConnection restricted to an explicitly pinned loopback test origin."""

    def __init__(self, host: str, port: Optional[int] = None, *, pinned_ip: str, **kwargs: Any) -> None:
        super().__init__(host, port=port, **kwargs)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        if not _is_loopback_host(self._pinned_ip):
            raise MultimodalError("INVALID_ENDPOINT", f"HTTP is only permitted on pinned loopback hosts: {self._pinned_ip}")
        self.sock = socket.create_connection(
            (self._pinned_ip, self.port),
            self.timeout,
            self.source_address,
        )


class _PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req: urllib.request.Request) -> Any:
        pinned_ip = getattr(req, "_linger_pinned_ip", "")
        if not getattr(req, "_linger_validated", False) or not pinned_ip:
            _, _, pinned_ip = _resolve_and_validate_request_url(
                req.full_url,
                allow_loopback=False,
                pinned_loopback_origin=None,
                is_redirect=bool(getattr(req, "_linger_is_redirect", False)),
            )
        ctx = ssl.create_default_context()

        def _make_conn(host: str, **kwargs: Any) -> _PinnedHTTPSConnection:
            kwargs.pop("context", None)
            kwargs.pop("check_hostname", None)
            return _PinnedHTTPSConnection(host, pinned_ip=pinned_ip, context=ctx, **kwargs)

        return self.do_open(_make_conn, req)


class _PinnedHTTPHandler(urllib.request.HTTPHandler):
    def __init__(
        self,
        *,
        allow_loopback: bool = False,
        pinned_loopback_origin: Optional[Tuple[str, str, int]] = None,
    ) -> None:
        super().__init__()
        self._allow_loopback = allow_loopback
        self._pinned_loopback_origin = pinned_loopback_origin

    def http_open(self, req: urllib.request.Request) -> Any:
        is_redirect = bool(getattr(req, "_linger_is_redirect", False))
        parsed = urllib.parse.urlparse(req.full_url)
        scheme = (parsed.scheme or "").lower()
        host = (parsed.hostname or "").lower().strip("[]")
        port = parsed.port or 80
        if (
            is_redirect
            or not self._allow_loopback
            or self._pinned_loopback_origin is None
            or not _is_loopback_host(host)
            or (scheme, host, port) != self._pinned_loopback_origin
        ):
            raise MultimodalError(
                "REDIRECT_BLOCKED" if is_redirect else "INVALID_ENDPOINT",
                f"Plain HTTP download request refused for {host or 'empty'}.",
            )
        pinned_ip = getattr(req, "_linger_pinned_ip", "") or ("127.0.0.1" if host == "localhost" else host)

        def _make_conn(h: str, **kwargs: Any) -> _PinnedHTTPConnection:
            return _PinnedHTTPConnection(h, pinned_ip=pinned_ip, **kwargs)

        return self.do_open(_make_conn, req)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Per-hop redirect validator enforcing HTTPS-only, allowlisted CDN hosts,
    and single-resolution IP pinning."""

    def __init__(self, max_redirects: int = MAX_REDIRECTS) -> None:
        super().__init__()
        self._max_redirects = max_redirects
        self._redirects_seen = 0

    def redirect_request(self, req: Any, fp: Any, code: int, msg: Any, headers: Any, newurl: str) -> Any:
        self._redirects_seen += 1
        if self._redirects_seen > self._max_redirects:
            raise MultimodalError(
                "REDIRECT_BLOCKED",
                f"Exceeded maximum HTTP redirect hops ({self._max_redirects}).",
            )
        target_url = urllib.parse.urljoin(req.full_url, newurl)
        prev_scheme = (urllib.parse.urlparse(req.full_url).scheme or "").lower()
        validated_url, _, pinned_ip = _resolve_and_validate_request_url(
            target_url,
            allow_loopback=False,
            pinned_loopback_origin=None,
            is_redirect=True,
            prev_scheme=prev_scheme,
        )
        next_req = super().redirect_request(req, fp, code, msg, headers, validated_url)
        if next_req is None:
            raise MultimodalError("REDIRECT_BLOCKED", f"HTTP redirect ({code}) rejected.")
        next_req._linger_pinned_ip = pinned_ip  # type: ignore[attr-defined]
        next_req._linger_validated = True  # type: ignore[attr-defined]
        next_req._linger_is_redirect = True  # type: ignore[attr-defined]
        return next_req

    def http_error_302(self, req: Any, fp: Any, code: int, msg: Any, headers: Any) -> Any:
        location = headers.get("location") or headers.get("uri")
        if not location:
            if fp is not None:
                try:
                    fp.close()
                except OSError:
                    pass
            raise MultimodalError("REDIRECT_BLOCKED", "HTTP redirect response missing Location header.")
        return super().http_error_302(req, fp, code, msg, headers)

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


def _pinned_origin_for_endpoint(endpoint: str) -> Tuple[bool, Optional[Tuple[str, str, int]]]:
    parsed = urllib.parse.urlparse(endpoint.strip())
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower().strip("[]")
    if _is_loopback_host(host) and scheme in ("http", "https"):
        port = parsed.port or (443 if scheme == "https" else 80)
        return True, (scheme, host, port)
    return False, None


def _safe_urlopen(
    url: str,
    headers: Dict[str, str],
    *,
    allow_loopback: bool = False,
    pinned_loopback_origin: Optional[Tuple[str, str, int]] = None,
    timeout: int = HTTP_TIMEOUT_SECONDS,
) -> Any:
    validated_url, _, pinned_ip = _resolve_and_validate_request_url(
        url,
        allow_loopback=allow_loopback,
        pinned_loopback_origin=pinned_loopback_origin,
        is_redirect=False,
    )
    req = urllib.request.Request(validated_url, headers=headers)
    req._linger_pinned_ip = pinned_ip  # type: ignore[attr-defined]
    req._linger_validated = True  # type: ignore[attr-defined]
    req._linger_is_redirect = False  # type: ignore[attr-defined]
    opener = urllib.request.build_opener(
        _PinnedHTTPHandler(
            allow_loopback=allow_loopback,
            pinned_loopback_origin=pinned_loopback_origin,
        ),
        _PinnedHTTPSHandler(),
        _SafeRedirectHandler(max_redirects=MAX_REDIRECTS),
    )
    return opener.open(req, timeout=timeout)


class _TransferTracker:
    """Tracks actual received bytes per real connected host for networkactivity accounting."""

    def __init__(
        self,
        *,
        on_delta: Optional[Callable[[str, int], None]] = None,
    ) -> None:
        self._bytes_by_host: Dict[str, int] = {}
        self._order: List[str] = []
        self._on_delta = on_delta

    def record(self, host: str, num_bytes: int) -> None:
        clean = host.strip().lower().strip("[]")
        if not clean:
            return
        if clean not in self._bytes_by_host:
            self._bytes_by_host[clean] = 0
            self._order.append(clean)
        if num_bytes > 0:
            added = int(num_bytes)
            self._bytes_by_host[clean] += added
            if self._on_delta is not None:
                self._on_delta(clean, added)

    def add_bytes(self, host: str, num_bytes: int) -> None:
        self.record(host, num_bytes)

    def hosts(self) -> List[str]:
        return list(self._order)

    def total_bytes(self) -> int:
        return sum(self._bytes_by_host.values())

    def snapshot(self, status: str, *, estimated: bool = False) -> List[Dict[str, Any]]:
        return [
            {
                "host": host,
                "bytes_received": self._bytes_by_host[host],
                "status": status,
                "estimated": estimated,
            }
            for host in self._order
        ]


def _source_for_host(host: str) -> str:
    lower = host.strip().lower()
    if "modelscope.cn" in lower:
        return "modelscope"
    if "hf-mirror" in lower:
        return "hf-mirror"
    return "huggingface"


def _validate_hf_endpoint(raw_url: str, allow_loopback: bool = False) -> Tuple[str, str]:
    parsed = urllib.parse.urlparse(raw_url.strip())
    host = (parsed.hostname or "").lower()
    if parsed.username or parsed.password:
        raise MultimodalError("INVALID_ENDPOINT", "Download endpoint must not embed credentials.")
    if allow_loopback and _is_loopback_host(host) and parsed.scheme in ("http", "https"):
        source = _source_for_host(host)
        return raw_url.rstrip("/"), source
    if parsed.scheme != "https" or host not in ALLOWED_HF_HOSTS:
        raise MultimodalError("INVALID_ENDPOINT", f"Disallowed download endpoint host: {host or 'empty'}")
    source = _source_for_host(host)
    return f"https://{host}", source


def resolve_region(explicit_region: Optional[str] = None) -> str:
    valid = ("cn", "global", "modelscope", "auto")
    if explicit_region and explicit_region.strip().lower() in valid:
        val = explicit_region.strip().lower()
        return "global" if val == "auto" else val
    env_region = os.environ.get("SIMPLEX_REGION", "").strip().lower()
    if env_region in valid and env_region != "auto":
        return env_region
    region_file = os.environ.get("SIMPLEX_REGION_FILE", "").strip()
    if region_file:
        rec = read_json_bounded(Path(region_file), max_bytes=64 * 1024)
        if isinstance(rec, dict):
            file_val = str(rec.get("region", "")).strip().lower()
            if file_val in ("cn", "global", "modelscope"):
                return file_val
    return "global"


def ordered_endpoints(
    region: str,
    explicit_endpoint: Optional[str] = None,
    *,
    include_modelscope: bool = False,
    source_override: Optional[str] = None,
) -> List[Tuple[str, str]]:
    if explicit_endpoint and explicit_endpoint.strip():
        return [_validate_hf_endpoint(explicit_endpoint.strip(), allow_loopback=True)]
    norm_source = (source_override or "").strip().lower()
    norm = region.strip().lower()
    if norm_source == "modelscope":
        return [("https://modelscope.cn", "modelscope")]
    if norm_source == "huggingface":
        if norm == "cn":
            return [
                ("https://hf-mirror.com", "hf-mirror"),
                ("https://huggingface.co", "huggingface"),
            ]
        return [
            ("https://huggingface.co", "huggingface"),
            ("https://hf-mirror.com", "hf-mirror"),
        ]
    if norm == "modelscope":
        return [
            ("https://modelscope.cn", "modelscope"),
            ("https://hf-mirror.com", "hf-mirror"),
            ("https://huggingface.co", "huggingface"),
        ]
    if norm == "cn":
        endpoints: List[Tuple[str, str]] = [("https://hf-mirror.com", "hf-mirror")]
        if include_modelscope:
            endpoints.append(("https://modelscope.cn", "modelscope"))
        endpoints.append(("https://huggingface.co", "huggingface"))
        return endpoints
    endpoints = [
        ("https://huggingface.co", "huggingface"),
        ("https://hf-mirror.com", "hf-mirror"),
    ]
    if include_modelscope:
        endpoints.append(("https://modelscope.cn", "modelscope"))
    return endpoints


def _safe_rel_path(raw: str) -> Optional[Path]:
    cleaned = raw.strip()
    if not cleaned or cleaned.startswith("/") or "\\" in cleaned or "\x00" in cleaned:
        return None
    parts = cleaned.split("/")
    for part in parts:
        if part in ("", ".", "..") or ":" in part:
            return None
    return Path(*parts)


def _is_sha256_hex(raw: str) -> bool:
    return bool(_SHA256_HEX_RE.match(raw.strip().lower()))


def _dir_has_weights(directory: Path) -> bool:
    if not directory.is_dir() or directory.is_symlink():
        return False
    for root, dirs, files in os.walk(directory, followlinks=False):
        dirs[:] = [d for d in dirs if not (Path(root) / d).is_symlink()]
        for name in files:
            lower = name.lower()
            if not lower.endswith(WEIGHT_FILE_SUFFIXES):
                continue
            entry = Path(root) / name
            try:
                st = entry.lstat()
            except OSError:
                continue
            if stat.S_ISREG(st.st_mode) and st.st_size > 0:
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

    # 2. Check Hugging Face hub cache. For mflux models, rely strictly on
    # authoritative huggingface_hub local_files_only=True resolution with zero
    # manual ~/.cache/huggingface/hub/models--* layout walking.
    if spec.engine == "mflux":
        from .mflux_preflight import _check_hf_repo_cached_internal

        hf_cache_dir = str(home / ".cache" / "huggingface" / "hub")
        for repo in spec.hf_cache_repos:
            probe = _check_hf_repo_cached_internal(repo, cache_dir=hf_cache_dir)
            snap_str = str(probe.get("snapshot_path") or "").strip()
            if probe.get("cached") and snap_str:
                snap_path = Path(snap_str)
                if snap_path.is_dir():
                    return snap_path
        return None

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


PROBE_INLINE_SHA256_MAX_BYTES = 64 * 1024 * 1024


def _trusted_model_root(spec: ModelSpec, paths: RuntimePaths) -> Path:
    target = paths.model_dir(spec.engine, spec.dir_name)
    fallback = paths.omlx_model_dir if (spec.engine == "omlx" and paths.omlx_model_dir is not None) else paths.base_dir
    return paths.trusted_root_for(target, fallback)


def _dir_has_part_or_symlink(directory: Path) -> bool:
    if not directory.is_dir() or directory.is_symlink():
        return True
    for root, dirs, files in os.walk(directory, followlinks=False):
        for dname in dirs:
            if (Path(root) / dname).is_symlink():
                return True
        for name in files:
            entry = Path(root) / name
            if entry.is_symlink():
                return True
            lower = name.lower()
            if lower.endswith(".part") or lower.endswith(".part.meta.json"):
                return True
    return False


def _manifest_covers_artifacts(
    target: Path,
    spec: ModelSpec,
    manifest: Optional[Dict[str, Any]],
    trusted_root: Path,
    *,
    verify_hashes: bool = False,
) -> bool:
    if not isinstance(manifest, dict):
        return False
    raw_artifacts = manifest.get("artifacts")
    if not isinstance(raw_artifacts, list) or not raw_artifacts:
        return False
    expected_artifacts = spec.effective_artifacts()
    if len(raw_artifacts) != len(expected_artifacts):
        return False
    by_key: Dict[Tuple[str, str], Dict[str, Any]] = {}
    for entry in raw_artifacts:
        if not isinstance(entry, dict):
            return False
        repo = str(entry.get("repo_id") or "").strip()
        subdir = str(entry.get("subdir") or "").strip()
        if not repo:
            return False
        by_key[(repo, subdir)] = entry

    total_listed_files = 0
    total_listed_bytes = 0
    has_manifest_weight = False
    for expected in expected_artifacts:
        key = (expected.repo_id, expected.subdir)
        entry = by_key.get(key)
        if entry is None:
            return False
        expected_rev = (expected.revision or "main").strip()
        entry_rev = str(entry.get("revision") or "").strip()
        if not entry_rev or entry_rev != expected_rev:
            return False
        files = entry.get("files")
        if not isinstance(files, list) or not files:
            return False
        subdir_path = _safe_rel_path(expected.subdir) if expected.subdir else None
        if expected.subdir and subdir_path is None:
            return False
        artifact_root = (target / subdir_path) if subdir_path is not None else target
        listed_paths = set()
        artifact_bytes = 0
        for fitem in files:
            if not isinstance(fitem, dict):
                return False
            rel = str(fitem.get("path") or "").strip()
            rel_obj = _safe_rel_path(rel)
            if rel_obj is None:
                return False
            lower_rel = rel.lower()
            if lower_rel.endswith(".part") or lower_rel.endswith(".part.meta.json"):
                return False
            if rel in listed_paths:
                return False
            listed_paths.add(rel)
            file_path = artifact_root / rel_obj
            try:
                assert_no_symlink_in_tree(file_path, trusted_root)
                st = file_path.lstat()
            except (OSError, ValueError):
                return False
            if not stat.S_ISREG(st.st_mode):
                return False
            declared_size = fitem.get("size")
            if not isinstance(declared_size, int) or isinstance(declared_size, bool) or declared_size < 0:
                return False
            if st.st_size != declared_size:
                return False
            if lower_rel.endswith(WEIGHT_FILE_SUFFIXES):
                if st.st_size <= 0:
                    return False
                has_manifest_weight = True
            declared_sha = str(fitem.get("sha256") or "").strip().lower()
            if not _is_sha256_hex(declared_sha):
                return False
            recorded_mtime = fitem.get("mtime_ns")
            must_hash = (
                verify_hashes
                or st.st_size <= PROBE_INLINE_SHA256_MAX_BYTES
                or not isinstance(recorded_mtime, int)
                or recorded_mtime != st.st_mtime_ns
            )
            if must_hash and _file_sha256(file_path) != declared_sha:
                return False
            artifact_bytes += declared_size
        if "file_count" in entry:
            art_fc = entry.get("file_count")
            if not isinstance(art_fc, int) or isinstance(art_fc, bool) or art_fc != len(files):
                return False
        for bytes_key in ("bytes_total", "total_bytes"):
            if bytes_key in entry:
                art_bt = entry.get(bytes_key)
                if not isinstance(art_bt, int) or isinstance(art_bt, bool) or art_bt != artifact_bytes:
                    return False
        for req_file in expected.files:
            if req_file.strip() and req_file.strip() not in listed_paths:
                return False
        total_listed_files += len(files)
        total_listed_bytes += artifact_bytes

    if "file_count" in manifest:
        top_fc = manifest.get("file_count")
        if not isinstance(top_fc, int) or isinstance(top_fc, bool) or top_fc != total_listed_files:
            return False
    for bytes_key in ("bytes_total", "total_bytes"):
        if bytes_key in manifest:
            top_bt = manifest.get(bytes_key)
            if not isinstance(top_bt, int) or isinstance(top_bt, bool) or top_bt != total_listed_bytes:
                return False
    return has_manifest_weight


def _is_valid_legacy_single_repo_manifest(
    target: Path,
    spec: ModelSpec,
    manifest: Dict[str, Any],
) -> bool:
    """Validate legacy baseline (2d3abbf68) single-repo .complete.json manifests
    that predate per-artifact files/sha256 entries without letting truncated or
    weightless directories slip through."""
    if len(spec.effective_artifacts()) != 1:
        return False
    if "artifacts" in manifest or "files" in manifest:
        return False
    schema_ver = manifest.get("schema_version")
    if schema_ver is not None and schema_ver != 1:
        return False
    model_id = str(manifest.get("model_id") or "").strip()
    if model_id != spec.id:
        return False
    repo_id = str(manifest.get("repo_id") or "").strip()
    valid_repos = {
        r
        for r in (
            spec.repo_id,
            spec.effective_artifact_repo_id(),
            spec.effective_upstream_repo_id(),
        )
        if r
    }
    if not repo_id or repo_id not in valid_repos:
        return False
    ts = str(manifest.get("downloaded_at") or manifest.get("completed_at") or "").strip()
    if not ts:
        return False
    if "engine" in manifest and str(manifest.get("engine") or "").strip() != spec.engine:
        return False
    if "file_count" in manifest:
        fc = manifest.get("file_count")
        if not isinstance(fc, int) or isinstance(fc, bool) or fc < 1:
            return False
    if "total_bytes" in manifest:
        tb = manifest.get("total_bytes")
        if not isinstance(tb, int) or isinstance(tb, bool) or tb <= 0:
            return False
    return _dir_has_weights(target)


def _probe_managed_model(
    spec: ModelSpec,
    paths: RuntimePaths,
    *,
    verify_hashes: bool = False,
) -> Tuple[Optional[Path], Optional[Dict[str, Any]]]:
    target = paths.model_dir(spec.engine, spec.dir_name)
    trusted_root = _trusted_model_root(spec, paths)
    # Read-only probe MUST never mutate disk or invoke recover_interrupted_swap
    # without TargetLock, which would race an in-flight atomic_swap_directory.
    try:
        assert_no_symlink_in_tree(target, trusted_root)
    except ValueError:
        return None, None
    if not target.is_dir() or target.is_symlink():
        return None, None
    if _dir_has_part_or_symlink(target):
        return None, None

    manifest_path = paths.model_manifest(target)
    if os.path.lexists(str(manifest_path)):
        manifest = read_json_bounded(manifest_path, trusted_root=trusted_root)
        if manifest is None:
            return None, None
        schema_ver = manifest.get("schema_version")
        is_structured_v2 = (
            (isinstance(schema_ver, int) and not isinstance(schema_ver, bool) and schema_ver >= 2)
            or "artifacts" in manifest
            or "files" in manifest
        )
        if is_structured_v2:
            if _manifest_covers_artifacts(target, spec, manifest, trusted_root, verify_hashes=verify_hashes):
                return target, manifest
            return None, None
        if _is_valid_legacy_single_repo_manifest(target, spec, manifest):
            return target, manifest
        return None, None

    expected_artifacts = spec.effective_artifacts()
    if len(expected_artifacts) > 1:
        return None, None
    if _dir_has_weights(target):
        return target, None
    return None, None


def probe_model(
    spec: ModelSpec,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
) -> Dict[str, Any]:
    managed_path, manifest = _probe_managed_model(spec, paths)
    external_path = None
    mflux_preflight_executed = False
    if managed_path is None:
        if spec.engine == "mflux":
            from .mflux_preflight import _check_hf_repo_cached_internal

            hf_cache_dir = str(paths.resolved_home() / ".cache" / "huggingface" / "hub")
            for repo in spec.hf_cache_repos:
                probe = _check_hf_repo_cached_internal(repo, cache_dir=hf_cache_dir)
                if probe.get("huggingface_hub_available"):
                    mflux_preflight_executed = True
                snap_str = str(probe.get("snapshot_path") or "").strip()
                if probe.get("cached") and snap_str:
                    snap_path = Path(snap_str)
                    if snap_path.is_dir():
                        external_path = snap_path
                        break
        else:
            external_path = _probe_external_model(spec, paths.resolved_home())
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
    supported, unsupported_reason = is_platform_supported(spec.supported_platforms, platform_info)
    view: Dict[str, Any] = {
        "id": spec.id,
        "name": spec.name,
        "engine": spec.engine,
        "modality": spec.modality,
        "role": spec.role,
        "license": spec.license,
        "quantization": spec.quantization,
        "repo_id": spec.repo_id,
        "upstream_repo_id": spec.effective_upstream_repo_id(),
        "artifact_repo_id": spec.effective_artifact_repo_id(),
        "artifacts_count": len(spec.effective_artifacts()),
        "supported": supported,
        "unsupported_reason": unsupported_reason,
        "supported_platforms": list(spec.supported_platforms),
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
    if spec.engine == "mflux":
        from .mflux_preflight import MFLUX_PREFLIGHT_SOURCE

        rec_bits = spec.prequant_quant_bits or 4
        prequant_repo = spec.prequant_repo_for_bits(rec_bits)
        view["prequant_quant_bits"] = rec_bits
        view["recommended_quant_bits"] = rec_bits
        if prequant_repo:
            view["prequant_repo"] = prequant_repo
        view["supports_small_text_encoder"] = spec.supports_small_text_encoder
        view["small_text_encoder_active"] = spec.supports_small_text_encoder
        if spec.small_text_encoder_savings_gb > 0:
            view["small_text_encoder_savings_gb"] = spec.small_text_encoder_savings_gb
        if spec.default_steps > 0:
            view["default_steps"] = spec.default_steps
        view["no_vae"] = spec.no_vae
        # Only stamp cache_preflight_source / offline_cache_ready when the
        # authoritative huggingface_hub local_files_only=True preflight ran.
        if mflux_preflight_executed:
            view["offline_cache_ready"] = external_path is not None
            view["cache_preflight_source"] = MFLUX_PREFLIGHT_SOURCE
    return view


def probe_all_models(paths: RuntimePaths, platform_info: Dict[str, Any]) -> List[Dict[str, Any]]:
    return [probe_model(spec, paths, platform_info) for spec in MODELS]


def _fetch_repo_tree(
    endpoint: str,
    repo_id: str,
    *,
    source: str = "huggingface",
    revision: str = "main",
    tracker: Optional[_TransferTracker] = None,
) -> List[Dict[str, Any]]:
    rev = urllib.parse.quote(revision or "main", safe="")
    if source == "modelscope":
        url = f"{endpoint}/api/v1/models/{repo_id}/repo/files?Revision={rev}&Recursive=True"
    else:
        url = f"{endpoint}/api/models/{repo_id}/tree/{rev}?recursive=1"
    allow_loopback, pinned_origin = _pinned_origin_for_endpoint(endpoint)
    headers = {"User-Agent": "linger-localmodels-multimodal/0.1"}
    with _safe_urlopen(
        url,
        headers,
        allow_loopback=allow_loopback,
        pinned_loopback_origin=pinned_origin,
        timeout=HTTP_TIMEOUT_SECONDS,
    ) as resp:
        actual_host = (urllib.parse.urlparse(resp.geturl()).hostname or "").lower()
        read_fn = getattr(resp, "read1", resp.read)
        chunks: List[bytes] = []
        total_raw = 0
        while True:
            try:
                chunk = read_fn(NETWORK_READ_CHUNK_BYTES)
            except http.client.IncompleteRead as inc_exc:
                if inc_exc.partial and tracker is not None:
                    tracker.add_bytes(actual_host, len(inc_exc.partial))
                raise MultimodalError(
                    "DOWNLOAD_FAILED",
                    f"Interrupted repository metadata stream for {repo_id}.",
                ) from inc_exc
            if not chunk:
                break
            if tracker is not None:
                tracker.add_bytes(actual_host, len(chunk))
            total_raw += len(chunk)
            if total_raw > MAX_TREE_RESPONSE_BYTES:
                raise MultimodalError("DOWNLOAD_FAILED", "Repository metadata response exceeded size cap.")
            chunks.append(chunk)
        raw = b"".join(chunks)
        parsed = json.loads(raw.decode("utf-8"))
        files: List[Dict[str, Any]] = []
        if source == "modelscope":
            data = parsed.get("Data") if isinstance(parsed, dict) else None
            entries = data.get("Files") if isinstance(data, dict) else None
            if not isinstance(entries, list):
                raise MultimodalError("DOWNLOAD_FAILED", "Unexpected ModelScope repository response shape.")
            for item in entries:
                if not isinstance(item, dict):
                    continue
                item_type = str(item.get("Type") or "blob").lower()
                if item_type == "tree":
                    continue
                rel = str(item.get("Path") or "")
                if not rel or rel.startswith(".git"):
                    continue
                if _safe_rel_path(rel) is None:
                    raise MultimodalError("DOWNLOAD_FAILED", f"Unsafe repository file path: {rel}")
                size = int(item.get("Size") or 0)
                sha256_raw = str(item.get("Sha256") or "").strip().lower()
                sha256 = sha256_raw if len(sha256_raw) == 64 else ""
                files.append({"path": rel, "size": max(0, size), "sha256": sha256})
        else:
            if not isinstance(parsed, list):
                raise MultimodalError("DOWNLOAD_FAILED", "Unexpected repository tree response shape.")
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


def _check_disk_space(target_parent: Path, required_bytes: int, trusted_root: Optional[Path] = None) -> None:
    ensure_private_dir(target_parent, trusted_root=trusted_root)
    usage = shutil.disk_usage(target_parent)
    needed = required_bytes + DISK_HEADROOM_BYTES
    if usage.free < needed:
        free_gb = usage.free / (1024**3)
        need_gb = needed / (1024**3)
        raise MultimodalError(
            "DISK_INSUFFICIENT",
            f"Not enough free disk space ({free_gb:.1f} GB free, need ~{need_gb:.1f} GB).",
        )


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            buf = handle.read(CHUNK_SIZE_BYTES)
            if not buf:
                break
            digest.update(buf)
    return digest.hexdigest().lower()


def _part_meta_path(dest: Path) -> Path:
    return dest.with_name(dest.name + ".part.meta.json")


def _cleanup_part_files(part_path: Path, part_meta_path: Path) -> None:
    try:
        part_path.unlink(missing_ok=True)
    except OSError:
        pass
    try:
        part_meta_path.unlink(missing_ok=True)
    except OSError:
        pass


def _download_file_with_metadata(
    endpoint: str,
    repo_id: str,
    rel_path: str,
    dest: Path,
    expected_size: int,
    expected_sha256: str,
    on_bytes: Callable[[int], None],
    *,
    source: str = "huggingface",
    revision: str = "main",
    prior_revision: Optional[str] = None,
    trusted_root: Optional[Path] = None,
    tracker: Optional[_TransferTracker] = None,
) -> Tuple[int, str]:
    encoded = "/".join(urllib.parse.quote(part, safe="") for part in rel_path.split("/"))
    rev = urllib.parse.quote(revision or "main", safe="")
    if source == "modelscope":
        url = f"{endpoint}/models/{repo_id}/resolve/{rev}/{encoded}"
    else:
        url = f"{endpoint}/{repo_id}/resolve/{rev}/{encoded}?download=true"

    if trusted_root is not None:
        try:
            assert_no_symlink_in_tree(dest, trusted_root)
            ensure_private_dir(dest.parent, trusted_root=trusted_root)
        except ValueError as exc:
            raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
    else:
        dest.parent.mkdir(parents=True, exist_ok=True)
    part_path = dest.with_name(dest.name + ".part")
    part_meta_path = _part_meta_path(dest)
    if trusted_root is not None:
        try:
            assert_no_symlink_in_tree(part_path, trusted_root)
            assert_no_symlink_in_tree(part_meta_path, trusted_root)
        except ValueError as exc:
            raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

    norm_rev = (revision or "main").strip()
    norm_sha = expected_sha256.strip().lower()

    # Never skip solely on file size equality; require matching revision AND
    # verified SHA-256 against the remote expected checksum.
    revision_matches = prior_revision is None or prior_revision.strip() == norm_rev
    if revision_matches and dest.is_file() and not dest.is_symlink() and norm_sha:
        dest_size = dest.stat().st_size
        if (expected_size <= 0 or dest_size == expected_size) and _file_sha256(dest) == norm_sha:
            on_bytes(dest_size)
            return dest_size, norm_sha

    expected_meta = {
        "repo_id": repo_id,
        "revision": norm_rev,
        "path": rel_path,
        "url": url,
        "expected_size": int(expected_size),
        "expected_sha256": norm_sha,
    }

    existing = 0
    if part_path.is_file() and not part_path.is_symlink():
        part_size = part_path.stat().st_size
        meta_exists = os.path.lexists(str(part_meta_path))
        can_resume = False
        if meta_exists:
            saved_meta = read_json_bounded(part_meta_path, trusted_root=trusted_root)
            can_resume = (
                isinstance(saved_meta, dict)
                and saved_meta.get("repo_id") == expected_meta["repo_id"]
                and saved_meta.get("revision") == expected_meta["revision"]
                and saved_meta.get("path") == expected_meta["path"]
                and saved_meta.get("url") == expected_meta["url"]
                and saved_meta.get("expected_size") == expected_meta["expected_size"]
                and saved_meta.get("expected_sha256") == expected_meta["expected_sha256"]
            )
        elif norm_sha:
            # Direct callers with an explicit expected SHA-256 may resume a .part
            # prefix safely because the final hash check validates all bytes.
            can_resume = True

        if can_resume and part_size > 0 and (expected_size <= 0 or part_size < expected_size):
            existing = part_size
        else:
            _cleanup_part_files(part_path, part_meta_path)
            existing = 0
    elif os.path.lexists(str(part_meta_path)):
        _cleanup_part_files(part_path, part_meta_path)

    atomic_write_json(part_meta_path, expected_meta, trusted_root=trusted_root)

    headers = {"User-Agent": "linger-localmodels-multimodal/0.1"}
    if existing > 0:
        headers["Range"] = f"bytes={existing}-"

    allow_loopback, pinned_origin = _pinned_origin_for_endpoint(endpoint)
    try:
        with _safe_urlopen(
            url,
            headers,
            allow_loopback=allow_loopback,
            pinned_loopback_origin=pinned_origin,
            timeout=HTTP_TIMEOUT_SECONDS,
        ) as resp:
            actual_host = (urllib.parse.urlparse(resp.geturl()).hostname or "").lower()
            if tracker is not None:
                tracker.record(actual_host, 0)
            status = getattr(resp, "status", 200)
            if existing > 0 and status == 206:
                mode = "ab"
                written = existing
                on_bytes(existing)
            else:
                mode = "wb"
                written = 0
                existing = 0

            digest = hashlib.sha256()
            hashed_in_flight = False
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

            read_fn = getattr(resp, "read1", resp.read)
            with open(part_path, mode) as out:
                while True:
                    try:
                        chunk = read_fn(NETWORK_READ_CHUNK_BYTES)
                    except http.client.IncompleteRead as inc_exc:
                        if inc_exc.partial:
                            if tracker is not None:
                                tracker.add_bytes(actual_host, len(inc_exc.partial))
                            out.write(inc_exc.partial)
                            if hashed_in_flight:
                                digest.update(inc_exc.partial)
                            written += len(inc_exc.partial)
                            on_bytes(len(inc_exc.partial))
                        raise MultimodalError(
                            "DOWNLOAD_FAILED",
                            f"Interrupted stream for {rel_path}: received {written} bytes before disconnect.",
                        ) from inc_exc
                    if not chunk:
                        break
                    if tracker is not None:
                        tracker.add_bytes(actual_host, len(chunk))
                    out.write(chunk)
                    out.flush()
                    if hashed_in_flight:
                        digest.update(chunk)
                    written += len(chunk)
                    on_bytes(len(chunk))
    except KeyboardInterrupt:
        _cleanup_part_files(part_path, part_meta_path)
        raise

    if expected_size > 0 and written != expected_size:
        _cleanup_part_files(part_path, part_meta_path)
        raise MultimodalError(
            "DOWNLOAD_FAILED",
            f"Size mismatch for {rel_path}: got {written} bytes, expected {expected_size}.",
        )
    actual_sha256 = digest.hexdigest().lower() if hashed_in_flight else _file_sha256(part_path)
    if norm_sha and actual_sha256 != norm_sha:
        _cleanup_part_files(part_path, part_meta_path)
        raise MultimodalError("CHECKSUM_MISMATCH", f"SHA-256 mismatch for {rel_path}.")

    if trusted_root is not None:
        try:
            assert_no_symlink_in_tree(dest, trusted_root)
        except ValueError as exc:
            _cleanup_part_files(part_path, part_meta_path)
            raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
    replace_path(part_path, dest)
    try:
        part_meta_path.unlink(missing_ok=True)
    except OSError:
        pass
    return written, actual_sha256


def _download_file(
    endpoint: str,
    repo_id: str,
    rel_path: str,
    dest: Path,
    expected_size: int,
    expected_sha256: str,
    on_bytes: Callable[[int], None],
    *,
    source: str = "huggingface",
    revision: str = "main",
) -> int:
    written, _ = _download_file_with_metadata(
        endpoint,
        repo_id,
        rel_path,
        dest,
        expected_size,
        expected_sha256,
        on_bytes,
        source=source,
        revision=revision,
    )
    return written


def _filter_artifact_files(
    artifact: ArtifactSpec,
    files: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    if not artifact.files:
        return files
    wanted = [f.strip() for f in artifact.files if f.strip()]
    by_path = {str(item["path"]): item for item in files}
    selected: List[Dict[str, Any]] = []
    missing: List[str] = []
    for rel in wanted:
        if _safe_rel_path(rel) is None:
            raise MultimodalError("DOWNLOAD_FAILED", f"Unsafe artifact file path: {rel}")
        entry = by_path.get(rel)
        if entry is None:
            missing.append(rel)
        else:
            selected.append(entry)
    if missing:
        raise MultimodalError(
            "DOWNLOAD_FAILED",
            f"Repository {artifact.repo_id} is missing required files: {', '.join(missing)}",
        )
    return selected


def _try_reuse_verified_local_file(
    src: Path,
    dest: Path,
    expected_size: int,
    expected_sha256: str,
    trusted_root: Path,
) -> Optional[Tuple[int, str]]:
    """Stream-copy an already-installed file into staging only when its
    recomputed SHA-256 strictly matches the remote expected checksum."""
    norm_sha = expected_sha256.strip().lower()
    if not _is_sha256_hex(norm_sha):
        return None
    try:
        assert_no_symlink_in_tree(src, trusted_root)
        st = src.lstat()
    except (OSError, ValueError):
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    if expected_size > 0 and st.st_size != expected_size:
        return None
    try:
        assert_no_symlink_in_tree(dest, trusted_root)
        ensure_private_dir(dest.parent, trusted_root=trusted_root)
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

    tmp_dest = dest.with_name(dest.name + ".reuse.tmp")
    try:
        assert_no_symlink_in_tree(tmp_dest, trusted_root)
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

    digest = hashlib.sha256()
    copied = 0
    try:
        with open(src, "rb") as inp, open(tmp_dest, "wb") as out:
            while True:
                buf = inp.read(CHUNK_SIZE_BYTES)
                if not buf:
                    break
                digest.update(buf)
                out.write(buf)
                copied += len(buf)
        if (expected_size > 0 and copied != expected_size) or digest.hexdigest().lower() != norm_sha:
            tmp_dest.unlink(missing_ok=True)
            return None
        assert_no_symlink_in_tree(dest, trusted_root)
        replace_path(tmp_dest, dest)
        return copied, norm_sha
    except OSError:
        try:
            tmp_dest.unlink(missing_ok=True)
        except OSError:
            pass
        return None


def _prior_v2_revisions(
    final_dir: Path,
    paths: RuntimePaths,
    trusted_root: Path,
) -> Dict[Tuple[str, str], str]:
    """Return {(repo_id, subdir): revision} only for valid structured v2 manifests."""
    try:
        final_st = final_dir.lstat()
    except FileNotFoundError:
        return {}
    if stat.S_ISLNK(final_st.st_mode) or not stat.S_ISDIR(final_st.st_mode):
        return {}
    manifest_path = paths.model_manifest(final_dir)
    try:
        manifest = read_json_bounded(
            manifest_path,
            trusted_root=trusted_root,
            raise_on_io_error=True,
        )
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
    if not isinstance(manifest, dict):
        return {}
    raw_artifacts = manifest.get("artifacts")
    if not isinstance(raw_artifacts, list):
        return {}
    out: Dict[Tuple[str, str], str] = {}
    for entry in raw_artifacts:
        if not isinstance(entry, dict):
            continue
        repo = str(entry.get("repo_id") or "").strip()
        subdir = str(entry.get("subdir") or "").strip()
        rev = str(entry.get("revision") or "").strip()
        if repo and rev:
            out[(repo, subdir)] = rev
    return out


def _prior_managed_paths_and_legacy_flag(
    final_dir: Path,
    paths: RuntimePaths,
    trusted_root: Path,
) -> Tuple[set[str], bool]:
    """Return (prior_managed_rel_paths, backup_ambiguous_weights) for an existing
    final_dir. Strictly propagates I/O errors (such as EIO) when reading
    .complete.json instead of misclassifying an unreadable v2 manifest as missing."""
    manifest_path = paths.model_manifest(final_dir)
    try:
        manifest = read_json_bounded(
            manifest_path,
            trusted_root=trusted_root,
            raise_on_io_error=True,
        )
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
    if not isinstance(manifest, dict):
        return set(), True
    raw_artifacts = manifest.get("artifacts")
    if not isinstance(raw_artifacts, list):
        return set(), True
    prior_paths: set[str] = set()
    for entry in raw_artifacts:
        if not isinstance(entry, dict):
            continue
        subdir = str(entry.get("subdir") or "").strip()
        subdir_obj = _safe_rel_path(subdir) if subdir else None
        files = entry.get("files")
        if not isinstance(files, list):
            continue
        for fitem in files:
            if not isinstance(fitem, dict):
                continue
            rel_obj = _safe_rel_path(str(fitem.get("path") or "").strip())
            if rel_obj is None:
                continue
            combined = ((subdir_obj / rel_obj) if subdir_obj is not None else rel_obj).as_posix()
            prior_paths.add(combined)
    if not prior_paths:
        return set(), True
    return prior_paths, False


def _create_exclusive_backup_dir(backup_parent: Path, prefix: str, trusted_root: Path) -> Path:
    """Exclusively allocate a new backup directory with a cryptographic random
    suffix using os.mkdir (exist_ok=False) so no prior run's committed backup
    can ever be reused, overwritten, or deleted."""
    try:
        ensure_private_dir(backup_parent, trusted_root=trusted_root)
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
    for _ in range(16):
        candidate = backup_parent / f"{prefix}-{secrets.token_hex(6)}"
        try:
            assert_no_symlink_in_tree(candidate, trusted_root)
        except ValueError as exc:
            raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
        try:
            os.mkdir(candidate, 0o700)
        except FileExistsError:
            continue
        if os.name != "nt":
            try:
                os.chmod(candidate, 0o700)
            except OSError:
                pass
        return candidate
    raise MultimodalError("DOWNLOAD_FAILED", "Could not allocate exclusive legacy backup directory.")


def _preserve_unmanaged_files(
    final_dir: Path,
    staging_dir: Path,
    managed_rel_paths: set[str],
    trusted_root: Path,
    paths: RuntimePaths,
    *,
    backup_parent: Optional[Path] = None,
    backup_prefix: Optional[str] = None,
    backup_trusted_root: Optional[Path] = None,
    on_backup_created: Optional[Callable[[Path], None]] = None,
) -> Optional[Path]:
    """Copy non-symlink, unmanaged user files (such as keep.txt) from an
    existing final_dir into staging_dir before atomic swap.

    - With a valid v2 manifest: only files explicitly listed in prior manifest
      files[] are retired; all other regular files (including unmanaged .npz/.bin
      user data) stay in staging_dir -> final_dir.
    - With a legacy manifest (no files[]) or no manifest: regular non-weight
      user files stay in staging_dir -> final_dir, while ambiguous weight-suffix
      files not in the new manifest are safely backed up into an exclusively
      created random backup directory outside final_dir.
    - Any symlink traversal or filesystem I/O error (EIO) aborts immediately
      before atomic_swap_directory so final_dir remains untouched."""
    try:
        final_st = final_dir.lstat()
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(final_st.st_mode):
        raise MultimodalError("SYMLINK_FORBIDDEN", f"refusing to traverse symlinked directory: {final_dir}")
    if not stat.S_ISDIR(final_st.st_mode):
        return None
    try:
        assert_no_symlink_in_tree(final_dir, trusted_root)
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

    prior_managed_paths, backup_ambiguous_weights = _prior_managed_paths_and_legacy_flag(
        final_dir,
        paths,
        trusted_root,
    )
    excluded_paths = managed_rel_paths | prior_managed_paths

    resolved_backup_parent = backup_parent or (paths.base_dir / ".preserved-legacy")
    resolved_backup_prefix = backup_prefix or f"{final_dir.name}-backup"
    resolved_backup_root = backup_trusted_root or paths.trusted_root_for(resolved_backup_parent, paths.base_dir)
    created_backup_dir: Optional[Path] = None

    def _raise_walk_error(exc: OSError) -> None:
        raise exc

    for root, dirs, files in os.walk(final_dir, followlinks=False, onerror=_raise_walk_error):
        root_path = Path(root)
        kept_dirs: List[str] = []
        for dname in dirs:
            d_path = root_path / dname
            d_st = d_path.lstat()
            if not stat.S_ISLNK(d_st.st_mode):
                kept_dirs.append(dname)
        dirs[:] = kept_dirs
        for name in files:
            src = root_path / name
            st = src.lstat()
            if not stat.S_ISREG(st.st_mode):
                continue
            rel = src.relative_to(final_dir)
            rel_posix = rel.as_posix()
            lower_name = name.lower()
            if (
                rel_posix == ".complete.json"
                or rel_posix in excluded_paths
                or lower_name.endswith((".part", ".part.meta.json", ".reuse.tmp"))
            ):
                continue
            if backup_ambiguous_weights and lower_name.endswith(WEIGHT_FILE_SUFFIXES):
                if created_backup_dir is None:
                    created_backup_dir = _create_exclusive_backup_dir(
                        resolved_backup_parent,
                        resolved_backup_prefix,
                        resolved_backup_root,
                    )
                    if on_backup_created is not None:
                        on_backup_created(created_backup_dir)
                bdest = created_backup_dir / rel
                try:
                    assert_no_symlink_in_tree(src, trusted_root)
                    assert_no_symlink_in_tree(bdest, resolved_backup_root)
                    ensure_private_dir(bdest.parent, trusted_root=resolved_backup_root)
                except ValueError as exc:
                    raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
                shutil.copy2(src, bdest)
                continue
            dest = staging_dir / rel
            try:
                assert_no_symlink_in_tree(src, trusted_root)
                assert_no_symlink_in_tree(dest, trusted_root)
            except ValueError as exc:
                raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
            if os.path.lexists(str(dest)):
                continue
            try:
                ensure_private_dir(dest.parent, trusted_root=trusted_root)
            except ValueError as exc:
                raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
            shutil.copy2(src, dest)
    return created_backup_dir


def download_model(
    model_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
    emit: EmitFn,
    *,
    region: Optional[str] = None,
    hf_endpoint: Optional[str] = None,
    spec_override: Optional[ModelSpec] = None,
    source_override: Optional[str] = None,
    job_id: Optional[str] = None,
    model_lock_held: bool = False,
    before_swap: Optional[Callable[[], None]] = None,
) -> Dict[str, Any]:
    spec = spec_override if spec_override is not None else MODELS_BY_ID.get(model_id)
    if spec is None:
        raise MultimodalError("MODEL_UNKNOWN", f"Unknown model: {model_id}")
    supported, unsupported_reason = is_platform_supported(spec.supported_platforms, platform_info)
    if not supported:
        raise MultimodalError(
            "PLATFORM_UNSUPPORTED",
            f"Model {spec.name} is not supported on this computer: {unsupported_reason}",
        )

    try:
        resolved_job_id = normalize_job_id(job_id, "mdl")
    except ValueError as exc:
        raise MultimodalError("INVALID_JOB_ID", str(exc)) from exc

    lock: Optional[TargetLock] = None
    if not model_lock_held:
        lock = TargetLock(paths, "model", spec.id)
        try:
            acquired = lock.acquire()
        except ValueError as exc:
            raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
        if not acquired:
            raise MultimodalError("JOB_RUNNING", f"Model {spec.name} already has an active operation.")

    job_id = resolved_job_id
    started_at = utc_now_iso()
    final_dir = paths.model_dir(spec.engine, spec.dir_name)
    managed_root = final_dir.parent
    trusted_root = _trusted_model_root(spec, paths)
    staging_dir = managed_root / f".{spec.dir_name}.tmp-{job_id}"
    try:
        assert_no_symlink_in_tree(final_dir, trusted_root)
        ensure_private_dir(managed_root, trusted_root=trusted_root)
        assert_no_symlink_in_tree(staging_dir, trusted_root)
        recover_interrupted_swap(final_dir, trusted_root, spec.dir_name)
    except ValueError as exc:
        if lock is not None:
            lock.release()
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc

    artifacts = spec.effective_artifacts()
    has_modelscope = any(bool(a.modelscope_repo_id) for a in artifacts)
    resolved_region = resolve_region(region)
    endpoints = ordered_endpoints(
        resolved_region,
        explicit_endpoint=hf_endpoint,
        include_modelscope=has_modelscope,
        source_override=source_override,
    )

    tracker = _TransferTracker()
    last_disk_emit = 0.0
    last_stdout_emit = 0.0
    last_stdout_bytes = 0
    started_mono = time.monotonic()

    def _emit_terminal_transfers(status: str) -> List[Dict[str, Any]]:
        transfers = tracker.snapshot(status, estimated=False)
        if transfers:
            emit(
                {
                    "schema": SCHEMA_EVENT,
                    "event": "transfer_summary",
                    "target_type": "model",
                    "target_id": spec.id,
                    "job_id": job_id,
                    "transfers": transfers,
                }
            )
        return transfers

    def record_progress(phase: str, done: int, total: int, source: str, force: bool = False) -> None:
        nonlocal last_disk_emit, last_stdout_emit, last_stdout_bytes
        now = time.monotonic()
        disk_due = force or (now - last_disk_emit) >= PROGRESS_EMIT_INTERVAL_SECONDS
        crossed_chunk = (done // CHUNK_SIZE_BYTES) > (last_stdout_bytes // CHUNK_SIZE_BYTES)
        reached_total = total > 0 and done >= total and done > last_stdout_bytes
        stdout_due = (
            disk_due
            or (now - last_stdout_emit) >= PROGRESS_EMIT_INTERVAL_SECONDS
            or crossed_chunk
            or reached_total
        )
        if not stdout_due:
            return
        elapsed = max(0.001, now - started_mono)
        bps = int(done / elapsed) if done > 0 else 0
        if disk_due:
            last_disk_emit = now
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
        last_stdout_emit = now
        if done > last_stdout_bytes:
            last_stdout_bytes = done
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
    legacy_backup_parent = paths.base_dir / ".preserved-legacy"
    legacy_backup_prefix = f"{spec.engine}-{spec.dir_name}-{job_id}"
    legacy_backup_trusted_root = paths.trusted_root_for(legacy_backup_parent, paths.base_dir)
    created_backup_dir: Optional[Path] = None
    entered_swap = False
    swap_committed = False

    def _record_created_backup(path: Path) -> None:
        nonlocal created_backup_dir
        created_backup_dir = path

    def _mark_swap_committed() -> None:
        nonlocal swap_committed
        swap_committed = True

    def _cleanup_unactivated_legacy_backup() -> None:
        if created_backup_dir is None or entered_swap or swap_committed:
            return
        try:
            safe_rmtree(created_backup_dir, legacy_backup_trusted_root)
        except (OSError, ValueError):
            pass

    def handle_term(_signum: int, _frame: Any) -> None:
        nonlocal cancelled
        cancelled = True
        raise KeyboardInterrupt("cancelled")

    prev_term: Any = None
    on_main_thread = threading.current_thread() is threading.main_thread()
    if on_main_thread:
        prev_term = signal.signal(signal.SIGTERM, handle_term)
    try:
        record_progress("resolve", 0, spec.estimated_disk_bytes, endpoints[0][1], force=True)

        resolved_plan: List[Tuple[ArtifactSpec, str, str, str, List[Dict[str, Any]]]] = []
        source_hosts: List[str] = []
        for artifact in artifacts:
            if artifact.subdir and _safe_rel_path(artifact.subdir) is None:
                raise MultimodalError("DOWNLOAD_FAILED", f"Unsafe artifact subdir: {artifact.subdir}")
            chosen_endpoint = ""
            chosen_source = ""
            chosen_repo_id = artifact.repo_id
            files: List[Dict[str, Any]] = []
            fetch_errors: List[str] = []
            for endpoint, source in endpoints:
                repo_for_endpoint = (
                    artifact.modelscope_repo_id
                    if source == "modelscope" and artifact.modelscope_repo_id
                    else artifact.repo_id
                )
                try:
                    raw_files = _fetch_repo_tree(
                        endpoint,
                        repo_for_endpoint,
                        source=source,
                        revision=artifact.revision,
                        tracker=tracker,
                    )
                    files = _filter_artifact_files(artifact, raw_files)
                    chosen_endpoint = endpoint
                    chosen_source = source
                    chosen_repo_id = repo_for_endpoint
                    break
                except MultimodalError as exc:
                    if exc.code in ("REDIRECT_BLOCKED", "INVALID_ENDPOINT", "SYMLINK_FORBIDDEN", "ARTIFACT_COLLISION"):
                        raise
                    fetch_errors.append(f"{source}: {exc}")
                except (urllib.error.URLError, OSError) as exc:
                    fetch_errors.append(f"{source}: {exc}")

            if not files or not chosen_endpoint:
                raise MultimodalError(
                    "NETWORK_UNAVAILABLE",
                    f"Could not fetch file list for {artifact.repo_id} ({'; '.join(fetch_errors)})",
                )
            host = (urllib.parse.urlparse(chosen_endpoint).hostname or "").lower()
            if host and host not in source_hosts:
                source_hosts.append(host)
            resolved_plan.append((artifact, chosen_endpoint, chosen_source, chosen_repo_id, files))

        # Verify no cross-artifact (or duplicate) target path collisions before downloading.
        seen_targets: Dict[str, str] = {}
        for artifact, _, _, _, flist in resolved_plan:
            subdir_obj = _safe_rel_path(artifact.subdir) if artifact.subdir else None
            for fitem in flist:
                rel_obj = _safe_rel_path(str(fitem["path"]))
                if rel_obj is None:
                    raise MultimodalError("DOWNLOAD_FAILED", f"Unsafe path in repo: {fitem['path']}")
                combined = ((subdir_obj / rel_obj) if subdir_obj is not None else rel_obj).as_posix()
                prev_repo = seen_targets.get(combined)
                if prev_repo is not None:
                    raise MultimodalError(
                        "ARTIFACT_COLLISION",
                        f"Composite model artifact {artifact.repo_id} collides on path {combined!r} with {prev_repo}.",
                    )
                seen_targets[combined] = artifact.repo_id

        total_bytes = sum(int(f["size"]) for _, _, _, _, flist in resolved_plan for f in flist)
        total_files = sum(len(flist) for _, _, _, _, flist in resolved_plan)
        primary_source = resolved_plan[0][2]
        if total_bytes <= 0:
            total_bytes = spec.estimated_disk_bytes
        _check_disk_space(managed_root, total_bytes, trusted_root=trusted_root)

        ensure_private_dir(staging_dir, trusted_root=trusted_root)
        done_bytes = 0
        downloaded_weight_bytes = 0
        emitted_first_chunk = False
        record_progress("download", 0, total_bytes, primary_source, force=True)

        prior_revisions = _prior_v2_revisions(final_dir, paths, trusted_root)
        manifest_artifacts: List[Dict[str, Any]] = []
        for artifact, chosen_endpoint, chosen_source, chosen_repo_id, files in resolved_plan:
            subdir_path = _safe_rel_path(artifact.subdir) if artifact.subdir else None
            artifact_root = (staging_dir / subdir_path) if subdir_path is not None else staging_dir
            existing_artifact_root = (final_dir / subdir_path) if subdir_path is not None else final_dir
            expected_rev = (artifact.revision or "main").strip()
            prior_rev = prior_revisions.get((artifact.repo_id, artifact.subdir))
            artifact_files_manifest: List[Dict[str, Any]] = []
            for file_entry in files:
                rel_str = str(file_entry["path"])
                rel_obj = _safe_rel_path(rel_str)
                if rel_obj is None or rel_str.lower().endswith((".part", ".part.meta.json")):
                    raise MultimodalError("DOWNLOAD_FAILED", f"Unsafe path in repo: {rel_str}")
                dest = artifact_root / rel_obj
                expected_size = int(file_entry["size"])
                expected_sha = str(file_entry["sha256"])

                def on_chunk(delta: int, src: str = chosen_source) -> None:
                    nonlocal done_bytes, emitted_first_chunk
                    done_bytes += delta
                    force_emit = not emitted_first_chunk and delta > 0
                    if force_emit:
                        emitted_first_chunk = True
                    record_progress("download", min(done_bytes, total_bytes), total_bytes, src, force=force_emit)

                reused: Optional[Tuple[int, str]] = None
                if prior_rev == expected_rev and expected_sha:
                    reused = _try_reuse_verified_local_file(
                        existing_artifact_root / rel_obj,
                        dest,
                        expected_size,
                        expected_sha,
                        trusted_root,
                    )

                if reused is not None:
                    written, actual_sha256 = reused
                    on_chunk(written)
                else:
                    written, actual_sha256 = _download_file_with_metadata(
                        chosen_endpoint,
                        chosen_repo_id,
                        rel_str,
                        dest,
                        expected_size,
                        expected_sha,
                        on_chunk,
                        source=chosen_source,
                        revision=artifact.revision,
                        prior_revision=prior_rev,
                        trusted_root=trusted_root,
                        tracker=tracker,
                    )
                    downloaded_weight_bytes += written
                dest_stat = dest.lstat()
                artifact_files_manifest.append(
                    {
                        "path": rel_str,
                        "size": written,
                        "sha256": actual_sha256,
                        "mtime_ns": dest_stat.st_mtime_ns,
                    }
                )
            manifest_artifacts.append(
                {
                    "repo_id": artifact.repo_id,
                    "resolved_repo_id": chosen_repo_id,
                    "subdir": artifact.subdir,
                    "revision": expected_rev,
                    "file_count": len(artifact_files_manifest),
                    "bytes_total": sum(int(f["size"]) for f in artifact_files_manifest),
                    "files": artifact_files_manifest,
                }
            )

        record_progress("verify", total_bytes, total_bytes, primary_source, force=True)
        if _dir_has_part_or_symlink(staging_dir):
            raise MultimodalError(
                "DOWNLOAD_FAILED",
                "Refusing to activate staging directory with leftover .part files or symlinks.",
            )
        managed_bytes = sum(int(f["size"]) for art in manifest_artifacts for f in art["files"])
        preserved_legacy_backup_dir = _preserve_unmanaged_files(
            final_dir,
            staging_dir,
            set(seen_targets.keys()),
            trusted_root,
            paths,
            backup_parent=legacy_backup_parent,
            backup_prefix=legacy_backup_prefix,
            backup_trusted_root=legacy_backup_trusted_root,
            on_backup_created=_record_created_backup,
        )
        real_hosts = tracker.hosts() or source_hosts
        primary_host = real_hosts[0] if real_hosts else ""
        manifest_payload: Dict[str, Any] = {
            "schema_version": 2,
            "model_id": spec.id,
            "repo_id": spec.repo_id,
            "upstream_repo_id": spec.effective_upstream_repo_id(),
            "artifact_repo_id": spec.effective_artifact_repo_id(),
            "artifacts_count": len(artifacts),
            "artifacts": manifest_artifacts,
            "engine": spec.engine,
            "source": primary_source,
            "source_host": primary_host,
            "source_hosts": real_hosts,
            "file_count": total_files,
            "bytes_total": managed_bytes,
            "total_bytes": managed_bytes,
            "downloaded_at": utc_now_iso(),
        }
        if preserved_legacy_backup_dir is not None:
            manifest_payload["preserved_legacy_backup_dir"] = str(preserved_legacy_backup_dir)
        atomic_write_json(
            paths.model_manifest(staging_dir),
            manifest_payload,
            trusted_root=trusted_root,
        )
        if not _manifest_covers_artifacts(staging_dir, spec, manifest_payload, trusted_root, verify_hashes=True):
            raise MultimodalError("DOWNLOAD_FAILED", "Staged model manifest failed completeness verification.")

        if before_swap is not None:
            before_swap()

        entered_swap = True
        atomic_swap_directory(
            staging_dir,
            final_dir,
            trusted_root,
            f".{spec.dir_name}.bak-{job_id}",
            on_committed=_mark_swap_committed,
        )
        clear_job_record(paths, "model", spec.id)

        transfers = tracker.snapshot("complete", estimated=False)
        status = probe_model(spec, paths, platform_info)
        emit(
            {
                "schema": SCHEMA_EVENT,
                "event": "result",
                "target_type": "model",
                "target_id": spec.id,
                "job_id": job_id,
                "source_host": primary_host,
                "source_hosts": real_hosts,
                "transferred_bytes": downloaded_weight_bytes,
                "estimated": False,
                "transfers": transfers,
                "model": status,
            }
        )
        return status
    except KeyboardInterrupt:
        transfers = _emit_terminal_transfers("cancelled")
        _cleanup_unactivated_legacy_backup()
        try:
            safe_rmtree(staging_dir, trusted_root)
        except (OSError, ValueError):
            pass
        clear_job_record(paths, "model", spec.id)
        code = "CANCELLED" if cancelled else "INTERRUPTED"
        raise MultimodalError(code, f"Download for {spec.name} cancelled.", transfers=transfers)
    except MultimodalError as exc:
        transfers = exc.transfers or _emit_terminal_transfers("failed")
        _cleanup_unactivated_legacy_backup()
        try:
            safe_rmtree(staging_dir, trusted_root)
        except (OSError, ValueError):
            pass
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
        exc.transfers = transfers
        raise
    except Exception as exc:
        transfers = _emit_terminal_transfers("failed")
        _cleanup_unactivated_legacy_backup()
        try:
            safe_rmtree(staging_dir, trusted_root)
        except (OSError, ValueError):
            pass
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
        raise MultimodalError("DOWNLOAD_FAILED", str(exc), transfers=transfers) from exc
    finally:
        if on_main_thread and prev_term is not None:
            signal.signal(signal.SIGTERM, prev_term)
        if lock is not None:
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
    try:
        acquired = lock.acquire()
    except ValueError as exc:
        raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
    if not acquired:
        raise MultimodalError("JOB_RUNNING", f"Model {spec.name} already has an active operation.")

    try:
        final_dir = paths.model_dir(spec.engine, spec.dir_name)
        trusted_root = _trusted_model_root(spec, paths)
        recover_interrupted_swap(final_dir, trusted_root, spec.dir_name)
        if not final_dir.exists() and not final_dir.is_symlink():
            status = probe_model(spec, paths, platform_info)
            if status["origin"] == "external":
                raise MultimodalError(
                    "EXTERNAL_MODEL_UNMANAGED",
                    f"{spec.name} is stored externally ({status['local_path']}) and is not managed by LingerX.",
                )
            clear_job_record(paths, "model", spec.id)
            return probe_model(spec, paths, platform_info)

        try:
            safe_rmtree(final_dir, trusted_root)
        except ValueError as exc:
            raise MultimodalError("SYMLINK_FORBIDDEN", str(exc)) from exc
        clear_job_record(paths, "model", spec.id)
        return probe_model(spec, paths, platform_info)
    finally:
        lock.release()


def cancel_model(
    model_id: str,
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
    *,
    spec_override: Optional[ModelSpec] = None,
) -> Dict[str, Any]:
    spec = spec_override if spec_override is not None else MODELS_BY_ID.get(model_id)
    if spec is None:
        raise MultimodalError("MODEL_UNKNOWN", f"Unknown model: {model_id}")

    job = read_active_job(paths, "model", spec.id)
    if isinstance(job, dict) and job.get("status") == "running":
        pid = job.get("pid")
        if isinstance(pid, int) and pid > 0 and pid != os.getpid():
            terminate_process_group(pid)

    final_dir = paths.model_dir(spec.engine, spec.dir_name)
    managed_root = final_dir.parent
    trusted_root = _trusted_model_root(spec, paths)
    if managed_root.is_dir():
        prefix = f".{spec.dir_name}.tmp-"
        for entry in managed_root.iterdir():
            if entry.name.startswith(prefix):
                try:
                    safe_rmtree(entry, trusted_root)
                except (OSError, ValueError):
                    pass
    clear_job_record(paths, "model", spec.id)
    return probe_model(spec, paths, platform_info)
