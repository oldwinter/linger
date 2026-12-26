import type { DocumentHistoryDiffLine } from "@/features/rooms/documents/document-history-diff";
import { TeamHubError } from "@/features/teamhub/teamhub-error";

const ROLLBACK_INVOCATION_PATTERN = /^wiki_rollback_v([1-9][0-9]*)$/u;

export interface WikiRollbackProvenance {
  restoredFromVersionNumber: number;
}

export type WikiRollbackConflict =
  | {
      kind: "version_conflict";
      currentVersionId?: string;
      currentVersionNumber?: number;
    }
  | {
      kind: "refresh_in_progress";
    };

export interface WikiDiffLineBlock {
  kind: "lines";
  id: string;
  lines: DocumentHistoryDiffLine[];
}

export interface WikiDiffCollapsedBlock {
  kind: "collapsed";
  id: string;
  lines: DocumentHistoryDiffLine[];
}

export type WikiDiffBlock = WikiDiffLineBlock | WikiDiffCollapsedBlock;

export interface WikiDiffChangeCounts {
  added: number;
  removed: number;
}

export interface WikiRollbackSettledOutcome {
  status: "restored" | "already_current";
  previousVersionId: string;
  previousVersionNumber: number;
  restoredFromVersionId: string;
  restoredFromVersionNumber: number;
  newVersionId: string;
  newVersionNumber: number;
  wikiRevisionId: string;
}

export type WikiRollbackViewMode = "everyday" | "engineering";

/**
 * Parses `document_versions.source_invocation_id` for lossless rollback
 * provenance tags (`wiki_rollback_v<N>`).
 */
export function parseRollbackProvenance(
  sourceInvocationId: string | null | undefined,
): WikiRollbackProvenance | null {
  if (!sourceInvocationId) return null;
  const match = ROLLBACK_INVOCATION_PATTERN.exec(sourceInvocationId.trim());
  if (!match) return null;
  const restoredFromVersionNumber = Number.parseInt(match[1] ?? "", 10);
  if (
    !Number.isSafeInteger(restoredFromVersionNumber) ||
    restoredFromVersionNumber < 1
  ) {
    return null;
  }
  return { restoredFromVersionNumber };
}

/**
 * Generates an Idempotency-Key matching TeamHub's `^[A-Za-z0-9._:-]{8,128}$`
 * contract for a single rollback attempt.
 */
export function createRollbackIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `wiki-rb-${crypto.randomUUID()}`;
  }
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `wiki-rb-${suffix}`;
}

/**
 * Classifies structured 409 rollback conflicts from TeamHub error codes and
 * details without matching human-readable error prose.
 */
export function classifyWikiRollbackConflict(
  error: unknown,
): WikiRollbackConflict | null {
  if (!(error instanceof TeamHubError) || error.status !== 409) {
    return null;
  }
  if (error.code === "WIKI_REFRESH_IN_PROGRESS") {
    return { kind: "refresh_in_progress" };
  }
  if (error.code === "DOCUMENT_VERSION_CONFLICT") {
    const currentVersionId = error.details?.find(
      (detail) => detail.field === "expected_current_version_id",
    )?.reason;
    const rawVersionNumber = error.details?.find(
      (detail) => detail.field === "current_version_number",
    )?.reason;
    const parsedVersionNumber =
      rawVersionNumber !== undefined
        ? Number.parseInt(rawVersionNumber, 10)
        : Number.NaN;
    return {
      kind: "version_conflict",
      currentVersionId:
        currentVersionId && currentVersionId.length > 0
          ? currentVersionId
          : undefined,
      currentVersionNumber:
        Number.isSafeInteger(parsedVersionNumber) && parsedVersionNumber >= 1
          ? parsedVersionNumber
          : undefined,
    };
  }
  return null;
}

/** Counts added and removed lines in a computed Markdown diff. */
export function countDiffChanges(
  lines: readonly DocumentHistoryDiffLine[],
): WikiDiffChangeCounts {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "remove") removed += 1;
  }
  return { added, removed };
}

/**
 * Collapses long runs of unchanged context lines around changed hunks so
 * users can scan large Wiki diffs immediately while still expanding any gap.
 */
export function buildCollapsedDiffBlocks(
  lines: readonly DocumentHistoryDiffLine[],
  contextRadius = 3,
): WikiDiffBlock[] {
  if (lines.length === 0) return [];
  const hasChange = lines.some((line) => line.kind !== "equal");
  if (!hasChange) {
    return [{ kind: "lines", id: "lines-all", lines: [...lines] }];
  }

  const keep = new Array<boolean>(lines.length).fill(false);
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.kind === "equal") continue;
    const start = Math.max(0, index - contextRadius);
    const end = Math.min(lines.length - 1, index + contextRadius);
    for (let cursor = start; cursor <= end; cursor += 1) {
      keep[cursor] = true;
    }
  }

  const blocks: WikiDiffBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const visible = keep[index] === true;
    const start = index;
    while (index < lines.length && (keep[index] === true) === visible) {
      index += 1;
    }
    const slice = lines.slice(start, index);
    if (visible || slice.length <= 2) {
      const previous = blocks.at(-1);
      if (previous?.kind === "lines") {
        previous.lines.push(...slice);
      } else {
        blocks.push({ kind: "lines", id: `lines-${start}`, lines: [...slice] });
      }
    } else {
      blocks.push({
        kind: "collapsed",
        id: `collapsed-${start}`,
        lines: [...slice],
      });
    }
  }
  return blocks;
}

/** Returns a short lowercase prefix of a content SHA-256 for Engineering view. */
export function shortContentDigest(sha256: string): string {
  return sha256.length > 12 ? sha256.slice(0, 12) : sha256;
}
