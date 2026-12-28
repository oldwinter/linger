"""Unit and real-macOS regression tests for macOS DMG device-based detach.

    python3 -m unittest discover -s apps/desktop/packaging -p '*_test.py'
"""
import importlib.util
import io
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))


def _load_mac_package():
    spec = importlib.util.spec_from_file_location(
        "mac_package_dmg_detach_test", os.path.join(HERE, "mac", "package.py")
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _plist_bytes(payload):
    return plistlib.dumps(payload)


def _completed(cmd, returncode=0, stdout=b"", stderr=b""):
    return subprocess.CompletedProcess(cmd, returncode, stdout=stdout, stderr=stderr)


class ParseAttachedDmgDeviceTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_mac_package()

    def test_selects_whole_disk_over_leading_partition_entry(self):
        # Matches real macOS hdiutil attach -plist output where the mounted
        # Apple_HFS partition (/dev/disk6s1) appears before /dev/disk6.
        plist_data = _plist_bytes(
            {
                "system-entities": [
                    {
                        "content-hint": "Apple_HFS",
                        "dev-entry": "/dev/disk6s1",
                        "mount-point": "/private/var/folders/sc/T/linger-dmg-mnt-abc",
                        "potentially-mountable": True,
                        "unmapped-content-hint": "48465300-0000-11AA-AA11-00306543ECAC",
                        "volume-kind": "hfs",
                    },
                    {
                        "content-hint": "GUID_partition_scheme",
                        "dev-entry": "/dev/disk6",
                        "potentially-mountable": False,
                        "unmapped-content-hint": "GUID_partition_scheme",
                    },
                ]
            }
        )
        self.assertEqual(self.mac._parse_attached_dmg_device(plist_data), "/dev/disk6")

    def test_prefers_partition_scheme_whole_disk_over_synthesized_apfs_container(self):
        plist_data = _plist_bytes(
            {
                "system-entities": [
                    {"content-hint": "41504653-0000-11AA-AA11-00306543ECAC", "dev-entry": "/dev/disk5s1"},
                    {"content-hint": "EF57347C-0000-11AA-AA11-00306543ECAC", "dev-entry": "/dev/disk5"},
                    {"content-hint": "7C3457EF-0000-11AA-AA11-00306543ECAC", "dev-entry": "/dev/disk4s1"},
                    {"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk4"},
                ]
            }
        )
        self.assertEqual(self.mac._parse_attached_dmg_device(plist_data), "/dev/disk4")

    def test_handles_partitionless_whole_disk_and_partition_only_fallback(self):
        whole_only = _plist_bytes(
            {"system-entities": [{"content-hint": "Apple_HFS", "dev-entry": "/dev/disk8"}]}
        )
        self.assertEqual(self.mac._parse_attached_dmg_device(whole_only), "/dev/disk8")

        partition_only = _plist_bytes(
            {"system-entities": [{"content-hint": "Apple_HFS", "dev-entry": "/dev/disk9s2"}]}
        )
        self.assertEqual(self.mac._parse_attached_dmg_device(partition_only), "/dev/disk9")

    def test_strips_preamble_before_xml_and_handles_invalid_payloads_safely(self):
        valid = _plist_bytes(
            {"system-entities": [{"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk11"}]}
        )
        self.assertEqual(
            self.mac._parse_attached_dmg_device(b"some banner line\n" + valid),
            "/dev/disk11",
        )
        self.assertIsNone(self.mac._parse_attached_dmg_device(None))
        self.assertIsNone(self.mac._parse_attached_dmg_device(b""))

        stderr_buf = io.StringIO()
        with mock.patch.object(sys, "stderr", stderr_buf):
            self.assertIsNone(self.mac._parse_attached_dmg_device(b"<?xml version='1.0'?><broken"))
            self.assertIsNone(self.mac._parse_attached_dmg_device(b"not a plist"))
        self.assertIn("failed to parse hdiutil attach -plist", stderr_buf.getvalue())


class DetachDmgMountTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_mac_package()
        self.root = tempfile.mkdtemp(prefix="linger-dmg-detach-unit-")
        self.addCleanup(shutil.rmtree, self.root, True)

    def test_attempt1_resource_busy_unmounts_mountpoint_then_attempt2_detaches_device(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        commands = []
        info_payload = _plist_bytes(
            {
                "images": [
                    {
                        "image-path": os.path.realpath(dmg_path),
                        "system-entities": [
                            {"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk7"},
                            {"content-hint": "Apple_HFS", "dev-entry": "/dev/disk7s1"},
                        ],
                    }
                ]
            }
        )

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "detach", mountpoint]:
                return _completed(
                    cmd,
                    returncode=16,
                    stderr=b'hdiutil: couldn\'t unmount "disk7" - Resource busy\n',
                )
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, returncode=0, stdout=info_payload)
            if cmd == ["hdiutil", "detach", "/dev/disk7"]:
                return _completed(cmd, returncode=0, stdout=b'"disk7" ejected.\n')
            raise AssertionError(f"Unexpected command: {cmd}")

        stderr_buf = io.StringIO()
        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep") as sleep_mock,
            mock.patch.object(sys, "stderr", stderr_buf),
        ):
            self.mac._detach_dmg_mount(mountpoint, image_path=dmg_path, attempts=5)

        self.assertEqual(
            commands,
            [
                ["hdiutil", "detach", mountpoint],
                ["hdiutil", "info", "-plist"],
                ["hdiutil", "detach", "/dev/disk7"],
            ],
        )
        sleep_mock.assert_called_once_with(1)
        self.assertIn("Resource busy", stderr_buf.getvalue())

    def test_already_detached_image_returns_cleanly_regardless_of_stderr_locale(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        empty_info = _plist_bytes({"images": []})
        commands = []

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "detach", "/dev/disk9"]:
                # Deliberately non-English ASCII error to verify decisions use
                # structured `hdiutil info -plist`, never English prose matching.
                return _completed(
                    cmd,
                    returncode=1,
                    stderr=b"hdiutil: detach failed - Datei oder Verzeichnis nicht gefunden\n",
                )
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, returncode=0, stdout=empty_info)
            raise AssertionError(f"Unexpected command: {cmd}")

        stderr_buf = io.StringIO()
        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep") as sleep_mock,
            mock.patch.object(sys, "stderr", stderr_buf),
        ):
            self.mac._detach_dmg_mount("/dev/disk9", image_path=dmg_path, attempts=5)

        self.assertEqual(
            commands,
            [
                ["hdiutil", "detach", "/dev/disk9"],
                ["hdiutil", "info", "-plist"],
            ],
        )
        sleep_mock.assert_not_called()
        self.assertIn("already detached", stderr_buf.getvalue())

    def test_still_attached_image_failing_all_attempts_raises_with_stderr_diagnostics(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        attached_info = _plist_bytes(
            {
                "images": [
                    {
                        "image-path": dmg_path,
                        "system-entities": [
                            {"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk12"},
                            {"content-hint": "Apple_HFS", "dev-entry": "/dev/disk12s1"},
                        ],
                    }
                ]
            }
        )
        commands = []

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd[:2] == ["hdiutil", "detach"]:
                return _completed(
                    cmd,
                    returncode=16,
                    stderr=b'hdiutil: couldn\'t unmount "disk12" - Resource busy (pid 4242)\n',
                )
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, returncode=0, stdout=attached_info)
            raise AssertionError(f"Unexpected command: {cmd}")

        stderr_buf = io.StringIO()
        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", stderr_buf),
        ):
            with self.assertRaises(RuntimeError) as ctx:
                self.mac._detach_dmg_mount("/dev/disk12", image_path=dmg_path, attempts=2)

        self.assertIn("/dev/disk12", str(ctx.exception))
        self.assertIn("Resource busy (pid 4242)", str(ctx.exception))
        self.assertIn(["hdiutil", "detach", "-force", "/dev/disk12"], commands)
        self.assertIn("Resource busy (pid 4242)", stderr_buf.getvalue())

    def test_force_zero_exit_still_fails_if_hdiutil_info_shows_image_attached(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        attached_info = _plist_bytes(
            {
                "images": [
                    {
                        "image-path": os.path.realpath(dmg_path),
                        "system-entities": [
                            {"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk15"},
                        ],
                    }
                ]
            }
        )

        def fake_subprocess_run(cmd, **kwargs):
            if cmd == ["hdiutil", "detach", "/dev/disk15"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk15"]:
                return _completed(cmd, returncode=0, stdout=b"")
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, returncode=0, stdout=attached_info)
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(RuntimeError, "still attached as /dev/disk15"):
                self.mac._detach_dmg_mount("/dev/disk15", image_path=dmg_path, attempts=1)

    def test_hdiutil_info_failure_fails_closed_instead_of_assuming_detached(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")

        def fake_subprocess_run(cmd, **kwargs):
            if cmd[:2] == ["hdiutil", "detach"]:
                return _completed(
                    cmd, returncode=1, stderr=b"hdiutil: detach failed - No such file or directory\n"
                )
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, returncode=1, stderr=b"hdiutil: info failed\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(RuntimeError, "No such file or directory"):
                self.mac._detach_dmg_mount("/dev/disk19", image_path=dmg_path, attempts=1)

    def test_negative_mountpoint_only_detach_fails_after_unmount_while_device_detach_succeeds(self):
        # Simulates an image whose filesystem is unmounted on attempt 1 while
        # diskimages-helper keeps /dev/disk14 attached:
        # 1) Mountpoint-only detach (without image_path or device entry) fails
        #    with ENOENT on every retry and -force (reproducing the P0 incident).
        # 2) Device-based detach with image_path resolves /dev/disk14 and succeeds.
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        state = {"mounted": True, "attached": True}

        def fake_subprocess_run(cmd, **kwargs):
            if cmd[:2] == ["hdiutil", "detach"]:
                target = cmd[-1]
                if target == mountpoint:
                    if state["mounted"]:
                        state["mounted"] = False
                        return _completed(
                            cmd,
                            returncode=16,
                            stderr=b'hdiutil: couldn\'t unmount "disk14" - Resource busy\n',
                        )
                    return _completed(
                        cmd,
                        returncode=1,
                        stderr=b"hdiutil: detach failed - No such file or directory\n",
                    )
                if target == "/dev/disk14":
                    if state["attached"]:
                        state["attached"] = False
                        state["mounted"] = False
                        return _completed(cmd, returncode=0, stdout=b'"disk14" ejected.\n')
                    return _completed(
                        cmd,
                        returncode=1,
                        stderr=b"hdiutil: detach failed - No such file or directory\n",
                    )
            if cmd == ["hdiutil", "info", "-plist"]:
                images = []
                if state["attached"]:
                    entities = [
                        {"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk14"},
                        {"content-hint": "Apple_HFS", "dev-entry": "/dev/disk14s1"},
                    ]
                    if state["mounted"]:
                        entities[1]["mount-point"] = mountpoint
                    images.append({"image-path": os.path.realpath(dmg_path), "system-entities": entities})
                return _completed(cmd, returncode=0, stdout=_plist_bytes({"images": images}))
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            # Negative check: legacy mountpoint-only call fails and leaves disk attached.
            with self.assertRaisesRegex(RuntimeError, "No such file or directory"):
                self.mac._detach_dmg_mount(mountpoint, attempts=2)
            self.assertTrue(state["attached"])

            # Positive check: passing image_path resolves /dev/disk14 and detaches cleanly.
            self.mac._detach_dmg_mount(mountpoint, image_path=dmg_path, attempts=2)
            self.assertFalse(state["attached"])

    def test_build_dmg_ulmo_canonicalizes_mountpoint_and_detaches_by_device_entry(self):
        stage = os.path.join(self.root, "stage")
        os.makedirs(os.path.join(stage, "LingerX.app"), exist_ok=True)
        os.symlink("/Applications", os.path.join(stage, "Applications"))

        real_work = os.path.join(self.root, "real-work")
        os.makedirs(real_work, exist_ok=True)
        symlink_work = os.path.join(self.root, "sym-work")
        os.symlink(real_work, symlink_work)
        output = os.path.join(self.root, "out", "LingerX.dmg")

        attach_plist = _plist_bytes(
            {
                "system-entities": [
                    {
                        "content-hint": "Apple_HFS",
                        "dev-entry": "/dev/disk21s1",
                        "mount-point": os.path.realpath(real_work),
                    },
                    {
                        "content-hint": "GUID_partition_scheme",
                        "dev-entry": "/dev/disk21",
                    },
                ]
            }
        )
        attach_cmds = []

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "attach"):
                attach_cmds.append(cmd)
                return _completed(cmd, returncode=0, stdout=attach_plist)
            if cmd[:4] == ("diskutil", "image", "create", "from"):
                with open(cmd[-1], "wb") as out:
                    out.write(b"ULMO")
            return _completed(cmd, returncode=0)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "_diskutil_supports_image_create", return_value=True),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_detach_dmg_mount") as detach_mock,
            mock.patch.object(self.mac, "dmg_format_of", return_value="ULMO"),
        ):
            self.mac.build_dmg_ulmo(stage, symlink_work, output, "LingerX 1.0.0")

        self.assertEqual(len(attach_cmds), 1)
        attach_cmd = attach_cmds[0]
        self.assertIn("-plist", attach_cmd)
        mp = attach_cmd[attach_cmd.index("-mountpoint") + 1]
        self.assertEqual(mp, os.path.realpath(mp))
        self.assertTrue(mp.startswith(os.path.realpath(real_work)))

        expected_rw = os.path.join(os.path.realpath(real_work), "rw-layout.dmg")
        detach_mock.assert_called_once_with("/dev/disk21", image_path=expected_rw)

    def test_build_dmg_ulmo_still_detaches_by_device_on_copy_error(self):
        stage = os.path.join(self.root, "stage")
        os.makedirs(os.path.join(stage, "LingerX.app"), exist_ok=True)
        os.symlink("/Applications", os.path.join(stage, "Applications"))
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        output = os.path.join(self.root, "out", "LingerX.dmg")

        attach_plist = _plist_bytes(
            {
                "system-entities": [
                    {"content-hint": "Apple_HFS", "dev-entry": "/dev/disk22s1"},
                    {"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk22"},
                ]
            }
        )

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "attach"):
                return _completed(cmd, returncode=0, stdout=attach_plist)
            if cmd[0] == "cp":
                raise subprocess.CalledProcessError(1, cmd)
            return _completed(cmd, returncode=0)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_detach_dmg_mount") as detach_mock,
        ):
            with self.assertRaises(subprocess.CalledProcessError):
                self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        expected_rw = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        detach_mock.assert_called_once_with("/dev/disk22", image_path=expected_rw)


@unittest.skipUnless(
    sys.platform == "darwin" and shutil.which("hdiutil") is not None,
    "requires native macOS hdiutil",
)
class RealMacOsDmgDetachSmokeTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_mac_package()
        self.workdir = tempfile.mkdtemp(prefix="linger-real-dmg-smoke-")
        self.rw_dmg = os.path.join(os.path.realpath(self.workdir), "rw-layout.dmg")
        self.addCleanup(self._cleanup_dmg)

    def _cleanup_dmg(self):
        attached, dev_entry = self.mac._query_attached_dmg(self.rw_dmg)
        if attached and dev_entry:
            subprocess.run(["hdiutil", "detach", "-force", dev_entry], capture_output=True)
        shutil.rmtree(self.workdir, ignore_errors=True)

    def test_real_hfs_dmg_attach_copy_detach_and_unmounted_recovery(self):
        mountpoint = os.path.realpath(
            tempfile.mkdtemp(prefix="linger-dmg-mnt-", dir=self.workdir)
        )
        self.mac.run(
            "hdiutil",
            "create",
            "-size",
            "16m",
            "-fs",
            "HFS+",
            "-volname",
            "LingerSmoke",
            "-ov",
            self.rw_dmg,
            stdout=subprocess.DEVNULL,
        )

        # 1. Normal path: attach with -plist, verify whole-disk /dev/diskN, copy file, detach.
        attach_result = self.mac.run(
            "hdiutil",
            "attach",
            "-nobrowse",
            "-noverify",
            "-readwrite",
            "-mountpoint",
            mountpoint,
            "-plist",
            self.rw_dmg,
            stdout=subprocess.PIPE,
        )
        dev_entry = self.mac._parse_attached_dmg_device(attach_result.stdout)
        self.assertIsNotNone(dev_entry)
        self.assertRegex(dev_entry, r"^/dev/disk\d+$")

        payload = os.path.join(mountpoint, "hello.txt")
        with open(payload, "w", encoding="utf-8") as out:
            out.write("linger-smoke\n")
        self.assertTrue(os.path.isfile(payload))

        self.mac._detach_dmg_mount(dev_entry, image_path=self.rw_dmg)
        self.assertEqual(self.mac._query_attached_dmg(self.rw_dmg), (False, None))

        # 2. Negative + recovery path on real macOS: unmount filesystem while
        # backing disk image remains attached; prove legacy mountpoint-only
        # `hdiutil detach -force <mountpoint>` fails while image stays attached,
        # then verify `_detach_dmg_mount` detaches cleanly via device lookup.
        self.mac.run(
            "hdiutil",
            "attach",
            "-nobrowse",
            "-noverify",
            "-readwrite",
            "-mountpoint",
            mountpoint,
            "-plist",
            self.rw_dmg,
            stdout=subprocess.PIPE,
        )
        subprocess.run(
            ["diskutil", "unmount", mountpoint],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        attached, still_dev = self.mac._query_attached_dmg(self.rw_dmg)
        self.assertTrue(attached)
        self.assertRegex(still_dev, r"^/dev/disk\d+$")

        legacy_force = subprocess.run(
            ["hdiutil", "detach", "-force", mountpoint],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        self.assertNotEqual(legacy_force.returncode, 0)
        self.assertEqual(self.mac._query_attached_dmg(self.rw_dmg)[0], True)

        self.mac._detach_dmg_mount(mountpoint, image_path=self.rw_dmg, attempts=2)
        self.assertEqual(self.mac._query_attached_dmg(self.rw_dmg), (False, None))

        # 3. Busy-handle force detach on real macOS: hold an open file descriptor on
        # the volume and verify `_detach_dmg_mount` falls through to `-force` on the
        # whole-disk device entry and leaves zero remaining hdiutil attachment.
        attach_busy = self.mac.run(
            "hdiutil",
            "attach",
            "-nobrowse",
            "-noverify",
            "-readwrite",
            "-mountpoint",
            mountpoint,
            "-plist",
            self.rw_dmg,
            stdout=subprocess.PIPE,
        )
        busy_dev = self.mac._parse_attached_dmg_device(attach_busy.stdout)
        self.assertRegex(busy_dev, r"^/dev/disk\d+$")
        with open(os.path.join(mountpoint, "busy.txt"), "w", encoding="utf-8") as hold:
            hold.write("holding-open-fd\n")
            hold.flush()
            self.mac._detach_dmg_mount(busy_dev, image_path=self.rw_dmg, attempts=1)
        self.assertEqual(self.mac._query_attached_dmg(self.rw_dmg), (False, None))


if __name__ == "__main__":
    unittest.main()
