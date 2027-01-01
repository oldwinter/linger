"""Unit tests for Phase 3 audio engines, voice catalog, archive safety, and loopback workers."""

from __future__ import annotations

import base64
import io
import json
import math
import os
import secrets
import struct
import tarfile
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import wave
from pathlib import Path
from typing import Any, Dict, Iterator, List, Tuple

from localmodels_multimodal.catalog import ENGINES_BY_ID, MODELS_BY_ID
from localmodels_multimodal.catalog_audio import (
    AUDIO_ENGINE_MLX_AUDIO,
    AUDIO_ENGINE_SHERPA_ONNX,
    KOKORO_V11_VOICES,
    MODEL_ID_FUNASR_NANO,
    MODEL_ID_KOKORO_V11,
    MODEL_ID_QWEN3_ASR_8BIT,
    MODEL_ID_QWEN3_TTS_CUSTOMVOICE,
    QWEN3_TTS_CUSTOM_VOICES,
    resolve_kokoro_v11_speaker,
    resolve_qwen3_tts_speaker,
    safe_extract_tar_archive,
)
from localmodels_multimodal.state import is_platform_supported
from localmodels_multimodal.workers._audio_http import (
    LoopbackAudioServer,
    _is_loopback_host,
    encode_pcm16_wav,
    enforce_offline_env,
    is_wav_non_silent,
    load_bearer_token,
    read_hardware_accel_enabled,
)
from localmodels_multimodal.workers.mlx_audio_server import MlxAudioBackend, _map_qwen_language
from localmodels_multimodal.workers.sherpa_audio_server import SherpaAudioBackend


def _make_sine_wav(sample_rate: int = 16000, duration_s: float = 0.25, freq_hz: float = 440.0) -> bytes:
    num_samples = int(sample_rate * duration_s)
    pcm = bytearray()
    for i in range(num_samples):
        val = int(round(math.sin(2.0 * math.pi * freq_hz * i / sample_rate) * 12000))
        pcm.extend(struct.pack("<h", val))
    return encode_pcm16_wav(bytes(pcm), sample_rate)


class _StubAudioBackend:
    def __init__(self, engine: str = "sherpa-onnx", device: str = "cpu") -> None:
        self.engine = engine
        self.device = device
        self.unloaded = False
        self.unloaded_models: List[str] = []
        self.loaded_models: List[str] = []
        self.last_transcribe: Dict[str, Any] = {}
        self.last_tts: Dict[str, Any] = {}

    def health(self) -> Dict[str, Any]:
        return {
            "ok": True,
            "engine": self.engine,
            "provider": self.device,
            "effective_device": self.device,
            "loaded_models": list(self.loaded_models),
        }

    def load_model(self, model: str) -> Dict[str, Any]:
        if model not in self.loaded_models:
            self.loaded_models.append(model)
        return {
            "ok": True,
            "model": model,
            "provider": self.device,
            "effective_device": self.device,
            "fallback_reason": "",
        }

    def unload(self, model: str = "") -> None:
        self.unloaded = True
        if model:
            self.unloaded_models.append(model)
            self.loaded_models = [m for m in self.loaded_models if m != model]
        else:
            self.loaded_models.clear()

    def list_voices(self, model: str = "") -> Dict[str, Any]:
        if self.engine == "mlx-audio":
            return {"model": model or MODEL_ID_QWEN3_TTS_CUSTOMVOICE, "voices": list(QWEN3_TTS_CUSTOM_VOICES)}
        return {"model": model or MODEL_ID_KOKORO_V11, "voices": list(KOKORO_V11_VOICES)}

    def transcribe(self, wav_bytes: bytes, *, model: str = "", language: str = "auto") -> Dict[str, Any]:
        self.last_transcribe = {"bytes": len(wav_bytes), "model": model, "language": language}
        return {
            "text": "hello lingerx",
            "language": "en" if language == "auto" else language,
            "duration_ms": 250,
            "latency_ms": 12,
            "provider": self.device,
            "effective_device": self.device,
            "model": model or MODEL_ID_FUNASR_NANO,
        }

    def synthesize_wav(
        self,
        *,
        text: str,
        model: str = "",
        voice: str = "",
        speed: float = 1.0,
        instruct: str = "",
        language: str = "auto",
    ) -> Dict[str, Any]:
        self.last_tts = {
            "text": text,
            "model": model,
            "voice": voice,
            "speed": speed,
            "instruct": instruct,
            "language": language,
        }
        wav = _make_sine_wav(sample_rate=24000, duration_s=0.2)
        return {
            "wav_bytes": wav,
            "sample_rate": 24000,
            "duration_ms": 200,
            "latency_ms": 15,
            "first_chunk_ms": 10,
            "model": model or MODEL_ID_KOKORO_V11,
            "voice": voice or "lx_kokoro_zf_001",
            "provider": self.device,
            "effective_device": self.device,
            "fallback_reason": "",
        }

    def synthesize_stream(
        self,
        *,
        text: str,
        model: str = "",
        voice: str = "",
        speed: float = 1.0,
        instruct: str = "",
        language: str = "auto",
    ) -> Iterator[Tuple[Dict[str, Any], bytes]]:
        self.last_tts = {"text": text, "model": model, "voice": voice, "stream": True}
        meta = {
            "sample_rate": 24000,
            "first_chunk_ms": 8,
            "model": model or MODEL_ID_KOKORO_V11,
            "voice": voice or "lx_kokoro_zf_001",
            "provider": self.device,
            "effective_device": self.device,
            "fallback_reason": "",
        }
        yield meta, b"\x01\x00" * 240
        yield meta, b"\x02\x00" * 240


class AudioCatalogTests(unittest.TestCase):
    def test_engines_and_models_registered_with_expected_repos_and_platforms(self) -> None:
        self.assertIn(AUDIO_ENGINE_SHERPA_ONNX, ENGINES_BY_ID)
        self.assertIn(AUDIO_ENGINE_MLX_AUDIO, ENGINES_BY_ID)

        sherpa = ENGINES_BY_ID[AUDIO_ENGINE_SHERPA_ONNX]
        mlx_audio = ENGINES_BY_ID[AUDIO_ENGINE_MLX_AUDIO]
        self.assertIn("numpy", sherpa.extra_packages)
        self.assertEqual(mlx_audio.supported_platforms, ("darwin/arm64",))

        win_host = {"platform_key": "windows/x86_64", "allow_unsupported": False}
        linux_host = {"platform_key": "linux/x86_64", "allow_unsupported": False}
        mac_arm = {"platform_key": "darwin/arm64", "allow_unsupported": False}

        self.assertTrue(is_platform_supported(sherpa.supported_platforms, win_host)[0])
        self.assertTrue(is_platform_supported(sherpa.supported_platforms, linux_host)[0])
        self.assertTrue(is_platform_supported(sherpa.supported_platforms, mac_arm)[0])
        self.assertTrue(is_platform_supported(("darwin/x64",), {"platform_key": "darwin/x86_64"})[0])

        self.assertFalse(is_platform_supported(mlx_audio.supported_platforms, win_host)[0])
        self.assertFalse(is_platform_supported(mlx_audio.supported_platforms, linux_host)[0])
        self.assertTrue(is_platform_supported(mlx_audio.supported_platforms, mac_arm)[0])

        kokoro = MODELS_BY_ID[MODEL_ID_KOKORO_V11]
        self.assertEqual(kokoro.effective_upstream_repo_id(), "csukuangfj/kokoro-multi-lang-v1_1")
        self.assertEqual(kokoro.engine, AUDIO_ENGINE_SHERPA_ONNX)

        funasr = MODELS_BY_ID[MODEL_ID_FUNASR_NANO]
        self.assertEqual(funasr.effective_upstream_repo_id(), "csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30")
        self.assertEqual(funasr.engine, AUDIO_ENGINE_SHERPA_ONNX)
        self.assertEqual(len(funasr.effective_artifacts()[0].files), 6)

        qwen_asr = MODELS_BY_ID[MODEL_ID_QWEN3_ASR_8BIT]
        self.assertEqual(qwen_asr.effective_upstream_repo_id(), "Qwen/Qwen3-ASR-1.7B-hf")
        self.assertEqual(qwen_asr.effective_artifact_repo_id(), "mlx-community/Qwen3-ASR-1.7B-8bit")
        self.assertEqual(qwen_asr.engine, AUDIO_ENGINE_MLX_AUDIO)

        qwen_tts = MODELS_BY_ID[MODEL_ID_QWEN3_TTS_CUSTOMVOICE]
        self.assertEqual(qwen_tts.effective_upstream_repo_id(), "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice")
        self.assertEqual(qwen_tts.effective_artifact_repo_id(), "mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit")
        self.assertEqual(qwen_tts.engine, AUDIO_ENGINE_MLX_AUDIO)

    def test_speaker_resolution(self) -> None:
        self.assertEqual(resolve_kokoro_v11_speaker(None), ("lx_kokoro_zf_001", 3))
        self.assertEqual(resolve_kokoro_v11_speaker("lx_kokoro_af_maple"), ("lx_kokoro_af_maple", 0))
        self.assertEqual(resolve_kokoro_v11_speaker("zf_001"), ("lx_kokoro_zf_001", 3))
        self.assertEqual(resolve_kokoro_v11_speaker("58"), ("lx_kokoro_zm_009", 58))
        with self.assertRaises(ValueError):
            resolve_kokoro_v11_speaker("nonexistent_voice")

        self.assertEqual(resolve_qwen3_tts_speaker(None), "vivian")
        self.assertEqual(resolve_qwen3_tts_speaker("Ryan"), "ryan")
        self.assertEqual(len(QWEN3_TTS_CUSTOM_VOICES), 9)
        with self.assertRaises(ValueError):
            resolve_qwen3_tts_speaker("unknown_speaker")

        self.assertEqual(_map_qwen_language("zh-CN"), "Chinese")
        self.assertEqual(_map_qwen_language("en-US"), "English")
        self.assertIsNone(_map_qwen_language("auto", for_tts=False))
        self.assertEqual(_map_qwen_language("auto", for_tts=True), "auto")


class SafeTarExtractionTests(unittest.TestCase):
    def _build_tar(self, path: Path, entries: List[Tuple[str, bytes, Optional[str]]]) -> None:
        with tarfile.open(str(path), "w:bz2") as tf:
            for name, content, linkname in entries:
                info = tarfile.TarInfo(name=name)
                if linkname is not None:
                    info.type = tarfile.SYMTYPE
                    info.linkname = linkname
                    tf.addfile(info)
                else:
                    info.size = len(content)
                    tf.addfile(info, io.BytesIO(content))

    def test_valid_extract_and_security_rejections(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            good_tar = root / "good.tar.bz2"
            self._build_tar(
                good_tar,
                [
                    ("kokoro/model.onnx", b"ONNXDATA", None),
                    ("kokoro/tokens.txt", b"a 1\n", None),
                ],
            )
            dest = root / "out"
            extracted = safe_extract_tar_archive(good_tar, dest, root, strip_components=1)
            self.assertEqual(len(extracted), 2)
            self.assertEqual((dest / "model.onnx").read_bytes(), b"ONNXDATA")

            # ZipSlip traversal blocked
            slip_tar = root / "slip.tar.bz2"
            self._build_tar(slip_tar, [("../escape.txt", b"bad", None)])
            with self.assertRaises(ValueError):
                safe_extract_tar_archive(slip_tar, root / "slip_out", root)

            # Symlink blocked
            sym_tar = root / "sym.tar.bz2"
            self._build_tar(sym_tar, [("link.txt", b"", "/etc/passwd")])
            with self.assertRaises(ValueError):
                safe_extract_tar_archive(sym_tar, root / "sym_out", root)

            # Decompression bomb size cap blocked
            bomb_tar = root / "bomb.tar.bz2"
            self._build_tar(bomb_tar, [("big.bin", b"A" * 4096, None)])
            with self.assertRaises(ValueError):
                safe_extract_tar_archive(bomb_tar, root / "bomb_out", root, max_total_bytes=1024)


class LoopbackAudioServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.token = secrets.token_hex(24)
        self.backend = _StubAudioBackend(engine="sherpa-onnx", device="cpu")
        self.server = LoopbackAudioServer(self.token, self.backend, idle_seconds=0.0)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()
        host, port = self.server.server_address[:2]
        self.base_url = f"http://{host}:{port}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2.0)

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: Optional[bytes] = None,
        content_type: str = "application/json",
        token: Optional[str] = None,
    ) -> Tuple[int, Dict[str, str], bytes]:
        headers: Dict[str, str] = {}
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        if body is not None:
            headers["Content-Type"] = content_type
        req = urllib.request.Request(f"{self.base_url}{path}", data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, dict(resp.headers.items()), resp.read()
        except urllib.error.HTTPError as err:
            try:
                return err.code, dict(err.headers.items()), err.read()
            finally:
                err.close()

    def test_auth_required_on_all_endpoints(self) -> None:
        st, _, _ = self._request("GET", "/health", token=None)
        self.assertEqual(st, 401)
        st, _, _ = self._request("GET", "/health", token="wrong-token")
        self.assertEqual(st, 401)
        st, _, raw = self._request("GET", "/health", token=self.token)
        self.assertEqual(st, 200)
        self.assertTrue(json.loads(raw)["ok"])

    def test_asr_tts_batch_stream_and_validation(self) -> None:
        wav = _make_sine_wav()
        st, _, raw = self._request(
            "POST",
            f"/v1/asr/transcribe?model={MODEL_ID_FUNASR_NANO}&language=zh",
            body=wav,
            content_type="audio/wav",
            token=self.token,
        )
        self.assertEqual(st, 200)
        parsed = json.loads(raw)
        self.assertEqual(parsed["text"], "hello lingerx")
        self.assertEqual(parsed["model"], MODEL_ID_FUNASR_NANO)

        # JSON base64 ASR request
        jbody = json.dumps({"audio_wav_base64": base64.b64encode(wav).decode("ascii"), "model": MODEL_ID_FUNASR_NANO}).encode()
        st, _, raw = self._request("POST", "/v1/asr/transcribe", body=jbody, token=self.token)
        self.assertEqual(st, 200)

        # TTS batch WAV
        tts_body = json.dumps({"model": MODEL_ID_KOKORO_V11, "text": "Hello LingerX", "voice": "lx_kokoro_zf_001", "speed": 1.0}).encode()
        st, hdrs, wav_out = self._request("POST", "/v1/tts/synthesize", body=tts_body, token=self.token)
        self.assertEqual(st, 200)
        self.assertEqual(hdrs.get("X-Audio-Sample-Rate"), "24000")
        non_silent, rms, dur_ms = is_wav_non_silent(wav_out)
        self.assertTrue(non_silent)
        self.assertGreater(rms, 0.05)
        self.assertGreater(dur_ms, 100)

        # TTS streaming PCM16
        stream_body = json.dumps({"model": MODEL_ID_KOKORO_V11, "text": "Hello stream", "voice": "lx_kokoro_af_maple", "stream": True}).encode()
        st, hdrs, pcm_out = self._request("POST", "/v1/tts/synthesize", body=stream_body, token=self.token)
        self.assertEqual(st, 200)
        self.assertEqual(hdrs.get("Content-Type"), "audio/pcm")
        self.assertEqual(len(pcm_out), 960)

        # Oversized TTS text rejected
        too_long = json.dumps({"text": "x" * 5000}).encode()
        st, _, _ = self._request("POST", "/v1/tts/synthesize", body=too_long, token=self.token)
        self.assertEqual(st, 400)

        # Voices endpoint
        st, _, raw = self._request("GET", "/v1/tts/voices", token=self.token)
        self.assertEqual(st, 200)
        self.assertGreaterEqual(len(json.loads(raw)["voices"]), 8)

        # Explicit /v1/load endpoint
        st, _, raw = self._request(
            "POST",
            "/v1/load",
            body=json.dumps({"model": MODEL_ID_KOKORO_V11}).encode("utf-8"),
            token=self.token,
        )
        self.assertEqual(st, 200)
        self.assertEqual(json.loads(raw)["model"], MODEL_ID_KOKORO_V11)
        self.assertIn(MODEL_ID_KOKORO_V11, self.backend.loaded_models)

        # Targeted /v1/unload?model=... unloads only that model
        st, _, _ = self._request(
            "POST",
            f"/v1/unload?model={MODEL_ID_FUNASR_NANO}",
            body=b"{}",
            token=self.token,
        )
        self.assertEqual(st, 200)
        self.assertIn(MODEL_ID_FUNASR_NANO, self.backend.unloaded_models)
        self.assertIn(MODEL_ID_KOKORO_V11, self.backend.loaded_models)

        # Full unload endpoint
        st, _, _ = self._request("POST", "/v1/unload", body=b"{}", token=self.token)
        self.assertEqual(st, 200)
        self.assertTrue(self.backend.unloaded)
        self.assertEqual(self.backend.loaded_models, [])

    def test_host_header_rejects_non_loopback_dns_rebinding(self) -> None:
        import http.client

        host, port = self.server.server_address[:2]
        spoofed_hosts = [
            "evil.example.com:8080",
            "[127.0.0.1]evil.com",
            "[::1].attacker.com",
            "[localhost]evil.com:8080",
            "[127.0.0.1]:8080",
            "[::1]:0",
            "[::1]:65536",
            "127.0.0.1:0",
            "127.0.0.1:65536",
            "127.0.0.1:" + ("9" * 5000),
            "127.0.0.1:" + ("0" * 5000) + "80",
            "[::1]:" + ("1" * 5000),
            "::1",
            "0:0:0:0:0:0:0:1",
        ]
        for bad_host in spoofed_hosts:
            with self.subTest(bad_host=bad_host):
                self.assertFalse(_is_loopback_host(bad_host))
                conn = http.client.HTTPConnection(host, port, timeout=5)
                try:
                    conn.request(
                        "GET",
                        "/health",
                        headers={"Host": bad_host, "Authorization": f"Bearer {self.token}"},
                    )
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 403)
                    resp.read()
                finally:
                    conn.close()

        for good_host in (
            f"127.0.0.1:{port}",
            f"[::1]:{port}",
            f"[0:0:0:0:0:0:0:1]:{port}",
            f"localhost:{port}",
        ):
            with self.subTest(good_host=good_host):
                self.assertTrue(_is_loopback_host(good_host))
                conn = http.client.HTTPConnection(host, port, timeout=5)
                try:
                    conn.request(
                        "GET",
                        "/health",
                        headers={"Host": good_host, "Authorization": f"Bearer {self.token}"},
                    )
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 200)
                    resp.read()
                finally:
                    conn.close()

    def test_token_file_rejects_symlink_and_offline_env_enforced(self) -> None:
        enforce_offline_env()
        self.assertEqual(os.environ.get("HF_HUB_OFFLINE"), "1")
        self.assertEqual(os.environ.get("TRANSFORMERS_OFFLINE"), "1")
        self.assertEqual(os.environ.get("DIFFUSERS_OFFLINE"), "1")
        self.assertEqual(os.environ.get("HF_DATASETS_OFFLINE"), "1")

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            real = root / "token.txt"
            real.write_text(self.token, encoding="utf-8")
            self.assertEqual(load_bearer_token(str(real)), self.token)

            link = root / "link.txt"
            link.symlink_to(real)
            with self.assertRaises(ValueError):
                load_bearer_token(str(link))

            accel_dir = root / "multimodal"
            accel_dir.mkdir(parents=True)
            (accel_dir / "hardware_accel.json").write_text(json.dumps({"enabled": False}), encoding="utf-8")
            self.assertFalse(read_hardware_accel_enabled(str(root), default=True))

    def test_mlx_backend_reports_metal_and_never_cpu(self) -> None:
        from localmodels_multimodal.workers.mlx_audio_server import _normalize_detected_language

        mlx_backend = MlxAudioBackend()
        h = mlx_backend.health()
        self.assertEqual(h["provider"], "metal")
        self.assertEqual(h["effective_device"], "metal")
        voices = mlx_backend.list_voices(MODEL_ID_QWEN3_TTS_CUSTOMVOICE)["voices"]
        self.assertEqual(len(voices), 9)
        self.assertEqual(_normalize_detected_language(["English"]), "en")
        self.assertEqual(_normalize_detected_language(["Chinese"]), "zh")
        self.assertEqual(_normalize_detected_language("Japanese"), "ja")

    def test_sherpa_backend_missing_model_dir_raises_file_not_found(self) -> None:
        sherpa_backend = SherpaAudioBackend(use_gpu=False)
        with self.assertRaises(FileNotFoundError):
            sherpa_backend.transcribe(_make_sine_wav(), model=MODEL_ID_FUNASR_NANO)
        with self.assertRaises(FileNotFoundError):
            sherpa_backend.synthesize_wav(text="hello", model=MODEL_ID_KOKORO_V11)

    def test_backends_reject_symlink_model_trees_and_mlx_eviction_clears_active_model(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            real_dir = root / "real"
            real_dir.mkdir()
            (real_dir / "model.onnx").write_bytes(b"data")
            link_dir = root / "link_model"
            link_dir.symlink_to(real_dir)

            sherpa_b = SherpaAudioBackend(kokoro_dir=link_dir, funasr_dir=link_dir, use_gpu=False)
            with self.assertRaises(FileNotFoundError):
                sherpa_b.load_model(MODEL_ID_KOKORO_V11)
            with self.assertRaises(FileNotFoundError):
                sherpa_b.load_model(MODEL_ID_FUNASR_NANO)

            mlx_b = MlxAudioBackend(asr_dir=link_dir, tts_dir=link_dir)
            with self.assertRaises(FileNotFoundError):
                mlx_b.load_model(MODEL_ID_QWEN3_ASR_8BIT)

            # Verify MLX eviction clears active_model even if loading the new model fails.
            ok_asr_dir = root / "asr_dir"
            ok_asr_dir.mkdir()
            mlx_evict = MlxAudioBackend(asr_dir=ok_asr_dir, tts_dir=root / "tts_dir")
            (root / "tts_dir").mkdir()
            mlx_evict._tts_model = object()
            mlx_evict._active_model = MODEL_ID_QWEN3_TTS_CUSTOMVOICE
            with self.assertRaises(Exception):
                mlx_evict._ensure_asr()
            self.assertIsNone(mlx_evict._tts_model)
            self.assertEqual(mlx_evict.health()["active_model"], "")
            self.assertEqual(mlx_evict.health()["loaded_models"], [])

    def test_sherpa_per_model_unload_preserves_other_model(self) -> None:
        sherpa_b = SherpaAudioBackend(use_gpu=False)
        sherpa_b._asr_recognizer = object()
        sherpa_b._tts_engine = object()
        sherpa_b._active_model = MODEL_ID_FUNASR_NANO
        sherpa_b.unload(MODEL_ID_FUNASR_NANO)
        self.assertIsNone(sherpa_b._asr_recognizer)
        self.assertIsNotNone(sherpa_b._tts_engine)
        self.assertEqual(sherpa_b.health()["loaded_models"], [MODEL_ID_KOKORO_V11])

    def test_sherpa_stream_17_chunks_slow_consumer_delivers_eof_without_deadlock(self) -> None:
        class _FakeGeneratedAudio:
            samples = [0.1, -0.1]

        class _FakeKokoro17Chunks:
            sample_rate = 24000

            def generate(self, text: str, sid: int = 0, speed: float = 1.0, callback: Any = None) -> Any:
                _ = (text, sid, speed)
                assert callback is not None
                for idx in range(17):
                    keep_going = callback([0.05 * ((idx % 5) + 1), -0.05], float(idx + 1) / 17.0)
                    if keep_going == 0:
                        break
                return _FakeGeneratedAudio()

        sherpa_b = SherpaAudioBackend(use_gpu=False)
        sherpa_b._ensure_kokoro = lambda: (_FakeKokoro17Chunks(), "cpu", "")  # type: ignore[method-assign]

        received: List[bytes] = []
        errors: List[BaseException] = []

        def _consume() -> None:
            try:
                for idx, (_meta, pcm) in enumerate(
                    sherpa_b.synthesize_stream(text="backpressure eof test", model=MODEL_ID_KOKORO_V11)
                ):
                    received.append(pcm)
                    if idx == 0:
                        time.sleep(0.4)
            except BaseException as exc:
                errors.append(exc)

        consumer = threading.Thread(target=_consume, daemon=True)
        consumer.start()
        consumer.join(timeout=5.0)
        self.assertFalse(consumer.is_alive(), "synthesize_stream deadlocked after bounded queue filled")
        self.assertEqual(errors, [])
        self.assertEqual(len(received), 17)

    def test_worker_modules_import_cleanly_in_fresh_subprocess(self) -> None:
        import subprocess
        import sys

        pkg_root = str(Path(__file__).resolve().parents[1])
        env = dict(os.environ)
        env["PYTHONPATH"] = pkg_root
        for mod in (
            "localmodels_multimodal.workers.sherpa_audio_server",
            "localmodels_multimodal.workers.mlx_audio_server",
            "localmodels_multimodal.catalog_audio",
        ):
            proc = subprocess.run(
                [sys.executable, "-c", f"import {mod}; print('ok')"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f"Fresh import failed for {mod}: {proc.stderr}")


if __name__ == "__main__":
    unittest.main()
