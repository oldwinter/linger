"""Offline checks for Linux desktop staging cleanup.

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


def load_module(name, relative_path):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, *relative_path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class LinuxPackagingTest(unittest.TestCase):
    def setUp(self):
        self.linux = load_module("linux_package", ("linux", "package.py"))
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)

    def test_stage_app_removes_chromium_licenses_version_default_app_and_extra_locales(self):
        desktop = os.path.join(self.root, "desktop")
        dist = os.path.join(desktop, "dist")
        os.makedirs(os.path.join(dist, "main"), exist_ok=True)
        with open(os.path.join(dist, "main", "index.mjs"), "w", encoding="utf-8") as out:
            out.write("export {};\n")
        with open(os.path.join(dist, "main", "index.mjs.map"), "w", encoding="utf-8") as out:
            out.write("{}\n")
        os.makedirs(os.path.join(desktop, "resources"), exist_ok=True)
        with open(os.path.join(desktop, "resources", "icon.png"), "wb") as out:
            out.write(b"\x89PNG\r\n\x1a\n")

        daemon = os.path.join(desktop, "dist", "computer", "linux-x64", "linger-computer-daemon")
        os.makedirs(os.path.dirname(daemon), exist_ok=True)
        with open(daemon, "wb") as out:
            out.write(b"\x7fELF-daemon")

        electron_archive = os.path.join(self.root, "electron.zip")
        with zipfile.ZipFile(electron_archive, "w") as archive:
            archive.writestr("electron", b"\x7fELF-electron")
            archive.writestr("LICENSES.chromium.html", b"<html>chromium licenses</html>")
            archive.writestr("version", b"44.7.2\n")
            archive.writestr("resources/default_app.asar", b"asar")
            archive.writestr("locales/en-US.pak", b"en")
            archive.writestr("locales/zh-CN.pak", b"zh")
            archive.writestr("locales/fr.pak", b"fr")
            archive.writestr("locales/de.pak", b"de")

        stage_root = os.path.join(self.root, "stage", "LingerX-1.0.0-linux-x64")
        with (
            mock.patch.object(self.linux, "DESKTOP", desktop),
            mock.patch.object(self.linux, "DAEMON", daemon),
            mock.patch.object(self.linux, "electron_zip", return_value=electron_archive),
            mock.patch.object(self.linux.computer_tools, "copy") as copy_tools,
        ):
            self.linux.stage_app("1.0.0", "44.7.2", stage_root, self.root)

        copy_tools.assert_called_once_with(os.path.join(stage_root, "resources"), "linux-x64")
        self.assertTrue(os.path.isfile(os.path.join(stage_root, "lingerx")))
        self.assertFalse(os.path.exists(os.path.join(stage_root, "electron")))
        self.assertFalse(os.path.exists(os.path.join(stage_root, "LICENSES.chromium.html")))
        self.assertFalse(os.path.exists(os.path.join(stage_root, "version")))
        self.assertFalse(os.path.exists(os.path.join(stage_root, "resources", "default_app.asar")))
        self.assertEqual(sorted(os.listdir(os.path.join(stage_root, "locales"))), ["en-US.pak", "zh-CN.pak"])
        self.assertFalse(os.path.exists(os.path.join(stage_root, "resources", "app", "dist", "main", "index.mjs.map")))
        with open(os.path.join(stage_root, "resources", "app", "package.json"), encoding="utf-8") as source:
            pkg = json.load(source)
        self.assertEqual(pkg["main"], "dist/main/index.mjs")


if __name__ == "__main__":
    unittest.main()
