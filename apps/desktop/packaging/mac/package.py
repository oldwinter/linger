#!/usr/bin/env python3
"""Builds Linger-<version>-<arch>.dmg for Apple silicon and Intel on Linux.

Inputs: the desktop bundle from `node build.mjs` (dist/, which includes the
teamhub CLI and, built with LINGER_DESKTOP_DAEMON_TARGETS=darwin-arm64,darwin-x64,
the Go daemon for each arch) and the official Electron zip for each arch.
Tools: the `dmgtool` image from ./Dockerfile (hfsplus, dmg, ImageMagick) and
rcodesign for the signature Apple silicon requires.

    python3 packaging/mac/package.py [--arch arm64 --arch x64]
        [--rcodesign PATH] [--out DIR] [--update-archive]
        [--developer-id P12 --developer-id-password FILE [--notary-key JSON]
         | --self-signed-cert P12 --self-signed-password FILE]

Without --developer-id or --self-signed-cert the app gets an ad-hoc signature
and macOS asks the user to confirm the first launch and resets TCC permissions
on every build. --self-signed-cert signs the app and its helpers with a
persistent self-signed Code Signing certificate (without hardened runtime so
non-Apple Team ID library validation does not reject bundled frameworks or
native tools) so macOS TCC preserves permissions across updates on machines
that use the fork. In both non-Developer-ID modes, sign_app() strips any
inherited CS_RUNTIME / CS_REQUIRE_LV flags from pre-signed Mach-O binaries
(such as flattened native/postgres and native/voice-tools) before invoking
rcodesign so rcodesign does not carry hardened runtime forward after dropping
their upstream Apple Team ID.
--developer-id signs the app, its helpers and the DMG with that Developer ID
Application certificate, with the hardened runtime and entitlements.plist.
--notary-key, the App Store Connect
API key from `rcodesign encode-app-store-connect-api-key`, notarizes and
staples Linger.app (`Contents/CodeResources`) before building the DMG, then
signs, notarizes, and staples the DMG in a second Apple submission so both the
DMG and the nested app work offline (`syspolicy_check distribution`, no
CloudKit lookup dependency). Key and password files are only passed to
rcodesign.

The Go daemon goes to Contents/Resources/computer/ and is signed with the
app like every other Mach-O file. The browser and computer-control tools it
loads go to Contents/Resources/cli/ and runtime/ (../computer_tools.py); their
Node.js gets node-entitlements.plist like the Native one, and their manifest
records the signed bytes of the Mach-O files signing rewrote. Cua's driver
keeps the Developer ID signature Cua shipped it with: CuaDriver.app is
excluded from signing and the standalone cua-driver is put back after it, as
macOS grants it Accessibility and Screen Recording by that identity. The
signed app is checked for the tools. So are the Native services, Node.js and
TeamHub binaries build.mjs bundles for Apple silicon (dist/installer/native/,
checked by ../native_bundle.py): Node.js gets node-entitlements.plist for its
JIT and, as it keeps the hardened runtime of its release signature, for the
native modules it loads; their manifests then record the signed bytes before a shallow signature
seals them. The desktop copies them out of the app as they are.

--update-archive also writes <out>/Linger-<version>-<arch>.app.tar.gz, the
signed app the installed app replaces itself with. The release's signed
manifest lists it (scripts/ci/desktop-release.sh manifest).
"""
import argparse
import atexit
from concurrent.futures import ThreadPoolExecutor
import errno
import json
import os
import plistlib
import re
import selectors
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.request
import xml.parsers.expat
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
    refresh,
)
APP_NAME = "LingerX"
BUNDLE_ID = "dev.oldwinter.lingerx.desktop"
# Prompt text for the privacy permissions tasks and voice need. Without
# NSAppleEventsUsageDescription macOS refuses Apple Events without asking.
# The microphone text replaces Electron's generic one; the prompt itself also
# needs the audio-input entitlement in entitlements.plist.
PRIVACY_USAGE = {
    "NSMicrophoneUsageDescription": "LingerX uses the microphone for voice conversations and meeting recordings you start.",
    "NSAppleEventsUsageDescription": "Tasks you send to LingerX can control apps on this Mac for you.",
    "NSDownloadsFolderUsageDescription": "Tasks you send to LingerX can read and organize your downloads.",
    "NSDocumentsFolderUsageDescription": "Tasks you send to LingerX can read and edit your documents.",
    "NSDesktopFolderUsageDescription": "Tasks you send to LingerX can read and edit files on your desktop.",
}
# macOS refuses to open the app on an older system. The bundled PostgreSQL and
# LiveKit's ffmpeg are built for 14.0; keep in step with MIN_MACOS in
# src/main/local-server.ts.
MINIMUM_MACOS = "14.0"
# Targets build.mjs bundles the Native services for; Intel Macs install them
# from the network.
NATIVE_TARGETS = {"darwin-arm64"}
INSTALLER = os.path.join("Contents", "Resources", "app", "dist", "installer")
NATIVE = os.path.join(INSTALLER, "native")
RESOURCES = os.path.join("Contents", "Resources")
TOOLS_NODE = "Contents/Resources/runtime/bin/node"
CUA = "Contents/Resources/cli/computer-tools/cua"
# Signed by Cua with its own entitlements; signing leaves the app bundle alone
# and package.py puts the standalone driver back after it.
CUA_APP = f"{CUA}/CuaDriver.app"
CUA_VENDOR_SIGNED = ["cua/cua-driver"]
WINDOW_SHARE_APP = "LingerWindowShare.app"
WINDOW_SHARE_BUNDLE_ID = "dev.oldwinter.lingerx.window-share"
WINDOW_SHARE_EXECUTABLE = "linger-window-share"
HAPTICS_EXECUTABLE = "linger-haptics"


SUBMISSION_ID_RE = re.compile(r"created submission ID:\s*([0-9a-fA-F-]{36})")


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def run_capture(*args, merge_stderr=False, stream=False):
    """Runs a command and returns stdout, or combined output when merge_stderr is True."""
    stderr = subprocess.STDOUT if merge_stderr else None
    errors = "replace" if (stream or merge_stderr) else "strict"
    if not stream:
        completed = subprocess.run(
            args,
            stdout=subprocess.PIPE,
            stderr=stderr,
            encoding="utf-8",
            errors=errors,
            check=True,
        )
        return completed.stdout
    chunks = []
    with subprocess.Popen(
        args,
        stdout=subprocess.PIPE,
        stderr=stderr,
        encoding="utf-8",
        errors=errors,
    ) as process:
        assert process.stdout is not None
        for line in process.stdout:
            chunks.append(line)
            sys.stderr.write(line)
            sys.stderr.flush()
        returncode = process.wait()
    output = "".join(chunks)
    if returncode != 0:
        raise subprocess.CalledProcessError(returncode, args, output=output)
    return output


def dmgtool(workdir, *args):
    run("docker", "run", "--rm", "-v", f"{workdir}:/w", "-w", "/w", "dmgtool", *args)


def electron_zip(version, arch, cache):
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(cache, f"electron-v{version}-darwin-{arch}.zip")
    if not os.path.exists(path):
        mirror = os.environ.get("ELECTRON_MIRROR", "https://github.com/electron/electron/releases/download/")
        url = f"{mirror}v{version}/electron-v{version}-darwin-{arch}.zip"
        print(f"downloading {url}")
        with urllib.request.urlopen(url) as response, open(path + ".part", "wb") as out:
            shutil.copyfileobj(response, out)
        os.rename(path + ".part", path)
    return path


def extract_app(zip_path, destination):
    """Copies Electron.app to destination/LingerX.app, keeping symlinks and modes."""
    with zipfile.ZipFile(zip_path) as archive:
        for info in archive.infolist():
            if not info.filename.startswith("Electron.app/"):
                continue
            target = os.path.join(destination, f"{APP_NAME}.app" + info.filename[len("Electron.app"):])
            mode = info.external_attr >> 16
            if info.filename.endswith("/"):
                os.makedirs(target, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            data = archive.read(info)
            if stat.S_ISLNK(mode):
                os.symlink(data.decode(), target)
            else:
                with open(target, "wb") as out:
                    out.write(data)
                os.chmod(target, (mode & 0o777) or 0o644)
    return os.path.join(destination, f"{APP_NAME}.app")


def update_plist(path, **values):
    with open(path, "rb") as source:
        info = plistlib.load(source)
    info.update(values)
    with open(path, "wb") as out:
        plistlib.dump(info, out)


def write_icon(resources):
    """electron.icns is the logo's macOS icon (apps/assets/logo/macos)."""
    shutil.copy(os.path.join(DESKTOP, "resources", "linger.icns"), os.path.join(resources, "electron.icns"))


# With the grammatical-gender variants Chromium picks from the user's settings.
KEPT_LOCALES = re.compile(r"(?:en|zh_CN)(?:_FEMININE|_MASCULINE|_NEUTER)?\.lproj")


def remove_locales(contents):
    """The app speaks English and Chinese; Chromium falls back to English."""
    for root, folders, _ in os.walk(contents):
        for name in list(folders):
            if name.endswith(".lproj") and not KEPT_LOCALES.fullmatch(name):
                shutil.rmtree(os.path.join(root, name))
                folders.remove(name)


def stage_app(arch, version, electron_version, workdir, cache):
    stage = os.path.join(workdir, "stage")
    app = extract_app(electron_zip(electron_version, arch, cache), stage)
    contents = os.path.join(app, "Contents")
    resources = os.path.join(contents, "Resources")
    # Electron treats a bundle with default_app.asar, or an executable named
    # "Electron", as unpackaged.
    default_app = os.path.join(resources, "default_app.asar")
    if os.path.exists(default_app):
        os.remove(default_app)
    remove_locales(contents)

    dist = os.path.join(DESKTOP, "dist")
    app_dir = os.path.join(resources, "app")
    target = f"darwin-{arch}"

    def ignore(directory, names):
        ignored = set(
            shutil.ignore_patterns(
                "*.map",
                "computer",
                "computer-tools",
                "optional-packs",
                "optional-packs-staging",
            )(directory, names)
        )
        # The other arch's Native services.
        if os.path.basename(directory) == "native":
            ignored |= {name for name in names if name.startswith(("runtime-", "teamhub-"))
                        and not name.endswith(target)}
        return ignored

    shutil.copytree(dist, os.path.join(app_dir, "dist"), ignore=ignore, symlinks=True)
    flatten_staged_native(os.path.join(app_dir, "dist", "installer"), target)
    with open(os.path.join(app_dir, "package.json"), "w") as out:
        json.dump({"name": "lingerx-desktop", "productName": APP_NAME, "version": version,
                   "type": "module", "main": "dist/main/index.mjs"}, out, indent=2)
    computer = os.path.join(resources, "computer")
    os.makedirs(computer)
    shutil.copy2(daemon_binary(arch), computer)
    helper = window_share_binary(arch)
    if os.path.isfile(helper):
        stage_window_share_bundle(computer, helper, version)
    haptics = haptics_binary(arch)
    if os.path.isfile(haptics):
        stage_haptics_helper(computer, haptics)
    computer_tools.copy(resources, target)
    write_icon(resources)

    os.rename(os.path.join(contents, "MacOS", "Electron"), os.path.join(contents, "MacOS", APP_NAME))
    update_plist(os.path.join(contents, "Info.plist"), CFBundleName=APP_NAME,
                 CFBundleDisplayName=APP_NAME, CFBundleExecutable=APP_NAME,
                 CFBundleIdentifier=BUNDLE_ID, CFBundleShortVersionString=version,
                 CFBundleVersion=version, LSMinimumSystemVersion=MINIMUM_MACOS,
                 NSHumanReadableCopyright="Based on Linger · © 2026 SIMPLEX AI TECHNOLOGIES PTE. LTD. (Modified Apache License 2.0)",
                 CFBundleURLTypes=[
                     {
                         "CFBundleURLName": BUNDLE_ID,
                         "CFBundleURLSchemes": ["lingerx", "linger"],
                         "CFBundleTypeRole": "Viewer",
                     }
                 ],
                 **PRIVACY_USAGE)
    frameworks = os.path.join(contents, "Frameworks")
    for name in sorted(os.listdir(frameworks)):
        if not (name.startswith("Electron Helper") and name.endswith(".app")):
            continue
        suffix = name[len("Electron Helper"):-len(".app")]
        helper = f"{APP_NAME} Helper{suffix}"
        old = os.path.join(frameworks, name)
        os.rename(os.path.join(old, "Contents", "MacOS", name[:-4]),
                  os.path.join(old, "Contents", "MacOS", helper))
        # The helper plists have no CFBundleExecutable of their own; without
        # it macOS cannot start the renamed executable.
        update_plist(os.path.join(old, "Contents", "Info.plist"), CFBundleExecutable=helper,
                     CFBundleName=helper, CFBundleDisplayName=helper,
                     CFBundleIdentifier=BUNDLE_ID + ".helper" + suffix.replace(" ", "").replace("(", ".").replace(")", "").lower())
        os.rename(old, os.path.join(frameworks, helper + ".app"))
    os.symlink("/Applications", os.path.join(stage, "Applications"))
    return stage, app


def daemon_binary(arch):
    return os.path.join(DESKTOP, "dist", "computer", f"darwin-{arch}", "linger-computer-daemon")


def window_share_binary(arch):
    bundled = os.path.join(
        DESKTOP,
        "dist",
        "computer",
        f"darwin-{arch}",
        WINDOW_SHARE_APP,
        "Contents",
        "MacOS",
        WINDOW_SHARE_EXECUTABLE,
    )
    if os.path.isfile(bundled):
        return bundled
    staged = os.path.join(DESKTOP, "dist", "computer", f"darwin-{arch}", WINDOW_SHARE_EXECUTABLE)
    if os.path.isfile(staged):
        return staged
    override = os.environ.get("LINGER_MACOS_WINDOW_SHARE_BIN", "").strip()
    if override and os.path.isfile(override):
        return override
    return bundled


def stage_window_share_bundle(computer_dir, helper_binary, version):
    """Packages linger-window-share inside LingerWindowShare.app so macOS's
    ScreenCaptureKit menu-bar popover displays Linger's name and icon."""
    bundle_contents = os.path.join(computer_dir, WINDOW_SHARE_APP, "Contents")
    macos_dir = os.path.join(bundle_contents, "MacOS")
    resources_dir = os.path.join(bundle_contents, "Resources")
    os.makedirs(macos_dir, exist_ok=True)
    os.makedirs(resources_dir, exist_ok=True)
    dest = os.path.join(macos_dir, WINDOW_SHARE_EXECUTABLE)
    shutil.copy2(helper_binary, dest)
    os.chmod(dest, 0o755)
    shutil.copy2(os.path.join(DESKTOP, "resources", "linger.icns"), os.path.join(resources_dir, "linger.icns"))
    info = {
        "CFBundleDevelopmentRegion": "en",
        "CFBundleDisplayName": APP_NAME,
        "CFBundleExecutable": WINDOW_SHARE_EXECUTABLE,
        "CFBundleIconFile": "linger",
        "CFBundleIdentifier": WINDOW_SHARE_BUNDLE_ID,
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleName": APP_NAME,
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": version,
        "CFBundleVersion": version,
        "LSMinimumSystemVersion": MINIMUM_MACOS,
        "LSUIElement": True,
    }
    with open(os.path.join(bundle_contents, "Info.plist"), "wb") as out:
        plistlib.dump(info, out)
    return os.path.join(computer_dir, WINDOW_SHARE_APP)


def check_window_share_helper(arch, required=False):
    path = window_share_binary(arch)
    if not os.path.isfile(path):
        if required:
            sys.exit(
                f"dist/ is missing {WINDOW_SHARE_APP} for darwin-{arch}; compile "
                "packaging/mac/linger-window-share.swift on macOS or set LINGER_MACOS_WINDOW_SHARE_BIN"
            )
        return
    with open(path, "rb") as source:
        if not _macho_slices_from_stream(source):
            sys.exit(f"{path} is not a Mach-O executable")


def haptics_binary(arch):
    staged = os.path.join(DESKTOP, "dist", "computer", f"darwin-{arch}", HAPTICS_EXECUTABLE)
    if os.path.isfile(staged):
        return staged
    override = os.environ.get("LINGER_MACOS_HAPTICS_BIN", "").strip()
    if override and os.path.isfile(override):
        return override
    return staged


def stage_haptics_helper(computer_dir, helper_binary):
    """Copies the standalone AppKit linger-haptics executable into
    Contents/Resources/computer/ so rcodesign signs it with Hardened Runtime."""
    dest = os.path.join(computer_dir, HAPTICS_EXECUTABLE)
    shutil.copy2(helper_binary, dest)
    os.chmod(dest, 0o755)
    return dest


def check_haptics_helper(arch, required=False):
    path = haptics_binary(arch)
    if not os.path.isfile(path):
        if required:
            sys.exit(
                f"dist/ is missing {HAPTICS_EXECUTABLE} for darwin-{arch}; compile "
                "packaging/mac/linger-haptics.swift on macOS or set LINGER_MACOS_HAPTICS_BIN"
            )
        return
    with open(path, "rb") as source:
        magic = source.read(4)
    if magic not in MACHO_MAGIC:
        sys.exit(f"{path} is not a Mach-O executable")


def bundled_node(path):
    """Whether the bundle-relative path is the Node.js of a Native runtime or
    of the Computer tools."""
    parts = path.split("/")
    return path == TOOLS_NODE or (path.startswith(NATIVE + "/") and len(parts) == 10
            and parts[6].startswith("runtime-") and parts[7:] == ["node", "bin", "node"])


FAT_MAGIC = b"\xca\xfe\xba\xbe"
FAT_CIGAM = b"\xbe\xba\xfe\xca"
FAT_MAGIC_64 = b"\xca\xfe\xba\xbf"
FAT_CIGAM_64 = b"\xbf\xba\xfe\xca"
MH_MAGIC_64 = b"\xcf\xfa\xed\xfe"
MH_MAGIC_32 = b"\xce\xfa\xed\xfe"
MH_CIGAM_64 = b"\xfe\xed\xfa\xcf"
MH_CIGAM_32 = b"\xfe\xed\xfa\xce"
THIN_MACHO_HEADERS = {
    MH_MAGIC_64: (32, "little"),
    MH_MAGIC_32: (28, "little"),
    MH_CIGAM_64: (32, "big"),
    MH_CIGAM_32: (28, "big"),
}
FAT_MACHO_HEADERS = {
    FAT_MAGIC: (20, "big", False),
    FAT_CIGAM: (20, "little", False),
    FAT_MAGIC_64: (32, "big", True),
    FAT_CIGAM_64: (32, "little", True),
}
MACHO_MAGIC = set(THIN_MACHO_HEADERS) | set(FAT_MACHO_HEADERS)
LC_CODE_SIGNATURE = 0x1D
CSMAGIC_EMBEDDED_SIGNATURE = 0xFADE0CC0
CSMAGIC_CODEDIRECTORY = 0xFADE0C02
CSMAGIC_BLOBWRAPPER = 0xFADE0B01
CS_ADHOC = 0x2
CS_REQUIRE_LV = 0x2000
CS_RUNTIME = 0x10000
CS_NON_APPLE_STRIP_FLAGS = CS_RUNTIME | CS_REQUIRE_LV
CD_VERSION_EXECSEG = 0x20400
CD_VERSION_RUNTIME = 0x20500
CS_SCATTER_SIZE = 24


def _u32(data, at, endian):
    return int.from_bytes(data[at:at + 4], endian)


def _u64(data, at, endian):
    return int.from_bytes(data[at:at + 8], endian)


def _be32(data, at):
    return _u32(data, at, "big")


def _le32(data, at):
    return _u32(data, at, "little")


def _is_excluded_from_signing(path):
    return path == CUA_APP or path.startswith(CUA_APP + "/")


def _validate_macho_slices(read_at, total):
    """Returns validated [(start, end), ...] thin Mach-O slice byte ranges.

    Validates thin header length and, for all four FAT variants (32/64-bit,
    big/little endian), verifies that arch entries stay within file bounds,
    never overlap, and each has a readable thin Mach-O header and end byte.
    Non-Mach-O files sharing 0xCAFEBABE (such as Java .class files) or
    malformed/truncated headers/streams fail closed and return [].
    """
    if total < 28:
        return []
    header = read_at(0, 32)
    if len(header) < 4:
        return []
    magic = header[:4]
    thin = THIN_MACHO_HEADERS.get(magic)
    if thin is not None:
        header_size = thin[0]
        if total < header_size or len(header) < header_size:
            return []
        if len(read_at(total - 1, 1)) < 1:
            return []
        return [(0, total)]
    fat = FAT_MACHO_HEADERS.get(magic)
    if fat is None or len(header) < 8:
        return []
    entry_size, endian, is_64 = fat
    nfat = _u32(header, 4, endian)
    header_end = 8 + entry_size * nfat
    # Each non-overlapping thin slice needs at least a 28-byte header past header_end.
    if nfat == 0 or header_end + 28 * nfat > total:
        return []

    def parse_entry(buf, at):
        if is_64:
            start = _u64(buf, at + 8, endian)
            size = _u64(buf, at + 16, endian)
        else:
            start = _u32(buf, at + 8, endian)
            size = _u32(buf, at + 12, endian)
        end = start + size
        if start < header_end or size < 28 or end > total:
            return None
        return start, end

    def valid_thin_slice(start, end):
        size = end - start
        slice_header = read_at(start, min(32, size))
        if len(slice_header) < 28:
            return False
        slice_info = THIN_MACHO_HEADERS.get(slice_header[:4])
        if slice_info is None:
            return False
        header_size = slice_info[0]
        if size < header_size or len(slice_header) < header_size:
            return False
        return len(read_at(end - 1, 1)) == 1

    # Probe the first entry before reading a large arch table so non-FAT files
    # fail in O(1) without allocating a large table buffer.
    first_raw = read_at(8, entry_size)
    if len(first_raw) < entry_size:
        return []
    first = parse_entry(first_raw, 0)
    if first is None or not valid_thin_slice(first[0], first[1]):
        return []
    slices = [first]
    if nfat > 1:
        rest_len = entry_size * (nfat - 1)
        rest = read_at(8 + entry_size, rest_len)
        if len(rest) < rest_len:
            return []
        for index in range(nfat - 1):
            entry = parse_entry(rest, entry_size * index)
            if entry is None:
                return []
            slices.append(entry)
    prev_end = header_end
    for start, end in sorted(slices):
        if start < prev_end:
            return []
        prev_end = end
    for start, end in slices[1:]:
        if not valid_thin_slice(start, end):
            return []
    return slices


def _macho_slices(data):
    """Yields (start, end) byte ranges of validated thin Mach-O slices in data."""
    yield from _validate_macho_slices(lambda offset, length: data[offset:offset + length], len(data))


def _macho_slices_from_stream(source, total=None):
    """Returns validated [(start, end), ...] thin Mach-O slices from a seekable binary stream.

    Measures the stream's actual byte length via SEEK_END so results match
    _macho_slices() even if a caller's stat size is stale; if an explicit total
    is provided and disagrees with the stream's actual length, fails closed and
    returns [].
    """
    source.seek(0, os.SEEK_END)
    actual_size = source.tell()
    if total is not None and total != actual_size:
        return []

    def read_at(offset, length):
        source.seek(offset)
        return source.read(length)

    return _validate_macho_slices(read_at, actual_size)


def _is_macho_bytes(data):
    return bool(_validate_macho_slices(lambda offset, length: data[offset:offset + length], len(data)))


def macho_files(app):
    """Bundle-relative POSIX paths of the Mach-O files in app, sorted."""
    found = []
    for root, _, files in os.walk(app):
        for name in files:
            path = os.path.join(root, name)
            try:
                st = os.lstat(path)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            with open(path, "rb") as source:
                if _macho_slices_from_stream(source):
                    found.append(os.path.relpath(path, app).replace(os.sep, "/"))
    return sorted(found)


def _code_directory_min_length(version):
    """Minimum fixed header length in bytes for a CS_CodeDirectory version."""
    if version < 0x20000:
        return None
    if version >= 0x20600:
        return 108
    if version >= 0x20500:
        return 96
    if version >= 0x20400:
        return 88
    if version >= 0x20300:
        return 64
    if version >= 0x20200:
        return 52
    if version >= 0x20100:
        return 48
    return 44


def _is_valid_code_directory(data, cd_off, cd_end):
    """Validates a CS_CodeDirectory blob's version header length and internal payload bounds."""
    cd_len = cd_end - cd_off
    if cd_len < 16 or _be32(data, cd_off) != CSMAGIC_CODEDIRECTORY:
        return False
    version = _be32(data, cd_off + 8)
    min_len = _code_directory_min_length(version)
    if min_len is None or cd_len < min_len:
        return False
    hash_offset = _be32(data, cd_off + 16)
    ident_offset = _be32(data, cd_off + 20)
    n_special = _be32(data, cd_off + 24)
    n_code = _be32(data, cd_off + 28)
    hash_size = data[cd_off + 36]
    if ident_offset:
        if (
            ident_offset < min_len
            or ident_offset >= cd_len
            or data.find(b"\x00", cd_off + ident_offset, cd_end) == -1
        ):
            return False
    if hash_offset:
        if (n_special or n_code) and hash_size == 0:
            return False
        special_bytes = n_special * hash_size
        code_bytes = n_code * hash_size
        if (
            hash_offset < min_len + special_bytes
            or hash_offset > cd_len
            or hash_offset + code_bytes > cd_len
        ):
            return False
    elif n_special or n_code:
        return False
    if version >= 0x20100:
        scatter_offset = _be32(data, cd_off + 44)
        if scatter_offset:
            if scatter_offset < min_len or scatter_offset >= cd_len:
                return False
            pos = scatter_offset
            while True:
                if pos + CS_SCATTER_SIZE > cd_len:
                    return False
                if _be32(data, cd_off + pos) == 0:
                    break
                pos += CS_SCATTER_SIZE
    if version >= 0x20200:
        team_offset = _be32(data, cd_off + 48)
        if team_offset:
            if (
                team_offset < min_len
                or team_offset >= cd_len
                or data.find(b"\x00", cd_off + team_offset, cd_end) == -1
            ):
                return False
    if version >= 0x20500:
        pre_encrypt_offset = _be32(data, cd_off + 92)
        if pre_encrypt_offset:
            if (
                hash_size == 0
                or pre_encrypt_offset < min_len
                or pre_encrypt_offset >= cd_len
                or pre_encrypt_offset + n_code * hash_size > cd_len
            ):
                return False
    if version >= 0x20600:
        linkage_offset = _be32(data, cd_off + 100)
        linkage_size = _be32(data, cd_off + 104)
        if linkage_offset or linkage_size:
            if (
                linkage_size == 0
                or linkage_offset < min_len
                or linkage_offset + linkage_size > cd_len
            ):
                return False
    return True


def _is_code_directory_entry(data, slot, blob_off):
    return (
        slot == 0
        or 0x1000 <= slot < 0x1005
        or _be32(data, blob_off) == CSMAGIC_CODEDIRECTORY
    )


def _parse_slice_signature(data, slice_start, slice_end):
    """Parses a thin Mach-O slice's load commands and optional LC_CODE_SIGNATURE.

    Returns:
      (None, None)   when load commands are well-formed and no LC_CODE_SIGNATURE exists.
      (blobs, None)  when a single well-formed LC_CODE_SIGNATURE SuperBlob exists.
      (None, reason) when the slice header, load commands, or SuperBlob is malformed.
    """
    slice_info = THIN_MACHO_HEADERS.get(data[slice_start:slice_start + 4])
    if slice_info is None:
        return None, "invalid thin Mach-O magic"
    header_size, endian = slice_info
    alignment = 8 if header_size == 32 else 4
    if slice_end - slice_start < header_size:
        return None, "truncated Mach-O header"
    ncmds = _u32(data, slice_start + 16, endian)
    sizeofcmds = _u32(data, slice_start + 20, endian)
    if sizeofcmds % alignment != 0:
        return None, "malformed load commands (unaligned sizeofcmds)"
    cmds_start = slice_start + header_size
    cmds_end = cmds_start + sizeofcmds
    if cmds_end > slice_end:
        return None, "malformed load commands (sizeofcmds out of bounds)"
    cursor = cmds_start
    sig_range = None
    for _ in range(ncmds):
        if cursor + 8 > cmds_end:
            return None, "malformed load commands"
        cmd = _u32(data, cursor, endian)
        cmdsize = _u32(data, cursor + 4, endian)
        if cmdsize < 8 or cmdsize % alignment != 0 or cursor + cmdsize > cmds_end:
            return None, "malformed load commands"
        if cmd == LC_CODE_SIGNATURE:
            if sig_range is not None:
                return None, "malformed CodeSignature (duplicate LC_CODE_SIGNATURE)"
            if cmdsize != 16:
                return None, "malformed CodeSignature (invalid LC_CODE_SIGNATURE cmdsize)"
            dataoff = _u32(data, cursor + 8, endian)
            datasize = _u32(data, cursor + 12, endian)
            sig_start = slice_start + dataoff
            sig_end = sig_start + datasize
            if sig_start < cmds_end or datasize < 12 or sig_end > slice_end:
                return None, "malformed CodeSignature (out-of-bounds LC_CODE_SIGNATURE)"
            sig_range = (sig_start, sig_end)
        cursor += cmdsize
    if cursor != cmds_end:
        return None, "malformed load commands (sizeofcmds mismatch)"
    if sig_range is None:
        return None, None
    sig_start, sig_end = sig_range
    if _be32(data, sig_start) != CSMAGIC_EMBEDDED_SIGNATURE:
        return None, "malformed CodeSignature (invalid SuperBlob magic)"
    super_len = _be32(data, sig_start + 4)
    blob_count = _be32(data, sig_start + 8)
    index_end = 12 + 8 * blob_count
    if super_len < 12 or super_len > sig_end - sig_start or index_end > super_len:
        return None, "malformed CodeSignature (out-of-bounds SuperBlob)"
    blobs = []
    for index in range(blob_count):
        slot = _be32(data, sig_start + 12 + 8 * index)
        blob_rel = _be32(data, sig_start + 16 + 8 * index)
        if blob_rel < index_end or blob_rel + 8 > super_len:
            return None, "malformed CodeSignature (out-of-bounds blob offset)"
        blob_off = sig_start + blob_rel
        blob_len = _be32(data, blob_off + 4)
        if blob_len < 8 or blob_rel + blob_len > super_len:
            return None, "malformed CodeSignature (out-of-bounds blob length)"
        blobs.append((slot, blob_off, blob_off + blob_len))
    return blobs, None


def _slice_signature_blobs(data, slice_start, slice_end):
    """Returns [(slot, blob_off, blob_end), ...] for a thin Mach-O slice's
    LC_CODE_SIGNATURE superblob, or None if absent or malformed."""
    blobs, error = _parse_slice_signature(data, slice_start, slice_end)
    return None if error is not None else blobs


def _non_apple_signature_issue(data):
    """Returns an error description if data is malformed or retains CS_RUNTIME
    or CS_REQUIRE_LV, or None when every slice is clean (unsigned or validly
    signed without hardened runtime / library validation)."""
    slices = list(_macho_slices(data))
    if not slices:
        return "malformed Mach-O"
    for slice_start, slice_end in slices:
        blobs, error = _parse_slice_signature(data, slice_start, slice_end)
        if error is not None:
            return error
        if blobs is None:
            continue
        cd_blobs = [
            (slot, off, end)
            for slot, off, end in blobs
            if _is_code_directory_entry(data, slot, off)
        ]
        if not cd_blobs or not any(slot == 0 for slot, _, _ in cd_blobs):
            return "malformed CodeDirectory (missing primary CodeDirectory)"
        for _, cd_off, cd_end in cd_blobs:
            if not _is_valid_code_directory(data, cd_off, cd_end):
                return "malformed CodeDirectory"
            if _be32(data, cd_off + 12) & CS_NON_APPLE_STRIP_FLAGS:
                return "retains hardened runtime or library validation flags"
    return None


def _iter_code_directory_ranges(data):
    """Yields (start, end) byte ranges of every valid CodeDirectory blob in data."""
    for slice_start, slice_end in _macho_slices(data):
        blobs = _slice_signature_blobs(data, slice_start, slice_end)
        if not blobs:
            continue
        for _, blob_off, blob_end in blobs:
            if _is_valid_code_directory(data, blob_off, blob_end):
                yield blob_off, blob_end


def has_runtime_or_lv_flags(data):
    """Whether any Mach-O slice in data carries CS_RUNTIME or CS_REQUIRE_LV."""
    for cd_off, _ in _iter_code_directory_ranges(data):
        if _be32(data, cd_off + 12) & CS_NON_APPLE_STRIP_FLAGS:
            return True
    return False


def strip_macho_runtime_flags(data):
    """Clears CS_RUNTIME, CS_REQUIRE_LV, and hardened-runtime version metadata
    from embedded CodeDirectory blobs in data.

    rcodesign preserves existing CodeDirectory flags and runtime version when
    resigning without --code-signature-flags, even after dropping an upstream
    Apple Team ID for self-signed or ad-hoc signatures. That leaves Mach-O
    binaries with flags=0x10000(runtime) and TeamIdentifier=not set, causing
    macOS dyld to abort with Library Validation / Team ID mismatch.
    """
    patches = []
    for cd_off, cd_end in _iter_code_directory_ranges(data):
        version = _be32(data, cd_off + 8)
        flags = _be32(data, cd_off + 12)
        new_flags = flags & ~CS_NON_APPLE_STRIP_FLAGS
        if new_flags != flags:
            patches.append((cd_off + 12, new_flags.to_bytes(4, "big")))
        if version >= CD_VERSION_RUNTIME and cd_end >= cd_off + 92:
            if _be32(data, cd_off + 88) != 0:
                patches.append((cd_off + 88, b"\x00\x00\x00\x00"))
            if version == CD_VERSION_RUNTIME and cd_end >= cd_off + 96 and _be32(data, cd_off + 92) == 0:
                patches.append((cd_off + 8, CD_VERSION_EXECSEG.to_bytes(4, "big")))
    if not patches:
        return data, False
    buf = bytearray(data)
    for offset, value in patches:
        buf[offset:offset + len(value)] = value
    return bytes(buf), True


def _write_file_atomic(path, data):
    mode = stat.S_IMODE(os.stat(path).st_mode)
    directory = os.path.dirname(path) or "."
    fd, tmp_path = tempfile.mkstemp(prefix=".linger-strip-", dir=directory)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except BaseException:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def strip_app_runtime_flags(app):
    """Clears inherited CS_RUNTIME / CS_REQUIRE_LV flags from every signable
    Mach-O in app before non-Developer-ID signing (self-signed or ad-hoc).

    Skips CUA_APP, which rcodesign excludes so it keeps its vendor signature.
    Returns the list of bundle-relative paths whose Mach-O bytes were updated.
    """
    stripped = []
    for rel in macho_files(app):
        if _is_excluded_from_signing(rel):
            continue
        full = os.path.join(app, *rel.split("/"))
        with open(full, "rb") as source:
            original = source.read()
        updated, changed = strip_macho_runtime_flags(original)
        if changed:
            _write_file_atomic(full, updated)
            stripped.append(rel)
    return stripped


def check_no_hardened_runtime(app, excluded_paths=()):
    """Exits if any non-excluded Mach-O in app has a malformed signature or
    retains CS_RUNTIME / CS_REQUIRE_LV after non-Developer-ID signing."""
    excluded = set(excluded_paths)
    offending = []
    for rel in macho_files(app):
        if _is_excluded_from_signing(rel) or rel in excluded:
            continue
        full = os.path.join(app, *rel.split("/"))
        with open(full, "rb") as source:
            data = source.read()
        issue = _non_apple_signature_issue(data)
        if issue is not None:
            offending.append((rel, issue))
    if offending:
        first_path, first_issue = offending[0]
        sys.exit(
            f"non-Developer-ID signed bundle failed signature verification on "
            f"{len(offending)} Mach-O files (first: {first_path}: {first_issue})"
        )


def developer_id_signed(data):
    """Whether every slice of the Mach-O in data has a certificate signature
    with the hardened runtime, which notarization requires. A linker's ad-hoc
    signature has neither."""
    slices = list(_macho_slices(data))
    if not slices:
        return False
    for slice_start, slice_end in slices:
        blobs = _slice_signature_blobs(data, slice_start, slice_end)
        if not blobs:
            return False
        cd_blobs = [
            (slot, off, end)
            for slot, off, end in blobs
            if _is_code_directory_entry(data, slot, off)
        ]
        if not cd_blobs or any(
            not _is_valid_code_directory(data, off, end) for _, off, end in cd_blobs
        ):
            return False
        cd_range = next(((off, end) for slot, off, end in cd_blobs if slot == 0), None)
        cms_range = next(
            (
                (off, end)
                for slot, off, end in blobs
                if slot == 0x10000 and _be32(data, off) == CSMAGIC_BLOBWRAPPER
            ),
            None,
        )
        if cd_range is None or cms_range is None:
            return False
        flags = _be32(data, cd_range[0] + 12)
        cms_len = _be32(data, cms_range[0] + 4)
        cms_actual_len = cms_range[1] - cms_range[0]
        if flags & CS_ADHOC or not (flags & CS_RUNTIME) or cms_len <= 8 or cms_actual_len <= 8:
            return False
    return True


def unsigned_archive_files(archive):
    """Mach-O files in the tar.gz archive that lack a Developer ID signature."""
    unsigned = []
    with tarfile.open(archive) as tar:
        for member in tar:
            if member.isfile():
                data = tar.extractfile(member).read()
                if _is_macho_bytes(data) and not developer_id_signed(data):
                    unsigned.append(member.name)
    return unsigned


def check_bundled_archives(app):
    """Apple inspects the archives inside the app and refuses to notarize it
    while one holds a Mach-O file without a Developer ID signature."""
    native = os.path.join(app, NATIVE)
    for name in sorted(os.listdir(native)) if os.path.isdir(native) else []:
        if name.endswith(".tar.gz"):
            unsigned = unsigned_archive_files(os.path.join(native, name))
            if unsigned:
                sys.exit(f"{name} holds {len(unsigned)} Mach-O files without a Developer ID signature "
                         f"(first: {unsigned[0]}); run the Sign macOS native archives workflow on this "
                         "branch and commit the pins it produces (docs/desktop-release.md#bundled-archives)")
    installer = os.path.join(app, INSTALLER)
    for name in sorted(os.listdir(installer)) if os.path.isdir(installer) else []:
        if name.endswith((".tar.gz", ".tgz")):
            unsigned = unsigned_archive_files(os.path.join(installer, name))
            if unsigned:
                sys.exit(f"{name} holds {len(unsigned)} Mach-O files without a Developer ID signature "
                         f"(first: {unsigned[0]}); sign the upstream macOS archive before bundling it "
                         "in a notarized app")


def check_flattened_native_signed(app):
    """Exits unless every Mach-O file inside flattened native/ folders carries
    a Developer ID signature with the hardened runtime before notarization."""
    native = os.path.join(app, NATIVE)
    if not os.path.isdir(native):
        return
    unsigned = []
    for root, dirnames, files in os.walk(native):
        dirnames.sort()
        for name in sorted(files):
            path = os.path.join(root, name)
            try:
                st = os.lstat(path)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            with open(path, "rb") as source:
                if not _macho_slices_from_stream(source):
                    continue
                source.seek(0)
                data = source.read()
            if not developer_id_signed(data):
                unsigned.append(os.path.relpath(path, app).replace(os.sep, "/"))
    if unsigned:
        sys.exit(
            f"flattened native/ holds {len(unsigned)} Mach-O files without a Developer ID "
            f"signature (first: {unsigned[0]})"
        )


def signing_scopes(app, path):
    """rcodesign scopes that select every architecture of the Mach-O at path.

    rcodesign reads the text after the last "@" of a scope as an architecture
    selector, so a path under an npm scope (node_modules/@img/...) names each
    slice explicitly instead; rcodesign numbers a thin file's only slice 0.
    """
    if "@" not in path:
        return [path]
    full = os.path.join(app, *path.split("/"))
    try:
        st = os.lstat(full)
    except OSError:
        return [f"{path}@0"]
    if not stat.S_ISREG(st.st_mode):
        return [f"{path}@0"]
    with open(full, "rb") as source:
        slices = _macho_slices_from_stream(source)
    count = len(slices) if slices else 1
    return [f"{path}@{index}" for index in range(count)]


class Signing:
    """How the app and the DMG are signed; renaming the executables
    invalidated Electron's own signature."""

    def __init__(
        self,
        rcodesign,
        developer_id=None,
        password_file=None,
        notary_key=None,
        self_signed_cert=None,
        self_signed_password=None,
    ):
        if (developer_id is None) != (password_file is None):
            sys.exit("--developer-id and --developer-id-password go together")
        if (self_signed_cert is None) != (self_signed_password is None):
            sys.exit("--self-signed-cert and --self-signed-password go together")
        if developer_id and self_signed_cert:
            sys.exit("--developer-id and --self-signed-cert are mutually exclusive")
        if notary_key and not developer_id:
            sys.exit("--notary-key needs --developer-id: Apple notarizes only Developer ID signatures")
        self.rcodesign = rcodesign
        self.developer_id = developer_id
        self.password_file = password_file
        self.notary_key = notary_key
        self.self_signed_cert = self_signed_cert
        self.self_signed_password = self_signed_password

    def _identity(self):
        if self.developer_id:
            return ["--p12-file", self.developer_id, "--p12-password-file", self.password_file]
        if self.self_signed_cert:
            return [
                "--p12-file",
                self.self_signed_cert,
                "--p12-password-file",
                self.self_signed_password,
                "--timestamp-url",
                "none",
            ]
        return []

    def app_args(self, app, shallow=False):
        # rcodesign applies these per path. The bundled Node.js gets the
        # entitlements its JIT and native modules need under the hardened
        # runtime. With a Developer ID every Mach-O also gets the hardened
        # runtime Apple requires, and the app and its helpers, which run
        # JavaScript too, the entitlements. Without a Developer ID (self-signed
        # or ad-hoc), sign_app() clears inherited CS_RUNTIME / CS_REQUIRE_LV
        # flags from pre-signed Mach-O files before running rcodesign so macOS
        # does not enforce Apple Team ID library validation on binaries whose
        # TeamIdentifier is unset. --for-notarization refuses a certificate
        # Apple would reject before the upload.
        entitlements = os.path.join(HERE, "entitlements.plist")
        node_entitlements = os.path.join(HERE, "node-entitlements.plist")
        scoped = []
        for path in macho_files(app):
            javascript = path.startswith("Contents/MacOS/") or (
                path.startswith("Contents/Frameworks/") and ".app/Contents/MacOS/" in path
            )
            for scope in signing_scopes(app, path):
                if self.developer_id:
                    scoped += ["--code-signature-flags", f"{scope}:runtime"]
                if bundled_node(path):
                    scoped += ["--entitlements-xml-file", f"{scope}:{node_entitlements}"]
                elif self.developer_id and javascript:
                    scoped += ["--entitlements-xml-file", f"{scope}:{entitlements}"]
        check = ["--for-notarization"] if self.notary_key else []
        depth = ["--shallow"] if shallow else []
        return [self.rcodesign, "sign", *self._identity(), *check, *depth, *scoped,
                "--exclude", CUA_APP, app]

    def dmg_args(self, dmg):
        return [self.rcodesign, "sign", *self._identity(), dmg]

    def sign_app(self, app, target):
        if not self.developer_id:
            strip_app_runtime_flags(app)
        run(*self.app_args(app))
        # Signing rewrote the bundled Mach-O files; their manifests are
        # resources, which a shallow signature seals again. It signs no
        # Mach-O file, so the vendor-signed driver put back stays as it is.
        native = os.path.join(app, NATIVE)
        if os.path.isdir(native):
            refresh(native, target, shared_node=os.path.join(app, TOOLS_NODE))
        resources = os.path.join(app, RESOURCES)
        staged = os.path.join(computer_tools.STAGED, target, computer_tools.TOOLS)
        kept = []
        for relative in CUA_VENDOR_SIGNED:
            source = os.path.join(staged, relative)
            destination = os.path.join(resources, computer_tools.TOOLS, relative)
            if os.path.isfile(source) and os.path.isfile(destination):
                shutil.copy2(source, destination)
                kept.append(relative)
        computer_tools.refresh_signed(resources, kept=kept)
        run(*self.app_args(app, shallow=True))
        if not self.developer_id:
            vendor_kept = {
                os.path.join(RESOURCES, computer_tools.TOOLS, *relative.split("/")).replace(os.sep, "/")
                for relative in kept
            }
            check_no_hardened_runtime(app, excluded_paths=vendor_kept)
        computer_tools.check(resources, target)

    def sign_dmg(self, dmg):
        # An ad-hoc DMG signature adds nothing; Gatekeeper needs a Developer ID.
        if self.developer_id:
            run(*self.dmg_args(dmg))

    def notarize(
        self,
        path,
        submit_attempts=3,
        wait_attempts=6,
        log_attempts=3,
        delay_seconds=5,
        max_wait_seconds=3600,
    ):
        """Submits path to Apple notarization, verifies an Accepted verdict, and staples it."""
        if not self.notary_key:
            return
        # Submit without --wait or --staple so transient polling errors retry
        # notary-wait on the same submission ID instead of re-uploading, and
        # check Apple's JSON notary-log because rcodesign notary-wait exits 0
        # even when Apple's verdict is Invalid or Rejected.
        submit_output = ""
        for attempt in range(1, submit_attempts + 1):
            try:
                submit_output = run_capture(
                    self.rcodesign,
                    "notary-submit",
                    "--api-key-file",
                    self.notary_key,
                    path,
                    merge_stderr=True,
                    stream=True,
                )
                break
            except subprocess.CalledProcessError:
                if attempt == submit_attempts:
                    raise
                time.sleep(delay_seconds)
        match = SUBMISSION_ID_RE.search(submit_output)
        if not match:
            raise RuntimeError(f"rcodesign notary-submit did not report a submission ID for {path}")
        submission_id = match.group(1)

        deadline = time.monotonic() + max_wait_seconds
        for attempt in range(1, wait_attempts + 1):
            remaining = max(1, int(deadline - time.monotonic()))
            try:
                run(
                    self.rcodesign,
                    "notary-wait",
                    "--api-key-file",
                    self.notary_key,
                    "--max-wait-seconds",
                    str(remaining),
                    submission_id,
                )
                break
            except subprocess.CalledProcessError:
                now = time.monotonic()
                if attempt == wait_attempts or now + delay_seconds >= deadline:
                    raise
                time.sleep(delay_seconds)

        log_output = ""
        for attempt in range(1, log_attempts + 1):
            try:
                log_output = run_capture(
                    self.rcodesign,
                    "notary-log",
                    "--api-key-file",
                    self.notary_key,
                    submission_id,
                )
                break
            except subprocess.CalledProcessError:
                if attempt == log_attempts:
                    raise
                time.sleep(delay_seconds)
        try:
            payload = json.loads(log_output)
        except json.JSONDecodeError as error:
            raise RuntimeError(
                f"Apple notarization log for {path} (submission {submission_id}) was not valid JSON"
            ) from error
        status = payload.get("status") if isinstance(payload, dict) else None
        if status != "Accepted":
            raise RuntimeError(
                f"Apple notarization did not accept {path} (submission {submission_id}, status={status!r})"
            )

        self.staple(path)

    def staple(self, path, attempts=5, delay_seconds=5):
        """Attaches Apple's already-issued notarization ticket to path."""
        if not self.notary_key:
            return
        for attempt in range(1, attempts + 1):
            try:
                run(self.rcodesign, "staple", path)
                return
            except subprocess.CalledProcessError:
                if attempt == attempts:
                    raise
                time.sleep(delay_seconds)


def hdiutil_available():
    """Whether native macOS hdiutil is available on this host."""
    return sys.platform == "darwin" and shutil.which("hdiutil") is not None


def dmg_format_of(path):
    """Returns the UDIF format reported by macOS hdiutil imageinfo (e.g. ULMO, UDBZ)."""
    output = run_capture("hdiutil", "imageinfo", path)
    for line in output.splitlines():
        stripped = line.strip()
        if stripped.startswith("Format:"):
            return stripped.split(":", 1)[1].strip()
    raise RuntimeError(f"hdiutil imageinfo did not report Format for {path}")


def build_dmg_dmgtool(stage, workdir, output, volume_name):
    size = sum(os.path.getsize(os.path.join(root, f)) for root, _, files in os.walk(stage)
               for f in files if not os.path.islink(os.path.join(root, f)))
    volume = os.path.join(workdir, "vol.hfs")
    with open(volume, "wb") as out:
        # Generous: libdmg-hfsplus fails on a nearly full volume, and free
        # space compresses away in the DMG.
        out.truncate(size * 2 + 128 * 1024 * 1024)
    for asset in ("background.tiff", "dsstore.py"):
        shutil.copy(os.path.join(HERE, asset), os.path.join(workdir, asset))
    # Run the HFS+ and UDIF steps in one container invocation. The Finder
    # layout in DS_Store points at the background by catalog ID, so /.background
    # and its image must be the first items (IDs 16 and 17).
    script = (
        'python3 dsstore.py DS_Store "$1" && '
        'mkfs.hfsplus -v "$1" vol.hfs && '
        'hfsplus vol.hfs mkdir /.background && '
        'hfsplus vol.hfs add background.tiff /.background/background.tiff && '
        'hfsplus -s clone_link vol.hfs addall stage > /dev/null && '
        'hfsplus vol.hfs add DS_Store /.DS_Store && '
        'dmg dmg vol.hfs out.dmg'
    )
    dmgtool(workdir, "sh", "-ec", script, "_", volume_name)
    # The container writes out.dmg as root; a copy is this user's to sign.
    shutil.copyfile(os.path.join(workdir, "out.dmg"), output)
    os.remove(os.path.join(workdir, "out.dmg"))


def _dsstore_python():
    """Returns a Python executable with ds_store and mac_alias importable, or None."""
    candidates = []
    override = os.environ.get("LINGER_DSSTORE_PYTHON", "").strip()
    if override:
        candidates.append(override)
    candidates.append(sys.executable)
    for candidate in candidates:
        if not candidate or not os.path.isfile(candidate):
            continue
        result = subprocess.run(
            [candidate, "-c", "import ds_store, mac_alias"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if result.returncode == 0:
            return candidate
    return None


_WHOLE_DISK_DEV_RE = re.compile(r"^/dev/disk\d+$")
_PARTITION_DISK_DEV_RE = re.compile(r"^(/dev/disk\d+)s\d+(?:s\d+)*$")
_DISK_DEV_NODE_RE = re.compile(r"^/dev/disk\d+(?:s\d+)*$")

_DMG_STATUS_ATTACHED = "attached"
_DMG_STATUS_NOT_ATTACHED = "not_attached"
_DMG_STATUS_UNKNOWN = "unknown"

_DEFAULT_FORCE_DETACH_ATTEMPTS = 4
_FORCE_DETACH_MAX_BACKOFF_SECONDS = 8
_HDIUTIL_INFO_TIMEOUT_SECONDS = 15
_HDIUTIL_DETACH_TIMEOUT_SECONDS = 30
_DEFAULT_DETACH_MAX_TOTAL_SECONDS = 90.0
_MDUTIL_TIMEOUT_SECONDS = 5
_SYNC_TIMEOUT_SECONDS = 5.0
_LSOF_TIMEOUT_SECONDS = 5
_SUBPROCESS_REAP_RESERVE_SECONDS = 0.3
_DEADLINE_HANDOFF_MARGIN_SECONDS = 0.015
_DEFERRED_REAPER_MAX_ERROR_RETRIES = 3
_DEFERRED_REAPER_ERROR_BACKOFF_SECONDS = 0.02
_LSOF_MAX_LINES = 20
_LSOF_MAX_CHARS = 1500
_LSOF_MAX_BYTES = 8192

_O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
_O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)

_UNREAPED_SUBPROCESSES_LOCK = threading.Lock()
_UNREAPED_SUBPROCESSES_COND = threading.Condition(_UNREAPED_SUBPROCESSES_LOCK)
_UNREAPED_SUBPROCESSES = {}
_DEFERRED_REAPER_THREADS = set()
_DEFERRED_REAPER_ACTIVE_USERS = 0
_ATEXIT_REAPER_REGISTERED = False
_REAL_POPEN_TYPE = subprocess.Popen


class _UnconfirmedDmgDetachError(RuntimeError):
    """Raised when a mounted DMG could not be confirmed detached."""


def _warn(message):
    """Best-effort stderr warning that never raises or masks an active exception."""
    try:
        print(message, file=sys.stderr, flush=True)
    except Exception:
        pass


def _set_reaped_returncode(proc, status=None):
    """Populates `proc.returncode` after `os.waitpid` directly reaped a real `Popen`."""
    if getattr(proc, "returncode", None) is not None:
        return
    if status is not None:
        to_exitcode = getattr(os, "waitstatus_to_exitcode", None)
        if to_exitcode is not None:
            try:
                proc.returncode = to_exitcode(status)
                return
            except ValueError:
                pass
    try:
        proc.returncode = -9
    except Exception:
        pass


def _try_reap_tracked_process(proc, *, blocking=False, timeout=None):
    """Attempts to reap `proc`; returns `(reaped, errored)`.

    Returns `reaped=True` ONLY when reaping is genuinely confirmed (`proc.returncode`
    is populated, `proc.poll()` returned non-None, or `os.waitpid` confirmed exit /
    `ECHILD` on a real `subprocess.Popen`). Never drops `proc` on exceptions.
    """
    if getattr(proc, "returncode", None) is not None:
        return True, False

    errored = False
    try:
        if proc.poll() is not None:
            return True, False
    except Exception:
        errored = True

    if blocking:
        try:
            if timeout is None:
                proc.wait()
            else:
                proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            pass
        except Exception:
            errored = True
        if getattr(proc, "returncode", None) is not None:
            return True, False
        try:
            if proc.poll() is not None:
                return True, False
        except Exception:
            errored = True

    if isinstance(proc, _REAL_POPEN_TYPE):
        pid = getattr(proc, "pid", None)
        if isinstance(pid, int) and not isinstance(pid, bool) and pid > 0:
            try:
                reaped_pid, status = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError as error:
                if error.errno == errno.ECHILD:
                    _set_reaped_returncode(proc)
                    return True, False
                errored = True
            except OSError:
                errored = True
            else:
                if reaped_pid == pid:
                    _set_reaped_returncode(proc, status)
                    return True, False

    if getattr(proc, "returncode", None) is not None:
        return True, False
    return False, errored


def _reap_tracked_subprocesses():
    """Non-blocking sweep of deferred-reap subprocesses; removes ONLY confirmed-reaped entries."""
    with _UNREAPED_SUBPROCESSES_LOCK:
        pending = list(_UNREAPED_SUBPROCESSES.items())
    reaped_ids = []
    for key, proc in pending:
        reaped, _ = _try_reap_tracked_process(proc, blocking=False)
        if reaped:
            reaped_ids.append(key)
    if reaped_ids:
        with _UNREAPED_SUBPROCESSES_LOCK:
            for key in reaped_ids:
                _UNREAPED_SUBPROCESSES.pop(key, None)


def _atexit_reap_tracked_subprocesses():
    """Process-exit safety net that drains any tracked unreaped subprocesses."""
    with _UNREAPED_SUBPROCESSES_LOCK:
        pending = list(_UNREAPED_SUBPROCESSES.items())
    for key, proc in pending:
        try:
            reaped, _ = _try_reap_tracked_process(proc, blocking=False)
            if not reaped:
                try:
                    proc.kill()
                except Exception:
                    pass
                reaped, _ = _try_reap_tracked_process(proc, blocking=True, timeout=1.0)
            if reaped:
                with _UNREAPED_SUBPROCESSES_LOCK:
                    _UNREAPED_SUBPROCESSES.pop(key, None)
        except Exception:
            pass


def _ensure_atexit_reaper_registered_locked():
    """Registers the process-wide `atexit` drain hook once idempotently (caller holds lock)."""
    global _ATEXIT_REAPER_REGISTERED
    if not _ATEXIT_REAPER_REGISTERED:
        atexit.register(_atexit_reap_tracked_subprocesses)
        _ATEXIT_REAPER_REGISTERED = True


def _singleton_reaper_loop():
    """Bounded singleton daemon reaper that drains `_UNREAPED_SUBPROCESSES`."""
    current = threading.current_thread()
    error_counts = {}
    stalled_keys = set()
    try:
        while True:
            with _UNREAPED_SUBPROCESSES_COND:
                live_keys = set(_UNREAPED_SUBPROCESSES.keys())
                stalled_keys.intersection_update(live_keys)
                for stale_key in list(error_counts.keys()):
                    if stale_key not in live_keys:
                        error_counts.pop(stale_key, None)
                actionable = [
                    (key, proc)
                    for key, proc in _UNREAPED_SUBPROCESSES.items()
                    if key not in stalled_keys
                ]
                if not actionable:
                    if _DEFERRED_REAPER_ACTIVE_USERS > 0:
                        _UNREAPED_SUBPROCESSES_COND.wait(timeout=0.5)
                        continue
                    # Remove self while holding the lock before returning so a concurrent
                    # caller never mistakes an exiting reaper for an active singleton.
                    _DEFERRED_REAPER_THREADS.discard(current)
                    return

            need_error_backoff = False
            for key, proc in actionable:
                # Keep each wait slice bounded so a slow/D-state child never starves
                # reaping of other deferred children in the singleton reaper.
                wait_slice = 0.1 if len(actionable) == 1 else 0.05
                reaped, errored = _try_reap_tracked_process(
                    proc, blocking=True, timeout=wait_slice
                )
                if reaped:
                    with _UNREAPED_SUBPROCESSES_LOCK:
                        _UNREAPED_SUBPROCESSES.pop(key, None)
                    error_counts.pop(key, None)
                    stalled_keys.discard(key)
                    continue
                if errored:
                    attempts = error_counts.get(key, 0) + 1
                    error_counts[key] = attempts
                    if attempts >= _DEFERRED_REAPER_MAX_ERROR_RETRIES:
                        stalled_keys.add(key)
                        pid = getattr(proc, "pid", None)
                        _warn(
                            f"warning: deferred reaper encountered repeated errors waiting "
                            f"on pid={pid}; keeping process tracked for sweep/atexit reaping"
                        )
                    else:
                        need_error_backoff = True

            if need_error_backoff:
                with _UNREAPED_SUBPROCESSES_COND:
                    _UNREAPED_SUBPROCESSES_COND.wait(
                        timeout=_DEFERRED_REAPER_ERROR_BACKOFF_SECONDS
                    )
    finally:
        with _UNREAPED_SUBPROCESSES_LOCK:
            _DEFERRED_REAPER_THREADS.discard(current)


def _ensure_singleton_reaper_started_locked():
    """Ensures the bounded singleton reaper thread is running (caller holds lock).

    Publishes the thread into `_DEFERRED_REAPER_THREADS` ONLY after `start()`
    succeeds so concurrent joiners can never observe an unstarted thread.
    Returns `None` on success or the caught `(RuntimeError, OSError)`.
    """
    dead = [t for t in _DEFERRED_REAPER_THREADS if not t.is_alive()]
    for thread in dead:
        _DEFERRED_REAPER_THREADS.discard(thread)
    if _DEFERRED_REAPER_THREADS:
        return None
    reaper = threading.Thread(
        target=_singleton_reaper_loop,
        name="linger-dmg-reaper",
        daemon=True,
    )
    try:
        reaper.start()
    except (RuntimeError, OSError) as error:
        return error
    _DEFERRED_REAPER_THREADS.add(reaper)
    return None


def _acquire_deferred_reaper(context_label):
    """Ensures the bounded singleton reaper is ready BEFORE spawning an optional subprocess."""
    global _DEFERRED_REAPER_ACTIVE_USERS
    _reap_tracked_subprocesses()
    with _UNREAPED_SUBPROCESSES_COND:
        _ensure_atexit_reaper_registered_locked()
        _DEFERRED_REAPER_ACTIVE_USERS += 1
        start_error = _ensure_singleton_reaper_started_locked()
        if start_error is not None:
            _DEFERRED_REAPER_ACTIVE_USERS = max(0, _DEFERRED_REAPER_ACTIVE_USERS - 1)
    if start_error is not None:
        _warn(
            f"warning: skipping optional {context_label} subprocess because deferred "
            f"reaper thread could not start: {start_error}"
        )
        return False
    return True


def _release_deferred_reaper():
    """Releases an optional subprocess reservation and notifies the singleton reaper."""
    global _DEFERRED_REAPER_ACTIVE_USERS
    with _UNREAPED_SUBPROCESSES_COND:
        _DEFERRED_REAPER_ACTIVE_USERS = max(0, _DEFERRED_REAPER_ACTIVE_USERS - 1)
        _UNREAPED_SUBPROCESSES_COND.notify_all()
    _reap_tracked_subprocesses()


def _track_unreaped_process(proc):
    """Records a killed-but-unreaped child and wakes/starts the bounded singleton reaper.

    Always keeps `proc` in `_UNREAPED_SUBPROCESSES` until reaping is genuinely
    confirmed, even if starting the background thread fails.
    """
    key = id(proc)
    pid = getattr(proc, "pid", None)
    with _UNREAPED_SUBPROCESSES_COND:
        _ensure_atexit_reaper_registered_locked()
        already_tracked = key in _UNREAPED_SUBPROCESSES
        _UNREAPED_SUBPROCESSES[key] = proc
        start_error = _ensure_singleton_reaper_started_locked()
        _UNREAPED_SUBPROCESSES_COND.notify_all()

    if not already_tracked:
        _warn(
            f"warning: subprocess pid={pid} remained unreaped after kill within detach "
            "deadline; deferring reap to background daemon thread"
        )
    if start_error is not None:
        _warn(
            f"warning: failed to start deferred reaper thread for pid={pid} "
            f"({start_error}); keeping process tracked for sweep/atexit reaping"
        )


def _wait_for_deferred_reapers(timeout=2.0):
    """Best-effort wait for active background deferred-reap threads."""
    end = time.monotonic() + max(0.0, float(timeout))
    while True:
        with _UNREAPED_SUBPROCESSES_LOCK:
            threads = list(_DEFERRED_REAPER_THREADS)
        if not threads:
            break
        remaining = end - time.monotonic()
        if remaining <= 0:
            break
        for thread in threads:
            left = end - time.monotonic()
            if left <= 0:
                break
            thread.join(timeout=left)
    _reap_tracked_subprocesses()


def _reap_subprocess(
    proc,
    *,
    deadline,
    monotonic,
    reap_reserve=_SUBPROCESS_REAP_RESERVE_SECONDS,
    graceful=False,
):
    """Stops and reaps a subprocess strictly within `deadline`.

    Clamps post-kill waiting strictly to real remaining time minus
    `_DEADLINE_HANDOFF_MARGIN_SECONDS` so real-clock handoff and unwinding stay
    strictly within `deadline`. If a killed child still has not exited when the
    margin is reached, explicitly tracks it in the bounded singleton deferred
    reaper (with sweep/`atexit` fallback) so no zombie is abandoned silently.
    """
    _reap_tracked_subprocesses()
    reaped, _ = _try_reap_tracked_process(proc, blocking=False)
    if reaped:
        return
    reap_cap = max(0.0, float(reap_reserve))
    if graceful:
        if deadline is None:
            grace_wait = 0.1
        else:
            grace_wait = (deadline - reap_cap) - monotonic()
        if grace_wait > 0:
            try:
                proc.wait(timeout=min(0.1, grace_wait))
            except (subprocess.TimeoutExpired, OSError):
                pass
    reaped, _ = _try_reap_tracked_process(proc, blocking=False)
    if not reaped:
        try:
            proc.kill()
        except OSError:
            pass
        if deadline is None:
            reap_wait = reap_cap if reap_cap > 0 else _SUBPROCESS_REAP_RESERVE_SECONDS
        else:
            remaining = deadline - monotonic()
            available_wait = remaining - _DEADLINE_HANDOFF_MARGIN_SECONDS
            if available_wait > 0:
                reap_wait = (
                    min(reap_cap, available_wait) if reap_cap > 0 else available_wait
                )
            else:
                reap_wait = 0.0
        if reap_wait > 0:
            try:
                proc.wait(timeout=reap_wait)
            except (subprocess.TimeoutExpired, OSError):
                pass
        reaped, _ = _try_reap_tracked_process(proc, blocking=False)
        if not reaped:
            _track_unreaped_process(proc)


def _flush_filesystem_buffers(
    *,
    deadline=None,
    monotonic_fn=None,
    timeout=_SYNC_TIMEOUT_SECONDS,
    reap_reserve=_SUBPROCESS_REAP_RESERVE_SECONDS,
):
    """Best-effort abortable kernel filesystem buffer flush bounded by deadline.

    Ensures the bounded singleton deferred reaper is ready before launching the
    optional `sync` subprocess so a slow or stalled flush never blocks past the
    detach budget and never leaves an unreaped child. Non-fatal.
    """
    sync_bin = shutil.which("sync")
    if not sync_bin and os.path.isfile("/bin/sync"):
        sync_bin = "/bin/sync"
    if not sync_bin:
        return False

    monotonic = time.monotonic if monotonic_fn is None else monotonic_fn
    local_deadline = monotonic() + max(0.0, float(timeout))
    effective_deadline = (
        min(float(deadline), local_deadline) if deadline is not None else local_deadline
    )
    reserve = max(0.0, float(reap_reserve))
    work_deadline = effective_deadline - reserve
    if (work_deadline - monotonic()) <= 0:
        return False

    if not _acquire_deferred_reaper("sync flush"):
        return False

    completed = False
    try:
        if (work_deadline - monotonic()) <= 0:
            return False
        try:
            proc = subprocess.Popen(
                [sync_bin],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except (OSError, subprocess.SubprocessError) as error:
            _warn(f"warning: failed to start sync flush ({sync_bin}): {error}")
            return False

        try:
            wait_timeout = work_deadline - monotonic()
            if wait_timeout > 0:
                proc.wait(timeout=wait_timeout)
                completed = proc.returncode == 0
        except subprocess.TimeoutExpired:
            completed = False
        except (OSError, subprocess.SubprocessError):
            completed = False
        finally:
            _reap_subprocess(
                proc,
                deadline=effective_deadline,
                monotonic=monotonic,
                reap_reserve=reserve,
                graceful=False,
            )
    finally:
        _release_deferred_reaper()
    return completed


def _coerce_path_str(path):
    """Converts a str/bytes/os.PathLike path to str, or returns None if invalid/empty."""
    if path is None:
        return None
    try:
        raw = os.fspath(path)
    except TypeError:
        return None
    if isinstance(raw, bytes):
        raw = os.fsdecode(raw)
    if not isinstance(raw, str) or not raw:
        return None
    return raw


def _is_device_target(path):
    """Returns True if exact unstripped path (raw, normpath, abspath, realpath, or stat) targets a device."""
    raw = _coerce_path_str(path)
    if not raw or not raw.strip():
        return False

    exact_candidates = [raw]
    for transform in (os.path.normpath, os.path.abspath, os.path.realpath):
        try:
            exact_candidates.append(transform(raw))
        except OSError:
            pass

    textual_candidates = list(exact_candidates)
    # Also check whitespace-stripped string ONLY for textual /dev/* matching
    # (never substituting stripped for exact unstripped realpath/stat inspection).
    stripped = raw.strip()
    if stripped != raw:
        textual_candidates.append(stripped)
        try:
            textual_candidates.append(os.path.normpath(stripped))
        except OSError:
            pass

    for candidate in textual_candidates:
        collapsed = (
            "/" + candidate.lstrip("/") if candidate.startswith("/") else candidate
        )
        if _normalize_disk_device(collapsed) is not None:
            return True
        if (
            collapsed == "/dev"
            or collapsed.startswith("/dev/")
            or collapsed == "/private/dev"
            or collapsed.startswith("/private/dev/")
        ):
            return True

    seen_stat = set()
    for target in exact_candidates:
        if target in seen_stat:
            continue
        seen_stat.add(target)
        for stat_fn in (os.lstat, os.stat):
            try:
                mode = stat_fn(target).st_mode
            except OSError:
                continue
            if stat.S_ISBLK(mode) or stat.S_ISCHR(mode):
                return True
    return False


def _stat_verified_mountpoint(mountpoint, *, expected_stat=None):
    """Verifies mountpoint is a real non-symlink mounted directory matching expected_stat if given.

    Returns `(real_mountpoint, lstat_result)` on success, or `(None, None)` fail-closed.
    """
    mp_path = _coerce_path_str(mountpoint)
    if not mp_path:
        return None, None
    try:
        mp_stat = os.lstat(mp_path)
    except OSError:
        return None, None
    if stat.S_ISLNK(mp_stat.st_mode) or not stat.S_ISDIR(mp_stat.st_mode):
        return None, None
    if expected_stat is not None and (
        mp_stat.st_dev != expected_stat.st_dev
        or mp_stat.st_ino != expected_stat.st_ino
    ):
        return None, None
    try:
        if not os.path.ismount(mp_path):
            return None, None
    except OSError:
        return None, None
    return os.path.realpath(mp_path), mp_stat


def _verify_mounted_dmg_mountpoint_with_status(
    mountpoint,
    *,
    image_path=None,
    timeout=_HDIUTIL_INFO_TIMEOUT_SECONDS,
    expected_stat=None,
):
    """Verifies mountpoint is a real non-symlink mounted directory (and bound to image_path if given).

    Returns `(real_mp, mp_stat, ownership_status, verified_dev, detail)`.
    """
    real_mp, mp_stat = _stat_verified_mountpoint(
        mountpoint, expected_stat=expected_stat
    )
    if not real_mp or mp_stat is None:
        return None, None, None, None, ""
    if image_path is not None:
        status, verified_dev, detail, _, mount_points = _inspect_attached_dmg(
            image_path, timeout=timeout
        )
        if status != _DMG_STATUS_ATTACHED or not verified_dev:
            return None, None, status, verified_dev, detail
        if real_mp not in mount_points:
            return None, None, _DMG_STATUS_ATTACHED, verified_dev, ""
        return real_mp, mp_stat, _DMG_STATUS_ATTACHED, verified_dev, ""
    return real_mp, mp_stat, None, None, ""


def _verify_mounted_dmg_mountpoint(
    mountpoint,
    *,
    image_path=None,
    timeout=_HDIUTIL_INFO_TIMEOUT_SECONDS,
    expected_stat=None,
):
    """Verifies mountpoint is a real non-symlink mounted directory (and belongs to image_path if given).

    Returns `(real_mountpoint, lstat_result)` on success, or `(None, None)` fail-closed.
    """
    real_mp, mp_stat, _, _, _ = _verify_mounted_dmg_mountpoint_with_status(
        mountpoint,
        image_path=image_path,
        timeout=timeout,
        expected_stat=expected_stat,
    )
    return real_mp, mp_stat


def _run_mdutil_disable(real_mp, *, timeout=_MDUTIL_TIMEOUT_SECONDS, mdutil_bin=None):
    """Invokes `mdutil -i off` against an already-verified mountpoint path. Non-fatal."""
    executable = mdutil_bin if mdutil_bin is not None else shutil.which("mdutil")
    if not real_mp or not executable:
        return False
    bounded_timeout = float(timeout)
    if bounded_timeout <= 0:
        return False
    try:
        result = subprocess.run(
            [executable, "-i", "off", real_mp],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=bounded_timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        _warn(f"warning: mdutil -i off {real_mp} failed: {error}")
        return False
    return result.returncode == 0


def _disable_spotlight_for_mount(
    mountpoint,
    *,
    image_path=None,
    expected_stat=None,
    info_timeout=_HDIUTIL_INFO_TIMEOUT_SECONDS,
    mdutil_timeout=_MDUTIL_TIMEOUT_SECONDS,
    deadline=None,
    monotonic_fn=None,
    fail_closed=False,
    return_status=False,
):
    """Best-effort request for Spotlight (mds/mds_stores) to disengage a verified mounted DMG.

    Resolves `mdutil` ONCE before mount verification, verifies `mountpoint` is a
    real non-symlink mounted directory bound to canonical `image_path` (when
    provided), and immediately after the final mount-identity re-verification
    launches the pre-resolved `mdutil` executable with zero intervening lookups.
    When `fail_closed=True`, uncertain ownership (`unknown`, timeout, or missing
    validated `/dev/diskN`) raises `_UnconfirmedDmgDetachError`.
    """
    def _finish(ran_ok, status):
        return (ran_ok, status) if return_status else ran_ok

    mdutil_bin = shutil.which("mdutil")
    if not mdutil_bin:
        return _finish(False, None)

    monotonic = time.monotonic if monotonic_fn is None else monotonic_fn
    effective_info_timeout = info_timeout
    if deadline is not None:
        effective_info_timeout = _remaining_budget_timeout(
            info_timeout, deadline, monotonic
        )
        if effective_info_timeout is None:
            if fail_closed:
                raise _UnconfirmedDmgDetachError(
                    f"Timed out verifying Spotlight mount for DMG {image_path or mountpoint}: "
                    "wall-clock budget expired"
                )
            return _finish(False, _DMG_STATUS_UNKNOWN if image_path is not None else None)

    real_mp, mp_stat, status, verified_dev, detail = (
        _verify_mounted_dmg_mountpoint_with_status(
            mountpoint,
            image_path=image_path,
            timeout=effective_info_timeout,
            expected_stat=expected_stat,
        )
    )
    if image_path is not None:
        if status == _DMG_STATUS_NOT_ATTACHED:
            return _finish(False, _DMG_STATUS_NOT_ATTACHED)
        if status is not None and (status != _DMG_STATUS_ATTACHED or not verified_dev):
            if fail_closed:
                raise _UnconfirmedDmgDetachError(
                    f"Refusing hdiutil detach -force for {image_path} "
                    f"(status={status}): {detail or 'missing validated /dev/diskN device'}"
                )
            return _finish(False, status)
    if not real_mp or mp_stat is None:
        return _finish(False, status)

    effective_mdutil_timeout = mdutil_timeout
    if deadline is not None:
        effective_mdutil_timeout = _remaining_budget_timeout(
            mdutil_timeout, deadline, monotonic
        )
        if effective_mdutil_timeout is None:
            if fail_closed:
                raise _UnconfirmedDmgDetachError(
                    f"Timed out before running mdutil for DMG {image_path or mountpoint}: "
                    "wall-clock budget expired"
                )
            return _finish(False, status)

    # Final mount-identity re-verification immediately before launching the
    # pre-resolved `mdutil_bin` (zero `which()` or other lookups in between).
    recheck_mp, _ = _stat_verified_mountpoint(mountpoint, expected_stat=mp_stat)
    if not recheck_mp or recheck_mp != real_mp:
        return _finish(False, status)

    return _finish(
        _run_mdutil_disable(
            real_mp, timeout=effective_mdutil_timeout, mdutil_bin=mdutil_bin
        ),
        status,
    )


def _suppress_dmg_indexing(
    mountpoint,
    *,
    image_path=None,
    info_timeout=_HDIUTIL_INFO_TIMEOUT_SECONDS,
    mdutil_timeout=_MDUTIL_TIMEOUT_SECONDS,
):
    """Prevents Spotlight and FSEvents from indexing a verified mounted RW staging DMG.

    Verifies `mountpoint` is a real non-symlink mounted directory belonging to
    `image_path` (when provided), creates `.metadata_never_index` and
    `.fseventsd/no_log` via `dir_fd` + `O_NOFOLLOW` so symlinks can never redirect
    writes outside the mount, and re-verifies mountpoint identity after closing
    `dir_fd` before requesting best-effort `mdutil -i off`. Non-fatal.
    """
    real_mp, mp_stat = _verify_mounted_dmg_mountpoint(
        mountpoint, image_path=image_path, timeout=info_timeout
    )
    if not real_mp or mp_stat is None:
        return False

    mnt_fd = None
    verified_fd_stat = None
    try:
        mnt_fd = os.open(mountpoint, os.O_RDONLY | _O_DIRECTORY | _O_NOFOLLOW)
        fd_stat = os.fstat(mnt_fd)
        if fd_stat.st_dev != mp_stat.st_dev or fd_stat.st_ino != mp_stat.st_ino:
            _warn(
                f"warning: refusing to write indexing markers in {mountpoint}: "
                "mountpoint identity changed"
            )
            return False
        verified_fd_stat = fd_stat

        try:
            marker_fd = os.open(
                ".metadata_never_index",
                os.O_CREAT | os.O_WRONLY | _O_NOFOLLOW,
                0o644,
                dir_fd=mnt_fd,
            )
            os.close(marker_fd)
        except OSError as error:
            _warn(
                f"warning: failed to write {os.path.join(real_mp, '.metadata_never_index')}: {error}"
            )

        fsevents_fd = None
        try:
            try:
                os.mkdir(".fseventsd", 0o755, dir_fd=mnt_fd)
            except FileExistsError:
                pass
            fsevents_fd = os.open(
                ".fseventsd",
                os.O_RDONLY | _O_DIRECTORY | _O_NOFOLLOW,
                dir_fd=mnt_fd,
            )
            fsev_stat = os.fstat(fsevents_fd)
            if fsev_stat.st_dev != fd_stat.st_dev:
                raise OSError(".fseventsd resides on a different filesystem")
            no_log_fd = os.open(
                "no_log",
                os.O_CREAT | os.O_WRONLY | _O_NOFOLLOW,
                0o644,
                dir_fd=fsevents_fd,
            )
            os.close(no_log_fd)
        except OSError as error:
            _warn(
                f"warning: failed to write {os.path.join(real_mp, '.fseventsd', 'no_log')}: {error}"
            )
        finally:
            if fsevents_fd is not None:
                try:
                    os.close(fsevents_fd)
                except OSError:
                    pass
    except OSError as error:
        _warn(f"warning: failed to open mountpoint {mountpoint} for indexing opt-out: {error}")
        return False
    finally:
        if mnt_fd is not None:
            try:
                os.close(mnt_fd)
            except OSError:
                pass

    # Re-verify mount identity (lstat, ismount, (st_dev, st_ino), and fresh
    # hdiutil info binding) after closing `dir_fd` before running `mdutil -i off`.
    _disable_spotlight_for_mount(
        mountpoint,
        image_path=image_path,
        expected_stat=verified_fd_stat,
        info_timeout=info_timeout,
        mdutil_timeout=mdutil_timeout,
        fail_closed=False,
    )
    return True


def _truncate_diagnostic_output(
    text,
    *,
    max_lines=_LSOF_MAX_LINES,
    max_chars=_LSOF_MAX_CHARS,
    force_truncated=False,
):
    """Bounds multi-line diagnostic output so error messages and CI logs stay concise."""
    if not text:
        return ""
    lines = [line.rstrip() for line in text.splitlines() if line.strip()]
    if not lines:
        return ""
    truncated = bool(force_truncated)
    if len(lines) > max_lines:
        lines = lines[:max_lines]
        truncated = True
    joined = "\n".join(lines)
    if len(joined) > max_chars:
        joined = joined[:max_chars].rstrip()
        truncated = True
    if truncated:
        joined += "\n... (truncated)"
    return joined


def _run_bounded_diagnostic_command(
    cmd,
    *,
    timeout=_LSOF_TIMEOUT_SECONDS,
    deadline=None,
    reap_reserve=_SUBPROCESS_REAP_RESERVE_SECONDS,
    max_lines=_LSOF_MAX_LINES,
    max_chars=_LSOF_MAX_CHARS,
    max_bytes=_LSOF_MAX_BYTES,
    monotonic_fn=None,
):
    """Runs a diagnostic command, reading stdout incrementally with strict memory and time caps.

    Reserves `reap_reserve` seconds inside the effective deadline BEFORE spawning
    so timed-out or truncated children are killed and reaped strictly within the
    caller's remaining budget (or deferred to a tracked daemon reaper if still
    exiting at deadline). Returns `(output, note)`.
    """
    monotonic = time.monotonic if monotonic_fn is None else monotonic_fn
    budget = max(0.0, float(timeout))
    local_deadline = monotonic() + budget
    effective_deadline = (
        min(float(deadline), local_deadline) if deadline is not None else local_deadline
    )
    reserve = max(0.0, float(reap_reserve))
    read_deadline = effective_deadline - reserve
    if (read_deadline - monotonic()) <= 0:
        return "", "diagnostics skipped: detach time budget exhausted"
    if not _acquire_deferred_reaper("diagnostic"):
        return "", "diagnostics skipped: deferred reaper unavailable"
    chunks = []
    total_bytes = 0
    truncated = False
    timed_out = False
    try:
        if (read_deadline - monotonic()) <= 0:
            return "", "diagnostics skipped: detach time budget exhausted"
        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
        except (OSError, subprocess.SubprocessError) as error:
            return "", f"{' '.join(cmd)} failed: {error}"

        selector = None
        try:
            stdout = proc.stdout
            if stdout is not None:
                fd = None
                try:
                    fd = stdout.fileno()
                except (AttributeError, OSError, ValueError):
                    fd = None

                if fd is not None:
                    selector = selectors.DefaultSelector()
                    selector.register(fd, selectors.EVENT_READ)
                    while True:
                        remaining_read = read_deadline - monotonic()
                        if remaining_read <= 0:
                            timed_out = True
                            break
                        events = selector.select(timeout=min(remaining_read, 0.05))
                        if not events:
                            if proc.poll() is not None and not selector.select(timeout=0):
                                break
                            continue
                        to_read = min(4096, max_bytes - total_bytes + 1)
                        if to_read <= 0:
                            truncated = True
                            break
                        data = os.read(fd, to_read)
                        if not data:
                            break
                        if total_bytes + len(data) > max_bytes:
                            keep = max_bytes - total_bytes
                            if keep > 0:
                                chunks.append(data[:keep])
                            total_bytes = max_bytes
                            truncated = True
                            break
                        chunks.append(data)
                        total_bytes += len(data)
                        non_empty = [
                            line.rstrip()
                            for line in b"".join(chunks)
                            .decode("utf-8", errors="replace")
                            .splitlines()
                            if line.strip()
                        ]
                        if (
                            len(non_empty) > max_lines
                            or len("\n".join(non_empty)) > max_chars
                        ):
                            truncated = True
                            break
                else:
                    while True:
                        if read_deadline - monotonic() <= 0:
                            timed_out = True
                            break
                        to_read = min(4096, max_bytes - total_bytes + 1)
                        if to_read <= 0:
                            truncated = True
                            break
                        data = stdout.read(to_read)
                        if not data:
                            break
                        if isinstance(data, str):
                            data = data.encode("utf-8", errors="replace")
                        if total_bytes + len(data) > max_bytes:
                            keep = max_bytes - total_bytes
                            if keep > 0:
                                chunks.append(data[:keep])
                            total_bytes = max_bytes
                            truncated = True
                            break
                        chunks.append(data)
                        total_bytes += len(data)
                        non_empty = [
                            line.rstrip()
                            for line in b"".join(chunks)
                            .decode("utf-8", errors="replace")
                            .splitlines()
                            if line.strip()
                        ]
                        if (
                            len(non_empty) > max_lines
                            or len("\n".join(non_empty)) > max_chars
                        ):
                            truncated = True
                            break
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            return "", f"{' '.join(cmd)} failed: {error}"
        finally:
            if selector is not None:
                try:
                    selector.close()
                except Exception:
                    pass
            if proc.stdout is not None:
                try:
                    proc.stdout.close()
                except Exception:
                    pass
            _reap_subprocess(
                proc,
                deadline=effective_deadline,
                monotonic=monotonic,
                reap_reserve=reserve,
                graceful=(not truncated and not timed_out),
            )
    finally:
        _release_deferred_reaper()

    raw_text = b"".join(chunks).decode("utf-8", errors="replace")
    output = _truncate_diagnostic_output(
        raw_text,
        max_lines=max_lines,
        max_chars=max_chars,
        force_truncated=truncated or timed_out,
    )
    if output:
        return output, ""
    if timed_out:
        return "", f"{' '.join(cmd)} timed out after {timeout:.1f}s"
    return "", ""


def _collect_dmg_busy_diagnostics(
    mountpoint,
    *,
    image_path=None,
    info_timeout=_HDIUTIL_INFO_TIMEOUT_SECONDS,
    timeout=_LSOF_TIMEOUT_SECONDS,
    deadline=None,
    reap_reserve=_SUBPROCESS_REAP_RESERVE_SECONDS,
    monotonic_fn=None,
):
    """Collects a bounded, best-effort summary of processes holding a busy DMG open.

    Shares the caller's absolute `deadline` (if provided) and reserves
    `reap_reserve` seconds before spawning `lsof` so diagnostics and child
    reaping never push total elapsed time past the detach budget. Never raises.
    """
    monotonic = time.monotonic if monotonic_fn is None else monotonic_fn
    reserve = max(0.0, float(reap_reserve))
    if deadline is not None and (deadline - monotonic()) <= reserve:
        return "diagnostics skipped: detach time budget exhausted"
    if not shutil.which("lsof"):
        return ""

    commands = []
    if image_path is not None:
        effective_info_timeout = float(info_timeout)
        if deadline is not None:
            remaining = deadline - monotonic()
            if remaining <= reserve:
                return "diagnostics skipped: detach time budget exhausted"
            effective_info_timeout = min(effective_info_timeout, remaining)
        status, _, _, dev_entries, mount_points = _inspect_attached_dmg(
            image_path, timeout=effective_info_timeout
        )
        if deadline is not None and (deadline - monotonic()) <= reserve:
            return "diagnostics skipped: detach time budget exhausted"
        if status != _DMG_STATUS_ATTACHED:
            return ""

        candidate_mps = []
        mp_hint = _coerce_path_str(mountpoint)
        if mp_hint:
            real_hint = os.path.realpath(mp_hint)
            if real_hint in mount_points:
                candidate_mps.append(mp_hint)
        for mp in mount_points:
            if all(os.path.realpath(existing) != mp for existing in candidate_mps):
                candidate_mps.append(mp)

        for mp in candidate_mps:
            verified_mp, _ = _verify_mounted_dmg_mountpoint(mp)
            if verified_mp:
                commands.append(["lsof", "-nP", "+f", "--", verified_mp])

        dev_targets = [dev for dev in dev_entries if os.path.exists(dev)]
        if dev_targets:
            commands.append(["lsof", "-nP", "--", *dev_targets])
    else:
        verified_mp, _ = _verify_mounted_dmg_mountpoint(mountpoint)
        if verified_mp:
            commands.append(["lsof", "-nP", "+f", "--", verified_mp])

    if not commands:
        return ""

    local_lsof_deadline = monotonic() + max(0.0, float(timeout))
    diag_deadline = (
        min(float(deadline), local_lsof_deadline)
        if deadline is not None
        else local_lsof_deadline
    )
    notes = []
    for cmd in commands:
        cmd_timeout = diag_deadline - monotonic()
        if cmd_timeout <= reserve:
            if not notes:
                notes.append("diagnostics skipped: detach time budget exhausted")
            break
        output, note = _run_bounded_diagnostic_command(
            cmd,
            timeout=cmd_timeout,
            deadline=diag_deadline,
            reap_reserve=reserve,
            monotonic_fn=monotonic,
        )
        if output:
            return output
        if note:
            notes.append(note)
    return "; ".join(notes)


def _decode_process_output(data):
    if not data:
        return ""
    if isinstance(data, bytes):
        return data.decode("utf-8", errors="replace").strip()
    return str(data).strip()


def _parse_plist_output(raw_output, label):
    """Parses XML/binary plist output from hdiutil, warning on malformed payloads."""
    if not raw_output:
        return None
    raw = raw_output.encode("utf-8") if isinstance(raw_output, str) else bytes(raw_output)
    if not raw.startswith(b"bplist00"):
        xml_start = raw.find(b"<?xml")
        if xml_start > 0:
            raw = raw[xml_start:]
    try:
        return plistlib.loads(raw)
    except (
        plistlib.InvalidFileException,
        xml.parsers.expat.ExpatError,
        ValueError,
        TypeError,
    ) as error:
        _warn(f"warning: failed to parse {label} plist output: {error}")
        return None


def _normalize_disk_device(dev_entry):
    """Returns a validated whole-disk /dev/diskN device entry, or None."""
    if not isinstance(dev_entry, str):
        return None
    cleaned = dev_entry.strip()
    if _WHOLE_DISK_DEV_RE.match(cleaned):
        return cleaned
    match = _PARTITION_DISK_DEV_RE.match(cleaned)
    if match:
        return match.group(1)
    return None


def _select_whole_disk_dev_entry(entities):
    """Selects a validated backing whole-disk /dev/diskN device entry from hdiutil system-entities."""
    if not isinstance(entities, list):
        return None
    parsed = []
    for entity in entities:
        if not isinstance(entity, dict):
            continue
        dev_entry = entity.get("dev-entry")
        if not isinstance(dev_entry, str):
            continue
        cleaned = dev_entry.strip()
        if not cleaned:
            continue
        hints = (
            str(entity.get("content-hint") or ""),
            str(entity.get("unmapped-content-hint") or ""),
        )
        parsed.append((cleaned, hints))
    for dev_entry, hints in parsed:
        if _WHOLE_DISK_DEV_RE.match(dev_entry) and any(
            hint.endswith("_partition_scheme") for hint in hints
        ):
            return dev_entry
    for dev_entry, _ in parsed:
        if _WHOLE_DISK_DEV_RE.match(dev_entry):
            return dev_entry
    for dev_entry, _ in parsed:
        normalized = _normalize_disk_device(dev_entry)
        if normalized:
            return normalized
    return None


def _parse_attached_dmg_device(plist_output):
    """Extracts the whole-disk /dev/diskN device entry from `hdiutil attach -plist` stdout."""
    payload = _parse_plist_output(plist_output, "hdiutil attach -plist")
    if not isinstance(payload, dict):
        return None
    return _select_whole_disk_dev_entry(payload.get("system-entities"))


def _collect_entity_disk_nodes_and_mountpoints(entities):
    """Extracts validated `/dev/disk*` device nodes and canonical mountpoints from system-entities."""
    if not isinstance(entities, list):
        return (), ()
    dev_nodes = []
    seen_devs = set()
    mount_points = []
    seen_mps = set()
    for entity in entities:
        if not isinstance(entity, dict):
            continue
        dev_entry = entity.get("dev-entry")
        if isinstance(dev_entry, str):
            cleaned = dev_entry.strip()
            if _DISK_DEV_NODE_RE.match(cleaned) and cleaned not in seen_devs:
                seen_devs.add(cleaned)
                dev_nodes.append(cleaned)
        mp = entity.get("mount-point")
        if isinstance(mp, str) and mp:
            real_mp = os.path.realpath(mp)
            if real_mp not in seen_mps:
                seen_mps.add(real_mp)
                mount_points.append(real_mp)
    return tuple(dev_nodes), tuple(mount_points)


def _inspect_attached_dmg(image_path, *, timeout=_HDIUTIL_INFO_TIMEOUT_SECONDS):
    """Queries `hdiutil info -plist` with bounded timeout for an attached disk image.

    Returns a strictly 3-state 5-tuple
    `(status, dev_entry, detail, device_entries, mount_points)`:
        ("attached", "/dev/diskN" or None, detail, ("/dev/diskN", ...), ("/mp", ...)),
        ("not_attached", None, "", (), ()) ONLY when hdiutil info exits 0, parses as
            a dict with a list `images`, every entry is a dict with a non-empty string
            `image-path`, and none match canonical `os.path.realpath(image_path)`,
        ("unknown", None, reason, (), ()) otherwise (fail-closed, including timeouts).
    """
    try:
        result = subprocess.run(
            ["hdiutil", "info", "-plist"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        reason = f"hdiutil info -plist timed out after {timeout}s"
        _warn(f"warning: {reason}")
        return (_DMG_STATUS_UNKNOWN, None, reason, (), ())
    except (OSError, subprocess.SubprocessError) as error:
        reason = f"hdiutil info -plist failed: {error}"
        _warn(f"warning: {reason}")
        return (_DMG_STATUS_UNKNOWN, None, reason, (), ())

    if result.returncode != 0:
        detail = _format_detach_diagnostic(result)
        reason = f"hdiutil info -plist failed (exit {result.returncode}): {detail}"
        _warn(f"warning: {reason}")
        return (_DMG_STATUS_UNKNOWN, None, reason, (), ())
    payload = _parse_plist_output(result.stdout, "hdiutil info -plist")
    if not isinstance(payload, dict):
        return (
            _DMG_STATUS_UNKNOWN,
            None,
            "hdiutil info -plist returned unparseable or non-dict plist",
            (),
            (),
        )
    images = payload.get("images")
    if not isinstance(images, list):
        reason = "hdiutil info -plist payload is missing list 'images'"
        _warn(f"warning: {reason}")
        return (_DMG_STATUS_UNKNOWN, None, reason, (), ())

    target_real = os.path.realpath(image_path)
    matched_dev = None
    matched_without_dev = False
    matched_devs = []
    seen_devs = set()
    matched_mps = []
    seen_mps = set()
    incomplete_reason = ""
    for index, image in enumerate(images):
        if not isinstance(image, dict):
            if not incomplete_reason:
                incomplete_reason = f"hdiutil info -plist images[{index}] is not a dict"
            continue
        candidate = image.get("image-path")
        if not isinstance(candidate, str) or not candidate.strip():
            if not incomplete_reason:
                incomplete_reason = (
                    f"hdiutil info -plist images[{index}] is missing a valid image-path"
                )
            continue
        if os.path.realpath(candidate) == target_real:
            entities = image.get("system-entities")
            dev_entry = _select_whole_disk_dev_entry(entities)
            nodes, mps = _collect_entity_disk_nodes_and_mountpoints(entities)
            for node in nodes:
                if node not in seen_devs:
                    seen_devs.add(node)
                    matched_devs.append(node)
            for mp in mps:
                if mp not in seen_mps:
                    seen_mps.add(mp)
                    matched_mps.append(mp)
            if dev_entry:
                if matched_dev is None:
                    matched_dev = dev_entry
                if dev_entry not in seen_devs:
                    seen_devs.add(dev_entry)
                    matched_devs.insert(0, dev_entry)
            else:
                matched_without_dev = True

    if matched_dev is not None:
        return (
            _DMG_STATUS_ATTACHED,
            matched_dev,
            "",
            tuple(matched_devs),
            tuple(matched_mps),
        )
    if matched_without_dev:
        return (
            _DMG_STATUS_ATTACHED,
            None,
            f"attached image {image_path} has no validated /dev/diskN system-entity",
            tuple(matched_devs),
            tuple(matched_mps),
        )
    if incomplete_reason:
        _warn(f"warning: {incomplete_reason}")
        return (_DMG_STATUS_UNKNOWN, None, incomplete_reason, (), ())
    return (_DMG_STATUS_NOT_ATTACHED, None, "", (), ())


def _query_attached_dmg(image_path, *, timeout=_HDIUTIL_INFO_TIMEOUT_SECONDS):
    """Queries `hdiutil info -plist` for an attached disk image matching image_path.

    Returns a strictly 3-state tuple `(status, dev_entry, detail)`.
    """
    status, dev_entry, detail, _, _ = _inspect_attached_dmg(
        image_path, timeout=timeout
    )
    return (status, dev_entry, detail)


def _run_hdiutil_detach(
    target, *, force=False, timeout=_HDIUTIL_DETACH_TIMEOUT_SECONDS
):
    cmd = ["hdiutil", "detach"]
    if force:
        cmd.append("-force")
    cmd.append(target)
    return subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        check=False,
    )


def _format_detach_diagnostic(result):
    stderr_text = _decode_process_output(result.stderr)
    if stderr_text:
        return stderr_text
    stdout_text = _decode_process_output(result.stdout)
    return stdout_text or "(no stderr)"


def _format_timeout_diagnostic(error, label, timeout):
    stderr_text = _decode_process_output(getattr(error, "stderr", None))
    stdout_text = _decode_process_output(getattr(error, "stdout", None))
    detail = stderr_text or stdout_text
    base = f"{label} timed out after {timeout:.1f}s"
    return f"{base}: {detail}" if detail else base


def _remaining_budget_timeout(cap, deadline, monotonic):
    remaining = deadline - monotonic()
    if remaining <= _DEADLINE_HANDOFF_MARGIN_SECONDS + 1e-6:
        return None
    return min(float(cap), remaining)


def _sleep_within_budget(seconds, deadline, monotonic, sleep):
    remaining = deadline - monotonic()
    if remaining <= 0:
        return False
    delay = min(seconds, remaining)
    if delay > 0:
        sleep(delay)
    return (deadline - monotonic()) > 0


def _detach_dmg_mount(
    mountpoint,
    attempts=5,
    *,
    image_path=None,
    device=None,
    force_attempts=_DEFAULT_FORCE_DETACH_ATTEMPTS,
    sleep_fn=None,
    monotonic_fn=None,
    info_timeout=_HDIUTIL_INFO_TIMEOUT_SECONDS,
    detach_timeout=_HDIUTIL_DETACH_TIMEOUT_SECONDS,
    max_total_seconds=_DEFAULT_DETACH_MAX_TOTAL_SECONDS,
):
    """Detaches a temporary mounted DMG, retrying briefly if macOS daemons hold a handle.

    When `image_path` is provided, re-verifies the backing whole-disk `/dev/diskN`
    entry from `hdiutil info -plist` immediately before EVERY regular and `-force`
    attempt (with zero external commands in between) so a stale device number
    reassigned to another disk image is never touched, fails closed immediately on
    `unknown` or missing validated device, and enforces explicit per-command
    timeouts plus an overall wall-clock cap.
    """
    total_attempts = max(1, attempts)
    total_force_attempts = max(1, force_attempts)
    sleep = time.sleep if sleep_fn is None else sleep_fn
    monotonic = time.monotonic if monotonic_fn is None else monotonic_fn
    budget_seconds = max(0.0, float(max_total_seconds))
    deadline = monotonic() + budget_seconds

    if not image_path:
        if device is not None:
            raise ValueError(
                "detaching a disk device requires image_path so device identity "
                "can be verified via hdiutil info"
            )
        mountpoint_str = _coerce_path_str(mountpoint)
        if not mountpoint_str or not mountpoint_str.strip():
            raise _UnconfirmedDmgDetachError(
                f"Refusing detach for empty or invalid mountpoint {mountpoint!r}"
            )
        target = os.path.realpath(mountpoint_str)
        if _is_device_target(mountpoint_str) or _is_device_target(target):
            raise _UnconfirmedDmgDetachError(
                f"Refusing unverified device detach for {mountpoint!r} "
                f"(resolved={target!r}): detaching a disk device requires "
                "image_path so device identity can be verified via hdiutil info"
            )
        last_error = ""
        for attempt in range(1, total_attempts + 1):
            cmd_timeout = _remaining_budget_timeout(detach_timeout, deadline, monotonic)
            if cmd_timeout is None:
                raise _UnconfirmedDmgDetachError(
                    f"Timed out detaching DMG {target} after {budget_seconds:.1f}s "
                    f"budget: {last_error or 'wall-clock budget expired'}"
                )
            try:
                result = _run_hdiutil_detach(target, force=False, timeout=cmd_timeout)
            except subprocess.TimeoutExpired as error:
                last_error = _format_timeout_diagnostic(
                    error, f"hdiutil detach {target}", cmd_timeout
                )
                _warn(
                    f"hdiutil detach attempt {attempt}/{total_attempts} for {target} "
                    f"failed: {last_error}"
                )
            except (OSError, subprocess.SubprocessError) as error:
                last_error = str(error)
                _warn(
                    f"hdiutil detach attempt {attempt}/{total_attempts} for {target} "
                    f"failed: {last_error}"
                )
            else:
                if result.returncode == 0:
                    return
                last_error = _format_detach_diagnostic(result)
                _warn(
                    f"hdiutil detach attempt {attempt}/{total_attempts} for {target} "
                    f"failed (exit {result.returncode}): {last_error}"
                )
            if attempt < total_attempts:
                if not _sleep_within_budget(attempt, deadline, monotonic, sleep):
                    raise _UnconfirmedDmgDetachError(
                        f"Timed out detaching DMG {target} after {budget_seconds:.1f}s "
                        f"budget: {last_error or 'wall-clock budget expired'}"
                    )

        # Preserve single-shot legacy mountpoint-only `-force` without blind retries
        # because there is no canonical `image_path` ownership binding, and re-check
        # that neither raw nor canonicalized target resolves to a `/dev/*` device.
        force_target = os.path.realpath(mountpoint_str)
        if _is_device_target(mountpoint_str) or _is_device_target(force_target):
            raise _UnconfirmedDmgDetachError(
                f"Refusing unverified hdiutil detach -force for device target "
                f"{mountpoint!r} (resolved={force_target!r}): detaching a disk "
                "device requires image_path"
            )
        cmd_timeout = _remaining_budget_timeout(detach_timeout, deadline, monotonic)
        if cmd_timeout is None:
            raise _UnconfirmedDmgDetachError(
                f"Timed out detaching DMG {force_target} after {budget_seconds:.1f}s "
                f"budget before -force: {last_error or 'wall-clock budget expired'}"
            )
        force_exit = "error"
        force_error = ""
        try:
            force_result = _run_hdiutil_detach(
                force_target, force=True, timeout=cmd_timeout
            )
        except subprocess.TimeoutExpired as error:
            force_exit = "timeout"
            force_error = _format_timeout_diagnostic(
                error, f"hdiutil detach -force {force_target}", cmd_timeout
            )
        except (OSError, subprocess.SubprocessError) as error:
            force_error = str(error)
        else:
            if force_result.returncode == 0:
                return
            force_exit = force_result.returncode
            force_error = _format_detach_diagnostic(force_result)
        _warn(
            f"hdiutil detach -force for {force_target} failed "
            f"(exit {force_exit}): {force_error}"
        )
        holders = _collect_dmg_busy_diagnostics(
            mountpoint_str,
            timeout=_LSOF_TIMEOUT_SECONDS,
            deadline=deadline,
            monotonic_fn=monotonic,
        )
        if holders:
            _warn(f"open-file holders for {force_target}:\n{holders}")
        holder_suffix = f"; open-file holders:\n{holders}" if holders else ""
        raise _UnconfirmedDmgDetachError(
            f"Failed to detach DMG {force_target} "
            f"(exit={force_exit}): {force_error or last_error}{holder_suffix}"
        )

    last_error = ""
    last_verified_dev = None
    for attempt in range(1, total_attempts + 1):
        cmd_info_timeout = _remaining_budget_timeout(info_timeout, deadline, monotonic)
        if cmd_info_timeout is None:
            raise _UnconfirmedDmgDetachError(
                f"Timed out detaching DMG {image_path} after {budget_seconds:.1f}s "
                f"budget (last_device={last_verified_dev or device!r}): "
                f"{last_error or 'wall-clock budget expired'}"
            )
        status, verified_dev, info_detail = _query_attached_dmg(
            image_path, timeout=cmd_info_timeout
        )
        if status == _DMG_STATUS_NOT_ATTACHED:
            if attempt > 1 or last_error:
                _warn(f"hdiutil info confirms {image_path} is detached")
            return
        if status != _DMG_STATUS_ATTACHED or not verified_dev:
            raise _UnconfirmedDmgDetachError(
                f"Refusing hdiutil detach -force or further detach for {image_path} "
                f"(initial_device={device!r}, status={status}): "
                f"{info_detail or last_error or 'missing validated /dev/diskN device'}"
            )

        last_verified_dev = verified_dev
        cmd_detach_timeout = _remaining_budget_timeout(
            detach_timeout, deadline, monotonic
        )
        if cmd_detach_timeout is None:
            raise _UnconfirmedDmgDetachError(
                f"Timed out detaching DMG {image_path} after {budget_seconds:.1f}s "
                f"budget (last_device={verified_dev}): "
                f"{last_error or 'wall-clock budget expired'}"
            )
        try:
            result = _run_hdiutil_detach(
                verified_dev, force=False, timeout=cmd_detach_timeout
            )
        except subprocess.TimeoutExpired as error:
            last_error = _format_timeout_diagnostic(
                error, f"hdiutil detach {verified_dev}", cmd_detach_timeout
            )
            _warn(
                f"hdiutil detach attempt {attempt}/{total_attempts} for {verified_dev} "
                f"failed: {last_error}"
            )
        except (OSError, subprocess.SubprocessError) as error:
            last_error = str(error)
            _warn(
                f"hdiutil detach attempt {attempt}/{total_attempts} for {verified_dev} "
                f"failed: {last_error}"
            )
        else:
            if result.returncode == 0:
                post_info_timeout = _remaining_budget_timeout(
                    info_timeout, deadline, monotonic
                )
                if post_info_timeout is None:
                    raise _UnconfirmedDmgDetachError(
                        f"Timed out confirming detach of DMG {image_path} after "
                        f"{budget_seconds:.1f}s budget (last_device={verified_dev})"
                    )
                post_status, post_dev, post_detail = _query_attached_dmg(
                    image_path, timeout=post_info_timeout
                )
                if post_status == _DMG_STATUS_NOT_ATTACHED:
                    return
                if post_status != _DMG_STATUS_ATTACHED or not post_dev:
                    raise _UnconfirmedDmgDetachError(
                        f"Refusing hdiutil detach -force for {image_path} after hdiutil "
                        f"detach {verified_dev} exited 0 (status={post_status}): "
                        f"{post_detail or 'missing validated /dev/diskN device'}"
                    )
                last_error = (
                    f"DMG {image_path} is still attached as {post_dev} "
                    f"after hdiutil detach {verified_dev} exited 0"
                )
                _warn(f"warning: {last_error}")
            else:
                last_error = _format_detach_diagnostic(result)
                _warn(
                    f"hdiutil detach attempt {attempt}/{total_attempts} for {verified_dev} "
                    f"failed (exit {result.returncode}): {last_error}"
                )

        if attempt < total_attempts:
            if not _sleep_within_budget(attempt, deadline, monotonic, sleep):
                raise _UnconfirmedDmgDetachError(
                    f"Timed out detaching DMG {image_path} after {budget_seconds:.1f}s "
                    f"budget (last_device={last_verified_dev}): "
                    f"{last_error or 'wall-clock budget expired'}"
                )

    # Perform the one-time Spotlight nudge and kernel buffer flush BEFORE the
    # pre-`-force` ownership verification loop so there is zero TOCTOU window
    # between `_query_attached_dmg(image_path)` and `hdiutil detach -force`.
    # Propagate uncertain ownership (unknown/timeout/missing-device) fail-closed,
    # and short-circuit immediately if `not_attached` is already confirmed.
    if _remaining_budget_timeout(_MDUTIL_TIMEOUT_SECONDS, deadline, monotonic) is None:
        raise _UnconfirmedDmgDetachError(
            f"Timed out detaching DMG {image_path} after {budget_seconds:.1f}s "
            f"budget before -force (last_device={last_verified_dev or device!r}): "
            f"{last_error or 'wall-clock budget expired'}"
        )
    _, spotlight_status = _disable_spotlight_for_mount(
        mountpoint,
        image_path=image_path,
        info_timeout=info_timeout,
        mdutil_timeout=_MDUTIL_TIMEOUT_SECONDS,
        deadline=deadline,
        monotonic_fn=monotonic,
        fail_closed=True,
        return_status=True,
    )
    if spotlight_status == _DMG_STATUS_NOT_ATTACHED:
        _warn(
            f"hdiutil info confirms {image_path} is detached before Spotlight nudge"
        )
        return
    if (deadline - monotonic()) > _SUBPROCESS_REAP_RESERVE_SECONDS:
        _flush_filesystem_buffers(deadline=deadline, monotonic_fn=monotonic)

    # Re-verify live attachment IMMEDIATELY before EVERY -force attempt (with zero
    # external helper commands in between) so a stale device entry or unknown
    # hdiutil info state can never force-detach another disk.
    last_remaining_dev = None
    last_force_exit = "error"
    last_force_error = ""
    for force_attempt in range(1, total_force_attempts + 1):
        cmd_info_timeout = _remaining_budget_timeout(info_timeout, deadline, monotonic)
        if cmd_info_timeout is None:
            raise _UnconfirmedDmgDetachError(
                f"Timed out detaching DMG {image_path} after {budget_seconds:.1f}s "
                f"budget during -force attempt {force_attempt}/{total_force_attempts} "
                f"(last_device={last_remaining_dev or last_verified_dev or device!r}): "
                f"{last_force_error or last_error or 'wall-clock budget expired'}"
            )
        status, verified_dev, info_detail = _query_attached_dmg(
            image_path, timeout=cmd_info_timeout
        )
        if status == _DMG_STATUS_NOT_ATTACHED:
            _warn(
                f"hdiutil info confirms {image_path} is detached before -force "
                f"(attempt {force_attempt}/{total_force_attempts})"
            )
            return
        if status != _DMG_STATUS_ATTACHED or not verified_dev:
            raise _UnconfirmedDmgDetachError(
                f"Refusing hdiutil detach -force for {image_path} "
                f"(initial_device={device!r}, status={status}): "
                f"{info_detail or last_force_error or last_error or 'missing validated /dev/diskN device'}"
            )

        cmd_detach_timeout = _remaining_budget_timeout(
            detach_timeout, deadline, monotonic
        )
        if cmd_detach_timeout is None:
            raise _UnconfirmedDmgDetachError(
                f"Timed out detaching DMG {image_path} after {budget_seconds:.1f}s "
                f"budget before -force attempt {force_attempt}/{total_force_attempts} "
                f"(last_device={verified_dev}): "
                f"{last_force_error or last_error or 'wall-clock budget expired'}"
            )

        last_verified_dev = verified_dev
        force_result = None
        try:
            force_result = _run_hdiutil_detach(
                verified_dev, force=True, timeout=cmd_detach_timeout
            )
        except subprocess.TimeoutExpired as error:
            force_exit = "timeout"
            force_error = _format_timeout_diagnostic(
                error, f"hdiutil detach -force {verified_dev}", cmd_detach_timeout
            )
            _warn(
                f"hdiutil detach -force attempt {force_attempt}/{total_force_attempts} "
                f"for {verified_dev} failed: {force_error}"
            )
        except (OSError, subprocess.SubprocessError) as error:
            force_exit = "error"
            force_error = str(error)
            _warn(
                f"hdiutil detach -force attempt {force_attempt}/{total_force_attempts} "
                f"for {verified_dev} failed: {force_error}"
            )
        else:
            force_exit = force_result.returncode
            force_error = _format_detach_diagnostic(force_result)
            if force_result.returncode != 0:
                _warn(
                    f"hdiutil detach -force attempt {force_attempt}/{total_force_attempts} "
                    f"for {verified_dev} failed (exit {force_result.returncode}): {force_error}"
                )

        last_force_exit = force_exit
        last_force_error = force_error

        post_info_timeout = _remaining_budget_timeout(info_timeout, deadline, monotonic)
        if post_info_timeout is None:
            raise _UnconfirmedDmgDetachError(
                f"Timed out confirming detach of DMG {image_path} after "
                f"{budget_seconds:.1f}s budget following hdiutil detach -force "
                f"{verified_dev} (exit={force_exit}, stderr={force_error})"
            )
        post_status, remaining_dev, post_detail = _query_attached_dmg(
            image_path, timeout=post_info_timeout
        )
        if post_status == _DMG_STATUS_NOT_ATTACHED:
            if force_exit != 0:
                _warn(
                    f"hdiutil info confirms {image_path} is detached after -force "
                    f"attempt {force_attempt}/{total_force_attempts}"
                )
            return
        if post_status != _DMG_STATUS_ATTACHED or not remaining_dev:
            raise _UnconfirmedDmgDetachError(
                f"Failed to confirm DMG {image_path} is detached after hdiutil detach -force "
                f"{verified_dev} (exit={force_exit}, stderr={force_error}, status={post_status}): "
                f"{post_detail or last_error or 'missing validated /dev/diskN device'}"
            )

        if force_exit == 0 and force_attempt == total_force_attempts:
            if _sleep_within_budget(0.5, deadline, monotonic, sleep):
                settle_timeout = _remaining_budget_timeout(
                    info_timeout, deadline, monotonic
                )
                if settle_timeout is not None:
                    post_status, remaining_dev, post_detail = _query_attached_dmg(
                        image_path, timeout=settle_timeout
                    )
                    if post_status == _DMG_STATUS_NOT_ATTACHED:
                        return
                    if post_status != _DMG_STATUS_ATTACHED or not remaining_dev:
                        raise _UnconfirmedDmgDetachError(
                            f"Failed to confirm DMG {image_path} is detached after hdiutil "
                            f"detach -force {verified_dev} (exit={force_exit}, "
                            f"stderr={force_error}, status={post_status}): "
                            f"{post_detail or last_error or 'missing validated /dev/diskN device'}"
                        )

        last_remaining_dev = remaining_dev
        if force_attempt < total_force_attempts:
            backoff = min(2 ** (force_attempt - 1), _FORCE_DETACH_MAX_BACKOFF_SECONDS)
            if not _sleep_within_budget(backoff, deadline, monotonic, sleep):
                raise _UnconfirmedDmgDetachError(
                    f"Timed out detaching DMG {image_path} after {budget_seconds:.1f}s "
                    f"budget (still attached as {remaining_dev}, last_device={verified_dev}, "
                    f"exit={force_exit}, stderr={force_error})"
                )

    reported_dev = last_remaining_dev or last_verified_dev
    holders = _collect_dmg_busy_diagnostics(
        mountpoint,
        image_path=image_path,
        info_timeout=info_timeout,
        timeout=_LSOF_TIMEOUT_SECONDS,
        deadline=deadline,
        monotonic_fn=monotonic,
    )
    if holders:
        _warn(f"open-file holders for {image_path} ({reported_dev}):\n{holders}")
    holder_suffix = f"; open-file holders:\n{holders}" if holders else ""
    raise _UnconfirmedDmgDetachError(
        f"DMG {image_path} is still attached as {reported_dev} "
        f"after {total_force_attempts} hdiutil detach -force attempts "
        f"(last_device={last_verified_dev}, exit={last_force_exit}, "
        f"stderr={last_force_error}){holder_suffix}"
    )


def _remove_empty_mountpoint(mountpoint, expected_stat):
    """Non-recursively removes mountpoint only if it is still the same unmounted directory."""
    try:
        current_stat = os.lstat(mountpoint)
        if stat.S_ISLNK(current_stat.st_mode) or not stat.S_ISDIR(current_stat.st_mode):
            _warn(
                f"warning: refusing to remove mountpoint {mountpoint}: path is no longer a directory"
            )
            return False
        if os.path.ismount(mountpoint):
            _warn(
                f"warning: refusing to remove mountpoint {mountpoint}: a volume is mounted there"
            )
            return False
        if (
            current_stat.st_dev != expected_stat.st_dev
            or current_stat.st_ino != expected_stat.st_ino
        ):
            _warn(
                f"warning: refusing to remove mountpoint {mountpoint}: directory identity changed"
            )
            return False
        os.rmdir(mountpoint)
    except FileNotFoundError:
        return True
    except OSError as error:
        _warn(
            f"warning: failed to inspect or remove mountpoint {mountpoint}: {error}"
        )
        return False
    return True


def _diskutil_supports_image_create():
    """Returns True on macOS 26+ where DiskImages2 `diskutil image create` exists."""
    if sys.platform != "darwin" or not shutil.which("diskutil"):
        return False
    probe = subprocess.run(
        ["diskutil", "image", "create", "--help"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    return probe.returncode == 0


def _convert_to_ulmo(source, output):
    """Converts a DMG image to ULMO using fast DiskImages2 diskutil when available."""
    if os.path.exists(output):
        os.remove(output)
    if _diskutil_supports_image_create():
        run(
            "diskutil",
            "image",
            "create",
            "from",
            "--format",
            "ULMO",
            source,
            output,
            stdout=subprocess.DEVNULL,
        )
        return
    run(
        "hdiutil",
        "convert",
        source,
        "-format",
        "ULMO",
        "-ov",
        "-o",
        output,
        stdout=subprocess.DEVNULL,
    )


def build_dmg_ulmo(stage, workdir, output, volume_name):
    """Builds an LZMA-compressed ULMO DMG natively with macOS hdiutil.

    When staging a desktop app volume (with an Applications symlink and
    background.tiff) and ds_store/mac_alias are available, populates the HFS+
    Finder layout (/.background/background.tiff + /.DS_Store with real HFS+
    CNIDs) before converting to ULMO — avoiding the slow Linux UDBZ intermediate.
    ULMO requires macOS 10.15+, well below MINIMUM_MACOS (14.0).
    """
    if not hdiutil_available():
        sys.exit("hdiutil is required to build a ULMO DMG (run on macOS)")
    os.makedirs(os.path.dirname(os.path.abspath(output)), exist_ok=True)
    bg_src = os.path.join(HERE, "background.tiff")
    dsstore_script = os.path.join(HERE, "dsstore.py")
    dsstore_py = (
        _dsstore_python()
        if os.path.islink(os.path.join(stage, "Applications"))
        and os.path.isfile(bg_src)
        and os.path.isfile(dsstore_script)
        else None
    )
    if dsstore_py:
        size = sum(
            ((os.path.getsize(os.path.join(root, f)) + 4095) // 4096) * 4096
            for root, _, files in os.walk(stage)
            for f in files
            if not os.path.islink(os.path.join(root, f))
        )
        size_mb = max(64, (size * 12 // 10) // (1024 * 1024) + 64)
        rw_dmg = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        # Create mountpoint outside workdir so main()'s workdir cleanup can never
        # recursively delete a still-mounted volume if detach fails.
        mountpoint = os.path.realpath(tempfile.mkdtemp(prefix="linger-dmg-mnt-"))
        mountpoint_stat = os.lstat(mountpoint)
        mount_confirmed_detached = True
        mountpoint_removed = False
        outer_active_exc = None
        try:
            run(
                "hdiutil",
                "create",
                "-size",
                f"{size_mb}m",
                "-fs",
                "HFS+",
                "-volname",
                volume_name,
                "-ov",
                rw_dmg,
                stdout=subprocess.DEVNULL,
            )
            mount_confirmed_detached = False
            try:
                attach_result = run(
                    "hdiutil",
                    "attach",
                    "-nobrowse",
                    "-noverify",
                    "-noautoopen",
                    "-readwrite",
                    "-mountpoint",
                    mountpoint,
                    "-plist",
                    rw_dmg,
                    stdout=subprocess.PIPE,
                )
            except BaseException:
                # hdiutil attach may have partially attached rw_dmg before failing.
                # Best-effort detach via hdiutil info(rw_dmg) while strictly
                # preserving the original attach exception.
                try:
                    _detach_dmg_mount(mountpoint, image_path=rw_dmg)
                    mount_confirmed_detached = True
                except Exception as detach_error:
                    _warn(
                        f"warning: failed to confirm cleanup after hdiutil attach error "
                        f"for {rw_dmg}: {detach_error}"
                    )
                raise

            dev_entry = None
            staging_active_exc = None
            try:
                dev_entry = _parse_attached_dmg_device(
                    getattr(attach_result, "stdout", None)
                )
                _suppress_dmg_indexing(mountpoint, image_path=rw_dmg)
                bg_dir = os.path.join(mountpoint, ".background")
                os.makedirs(bg_dir, exist_ok=True)
                bg_dst = os.path.join(bg_dir, "background.tiff")
                shutil.copy2(bg_src, bg_dst)
                bg_dir_cnid = os.stat(bg_dir).st_ino
                bg_cnid = os.stat(bg_dst).st_ino
                for entry in sorted(os.listdir(stage)):
                    run(
                        "cp",
                        "-a",
                        os.path.join(stage, entry),
                        os.path.join(mountpoint, entry),
                    )
                run(
                    dsstore_py,
                    dsstore_script,
                    os.path.join(mountpoint, ".DS_Store"),
                    volume_name,
                    str(bg_dir_cnid),
                    str(bg_cnid),
                    stdout=subprocess.DEVNULL,
                )
            except BaseException as exc:
                staging_active_exc = exc
                raise
            finally:
                try:
                    _flush_filesystem_buffers()
                except Exception as flush_error:
                    _warn(
                        f"warning: failed to flush filesystem buffers before detaching "
                        f"{rw_dmg}: {flush_error}"
                    )
                try:
                    _detach_dmg_mount(mountpoint, image_path=rw_dmg, device=dev_entry)
                    mount_confirmed_detached = True
                except Exception as detach_error:
                    if staging_active_exc is None:
                        raise
                    _warn(
                        f"warning: failed to confirm detach of {rw_dmg} while handling "
                        f"{type(staging_active_exc).__name__}: {detach_error}"
                    )
                if mount_confirmed_detached:
                    try:
                        mountpoint_removed = _remove_empty_mountpoint(
                            mountpoint, mountpoint_stat
                        )
                    except Exception as rmdir_error:
                        _warn(
                            f"warning: failed to remove mountpoint {mountpoint}: {rmdir_error}"
                        )
            _convert_to_ulmo(rw_dmg, output)
        except BaseException as exc:
            outer_active_exc = exc
            raise
        finally:
            if mount_confirmed_detached:
                rw_remove_error = None
                try:
                    rw_exists = os.path.exists(rw_dmg)
                except OSError as error:
                    rw_exists = False
                    rw_remove_error = error
                    _warn(
                        f"warning: failed to inspect temporary DMG {rw_dmg}: {error}"
                    )
                if rw_exists:
                    try:
                        os.remove(rw_dmg)
                    except FileNotFoundError:
                        pass
                    except OSError as error:
                        rw_remove_error = error
                        _warn(
                            f"warning: failed to remove temporary DMG {rw_dmg}: {error}"
                        )
                if not mountpoint_removed:
                    try:
                        mountpoint_removed = _remove_empty_mountpoint(
                            mountpoint, mountpoint_stat
                        )
                    except Exception as rmdir_error:
                        _warn(
                            f"warning: failed to remove mountpoint {mountpoint}: {rmdir_error}"
                        )
                if rw_remove_error is not None and outer_active_exc is None:
                    raise rw_remove_error
            else:
                _warn(
                    f"warning: skipping removal of {mountpoint} and {rw_dmg} because "
                    "DMG detach was not confirmed"
                )
    else:
        run(
            "hdiutil",
            "create",
            "-volname",
            volume_name,
            "-srcfolder",
            stage,
            "-fs",
            "HFS+",
            "-format",
            "ULMO",
            "-ov",
            output,
        )
    actual = dmg_format_of(output)
    if actual != "ULMO":
        raise RuntimeError(f"Expected ULMO DMG at {output}, got {actual!r}")


def convert_dmg_ulmo(source, output):
    """Recompresses an existing UDIF DMG (e.g. UDBZ) to LZMA ULMO via macOS hdiutil.

    Preserves the underlying HFS+ volume bytes (Finder .DS_Store, background
    catalog IDs, symlinks, and the stapled app bundle) verbatim.
    """
    if not hdiutil_available():
        sys.exit("hdiutil is required to convert a DMG to ULMO (run on macOS)")
    os.makedirs(os.path.dirname(os.path.abspath(output)), exist_ok=True)
    run(
        "hdiutil",
        "convert",
        source,
        "-format",
        "ULMO",
        "-ov",
        "-o",
        output,
    )
    actual = dmg_format_of(output)
    if actual != "ULMO":
        raise RuntimeError(f"Expected ULMO DMG at {output}, got {actual!r}")


def build_dmg(stage, workdir, output, volume_name, dmg_format="auto"):
    """Builds a macOS DMG using native hdiutil ULMO on macOS, else Linux dmgtool UDBZ."""
    if dmg_format == "ulmo" or (dmg_format == "auto" and hdiutil_available()):
        build_dmg_ulmo(stage, workdir, output, volume_name)
    elif dmg_format in ("auto", "udbz"):
        build_dmg_dmgtool(stage, workdir, output, volume_name)
    else:
        sys.exit(f"Unsupported --dmg-format: {dmg_format}")


def update_archive(app, output):
    """Packs the signed bundle as LingerX.app/ in .tar.zst (solid) or .tar.gz."""
    if output.lower().endswith((".tar.zst", ".tzst")):
        tar_zst(os.path.dirname(app), os.path.basename(app), output)
    else:
        tar_gz(os.path.dirname(app), os.path.basename(app), output)
    print(f"{output} {os.path.getsize(output)} sha256={sha256(output)}", flush=True)


def emit_outputs(
    stage,
    app,
    workdir,
    out_dir,
    version,
    arch,
    signing,
    include_update_archive,
    dmg_format="auto",
    skip_dmg_signing=False,
    update_archive_format="both",
):
    """Produces the signed/notarized DMG and optional update archive.

    When --notary-key is set, notarizes and staples Linger.app before
    building the DMG so the nested bundle carries Contents/CodeResources, then
    builds, signs, notarizes, and staples the DMG in a second Apple submission.
    When --update-archive is also set, packing the update archive overlaps DMG
    creation because both only read the already-signed, stapled bundle.
    """
    # IMPORTANT: Do NOT remove pre-DMG Linger.app notarization/stapling to
    # optimize CI speed (two Apple submissions are required):
    # - Stapling Linger.app writes Linger.app/Contents/CodeResources.
    # - Putting Contents/CodeResources into the DMG after build_dmg mutates
    #   vol.hfs/DMG bytes and invalidates the DMG signature and notarization
    #   ticket.
    # - Stapling only the outer .dmg in a single Apple submission leaves
    #   Linger.app inside the DMG without Contents/CodeResources, failing
    #   `syspolicy_check distribution` and causing macOS Gatekeeper to block
    #   first launches ("Apple could not verify 'Linger' is free of
    #   malware...") whenever online CloudKit lookup is unavailable, slow, or
    #   blocked.
    # Therefore BOTH submissions (Linger.app before DMG build, and the signed
    # .dmg after DMG build) are required.
    signing.notarize(app)
    if signing.notary_key:
        ticket = os.path.join(app, "Contents", "CodeResources")
        if not os.path.isfile(ticket) or os.path.getsize(ticket) <= 0:
            sys.exit(
                f"missing stapled notarization ticket at {ticket} "
                "(Contents/CodeResources); Linger.app must be stapled before building the DMG"
            )

    output = os.path.join(out_dir, f"{APP_NAME}-{version}-{arch}.dmg")

    def make_dmg():
        if dmg_format == "auto":
            build_dmg(stage, workdir, output, f"{APP_NAME} {version}")
        else:
            build_dmg(stage, workdir, output, f"{APP_NAME} {version}", dmg_format=dmg_format)
        if not skip_dmg_signing:
            signing.sign_dmg(output)
            signing.notarize(output)
        print(f"{output} {os.path.getsize(output)} sha256={sha256(output)}", flush=True)

    if include_update_archive:
        extensions = []
        if update_archive_format in ("both", "zst"):
            extensions.append("app.tar.zst")
        if update_archive_format in ("both", "gz"):
            extensions.append("app.tar.gz")
        if not extensions:
            sys.exit(f"Unsupported --update-archive-format: {update_archive_format}")

        def make_update(extension):
            archive = os.path.join(out_dir, f"{APP_NAME}-{version}-{arch}.{extension}")
            update_archive(app, archive)
            computer_tools.check_archive(archive, f"{APP_NAME}.app/Contents/Resources/", f"darwin-{arch}")

        # All workers only read the already-signed, stapled bundle and write
        # separate outputs.
        with ThreadPoolExecutor(max_workers=1 + len(extensions)) as pool:
            futures = [pool.submit(make_dmg)] + [
                pool.submit(make_update, ext) for ext in extensions
            ]
            for future in futures:
                future.result()
    else:
        make_dmg()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--arch", action="append", choices=["arm64", "x64"])
    parser.add_argument("--rcodesign", default=shutil.which("rcodesign") or "rcodesign")
    parser.add_argument("--out", default=os.path.join(DESKTOP, "out"))
    parser.add_argument("--cache", default=os.path.expanduser("~/.cache/linger-desktop"))
    parser.add_argument("--update-archive", action="store_true",
                        help="also write the app archive installed apps update from")
    parser.add_argument("--update-archive-format", choices=["both", "zst", "gz"], default="both",
                        help="format for --update-archive (default: both .app.tar.zst and legacy .app.tar.gz)")
    parser.add_argument("--developer-id", help="Developer ID Application certificate and key (.p12)")
    parser.add_argument("--developer-id-password", help="file holding the .p12 password")
    parser.add_argument("--notary-key", help="App Store Connect API key (JSON) for notarization")
    parser.add_argument("--self-signed-cert", help="persistent self-signed Code Signing certificate and key (.p12)")
    parser.add_argument("--self-signed-password", help="file holding the self-signed .p12 password")
    parser.add_argument("--dmg-format", choices=["auto", "ulmo", "udbz"], default="auto",
                        help="DMG compression format (auto uses hdiutil ULMO on macOS, dmgtool UDBZ on Linux)")
    parser.add_argument("--profile", choices=["slim", "offline-full"],
                        default=(os.environ.get("LINGER_PACKAGE_PROFILE", "").strip() or "offline-full"),
                        help="Wave 2B package profile (slim or offline-full)")
    parser.add_argument("--convert-dmg-ulmo", metavar="INPUT_DMG",
                        help="recompress an existing DMG to LZMA ULMO via macOS hdiutil, then sign/notarize it")
    parser.add_argument("--output-dmg", metavar="OUTPUT_DMG",
                        help="destination DMG path when using --convert-dmg-ulmo")
    args = parser.parse_args()
    signing = Signing(
        args.rcodesign,
        args.developer_id,
        args.developer_id_password,
        args.notary_key,
        self_signed_cert=args.self_signed_cert,
        self_signed_password=args.self_signed_password,
    )
    if args.convert_dmg_ulmo:
        if not args.output_dmg:
            sys.exit("--convert-dmg-ulmo requires --output-dmg")
        convert_dmg_ulmo(args.convert_dmg_ulmo, args.output_dmg)
        signing.sign_dmg(args.output_dmg)
        signing.notarize(args.output_dmg)
        print(f"{args.output_dmg} {os.path.getsize(args.output_dmg)} sha256={sha256(args.output_dmg)}", flush=True)
        return
    with open(os.path.join(DESKTOP, "package.json")) as source:
        package = json.load(source)
    version = package["version"]
    electron_version = package["devDependencies"]["electron"].lstrip("^~")
    arches = args.arch or ["arm64", "x64"]
    require_window_share = bool(
        args.developer_id
        or args.notary_key
        or os.environ.get("LINGER_MACOS_WINDOW_SHARE_BIN", "").strip()
    )
    require_haptics = bool(os.environ.get("LINGER_MACOS_HAPTICS_BIN", "").strip())
    skip_dmg_signing = os.environ.get("LINGER_MACOS_SKIP_DMG_SIGNING", "").strip() == "1"
    for arch in arches:
        if not os.path.exists(daemon_binary(arch)):
            sys.exit(f"dist/ is missing the daemon for darwin-{arch}; run "
                     "`LINGER_DESKTOP_DAEMON_TARGETS=darwin-arm64,darwin-x64 node build.mjs` first")
        check_window_share_helper(arch, required=require_window_share)
        check_haptics_helper(arch, required=require_haptics)
    for arch in arches:
        if f"darwin-{arch}" in NATIVE_TARGETS:
            check_teamhub(f"darwin-{arch}")
            check_runtime(f"darwin-{arch}")
            check_seed_manifest(f"darwin-{arch}")
    os.makedirs(args.out, exist_ok=True)
    for arch in arches:
        workdir = tempfile.mkdtemp(prefix=f"linger-dmg-{arch}-")
        try:
            stage, app = stage_app(arch, version, electron_version, workdir, args.cache)
            if args.notary_key:
                check_bundled_archives(app)
            signing.sign_app(app, f"darwin-{arch}")
            if args.notary_key:
                check_flattened_native_signed(app)
            computer_tools.check(os.path.join(app, RESOURCES), f"darwin-{arch}")
            emit_outputs(
                stage,
                app,
                workdir,
                args.out,
                version,
                arch,
                signing,
                args.update_archive,
                dmg_format=args.dmg_format,
                skip_dmg_signing=skip_dmg_signing,
                update_archive_format=args.update_archive_format,
            )
        finally:
            try:
                rw_left = os.path.exists(
                    os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
                )
            except OSError as error:
                rw_left = True
                _warn(
                    f"warning: keeping {workdir} after cleanup check error: {error}"
                )
            if rw_left:
                _warn(
                    f"warning: keeping {workdir} because rw-layout.dmg detach was not confirmed"
                )
            else:
                try:
                    shutil.rmtree(workdir, ignore_errors=True)
                except OSError as error:
                    _warn(
                        f"warning: failed to remove temporary workdir {workdir}: {error}"
                    )


if __name__ == "__main__":
    main()
