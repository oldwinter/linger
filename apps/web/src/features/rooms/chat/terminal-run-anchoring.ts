import { formatDateTime, formatShortTime } from "@/lib/date-format";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";

export interface TimelineAnchorBlock {
  /** Index of the block's first visible message in the timeline message array. */
  index: number;
  /** Timestamp of the block's first visible message (ISO string or epoch ms). */
  createdAt: string | number;
}

export interface TimelineAnchorPending {
  clientId: string;
  createdAt: number;
}

export interface TimelineAnchorVoiceDraft {
  key: string;
  createdAt: number;
}

export interface AnchoredTerminalRunNotice<Row> {
  /** ISO timestamp when the terminal run finished, updated, or was created. */
  anchorIso?: string;
  /** Parsed epoch ms for `anchorIso`, when valid. */
  anchorMs?: number;
  /** Epoch ms of the next newer message after this notice, when anchored in history. */
  followingMessageMs?: number;
  /** True when at least one newer committed, pending, or voice-draft message follows this notice. */
  isHistorical: boolean;
  row: Row;
}

export interface TerminalRunAnchorLayout<Row> {
  beforeBlock: ReadonlyMap<number, readonly AnchoredTerminalRunNotice<Row>[]>;
  beforePending: ReadonlyMap<string, readonly AnchoredTerminalRunNotice<Row>[]>;
  beforeVoiceDraft: ReadonlyMap<
    string,
    readonly AnchoredTerminalRunNotice<Row>[]
  >;
  trailing: readonly AnchoredTerminalRunNotice<Row>[];
}

type RunStatusWithTimestamps = Pick<
  TeamHubRunStatus,
  "created_at" | "finished_at" | "id" | "updated_at"
>;

function parseTimestampMs(
  value: string | number | undefined,
): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Resolves the chronological anchor timestamp of a terminal Run status:
 * prefer `finished_at`, then `updated_at`, then `created_at`.
 */
export function terminalRunAnchorTimestamp(
  runStatus: RunStatusWithTimestamps,
): { iso: string; ms: number } | undefined {
  for (const candidate of [
    runStatus.finished_at,
    runStatus.updated_at,
    runStatus.created_at,
  ]) {
    const ms = parseTimestampMs(candidate);
    if (ms !== undefined && candidate) {
      return { iso: candidate, ms };
    }
  }
  return undefined;
}

/**
 * Places each terminal Run notice into exactly one chronological timeline slot:
 * immediately before the first visible committed message block or pending
 * message strictly newer than the Run's anchor timestamp, or in `trailing`
 * when no newer messages follow it.
 */
export function anchorTerminalRunNotices<
  Row extends { runStatus: RunStatusWithTimestamps },
>({
  blocks,
  pendingMessages = [],
  rows,
  voiceDrafts = [],
}: {
  blocks: readonly TimelineAnchorBlock[];
  pendingMessages?: readonly TimelineAnchorPending[];
  rows: readonly Row[];
  voiceDrafts?: readonly TimelineAnchorVoiceDraft[];
}): TerminalRunAnchorLayout<Row> {
  const beforeBlock = new Map<number, AnchoredTerminalRunNotice<Row>[]>();
  const beforePending = new Map<string, AnchoredTerminalRunNotice<Row>[]>();
  const beforeVoiceDraft = new Map<string, AnchoredTerminalRunNotice<Row>[]>();
  const trailing: AnchoredTerminalRunNotice<Row>[] = [];

  if (rows.length === 0) {
    return { beforeBlock, beforePending, beforeVoiceDraft, trailing };
  }

  const parsedBlocks = blocks.map((block) => ({
    index: block.index,
    ms: parseTimestampMs(block.createdAt),
  }));
  const parsedPending = pendingMessages.map((pending) => ({
    clientId: pending.clientId,
    ms: parseTimestampMs(pending.createdAt),
  }));
  const parsedVoiceDrafts = voiceDrafts.map((draft) => ({
    key: draft.key,
    ms: parseTimestampMs(draft.createdAt),
  }));

  const prepared = rows.map((row) => {
    const anchor = terminalRunAnchorTimestamp(row.runStatus);
    const createdMs = parseTimestampMs(row.runStatus.created_at) ?? 0;
    return {
      anchorIso: anchor?.iso,
      anchorMs: anchor?.ms,
      createdMs,
      row,
    };
  });

  prepared.sort((left, right) => {
    const leftMs = left.anchorMs ?? Number.POSITIVE_INFINITY;
    const rightMs = right.anchorMs ?? Number.POSITIVE_INFINITY;
    if (leftMs !== rightMs) return leftMs - rightMs;
    if (left.createdMs !== right.createdMs) {
      return left.createdMs - right.createdMs;
    }
    return left.row.runStatus.id.localeCompare(right.row.runStatus.id);
  });

  for (const item of prepared) {
    if (item.anchorMs === undefined) {
      trailing.push({
        isHistorical: false,
        row: item.row,
      });
      continue;
    }

    const nextBlock = parsedBlocks.find(
      (block) => block.ms !== undefined && block.ms > item.anchorMs!,
    );
    if (nextBlock && nextBlock.ms !== undefined) {
      const bucket = beforeBlock.get(nextBlock.index) ?? [];
      bucket.push({
        anchorIso: item.anchorIso,
        anchorMs: item.anchorMs,
        followingMessageMs: nextBlock.ms,
        isHistorical: true,
        row: item.row,
      });
      beforeBlock.set(nextBlock.index, bucket);
      continue;
    }

    const nextPending = parsedPending.find(
      (pending) => pending.ms !== undefined && pending.ms > item.anchorMs!,
    );
    if (nextPending && nextPending.ms !== undefined) {
      const bucket = beforePending.get(nextPending.clientId) ?? [];
      bucket.push({
        anchorIso: item.anchorIso,
        anchorMs: item.anchorMs,
        followingMessageMs: nextPending.ms,
        isHistorical: true,
        row: item.row,
      });
      beforePending.set(nextPending.clientId, bucket);
      continue;
    }

    const nextVoiceDraft = parsedVoiceDrafts.find(
      (draft) => draft.ms !== undefined && draft.ms > item.anchorMs!,
    );
    if (nextVoiceDraft && nextVoiceDraft.ms !== undefined) {
      const bucket = beforeVoiceDraft.get(nextVoiceDraft.key) ?? [];
      bucket.push({
        anchorIso: item.anchorIso,
        anchorMs: item.anchorMs,
        followingMessageMs: nextVoiceDraft.ms,
        isHistorical: true,
        row: item.row,
      });
      beforeVoiceDraft.set(nextVoiceDraft.key, bucket);
      continue;
    }

    trailing.push({
      anchorIso: item.anchorIso,
      anchorMs: item.anchorMs,
      isHistorical: false,
      row: item.row,
    });
  }

  return { beforeBlock, beforePending, beforeVoiceDraft, trailing };
}

export function formatHistoricalTerminalRunTime(
  anchorIso: string | undefined,
  followingMessageMs: number | undefined,
  locale: string,
): string | undefined {
  if (!anchorIso) return undefined;
  const anchorMs = Date.parse(anchorIso);
  if (!Number.isFinite(anchorMs)) return undefined;
  if (
    followingMessageMs !== undefined &&
    Number.isFinite(followingMessageMs) &&
    new Date(anchorMs).toDateString() !==
      new Date(followingMessageMs).toDateString()
  ) {
    return formatDateTime(
      anchorMs,
      {
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        month: "short",
      },
      locale,
    );
  }
  return formatShortTime(anchorMs, locale);
}
