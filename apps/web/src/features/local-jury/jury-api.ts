import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";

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

function nonNegInt(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallback;
}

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
  rawCard: JuryVerdictCard,
): JuryVerdictCard {
  const card: Record<string, unknown> = isRecord(rawCard) ? rawCard : {};
  const rawJurors = Array.isArray(card.jurors)
    ? card.jurors.filter((juror): juror is Record<string, unknown> =>
        isRecord(juror),
      )
    : [];
  const jurors: JuryJurorVerdict[] = rawJurors
    .slice(0, MAX_JURY_JURORS)
    .map((juror) => {
      const rawLight = juror.light;
      const light: JuryVoteLight =
        rawLight === "green" ||
        rawLight === "amber" ||
        rawLight === "red" ||
        rawLight === "neutral"
          ? rawLight
          : "neutral";
      const stance: JuryVoteStance =
        typeof juror.stance === "string"
          ? (sanitizeSingleLine(juror.stance, 32, "abstain") as JuryVoteStance)
          : "abstain";
      const latency =
        typeof juror.latency_ms === "number" &&
        Number.isFinite(juror.latency_ms) &&
        juror.latency_ms >= 0
          ? Math.round(juror.latency_ms)
          : 0;
      return {
        persona_id: sanitizeSingleLine(juror.persona_id as string, 80, "juror"),
        name: sanitizeSingleLine(juror.name as string, 120, "Juror"),
        role_label: sanitizeSingleLine(
          juror.role_label as string,
          120,
          "Reviewer",
        ),
        model_id: sanitizeSingleLine(juror.model_id as string, 200, "local"),
        provider: juror.provider === "cloud" ? "cloud" : "local",
        stance,
        light,
        headline: sanitizeMultiline(
          juror.headline as string,
          MAX_JURY_HEADLINE_RUNES,
          "—",
        ),
        latency_ms: latency,
      };
    });

  const rawConsensus = Array.isArray(card.consensus) ? card.consensus : [];
  const consensus = rawConsensus
    .map((item) => sanitizeMultiline(item as string, MAX_JURY_LIST_ITEM_RUNES))
    .filter(Boolean)
    .slice(0, MAX_JURY_LIST_ITEMS);

  const isMagi = jurors.some((juror) =>
    MAGI_PRESET_ID_SET.has(juror.persona_id),
  );
  const maxNextSteps = isMagi ? MAGI_MAX_PROPOSITIONS : MAX_JURY_LIST_ITEMS;
  const rawNextSteps = Array.isArray(card.recommended_next_steps)
    ? card.recommended_next_steps
    : [];
  const recommendedNextSteps = rawNextSteps
    .map((item) => sanitizeMultiline(item as string, MAX_JURY_LIST_ITEM_RUNES))
    .filter(Boolean)
    .slice(0, maxNextSteps);

  const rawDivergences = Array.isArray(card.divergences)
    ? card.divergences.filter((div): div is Record<string, unknown> =>
        isRecord(div),
      )
    : [];
  const divergences: JuryDivergence[] = rawDivergences
    .slice(0, MAX_JURY_DIVERGENCES)
    .map((div) => {
      const rawPositions = Array.isArray(div.positions)
        ? div.positions.filter((pos): pos is Record<string, unknown> =>
            isRecord(pos),
          )
        : [];
      return {
        topic: sanitizeMultiline(
          div.topic as string,
          MAX_JURY_DIVERGENCE_TOPIC_RUNES,
        ),
        positions: rawPositions
          .slice(0, MAX_JURY_JURORS)
          .map((pos) => ({
            personaId: sanitizeSingleLine(pos.personaId as string, 80),
            stance: sanitizeMultiline(
              pos.stance as string,
              MAX_JURY_DIVERGENCE_STANCE_RUNES,
            ),
          }))
          .filter((pos) => pos.personaId.length > 0 && pos.stance.length > 0),
      };
    })
    .filter((div) => div.topic.length > 0);

  const redacted =
    typeof card.airlock_redacted_count === "number" &&
    Number.isFinite(card.airlock_redacted_count) &&
    card.airlock_redacted_count > 0
      ? Math.round(card.airlock_redacted_count)
      : undefined;

  const rawMemoryGuard = isRecord(card.memory_guard) ? card.memory_guard : {};
  const estimatedKv =
    typeof rawMemoryGuard.estimated_kv_delta_mib === "number" &&
    Number.isFinite(rawMemoryGuard.estimated_kv_delta_mib) &&
    rawMemoryGuard.estimated_kv_delta_mib >= 0
      ? rawMemoryGuard.estimated_kv_delta_mib
      : 0;
  const activeLocalModelId =
    typeof rawMemoryGuard.active_local_model_id === "string"
      ? sanitizeSingleLine(rawMemoryGuard.active_local_model_id, 200) || null
      : null;

  const rawTallies = isRecord(card.tallies) ? card.tallies : {};
  const verdictLabel: JuryVerdictLabel =
    typeof card.verdict_label === "string"
      ? (sanitizeSingleLine(
          card.verdict_label,
          64,
          "caution",
        ) as JuryVerdictLabel)
      : "caution";
  const juryMode: JuryMode =
    typeof card.jury_mode === "string"
      ? (sanitizeSingleLine(
          card.jury_mode,
          64,
          "single_local_multi_persona",
        ) as JuryMode)
      : "single_local_multi_persona";
  const parseMode: JuryParseMode =
    typeof card.parse_mode === "string"
      ? (sanitizeSingleLine(card.parse_mode, 32, "structured") as JuryParseMode)
      : "structured";
  const roundsCompleted =
    typeof card.rounds_completed === "number" &&
    Number.isFinite(card.rounds_completed)
      ? Math.min(12, Math.max(1, Math.round(card.rounds_completed)))
      : 1;
  const totalTokens =
    typeof card.total_tokens === "number" &&
    Number.isFinite(card.total_tokens) &&
    card.total_tokens >= 0
      ? Math.round(card.total_tokens)
      : 0;

  return {
    schema_version: 1,
    debate_id: sanitizeSingleLine(card.debate_id as string, 128, "debate"),
    topic: sanitizeMultiline(
      card.topic as string,
      MAX_JURY_TOPIC_RUNES,
      "Jury topic",
    ),
    jury_mode: juryMode,
    summary: sanitizeMultiline(
      card.summary as string,
      MAX_JURY_SUMMARY_RUNES,
      "No synthesis summary returned.",
    ),
    verdict_label: verdictLabel,
    tallies: {
      support: nonNegInt(rawTallies.support),
      caution: nonNegInt(rawTallies.caution),
      oppose: nonNegInt(rawTallies.oppose),
      abstain: nonNegInt(rawTallies.abstain),
    },
    jurors,
    consensus,
    divergences,
    recommended_next_steps: recommendedNextSteps,
    rounds_completed: roundsCompleted,
    total_tokens: totalTokens,
    budget_exhausted: card.budget_exhausted === true,
    parse_mode: parseMode,
    memory_guard: {
      constrained_24gb: rawMemoryGuard.constrained_24gb === true,
      max_active_debates: nonNegInt(
        rawMemoryGuard.max_active_debates,
        DEFAULT_MEMORY_GUARD.max_active_debates,
      ),
      effective_concurrency: nonNegInt(
        rawMemoryGuard.effective_concurrency,
        DEFAULT_MEMORY_GUARD.effective_concurrency,
      ),
      active_local_model_id: activeLocalModelId,
      multi_local_blocked: rawMemoryGuard.multi_local_blocked === true,
      shared_prefix_cache_enabled:
        rawMemoryGuard.shared_prefix_cache_enabled === true,
      estimated_kv_delta_mib: estimatedKv,
    },
    details_collapsed_by_default: true,
    created_at:
      typeof card.created_at === "string"
        ? sanitizeSingleLine(card.created_at, 64)
        : "",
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
      if (!isRecord(raw)) {
        throw createInvalidJuryResponseError(response.status);
      }
      return raw as unknown as RunJuryDebateResponse;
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
            finalResult = {
              ...(parsed as unknown as RunJuryDebateResponse),
              verdict_card: normalizeVerdictCardForRoom(
                parsed.verdict_card as unknown as JuryVerdictCard,
              ),
            };
          }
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
