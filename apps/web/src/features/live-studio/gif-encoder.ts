/**
 * Zero-dependency pure TypeScript GIF89a LZW encoder.
 * Loaded strictly on demand via dynamic `import()` inside `timelapse-exporter.ts`
 * so zero bytes enter the initial JavaScript bundle.
 */

export interface GifFrameInput {
  /** Frame delay in milliseconds (rounded to GIF centiseconds, min 20ms). */
  readonly delayMs: number;
  /** Tightly packed RGBA pixels (`width * height * 4`). */
  readonly rgba: Uint8ClampedArray;
}

export interface EncodeGifOptions {
  readonly frames: readonly GifFrameInput[];
  readonly height: number;
  /** Number of times to loop (`0` = infinite loop). */
  readonly loopCount?: number;
  readonly width: number;
}

class ByteBuffer {
  private data: Uint8Array;
  private length = 0;

  constructor(initialCapacity = 32_768) {
    this.data = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number) {
    const needed = this.length + extra;
    if (needed <= this.data.length) return;
    let nextCap = this.data.length * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }

  writeByte(value: number) {
    this.ensure(1);
    this.data[this.length++] = value & 0xff;
  }

  writeUint16LE(value: number) {
    this.ensure(2);
    this.data[this.length++] = value & 0xff;
    this.data[this.length++] = (value >>> 8) & 0xff;
  }

  writeBytes(bytes: ArrayLike<number>) {
    this.ensure(bytes.length);
    this.data.set(bytes, this.length);
    this.length += bytes.length;
  }

  writeAscii(text: string) {
    this.ensure(text.length);
    for (let i = 0; i < text.length; i += 1) {
      this.data[this.length++] = text.charCodeAt(i) & 0x7f;
    }
  }

  toUint8Array(): Uint8Array {
    return this.data.slice(0, this.length);
  }
}

/**
 * Builds a 256-color Global Color Table combining:
 * - 216 uniform 6x6x6 RGB cube colors
 * - 24 warm grayscale steps
 * - 16 dominant colors sampled directly from the rendered frames
 */
function buildGlobalPalette(frames: readonly GifFrameInput[]): Uint8Array {
  const palette = new Uint8Array(256 * 3);
  let cursor = 0;

  // 216-color 6x6x6 RGB cube
  const levels = [0, 51, 102, 153, 204, 255];
  for (const r of levels) {
    for (const g of levels) {
      for (const b of levels) {
        palette[cursor++] = r;
        palette[cursor++] = g;
        palette[cursor++] = b;
      }
    }
  }

  // 24 neutral/grayscale steps
  for (let i = 1; i <= 24; i += 1) {
    const v = Math.round((i / 25) * 255);
    palette[cursor++] = v;
    palette[cursor++] = v;
    palette[cursor++] = v;
  }

  // 16 sampled dominant colors from frames (helps Town Light/Dark tones look crisp)
  const counts = new Map<number, number>();
  const sampleFrames =
    frames.length <= 3
      ? frames
      : [
          frames[0]!,
          frames[Math.floor(frames.length / 2)]!,
          frames[frames.length - 1]!,
        ];

  for (const frame of sampleFrames) {
    const rgba = frame.rgba;
    const stride = Math.max(4, Math.floor(rgba.length / (4 * 2_048)) * 4);
    for (let i = 0; i < rgba.length; i += stride) {
      const r = rgba[i]! & 0xf8;
      const g = rgba[i + 1]! & 0xf8;
      const b = rgba[i + 2]! & 0xf8;
      const key = (r << 16) | (g << 8) | b;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  const topColors = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 16)
    .map(
      ([key]) => [(key >>> 16) & 0xff, (key >>> 8) & 0xff, key & 0xff] as const,
    );

  for (let i = 0; i < 16; i += 1) {
    const color = topColors[i] ?? [128, 128, 128];
    palette[cursor++] = color[0];
    palette[cursor++] = color[1];
    palette[cursor++] = color[2];
  }

  return palette;
}

/** Builds an RGB555 -> palette index lookup table for O(1) per-pixel quantization. */
function buildRgb555Lookup(palette: Uint8Array): Uint8Array {
  const lut = new Uint8Array(32_768);
  for (let r5 = 0; r5 < 32; r5 += 1) {
    const r = (r5 << 3) | (r5 >>> 2);
    for (let g5 = 0; g5 < 32; g5 += 1) {
      const g = (g5 << 3) | (g5 >>> 2);
      for (let b5 = 0; b5 < 32; b5 += 1) {
        const b = (b5 << 3) | (b5 >>> 2);
        let bestIdx = 0;
        let bestDist = Number.POSITIVE_INFINITY;
        for (let idx = 0; idx < 256; idx += 1) {
          const dr = r - palette[idx * 3]!;
          const dg = g - palette[idx * 3 + 1]!;
          const db = b - palette[idx * 3 + 2]!;
          const dist = dr * dr + dg * dg + db * db;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = idx;
            if (dist === 0) break;
          }
        }
        lut[(r5 << 10) | (g5 << 5) | b5] = bestIdx;
      }
    }
  }
  return lut;
}

function quantizeFrame(
  rgba: Uint8ClampedArray,
  pixelCount: number,
  lut: Uint8Array,
): Uint8Array {
  const indices = new Uint8Array(pixelCount);
  for (let p = 0; p < pixelCount; p += 1) {
    const off = p * 4;
    const r5 = rgba[off]! >>> 3;
    const g5 = rgba[off + 1]! >>> 3;
    const b5 = rgba[off + 2]! >>> 3;
    indices[p] = lut[(r5 << 10) | (g5 << 5) | b5]!;
  }
  return indices;
}

/** Variable-width GIF LZW encoder (min code size = 8, max table = 4096). */
function writeLzwImageData(out: ByteBuffer, indices: Uint8Array) {
  const minCodeSize = 8;
  const clearCode = 1 << minCodeSize; // 256
  const eoiCode = clearCode + 1; // 257
  const maxTableSize = 4096;

  out.writeByte(minCodeSize);

  // Sub-block staging buffer (max 255 bytes per GIF sub-block)
  const block = new Uint8Array(255);
  let blockLen = 0;
  let bitAcc = 0;
  let bitCount = 0;

  const flushBlock = () => {
    if (blockLen === 0) return;
    out.writeByte(blockLen);
    out.writeBytes(block.subarray(0, blockLen));
    blockLen = 0;
  };

  const emitCode = (code: number, codeSize: number) => {
    bitAcc |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      block[blockLen++] = bitAcc & 0xff;
      bitAcc >>>= 8;
      bitCount -= 8;
      if (blockLen === 255) {
        flushBlock();
      }
    }
  };

  // Open-addressed hash table for (prefix << 8) | suffix -> code
  const HASH_SIZE = 8192;
  const HASH_MASK = HASH_SIZE - 1;
  const hashKeys = new Int32Array(HASH_SIZE).fill(-1);
  const hashValues = new Uint16Array(HASH_SIZE);

  const resetTable = () => {
    hashKeys.fill(-1);
  };

  let codeSize = minCodeSize + 1; // 9
  let nextCode = eoiCode + 1; // 258
  emitCode(clearCode, codeSize);

  if (indices.length > 0) {
    let prefix = indices[0]!;
    for (let i = 1; i < indices.length; i += 1) {
      const k = indices[i]!;
      const key = (prefix << 8) | k;
      let slot = ((key * 2654435761) >>> 19) & HASH_MASK;
      let found = -1;
      while (hashKeys[slot] !== -1) {
        if (hashKeys[slot] === key) {
          found = hashValues[slot]!;
          break;
        }
        slot = (slot + 1) & HASH_MASK;
      }

      if (found !== -1) {
        prefix = found;
      } else {
        emitCode(prefix, codeSize);
        if (nextCode < maxTableSize) {
          hashKeys[slot] = key;
          hashValues[slot] = nextCode;
          nextCode += 1;
          if (nextCode > 1 << codeSize && codeSize < 12) {
            codeSize += 1;
          }
        } else {
          emitCode(clearCode, codeSize);
          resetTable();
          codeSize = minCodeSize + 1;
          nextCode = eoiCode + 1;
        }
        prefix = k;
      }
    }
    emitCode(prefix, codeSize);
  }

  emitCode(eoiCode, codeSize);
  if (bitCount > 0) {
    block[blockLen++] = bitAcc & 0xff;
  }
  flushBlock();
  out.writeByte(0x00); // Block terminator
}

/** Encodes one or more RGBA frames into a compliant animated GIF89a byte stream. */
export function encodeGif89a(options: EncodeGifOptions): Uint8Array {
  const { frames, height, loopCount = 0, width } = options;
  if (width <= 0 || height <= 0) {
    throw new Error("GIF dimensions must be positive integers.");
  }
  if (frames.length === 0) {
    throw new Error("GIF encoding requires at least one frame.");
  }

  const pixelCount = width * height;
  const palette = buildGlobalPalette(frames);
  const lut = buildRgb555Lookup(palette);
  const out = new ByteBuffer(Math.max(32_768, pixelCount * frames.length));

  // Header: GIF89a
  out.writeAscii("GIF89a");

  // Logical Screen Descriptor
  out.writeUint16LE(width);
  out.writeUint16LE(height);
  // Global Color Table Flag (1), Color Resolution (7 -> 8-bit), Sort (0), Size (7 -> 256 colors)
  out.writeByte(0xf7);
  out.writeByte(0x00); // Background color index
  out.writeByte(0x00); // Pixel aspect ratio

  // Global Color Table (256 * 3 = 768 bytes)
  out.writeBytes(palette);

  // Netscape 2.0 Application Extension for looping playback
  out.writeBytes([
    0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32,
    0x2e, 0x30, 0x03, 0x01,
  ]);
  out.writeUint16LE(loopCount);
  out.writeByte(0x00);

  for (const frame of frames) {
    if (frame.rgba.length < pixelCount * 4) {
      throw new Error(
        "GIF frame RGBA buffer is smaller than width * height * 4.",
      );
    }
    const delayCentiseconds = Math.max(2, Math.round(frame.delayMs / 10));

    // Graphic Control Extension
    out.writeByte(0x21);
    out.writeByte(0xf9);
    out.writeByte(0x04);
    out.writeByte(0x00); // Disposal method 0, no transparency
    out.writeUint16LE(delayCentiseconds);
    out.writeByte(0x00); // Transparent color index
    out.writeByte(0x00); // Block terminator

    // Image Descriptor
    out.writeByte(0x2c);
    out.writeUint16LE(0); // Left
    out.writeUint16LE(0); // Top
    out.writeUint16LE(width);
    out.writeUint16LE(height);
    out.writeByte(0x00); // No local color table, not interlaced

    // LZW-compressed pixel indices
    const indices = quantizeFrame(frame.rgba, pixelCount, lut);
    writeLzwImageData(out, indices);
  }

  // GIF Trailer
  out.writeByte(0x3b);
  return out.toUint8Array();
}
