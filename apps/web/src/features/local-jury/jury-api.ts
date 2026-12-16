import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";

/** Local MAGI Reading Club preset IDs defined locally to avoid cross-feature coupling. */
export const MAGI_READING_PRESET_IDS = [
  "magi_melchior",
  "magi_balthasar",
  "magi_casper",
] as const;

export const STANDARD_JURY_PRESET_IDS = [
  "sharp_pm",
  "paranoid_security",
  "pragmatic_architect",
  "cost_controller",
] as const;

export type StandardArenaPresetId = (typeof STANDARD_JURY_PRESET_IDS)[number];
export type MagiReadingPresetId = (typeof MAGI_READING_PRESET_IDS)[number];
export type LocalJuryPresetId = StandardArenaPresetId | MagiReadingPresetId;

export const MAGI_MAX_PROPOSITIONS = 3;

/** Matches TeamHub `internal/juryverdict.MaxTopicRunes` (PR #519). */
export const MAX_JURY_TOPIC_RUNES = 500;
/** Matches node-services `local-arena/cyber-debate.ts` `MIN_PERSONAS`. */
export const MIN_JURY_PERSONAS = 2;
export const MAX_JURY_SUMMARY_RUNES = 2000;
export const MAX_JURY_LIST_ITEMS = 12;
export const MAX_JURY_LIST_ITEM_RUNES = 400;
export const MAX_JURY_DIVERGENCES = 8;
export const MAX_JURY_DIVERGENCE_TOPIC_RUNES = 240;
export const MAX_JURY_DIVERGENCE_STANCE_RUNES = 320;
export const MAX_JURY_HEADLINE_RUNES = 320;
export const MAX_JURY_JURORS = 8;

export type JuryPersonaProvider = "local" | "cloud";
export type JuryVoteStance = "support" | "caution" | "oppose" | "abstain";
export type JuryVoteLight = "green" | "amber" | "red" | "neutral";
export type JuryMode =
  | "single_local_multi_persona"
  | "hybrid_local_plus_cloud"
  | "multi_local";
export type JuryVerdictLabel = "consensus" | "split" | "caution";
export type JuryParseMode = "structured" | "fallback";
export type JuryRoomCardFormat = "html_card" | "text_summary";

/** Generated OpenAPI contract for `GET /v0/local-arena/guard` (`#07-B`/`#07-C`). */
export type JuryMemoryGuardStatus =
  components["schemas"]["JuryMemoryGuardStatus"];

const BYTES_PER_GIB = 1024 ** 3;

/** Converts `host_total_memory_bytes` to whole GiB, returning 0 when unknown. */
export function guardHostMemoryGiB(guard: JuryMemoryGuardStatus): number {
  const bytes = guard.host_total_memory_bytes;
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.round(bytes / BYTES_PER_GIB);
}

export interface JuryVerdictTallies {
  readonly support: number;
  readonly caution: number;
  readonly oppose: number;
  readonly abstain: number;
}

export interface JuryJurorVerdict {
  readonly persona_id: string;
  readonly name: string;
  readonly role_label: string;
  readonly model_id: string;
  readonly provider: JuryPersonaProvider;
  readonly stance: JuryVoteStance;
  readonly light: JuryVoteLight;
  readonly headline: string;
  readonly latency_ms: number;
}

export interface JuryDivergencePosition {
  readonly personaId: string;
  readonly stance: string;
}

export interface JuryDivergence {
  readonly topic: string;
  readonly positions: readonly JuryDivergencePosition[];
}

export interface JuryVerdictMemoryGuard {
  readonly constrained_24gb: boolean;
  readonly max_active_debates: number;
  readonly effective_concurrency: number;
  readonly active_local_model_id: string | null;
  readonly multi_local_blocked: boolean;
  readonly shared_prefix_cache_enabled: boolean;
  readonly estimated_kv_delta_mib: number;
}

/** Byte-for-byte aligned with `#07-B` (PR #513) & `#07-C` (PR #519) v1 schema. */
export interface JuryVerdictCard {
  readonly schema_version: 1;
  readonly debate_id: string;
  readonly topic: string;
  readonly jury_mode: JuryMode;
  readonly summary: string;
  readonly verdict_label: JuryVerdictLabel;
  readonly tallies: JuryVerdictTallies;
  readonly jurors: readonly JuryJurorVerdict[];
  readonly consensus: readonly string[];
  readonly divergences: readonly JuryDivergence[];
  readonly recommended_next_steps: readonly string[];
  readonly rounds_completed: number;
  readonly total_tokens: number;
  readonly budget_exhausted: boolean;
  readonly parse_mode: JuryParseMode;
  readonly memory_guard: JuryVerdictMemoryGuard;
  readonly details_collapsed_by_default: boolean;
  readonly created_at: string;
  readonly airlock_redacted_count?: number;
}

export interface RunJuryPersonaInput {
  readonly presetId: LocalJuryPresetId;
  readonly modelId: string;
  readonly provider: JuryPersonaProvider;
}

export interface RunJuryDebateInput {
  readonly topic: string;
  readonly context?: string;
  readonly presetPack?: "magi_reading_club";
  readonly modelId?: string;
  readonly personas?: readonly RunJuryPersonaInput[];
  readonly rounds: number;
  readonly moderatorModelId?: string;
  readonly moderatorProvider?: JuryPersonaProvider;
}

const MAGI_PRESET_ID_SET = new Set<string>(MAGI_READING_PRESET_IDS);

/** Reports whether a verdict card was produced by the 3 MAGI Reading Club Sages. */
export function isMagiReadingCard(card: JuryVerdictCard): boolean {
  return (
    Array.isArray(card.jurors) &&
    card.jurors.some(
      (juror) => Boolean(juror) && MAGI_PRESET_ID_SET.has(juror.persona_id),
    )
  );
}

export type MagiSyncKind =
  | "consensus"
  | "aligned"
  | "no_consensus"
  | "no_votes";

export interface MagiSyncMetrics {
  readonly kind: MagiSyncKind;
  readonly leading: number;
  readonly total: number;
  readonly leadingStance: "support" | "caution" | "oppose" | null;
  readonly divergences: number;
}

/** Computes sync-rate summary numbers and truthful wording kind for a MAGI verdict card. */
export function getMagiSyncMetrics(card: JuryVerdictCard): MagiSyncMetrics {
  const total = Array.isArray(card.jurors) ? card.jurors.length : 0;
  if (total === 0) {
    return {
      kind: "no_votes",
      leading: 0,
      total: 0,
      leadingStance: null,
      divergences: 0,
    };
  }
  const support = Math.max(0, card.tallies?.support ?? 0);
  const caution = Math.max(0, card.tallies?.caution ?? 0);
  const oppose = Math.max(0, card.tallies?.oppose ?? 0);

  let rawLeading = support;
  let leadingStance: "support" | "caution" | "oppose" = "support";
  if (caution > rawLeading) {
    rawLeading = caution;
    leadingStance = "caution";
  }
  if (oppose > rawLeading) {
    rawLeading = oppose;
    leadingStance = "oppose";
  }
  const leading = Math.min(total, rawLeading);
  if (leading === 0) {
    return {
      kind: "no_votes",
      leading: 0,
      total,
      leadingStance: null,
      divergences: 0,
    };
  }

  const ties =
    (support === rawLeading ? 1 : 0) +
    (caution === rawLeading ? 1 : 0) +
    (oppose === rawLeading ? 1 : 0);
  const explicitDivs = Array.isArray(card.divergences)
    ? card.divergences.length
    : 0;
  const divergences =
    explicitDivs > 0 ? explicitDivs : Math.max(0, total - leading);

  if (leading < 2 || ties > 1) {
    return {
      kind: "no_consensus",
      leading,
      total,
      leadingStance: null,
      divergences,
    };
  }

  return {
    kind: leadingStance === "support" ? "consensus" : "aligned",
    leading,
    total,
    leadingStance,
    divergences,
  };
}

export interface RunJuryDebateResponse {
  readonly debateId: string;
  readonly topic: string;
  readonly verdict_card?: JuryVerdictCard;
  readonly totalTokens?: number;
  readonly budgetExhausted?: boolean;
}

export interface JuryDebateProgressTurn {
  readonly personaId: string;
  readonly personaName: string;
  readonly modelId: string;
  readonly provider?: JuryPersonaProvider;
  readonly latencyMs: number;
}

export type JuryDebateProgressEvent =
  | {
      readonly kind: "round_started";
      readonly debateId: string;
      readonly roundNumber: number;
      readonly totalRounds: number;
    }
  | {
      readonly kind: "turn_completed";
      readonly debateId: string;
      readonly turn: JuryDebateProgressTurn;
      readonly totalTokensUsed: number;
    }
  | {
      readonly kind: "synthesis_started";
      readonly debateId: string;
      readonly moderatorModelId: string;
    }
  | {
      readonly kind: "debate_completed";
      readonly debateId: string;
      readonly budgetExhausted: boolean;
      readonly totalTokensUsed: number;
    };

/** Reject malformed progress frames before they reach the live jury view. */
export function isJuryProgressEvent(
  value: unknown,
): value is JuryDebateProgressEvent {
  if (!isRecord(value) || typeof value.debateId !== "string") return false;
  switch (value.kind) {
    case "round_started":
      return (
        Number.isFinite(value.roundNumber) && Number.isFinite(value.totalRounds)
      );
    case "turn_completed": {
      const turn = value.turn;
      return (
        Number.isFinite(value.totalTokensUsed) &&
        isRecord(turn) &&
        typeof turn.modelId === "string" &&
        (turn.provider === undefined ||
          turn.provider === "local" ||
          turn.provider === "cloud") &&
        typeof turn.personaId === "string" &&
        typeof turn.personaName === "string" &&
        Number.isFinite(turn.latencyMs)
      );
    }
    case "synthesis_started":
      return typeof value.moderatorModelId === "string";
    case "debate_completed":
      return (
        typeof value.budgetExhausted === "boolean" &&
        Number.isFinite(value.totalTokensUsed)
      );
    default:
      return false;
  }
}

export interface PostRoomJuryVerdictInput {
  readonly roomId: string;
  readonly verdictCard: JuryVerdictCard;
  readonly format?: JuryRoomCardFormat;
  readonly idempotencyKey?: string;
}

export interface PostRoomJuryVerdictResponse {
  readonly message: { readonly id: string; readonly room_id: string };
  readonly format: JuryRoomCardFormat;
  readonly verdict_card: JuryVerdictCard;
}

export class LocalJuryApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(options: {
    readonly status: number;
    readonly message?: string;
    readonly code?: string;
  }) {
    super(options.message);
    this.name = "LocalJuryApiError";
    this.status = options.status;
    this.code = options.code;
  }
}

export function runeLength(value: string): number {
  return Array.from(value).length;
}

function clipRunes(
  trimmed: string,
  maxRunes: number,
  fallback: string,
): string {
  if (!trimmed) return fallback;
  const runes = Array.from(trimmed);
  if (runes.length <= maxRunes) return trimmed;
  if (maxRunes <= 1) return runes.slice(0, Math.max(0, maxRunes)).join("");
  return `${runes
    .slice(0, maxRunes - 1)
    .join("")
    .trimEnd()}…`;
}

/**
 * Collapses CR/LF/tabs and C0/DEL/C1 control characters into single spaces,
 * trims, and truncates cleanly by Unicode code points to match TeamHub
 * `juryverdict.cleanSingleLine`.
 */
export function sanitizeSingleLine(
  value: string,
  maxRunes: number,
  fallback = "",
): string {
  if (typeof value !== "string") return fallback;
  let cleaned = "";
  let prevWasSpace = false;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      if (!prevWasSpace) {
        cleaned += " ";
        prevWasSpace = true;
      }
      continue;
    }
    if (ch === " ") {
      if (!prevWasSpace) {
        cleaned += " ";
        prevWasSpace = true;
      }
      continue;
    }
    cleaned += ch;
    prevWasSpace = false;
  }
  return clipRunes(cleaned.trim(), maxRunes, fallback);
}

/**
 * Normalizes CRLF/CR line endings to LF, strips disallowed C0/DEL/C1 control
 * characters (preserving `\n` and `\t`), and truncates cleanly by Unicode code
 * points to match TeamHub `juryverdict.cleanText`.
 */
export function sanitizeMultiline(
  value: string,
  maxRunes: number,
  fallback = "",
): string {
  if (typeof value !== "string") return fallback;
  const normalized = value.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  let cleaned = "";
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code === 0x09 ||
      code === 0x0a ||
      (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))
    ) {
      cleaned += ch;
    }
  }
  return clipRunes(cleaned.trim(), maxRunes, fallback);
}

/**
 * Strips unsafe control chars, normalizes CRLF/CR line endings to LF, and
 * truncates cleanly by Unicode code points.
 */
export function sanitizeAndClipRunes(
  value: string,
  maxRunes: number,
  fallback = "",
): string {
  return sanitizeMultiline(value, maxRunes, fallback);
}

/**
 * Normalizes a `#07-B` `verdict_card` to satisfy every TeamHub `#07-C`
 * validation cap (`topic <= 500`, rounded integer `latency_ms`, bounded list
 * counts/lengths, single-line vs multiline control-character parity) before
 * posting via `POST /v0/rooms/:roomId/jury-verdicts`.
 */
const DEFAULT_MEMORY_GUARD: JuryVerdictMemoryGuard = {
  constrained_24gb: false,
  max_active_debates: 1,
  effective_concurrency: 1,
  active_local_model_id: null,
  multi_local_blocked: false,
  shared_prefix_cache_enabled: false,
  estimated_kv_delta_mib: 0,
};

export function normalizeVerdictCardForRoom(
  card: JuryVerdictCard,
): JuryVerdictCard {
  const rawJurors = Array.isArray(card.jurors)
    ? card.jurors.filter(
        (juror): juror is JuryJurorVerdict =>
          typeof juror === "object" && juror !== null,
      )
    : [];
  const jurors = rawJurors.slice(0, MAX_JURY_JURORS).map((juror) => ({
    ...juror,
    persona_id: sanitizeSingleLine(juror.persona_id, 80, "juror"),
    name: sanitizeSingleLine(juror.name, 120, "Juror"),
    role_label: sanitizeSingleLine(juror.role_label, 120, "Reviewer"),
    model_id: sanitizeSingleLine(juror.model_id, 200, "local"),
    headline: sanitizeMultiline(juror.headline, MAX_JURY_HEADLINE_RUNES, "—"),
    latency_ms: Math.max(
      0,
      Number.isFinite(juror.latency_ms) ? Math.round(juror.latency_ms) : 0,
    ),
  }));

  const rawConsensus = Array.isArray(card.consensus) ? card.consensus : [];
  const consensus = rawConsensus
    .map((item) => sanitizeMultiline(item, MAX_JURY_LIST_ITEM_RUNES))
    .filter(Boolean)
    .slice(0, MAX_JURY_LIST_ITEMS);

  const maxNextSteps = isMagiReadingCard(card)
    ? MAGI_MAX_PROPOSITIONS
    : MAX_JURY_LIST_ITEMS;
  const rawNextSteps = Array.isArray(card.recommended_next_steps)
    ? card.recommended_next_steps
    : [];
  const recommendedNextSteps = rawNextSteps
    .map((item) => sanitizeMultiline(item, MAX_JURY_LIST_ITEM_RUNES))
    .filter(Boolean)
    .slice(0, maxNextSteps);

  const rawDivergences = Array.isArray(card.divergences)
    ? card.divergences.filter(
        (div): div is JuryDivergence => typeof div === "object" && div !== null,
      )
    : [];
  const divergences = rawDivergences
    .slice(0, MAX_JURY_DIVERGENCES)
    .map((div) => {
      const rawPositions = Array.isArray(div.positions)
        ? div.positions.filter(
            (pos): pos is JuryDivergencePosition =>
              typeof pos === "object" && pos !== null,
          )
        : [];
      return {
        topic: sanitizeMultiline(div.topic, MAX_JURY_DIVERGENCE_TOPIC_RUNES),
        positions: rawPositions
          .slice(0, MAX_JURY_JURORS)
          .map((pos) => ({
            personaId: sanitizeSingleLine(pos.personaId, 80),
            stance: sanitizeMultiline(
              pos.stance,
              MAX_JURY_DIVERGENCE_STANCE_RUNES,
            ),
          }))
          .filter((pos) => pos.personaId.length > 0 && pos.stance.length > 0),
      };
    })
    .filter((div) => div.topic.length > 0);

  const redacted =
    card.airlock_redacted_count !== undefined &&
    Number.isFinite(card.airlock_redacted_count) &&
    card.airlock_redacted_count > 0
      ? Math.round(card.airlock_redacted_count)
      : undefined;

  const rawMemoryGuard =
    typeof card.memory_guard === "object" && card.memory_guard !== null
      ? card.memory_guard
      : DEFAULT_MEMORY_GUARD;

  const estimatedKv = Number.isFinite(rawMemoryGuard.estimated_kv_delta_mib)
    ? Math.max(0, rawMemoryGuard.estimated_kv_delta_mib)
    : 0;

  const rawActiveLocalModelId = rawMemoryGuard.active_local_model_id;
  const activeLocalModelId =
    typeof rawActiveLocalModelId === "string"
      ? sanitizeSingleLine(rawActiveLocalModelId, 200) || null
      : null;

  const { airlock_redacted_count: _ignoredRedacted, ...rest } = card;
  return {
    ...rest,
    schema_version: 1,
    debate_id: sanitizeSingleLine(card.debate_id, 128, "debate"),
    topic: sanitizeMultiline(card.topic, MAX_JURY_TOPIC_RUNES, "Jury topic"),
    summary: sanitizeMultiline(
      card.summary,
      MAX_JURY_SUMMARY_RUNES,
      "No synthesis summary returned.",
    ),
    jurors,
    consensus,
    divergences,
    recommended_next_steps: recommendedNextSteps,
    rounds_completed: Math.min(
      12,
      Math.max(1, Math.round(card.rounds_completed || 1)),
    ),
    total_tokens: Math.max(
      0,
      Number.isFinite(card.total_tokens) ? Math.round(card.total_tokens) : 0,
    ),
    memory_guard: {
      ...DEFAULT_MEMORY_GUARD,
      ...rawMemoryGuard,
      active_local_model_id: activeLocalModelId,
      estimated_kv_delta_mib: estimatedKv,
    },
    details_collapsed_by_default: true,
    ...(redacted !== undefined ? { airlock_redacted_count: redacted } : {}),
  };
}

export function createIdempotencyKey(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }
  return `jury-${String(Date.now())}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface StreamJuryDebateOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: JuryDebateProgressEvent) => void;
}

export interface LocalJuryClient {
  getGuardStatus(signal?: AbortSignal): Promise<JuryMemoryGuardStatus>;
  runDebate(
    input: RunJuryDebateInput,
    signal?: AbortSignal,
  ): Promise<RunJuryDebateResponse>;
  streamDebate?(
    input: RunJuryDebateInput,
    options?: StreamJuryDebateOptions,
  ): Promise<RunJuryDebateResponse>;
  postRoomVerdict(
    input: PostRoomJuryVerdictInput,
  ): Promise<PostRoomJuryVerdictResponse>;
}

export interface CreateLocalJuryClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let code: string | undefined;
    let message = `Request failed (${String(response.status)})`;
    try {
      const payload = (await response.json()) as {
        readonly error?: { readonly code?: string; readonly message?: string };
      };
      if (typeof payload.error?.code === "string") {
        code = payload.error.code;
      }
      if (typeof payload.error?.message === "string") {
        message = payload.error.message;
      }
    } catch {
      // Fall back to HTTP status summary when body is not JSON.
    }
    throw new LocalJuryApiError({
      status: response.status,
      message,
      code,
    });
  }
  return (await response.json()) as T;
}

export function createLocalJuryClient(
  options: CreateLocalJuryClientOptions = {},
): LocalJuryClient {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const base = resolveTeamHubBaseUrl(options.baseUrl);

  const urlFor = (relativePath: string) =>
    new URL(relativePath.replace(/^\/+/u, ""), base).toString();

  return {
    async getGuardStatus(signal?: AbortSignal) {
      const response = await fetchFn(urlFor("v0/local-arena/guard"), {
        method: "GET",
        credentials: "include",
        headers: { accept: "application/json" },
        signal,
      });
      return parseJsonResponse<JuryMemoryGuardStatus>(response);
    },

    async runDebate(input: RunJuryDebateInput, signal?: AbortSignal) {
      const response = await fetchFn(urlFor("v0/local-arena/debates"), {
        method: "POST",
        credentials: "include",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
        signal,
      });
      return parseJsonResponse<RunJuryDebateResponse>(response);
    },

    async streamDebate(
      input: RunJuryDebateInput,
      streamOptions: StreamJuryDebateOptions = {},
    ) {
      const response = await fetchFn(urlFor("v0/local-arena/debates/stream"), {
        method: "POST",
        credentials: "include",
        headers: {
          accept: "text/event-stream, application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
        signal: streamOptions.signal,
      });
      if (!response.ok) {
        return parseJsonResponse<RunJuryDebateResponse>(response);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("text/event-stream")) {
        return parseJsonResponse<RunJuryDebateResponse>(response);
      }
      const body = response.body;
      if (!body) {
        throw new LocalJuryApiError({
          status: 502,
          code: "stream_empty",
        });
      }

      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finalResult: RunJuryDebateResponse | null = null;

      const processBlock = (rawBlock: string): void => {
        const lines = rawBlock.split(/\r?\n/u);
        let eventName = "message";
        const dataLines: string[] = [];
        for (const line of lines) {
          if (!line || line.startsWith(":")) continue;
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length === 0) return;
        const dataText = dataLines.join("\n");
        let parsed: unknown;
        try {
          parsed = JSON.parse(dataText);
        } catch {
          return;
        }
        if (!isRecord(parsed)) return;
        if (eventName === "progress") {
          if (isJuryProgressEvent(parsed)) streamOptions.onProgress?.(parsed);
          return;
        }
        if (eventName === "result") {
          if (isRecord(parsed.verdict_card)) {
            finalResult = parsed as unknown as RunJuryDebateResponse;
          }
          return;
        }
        if (eventName === "error") {
          const { code, message, status } = parsed;
          throw new LocalJuryApiError({
            status: typeof status === "number" && status >= 400 ? status : 500,
            code: typeof code === "string" ? code : "stream_error",
            message:
              typeof message === "string" && message.trim()
                ? message
                : undefined,
          });
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (value) {
            buffer += decoder.decode(value, { stream: !done });
          } else if (done) {
            buffer += decoder.decode();
          }
          let sepIdx = buffer.indexOf("\n\n");
          let crlfIdx = buffer.indexOf("\r\n\r\n");
          while (sepIdx !== -1 || crlfIdx !== -1) {
            let splitAt: number;
            let sepLen: number;
            if (crlfIdx !== -1 && (sepIdx === -1 || crlfIdx < sepIdx)) {
              splitAt = crlfIdx;
              sepLen = 4;
            } else {
              splitAt = sepIdx;
              sepLen = 2;
            }
            const block = buffer.slice(0, splitAt);
            buffer = buffer.slice(splitAt + sepLen);
            if (block.trim().length > 0) {
              processBlock(block);
            }
            sepIdx = buffer.indexOf("\n\n");
            crlfIdx = buffer.indexOf("\r\n\r\n");
          }
          if (done) break;
        }
        if (buffer.trim().length > 0) {
          processBlock(buffer);
        }
      } finally {
        reader.releaseLock();
      }

      if (!finalResult) {
        throw new LocalJuryApiError({
          status: 502,
          code: "stream_incomplete",
        });
      }
      return finalResult;
    },

    async postRoomVerdict(input: PostRoomJuryVerdictInput) {
      const key = input.idempotencyKey ?? createIdempotencyKey();
      const response = await fetchFn(
        urlFor(`v0/rooms/${encodeURIComponent(input.roomId)}/jury-verdicts`),
        {
          method: "POST",
          credentials: "include",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify({
            verdict_card: input.verdictCard,
            format: input.format ?? "html_card",
          }),
        },
      );
      return parseJsonResponse<PostRoomJuryVerdictResponse>(response);
    },
  };
}
