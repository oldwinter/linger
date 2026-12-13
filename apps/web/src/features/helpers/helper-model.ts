import type {
  TeamHubMessage,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

/**
 * The three novice-facing helper purposes plus an archived lifecycle state.
 * Legacy Agents created without an explicit purpose stay unclassified until
 * the user chooses one.
 */
export type HelperPurpose = "goal" | "ongoing" | "reference";

export const HELPER_PURPOSES: readonly HelperPurpose[] = [
  "goal",
  "ongoing",
  "reference",
] as const;

export const UNCLASSIFIED_HELPER_GROUP_ID = "__unclassified__";

export type HelperSidebarGrouping = "default" | "purpose" | "computer";

export interface HelperProfileSummary {
  readonly actorId: string;
  readonly roomId?: string;
  readonly name: string;
  readonly description: string;
  readonly purpose?: HelperPurpose;
  readonly expectation?: string;
  readonly archived: boolean;
  readonly archivedAt?: string;
  readonly isAnotherMe: boolean;
  readonly canEdit: boolean;
  readonly canArchive: boolean;
  readonly canWriteMaterials: boolean;
  readonly configurationRevision: number;
}

export interface HelperPurposeRecommendation {
  readonly purpose: HelperPurpose;
  readonly matched: boolean;
  readonly suggestedName: string;
}

export interface SimilarHelperMatch {
  readonly helper: HelperProfileSummary;
  readonly score: number;
}

export interface SidebarPurposeGroup {
  readonly id: HelperPurpose | typeof UNCLASSIFIED_HELPER_GROUP_ID;
  readonly purpose?: HelperPurpose;
  readonly rooms: readonly TeamHubRoomListItem[];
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

export interface ReferenceCitation {
  readonly id: string;
  readonly title: string;
  readonly kind: "document" | "file" | "memory" | "note";
  readonly documentId?: string;
  readonly excerpt?: string;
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

export function isHelperPurpose(value: unknown): value is HelperPurpose {
  return value === "goal" || value === "ongoing" || value === "reference";
}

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

/**
 * Groups active helper Direct Rooms by purpose (`goal`, `ongoing`, `reference`,
 * followed by legacy helpers without an assigned purpose). Preserves each
 * Room's incoming sort order and never drops multi-computer badges.
 */
export function groupDirectRoomsByPurpose({
  purposeByActorId,
  rooms,
}: {
  readonly purposeByActorId: ReadonlyMap<string, HelperPurpose | undefined>;
  readonly rooms: readonly TeamHubRoomListItem[];
}): SidebarPurposeGroup[] | null {
  if (rooms.length === 0) return null;

  const buckets: Record<
    HelperPurpose | typeof UNCLASSIFIED_HELPER_GROUP_ID,
    TeamHubRoomListItem[]
  > = {
    goal: [],
    ongoing: [],
    reference: [],
    [UNCLASSIFIED_HELPER_GROUP_ID]: [],
  };

  for (const room of rooms) {
    const actorId = room.direct_peer?.id;
    const purpose = actorId ? purposeByActorId.get(actorId) : undefined;
    if (purpose) {
      buckets[purpose].push(room);
    } else {
      buckets[UNCLASSIFIED_HELPER_GROUP_ID].push(room);
    }
  }

  const groups: SidebarPurposeGroup[] = [];
  for (const purpose of HELPER_PURPOSES) {
    if (buckets[purpose].length > 0) {
      groups.push({ id: purpose, purpose, rooms: buckets[purpose] });
    }
  }
  if (buckets[UNCLASSIFIED_HELPER_GROUP_ID].length > 0) {
    groups.push({
      id: UNCLASSIFIED_HELPER_GROUP_ID,
      rooms: buckets[UNCLASSIFIED_HELPER_GROUP_ID],
    });
  }

  return groups.length > 0 ? groups : null;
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
  const runningWorkItems = workItems.filter(
    (item) => !item.archived_at && item.task_execution?.status === "running",
  );
  const unfinishedGoals = workItems.filter(
    (item) => !item.archived_at && item.state !== "resolved",
  );
  const waitingApprovalCount = workItems.filter(
    (item) =>
      !item.archived_at &&
      item.task_execution?.status === "waiting_for_approval",
  ).length;
  const enabledRoutines = routines.filter((routine) => routine.enabled);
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

/**
 * Extracts real structured source citations from a message's document/file
 * segments (plus forward-compatible citation metadata when provided by the
 * backend) for on-demand reference answers.
 */
export function extractMessageCitations(
  message: TeamHubMessage,
): ReferenceCitation[] {
  const citations: ReferenceCitation[] = [];
  const seen = new Set<string>();
  const segments = Array.isArray(message.segments) ? message.segments : [];
  for (const segment of segments) {
    if (!segment || typeof segment !== "object") continue;
    if (segment.type === "document") {
      const id = `doc:${segment.document_id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const label =
        segment.content.trim().replace(/^@/, "") || segment.document_id;
      citations.push({
        id,
        kind: "document",
        documentId: segment.document_id,
        title: label,
      });
    } else if (segment.type === "file") {
      const fileName = (segment.filename ?? segment.content).trim();
      const id = `file:${segment.document_id}:${segment.document_version_id}`;
      if (!fileName || seen.has(id)) continue;
      seen.add(id);
      citations.push({
        id,
        kind: "file",
        documentId: segment.document_id,
        title: fileName,
      });
    }
  }
  const attachments = Array.isArray(message.attachments)
    ? message.attachments
    : [];
  for (const attachment of attachments) {
    if (!attachment?.available || !attachment.filename) continue;
    const id = `doc:${attachment.document_id}`;
    const fileKey = `file:${attachment.document_id}:${attachment.document_version_id}`;
    if (seen.has(id) || seen.has(fileKey)) continue;
    seen.add(fileKey);
    citations.push({
      id: fileKey,
      kind: "file",
      documentId: attachment.document_id,
      title: attachment.filename,
    });
  }
  return citations;
}

const SIDEBAR_GROUPING_STORAGE_PREFIX = "linger:helper-sidebar-grouping:";
const COLLAPSED_PURPOSE_STORAGE_PREFIX = "linger:helper-collapsed-purposes:";

function groupingStorageKey(accountId: string | undefined, tenantId: string) {
  return `${SIDEBAR_GROUPING_STORAGE_PREFIX}${accountId ?? "anon"}:${tenantId}`;
}

export function readHelperSidebarGrouping(
  accountId: string | undefined,
  tenantId: string,
): HelperSidebarGrouping {
  if (typeof window === "undefined") return "default";
  try {
    const value = window.localStorage.getItem(
      groupingStorageKey(accountId, tenantId),
    );
    if (value === "purpose" || value === "computer" || value === "default") {
      return value;
    }
    return "default";
  } catch {
    return "default";
  }
}

export function writeHelperSidebarGrouping(
  accountId: string | undefined,
  tenantId: string,
  grouping: HelperSidebarGrouping,
): void {
  if (typeof window === "undefined") return;
  try {
    const key = groupingStorageKey(accountId, tenantId);
    if (grouping === "default") {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, grouping);
    }
  } catch {
    // Grouping remains active in memory when storage is unavailable.
  }
}

export function readCollapsedPurposeGroups(
  tenantId: string,
): ReadonlySet<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(
      `${COLLAPSED_PURPOSE_STORAGE_PREFIX}${tenantId}`,
    );
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((item): item is string => typeof item === "string"),
    );
  } catch {
    return new Set();
  }
}

export function writeCollapsedPurposeGroups(
  tenantId: string,
  collapsed: ReadonlySet<string>,
): void {
  if (typeof window === "undefined") return;
  try {
    const key = `${COLLAPSED_PURPOSE_STORAGE_PREFIX}${tenantId}`;
    if (collapsed.size === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify([...collapsed]));
    }
  } catch {
    // Collapsing still works in memory when storage is unavailable.
  }
}
