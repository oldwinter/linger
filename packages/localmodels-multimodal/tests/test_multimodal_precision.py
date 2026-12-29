"""Post-P0-5 multimodal precision regression tests for ONNX and audio workers."""

from __future__ import annotations

import base64
import io
import json
import secrets
import struct
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple
from unittest import mock

try:
    import numpy as np
except ImportError:  # pragma: no cover
    np = None  # type: ignore[assignment]

try:
    from PIL import Image
except ImportError:  # pragma: no cover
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
)
from localmodels_multimodal.workers import _audio_http, onnx_server  # noqa: E402
from localmodels_multimodal.workers._audio_http import (  # noqa: E402
    LoopbackAudioServer,
    decode_wav_to_mono_float32,
    encode_pcm16_wav,
)
from localmodels_multimodal.workers.mlx_audio_server import MlxAudioBackend  # noqa: E402
from localmodels_multimodal.workers.sherpa_audio_server import SherpaAudioBackend  # noqa: E402


def _build_raw_wav(
    *,
    audio_format: int = 1,
    nchannels: int = 1,
    sample_rate: int = 16000,
    bits_per_sample: int = 16,
    block_align: Optional[int] = None,
    declared_data_size: int = 4,
    actual_data: bytes = b"\x01\x00\x02\x00",
    riff_size_override: Optional[int] = None,
    trailing_bytes: bytes = b"",
) -> bytes:
    sampwidth = bits_per_sample // 8 if bits_per_sample > 0 else 0
    eff_block_align = (
        block_align if block_align is not None else (nchannels * sampwidth)
    )
    byte_rate = sample_rate * eff_block_align
    fmt_payload = struct.pack(
        "<HHIIHH",
        audio_format,
        nchannels,
        sample_rate,
        byte_rate,
        eff_block_align,
        bits_per_sample,
    )
    fmt_chunk = b"fmt " + struct.pack("<I", len(fmt_payload)) + fmt_payload
    data_header = b"data" + struct.pack("<I", declared_data_size)
    riff_size = (
        riff_size_override
        if riff_size_override is not None
        else (4 + len(fmt_chunk) + 8 + declared_data_size)
    )
    return (
        b"RIFF"
        + struct.pack("<I", riff_size)
        + b"WAVE"
        + fmt_chunk
        + data_header
        + actual_data
        + trailing_bytes
    )


class _FakePort:
    def __init__(self, name: str, shape: Optional[List[Any]] = None) -> None:
        self.name = name
        self.shape = shape or []


class _ExactIDsTokenizer:
    """Deterministic tokenizer mapping test markers directly to exact ID lists."""

    def __init__(self, mapping: Dict[str, List[int]]) -> None:
        self._mapping = mapping

    def encode(
        self,
        text: str,
        pair: Optional[str] = None,
        add_special_tokens: bool = True,
    ) -> Any:
        _ = (pair, add_special_tokens)
        ids = list(self._mapping[text])
        return type("_Enc", (), {"ids": ids})()


class _RecordingEmbedSession:
    def __init__(self, max_allowed_seq_len: int = 2048) -> None:
        self.max_allowed_seq_len = max_allowed_seq_len
        self.seen_input_ids: List[Any] = []
        self.seen_attention_masks: List[Any] = []

    def get_inputs(self) -> List[_FakePort]:
        return [
            _FakePort("input_ids"),
            _FakePort("attention_mask"),
            _FakePort("position_ids"),
        ]

    def get_outputs(self) -> List[_FakePort]:
        return [_FakePort("last_hidden_state", [1, 4, 4])]

    def run(self, _outputs: object, feed: Dict[str, Any]) -> List[Any]:
        input_ids = feed["input_ids"]
        batch, seq_len = input_ids.shape
        if seq_len > self.max_allowed_seq_len:
            raise RuntimeError(
                f"ONNX sequence length {seq_len} exceeds max_position_embeddings {self.max_allowed_seq_len}"
            )
        self.seen_input_ids.append(input_ids.copy())
        self.seen_attention_masks.append(feed["attention_mask"].copy())
        out = np.ones((batch, seq_len, 4), dtype=np.float32)
        return [out]


class TestItem1EmbeddingTruncationPrecision(unittest.TestCase):
    @unittest.skipUnless(HAS_NUMPY, "requires numpy")
    def test_embedding_2048_plus_eos_never_overflows_to_2049_and_preserves_bos_eos(
        self,
    ) -> None:
        bos_id = 151644
        eos_id = 151643
        pad_id = 0
        mapping = {
            "short_plain": [11, 12, 13],
            "short_with_bos": [bos_id, 21, 22, 23],
            "short_with_bos_eos": [bos_id, 31, 32, eos_id],
            "exact_2047_no_eos": list(range(100, 100 + 2047)),
            "exact_2048_no_eos": list(range(100, 100 + 2048)),
            "exact_2048_with_bos_no_eos": [bos_id] + list(range(100, 100 + 2047)),
            "over_2600_with_bos_and_eos": [bos_id]
            + list(range(100, 100 + 2598))
            + [eos_id],
        }
        sess = _RecordingEmbedSession(max_allowed_seq_len=onnx_server.MAX_EMBED_SEQ_TOKENS)
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            rt = onnx_server.ONNXInferenceRuntime(
                models_root=root, hardware_accel_mode="cpu"
            )
            rt._embed_bundle = {
                "sess": sess,
                "onnx_path": root / "embed.onnx",
                "trusted_root": root,
                "provider": "CPUExecutionProvider",
                "tokenizer": _ExactIDsTokenizer(mapping),
                "config": {"hidden_size": 4, "max_position_embeddings": 32768},
                "padding_side": "right",
                "pad_id": pad_id,
                "eos_id": eos_id,
                "hidden_size": 4,
                "model_id": ONNX_MODEL_EMBEDDING_ID,
            }

            with mock.patch.dict(
                "os.environ", {"LINGER_ONNX_EMBED_MICRO_BATCH_SIZE": "1"}, clear=False
            ):
                res = rt.embed(
                    [
                        "short_plain",
                        "short_with_bos",
                        "short_with_bos_eos",
                        "exact_2047_no_eos",
                        "exact_2048_no_eos",
                        "exact_2048_with_bos_no_eos",
                        "over_2600_with_bos_and_eos",
                    ]
                )

            self.assertEqual(len(res["data"]), 7)
            seqs = [arr[0].tolist() for arr in sess.seen_input_ids]
            for seq in seqs:
                self.assertLessEqual(len(seq), 2048)
                self.assertEqual(seq[-1], eos_id)

            # 1) short_plain -> [11, 12, 13, eos_id]
            self.assertEqual(seqs[0], [11, 12, 13, eos_id])
            # 2) short_with_bos -> [bos_id, 21, 22, 23, eos_id]
            self.assertEqual(seqs[1], [bos_id, 21, 22, 23, eos_id])
            # 3) short_with_bos_eos -> [bos_id, 31, 32, eos_id] (no duplicate EOS)
            self.assertEqual(seqs[2], [bos_id, 31, 32, eos_id])
            # 4) exact_2047_no_eos -> 2047 + EOS == 2048
            self.assertEqual(len(seqs[3]), 2048)
            self.assertEqual(seqs[3][-2:], [100 + 2046, eos_id])
            # 5) exact_2048_no_eos -> truncated to 2047 BEFORE EOS -> 2048 (NOT 2049!)
            self.assertEqual(len(seqs[4]), 2048)
            self.assertEqual(seqs[4][0], 100)
            self.assertEqual(seqs[4][-2:], [100 + 2046, eos_id])
            # 6) exact_2048_with_bos_no_eos -> BOS preserved at 0, EOS at -1, len == 2048
            self.assertEqual(len(seqs[5]), 2048)
            self.assertEqual(seqs[5][0], bos_id)
            self.assertEqual(seqs[5][-2:], [100 + 2045, eos_id])
            # 7) over_2600_with_bos_and_eos -> BOS preserved at 0, EOS at -1, len == 2048
            self.assertEqual(len(seqs[6]), 2048)
            self.assertEqual(seqs[6][0], bos_id)
            self.assertEqual(seqs[6][-2:], [100 + 2045, eos_id])

    @unittest.skipUnless(HAS_NUMPY, "requires numpy")
    def test_embedding_respects_smaller_model_max_position_embeddings_and_sep_token(
        self,
    ) -> None:
        # Subcase A: model config with max_position_embeddings=512 and eos_id=2
        sess_512 = _RecordingEmbedSession(max_allowed_seq_len=512)
        mapping_512 = {
            "exact_512": list(range(10, 10 + 512)),
            "over_700": list(range(10, 10 + 700)),
        }
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            rt = onnx_server.ONNXInferenceRuntime(
                models_root=root, hardware_accel_mode="cpu"
            )
            rt._embed_bundle = {
                "sess": sess_512,
                "onnx_path": root / "embed512.onnx",
                "trusted_root": root,
                "provider": "CPUExecutionProvider",
                "tokenizer": _ExactIDsTokenizer(mapping_512),
                "config": {"hidden_size": 4, "max_position_embeddings": 512},
                "padding_side": "left",
                "pad_id": 0,
                "eos_id": 2,
                "hidden_size": 4,
                "model_id": ONNX_MODEL_EMBEDDING_ID,
            }
            res = rt.embed(["exact_512", "over_700"])
            self.assertEqual(len(res["data"]), 2)
            batch_ids = sess_512.seen_input_ids[0]
            self.assertEqual(batch_ids.shape, (2, 512))
            self.assertEqual(int(batch_ids[0, -1]), 2)
            self.assertEqual(int(batch_ids[1, -1]), 2)

        # Subcase B: encoder-only model with eos_id=None and [CLS]=101 ... [SEP]=102
        sess_bert = _RecordingEmbedSession(max_allowed_seq_len=512)
        mapping_bert = {
            "bert_over": [101] + list(range(1000, 1600)) + [102],
        }
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            rt_b = onnx_server.ONNXInferenceRuntime(
                models_root=root, hardware_accel_mode="cpu"
            )
            rt_b._embed_bundle = {
                "sess": sess_bert,
                "onnx_path": root / "bert.onnx",
                "trusted_root": root,
                "provider": "CPUExecutionProvider",
                "tokenizer": _ExactIDsTokenizer(mapping_bert),
                "config": {
                    "hidden_size": 4,
                    "max_position_embeddings": 512,
                    "sep_token_id": 102,
                },
                "padding_side": "right",
                "pad_id": 0,
                "eos_id": None,
                "sep_id": 102,
                "hidden_size": 4,
                "model_id": ONNX_MODEL_EMBEDDING_ID,
            }
            rt_b.embed(["bert_over"])
            bert_row = sess_bert.seen_input_ids[0][0].tolist()
            self.assertEqual(len(bert_row), 512)
            self.assertEqual(bert_row[0], 101)
            self.assertEqual(bert_row[-1], 102)


class TestItem2OCRMixedEPTelemetry(unittest.TestCase):
    @unittest.skipUnless(HAS_NUMPY_PIL, "requires numpy and Pillow")
    def test_ocr_mixed_ep_reports_accurate_stage_and_aggregated_providers_without_cpu_collapse(
        self,
    ) -> None:
        class _DetSession:
            def get_inputs(self) -> List[_FakePort]:
                return [_FakePort("det_x")]

            def run(self, _outputs: object, feed: Dict[str, Any]) -> List[Any]:
                _, _, h, w = feed["det_x"].shape
                prob = np.zeros((1, 1, h, w), dtype=np.float32)
                prob[0, 0, 8:24, 8 : w - 8] = 0.95
                return [prob]

        class _FailingCoreMLRecSession:
            def get_inputs(self) -> List[_FakePort]:
                return [_FakePort("rec_x")]

            def run(self, _outputs: object, _feed: Dict[str, Any]) -> List[Any]:
                raise RuntimeError("CoreML dynamic width unsupported")

        class _CPURecSession:
            def get_inputs(self) -> List[_FakePort]:
                return [_FakePort("rec_cpu_x")]

            def run(self, _outputs: object, _feed: Dict[str, Any]) -> List[Any]:
                probs = np.zeros((1, 4, 3), dtype=np.float32)
                probs[0, 0, 1] = 0.99
                probs[0, 1:, 0] = 0.99
                return [probs]

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            det_path = root / "det.onnx"
            rec_path = root / "rec.onnx"
            det_path.write_bytes(b"det")
            rec_path.write_bytes(b"rec")

            rt = onnx_server.ONNXInferenceRuntime(
                models_root=root, hardware_accel_mode="gpu"
            )
            rt._ocr_bundle = {
                "det_sess": _DetSession(),
                "rec_sess": _FailingCoreMLRecSession(),
                "det_onnx_path": det_path,
                "rec_onnx_path": rec_path,
                "trusted_root": root,
                "det_input": "det_x",
                "rec_input": "rec_x",
                "det_cfg": {"thresh": 0.3, "box_thresh": 0.5, "unclip_ratio": 1.0},
                "char_list": ["", "A", " "],
                "provider": "CoreMLExecutionProvider",
                "det_provider": "CoreMLExecutionProvider",
                "rec_provider": "CoreMLExecutionProvider",
                "model_id": ONNX_MODEL_OCR_ID,
            }
            rt._active_provider = "CoreMLExecutionProvider"

            buf = io.BytesIO()
            Image.new("RGB", (64, 64), color=(255, 255, 255)).save(buf, format="PNG")
            img_bytes = buf.getvalue()

            with mock.patch.object(
                rt, "_create_cpu_session", return_value=_CPURecSession()
            ):
                ocr_res = rt.ocr(img_bytes)

            self.assertEqual(ocr_res["text"], "A")
            # Must NOT collapse mixed CoreML+CPU execution into "CPUExecutionProvider"!
            self.assertNotEqual(ocr_res["provider"], "CPUExecutionProvider")
            self.assertEqual(
                ocr_res["provider"],
                "CoreMLExecutionProvider+CPUExecutionProvider",
            )
            self.assertTrue(ocr_res.get("mixed_providers"))
            self.assertEqual(
                ocr_res.get("providers"),
                {
                    "det": "CoreMLExecutionProvider",
                    "rec": "CPUExecutionProvider",
                },
            )
            self.assertEqual(ocr_res.get("det_provider"), "CoreMLExecutionProvider")
            self.assertEqual(ocr_res.get("rec_provider"), "CPUExecutionProvider")

            health = rt.health()
            self.assertEqual(
                health["provider"],
                "CoreMLExecutionProvider+CPUExecutionProvider",
            )
            self.assertTrue(health.get("mixed_providers"))
            self.assertEqual(
                health.get("ocr_providers"),
                {
                    "det": "CoreMLExecutionProvider",
                    "rec": "CPUExecutionProvider",
                },
            )
            self.assertEqual(
                health.get("model_providers"),
                {ONNX_MODEL_OCR_ID: "CoreMLExecutionProvider+CPUExecutionProvider"},
            )


class TestItem3And4AudioPrecision(unittest.TestCase):
    def _post_raw(
        self,
        base_url: str,
        path: str,
        token: str,
        body: bytes,
        content_type: str = "application/json",
    ) -> Tuple[int, Dict[str, str], bytes]:
        req = urllib.request.Request(
            f"{base_url}{path}",
            data=body,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": content_type,
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, dict(resp.headers.items()), resp.read()
        except urllib.error.HTTPError as err:
            try:
                return err.code, dict(err.headers.items()), err.read()
            finally:
                err.close()

    def test_asr_rejects_truncated_unaligned_invalid_and_zero_frame_wav_with_400(
        self,
    ) -> None:
        bad_wavs: List[Tuple[str, bytes]] = [
            (
                "truncated_header_only_declares_32000_bytes",
                _build_raw_wav(declared_data_size=32000, actual_data=b""),
            ),
            (
                "truncated_100_of_32000_bytes",
                _build_raw_wav(declared_data_size=32000, actual_data=b"\x00" * 100),
            ),
            (
                "forged_riff_size_with_truncated_data_chunk",
                _build_raw_wav(
                    declared_data_size=32000,
                    actual_data=b"\x00" * 100,
                    riff_size_override=36 + 100,
                ),
            ),
            (
                "mono_pcm16_odd_declared_data_size_101",
                _build_raw_wav(declared_data_size=101, actual_data=b"\x00" * 101),
            ),
            (
                "stereo_pcm16_non_frame_aligned_102_bytes",
                _build_raw_wav(
                    nchannels=2,
                    bits_per_sample=16,
                    declared_data_size=102,
                    actual_data=b"\x00" * 102,
                ),
            ),
            (
                "trailing_unaligned_garbage_after_riff",
                _build_raw_wav(
                    declared_data_size=4,
                    actual_data=b"\x01\x00\x02\x00",
                    trailing_bytes=b"\xff\xfe\xfd",
                ),
            ),
            (
                "zero_audio_frames",
                _build_raw_wav(declared_data_size=0, actual_data=b""),
            ),
            (
                "channels_zero",
                _build_raw_wav(
                    nchannels=0,
                    block_align=2,
                    declared_data_size=4,
                    actual_data=b"\x00" * 4,
                ),
            ),
            (
                "bits_per_sample_zero",
                _build_raw_wav(
                    bits_per_sample=0,
                    block_align=2,
                    declared_data_size=4,
                    actual_data=b"\x00" * 4,
                ),
            ),
            (
                "sample_rate_zero",
                _build_raw_wav(
                    sample_rate=0,
                    declared_data_size=4,
                    actual_data=b"\x00" * 4,
                ),
            ),
            (
                "block_align_mismatch",
                _build_raw_wav(
                    nchannels=2,
                    bits_per_sample=16,
                    block_align=2,
                    declared_data_size=8,
                    actual_data=b"\x00" * 8,
                ),
            ),
        ]

        for label, bad_wav in bad_wavs:
            with self.subTest(decoder_case=label):
                with self.assertRaises(
                    ValueError, msg=f"expected ValueError for {label}"
                ):
                    decode_wav_to_mono_float32(bad_wav)

        # Both MLX and Sherpa HTTP workers must reject every corrupt WAV with HTTP 400
        # BEFORE attempting to load ASR model weights from disk.
        for backend, model_id in (
            (MlxAudioBackend(), MODEL_ID_QWEN3_ASR_8BIT),
            (SherpaAudioBackend(use_gpu=False), MODEL_ID_FUNASR_NANO),
        ):
            token = secrets.token_hex(24)
            srv = LoopbackAudioServer(token, backend, idle_seconds=0.0)
            th = threading.Thread(target=srv.serve_forever, daemon=True)
            th.start()
            host, port = srv.server_address[:2]
            base_url = f"http://{host}:{port}"
            try:
                for label, bad_wav in bad_wavs:
                    with self.subTest(model=model_id, http_case=label):
                        st, _, raw = self._post_raw(
                            base_url,
                            f"/v1/asr/transcribe?model={model_id}",
                            token,
                            bad_wav,
                            content_type="audio/wav",
                        )
                        self.assertEqual(
                            st,
                            400,
                            f"expected HTTP 400 for {model_id}/{label}, got {st}: {raw!r}",
                        )
            finally:
                srv.shutdown()
                srv.server_close()
                th.join(timeout=2.0)

    def test_tts_rejects_zero_sample_and_odd_byte_pcm16_outputs(self) -> None:
        # 1. encode_pcm16_wav must reject odd-byte PCM16 buffers.
        with self.assertRaises(ValueError):
            encode_pcm16_wav(b"\x01\x02\x03", 24000)

        # 2. SherpaAudioBackend.synthesize_wav must raise RuntimeError when Kokoro emits 0 samples.
        class _EmptyKokoroEngine:
            sample_rate = 24000

            def generate(
                self,
                text: str,
                sid: int = 0,
                speed: float = 1.0,
                callback: Any = None,
            ) -> Any:
                _ = (text, sid, speed, callback)
                return type("_EmptyAudio", (), {"samples": [], "sample_rate": 24000})()

        sherpa_b = SherpaAudioBackend(use_gpu=False)
        sherpa_b._ensure_kokoro = lambda: (_EmptyKokoroEngine(), "cpu", "")  # type: ignore[method-assign]
        with self.assertRaises(RuntimeError):
            sherpa_b.synthesize_wav(text="...", model=MODEL_ID_KOKORO_V11)

        # 3. LoopbackAudioServer must reject header-only 0-frame WAV, empty-chunk stream, and 1-byte odd stream.
        class _BrokenTtsBackend:
            mode = "empty_wav"

            def health(self) -> Dict[str, Any]:
                return {"ok": True}

            def unload(self, model: str = "") -> None:
                _ = model

            def synthesize_wav(self, **_kwargs: Any) -> Dict[str, Any]:
                return {
                    "wav_bytes": encode_pcm16_wav(b"", 24000),
                    "sample_rate": 24000,
                    "duration_ms": 0,
                    "latency_ms": 1,
                    "first_chunk_ms": 1,
                    "model": MODEL_ID_KOKORO_V11,
                    "voice": "lx_kokoro_zf_001",
                    "provider": "cpu",
                    "effective_device": "cpu",
                    "fallback_reason": "",
                }

            def synthesize_stream(
                self, **_kwargs: Any
            ) -> Iterator[Tuple[Dict[str, Any], bytes]]:
                meta = {
                    "sample_rate": 24000,
                    "first_chunk_ms": 1,
                    "model": MODEL_ID_KOKORO_V11,
                    "voice": "lx_kokoro_zf_001",
                    "provider": "cpu",
                    "effective_device": "cpu",
                    "fallback_reason": "",
                }
                if self.mode == "empty_chunk_stream":
                    yield meta, b""
                elif self.mode == "odd_single_byte_stream":
                    yield meta, b"\x7f"

        backend = _BrokenTtsBackend()
        token = secrets.token_hex(24)
        srv = LoopbackAudioServer(token, backend, idle_seconds=0.0)
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        host, port = srv.server_address[:2]
        base_url = f"http://{host}:{port}"
        try:
            # 3a: Header-only 0-frame WAV from synthesize_wav -> HTTP 500
            st, _, raw = self._post_raw(
                base_url,
                "/v1/tts/synthesize",
                token,
                json.dumps(
                    {"model": MODEL_ID_KOKORO_V11, "text": "hi", "stream": False}
                ).encode("utf-8"),
            )
            self.assertGreaterEqual(st, 500, f"expected >=500 for 0-frame WAV, got {st}: {raw!r}")

            # 3b: Streaming generator yielding (meta, b"") -> HTTP 500 EMPTY_AUDIO (NOT HTTP 200 empty stream!)
            backend.mode = "empty_chunk_stream"
            st, _, raw = self._post_raw(
                base_url,
                "/v1/tts/synthesize",
                token,
                json.dumps(
                    {"model": MODEL_ID_KOKORO_V11, "text": "hi", "stream": True}
                ).encode("utf-8"),
            )
            self.assertEqual(st, 500, f"expected 500 for empty-chunk TTS stream, got {st}: {raw!r}")
            self.assertEqual(json.loads(raw).get("code"), "EMPTY_AUDIO")

            # 3c: Streaming generator yielding 1 odd byte -> HTTP 500 TRUNCATED_AUDIO
            backend.mode = "odd_single_byte_stream"
            st, _, raw = self._post_raw(
                base_url,
                "/v1/tts/synthesize",
                token,
                json.dumps(
                    {"model": MODEL_ID_KOKORO_V11, "text": "hi", "stream": True}
                ).encode("utf-8"),
            )
            self.assertEqual(st, 500, f"expected 500 for 1-byte odd TTS stream, got {st}: {raw!r}")
            self.assertEqual(json.loads(raw).get("code"), "TRUNCATED_AUDIO")
        finally:
            srv.shutdown()
            srv.server_close()
            th.join(timeout=2.0)


KSDATAFORMAT_SUBTYPE_PCM_LE = (
    b"\x01\x00\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"
)
KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_LE = (
    b"\x03\x00\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"
)


def _build_extensible_or_streaming_wav(
    *,
    audio_format: int = 0xFFFE,
    nchannels: int = 1,
    sample_rate: int = 16000,
    bits_per_sample: int = 16,
    block_align: Optional[int] = None,
    cb_size: int = 22,
    valid_bits_per_sample: Optional[int] = None,
    channel_mask: int = 0x4,
    subformat_guid: bytes = KSDATAFORMAT_SUBTYPE_PCM_LE,
    extra_fmt_bytes: bytes = b"",
    fmt_payload_override: Optional[bytes] = None,
    pre_data_chunks: bytes = b"",
    declared_data_size: int = 4,
    actual_data: bytes = b"\x00\x40\x00\xc0",
    riff_size_override: Optional[int] = None,
) -> bytes:
    sampwidth = bits_per_sample // 8 if bits_per_sample > 0 else 0
    eff_block_align = (
        block_align if block_align is not None else (nchannels * sampwidth)
    )
    byte_rate = sample_rate * eff_block_align
    if fmt_payload_override is not None:
        fmt_payload = fmt_payload_override
    elif audio_format == 1:
        fmt_payload = struct.pack(
            "<HHIIHH",
            audio_format,
            nchannels,
            sample_rate,
            byte_rate,
            eff_block_align,
            bits_per_sample,
        )
    else:
        eff_valid_bits = (
            bits_per_sample
            if valid_bits_per_sample is None
            else valid_bits_per_sample
        )
        fmt_payload = (
            struct.pack(
                "<HHIIHHHH",
                audio_format,
                nchannels,
                sample_rate,
                byte_rate,
                eff_block_align,
                bits_per_sample,
                cb_size,
                eff_valid_bits,
            )
            + struct.pack("<I", channel_mask)
            + subformat_guid
            + extra_fmt_bytes
        )
    fmt_chunk = b"fmt " + struct.pack("<I", len(fmt_payload)) + fmt_payload
    if len(fmt_payload) & 1:
        fmt_chunk += b"\x00"
    data_header = b"data" + struct.pack("<I", declared_data_size)
    body = b"WAVE" + fmt_chunk + pre_data_chunks + data_header + actual_data
    riff_size = len(body) if riff_size_override is None else riff_size_override
    return b"RIFF" + struct.pack("<I", riff_size) + body


class TestR2FindingsSurgicalClosure(unittest.TestCase):
    def test_p2_1_wave_format_extensible_pcm_matrix(self) -> None:
        valid_cases: List[Tuple[str, bytes, int]] = [
            (
                "extensible_pcm16_mono",
                _build_extensible_or_streaming_wav(
                    nchannels=1,
                    sample_rate=16000,
                    bits_per_sample=16,
                    valid_bits_per_sample=16,
                    declared_data_size=8,
                    actual_data=b"\x00\x40\x00\xc0\x00\x20\x00\xe0",
                ),
                4,
            ),
            (
                "extensible_pcm24_stereo_valid_20_bits",
                _build_extensible_or_streaming_wav(
                    nchannels=2,
                    sample_rate=16000,
                    bits_per_sample=24,
                    valid_bits_per_sample=20,
                    channel_mask=0x3,
                    declared_data_size=12,
                    actual_data=(
                        b"\x00\x00\x40"  # +0.5 L
                        b"\x00\x00\x40"  # +0.5 R
                        b"\x00\x00\xc0"  # -0.5 L
                        b"\x00\x00\xc0"  # -0.5 R
                    ),
                ),
                2,
            ),
            (
                "extensible_pcm24_valid_bits_zero_default",
                _build_extensible_or_streaming_wav(
                    nchannels=1,
                    sample_rate=16000,
                    bits_per_sample=24,
                    valid_bits_per_sample=0,
                    declared_data_size=6,
                    actual_data=b"\x00\x00\x40\x00\x00\xc0",
                ),
                2,
            ),
            (
                "extensible_pcm32_mono_valid_24_bits",
                _build_extensible_or_streaming_wav(
                    nchannels=1,
                    sample_rate=16000,
                    bits_per_sample=32,
                    valid_bits_per_sample=24,
                    declared_data_size=8,
                    actual_data=struct.pack("<ii", 1073741824, -1073741824),
                ),
                2,
            ),
            (
                "extensible_pcm8_mono_extra_cb_bytes",
                _build_extensible_or_streaming_wav(
                    nchannels=1,
                    sample_rate=16000,
                    bits_per_sample=8,
                    valid_bits_per_sample=8,
                    cb_size=30,
                    extra_fmt_bytes=b"\x00" * 8,
                    declared_data_size=4,
                    actual_data=b"\xc0\x40\xa0\x60",
                ),
                4,
            ),
        ]

        for label, wav_bytes, expected_frames in valid_cases:
            with self.subTest(valid_extensible=label):
                meta = _audio_http.validate_wav_bytes(wav_bytes)
                self.assertEqual(meta["nframes"], expected_frames)
                samples, sr, dur = decode_wav_to_mono_float32(
                    wav_bytes, target_sample_rate=16000
                )
                self.assertEqual(sr, 16000)
                self.assertEqual(len(samples), expected_frames)
                self.assertGreater(dur, 0.0)
                # Verify stdlib pure-Python fallback decodes identical samples (including 24-bit PCM).
                with mock.patch.dict(sys.modules, {"numpy": None}):
                    py_samples, py_sr, _py_dur = decode_wav_to_mono_float32(
                        wav_bytes, target_sample_rate=16000
                    )
                self.assertEqual(py_sr, 16000)
                self.assertEqual(len(py_samples), expected_frames)
                for got_v, want_v in zip(py_samples, [float(x) for x in samples]):
                    self.assertAlmostEqual(got_v, want_v, places=6)
                non_silent, rms, _dur_ms = _audio_http.is_wav_non_silent(wav_bytes)
                self.assertTrue(non_silent)
                self.assertGreater(rms, 0.1)

        invalid_cases: List[Tuple[str, bytes]] = [
            (
                "extensible_ieee_float_guid_rejected",
                _build_extensible_or_streaming_wav(
                    bits_per_sample=32,
                    subformat_guid=KSDATAFORMAT_SUBTYPE_IEEE_FLOAT_LE,
                    declared_data_size=8,
                    actual_data=b"\x00" * 8,
                ),
            ),
            (
                "extensible_unknown_guid_rejected",
                _build_extensible_or_streaming_wav(
                    subformat_guid=b"\x99" * 16,
                    declared_data_size=4,
                    actual_data=b"\x01\x00\x02\x00",
                ),
            ),
            (
                "extensible_truncated_fmt_16_bytes",
                _build_extensible_or_streaming_wav(
                    fmt_payload_override=struct.pack(
                        "<HHIIHH", 0xFFFE, 1, 16000, 32000, 2, 16
                    ),
                    declared_data_size=4,
                    actual_data=b"\x01\x00\x02\x00",
                ),
            ),
            (
                "extensible_truncated_fmt_38_bytes",
                _build_extensible_or_streaming_wav(
                    fmt_payload_override=(
                        struct.pack("<HHIIHHHH", 0xFFFE, 1, 16000, 32000, 2, 16, 22, 16)
                        + struct.pack("<I", 0x4)
                        + KSDATAFORMAT_SUBTYPE_PCM_LE[:14]
                    ),
                    declared_data_size=4,
                    actual_data=b"\x01\x00\x02\x00",
                ),
            ),
            (
                "extensible_cb_size_under_22",
                _build_extensible_or_streaming_wav(
                    cb_size=20,
                    declared_data_size=4,
                    actual_data=b"\x01\x00\x02\x00",
                ),
            ),
            (
                "extensible_cb_size_exceeds_fmt_chunk",
                _build_extensible_or_streaming_wav(
                    cb_size=26,
                    extra_fmt_bytes=b"",
                    declared_data_size=4,
                    actual_data=b"\x01\x00\x02\x00",
                ),
            ),
            (
                "extensible_valid_bits_exceeds_container_bits",
                _build_extensible_or_streaming_wav(
                    bits_per_sample=16,
                    valid_bits_per_sample=24,
                    declared_data_size=4,
                    actual_data=b"\x01\x00\x02\x00",
                ),
            ),
            (
                "extensible_pcm24_block_align_mismatch",
                _build_extensible_or_streaming_wav(
                    nchannels=2,
                    bits_per_sample=24,
                    block_align=4,
                    declared_data_size=12,
                    actual_data=b"\x00" * 12,
                ),
            ),
        ]

        for label, bad_wav in invalid_cases:
            with self.subTest(invalid_extensible=label):
                with self.assertRaises(ValueError, msg=f"expected ValueError for {label}"):
                    decode_wav_to_mono_float32(bad_wav)

    def test_p2_2_unknown_size_0xffffffff_riff_and_data_wav_matrix(self) -> None:
        list_chunk = b"LIST" + struct.pack("<I", 4) + b"INFO"
        valid_cases: List[Tuple[str, bytes, int]] = [
            (
                "both_riff_and_data_0xffffffff_pcm16_with_list_chunk",
                _build_extensible_or_streaming_wav(
                    audio_format=1,
                    nchannels=1,
                    sample_rate=16000,
                    bits_per_sample=16,
                    pre_data_chunks=list_chunk,
                    declared_data_size=0xFFFFFFFF,
                    actual_data=b"\x00\x40\x00\xc0\x00\x20\x00\xe0",
                    riff_size_override=0xFFFFFFFF,
                ),
                4,
            ),
            (
                "riff_0xffffffff_known_data_size",
                _build_extensible_or_streaming_wav(
                    audio_format=1,
                    nchannels=2,
                    sample_rate=16000,
                    bits_per_sample=16,
                    declared_data_size=8,
                    actual_data=b"\x00\x40\x00\x40\x00\xc0\x00\xc0",
                    riff_size_override=0xFFFFFFFF,
                ),
                2,
            ),
            (
                "known_riff_size_data_0xffffffff",
                _build_extensible_or_streaming_wav(
                    audio_format=1,
                    nchannels=1,
                    sample_rate=16000,
                    bits_per_sample=16,
                    declared_data_size=0xFFFFFFFF,
                    actual_data=b"\x00\x40\x00\xc0",
                    riff_size_override=None,
                ),
                2,
            ),
            (
                "extensible_pcm24_both_0xffffffff",
                _build_extensible_or_streaming_wav(
                    audio_format=0xFFFE,
                    nchannels=1,
                    sample_rate=16000,
                    bits_per_sample=24,
                    declared_data_size=0xFFFFFFFF,
                    actual_data=b"\x00\x00\x40\x00\x00\xc0",
                    riff_size_override=0xFFFFFFFF,
                ),
                2,
            ),
        ]

        for label, wav_bytes, expected_frames in valid_cases:
            with self.subTest(valid_streaming=label):
                meta = _audio_http.validate_wav_bytes(wav_bytes)
                self.assertEqual(meta["nframes"], expected_frames)
                samples, sr, _dur = decode_wav_to_mono_float32(
                    wav_bytes, target_sample_rate=16000
                )
                self.assertEqual(sr, 16000)
                self.assertEqual(len(samples), expected_frames)
                non_silent, _rms, _ms = _audio_http.is_wav_non_silent(wav_bytes)
                self.assertTrue(non_silent)

        junk_unknown = b"JUNK" + struct.pack("<I", 0xFFFFFFFF)
        invalid_cases: List[Tuple[str, bytes]] = [
            (
                "unknown_data_zero_bytes",
                _build_extensible_or_streaming_wav(
                    audio_format=1,
                    declared_data_size=0xFFFFFFFF,
                    actual_data=b"",
                    riff_size_override=0xFFFFFFFF,
                ),
            ),
            (
                "unknown_data_odd_bytes_pcm16",
                _build_extensible_or_streaming_wav(
                    audio_format=1,
                    nchannels=1,
                    bits_per_sample=16,
                    declared_data_size=0xFFFFFFFF,
                    actual_data=b"\x00" * 5,
                    riff_size_override=0xFFFFFFFF,
                ),
            ),
            (
                "unknown_data_partial_frame_stereo_pcm16",
                _build_extensible_or_streaming_wav(
                    audio_format=1,
                    nchannels=2,
                    bits_per_sample=16,
                    declared_data_size=0xFFFFFFFF,
                    actual_data=b"\x00" * 6,
                    riff_size_override=0xFFFFFFFF,
                ),
            ),
            (
                "unknown_data_partial_frame_mono_pcm24",
                _build_extensible_or_streaming_wav(
                    audio_format=0xFFFE,
                    nchannels=1,
                    bits_per_sample=24,
                    declared_data_size=0xFFFFFFFF,
                    actual_data=b"\x00" * 5,
                    riff_size_override=0xFFFFFFFF,
                ),
            ),
            (
                "unknown_riff_truncated_known_data",
                _build_extensible_or_streaming_wav(
                    audio_format=1,
                    declared_data_size=16,
                    actual_data=b"\x00" * 4,
                    riff_size_override=0xFFFFFFFF,
                ),
            ),
            (
                "non_data_chunk_0xffffffff_rejected",
                _build_extensible_or_streaming_wav(
                    audio_format=1,
                    pre_data_chunks=junk_unknown,
                    declared_data_size=4,
                    actual_data=b"\x01\x00\x02\x00",
                    riff_size_override=0xFFFFFFFF,
                ),
            ),
        ]

        for label, bad_wav in invalid_cases:
            with self.subTest(invalid_streaming=label):
                with self.assertRaises(ValueError, msg=f"expected ValueError for {label}"):
                    decode_wav_to_mono_float32(bad_wav)

    @unittest.skipUnless(HAS_NUMPY_PIL, "requires numpy and Pillow")
    def test_p2_3_ocr_telemetry_recomputes_from_live_session_get_providers_after_internal_ort_fallback(
        self,
    ) -> None:
        class _LiveDetSession:
            def __init__(self) -> None:
                self._providers = ["CoreMLExecutionProvider", "CPUExecutionProvider"]

            def get_inputs(self) -> List[_FakePort]:
                return [_FakePort("det_x")]

            def get_providers(self) -> List[str]:
                return list(self._providers)

            def run(self, _outputs: object, feed: Dict[str, Any]) -> List[Any]:
                _, _, h, w = feed["det_x"].shape
                prob = np.zeros((1, 1, h, w), dtype=np.float32)
                prob[0, 0, 8:24, 8 : w - 8] = 0.95
                return [prob]

        class _InternalFallbackRecSession:
            def __init__(self) -> None:
                self._providers = ["CoreMLExecutionProvider", "CPUExecutionProvider"]

            def get_inputs(self) -> List[_FakePort]:
                return [_FakePort("rec_x")]

            def get_providers(self) -> List[str]:
                return list(self._providers)

            def run(self, _outputs: object, _feed: Dict[str, Any]) -> List[Any]:
                # Simulate ONNX Runtime internal fallback during execution (no exception raised).
                self._providers = ["CPUExecutionProvider"]
                probs = np.zeros((1, 4, 3), dtype=np.float32)
                probs[0, 0, 1] = 0.99
                probs[0, 1:, 0] = 0.99
                return [probs]

        class _LiveClsSession:
            def __init__(self, providers: List[str]) -> None:
                self._providers = list(providers)

            def get_providers(self) -> List[str]:
                return list(self._providers)

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            rt = onnx_server.ONNXInferenceRuntime(
                models_root=root, hardware_accel_mode="gpu"
            )
            det_sess = _LiveDetSession()
            rec_sess = _InternalFallbackRecSession()
            cls_sess = _LiveClsSession(["CoreMLExecutionProvider", "CPUExecutionProvider"])
            rt._ocr_bundle = {
                "det_sess": det_sess,
                "cls_sess": cls_sess,
                "rec_sess": rec_sess,
                "det_onnx_path": root / "det.onnx",
                "rec_onnx_path": root / "rec.onnx",
                "trusted_root": root,
                "det_input": "det_x",
                "rec_input": "rec_x",
                "det_cfg": {"thresh": 0.3, "box_thresh": 0.5, "unclip_ratio": 1.0},
                "char_list": ["", "A", " "],
                "provider": "CoreMLExecutionProvider",
                "det_provider": "CoreMLExecutionProvider",
                "cls_provider": "CoreMLExecutionProvider",
                "rec_provider": "CoreMLExecutionProvider",
                "model_id": ONNX_MODEL_OCR_ID,
            }
            rt._active_provider = "CoreMLExecutionProvider"

            buf = io.BytesIO()
            Image.new("RGB", (64, 64), color=(255, 255, 255)).save(buf, format="PNG")
            ocr_res = rt.ocr(buf.getvalue())

            self.assertEqual(ocr_res["text"], "A")
            self.assertEqual(
                ocr_res["provider"],
                "CoreMLExecutionProvider+CPUExecutionProvider",
            )
            self.assertTrue(ocr_res["mixed_providers"])
            self.assertEqual(ocr_res["det_provider"], "CoreMLExecutionProvider")
            self.assertEqual(ocr_res["cls_provider"], "CoreMLExecutionProvider")
            self.assertEqual(ocr_res["rec_provider"], "CPUExecutionProvider")

            # Also verify health() recomputes live even if a sub-session later shifts to CPU.
            cls_sess._providers = ["CPUExecutionProvider"]
            det_sess._providers = ["CPUExecutionProvider"]
            health = rt.health()
            self.assertEqual(health["provider"], "CPUExecutionProvider")
            self.assertFalse(health["mixed_providers"])
            self.assertEqual(health["active_providers"], ["CPUExecutionProvider"])
            self.assertEqual(
                health["ocr_providers"],
                {
                    "det": "CPUExecutionProvider",
                    "cls": "CPUExecutionProvider",
                    "rec": "CPUExecutionProvider",
                },
            )

    @unittest.skipUnless(HAS_NUMPY, "requires numpy")
    def test_p3_nonpositive_embedding_token_cap_fails_cleanly_instead_of_expanding_to_2048(
        self,
    ) -> None:
        # Omitted or None max_position_embeddings still defaults to 2048.
        self.assertEqual(onnx_server._resolve_embed_max_seq_tokens({}), 2048)
        self.assertEqual(
            onnx_server._resolve_embed_max_seq_tokens({"max_position_embeddings": None}),
            2048,
        )
        self.assertEqual(
            onnx_server._resolve_embed_max_seq_tokens({"max_position_embeddings": 512}),
            512,
        )

        # Explicit nonpositive or boolean/non-int caps MUST NOT silently expand to 2048.
        for bad_cap in (0, -1, -2048, False, True, "0", 0.0):
            with self.subTest(bad_config_cap=bad_cap):
                with self.assertRaises(ValueError):
                    onnx_server._resolve_embed_max_seq_tokens(
                        {"max_position_embeddings": bad_cap}
                    )

        sess = _RecordingEmbedSession(max_allowed_seq_len=2048)
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            rt = onnx_server.ONNXInferenceRuntime(
                models_root=root, hardware_accel_mode="cpu"
            )
            rt._embed_bundle = {
                "sess": sess,
                "onnx_path": root / "embed.onnx",
                "trusted_root": root,
                "provider": "CPUExecutionProvider",
                "tokenizer": _ExactIDsTokenizer({"long": list(range(10, 10 + 1500))}),
                "config": {"hidden_size": 4, "max_position_embeddings": 0},
                "padding_side": "right",
                "pad_id": 0,
                "eos_id": 2,
                "hidden_size": 4,
                "model_id": ONNX_MODEL_EMBEDDING_ID,
            }
            with self.assertRaises(onnx_server.RequestValidationError) as ctx:
                rt.embed(["long"])
            self.assertEqual(ctx.exception.status, 400)
            self.assertIsInstance(ctx.exception, ValueError)

            # Valid model config + explicit nonpositive max_length fails with 400 / ValueError,
            # while explicit positive max_length=32 caps tokens at 32 and None defaults to 2048.
            rt._embed_bundle["config"] = {
                "hidden_size": 4,
                "max_position_embeddings": 32768,
            }
            for bad_req_cap in (0, -5, False):
                with self.subTest(bad_requested_max_length=bad_req_cap):
                    with self.assertRaises(onnx_server.RequestValidationError) as req_ctx:
                        rt.embed(["long"], max_length=bad_req_cap)  # type: ignore[arg-type]
                    self.assertEqual(req_ctx.exception.status, 400)
                    self.assertIsInstance(req_ctx.exception, ValueError)
            self.assertEqual(len(sess.seen_input_ids), 0)

            rt.embed(["long"], max_length=32)
            self.assertEqual(sess.seen_input_ids[-1].shape, (1, 32))
            self.assertEqual(int(sess.seen_input_ids[-1][0, -1]), 2)


if __name__ == "__main__":
    unittest.main()
