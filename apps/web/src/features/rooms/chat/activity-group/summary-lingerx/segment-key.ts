/**
 * Deterministic, synchronous SHA-256 segment keys for collapsed Room activity
 * groups. Matches TeamHub's `internal/activitysummary.SegmentKey` byte-for-byte
 * so browser cache lookups align with Postgres persistence across reloads.
 *
 * Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
 * ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
 */

export const DEFAULT_ACTIVITY_SUMMARY_SCOPE = "linger";

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
]);

const utf8Encoder = new TextEncoder();

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** Pure synchronous FIPS 180-4 SHA-256 returning 64 lowercase hex characters. */
export function sha256HexUtf8(text: string): string {
  const bytes = utf8Encoder.encode(text);
  const bitLen = bytes.length * 8;
  const totalLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  const hash = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = hash[0]!;
    let b = hash[1]!;
    let c = hash[2]!;
    let d = hash[3]!;
    let e = hash[4]!;
    let f = hash[5]!;
    let g = hash[6]!;
    let h = hash[7]!;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0]! + a) >>> 0;
    hash[1] = (hash[1]! + b) >>> 0;
    hash[2] = (hash[2]! + c) >>> 0;
    hash[3] = (hash[3]! + d) >>> 0;
    hash[4] = (hash[4]! + e) >>> 0;
    hash[5] = (hash[5]! + f) >>> 0;
    hash[6] = (hash[6]! + g) >>> 0;
    hash[7] = (hash[7]! + h) >>> 0;
  }

  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += hash[i]!.toString(16).padStart(8, "0");
  }
  return hex;
}

// Shared cross-tier whitespace set matching Go's `isSegmentWhitespace`
// (ASCII whitespace, Unicode Zs/line/paragraph separators, U+0085 NEL, and
// U+FEFF BOM) so Go and Web never drift on leading/trailing whitespace.
const SEGMENT_WHITESPACE_EDGE_RE =
  /^[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$/gu;

function trimSegmentWhitespace(value: string): string {
  return value.replace(SEGMENT_WHITESPACE_EDGE_RE, "");
}

/**
 * Computes `<scope>:<first 16 hex of SHA-256(scope + ":" + cleanIds.join("|"))>`.
 * Trims whitespace and drops empty IDs; returns "" when no IDs remain.
 */
export function computeActivitySegmentKey(
  ids: readonly string[],
  scope: string = DEFAULT_ACTIVITY_SUMMARY_SCOPE,
): string {
  const cleanScope =
    trimSegmentWhitespace(scope) || DEFAULT_ACTIVITY_SUMMARY_SCOPE;
  const cleanIds: string[] = [];
  for (const raw of ids) {
    const trimmed = trimSegmentWhitespace(raw);
    if (trimmed) cleanIds.push(trimmed);
  }
  if (cleanIds.length === 0) return "";
  const digest = sha256HexUtf8(`${cleanScope}:${cleanIds.join("|")}`);
  return `${cleanScope}:${digest.slice(0, 16)}`;
}

export interface ActivitySignatureInput {
  readonly id: string;
  readonly kind: string;
  readonly status?: string;
}

/** Matches TeamHub's `activitysummary.EntrySignature` digest over entry metadata. */
export function computeActivityEntrySignature(
  entries: readonly ActivitySignatureInput[],
): string {
  const parts: string[] = [];
  for (const entry of entries) {
    const id = trimSegmentWhitespace(entry.id);
    if (!id) continue;
    parts.push(
      `${id}|${trimSegmentWhitespace(entry.kind)}|${trimSegmentWhitespace(entry.status ?? "")}`,
    );
  }
  if (parts.length === 0) return "";
  return sha256HexUtf8(parts.join("\n")).slice(0, 16);
}
