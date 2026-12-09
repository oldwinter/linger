#!/usr/bin/env python3
"""Unit tests for skills/builtin/sunday-folding-zine/1.0.0/scripts/render_zine.py.

Runs pure-stdlib security, imposition geometry, XML escaping, and atomic 0o600
permission tests under plain python3, and additionally runs full ReportLab PDF
generation and verification tests whenever reportlab is importable (e.g. via
`uv run --with reportlab python -m unittest scripts/test_render_zine.py`).
"""

from __future__ import annotations

import base64
import importlib.util
import json
import os
import re
import stat
import struct
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

# Never drop __pycache__ inside embedded skills/builtin/** directories.
sys.dont_write_bytecode = True

REPO_ROOT = Path(__file__).resolve().parents[1]
RENDER_SCRIPT = (
    REPO_ROOT
    / "skills"
    / "builtin"
    / "sunday-folding-zine"
    / "1.0.0"
    / "scripts"
    / "render_zine.py"
)


def _load_render_module():
    spec = importlib.util.spec_from_file_location("render_zine", RENDER_SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["render_zine"] = module
    spec.loader.exec_module(module)
    return module


render_zine = _load_render_module()


def _make_minimal_png(width: int = 8, height: int = 8) -> bytes:
    """Create a valid 8x8 grayscale PNG in pure stdlib Python."""

    def chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    raw_rows = b"".join(b"\x00" + bytes([220] * width) for _ in range(height))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw_rows))
        + chunk(b"IEND", b"")
    )


class TestRenderZineSecurityAndGeometry(unittest.TestCase):
    def test_imposition_geometry_matches_a4_landscape_4x2(self) -> None:
        self.assertAlmostEqual(render_zine.PAGE_WIDTH, 841.89, places=2)
        self.assertAlmostEqual(render_zine.PAGE_HEIGHT, 595.28, places=2)
        self.assertAlmostEqual(render_zine.COL_WIDTH, 210.47, places=2)
        self.assertAlmostEqual(render_zine.ROW_HEIGHT, 297.64, places=2)

        top_row = [
            (col, page, rotated)
            for col, row, page, rotated in render_zine.PANEL_IMPOSITION
            if row == 1
        ]
        bottom_row = [
            (col, page, rotated)
            for col, row, page, rotated in render_zine.PANEL_IMPOSITION
            if row == 0
        ]
        self.assertEqual(
            top_row,
            [(0, 5, True), (1, 4, True), (2, 3, True), (3, 2, True)],
        )
        self.assertEqual(
            bottom_row,
            [(0, 6, False), (1, 7, False), (2, 8, False), (3, 1, False)],
        )

    def test_xml_and_control_char_escaping(self) -> None:
        dirty = "Hello\x00\x07 <script>alert('x')</script> & ]]> \"quote\"\nline2"
        cleaned = render_zine.sanitize_text(dirty, 200)
        self.assertNotIn("\x00", cleaned)
        self.assertNotIn("\x07", cleaned)
        escaped = render_zine.escape_paragraph_text(cleaned)
        self.assertNotIn("<script>", escaped)
        self.assertIn("&lt;script&gt;", escaped)
        self.assertIn("&amp;", escaped)
        self.assertIn("]]&gt;", escaped)
        self.assertIn("&apos;", escaped)
        self.assertIn("&quot;", escaped)

    def test_rejects_remote_urls_and_file_schemes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            for bad_url in (
                "http://example.com/doodle.png",
                "https://example.com/doodle.png",
                "file:///etc/passwd",
                "FILE:///tmp/secret.png",
                "data:image/png;base64,AAAA",
                "ftp://example.com/a.png",
            ):
                with self.subTest(bad_url=bad_url):
                    with self.assertRaises(render_zine.SecurityError):
                        render_zine.validate_asset_path(bad_url, tmpdir)

    def test_rejects_path_traversal_and_symlink_escapes(self) -> None:
        with tempfile.TemporaryDirectory() as outer_dir:
            asset_root = Path(outer_dir) / "assets"
            asset_root.mkdir()
            outside_png = Path(outer_dir) / "outside.png"
            outside_png.write_bytes(_make_minimal_png())

            inside_png = asset_root / "safe.png"
            inside_png.write_bytes(_make_minimal_png())

            # Valid relative path inside asset_root passes
            resolved = render_zine.validate_asset_path("safe.png", str(asset_root))
            self.assertEqual(resolved, os.path.realpath(str(inside_png)))

            # Path traversal in image path fails
            with self.assertRaises(render_zine.SecurityError):
                render_zine.validate_asset_path("../outside.png", str(asset_root))

            # Absolute path outside asset_root fails
            with self.assertRaises(render_zine.SecurityError):
                render_zine.validate_asset_path(str(outside_png), str(asset_root))

            # Symlink inside asset_root pointing outside fails
            escaping_link = asset_root / "escape.png"
            escaping_link.symlink_to(outside_png)
            with self.assertRaises(render_zine.SecurityError):
                render_zine.validate_asset_path("escape.png", str(asset_root))

            # Non-raster extension inside asset_root fails
            bad_ext = asset_root / "vector.svg"
            bad_ext.write_text("<svg></svg>", encoding="utf-8")
            with self.assertRaises(render_zine.SecurityError):
                render_zine.validate_asset_path("vector.svg", str(asset_root))

            # Non-PDF output extensions fail; case-insensitive .PDF succeeds
            for bad_out in (
                str(asset_root / "zine.txt"),
                str(asset_root / "zine"),
                str(asset_root / ".pdf"),
                str(asset_root / "zine.pdf.sh"),
            ):
                with self.subTest(bad_out=bad_out):
                    with self.assertRaises(render_zine.SecurityError):
                        render_zine.validate_output_path(bad_out)

            upper_pdf = render_zine.validate_output_path(
                str(asset_root / "SUNDAY-ZINE.PDF")
            )
            self.assertTrue(upper_pdf.endswith("SUNDAY-ZINE.PDF"))

            # Direct O_NOFOLLOW + fstat checks on _read_bounded_local_image
            inside_link = asset_root / "link-inside.png"
            inside_link.symlink_to(inside_png)
            with self.assertRaises(render_zine.SecurityError):
                render_zine._read_bounded_local_image(str(inside_link))

            with self.assertRaises(render_zine.SecurityError):
                render_zine._read_bounded_local_image(str(asset_root))

            empty_png = asset_root / "empty.png"
            empty_png.write_bytes(b"")
            with self.assertRaises(render_zine.SecurityError):
                render_zine.validate_and_load_asset("empty.png", str(asset_root))

            orig_max = render_zine.MAX_IMAGE_BYTES
            try:
                render_zine.MAX_IMAGE_BYTES = 16
                with self.assertRaises(render_zine.SecurityError):
                    render_zine.validate_and_load_asset("safe.png", str(asset_root))
            finally:
                render_zine.MAX_IMAGE_BYTES = orig_max

            loaded_path, loaded_bytes = render_zine.validate_and_load_asset(
                "safe.png", str(asset_root)
            )
            self.assertEqual(loaded_path, os.path.realpath(str(inside_png)))
            self.assertEqual(loaded_bytes, inside_png.read_bytes())

            # Path traversal and symlink target on --output fail
            with self.assertRaises(render_zine.SecurityError):
                render_zine.validate_output_path(str(asset_root / "../escape.pdf"))

            with self.assertRaises(render_zine.SecurityError):
                render_zine.validate_output_path("file:///tmp/escape.pdf")

            output_link = asset_root / "out-link.pdf"
            output_link.symlink_to(Path(outer_dir) / "target.pdf")
            with self.assertRaises(render_zine.SecurityError):
                render_zine.validate_output_path(str(output_link))

    def test_atomic_writer_sets_strict_0600_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = os.path.join(tmpdir, "atomic.pdf")
            render_zine._write_pdf_atomic_0600(b"%PDF-1.4\n%%EOF\n", out_path)
            mode = stat.S_IMODE(os.stat(out_path).st_mode)
            self.assertEqual(mode, 0o600)

    def test_cli_returns_nonzero_on_security_violation(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            spec_path = Path(tmpdir) / "bad.json"
            out_path = Path(tmpdir) / "out.pdf"
            spec_path.write_text(
                json.dumps(
                    {
                        "title": "Sunday Zine",
                        "panels": [
                            {
                                "page": 1,
                                "title": "Cover",
                                "image": "https://evil.invalid/x.png",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            exit_code = render_zine.main(
                ["--input", str(spec_path), "--output", str(out_path), "--asset-root", tmpdir]
            )
            self.assertNotEqual(exit_code, 0)
            self.assertFalse(out_path.exists())


@unittest.skipUnless(
    render_zine._HAS_REPORTLAB,
    "reportlab not installed in this python interpreter",
)
class TestRenderZineReportLabPdf(unittest.TestCase):
    def test_renders_a4_landscape_8_panel_pdf_with_cjk_image_and_folding_guide(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            asset_root = Path(tmpdir) / "assets"
            asset_root.mkdir()
            doodle_path = asset_root / "doodle-cover.png"
            doodle_path.write_bytes(_make_minimal_png(32, 32))

            cjk_title = "\u5468\u65e5\u6298\u53e0\u5c0f\u5fd7"  # Sunday Folding Zine in zh-CN
            cjk_caption = (
                "\u96e8\u70b9\u6572\u5728\u7a97\u8fb9 <script>&]]>"
            )

            spec_path = Path(tmpdir) / "zine.json"
            spec_path.write_text(
                json.dumps(
                    {
                        "title": f"Sunday Zine / {cjk_title}",
                        "issue_label": "Issue 49",
                        "week_range": "2026-12-03 - 2026-12-09",
                        "colophon": "Compiled locally on this Mac. Zero cloud upload.",
                        "panels": [
                            {
                                "page": 1,
                                "title": f"Rain on the kettle {cjk_title}",
                                "date": "2026-12-09",
                                "caption": "Six quiet traces folded onto one A4 sheet.",
                                "image": "doodle-cover.png",
                                "motif": "teacup",
                            },
                            {
                                "page": 2,
                                "title": "XML escape check <tag> & ]]> 'ok'",
                                "date": "2026-12-08",
                                "caption": cjk_caption,
                                "motif": "window",
                            },
                            {
                                "page": 3,
                                "title": "Fallback motif panel",
                                "date": "2026-12-07",
                                "caption": "Rendered with vector fountain-pen line art.",
                                "motif": "crane",
                            },
                            {
                                "page": 8,
                                "title": "Colophon",
                                "caption": "Local-first archive with zero cloud upload.",
                                "motif": "book",
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )

            pdf_with_guide = Path(tmpdir) / "zine-with-guide.pdf"
            exit_code = render_zine.main(
                [
                    "--input",
                    str(spec_path),
                    "--asset-root",
                    str(asset_root),
                    "--output",
                    str(pdf_with_guide),
                ]
            )
            self.assertEqual(exit_code, 0)
            self.assertTrue(pdf_with_guide.is_file())

            # Strict 0o600 permissions
            mode = stat.S_IMODE(os.stat(pdf_with_guide).st_mode)
            self.assertEqual(mode, 0o600)

            raw = pdf_with_guide.read_bytes()
            self.assertTrue(raw.startswith(b"%PDF-"))
            # Exact A4 landscape MediaBox (841.8898 x 595.2756 pt)
            media_boxes = re.findall(
                rb"/MediaBox\s*\[\s*0\s+0\s+([0-9.]+)\s+([0-9.]+)\s*\]", raw
            )
            self.assertGreaterEqual(len(media_boxes), 1)
            for w_raw, h_raw in media_boxes:
                self.assertAlmostEqual(float(w_raw), 841.89, places=1)
                self.assertAlmostEqual(float(h_raw), 595.28, places=1)

            # Page count: Sheet 1 (4x2 imposition) + Sheet 2 (4-step folding guide)
            page_matches = re.findall(rb"/Type\s*/Page\b", raw)
            self.assertEqual(len(page_matches), 2)

            # Decompress PDF content streams (ReportLab uses ASCII85 + Flate) to
            # verify 4x2 imposition transforms and folding-guide page geometry.
            streams = []
            for match in re.finditer(rb"stream\r?\n(.*?)endstream", raw, re.DOTALL):
                chunk = match.group(1).strip()
                if chunk.endswith(b"~>"):
                    try:
                        chunk = base64.a85decode(chunk, adobe=True)
                    except ValueError:
                        pass
                try:
                    streams.append(zlib.decompress(chunk))
                except zlib.error:
                    streams.append(chunk)
            decoded_streams = b"\n".join(streams).decode("latin1", errors="ignore")
            # Top row panels P5, P4, P3, P2 each apply a 180-degree rotation transform (-1 0 0 -1)
            self.assertGreaterEqual(decoded_streams.count("-1 0 0 -1"), 4)
            # Step 4 booklet cover label ("P1") on Page 2 uses Helvetica-Bold ASCII literal
            self.assertIn("(P1) Tj", decoded_streams)

            # Optional --no-include-folding-guide produces exactly 1 page
            pdf_single = Path(tmpdir) / "zine-single.pdf"
            exit_single = render_zine.main(
                [
                    "--input",
                    str(spec_path),
                    "--asset-root",
                    str(asset_root),
                    "--output",
                    str(pdf_single),
                    "--no-include-folding-guide",
                ]
            )
            self.assertEqual(exit_single, 0)
            self.assertEqual(stat.S_IMODE(os.stat(pdf_single).st_mode), 0o600)
            single_pages = re.findall(rb"/Type\s*/Page\b", pdf_single.read_bytes())
            self.assertEqual(len(single_pages), 1)

            # TOCTOU elimination: once load_zine_spec validates and loads image_bytes,
            # removing the source file before render_zine_pdf still renders safely.
            loaded_spec = render_zine.load_zine_spec(str(spec_path), str(asset_root))
            self.assertIsNotNone(loaded_spec.panels[1].image_bytes)
            doodle_path.unlink()
            pdf_from_mem = Path(tmpdir) / "zine-from-mem.pdf"
            render_zine.render_zine_pdf(
                loaded_spec, str(pdf_from_mem), include_folding_guide=False
            )
            self.assertTrue(pdf_from_mem.is_file())
            self.assertEqual(stat.S_IMODE(os.stat(pdf_from_mem).st_mode), 0o600)


if __name__ == "__main__":
    unittest.main()
