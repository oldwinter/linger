#!/usr/bin/env node
/**
 * C9-2 Repeatable Local Multimodal Gateway 24 GiB Soak & Recovery Harness.
 *
 * Exercises available local Unified Gateway endpoints in mixed rotation:
 *   1. POST /v1/chat/completions (streaming SSE + intentional mid-stream cancel)
 *   2. POST /v1/embeddings
 *   3. POST /v1/audio/transcriptions (multipart upload, JSON response)
 *   4. POST /v1/audio/speech (WAVE)
 *   5. POST /v1/ocr when advertised (multipart/form-data + json base64 + raw image/*)
 *
 * Honesty contract (zero false-green ledgers):
 *   - Every gate reports a tri-state status: "pass" | "fail" | "unmeasured".
 *   - Overall verdict is "PASS" ONLY when every gate is "pass" (0 fail, 0 unmeasured).
 *   - Mock recovery requires observed SIGKILL and epoch fencing. The exit-137
 *     fallback leaves recovery unmeasured. Neither mode establishes OOM counts.
 *   - In --mode live, optional --target-pid measures real daemon/worker process-tree
 *     RSS and optional --corpus-dir measures real OCR CER & ASR WER; any gate without
 *     real observation inputs is explicitly marked "unmeasured" (never fake 0.0000 or PASS).
 *
 * Exit codes:
 *   0 = PASS (all 8 gates measured and passed)
 *   1 = FAIL (one or more measured gates failed)
 *   2 = INCOMPLETE_UNMEASURED (0 failures, but one or more gates unmeasured)
 */

import { execFileSync, spawn } from "node:child_process";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const MAX_CORPUS_MANIFEST_BYTES = 1 * MIB;
const MAX_OCR_CORPUS_IMAGE_BYTES = 12 * MIB;
const MAX_ASR_CORPUS_AUDIO_BYTES = 25 * MIB;
const MAX_RETAINED_CORPUS_BYTES = 64 * MIB;

export const C9_2_SOAK_THRESHOLDS = Object.freeze({
  host24GiBCeilingBytes: 24 * GIB,
  maxPeakRssGiB: 15.5,
  maxOomEvents: 0,
  maxSigkillRecoveryAttempts: 3,
  maxOrphanProcesses: 0,
  maxColdStartMsBeforeExclusiveDemote: 30_000,
  maxLlmEvictionRateBeforeDemote: 0.25,
  maxOcrCer: 0.1,
  maxAsrWer: 0.15,
  maxWarmTtftP50Ms: 1000,
  minDecodeTokPerSec: 1.0,
  maxNonCrashErrorRate: 0.02,
});

export const OCR_QUALITY_CORPUS = Object.freeze([
  {
    id: "ocr-en-stack",
    label: "english_error_stack",
    expectedText: "Error: ECONNREFUSED 127.0.0.1:18789",
  },
  {
    id: "ocr-zh-invoice",
    label: "chinese_invoice_line",
    // Unicode-escaped zh-CN invoice line for multilingual OCR CER checks.
    expectedText: "\u53d1\u7968\u91d1\u989d\u5408\u8ba1 1280.50 \u5143",
  },
  {
    id: "ocr-mixed-code",
    label: "mixed_code_banner",
    expectedText: "PP-OCRv6 local airgap 0 bytes outbound",
  },
]);

export const ASR_QUALITY_CORPUS = Object.freeze([
  {
    id: "asr-en-timeout",
    label: "english_bug_repro",
    expectedText: "connection timeout at step three retry succeeded",
  },
  {
    id: "asr-zh-meeting",
    label: "chinese_status_note",
    // Unicode-escaped zh-CN status line for CJK-aware ASR WER checks.
    expectedText:
      "\u672c\u5730\u8bed\u97f3\u8f6c\u5199\u79bb\u7ebf\u5b8c\u6210\u96f6\u6570\u636e\u51fa\u7f51",
  },
]);

function roundNum(value, decimals = 2) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = p * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  const weight = rank - lo;
  return sorted[lo] * (1 - weight) + sorted[hi] * weight;
}

function levenshteinDistance(seqA, seqB) {
  const m = seqA.length;
  const n = seqB.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = seqA[i - 1] === seqB[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function normalizeEvalText(raw) {
  return String(raw ?? "")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLowerCase();
}

/** Computes Character Error Rate (CER) via Unicode code-point edit distance. */
export function computeCER(reference, hypothesis) {
  const ref = [...normalizeEvalText(reference)];
  const hyp = [...normalizeEvalText(hypothesis)];
  if (ref.length === 0) return hyp.length === 0 ? 0 : 1;
  return levenshteinDistance(ref, hyp) / ref.length;
}

function tokenizeWordsCjkAware(text) {
  const normalized = normalizeEvalText(text).replace(/[^\p{L}\p{N}\s]+/gu, " ");
  const tokens = [];
  for (const part of normalized.split(/\s+/u)) {
    if (!part) continue;
    // Split CJK ideographs into individual tokens while keeping Latin/digit words intact.
    const matches = part.match(
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,
    );
    if (matches) tokens.push(...matches);
  }
  return tokens;
}

/** Computes CJK-aware Word Error Rate (WER). */
export function computeWER(reference, hypothesis) {
  const ref = tokenizeWordsCjkAware(reference);
  const hyp = tokenizeWordsCjkAware(hypothesis);
  if (ref.length === 0) return hyp.length === 0 ? 0 : 1;
  return levenshteinDistance(ref, hyp) / ref.length;
}

/** Scrubs Bearer keys, sk-lx tokens, and macOS/Linux/Windows user home paths from ledger text. */
export function sanitizeLedgerText(raw) {
  return String(raw ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/giu, "Bearer [REDACTED]")
    .replace(/\bsk-(?:lx-)?[A-Za-z0-9_-]{12,}\b/gu, "[REDACTED_KEY]")
    .replace(/\/Users\/[^/\s"'`]+/gu, "/Users/<redacted>")
    .replace(/\/home\/[^/\s"'`]+/gu, "/home/<redacted>")
    .replace(/[A-Za-z]:\\+Users\\+[^\\\s"'`]+/giu, "C:\\Users\\<redacted>");
}

export function serializeLedger(value) {
  return JSON.stringify(
    value,
    (_key, field) =>
      typeof field === "string" ? sanitizeLedgerText(field) : field,
    2,
  );
}

function inside(root, file) {
  const relative = path.relative(root, file);
  return (
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative)
  );
}

function pathKey(filePath, platform = process.platform) {
  return platform === "darwin" || platform === "win32"
    ? filePath.toLowerCase()
    : filePath;
}

export function ledgerPathsOverlap(pathA, pathB, platform = process.platform) {
  if (!pathA || !pathB) return false;
  const keyA = pathKey(pathA, platform);
  const keyB = pathKey(pathB, platform);
  return inside(keyA, keyB) || inside(keyB, keyA);
}

async function ledgerEntry(file) {
  try {
    return await lstat(file);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return null;
  }
}

// Treat the configured output roots as anchors (macOS /tmp can itself be an alias).
async function ledgerDestination(output, writing) {
  const file = path.resolve(output);
  const root = [process.cwd(), path.resolve(os.tmpdir())].find((dir) =>
    inside(dir, file),
  );
  if (!root || file === root)
    throw new Error(
      "Ledger output must be under the working or temporary directory",
    );
  const canonicalRoot = await realpath(root);
  const destination = path.resolve(canonicalRoot, path.relative(root, file));
  const home = path.resolve(
    process.env.LINGER_HOME || path.join(os.homedir(), ".lingerx"),
  );
  const protectedHome = await realpath(home).catch(() => home);
  if (
    inside(home, file) ||
    inside(protectedHome, destination) ||
    destination
      .split(path.sep)
      .some((part) =>
        [".git", ".lingerx", ".simplexai"].includes(part.toLowerCase()),
      )
  ) {
    throw new Error(
      "Refusing ledger output in repository metadata or installation state",
    );
  }
  let parent = canonicalRoot;
  for (const part of path
    .relative(canonicalRoot, path.dirname(destination))
    .split(path.sep)
    .filter(Boolean)) {
    parent = path.join(parent, part);
    if (writing) {
      try {
        await mkdir(parent, { mode: 0o700 });
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
    } else {
      const entry = await ledgerEntry(parent);
      if (!entry) break;
      if (!entry.isDirectory())
        throw new Error("Ledger parent must be a directory");
    }
    if ((await realpath(parent)) !== parent)
      throw new Error("Ledger parent must not be an alias");
  }
  if (!writing && (await ledgerEntry(destination)))
    throw new Error("Ledger output already exists");
  return destination;
}

export async function writeLedger(output, text) {
  const destination = await ledgerDestination(output, true);
  await writeFile(destination, text, { flag: "wx", mode: 0o600 });
}

/** Detects valid OCR image MIME types from binary magic bytes. */
export function detectImageMimeType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buf.length >= 3 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    buf.length >= 4 &&
    ((buf[0] === 0x49 &&
      buf[1] === 0x49 &&
      buf[2] === 0x2a &&
      buf[3] === 0x00) ||
      (buf[0] === 0x4d &&
        buf[1] === 0x4d &&
        buf[2] === 0x00 &&
        buf[3] === 0x2a))
  ) {
    return "image/tiff";
  }
  return null;
}

// CRC32 table for minimal valid PNG synthesis (zero external packages).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** Synthesizes a deterministic valid RGBA PNG fixture (no external deps). */
export function buildMinimalPngBuffer(width = 32, height = 16, seedByte = 0) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowBytes = width * 4 + 1;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowBytes] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const off = y * rowBytes + 1 + x * 4;
      raw[off] = (seedByte + x * 7) & 0xff;
      raw[off + 1] = (seedByte + y * 13) & 0xff;
      raw[off + 2] = 0xc8;
      raw[off + 3] = 0xff;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Synthesizes a valid 16-bit mono PCM RIFF/WAVE clip. */
export function buildMinimalWavBuffer(
  durationSec = 0.25,
  freqHz = 440,
  sampleRate = 16_000,
) {
  const numSamples = Math.max(160, Math.floor(durationSec * sampleRate));
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 12_000,
    );
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

export function validateLoopbackGatewayUrl(rawUrl) {
  const parsed = new URL(String(rawUrl ?? "").trim());
  if (parsed.protocol !== "http:") {
    throw new Error(
      `Gateway URL must use direct loopback http:// (got ${parsed.protocol})`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Gateway URL must not include embedded credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Gateway URL must not include query string or fragment");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    throw new Error(
      `Refusing non-loopback gateway host "${parsed.hostname}" (Air-Gap safety boundary)`,
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "").replace(/\/v1$/u, "");
  return `${parsed.origin}${cleanPath}`;
}

function parsePidList(raw) {
  const parts = String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error("--target-pid requires at least one positive integer PID");
  }
  const pids = [];
  for (const part of parts) {
    if (!/^\d+$/u.test(part)) {
      throw new Error(`Invalid PID "${part}" for --target-pid`);
    }
    const pid = Number(part);
    if (!Number.isSafeInteger(pid) || pid <= 1) {
      throw new Error(`Invalid PID "${part}" for --target-pid (must be > 1)`);
    }
    pids.push(pid);
  }
  return pids;
}

export function parseArgs(argv) {
  const opts = {
    mode: "",
    gatewayUrl: "",
    apiKey: process.env.LINGER_GATEWAY_API_KEY ?? "",
    durationSec: null,
    sigkillCount: null,
    targetPids: [],
    corpusDir: "",
    chatModel: "",
    embedModel: "",
    asrModel: "",
    ttsModel: "",
    ocrModel: "",
    format: "both",
    jsonOut: "",
    markdownOut: "",
    help: false,
  };
  function selectMode(mode) {
    if (mode !== "live" && mode !== "mock") throw new Error("Invalid --mode");
    if (opts.mode && opts.mode !== mode)
      throw new Error("Conflicting mode or --gateway-url options");
    opts.mode = mode;
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (!next?.trim() || next.startsWith("--") || next === "-h") {
        throw new Error("Missing value for " + arg);
      }
      return next;
    };
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--mock":
        selectMode("mock");
        break;
      case "--mode":
        selectMode(value().toLowerCase());
        break;
      case "--gateway-url":
        opts.gatewayUrl = value();
        selectMode("live");
        break;
      case "--api-key":
        opts.apiKey = value();
        break;
      case "--duration-sec":
        opts.durationSec = Number(value());
        break;
      case "--sigkill-count":
        opts.sigkillCount = Number(value());
        break;
      case "--target-pid":
      case "--target-pids":
        opts.targetPids.push(...parsePidList(value()));
        break;
      case "--corpus-dir":
        opts.corpusDir = value().trim();
        break;
      case "--chat-model":
        opts.chatModel = value();
        break;
      case "--embed-model":
        opts.embedModel = value();
        break;
      case "--asr-model":
        opts.asrModel = value();
        break;
      case "--tts-model":
        opts.ttsModel = value();
        break;
      case "--ocr-model":
        opts.ocrModel = value();
        break;
      case "--format":
        opts.format = value().toLowerCase();
        break;
      case "--json-out":
        opts.jsonOut = value();
        break;
      case "--markdown-out":
        opts.markdownOut = value();
        break;
      default:
        throw new Error(`Unknown flag: ${arg}`);
    }
  }
  if (opts.help) return opts;
  if (opts.mode !== "mock" && opts.mode !== "live") {
    throw new Error(
      "Specify --mode mock (or --mock) or --mode live --gateway-url http://127.0.0.1:<port>",
    );
  }
  opts.targetPids = [...new Set(opts.targetPids)];
  if (opts.mode === "live") {
    if (!opts.gatewayUrl) {
      throw new Error(
        "--mode live requires --gateway-url http://127.0.0.1:<port>",
      );
    }
    opts.gatewayUrl = validateLoopbackGatewayUrl(opts.gatewayUrl);
  } else if (opts.targetPids.length > 0) {
    throw new Error("--target-pid is only supported in --mode live");
  } else if (opts.corpusDir) {
    throw new Error("--corpus-dir is only supported in --mode live");
  }
  if (opts.durationSec === null) {
    opts.durationSec = opts.mode === "mock" ? 6 : 14_400; // 4 hours default in live mode
  }
  if (!Number.isFinite(opts.durationSec * 1000) || opts.durationSec <= 0) {
    throw new Error("--duration-sec must be a positive number");
  }
  if (opts.sigkillCount === null) {
    opts.sigkillCount = opts.mode === "mock" ? 3 : 0;
  }
  if (
    !Number.isInteger(opts.sigkillCount) ||
    opts.sigkillCount < 0 ||
    opts.sigkillCount > C9_2_SOAK_THRESHOLDS.maxSigkillRecoveryAttempts
  ) {
    throw new Error("--sigkill-count must be an integer between 0 and 3");
  }
  if (opts.mode === "live" && opts.sigkillCount > 0) {
    throw new Error(
      "--sigkill-count > 0 is only supported in --mode mock (live mode is non-destructive and reports crashRecovery as unmeasured)",
    );
  }
  if (!["both", "json", "markdown"].includes(opts.format)) {
    throw new Error("--format must be one of: both, json, markdown");
  }
  return opts;
}

/**
 * Parses `ps -Ao pid=,ppid=,rss=,stat=` output and aggregates RSS + descendants
 * for the given root PIDs (e.g., Local Computer Daemon + oMLX/ONNX child workers).
 */
export function computeProcessTreeMetrics(psOutput, rootPids) {
  const byPid = new Map();
  const childrenByPpid = new Map();
  for (const rawLine of String(psOutput ?? "").split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)/u);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssKiB = /^\d+$/u.test(match[3]) ? Number(match[3]) : NaN;
    const procStat = match[4];
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue;
    const row = { pid, ppid, rssBytes: rssKiB * 1024, stat: procStat };
    byPid.set(pid, row);
    if (!childrenByPpid.has(ppid)) childrenByPpid.set(ppid, []);
    childrenByPpid.get(ppid).push(pid);
  }

  const rootSet = new Set(rootPids);
  const aliveRootPids = [];
  const missingRootPids = [];
  const visited = new Set();
  const queue = [];

  for (const rootPid of rootSet) {
    if (byPid.has(rootPid)) {
      aliveRootPids.push(rootPid);
      visited.add(rootPid);
      queue.push(rootPid);
    } else {
      missingRootPids.push(rootPid);
    }
  }

  let totalRssBytes = 0;
  const descendantPids = [];
  const defunctPids = [];

  while (queue.length > 0) {
    const current = queue.shift();
    const row = byPid.get(current);
    if (!row) continue;
    totalRssBytes += row.rssBytes;
    if (!rootSet.has(current)) descendantPids.push(current);
    if (row.stat.includes("Z")) defunctPids.push(current);
    for (const childPid of childrenByPpid.get(current) ?? []) {
      if (!visited.has(childPid)) {
        visited.add(childPid);
        queue.push(childPid);
      }
    }
  }

  return {
    aliveRootPids,
    missingRootPids,
    treePids: [...visited],
    descendantPids,
    defunctPids,
    totalRssBytes: Number.isSafeInteger(totalRssBytes) ? totalRssBytes : null,
  };
}

function sampleProcessTreeMetrics(rootPids) {
  if (!Array.isArray(rootPids) || rootPids.length === 0) return null;
  try {
    const raw = execFileSync("ps", ["-Ao", "pid=,ppid=,rss=,stat="], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    });
    return computeProcessTreeMetrics(raw, rootPids);
  } catch {
    return null;
  }
}

async function readContainedCorpusFile(
  rootReal,
  relPath,
  maxBytes,
  remaining = maxBytes,
) {
  const trimmed = String(relPath ?? "").trim();
  if (!trimmed || path.isAbsolute(trimmed)) {
    throw new Error(`Corpus entry path must be relative: "${trimmed}"`);
  }
  const normalizedParts = path.normalize(trimmed).split(path.sep);
  if (normalizedParts.includes("..")) {
    throw new Error(`Corpus entry path must not traverse upward: "${trimmed}"`);
  }
  const candidate = path.resolve(rootReal, trimmed);
  const resolved = await realpath(candidate);
  const prefix = rootReal.endsWith(path.sep)
    ? rootReal
    : `${rootReal}${path.sep}`;
  if (!resolved.startsWith(prefix)) {
    throw new Error(
      `Corpus file escapes corpus root via symlink: "${trimmed}"`,
    );
  }
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw new Error(`Corpus entry is not a regular file: "${trimmed}"`);
  }
  if (info.size === 0 || info.size > maxBytes) {
    throw new Error(
      `Corpus file "${trimmed}" size (${info.size} bytes) must be within 1..${maxBytes} bytes`,
    );
  }
  if (info.size > remaining)
    throw new Error("Corpus exceeds aggregate byte budget");
  const buffer = await readFile(resolved);
  if (buffer.length !== info.size)
    throw new Error("Corpus file size changed during read");
  return { buffer, filename: path.basename(resolved) };
}

/**
 * Loads a labeled live OCR/ASR evaluation corpus from `<dir>/manifest.json`.
 * All file paths are strictly contained within `realpath(dir)` (symlink escape blocked).
 */
export async function loadLabeledCorpus(
  corpusDir,
  byteBudget = MAX_RETAINED_CORPUS_BYTES,
) {
  if (!Number.isSafeInteger(byteBudget) || byteBudget < 1)
    throw new Error("Invalid corpus budget");
  let remaining = Math.min(byteBudget, MAX_RETAINED_CORPUS_BYTES);
  const rootReal = await realpath(corpusDir);
  const manifestRes = await readContainedCorpusFile(
    rootReal,
    "manifest.json",
    MAX_CORPUS_MANIFEST_BYTES,
  );
  let manifest;
  try {
    manifest = JSON.parse(manifestRes.buffer.toString("utf8"));
  } catch (err) {
    throw new Error(
      `Invalid JSON in corpus manifest.json: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Corpus manifest.json must be a JSON object");
  }

  const ocr = [];
  if (Array.isArray(manifest.ocr)) {
    for (let i = 0; i < manifest.ocr.length; i += 1) {
      const item = manifest.ocr[i];
      const expectedText =
        typeof item?.expectedText === "string" ? item.expectedText.trim() : "";
      if (!expectedText) {
        throw new Error(`Corpus ocr[${i}] requires non-empty expectedText`);
      }
      const { buffer, filename } = await readContainedCorpusFile(
        rootReal,
        item?.file,
        MAX_OCR_CORPUS_IMAGE_BYTES,
        remaining,
      );
      remaining -= buffer.length;
      const mimeType = detectImageMimeType(buffer);
      if (!mimeType) {
        throw new Error(
          `Corpus ocr[${i}] file "${filename}" does not match PNG/JPEG/WebP/BMP/TIFF magic bytes`,
        );
      }
      ocr.push({
        id: String(item?.id ?? `ocr-corpus-${i}`),
        filename,
        mimeType,
        buffer,
        expectedText,
      });
    }
  }

  const asr = [];
  if (Array.isArray(manifest.asr)) {
    for (let i = 0; i < manifest.asr.length; i += 1) {
      const item = manifest.asr[i];
      const expectedText =
        typeof item?.expectedText === "string" ? item.expectedText.trim() : "";
      if (!tokenizeWordsCjkAware(expectedText).length) {
        throw new Error(
          `Corpus asr[${i}] requires expectedText with at least one word`,
        );
      }
      const { buffer, filename } = await readContainedCorpusFile(
        rootReal,
        item?.file,
        MAX_ASR_CORPUS_AUDIO_BYTES,
        remaining,
      );
      remaining -= buffer.length;
      if (!isValidWav(buffer))
        throw new Error(
          `Corpus asr[${i}] requires a valid PCM or float WAVE clip`,
        );
      asr.push({
        id: String(item?.id ?? `asr-corpus-${i}`),
        filename,
        mimeType: "audio/wav",
        buffer,
        expectedText,
      });
    }
  }

  if (ocr.length === 0 && asr.length === 0) {
    throw new Error(
      "Corpus manifest.json must contain at least one ocr or asr entry",
    );
  }
  return { ocr, asr };
}

/**
 * Evaluates C9-2 Kill stop-loss rules to produce #1995 hardware fit feedback
 * for <= 24 GiB Apple Silicon hosts. Never treats null/unmeasured eviction rate as 0.
 */
export function evaluateHardwareFitFeedback({
  hostMemoryGiB,
  modalityStats,
  llmEvictionRate = null,
}) {
  const constrained24GB =
    hostMemoryGiB <= C9_2_SOAK_THRESHOLDS.host24GiBCeilingBytes / GIB;
  const evictionMeasured =
    typeof llmEvictionRate === "number" && Number.isFinite(llmEvictionRate);
  const recommendations = [];
  for (const [modality, stats] of Object.entries(modalityStats)) {
    const coldStartMs = Number(stats?.coldStartMs ?? 0);
    const hasColdStart =
      typeof stats?.coldStartMs === "number" &&
      Number.isFinite(stats.coldStartMs);
    const breachesColdStart =
      constrained24GB &&
      hasColdStart &&
      coldStartMs > C9_2_SOAK_THRESHOLDS.maxColdStartMsBeforeExclusiveDemote;
    const breachesEviction =
      constrained24GB &&
      evictionMeasured &&
      modality !== "chat" &&
      llmEvictionRate > C9_2_SOAK_THRESHOLDS.maxLlmEvictionRateBeforeDemote;
    const demote = breachesColdStart || breachesEviction;
    const reasons = [];
    if (breachesColdStart) {
      reasons.push(
        `cold_start_${Math.round(coldStartMs)}ms_exceeds_30000ms_budget`,
      );
    }
    if (breachesEviction) {
      reasons.push(
        `llm_eviction_rate_${roundNum(llmEvictionRate, 2)}_exceeds_0.25`,
      );
    }
    if (!hasColdStart) {
      reasons.push("modality_unmeasured");
    }
    if (!demote && !evictionMeasured && modality !== "chat") {
      reasons.push("llm_eviction_unmeasured");
    }
    let tier24GiB = "resident_recommended";
    if (demote) {
      tier24GiB = "exclusive_only";
    } else if (!hasColdStart || (!evictionMeasured && modality !== "chat")) {
      tier24GiB = "unverified";
    }
    recommendations.push({
      modality,
      tier24GiB,
      demoteFromDefaultResident: demote,
      coldStartMs: hasColdStart ? roundNum(coldStartMs, 1) : null,
      reasons,
    });
  }
  return {
    constrained24GB,
    hostMemoryGiB: roundNum(hostMemoryGiB, 2),
    llmEvictionMeasured: evictionMeasured,
    llmEvictionRate: evictionMeasured ? roundNum(llmEvictionRate, 4) : null,
    anyDemoted: recommendations.some((r) => r.demoteFromDefaultResident),
    recommendations,
  };
}

function sampleVmStatDarwin() {
  if (process.platform !== "darwin") return null;
  try {
    const raw = execFileSync("vm_stat", [], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    });
    const readCount = (label) => {
      const re = new RegExp(`${label}:\\s+(\\d+)\\.`, "iu");
      const m = raw.match(re);
      return m ? Number(m[1]) : 0;
    };
    return {
      swapouts: readCount("Swapouts"),
      pageouts: readCount("Pageouts"),
      pagesOccupiedByCompressor: readCount("Pages occupied by compressor"),
    };
  } catch {
    return null;
  }
}

// Place the redirect policy and a hard upper bound on each local request,
// including response body reads. Callers may supply a shorter sampling signal.
export async function localFetch(url, init = {}, request = fetch) {
  // A cold start above the 30 s demotion threshold must still be observable.
  const timeout = AbortSignal.timeout(60_000);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeout])
    : timeout;
  signal.throwIfAborted();
  const response = await request(url, { ...init, redirect: "error", signal });
  if (!response.ok) await response.body?.cancel().catch(() => {});
  return response;
}

function validRss(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function buildWorkerInlineScript() {
  // Real child Node HTTP worker serving all 5 local multimodal protocols on 127.0.0.1:0.
  return `
const http = require("node:http");
process.once("disconnect", () => process.exit(0));
process.on("message", (msg) => {
  if (msg?.type === "exit_137") process.exit(137);
});
const epoch = Number(process.env.SOAK_EPOCH || "1");
const ocrTexts = ${JSON.stringify(OCR_QUALITY_CORPUS.map((c) => c.expectedText))};
const asrTexts = ${JSON.stringify(ASR_QUALITY_CORPUS.map((c) => c.expectedText))};
let ocrCounter = 0;
let asrCounter = 0;

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (ch) => {
      total += ch.length;
      if (total > limitBytes) {
        reject(Object.assign(new Error("payload_too_large"), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(ch);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader("X-Linger-Worker-Epoch", String(epoch));
  try {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", epoch, rssBytes: process.memoryUsage().rss }));
      return;
    }
    if (req.url === "/v1/models" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        object: "list",
        data: [
          { id: "qwen3.5-9b-oq4e", object: "model", linger: { kind: "llm", state: "loaded", capabilities: { chat: true } } },
          { id: "qwen3-embedding-0.6b", object: "model", linger: { kind: "embedding", state: "loaded", capabilities: { embedding: true } } },
          { id: "funasr-nano", object: "model", linger: { kind: "audio_transcription", state: "loaded", capabilities: { audio_transcription: true } } },
          { id: "kokoro-v1.0-int8", object: "model", linger: { kind: "audio_speech", state: "loaded", capabilities: { audio_speech: true } } },
          { id: "pp-ocrv6-medium", object: "model", linger: { kind: "ocr", state: "loaded", capabilities: { ocr: true } } },
        ],
      }));
      return;
    }
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      const raw = await readBody(req, 4 * 1024 * 1024);
      const body = JSON.parse(raw.toString("utf8"));
      const text = String(body.messages?.[0]?.content || "");
      const slowCancel = text.includes("CANCEL_MID_STREAM");
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const tokens = ["Local", " 24GB", " multimodal", " soak", " verified", " cleanly", "."];
      for (let i = 0; i < tokens.length; i += 1) {
        if (res.destroyed || res.writableEnded) return;
        res.write("data: " + JSON.stringify({
          id: "chatcmpl-soak-" + epoch,
          object: "chat.completion.chunk",
          model: body.model || "qwen3.5-9b-oq4e",
          choices: [{ index: 0, delta: { content: tokens[i] }, finish_reason: null }],
        }) + "\\n\\n");
        await new Promise((r) => setTimeout(r, slowCancel && i === 0 ? 120 : 8));
      }
      if (!res.destroyed && !res.writableEnded) {
        res.write("data: " + JSON.stringify({
          id: "chatcmpl-soak-" + epoch,
          object: "chat.completion.chunk",
          model: body.model || "qwen3.5-9b-oq4e",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 24, completion_tokens: tokens.length, total_tokens: 24 + tokens.length },
        }) + "\\n\\n");
        res.write("data: [DONE]\\n\\n");
        res.end();
      }
      return;
    }
    if (req.url === "/v1/embeddings" && req.method === "POST") {
      const raw = await readBody(req, 4 * 1024 * 1024);
      const body = JSON.parse(raw.toString("utf8"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        object: "list",
        model: body.model || "qwen3-embedding-0.6b",
        data: [{ object: "embedding", index: 0, embedding: [0.11, 0.22, 0.33, 0.44] }],
        usage: { prompt_tokens: 8, total_tokens: 8 },
      }));
      return;
    }
    if (req.url && req.url.startsWith("/v1/audio/transcriptions") && req.method === "POST") {
      await readBody(req, 26 * 1024 * 1024);
      const idxParam = new URL(req.url, "http://127.0.0.1").searchParams.get("fixture");
      const idx = idxParam !== null ? Number(idxParam) : asrCounter;
      asrCounter += 1;
      const expected = asrTexts[Math.abs(idx) % asrTexts.length];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        task: "transcribe",
        language: "auto",
        duration: 1.5,
        text: expected,
        segments: [{ id: 0, start: 0.0, end: 1.5, text: expected }],
      }));
      return;
    }
    if (req.url === "/v1/audio/speech" && req.method === "POST") {
      await readBody(req, 64 * 1024);
      const wav = Buffer.from("${buildMinimalWavBuffer(0.02, 440, 24000).toString("base64")}", "base64");
      res.writeHead(200, { "Content-Type": "audio/wav", "X-Audio-Sample-Rate": "24000" });
      res.end(wav);
      return;
    }
    if (req.url && req.url.startsWith("/v1/ocr") && req.method === "POST") {
      const raw = await readBody(req, 17 * 1024 * 1024);
      if (raw.length === 0) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "empty_image", message: "empty" } }));
        return;
      }
      const idxParam = new URL(req.url, "http://127.0.0.1").searchParams.get("fixture");
      const idx = idxParam !== null ? Number(idxParam) : ocrCounter;
      ocrCounter += 1;
      const expected = ocrTexts[Math.abs(idx) % ocrTexts.length];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        object: "ocr",
        model: "pp-ocrv6-medium",
        text: expected,
        lines: [{ text: expected, confidence: 0.99, box: [[0, 0], [100, 0], [100, 20], [0, 20]] }],
        latency_ms: 12,
        provider: "CoreMLExecutionProvider",
      }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "unknown route" } }));
  } catch (err) {
    const status = err && err.code === 413 ? 413 : 500;
    if (!res.headersSent) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "worker_error", message: String(err?.message || err) } }));
    }
  }
});
server.once("error", () => process.exit(1));
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.send({ event: "ready", port: addr.port, pid: process.pid, epoch });
});
`;
}

// A response can arrive after its worker has been replaced, even if the
// response still matches the epoch that was captured at dispatch.
export function isCurrentWorkerResponse(dispatched, received, current) {
  return dispatched === current && received === current;
}

/**
 * Starts a supervised real child-process sidecar + loopback Unified Gateway
 * facade implementing #2011 bounded backoff auto-restart and epoch fencing.
 */
// Only the returned ChildProcess owns a worker. Numeric PIDs are ledger data.
function liveWorker(record) {
  return (
    record &&
    !record.exited &&
    record.child.pid > 0 &&
    record.child.exitCode === null &&
    record.child.signalCode === null
  );
}

async function within(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function startSupervisedMockGateway({
  spawnChild = spawn,
  createProxy = createServer,
  request = fetch,
} = {}) {
  const workerCode = buildWorkerInlineScript();
  const owned = new Set();
  const spawnedPids = [];
  const recoveryHistory = [];
  let currentEpoch = 0;
  let worker = null;
  let closing = false;
  let restarting = null;
  let staleEpochRejections = 0;
  let replay = null;
  let proxyServer;

  async function spawnWorker() {
    const epoch = ++currentEpoch;
    const startMs = performance.now();
    const child = spawnChild(process.execPath, ["-e", workerCode], {
      env: { SOAK_EPOCH: String(epoch) },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    const ready = Promise.withResolvers();
    const exit = Promise.withResolvers();
    const record = { child, epoch, exited: false, exit: exit.promise, port: 0 };
    owned.add(record);
    const onExit = (code, signal) => {
      if (record.exited) return;
      record.exited = true;
      owned.delete(record);
      exit.resolve({ code, signal });
      ready.reject(new Error("Mock worker exited before ready"));
      if (worker !== record) return;
      worker = null;
      if (
        closing ||
        !(signal === "SIGKILL" || signal === "SIGTERM" || code === 137)
      )
        return;
      const attempt = recoveryHistory.length + 1;
      if (attempt > C9_2_SOAK_THRESHOLDS.maxSigkillRecoveryAttempts) return;
      const backoffMs = Math.min(120 * 2 ** (attempt - 1), 480);
      const recStart = performance.now();
      restarting = (async () => {
        await new Promise((r) => setTimeout(r, backoffMs));
        if (closing) return;
        const next = await spawnWorker();
        recoveryHistory.push({
          attempt,
          signal: signal || `exit_${code}`,
          backoffMs,
          recoveryMs: roundNum(performance.now() - recStart, 1),
          epoch,
          pid: child.pid,
          newEpoch: next.epoch,
          newPid: next.pid,
        });
      })();
      // Also observe a replacement failure when no probe is awaiting it.
      void restarting.catch(() => {});
    };
    child.once("exit", onExit);
    child.once("close", onExit);
    child.on("error", (err) => {
      record.error = err;
      ready.reject(err);
      if (!child.pid) onExit(null, null);
    });
    if (child.pid) spawnedPids.push(child.pid);
    child.once("message", (msg) => {
      if (
        msg?.event === "ready" &&
        msg.epoch === epoch &&
        msg.pid === child.pid &&
        Number.isInteger(msg.port) &&
        msg.port > 0 &&
        msg.port <= 65535
      )
        ready.resolve(msg.port);
      else ready.reject(new Error("Invalid mock worker readiness message"));
    });
    try {
      record.port = await within(
        ready.promise,
        10_000,
        "Mock worker startup timed out",
      );
      if (closing || !liveWorker(record))
        throw new Error("Mock worker stopped during startup");
      worker = record;
      return {
        epoch,
        pid: child.pid,
        startupMs: roundNum(performance.now() - startMs, 1),
      };
    } catch (err) {
      await reap(record);
      throw err;
    }
  }

  async function reap(record) {
    if (!liveWorker(record)) return;
    // A managed worker exits on IPC disconnect, including parent loss.
    if (record.child.connected) {
      try {
        record.child.disconnect();
      } catch {
        /* Wait for exit before escalating. */
      }
    }
    try {
      await within(record.exit, 2000, "Worker still running");
    } catch {
      if (liveWorker(record)) {
        try {
          record.child.kill("SIGKILL");
        } catch {
          /* Report the outstanding handle below. */
        }
        await within(record.exit, 1000, "Worker did not exit").catch(() => {});
      }
    }
  }

  async function close() {
    closing = true;
    if (proxyServer?.listening) {
      const closed = new Promise((resolve) => proxyServer.close(resolve));
      proxyServer.closeAllConnections?.();
      await within(closed, 1000, "Proxy still closing").catch(() => {});
    }
    for (const record of owned) await reap(record);
    return {
      spawnedPids,
      orphanPids: [...owned].filter(liveWorker).map(({ child }) => child.pid),
    };
  }

  async function proxy(req, res) {
    const reqChunks = [];
    for await (const chunk of req) reqChunks.push(chunk);
    if (restarting) await restarting;
    if (!liveWorker(worker)) {
      res.writeHead(503);
      res.end();
      return;
    }
    // Replay a health response actually dispatched before the replacement
    // through the same fence as ordinary proxy responses.
    const held = req.url === "/_internal/replay-health" ? replay : null;
    const expectedEpoch = held?.epoch ?? currentEpoch;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (
        ![
          "host",
          "connection",
          "keep-alive",
          "transfer-encoding",
          "content-length",
          "accept-encoding",
        ].includes(k.toLowerCase()) &&
        v !== undefined
      )
        headers[k] = v;
    }
    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const upstream =
      held?.response ??
      (await localFetch(
        `http://127.0.0.1:${worker.port}${req.url}`,
        {
          method: req.method,
          headers,
          body:
            req.method === "GET" || req.method === "HEAD"
              ? undefined
              : Buffer.concat(reqChunks),
          signal: controller.signal,
        },
        request,
      ));
    const received = Number(upstream.headers.get("x-linger-worker-epoch"));
    if (!isCurrentWorkerResponse(expectedEpoch, received, currentEpoch)) {
      await upstream.body?.cancel().catch(() => {});
      staleEpochRejections++;
      if (held && received === held.epoch && held.epoch + 1 === currentEpoch)
        held.rejected = true;
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "stale_epoch" } }));
      return;
    }
    const outHeaders = {};
    for (const [k, v] of upstream.headers) {
      if (
        !["transfer-encoding", "content-length", "connection"].includes(
          k.toLowerCase(),
        )
      )
        outHeaders[k] = v;
    }
    res.writeHead(upstream.status, outHeaders);
    if (upstream.body && !upstream.bodyUsed)
      for await (const part of upstream.body) {
        if (res.writableEnded || res.destroyed) break;
        res.write(part);
      }
    if (!res.writableEnded) res.end();
  }

  let initialWorker, baseUrl;
  try {
    initialWorker = await spawnWorker();
    proxyServer = createProxy((req, res) => {
      void proxy(req, res).catch(() => {
        if (res.destroyed) return;
        if (!res.headersSent) res.writeHead(503);
        res.end();
      });
    });
    const listening = new Promise((resolve, reject) => {
      proxyServer.once("error", reject);
      proxyServer.listen(0, "127.0.0.1", () => {
        if (closing) {
          if (proxyServer.listening) proxyServer.close();
          return;
        }
        proxyServer.off("error", reject);
        proxyServer.on("error", () => {
          void close();
        });
        resolve();
      });
    });
    await within(listening, 10_000, "Mock proxy startup timed out");
    baseUrl = `http://127.0.0.1:${proxyServer.address().port}`;
  } catch (err) {
    await close();
    throw err;
  }

  async function injectSigkill() {
    const target = worker;
    if (!liveWorker(target)) throw new Error("No live managed worker");
    const { child, epoch, port } = target;
    const response = await localFetch(
      `http://127.0.0.1:${port}/health`,
      {},
      request,
    );
    const held = { epoch, response, rejected: false };
    try {
      if (
        !response.ok ||
        Number(response.headers.get("x-linger-worker-epoch")) !== epoch ||
        target !== worker ||
        !liveWorker(target)
      )
        throw new Error("Worker changed before injection");
      let method = "os_sigkill";
      try {
        if (!child.kill("SIGKILL"))
          throw target.error ?? new Error("Worker did not accept signal");
      } catch (err) {
        if (err.code !== "EPERM" || !liveWorker(target) || !child.connected)
          throw err;
        method = "sandbox_exit_137_fallback";
        child.send({ type: "exit_137" });
      }
      const exit = await within(target.exit, 8000, "Worker exit timed out");
      await restarting;
      const recovered = recoveryHistory.find(
        (e) =>
          e.epoch === epoch &&
          e.pid === child.pid &&
          e.newEpoch === epoch + 1 &&
          e.newPid === worker?.child.pid,
      );
      if (!recovered || !liveWorker(worker))
        throw new Error("Missing worker recovery");
      replay = held;
      const check = await localFetch(
        baseUrl + "/_internal/replay-health",
        {},
        request,
      );
      await check.body?.cancel().catch(() => {});
      const fenced = check.status === 503 && held.rejected;
      const killed = method === "os_sigkill" && exit.signal === "SIGKILL";
      Object.assign(recovered, { method, killed, fenced });
      return {
        method,
        killed,
        fenced,
        epoch,
        epochAfter: worker.epoch,
        pid: child.pid,
        newPid: worker.child.pid,
      };
    } finally {
      replay = null;
      await response.body?.cancel().catch(() => {});
    }
  }

  return {
    baseUrl,
    apiKey: "sk-lx-mock-soak-local-only-0123456789",
    initialColdStartMs: initialWorker.startupMs,
    getWorkerPid: () => worker?.child.pid ?? null,
    getCurrentEpoch: () => currentEpoch,
    injectSigkill,
    sampleWorkerRssBytes: async (signal) => {
      const target = worker;
      if (!liveWorker(target)) return null;
      try {
        const resp = await localFetch(
          `http://127.0.0.1:${target.port}/health`,
          { signal },
          request,
        );
        if (!resp.ok) return null;
        const json = await resp.json();
        if (
          target !== worker ||
          !liveWorker(target) ||
          json.epoch !== target.epoch ||
          !validRss(json.rssBytes)
        )
          return null;
        return process.memoryUsage().rss + json.rssBytes;
      } catch {
        return null;
      }
    },
    getRecoverySummary: () => ({
      currentEpoch,
      recoveryHistory: [...recoveryHistory],
      staleEpochRejections,
      spawnedPids: [...spawnedPids],
    }),
    close,
  };
}

function buildAuthHeaders(apiKey, extra = {}) {
  const headers = { ...extra };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

export async function discoverModels(baseUrl, apiKey, overrides) {
  const resp = await localFetch(`${baseUrl}/v1/models`, {
    headers: buildAuthHeaders(apiKey),
  });
  if (!resp.ok) {
    throw new Error(`GET /v1/models failed with HTTP ${resp.status}`);
  }
  const doc = await resp.json();
  const data = Array.isArray(doc?.data) ? doc.data : [];
  const byKind = (kind, fallbackRe) =>
    data.find((m) => m?.linger?.kind === kind)?.id ??
    data.find((m) => !m?.linger?.kind && fallbackRe.test(String(m?.id ?? "")))
      ?.id ??
    "";
  const models = {
    chat: overrides.chatModel || byKind("llm", /qwen|llama|mistral|gpt|gemma/i),
    embedding: overrides.embedModel || byKind("embedding", /embed|bge/i),
    asr:
      overrides.asrModel ||
      byKind("audio_transcription", /funasr|sensevoice|whisper|asr/i),
    tts: overrides.ttsModel || byKind("audio_speech", /kokoro|tts|cosyvoice/i),
    ocr:
      data.find(
        (m) =>
          m?.linger?.capabilities?.ocr === true &&
          (!overrides.ocrModel || m.id === overrides.ocrModel),
      )?.id ?? "",
  };
  return { models, initialChatState: chatModelState(data, models.chat) };
}

function chatModelState(data, chatModelId) {
  if (!chatModelId) return null;
  const state = data.find((m) => m?.id === chatModelId)?.linger?.state;
  return typeof state === "string" && state.trim()
    ? state.trim().toLowerCase()
    : null;
}

async function pollChatModelState(baseUrl, apiKey, chatModelId, signal) {
  if (!chatModelId) return null;
  try {
    const resp = await localFetch(`${baseUrl}/v1/models`, {
      signal,
      headers: buildAuthHeaders(apiKey),
    });
    if (!resp.ok) return null;
    const doc = await resp.json();
    const data = Array.isArray(doc?.data) ? doc.data : [];
    return chatModelState(data, chatModelId);
  } catch {
    return null;
  }
}

// A run may finish between modalities. A deliberate end-of-window abort
// contributes no sample, unlike an unexpected EOF during a measured stream.
export async function probeUntil(deadlineMs, probe, ...args) {
  const remaining = Math.ceil(deadlineMs - performance.now());
  if (remaining <= 0) return null;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Math.min(remaining, 2_147_483_647),
  );
  try {
    const sample = await probe(...args, controller.signal);
    return controller.signal.aborted ? null : sample;
  } catch (err) {
    if (controller.signal.aborted) return null;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function chatGate({
  total,
  ok,
  cancelled,
  incomplete,
  ttftMs,
  tokPerSec,
}) {
  if (incomplete > 0) return "fail";
  const measured = total - cancelled;
  if (measured === 0) return "unmeasured";
  if (
    ok / measured < 1 - C9_2_SOAK_THRESHOLDS.maxNonCrashErrorRate ||
    ttftMs > C9_2_SOAK_THRESHOLDS.maxWarmTtftP50Ms
  )
    return "fail";
  if (!Number.isFinite(tokPerSec)) return "unmeasured";
  return tokPerSec >= C9_2_SOAK_THRESHOLDS.minDecodeTokPerSec ? "pass" : "fail";
}

export async function runChatProbe(
  baseUrl,
  apiKey,
  model,
  cancelMidStream,
  signal,
) {
  const started = performance.now();
  const controller = new AbortController();
  const body = JSON.stringify({
    model,
    stream: true,
    max_tokens: 64,
    messages: [
      {
        role: "user",
        content: cancelMidStream
          ? "CANCEL_MID_STREAM explain unified memory caching in detail."
          : "Reply with a short confirmation that local inference is healthy.",
      },
    ],
  });
  let ttftMs = null;
  let contentChunks = 0;
  let lastContentMs = null;
  const incomplete = {
    ok: false,
    cancelled: false,
    incomplete: true,
  };
  let completionTokens = null;
  let finished = false;
  try {
    const resp = await localFetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: buildAuthHeaders(apiKey, { "Content-Type": "application/json" }),
      body,
      signal: signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal,
    });
    if (!resp.ok || !resp.body) {
      return { ok: false, status: resp.status, cancelled: false };
    }
    // TCP chunks do not correspond to SSE frames. Neither role-only deltas nor
    // keepalives constitute a first token or a successful cancellation.
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of resp.body) {
      const arrived = performance.now() - started;
      pending += decoder.decode(chunk, { stream: true });
      const frames = pending.split(/\r?\n\r?\n/u);
      pending = frames.pop();
      if (pending.length > MIB) return incomplete;
      for (const frame of frames) {
        const data = frame
          .split(/\r?\n/u)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
          .trim();
        if (!data) continue;
        if (data === "[DONE]") {
          finished = true;
          break;
        }
        const event = JSON.parse(data);
        if (event.error) return incomplete;
        const count = event.usage?.completion_tokens;
        if (Number.isSafeInteger(count) && count > 0) completionTokens = count;
        const content = event.choices?.[0]?.delta?.content;
        if (typeof content !== "string" || !content) continue;
        ttftMs ??= arrived;
        lastContentMs = arrived;
        contentChunks++;
        if (cancelMidStream) {
          // Returning cancels the reader. Leave the abort to finally so it
          // cannot error the open stream while the iterator is closing.
          return { ok: true, cancelled: true, ttftMs };
        }
      }
      if (finished) break;
    }
    if (!finished || ttftMs === null) return incomplete;
    const decodeMs = lastContentMs - ttftMs;
    const postFirst = (completionTokens ?? contentChunks) - 1;
    return {
      ok: true,
      cancelled: false,
      ttftMs,
      durationMs: performance.now() - started,
      tokPerSec:
        decodeMs > 0 && postFirst > 0 ? (postFirst * 1000) / decodeMs : null,
    };
  } catch {
    return incomplete;
  } finally {
    controller.abort();
  }
}

const transportNames = new Set([
  "TimeoutError",
  "NetworkError",
  "AbortError",
  "HTTPParserError",
  "HeadersOverflowError",
]);

const transportCodes = new Set([
  "ERR_STREAM_PREMATURE_CLOSE",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_ABORTED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_HEADERS_OVERFLOW",
  "UND_ERR_TRAILERS_OVERFLOW",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
  "UND_ERR_RES_EXCEEDED_MAX_SIZE",
  "UND_ERR_RESPONSE_STATUS_CODE",
  "UND_ERR_DESTROYED",
  "UND_ERR_CLOSED",
  "Z_DATA_ERROR",
  "Z_BUF_ERROR",
  "Z_NEED_DICT",
  "Z_STREAM_ERROR",
  "Z_VERSION_ERROR",
]);

function isDecompressionWireCode(code) {
  if (typeof code !== "string") return false;
  if (code.startsWith("ZSTD_error_")) return true;
  // Node's Brotli decoder formats corrupt-stream libbrotli errors as
  // ERR__ERROR_FORMAT_* (and ERR__ERROR_DICTIONARY_NOT_SET). Keep caller
  // argument errors (ERR_BROTLI_INVALID_PARAM, ERR__ERROR_INVALID_ARGUMENTS)
  // outside this allowlist so programming bugs still propagate.
  return (
    code.startsWith("ERR__ERROR_FORMAT_") ||
    code === "ERR__ERROR_DICTIONARY_NOT_SET"
  );
}

// Classify network, undici wire, and response-decompression errors as failed
// exchanges counted against the 2% error budget. Keep programming bugs (e.g.
// UND_ERR_INVALID_ARG, ERR_BROTLI_INVALID_PARAM, plain TypeError,
// ReferenceError, RangeError, mixed-bug AggregateError) and HTTP redirect
// refusals (`redirect: "error"`, an intentional fail-closed security abort
// against off-loopback corpus exfiltration) propagating.
function isTransportError(err, depth = 0) {
  if (!err || depth > 3) return false;
  if (transportNames.has(err.name)) return true;
  if (transportCodes.has(err.code) || isDecompressionWireCode(err.code))
    return true;
  if (
    Array.isArray(err.errors) &&
    err.errors.length > 0 &&
    err.errors.every((inner) => isTransportError(inner, depth + 1))
  )
    return true;
  return isTransportError(err.cause, depth + 1);
}

// Count failed exchanges in the same denominator as HTTP failures. Keep
// deadlines with probeUntil, keep HTTP redirect refusal (`redirect: "error"`)
// as an intentional fail-closed security abort against off-loopback
// exfiltration, and let construction and scoring errors surface.
async function fetchSample(started, url, init, reader = "json") {
  let response;
  try {
    response = await localFetch(url, init);
    const latencyMs = performance.now() - started;
    if (!response.ok) return { ok: false, status: response.status, latencyMs };
    return { ok: true, latencyMs, data: await response[reader]() };
  } catch (err) {
    if (init.signal?.aborted) throw err;
    const badJson =
      response?.ok && reader === "json" && err?.name === "SyntaxError";
    if (!badJson && !isTransportError(err)) throw err;
    return { ok: false, latencyMs: performance.now() - started };
  }
}

async function runEmbeddingProbe(baseUrl, apiKey, model, signal) {
  const started = performance.now();
  const resp = await fetchSample(started, `${baseUrl}/v1/embeddings`, {
    signal,
    method: "POST",
    headers: buildAuthHeaders(apiKey, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      model,
      input:
        "24 GiB Apple Silicon unified memory multimodal gateway soak check",
    }),
  });
  if (!resp.ok) return resp;
  const { data: doc, latencyMs } = resp;
  const valid =
    Array.isArray(doc?.data) &&
    doc.data.length === 1 &&
    Array.isArray(doc.data[0]?.embedding) &&
    doc.data[0].embedding.length > 0;
  return { ok: valid, latencyMs };
}

export async function runAsrProbe(
  baseUrl,
  apiKey,
  model,
  audioBuf,
  filename,
  fixtureIdx,
  expectedText,
  isMock,
  signal,
) {
  const started = performance.now();
  const form = new FormData();
  form.set("model", model);
  form.set("response_format", "json");
  form.set(
    "file",
    new Blob([audioBuf], { type: "audio/wav" }),
    filename || "soak.wav",
  );
  const url = isMock
    ? `${baseUrl}/v1/audio/transcriptions?fixture=${fixtureIdx}`
    : `${baseUrl}/v1/audio/transcriptions`;
  const resp = await fetchSample(started, url, {
    signal,
    method: "POST",
    headers: buildAuthHeaders(apiKey),
    body: form,
  });
  if (!resp.ok) return { ...resp, wer: null };
  const { data: doc, latencyMs } = resp;
  const hasTextField = typeof doc?.text === "string";
  const text = hasTextField ? doc.text : "";
  const ok = hasTextField && (!expectedText || text.trim().length > 0);
  const wer =
    hasTextField && expectedText ? computeWER(expectedText, text) : null;
  return { ok, latencyMs, wer };
}

export function isValidWav(bytes) {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length < 44 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WAVE" ||
    bytes.readUInt32LE(4) !== bytes.length - 8
  )
    return false;
  let block = 0;
  let samples = false;
  for (let pos = 12; pos < bytes.length; ) {
    if (pos + 8 > bytes.length) return false;
    const kind = bytes.toString("latin1", pos, pos + 4);
    const size = bytes.readUInt32LE(pos + 4);
    pos += 8;
    const next = pos + size + (size % 2);
    if (next > bytes.length) return false;
    if (kind === "fmt ") {
      if (size < 16 || block) return false;
      const format = bytes.readUInt16LE(pos);
      const channels = bytes.readUInt16LE(pos + 2);
      const sampleRate = bytes.readUInt32LE(pos + 4);
      const bits = bytes.readUInt16LE(pos + 14);
      block = bytes.readUInt16LE(pos + 12);
      if (
        !channels ||
        !sampleRate ||
        !block ||
        !(
          (format === 1 && [8, 16, 24, 32].includes(bits)) ||
          (format === 3 && [32, 64].includes(bits))
        ) ||
        block !== (channels * bits) / 8 ||
        bytes.readUInt32LE(pos + 8) !== sampleRate * block
      )
        return false;
    } else if (kind === "data") {
      if (!block || !size || size % block !== 0) return false;
      samples = true;
    }
    pos = next;
  }
  return samples;
}

async function runTtsProbe(baseUrl, apiKey, model, signal) {
  const started = performance.now();
  const url = `${baseUrl}/v1/audio/speech`;
  const init = {
    signal,
    method: "POST",
    headers: buildAuthHeaders(apiKey, { "Content-Type": "application/json" }),
    body: JSON.stringify({
      model,
      input: "Local voice synthesis health check.",
      response_format: "wav",
    }),
  };
  const resp = await fetchSample(started, url, init, "arrayBuffer");
  if (!resp.ok) return resp;
  const { data, latencyMs } = resp;
  const bytes = Buffer.from(data);
  const validWav = isValidWav(bytes);
  return { ok: validWav, latencyMs, bytes: bytes.length };
}

async function runOcrProbe(
  baseUrl,
  apiKey,
  model,
  imageBuf,
  mimeType,
  filename,
  fixtureIdx,
  expectedText,
  encodingKind,
  isMock,
  signal,
) {
  const started = performance.now();
  let resp;
  const fixtureQuery = isMock ? `fixture=${fixtureIdx}` : "";
  const effectiveMime = mimeType || "image/png";
  const effectiveFilename = filename || "soak.png";
  if (encodingKind === "multipart") {
    const form = new FormData();
    form.set("model", model);
    form.set(
      "file",
      new Blob([imageBuf], { type: effectiveMime }),
      effectiveFilename,
    );
    const url = fixtureQuery
      ? `${baseUrl}/v1/ocr?${fixtureQuery}`
      : `${baseUrl}/v1/ocr`;
    resp = await fetchSample(started, url, {
      signal,
      method: "POST",
      headers: buildAuthHeaders(apiKey),
      body: form,
    });
  } else if (encodingKind === "json") {
    const url = fixtureQuery
      ? `${baseUrl}/v1/ocr?${fixtureQuery}`
      : `${baseUrl}/v1/ocr`;
    resp = await fetchSample(started, url, {
      signal,
      method: "POST",
      headers: buildAuthHeaders(apiKey, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        model,
        image_base64: imageBuf.toString("base64"),
        mime_type: effectiveMime,
      }),
    });
  } else {
    const params = new URLSearchParams({ model });
    if (isMock) params.set("fixture", String(fixtureIdx));
    const url = `${baseUrl}/v1/ocr?${params.toString()}`;
    resp = await fetchSample(started, url, {
      signal,
      method: "POST",
      headers: buildAuthHeaders(apiKey, { "Content-Type": effectiveMime }),
      body: imageBuf,
    });
  }
  if (!resp.ok) return { ...resp, cer: null };
  const { data: doc, latencyMs } = resp;
  const hasLines = Array.isArray(doc?.lines);
  const hasTextField = typeof doc?.text === "string";
  const text = hasTextField ? doc.text : "";
  const requireNonEmptyText = Boolean(expectedText);
  const ok =
    hasLines &&
    hasTextField &&
    (!requireNonEmptyText || text.trim().length > 0);
  const cer =
    hasTextField && expectedText ? computeCER(expectedText, text) : null;
  return { ok, latencyMs, cer };
}

function formatGateBadge(status) {
  if (status === "pass") return "PASS";
  if (status === "fail") return "FAIL";
  return "UNMEASURED";
}

export function formatMarkdownLedger(report) {
  const m = report.metrics;
  const g = report.gates;

  const ms = (value) => (value === null ? "N/A" : `${value} ms`);
  const ocrMeasuredText =
    m.ocr.total === 0
      ? "N/A (no OCR model discovered)"
      : m.ocr.meanCer === null
        ? `CER N/A (smoke only — pass --corpus-dir) · P50 ${ms(m.ocr.p50Ms)} (${m.ocr.ok}/${m.ocr.total})`
        : `CER ${m.ocr.meanCer} · P50 ${ms(m.ocr.p50Ms)} (${m.ocr.ok}/${m.ocr.total})`;

  const asrMeasuredText =
    m.asr.total === 0
      ? "N/A (no ASR model discovered)"
      : m.asr.meanWer === null
        ? `WER N/A (smoke only — pass --corpus-dir) · P50 ${ms(m.asr.p50Ms)} (${m.asr.ok}/${m.asr.total})`
        : `WER ${m.asr.meanWer} · P50 ${ms(m.asr.p50Ms)} (${m.asr.ok}/${m.asr.total})`;

  const memoryMeasuredText =
    m.memory.peakRssGiB === null
      ? "N/A (unmeasured — pass --target-pid <daemon_pid>)"
      : `${m.memory.peakRssGiB} GiB / ${m.memory.oomEvents === null ? "OOM unmeasured" : `${m.memory.oomEvents} OOM`} (${m.memory.scope})`;

  const crashMeasuredText =
    g.crashRecovery === "unmeasured"
      ? m.crashRecovery.fallbackRecoveries
        ? `N/A (exit-137 fallback recoveries: ${m.crashRecovery.fallbackRecoveries})`
        : "N/A (no managed SIGKILL observations)"
      : `${m.crashRecovery.recovered}/${m.crashRecovery.injected} recovered (epoch=${m.crashRecovery.finalEpoch}, staleRejected=${m.crashRecovery.staleEpochRejections})`;

  const orphansMeasuredText =
    m.orphans.count === null
      ? "N/A (unmeasured — requires managed teardown or --mode mock)"
      : `${m.orphans.count}`;

  const lines = [
    `# LingerX Local Multimodal Gateway 24 GiB Soak Ledger (${report.mode.toUpperCase()})`,
    "",
    `- **Generated**: ${report.timestamp}`,
    `- **Host**: ${report.host.arch} / ${report.host.cpus} cores / ${report.host.totalMemoryGiB} GiB RAM (${report.host.platform})`,
    `- **Duration**: ${report.durationSec}s (target ${report.targetDurationSec}s) · **Rounds**: ${report.roundsCompleted}`,
    `- **Overall Verdict**: **${report.verdict}** (fullPass=${report.passed}, smokePass=${report.smokePassed}${report.unmeasuredGates.length ? `, unmeasured=${report.unmeasuredGates.join(",")}` : ""})`,
    "",
    "## Hard Metric Gates (C9-2)",
    "",
    "| Metric | Measured | Gate | Status |",
    "| --- | --- | --- | --- |",
    `| Warm Chat TTFT (P50 / P95) | ${m.chat.ttftP50Ms === null ? "N/A (no completed chat)" : `${m.chat.ttftP50Ms} ms / ${m.chat.ttftP95Ms} ms`} | P50 <= ${report.thresholds.maxWarmTtftP50Ms} ms | ${formatGateBadge(g.chat)} |`,
    `| Chat Decode Throughput | ${m.chat.decodeTokPerSecAvg === null ? "N/A (no observed decode interval)" : `${m.chat.decodeTokPerSecAvg} tok/s (cancels: ${m.chat.cancelled})`} | >= ${report.thresholds.minDecodeTokPerSec} tok/s | ${formatGateBadge(g.chat)} |`,
    `| Embeddings Latency (P50 / P95) | ${m.embeddings.total === 0 ? "N/A (no embedding model)" : `${ms(m.embeddings.p50Ms)} / ${ms(m.embeddings.p95Ms)} (${m.embeddings.ok}/${m.embeddings.total})`} | error <= 2% | ${formatGateBadge(g.embeddings)} |`,
    `| Local OCR CER & Latency | ${ocrMeasuredText} | CER <= ${report.thresholds.maxOcrCer} | ${formatGateBadge(g.ocr)} |`,
    `| Local ASR WER & Latency | ${asrMeasuredText} | WER <= ${report.thresholds.maxAsrWer} | ${formatGateBadge(g.asr)} |`,
    `| Local TTS Latency | ${m.tts.total === 0 ? "N/A (no TTS model)" : `${ms(m.tts.p50Ms)} / ${ms(m.tts.p95Ms)} (${m.tts.ok}/${m.tts.total})`} | error <= 2% | ${formatGateBadge(g.tts)} |`,
    `| Peak RSS / OOM Events | ${memoryMeasuredText} | <= ${report.thresholds.maxPeakRssGiB} GiB & continuous target sampling | ${formatGateBadge(g.memory)} |`,
    `| SIGKILL Self-Heal & Epoch Fence | ${crashMeasuredText} | <= ${report.thresholds.maxSigkillRecoveryAttempts} attempts | ${formatGateBadge(g.crashRecovery)} |`,
    `| Post-Exit Orphan Processes | ${orphansMeasuredText} | === 0 | ${formatGateBadge(g.orphans)} |`,
    "",
    "## #1995 Hardware Fit Calibration Feedback (<= 24 GiB)",
    "",
    `- **LLM Eviction Rate**: ${report.hardwareFitFeedback.llmEvictionMeasured ? report.hardwareFitFeedback.llmEvictionRate : "N/A (unmeasured)"}`,
    "",
    "| Modality | Cold Start (ms) | Recommended 24 GiB Tier | Reasons |",
    "| --- | --- | --- | --- |",
    ...report.hardwareFitFeedback.recommendations.map(
      (rec) =>
        `| ${rec.modality} | ${rec.coldStartMs === null ? "N/A" : rec.coldStartMs} | ${rec.tier24GiB} | ${rec.reasons.length ? rec.reasons.join(", ") : "within_24gb_budget"} |`,
    ),
    "",
  ];
  return sanitizeLedgerText(lines.join("\n"));
}

/** Runs the full local multimodal soak benchmark in mock or live mode. */
export async function runMultimodalSoak(opts, deps = {}) {
  // Check both paths before discovery or startup. Nothing is reserved here.
  const platform = deps.platform ?? process.platform;
  const jsonPath =
    opts.jsonOut && (await ledgerDestination(opts.jsonOut, false));
  const markdownPath =
    opts.markdownOut && (await ledgerDestination(opts.markdownOut, false));
  if (ledgerPathsOverlap(jsonPath, markdownPath, platform))
    throw new Error("Ledger outputs must use distinct, non-overlapping paths");

  const sampleTree = deps.sampleProcessTree ?? sampleProcessTreeMetrics;
  const sampleVm = deps.sampleVmStat ?? sampleVmStatDarwin;
  const isMock = opts.mode === "mock";
  const startedAt = performance.now();
  const hostTotalBytes = os.totalmem();
  const hostTotalGiB = hostTotalBytes / GIB;
  const vmBefore = sampleVm();

  const loadedCorpus = opts.corpusDir
    ? await loadLabeledCorpus(opts.corpusDir)
    : { ocr: [], asr: [] };

  let mockGw = null;
  let orphanPids = [];

  const chatTtfts = [];
  const chatTps = [];
  let chatOk = 0;
  let chatCancelled = 0;
  let chatIncomplete = 0;
  let chatTotal = 0;
  const embedLat = [];
  let embedOk = 0;
  let embedTotal = 0;
  const asrLat = [];
  const asrWers = [];
  let asrOk = 0;
  let asrTotal = 0;
  const ttsLat = [];
  let ttsOk = 0;
  let ttsTotal = 0;
  const ocrLat = [];
  const ocrCers = [];
  let ocrOk = 0;
  let ocrTotal = 0;

  let clientPeakRssBytes = process.memoryUsage().rss;
  let measuredPeakRssBytes = null;
  let targetRootDisappeared = false;
  let missedTreeSample = false;
  let defunctTargetPids = [];
  const sigkillEvents = [];

  let chatStateObservations = 0;
  let llmEvictionTransitions = 0;

  const syntheticPngFixtures = OCR_QUALITY_CORPUS.map((_, idx) =>
    buildMinimalPngBuffer(32, 16, idx * 31),
  );
  const syntheticWavFixtures = ASR_QUALITY_CORPUS.map((_, idx) =>
    buildMinimalWavBuffer(0.2, 440 + idx * 110, 16_000),
  );

  // Verify --target-pid upfront in live mode so dead/invalid PIDs fail fast.
  let hasLiveTargetPidSampling = false;
  if (!isMock && opts.targetPids.length > 0) {
    const initialTree = sampleTree(opts.targetPids);
    if (!initialTree) {
      throw new Error(
        "Unable to sample --target-pid via ps; cannot measure live process-tree memory",
      );
    }
    if (initialTree.aliveRootPids.length === 0) {
      throw new Error(
        `None of the specified --target-pid values are running: ${opts.targetPids.join(", ")}`,
      );
    }
    targetRootDisappeared = initialTree.missingRootPids.length > 0;
    defunctTargetPids = [...initialTree.defunctPids];
    hasLiveTargetPidSampling = true;
    if (validRss(initialTree.totalRssBytes))
      measuredPeakRssBytes = initialTree.totalRssBytes;
    else missedTreeSample = true;
  }

  try {
    let baseUrl = opts.gatewayUrl;
    let apiKey = opts.apiKey;
    if (isMock) {
      mockGw = await startSupervisedMockGateway();
      baseUrl = mockGw.baseUrl;
      apiKey = mockGw.apiKey;
    }

    const { models, initialChatState } = await discoverModels(
      baseUrl,
      apiKey,
      opts,
    );
    // Discovery is the baseline even if the first workload exhausts the window.
    let prevChatState = initialChatState;
    if (prevChatState !== null) chatStateObservations += 1;
    // Give short runs their full sampling window after startup and discovery.
    const samplingStart = performance.now();
    const deadlineMs = samplingStart + opts.durationSec * 1000;
    const sigkillSchedule = [];
    for (let k = 1; k <= opts.sigkillCount; k += 1) {
      sigkillSchedule.push(
        samplingStart + (opts.durationSec * 1000 * k) / (opts.sigkillCount + 1),
      );
    }
    let nextKillIdx = 0;
    let round = 0;
    const ocrEncodings = ["multipart", "json", "raw"];

    while (performance.now() < deadlineMs) {
      // Inject scheduled SIGKILLs in mock mode to exercise real worker crash recovery.
      while (
        isMock &&
        performance.now() < deadlineMs &&
        nextKillIdx < sigkillSchedule.length &&
        (performance.now() >= sigkillSchedule[nextKillIdx] ||
          (round > 0 && performance.now() + 250 >= deadlineMs))
      ) {
        const res = await mockGw.injectSigkill();
        sigkillEvents.push(res);

        nextKillIdx += 1;
      }

      // 1. Chat streaming (every 3rd round exercises mid-stream client cancellation).
      if (models.chat) {
        const chatRes = await probeUntil(
          deadlineMs,
          runChatProbe,
          baseUrl,
          apiKey,
          models.chat,
          round % 3 === 1,
        );
        if (!chatRes) break;
        chatTotal += 1;
        if (chatRes.incomplete) chatIncomplete++;
        if (chatRes.ok) {
          if (chatRes.cancelled) {
            chatCancelled += 1;
          } else {
            chatOk += 1;
            chatTtfts.push(chatRes.ttftMs);
            if (Number.isFinite(chatRes.tokPerSec))
              chatTps.push(chatRes.tokPerSec);
          }
        }
      }

      // 2. Embeddings.
      if (models.embedding) {
        const embRes = await probeUntil(
          deadlineMs,
          runEmbeddingProbe,
          baseUrl,
          apiKey,
          models.embedding,
        );
        if (!embRes) break;
        embedTotal += 1;
        if (embRes.ok) {
          embedOk += 1;
          embedLat.push(embRes.latencyMs);
        }
      }

      // 3. Local ASR (multipart upload, JSON response, WER with a reference).
      if (models.asr) {
        let wavBuf;
        let wavName = "soak.wav";
        let asrIdx = round % ASR_QUALITY_CORPUS.length;
        let expectedText = null;
        if (loadedCorpus.asr.length > 0) {
          const item = loadedCorpus.asr[round % loadedCorpus.asr.length];
          wavBuf = item.buffer;
          wavName = item.filename;
          expectedText = item.expectedText;
        } else {
          wavBuf = syntheticWavFixtures[asrIdx];
          expectedText = isMock
            ? ASR_QUALITY_CORPUS[asrIdx].expectedText
            : null;
        }
        const asrRes = await probeUntil(
          deadlineMs,
          runAsrProbe,
          baseUrl,
          apiKey,
          models.asr,
          wavBuf,
          wavName,
          asrIdx,
          expectedText,
          isMock,
        );
        if (!asrRes) break;
        asrTotal += 1;
        if (asrRes.wer !== null) asrWers.push(asrRes.wer);
        if (asrRes.ok) {
          asrOk += 1;
          asrLat.push(asrRes.latencyMs);
        }
      }

      // 4. Local TTS (WAV header & payload integrity).
      if (models.tts) {
        const ttsRes = await probeUntil(
          deadlineMs,
          runTtsProbe,
          baseUrl,
          apiKey,
          models.tts,
        );
        if (!ttsRes) break;
        ttsTotal += 1;
        if (ttsRes.ok) {
          ttsOk += 1;
          ttsLat.push(ttsRes.latencyMs);
        }
      }

      // 5. Local OCR (cycling multipart, json base64, raw binary + CER when corpus/mock provides ground truth).
      if (models.ocr) {
        let imgBuf;
        let imgMime = "image/png";
        let imgName = "soak.png";
        let ocrIdx = round % OCR_QUALITY_CORPUS.length;
        let expectedText = null;
        if (loadedCorpus.ocr.length > 0) {
          const item = loadedCorpus.ocr[round % loadedCorpus.ocr.length];
          imgBuf = item.buffer;
          imgMime = item.mimeType;
          imgName = item.filename;
          expectedText = item.expectedText;
        } else {
          imgBuf = syntheticPngFixtures[ocrIdx];
          expectedText = isMock
            ? OCR_QUALITY_CORPUS[ocrIdx].expectedText
            : null;
        }
        const ocrRes = await probeUntil(
          deadlineMs,
          runOcrProbe,
          baseUrl,
          apiKey,
          models.ocr,
          imgBuf,
          imgMime,
          imgName,
          ocrIdx,
          expectedText,
          ocrEncodings[round % ocrEncodings.length],
          isMock,
        );
        if (!ocrRes) break;
        ocrTotal += 1;
        if (ocrRes.cer !== null) ocrCers.push(ocrRes.cer);
        if (ocrRes.ok) {
          ocrOk += 1;
          ocrLat.push(ocrRes.latencyMs);
        }
      }

      // Observe real primary LLM residency state from /v1/models when exposed.
      if (models.chat) {
        const observedState = await probeUntil(
          deadlineMs,
          pollChatModelState,
          baseUrl,
          apiKey,
          models.chat,
        );
        if (observedState === null && performance.now() >= deadlineMs) break;
        if (observedState !== null) {
          if (prevChatState === "loaded" && observedState !== "loaded") {
            llmEvictionTransitions += 1;
          }
          prevChatState = observedState;
          chatStateObservations += 1;
        }
      }

      const clientRss = process.memoryUsage().rss;
      if (clientRss > clientPeakRssBytes) clientPeakRssBytes = clientRss;

      if (isMock) {
        const workerRss = await probeUntil(
          deadlineMs,
          mockGw.sampleWorkerRssBytes,
        );
        if (workerRss === null && performance.now() >= deadlineMs) break;
        if (!validRss(workerRss)) missedTreeSample = true;
        else if (
          measuredPeakRssBytes === null ||
          workerRss > measuredPeakRssBytes
        ) {
          measuredPeakRssBytes = workerRss;
        }
      } else if (hasLiveTargetPidSampling) {
        const tree = sampleTree(opts.targetPids);
        if (!tree) {
          missedTreeSample = true;
        } else {
          if (tree.missingRootPids.length > 0) {
            targetRootDisappeared = true;
          }
          if (tree.defunctPids.length > 0) {
            defunctTargetPids = [
              ...new Set([...defunctTargetPids, ...tree.defunctPids]),
            ];
          }
          if (!validRss(tree.totalRssBytes)) missedTreeSample = true;
          else if (
            measuredPeakRssBytes === null ||
            tree.totalRssBytes > measuredPeakRssBytes
          ) {
            measuredPeakRssBytes = tree.totalRssBytes;
          }
        }
      }

      round += 1;
    }

    const recoverySummary = isMock
      ? mockGw.getRecoverySummary()
      : {
          currentEpoch: null,
          recoveryHistory: [],
          staleEpochRejections: null,
          spawnedPids: [],
        };

    if (mockGw) {
      const closed = await mockGw.close();
      orphanPids = closed.orphanPids;
      mockGw = null;
    }

    const vmAfter = sampleVm();
    const durationSec = roundNum((performance.now() - startedAt) / 1000, 2);
    const mean = (arr) =>
      arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
    const okRate = (ok, total) => (total === 0 ? 0 : ok / total);

    const chatTtftP50 = percentile(chatTtfts, 0.5);
    const chatTtftP95 = roundNum(percentile(chatTtfts, 0.95), 1);
    const chatDecodeAvg = chatTps.length ? mean(chatTps) : null;
    const meanOcrCer = ocrCers.length > 0 ? mean(ocrCers) : null;
    const meanAsrWer = asrWers.length > 0 ? mean(asrWers) : null;

    const peakRssGiB =
      measuredPeakRssBytes !== null
        ? roundNum(measuredPeakRssBytes / GIB, 3)
        : null;
    const peakRssMiB =
      measuredPeakRssBytes !== null
        ? roundNum(measuredPeakRssBytes / MIB, 1)
        : null;

    const llmEvictionRate =
      chatStateObservations >= 2
        ? llmEvictionTransitions / (chatStateObservations - 1)
        : null;

    const injectedCount = isMock ? sigkillEvents.length : 0;
    const recoveredCount = recoverySummary.recoveryHistory.filter(
      (event) => event.killed && event.fenced,
    ).length;
    const fallbackCount = recoverySummary.recoveryHistory.filter(
      (event) =>
        event.method === "sandbox_exit_137_fallback" &&
        event.signal === "exit_137" &&
        event.fenced,
    ).length;
    // A missing root is a continuity failure, not evidence of an OOM kill.
    // ps alone cannot attribute exits to memory pressure.
    const oomEvents = null;

    // Tri-state gate evaluation: "pass" | "fail" | "unmeasured" (zero false greens).
    const chatStatus = chatGate({
      total: chatTotal,
      ok: chatOk,
      cancelled: chatCancelled,
      incomplete: chatIncomplete,
      ttftMs: chatTtftP50,
      tokPerSec: chatDecodeAvg,
    });

    const embeddingsStatus =
      embedTotal === 0
        ? "unmeasured"
        : okRate(embedOk, embedTotal) >=
            1 - C9_2_SOAK_THRESHOLDS.maxNonCrashErrorRate
          ? "pass"
          : "fail";

    const asrConnectivityOk =
      asrTotal > 0 &&
      okRate(asrOk, asrTotal) >= 1 - C9_2_SOAK_THRESHOLDS.maxNonCrashErrorRate;
    const asrStatus =
      asrTotal === 0
        ? "unmeasured"
        : !asrConnectivityOk
          ? "fail"
          : meanAsrWer === null
            ? "unmeasured"
            : meanAsrWer <= C9_2_SOAK_THRESHOLDS.maxAsrWer + 1e-12
              ? "pass"
              : "fail";

    const ttsStatus =
      ttsTotal === 0
        ? "unmeasured"
        : okRate(ttsOk, ttsTotal) >=
            1 - C9_2_SOAK_THRESHOLDS.maxNonCrashErrorRate
          ? "pass"
          : "fail";

    const ocrConnectivityOk =
      ocrTotal > 0 &&
      okRate(ocrOk, ocrTotal) >= 1 - C9_2_SOAK_THRESHOLDS.maxNonCrashErrorRate;
    const ocrStatus =
      ocrTotal === 0
        ? "unmeasured"
        : !ocrConnectivityOk
          ? "fail"
          : meanOcrCer === null
            ? "unmeasured"
            : meanOcrCer <= C9_2_SOAK_THRESHOLDS.maxOcrCer + 1e-12
              ? "pass"
              : "fail";

    const memoryStatus =
      targetRootDisappeared ||
      measuredPeakRssBytes > C9_2_SOAK_THRESHOLDS.maxPeakRssGiB * GIB
        ? "fail"
        : measuredPeakRssBytes === null || missedTreeSample
          ? "unmeasured"
          : "pass";

    const crashRecoveryStatus =
      !isMock || opts.sigkillCount === 0
        ? "unmeasured"
        : injectedCount !== opts.sigkillCount ||
            recoverySummary.recoveryHistory.length !== injectedCount ||
            recoveredCount + fallbackCount !== injectedCount
          ? "fail"
          : fallbackCount
            ? "unmeasured"
            : "pass";

    const orphansStatus = isMock
      ? orphanPids.length <= C9_2_SOAK_THRESHOLDS.maxOrphanProcesses
        ? "pass"
        : "fail"
      : defunctTargetPids.length > 0
        ? "fail"
        : "unmeasured";

    const gates = {
      chat: chatStatus,
      embeddings: embeddingsStatus,
      asr: asrStatus,
      tts: ttsStatus,
      ocr: ocrStatus,
      memory: memoryStatus,
      crashRecovery: crashRecoveryStatus,
      orphans: orphansStatus,
    };

    const unmeasuredGates = Object.entries(gates)
      .filter(([, status]) => status === "unmeasured")
      .map(([name]) => name);
    const hasFailure = Object.values(gates).includes("fail");
    const verdict = hasFailure
      ? "FAIL"
      : unmeasuredGates.length > 0
        ? "INCOMPLETE_UNMEASURED"
        : "PASS";

    const hardwareFitFeedback = evaluateHardwareFitFeedback({
      hostMemoryGiB: hostTotalGiB,
      modalityStats: {
        chat: { coldStartMs: chatTtfts.length ? chatTtfts[0] : null },
        embeddings: { coldStartMs: embedLat.length ? embedLat[0] : null },
        asr: { coldStartMs: asrLat.length ? asrLat[0] : null },
        tts: { coldStartMs: ttsLat.length ? ttsLat[0] : null },
        ocr: { coldStartMs: ocrLat.length ? ocrLat[0] : null },
      },
      llmEvictionRate,
    });

    const report = {
      schemaVersion: 2,
      mode: opts.mode,
      timestamp: new Date().toISOString(),
      targetDurationSec: opts.durationSec,
      durationSec,
      roundsCompleted: round,
      endpoint: isMock ? "mock://127.0.0.1" : sanitizeLedgerText(baseUrl),
      models: Object.fromEntries(
        Object.entries(models).map(([kind, id]) => [
          kind,
          sanitizeLedgerText(id),
        ]),
      ),
      host: {
        platform: process.platform,
        arch: process.arch,
        cpus: os.cpus().length,
        totalMemoryGiB: roundNum(hostTotalGiB, 2),
      },
      thresholds: C9_2_SOAK_THRESHOLDS,
      gates,
      unmeasuredGates,
      verdict,
      passed: verdict === "PASS",
      smokePassed: !hasFailure,
      metrics: {
        chat: {
          total: chatTotal,
          ok: chatOk,
          cancelled: chatCancelled,
          incomplete: chatIncomplete,
          ttftP50Ms: chatTtfts.length ? roundNum(chatTtftP50, 1) : null,
          ttftP95Ms: chatTtfts.length ? chatTtftP95 : null,
          decodeTokPerSecAvg: chatTps.length
            ? roundNum(chatDecodeAvg, 2)
            : null,
          llmEvictionRate,
          llmStateObservations: chatStateObservations,
        },
        embeddings: {
          total: embedTotal,
          ok: embedOk,
          p50Ms: embedLat.length
            ? roundNum(percentile(embedLat, 0.5), 1)
            : null,
          p95Ms: embedLat.length
            ? roundNum(percentile(embedLat, 0.95), 1)
            : null,
        },
        asr: {
          total: asrTotal,
          ok: asrOk,
          connectivityPassed: asrConnectivityOk,
          qualityMeasured: meanAsrWer !== null,
          corpusSource: loadedCorpus.asr.length
            ? "corpus_dir"
            : isMock
              ? "mock_builtin"
              : "synthetic_smoke_only",
          p50Ms: asrLat.length ? roundNum(percentile(asrLat, 0.5), 1) : null,
          p95Ms: asrLat.length ? roundNum(percentile(asrLat, 0.95), 1) : null,
          meanWer: meanAsrWer === null ? null : roundNum(meanAsrWer, 6),
        },
        tts: {
          total: ttsTotal,
          ok: ttsOk,
          p50Ms: ttsLat.length ? roundNum(percentile(ttsLat, 0.5), 1) : null,
          p95Ms: ttsLat.length ? roundNum(percentile(ttsLat, 0.95), 1) : null,
        },
        ocr: {
          total: ocrTotal,
          ok: ocrOk,
          connectivityPassed: ocrConnectivityOk,
          qualityMeasured: meanOcrCer !== null,
          corpusSource: loadedCorpus.ocr.length
            ? "corpus_dir"
            : isMock
              ? "mock_builtin"
              : "synthetic_smoke_only",
          p50Ms: ocrLat.length ? roundNum(percentile(ocrLat, 0.5), 1) : null,
          p95Ms: ocrLat.length ? roundNum(percentile(ocrLat, 0.95), 1) : null,
          meanCer: meanOcrCer === null ? null : roundNum(meanOcrCer, 6),
        },
        memory: {
          scope: isMock
            ? "mock_supervisor_and_worker"
            : hasLiveTargetPidSampling
              ? "target_process_tree"
              : "unmeasured",
          monitoredRootPids: hasLiveTargetPidSampling ? opts.targetPids : [],
          targetRootDisappeared,
          missedTreeSample,
          clientPeakRssBytes,
          peakRssBytes: measuredPeakRssBytes,
          peakRssGiB,
          peakRssMiB,
          oomEvents,
          vmStatDelta:
            vmBefore && vmAfter
              ? {
                  swapouts: Math.max(0, vmAfter.swapouts - vmBefore.swapouts),
                  pageouts: Math.max(0, vmAfter.pageouts - vmBefore.pageouts),
                }
              : null,
        },
        crashRecovery: {
          measured: crashRecoveryStatus !== "unmeasured",
          fallbackRecoveries: fallbackCount,
          injected: injectedCount,
          recovered: recoveredCount,
          finalEpoch: recoverySummary.currentEpoch,
          staleEpochRejections: recoverySummary.staleEpochRejections,
          injectionMethods: [
            ...new Set(sigkillEvents.map((e) => e.method).filter(Boolean)),
          ],
          events: recoverySummary.recoveryHistory,
        },
        orphans: {
          scope: isMock
            ? "managed_mock_workers"
            : hasLiveTargetPidSampling
              ? "live_target_defunct_only"
              : "unmeasured",
          count: isMock
            ? orphanPids.length
            : defunctTargetPids.length > 0
              ? defunctTargetPids.length
              : null,
          pids: isMock ? orphanPids : defunctTargetPids,
        },
      },
      hardwareFitFeedback,
    };

    const markdown = formatMarkdownLedger(report);
    if (opts.jsonOut)
      await writeLedger(opts.jsonOut, serializeLedger(report) + "\n");
    if (opts.markdownOut) await writeLedger(opts.markdownOut, markdown);
    return { report, markdown };
  } finally {
    if (mockGw) {
      await mockGw.close();
    }
  }
}

function printUsage() {
  console.log(`Usage: node scripts/local-multimodal-soak.mjs [options]

Options:
  --mode <mock|live>         Run self-contained multi-process mock soak or live loopback gateway soak
  --mock                     Shorthand for --mode mock
  --gateway-url <url>        Live loopback Unified Gateway base URL (e.g. http://127.0.0.1:18789)
  --api-key <key>            Gateway Bearer key (defaults to LINGER_GATEWAY_API_KEY env var)
  --duration-sec <n>         Soak duration in seconds (default: 6 in mock, 14400 [4h] in live)
  --sigkill-count <n>        Mock crash-recovery injections, 0 through 3 (default: 3 in mock, 0 in live)
  --target-pid <pid[,pid2]>  Live daemon/worker root PID(s) to measure real process-tree RSS (live mode only)
  --corpus-dir <dir>         Directory with manifest.json + labeled OCR images / ASR wav clips for live CER/WER
  --format <both|json|markdown> Stdout output format (default: both)
  --json-out <path>          Create a new JSON report under the working or temporary directory
  --markdown-out <path>      Create a new Markdown ledger under the working or temporary directory
  -h, --help                 Show this help text

Exit codes:
  0 = PASS (all 8 gates measured and passed)
  1 = FAIL (one or more measured gates failed)
  2 = INCOMPLETE_UNMEASURED (0 failures, but one or more gates unmeasured)`);
}

if (import.meta.main) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    const { report, markdown } = await runMultimodalSoak(opts);
    if (opts.format === "json") {
      console.log(serializeLedger(report));
    } else if (opts.format === "markdown") {
      process.stdout.write(markdown);
    } else {
      process.stdout.write(markdown);
      console.log("\n```json");
      console.log(serializeLedger(report));
      console.log("```");
    }
    if (report.verdict === "FAIL") {
      process.exitCode = 1;
    } else if (report.verdict === "INCOMPLETE_UNMEASURED") {
      process.exitCode = 2;
    }
  } catch (err) {
    console.error(
      sanitizeLedgerText(err instanceof Error ? err.message : String(err)),
    );
    process.exitCode = 1;
  }
}
