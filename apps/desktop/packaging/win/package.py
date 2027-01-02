#!/usr/bin/env python3
"""Builds Linger-<version>-x64-setup.exe and Linger-<version>-x64.zip on Linux.

Inputs: the desktop bundle from `node build.mjs` (dist/, which includes the
teamhub CLI and, built with LINGER_DESKTOP_DAEMON_TARGETS=win32-x64, the Go
daemon) and the official Electron zip for win32-x64.
Tools: the `wintool` image from ./Dockerfile (NSIS, ImageMagick, resedit).

    docker build -t wintool packaging/win
    python3 packaging/win/package.py [--out DIR]

The setup program installs for the current user into
%LOCALAPPDATA%\\Programs\\Linger without administrator rights, adds a Start
menu shortcut and an entry under Installed apps. The zip holds the same
folder for running without installing.

Neither is Authenticode-signed yet, so SmartScreen asks the user to confirm
the first start. The desktop updater runs a newer setup program with
/update /relaunch: it stops Linger, replaces the installed version behind a
progress page and starts it again. The zip has no self-update.

The Go daemon goes to resources/computer/ and the browser and computer-control
tools it loads to resources/cli/ and resources/runtime/ (../computer_tools.py);
a portable PowerShell 7 runtime goes to resources/runtime/pwsh/ and a portable
Git Bash runtime goes to resources/runtime/git-bash/ on Windows, and
the finished zip is checked for them. With a bundled source package, the
TeamHub binaries and the Native runtime build.mjs built from it must be there
and match their manifests and that package (../native_bundle.py).
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
DESKTOP = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.dirname(HERE))
from archive import sha256, tar_zst  # noqa: E402
import computer_tools  # noqa: E402
from native_bundle import (  # noqa: E402
    check_runtime,
    check_seed_manifest,
    check_teamhub,
    flatten_staged_native,
)
DAEMON = os.path.join(DESKTOP, "dist", "computer", "win32-x64", "linger-computer-daemon.exe")
WIN_LAUNCHER = os.path.join(DESKTOP, "dist", "computer", "win32-x64", "linger-win-launcher.exe")
WIN_CLI_SHIM = os.path.join(DESKTOP, "dist", "computer", "win32-x64", "linger-cli-shim.exe")
TEAMHUB_LAUNCHER = os.path.join(DESKTOP, "dist", "teamhub-cli", "teamhub.exe")
ELECTRON_ARCHIVE_APP = "LingerX/resources/app/"
ELECTRON_MAIN = "dist/main/index.mjs"
WIN_ARCHIVE_LAUNCHER = "LingerX/resources/launcher/LingerX.exe"
WIN_ARCHIVE_CLI_SHIM = "LingerX/resources/launcher/linger-cli.exe"
TEAMHUB_ARCHIVE_LAUNCHER = "LingerX/resources/app/dist/teamhub-cli/teamhub.exe"
TEAMHUB_ARCHIVE_LEGACY_CMD = "LingerX/resources/app/dist/teamhub-cli/teamhub.cmd"
PWSH_VERSION = "7.6.10"
PWSH_ARCHIVE = f"PowerShell-{PWSH_VERSION}-win-x64.zip"
PWSH_SHA256 = "7d871531806eb1646264e4bbabd9f0c30c23355591bc756bb9909448c29ae166"
PWSH_ARCHIVE_ENTRY = "LingerX/resources/runtime/pwsh/pwsh.exe"
PWSH_DEFAULT_MIRROR = "https://github.com/PowerShell/PowerShell/releases/download/"

GIT_BASH_VERSION = "2.56.0.4"
GIT_BASH_TAG = "v2.56.0.windows.4"
GIT_BASH_ARCHIVE = f"PortableGit-{GIT_BASH_VERSION}-64-bit.7z.exe"
GIT_BASH_SHA256 = "b1f3e52216e2ed6882d1bebfd4d3fdf319bec40d2edbbf9fd26ec4fd3fce7ed1"
GIT_BASH_ARCHIVE_ENTRY = "LingerX/resources/runtime/git-bash/bin/bash.exe"
GIT_BASH_DEFAULT_MIRROR = "https://github.com/git-for-windows/git/releases/download/"
GIT_BASH_SUBSYSTEM_PREFIXES = ("ucrt64", "mingw64")
# Non-essential components removed from PortableGit while keeping bash, sh,
# coreutils, git, curl, ssh, and their MSYS2/UCRT64 DLL dependencies intact.
# Both ucrt64/ (PortableGit 2.56+) and mingw64/ (legacy) prefixes are pruned.
GIT_BASH_PRUNE_PATHS = (
    "ReleaseNotes.html",
    "README.portable",
    "git-bash.exe",
    "git-cmd.exe",
    "cmd/git-gui.exe",
    "cmd/gitk.exe",
    "cmd/scalar.exe",
    "cmd/tig.exe",
    "etc/vimrc",
    "etc/minttyrc",
    "etc/tigrc",
    "usr/share/doc",
    "usr/share/man",
    "usr/share/info",
    "usr/share/gtk-doc",
    "usr/share/vim",
    "usr/share/mintty",
    "usr/share/perl5",
    "usr/lib/perl5",
    "usr/bin/vim.exe",
    "usr/bin/ex.exe",
    "usr/bin/view.exe",
    "usr/bin/rvim.exe",
    "usr/bin/rview.exe",
    "usr/bin/vimdiff.exe",
    "usr/bin/vimtutor",
    "usr/bin/mintty.exe",
    "usr/bin/tig.exe",
    "usr/bin/perl.exe",
    "usr/bin/core_perl",
    "usr/bin/vendor_perl",
    "usr/bin/rnano.exe",
    *(
        f"{prefix}/{relative}"
        for prefix in GIT_BASH_SUBSYSTEM_PREFIXES
        for relative in (
            "doc",
            "share/doc",
            "share/man",
            "share/info",
            "share/gtk-doc",
            "share/git-gui",
            "share/gitk",
            "share/perl5",
            "bin/git-lfs.exe",
            "bin/gitk",
            "bin/scalar.exe",
            "bin/tclsh.exe",
            "bin/tclsh86.exe",
            "bin/wish.exe",
            "bin/wish86.exe",
            "bin/git-credential-manager.exe",
            "bin/git-credential-manager.exe.config",
            "libexec/git-core/git-gui",
            "libexec/git-core/git-gui--askpass",
            "libexec/git-core/git-gui--askyesno",
            "libexec/git-core/git-gui.tcl",
            "libexec/git-core/git-citool",
            "libexec/git-core/gitk",
            "libexec/git-core/git-lfs.exe",
            "libexec/git-core/scalar.exe",
            "libexec/git-core/git-credential-manager.exe",
            # Duplicate copies of <prefix>/bin/*.dll that no git-core binary imports.
            "libexec/git-core/libstdc++-6.dll",
            "libexec/git-core/libbrotlienc.dll",
            "libexec/git-core/liblzma-5.dll",
            "libexec/git-core/libbz2-1.dll",
            "libexec/git-core/edit.dll",
        )
    ),
)
GIT_BASH_PRUNE_GLOBS = (
    # Versioned Perl/Subversion binaries and duplicate gawk-<ver>.exe.
    "usr/bin/perl5*.exe",
    "usr/bin/msys-perl*.dll",
    "usr/bin/msys-svn_*.dll",
    "usr/bin/msys-serf-*.dll",
    "usr/bin/gawk-*.exe",
    *(
        f"{prefix}/{subdir}/{pattern}"
        for prefix in GIT_BASH_SUBSYSTEM_PREFIXES
        for subdir in ("bin", "libexec/git-core")
        for pattern in (
            # Git Credential Manager GUI (.NET / Avalonia / SkiaSharp / MSAL).
            "Avalonia*.dll",
            "SkiaSharp.dll",
            "libSkiaSharp.dll",
            "av_libglesv2.dll",
            "HarfBuzzSharp.dll",
            "libHarfBuzzSharp.dll",
            "msalruntime.dll",
            "Microsoft.*.dll",
            "System.*.dll",
            "Atlassian.*.dll",
            "GitHub.dll",
            "GitLab.dll",
            "MicroCom.Runtime.dll",
            "gcmcore.dll",
            # Tcl/Tk runtime libraries used only by git-gui and gitk.
            "tcl*.dll",
            "tk*.dll",
        )
    ),
    *(
        f"{prefix}/lib/{pattern}"
        for prefix in GIT_BASH_SUBSYSTEM_PREFIXES
        for pattern in ("tcl*", "tk*", "thread*", "reg*")
    ),
)


def verify_teamhub_cli_archive(archive):
    """Exits unless the finished zip holds a non-empty teamhub.exe and no teamhub.cmd."""
    with zipfile.ZipFile(archive) as source:
        sizes = {
            info.filename.replace("\\", "/"): info.file_size
            for info in source.infolist()
            if not info.is_dir()
        }
    if not sizes.get(TEAMHUB_ARCHIVE_LAUNCHER):
        sys.exit(f"{os.path.basename(archive)} is missing non-empty {TEAMHUB_ARCHIVE_LAUNCHER}")
    if TEAMHUB_ARCHIVE_LEGACY_CMD in sizes:
        sys.exit(f"{os.path.basename(archive)} must not contain {TEAMHUB_ARCHIVE_LEGACY_CMD}")


def _verify_archive_entry(archive, entry):
    """Exits unless the finished zip holds a non-empty entry."""
    with zipfile.ZipFile(archive) as source:
        sizes = {
            info.filename.replace("\\", "/"): info.file_size
            for info in source.infolist()
            if not info.is_dir()
        }
    if not sizes.get(entry):
        sys.exit(f"{os.path.basename(archive)} is missing non-empty {entry}")


def verify_electron_archive(archive):
    """Exits unless the portable zip has the expected Electron app entry."""
    package_entry = ELECTRON_ARCHIVE_APP + "package.json"
    with zipfile.ZipFile(archive) as source:
        try:
            package = json.loads(source.read(package_entry))
        except KeyError:
            sys.exit(f"{os.path.basename(archive)} is missing {package_entry}")
        except ValueError:
            sys.exit(f"{os.path.basename(archive)} has invalid JSON in {package_entry}")
    if not isinstance(package, dict) or package.get("main") != ELECTRON_MAIN:
        sys.exit(f"{os.path.basename(archive)}: {package_entry} must set main to {ELECTRON_MAIN}")
    _verify_archive_entry(archive, ELECTRON_ARCHIVE_APP + ELECTRON_MAIN)


def verify_win_launcher_archive(archive):
    """Exits unless the finished zip holds non-empty bundled Windows thin launcher and CLI shim."""
    _verify_archive_entry(archive, WIN_ARCHIVE_LAUNCHER)
    _verify_archive_entry(archive, WIN_ARCHIVE_CLI_SHIM)


def verify_pwsh_archive(archive):
    """Exits unless the finished zip holds a non-empty bundled pwsh.exe."""
    _verify_archive_entry(archive, PWSH_ARCHIVE_ENTRY)


def verify_git_bash_archive(archive):
    """Exits unless the finished zip holds a non-empty bundled Git Bash bash.exe."""
    _verify_archive_entry(archive, GIT_BASH_ARCHIVE_ENTRY)


def verify_no_bundled_windows_shell_archive(archive):
    """Exits if a slim Windows archive unexpectedly bundles pwsh or Git Bash."""
    with zipfile.ZipFile(archive) as source:
        entries = {
            info.filename.replace("\\", "/")
            for info in source.infolist()
            if not info.is_dir()
        }
    for forbidden in (PWSH_ARCHIVE_ENTRY, GIT_BASH_ARCHIVE_ENTRY):
        if forbidden in entries:
            sys.exit(f"{os.path.basename(archive)} (slim profile) must not contain {forbidden}")


def stage_windows_shell_pack(cache, destination):
    """Extracts verified pwsh and pruned PortableGit into destination for the windows-shell optional pack."""
    if os.path.exists(destination):
        shutil.rmtree(destination)
    os.makedirs(destination, exist_ok=True)
    extract_pwsh(pwsh_zip(cache), os.path.join(destination, "pwsh"))
    extract_git_bash(git_bash_archive(cache), os.path.join(destination, "git-bash"))


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def wintool(workdir, *args):
    run("docker", "run", "--rm", "-u", f"{os.getuid()}:{os.getgid()}",
        "-v", f"{workdir}:/w", "-w", "/w", "wintool", *args)


def electron_zip(version, cache):
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(cache, f"electron-v{version}-win32-x64.zip")
    if not os.path.exists(path):
        mirror = os.environ.get("ELECTRON_MIRROR", "https://github.com/electron/electron/releases/download/")
        url = f"{mirror}v{version}/electron-v{version}-win32-x64.zip"
        print(f"downloading {url}")
        with urllib.request.urlopen(url) as response, open(path + ".part", "wb") as out:
            shutil.copyfileobj(response, out)
        os.rename(path + ".part", path)
    return path


def _cached_verified_archive(cache, filename, expected_sha256, mirror_env, default_mirror, release_tag):
    """Returns a cached archive path after verifying its SHA-256 digest."""
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(cache, filename)
    if os.path.exists(path):
        if sha256(path) == expected_sha256:
            return path
        os.remove(path)
    mirror = os.environ.get(mirror_env, default_mirror)
    if mirror and not mirror.endswith("/"):
        mirror += "/"
    url = f"{mirror}{release_tag}/{filename}"
    part = path + ".part"
    print(f"downloading {url}")
    try:
        with urllib.request.urlopen(url) as response, open(part, "wb") as out:
            shutil.copyfileobj(response, out)
        actual = sha256(part)
        if actual != expected_sha256:
            sys.exit(f"{filename} sha256 mismatch: expected {expected_sha256}, got {actual}")
        os.replace(part, path)
    except BaseException:
        if os.path.exists(part):
            os.remove(part)
        raise
    return path


def pwsh_zip(cache):
    """Returns the cached PowerShell 7 archive path after verifying SHA-256."""
    return _cached_verified_archive(
        cache,
        PWSH_ARCHIVE,
        PWSH_SHA256,
        "PWSH_MIRROR",
        PWSH_DEFAULT_MIRROR,
        f"v{PWSH_VERSION}",
    )


def extract_pwsh(archive_path, destination):
    """Extracts the SHA-256-verified PowerShell archive into destination."""
    os.makedirs(destination, exist_ok=True)
    with zipfile.ZipFile(archive_path) as archive:
        archive.extractall(destination)
    pwsh_exe = os.path.join(destination, "pwsh.exe")
    if not os.path.isfile(pwsh_exe) or os.path.getsize(pwsh_exe) <= 0:
        sys.exit(f"{os.path.basename(archive_path)} is missing non-empty pwsh.exe")


def git_bash_archive(cache):
    """Returns the cached PortableGit archive path after verifying SHA-256."""
    return _cached_verified_archive(
        cache,
        GIT_BASH_ARCHIVE,
        GIT_BASH_SHA256,
        "GIT_BASH_MIRROR",
        GIT_BASH_DEFAULT_MIRROR,
        GIT_BASH_TAG,
    )


def _unpack_7z(archive_path, destination):
    """Unpacks a PortableGit self-extracting 7z archive via host 7z or wintool."""
    seven_zip = next((shutil.which(name) for name in ("7z", "7zz", "7za") if shutil.which(name)), None)
    if seven_zip:
        run(seven_zip, "x", "-y", f"-o{destination}", archive_path)
        return
    scratch = tempfile.mkdtemp(prefix="linger-gitbash-")
    try:
        staged_archive = os.path.join(scratch, os.path.basename(archive_path))
        shutil.copy2(archive_path, staged_archive)
        out_dir = os.path.join(scratch, "out")
        os.makedirs(out_dir)
        wintool(scratch, "7z", "x", "-y", "-oout", os.path.basename(archive_path))
        shutil.copytree(out_dir, destination, dirs_exist_ok=True)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def _remove_path(target):
    """Removes a file, symlink, or directory tree if it exists."""
    if os.path.isdir(target) and not os.path.islink(target):
        shutil.rmtree(target)
    elif os.path.exists(target) or os.path.islink(target):
        os.remove(target)


def extract_git_bash(archive_path, destination):
    """Extracts the SHA-256-verified PortableGit archive, trims GUI/docs/extras, and verifies bash.exe."""
    os.makedirs(destination, exist_ok=True)
    _unpack_7z(archive_path, destination)
    for relative in GIT_BASH_PRUNE_PATHS:
        _remove_path(os.path.join(destination, *relative.split("/")))
    for pattern in GIT_BASH_PRUNE_GLOBS:
        for match in glob.glob(os.path.join(destination, *pattern.split("/"))):
            _remove_path(match)
    for required in (("bin", "bash.exe"), ("usr", "bin", "bash.exe")):
        exe = os.path.join(destination, *required)
        if not os.path.isfile(exe) or os.path.getsize(exe) <= 0:
            sys.exit(f"{os.path.basename(archive_path)} is missing non-empty {'/'.join(required)}")


def write_icon(output):
    """The logo's Windows icon (apps/assets/logo/windows), 16 to 256 px."""
    shutil.copy(os.path.join(DESKTOP, "resources", "linger.ico"), output)


KEPT_LOCALES = {"en-US.pak", "zh-CN.pak"}


def stage_app(
    version,
    electron_version,
    workdir,
    cache,
    profile="offline-full",
    windows_shell_out=None,
):
    stage = os.path.join(workdir, "LingerX")
    with zipfile.ZipFile(electron_zip(electron_version, cache)) as archive:
        archive.extractall(stage)
    resources = os.path.join(stage, "resources")
    # Electron treats an app with default_app.asar as unpackaged.
    default_app = os.path.join(resources, "default_app.asar")
    if os.path.exists(default_app):
        os.remove(default_app)
    for name in ("LICENSES.chromium.html", "version"):
        if os.path.exists(os.path.join(stage, name)):
            os.remove(os.path.join(stage, name))
    # The app speaks English and Chinese; Chromium falls back to en-US.
    locales = os.path.join(stage, "locales")
    for name in os.listdir(locales):
        if name not in KEPT_LOCALES:
            os.remove(os.path.join(locales, name))

    dist = os.path.join(DESKTOP, "dist")
    app_dir = os.path.join(resources, "app")
    shutil.copytree(
        dist,
        os.path.join(app_dir, "dist"),
        ignore=shutil.ignore_patterns(
            "*.map",
            "computer",
            "computer-tools",
            "optional-packs",
            "optional-packs-staging",
        ),
    )
    flatten_staged_native(os.path.join(app_dir, "dist", "installer"), "win32-x64")
    with open(os.path.join(app_dir, "package.json"), "w") as out:
        json.dump({"name": "lingerx-desktop", "productName": "LingerX", "version": version,
                   "type": "module", "main": ELECTRON_MAIN}, out, indent=2)
    computer = os.path.join(resources, "computer")
    os.makedirs(computer)
    shutil.copy2(DAEMON, computer)
    launcher_dir = os.path.join(resources, "launcher")
    os.makedirs(launcher_dir)
    shutil.copy2(WIN_LAUNCHER, os.path.join(launcher_dir, "LingerX.exe"))
    shutil.copy2(WIN_CLI_SHIM, os.path.join(launcher_dir, "linger-cli.exe"))
    computer_tools.copy(resources, "win32-x64")
    if profile == "slim":
        if windows_shell_out:
            stage_windows_shell_pack(cache, windows_shell_out)
    else:
        extract_pwsh(pwsh_zip(cache), os.path.join(resources, "runtime", "pwsh"))
        extract_git_bash(git_bash_archive(cache), os.path.join(resources, "runtime", "git-bash"))

    write_icon(os.path.join(resources, "linger.ico"))
    os.rename(os.path.join(stage, "electron.exe"), os.path.join(stage, "LingerX.exe"))
    shutil.copy(os.path.join(HERE, "resources.mjs"), workdir)
    wintool(workdir, "node", "resources.mjs", "LingerX/LingerX.exe", "LingerX/resources/linger.ico", version)
    wintool(workdir, "node", "resources.mjs", "LingerX/resources/launcher/LingerX.exe", "LingerX/resources/linger.ico", version)
    return stage


NSIS_ASSETS = (
    "installer.nsi",
    "extract-payload.mjs",
    "versioned-layout.nsh",
    "linger-nsis-sidebar-164x314.bmp",
    "linger-nsis-header-150x57.bmp",
)
NSIS_ZH_LOCALE = os.path.join(
    DESKTOP, "src", "i18n", "locales", "win-installer-zh-CN.nsh"
)
NSIS_PAYLOAD_EXCLUDE = ("resources/runtime/bin/node.exe",)


def build_payload_archive(stage, payload_path):
    """Packs the staged Windows app (except bundled node.exe) into a solid .tar.zst."""
    node_exe = os.path.join(stage, "resources", "runtime", "bin", "node.exe")
    if not os.path.isfile(node_exe) or os.path.getsize(node_exe) <= 0:
        sys.exit(f"Windows stage is missing non-empty {node_exe}")
    unpacked_bytes = 0
    for root, _, files in os.walk(stage):
        for name in files:
            full = os.path.join(root, name)
            rel = os.path.relpath(full, stage).replace(os.sep, "/")
            if rel in NSIS_PAYLOAD_EXCLUDE or os.path.islink(full):
                continue
            unpacked_bytes += os.path.getsize(full)
    tar_zst(stage, ".", payload_path, exclude=NSIS_PAYLOAD_EXCLUDE)
    unpacked_kb = max(1, (unpacked_bytes + 1023) // 1024)
    return unpacked_kb, sha256(payload_path)


def build_setup(workdir, version, output):
    stage = os.path.join(workdir, "LingerX")
    payload_path = os.path.join(workdir, "payload.tar.zst")
    unpacked_kb, payload_sha = build_payload_archive(stage, payload_path)
    for name in NSIS_ASSETS:
        shutil.copy(os.path.join(HERE, name), workdir)
    shutil.copy(NSIS_ZH_LOCALE, workdir)
    wintool(workdir, "makensis", "-INPUTCHARSET", "UTF8", "-V2",
            f"-DVERSION={version}", f"-DNUMERIC_VERSION={version.split('-')[0]}",
            "-DSTAGE=LingerX", "-DOUTPUT=LingerX-setup.exe",
            f"-DPAYLOAD_SHA256={payload_sha}",
            f"-DPAYLOAD_UNPACKED_KB={unpacked_kb}",
            "installer.nsi")
    shutil.move(os.path.join(workdir, "LingerX-setup.exe"), output)
    if os.path.exists(payload_path):
        os.remove(payload_path)


# Extensions already compressed with high-entropy formats; storing them skips
# wasted DEFLATE work without growing the archive.
PRECOMPRESSED_EXTENSIONS = (".gz", ".tgz", ".zst", ".zip", ".xz", ".bz2", ".png", ".woff2")


def build_zip(stage, output):
    seven_zip = next((shutil.which(name) for name in ("7z", "7zz", "7za") if shutil.which(name)), None)
    if seven_zip:
        if os.path.exists(output):
            os.remove(output)
        run(
            seven_zip,
            "a",
            "-tzip",
            "-mm=Deflate",
            "-mx=5",
            "-mmt=on",
            "-bd",
            os.path.abspath(output),
            os.path.basename(stage),
            cwd=os.path.dirname(stage),
            stdout=subprocess.DEVNULL,
        )
        return
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for root, _, files in os.walk(stage):
            for name in sorted(files):
                path = os.path.join(root, name)
                compress_type = (
                    zipfile.ZIP_STORED
                    if name.lower().endswith(PRECOMPRESSED_EXTENSIONS)
                    else zipfile.ZIP_DEFLATED
                )
                archive.write(
                    path,
                    os.path.join("LingerX", os.path.relpath(path, stage)),
                    compress_type=compress_type,
                )


def report(path):
    print(f"{path} {os.path.getsize(path)} sha256={sha256(path)}", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=os.path.join(DESKTOP, "out"))
    parser.add_argument("--cache", default=os.path.expanduser("~/.cache/linger-desktop"))
    parser.add_argument(
        "--profile",
        choices=["slim", "offline-full"],
        default=(os.environ.get("LINGER_PACKAGE_PROFILE", "").strip() or "offline-full"),
        help="Wave 2B package profile (slim omits bundled pwsh/git-bash; offline-full bundles both)",
    )
    parser.add_argument(
        "--windows-shell-out",
        help="directory to stage pwsh/ and git-bash/ for the windows-shell optional pack when --profile slim",
    )
    parser.add_argument(
        "--setup-only",
        action="store_true",
        help="build only the NSIS setup executable (skip portable zip)",
    )
    args = parser.parse_args()
    with open(os.path.join(DESKTOP, "package.json")) as source:
        package = json.load(source)
    version = package["version"]
    electron_version = package["devDependencies"]["electron"].lstrip("^~")
    if not os.path.exists(DAEMON):
        sys.exit("dist/ is missing the daemon for win32-x64; run "
                 "`LINGER_DESKTOP_DAEMON_TARGETS=win32-x64 node build.mjs` first")
    if not os.path.isfile(WIN_LAUNCHER) or os.path.getsize(WIN_LAUNCHER) <= 0:
        sys.exit("dist/ is missing dist/computer/win32-x64/linger-win-launcher.exe; run "
                 "`LINGER_DESKTOP_DAEMON_TARGETS=win32-x64 node build.mjs` first")
    if not os.path.isfile(WIN_CLI_SHIM) or os.path.getsize(WIN_CLI_SHIM) <= 0:
        sys.exit("dist/ is missing dist/computer/win32-x64/linger-cli-shim.exe; run "
                 "`LINGER_DESKTOP_DAEMON_TARGETS=win32-x64 node build.mjs` first")
    if not os.path.isfile(TEAMHUB_LAUNCHER) or os.path.getsize(TEAMHUB_LAUNCHER) <= 0:
        sys.exit("dist/ is missing dist/teamhub-cli/teamhub.exe for win32-x64; run "
                 "`LINGER_DESKTOP_DAEMON_TARGETS=win32-x64 node build.mjs` first")
    electron_main = os.path.join(DESKTOP, *ELECTRON_MAIN.split("/"))
    if not os.path.isfile(electron_main) or os.path.getsize(electron_main) <= 0:
        sys.exit(f"dist/ is missing non-empty {ELECTRON_MAIN} for win32-x64; run "
                 "`LINGER_DESKTOP_DAEMON_TARGETS=win32-x64 node build.mjs` first")
    check_teamhub("win32-x64")
    check_runtime("win32-x64")
    check_seed_manifest("win32-x64")
    os.makedirs(args.out, exist_ok=True)
    workdir = tempfile.mkdtemp(prefix="linger-win-")
    try:
        stage = stage_app(
            version,
            electron_version,
            workdir,
            args.cache,
            profile=args.profile,
            windows_shell_out=args.windows_shell_out,
        )
        setup = os.path.join(args.out, f"LingerX-{version}-x64-setup.exe")
        archive = os.path.join(args.out, f"LingerX-{version}-x64.zip")

        def make_setup():
            build_setup(workdir, version, setup)
            report(setup)

        def make_zip():
            build_zip(stage, archive)
            computer_tools.check_archive(archive, "LingerX/resources/", "win32-x64")
            verify_electron_archive(archive)
            verify_win_launcher_archive(archive)
            verify_teamhub_cli_archive(archive)
            if args.profile == "slim":
                verify_no_bundled_windows_shell_archive(archive)
            else:
                verify_pwsh_archive(archive)
                verify_git_bash_archive(archive)
            report(archive)

        if args.setup_only:
            make_setup()
        else:
            # Both read the finalized stage folder and write distinct outputs.
            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = [pool.submit(make_setup), pool.submit(make_zip)]
                for future in futures:
                    future.result()
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    main()
