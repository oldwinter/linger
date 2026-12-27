"""Regression tests for client-disconnect abort propagation in ONNX and audio workers."""

from __future__ import annotations

import base64
import http.client
import io
import json
import os
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest
import wave
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

try:
    import numpy as np
except ImportError:  # pragma: no cover - optional dependency in bare stdlib environments
    np = None  # type: ignore[assignment]

try:
    from PIL import Image
except ImportError:  # pragma: no cover - optional dependency in bare stdlib environments
    Image = None  # type: ignore[assignment]

HAS_NUMPY = np is not None
HAS_NUMPY_PIL = np is not None and Image is not None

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
    ONNX_MODEL_OCR_ID,
    ONNX_MODEL_RERANKER_ID,
)
from localmodels_multimodal.workers import _audio_http, onnx_server  # noqa: E402
from localmodels_multimodal.workers._audio_http import (  # noqa: E402
    ClientDisconnectedError,
    LoopbackAudioServer,
    is_client_socket_disconnected,
)
from localmodels_multimodal.workers.mlx_audio_server import MlxAudioBackend  # noqa: E402
from localmodels_multimodal.workers.sherpa_audio_server import SherpaAudioBackend  # noqa: E402


def _make_tiny_wav_bytes(sample_rate: int = 16000, samples: int = 320) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(struct.pack(f"<{samples}h", *([1000] * samples)))
    return buf.getvalue()


class _FakePort:
    def __init__(self, name: str, shape: Optional[List[Any]] = None) -> None:
        self.name = name
        self.shape = shape or []


class _FakeTokenizer:
    def encode(self, text: str, pair: Optional[str] = None, add_special_tokens: bool = True) -> Any:
        _ = (pair, add_special_tokens)
        count = max(2, min(8, len(text.split()) + 1))
        return type("_Enc", (), {"ids": list(range(1, count + 1))})()

    def token_to_id(self, tok: str) -> int:
        return 1 if tok == "yes" else 0


class _SlowEmbeddingSession:
    def __init__(self, per_batch_delay_s: float = 0.04) -> None:
        self.per_batch_delay_s = per_batch_delay_s
        self.first_batch_started = threading.Event()
        self.allow_continue = threading.Event()
        self.calls = 0
        self.batch_sizes: List[int] = []
        self.lock = threading.Lock()

    def get_inputs(self) -> List[_FakePort]:
        return [_FakePort("input_ids"), _FakePort("attention_mask")]

    def get_outputs(self) -> List[_FakePort]:
        return [_FakePort("last_hidden_state", [1, 4, 4])]

    def run(self, _outputs: object, feed: Dict[str, Any]) -> List[Any]:
        batch, seq = feed["input_ids"].shape
        with self.lock:
            self.calls += 1
            self.batch_sizes.append(int(batch))
            call_num = self.calls
        if call_num == 1:
            self.first_batch_started.set()
            self.allow_continue.wait(timeout=2.0)
        else:
            time.sleep(self.per_batch_delay_s)
        arr = np.ones((batch, seq, 4), dtype=np.float32)
        return [arr]


class _SlowRerankSession:
    def __init__(self, per_doc_delay_s: float = 0.04) -> None:
        self.per_doc_delay_s = per_doc_delay_s
        self.first_doc_started = threading.Event()
        self.allow_continue = threading.Event()
        self.calls = 0
        self.lock = threading.Lock()

    def get_inputs(self) -> List[_FakePort]:
        return [_FakePort("input_ids"), _FakePort("attention_mask")]

    def get_outputs(self) -> List[_FakePort]:
        return [_FakePort("logits", [1, 1])]

    def run(self, _outputs: object, _feed: Dict[str, Any]) -> List[Any]:
        with self.lock:
            self.calls += 1
            call_num = self.calls
        if call_num == 1:
            self.first_doc_started.set()
            self.allow_continue.wait(timeout=2.0)
        else:
            time.sleep(self.per_doc_delay_s)
        return [np.asarray([[0.75]], dtype=np.float32)]


class _MultiBoxOCRDetSession:
    def get_inputs(self) -> List[_FakePort]:
        return [_FakePort("x")]

    def run(self, _outputs: object, feed: Dict[str, Any]) -> List[Any]:
        tensor = feed["x"]
        _, _, h, w = tensor.shape
        prob = np.zeros((1, 1, h, w), dtype=np.float32)
        # Emit 8 well-separated horizontal boxes across the image height.
        for idx in range(8):
            y0 = 4 + idx * 12
            prob[0, 0, y0 : y0 + 6, 8 : w - 8] = 0.95
        return [prob]


class _SlowOCRRecSession:
    def __init__(self, per_box_delay_s: float = 0.04) -> None:
        self.per_box_delay_s = per_box_delay_s
        self.first_box_started = threading.Event()
        self.allow_continue = threading.Event()
        self.calls = 0
        self.lock = threading.Lock()

    def get_inputs(self) -> List[_FakePort]:
        return [_FakePort("x")]

    def run(self, _outputs: object, _feed: Dict[str, Any]) -> List[Any]:
        with self.lock:
            self.calls += 1
            call_num = self.calls
        if call_num == 1:
            self.first_box_started.set()
            self.allow_continue.wait(timeout=2.0)
        else:
            time.sleep(self.per_box_delay_s)
        # Emit CTC probabilities for character index 1 ("A") with high confidence.
        probs = np.zeros((1, 4, 3), dtype=np.float32)
        probs[0, 0, 1] = 0.99
        probs[0, 1:, 0] = 0.99
        return [probs]


def _make_raw_http_post(
    port: int,
    path: str,
    token: str,
    payload: Optional[Dict[str, Any]] = None,
    *,
    raw_body: Optional[bytes] = None,
    content_type: str = "application/json",
    cancel_on_close: Optional[bool] = True,
    extra_headers: Optional[Dict[str, str]] = None,
    connection_header: Optional[str] = "close",
) -> socket.socket:
    body = raw_body if raw_body is not None else json.dumps(payload or {}).encode("utf-8")
    header_lines = [
        f"POST {path} HTTP/1.1",
        f"Host: 127.0.0.1:{port}",
        f"Authorization: Bearer {token}",
        f"Content-Type: {content_type}",
        f"Content-Length: {len(body)}",
    ]
    if connection_header is not None:
        header_lines.append(f"Connection: {connection_header}")
    if cancel_on_close is True:
        header_lines.append("X-Linger-Cancel-On-Close: 1")
    elif cancel_on_close is False:
        header_lines.append("X-Linger-Cancel-On-Close: 0")
    if extra_headers:
        for key, value in extra_headers.items():
            header_lines.append(f"{key}: {value}")
    raw_req = ("\r\n".join(header_lines) + "\r\n\r\n").encode("ascii") + body
    sock = socket.create_connection(("127.0.0.1", port), timeout=5.0)
    sock.sendall(raw_req)
    return sock


def _read_all_socket(sock: socket.socket) -> bytes:
    chunks: List[bytes] = []
    while True:
        data = sock.recv(4096)
        if not data:
            break
        chunks.append(data)
    return b"".join(chunks)


class TestAbortHelpersAndBatchConfig(unittest.TestCase):
    def test_embed_micro_batch_size_default_and_clamping(self) -> None:
        self.assertEqual(onnx_server.DEFAULT_EMBED_MICRO_BATCH_SIZE, 4)
        self.assertEqual(onnx_server._resolve_embed_micro_batch_size("4"), 4)
        self.assertEqual(onnx_server._resolve_embed_micro_batch_size("8"), 8)
        self.assertEqual(onnx_server._resolve_embed_micro_batch_size("0"), 1)
        self.assertEqual(onnx_server._resolve_embed_micro_batch_size("-7"), 1)
        self.assertEqual(onnx_server._resolve_embed_micro_batch_size("128"), 32)
        self.assertEqual(onnx_server._resolve_embed_micro_batch_size("not-a-number"), 4)
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LINGER_ONNX_EMBED_MICRO_BATCH_SIZE", None)
            self.assertEqual(onnx_server._resolve_embed_micro_batch_size(), 4)
        with mock.patch.dict(os.environ, {"LINGER_ONNX_EMBED_MICRO_BATCH_SIZE": "6"}, clear=False):
            self.assertEqual(onnx_server._resolve_embed_micro_batch_size(), 6)
        with mock.patch.dict(os.environ, {"LINGER_ONNX_EMBED_MICRO_BATCH_SIZE": "8"}, clear=False):
            self.assertEqual(onnx_server._resolve_embed_micro_batch_size(), 8)

    def test_should_abort_on_eof_opt_in_contract(self) -> None:
        for fn in (onnx_server._should_abort_on_eof, _audio_http._should_abort_on_eof):
            self.assertTrue(fn({"X-Linger-Cancel-On-Close": "1"}, "HTTP/1.1"))
            self.assertFalse(fn({"X-Linger-Cancel-On-Close": "0", "User-Agent": "Go-http-client/1.1"}, "HTTP/1.1"))
            self.assertTrue(fn({"User-Agent": "Go-http-client/1.1"}, "HTTP/1.1"))
            self.assertFalse(fn({"User-Agent": "Go-http-client/1.1", "Connection": "close"}, "HTTP/1.1"))
            self.assertFalse(fn({"User-Agent": "curl/8.5.0"}, "HTTP/1.1"))
            self.assertFalse(fn({}, "HTTP/1.1"))

    def test_windows_timeout_swap_fallback_serialized_by_lock(self) -> None:
        """Concurrent threads probing without MSG_DONTWAIT must never leak timeout=0.0."""

        class _FakeSock:
            def __init__(self) -> None:
                self._timeout: Optional[float] = 15.0
                self.min_restored_timeout: Optional[float] = 15.0

            def fileno(self) -> int:
                return 3

            def gettimeout(self) -> Optional[float]:
                return self._timeout

            def settimeout(self, val: Optional[float]) -> None:
                self._timeout = val
                if val == 0.0:
                    time.sleep(0.0005)

            def recv(self, _n: int, _flags: int = 0) -> bytes:
                raise BlockingIOError("would block")

        fake_sock = _FakeSock()
        sock_lock = threading.Lock()
        errors: List[Exception] = []

        def _worker() -> None:
            try:
                for _ in range(30):
                    res = is_client_socket_disconnected(fake_sock, allow_eof=True, lock=sock_lock)
                    if res:
                        errors.append(AssertionError("expected False on BlockingIOError"))
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        with (
            mock.patch.object(_audio_http.select, "select", return_value=([fake_sock], [], [])),
            mock.patch.object(_audio_http, "socket", wraps=socket) as sock_mod,
        ):
            delattr(sock_mod, "MSG_DONTWAIT")
            threads = [threading.Thread(target=_worker) for _ in range(4)]
            for th in threads:
                th.start()
            for th in threads:
                th.join(timeout=5.0)

        self.assertEqual(errors, [])
        self.assertEqual(fake_sock.gettimeout(), 15.0, "socket timeout must never be left at 0.0")


class TestONNXServerClientDisconnectAbort(unittest.TestCase):
    def setUp(self) -> None:
        self.td = tempfile.TemporaryDirectory()
        self.root = Path(self.td.name)
        self.runtime = onnx_server.ONNXInferenceRuntime(
            models_root=self.root,
            hardware_accel_mode="cpu",
        )
        self.token = "abort-test-token"
        self.server = onnx_server._ONNXHTTPServer(
            ("127.0.0.1", 0),
            runtime=self.runtime,
            auth_token=self.token,
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.td.cleanup()

    def _post_json(self, path: str, payload: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(
                "POST",
                path,
                body=json.dumps(payload).encode("utf-8"),
                headers={
                    "Authorization": f"Bearer {self.token}",
                    "Content-Type": "application/json",
                },
            )
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw else {}
        finally:
            conn.close()

    @unittest.skipUnless(HAS_NUMPY, "requires numpy")
    def test_embeddings_client_disconnect_aborts_remaining_micro_batches_and_vectorizes(self) -> None:
        sess = _SlowEmbeddingSession(per_batch_delay_s=0.05)
        self.runtime._embed_bundle = {
            "sess": sess,
            "onnx_path": self.root / "embed.onnx",
            "trusted_root": self.root,
            "provider": "CPUExecutionProvider",
            "tokenizer": _FakeTokenizer(),
            "config": {"hidden_size": 4},
            "padding_side": "right",
            "pad_id": 0,
            "eos_id": 2,
            "hidden_size": 4,
            "model_id": ONNX_MODEL_EMBEDDING_ID,
        }

        texts = [f"document item {i}" for i in range(24)]
        # Isolate the default micro-batch assertion from any host env override.
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LINGER_ONNX_EMBED_MICRO_BATCH_SIZE", None)
            # Verify Go-http-client/1.1 keep-alive (controlled Linger client) triggers EOF abort.
            sock = _make_raw_http_post(
                self.port,
                "/v1/embeddings",
                self.token,
                {"input": texts},
                cancel_on_close=None,
                connection_header=None,
                extra_headers={"User-Agent": "Go-http-client/1.1"},
            )
            try:
                self.assertTrue(sess.first_batch_started.wait(timeout=3.0), "first embedding micro-batch did not start")
                disconnect_at = time.monotonic()
                sock.close()
            finally:
                sess.allow_continue.set()

            time.sleep(0.12)
            with sess.lock:
                calls_after_abort = sess.calls
                observed_batches = list(sess.batch_sizes)
            self.assertGreater(len(observed_batches), 0)
            self.assertEqual(
                observed_batches[0],
                4,
                f"expected default vectorized micro-batch size 4 (>1), got {observed_batches}",
            )
            self.assertLessEqual(
                calls_after_abort,
                2,
                f"expected batch abort after <=2 micro-batches out of 6, ran {calls_after_abort}",
            )

            # Very next request on the same worker must succeed cleanly with all items.
            t_next = time.monotonic()
            sess.per_batch_delay_s = 0.0
            status, body = self._post_json("/v1/embeddings", {"input": ["alpha", "beta", "gamma", "delta", "epsilon"]})
            self.assertEqual(status, 200)
            self.assertEqual(len(body.get("data", [])), 5)
            self.assertLess(time.monotonic() - disconnect_at, 1.0)
            self.assertLess(time.monotonic() - t_next, 1.0)

    @unittest.skipUnless(HAS_NUMPY, "requires numpy")
    def test_embeddings_custom_micro_batch_env_override_and_abort(self) -> None:
        sess = _SlowEmbeddingSession(per_batch_delay_s=0.05)
        self.runtime._embed_bundle = {
            "sess": sess,
            "onnx_path": self.root / "embed.onnx",
            "trusted_root": self.root,
            "provider": "CPUExecutionProvider",
            "tokenizer": _FakeTokenizer(),
            "config": {"hidden_size": 4},
            "padding_side": "right",
            "pad_id": 0,
            "eos_id": 2,
            "hidden_size": 4,
            "model_id": ONNX_MODEL_EMBEDDING_ID,
        }

        texts = [f"override item {i}" for i in range(24)]
        with mock.patch.dict(os.environ, {"LINGER_ONNX_EMBED_MICRO_BATCH_SIZE": "8"}, clear=False):
            sock = _make_raw_http_post(
                self.port,
                "/v1/embeddings",
                self.token,
                {"input": texts},
                cancel_on_close=True,
            )
            try:
                self.assertTrue(sess.first_batch_started.wait(timeout=3.0), "first custom micro-batch did not start")
                sock.close()
            finally:
                sess.allow_continue.set()

            time.sleep(0.12)
            with sess.lock:
                calls_after_abort = sess.calls
                observed_batches = list(sess.batch_sizes)
            self.assertGreater(len(observed_batches), 0)
            self.assertEqual(
                observed_batches[0],
                8,
                f"expected overridden micro-batch size 8, got {observed_batches}",
            )
            self.assertLessEqual(
                calls_after_abort,
                2,
                f"expected custom-batch abort after <=2 micro-batches out of 3, ran {calls_after_abort}",
            )

            sess.per_batch_delay_s = 0.0
            status, body = self._post_json("/v1/embeddings", {"input": [f"ok-{i}" for i in range(9)]})
            self.assertEqual(status, 200)
            self.assertEqual(len(body.get("data", [])), 9)

    @unittest.skipUnless(HAS_NUMPY, "requires numpy")
    def test_embeddings_generic_http_client_shut_wr_receives_full_200_response(self) -> None:
        """Generic RFC 9110 client half-closing with SHUT_WR must NOT be aborted."""
        sess = _SlowEmbeddingSession(per_batch_delay_s=0.01)
        sess.allow_continue.set()
        self.runtime._embed_bundle = {
            "sess": sess,
            "onnx_path": self.root / "embed.onnx",
            "trusted_root": self.root,
            "provider": "CPUExecutionProvider",
            "tokenizer": _FakeTokenizer(),
            "config": {"hidden_size": 4},
            "padding_side": "right",
            "pad_id": 0,
            "eos_id": 2,
            "hidden_size": 4,
            "model_id": ONNX_MODEL_EMBEDDING_ID,
        }

        texts = [f"half-close item {i}" for i in range(10)]
        sock = _make_raw_http_post(
            self.port,
            "/v1/embeddings",
            self.token,
            {"input": texts},
            cancel_on_close=None,
            connection_header="close",
            extra_headers={"User-Agent": "GenericClient/1.0"},
        )
        try:
            sock.shutdown(socket.SHUT_WR)
            raw_resp = _read_all_socket(sock)
        finally:
            sock.close()

        self.assertIn(b"200 OK", raw_resp, f"expected full 200 OK after SHUT_WR, got {raw_resp!r}")
        _, _, body_bytes = raw_resp.partition(b"\r\n\r\n")
        parsed = json.loads(body_bytes.decode("utf-8"))
        self.assertEqual(len(parsed.get("data", [])), 10)

    @unittest.skipUnless(HAS_NUMPY, "requires numpy")
    def test_rerank_client_disconnect_aborts_remaining_documents(self) -> None:
        sess = _SlowRerankSession(per_doc_delay_s=0.05)
        self.runtime._rerank_bundle = {
            "sess": sess,
            "onnx_path": self.root / "rerank.onnx",
            "trusted_root": self.root,
            "provider": "CPUExecutionProvider",
            "tokenizer": _FakeTokenizer(),
            "config": {},
            "is_causal_lm": False,
            "yes_id": 1,
            "no_id": 0,
            "pad_id": 0,
            "model_id": ONNX_MODEL_RERANKER_ID,
        }

        docs = [f"candidate passage {i}" for i in range(16)]
        sock = _make_raw_http_post(
            self.port,
            "/v1/rerank",
            self.token,
            {"query": "abort test", "documents": docs},
            cancel_on_close=True,
        )
        try:
            self.assertTrue(sess.first_doc_started.wait(timeout=3.0), "first rerank doc did not start")
            sock.close()
        finally:
            sess.allow_continue.set()

        time.sleep(0.12)
        with sess.lock:
            calls_after_abort = sess.calls
        self.assertLessEqual(
            calls_after_abort,
            2,
            f"expected rerank abort after <=2 docs out of 16, ran {calls_after_abort}",
        )

        sess.per_doc_delay_s = 0.0
        status, body = self._post_json(
            "/v1/rerank",
            {"query": "recovery", "documents": ["doc one", "doc two"]},
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(body.get("results", [])), 2)

    @unittest.skipUnless(HAS_NUMPY_PIL, "requires numpy and Pillow")
    def test_ocr_client_disconnect_aborts_remaining_boxes(self) -> None:
        rec_sess = _SlowOCRRecSession(per_box_delay_s=0.05)
        self.runtime._ocr_bundle = {
            "det_sess": _MultiBoxOCRDetSession(),
            "rec_sess": rec_sess,
            "det_onnx_path": self.root / "det.onnx",
            "rec_onnx_path": self.root / "rec.onnx",
            "trusted_root": self.root,
            "det_input": "x",
            "rec_input": "x",
            "det_cfg": {"thresh": 0.3, "box_thresh": 0.5, "unclip_ratio": 1.0},
            "char_list": ["", "A", " "],
            "provider": "CPUExecutionProvider",
            "det_provider": "CPUExecutionProvider",
            "rec_provider": "CPUExecutionProvider",
            "model_id": ONNX_MODEL_OCR_ID,
        }

        buf = io.BytesIO()
        Image.new("RGB", (128, 128), color=(255, 255, 255)).save(buf, format="PNG")
        img_b64 = base64.b64encode(buf.getvalue()).decode("ascii")

        sock = _make_raw_http_post(
            self.port,
            "/v1/ocr",
            self.token,
            {"image_base64": img_b64},
            cancel_on_close=True,
        )
        try:
            self.assertTrue(rec_sess.first_box_started.wait(timeout=3.0), "first OCR box did not start")
            sock.close()
        finally:
            rec_sess.allow_continue.set()

        time.sleep(0.12)
        with rec_sess.lock:
            calls_after_abort = rec_sess.calls
        self.assertLessEqual(
            calls_after_abort,
            2,
            f"expected OCR abort after <=2 boxes out of 8, ran {calls_after_abort}",
        )

        rec_sess.per_box_delay_s = 0.0
        status, body = self._post_json("/v1/ocr", {"image_base64": img_b64})
        self.assertEqual(status, 200)
        self.assertEqual(len(body.get("lines", [])), 8)


class _FakeSherpaAudio:
    def __init__(self, samples: List[float], sample_rate: int = 24000) -> None:
        self.samples = samples
        self.sample_rate = sample_rate


class _SlowFakeSherpaEngine:
    sample_rate = 24000

    def __init__(self, total_chunks: int = 12, chunk_delay_s: float = 0.05) -> None:
        self.total_chunks = total_chunks
        self.chunk_delay_s = chunk_delay_s
        self.first_chunk_emitted = threading.Event()
        self.paused_before_second_chunk = threading.Event()
        self.allow_continue = threading.Event()
        self.chunks_generated = 0
        self.generate_calls: List[str] = []
        self.finished_event = threading.Event()
        self.lock = threading.Lock()

    def generate(
        self,
        text: str,
        *,
        sid: int = 0,
        speed: float = 1.0,
        callback: Any = None,
    ) -> _FakeSherpaAudio:
        _ = (sid, speed)
        with self.lock:
            self.generate_calls.append(text)
        all_samples: List[float] = []
        chunk = [0.25] * 240
        try:
            for idx in range(self.total_chunks):
                if idx == 1:
                    self.paused_before_second_chunk.set()
                    self.allow_continue.wait(timeout=2.0)
                elif idx > 1:
                    time.sleep(self.chunk_delay_s)
                with self.lock:
                    self.chunks_generated += 1
                all_samples.extend(chunk)
                keep_going = 1
                if callback is not None:
                    keep_going = callback(chunk, float(idx + 1) / float(self.total_chunks))
                if idx == 0:
                    self.first_chunk_emitted.set()
                if keep_going == 0:
                    break
        finally:
            self.finished_event.set()
        return _FakeSherpaAudio(all_samples, sample_rate=self.sample_rate)


class _FakeSherpaRecognizer:
    def __init__(self) -> None:
        self.first_started = threading.Event()
        self.allow_finish = threading.Event()
        self.decode_calls = 0
        self.lock = threading.Lock()

    def create_stream(self) -> Any:
        return type(
            "_Stream",
            (),
            {
                "accept_waveform": lambda self, _sr, _samples: None,
                "result": type("_Res", (), {"text": "hello world", "lang": "en"})(),
            },
        )()

    def decode_stream(self, _stream: Any) -> None:
        with self.lock:
            self.decode_calls += 1
            call_num = self.decode_calls
        if call_num == 1:
            self.first_started.set()
            self.allow_finish.wait(timeout=2.0)


class TestAudioWorkerClientDisconnectAbort(unittest.TestCase):
    def setUp(self) -> None:
        self.td = tempfile.TemporaryDirectory()
        self.backend = SherpaAudioBackend(
            funasr_dir=Path(self.td.name),
            kokoro_dir=Path(self.td.name),
            use_gpu=False,
        )
        self.token = "audio-abort-token"
        self.server = LoopbackAudioServer(
            bearer_token=self.token,
            backend=self.backend,
            idle_seconds=0.0,
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.td.cleanup()

    def _wait_for_server_disconnect(
        self,
        cancel_holder: List[Any],
        *,
        timeout: float = 1.0,
    ) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if cancel_holder and cancel_holder[0]():
                return True
            time.sleep(0.001)
        return bool(cancel_holder and cancel_holder[0]())

    def test_sherpa_stream_tts_client_disconnect_aborts_remaining_chunks(self) -> None:
        engine = _SlowFakeSherpaEngine(total_chunks=12, chunk_delay_s=0.05)
        self.backend._tts_engine = engine
        self.backend._tts_provider = "cpu"
        self.backend._tts_fallback_reason = ""
        self.backend._active_model = MODEL_ID_KOKORO_V11

        cancel_holder: List[Any] = []
        orig_stream = self.backend.synthesize_stream

        def _tracking_stream(*args: Any, **kwargs: Any) -> Any:
            if kwargs.get("cancel_check") is not None:
                cancel_holder.append(kwargs["cancel_check"])
            return orig_stream(*args, **kwargs)

        with mock.patch.object(self.backend, "synthesize_stream", side_effect=_tracking_stream):
            sock = _make_raw_http_post(
                self.port,
                "/v1/tts/synthesize",
                self.token,
                {
                    "text": "long multi-sentence synthesis",
                    "model": MODEL_ID_KOKORO_V11,
                    "voice": "lx_kokoro_zf_001",
                    "stream": True,
                },
                cancel_on_close=True,
            )
            disconnect_at = time.monotonic()
            disconnect_detected = False
            try:
                self.assertTrue(engine.first_chunk_emitted.wait(timeout=3.0), "first TTS chunk did not emit")
                initial = sock.recv(4096)
                self.assertIn(b"200 OK", initial)
                self.assertTrue(
                    engine.paused_before_second_chunk.wait(timeout=3.0),
                    "Sherpa producer did not reach second-chunk barrier",
                )
                disconnect_at = time.monotonic()
                sock.close()
                disconnect_detected = self._wait_for_server_disconnect(cancel_holder, timeout=1.0)
            finally:
                sock.close()
                engine.allow_continue.set()

        self.assertTrue(disconnect_detected, "server did not observe client disconnect before chunk 2")
        self.assertTrue(engine.finished_event.wait(timeout=1.0), "Sherpa TTS producer did not abort")
        abort_tail = time.monotonic() - disconnect_at
        self.assertLess(abort_tail, 0.25, f"expected TTS stream abort tail < 250ms, got {abort_tail:.3f}s")
        with engine.lock:
            self.assertLessEqual(engine.chunks_generated, 2, f"generated {engine.chunks_generated} of 12 chunks")

        # Next TTS request succeeds cleanly.
        recovery_engine = _SlowFakeSherpaEngine(total_chunks=2, chunk_delay_s=0.0)
        recovery_engine.allow_continue.set()
        self.backend._tts_engine = recovery_engine

        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(
                "POST",
                "/v1/tts/synthesize",
                body=json.dumps(
                    {
                        "text": "recovered",
                        "model": MODEL_ID_KOKORO_V11,
                        "voice": "lx_kokoro_zf_001",
                        "stream": False,
                    }
                ).encode("utf-8"),
                headers={
                    "Authorization": f"Bearer {self.token}",
                    "Content-Type": "application/json",
                },
            )
            resp = conn.getresponse()
            body = resp.read()
            self.assertEqual(resp.status, 200)
            self.assertTrue(body.startswith(b"RIFF"))
        finally:
            conn.close()

    def test_sherpa_buffered_tts_client_disconnect_aborts_synthesis(self) -> None:
        engine = _SlowFakeSherpaEngine(total_chunks=12, chunk_delay_s=0.05)
        self.backend._tts_engine = engine
        self.backend._tts_provider = "cpu"
        self.backend._tts_fallback_reason = ""
        self.backend._active_model = MODEL_ID_KOKORO_V11

        cancel_holder: List[Any] = []
        orig_wav = self.backend.synthesize_wav

        def _tracking_wav(*args: Any, **kwargs: Any) -> Any:
            if kwargs.get("cancel_check") is not None:
                cancel_holder.append(kwargs["cancel_check"])
            return orig_wav(*args, **kwargs)

        with mock.patch.object(self.backend, "synthesize_wav", side_effect=_tracking_wav):
            sock = _make_raw_http_post(
                self.port,
                "/v1/tts/synthesize",
                self.token,
                {
                    "text": "buffered synthesis abort test",
                    "model": MODEL_ID_KOKORO_V11,
                    "voice": "lx_kokoro_zf_001",
                    "stream": False,
                },
                cancel_on_close=True,
            )
            disconnect_at = time.monotonic()
            disconnect_detected = False
            try:
                self.assertTrue(engine.first_chunk_emitted.wait(timeout=3.0))
                self.assertTrue(
                    engine.paused_before_second_chunk.wait(timeout=3.0),
                    "Sherpa buffered producer did not reach second-chunk barrier",
                )
                disconnect_at = time.monotonic()
                sock.close()
                disconnect_detected = self._wait_for_server_disconnect(cancel_holder, timeout=1.0)
            finally:
                sock.close()
                engine.allow_continue.set()

        self.assertTrue(disconnect_detected, "server did not observe client disconnect before chunk 2")
        self.assertTrue(engine.finished_event.wait(timeout=1.0))
        self.assertLess(time.monotonic() - disconnect_at, 0.25)
        with engine.lock:
            self.assertLessEqual(engine.chunks_generated, 2)

    def test_audio_generic_http_client_shut_wr_receives_full_200_response(self) -> None:
        """Generic RFC 9110 client half-closing with SHUT_WR must still get WAV and ASR 200."""
        engine = _SlowFakeSherpaEngine(total_chunks=3, chunk_delay_s=0.01)
        engine.allow_continue.set()
        self.backend._tts_engine = engine
        self.backend._tts_provider = "cpu"
        self.backend._tts_fallback_reason = ""
        self.backend._active_model = MODEL_ID_KOKORO_V11

        sock = _make_raw_http_post(
            self.port,
            "/v1/tts/synthesize",
            self.token,
            {
                "text": "half-close wav test",
                "model": MODEL_ID_KOKORO_V11,
                "voice": "lx_kokoro_zf_001",
                "stream": False,
            },
            cancel_on_close=None,
            connection_header="close",
            extra_headers={"User-Agent": "GenericClient/1.0"},
        )
        try:
            sock.shutdown(socket.SHUT_WR)
            raw_resp = _read_all_socket(sock)
        finally:
            sock.close()

        self.assertIn(b"200 OK", raw_resp)
        _, _, wav_body = raw_resp.partition(b"\r\n\r\n")
        self.assertTrue(wav_body.startswith(b"RIFF"), "expected complete WAV payload after SHUT_WR")

        rec = _FakeSherpaRecognizer()
        rec.allow_finish.set()
        self.backend._asr_recognizer = rec
        self.backend._asr_provider = "cpu"
        self.backend._asr_fallback_reason = ""

        asr_sock = _make_raw_http_post(
            self.port,
            f"/v1/asr/transcribe?model={MODEL_ID_FUNASR_NANO}",
            self.token,
            raw_body=_make_tiny_wav_bytes(),
            content_type="audio/wav",
            cancel_on_close=None,
            connection_header="close",
            extra_headers={"User-Agent": "GenericClient/1.0"},
        )
        try:
            asr_sock.shutdown(socket.SHUT_WR)
            raw_asr = _read_all_socket(asr_sock)
        finally:
            asr_sock.close()

        self.assertIn(b"200 OK", raw_asr)
        _, _, asr_body = raw_asr.partition(b"\r\n\r\n")
        parsed = json.loads(asr_body.decode("utf-8"))
        self.assertEqual(parsed.get("text"), "hello world")

    def test_sherpa_queued_tts_cancelled_while_waiting_never_runs_inference(self) -> None:
        """A queued synthesis whose client disconnects behind an active request must never invoke generate()."""
        engine = _SlowFakeSherpaEngine(total_chunks=2, chunk_delay_s=0.0)
        self.backend._tts_engine = engine
        self.backend._tts_provider = "cpu"
        self.backend._tts_fallback_reason = ""
        self.backend._active_model = MODEL_ID_KOKORO_V11

        # Request 1 holds _tts_lock until we release allow_continue.
        first_sock = _make_raw_http_post(
            self.port,
            "/v1/tts/synthesize",
            self.token,
            {
                "text": "req-1-active",
                "model": MODEL_ID_KOKORO_V11,
                "voice": "lx_kokoro_zf_001",
                "stream": False,
            },
            cancel_on_close=True,
        )
        queued_sock = None
        try:
            self.assertTrue(engine.first_chunk_emitted.wait(timeout=3.0), "request 1 did not acquire lock")

            # Request 2 queues behind _tts_lock, then disconnects before lock is released.
            queued_sock = _make_raw_http_post(
                self.port,
                "/v1/tts/synthesize",
                self.token,
                {
                    "text": "req-2-queued-cancelled",
                    "model": MODEL_ID_KOKORO_V11,
                    "voice": "lx_kokoro_zf_001",
                    "stream": False,
                },
                cancel_on_close=True,
            )
            time.sleep(0.05)
            queued_sock.close()
            queued_sock = None
            time.sleep(0.03)

            # Release request 1 so request 2 acquires _tts_lock and checks cancel_check().
            engine.allow_continue.set()
            first_resp = _read_all_socket(first_sock)
            self.assertIn(b"200 OK", first_resp)
        finally:
            engine.allow_continue.set()
            first_sock.close()
            if queued_sock is not None:
                queued_sock.close()

        time.sleep(0.08)
        with engine.lock:
            calls = list(engine.generate_calls)
        self.assertEqual(
            calls,
            ["req-1-active"],
            f"queued cancelled TTS must never call generate(), saw calls={calls}",
        )

    def test_sherpa_queued_asr_cancelled_while_waiting_never_runs_transcription(self) -> None:
        """A queued ASR request whose client disconnects behind an active ASR must never call decode_stream()."""
        rec = _FakeSherpaRecognizer()
        self.backend._asr_recognizer = rec
        self.backend._asr_provider = "cpu"
        self.backend._asr_fallback_reason = ""

        wav_bytes = _make_tiny_wav_bytes()
        first_sock = _make_raw_http_post(
            self.port,
            f"/v1/asr/transcribe?model={MODEL_ID_FUNASR_NANO}",
            self.token,
            raw_body=wav_bytes,
            content_type="audio/wav",
            cancel_on_close=True,
        )
        queued_sock = None
        try:
            self.assertTrue(rec.first_started.wait(timeout=3.0), "first ASR request did not start")

            queued_sock = _make_raw_http_post(
                self.port,
                f"/v1/asr/transcribe?model={MODEL_ID_FUNASR_NANO}",
                self.token,
                raw_body=wav_bytes,
                content_type="audio/wav",
                cancel_on_close=True,
            )
            time.sleep(0.05)
            queued_sock.close()
            queued_sock = None
            time.sleep(0.03)

            rec.allow_finish.set()
            first_resp = _read_all_socket(first_sock)
            self.assertIn(b"200 OK", first_resp)
        finally:
            rec.allow_finish.set()
            first_sock.close()
            if queued_sock is not None:
                queued_sock.close()

        time.sleep(0.08)
        with rec.lock:
            calls = rec.decode_calls
        self.assertEqual(calls, 1, f"queued cancelled ASR must never call decode_stream(), saw {calls}")

    @unittest.skipUnless(HAS_NUMPY, "requires numpy")
    def test_mlx_audio_stream_checks_cancel_before_next_and_closes_generator(self) -> None:
        closed = False
        produced = 0

        class _FakeMlxModel:
            sample_rate = 24000

            def generate_custom_voice(self, **_kwargs: Any) -> Any:
                nonlocal closed, produced

                def _gen() -> Any:
                    nonlocal closed, produced
                    try:
                        for _ in range(10):
                            produced += 1
                            yield type("_Res", (), {"audio": [0.1] * 120, "sample_rate": 24000})()
                    finally:
                        closed = True

                return _gen()

        backend = MlxAudioBackend(asr_dir=Path(self.td.name), tts_dir=Path(self.td.name))
        backend._tts_model = _FakeMlxModel()

        cancelled = False

        def cancel_check() -> bool:
            return cancelled

        chunks = []
        for _meta, pcm in backend.synthesize_stream(
            text="hello mlx abort",
            cancel_check=cancel_check,
        ):
            chunks.append(pcm)
            cancelled = True

        self.assertEqual(len(chunks), 1)
        self.assertTrue(closed, "expected MLX generator to be closed on cancel")
        self.assertEqual(
            produced,
            1,
            f"cancel_check must run before next() so zero extra chunks are generated, got {produced}",
        )

    @unittest.skipUnless(HAS_NUMPY, "requires numpy")
    def test_mlx_audio_queued_tts_and_asr_cancelled_while_waiting_never_run_inference(self) -> None:
        tts_calls = 0
        asr_calls = 0

        class _CountingMlxTTS:
            sample_rate = 24000

            def generate_custom_voice(self, **_kwargs: Any) -> Any:
                nonlocal tts_calls
                tts_calls += 1
                yield type("_Res", (), {"audio": [0.1] * 120, "sample_rate": 24000})()

        class _CountingMlxASR:
            def generate(self, *_args: Any, **_kwargs: Any) -> Any:
                nonlocal asr_calls
                asr_calls += 1
                return type("_Res", (), {"text": "should not run", "language": "en"})()

        backend = MlxAudioBackend(asr_dir=Path(self.td.name), tts_dir=Path(self.td.name))
        backend._tts_model = _CountingMlxTTS()
        backend._asr_model = _CountingMlxASR()

        cancelled_tts = False
        cancelled_asr = False
        tts_err: List[BaseException] = []
        asr_err: List[BaseException] = []

        # Hold backend._lock while both queued requests wait, then mark cancelled before releasing.
        with backend._lock:
            t1 = threading.Thread(
                target=lambda: _capture_exc(
                    tts_err,
                    lambda: backend.synthesize_wav(
                        text="queued mlx tts",
                        model=MODEL_ID_QWEN3_TTS_CUSTOMVOICE,
                        cancel_check=lambda: cancelled_tts,
                    ),
                ),
            )
            t2 = threading.Thread(
                target=lambda: _capture_exc(
                    asr_err,
                    lambda: backend.transcribe(
                        _make_tiny_wav_bytes(),
                        model=MODEL_ID_QWEN3_ASR_8BIT,
                        cancel_check=lambda: cancelled_asr,
                    ),
                ),
            )
            t1.start()
            t2.start()
            time.sleep(0.05)
            cancelled_tts = True
            cancelled_asr = True

        t1.join(timeout=2.0)
        t2.join(timeout=2.0)

        self.assertEqual(tts_calls, 0, "queued cancelled MLX TTS must not run inference")
        self.assertEqual(asr_calls, 0, "queued cancelled MLX ASR must not run inference")
        self.assertEqual(len(tts_err), 1)
        self.assertIsInstance(tts_err[0], ClientDisconnectedError)
        self.assertEqual(len(asr_err), 1)
        self.assertIsInstance(asr_err[0], ClientDisconnectedError)


def _capture_exc(bucket: List[BaseException], fn: Any) -> None:
    try:
        fn()
    except BaseException as exc:  # noqa: BLE001
        bucket.append(exc)


if __name__ == "__main__":
    unittest.main()
