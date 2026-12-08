import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { BuiltInPersonaPresetId } from "@/features/model-arena-forge/types";
import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";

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
  readonly presetId: BuiltInPersonaPresetId;
  readonly modelId: string;
  readonly provider: JuryPersonaProvider;
}

export interface RunJuryDebateInput {
  readonly topic: string;
  readonly context?: string;
  readonly personas: readonly RunJuryPersonaInput[];
  readonly rounds: number;
  readonly moderatorModelId?: string;
  readonly moderatorProvider?: JuryPersonaProvider;
}

export interface RunJuryDebateResponse {
  readonly debateId: string;
  readonly topic: string;
  readonly verdict_card?: JuryVerdictCard;
  readonly totalTokens?: number;
  readonly budgetExhausted?: boolean;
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
    readonly message: string;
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

/** Strips unsafe control chars and truncates cleanly by Unicode code points. */
export function sanitizeAndClipRunes(
  value: string,
  maxRunes: number,
  fallback = "",
): string {
  // Preserve spaces, tabs, and newlines; remove NUL and other C0/C1 controls.
  let cleaned = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))
    ) {
      cleaned += ch;
    }
  }
  const trimmed = cleaned.trim();
  if (!trimmed) return fallback;
  const runes = Array.from(trimmed);
  if (runes.length <= maxRunes) return trimmed;
  if (maxRunes <= 1) return runes.slice(0, maxRunes).join("");
  return `${runes
    .slice(0, maxRunes - 1)
    .join("")
    .trimEnd()}…`;
}

/**
 * Normalizes a `#07-B` `verdict_card` to satisfy every TeamHub `#07-C`
 * validation cap (`topic <= 500`, rounded integer `latency_ms`, bounded list
 * counts/lengths) before posting via `POST /v0/rooms/:roomId/jury-verdicts`.
 */
export function normalizeVerdictCardForRoom(
  card: JuryVerdictCard,
  airlockRedactedCount?: number,
): JuryVerdictCard {
  const jurors = card.jurors.slice(0, MAX_JURY_JURORS).map((juror) => ({
    ...juror,
    persona_id: sanitizeAndClipRunes(juror.persona_id, 80, "juror"),
    name: sanitizeAndClipRunes(juror.name, 120, "Juror"),
    role_label: sanitizeAndClipRunes(juror.role_label, 120, "Reviewer"),
    model_id: sanitizeAndClipRunes(juror.model_id, 200, "local"),
    headline: sanitizeAndClipRunes(
      juror.headline,
      MAX_JURY_HEADLINE_RUNES,
      "—",
    ),
    latency_ms: Math.max(
      0,
      Number.isFinite(juror.latency_ms) ? Math.round(juror.latency_ms) : 0,
    ),
  }));

  const consensus = card.consensus
    .map((item) => sanitizeAndClipRunes(item, MAX_JURY_LIST_ITEM_RUNES))
    .filter(Boolean)
    .slice(0, MAX_JURY_LIST_ITEMS);

  const recommendedNextSteps = card.recommended_next_steps
    .map((item) => sanitizeAndClipRunes(item, MAX_JURY_LIST_ITEM_RUNES))
    .filter(Boolean)
    .slice(0, MAX_JURY_LIST_ITEMS);

  const divergences = card.divergences
    .slice(0, MAX_JURY_DIVERGENCES)
    .map((div) => ({
      topic: sanitizeAndClipRunes(div.topic, MAX_JURY_DIVERGENCE_TOPIC_RUNES),
      positions: div.positions
        .slice(0, MAX_JURY_JURORS)
        .map((pos) => ({
          personaId: sanitizeAndClipRunes(pos.personaId, 80),
          stance: sanitizeAndClipRunes(
            pos.stance,
            MAX_JURY_DIVERGENCE_STANCE_RUNES,
          ),
        }))
        .filter((pos) => pos.personaId.length > 0 && pos.stance.length > 0),
    }))
    .filter((div) => div.topic.length > 0);

  const redacted =
    card.airlock_redacted_count !== undefined &&
    Number.isFinite(card.airlock_redacted_count)
      ? Math.max(0, Math.round(card.airlock_redacted_count))
      : airlockRedactedCount !== undefined &&
          Number.isFinite(airlockRedactedCount)
        ? Math.max(0, Math.round(airlockRedactedCount))
        : undefined;

  const estimatedKv = Number.isFinite(card.memory_guard.estimated_kv_delta_mib)
    ? Math.max(0, card.memory_guard.estimated_kv_delta_mib)
    : 0;

  return {
    ...card,
    schema_version: 1,
    debate_id: sanitizeAndClipRunes(card.debate_id, 128, "debate"),
    topic: sanitizeAndClipRunes(card.topic, MAX_JURY_TOPIC_RUNES, "Jury topic"),
    summary: sanitizeAndClipRunes(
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
      ...card.memory_guard,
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

export interface LocalJuryClient {
  getGuardStatus(signal?: AbortSignal): Promise<JuryMemoryGuardStatus>;
  runDebate(
    input: RunJuryDebateInput,
    signal?: AbortSignal,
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
