import { clampBoxRect, type NormalizedBoxRect } from "./media-annotation-model";

export interface PixelRedactionRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Deterministic neutral-charcoal palette for zero-information mosaic tiles.
 * Tile colors depend ONLY on tile coordinates, never on underlying image pixels,
 * so exported pixels inside a redacted region retain 0 bits of original content.
 */
const REDACTION_BASE_FILL = "#18181b";
const REDACTION_MOSAIC_PALETTE = [
  "#18181b",
  "#23252c",
  "#1d2026",
  "#2b2e37",
] as const;

const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/**
 * Critical pixel-rendering PNG chunks retained after stripping EXIF and other
 * ancillary metadata (`eXIf`, `tEXt`, `zTXt`, `iTXt`, `tIME`, `pHYs`, `iCCP`).
 */
const CRITICAL_PNG_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);

/**
 * Converts a normalized redaction box into conservative integer pixel bounds
 * (`floor` top-left, `ceil` bottom-right) clamped to the export canvas so no
 * fractional subpixel edge of the covered area can ever leak through.
 */
export function computePixelRedactionRect(
  box: NormalizedBoxRect,
  canvasWidth: number,
  canvasHeight: number,
): PixelRedactionRect {
  const safeW = Math.max(1, Math.round(canvasWidth));
  const safeH = Math.max(1, Math.round(canvasHeight));
  const clamped = clampBoxRect(box);
  const left = Math.max(
    0,
    Math.min(safeW - 1, Math.floor(clamped.x * safeW + 1e-9)),
  );
  const top = Math.max(
    0,
    Math.min(safeH - 1, Math.floor(clamped.y * safeH + 1e-9)),
  );
  const right = Math.max(
    left + 1,
    Math.min(safeW, Math.ceil((clamped.x + clamped.width) * safeW - 1e-9)),
  );
  const bottom = Math.max(
    top + 1,
    Math.min(safeH, Math.ceil((clamped.y + clamped.height) * safeH - 1e-9)),
  );
  return {
    height: bottom - top,
    width: right - left,
    x: left,
    y: top,
  };
}

/**
 * Irreversibly burns an opaque, zero-information mosaic mask into the offscreen
 * export canvas. First overwrites the entire pixel region with a solid opaque
 * fill (`source-over`, `globalAlpha = 1`), then paints deterministic mosaic
 * blocks strictly inside the clipped rectangle without sampling source pixels.
 */
export function burnIrreversibleMosaicMask(
  ctx: CanvasRenderingContext2D,
  rect: PixelRedactionRect,
  canvasWidth: number,
  canvasHeight: number,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;

  const blockSize = Math.max(
    8,
    Math.min(20, Math.round(Math.min(canvasWidth, canvasHeight) * 0.014)),
  );

  ctx.save();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.width, rect.height);
  ctx.clip();

  // Solid opaque wipe guarantees zero residual original pixel data.
  ctx.fillStyle = REDACTION_BASE_FILL;
  ctx.fillRect(rect.x, rect.y, rect.width, rect.height);

  // Deterministic zero-entropy tile grid for immediate visual clarity.
  for (let row = 0; row * blockSize < rect.height; row += 1) {
    const ty = rect.y + row * blockSize;
    const th = Math.min(blockSize, rect.y + rect.height - ty);
    for (let col = 0; col * blockSize < rect.width; col += 1) {
      const tx = rect.x + col * blockSize;
      const tw = Math.min(blockSize, rect.x + rect.width - tx);
      const shadeIndex = (col * 7 + row * 13 + (col ^ row)) & 3;
      ctx.fillStyle = REDACTION_MOSAIC_PALETTE[shadeIndex]!;
      ctx.fillRect(tx, ty, tw, th);
    }
  }
  ctx.restore();
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.byteLength) return false;
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function readAsciiChunkType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

/**
 * Lists all PNG chunk types present in a byte buffer, or an empty array when
 * the bytes are not a well-formed PNG stream.
 */
export function inspectPngChunkTypes(bytes: Uint8Array): string[] {
  if (!hasPngSignature(bytes)) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const types: string[] = [];
  let offset = PNG_SIGNATURE.byteLength;
  while (offset + 12 <= bytes.byteLength) {
    const dataLength = view.getUint32(offset, false);
    const totalChunkBytes = 12 + dataLength;
    if (offset + totalChunkBytes > bytes.byteLength) {
      return [];
    }
    const chunkType = readAsciiChunkType(bytes, offset + 4);
    types.push(chunkType);
    offset += totalChunkBytes;
    if (chunkType === "IEND") break;
  }
  return types;
}

/**
 * Strips EXIF and all other ancillary metadata chunks (`eXIf`, `tEXt`, `zTXt`,
 * `iTXt`, `tIME`, `pHYs`, `iCCP`, etc.) from a PNG byte buffer, retaining only
 * critical image-rendering chunks (`IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND`).
 * Returns the original bytes untouched only when the input is not a valid PNG.
 */
export function stripPngMetadataChunks(
  bytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (!hasPngSignature(bytes)) return new Uint8Array(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const keptSegments: Uint8Array[] = [PNG_SIGNATURE];
  let totalLength = PNG_SIGNATURE.byteLength;
  let offset = PNG_SIGNATURE.byteLength;
  let sawIend = false;

  while (offset + 12 <= bytes.byteLength) {
    const dataLength = view.getUint32(offset, false);
    const totalChunkBytes = 12 + dataLength;
    if (offset + totalChunkBytes > bytes.byteLength) {
      return new Uint8Array(bytes);
    }
    const chunkType = readAsciiChunkType(bytes, offset + 4);
    if (CRITICAL_PNG_CHUNKS.has(chunkType)) {
      const slice = bytes.subarray(offset, offset + totalChunkBytes);
      keptSegments.push(slice);
      totalLength += slice.byteLength;
    }
    offset += totalChunkBytes;
    if (chunkType === "IEND") {
      sawIend = true;
      break;
    }
  }

  if (!sawIend) return new Uint8Array(bytes);

  const out = new Uint8Array(new ArrayBuffer(totalLength));
  let cursor = 0;
  for (const segment of keptSegments) {
    out.set(segment, cursor);
    cursor += segment.byteLength;
  }
  return out;
}
