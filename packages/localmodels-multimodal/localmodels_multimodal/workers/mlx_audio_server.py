"""Loopback MLX Audio voice server for Qwen3-ASR 1.7B (8-bit) and Qwen3-TTS CustomVoice (8-bit)."""

from __future__ import annotations

import argparse
import os
import platform
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

from ..catalog_audio import (
    MODEL_ID_QWEN3_ASR_8BIT,
    MODEL_ID_QWEN3_TTS_CUSTOMVOICE,
    QWEN3_TTS_CUSTOM_VOICES,
    resolve_qwen3_tts_speaker,
)
from ..state import assert_no_symlink_in_tree
from ._audio_http import (
    ClientDisconnectedError,
    LoopbackAudioServer,
    decode_wav_to_mono_float32,
    emit_ready_line,
    encode_float32_wav,
    enforce_offline_env,
    float32_to_pcm16_bytes,
    load_bearer_token,
)

_LANG_CODE_TO_QWEN_NAME: Dict[str, str] = {
    "zh": "Chinese",
    "en": "English",
    "ja": "Japanese",
    "ko": "Korean",
    "de": "German",
    "fr": "French",
    "es": "Spanish",
    "it": "Italian",
    "pt": "Portuguese",
    "ru": "Russian",
    "yue": "Chinese",
}


def _map_qwen_language(raw: str, *, for_tts: bool = False) -> Optional[str]:
    cleaned = (raw or "").strip().lower()
    if not cleaned or cleaned == "auto":
        return "auto" if for_tts else None
    primary = cleaned.split("-", 1)[0].split("_", 1)[0]
    mapped = _LANG_CODE_TO_QWEN_NAME.get(primary)
    if mapped:
        return mapped
    return "auto" if for_tts else None


_QWEN_NAME_TO_LANG_CODE: Dict[str, str] = {
    "chinese": "zh",
    "mandarin": "zh",
    "cantonese": "yue",
    "english": "en",
    "japanese": "ja",
    "korean": "ko",
    "german": "de",
    "french": "fr",
    "spanish": "es",
    "italian": "it",
    "portuguese": "pt",
    "russian": "ru",
}


def _normalize_detected_language(raw: Any) -> str:
    if isinstance(raw, (list, tuple)):
        raw = next((item for item in raw if item), "")
    cleaned = str(raw or "").strip()
    if not cleaned:
        return ""
    lower = cleaned.lower()
    if lower in _QWEN_NAME_TO_LANG_CODE:
        return _QWEN_NAME_TO_LANG_CODE[lower]
    if lower in _LANG_CODE_TO_QWEN_NAME:
        return lower
    return lower


def _mlx_memory_stats() -> Dict[str, int]:
    try:
        import mlx.core as mx

        active = int(mx.get_active_memory()) if hasattr(mx, "get_active_memory") else 0
        peak = int(mx.get_peak_memory()) if hasattr(mx, "get_peak_memory") else 0
        return {"metal_active_bytes": active, "metal_peak_bytes": peak}
    except Exception:
        return {}


def _clear_mlx_cache() -> None:
    try:
        import mlx.core as mx

        if hasattr(mx, "clear_cache"):
            mx.clear_cache()
        elif hasattr(mx, "metal") and hasattr(mx.metal, "clear_cache"):
            mx.metal.clear_cache()
    except Exception:
        pass


def _to_numpy_audio(audio_obj: Any) -> Any:
    import numpy as np

    if audio_obj is None:
        return np.zeros((0,), dtype=np.float32)
    try:
        return np.asarray(audio_obj, dtype=np.float32).reshape(-1)
    except Exception:
        if hasattr(audio_obj, "tolist"):
            return np.asarray(audio_obj.tolist(), dtype=np.float32).reshape(-1)
        raise


def _apply_linear_speed(samples: Any, speed: float) -> Any:
    """Lightweight fallback tempo adjustment when speed != 1.0."""
    import numpy as np

    if abs(speed - 1.0) < 1e-3 or samples.size <= 1:
        return samples
    out_len = max(1, int(round(samples.size / float(speed))))
    src_x = np.linspace(0.0, float(samples.size - 1), num=samples.size, dtype=np.float64)
    dst_x = np.linspace(0.0, float(samples.size - 1), num=out_len, dtype=np.float64)
    return np.interp(dst_x, src_x, samples).astype(np.float32)


class MlxAudioBackend:
    """Apple Silicon Metal MLX Audio inference backend with single-resident memory hygiene."""

    def __init__(
        self,
        *,
        asr_dir: Optional[Path] = None,
        tts_dir: Optional[Path] = None,
    ) -> None:
        self._asr_dir = asr_dir
        self._tts_dir = tts_dir
        self._lock = threading.RLock()
        self._state_lock = threading.Lock()
        self._active_requests_lock = threading.Lock()
        self._active_requests = 0
        self._asr_model: Any = None
        self._tts_model: Any = None
        self._active_model = ""

    def _begin_active_request(self) -> None:
        with self._active_requests_lock:
            self._active_requests += 1

    def _end_active_request(self) -> None:
        with self._active_requests_lock:
            self._active_requests = max(0, self._active_requests - 1)

    def active_requests(self) -> int:
        with self._active_requests_lock:
            return self._active_requests

    def health(self) -> Dict[str, Any]:
        active_before = self.active_requests()
        with self._state_lock:
            loaded_models: List[str] = []
            if self._asr_model is not None:
                loaded_models.append(MODEL_ID_QWEN3_ASR_8BIT)
            if self._tts_model is not None:
                loaded_models.append(MODEL_ID_QWEN3_TTS_CUSTOMVOICE)
            active_model = self._active_model
        active_after = self.active_requests()
        active_count = max(active_before, active_after)
        out: Dict[str, Any] = {
            "ok": True,
            "engine": "mlx-audio",
            "active_model": active_model,
            "loaded_models": loaded_models,
            "active_requests": active_count,
            "provider": "metal",
            "effective_device": "metal",
            "pid": os.getpid(),
        }
        if loaded_models and active_count == 0:
            out.update(_mlx_memory_stats())
        return out

    def load_model(self, model: str) -> Dict[str, Any]:
        self._begin_active_request()
        try:
            target = (model or "").strip()
            if target == MODEL_ID_QWEN3_ASR_8BIT:
                self._ensure_asr()
                return {
                    "ok": True,
                    "model": MODEL_ID_QWEN3_ASR_8BIT,
                    "provider": "metal",
                    "effective_device": "metal",
                    "fallback_reason": "",
                }
            if target == MODEL_ID_QWEN3_TTS_CUSTOMVOICE:
                self._ensure_tts()
                return {
                    "ok": True,
                    "model": MODEL_ID_QWEN3_TTS_CUSTOMVOICE,
                    "provider": "metal",
                    "effective_device": "metal",
                    "fallback_reason": "",
                }
            raise ValueError(f"Unsupported MLX Audio model: {model}")
        finally:
            self._end_active_request()

    def unload(self, model: str = "") -> None:
        self._begin_active_request()
        try:
            target = (model or "").strip()
            with self._lock:
                if target == MODEL_ID_QWEN3_ASR_8BIT:
                    with self._state_lock:
                        self._asr_model = None
                        if self._active_model == MODEL_ID_QWEN3_ASR_8BIT:
                            self._active_model = MODEL_ID_QWEN3_TTS_CUSTOMVOICE if self._tts_model is not None else ""
                    _clear_mlx_cache()
                    return
                if target == MODEL_ID_QWEN3_TTS_CUSTOMVOICE:
                    with self._state_lock:
                        self._tts_model = None
                        if self._active_model == MODEL_ID_QWEN3_TTS_CUSTOMVOICE:
                            self._active_model = MODEL_ID_QWEN3_ASR_8BIT if self._asr_model is not None else ""
                    _clear_mlx_cache()
                    return
                if target:
                    raise ValueError(f"Unsupported MLX Audio model: {model}")
                with self._state_lock:
                    self._asr_model = None
                    self._tts_model = None
                    self._active_model = ""
                _clear_mlx_cache()
        finally:
            self._end_active_request()

    def list_voices(self, model: str = "") -> Dict[str, Any]:
        if model and model != MODEL_ID_QWEN3_TTS_CUSTOMVOICE:
            raise ValueError(f"Unsupported MLX Audio TTS model: {model}")
        voices = [
            {
                "id": str(v["id"]),
                "name": str(v["name"]),
                "language": str(v["language"]),
                "gender": str(v["gender"]),
                "is_clone": False,
            }
            for v in QWEN3_TTS_CUSTOM_VOICES
        ]
        return {"model": MODEL_ID_QWEN3_TTS_CUSTOMVOICE, "voices": voices}

    def _ensure_asr(self) -> Any:
        with self._lock:
            if self._asr_model is not None:
                return self._asr_model
            if self._asr_dir is None or not self._asr_dir.is_dir():
                raise FileNotFoundError(f"Qwen3-ASR 1.7B model directory not found: {self._asr_dir}")
            try:
                assert_no_symlink_in_tree(self._asr_dir, self._asr_dir.parent)
            except ValueError as exc:
                raise FileNotFoundError(f"Unsafe Qwen3-ASR model path: {exc}") from exc
            # Release TTS weights before loading 1.7B ASR on constrained 24 GiB Macs.
            if self._tts_model is not None:
                with self._state_lock:
                    self._tts_model = None
                    if self._active_model == MODEL_ID_QWEN3_TTS_CUSTOMVOICE:
                        self._active_model = ""
                _clear_mlx_cache()
            from mlx_audio.stt import load as stt_load

            loaded = stt_load(str(self._asr_dir))
            with self._state_lock:
                self._asr_model = loaded
                self._active_model = MODEL_ID_QWEN3_ASR_8BIT
            return loaded

    def _ensure_tts(self) -> Any:
        with self._lock:
            if self._tts_model is not None:
                return self._tts_model
            if self._tts_dir is None or not self._tts_dir.is_dir():
                raise FileNotFoundError(f"Qwen3-TTS CustomVoice model directory not found: {self._tts_dir}")
            try:
                assert_no_symlink_in_tree(self._tts_dir, self._tts_dir.parent)
            except ValueError as exc:
                raise FileNotFoundError(f"Unsafe Qwen3-TTS model path: {exc}") from exc
            # Release 1.7B ASR weights before loading TTS on constrained 24 GiB Macs.
            if self._asr_model is not None:
                with self._state_lock:
                    self._asr_model = None
                    if self._active_model == MODEL_ID_QWEN3_ASR_8BIT:
                        self._active_model = ""
                _clear_mlx_cache()
            from mlx_audio.tts import load as tts_load

            loaded = tts_load(str(self._tts_dir))
            with self._state_lock:
                self._tts_model = loaded
                self._active_model = MODEL_ID_QWEN3_TTS_CUSTOMVOICE
            return loaded

    def transcribe(
        self,
        wav_bytes: bytes,
        *,
        model: str = "",
        language: str = "auto",
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        self._begin_active_request()
        try:
            target_model = model or MODEL_ID_QWEN3_ASR_8BIT
            if target_model != MODEL_ID_QWEN3_ASR_8BIT:
                raise ValueError(f"Unsupported MLX Audio ASR model: {target_model}")
            if cancel_check is not None and cancel_check():
                raise ClientDisconnectedError("client disconnected before ASR transcription")

            started = time.monotonic()
            samples, _sample_rate, duration_s = decode_wav_to_mono_float32(wav_bytes, target_sample_rate=16000)
            qwen_lang = _map_qwen_language(language, for_tts=False)
            with self._lock:
                if cancel_check is not None and cancel_check():
                    raise ClientDisconnectedError("client disconnected while queued for ASR")
                asr = self._ensure_asr()
                if cancel_check is not None and cancel_check():
                    raise ClientDisconnectedError("client disconnected after ASR model load")
                gen_kwargs: Dict[str, Any] = {"verbose": False}
                if qwen_lang is not None:
                    gen_kwargs["language"] = qwen_lang
                result = asr.generate(samples, **gen_kwargs)
            text = str(getattr(result, "text", "") or "").strip()
            detected_lang = _normalize_detected_language(getattr(result, "language", ""))
            latency_ms = int(round((time.monotonic() - started) * 1000.0))
            return {
                "text": text,
                "language": detected_lang or (language if language and language != "auto" else "auto"),
                "duration_ms": int(round(duration_s * 1000.0)),
                "latency_ms": latency_ms,
                "provider": "metal",
                "effective_device": "metal",
                "model": MODEL_ID_QWEN3_ASR_8BIT,
            }
        finally:
            self._end_active_request()

    def synthesize_wav(
        self,
        *,
        text: str,
        model: str = "",
        voice: str = "",
        speed: float = 1.0,
        instruct: str = "",
        language: str = "auto",
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        self._begin_active_request()
        try:
            import numpy as np

            target_model = model or MODEL_ID_QWEN3_TTS_CUSTOMVOICE
            if target_model != MODEL_ID_QWEN3_TTS_CUSTOMVOICE:
                raise ValueError(f"Unsupported MLX Audio TTS model: {target_model}")
            speaker = resolve_qwen3_tts_speaker(voice)
            qwen_lang = _map_qwen_language(language, for_tts=True) or "auto"
            if cancel_check is not None and cancel_check():
                raise ClientDisconnectedError("client disconnected before TTS synthesis")

            started = time.monotonic()
            first_chunk_ms: Optional[int] = None
            chunks: List[Any] = []
            sample_rate = 24000

            with self._lock:
                if cancel_check is not None and cancel_check():
                    raise ClientDisconnectedError("client disconnected while queued for TTS synthesis")
                tts = self._ensure_tts()
                if cancel_check is not None and cancel_check():
                    raise ClientDisconnectedError("client disconnected after TTS model load")
                sample_rate = int(getattr(tts, "sample_rate", 24000) or 24000)
                gen = tts.generate_custom_voice(
                    text=text,
                    speaker=speaker,
                    language=qwen_lang,
                    instruct=instruct or None,
                    verbose=False,
                    stream=False,
                )
                try:
                    it = iter(gen)
                    while True:
                        if cancel_check is not None and cancel_check():
                            raise ClientDisconnectedError("client disconnected during TTS synthesis")
                        try:
                            res = next(it)
                        except StopIteration:
                            break
                        if cancel_check is not None and cancel_check():
                            raise ClientDisconnectedError("client disconnected during TTS synthesis")
                        if first_chunk_ms is None:
                            first_chunk_ms = int(round((time.monotonic() - started) * 1000.0))
                        if getattr(res, "sample_rate", None):
                            sample_rate = int(res.sample_rate)
                        arr = _to_numpy_audio(getattr(res, "audio", None))
                        if arr.size > 0:
                            chunks.append(arr)
                finally:
                    close_fn = getattr(gen, "close", None)
                    if callable(close_fn):
                        try:
                            close_fn()
                        except Exception:
                            pass

            if not chunks:
                raise RuntimeError("Qwen3-TTS produced empty audio")
            combined = np.concatenate(chunks) if len(chunks) > 1 else chunks[0]
            if abs(speed - 1.0) >= 1e-3:
                combined = _apply_linear_speed(combined, speed)
            if combined.size == 0:
                raise RuntimeError("Qwen3-TTS produced empty audio")
            wav_bytes, duration_ms = encode_float32_wav(combined, sample_rate)
            latency_ms = int(round((time.monotonic() - started) * 1000.0))
            return {
                "wav_bytes": wav_bytes,
                "sample_rate": sample_rate,
                "duration_ms": duration_ms,
                "latency_ms": latency_ms,
                "first_chunk_ms": first_chunk_ms if first_chunk_ms is not None else latency_ms,
                "model": MODEL_ID_QWEN3_TTS_CUSTOMVOICE,
                "voice": speaker,
                "provider": "metal",
                "effective_device": "metal",
                "fallback_reason": "",
            }
        finally:
            self._end_active_request()

    def synthesize_stream(
        self,
        *,
        text: str,
        model: str = "",
        voice: str = "",
        speed: float = 1.0,
        instruct: str = "",
        language: str = "auto",
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Iterator[Tuple[Dict[str, Any], bytes]]:
        self._begin_active_request()
        try:
            target_model = model or MODEL_ID_QWEN3_TTS_CUSTOMVOICE
            if target_model != MODEL_ID_QWEN3_TTS_CUSTOMVOICE:
                raise ValueError(f"Unsupported MLX Audio TTS model: {target_model}")
            speaker = resolve_qwen3_tts_speaker(voice)
            qwen_lang = _map_qwen_language(language, for_tts=True) or "auto"
            if cancel_check is not None and cancel_check():
                return

            started = time.monotonic()
            first_chunk_ms: Optional[int] = None

            with self._lock:
                if cancel_check is not None and cancel_check():
                    return
                tts = self._ensure_tts()
                if cancel_check is not None and cancel_check():
                    return
                sample_rate = int(getattr(tts, "sample_rate", 24000) or 24000)
                gen = tts.generate_custom_voice(
                    text=text,
                    speaker=speaker,
                    language=qwen_lang,
                    instruct=instruct or None,
                    verbose=False,
                    stream=True,
                    streaming_interval=1.5,
                )
                try:
                    it = iter(gen)
                    while True:
                        if cancel_check is not None and cancel_check():
                            return
                        try:
                            res = next(it)
                        except StopIteration:
                            break
                        if cancel_check is not None and cancel_check():
                            return
                        if getattr(res, "sample_rate", None):
                            sample_rate = int(res.sample_rate)
                        arr = _to_numpy_audio(getattr(res, "audio", None))
                        if arr.size == 0:
                            continue
                        if abs(speed - 1.0) >= 1e-3:
                            arr = _apply_linear_speed(arr, speed)
                        pcm = float32_to_pcm16_bytes(arr)
                        if not pcm:
                            continue
                        if first_chunk_ms is None:
                            first_chunk_ms = int(round((time.monotonic() - started) * 1000.0))
                        meta = {
                            "sample_rate": sample_rate,
                            "first_chunk_ms": first_chunk_ms,
                            "model": MODEL_ID_QWEN3_TTS_CUSTOMVOICE,
                            "voice": speaker,
                            "provider": "metal",
                            "effective_device": "metal",
                            "fallback_reason": "",
                        }
                        yield meta, pcm
                finally:
                    close_fn = getattr(gen, "close", None)
                    if callable(close_fn):
                        try:
                            close_fn()
                        except Exception:
                            pass
        finally:
            self._end_active_request()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Loopback MLX Audio inference server for Apple Silicon.")
    parser.add_argument("--token-file", default="", help="Owner-only file containing Bearer token.")
    parser.add_argument("--asr-dir", default="", help="Local directory for Qwen3-ASR 1.7B (8-bit) weights.")
    parser.add_argument("--tts-dir", default="", help="Local directory for Qwen3-TTS CustomVoice (8-bit) weights.")
    parser.add_argument("--idle-seconds", type=float, default=600.0, help="Auto-shutdown after idle seconds (0 disables).")
    parser.add_argument("--allow-non-apple-silicon", action="store_true", help="Allow running in tests on non-arm64 hosts.")
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    enforce_offline_env()
    args = build_parser().parse_args(argv)
    if not args.allow_non_apple_silicon and not (sys.platform == "darwin" and platform.machine().lower() in ("arm64", "aarch64")):
        raise SystemExit("mlx_audio_server requires Apple Silicon macOS (darwin/arm64)")

    token_file = args.token_file or os.environ.get("LINGERX_AUDIO_TOKEN_FILE", "")
    token = load_bearer_token(token_file)

    backend = MlxAudioBackend(
        asr_dir=Path(args.asr_dir) if args.asr_dir else None,
        tts_dir=Path(args.tts_dir) if args.tts_dir else None,
    )
    server = LoopbackAudioServer(token, backend, idle_seconds=args.idle_seconds)

    def _shutdown(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    server.start_idle_watchdog()
    host, port = server.server_address[:2]
    emit_ready_line(
        {
            "event": "ready",
            "engine": "mlx-audio",
            "url": f"http://{host}:{port}",
            "pid": os.getpid(),
            "provider": "metal",
            "effective_device": "metal",
        }
    )
    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        backend.unload()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
