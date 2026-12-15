import type {
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

export {
  extractMessageCitations,
  groupDirectRoomsByPurpose,
  HELPER_PURPOSES,
  isHelperPurpose,
  readCollapsedPurposeGroups,
  readHelperSidebarGrouping,
  UNCLASSIFIED_HELPER_GROUP_ID,
  writeCollapsedPurposeGroups,
  writeHelperSidebarGrouping,
  type HelperProfileSummary,
  type HelperPurpose,
  type HelperSidebarGrouping,
  type ReferenceCitation,
  type SidebarPurposeGroup,
} from "./profile";
import type { HelperProfileSummary, HelperPurpose } from "./profile";

export interface HelperPurposeRecommendation {
  readonly purpose: HelperPurpose;
  readonly matched: boolean;
  readonly suggestedName: string;
}

export interface SimilarHelperMatch {
  readonly helper: HelperProfileSummary;
  readonly score: number;
}

export interface HelperGoalSummary {
  readonly activeGoals: readonly TeamHubWorkItem[];
  readonly completedGoals: readonly TeamHubWorkItem[];
  readonly runningCount: number;
  readonly pendingDecisionCount: number;
  readonly parallelActiveCount: number;
}

export interface HelperArchiveImpact {
  readonly helperName: string;
  readonly purpose?: HelperPurpose;
  readonly hasRunningWork: boolean;
  readonly canArchiveDirectly: boolean;
  readonly runningWorkItems: readonly TeamHubWorkItem[];
  readonly unfinishedGoals: readonly TeamHubWorkItem[];
  readonly pendingDecisionsCount: number;
  readonly enabledRoutines: readonly TeamHubRoutine[];
  readonly preservesSearchableHistory: true;
  readonly affectsOtherHelpers: false;
}

export interface HelperPurposeChangeImpact {
  readonly currentPurpose?: HelperPurpose;
  readonly nextPurpose: HelperPurpose;
  readonly blockedByRunningWork: boolean;
  readonly willPauseRoutines: boolean;
  readonly enabledRoutinesCount: number;
  readonly preservesHistory: true;
  readonly affectsOtherHelpers: false;
}

export interface HandoffCandidate {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly sourceLabel?: string;
}

export interface HandoffSelectionItem extends HandoffCandidate {
  readonly selected: boolean;
}

export interface ReuseExperienceDraft {
  readonly sourceHelperActorId: string;
  readonly sourceHelperName: string;
  readonly confirmedExperiences: readonly string[];
  readonly goalPrompt: string;
  readonly completionCriteria: string;
  readonly carriesChatHistory: false;
  readonly carriesPermissions: false;
  readonly carriesOldSchedules: false;
}

// Local advisory cues for creation-time purpose recommendation.
// Users always see the 3 choices and explicitly confirm or override the
// structured `purpose` value; these cues never drive backend behavior.
const ONGOING_CUES = new RegExp(
  [
    // Chinese recurring cues: weekly/monthly/daily/periodic/long-term/nightly/remind/ongoing/every
    "\\u6bcf\\u5468",
    "\\u6bcf\\u6708",
    "\\u6bcf\\u5929",
    "\\u6bcf\\u65e5",
    "\\u6bcf\\u665a",
    "\\u6bcf\\u4e2a",
    "\\u6bcf\\u9022",
    "\\u5b9a\\u671f",
    "\\u957f\\u671f",
    "\\u63d0\\u9192",
    "\\u6301\\u7eed",
    "\\u5de1\\u68c0",
    "\\u56de\\u987e",
    // English recurring cues
    "\\b(?:every\\s+(?:day|week|month|morning|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|daily|weekly|monthly|recurring|ongoing|remind(?:er|ers)?|regularly|check[-\\s]?in)\\b",
  ].join("|"),
  "iu",
);

const REFERENCE_CUES = new RegExp(
  [
    // Chinese reference cues: notes/wiki/lookup/materials/when asked/advisor/knowledge/ask anytime/handbook/answers
    "\\u7b14\\u8bb0",
    "\\u767e\\u79d1",
    "\\u67e5\\u8be2",
    "\\u67e5\\u9605",
    "\\u8d44\\u6599",
    "\\u95ee\\u5230",
    "\\u987e\\u95ee",
    "\\u77e5\\u8bc6",
    "\\u968f\\u65f6\\u95ee",
    "\\u624b\\u518c",
    "\\u89e3\\u7b54",
    "\\u53c2\\u8003",
    "\\u5907\\u5fd8",
    // English reference cues
    "\\b(?:notes?|handbook|manual|reference|lookup|look\\s+up|faq|knowledge|ask\\s+anytime|answer\\s+questions|docs?|guide)\\b",
  ].join("|"),
  "iu",
);

const ZH_LEADING_FILLER =
  /^(?:\u8bf7|\u60f3|\u4ee5\u540e|\u53ef\u4ee5|\u4f60|\u5e2e\u6211|\u6211\u8981|\u5e2e\u5fd9|\u7ed9\u6211|\u6211\u60f3|\u5b89\u6392|\u4e00\u4e0b|\u5e2e|\u6211\u95ee\u5230|\u6bcf\u5468|\u6bcf\u5929|\u6bcf\u6708|\u5b9a\u671f|\u957f\u671f|\u5e2e\u5fd9\u8bb0\u4f4f)+/u;

const EN_LEADING_FILLER =
  /^(?:please\s+|can\s+you\s+|could\s+you\s+|help\s+me\s+(?:to\s+)?|i\s+want\s+(?:you\s+)?to\s+|i\s+need\s+(?:you\s+)?to\s+|help\s+|remind\s+me\s+to\s+|keep\s+track\s+of\s+)+/iu;

const CLAUSE_SPLIT = /[\uff0c\u3002\uff01\uff1f\u3001,.;!?\n]/u;
const CJK_RUN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]{2,}/gu;
const LATIN_TOKEN_RE = /[a-z0-9]{2,}/giu;
const MAX_SUGGESTED_NAME_CHARS = 22;

/** Suggests a concise default name from a one-sentence helper description. */
export function suggestHelperName(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return "";
  const firstClause = trimmed.split(CLAUSE_SPLIT)[0]?.trim() ?? trimmed;
  const strippedZh = firstClause.replace(ZH_LEADING_FILLER, "").trim();
  const strippedEn = strippedZh.replace(EN_LEADING_FILLER, "").trim();
  const base = strippedEn || strippedZh || firstClause;
  const chars = [...base];
  if (chars.length <= MAX_SUGGESTED_NAME_CHARS) return base;
  return chars.slice(0, MAX_SUGGESTED_NAME_CHARS).join("").trim();
}

/**
 * Local advisory purpose recommendation for the one-sentence creation input.
 * Always presented as a changeable suggestion; defaults to "goal".
 */
export function recommendHelperPurpose(
  rawInput: string,
): HelperPurposeRecommendation {
  const trimmed = rawInput.trim();
  const suggestedName = suggestHelperName(trimmed);
  if (!trimmed) {
    return { purpose: "goal", matched: false, suggestedName: "" };
  }
  if (ONGOING_CUES.test(trimmed)) {
    return { purpose: "ongoing", matched: true, suggestedName };
  }
  if (REFERENCE_CUES.test(trimmed)) {
    return { purpose: "reference", matched: true, suggestedName };
  }
  return { purpose: "goal", matched: true, suggestedName };
}

function extractMatchTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLocaleLowerCase();
  for (const match of lower.matchAll(LATIN_TOKEN_RE)) {
    tokens.add(match[0]);
  }
  for (const match of lower.matchAll(CJK_RUN_RE)) {
    const run = [...match[0]];
    for (let index = 0; index < run.length - 1; index += 1) {
      tokens.add(`${run[index]}${run[index + 1]}`);
    }
  }
  return tokens;
}

/**
 * Ranks active (non-archived, non-Another-Me) helpers similar to the user's
 * one-sentence intent so they can reuse an existing helper instead of creating
 * a duplicate.
 */
export function findSimilarHelpers(
  rawInput: string,
  helpers: readonly HelperProfileSummary[],
  limit = 3,
): SimilarHelperMatch[] {
  const query = rawInput.trim();
  if (!query) return [];
  const lowerQuery = query.toLocaleLowerCase();
  const queryTokens = extractMatchTokens(query);

  const matches: SimilarHelperMatch[] = [];
  for (const helper of helpers) {
    if (helper.archived || helper.isAnotherMe) continue;
    const name = helper.name.trim().toLocaleLowerCase();
    const haystack = [helper.name, helper.description, helper.expectation ?? ""]
      .join(" ")
      .toLocaleLowerCase();

    let score = 0;
    if (name && name.length >= 2 && lowerQuery.includes(name)) {
      score += 100;
    } else if (lowerQuery.length >= 2 && name && name.includes(lowerQuery)) {
      score += 80;
    }

    if (queryTokens.size > 0) {
      const targetTokens = extractMatchTokens(haystack);
      let overlap = 0;
      for (const token of queryTokens) {
        if (targetTokens.has(token)) overlap += 1;
      }
      if (overlap > 0) {
        score += overlap * 18;
      }
    }

    if (score >= 18) {
      matches.push({ helper, score });
    }
  }

  return matches
    .sort(
      (left, right) =>
        right.score - left.score ||
        left.helper.name.localeCompare(right.helper.name),
    )
    .slice(0, limit);
}

/** Summarizes multiple goals and parallel progress for a single helper. */
export function summarizeHelperGoals({
  activeRunsCount = 0,
  pendingDecisionCardsCount = 0,
  workItems,
}: {
  readonly activeRunsCount?: number;
  readonly pendingDecisionCardsCount?: number;
  readonly workItems: readonly TeamHubWorkItem[];
}): HelperGoalSummary {
  const activeGoals: TeamHubWorkItem[] = [];
  const completedGoals: TeamHubWorkItem[] = [];
  let runningItemsCount = 0;
  let waitingApprovalItemsCount = 0;

  for (const item of workItems) {
    if (item.archived_at) continue;
    if (item.state === "resolved") {
      completedGoals.push(item);
      continue;
    }
    activeGoals.push(item);
    const execStatus = item.task_execution?.status;
    if (execStatus === "running") {
      runningItemsCount += 1;
    } else if (execStatus === "waiting_for_approval") {
      waitingApprovalItemsCount += 1;
    }
  }

  const runningCount = Math.max(runningItemsCount, activeRunsCount);
  const pendingDecisionCount = Math.max(
    waitingApprovalItemsCount,
    pendingDecisionCardsCount,
  );
  const parallelActiveCount = Math.max(
    runningCount,
    activeGoals.filter(
      (item) =>
        item.state === "in_progress" ||
        item.task_execution?.status === "running",
    ).length,
  );

  return {
    activeGoals,
    completedGoals,
    runningCount,
    pendingDecisionCount,
    parallelActiveCount,
  };
}

/**
 * Computes real preflight impact before archiving a helper.
 * Running work MUST NEVER be silently interrupted.
 */
export function computeArchiveImpact({
  activeRunsCount = 0,
  helperName,
  pendingDecisionsCount = 0,
  purpose,
  routines,
  workItems,
}: {
  readonly activeRunsCount?: number;
  readonly helperName: string;
  readonly pendingDecisionsCount?: number;
  readonly purpose?: HelperPurpose;
  readonly routines: readonly TeamHubRoutine[];
  readonly workItems: readonly TeamHubWorkItem[];
}): HelperArchiveImpact {
  const safeWorkItems = (Array.isArray(workItems) ? workItems : []).filter(
    (item): item is TeamHubWorkItem =>
      Boolean(item) && typeof item === "object",
  );
  const safeRoutines = (Array.isArray(routines) ? routines : []).filter(
    (routine): routine is TeamHubRoutine =>
      Boolean(routine) && typeof routine === "object",
  );
  const runningWorkItems = safeWorkItems.filter(
    (item) => !item.archived_at && item.task_execution?.status === "running",
  );
  const unfinishedGoals = safeWorkItems.filter(
    (item) => !item.archived_at && item.state !== "resolved",
  );
  const waitingApprovalCount = safeWorkItems.filter(
    (item) =>
      !item.archived_at &&
      item.task_execution?.status === "waiting_for_approval",
  ).length;
  const enabledRoutines = safeRoutines.filter((routine) => routine.enabled);
  const hasRunningWork = activeRunsCount > 0 || runningWorkItems.length > 0;

  return {
    helperName,
    purpose,
    hasRunningWork,
    canArchiveDirectly: !hasRunningWork,
    runningWorkItems,
    unfinishedGoals,
    pendingDecisionsCount: Math.max(
      pendingDecisionsCount,
      waitingApprovalCount,
    ),
    enabledRoutines,
    preservesSearchableHistory: true,
    affectsOtherHelpers: false,
  };
}

/** Computes user-visible impact before converting a helper's purpose. */
export function computePurposeChangeImpact({
  currentPurpose,
  enabledRoutinesCount,
  isWorking,
  nextPurpose,
}: {
  readonly currentPurpose?: HelperPurpose;
  readonly enabledRoutinesCount: number;
  readonly isWorking: boolean;
  readonly nextPurpose: HelperPurpose;
}): HelperPurposeChangeImpact {
  return {
    currentPurpose,
    nextPurpose,
    blockedByRunningWork: isWorking,
    willPauseRoutines:
      currentPurpose === "ongoing" &&
      nextPurpose !== "ongoing" &&
      enabledRoutinesCount > 0,
    enabledRoutinesCount,
    preservesHistory: true,
    affectsOtherHelpers: false,
  };
}

/**
 * Builds selectable knowledge handoff items for goal completion.
 * Every entry MUST default to unchecked (`selected: false`) so nothing is ever
 * copied or shared implicitly.
 */
export function buildInitialHandoffSelection(
  candidates: readonly HandoffCandidate[],
): HandoffSelectionItem[] {
  return candidates.map((candidate) => ({
    ...candidate,
    selected: false,
  }));
}

/**
 * Filters helpers eligible to receive handed-off experience entries or saved
 * conversation snippets: strictly active, non-archived, non-Another-Me helpers
 * the current user has write access to.
 */
export function filterAuthorizedHandoffTargets(
  helpers: readonly HelperProfileSummary[],
  excludeActorId?: string,
): HelperProfileSummary[] {
  return helpers.filter(
    (helper) =>
      !helper.archived &&
      !helper.isAnotherMe &&
      helper.canWriteMaterials &&
      helper.actorId !== excludeActorId,
  );
}

export interface DistinctHelperOption {
  readonly helper: HelperProfileSummary;
  readonly label: string;
  readonly heading: string;
  readonly excerpt: string;
  readonly purposeText: string;
  readonly detail: string;
  readonly sameNameCollision: boolean;
  readonly ambiguous: boolean;
}

/**
 * Normalizes user-visible helper text to match CSS `white-space: normal`
 * rendering (collapsed whitespace, trimmed edges) and Unicode NFC composition
 * while leaving persisted source fields untouched.
 */
export function normalizeVisibleHelperText(text: string): string {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

/**
 * Case-insensitive comparison key over visually normalized helper text so name
 * grouping, ambiguity detection, and inspect-room lookup always agree.
 */
export function normalizeVisibleHelperKey(text: string): string {
  return normalizeVisibleHelperText(text).toLowerCase();
}

const graphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (part) => part.segment);
  }
  return Array.from(text);
}

function commonGraphemePrefixLength(
  left: readonly string[],
  right: readonly string[],
): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (
    index < limit &&
    left[index]!.toLowerCase() === right[index]!.toLowerCase()
  ) {
    index += 1;
  }
  return index;
}

/**
 * Extracts a compact, grapheme-safe (Chinese & emoji safe) excerpt that keeps
 * the diverging tail/slice when same-name helpers share a long common prefix.
 */
function distinguishDetailExcerpt(
  detail: string,
  otherDetails: readonly string[],
  maxGraphemes = 18,
): string {
  const normalizedText = normalizeVisibleHelperText(detail);
  const units = splitGraphemes(normalizedText);
  if (units.length <= maxGraphemes) return normalizedText;

  const normalizedSelf = normalizedText.toLowerCase();
  let maxSharedPrefix = 0;
  for (const rawOther of otherDetails) {
    const other = normalizeVisibleHelperText(rawOther);
    if (!other || other.toLowerCase() === normalizedSelf) continue;
    const prefix = commonGraphemePrefixLength(units, splitGraphemes(other));
    if (prefix > maxSharedPrefix && prefix < units.length) {
      maxSharedPrefix = prefix;
    }
  }

  if (maxSharedPrefix === 0 || maxSharedPrefix <= maxGraphemes - 6) {
    return `${units.slice(0, maxGraphemes - 1).join("")}…`;
  }

  const contextBefore = 5;
  const start = Math.max(0, maxSharedPrefix - contextBefore);
  const leadingEllipsis = start > 0 ? "…" : "";
  const budget = maxGraphemes - (start > 0 ? 1 : 0);
  if (units.length - start <= budget) {
    return `${leadingEllipsis}${units.slice(start).join("")}`;
  }
  return `${leadingEllipsis}${units.slice(start, start + budget - 1).join("")}…`;
}

function resolveGroupDistinguishingDetails(
  group: readonly HelperProfileSummary[],
): Map<string, string> {
  const entries = group.map((helper) => {
    const exp = normalizeVisibleHelperText(helper.expectation ?? "");
    const desc = normalizeVisibleHelperText(helper.description);
    const expKey = exp.toLowerCase();
    const descKey = desc.toLowerCase();
    const combined =
      exp && desc && expKey !== descKey ? `${exp} · ${desc}` : exp || desc;
    return {
      actorId: helper.actorId,
      combined,
      combinedKey: combined.toLowerCase(),
      desc,
      descKey,
      exp,
      expKey,
    };
  });

  const expCounts = new Map<string, number>();
  const descCounts = new Map<string, number>();
  const combinedCounts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.expKey) {
      expCounts.set(entry.expKey, (expCounts.get(entry.expKey) ?? 0) + 1);
    }
    if (entry.descKey) {
      descCounts.set(entry.descKey, (descCounts.get(entry.descKey) ?? 0) + 1);
    }
    if (entry.combinedKey) {
      combinedCounts.set(
        entry.combinedKey,
        (combinedCounts.get(entry.combinedKey) ?? 0) + 1,
      );
    }
  }

  const chosen = entries.map((entry) => {
    if (entry.exp && (expCounts.get(entry.expKey) ?? 0) === 1) {
      return { detail: entry.exp, entry };
    }
    if (entry.desc && (descCounts.get(entry.descKey) ?? 0) === 1) {
      return { detail: entry.desc, entry };
    }
    if (entry.combined && (combinedCounts.get(entry.combinedKey) ?? 0) === 1) {
      return { detail: entry.combined, entry };
    }
    return { detail: entry.combined, entry };
  });

  // Resolve cross-field collisions (e.g. one peer's unique expectation matching another's unique description).
  const chosenCounts = new Map<string, number>();
  for (const item of chosen) {
    const key = item.detail.toLowerCase();
    if (key) chosenCounts.set(key, (chosenCounts.get(key) ?? 0) + 1);
  }

  const resolved = new Map<string, string>();
  for (const item of chosen) {
    const key = item.detail.toLowerCase();
    const detail =
      key && (chosenCounts.get(key) ?? 0) > 1 && item.entry.combinedKey !== key
        ? item.entry.combined
        : item.detail;
    resolved.set(item.entry.actorId, detail);
  }
  return resolved;
}

/** Returns true when another helper in `peers` shares the same visible display name. */
export function hasSameNamePeer(
  helper: HelperProfileSummary,
  peers: readonly HelperProfileSummary[],
): boolean {
  const normalized = normalizeVisibleHelperKey(helper.name);
  return (
    peers.filter((peer) => normalizeVisibleHelperKey(peer.name) === normalized)
      .length > 1
  );
}

/**
 * Resolves human-readable option labels across `peers`, preserving differing
 * Chinese/emoji tails on long shared prefixes, normalizing visible whitespace
 * and Unicode NFC for comparison, never exposing internal actor IDs, and
 * marking genuinely indistinguishable final labels as `ambiguous`.
 */
export function describeDistinctHelperOptions(
  peers: readonly HelperProfileSummary[],
  purposeLabel?: (purpose: HelperPurpose) => string,
): DistinctHelperOption[] {
  const sameNameGroups = new Map<string, HelperProfileSummary[]>();
  for (const helper of peers) {
    const nameKey = normalizeVisibleHelperKey(helper.name);
    const list = sameNameGroups.get(nameKey);
    if (list) list.push(helper);
    else sameNameGroups.set(nameKey, [helper]);
  }

  const resolvedDetailByGroup = new Map<string, Map<string, string>>();
  const detailForHelper = (
    helper: HelperProfileSummary,
    sameNameAndPurpose: readonly HelperProfileSummary[],
  ): string => {
    const groupKey = `${normalizeVisibleHelperKey(helper.name)}\0${helper.purpose ?? ""}`;
    let map = resolvedDetailByGroup.get(groupKey);
    if (!map) {
      map = resolveGroupDistinguishingDetails(sameNameAndPurpose);
      resolvedDetailByGroup.set(groupKey, map);
    }
    return map.get(helper.actorId) ?? "";
  };

  const prelim = peers.map((helper) => {
    const nameKey = normalizeVisibleHelperKey(helper.name);
    const sameName = sameNameGroups.get(nameKey) ?? [helper];
    const sameNameCollision = sameName.length > 1;
    const sameNameAndPurpose = sameName.filter(
      (peer) => peer.purpose === helper.purpose,
    );
    const rawDetail = detailForHelper(helper, sameNameAndPurpose);
    if (!sameNameCollision) {
      return {
        helper,
        label: helper.name,
        heading: helper.name,
        excerpt: "",
        purposeText: "",
        detail: rawDetail,
        sameNameCollision: false,
      };
    }

    const purposeText =
      helper.purpose && purposeLabel ? purposeLabel(helper.purpose) : "";
    const excerpt =
      sameNameAndPurpose.length > 1 && rawDetail
        ? distinguishDetailExcerpt(
            rawDetail,
            sameNameAndPurpose
              .filter((peer) => peer.actorId !== helper.actorId)
              .map((peer) => detailForHelper(peer, sameNameAndPurpose)),
          )
        : "";
    const parts: string[] = [];
    if (purposeText) parts.push(purposeText);
    if (excerpt) parts.push(excerpt);

    return {
      helper,
      label:
        parts.length > 0
          ? `${helper.name} (${parts.join(" · ")})`
          : helper.name,
      heading: purposeText ? `${helper.name} · ${purposeText}` : helper.name,
      excerpt,
      purposeText,
      detail: rawDetail,
      sameNameCollision: true,
    };
  });

  const labelCounts = new Map<string, number>();
  for (const item of prelim) {
    const key = normalizeVisibleHelperKey(item.label);
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }

  return prelim.map((item) => ({
    ...item,
    ambiguous:
      (labelCounts.get(normalizeVisibleHelperKey(item.label)) ?? 0) > 1,
  }));
}

export function describeDistinctHelperOption(
  helper: HelperProfileSummary,
  peers: readonly HelperProfileSummary[],
  purposeLabel?: (purpose: HelperPurpose) => string,
): DistinctHelperOption {
  const list = peers.some((peer) => peer.actorId === helper.actorId)
    ? peers
    : [...peers, helper];
  return (
    describeDistinctHelperOptions(list, purposeLabel).find(
      (item) => item.helper.actorId === helper.actorId,
    ) ?? {
      helper,
      label: helper.name,
      heading: helper.name,
      excerpt: "",
      purposeText: "",
      detail: (helper.expectation ?? helper.description).trim(),
      sameNameCollision: false,
      ambiguous: false,
    }
  );
}

/**
 * Formats a helper option label so helpers that share the same display name
 * remain distinguishable by purpose and diverging description/expectation,
 * without ever exposing internal actor IDs.
 */
export function formatDistinctHelperOption(
  helper: HelperProfileSummary,
  peers: readonly HelperProfileSummary[],
  purposeLabel?: (purpose: HelperPurpose) => string,
): string {
  return describeDistinctHelperOption(helper, peers, purposeLabel).label;
}

/**
 * Builds a clean new-goal draft carrying ONLY explicitly confirmed experience
 * lines — never old chat history, old permissions, or old reminder schedules.
 */
export function buildReuseExperienceDraft({
  completionCriteria,
  goalPrompt,
  selectedExperiences,
  sourceHelperActorId,
  sourceHelperName,
}: {
  readonly completionCriteria: string;
  readonly goalPrompt: string;
  readonly selectedExperiences: readonly string[];
  readonly sourceHelperActorId: string;
  readonly sourceHelperName: string;
}): ReuseExperienceDraft {
  const confirmedExperiences = selectedExperiences
    .map((entry) => entry.trim())
    .filter(Boolean);
  return {
    sourceHelperActorId,
    sourceHelperName,
    confirmedExperiences,
    goalPrompt: goalPrompt.trim(),
    completionCriteria: completionCriteria.trim(),
    carriesChatHistory: false,
    carriesPermissions: false,
    carriesOldSchedules: false,
  };
}
