"""Unit tests for the cross-platform ONNX Runtime catalog and loopback worker."""

from __future__ import annotations

import base64
import errno
import http.client
import io
import json
import socket
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from localmodels_multimodal import engines  # noqa: E402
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
            ok, reason = is_platform_supported(
                eng.supported_platforms,
                {"os": os_name, "arch": arch, "allow_unsupported": False},
            )
            self.assertTrue(
                ok,
                f"expected onnx-runtime to support {os_name}/{arch}: {reason}",
            )
            self.assertEqual(reason, "")

        # Negative cases: unsupported platforms must unpack to ok=False with a non-empty reason.
        for os_name, arch in (("windows", "arm64"), ("freebsd", "x86_64")):
            ok, reason = is_platform_supported(
                eng.supported_platforms,
                {"os": os_name, "arch": arch, "allow_unsupported": False},
            )
            self.assertFalse(
                ok,
                f"expected onnx-runtime NOT to support {os_name}/{arch}",
            )
            self.assertTrue(reason, f"expected non-empty reason for {os_name}/{arch}")

    def test_intel_mac_caps_onnx_python_version_to_3_13(self) -> None:
        eng = ENGINES_BY_ID[ONNX_ENGINE_ID]
        # Intel Mac (x64 / x86_64) must cap at <3.14 because onnxruntime has no cp314 Intel Mac wheel.
        self.assertEqual(
            engines._effective_python_version_spec(eng, {"os": "darwin", "arch": "x64"}),
            ">=3.11,<3.14",
        )
        self.assertEqual(
            engines._effective_python_version_spec(eng, {"os": "darwin", "arch": "x86_64"}),
            ">=3.11,<3.14",
        )
        # Apple Silicon macOS still allows Python 3.14.
        self.assertEqual(
            engines._effective_python_version_spec(eng, {"os": "darwin", "arch": "arm64"}),
            ">=3.11,<3.15",
        )

        # On Intel Mac with Python 3.14 + uv available, selector must ask uv for >=3.11,<3.14.
        with mock.patch.object(engines, "_python_fits_version_bounds", return_value=False):
            _, selector = engines._resolve_engine_python_selector(
                eng,
                {"os": "darwin", "arch": "x64"},
                python_bin=None,
                uv_path="/usr/local/bin/uv",
            )
            self.assertEqual(selector, ">=3.11,<3.14")

        # Without uv, Intel Mac on Python 3.14 must prefer a discovered Python 3.11-3.13.
        with (
            mock.patch.object(engines, "_python_fits_version_bounds", return_value=False),
            mock.patch.object(engines, "_find_compatible_system_python", return_value="/usr/local/bin/python3.13"),
        ):
            base_py, selector = engines._resolve_engine_python_selector(
                eng,
                {"os": "darwin", "arch": "x64"},
                python_bin=None,
                uv_path=None,
            )
            self.assertEqual(base_py, "/usr/local/bin/python3.13")
            self.assertEqual(selector, "/usr/local/bin/python3.13")

        # Without uv and without any 3.11-3.13 interpreter, fail fast with a clear guidance code.
        with (
            mock.patch.object(engines, "_python_fits_version_bounds", return_value=False),
            mock.patch.object(engines, "_find_compatible_system_python", return_value=None),
        ):
            with self.assertRaises(engines.MultimodalError) as ctx:
                engines._resolve_engine_python_selector(
                    eng,
                    {"os": "darwin", "arch": "x64"},
                    python_bin=None,
                    uv_path=None,
                )
            self.assertEqual(ctx.exception.code, "PYTHON_VERSION_UNSUPPORTED")
            self.assertIn(">=3.11,<3.14", ctx.exception.message)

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

    def test_ocr_stage_runtime_failure_falls_back_single_stage_to_cpu_and_retries(self) -> None:
        class _FakeInput:
            def __init__(self, name: str) -> None:
                self.name = name

        class _FakeSession:
            def __init__(self, name: str, *, fail_once: bool, counter: list[int], output: list[object]) -> None:
                self._name = name
                self._fail_once = fail_once
                self._counter = counter
                self._output = output

            def get_inputs(self) -> list[_FakeInput]:
                return [_FakeInput(self._name)]

            def run(self, _outputs: object, _feed: dict[str, object]) -> list[object]:
                self._counter[0] += 1
                if self._fail_once:
                    raise RuntimeError("CoreML execution error")
                return self._output

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            det_path = root / "det.onnx"
            rec_path = root / "rec.onnx"
            det_path.write_bytes(b"det")
            rec_path.write_bytes(b"rec")

            # Case 1: det fails on CoreML -> only det rebuilt on CPU (det=2, rec=1).
            det_calls = [0]
            rec_calls = [0]
            rebuilt_paths: list[Path] = []
            rt = onnx_server.ONNXInferenceRuntime(models_root=root, hardware_accel_mode="gpu")
            bundle: dict[str, object] = {
                "det_sess": _FakeSession("det_in", fail_once=True, counter=det_calls, output=["det_ok"]),
                "rec_sess": _FakeSession("rec_in", fail_once=False, counter=rec_calls, output=["rec_ok"]),
                "det_input": "det_in",
                "rec_input": "rec_in",
                "det_onnx_path": det_path,
                "rec_onnx_path": rec_path,
                "trusted_root": root,
                "det_provider": "CoreMLExecutionProvider",
                "rec_provider": "CoreMLExecutionProvider",
                "provider": "CoreMLExecutionProvider",
            }

            def fake_cpu_factory(path: Path, _trusted: Path) -> _FakeSession:
                rebuilt_paths.append(path)
                if path == det_path:
                    return _FakeSession("det_in", fail_once=False, counter=det_calls, output=["det_cpu_ok"])
                return _FakeSession("rec_in", fail_once=False, counter=rec_calls, output=["rec_cpu_ok"])

            with mock.patch.object(rt, "_create_cpu_session", side_effect=fake_cpu_factory):
                det_res = rt._run_ocr_stage_with_cpu_fallback(bundle, "det", "tensor_det")
                rec_res = rt._run_ocr_stage_with_cpu_fallback(bundle, "rec", "tensor_rec")
            self.assertEqual(det_res, ["det_cpu_ok"])
            self.assertEqual(rec_res, ["rec_ok"])
            self.assertEqual((det_calls[0], rec_calls[0]), (2, 1))
            self.assertEqual(rebuilt_paths, [det_path])
            self.assertEqual(bundle["det_provider"], "CPUExecutionProvider")
            self.assertEqual(bundle["rec_provider"], "CoreMLExecutionProvider")
            self.assertEqual(
                bundle["provider"],
                "CPUExecutionProvider+CoreMLExecutionProvider",
            )
            self.assertTrue(bundle["mixed_providers"])

            # Case 2: rec fails on CoreML -> only rec rebuilt on CPU (det=1, rec=2).
            det_calls_2 = [0]
            rec_calls_2 = [0]
            rebuilt_paths_2: list[Path] = []
            rt2 = onnx_server.ONNXInferenceRuntime(models_root=root, hardware_accel_mode="gpu")
            bundle2: dict[str, object] = {
                "det_sess": _FakeSession("det_in", fail_once=False, counter=det_calls_2, output=["det_ok"]),
                "rec_sess": _FakeSession("rec_in", fail_once=True, counter=rec_calls_2, output=["rec_ok"]),
                "det_input": "det_in",
                "rec_input": "rec_in",
                "det_onnx_path": det_path,
                "rec_onnx_path": rec_path,
                "trusted_root": root,
                "det_provider": "CoreMLExecutionProvider",
                "rec_provider": "CoreMLExecutionProvider",
                "provider": "CoreMLExecutionProvider",
            }

            def fake_cpu_factory_2(path: Path, _trusted: Path) -> _FakeSession:
                rebuilt_paths_2.append(path)
                if path == rec_path:
                    return _FakeSession("rec_in", fail_once=False, counter=rec_calls_2, output=["rec_cpu_ok"])
                return _FakeSession("det_in", fail_once=False, counter=det_calls_2, output=["det_cpu_ok"])

            with mock.patch.object(rt2, "_create_cpu_session", side_effect=fake_cpu_factory_2):
                det_res2 = rt2._run_ocr_stage_with_cpu_fallback(bundle2, "det", "tensor_det")
                rec_res2 = rt2._run_ocr_stage_with_cpu_fallback(bundle2, "rec", "tensor_rec")
            self.assertEqual(det_res2, ["det_ok"])
            self.assertEqual(rec_res2, ["rec_cpu_ok"])
            self.assertEqual((det_calls_2[0], rec_calls_2[0]), (1, 2))
            self.assertEqual(rebuilt_paths_2, [rec_path])
            self.assertEqual(bundle2["det_provider"], "CoreMLExecutionProvider")
            self.assertEqual(bundle2["rec_provider"], "CPUExecutionProvider")
            self.assertEqual(
                bundle2["provider"],
                "CoreMLExecutionProvider+CPUExecutionProvider",
            )
            self.assertTrue(bundle2["mixed_providers"])

            # Case 3: CPU session failure must not retry endlessly.
            cpu_calls = [0]
            bundle3: dict[str, object] = {
                "det_sess": _FakeSession("det_in", fail_once=True, counter=cpu_calls, output=[]),
                "det_input": "det_in",
                "det_onnx_path": det_path,
                "trusted_root": root,
                "det_provider": "CPUExecutionProvider",
                "rec_provider": "CPUExecutionProvider",
                "provider": "CPUExecutionProvider",
            }
            with self.assertRaises(RuntimeError):
                rt2._run_ocr_stage_with_cpu_fallback(bundle3, "det", "tensor_det")
            self.assertEqual(cpu_calls[0], 1)

    def test_concurrent_ocr_stage_acceleration_failures_both_retry_and_rebuild_cpu_once(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            det_path = root / "det.onnx"
            rec_path = root / "rec.onnx"
            det_path.write_bytes(b"det")
            rec_path.write_bytes(b"rec")

            for stage, model_path in (("det", det_path), ("rec", rec_path)):
                with self.subTest(stage=stage):
                    rt = onnx_server.ONNXInferenceRuntime(
                        models_root=root, hardware_accel_mode="gpu"
                    )
                    both_entered = threading.Barrier(2, timeout=5)
                    first_rebuilt_cpu = threading.Event()
                    t1_entered = threading.Event()
                    cpu_build_count = [0]
                    cpu_run_count = [0]
                    cpu_lock = threading.Lock()
                    errors: list[BaseException] = []
                    results: list[object] = []

                    class _ConcurrentFailingCoreMLSess:
                        def run(self, _outputs: object, feed: dict[str, object]) -> list[object]:
                            both_entered.wait()
                            if feed.get(f"{stage}_in") == "req-1":
                                t1_entered.set()
                                raise RuntimeError(f"{stage} CoreML failure req-1")
                            assert first_rebuilt_cpu.wait(timeout=5), "req-1 did not rebuild CPU in time"
                            raise RuntimeError(f"{stage} CoreML failure req-2")

                    class _SharedCPUSess:
                        def get_inputs(self) -> list[object]:
                            return [type("_In", (), {"name": f"{stage}_cpu_in"})()]

                        def run(self, _outputs: object, feed: dict[str, object]) -> list[object]:
                            with cpu_lock:
                                cpu_run_count[0] += 1
                            return [f"{stage}_cpu_ok:{feed[f'{stage}_cpu_in']}"]

                    def _fake_create_cpu(_p: Path, _r: Path) -> object:
                        cpu_build_count[0] += 1
                        first_rebuilt_cpu.set()
                        return _SharedCPUSess()

                    rt._create_cpu_session = _fake_create_cpu  # type: ignore[method-assign]
                    bundle: dict[str, object] = {
                        "det_sess": _ConcurrentFailingCoreMLSess() if stage == "det" else object(),
                        "det_input": "det_in",
                        "det_onnx_path": det_path,
                        "det_provider": "CoreMLExecutionProvider",
                        "rec_sess": _ConcurrentFailingCoreMLSess() if stage == "rec" else object(),
                        "rec_input": "rec_in",
                        "rec_onnx_path": rec_path,
                        "rec_provider": "CoreMLExecutionProvider",
                        "trusted_root": root,
                        "provider": "CoreMLExecutionProvider",
                    }

                    def _worker(tag: str) -> None:
                        try:
                            out = rt._run_ocr_stage_with_cpu_fallback(bundle, stage, tag)
                            with cpu_lock:
                                results.append(out)
                        except BaseException as exc:  # pragma: no cover
                            with cpu_lock:
                                errors.append(exc)

                    t1 = threading.Thread(target=_worker, args=("req-1",))
                    t2 = threading.Thread(target=_worker, args=("req-2",))
                    t1.start()
                    t2.start()
                    t1.join(timeout=5)
                    t2.join(timeout=5)

                    self.assertEqual(errors, [])
                    self.assertEqual(cpu_build_count[0], 1)
                    self.assertEqual(cpu_run_count[0], 2)
                    self.assertEqual(
                        sorted(str(item[0]) for item in results if isinstance(item, list)),
                        [f"{stage}_cpu_ok:req-1", f"{stage}_cpu_ok:req-2"],
                    )
                    self.assertEqual(bundle[f"{stage}_provider"], "CPUExecutionProvider")
                    expected_mixed = (
                        "CPUExecutionProvider+CoreMLExecutionProvider"
                        if stage == "det"
                        else "CoreMLExecutionProvider+CPUExecutionProvider"
                    )
                    self.assertEqual(bundle["provider"], expected_mixed)
                    self.assertTrue(bundle["mixed_providers"])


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

        # 7. Unknown requested OCR model ID must be rejected with 400 (never echoed).
        unknown_body = json.dumps(
            {
                "image_base64": base64.b64encode(
                    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
                ).decode("ascii"),
                "model": "alternative-ocr",
            }
        ).encode("utf-8")
        status, err_payload = self._request(
            "POST",
            "/v1/ocr",
            headers={
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
            },
            body=unknown_body,
        )
        self.assertEqual(status, 400)
        err_obj = err_payload.get("error")
        self.assertIsInstance(err_obj, dict)
        assert isinstance(err_obj, dict)
        self.assertEqual(err_obj.get("code"), "UNKNOWN_OCR_MODEL")

    def test_is_loopback_host_strict_validation(self) -> None:
        rejected = [
            "[127.0.0.1]evil.com",
            "[::1].attacker.com",
            "[localhost]evil.com:8080",
            "[127.0.0.1]",
            "[127.0.0.1]:8080",
            "[localhost]",
            "[localhost]:8080",
            "[::1]:0",
            "[::1]:65536",
            "[::1]:abc",
            "[::1]:8080:9090",
            "[::1]:",
            "[::1]extra",
            "[::1%lo0]",
            "[::ffff:127.0.0.1]",
            "::ffff:127.0.0.1",
            "127.0.0.1:0",
            "127.0.0.1:65536",
            "127.0.0.1:" + ("9" * 5000),
            "127.0.0.1:" + ("0" * 5000) + "80",
            "[::1]:" + ("1" * 5000),
            "127.0.0.1:abc",
            "127.0.0.1:",
            "localhost.evil.com",
            "127.0.0.1.evil.com",
            "127.0.0.1@evil.com",
            "evil.com@127.0.0.1",
            "127.0.0.1/path",
            "127.0.0.1?q=1",
            "127.0.0.1#frag",
            "127.0.0.1\r\nX-Injected: 1",
            "127.0.0.1\x00",
            "0.0.0.0",
            "::",
            "::1",
            "0:0:0:0:0:0:0:1",
            "[]",
            "[::1",
            "::1]",
            "",
            "   ",
        ]
        for host in rejected:
            with self.subTest(rejected=host):
                self.assertFalse(onnx_server._is_loopback_host(host))
        self.assertFalse(onnx_server._is_loopback_host(None))  # type: ignore[arg-type]

        accepted = [
            "localhost",
            "LOCALHOST",
            "localhost:8080",
            "127.0.0.1",
            "127.0.0.1:8080",
            "127.0.1.1:1234",
            "[::1]",
            "[::1]:8080",
            "[0:0:0:0:0:0:0:1]",
            "[0:0:0:0:0:0:0:1]:8080",
        ]
        for host in accepted:
            with self.subTest(accepted=host):
                self.assertTrue(onnx_server._is_loopback_host(host))

    def test_host_header_rejects_bracket_spoofing_and_accepts_loopback(self) -> None:
        spoofed_hosts = [
            "[127.0.0.1]evil.com",
            "[::1].attacker.com",
            "[localhost]evil.com:8080",
            "[127.0.0.1]:8080",
            "[::1]:0",
            "127.0.0.1:65536",
            "127.0.0.1:" + ("9" * 5000),
            "127.0.0.1:" + ("0" * 5000) + "80",
            "[::1]:" + ("1" * 5000),
            "::1",
            "0:0:0:0:0:0:0:1",
        ]
        for host in spoofed_hosts:
            with self.subTest(spoofed_host=host):
                status, payload = self._request(
                    "GET",
                    "/health",
                    headers={
                        "Host": host,
                        "Authorization": f"Bearer {self.token}",
                    },
                )
                self.assertEqual(status, 403)
                err_obj = payload.get("error")
                self.assertIsInstance(err_obj, dict)
                assert isinstance(err_obj, dict)
                self.assertEqual(err_obj.get("code"), "FORBIDDEN_HOST")

        valid_hosts = [
            f"127.0.0.1:{self.port}",
            f"[::1]:{self.port}",
            f"[0:0:0:0:0:0:0:1]:{self.port}",
            f"localhost:{self.port}",
        ]
        for host in valid_hosts:
            with self.subTest(valid_host=host):
                status, payload = self._request(
                    "GET",
                    "/health",
                    headers={
                        "Host": host,
                        "Authorization": f"Bearer {self.token}",
                    },
                )
                self.assertEqual(status, 200)
                self.assertEqual(payload.get("status"), "ok")

    def test_bind_host_validation_and_server_address_family(self) -> None:
        self.assertEqual(
            onnx_server._normalize_loopback_bind_host("127.0.0.1"),
            ("127.0.0.1", socket.AF_INET),
        )
        self.assertEqual(
            onnx_server._normalize_loopback_bind_host("LOCALHOST"),
            ("localhost", socket.AF_INET),
        )
        if socket.has_ipv6:
            self.assertEqual(
                onnx_server._normalize_loopback_bind_host("0:0:0:0:0:0:0:1"),
                ("::1", socket.AF_INET6),
            )
            self.assertEqual(
                onnx_server._normalize_loopback_bind_host("::1"),
                ("::1", socket.AF_INET6),
            )

        invalid_bind_hosts = [
            "0.0.0.0",
            "::",
            "[::1]",
            "[::1]:8080",
            "127.0.0.1:8080",
            "localhost:8080",
            "example.com",
            "::ffff:127.0.0.1",
            "::1%lo0",
            "",
            "   ",
        ]
        for bad_host in invalid_bind_hosts:
            with self.subTest(bad_bind_host=bad_host):
                with self.assertRaises(ValueError):
                    onnx_server._normalize_loopback_bind_host(bad_host)
                stderr_buf = io.StringIO()
                with mock.patch.object(sys, "stderr", stderr_buf):
                    rc = onnx_server.main(["--host", bad_host, "--models-root", self.td.name])
                self.assertEqual(rc, 2)
                self.assertIn("Refusing to bind ONNX server", stderr_buf.getvalue())

        # IPv4 helper bind succeeds cleanly on AF_INET.
        srv4 = onnx_server._create_onnx_http_server(
            "127.0.0.1", 0, self.runtime, self.token
        )
        try:
            self.assertEqual(srv4.address_family, socket.AF_INET)
            self.assertEqual(srv4.server_address[0], "127.0.0.1")
        finally:
            srv4.server_close()

        # Explicit IPv6-disabled runtime raises ValueError cleanly (no socket.gaierror).
        with mock.patch.object(socket, "has_ipv6", False):
            with self.assertRaises(ValueError):
                onnx_server._normalize_loopback_bind_host("0:0:0:0:0:0:0:1")
            stderr_buf = io.StringIO()
            with mock.patch.object(sys, "stderr", stderr_buf):
                rc = onnx_server.main(
                    ["--host", "0:0:0:0:0:0:0:1", "--models-root", self.td.name]
                )
            self.assertEqual(rc, 2)
            self.assertIn("IPv6 is not supported", stderr_buf.getvalue())

        # Host-level IPv6 socket bind rejection converts to ValueError cleanly
        # even when tested on hosts where socket.has_ipv6 is False.
        with (
            mock.patch.object(socket, "has_ipv6", True),
            mock.patch.object(
                onnx_server.ThreadingHTTPServer,
                "__init__",
                side_effect=socket.gaierror(-9, "Address family for hostname not supported"),
            ),
        ):
            with self.assertRaises(ValueError):
                onnx_server._create_onnx_http_server(
                    "0:0:0:0:0:0:0:1", 0, self.runtime, self.token
                )
            stderr_buf = io.StringIO()
            with (
                mock.patch.dict(
                    onnx_server.os.environ, {"LINGER_ONNX_AUTH_TOKEN": self.token}
                ),
                mock.patch.object(sys, "stderr", stderr_buf),
            ):
                rc = onnx_server.main(
                    ["--host", "0:0:0:0:0:0:0:1", "--models-root", self.td.name]
                )
            self.assertEqual(rc, 2)
            self.assertIn("Failed to bind ONNX server", stderr_buf.getvalue())
        if hasattr(errno, "EAFNOSUPPORT"):
            with (
                mock.patch.object(socket, "has_ipv6", True),
                mock.patch.object(
                    onnx_server.ThreadingHTTPServer,
                    "__init__",
                    side_effect=OSError(errno.EAFNOSUPPORT, "Address family not supported"),
                ),
            ):
                with self.assertRaises(ValueError):
                    onnx_server._create_onnx_http_server(
                        "::1", 0, self.runtime, self.token
                    )

        # Live IPv6 loopback bind test when host supports AF_INET6 ::1.
        ipv6_ready = False
        if socket.has_ipv6:
            probe = None
            try:
                probe = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
                probe.bind(("::1", 0))
                ipv6_ready = True
            except OSError:
                ipv6_ready = False
            finally:
                if probe is not None:
                    probe.close()

        if ipv6_ready:
            for bind_arg in ("0:0:0:0:0:0:0:1", "::1"):
                with self.subTest(ipv6_bind_host=bind_arg):
                    srv6 = onnx_server._create_onnx_http_server(
                        bind_arg, 0, self.runtime, self.token
                    )
                    t6 = threading.Thread(target=srv6.serve_forever, daemon=True)
                    t6.start()
                    try:
                        self.assertEqual(srv6.address_family, socket.AF_INET6)
                        bound_host, bound_port = srv6.server_address[:2]
                        self.assertEqual(bound_host, "::1")

                        conn = http.client.HTTPConnection("::1", bound_port, timeout=5)
                        try:
                            conn.request(
                                "GET",
                                "/health",
                                headers={
                                    "Host": f"[::1]:{bound_port}",
                                    "Authorization": f"Bearer {self.token}",
                                },
                            )
                            resp = conn.getresponse()
                            payload = json.loads(resp.read().decode("utf-8"))
                            self.assertEqual(resp.status, 200)
                            self.assertEqual(payload.get("status"), "ok")
                        finally:
                            conn.close()

                        conn = http.client.HTTPConnection("::1", bound_port, timeout=5)
                        try:
                            conn.request(
                                "GET",
                                "/health",
                                headers={
                                    "Host": "[127.0.0.1]evil.com",
                                    "Authorization": f"Bearer {self.token}",
                                },
                            )
                            resp = conn.getresponse()
                            payload = json.loads(resp.read().decode("utf-8"))
                            self.assertEqual(resp.status, 403)
                            err_obj = payload.get("error")
                            self.assertIsInstance(err_obj, dict)
                            assert isinstance(err_obj, dict)
                            self.assertEqual(err_obj.get("code"), "FORBIDDEN_HOST")
                        finally:
                            conn.close()
                    finally:
                        srv6.shutdown()
                        srv6.server_close()
                        t6.join(timeout=2)

    def test_ipv6_disabled_and_socket_creation_eafnosupport_fail_cleanly(self) -> None:
        # 1. socket.has_ipv6=False fails cleanly in normalization, server creation, and CLI main.
        with mock.patch.object(socket, "has_ipv6", False):
            for bind_arg in ("::1", "0:0:0:0:0:0:0:1"):
                with self.subTest(has_ipv6_false_host=bind_arg):
                    with self.assertRaises(ValueError):
                        onnx_server._normalize_loopback_bind_host(bind_arg)
                    with self.assertRaises(ValueError):
                        onnx_server._create_onnx_http_server(
                            bind_arg, 0, self.runtime, self.token
                        )
                    stderr_buf = io.StringIO()
                    with (
                        mock.patch.dict(
                            onnx_server.os.environ, {"LINGER_ONNX_AUTH_TOKEN": self.token}
                        ),
                        mock.patch.object(sys, "stderr", stderr_buf),
                    ):
                        rc = onnx_server.main(
                            ["--host", bind_arg, "--models-root", self.td.name]
                        )
                    self.assertEqual(rc, 2)
                    self.assertIn("IPv6 is not supported", stderr_buf.getvalue())

        # 2. Kernel-level EAFNOSUPPORT during socket.socket(AF_INET6, ...) before bind()
        # converts cleanly into ValueError and CLI exit 2.
        eafnosupport = getattr(errno, "EAFNOSUPPORT", 97)
        real_socket = socket.socket

        def _reject_af_inet6(family: int = socket.AF_INET, *args: object, **kwargs: object) -> socket.socket:
            if family == socket.AF_INET6:
                raise OSError(eafnosupport, "Address family not supported by protocol")
            return real_socket(family, *args, **kwargs)  # type: ignore[arg-type]

        with (
            mock.patch.object(socket, "has_ipv6", True),
            mock.patch.object(socket, "socket", side_effect=_reject_af_inet6),
        ):
            for bind_arg in ("::1", "0:0:0:0:0:0:0:1"):
                with self.subTest(socket_creation_eafnosupport_host=bind_arg):
                    with self.assertRaises(ValueError) as ctx:
                        onnx_server._create_onnx_http_server(
                            bind_arg, 0, self.runtime, self.token
                        )
                    self.assertIn("IPv6 loopback host", str(ctx.exception))
                    stderr_buf = io.StringIO()
                    with (
                        mock.patch.dict(
                            onnx_server.os.environ, {"LINGER_ONNX_AUTH_TOKEN": self.token}
                        ),
                        mock.patch.object(sys, "stderr", stderr_buf),
                    ):
                        rc = onnx_server.main(
                            ["--host", bind_arg, "--models-root", self.td.name]
                        )
                    self.assertEqual(rc, 2)
                    self.assertIn("Failed to bind ONNX server", stderr_buf.getvalue())

        # 3. server_bind() raising EADDRNOTAVAIL on AF_INET6 closes the created socket
        # and fails cleanly with ValueError / CLI exit 2.
        eaddrnotavail = getattr(errno, "EADDRNOTAVAIL", 99)
        closed_count = 0

        class _FailingBindSocket:
            def setsockopt(self, *_args: object) -> None:
                return

            def bind(self, _addr: object) -> None:
                raise OSError(eaddrnotavail, "Cannot assign requested address")

            def close(self) -> None:
                nonlocal closed_count
                closed_count += 1

        with (
            mock.patch.object(socket, "has_ipv6", True),
            mock.patch.object(socket, "socket", return_value=_FailingBindSocket()),
        ):
            with self.assertRaises(ValueError) as ctx:
                onnx_server._create_onnx_http_server("::1", 0, self.runtime, self.token)
            self.assertIn("IPv6 loopback host", str(ctx.exception))
            self.assertEqual(closed_count, 1)

            stderr_buf = io.StringIO()
            with (
                mock.patch.dict(
                    onnx_server.os.environ, {"LINGER_ONNX_AUTH_TOKEN": self.token}
                ),
                mock.patch.object(sys, "stderr", stderr_buf),
            ):
                rc = onnx_server.main(["--host", "::1", "--models-root", self.td.name])
            self.assertEqual(rc, 2)
            self.assertIn("Failed to bind ONNX server", stderr_buf.getvalue())
            self.assertEqual(closed_count, 2)

        # 4. Generic IPv4 bind OSError (for example EADDRINUSE) exits 2 cleanly in main().
        eaddrinuse = getattr(errno, "EADDRINUSE", 98)
        with mock.patch.object(
            onnx_server._ONNXHTTPServer,
            "server_bind",
            side_effect=OSError(eaddrinuse, "Address already in use"),
        ):
            stderr_buf = io.StringIO()
            with (
                mock.patch.dict(
                    onnx_server.os.environ, {"LINGER_ONNX_AUTH_TOKEN": self.token}
                ),
                mock.patch.object(sys, "stderr", stderr_buf),
            ):
                rc = onnx_server.main(
                    ["--host", "127.0.0.1", "--models-root", self.td.name]
                )
            self.assertEqual(rc, 2)
            self.assertIn("Failed to bind ONNX server", stderr_buf.getvalue())


if __name__ == "__main__":
    unittest.main()
