"""Unit tests for macOS signing modes and inherited hardened-runtime stripping.

    python3 -m unittest discover -s apps/desktop/packaging -p '*_test.py'
"""
import importlib.util
import io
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


def _code_directory(
    flags,
    version=0x20500,
    runtime_version=0x000F0200,
    pre_encrypt=0,
    linkage_offset=0,
    linkage_size=0,
    tail_bytes=b"",
):
    if version >= 0x20600:
        header_len = 108
        body = (
            _be32(0xFADE0C02)
            + _be32(header_len + len(tail_bytes))
            + _be32(version)
            + _be32(flags)
            + b"\0" * 72
            + _be32(runtime_version)
            + _be32(pre_encrypt)
            + b"\0" * 4
            + _be32(linkage_offset)
            + _be32(linkage_size)
            + tail_bytes
        )
    elif version >= 0x20500:
        header_len = 96
        body = (
            _be32(0xFADE0C02)
            + _be32(header_len + len(tail_bytes))
            + _be32(version)
            + _be32(flags)
            + b"\0" * 72
            + _be32(runtime_version)
            + _be32(pre_encrypt)
            + tail_bytes
        )
    else:
        header_len = 88
        body = (
            _be32(0xFADE0C02)
            + _be32(header_len + len(tail_bytes))
            + _be32(version)
            + _be32(flags)
            + b"\0" * 72
            + tail_bytes
        )
    return body


def _u32(value, endian):
    return value.to_bytes(4, endian)


def _u64(value, endian):
    return value.to_bytes(8, endian)


def _signed_macho(
    flags,
    cms=b"cms",
    version=0x20500,
    runtime_version=0x000F0200,
    pre_encrypt=0,
    alternate_flags=None,
    magic=b"\xcf\xfa\xed\xfe",
    linkage_offset=0,
    linkage_size=0,
    tail_bytes=b"",
):
    """Builds a synthetic thin Mach-O (32/64-bit, LE/BE) carrying LC_CODE_SIGNATURE."""
    header_specs = {
        b"\xcf\xfa\xed\xfe": (32, "little"),
        b"\xce\xfa\xed\xfe": (28, "little"),
        b"\xfe\xed\xfa\xcf": (32, "big"),
        b"\xfe\xed\xfa\xce": (28, "big"),
    }
    header_size, endian = header_specs[magic]

    blobs = [
        (
            0,
            _code_directory(
                flags,
                version,
                runtime_version,
                pre_encrypt,
                linkage_offset=linkage_offset,
                linkage_size=linkage_size,
                tail_bytes=tail_bytes,
            ),
        )
    ]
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
    dataoff = header_size + 16
    command = (
        _u32(0x1D, endian)
        + _u32(16, endian)
        + _u32(dataoff, endian)
        + _u32(len(superblob), endian)
    )
    tail_pad = header_size - 24
    header = (
        magic
        + b"\0" * 12
        + _u32(1, endian)
        + _u32(len(command), endian)
        + b"\0" * tail_pad
    )
    return header + command + superblob


def _fat_macho(slices, magic=b"\xca\xfe\xba\xbe"):
    """Packs thin Mach-O slices into a FAT32/FAT64 (BE or LE swapped) binary."""
    fat_specs = {
        b"\xca\xfe\xba\xbe": (20, "big", False),
        b"\xbe\xba\xfe\xca": (20, "little", False),
        b"\xca\xfe\xba\xbf": (32, "big", True),
        b"\xbf\xba\xfe\xca": (32, "little", True),
    }
    entry_size, endian, is_64 = fat_specs[magic]
    header_end = 8 + entry_size * len(slices)
    offset = header_end
    entries = bytearray()
    body = bytearray()
    for index, data in enumerate(slices):
        cputype = 0x0100000C if index % 2 == 0 else 0x01000007
        if is_64:
            entries += (
                _u32(cputype, endian)
                + _u32(0, endian)
                + _u64(offset, endian)
                + _u64(len(data), endian)
                + _u32(0, endian)
                + _u32(0, endian)
            )
        else:
            entries += (
                _u32(cputype, endian)
                + _u32(0, endian)
                + _u32(offset, endian)
                + _u32(len(data), endian)
                + _u32(0, endian)
            )
        body += data
        offset += len(data)
    return magic + _u32(len(slices), endian) + bytes(entries) + bytes(body)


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
        binary = _signed_macho(
            0x10000,
            version=0x20500,
            runtime_version=0x000F0200,
            pre_encrypt=96,
            tail_bytes=b"\0" * 32,
        )
        # Set nCodeSlots=1, hashSize=32, hashOffset=96 so preEncryptOffset=96 has valid bounds.
        sig_start = 48
        cd_off = sig_start + self.mac._be32(binary, sig_start + 16)
        buf = bytearray(binary)
        buf[cd_off + 16:cd_off + 20] = _be32(96)
        buf[cd_off + 28:cd_off + 32] = _be32(1)
        buf[cd_off + 36] = 32
        binary = bytes(buf)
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

    def test_all_macho_formats_discovered_stripped_and_checked_end_to_end(self):
        root = tempfile.mkdtemp(prefix="linger-macho-formats-")
        self.addCleanup(shutil.rmtree, root)
        app = os.path.join(root, "LingerX.app")
        bin_dir = os.path.join(app, "Contents", "Resources", "native")
        os.makedirs(bin_dir, exist_ok=True)

        thin_32_le = _signed_macho(0x10000, magic=self.mac.MH_MAGIC_32)
        thin_64_be = _signed_macho(0x10000, magic=self.mac.MH_CIGAM_64)
        thin_32_be = _signed_macho(0x12000, magic=self.mac.MH_CIGAM_32)
        fat_64_be = _fat_macho(
            [_signed_macho(0x10000, magic=self.mac.MH_MAGIC_64), thin_64_be],
            magic=self.mac.FAT_MAGIC_64,
        )
        fat_32_le = _fat_macho(
            [thin_32_le, thin_32_be],
            magic=self.mac.FAT_CIGAM,
        )
        fat_64_le = _fat_macho(
            [_signed_macho(0x10000, magic=self.mac.MH_MAGIC_64), thin_32_le],
            magic=self.mac.FAT_CIGAM_64,
        )

        variants = {
            "thin-32-le": thin_32_le,
            "thin-64-be": thin_64_be,
            "thin-32-be": thin_32_be,
            "fat-64-be": fat_64_be,
            "fat-32-le": fat_32_le,
            "fat-64-le": fat_64_le,
        }
        for name, data in variants.items():
            with open(os.path.join(bin_dir, name), "wb") as out:
                out.write(data)

        # Include realistic small and large (> header_end) Java .class files that share 0xCAFEBABE.
        java_small = b"\xca\xfe\xba\xbe\x00\x00\x00\x34\x00\x0a\x0a\x00\x02\x00\x03" + b"\x01" * 48
        java_large = b"\xca\xfe\xba\xbe\x00\x00\x00\x41\x00\x10" + b"\x07\x00\x02" * 1024
        java_small_path = os.path.join(bin_dir, "Small.class")
        java_large_path = os.path.join(bin_dir, "Large.class")
        with open(java_small_path, "wb") as out:
            out.write(java_small)
        with open(java_large_path, "wb") as out:
            out.write(java_large)

        discovered = self.mac.macho_files(app)
        expected = sorted(f"Contents/Resources/native/{name}" for name in variants)
        self.assertEqual(discovered, expected)

        # Before stripping, check_no_hardened_runtime must fail closed for every variant individually.
        for name in variants:
            with self.subTest(fail_closed=name):
                single_app = os.path.join(root, f"single-{name}.app")
                target = os.path.join(single_app, "Contents", "MacOS", name)
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with open(target, "wb") as out:
                    out.write(variants[name])
                with self.assertRaises(SystemExit) as stopped:
                    self.mac.check_no_hardened_runtime(single_app)
                self.assertIn(f"Contents/MacOS/{name}", str(stopped.exception))

        # Stripping updates every Mach-O variant and leaves Java .class files untouched.
        stripped = self.mac.strip_app_runtime_flags(app)
        self.assertEqual(sorted(stripped), expected)
        self.mac.check_no_hardened_runtime(app)

        with open(java_small_path, "rb") as source:
            self.assertEqual(source.read(), java_small)
        with open(java_large_path, "rb") as source:
            self.assertEqual(source.read(), java_large)

    def test_fat_macho_exceeding_32_slices_and_corrupt_fat_rejection(self):
        root = tempfile.mkdtemp(prefix="linger-fat-many-")
        self.addCleanup(shutil.rmtree, root)
        app = os.path.join(root, "LingerX.app")
        os.makedirs(os.path.join(app, "Contents", "MacOS"), exist_ok=True)

        # Test both 33 slices (> 32 old cap) and 50 slices (>= 45 Java major-version threshold).
        for count in (33, 50):
            with self.subTest(slice_count=count):
                slices = [
                    _signed_macho(0x10000, magic=self.mac.MH_MAGIC_64 if i % 2 == 0 else self.mac.MH_CIGAM_64)
                    for i in range(count)
                ]
                fat_many = _fat_macho(slices, magic=self.mac.FAT_MAGIC)
                rel = f"Contents/MacOS/universal-{count}"
                full = os.path.join(app, *rel.split("/"))
                with open(full, "wb") as out:
                    out.write(fat_many)

                self.assertIn(rel, self.mac.macho_files(app))
                self.assertEqual(len(list(self.mac._macho_slices(fat_many))), count)
                with self.assertRaises(SystemExit):
                    self.mac.check_no_hardened_runtime(app)

                self.assertEqual(self.mac.strip_app_runtime_flags(app), [rel])
                self.mac.check_no_hardened_runtime(app)
                with open(full, "rb") as source:
                    after = source.read()
                self.assertEqual(len(list(self.mac._iter_code_directory_ranges(after))), count)
                self.assertFalse(self.mac.has_runtime_or_lv_flags(after))
                os.remove(full)

        # A FAT header with one valid slice and one invalid slice magic must be rejected all-or-nothing.
        bad_fat = _fat_macho([_signed_macho(0x10000), b"NOT_A_MACHO" + b"\0" * 32])
        self.assertEqual(list(self.mac._macho_slices(bad_fat)), [])
        untouched, changed = self.mac.strip_macho_runtime_flags(bad_fat)
        self.assertFalse(changed)
        self.assertEqual(untouched, bad_fat)

    def test_macho_files_skips_non_regular_files_without_blocking(self):
        root = tempfile.mkdtemp(prefix="linger-macho-nonreg-")
        self.addCleanup(shutil.rmtree, root)
        app = os.path.join(root, "LingerX.app")
        res = os.path.join(app, "Contents", "Resources")
        os.makedirs(res, exist_ok=True)

        regular = os.path.join(res, "tool")
        with open(regular, "wb") as out:
            out.write(_signed_macho(0x10000))
        os.symlink(regular, os.path.join(res, "tool-link"))

        if hasattr(os, "mkfifo"):
            os.mkfifo(os.path.join(res, "blocking-pipe"))

        # Must return immediately without blocking on the FIFO and ignore symlinks.
        self.assertEqual(self.mac.macho_files(app), ["Contents/Resources/tool"])

    def test_truncated_fat_oom_and_truncated_thin_files_rejected(self):
        root = tempfile.mkdtemp(prefix="linger-macho-trunc-")
        self.addCleanup(shutil.rmtree, root)
        app = os.path.join(root, "LingerX.app")
        modules = os.path.join(app, "Contents", "Resources", "node_modules", "@bad")
        os.makedirs(modules, exist_ok=True)

        bad_files = {
            "trunc-fat32-low-nfat": b"\xca\xfe\xba\xbe" + _be32(2) + b"\0" * 24,
            "trunc-fat32-one": b"\xca\xfe\xba\xbe" + _be32(1) + b"\0" * 40,
            "trunc-fat-cigam": b"\xbe\xba\xfe\xca" + _le32(1) + b"\0" * 40,
            "trunc-fat64": b"\xca\xfe\xba\xbf" + _be32(1) + b"\0" * 40,
            "oom-fat-cigam64": b"\xbf\xba\xfe\xca" + _le32(0xFFFFFFFF) + b"\0" * 40,
            "trunc-thin-4b": self.mac.MH_MAGIC_64,
            "trunc-thin32-le": self.mac.MH_MAGIC_32 + b"\0" * 23,
            "trunc-thin32-be": self.mac.MH_CIGAM_32 + b"\0" * 23,
            "trunc-thin64-le": self.mac.MH_MAGIC_64 + b"\0" * 27,
            "trunc-thin64-be": self.mac.MH_CIGAM_64 + b"\0" * 27,
        }
        for name, data in bad_files.items():
            full = os.path.join(modules, name)
            with open(full, "wb") as out:
                out.write(data)
            self.assertEqual(list(self.mac._macho_slices(data)), [], f"{name} should yield no slices")

        self.assertEqual(self.mac.macho_files(app), [])

        # Calling signing_scopes directly on an untrusted FAT_CIGAM_64 with nfat=0xffffffff must not OOM.
        rel_oom = "Contents/Resources/node_modules/@bad/oom-fat-cigam64"
        self.assertEqual(self.mac.signing_scopes(app, rel_oom), [f"{rel_oom}@0"])

    def test_overlapping_fat_slices_rejected_fail_closed(self):
        root = tempfile.mkdtemp(prefix="linger-fat-overlap-")
        self.addCleanup(shutil.rmtree, root)
        app = os.path.join(root, "LingerX.app")
        bin_dir = os.path.join(app, "Contents", "MacOS")
        os.makedirs(bin_dir, exist_ok=True)

        slice_a = _signed_macho(0x10000, magic=self.mac.MH_MAGIC_64)
        slice_b = _signed_macho(0x10000, magic=self.mac.MH_MAGIC_64)
        header_end = 8 + 20 * 2

        def arch_entry(offset, size):
            return _be32(0x0100000C) + _be32(0) + _be32(offset) + _be32(size) + _be32(0)

        # Case 1: two arch entries pointing to the exact same slice range.
        dup_overlap = (
            self.mac.FAT_MAGIC
            + _be32(2)
            + arch_entry(header_end, len(slice_a))
            + arch_entry(header_end, len(slice_a))
            + slice_a
        )
        # Case 2: partially overlapping ranges (second starts inside first).
        partial_overlap = (
            self.mac.FAT_MAGIC
            + _be32(2)
            + arch_entry(header_end, len(slice_a) + 32)
            + arch_entry(header_end + len(slice_a), len(slice_b))
            + slice_a
            + slice_b
        )
        # Case 3: out-of-order overlapping ranges (second listed before first).
        reversed_overlap = (
            self.mac.FAT_MAGIC
            + _be32(2)
            + arch_entry(header_end + len(slice_a), len(slice_b))
            + arch_entry(header_end, len(slice_a) + 32)
            + slice_a
            + slice_b
        )

        for name, data in (
            ("dup", dup_overlap),
            ("partial", partial_overlap),
            ("reversed", reversed_overlap),
        ):
            with self.subTest(overlap=name):
                self.assertEqual(list(self.mac._macho_slices(data)), [])
                untouched, changed = self.mac.strip_macho_runtime_flags(data)
                self.assertFalse(changed)
                self.assertEqual(untouched, data)
                self.assertFalse(self.mac.developer_id_signed(data))
                with open(os.path.join(bin_dir, name), "wb") as out:
                    out.write(data)

        self.assertEqual(self.mac.macho_files(app), [])

    def test_developer_id_signed_covers_all_thin_and_fat_formats(self):
        thin_variants = {
            "thin-64-le": self.mac.MH_MAGIC_64,
            "thin-32-le": self.mac.MH_MAGIC_32,
            "thin-64-be": self.mac.MH_CIGAM_64,
            "thin-32-be": self.mac.MH_CIGAM_32,
        }
        signed_slices = {}
        for name, magic in thin_variants.items():
            with self.subTest(thin=name):
                valid = _signed_macho(0x10000, cms=b"cms-cert", magic=magic)
                signed_slices[name] = valid
                self.assertTrue(self.mac.developer_id_signed(valid))
                # Missing CS_RUNTIME, ad-hoc flag, or empty/missing CMS must all fail.
                self.assertFalse(self.mac.developer_id_signed(_signed_macho(0x0, cms=b"cms-cert", magic=magic)))
                self.assertFalse(self.mac.developer_id_signed(_signed_macho(0x10002, cms=b"cms-cert", magic=magic)))
                self.assertFalse(self.mac.developer_id_signed(_signed_macho(0x10000, cms=b"", magic=magic)))
                self.assertFalse(self.mac.developer_id_signed(_signed_macho(0x10000, cms=None, magic=magic)))

        fat_variants = {
            "fat-32-be": self.mac.FAT_MAGIC,
            "fat-32-le": self.mac.FAT_CIGAM,
            "fat-64-be": self.mac.FAT_MAGIC_64,
            "fat-64-le": self.mac.FAT_CIGAM_64,
        }
        for name, fat_magic in fat_variants.items():
            with self.subTest(fat=name):
                all_signed = _fat_macho(
                    [signed_slices["thin-64-le"], signed_slices["thin-32-le"], signed_slices["thin-64-be"], signed_slices["thin-32-be"]],
                    magic=fat_magic,
                )
                self.assertTrue(self.mac.developer_id_signed(all_signed))

                # Any single unsigned / ad-hoc / no-runtime slice must fail the whole FAT binary.
                mixed_unsigned = _fat_macho(
                    [signed_slices["thin-64-le"], _signed_macho(0x0, cms=b"cms-cert", magic=self.mac.MH_CIGAM_32)],
                    magic=fat_magic,
                )
                self.assertFalse(self.mac.developer_id_signed(mixed_unsigned))
                mixed_adhoc = _fat_macho(
                    [signed_slices["thin-64-be"], _signed_macho(0x10002, cms=b"", magic=self.mac.MH_MAGIC_32)],
                    magic=fat_magic,
                )
                self.assertFalse(self.mac.developer_id_signed(mixed_adhoc))

        # Empty, truncated, unsigned, and Java .class inputs must return False.
        for label, bad in (
            ("empty", b""),
            ("short", self.mac.MH_MAGIC_64),
            ("unsigned", MACHO_UNSIGNED),
            ("java_class", b"\xca\xfe\xba\xbe\x00\x00\x00\x34" + b"\x00" * 64),
        ):
            with self.subTest(bad=label):
                self.assertFalse(self.mac.developer_id_signed(bad))

    def test_signature_superblob_out_of_bounds_lengths_fail_closed(self):
        valid = _signed_macho(0x10000, cms=b"cms-cert")
        self.assertTrue(self.mac.developer_id_signed(valid))
        self.assertEqual(len(list(self.mac._iter_code_directory_ranges(valid))), 1)

        # In _signed_macho (64-bit LE), LC_CODE_SIGNATURE dataoff is 48 (32 header + 16 cmd).
        sig_start = 48
        self.assertEqual(self.mac._be32(valid, sig_start), self.mac.CSMAGIC_EMBEDDED_SIGNATURE)
        cd_rel = self.mac._be32(valid, sig_start + 16)
        cms_rel = self.mac._be32(valid, sig_start + 24)
        cd_off = sig_start + cd_rel
        cms_off = sig_start + cms_rel

        def patch_u32(offset, value):
            mutated = bytearray(valid)
            mutated[offset:offset + 4] = _be32(value)
            return bytes(mutated)

        tampered_cases = (
            ("super_len_oversized", patch_u32(sig_start + 4, 0x100000)),
            ("super_len_too_small", patch_u32(sig_start + 4, 8)),
            ("cms_blob_len_oversized", patch_u32(cms_off + 4, 0x100000)),
            ("cd_blob_len_oversized", patch_u32(cd_off + 4, 0x100000)),
            ("cms_blob_rel_in_index", patch_u32(sig_start + 24, 12)),
            ("cms_blob_rel_past_super", patch_u32(sig_start + 24, 0x100000)),
        )
        for label, mutated in tampered_cases:
            with self.subTest(case=label):
                self.assertFalse(self.mac.developer_id_signed(mutated))
                self.assertEqual(list(self.mac._iter_code_directory_ranges(mutated)), [])

    def test_truncated_or_malformed_code_directory_fails_closed(self):
        valid_205 = _signed_macho(0x10000, cms=b"cms-cert", version=0x20500, tail_bytes=b"ident\0" + b"\0" * 26)
        self.assertTrue(self.mac.developer_id_signed(valid_205))
        sig_start = 48
        cd_off = sig_start + self.mac._be32(valid_205, sig_start + 16)

        def patch(source, offset, value):
            mutated = bytearray(source)
            mutated[offset:offset + 4] = _be32(value)
            return bytes(mutated)

        # Truncating v0x20500 CodeDirectory length below its 96-byte fixed header must fail closed.
        for bad_len in (16, 20, 32, 87, 88, 95):
            with self.subTest(v20500_len=bad_len):
                mutated = patch(valid_205, cd_off + 4, bad_len)
                self.assertFalse(self.mac.developer_id_signed(mutated))
                self.assertEqual(list(self.mac._iter_code_directory_ranges(mutated)), [])

        # v0x20600 requires at least 108 bytes plus valid linkage bounds.
        valid_206 = _signed_macho(
            0x10000,
            cms=b"cms-cert",
            version=0x20600,
            linkage_offset=108,
            linkage_size=16,
            tail_bytes=b"\0" * 20,
        )
        self.assertTrue(self.mac.developer_id_signed(valid_206))
        cd206_off = sig_start + self.mac._be32(valid_206, sig_start + 16)
        for bad_len in (96, 107):
            with self.subTest(v20600_len=bad_len):
                mutated = patch(valid_206, cd206_off + 4, bad_len)
                self.assertFalse(self.mac.developer_id_signed(mutated))
                self.assertEqual(list(self.mac._iter_code_directory_ranges(mutated)), [])

        # Version < 0x20000 and out-of-bounds internal offsets must all fail closed.
        cd205_len = self.mac._be32(valid_205, cd_off + 4)
        bad_offset_cases = (
            ("version_below_20000", patch(valid_205, cd_off + 8, 0x1FFFF)),
            ("ident_inside_header", patch(valid_205, cd_off + 20, 16)),
            ("ident_past_end", patch(valid_205, cd_off + 20, cd205_len)),
            ("hash_past_end", patch(valid_205, cd_off + 16, cd205_len + 4)),
            ("slots_without_hash_offset", patch(valid_205, cd_off + 28, 1)),
            ("scatter_past_end", patch(valid_205, cd_off + 44, cd205_len)),
            ("team_past_end", patch(valid_205, cd_off + 48, cd205_len)),
            ("pre_encrypt_past_end", patch(valid_205, cd_off + 92, cd205_len)),
            ("linkage_past_end", patch(valid_206, cd206_off + 104, 64)),
            ("linkage_inside_header", patch(valid_206, cd206_off + 100, 32)),
            ("linkage_zero_size", patch(valid_206, cd206_off + 104, 0)),
        )
        for label, mutated in bad_offset_cases:
            with self.subTest(case=label):
                self.assertFalse(self.mac.developer_id_signed(mutated))
                self.assertEqual(list(self.mac._iter_code_directory_ranges(mutated)), [])

        # A malformed alternate CodeDirectory alongside a valid primary slot 0 must fail developer_id_signed.
        dual_cd = _signed_macho(0x10000, cms=b"cms-cert", alternate_flags=0x10000)
        self.assertTrue(self.mac.developer_id_signed(dual_cd))
        alt_off = sig_start + self.mac._be32(dual_cd, sig_start + 24)
        bad_alt = patch(dual_cd, alt_off + 4, 16)
        self.assertFalse(self.mac.developer_id_signed(bad_alt))

    def test_code_directory_variable_length_payload_bounds(self):
        sig_start = 48

        def build_v205(
            tail_bytes,
            hash_offset=0,
            ident_offset=0,
            n_special=0,
            n_code=0,
            hash_size=0,
            scatter_offset=0,
            team_offset=0,
            pre_encrypt_offset=0,
        ):
            base = _signed_macho(
                0x10000,
                cms=b"cms-cert",
                version=0x20500,
                pre_encrypt=pre_encrypt_offset,
                tail_bytes=tail_bytes,
            )
            cd_off = sig_start + self.mac._be32(base, sig_start + 16)
            buf = bytearray(base)
            buf[cd_off + 16:cd_off + 20] = _be32(hash_offset)
            buf[cd_off + 20:cd_off + 24] = _be32(ident_offset)
            buf[cd_off + 24:cd_off + 28] = _be32(n_special)
            buf[cd_off + 28:cd_off + 32] = _be32(n_code)
            buf[cd_off + 36] = hash_size
            buf[cd_off + 44:cd_off + 48] = _be32(scatter_offset)
            buf[cd_off + 48:cd_off + 52] = _be32(team_offset)
            return bytes(buf)

        # 1. preEncryptOffset overrun: cd_len=128, nCode=1, hashSize=32, hashOffset=96, preEncryptOffset=100 (needs 132).
        pre_encrypt_overrun = build_v205(
            b"\xaa" * 32,
            hash_offset=96,
            n_code=1,
            hash_size=32,
            pre_encrypt_offset=100,
        )
        self.assertFalse(self.mac.developer_id_signed(pre_encrypt_overrun))
        self.assertEqual(list(self.mac._iter_code_directory_ranges(pre_encrypt_overrun)), [])

        # preEncryptOffset set with hashSize == 0 must fail closed.
        pre_encrypt_zero_hash = build_v205(b"\xaa" * 32, pre_encrypt_offset=96, hash_size=0)
        self.assertFalse(self.mac.developer_id_signed(pre_encrypt_zero_hash))
        self.assertEqual(list(self.mac._iter_code_directory_ranges(pre_encrypt_zero_hash)), [])

        # Valid preEncryptOffset within cd_len=160 (128 + 32 == 160).
        pre_encrypt_valid = build_v205(
            b"\xaa" * 64,
            hash_offset=96,
            n_code=1,
            hash_size=32,
            pre_encrypt_offset=128,
        )
        self.assertTrue(self.mac.developer_id_signed(pre_encrypt_valid))

        # 2. identOffset / teamOffset without NUL terminator must fail; NUL-terminated must pass.
        no_nul_tail = b"A" * 32
        self.assertFalse(self.mac.developer_id_signed(build_v205(no_nul_tail, ident_offset=96)))
        self.assertFalse(self.mac.developer_id_signed(build_v205(no_nul_tail, ident_offset=127)))
        self.assertFalse(self.mac.developer_id_signed(build_v205(no_nul_tail, team_offset=96)))
        self.assertFalse(self.mac.developer_id_signed(build_v205(no_nul_tail, team_offset=127)))
        nul_tail = b"initdb\x00TEAM123456\x00" + b"\x00" * 14
        self.assertTrue(self.mac.developer_id_signed(build_v205(nul_tail, ident_offset=96, team_offset=103)))

        # 3. scatterOffset: 24-byte SC_Scatter entries terminated by a complete 24-byte count==0 sentinel.
        entry_nonzero = _be32(4) + _be32(0) + b"\x00" * 16
        entry_sentinel = _be32(0) + b"\x00" * 20
        for label, scatter_tail in (
            ("truncated_first_entry", b"\x00" * 23),
            ("missing_sentinel", entry_nonzero),
            ("truncated_sentinel", entry_nonzero + b"\x00" * 16),
        ):
            with self.subTest(scatter_bad=label):
                bad_scatter = build_v205(scatter_tail, scatter_offset=96)
                self.assertFalse(self.mac.developer_id_signed(bad_scatter))
                self.assertEqual(list(self.mac._iter_code_directory_ranges(bad_scatter)), [])

        for label, scatter_tail in (
            ("sentinel_only", entry_sentinel),
            ("entry_and_sentinel", entry_nonzero + entry_sentinel),
        ):
            with self.subTest(scatter_ok=label):
                good_scatter = build_v205(scatter_tail, scatter_offset=96)
                self.assertTrue(self.mac.developer_id_signed(good_scatter))

        # 4. hashOffset special/code slot bounds and hashSize > 0 requirement.
        for label, kwargs in (
            ("special_overlaps_header", dict(tail_bytes=b"\0" * 64, hash_offset=128, n_special=2, hash_size=32)),
            ("code_overruns_cd", dict(tail_bytes=b"\0" * 32, hash_offset=96, n_code=2, hash_size=32)),
            ("nonzero_slots_zero_hash_size", dict(tail_bytes=b"\0" * 32, hash_offset=96, n_code=1, hash_size=0)),
        ):
            with self.subTest(hash_bad=label):
                bad_hash = build_v205(**kwargs)
                self.assertFalse(self.mac.developer_id_signed(bad_hash))
                self.assertEqual(list(self.mac._iter_code_directory_ranges(bad_hash)), [])

        valid_hash = build_v205(b"\0" * 64, hash_offset=128, n_special=1, n_code=1, hash_size=32)
        self.assertTrue(self.mac.developer_id_signed(valid_hash))

    def test_check_no_hardened_runtime_fails_closed_on_malformed_signatures(self):
        root = tempfile.mkdtemp(prefix="linger-non-apple-check-")
        self.addCleanup(shutil.rmtree, root)

        def write_app(name, binary):
            app = os.path.join(root, f"{name}.app")
            target = os.path.join(app, "Contents", "MacOS", name)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as out:
                out.write(binary)
            return app

        def patch_be32(data, offset, value):
            mutated = bytearray(data)
            mutated[offset:offset + 4] = _be32(value)
            return bytes(mutated)

        def patch_le32(data, offset, value):
            mutated = bytearray(data)
            mutated[offset:offset + 4] = _le32(value)
            return bytes(mutated)

        sig_start = 48
        runtime_signed = _signed_macho(0x10000, cms=b"cms-cert")
        self_signed = _signed_macho(0x0, cms=b"self-cms", version=0x20400)
        adhoc_signed = _signed_macho(0x2, cms=b"", version=0x20400)
        self_signed_dual = _signed_macho(0x0, cms=b"self-cms", version=0x20400, alternate_flags=0x0)

        # Clean cases: unsigned stub, valid self-signed (flags=0x0), valid ad-hoc (flags=0x2), dual-CD self-signed.
        for name, good in (
            ("unsigned", MACHO_UNSIGNED),
            ("self-signed", self_signed),
            ("adhoc", adhoc_signed),
            ("self-signed-dual", self_signed_dual),
        ):
            with self.subTest(valid=name):
                self.assertIsNone(self.mac._non_apple_signature_issue(good))
                self.mac.check_no_hardened_runtime(write_app(name, good))

        # Build a SuperBlob with 0 CodeDirectories (only a CMS blob).
        cms_only_blob = _be32(0xFADE0B01) + _be32(12) + b"cert"
        super_zero_cd = (
            _be32(0xFADE0CC0)
            + _be32(20 + len(cms_only_blob))
            + _be32(1)
            + _be32(0x10000)
            + _be32(20)
            + cms_only_blob
        )
        zero_cd_macho = (
            b"\xcf\xfa\xed\xfe"
            + b"\0" * 12
            + _le32(1)
            + _le32(16)
            + b"\0" * 8
            + _le32(0x1D)
            + _le32(16)
            + _le32(48)
            + _le32(len(super_zero_cd))
            + super_zero_cd
        )

        # Build a duplicate LC_CODE_SIGNATURE Mach-O (2 identical LC_CODE_SIGNATURE commands).
        dup_cmd_super = self_signed[48:]
        dup_cmd = _le32(0x1D) + _le32(16) + _le32(64) + _le32(len(dup_cmd_super))
        dup_lc_macho = (
            b"\xcf\xfa\xed\xfe"
            + b"\0" * 12
            + _le32(2)
            + _le32(32)
            + b"\0" * 8
            + dup_cmd
            + dup_cmd
            + dup_cmd_super
        )

        # Build a runtime-signed Mach-O with a trailing truncated load command (ncmds=2, 2nd cmd missing).
        rt_truncated_lc = patch_le32(runtime_signed, 16, 2)
        self_truncated_lc = patch_le32(self_signed, 16, 2)
        self_tiny_cmdsize = patch_le32(self_signed, 36, 4)

        cd_off_rt = sig_start + self.mac._be32(runtime_signed, sig_start + 16)
        alt_off_dual = sig_start + self.mac._be32(self_signed_dual, sig_start + 24)

        bad_cases = (
            ("runtime-cd-len-16", patch_be32(runtime_signed, cd_off_rt + 4, 16)),
            ("self-signed-super-len-oob", patch_be32(self_signed, sig_start + 4, 0x100000)),
            ("self-signed-alt-cd-truncated", patch_be32(self_signed_dual, alt_off_dual + 4, 16)),
            ("self-signed-lc-datasize-oob", patch_le32(self_signed, 44, 0x100000)),
            ("superblob-zero-cds", zero_cd_macho),
            ("duplicate-lc-code-signature", dup_lc_macho),
            ("truncated-load-commands-self", self_truncated_lc),
            ("truncated-load-commands-rt", rt_truncated_lc),
            ("undersized-cmdsize", self_tiny_cmdsize),
        )
        for name, bad in bad_cases:
            with self.subTest(malformed=name):
                self.assertIsNotNone(self.mac._non_apple_signature_issue(bad))
                self.assertFalse(self.mac.developer_id_signed(bad))
                with self.assertRaises(SystemExit) as stopped:
                    self.mac.check_no_hardened_runtime(write_app(name, bad))
                self.assertIn(f"Contents/MacOS/{name}", str(stopped.exception))

        # R7: load-command alignment, exact sizeofcmds bounds, and LC_CODE_SIGNATURE non-overlap/cmdsize.
        def build_custom_thin(magic, cmds, sizeofcmds=None, payload=b""):
            is_64 = magic in (self.mac.MH_MAGIC_64, self.mac.MH_CIGAM_64)
            endian = "little" if magic in (self.mac.MH_MAGIC_64, self.mac.MH_MAGIC_32) else "big"
            header_size = 32 if is_64 else 28
            cmd_bytes = b"".join(cmds)
            declared_size = len(cmd_bytes) if sizeofcmds is None else sizeofcmds
            header = (
                magic
                + b"\0" * 12
                + _u32(len(cmds), endian)
                + _u32(declared_size, endian)
                + b"\0" * (header_size - 24)
            )
            return header + cmd_bytes + payload

        sig_blob_rt = runtime_signed[48:]
        sig_blob_ss = self_signed[48:]

        # 64-bit Mach-O with cmdsize=12 (unaligned to 8): single (sizeofcmds=12) and pair (sizeofcmds=24).
        cmd12_le = _le32(0x1B) + _le32(12) + b"\0" * 4
        macho64_unaligned_single = build_custom_thin(self.mac.MH_MAGIC_64, [cmd12_le], sizeofcmds=12)
        macho64_unaligned_pair = build_custom_thin(
            self.mac.MH_MAGIC_64,
            [cmd12_le, cmd12_le, _le32(0x1D) + _le32(16) + _le32(72) + _le32(len(sig_blob_rt))],
            sizeofcmds=40,
            payload=sig_blob_rt,
        )

        # 32-bit Mach-O with cmdsize=10 (unaligned to 4): single (sizeofcmds=10) and pair (sizeofcmds=20).
        cmd10_le = _le32(0x1B) + _le32(10) + b"\0" * 2
        macho32_unaligned_single = build_custom_thin(self.mac.MH_MAGIC_32, [cmd10_le], sizeofcmds=10)
        macho32_unaligned_pair = build_custom_thin(
            self.mac.MH_MAGIC_32,
            [cmd10_le, cmd10_le, _le32(0x1D) + _le32(16) + _le32(64) + _le32(len(sig_blob_rt))],
            sizeofcmds=36,
            payload=sig_blob_rt,
        )

        # LC_CODE_SIGNATURE with cmdsize=24 (!= 16), properly aligned to 8.
        lc_sig_24 = _le32(0x1D) + _le32(24) + _le32(56) + _le32(len(sig_blob_rt)) + b"\0" * 8
        macho_sig_cmdsize_24 = build_custom_thin(
            self.mac.MH_MAGIC_64, [lc_sig_24], sizeofcmds=24, payload=sig_blob_rt
        )

        # LC_CODE_SIGNATURE whose dataoff overlaps Mach-O header/load commands (dataoff < header_size + sizeofcmds).
        pad_cmd = _le32(0x1B) + _le32(16) + b"\0" * 8
        overlap_cmd = _le32(0x1D) + _le32(16) + _le32(48) + _le32(len(sig_blob_rt))
        macho_sig_overlaps_cmds = build_custom_thin(
            self.mac.MH_MAGIC_64,
            [overlap_cmd, pad_cmd],
            sizeofcmds=32,
            payload=sig_blob_rt,
        )
        macho_sig_overlaps_hdr = build_custom_thin(
            self.mac.MH_MAGIC_64,
            [_le32(0x1D) + _le32(16) + _le32(0) + _le32(len(sig_blob_ss))],
            sizeofcmds=16,
            payload=sig_blob_ss,
        )

        r7_bad_cases = (
            ("macho64-cmdsize-12-single", macho64_unaligned_single),
            ("macho64-cmdsize-12-pair", macho64_unaligned_pair),
            ("macho32-cmdsize-10-single", macho32_unaligned_single),
            ("macho32-cmdsize-10-pair", macho32_unaligned_pair),
            ("sizeofcmds-0-with-16b-cmd", patch_le32(runtime_signed, 20, 0)),
            ("sizeofcmds-8-with-16b-cmd", patch_le32(runtime_signed, 20, 8)),
            ("sizeofcmds-32-with-16b-cmd", patch_le32(runtime_signed, 20, 32)),
            ("sizeofcmds-oob", patch_le32(runtime_signed, 20, 0x100000)),
            ("ncmds-0-nonzero-sizeofcmds", build_custom_thin(self.mac.MH_MAGIC_64, [], sizeofcmds=16, payload=b"\0" * 16)),
            ("lc-sig-cmdsize-24", macho_sig_cmdsize_24),
            ("lc-sig-overlaps-cmds", macho_sig_overlaps_cmds),
            ("lc-sig-overlaps-header", macho_sig_overlaps_hdr),
        )
        for name, bad in r7_bad_cases:
            with self.subTest(r7_malformed=name):
                self.assertIsNotNone(self.mac._non_apple_signature_issue(bad))
                self.assertFalse(self.mac.developer_id_signed(bad))
                with self.assertRaises(SystemExit) as stopped:
                    self.mac.check_no_hardened_runtime(write_app(name, bad))
                self.assertIn(f"Contents/MacOS/{name}", str(stopped.exception))

    def test_stream_slice_validation_matches_bytes_on_truncated_streams(self):
        # Thin streams shorter than header or with mismatched explicit total must return [].
        self.assertEqual(self.mac._macho_slices_from_stream(io.BytesIO(self.mac.MH_MAGIC_64)), [])
        self.assertEqual(self.mac._macho_slices_from_stream(io.BytesIO(self.mac.MH_MAGIC_64), 32), [])
        self.assertEqual(list(self.mac._macho_slices(self.mac.MH_MAGIC_64)), [])
        self.assertEqual(self.mac._macho_slices_from_stream(io.BytesIO(self.mac.MH_MAGIC_32), 28), [])
        self.assertEqual(self.mac._macho_slices_from_stream(io.BytesIO(MACHO_UNSIGNED), 64), [])
        self.assertEqual(
            self.mac._macho_slices_from_stream(io.BytesIO(MACHO_UNSIGNED)),
            [(0, len(MACHO_UNSIGNED))],
        )

        # Passing an explicit total smaller or larger than a valid thin stream must fail closed (never fake-truncate).
        valid_thin = _signed_macho(0x10000, cms=b"cms-cert")
        self.assertEqual(
            self.mac._macho_slices_from_stream(io.BytesIO(valid_thin)),
            [(0, len(valid_thin))],
        )
        self.assertEqual(self.mac._macho_slices_from_stream(io.BytesIO(valid_thin), 32), [])
        self.assertEqual(
            self.mac._macho_slices_from_stream(io.BytesIO(valid_thin), len(valid_thin) + 16),
            [],
        )

        # FAT streams shorter than stale total (either missing slice header bytes or trailing byte) must return [].
        slice_a = _signed_macho(0x10000, magic=self.mac.MH_MAGIC_64)
        slice_b = _signed_macho(0x10000, magic=self.mac.MH_MAGIC_32)
        valid_fat = _fat_macho([slice_a, slice_b], magic=self.mac.FAT_MAGIC)
        expected_slices = list(self.mac._macho_slices(valid_fat))
        self.assertEqual(len(expected_slices), 2)
        self.assertEqual(
            self.mac._macho_slices_from_stream(io.BytesIO(valid_fat)),
            expected_slices,
        )
        self.assertEqual(
            self.mac._macho_slices_from_stream(io.BytesIO(valid_fat), len(valid_fat)),
            expected_slices,
        )

        # Truncate right after slice 0's 4-byte magic, and truncate 1 byte before end of slice 1.
        header_end = 8 + 20 * 2
        for label, cut in (
            ("after_slice0_magic", header_end + 4),
            ("before_slice0_end", header_end + len(slice_a) - 1),
            ("after_slice1_magic", header_end + len(slice_a) + 4),
            ("before_slice1_end", len(valid_fat) - 1),
        ):
            with self.subTest(truncation=label):
                short_bytes = valid_fat[:cut]
                self.assertEqual(
                    self.mac._macho_slices_from_stream(io.BytesIO(short_bytes), len(valid_fat)),
                    [],
                )
                self.assertEqual(
                    self.mac._macho_slices_from_stream(io.BytesIO(short_bytes)),
                    [],
                )
                self.assertEqual(list(self.mac._macho_slices(short_bytes)), [])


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
