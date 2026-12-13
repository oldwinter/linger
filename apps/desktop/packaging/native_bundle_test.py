import hashlib
import io
import json
import os
import tarfile
import tempfile
import unittest

import archive
import native_bundle


class NativeBundleV2SeedTest(unittest.TestCase):
    def _write_seed(self, seed_dir, target="darwin-arm64", tamper=False, bad_path=False):
        bundles = {}
        for mod in native_bundle.V2_SEED_MODULES:
            filename = f"{mod}-111111111111.tar.zst"
            full = os.path.join(seed_dir, filename)
            data = f"payload-{mod}".encode("utf-8")
            with open(full, "wb") as f:
                f.write(data)
            digest = hashlib.sha256(data).hexdigest()
            if tamper and mod == "web":
                digest = "0" * 64
            bundles[mod] = {
                "artifactId": f"{mod}-111111111111",
                "file": "../escape.tar.zst" if (bad_path and mod == "web") else filename,
                "sha256": digest,
                "bytes": len(data),
            }
        manifest = {
            "schema": 1,
            "appVersion": "0.2.0",
            "target": target,
            "bundles": bundles,
        }
        with open(os.path.join(seed_dir, "seed-manifest.json"), "w") as f:
            json.dump(manifest, f)

    def test_valid_seed_manifest_passes_without_source_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._write_seed(tmp)
            result = native_bundle.check_seed_manifest("darwin-arm64", seed_dir=tmp)
            self.assertEqual(result["appVersion"], "0.2.0")

    def test_tampered_bundle_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._write_seed(tmp, tamper=True)
            with self.assertRaises(SystemExit):
                native_bundle.check_seed_manifest("darwin-arm64", seed_dir=tmp)

    def test_path_escape_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._write_seed(tmp, bad_path=True)
            with self.assertRaises(SystemExit):
                native_bundle.check_seed_manifest("darwin-arm64", seed_dir=tmp)

    def test_wrong_target_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            self._write_seed(tmp, target="win32-x64")
            with self.assertRaises(SystemExit):
                native_bundle.check_seed_manifest("darwin-arm64", seed_dir=tmp)

    def test_shell_baseline_seed_manifest_passes_without_archives(self):
        with tempfile.TemporaryDirectory() as tmp:
            manifest = {
                "schema": 1,
                "mode": "shell-baseline",
                "appVersion": "0.1.11-v2test.0",
                "channel": "stable",
                "compat": {
                    "minShellVersion": "0.1.11-v2test.0",
                    "minNativeDepsHash": "sha256:" + "a" * 64,
                    "runnerGatewayProtocol": 1,
                    "dbSchemaEpoch": 1,
                    "rollbackSafe": True,
                },
                "infra": {
                    "node": "bundled",
                    "postgres": "bundled",
                    "voiceTools": "bundled",
                    "nodeDeps": "infra/node-deps/nd-" + "a" * 16,
                },
                "bundles": {
                    mod: {"artifactId": "shell-baseline", "inputHash": "b" * 64}
                    for mod in native_bundle.V2_SEED_MODULES
                },
            }
            with open(os.path.join(tmp, "seed-manifest.json"), "w") as f:
                json.dump(manifest, f)
            result = native_bundle.check_seed_manifest("linux-x64", seed_dir=tmp)
            self.assertEqual(result["mode"], "shell-baseline")
            self.assertEqual(result["appVersion"], "0.1.11-v2test.0")


class NativeBundleFlattenTest(unittest.TestCase):
    @staticmethod
    def _write_tgz(path, entries):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with tarfile.open(path, "w:gz") as tf:
            for name, body, mode in entries:
                info = tarfile.TarInfo(name)
                info.size = len(body)
                info.mode = mode
                tf.addfile(info, io.BytesIO(body))
        return os.path.getsize(path), archive.sha256(path)

    def test_flatten_staged_native_unpacks_runtime_postgres_and_voice_tools(self):
        with tempfile.TemporaryDirectory() as tmp:
            installer_dir = os.path.join(tmp, "installer")
            native_dir = os.path.join(installer_dir, "native")
            target = "linux-x64"

            # 1. Build a runtime-linux-x64/runtime.tar.zst archive layout.
            rt_stage = os.path.join(tmp, "rt-stage")
            rt_root = os.path.join(rt_stage, "runtime")
            os.makedirs(os.path.join(rt_root, "web", "dist"), exist_ok=True)
            web_body = b"<html>ok</html>\n"
            web_path = os.path.join(rt_root, "web", "dist", "index.html")
            with open(web_path, "wb") as out:
                out.write(web_body)
            files_json = {
                "schema": 1,
                "target": target,
                "sourceCommit": "a" * 40,
                "sourceArchiveSha256": "b" * 64,
                "files": {
                    "web/dist/index.html": {
                        "bytes": len(web_body),
                        "sha256": hashlib.sha256(web_body).hexdigest(),
                    }
                },
            }
            with open(os.path.join(rt_root, "files.json"), "w", encoding="utf-8") as out:
                json.dump(files_json, out)
            rt_dir = os.path.join(native_dir, f"runtime-{target}")
            os.makedirs(rt_dir, exist_ok=True)
            rt_zst = os.path.join(rt_dir, "runtime.tar.zst")
            archive.tar_zst(rt_stage, "runtime", rt_zst)
            with open(os.path.join(rt_dir, "manifest.json"), "w", encoding="utf-8") as out:
                json.dump(
                    {
                        "schema": 1,
                        "target": target,
                        "sourceCommit": "a" * 40,
                        "sourceArchiveSha256": "b" * 64,
                        "layout": "archive",
                        "archive": {
                            "file": "runtime.tar.zst",
                            "sha256": archive.sha256(rt_zst),
                            "bytes": os.path.getsize(rt_zst),
                        },
                        "node": {
                            "version": "26.5.0",
                            "shared": True,
                            "binary": "runtime/bin/node",
                            "sha256": "c" * 64,
                            "bytes": 100,
                        },
                    },
                    out,
                )

            # 2. Build postgres and voice-tools nested .tar.gz archives.
            pg_rel = "native/postgres-17.10-pgvector-0.8.6-linux-x64.tar.gz"
            pg_bytes, pg_sha = self._write_tgz(
                os.path.join(installer_dir, pg_rel),
                [
                    ("./bin/postgres", b"\x7fELFpg", 0o755),
                    ("./share/._ignore", b"appledouble", 0o644),
                    ("./share/pg.conf", b"max_connections=100\n", 0o644),
                ],
            )
            vt_rel = "native/voice-tools-livekit-1.13.6-ffmpeg-8.1.2-linux-x64.tar.gz"
            vt_bytes, vt_sha = self._write_tgz(
                os.path.join(installer_dir, vt_rel),
                [
                    ("./bin/livekit-server", b"\x7fELFlk", 0o755),
                    ("./bin/ffmpeg", b"\x7fELFff", 0o755),
                ],
            )
            dist_path = os.path.join(installer_dir, "distribution.json")
            with open(dist_path, "w", encoding="utf-8") as out:
                json.dump(
                    {
                        "platform": "linux",
                        "arch": "x64",
                        "nativeSources": [
                            {
                                "target": target,
                                "file": pg_rel,
                                "sha256": pg_sha,
                                "bytes": pg_bytes,
                                "postgresVersion": "17.10",
                                "pgvectorVersion": "0.8.6",
                            }
                        ],
                        "voiceTools": [
                            {
                                "target": target,
                                "file": vt_rel,
                                "sha256": vt_sha,
                                "bytes": vt_bytes,
                                "livekitVersion": "1.13.6",
                                "ffmpegVersion": "8.1.2",
                            }
                        ],
                    },
                    out,
                )

            result = native_bundle.flatten_staged_native(installer_dir, target)
            self.assertTrue(result["runtime_flattened"])
            self.assertEqual(result["directories"], ["native/postgres", "native/voice-tools"])

            # Runtime was converted to directory layout and archive deleted.
            self.assertFalse(os.path.exists(rt_zst))
            self.assertTrue(os.path.isfile(os.path.join(rt_dir, "runtime", "web", "dist", "index.html")))
            with open(os.path.join(rt_dir, "manifest.json"), encoding="utf-8") as source:
                rt_manifest = json.load(source)
            self.assertEqual(rt_manifest["layout"], "directory")
            self.assertNotIn("archive", rt_manifest)
            self.assertEqual(rt_manifest["directory"]["file"], "runtime/files.json")

            # Postgres and voice-tools archives were flattened and removed.
            self.assertFalse(os.path.exists(os.path.join(installer_dir, pg_rel)))
            self.assertFalse(os.path.exists(os.path.join(installer_dir, vt_rel)))
            self.assertTrue(os.path.isfile(os.path.join(native_dir, "postgres", "bin", "postgres")))
            self.assertFalse(os.path.exists(os.path.join(native_dir, "postgres", "share", "._ignore")))
            self.assertTrue(os.path.isfile(os.path.join(native_dir, "voice-tools", "bin", "ffmpeg")))

            with open(dist_path, encoding="utf-8") as source:
                dist = json.load(source)
            pg_entry = dist["nativeSources"][0]
            self.assertNotIn("file", pg_entry)
            self.assertEqual(pg_entry["directory"], "native/postgres")
            self.assertEqual(pg_entry["manifestFile"], "native/postgres/.linger-bundle.json")
            self.assertEqual(pg_entry["sha256"], pg_sha)
            pg_manifest_path = os.path.join(installer_dir, pg_entry["manifestFile"])
            self.assertEqual(pg_entry["manifestSha256"], archive.sha256(pg_manifest_path))
            self.assertEqual(pg_entry["manifestBytes"], os.path.getsize(pg_manifest_path))
            with open(pg_manifest_path, encoding="utf-8") as source:
                pg_bundle = json.load(source)
            self.assertEqual(pg_bundle["archiveSha256"], pg_sha)
            self.assertEqual(pg_bundle["versions"], {"postgresVersion": "17.10", "pgvectorVersion": "0.8.6"})
            self.assertIn("bin/postgres", pg_bundle["files"])
            self.assertNotIn("share/._ignore", pg_bundle["files"])

    def test_refresh_updates_resigned_machos_in_flattened_postgres_and_voice_tools(self):
        with tempfile.TemporaryDirectory() as tmp:
            installer_dir = os.path.join(tmp, "installer")
            native_dir = os.path.join(installer_dir, "native")
            target = "darwin-arm64"
            macho_v1 = b"\xcf\xfa\xed\xfe" + b"unsigned-payload"
            macho_v2 = b"\xcf\xfa\xed\xfe" + b"signed-payload-longer"
            pg_rel = "native/postgres-17.10-pgvector-0.8.6-darwin-arm64.tar.gz"
            pg_bytes, pg_sha = self._write_tgz(
                os.path.join(installer_dir, pg_rel),
                [
                    ("./bin/postgres", macho_v1, 0o755),
                    ("./share/README.txt", b"static-text", 0o644),
                ],
            )
            dist_path = os.path.join(installer_dir, "distribution.json")
            with open(dist_path, "w", encoding="utf-8") as out:
                json.dump(
                    {
                        "platform": "darwin",
                        "arch": "arm64",
                        "nativeSources": [
                            {
                                "target": target,
                                "file": pg_rel,
                                "sha256": pg_sha,
                                "bytes": pg_bytes,
                                "postgresVersion": "17.10",
                                "pgvectorVersion": "0.8.6",
                            }
                        ],
                    },
                    out,
                )

            native_bundle.flatten_staged_native(installer_dir, target)
            # Simulate rcodesign rewriting Mach-O bytes inside flattened native/postgres/.
            pg_bin = os.path.join(native_dir, "postgres", "bin", "postgres")
            with open(pg_bin, "wb") as out:
                out.write(macho_v2)

            native_bundle.refresh(native_dir, target)

            with open(dist_path, encoding="utf-8") as source:
                dist = json.load(source)
            entry = dist["nativeSources"][0]
            manifest_path = os.path.join(installer_dir, entry["manifestFile"])
            self.assertEqual(entry["manifestSha256"], archive.sha256(manifest_path))
            self.assertEqual(entry["manifestBytes"], os.path.getsize(manifest_path))
            with open(manifest_path, encoding="utf-8") as source:
                bundle = json.load(source)
            self.assertEqual(bundle["files"]["bin/postgres"]["bytes"], len(macho_v2))
            self.assertEqual(
                bundle["files"]["bin/postgres"]["sha256"],
                hashlib.sha256(macho_v2).hexdigest(),
            )


if __name__ == "__main__":
    unittest.main()
