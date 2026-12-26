import type { TeamHubMessageCard } from "@/features/teamhub/teamhub-types";

/**
 * A settled card no longer asks anything, so the chat shows what happened as
 * one centered system line, the way Room notices do: who did what to what.
 * A card still waiting or still running returns null and stays a card.
 */
export interface CardNotice {
  card: TeamHubMessageCard;
  viewerId: string | undefined;
}

const runningStatuses = new Set([
  "pending",
  "approved",
  "executing",
  "authorizing",
]);

export function settledCardNotice(
  card: TeamHubMessageCard,
  viewerId: string | undefined,
): CardNotice | null {
  const finishedApproval =
    card.kind === "runtime_permission" && card.status === "approved";
  if (runningStatuses.has(card.status) && !finishedApproval) return null;
  return { card, viewerId };
}

/** An unanswered question becomes a system notice on confirmed timeout.
 * Other expiries keep the receipt or approval view, including explicit
 * withdrawals and stops that must not be presented as unanswered. */
export function timelineCardNotice(
  card: TeamHubMessageCard,
  viewerId: string | undefined,
): CardNotice | null {
  if (
    card.status === "expired" &&
    (card.kind !== "question" || card.outcome_code)
  ) {
    return null;
  }
  return settledCardNotice(card, viewerId);
}
