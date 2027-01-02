import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";

import {
  MAGI_MAX_PROPOSITIONS,
  MAGI_READING_PRESET_IDS,
  MAX_JURY_DIVERGENCE_STANCE_RUNES,
  MAX_JURY_DIVERGENCE_TOPIC_RUNES,
  MAX_JURY_DIVERGENCES,
  MAX_JURY_HEADLINE_RUNES,
  MAX_JURY_JURORS,
  MAX_JURY_LIST_ITEM_RUNES,
  MAX_JURY_LIST_ITEMS,
  MAX_JURY_SUMMARY_RUNES,
  MAX_JURY_TOPIC_RUNES,
  nonNegInt,
  normalizeVerdictCardForRoom,
  parseStrictVerdictCard,
  type JuryDivergence,
  type JuryDivergencePosition,
  type JuryJurorVerdict,
  type JuryMode,
  type JuryParseMode,
  type JuryPersonaProvider,
  type JuryVerdictCard,
  type JuryVerdictLabel,
  type JuryVerdictMemoryGuard,
  type JuryVerdictTallies,
  type JuryVoteLight,
  type JuryVoteStance,
} from "./jury-payload-guards";
import {
  runeLength,
  sanitizeAndClipRunes,
  sanitizeMultiline,
  sanitizeSingleLine,
} from "./jury-text-sanitizer";

export {
  MAGI_MAX_PROPOSITIONS,
  MAGI_READING_PRESET_IDS,
  MAX_JURY_DIVERGENCE_STANCE_RUNES,
  MAX_JURY_DIVERGENCE_TOPIC_RUNES,
  MAX_JURY_DIVERGENCES,
  MAX_JURY_HEADLINE_RUNES,
  MAX_JURY_JURORS,
  MAX_JURY_LIST_ITEM_RUNES,
  MAX_JURY_LIST_ITEMS,
  MAX_JURY_SUMMARY_RUNES,
  MAX_JURY_TOPIC_RUNES,
  normalizeVerdictCardForRoom,
  parseStrictVerdictCard,
  runeLength,
  sanitizeAndClipRunes,
  sanitizeMultiline,
  sanitizeSingleLine,
  type JuryDivergence,
  type JuryDivergencePosition,
  type JuryJurorVerdict,
  type JuryMode,
  type JuryParseMode,
  type JuryPersonaProvider,
  type JuryVerdictCard,
  type JuryVerdictLabel,
  type JuryVerdictMemoryGuard,
  type JuryVerdictTallies,
  type JuryVoteLight,
  type JuryVoteStance,
};

export const STANDARD_JURY_PRESET_IDS = [
  "sharp_pm",
  "paranoid_security",
  "pragmatic_architect",
  "cost_controller",
] as const;

export type StandardArenaPresetId = (typeof STANDARD_JURY_PRESET_IDS)[number];
export type MagiReadingPresetId = (typeof MAGI_READING_PRESET_IDS)[number];
export type LocalJuryPresetId = StandardArenaPresetId | MagiReadingPresetId;

/** Matches node-services `local-arena/cyber-debate.ts` `MIN_PERSONAS`. */
export const MIN_JURY_PERSONAS = 2;
export type JuryRoomCardFormat = "html_card" | "text_summary";

/** Generated OpenAPI contract for `GET /v0/local-arena/guard`. */
export type JuryMemoryGuardStatus =
  components["schemas"]["JuryMemoryGuardStatus"];

const BYTES_PER_GIB = 1024 ** 3;

/** Normalizes `/v0/local-arena/guard` so poisoned numeric or object fields never throw ToPrimitive. */
export function normalizeJuryMemoryGuardStatus(
  raw: unknown,
): JuryMemoryGuardStatus | null {
  if (!isRecord(raw)) return null;
  const maxDistinct =
    typeof raw.max_distinct_local_models === "number" &&
    Number.isFinite(raw.max_distinct_local_models) &&
    raw.max_distinct_local_models >= 0
      ? Math.trunc(raw.max_distinct_local_models)
      : null;
  return {
    host_total_memory_bytes: nonNegInt(raw.host_total_memory_bytes),
    constrained_16gb: raw.constrained_16gb === true,
    constrained_24gb: raw.constrained_24gb === true,
    max_active_debates: nonNegInt(raw.max_active_debates, 1),
    active_debates: nonNegInt(raw.active_debates),
    max_concurrency: nonNegInt(raw.max_concurrency, 1),
    max_distinct_local_models: maxDistinct,
    active_local_model_bytes: nonNegInt(raw.active_local_model_bytes),
    heavy_model_single_concurrency: raw.heavy_model_single_concurrency === true,
    default_max_tokens_per_turn: nonNegInt(raw.default_max_tokens_per_turn),
    hard_max_tokens_per_turn: nonNegInt(raw.hard_max_tokens_per_turn),
    default_max_total_tokens: nonNegInt(raw.default_max_total_tokens),
    hard_max_total_tokens: nonNegInt(raw.hard_max_total_tokens),
    estimated_kv_budget_ceiling_mib: nonNegInt(
      raw.estimated_kv_budget_ceiling_mib,
    ),
  };
}

/** Converts `host_total_memory_bytes` to whole GiB, returning 0 when unknown. */
export function guardHostMemoryGiB(guard: JuryMemoryGuardStatus): number {
  const bytes = guard.host_total_memory_bytes;
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return 0;
  }
  return Math.round(bytes / BYTES_PER_GIB);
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
  const support = nonNegInt(card.tallies?.support);
  const caution = nonNegInt(card.tallies?.caution);
  const oppose = nonNegInt(card.tallies?.oppose);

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

function sanitizeLocalJuryErrorMessage(
  rawMessage: unknown,
  code: string | undefined,
): string {
  if (code?.toLowerCase() === "daemon_proxy_failed") return "";
  if (typeof rawMessage !== "string") return "";
  const trimmed = rawMessage.trim();
  if (!trimmed || hasUnsafeErrorDetail(trimmed)) return "";
  return trimmed;
}

export class LocalJuryApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(options: {
    readonly status: number;
    readonly message?: string;
    readonly code?: string;
  }) {
    super(sanitizeLocalJuryErrorMessage(options.message, options.code));
    this.name = "LocalJuryApiError";
    this.status = options.status;
    this.code = options.code;
  }
}

function createInvalidJuryResponseError(status = 502): LocalJuryApiError {
  return new LocalJuryApiError({
    status,
    code: "invalid_response",
    message: "",
  });
}

function parseStrictDebateResponse(
  raw: unknown,
  status: number,
): RunJuryDebateResponse {
  if (!isRecord(raw)) {
    throw createInvalidJuryResponseError(status);
  }
  const verdictCard = parseStrictVerdictCard(raw.verdict_card);
  if (!verdictCard) {
    throw createInvalidJuryResponseError(status);
  }
  return {
    ...(raw as unknown as RunJuryDebateResponse),
    verdict_card: verdictCard,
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
    let message = "";
    try {
      const payload: unknown = await response.json();
      if (isRecord(payload) && isRecord(payload.error)) {
        if (typeof payload.error.code === "string") {
          code = payload.error.code;
        }
        if (typeof payload.error.message === "string") {
          message = payload.error.message;
        }
      }
    } catch {
      // Leave message empty so sanitized UI fallbacks apply when body is not JSON.
    }
    throw new LocalJuryApiError({
      status: response.status,
      message,
      code,
    });
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw createInvalidJuryResponseError(response.status);
  }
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
      const raw = await parseJsonResponse<unknown>(response);
      const normalized = normalizeJuryMemoryGuardStatus(raw);
      if (!normalized) {
        throw createInvalidJuryResponseError(response.status);
      }
      return normalized;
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
      const raw = await parseJsonResponse<unknown>(response);
      return parseStrictDebateResponse(raw, response.status);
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
        const raw = await parseJsonResponse<unknown>(response);
        return parseStrictDebateResponse(raw, response.status);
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
          const verdictCard = parseStrictVerdictCard(parsed.verdict_card);
          if (!verdictCard) {
            throw createInvalidJuryResponseError(response.status);
          }
          finalResult = {
            ...(parsed as unknown as RunJuryDebateResponse),
            verdict_card: verdictCard,
          };
          return;
        }
        if (eventName === "error") {
          const { code, message, status } = parsed;
          throw new LocalJuryApiError({
            status:
              typeof status === "number" &&
              Number.isFinite(status) &&
              status >= 400
                ? status
                : 500,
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
      const parsed = await parseJsonResponse<unknown>(response);
      if (
        !isRecord(parsed) ||
        !isRecord(parsed.message) ||
        typeof parsed.message.id !== "string" ||
        parsed.message.id.trim().length === 0
      ) {
        throw createInvalidJuryResponseError(response.status);
      }
      return parsed as unknown as PostRoomJuryVerdictResponse;
    },
  };
}
