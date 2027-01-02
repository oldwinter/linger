import path from "node:path";
import { deflateSync } from "node:zlib";

import {
  assertNoSymlinkAncestorsSync,
  hasAsciiControlChars,
  hasTraversalSegment,
  readConfinedRegularFileSync,
} from "../confined-file-io.js";
import { combineAbortSignals } from "./document-normalizer-lingerx.js";

const MAX_GATEWAY_DESCRIPTOR_BYTES = 16 * 1024;
const MAX_LOCAL_OCR_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_LOCAL_OCR_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_PDF_IMAGE_DIMENSION = 4096;
const MAX_PDF_IMAGE_PIXELS = 16_000_000;
const DEFAULT_LOCAL_OCR_TIMEOUT_MS = 20_000;

export interface LocalOcrGatewayEndpoint {
  readonly url: string;
  readonly token: string;
}

export type LocalOcrRecognizer = (
  imageBytes: Uint8Array,
  mimeType: string,
) => Promise<string | null>;

let testOverrideRecognizer: LocalOcrRecognizer | undefined;
let testOverrideGatewayFile: string | undefined;

/**
 * Test-only hook to override local OCR recognition or descriptor discovery
 * without mutating `process.env`.
 */
export function setLocalOcrFallbackTestHooks(hooks: {
  readonly recognizer?: LocalOcrRecognizer;
  readonly gatewayFile?: string;
}): void {
  testOverrideRecognizer = hooks.recognizer;
  testOverrideGatewayFile = hooks.gatewayFile;
}

export function resetLocalOcrFallbackTestHooks(): void {
  testOverrideRecognizer = undefined;
  testOverrideGatewayFile = undefined;
}

function isLoopbackGatewayUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]";
  if (!isLoopback || !parsed.port) {
    return undefined;
  }
  return `${parsed.protocol}//${parsed.host}`;
}

export function resolveLocalOcrGateway(
  env: NodeJS.ProcessEnv = process.env,
): LocalOcrGatewayEndpoint | undefined {
  const candidates: string[] = [];
  if (testOverrideGatewayFile) {
    candidates.push(testOverrideGatewayFile);
  } else {
    const explicit = env.TEAMHUB_LOCAL_MEDIA_GATEWAY_FILE?.trim();
    if (
      explicit &&
      !hasAsciiControlChars(explicit) &&
      !hasTraversalSegment(explicit)
    ) {
      candidates.push(explicit);
    }
    const stateDir = env.LINGER_COMPUTER_STATE_DIR?.trim();
    if (
      stateDir &&
      !hasAsciiControlChars(stateDir) &&
      !hasTraversalSegment(stateDir)
    ) {
      candidates.push(
        path.join(path.resolve(stateDir), "local-media", "gateway.json"),
      );
    }
    const omlxDescriptor = env.MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE?.trim();
    if (
      omlxDescriptor &&
      !hasAsciiControlChars(omlxDescriptor) &&
      !hasTraversalSegment(omlxDescriptor)
    ) {
      const resolvedDesc = path.resolve(omlxDescriptor);
      if (
        path.basename(resolvedDesc) === "omlx-runtime.json" &&
        path.basename(path.dirname(resolvedDesc)) === "local-models"
      ) {
        try {
          assertNoSymlinkAncestorsSync(
            path.dirname(resolvedDesc),
            "Local OCR gateway descriptor",
          );
          const derivedStateDir = path.dirname(path.dirname(resolvedDesc));
          candidates.push(
            path.join(derivedStateDir, "local-media", "gateway.json"),
          );
        } catch {
          // Reject symlinked OMLX descriptor parent or ancestors fail-closed.
        }
      }
    }
  }

  for (const descriptorPath of candidates) {
    try {
      const { content: raw } = readConfinedRegularFileSync(descriptorPath, {
        maxBytes: MAX_GATEWAY_DESCRIPTOR_BYTES,
        allowEmpty: false,
        label: "Local OCR gateway descriptor",
      });
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      const rec = parsed as Record<string, unknown>;
      const rawUrl = typeof rec.url === "string" ? rec.url : "";
      const token = typeof rec.token === "string" ? rec.token.trim() : "";
      const safeUrl = isLoopbackGatewayUrl(rawUrl);
      if (safeUrl && token && !hasAsciiControlChars(token)) {
        return { url: safeUrl, token };
      }
    } catch {
      // Optional fallback: silently ignore missing or unreadable descriptor files.
    }
  }
  return undefined;
}

export function isLocalOcrFallbackConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (testOverrideRecognizer) return true;
  return resolveLocalOcrGateway(env) !== undefined;
}

export function detectRasterImageMime(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x2a &&
      bytes[3] === 0x00) ||
      (bytes[0] === 0x4d &&
        bytes[1] === 0x4d &&
        bytes[2] === 0x00 &&
        bytes[3] === 0x2a))
  ) {
    return "image/tiff";
  }
  return undefined;
}

export interface LocalOcrOutcome {
  readonly status: "ok" | "empty" | "unconfigured" | "unavailable";
  readonly text: string | null;
}

async function readBoundedResponseUtf8(
  response: Response,
  maxBytes: number,
): Promise<string | null> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

/**
 * Structured on-device local OCR fallback that distinguishes unconfigured
 * environments from empty recognition results and transient unavailability.
 */
export async function recognizeImageViaLocalOcrDetailed(
  imageBytes: Uint8Array,
  options?: {
    readonly mimeType?: string;
    readonly model?: string;
    readonly timeoutMs?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
  },
): Promise<LocalOcrOutcome> {
  if (options?.signal?.aborted) {
    return { status: "unavailable", text: null };
  }
  if (
    imageBytes.byteLength === 0 ||
    imageBytes.byteLength > MAX_LOCAL_OCR_IMAGE_BYTES
  ) {
    return { status: "unavailable", text: null };
  }
  const mimeType = options?.mimeType ?? detectRasterImageMime(imageBytes);
  if (!mimeType) {
    return { status: "unavailable", text: null };
  }

  if (testOverrideRecognizer) {
    try {
      const text = await testOverrideRecognizer(imageBytes, mimeType);
      if (options?.signal?.aborted) {
        return { status: "unavailable", text: null };
      }
      const trimmed = typeof text === "string" ? text.trim() : "";
      return trimmed.length > 0
        ? { status: "ok", text: trimmed }
        : { status: "empty", text: null };
    } catch {
      return { status: "unavailable", text: null };
    }
  }

  const gateway = resolveLocalOcrGateway(options?.env);
  if (!gateway) {
    return { status: "unconfigured", text: null };
  }

  const timeoutMs = Math.max(
    1,
    options?.timeoutMs ?? DEFAULT_LOCAL_OCR_TIMEOUT_MS,
  );
  try {
    const response = await fetch(`${gateway.url}/v1/local-media/ocr`, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${gateway.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        image_base64: Buffer.from(imageBytes).toString("base64"),
        mime_type: mimeType,
        ...(options?.model ? { model: options.model } : {}),
      }),
      signal: combineAbortSignals(timeoutMs, options?.signal),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: "unavailable", text: null };
    }
    const rawBody = await readBoundedResponseUtf8(
      response,
      MAX_LOCAL_OCR_RESPONSE_BYTES,
    );
    if (rawBody === null || options?.signal?.aborted) {
      return { status: "unavailable", text: null };
    }
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "unavailable", text: null };
    }
    const rawText = (parsed as Record<string, unknown>).text;
    const trimmed = typeof rawText === "string" ? rawText.trim() : "";
    return trimmed.length > 0
      ? { status: "ok", text: trimmed }
      : { status: "empty", text: null };
  } catch {
    return { status: "unavailable", text: null };
  }
}

/**
 * Best-effort on-device local OCR fallback via the co-located Local Computer
 * Daemon loopback gateway (`POST /v1/local-media/ocr`). Never throws: returns
 * `null` whenever local OCR is unavailable, not installed, or times out.
 */
export async function recognizeImageViaLocalOcr(
  imageBytes: Uint8Array,
  options?: {
    readonly mimeType?: string;
    readonly model?: string;
    readonly timeoutMs?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
  },
): Promise<string | null> {
  const outcome = await recognizeImageViaLocalOcrDetailed(imageBytes, options);
  return outcome.text;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(chunkType: Uint8Array, data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < chunkType.length; i++) {
    crc = CRC32_TABLE[(crc ^ chunkType[i]!) & 0xff]! ^ (crc >>> 8);
  }
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBytes.copy(out, 4);
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(typeBytes, data), 8 + data.length);
  return out;
}

/**
 * Encodes raw `pdfjs-dist` image pixels (1-bit grayscale, 8-bit grayscale,
 * RGB 24bpp, or RGBA 32bpp) as a valid PNG buffer for local OCR fallback.
 */
export function encodeRawPixelsAsPng(
  width: number,
  height: number,
  kind: number | undefined,
  data: Uint8Array | Uint8ClampedArray,
): Uint8Array | null {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_PDF_IMAGE_DIMENSION ||
    height > MAX_PDF_IMAGE_DIMENSION ||
    width * height > MAX_PDF_IMAGE_PIXELS
  ) {
    return null;
  }

  // Convert supported pdfjs pixel layouts to RGB (color type 2), RGBA (6), or grayscale (0).
  let colorType: number;
  let bytesPerPixel: number;
  let pixels: Uint8Array;

  if (
    kind === 3 ||
    (kind === undefined && data.length === width * height * 4)
  ) {
    const requiredBytes = width * height * 4;
    if (data.byteLength < requiredBytes) return null;
    colorType = 6; // RGBA
    bytesPerPixel = 4;
    pixels = new Uint8Array(data.buffer, data.byteOffset, requiredBytes);
  } else if (
    kind === 2 ||
    (kind === undefined && data.length === width * height * 3)
  ) {
    const requiredBytes = width * height * 3;
    if (data.byteLength < requiredBytes) return null;
    colorType = 2; // RGB
    bytesPerPixel = 3;
    pixels = new Uint8Array(data.buffer, data.byteOffset, requiredBytes);
  } else if (
    kind !== 1 &&
    data.length === width * height &&
    data.byteLength >= width * height
  ) {
    colorType = 0; // 8-bit Grayscale
    bytesPerPixel = 1;
    pixels = new Uint8Array(data.buffer, data.byteOffset, width * height);
  } else if (kind === 1) {
    // GRAYSCALE_1BPP: packed 1 bit per pixel, row-padded to whole bytes.
    const rowBytes = Math.ceil(width / 8);
    if (data.length < rowBytes * height) {
      return null;
    }
    colorType = 0;
    bytesPerPixel = 1;
    pixels = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byteVal = data[y * rowBytes + (x >> 3)]!;
        const bit = (byteVal >> (7 - (x & 7))) & 1;
        pixels[y * width + x] = bit ? 255 : 0;
      }
    }
  } else {
    return null;
  }

  const stride = width * bytesPerPixel;
  const rawScanlines = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dstOffset = y * (stride + 1);
    rawScanlines[dstOffset] = 0; // PNG filter type 0 (None)
    rawScanlines.set(
      pixels.subarray(y * stride, (y + 1) * stride),
      dstOffset + 1,
    );
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const compressed = deflateSync(rawScanlines);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
