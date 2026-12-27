import {
  EXPERIMENTAL_FEATURES,
  type ExperimentalFeatureId,
} from "@/features/labs/experimental-features";
import type { Message } from "@/i18n/messages";

import type {
  PersonalGoal,
  PersonalGoalCheckpoint,
  PersonalGoalLinkedWorkItem,
  PersonalGoalRecommendation,
  PersonalIdea,
  PersonalIdeaEvidenceItem,
  PersonalIdeaSuggestionCategory,
  PersonalMomentItem,
  PersonalMomentsEdition,
  PersonalPulseCuration,
  UpdatePersonalPulseCurationRequest,
} from "../queries";
import { personalPulseV2Messages as v2m } from "./personal-pulse-v2.messages";

export const CURATION_FOCUS_PROMPT_MAX_CODE_POINTS = 400;
export const CURATION_MUTED_TOPICS_MAX = 32;
export const CURATION_DEFAULT_MORNING_HOUR = 7;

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

export function countCodePoints(text: string): number {
  let count = 0;
  for (const _ of text) {
    count += 1;
  }
  return count;
}

export function safeStringList(
  items: readonly unknown[] | null | undefined,
): string[] {
  if (!Array.isArray(items)) return [];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

export function safeMutedTopics(
  items: readonly unknown[] | null | undefined,
): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= CURATION_MUTED_TOPICS_MAX) break;
  }
  return out;
}

export function safeEvidenceRefs(
  items: readonly unknown[] | null | undefined,
): PersonalIdeaEvidenceItem[] {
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
    const candidate = item as PersonalIdeaEvidenceItem;
    const dedupeKey = `${candidate.kind}:${candidate.ref ?? candidate.label}:${candidate.date ?? ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(candidate);
  }
  return out;
}

export function safeMoments(
  items: readonly unknown[] | null | undefined,
): PersonalMomentItem[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item): item is PersonalMomentItem =>
      isRecord(item) &&
      typeof item.key === "string" &&
      item.key.trim().length > 0,
  );
}

export function safeOverflowMoments(
  items: readonly unknown[] | null | undefined,
): PersonalMomentItem[] {
  return safeMoments(items);
}

export function safeIdeas(
  items: readonly unknown[] | null | undefined,
): PersonalIdea[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item): item is PersonalIdea =>
      isRecord(item) &&
      typeof item.id === "string" &&
      item.id.trim().length > 0,
  );
}

export function safeGoals(
  items: readonly unknown[] | null | undefined,
): PersonalGoal[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item): item is PersonalGoal =>
      isRecord(item) &&
      typeof item.id === "string" &&
      item.id.trim().length > 0,
  );
}

export function safeCheckpoints(
  items: readonly unknown[] | null | undefined,
): PersonalGoalCheckpoint[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item): item is PersonalGoalCheckpoint =>
      isRecord(item) &&
      typeof item.id === "string" &&
      item.id.trim().length > 0 &&
      typeof item.title === "string",
  );
}

export function safeLinkedWorkItems(
  items: readonly unknown[] | null | undefined,
): PersonalGoalLinkedWorkItem[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item): item is PersonalGoalLinkedWorkItem =>
      isRecord(item) &&
      typeof item.id === "string" &&
      item.id.trim().length > 0,
  );
}

export function safeGoalRecommendations(
  items: readonly unknown[] | null | undefined,
): PersonalGoalRecommendation[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item): item is PersonalGoalRecommendation =>
      isRecord(item) &&
      typeof item.title === "string" &&
      item.title.trim().length > 0,
  );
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
  const timezone =
    typeof draft.timezone === "string" && draft.timezone.trim().length > 0
      ? draft.timezone.trim()
      : resolveBrowserTimeZone();
  return {
    focusCodePoints,
    ok: true,
    payload: {
      auto_nightly_enabled: Boolean(draft.autoNightlyEnabled),
      focus_prompt: focusPrompt,
      local_morning_hour: clampMorningHour(draft.localMorningHour),
      muted_topics: safeMutedTopics(draft.mutedTopics),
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

/**
 * Strictly allows same-origin tenant-scoped routes (`/t/...`), rejecting
 * external URLs, protocol-relative `//`, `javascript:`, backslashes, and
 * control characters, while honoring disabled Lab feature gates.
 */
export function resolveSafePulseRoutePath(
  routePath: string | null | undefined,
  options: {
    readonly isLabEnabled?: (id: ExperimentalFeatureId) => boolean;
    readonly lifeAlchemyEnabled?: boolean;
  } = {},
): string | null {
  if (typeof routePath !== "string") return null;
  const trimmed = routePath.trim();
  if (!trimmed.startsWith("/t/")) return null;
  if (trimmed.startsWith("//") || trimmed.includes("\\")) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  const requiredLab = experimentalFeatureForPulseRoute(trimmed);
  if (requiredLab) {
    if (options.isLabEnabled) {
      if (!options.isLabEnabled(requiredLab)) return null;
    } else if (requiredLab === "life-alchemy" && !options.lifeAlchemyEnabled) {
      return null;
    }
  }
  return trimmed;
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

export function extractMomentFeedbackScope(moment: PersonalMomentItem): {
  readonly topicSignature?: string;
  readonly entityAnchors?: readonly string[];
} {
  const topicSignature =
    typeof moment.topic_signature === "string" &&
    moment.topic_signature.trim().length > 0
      ? moment.topic_signature.trim()
      : undefined;
  const refs = safeEvidenceRefs(moment.evidence_refs);
  const seen = new Set<string>();
  const anchors: string[] = [];
  for (const ref of refs) {
    const label = ref.label.trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    anchors.push(label);
    if (anchors.length >= 12) break;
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
