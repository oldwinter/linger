"""Unit tests for the companion localmodels_multimodal package."""

from __future__ import annotations

import collections
import errno
import hashlib
import http.server
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Tuple

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from unittest import mock

from localmodels_multimodal import SCHEMA_ACTION, SCHEMA_EVENT, SCHEMA_STATUS  # noqa: E402
from localmodels_multimodal import models as mm_models  # noqa: E402
from localmodels_multimodal import state as mm_state  # noqa: E402
from localmodels_multimodal.catalog import (  # noqa: E402
    CROSS_PLATFORM_TARGETS,
    ENGINES,
    MODELS,
    ArtifactSpec,
    EngineSpec,
    ModelSpec,
)
from localmodels_multimodal.cli import build_status_document  # noqa: E402
from localmodels_multimodal.engines import (  # noqa: E402
    MultimodalError,
    install_engine,
    probe_engine,
    uninstall_engine,
)
from localmodels_multimodal.models import (  # noqa: E402
    ALLOWED_HF_HOSTS,
    _dir_has_weights,
    _download_file,
    _download_file_with_metadata,
    _probe_managed_model,
    _safe_urlopen,
    _validate_hf_endpoint,
    _validate_request_url,
    download_model,
    ordered_endpoints,
    probe_model,
    remove_model,
)
from localmodels_multimodal.state import (  # noqa: E402
    RuntimePaths,
    atomic_swap_directory,
    atomic_write_json,
    detect_hardware_accel,
    detect_platform,
    is_platform_supported,
    recover_interrupted_swap,
    write_hardware_accel_pref,
)


def _make_executable(path: Path, content: str = "#!/bin/sh\necho ok\n") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    os.chmod(path, stat.S_IRWXU)


class MockHFServer:
    """Loopback Hugging Face API + file download server supporting Range."""

    def __init__(self, files: Dict[str, bytes], repo_id: str) -> None:
        self.files = files
        self.repo_id = repo_id
        self.range_requests = 0

        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_GET(self) -> None:
                tree_prefix = f"/api/models/{outer.repo_id}/tree/main"
                if self.path.startswith(tree_prefix):
                    items = []
                    for rel, data in outer.files.items():
                        items.append(
                            {
                                "type": "file",
                                "path": rel,
                                "size": len(data),
                                "lfs": {
                                    "oid": hashlib.sha256(data).hexdigest(),
                                    "size": len(data),
                                },
                            }
                        )
                    body = json.dumps(items).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                resolve_prefix = f"/{outer.repo_id}/resolve/main/"
                if self.path.startswith(resolve_prefix):
                    rel = self.path[len(resolve_prefix) :].split("?", 1)[0]
                    if rel not in outer.files:
                        self.send_response(404)
                        self.end_headers()
                        return
                    data = outer.files[rel]
                    range_hdr = self.headers.get("Range")
                    if range_hdr and range_hdr.startswith("bytes="):
                        outer.range_requests += 1
                        start = int(range_hdr[len("bytes=") :].split("-", 1)[0])
                        chunk = data[start:]
                        self.send_response(206)
                        self.send_header("Content-Range", f"bytes {start}-{len(data)-1}/{len(data)}")
                        self.send_header("Content-Length", str(len(chunk)))
                        self.end_headers()
                        self.wfile.write(chunk)
                        return
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return

                self.send_response(404)
                self.end_headers()

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    @property
    def url(self) -> str:
        host, port = self._server.server_address
        return f"http://{host}:{port}"

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


class MultimodalManagerTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.paths = RuntimePaths(
            base_dir=root / "models",
            state_dir=root / "state",
            tools_dir=root / "tools",
            omlx_model_dir=root / "state" / "omlx" / "models",
            home_dir=root / "home",
        )
        (root / "home").mkdir(parents=True, exist_ok=True)
        self.platform_supported = detect_platform(allow_unsupported=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_catalog_contains_expected_non_llm_engines_and_models(self) -> None:
        engine_ids = [e.id for e in ENGINES]
        model_ids = [m.id for m in MODELS]
        self.assertEqual(
            engine_ids,
            ["omlx", "mflux", "mlx-video", "onnx-runtime", "sherpa-onnx", "mlx-audio"],
        )
        self.assertEqual(
            model_ids,
            [
                "qwen3-embedding-0.6b",
                "qwen3-reranker-0.6b",
                "flux2-klein-4b",
                "z-image-turbo",
                "qwen-image-2.1",
                "iris-3b",
                "wan2.1-t2v-1.3b",
                "qwen3-embedding-0.6b-onnx",
                "qwen3-reranker-0.6b-onnx",
                "pp-ocrv6-medium",
                "lx-kokoro-v1.1-multi",
                "lx-funasr-nano-int8",
                "lx-qwen3-asr-1.7b-8bit",
                "lx-qwen3-tts-0.6b-customvoice",
            ],
        )
        mflux_eng = [e for e in ENGINES if e.id == "mflux"][0]
        self.assertEqual(mflux_eng.package_spec, "mflux>=0.25.0")
        self.assertIn("mflux>=0.25.0", mflux_eng.packages)
        self.assertIn("pillow>=13.0.0", mflux_eng.packages)
        self.assertIn("PIL", mflux_eng.verify_imports)
        self.assertEqual(mflux_eng.python_version_spec, ">=3.11")
        self.assertEqual(mflux_eng.min_python, "3.11")
        self.assertEqual(
            mflux_eng.executables,
            (
                "mflux-generate-flux2",
                "mflux-generate-flux2-edit",
                "mflux-generate-z-image-turbo",
                "mflux-generate-qwen-2.1",
                "mflux-generate-qwen-2.1-edit",
                "mflux-generate-iris",
            ),
        )

    def test_cli_status_json_shape_and_isolation(self) -> None:
        proc = subprocess.run(
            [
                sys.executable,
                "-P",
                "-s",
                "-m",
                "localmodels_multimodal",
                "status",
                "--base-dir",
                str(self.paths.base_dir),
                "--state-dir",
                str(self.paths.state_dir),
                "--tools-dir",
                str(self.paths.tools_dir),
                "--omlx-model-dir",
                str(self.paths.omlx_model_dir),
                "--home-dir",
                str(self.paths.home_dir),
                "--allow-unsupported-platform",
                "--json",
            ],
            env={
                "PYTHONPATH": str(PACKAGE_ROOT),
                "PATH": "",
                "HOME": str(self.paths.home_dir),
            },
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        doc = json.loads(proc.stdout)
        self.assertEqual(doc["schema"], SCHEMA_STATUS)
        self.assertEqual(len(doc["engines"]), 6)
        self.assertEqual(len(doc["models"]), 14)
        omlx_app = Path("/Applications/oMLX.app/Contents/MacOS/omlx-cli")
        for eng in doc["engines"]:
            if eng["id"] == "omlx" and omlx_app.is_file():
                self.assertEqual(eng["state"], "installed")
                self.assertEqual(eng["origin"], "external")
                self.assertFalse(eng["can_uninstall"])
            else:
                self.assertEqual(eng["state"], "absent")
                self.assertEqual(eng["origin"], "none")
                self.assertTrue(eng["can_install"])
                self.assertFalse(eng["can_uninstall"])

    def test_engine_install_and_uninstall_roundtrip_via_isolated_uv(self) -> None:
        fake_bin = self.paths.resolved_home() / ".local" / "bin"
        fake_uv = fake_bin / "uv"
        # Fake `uv` creates a minimal venv bin dir and installs a mock mflux CLI.
        _make_executable(
            fake_uv,
            "#!/bin/sh\n"
            "cmd=\"$1\"\n"
            "if [ \"$cmd\" = \"venv\" ]; then\n"
            "  shift\n"
            "  while [ \"$#\" -gt 1 ]; do shift; done\n"
            "  mkdir -p \"$1/bin\"\n"
            "  cat << 'EOF' > \"$1/bin/python\"\n"
            "#!/bin/sh\n"
            "case \"$*\" in\n"
            "  *platform.python_version*) printf '{\"version\":\"3.12.8\"}\\n' ;;\n"
            "  *\"'pillow'\"*|*\"'Pillow'\"*|*__version__*) printf '{\"version\":\"13.0.0\"}\\n' ;;\n"
            "  *\"'mflux'\"*) printf '{\"version\":\"0.25.0\"}\\n' ;;\n"
            "  *) exit 0 ;;\n"
            "esac\n"
            "EOF\n"
            "  chmod +x \"$1/bin/python\"\n"
            "  exit 0\n"
            "fi\n"
            "if [ \"$cmd\" = \"pip\" ]; then\n"
            "  shift; shift\n"
            "  py=\"\"\n"
            "  while [ \"$#\" -gt 0 ]; do\n"
            "    if [ \"$1\" = \"--python\" ]; then py=\"$2\"; shift 2; continue; fi\n"
            "    shift\n"
            "  done\n"
            "  bindir=$(dirname \"$py\")\n"
            "  printf '#!/bin/sh\\necho mflux\\n' > \"$bindir/mflux-generate-flux2\"\n"
            "  chmod +x \"$bindir/mflux-generate-flux2\"\n"
            "  exit 0\n"
            "fi\n"
            "exit 1\n",
        )
        proc = subprocess.run(
            [
                sys.executable,
                "-P",
                "-s",
                "-m",
                "localmodels_multimodal",
                "engine",
                "install",
                "mflux",
                "--base-dir",
                str(self.paths.base_dir),
                "--state-dir",
                str(self.paths.state_dir),
                "--tools-dir",
                str(self.paths.tools_dir),
                "--home-dir",
                str(self.paths.home_dir),
                "--allow-unsupported-platform",
                "--jsonl",
            ],
            env={
                "PYTHONPATH": str(PACKAGE_ROOT),
                "PATH": f"{fake_bin}{os.pathsep}{os.environ.get('PATH', '')}",
                "HOME": str(self.paths.home_dir),
            },
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        lines = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
        self.assertTrue(any(ev.get("event") == "progress" for ev in lines))
        result_ev = [ev for ev in lines if ev.get("event") == "result"][-1]
        self.assertEqual(result_ev["engine"]["origin"], "managed")
        self.assertEqual(result_ev["engine"]["state"], "installed")
        self.assertTrue(result_ev["engine"]["can_uninstall"])
        self.assertTrue(result_ev.get("estimated"))
        self.assertTrue(result_ev.get("transfers"))
        self.assertTrue(result_ev["transfers"][0]["estimated"])
        self.assertEqual(result_ev["transfers"][0]["status"], "complete")

        after = uninstall_engine("mflux", self.paths, self.platform_supported)
        self.assertEqual(after["state"], "absent")
        self.assertEqual(after["origin"], "none")

    def test_mflux_engine_install_pins_floor_and_records_manifest_versions(self) -> None:
        fake_bin = self.paths.resolved_home() / ".local" / "bin"
        fake_uv = fake_bin / "uv"
        pip_args_log = self.paths.state_dir / "uv_pip_args.txt"
        self.paths.state_dir.mkdir(parents=True, exist_ok=True)
        _make_executable(
            fake_uv,
            "#!/bin/sh\n"
            "cmd=\"$1\"\n"
            "if [ \"$cmd\" = \"venv\" ]; then\n"
            "  shift\n"
            "  while [ \"$#\" -gt 1 ]; do shift; done\n"
            "  mkdir -p \"$1/bin\"\n"
            "  cat << 'EOF' > \"$1/bin/python\"\n"
            "#!/bin/sh\n"
            "case \"$*\" in\n"
            "  *platform.python_version*) printf '{\"version\":\"3.12.8\"}\\n' ;;\n"
            "  *\"'pillow'\"*|*\"'Pillow'\"*|*__version__*) printf '{\"version\":\"13.0.0\"}\\n' ;;\n"
            "  *\"'mflux'\"*) printf '{\"version\":\"0.25.0\"}\\n' ;;\n"
            "  *) exit 0 ;;\n"
            "esac\n"
            "EOF\n"
            "  chmod +x \"$1/bin/python\"\n"
            "  exit 0\n"
            "fi\n"
            "if [ \"$cmd\" = \"pip\" ]; then\n"
            f"  printf '%s\\n' \"$@\" > \"{pip_args_log}\"\n"
            "  shift; shift\n"
            "  py=\"\"\n"
            "  while [ \"$#\" -gt 0 ]; do\n"
            "    if [ \"$1\" = \"--python\" ]; then py=\"$2\"; shift 2; continue; fi\n"
            "    shift\n"
            "  done\n"
            "  bindir=$(dirname \"$py\")\n"
            "  printf '#!/bin/sh\\necho mflux\\n' > \"$bindir/mflux-generate-flux2\"\n"
            "  chmod +x \"$bindir/mflux-generate-flux2\"\n"
            "  exit 0\n"
            "fi\n"
            "exit 1\n",
        )
        proc = subprocess.run(
            [
                sys.executable,
                "-P",
                "-s",
                "-m",
                "localmodels_multimodal",
                "engine",
                "install",
                "mflux",
                "--base-dir",
                str(self.paths.base_dir),
                "--state-dir",
                str(self.paths.state_dir),
                "--tools-dir",
                str(self.paths.tools_dir),
                "--home-dir",
                str(self.paths.home_dir),
                "--allow-unsupported-platform",
                "--jsonl",
            ],
            env={
                "PYTHONPATH": str(PACKAGE_ROOT),
                "PATH": f"{fake_bin}{os.pathsep}{os.environ.get('PATH', '')}",
                "HOME": str(self.paths.home_dir),
            },
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        self.assertEqual(proc.returncode, 0)
        pip_args = pip_args_log.read_text(encoding="utf-8").splitlines()
        self.assertIn("mflux>=0.25.0", pip_args)
        self.assertIn("pillow>=13.0.0", pip_args)
        manifest_path = self.paths.engine_root("mflux") / ".installed.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(manifest.get("version"), "0.25.0")
        self.assertEqual(manifest.get("python_version"), "3.12.8")
        self.assertEqual(manifest.get("pillow_version"), "13.0.0")

    def test_mflux_engine_rejects_python_below_3_11(self) -> None:
        from localmodels_multimodal import engines

        mflux_spec = [e for e in ENGINES if e.id == "mflux"][0]
        fake_py310 = self.paths.state_dir / "python3.10"
        self.paths.state_dir.mkdir(parents=True, exist_ok=True)
        _make_executable(
            fake_py310,
            "#!/bin/sh\necho '3 10'\n",
        )
        with self.assertRaises(MultimodalError) as ctx:
            engines._resolve_engine_python_selector(
                mflux_spec,
                self.platform_supported,
                python_bin=str(fake_py310),
                uv_path=None,
            )
        self.assertEqual(ctx.exception.code, "PYTHON_VERSION_UNSUPPORTED")

    def test_mflux_rejects_python_release_candidate_in_selector_and_staged_install(self) -> None:
        from localmodels_multimodal import engines

        mflux_spec = [e for e in ENGINES if e.id == "mflux"][0]

        # 1. Selector must reject 3.11.0rc1 and 3.10.14 while accepting 3.11.0 final.
        FakeVersionInfo = collections.namedtuple(
            "version_info", ["major", "minor", "micro", "releaselevel", "serial"]
        )
        with mock.patch.object(sys, "version_info", FakeVersionInfo(3, 11, 0, "candidate", 1)):
            with self.assertRaises(MultimodalError) as ctx:
                engines._resolve_engine_python_selector(
                    mflux_spec,
                    self.platform_supported,
                    python_bin=sys.executable,
                    uv_path=None,
                )
            self.assertEqual(ctx.exception.code, "PYTHON_VERSION_UNSUPPORTED")

        with mock.patch.object(sys, "version_info", FakeVersionInfo(3, 10, 14, "final", 0)):
            with self.assertRaises(MultimodalError) as ctx:
                engines._resolve_engine_python_selector(
                    mflux_spec,
                    self.platform_supported,
                    python_bin=sys.executable,
                    uv_path=None,
                )
            self.assertEqual(ctx.exception.code, "PYTHON_VERSION_UNSUPPORTED")

        with mock.patch.object(sys, "version_info", FakeVersionInfo(3, 11, 0, "final", 0)):
            base_py, selector = engines._resolve_engine_python_selector(
                mflux_spec,
                self.platform_supported,
                python_bin=sys.executable,
                uv_path=None,
            )
            self.assertEqual(base_py, sys.executable)
            self.assertEqual(selector, sys.executable)

        # Also accept plain-tuple sys.version_info mocks and reject RC tuples.
        with mock.patch.object(sys, "version_info", (3, 11, 0, "candidate", 1)):
            with self.assertRaises(MultimodalError) as ctx:
                engines._resolve_engine_python_selector(
                    mflux_spec,
                    self.platform_supported,
                    python_bin=sys.executable,
                    uv_path=None,
                )
            self.assertEqual(ctx.exception.code, "PYTHON_VERSION_UNSUPPORTED")

        # 2. Staged install reporting Python 3.11.0rc1 or Pillow 13.0.0rc1 must be
        #    refused BEFORE promoting the staging directory into final_root.
        for label, py_ver, pil_ver, want_code in (
            ("python_rc", "3.11.0rc1", "13.0.0", "PYTHON_VERSION_UNSUPPORTED"),
            ("pillow_rc", "3.12.8", "13.0.0rc1", "INSTALL_VERIFY_FAILED"),
        ):
            with self.subTest(case=label):
                case_root = Path(self._tmp.name) / f"rc-stage-{label}"
                case_paths = RuntimePaths(
                    base_dir=case_root / "models",
                    state_dir=case_root / "state",
                    tools_dir=case_root / "tools",
                    home_dir=case_root / "home",
                )
                fake_bin = case_paths.resolved_home() / ".local" / "bin"
                fake_uv = fake_bin / "uv"
                _make_executable(
                    fake_uv,
                    "#!/bin/sh\n"
                    "cmd=\"$1\"\n"
                    "if [ \"$cmd\" = \"venv\" ]; then\n"
                    "  shift\n"
                    "  while [ \"$#\" -gt 1 ]; do shift; done\n"
                    "  mkdir -p \"$1/bin\"\n"
                    "  cat << 'EOF' > \"$1/bin/python\"\n"
                    "#!/bin/sh\n"
                    "case \"$*\" in\n"
                    f"  *platform.python_version*) printf '{{\"version\":\"{py_ver}\"}}\\n' ;;\n"
                    f"  *\"'pillow'\"*|*\"'Pillow'\"*|*__version__*) printf '{{\"version\":\"{pil_ver}\"}}\\n' ;;\n"
                    "  *\"'mflux'\"*) printf '{\"version\":\"0.25.0\"}\\n' ;;\n"
                    "  *) exit 0 ;;\n"
                    "esac\n"
                    "EOF\n"
                    "  chmod +x \"$1/bin/python\"\n"
                    "  exit 0\n"
                    "fi\n"
                    "if [ \"$cmd\" = \"pip\" ]; then\n"
                    "  shift; shift\n"
                    "  py=\"\"\n"
                    "  while [ \"$#\" -gt 0 ]; do\n"
                    "    if [ \"$1\" = \"--python\" ]; then py=\"$2\"; shift 2; continue; fi\n"
                    "    shift\n"
                    "  done\n"
                    "  bindir=$(dirname \"$py\")\n"
                    "  printf '#!/bin/sh\\necho mflux\\n' > \"$bindir/mflux-generate-flux2\"\n"
                    "  chmod +x \"$bindir/mflux-generate-flux2\"\n"
                    "  exit 0\n"
                    "fi\n"
                    "exit 1\n",
                )
                with mock.patch.dict(os.environ, {"PATH": f"{fake_bin}{os.pathsep}{os.environ.get('PATH', '')}"}):
                    with self.assertRaises(MultimodalError) as err_ctx:
                        install_engine("mflux", case_paths, self.platform_supported, lambda _e: None)
                self.assertEqual(err_ctx.exception.code, want_code)
                self.assertFalse(case_paths.engine_root("mflux").exists())

    def test_mflux_real_wheel_install_launchers_executable_after_activation(self) -> None:
        if os.name == "nt":
            self.skipTest("POSIX console-script shebang smoke test")

        index_dir = Path(self._tmp.name) / "wheel-index"
        mflux_pkg_dir = index_dir / "mflux"
        pillow_pkg_dir = index_dir / "pillow"
        mflux_pkg_dir.mkdir(parents=True, exist_ok=True)
        pillow_pkg_dir.mkdir(parents=True, exist_ok=True)

        mflux_whl = mflux_pkg_dir / "mflux-0.25.0-py3-none-any.whl"
        with zipfile.ZipFile(mflux_whl, "w") as zf:
            zf.writestr(
                "mflux/__init__.py",
                "def flux2(): print('MFLUX_FLUX2_OK')\n"
                "def flux2_edit(): print('MFLUX_EDIT_OK')\n"
                "def z_image(): print('MFLUX_ZIMAGE_OK')\n",
            )
            zf.writestr(
                "mflux-0.25.0.dist-info/METADATA",
                "Metadata-Version: 2.1\nName: mflux\nVersion: 0.25.0\n",
            )
            zf.writestr(
                "mflux-0.25.0.dist-info/WHEEL",
                "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
            )
            zf.writestr(
                "mflux-0.25.0.dist-info/entry_points.txt",
                "[console_scripts]\n"
                "mflux-generate-flux2 = mflux:flux2\n"
                "mflux-generate-flux2-edit = mflux:flux2_edit\n"
                "mflux-generate-z-image-turbo = mflux:z_image\n",
            )
            zf.writestr("mflux-0.25.0.dist-info/RECORD", "")
        (mflux_pkg_dir / "index.html").write_text(
            f'<a href="{mflux_whl.name}">{mflux_whl.name}</a>\n',
            encoding="utf-8",
        )

        pillow_whl = pillow_pkg_dir / "pillow-13.0.0-py3-none-any.whl"
        with zipfile.ZipFile(pillow_whl, "w") as zf:
            zf.writestr("PIL/__init__.py", "__version__ = '13.0.0'\n")
            zf.writestr(
                "pillow-13.0.0.dist-info/METADATA",
                "Metadata-Version: 2.1\nName: pillow\nVersion: 13.0.0\n",
            )
            zf.writestr(
                "pillow-13.0.0.dist-info/WHEEL",
                "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
            )
            zf.writestr("pillow-13.0.0.dist-info/RECORD", "")
        (pillow_pkg_dir / "index.html").write_text(
            f'<a href="{pillow_whl.name}">{pillow_whl.name}</a>\n',
            encoding="utf-8",
        )

        index_url = index_dir.as_uri()
        modes: List[Tuple[str, bool]] = [("pip", True)]
        if shutil.which("uv"):
            modes.insert(0, ("uv", False))

        expected_outputs = {
            "mflux-generate-flux2": "MFLUX_FLUX2_OK",
            "mflux-generate-flux2-edit": "MFLUX_EDIT_OK",
            "mflux-generate-z-image-turbo": "MFLUX_ZIMAGE_OK",
        }

        for mode_name, disable_uv in modes:
            with self.subTest(installer=mode_name):
                case_root = Path(self._tmp.name) / f"real-wheel-{mode_name}"
                case_paths = RuntimePaths(
                    base_dir=case_root / "models",
                    state_dir=case_root / "state",
                    tools_dir=case_root / "tools",
                    home_dir=case_root / "home",
                )
                with mock.patch.dict(
                    os.environ,
                    {
                        "UV_DEFAULT_INDEX": index_url,
                        "PIP_INDEX_URL": index_url,
                    },
                ):
                    status = install_engine(
                        "mflux",
                        case_paths,
                        self.platform_supported,
                        lambda _e: None,
                        python_bin=sys.executable,
                        disable_uv=disable_uv,
                    )
                self.assertEqual(status["state"], "installed")
                self.assertEqual(status["origin"], "managed")

                bin_dir = case_paths.engine_bin_dir("mflux")
                for exe_name, want_out in expected_outputs.items():
                    launcher = bin_dir / exe_name
                    self.assertTrue(launcher.is_file(), f"{mode_name}: missing {launcher}")
                    proc = subprocess.run(
                        [str(launcher)],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                        timeout=10,
                        check=False,
                    )
                    self.assertEqual(
                        proc.returncode,
                        0,
                        f"{mode_name} {exe_name} failed to start after activation: stderr={proc.stderr!r}",
                    )
                    self.assertEqual(proc.stdout.strip(), want_out)

                manifest = json.loads(case_paths.engine_manifest("mflux").read_text(encoding="utf-8"))
                self.assertEqual(manifest.get("version"), "0.25.0")
                self.assertEqual(manifest.get("pillow_version"), "13.0.0")
                self.assertTrue(manifest.get("python_version"))

    def test_mflux_version_parser_parity_with_go_rules(self) -> None:
        from localmodels_multimodal import engines

        # Ordering invariants must match Go ParseMFluxVersion / Compare 100%.
        ordered_pairs = [
            ("0.24.0", "0.25.0.dev1"),
            ("0.25.0.dev1", "0.25.0rc1"),
            ("0.25.0rc1", "0.25.0"),
            ("12.1.1", "13.0.0.dev0"),
            ("13.0.0.dev0", "13.0.0a1"),
            ("13.0.0a1", "13.0.0b1"),
            ("13.0.0b1", "13.0.0rc1"),
            ("13.0.0rc1", "13.0.0"),
            ("13.0.0", "13.0.0.post1"),
            ("3.10.14", "3.11.0rc1"),
            ("3.11.0rc1", "3.11.0"),
        ]
        for lower, higher in ordered_pairs:
            p_low = engines._parse_mflux_version(lower)
            p_high = engines._parse_mflux_version(higher)
            self.assertIsNotNone(p_low, f"failed parsing {lower!r}")
            self.assertIsNotNone(p_high, f"failed parsing {higher!r}")
            self.assertLess(p_low, p_high, f"expected {lower!r} < {higher!r}")

        self.assertTrue(engines._version_at_least("3.11.0", "3.11.0"))
        self.assertTrue(engines._version_at_least("3.11", "3.11.0"))
        self.assertFalse(engines._version_at_least("3.11.0rc1", "3.11.0"))
        self.assertFalse(engines._version_at_least("13.0.0rc1", "13.0.0"))
        self.assertTrue(engines._version_at_least("13.0.0.post1", "13.0.0"))

        malformed = [
            "",
            "   ",
            "13.0.0\n",
            "13.0.0\r",
            "13.0.0\t",
            " 13.0.0",
            "13.0.0 ",
            "13.0.0\x00",
            "13..0",
            "13.0.0._rc1",
            "13.0.0+bad/meta",
            "1" * 130,
        ]
        for raw in malformed:
            self.assertIsNone(engines._parse_mflux_version(raw), f"expected invalid for {raw!r}")
            self.assertFalse(engines._version_at_least(raw, "13.0.0"))

        # Conservative Pillow selection must pick lower valid or preserve malformed.
        self.assertEqual(engines._select_conservative_pillow_version("12.1.1", "13.0.0"), "12.1.1")
        self.assertEqual(engines._select_conservative_pillow_version("13.0.0\n", "13.0.0"), "13.0.0\n")

        # Short-path direct shebang AND space-path sh-exec wrapper must both relocate cleanly.
        if os.name != "nt":
            mflux_spec = [e for e in ENGINES if e.id == "mflux"][0]
            short_base = Path(self._tmp.name) / "reloc-short"
            short_stage = short_base / ".mflux.tmp-short"
            short_bin = short_stage / "venv" / "bin"
            short_bin.mkdir(parents=True, exist_ok=True)
            _make_executable(short_bin / "python", f"#!/bin/sh\nexec '{sys.executable}' \"$@\"\n")
            short_cli = short_bin / "mflux-generate-flux2"
            _make_executable(short_cli, f"#!{short_stage}/venv/bin/python3\nprint('SHORT_OK')\n")
            engines._make_venv_launchers_relocatable(short_stage, short_bin, short_base)
            short_final = short_base / "mflux"
            os.replace(short_stage, short_final)
            short_activated = short_final / "venv" / "bin" / "mflux-generate-flux2"
            self.assertNotIn(str(short_stage), short_activated.read_text(encoding="utf-8"))
            engines._verify_engine_launchers(short_final / "venv" / "bin", mflux_spec, forbidden_root=short_stage)
            short_run = subprocess.run([str(short_activated)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=True)
            self.assertEqual(short_run.stdout.strip(), "SHORT_OK")

            space_base = Path(self._tmp.name) / "reloc space dir"
            space_stage = space_base / ".mflux.tmp-space"
            space_bin = space_stage / "venv" / "bin"
            space_bin.mkdir(parents=True, exist_ok=True)
            _make_executable(space_bin / "python", f"#!/bin/sh\nexec '{sys.executable}' \"$@\"\n")
            space_cli = space_bin / "mflux-generate-flux2-edit"
            _make_executable(
                space_cli,
                "#!/bin/sh\n"
                f"'''exec' '{space_stage}/venv/bin/python3' \"$0\" \"$@\"\n"
                "' ''' #\"\n"
                "print('SPACE_OK')\n",
            )
            engines._make_venv_launchers_relocatable(space_stage, space_bin, space_base)
            space_final = space_base / "mflux"
            os.replace(space_stage, space_final)
            space_activated = space_final / "venv" / "bin" / "mflux-generate-flux2-edit"
            self.assertNotIn(str(space_stage), space_activated.read_text(encoding="utf-8"))
            engines._verify_engine_launchers(space_final / "venv" / "bin", mflux_spec, forbidden_root=space_stage)
            space_run = subprocess.run([str(space_activated)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=True)
            self.assertEqual(space_run.stdout.strip(), "SPACE_OK")

    def test_mflux_real_subprocess_probe_and_staged_install_reject_trailing_cr(self) -> None:
        from localmodels_multimodal import engines

        if os.name == "nt":
            self.skipTest("POSIX local wheel installer subprocess boundary test")

        # 1. Direct real subprocess boundary check: PIL.__version__ ending in \r, \n, \r\n, or space
        #    must survive subprocess framing verbatim and fail strict floor verification.
        for label, attr_val in (
            ("trailing_cr", "13.0.0\r"),
            ("trailing_lf", "13.0.0\n"),
            ("trailing_crlf", "13.0.0\r\n"),
            ("trailing_space", "13.0.0 "),
        ):
            with self.subTest(direct_probe=label):
                site_dir = Path(self._tmp.name) / f"probe-site-{label}"
                (site_dir / "PIL").mkdir(parents=True, exist_ok=True)
                (site_dir / "PIL" / "__init__.py").write_text(
                    f"__version__ = {attr_val!r}\n",
                    encoding="utf-8",
                )
                dist_info = site_dir / "pillow-13.0.0.dist-info"
                dist_info.mkdir(parents=True, exist_ok=True)
                (dist_info / "METADATA").write_text(
                    "Metadata-Version: 2.1\nName: pillow\nVersion: 13.0.0\n",
                    encoding="utf-8",
                )
                env = dict(os.environ)
                env["PYTHONPATH"] = str(site_dir)
                probed = engines._probe_pillow_version(Path(sys.executable), env)
                self.assertEqual(probed, attr_val)
                self.assertFalse(engines._version_at_least(probed, "13.0.0"))

        # 2. Full staged wheel install (uv when present, else pip) with Pillow metadata 13.0.0
        #    and malformed PIL.__version__ (including trailing \r) must fail closed before activation.
        use_disable_uv = shutil.which("uv") is None
        for label, attr_val in (
            ("trailing_cr", "13.0.0\r"),
            ("trailing_lf", "13.0.0\n"),
            ("trailing_space", "13.0.0 "),
        ):
            with self.subTest(staged_install=label):
                index_dir = Path(self._tmp.name) / f"cr-index-{label}"
                mflux_pkg_dir = index_dir / "mflux"
                pillow_pkg_dir = index_dir / "pillow"
                mflux_pkg_dir.mkdir(parents=True, exist_ok=True)
                pillow_pkg_dir.mkdir(parents=True, exist_ok=True)

                mflux_whl = mflux_pkg_dir / "mflux-0.25.0-py3-none-any.whl"
                with zipfile.ZipFile(mflux_whl, "w") as zf:
                    zf.writestr(
                        "mflux/__init__.py",
                        "def flux2(): print('OK')\n"
                        "def flux2_edit(): print('OK')\n"
                        "def z_image(): print('OK')\n",
                    )
                    zf.writestr(
                        "mflux-0.25.0.dist-info/METADATA",
                        "Metadata-Version: 2.1\nName: mflux\nVersion: 0.25.0\n",
                    )
                    zf.writestr(
                        "mflux-0.25.0.dist-info/WHEEL",
                        "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
                    )
                    zf.writestr(
                        "mflux-0.25.0.dist-info/entry_points.txt",
                        "[console_scripts]\n"
                        "mflux-generate-flux2 = mflux:flux2\n"
                        "mflux-generate-flux2-edit = mflux:flux2_edit\n"
                        "mflux-generate-z-image-turbo = mflux:z_image\n",
                    )
                    zf.writestr("mflux-0.25.0.dist-info/RECORD", "")
                (mflux_pkg_dir / "index.html").write_text(
                    f'<a href="{mflux_whl.name}">{mflux_whl.name}</a>\n',
                    encoding="utf-8",
                )

                pillow_whl = pillow_pkg_dir / "pillow-13.0.0-py3-none-any.whl"
                with zipfile.ZipFile(pillow_whl, "w") as zf:
                    zf.writestr("PIL/__init__.py", f"__version__ = {attr_val!r}\n")
                    zf.writestr(
                        "pillow-13.0.0.dist-info/METADATA",
                        "Metadata-Version: 2.1\nName: pillow\nVersion: 13.0.0\n",
                    )
                    zf.writestr(
                        "pillow-13.0.0.dist-info/WHEEL",
                        "Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
                    )
                    zf.writestr("pillow-13.0.0.dist-info/RECORD", "")
                (pillow_pkg_dir / "index.html").write_text(
                    f'<a href="{pillow_whl.name}">{pillow_whl.name}</a>\n',
                    encoding="utf-8",
                )

                index_url = index_dir.as_uri()
                case_root = Path(self._tmp.name) / f"cr-stage-{label}"
                case_paths = RuntimePaths(
                    base_dir=case_root / "models",
                    state_dir=case_root / "state",
                    tools_dir=case_root / "tools",
                    home_dir=case_root / "home",
                )
                with mock.patch.dict(
                    os.environ,
                    {
                        "UV_DEFAULT_INDEX": index_url,
                        "PIP_INDEX_URL": index_url,
                    },
                ):
                    with self.assertRaises(MultimodalError) as err_ctx:
                        install_engine(
                            "mflux",
                            case_paths,
                            self.platform_supported,
                            lambda _e: None,
                            python_bin=sys.executable,
                            disable_uv=use_disable_uv,
                        )
                self.assertEqual(err_ctx.exception.code, "INSTALL_VERIFY_FAILED")
                self.assertFalse(case_paths.engine_root("mflux").exists())

    def test_managed_vs_external_engine_detection_and_uninstall_guard(self) -> None:
        external_bin = self.paths.resolved_home() / ".local" / "bin" / "mflux-generate-flux2"
        _make_executable(external_bin)

        mflux_spec = [e for e in ENGINES if e.id == "mflux"][0]
        ext_view = probe_engine(mflux_spec, self.paths, self.platform_supported)
        self.assertEqual(ext_view["origin"], "external")
        self.assertEqual(ext_view["state"], "installed")
        self.assertFalse(ext_view["can_uninstall"])

        with self.assertRaises(MultimodalError) as ctx:
            uninstall_engine("mflux", self.paths, self.platform_supported)
        self.assertEqual(ctx.exception.code, "EXTERNAL_ENGINE_UNMANAGED")

        # Managed install takes precedence and can be cleanly uninstalled.
        managed_bin = self.paths.engine_bin_dir("mflux") / "mflux-generate-flux2"
        _make_executable(managed_bin)
        atomic_write_json(
            self.paths.engine_manifest("mflux"),
            {"engine_id": "mflux", "version": "0.24.0"},
        )
        mgr_view = probe_engine(mflux_spec, self.paths, self.platform_supported)
        self.assertEqual(mgr_view["origin"], "managed")
        self.assertEqual(mgr_view["version"], "0.24.0")
        self.assertTrue(mgr_view["can_uninstall"])

        after = uninstall_engine("mflux", self.paths, self.platform_supported)
        self.assertEqual(after["origin"], "external")
        self.assertFalse(self.paths.engine_root("mflux").exists())

    def test_model_download_verify_and_remove_roundtrip(self) -> None:
        spec = [m for m in MODELS if m.id == "qwen3-embedding-0.6b"][0]
        payload = {
            "config.json": b'{"architectures":["Qwen3Model"]}',
            "model.safetensors": b"FAKEWEIGHTS" * 1024,
            "tokenizer/vocab.json": b"{}",
        }
        srv = MockHFServer(payload, spec.repo_id)
        events: List[Dict[str, Any]] = []
        try:
            result = download_model(
                spec.id,
                self.paths,
                self.platform_supported,
                events.append,
                hf_endpoint=srv.url,
            )
            self.assertEqual(result["state"], "installed")
            self.assertEqual(result["origin"], "managed")
            self.assertTrue(result["can_remove"])
            self.assertGreater(result["disk_bytes"], 0)
            self.assertTrue(Path(result["local_path"], "model.safetensors").is_file())
            self.assertTrue(any(ev.get("schema") == SCHEMA_EVENT and ev.get("event") == "progress" for ev in events))
            self.assertTrue(any(ev.get("event") == "result" for ev in events))

            # Removing deletes managed weights cleanly.
            removed = remove_model(spec.id, self.paths, self.platform_supported)
            self.assertEqual(removed["state"], "absent")
            self.assertEqual(removed["origin"], "none")
            self.assertFalse(Path(result["local_path"]).exists())
        finally:
            srv.close()

    def test_model_download_rejects_traversal_paths(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        srv = MockHFServer({"../escape.safetensors": b"bad"}, spec.repo_id)
        try:
            with self.assertRaises(MultimodalError) as ctx:
                download_model(
                    spec.id,
                    self.paths,
                    self.platform_supported,
                    lambda _e: None,
                    hf_endpoint=srv.url,
                )
            self.assertEqual(ctx.exception.code, "NETWORK_UNAVAILABLE")
            probed = probe_model(spec, self.paths, self.platform_supported)
            self.assertEqual(probed["state"], "failed")
        finally:
            srv.close()

    def test_external_model_detected_and_protected_from_remove(self) -> None:
        spec = [m for m in MODELS if m.id == "qwen3-reranker-0.6b"][0]
        ext_dir = self.paths.resolved_home() / ".omlx" / "models" / "Qwen3-Reranker-0.6B-4bit"
        ext_dir.mkdir(parents=True, exist_ok=True)
        (ext_dir / "model.safetensors").write_bytes(b"12345")

        probed = probe_model(spec, self.paths, self.platform_supported)
        self.assertEqual(probed["state"], "installed")
        self.assertEqual(probed["origin"], "external")
        self.assertFalse(probed["can_remove"])

        with self.assertRaises(MultimodalError) as ctx:
            remove_model(spec.id, self.paths, self.platform_supported)
        self.assertEqual(ctx.exception.code, "EXTERNAL_MODEL_UNMANAGED")
        self.assertTrue(ext_dir.exists())

    def test_stale_running_job_is_reaped_on_status(self) -> None:
        spec = [m for m in MODELS if m.id == "flux2-klein-4b"][0]
        atomic_write_json(
            self.paths.job_file("model", spec.id),
            {
                "id": "mdl-dead",
                "pid": 99999999,
                "target_type": "model",
                "target_id": spec.id,
                "action": "download",
                "status": "running",
                "phase": "download",
                "done_bytes": 100,
                "total_bytes": 1000,
            },
        )
        probed = probe_model(spec, self.paths, self.platform_supported)
        self.assertEqual(probed["state"], "failed")
        self.assertEqual(probed["error"]["code"], "INTERRUPTED")

    def test_cli_unknown_target_returns_structured_action_error(self) -> None:
        proc = subprocess.run(
            [
                sys.executable,
                "-P",
                "-s",
                "-m",
                "localmodels_multimodal",
                "model",
                "remove",
                "nonexistent-model",
                "--base-dir",
                str(self.paths.base_dir),
                "--state-dir",
                str(self.paths.state_dir),
                "--tools-dir",
                str(self.paths.tools_dir),
                "--json",
            ],
            env={"PYTHONPATH": str(PACKAGE_ROOT)},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 1)
        doc = json.loads(proc.stdout)
        self.assertEqual(doc["schema"], SCHEMA_ACTION)
        self.assertFalse(doc["ok"])
        self.assertEqual(doc["code"], "MODEL_UNKNOWN")

    def test_download_file_hashes_in_flight_without_post_download_reread(self) -> None:
        data = os.urandom(3 * 256 * 1024 + 137)
        expected_sha = hashlib.sha256(data).hexdigest()
        repo_id = "org/inflight-test"
        srv = MockHFServer({"weights.safetensors": data}, repo_id)
        try:
            dest = Path(self._tmp.name) / "fresh" / "weights.safetensors"
            part_path = dest.with_name(dest.name + ".part")
            real_open = open
            part_read_opens: List[str] = []

            def spy_open(file: Any, mode: str = "r", *args: Any, **kwargs: Any) -> Any:
                if Path(file) == part_path and "r" in mode:
                    part_read_opens.append(mode)
                return real_open(file, mode, *args, **kwargs)

            reported: List[int] = []
            with mock.patch("builtins.open", side_effect=spy_open):
                written = _download_file(
                    srv.url,
                    repo_id,
                    "weights.safetensors",
                    dest,
                    len(data),
                    expected_sha,
                    reported.append,
                )
            self.assertEqual(written, len(data))
            self.assertEqual(sum(reported), len(data))
            self.assertEqual(dest.read_bytes(), data)
            self.assertEqual(part_read_opens, [], "fresh download should not re-open .part for read")

            # Resumed HTTP 206 download reads only the pre-existing prefix once before appending.
            resumed_dest = Path(self._tmp.name) / "resumed" / "weights.safetensors"
            resumed_part = resumed_dest.with_name(resumed_dest.name + ".part")
            resumed_dest.parent.mkdir(parents=True, exist_ok=True)
            prefix_len = 256 * 1024 + 19
            resumed_part.write_bytes(data[:prefix_len])
            resumed_read_bytes = 0

            class CountingReader:
                def __init__(self, inner: Any) -> None:
                    self._inner = inner

                def __enter__(self) -> "CountingReader":
                    self._inner.__enter__()
                    return self

                def __exit__(self, *exc: Any) -> Any:
                    return self._inner.__exit__(*exc)

                def read(self, size: int = -1) -> bytes:
                    nonlocal resumed_read_bytes
                    chunk = self._inner.read(size)
                    resumed_read_bytes += len(chunk)
                    return chunk

            resumed_read_opens: List[str] = []

            def spy_resume_open(file: Any, mode: str = "r", *args: Any, **kwargs: Any) -> Any:
                handle = real_open(file, mode, *args, **kwargs)
                if Path(file) == resumed_part and "r" in mode:
                    resumed_read_opens.append(mode)
                    return CountingReader(handle)
                return handle

            with mock.patch("builtins.open", side_effect=spy_resume_open):
                resumed_written = _download_file(
                    srv.url,
                    repo_id,
                    "weights.safetensors",
                    resumed_dest,
                    len(data),
                    expected_sha,
                    lambda _n: None,
                )
            self.assertEqual(resumed_written, len(data))
            self.assertEqual(srv.range_requests, 1)
            self.assertEqual(resumed_dest.read_bytes(), data)
            self.assertEqual(len(resumed_read_opens), 1)
            self.assertEqual(resumed_read_bytes, prefix_len)

            # Checksum mismatch unlinks the .part file and raises CHECKSUM_MISMATCH.
            bad_dest = Path(self._tmp.name) / "bad" / "weights.safetensors"
            bad_part = bad_dest.with_name(bad_dest.name + ".part")
            with self.assertRaises(MultimodalError) as ctx:
                _download_file(
                    srv.url,
                    repo_id,
                    "weights.safetensors",
                    bad_dest,
                    len(data),
                    "0" * 64,
                    lambda _n: None,
                )
            self.assertEqual(ctx.exception.code, "CHECKSUM_MISMATCH")
            self.assertFalse(bad_part.exists())
            self.assertFalse(bad_dest.exists())
        finally:
            srv.close()

    def test_per_item_platform_support_allows_cross_platform_without_host_failure(self) -> None:
        win_platform = {
            "os": "win32",
            "arch": "amd64",
            "platform_key": "windows/x86_64",
            "apple_silicon": False,
            "allow_unsupported": False,
            "supported": True,
        }
        omlx_spec = [e for e in ENGINES if e.id == "omlx"][0]
        omlx_view = probe_engine(omlx_spec, self.paths, win_platform)
        self.assertFalse(omlx_view["supported"])
        self.assertFalse(omlx_view["can_install"])
        self.assertIn("darwin/arm64", omlx_view["unsupported_reason"])
        self.assertEqual(omlx_view["supported_platforms"], ["darwin/arm64"])

        onnx_engine = EngineSpec(
            id="onnx-runtime",
            name="ONNX Runtime",
            modality="ocr",
            package_spec="onnxruntime",
            executables=("onnxruntime-worker",),
            external_paths=(),
            install_hint="Install ONNX Runtime.",
            supported_platforms=CROSS_PLATFORM_TARGETS,
        )
        onnx_view = probe_engine(onnx_engine, self.paths, win_platform)
        self.assertTrue(onnx_view["supported"])
        self.assertEqual(onnx_view["unsupported_reason"], "")
        self.assertTrue(onnx_view["can_install"])

        ok_linux, reason_linux = is_platform_supported(
            ("darwin", "linux", "windows"),
            {"platform_key": "linux/x86_64", "allow_unsupported": False},
        )
        self.assertTrue(ok_linux)
        self.assertEqual(reason_linux, "")

    def test_dir_has_weights_recognizes_onnx_and_ort(self) -> None:
        empty_dir = Path(self._tmp.name) / "no-weights"
        empty_dir.mkdir(parents=True, exist_ok=True)
        (empty_dir / "README.md").write_text("hello", encoding="utf-8")
        self.assertFalse(_dir_has_weights(empty_dir))

        onnx_dir = Path(self._tmp.name) / "onnx-weights"
        (onnx_dir / "det").mkdir(parents=True, exist_ok=True)
        (onnx_dir / "det" / "model.onnx").write_bytes(b"ONNX")
        self.assertTrue(_dir_has_weights(onnx_dir))

        ort_dir = Path(self._tmp.name) / "ort-weights"
        ort_dir.mkdir(parents=True, exist_ok=True)
        (ort_dir / "model.ort").write_bytes(b"ORT")
        self.assertTrue(_dir_has_weights(ort_dir))

    def test_modelscope_endpoint_validation_and_mirror_ordering(self) -> None:
        self.assertIn("modelscope.cn", ALLOWED_HF_HOSTS)
        self.assertIn("www.modelscope.cn", ALLOWED_HF_HOSTS)

        url, source = _validate_hf_endpoint("https://modelscope.cn/models/foo")
        self.assertEqual(url, "https://modelscope.cn")
        self.assertEqual(source, "modelscope")

        with self.assertRaises(MultimodalError) as http_err:
            _validate_hf_endpoint("http://modelscope.cn")
        self.assertEqual(http_err.exception.code, "INVALID_ENDPOINT")

        with self.assertRaises(MultimodalError) as cred_err:
            _validate_hf_endpoint("https://user:pass@modelscope.cn")
        self.assertEqual(cred_err.exception.code, "INVALID_ENDPOINT")

        with self.assertRaises(MultimodalError) as ssrf_err:
            _validate_hf_endpoint("https://evil.example.com")
        self.assertEqual(ssrf_err.exception.code, "INVALID_ENDPOINT")

        ms_order = ordered_endpoints("modelscope")
        self.assertEqual(ms_order[0], ("https://modelscope.cn", "modelscope"))
        cn_order = ordered_endpoints("cn", include_modelscope=True)
        self.assertEqual([s for _, s in cn_order], ["hf-mirror", "modelscope", "huggingface"])

    def test_multi_artifact_composite_model_download_and_metadata(self) -> None:
        det_repo = "PaddlePaddle/PP-OCRv6_medium_det_onnx"
        rec_repo = "PaddlePaddle/PP-OCRv6_medium_rec_onnx"
        det_bytes = b"DET_ONNX_WEIGHTS" * 64
        rec_bytes = b"REC_ONNX_WEIGHTS" * 64
        repos = {
            det_repo: {"inference.onnx": det_bytes, "config.json": b"{}"},
            rec_repo: {"inference.onnx": rec_bytes, "ppocr_keys.txt": b"abc\n"},
        }

        class MultiRepoHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_GET(self) -> None:
                for repo_id, file_map in repos.items():
                    tree_prefix = f"/api/models/{repo_id}/tree/main"
                    if self.path.startswith(tree_prefix):
                        items = [
                            {
                                "type": "file",
                                "path": rel,
                                "size": len(data),
                                "lfs": {"oid": hashlib.sha256(data).hexdigest(), "size": len(data)},
                            }
                            for rel, data in file_map.items()
                        ]
                        body = json.dumps(items).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    resolve_prefix = f"/{repo_id}/resolve/main/"
                    if self.path.startswith(resolve_prefix):
                        rel = self.path[len(resolve_prefix) :].split("?", 1)[0]
                        if rel in file_map:
                            data = file_map[rel]
                            self.send_response(200)
                            self.send_header("Content-Length", str(len(data)))
                            self.end_headers()
                            self.wfile.write(data)
                            return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MultiRepoHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        host, port = srv.server_address
        endpoint = f"http://{host}:{port}"

        composite_spec = ModelSpec(
            id="pp-ocrv6-medium-onnx",
            name="PP-OCRv6 Medium (ONNX)",
            engine="onnx-runtime",
            modality="ocr",
            role="ocr",
            license="Apache-2.0",
            quantization="FP32 ONNX",
            repo_id=det_repo,
            upstream_repo_id=det_repo,
            artifact_repo_id=det_repo,
            dir_name="pp-ocrv6-medium-onnx",
            estimated_disk_bytes=len(det_bytes) + len(rec_bytes),
            estimated_peak_bytes=256 * 1024 * 1024,
            supported_platforms=CROSS_PLATFORM_TARGETS,
            artifacts=(
                ArtifactSpec(repo_id=det_repo, subdir="det", files=("inference.onnx",)),
                ArtifactSpec(repo_id=rec_repo, subdir="rec", files=("inference.onnx", "ppocr_keys.txt")),
            ),
        )
        events: List[Dict[str, Any]] = []
        try:
            win_platform = {
                "os": "win32",
                "arch": "amd64",
                "platform_key": "windows/x86_64",
                "apple_silicon": False,
                "allow_unsupported": False,
                "supported": True,
            }
            result = download_model(
                composite_spec.id,
                self.paths,
                win_platform,
                events.append,
                hf_endpoint=endpoint,
                spec_override=composite_spec,
            )
            self.assertEqual(result["state"], "installed")
            self.assertEqual(result["artifacts_count"], 2)
            self.assertEqual(result["upstream_repo_id"], det_repo)
            self.assertTrue(result["supported"])
            root = Path(result["local_path"])
            self.assertEqual((root / "det" / "inference.onnx").read_bytes(), det_bytes)
            self.assertEqual((root / "rec" / "inference.onnx").read_bytes(), rec_bytes)
            self.assertEqual((root / "rec" / "ppocr_keys.txt").read_bytes(), b"abc\n")
            self.assertFalse((root / "det" / "config.json").exists(), "files filter should exclude unlisted files")

            result_ev = [ev for ev in events if ev.get("event") == "result"][-1]
            self.assertEqual(result_ev["source_host"], "127.0.0.1")
            self.assertEqual(result_ev["transferred_bytes"], len(det_bytes) + len(rec_bytes) + 4)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_hardware_accel_persistence_and_cli_roundtrip(self) -> None:
        mac_platform = {
            "os": "darwin",
            "arch": "arm64",
            "platform_key": "darwin/arm64",
            "apple_silicon": True,
            "allow_unsupported": False,
            "supported": True,
        }
        initial = detect_hardware_accel(self.paths, mac_platform)
        self.assertTrue(initial["enabled"])
        self.assertEqual(initial["detected_backend"], "metal")
        self.assertEqual(initial["effective_backend"], "metal")
        self.assertIn("coreml", initial["available_providers"])

        write_hardware_accel_pref(self.paths, False)
        disabled = detect_hardware_accel(self.paths, mac_platform)
        self.assertFalse(disabled["enabled"])
        self.assertEqual(disabled["detected_backend"], "metal")
        self.assertEqual(disabled["effective_backend"], "cpu")
        self.assertTrue(disabled["updated_at"])

        proc = subprocess.run(
            [
                sys.executable,
                "-P",
                "-s",
                "-m",
                "localmodels_multimodal",
                "hardware-accel",
                "set",
                "--enabled",
                "true",
                "--base-dir",
                str(self.paths.base_dir),
                "--state-dir",
                str(self.paths.state_dir),
                "--tools-dir",
                str(self.paths.tools_dir),
                "--json",
            ],
            env={"PYTHONPATH": str(PACKAGE_ROOT)},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        doc = json.loads(proc.stdout)
        self.assertTrue(doc["ok"])
        self.assertTrue(doc["hardware_accel"]["enabled"])
        self.assertIn("voice_asr", doc["hardware_accel"]["applies_to"])

    def test_redirect_handler_rejects_disallowed_host_downgrade_and_private_ips(self) -> None:
        redirect_targets = [
            "https://evil.example.com/model.safetensors",
            "http://huggingface.co/org/repo/resolve/main/model.safetensors",
            "https://127.0.0.1/secret.bin",
            "http://169.254.169.254/latest/meta-data/",
        ]
        current_target = {"location": redirect_targets[0]}

        class RedirectHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_GET(self) -> None:
                self.send_response(302)
                self.send_header("Location", current_target["location"])
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        host, port = srv.server_address
        endpoint = f"http://{host}:{port}"
        try:
            for loc in redirect_targets:
                current_target["location"] = loc
                dest = Path(self._tmp.name) / "redir" / "weights.safetensors"
                with self.assertRaises(MultimodalError, msg=f"should block redirect to {loc}") as ctx:
                    _download_file(
                        endpoint,
                        "org/repo",
                        "weights.safetensors",
                        dest,
                        16,
                        "",
                        lambda _n: None,
                    )
                self.assertEqual(ctx.exception.code, "REDIRECT_BLOCKED")
                self.assertFalse(dest.exists())
        finally:
            srv.shutdown()
            srv.server_close()

        # DNS resolving an allowlisted domain to loopback or link-local metadata IP must be rejected.
        with mock.patch.object(mm_models, "_DNS_RESOLVER", return_value=["169.254.169.254"]):
            with self.assertRaises(MultimodalError) as meta_ctx:
                _validate_request_url("https://cdn-lfs.huggingface.co/blob", is_redirect=True, prev_scheme="https")
            self.assertEqual(meta_ctx.exception.code, "REDIRECT_BLOCKED")

        with mock.patch.object(mm_models, "_DNS_RESOLVER", return_value=["127.0.0.1"]):
            with self.assertRaises(MultimodalError) as lb_ctx:
                _validate_request_url("https://huggingface.co/api/models/x", is_redirect=False)
            self.assertEqual(lb_ctx.exception.code, "INVALID_ENDPOINT")

        # HTTPS -> HTTP downgrade to an allowlisted domain is always rejected.
        with mock.patch.object(mm_models, "_DNS_RESOLVER", return_value=["93.184.216.34"]):
            with self.assertRaises(MultimodalError) as down_ctx:
                _validate_request_url("http://cdn-lfs.huggingface.co/blob", is_redirect=True, prev_scheme="https")
            self.assertEqual(down_ctx.exception.code, "REDIRECT_BLOCKED")

            # Valid HTTPS CDN redirect resolving to a public IP succeeds validation.
            validated_url, validated_host = _validate_request_url(
                "https://cdn-lfs.huggingface.co/blob",
                is_redirect=True,
                prev_scheme="https",
            )
            self.assertEqual(validated_host, "cdn-lfs.huggingface.co")
            self.assertEqual(validated_url, "https://cdn-lfs.huggingface.co/blob")

    def test_parent_directory_symlink_rejected_for_hardware_accel_and_models(self) -> None:
        outside_state = Path(self._tmp.name) / "outside-state"
        outside_state.mkdir(parents=True, exist_ok=True)
        self.paths.state_dir.mkdir(parents=True, exist_ok=True)
        os.symlink(outside_state, self.paths.multimodal_state_root)
        with self.assertRaises(ValueError):
            write_hardware_accel_pref(self.paths, False)
        self.assertFalse((outside_state / "hardware_accel.json").exists())
        self.paths.multimodal_state_root.unlink()

        outside_models = Path(self._tmp.name) / "outside-models"
        outside_models.mkdir(parents=True, exist_ok=True)
        (self.paths.base_dir / "multimodal").mkdir(parents=True, exist_ok=True)
        os.symlink(outside_models, self.paths.base_dir / "multimodal" / "mflux")
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        with self.assertRaises(MultimodalError) as ctx:
            download_model(
                spec.id,
                self.paths,
                self.platform_supported,
                lambda _e: None,
                hf_endpoint="https://huggingface.co",
            )
        self.assertEqual(ctx.exception.code, "SYMLINK_FORBIDDEN")
        self.assertEqual(list(outside_models.iterdir()), [])

    def test_activation_rename_failure_preserves_existing_model_directory(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        final_dir = self.paths.model_dir(spec.engine, spec.dir_name)
        final_dir.mkdir(parents=True, exist_ok=True)
        keep_file = final_dir / "keep.txt"
        keep_file.write_text("preserve-me", encoding="utf-8")

        payload = {"model.safetensors": b"NEWWEIGHTS" * 64}
        srv = MockHFServer(payload, spec.repo_id)
        real_replace = os.replace

        def fail_on_activation(src: Any, dst: Any) -> None:
            if Path(dst) == final_dir and ".tmp-" in Path(src).name:
                raise OSError("simulated rename failure")
            real_replace(src, dst)

        try:
            with mock.patch("os.replace", side_effect=fail_on_activation):
                with self.assertRaises(MultimodalError):
                    download_model(
                        spec.id,
                        self.paths,
                        self.platform_supported,
                        lambda _e: None,
                        hf_endpoint=srv.url,
                    )
            self.assertTrue(keep_file.is_file(), "existing directory must be restored on activation failure")
            self.assertEqual(keep_file.read_text(encoding="utf-8"), "preserve-me")
        finally:
            srv.close()

    def test_composite_artifact_collision_and_partial_manifest_probe_rejected(self) -> None:
        repo_a = "org/det-onnx"
        repo_b = "org/rec-onnx"
        bytes_a = b"AAAA" * 16
        bytes_b = b"BBBB" * 16  # Same length as bytes_a, different content/SHA.
        repos = {
            repo_a: {"inference.onnx": bytes_a},
            repo_b: {"inference.onnx": bytes_b},
        }

        class CollideHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_GET(self) -> None:
                for repo_id, file_map in repos.items():
                    if self.path.startswith(f"/api/models/{repo_id}/tree/main"):
                        items = [
                            {
                                "type": "file",
                                "path": rel,
                                "size": len(data),
                                "lfs": {"oid": hashlib.sha256(data).hexdigest(), "size": len(data)},
                            }
                            for rel, data in file_map.items()
                        ]
                        body = json.dumps(items).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    prefix = f"/{repo_id}/resolve/main/"
                    if self.path.startswith(prefix):
                        rel = self.path[len(prefix) :].split("?", 1)[0]
                        if rel in file_map:
                            data = file_map[rel]
                            self.send_response(200)
                            self.send_header("Content-Length", str(len(data)))
                            self.end_headers()
                            self.wfile.write(data)
                            return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), CollideHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        host, port = srv.server_address
        endpoint = f"http://{host}:{port}"

        colliding_spec = ModelSpec(
            id="colliding-composite",
            name="Colliding Composite",
            engine="onnx-runtime",
            modality="ocr",
            role="ocr",
            license="Apache-2.0",
            quantization="FP32",
            repo_id=repo_a,
            dir_name="colliding-composite",
            estimated_disk_bytes=128,
            estimated_peak_bytes=1024,
            supported_platforms=CROSS_PLATFORM_TARGETS,
            artifacts=(
                ArtifactSpec(repo_id=repo_a, subdir=""),
                ArtifactSpec(repo_id=repo_b, subdir=""),
            ),
        )
        try:
            with self.assertRaises(MultimodalError) as ctx:
                download_model(
                    colliding_spec.id,
                    self.paths,
                    self.platform_supported,
                    lambda _e: None,
                    hf_endpoint=endpoint,
                    spec_override=colliding_spec,
                )
            self.assertEqual(ctx.exception.code, "ARTIFACT_COLLISION")
        finally:
            srv.shutdown()
            srv.server_close()

        # Same-size existing file with mismatched SHA-256 must NOT be skipped.
        overwrite_dest = Path(self._tmp.name) / "same-size-diff-sha" / "weights.safetensors"
        overwrite_dest.parent.mkdir(parents=True, exist_ok=True)
        overwrite_dest.write_bytes(b"ZZZZ" * 16)
        srv_same_len = MockHFServer({"weights.safetensors": bytes_b}, repo_b)
        try:
            written = _download_file(
                srv_same_len.url,
                repo_b,
                "weights.safetensors",
                overwrite_dest,
                len(bytes_b),
                hashlib.sha256(bytes_b).hexdigest(),
                lambda _n: None,
            )
            self.assertEqual(written, len(bytes_b))
            self.assertEqual(overwrite_dest.read_bytes(), bytes_b)
        finally:
            srv_same_len.close()

        # Partial multi-artifact directory (only det present, no complete manifest) must NOT probe as installed.
        partial_spec = ModelSpec(
            id="partial-ocr-composite",
            name="Partial OCR Composite",
            engine="onnx-runtime",
            modality="ocr",
            role="ocr",
            license="Apache-2.0",
            quantization="FP32",
            repo_id=repo_a,
            dir_name="partial-ocr-composite",
            estimated_disk_bytes=128,
            estimated_peak_bytes=1024,
            supported_platforms=CROSS_PLATFORM_TARGETS,
            artifacts=(
                ArtifactSpec(repo_id=repo_a, subdir="det", files=("inference.onnx",)),
                ArtifactSpec(repo_id=repo_b, subdir="rec", files=("inference.onnx",)),
            ),
        )
        partial_dir = self.paths.model_dir(partial_spec.engine, partial_spec.dir_name)
        (partial_dir / "det").mkdir(parents=True, exist_ok=True)
        (partial_dir / "det" / "inference.onnx").write_bytes(bytes_a)
        probed = probe_model(partial_spec, self.paths, self.platform_supported)
        self.assertFalse(probed["installed"])
        self.assertEqual(probed["state"], "absent")

        # Even with a manifest listing only 1 of the 2 required artifacts, must NOT probe as installed.
        atomic_write_json(
            self.paths.model_manifest(partial_dir),
            {
                "model_id": partial_spec.id,
                "artifacts": [
                    {
                        "repo_id": repo_a,
                        "subdir": "det",
                        "files": [{"path": "inference.onnx", "size": len(bytes_a), "sha256": hashlib.sha256(bytes_a).hexdigest()}],
                    }
                ],
            },
        )
        probed_incomplete = probe_model(partial_spec, self.paths, self.platform_supported)
        self.assertFalse(probed_incomplete["installed"])
        self.assertEqual(probed_incomplete["state"], "absent")

    def test_truncated_download_emits_failed_transfer_summary_with_real_bytes(self) -> None:
        spec = [m for m in MODELS if m.id == "qwen3-embedding-0.6b"][0]
        full_data = b"X" * 4096
        partial_data = full_data[:1024]

        class TruncatingHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_GET(self) -> None:
                if self.path.startswith(f"/api/models/{spec.repo_id}/tree/main"):
                    body = json.dumps(
                        [
                            {
                                "type": "file",
                                "path": "model.safetensors",
                                "size": len(full_data),
                                "lfs": {"oid": hashlib.sha256(full_data).hexdigest(), "size": len(full_data)},
                            }
                        ]
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path.startswith(f"/{spec.repo_id}/resolve/main/"):
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(full_data)))
                    self.end_headers()
                    self.wfile.write(partial_data)
                    self.wfile.flush()
                    self.close_connection = True
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TruncatingHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        host, port = srv.server_address
        endpoint = f"http://{host}:{port}"
        events: List[Dict[str, Any]] = []
        try:
            with self.assertRaises(MultimodalError) as ctx:
                download_model(
                    spec.id,
                    self.paths,
                    self.platform_supported,
                    events.append,
                    hf_endpoint=endpoint,
                )
            self.assertEqual(ctx.exception.code, "DOWNLOAD_FAILED")
            summaries = [ev for ev in events if ev.get("event") == "transfer_summary"]
            self.assertTrue(summaries, "failed truncated download must emit transfer_summary")
            transfers = summaries[-1]["transfers"]
            self.assertEqual(len(transfers), 1)
            self.assertEqual(transfers[0]["host"], "127.0.0.1")
            self.assertGreaterEqual(transfers[0]["bytes_received"], len(partial_data))
            self.assertEqual(transfers[0]["status"], "failed")
            self.assertFalse(transfers[0]["estimated"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_single_dns_resolution_prevents_rebinding_to_disallowed_ip(self) -> None:
        # Simulate DNS rebinding: first resolution returns public IP, second would return loopback.
        dns_calls: List[Tuple[str, int]] = []
        answers = [["93.184.216.34"], ["127.0.0.1"]]

        def fake_dns(host: str, port: int) -> List[str]:
            idx = min(len(dns_calls), len(answers) - 1)
            dns_calls.append((host, port))
            return answers[idx]

        connected_addrs: List[Tuple[str, int]] = []

        class _StopAfterConnect(RuntimeError):
            pass

        def spy_create_connection(addr: Tuple[str, int], *_args: Any, **_kwargs: Any) -> Any:
            connected_addrs.append(addr)
            raise _StopAfterConnect("intercepted before real network dial")

        with mock.patch.object(mm_models, "_DNS_RESOLVER", side_effect=fake_dns):
            with mock.patch("socket.create_connection", side_effect=spy_create_connection):
                with self.assertRaises(_StopAfterConnect):
                    _safe_urlopen("https://huggingface.co/api/models/org/repo/tree/main", {})

        self.assertEqual(len(dns_calls), 1, "DNS must be resolved exactly once per request")
        self.assertEqual(connected_addrs, [("93.184.216.34", 443)], "TCP connect must dial the pinned validated IP")

        # When DNS resolves to a disallowed IP, socket.create_connection must never be called.
        connected_addrs.clear()
        with mock.patch.object(mm_models, "_DNS_RESOLVER", return_value=["169.254.169.254"]):
            with mock.patch("socket.create_connection", side_effect=spy_create_connection):
                with self.assertRaises(MultimodalError) as err:
                    _safe_urlopen("https://huggingface.co/api/models/org/repo/tree/main", {})
        self.assertEqual(err.exception.code, "INVALID_ENDPOINT")
        self.assertEqual(connected_addrs, [])

    def test_cli_does_not_resolve_symlinked_omlx_model_dir_and_blocks_escape(self) -> None:
        outside_dir = Path(self._tmp.name) / "outside-omlx"
        outside_dir.mkdir(parents=True, exist_ok=True)
        symlink_omlx = Path(self._tmp.name) / "state" / "omlx-link"
        symlink_omlx.parent.mkdir(parents=True, exist_ok=True)
        os.symlink(outside_dir, symlink_omlx)

        proc = subprocess.run(
            [
                sys.executable,
                "-P",
                "-s",
                "-m",
                "localmodels_multimodal",
                "model",
                "download",
                "qwen3-embedding-0.6b",
                "--base-dir",
                str(self.paths.base_dir),
                "--state-dir",
                str(self.paths.state_dir),
                "--tools-dir",
                str(self.paths.tools_dir),
                "--omlx-model-dir",
                str(symlink_omlx),
                "--home-dir",
                str(self.paths.home_dir),
                "--allow-unsupported-platform",
                "--jsonl",
            ],
            env={"PYTHONPATH": str(PACKAGE_ROOT)},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 1)
        lines = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
        self.assertTrue(lines)
        self.assertEqual(lines[-1]["code"], "SYMLINK_FORBIDDEN")
        self.assertEqual(list(outside_dir.iterdir()), [])

        # Parent symlink under workspace root leading to --omlx-model-dir must also be refused.
        parent_link = Path(self._tmp.name) / "omlx-parent-link"
        os.symlink(outside_dir, parent_link)
        proc2 = subprocess.run(
            [
                sys.executable,
                "-P",
                "-s",
                "-m",
                "localmodels_multimodal",
                "model",
                "download",
                "qwen3-embedding-0.6b",
                "--base-dir",
                str(self.paths.base_dir),
                "--state-dir",
                str(self.paths.state_dir),
                "--tools-dir",
                str(self.paths.tools_dir),
                "--omlx-model-dir",
                str(parent_link / "models"),
                "--home-dir",
                str(self.paths.home_dir),
                "--allow-unsupported-platform",
                "--jsonl",
            ],
            env={"PYTHONPATH": str(PACKAGE_ROOT)},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
        self.assertEqual(proc2.returncode, 1)
        lines2 = [json.loads(line) for line in proc2.stdout.strip().splitlines() if line.strip()]
        self.assertEqual(lines2[-1]["code"], "SYMLINK_FORBIDDEN")
        self.assertEqual(list(outside_dir.iterdir()), [])

    def test_atomic_swap_rolls_back_on_keyboard_interrupt_and_recovers_backup(self) -> None:
        root = Path(self._tmp.name) / "swap-root"
        final_dir = root / "model-a"
        staging_dir = root / ".model-a.tmp-1"
        final_dir.mkdir(parents=True, exist_ok=True)
        staging_dir.mkdir(parents=True, exist_ok=True)
        (final_dir / "keep.txt").write_text("active-v1", encoding="utf-8")
        (staging_dir / "new.txt").write_text("staged-v2", encoding="utf-8")

        real_replace = os.replace

        def interrupt_on_activate(src: Any, dst: Any) -> None:
            if Path(src) == staging_dir and Path(dst) == final_dir:
                raise KeyboardInterrupt("simulated SIGTERM/SIGINT during activation")
            real_replace(src, dst)

        with mock.patch("os.replace", side_effect=interrupt_on_activate):
            with self.assertRaises(KeyboardInterrupt):
                atomic_swap_directory(staging_dir, final_dir, root, ".model-a.bak-1")

        self.assertTrue((final_dir / "keep.txt").is_file())
        self.assertEqual((final_dir / "keep.txt").read_text(encoding="utf-8"), "active-v1")

        # Simulated abrupt crash leaving only .bak directory recovers cleanly.
        bak_dir = root / ".model-a.bak-crash"
        os.replace(final_dir, bak_dir)
        self.assertFalse(final_dir.exists())
        self.assertTrue(recover_interrupted_swap(final_dir, root, "model-a"))
        self.assertEqual((final_dir / "keep.txt").read_text(encoding="utf-8"), "active-v1")

    def test_tampered_same_length_revision_change_truncated_manifest_and_part_conflict(self) -> None:
        spec = [m for m in MODELS if m.id == "qwen3-embedding-0.6b"][0]
        good_bytes = b"GOOD_WEIGHTS_123" * 32
        tampered_bytes = b"EVIL_WEIGHTS_999" * 32
        self.assertEqual(len(good_bytes), len(tampered_bytes))

        srv = MockHFServer({"model.safetensors": good_bytes}, spec.repo_id)
        try:
            res = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv.url)
            self.assertEqual(res["state"], "installed")
            model_dir = Path(res["local_path"])

            # 1. Same-length tampering must be detected by probe_model and healed on re-download.
            (model_dir / "model.safetensors").write_bytes(tampered_bytes)
            tampered_probe = probe_model(spec, self.paths, self.platform_supported)
            self.assertFalse(tampered_probe["installed"])
            self.assertEqual(tampered_probe["state"], "absent")

            healed = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv.url)
            self.assertEqual(healed["state"], "installed")
            self.assertEqual((model_dir / "model.safetensors").read_bytes(), good_bytes)

            # 2. Revision mismatch must not probe as installed.
            rev2_spec = ModelSpec(
                id=spec.id,
                name=spec.name,
                engine=spec.engine,
                modality=spec.modality,
                role=spec.role,
                license=spec.license,
                quantization=spec.quantization,
                repo_id=spec.repo_id,
                dir_name=spec.dir_name,
                estimated_disk_bytes=spec.estimated_disk_bytes,
                estimated_peak_bytes=spec.estimated_peak_bytes,
                artifacts=(ArtifactSpec(repo_id=spec.repo_id, revision="rev-v2"),),
            )
            rev_probe = probe_model(rev2_spec, self.paths, self.platform_supported)
            self.assertFalse(rev_probe["installed"])

            # 3. Leftover .part file inside managed model dir invalidates probe.
            part_conflict = model_dir / "model.safetensors.part"
            part_conflict.write_bytes(b"stale")
            self.assertFalse(probe_model(spec, self.paths, self.platform_supported)["installed"])
            part_conflict.unlink()
            self.assertTrue(probe_model(spec, self.paths, self.platform_supported)["installed"])

            # 4. Truncated/incomplete manifest must NOT pass probe (even with weight files on disk).
            manifest_path = self.paths.model_manifest(model_dir)
            manifest_path.write_text('{"model_id": "truncated', encoding="utf-8")
            self.assertFalse(probe_model(spec, self.paths, self.platform_supported)["installed"])
            manifest_path.write_text('{"model_id": "no-artifacts"}', encoding="utf-8")
            self.assertFalse(probe_model(spec, self.paths, self.platform_supported)["installed"])

            # 5. Stale .part with mismatched .part.meta.json revision discards .part instead of resuming.
            dest = Path(self._tmp.name) / "part-meta-mismatch" / "model.safetensors"
            dest.parent.mkdir(parents=True, exist_ok=True)
            part = dest.with_name(dest.name + ".part")
            part_meta = dest.with_name(dest.name + ".part.meta.json")
            part.write_bytes(tampered_bytes[:64])
            atomic_write_json(
                part_meta,
                {
                    "repo_id": spec.repo_id,
                    "revision": "old-rev",
                    "path": "model.safetensors",
                    "url": f"{srv.url}/{spec.repo_id}/resolve/old-rev/model.safetensors?download=true",
                    "expected_size": len(good_bytes),
                    "expected_sha256": hashlib.sha256(good_bytes).hexdigest(),
                },
            )
            prev_ranges = srv.range_requests
            written, sha = _download_file_with_metadata(
                srv.url,
                spec.repo_id,
                "model.safetensors",
                dest,
                len(good_bytes),
                hashlib.sha256(good_bytes).hexdigest(),
                lambda _n: None,
                revision="main",
            )
            self.assertEqual(srv.range_requests, prev_ranges, "mismatched .part.meta.json must restart from byte 0")
            self.assertEqual(written, len(good_bytes))
            self.assertEqual(sha, hashlib.sha256(good_bytes).hexdigest())
            self.assertFalse(part.exists())
            self.assertFalse(part_meta.exists())
        finally:
            srv.close()

    def test_local_venv_creation_failure_does_not_emit_pypi_transfer(self) -> None:
        fake_bin = self.paths.resolved_home() / ".local" / "bin"
        fake_uv = fake_bin / "uv"
        _make_executable(
            fake_uv,
            "#!/bin/sh\n"
            "if [ \"$1\" = \"venv\" ]; then\n"
            "  shift\n"
            "  while [ \"$#\" -gt 1 ]; do shift; done\n"
            "  mkdir -p \"$1\"\n"
            "  printf 'partial-local-venv' > \"$1/marker\"\n"
            "  exit 1\n"
            "fi\n"
            "exit 1\n",
        )
        events: List[Dict[str, Any]] = []
        with mock.patch.dict(os.environ, {"PATH": f"{fake_bin}{os.pathsep}{os.environ.get('PATH', '')}"}):
            with self.assertRaises(MultimodalError) as ctx:
                install_engine(
                    "mflux",
                    self.paths,
                    self.platform_supported,
                    events.append,
                )
        self.assertEqual(ctx.exception.code, "INSTALL_FAILED")
        self.assertEqual(ctx.exception.transfers, [], "local venv failure must not report pypi.org transfer")
        self.assertEqual([ev for ev in events if ev.get("event") == "transfer_summary"], [])

    def test_zero_byte_onnx_rejected_and_explicit_download_verifies_remote_without_short_circuit(self) -> None:
        # 1. Zero-byte .onnx weight file must never be accepted by _dir_has_weights or probe_model.
        zero_dir = Path(self._tmp.name) / "zero-onnx"
        zero_dir.mkdir(parents=True, exist_ok=True)
        (zero_dir / "model.onnx").write_bytes(b"")
        self.assertFalse(_dir_has_weights(zero_dir))

        spec = [m for m in MODELS if m.id == "qwen3-embedding-0.6b"][0]
        model_dir = self.paths.model_dir(spec.engine, spec.dir_name)
        model_dir.mkdir(parents=True, exist_ok=True)
        (model_dir / "model.onnx").write_bytes(b"")
        zero_probe = probe_model(spec, self.paths, self.platform_supported)
        self.assertFalse(zero_probe["installed"])
        self.assertEqual(zero_probe["state"], "absent")
        (model_dir / "model.onnx").unlink()

        # 2. Deleting one of two files + its manifest entry must NOT let explicit download_model
        # short-circuit with 0 remote requests; it must consult remote tree and repair missing file.
        file_a = b"WEIGHTS_PART_A" * 64
        file_b = b"WEIGHTS_PART_B" * 64
        tampered_a = b"TAMPER_PART_XX" * 64
        self.assertEqual(len(file_a), len(tampered_a))

        requested_paths: List[str] = []
        payload = {"model.safetensors": file_a, "extra.safetensors": file_b}

        class TrackingHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_GET(self) -> None:
                requested_paths.append(self.path)
                if self.path.startswith(f"/api/models/{spec.repo_id}/tree/main"):
                    items = [
                        {
                            "type": "file",
                            "path": rel,
                            "size": len(data),
                            "lfs": {"oid": hashlib.sha256(data).hexdigest(), "size": len(data)},
                        }
                        for rel, data in payload.items()
                    ]
                    body = json.dumps(items).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                prefix = f"/{spec.repo_id}/resolve/main/"
                if self.path.startswith(prefix):
                    rel = self.path[len(prefix) :].split("?", 1)[0]
                    if rel in payload:
                        data = payload[rel]
                        self.send_response(200)
                        self.send_header("Content-Length", str(len(data)))
                        self.end_headers()
                        self.wfile.write(data)
                        return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TrackingHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        host, port = srv.server_address
        endpoint = f"http://{host}:{port}"
        try:
            res = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=endpoint)
            self.assertEqual(res["state"], "installed")
            manifest_path = self.paths.model_manifest(model_dir)
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

            # Delete extra.safetensors AND remove its manifest entry.
            (model_dir / "extra.safetensors").unlink()
            manifest["artifacts"][0]["files"] = [
                f for f in manifest["artifacts"][0]["files"] if f["path"] != "extra.safetensors"
            ]
            atomic_write_json(manifest_path, manifest)

            requested_paths.clear()
            repaired = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=endpoint)
            self.assertEqual(repaired["state"], "installed")
            self.assertTrue(
                any("/tree/main" in p for p in requested_paths),
                "explicit download_model must query remote tree instead of 0-request short-circuit",
            )
            self.assertTrue(
                any("extra.safetensors" in p for p in requested_paths),
                "missing file removed from disk + manifest must be re-downloaded",
            )
            self.assertEqual((model_dir / "extra.safetensors").read_bytes(), file_b)

            # 3. Manifest missing revision/sha256 + same-length tampered file: probe rejects AND
            # explicit download_model heals from remote without short-circuiting.
            (model_dir / "model.safetensors").write_bytes(tampered_a)
            atomic_write_json(
                manifest_path,
                {
                    "model_id": spec.id,
                    "repo_id": spec.repo_id,
                    "engine": spec.engine,
                    "file_count": 2,
                    "total_bytes": len(file_a) + len(file_b),
                    "downloaded_at": "2026-12-01T00:00:00Z",
                },
            )
            requested_paths.clear()
            healed = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=endpoint)
            self.assertEqual(healed["state"], "installed")
            self.assertTrue(
                any("model.safetensors" in p for p in requested_paths),
                "tampered file under legacy/no-sha manifest must be re-downloaded",
            )
            self.assertEqual((model_dir / "model.safetensors").read_bytes(), file_a)
            upgraded = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(upgraded.get("schema_version"), 2)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_legacy_baseline_2d3abbf68_single_repo_manifest_compatible(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        model_dir = self.paths.model_dir(spec.engine, spec.dir_name)
        model_dir.mkdir(parents=True, exist_ok=True)
        weight_data = b"LEGACY_WEIGHTS" * 32
        (model_dir / "model.safetensors").write_bytes(weight_data)
        (model_dir / "keep.txt").write_text("user-note", encoding="utf-8")

        # Exact baseline 2d3abbf68 single-repo .complete.json schema (no files/artifacts/schema_version).
        manifest_path = self.paths.model_manifest(model_dir)
        atomic_write_json(
            manifest_path,
            {
                "model_id": spec.id,
                "repo_id": spec.repo_id,
                "engine": spec.engine,
                "source": "huggingface",
                "file_count": 1,
                "total_bytes": len(weight_data),
                "downloaded_at": "2026-11-15T08:00:00Z",
            },
        )
        probed = probe_model(spec, self.paths, self.platform_supported)
        self.assertTrue(probed["installed"])
        self.assertEqual(probed["state"], "installed")
        self.assertEqual(probed["origin"], "managed")
        self.assertFalse(probed["can_download"])
        self.assertEqual((model_dir / "keep.txt").read_text(encoding="utf-8"), "user-note")

        # Also accept completed_at timestamp alias in legacy single-repo manifest.
        atomic_write_json(
            manifest_path,
            {
                "model_id": spec.id,
                "repo_id": spec.repo_id,
                "completed_at": "2026-11-15T08:00:00Z",
            },
        )
        self.assertTrue(probe_model(spec, self.paths, self.platform_supported)["installed"])

        # Negative: legacy manifest with 0-byte weight file must be rejected.
        (model_dir / "model.safetensors").write_bytes(b"")
        self.assertFalse(probe_model(spec, self.paths, self.platform_supported)["installed"])

        # Negative: truncated JSON manifest must still be rejected even with real weights.
        (model_dir / "model.safetensors").write_bytes(weight_data)
        manifest_path.write_text('{"model_id": "z-image-turbo", "repo_id": ', encoding="utf-8")
        self.assertFalse(probe_model(spec, self.paths, self.platform_supported)["installed"])

    def test_readonly_probe_never_steals_backup_during_atomic_swap(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        v1_bytes = b"V1_OLD_WEIGHTS" * 64
        v2_bytes = b"V2_NEW_WEIGHTS" * 64
        srv1 = MockHFServer({"model.safetensors": v1_bytes}, spec.repo_id)
        try:
            res1 = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv1.url)
            self.assertEqual(res1["state"], "installed")
        finally:
            srv1.close()

        final_dir = self.paths.model_dir(spec.engine, spec.dir_name)
        real_replace = os.replace
        gap_checked = {"ran": False, "backup_remained": False, "final_absent_in_gap": False}

        def replace_with_concurrent_probe(src: Any, dst: Any) -> None:
            real_replace(src, dst)
            # Right after final_dir -> .bak-* completes (before staging -> final_dir),
            # run concurrent read-only probes from another thread.
            if Path(src) == final_dir and ".bak-" in Path(dst).name:
                backup_path = Path(dst)
                probe_errors: List[BaseException] = []

                def run_probes() -> None:
                    try:
                        _probe_managed_model(spec, self.paths)
                        probe_model(spec, self.paths, self.platform_supported)
                        build_status_document(self.paths, self.platform_supported)
                    except BaseException as exc:  # pragma: no cover
                        probe_errors.append(exc)

                t = threading.Thread(target=run_probes)
                t.start()
                t.join(timeout=5.0)
                if probe_errors:
                    raise probe_errors[0]
                gap_checked["ran"] = True
                gap_checked["backup_remained"] = backup_path.exists()
                gap_checked["final_absent_in_gap"] = not final_dir.exists()

        srv2 = MockHFServer({"model.safetensors": v2_bytes}, spec.repo_id)
        try:
            with mock.patch("os.replace", side_effect=replace_with_concurrent_probe):
                res2 = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv2.url)
            self.assertTrue(gap_checked["ran"])
            self.assertTrue(gap_checked["backup_remained"], "read-only probe must not move backup directory")
            self.assertTrue(gap_checked["final_absent_in_gap"], "read-only probe must not restore final_dir mid-swap")
            self.assertEqual(res2["state"], "installed")
            self.assertEqual((final_dir / "model.safetensors").read_bytes(), v2_bytes)
        finally:
            srv2.close()

    def test_streaming_cancel_accounts_exact_http_response_bytes_without_drop(self) -> None:
        spec = [m for m in MODELS if m.id == "qwen3-embedding-0.6b"][0]
        streamed_weight_bytes = 327680  # 256 KiB + 64 KiB
        total_weight_bytes = 512 * 1024
        full_weight = b"W" * total_weight_bytes
        tree_body = json.dumps(
            [
                {
                    "type": "file",
                    "path": "model.safetensors",
                    "size": total_weight_bytes,
                    "lfs": {"oid": hashlib.sha256(full_weight).hexdigest(), "size": total_weight_bytes},
                }
            ]
        ).encode("utf-8")

        release_server = threading.Event()
        weight_flushed = threading.Event()

        class StreamPauseHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_GET(self) -> None:
                if self.path.startswith(f"/api/models/{spec.repo_id}/tree/main"):
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(tree_body)))
                    self.end_headers()
                    self.wfile.write(tree_body)
                    self.wfile.flush()
                    return
                if self.path.startswith(f"/{spec.repo_id}/resolve/main/model.safetensors"):
                    self.send_response(200)
                    self.send_header("Content-Length", str(total_weight_bytes))
                    self.end_headers()
                    # Flush 256 KiB followed by 64 KiB (327680 total), then pause until cancel.
                    self.wfile.write(full_weight[: 256 * 1024])
                    self.wfile.flush()
                    self.wfile.write(full_weight[256 * 1024 : streamed_weight_bytes])
                    self.wfile.flush()
                    weight_flushed.set()
                    release_server.wait(timeout=10.0)
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), StreamPauseHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        host, port = srv.server_address
        endpoint = f"http://{host}:{port}"

        actual_http_bytes = {"total": 0}
        hit_target = threading.Event()
        real_safe_urlopen = mm_models._safe_urlopen

        class SpyResponse:
            def __init__(self, inner: Any) -> None:
                self._inner = inner

            def __enter__(self) -> "SpyResponse":
                self._inner.__enter__()
                return self

            def __exit__(self, *exc: Any) -> Any:
                return self._inner.__exit__(*exc)

            def geturl(self) -> str:
                return self._inner.geturl()

            @property
            def status(self) -> int:
                return getattr(self._inner, "status", 200)

            def read1(self, amt: int = -1) -> bytes:
                chunk = self._inner.read1(amt)
                if chunk:
                    actual_http_bytes["total"] += len(chunk)
                    if actual_http_bytes["total"] >= len(tree_body) + streamed_weight_bytes:
                        hit_target.set()
                return chunk

            def read(self, amt: int = -1) -> bytes:
                chunk = self._inner.read(amt)
                if chunk:
                    actual_http_bytes["total"] += len(chunk)
                    if actual_http_bytes["total"] >= len(tree_body) + streamed_weight_bytes:
                        hit_target.set()
                return chunk

        def spy_urlopen(*args: Any, **kwargs: Any) -> Any:
            return SpyResponse(real_safe_urlopen(*args, **kwargs))

        def cancel_when_streamed() -> None:
            if hit_target.wait(timeout=8.0):
                # Give loop a brief moment to block on the next read1() before firing SIGTERM.
                time.sleep(0.05)
                os.kill(os.getpid(), signal.SIGTERM)

        killer = threading.Thread(target=cancel_when_streamed, daemon=True)
        killer.start()

        events: List[Dict[str, Any]] = []
        try:
            with mock.patch.object(mm_models, "_safe_urlopen", side_effect=spy_urlopen):
                with self.assertRaises(MultimodalError) as ctx:
                    download_model(
                        spec.id,
                        self.paths,
                        self.platform_supported,
                        events.append,
                        hf_endpoint=endpoint,
                    )
            self.assertEqual(ctx.exception.code, "CANCELLED")
            expected_exact = len(tree_body) + streamed_weight_bytes
            self.assertEqual(actual_http_bytes["total"], expected_exact)

            summaries = [ev for ev in events if ev.get("event") == "transfer_summary"]
            self.assertTrue(summaries, "cancelled download must emit transfer_summary")
            transfers = summaries[-1]["transfers"]
            self.assertEqual(len(transfers), 1)
            self.assertEqual(transfers[0]["status"], "cancelled")
            self.assertFalse(transfers[0]["estimated"])
            self.assertEqual(
                transfers[0]["bytes_received"],
                expected_exact,
                "transfer_summary must match exact HTTPResponse bytes read (no 64KiB drop)",
            )
        finally:
            release_server.set()
            killer.join(timeout=2.0)
            srv.shutdown()
            srv.server_close()

    def test_manifest_mismatch_file_count_or_bytes_total_marks_absent_and_downloadable(self) -> None:
        spec = [m for m in MODELS if m.id == "qwen3-embedding-0.6b"][0]
        file_a = b"FILE_A_WEIGHTS" * 64
        file_b = b"FILE_B_WEIGHTS" * 64
        srv = MockHFServer({"model.safetensors": file_a, "extra.safetensors": file_b}, spec.repo_id)
        try:
            res = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv.url)
            self.assertEqual(res["state"], "installed")
            self.assertFalse(res["can_download"])
            model_dir = Path(res["local_path"])
            manifest_path = self.paths.model_manifest(model_dir)
            orig_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            self.assertEqual(orig_manifest["file_count"], 2)
            self.assertEqual(orig_manifest["bytes_total"], len(file_a) + len(file_b))
            self.assertEqual(orig_manifest["total_bytes"], len(file_a) + len(file_b))

            # Delete second file and remove its files[] entry while leaving file_count=2.
            (model_dir / "extra.safetensors").unlink()
            reduced_files = [f for f in orig_manifest["artifacts"][0]["files"] if f["path"] != "extra.safetensors"]

            # Case 1: file_count mismatch (2 vs 1), even if bytes_total/total_bytes updated to len(file_a).
            m1 = json.loads(json.dumps(orig_manifest))
            m1["artifacts"][0]["files"] = reduced_files
            m1["artifacts"][0]["bytes_total"] = len(file_a)
            m1["bytes_total"] = len(file_a)
            m1["total_bytes"] = len(file_a)
            m1["file_count"] = 2
            m1["artifacts"][0]["file_count"] = 2
            atomic_write_json(manifest_path, m1)
            probe1 = probe_model(spec, self.paths, self.platform_supported)
            self.assertFalse(probe1["installed"], "mismatched file_count must invalidate v2 manifest")
            self.assertEqual(probe1["state"], "absent")
            self.assertTrue(probe1["can_download"])

            # Case 2: bytes_total / total_bytes mismatch (len(a)+len(b) vs len(a)), even if file_count=1.
            m2 = json.loads(json.dumps(orig_manifest))
            m2["artifacts"][0]["files"] = reduced_files
            m2["artifacts"][0]["file_count"] = 1
            m2["file_count"] = 1
            m2["artifacts"][0]["bytes_total"] = len(file_a) + len(file_b)
            m2["bytes_total"] = len(file_a) + len(file_b)
            m2["total_bytes"] = len(file_a) + len(file_b)
            atomic_write_json(manifest_path, m2)
            probe2 = probe_model(spec, self.paths, self.platform_supported)
            self.assertFalse(probe2["installed"], "mismatched bytes_total/total_bytes must invalidate v2 manifest")
            self.assertEqual(probe2["state"], "absent")
            self.assertTrue(probe2["can_download"])
        finally:
            srv.close()

    def test_explicit_download_preserves_unmanaged_keep_files_on_legacy_upgrade_and_v2_reuse(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        weight_bytes = b"MANAGED_WEIGHTS_CONTENT" * 64
        model_dir = self.paths.model_dir(spec.engine, spec.dir_name)
        model_dir.mkdir(parents=True, exist_ok=True)
        (model_dir / "model.safetensors").write_bytes(weight_bytes)
        (model_dir / "keep.txt").write_text("do-not-delete-me", encoding="utf-8")
        (model_dir / "notes").mkdir(parents=True, exist_ok=True)
        (model_dir / "notes" / "user.txt").write_text("nested-keep", encoding="utf-8")

        # 1. Legacy baseline 2d3abbf68 manifest + unmanaged keep files -> explicit download upgrades to v2.
        atomic_write_json(
            self.paths.model_manifest(model_dir),
            {
                "model_id": spec.id,
                "repo_id": spec.repo_id,
                "engine": spec.engine,
                "source": "huggingface",
                "file_count": 1,
                "total_bytes": len(weight_bytes),
                "downloaded_at": "2026-11-15T08:00:00Z",
            },
        )
        resolve_hits = {"count": 0}

        class CountingHFHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_GET(self) -> None:
                if self.path.startswith(f"/api/models/{spec.repo_id}/tree/main"):
                    body = json.dumps(
                        [
                            {
                                "type": "file",
                                "path": "model.safetensors",
                                "size": len(weight_bytes),
                                "lfs": {"oid": hashlib.sha256(weight_bytes).hexdigest(), "size": len(weight_bytes)},
                            }
                        ]
                    ).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path.startswith(f"/{spec.repo_id}/resolve/main/model.safetensors"):
                    resolve_hits["count"] += 1
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(weight_bytes)))
                    self.end_headers()
                    self.wfile.write(weight_bytes)
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), CountingHFHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        host, port = srv.server_address
        endpoint = f"http://{host}:{port}"
        try:
            upgraded = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=endpoint)
            self.assertEqual(upgraded["state"], "installed")
            self.assertEqual((model_dir / "keep.txt").read_text(encoding="utf-8"), "do-not-delete-me")
            self.assertEqual((model_dir / "notes" / "user.txt").read_text(encoding="utf-8"), "nested-keep")
            v2_manifest = json.loads(self.paths.model_manifest(model_dir).read_text(encoding="utf-8"))
            self.assertEqual(v2_manifest["schema_version"], 2)

            # 2. v2 full reuse (0 weight requests) -> keep files still preserved.
            resolve_hits["count"] = 0
            reused = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=endpoint)
            self.assertEqual(reused["state"], "installed")
            self.assertEqual(resolve_hits["count"], 0, "matching v2 file with valid SHA-256 should reuse with 0 weight requests")
            self.assertEqual((model_dir / "keep.txt").read_text(encoding="utf-8"), "do-not-delete-me")
            self.assertEqual((model_dir / "notes" / "user.txt").read_text(encoding="utf-8"), "nested-keep")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_readonly_status_never_overwrites_new_live_job_when_checking_stale_pid(self) -> None:
        spec = [m for m in MODELS if m.id == "flux2-klein-4b"][0]
        job_path = self.paths.job_file("model", spec.id)
        atomic_write_json(
            job_path,
            {
                "id": "mdl-old",
                "pid": 99999999,
                "target_type": "model",
                "target_id": spec.id,
                "action": "download",
                "status": "running",
                "phase": "download",
                "done_bytes": 100,
                "total_bytes": 1000,
            },
        )

        real_is_pid_alive = mm_state.is_pid_alive
        replaced_during_probe = {"done": False}

        def spy_is_pid_alive(pid: int) -> bool:
            if pid == 99999999 and not replaced_during_probe["done"]:
                replaced_during_probe["done"] = True
                # Simulate a real CLI download starting concurrently under TargetLock
                # and writing a live job record while read-only status is checking the old dead PID.
                atomic_write_json(
                    job_path,
                    {
                        "id": "mdl-new",
                        "pid": os.getpid(),
                        "target_type": "model",
                        "target_id": spec.id,
                        "action": "download",
                        "status": "running",
                        "phase": "download",
                        "done_bytes": 256,
                        "total_bytes": 4096,
                    },
                )
                return False
            return real_is_pid_alive(pid)

        with mock.patch.object(mm_state, "is_pid_alive", side_effect=spy_is_pid_alive):
            first_doc = build_status_document(self.paths, self.platform_supported)

        self.assertTrue(replaced_during_probe["done"])
        first_model = [m for m in first_doc["models"] if m["id"] == spec.id][0]
        self.assertEqual(first_model["state"], "failed")

        # Disk job record MUST still hold the live mdl-new job (read-only status must NEVER overwrite disk).
        disk_rec = json.loads(job_path.read_text(encoding="utf-8"))
        self.assertEqual(disk_rec["id"], "mdl-new")
        self.assertEqual(disk_rec["status"], "running")

        # Subsequent status call sees active live mdl-new cleanly (not job=None).
        second_doc = build_status_document(self.paths, self.platform_supported)
        second_model = [m for m in second_doc["models"] if m["id"] == spec.id][0]
        self.assertEqual(second_model["state"], "downloading")
        self.assertIsNotNone(second_model["job"])
        self.assertEqual(second_model["job"]["id"], "mdl-new")

    def test_preserve_unmanaged_files_retires_old_managed_weights_and_requires_manifest_weight(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        v1_cfg = b'{"ver":1}'
        v1_weights = b"OLD_WEIGHTS_V1" * 64
        v2_cfg = b'{"ver":2}'
        v2_weights = b"NEW_WEIGHTS_V2" * 64

        srv1 = MockHFServer({"config.json": v1_cfg, "model.safetensors": v1_weights}, spec.repo_id)
        try:
            res1 = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv1.url)
            self.assertEqual(res1["state"], "installed")
        finally:
            srv1.close()

        model_dir = self.paths.model_dir(spec.engine, spec.dir_name)
        (model_dir / "keep.txt").write_text("user-owned-file", encoding="utf-8")

        # 1. Remote refresh containing ONLY config.json (zero weight files):
        # old model.safetensors MUST NOT be carried into staging as an unmanaged file,
        # and download_model must reject activating a manifest without weight files.
        srv_no_weights = MockHFServer({"config.json": v2_cfg}, spec.repo_id)
        try:
            with self.assertRaises(MultimodalError) as ctx:
                download_model(
                    spec.id,
                    self.paths,
                    self.platform_supported,
                    lambda _e: None,
                    hf_endpoint=srv_no_weights.url,
                )
            self.assertEqual(ctx.exception.code, "DOWNLOAD_FAILED")
        finally:
            srv_no_weights.close()

        # Verify directly that _preserve_unmanaged_files retires old managed model.safetensors
        # while preserving unmanaged keep.txt.
        probe_staging = model_dir.parent / ".probe-staging"
        probe_staging.mkdir(parents=True, exist_ok=True)
        mm_models._preserve_unmanaged_files(
            model_dir,
            probe_staging,
            {"config.json"},
            self.paths.base_dir,
            self.paths,
        )
        self.assertFalse((probe_staging / "model.safetensors").exists(), "old managed weight must not be preserved")
        self.assertEqual((probe_staging / "keep.txt").read_text(encoding="utf-8"), "user-owned-file")

        # Even if a weightless v2 manifest sits beside an untracked stray weight file on disk,
        # probe_model must reject it (installed=False, can_download=True).
        mm_state.clear_job_record(self.paths, "model", spec.id)
        stray_dir = self.paths.model_dir(spec.engine, spec.dir_name)
        weightless_cfg = stray_dir / "config.json"
        weightless_cfg.write_bytes(v2_cfg)
        atomic_write_json(
            self.paths.model_manifest(stray_dir),
            {
                "schema_version": 2,
                "model_id": spec.id,
                "repo_id": spec.repo_id,
                "file_count": 1,
                "bytes_total": len(v2_cfg),
                "total_bytes": len(v2_cfg),
                "artifacts": [
                    {
                        "repo_id": spec.repo_id,
                        "subdir": "",
                        "revision": "main",
                        "file_count": 1,
                        "bytes_total": len(v2_cfg),
                        "files": [
                            {
                                "path": "config.json",
                                "size": len(v2_cfg),
                                "sha256": hashlib.sha256(v2_cfg).hexdigest(),
                                "mtime_ns": weightless_cfg.lstat().st_mtime_ns,
                            }
                        ],
                    }
                ],
            },
        )
        probed_weightless = probe_model(spec, self.paths, self.platform_supported)
        self.assertFalse(probed_weightless["installed"])
        self.assertEqual(probed_weightless["state"], "absent")
        self.assertTrue(probed_weightless["can_download"])

        # Restore valid v1 before testing v2 upgrade with renamed weight file.
        srv1_again = MockHFServer({"config.json": v1_cfg, "model.safetensors": v1_weights}, spec.repo_id)
        try:
            download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv1_again.url)
        finally:
            srv1_again.close()
        self.assertEqual((model_dir / "keep.txt").read_text(encoding="utf-8"), "user-owned-file")

        # 2. Remote refresh with config.json + model_v2.safetensors:
        # old model.safetensors is retired, model_v2.safetensors is active, and keep.txt survives.
        srv2 = MockHFServer({"config.json": v2_cfg, "model_v2.safetensors": v2_weights}, spec.repo_id)
        try:
            res2 = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv2.url)
            self.assertEqual(res2["state"], "installed")
            self.assertFalse((model_dir / "model.safetensors").exists(), "retired v1 weight must be removed")
            self.assertEqual((model_dir / "model_v2.safetensors").read_bytes(), v2_weights)
            self.assertEqual((model_dir / "config.json").read_bytes(), v2_cfg)
            self.assertEqual((model_dir / "keep.txt").read_text(encoding="utf-8"), "user-owned-file")
        finally:
            srv2.close()

    def test_preserve_unmanaged_files_aborts_on_walk_or_lstat_eio_without_swap(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        v1_weights = b"V1_SAFE_WEIGHTS" * 64
        v2_weights = b"V2_NEXT_WEIGHTS" * 64

        srv1 = MockHFServer({"model.safetensors": v1_weights}, spec.repo_id)
        try:
            res1 = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv1.url)
            self.assertEqual(res1["state"], "installed")
        finally:
            srv1.close()

        model_dir = self.paths.model_dir(spec.engine, spec.dir_name)
        notes_dir = model_dir / "notes"
        notes_dir.mkdir(parents=True, exist_ok=True)
        keep_path = notes_dir / "keep.txt"
        keep_path.write_text("precious-user-data", encoding="utf-8")

        srv2 = MockHFServer({"model.safetensors": v2_weights}, spec.repo_id)
        try:
            # 1. Inject EIO when os.walk scans the notes subdirectory.
            real_scandir = os.scandir

            def failing_scandir(path: Any = ".") -> Any:
                if isinstance(path, (str, os.PathLike)) and Path(path) == notes_dir:
                    raise OSError(errno.EIO, "i/o error scanning notes")
                return real_scandir(path)

            with mock.patch("os.scandir", side_effect=failing_scandir):
                with mock.patch.object(mm_models, "atomic_swap_directory") as mock_swap:
                    with self.assertRaises(MultimodalError) as ctx1:
                        download_model(
                            spec.id,
                            self.paths,
                            self.platform_supported,
                            lambda _e: None,
                            hf_endpoint=srv2.url,
                        )
                    self.assertEqual(ctx1.exception.code, "DOWNLOAD_FAILED")
                    mock_swap.assert_not_called()

            self.assertEqual((model_dir / "model.safetensors").read_bytes(), v1_weights)
            self.assertEqual(keep_path.read_text(encoding="utf-8"), "precious-user-data")

            # 2. Inject EIO when lstat is called on notes/keep.txt.
            real_lstat = Path.lstat

            def failing_lstat(path_self: Path) -> Any:
                if path_self == keep_path:
                    raise OSError(errno.EIO, "i/o error stating keep.txt")
                return real_lstat(path_self)

            with mock.patch.object(Path, "lstat", failing_lstat):
                with mock.patch.object(mm_models, "atomic_swap_directory") as mock_swap:
                    with self.assertRaises(MultimodalError) as ctx2:
                        download_model(
                            spec.id,
                            self.paths,
                            self.platform_supported,
                            lambda _e: None,
                            hf_endpoint=srv2.url,
                        )
                    self.assertEqual(ctx2.exception.code, "DOWNLOAD_FAILED")
                    mock_swap.assert_not_called()

            self.assertEqual((model_dir / "model.safetensors").read_bytes(), v1_weights)
            self.assertEqual(keep_path.read_text(encoding="utf-8"), "precious-user-data")
        finally:
            srv2.close()

    def test_preserve_stage_manifest_eio_aborts_without_swap_or_data_loss(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        v1_weights = b"V1_MANAGED_WEIGHTS" * 64
        v2_weights = b"V2_MANAGED_WEIGHTS" * 64
        v3_weights = b"V3_MANAGED_WEIGHTS" * 64
        user_npz = b"NPZ_USER_EXPERIMENT_DATA_12345"

        srv1 = MockHFServer({"model.safetensors": v1_weights}, spec.repo_id)
        try:
            res1 = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv1.url)
            self.assertEqual(res1["state"], "installed")
        finally:
            srv1.close()

        model_dir = self.paths.model_dir(spec.engine, spec.dir_name)
        npz_path = model_dir / "notes" / "test-run.npz"
        npz_path.parent.mkdir(parents=True, exist_ok=True)
        npz_path.write_bytes(user_npz)

        # 1. Normal v2 refresh with a readable v2 manifest retires old managed model.safetensors
        # while keeping unmanaged notes/test-run.npz inside final_dir.
        srv2 = MockHFServer({"new-model.safetensors": v2_weights}, spec.repo_id)
        try:
            res2 = download_model(spec.id, self.paths, self.platform_supported, lambda _e: None, hf_endpoint=srv2.url)
            self.assertEqual(res2["state"], "installed")
            self.assertFalse((model_dir / "model.safetensors").exists())
            self.assertEqual((model_dir / "new-model.safetensors").read_bytes(), v2_weights)
            self.assertEqual(npz_path.read_bytes(), user_npz)
        finally:
            srv2.close()

        # 2. Inject EIO strictly on the preserve-stage read of final_dir/.complete.json:
        # download MUST abort without swapping, preserving final_dir and notes/test-run.npz.
        manifest_path = self.paths.model_manifest(model_dir)
        real_read_bytes = Path.read_bytes
        manifest_reads = {"count": 0}

        def failing_preserve_manifest_read(path_self: Path) -> bytes:
            if path_self == manifest_path:
                manifest_reads["count"] += 1
                # 1st read is _prior_v2_revisions; 2nd read is _prior_managed_paths_and_legacy_flag in preserve stage.
                if manifest_reads["count"] == 2:
                    raise OSError(errno.EIO, "simulated EIO reading v2 manifest during preserve stage")
            return real_read_bytes(path_self)

        srv3 = MockHFServer({"v3-model.safetensors": v3_weights}, spec.repo_id)
        try:
            with mock.patch.object(Path, "read_bytes", failing_preserve_manifest_read):
                with mock.patch.object(mm_models, "atomic_swap_directory") as mock_swap:
                    with self.assertRaises(MultimodalError) as ctx:
                        download_model(
                            spec.id,
                            self.paths,
                            self.platform_supported,
                            lambda _e: None,
                            hf_endpoint=srv3.url,
                        )
                    self.assertEqual(ctx.exception.code, "DOWNLOAD_FAILED")
                    mock_swap.assert_not_called()

            self.assertEqual(manifest_reads["count"], 2)
            self.assertEqual((model_dir / "new-model.safetensors").read_bytes(), v2_weights)
            self.assertEqual(npz_path.read_bytes(), user_npz)
        finally:
            srv3.close()

    def test_legacy_and_manifestless_refresh_backs_up_ambiguous_weights_outside_active_dir(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        old_weights = b"LEGACY_MODEL_WEIGHTS" * 64
        new_weights = b"FRESH_NEW_WEIGHTS" * 64
        user_npz = b"USER_CUSTOM_NPZ_RUN_PAYLOAD"
        model_dir = self.paths.model_dir(spec.engine, spec.dir_name)

        for mode in ("legacy_manifest", "no_manifest"):
            with self.subTest(mode=mode):
                if model_dir.exists():
                    import shutil

                    shutil.rmtree(model_dir)
                model_dir.mkdir(parents=True, exist_ok=True)
                (model_dir / "model.safetensors").write_bytes(old_weights)
                (model_dir / "keep.txt").write_text("user-keep-note", encoding="utf-8")
                (model_dir / "notes").mkdir(parents=True, exist_ok=True)
                (model_dir / "notes" / "test-run.npz").write_bytes(user_npz)

                if mode == "legacy_manifest":
                    atomic_write_json(
                        self.paths.model_manifest(model_dir),
                        {
                            "model_id": spec.id,
                            "repo_id": spec.repo_id,
                            "engine": spec.engine,
                            "source": "huggingface",
                            "file_count": 1,
                            "total_bytes": len(old_weights),
                            "downloaded_at": "2026-11-15T08:00:00Z",
                        },
                    )

                srv = MockHFServer({"new-model.safetensors": new_weights}, spec.repo_id)
                try:
                    res = download_model(
                        spec.id,
                        self.paths,
                        self.platform_supported,
                        lambda _e: None,
                        hf_endpoint=srv.url,
                    )
                    self.assertEqual(res["state"], "installed")
                    self.assertTrue(res["installed"])
                    self.assertEqual((model_dir / "new-model.safetensors").read_bytes(), new_weights)
                    self.assertEqual((model_dir / "keep.txt").read_text(encoding="utf-8"), "user-keep-note")
                    # Active directory must not be polluted by ambiguous old weights.
                    self.assertFalse((model_dir / "model.safetensors").exists())
                    self.assertFalse((model_dir / "notes" / "test-run.npz").exists())

                    # Ambiguous weight-suffix files (including user's notes/test-run.npz) must be
                    # safely persisted in the recorded backup directory outside final_dir.
                    new_manifest = json.loads(self.paths.model_manifest(model_dir).read_text(encoding="utf-8"))
                    backup_dir_raw = str(new_manifest.get("preserved_legacy_backup_dir") or "")
                    self.assertTrue(backup_dir_raw, "manifest must record preserved_legacy_backup_dir")
                    backup_dir = Path(backup_dir_raw)
                    self.assertTrue(backup_dir.is_dir())
                    # Verify backup_dir is strictly outside final_dir.
                    with self.assertRaises(ValueError):
                        backup_dir.resolve().relative_to(model_dir.resolve())
                    self.assertEqual((backup_dir / "notes" / "test-run.npz").read_bytes(), user_npz)
                    self.assertEqual((backup_dir / "model.safetensors").read_bytes(), old_weights)
                finally:
                    srv.close()

    def test_sigterm_replayed_after_swap_commit_preserves_external_legacy_backup(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        old_weights = b"OLD_SWAP_SIGTERM_WEIGHTS" * 64
        new_weights = b"NEW_SWAP_SIGTERM_WEIGHTS" * 64
        user_npz = b"UNIQUE_NPZ_MUST_SURVIVE_SIGTERM_REPLAY"
        model_dir = self.paths.model_dir(spec.engine, spec.dir_name)

        for mode in ("legacy_manifest", "no_manifest"):
            with self.subTest(mode=mode):
                if model_dir.exists():
                    import shutil

                    shutil.rmtree(model_dir)
                model_dir.mkdir(parents=True, exist_ok=True)
                (model_dir / "model.safetensors").write_bytes(old_weights)
                (model_dir / "keep.txt").write_text("user-keep", encoding="utf-8")
                (model_dir / "notes").mkdir(parents=True, exist_ok=True)
                (model_dir / "notes" / "test-run.npz").write_bytes(user_npz)

                if mode == "legacy_manifest":
                    atomic_write_json(
                        self.paths.model_manifest(model_dir),
                        {
                            "model_id": spec.id,
                            "repo_id": spec.repo_id,
                            "engine": spec.engine,
                            "source": "huggingface",
                            "file_count": 1,
                            "total_bytes": len(old_weights),
                            "downloaded_at": "2026-11-15T08:00:00Z",
                        },
                    )

                real_replace = os.replace
                sigterm_sent = {"done": False}

                def replace_and_send_sigterm(src: Any, dst: Any) -> None:
                    real_replace(src, dst)
                    if Path(dst) == model_dir and ".tmp-" in Path(src).name and not sigterm_sent["done"]:
                        sigterm_sent["done"] = True
                        os.kill(os.getpid(), signal.SIGTERM)

                srv = MockHFServer({"new-model.safetensors": new_weights}, spec.repo_id)
                try:
                    with mock.patch("os.replace", side_effect=replace_and_send_sigterm):
                        with self.assertRaises(MultimodalError) as ctx:
                            download_model(
                                spec.id,
                                self.paths,
                                self.platform_supported,
                                lambda _e: None,
                                hf_endpoint=srv.url,
                            )
                    self.assertEqual(ctx.exception.code, "CANCELLED")
                    self.assertTrue(sigterm_sent["done"])

                    # Swap committed new-model.safetensors; external legacy backup MUST survive SIGTERM replay.
                    self.assertEqual((model_dir / "new-model.safetensors").read_bytes(), new_weights)
                    self.assertEqual((model_dir / "keep.txt").read_text(encoding="utf-8"), "user-keep")
                    committed_manifest = json.loads(self.paths.model_manifest(model_dir).read_text(encoding="utf-8"))
                    backup_dir = Path(str(committed_manifest.get("preserved_legacy_backup_dir") or ""))
                    self.assertTrue(backup_dir.is_dir(), "committed external backup must NOT be deleted on replayed SIGTERM")
                    self.assertEqual((backup_dir / "notes" / "test-run.npz").read_bytes(), user_npz)
                finally:
                    srv.close()

    def test_reused_job_id_failed_download_never_deletes_prior_committed_backup(self) -> None:
        spec = [m for m in MODELS if m.id == "z-image-turbo"][0]
        old_weights = b"LEGACY_JOB_REUSE_WEIGHTS" * 64
        new_weights = b"UPGRADED_JOB_REUSE_WEIGHTS" * 64
        user_npz = b"PRIOR_COMMITTED_BACKUP_NPZ_BYTES"
        fixed_job_id = "mdl_12345678"
        model_dir = self.paths.model_dir(spec.engine, spec.dir_name)
        model_dir.mkdir(parents=True, exist_ok=True)
        (model_dir / "model.safetensors").write_bytes(old_weights)
        (model_dir / "keep.txt").write_text("keep-reuse", encoding="utf-8")
        (model_dir / "notes").mkdir(parents=True, exist_ok=True)
        (model_dir / "notes" / "test-run.npz").write_bytes(user_npz)
        atomic_write_json(
            self.paths.model_manifest(model_dir),
            {
                "model_id": spec.id,
                "repo_id": spec.repo_id,
                "engine": spec.engine,
                "source": "huggingface",
                "file_count": 1,
                "total_bytes": len(old_weights),
                "downloaded_at": "2026-11-15T08:00:00Z",
            },
        )

        # 1. First upgrade with fixed job_id commits and creates an exclusive external backup.
        srv_ok = MockHFServer({"new-model.safetensors": new_weights}, spec.repo_id)
        try:
            res = download_model(
                spec.id,
                self.paths,
                self.platform_supported,
                lambda _e: None,
                hf_endpoint=srv_ok.url,
                job_id=fixed_job_id,
            )
            self.assertEqual(res["state"], "installed")
        finally:
            srv_ok.close()

        manifest_after = json.loads(self.paths.model_manifest(model_dir).read_text(encoding="utf-8"))
        committed_backup_dir = Path(str(manifest_after.get("preserved_legacy_backup_dir") or ""))
        self.assertTrue(committed_backup_dir.is_dir())
        self.assertEqual((committed_backup_dir / "notes" / "test-run.npz").read_bytes(), user_npz)

        # 2. Retry a failing download (only config.json, 0 swaps) using the EXACT SAME job_id.
        # Prior committed backup MUST remain untouched.
        srv_fail = MockHFServer({"config.json": b'{"broken":true}'}, spec.repo_id)
        try:
            with self.assertRaises(MultimodalError) as ctx:
                download_model(
                    spec.id,
                    self.paths,
                    self.platform_supported,
                    lambda _e: None,
                    hf_endpoint=srv_fail.url,
                    job_id=fixed_job_id,
                )
            self.assertEqual(ctx.exception.code, "DOWNLOAD_FAILED")
            self.assertTrue(committed_backup_dir.is_dir(), "reused job_id failure must never delete prior committed backup")
            self.assertEqual((committed_backup_dir / "notes" / "test-run.npz").read_bytes(), user_npz)

            # 3. Even if another legacy dir fails with the same job_id after allocating its own
            # exclusive backup dir, only the new unactivated backup is removed; prior committed backup survives.
            (model_dir / "extra.npz").write_bytes(b"SECOND_RUN_AMBIGUOUS")
            self.paths.model_manifest(model_dir).unlink()
            with self.assertRaises(MultimodalError) as ctx2:
                download_model(
                    spec.id,
                    self.paths,
                    self.platform_supported,
                    lambda _e: None,
                    hf_endpoint=srv_fail.url,
                    job_id=fixed_job_id,
                )
            self.assertEqual(ctx2.exception.code, "DOWNLOAD_FAILED")
            self.assertTrue(committed_backup_dir.is_dir())
            self.assertEqual((committed_backup_dir / "notes" / "test-run.npz").read_bytes(), user_npz)
        finally:
            srv_fail.close()

    def test_download_model_emits_stdout_progress_at_chunk_boundaries_without_extra_disk_writes(self) -> None:
        from localmodels_multimodal import models as models_mod

        spec = [m for m in MODELS if m.id == "qwen3-embedding-0.6b"][0]
        total_bytes = 512 * 1024
        payload = b"W" * total_bytes
        srv = MockHFServer({"model.safetensors": payload}, spec.repo_id)
        events: List[Dict[str, Any]] = []
        disk_writes: List[int] = []
        orig_write_job = models_mod.write_job_record

        def spy_write_job(paths_arg: RuntimePaths, ttype: str, tid: str, record: Dict[str, Any]) -> None:
            if record.get("phase") == "download":
                disk_writes.append(int(record.get("done_bytes") or 0))
            orig_write_job(paths_arg, ttype, tid, record)

        try:
            with mock.patch.object(models_mod, "write_job_record", side_effect=spy_write_job):
                res = download_model(
                    spec.id,
                    self.paths,
                    self.platform_supported,
                    events.append,
                    hf_endpoint=srv.url,
                )
            self.assertEqual(res["state"], "installed")
            download_progress = [
                int(ev.get("done_bytes") or 0)
                for ev in events
                if ev.get("event") == "progress" and ev.get("step") == "download"
            ]
            self.assertTrue(
                any(256 * 1024 <= b < total_bytes for b in download_progress),
                f"expected mid-download progress >= 256 KiB before completion, got {download_progress}",
            )
            self.assertIn(total_bytes, download_progress)
            # Disk writes stay throttled to initial 0 + first 16 KiB tick (not every chunk).
            self.assertLess(len(disk_writes), len(download_progress))
        finally:
            srv.close()

    def test_replace_path_retries_transient_windows_permission_errors(self) -> None:
        from localmodels_multimodal.state import replace_path

        src = Path(self._tmp.name) / "src.tmp"
        dst = Path(self._tmp.name) / "dst.json"
        src.write_text("ok", encoding="utf-8")

        def make_win_perm(winerror: int) -> PermissionError:
            err = PermissionError(13, "Access is denied", str(src), winerror, str(dst))
            err.winerror = winerror  # type: ignore[attr-defined]
            return err

        attempts = 0
        sleeps: List[float] = []

        def flaky_replace(a: Path, b: Path) -> None:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise make_win_perm(5)
            if attempts == 2:
                raise make_win_perm(32)
            os.replace(a, b)

        replace_path(src, dst, replace_fn=flaky_replace, sleep_fn=sleeps.append, os_name="nt")
        self.assertEqual(attempts, 3)
        self.assertEqual(len(sleeps), 2)
        self.assertEqual(dst.read_text(encoding="utf-8"), "ok")

        # Non-Windows never retries PermissionError even if winerror attribute is spoofed.
        posix_attempts = 0
        posix_sleeps: List[float] = []

        def always_perm(_a: Path, _b: Path) -> None:
            nonlocal posix_attempts
            posix_attempts += 1
            raise make_win_perm(5)

        with self.assertRaises(PermissionError):
            replace_path(src, dst, replace_fn=always_perm, sleep_fn=posix_sleeps.append, os_name="posix")
        self.assertEqual(posix_attempts, 1)
        self.assertEqual(posix_sleeps, [])

        # Unrelated Windows winerror (e.g. 2) fails closed immediately without sleeping.
        unrelated_attempts = 0
        unrelated_sleeps: List[float] = []

        def unrelated_perm(_a: Path, _b: Path) -> None:
            nonlocal unrelated_attempts
            unrelated_attempts += 1
            raise make_win_perm(2)

        with self.assertRaises(PermissionError):
            replace_path(src, dst, replace_fn=unrelated_perm, sleep_fn=unrelated_sleeps.append, os_name="nt")
        self.assertEqual(unrelated_attempts, 1)
        self.assertEqual(unrelated_sleeps, [])

    def test_mflux_prequant_memory_tier_selection_and_validation(self) -> None:
        from localmodels_multimodal import mflux_preflight as mp
        from localmodels_multimodal.catalog import GIB, MODELS_BY_ID

        # 16 GiB and 24 GiB tiers default to 4-bit weights.
        self.assertEqual(mp.select_mflux_quant_bits(16 * GIB), 4)
        self.assertEqual(mp.select_mflux_quant_bits(24 * GIB), 4)
        self.assertEqual(mp.select_mflux_quant_bits(0), 4)
        # 32+ GiB tiers default to 8-bit unless explicitly overridden.
        self.assertEqual(mp.select_mflux_quant_bits(32 * GIB), 8)
        self.assertEqual(mp.select_mflux_quant_bits(64 * GIB), 8)
        self.assertEqual(mp.select_mflux_quant_bits(64 * GIB, requested_quant_bits=4), 4)
        self.assertEqual(mp.select_mflux_quant_bits(24 * GIB, requested_quant_bits=8), 8)

        # P1-1: Real mflux 0.25.0 mflux_repo_stem mapping (no invented prequant repos).
        self.assertEqual(mp.mflux_prequant_repo_for_model("flux2-klein-4b", 4), "mflux-community/flux2-klein-4b-mflux-q4")
        self.assertEqual(mp.mflux_prequant_repo_for_model("z-image", 4), "mflux-community/z-image-base-mflux-q4")
        self.assertEqual(mp.mflux_prequant_repo_for_model("qwen-image", 8), "mflux-community/qwen-image-2512-mflux-q8")
        self.assertEqual(mp.mflux_prequant_repo_for_model("qwen-image-2.1", 4), "")
        self.assertEqual(mp.mflux_prequant_repo_for_model("iris-3b", 4), "")
        self.assertEqual(MODELS_BY_ID["qwen-image-2.1"].prequant_repo_for_bits(4), "")
        self.assertEqual(MODELS_BY_ID["qwen-image-2.1"].effective_upstream_repo_id(), "Qwen/Qwen-Image-2.1")
        self.assertEqual(MODELS_BY_ID["qwen-image-2.1"].small_text_encoder_repo_id, "AiArtLab/zen-image-edit")
        self.assertEqual(MODELS_BY_ID["iris-3b"].prequant_repo_for_bits(4), "")
        self.assertEqual(MODELS_BY_ID["iris-3b"].effective_upstream_repo_id(), "speridlabs/iris-3b")

        for bad_q in (0, -4, 2, 7, 16, True, "4"):
            with self.assertRaises(MultimodalError) as ctx:
                mp.select_mflux_quant_bits(24 * GIB, requested_quant_bits=bad_q)  # type: ignore[arg-type]
            self.assertEqual(ctx.exception.code, "INVALID_QUANTIZATION")

    def test_mflux_hf_hub_local_files_only_preflight_and_offline_fallback(self) -> None:
        from localmodels_multimodal import mflux_preflight as mp
        from localmodels_multimodal.catalog import GIB, MODELS_BY_ID

        cached_q4_dir = Path(self._tmp.name) / "hf-snap-flux2-q4"
        cached_q4_dir.mkdir(parents=True, exist_ok=True)
        (cached_q4_dir / "transformer.safetensors").write_bytes(b"weights")

        cached_qwen_dir = Path(self._tmp.name) / "hf-snap-qwen-upstream"
        cached_qwen_dir.mkdir(parents=True, exist_ok=True)
        (cached_qwen_dir / "model.safetensors").write_bytes(b"qwen-weights")

        # P2-1: A directory with ONLY marker JSON and zero weight files MUST miss.
        marker_only_dir = Path(self._tmp.name) / "hf-snap-marker-only"
        marker_only_dir.mkdir(parents=True, exist_ok=True)
        (marker_only_dir / "model_index.json").write_text("{}\n", encoding="utf-8")
        (marker_only_dir / "config.json").write_text("{}\n", encoding="utf-8")

        # P1-2: Real AiArtLab/zen-image-edit snapshot with all SNAPSHOT_PATTERNS.
        cached_ste_dir = Path(self._tmp.name) / "hf-snap-zen-image-edit"
        for rel, body in (
            ("processor/preprocessor_config.json", b"{}"),
            ("text_encoder/config.json", b"{}"),
            ("text_encoder/model.safetensors", b"ste-weights"),
            ("transformer/config.json", b"{}"),
            ("transformer/diffusion_pytorch_model.safetensors.index.json", b"{}"),
        ):
            target = cached_ste_dir / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(body)

        calls: List[Tuple[str, Optional[str], bool, Optional[Tuple[str, ...]], str]] = []
        qwen_rev = "d26bb61231c349cf6b7896fa83353113880e1ba3"
        iris_rev = "adc05b909fb05d4276d26aae5a52b36406b2ef26"
        zen_rev = "3d5717559ff5bd8b431e66032b285a3fa4a1b20c"
        mflux_cache_dir = Path(self._tmp.name) / "mflux-cache"

        class FakeHFHub:
            def __init__(self, snaps: Dict[Tuple[str, Optional[str]], str]) -> None:
                self._snaps = snaps

            def snapshot_download(
                self,
                *,
                repo_id: str,
                revision: Optional[str] = "main",
                local_files_only: bool = False,
                cache_dir: Optional[str] = None,
                allow_patterns: Optional[List[str]] = None,
            ) -> str:
                del cache_dir
                # P3-4: HF_HUB_OFFLINE=1 must be enforced during offline preflight.
                calls.append(
                    (
                        repo_id,
                        revision,
                        bool(local_files_only),
                        tuple(allow_patterns) if allow_patterns else None,
                        os.environ.get("HF_HUB_OFFLINE", ""),
                    )
                )
                if not local_files_only or os.environ.get("HF_HUB_OFFLINE") != "1":
                    raise AssertionError("network pull attempted; local_files_only and HF_HUB_OFFLINE=1 required")
                key = (repo_id, revision)
                if key in self._snaps:
                    return self._snaps[key]
                raise FileNotFoundError(str(key))

        # 1. On 32 GiB Mac (auto tier q8), offline preflight falls back cleanly to locally cached q4 (revision=None).
        fake_hf = FakeHFHub({("mflux-community/flux2-klein-4b-mflux-q4", None): str(cached_q4_dir)})
        res = mp.preflight_mflux_model(
            "flux2-klein-4b",
            host_memory_bytes=32 * GIB,
            offline=True,
            hf_hub_module=fake_hf,
        )
        self.assertTrue(res["offline_cache_ready"])
        self.assertEqual(res["recommended_quant_bits"], 8)
        self.assertEqual(res["selected_quant_bits"], 4)
        self.assertEqual(res["selected_variant"], "prequant_q4")
        self.assertEqual(res["selected_repo"], "mflux-community/flux2-klein-4b-mflux-q4")
        self.assertEqual(res["cache_preflight_source"], mp.MFLUX_PREFLIGHT_SOURCE)
        self.assertNotIn("snapshot_path", res)
        for v in res["cached_variants"]:
            self.assertNotIn("snapshot_path", v)
        self.assertTrue(all(local_only and offline_env == "1" for _, _, local_only, _, offline_env in calls))

        # 2. R2 P1 + P2-1: Pinned iris-3b ignores a "main" snapshot and rejects a marker-only pinned snapshot.
        partial_hf = FakeHFHub(
            {
                ("speridlabs/iris-3b", "main"): str(cached_q4_dir),
                ("speridlabs/iris-3b", iris_rev): str(marker_only_dir),
            }
        )
        partial_miss = mp.preflight_mflux_model(
            "iris-3b",
            host_memory_bytes=24 * GIB,
            offline=True,
            hf_hub_module=partial_hf,
        )
        self.assertFalse(partial_miss["offline_cache_ready"])
        self.assertEqual(partial_miss["offline_cache_reason"], "not_cached_locally")
        self.assertEqual(partial_miss["prequant_repo"], "")
        self.assertTrue(partial_miss["no_vae"])
        self.assertEqual(partial_miss["default_steps"], 4)

        # Pinned iris-3b succeeds when cached at exact pinned commit adc05b909fb05d4276d26aae5a52b36406b2ef26.
        pinned_iris_ok = mp.preflight_mflux_model(
            "iris-3b",
            host_memory_bytes=24 * GIB,
            offline=True,
            hf_hub_module=FakeHFHub({("speridlabs/iris-3b", iris_rev): str(cached_q4_dir)}),
        )
        self.assertTrue(pinned_iris_ok["offline_cache_ready"])

        # 3. R2 P1 & P2: Qwen-Image-2.1 checks pinned Qwen/Qwen-Image-2.1, pinned AiArtLab/zen-image-edit,
        # AND MFLUX_CACHE_DIR/zen-image-edit/<zen_rev>/text_fusion.safetensors!
        with mock.patch.dict(os.environ, {"MFLUX_CACHE_DIR": str(mflux_cache_dir)}, clear=False):
            missing_ste_hf = FakeHFHub({("Qwen/Qwen-Image-2.1", qwen_rev): str(cached_qwen_dir)})
            qwen_miss_ste = mp.preflight_mflux_model(
                "qwen-image-2.1",
                host_memory_bytes=24 * GIB,
                offline=True,
                hf_hub_module=missing_ste_hf,
            )
            self.assertFalse(qwen_miss_ste["offline_cache_ready"])
            self.assertEqual(qwen_miss_ste["offline_cache_reason"], "small_text_encoder_not_cached_locally")
            self.assertEqual(qwen_miss_ste["small_text_encoder_repo"], "AiArtLab/zen-image-edit")
            self.assertEqual(qwen_miss_ste["prequant_repo"], "")
            self.assertTrue(qwen_miss_ste["small_text_encoder_active"])
            self.assertFalse(qwen_miss_ste["small_text_encoder_cached"])

            # R2 P2: All 5 SNAPSHOT_PATTERNS cached at 3d571755... BUT text_fusion.safetensors missing -> MUST FAIL CLOSED.
            ready_qwen_hf = FakeHFHub(
                {
                    ("Qwen/Qwen-Image-2.1", qwen_rev): str(cached_qwen_dir),
                    ("AiArtLab/zen-image-edit", zen_rev): str(cached_ste_dir),
                }
            )
            qwen_miss_fusion = mp.preflight_mflux_model(
                "qwen-image-2.1",
                host_memory_bytes=24 * GIB,
                offline=True,
                hf_hub_module=ready_qwen_hf,
            )
            self.assertFalse(qwen_miss_fusion["offline_cache_ready"])
            self.assertFalse(qwen_miss_fusion["small_text_encoder_cached"])
            self.assertEqual(qwen_miss_fusion["offline_cache_reason"], "small_text_encoder_not_cached_locally")

            # 4. Materializing non-empty text_fusion.safetensors passes preflight at 13 GiB peak.
            fusion_file = mflux_cache_dir / "zen-image-edit" / zen_rev / "text_fusion.safetensors"
            fusion_file.parent.mkdir(parents=True, exist_ok=True)
            fusion_file.write_bytes(b"fusion-weights")
            calls.clear()
            qwen_ok = mp.preflight_mflux_model(
                "qwen-image-2.1",
                host_memory_bytes=24 * GIB,
                offline=True,
                hf_hub_module=ready_qwen_hf,
            )
            self.assertTrue(qwen_ok["offline_cache_ready"])
            self.assertTrue(qwen_ok["small_text_encoder_cached"])
            self.assertEqual(qwen_ok["selected_repo"], "Qwen/Qwen-Image-2.1")
            self.assertEqual(qwen_ok["estimated_peak_bytes"], 13 * GIB)
            self.assertNotIn("snapshot_path", qwen_ok)
            self.assertNotIn(str(fusion_file), json.dumps(qwen_ok))
            ste_calls = [c for c in calls if c[0] == "AiArtLab/zen-image-edit"]
            self.assertEqual(len(ste_calls), 1)
            self.assertEqual(ste_calls[0][1], zen_rev)
            self.assertEqual(ste_calls[0][3], mp.MFLUX_SMALL_TEXT_ENCODER_SNAPSHOT_PATTERNS)
            qwen_calls = [c for c in calls if c[0] == "Qwen/Qwen-Image-2.1"]
            self.assertEqual(len(qwen_calls), 1)
            self.assertEqual(qwen_calls[0][1], qwen_rev)

        # 5. P1-3: Empty managed dir without weights must NOT bypass preflight.
        empty_managed_dir = Path(self._tmp.name) / "empty-managed-iris"
        empty_managed_dir.mkdir(parents=True, exist_ok=True)
        empty_managed_res = mp.preflight_mflux_model(
            "iris-3b",
            host_memory_bytes=24 * GIB,
            offline=True,
            managed_model_path=str(empty_managed_dir),
            hf_hub_module=FakeHFHub({}),
        )
        self.assertFalse(empty_managed_res["offline_cache_ready"])

        # 6. P3-4: CLI mflux-preflight with materialized managed weights succeeds and omits snapshot_path.
        managed_dir = Path(self._tmp.name) / "managed-iris"
        managed_dir.mkdir(parents=True, exist_ok=True)
        (managed_dir / "iris.safetensors").write_bytes(b"iris-weights")
        cli_proc = subprocess.run(
            [
                sys.executable,
                "-P",
                "-s",
                "-m",
                "localmodels_multimodal",
                "mflux-preflight",
                "iris-3b",
                "--base-dir",
                str(self.paths.base_dir),
                "--state-dir",
                str(self.paths.state_dir),
                "--tools-dir",
                str(self.paths.tools_dir),
                "--home-dir",
                str(self.paths.home_dir),
                "--host-memory-bytes",
                str(24 * GIB),
                "--offline",
                "--managed-model-path",
                str(managed_dir),
                "--json",
            ],
            env={"PYTHONPATH": str(PACKAGE_ROOT), "PATH": "", "HOME": str(self.paths.home_dir)},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
        )
        cli_doc = json.loads(cli_proc.stdout)
        self.assertTrue(cli_doc["ok"])
        self.assertTrue(cli_doc["preflight"]["offline_cache_ready"])
        self.assertNotIn("snapshot_path", cli_doc["preflight"])
        self.assertNotIn(str(managed_dir), cli_proc.stdout)
        self.assertEqual(cli_doc["preflight"]["default_steps"], 4)
        self.assertTrue(cli_doc["preflight"]["no_vae"])

        # 7. P3-1 & P3-2: probe_model omits cache_preflight_source when HF preflight did not run
        # and never falls back to manual ~/.cache/huggingface/hub/models--* layout walking.
        manual_hf = (
            self.paths.resolved_home()
            / ".cache"
            / "huggingface"
            / "hub"
            / "models--speridlabs--iris-3b"
            / "snapshots"
            / "deadbeef"
        )
        manual_hf.mkdir(parents=True, exist_ok=True)
        (manual_hf / "model.safetensors").write_bytes(b"manual-walk-forbidden")
        with mock.patch.object(mp, "_load_hf_hub_module", return_value=None):
            iris_view = probe_model(MODELS_BY_ID["iris-3b"], self.paths, self.platform_supported)
        self.assertFalse(iris_view["installed"])
        self.assertNotIn("cache_preflight_source", iris_view)
        self.assertNotIn("offline_cache_ready", iris_view)
        self.assertNotIn("prequant_repo", iris_view)

    def test_qwen_image_21_small_text_encoder_and_iris_3b_cli_args(self) -> None:
        from localmodels_multimodal import engines
        from localmodels_multimodal import mflux_preflight as mp
        from localmodels_multimodal.catalog import GIB, MODELS_BY_ID

        # Qwen-Image-2.1 on 24 GiB Mac auto-enables --small-text-encoder (13 GiB vs 24 GiB).
        qwen_spec = MODELS_BY_ID["qwen-image-2.1"]
        self.assertEqual(mp.estimate_mflux_peak_bytes(qwen_spec, 4, True), 13 * GIB)
        self.assertEqual(mp.estimate_mflux_peak_bytes(qwen_spec, 4, False), 24 * GIB)
        qwen_args_24g = engines.build_mflux_generate_argv(
            "qwen-image-2.1",
            prompt="studio lighting ceramic teapot",
            output_path="/tmp/out.png",
            host_memory_bytes=24 * GIB,
            mflux_v025_capable=True,
            negative_prompt="blurry",
            guidance=4.0,
        )
        self.assertIn("--small-text-encoder", qwen_args_24g)
        self.assertIn("-q", qwen_args_24g)
        self.assertEqual(qwen_args_24g[qwen_args_24g.index("-q") + 1], "4")
        self.assertNotIn("--negative-prompt=blurry", qwen_args_24g)
        self.assertNotIn("--path", qwen_args_24g)
        self.assertIn("--guidance", qwen_args_24g)

        # P1-3: Managed local directory uses --model <dir> + --base-model <alias> (NEVER --path).
        managed_args = engines.build_mflux_generate_argv(
            "flux2-klein-4b",
            prompt="local managed weights",
            output_path="/tmp/out.png",
            managed_model_path="/tmp/managed/flux2-klein-4b",
        )
        self.assertNotIn("--path", managed_args)
        self.assertEqual(managed_args[managed_args.index("--model") + 1], "/tmp/managed/flux2-klein-4b")
        self.assertEqual(managed_args[managed_args.index("--base-model") + 1], "flux2-klein-4b")
        self.assertNotIn("-q", managed_args)

        # Older mflux < 0.25.0 never receives --small-text-encoder.
        qwen_args_old = engines.build_mflux_generate_argv(
            "qwen-image-2.1",
            prompt="backward compatibility test",
            output_path="/tmp/out.png",
            host_memory_bytes=24 * GIB,
            mflux_v025_capable=False,
        )
        self.assertNotIn("--small-text-encoder", qwen_args_old)

        # 64 GiB Mac defaults to -q 8 and omits --small-text-encoder unless requested.
        qwen_args_64g = engines.build_mflux_generate_argv(
            "qwen-image-2.1",
            prompt="high memory tier",
            output_path="/tmp/out.png",
            host_memory_bytes=64 * GIB,
            mflux_v025_capable=True,
        )
        self.assertNotIn("--small-text-encoder", qwen_args_64g)
        self.assertEqual(qwen_args_64g[qwen_args_64g.index("-q") + 1], "8")

        # Iris-3B defaults to 4 steps, no VAE, no --model flag, and rejects edit/unsafe args.
        iris_args = engines.build_mflux_generate_argv(
            "iris-3b",
            prompt="-leading-hyphen prompt",
            output_path="/tmp/iris.png",
            host_memory_bytes=24 * GIB,
            mflux_v025_capable=True,
        )
        self.assertNotIn("--model", iris_args)
        self.assertNotIn("--path", iris_args)
        self.assertEqual(iris_args[iris_args.index("--steps") + 1], "4")
        self.assertEqual(iris_args[iris_args.index("-q") + 1], "4")
        self.assertIn("--prompt=-leading-hyphen prompt", iris_args)

        with self.assertRaises(MultimodalError):
            engines.build_mflux_generate_argv(
                "iris-3b",
                prompt="edit unsupported",
                output_path="/tmp/iris.png",
                ref_image_path="/tmp/ref.png",
            )
        for bad_extra in (("--quantize=8",), ("-q8",), ("--small-text-encoder",), ("--base-model=foo",), ("@flags.txt",)):
            with self.assertRaises(MultimodalError):
                engines.build_mflux_generate_argv(
                    "iris-3b",
                    prompt="blocked extra arg",
                    output_path="/tmp/iris.png",
                    extra_args=bad_extra,
                )
        with self.assertRaises(MultimodalError):
            engines.build_mflux_generate_argv(
                "iris-3b",
                prompt="traversal",
                output_path="/tmp/../escape.png",
            )


if __name__ == "__main__":
    unittest.main()
