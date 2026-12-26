"""Unit tests for macOS signing modes and inherited hardened-runtime stripping.

    python3 -m unittest discover -s apps/desktop/packaging -p '*_test.py'
"""
import importlib.util
import os
import shutil
import stat
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
MACHO_UNSIGNED = b"\xcf\xfa\xed\xfe" + b"\0" * 28


def _load_mac_package():
    spec = importlib.util.spec_from_file_location(
        "mac_package_signing_test", os.path.join(HERE, "mac", "package.py")
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _be32(value):
    return value.to_bytes(4, "big")


def _le32(value):
    return value.to_bytes(4, "little")


def _code_directory(flags, version=0x20500, runtime_version=0x000F0200, pre_encrypt=0):
    if version >= 0x20500:
        body = (
            _be32(0xFADE0C02)
            + _be32(96)
            + _be32(version)
            + _be32(flags)
            + b"\0" * 72
            + _be32(runtime_version)
            + _be32(pre_encrypt)
        )
    else:
        body = (
            _be32(0xFADE0C02)
            + _be32(88)
            + _be32(version)
            + _be32(flags)
            + b"\0" * 72
        )
    return body


def _signed_macho(
    flags,
    cms=b"cms",
    version=0x20500,
    runtime_version=0x000F0200,
    pre_encrypt=0,
    alternate_flags=None,
):
    """Builds a synthetic thin 64-bit Mach-O carrying LC_CODE_SIGNATURE."""
    blobs = [(0, _code_directory(flags, version, runtime_version, pre_encrypt))]
    if alternate_flags is not None:
        blobs.append((0x1000, _code_directory(alternate_flags, version, runtime_version, pre_encrypt)))
    if cms is not None:
        blobs.append((0x10000, _be32(0xFADE0B01) + _be32(8 + len(cms)) + cms))

    index_len = 12 + 8 * len(blobs)
    offset = index_len
    index_bytes = bytearray()
    payload = bytearray()
    for slot, blob in blobs:
        index_bytes += _be32(slot) + _be32(offset)
        payload += blob
        offset += len(blob)

    superblob = (
        _be32(0xFADE0CC0)
        + _be32(index_len + len(payload))
        + _be32(len(blobs))
        + bytes(index_bytes)
        + bytes(payload)
    )
    command = _le32(0x1D) + _le32(16) + _le32(48) + _le32(len(superblob))
    header = (
        b"\xcf\xfa\xed\xfe"
        + b"\0" * 12
        + _le32(1)
        + _le32(len(command))
        + b"\0" * 8
    )
    return header + command + superblob


def _fat_macho(slices):
    """Packs thin Mach-O byte slices into a 32-bit universal FAT Mach-O."""
    header_end = 8 + 20 * len(slices)
    offset = header_end
    entries = bytearray()
    body = bytearray()
    for index, data in enumerate(slices):
        entries += (
            _be32(0x0100000C if index == 0 else 0x01000007)
            + _be32(0)
            + _be32(offset)
            + _be32(len(data))
            + _be32(0)
        )
        body += data
        offset += len(data)
    return b"\xca\xfe\xba\xbe" + _be32(len(slices)) + bytes(entries) + bytes(body)


class MacRuntimeFlagStrippingTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_mac_package()

    def test_strip_thin_macho_clears_runtime_lv_and_version_metadata(self):
        runtime_bin = _signed_macho(0x10000, version=0x20500, runtime_version=0x000F0200)
        self.assertTrue(self.mac.has_runtime_or_lv_flags(runtime_bin))
        stripped, changed = self.mac.strip_macho_runtime_flags(runtime_bin)
        self.assertTrue(changed)
        self.assertFalse(self.mac.has_runtime_or_lv_flags(stripped))
        ranges = list(self.mac._iter_code_directory_ranges(stripped))
        self.assertEqual(len(ranges), 1)
        cd_off, _ = ranges[0]
        self.assertEqual(self.mac._be32(stripped, cd_off + 8), 0x20400)
        self.assertEqual(self.mac._be32(stripped, cd_off + 12), 0x0)
        self.assertEqual(self.mac._be32(stripped, cd_off + 88), 0x0)

        # Stripping again is a no-op.
        again, changed_again = self.mac.strip_macho_runtime_flags(stripped)
        self.assertFalse(changed_again)
        self.assertEqual(again, stripped)

    def test_strip_clears_library_validation_and_preserves_unrelated_flags(self):
        # CS_RUNTIME (0x10000) | CS_REQUIRE_LV (0x2000) | CS_ADHOC (0x2)
        binary = _signed_macho(0x12002, cms=b"", version=0x20400)
        self.assertTrue(self.mac.has_runtime_or_lv_flags(binary))
        stripped, changed = self.mac.strip_macho_runtime_flags(binary)
        self.assertTrue(changed)
        self.assertFalse(self.mac.has_runtime_or_lv_flags(stripped))
        cd_off, _ = next(self.mac._iter_code_directory_ranges(stripped))
        self.assertEqual(self.mac._be32(stripped, cd_off + 12), 0x2)

    def test_strip_clears_primary_and_alternate_code_directories(self):
        binary = _signed_macho(0x10000, alternate_flags=0x12000)
        stripped, changed = self.mac.strip_macho_runtime_flags(binary)
        self.assertTrue(changed)
        self.assertFalse(self.mac.has_runtime_or_lv_flags(stripped))
        ranges = list(self.mac._iter_code_directory_ranges(stripped))
        self.assertEqual(len(ranges), 2)
        for cd_off, _ in ranges:
            self.assertEqual(self.mac._be32(stripped, cd_off + 8), 0x20400)
            self.assertEqual(self.mac._be32(stripped, cd_off + 12), 0x0)

    def test_strip_keeps_v20500_when_pre_encrypt_offset_is_set(self):
        binary = _signed_macho(0x10000, version=0x20500, runtime_version=0x000F0200, pre_encrypt=0x4000)
        stripped, changed = self.mac.strip_macho_runtime_flags(binary)
        self.assertTrue(changed)
        self.assertFalse(self.mac.has_runtime_or_lv_flags(stripped))
        cd_off, _ = next(self.mac._iter_code_directory_ranges(stripped))
        self.assertEqual(self.mac._be32(stripped, cd_off + 8), 0x20500)
        self.assertEqual(self.mac._be32(stripped, cd_off + 12), 0x0)
        self.assertEqual(self.mac._be32(stripped, cd_off + 88), 0x0)

    def test_strip_handles_universal_fat_macho_and_ignores_unsigned_or_java_class(self):
        fat = _fat_macho([_signed_macho(0x10000), _signed_macho(0x12000)])
        self.assertTrue(self.mac.has_runtime_or_lv_flags(fat))
        stripped, changed = self.mac.strip_macho_runtime_flags(fat)
        self.assertTrue(changed)
        self.assertFalse(self.mac.has_runtime_or_lv_flags(stripped))
        self.assertEqual(len(list(self.mac._iter_code_directory_ranges(stripped))), 2)

        untouched, changed_unsigned = self.mac.strip_macho_runtime_flags(MACHO_UNSIGNED)
        self.assertFalse(changed_unsigned)
        self.assertEqual(untouched, MACHO_UNSIGNED)

        # Java class files start with 0xCAFEBABE followed by minor/major class version (e.g. 52).
        java_class = b"\xca\xfe\xba\xbe\x00\x00\x00\x34" + b"\x00" * 64
        untouched_java, changed_java = self.mac.strip_macho_runtime_flags(java_class)
        self.assertFalse(changed_java)
        self.assertEqual(untouched_java, java_class)


class MacSigningModesTest(unittest.TestCase):
    def setUp(self):
        self.mac = _load_mac_package()
        self.root = tempfile.mkdtemp(prefix="linger-mac-signing-")
        self.addCleanup(shutil.rmtree, self.root)

    def _stage_bundle(self, binary_bytes=None):
        app = os.path.join(self.root, "LingerX.app")
        payload = binary_bytes if binary_bytes is not None else _signed_macho(0x10000)
        paths = {
            "main": "Contents/MacOS/LingerX",
            "helper": "Contents/Frameworks/LingerX Helper (Renderer).app/Contents/MacOS/LingerX Helper (Renderer)",
            "tools_node": "Contents/Resources/runtime/bin/node",
            "native_node": "Contents/Resources/app/dist/installer/native/runtime-darwin-arm64/node/bin/node",
            "initdb": "Contents/Resources/app/dist/installer/native/postgres/bin/initdb",
            "psql": "Contents/Resources/app/dist/installer/native/postgres/bin/psql",
            "postgres": "Contents/Resources/app/dist/installer/native/postgres/bin/postgres",
            "libpq": "Contents/Resources/app/dist/installer/native/postgres/lib/libpq.5.dylib",
            "vector": "Contents/Resources/app/dist/installer/native/postgres/lib/vector.dylib",
            "ffmpeg": "Contents/Resources/app/dist/installer/native/voice-tools/bin/ffmpeg",
            "ffprobe": "Contents/Resources/app/dist/installer/native/voice-tools/bin/ffprobe",
            "livekit": "Contents/Resources/app/dist/installer/native/voice-tools/bin/livekit-server",
            "cua_app": "Contents/Resources/cli/computer-tools/cua/CuaDriver.app/Contents/MacOS/cua-driver",
            "cua_bin": "Contents/Resources/cli/computer-tools/cua/cua-driver",
        }
        for key, rel in paths.items():
            full = os.path.join(app, *rel.split("/"))
            os.makedirs(os.path.dirname(full), exist_ok=True)
            with open(full, "wb") as out:
                out.write(payload)
            if not rel.endswith(".dylib"):
                os.chmod(full, 0o755)
        return app, paths

    @staticmethod
    def _scoped_values(args, flag):
        return {args[i + 1] for i, arg in enumerate(args) if arg == flag}

    def test_app_args_matrix_across_self_signed_adhoc_and_developer_id(self):
        app, paths = self._stage_bundle()
        entitlements = os.path.join(HERE, "mac", "entitlements.plist")
        node_entitlements = os.path.join(HERE, "mac", "node-entitlements.plist")

        # 1. --self-signed-cert
        self_signed = self.mac.Signing(
            "rcodesign",
            self_signed_cert="self.p12",
            self_signed_password="self.password",
        )
        ss_args = self_signed.app_args(app)
        self.assertEqual(ss_args[ss_args.index("--p12-file") + 1], "self.p12")
        self.assertEqual(ss_args[ss_args.index("--p12-password-file") + 1], "self.password")
        self.assertEqual(ss_args[ss_args.index("--timestamp-url") + 1], "none")
        self.assertNotIn("--for-notarization", ss_args)
        self.assertEqual(self._scoped_values(ss_args, "--code-signature-flags"), set())
        self.assertEqual(
            self._scoped_values(ss_args, "--entitlements-xml-file"),
            {
                f"{paths['tools_node']}:{node_entitlements}",
                f"{paths['native_node']}:{node_entitlements}",
            },
        )
        self.assertEqual(ss_args[ss_args.index("--exclude") + 1], self.mac.CUA_APP)

        # 2. ad-hoc (no Developer ID, no self-signed cert)
        adhoc = self.mac.Signing("rcodesign")
        ah_args = adhoc.app_args(app)
        self.assertNotIn("--p12-file", ah_args)
        self.assertNotIn("--timestamp-url", ah_args)
        self.assertNotIn("--for-notarization", ah_args)
        self.assertEqual(self._scoped_values(ah_args, "--code-signature-flags"), set())
        self.assertEqual(
            self._scoped_values(ah_args, "--entitlements-xml-file"),
            {
                f"{paths['tools_node']}:{node_entitlements}",
                f"{paths['native_node']}:{node_entitlements}",
            },
        )

        # 3. --developer-id (with and without --notary-key)
        for notary_key in (None, "notary.json"):
            with self.subTest(notary_key=notary_key):
                dev = self.mac.Signing("rcodesign", "dev.p12", "dev.password", notary_key)
                dev_args = dev.app_args(app)
                self.assertEqual(dev_args[dev_args.index("--p12-file") + 1], "dev.p12")
                self.assertEqual(dev_args[dev_args.index("--p12-password-file") + 1], "dev.password")
                self.assertNotIn("--timestamp-url", dev_args)
                if notary_key:
                    self.assertIn("--for-notarization", dev_args)
                else:
                    self.assertNotIn("--for-notarization", dev_args)
                flags = self._scoped_values(dev_args, "--code-signature-flags")
                for key in (
                    "main",
                    "helper",
                    "tools_node",
                    "native_node",
                    "initdb",
                    "psql",
                    "postgres",
                    "libpq",
                    "vector",
                    "ffmpeg",
                    "ffprobe",
                    "livekit",
                ):
                    self.assertIn(f"{paths[key]}:runtime", flags)
                self.assertEqual(
                    self._scoped_values(dev_args, "--entitlements-xml-file"),
                    {
                        f"{paths['main']}:{entitlements}",
                        f"{paths['helper']}:{entitlements}",
                        f"{paths['tools_node']}:{node_entitlements}",
                        f"{paths['native_node']}:{node_entitlements}",
                    },
                )

    def test_sign_app_strips_inherited_runtime_only_for_non_developer_id(self):
        vendor_bytes = _signed_macho(0x10000, cms=b"vendor-cua")
        staged = os.path.join(self.root, "staged-tools")
        staged_cua = os.path.join(staged, "darwin-arm64", "cli", "computer-tools", "cua", "cua-driver")
        os.makedirs(os.path.dirname(staged_cua), exist_ok=True)
        with open(staged_cua, "wb") as out:
            out.write(vendor_bytes)

        cases = (
            ("self-signed", {"self_signed_cert": "self.p12", "self_signed_password": "self.password"}, True),
            ("adhoc", {}, True),
            ("developer-id", {"developer_id": "dev.p12", "password_file": "dev.password"}, False),
        )
        for label, kwargs, should_strip in cases:
            with self.subTest(mode=label):
                app, paths = self._stage_bundle(binary_bytes=_signed_macho(0x10000))
                # Write distinct vendor bytes to CuaDriver.app to ensure it is never mutated.
                cua_app_full = os.path.join(app, *paths["cua_app"].split("/"))
                with open(cua_app_full, "wb") as out:
                    out.write(vendor_bytes)

                observed_before_first_sign = {}

                def fake_run(*cmd, **run_kwargs):
                    if not observed_before_first_sign:
                        for key, rel in paths.items():
                            full = os.path.join(app, *rel.split("/"))
                            with open(full, "rb") as source:
                                observed_before_first_sign[key] = source.read()

                signing = self.mac.Signing("rcodesign", **kwargs)
                with (
                    mock.patch.object(self.mac, "run", side_effect=fake_run) as run_mock,
                    mock.patch.object(self.mac, "refresh"),
                    mock.patch.object(self.mac.computer_tools, "STAGED", staged),
                    mock.patch.object(self.mac.computer_tools, "refresh_signed"),
                    mock.patch.object(self.mac.computer_tools, "check"),
                ):
                    signing.sign_app(app, "darwin-arm64")

                self.assertEqual(run_mock.call_count, 2)
                # CuaDriver.app is excluded from signing and must never be modified.
                with open(cua_app_full, "rb") as source:
                    self.assertEqual(source.read(), vendor_bytes)
                # Standalone cua-driver is restored from staged after rcodesign runs.
                cua_bin_full = os.path.join(app, *paths["cua_bin"].split("/"))
                with open(cua_bin_full, "rb") as source:
                    self.assertEqual(source.read(), vendor_bytes)

                checked_keys = (
                    "main",
                    "helper",
                    "tools_node",
                    "native_node",
                    "initdb",
                    "psql",
                    "postgres",
                    "libpq",
                    "vector",
                    "ffmpeg",
                    "ffprobe",
                    "livekit",
                )
                for key in checked_keys:
                    data = observed_before_first_sign[key]
                    if should_strip:
                        self.assertFalse(
                            self.mac.has_runtime_or_lv_flags(data),
                            f"{label} mode left CS_RUNTIME/CS_REQUIRE_LV on {paths[key]}",
                        )
                    else:
                        self.assertTrue(
                            self.mac.developer_id_signed(data),
                            f"developer-id mode mutated pre-signed {paths[key]}",
                        )
                # Executable mode on initdb is preserved across atomic rewrite.
                initdb_mode = stat.S_IMODE(
                    os.stat(os.path.join(app, *paths["initdb"].split("/"))).st_mode
                )
                self.assertEqual(initdb_mode, 0o755)
                shutil.rmtree(app)

    def test_sign_app_fails_closed_if_resign_retains_runtime_or_lv_flags(self):
        for flag_label, bad_flag in (("runtime", 0x10000), ("library_validation", 0x2000)):
            with self.subTest(flag=flag_label):
                app, paths = self._stage_bundle(binary_bytes=_signed_macho(0x10000))
                initdb_full = os.path.join(app, *paths["initdb"].split("/"))
                staged = os.path.join(self.root, f"empty-staged-{flag_label}")
                os.makedirs(os.path.join(staged, "darwin-arm64", "cli", "computer-tools"), exist_ok=True)

                def buggy_rcodesign(*cmd, **run_kwargs):
                    if "--shallow" not in cmd:
                        with open(initdb_full, "wb") as out:
                            out.write(_signed_macho(bad_flag))

                signing = self.mac.Signing(
                    "rcodesign",
                    self_signed_cert="self.p12",
                    self_signed_password="self.password",
                )
                with (
                    mock.patch.object(self.mac, "run", side_effect=buggy_rcodesign),
                    mock.patch.object(self.mac, "refresh"),
                    mock.patch.object(self.mac.computer_tools, "STAGED", staged),
                    mock.patch.object(self.mac.computer_tools, "refresh_signed"),
                    mock.patch.object(self.mac.computer_tools, "check"),
                ):
                    with self.assertRaises(SystemExit) as stopped:
                        signing.sign_app(app, "darwin-arm64")
                self.assertIn(paths["initdb"], str(stopped.exception))
                shutil.rmtree(app)


if __name__ == "__main__":
    unittest.main()
