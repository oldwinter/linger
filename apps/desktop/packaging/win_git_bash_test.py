"""Checks for Windows Desktop PortableGit archive caching, extraction, and zip verification.

    python3 -m unittest discover -s apps/desktop/packaging -p '*_test.py'
"""
import hashlib
import importlib.util
import io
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


class WindowsGitBashPackagingTest(unittest.TestCase):
    def setUp(self):
        self.win = load_module("win_package_git_bash", ("win", "package.py"))
        self.root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.root)

    def test_git_bash_archive_reuses_verified_cache_and_rejects_mismatched_download(self):
        cache = os.path.join(self.root, "cache")
        os.makedirs(cache)
        cached = os.path.join(cache, self.win.GIT_BASH_ARCHIVE)
        payload = b"valid-portable-git-archive"
        payload_sha = hashlib.sha256(payload).hexdigest()

        with mock.patch.object(self.win, "GIT_BASH_SHA256", payload_sha):
            with open(cached, "wb") as out:
                out.write(payload)
            with mock.patch.object(self.win.urllib.request, "urlopen", side_effect=AssertionError("unexpected fetch")):
                self.assertEqual(self.win.git_bash_archive(cache), cached)

            with open(cached, "wb") as out:
                out.write(b"corrupt-cache")
            with mock.patch.object(self.win.urllib.request, "urlopen", return_value=io.BytesIO(payload)) as fetch:
                self.assertEqual(self.win.git_bash_archive(cache), cached)
            self.assertEqual(fetch.call_count, 1)
            with open(cached, "rb") as cached_file:
                self.assertEqual(hashlib.sha256(cached_file.read()).hexdigest(), payload_sha)

            os.remove(cached)
            with mock.patch.object(self.win.urllib.request, "urlopen", return_value=io.BytesIO(b"bad-download")):
                with self.assertRaises(SystemExit) as stopped:
                    self.win.git_bash_archive(cache)
            self.assertIn("sha256 mismatch", str(stopped.exception))
            self.assertFalse(os.path.exists(cached + ".part"))
            self.assertFalse(os.path.exists(cached))

    def test_extract_git_bash_prunes_gui_docs_and_requires_bash_executables(self):
        dest = os.path.join(self.root, "stage", "resources", "runtime", "git-bash")

        def fake_unpack(_archive_path, target):
            for relative, content in (
                ("bin/bash.exe", b"MZ-bash-launcher"),
                ("usr/bin/bash.exe", b"MZ-bash"),
                ("usr/bin/sh.exe", b"MZ-sh"),
                ("usr/bin/grep.exe", b"MZ-grep"),
                ("usr/bin/gawk.exe", b"MZ-gawk"),
                ("usr/bin/gawk-5.4.1.exe", b"MZ-gawk"),
                ("usr/bin/msys-2.0.dll", b"MZ-msys2"),
                ("usr/bin/vim.exe", b"MZ-vim"),
                ("usr/bin/ex.exe", b"MZ-vim"),
                ("usr/bin/view.exe", b"MZ-vim"),
                ("usr/bin/rvim.exe", b"MZ-vim"),
                ("usr/bin/rview.exe", b"MZ-vim"),
                ("usr/bin/vimdiff.exe", b"MZ-vim"),
                ("usr/bin/mintty.exe", b"MZ-mintty"),
                ("usr/bin/perl.exe", b"MZ-perl"),
                ("usr/bin/perl5.42.3.exe", b"MZ-perl"),
                ("usr/bin/msys-perl5_42.dll", b"MZ-perl-dll"),
                ("usr/bin/msys-svn_client-1-0.dll", b"MZ-svn"),
                ("usr/bin/msys-serf-1-0.dll", b"MZ-serf"),
                ("usr/bin/rnano.exe", b"MZ-nano"),
                ("usr/share/vim/vim92/syntax.vim", b"vim"),
                ("usr/share/perl5/core_perl/strict.pm", b"perl"),
                ("usr/lib/perl5/core_perl/CORE/msys-perl5_42.dll", b"perl-dll"),
                ("usr/share/gtk-doc/html/index.html", b"gtkdoc"),
                ("usr/share/man/man1/bash.1", b"man"),
                ("usr/share/info/bash.info", b"info"),
                ("usr/share/mintty/themes/default", b"mintty"),
                ("ucrt64/bin/git.exe", b"MZ-git"),
                ("ucrt64/bin/libstdc++-6.dll", b"MZ-libstdc++"),
                ("ucrt64/bin/git-lfs.exe", b"MZ-lfs"),
                ("ucrt64/bin/gitk", b"#!/bin/sh"),
                ("ucrt64/bin/tcl86.dll", b"MZ-tcl"),
                ("ucrt64/bin/tk86.dll", b"MZ-tk"),
                ("ucrt64/bin/libSkiaSharp.dll", b"MZ-skia"),
                ("ucrt64/bin/av_libglesv2.dll", b"MZ-angle"),
                ("ucrt64/bin/Avalonia.Base.dll", b"MZ-avalonia"),
                ("ucrt64/bin/git-credential-manager.exe", b"MZ-gcm"),
                ("ucrt64/libexec/git-core/git.exe", b"MZ-git"),
                ("ucrt64/libexec/git-core/git-remote-https.exe", b"MZ-http"),
                ("ucrt64/libexec/git-core/git-gui", b"#!/bin/sh"),
                ("ucrt64/libexec/git-core/gitk", b"#!/bin/sh"),
                ("ucrt64/libexec/git-core/libSkiaSharp.dll", b"MZ-skia"),
                ("ucrt64/libexec/git-core/Avalonia.Controls.dll", b"MZ-avalonia"),
                ("ucrt64/libexec/git-core/libstdc++-6.dll", b"MZ-libstdc++"),
                ("ucrt64/share/doc/git-doc/index.html", b"doc"),
                ("ucrt64/lib/tcl8.6/init.tcl", b"tcl"),
                ("ucrt64/lib/tk8.6/tk.tcl", b"tk"),
                ("mingw64/share/doc/git-doc/index.html", b"legacy-doc"),
                ("mingw64/bin/git-lfs.exe", b"MZ-legacy-lfs"),
                ("mingw64/libexec/git-core/git-gui", b"#!/bin/sh"),
                ("cmd/git.exe", b"MZ-git-wrapper"),
                ("cmd/git-gui.exe", b"MZ-gui"),
                ("cmd/gitk.exe", b"MZ-gitk"),
                ("cmd/scalar.exe", b"MZ-scalar"),
                ("git-bash.exe", b"MZ-mintty"),
                ("ReleaseNotes.html", b"notes"),
            ):
                full = os.path.join(target, *relative.split("/"))
                os.makedirs(os.path.dirname(full), exist_ok=True)
                with open(full, "wb") as out:
                    out.write(content)

        with mock.patch.object(self.win, "_unpack_7z", side_effect=fake_unpack):
            self.win.extract_git_bash("PortableGit.7z.exe", dest)

        for kept in (
            "bin/bash.exe",
            "usr/bin/bash.exe",
            "usr/bin/sh.exe",
            "usr/bin/grep.exe",
            "usr/bin/gawk.exe",
            "usr/bin/msys-2.0.dll",
            "cmd/git.exe",
            "ucrt64/bin/git.exe",
            "ucrt64/bin/libstdc++-6.dll",
            "ucrt64/libexec/git-core/git.exe",
            "ucrt64/libexec/git-core/git-remote-https.exe",
        ):
            self.assertTrue(os.path.isfile(os.path.join(dest, *kept.split("/"))), f"expected kept: {kept}")

        for pruned in (
            "ucrt64/share/doc",
            "mingw64/share/doc",
            "mingw64/bin/git-lfs.exe",
            "mingw64/libexec/git-core/git-gui",
            "usr/share/vim",
            "usr/share/perl5",
            "usr/lib/perl5",
            "usr/share/gtk-doc",
            "usr/share/man",
            "usr/share/info",
            "usr/share/mintty",
            "usr/bin/vim.exe",
            "usr/bin/ex.exe",
            "usr/bin/view.exe",
            "usr/bin/rvim.exe",
            "usr/bin/rview.exe",
            "usr/bin/vimdiff.exe",
            "usr/bin/mintty.exe",
            "usr/bin/perl.exe",
            "usr/bin/perl5.42.3.exe",
            "usr/bin/msys-perl5_42.dll",
            "usr/bin/msys-svn_client-1-0.dll",
            "usr/bin/msys-serf-1-0.dll",
            "usr/bin/gawk-5.4.1.exe",
            "usr/bin/rnano.exe",
            "ucrt64/bin/git-lfs.exe",
            "ucrt64/bin/gitk",
            "ucrt64/bin/tcl86.dll",
            "ucrt64/bin/tk86.dll",
            "ucrt64/bin/libSkiaSharp.dll",
            "ucrt64/bin/av_libglesv2.dll",
            "ucrt64/bin/Avalonia.Base.dll",
            "ucrt64/bin/git-credential-manager.exe",
            "ucrt64/libexec/git-core/git-gui",
            "ucrt64/libexec/git-core/gitk",
            "ucrt64/libexec/git-core/libSkiaSharp.dll",
            "ucrt64/libexec/git-core/Avalonia.Controls.dll",
            "ucrt64/libexec/git-core/libstdc++-6.dll",
            "ucrt64/lib/tcl8.6",
            "ucrt64/lib/tk8.6",
            "cmd/git-gui.exe",
            "cmd/gitk.exe",
            "cmd/scalar.exe",
            "git-bash.exe",
            "ReleaseNotes.html",
        ):
            self.assertFalse(os.path.exists(os.path.join(dest, *pruned.split("/"))), f"expected pruned: {pruned}")

        missing_dest = os.path.join(self.root, "missing-dest")

        def fake_missing(_archive_path, target):
            os.makedirs(os.path.join(target, "bin"), exist_ok=True)
            with open(os.path.join(target, "bin", "git.exe"), "wb") as out:
                out.write(b"MZ-git")

        with mock.patch.object(self.win, "_unpack_7z", side_effect=fake_missing):
            with self.assertRaises(SystemExit) as stopped:
                self.win.extract_git_bash("PortableGit.7z.exe", missing_dest)
        self.assertIn("bin/bash.exe", str(stopped.exception))

    def test_verify_git_bash_archive_requires_non_empty_bundled_executable(self):
        good_zip = os.path.join(self.root, "good.zip")
        with zipfile.ZipFile(good_zip, "w") as archive:
            archive.writestr(self.win.GIT_BASH_ARCHIVE_ENTRY, b"MZ-bash")
        self.win.verify_git_bash_archive(good_zip)

        missing_zip = os.path.join(self.root, "missing.zip")
        with zipfile.ZipFile(missing_zip, "w") as archive:
            archive.writestr("Linger/resources/runtime/pwsh/pwsh.exe", b"MZ-pwsh")
        with self.assertRaises(SystemExit) as stopped:
            self.win.verify_git_bash_archive(missing_zip)
        self.assertIn("bash.exe", str(stopped.exception))

        empty_zip = os.path.join(self.root, "empty.zip")
        with zipfile.ZipFile(empty_zip, "w") as archive:
            archive.writestr(self.win.GIT_BASH_ARCHIVE_ENTRY, b"")
        with self.assertRaises(SystemExit) as stopped:
            self.win.verify_git_bash_archive(empty_zip)
        self.assertIn("bash.exe", str(stopped.exception))


if __name__ == "__main__":
    unittest.main()
