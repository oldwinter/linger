"""Fetch the pinned Kit modules and runtime data for native Computer tests."""

import compileall
import hashlib
import io
import json
import os
import pathlib
import re
import sys
import tarfile
import tempfile
import urllib.request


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


def ensure_bytecode(root):
    # Precompile bytecode for the current Python interpreter so tests that run
    # localmodels with PYTHONDONTWRITEBYTECODE=1 do not re-parse every module
    # from source on each subprocess launch. Write the completion marker
    # atomically after compileall finishes so partial runs are retried and
    # published caches are never rewritten while other test binaries read.
    cache_tag = sys.implementation.cache_tag
    if not cache_tag:
        return
    pkg_dir = root / "localmodels"
    cache_dir = pkg_dir / "__pycache__"
    marker = cache_dir / f".bytecode-ready.{cache_tag}"
    if marker.is_file():
        return
    compileall.compile_dir(str(pkg_dir), quiet=1)
    cache_dir.mkdir(parents=True, exist_ok=True)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", dir=cache_dir, prefix=".bytecode-ready.", delete=False
        ) as tmp:
            tmp.write(b"ok\n")
            tmp_path = tmp.name
        os.replace(tmp_path, marker)
        tmp_path = None
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def prepare(source, cache):
    # Keep complete runtimes separate from flat module caches for the same pin.
    root = cache / ("runtime-" + source["sha256"])
    if root.is_dir():
        ensure_bytecode(root)
        return root
    for url in [source["url"], *source.get("mirrors", [])]:
        try:
            with urllib.request.urlopen(url, timeout=45) as response:
                archive = response.read(source["bytes"] + 1)
            with tempfile.TemporaryDirectory(dir=cache) as temp:
                staging = pathlib.Path(temp) / "modules"
                package = staging / "localmodels"
                package.mkdir(parents=True)
                unpack(source, archive, package)
                ensure_bytecode(staging)
                staging.rename(root)
            return root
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
