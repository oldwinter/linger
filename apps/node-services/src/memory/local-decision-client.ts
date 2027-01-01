import { memoryLogger } from "./run-telemetry.js";
import {
  isExplicitlyDisabledFlag,
  OMLXDescriptorWatcher,
  type OMLXRuntimeDescriptor,
} from "./local-retrieval-client.js";
import { truncateUtf16 } from "../text-truncate.js";

export const DEFAULT_LOCAL_DECISION_MODEL = "clef-flash-4bit";
export const DEFAULT_LOCAL_DECISION_TIMEOUT_MS = 4_000;
export const DEFAULT_LOCAL_DECISION_CONCURRENCY = 2;
export const DEFAULT_LOCAL_DECISION_BREAKER_THRESHOLD = 3;
export const DEFAULT_LOCAL_DECISION_BREAKER_COOLDOWN_MS = 30_000;
export const MAX_DECISION_TEXT_CHARS = 4_000;
export const MAX_LOCAL_DECISION_RESPONSE_BYTES = 256 * 1024;

const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
const IPV4_LINK_LOCAL_RE =
  /^169\.254\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
const IPV6_LINK_LOCAL_RE = /^fe[89ab][0-9a-f]:/iu;
const FORBIDDEN_RECORD_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Local decision response exceeded ${maxBytes} byte limit`);
    this.name = "ResponseTooLargeError";
  }
}

export const MEMORY_DECISION_LABELS = [
  "current",
  "superseded",
  "conflict",
  "unrelated",
] as const;

export type MemoryDecisionLabel = (typeof MEMORY_DECISION_LABELS)[number];

export const MEMORY_RELEVANCE_LEVELS = [
  "unrelated",
  "weak",
  "relevant",
  "strong",
] as const;

const OMLX_CACHE_STORE_HEADER = "X-oMLX-Cache-Store";
const OMLX_CACHE_STORE_OFF = "off";

const MEMORY_STATUS_CRITERIA: Record<MemoryDecisionLabel, string> = {
  current:
    "existing_memory remains accurate, confirmed, or consistent with candidate_evidence",
  superseded:
    "candidate_evidence records a newer update or change that replaces existing_memory",
  conflict:
    "candidate_evidence directly contradicts existing_memory without a clear superseding timeline",
  unrelated:
    "candidate_evidence addresses a different topic or entity than existing_memory",
};

export interface SystemOneChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string | null>;
}

export interface SystemOneScoreQuestion {
  type: "score";
  instructions: string;
  criteria: readonly string[];
}

export interface SystemOneNoulQuestion {
  type: "noul";
  instructions: string;
  criteria?: Record<string, string | null> | null;
}

export type SystemOneQuestion =
  | SystemOneChoiceQuestion
  | SystemOneScoreQuestion
  | SystemOneNoulQuestion;

export interface SystemOneRequest {
  state: string | Record<string, unknown>;
  questions: Record<string, SystemOneQuestion>;
  model?: string;
}

export interface SystemOneChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
}

export interface SystemOneScoreAnswer {
  type: "score";
  score: number;
  probabilities?: Record<string, number>;
}

export interface SystemOneNoulAnswer {
  type: "noul";
  noul: number;
}

export type SystemOneAnswer =
  | SystemOneChoiceAnswer
  | SystemOneScoreAnswer
  | SystemOneNoulAnswer;

export interface SystemOneUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface SystemOneResponse {
  answers: Record<string, SystemOneAnswer>;
  usage?: SystemOneUsage;
}

export interface LocalDecisionConfig {
  enabled: boolean;
  baseUrl?: string;
  apiKey?: string;
  decisionModel?: string;
  timeoutMs?: number;
  maxConcurrency?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownMs?: number;
  allowRemoteHost?: boolean;
  /** Optional path to the daemon-written `omlx-runtime.json` v1 descriptor. */
  descriptorFile?: string;
  /** Minimum cooldown (ms) between lazy `mtime` stat checks on `descriptorFile`. */
  descriptorRefreshIntervalMs?: number;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  /** Live MemoryArbiter yield probe (`<100ms`); skips oMLX forward passes without tripping circuit breaker. */
  isMemoryArbiterYielded?: () => boolean;
}

export interface MemoryDecisionInput {
  existingMemory: string;
  candidateEvidence: string;
  subject?: string;
  existingDate?: string;
  candidateDate?: string;
}

export interface MemoryDecisionResult {
  label: MemoryDecisionLabel;
  confidence: number;
  probabilities: Record<MemoryDecisionLabel, number>;
  /** Normalized relevance in [0, 1] derived from the System-1 `score` readout. */
  relevanceScore?: number;
  /** Raw expected 0-indexed score level in [0, MEMORY_RELEVANCE_LEVELS.length - 1]. */
  relevanceLevel?: number;
  usage?: SystemOneUsage;
}

export interface MemoryDecisionEntry {
  id: string;
  text: string;
  date?: string;
  subject?: string;
}

export interface MemoryEntryDecision {
  id: string;
  decision: MemoryDecisionResult | null;
}

export interface MemoryDecisionSummary {
  decisions: MemoryEntryDecision[];
  current: MemoryEntryDecision[];
  superseded: MemoryEntryDecision[];
  conflict: MemoryEntryDecision[];
  unrelated: MemoryEntryDecision[];
  degraded: boolean;
}

interface RawSystemOnePayload {
  answers?: unknown;
  results?: unknown;
  usage?: unknown;
}

function isBlockedMetadataOrLinkLocalHost(hostname: string): boolean {
  const bare = hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "");
  if (!bare) return true;
  if (
    bare === "0.0.0.0" ||
    bare === "::" ||
    bare === "0:0:0:0:0:0:0:0" ||
    bare === "metadata.google.internal" ||
    bare === "metadata.goog" ||
    bare.endsWith(".metadata.google.internal") ||
    bare === "instance-data" ||
    bare === "fd00:ec2::254" ||
    bare === "100.100.100.200" ||
    bare === "::ffff:6464:64c8" ||
    bare === "::ffff:100.100.100.200" ||
    bare.startsWith("::ffff:a9fe:") ||
    bare.startsWith("::ffff:169.254.")
  ) {
    return true;
  }
  return IPV4_LINK_LOCAL_RE.test(bare) || IPV6_LINK_LOCAL_RE.test(bare);
}

function normalizeLoopbackBaseUrl(
  rawUrl: string,
  allowRemoteHost: boolean,
): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    return undefined;
  }
  if (!allowRemoteHost) {
    if (parsed.protocol !== "http:") return undefined;
    const isLoopback =
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      IPV4_LOOPBACK_RE.test(host);
    if (!isLoopback) return undefined;
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "").replace(/\/v1$/u, "");
  return `${parsed.origin}${cleanPath}`;
}

async function readBoundedJson<T>(
  response: Response,
  maxBytes: number,
): Promise<T> {
  const contentLength = response.headers?.get("content-length");
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new ResponseTooLargeError(maxBytes);
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ResponseTooLargeError(maxBytes);
        }
        chunks.push(
          Buffer.from(value.buffer, value.byteOffset, value.byteLength),
        );
      }
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8")) as T;
  }
  if (typeof response.text === "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ResponseTooLargeError(maxBytes);
    }
    return JSON.parse(text) as T;
  }
  return (await response.json()) as T;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min = 1,
  max = 120_000,
): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

function parseEnabledFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isMemoryDecisionLabel(value: string): value is MemoryDecisionLabel {
  return (MEMORY_DECISION_LABELS as readonly string[]).includes(value);
}

function parseProbabilityMap(raw: unknown): Record<string, number> | undefined {
  if (isPlainRecord(raw)) {
    const out: Record<string, number> = {};
    let count = 0;
    for (const [key, value] of Object.entries(raw)) {
      if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      if (value < 0 || value > 1.0001) continue;
      out[key] = Math.min(1, Math.max(0, value));
      count += 1;
    }
    return count > 0 ? out : undefined;
  }
  // oMLX /v1/decisions-bridged score responses may return an array of
  // { value, label, probability } entries.
  if (Array.isArray(raw)) {
    const out: Record<string, number> = {};
    let count = 0;
    for (const entry of raw) {
      if (!isPlainRecord(entry)) continue;
      const label =
        typeof entry.label === "string" && entry.label.trim()
          ? entry.label.trim()
          : typeof entry.value === "number" && Number.isFinite(entry.value)
            ? String(entry.value)
            : undefined;
      const prob = entry.probability;
      if (
        !label ||
        FORBIDDEN_RECORD_KEYS.has(label) ||
        typeof prob !== "number" ||
        !Number.isFinite(prob) ||
        prob < 0 ||
        prob > 1.0001
      ) {
        continue;
      }
      out[label] = Math.min(1, Math.max(0, prob));
      count += 1;
    }
    return count > 0 ? out : undefined;
  }
  return undefined;
}

function parseSystemOneUsage(raw: unknown): SystemOneUsage | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const inputTokens =
    typeof raw.input_tokens === "number" && Number.isFinite(raw.input_tokens)
      ? Math.max(0, Math.trunc(raw.input_tokens))
      : typeof raw.prompt_tokens === "number" &&
          Number.isFinite(raw.prompt_tokens)
        ? Math.max(0, Math.trunc(raw.prompt_tokens))
        : undefined;
  const outputTokens =
    typeof raw.output_tokens === "number" && Number.isFinite(raw.output_tokens)
      ? Math.max(0, Math.trunc(raw.output_tokens))
      : typeof raw.completion_tokens === "number" &&
          Number.isFinite(raw.completion_tokens)
        ? Math.max(0, Math.trunc(raw.completion_tokens))
        : 0;
  if (inputTokens === undefined) return undefined;
  return { inputTokens, outputTokens };
}

function parseSystemOneAnswer(raw: unknown): SystemOneAnswer | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const kind = raw.type;
  if (kind === "choice" || typeof raw.choice === "string") {
    const probabilities = parseProbabilityMap(raw.probabilities) ?? {};
    let choice = typeof raw.choice === "string" ? raw.choice.trim() : "";
    if (!choice) {
      let bestKey = "";
      let bestProb = -1;
      for (const [key, prob] of Object.entries(probabilities)) {
        if (prob > bestProb) {
          bestProb = prob;
          bestKey = key;
        }
      }
      choice = bestKey;
    }
    if (!choice) return undefined;
    return {
      type: "choice",
      choice,
      probabilities,
    };
  }
  if (kind === "score" || typeof raw.score === "number") {
    if (typeof raw.score !== "number" || !Number.isFinite(raw.score)) {
      return undefined;
    }
    const probabilities = parseProbabilityMap(raw.probabilities);
    return {
      type: "score",
      score: raw.score,
      ...(probabilities ? { probabilities } : {}),
    };
  }
  if (kind === "noul" || typeof raw.noul === "number") {
    if (
      typeof raw.noul !== "number" ||
      !Number.isFinite(raw.noul) ||
      raw.noul < 0 ||
      raw.noul > 1.0001
    ) {
      return undefined;
    }
    return {
      type: "noul",
      noul: Math.min(1, Math.max(0, raw.noul)),
    };
  }
  return undefined;
}

function normalizeMemoryProbabilities(answer: SystemOneChoiceAnswer): {
  label: MemoryDecisionLabel;
  confidence: number;
  probabilities: Record<MemoryDecisionLabel, number>;
} | null {
  const probs: Record<MemoryDecisionLabel, number> = {
    current: 0,
    superseded: 0,
    conflict: 0,
    unrelated: 0,
  };
  let hasAnyProb = false;
  for (const label of MEMORY_DECISION_LABELS) {
    const value = Object.hasOwn(answer.probabilities, label)
      ? answer.probabilities[label]
      : undefined;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      probs[label] = Math.min(1, value);
      hasAnyProb = true;
    }
  }

  const normalizedChoice = answer.choice.trim().toLowerCase();
  let label: MemoryDecisionLabel | undefined = isMemoryDecisionLabel(
    normalizedChoice,
  )
    ? normalizedChoice
    : undefined;

  if (!label && hasAnyProb) {
    let best: MemoryDecisionLabel = "unrelated";
    let bestScore = -1;
    for (const candidate of MEMORY_DECISION_LABELS) {
      if (probs[candidate] > bestScore) {
        bestScore = probs[candidate];
        best = candidate;
      }
    }
    label = best;
  }

  if (!label) return null;

  if (!hasAnyProb) {
    probs[label] = 1;
  }
  const confidence = probs[label];
  return {
    label,
    confidence,
    probabilities: probs,
  };
}

/**
 * Zero-decode TypeSafe System-1 HTTP client targeting oMLX `POST /v1/systemone`.
 *
 * Uses a single forward prefill pass (`output_tokens = 0`) with `choice` and
 * `score` readouts to classify whether an existing memory entry is `current`,
 * `superseded`, in `conflict`, or `unrelated` with respect to new evidence.
 *
 * Built for 100% graceful degradation: when disabled, unreachable, timed out,
 * or returning invalid payloads, callers receive `null` (or `degraded: true`)
 * without throwing, while a short-lived circuit breaker keeps Memory latency flat.
 */
export class LocalDecisionClient {
  readonly #configEnabled: boolean;
  readonly #hasStaticBaseUrl: boolean;
  readonly #staticBaseUrl: string | undefined;
  readonly #staticApiKey: string | undefined;
  readonly #staticDecisionModel: string | undefined;
  readonly #descriptorWatcher: OMLXDescriptorWatcher | undefined;
  readonly #timeoutMs: number;
  readonly #maxConcurrency: number;
  readonly #breakerThreshold: number;
  readonly #breakerCooldownMs: number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #isYielded: () => boolean;

  #enabled = false;
  #baseUrl: string | undefined;
  #apiKey: string | undefined;
  #decisionModel: string = DEFAULT_LOCAL_DECISION_MODEL;
  #consecutiveFailures = 0;
  #circuitOpenUntil = 0;
  #inFlight = 0;

  constructor(config: LocalDecisionConfig) {
    this.#now = config.now ?? Date.now;
    this.#fetch = config.fetch ?? globalThis.fetch;
    this.#isYielded = config.isMemoryArbiterYielded ?? (() => false);
    this.#configEnabled = Boolean(config.enabled);
    const allowRemoteHost = config.allowRemoteHost === true;
    this.#hasStaticBaseUrl = Boolean(config.baseUrl?.trim());
    this.#staticBaseUrl = config.baseUrl
      ? normalizeLoopbackBaseUrl(config.baseUrl, allowRemoteHost)
      : undefined;
    this.#staticApiKey = config.apiKey?.trim() || undefined;
    this.#staticDecisionModel = config.decisionModel?.trim() || undefined;
    const descriptorPath = config.descriptorFile?.trim();
    this.#descriptorWatcher = descriptorPath
      ? new OMLXDescriptorWatcher({
          descriptorPath,
          allowRemoteHost,
          refreshIntervalMs: config.descriptorRefreshIntervalMs,
          now: this.#now,
        })
      : undefined;

    this.#timeoutMs = Math.max(
      50,
      Math.trunc(config.timeoutMs ?? DEFAULT_LOCAL_DECISION_TIMEOUT_MS),
    );
    this.#maxConcurrency = Math.max(
      1,
      Math.min(
        8,
        Math.trunc(config.maxConcurrency ?? DEFAULT_LOCAL_DECISION_CONCURRENCY),
      ),
    );
    this.#breakerThreshold = Math.max(
      1,
      Math.trunc(
        config.circuitBreakerThreshold ??
          DEFAULT_LOCAL_DECISION_BREAKER_THRESHOLD,
      ),
    );
    this.#breakerCooldownMs = Math.max(
      100,
      Math.trunc(
        config.circuitBreakerCooldownMs ??
          DEFAULT_LOCAL_DECISION_BREAKER_COOLDOWN_MS,
      ),
    );

    if (this.#descriptorWatcher) {
      this.#applyDescriptor(this.#descriptorWatcher.refresh(true).descriptor);
    } else {
      this.#baseUrl = this.#staticBaseUrl;
      this.#apiKey = this.#staticApiKey;
      this.#decisionModel =
        this.#staticDecisionModel || DEFAULT_LOCAL_DECISION_MODEL;
      this.#enabled = Boolean(this.#configEnabled && this.#baseUrl);
    }
  }

  #maybeRefreshDescriptor(): void {
    if (!this.#descriptorWatcher) return;
    const { changed, descriptor } = this.#descriptorWatcher.refresh(false);
    if (changed) {
      this.#applyDescriptor(descriptor);
      this.resetCircuit();
    }
  }

  #applyDescriptor(descriptor: OMLXRuntimeDescriptor | undefined): void {
    if (!descriptor) {
      if (this.#staticBaseUrl && this.#staticDecisionModel) {
        this.#baseUrl = this.#staticBaseUrl;
        this.#apiKey = this.#staticApiKey;
        this.#decisionModel = this.#staticDecisionModel;
        this.#enabled = this.#configEnabled;
      } else {
        this.#baseUrl = undefined;
        this.#apiKey = undefined;
        this.#decisionModel =
          this.#staticDecisionModel || DEFAULT_LOCAL_DECISION_MODEL;
        this.#enabled = false;
      }
      return;
    }

    this.#baseUrl = this.#hasStaticBaseUrl
      ? this.#staticBaseUrl
      : descriptor.baseUrl;
    this.#apiKey = this.#staticApiKey ?? descriptor.apiKey;
    const resolvedModel =
      this.#staticDecisionModel ??
      descriptor.decisionModel ??
      descriptor.chatModel;
    this.#decisionModel = resolvedModel ?? DEFAULT_LOCAL_DECISION_MODEL;
    this.#enabled = Boolean(
      this.#configEnabled && this.#baseUrl && resolvedModel,
    );
  }

  get enabled(): boolean {
    this.#maybeRefreshDescriptor();
    return this.#enabled;
  }

  get baseUrl(): string | undefined {
    this.#maybeRefreshDescriptor();
    return this.#baseUrl;
  }

  get decisionModel(): string {
    this.#maybeRefreshDescriptor();
    return this.#decisionModel;
  }

  get timeoutMs(): number {
    return this.#timeoutMs;
  }

  getStats(): {
    readonly enabled: boolean;
    readonly model: string;
    readonly circuitOpen: boolean;
    readonly consecutiveFailures: number;
    readonly inFlight: number;
  } {
    this.#maybeRefreshDescriptor();
    return {
      enabled: this.#enabled,
      model: this.#decisionModel,
      circuitOpen: this.isCircuitOpen(),
      consecutiveFailures: this.#consecutiveFailures,
      inFlight: this.#inFlight,
    };
  }

  isCircuitOpen(): boolean {
    if (this.#circuitOpenUntil === 0) return false;
    if (this.#now() < this.#circuitOpenUntil) return true;
    // Cooldown expired: allow a half-open probe.
    this.#circuitOpenUntil = 0;
    this.#consecutiveFailures = 0;
    return false;
  }

  resetCircuit(): void {
    this.#consecutiveFailures = 0;
    this.#circuitOpenUntil = 0;
  }

  /**
   * Executes one generic oMLX `POST /v1/systemone` forward-pass request.
   * Returns `null` when disabled, circuit-open, unreachable, or malformed.
   */
  async evaluateSystemOne(
    request: SystemOneRequest,
  ): Promise<SystemOneResponse | null> {
    this.#maybeRefreshDescriptor();
    const baseUrl = this.#baseUrl;
    const apiKey = this.#apiKey;
    const decisionModel = this.#decisionModel;
    if (
      !this.#enabled ||
      !baseUrl ||
      this.isCircuitOpen() ||
      this.#isYielded()
    ) {
      return null;
    }
    const questionNames = Object.keys(request.questions);
    if (questionNames.length === 0) {
      return { answers: {} };
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      [OMLX_CACHE_STORE_HEADER]: OMLX_CACHE_STORE_OFF,
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    let rawPayload: RawSystemOnePayload;
    this.#inFlight += 1;
    try {
      const response = await this.#fetch(`${baseUrl}/v1/systemone`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: request.model?.trim() || decisionModel,
          state: request.state,
          questions: request.questions,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!response.ok) {
        this.#recordFailure(`http_${response.status}`);
        return null;
      }
      rawPayload = await readBoundedJson<RawSystemOnePayload>(
        response,
        MAX_LOCAL_DECISION_RESPONSE_BYTES,
      );
    } catch (error) {
      const reason =
        error instanceof ResponseTooLargeError
          ? "response_too_large"
          : error instanceof Error && error.name === "TimeoutError"
            ? "timeout"
            : "request_failed";
      this.#recordFailure(reason);
      return null;
    } finally {
      this.#inFlight = Math.max(0, this.#inFlight - 1);
    }

    const rawAnswers = isPlainRecord(rawPayload?.answers)
      ? rawPayload.answers
      : isPlainRecord(rawPayload?.results)
        ? rawPayload.results
        : isPlainRecord(rawPayload)
          ? rawPayload
          : undefined;
    if (!rawAnswers) {
      this.#recordFailure("invalid_response_shape");
      return null;
    }

    const parsedAnswers: Record<string, SystemOneAnswer> = {};
    for (const name of questionNames) {
      if (FORBIDDEN_RECORD_KEYS.has(name) || !Object.hasOwn(rawAnswers, name)) {
        continue;
      }
      const parsed = parseSystemOneAnswer(rawAnswers[name]);
      if (parsed) {
        parsedAnswers[name] = parsed;
      }
    }
    if (Object.keys(parsedAnswers).length === 0) {
      this.#recordFailure("empty_valid_answers");
      return null;
    }

    this.#recordSuccess();
    const usage = parseSystemOneUsage(rawPayload.usage);
    return {
      answers: parsedAnswers,
      ...(usage ? { usage } : {}),
    };
  }

  /**
   * Classifies one existing memory entry against new candidate evidence across
   * the four canonical memory lifecycle states (`current`, `superseded`,
   * `conflict`, `unrelated`) plus a `score` relevance readout.
   */
  async decideMemoryStatus(
    input: MemoryDecisionInput,
  ): Promise<MemoryDecisionResult | null> {
    const existing = truncateUtf16(
      input.existingMemory.trim(),
      MAX_DECISION_TEXT_CHARS,
    );
    const candidate = truncateUtf16(
      input.candidateEvidence.trim(),
      MAX_DECISION_TEXT_CHARS,
    );
    if (!existing || !candidate) {
      return null;
    }

    const state: Record<string, unknown> = {
      existing_memory: existing,
      candidate_evidence: candidate,
    };
    if (input.subject?.trim()) {
      state.subject = truncateUtf16(input.subject.trim(), 256);
    }
    if (input.existingDate?.trim()) {
      state.existing_date = input.existingDate.trim();
    }
    if (input.candidateDate?.trim()) {
      state.candidate_date = input.candidateDate.trim();
    }

    const response = await this.evaluateSystemOne({
      state,
      questions: {
        memory_status: {
          type: "choice",
          instructions:
            "Classify how candidate_evidence relates to existing_memory.",
          criteria: MEMORY_STATUS_CRITERIA,
        },
        relevance: {
          type: "score",
          instructions:
            "How directly relevant is candidate_evidence to existing_memory?",
          criteria: MEMORY_RELEVANCE_LEVELS,
        },
      },
    });
    if (!response) return null;

    const statusAnswer = response.answers.memory_status;
    if (!statusAnswer || statusAnswer.type !== "choice") {
      this.#recordFailure("missing_memory_status_choice");
      return null;
    }
    const normalized = normalizeMemoryProbabilities(statusAnswer);
    if (!normalized) {
      this.#recordFailure("invalid_memory_status_label");
      return null;
    }

    const relevanceAnswer = response.answers.relevance;
    const maxLevel = MEMORY_RELEVANCE_LEVELS.length - 1;
    let relevanceLevel: number | undefined;
    let relevanceScore: number | undefined;
    if (relevanceAnswer && relevanceAnswer.type === "score") {
      relevanceLevel = Math.min(maxLevel, Math.max(0, relevanceAnswer.score));
      relevanceScore = maxLevel > 0 ? relevanceLevel / maxLevel : 0;
    }

    return {
      label: normalized.label,
      confidence: normalized.confidence,
      probabilities: normalized.probabilities,
      ...(relevanceScore !== undefined ? { relevanceScore } : {}),
      ...(relevanceLevel !== undefined ? { relevanceLevel } : {}),
      ...(response.usage ? { usage: response.usage } : {}),
    };
  }

  /**
   * Evaluates a list of existing memory entries against candidate evidence with
   * bounded concurrency (default 2 for 24 GiB Apple Silicon safety).
   *
   * Never throws: when disabled, offline, or circuit-open, returns every entry
   * with `decision: null` and `degraded: true` so callers fall back cleanly.
   */
  async classifyMemoryEntries(
    candidateEvidence: string,
    entries: readonly MemoryDecisionEntry[],
    options: { candidateDate?: string; minConfidence?: number } = {},
  ): Promise<MemoryDecisionSummary> {
    const emptyBucket = (): MemoryDecisionSummary => ({
      decisions: entries.map((entry) => ({ id: entry.id, decision: null })),
      current: [],
      superseded: [],
      conflict: [],
      unrelated: [],
      degraded: entries.length > 0,
    });

    if (entries.length === 0) {
      return {
        decisions: [],
        current: [],
        superseded: [],
        conflict: [],
        unrelated: [],
        degraded: false,
      };
    }
    if (
      !candidateEvidence.trim() ||
      !this.enabled ||
      !this.baseUrl ||
      this.isCircuitOpen()
    ) {
      return emptyBucket();
    }

    const minConfidence = options.minConfidence ?? 0;
    const results = new Array<MemoryEntryDecision>(entries.length);
    let cursor = 0;
    let degraded = false;

    const workerCount = Math.min(this.#maxConcurrency, entries.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < entries.length) {
          const index = cursor;
          cursor += 1;
          const entry = entries[index]!;
          if (this.isCircuitOpen()) {
            degraded = true;
            results[index] = { id: entry.id, decision: null };
            continue;
          }
          const decision = await this.decideMemoryStatus({
            existingMemory: entry.text,
            candidateEvidence,
            subject: entry.subject,
            existingDate: entry.date,
            candidateDate: options.candidateDate,
          });
          if (!decision) {
            degraded = true;
            results[index] = { id: entry.id, decision: null };
            continue;
          }
          results[index] = { id: entry.id, decision };
        }
      }),
    );

    const current: MemoryEntryDecision[] = [];
    const superseded: MemoryEntryDecision[] = [];
    const conflict: MemoryEntryDecision[] = [];
    const unrelated: MemoryEntryDecision[] = [];
    for (const item of results) {
      const decision = item.decision;
      if (!decision || decision.confidence < minConfidence) continue;
      switch (decision.label) {
        case "current":
          current.push(item);
          break;
        case "superseded":
          superseded.push(item);
          break;
        case "conflict":
          conflict.push(item);
          break;
        case "unrelated":
          unrelated.push(item);
          break;
      }
    }

    return {
      decisions: results,
      current,
      superseded,
      conflict,
      unrelated,
      degraded,
    };
  }

  #recordSuccess(): void {
    this.#consecutiveFailures = 0;
    this.#circuitOpenUntil = 0;
  }

  #recordFailure(reason: string): void {
    this.#consecutiveFailures += 1;
    const tripped = this.#consecutiveFailures >= this.#breakerThreshold;
    if (tripped) {
      this.#circuitOpenUntil = this.#now() + this.#breakerCooldownMs;
    }
    memoryLogger().log("warn", "memory.local_decision_degraded", {
      operation: "systemone",
      reason,
      consecutive_failures: this.#consecutiveFailures,
      circuit_open: tripped,
    });
  }
}

/**
 * Builds a LocalDecisionClient from environment variables or auto-discovers
 * the daemon-managed `omlx-runtime.json` v1 descriptor at
 * `MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE` (falling back from `decision_model` to
 * `chat_model` so `/v1/systemone` reuses the already-loaded local LLM with zero
 * extra RAM) unless `MEMORY_LOCAL_DECISION_ENABLED` is explicitly false/0.
 */
export function createLocalDecisionClientFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
  options?: { readonly isMemoryArbiterYielded?: () => boolean },
): LocalDecisionClient | undefined {
  if (isExplicitlyDisabledFlag(environment.MEMORY_LOCAL_DECISION_ENABLED)) {
    return undefined;
  }
  const explicitEnabled = parseEnabledFlag(
    environment.MEMORY_LOCAL_DECISION_ENABLED,
  );
  const baseUrl =
    environment.MEMORY_LOCAL_DECISION_BASE_URL?.trim() ||
    environment.MEMORY_LOCAL_RETRIEVAL_BASE_URL?.trim() ||
    "";
  const descriptorFile =
    environment.MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE?.trim() ?? "";
  const timeoutMs = parsePositiveInt(
    environment.MEMORY_LOCAL_DECISION_TIMEOUT_MS,
    DEFAULT_LOCAL_DECISION_TIMEOUT_MS,
  );
  const apiKey =
    environment.MEMORY_LOCAL_DECISION_API_KEY ??
    environment.MEMORY_LOCAL_RETRIEVAL_API_KEY;

  if (explicitEnabled && baseUrl) {
    const client = new LocalDecisionClient({
      enabled: true,
      baseUrl,
      apiKey,
      decisionModel: environment.MEMORY_LOCAL_DECISION_MODEL,
      timeoutMs,
      ...(options?.isMemoryArbiterYielded
        ? { isMemoryArbiterYielded: options.isMemoryArbiterYielded }
        : {}),
    });
    return client.enabled ? client : undefined;
  }

  if (descriptorFile) {
    return new LocalDecisionClient({
      enabled: true,
      ...(baseUrl ? { baseUrl } : {}),
      descriptorFile,
      apiKey,
      decisionModel: environment.MEMORY_LOCAL_DECISION_MODEL,
      timeoutMs,
      ...(options?.isMemoryArbiterYielded
        ? { isMemoryArbiterYielded: options.isMemoryArbiterYielded }
        : {}),
    });
  }

  return undefined;
}
