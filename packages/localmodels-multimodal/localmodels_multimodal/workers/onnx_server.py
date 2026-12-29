"""Loopback-only ONNX Runtime inference server for embeddings, reranking, and PP-OCRv6 OCR.

Security invariants:
- Binds strictly to 127.0.0.1 (or ::1 when explicitly configured as loopback).
- Requires per-process Bearer token read from LINGER_ONNX_AUTH_TOKEN or --auth-token-file.
- Rejects non-loopback Host headers and any Origin header (blocks CSRF / DNS rebinding).
- Enforces offline execution (HF_HUB_OFFLINE=1, TRANSFORMERS_OFFLINE=1) with zero network fetches.
- Validates model directories against symlink escapes via assert_no_symlink_in_tree.
- Bounds request bodies, image bytes, and decoded image dimensions (decompression bomb defense).
"""

from __future__ import annotations

import argparse
import base64
import binascii
import errno
import hmac
import io
import ipaddress
import json
import math
import os
import platform
import select
import signal
import socket
import sys
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from ..catalog_onnx import (
    ONNX_MODEL_EMBEDDING_ID,
    ONNX_MODEL_OCR_ID,
    ONNX_MODEL_RERANKER_ID,
)
from ..state import (
    RuntimePaths,
    assert_no_symlink_in_tree,
    detect_platform,
    read_hardware_accel_pref,
)

# Force offline inference environment before importing ML / tokenizer packages.
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["DIFFUSERS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

MAX_JSON_BODY_BYTES = 18 * 1024 * 1024  # Covers 12 MiB image as base64 (~16 MiB) + JSON envelope
MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_IMAGE_PIXELS = 40_000_000  # 40 megapixels hard cap (decompression bomb guard)
MAX_IMAGE_EDGE = 10_000
MAX_EMBED_BATCH = 64
MAX_EMBED_TEXT_CHARS = 16_384
MAX_RERANK_DOCS = 64
MAX_RERANK_TEXT_CHARS = 8_192
MAX_EMBED_SEQ_TOKENS = 2_048
MAX_RERANK_SEQ_TOKENS = 2_048
DEFAULT_EMBED_MICRO_BATCH_SIZE = 4
MIN_EMBED_MICRO_BATCH_SIZE = 1
MAX_EMBED_MICRO_BATCH_SIZE = 32


def _resolve_embed_micro_batch_size(override: Any = None) -> int:
    """Resolve micro-batch size for ONNX embeddings, clamped to [1, 32] (default 4)."""
    raw_val = override
    if raw_val is None:
        raw_val = os.environ.get("LINGER_ONNX_EMBED_MICRO_BATCH_SIZE", "")
        if not str(raw_val).strip():
            return DEFAULT_EMBED_MICRO_BATCH_SIZE
    try:
        parsed = int(str(raw_val).strip())
    except (TypeError, ValueError):
        return DEFAULT_EMBED_MICRO_BATCH_SIZE
    return max(MIN_EMBED_MICRO_BATCH_SIZE, min(MAX_EMBED_MICRO_BATCH_SIZE, parsed))


EMBED_MICRO_BATCH_SIZE = _resolve_embed_micro_batch_size()

DEFAULT_RERANK_INSTRUCTION = (
    "Given a web search query, retrieve relevant passages that answer the query"
)
QWEN3_RERANKER_SYSTEM_PROMPT = (
    "Judge whether the Document meets the requirements based on the Query and the Instruct provided. "
    'Note that the answer can only be "yes" or "no".'
)

ALLOWED_IMAGE_CONTENT_TYPES = frozenset(
    {
        "image/png",
        "image/jpeg",
        "image/jpg",
        "image/webp",
        "image/bmp",
        "image/tiff",
    }
)


class RequestValidationError(ValueError):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class ClientDisconnectedError(Exception):
    """Raised when the HTTP peer closes the connection mid-inference."""


def _should_abort_on_eof(headers: Any, request_version: str) -> bool:
    """Return True only when the client participates in the full-duplex EOF-cancel contract.

    Standard HTTP/1.1 clients may half-close their write side (SHUT_WR) after
    sending a request while still waiting for the response; treating a plain
    FIN/EOF as disconnect would drop their response. EOF-peek cancellation is
    therefore enabled only when:
    - the request explicitly sets ``X-Linger-Cancel-On-Close: 1`` (and disabled
      when set to ``0``), or
    - the caller is Go's standard ``Go-http-client/`` over HTTP/1.1 keep-alive
      (without ``Connection: close``), which never sends SHUT_WR before reading
      the response body.
    """
    opt = (headers.get("X-Linger-Cancel-On-Close") or "").strip().lower()
    if opt in ("1", "true", "yes"):
        return True
    if opt in ("0", "false", "no"):
        return False
    user_agent = (headers.get("User-Agent") or "").strip()
    if not user_agent.startswith("Go-http-client/"):
        return False
    if (request_version or "").upper() != "HTTP/1.1":
        return False
    conn_tokens = {
        tok.strip().lower()
        for tok in (headers.get("Connection") or "").split(",")
        if tok.strip()
    }
    return "close" not in conn_tokens


def _is_client_socket_disconnected(
    sock: Any,
    *,
    allow_eof: bool = True,
    lock: Optional[threading.Lock] = None,
) -> bool:
    """Return True if the HTTP peer closed or reset the TCP socket.

    When ``allow_eof`` is False, a clean FIN/EOF (``recv == b""``) is ignored
    so RFC 9110 half-closed (``SHUT_WR``) clients still receive their response,
    while hard TCP resets still abort immediately. On platforms without
    ``MSG_DONTWAIT`` (Windows), ``lock`` serializes timeout swap/restore across
    threads sharing the socket so ``timeout=0.0`` is never leaked.
    """
    if sock is None:
        return False
    try:
        if hasattr(sock, "fileno") and sock.fileno() < 0:
            return True
    except OSError:
        return True
    if hasattr(socket, "MSG_PEEK") and hasattr(socket, "MSG_DONTWAIT"):
        try:
            data = sock.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
            return bool(allow_eof) if data == b"" else False
        except (BlockingIOError, InterruptedError):
            return False
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            return True
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                return False
            return True

    def _probe_with_timeout_swap() -> bool:
        try:
            rlist, _, xlist = select.select([sock], [], [sock], 0.0)
        except (ValueError, OSError):
            return True
        if not rlist and not xlist:
            return False
        prev_timeout = None
        got_prev = False
        try:
            prev_timeout = sock.gettimeout()
            got_prev = True
            sock.settimeout(0.0)
            data = sock.recv(1, socket.MSG_PEEK)
            return bool(allow_eof) if data == b"" else False
        except (BlockingIOError, TimeoutError, InterruptedError):
            return False
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            return True
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                return False
            return True
        finally:
            if got_prev:
                try:
                    sock.settimeout(prev_timeout)
                except OSError:
                    pass

    if lock is not None:
        with lock:
            return _probe_with_timeout_swap()
    return _probe_with_timeout_swap()


def _check_cancelled(cancel_check: Optional[Callable[[], bool]]) -> None:
    if cancel_check is not None and cancel_check():
        raise ClientDisconnectedError("client disconnected during ONNX inference")


_IPV6_UNSUPPORTED_ERRNOS = frozenset(
    code
    for name in (
        "EAFNOSUPPORT",
        "EPROTONOSUPPORT",
        "EADDRNOTAVAIL",
        "WSAEAFNOSUPPORT",
        "WSAEPROTONOSUPPORT",
        "WSAEADDRNOTAVAIL",
    )
    if (code := getattr(errno, name, None)) is not None
)


def _is_valid_port(port_text: str) -> bool:
    if not port_text or len(port_text) > 5 or not port_text.isascii() or not port_text.isdigit():
        return False
    port = int(port_text)
    return 1 <= port <= 65535


def _is_loopback_host(host: str) -> bool:
    """Validate an RFC 3986 HTTP Host header value targeting loopback only."""
    if not isinstance(host, str):
        return False
    cleaned = host.strip(" \t")
    if not cleaned:
        return False
    for ch in cleaned:
        if ord(ch) <= 0x20 or ord(ch) == 0x7F or ch.isspace() or ch in "@/\\?#":
            return False

    if cleaned.startswith("["):
        end = cleaned.find("]")
        if end <= 1:
            return False
        rest = cleaned[end + 1 :]
        if rest:
            if not rest.startswith(":") or not _is_valid_port(rest[1:]):
                return False
        inner = cleaned[1:end]
        if "[" in inner or "]" in inner or "%" in inner:
            return False
        try:
            ip = ipaddress.ip_address(inner)
        except ValueError:
            return False
        return isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is None and ip.is_loopback

    if "[" in cleaned or "]" in cleaned:
        return False

    if ":" in cleaned:
        hostname, port_text = cleaned.split(":", 1)
        if ":" in port_text or not _is_valid_port(port_text):
            return False
    else:
        hostname = cleaned

    if not hostname:
        return False
    if hostname.lower() == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(hostname)
    except ValueError:
        return False
    return isinstance(ip, ipaddress.IPv4Address) and ip.is_loopback


def _normalize_loopback_bind_host(host: str) -> Tuple[str, int]:
    """Validate and normalize a server bind host, returning (host, address_family)."""
    if not isinstance(host, str):
        raise ValueError("Bind host must be a non-empty loopback address.")
    cleaned = host.strip(" \t")
    if not cleaned:
        raise ValueError("Bind host must be a non-empty loopback address.")
    for ch in cleaned:
        if ord(ch) <= 0x20 or ord(ch) == 0x7F or ch.isspace() or ch in "@/\\?#[]%":
            raise ValueError(f"Invalid loopback bind host: {host!r}")
    if cleaned.lower() == "localhost":
        return "localhost", socket.AF_INET
    try:
        ip = ipaddress.ip_address(cleaned)
    except ValueError as exc:
        raise ValueError(f"Invalid loopback bind host: {host!r}") from exc
    if isinstance(ip, ipaddress.IPv4Address):
        if not ip.is_loopback:
            raise ValueError(f"Refusing to bind to non-loopback IPv4 address: {host!r}")
        return str(ip), socket.AF_INET
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None or not ip.is_loopback:
            raise ValueError(f"Refusing to bind to non-loopback IPv6 address: {host!r}")
        if not socket.has_ipv6:
            raise ValueError(
                f"Cannot bind to IPv6 loopback host {str(ip)!r}: IPv6 is not supported on this host."
            )
        return str(ip), socket.AF_INET6
    raise ValueError(f"Refusing to bind to non-loopback host: {host!r}")


def _detect_image_mime(raw: bytes) -> Optional[str]:
    if len(raw) < 4:
        return None
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    if raw.startswith(b"BM"):
        return "image/bmp"
    if raw.startswith((b"II*\x00", b"MM\x00*")):
        return "image/tiff"
    return None


def _load_auth_token(token_file: str) -> str:
    env_token = os.environ.get("LINGER_ONNX_AUTH_TOKEN", "").strip()
    if env_token:
        return env_token
    if token_file.strip():
        path = Path(token_file.strip())
        if path.is_symlink() or not path.is_file():
            raise RuntimeError("auth token file must be a regular non-symlink file")
        data = path.read_text(encoding="utf-8").strip()
        if data:
            return data
    raise RuntimeError(
        "ONNX server requires a non-empty auth token via LINGER_ONNX_AUTH_TOKEN or --auth-token-file"
    )


def select_execution_providers(
    hardware_accel_enabled: bool,
    available_providers: Sequence[str],
    os_name: Optional[str] = None,
) -> List[str]:
    """Return ordered ONNX Runtime Execution Providers respecting hardware_accel."""
    avail = [str(p) for p in available_providers if str(p)]
    if not hardware_accel_enabled:
        return ["CPUExecutionProvider"]

    norm_os = (os_name or sys.platform).strip().lower()
    if norm_os.startswith("darwin"):
        preferred = ["CoreMLExecutionProvider", "CPUExecutionProvider"]
    elif norm_os.startswith("win"):
        preferred = ["CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider"]
    elif norm_os.startswith("linux"):
        preferred = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    else:
        preferred = ["CPUExecutionProvider"]

    selected: List[str] = []
    for provider in preferred:
        if provider in avail and provider not in selected:
            selected.append(provider)
    if "CPUExecutionProvider" not in selected:
        selected.append("CPUExecutionProvider")
    return selected


def parse_paddle_character_dict(yml_path: Path) -> List[str]:
    """Parse PostProcess.character_dict from PaddleOCR inference.yml without PyYAML.

    Uses ASCII space indentation checks instead of str.strip() so Unicode
    whitespace characters in the vocabulary (such as ideographic space U+3000)
    are preserved intact.
    """
    raw_lines = yml_path.read_text(encoding="utf-8").splitlines()
    chars: List[str] = []
    in_dict = False
    dict_indent = -1
    for line in raw_lines:
        trimmed_ascii = line.strip(" \t\r\n")
        if not in_dict:
            if trimmed_ascii == "character_dict:":
                in_dict = True
                dict_indent = len(line) - len(line.lstrip(" "))
            continue
        if not trimmed_ascii or trimmed_ascii.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        after_indent = line[indent:]
        if indent < dict_indent or (indent == dict_indent and not after_indent.startswith("-")):
            break
        if not after_indent.startswith("-"):
            break
        # Strip the leading "- " marker (preserving Unicode whitespace values like U+3000).
        val = after_indent[2:] if after_indent.startswith("- ") else after_indent[1:]
        if not val:
            chars.append(" ")
            continue
        if len(val) >= 2 and val[0] == "'" and val[-1] == "'":
            chars.append(val[1:-1].replace("''", "'"))
        elif len(val) >= 2 and val[0] == '"' and val[-1] == '"':
            try:
                chars.append(str(json.loads(val)))
            except json.JSONDecodeError:
                chars.append(val[1:-1])
        else:
            chars.append(val)
    if not chars:
        raise ValueError(f"No character_dict entries found in {yml_path}")
    return chars


def parse_paddle_det_config(yml_path: Path) -> Dict[str, float]:
    """Extract DBPostProcess thresholds from PaddleOCR det inference.yml."""
    cfg = {"thresh": 0.2, "box_thresh": 0.45, "unclip_ratio": 1.4}
    if not yml_path.is_file() or yml_path.is_symlink():
        return cfg
    try:
        for line in yml_path.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            for key in ("thresh", "box_thresh", "unclip_ratio"):
                prefix = f"{key}:"
                if stripped.startswith(prefix):
                    raw_val = stripped[len(prefix) :].strip()
                    try:
                        val = float(raw_val)
                        if math.isfinite(val) and val > 0:
                            cfg[key] = val
                    except ValueError:
                        pass
    except OSError:
        pass
    return cfg


def _extract_connected_boxes(
    prob_map: Any,
    thresh: float,
    box_thresh: float,
    unclip_ratio: float,
    orig_w: int,
    orig_h: int,
) -> List[Tuple[List[List[int]], float]]:
    """Pure-NumPy DBNet post-processing using run-length union-find connected components.

    Avoids OpenCV/shapely/pyclipper native build dependencies while accurately
    extracting and unclipping horizontal/multi-line text boxes.
    """
    import numpy as np

    h, w = prob_map.shape
    mask = prob_map > thresh
    if not np.any(mask):
        return []

    # Build horizontal runs per row using vectorized diff.
    padded = np.zeros((h, w + 2), dtype=np.int8)
    padded[:, 1 : w + 1] = mask.astype(np.int8)
    diffs = np.diff(padded, axis=1)
    starts_y, starts_x = np.where(diffs == 1)
    _, ends_x = np.where(diffs == -1)

    num_runs = len(starts_x)
    if num_runs == 0:
        return []

    parent = list(range(num_runs))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            if ra < rb:
                parent[rb] = ra
            else:
                parent[ra] = rb

    # Group runs by row for O(runs) 8-connected merging with adjacent row.
    row_runs: Dict[int, List[Tuple[int, int, int]]] = {}
    for idx in range(num_runs):
        y = int(starts_y[idx])
        row_runs.setdefault(y, []).append((int(starts_x[idx]), int(ends_x[idx]), idx))

    for y, cur_runs in row_runs.items():
        prev_runs = row_runs.get(y - 1)
        if not prev_runs:
            continue
        p_idx = 0
        p_len = len(prev_runs)
        for sx, ex, r_id in cur_runs:
            while p_idx < p_len and prev_runs[p_idx][1] < sx:
                p_idx += 1
            j = p_idx
            while j < p_len and prev_runs[j][0] <= ex:
                # 8-connected overlap check: [psx, pex) touches [sx, ex) if psx <= ex and pex >= sx.
                union(r_id, prev_runs[j][2])
                j += 1

    # Aggregate component bounding boxes, pixel counts, and mean probability scores.
    # stats[root] = [min_x, min_y, max_x, max_y, area, score_sum]
    stats: Dict[int, List[float]] = {}
    for idx in range(num_runs):
        root = find(idx)
        y = int(starts_y[idx])
        sx = int(starts_x[idx])
        ex = int(ends_x[idx])
        run_len = ex - sx
        run_sum = float(prob_map[y, sx:ex].sum())
        st = stats.get(root)
        if st is None:
            stats[root] = [float(sx), float(y), float(ex), float(y + 1), float(run_len), run_sum]
        else:
            if sx < st[0]:
                st[0] = float(sx)
            if y < st[1]:
                st[1] = float(y)
            if ex > st[2]:
                st[2] = float(ex)
            if (y + 1) > st[3]:
                st[3] = float(y + 1)
            st[4] += float(run_len)
            st[5] += run_sum

    scale_x = orig_w / float(w)
    scale_y = orig_h / float(h)
    boxes: List[Tuple[List[List[int]], float]] = []
    for st in stats.values():
        x0, y0, x1, y1, area, score_sum = st
        bw = x1 - x0
        bh = y1 - y0
        if area < 6 or bw < 3 or bh < 3:
            continue
        # Check mean score across component pixels (and tight box peak).
        mean_score = score_sum / max(area, 1.0)
        if mean_score < box_thresh:
            continue

        # DBNet polygon unclip expansion approximated on axis-aligned box:
        # distance = (area * unclip_ratio) / perimeter
        box_area = bw * bh
        perimeter = 2.0 * (bw + bh)
        expand = (box_area * unclip_ratio) / max(perimeter, 1.0)
        # Slightly wider horizontal margin prevents clipping first/last glyph strokes.
        exp_x = expand * 1.15
        exp_y = expand * 0.95

        ox0 = max(0, min(orig_w - 1, int(round((x0 - exp_x) * scale_x))))
        oy0 = max(0, min(orig_h - 1, int(round((y0 - exp_y) * scale_y))))
        ox1 = max(ox0 + 1, min(orig_w, int(round((x1 + exp_x) * scale_x))))
        oy1 = max(oy0 + 1, min(orig_h, int(round((y1 + exp_y) * scale_y))))
        if (ox1 - ox0) < 4 or (oy1 - oy0) < 4:
            continue
        quad = [[ox0, oy0], [ox1, oy0], [ox1, oy1], [ox0, oy1]]
        boxes.append((quad, mean_score))

    # Sort in reading order: top-to-bottom rows, left-to-right within overlapping rows.
    boxes.sort(key=lambda item: (item[0][0][1], item[0][0][0]))
    sorted_boxes: List[Tuple[List[List[int]], float]] = []
    i = 0
    while i < len(boxes):
        row = [boxes[i]]
        ref_y0 = boxes[i][0][0][1]
        ref_y1 = boxes[i][0][2][1]
        ref_h = max(1, ref_y1 - ref_y0)
        j = i + 1
        while j < len(boxes):
            cand_y0 = boxes[j][0][0][1]
            cand_y1 = boxes[j][0][2][1]
            cand_mid = 0.5 * (cand_y0 + cand_y1)
            if cand_y0 <= ref_y1 and abs(cand_mid - 0.5 * (ref_y0 + ref_y1)) <= 0.6 * ref_h:
                row.append(boxes[j])
                j += 1
            else:
                break
        row.sort(key=lambda item: item[0][0][0])
        sorted_boxes.extend(row)
        i = j

    return sorted_boxes


def _load_tokenizer(tok_path: Path) -> Any:
    """Load tokenizer.json offline across both tokenizers 0.x and 1.x APIs."""
    from tokenizers import Tokenizer

    tok = Tokenizer.from_file(str(tok_path))
    if hasattr(tok, "compile") and not hasattr(tok, "encode"):
        tok = tok.compile()
    if hasattr(tok, "no_truncation"):
        tok.no_truncation()
    if hasattr(tok, "no_padding"):
        tok.no_padding()
    return tok


def _resolve_embed_max_seq_tokens(
    config: Dict[str, Any],
    *,
    requested_max_length: Any = None,
) -> int:
    """Return effective embedding sequence cap respecting model max_position_embeddings."""
    raw_max_pos = config.get("max_position_embeddings")
    if raw_max_pos is None:
        model_cap = MAX_EMBED_SEQ_TOKENS
    elif (
        isinstance(raw_max_pos, bool)
        or not isinstance(raw_max_pos, int)
        or raw_max_pos <= 0
    ):
        raise RequestValidationError(
            HTTPStatus.BAD_REQUEST,
            "INVALID_MAX_LENGTH",
            f"max_position_embeddings must be a positive integer, got {raw_max_pos!r}",
        )
    else:
        model_cap = min(MAX_EMBED_SEQ_TOKENS, raw_max_pos)

    if requested_max_length is None:
        return model_cap
    if (
        isinstance(requested_max_length, bool)
        or not isinstance(requested_max_length, int)
        or requested_max_length <= 0
    ):
        raise RequestValidationError(
            HTTPStatus.BAD_REQUEST,
            "INVALID_MAX_LENGTH",
            f"max_length must be a positive integer, got {requested_max_length!r}",
        )
    return min(model_cap, requested_max_length)


def _prepare_embedding_token_ids(
    ids: Sequence[int],
    *,
    max_seq_tokens: int,
    eos_id: Optional[int],
    pad_id: int,
    sep_id: Optional[int] = None,
) -> List[int]:
    """Truncate embedding token IDs after reserving trailing special-token slots.

    Guarantees 1 <= len(result) <= max_seq_tokens while preserving any leading
    BOS/CLS token at index 0 and exact trailing EOS/SEP placement at index -1
    for both short and at/over-limit sequences (avoiding 2048 + EOS -> 2049).
    """
    if (
        isinstance(max_seq_tokens, bool)
        or not isinstance(max_seq_tokens, int)
        or max_seq_tokens <= 0
    ):
        raise RequestValidationError(
            HTTPStatus.BAD_REQUEST,
            "INVALID_MAX_LENGTH",
            f"max_seq_tokens must be a positive integer, got {max_seq_tokens!r}",
        )
    max_limit = int(max_seq_tokens)
    if eos_id is not None and not isinstance(eos_id, bool):
        eos_tok = int(eos_id)
        if max_limit == 1:
            return [eos_tok]
        if ids and int(ids[-1]) == eos_tok:
            content = [int(x) for x in ids[:-1]]
        else:
            content = [int(x) for x in ids]
        max_content = max_limit - 1
        if len(content) > max_content:
            content = content[:max_content]
        return content + [eos_tok]

    if sep_id is not None and not isinstance(sep_id, bool) and ids and int(ids[-1]) == int(sep_id):
        sep_tok = int(sep_id)
        if max_limit == 1:
            return [sep_tok]
        content = [int(x) for x in ids[:-1]][: max_limit - 1]
        return content + [sep_tok]

    out = [int(x) for x in ids[:max_limit]]
    return out if out else [int(pad_id)]


def _resolve_live_session_provider(sess: Any, cached_provider: Any = "") -> str:
    """Return the primary active ORT execution provider from a live session when available."""
    if sess is not None:
        get_providers = getattr(sess, "get_providers", None)
        if callable(get_providers):
            try:
                live_providers = get_providers()
            except Exception:
                live_providers = None
            if isinstance(live_providers, (list, tuple)):
                for item in live_providers:
                    if isinstance(item, str) and item.strip():
                        return item.strip()
                return "CPUExecutionProvider"
    if isinstance(cached_provider, str) and cached_provider.strip():
        return cached_provider.strip()
    return ""


def _summarize_ocr_providers(
    bundle: Dict[str, Any],
) -> Tuple[str, Dict[str, str], List[str], bool]:
    """Summarize per-stage and aggregated OCR execution providers from live sub-sessions."""
    stage_providers: Dict[str, str] = {}
    for stage in ("det", "cls", "rec"):
        stage_sess = bundle.get(f"{stage}_sess")
        cached_val = bundle.get(f"{stage}_provider")
        has_cached = isinstance(cached_val, str) and bool(cached_val.strip())
        if stage_sess is None and not has_cached:
            continue
        resolved = (
            _resolve_live_session_provider(stage_sess, cached_val)
            or "CPUExecutionProvider"
        )
        stage_providers[stage] = resolved

    unique_providers: List[str] = []
    for prov in stage_providers.values():
        if prov not in unique_providers:
            unique_providers.append(prov)
    if not unique_providers:
        fallback = str(bundle.get("provider") or "CPUExecutionProvider").strip() or "CPUExecutionProvider"
        unique_providers = [fallback]

    aggregated = "+".join(unique_providers)
    is_mixed = len(unique_providers) > 1
    return aggregated, stage_providers, unique_providers, is_mixed


def _sync_ocr_bundle_providers(
    bundle: Dict[str, Any],
) -> Tuple[str, Dict[str, str], List[str], bool]:
    """Refresh cached OCR bundle provider fields from live sub-sessions under lock."""
    aggregated, stage_providers, unique_providers, is_mixed = _summarize_ocr_providers(
        bundle
    )
    for stage, prov in stage_providers.items():
        bundle[f"{stage}_provider"] = prov
    bundle["provider"] = aggregated
    bundle["providers"] = stage_providers
    bundle["active_providers"] = unique_providers
    bundle["mixed_providers"] = is_mixed
    return aggregated, stage_providers, unique_providers, is_mixed


def _encode_text_ids(
    tokenizer: Any,
    text: str,
    *,
    pair: Optional[str] = None,
    add_special_tokens: bool = True,
) -> List[int]:
    if pair is not None:
        try:
            enc = tokenizer.encode(text, pair, add_special_tokens=add_special_tokens)
        except TypeError:
            enc = tokenizer.encode(text, pair)
    else:
        try:
            enc = tokenizer.encode(text, add_special_tokens=add_special_tokens)
        except TypeError:
            enc = tokenizer.encode(text)
    return [int(x) for x in enc.ids]


def _find_onnx_file(model_dir: Path, preferred: Sequence[str]) -> Optional[Path]:
    for rel in preferred:
        cand = model_dir / rel
        if cand.is_file() and not cand.is_symlink() and cand.stat().st_size > 0:
            return cand
    for root, dirs, files in os.walk(model_dir, followlinks=False):
        dirs[:] = [d for d in dirs if not (Path(root) / d).is_symlink()]
        for name in sorted(files):
            if name.lower().endswith(".onnx"):
                cand = Path(root) / name
                if cand.is_file() and not cand.is_symlink() and cand.stat().st_size > 0:
                    return cand
    return None


def _build_ort_feed(
    sess: Any,
    input_ids: Any,
    attention_mask: Any,
    config: Dict[str, Any],
) -> Dict[str, Any]:
    """Populate all required ONNX transformer inputs (including optional position_ids & empty KV cache)."""
    import numpy as np

    batch_size, seq_len = input_ids.shape
    feed: Dict[str, Any] = {}
    num_kv_heads = int(config.get("num_key_value_heads") or config.get("num_attention_heads") or 8)
    hidden_size = int(config.get("hidden_size") or 1024)
    num_heads = int(config.get("num_attention_heads") or 16)
    head_dim = int(config.get("head_dim") or max(1, hidden_size // max(1, num_heads)))

    for inp in sess.get_inputs():
        name = inp.name
        if name == "input_ids":
            feed[name] = input_ids.astype(np.int64, copy=False)
        elif name == "attention_mask":
            feed[name] = attention_mask.astype(np.int64, copy=False)
        elif name == "position_ids":
            pos = np.cumsum(attention_mask, axis=1) - 1
            pos = np.where(attention_mask > 0, np.maximum(pos, 0), 0).astype(np.int64)
            feed[name] = pos
        elif name == "token_type_ids":
            feed[name] = np.zeros((batch_size, seq_len), dtype=np.int64)
        elif name.startswith("past_key_values."):
            dtype = np.float16 if "float16" in str(inp.type).lower() else np.float32
            feed[name] = np.zeros((batch_size, num_kv_heads, 0, head_dim), dtype=dtype)
    return feed


class ONNXInferenceRuntime:
    """Lazy-loading, thread-safe ONNX Runtime manager for embedding, rerank, and OCR."""

    def __init__(
        self,
        *,
        models_root: Path,
        state_dir: Optional[Path] = None,
        hardware_accel_mode: str = "auto",
        embedding_dir: Optional[Path] = None,
        rerank_dir: Optional[Path] = None,
        ocr_dir: Optional[Path] = None,
    ) -> None:
        self._models_root = Path(os.path.abspath(str(models_root)))
        self._state_dir = Path(os.path.abspath(str(state_dir))) if state_dir else None
        self._hardware_accel_mode = hardware_accel_mode.strip().lower() or "auto"
        self._explicit_embedding_dir = embedding_dir
        self._explicit_rerank_dir = rerank_dir
        self._explicit_ocr_dir = ocr_dir

        self._lock = threading.RLock()
        self._state_lock = threading.Lock()
        self._active_requests_lock = threading.Lock()
        self._active_requests = 0
        self._embed_bundle: Optional[Dict[str, Any]] = None
        self._rerank_bundle: Optional[Dict[str, Any]] = None
        self._ocr_bundle: Optional[Dict[str, Any]] = None
        self._active_provider: str = ""

    def _begin_active_request(self) -> None:
        with self._active_requests_lock:
            self._active_requests += 1

    def _end_active_request(self) -> None:
        with self._active_requests_lock:
            self._active_requests = max(0, self._active_requests - 1)

    def active_requests(self) -> int:
        with self._active_requests_lock:
            return self._active_requests

    def hardware_accel_enabled(self) -> bool:
        if self._hardware_accel_mode == "cpu":
            return False
        if self._hardware_accel_mode == "gpu":
            return True
        if self._state_dir is not None:
            paths = RuntimePaths(
                base_dir=self._models_root,
                state_dir=self._state_dir,
                tools_dir=self._state_dir.parent / "tools",
            )
            return bool(read_hardware_accel_pref(paths).get("enabled", True))
        return True

    def _available_ort_providers(self) -> List[str]:
        try:
            import onnxruntime as ort

            return list(ort.get_available_providers())
        except ImportError:
            return ["CPUExecutionProvider"]

    def desired_providers(self) -> List[str]:
        return select_execution_providers(
            self.hardware_accel_enabled(),
            self._available_ort_providers(),
            detect_platform().get("os"),
        )

    def _resolve_model_dir(self, explicit: Optional[Path], default_names: Sequence[str]) -> Optional[Path]:
        if explicit is not None:
            cand = Path(os.path.abspath(str(explicit)))
            if cand.is_dir() and not cand.is_symlink():
                return cand
            return None
        for name in default_names:
            cand = self._models_root / name
            try:
                assert_no_symlink_in_tree(cand, self._models_root)
            except ValueError:
                continue
            if cand.is_dir() and not cand.is_symlink():
                return cand
        return None

    def _create_session(self, onnx_path: Path, trusted_root: Path) -> Tuple[Any, str]:
        import onnxruntime as ort

        assert_no_symlink_in_tree(onnx_path, trusted_root)
        providers = self.desired_providers()
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        try:
            sess = ort.InferenceSession(str(onnx_path), sess_options=opts, providers=providers)
        except Exception:
            if providers == ["CPUExecutionProvider"]:
                raise
            sess = ort.InferenceSession(
                str(onnx_path),
                sess_options=opts,
                providers=["CPUExecutionProvider"],
            )
        active = sess.get_providers()
        primary = active[0] if active else "CPUExecutionProvider"
        with self._state_lock:
            self._active_provider = primary
        return sess, primary

    def _load_json_safe(self, path: Path, trusted_root: Path) -> Dict[str, Any]:
        if not path.is_file() or path.is_symlink():
            return {}
        assert_no_symlink_in_tree(path, trusted_root)
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
            return parsed if isinstance(parsed, dict) else {}
        except (OSError, json.JSONDecodeError):
            return {}

    def _ensure_embedding(self) -> Dict[str, Any]:
        with self._lock:
            if self._embed_bundle is not None:
                return self._embed_bundle
            model_dir = self._resolve_model_dir(
                self._explicit_embedding_dir,
                ("Qwen3-Embedding-0.6B-ONNX", "qwen3-embedding-0.6b-onnx"),
            )
            if model_dir is None:
                raise RequestValidationError(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    "MODEL_NOT_INSTALLED",
                    "Local ONNX embedding model (Qwen3-Embedding-0.6B-ONNX) is not installed.",
                )
            trusted_root = model_dir if self._explicit_embedding_dir else self._models_root
            assert_no_symlink_in_tree(model_dir, trusted_root)
            onnx_path = _find_onnx_file(
                model_dir,
                (
                    "onnx/model_int8.onnx",
                    "onnx/model_quantized.onnx",
                    "onnx/model_q4f16.onnx",
                    "onnx/model_q4.onnx",
                    "onnx/model_fp16.onnx",
                    "onnx/model.onnx",
                    "model.onnx",
                ),
            )
            tok_path = model_dir / "tokenizer.json"
            if onnx_path is None or not tok_path.is_file() or tok_path.is_symlink():
                raise RequestValidationError(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    "MODEL_FILES_INCOMPLETE",
                    "Local ONNX embedding model files are incomplete.",
                )
            assert_no_symlink_in_tree(tok_path, trusted_root)
            config = self._load_json_safe(model_dir / "config.json", trusted_root)
            _resolve_embed_max_seq_tokens(config)
            tok_cfg = self._load_json_safe(model_dir / "tokenizer_config.json", trusted_root)
            tokenizer = _load_tokenizer(tok_path)
            padding_side = str(tok_cfg.get("padding_side") or "left").lower()
            pad_tok = str(tok_cfg.get("pad_token") or "<|endoftext|>")
            pad_id = tokenizer.token_to_id(pad_tok)
            if pad_id is None:
                pad_id = int(config.get("eos_token_id") or 0)
            eos_id = config.get("eos_token_id")
            if isinstance(eos_id, list) and eos_id:
                eos_id = eos_id[0]
            if isinstance(eos_id, bool) or not isinstance(eos_id, int):
                eos_tok = str(tok_cfg.get("eos_token") or "<|endoftext|>")
                eos_id = tokenizer.token_to_id(eos_tok)
            sep_id = config.get("sep_token_id")
            if isinstance(sep_id, list) and sep_id:
                sep_id = sep_id[0]
            if isinstance(sep_id, bool) or not isinstance(sep_id, int):
                raw_sep_tok = tok_cfg.get("sep_token")
                sep_id = (
                    tokenizer.token_to_id(raw_sep_tok)
                    if isinstance(raw_sep_tok, str) and raw_sep_tok
                    else None
                )
            sess, provider = self._create_session(onnx_path, trusted_root)
            bundle = {
                "sess": sess,
                "onnx_path": onnx_path,
                "trusted_root": trusted_root,
                "provider": provider,
                "tokenizer": tokenizer,
                "config": config,
                "padding_side": padding_side,
                "pad_id": int(pad_id),
                "eos_id": eos_id,
                "sep_id": sep_id,
                "hidden_size": int(config.get("hidden_size") or 1024),
                "model_id": ONNX_MODEL_EMBEDDING_ID,
            }
            with self._state_lock:
                self._embed_bundle = bundle
                self._refresh_active_provider_locked(fallback_provider=provider)
            return bundle

    def _ensure_reranker(self) -> Dict[str, Any]:
        with self._lock:
            if self._rerank_bundle is not None:
                return self._rerank_bundle
            model_dir = self._resolve_model_dir(
                self._explicit_rerank_dir,
                (
                    "Qwen3-Reranker-0.6B-ONNX",
                    "qwen3-reranker-0.6b-onnx",
                    "bge-reranker-v2-m3-ONNX",
                    "bge-reranker-v2-m3-onnx",
                ),
            )
            if model_dir is None:
                raise RequestValidationError(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    "MODEL_NOT_INSTALLED",
                    "Local ONNX reranker model is not installed.",
                )
            trusted_root = model_dir if self._explicit_rerank_dir else self._models_root
            assert_no_symlink_in_tree(model_dir, trusted_root)
            onnx_path = _find_onnx_file(
                model_dir,
                (
                    "onnx/model_q4.onnx",
                    "onnx/model_int8.onnx",
                    "onnx/model_quantized.onnx",
                    "onnx/model_q4f16.onnx",
                    "onnx/model.onnx",
                    "model.onnx",
                ),
            )
            tok_path = model_dir / "tokenizer.json"
            if onnx_path is None or not tok_path.is_file() or tok_path.is_symlink():
                raise RequestValidationError(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    "MODEL_FILES_INCOMPLETE",
                    "Local ONNX reranker model files are incomplete.",
                )
            assert_no_symlink_in_tree(tok_path, trusted_root)
            config = self._load_json_safe(model_dir / "config.json", trusted_root)
            _resolve_embed_max_seq_tokens(config)
            tok_cfg = self._load_json_safe(model_dir / "tokenizer_config.json", trusted_root)
            tokenizer = _load_tokenizer(tok_path)
            sess, provider = self._create_session(onnx_path, trusted_root)

            archs = [str(a) for a in (config.get("architectures") or [])]
            is_causal_lm = any("CausalLM" in a for a in archs)
            if not is_causal_lm:
                out_shape = sess.get_outputs()[0].shape if sess.get_outputs() else []
                if len(out_shape) == 3 and isinstance(out_shape[-1], int) and out_shape[-1] > 1000:
                    is_causal_lm = True

            yes_id = tokenizer.token_to_id("yes")
            no_id = tokenizer.token_to_id("no")
            if is_causal_lm and (yes_id is None or no_id is None):
                yes_enc = _encode_text_ids(tokenizer, "yes", add_special_tokens=False)
                no_enc = _encode_text_ids(tokenizer, "no", add_special_tokens=False)
                yes_id = yes_enc[-1] if yes_enc else 9693
                no_id = no_enc[-1] if no_enc else 2152

            pad_tok = str(tok_cfg.get("pad_token") or "<|endoftext|>")
            pad_id = tokenizer.token_to_id(pad_tok)
            if pad_id is None:
                pad_id = int(config.get("pad_token_id") or config.get("eos_token_id") or 0)

            bundle = {
                "sess": sess,
                "onnx_path": onnx_path,
                "trusted_root": trusted_root,
                "provider": provider,
                "tokenizer": tokenizer,
                "config": config,
                "is_causal_lm": is_causal_lm,
                "yes_id": yes_id,
                "no_id": no_id,
                "pad_id": int(pad_id),
                "model_id": ONNX_MODEL_RERANKER_ID,
            }
            with self._state_lock:
                self._rerank_bundle = bundle
                self._refresh_active_provider_locked(fallback_provider=provider)
            return bundle

    def _ensure_ocr(self) -> Dict[str, Any]:
        with self._lock:
            if self._ocr_bundle is not None:
                return self._ocr_bundle
            model_dir = self._resolve_model_dir(
                self._explicit_ocr_dir,
                ("PP-OCRv6-medium-ONNX", "pp-ocrv6-medium", "pp-ocrv6"),
            )
            if model_dir is None:
                raise RequestValidationError(
                    HTTPStatus.SERVICE_UNAVAILABLE,
                    "MODEL_NOT_INSTALLED",
                    "Local PP-OCRv6 OCR model pack is not installed.",
                )
            trusted_root = model_dir if self._explicit_ocr_dir else self._models_root
            assert_no_symlink_in_tree(model_dir, trusted_root)
            det_onnx = model_dir / "det" / "inference.onnx"
            rec_onnx = model_dir / "rec" / "inference.onnx"
            det_yml = model_dir / "det" / "inference.yml"
            rec_yml = model_dir / "rec" / "inference.yml"
            for req_file in (det_onnx, rec_onnx, rec_yml):
                if not req_file.is_file() or req_file.is_symlink():
                    raise RequestValidationError(
                        HTTPStatus.SERVICE_UNAVAILABLE,
                        "MODEL_FILES_INCOMPLETE",
                        f"Missing PP-OCRv6 file: {req_file.name}",
                    )
                assert_no_symlink_in_tree(req_file, trusted_root)

            det_cfg = parse_paddle_det_config(det_yml)
            raw_chars = parse_paddle_character_dict(rec_yml)
            det_sess, det_provider = self._create_session(det_onnx, trusted_root)
            rec_sess, rec_provider = self._create_session(rec_onnx, trusted_root)

            # PaddleOCR CTC table: index 0 is blank, 1..N are character_dict, N+1 is space.
            char_list = [""] + raw_chars + [" "]
            bundle: Dict[str, Any] = {
                "det_sess": det_sess,
                "rec_sess": rec_sess,
                "det_onnx_path": det_onnx,
                "rec_onnx_path": rec_onnx,
                "trusted_root": trusted_root,
                "det_input": det_sess.get_inputs()[0].name,
                "rec_input": rec_sess.get_inputs()[0].name,
                "det_cfg": det_cfg,
                "char_list": char_list,
                "det_provider": det_provider,
                "rec_provider": rec_provider,
                "model_id": ONNX_MODEL_OCR_ID,
            }
            active_provider, _, _, _ = _sync_ocr_bundle_providers(bundle)
            with self._state_lock:
                self._ocr_bundle = bundle
                self._refresh_active_provider_locked(fallback_provider=active_provider)
            return bundle

    def _collect_provider_telemetry_locked(
        self,
        desired: Sequence[str],
        *,
        fallback_provider: str = "",
    ) -> Tuple[str, List[str], bool, Dict[str, str], Dict[str, str], List[str]]:
        loaded: List[str] = []
        model_providers: Dict[str, str] = {}
        ocr_providers: Dict[str, str] = {}
        unique_providers: List[str] = []

        def _record_providers(raw: str) -> None:
            for part in str(raw or "").split("+"):
                cleaned = part.strip()
                if cleaned and cleaned not in unique_providers:
                    unique_providers.append(cleaned)

        if self._embed_bundle is not None:
            loaded.append(ONNX_MODEL_EMBEDDING_ID)
            emb_p = (
                _resolve_live_session_provider(
                    self._embed_bundle.get("sess"),
                    self._embed_bundle.get("provider"),
                )
                or "CPUExecutionProvider"
            )
            model_providers[ONNX_MODEL_EMBEDDING_ID] = emb_p
            _record_providers(emb_p)
        if self._rerank_bundle is not None:
            loaded.append(ONNX_MODEL_RERANKER_ID)
            rerank_p = (
                _resolve_live_session_provider(
                    self._rerank_bundle.get("sess"),
                    self._rerank_bundle.get("provider"),
                )
                or "CPUExecutionProvider"
            )
            model_providers[ONNX_MODEL_RERANKER_ID] = rerank_p
            _record_providers(rerank_p)
        if self._ocr_bundle is not None:
            loaded.append(ONNX_MODEL_OCR_ID)
            ocr_agg, stage_provs, stage_unique, _ = _summarize_ocr_providers(self._ocr_bundle)
            model_providers[ONNX_MODEL_OCR_ID] = ocr_agg
            ocr_providers = dict(stage_provs)
            for prov in stage_unique:
                _record_providers(prov)

        if not unique_providers:
            seed = (
                fallback_provider
                or self._active_provider
                or (desired[0] if desired else "CPUExecutionProvider")
            )
            _record_providers(seed)
        if not unique_providers:
            unique_providers.append("CPUExecutionProvider")

        aggregated = "+".join(unique_providers)
        return (
            aggregated,
            list(unique_providers),
            len(unique_providers) > 1,
            model_providers,
            ocr_providers,
            loaded,
        )

    def _refresh_active_provider_locked(self, *, fallback_provider: str = "") -> str:
        aggregated, _, _, _, _, _ = self._collect_provider_telemetry_locked(
            (),
            fallback_provider=fallback_provider,
        )
        self._active_provider = aggregated
        return aggregated

    def health(self) -> Dict[str, Any]:
        avail = self._available_ort_providers()
        desired = self.desired_providers()
        active_before = self.active_requests()
        with self._state_lock:
            (
                active_provider,
                active_providers,
                mixed_providers,
                model_providers,
                ocr_providers,
                loaded,
            ) = self._collect_provider_telemetry_locked(desired)
        active_after = self.active_requests()

        embed_dir = self._resolve_model_dir(
            self._explicit_embedding_dir,
            ("Qwen3-Embedding-0.6B-ONNX", "qwen3-embedding-0.6b-onnx"),
        )
        rerank_dir = self._resolve_model_dir(
            self._explicit_rerank_dir,
            (
                "Qwen3-Reranker-0.6B-ONNX",
                "qwen3-reranker-0.6b-onnx",
                "bge-reranker-v2-m3-ONNX",
                "bge-reranker-v2-m3-onnx",
            ),
        )
        ocr_dir = self._resolve_model_dir(
            self._explicit_ocr_dir,
            ("PP-OCRv6-medium-ONNX", "pp-ocrv6-medium", "pp-ocrv6"),
        )

        return {
            "ok": True,
            "status": "ok",
            "provider": active_provider,
            "active_providers": active_providers,
            "mixed_providers": mixed_providers,
            "model_providers": model_providers,
            "ocr_providers": ocr_providers,
            "desired_providers": desired,
            "available_providers": avail,
            "hardware_accel_enabled": self.hardware_accel_enabled(),
            "loaded_models": loaded,
            "active_requests": max(active_before, active_after),
            "installed_models": {
                "embedding": ONNX_MODEL_EMBEDDING_ID if embed_dir is not None else "",
                "rerank": ONNX_MODEL_RERANKER_ID if rerank_dir is not None else "",
                "ocr": ONNX_MODEL_OCR_ID if ocr_dir is not None else "",
            },
        }

    def _create_cpu_session(self, onnx_path: Path, trusted_root: Path) -> Any:
        import onnxruntime as ort

        assert_no_symlink_in_tree(onnx_path, trusted_root)
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        return ort.InferenceSession(
            str(onnx_path),
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )

    def _run_with_cpu_fallback(
        self,
        bundle: Dict[str, Any],
        output_names: Sequence[str],
        feed: Dict[str, Any],
    ) -> List[Any]:
        """Run an ONNX session and gracefully fall back to CPUExecutionProvider
        if an accelerated EP (CoreML/DirectML/CUDA) fails at execution time
        (e.g. dynamic zero-length KV-cache tensors rejected by CoreML)."""
        with self._lock:
            sess = bundle["sess"]
            used_provider = (
                _resolve_live_session_provider(sess, bundle.get("provider"))
                or "CPUExecutionProvider"
            )
        try:
            outputs = list(sess.run(list(output_names), feed))
        except Exception:
            if used_provider == "CPUExecutionProvider":
                with self._lock:
                    if bundle.get("sess") is sess and bundle.get("provider") != "CPUExecutionProvider":
                        bundle["provider"] = "CPUExecutionProvider"
                        with self._state_lock:
                            self._refresh_active_provider_locked(
                                fallback_provider="CPUExecutionProvider"
                            )
                raise
            onnx_path = bundle.get("onnx_path")
            trusted_root = bundle.get("trusted_root")
            if not isinstance(onnx_path, Path) or not isinstance(trusted_root, Path):
                raise
            with self._lock:
                cur_prov = (
                    _resolve_live_session_provider(
                        bundle.get("sess"), bundle.get("provider")
                    )
                    or "CPUExecutionProvider"
                )
                if cur_prov != "CPUExecutionProvider":
                    cpu_sess = self._create_cpu_session(onnx_path, trusted_root)
                    bundle["sess"] = cpu_sess
                    bundle["provider"] = (
                        _resolve_live_session_provider(cpu_sess, "CPUExecutionProvider")
                        or "CPUExecutionProvider"
                    )
                    with self._state_lock:
                        self._refresh_active_provider_locked(
                            fallback_provider=str(bundle["provider"])
                        )
                cpu_sess_ready = bundle["sess"]
            return list(cpu_sess_ready.run(list(output_names), feed))

        live_provider = (
            _resolve_live_session_provider(sess, used_provider)
            or "CPUExecutionProvider"
        )
        if live_provider != bundle.get("provider"):
            with self._lock:
                if bundle.get("sess") is sess and bundle.get("provider") != live_provider:
                    bundle["provider"] = live_provider
                    with self._state_lock:
                        self._refresh_active_provider_locked(
                            fallback_provider=live_provider
                        )
        return outputs

    def _run_ocr_stage_with_cpu_fallback(
        self,
        bundle: Dict[str, Any],
        stage: str,
        tensor: Any,
    ) -> List[Any]:
        """Run one PP-OCRv6 stage (det or rec) and fall back ONLY that stage to
        CPUExecutionProvider + retry once if an accelerated EP throws at runtime.

        Snapshots (session, input_name, used_provider) together under self._lock
        so concurrent callers still holding a pre-fallback accelerated session
        always observe used_provider != CPUExecutionProvider and retry once on
        the shared CPU session rather than skipping fallback and returning 500.
        """
        sess_key = f"{stage}_sess"
        input_key = f"{stage}_input"
        provider_key = f"{stage}_provider"
        path_key = f"{stage}_onnx_path"

        with self._lock:
            sess = bundle[sess_key]
            input_name = bundle[input_key]
            used_provider = (
                _resolve_live_session_provider(sess, bundle.get(provider_key))
                or "CPUExecutionProvider"
            )
        try:
            outputs = list(sess.run(None, {input_name: tensor}))
        except Exception:
            if used_provider == "CPUExecutionProvider":
                with self._lock:
                    if bundle.get(sess_key) is sess and bundle.get(provider_key) != "CPUExecutionProvider":
                        agg_p, _, _, _ = _sync_ocr_bundle_providers(bundle)
                        with self._state_lock:
                            self._refresh_active_provider_locked(fallback_provider=agg_p)
                raise
            onnx_path = bundle.get(path_key)
            trusted_root = bundle.get("trusted_root")
            if not isinstance(onnx_path, Path) or not isinstance(trusted_root, Path):
                raise
            with self._lock:
                cur_prov = (
                    _resolve_live_session_provider(
                        bundle.get(sess_key), bundle.get(provider_key)
                    )
                    or "CPUExecutionProvider"
                )
                if cur_prov != "CPUExecutionProvider":
                    cpu_sess = self._create_cpu_session(onnx_path, trusted_root)
                    bundle[sess_key] = cpu_sess
                    inputs = cpu_sess.get_inputs()
                    if inputs:
                        bundle[input_key] = inputs[0].name
                    bundle[provider_key] = (
                        _resolve_live_session_provider(cpu_sess, "CPUExecutionProvider")
                        or "CPUExecutionProvider"
                    )
                    agg_p, _, _, _ = _sync_ocr_bundle_providers(bundle)
                    with self._state_lock:
                        self._refresh_active_provider_locked(fallback_provider=agg_p)
                cpu_sess_ready = bundle[sess_key]
                cpu_input_name = bundle[input_key]
            return list(cpu_sess_ready.run(None, {cpu_input_name: tensor}))

        live_provider = (
            _resolve_live_session_provider(sess, used_provider)
            or "CPUExecutionProvider"
        )
        if live_provider != bundle.get(provider_key):
            with self._lock:
                agg_p, _, _, _ = _sync_ocr_bundle_providers(bundle)
                with self._state_lock:
                    self._refresh_active_provider_locked(fallback_provider=agg_p)
        return outputs

    def embed(
        self,
        texts: Sequence[str],
        *,
        dimensions: Optional[int] = None,
        max_length: Optional[int] = None,
        requested_model: Optional[str] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        self._begin_active_request()
        try:
            if max_length is not None and (
                isinstance(max_length, bool)
                or not isinstance(max_length, int)
                or max_length <= 0
            ):
                raise RequestValidationError(
                    HTTPStatus.BAD_REQUEST,
                    "INVALID_MAX_LENGTH",
                    f"max_length must be a positive integer, got {max_length!r}",
                )
            impl_kwargs: Dict[str, Any] = {
                "dimensions": dimensions,
                "requested_model": requested_model,
                "cancel_check": cancel_check,
            }
            if max_length is not None:
                impl_kwargs["max_length"] = max_length
            return self._embed_impl(texts, **impl_kwargs)
        finally:
            self._end_active_request()

    def _embed_impl(
        self,
        texts: Sequence[str],
        *,
        dimensions: Optional[int] = None,
        max_length: Optional[int] = None,
        requested_model: Optional[str] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        import numpy as np

        if not texts:
            raise RequestValidationError(HTTPStatus.BAD_REQUEST, "INVALID_INPUT", "input must not be empty")
        if max_length is not None and (
            isinstance(max_length, bool)
            or not isinstance(max_length, int)
            or max_length <= 0
        ):
            raise RequestValidationError(
                HTTPStatus.BAD_REQUEST,
                "INVALID_MAX_LENGTH",
                f"max_length must be a positive integer, got {max_length!r}",
            )
        if len(texts) > MAX_EMBED_BATCH:
            raise RequestValidationError(
                HTTPStatus.BAD_REQUEST,
                "BATCH_TOO_LARGE",
                f"input batch exceeds maximum of {MAX_EMBED_BATCH} items",
            )
        cleaned: List[str] = []
        for idx, item in enumerate(texts):
            if not isinstance(item, str):
                raise RequestValidationError(
                    HTTPStatus.BAD_REQUEST,
                    "INVALID_INPUT",
                    f"input[{idx}] must be a string",
                )
            cleaned.append(item[:MAX_EMBED_TEXT_CHARS])

        _check_cancelled(cancel_check)
        t0 = time.monotonic()
        bundle = self._ensure_embedding()
        _check_cancelled(cancel_check)
        tokenizer = bundle["tokenizer"]
        config = bundle["config"]
        padding_side = bundle["padding_side"]
        pad_id = bundle["pad_id"]
        eos_id = bundle["eos_id"]
        sep_id = bundle.get("sep_id")
        if sep_id is None:
            raw_sep = config.get("sep_token_id")
            if isinstance(raw_sep, list) and raw_sep:
                raw_sep = raw_sep[0]
            if isinstance(raw_sep, int) and not isinstance(raw_sep, bool):
                sep_id = raw_sep
        max_seq_tokens = _resolve_embed_max_seq_tokens(
            config, requested_max_length=max_length
        )
        hidden_size = bundle["hidden_size"]

        target_dim = hidden_size
        if dimensions is not None:
            if not isinstance(dimensions, int) or isinstance(dimensions, bool) or dimensions < 1 or dimensions > hidden_size:
                raise RequestValidationError(
                    HTTPStatus.BAD_REQUEST,
                    "INVALID_DIMENSIONS",
                    f"dimensions must be an integer between 1 and {hidden_size}",
                )
            target_dim = dimensions

        # Process in bounded micro-batches so vectorized ONNX execution stays fast
        # while a client disconnect mid-batch still aborts remaining items promptly.
        data: List[Dict[str, Any]] = []
        prompt_tokens = 0
        chunk_size = _resolve_embed_micro_batch_size()
        for start in range(0, len(cleaned), chunk_size):
            _check_cancelled(cancel_check)
            chunk_texts = cleaned[start : start + chunk_size]
            encoded_seqs: List[List[int]] = []
            for txt in chunk_texts:
                _check_cancelled(cancel_check)
                raw_ids = _encode_text_ids(tokenizer, txt, add_special_tokens=True)
                ids = _prepare_embedding_token_ids(
                    raw_ids,
                    max_seq_tokens=max_seq_tokens,
                    eos_id=eos_id,
                    pad_id=pad_id,
                    sep_id=sep_id,
                )
                encoded_seqs.append(ids)
                prompt_tokens += len(ids)

            _check_cancelled(cancel_check)
            max_len = max(len(seq) for seq in encoded_seqs)
            batch_size = len(encoded_seqs)
            input_ids = np.full((batch_size, max_len), pad_id, dtype=np.int64)
            attention_mask = np.zeros((batch_size, max_len), dtype=np.int64)
            for row_idx, seq in enumerate(encoded_seqs):
                n = len(seq)
                if padding_side == "left":
                    input_ids[row_idx, max_len - n :] = seq
                    attention_mask[row_idx, max_len - n :] = 1
                else:
                    input_ids[row_idx, :n] = seq
                    attention_mask[row_idx, :n] = 1

            sess = bundle["sess"]
            feed = _build_ort_feed(sess, input_ids, attention_mask, config)
            output_name = sess.get_outputs()[0].name
            outputs = self._run_with_cpu_fallback(bundle, [output_name], feed)
            hidden = np.asarray(outputs[0], dtype=np.float32)

            if hidden.ndim == 3:
                if padding_side == "left":
                    pooled = hidden[:, -1, :]
                else:
                    last_indices = np.maximum(attention_mask.sum(axis=1) - 1, 0)
                    pooled = hidden[np.arange(batch_size), last_indices, :]
            elif hidden.ndim == 2:
                pooled = hidden
            else:
                raise RuntimeError(f"Unexpected embedding output rank: {hidden.shape}")

            pooled = pooled[:, :target_dim]
            norms = np.linalg.norm(pooled, axis=1, keepdims=True)
            norms = np.maximum(norms, 1e-12)
            normalized = pooled / norms

            for row_idx in range(batch_size):
                data.append(
                    {
                        "object": "embedding",
                        "index": start + row_idx,
                        "embedding": [float(v) for v in normalized[row_idx].tolist()],
                    }
                )

        latency_ms = int(round((time.monotonic() - t0) * 1000))
        return {
            "object": "list",
            "model": requested_model or bundle["model_id"],
            "provider": bundle["provider"],
            "latency_ms": latency_ms,
            "data": data,
            "usage": {
                "prompt_tokens": prompt_tokens,
                "total_tokens": prompt_tokens,
            },
        }

    def rerank(
        self,
        query: str,
        documents: Sequence[str],
        *,
        top_n: Optional[int] = None,
        instruction: Optional[str] = None,
        requested_model: Optional[str] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        self._begin_active_request()
        try:
            return self._rerank_impl(
                query,
                documents,
                top_n=top_n,
                instruction=instruction,
                requested_model=requested_model,
                cancel_check=cancel_check,
            )
        finally:
            self._end_active_request()

    def _rerank_impl(
        self,
        query: str,
        documents: Sequence[str],
        *,
        top_n: Optional[int] = None,
        instruction: Optional[str] = None,
        requested_model: Optional[str] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        import numpy as np

        clean_query = query.strip()[:MAX_RERANK_TEXT_CHARS]
        if not clean_query:
            raise RequestValidationError(HTTPStatus.BAD_REQUEST, "INVALID_INPUT", "query must not be empty")
        if not documents:
            desired = self.desired_providers()
            with self._state_lock:
                active_provider, _, _, _, _, _ = self._collect_provider_telemetry_locked(desired)
            return {
                "model": requested_model or ONNX_MODEL_RERANKER_ID,
                "provider": active_provider,
                "latency_ms": 0,
                "results": [],
            }
        if len(documents) > MAX_RERANK_DOCS:
            raise RequestValidationError(
                HTTPStatus.BAD_REQUEST,
                "BATCH_TOO_LARGE",
                f"documents exceeds maximum of {MAX_RERANK_DOCS} items",
            )
        clean_docs: List[str] = []
        for idx, doc in enumerate(documents):
            if not isinstance(doc, str):
                raise RequestValidationError(
                    HTTPStatus.BAD_REQUEST,
                    "INVALID_INPUT",
                    f"documents[{idx}] must be a string",
                )
            clean_docs.append(doc[:MAX_RERANK_TEXT_CHARS])

        effective_top_n = len(clean_docs)
        if top_n is not None:
            if not isinstance(top_n, int) or isinstance(top_n, bool) or top_n < 1:
                raise RequestValidationError(
                    HTTPStatus.BAD_REQUEST,
                    "INVALID_INPUT",
                    "top_n must be a positive integer",
                )
            effective_top_n = min(top_n, len(clean_docs))

        _check_cancelled(cancel_check)
        t0 = time.monotonic()
        bundle = self._ensure_reranker()
        _check_cancelled(cancel_check)
        tokenizer = bundle["tokenizer"]
        config = bundle["config"]
        is_causal_lm = bundle["is_causal_lm"]
        inst = (instruction or "").strip() or DEFAULT_RERANK_INSTRUCTION

        scored: List[Tuple[int, float]] = []
        if is_causal_lm:
            yes_id = int(bundle["yes_id"])
            no_id = int(bundle["no_id"])
            for idx, doc in enumerate(clean_docs):
                _check_cancelled(cancel_check)
                prompt = (
                    f"<|im_start|>system\n{QWEN3_RERANKER_SYSTEM_PROMPT}<|im_end|>\n"
                    f"<|im_start|>user\n<Instruct>: {inst}\n\n<Query>: {clean_query}\n\n<Document>: {doc}<|im_end|>\n"
                    "<|im_start|>assistant\n<think>\n\n</think>\n"
                )
                ids = _encode_text_ids(tokenizer, prompt, add_special_tokens=False)
                if len(ids) > MAX_RERANK_SEQ_TOKENS:
                    # Keep the suffix (assistant <think></think> prompt) intact when truncating long documents.
                    ids = ids[: MAX_RERANK_SEQ_TOKENS - 32] + ids[-32:]
                input_ids = np.asarray([ids], dtype=np.int64)
                attention_mask = np.ones_like(input_ids, dtype=np.int64)
                sess = bundle["sess"]
                output_name = sess.get_outputs()[0].name
                feed = _build_ort_feed(sess, input_ids, attention_mask, config)
                logits = np.asarray(self._run_with_cpu_fallback(bundle, [output_name], feed)[0], dtype=np.float32)
                last_logits = logits[0, -1, :]
                y = float(last_logits[yes_id])
                n = float(last_logits[no_id])
                m = max(y, n)
                ey = math.exp(y - m)
                en = math.exp(n - m)
                score = ey / max(ey + en, 1e-12)
                scored.append((idx, score))
        else:
            for idx, doc in enumerate(clean_docs):
                _check_cancelled(cancel_check)
                ids = _encode_text_ids(tokenizer, clean_query, pair=doc, add_special_tokens=True)[:MAX_RERANK_SEQ_TOKENS]
                input_ids = np.asarray([ids], dtype=np.int64)
                attention_mask = np.ones_like(input_ids, dtype=np.int64)
                sess = bundle["sess"]
                output_name = sess.get_outputs()[0].name
                feed = _build_ort_feed(sess, input_ids, attention_mask, config)
                logits = np.asarray(self._run_with_cpu_fallback(bundle, [output_name], feed)[0], dtype=np.float32)
                if logits.ndim == 2 and logits.shape[-1] == 1:
                    val = float(logits[0, 0])
                    score = 1.0 / (1.0 + math.exp(-max(-60.0, min(60.0, val))))
                elif logits.ndim == 2 and logits.shape[-1] >= 2:
                    v0, v1 = float(logits[0, 0]), float(logits[0, 1])
                    m = max(v0, v1)
                    e1 = math.exp(v1 - m)
                    score = e1 / max(math.exp(v0 - m) + e1, 1e-12)
                else:
                    val = float(logits.reshape(-1)[0])
                    score = 1.0 / (1.0 + math.exp(-max(-60.0, min(60.0, val))))
                scored.append((idx, score))

        scored.sort(key=lambda item: (-item[1], item[0]))
        results = [
            {"index": idx, "relevance_score": round(float(score), 6)}
            for idx, score in scored[:effective_top_n]
        ]
        latency_ms = int(round((time.monotonic() - t0) * 1000))
        return {
            "model": requested_model or bundle["model_id"],
            "provider": bundle["provider"],
            "latency_ms": latency_ms,
            "results": results,
        }

    def ocr(
        self,
        image_bytes: bytes,
        *,
        requested_model: Optional[str] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        self._begin_active_request()
        try:
            return self._ocr_impl(
                image_bytes,
                requested_model=requested_model,
                cancel_check=cancel_check,
            )
        finally:
            self._end_active_request()

    def _ocr_impl(
        self,
        image_bytes: bytes,
        *,
        requested_model: Optional[str] = None,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        if requested_model is not None and requested_model.strip():
            candidate_model = requested_model.strip()
            if candidate_model != ONNX_MODEL_OCR_ID:
                raise RequestValidationError(
                    HTTPStatus.BAD_REQUEST,
                    "UNKNOWN_OCR_MODEL",
                    f"Unsupported local OCR model {candidate_model!r}. Supported local OCR model: {ONNX_MODEL_OCR_ID}.",
                )
        if not image_bytes:
            raise RequestValidationError(HTTPStatus.BAD_REQUEST, "INVALID_INPUT", "Image payload is empty.")
        if len(image_bytes) > MAX_IMAGE_BYTES:
            raise RequestValidationError(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                "IMAGE_TOO_LARGE",
                f"Image exceeds the {MAX_IMAGE_BYTES // (1024 * 1024)} MiB limit.",
            )
        detected_mime = _detect_image_mime(image_bytes)
        if detected_mime is None:
            raise RequestValidationError(
                HTTPStatus.BAD_REQUEST,
                "UNSUPPORTED_IMAGE_FORMAT",
                "Image must be a valid PNG, JPEG, WebP, BMP, or TIFF file.",
            )

        import numpy as np
        from PIL import Image, ImageOps

        Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
        try:
            with Image.open(io.BytesIO(image_bytes)) as img_raw:
                w, h = img_raw.size
                if w <= 0 or h <= 0:
                    raise RequestValidationError(
                        HTTPStatus.BAD_REQUEST,
                        "INVALID_IMAGE",
                        "Image has invalid dimensions.",
                    )
                if w > MAX_IMAGE_EDGE or h > MAX_IMAGE_EDGE or (w * h) > MAX_IMAGE_PIXELS:
                    raise RequestValidationError(
                        HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                        "IMAGE_RESOLUTION_TOO_LARGE",
                        f"Image resolution ({w}x{h}) exceeds safety bounds.",
                    )
                img_rgb = ImageOps.exif_transpose(img_raw).convert("RGB")
        except RequestValidationError:
            raise
        except Image.DecompressionBombError as exc:
            raise RequestValidationError(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                "IMAGE_DECOMPRESSION_BOMB",
                "Image exceeds decompression pixel safety cap.",
            ) from exc
        except Exception as exc:
            raise RequestValidationError(
                HTTPStatus.BAD_REQUEST,
                "INVALID_IMAGE",
                f"Could not decode image: {exc}",
            ) from exc

        _check_cancelled(cancel_check)
        t0 = time.monotonic()
        bundle = self._ensure_ocr()
        _check_cancelled(cancel_check)
        det_cfg = bundle["det_cfg"]
        char_list = bundle["char_list"]

        orig_w, orig_h = img_rgb.size
        # Step 1: Resize for DBNet detection (multiples of 32, long side capped at 960).
        max_side = 960
        ratio = 1.0
        if max(orig_w, orig_h) > max_side:
            ratio = max_side / float(max(orig_w, orig_h))
        resize_w = max(32, int(round((orig_w * ratio) / 32.0)) * 32)
        resize_h = max(32, int(round((orig_h * ratio) / 32.0)) * 32)
        det_img = img_rgb.resize((resize_w, resize_h), Image.Resampling.BILINEAR)

        # RGB -> BGR, ImageNet normalization.
        arr_bgr = np.asarray(det_img, dtype=np.float32)[:, :, ::-1] / 255.0
        mean = np.asarray([0.485, 0.456, 0.406], dtype=np.float32)
        std = np.asarray([0.229, 0.224, 0.225], dtype=np.float32)
        arr_norm = (arr_bgr - mean) / std
        det_tensor = np.transpose(arr_norm, (2, 0, 1))[np.newaxis, :, :, :].astype(np.float32)

        _check_cancelled(cancel_check)
        det_out = self._run_ocr_stage_with_cpu_fallback(bundle, "det", det_tensor)[0]
        prob_map = np.asarray(det_out[0, 0], dtype=np.float32)

        boxes = _extract_connected_boxes(
            prob_map,
            thresh=float(det_cfg["thresh"]),
            box_thresh=float(det_cfg["box_thresh"]),
            unclip_ratio=float(det_cfg["unclip_ratio"]),
            orig_w=orig_w,
            orig_h=orig_h,
        )

        # Fallback: if image is a single tight text line crop where det finds no boxes,
        # attempt recognizing the whole image when aspect ratio looks like a text strip.
        if not boxes and orig_h <= 256 and orig_w >= 16:
            boxes = [([[0, 0], [orig_w, 0], [orig_w, orig_h], [0, orig_h]], 1.0)]

        # Step 2: Crop each detected box and run PP-OCRv6 recognition + CTC decoding.
        lines: List[Dict[str, Any]] = []
        rec_height = 48
        for quad, _det_score in boxes:
            _check_cancelled(cancel_check)
            x0, y0 = quad[0]
            x1, y1 = quad[2]
            crop = img_rgb.crop((x0, y0, x1, y1))
            cw, ch = crop.size
            if cw < 2 or ch < 2:
                continue
            if ch > cw * 1.5:
                crop = crop.transpose(Image.Transpose.ROTATE_90)
                cw, ch = crop.size

            target_w = max(16, min(3200, int(round(cw * (rec_height / float(ch))))))
            resized = crop.resize((target_w, rec_height), Image.Resampling.BILINEAR)
            rec_bgr = np.asarray(resized, dtype=np.float32)[:, :, ::-1]
            rec_norm = (rec_bgr / 255.0 - 0.5) / 0.5
            rec_tensor = np.transpose(rec_norm, (2, 0, 1))[np.newaxis, :, :, :].astype(np.float32)

            rec_out = np.asarray(
                self._run_ocr_stage_with_cpu_fallback(bundle, "rec", rec_tensor)[0],
                dtype=np.float32,
            )
            # rec_out shape: [1, T, C]
            seq = rec_out[0]
            # Check if output is already softmax probabilities or raw logits.
            row_sum = float(seq[0].sum()) if len(seq) > 0 else 1.0
            row_min = float(seq[0].min()) if len(seq) > 0 else 0.0
            if row_min < -0.01 or abs(row_sum - 1.0) > 0.05:
                shifted = seq - np.max(seq, axis=-1, keepdims=True)
                exps = np.exp(shifted)
                probs = exps / np.maximum(np.sum(exps, axis=-1, keepdims=True), 1e-12)
            else:
                probs = seq

            pred_ids = np.argmax(probs, axis=-1)
            pred_confs = np.max(probs, axis=-1)

            decoded_chars: List[str] = []
            confs: List[float] = []
            prev_id = -1
            dict_len = len(char_list)
            for t_idx in range(len(pred_ids)):
                cid = int(pred_ids[t_idx])
                if cid != 0 and cid != prev_id:
                    if 0 <= cid < dict_len:
                        decoded_chars.append(char_list[cid])
                        confs.append(float(pred_confs[t_idx]))
                prev_id = cid

            line_text = "".join(decoded_chars).strip()
            if not line_text:
                continue
            avg_conf = sum(confs) / len(confs) if confs else 0.0
            if avg_conf < 0.1:
                continue
            lines.append(
                {
                    "text": line_text,
                    "confidence": round(min(1.0, max(0.0, avg_conf)), 4),
                    "box": quad,
                }
            )

        full_text = "\n".join(item["text"] for item in lines)
        latency_ms = int(round((time.monotonic() - t0) * 1000))
        with self._lock:
            ocr_provider, ocr_stage_providers, _, ocr_mixed = _sync_ocr_bundle_providers(
                bundle
            )
            with self._state_lock:
                self._refresh_active_provider_locked(fallback_provider=ocr_provider)
        out: Dict[str, Any] = {
            "text": full_text,
            "lines": lines,
            "latency_ms": latency_ms,
            "provider": ocr_provider,
            "providers": ocr_stage_providers,
            "det_provider": ocr_stage_providers.get("det", ""),
            "rec_provider": ocr_stage_providers.get("rec", ""),
            "mixed_providers": ocr_mixed,
            "model": bundle["model_id"],
        }
        if "cls" in ocr_stage_providers:
            out["cls_provider"] = ocr_stage_providers["cls"]
        return out


class _WorkRequestTrackingHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer base tracking accepted connections and active work handlers."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        self._work_requests_lock = threading.Lock()
        self._active_work_requests = 0
        self._unclassified_requests: set[int] = set()
        super().__init__(*args, **kwargs)

    def process_request(self, request: Any, client_address: Any) -> None:
        with self._work_requests_lock:
            self._unclassified_requests.add(id(request))
        try:
            super().process_request(request, client_address)
        except Exception:
            with self._work_requests_lock:
                self._unclassified_requests.discard(id(request))
            raise

    def finish_request(self, request: Any, client_address: Any) -> None:
        try:
            super().finish_request(request, client_address)
        finally:
            with self._work_requests_lock:
                self._unclassified_requests.discard(id(request))

    def mark_request_classified(self, request: Any) -> None:
        with self._work_requests_lock:
            self._unclassified_requests.discard(id(request))

    def begin_work_request(self, request: Any) -> None:
        with self._work_requests_lock:
            self._active_work_requests += 1
            self._unclassified_requests.discard(id(request))

    def end_work_request(self) -> None:
        with self._work_requests_lock:
            self._active_work_requests = max(0, self._active_work_requests - 1)

    def active_work_requests(self) -> int:
        with self._work_requests_lock:
            return self._active_work_requests + len(self._unclassified_requests)


class _ONNXHTTPServer(_WorkRequestTrackingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(
        self,
        server_address: Tuple[str, int],
        runtime: ONNXInferenceRuntime,
        auth_token: str,
    ) -> None:
        raw_host, port = server_address
        bind_host, family = _normalize_loopback_bind_host(raw_host)
        if isinstance(port, bool) or not isinstance(port, int) or port < 0 or port > 65535:
            raise ValueError(f"Port must be in range 0..65535, got {port!r}")
        self.address_family = family
        self._bind_host = bind_host
        self.runtime = runtime
        self.auth_token = auth_token
        try:
            super().__init__((bind_host, port), _ONNXRequestHandler)
        except OSError as exc:
            self._raise_if_ipv6_unsupported(exc, bind_host)
            raise

    def _raise_if_ipv6_unsupported(self, exc: OSError, bind_host: str) -> None:
        if self.address_family != socket.AF_INET6:
            return
        winerror = getattr(exc, "winerror", None)
        if isinstance(exc, socket.gaierror) or (
            exc.errno in _IPV6_UNSUPPORTED_ERRNOS or winerror in _IPV6_UNSUPPORTED_ERRNOS
        ):
            raise ValueError(
                f"Cannot bind to IPv6 loopback host {bind_host!r}: {exc}"
            ) from exc

    def server_bind(self) -> None:
        try:
            super().server_bind()
        except OSError as exc:
            bind_host = getattr(self, "_bind_host", str(self.server_address[0]))
            self._raise_if_ipv6_unsupported(exc, bind_host)
            raise


class _ONNXHTTPServerV6(_ONNXHTTPServer):
    address_family = socket.AF_INET6


def _create_onnx_http_server(
    host: str,
    port: int,
    runtime: ONNXInferenceRuntime,
    auth_token: str,
) -> _ONNXHTTPServer:
    bind_host, family = _normalize_loopback_bind_host(host)
    server_cls = _ONNXHTTPServerV6 if family == socket.AF_INET6 else _ONNXHTTPServer
    return server_cls((bind_host, port), runtime, auth_token)


class _ONNXRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Never log Authorization headers or request bodies.
        return

    def _make_cancel_check(self) -> Callable[[], bool]:
        allow_eof = _should_abort_on_eof(self.headers, self.request_version)
        sock_lock = threading.Lock()
        disconnected = False

        def _check() -> bool:
            nonlocal disconnected
            with sock_lock:
                if disconnected:
                    return True
            if _is_client_socket_disconnected(
                self.connection,
                allow_eof=allow_eof,
                lock=sock_lock,
            ):
                with sock_lock:
                    disconnected = True
                return True
            return False

        return _check

    def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
        encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(encoded)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(encoded)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
            return

    def _send_error_json(self, status: int, code: str, message: str) -> None:
        self._send_json(status, {"error": {"code": code, "message": message}})

    def _check_security_and_auth(self) -> bool:
        host_header = self.headers.get("Host")
        if host_header is not None and host_header != "" and not _is_loopback_host(host_header):
            self._send_error_json(
                HTTPStatus.FORBIDDEN,
                "FORBIDDEN_HOST",
                "ONNX server accepts loopback Host headers only.",
            )
            return False
        if self.headers.get("Origin"):
            self._send_error_json(
                HTTPStatus.FORBIDDEN,
                "FORBIDDEN_ORIGIN",
                "Cross-origin requests to the ONNX server are forbidden.",
            )
            return False
        auth = self.headers.get("Authorization", "").strip()
        if not auth.startswith("Bearer "):
            self._send_error_json(
                HTTPStatus.UNAUTHORIZED,
                "UNAUTHENTICATED",
                "Valid Bearer token is required.",
            )
            return False
        got = auth[len("Bearer ") :].strip()
        expected = getattr(self.server, "auth_token", "")
        if not got or not expected or not hmac.compare_digest(got.encode("utf-8"), expected.encode("utf-8")):
            self._send_error_json(
                HTTPStatus.UNAUTHORIZED,
                "UNAUTHENTICATED",
                "Invalid Bearer token.",
            )
            return False
        return True

    def _read_bounded_body(self, max_bytes: int) -> bytes:
        raw_cl = self.headers.get("Content-Length")
        if raw_cl is None:
            raise RequestValidationError(
                HTTPStatus.LENGTH_REQUIRED,
                "LENGTH_REQUIRED",
                "Content-Length header is required.",
            )
        try:
            length = int(raw_cl.strip())
        except ValueError as exc:
            raise RequestValidationError(
                HTTPStatus.BAD_REQUEST,
                "INVALID_CONTENT_LENGTH",
                "Invalid Content-Length header.",
            ) from exc
        if length < 0:
            raise RequestValidationError(
                HTTPStatus.BAD_REQUEST,
                "INVALID_CONTENT_LENGTH",
                "Content-Length must be non-negative.",
            )
        if length > max_bytes:
            raise RequestValidationError(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                "PAYLOAD_TOO_LARGE",
                f"Request body exceeds {max_bytes} byte limit.",
            )
        data = self.rfile.read(length)
        if len(data) != length:
            raise RequestValidationError(
                HTTPStatus.BAD_REQUEST,
                "TRUNCATED_BODY",
                "Request body was truncated.",
            )
        return data

    def _read_json_body(self) -> Dict[str, Any]:
        raw = self._read_bounded_body(MAX_JSON_BODY_BYTES)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise RequestValidationError(
                HTTPStatus.BAD_REQUEST,
                "INVALID_JSON",
                "Request body must be valid JSON.",
            ) from exc
        if not isinstance(parsed, dict):
            raise RequestValidationError(
                HTTPStatus.BAD_REQUEST,
                "INVALID_JSON",
                "Request body must be a JSON object.",
            )
        return parsed

    def do_GET(self) -> None:  # noqa: N802
        srv: _ONNXHTTPServer = self.server  # type: ignore[assignment]
        srv.mark_request_classified(self.connection)
        if not self._check_security_and_auth():
            return
        path = self.path.split("?", 1)[0]
        if path == "/health":
            try:
                runtime: ONNXInferenceRuntime = srv.runtime
                active_before = srv.active_work_requests()
                payload = dict(runtime.health())
                active_after = srv.active_work_requests()
                raw_runtime_active = payload.get("active_requests", 0)
                if isinstance(raw_runtime_active, int) and not isinstance(raw_runtime_active, bool) and raw_runtime_active >= 0:
                    runtime_active = raw_runtime_active
                else:
                    runtime_active = 0
                payload["active_requests"] = max(active_before, active_after, runtime_active)
                self._send_json(HTTPStatus.OK, payload)
            except (ClientDisconnectedError, BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close_connection = True
                return
            except Exception as exc:
                self._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "HEALTH_FAILED", str(exc))
            return
        self._send_error_json(HTTPStatus.NOT_FOUND, "NOT_FOUND", "Unknown endpoint.")

    def do_POST(self) -> None:  # noqa: N802
        srv: _ONNXHTTPServer = self.server  # type: ignore[assignment]
        srv.begin_work_request(self.connection)
        try:
            if not self._check_security_and_auth():
                return
            path = self.path.split("?", 1)[0]
            runtime: ONNXInferenceRuntime = srv.runtime
            cancel_check = self._make_cancel_check()
            if path == "/v1/embeddings":
                body = self._read_json_body()
                raw_input = body.get("input")
                if isinstance(raw_input, str):
                    texts = [raw_input]
                elif isinstance(raw_input, list):
                    texts = raw_input
                else:
                    raise RequestValidationError(
                        HTTPStatus.BAD_REQUEST,
                        "INVALID_INPUT",
                        "input must be a string or list of strings.",
                    )
                dims = body.get("dimensions")
                max_len = body.get("max_length")
                model_name = body.get("model") if isinstance(body.get("model"), str) else None
                res = runtime.embed(
                    texts,
                    dimensions=dims,
                    max_length=max_len,
                    requested_model=model_name,
                    cancel_check=cancel_check,
                )
                self._send_json(HTTPStatus.OK, res)
                return

            if path == "/v1/rerank":
                body = self._read_json_body()
                query = body.get("query")
                docs = body.get("documents")
                if not isinstance(query, str) or not isinstance(docs, list):
                    raise RequestValidationError(
                        HTTPStatus.BAD_REQUEST,
                        "INVALID_INPUT",
                        "query (string) and documents (array) are required.",
                    )
                top_n = body.get("top_n")
                instruction = body.get("instruction") if isinstance(body.get("instruction"), str) else None
                model_name = body.get("model") if isinstance(body.get("model"), str) else None
                res = runtime.rerank(
                    query,
                    docs,
                    top_n=top_n,
                    instruction=instruction,
                    requested_model=model_name,
                    cancel_check=cancel_check,
                )
                self._send_json(HTTPStatus.OK, res)
                return

            if path == "/v1/ocr":
                ct = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                requested_model: Optional[str] = None
                if ct in ALLOWED_IMAGE_CONTENT_TYPES or ct == "application/octet-stream":
                    img_bytes = self._read_bounded_body(MAX_IMAGE_BYTES)
                else:
                    body = self._read_json_body()
                    b64 = body.get("image_base64")
                    if not isinstance(b64, str) or not b64.strip():
                        raise RequestValidationError(
                            HTTPStatus.BAD_REQUEST,
                            "INVALID_INPUT",
                            "image_base64 is required.",
                        )
                    raw_b64 = b64.strip()
                    if raw_b64.startswith("data:") and "," in raw_b64:
                        raw_b64 = raw_b64.split(",", 1)[1]
                    try:
                        img_bytes = base64.b64decode(raw_b64, validate=True)
                    except (binascii.Error, ValueError) as exc:
                        raise RequestValidationError(
                            HTTPStatus.BAD_REQUEST,
                            "INVALID_BASE64",
                            "image_base64 must be valid base64.",
                        ) from exc
                    if isinstance(body.get("model"), str) and body["model"].strip():
                        requested_model = body["model"].strip()
                res = runtime.ocr(
                    img_bytes,
                    requested_model=requested_model,
                    cancel_check=cancel_check,
                )
                self._send_json(HTTPStatus.OK, res)
                return

            self._send_error_json(HTTPStatus.NOT_FOUND, "NOT_FOUND", "Unknown endpoint.")
        except (ClientDisconnectedError, BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
            return
        except RequestValidationError as exc:
            self._send_error_json(exc.status, exc.code, exc.message)
        except Exception as exc:
            self._send_error_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                "INFERENCE_FAILED",
                f"Local ONNX inference failed: {exc}",
            )
        finally:
            srv.end_work_request()


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="linger-onnx-server",
        description="Loopback-only ONNX Runtime server for embeddings, reranking, and PP-OCRv6 OCR.",
    )
    parser.add_argument("--host", default="127.0.0.1", help="Loopback bind host (default: 127.0.0.1).")
    parser.add_argument("--port", type=int, default=0, help="Port to bind (0 selects an ephemeral port).")
    parser.add_argument("--models-root", required=True, help="Directory holding ONNX model folders.")
    parser.add_argument("--state-dir", default="", help="State directory holding multimodal/hardware_accel.json.")
    parser.add_argument(
        "--hardware-accel-mode",
        default="auto",
        choices=("auto", "cpu", "gpu"),
        help="Override hardware acceleration mode (auto reads hardware_accel.json).",
    )
    parser.add_argument("--auth-token-file", default="", help="Optional 0600 file holding the Bearer token.")
    parser.add_argument("--embedding-dir", default="", help="Optional explicit embedding model directory.")
    parser.add_argument("--rerank-dir", default="", help="Optional explicit reranker model directory.")
    parser.add_argument("--ocr-dir", default="", help="Optional explicit PP-OCRv6 model directory.")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_arg_parser().parse_args(argv)
    try:
        bind_host, _family = _normalize_loopback_bind_host(args.host)
    except ValueError as exc:
        sys.stderr.write(f"Refusing to bind ONNX server: {exc}\n")
        return 2
    if args.port < 0 or args.port > 65535:
        sys.stderr.write("Port must be in range 0..65535.\n")
        return 2

    token = _load_auth_token(args.auth_token_file)
    runtime = ONNXInferenceRuntime(
        models_root=Path(args.models_root),
        state_dir=Path(args.state_dir) if args.state_dir else None,
        hardware_accel_mode=args.hardware_accel_mode,
        embedding_dir=Path(args.embedding_dir) if args.embedding_dir else None,
        rerank_dir=Path(args.rerank_dir) if args.rerank_dir else None,
        ocr_dir=Path(args.ocr_dir) if args.ocr_dir else None,
    )
    try:
        server = _create_onnx_http_server(bind_host, args.port, runtime, token)
    except (ValueError, OSError) as exc:
        sys.stderr.write(f"Failed to bind ONNX server: {exc}\n")
        return 2
    bound_host, bound_port = server.server_address[:2]

    def _shutdown_signal(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown_signal)
    signal.signal(signal.SIGINT, _shutdown_signal)

    ready_payload = {
        "event": "ready",
        "host": str(bound_host),
        "port": int(bound_port),
        "provider": runtime.desired_providers()[0],
        "hardware_accel_enabled": runtime.hardware_accel_enabled(),
    }
    sys.stdout.write(json.dumps(ready_payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()

    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
