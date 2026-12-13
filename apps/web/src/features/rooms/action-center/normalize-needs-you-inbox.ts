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
 * legacy, or malformed responses (missing/null `counts` or non-array lists)
 * never throw during render in shell, navigation, drawer, or topology views.
 */
export function normalizeNeedsYouInbox(raw: unknown): TeamHubNeedsYouInbox {
  if (!isRecord(raw)) return EMPTY_NEEDS_YOU_INBOX;
  const rawCounts = isRecord(raw.counts) ? raw.counts : undefined;
  const decisions = Array.isArray(raw.decisions)
    ? raw.decisions.filter((item): item is TeamHubNeedsYouDecisionItem =>
        isRecord(item),
      )
    : [];
  const herdrTerminals = Array.isArray(raw.herdr_terminals)
    ? raw.herdr_terminals.filter(
        (item): item is TeamHubNeedsYouHerdrTerminalItem => isRecord(item),
      )
    : [];
  const waitingWorkItems = Array.isArray(raw.waiting_work_items)
    ? raw.waiting_work_items
        .filter(
          (item): item is TeamHubNeedsYouWorkItemEntry =>
            isRecord(item) && isRecord(item.work_item),
        )
        .map((item) => ({
          ...item,
          pending_decision_ids: Array.isArray(item.pending_decision_ids)
            ? item.pending_decision_ids
            : [],
        }))
    : [];
  const dueTrackingItems = Array.isArray(raw.due_tracking_items)
    ? raw.due_tracking_items.filter(
        (item): item is TeamHubNeedsYouTrackingItem =>
          isRecord(item) && typeof item.id === "string",
      )
    : [];

  return {
    counts: {
      needs_you: nonNegativeFiniteNumber(rawCounts?.needs_you),
      snoozed: nonNegativeFiniteNumber(rawCounts?.snoozed),
      waiting: nonNegativeFiniteNumber(rawCounts?.waiting),
    },
    decisions,
    due_tracking_items: dueTrackingItems,
    generated_at: typeof raw.generated_at === "string" ? raw.generated_at : "",
    herdr_terminals: herdrTerminals,
    waiting_work_items: waitingWorkItems,
  };
}
