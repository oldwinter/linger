"""Offline checks for the bundled Windows thin launcher."""
import importlib.util
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

PACKAGE = Path(__file__).with_name("win") / "package.py"


class WindowsLauncherPackagingTest(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("win_package", PACKAGE)
        self.win = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.win)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.archive = Path(directory.name) / "Linger.zip"

    def write_archive(self, launcher=b"MZ", cli_shim=b"MZ-cli"):
        with zipfile.ZipFile(self.archive, "w") as archive:
            if launcher is not None:
                archive.writestr(self.win.WIN_ARCHIVE_LAUNCHER, launcher)
            if cli_shim is not None:
                archive.writestr(self.win.WIN_ARCHIVE_CLI_SHIM, cli_shim)

    def test_accepts_non_empty_thin_launcher(self):
        self.write_archive(b"MZ-launcher", b"MZ-cli-shim")
        self.win.verify_win_launcher_archive(self.archive)

    def test_rejects_missing_or_empty_thin_launcher(self):
        for payload in (None, b""):
            with self.subTest(payload=payload):
                self.write_archive(launcher=payload)
                with self.assertRaisesRegex(SystemExit, r"missing non-empty .*resources/launcher/LingerX\.exe"):
                    self.win.verify_win_launcher_archive(self.archive)

    def test_rejects_missing_or_empty_cli_shim(self):
        for payload in (None, b""):
            with self.subTest(payload=payload):
                self.write_archive(cli_shim=payload)
                with self.assertRaisesRegex(SystemExit, r"missing non-empty .*resources/launcher/linger-cli\.exe"):
                    self.win.verify_win_launcher_archive(self.archive)

    def test_rejects_missing_win_launcher_binary_before_staging(self):
        desktop = self.archive.parent
        (desktop / "package.json").write_text(
            '{"version":"0.2.9","devDependencies":{"electron":"^41.0.0"}}',
            encoding="utf-8",
        )
        daemon = desktop / "daemon.exe"
        daemon.write_bytes(b"daemon")
        missing_launcher = desktop / "linger-win-launcher.exe"
        cli_shim = desktop / "linger-cli-shim.exe"
        cli_shim.write_bytes(b"cli-shim")
        out = desktop / "out"
        with (
            patch.object(self.win, "DESKTOP", str(desktop)),
            patch.object(self.win, "DAEMON", str(daemon)),
            patch.object(self.win, "WIN_LAUNCHER", str(missing_launcher)),
            patch.object(self.win, "WIN_CLI_SHIM", str(cli_shim)),
            patch.object(sys, "argv", ["package.py", "--out", str(out)]),
            patch.object(self.win, "stage_app", side_effect=RuntimeError("unexpected staging")) as stage,
        ):
            with self.assertRaisesRegex(SystemExit, r"linger-win-launcher\.exe"):
                self.win.main()
            stage.assert_not_called()
            self.assertFalse(out.exists())

    def test_rejects_missing_win_cli_shim_binary_before_staging(self):
        desktop = self.archive.parent
        (desktop / "package.json").write_text(
            '{"version":"0.2.9","devDependencies":{"electron":"^41.0.0"}}',
            encoding="utf-8",
        )
        daemon = desktop / "daemon.exe"
        daemon.write_bytes(b"daemon")
        launcher = desktop / "linger-win-launcher.exe"
        launcher.write_bytes(b"launcher")
        missing_cli_shim = desktop / "linger-cli-shim.exe"
        out = desktop / "out"
        with (
            patch.object(self.win, "DESKTOP", str(desktop)),
            patch.object(self.win, "DAEMON", str(daemon)),
            patch.object(self.win, "WIN_LAUNCHER", str(launcher)),
            patch.object(self.win, "WIN_CLI_SHIM", str(missing_cli_shim)),
            patch.object(sys, "argv", ["package.py", "--out", str(out)]),
            patch.object(self.win, "stage_app", side_effect=RuntimeError("unexpected staging")) as stage,
        ):
            with self.assertRaisesRegex(SystemExit, r"linger-cli-shim\.exe"):
                self.win.main()
            stage.assert_not_called()
            self.assertFalse(out.exists())
