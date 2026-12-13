"""Tests for Wave 2B slim / offline-full desktop packaging profiles.

    python3 -m unittest discover -s apps/desktop/packaging -p '*_test.py'
"""
import importlib.util
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))


def _load_module(name, relative_path):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, *relative_path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class MacSlimProfileTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_module("mac_package_profile", ("mac", "package.py"))
        self.root = tempfile.mkdtemp(prefix="linger-mac-profile-")
        self.addCleanup(shutil.rmtree, self.root)

    def test_sign_app_succeeds_without_cua_driver_in_slim_profile(self):
        app = os.path.join(self.root, "LingerX.app")
        resources = os.path.join(app, self.mac.RESOURCES)
        os.makedirs(os.path.join(resources, "cli", "computer-tools"), exist_ok=True)
        staged = os.path.join(self.root, "staged-tools")
        os.makedirs(os.path.join(staged, "darwin-arm64", "cli", "computer-tools"), exist_ok=True)

        signing = self.mac.Signing("rcodesign")
        with (
            mock.patch.object(self.mac, "run") as run_mock,
            mock.patch.object(self.mac.computer_tools, "STAGED", staged),
            mock.patch.object(self.mac.computer_tools, "refresh_signed") as refresh_mock,
            mock.patch.object(self.mac.computer_tools, "check") as check_mock,
        ):
            signing.sign_app(app, "darwin-arm64")

        self.assertEqual(run_mock.call_count, 2)
        refresh_mock.assert_called_once_with(resources, kept=[])
        check_mock.assert_called_once_with(resources, "darwin-arm64")

    def test_sign_app_restores_vendor_cua_driver_when_present(self):
        app = os.path.join(self.root, "LingerX.app")
        resources = os.path.join(app, self.mac.RESOURCES)
        app_cua = os.path.join(resources, "cli", "computer-tools", "cua", "cua-driver")
        os.makedirs(os.path.dirname(app_cua), exist_ok=True)
        with open(app_cua, "wb") as out:
            out.write(b"resigned-by-rcodesign")

        staged = os.path.join(self.root, "staged-tools")
        staged_cua = os.path.join(
            staged, "darwin-arm64", "cli", "computer-tools", "cua", "cua-driver"
        )
        os.makedirs(os.path.dirname(staged_cua), exist_ok=True)
        with open(staged_cua, "wb") as out:
            out.write(b"vendor-signed-cua")

        signing = self.mac.Signing("rcodesign")
        with (
            mock.patch.object(self.mac, "run"),
            mock.patch.object(self.mac.computer_tools, "STAGED", staged),
            mock.patch.object(self.mac.computer_tools, "refresh_signed") as refresh_mock,
            mock.patch.object(self.mac.computer_tools, "check"),
        ):
            signing.sign_app(app, "darwin-arm64")

        with open(app_cua, "rb") as source:
            self.assertEqual(source.read(), b"vendor-signed-cua")
        refresh_mock.assert_called_once_with(resources, kept=["cua/cua-driver"])


class WinSlimProfileTest(unittest.TestCase):
    def setUp(self):
        self.win = _load_module("win_package_profile", ("win", "package.py"))
        self.root = tempfile.mkdtemp(prefix="linger-win-profile-")
        self.addCleanup(shutil.rmtree, self.root)

    def _write_zip(self, name, entries):
        path = os.path.join(self.root, name)
        with zipfile.ZipFile(path, "w") as archive:
            for member, content in entries.items():
                archive.writestr(member, content)
        return path

    def test_verify_no_bundled_windows_shell_archive_enforces_slim_exclusions(self):
        clean = self._write_zip(
            "slim.zip",
            {"LingerX/resources/app/package.json": "{}"},
        )
        self.win.verify_no_bundled_windows_shell_archive(clean)

        with_pwsh = self._write_zip(
            "bad-pwsh.zip",
            {self.win.PWSH_ARCHIVE_ENTRY: b"MZ"},
        )
        with self.assertRaises(SystemExit) as pwsh_err:
            self.win.verify_no_bundled_windows_shell_archive(with_pwsh)
        self.assertIn("slim profile", str(pwsh_err.exception))

        with_bash = self._write_zip(
            "bad-bash.zip",
            {self.win.GIT_BASH_ARCHIVE_ENTRY: b"MZ"},
        )
        with self.assertRaises(SystemExit) as bash_err:
            self.win.verify_no_bundled_windows_shell_archive(with_bash)
        self.assertIn("slim profile", str(bash_err.exception))

    def test_stage_app_slim_omits_shell_runtimes_and_exports_windows_shell_pack(self):
        electron_zip = self._write_zip(
            "electron-win32-x64.zip",
            {
                "electron.exe": b"MZ",
                "locales/en-US.pak": b"en",
                "locales/fr.pak": b"fr",
                "resources/default_app.asar": b"asar",
            },
        )
        desktop = os.path.join(self.root, "desktop")
        dist = os.path.join(desktop, "dist")
        os.makedirs(os.path.join(dist, "main"), exist_ok=True)
        os.makedirs(os.path.join(dist, "optional-packs-staging", "win32-x64", "voice"), exist_ok=True)
        os.makedirs(os.path.join(dist, "optional-packs", "win32-x64"), exist_ok=True)
        with open(os.path.join(dist, "main", "index.mjs"), "w", encoding="utf-8") as out:
            out.write("export {};\n")
        with open(
            os.path.join(dist, "optional-packs-staging", "win32-x64", "voice", "secret.bin"),
            "wb",
        ) as out:
            out.write(b"voice-pack")
        with open(
            os.path.join(dist, "optional-packs", "win32-x64", "pack.tar.zst"),
            "wb",
        ) as out:
            out.write(b"pack-archive")
        os.makedirs(os.path.join(desktop, "resources"), exist_ok=True)
        with open(os.path.join(desktop, "resources", "linger.ico"), "wb") as out:
            out.write(b"ico")
        daemon = os.path.join(self.root, "linger-computer-daemon.exe")
        with open(daemon, "wb") as out:
            out.write(b"MZ")

        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        shell_out = os.path.join(self.root, "windows-shell-pack")

        def fake_extract_pwsh(_archive, dest):
            os.makedirs(dest, exist_ok=True)
            with open(os.path.join(dest, "pwsh.exe"), "wb") as out:
                out.write(b"MZ-pwsh")

        def fake_extract_git_bash(_archive, dest):
            os.makedirs(os.path.join(dest, "bin"), exist_ok=True)
            with open(os.path.join(dest, "bin", "bash.exe"), "wb") as out:
                out.write(b"MZ-bash")

        with (
            mock.patch.object(self.win, "DESKTOP", desktop),
            mock.patch.object(self.win, "DAEMON", daemon),
            mock.patch.object(self.win, "electron_zip", return_value=electron_zip),
            mock.patch.object(self.win, "pwsh_zip", return_value="pwsh.zip"),
            mock.patch.object(self.win, "git_bash_archive", return_value="git.7z.exe"),
            mock.patch.object(self.win, "extract_pwsh", side_effect=fake_extract_pwsh),
            mock.patch.object(self.win, "extract_git_bash", side_effect=fake_extract_git_bash),
            mock.patch.object(self.win.computer_tools, "copy"),
            mock.patch.object(self.win, "flatten_staged_native"),
            mock.patch.object(self.win, "wintool"),
        ):
            stage = self.win.stage_app(
                "0.6.0",
                "35.0.0",
                workdir,
                self.root,
                profile="slim",
                windows_shell_out=shell_out,
            )

        self.assertFalse(os.path.exists(os.path.join(stage, "resources", "runtime", "pwsh")))
        self.assertFalse(os.path.exists(os.path.join(stage, "resources", "runtime", "git-bash")))
        self.assertFalse(
            os.path.exists(os.path.join(stage, "resources", "app", "dist", "optional-packs-staging"))
        )
        self.assertFalse(
            os.path.exists(os.path.join(stage, "resources", "app", "dist", "optional-packs"))
        )
        self.assertTrue(os.path.isfile(os.path.join(shell_out, "pwsh", "pwsh.exe")))
        self.assertTrue(os.path.isfile(os.path.join(shell_out, "git-bash", "bin", "bash.exe")))
        with open(os.path.join(stage, "resources", "app", "package.json"), encoding="utf-8") as src:
            self.assertEqual(json.load(src)["version"], "0.6.0")


class LinuxSlimProfileTest(unittest.TestCase):
    def setUp(self):
        self.linux = _load_module("linux_package_profile", ("linux", "package.py"))
        self.root = tempfile.mkdtemp(prefix="linger-linux-profile-")
        self.addCleanup(shutil.rmtree, self.root)

    def test_stage_app_excludes_optional_pack_staging_directories(self):
        electron_zip = os.path.join(self.root, "electron-linux-x64.zip")
        with zipfile.ZipFile(electron_zip, "w") as archive:
            archive.writestr("electron", b"ELF")
            archive.writestr("locales/en-US.pak", b"en")
            archive.writestr("locales/de.pak", b"de")
            archive.writestr("resources/default_app.asar", b"asar")
        desktop = os.path.join(self.root, "desktop")
        dist = os.path.join(desktop, "dist")
        os.makedirs(os.path.join(dist, "main"), exist_ok=True)
        os.makedirs(os.path.join(dist, "optional-packs-staging", "linux-x64", "voice"), exist_ok=True)
        os.makedirs(os.path.join(dist, "optional-packs", "linux-x64"), exist_ok=True)
        with open(os.path.join(dist, "main", "index.mjs"), "w", encoding="utf-8") as out:
            out.write("export {};\n")
        with open(
            os.path.join(dist, "optional-packs-staging", "linux-x64", "voice", "voice.bin"),
            "wb",
        ) as out:
            out.write(b"voice")
        os.makedirs(os.path.join(desktop, "resources"), exist_ok=True)
        with open(os.path.join(desktop, "resources", "icon.png"), "wb") as out:
            out.write(b"png")
        daemon = os.path.join(self.root, "linger-computer-daemon")
        with open(daemon, "wb") as out:
            out.write(b"ELF")

        stage_root = os.path.join(self.root, "stage")
        os.makedirs(stage_root, exist_ok=True)
        with (
            mock.patch.object(self.linux, "DESKTOP", desktop),
            mock.patch.object(self.linux, "DAEMON", daemon),
            mock.patch.object(self.linux, "electron_zip", return_value=electron_zip),
            mock.patch.object(self.linux.computer_tools, "copy"),
            mock.patch.object(self.linux, "flatten_staged_native"),
        ):
            self.linux.stage_app("0.6.0", "35.0.0", stage_root, self.root)

        self.assertTrue(os.path.isfile(os.path.join(stage_root, "lingerx")))
        self.assertFalse(
            os.path.exists(
                os.path.join(stage_root, "resources", "app", "dist", "optional-packs-staging")
            )
        )
        self.assertFalse(
            os.path.exists(
                os.path.join(stage_root, "resources", "app", "dist", "optional-packs")
            )
        )


if __name__ == "__main__":
    unittest.main()
