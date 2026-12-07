import { z } from "zod";

import { hasControlChars } from "../navigation.js";

export type CaptureReason = "window_switch" | "visual_delta" | "manual";
export type ScreenRecallIndexingMode = "native_ocr" | "local_vlm";

export interface ActiveWindowInfo {
  readonly windowId: string;
  readonly appName: string;
  readonly windowTitle: string;
  readonly bundleId?: string;
  readonly isPrivate?: boolean;
}

export interface CapturedFrame {
  readonly window: ActiveWindowInfo;
  readonly capturedAtMs: number;
  readonly mimeType: "image/png" | "image/jpeg" | "image/webp";
  readonly imageBytes: Buffer;
  /** Optional downsampled 8x8 grayscale luminance vector (0..255) for fast perceptual delta checks. */
  readonly lumaGrid?: readonly number[];
  readonly width?: number;
  readonly height?: number;
}

export interface ScreenCapturer {
  getActiveWindow(): Promise<ActiveWindowInfo | null>;
  captureActiveWindow(window: ActiveWindowInfo): Promise<CapturedFrame | null>;
}

export interface PrivacyExclusionConfig {
  readonly blockedApps: readonly string[];
  readonly blockedTitlePatterns: readonly string[];
}

export type PrivacyBlockReason =
  | "disabled"
  | "paused"
  | "missing_metadata"
  | "builtin_app"
  | "builtin_private_window"
  | "builtin_sensitive_title"
  | "user_blocked_app"
  | "user_blocked_title";

export type PrivacyDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: PrivacyBlockReason;
      readonly matchedRule: string;
    };

export interface ExtractedVisionMetadata {
  readonly app_name: string;
  readonly window_title: string;
  readonly summary: string;
  readonly extracted_text: string;
  readonly visual_tags: readonly string[];
  readonly dominant_colors: readonly string[];
  readonly urls: readonly string[];
}

export interface RecallRecord extends ExtractedVisionMetadata {
  readonly id: string;
  readonly captured_at: string;
  readonly bundle_id?: string;
  readonly frame_hash: string;
  readonly raw_frame_path: string | null;
  readonly raw_frame_purged_at: string | null;
  readonly capture_reason: CaptureReason;
}

export interface ScreenRecallConfig {
  /** Strictly default-OFF: user must opt in explicitly. */
  readonly enabled: boolean;
  /** Poll cadence for checking window switches / visual delta (not blind recording). */
  readonly checkIntervalMs: number;
  /** Minimum ms between captures of the same window on visual changes. */
  readonly minCaptureGapMs: number;
  /** Minimum perceptual delta in [0.01, 1.0] required to trigger a same-window capture. */
  readonly visualDeltaThreshold: number;
  /** Rolling TTL for raw image files in hours. 0 = delete immediately after indexing. */
  readonly rawFrameRetentionHours: number;
  /** Maximum number of structured recall records retained locally. */
  readonly maxRecords: number;
  /**
   * Indexing strategy:
   * - `native_ocr` (default): zero-GPU on-device OCR (Apple Vision on macOS or
   *   configured loopback OCR) with deterministic metadata, avoiding 24 GB Mac
   *   Metal/unified-memory contention with local LLMs.
   * - `local_vlm`: opt-in loopback multimodal VLM semantic extraction.
   */
  readonly indexingMode: ScreenRecallIndexingMode;
  /** Loopback-only local VLM endpoint (OpenAI-compatible /v1/chat/completions). */
  readonly localVlmUrl: string;
  readonly localVlmModelId: string;
  /** Optional loopback-only dedicated local OCR endpoint. */
  readonly localOcrUrl: string | null;
  readonly inferenceTimeoutMs: number;
  readonly exclusions: PrivacyExclusionConfig;
}

export interface RecallSearchQuery {
  readonly query?: string;
  readonly appName?: string;
  readonly tag?: string;
  readonly color?: string;
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface RecallSearchResult {
  readonly items: readonly RecallRecord[];
  readonly total: number;
  readonly availableApps: readonly string[];
  readonly availableTags: readonly string[];
  readonly availableColors: readonly string[];
}

export interface RecallStats {
  readonly framesEvaluated: number;
  readonly framesCaptured: number;
  readonly skippedUnchanged: number;
  readonly skippedPrivacy: number;
  readonly rawFramesPurged: number;
  readonly recordsIndexed: number;
  readonly lastCapturedAt: string | null;
  readonly lastPurgedAt: string | null;
}

export interface CurrentScreenContext {
  readonly available: boolean;
  readonly captured_at: string | null;
  readonly app_name: string | null;
  readonly window_title: string | null;
  readonly summary: string | null;
  readonly extracted_text_excerpt: string | null;
  readonly visual_tags: readonly string[];
  readonly urls: readonly string[];
  readonly stale: boolean;
}

export interface BuiltinPrivacyCategory {
  readonly id: string;
  readonly label: string;
  readonly examples: readonly string[];
}

export interface ScreenRecallSnapshot {
  readonly config: ScreenRecallConfig;
  readonly paused: boolean;
  readonly pausedUntil: string | null;
  readonly running: boolean;
  readonly stats: RecallStats;
  readonly builtinProtections: readonly BuiltinPrivacyCategory[];
  readonly currentContext: CurrentScreenContext;
  readonly recentRecords: readonly RecallRecord[];
  readonly availableApps: readonly string[];
  readonly availableTags: readonly string[];
  readonly availableColors: readonly string[];
}

/**
 * Thrown whenever Screen Recall detects a non-loopback endpoint or path escape.
 * Enforces the 100% local zero-cloud-upload invariant at runtime.
 */
export class LocalOnlySecurityError extends Error {
  readonly code: "NON_LOOPBACK_ENDPOINT" | "PATH_OUTSIDE_ROOT";
  readonly target: string;

  constructor(
    code: "NON_LOOPBACK_ENDPOINT" | "PATH_OUTSIDE_ROOT",
    target: string,
    detail: string,
  ) {
    super(`Screen Recall local-only security violation (${detail}): ${target}`);
    this.name = "LocalOnlySecurityError";
    this.code = code;
    this.target = target;
  }
}

const LOOPBACK_IPV4_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

const MAX_LOOPBACK_URL_LENGTH = 2_048;

function redactErrorUrl(rawUrl: string): string {
  return rawUrl
    .replace(/([a-z][a-z0-9+.-]{0,15}:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .slice(0, 256);
}

/**
 * Validates that a URL targets strictly this computer's loopback interface
 * (`localhost`, `127.0.0.0/8`, or `::1`) without credentials.
 */
export function assertLoopbackOnlyUrl(rawUrl: string): URL {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_LOOPBACK_URL_LENGTH ||
    hasControlChars(rawUrl)
  ) {
    throw new LocalOnlySecurityError(
      "NON_LOOPBACK_ENDPOINT",
      redactErrorUrl(String(rawUrl)),
      "invalid URL",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LocalOnlySecurityError(
      "NON_LOOPBACK_ENDPOINT",
      redactErrorUrl(rawUrl),
      "invalid URL",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LocalOnlySecurityError(
      "NON_LOOPBACK_ENDPOINT",
      redactErrorUrl(rawUrl),
      `unsupported protocol ${parsed.protocol}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new LocalOnlySecurityError(
      "NON_LOOPBACK_ENDPOINT",
      redactErrorUrl(rawUrl),
      "embedded credentials rejected",
    );
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    LOOPBACK_IPV4_RE.test(host);
  if (!isLoopback) {
    throw new LocalOnlySecurityError(
      "NON_LOOPBACK_ENDPOINT",
      redactErrorUrl(rawUrl),
      `host "${host}" is not loopback`,
    );
  }
  return parsed;
}

export const DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL =
  "http://127.0.0.1:8000/v1/chat/completions";

/**
 * Validates a loopback-only local inference URL and normalizes base URLs
 * (`http://127.0.0.1:8000` or `http://127.0.0.1:8000/v1`) to
 * `/v1/chat/completions` while keeping URLs already ending in
 * `/chat/completions` unchanged.
 */
export function normalizeLoopbackChatCompletionsUrl(rawUrl: string): string {
  const parsed = assertLoopbackOnlyUrl(rawUrl);
  if (parsed.search || parsed.hash) {
    throw new LocalOnlySecurityError(
      "NON_LOOPBACK_ENDPOINT",
      redactErrorUrl(rawUrl),
      "query parameters and fragments rejected",
    );
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/u, "");
  const normalizedPath = trimmedPath.endsWith("/chat/completions")
    ? trimmedPath
    : trimmedPath.endsWith("/v1")
      ? `${trimmedPath}/chat/completions`
      : `${trimmedPath}/v1/chat/completions`;
  return `${parsed.origin}${normalizedPath}`;
}

/**
 * Resolves the default loopback VLM URL from `LINGER_LOCAL_INFERENCE_URL` ->
 * `OMLX_BASE_URL` (ignoring non-loopback or invalid values) -> unified oMLX
 * default `http://127.0.0.1:8000/v1/chat/completions`.
 */
export function resolveDefaultLocalVlmUrl(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidates = [
    env.LINGER_LOCAL_INFERENCE_URL?.trim(),
    env.OMLX_BASE_URL?.trim(),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return normalizeLoopbackChatCompletionsUrl(candidate);
    } catch {
      // Ignore non-loopback or malformed env overrides and fall back safely.
    }
  }
  return DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL;
}

export const privacyExclusionConfigSchema = z.object({
  blockedApps: z.array(z.string().trim().min(1).max(120)).max(200),
  blockedTitlePatterns: z.array(z.string().trim().min(1).max(200)).max(200),
});

export const screenRecallConfigSchema = z.object({
  enabled: z.boolean(),
  checkIntervalMs: z.number().int().min(1_000).max(300_000),
  minCaptureGapMs: z.number().int().min(500).max(300_000),
  visualDeltaThreshold: z.number().min(0.01).max(1),
  rawFrameRetentionHours: z.number().min(0).max(168),
  maxRecords: z.number().int().min(50).max(20_000),
  indexingMode: z.enum(["native_ocr", "local_vlm"]).default("native_ocr"),
  localVlmUrl: z.string().min(1),
  localVlmModelId: z.string().min(1).max(160),
  localOcrUrl: z.string().min(1).nullable(),
  inferenceTimeoutMs: z.number().int().min(1_000).max(120_000),
  exclusions: privacyExclusionConfigSchema,
});

export const DEFAULT_SCREEN_RECALL_CONFIG: ScreenRecallConfig = {
  enabled: false,
  checkIntervalMs: 5_000,
  minCaptureGapMs: 4_000,
  visualDeltaThreshold: 0.12,
  rawFrameRetentionHours: 24,
  maxRecords: 2_000,
  indexingMode: "native_ocr",
  localVlmUrl: DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  localVlmModelId: "auto",
  localOcrUrl: null,
  inferenceTimeoutMs: 15_000,
  exclusions: {
    blockedApps: [],
    blockedTitlePatterns: [],
  },
};

export function createDefaultScreenRecallConfig(
  env: NodeJS.ProcessEnv = process.env,
): ScreenRecallConfig {
  return {
    ...DEFAULT_SCREEN_RECALL_CONFIG,
    localVlmUrl: resolveDefaultLocalVlmUrl(env),
    exclusions: {
      blockedApps: [...DEFAULT_SCREEN_RECALL_CONFIG.exclusions.blockedApps],
      blockedTitlePatterns: [
        ...DEFAULT_SCREEN_RECALL_CONFIG.exclusions.blockedTitlePatterns,
      ],
    },
  };
}

export const EMPTY_RECALL_STATS: RecallStats = {
  framesEvaluated: 0,
  framesCaptured: 0,
  skippedUnchanged: 0,
  skippedPrivacy: 0,
  rawFramesPurged: 0,
  recordsIndexed: 0,
  lastCapturedAt: null,
  lastPurgedAt: null,
};
