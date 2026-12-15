"""Unit tests for the companion localmodels_multimodal package."""

from __future__ import annotations

import hashlib
import http.server
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, List

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from unittest import mock

from localmodels_multimodal import SCHEMA_ACTION, SCHEMA_EVENT, SCHEMA_STATUS  # noqa: E402
from localmodels_multimodal.catalog import ENGINES, MODELS  # noqa: E402
from localmodels_multimodal.engines import MultimodalError, probe_engine, uninstall_engine  # noqa: E402
from localmodels_multimodal.models import _download_file, download_model, probe_model, remove_model  # noqa: E402
from localmodels_multimodal.state import RuntimePaths, atomic_write_json, detect_platform  # noqa: E402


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
        self.assertEqual(engine_ids, ["omlx", "mflux", "mlx-video"])
        self.assertEqual(
            model_ids,
            [
                "qwen3-embedding-0.6b",
                "qwen3-reranker-0.6b",
                "flux2-klein-4b",
                "z-image-turbo",
                "wan2.1-t2v-1.3b",
            ],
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
        self.assertEqual(len(doc["engines"]), 3)
        self.assertEqual(len(doc["models"]), 5)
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
            "  printf '#!/bin/sh\\necho 0.24.0\\n' > \"$1/bin/python\"\n"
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

        after = uninstall_engine("mflux", self.paths, self.platform_supported)
        self.assertEqual(after["state"], "absent")
        self.assertEqual(after["origin"], "none")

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


if __name__ == "__main__":
    unittest.main()
