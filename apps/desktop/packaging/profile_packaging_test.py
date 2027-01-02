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
        win_launcher = os.path.join(self.root, "linger-win-launcher.exe")
        with open(win_launcher, "wb") as out:
            out.write(b"MZ-launcher")
        win_cli_shim = os.path.join(self.root, "linger-cli-shim.exe")
        with open(win_cli_shim, "wb") as out:
            out.write(b"MZ-cli-shim")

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
            mock.patch.object(self.win, "WIN_LAUNCHER", win_launcher),
            mock.patch.object(self.win, "WIN_CLI_SHIM", win_cli_shim),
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

        self.assertTrue(os.path.isfile(os.path.join(stage, "resources", "launcher", "LingerX.exe")))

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


class FastPackagingHelpersTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_module("mac_package_fast", ("mac", "package.py"))
        self.win = _load_module("win_package_fast", ("win", "package.py"))
        self.root = tempfile.mkdtemp(prefix="linger-fast-pkg-")
        self.addCleanup(shutil.rmtree, self.root)

    def test_win_build_payload_archive_excludes_node_exe_and_hashes_output(self):
        import hashlib
        import subprocess

        stage = os.path.join(self.root, "LingerX")
        os.makedirs(os.path.join(stage, "resources", "runtime", "bin"), exist_ok=True)
        os.makedirs(os.path.join(stage, "resources", "app"), exist_ok=True)
        with open(os.path.join(stage, "LingerX.exe"), "wb") as out:
            out.write(b"MZ-app-binary" * 256)
        with open(os.path.join(stage, "resources", "app", "package.json"), "w", encoding="utf-8") as out:
            out.write('{"name":"lingerx-desktop"}\n')
        with open(os.path.join(stage, "resources", "runtime", "bin", "node.exe"), "wb") as out:
            out.write(b"MZ-node-binary" * 512)

        payload_path = os.path.join(self.root, "payload.tar.zst")
        unpacked_kb, digest = self.win.build_payload_archive(stage, payload_path)

        self.assertGreaterEqual(unpacked_kb, 1)
        self.assertTrue(os.path.isfile(payload_path))
        with open(payload_path, "rb") as src:
            actual_digest = hashlib.sha256(src.read()).hexdigest()
        self.assertEqual(digest, actual_digest)

        zstd_bin = shutil.which("zstd")
        if zstd_bin:
            tar_bytes = subprocess.check_output([zstd_bin, "-dc", payload_path])
            import io
            import tarfile

            with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:") as tf:
                names = {m.name.lstrip("./") for m in tf.getmembers()}
            self.assertIn("LingerX.exe", names)
            self.assertIn("resources/app/package.json", names)
            self.assertNotIn("resources/runtime/bin/node.exe", names)

    def test_win_build_zip_produces_prefixed_archive(self):
        stage = os.path.join(self.root, "LingerX")
        os.makedirs(os.path.join(stage, "resources"), exist_ok=True)
        with open(os.path.join(stage, "LingerX.exe"), "wb") as out:
            out.write(b"MZ-app")
        with open(os.path.join(stage, "resources", "data.txt"), "w", encoding="utf-8") as out:
            out.write("hello")

        zip_path = os.path.join(self.root, "LingerX-1.0.0-x64.zip")
        self.win.build_zip(stage, zip_path)

        with zipfile.ZipFile(zip_path) as archive:
            names = set(archive.namelist())
        self.assertIn("LingerX/LingerX.exe", names)
        self.assertIn("LingerX/resources/data.txt", names)

    def test_mac_build_dmg_ulmo_uses_real_cnids_for_finder_layout(self):
        stage = os.path.join(self.root, "stage")
        os.makedirs(os.path.join(stage, "LingerX.app"), exist_ok=True)
        os.symlink("/Applications", os.path.join(stage, "Applications"))
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        output = os.path.join(self.root, "out", "LingerX.dmg")

        calls = []

        def fake_run(*cmd, **kwargs):
            calls.append(cmd)
            if cmd[:2] == ("hdiutil", "convert"):
                out_idx = cmd.index("-o") + 1
                with open(cmd[out_idx], "wb") as out:
                    out.write(b"ULMO")
            elif cmd[:4] == ("diskutil", "image", "create", "from"):
                with open(cmd[-1], "wb") as out:
                    out.write(b"ULMO")

        def fake_detach(mountpoint, **kwargs):
            # Simulate unmounting the fake volume by removing only the files
            # this test's build_dmg_ulmo call created inside mountpoint so
            # non-recursive os.rmdir removes the temp mountpoint cleanly.
            for rel in (
                os.path.join(".background", "background.tiff"),
                ".DS_Store",
                ".metadata_never_index",
                os.path.join(".fseventsd", "no_log"),
            ):
                path = os.path.join(mountpoint, rel)
                if os.path.isfile(path):
                    os.unlink(path)
            for rel_dir in (".background", ".fseventsd"):
                dir_path = os.path.join(mountpoint, rel_dir)
                if os.path.isdir(dir_path):
                    os.rmdir(dir_path)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/venv/python3"),
            mock.patch.object(self.mac, "_diskutil_supports_image_create", return_value=True),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_detach_dmg_mount", side_effect=fake_detach) as detach_mock,
            mock.patch.object(self.mac, "dmg_format_of", return_value="ULMO"),
        ):
            self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        detach_mock.assert_called_once()
        dsstore_calls = [c for c in calls if c[0] == "/fake/venv/python3"]
        self.assertEqual(len(dsstore_calls), 1)
        # dsstore.py receives: <out>, <volname>, <bg_dir_cnid>, <bg_cnid>
        self.assertEqual(len(dsstore_calls[0]), 6)
        self.assertTrue(dsstore_calls[0][4].isdigit())
        self.assertTrue(dsstore_calls[0][5].isdigit())
        self.assertTrue(
            any(c[:4] == ("diskutil", "image", "create", "from") and "ULMO" in c for c in calls)
        )

        calls.clear()
        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/venv/python3"),
            mock.patch.object(self.mac, "_diskutil_supports_image_create", return_value=False),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_detach_dmg_mount", side_effect=fake_detach),
            mock.patch.object(self.mac, "dmg_format_of", return_value="ULMO"),
        ):
            self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        self.assertTrue(any(c[:2] == ("hdiutil", "convert") and "ULMO" in c for c in calls))


if __name__ == "__main__":
    unittest.main()
