"""Unit and real-macOS regression tests for macOS DMG device-based detach.

    python3 -m unittest discover -s apps/desktop/packaging -p '*_test.py'
"""
import contextlib
import errno
import importlib.util
import io
import os
from pathlib import Path
import plistlib
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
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


def _info_plist_for(entries):
    """Builds `hdiutil info -plist` bytes from a list of image spec tuples.

    Each tuple may be:
      - (image_path, dev_entry)
      - (image_path, dev_entry, mount_point)
      - (image_path, dev_entry, mount_point, extra_dev_entries)
    """
    images = []
    for entry in entries:
        image_path = entry[0]
        dev_entry = entry[1]
        mount_point = entry[2] if len(entry) >= 3 else None
        extra_dev_entries = entry[3] if len(entry) >= 4 else ()
        entities = []
        if dev_entry is not None:
            entities.append({"content-hint": "GUID_partition_scheme", "dev-entry": dev_entry})
            if isinstance(dev_entry, str) and dev_entry.startswith("/dev/disk"):
                hfs_entity = {"content-hint": "Apple_HFS", "dev-entry": f"{dev_entry}s1"}
                if mount_point is not None:
                    hfs_entity["mount-point"] = mount_point
                entities.append(hfs_entity)
        for extra_dev in extra_dev_entries:
            entities.append({"content-hint": "Apple_HFS", "dev-entry": extra_dev})
        record = {"system-entities": entities}
        if image_path is not None:
            record["image-path"] = image_path
        images.append(record)
    return _plist_bytes({"images": images})


class _FakePopen:
    """Minimal Popen stand-in for testing incremental bounded diagnostic reads."""

    def __init__(self, stdout_bytes=b"", returncode=0, *, hang=False, pid=4242):
        self.stdout = io.BytesIO(stdout_bytes)
        self._exit_code = returncode
        self.returncode = None if hang else returncode
        self._hang = hang
        self.pid = pid
        self.terminated = False
        self.killed = False
        self.waited = False

    def poll(self):
        if self._hang and not self.terminated and not self.killed:
            return None
        if self.returncode is None:
            self.returncode = self._exit_code
        return self.returncode

    def wait(self, timeout=None):
        self.waited = True
        if self._hang and not self.terminated and not self.killed:
            raise subprocess.TimeoutExpired(["lsof"], timeout or 0)
        if self.returncode is None:
            self.returncode = self._exit_code
        return self.returncode

    def terminate(self):
        self.terminated = True
        self._exit_code = -15

    def kill(self):
        self.killed = True
        self._exit_code = -9


def _safe_teardown_dmg_workdir(mac, workdir, image_paths):
    """Detaches test DMGs and removes workdir only after every image is confirmed detached."""
    all_confirmed_detached = True
    for image_path in image_paths:
        status, dev_entry, _ = mac._query_attached_dmg(image_path)
        if status == "not_attached":
            continue
        if status == "attached" and dev_entry:
            try:
                subprocess.run(
                    ["hdiutil", "detach", "-force", dev_entry],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    timeout=30,
                    check=False,
                )
            except subprocess.TimeoutExpired:
                pass
            post_status, _, _ = mac._query_attached_dmg(image_path)
            if post_status == "not_attached":
                continue
        all_confirmed_detached = False
    if all_confirmed_detached and os.path.isdir(workdir):
        for entry in os.listdir(workdir):
            if os.path.ismount(os.path.join(workdir, entry)):
                all_confirmed_detached = False
                break
    if all_confirmed_detached:
        shutil.rmtree(workdir, ignore_errors=True)
    return all_confirmed_detached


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

    def test_rejects_arbitrary_non_disk_dev_entry_without_fallback(self):
        arbitrary = _plist_bytes(
            {
                "system-entities": [
                    {"content-hint": "Apple_HFS", "dev-entry": "/Volumes/Unrelated"},
                    {"content-hint": "Apple_HFS", "dev-entry": "-force"},
                ]
            }
        )
        self.assertIsNone(self.mac._parse_attached_dmg_device(arbitrary))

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


class QueryAttachedDmgTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_mac_package()
        self.root = tempfile.mkdtemp(prefix="linger-dmg-query-unit-")
        self.addCleanup(shutil.rmtree, self.root, True)

    def test_returns_not_attached_only_when_all_records_valid_and_none_match(self):
        dmg_a = os.path.join(self.root, "a.dmg")
        dmg_b = os.path.join(self.root, "b.dmg")
        payload = _info_plist_for([(os.path.realpath(dmg_b), "/dev/disk6")])
        with mock.patch.object(
            self.mac.subprocess,
            "run",
            return_value=_completed(["hdiutil", "info", "-plist"], stdout=payload),
        ):
            status, dev, detail = self.mac._query_attached_dmg(dmg_a)
        self.assertEqual((status, dev, detail), ("not_attached", None, ""))

    def test_returns_unknown_when_record_missing_image_path_and_unmatched(self):
        dmg_a = os.path.join(self.root, "a.dmg")
        payload = _info_plist_for([(None, "/dev/disk6")])
        with (
            mock.patch.object(
                self.mac.subprocess,
                "run",
                return_value=_completed(["hdiutil", "info", "-plist"], stdout=payload),
            ),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            status, dev, detail = self.mac._query_attached_dmg(dmg_a)
        self.assertEqual(status, "unknown")
        self.assertIsNone(dev)
        self.assertIn("missing a valid image-path", detail)

    def test_still_matches_attached_record_even_if_another_record_lacks_image_path(self):
        dmg_a = os.path.join(self.root, "a.dmg")
        payload = _info_plist_for([(None, "/dev/disk5"), (os.path.realpath(dmg_a), "/dev/disk8")])
        with mock.patch.object(
            self.mac.subprocess,
            "run",
            return_value=_completed(["hdiutil", "info", "-plist"], stdout=payload),
        ):
            status, dev, detail = self.mac._query_attached_dmg(dmg_a)
        self.assertEqual((status, dev, detail), ("attached", "/dev/disk8", ""))

    def test_returns_unknown_on_nonzero_exit_corrupted_xml_or_missing_images_list(self):
        dmg_a = os.path.join(self.root, "a.dmg")
        bad_responses = [
            _completed(["hdiutil", "info", "-plist"], returncode=1, stderr=b"info failed\n"),
            _completed(["hdiutil", "info", "-plist"], returncode=0, stdout=b"<?xml version='1.0'?><broken"),
            _completed(["hdiutil", "info", "-plist"], returncode=0, stdout=_plist_bytes({"vendor": "Apple"})),
            _completed(["hdiutil", "info", "-plist"], returncode=0, stdout=_plist_bytes({"images": ["not-a-dict"]})),
        ]
        for response in bad_responses:
            with (
                mock.patch.object(self.mac.subprocess, "run", return_value=response),
                mock.patch.object(sys, "stderr", io.StringIO()),
            ):
                status, dev, _ = self.mac._query_attached_dmg(dmg_a)
            self.assertEqual(status, "unknown")
            self.assertIsNone(dev)

    def test_preserves_trailing_whitespace_in_image_path_without_cross_matching(self):
        dmg_a = os.path.join(self.root, "rw-layout.dmg")
        dmg_b_space = os.path.join(self.root, "rw-layout.dmg ")
        payload = _info_plist_for([(os.path.realpath(dmg_b_space), "/dev/disk6")])
        with mock.patch.object(
            self.mac.subprocess,
            "run",
            return_value=_completed(["hdiutil", "info", "-plist"], stdout=payload),
        ):
            self.assertEqual(self.mac._query_attached_dmg(dmg_a), ("not_attached", None, ""))
            self.assertEqual(self.mac._query_attached_dmg(dmg_b_space), ("attached", "/dev/disk6", ""))


class DetachDmgMountTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_mac_package()
        self.root = tempfile.mkdtemp(prefix="linger-dmg-detach-unit-")
        self.addCleanup(shutil.rmtree, self.root, True)

    def test_reverify_prevents_detaching_reassigned_stale_device_after_backoff(self):
        # Image A fails detach on /dev/disk6 (exit 16). During backoff, image A
        # detaches and unrelated image B mounts at /dev/disk6. Attempt 2 MUST
        # re-verify via `hdiutil info -plist`, confirm A is gone, and NEVER
        # issue detach or -force against /dev/disk6 (image B).
        dmg_a = os.path.join(self.root, "image-a.dmg")
        dmg_b = os.path.join(self.root, "image-b.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        commands = []
        info_calls = [0]

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "info", "-plist"]:
                info_calls[0] += 1
                if info_calls[0] == 1:
                    return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_a), "/dev/disk6")]))
                # After backoff: A is gone and unrelated image B owns /dev/disk6.
                return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_b), "/dev/disk6")]))
            if cmd == ["hdiutil", "detach", "/dev/disk6"]:
                if info_calls[0] > 1:
                    raise AssertionError("Must never detach /dev/disk6 once reassigned to image B")
                return _completed(
                    cmd, returncode=16, stderr=b'hdiutil: couldn\'t unmount "disk6" - Resource busy\n'
                )
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep") as sleep_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(mountpoint, image_path=dmg_a, device="/dev/disk6", attempts=5)

        self.assertEqual(
            commands,
            [
                ["hdiutil", "info", "-plist"],
                ["hdiutil", "detach", "/dev/disk6"],
                ["hdiutil", "info", "-plist"],
            ],
        )
        sleep_mock.assert_called_once_with(1)

    def test_reverify_switches_to_new_device_when_image_moves_and_old_device_reassigned(self):
        dmg_a = os.path.join(self.root, "image-a.dmg")
        dmg_b = os.path.join(self.root, "image-b.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        commands = []
        state = {"stage": "a_on_disk6"}

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "info", "-plist"]:
                if state["stage"] == "a_on_disk6":
                    return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_a), "/dev/disk6")]))
                if state["stage"] == "a_moved_to_disk9":
                    return _completed(
                        cmd,
                        stdout=_info_plist_for(
                            [
                                (os.path.realpath(dmg_b), "/dev/disk6"),
                                (os.path.realpath(dmg_a), "/dev/disk9"),
                            ]
                        ),
                    )
                return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_b), "/dev/disk6")]))
            if cmd == ["hdiutil", "detach", "/dev/disk6"]:
                if state["stage"] != "a_on_disk6":
                    raise AssertionError("Must not touch /dev/disk6 once owned by image B")
                state["stage"] = "a_moved_to_disk9"
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "/dev/disk9"]:
                state["stage"] = "a_detached"
                return _completed(cmd, returncode=0, stdout=b'"disk9" ejected.\n')
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(mountpoint, image_path=dmg_a, device="/dev/disk6", attempts=5)

        self.assertEqual(
            commands,
            [
                ["hdiutil", "info", "-plist"],
                ["hdiutil", "detach", "/dev/disk6"],
                ["hdiutil", "info", "-plist"],
                ["hdiutil", "detach", "/dev/disk9"],
                ["hdiutil", "info", "-plist"],
            ],
        )

    def test_reverify_prevents_force_detach_when_reassigned_right_before_force(self):
        dmg_a = os.path.join(self.root, "image-a.dmg")
        dmg_b = os.path.join(self.root, "image-b.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        commands = []
        info_calls = [0]

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "info", "-plist"]:
                info_calls[0] += 1
                if info_calls[0] == 1:
                    return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_a), "/dev/disk6")]))
                return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_b), "/dev/disk6")]))
            if cmd == ["hdiutil", "detach", "/dev/disk6"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd[:3] == ["hdiutil", "detach", "-force"]:
                raise AssertionError("Must never issue -force against reassigned /dev/disk6")
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(mountpoint, image_path=dmg_a, device="/dev/disk6", attempts=1)

        self.assertNotIn(["hdiutil", "detach", "-force", "/dev/disk6"], commands)

    def test_unknown_hdiutil_info_never_detaches_or_forces_and_fails_closed(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")

        cases = [
            _completed(["hdiutil", "info", "-plist"], stdout=_info_plist_for([(None, "/dev/disk6")])),
            _completed(["hdiutil", "info", "-plist"], returncode=1, stderr=b"hdiutil: info failed\n"),
            _completed(["hdiutil", "info", "-plist"], stdout=b"<?xml version='1.0'?><broken"),
        ]
        for info_response in cases:
            commands = []

            def fake_subprocess_run(cmd, **kwargs):
                commands.append(cmd)
                if cmd == ["hdiutil", "info", "-plist"]:
                    return info_response
                raise AssertionError(f"Must never run {cmd} while hdiutil info is unknown")

            with (
                mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
                mock.patch.object(self.mac.time, "sleep"),
                mock.patch.object(sys, "stderr", io.StringIO()),
            ):
                with self.assertRaisesRegex(RuntimeError, "Refusing hdiutil detach -force"):
                    self.mac._detach_dmg_mount(
                        mountpoint, image_path=dmg_path, device="/dev/disk6", attempts=2
                    )
            self.assertTrue(all(c == ["hdiutil", "info", "-plist"] for c in commands))

    def test_force_zero_exit_followed_by_hdiutil_info_failure_fails_closed(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        attached_payload = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk15")])
        info_calls = [0]

        def fake_subprocess_run(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                info_calls[0] += 1
                if info_calls[0] <= 2:
                    return _completed(cmd, stdout=attached_payload)
                return _completed(cmd, returncode=1, stderr=b"hdiutil: info crashed\n")
            if cmd == ["hdiutil", "detach", "/dev/disk15"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk15"]:
                return _completed(cmd, returncode=0, stdout=b'"disk15" ejected.\n')
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(RuntimeError, "Failed to confirm DMG .* is detached"):
                self.mac._detach_dmg_mount(mountpoint, image_path=dmg_path, attempts=1)

    def test_attached_then_corrupted_xml_after_detach_zero_exit_fails_closed(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        attached_payload = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk16")])
        info_calls = [0]

        def fake_subprocess_run(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                info_calls[0] += 1
                if info_calls[0] == 1:
                    return _completed(cmd, stdout=attached_payload)
                return _completed(cmd, returncode=0, stdout=b"<?xml version='1.0'?><corrupt")
            if cmd == ["hdiutil", "detach", "/dev/disk16"]:
                return _completed(cmd, returncode=0, stdout=b'"disk16" ejected.\n')
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(RuntimeError, "Refusing hdiutil detach -force"):
                self.mac._detach_dmg_mount(mountpoint, image_path=dmg_path, attempts=2)

    def test_already_detached_image_returns_cleanly_without_detach_or_locale_matching(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        empty_info = _plist_bytes({"images": []})
        commands = []

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, returncode=0, stdout=empty_info)
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep") as sleep_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(mountpoint, image_path=dmg_path, device="/dev/disk9", attempts=5)

        self.assertEqual(commands, [["hdiutil", "info", "-plist"]])
        sleep_mock.assert_not_called()

    def test_concurrent_detach_with_non_english_stderr_confirms_cleanly(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        info_calls = [0]

        def fake_subprocess_run(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                info_calls[0] += 1
                if info_calls[0] == 1:
                    return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_path), "/dev/disk9")]))
                return _completed(cmd, stdout=_plist_bytes({"images": []}))
            if cmd == ["hdiutil", "detach", "/dev/disk9"]:
                # Deliberately non-English ASCII error to verify decisions rely
                # only on structured `hdiutil info -plist`, not English prose.
                return _completed(
                    cmd,
                    returncode=1,
                    stderr=b"hdiutil: detach failed - Datei oder Verzeichnis nicht gefunden\n",
                )
            raise AssertionError(f"Unexpected command: {cmd}")

        stderr_buf = io.StringIO()
        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", stderr_buf),
        ):
            self.mac._detach_dmg_mount(mountpoint, image_path=dmg_path, attempts=2)

        self.assertIn("Datei oder Verzeichnis nicht gefunden", stderr_buf.getvalue())
        self.assertIn("is detached", stderr_buf.getvalue())

    def test_still_attached_image_failing_all_attempts_raises_with_stderr_diagnostics(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk12")])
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
                self.mac._detach_dmg_mount(mountpoint, image_path=dmg_path, attempts=2)

        self.assertIn("/dev/disk12", str(ctx.exception))
        self.assertIn("Resource busy (pid 4242)", str(ctx.exception))
        self.assertIn(["hdiutil", "detach", "-force", "/dev/disk12"], commands)
        self.assertIn("Resource busy (pid 4242)", stderr_buf.getvalue())

    def test_force_zero_exit_still_fails_if_hdiutil_info_shows_image_attached(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk15")])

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
                self.mac._detach_dmg_mount(mountpoint, image_path=dmg_path, attempts=1)

    def test_legacy_positional_and_keyword_attempts_signatures_work(self):
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)

        # Positional: _detach_dmg_mount(mountpoint, 3)
        pos_cmds = []

        def fake_pos(cmd, **kwargs):
            pos_cmds.append(cmd)
            if len(pos_cmds) < 3:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            return _completed(cmd, returncode=0)

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_pos),
            mock.patch.object(self.mac.time, "sleep") as sleep_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(mountpoint, 3)
        self.assertEqual(pos_cmds, [["hdiutil", "detach", real_mp]] * 3)
        self.assertEqual([c.args for c in sleep_mock.call_args_list], [(1,), (2,)])

        # Keyword: _detach_dmg_mount(mountpoint, attempts=2)
        kw_cmds = []

        def fake_kw(cmd, **kwargs):
            kw_cmds.append(cmd)
            if cmd[:3] == ["hdiutil", "detach", "-force"]:
                return _completed(cmd, returncode=0)
            return _completed(cmd, returncode=16, stderr=b"Resource busy\n")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_kw),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(mountpoint, attempts=2)
        self.assertEqual(
            kw_cmds,
            [
                ["hdiutil", "detach", real_mp],
                ["hdiutil", "detach", real_mp],
                ["hdiutil", "detach", "-force", real_mp],
            ],
        )

    def test_negative_mountpoint_only_detach_fails_after_unmount_while_device_detach_succeeds(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.realpath(os.path.join(self.root, "mnt"))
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
                if state["attached"]:
                    return _completed(
                        cmd, stdout=_info_plist_for([(os.path.realpath(dmg_path), "/dev/disk14")])
                    )
                return _completed(cmd, stdout=_plist_bytes({"images": []}))
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.time, "sleep"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            # Negative check: legacy mountpoint-only call fails and leaves disk attached.
            with self.assertRaisesRegex(RuntimeError, "No such file or directory"):
                self.mac._detach_dmg_mount(mountpoint, 2)
            self.assertTrue(state["attached"])

            # Positive check: passing image_path resolves /dev/disk14 and detaches cleanly.
            self.mac._detach_dmg_mount(mountpoint, image_path=dmg_path, attempts=2)
            self.assertFalse(state["attached"])

    def test_trailing_space_image_b_not_detached_when_detaching_image_a(self):
        dmg_a = os.path.join(self.root, "rw-layout.dmg")
        dmg_b_space = os.path.join(self.root, "rw-layout.dmg ")
        mountpoint = os.path.join(self.root, "mnt")
        commands = []

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_b_space), "/dev/disk6")]))
            raise AssertionError(f"Must never detach trailing-space image B: {cmd}")

        with mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run):
            self.mac._detach_dmg_mount(mountpoint, image_path=dmg_a, device="/dev/disk6", attempts=2)
        self.assertEqual(commands, [["hdiutil", "info", "-plist"]])

    def test_explicit_device_without_image_path_raises_value_error_with_zero_hdiutil_calls(self):
        mountpoint = os.path.join(self.root, "mnt")
        with mock.patch.object(self.mac.subprocess, "run") as run_mock:
            with self.assertRaisesRegex(ValueError, "device requires image_path"):
                self.mac._detach_dmg_mount(mountpoint, device="/dev/disk6")
        run_mock.assert_not_called()

    def test_raw_device_mountpoint_without_image_path_rejected_and_legacy_force_is_single_shot(self):
        # Raw, normalized, Path, trailing-space, and symlink-resolved /dev/* or
        # block/char device targets without image_path must fail closed with
        # _UnconfirmedDmgDetachError and 0 hdiutil calls.
        sym_to_dev = os.path.join(self.root, "sneaky-dev-link")
        os.symlink("/dev/disk22", sym_to_dev)
        sym_to_norm_dev = os.path.join(self.root, "sneaky-norm-dev-link")
        os.symlink("/dev/./disk22", sym_to_norm_dev)
        sym_trailing_space_null = os.path.join(self.root, "fake_dev ")
        os.symlink("/dev/null", sym_trailing_space_null)
        sym_trailing_space_disk = os.path.join(self.root, "fake_disk_link ")
        os.symlink("/dev/disk22", sym_trailing_space_disk)

        for blank_target in ("", "   ", "\t\n"):
            with self.subTest(blank=blank_target):
                with mock.patch.object(self.mac.subprocess, "run") as run_mock:
                    with self.assertRaises(self.mac._UnconfirmedDmgDetachError):
                        self.mac._detach_dmg_mount(blank_target, attempts=2, force_attempts=4)
                run_mock.assert_not_called()

        device_targets = (
            "/dev/disk6",
            "/dev/disk6s1",
            "/dev/disk14s2s1",
            "/dev/disk22 ",
            " /dev/disk22 ",
            Path("/dev/disk22"),
            Path("/dev/disk22 "),
            "/dev/./disk22",
            "//dev/disk22",
            "/dev/rdisk22",
            "/private/dev/disk22",
            sym_to_dev,
            Path(sym_to_dev),
            sym_to_norm_dev,
            sym_trailing_space_null,
            Path(sym_trailing_space_null),
            sym_trailing_space_disk,
        )
        for raw_dev in device_targets:
            with self.subTest(target=raw_dev):
                with mock.patch.object(self.mac.subprocess, "run") as run_mock:
                    with self.assertRaisesRegex(
                        self.mac._UnconfirmedDmgDetachError, "device requires image_path"
                    ):
                        self.mac._detach_dmg_mount(raw_dev, attempts=2, force_attempts=4)
                run_mock.assert_not_called()

        # Unstripped trailing-space path whose exact stat returns S_IFBLK or S_IFCHR
        # (while the stripped path does not exist) must ALSO be rejected with 0 hdiutil calls.
        trailing_blk = os.path.join(self.root, "fake_blk ")
        trailing_blk_real = os.path.realpath(trailing_blk)
        real_stat = os.stat
        real_lstat = os.lstat
        for dev_mode in (stat.S_IFBLK | 0o600, stat.S_IFCHR | 0o600):
            fake_dev_stat = os.stat_result((dev_mode, 1, 1, 1, 0, 0, 0, 0, 0, 0))

            def fake_stat_fn(path, *args, _mode_res=fake_dev_stat, _orig=real_stat, **kwargs):
                if path in (trailing_blk, trailing_blk_real):
                    return _mode_res
                return _orig(path, *args, **kwargs)

            def fake_lstat_fn(path, *args, _mode_res=fake_dev_stat, _orig=real_lstat, **kwargs):
                if path in (trailing_blk, trailing_blk_real):
                    return _mode_res
                return _orig(path, *args, **kwargs)

            with self.subTest(dev_mode=oct(dev_mode)):
                with (
                    mock.patch.object(self.mac.os, "stat", side_effect=fake_stat_fn),
                    mock.patch.object(self.mac.os, "lstat", side_effect=fake_lstat_fn),
                    mock.patch.object(self.mac.subprocess, "run") as run_mock,
                ):
                    with self.assertRaisesRegex(
                        self.mac._UnconfirmedDmgDetachError, "device requires image_path"
                    ):
                        self.mac._detach_dmg_mount(trailing_blk, attempts=1, force_attempts=4)
                run_mock.assert_not_called()

        # Mid-flight symlink swap: trailing-space mountpoint dir on regular detach,
        # then replaced by a trailing-space symlink to /dev/null before -force -> 0 -force calls!
        swapped_mp = os.path.join(self.root, "swapped-mnt ")
        os.makedirs(swapped_mp, exist_ok=True)
        swap_cmds = []

        def fake_swap_run(cmd, **kwargs):
            swap_cmds.append(cmd)
            if cmd[:3] == ["hdiutil", "detach", "-force"]:
                raise AssertionError("Must never invoke -force on target swapped to /dev/null")
            os.rmdir(swapped_mp)
            os.symlink("/dev/null", swapped_mp)
            return _completed(cmd, returncode=16, stderr=b"Resource busy\n")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_swap_run),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(
                self.mac._UnconfirmedDmgDetachError, "Refusing unverified hdiutil detach -force"
            ):
                self.mac._detach_dmg_mount(swapped_mp, attempts=1, force_attempts=4)
        self.assertEqual(len(swap_cmds), 1)
        self.assertNotIn("-force", swap_cmds[0])

        # Legacy mountpoint-only call (no image_path) must NEVER retry -force blindly.
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        commands = []

        def fake_run(cmd, **kwargs):
            commands.append(cmd)
            return _completed(cmd, returncode=16, stderr=b"Resource busy\n")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
            mock.patch.object(self.mac.os.path, "ismount", return_value=False),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError):
                self.mac._detach_dmg_mount(
                    mountpoint, attempts=2, force_attempts=4, sleep_fn=lambda _: None
                )

        self.assertEqual(
            commands,
            [
                ["hdiutil", "detach", real_mp],
                ["hdiutil", "detach", real_mp],
                ["hdiutil", "detach", "-force", real_mp],
            ],
        )

    def test_spotlight_nudge_propagates_unknown_timeout_missing_dev_and_not_attached_in_detach(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        attached_valid = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])
        attached_no_dev = _plist_bytes(
            {
                "images": [
                    {
                        "image-path": os.path.realpath(dmg_path),
                        "system-entities": [
                            {"content-hint": "Apple_HFS", "dev-entry": "/Volumes/Bad", "mount-point": real_mp}
                        ],
                    }
                ]
            }
        )

        # Cases 1-3: inside pre-force Spotlight helper, hdiutil info returns unknown,
        # times out, or returns attached without a validated /dev/diskN -> MUST abort
        # immediately with _UnconfirmedDmgDetachError (0 mdutil, 0 flush, 0 -force).
        uncertain_cases = (
            ("unknown", _completed(["hdiutil", "info", "-plist"], returncode=1, stderr=b"info err\n")),
            ("timeout", subprocess.TimeoutExpired(["hdiutil", "info", "-plist"], 15)),
            ("missing_dev", _completed(["hdiutil", "info", "-plist"], stdout=attached_no_dev)),
        )
        for label, nudge_effect in uncertain_cases:
            with self.subTest(case=label):
                events = []
                info_calls = [0]

                def fake_run(cmd, _eff=nudge_effect, **kwargs):
                    events.append(tuple(cmd))
                    if cmd == ["hdiutil", "info", "-plist"]:
                        info_calls[0] += 1
                        if info_calls[0] == 1:
                            return _completed(cmd, stdout=attached_valid)
                        if isinstance(_eff, Exception):
                            raise _eff
                        return _eff
                    if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                        return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
                    raise AssertionError(f"Must never run {cmd} after Spotlight {label}")

                with (
                    mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
                    mock.patch.object(self.mac.os.path, "ismount", return_value=True),
                    mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
                    mock.patch.object(self.mac, "_flush_filesystem_buffers") as flush_mock,
                    mock.patch.object(sys, "stderr", io.StringIO()),
                ):
                    with self.assertRaisesRegex(
                        self.mac._UnconfirmedDmgDetachError, "Refusing hdiutil detach -force"
                    ):
                        self.mac._detach_dmg_mount(
                            mountpoint,
                            image_path=dmg_path,
                            device="/dev/disk22",
                            attempts=1,
                            force_attempts=4,
                            sleep_fn=lambda _: None,
                        )
                self.assertEqual(
                    events,
                    [
                        ("hdiutil", "info", "-plist"),
                        ("hdiutil", "detach", "/dev/disk22"),
                        ("hdiutil", "info", "-plist"),
                    ],
                )
                flush_mock.assert_not_called()

        # Case 4: Spotlight helper's hdiutil info confirms not_attached -> return detached
        # immediately with 0 mdutil, 0 flush, and 0 -force calls!
        events = []
        info_calls = [0]

        def fake_run_detached(cmd, **kwargs):
            events.append(tuple(cmd))
            if cmd == ["hdiutil", "info", "-plist"]:
                info_calls[0] += 1
                if info_calls[0] == 1:
                    return _completed(cmd, stdout=attached_valid)
                return _completed(cmd, stdout=_plist_bytes({"images": []}))
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Must never run {cmd} once not_attached is confirmed")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run_detached),
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
            mock.patch.object(self.mac, "_flush_filesystem_buffers") as flush_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(
                mountpoint,
                image_path=dmg_path,
                device="/dev/disk22",
                attempts=1,
                force_attempts=4,
                sleep_fn=lambda _: None,
            )
        self.assertEqual(
            events,
            [
                ("hdiutil", "info", "-plist"),
                ("hdiutil", "detach", "/dev/disk22"),
                ("hdiutil", "info", "-plist"),
            ],
        )
        flush_mock.assert_not_called()

    def test_shared_deadline_caps_entire_detach_including_diagnostics_and_child_reaping(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])

        # Case 1: Budget fully exhausted by the final -force attempt -> diagnostics skip
        # completely with 0 diagnostic hdiutil info / lsof spawns and elapsed == max_total_seconds.
        clock = {"now": 1000.0}
        popen_calls = []

        def fake_run_exhausted(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=attached_info)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                clock["now"] += 30.0
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                # Consumes up to 89.5s, leaving 0.5s for post_info which hits 90.0s.
                clock["now"] += 59.5
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        # Let post-force hdiutil info consume the remaining 0.5s to reach exactly 90.0s.
        info_count = [0]

        def fake_run_exhausted_counted(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                info_count[0] += 1
                if info_count[0] == 3:
                    clock["now"] += 0.5
                return _completed(cmd, stdout=attached_info)
            return fake_run_exhausted(cmd, **kwargs)

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run_exhausted_counted),
            mock.patch.object(self.mac.subprocess, "Popen", side_effect=lambda *a, **kw: popen_calls.append(a)),
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(
                self.mac.shutil,
                "which",
                side_effect=lambda name: "/usr/sbin/lsof" if name == "lsof" else None,
            ),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError) as ctx:
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=1,
                    force_attempts=1,
                    max_total_seconds=90.0,
                    monotonic_fn=lambda: clock["now"],
                    sleep_fn=lambda s: clock.__setitem__("now", clock["now"] + s),
                )

        self.assertLessEqual(clock["now"] - 1000.0, 90.0)
        self.assertEqual(info_count[0], 3)  # No 4th diagnostic hdiutil info call!
        self.assertEqual(popen_calls, [])
        self.assertIn("diagnostics skipped: detach time budget exhausted", str(ctx.exception))

        # Case 2: Only 1.5s remain before diagnostics; diagnostic hdiutil info takes 1.0s
        # (clamped to 1.5s, NOT 15s), leaving 0.5s for lsof (0.2s read + 0.3s reserved reap).
        # Reap wait MUST be strictly positive (never wait(0)) and total elapsed stays <= 90.0s!
        clock["now"] = 2000.0
        diag_info_timeouts = []
        wait_timeouts = []
        info_count[0] = 0

        class _ClockedHangingPopen(_FakePopen):
            def __init__(self):
                super().__init__(stdout_bytes=b"", hang=True)

            def wait(self, timeout=None):
                wait_timeouts.append(timeout)
                if timeout:
                    clock["now"] += timeout
                return super().wait(timeout=timeout)

        hanging = _ClockedHangingPopen()

        def fake_run_near_limit(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                info_count[0] += 1
                if info_count[0] == 4:
                    diag_info_timeouts.append(kwargs.get("timeout"))
                    clock["now"] += 1.0  # Leaves 0.5s (> 0.3s reap reserve) for lsof
                return _completed(cmd, stdout=attached_info)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                clock["now"] += 30.0
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                clock["now"] += 58.5  # 88.5s elapsed -> 1.5s remaining for diagnostics
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        def fake_popen_near_limit(cmd, **kwargs):
            # Simulate lsof read consuming the 0.2s read window, leaving 0.3s reap reserve.
            clock["now"] += 0.2
            return hanging

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run_near_limit),
            mock.patch.object(self.mac.subprocess, "Popen", side_effect=fake_popen_near_limit),
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(
                self.mac.shutil,
                "which",
                side_effect=lambda name: "/usr/sbin/lsof" if name == "lsof" else None,
            ),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError):
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=1,
                    force_attempts=1,
                    max_total_seconds=90.0,
                    monotonic_fn=lambda: clock["now"],
                    sleep_fn=lambda s: clock.__setitem__("now", clock["now"] + s),
                )

        self.assertEqual(diag_info_timeouts, [1.5])
        self.assertTrue(hanging.killed)
        self.assertEqual(len(wait_timeouts), 1)
        expected_reap_wait = (
            self.mac._SUBPROCESS_REAP_RESERVE_SECONDS
            - self.mac._DEADLINE_HANDOFF_MARGIN_SECONDS
        )
        self.assertAlmostEqual(wait_timeouts[0], expected_reap_wait, places=6)
        self.assertLessEqual(clock["now"] - 2000.0, 90.0)
        self.mac._wait_for_deferred_reapers(timeout=2.0)
        self.assertEqual(self.mac._UNREAPED_SUBPROCESSES, {})

        # Case 3: Remaining budget <= reap_reserve (0.2s) -> lsof is NOT spawned at all.
        clock["now"] = 3000.0
        popen_calls.clear()
        info_count[0] = 0

        def fake_run_below_reserve(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                info_count[0] += 1
                return _completed(cmd, stdout=attached_info)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                clock["now"] += 30.0
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                clock["now"] += 59.8  # 0.2s left <= 0.3s reap reserve
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run_below_reserve),
            mock.patch.object(self.mac.subprocess, "Popen", side_effect=lambda *a, **kw: popen_calls.append(a)),
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(
                self.mac.shutil,
                "which",
                side_effect=lambda name: "/usr/sbin/lsof" if name == "lsof" else None,
            ),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError) as ctx3:
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=1,
                    force_attempts=1,
                    max_total_seconds=90.0,
                    monotonic_fn=lambda: clock["now"],
                    sleep_fn=lambda s: clock.__setitem__("now", clock["now"] + s),
                )
        self.assertEqual(popen_calls, [])
        self.assertIn("diagnostics skipped: detach time budget exhausted", str(ctx3.exception))

    def _assert_process_already_reaped(self, proc):
        # NEVER call proc.poll() before asserting: proc.poll() itself reaps a zombie
        # and would hide a missing wait() in production code.
        self.assertIsNotNone(
            proc.returncode,
            f"Child pid={proc.pid} was not waited/reaped by package.py (returncode is None)",
        )
        with self.assertRaises(ChildProcessError) as wait_ctx:
            os.waitpid(proc.pid, os.WNOHANG)
        self.assertEqual(wait_ctx.exception.errno, errno.ECHILD)

    def test_reaped_assertion_negative_control_rejects_kill_without_wait(self):
        # Negative control proving _assert_process_already_reaped deterministically fails
        # on a broken implementation that calls kill() + 30ms sleep without wait().
        proc = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(30)"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            proc.kill()
            time.sleep(0.03)
            # 1) Popen.returncode was never populated by wait().
            self.assertIsNone(proc.returncode)
            with self.assertRaises(AssertionError):
                self._assert_process_already_reaped(proc)
            # 2) OS child table entry was NOT reaped (waitpid does NOT raise ECHILD).
            reaped_pid, _ = os.waitpid(proc.pid, os.WNOHANG)
            self.assertIn(reaped_pid, (0, proc.pid))
            if reaped_pid == proc.pid:
                proc.returncode = -9
            else:
                proc.wait(timeout=5)
        finally:
            if proc.returncode is None:
                try:
                    proc.kill()
                except OSError:
                    pass
                try:
                    proc.wait(timeout=5)
                except Exception:
                    pass

    def test_reap_clamps_to_real_remaining_time_and_defers_reap_on_sync_and_lsof_paths(self):
        # Reproduces the exact 1.0s budget + 0.85s startup delay + 0.25s post-kill exit
        # scenario on BOTH full `_detach_dmg_mount` paths (`sync` and `lsof`):
        #   - NO 0.2s wait floor: wait(timeout=...) is strictly <= 0.15s;
        #   - total elapsed stays strictly <= 1.0s (never 1.05s);
        #   - killed-but-unreaped child is explicitly tracked and reaped by the daemon
        #     deferred reaper once the delayed exit finishes.
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])

        class _DelayedPostKillPopen:
            def __init__(self, clock, *, cmd, post_kill_delay, pid):
                self._clock = clock
                self._cmd = cmd
                self._post_kill_delay = post_kill_delay
                self._caller_thread = threading.current_thread()
                self.pid = pid
                self.stdout = io.BytesIO(b"")
                self.returncode = None
                self.killed = False
                self.bounded_wait_timeouts = []
                self.deferred_wait_called = threading.Event()
                self.release_exit = threading.Event()

            def poll(self):
                return self.returncode

            def kill(self):
                self.killed = True

            def wait(self, timeout=None):
                if threading.current_thread() is self._caller_thread:
                    if timeout is not None:
                        self.bounded_wait_timeouts.append(timeout)
                        if timeout < self._post_kill_delay:
                            self._clock["now"] += timeout
                            raise subprocess.TimeoutExpired(self._cmd, timeout)
                        self._clock["now"] += self._post_kill_delay
                    self.returncode = -9
                    return self.returncode
                self.deferred_wait_called.set()
                if self.release_exit.wait(timeout=timeout):
                    self.returncode = -9
                    return self.returncode
                raise subprocess.TimeoutExpired(self._cmd, timeout or 0.0)

        # Path 1: `_flush_filesystem_buffers` (`sync`) inside `_detach_dmg_mount`
        sync_clock = {"now": 100.0}
        sync_proc = _DelayedPostKillPopen(
            sync_clock, cmd=["/bin/sync"], post_kill_delay=0.25, pid=9101
        )
        sync_stderr = io.StringIO()

        def fake_run_sync_path(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=attached_info)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Unexpected command after budget expiry: {cmd}")

        def fake_popen_sync(cmd, **kwargs):
            self.assertEqual(cmd, ["/bin/sync"])
            sync_clock["now"] += 0.85  # Leaves only 0.15s in 1.0s budget!
            return sync_proc

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run_sync_path),
            mock.patch.object(self.mac.subprocess, "Popen", side_effect=fake_popen_sync),
            mock.patch.object(
                self.mac.shutil,
                "which",
                side_effect=lambda name: "/bin/sync" if name == "sync" else None,
            ),
            mock.patch.object(sys, "stderr", sync_stderr),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError):
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=1,
                    force_attempts=1,
                    max_total_seconds=1.0,
                    monotonic_fn=lambda: sync_clock["now"],
                    sleep_fn=lambda s: sync_clock.__setitem__("now", sync_clock["now"] + s),
                )

        try:
            self.assertTrue(sync_proc.killed)
            self.assertEqual(len(sync_proc.bounded_wait_timeouts), 1)
            expected_wait = 0.15 - self.mac._DEADLINE_HANDOFF_MARGIN_SECONDS
            self.assertAlmostEqual(sync_proc.bounded_wait_timeouts[0], expected_wait, places=6)
            self.assertLess(sync_proc.bounded_wait_timeouts[0], 0.15)
            self.assertLessEqual(sync_clock["now"] - 100.0, 1.0 - self.mac._DEADLINE_HANDOFF_MARGIN_SECONDS + 1e-6)
            self.assertTrue(sync_proc.deferred_wait_called.wait(timeout=2.0))
            with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                self.assertIn(id(sync_proc), self.mac._UNREAPED_SUBPROCESSES)
                self.assertEqual(len(self.mac._DEFERRED_REAPER_THREADS), 1)
            self.assertIn("pid=9101", sync_stderr.getvalue())
            self.assertIn("deferring reap", sync_stderr.getvalue())
        finally:
            sync_proc.release_exit.set()
            self.mac._wait_for_deferred_reapers(timeout=2.0)

        self.assertEqual(sync_proc.returncode, -9)
        with self.mac._UNREAPED_SUBPROCESSES_LOCK:
            self.assertEqual(self.mac._UNREAPED_SUBPROCESSES, {})
            self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())

        # Path 2: `_collect_dmg_busy_diagnostics` (`lsof`) inside `_detach_dmg_mount`
        lsof_clock = {"now": 200.0}
        lsof_proc = _DelayedPostKillPopen(
            lsof_clock,
            cmd=["lsof", "-nP", "+f", "--", real_mp],
            post_kill_delay=0.25,
            pid=9102,
        )
        lsof_stderr = io.StringIO()

        def fake_run_lsof_path(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=attached_info)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        def fake_popen_lsof(cmd, **kwargs):
            self.assertEqual(cmd[0], "lsof")
            lsof_clock["now"] += 0.85  # Leaves only 0.15s in 1.0s budget!
            return lsof_proc

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run_lsof_path),
            mock.patch.object(self.mac.subprocess, "Popen", side_effect=fake_popen_lsof),
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(
                self.mac.shutil,
                "which",
                side_effect=lambda name: "/usr/sbin/lsof" if name == "lsof" else None,
            ),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", lsof_stderr),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError):
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=1,
                    force_attempts=1,
                    max_total_seconds=1.0,
                    monotonic_fn=lambda: lsof_clock["now"],
                    sleep_fn=lambda s: lsof_clock.__setitem__("now", lsof_clock["now"] + s),
                )

        try:
            self.assertTrue(lsof_proc.killed)
            self.assertEqual(len(lsof_proc.bounded_wait_timeouts), 1)
            expected_wait = 0.15 - self.mac._DEADLINE_HANDOFF_MARGIN_SECONDS
            self.assertAlmostEqual(lsof_proc.bounded_wait_timeouts[0], expected_wait, places=6)
            self.assertLess(lsof_proc.bounded_wait_timeouts[0], 0.15)
            self.assertLessEqual(lsof_clock["now"] - 200.0, 1.0 - self.mac._DEADLINE_HANDOFF_MARGIN_SECONDS + 1e-6)
            self.assertTrue(lsof_proc.deferred_wait_called.wait(timeout=2.0))
            with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                self.assertIn(id(lsof_proc), self.mac._UNREAPED_SUBPROCESSES)
                self.assertEqual(len(self.mac._DEFERRED_REAPER_THREADS), 1)
            self.assertIn("pid=9102", lsof_stderr.getvalue())
            self.assertIn("deferring reap", lsof_stderr.getvalue())
        finally:
            lsof_proc.release_exit.set()
            self.mac._wait_for_deferred_reapers(timeout=2.0)

        self.assertEqual(lsof_proc.returncode, -9)
        with self.mac._UNREAPED_SUBPROCESSES_LOCK:
            self.assertEqual(self.mac._UNREAPED_SUBPROCESSES, {})
            self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())

        # Path 3: Startup overruns deadline completely (remaining <= 0) -> zero blocking wait
        # on caller thread, immediately tracked and deferred-reaped.
        overrun_clock = {"now": 300.0}
        overrun_proc = _DelayedPostKillPopen(
            overrun_clock, cmd=["/bin/sync"], post_kill_delay=0.25, pid=9103
        )
        with mock.patch.object(sys, "stderr", io.StringIO()):
            self.mac._reap_subprocess(
                overrun_proc,
                deadline=300.0,  # remaining == 0.0
                monotonic=lambda: overrun_clock["now"],
                reap_reserve=0.3,
                graceful=False,
            )
        try:
            self.assertTrue(overrun_proc.killed)
            self.assertEqual(overrun_proc.bounded_wait_timeouts, [])
            self.assertEqual(overrun_clock["now"], 300.0)
            self.assertTrue(overrun_proc.deferred_wait_called.wait(timeout=2.0))
            with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                self.assertIn(id(overrun_proc), self.mac._UNREAPED_SUBPROCESSES)
        finally:
            overrun_proc.release_exit.set()
            self.mac._wait_for_deferred_reapers(timeout=2.0)
        self.assertEqual(overrun_proc.returncode, -9)
        with self.mac._UNREAPED_SUBPROCESSES_LOCK:
            self.assertEqual(self.mac._UNREAPED_SUBPROCESSES, {})
            self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())

        # Path 4: Real OS subprocess with already-expired deadline is killed without
        # blocking caller and reaped cleanly by the background daemon reaper.
        real_proc = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(30)"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            start_real = time.monotonic()
            with mock.patch.object(sys, "stderr", io.StringIO()):
                self.mac._reap_subprocess(
                    real_proc,
                    deadline=start_real - 0.1,  # remaining <= 0
                    monotonic=time.monotonic,
                    reap_reserve=0.3,
                    graceful=False,
                )
            caller_elapsed = time.monotonic() - start_real
            self.assertLess(caller_elapsed, 0.1)
            self.mac._wait_for_deferred_reapers(timeout=2.0)
            self._assert_process_already_reaped(real_proc)
            with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                self.assertEqual(self.mac._UNREAPED_SUBPROCESSES, {})
                self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())
        finally:
            if real_proc.returncode is None:
                try:
                    real_proc.kill()
                except OSError:
                    pass
                try:
                    real_proc.wait(timeout=5)
                except Exception:
                    pass

    def test_deferred_reaper_keeps_processes_on_thread_start_failure_and_wait_errors(self):
        # 1) When Thread.start fails BEFORE spawning optional sync/lsof, skip spawning.
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        popen_calls = []
        with (
            mock.patch.object(
                self.mac.threading.Thread,
                "start",
                side_effect=RuntimeError("can't start new thread"),
            ),
            mock.patch.object(
                self.mac.subprocess,
                "Popen",
                side_effect=lambda *a, **kw: popen_calls.append(a),
            ),
            mock.patch.object(
                self.mac.shutil,
                "which",
                side_effect=lambda name: f"/usr/bin/{name}" if name in ("sync", "lsof") else None,
            ),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.assertFalse(self.mac._flush_filesystem_buffers(timeout=5.0))
            out, note = self.mac._run_bounded_diagnostic_command(
                ["lsof", "-nP", "+f", "--", mountpoint], timeout=5.0
            )
        self.assertEqual(popen_calls, [])
        self.assertEqual(out, "")
        self.assertIn("deferred reaper unavailable", note)
        with self.mac._UNREAPED_SUBPROCESSES_LOCK:
            self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())
            self.assertEqual(self.mac._DEFERRED_REAPER_ACTIVE_USERS, 0)

        # 2) Extreme case: 3 real killed subprocesses tracked when Thread.start raises
        # RuntimeError -> all 3 MUST remain in _UNREAPED_SUBPROCESSES, 0 unstarted threads
        # added to _DEFERRED_REAPER_THREADS, and sweep/atexit drain reaps all 3 cleanly!
        real_procs = [
            subprocess.Popen(
                [sys.executable, "-c", "import time; time.sleep(30)"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            for _ in range(3)
        ]
        try:
            with (
                mock.patch.object(
                    self.mac.threading.Thread,
                    "start",
                    side_effect=RuntimeError("can't start new thread"),
                ),
                mock.patch.object(sys, "stderr", io.StringIO()),
            ):
                now = time.monotonic()
                for proc in real_procs:
                    self.mac._reap_subprocess(
                        proc,
                        deadline=now - 0.1,
                        monotonic=time.monotonic,
                        reap_reserve=0.3,
                        graceful=False,
                    )
            with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())
                for proc in real_procs:
                    if proc.returncode is None:
                        self.assertIn(id(proc), self.mac._UNREAPED_SUBPROCESSES)
                self.assertTrue(self.mac._ATEXIT_REAPER_REGISTERED)

            # Drain via atexit handler and confirm all 3 are genuinely reaped (ECHILD).
            self.mac._atexit_reap_tracked_subprocesses()
            for proc in real_procs:
                self._assert_process_already_reaped(proc)
            with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                self.assertEqual(self.mac._UNREAPED_SUBPROCESSES, {})
                self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())
        finally:
            for proc in real_procs:
                if proc.returncode is None:
                    try:
                        proc.kill()
                    except OSError:
                        pass
                    try:
                        proc.wait(timeout=5)
                    except Exception:
                        pass

        # 3) Background proc.wait raising persistent OSError MUST NOT discard proc from
        # _UNREAPED_SUBPROCESSES until it is genuinely reaped; transient OSError retries!
        class _FlakyWaitPopen:
            def __init__(self, fail_count, pid):
                self.pid = pid
                self.returncode = None
                self.fail_count = fail_count
                self.wait_calls = 0

            def poll(self):
                return self.returncode

            def wait(self, timeout=None):
                self.wait_calls += 1
                if self.wait_calls <= self.fail_count:
                    raise OSError("transient wait error")
                self.returncode = -9
                return self.returncode

            def kill(self):
                pass

        # 3a: Transient error (fails twice, succeeds on 3rd retry inside singleton reaper)
        transient_proc = _FlakyWaitPopen(fail_count=2, pid=9201)
        with mock.patch.object(sys, "stderr", io.StringIO()):
            self.mac._track_unreaped_process(transient_proc)
            self.mac._wait_for_deferred_reapers(timeout=2.0)
        self.assertEqual(transient_proc.returncode, -9)
        self.assertGreaterEqual(transient_proc.wait_calls, 3)
        with self.mac._UNREAPED_SUBPROCESSES_LOCK:
            self.assertNotIn(id(transient_proc), self.mac._UNREAPED_SUBPROCESSES)
            self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())

        # 3b: Persistent OSError -> NOT discarded until genuinely reaped!
        persistent_proc = _FlakyWaitPopen(fail_count=99, pid=9202)
        with mock.patch.object(sys, "stderr", io.StringIO()):
            self.mac._track_unreaped_process(persistent_proc)
            self.mac._wait_for_deferred_reapers(timeout=2.0)
        with self.mac._UNREAPED_SUBPROCESSES_LOCK:
            self.assertIn(id(persistent_proc), self.mac._UNREAPED_SUBPROCESSES)
            self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())
        self.assertIsNone(persistent_proc.returncode)
        # Sweep while still failing must still keep it tracked.
        self.mac._reap_tracked_subprocesses()
        with self.mac._UNREAPED_SUBPROCESSES_LOCK:
            self.assertIn(id(persistent_proc), self.mac._UNREAPED_SUBPROCESSES)
        # Once genuinely exited, sweep reaps and removes it.
        persistent_proc.returncode = -9
        self.mac._reap_tracked_subprocesses()
        with self.mac._UNREAPED_SUBPROCESSES_LOCK:
            self.assertNotIn(id(persistent_proc), self.mac._UNREAPED_SUBPROCESSES)

    def test_concurrent_reaper_join_never_hits_unstarted_thread_race(self):
        # Verify publishing reaper into _DEFERRED_REAPER_THREADS strictly AFTER
        # Thread.start() succeeds prevents `RuntimeError: cannot join thread before it
        # is started` under concurrent joiners and failed starts.
        real_start = threading.Thread.start
        join_errors = []
        stop_joiners = threading.Event()

        def joiner_loop():
            while not stop_joiners.is_set():
                try:
                    self.mac._wait_for_deferred_reapers(timeout=0.02)
                except Exception as exc:
                    join_errors.append(exc)
                    return

        start_attempts = [0]

        def slow_or_failing_start(thread_self):
            time.sleep(0.01)
            if getattr(thread_self, "name", "") == "linger-dmg-reaper":
                start_attempts[0] += 1
                if start_attempts[0] % 2 == 1:
                    raise RuntimeError("transient thread start failure")
                return real_start(thread_self)
            return real_start(thread_self)

        joiners = [threading.Thread(target=joiner_loop, daemon=True) for _ in range(4)]
        for t in joiners:
            t.start()
        try:
            with (
                mock.patch.object(threading.Thread, "start", slow_or_failing_start),
                mock.patch.object(sys, "stderr", io.StringIO()),
            ):
                for idx in range(6):
                    proc = _FakePopen(stdout_bytes=b"", hang=True, pid=9300 + idx)
                    proc.kill()
                    self.mac._track_unreaped_process(proc)
                    self.mac._wait_for_deferred_reapers(timeout=2.0)
                    # Even if start failed on an odd attempt, subsequent sweep or next
                    # reaper start completes reaping cleanly.
                    self.mac._reap_tracked_subprocesses()
                    self.assertEqual(proc.returncode, -9)
        finally:
            stop_joiners.set()
            for t in joiners:
                t.join(timeout=2.0)

        self.assertEqual(join_errors, [])
        self.assertGreaterEqual(start_attempts[0], 2)
        with self.mac._UNREAPED_SUBPROCESSES_LOCK:
            self.assertEqual(self.mac._UNREAPED_SUBPROCESSES, {})
            self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())

    def test_real_clock_delayed_startup_and_post_kill_stays_strictly_within_one_second_five_runs(self):
        # 5/5 real wall-clock runs (using real time.monotonic) with 1.0s budget +
        # 0.85s startup delay + 0.25s post-kill exit on BOTH sync and lsof paths
        # must return strictly <= 1.000s (0ms overrun) and finish deferred reaping.
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])

        class _RealTimeDelayedPostKillPopen:
            def __init__(self, *, cmd, post_kill_delay, pid):
                self._cmd = cmd
                self._post_kill_delay = post_kill_delay
                self.pid = pid
                self.stdout = io.BytesIO(b"")
                self.returncode = None
                self.killed = False
                self._exit_event = threading.Event()
                self._timer = None

            def poll(self):
                if self._exit_event.is_set():
                    self.returncode = -9
                return self.returncode

            def kill(self):
                if not self.killed:
                    self.killed = True
                    self._timer = threading.Timer(self._post_kill_delay, self._exit_event.set)
                    self._timer.daemon = True
                    self._timer.start()

            def wait(self, timeout=None):
                if self._exit_event.wait(timeout=timeout):
                    self.returncode = -9
                    return self.returncode
                raise subprocess.TimeoutExpired(self._cmd, timeout or 0.0)

        for mode in ("sync", "lsof"):
            for run_idx in range(5):
                with self.subTest(mode=mode, run=run_idx + 1):
                    proc = _RealTimeDelayedPostKillPopen(
                        cmd=["/bin/sync"] if mode == "sync" else ["lsof", "-nP", "+f", "--", real_mp],
                        post_kill_delay=0.25,
                        pid=9400 + run_idx,
                    )

                    def fake_run(cmd, **kwargs):
                        if cmd == ["hdiutil", "info", "-plist"]:
                            return _completed(cmd, stdout=attached_info)
                        if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                            return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
                        if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                            return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
                        raise AssertionError(f"Unexpected command: {cmd}")

                    def fake_popen(cmd, **kwargs):
                        time.sleep(0.85)
                        return proc

                    which_target = "/bin/sync" if mode == "sync" else "/usr/sbin/lsof"
                    which_name = mode
                    patch_flush = (
                        mock.patch.object(self.mac, "_flush_filesystem_buffers")
                        if mode == "lsof"
                        else contextlib.nullcontext()
                    )

                    start = time.monotonic()
                    with (
                        mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
                        mock.patch.object(self.mac.subprocess, "Popen", side_effect=fake_popen),
                        mock.patch.object(self.mac.os.path, "ismount", return_value=True),
                        mock.patch.object(
                            self.mac.shutil,
                            "which",
                            side_effect=lambda name: which_target if name == which_name else None,
                        ),
                        patch_flush,
                        mock.patch.object(sys, "stderr", io.StringIO()),
                    ):
                        with self.assertRaises(self.mac._UnconfirmedDmgDetachError):
                            self.mac._detach_dmg_mount(
                                mountpoint,
                                image_path=dmg_path,
                                device="/dev/disk22",
                                attempts=1,
                                force_attempts=1,
                                max_total_seconds=1.0,
                            )
                    elapsed = time.monotonic() - start
                    self.assertLessEqual(
                        elapsed,
                        1.0,
                        f"{mode} run {run_idx + 1} overshot 1.0s budget: {elapsed:.6f}s",
                    )
                    self.assertTrue(proc.killed)
                    self.mac._wait_for_deferred_reapers(timeout=2.0)
                    self.assertEqual(proc.returncode, -9)
                    with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                        self.assertEqual(self.mac._UNREAPED_SUBPROCESSES, {})
                        self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())

    def test_flush_skips_popen_and_releases_reaper_when_reaper_start_exhausts_budget(self):
        # 1.0s budget, 0.69s already elapsed (0.31s > 0.30s reserve before acquire), then
        # reaper thread startup consumes 0.02s (0.29s <= reserve) or 0.31s (0.0s left):
        # MUST make 0 Popen calls and release the active reaper reservation back to 0.
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])
        empty_info = _plist_bytes({"images": []})
        real_start = threading.Thread.start

        for start_delay in (0.02, 0.31):
            with self.subTest(start_delay=start_delay):
                clock = {"now": 100.0}
                popen_calls = []
                reaper_starts = [0]
                detached = [False]

                def delayed_reaper_start(thread_self):
                    if getattr(thread_self, "name", "") == "linger-dmg-reaper":
                        reaper_starts[0] += 1
                        clock["now"] += start_delay
                    return real_start(thread_self)

                def fake_run(cmd, **kwargs):
                    if cmd == ["hdiutil", "info", "-plist"]:
                        return _completed(cmd, stdout=empty_info if detached[0] else attached_info)
                    if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                        clock["now"] += 0.69  # Leaves 0.31s (> 0.30s reserve) before sync
                        return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
                    if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                        detached[0] = True
                        return _completed(cmd, returncode=0, stdout=b'"disk22" ejected.\n')
                    raise AssertionError(f"Unexpected command: {cmd}")

                with (
                    mock.patch.object(threading.Thread, "start", delayed_reaper_start),
                    mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
                    mock.patch.object(
                        self.mac.subprocess,
                        "Popen",
                        side_effect=lambda *a, **kw: popen_calls.append(a),
                    ),
                    mock.patch.object(
                        self.mac.shutil,
                        "which",
                        side_effect=lambda name: "/bin/sync" if name == "sync" else None,
                    ),
                    mock.patch.object(sys, "stderr", io.StringIO()),
                ):
                    if start_delay == 0.02:
                        # 0.29s still remains after skipping sync -> -force detaches cleanly
                        self.mac._detach_dmg_mount(
                            mountpoint,
                            image_path=dmg_path,
                            device="/dev/disk22",
                            attempts=1,
                            force_attempts=1,
                            max_total_seconds=1.0,
                            monotonic_fn=lambda: clock["now"],
                            sleep_fn=lambda s: clock.__setitem__("now", clock["now"] + s),
                        )
                    else:
                        # 0.0s remains after skipping sync -> budget exhausted before -force
                        with self.assertRaises(self.mac._UnconfirmedDmgDetachError):
                            self.mac._detach_dmg_mount(
                                mountpoint,
                                image_path=dmg_path,
                                device="/dev/disk22",
                                attempts=1,
                                force_attempts=1,
                                max_total_seconds=1.0,
                                monotonic_fn=lambda: clock["now"],
                                sleep_fn=lambda s: clock.__setitem__("now", clock["now"] + s),
                            )

                self.assertEqual(reaper_starts[0], 1)
                self.assertEqual(popen_calls, [])
                with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                    self.assertEqual(self.mac._DEFERRED_REAPER_ACTIVE_USERS, 0)
                self.mac._wait_for_deferred_reapers(timeout=2.0)
                with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                    self.assertEqual(self.mac._UNREAPED_SUBPROCESSES, {})
                    self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())

    def test_diagnostic_skips_popen_and_releases_reaper_when_reaper_start_exhausts_budget(self):
        # 1.0s budget, 0.69s already elapsed before lsof diagnostic (0.31s > 0.30s reserve),
        # then reaper thread startup consumes 0.02s (0.29s <= reserve) or 0.31s (0.0s left):
        # MUST make 0 Popen calls, report budget-exhausted diagnostics, and release reaper to 0.
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])
        real_start = threading.Thread.start

        for start_delay in (0.02, 0.31):
            with self.subTest(start_delay=start_delay):
                clock = {"now": 200.0}
                popen_calls = []
                reaper_starts = [0]

                def delayed_reaper_start(thread_self):
                    if getattr(thread_self, "name", "") == "linger-dmg-reaper":
                        reaper_starts[0] += 1
                        clock["now"] += start_delay
                    return real_start(thread_self)

                def fake_run(cmd, **kwargs):
                    if cmd == ["hdiutil", "info", "-plist"]:
                        return _completed(cmd, stdout=attached_info)
                    if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                        return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
                    if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                        clock["now"] += 0.69  # Leaves 0.31s (> 0.30s reserve) before lsof
                        return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
                    raise AssertionError(f"Unexpected command: {cmd}")

                with (
                    mock.patch.object(threading.Thread, "start", delayed_reaper_start),
                    mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
                    mock.patch.object(
                        self.mac.subprocess,
                        "Popen",
                        side_effect=lambda *a, **kw: popen_calls.append(a),
                    ),
                    mock.patch.object(self.mac.os.path, "ismount", return_value=True),
                    mock.patch.object(
                        self.mac.shutil,
                        "which",
                        side_effect=lambda name: "/usr/sbin/lsof" if name == "lsof" else None,
                    ),
                    mock.patch.object(self.mac, "_flush_filesystem_buffers"),
                    mock.patch.object(sys, "stderr", io.StringIO()),
                ):
                    with self.assertRaises(self.mac._UnconfirmedDmgDetachError) as ctx:
                        self.mac._detach_dmg_mount(
                            mountpoint,
                            image_path=dmg_path,
                            device="/dev/disk22",
                            attempts=1,
                            force_attempts=1,
                            max_total_seconds=1.0,
                            monotonic_fn=lambda: clock["now"],
                            sleep_fn=lambda s: clock.__setitem__("now", clock["now"] + s),
                        )

                self.assertEqual(reaper_starts[0], 1)
                self.assertEqual(popen_calls, [])
                self.assertIn(
                    "diagnostics skipped: detach time budget exhausted",
                    str(ctx.exception),
                )
                with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                    self.assertEqual(self.mac._DEFERRED_REAPER_ACTIVE_USERS, 0)
                self.mac._wait_for_deferred_reapers(timeout=2.0)
                with self.mac._UNREAPED_SUBPROCESSES_LOCK:
                    self.assertEqual(self.mac._UNREAPED_SUBPROCESSES, {})
                    self.assertEqual(self.mac._DEFERRED_REAPER_THREADS, set())

    def test_slow_flush_subprocess_aborts_within_detach_budget_and_reaps_child(self):
        # Simulate a slow 3s `sync` under a 1.0s detach budget using a real executable
        # script and real subprocess.Popen: detach must abort + reap the flush child
        # cleanly within budget (never blocking ~3s and leaving 0 zombies).
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])
        empty_info = _plist_bytes({"images": []})

        slow_sync = os.path.join(self.root, "slow-sync")
        with open(slow_sync, "w", encoding="utf-8") as out:
            out.write(f"#!{sys.executable}\nimport time\ntime.sleep(3)\n")
        os.chmod(slow_sync, 0o755)

        real_popen = subprocess.Popen
        spawned = []
        detached = [False]

        def tracking_popen(*args, **kwargs):
            proc = real_popen(*args, **kwargs)
            spawned.append(proc)
            return proc

        def fake_run(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=empty_info if detached[0] else attached_info)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                detached[0] = True
                return _completed(cmd, returncode=0, stdout=b'"disk22" ejected.\n')
            raise AssertionError(f"Unexpected command: {cmd}")

        start = time.monotonic()
        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
            mock.patch.object(self.mac.subprocess, "Popen", side_effect=tracking_popen),
            mock.patch.object(
                self.mac.shutil,
                "which",
                side_effect=lambda name: slow_sync if name == "sync" else None,
            ),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(
                mountpoint,
                image_path=dmg_path,
                device="/dev/disk22",
                attempts=1,
                force_attempts=1,
                max_total_seconds=1.0,
            )
        elapsed = time.monotonic() - start

        self.assertEqual(len(spawned), 1)
        self._assert_process_already_reaped(spawned[0])
        self.assertLessEqual(elapsed, 1.0)

    def test_real_timed_out_diagnostic_subprocesses_always_reaped_within_budget_five_runs(self):
        # 5 consecutive real timed-out child processes must be 100% reaped
        # immediately on return (0ms after return, 0 zombies) within budget.
        real_popen = subprocess.Popen
        stalling_script = (
            "import sys, time\n"
            "sys.stdout.write('x\\n')\n"
            "sys.stdout.flush()\n"
            "time.sleep(30)\n"
        )
        budget = 0.7
        for iteration in range(5):
            with self.subTest(iteration=iteration + 1):
                spawned = []

                def tracking_popen(*args, **kwargs):
                    proc = real_popen(*args, **kwargs)
                    spawned.append(proc)
                    return proc

                start = time.monotonic()
                deadline = start + budget
                with mock.patch.object(self.mac.subprocess, "Popen", side_effect=tracking_popen):
                    output, note = self.mac._run_bounded_diagnostic_command(
                        [sys.executable, "-c", stalling_script],
                        timeout=budget,
                        deadline=deadline,
                    )
                elapsed = time.monotonic() - start

                self.assertEqual(len(spawned), 1)
                # Immediately reaped on return (0ms wait) — verify returncode & ECHILD
                # BEFORE any poll() call.
                self._assert_process_already_reaped(spawned[0])
                self.assertLessEqual(elapsed, budget)
                self.assertEqual(note, "")
                self.assertEqual(output, "x\n... (truncated)")

    def test_force_detach_retries_ebusy_with_backoff_reverification_and_single_mdutil_nudge(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])
        empty_info = _plist_bytes({"images": []})
        events = []
        sleeps = []
        force_calls = [0]
        detached = [False]

        def fake_subprocess_run(cmd, **kwargs):
            events.append(tuple(cmd))
            if cmd == ["hdiutil", "info", "-plist"]:
                self.assertIsNotNone(kwargs.get("timeout"))
                return _completed(cmd, stdout=empty_info if detached[0] else attached_info)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                self.assertIsNotNone(kwargs.get("timeout"))
                return _completed(
                    cmd,
                    returncode=16,
                    stderr=b'hdiutil: couldn\'t eject "disk22" - Resource busy\n',
                )
            if cmd == ["/usr/bin/mdutil", "-i", "off", real_mp]:
                self.assertLessEqual(kwargs.get("timeout"), self.mac._MDUTIL_TIMEOUT_SECONDS)
                return _completed(
                    cmd,
                    returncode=1,
                    stdout=b"Error: unable to perform operation.  Try as root.  (-400)\n",
                )
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                self.assertIsNotNone(kwargs.get("timeout"))
                force_calls[0] += 1
                if force_calls[0] < 3:
                    return _completed(
                        cmd,
                        returncode=16,
                        stderr=b'hdiutil: couldn\'t eject "disk22" - Resource busy\n',
                    )
                detached[0] = True
                return _completed(cmd, returncode=0, stdout=b'"disk22" ejected.\n')
            raise AssertionError(f"Unexpected command: {cmd}")

        def fake_flush(*_args, **_kwargs):
            events.append(("flush",))

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
            mock.patch.object(self.mac, "_flush_filesystem_buffers", side_effect=fake_flush),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(
                mountpoint,
                image_path=dmg_path,
                device="/dev/disk22",
                attempts=2,
                force_attempts=4,
                sleep_fn=sleeps.append,
            )

        self.assertEqual(force_calls[0], 3)
        # Regular retry sleeps [1], then -force retries sleep [1, 2] before succeeding on attempt 3.
        self.assertEqual(sleeps, [1, 1, 2])
        # Exact unfiltered call sequence: mdutil + flush MUST precede the pre-force
        # hdiutil info check, and EVERY -force call must immediately follow hdiutil info
        # with zero commands or flushes in between.
        self.assertEqual(
            events,
            [
                ("hdiutil", "info", "-plist"),
                ("hdiutil", "detach", "/dev/disk22"),
                ("hdiutil", "info", "-plist"),
                ("hdiutil", "detach", "/dev/disk22"),
                ("hdiutil", "info", "-plist"),
                ("/usr/bin/mdutil", "-i", "off", real_mp),
                ("flush",),
                ("hdiutil", "info", "-plist"),
                ("hdiutil", "detach", "-force", "/dev/disk22"),
                ("hdiutil", "info", "-plist"),
                ("hdiutil", "info", "-plist"),
                ("hdiutil", "detach", "-force", "/dev/disk22"),
                ("hdiutil", "info", "-plist"),
                ("hdiutil", "info", "-plist"),
                ("hdiutil", "detach", "-force", "/dev/disk22"),
                ("hdiutil", "info", "-plist"),
            ],
        )

    def test_force_detach_aborts_cleanly_when_device_recycled_during_mdutil_and_sync(self):
        # Regression for TOCTOU window: image A detaches and unrelated image B takes
        # /dev/disk22 during mdutil/sync before -force. The immediate pre-force
        # hdiutil info check MUST detect not_attached and NEVER issue -force.
        dmg_a = os.path.join(self.root, "image-a.dmg")
        dmg_b = os.path.join(self.root, "image-b.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        events = []
        state = {"recycled": False}

        def fake_subprocess_run(cmd, **kwargs):
            events.append(tuple(cmd))
            if cmd == ["hdiutil", "info", "-plist"]:
                if not state["recycled"]:
                    return _completed(
                        cmd,
                        stdout=_info_plist_for([(os.path.realpath(dmg_a), "/dev/disk22", real_mp)]),
                    )
                return _completed(
                    cmd,
                    stdout=_info_plist_for([(os.path.realpath(dmg_b), "/dev/disk22", "/Volumes/Other")]),
                )
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["/usr/bin/mdutil", "-i", "off", real_mp]:
                # Simulate image A detaching and image B claiming /dev/disk22 during mdutil!
                state["recycled"] = True
                return _completed(cmd, returncode=0)
            if cmd[:3] == ["hdiutil", "detach", "-force"]:
                raise AssertionError("Must NEVER invoke -force on /dev/disk22 recycled to image B")
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
            mock.patch.object(
                self.mac,
                "_flush_filesystem_buffers",
                side_effect=lambda *_a, **_kw: events.append(("flush",)),
            ),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(
                mountpoint,
                image_path=dmg_a,
                device="/dev/disk22",
                attempts=1,
                force_attempts=4,
                sleep_fn=lambda _: None,
            )

        self.assertEqual(
            events,
            [
                ("hdiutil", "info", "-plist"),
                ("hdiutil", "detach", "/dev/disk22"),
                ("hdiutil", "info", "-plist"),
                ("/usr/bin/mdutil", "-i", "off", real_mp),
                ("flush",),
                ("hdiutil", "info", "-plist"),
            ],
        )

    def test_regular_and_force_phases_fail_closed_immediately_on_unknown_or_missing_device(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        attached_valid = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22")])
        attached_no_dev = _plist_bytes(
            {
                "images": [
                    {
                        "image-path": os.path.realpath(dmg_path),
                        "system-entities": [{"content-hint": "Apple_HFS", "dev-entry": "/Volumes/Bad"}],
                    }
                ]
            }
        )
        unknown_info = _completed(["hdiutil", "info", "-plist"], returncode=1, stderr=b"info err\n")

        # 1. Regular pre-detach: unknown OR attached-with-missing-device halts on attempt 1 (0 sleeps, 0 detach).
        for label, first_resp in (
            ("unknown", unknown_info),
            ("missing_dev", _completed(["hdiutil", "info", "-plist"], stdout=attached_no_dev)),
        ):
            with self.subTest(phase="regular_pre", case=label):
                commands = []
                sleeps = []

                def fake_run(cmd, _resp=first_resp, **kwargs):
                    commands.append(cmd)
                    if cmd == ["hdiutil", "info", "-plist"]:
                        return _resp
                    raise AssertionError(f"Must never run {cmd} after {label}")

                with (
                    mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
                    mock.patch.object(sys, "stderr", io.StringIO()),
                ):
                    with self.assertRaises(self.mac._UnconfirmedDmgDetachError):
                        self.mac._detach_dmg_mount(
                            mountpoint,
                            image_path=dmg_path,
                            device="/dev/disk22",
                            attempts=5,
                            force_attempts=4,
                            sleep_fn=sleeps.append,
                        )
                self.assertEqual(commands, [["hdiutil", "info", "-plist"]])
                self.assertEqual(sleeps, [])

        # 2. Regular post-detach (after exit 0): missing_dev halts immediately with 0 retries.
        commands = []
        sleeps = []
        info_calls = [0]

        def fake_regular_post_missing(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "info", "-plist"]:
                info_calls[0] += 1
                return _completed(cmd, stdout=attached_valid if info_calls[0] == 1 else attached_no_dev)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                return _completed(cmd, returncode=0)
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_regular_post_missing),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError):
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=5,
                    force_attempts=4,
                    sleep_fn=sleeps.append,
                )
        self.assertEqual(
            commands,
            [
                ["hdiutil", "info", "-plist"],
                ["hdiutil", "detach", "/dev/disk22"],
                ["hdiutil", "info", "-plist"],
            ],
        )
        self.assertEqual(sleeps, [])

        # 3. Force pre-detach: attached-with-missing-device halts immediately with 0 -force calls.
        commands = []
        info_calls = [0]

        def fake_force_pre_missing(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "info", "-plist"]:
                info_calls[0] += 1
                return _completed(cmd, stdout=attached_valid if info_calls[0] == 1 else attached_no_dev)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Must never call -force without validated device: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_force_pre_missing),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(self.mac._UnconfirmedDmgDetachError, "Refusing hdiutil detach -force"):
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=1,
                    force_attempts=4,
                    sleep_fn=lambda _: None,
                )
        self.assertEqual(commands.count(["hdiutil", "detach", "-force", "/dev/disk22"]), 0)

        # 4. Force post-detach: unknown OR attached-with-missing-device halts immediately after 1 -force.
        for label, post_resp in (
            ("unknown", unknown_info),
            ("missing_dev", _completed(["hdiutil", "info", "-plist"], stdout=attached_no_dev)),
        ):
            with self.subTest(phase="force_post", case=label):
                commands = []
                sleeps = []
                info_calls = [0]

                def fake_force_post(cmd, _post=post_resp, **kwargs):
                    commands.append(cmd)
                    if cmd == ["hdiutil", "info", "-plist"]:
                        info_calls[0] += 1
                        if info_calls[0] <= 2:
                            return _completed(cmd, stdout=attached_valid)
                        return _post
                    if cmd[:2] == ["hdiutil", "detach"]:
                        return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
                    raise AssertionError(f"Unexpected command: {cmd}")

                with (
                    mock.patch.object(self.mac.subprocess, "run", side_effect=fake_force_post),
                    mock.patch.object(self.mac, "_flush_filesystem_buffers"),
                    mock.patch.object(sys, "stderr", io.StringIO()),
                ):
                    with self.assertRaisesRegex(
                        self.mac._UnconfirmedDmgDetachError, "Failed to confirm DMG .* is detached"
                    ):
                        self.mac._detach_dmg_mount(
                            mountpoint,
                            image_path=dmg_path,
                            device="/dev/disk22",
                            attempts=1,
                            force_attempts=4,
                            sleep_fn=sleeps.append,
                        )
                self.assertEqual(commands.count(["hdiutil", "detach", "-force", "/dev/disk22"]), 1)
                self.assertEqual(sleeps, [])

    def test_hdiutil_info_timeout_fails_closed_immediately_with_explicit_timeout(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        seen_timeouts = []

        def fake_run(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                seen_timeouts.append(kwargs.get("timeout"))
                raise subprocess.TimeoutExpired(cmd, kwargs.get("timeout"))
            raise AssertionError(f"Must never invoke {cmd} after hdiutil info timeout")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(self.mac._UnconfirmedDmgDetachError, "timed out"):
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=3,
                    force_attempts=4,
                    info_timeout=12,
                    max_total_seconds=60.0,
                )

        self.assertEqual(seen_timeouts, [12.0])

    def test_hdiutil_detach_timeout_and_wall_clock_budget_exhaustion(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22")])
        clock = {"now": 100.0}
        sleeps = []
        seen_detach_timeouts = []

        def fake_monotonic():
            return clock["now"]

        def fake_sleep(seconds):
            sleeps.append(seconds)
            clock["now"] += seconds

        def fake_run(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=attached_info)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                seen_detach_timeouts.append(kwargs.get("timeout"))
                # First detach hangs for 7s and times out; second hangs for 4.5s (leaving 0.5s).
                if len(seen_detach_timeouts) == 1:
                    clock["now"] += 7.0
                    raise subprocess.TimeoutExpired(cmd, kwargs.get("timeout"))
                clock["now"] += 4.5
                raise subprocess.TimeoutExpired(cmd, kwargs.get("timeout"))
            raise AssertionError(f"Should not run {cmd} once wall-clock budget expires")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(self.mac._UnconfirmedDmgDetachError, "Timed out detaching DMG"):
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=5,
                    force_attempts=4,
                    info_timeout=15,
                    detach_timeout=30,
                    max_total_seconds=12.0,
                    monotonic_fn=fake_monotonic,
                    sleep_fn=fake_sleep,
                )

        # First detach capped to remaining 12.0s; after 7s + 1s sleep, second capped to 4.0s;
        # then remaining is 0 -> stops immediately before entering -force!
        self.assertEqual(seen_detach_timeouts, [12.0, 4.0])
        self.assertEqual(sleeps, [1])

        # Also test budget exhaustion capping backoff sleep inside the -force loop.
        clock["now"] = 200.0
        sleeps.clear()
        force_timeouts = []

        def fake_run_force_budget(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=attached_info)
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                clock["now"] += 2.0
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                force_timeouts.append(kwargs.get("timeout"))
                clock["now"] += 2.5
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run_force_budget),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(self.mac._UnconfirmedDmgDetachError, "Timed out detaching DMG"):
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=1,
                    force_attempts=4,
                    info_timeout=15,
                    detach_timeout=30,
                    max_total_seconds=5.0,
                    monotonic_fn=fake_monotonic,
                    sleep_fn=fake_sleep,
                )

        # 2.0s regular + 2.5s force1 -> 0.5s left -> backoff 1s capped to 0.5s -> budget hits 0 -> aborts.
        self.assertEqual(force_timeouts, [3.0])
        self.assertEqual(sleeps, [0.5])

    def test_force_detach_short_circuits_when_detached_between_retries_without_touching_recycled_device(self):
        dmg_a = os.path.join(self.root, "image-a.dmg")
        dmg_b = os.path.join(self.root, "image-b.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        commands = []
        sleeps = []
        stage = {"step": "attached_a"}

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "info", "-plist"]:
                if stage["step"] == "attached_a":
                    return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_a), "/dev/disk22")]))
                if stage["step"] == "post_force_1":
                    # Still attached right after force 1; during backoff sleep, A detaches and B takes disk22.
                    stage["step"] = "reassigned_b"
                    return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_a), "/dev/disk22")]))
                return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_b), "/dev/disk22")]))
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                if stage["step"] != "attached_a":
                    raise AssertionError("Must never issue -force against /dev/disk22 once reassigned to image B")
                stage["step"] = "post_force_1"
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(
                mountpoint,
                image_path=dmg_a,
                device="/dev/disk22",
                attempts=1,
                force_attempts=4,
                sleep_fn=sleeps.append,
            )

        self.assertEqual(commands.count(["hdiutil", "detach", "-force", "/dev/disk22"]), 1)
        self.assertEqual(sleeps, [1])

    def test_force_detach_switches_to_updated_device_between_force_retries(self):
        dmg_a = os.path.join(self.root, "image-a.dmg")
        dmg_b = os.path.join(self.root, "image-b.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        commands = []
        stage = {"phase": "a_on_22"}

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "info", "-plist"]:
                if stage["phase"] == "a_on_22":
                    return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_a), "/dev/disk22")]))
                if stage["phase"] == "after_force_1":
                    stage["phase"] = "a_moved_to_29"
                    return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_a), "/dev/disk22")]))
                if stage["phase"] == "a_moved_to_29":
                    return _completed(
                        cmd,
                        stdout=_info_plist_for(
                            [
                                (os.path.realpath(dmg_b), "/dev/disk22"),
                                (os.path.realpath(dmg_a), "/dev/disk29"),
                            ]
                        ),
                    )
                return _completed(cmd, stdout=_info_plist_for([(os.path.realpath(dmg_b), "/dev/disk22")]))
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                if stage["phase"] != "a_on_22":
                    raise AssertionError("Must not force-detach /dev/disk22 once owned by image B")
                stage["phase"] = "after_force_1"
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk29"]:
                stage["phase"] = "a_detached"
                return _completed(cmd, returncode=0, stdout=b'"disk29" ejected.\n')
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac._detach_dmg_mount(
                mountpoint,
                image_path=dmg_a,
                device="/dev/disk22",
                attempts=1,
                force_attempts=4,
                sleep_fn=lambda _: None,
            )

        self.assertEqual(commands.count(["hdiutil", "detach", "-force", "/dev/disk22"]), 1)
        self.assertEqual(commands.count(["hdiutil", "detach", "-force", "/dev/disk29"]), 1)

    def test_force_detach_fails_closed_immediately_when_hdiutil_info_becomes_unknown_between_retries(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22")])
        commands = []
        info_calls = [0]

        def fake_subprocess_run(cmd, **kwargs):
            commands.append(cmd)
            if cmd == ["hdiutil", "info", "-plist"]:
                info_calls[0] += 1
                # 1: regular attempt 1, 2: before -force 1, 3: post -force 1 (still attached),
                # 4: before -force 2 -> corrupted/unknown!
                if info_calls[0] <= 3:
                    return _completed(cmd, stdout=attached_info)
                return _completed(cmd, returncode=0, stdout=_info_plist_for([(None, "/dev/disk22")]))
            if cmd == ["hdiutil", "detach", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            if cmd == ["hdiutil", "detach", "-force", "/dev/disk22"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(RuntimeError, "Refusing hdiutil detach -force"):
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=1,
                    force_attempts=4,
                    sleep_fn=lambda _: None,
                )

        self.assertEqual(commands.count(["hdiutil", "detach", "-force", "/dev/disk22"]), 1)

    def test_force_detach_exhaustion_includes_bounded_lsof_holder_diagnostics(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])
        lsof_lines = ["COMMAND     PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME"] + [
            f"mds_stores  {900 + i} root  {i + 3}r   REG   1,22     4096   {100 + i} {real_mp}/file-{i}"
            for i in range(35)
        ]
        lsof_payload = ("\n".join(lsof_lines) + "\n").encode("utf-8")
        seen_lsof_cmds = []

        def fake_subprocess_run(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=attached_info)
            if cmd[:2] == ["hdiutil", "detach"]:
                return _completed(
                    cmd,
                    returncode=16,
                    stderr=b'hdiutil: couldn\'t eject "disk22" - Resource busy\n',
                )
            if cmd == ["/usr/sbin/mdutil", "-i", "off", real_mp]:
                return _completed(cmd, returncode=1, stderr=b"Try as root\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        def fake_popen(cmd, **kwargs):
            seen_lsof_cmds.append(cmd)
            return _FakePopen(stdout_bytes=lsof_payload, returncode=0)

        stderr_buf = io.StringIO()
        sleeps = []
        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch.object(self.mac.subprocess, "Popen", side_effect=fake_popen),
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", side_effect=lambda name: f"/usr/sbin/{name}"),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", stderr_buf),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError) as ctx:
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    device="/dev/disk22",
                    attempts=1,
                    force_attempts=4,
                    sleep_fn=sleeps.append,
                )

        self.assertEqual(sleeps, [1, 2, 4])
        self.assertEqual(seen_lsof_cmds, [["lsof", "-nP", "+f", "--", real_mp]])
        err_msg = str(ctx.exception)
        self.assertIn("mds_stores", err_msg)
        self.assertIn("... (truncated)", err_msg)
        self.assertLessEqual(
            len(err_msg.split("open-file holders:\n", 1)[1].splitlines()),
            self.mac._LSOF_MAX_LINES + 1,
        )
        self.assertIn("mds_stores", stderr_buf.getvalue())

    def test_force_detach_diagnostics_discovers_dynamic_partitions_and_degrades_on_lsof_errors(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mountpoint = os.path.join(self.root, "mnt")
        os.makedirs(mountpoint, exist_ok=True)
        real_mp = os.path.realpath(mountpoint)
        # Fresh hdiutil info exposes s1, s2, and s3 partitions (not hardcoded s1/s2!).
        attached_multi = _info_plist_for(
            [
                (
                    os.path.realpath(dmg_path),
                    "/dev/disk22",
                    None,
                    ("/dev/disk22s2", "/dev/disk22s3"),
                )
            ]
        )
        real_exists = os.path.exists

        def fake_exists(path):
            if path in ("/dev/disk22", "/dev/disk22s1", "/dev/disk22s2", "/dev/disk22s3"):
                return True
            return real_exists(path)

        # Case 1: unmounted image falls back dynamically to ALL validated device nodes from fresh hdiutil info.
        seen_popen_cmds = []

        def fake_run_device_holder(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=attached_multi)
            if cmd[:2] == ["hdiutil", "detach"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        def fake_popen_device_holder(cmd, **kwargs):
            seen_popen_cmds.append(cmd)
            return _FakePopen(
                stdout_bytes=b"COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nmds 123 root 4r BLK 1,22 0t0 /dev/disk22s3\n",
                returncode=1,
            )

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run_device_holder),
            mock.patch.object(self.mac.subprocess, "Popen", side_effect=fake_popen_device_holder),
            mock.patch.object(self.mac.os.path, "ismount", return_value=False),
            mock.patch.object(self.mac.os.path, "exists", side_effect=fake_exists),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/sbin/lsof"),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError) as ctx:
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    attempts=1,
                    force_attempts=2,
                    sleep_fn=lambda _: None,
                )
        self.assertEqual(
            seen_popen_cmds,
            [["lsof", "-nP", "--", "/dev/disk22", "/dev/disk22s1", "/dev/disk22s2", "/dev/disk22s3"]],
        )
        self.assertIn("mds 123 root", str(ctx.exception))

        # Case 2: Popen OSError and timeout must never mask _UnconfirmedDmgDetachError.
        attached_mp = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])

        def fake_run_lsof_err(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=attached_mp)
            if cmd[:2] == ["hdiutil", "detach"]:
                return _completed(cmd, returncode=16, stderr=b"Resource busy\n")
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run_lsof_err),
            mock.patch.object(self.mac.subprocess, "Popen", side_effect=OSError("lsof unavailable")),
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.os.path, "exists", return_value=False),
            mock.patch.object(
                self.mac.shutil,
                "which",
                side_effect=lambda name: "/usr/sbin/lsof" if name == "lsof" else None,
            ),
            mock.patch.object(self.mac, "_flush_filesystem_buffers"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError) as ctx:
                self.mac._detach_dmg_mount(
                    mountpoint,
                    image_path=dmg_path,
                    attempts=1,
                    force_attempts=1,
                    sleep_fn=lambda _: None,
                )
        self.assertIn("still attached as /dev/disk22", str(ctx.exception))
        self.assertIn("lsof unavailable", str(ctx.exception))

        # Case 3a: lsof timeout hitting read_deadline (4.7s of 5.0s, leaving 0.3s reap
        # reserve) kills and reaps via bounded wait within deadline.
        hanging_proc = _FakePopen(stdout_bytes=b"", hang=True)
        ticks_within = iter([0.0, 0.0, 0.0, 4.7, 4.7])
        with mock.patch.object(self.mac.subprocess, "Popen", return_value=hanging_proc):
            out, note = self.mac._run_bounded_diagnostic_command(
                ["lsof", "-nP", "+f", "--", real_mp],
                timeout=5,
                monotonic_fn=lambda: next(ticks_within, 4.7),
            )
        self.assertEqual(out, "")
        self.assertIn("timed out", note)
        self.assertTrue(hanging_proc.killed)
        self.assertTrue(hanging_proc.waited)
        self.assertEqual(hanging_proc.returncode, -9)

        # Case 3b: lsof timeout after deadline already passed (6.0s > 5.0s, remaining <= 0)
        # kills and polls non-blockingly without issuing a blocking wait() past deadline.
        overrun_proc = _FakePopen(stdout_bytes=b"", hang=True)
        ticks_past = iter([0.0, 0.0, 0.0, 6.0, 6.0])
        with mock.patch.object(self.mac.subprocess, "Popen", return_value=overrun_proc):
            out_past, note_past = self.mac._run_bounded_diagnostic_command(
                ["lsof", "-nP", "+f", "--", real_mp],
                timeout=5,
                monotonic_fn=lambda: next(ticks_past, 6.0),
            )
        self.assertEqual(out_past, "")
        self.assertIn("timed out", note_past)
        self.assertTrue(overrun_proc.killed)
        self.assertFalse(overrun_proc.waited)
        self.assertEqual(overrun_proc.returncode, -9)

    def test_run_bounded_diagnostic_command_terminates_huge_output_process_early_without_zombies(self):
        # Spawn a real Python process that would emit ~40 MB if buffered unboundedly,
        # and verify incremental bounded reading stops early, truncates cleanly, and
        # terminates + reaps the child without leaving a zombie.
        real_popen = subprocess.Popen
        created_procs = []

        def tracking_popen(*args, **kwargs):
            proc = real_popen(*args, **kwargs)
            created_procs.append(proc)
            return proc

        noisy_script = (
            "import sys\n"
            "for i in range(500000):\n"
            "    sys.stdout.write(f'mds_stores {1000 + i} root 3r REG 1,22 4096 {i} /mnt/item-{i}\\n')\n"
            "    sys.stdout.flush()\n"
        )
        with mock.patch.object(self.mac.subprocess, "Popen", side_effect=tracking_popen):
            output, note = self.mac._run_bounded_diagnostic_command(
                [sys.executable, "-c", noisy_script],
                timeout=5,
                max_lines=10,
                max_chars=800,
                max_bytes=4096,
            )

        self.assertEqual(note, "")
        self.assertIn("mds_stores 1000", output)
        self.assertTrue(output.endswith("... (truncated)"))
        self.assertLessEqual(len(output.splitlines()), 11)
        self.assertLessEqual(len(output), 800 + len("\n... (truncated)"))
        self.assertEqual(len(created_procs), 1)
        self._assert_process_already_reaped(created_procs[0])


class SpotlightOptOutTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_mac_package()
        self.root = tempfile.mkdtemp(prefix="linger-dmg-spotlight-unit-")
        self.addCleanup(shutil.rmtree, self.root, True)

    def test_suppress_dmg_indexing_requires_verified_mount_and_image_ownership(self):
        mp = os.path.join(self.root, "mnt")
        os.makedirs(mp, exist_ok=True)
        real_mp = os.path.realpath(mp)
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        seen_cmds = []

        def fake_subproc(cmd, **kwargs):
            seen_cmds.append((cmd, kwargs.get("timeout")))
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(
                    cmd,
                    stdout=_info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)]),
                )
            return _completed(cmd, returncode=0)

        # 1. When ismount is False -> refuses completely (no markers written, no mdutil).
        with (
            mock.patch.object(self.mac.os.path, "ismount", return_value=False),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subproc),
        ):
            self.assertFalse(self.mac._suppress_dmg_indexing(mp, image_path=dmg_path))
        self.assertFalse(os.path.exists(os.path.join(mp, ".metadata_never_index")))
        self.assertFalse(os.path.exists(os.path.join(mp, ".fseventsd")))
        self.assertEqual(seen_cmds, [])

        # 2. When ismount is True but hdiutil info does NOT bind image_path to mp -> refuses completely.
        other_mp = os.path.realpath(os.path.join(self.root, "other-mnt"))
        with (
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
            mock.patch.object(
                self.mac.subprocess,
                "run",
                return_value=_completed(
                    ["hdiutil", "info", "-plist"],
                    stdout=_info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", other_mp)]),
                ),
            ),
        ):
            self.assertFalse(self.mac._suppress_dmg_indexing(mp, image_path=dmg_path))
        self.assertFalse(os.path.exists(os.path.join(mp, ".metadata_never_index")))
        self.assertFalse(os.path.exists(os.path.join(mp, ".fseventsd")))

        # 3. When ismount is True AND hdiutil info binds image_path to real_mp -> writes markers & runs mdutil.
        with (
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subproc),
        ):
            self.assertTrue(self.mac._suppress_dmg_indexing(mp, image_path=dmg_path))

        self.assertTrue(os.path.isfile(os.path.join(mp, ".metadata_never_index")))
        self.assertEqual(os.path.getsize(os.path.join(mp, ".metadata_never_index")), 0)
        self.assertTrue(os.path.isfile(os.path.join(mp, ".fseventsd", "no_log")))
        self.assertEqual(os.path.getsize(os.path.join(mp, ".fseventsd", "no_log")), 0)
        self.assertEqual(
            seen_cmds,
            [
                (["hdiutil", "info", "-plist"], self.mac._HDIUTIL_INFO_TIMEOUT_SECONDS),
                (["hdiutil", "info", "-plist"], self.mac._HDIUTIL_INFO_TIMEOUT_SECONDS),
                (["/usr/bin/mdutil", "-i", "off", real_mp], self.mac._MDUTIL_TIMEOUT_SECONDS),
            ],
        )

    def test_disable_spotlight_resolves_mdutil_before_final_mount_recheck_and_aborts_on_unmount(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")
        mp = os.path.join(self.root, "mnt-mdutil-order")
        os.makedirs(mp, exist_ok=True)
        real_mp = os.path.realpath(mp)
        attached_info = _info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp)])

        # Case 1: Normal run resolves shutil.which("mdutil") ONCE strictly BEFORE
        # the final mount verification and executes the pre-resolved absolute path
        # with ZERO which() calls after the final mount check.
        events = []

        def fake_which(name):
            events.append(("which", name))
            return "/usr/bin/mdutil" if name == "mdutil" else None

        def fake_ismount(path):
            events.append(("ismount", path))
            return True

        def fake_run(cmd, **kwargs):
            events.append(("run", tuple(cmd)))
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(cmd, stdout=attached_info)
            return _completed(cmd, returncode=0)

        with (
            mock.patch.object(self.mac.shutil, "which", side_effect=fake_which),
            mock.patch.object(self.mac.os.path, "ismount", side_effect=fake_ismount),
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
        ):
            self.assertTrue(self.mac._disable_spotlight_for_mount(mp, image_path=dmg_path))

        self.assertEqual(
            events,
            [
                ("which", "mdutil"),
                ("ismount", mp),
                ("run", ("hdiutil", "info", "-plist")),
                ("ismount", mp),
                ("run", ("/usr/bin/mdutil", "-i", "off", real_mp)),
            ],
        )

        # Case 2: Unmount occurs after which() and hdiutil info -> final mount check
        # catches it and makes 0 mdutil subprocess calls.
        events.clear()
        ismount_calls = [0]

        def fake_ismount_flips(path):
            ismount_calls[0] += 1
            events.append(("ismount", ismount_calls[0]))
            return ismount_calls[0] == 1

        with (
            mock.patch.object(self.mac.shutil, "which", side_effect=fake_which),
            mock.patch.object(self.mac.os.path, "ismount", side_effect=fake_ismount_flips),
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_run),
        ):
            self.assertFalse(self.mac._disable_spotlight_for_mount(mp, image_path=dmg_path))

        self.assertEqual(
            events,
            [
                ("which", "mdutil"),
                ("ismount", 1),
                ("run", ("hdiutil", "info", "-plist")),
                ("ismount", 2),
            ],
        )

    def test_suppress_dmg_indexing_skips_mdutil_if_unmounted_or_detached_after_dir_fd_close(self):
        dmg_path = os.path.join(self.root, "rw-layout.dmg")

        # Case 1: Volume unmounts right after dir_fd closes (markers written, then ismount -> False).
        mp1 = os.path.join(self.root, "mnt-unmount-race")
        os.makedirs(mp1, exist_ok=True)
        real_mp1 = os.path.realpath(mp1)
        mounted = [True]
        real_close = os.close
        mdutil_cmds = []

        def close_and_unmount(fd):
            real_close(fd)
            # Flip mounted=False as soon as both markers are written and mnt_fd closes.
            if (
                os.path.isfile(os.path.join(mp1, ".metadata_never_index"))
                and os.path.isfile(os.path.join(mp1, ".fseventsd", "no_log"))
            ):
                mounted[0] = False

        def fake_subproc_case1(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(
                    cmd,
                    stdout=_info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp1)]),
                )
            if os.path.basename(cmd[0]) == "mdutil":
                mdutil_cmds.append(cmd)
                return _completed(cmd, returncode=0)
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.os.path, "ismount", side_effect=lambda _: mounted[0]),
            mock.patch.object(self.mac.os, "close", side_effect=close_and_unmount),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subproc_case1),
        ):
            self.assertTrue(self.mac._suppress_dmg_indexing(mp1, image_path=dmg_path))
        self.assertTrue(os.path.isfile(os.path.join(mp1, ".metadata_never_index")))
        self.assertTrue(os.path.isfile(os.path.join(mp1, ".fseventsd", "no_log")))
        self.assertEqual(mdutil_cmds, [])

        # Case 2: Fresh hdiutil info after dir_fd close reports image detached -> mdutil skipped.
        mp2 = os.path.join(self.root, "mnt-detach-race")
        os.makedirs(mp2, exist_ok=True)
        real_mp2 = os.path.realpath(mp2)
        info_calls = [0]
        mdutil_cmds2 = []

        def fake_subproc_case2(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                info_calls[0] += 1
                if info_calls[0] == 1:
                    return _completed(
                        cmd,
                        stdout=_info_plist_for([(os.path.realpath(dmg_path), "/dev/disk22", real_mp2)]),
                    )
                return _completed(cmd, stdout=_plist_bytes({"images": []}))
            if os.path.basename(cmd[0]) == "mdutil":
                mdutil_cmds2.append(cmd)
                return _completed(cmd, returncode=0)
            raise AssertionError(f"Unexpected command: {cmd}")

        with (
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subproc_case2),
        ):
            self.assertTrue(self.mac._suppress_dmg_indexing(mp2, image_path=dmg_path))
        self.assertEqual(info_calls[0], 2)
        self.assertEqual(mdutil_cmds2, [])

        # Case 3: Mountpoint directory identity (st_ino) changes after dir_fd close -> mdutil skipped.
        mp3 = os.path.join(self.root, "mnt-ino-race")
        os.makedirs(mp3, exist_ok=True)
        real_lstat = os.lstat
        lstat_calls = [0]
        mdutil_cmds3 = []

        def changing_lstat(path, *args, **kwargs):
            st = real_lstat(path, *args, **kwargs)
            if path == mp3:
                lstat_calls[0] += 1
                if lstat_calls[0] >= 2:
                    return os.stat_result(
                        (
                            st.st_mode,
                            st.st_ino + 999,
                            st.st_dev,
                            st.st_nlink,
                            st.st_uid,
                            st.st_gid,
                            st.st_size,
                            st.st_atime,
                            st.st_mtime,
                            st.st_ctime,
                        )
                    )
            return st

        with (
            mock.patch.object(self.mac.os, "lstat", side_effect=changing_lstat),
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
            mock.patch.object(
                self.mac.subprocess,
                "run",
                side_effect=lambda cmd, **kw: mdutil_cmds3.append(cmd) or _completed(cmd),
            ),
        ):
            self.assertTrue(self.mac._suppress_dmg_indexing(mp3))
        self.assertEqual(mdutil_cmds3, [])

    def test_suppress_dmg_indexing_blocks_symlinks_without_touching_outside_targets(self):
        outside_dir = os.path.join(self.root, "outside-dir")
        os.makedirs(outside_dir, exist_ok=True)
        outside_marker = os.path.join(self.root, "outside-marker.txt")
        outside_nolog = os.path.join(self.root, "outside-nolog.txt")

        # Case 1: mountpoint itself is a symlink -> refused via lstat before touching outside_dir.
        sym_mp = os.path.join(self.root, "sym-mnt")
        os.symlink(outside_dir, sym_mp)
        with (
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
            mock.patch.object(self.mac.subprocess, "run") as run_mock,
        ):
            self.assertFalse(self.mac._suppress_dmg_indexing(sym_mp))
            self.assertFalse(self.mac._disable_spotlight_for_mount(sym_mp))
        run_mock.assert_not_called()
        self.assertEqual(os.listdir(outside_dir), [])

        # Case 2: .metadata_never_index and .fseventsd inside mountpoint are symlinks to outside targets.
        mp_sym_entries = os.path.join(self.root, "mnt-sym-entries")
        os.makedirs(mp_sym_entries, exist_ok=True)
        os.symlink(outside_marker, os.path.join(mp_sym_entries, ".metadata_never_index"))
        os.symlink(outside_dir, os.path.join(mp_sym_entries, ".fseventsd"))
        stderr_buf = io.StringIO()
        with (
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", return_value=None),
            mock.patch.object(sys, "stderr", stderr_buf),
        ):
            self.mac._suppress_dmg_indexing(mp_sym_entries)
        self.assertFalse(os.path.exists(outside_marker))
        self.assertFalse(os.path.exists(os.path.join(outside_dir, "no_log")))
        self.assertIn("warning: failed to write", stderr_buf.getvalue())

        # Case 3: .fseventsd is a real dir, but .fseventsd/no_log is a symlink to outside_nolog.
        mp_sym_nolog = os.path.join(self.root, "mnt-sym-nolog")
        os.makedirs(os.path.join(mp_sym_nolog, ".fseventsd"), exist_ok=True)
        os.symlink(outside_nolog, os.path.join(mp_sym_nolog, ".fseventsd", "no_log"))
        stderr_buf2 = io.StringIO()
        with (
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.shutil, "which", return_value=None),
            mock.patch.object(sys, "stderr", stderr_buf2),
        ):
            self.mac._suppress_dmg_indexing(mp_sym_nolog)
        self.assertTrue(os.path.isfile(os.path.join(mp_sym_nolog, ".metadata_never_index")))
        self.assertFalse(os.path.exists(outside_nolog))
        self.assertIn("warning: failed to write", stderr_buf2.getvalue())

    def test_suppress_dmg_indexing_is_nonfatal_on_oserror_and_mdutil_failures(self):
        mp = os.path.join(self.root, "mnt-ro")
        os.makedirs(mp, exist_ok=True)
        real_mp = os.path.realpath(mp)
        real_os_open = os.open

        def fail_marker_open(path, flags, *args, **kwargs):
            if kwargs.get("dir_fd") is not None:
                raise PermissionError("read-only volume")
            return real_os_open(path, flags, *args, **kwargs)

        stderr_buf = io.StringIO()
        for effect in (
            _completed(["mdutil", "-i", "off", real_mp], returncode=1, stderr=b"Try as root"),
            subprocess.TimeoutExpired(["mdutil", "-i", "off", real_mp], 5),
            OSError("mdutil exec error"),
        ):
            with (
                mock.patch.object(self.mac.os.path, "ismount", return_value=True),
                mock.patch.object(self.mac.shutil, "which", return_value="/usr/bin/mdutil"),
                mock.patch.object(self.mac.subprocess, "run", side_effect=[effect]),
                mock.patch.object(self.mac.os, "open", side_effect=fail_marker_open),
                mock.patch.object(self.mac.os, "mkdir", side_effect=PermissionError("ro")),
                mock.patch.object(sys, "stderr", stderr_buf),
            ):
                # Must never raise even when both marker writes and mdutil fail.
                self.mac._suppress_dmg_indexing(mp)
        self.assertIn("warning: failed to write", stderr_buf.getvalue())


class BuildDmgUlmoCleanupTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_mac_package()
        self.root = tempfile.mkdtemp(prefix="linger-dmg-ulmo-unit-")
        self.addCleanup(shutil.rmtree, self.root, True)

    def _make_stage(self):
        stage = os.path.join(self.root, "stage")
        os.makedirs(os.path.join(stage, "LingerX.app"), exist_ok=True)
        os.symlink("/Applications", os.path.join(stage, "Applications"))
        return stage

    def test_build_dmg_ulmo_canonicalizes_mountpoint_outside_workdir_and_passes_device(self):
        stage = self._make_stage()
        real_work = os.path.join(self.root, "real-work")
        os.makedirs(real_work, exist_ok=True)
        symlink_work = os.path.join(self.root, "sym-work")
        os.symlink(real_work, symlink_work)
        output = os.path.join(self.root, "out", "LingerX.dmg")

        attach_plist = _plist_bytes(
            {
                "system-entities": [
                    {"content-hint": "Apple_HFS", "dev-entry": "/dev/disk21s1"},
                    {"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk21"},
                ]
            }
        )
        attach_cmds = []
        seen_mp = []
        expected_rw = os.path.join(os.path.realpath(real_work), "rw-layout.dmg")

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "attach"):
                attach_cmds.append(cmd)
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                return _completed(cmd, returncode=0, stdout=attach_plist)
            if cmd[:4] == ("diskutil", "image", "create", "from"):
                with open(cmd[-1], "wb") as out:
                    out.write(b"ULMO")
            return _completed(cmd, returncode=0)

        def fake_subproc_run(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(
                    cmd,
                    stdout=_info_plist_for([(expected_rw, "/dev/disk21", seen_mp[0])]),
                )
            return _completed(cmd, returncode=0)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "_diskutil_supports_image_create", return_value=True),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subproc_run),
            mock.patch.object(
                self.mac.os.path, "ismount", side_effect=lambda p: bool(seen_mp and p == seen_mp[0])
            ),
            mock.patch.object(self.mac, "_detach_dmg_mount") as detach_mock,
            mock.patch.object(self.mac, "dmg_format_of", return_value="ULMO"),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.mac.build_dmg_ulmo(stage, symlink_work, output, "LingerX 1.0.0")

        self.assertEqual(len(attach_cmds), 1)
        attach_cmd = attach_cmds[0]
        self.assertIn("-nobrowse", attach_cmd)
        self.assertIn("-noverify", attach_cmd)
        self.assertIn("-noautoopen", attach_cmd)
        self.assertIn("-plist", attach_cmd)
        mp = attach_cmd[attach_cmd.index("-mountpoint") + 1]
        self.assertEqual(mp, os.path.realpath(mp))
        self.assertTrue(os.path.isfile(os.path.join(mp, ".metadata_never_index")))
        self.assertTrue(os.path.isfile(os.path.join(mp, ".fseventsd", "no_log")))
        # Mountpoint must live outside workdir so workdir cleanup cannot touch it.
        self.assertNotEqual(
            os.path.commonpath([mp, os.path.realpath(real_work)]),
            os.path.realpath(real_work),
        )
        # Because hdiutil attach is mocked, .background stays in mp so non-recursive
        # rmdir refuses ENOTEMPTY instead of calling shutil.rmtree; clean up test dir.
        self.addCleanup(shutil.rmtree, mp, True)

        detach_mock.assert_called_once_with(mp, image_path=expected_rw, device="/dev/disk21")

    def test_build_dmg_ulmo_writes_spotlight_opt_out_before_copy_and_flushes_before_detach(self):
        stage = self._make_stage()
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        expected_rw = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        output = os.path.join(self.root, "out", "LingerX.dmg")
        seen_mp = []
        mounted = [False]
        events = []

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "attach"):
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                mounted[0] = True
                return _completed(
                    cmd,
                    stdout=_plist_bytes(
                        {"system-entities": [{"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk28"}]}
                    ),
                )
            if cmd[0] == "cp":
                mp = seen_mp[0]
                events.append(
                    (
                        "cp",
                        os.path.isfile(os.path.join(mp, ".metadata_never_index")),
                        os.path.isfile(os.path.join(mp, ".fseventsd", "no_log")),
                    )
                )
            if cmd[:4] == ("diskutil", "image", "create", "from"):
                with open(cmd[-1], "wb") as out:
                    out.write(b"ULMO")
            return _completed(cmd)

        def fake_subproc_run(cmd, **kwargs):
            if cmd == ["hdiutil", "info", "-plist"]:
                return _completed(
                    cmd,
                    stdout=_info_plist_for([(expected_rw, "/dev/disk28", seen_mp[0])]),
                )
            return _completed(cmd, returncode=0)

        def fake_flush():
            events.append(("flush",))

        def fake_detach(mp, **kwargs):
            events.append(("detach",))
            mounted[0] = False
            for root_dir, dirnames, filenames in os.walk(mp, topdown=False):
                for name in filenames:
                    os.unlink(os.path.join(root_dir, name))
                for name in dirnames:
                    path = os.path.join(root_dir, name)
                    if os.path.islink(path):
                        os.unlink(path)
                    else:
                        os.rmdir(path)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "_diskutil_supports_image_create", return_value=True),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac.subprocess, "run", side_effect=fake_subproc_run),
            mock.patch.object(
                self.mac.os.path, "ismount", side_effect=lambda p: bool(mounted[0] and seen_mp and p == seen_mp[0])
            ),
            mock.patch.object(self.mac, "_flush_filesystem_buffers", side_effect=fake_flush),
            mock.patch.object(self.mac, "_detach_dmg_mount", side_effect=fake_detach),
            mock.patch.object(self.mac, "dmg_format_of", return_value="ULMO"),
        ):
            self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        cp_events = [e for e in events if e[0] == "cp"]
        self.assertGreaterEqual(len(cp_events), 1)
        for _, has_mni, has_nolog in cp_events:
            self.assertTrue(has_mni)
            self.assertTrue(has_nolog)
        self.assertLess(events.index(("flush",)), events.index(("detach",)))
        self.assertFalse(os.path.exists(seen_mp[0]))

    def test_primary_staging_exception_not_masked_when_flush_detach_and_stderr_all_fail(self):
        stage = self._make_stage()
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        expected_rw = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        output = os.path.join(self.root, "out", "LingerX.dmg")
        seen_mp = []
        primary_err = RuntimeError("primary cp failure: disk full")

        class _BrokenStderr:
            def write(self, _data):
                raise OSError("broken stderr pipe")

            def flush(self):
                raise OSError("broken stderr pipe")

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "create"):
                with open(expected_rw, "wb") as out:
                    out.write(b"rw")
                return _completed(cmd)
            if cmd[:2] == ("hdiutil", "attach"):
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                return _completed(
                    cmd,
                    stdout=_plist_bytes(
                        {"system-entities": [{"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk29"}]}
                    ),
                )
            if cmd[0] == "cp":
                raise primary_err
            return _completed(cmd)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_flush_filesystem_buffers", side_effect=RuntimeError("sync fail")),
            mock.patch.object(
                self.mac,
                "_detach_dmg_mount",
                side_effect=self.mac._UnconfirmedDmgDetachError("detach busy"),
            ),
            mock.patch.object(self.mac.shutil, "rmtree") as rmtree_mock,
            mock.patch.object(sys, "stderr", _BrokenStderr()),
        ):
            with self.assertRaises(RuntimeError) as ctx:
                self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        self.addCleanup(shutil.rmtree, seen_mp[0], True)
        self.assertIs(ctx.exception, primary_err)
        rmtree_mock.assert_not_called()
        # Because detach was NOT confirmed, neither mountpoint nor rw-layout.dmg was removed.
        self.assertTrue(os.path.isdir(seen_mp[0]))
        self.assertTrue(os.path.isfile(expected_rw))

    def test_main_outer_cleanup_broken_pipe_never_masks_primary_exception(self):
        class _BrokenPipeStderr:
            def write(self, _data):
                raise BrokenPipeError(32, "Broken pipe")

            def flush(self):
                raise BrokenPipeError(32, "Broken pipe")

        desktop_dir = os.path.join(self.root, "desktop")
        os.makedirs(desktop_dir, exist_ok=True)
        with open(os.path.join(desktop_dir, "package.json"), "w", encoding="utf-8") as out:
            out.write('{"version":"1.0.0","devDependencies":{"electron":"35.0.0"}}')
        fake_daemon = os.path.join(self.root, "linger-computer-daemon")
        with open(fake_daemon, "wb") as out:
            out.write(b"\xcf\xfa\xed\xfe" + b"\x00" * 32)
        out_dir = os.path.join(self.root, "out")

        # Case 1: rw-layout.dmg left behind after primary detach failure + BrokenPipeError on stderr.
        created_workdirs = []
        primary_err = self.mac._UnconfirmedDmgDetachError("primary unconfirmed detach")
        real_mkdtemp = tempfile.mkdtemp

        def fake_mkdtemp(prefix=""):
            wd = real_mkdtemp(prefix=prefix, dir=self.root)
            created_workdirs.append(wd)
            return wd

        def fake_emit_outputs(stage, app, workdir, *args, **kwargs):
            with open(os.path.join(os.path.realpath(workdir), "rw-layout.dmg"), "wb") as out:
                out.write(b"still-attached")
            raise primary_err

        with (
            mock.patch.object(sys, "argv", ["package.py", "--arch", "x64", "--out", out_dir]),
            mock.patch.object(self.mac, "DESKTOP", desktop_dir),
            mock.patch.object(self.mac, "daemon_binary", return_value=fake_daemon),
            mock.patch.object(self.mac, "check_window_share_helper"),
            mock.patch.object(self.mac, "check_haptics_helper"),
            mock.patch.object(self.mac.tempfile, "mkdtemp", side_effect=fake_mkdtemp),
            mock.patch.object(self.mac, "stage_app", return_value=("/tmp/stage", "/tmp/stage/LingerX.app")),
            mock.patch.object(self.mac.Signing, "sign_app"),
            mock.patch.object(self.mac.computer_tools, "check"),
            mock.patch.object(self.mac, "emit_outputs", side_effect=fake_emit_outputs),
            mock.patch.object(sys, "stderr", _BrokenPipeStderr()),
        ):
            with self.assertRaises(self.mac._UnconfirmedDmgDetachError) as ctx:
                self.mac.main()

        self.assertIs(ctx.exception, primary_err)
        self.assertEqual(len(created_workdirs), 1)
        self.assertTrue(os.path.isdir(created_workdirs[0]))
        self.assertTrue(
            os.path.isfile(os.path.join(os.path.realpath(created_workdirs[0]), "rw-layout.dmg"))
        )

        # Case 2: os.path.exists raises OSError inside main() finally + BrokenPipeError on stderr.
        created_workdirs.clear()
        copy_err = RuntimeError("primary copy failure")
        real_exists = os.path.exists

        def fail_rw_exists(path):
            if str(path).endswith("rw-layout.dmg"):
                raise PermissionError(13, "Permission denied", path)
            return real_exists(path)

        with (
            mock.patch.object(sys, "argv", ["package.py", "--arch", "x64", "--out", out_dir]),
            mock.patch.object(self.mac, "DESKTOP", desktop_dir),
            mock.patch.object(self.mac, "daemon_binary", return_value=fake_daemon),
            mock.patch.object(self.mac, "check_window_share_helper"),
            mock.patch.object(self.mac, "check_haptics_helper"),
            mock.patch.object(self.mac.tempfile, "mkdtemp", side_effect=fake_mkdtemp),
            mock.patch.object(self.mac, "stage_app", return_value=("/tmp/stage", "/tmp/stage/LingerX.app")),
            mock.patch.object(self.mac.Signing, "sign_app"),
            mock.patch.object(self.mac.computer_tools, "check"),
            mock.patch.object(self.mac, "emit_outputs", side_effect=copy_err),
            mock.patch.object(self.mac.os.path, "exists", side_effect=fail_rw_exists),
            mock.patch.object(sys, "stderr", _BrokenPipeStderr()),
        ):
            with self.assertRaises(RuntimeError) as ctx2:
                self.mac.main()

        self.assertIs(ctx2.exception, copy_err)
        self.assertEqual(len(created_workdirs), 1)
        self.assertTrue(os.path.isdir(created_workdirs[0]))

    def test_remove_empty_mountpoint_refuses_ismount_or_changed_identity_and_never_uses_rmtree(self):
        mp = os.path.realpath(tempfile.mkdtemp(prefix="linger-mp-guard-", dir=self.root))
        orig_stat = os.lstat(mp)

        # Case 1: another volume is mounted on mp (ismount=True) -> never rmdir or rmtree.
        with (
            mock.patch.object(self.mac.os.path, "ismount", return_value=True),
            mock.patch.object(self.mac.os, "rmdir") as rmdir_mock,
            mock.patch.object(self.mac.shutil, "rmtree") as rmtree_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.assertFalse(self.mac._remove_empty_mountpoint(mp, orig_stat))
        rmdir_mock.assert_not_called()
        rmtree_mock.assert_not_called()
        self.assertTrue(os.path.isdir(mp))

        # Case 2: directory replaced at same path (changed st_dev/st_ino) -> never rmdir.
        fake_other_stat = os.stat_result(
            (
                orig_stat.st_mode,
                orig_stat.st_ino + 1,
                orig_stat.st_dev,
                orig_stat.st_nlink,
                orig_stat.st_uid,
                orig_stat.st_gid,
                orig_stat.st_size,
                orig_stat.st_atime,
                orig_stat.st_mtime,
                orig_stat.st_ctime,
            )
        )
        with (
            mock.patch.object(self.mac.os, "lstat", return_value=fake_other_stat),
            mock.patch.object(self.mac.os.path, "ismount", return_value=False),
            mock.patch.object(self.mac.os, "rmdir") as rmdir_mock,
            mock.patch.object(self.mac.shutil, "rmtree") as rmtree_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            self.assertFalse(self.mac._remove_empty_mountpoint(mp, orig_stat))
        rmdir_mock.assert_not_called()
        rmtree_mock.assert_not_called()
        self.assertTrue(os.path.isdir(mp))

        # Case 3: matching unmounted empty directory -> removed via os.rmdir, never rmtree.
        with mock.patch.object(self.mac.shutil, "rmtree") as rmtree_mock:
            self.assertTrue(self.mac._remove_empty_mountpoint(mp, orig_stat))
        rmtree_mock.assert_not_called()
        self.assertFalse(os.path.exists(mp))

    def test_build_dmg_ulmo_removes_mountpoint_immediately_before_ulmo_conversion_via_rmdir(self):
        stage = self._make_stage()
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        output = os.path.join(self.root, "out", "LingerX.dmg")
        seen_mp = []
        mp_existed_at_convert = []

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "attach"):
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                return _completed(
                    cmd,
                    stdout=_plist_bytes(
                        {"system-entities": [{"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk25"}]}
                    ),
                )
            if cmd[:4] == ("diskutil", "image", "create", "from"):
                mp_existed_at_convert.append(os.path.exists(seen_mp[0]))
                with open(cmd[-1], "wb") as out:
                    out.write(b"ULMO")
            return _completed(cmd)

        def fake_detach(mp, **kwargs):
            # Simulate real unmount emptying the mountpoint directory without rmtree.
            for root_dir, dirnames, filenames in os.walk(mp, topdown=False):
                for name in filenames:
                    os.unlink(os.path.join(root_dir, name))
                for name in dirnames:
                    path = os.path.join(root_dir, name)
                    if os.path.islink(path):
                        os.unlink(path)
                    else:
                        os.rmdir(path)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "_diskutil_supports_image_create", return_value=True),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_detach_dmg_mount", side_effect=fake_detach),
            mock.patch.object(self.mac, "dmg_format_of", return_value="ULMO"),
            mock.patch.object(self.mac.shutil, "rmtree") as rmtree_mock,
        ):
            self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        rmtree_mock.assert_not_called()
        self.assertEqual(mp_existed_at_convert, [False])
        self.assertFalse(os.path.exists(seen_mp[0]))

    def test_rw_dmg_permission_error_during_attach_failure_preserves_attach_error_and_removes_mountpoint(self):
        stage = self._make_stage()
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        output = os.path.join(self.root, "out", "LingerX.dmg")
        expected_rw = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        seen_mp = []
        attach_err = subprocess.CalledProcessError(1, ("hdiutil", "attach"))

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "create"):
                with open(expected_rw, "wb") as out:
                    out.write(b"rw")
                return _completed(cmd)
            if cmd[:2] == ("hdiutil", "attach"):
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                raise attach_err
            return _completed(cmd)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_detach_dmg_mount"),
            mock.patch.object(self.mac.os, "remove", side_effect=PermissionError("locked")),
            mock.patch.object(self.mac.shutil, "rmtree") as rmtree_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaises(subprocess.CalledProcessError) as ctx:
                self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        self.assertIs(ctx.exception, attach_err)
        rmtree_mock.assert_not_called()
        # Even though os.remove(rw_dmg) raised PermissionError, mountpoint was still rmdir'd.
        self.assertFalse(os.path.exists(seen_mp[0]))

    def test_lstat_permission_error_during_attach_failure_preserves_attach_error(self):
        stage = self._make_stage()
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        output = os.path.join(self.root, "out", "LingerX.dmg")
        expected_rw = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        seen_mp = []
        attach_err = subprocess.CalledProcessError(1, ("hdiutil", "attach"))
        real_lstat = os.lstat
        lstat_calls = [0]

        def fake_lstat(path, *args, **kwargs):
            if seen_mp and path == seen_mp[0]:
                lstat_calls[0] += 1
                raise PermissionError(13, "Permission denied", path)
            return real_lstat(path, *args, **kwargs)

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "create"):
                with open(expected_rw, "wb") as out:
                    out.write(b"rw")
                return _completed(cmd)
            if cmd[:2] == ("hdiutil", "attach"):
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                raise attach_err
            return _completed(cmd)

        stderr_buf = io.StringIO()
        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_detach_dmg_mount"),
            mock.patch.object(self.mac.os, "lstat", side_effect=fake_lstat),
            mock.patch.object(self.mac.os, "rmdir") as rmdir_mock,
            mock.patch.object(self.mac.shutil, "rmtree") as rmtree_mock,
            mock.patch.object(sys, "stderr", stderr_buf),
        ):
            with self.assertRaises(subprocess.CalledProcessError) as ctx:
                self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        self.addCleanup(shutil.rmtree, seen_mp[0], True)
        self.assertIs(ctx.exception, attach_err)
        self.assertEqual(lstat_calls[0], 1)
        rmdir_mock.assert_not_called()
        rmtree_mock.assert_not_called()
        self.assertTrue(os.path.isdir(seen_mp[0]))
        self.assertFalse(os.path.exists(expected_rw))
        self.assertIn("Permission denied", stderr_buf.getvalue())

    def test_rw_dmg_permission_error_without_active_exception_still_removes_mountpoint_and_raises(self):
        stage = self._make_stage()
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        output = os.path.join(self.root, "out", "LingerX.dmg")
        expected_rw = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        seen_mp = []

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "create"):
                with open(expected_rw, "wb") as out:
                    out.write(b"rw")
                return _completed(cmd)
            if cmd[:2] == ("hdiutil", "attach"):
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                return _completed(
                    cmd,
                    stdout=_plist_bytes(
                        {"system-entities": [{"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk26"}]}
                    ),
                )
            if cmd[:4] == ("diskutil", "image", "create", "from"):
                with open(cmd[-1], "wb") as out:
                    out.write(b"ULMO")
            return _completed(cmd)

        def fake_detach(mp, **kwargs):
            for root_dir, dirnames, filenames in os.walk(mp, topdown=False):
                for name in filenames:
                    os.unlink(os.path.join(root_dir, name))
                for name in dirnames:
                    path = os.path.join(root_dir, name)
                    if os.path.islink(path):
                        os.unlink(path)
                    else:
                        os.rmdir(path)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "_diskutil_supports_image_create", return_value=True),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_detach_dmg_mount", side_effect=fake_detach),
            mock.patch.object(self.mac, "dmg_format_of", return_value="ULMO"),
            mock.patch.object(self.mac.os, "remove", side_effect=PermissionError("locked")),
            mock.patch.object(self.mac.shutil, "rmtree") as rmtree_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(PermissionError, "locked"):
                self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        rmtree_mock.assert_not_called()
        self.assertFalse(os.path.exists(seen_mp[0]))

    def test_safe_teardown_skips_rmtree_when_either_image_a_or_b_unconfirmed(self):
        dmg_a = os.path.join(self.root, "a.dmg")
        dmg_b = os.path.join(self.root, "b.dmg")

        # Case 1: A is unknown -> skip rmtree.
        dir1 = tempfile.mkdtemp(prefix="linger-td-1-", dir=self.root)
        with (
            mock.patch.object(
                self.mac,
                "_query_attached_dmg",
                side_effect=[("unknown", None, "info failed"), ("not_attached", None, "")],
            ),
            mock.patch.object(shutil, "rmtree") as rmtree_mock,
        ):
            self.assertFalse(_safe_teardown_dmg_workdir(self.mac, dir1, [dmg_a, dmg_b]))
        rmtree_mock.assert_not_called()
        self.assertTrue(os.path.isdir(dir1))

        # Case 2: A detached, B force-detach fails exit 16 and stays attached -> skip rmtree.
        dir2 = tempfile.mkdtemp(prefix="linger-td-2-", dir=self.root)
        with (
            mock.patch.object(
                self.mac,
                "_query_attached_dmg",
                side_effect=[
                    ("not_attached", None, ""),
                    ("attached", "/dev/disk7", ""),
                    ("attached", "/dev/disk7", ""),
                ],
            ),
            mock.patch.object(
                subprocess,
                "run",
                return_value=_completed(["hdiutil", "detach", "-force", "/dev/disk7"], returncode=16),
            ),
            mock.patch.object(shutil, "rmtree") as rmtree_mock,
        ):
            self.assertFalse(_safe_teardown_dmg_workdir(self.mac, dir2, [dmg_a, dmg_b]))
        rmtree_mock.assert_not_called()
        self.assertTrue(os.path.isdir(dir2))

        # Case 3: Both A and B confirmed not_attached -> rmtree runs.
        dir3 = tempfile.mkdtemp(prefix="linger-td-3-", dir=self.root)
        with mock.patch.object(
            self.mac,
            "_query_attached_dmg",
            side_effect=[("not_attached", None, ""), ("not_attached", None, "")],
        ):
            self.assertTrue(_safe_teardown_dmg_workdir(self.mac, dir3, [dmg_a, dmg_b]))
        self.assertFalse(os.path.exists(dir3))

    def test_build_dmg_ulmo_still_detaches_by_device_on_copy_error(self):
        stage = self._make_stage()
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
        seen_mp = []

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "attach"):
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                return _completed(cmd, returncode=0, stdout=attach_plist)
            if cmd[0] == "cp":
                raise subprocess.CalledProcessError(1, cmd)
            return _completed(cmd, returncode=0)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_detach_dmg_mount") as detach_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaises(subprocess.CalledProcessError):
                self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        expected_rw = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        detach_mock.assert_called_once_with(seen_mp[0], image_path=expected_rw, device="/dev/disk22")
        self.addCleanup(shutil.rmtree, seen_mp[0], True)

    def test_partial_attach_failure_detaches_via_image_path_and_preserves_original_error(self):
        stage = self._make_stage()
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        output = os.path.join(self.root, "out", "LingerX.dmg")
        expected_rw = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        seen_mp = []
        attach_err = subprocess.CalledProcessError(1, ("hdiutil", "attach"))

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "create"):
                with open(expected_rw, "wb") as out:
                    out.write(b"rw")
                return _completed(cmd, returncode=0)
            if cmd[:2] == ("hdiutil", "attach"):
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                raise attach_err
            return _completed(cmd, returncode=0)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(self.mac, "_detach_dmg_mount") as detach_mock,
        ):
            with self.assertRaises(subprocess.CalledProcessError) as ctx:
                self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        self.assertIs(ctx.exception, attach_err)
        detach_mock.assert_called_once_with(seen_mp[0], image_path=expected_rw)
        # Confirmed detached -> both mountpoint and rw_dmg are cleaned up.
        self.assertFalse(os.path.exists(seen_mp[0]))
        self.assertFalse(os.path.exists(expected_rw))

    def test_unconfirmed_detach_after_attach_failure_skips_rmtree_and_preserves_attach_error(self):
        stage = self._make_stage()
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        output = os.path.join(self.root, "out", "LingerX.dmg")
        expected_rw = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        seen_mp = []
        attach_err = subprocess.CalledProcessError(1, ("hdiutil", "attach"))

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "create"):
                with open(expected_rw, "wb") as out:
                    out.write(b"rw")
                return _completed(cmd, returncode=0)
            if cmd[:2] == ("hdiutil", "attach"):
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                raise attach_err
            return _completed(cmd, returncode=0)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(
                self.mac,
                "_detach_dmg_mount",
                side_effect=RuntimeError("hdiutil info unavailable"),
            ),
            mock.patch.object(self.mac.shutil, "rmtree") as rmtree_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaises(subprocess.CalledProcessError) as ctx:
                self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        self.addCleanup(shutil.rmtree, seen_mp[0], True)
        self.assertIs(ctx.exception, attach_err)
        rmtree_mock.assert_not_called()
        self.assertTrue(os.path.isdir(seen_mp[0]))
        self.assertTrue(os.path.isfile(expected_rw))

    def test_unconfirmed_detach_after_copy_skips_rmtree_and_rw_dmg_removal(self):
        stage = self._make_stage()
        workdir = os.path.join(self.root, "work")
        os.makedirs(workdir, exist_ok=True)
        output = os.path.join(self.root, "out", "LingerX.dmg")
        expected_rw = os.path.join(os.path.realpath(workdir), "rw-layout.dmg")
        seen_mp = []

        def fake_run(*cmd, **kwargs):
            if cmd[:2] == ("hdiutil", "create"):
                with open(expected_rw, "wb") as out:
                    out.write(b"rw")
                return _completed(cmd, returncode=0)
            if cmd[:2] == ("hdiutil", "attach"):
                seen_mp.append(cmd[cmd.index("-mountpoint") + 1])
                return _completed(
                    cmd,
                    returncode=0,
                    stdout=_plist_bytes(
                        {"system-entities": [{"content-hint": "GUID_partition_scheme", "dev-entry": "/dev/disk24"}]}
                    ),
                )
            return _completed(cmd, returncode=0)

        with (
            mock.patch.object(self.mac, "hdiutil_available", return_value=True),
            mock.patch.object(self.mac, "_dsstore_python", return_value="/fake/python3"),
            mock.patch.object(self.mac, "run", side_effect=fake_run),
            mock.patch.object(
                self.mac,
                "_detach_dmg_mount",
                side_effect=RuntimeError("still attached"),
            ),
            mock.patch.object(self.mac.shutil, "rmtree") as rmtree_mock,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            with self.assertRaisesRegex(RuntimeError, "still attached"):
                self.mac.build_dmg_ulmo(stage, workdir, output, "LingerX 1.0.0")

        self.addCleanup(shutil.rmtree, seen_mp[0], True)
        rmtree_mock.assert_not_called()
        self.assertTrue(os.path.isdir(seen_mp[0]))
        self.assertTrue(os.path.isfile(expected_rw))


@unittest.skipUnless(
    sys.platform == "darwin" and shutil.which("hdiutil") is not None,
    "requires native macOS hdiutil",
)
class RealMacOsDmgDetachSmokeTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_mac_package()
        self.workdir = tempfile.mkdtemp(prefix="linger-real-dmg-smoke-")
        self.rw_dmg = os.path.join(os.path.realpath(self.workdir), "rw-layout.dmg")
        self.tracked_images = [self.rw_dmg]
        self.addCleanup(self._cleanup_dmg)

    def _cleanup_dmg(self):
        _safe_teardown_dmg_workdir(self.mac, self.workdir, self.tracked_images)

    def test_real_hfs_dmg_attach_copy_detach_unmounted_recovery_and_busy_force(self):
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

        self.mac._detach_dmg_mount(mountpoint, image_path=self.rw_dmg, device=dev_entry)
        self.assertEqual(self.mac._query_attached_dmg(self.rw_dmg), ("not_attached", None, ""))

        # 2. Negative + recovery path on real macOS: unmount filesystem while
        # backing disk image remains attached; prove legacy mountpoint-only
        # `hdiutil detach -force <mountpoint>` fails while image stays attached,
        # then verify `_detach_dmg_mount` detaches cleanly via verified device lookup.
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
            timeout=30,
        )
        status, still_dev, _ = self.mac._query_attached_dmg(self.rw_dmg)
        self.assertEqual(status, "attached")
        self.assertRegex(still_dev, r"^/dev/disk\d+$")

        legacy_force = subprocess.run(
            ["hdiutil", "detach", "-force", mountpoint],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
            check=False,
        )
        self.assertNotEqual(legacy_force.returncode, 0)
        self.assertEqual(self.mac._query_attached_dmg(self.rw_dmg)[0], "attached")

        self.mac._detach_dmg_mount(mountpoint, image_path=self.rw_dmg, attempts=2)
        self.assertEqual(self.mac._query_attached_dmg(self.rw_dmg), ("not_attached", None, ""))

        # 3. Busy-handle force detach on real macOS: hold an open file descriptor on
        # the volume and verify `_detach_dmg_mount` falls through to `-force` on the
        # freshly verified whole-disk device entry and leaves zero remaining attachment.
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
            self.mac._detach_dmg_mount(mountpoint, image_path=self.rw_dmg, device=busy_dev, attempts=1)
        self.assertEqual(self.mac._query_attached_dmg(self.rw_dmg), ("not_attached", None, ""))

        # 4. Real macOS stale device-number reuse test: attach image A, detach A,
        # attach unrelated image B (which typically reuses the same /dev/diskN),
        # then call `_detach_dmg_mount` for A with the stale device hint and verify
        # B remains attached and untouched.
        dmg_b = os.path.join(os.path.realpath(self.workdir), "unrelated-b.dmg")
        self.tracked_images.append(dmg_b)
        mnt_b = os.path.realpath(tempfile.mkdtemp(prefix="linger-dmg-mnt-b-", dir=self.workdir))
        self.mac.run(
            "hdiutil",
            "create",
            "-size",
            "16m",
            "-fs",
            "HFS+",
            "-volname",
            "LingerUnrelatedB",
            "-ov",
            dmg_b,
            stdout=subprocess.DEVNULL,
        )
        attach_a = self.mac.run(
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
        stale_dev_a = self.mac._parse_attached_dmg_device(attach_a.stdout)
        self.mac._detach_dmg_mount(mountpoint, image_path=self.rw_dmg, device=stale_dev_a)
        try:
            attach_b = self.mac.run(
                "hdiutil",
                "attach",
                "-nobrowse",
                "-noverify",
                "-readwrite",
                "-mountpoint",
                mnt_b,
                "-plist",
                dmg_b,
                stdout=subprocess.PIPE,
            )
            dev_b = self.mac._parse_attached_dmg_device(attach_b.stdout)
            self.assertRegex(dev_b, r"^/dev/disk\d+$")
            # Call detach for already-detached image A with stale_dev_a (often == dev_b).
            self.mac._detach_dmg_mount(mountpoint, image_path=self.rw_dmg, device=stale_dev_a)
            # Unrelated image B must still be attached on its device.
            self.assertEqual(self.mac._query_attached_dmg(dmg_b), ("attached", dev_b, ""))
        finally:
            self.mac._detach_dmg_mount(mnt_b, image_path=dmg_b)
        self.assertEqual(self.mac._query_attached_dmg(dmg_b), ("not_attached", None, ""))

    def test_real_hfs_dmg_spotlight_opt_out_lsof_holders_and_clean_detach(self):
        mountpoint = os.path.realpath(
            tempfile.mkdtemp(prefix="linger-dmg-spotlight-mnt-", dir=self.workdir)
        )
        mountpoint_stat = os.lstat(mountpoint)
        self.mac.run(
            "hdiutil",
            "create",
            "-size",
            "16m",
            "-fs",
            "HFS+",
            "-volname",
            "LingerSpotlightSmoke",
            "-ov",
            self.rw_dmg,
            stdout=subprocess.DEVNULL,
        )
        attach_result = self.mac.run(
            "hdiutil",
            "attach",
            "-nobrowse",
            "-noverify",
            "-noautoopen",
            "-readwrite",
            "-mountpoint",
            mountpoint,
            "-plist",
            self.rw_dmg,
            stdout=subprocess.PIPE,
        )
        dev_entry = self.mac._parse_attached_dmg_device(attach_result.stdout)
        self.assertRegex(dev_entry, r"^/dev/disk\d+$")
        self.assertTrue(os.path.ismount(mountpoint))

        try:
            self.assertTrue(self.mac._suppress_dmg_indexing(mountpoint, image_path=self.rw_dmg))
            self.assertTrue(os.path.isfile(os.path.join(mountpoint, ".metadata_never_index")))
            self.assertTrue(os.path.isfile(os.path.join(mountpoint, ".fseventsd", "no_log")))

            with open(os.path.join(mountpoint, "holder.txt"), "w", encoding="utf-8") as hold:
                hold.write("open-fd-for-lsof\n")
                hold.flush()
                holders = self.mac._collect_dmg_busy_diagnostics(mountpoint, image_path=self.rw_dmg)
                self.assertIn(str(os.getpid()), holders)
                self.assertIn("holder.txt", holders)

            self.mac._flush_filesystem_buffers()
        finally:
            self.mac._detach_dmg_mount(mountpoint, image_path=self.rw_dmg, device=dev_entry)

        self.assertEqual(self.mac._query_attached_dmg(self.rw_dmg), ("not_attached", None, ""))
        self.assertTrue(self.mac._remove_empty_mountpoint(mountpoint, mountpoint_stat))
        self.assertFalse(os.path.exists(mountpoint))


if __name__ == "__main__":
    unittest.main()
