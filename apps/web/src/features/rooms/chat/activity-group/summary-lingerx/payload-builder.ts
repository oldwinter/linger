/**
 * Minimal-disclosure payload builder for collapsed Room activity groups.
 * Extracts only normalized kinds, actor names, single-line subjects, statuses,
 * and basename/host targets — never raw tool stdout, stack traces, or full
 * message bodies.
 */

import type { ActivityEntry } from "../activity-group-model";
import {
  computeActivityEntrySignature,
  computeActivitySegmentKey,
} from "./segment-key";

export type ActivitySummaryEntryKind =
  | "agent_comm"
  | "agent_dispatch"
  | "agent_progress"
  | "room_notice"
  | "settled_card"
  | "background_task"
  | "work_item"
  | "memory_update";

export interface ActivitySummaryEntryPayload {
  readonly id: string;
  readonly kind: ActivitySummaryEntryKind;
  readonly actor?: string;
  readonly action?: string;
  readonly subject?: string;
  readonly status?: string;
  readonly target?: string;
}

export interface ActivitySummaryRequestItem {
  readonly segment_key: string;
  readonly entry_signature: string;
  readonly entries: readonly ActivitySummaryEntryPayload[];
}

const MAX_ITEMS_PER_GROUP = 40;
const MAX_ACTOR_CHARS = 80;
const MAX_ACTION_CHARS = 120;
const MAX_SUBJECT_CHARS = 220;
const MAX_STATUS_CHARS = 48;
const MAX_TARGET_CHARS = 120;

const INLINE_SECRET_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:th_run|th_agent|th_sess|lmc)_[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/gu;
const BEARER_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu;

function cleanText(
  raw: string | undefined,
  maxChars: number,
): string | undefined {
  if (!raw) return undefined;
  const singleLine = raw
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(BEARER_RE, "[Redacted]")
    .replace(INLINE_SECRET_RE, "[Redacted]")
    .trim();
  if (!singleLine) return undefined;
  if (singleLine.length <= maxChars) return singleLine;
  return singleLine.slice(0, maxChars).trim();
}

function cleanTarget(raw: string | undefined): string | undefined {
  const cleaned = cleanText(raw, MAX_TARGET_CHARS * 2);
  if (!cleaned) return undefined;
  if (/^https?:\/\//iu.test(cleaned)) {
    try {
      const host = new URL(cleaned).hostname;
      if (host) return host.slice(0, MAX_TARGET_CHARS);
    } catch {
      return undefined;
    }
  }
  if (cleaned.includes("/") || cleaned.includes("\\")) {
    const normalized = cleaned.replace(/\\/gu, "/").replace(/\/+$/u, "");
    const idx = normalized.lastIndexOf("/");
    const base = idx >= 0 ? normalized.slice(idx + 1) : normalized;
    return base ? base.slice(0, MAX_TARGET_CHARS) : undefined;
  }
  return cleaned.slice(0, MAX_TARGET_CHARS);
}

function mapEntryToPayload(
  entry: ActivityEntry,
  actorDisplayNames: Readonly<Record<string, string>>,
): ActivitySummaryEntryPayload {
  switch (entry.kind) {
    case "agent_comm":
    case "agent_dispatch":
    case "agent_progress": {
      const actor = cleanText(
        actorDisplayNames[entry.sender.id] ?? entry.sender.display_name,
        MAX_ACTOR_CHARS,
      );
      const firstRecipient = entry.recipients[0];
      const target = firstRecipient
        ? cleanTarget(
            actorDisplayNames[firstRecipient.id] ?? firstRecipient.display_name,
          )
        : undefined;
      const subject = cleanText(entry.subject, MAX_SUBJECT_CHARS);
      return {
        id: entry.id,
        kind: entry.kind,
        ...(actor ? { actor } : {}),
        action: entry.kind,
        ...(subject ? { subject } : {}),
        ...(target ? { target } : {}),
      };
    }
    case "background_task": {
      const actor = cleanText(entry.task.assignee_name, MAX_ACTOR_CHARS);
      const subject = cleanText(entry.task.title, MAX_SUBJECT_CHARS);
      const status = cleanText(entry.task.status, MAX_STATUS_CHARS);
      return {
        id: entry.id,
        kind: "background_task",
        ...(actor ? { actor } : {}),
        action: "background_task",
        ...(subject ? { subject } : {}),
        ...(status ? { status } : {}),
      };
    }
    case "work_item": {
      const subject = cleanText(entry.workItem.title, MAX_SUBJECT_CHARS);
      const status = cleanText(entry.statusKind, MAX_STATUS_CHARS);
      return {
        id: entry.id,
        kind: "work_item",
        action: "work_item",
        ...(subject ? { subject } : {}),
        ...(status ? { status } : {}),
      };
    }
    case "memory_update": {
      const actor = cleanText(
        actorDisplayNames[entry.event.agent.id] ??
          entry.event.agent.display_name,
        MAX_ACTOR_CHARS,
      );
      const action = cleanText(entry.event.revision.source, MAX_ACTION_CHARS);
      const added = Math.max(0, entry.event.revision.added_lines ?? 0);
      const removed = Math.max(0, entry.event.revision.removed_lines ?? 0);
      const subject = `Memory updated (+${added} -${removed} lines)`;
      return {
        id: entry.id,
        kind: "memory_update",
        ...(actor ? { actor } : {}),
        ...(action ? { action } : {}),
        subject,
      };
    }
    case "room_notice": {
      const actor = cleanText(
        actorDisplayNames[entry.message.author.id] ??
          entry.message.author.display_name,
        MAX_ACTOR_CHARS,
      );
      const notice = entry.notice;
      const action = cleanText(notice?.type ?? "room_notice", MAX_ACTION_CHARS);
      let target: string | undefined;
      let subject: string | undefined;
      if (notice) {
        switch (notice.type) {
          case "web_site_access":
            target = cleanTarget(notice.site_domain);
            subject = `Visited ${notice.page_count} page(s)`;
            break;
          case "agent_created":
          case "agent_profile_changed":
            target = cleanTarget(
              actorDisplayNames[notice.agent.id] ?? notice.agent.display_name,
            );
            break;
          case "member_added":
            target = cleanTarget(
              actorDisplayNames[notice.member.id] ?? notice.member.display_name,
            );
            break;
          case "web_local_search_updated":
            subject = notice.enabled
              ? `Enabled local search (${notice.limit})`
              : "Disabled local search";
            break;
          default:
            break;
        }
      }
      return {
        id: entry.id,
        kind: "room_notice",
        ...(actor ? { actor } : {}),
        ...(action ? { action } : {}),
        ...(subject ? { subject } : {}),
        ...(target ? { target } : {}),
      };
    }
    case "settled_card": {
      const action = cleanText(entry.card.kind, MAX_ACTION_CHARS);
      const subject = cleanText(entry.card.title, MAX_SUBJECT_CHARS);
      const status = cleanText(entry.card.status, MAX_STATUS_CHARS);
      return {
        id: entry.id,
        kind: "settled_card",
        ...(action ? { action } : {}),
        ...(subject ? { subject } : {}),
        ...(status ? { status } : {}),
      };
    }
  }
}

const ACTIVE_STATUS_GLYPHS: ReadonlySet<string> = new Set([
  "planned",
  "in_progress",
  "waiting",
]);

const TERMINAL_WORK_ITEM_STATUS_KINDS: ReadonlySet<string> = new Set([
  "completed",
  "done",
  "resolved",
  "failed",
  "canceled",
  "cancelled",
]);

/**
 * Checks whether all entries in an activity group have settled (no running or
 * waiting background tasks or open/in-progress/waiting work items).
 */
export function isActivityGroupSettled(
  entries: readonly ActivityEntry[],
  roomWorking = false,
): boolean {
  if (entries.length < 2) return false;
  if (roomWorking) return false;
  for (const entry of entries) {
    if (entry.kind === "background_task") {
      if (ACTIVE_STATUS_GLYPHS.has(entry.statusGlyph)) {
        return false;
      }
    } else if (entry.kind === "work_item") {
      if (
        !TERMINAL_WORK_ITEM_STATUS_KINDS.has(entry.statusKind) ||
        ACTIVE_STATUS_GLYPHS.has(entry.statusGlyph)
      ) {
        return false;
      }
    }
  }
  return true;
}

/** Builds a deterministic, minimal-disclosure batch item for a group. */
export function buildActivitySummaryRequestItem(
  entries: readonly ActivityEntry[],
  actorDisplayNames: Readonly<Record<string, string>>,
): ActivitySummaryRequestItem | null {
  if (entries.length < 2) return null;
  // The server caches by segment key alone. Work items and approvals
  // can change outcome without changing their timeline identity.
  const ids = entries.map((entry) => {
    switch (entry.kind) {
      case "work_item":
        return `${entry.id}:${entry.workItem.version}:${entry.statusKind}`;
      case "background_task":
        return `${entry.id}:${entry.task.status}`;
      case "settled_card":
        return `${entry.id}:${entry.card.status}`;
      default:
        return entry.id;
    }
  });
  const segmentKey = computeActivitySegmentKey(ids);
  if (!segmentKey) return null;

  const bounded =
    entries.length <= MAX_ITEMS_PER_GROUP
      ? entries
      : [
          ...entries.slice(0, 6),
          ...entries.slice(entries.length - (MAX_ITEMS_PER_GROUP - 6)),
        ];
  const payloadEntries = bounded.map((entry) =>
    mapEntryToPayload(entry, actorDisplayNames),
  );
  return {
    segment_key: segmentKey,
    entry_signature: computeActivityEntrySignature(payloadEntries),
    entries: payloadEntries,
  };
}
