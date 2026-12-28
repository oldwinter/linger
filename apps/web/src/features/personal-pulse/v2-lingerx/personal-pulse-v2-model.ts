import {
  EXPERIMENTAL_FEATURES,
  type ExperimentalFeatureId,
} from "@/features/labs/experimental-features";
import type { Message } from "@/i18n/messages";

import {
  ENTITY_ANCHOR_MAX_CODE_POINTS,
  ENTITY_ANCHORS_MAX,
  MOMENT_RULE_TEXT_MAX_CODE_POINTS,
  MOMENT_SUBJECT_TITLE_MAX_CODE_POINTS,
  MOMENT_TOPIC_SIGNATURE_MAX_CODE_POINTS,
  type PersonalGoal,
  type PersonalGoalCheckpoint,
  type PersonalGoalLinkedWorkItem,
  type PersonalGoalRecommendation,
  type PersonalIdea,
  type PersonalIdeaEvidenceItem,
  type PersonalIdeaSuggestionCategory,
  type PersonalMomentItem,
  type PersonalMomentsEdition,
  type PersonalPulseCuration,
  type UpdatePersonalPulseCurationRequest,
} from "../queries";
import { personalPulseV2Messages as v2m } from "./personal-pulse-v2.messages";

export {
  ENTITY_ANCHOR_MAX_CODE_POINTS,
  ENTITY_ANCHORS_MAX,
  MOMENT_RULE_TEXT_MAX_CODE_POINTS,
  MOMENT_SUBJECT_TITLE_MAX_CODE_POINTS,
  MOMENT_TOPIC_SIGNATURE_MAX_CODE_POINTS,
};

export const CURATION_FOCUS_PROMPT_MAX_CODE_POINTS = 400;
export const CURATION_MUTED_TOPICS_MAX = 32;
export const CURATION_MUTED_TOPIC_MAX_CODE_POINTS = 120;
export const CURATION_DEFAULT_MORNING_HOUR = 7;
export const GOAL_CHECKPOINT_TITLE_MAX_CODE_POINTS = 180;
export const GOAL_CHECKPOINTS_MAX = 24;
export const GOAL_EVIDENCE_NOTE_MAX_CODE_POINTS = 320;
export const IDEA_TAG_MAX_CODE_POINTS = 32;
export const IDEA_TAGS_MAX = 8;
export const MOMENT_PRIMARY_MAX = 5;

export type IdeaCategoryFilter =
  | "all"
  | Exclude<PersonalIdeaSuggestionCategory, "manual">;

export type MomentPrimaryAction =
  | {
      readonly kind: "delegate";
      readonly actionKind: "chat" | "delegate";
      readonly label: string;
      readonly prompt: string;
    }
  | {
      readonly kind: "navigate";
      readonly actionKind: "open" | "review" | "verify";
      readonly label: string;
      readonly to: string;
    };

export interface CurationDraftInput {
  readonly focusPrompt: string;
  readonly mutedTopics: readonly string[];
  readonly autoNightlyEnabled: boolean;
  readonly localMorningHour: number;
  readonly timezone?: string;
}

export type CurationValidationResult =
  | {
      readonly ok: true;
      readonly payload: UpdatePersonalPulseCurationRequest;
      readonly focusCodePoints: number;
    }
  | {
      readonly ok: false;
      readonly reason: "focus_prompt_too_long";
      readonly focusCodePoints: number;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function safeScalarString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalScalarString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function countCodePoints(text: string): number {
  let count = 0;
  for (const _ of text) {
    count += 1;
  }
  return count;
}

export function truncateCodePoints(
  text: string,
  maxCodePoints: number,
): string {
  const trimmed = text.trim();
  if (!trimmed || maxCodePoints <= 0) return "";
  const chars = Array.from(trimmed);
  if (chars.length <= maxCodePoints) return trimmed;
  return chars.slice(0, maxCodePoints).join("").trim();
}

export function truncateOpaqueCodePoints(
  text: string,
  maxCodePoints: number,
): string {
  if (!text || maxCodePoints <= 0) return "";
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints) return text;
  return chars.slice(0, maxCodePoints).join("");
}

export function normalizeIdeaTags(
  items: readonly unknown[] | null | undefined,
): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const truncated = truncateCodePoints(item, IDEA_TAG_MAX_CODE_POINTS);
    if (!truncated) continue;
    const key = truncated.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(truncated);
    if (out.length >= IDEA_TAGS_MAX) break;
  }
  return out;
}

export function normalizeGoalCheckpointsInput(
  items: readonly {
    readonly evidence_note?: string;
    readonly id?: string;
    readonly kind?: PersonalGoalCheckpoint["kind"];
    readonly title: string;
    readonly verified?: boolean;
    readonly work_item_id?: string;
  }[],
): {
  evidence_note?: string;
  id?: string;
  kind?: PersonalGoalCheckpoint["kind"];
  title: string;
  verified?: boolean;
  work_item_id?: string;
}[] {
  const out: {
    evidence_note?: string;
    id?: string;
    kind?: PersonalGoalCheckpoint["kind"];
    title: string;
    verified?: boolean;
    work_item_id?: string;
  }[] = [];
  for (const item of items) {
    const title = truncateCodePoints(
      safeScalarString(item.title),
      GOAL_CHECKPOINT_TITLE_MAX_CODE_POINTS,
    );
    if (!title) continue;
    const evidenceNote =
      typeof item.evidence_note === "string"
        ? truncateCodePoints(
            item.evidence_note,
            GOAL_EVIDENCE_NOTE_MAX_CODE_POINTS,
          )
        : undefined;
    out.push({
      ...(evidenceNote ? { evidence_note: evidenceNote } : {}),
      ...(item.id ? { id: item.id } : {}),
      ...(item.kind ? { kind: item.kind } : {}),
      title,
      ...(typeof item.verified === "boolean"
        ? { verified: item.verified }
        : {}),
      ...(item.work_item_id ? { work_item_id: item.work_item_id } : {}),
    });
    if (out.length >= GOAL_CHECKPOINTS_MAX) break;
  }
  return out;
}

export function safeStringList(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

export function safeMutedTopics(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const truncated = truncateCodePoints(
      item,
      CURATION_MUTED_TOPIC_MAX_CODE_POINTS,
    );
    if (!truncated) continue;
    const key = truncated.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(truncated);
    if (out.length >= CURATION_MUTED_TOPICS_MAX) break;
  }
  return out;
}

export function safeEvidenceRefs(items: unknown): PersonalIdeaEvidenceItem[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: PersonalIdeaEvidenceItem[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.label !== "string" ||
      item.label.trim().length === 0 ||
      typeof item.kind !== "string" ||
      item.kind.trim().length === 0
    ) {
      continue;
    }
    const candidate: PersonalIdeaEvidenceItem = {
      ...(typeof item.date === "string" ? { date: item.date } : {}),
      kind: item.kind,
      label: item.label,
      ...(typeof item.ref === "string" ? { ref: item.ref } : {}),
    };
    const dedupeKey = `${candidate.kind}:${candidate.ref ?? candidate.label}:${candidate.date ?? ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(candidate);
  }
  return out;
}

export function safeMoments(items: unknown): PersonalMomentItem[] {
  if (!Array.isArray(items)) return [];
  const out: PersonalMomentItem[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.key !== "string" ||
      item.key.trim().length === 0
    ) {
      continue;
    }
    const raw = item as unknown as PersonalMomentItem;
    const rawProof = isRecord(item.proof) ? item.proof : null;
    const rawAction = isRecord(item.recommended_action)
      ? item.recommended_action
      : null;
    out.push({
      ...raw,
      evidence_refs: safeEvidenceRefs(item.evidence_refs),
      goal_id: optionalScalarString(item.goal_id),
      key: item.key,
      proof: rawProof
        ? {
            detail: safeScalarString(rawProof.detail),
            digest: optionalScalarString(rawProof.digest),
            label: safeScalarString(rawProof.label),
            status: safeScalarString(rawProof.status),
          }
        : undefined,
      recommended_action: rawAction
        ? {
            action_kind: rawAction.action_kind as NonNullable<
              PersonalMomentItem["recommended_action"]
            >["action_kind"],
            label: safeScalarString(rawAction.label),
            route_path: optionalScalarString(rawAction.route_path),
            run_prompt: optionalScalarString(rawAction.run_prompt),
          }
        : undefined,
      route_path: optionalScalarString(item.route_path),
      snoozed_until: optionalScalarString(item.snoozed_until),
      source_label: safeScalarString(item.source_label),
      source_ref: optionalScalarString(item.source_ref),
      summary: safeScalarString(item.summary),
      timestamp: safeScalarString(item.timestamp),
      title: safeScalarString(item.title),
      topic_signature: optionalScalarString(item.topic_signature),
    });
  }
  return out;
}

export function safeOverflowMoments(items: unknown): PersonalMomentItem[] {
  return safeMoments(items);
}

export function safeIdeas(items: unknown): PersonalIdea[] {
  if (!Array.isArray(items)) return [];
  const out: PersonalIdea[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      item.id.trim().length === 0
    ) {
      continue;
    }
    const raw = item as unknown as PersonalIdea;
    out.push({
      ...raw,
      evidence: safeEvidenceRefs(item.evidence),
      id: item.id,
      last_run_room_id: optionalScalarString(item.last_run_room_id),
      locale: optionalScalarString(item.locale),
      promoted_goal_id: optionalScalarString(item.promoted_goal_id),
      run_prompt: optionalScalarString(item.run_prompt),
      suggested_first_step: safeScalarString(item.suggested_first_step),
      summary: safeScalarString(item.summary),
      tags: safeStringList(item.tags),
      tenant_id: safeScalarString(item.tenant_id),
      title: safeScalarString(item.title),
      topic_signature: optionalScalarString(item.topic_signature),
      why_now: safeScalarString(item.why_now),
    });
  }
  return out;
}

export function safeGoals(items: unknown): PersonalGoal[] {
  if (!Array.isArray(items)) return [];
  const out: PersonalGoal[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      item.id.trim().length === 0
    ) {
      continue;
    }
    const raw = item as unknown as PersonalGoal;
    const rawBoundaries = isRecord(item.boundaries) ? item.boundaries : null;
    const rawRev = item.contract_revision;
    const contractRevision =
      typeof rawRev === "number" && Number.isFinite(rawRev) && rawRev >= 1
        ? Math.trunc(rawRev)
        : 1;
    const rawProgress = item.progress_percent;
    const progressPercent =
      typeof rawProgress === "number" && Number.isFinite(rawProgress)
        ? Math.min(100, Math.max(0, Math.round(rawProgress)))
        : 0;
    out.push({
      ...raw,
      boundaries: rawBoundaries
        ? {
            budget_cap: optionalScalarString(rawBoundaries.budget_cap),
            notes: optionalScalarString(rawBoundaries.notes),
            quiet_hours: optionalScalarString(rawBoundaries.quiet_hours),
            write_policy: optionalScalarString(rawBoundaries.write_policy),
          }
        : {},
      checkpoints: safeCheckpoints(item.checkpoints),
      contract_revision: contractRevision,
      id: item.id,
      linked_work_item_ids: safeStringList(item.linked_work_item_ids),
      linked_work_items: safeLinkedWorkItems(item.linked_work_items),
      next_step_nudge: optionalScalarString(item.next_step_nudge),
      outcome: safeScalarString(item.outcome),
      progress_percent: progressPercent,
      recommended_next_step: optionalScalarString(item.recommended_next_step),
      source_idea_id: optionalScalarString(item.source_idea_id),
      target_date: optionalScalarString(item.target_date),
      tenant_id: safeScalarString(item.tenant_id),
      title: safeScalarString(item.title),
    });
  }
  return out;
}

export function safeCheckpoints(items: unknown): PersonalGoalCheckpoint[] {
  if (!Array.isArray(items)) return [];
  const out: PersonalGoalCheckpoint[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      item.id.trim().length === 0
    ) {
      continue;
    }
    const raw = item as unknown as PersonalGoalCheckpoint;
    const linked = isRecord(item.linked_work_item)
      ? safeLinkedWorkItems([item.linked_work_item])[0]
      : undefined;
    out.push({
      ...raw,
      evidence_digest: optionalScalarString(item.evidence_digest),
      evidence_note: optionalScalarString(item.evidence_note),
      id: item.id,
      linked_work_item: linked,
      title: safeScalarString(item.title),
      verified: Boolean(item.verified),
      work_item_id: optionalScalarString(item.work_item_id),
    });
  }
  return out;
}

export function safeLinkedWorkItems(
  items: unknown,
): PersonalGoalLinkedWorkItem[] {
  if (!Array.isArray(items)) return [];
  const out: PersonalGoalLinkedWorkItem[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      item.id.trim().length === 0
    ) {
      continue;
    }
    const raw = item as unknown as PersonalGoalLinkedWorkItem;
    const num =
      typeof item.number === "number" && Number.isFinite(item.number)
        ? Math.trunc(item.number)
        : 0;
    out.push({
      ...raw,
      id: item.id,
      number: num,
      title: safeScalarString(item.title),
    });
  }
  return out;
}

export function safeGoalRecommendations(
  items: unknown,
): PersonalGoalRecommendation[] {
  if (!Array.isArray(items)) return [];
  const out: PersonalGoalRecommendation[] = [];
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.title !== "string" ||
      item.title.trim().length === 0
    ) {
      continue;
    }
    const raw = item as unknown as PersonalGoalRecommendation;
    out.push({
      ...raw,
      checkpoints: safeStringList(item.checkpoints),
      evidence: safeEvidenceRefs(item.evidence),
      outcome: safeScalarString(item.outcome),
      rationale: safeScalarString(item.rationale),
      source_idea_id: optionalScalarString(item.source_idea_id),
      source_key: safeScalarString(item.source_key),
      title: item.title,
    });
  }
  return out;
}

export function clampMorningHour(hour: unknown): number {
  const numeric = typeof hour === "number" ? hour : Number(hour);
  if (!Number.isFinite(numeric)) return CURATION_DEFAULT_MORNING_HOUR;
  const rounded = Math.trunc(numeric);
  return Math.min(23, Math.max(0, rounded));
}

export function formatMorningHour(hour: number): string {
  const clamped = clampMorningHour(hour);
  return `${String(clamped).padStart(2, "0")}:00`;
}

export function resolveBrowserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.trim().length > 0) {
      return tz.trim();
    }
  } catch {
    // Fall back to UTC in restricted environments.
  }
  return "UTC";
}

export function normalizeCurationState(
  raw: PersonalPulseCuration | null | undefined,
): PersonalPulseCuration {
  return {
    auto_nightly_enabled:
      typeof raw?.auto_nightly_enabled === "boolean"
        ? raw.auto_nightly_enabled
        : true,
    focus_prompt: typeof raw?.focus_prompt === "string" ? raw.focus_prompt : "",
    local_morning_hour: clampMorningHour(
      raw?.local_morning_hour ?? CURATION_DEFAULT_MORNING_HOUR,
    ),
    muted_topics: safeMutedTopics(raw?.muted_topics),
    timezone:
      typeof raw?.timezone === "string" && raw.timezone.trim().length > 0
        ? raw.timezone.trim()
        : resolveBrowserTimeZone(),
    updated_at: raw?.updated_at,
  };
}

export function validateAndNormalizeCurationDraft(
  draft: CurationDraftInput,
  baseline?: PersonalPulseCuration,
): CurationValidationResult {
  const focusPrompt = draft.focusPrompt.trim();
  const focusCodePoints = countCodePoints(focusPrompt);
  if (focusCodePoints > CURATION_FOCUS_PROMPT_MAX_CODE_POINTS) {
    return {
      focusCodePoints,
      ok: false,
      reason: "focus_prompt_too_long",
    };
  }
  const normalizedMuted = safeMutedTopics(draft.mutedTopics);
  const normalizedHour = clampMorningHour(draft.localMorningHour);
  const normalizedAuto = Boolean(draft.autoNightlyEnabled);
  const timezone =
    typeof draft.timezone === "string" && draft.timezone.trim().length > 0
      ? draft.timezone.trim()
      : resolveBrowserTimeZone();

  if (baseline) {
    const base = normalizeCurationState(baseline);
    const patch: UpdatePersonalPulseCurationRequest = {};
    if (focusPrompt !== base.focus_prompt.trim()) {
      patch.focus_prompt = focusPrompt;
    }
    const baseMuted = safeMutedTopics(base.muted_topics);
    const mutedChanged =
      normalizedMuted.length !== baseMuted.length ||
      normalizedMuted.some((topic, idx) => topic !== baseMuted[idx]);
    if (mutedChanged) {
      patch.muted_topics = normalizedMuted;
    }
    if (normalizedAuto !== base.auto_nightly_enabled) {
      patch.auto_nightly_enabled = normalizedAuto;
    }
    if (normalizedHour !== base.local_morning_hour) {
      patch.local_morning_hour = normalizedHour;
      patch.timezone = timezone;
    }
    return {
      focusCodePoints,
      ok: true,
      payload: patch,
    };
  }

  return {
    focusCodePoints,
    ok: true,
    payload: {
      auto_nightly_enabled: normalizedAuto,
      focus_prompt: focusPrompt,
      local_morning_hour: normalizedHour,
      muted_topics: normalizedMuted,
      timezone,
    },
  };
}

export function experimentalFeatureForPulseRoute(
  routePath: string | null | undefined,
): ExperimentalFeatureId | undefined {
  if (!routePath) return undefined;
  const pathOnly = routePath.split(/[?#]/, 1)[0] ?? "";
  const tenantRelative = pathOnly.replace(/^\/t\/[^/]+/, "");
  if (
    tenantRelative === "/library/life-alchemy" ||
    tenantRelative.startsWith("/library/life-alchemy/") ||
    tenantRelative === "/wiki/life-alchemy" ||
    tenantRelative.startsWith("/wiki/life-alchemy/")
  ) {
    return "life-alchemy";
  }
  for (const feature of EXPERIMENTAL_FEATURES) {
    if (!feature.routeSuffix) continue;
    if (
      tenantRelative === feature.routeSuffix ||
      tenantRelative.startsWith(`${feature.routeSuffix}/`)
    ) {
      return feature.id;
    }
  }
  return undefined;
}

const PULSE_ROUTE_ORIGIN = "https://pulse.local";

function extractCanonicalTenantSegments(
  pathname: string,
  currentTenantId?: string,
): readonly string[] | null {
  const segments: string[] = [];
  for (const segment of pathname.split("/")) {
    if (!segment) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return null;
    }
    segments.push(segment);
  }
  if (segments.length < 2 || segments[0] !== "t") return null;
  let decodedTenant: string;
  try {
    decodedTenant = decodeURIComponent(segments[1]!);
  } catch {
    return null;
  }
  if (!decodedTenant) return null;
  if (currentTenantId !== undefined && decodedTenant !== currentTenantId) {
    return null;
  }
  return segments;
}

/**
 * Strictly allows same-origin tenant-scoped routes (`/t/...`), canonicalizing
 * dot segments and repeated slashes BEFORE validating tenant ownership and Lab
 * gates, while rejecting external URLs, protocol-relative `//`, encoded path
 * separators/dot segments (`%2f`/`%5c`/`%2e`), backslashes, and control chars.
 */
export function resolveSafePulseRoutePath(
  routePath: string | null | undefined,
  options: {
    readonly currentTenantId?: string;
    readonly isLabEnabled?: (id: ExperimentalFeatureId) => boolean;
    readonly lifeAlchemyEnabled?: boolean;
  } = {},
): string | null {
  if (typeof routePath !== "string") return null;
  const trimmed = routePath.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  if (trimmed.includes("\\")) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }

  const rawPathEnd = trimmed.search(/[?#]/);
  const rawPathname =
    rawPathEnd === -1 ? trimmed : trimmed.slice(0, rawPathEnd);
  const rawSuffix = rawPathEnd === -1 ? "" : trimmed.slice(rawPathEnd);
  if (/%2f|%5c|%2e/i.test(rawPathname)) return null;

  const collapsedPathname = rawPathname.replace(/\/{2,}/g, "/");
  let parsedRaw: URL;
  let parsedCollapsed: URL;
  try {
    parsedRaw = new URL(trimmed, PULSE_ROUTE_ORIGIN);
    parsedCollapsed = new URL(
      `${collapsedPathname}${rawSuffix}`,
      PULSE_ROUTE_ORIGIN,
    );
  } catch {
    return null;
  }
  if (
    parsedRaw.origin !== PULSE_ROUTE_ORIGIN ||
    parsedCollapsed.origin !== PULSE_ROUTE_ORIGIN
  ) {
    return null;
  }

  const rawSegments = extractCanonicalTenantSegments(
    parsedRaw.pathname,
    options.currentTenantId,
  );
  const collapsedSegments = extractCanonicalTenantSegments(
    parsedCollapsed.pathname,
    options.currentTenantId,
  );
  if (!rawSegments || !collapsedSegments) return null;
  if (
    rawSegments.length !== collapsedSegments.length ||
    rawSegments.some((segment, idx) => segment !== collapsedSegments[idx])
  ) {
    return null;
  }

  const canonicalPath = `/${collapsedSegments.join("/")}`;
  const requiredLab = experimentalFeatureForPulseRoute(canonicalPath);
  if (requiredLab) {
    if (options.isLabEnabled) {
      if (!options.isLabEnabled(requiredLab)) return null;
    } else if (requiredLab === "life-alchemy" && !options.lifeAlchemyEnabled) {
      return null;
    }
  }
  return `${canonicalPath}${parsedCollapsed.search}${parsedCollapsed.hash}`;
}

export function resolveEvidenceRoutePath(
  tenantId: string,
  evidence: PersonalIdeaEvidenceItem,
  lifeAlchemyEnabled = false,
): string | null {
  const encodedTenant = encodeURIComponent(tenantId);
  const ref = typeof evidence.ref === "string" ? evidence.ref.trim() : "";
  switch (evidence.kind) {
    case "work_item":
    case "tracking_item":
      return ref
        ? `/t/${encodedTenant}/dashboard/${encodeURIComponent(ref)}`
        : null;
    case "meeting":
    case "meeting_memo":
      return ref
        ? `/t/${encodedTenant}/library/meetings?entry=${encodeURIComponent(ref)}`
        : `/t/${encodedTenant}/library/meetings`;
    case "pocket_note":
      return `/t/${encodedTenant}/library/day`;
    case "wiki":
    case "wiki_page":
    case "wiki_proposal":
      return `/t/${encodedTenant}/library/wiki`;
    case "conversation":
    case "automation":
      return ref
        ? `/t/${encodedTenant}/rooms/${encodeURIComponent(ref)}/chat`
        : null;
    case "document":
      return `/t/${encodedTenant}/library`;
    case "goal":
      return ref
        ? `/t/${encodedTenant}/goals?goal=${encodeURIComponent(ref)}`
        : `/t/${encodedTenant}/goals`;
    case "idea":
      return `/t/${encodedTenant}/ideas`;
    case "undercurrent":
    case "life_alchemy":
      return lifeAlchemyEnabled
        ? `/t/${encodedTenant}/library/life-alchemy`
        : null;
    default:
      return null;
  }
}

export function resolveMomentPrimaryAction(
  moment: PersonalMomentItem,
  options: {
    readonly currentTenantId?: string;
    readonly fallbackOpenLabel: string;
    readonly isLabEnabled?: (id: ExperimentalFeatureId) => boolean;
    readonly lifeAlchemyEnabled?: boolean;
  },
): MomentPrimaryAction | null {
  const recommended = moment.recommended_action;
  if (recommended && typeof recommended.label === "string") {
    const label = recommended.label.trim();
    if (label) {
      if (
        (recommended.action_kind === "delegate" ||
          recommended.action_kind === "chat") &&
        typeof recommended.run_prompt === "string" &&
        recommended.run_prompt.trim().length > 0
      ) {
        return {
          actionKind: recommended.action_kind,
          kind: "delegate",
          label,
          prompt: recommended.run_prompt.trim(),
        };
      }
      if (
        recommended.action_kind === "open" ||
        recommended.action_kind === "verify" ||
        recommended.action_kind === "review"
      ) {
        const safeRoute = resolveSafePulseRoutePath(
          recommended.route_path ?? moment.route_path,
          options,
        );
        if (safeRoute) {
          return {
            actionKind: recommended.action_kind,
            kind: "navigate",
            label,
            to: safeRoute,
          };
        }
      }
    }
  }

  const fallbackRoute = resolveSafePulseRoutePath(moment.route_path, options);
  if (fallbackRoute) {
    return {
      actionKind: "open",
      kind: "navigate",
      label: options.fallbackOpenLabel,
      to: fallbackRoute,
    };
  }
  return null;
}

export type PromotableMomentFeedbackAction =
  | "stay_silent"
  | "follow_up_later"
  | "tell_sooner";

export function isPromotableMomentFeedbackAction(
  action: string | undefined,
): action is PromotableMomentFeedbackAction {
  return (
    action === "stay_silent" ||
    action === "follow_up_later" ||
    action === "tell_sooner"
  );
}

export function extractMomentFeedbackScope(moment: PersonalMomentItem): {
  readonly topicSignature?: string;
  readonly entityAnchors?: readonly string[];
} {
  const topicSignature =
    typeof moment.topic_signature === "string"
      ? truncateOpaqueCodePoints(
          moment.topic_signature,
          MOMENT_TOPIC_SIGNATURE_MAX_CODE_POINTS,
        ) || undefined
      : undefined;
  const refs = safeEvidenceRefs(moment.evidence_refs);
  const seen = new Set<string>();
  const anchors: string[] = [];
  for (const ref of refs) {
    const label = truncateCodePoints(ref.label, ENTITY_ANCHOR_MAX_CODE_POINTS);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    anchors.push(label);
    if (anchors.length >= ENTITY_ANCHORS_MAX) break;
  }
  return {
    ...(anchors.length > 0 ? { entityAnchors: anchors } : {}),
    ...(topicSignature ? { topicSignature } : {}),
  };
}

export function localizeHumanSourceMessage(
  raw: string | null | undefined,
): Message<string> | null {
  const value = typeof raw === "string" ? raw.trim() : "";
  switch (value) {
    case "Goal Contract":
    case "Goals":
      return v2m.momentSourceGoals;
    case "Work Items":
    case "Tasks":
      return v2m.momentSourceTasks;
    case "Dreaming Rules":
    case "Preferences":
      return v2m.momentSourcePreferences;
    case "Ideas Desk":
    case "Ideas":
      return v2m.momentSourceIdeas;
    case "Meetings":
    case "Meeting notes":
      return v2m.momentSourceMeetings;
    case "Pocket Notes":
      return v2m.momentSourcePocketNotes;
    case "Life Alchemy":
    case "life_alchemy":
      return v2m.momentSourceReflections;
    case "Personal Wiki":
    case "personal_wiki":
    case "wiki_proposals":
      return v2m.momentSourceWiki;
    case "Conversations":
    case "conversations":
      return v2m.momentSourceConversations;
    case "Documents":
    case "documents":
      return v2m.momentSourceDocuments;
    case "Automations":
    case "automations":
      return v2m.momentSourceAutomations;
    default:
      return null;
  }
}

export function normalizeSuggestionCategory(
  idea: Pick<PersonalIdea, "origin_kind" | "suggestion_category">,
): PersonalIdeaSuggestionCategory {
  switch (idea.suggestion_category) {
    case "errand":
    case "connection":
    case "unblock":
    case "wiki_gap":
    case "manual":
      return idea.suggestion_category;
    default:
      break;
  }
  switch (idea.origin_kind) {
    case "meeting":
    case "unmet_promise":
      return "errand";
    case "wiki_collision":
      return "wiki_gap";
    case "local_pattern":
    case "undercurrent":
      return "connection";
    case "pocket_note":
    case "manual":
    default:
      return "manual";
  }
}

export function suggestionCategoryMessage(
  category: PersonalIdeaSuggestionCategory,
): Message<string> {
  switch (category) {
    case "errand":
      return v2m.ideasCategoryErrand;
    case "connection":
      return v2m.ideasCategoryConnection;
    case "unblock":
      return v2m.ideasCategoryUnblock;
    case "wiki_gap":
      return v2m.ideasCategoryWikiGap;
    case "manual":
      return v2m.ideasCategoryManual;
  }
}

export function resolveIdeaRunPrompt(
  idea: PersonalIdea,
  buildFallback: (idea: PersonalIdea) => string,
): string {
  if (
    typeof idea.run_prompt === "string" &&
    idea.run_prompt.trim().length > 0
  ) {
    return idea.run_prompt.trim();
  }
  return buildFallback(idea);
}

export function resolveGoalCoachNudge(goal: PersonalGoal): string {
  if (
    typeof goal.next_step_nudge === "string" &&
    goal.next_step_nudge.trim().length > 0
  ) {
    return goal.next_step_nudge.trim();
  }
  if (
    typeof goal.recommended_next_step === "string" &&
    goal.recommended_next_step.trim().length > 0
  ) {
    return goal.recommended_next_step.trim();
  }
  return "";
}

export function sanitizeModelLabel(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    out += raw[i]!;
  }
  return out.trim().slice(0, 80);
}

export function isFallbackEdition(
  edition: PersonalMomentsEdition | null | undefined,
): boolean {
  return edition?.generation_source === "fallback";
}
