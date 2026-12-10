import { z } from "zod";

import { hasControlChars } from "../navigation.js";

export type SentinelSourceKind =
  | "clipboard"
  | "downloads"
  | "terminal"
  | "browser";

export type SentinelDecisionAction =
  | "ignore"
  | "quick_note_prompt"
  | "wake_another_me";

export type SentinelTriggerStatus = "pending" | "accepted" | "dismissed";

export interface ClipboardSignalPayload {
  readonly text: string;
  readonly length: number;
  readonly digest: string;
  readonly sourceApp?: string;
}

export type DownloadFileCategory =
  | "pdf"
  | "invoice"
  | "paper"
  | "archive"
  | "document"
  | "other";

export interface DownloadsSignalPayload {
  readonly fileName: string;
  readonly filePath: string;
  readonly extension: string;
  readonly sizeBytes: number;
  readonly category: DownloadFileCategory;
  readonly snippet?: string;
}

export interface TerminalSignalPayload {
  readonly address: string;
  readonly terminalName?: string;
  readonly cwd: string;
  readonly command?: string;
  readonly statusWord: string;
  readonly message?: string;
  readonly exitCode?: number | null;
  readonly signal?: number | null;
  readonly turn?: number;
}

export interface BrowserSignalPayload {
  readonly title: string;
  readonly url: string;
  readonly domain: string;
  readonly tabCount: number;
  readonly clusterLabel?: string;
  readonly dwellSeconds?: number;
}

interface SentinelEventBase {
  readonly id: string;
  readonly timestampMs: number;
  readonly fingerprint: string;
  readonly summary: string;
}

export interface ClipboardSentinelEvent extends SentinelEventBase {
  readonly source: "clipboard";
  readonly payload: ClipboardSignalPayload;
}

export interface DownloadsSentinelEvent extends SentinelEventBase {
  readonly source: "downloads";
  readonly payload: DownloadsSignalPayload;
}

export interface TerminalSentinelEvent extends SentinelEventBase {
  readonly source: "terminal";
  readonly payload: TerminalSignalPayload;
}

export interface BrowserSentinelEvent extends SentinelEventBase {
  readonly source: "browser";
  readonly payload: BrowserSignalPayload;
}

export type SentinelEvent =
  | ClipboardSentinelEvent
  | DownloadsSentinelEvent
  | TerminalSentinelEvent
  | BrowserSentinelEvent;

export interface QuietHoursConfig {
  readonly enabled: boolean;
  /** 24-hour local time "HH:MM", inclusive start. */
  readonly start: string;
  /** 24-hour local time "HH:MM", exclusive end. */
  readonly end: string;
}

export interface SentinelSourceSwitches {
  readonly clipboard: boolean;
  readonly downloads: boolean;
  readonly terminal: boolean;
  readonly browser: boolean;
}

export interface SentinelConfig {
  /** Master opt-in switch. Strictly false by default. */
  readonly enabled: boolean;
  /** Per-source opt-in switches. All false by default. */
  readonly sources: SentinelSourceSwitches;
  /** Loopback-only OpenAI-compatible local small model endpoint. */
  readonly localModelUrl: string;
  readonly localModelId: string;
  readonly modelTimeoutMs: number;
  readonly confidenceThreshold: number;
  readonly defaultRuleCooldownMs: number;
  readonly maxTriggersPerHour: number;
  readonly minTriggerGapMs: number;
  readonly quietHours: QuietHoursConfig;
  readonly maxLedgerEntries: number;
}

export interface SentinelRuleInput {
  readonly id: string;
  readonly name: string;
  readonly naturalCondition: string;
  readonly preferredAction: Exclude<SentinelDecisionAction, "ignore">;
  readonly enabled: boolean;
  readonly sources?: readonly SentinelSourceKind[];
  readonly cooldownMs?: number;
}

export interface FrequencyPredicate {
  readonly minOccurrences: number;
  readonly windowMs: number;
}

export interface CompiledRulePredicates {
  readonly sources: readonly SentinelSourceKind[];
  readonly keywords: readonly string[];
  readonly keywordGroups: readonly (readonly string[])[];
  readonly regexSources: readonly string[];
  readonly fileExtensions: readonly string[];
  readonly urlDomains: readonly string[];
  readonly requireTerminalError: boolean;
  readonly frequency?: FrequencyPredicate;
}

export interface CompiledRule {
  readonly id: string;
  readonly name: string;
  readonly naturalCondition: string;
  readonly preferredAction: Exclude<SentinelDecisionAction, "ignore">;
  readonly enabled: boolean;
  readonly cooldownMs: number;
  readonly predicates: CompiledRulePredicates;
  readonly systemPrompt: string;
  readonly compiledAt: string;
}

export interface CandidateMatch {
  readonly rule: CompiledRule;
  readonly matchedSignals: readonly string[];
  readonly recentOccurrences: number;
}

export interface ClassificationModelOutput {
  readonly decision: SentinelDecisionAction;
  readonly confidence: number;
  readonly suggestedAction: string;
  readonly reason: string;
}

export type EvaluationOutcome =
  | {
      readonly kind: "dropped_prefilter";
      readonly elapsedMs: number;
    }
  | {
      readonly kind: "suppressed_quiet_hours";
      readonly matchedRuleId: string;
    }
  | {
      readonly kind: "suppressed_cooldown";
      readonly matchedRuleId: string;
      readonly retryAfterMs: number;
    }
  | {
      readonly kind: "suppressed_rate_limit";
      readonly matchedRuleId: string;
    }
  | {
      readonly kind: "ignored_by_model";
      readonly matchedRuleId: string;
      readonly confidence: number;
      readonly reason: string;
    }
  | {
      readonly kind: "triggered";
      readonly trigger: SentinelTriggerRecord;
    };

export interface SentinelTriggerRecord {
  readonly id: string;
  readonly createdAt: string;
  readonly source: SentinelSourceKind;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly decision: Exclude<SentinelDecisionAction, "ignore">;
  readonly confidence: number;
  readonly summary: string;
  readonly suggestedAction: string;
  readonly reason: string;
  readonly matchedSignals: readonly string[];
  readonly status: SentinelTriggerStatus;
}

export interface SentinelStats {
  readonly eventsSeen: number;
  readonly silentlyDropped: number;
  readonly stage2Evaluated: number;
  readonly triggered: number;
  readonly quietHoursSuppressed: number;
  readonly cooldownSuppressed: number;
  readonly rateLimited: number;
  readonly cloudCallsAvoided: number;
  readonly lastEventAt: string | null;
  readonly lastTriggerAt: string | null;
}

export interface SentinelSnapshot {
  readonly config: SentinelConfig;
  readonly paused: boolean;
  readonly pausedUntil: string | null;
  readonly running: boolean;
  readonly activeSources: readonly SentinelSourceKind[];
  readonly supportedSources?: readonly SentinelSourceKind[];
  readonly rules: readonly CompiledRule[];
  readonly stats: SentinelStats;
  readonly recentTriggers: readonly SentinelTriggerRecord[];
}

export interface SignalCollector {
  readonly source: SentinelSourceKind;
  start(emit: (event: SentinelEvent) => void): void | Promise<void>;
  stop(): void | Promise<void>;
}

/** Raised when a configured sentinel model endpoint violates loopback-only policy. */
export class LoopbackEndpointError extends Error {
  readonly code = "NON_LOOPBACK_ENDPOINT";
  readonly url: string;

  constructor(url: string, reason: string) {
    super(`Ambient Sentinel refuses non-loopback endpoint (${reason}): ${url}`);
    this.name = "LoopbackEndpointError";
    this.url = url;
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
 * (`localhost`, `127.0.0.0/8`, or `::1`) over HTTP(S) without embedded credentials.
 */
export function assertLoopbackUrl(rawUrl: string): URL {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_LOOPBACK_URL_LENGTH ||
    hasControlChars(rawUrl)
  ) {
    throw new LoopbackEndpointError(
      redactErrorUrl(String(rawUrl)),
      "invalid URL",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LoopbackEndpointError(redactErrorUrl(rawUrl), "invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LoopbackEndpointError(
      redactErrorUrl(rawUrl),
      `unsupported protocol ${parsed.protocol}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new LoopbackEndpointError(
      redactErrorUrl(rawUrl),
      "embedded credentials not allowed",
    );
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    LOOPBACK_IPV4_RE.test(host);
  if (!isLoopback) {
    throw new LoopbackEndpointError(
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
  const parsed = assertLoopbackUrl(rawUrl);
  if (parsed.search || parsed.hash) {
    throw new LoopbackEndpointError(
      redactErrorUrl(rawUrl),
      "query parameters and fragments not allowed",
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
 * Resolves the default loopback Sentinel classifier URL from
 * `LINGER_LOCAL_INFERENCE_URL` -> `OMLX_BASE_URL` (ignoring non-loopback or
 * invalid values) -> unified oMLX default
 * `http://127.0.0.1:8000/v1/chat/completions`.
 */
export function resolveDefaultLocalModelUrl(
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

export const sentinelSourceSchema = z.enum([
  "clipboard",
  "downloads",
  "terminal",
  "browser",
]);

export const quietHoursSchema = z.object({
  enabled: z.boolean(),
  start: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  end: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
});

export const sentinelConfigSchema = z.object({
  enabled: z.boolean(),
  sources: z.object({
    clipboard: z.boolean(),
    downloads: z.boolean(),
    terminal: z.boolean(),
    browser: z.boolean(),
  }),
  localModelUrl: z.string().min(1),
  localModelId: z.string().min(1).max(160),
  modelTimeoutMs: z.number().int().min(500).max(60_000),
  confidenceThreshold: z.number().min(0).max(1),
  defaultRuleCooldownMs: z
    .number()
    .int()
    .min(0)
    .max(24 * 60 * 60 * 1000),
  maxTriggersPerHour: z.number().int().min(1).max(200),
  minTriggerGapMs: z
    .number()
    .int()
    .min(0)
    .max(60 * 60 * 1000),
  quietHours: quietHoursSchema,
  maxLedgerEntries: z.number().int().min(10).max(1000),
});

export const sentinelRuleInputSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().trim().min(1).max(120),
  naturalCondition: z.string().trim().min(3).max(500),
  preferredAction: z.enum(["quick_note_prompt", "wake_another_me"]),
  enabled: z.boolean(),
  sources: z.array(sentinelSourceSchema).optional(),
  cooldownMs: z
    .number()
    .int()
    .min(0)
    .max(24 * 60 * 60 * 1000)
    .optional(),
});

export const DEFAULT_SENTINEL_CONFIG: SentinelConfig = {
  enabled: false,
  sources: {
    clipboard: false,
    downloads: false,
    terminal: false,
    browser: false,
  },
  localModelUrl: DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  localModelId: "auto",
  modelTimeoutMs: 6_000,
  confidenceThreshold: 0.65,
  defaultRuleCooldownMs: 5 * 60_000,
  maxTriggersPerHour: 12,
  minTriggerGapMs: 30_000,
  quietHours: {
    enabled: false,
    start: "22:00",
    end: "08:00",
  },
  maxLedgerEntries: 200,
};

export function createDefaultSentinelConfig(
  env: NodeJS.ProcessEnv = process.env,
): SentinelConfig {
  return {
    ...DEFAULT_SENTINEL_CONFIG,
    localModelUrl: resolveDefaultLocalModelUrl(env),
    sources: { ...DEFAULT_SENTINEL_CONFIG.sources },
    quietHours: { ...DEFAULT_SENTINEL_CONFIG.quietHours },
  };
}

export const EMPTY_SENTINEL_STATS: SentinelStats = {
  eventsSeen: 0,
  silentlyDropped: 0,
  stage2Evaluated: 0,
  triggered: 0,
  quietHoursSuppressed: 0,
  cooldownSuppressed: 0,
  rateLimited: 0,
  cloudCallsAvoided: 0,
  lastEventAt: null,
  lastTriggerAt: null,
};
