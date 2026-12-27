"""Regression tests for client-disconnect abort propagation in ONNX and audio workers."""

from __future__ import annotations

import base64
import http.client
import io
import json
import socket
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from localmodels_multimodal.catalog_audio import MODEL_ID_KOKORO_V11  # noqa: E402
from localmodels_multimodal.catalog_onnx import (  # noqa: E402
    ONNX_MODEL_EMBEDDING_ID,
    ONNX_MODEL_OCR_ID,
    ONNX_MODEL_RERANKER_ID,
)
from localmodels_multimodal.workers import onnx_server  # noqa: E402
from localmodels_multimodal.workers._audio_http import LoopbackAudioServer  # noqa: E402
from localmodels_multimodal.workers.mlx_audio_server import MlxAudioBackend  # noqa: E402
from localmodels_multimodal.workers.sherpa_audio_server import SherpaAudioBackend  # noqa: E402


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
    def __init__(self, per_item_delay_s: float = 0.04) -> None:
        self.per_item_delay_s = per_item_delay_s
        self.first_item_started = threading.Event()
        self.allow_continue = threading.Event()
        self.calls = 0
        self.lock = threading.Lock()

    def get_inputs(self) -> List[_FakePort]:
        return [_FakePort("input_ids"), _FakePort("attention_mask")]

    def get_outputs(self) -> List[_FakePort]:
        return [_FakePort("last_hidden_state", [1, 4, 4])]

    def run(self, _outputs: object, feed: Dict[str, Any]) -> List[Any]:
        with self.lock:
            self.calls += 1
            call_num = self.calls
        if call_num == 1:
            self.first_item_started.set()
            self.allow_continue.wait(timeout=2.0)
        else:
            time.sleep(self.per_item_delay_s)
        batch, seq = feed["input_ids"].shape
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


def _make_raw_http_post(port: int, path: str, token: str, payload: Dict[str, Any]) -> socket.socket:
    body = json.dumps(payload).encode("utf-8")
    raw_req = (
        f"POST {path} HTTP/1.1\r\n"
        f"Host: 127.0.0.1:{port}\r\n"
        f"Authorization: Bearer {token}\r\n"
        "Content-Type: application/json\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Connection: close\r\n"
        "\r\n"
    ).encode("ascii") + body
    sock = socket.create_connection(("127.0.0.1", port), timeout=5.0)
    sock.sendall(raw_req)
    return sock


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

    def test_embeddings_client_disconnect_aborts_remaining_batch_items(self) -> None:
        sess = _SlowEmbeddingSession(per_item_delay_s=0.05)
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

        texts = [f"document item {i}" for i in range(16)]
        sock = _make_raw_http_post(self.port, "/v1/embeddings", self.token, {"input": texts})
        try:
            self.assertTrue(sess.first_item_started.wait(timeout=3.0), "first embedding item did not start")
            # Drop the client TCP socket while item 1 is running.
            disconnect_at = time.monotonic()
            sock.close()
        finally:
            sess.allow_continue.set()

        # Give the handler thread a brief window to notice EOF between items and exit.
        time.sleep(0.12)
        with sess.lock:
            calls_after_abort = sess.calls
        self.assertLessEqual(
            calls_after_abort,
            2,
            f"expected batch abort after <=2 items out of 16, ran {calls_after_abort}",
        )

        # Very next request on the same worker must succeed cleanly with all items.
        t_next = time.monotonic()
        sess.per_item_delay_s = 0.0
        status, body = self._post_json("/v1/embeddings", {"input": ["alpha", "beta", "gamma"]})
        self.assertEqual(status, 200)
        self.assertEqual(len(body.get("data", [])), 3)
        self.assertLess(time.monotonic() - disconnect_at, 1.0)
        self.assertLess(time.monotonic() - t_next, 1.0)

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

        sock = _make_raw_http_post(self.port, "/v1/ocr", self.token, {"image_base64": img_b64})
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
        self.allow_continue = threading.Event()
        self.chunks_generated = 0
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
        _ = (text, sid, speed)
        all_samples: List[float] = []
        chunk = [0.25] * 240
        try:
            for idx in range(self.total_chunks):
                if idx == 1:
                    self.allow_continue.wait(timeout=2.0)
                elif idx > 1:
                    time.sleep(self.chunk_delay_s)
                with self.lock:
                    self.chunks_generated += 1
                all_samples.extend(chunk)
                if idx == 0:
                    self.first_chunk_emitted.set()
                if callback is not None:
                    keep_going = callback(chunk, float(idx + 1) / float(self.total_chunks))
                    if keep_going == 0:
                        break
        finally:
            self.finished_event.set()
        return _FakeSherpaAudio(all_samples, sample_rate=self.sample_rate)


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

    def test_sherpa_stream_tts_client_disconnect_aborts_remaining_chunks(self) -> None:
        engine = _SlowFakeSherpaEngine(total_chunks=12, chunk_delay_s=0.05)
        self.backend._tts_engine = engine
        self.backend._tts_provider = "cpu"
        self.backend._tts_fallback_reason = ""
        self.backend._active_model = MODEL_ID_KOKORO_V11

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
        )
        disconnect_at = time.monotonic()
        try:
            self.assertTrue(engine.first_chunk_emitted.wait(timeout=3.0), "first TTS chunk did not emit")
            # Read response headers + first chunk bytes so streaming is established.
            initial = sock.recv(4096)
            self.assertIn(b"200 OK", initial)
            disconnect_at = time.monotonic()
        finally:
            sock.close()
            engine.allow_continue.set()

        self.assertTrue(engine.finished_event.wait(timeout=1.0), "Sherpa TTS producer did not abort")
        abort_tail = time.monotonic() - disconnect_at
        self.assertLess(abort_tail, 0.25, f"expected TTS stream abort tail < 250ms, got {abort_tail:.3f}s")
        with engine.lock:
            self.assertLessEqual(engine.chunks_generated, 3, f"generated {engine.chunks_generated} of 12 chunks")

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
        )
        disconnect_at = time.monotonic()
        try:
            self.assertTrue(engine.first_chunk_emitted.wait(timeout=3.0))
            disconnect_at = time.monotonic()
        finally:
            sock.close()
            engine.allow_continue.set()

        self.assertTrue(engine.finished_event.wait(timeout=1.0))
        self.assertLess(time.monotonic() - disconnect_at, 0.25)
        with engine.lock:
            self.assertLessEqual(engine.chunks_generated, 2)

    def test_mlx_audio_stream_cancels_and_closes_generator(self) -> None:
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
        self.assertLessEqual(produced, 2)


if __name__ == "__main__":
    unittest.main()
