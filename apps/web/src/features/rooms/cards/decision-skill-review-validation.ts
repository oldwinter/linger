import type { DecisionMessageCard } from "./room-message-card-contract";

type AgentChangeView = NonNullable<DecisionMessageCard["agent_change"]>;
export type SkillReviewView = NonNullable<AgentChangeView["skill_review"]>;
export type SkillReviewParentAction = AgentChangeView["action"];
export type ValidSkillReviewAction = "install" | "publish";
export type ValidSkillAllowedToolsStatus = "declared" | "empty" | "elevated";

const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/u;

export interface SkillReviewAnalysis {
  readonly actionConsistent: boolean;
  readonly allowedTools: readonly string[];
  readonly consistentForApproval: boolean;
  readonly digestDisplay: string;
  readonly displayAction: ValidSkillReviewAction | null;
  readonly displayTools: readonly string[];
  readonly elevatedTools: readonly string[];
  readonly fileCount: number | null;
  readonly hasValidDigest: boolean;
  readonly hasValidFileCount: boolean;
  readonly hasValidSkillName: boolean;
  readonly hasValidSource: boolean;
  readonly manifestVersion: string | null;
  readonly skillName: string;
  readonly source: string;
  readonly toolsDisplayMode: "elevated" | "empty" | "declared" | "unverified";
  readonly toolsStatusConsistent: boolean;
}

function expectedReviewAction(
  parentAction: SkillReviewParentAction | undefined,
): ValidSkillReviewAction | undefined {
  if (parentAction === "skill_install") return "install";
  if (parentAction === "skill_publish") return "publish";
  return undefined;
}

function parseValidAction(value: unknown): ValidSkillReviewAction | undefined {
  if (value === "install" || value === "publish") return value;
  return undefined;
}

function parseValidToolsStatus(
  value: unknown,
): ValidSkillAllowedToolsStatus | undefined {
  if (value === "declared" || value === "empty" || value === "elevated") {
    return value;
  }
  return undefined;
}

function extractValidStrings(raw: unknown): {
  readonly hasMalformedContainer: boolean;
  readonly hasMalformedEntries: boolean;
  readonly isArray: boolean;
  readonly items: readonly string[];
} {
  if (raw === null || raw === undefined) {
    return {
      hasMalformedContainer: false,
      hasMalformedEntries: false,
      isArray: false,
      items: [],
    };
  }
  if (!Array.isArray(raw)) {
    return {
      hasMalformedContainer: true,
      hasMalformedEntries: true,
      isArray: false,
      items: [],
    };
  }
  const items: string[] = [];
  let hasMalformedEntries = false;
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      items.push(entry);
    } else {
      hasMalformedEntries = true;
    }
  }
  return {
    hasMalformedContainer: false,
    hasMalformedEntries,
    isArray: true,
    items,
  };
}

export function analyzeSkillReview(
  review: SkillReviewView,
  parentAction?: SkillReviewParentAction,
): SkillReviewAnalysis {
  const expected = expectedReviewAction(parentAction);
  const rawAction = parseValidAction(review.action);
  const actionConsistent =
    expected !== undefined && rawAction !== undefined && rawAction === expected;
  const displayAction: ValidSkillReviewAction | null = actionConsistent
    ? rawAction
    : (expected ?? null);

  const allowedParsed = extractValidStrings(review.allowed_tools);
  const elevatedParsed = extractValidStrings(review.elevated_tools);
  const status = parseValidToolsStatus(review.allowed_tools_status);

  const allowedSet = new Set(allowedParsed.items);
  const displayTools = [
    ...allowedParsed.items,
    ...elevatedParsed.items.filter((tool) => !allowedSet.has(tool)),
  ];

  let toolsStatusConsistent = false;
  if (status === "empty") {
    toolsStatusConsistent =
      !allowedParsed.hasMalformedContainer &&
      !allowedParsed.hasMalformedEntries &&
      allowedParsed.items.length === 0 &&
      !elevatedParsed.hasMalformedContainer &&
      !elevatedParsed.hasMalformedEntries &&
      elevatedParsed.items.length === 0;
  } else if (status === "declared") {
    toolsStatusConsistent =
      allowedParsed.isArray &&
      !allowedParsed.hasMalformedContainer &&
      !allowedParsed.hasMalformedEntries &&
      allowedParsed.items.length > 0 &&
      !elevatedParsed.hasMalformedContainer &&
      !elevatedParsed.hasMalformedEntries &&
      elevatedParsed.items.length === 0;
  } else if (status === "elevated") {
    toolsStatusConsistent =
      allowedParsed.isArray &&
      !allowedParsed.hasMalformedContainer &&
      !allowedParsed.hasMalformedEntries &&
      allowedParsed.items.length > 0 &&
      elevatedParsed.isArray &&
      !elevatedParsed.hasMalformedContainer &&
      !elevatedParsed.hasMalformedEntries &&
      elevatedParsed.items.length > 0 &&
      elevatedParsed.items.every((tool) => allowedSet.has(tool));
  }

  const toolsDisplayMode: SkillReviewAnalysis["toolsDisplayMode"] =
    toolsStatusConsistent && status ? status : "unverified";

  const hasValidSkillName =
    typeof review.skill_name === "string" &&
    review.skill_name.trim().length > 0;
  const skillName = hasValidSkillName ? review.skill_name.trim() : "—";

  const manifestVersion =
    typeof review.manifest_version === "string" &&
    review.manifest_version.trim().length > 0
      ? review.manifest_version.trim()
      : null;

  const hasValidSource =
    typeof review.source === "string" && review.source.trim().length > 0;
  const source = hasValidSource ? review.source.trim() : "—";

  const hasValidFileCount =
    typeof review.file_count === "number" &&
    Number.isInteger(review.file_count) &&
    review.file_count >= 0;
  const fileCount = hasValidFileCount ? review.file_count : null;

  const rawSha =
    typeof review.package_sha256 === "string" ? review.package_sha256 : "";
  const hasValidDigest = SHA256_HEX_PATTERN.test(rawSha);
  const digestDisplay = hasValidDigest ? `${rawSha.slice(0, 16)}…` : "—";

  const consistentForApproval =
    actionConsistent &&
    toolsStatusConsistent &&
    hasValidSkillName &&
    hasValidSource &&
    hasValidFileCount &&
    hasValidDigest;

  return {
    actionConsistent,
    allowedTools: allowedParsed.items,
    consistentForApproval,
    digestDisplay,
    displayAction,
    displayTools,
    elevatedTools: elevatedParsed.items,
    fileCount,
    hasValidDigest,
    hasValidFileCount,
    hasValidSkillName,
    hasValidSource,
    manifestVersion,
    skillName,
    source,
    toolsDisplayMode,
    toolsStatusConsistent,
  };
}

/**
 * Pure consistency check determining whether a Skill review payload contains
 * complete, unambiguous, and contract-valid security metadata required before
 * Sponsor approval may be submitted.
 */
export function isSkillReviewConsistentForApproval(
  review: SkillReviewView,
  parentAction?: SkillReviewParentAction,
): boolean {
  return analyzeSkillReview(review, parentAction).consistentForApproval;
}
