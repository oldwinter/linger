package kitfixture

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const prepareConcurrencyTestScript = `
import compileall
import concurrent.futures
import hashlib
import io
import os
import pathlib
import sys
import tarfile
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, sys.argv[1])
import prepare


def build_archive():
    buf = io.BytesIO()
    files = {
        "package/modules/localmodels/__init__.py": b"VERSION = 'test'\n",
        "package/modules/localmodels/inference.py": b"def ping():\n    return 'ok'\n",
        "package/modules/localmodels/catalog.json": b'{"models": []}\n',
    }
    with tarfile.open(fileobj=buf, mode="w:gz") as archive:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    payload = buf.getvalue()
    return payload, hashlib.sha256(payload).hexdigest()


class PrepareConcurrencyTests(unittest.TestCase):
    def test_twenty_concurrent_prepare_callers_all_succeed(self):
        payload, digest = build_archive()
        with tempfile.TemporaryDirectory() as td:
            td_path = pathlib.Path(td)
            archive_path = td_path / "kit.tar.gz"
            archive_path.write_bytes(payload)
            cache = td_path / "cache"
            cache.mkdir()
            source = {
                "url": archive_path.as_uri(),
                "bytes": len(payload),
                "sha256": digest,
            }
            barrier = threading.Barrier(20)

            def call_prepare():
                barrier.wait(timeout=10)
                return prepare.prepare(source, cache)

            with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
                results = [fut.result() for fut in [pool.submit(call_prepare) for _ in range(20)]]

            expected = cache / ("runtime-" + digest)
            self.assertEqual(len(results), 20)
            for root in results:
                self.assertEqual(root, expected)
            self.assertTrue((expected / "localmodels" / "inference.py").is_file())
            cache_tag = sys.implementation.cache_tag
            if cache_tag:
                marker = expected / "localmodels" / "__pycache__" / f".bytecode-ready.{cache_tag}"
                self.assertTrue(marker.is_file())
                leftovers = [
                    p.name
                    for p in (expected / "localmodels" / "__pycache__").iterdir()
                    if p.name.startswith(".bytecode-ready.") and p.name != marker.name
                ]
                self.assertEqual(leftovers, [])
            staging_leftovers = [p.name for p in cache.iterdir() if p.name != expected.name]
            self.assertEqual(staging_leftovers, [])

    def test_prepare_reraises_when_rename_fails_and_root_not_ready(self):
        payload, digest = build_archive()
        with tempfile.TemporaryDirectory() as td:
            td_path = pathlib.Path(td)
            archive_path = td_path / "kit.tar.gz"
            archive_path.write_bytes(payload)
            cache = td_path / "cache"
            cache.mkdir()
            # Pre-create an empty directory that is not a valid published Kit.
            empty_root = cache / ("runtime-" + digest)
            empty_root.mkdir()
            source = {
                "url": archive_path.as_uri(),
                "bytes": len(payload),
                "sha256": digest,
            }
            with mock.patch.object(pathlib.Path, "rename", side_effect=PermissionError("locked")):
                with self.assertRaises(RuntimeError):
                    prepare.prepare(source, cache)
            staging_leftovers = [p.name for p in cache.iterdir() if p.name != empty_root.name]
            self.assertEqual(staging_leftovers, [])

    def test_prepare_cleans_staging_on_unpack_failure(self):
        payload, _ = build_archive()
        with tempfile.TemporaryDirectory() as td:
            td_path = pathlib.Path(td)
            archive_path = td_path / "kit.tar.gz"
            archive_path.write_bytes(payload)
            cache = td_path / "cache"
            cache.mkdir()
            source = {
                "url": archive_path.as_uri(),
                "bytes": len(payload),
                "sha256": "0" * 64,
            }
            with self.assertRaises(RuntimeError):
                prepare.prepare(source, cache)
            self.assertEqual(list(cache.iterdir()), [])

    def test_concurrent_ensure_bytecode_and_simulated_replace_permission_error(self):
        cache_tag = sys.implementation.cache_tag
        if not cache_tag:
            self.skipTest("interpreter has no cache_tag")
        payload, digest = build_archive()
        with tempfile.TemporaryDirectory() as td:
            td_path = pathlib.Path(td)
            root = td_path / "runtime"
            pkg = root / "localmodels"
            pkg.mkdir(parents=True)
            prepare.unpack({"bytes": len(payload), "sha256": digest}, payload, pkg)

            barrier = threading.Barrier(20)

            def call_ensure():
                barrier.wait(timeout=10)
                prepare.ensure_bytecode(root)

            with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
                for fut in [pool.submit(call_ensure) for _ in range(20)]:
                    fut.result()

            cache_dir = pkg / "__pycache__"
            marker = cache_dir / f".bytecode-ready.{cache_tag}"
            self.assertTrue(marker.is_file())
            leftovers = [
                p.name
                for p in cache_dir.iterdir()
                if p.name.startswith(".bytecode-ready.") and p.name != marker.name
            ]
            self.assertEqual(leftovers, [])

            # Simulate Windows PermissionError on os.replace after a racing
            # caller already published the marker.
            marker.unlink()

            def racing_replace(src, dst):
                pathlib.Path(dst).write_bytes(b"ok\n")
                raise PermissionError("simulated Windows concurrent replace lock")

            with mock.patch.object(os, "replace", side_effect=racing_replace):
                prepare.ensure_bytecode(root)

            self.assertTrue(marker.is_file())
            leftovers = [
                p.name
                for p in cache_dir.iterdir()
                if p.name.startswith(".bytecode-ready.") and p.name != marker.name
            ]
            self.assertEqual(leftovers, [])

            # When os.replace fails and no marker exists, the error must
            # propagate and temp files must still be cleaned up.
            marker.unlink()
            with mock.patch.object(os, "replace", side_effect=PermissionError("denied")):
                with self.assertRaises(PermissionError):
                    prepare.ensure_bytecode(root)
            self.assertFalse(marker.exists())
            leftovers = [
                p.name
                for p in cache_dir.iterdir()
                if p.name.startswith(".bytecode-ready.")
            ]
            self.assertEqual(leftovers, [])

    def test_ensure_bytecode_tolerates_transient_compile_contention(self):
        cache_tag = sys.implementation.cache_tag
        if not cache_tag:
            self.skipTest("interpreter has no cache_tag")
        payload, digest = build_archive()
        with tempfile.TemporaryDirectory() as td:
            td_path = pathlib.Path(td)
            root = td_path / "runtime"
            pkg = root / "localmodels"
            pkg.mkdir(parents=True)
            prepare.unpack({"bytes": len(payload), "sha256": digest}, payload, pkg)

            cache_dir = pkg / "__pycache__"
            marker = cache_dir / f".bytecode-ready.{cache_tag}"

            # Persistent compile failure must not crash the caller and must not
            # write a false completion marker.
            with mock.patch.object(compileall, "compile_dir", side_effect=PermissionError("pyc locked")):
                prepare.ensure_bytecode(root)
            self.assertFalse(marker.exists())

            # A transient PermissionError followed by a clean compile succeeds
            # and writes the marker.
            real_compile_dir = compileall.compile_dir
            calls = {"count": 0}

            def flaky_compile_dir(*args, **kwargs):
                calls["count"] += 1
                if calls["count"] == 1:
                    raise PermissionError("transient pyc rename contention")
                return real_compile_dir(*args, **kwargs)

            with mock.patch.object(compileall, "compile_dir", side_effect=flaky_compile_dir):
                prepare.ensure_bytecode(root)
            self.assertEqual(calls["count"], 2)
            self.assertTrue(marker.is_file())


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(PrepareConcurrencyTests)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if result.wasSuccessful() else 1)
`

func TestPrepareConcurrencyAndBytecodeIdempotency(t *testing.T) {
	t.Parallel()
	python := Python(t)
	scriptPath := filepath.Join(t.TempDir(), "test_prepare_concurrency.py")
	if err := os.WriteFile(scriptPath, []byte(prepareConcurrencyTestScript), 0o600); err != nil {
		t.Fatalf("write test script: %v", err)
	}
	cmd := exec.CommandContext(t.Context(), python, "-I", "-B", scriptPath, kitfixtureDir())
	process.HideWindow(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("prepare.py concurrency suite failed: %v\n%s", err, string(out))
	}
}
