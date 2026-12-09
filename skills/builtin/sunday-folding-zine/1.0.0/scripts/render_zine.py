#!/usr/bin/env python3
"""Deterministic single-sheet A4 landscape 8-page origami Zine PDF renderer.

Imposition geometry on A4 Landscape (841.89 x 595.28 pt, 4 columns x 2 rows):
  Top row (rotated 180 deg around each panel center): [P5, P4, P3, P2]
  Bottom row (upright 0 deg):                         [P6, P7, P8, P1]
Center slit cut line spans strictly between the two inner columns
(x = 210.47 pt to x = 631.42 pt at y = 297.64 pt).

Security boundaries:
  - Rejects URL schemes (http://, https://, file://, data:, etc.), NUL bytes,
    and path traversal ('..') on all asset and output paths.
  - Confines local raster images strictly inside --asset-root via realpath +
    commonpath, rejecting symlinks that escape the root.
  - Strips control characters and XML-escapes every user string before ReportLab
    Paragraph parsing.
  - Writes PDF atomically with strict 0o600 permissions and refuses to overwrite
    a symlink at the output path.
  - Discovers only local system CJK fonts with safe fallback to Helvetica; makes
    zero network calls.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import secrets
import stat
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape as xml_escape

try:
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.pdfgen import canvas
    from reportlab.platypus import Paragraph

    _HAS_REPORTLAB = True
    PAGE_WIDTH, PAGE_HEIGHT = landscape(A4)  # 841.89 x 595.28 pt
except ImportError:  # pragma: no cover - exercised only when reportlab is absent
    colors = None  # type: ignore[assignment]
    ParagraphStyle = None  # type: ignore[assignment]
    ImageReader = None  # type: ignore[assignment]
    pdfmetrics = None  # type: ignore[assignment]
    TTFont = None  # type: ignore[assignment]
    canvas = None  # type: ignore[assignment]
    Paragraph = None  # type: ignore[assignment]
    _HAS_REPORTLAB = False
    PAGE_WIDTH = 297.0 * 72.0 / 25.4  # 841.89 pt (A4 landscape width)
    PAGE_HEIGHT = 210.0 * 72.0 / 25.4  # 595.28 pt (A4 landscape height)

COL_WIDTH = PAGE_WIDTH / 4.0  # 210.4725 pt
ROW_HEIGHT = PAGE_HEIGHT / 2.0  # 297.64 pt

MAX_SPEC_BYTES = 1 * 1024 * 1024  # 1 MiB
MAX_IMAGE_BYTES = 20 * 1024 * 1024  # 20 MiB
ALLOWED_IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg"})

URL_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

# Exact 4x2 imposition slots: (col, row_from_bottom, page_number, rotated_180)
# Top row (row=1, rotated 180): [P5, P4, P3, P2]
# Bottom row (row=0, upright):  [P6, P7, P8, P1]
PANEL_IMPOSITION: tuple[tuple[int, int, int, bool], ...] = (
    (0, 1, 5, True),
    (1, 1, 4, True),
    (2, 1, 3, True),
    (3, 1, 2, True),
    (0, 0, 6, False),
    (1, 0, 7, False),
    (2, 0, 8, False),
    (3, 0, 1, False),
)

LOCAL_CJK_FONT_CANDIDATES: tuple[str, ...] = (
    "/System/Library/Fonts/Supplemental/Songti.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
)

if _HAS_REPORTLAB:
    INK_DARK = colors.HexColor("#1A1816")
    INK_MUTED = colors.HexColor("#5C5347")
    INK_LIGHT = colors.HexColor("#A99E8E")
    RULE_SOFT = colors.HexColor("#D2C8B8")
    PAPER_TINT = colors.HexColor("#FAF7F1")
else:  # pragma: no cover
    INK_DARK = INK_MUTED = INK_LIGHT = RULE_SOFT = PAPER_TINT = None

MOTIF_ORDER: tuple[str, ...] = (
    "teacup",
    "window",
    "leaf",
    "crane",
    "lamp",
    "bell",
    "compass",
    "book",
)


class SecurityError(ValueError):
    """Raised when an input, asset, or output path violates sandbox rules."""


@dataclass(frozen=True)
class PanelSpec:
    page: int
    title: str
    date: str
    caption: str
    image_path: str | None
    motif: str
    image_bytes: bytes | None = None


@dataclass(frozen=True)
class ZineSpec:
    title: str
    issue_label: str
    week_range: str
    colophon: str
    panels: dict[int, PanelSpec]


def sanitize_text(value: Any, max_len: int) -> str:
    """Coerce value to plain text, strip control characters, and clamp length."""
    if value is None:
        return ""
    text = str(value)
    text = CONTROL_CHARS_RE.sub("", text)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = " ".join(part.strip() for part in text.splitlines() if part.strip())
    if len(text) > max_len:
        text = text[: max(0, max_len - 1)].rstrip() + "\u2026"
    return text


def escape_paragraph_text(text: str) -> str:
    """Strictly escape text before passing it to ReportLab Paragraph XML."""
    return xml_escape(text, {"'": "&apos;", '"': "&quot;"})


def _reject_unsafe_path_chars(raw_path: str, label: str) -> str:
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise SecurityError(f"{label} must be a non-empty string")
    if "\x00" in raw_path or CONTROL_CHARS_RE.search(raw_path):
        raise SecurityError(f"{label} contains forbidden control characters")
    trimmed = raw_path.strip()
    if "://" in trimmed or URL_SCHEME_RE.match(trimmed):
        raise SecurityError(f"{label} must not use a URL scheme: {trimmed}")
    normalized = trimmed.replace("\\", "/")
    parts = [part for part in normalized.split("/") if part]
    if ".." in parts:
        raise SecurityError(f"{label} must not contain path traversal ('..')")
    return trimmed


def validate_output_path(output_arg: str) -> str:
    """Validate --output path and return a resolved target path."""
    trimmed = _reject_unsafe_path_chars(output_arg, "output path")
    candidate = Path(trimmed)
    if candidate.suffix.lower() != ".pdf":
        raise SecurityError(
            f"output path must end with .pdf: {candidate.name or trimmed}"
        )
    if candidate.is_symlink():
        raise SecurityError("output path must not be a symlink")
    if candidate.exists() and candidate.is_dir():
        raise SecurityError("output path must point to a file, not a directory")
    parent = candidate.parent
    if not str(parent):
        parent = Path(".")
    if not parent.exists() or not parent.is_dir():
        raise SecurityError(f"output parent directory does not exist: {parent}")
    parent_real = os.path.realpath(str(parent))
    final_path = os.path.join(parent_real, candidate.name)
    if os.path.islink(final_path):
        raise SecurityError("output path must not target a symlink")
    return final_path


def _read_bounded_local_image(resolved_path: str) -> bytes:
    """Open a resolved image with O_NOFOLLOW + fstat and read bounded bytes."""
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    try:
        fd = os.open(resolved_path, flags)
    except OSError as exc:
        raise SecurityError(
            f"image file cannot be opened safely: {resolved_path}"
        ) from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise SecurityError(
                f"image path is not a regular file: {resolved_path}"
            )
        if st.st_size <= 0 or st.st_size > MAX_IMAGE_BYTES:
            raise SecurityError(
                f"image size out of allowed bounds: {st.st_size} bytes"
            )
        chunks: list[bytes] = []
        remaining = MAX_IMAGE_BYTES + 1
        while remaining > 0:
            chunk = os.read(fd, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b"".join(chunks)
    finally:
        os.close(fd)
    if len(data) <= 0 or len(data) > MAX_IMAGE_BYTES:
        raise SecurityError(
            f"image size out of allowed bounds: {len(data)} bytes"
        )
    return data


def validate_and_load_asset(
    image_arg: str, asset_root: str | None
) -> tuple[str, bytes]:
    """Validate an image under --asset-root and return (resolved_path, bytes)."""
    trimmed = _reject_unsafe_path_chars(image_arg, "image path")
    if not asset_root or not str(asset_root).strip():
        raise SecurityError("asset_root is required when panel images are specified")
    root_clean = _reject_unsafe_path_chars(asset_root, "asset_root")
    if not os.path.isdir(root_clean):
        raise SecurityError(f"asset_root is not an existing directory: {root_clean}")
    root_real = os.path.realpath(root_clean)

    candidate = Path(trimmed)
    if candidate.is_absolute():
        joined = str(candidate)
    else:
        joined = os.path.join(root_real, trimmed)

    resolved = os.path.realpath(joined)
    try:
        common = os.path.commonpath([root_real, resolved])
    except ValueError as exc:
        raise SecurityError("image path escapes asset_root") from exc
    if common != root_real:
        raise SecurityError(f"image path escapes asset_root: {trimmed}")
    ext = Path(resolved).suffix.lower()
    if ext not in ALLOWED_IMAGE_EXTENSIONS:
        raise SecurityError(f"unsupported image extension: {ext}")
    data = _read_bounded_local_image(resolved)
    return resolved, data


def validate_asset_path(image_arg: str, asset_root: str | None) -> str:
    """Validate an image reference and enforce confinement under --asset-root."""
    resolved, _ = validate_and_load_asset(image_arg, asset_root)
    return resolved


def load_zine_spec(input_path: str, asset_root: str | None) -> ZineSpec:
    """Read, validate, and normalize a Zine specification JSON file."""
    trimmed = _reject_unsafe_path_chars(input_path, "input path")
    if not os.path.isfile(trimmed):
        raise SecurityError(f"input JSON file does not exist: {trimmed}")
    size_bytes = os.path.getsize(trimmed)
    if size_bytes > MAX_SPEC_BYTES:
        raise SecurityError(f"input JSON exceeds {MAX_SPEC_BYTES} bytes")
    with open(trimmed, "r", encoding="utf-8") as handle:
        raw = json.load(handle)
    if not isinstance(raw, dict):
        raise ValueError("input JSON root must be an object")

    title = sanitize_text(raw.get("title"), 80) or "Sunday Zine"
    issue_label = sanitize_text(raw.get("issue_label"), 48) or "Weekly Edition"
    week_range = sanitize_text(raw.get("week_range"), 48)
    colophon = (
        sanitize_text(raw.get("colophon"), 240)
        or "Compiled locally on this Mac. Zero cloud upload."
    )

    raw_panels = raw.get("panels")
    if raw_panels is None:
        raw_panels = []
    if not isinstance(raw_panels, list):
        raise ValueError("panels must be a list")

    panels: dict[int, PanelSpec] = {}
    for index, entry in enumerate(raw_panels[:8]):
        if not isinstance(entry, dict):
            continue
        raw_page = entry.get("page")
        if (
            isinstance(raw_page, int)
            and not isinstance(raw_page, bool)
            and 1 <= raw_page <= 8
        ):
            page_no = raw_page
        else:
            page_no = index + 1
        if page_no in panels:
            continue
        raw_image = entry.get("image")
        validated_image: str | None = None
        validated_image_bytes: bytes | None = None
        if raw_image is not None and str(raw_image).strip():
            validated_image, validated_image_bytes = validate_and_load_asset(
                str(raw_image), asset_root
            )
        raw_motif = sanitize_text(entry.get("motif"), 24).lower()
        motif = (
            raw_motif
            if raw_motif in MOTIF_ORDER
            else MOTIF_ORDER[(page_no - 1) % len(MOTIF_ORDER)]
        )
        panels[page_no] = PanelSpec(
            page=page_no,
            title=sanitize_text(entry.get("title"), 64),
            date=sanitize_text(entry.get("date"), 32),
            caption=sanitize_text(entry.get("caption"), 320),
            image_path=validated_image,
            motif=motif,
            image_bytes=validated_image_bytes,
        )

    return ZineSpec(
        title=title,
        issue_label=issue_label,
        week_range=week_range,
        colophon=colophon,
        panels=panels,
    )


def _require_reportlab() -> None:
    if not _HAS_REPORTLAB:
        raise RuntimeError(
            "reportlab is required to render PDFs; run via "
            "'uv --directory ./agent run python <skill-dir>/scripts/render_zine.py ...'"
        )


def register_local_fonts() -> tuple[str, str]:
    """Register an available local system CJK font or fall back to Helvetica."""
    _require_reportlab()
    font_name = "ZineLocalBody"
    if font_name in pdfmetrics.getRegisteredFontNames():
        return font_name, font_name
    for font_path in LOCAL_CJK_FONT_CANDIDATES:
        if not os.path.isfile(font_path):
            continue
        try:
            kwargs: dict[str, Any] = {}
            if font_path.lower().endswith(".ttc"):
                kwargs["subfontIndex"] = 0
            pdfmetrics.registerFont(TTFont(font_name, font_path, **kwargs))
            return font_name, font_name
        except Exception:
            continue
    return "Helvetica", "Helvetica-Bold"


def _draw_wrapped_paragraph(
    pdf: canvas.Canvas,
    text: str,
    x: float,
    top_y: float,
    width: float,
    max_height: float,
    font_name: str,
    font_size: float,
    leading: float,
    color: colors.Color,
    alignment: int = 0,
) -> float:
    """Draw an XML-escaped ReportLab Paragraph clipped to max_height."""
    if not text:
        return 0.0
    style = ParagraphStyle(
        name="zine_para",
        fontName=font_name,
        fontSize=font_size,
        leading=leading,
        textColor=color,
        alignment=alignment,
        wordWrap="CJK",
    )
    para = Paragraph(escape_paragraph_text(text), style)
    _, height = para.wrap(width, max_height)
    drawn_height = min(height, max_height)
    pdf.saveState()
    clip = pdf.beginPath()
    clip.rect(x - 1, top_y - max_height - 1, width + 2, max_height + 2)
    pdf.clipPath(clip, stroke=0, fill=0)
    para.drawOn(pdf, x, top_y - height)
    pdf.restoreState()
    return drawn_height


def _draw_ink_motif(
    pdf: canvas.Canvas,
    motif: str,
    cx: float,
    cy: float,
    radius: float,
) -> None:
    """Draw a crisp deterministic monochrome fountain-pen vector vignette."""
    pdf.saveState()
    pdf.setStrokeColor(INK_DARK)
    pdf.setFillColor(INK_DARK)
    pdf.setLineWidth(1.05)
    pdf.setLineCap(1)
    pdf.setLineJoin(1)

    # Outer delicate hand-inked oval frame
    pdf.saveState()
    pdf.setStrokeColor(RULE_SOFT)
    pdf.setLineWidth(0.7)
    pdf.circle(cx, cy, radius * 0.96, stroke=1, fill=0)
    pdf.restoreState()

    r = radius * 0.56
    if motif == "teacup":
        pdf.roundRect(cx - r * 0.85, cy - r * 0.45, r * 1.5, r * 0.95, r * 0.25, stroke=1, fill=0)
        pdf.arc(cx + r * 0.45, cy - r * 0.28, cx + r * 1.05, cy + r * 0.3, -80, 170)
        pdf.line(cx - r * 1.0, cy - r * 0.62, cx + r * 0.85, cy - r * 0.62)
        for dx in (-r * 0.35, 0.0, r * 0.35):
            path = pdf.beginPath()
            path.moveTo(cx + dx, cy + r * 0.65)
            path.curveTo(
                cx + dx - r * 0.14,
                cy + r * 0.85,
                cx + dx + r * 0.14,
                cy + r * 1.0,
                cx + dx,
                cy + r * 1.18,
            )
            pdf.drawPath(path, stroke=1, fill=0)
    elif motif == "window":
        pdf.rect(cx - r * 0.8, cy - r * 0.85, r * 1.6, r * 1.7, stroke=1, fill=0)
        pdf.line(cx, cy - r * 0.85, cx, cy + r * 0.85)
        pdf.line(cx - r * 0.8, cy, cx + r * 0.8, cy)
        pdf.circle(cx + r * 0.38, cy + r * 0.42, r * 0.2, stroke=1, fill=0)
        for offset in (-r * 0.55, -r * 0.25):
            pdf.line(cx + offset, cy - r * 0.15, cx + offset - r * 0.14, cy - r * 0.52)
    elif motif == "leaf":
        stem = pdf.beginPath()
        stem.moveTo(cx - r * 0.55, cy - r * 0.85)
        stem.curveTo(cx - r * 0.1, cy - r * 0.1, cx + r * 0.15, cy + r * 0.35, cx + r * 0.55, cy + r * 0.85)
        pdf.drawPath(stem, stroke=1, fill=0)
        outline = pdf.beginPath()
        outline.moveTo(cx - r * 0.35, cy - r * 0.55)
        outline.curveTo(cx - r * 0.9, cy + r * 0.15, cx - r * 0.2, cy + r * 0.9, cx + r * 0.58, cy + r * 0.88)
        outline.curveTo(cx + r * 0.85, cy + r * 0.1, cx + r * 0.25, cy - r * 0.65, cx - r * 0.35, cy - r * 0.55)
        pdf.drawPath(outline, stroke=1, fill=0)
    elif motif == "crane":
        pts = [
            (cx - r * 0.9, cy - r * 0.15),
            (cx - r * 0.15, cy + r * 0.12),
            (cx + r * 0.35, cy + r * 0.82),
            (cx + r * 0.22, cy - r * 0.08),
            (cx + r * 0.92, cy + r * 0.25),
            (cx + r * 0.18, cy - r * 0.55),
            (cx - r * 0.55, cy - r * 0.32),
        ]
        poly = pdf.beginPath()
        poly.moveTo(*pts[0])
        for px, py in pts[1:]:
            poly.lineTo(px, py)
        poly.close()
        pdf.drawPath(poly, stroke=1, fill=0)
        pdf.line(cx - r * 0.15, cy + r * 0.12, cx + r * 0.18, cy - r * 0.55)
    elif motif == "lamp":
        shade = pdf.beginPath()
        shade.moveTo(cx - r * 0.72, cy + r * 0.05)
        shade.lineTo(cx - r * 0.38, cy + r * 0.72)
        shade.lineTo(cx + r * 0.38, cy + r * 0.72)
        shade.lineTo(cx + r * 0.72, cy + r * 0.05)
        shade.close()
        pdf.drawPath(shade, stroke=1, fill=0)
        pdf.line(cx, cy + r * 0.05, cx, cy - r * 0.72)
        pdf.line(cx - r * 0.52, cy - r * 0.72, cx + r * 0.52, cy - r * 0.72)
        pdf.line(cx + r * 0.24, cy + r * 0.05, cx + r * 0.24, cy - r * 0.24)
        pdf.circle(cx + r * 0.24, cy - r * 0.3, r * 0.07, stroke=1, fill=0)
    elif motif == "bell":
        dome = pdf.beginPath()
        dome.moveTo(cx - r * 0.78, cy - r * 0.22)
        dome.curveTo(cx - r * 0.78, cy + r * 0.68, cx + r * 0.78, cy + r * 0.68, cx + r * 0.78, cy - r * 0.22)
        dome.close()
        pdf.drawPath(dome, stroke=1, fill=0)
        pdf.line(cx - r * 0.92, cy - r * 0.36, cx + r * 0.92, cy - r * 0.36)
        pdf.circle(cx, cy + r * 0.56, r * 0.12, stroke=1, fill=0)
        pdf.line(cx + r * 0.72, cy - r * 0.1, cx + r * 0.98, cy + r * 0.12)
    elif motif == "compass":
        pdf.circle(cx, cy, r * 0.78, stroke=1, fill=0)
        needle = pdf.beginPath()
        needle.moveTo(cx, cy + r * 0.58)
        needle.lineTo(cx + r * 0.18, cy)
        needle.lineTo(cx, cy - r * 0.58)
        needle.lineTo(cx - r * 0.18, cy)
        needle.close()
        pdf.drawPath(needle, stroke=1, fill=0)
        pdf.circle(cx, cy, r * 0.09, stroke=1, fill=1)
    else:  # book
        pdf.rect(cx - r * 0.85, cy - r * 0.6, r * 0.85, r * 1.2, stroke=1, fill=0)
        pdf.rect(cx, cy - r * 0.6, r * 0.85, r * 1.2, stroke=1, fill=0)
        for dy in (r * 0.28, 0.0, -r * 0.28):
            pdf.line(cx - r * 0.65, cy + dy, cx - r * 0.18, cy + dy)
            pdf.line(cx + r * 0.18, cy + dy, cx + r * 0.65, cy + dy)

    pdf.restoreState()


def _draw_panel_image_or_motif(
    pdf: canvas.Canvas,
    panel: PanelSpec | None,
    fallback_motif: str,
    x: float,
    y: float,
    width: float,
    height: float,
) -> None:
    """Draw a validated local raster image preserving aspect ratio, or a vector motif."""
    pdf.saveState()
    pdf.setFillColor(PAPER_TINT)
    pdf.setStrokeColor(RULE_SOFT)
    pdf.setLineWidth(0.65)
    pdf.roundRect(x, y, width, height, 4, stroke=1, fill=1)
    pdf.restoreState()

    if panel and (panel.image_bytes is not None or panel.image_path):
        image_data = (
            panel.image_bytes
            if panel.image_bytes is not None
            else _read_bounded_local_image(panel.image_path or "")
        )
        try:
            reader = ImageReader(io.BytesIO(image_data))
            img_w, img_h = reader.getSize()
            if img_w > 0 and img_h > 0:
                pad = 6.0
                avail_w = max(10.0, width - 2 * pad)
                avail_h = max(10.0, height - 2 * pad)
                scale = min(avail_w / img_w, avail_h / img_h)
                draw_w = img_w * scale
                draw_h = img_h * scale
                draw_x = x + (width - draw_w) / 2.0
                draw_y = y + (height - draw_h) / 2.0
                pdf.drawImage(
                    reader,
                    draw_x,
                    draw_y,
                    width=draw_w,
                    height=draw_h,
                    preserveAspectRatio=True,
                    mask="auto",
                )
                return
        except Exception:
            pass

    motif = panel.motif if panel else fallback_motif
    _draw_ink_motif(
        pdf,
        motif,
        cx=x + width / 2.0,
        cy=y + height / 2.0,
        radius=min(width, height) * 0.38,
    )


def _draw_single_panel(
    pdf: canvas.Canvas,
    spec: ZineSpec,
    page_no: int,
    font_body: str,
    font_bold: str,
) -> None:
    """Draw one Zine panel in local coordinates [0..COL_WIDTH] x [0..ROW_HEIGHT]."""
    margin = 14.0
    inner_x = margin
    inner_y = margin
    inner_w = COL_WIDTH - 2 * margin
    inner_h = ROW_HEIGHT - 2 * margin
    panel = spec.panels.get(page_no)

    # Delicate inner editorial frame
    pdf.saveState()
    pdf.setStrokeColor(RULE_SOFT)
    pdf.setLineWidth(0.55)
    pdf.rect(inner_x, inner_y, inner_w, inner_h, stroke=1, fill=0)
    pdf.restoreState()

    pad = 10.0
    content_x = inner_x + pad
    content_w = inner_w - 2 * pad
    top_y = inner_y + inner_h - pad
    bottom_y = inner_y + pad

    if page_no == 1:
        # Front Cover (P1)
        kicker = spec.issue_label
        if spec.week_range:
            kicker = f"{kicker} \u00b7 {spec.week_range}"
        _draw_wrapped_paragraph(
            pdf,
            kicker,
            content_x,
            top_y,
            content_w,
            24,
            font_body,
            7.2,
            9.5,
            INK_MUTED,
            alignment=1,
        )
        cover_title = panel.title if (panel and panel.title) else spec.title
        _draw_wrapped_paragraph(
            pdf,
            cover_title,
            content_x,
            top_y - 24,
            content_w,
            40,
            font_bold,
            14.5,
            17.5,
            INK_DARK,
            alignment=1,
        )
        _draw_panel_image_or_motif(
            pdf,
            panel,
            "teacup",
            content_x + 4,
            bottom_y + 52,
            content_w - 8,
            132,
        )
        cover_caption = (
            panel.caption
            if (panel and panel.caption)
            else "Folded from one sheet of A4 paper."
        )
        _draw_wrapped_paragraph(
            pdf,
            cover_caption,
            content_x,
            bottom_y + 44,
            content_w,
            28,
            font_body,
            7.8,
            10.5,
            INK_MUTED,
            alignment=1,
        )
        pdf.setFont(font_body, 6.8)
        pdf.setFillColor(INK_LIGHT)
        pdf.drawCentredString(COL_WIDTH / 2.0, bottom_y + 2, "LingerX \u00b7 Sunday Zine \u00b7 P1")
        return

    if page_no == 8:
        # Back Cover (P8)
        pdf.setFont(font_body, 7.2)
        pdf.setFillColor(INK_MUTED)
        pdf.drawString(content_x, top_y - 8, "COLOPHON")
        pdf.drawRightString(content_x + content_w, top_y - 8, "08")
        pdf.saveState()
        pdf.setStrokeColor(RULE_SOFT)
        pdf.setLineWidth(0.5)
        pdf.line(content_x, top_y - 14, content_x + content_w, top_y - 14)
        pdf.restoreState()

        back_title = panel.title if (panel and panel.title) else spec.title
        _draw_wrapped_paragraph(
            pdf,
            back_title,
            content_x,
            top_y - 24,
            content_w,
            28,
            font_bold,
            11.0,
            13.5,
            INK_DARK,
        )
        _draw_panel_image_or_motif(
            pdf,
            panel,
            "book",
            content_x + 18,
            bottom_y + 92,
            content_w - 36,
            82,
        )
        back_text = panel.caption if (panel and panel.caption) else spec.colophon
        _draw_wrapped_paragraph(
            pdf,
            back_text,
            content_x,
            bottom_y + 80,
            content_w,
            52,
            font_body,
            8.0,
            11.0,
            INK_MUTED,
        )
        pdf.setFont(font_body, 6.8)
        pdf.setFillColor(INK_LIGHT)
        pdf.drawString(content_x, bottom_y + 14, "Local-first \u00b7 Zero cloud upload")
        pdf.drawString(content_x, bottom_y + 3, "Fold guide on sheet 2")
        return

    # Interior Panels (P2 - P7)
    pdf.setFont(font_body, 7.2)
    pdf.setFillColor(INK_MUTED)
    header_left = panel.date if (panel and panel.date) else f"Moment {page_no - 1}"
    pdf.drawString(content_x, top_y - 8, header_left)
    pdf.drawRightString(content_x + content_w, top_y - 8, f"{page_no:02d}")
    pdf.saveState()
    pdf.setStrokeColor(RULE_SOFT)
    pdf.setLineWidth(0.5)
    pdf.line(content_x, top_y - 14, content_x + content_w, top_y - 14)
    pdf.restoreState()

    has_moment = panel is not None and bool(
        panel.title or panel.caption or panel.image_path or panel.image_bytes
    )
    if has_moment and panel is not None:
        _draw_panel_image_or_motif(
            pdf,
            panel,
            MOTIF_ORDER[(page_no - 1) % len(MOTIF_ORDER)],
            content_x,
            top_y - 134,
            content_w,
            112,
        )
        title_text = panel.title or "Quiet moment"
        _draw_wrapped_paragraph(
            pdf,
            title_text,
            content_x,
            top_y - 142,
            content_w,
            26,
            font_bold,
            10.0,
            12.5,
            INK_DARK,
        )
        _draw_wrapped_paragraph(
            pdf,
            panel.caption,
            content_x,
            top_y - 170,
            content_w,
            78,
            font_body,
            8.2,
            11.2,
            INK_MUTED,
        )
    else:
        # Quiet blank margin with faint notebook dots (zero missed-day guilt)
        pdf.saveState()
        pdf.setFillColor(RULE_SOFT)
        dot_x = content_x + 6
        while dot_x <= content_x + content_w - 6:
            dot_y = bottom_y + 28
            while dot_y <= top_y - 34:
                pdf.circle(dot_x, dot_y, 0.7, stroke=0, fill=1)
                dot_y += 14
            dot_x += 14
        pdf.restoreState()
        pdf.setFont(font_body, 7.5)
        pdf.setFillColor(INK_LIGHT)
        pdf.drawCentredString(COL_WIDTH / 2.0, bottom_y + 8, "Quiet margin for pen notes")


def _draw_scissors_mark(pdf: canvas.Canvas, cx: float, cy: float) -> None:
    """Draw a minimal monochrome scissors icon centered on the center slit."""
    pdf.saveState()
    pdf.setStrokeColor(INK_DARK)
    pdf.setFillColor(colors.white)
    pdf.setLineWidth(0.95)
    # Small white halo so icon stays legible over dashed line
    pdf.circle(cx, cy, 8.5, stroke=0, fill=1)
    # Two finger rings
    pdf.circle(cx - 4.2, cy + 3.0, 2.2, stroke=1, fill=0)
    pdf.circle(cx - 4.2, cy - 3.0, 2.2, stroke=1, fill=0)
    # Crossed blades
    pdf.line(cx - 2.2, cy + 2.0, cx + 6.2, cy - 2.6)
    pdf.line(cx - 2.2, cy - 2.0, cx + 6.2, cy + 2.6)
    pdf.restoreState()


def _draw_imposition_guides(pdf: canvas.Canvas, font_body: str) -> None:
    """Draw fold guides and the center-slit cut line on Page 1."""
    pdf.saveState()
    # Vertical column fold creases
    pdf.setStrokeColor(RULE_SOFT)
    pdf.setLineWidth(0.55)
    pdf.setDash(2, 4)
    for col in (1, 2, 3):
        x = col * COL_WIDTH
        pdf.line(x, 6, x, PAGE_HEIGHT - 6)

    # Outer horizontal fold segments (NOT cut)
    pdf.line(6, ROW_HEIGHT, COL_WIDTH - 4, ROW_HEIGHT)
    pdf.line(3 * COL_WIDTH + 4, ROW_HEIGHT, PAGE_WIDTH - 6, ROW_HEIGHT)

    # Inner center cut slit strictly from col 1 to col 3 (210.47 pt .. 631.42 pt)
    pdf.setStrokeColor(INK_DARK)
    pdf.setLineWidth(1.15)
    pdf.setDash(6, 4)
    pdf.line(COL_WIDTH, ROW_HEIGHT, 3 * COL_WIDTH, ROW_HEIGHT)
    pdf.setDash()

    # Slit endpoint stops
    for stop_x in (COL_WIDTH, 3 * COL_WIDTH):
        pdf.line(stop_x, ROW_HEIGHT - 5, stop_x, ROW_HEIGHT + 5)

    _draw_scissors_mark(pdf, PAGE_WIDTH / 2.0, ROW_HEIGHT)

    # Micro cut instruction beside scissors
    pdf.setFont(font_body, 6.5)
    pdf.setFillColor(INK_MUTED)
    pdf.drawCentredString(PAGE_WIDTH / 2.0, ROW_HEIGHT + 11, "CUT SLIT ONLY")
    pdf.restoreState()


def _draw_folding_diagram(
    pdf: canvas.Canvas,
    step: int,
    box_x: float,
    box_y: float,
    box_w: float,
    box_h: float,
) -> None:
    """Draw one minimal geometric line-art diagram for the 4-step fold guide."""
    pdf.saveState()
    pdf.setStrokeColor(INK_DARK)
    pdf.setFillColor(PAPER_TINT)
    pdf.setLineWidth(1.1)
    pdf.setLineJoin(1)

    cx = box_x + box_w / 2.0
    cy = box_y + box_h / 2.0
    sw = min(box_w * 0.62, 160.0)
    sh = sw * 0.62
    sx = cx - sw / 2.0
    sy = cy - sh / 2.0

    if step == 1:
        # Fold lengthwise in half
        pdf.rect(sx, sy, sw, sh, stroke=1, fill=1)
        pdf.saveState()
        pdf.setDash(4, 3)
        pdf.setStrokeColor(INK_MUTED)
        pdf.line(sx, cy, sx + sw, cy)
        pdf.restoreState()
        # Curved arrow showing top folding down behind bottom
        arc = pdf.beginPath()
        arc.moveTo(cx, sy + sh + 12)
        arc.curveTo(cx + 22, sy + sh + 6, cx + 22, sy - 6, cx, sy - 12)
        pdf.drawPath(arc, stroke=1, fill=0)
        pdf.line(cx, sy - 12, cx + 6, sy - 8)
        pdf.line(cx, sy - 12, cx + 5, sy - 16)
    elif step == 2:
        # Fold into 4 accordion columns
        pdf.rect(sx, sy, sw, sh, stroke=1, fill=1)
        pdf.saveState()
        pdf.setDash(3, 3)
        pdf.setStrokeColor(INK_MUTED)
        pdf.line(sx, cy, sx + sw, cy)
        for i in (1, 2, 3):
            vx = sx + (sw / 4.0) * i
            pdf.line(vx, sy, vx, sy + sh)
        pdf.restoreState()
        # Four tiny column numbers
        pdf.setFont("Helvetica", 7)
        pdf.setFillColor(INK_MUTED)
        for i in range(4):
            pdf.drawCentredString(sx + (sw / 4.0) * (i + 0.5), sy - 12, str(i + 1))
    elif step == 3:
        # Fold widthwise and cut center slit ONLY
        half_w = sw * 0.52
        hx = cx - half_w / 2.0
        pdf.rect(hx, sy, half_w, sh, stroke=1, fill=1)
        # Spine on left edge
        pdf.setLineWidth(1.8)
        pdf.line(hx, sy, hx, sy + sh)
        pdf.setLineWidth(1.1)
        # Cut slit halfway from folded left spine to midpoint
        pdf.saveState()
        pdf.setDash(4, 3)
        pdf.setLineWidth(1.4)
        pdf.line(hx, cy, hx + half_w * 0.5, cy)
        pdf.restoreState()
        pdf.line(hx + half_w * 0.5, cy - 6, hx + half_w * 0.5, cy + 6)
        _draw_scissors_mark(pdf, hx + half_w * 0.25, cy)
    else:
        # Step 4: Push ends inward -> diamond opens -> collapse into pocket booklet
        # Left mini diamond cross-section
        dx = cx - 44
        dy = cy
        diamond = pdf.beginPath()
        diamond.moveTo(dx - 28, dy)
        diamond.lineTo(dx - 10, dy)
        diamond.lineTo(dx, dy + 16)
        diamond.lineTo(dx + 10, dy)
        diamond.lineTo(dx + 28, dy)
        diamond.moveTo(dx - 10, dy)
        diamond.lineTo(dx, dy - 16)
        diamond.lineTo(dx + 10, dy)
        pdf.drawPath(diamond, stroke=1, fill=0)
        # Right finished 8-page booklet
        bx = cx + 18
        by = cy - 28
        bw = 44
        bh = 56
        pdf.rect(bx + 4, by + 3, bw, bh, stroke=1, fill=0)
        pdf.rect(bx, by, bw, bh, stroke=1, fill=1)
        pdf.line(bx + 8, by + bh - 14, bx + bw - 8, by + bh - 14)
        pdf.line(bx + 8, by + bh - 22, bx + bw - 14, by + bh - 22)
        pdf.setFont("Helvetica-Bold", 8)
        pdf.setFillColor(INK_DARK)
        pdf.drawCentredString(bx + bw / 2.0, by + 12, "P1")

    pdf.restoreState()


def _draw_folding_guide_page(
    pdf: canvas.Canvas,
    spec: ZineSpec,
    font_body: str,
    font_bold: str,
) -> None:
    """Render Page 2: 4-step minimal line-art folding guide on A4 Landscape."""
    margin_x = 38.0
    margin_y = 32.0

    pdf.setFont(font_bold, 15.0)
    pdf.setFillColor(INK_DARK)
    pdf.drawString(margin_x, PAGE_HEIGHT - margin_y - 14, "How to Fold Your Sunday Zine")
    subtitle = (
        f"{spec.title} \u00b7 Print sheet 1 on A4 landscape at 100% scale "
        "(no double-sided printing required)."
    )
    _draw_wrapped_paragraph(
        pdf,
        subtitle,
        margin_x,
        PAGE_HEIGHT - margin_y - 20,
        PAGE_WIDTH - 2 * margin_x,
        16,
        font_body,
        9.0,
        11.0,
        INK_MUTED,
    )

    pdf.saveState()
    pdf.setStrokeColor(RULE_SOFT)
    pdf.setLineWidth(0.75)
    pdf.line(margin_x, PAGE_HEIGHT - margin_y - 40, PAGE_WIDTH - margin_x, PAGE_HEIGHT - margin_y - 40)
    pdf.restoreState()

    steps = (
        (
            1,
            "01 \u00b7 Fold lengthwise",
            "Fold sheet 1 in half along the long horizontal crease with printed panels facing outward, then unfold flat.",
        ),
        (
            2,
            "02 \u00b7 Fold into four columns",
            "Fold the sheet in half widthwise, then fold each half again to crease four equal columns (eight panels).",
        ),
        (
            3,
            "03 \u00b7 Cut only the center slit",
            "Keep the sheet folded in half widthwise and cut strictly along the dashed center slit between the inner two columns.",
        ),
        (
            4,
            "04 \u00b7 Push inward and fold",
            "Refold lengthwise, push both outer ends inward so the slit opens into a diamond, and fold into an 8-page pocket booklet with P1 on front.",
        ),
    )

    grid_top = PAGE_HEIGHT - margin_y - 54
    grid_bottom = margin_y + 18
    gap_x = 22.0
    gap_y = 18.0
    card_w = (PAGE_WIDTH - 2 * margin_x - gap_x) / 2.0
    card_h = (grid_top - grid_bottom - gap_y) / 2.0

    for idx, (step_no, heading, body) in enumerate(steps):
        col = idx % 2
        row = idx // 2
        cx = margin_x + col * (card_w + gap_x)
        cy = grid_top - (row + 1) * card_h - row * gap_y

        pdf.saveState()
        pdf.setStrokeColor(RULE_SOFT)
        pdf.setFillColor(colors.white)
        pdf.setLineWidth(0.8)
        pdf.roundRect(cx, cy, card_w, card_h, 6, stroke=1, fill=1)
        pdf.restoreState()

        _draw_folding_diagram(
            pdf,
            step_no,
            cx + 14,
            cy + 66,
            card_w - 28,
            card_h - 94,
        )
        _draw_wrapped_paragraph(
            pdf,
            heading,
            cx + 16,
            cy + 58,
            card_w - 32,
            18,
            font_bold,
            10.2,
            12.5,
            INK_DARK,
        )
        _draw_wrapped_paragraph(
            pdf,
            body,
            cx + 16,
            cy + 40,
            card_w - 32,
            34,
            font_body,
            8.3,
            11.0,
            INK_MUTED,
        )

    pdf.setFont(font_body, 7.5)
    pdf.setFillColor(INK_LIGHT)
    pdf.drawString(margin_x, margin_y, "LingerX \u00b7 Local-first Sunday Zine \u00b7 Single-sheet A4 origami imposition")
    pdf.drawRightString(PAGE_WIDTH - margin_x, margin_y, "Sheet 2 of 2")


def _write_pdf_atomic_0600(pdf_bytes: bytes, output_path: str) -> None:
    """Write bytes atomically in target directory with strict 0o600 permissions."""
    target_dir = os.path.dirname(output_path) or "."
    tmp_name = f".zine-tmp-{os.getpid()}-{secrets.token_hex(8)}.pdf"
    tmp_path = os.path.join(target_dir, tmp_name)
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(pdf_bytes)
            handle.flush()
            os.fsync(handle.fileno())
        if os.path.islink(output_path):
            raise SecurityError("output path became a symlink before commit")
        os.replace(tmp_path, output_path)
        os.chmod(output_path, 0o600)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise


def render_zine_pdf(
    spec: ZineSpec,
    output_path: str,
    include_folding_guide: bool = True,
) -> dict[str, Any]:
    """Render a ZineSpec to an A4 landscape origami PDF with 0o600 permissions."""
    _require_reportlab()
    validated_output = validate_output_path(output_path)
    font_body, font_bold = register_local_fonts()

    buffer = io.BytesIO()
    pdf = canvas.Canvas(buffer, pagesize=(PAGE_WIDTH, PAGE_HEIGHT))
    pdf.setTitle(spec.title)
    pdf.setAuthor("LingerX Sunday Zine")
    pdf.setSubject("Single-sheet A4 8-page origami zine")

    # Page 1: 4x2 A4 landscape origami imposition
    for col, row, page_no, rotated_180 in PANEL_IMPOSITION:
        origin_x = col * COL_WIDTH
        origin_y = row * ROW_HEIGHT
        pdf.saveState()
        if rotated_180:
            # Rotate 180 deg around the panel's exact center
            pdf.translate(origin_x + COL_WIDTH, origin_y + ROW_HEIGHT)
            pdf.rotate(180)
        else:
            pdf.translate(origin_x, origin_y)
        _draw_single_panel(pdf, spec, page_no, font_body, font_bold)
        pdf.restoreState()

    _draw_imposition_guides(pdf, font_body)
    pdf.showPage()

    page_count = 1
    if include_folding_guide:
        _draw_folding_guide_page(pdf, spec, font_body, font_bold)
        pdf.showPage()
        page_count = 2

    pdf.save()
    _write_pdf_atomic_0600(buffer.getvalue(), validated_output)

    return {
        "output_path": validated_output,
        "page_count": page_count,
        "width_pt": round(PAGE_WIDTH, 2),
        "height_pt": round(PAGE_HEIGHT, 2),
        "font": font_body,
        "mode": oct(os.stat(validated_output).st_mode & 0o777),
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Render a single-sheet A4 landscape 8-page origami Sunday Zine PDF.",
    )
    parser.add_argument(
        "--input",
        required=True,
        help="Path to the validated Zine specification JSON file.",
    )
    parser.add_argument(
        "--output",
        required=True,
        help="Output PDF file path (created with 0600 permissions).",
    )
    parser.add_argument(
        "--asset-root",
        default=None,
        help="Directory confining all local raster images referenced in the JSON spec.",
    )
    parser.add_argument(
        "--include-folding-guide",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Include Page 2 with the 4-step minimal line-art folding guide (default: true).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    try:
        args = parse_args(argv)
        spec = load_zine_spec(args.input, args.asset_root)
        result = render_zine_pdf(
            spec=spec,
            output_path=args.output,
            include_folding_guide=bool(args.include_folding_guide),
        )
        print(json.dumps(result, ensure_ascii=True))
        return 0
    except (
        SecurityError,
        ValueError,
        json.JSONDecodeError,
        OSError,
        RuntimeError,
    ) as exc:
        print(f"render_zine error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
