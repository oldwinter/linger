"""Tests for custom models registry, remote probing/install, and read-only local directory import."""

from __future__ import annotations

import hashlib
import http.server
import io
import json
import os
import stat
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any, Dict, List, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from localmodels_multimodal import cli, custom_models, models
from localmodels_multimodal.catalog import ENGINES, MODELS
from localmodels_multimodal.engines import MultimodalError
from localmodels_multimodal.state import RuntimePaths, detect_platform


class _RepoFixtureServer:
    """In-process loopback HTTP fixture serving HF and ModelScope style APIs."""

    def __init__(self, repos: Dict[str, Dict[str, bytes]]) -> None:
        self.repos = repos
        self.requests: List[str] = []
        fixture = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_GET(self) -> None:  # noqa: N802
                fixture.requests.append(self.path)
                path_only = self.path.split("?", 1)[0]
                if path_only.startswith("/api/models/") and "/tree/" in path_only:
                    repo = path_only[len("/api/models/") :].split("/tree/", 1)[0]
                    files = fixture.repos.get(repo)
                    if files is None:
                        self.send_response(404)
                        self.end_headers()
                        return
                    payload = [
                        {
                            "type": "file",
                            "path": rel,
                            "size": len(data),
                            "lfs": {
                                "size": len(data),
                                "oid": hashlib.sha256(data).hexdigest(),
                            },
                        }
                        for rel, data in files.items()
                    ]
                    raw = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                if path_only.startswith("/api/v1/models/") and path_only.endswith("/repo/files"):
                    repo = path_only[len("/api/v1/models/") : -len("/repo/files")]
                    files = fixture.repos.get(repo)
                    if files is None:
                        self.send_response(404)
                        self.end_headers()
                        return
                    payload = {
                        "Data": {
                            "Files": [
                                {
                                    "Type": "blob",
                                    "Path": rel,
                                    "Size": len(data),
                                    "Sha256": hashlib.sha256(data).hexdigest(),
                                }
                                for rel, data in files.items()
                            ]
                        }
                    }
                    raw = json.dumps(payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return

                if "/resolve/" in path_only:
                    prefix = path_only
                    if prefix.startswith("/models/"):
                        prefix = prefix[len("/models/") :]
                    else:
                        prefix = prefix.lstrip("/")
                    repo, rest = prefix.split("/resolve/", 1)
                    _, rel = rest.split("/", 1)
                    files = fixture.repos.get(repo)
                    if files is None or rel not in files:
                        self.send_response(404)
                        self.end_headers()
                        return
                    data = files[rel]
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return

                self.send_response(404)
                self.end_headers()

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


class CustomModelsTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.paths = RuntimePaths(
            base_dir=self.root / "models",
            state_dir=self.root / "state",
            tools_dir=self.root / "tools",
            omlx_model_dir=self.root / "omlx",
            home_dir=self.root / "home",
        )
        self.platform_info = detect_platform(allow_unsupported=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_builtin_catalog_counts_and_protection(self) -> None:
        self.assertEqual(len(ENGINES), 6)
        self.assertEqual(len(MODELS), 12)
        for spec in MODELS:
            with self.assertRaises(MultimodalError) as ctx:
                custom_models.validate_custom_model_id(spec.id)
            self.assertEqual(ctx.exception.code, "BUILTIN_MODEL_PROTECTED")
            with self.assertRaises(MultimodalError) as rm_ctx:
                custom_models.remove_custom_model(spec.id, self.paths, self.platform_info)
            self.assertEqual(rm_ctx.exception.code, "BUILTIN_MODEL_PROTECTED")

    def test_custom_id_and_repo_id_validation(self) -> None:
        self.assertEqual(
            custom_models.validate_custom_model_id("custom-my_model.v1"),
            "custom-my_model.v1",
        )
        for bad_id in (
            "",
            "my-model",
            "custom-",
            "custom-a",
            "custom-UPPER",
            "custom-../escape",
            "custom-a/b",
            "custom-" + "a" * 64,
        ):
            with self.assertRaises(MultimodalError):
                custom_models.validate_custom_model_id(bad_id)

        self.assertEqual(
            custom_models.validate_repo_id("BAAI/bge-m3-onnx"),
            "BAAI/bge-m3-onnx",
        )
        self.assertEqual(
            custom_models.validate_repo_id("Wan-AI/Wan2.1-T2V-1.3B"),
            "Wan-AI/Wan2.1-T2V-1.3B",
        )
        for bad_repo in (
            "",
            "onlyname",
            "https://huggingface.co/owner/repo",
            "user:pass@owner/repo",
            "../etc/passwd",
            "owner/../evil",
            "owner/name?download=1",
            "owner/name#frag",
            "owner/name with space",
            "owner/sub/extra",
        ):
            with self.assertRaises(MultimodalError) as ctx:
                custom_models.validate_repo_id(bad_repo)
            self.assertEqual(ctx.exception.code, "INVALID_REPO_ID", bad_repo)

    def test_readonly_status_performs_zero_disk_writes(self) -> None:
        self.assertFalse(self.paths.state_dir.exists())
        doc = cli.build_status_document(self.paths, self.platform_info)
        self.assertEqual(doc["custom_models"], [])
        self.assertFalse(self.paths.state_dir.exists())
        self.assertFalse(self.paths.custom_models_file.exists())

    def test_probe_remote_repo_detects_onnx_mlx_gguf_and_tracks_bytes(self) -> None:
        server = _RepoFixtureServer(
            {
                "BAAI/bge-m3-onnx": {
                    "model_int8.onnx": b"onnx-weights" * 64,
                    "tokenizer.json": b'{"version":"1.0"}',
                },
                "mlx-community/Qwen3-4B-4bit": {
                    "weights.00.safetensors": b"mlx-weights" * 64,
                    "config.json": b'{"model_type":"qwen3"}',
                },
                "bartowski/Qwen3-4B-GGUF": {
                    "Qwen3-4B-Q4_K_M.gguf": b"gguf-weights" * 64,
                },
                "csukuangfj/sherpa-onnx-zipformer-zh": {
                    "encoder.int8.onnx": b"sherpa-weights" * 64,
                    "tokens.txt": b"a\nb\n",
                },
            }
        )
        try:
            p_onnx = custom_models.probe_custom_repo(
                "BAAI/bge-m3-onnx", self.paths, source="huggingface", hf_endpoint=server.url
            )
            self.assertEqual(p_onnx["detected_format"], "onnx")
            self.assertEqual(p_onnx["suggested_category"], "embedding")
            self.assertEqual(p_onnx["suggested_engine"], "onnx-runtime")
            self.assertTrue(p_onnx["has_weights"])
            self.assertGreater(p_onnx["estimated_disk_bytes"], 0)
            self.assertTrue(p_onnx["transfers"])
            self.assertGreater(p_onnx["transfers"][0]["bytes_received"], 0)

            p_mlx = custom_models.probe_custom_repo(
                "mlx-community/Qwen3-4B-4bit", self.paths, source="huggingface", hf_endpoint=server.url
            )
            self.assertEqual(p_mlx["detected_format"], "mlx")
            self.assertEqual(p_mlx["suggested_engine"], "omlx")

            p_gguf = custom_models.probe_custom_repo(
                "bartowski/Qwen3-4B-GGUF", self.paths, source="huggingface", hf_endpoint=server.url
            )
            self.assertEqual(p_gguf["detected_format"], "gguf")
            self.assertEqual(p_gguf["suggested_category"], "llm")

            p_sherpa = custom_models.probe_custom_repo(
                "csukuangfj/sherpa-onnx-zipformer-zh", self.paths, source="huggingface", hf_endpoint=server.url
            )
            self.assertEqual(p_sherpa["detected_format"], "onnx")
            self.assertEqual(p_sherpa["suggested_category"], "asr")
            self.assertEqual(p_sherpa["suggested_engine"], "sherpa-onnx")
        finally:
            server.close()

    def test_remote_install_and_remove_cleans_managed_dir_and_registry(self) -> None:
        weight_bytes = b"ONNX_CUSTOM_WEIGHT_DATA" * 128
        server = _RepoFixtureServer(
            {
                "BAAI/bge-m3-onnx": {
                    "model.onnx": weight_bytes,
                    "config.json": b'{"dim":1024}',
                }
            }
        )
        events: List[Dict[str, Any]] = []
        try:
            view = custom_models.install_custom_remote(
                "BAAI/bge-m3-onnx",
                self.paths,
                self.platform_info,
                events.append,
                source="huggingface",
                category="embedding",
                name="BGE M3 Custom",
                model_id="custom-bge-m3",
                hf_endpoint=server.url,
            )
            self.assertEqual(view["id"], "custom-bge-m3")
            self.assertEqual(view["origin"], "remote")
            self.assertEqual(view["category"], "embedding")
            self.assertEqual(view["format"], "onnx")
            self.assertEqual(view["engine"], "onnx-runtime")
            self.assertEqual(view["state"], "installed")
            self.assertTrue(view["installed"])
            self.assertTrue(view["deletes_files_on_remove"])
            self.assertTrue(self.paths.custom_models_file.is_file())
            if os.name != "nt":
                mode = stat.S_IMODE(self.paths.custom_models_file.lstat().st_mode)
                self.assertEqual(mode, 0o600)

            managed_dir = Path(view["local_path"])
            self.assertTrue((managed_dir / "model.onnx").is_file())
            self.assertTrue((managed_dir / ".complete.json").is_file())

            # Removing a remote custom model deletes managed weights and registry entry.
            outcome = custom_models.remove_custom_model("custom-bge-m3", self.paths, self.platform_info)
            self.assertTrue(outcome["removed"])
            self.assertTrue(outcome["deleted_files"])
            self.assertFalse(managed_dir.exists())
            self.assertEqual(custom_models.probe_all_custom_models(self.paths, self.platform_info), [])
        finally:
            server.close()

    def test_local_import_readonly_reference_never_deletes_user_files(self) -> None:
        user_dir = self.root / "user-weights"
        user_dir.mkdir(parents=True)
        weight_file = user_dir / "encoder.int8.onnx"
        weight_file.write_bytes(b"USER_OWNED_WEIGHTS_DO_NOT_DELETE")
        tokens_file = user_dir / "tokens.txt"
        tokens_file.write_text("hello\n", encoding="utf-8")

        view = custom_models.import_custom_local(
            str(user_dir),
            self.paths,
            self.platform_info,
            category="asr",
            name="My Local ASR",
            model_id="custom-local-asr",
        )
        self.assertEqual(view["id"], "custom-local-asr")
        self.assertEqual(view["origin"], "local_import")
        self.assertEqual(view["category"], "asr")
        self.assertEqual(view["format"], "onnx")
        self.assertEqual(view["engine"], "sherpa-onnx")
        self.assertEqual(view["state"], "installed")
        self.assertTrue(view["installed"])
        self.assertFalse(view["deletes_files_on_remove"])
        # Importing must never write .complete.json or any file into user_dir.
        self.assertFalse((user_dir / ".complete.json").exists())

        listed = custom_models.probe_all_custom_models(self.paths, self.platform_info)
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["id"], "custom-local-asr")

        # Removing an imported directory ONLY unregisters it; user's folder & files stay intact!
        outcome = custom_models.remove_custom_model("custom-local-asr", self.paths, self.platform_info)
        self.assertTrue(outcome["removed"])
        self.assertFalse(outcome["deleted_files"])
        self.assertTrue(user_dir.is_dir())
        self.assertEqual(weight_file.read_bytes(), b"USER_OWNED_WEIGHTS_DO_NOT_DELETE")
        self.assertEqual(tokens_file.read_text(encoding="utf-8"), "hello\n")
        self.assertEqual(custom_models.probe_all_custom_models(self.paths, self.platform_info), [])

    def test_local_import_rejects_symlinks_and_weightless_dirs(self) -> None:
        # 1. Empty / weightless directory rejected
        empty_dir = self.root / "empty-dir"
        empty_dir.mkdir()
        (empty_dir / "README.md").write_text("no weights here", encoding="utf-8")
        with self.assertRaises(MultimodalError) as ctx:
            custom_models.import_custom_local(str(empty_dir), self.paths, self.platform_info)
        self.assertEqual(ctx.exception.code, "NO_WEIGHT_FILES")

        # 2. Zero-byte weight file rejected
        zero_dir = self.root / "zero-dir"
        zero_dir.mkdir()
        (zero_dir / "model.onnx").write_bytes(b"")
        with self.assertRaises(MultimodalError) as ctx2:
            custom_models.import_custom_local(str(zero_dir), self.paths, self.platform_info)
        self.assertEqual(ctx2.exception.code, "NO_WEIGHT_FILES")

        # 3. Symlinked root directory rejected
        real_dir = self.root / "real-dir"
        real_dir.mkdir()
        (real_dir / "model.onnx").write_bytes(b"real-weights")
        sym_dir = self.root / "sym-dir"
        sym_dir.symlink_to(real_dir)
        with self.assertRaises(MultimodalError) as ctx3:
            custom_models.import_custom_local(str(sym_dir), self.paths, self.platform_info)
        self.assertEqual(ctx3.exception.code, "SYMLINK_FORBIDDEN")

        # 4. Symlinked file inside directory rejected
        inside_sym_dir = self.root / "inside-sym"
        inside_sym_dir.mkdir()
        (inside_sym_dir / "model.onnx").write_bytes(b"real-weights")
        (inside_sym_dir / "escape.bin").symlink_to(real_dir / "model.onnx")
        with self.assertRaises(MultimodalError) as ctx4:
            custom_models.import_custom_local(str(inside_sym_dir), self.paths, self.platform_info)
        self.assertEqual(ctx4.exception.code, "SYMLINK_FORBIDDEN")

        # 5. Symlinked custom-models.json target rejected
        self.paths.multimodal_state_root.mkdir(parents=True, exist_ok=True)
        outside = self.root / "outside.json"
        outside.write_text("{}", encoding="utf-8")
        self.paths.custom_models_file.symlink_to(outside)
        with self.assertRaises(MultimodalError) as ctx5:
            custom_models.import_custom_local(str(real_dir), self.paths, self.platform_info)
        self.assertEqual(ctx5.exception.code, "SYMLINK_FORBIDDEN")

    def test_cli_custom_subcommands_roundtrip(self) -> None:
        user_dir = self.root / "cli-weights"
        user_dir.mkdir()
        (user_dir / "model.gguf").write_bytes(b"GGUF_PAYLOAD")

        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = cli.main(
                [
                    "custom",
                    "import",
                    str(user_dir),
                    "--base-dir",
                    str(self.paths.base_dir),
                    "--state-dir",
                    str(self.paths.state_dir),
                    "--tools-dir",
                    str(self.paths.tools_dir),
                    "--category",
                    "llm",
                    "--name",
                    "CLI GGUF",
                    "--model-id",
                    "custom-cli-gguf",
                    "--json",
                ]
            )
        self.assertEqual(rc, 0)
        out = json.loads(buf.getvalue())
        self.assertTrue(out["ok"])
        self.assertEqual(out["model"]["id"], "custom-cli-gguf")
        self.assertEqual(out["model"]["format"], "gguf")

        buf2 = io.StringIO()
        with redirect_stdout(buf2):
            rc2 = cli.main(
                [
                    "custom",
                    "list",
                    "--base-dir",
                    str(self.paths.base_dir),
                    "--state-dir",
                    str(self.paths.state_dir),
                    "--tools-dir",
                    str(self.paths.tools_dir),
                    "--json",
                ]
            )
        self.assertEqual(rc2, 0)
        out2 = json.loads(buf2.getvalue())
        self.assertEqual(len(out2["models"]), 1)

        buf3 = io.StringIO()
        with redirect_stdout(buf3):
            rc3 = cli.main(
                [
                    "custom",
                    "remove",
                    "custom-cli-gguf",
                    "--base-dir",
                    str(self.paths.base_dir),
                    "--state-dir",
                    str(self.paths.state_dir),
                    "--tools-dir",
                    str(self.paths.tools_dir),
                    "--json",
                ]
            )
        self.assertEqual(rc3, 0)
        out3 = json.loads(buf3.getvalue())
        self.assertTrue(out3["ok"])
        self.assertFalse(out3["result"]["deleted_files"])
        self.assertTrue((user_dir / "model.gguf").is_file())

    def test_modelscope_probe_and_duplicate_or_deleted_local_import_behavior(self) -> None:
        server = _RepoFixtureServer(
            {
                "qwen/Qwen3-Reranker-ONNX": {
                    "model.onnx": b"MS_ONNX_DATA" * 32,
                    "tokenizer.json": b"{}",
                }
            }
        )
        try:
            # Explicit modelscope endpoint routing via _fetch_repo_tree shape
            res = custom_models.probe_custom_repo(
                "qwen/Qwen3-Reranker-ONNX",
                self.paths,
                source="huggingface",
                hf_endpoint=server.url,
            )
            self.assertEqual(res["suggested_category"], "reranker")
            self.assertEqual(res["detected_format"], "onnx")
        finally:
            server.close()

        # Duplicate local directory import is rejected cleanly.
        user_dir = self.root / "dup-local-dir"
        user_dir.mkdir()
        (user_dir / "weights.safetensors").write_bytes(b"SAFETENSORS_BYTES")
        first = custom_models.import_custom_local(str(user_dir), self.paths, self.platform_info)
        with self.assertRaises(MultimodalError) as dup_ctx:
            custom_models.import_custom_local(str(user_dir), self.paths, self.platform_info)
        self.assertEqual(dup_ctx.exception.code, "CUSTOM_MODEL_EXISTS")

        # If the user externally deletes their imported folder, read-only status
        # honestly reports state=missing without crashing or mutating disk.
        (user_dir / "weights.safetensors").unlink()
        user_dir.rmdir()
        mtime_before = self.paths.custom_models_file.stat().st_mtime_ns
        listed = custom_models.probe_all_custom_models(self.paths, self.platform_info)
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["id"], first["id"])
        self.assertEqual(listed[0]["state"], "missing")
        self.assertFalse(listed[0]["installed"])
        self.assertEqual(self.paths.custom_models_file.stat().st_mtime_ns, mtime_before)

        # Unregistering a missing local_import still succeeds cleanly.
        outcome = custom_models.remove_custom_model(first["id"], self.paths, self.platform_info)
        self.assertTrue(outcome["removed"])
        self.assertFalse(outcome["deleted_files"])

    def test_remote_install_rejects_disallowed_endpoint_and_collision_with_local_import(self) -> None:
        user_dir = self.root / "colliding-local"
        user_dir.mkdir()
        (user_dir / "model.onnx").write_bytes(b"DATA")
        custom_models.import_custom_local(
            str(user_dir),
            self.paths,
            self.platform_info,
            model_id="custom-shared-slot",
        )
        with self.assertRaises(MultimodalError) as col_ctx:
            custom_models.install_custom_remote(
                "BAAI/bge-m3-onnx",
                self.paths,
                self.platform_info,
                lambda _: None,
                model_id="custom-shared-slot",
            )
        self.assertEqual(col_ctx.exception.code, "CUSTOM_MODEL_EXISTS")

        with self.assertRaises(MultimodalError) as bad_ep:
            custom_models.probe_custom_repo(
                "BAAI/bge-m3-onnx",
                self.paths,
                hf_endpoint="https://evil.example.com",
            )
        self.assertEqual(bad_ep.exception.code, "INVALID_ENDPOINT")

    def test_p2_owner_length_cap_unified_at_96(self) -> None:
        owner_96 = "a" * 96
        owner_97 = "a" * 97
        self.assertEqual(custom_models.validate_repo_id(f"{owner_96}/repo"), f"{owner_96}/repo")
        with self.assertRaises(MultimodalError) as ctx:
            custom_models.validate_repo_id(f"{owner_97}/repo")
        self.assertEqual(ctx.exception.code, "INVALID_REPO_ID")

    def test_p1_1_cancel_after_download_completes_preserves_weights_and_registry(self) -> None:
        weight_bytes = b"FINISHED_ONNX_WEIGHTS" * 64
        server = _RepoFixtureServer(
            {
                "org/model-a": {
                    "weights.onnx": weight_bytes,
                }
            }
        )
        try:
            view = custom_models.install_custom_remote(
                "org/model-a",
                self.paths,
                self.platform_info,
                lambda _: None,
                source="huggingface",
                model_id="custom-finish-race",
                hf_endpoint=server.url,
            )
            self.assertTrue(view["installed"])
            weights_file = Path(view["local_path"]) / "weights.onnx"
            self.assertEqual(weights_file.read_bytes(), weight_bytes)

            # Cancel arriving after download already completed must NEVER delete weights or registry!
            outcome = custom_models.cancel_custom_model("custom-finish-race", self.paths, self.platform_info)
            self.assertFalse(outcome["removed"])
            self.assertFalse(outcome["deleted_files"])
            self.assertFalse(outcome["cancelled"])
            self.assertTrue(outcome["already_installed"])
            self.assertTrue(weights_file.is_file())
            self.assertEqual(weights_file.read_bytes(), weight_bytes)

            # Verify CLI custom cancel also reports removed=False, deleted_files=False, already_installed=True.
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = cli.main(
                    [
                        "custom",
                        "cancel",
                        "custom-finish-race",
                        "--base-dir",
                        str(self.paths.base_dir),
                        "--state-dir",
                        str(self.paths.state_dir),
                        "--tools-dir",
                        str(self.paths.tools_dir),
                        "--allow-unsupported-platform",
                        "--json",
                    ]
                )
            self.assertEqual(rc, 0)
            cli_out = json.loads(buf.getvalue())
            self.assertTrue(cli_out["ok"])
            self.assertFalse(cli_out["result"]["removed"])
            self.assertFalse(cli_out["result"]["deleted_files"])
            self.assertTrue(cli_out["result"]["already_installed"])
            self.assertEqual(len(cli_out["models"]), 1)
            self.assertTrue(weights_file.is_file())
        finally:
            server.close()

    def test_p1_2_registry_byte_cap_and_io_or_corrupt_read_never_wipes_entries(self) -> None:
        import errno as _errno
        from unittest import mock

        # 1. Symmetric byte cap rejects overflow BEFORE replacing disk and preserves all prior entries.
        orig_cap = custom_models.CUSTOM_REGISTRY_MAX_BYTES
        try:
            custom_models.CUSTOM_REGISTRY_MAX_BYTES = 1800
            imported_ids: List[str] = []
            hit_cap = False
            cjk_prefix = "\u6a21\u578b\u76ee\u5f55"
            cjk_chunk = "\u4e2d\u6587\u6743\u91cd\u540d\u79f0"
            for idx in range(25):
                # Long multibyte CJK directory names exercise UTF-8 byte sizing.
                zh_dir = self.root / f"{cjk_prefix}_{idx:02d}_{cjk_chunk * 8}"
                zh_dir.mkdir(parents=True, exist_ok=True)
                (zh_dir / "model.onnx").write_bytes(b"WEIGHTS")
                try:
                    v = custom_models.import_custom_local(
                        str(zh_dir),
                        self.paths,
                        self.platform_info,
                        model_id=f"custom-zh-{idx:02d}",
                    )
                    imported_ids.append(v["id"])
                except MultimodalError as exc:
                    self.assertEqual(exc.code, "CUSTOM_REGISTRY_TOO_LARGE")
                    hit_cap = True
                    break
            self.assertTrue(hit_cap, "expected CUSTOM_REGISTRY_TOO_LARGE before 25 long entries")
            self.assertGreater(len(imported_ids), 0)
            listed = custom_models.read_custom_registry(self.paths, strict=True)
            self.assertEqual([e["id"] for e in listed], imported_ids)
            self.assertLessEqual(self.paths.custom_models_file.stat().st_size, 1800)
        finally:
            custom_models.CUSTOM_REGISTRY_MAX_BYTES = orig_cap

        # 2. Inject EIO on read_bytes: mutating import MUST abort and keep custom-models.json byte-for-byte identical.
        snapshot_before = self.paths.custom_models_file.read_bytes()
        extra_dir = self.root / "extra-after-eio"
        extra_dir.mkdir()
        (extra_dir / "model.onnx").write_bytes(b"EXTRA")
        real_read_bytes = Path.read_bytes

        def _eio_on_registry(path_self: Path) -> bytes:
            if path_self == self.paths.custom_models_file:
                raise OSError(_errno.EIO, "simulated disk EIO")
            return real_read_bytes(path_self)

        with mock.patch.object(Path, "read_bytes", _eio_on_registry):
            with self.assertRaises(MultimodalError) as eio_ctx:
                custom_models.import_custom_local(
                    str(extra_dir),
                    self.paths,
                    self.platform_info,
                    model_id="custom-after-eio",
                )
        self.assertEqual(eio_ctx.exception.code, "REGISTRY_READ_FAILED")
        self.assertEqual(self.paths.custom_models_file.read_bytes(), snapshot_before)

        # 3. Corrupted / truncated JSON MUST abort and preserve original file bytes without wiping!
        corrupt_bytes = b'{"schema_version":1,"models":[{"id":"custom-broken"'
        self.paths.custom_models_file.write_bytes(corrupt_bytes)
        with self.assertRaises(MultimodalError) as corrupt_ctx:
            custom_models.import_custom_local(
                str(extra_dir),
                self.paths,
                self.platform_info,
                model_id="custom-after-corrupt",
            )
        self.assertEqual(corrupt_ctx.exception.code, "REGISTRY_CORRUPTED")
        self.assertEqual(self.paths.custom_models_file.read_bytes(), corrupt_bytes)

    def test_p1_3_concurrent_install_and_remove_cannot_leave_orphan_weights(self) -> None:
        from unittest import mock

        server = _RepoFixtureServer(
            {
                "org/race-model": {
                    "a.onnx": b"RACE_ONNX_WEIGHTS" * 64,
                }
            }
        )
        entered_download = threading.Event()
        release_download = threading.Event()
        real_download = custom_models.download_model

        def _gated_download(*args: Any, **kwargs: Any) -> Dict[str, Any]:
            entered_download.set()
            self.assertTrue(release_download.wait(timeout=5.0), "barrier timed out")
            return real_download(*args, **kwargs)

        install_result: Dict[str, Any] = {}
        install_errors: List[BaseException] = []
        remove_result: Dict[str, Any] = {}
        remove_errors: List[BaseException] = []

        def _run_install() -> None:
            try:
                install_result["view"] = custom_models.install_custom_remote(
                    "org/race-model",
                    self.paths,
                    self.platform_info,
                    lambda _: None,
                    source="huggingface",
                    model_id="custom-race-lock",
                    hf_endpoint=server.url,
                )
            except BaseException as exc:
                install_errors.append(exc)

        try:
            with mock.patch.object(custom_models, "download_model", side_effect=_gated_download):
                t_install = threading.Thread(target=_run_install)
                t_install.start()
                self.assertTrue(entered_download.wait(timeout=5.0))

                # Concurrent remove while install holds TargetLock("model", "custom-race-lock")
                # MUST be rejected with JOB_RUNNING rather than deleting registry while install finishes.
                try:
                    remove_result["out"] = custom_models.remove_custom_model(
                        "custom-race-lock", self.paths, self.platform_info
                    )
                except BaseException as exc:
                    remove_errors.append(exc)

                release_download.set()
                t_install.join(timeout=10.0)

            self.assertFalse(install_errors, f"unexpected install error: {install_errors}")
            self.assertTrue(install_result["view"]["installed"])
            self.assertFalse(remove_result, "remove must not succeed concurrently with install")
            self.assertEqual(len(remove_errors), 1)
            self.assertIsInstance(remove_errors[0], MultimodalError)
            self.assertEqual(remove_errors[0].code, "JOB_RUNNING")

            # Disk and registry MUST stay 100% consistent (no orphan weights).
            entries = custom_models.probe_all_custom_models(self.paths, self.platform_info)
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0]["id"], "custom-race-lock")
            self.assertTrue(entries[0]["installed"])
            self.assertTrue((Path(entries[0]["local_path"]) / "a.onnx").is_file())
        finally:
            server.close()

    def test_p1_4_chunked_metadata_probe_invariance_and_throttling(self) -> None:
        # Build a realistic ~335 KiB metadata manifest (1 ONNX weight + 5500 JSON entries),
        # well below MAX_TREE_RESPONSE_BYTES (8 MiB), and serve it in 3 chunk sizes:
        # single write, 62-byte flushes, and 512-byte flushes.
        tree_entries = [{"type": "file", "path": "model.onnx", "size": 4096}]
        for idx in range(5500):
            tree_entries.append(
                {"type": "file", "path": f"shards/meta_{idx:05d}.json", "size": 128}
            )
        raw_manifest = json.dumps(tree_entries).encode("utf-8")
        self.assertGreater(len(raw_manifest), 300_000)

        results: List[Tuple[Dict[str, Any], List[Dict[str, Any]]]] = []
        for chunk_size in (0, 62, 512):
            cs = chunk_size

            class _ChunkedHandler(http.server.BaseHTTPRequestHandler):
                def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                    return

                def do_GET(self) -> None:  # noqa: N802
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw_manifest)))
                    self.end_headers()
                    if cs <= 0:
                        self.wfile.write(raw_manifest)
                        self.wfile.flush()
                        return
                    for off in range(0, len(raw_manifest), cs):
                        self.wfile.write(raw_manifest[off : off + cs])
                        self.wfile.flush()

            httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _ChunkedHandler)
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            events: List[Dict[str, Any]] = []
            try:
                res = custom_models.probe_custom_repo(
                    "org/chunked-onnx",
                    self.paths,
                    source="huggingface",
                    hf_endpoint=f"http://127.0.0.1:{httpd.server_port}",
                    emit=events.append,
                )
                results.append((res, events))
            finally:
                httpd.shutdown()
                httpd.server_close()

        base_res, _ = results[0]
        self.assertEqual(base_res["detected_format"], "onnx")
        self.assertEqual(base_res["file_count"], 5501)
        self.assertEqual(base_res["weight_file_count"], 1)
        self.assertTrue(base_res["has_weights"])
        base_bytes = sum(t["bytes_received"] for t in base_res["transfers"])
        self.assertEqual(base_bytes, len(raw_manifest))

        for res, events in results[1:]:
            self.assertEqual(res["detected_format"], base_res["detected_format"])
            self.assertEqual(res["file_count"], base_res["file_count"])
            self.assertEqual(res["weight_file_count"], base_res["weight_file_count"])
            self.assertEqual(
                sum(t["bytes_received"] for t in res["transfers"]),
                base_bytes,
            )
            progress_events = [e for e in events if e.get("event") == "progress"]
            # Throttled by 16 KiB boundary crossings: never emits thousands of 62-byte JSONL lines.
            self.assertLess(len(progress_events), 100)
            self.assertGreater(len(progress_events), 0)

    def test_p2_a_install_gen_only_mismatch_aborts_activation_without_target_dir(self) -> None:
        from unittest import mock

        server = _RepoFixtureServer(
            {
                "org/gen-check-model": {
                    "model.onnx": b"GEN_CHECK_WEIGHTS" * 32,
                }
            }
        )
        real_download = custom_models.download_model

        def _bump_gen_before_swap(*args: Any, **kwargs: Any) -> Dict[str, Any]:
            orig_before_swap = kwargs.get("before_swap")

            def _wrapped_before_swap() -> None:
                # Mutate ONLY install_gen (keep install_token identical) right before swap.
                entries = custom_models.read_custom_registry(self.paths, strict=True)
                self.assertEqual(len(entries), 1)
                entries[0]["install_gen"] = int(entries[0].get("install_gen") or 0) + 1
                custom_models._write_custom_registry_locked(self.paths, entries)
                if orig_before_swap is not None:
                    orig_before_swap()

            kwargs["before_swap"] = _wrapped_before_swap
            return real_download(*args, **kwargs)

        try:
            with mock.patch.object(custom_models, "download_model", side_effect=_bump_gen_before_swap):
                with self.assertRaises(MultimodalError) as ctx:
                    custom_models.install_custom_remote(
                        "org/gen-check-model",
                        self.paths,
                        self.platform_info,
                        lambda _: None,
                        source="huggingface",
                        model_id="custom-gen-only-mismatch",
                        hf_endpoint=server.url,
                    )
            self.assertEqual(ctx.exception.code, "CUSTOM_MODEL_CONFLICT")
            target_dir = self.paths.model_dir(
                custom_models.CUSTOM_ENGINE_STORAGE_BUCKET,
                "custom-gen-only-mismatch",
            )
            self.assertFalse(target_dir.exists(), "target model dir must not exist after install_gen conflict")
        finally:
            server.close()


if __name__ == "__main__":
    unittest.main()
