#!/usr/bin/env python3
"""Builds Linger-<version>-linux-x64.tar.gz.

Inputs: the desktop bundle from `node build.mjs` (dist/, which includes the
teamhub CLI and, built with LINGER_DESKTOP_DAEMON_TARGETS=linux-x64, the Go
daemon) and the official Electron zip for linux-x64.

    python3 packaging/linux/package.py [--out DIR]

The archive holds one folder, Linger-<version>-linux-x64/, with the
`linger` executable at the top; it runs from wherever it is unpacked. The Go
daemon goes to resources/computer/ and the browser and computer-control tools
it loads to resources/cli/ and resources/runtime/ (../computer_tools.py); the
finished archive is checked for them. With a bundled source package (the
minimal source skeleton in release packages), the TeamHub binaries and the
Native runtime build.mjs built from the full source archive must be there and
match their manifests and that package (../native_bundle.py). The bundled
runtime and PostgreSQL require glibc 2.35 or newer (Ubuntu 22.04, Debian 12).
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import shutil
import sys
import tempfile
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
DESKTOP = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.dirname(HERE))
from archive import sha256, tar_gz, tar_zst  # noqa: E402
import computer_tools  # noqa: E402
from native_bundle import (  # noqa: E402
    check_runtime,
    check_seed_manifest,
    check_teamhub,
    flatten_staged_native,
)

TARGET = "linux-x64"
DAEMON = os.path.join(DESKTOP, "dist", "computer", TARGET, "linger-computer-daemon")
# The app speaks English and Chinese; Chromium falls back to en-US.
KEPT_LOCALES = {"en-US.pak", "zh-CN.pak"}


def electron_zip(version, cache):
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(cache, f"electron-v{version}-{TARGET}.zip")
    if not os.path.exists(path):
        mirror = os.environ.get("ELECTRON_MIRROR", "https://github.com/electron/electron/releases/download/")
        url = f"{mirror}v{version}/electron-v{version}-{TARGET}.zip"
        print(f"downloading {url}")
        with urllib.request.urlopen(url) as response, open(path + ".part", "wb") as out:
            shutil.copyfileobj(response, out)
        os.rename(path + ".part", path)
    return path


def stage_app(version, electron_version, root, cache):
    with zipfile.ZipFile(electron_zip(electron_version, cache)) as archive:
        for info in archive.infolist():
            path = archive.extract(info, root)
            mode = info.external_attr >> 16
            if mode:
                os.chmod(path, mode & 0o7777)
    resources = os.path.join(root, "resources")
    # Electron treats an app with default_app.asar as unpackaged.
    default_app = os.path.join(resources, "default_app.asar")
    if os.path.exists(default_app):
        os.remove(default_app)
    for name in ("LICENSES.chromium.html", "version"):
        path = os.path.join(root, name)
        if os.path.exists(path):
            os.remove(path)
    locales = os.path.join(root, "locales")
    for name in os.listdir(locales):
        if name not in KEPT_LOCALES:
            os.remove(os.path.join(locales, name))

    app_dir = os.path.join(resources, "app")
    shutil.copytree(
        os.path.join(DESKTOP, "dist"),
        os.path.join(app_dir, "dist"),
        ignore=shutil.ignore_patterns(
            "*.map",
            "computer",
            "computer-tools",
            "optional-packs",
            "optional-packs-staging",
        ),
        symlinks=True,
    )
    flatten_staged_native(os.path.join(app_dir, "dist", "installer"), TARGET)
    with open(os.path.join(app_dir, "package.json"), "w") as out:
        json.dump({"name": "lingerx-desktop", "productName": "LingerX", "version": version,
                   "type": "module", "main": "dist/main/index.mjs"}, out, indent=2)
    computer = os.path.join(resources, "computer")
    os.makedirs(computer)
    shutil.copy2(DAEMON, computer)
    computer_tools.copy(resources, TARGET)
    shutil.copy2(os.path.join(DESKTOP, "resources", "icon.png"), resources)
    os.rename(os.path.join(root, "electron"), os.path.join(root, "lingerx"))


def emit_archives(workdir, name, out_dir, archive_format="both"):
    """Writes .tar.zst (solid) and/or legacy .tar.gz archives and verifies each."""
    targets = []
    if archive_format in ("both", "zst"):
        targets.append(("tar.zst", tar_zst))
    if archive_format in ("both", "gz"):
        targets.append(("tar.gz", tar_gz))
    if not targets:
        sys.exit(f"Unsupported --archive-format: {archive_format}")

    def build_one(extension, packer):
        output = os.path.join(out_dir, f"{name}.{extension}")
        packer(workdir, name, output, root_owner=True)
        computer_tools.check_archive(output, f"{name}/resources/", TARGET)
        print(f"{output} {os.path.getsize(output)} sha256={sha256(output)}", flush=True)
        return output

    if len(targets) == 1:
        return [build_one(*targets[0])]
    with ThreadPoolExecutor(max_workers=len(targets)) as pool:
        futures = [pool.submit(build_one, ext, packer) for ext, packer in targets]
        return [future.result() for future in futures]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=os.path.join(DESKTOP, "out"))
    parser.add_argument("--cache", default=os.path.expanduser("~/.cache/linger-desktop"))
    parser.add_argument("--archive-format", choices=["both", "zst", "gz"], default="both",
                        help="output archive format (default: both .tar.zst and legacy .tar.gz)")
    parser.add_argument("--profile", choices=["slim", "offline-full"],
                        default=(os.environ.get("LINGER_PACKAGE_PROFILE", "").strip() or "offline-full"),
                        help="Wave 2B package profile (slim or offline-full)")
    args = parser.parse_args()
    with open(os.path.join(DESKTOP, "package.json")) as source:
        package = json.load(source)
    version = package["version"]
    electron_version = package["devDependencies"]["electron"].lstrip("^~")
    if not os.path.exists(DAEMON):
        sys.exit(f"dist/ is missing the daemon for {TARGET}; run "
                 f"`LINGER_DESKTOP_DAEMON_TARGETS={TARGET} node build.mjs` first")
    check_teamhub(TARGET)
    check_runtime(TARGET)
    check_seed_manifest(TARGET)
    os.makedirs(args.out, exist_ok=True)
    name = f"LingerX-{version}-{TARGET}"
    workdir = tempfile.mkdtemp(prefix="linger-linux-")
    try:
        root = os.path.join(workdir, name)
        stage_app(version, electron_version, root, args.cache)
        emit_archives(workdir, name, args.out, archive_format=args.archive_format)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    main()
