import { spawn } from "node:child_process";

import type { CapturedFrame } from "./types.js";

const MAX_VISION_STDOUT_BYTES = 256 * 1024;
const MAX_VISION_TEXT_CHARS = 8_000;
const MIN_VISION_TIMEOUT_MS = 1_000;
const MAX_VISION_TIMEOUT_MS = 15_000;

/**
 * In-memory macOS Apple Vision OCR script invoked via `/usr/bin/osascript -l JavaScript`.
 * Reads base64-encoded PNG/JPEG/WebP image bytes from stdin so raw screenshots are
 * never written to temporary directories, runs `VNRecognizeTextRequest` on Apple
 * Silicon CPU/ANE with zero Metal LLM contention, and prints a JSON `{ lines }` payload.
 */
const APPLE_VISION_JXA_SCRIPT = [
  'ObjC.import("Foundation");',
  'ObjC.import("Vision");',
  "function run() {",
  "  var stdin = $.NSFileHandle.fileHandleWithStandardInput;",
  "  var raw = stdin.readDataToEndOfFile;",
  "  if (!raw || raw.length === 0) return JSON.stringify({ lines: [] });",
  "  var b64 = $.NSString.alloc.initWithDataEncoding(raw, $.NSUTF8StringEncoding);",
  "  if (!b64) return JSON.stringify({ lines: [] });",
  "  var imgData = $.NSData.alloc.initWithBase64EncodedStringOptions(b64, 1);",
  "  if (!imgData || imgData.length === 0) return JSON.stringify({ lines: [] });",
  "  var req = $.VNRecognizeTextRequest.alloc.init;",
  "  req.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;",
  "  req.usesLanguageCorrection = true;",
  '  req.recognitionLanguages = $(["zh-Hans", "zh-Hant", "en-US", "ja-JP"]);',
  "  var handler = $.VNImageRequestHandler.alloc.initWithDataOptions(imgData, $({}));",
  "  var err = Ref();",
  "  var ok = handler.performRequestsError($([req]), err);",
  "  var lines = [];",
  "  if (ok && req.results) {",
  "    var count = req.results.count;",
  "    for (var i = 0; i < count; i++) {",
  "      var obs = req.results.objectAtIndex(i);",
  "      var cands = obs.topCandidates(1);",
  "      if (cands && cands.count > 0) {",
  "        var text = ObjC.unwrap(cands.objectAtIndex(0).string);",
  "        if (typeof text === 'string' && text.length > 0) lines.push(text);",
  "      }",
  "    }",
  "  }",
  "  return JSON.stringify({ lines: lines });",
  "}",
].join("\n");

export interface NativeOcrRecognizer {
  readonly id: string;
  readonly supported: boolean;
  recognize(
    frame: Pick<CapturedFrame, "imageBytes" | "mimeType">,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string>;
}

export type AppleVisionProcessRunner = (
  base64Image: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<string>;

export interface AppleVisionOcrOptions {
  readonly platform?: NodeJS.Platform;
  readonly runProcess?: AppleVisionProcessRunner;
}

function defaultRunAppleVisionProcess(
  base64Image: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Apple Vision OCR aborted"));
      return;
    }

    const boundedTimeout = Math.max(
      MIN_VISION_TIMEOUT_MS,
      Math.min(MAX_VISION_TIMEOUT_MS, Math.round(timeoutMs)),
    );
    const child = spawn(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", APPLE_VISION_JXA_SCRIPT],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Child may already have exited.
      }
    };

    const onAbort = () => {
      killChild();
      fail(signal?.reason ?? new Error("Apple Vision OCR aborted"));
    };

    const timer = setTimeout(() => {
      killChild();
      finish("");
    }, boundedTimeout);
    timer.unref?.();

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_VISION_STDOUT_BYTES) {
        killChild();
        finish("");
        return;
      }
      stdoutChunks.push(chunk);
    });

    // Drain stderr so the child cannot stall on a full pipe.
    child.stderr.resume();

    child.on("error", () => {
      finish("");
    });

    child.on("close", (code) => {
      if (code !== 0) {
        finish("");
        return;
      }
      finish(Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"));
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if the child exited early.
    });
    child.stdin.end(base64Image, "utf8");
  });
}

function parseVisionLinesOutput(rawStdout: string): string {
  const trimmed = rawStdout.trim();
  if (!trimmed) return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || !("lines" in parsed)) {
      return "";
    }
    const rawLines = parsed.lines;
    if (!Array.isArray(rawLines)) return "";
    const lines = rawLines
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean);
    return lines.join("\n").slice(0, MAX_VISION_TEXT_CHARS);
  } catch {
    return "";
  }
}

function hasSupportedImageMagicBytes(bytes: Buffer): boolean {
  if (bytes.byteLength < 12) return false;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return true;
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return true;
  }
  return false;
}

/**
 * Creates a zero-GPU macOS Apple Vision OCR recognizer (`VNRecognizeTextRequest`).
 * Returns a no-op unsupported handle on non-macOS hosts.
 */
export function createAppleVisionOcr(
  options: AppleVisionOcrOptions = {},
): NativeOcrRecognizer {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return {
      id: "apple-vision",
      supported: false,
      recognize: async () => "",
    };
  }
  const runProcess = options.runProcess ?? defaultRunAppleVisionProcess;
  return {
    id: "apple-vision",
    supported: true,
    async recognize(frame, timeoutMs, signal) {
      signal?.throwIfAborted();
      if (!hasSupportedImageMagicBytes(frame.imageBytes)) return "";
      const base64Image = frame.imageBytes.toString("base64");
      const rawStdout = await runProcess(base64Image, timeoutMs, signal);
      signal?.throwIfAborted();
      return parseVisionLinesOutput(rawStdout);
    },
  };
}
