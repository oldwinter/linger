"""Loopback Sherpa-ONNX voice server for Kokoro v1.1 TTS and FunASR Nano ASR."""

from __future__ import annotations

import argparse
import os
import queue
import shutil
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

from ..catalog_audio import (
    KOKORO_V11_VOICES,
    MODEL_ID_FUNASR_NANO,
    MODEL_ID_KOKORO_V11,
    resolve_kokoro_v11_speaker,
)
from ..state import assert_no_symlink_in_tree
from ._audio_http import (
    ClientDisconnectedError,
    LoopbackAudioServer,
    decode_wav_to_mono_float32,
    emit_ready_line,
    encode_pcm16_wav,
    enforce_offline_env,
    float32_to_pcm16_bytes,
    load_bearer_token,
    normalize_pcm_duration_ms,
    read_hardware_accel_enabled,
)


def _select_sherpa_providers(use_gpu: bool, *, prefer_cpu_for_int8_darwin: bool = False) -> List[str]:
    if not use_gpu:
        return ["cpu"]
    if sys.platform == "darwin":
        if prefer_cpu_for_int8_darwin:
            # INT8 autoregressive ONNX decoders (e.g. FunASR Nano llm.int8.onnx) suffer
            # severe CoreML EP partitioning overhead on macOS (~8x slower cold, ~4.7x slower
            # warm vs NEON/AMX CPU), so prefer CPU honestly with cpu_optimal_for_int8.
            return ["cpu"]
        return ["coreml", "cpu"]
    if shutil.which("nvidia-smi") or (sys.platform.startswith("linux") and Path("/dev/nvidia0").exists()):
        return ["cuda", "cpu"]
    return ["cpu"]


def _provider_to_effective_device(provider: str) -> str:
    lower = provider.strip().lower()
    if lower == "coreml":
        return "metal" if sys.platform == "darwin" else "cpu"
    if lower == "cuda":
        return "cuda"
    if lower == "directml":
        return "directml"
    return "cpu"


class SherpaAudioBackend:
    """Thread-safe lazy loader and inference backend for Sherpa-ONNX ASR & TTS."""

    def __init__(
        self,
        *,
        kokoro_dir: Optional[Path] = None,
        funasr_dir: Optional[Path] = None,
        use_gpu: bool = True,
        num_threads: int = 0,
    ) -> None:
        self._kokoro_dir = kokoro_dir
        self._funasr_dir = funasr_dir
        self._use_gpu = bool(use_gpu)
        self._num_threads = num_threads if num_threads > 0 else max(1, min(4, os.cpu_count() or 2))
        self._state_lock = threading.RLock()
        self._active_requests_lock = threading.Lock()
        self._active_requests = 0
        self._asr_lock = threading.RLock()
        self._tts_lock = threading.RLock()
        self._asr_recognizer: Any = None
        self._asr_provider = "cpu"
        self._asr_fallback_reason = ""
        self._tts_engine: Any = None
        self._tts_provider = "cpu"
        self._tts_fallback_reason = ""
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
            if self._asr_recognizer is not None:
                loaded_models.append(MODEL_ID_FUNASR_NANO)
            if self._tts_engine is not None:
                loaded_models.append(MODEL_ID_KOKORO_V11)
            provider = self._tts_provider if self._tts_engine is not None else self._asr_provider
            active_model = self._active_model
        active_after = self.active_requests()
        return {
            "ok": True,
            "engine": "sherpa-onnx",
            "active_model": active_model,
            "loaded_models": loaded_models,
            "active_requests": max(active_before, active_after),
            "use_gpu": self._use_gpu,
            "provider": provider,
            "effective_device": _provider_to_effective_device(provider),
            "pid": os.getpid(),
        }

    def load_model(self, model: str) -> Dict[str, Any]:
        self._begin_active_request()
        try:
            target = (model or "").strip()
            if target == MODEL_ID_FUNASR_NANO:
                with self._asr_lock:
                    _, prov, fallback_reason = self._ensure_funasr()
                return {
                    "ok": True,
                    "model": MODEL_ID_FUNASR_NANO,
                    "provider": prov,
                    "effective_device": _provider_to_effective_device(prov),
                    "fallback_reason": fallback_reason,
                }
            if target == MODEL_ID_KOKORO_V11:
                with self._tts_lock:
                    _, prov, fallback_reason = self._ensure_kokoro()
                return {
                    "ok": True,
                    "model": MODEL_ID_KOKORO_V11,
                    "provider": prov,
                    "effective_device": _provider_to_effective_device(prov),
                    "fallback_reason": fallback_reason,
                }
            raise ValueError(f"Unsupported Sherpa-ONNX model: {model}")
        finally:
            self._end_active_request()

    def unload(self, model: str = "") -> None:
        self._begin_active_request()
        try:
            target = (model or "").strip()
            if target == MODEL_ID_FUNASR_NANO:
                with self._asr_lock:
                    with self._state_lock:
                        self._asr_recognizer = None
                        if self._active_model == MODEL_ID_FUNASR_NANO:
                            self._active_model = MODEL_ID_KOKORO_V11 if self._tts_engine is not None else ""
                return
            if target == MODEL_ID_KOKORO_V11:
                with self._tts_lock:
                    with self._state_lock:
                        self._tts_engine = None
                        if self._active_model == MODEL_ID_KOKORO_V11:
                            self._active_model = MODEL_ID_FUNASR_NANO if self._asr_recognizer is not None else ""
                return
            if target:
                raise ValueError(f"Unsupported Sherpa-ONNX model: {model}")
            with self._asr_lock:
                with self._tts_lock:
                    with self._state_lock:
                        self._asr_recognizer = None
                        self._tts_engine = None
                        self._active_model = ""
        finally:
            self._end_active_request()

    def list_voices(self, model: str = "") -> Dict[str, Any]:
        if model and model != MODEL_ID_KOKORO_V11:
            raise ValueError(f"Unsupported Sherpa-ONNX TTS model: {model}")
        voices = [
            {
                "id": str(v["id"]),
                "name": str(v["name"]),
                "language": str(v["language"]),
                "gender": str(v["gender"]),
                "is_clone": False,
                "sid": int(v["sid"]),  # type: ignore[arg-type]
            }
            for v in KOKORO_V11_VOICES
        ]
        return {"model": MODEL_ID_KOKORO_V11, "voices": voices}

    def _ensure_funasr(self) -> Tuple[Any, str, str]:
        with self._asr_lock:
            with self._state_lock:
                if self._asr_recognizer is not None:
                    return self._asr_recognizer, self._asr_provider, self._asr_fallback_reason
            if self._funasr_dir is None or not self._funasr_dir.is_dir():
                raise FileNotFoundError(f"FunASR Nano model directory not found: {self._funasr_dir}")
            try:
                assert_no_symlink_in_tree(self._funasr_dir, self._funasr_dir.parent)
            except ValueError as exc:
                raise FileNotFoundError(f"Unsafe FunASR Nano model path: {exc}") from exc
            encoder = self._funasr_dir / "encoder_adaptor.int8.onnx"
            llm = self._funasr_dir / "llm.int8.onnx"
            embedding = self._funasr_dir / "embedding.int8.onnx"
            tokenizer = self._funasr_dir / "Qwen3-0.6B"
            for required in (encoder, llm, embedding):
                if not required.is_file():
                    raise FileNotFoundError(f"Missing FunASR Nano file: {required.name}")
            if not tokenizer.is_dir():
                raise FileNotFoundError("Missing FunASR Nano tokenizer directory: Qwen3-0.6B")

            import sherpa_onnx

            providers = _select_sherpa_providers(self._use_gpu, prefer_cpu_for_int8_darwin=True)
            last_err: Optional[Exception] = None
            fallback_reason = ""
            for idx, prov in enumerate(providers):
                try:
                    rec = sherpa_onnx.OfflineRecognizer.from_funasr_nano(
                        encoder_adaptor=str(encoder),
                        llm=str(llm),
                        embedding=str(embedding),
                        tokenizer=str(tokenizer),
                        num_threads=self._num_threads,
                        provider=prov,
                        itn=True,
                    )
                    with self._state_lock:
                        self._asr_recognizer = rec
                        self._asr_provider = prov
                        self._asr_fallback_reason = fallback_reason if idx > 0 else (
                            "cpu_optimal_for_int8" if (self._use_gpu and prov == "cpu") else ""
                        )
                        self._active_model = MODEL_ID_FUNASR_NANO
                        return rec, self._asr_provider, self._asr_fallback_reason
                except Exception as exc:
                    last_err = exc
                    fallback_reason = "gpu_init_failed"
            raise RuntimeError(f"Failed to initialize FunASR Nano recognizer: {last_err}")

    def _ensure_kokoro(self) -> Tuple[Any, str, str]:
        with self._tts_lock:
            with self._state_lock:
                if self._tts_engine is not None:
                    return self._tts_engine, self._tts_provider, self._tts_fallback_reason
            if self._kokoro_dir is None or not self._kokoro_dir.is_dir():
                raise FileNotFoundError(f"Kokoro v1.1 model directory not found: {self._kokoro_dir}")
            try:
                assert_no_symlink_in_tree(self._kokoro_dir, self._kokoro_dir.parent)
            except ValueError as exc:
                raise FileNotFoundError(f"Unsafe Kokoro v1.1 model path: {exc}") from exc

            model_onnx = self._kokoro_dir / "model.onnx"
            voices_bin = self._kokoro_dir / "voices.bin"
            tokens_txt = self._kokoro_dir / "tokens.txt"
            data_dir = self._kokoro_dir / "espeak-ng-data"
            dict_dir = self._kokoro_dir / "dict"
            for required in (model_onnx, voices_bin, tokens_txt):
                if not required.is_file():
                    raise FileNotFoundError(f"Missing Kokoro v1.1 file: {required.name}")

            lexicons = [
                str(self._kokoro_dir / name)
                for name in ("lexicon-us-en.txt", "lexicon-zh.txt")
                if (self._kokoro_dir / name).is_file()
            ]
            rule_fsts = [
                str(self._kokoro_dir / name)
                for name in ("phone-zh.fst", "date-zh.fst", "number-zh.fst")
                if (self._kokoro_dir / name).is_file()
            ]

            import sherpa_onnx

            providers = _select_sherpa_providers(self._use_gpu)
            last_err: Optional[Exception] = None
            fallback_reason = ""
            for idx, prov in enumerate(providers):
                try:
                    kokoro_cfg = sherpa_onnx.OfflineTtsKokoroModelConfig(
                        model=str(model_onnx),
                        voices=str(voices_bin),
                        tokens=str(tokens_txt),
                        lexicon=",".join(lexicons),
                        data_dir=str(data_dir) if data_dir.is_dir() else "",
                        dict_dir=str(dict_dir) if dict_dir.is_dir() else "",
                    )
                    model_cfg = sherpa_onnx.OfflineTtsModelConfig(
                        kokoro=kokoro_cfg,
                        num_threads=self._num_threads,
                        provider=prov,
                    )
                    tts_cfg = sherpa_onnx.OfflineTtsConfig(
                        model=model_cfg,
                        rule_fsts=",".join(rule_fsts),
                        max_num_sentences=1,
                    )
                    engine = sherpa_onnx.OfflineTts(tts_cfg)
                    with self._state_lock:
                        self._tts_engine = engine
                        self._tts_provider = prov
                        self._tts_fallback_reason = fallback_reason if idx > 0 else ""
                        self._active_model = MODEL_ID_KOKORO_V11
                        return engine, self._tts_provider, self._tts_fallback_reason
                except Exception as exc:
                    last_err = exc
                    fallback_reason = "gpu_init_failed"
            raise RuntimeError(f"Failed to initialize Kokoro v1.1 TTS: {last_err}")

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
            target_model = model or MODEL_ID_FUNASR_NANO
            if target_model != MODEL_ID_FUNASR_NANO:
                raise ValueError(f"Unsupported Sherpa-ONNX ASR model: {target_model}")
            if cancel_check is not None and cancel_check():
                raise ClientDisconnectedError("client disconnected before ASR transcription")

            started = time.monotonic()
            samples, sample_rate, duration_s = decode_wav_to_mono_float32(wav_bytes, target_sample_rate=16000)
            with self._asr_lock:
                if cancel_check is not None and cancel_check():
                    raise ClientDisconnectedError("client disconnected while queued for ASR")
                rec, prov, fallback_reason = self._ensure_funasr()
                if cancel_check is not None and cancel_check():
                    raise ClientDisconnectedError("client disconnected after ASR model load")
                stream = rec.create_stream()
                stream.accept_waveform(sample_rate, samples)
                rec.decode_stream(stream)
                text = str(getattr(stream.result, "text", "") or "").strip()
                detected_lang = str(getattr(stream.result, "lang", "") or "").strip()
            latency_ms = int(round((time.monotonic() - started) * 1000.0))
            resolved_lang = detected_lang or ("" if language == "auto" else language) or "auto"
            out: Dict[str, Any] = {
                "text": text,
                "language": resolved_lang,
                "duration_ms": int(round(duration_s * 1000.0)),
                "latency_ms": latency_ms,
                "provider": prov,
                "effective_device": _provider_to_effective_device(prov),
                "model": MODEL_ID_FUNASR_NANO,
            }
            if fallback_reason:
                out["fallback_reason"] = fallback_reason
            return out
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
            _ = (instruct, language)
            target_model = model or MODEL_ID_KOKORO_V11
            if target_model != MODEL_ID_KOKORO_V11:
                raise ValueError(f"Unsupported Sherpa-ONNX TTS model: {target_model}")
            canonical_voice, sid = resolve_kokoro_v11_speaker(voice)
            if cancel_check is not None and cancel_check():
                raise ClientDisconnectedError("client disconnected before TTS synthesis")

            started = time.monotonic()
            first_chunk_ms: Optional[int] = None
            aborted = False

            def _cb(_samples: Any, _progress: float) -> int:
                nonlocal first_chunk_ms, aborted
                if cancel_check is not None and cancel_check():
                    aborted = True
                    return 0
                if first_chunk_ms is None:
                    first_chunk_ms = int(round((time.monotonic() - started) * 1000.0))
                return 1

            with self._tts_lock:
                if cancel_check is not None and cancel_check():
                    raise ClientDisconnectedError("client disconnected while queued for TTS synthesis")
                engine, prov, fallback_reason = self._ensure_kokoro()
                if cancel_check is not None and cancel_check():
                    raise ClientDisconnectedError("client disconnected after TTS model load")
                audio = engine.generate(text, sid=sid, speed=float(speed), callback=_cb)
            if aborted or (cancel_check is not None and cancel_check()):
                raise ClientDisconnectedError("client disconnected during TTS synthesis")
            sample_rate = int(getattr(audio, "sample_rate", 24000) or 24000)
            pcm = float32_to_pcm16_bytes(getattr(audio, "samples", ()) or ())
            if not pcm:
                raise RuntimeError("Kokoro TTS produced empty audio")
            duration_ms = normalize_pcm_duration_ms(len(pcm), sample_rate)
            wav_bytes = encode_pcm16_wav(pcm, sample_rate)
            latency_ms = int(round((time.monotonic() - started) * 1000.0))
            return {
                "wav_bytes": wav_bytes,
                "sample_rate": sample_rate,
                "duration_ms": duration_ms,
                "latency_ms": latency_ms,
                "first_chunk_ms": first_chunk_ms if first_chunk_ms is not None else latency_ms,
                "model": MODEL_ID_KOKORO_V11,
                "voice": canonical_voice,
                "provider": prov,
                "effective_device": _provider_to_effective_device(prov),
                "fallback_reason": fallback_reason,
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
        stop_flag = threading.Event()
        chunk_queue: "queue.Queue[Optional[Tuple[Optional[Exception], bytes]]]" = queue.Queue(maxsize=16)
        worker: Optional[threading.Thread] = None
        try:
            _ = (instruct, language)
            target_model = model or MODEL_ID_KOKORO_V11
            if target_model != MODEL_ID_KOKORO_V11:
                raise ValueError(f"Unsupported Sherpa-ONNX TTS model: {target_model}")
            canonical_voice, sid = resolve_kokoro_v11_speaker(voice)
            if cancel_check is not None and cancel_check():
                return

            started = time.monotonic()

            def _is_cancelled() -> bool:
                if stop_flag.is_set():
                    return True
                if cancel_check is not None and cancel_check():
                    stop_flag.set()
                    return True
                return False

            def _put_or_stop(item: Optional[Tuple[Optional[Exception], bytes]]) -> bool:
                while not _is_cancelled():
                    try:
                        chunk_queue.put(item, timeout=0.05)
                        return True
                    except queue.Full:
                        continue
                return False

            with self._tts_lock:
                if _is_cancelled():
                    return
                engine, prov, fallback_reason = self._ensure_kokoro()
                if _is_cancelled():
                    return
                sample_rate = int(getattr(engine, "sample_rate", 24000) or 24000)

            def _producer() -> None:
                emitted_any = False

                def _cb(samples: Any, _progress: float) -> int:
                    nonlocal emitted_any
                    if _is_cancelled():
                        return 0
                    pcm = float32_to_pcm16_bytes(samples)
                    if pcm:
                        emitted_any = True
                        if not _put_or_stop((None, pcm)):
                            return 0
                    return 1

                try:
                    with self._tts_lock:
                        if _is_cancelled():
                            return
                        audio = engine.generate(text, sid=sid, speed=float(speed), callback=_cb)
                    if not emitted_any and not _is_cancelled():
                        pcm = float32_to_pcm16_bytes(getattr(audio, "samples", ()))
                        if pcm:
                            _put_or_stop((None, pcm))
                except Exception as exc:
                    _put_or_stop((exc, b""))
                finally:
                    _put_or_stop(None)

            worker = threading.Thread(target=_producer, name="sherpa-tts-stream", daemon=True)
            worker.start()

            first_chunk_ms: Optional[int] = None
            while True:
                if _is_cancelled():
                    break
                try:
                    item = chunk_queue.get(timeout=0.05)
                except queue.Empty:
                    if not worker.is_alive():
                        break
                    continue
                if item is None:
                    break
                err, pcm = item
                if err is not None:
                    raise err
                if _is_cancelled():
                    break
                if first_chunk_ms is None:
                    first_chunk_ms = int(round((time.monotonic() - started) * 1000.0))
                meta = {
                    "sample_rate": sample_rate,
                    "first_chunk_ms": first_chunk_ms,
                    "model": MODEL_ID_KOKORO_V11,
                    "voice": canonical_voice,
                    "provider": prov,
                    "effective_device": _provider_to_effective_device(prov),
                    "fallback_reason": fallback_reason,
                }
                yield meta, pcm
        finally:
            stop_flag.set()
            while True:
                try:
                    chunk_queue.get_nowait()
                except queue.Empty:
                    break
            if worker is not None:
                worker.join(timeout=5.0)
            self._end_active_request()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Loopback Sherpa-ONNX audio inference server.")
    parser.add_argument("--token-file", default="", help="Owner-only file containing Bearer token.")
    parser.add_argument("--kokoro-dir", default="", help="Local directory for Kokoro v1.1 weights.")
    parser.add_argument("--funasr-dir", default="", help="Local directory for FunASR Nano weights.")
    parser.add_argument("--state-dir", default="", help="Runtime state dir containing multimodal/hardware_accel.json.")
    parser.add_argument("--use-gpu", default="", choices=("", "true", "false"), help="Explicit hardware accel override.")
    parser.add_argument("--num-threads", type=int, default=0, help="ONNX Runtime thread count.")
    parser.add_argument("--idle-seconds", type=float, default=600.0, help="Auto-shutdown after idle seconds (0 disables).")
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    enforce_offline_env()
    args = build_parser().parse_args(argv)
    token_file = args.token_file or os.environ.get("LINGERX_AUDIO_TOKEN_FILE", "")
    token = load_bearer_token(token_file)

    if args.use_gpu == "true":
        use_gpu = True
    elif args.use_gpu == "false":
        use_gpu = False
    else:
        use_gpu = read_hardware_accel_enabled(args.state_dir, default=True)

    backend = SherpaAudioBackend(
        kokoro_dir=Path(args.kokoro_dir) if args.kokoro_dir else None,
        funasr_dir=Path(args.funasr_dir) if args.funasr_dir else None,
        use_gpu=use_gpu,
        num_threads=args.num_threads,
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
            "engine": "sherpa-onnx",
            "url": f"http://{host}:{port}",
            "pid": os.getpid(),
            "use_gpu": use_gpu,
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
