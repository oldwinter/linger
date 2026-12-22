import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouHerdrTerminalItem,
  TeamHubNeedsYouInbox,
  TeamHubNeedsYouTrackingItem,
  TeamHubNeedsYouWorkItemEntry,
} from "@/features/teamhub/teamhub-types";

export const EMPTY_NEEDS_YOU_INBOX: TeamHubNeedsYouInbox = {
  counts: { needs_you: 0, snoozed: 0, waiting: 0 },
  decisions: [],
  due_tracking_items: [],
  generated_at: "",
  herdr_terminals: [],
  waiting_work_items: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function safeString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizeDecisionCard(rawCard: Record<string, unknown>) {
  const rawRequester = isRecord(rawCard.requester)
    ? rawCard.requester
    : undefined;
  return {
    ...rawCard,
    requester: {
      ...(rawRequester ?? {}),
      display_name: safeString(rawRequester?.display_name),
      id: safeString(rawRequester?.id),
      kind:
        rawRequester?.kind === "agent"
          ? ("agent" as const)
          : ("human" as const),
    },
    status: safeString(rawCard.status),
    title: safeString(rawCard.title),
  };
}

function normalizeDecisionItem(
  item: unknown,
): TeamHubNeedsYouDecisionItem | null {
  if (!isRecord(item)) return null;
  const normalized: Record<string, unknown> = {
    ...item,
    room_id: safeString(item.room_id),
    room_name: safeString(item.room_name),
    snoozed: Boolean(item.snoozed),
  };
  if (isRecord(item.card)) {
    normalized.card = normalizeDecisionCard(item.card);
  } else if ("card" in normalized) {
    delete normalized.card;
  }
  return normalized as unknown as TeamHubNeedsYouDecisionItem;
}

function normalizeWaitingWorkItem(
  item: unknown,
): TeamHubNeedsYouWorkItemEntry | null {
  if (!isRecord(item) || !isRecord(item.work_item)) return null;
  const pendingDecisionIds = Array.isArray(item.pending_decision_ids)
    ? item.pending_decision_ids.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      )
    : [];
  const rawWorkItem = item.work_item;
  const workItem = Array.isArray(rawWorkItem.assignees)
    ? rawWorkItem
    : { ...rawWorkItem, assignees: [] };
  return {
    ...(item as unknown as TeamHubNeedsYouWorkItemEntry),
    needs_approval: Boolean(item.needs_approval),
    pending_decision_ids: pendingDecisionIds,
    snoozed: Boolean(item.snoozed),
    work_item: workItem as unknown as TeamHubNeedsYouWorkItemEntry["work_item"],
  };
}

function normalizeTerminalItem(
  item: unknown,
): TeamHubNeedsYouHerdrTerminalItem | null {
  if (!isRecord(item)) return null;
  return {
    ...(item as unknown as TeamHubNeedsYouHerdrTerminalItem),
    snoozed: Boolean(item.snoozed),
  };
}

function normalizeTrackingItem(
  item: unknown,
): TeamHubNeedsYouTrackingItem | null {
  if (!isRecord(item) || typeof item.id !== "string") return null;
  const rawRevision = item.revision;
  const revision =
    typeof rawRevision === "number" &&
    Number.isSafeInteger(rawRevision) &&
    rawRevision >= 1
      ? rawRevision
      : undefined;
  const { revision: _discardedRevision, ...rest } = item;
  return {
    ...(rest as unknown as TeamHubNeedsYouTrackingItem),
    content: safeString(item.content),
    ...(revision !== undefined ? { revision } : {}),
    snoozed: Boolean(item.snoozed),
    source_ref: safeString(item.source_ref),
  };
}

/**
 * Safely reads the non-negative finite `counts.needs_you` badge count from a
 * Needs You inbox payload, falling back to `0` on missing or malformed shapes.
 */
export function needsYouInboxCount(inbox: unknown): number {
  if (!isRecord(inbox) || !isRecord(inbox.counts)) return 0;
  return nonNegativeFiniteNumber(inbox.counts.needs_you);
}

/**
 * Normalizes a `/inbox/needs-you` payload at the data boundary so partial,
 * legacy, or malformed responses (missing/null `counts`, non-array lists, or
 * Go JSON `null` slices/nested objects like `pending_decision_ids`, `card`, or
 * `card.requester`) never throw during render in shell, navigation, drawer, or
 * topology views.
 */
export function normalizeNeedsYouInbox(raw: unknown): TeamHubNeedsYouInbox {
  if (!isRecord(raw)) return EMPTY_NEEDS_YOU_INBOX;
  const rawCounts = isRecord(raw.counts) ? raw.counts : undefined;
  const decisions = Array.isArray(raw.decisions)
    ? raw.decisions
        .map(normalizeDecisionItem)
        .filter((item): item is TeamHubNeedsYouDecisionItem => item !== null)
    : [];
  const herdrTerminals = Array.isArray(raw.herdr_terminals)
    ? raw.herdr_terminals
        .map(normalizeTerminalItem)
        .filter(
          (item): item is TeamHubNeedsYouHerdrTerminalItem => item !== null,
        )
    : [];
  const waitingWorkItems = Array.isArray(raw.waiting_work_items)
    ? raw.waiting_work_items
        .map(normalizeWaitingWorkItem)
        .filter((item): item is TeamHubNeedsYouWorkItemEntry => item !== null)
    : [];
  const dueTrackingItems = Array.isArray(raw.due_tracking_items)
    ? raw.due_tracking_items
        .map(normalizeTrackingItem)
        .filter((item): item is TeamHubNeedsYouTrackingItem => item !== null)
    : [];

  return {
    counts: {
      needs_you: nonNegativeFiniteNumber(rawCounts?.needs_you),
      snoozed: nonNegativeFiniteNumber(rawCounts?.snoozed),
      waiting: nonNegativeFiniteNumber(rawCounts?.waiting),
    },
    decisions,
    due_tracking_items: dueTrackingItems,
    generated_at: safeString(raw.generated_at),
    herdr_terminals: herdrTerminals,
    waiting_work_items: waitingWorkItems,
  };
}
