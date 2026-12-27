import type {
  TeamHubActorRef,
  TeamHubAgentMemoryRevision,
  TeamHubMessage,
  TeamHubMessageCard,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type { Translate, Translation } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { cardNoticeLines } from "../../cards/card-notice";
import { knownRoomMessageCard } from "../../cards/room-message-card";
import { timelineCardNotice } from "../../cards/settled-card-notice";
import type { TenantRunningTask } from "../../use-room-activity";
import { chatMessages } from "../chat.messages";
import { extractMessageAnswerReceipt } from "../decision-answer-receipt";
import {
  roomWorkItemStatusKind,
  type RoomWorkItemStatusKind,
} from "../use-room-work-items";
import { activityGroupMessages as m } from "./activity-group.messages";

export const ACTIVITY_ICON_STACK_LIMIT = 3;

export type ActivityStatusGlyph =
  | "planned"
  | "in_progress"
  | "waiting"
  | "completed"
  | "failed"
  | "canceled";

export interface AgentMemoryActivityEvent {
  readonly id: string;
  readonly agent: TeamHubActorRef;
  readonly revision: TeamHubAgentMemoryRevision;
  readonly createdAt: string;
}

export interface AgentCommActivityEntry {
  readonly kind: "agent_comm" | "agent_dispatch" | "agent_progress";
  readonly id: string;
  readonly message: TeamHubMessage;
  readonly messageIndex: number;
  readonly createdAt: string;
  readonly sender: TeamHubActorRef;
  readonly recipients: readonly TeamHubActorRef[];
  readonly subject: string;
  readonly replyToMessage?: TeamHubMessage;
  readonly clickable: true;
}

export interface RoomNoticeActivityEntry {
  readonly kind: "room_notice";
  readonly id: string;
  readonly message: TeamHubMessage;
  readonly messageIndex: number;
  readonly createdAt: string;
  readonly notice: TeamHubMessage["notice"];
  readonly clickable: boolean;
}

export interface SettledCardActivityEntry {
  readonly kind: "settled_card";
  readonly id: string;
  readonly message: TeamHubMessage;
  readonly messageIndex: number;
  readonly createdAt: string;
  readonly card: TeamHubMessageCard;
  readonly clickable: true;
}

export interface BackgroundTaskActivityEntry {
  readonly kind: "background_task";
  readonly id: string;
  readonly task: TenantRunningTask;
  readonly createdAt: string;
  readonly statusGlyph: ActivityStatusGlyph;
  readonly clickable: true;
}

export interface WorkItemActivityEntry {
  readonly kind: "work_item";
  readonly id: string;
  readonly workItem: TeamHubWorkItem;
  readonly createdAt: string;
  readonly statusKind: RoomWorkItemStatusKind;
  readonly statusGlyph: ActivityStatusGlyph;
  readonly clickable: true;
}

export interface MemoryUpdateActivityEntry {
  readonly kind: "memory_update";
  readonly id: string;
  readonly event: AgentMemoryActivityEvent;
  readonly createdAt: string;
  readonly clickable: true;
}

export type ActivityEntry =
  | AgentCommActivityEntry
  | RoomNoticeActivityEntry
  | SettledCardActivityEntry
  | BackgroundTaskActivityEntry
  | WorkItemActivityEntry
  | MemoryUpdateActivityEntry;

export type MessageActivityEntry =
  | AgentCommActivityEntry
  | RoomNoticeActivityEntry
  | SettledCardActivityEntry;

export type SupplementalActivityEntry =
  | BackgroundTaskActivityEntry
  | WorkItemActivityEntry
  | MemoryUpdateActivityEntry;

export interface ActivityGroupBlock {
  /** Stable key anchored to the first entry's ID so live appends preserve open state. */
  readonly key: string;
  readonly startMessageIndex: number;
  readonly endMessageIndex: number;
  readonly entries: readonly ActivityEntry[];
  readonly messageIds: readonly string[];
  /** Collapsed multi-item group vs compact single-line agent-comm row. */
  readonly mode: "group" | "single";
}

export interface AnchoredSupplementalGroup {
  readonly key: string;
  readonly entries: readonly SupplementalActivityEntry[];
}

export interface ActivityTimelineLayout {
  /** Message indices owned by an activity group or compact agent-comm row. */
  readonly claimed: ReadonlySet<number>;
  /** Secondary message indices inside a multi-message group (skipped in outer map). */
  readonly covered: ReadonlySet<number>;
  /** Map from starting message index to its rendered activity group block. */
  readonly starts: ReadonlyMap<number, ActivityGroupBlock>;
  /** Standalone supplemental groups anchored immediately before a message index. */
  readonly anchoredBefore: ReadonlyMap<number, AnchoredSupplementalGroup>;
  /** Standalone supplemental group anchored after the final timeline message. */
  readonly trailing?: AnchoredSupplementalGroup;
}

export interface BuildActivityGroupsOptions {
  readonly actorDisplayNames?: Readonly<Record<string, string>>;
  readonly actorKinds?: Readonly<Record<string, "human" | "agent">>;
  readonly backgroundTasks?: readonly TenantRunningTask[];
  readonly breakBeforeIndex?: number;
  readonly currentActorId?: string;
  readonly directPeerId?: string;
  readonly excludedIndices?: ReadonlySet<number>;
  readonly memoryRevisions?: readonly AgentMemoryActivityEvent[];
  readonly t: Translate;
  readonly workItems?: readonly TeamHubWorkItem[];
}

export interface ActivityHeaderMark {
  readonly key: string;
  readonly kind: "agent" | "task" | "memory" | "notice" | "approval";
  readonly actor?: TeamHubActorRef;
  readonly statusGlyph?: ActivityStatusGlyph;
}

export interface MemoryDiffLine {
  readonly kind: "added" | "removed";
  readonly text: string;
}

const DELIVERABLE_SEGMENT_TYPES = new Set([
  "file",
  "document",
  "artifact_tree",
  "html_fragment",
  "meeting_notes",
]);

const DISPATCH_HEADER_RE = /^\s*\[Dispatched by [^\]]+\]\s*/u;

function parseTimestampMs(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function sameCalendarDay(aIso: string, bIso: string): boolean {
  const aMs = parseTimestampMs(aIso);
  const bMs = parseTimestampMs(bIso);
  if (aMs === null || bMs === null) return true;
  return new Date(aMs).toDateString() === new Date(bMs).toDateString();
}

function hasDeliverableContent(message: TeamHubMessage): boolean {
  if (Array.isArray(message.attachments) && message.attachments.length > 0) {
    return true;
  }
  if (message.card_title) {
    return true;
  }
  if (!Array.isArray(message.segments)) return false;
  return message.segments.some(
    (segment) =>
      Boolean(segment) &&
      typeof segment === "object" &&
      DELIVERABLE_SEGMENT_TYPES.has(segment.type),
  );
}

/**
 * Extracts a concise single-line subject from an Agent message by removing
 * leading agent mention tokens and the structured TeamHub `[Dispatched by ...]`
 * header without altering the underlying message body shown in the detail dialog.
 */
export function extractActivitySubject(
  message: TeamHubMessage,
  isDispatch = false,
): string {
  const segments = Array.isArray(message.segments) ? message.segments : [];
  let text = "";
  let passedLeadingMentions = false;
  for (const segment of segments) {
    if (!segment || typeof segment !== "object") continue;
    if (
      !passedLeadingMentions &&
      segment.type === "reference" &&
      segment.target_type === "agent"
    ) {
      continue;
    }
    if (
      !passedLeadingMentions &&
      segment.type === "text" &&
      typeof segment.content === "string" &&
      segment.content.trim() === ""
    ) {
      continue;
    }
    passedLeadingMentions = true;
    if (typeof segment.content === "string") {
      text += segment.content;
    }
  }
  const source = text.trim() || message.raw_message || "";
  const stripped = isDispatch
    ? source.replace(DISPATCH_HEADER_RE, "").trim()
    : source.trim();
  const firstNonEmptyLine =
    stripped
      .split(/\r?\n/u)
      .map((line) =>
        line
          .trim()
          .replace(/^#+\s+/u, "")
          .replace(/^[-*•]\s+/u, ""),
      )
      .find((line) => line.length > 0) ?? "";
  return firstNonEmptyLine.replace(/\s+/gu, " ");
}

function resolveMentionedRecipients(
  message: TeamHubMessage,
  actorDisplayNames: Readonly<Record<string, string>>,
  actorKinds: Readonly<Record<string, "human" | "agent">>,
  currentActorId: string | undefined,
): {
  readonly agentRecipients: TeamHubActorRef[];
  readonly mentionsHuman: boolean;
} {
  const segments = Array.isArray(message.segments) ? message.segments : [];
  const seen = new Set<string>();
  const agentRecipients: TeamHubActorRef[] = [];
  let mentionsHuman = false;

  for (const segment of segments) {
    if (!segment || typeof segment !== "object" || segment.type !== "reference")
      continue;
    const targetId = segment.target;
    if (!targetId) continue;
    const resolvedKind =
      segment.target_type === "user"
        ? "human"
        : segment.target_type === "agent"
          ? "agent"
          : actorKinds[targetId];
    if (resolvedKind === "human" || targetId === currentActorId) {
      mentionsHuman = true;
      continue;
    }
    if (
      resolvedKind === "agent" &&
      targetId !== message.author.id &&
      !seen.has(targetId)
    ) {
      seen.add(targetId);
      const rawName = segment.content?.replace(/^@/u, "").trim();
      agentRecipients.push({
        display_name: actorDisplayNames[targetId] ?? rawName ?? targetId,
        id: targetId,
        kind: "agent",
        tenant_id: message.tenant_id,
      });
    }
  }

  return { agentRecipients, mentionsHuman };
}

function isNoticeClickable(notice: TeamHubMessage["notice"]): boolean {
  if (!notice) return false;
  return (
    notice.type === "agent_created" ||
    notice.type === "member_added" ||
    notice.type === "agent_profile_changed" ||
    notice.type === "web_search_tip"
  );
}

/**
 * Classifies one timeline message using strictly structured TeamHub fields.
 * Returns null for ordinary Human/Agent main-conversation messages, pending
 * Decision Cards, answered Question Receipts, and deliverable messages.
 */
export function classifyTimelineActivityMessage(
  message: TeamHubMessage,
  index: number,
  context: {
    readonly actorDisplayNames: Readonly<Record<string, string>>;
    readonly actorKinds: Readonly<Record<string, "human" | "agent">>;
    readonly classifiedById?: ReadonlyMap<string, MessageActivityEntry>;
    readonly currentActorId?: string;
    readonly directPeerId?: string;
    readonly messagesById: ReadonlyMap<string, TeamHubMessage>;
    readonly t: Translate;
  },
): MessageActivityEntry | null {
  if (message.card_context_message_id) return null;
  if (message.message_kind === "agent_runtime") return null;

  // Answered question decision receipts stay owned by DecisionAnswerReceiptBubble.
  if (extractMessageAnswerReceipt(message, context.currentActorId, context.t)) {
    return null;
  }

  if (message.message_kind === "room_notice") {
    return {
      clickable: isNoticeClickable(message.notice),
      createdAt: message.created_at,
      id: message.id,
      kind: "room_notice",
      message,
      messageIndex: index,
      notice: message.notice,
    };
  }

  const card = knownRoomMessageCard(message.card);
  if (card) {
    const settled = timelineCardNotice(card, context.currentActorId);
    if (!settled) return null;
    return {
      card,
      clickable: true,
      createdAt: card.decided_at ?? message.created_at,
      id: message.id,
      kind: "settled_card",
      message,
      messageIndex: index,
    };
  }

  if (
    message.author.kind !== "agent" ||
    message.message_kind !== "conversation"
  ) {
    return null;
  }

  if (hasDeliverableContent(message)) {
    return null;
  }

  const { agentRecipients, mentionsHuman } = resolveMentionedRecipients(
    message,
    context.actorDisplayNames,
    context.actorKinds,
    context.currentActorId,
  );
  if (mentionsHuman) {
    return null;
  }

  const replyParent = message.reply_to_message_id
    ? context.messagesById.get(message.reply_to_message_id)
    : undefined;
  // Never fold an Agent's direct answer to a Human message.
  if (replyParent && replyParent.author.kind === "human") {
    return null;
  }

  // Cross-Agent Direct Dispatch (Coordinator Agent writing inside Specialist's Direct Room).
  if (context.directPeerId && message.author.id !== context.directPeerId) {
    const recipients =
      agentRecipients.length > 0
        ? agentRecipients
        : [
            {
              display_name:
                context.actorDisplayNames[context.directPeerId] ??
                context.directPeerId,
              id: context.directPeerId,
              kind: "agent" as const,
              tenant_id: message.tenant_id,
            },
          ];
    return {
      clickable: true,
      createdAt: message.created_at,
      id: message.id,
      kind: "agent_dispatch",
      message,
      messageIndex: index,
      recipients,
      ...(replyParent ? { replyToMessage: replyParent } : {}),
      sender: message.author,
      subject: extractActivitySubject(message, true),
    };
  }

  // Group / Multi-Agent communication: explicitly mentions another Agent
  // (TeamHub's structured agent-to-agent wake signal) or directly replies to an
  // existing Agent-to-Agent communication/dispatch without mentioning a Human.
  const parentActivity = replyParent
    ? context.classifiedById?.get(replyParent.id)
    : undefined;
  const repliesToAgentComm = Boolean(
    replyParent &&
    replyParent.author.kind === "agent" &&
    replyParent.author.id !== message.author.id &&
    (parentActivity?.kind === "agent_comm" ||
      parentActivity?.kind === "agent_dispatch"),
  );
  if (agentRecipients.length > 0 || repliesToAgentComm) {
    const recipients =
      agentRecipients.length > 0
        ? agentRecipients
        : replyParent
          ? [replyParent.author]
          : [];
    return {
      clickable: true,
      createdAt: message.created_at,
      id: message.id,
      kind: "agent_comm",
      message,
      messageIndex: index,
      recipients,
      ...(replyParent ? { replyToMessage: replyParent } : {}),
      sender: message.author,
      subject: extractActivitySubject(message, false),
    };
  }

  // Interim Agent progress updates (structured `continues: true` without deliverables).
  if (message.continues === true) {
    return {
      clickable: true,
      createdAt: message.created_at,
      id: message.id,
      kind: "agent_progress",
      message,
      messageIndex: index,
      recipients: [],
      ...(replyParent ? { replyToMessage: replyParent } : {}),
      sender: message.author,
      subject: extractActivitySubject(message, false),
    };
  }

  return null;
}

export function workItemStatusGlyph(
  statusKind: RoomWorkItemStatusKind,
): ActivityStatusGlyph {
  switch (statusKind) {
    case "running":
    case "in_progress":
      return "in_progress";
    case "waiting":
    case "waiting_for_approval":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "canceled":
      return "canceled";
    case "open":
      return "planned";
  }
}

export function activityStatusLabel(
  glyph: ActivityStatusGlyph,
  t: Translate,
  options?: { readonly waitingApproval?: boolean },
): string {
  switch (glyph) {
    case "planned":
      return t(m.taskStatusPlanned);
    case "in_progress":
      return t(m.taskStatusInProgress);
    case "waiting":
      return options?.waitingApproval
        ? t(m.taskStatusWaitingApproval)
        : t(m.taskStatusWaiting);
    case "completed":
      return t(m.taskStatusCompleted);
    case "failed":
      return t(m.taskStatusFailed);
    case "canceled":
      return t(m.taskStatusCanceled);
  }
}

function collectSupplementalEntries(
  messages: readonly TeamHubMessage[],
  options: BuildActivityGroupsOptions,
): SupplementalActivityEntry[] {
  if (messages.length === 0) return [];
  const oldestMessageMs = parseTimestampMs(messages[0]?.created_at);
  const supplemental: SupplementalActivityEntry[] = [];
  const seenTaskIds = new Set<string>();

  for (const task of options.backgroundTasks ?? []) {
    if (!task || !task.task_id) continue;
    const ms = parseTimestampMs(task.started_at);
    if (ms === null) continue;
    if (oldestMessageMs !== null && ms < oldestMessageMs) continue;
    seenTaskIds.add(task.task_id);
    if (task.work_item_id) seenTaskIds.add(task.work_item_id);
    supplemental.push({
      clickable: true,
      createdAt: task.started_at,
      id: `task:${task.task_id}`,
      kind: "background_task",
      statusGlyph:
        task.status === "waiting_for_approval" ? "waiting" : "in_progress",
      task,
    });
  }

  for (const workItem of options.workItems ?? []) {
    if (!workItem || !workItem.id || workItem.archived_at) continue;
    if (seenTaskIds.has(workItem.id)) continue;
    const anchorIso = workItem.updated_at || workItem.created_at;
    const ms = parseTimestampMs(anchorIso);
    if (ms === null) continue;
    if (oldestMessageMs !== null && ms < oldestMessageMs) continue;
    const statusKind = roomWorkItemStatusKind(workItem);
    supplemental.push({
      clickable: true,
      createdAt: anchorIso,
      id: `work-item:${workItem.id}`,
      kind: "work_item",
      statusGlyph: workItemStatusGlyph(statusKind),
      statusKind,
      workItem,
    });
  }

  for (const memoryEvent of options.memoryRevisions ?? []) {
    if (!memoryEvent || !memoryEvent.id) continue;
    const rev = memoryEvent.revision;
    if ((rev.added_lines ?? 0) <= 0 && (rev.removed_lines ?? 0) <= 0) continue;
    const ms = parseTimestampMs(memoryEvent.createdAt);
    if (ms === null) continue;
    if (oldestMessageMs !== null && ms < oldestMessageMs) continue;
    supplemental.push({
      clickable: true,
      createdAt: memoryEvent.createdAt,
      event: memoryEvent,
      id: `memory:${memoryEvent.id}`,
      kind: "memory_update",
    });
  }

  supplemental.sort((left, right) => {
    const lMs = parseTimestampMs(left.createdAt) ?? 0;
    const rMs = parseTimestampMs(right.createdAt) ?? 0;
    return lMs - rMs || left.id.localeCompare(right.id);
  });

  return supplemental;
}

/**
 * Anchors each supplemental event right before the first message with a strictly
 * greater timestamp (or at `messages.length` for trailing events).
 */
function anchorSupplementals(
  messages: readonly TeamHubMessage[],
  supplemental: readonly SupplementalActivityEntry[],
): Map<number, SupplementalActivityEntry[]> {
  const buckets = new Map<number, SupplementalActivityEntry[]>();
  const messageTimes = messages.map((msg) => parseTimestampMs(msg.created_at));

  for (const entry of supplemental) {
    const entryMs = parseTimestampMs(entry.createdAt);
    let slot = messages.length;
    if (entryMs !== null) {
      for (let i = 0; i < messageTimes.length; i += 1) {
        const msgMs = messageTimes[i];
        if (msgMs !== null && msgMs !== undefined && msgMs > entryMs) {
          slot = i;
          break;
        }
      }
    }
    const existing = buckets.get(slot);
    if (existing) existing.push(entry);
    else buckets.set(slot, [entry]);
  }
  return buckets;
}

/**
 * Builds the collapsible Orca-style activity group layout over a Room's timeline
 * messages and chronologically anchored tasks, work items, and memory updates.
 *
 * Rules:
 * - Consecutive foldable items (2+) collapse into one ActivityGroup (`mode: "group"`).
 * - A lone cross-agent dispatch or agent-to-agent message renders as a compact
 *   single-line activity row (`mode: "single"`).
 * - A lone room notice, settled card, or interim progress message stays on its
 *   existing timeline row renderer for 100% backward compatibility.
 * - Groups never merge across non-foldable conversation turns, unread dividers,
 *   or calendar-day boundaries.
 */
export function buildActivityGroups(
  messages: readonly TeamHubMessage[],
  options: BuildActivityGroupsOptions,
): ActivityTimelineLayout {
  const actorDisplayNames = options.actorDisplayNames ?? {};
  const actorKinds = options.actorKinds ?? {};
  const excludedIndices = options.excludedIndices;
  const breakBeforeIndex = options.breakBeforeIndex;

  const messagesById = new Map<string, TeamHubMessage>();
  for (const message of messages) {
    messagesById.set(message.id, message);
  }

  const classified = new Map<number, MessageActivityEntry>();
  const classifiedById = new Map<string, MessageActivityEntry>();
  for (let index = 0; index < messages.length; index += 1) {
    if (excludedIndices?.has(index)) continue;
    const message = messages[index];
    if (!message) continue;
    const entry = classifyTimelineActivityMessage(message, index, {
      actorDisplayNames,
      actorKinds,
      classifiedById,
      currentActorId: options.currentActorId,
      directPeerId: options.directPeerId,
      messagesById,
      t: options.t,
    });
    if (entry) {
      classified.set(index, entry);
      classifiedById.set(message.id, entry);
    }
  }

  const supplemental = collectSupplementalEntries(messages, options);
  const supplementalSlots = anchorSupplementals(messages, supplemental);
  const consumedSlots = new Set<number>();

  const claimed = new Set<number>();
  const covered = new Set<number>();
  const starts = new Map<number, ActivityGroupBlock>();

  let index = 0;
  while (index < messages.length) {
    const first = classified.get(index);
    if (!first) {
      index += 1;
      continue;
    }

    const runEntries: ActivityEntry[] = [];
    const runMessageIndices: number[] = [];

    // Pull in supplemental items anchored right before the run on the same day.
    const leadingSlot = supplementalSlots.get(index);
    if (
      leadingSlot?.length &&
      !consumedSlots.has(index) &&
      (breakBeforeIndex === undefined || index !== breakBeforeIndex) &&
      sameCalendarDay(leadingSlot.at(-1)!.createdAt, first.createdAt)
    ) {
      runEntries.push(...leadingSlot);
      consumedSlots.add(index);
    }

    runEntries.push(first);
    runMessageIndices.push(index);

    let end = index;
    while (end + 1 < messages.length) {
      const nextIndex = end + 1;
      if (breakBeforeIndex !== undefined && nextIndex === breakBeforeIndex) {
        break;
      }
      const nextClassified = classified.get(nextIndex);
      if (!nextClassified) break;
      const lastTimestamp = runEntries.at(-1)!.createdAt;
      if (!sameCalendarDay(lastTimestamp, nextClassified.createdAt)) break;

      const betweenSlot = supplementalSlots.get(nextIndex);
      if (betweenSlot?.length && !consumedSlots.has(nextIndex)) {
        runEntries.push(...betweenSlot);
        consumedSlots.add(nextIndex);
      }

      runEntries.push(nextClassified);
      runMessageIndices.push(nextIndex);
      end = nextIndex;
    }

    // Pull in supplemental items anchored immediately after this run on the same day.
    const afterSlotIndex = end + 1;
    const trailingSlot = supplementalSlots.get(afterSlotIndex);
    if (
      trailingSlot?.length &&
      !consumedSlots.has(afterSlotIndex) &&
      (breakBeforeIndex === undefined || afterSlotIndex !== breakBeforeIndex) &&
      sameCalendarDay(runEntries.at(-1)!.createdAt, trailingSlot[0]!.createdAt)
    ) {
      runEntries.push(...trailingSlot);
      consumedSlots.add(afterSlotIndex);
    }

    const isSingleCompactComm =
      runEntries.length === 1 &&
      (first.kind === "agent_comm" || first.kind === "agent_dispatch");

    if (runEntries.length >= 2 || isSingleCompactComm) {
      const messageIds = runMessageIndices.map((idx) => messages[idx]!.id);
      const block: ActivityGroupBlock = {
        endMessageIndex: end,
        entries: runEntries,
        key: runEntries[0]!.id,
        messageIds,
        mode: runEntries.length >= 2 ? "group" : "single",
        startMessageIndex: index,
      };
      starts.set(index, block);
      for (const idx of runMessageIndices) {
        claimed.add(idx);
        if (idx !== index) covered.add(idx);
      }
    } else if (leadingSlot?.length && consumedSlots.has(index)) {
      // Unconsume if we decided not to fold a single non-comm message.
      consumedSlots.delete(index);
    }

    index = end + 1;
  }

  // Any remaining unconsumed supplemental buckets with 2+ items form standalone
  // collapsed groups anchored chronologically at their slot.
  const anchoredBefore = new Map<number, AnchoredSupplementalGroup>();
  let trailing: AnchoredSupplementalGroup | undefined;

  for (const [slotIndex, entries] of supplementalSlots.entries()) {
    if (consumedSlots.has(slotIndex) || entries.length < 2) continue;
    const group: AnchoredSupplementalGroup = {
      entries,
      key: entries[0]!.id,
    };
    if (slotIndex >= messages.length) {
      trailing = group;
    } else {
      anchoredBefore.set(slotIndex, group);
    }
  }

  return {
    anchoredBefore,
    claimed,
    covered,
    starts,
    trailing,
  };
}

/**
 * Selects up to `ACTIVITY_ICON_STACK_LIMIT` (3) representative marks for the
 * collapsed header stack, prioritizing the newest distinct visual marks in
 * chronological order (matching Orca's `Qk`).
 */
export function selectHeaderIconMarks(
  entries: readonly ActivityEntry[],
  limit = ACTIVITY_ICON_STACK_LIMIT,
): ActivityHeaderMark[] {
  const seen = new Set<string>();
  const reversed: ActivityHeaderMark[] = [];

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    const mark = markForEntry(entry);
    if (!seen.has(mark.key)) {
      seen.add(mark.key);
      reversed.push(mark);
      if (reversed.length >= limit) break;
    }
  }

  return reversed.reverse();
}

function markForEntry(entry: ActivityEntry): ActivityHeaderMark {
  switch (entry.kind) {
    case "agent_comm":
    case "agent_dispatch":
    case "agent_progress":
      return {
        actor: entry.sender,
        key: `agent:${entry.sender.id}`,
        kind: "agent",
      };
    case "background_task":
      return {
        key: "task",
        kind: "task",
        statusGlyph: entry.statusGlyph,
      };
    case "work_item":
      return {
        key: "task",
        kind: "task",
        statusGlyph: entry.statusGlyph,
      };
    case "memory_update":
      return {
        key: "memory",
        kind: "memory",
      };
    case "settled_card":
      return {
        key: "approval",
        kind: "approval",
      };
    case "room_notice": {
      if (entry.notice?.type === "agent_created") {
        return {
          actor: entry.notice.agent,
          key: `agent:${entry.notice.agent.id}`,
          kind: "agent",
        };
      }
      if (
        entry.notice?.type === "member_added" &&
        entry.notice.member.kind === "agent"
      ) {
        return {
          actor: entry.notice.member,
          key: `agent:${entry.notice.member.id}`,
          kind: "agent",
        };
      }
      return {
        key: "notice",
        kind: "notice",
      };
    }
  }
}

export function formatMemoryDiffCounts(
  revision: Pick<TeamHubAgentMemoryRevision, "added_lines" | "removed_lines">,
  t: Translate,
): string | null {
  const added = Math.max(0, revision.added_lines ?? 0);
  const removed = Math.max(0, revision.removed_lines ?? 0);
  if (added === 0 && removed === 0) return null;
  if (added > 0 && removed > 0) {
    return t(m.memoryDiffSummary, {
      added: t(m.memoryLinesAdded, { count: added }),
      removed: t(m.memoryLinesRemoved, { count: removed }),
    });
  }
  if (added > 0) return t(m.memoryLinesAdded, { count: added });
  return t(m.memoryLinesRemoved, { count: removed });
}

export function formatRoomNoticePreview(
  entry: RoomNoticeActivityEntry,
  actorDisplayNames: Readonly<Record<string, string>>,
  t: Translate,
): {
  readonly primary: string;
  readonly secondary: string;
  readonly suffix?: string;
} {
  const notice = entry.notice;
  const authorName =
    actorDisplayNames[entry.message.author.id] ??
    actorDisplayName(entry.message.author, t);
  if (!notice) {
    return {
      primary: authorName,
      secondary: entry.message.raw_message,
    };
  }
  switch (notice.type) {
    case "agent_created": {
      const targetName =
        actorDisplayNames[notice.agent.id] ?? actorDisplayName(notice.agent, t);
      return {
        primary: authorName,
        secondary: t(m.noticeAgentCreatedSummary, { agent: targetName }),
      };
    }
    case "member_added": {
      const targetName =
        actorDisplayNames[notice.member.id] ??
        actorDisplayName(notice.member, t);
      return {
        primary: authorName,
        secondary: t(m.noticeMemberAddedSummary, { member: targetName }),
      };
    }
    case "agent_profile_changed": {
      const targetName =
        actorDisplayNames[notice.agent.id] ?? actorDisplayName(notice.agent, t);
      const changedFields: string[] = [];
      if (Array.isArray(notice.changes)) {
        for (const change of notice.changes) {
          if (change?.field === "name") {
            changedFields.push(t(chatMessages.noticeFieldName));
          } else if (change?.field === "description") {
            changedFields.push(t(chatMessages.noticeFieldDescription));
          }
        }
      }
      if (notice.instructions_changed) {
        changedFields.push(t(chatMessages.noticeFieldInstructions));
      }
      return {
        primary: authorName,
        secondary: notice.initialized
          ? t(m.noticeAgentSetUpSummary, { agent: targetName })
          : t(m.noticeAgentUpdatedSummary, { agent: targetName }),
        ...(changedFields.length > 0
          ? { suffix: changedFields.join(t(chatMessages.listSeparator)) }
          : {}),
      };
    }
    case "web_site_access":
      return {
        primary: authorName,
        secondary: t(m.noticeWebSiteAccessSummary, {
          count: notice.page_count,
          site: notice.site_domain,
        }),
      };
    case "web_search_tip":
      return {
        primary:
          notice.reason === "quota_tip"
            ? notice.backend
              ? t(chatMessages.noticeWebSearchQuotaTip, {
                  backend: notice.backend,
                })
              : t(chatMessages.noticeWebSearchQuotaTipGeneric)
            : t(chatMessages.noticeWebSearchSetupTip),
        secondary: "",
      };
    case "web_local_search_updated":
      return {
        primary: authorName,
        secondary: notice.enabled
          ? t(m.noticeWebLocalSearchEnabledSummary, { limit: notice.limit })
          : t(m.noticeWebLocalSearchDisabledSummary),
      };
    default:
      return {
        primary: authorName,
        secondary: entry.message.raw_message,
      };
  }
}

export function formatEntrySummaryLine(
  entry: ActivityEntry,
  options: {
    readonly actorDisplayNames: Readonly<Record<string, string>>;
    readonly currentActorId?: string;
    readonly translation: Translation;
  },
): string {
  const { actorDisplayNames, currentActorId, translation } = options;
  const { t } = translation;
  switch (entry.kind) {
    case "agent_comm":
    case "agent_dispatch":
    case "agent_progress": {
      const senderName =
        actorDisplayNames[entry.sender.id] ?? actorDisplayName(entry.sender, t);
      const subject =
        entry.subject ||
        (entry.kind === "agent_progress"
          ? t(m.progressUpdate)
          : entry.message.raw_message);
      return subject ? `${senderName}: ${subject}` : senderName;
    }
    case "background_task": {
      const status = activityStatusLabel(entry.statusGlyph, t, {
        waitingApproval: entry.task.status === "waiting_for_approval",
      });
      return `${entry.task.title} · ${status}`;
    }
    case "work_item": {
      const status = activityStatusLabel(entry.statusGlyph, t, {
        waitingApproval: entry.statusKind === "waiting_for_approval",
      });
      return `${entry.workItem.title} · ${status}`;
    }
    case "memory_update": {
      const diff = formatMemoryDiffCounts(entry.event.revision, t);
      return diff ? `${t(m.memoryUpdated)} · ${diff}` : t(m.memoryUpdated);
    }
    case "room_notice": {
      const parts = formatRoomNoticePreview(entry, actorDisplayNames, t);
      const main = [parts.primary, parts.secondary].filter(Boolean).join(" ");
      return parts.suffix ? `${main} · ${parts.suffix}` : main;
    }
    case "settled_card": {
      const lines = cardNoticeLines(
        { card: entry.card, viewerId: currentActorId },
        translation,
      );
      const firstLine = lines[0]?.parts
        .map((part) => part.text)
        .join("")
        .trim();
      return firstLine || entry.card.title || entry.message.raw_message;
    }
  }
}

const MEMORY_SOURCE_LABEL_MAP: Record<
  TeamHubAgentMemoryRevision["source"],
  Message<string>
> = {
  forget: m.detailMemorySourceForget,
  human_edit: m.detailMemorySourceHuman,
  import: m.detailMemorySourceImport,
  journal: m.detailMemorySourceJournal,
  runtime_consolidation: m.detailMemorySourceRuntime,
  salvage: m.detailMemorySourceSalvage,
  undo: m.detailMemorySourceUndo,
};

export function formatMemorySourceLabel(
  source: TeamHubAgentMemoryRevision["source"],
  t: Translate,
): string {
  const message = MEMORY_SOURCE_LABEL_MAP[source];
  return message ? t(message) : source;
}

/**
 * Computes a compact set-based line diff (removed then added lines) for the
 * memory detail modal without pulling in a heavy diff library.
 */
export function computeMemoryLineDiff(
  beforeText: string,
  afterText: string,
  maxLines = 40,
): readonly MemoryDiffLine[] {
  const beforeLines = beforeText
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const afterLines = afterText
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);

  const beforeCounts = new Map<string, number>();
  for (const line of beforeLines) {
    beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  }
  const afterCounts = new Map<string, number>();
  for (const line of afterLines) {
    afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);
  }

  const diff: MemoryDiffLine[] = [];
  const seenRemoved = new Map<string, number>();
  for (const line of beforeLines) {
    const remainingAfter = afterCounts.get(line) ?? 0;
    const kept = seenRemoved.get(line) ?? 0;
    if (kept < remainingAfter) {
      seenRemoved.set(line, kept + 1);
    } else if (diff.length < maxLines) {
      diff.push({ kind: "removed", text: line });
    }
  }

  const seenAdded = new Map<string, number>();
  for (const line of afterLines) {
    const remainingBefore = beforeCounts.get(line) ?? 0;
    const kept = seenAdded.get(line) ?? 0;
    if (kept < remainingBefore) {
      seenAdded.set(line, kept + 1);
    } else if (diff.length < maxLines) {
      diff.push({ kind: "added", text: line });
    }
  }

  return diff;
}
