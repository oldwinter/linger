/**
 * Zero-dependency pure TypeScript GIF89a encoder with Median-Cut 255+1
 * adaptive palette quantization, subtle Bayer 2x2 ordered dithering, and
 * dirty-rect transparent delta compression (disposal method 1).
 *
 * Loaded strictly on demand via dynamic `import()` and Web Worker so zero bytes
 * enter the initial JavaScript bundle.
 */

export const MAX_GIF_FRAMES = 180;
export const MAX_GIF_DIMENSION = 640;

const TRANSPARENT_INDEX = 255;
const PALETTE_COLOR_SLOTS = 255;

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
  readonly onProgress?: (fraction: number) => void;
  readonly width: number;
}

class ByteBuffer {
  private data: Uint8Array;
  private length = 0;

  constructor(initialCapacity = 65_536) {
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

interface ColorBin {
  readonly b: number;
  readonly count: number;
  readonly g: number;
  readonly r: number;
}

interface MedianCutBox {
  readonly bins: ColorBin[];
  readonly bMax: number;
  readonly bMin: number;
  readonly gMax: number;
  readonly gMin: number;
  readonly rMax: number;
  readonly rMin: number;
  readonly score: number;
  readonly totalCount: number;
}

function createBox(bins: ColorBin[]): MedianCutBox {
  let rMin = 255;
  let rMax = 0;
  let gMin = 255;
  let gMax = 0;
  let bMin = 255;
  let bMax = 0;
  let totalCount = 0;

  for (const bin of bins) {
    if (bin.r < rMin) rMin = bin.r;
    if (bin.r > rMax) rMax = bin.r;
    if (bin.g < gMin) gMin = bin.g;
    if (bin.g > gMax) gMax = bin.g;
    if (bin.b < bMin) bMin = bin.b;
    if (bin.b > bMax) bMax = bin.b;
    totalCount += bin.count;
  }

  // Perceptually weighted box span prioritizes smooth gradients in warm/dawn hues.
  const rSpan = (rMax - rMin) * 0.92;
  const gSpan = (gMax - gMin) * 1.12;
  const bSpan = (bMax - bMin) * 0.86;
  const maxSpan = Math.max(rSpan, gSpan, bSpan);
  const score =
    bins.length <= 1 ? 0 : maxSpan * Math.pow(Math.max(1, totalCount), 0.35);

  return {
    bins,
    bMax,
    bMin,
    gMax,
    gMin,
    rMax,
    rMin,
    score,
    totalCount,
  };
}

/**
 * Builds a 256-entry Global Color Table where indices 0..254 are derived via
 * Median-Cut quantization over keyframes spanning Act 1, Act 2, and Act 3,
 * and index 255 is reserved for frame-diff transparency.
 */
export function buildAdaptivePalette(
  frames: readonly GifFrameInput[],
): Uint8Array {
  const palette = new Uint8Array(256 * 3);
  const hist = new Uint32Array(32_768);

  // Sample up to 10 evenly spaced keyframes across the full 10-second arc so
  // deep midnight (#121726), warm wood (#4B3E34), animal portraits, and dawn
  // golden beams (#F5B84C) all receive dedicated adaptive palette slots.
  const sampleCount = Math.min(frames.length, 10);
  const sampleIndices = new Set<number>();
  for (let s = 0; s < sampleCount; s += 1) {
    const idx =
      sampleCount <= 1
        ? 0
        : Math.round((s / (sampleCount - 1)) * (frames.length - 1));
    sampleIndices.add(idx);
  }

  for (const frameIdx of sampleIndices) {
    const rgba = frames[frameIdx]!.rgba;
    // Sample every 2nd pixel (step 8 bytes) for fast, high-coverage histogramming.
    const step = rgba.length > 48_000 ? 8 : 4;
    for (let i = 0; i < rgba.length; i += step) {
      const r5 = rgba[i]! >>> 3;
      const g5 = rgba[i + 1]! >>> 3;
      const b5 = rgba[i + 2]! >>> 3;
      const bucket = (r5 << 10) | (g5 << 5) | b5;
      hist[bucket] = (hist[bucket] ?? 0) + 1;
    }
  }

  const bins: ColorBin[] = [];
  for (let key = 0; key < 32_768; key += 1) {
    const count = hist[key]!;
    if (count === 0) continue;
    const r5 = (key >>> 10) & 31;
    const g5 = (key >>> 5) & 31;
    const b5 = key & 31;
    bins.push({
      b: (b5 << 3) | (b5 >>> 2),
      count,
      g: (g5 << 3) | (g5 >>> 2),
      r: (r5 << 3) | (r5 >>> 2),
    });
  }

  if (bins.length === 0) {
    return palette;
  }

  const boxes: MedianCutBox[] = [createBox(bins)];
  while (boxes.length < PALETTE_COLOR_SLOTS) {
    let bestIndex = -1;
    let bestScore = 0;
    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i]!;
      if (box.score > bestScore && box.bins.length > 1) {
        bestScore = box.score;
        bestIndex = i;
      }
    }
    if (bestIndex === -1) break;

    const target = boxes[bestIndex]!;
    const rRange = (target.rMax - target.rMin) * 0.92;
    const gRange = (target.gMax - target.gMin) * 1.12;
    const bRange = (target.bMax - target.bMin) * 0.86;

    const sorted = [...target.bins];
    if (gRange >= rRange && gRange >= bRange) {
      sorted.sort((a, b) => a.g - b.g);
    } else if (rRange >= bRange) {
      sorted.sort((a, b) => a.r - b.r);
    } else {
      sorted.sort((a, b) => a.b - b.b);
    }

    const halfWeight = target.totalCount / 2;
    let acc = 0;
    let splitAt = 1;
    for (let i = 0; i < sorted.length - 1; i += 1) {
      acc += sorted[i]!.count;
      splitAt = i + 1;
      if (acc >= halfWeight) break;
    }

    boxes.splice(
      bestIndex,
      1,
      createBox(sorted.slice(0, splitAt)),
      createBox(sorted.slice(splitAt)),
    );
  }

  for (let i = 0; i < boxes.length && i < PALETTE_COLOR_SLOTS; i += 1) {
    const box = boxes[i]!;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    for (const bin of box.bins) {
      rSum += bin.r * bin.count;
      gSum += bin.g * bin.count;
      bSum += bin.b * bin.count;
    }
    const denom = Math.max(1, box.totalCount);
    palette[i * 3] = Math.round(rSum / denom);
    palette[i * 3 + 1] = Math.round(gSum / denom);
    palette[i * 3 + 2] = Math.round(bSum / denom);
  }

  // Reserve index 255 for transparent delta pixels.
  palette[TRANSPARENT_INDEX * 3] = 0;
  palette[TRANSPARENT_INDEX * 3 + 1] = 0;
  palette[TRANSPARENT_INDEX * 3 + 2] = 0;

  return palette;
}

/** Builds an RGB555 -> palette index (0..254) lookup table with perceptual distance. */
function buildRgb555Lookup(
  palette: Uint8Array,
  activeColorCount: number,
): Uint8Array {
  const lut = new Uint8Array(32_768);
  const limit = Math.max(1, Math.min(PALETTE_COLOR_SLOTS, activeColorCount));
  for (let r5 = 0; r5 < 32; r5 += 1) {
    const r = (r5 << 3) | (r5 >>> 2);
    for (let g5 = 0; g5 < 32; g5 += 1) {
      const g = (g5 << 3) | (g5 >>> 2);
      for (let b5 = 0; b5 < 32; b5 += 1) {
        const b = (b5 << 3) | (b5 >>> 2);
        let bestIdx = 0;
        let bestDist = Number.POSITIVE_INFINITY;
        for (let idx = 0; idx < limit; idx += 1) {
          const dr = r - palette[idx * 3]!;
          const dg = g - palette[idx * 3 + 1]!;
          const db = b - palette[idx * 3 + 2]!;
          // Redmean-inspired perceptual weighting for smoother warm dawn skies.
          const dist = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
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

// Gentle 2x2 ordered Bayer matrix (scaled to +/-4) smooths night/dawn gradients
// without creating high-entropy dithering noise that bloats LZW streams.
const BAYER_2X2 = [-4, 4, 2, -2] as const;

function quantizeFrameWithDither(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  lut: Uint8Array,
): Uint8Array {
  const pixelCount = width * height;
  const indices = new Uint8Array(pixelCount);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    const bayerRow = (y & 1) << 1;
    for (let x = 0; x < width; x += 1) {
      const p = rowOff + x;
      const offset = p << 2;
      const d = BAYER_2X2[bayerRow | (x & 1)]!;
      const r = Math.max(0, Math.min(255, rgba[offset]! + d));
      const g = Math.max(0, Math.min(255, rgba[offset + 1]! + d));
      const b = Math.max(0, Math.min(255, rgba[offset + 2]! + d));
      indices[p] = lut[((r >>> 3) << 10) | ((g >>> 3) << 5) | (b >>> 3)]!;
    }
  }
  return indices;
}

function writeLzwImageData(out: ByteBuffer, indices: Uint8Array) {
  const minCodeSize = 8;
  const clearCode = 1 << minCodeSize; // 256
  const eoiCode = clearCode + 1; // 257
  const maxTableSize = 4096;

  out.writeByte(minCodeSize);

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
  out.writeByte(0x00);
}

/** Encodes one or more RGBA frames into a compliant animated GIF89a byte stream. */
export function encodeGif89a(options: EncodeGifOptions): Uint8Array {
  const { frames, height, loopCount = 0, onProgress, width } = options;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_GIF_DIMENSION ||
    height > MAX_GIF_DIMENSION
  ) {
    throw new Error(
      `GIF dimensions must be positive integers <= ${MAX_GIF_DIMENSION}.`,
    );
  }
  if (frames.length === 0) {
    throw new Error("GIF encoding requires at least one frame.");
  }
  if (frames.length > MAX_GIF_FRAMES) {
    throw new Error(`GIF frame count exceeds limit of ${MAX_GIF_FRAMES}.`);
  }

  const pixelCount = width * height;
  const palette = buildAdaptivePalette(frames);
  onProgress?.(0.12);

  const lut = buildRgb555Lookup(palette, PALETTE_COLOR_SLOTS);
  onProgress?.(0.2);

  const out = new ByteBuffer(Math.max(65_536, Math.round(pixelCount * 1.5)));

  // Header: GIF89a
  out.writeAscii("GIF89a");

  // Logical Screen Descriptor
  out.writeUint16LE(width);
  out.writeUint16LE(height);
  out.writeByte(0xf7); // GCT=1, colorRes=7, sort=0, size=7 (256 colors)
  out.writeByte(0x00);
  out.writeByte(0x00);

  // Global Color Table (768 bytes)
  out.writeBytes(palette);

  // Netscape 2.0 Application Extension for looping playback
  out.writeBytes([
    0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32,
    0x2e, 0x30, 0x03, 0x01,
  ]);
  out.writeUint16LE(loopCount);
  out.writeByte(0x00);

  let prevCanvas: Uint8Array | null = null;

  for (let frameIdx = 0; frameIdx < frames.length; frameIdx += 1) {
    const frame = frames[frameIdx]!;
    if (frame.rgba.length < pixelCount * 4) {
      throw new Error(
        "GIF frame RGBA buffer is smaller than width * height * 4.",
      );
    }
    const delayCentiseconds = Math.max(2, Math.round(frame.delayMs / 10));
    const current = quantizeFrameWithDither(frame.rgba, width, height, lut);

    let left = 0;
    let top = 0;
    let subW = width;
    let subH = height;
    let useTransparency = false;
    let subIndices: Uint8Array = current;

    if (prevCanvas) {
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;

      for (let y = 0; y < height; y += 1) {
        const rowOff = y * width;
        for (let x = 0; x < width; x += 1) {
          const idx = rowOff + x;
          if (current[idx] !== prevCanvas[idx]) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      useTransparency = true;
      if (maxX < minX || maxY < minY) {
        // Identical frame: emit a 1x1 transparent patch to preserve timing cleanly.
        left = 0;
        top = 0;
        subW = 1;
        subH = 1;
        subIndices = new Uint8Array([TRANSPARENT_INDEX]);
      } else {
        left = minX;
        top = minY;
        subW = maxX - minX + 1;
        subH = maxY - minY + 1;
        subIndices = new Uint8Array(subW * subH);
        let cursor = 0;
        for (let y = minY; y <= maxY; y += 1) {
          const rowOff = y * width;
          for (let x = minX; x <= maxX; x += 1) {
            const p = rowOff + x;
            const nextVal = current[p]!;
            subIndices[cursor++] =
              nextVal === prevCanvas[p] ? TRANSPARENT_INDEX : nextVal;
          }
        }
      }
    }

    // Graphic Control Extension: disposal method 1 (do not dispose) + optional transparent index 255
    out.writeByte(0x21);
    out.writeByte(0xf9);
    out.writeByte(0x04);
    out.writeByte(useTransparency ? 0x05 : 0x04);
    out.writeUint16LE(delayCentiseconds);
    out.writeByte(useTransparency ? TRANSPARENT_INDEX : 0x00);
    out.writeByte(0x00);

    // Image Descriptor
    out.writeByte(0x2c);
    out.writeUint16LE(left);
    out.writeUint16LE(top);
    out.writeUint16LE(subW);
    out.writeUint16LE(subH);
    out.writeByte(0x00);

    writeLzwImageData(out, subIndices);
    prevCanvas = current;

    onProgress?.(0.2 + ((frameIdx + 1) / frames.length) * 0.8);
  }

  out.writeByte(0x3b);
  return out.toUint8Array();
}
