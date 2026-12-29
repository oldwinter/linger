"""Shared loopback HTTP, Bearer auth, offline env, and WAV helpers for audio workers."""

from __future__ import annotations

import base64
import errno
import hmac
import inspect
import io
import ipaddress
import json
import os
import select
import socket
import stat
import struct
import sys
import threading
import time
import urllib.parse
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, Optional, Tuple

MAX_AUDIO_REQUEST_BYTES = 32 * 1024 * 1024
MAX_AUDIO_DURATION_SECONDS = 600.0
MAX_TTS_TEXT_CHARS = 4096
MAX_TTS_INSTRUCT_CHARS = 1000
MAX_JSON_BODY_BYTES = 48 * 1024 * 1024  # covers up to 32 MiB base64 WAV JSON payloads
MAX_TOKEN_FILE_BYTES = 4096


class ClientDisconnectedError(Exception):
    """Raised when an HTTP audio client closes its connection mid-synthesis."""


def _should_abort_on_eof(headers: Any, request_version: str) -> bool:
    """Return True only when the client participates in the full-duplex EOF-cancel contract.

    Standard HTTP/1.1 clients may half-close their write side (SHUT_WR) after
    sending a request while waiting for the response; treating a plain FIN/EOF
    as disconnect would drop their response. EOF-peek cancellation is therefore
    enabled only when:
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


def is_client_socket_disconnected(
    sock: Any,
    *,
    allow_eof: bool = True,
    lock: Optional[threading.Lock] = None,
) -> bool:
    """Return True if the HTTP peer closed or reset the client TCP socket.

    When ``allow_eof`` is False, a clean FIN/EOF (``recv == b""``) is ignored
    so RFC 9110 half-closed (``SHUT_WR``) clients still receive their response,
    while hard TCP resets still abort immediately. On platforms without
    ``MSG_DONTWAIT`` (Windows), ``lock`` serializes timeout swap/restore across
    threads sharing the same socket so ``timeout=0.0`` is never leaked.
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


def _accepts_kwarg(fn: Callable[..., Any], name: str) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    if name in sig.parameters:
        return True
    return any(
        param.kind == inspect.Parameter.VAR_KEYWORD
        for param in sig.parameters.values()
    )


def enforce_offline_env() -> None:
    """Guarantee zero outbound network calls during local voice inference."""
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["DIFFUSERS_OFFLINE"] = "1"
    os.environ["HF_DATASETS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
    os.environ["DO_NOT_TRACK"] = "1"
    existing_no_proxy = os.environ.get("NO_PROXY", "")
    needed = ("127.0.0.1", "localhost")
    parts = [p.strip() for p in existing_no_proxy.split(",") if p.strip()]
    for host in needed:
        if host not in parts:
            parts.append(host)
    os.environ["NO_PROXY"] = ",".join(parts)
    os.environ["no_proxy"] = ",".join(parts)


def load_bearer_token(token_file: str) -> str:
    """Read the per-process random Bearer token from an owner-only regular file."""
    cleaned = token_file.strip()
    if not cleaned:
        raise ValueError("token file path is required")
    path = Path(cleaned)
    st = path.lstat()
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise ValueError("token file must be a regular non-symlink file")
    if st.st_size <= 0 or st.st_size > MAX_TOKEN_FILE_BYTES:
        raise ValueError("token file has invalid size")
    token = path.read_text(encoding="utf-8").strip()
    if len(token) < 16:
        raise ValueError("bearer token must be at least 16 characters")
    return token


def read_hardware_accel_enabled(state_dir: str, default: bool = True) -> bool:
    """Read hardware_accel.json safely without following symlinks."""
    if not state_dir or not state_dir.strip():
        return default
    cfg_path = Path(state_dir.strip()) / "multimodal" / "hardware_accel.json"
    try:
        st = cfg_path.lstat()
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_size > 65536:
            return default
        data = json.loads(cfg_path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("enabled"), bool):
            return bool(data["enabled"])
    except (OSError, ValueError, json.JSONDecodeError):
        return default
    return default


WAV_FORMAT_PCM = 0x0001
WAV_FORMAT_EXTENSIBLE = 0xFFFE
WAV_UNKNOWN_CHUNK_SIZE = 0xFFFFFFFF
KSDATAFORMAT_SUBTYPE_PCM = (
    b"\x01\x00\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"
)


def validate_wav_bytes(
    wav_bytes: bytes,
    *,
    max_bytes: int = MAX_AUDIO_REQUEST_BYTES,
    max_duration_seconds: float = MAX_AUDIO_DURATION_SECONDS,
) -> Dict[str, Any]:
    """Validate RIFF/WAVE PCM container, fmt parameters, frame alignment, and exact data bounds."""
    if not isinstance(wav_bytes, (bytes, bytearray, memoryview)):
        raise ValueError("WAV payload must be bytes")
    total_len = len(wav_bytes)
    if total_len < 44 or (max_bytes > 0 and total_len > max_bytes):
        raise ValueError("WAV payload size out of bounds")
    if wav_bytes[:4] != b"RIFF" or wav_bytes[8:12] != b"WAVE":
        raise ValueError("Invalid WAV header")

    (riff_size,) = struct.unpack_from("<I", wav_bytes, 4)
    if riff_size == WAV_UNKNOWN_CHUNK_SIZE:
        riff_end = total_len
    else:
        if riff_size < 36:
            raise ValueError("Invalid WAV RIFF chunk size")
        riff_end = 8 + riff_size
        if riff_end > total_len:
            raise ValueError(
                f"Truncated WAV container: RIFF declares {riff_end} bytes, got {total_len}"
            )
        padded_riff_end = riff_end + (riff_size & 1)
        if total_len > padded_riff_end:
            raise ValueError(
                f"Corrupt WAV container: {total_len - padded_riff_end} unexpected trailing bytes after RIFF"
            )

    offset = 12
    seen_fmt = False
    seen_data = False
    nchannels = 0
    sample_rate = 0
    sampwidth = 0
    frame_size = 0
    nframes = 0
    duration_s = 0.0
    data_start = 0
    data_end = 0

    while offset < riff_end:
        if offset + 8 > riff_end:
            raise ValueError("Truncated WAV chunk header")
        chunk_id = bytes(wav_bytes[offset : offset + 4])
        (raw_chunk_size,) = struct.unpack_from("<I", wav_bytes, offset + 4)
        payload_start = offset + 8
        is_data_chunk = chunk_id == b"data"

        if is_data_chunk and raw_chunk_size == WAV_UNKNOWN_CHUNK_SIZE:
            if riff_end != total_len:
                raise ValueError(
                    "Corrupt WAV container: unknown-size data chunk conflicts with RIFF size"
                )
            chunk_size = total_len - payload_start
            payload_end = total_len
        else:
            chunk_size = raw_chunk_size
            payload_end = payload_start + raw_chunk_size
            if payload_end > riff_end:
                raise ValueError(
                    f"Truncated WAV chunk {chunk_id!r}: declares {raw_chunk_size} bytes, only {riff_end - payload_start} remain"
                )

        if chunk_id == b"fmt ":
            if seen_fmt:
                raise ValueError("Corrupt WAV audio: duplicate fmt chunk")
            if chunk_size < 16:
                raise ValueError(f"Invalid WAV fmt chunk size: {chunk_size}")
            (
                audio_format,
                nchannels,
                sample_rate,
                _byte_rate,
                block_align,
                bits_per_sample,
            ) = struct.unpack_from("<HHIIHH", wav_bytes, payload_start)
            valid_bits_per_sample = 0
            if audio_format == WAV_FORMAT_PCM:
                pass
            elif audio_format == WAV_FORMAT_EXTENSIBLE:
                if chunk_size < 40:
                    raise ValueError(
                        f"Invalid WAV extensible fmt chunk size: {chunk_size}"
                    )
                (cb_size, valid_bits_per_sample, _channel_mask) = struct.unpack_from(
                    "<HHI", wav_bytes, payload_start + 16
                )
                if cb_size < 22 or (18 + cb_size) > chunk_size:
                    raise ValueError(f"Invalid WAV extensible fmt cbSize: {cb_size}")
                subformat = bytes(wav_bytes[payload_start + 24 : payload_start + 40])
                if subformat != KSDATAFORMAT_SUBTYPE_PCM:
                    raise ValueError("Unsupported WAV extensible SubFormat GUID")
            else:
                raise ValueError(f"Unsupported WAV audio format tag: {audio_format}")

            if nchannels < 1:
                raise ValueError(f"Unsupported channel count: {nchannels}")
            if sample_rate < 1:
                raise ValueError(f"Unsupported sample rate: {sample_rate}")
            if bits_per_sample not in (8, 16, 24, 32):
                raise ValueError(f"Unsupported WAV bits per sample: {bits_per_sample}")
            if (
                audio_format == WAV_FORMAT_EXTENSIBLE
                and valid_bits_per_sample > bits_per_sample
            ):
                raise ValueError(
                    f"Invalid WAV extensible valid bits per sample: {valid_bits_per_sample} exceeds {bits_per_sample}"
                )
            sampwidth = bits_per_sample // 8
            frame_size = nchannels * sampwidth
            if frame_size <= 0 or frame_size > 0xFFFF or block_align != frame_size:
                raise ValueError(
                    f"Invalid WAV block align: {block_align} (expected {frame_size})"
                )
            seen_fmt = True
        elif is_data_chunk:
            if not seen_fmt:
                raise ValueError("Corrupt WAV audio: data chunk precedes fmt chunk")
            if seen_data:
                raise ValueError("Corrupt WAV audio: duplicate data chunk")
            if chunk_size == 0:
                raise ValueError("Empty WAV audio: zero audio frames")
            if chunk_size % frame_size != 0:
                raise ValueError(
                    f"Corrupt WAV audio: data size {chunk_size} is not aligned to frame size {frame_size}"
                )
            nframes = chunk_size // frame_size
            if nframes <= 0:
                raise ValueError("Empty WAV audio: zero audio frames")
            duration_s = nframes / float(sample_rate)
            if duration_s <= 0.0:
                raise ValueError("Empty WAV audio")
            if max_duration_seconds > 0.0 and duration_s > max_duration_seconds:
                raise ValueError(
                    f"Audio duration {duration_s:.1f}s exceeds limit ({max_duration_seconds:.0f}s)"
                )
            seen_data = True
            data_start = payload_start
            data_end = payload_end

        offset = payload_end
        if (
            not (is_data_chunk and raw_chunk_size == WAV_UNKNOWN_CHUNK_SIZE)
            and (raw_chunk_size & 1) == 1
            and offset < riff_end
        ):
            offset += 1

    if not seen_fmt or not seen_data:
        raise ValueError("Invalid WAV audio: missing fmt or data chunk")

    return {
        "nchannels": nchannels,
        "sampwidth": sampwidth,
        "framerate": sample_rate,
        "nframes": nframes,
        "duration_s": duration_s,
        "data_start": data_start,
        "data_end": data_end,
    }


def decode_wav_to_mono_float32(
    wav_bytes: bytes,
    *,
    target_sample_rate: int = 16000,
) -> Tuple[Any, int, float]:
    """Decode RIFF/WAVE bytes into mono float32 samples resampled to target_sample_rate.

    Uses numpy when installed (inside engine venvs) and falls back cleanly to
    pure Python stdlib arrays so validation and tests work without third-party
    packages. Returns (samples_float32, sample_rate, duration_seconds).
    """
    meta = validate_wav_bytes(
        wav_bytes,
        max_bytes=MAX_AUDIO_REQUEST_BYTES,
        max_duration_seconds=MAX_AUDIO_DURATION_SECONDS,
    )
    nchannels = int(meta["nchannels"])
    sampwidth = int(meta["sampwidth"])
    framerate = int(meta["framerate"])
    nframes = int(meta["nframes"])
    duration_s = float(meta["duration_s"])
    raw = bytes(wav_bytes[int(meta["data_start"]) : int(meta["data_end"])])
    expected_bytes = nframes * nchannels * sampwidth
    if len(raw) != expected_bytes:
        raise ValueError(
            f"Truncated WAV audio: expected {expected_bytes} PCM bytes, got {len(raw)}"
        )

    try:
        import numpy as np
    except ImportError:
        np = None  # type: ignore[assignment]

    if np is not None:
        if sampwidth == 2:
            arr = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
        elif sampwidth == 1:
            arr = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
        elif sampwidth == 3:
            u8 = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3)
            i32 = (
                u8[:, 0].astype(np.int32)
                | (u8[:, 1].astype(np.int32) << 8)
                | (u8[:, 2].view(np.int8).astype(np.int32) << 16)
            )
            arr = i32.astype(np.float32) / 8388608.0
        elif sampwidth == 4:
            arr = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
        else:
            raise ValueError(f"Unsupported WAV sample width: {sampwidth} bytes")

        if arr.size == 0 or arr.size % nchannels != 0:
            raise ValueError("Corrupt WAV audio: decoded sample count is not channel-aligned")
        if nchannels > 1:
            arr = arr.reshape(-1, nchannels).mean(axis=1)

        arr = np.clip(arr, -1.0, 1.0).astype(np.float32, copy=False)

        if target_sample_rate > 0 and framerate != target_sample_rate and arr.size > 1:
            out_len = max(1, int(round(arr.size * (float(target_sample_rate) / float(framerate)))))
            src_x = np.linspace(0.0, float(arr.size - 1), num=arr.size, dtype=np.float64)
            dst_x = np.linspace(0.0, float(arr.size - 1), num=out_len, dtype=np.float64)
            arr = np.interp(dst_x, src_x, arr).astype(np.float32)
            framerate = target_sample_rate

        return arr, framerate, duration_s

    if sampwidth == 2:
        count = len(raw) // 2
        vals = [s / 32768.0 for s in struct.unpack(f"<{count}h", raw)]
    elif sampwidth == 1:
        vals = [(b - 128.0) / 128.0 for b in raw]
    elif sampwidth == 3:
        vals = [
            int.from_bytes(raw[i : i + 3], "little", signed=True) / 8388608.0
            for i in range(0, len(raw), 3)
        ]
    elif sampwidth == 4:
        count = len(raw) // 4
        vals = [s / 2147483648.0 for s in struct.unpack(f"<{count}i", raw)]
    else:
        raise ValueError(f"Unsupported WAV sample width: {sampwidth} bytes")

    if not vals or len(vals) % nchannels != 0:
        raise ValueError("Corrupt WAV audio: decoded sample count is not channel-aligned")
    if nchannels > 1:
        vals = [
            sum(vals[i : i + nchannels]) / float(nchannels)
            for i in range(0, len(vals), nchannels)
        ]

    vals = [max(-1.0, min(1.0, float(v))) for v in vals]
    if target_sample_rate > 0 and framerate != target_sample_rate and len(vals) > 1:
        out_len = max(1, int(round(len(vals) * (float(target_sample_rate) / float(framerate)))))
        scale = float(len(vals) - 1) / float(max(1, out_len - 1))
        resampled = []
        for idx in range(out_len):
            pos = idx * scale
            lo = int(pos)
            hi = min(len(vals) - 1, lo + 1)
            frac = pos - lo
            resampled.append(vals[lo] * (1.0 - frac) + vals[hi] * frac)
        vals = resampled
        framerate = target_sample_rate
    return vals, framerate, duration_s


def float32_to_pcm16_bytes(samples: Any) -> bytes:
    """Convert a 1-D float sequence/numpy array in [-1, 1] into mono PCM16 LE bytes."""
    try:
        import numpy as np
    except ImportError:
        np = None  # type: ignore[assignment]

    if np is not None:
        arr = np.asarray(samples, dtype=np.float32).reshape(-1)
        if arr.size == 0:
            return b""
        arr = np.nan_to_num(arr, nan=0.0, posinf=1.0, neginf=-1.0)
        clipped = np.clip(arr, -1.0, 1.0)
        pcm16 = np.round(clipped * 32767.0).astype("<i2")
        return pcm16.tobytes()

    import math

    out = bytearray()
    for s in samples:
        val = float(s)
        if math.isnan(val):
            val = 0.0
        elif val > 1.0:
            val = 1.0
        elif val < -1.0:
            val = -1.0
        out.extend(struct.pack("<h", int(round(val * 32767.0))))
    return bytes(out)


def encode_pcm16_wav(pcm16_bytes: bytes, sample_rate: int) -> bytes:
    """Wrap mono 16-bit PCM little-endian bytes in a standard RIFF/WAVE header."""
    if len(pcm16_bytes) % 2 != 0:
        raise ValueError("PCM16 audio byte length must be even")
    if int(sample_rate) <= 0:
        raise ValueError("sample_rate must be positive")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm16_bytes)
    return buf.getvalue()


def encode_float32_wav(samples: Any, sample_rate: int) -> Tuple[bytes, int]:
    """Encode float32 audio samples into mono 16-bit WAV bytes and return (wav_bytes, duration_ms)."""
    pcm = float32_to_pcm16_bytes(samples)
    num_samples = len(pcm) // 2
    duration_ms = int(round((num_samples / float(max(1, sample_rate))) * 1000.0))
    return encode_pcm16_wav(pcm, sample_rate), duration_ms


def validate_tts_request(payload: Dict[str, Any]) -> Tuple[str, str, float, str, bool]:
    """Validate common TTS synthesis JSON fields and return (text, voice, speed, instruct, stream)."""
    text = payload.get("text")
    if not isinstance(text, str) or not text.strip():
        raise ValueError("text is required")
    if len(text) > MAX_TTS_TEXT_CHARS:
        raise ValueError(f"text exceeds maximum length ({MAX_TTS_TEXT_CHARS} chars)")

    voice = payload.get("voice")
    voice_str = voice.strip() if isinstance(voice, str) else ""

    raw_speed = payload.get("speed", 1.0)
    if isinstance(raw_speed, bool) or not isinstance(raw_speed, (int, float)):
        raise ValueError("speed must be a number")
    speed = float(raw_speed)
    if speed < 0.5 or speed > 2.0:
        raise ValueError("speed must be between 0.5 and 2.0")

    raw_instruct = payload.get("instruct")
    instruct = raw_instruct.strip() if isinstance(raw_instruct, str) else ""
    if len(instruct) > MAX_TTS_INSTRUCT_CHARS:
        raise ValueError(f"instruct exceeds maximum length ({MAX_TTS_INSTRUCT_CHARS} chars)")

    stream = bool(payload.get("stream", False))
    return text, voice_str, speed, instruct, stream


def parse_asr_request(
    content_type: str,
    raw_body: bytes,
    query_params: Dict[str, str],
) -> Tuple[bytes, str, str]:
    """Parse POST /v1/asr/transcribe accepting either raw WAV bytes or JSON payload."""
    ct = (content_type or "").split(";", 1)[0].strip().lower()
    if ct == "application/json":
        try:
            obj = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError(f"invalid JSON body: {exc}") from exc
        if not isinstance(obj, dict):
            raise ValueError("JSON body must be an object")
        b64 = obj.get("audio_wav_base64")
        if not isinstance(b64, str) or not b64.strip():
            raise ValueError("audio_wav_base64 is required")
        try:
            wav_bytes = base64.b64decode(b64, validate=True)
        except Exception as exc:
            raise ValueError(f"invalid base64 WAV payload: {exc}") from exc
        if len(wav_bytes) > MAX_AUDIO_REQUEST_BYTES:
            raise ValueError("decoded WAV exceeds maximum size limit")
        model = str(obj.get("model") or query_params.get("model") or "").strip()
        language = str(obj.get("language") or query_params.get("language") or "auto").strip()
        return wav_bytes, model, language

    if len(raw_body) > MAX_AUDIO_REQUEST_BYTES:
        raise ValueError("WAV payload exceeds maximum size limit")
    model = str(query_params.get("model") or "").strip()
    language = str(query_params.get("language") or "auto").strip()
    return raw_body, model, language


class LoopbackAudioServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        bearer_token: str,
        backend: Any,
        *,
        idle_seconds: float = 0.0,
    ) -> None:
        self.bearer_token = bearer_token
        self.backend = backend
        self.idle_seconds = max(0.0, float(idle_seconds))
        self._last_activity = time.monotonic()
        self._activity_lock = threading.Lock()
        self._active_requests = 0
        self._work_requests_lock = threading.Lock()
        self._active_work_requests = 0
        self._unclassified_requests: set[int] = set()
        super().__init__(("127.0.0.1", 0), _AudioRequestHandler)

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

    def touch(self) -> None:
        with self._activity_lock:
            self._last_activity = time.monotonic()

    def begin_request(self) -> None:
        with self._activity_lock:
            self._active_requests += 1
            self._last_activity = time.monotonic()

    def end_request(self) -> None:
        with self._activity_lock:
            self._active_requests = max(0, self._active_requests - 1)
            self._last_activity = time.monotonic()

    def start_idle_watchdog(self) -> Optional[threading.Thread]:
        if self.idle_seconds <= 0.0:
            return None

        def _watch() -> None:
            while True:
                time.sleep(min(2.0, max(0.25, self.idle_seconds / 4.0)))
                with self._activity_lock:
                    idle_for = time.monotonic() - self._last_activity
                    active = self._active_requests
                if active == 0 and idle_for >= self.idle_seconds:
                    try:
                        self.backend.unload()
                    except Exception:
                        pass
                    self.shutdown()
                    return

        thread = threading.Thread(target=_watch, name="audio-idle-watchdog", daemon=True)
        thread.start()
        return thread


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


class _AudioRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # Never log user speech transcripts, prompts, or bearer tokens.
        return

    def _valid_loopback_host(self) -> bool:
        raw_host = self.headers.get("Host")
        if raw_host is None or raw_host == "":
            return True
        return _is_loopback_host(raw_host)

    def _authorized(self) -> bool:
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return False
        provided = header[7:].strip()
        expected = self.server.bearer_token  # type: ignore[attr-defined]
        return bool(provided) and hmac.compare_digest(provided, expected)

    def _make_cancel_check(self) -> Callable[[], bool]:
        allow_eof = _should_abort_on_eof(self.headers, self.request_version)
        sock_lock = threading.Lock()
        disconnected = False

        def _check() -> bool:
            nonlocal disconnected
            with sock_lock:
                if disconnected:
                    return True
            if is_client_socket_disconnected(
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
        data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
            return

    def _read_bounded_body(self, limit: int) -> bytes:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return b""
        try:
            length = int(raw_len.strip())
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header") from exc
        if length < 0 or length > limit:
            raise ValueError(f"Request body exceeds limit ({limit} bytes)")
        if length == 0:
            return b""
        return self.rfile.read(length)

    def do_GET(self) -> None:  # noqa: N802
        srv: LoopbackAudioServer = self.server  # type: ignore[assignment]
        srv.mark_request_classified(self.connection)
        if not self._valid_loopback_host():
            self._send_json(403, {"error": "invalid Host header", "code": "FORBIDDEN_HOST"})
            return
        if not self._authorized():
            self._send_json(401, {"error": "unauthorized", "code": "UNAUTHORIZED"})
            return
        srv.begin_request()
        try:
            parsed = urllib.parse.urlparse(self.path)
            qs = {k: v[-1] for k, v in urllib.parse.parse_qs(parsed.query).items() if v}
            if parsed.path == "/health":
                active_before = srv.active_work_requests()
                payload = dict(srv.backend.health())
                active_after = srv.active_work_requests()
                raw_backend_active = payload.get("active_requests", 0)
                if isinstance(raw_backend_active, int) and not isinstance(raw_backend_active, bool) and raw_backend_active >= 0:
                    backend_active = raw_backend_active
                else:
                    backend_active = 0
                payload["active_requests"] = max(active_before, active_after, backend_active)
                self._send_json(200, payload)
                return
            if parsed.path == "/v1/tts/voices":
                model = qs.get("model", "")
                self._send_json(200, srv.backend.list_voices(model))
                return
            self._send_json(404, {"error": "not found", "code": "NOT_FOUND"})
        except (ClientDisconnectedError, BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
            return
        except ValueError as exc:
            self._send_json(400, {"error": str(exc), "code": "INVALID_REQUEST"})
        except Exception as exc:
            self._send_json(500, {"error": str(exc), "code": "INTERNAL_ERROR"})
        finally:
            srv.end_request()

    def do_POST(self) -> None:  # noqa: N802
        srv: LoopbackAudioServer = self.server  # type: ignore[assignment]
        srv.begin_work_request(self.connection)
        srv.begin_request()
        try:
            if not self._valid_loopback_host():
                self._send_json(403, {"error": "invalid Host header", "code": "FORBIDDEN_HOST"})
                return
            if not self._authorized():
                self._send_json(401, {"error": "unauthorized", "code": "UNAUTHORIZED"})
                return
            parsed = urllib.parse.urlparse(self.path)
            qs = {k: v[-1] for k, v in urllib.parse.parse_qs(parsed.query).items() if v}

            if parsed.path == "/v1/load":
                raw_body = self._read_bounded_body(65536)
                model = qs.get("model", "").strip()
                if raw_body:
                    try:
                        obj = json.loads(raw_body.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                        raise ValueError(f"invalid JSON body: {exc}") from exc
                    if not isinstance(obj, dict):
                        raise ValueError("JSON body must be an object")
                    model = str(obj.get("model") or model).strip()
                if not model:
                    raise ValueError("model is required")
                cancel_check = self._make_cancel_check()
                if cancel_check():
                    raise ClientDisconnectedError("client disconnected before model load")
                load_fn = getattr(srv.backend, "load_model", None)
                if load_fn is None:
                    raise ValueError("backend does not support explicit load")
                res = load_fn(model)
                self._send_json(200, res)
                return

            if parsed.path == "/v1/unload":
                raw_body = self._read_bounded_body(65536)
                model = qs.get("model", "").strip()
                if raw_body:
                    try:
                        obj = json.loads(raw_body.decode("utf-8"))
                        if isinstance(obj, dict) and obj.get("model"):
                            model = str(obj.get("model")).strip()
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        pass
                if model:
                    try:
                        srv.backend.unload(model=model)
                    except TypeError:
                        srv.backend.unload()
                else:
                    srv.backend.unload()
                self._send_json(200, {"ok": True, "model": model})
                return

            if parsed.path == "/v1/asr/transcribe":
                raw_body = self._read_bounded_body(MAX_JSON_BODY_BYTES)
                wav_bytes, model, language = parse_asr_request(
                    self.headers.get("Content-Type", ""),
                    raw_body,
                    qs,
                )
                cancel_check = self._make_cancel_check()
                if cancel_check():
                    raise ClientDisconnectedError("client disconnected before ASR transcription")
                asr_kwargs: Dict[str, Any] = {
                    "model": model,
                    "language": language,
                }
                if _accepts_kwarg(srv.backend.transcribe, "cancel_check"):
                    asr_kwargs["cancel_check"] = cancel_check
                result = srv.backend.transcribe(wav_bytes, **asr_kwargs)
                if cancel_check():
                    raise ClientDisconnectedError("client disconnected before ASR response write")
                self._send_json(200, result)
                return

            if parsed.path == "/v1/tts/synthesize":
                raw_body = self._read_bounded_body(1024 * 1024)
                try:
                    payload = json.loads(raw_body.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    raise ValueError(f"invalid JSON body: {exc}") from exc
                if not isinstance(payload, dict):
                    raise ValueError("JSON body must be an object")
                text, voice, speed, instruct, stream = validate_tts_request(payload)
                model = str(payload.get("model") or qs.get("model") or "").strip()
                language = str(payload.get("language") or "auto").strip()
                cancel_check = self._make_cancel_check()

                if stream:
                    stream_kwargs: Dict[str, Any] = {
                        "text": text,
                        "model": model,
                        "voice": voice,
                        "speed": speed,
                        "instruct": instruct,
                        "language": language,
                    }
                    if _accepts_kwarg(srv.backend.synthesize_stream, "cancel_check"):
                        stream_kwargs["cancel_check"] = cancel_check
                    self._handle_tts_stream(
                        srv.backend.synthesize_stream(**stream_kwargs),
                        cancel_check=cancel_check,
                    )
                    return

                wav_kwargs: Dict[str, Any] = {
                    "text": text,
                    "model": model,
                    "voice": voice,
                    "speed": speed,
                    "instruct": instruct,
                    "language": language,
                }
                if _accepts_kwarg(srv.backend.synthesize_wav, "cancel_check"):
                    wav_kwargs["cancel_check"] = cancel_check
                synth = srv.backend.synthesize_wav(**wav_kwargs)
                if cancel_check():
                    raise ClientDisconnectedError("client disconnected before TTS WAV write")
                wav_bytes: bytes = synth["wav_bytes"]
                try:
                    validate_wav_bytes(wav_bytes, max_bytes=0, max_duration_seconds=0.0)
                except ValueError as exc:
                    self._send_json(
                        500,
                        {
                            "error": f"TTS synthesis produced empty or invalid WAV audio: {exc}",
                            "code": "EMPTY_AUDIO",
                        },
                    )
                    return
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav_bytes)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.send_header("X-Audio-Sample-Rate", str(synth["sample_rate"]))
                self.send_header("X-Audio-Duration-Ms", str(synth["duration_ms"]))
                self.send_header("X-Audio-Latency-Ms", str(synth["latency_ms"]))
                self.send_header("X-First-Chunk-Ms", str(synth.get("first_chunk_ms", synth["latency_ms"])))
                self.send_header("X-Audio-Model", str(synth["model"]))
                self.send_header("X-Audio-Voice", str(synth["voice"]))
                self.send_header("X-Audio-Provider", str(synth["provider"]))
                self.send_header("X-Effective-Device", str(synth["effective_device"]))
                if synth.get("fallback_reason"):
                    self.send_header("X-Fallback-Reason", str(synth["fallback_reason"]))
                self.end_headers()
                self.wfile.write(wav_bytes)
                self.wfile.flush()
                return

            self._send_json(404, {"error": "not found", "code": "NOT_FOUND"})
        except (ClientDisconnectedError, BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
            return
        except ValueError as exc:
            self._send_json(400, {"error": str(exc), "code": "INVALID_REQUEST"})
        except FileNotFoundError as exc:
            self._send_json(404, {"error": str(exc), "code": "MODEL_FILES_MISSING"})
        except RuntimeError as exc:
            self._send_json(503, {"error": str(exc), "code": "ENGINE_ERROR"})
        except Exception as exc:
            self._send_json(500, {"error": str(exc), "code": "INTERNAL_ERROR"})
        finally:
            srv.end_work_request()
            srv.end_request()

    def _handle_tts_stream(
        self,
        stream_iter: Iterable[Tuple[Dict[str, Any], bytes]],
        *,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> None:
        headers_sent = False
        closed_iter = False

        def _close_stream_iter() -> None:
            nonlocal closed_iter
            if closed_iter:
                return
            closed_iter = True
            close_fn = getattr(stream_iter, "close", None)
            if callable(close_fn):
                try:
                    close_fn()
                except Exception:
                    pass

        try:
            pending = b""
            total_pcm_bytes = 0
            first_meta: Optional[Dict[str, Any]] = None
            for meta, pcm_chunk in stream_iter:
                if cancel_check is not None and cancel_check():
                    self.close_connection = True
                    return
                if first_meta is None:
                    first_meta = meta
                if not pcm_chunk:
                    continue
                chunk_bytes = (pending + bytes(pcm_chunk)) if pending else bytes(pcm_chunk)
                pending = b""
                if len(chunk_bytes) % 2 == 1:
                    pending = chunk_bytes[-1:]
                    chunk_bytes = chunk_bytes[:-1]
                if not chunk_bytes:
                    continue
                if not headers_sent:
                    hdr_meta = first_meta if first_meta is not None else meta
                    self.send_response(200)
                    self.send_header("Content-Type", "audio/pcm")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Connection", "close")
                    self.send_header("X-Audio-Sample-Rate", str(hdr_meta["sample_rate"]))
                    self.send_header("X-First-Chunk-Ms", str(hdr_meta.get("first_chunk_ms", 0)))
                    self.send_header("X-Audio-Model", str(hdr_meta["model"]))
                    self.send_header("X-Audio-Voice", str(hdr_meta["voice"]))
                    self.send_header("X-Audio-Provider", str(hdr_meta["provider"]))
                    self.send_header("X-Effective-Device", str(hdr_meta["effective_device"]))
                    if hdr_meta.get("fallback_reason"):
                        self.send_header("X-Fallback-Reason", str(hdr_meta["fallback_reason"]))
                    self.end_headers()
                    headers_sent = True
                total_pcm_bytes += len(chunk_bytes)
                self.wfile.write(f"{len(chunk_bytes):x}\r\n".encode("ascii"))
                self.wfile.write(chunk_bytes)
                self.wfile.write(b"\r\n")
                self.wfile.flush()
            _close_stream_iter()
            if pending:
                if headers_sent:
                    # Drop connection without terminal 0\r\n\r\n chunk so clients detect truncated PCM16 EOF.
                    self.close_connection = True
                    return
                self._send_json(
                    500,
                    {
                        "error": "TTS synthesis ended on an odd PCM16 byte count",
                        "code": "TRUNCATED_AUDIO",
                    },
                )
                return
            if headers_sent and total_pcm_bytes > 0:
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            else:
                self._send_json(500, {"error": "TTS synthesis produced empty audio", "code": "EMPTY_AUDIO"})
        except (ClientDisconnectedError, BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
            return
        except Exception:
            if headers_sent:
                # Never write an error JSON body after HTTP 200 chunked headers are on the wire.
                self.close_connection = True
                return
            raise
        finally:
            _close_stream_iter()


def emit_ready_line(payload: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def normalize_pcm_duration_ms(num_bytes: int, sample_rate: int) -> int:
    samples = num_bytes // 2
    return int(round((samples / float(max(1, sample_rate))) * 1000.0))


def is_wav_non_silent(wav_bytes: bytes) -> Tuple[bool, float, int]:
    """Utility helper returning (non_silent, rms, duration_ms) for WAV bytes."""
    import math

    samples, _sr, duration_s = decode_wav_to_mono_float32(
        wav_bytes, target_sample_rate=0
    )
    vals = [float(x) for x in samples]
    if not vals:
        return False, 0.0, 0
    mean_sq = sum(v * v for v in vals) / float(len(vals))
    rms = math.sqrt(mean_sq)
    duration_ms = int(round(duration_s * 1000.0))
    return rms > 1e-4, rms, duration_ms
