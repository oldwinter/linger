"""Unit tests for the cross-platform ONNX Runtime catalog and loopback worker."""

from __future__ import annotations

import base64
import http.client
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from localmodels_multimodal.catalog import ENGINES_BY_ID, MODELS_BY_ID  # noqa: E402
from localmodels_multimodal.catalog_onnx import (  # noqa: E402
    ONNX_ENGINE_ID,
    ONNX_ENGINES,
    ONNX_MODEL_EMBEDDING_ID,
    ONNX_MODEL_OCR_ID,
    ONNX_MODEL_RERANKER_ID,
    ONNX_MODELS,
)
from localmodels_multimodal.state import is_platform_supported  # noqa: E402
from localmodels_multimodal.workers import onnx_server  # noqa: E402


class TestONNXCatalog(unittest.TestCase):
    def test_onnx_engine_and_models_registered_cross_platform(self) -> None:
        self.assertIn(ONNX_ENGINE_ID, ENGINES_BY_ID)
        eng = ENGINES_BY_ID[ONNX_ENGINE_ID]
        self.assertEqual(len(ONNX_ENGINES), 1)
        self.assertEqual(len(ONNX_MODELS), 3)
        self.assertTrue(eng.prefer_binary_wheels)
        self.assertIn("onnxruntime", eng.packages)
        self.assertIn("tokenizers", eng.packages)
        self.assertIn("numpy", eng.packages)
        self.assertIn("pillow", eng.packages)
        # Route C guarantee: zero PyTorch in the lightweight ONNX venv.
        for pkg in eng.packages:
            self.assertNotIn("torch", pkg.lower())

        for os_name, arch in (
            ("darwin", "arm64"),
            ("darwin", "x64"),
            ("darwin", "x86_64"),
            ("linux", "x64"),
            ("linux", "x86_64"),
            ("linux", "arm64"),
            ("windows", "x64"),
            ("windows", "x86_64"),
        ):
            self.assertTrue(
                is_platform_supported(
                    eng.supported_platforms,
                    {"os": os_name, "arch": arch, "allow_unsupported": False},
                ),
                f"expected onnx-runtime to support {os_name}/{arch}",
            )

        for model_id in (
            ONNX_MODEL_EMBEDDING_ID,
            ONNX_MODEL_RERANKER_ID,
            ONNX_MODEL_OCR_ID,
        ):
            self.assertIn(model_id, MODELS_BY_ID)
            spec = MODELS_BY_ID[model_id]
            self.assertEqual(spec.engine, ONNX_ENGINE_ID)
            self.assertGreaterEqual(len(spec.artifacts), 1)

        ocr = MODELS_BY_ID[ONNX_MODEL_OCR_ID]
        self.assertEqual(ocr.modality, "ocr")
        self.assertEqual(len(ocr.artifacts), 2)
        self.assertIn("PaddlePaddle/PP-OCRv6_medium_det_onnx", ocr.upstream_repo_id)
        self.assertIn("PaddlePaddle/PP-OCRv6_medium_rec_onnx", ocr.upstream_repo_id)


class TestONNXWorkerHelpers(unittest.TestCase):
    def test_parse_paddle_character_dict_preserves_ideographic_space(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            yml = Path(td) / "inference.yml"
            yml.write_text(
                "Global:\n"
                "  character_type: ch\n"
                "PostProcess:\n"
                "  character_dict:\n"
                "  - A\n"
                "  - B\n"
                "  - \u3000\n"
                "  - C\n"
                "  - '\u4e2d'\n"
                "OtherSection:\n"
                "  key: value\n",
                encoding="utf-8",
            )
            chars = onnx_server.parse_paddle_character_dict(yml)
            self.assertEqual(chars, ["A", "B", "\u3000", "C", "\u4e2d"])

    def test_select_execution_providers_respects_hardware_accel_flag(self) -> None:
        avail = [
            "CoreMLExecutionProvider",
            "CUDAExecutionProvider",
            "CPUExecutionProvider",
        ]
        self.assertEqual(
            onnx_server.select_execution_providers(
                hardware_accel_enabled=False,
                available_providers=avail,
                os_name="darwin",
            ),
            ["CPUExecutionProvider"],
        )
        enabled_mac = onnx_server.select_execution_providers(
            hardware_accel_enabled=True,
            available_providers=avail,
            os_name="darwin",
        )
        self.assertEqual(
            enabled_mac, ["CoreMLExecutionProvider", "CPUExecutionProvider"]
        )

        dml_only = ["DmlExecutionProvider", "CPUExecutionProvider"]
        self.assertEqual(
            onnx_server.select_execution_providers(
                hardware_accel_enabled=True,
                available_providers=dml_only,
                os_name="win32",
            ),
            ["DmlExecutionProvider", "CPUExecutionProvider"],
        )


class TestONNXServerSecurityBoundary(unittest.TestCase):
    def setUp(self) -> None:
        self.td = tempfile.TemporaryDirectory()
        self.runtime = onnx_server.ONNXInferenceRuntime(
            models_root=Path(self.td.name),
            hardware_accel_mode="cpu",
        )
        self.token = "unit-test-secret-token"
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

    def _request(
        self,
        method: str,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        body: bytes | None = None,
    ) -> tuple[int, dict[str, object]]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw else {}
        finally:
            conn.close()

    def test_auth_host_origin_and_invalid_ocr_payload(self) -> None:
        # 1. Missing Bearer token -> 401
        status, _ = self._request("GET", "/health")
        self.assertEqual(status, 401)

        # 2. Wrong Bearer token -> 401
        status, _ = self._request(
            "GET", "/health", headers={"Authorization": "Bearer wrong"}
        )
        self.assertEqual(status, 401)

        # 3. Non-loopback Host header -> 403 (DNS rebinding guard)
        status, _ = self._request(
            "GET",
            "/health",
            headers={
                "Host": "evil.example.com",
                "Authorization": f"Bearer {self.token}",
            },
        )
        self.assertEqual(status, 403)

        # 4. Browser Origin header -> 403 (CSRF guard)
        status, _ = self._request(
            "GET",
            "/health",
            headers={
                "Origin": "https://attacker.example",
                "Authorization": f"Bearer {self.token}",
            },
        )
        self.assertEqual(status, 403)

        # 5. Valid loopback request with Bearer token -> 200
        status, payload = self._request(
            "GET",
            "/health",
            headers={"Authorization": f"Bearer {self.token}"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload.get("status"), "ok")
        self.assertEqual(payload.get("provider"), "CPUExecutionProvider")

        # 6. Invalid image bytes on /v1/ocr -> 400 or 409 (when model absent)
        body = json.dumps(
            {
                "image_base64": base64.b64encode(b"not-a-valid-image").decode("ascii"),
            }
        ).encode("utf-8")
        status, _ = self._request(
            "POST",
            "/v1/ocr",
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
            },
            body=body,
        )
        self.assertIn(status, (400, 409))


if __name__ == "__main__":
    unittest.main()
