"""Fetch the pinned Kit modules and runtime data for native Computer tests."""

import compileall
import hashlib
import io
import json
import os
import pathlib
import re
import shutil
import sys
import tarfile
import tempfile
import threading
import time
import urllib.request
import uuid


def unpack(source, archive, destination):
    if (
        len(archive) != source["bytes"]
        or hashlib.sha256(archive).hexdigest() != source["sha256"]
    ):
        raise ValueError("LocalModels test Kit archive does not match the Desktop pin")
    package = pathlib.PurePosixPath("package/modules/localmodels")
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as kit:
        for entry in kit:
            path = pathlib.PurePosixPath(entry.name)
            if not entry.isfile() or not path.is_relative_to(package):
                continue
            relative = path.relative_to(package)
            if not all(part.isidentifier() for part in relative.parent.parts):
                continue
            # The server imports subpackages and reads catalog data and chat
            # templates relative to its modules when computing library status.
            if not (
                (relative.suffix == ".py" and relative.stem.isidentifier())
                or re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*\.(json|jinja)", relative.name)
            ):
                continue
            target = destination / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            with kit.extractfile(entry) as data:
                target.write_bytes(data.read())


def _is_ready_root(root):
    pkg_dir = root / "localmodels"
    if not pkg_dir.is_dir():
        return False
    try:
        return any(entry.name != "__pycache__" for entry in pkg_dir.iterdir())
    except OSError:
        return False


def ensure_bytecode(root):
    # Precompile bytecode for the current Python interpreter so tests that run
    # localmodels with PYTHONDONTWRITEBYTECODE=1 do not re-parse every module
    # from source on each subprocess launch. Write the completion marker
    # atomically after a clean compileall run so partial runs are retried and
    # published caches are never rewritten while other test binaries read.
    cache_tag = sys.implementation.cache_tag
    if not cache_tag:
        return
    pkg_dir = root / "localmodels"
    cache_dir = pkg_dir / "__pycache__"
    marker = cache_dir / f".bytecode-ready.{cache_tag}"
    if marker.is_file():
        return
    compiled = False
    for attempt in range(3):
        if marker.is_file():
            return
        try:
            compiled = bool(compileall.compile_dir(str(pkg_dir), quiet=2))
        except OSError:
            compiled = False
        if compiled:
            break
        if marker.is_file():
            return
        if attempt < 2:
            time.sleep(0.05 * (attempt + 1))
    if not compiled or marker.is_file():
        return
    cache_dir.mkdir(parents=True, exist_ok=True)
    tmp_marker = cache_dir / (
        f".bytecode-ready.{cache_tag}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex}"
    )
    published = False
    try:
        tmp_marker.write_bytes(b"ok\n")
        os.replace(tmp_marker, marker)
        published = True
    except OSError:
        if marker.is_file():
            return
        raise
    finally:
        if not published:
            try:
                tmp_marker.unlink(missing_ok=True)
            except OSError:
                pass


def prepare(source, cache):
    # Keep complete runtimes separate from flat module caches for the same pin.
    cache = pathlib.Path(cache)
    cache.mkdir(parents=True, exist_ok=True)
    root = cache / ("runtime-" + source["sha256"])
    if _is_ready_root(root):
        ensure_bytecode(root)
        return root
    last_error = None
    for url in [source["url"], *source.get("mirrors", [])]:
        try:
            with urllib.request.urlopen(url, timeout=45) as response:
                archive = response.read(source["bytes"] + 1)
            temp = pathlib.Path(tempfile.mkdtemp(dir=cache, prefix=".prepare-staging-"))
            staging = temp / "modules"
            try:
                package = staging / "localmodels"
                package.mkdir(parents=True)
                unpack(source, archive, package)
                ensure_bytecode(staging)
                try:
                    staging.rename(root)
                except OSError:
                    shutil.rmtree(staging, ignore_errors=True)
                    if _is_ready_root(root):
                        ensure_bytecode(root)
                        return root
                    raise
                return root
            except Exception:
                shutil.rmtree(staging, ignore_errors=True)
                raise
            finally:
                shutil.rmtree(temp, ignore_errors=True)
        except (OSError, ValueError, tarfile.TarError) as error:
            last_error = error
    raise RuntimeError("Cannot fetch the pinned LocalModels test Kit") from last_error


def main():
    target = {"win32": "win32-x64", "darwin": "darwin-arm64"}.get(sys.platform, "linux-x64")
    distribution = (
        pathlib.Path(__file__).resolve().parents[4] / "desktop" / "distribution"
    )
    source = json.loads((distribution / f"{target}.json").read_text(encoding="utf-8"))[
        "localmodelsTool"
    ]
    print(prepare(source, pathlib.Path(sys.argv[1])))


if __name__ == "__main__":
    main()
