"""Unit tests for worker-side active_requests completion fences across all 3 Python workers."""

from __future__ import annotations

import http.client
import json
import secrets
import socket
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from localmodels_multimodal.catalog_audio import (  # noqa: E402
    MODEL_ID_FUNASR_NANO,
    MODEL_ID_KOKORO_V11,
    MODEL_ID_QWEN3_ASR_8BIT,
    MODEL_ID_QWEN3_TTS_CUSTOMVOICE,
)
from localmodels_multimodal.catalog_onnx import (  # noqa: E402
    ONNX_MODEL_EMBEDDING_ID,
    ONNX_MODEL_RERANKER_ID,
)
from localmodels_multimodal.workers import onnx_server  # noqa: E402
from localmodels_multimodal.workers._audio_http import LoopbackAudioServer  # noqa: E402
from localmodels_multimodal.workers.mlx_audio_server import MlxAudioBackend  # noqa: E402
from localmodels_multimodal.workers.sherpa_audio_server import SherpaAudioBackend  # noqa: E402


def _http_json(
    port: int,
    method: str,
    path: str,
    token: str,
    payload: Optional[Dict[str, Any]] = None,
    timeout: float = 5.0,
) -> Tuple[int, Dict[str, Any]]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        headers = {
            "Host": f"127.0.0.1:{port}",
            "Authorization": f"Bearer {token}",
        }
        body: Optional[bytes] = None
        if payload is not None:
            body = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        data = json.loads(raw.decode("utf-8")) if raw else {}
        return resp.status, data
    finally:
        conn.close()


class SherpaActiveRequestsFenceTests(unittest.TestCase):
    def test_sherpa_active_requests_fences_funasr_construction_until_loaded_models_updated(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            funasr_dir = Path(tmp) / "funasr"
            funasr_dir.mkdir()
            (funasr_dir / "encoder_adaptor.int8.onnx").write_bytes(b"e")
            (funasr_dir / "llm.int8.onnx").write_bytes(b"l")
            (funasr_dir / "embedding.int8.onnx").write_bytes(b"m")
            (funasr_dir / "Qwen3-0.6B").mkdir()

            backend = SherpaAudioBackend(funasr_dir=funasr_dir, use_gpu=False)
            backend._tts_engine = object()
            backend._active_model = MODEL_ID_KOKORO_V11

            token = secrets.token_hex(16)
            server = LoopbackAudioServer(token, backend, idle_seconds=0.0)
            port = int(server.server_address[1])
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
            thread.start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)

            status, idle_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(status, 200)
            self.assertEqual(idle_health["active_requests"], 0)
            self.assertEqual(idle_health["loaded_models"], [MODEL_ID_KOKORO_V11])

            construct_entered = threading.Event()
            allow_finish = threading.Event()

            class _FakeOfflineRecognizer:
                @staticmethod
                def from_funasr_nano(**_kwargs: Any) -> Any:
                    construct_entered.set()
                    allow_finish.wait(timeout=5.0)
                    return object()

            fake_mod = types.SimpleNamespace(OfflineRecognizer=_FakeOfflineRecognizer)
            load_result: List[Tuple[int, Dict[str, Any]]] = []
            load_err: List[BaseException] = []

            def _run_load() -> None:
                try:
                    load_result.append(_http_json(port, "POST", "/v1/load", token, {"model": MODEL_ID_FUNASR_NANO}))
                except BaseException as exc:  # pragma: no cover
                    load_err.append(exc)

            with mock.patch.dict(sys.modules, {"sherpa_onnx": fake_mod}):
                worker_thread = threading.Thread(target=_run_load, daemon=True)
                worker_thread.start()
                self.assertTrue(construct_entered.wait(timeout=5.0), "FunASR constructor never entered")

                st_mid, mid_health = _http_json(port, "GET", "/health", token)
                self.assertEqual(st_mid, 200)
                self.assertGreaterEqual(mid_health["active_requests"], 1)
                self.assertEqual(mid_health["loaded_models"], [MODEL_ID_KOKORO_V11])
                self.assertGreaterEqual(backend.health()["active_requests"], 1)

                allow_finish.set()
                worker_thread.join(timeout=5.0)
                self.assertFalse(worker_thread.is_alive())
                self.assertEqual(load_err, [])
                self.assertEqual(load_result[0][0], 200)

            st_after, after_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(st_after, 200)
            self.assertEqual(after_health["active_requests"], 0)
            self.assertIn(MODEL_ID_KOKORO_V11, after_health["loaded_models"])
            self.assertIn(MODEL_ID_FUNASR_NANO, after_health["loaded_models"])

            # Error path must also return active_requests to 0 without leaking.
            st_err, _ = _http_json(port, "POST", "/v1/load", token, {"model": "unknown-model"})
            self.assertEqual(st_err, 400)
            st_post_err, post_err_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(st_post_err, 200)
            self.assertEqual(post_err_health["active_requests"], 0)

            # Unload must return active_requests to 0 only after loaded_models clears.
            st_unload, _ = _http_json(port, "POST", "/v1/unload", token, {"model": MODEL_ID_FUNASR_NANO})
            self.assertEqual(st_unload, 200)
            st_post_unload, post_unload_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(st_post_unload, 200)
            self.assertEqual(post_unload_health["active_requests"], 0)
            self.assertEqual(post_unload_health["loaded_models"], [MODEL_ID_KOKORO_V11])


class MlxActiveRequestsFenceTests(unittest.TestCase):
    def test_mlx_active_requests_fences_v1_load_without_blocking_health(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            asr_dir = Path(tmp) / "asr"
            asr_dir.mkdir()

            backend = MlxAudioBackend(asr_dir=asr_dir)
            backend._tts_model = object()
            backend._active_model = MODEL_ID_QWEN3_TTS_CUSTOMVOICE

            token = secrets.token_hex(16)
            server = LoopbackAudioServer(token, backend, idle_seconds=0.0)
            port = int(server.server_address[1])
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
            thread.start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)

            status, idle_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(status, 200)
            self.assertEqual(idle_health["active_requests"], 0)
            self.assertEqual(idle_health["loaded_models"], [MODEL_ID_QWEN3_TTS_CUSTOMVOICE])

            load_entered = threading.Event()
            allow_finish = threading.Event()

            def _fake_stt_load(_path: str) -> Any:
                load_entered.set()
                allow_finish.wait(timeout=5.0)
                return object()

            fake_stt_mod = types.SimpleNamespace(load=_fake_stt_load)
            fake_mlx_audio_mod = types.SimpleNamespace(stt=fake_stt_mod)

            load_result: List[Tuple[int, Dict[str, Any]]] = []
            load_err: List[BaseException] = []

            def _run_load() -> None:
                try:
                    load_result.append(_http_json(port, "POST", "/v1/load", token, {"model": MODEL_ID_QWEN3_ASR_8BIT}))
                except BaseException as exc:  # pragma: no cover
                    load_err.append(exc)

            with mock.patch.dict(sys.modules, {"mlx_audio": fake_mlx_audio_mod, "mlx_audio.stt": fake_stt_mod}):
                worker_thread = threading.Thread(target=_run_load, daemon=True)
                worker_thread.start()
                self.assertTrue(load_entered.wait(timeout=5.0), "MLX stt.load never entered")

                # /health must return immediately (never blocked on heavy self._lock)
                # and report active_requests >= 1 while load is in flight.
                t0 = time.monotonic()
                st_mid, mid_health = _http_json(port, "GET", "/health", token, timeout=1.5)
                elapsed = time.monotonic() - t0
                self.assertLess(elapsed, 1.0)
                self.assertEqual(st_mid, 200)
                self.assertGreaterEqual(mid_health["active_requests"], 1)
                self.assertGreaterEqual(backend.health()["active_requests"], 1)

                allow_finish.set()
                worker_thread.join(timeout=5.0)
                self.assertFalse(worker_thread.is_alive())
                self.assertEqual(load_err, [])
                self.assertEqual(load_result[0][0], 200)

            st_after, after_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(st_after, 200)
            self.assertEqual(after_health["active_requests"], 0)
            self.assertEqual(after_health["loaded_models"], [MODEL_ID_QWEN3_ASR_8BIT])

            # Error path must not leak active_requests.
            st_err, _ = _http_json(port, "POST", "/v1/load", token, {"model": "unsupported-mlx"})
            self.assertEqual(st_err, 400)
            st_post_err, post_err_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(st_post_err, 200)
            self.assertEqual(post_err_health["active_requests"], 0)


class ONNXActiveRequestsFenceTests(unittest.TestCase):
    def test_onnx_active_requests_fences_embedding_load_without_blocking_health(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runtime = onnx_server.ONNXInferenceRuntime(models_root=Path(tmp))
            runtime._rerank_bundle = {"model_id": ONNX_MODEL_RERANKER_ID, "provider": "CPUExecutionProvider"}
            runtime._active_provider = "CPUExecutionProvider"

            token = secrets.token_hex(16)
            server = onnx_server._ONNXHTTPServer(("127.0.0.1", 0), runtime, token)
            port = int(server.server_address[1])
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
            thread.start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)

            status, idle_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(status, 200)
            self.assertEqual(idle_health["active_requests"], 0)
            self.assertEqual(idle_health["loaded_models"], [ONNX_MODEL_RERANKER_ID])

            load_entered = threading.Event()
            allow_finish = threading.Event()

            def _gated_embed_impl(
                texts: Any,
                *,
                dimensions: Any = None,
                requested_model: Any = None,
                cancel_check: Any = None,
            ) -> Dict[str, Any]:
                _ = (texts, dimensions, requested_model, cancel_check)
                with runtime._lock:
                    load_entered.set()
                    allow_finish.wait(timeout=5.0)
                    with runtime._state_lock:
                        runtime._embed_bundle = {"model_id": ONNX_MODEL_EMBEDDING_ID, "provider": "CPUExecutionProvider"}
                return {
                    "object": "list",
                    "model": ONNX_MODEL_EMBEDDING_ID,
                    "provider": "CPUExecutionProvider",
                    "latency_ms": 1,
                    "data": [{"object": "embedding", "index": 0, "embedding": [1.0, 0.0]}],
                    "usage": {"prompt_tokens": 1, "total_tokens": 1},
                }

            emb_result: List[Tuple[int, Dict[str, Any]]] = []
            emb_err: List[BaseException] = []

            def _run_embed() -> None:
                try:
                    emb_result.append(_http_json(port, "POST", "/v1/embeddings", token, {"input": ["hello"]}))
                except BaseException as exc:  # pragma: no cover
                    emb_err.append(exc)

            with mock.patch.object(runtime, "_embed_impl", side_effect=_gated_embed_impl):
                worker_thread = threading.Thread(target=_run_embed, daemon=True)
                worker_thread.start()
                self.assertTrue(load_entered.wait(timeout=5.0), "ONNX embed never entered")

                # /health must return immediately (not blocked on runtime._lock)
                # and report active_requests >= 1 while embed load is in flight.
                t0 = time.monotonic()
                st_mid, mid_health = _http_json(port, "GET", "/health", token, timeout=1.5)
                elapsed = time.monotonic() - t0
                self.assertLess(elapsed, 1.0)
                self.assertEqual(st_mid, 200)
                self.assertGreaterEqual(mid_health["active_requests"], 1)
                self.assertEqual(mid_health["loaded_models"], [ONNX_MODEL_RERANKER_ID])
                self.assertGreaterEqual(runtime.health()["active_requests"], 1)

                allow_finish.set()
                worker_thread.join(timeout=5.0)
                self.assertFalse(worker_thread.is_alive())
                self.assertEqual(emb_err, [])
                self.assertEqual(emb_result[0][0], 200)

            st_after, after_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(st_after, 200)
            self.assertEqual(after_health["active_requests"], 0)
            self.assertIn(ONNX_MODEL_RERANKER_ID, after_health["loaded_models"])
            self.assertIn(ONNX_MODEL_EMBEDDING_ID, after_health["loaded_models"])

            # Synchronous 400 validation error must clear active_requests BEFORE responding.
            st_400, _ = _http_json(port, "POST", "/v1/embeddings", token, {"input": 123})
            self.assertEqual(st_400, 400)
            st_post_400, post_400_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(st_post_400, 200)
            self.assertEqual(post_400_health["active_requests"], 0)

            st_ocr_400, _ = _http_json(port, "POST", "/v1/ocr", token, {"image_base64": ""})
            self.assertEqual(st_ocr_400, 400)
            st_post_ocr, post_ocr_health = _http_json(port, "GET", "/health", token)
            self.assertEqual(st_post_ocr, 200)
            self.assertEqual(post_ocr_health["active_requests"], 0)

    def test_onnx_client_disconnect_mid_load_keeps_active_requests_nonzero_until_exit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            runtime = onnx_server.ONNXInferenceRuntime(models_root=Path(tmp))
            runtime._rerank_bundle = {"model_id": ONNX_MODEL_RERANKER_ID, "provider": "CPUExecutionProvider"}
            runtime._active_provider = "CPUExecutionProvider"

            token = secrets.token_hex(16)
            server = onnx_server._ONNXHTTPServer(("127.0.0.1", 0), runtime, token)
            port = int(server.server_address[1])
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
            thread.start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)

            load_entered = threading.Event()
            allow_finish = threading.Event()
            handler_finished = threading.Event()

            def _gated_embed_after_disconnect_check(
                texts: Any,
                *,
                dimensions: Any = None,
                requested_model: Any = None,
                cancel_check: Any = None,
            ) -> Dict[str, Any]:
                _ = (texts, dimensions, requested_model, cancel_check)
                try:
                    load_entered.set()
                    allow_finish.wait(timeout=5.0)
                    with runtime._state_lock:
                        runtime._embed_bundle = {"model_id": ONNX_MODEL_EMBEDDING_ID, "provider": "CPUExecutionProvider"}
                    return {
                        "object": "list",
                        "model": ONNX_MODEL_EMBEDDING_ID,
                        "provider": "CPUExecutionProvider",
                        "latency_ms": 1,
                        "data": [{"object": "embedding", "index": 0, "embedding": [1.0, 0.0]}],
                        "usage": {"prompt_tokens": 1, "total_tokens": 1},
                    }
                finally:
                    handler_finished.set()

            with mock.patch.object(runtime, "_embed_impl", side_effect=_gated_embed_after_disconnect_check):
                body = json.dumps({"input": ["hello"]}).encode("utf-8")
                raw_req = (
                    f"POST /v1/embeddings HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{port}\r\n"
                    f"Authorization: Bearer {token}\r\n"
                    f"Content-Type: application/json\r\n"
                    f"Content-Length: {len(body)}\r\n"
                    f"X-Linger-Cancel-On-Close: 1\r\n"
                    f"Connection: close\r\n\r\n"
                ).encode("ascii") + body
                sock = socket.create_connection(("127.0.0.1", port), timeout=5.0)
                sock.sendall(raw_req)
                self.assertTrue(load_entered.wait(timeout=5.0), "ONNX embed handler never entered")

                # Disconnect the client mid-load; worker MUST still report active_requests >= 1.
                sock.close()
                st_mid, mid_health = _http_json(port, "GET", "/health", token, timeout=1.5)
                self.assertEqual(st_mid, 200)
                self.assertGreaterEqual(mid_health["active_requests"], 1)
                self.assertEqual(mid_health["loaded_models"], [ONNX_MODEL_RERANKER_ID])

                allow_finish.set()
                self.assertTrue(handler_finished.wait(timeout=5.0))

            # Wait briefly for do_POST finally to complete after _embed_impl returns.
            deadline = time.monotonic() + 2.0
            final_health: Dict[str, Any] = {}
            while time.monotonic() < deadline:
                st_after, final_health = _http_json(port, "GET", "/health", token)
                self.assertEqual(st_after, 200)
                if final_health.get("active_requests") == 0:
                    break
                time.sleep(0.01)
            self.assertEqual(final_health.get("active_requests"), 0)
            self.assertIn(ONNX_MODEL_EMBEDDING_ID, final_health.get("loaded_models", []))
            self.assertIn(ONNX_MODEL_RERANKER_ID, final_health.get("loaded_models", []))


if __name__ == "__main__":
    unittest.main()
