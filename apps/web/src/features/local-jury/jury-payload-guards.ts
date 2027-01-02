import { isRecord } from "@linger/service-kit";

import { sanitizeMultiline, sanitizeSingleLine } from "./jury-text-sanitizer";

/** Local MAGI Reading Club preset IDs defined locally to avoid cross-feature coupling. */
export const MAGI_READING_PRESET_IDS = [
  "magi_melchior",
  "magi_balthasar",
  "magi_casper",
] as const;

export const MAGI_MAX_PROPOSITIONS = 3;

/** Matches TeamHub `internal/juryverdict.MaxTopicRunes`. */
export const MAX_JURY_TOPIC_RUNES = 500;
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

/** Byte-for-byte aligned with the Local Jury v1 verdict card schema. */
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

const MAGI_PRESET_ID_SET = new Set<string>(MAGI_READING_PRESET_IDS);

const DEFAULT_MEMORY_GUARD: JuryVerdictMemoryGuard = {
  constrained_24gb: false,
  max_active_debates: 1,
  effective_concurrency: 1,
  active_local_model_id: null,
  multi_local_blocked: false,
  shared_prefix_cache_enabled: false,
  estimated_kv_delta_mib: 0,
};

export function nonNegInt(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallback;
}

function normalizeJurorVerdict(
  juror: Record<string, unknown>,
): JuryJurorVerdict {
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
    role_label: sanitizeSingleLine(juror.role_label as string, 120, "Reviewer"),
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
}

function normalizeDivergences(raw: unknown): JuryDivergence[] {
  const rawDivergences = Array.isArray(raw)
    ? raw.filter((div): div is Record<string, unknown> => isRecord(div))
    : [];
  return rawDivergences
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
}

function normalizeVerdictMemoryGuard(raw: unknown): JuryVerdictMemoryGuard {
  const rawMemoryGuard = isRecord(raw) ? raw : {};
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
  return {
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
  };
}

/**
 * Normalizes a `verdict_card` to satisfy every TeamHub validation cap
 * (`topic <= 500`, rounded integer `latency_ms`, bounded list counts/lengths,
 * single-line vs multiline control-character parity) before posting or
 * rendering persisted room verdicts.
 */
export function normalizeVerdictCardForRoom(
  rawCard: JuryVerdictCard,
): JuryVerdictCard {
  const card: Record<string, unknown> = isRecord(rawCard) ? rawCard : {};
  const rawJurors = Array.isArray(card.jurors)
    ? card.jurors.filter((juror): juror is Record<string, unknown> =>
        isRecord(juror),
      )
    : [];
  const jurors = rawJurors.slice(0, MAX_JURY_JURORS).map(normalizeJurorVerdict);
  const consensus = (Array.isArray(card.consensus) ? card.consensus : [])
    .map((item) => sanitizeMultiline(item as string, MAX_JURY_LIST_ITEM_RUNES))
    .filter(Boolean)
    .slice(0, MAX_JURY_LIST_ITEMS);
  const isMagi = jurors.some((juror) =>
    MAGI_PRESET_ID_SET.has(juror.persona_id),
  );
  const maxNextSteps = isMagi ? MAGI_MAX_PROPOSITIONS : MAX_JURY_LIST_ITEMS;
  const recommendedNextSteps = (
    Array.isArray(card.recommended_next_steps)
      ? card.recommended_next_steps
      : []
  )
    .map((item) => sanitizeMultiline(item as string, MAX_JURY_LIST_ITEM_RUNES))
    .filter(Boolean)
    .slice(0, maxNextSteps);
  const redacted =
    typeof card.airlock_redacted_count === "number" &&
    Number.isFinite(card.airlock_redacted_count) &&
    card.airlock_redacted_count > 0
      ? Math.round(card.airlock_redacted_count)
      : undefined;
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
    divergences: normalizeDivergences(card.divergences),
    recommended_next_steps: recommendedNextSteps,
    rounds_completed: roundsCompleted,
    total_tokens: totalTokens,
    budget_exhausted: card.budget_exhausted === true,
    parse_mode: parseMode,
    memory_guard: normalizeVerdictMemoryGuard(card.memory_guard),
    details_collapsed_by_default: true,
    created_at:
      typeof card.created_at === "string"
        ? sanitizeSingleLine(card.created_at, 64)
        : "",
    ...(redacted !== undefined ? { airlock_redacted_count: redacted } : {}),
  };
}

const VALID_VERDICT_LABELS: ReadonlySet<string> = new Set<JuryVerdictLabel>([
  "consensus",
  "split",
  "caution",
]);

function isValidStrictJuror(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.persona_id === "string" &&
    sanitizeSingleLine(raw.persona_id, 80).length > 0 &&
    typeof raw.name === "string" &&
    sanitizeSingleLine(raw.name, 120).length > 0 &&
    typeof raw.role_label === "string" &&
    sanitizeSingleLine(raw.role_label, 120).length > 0 &&
    typeof raw.model_id === "string" &&
    sanitizeSingleLine(raw.model_id, 200).length > 0 &&
    typeof raw.headline === "string" &&
    sanitizeMultiline(raw.headline, MAX_JURY_HEADLINE_RUNES).length > 0
  );
}

/**
 * Strict boundary parser for live `/v0/local-arena/debates*` `verdict_card`
 * payloads: requires a plain object matching the OpenAPI/TeamHub contract
 * (`verdict_label` in `"consensus" | "split" | "caution"`, non-empty `topic`
 * and `summary`, and `1..8` valid juror entries) before normalizing so
 * non-objects (`true`, `"error"`, `[]`, `null`), `{}`, unknown labels, and
 * empty/malformed `jurors` fail closed instead of fabricating a publishable
 * fallback verdict card.
 */
export function parseStrictVerdictCard(raw: unknown): JuryVerdictCard | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.verdict_label !== "string" ||
    !VALID_VERDICT_LABELS.has(raw.verdict_label)
  ) {
    return null;
  }
  if (
    typeof raw.topic !== "string" ||
    sanitizeMultiline(raw.topic, MAX_JURY_TOPIC_RUNES).length === 0
  ) {
    return null;
  }
  if (
    typeof raw.summary !== "string" ||
    sanitizeMultiline(raw.summary, MAX_JURY_SUMMARY_RUNES).length === 0
  ) {
    return null;
  }
  if (
    !Array.isArray(raw.jurors) ||
    raw.jurors.length < 1 ||
    raw.jurors.length > MAX_JURY_JURORS ||
    !raw.jurors.every(isValidStrictJuror)
  ) {
    return null;
  }
  return normalizeVerdictCardForRoom(raw as unknown as JuryVerdictCard);
}
