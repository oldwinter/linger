import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { meetingLineOpenUrl } from "@/features/memory/meeting-copied-line";
import { meetingPath } from "@/features/memory/meeting-routes";
import { messageLink } from "@/features/rooms/message-link";
import { roomChatPath } from "@/features/rooms/room-routes";
import { dayKey } from "@/lib/date-format";
import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  removePreferenceKeys,
  storedPreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";
import { workItemTitle } from "@/features/work-items/work-item-create-draft";

export type Suggestion = components["schemas"]["CommitmentSuggestion"];

export interface Excerpt {
  location:
    | { kind: "chat"; roomId: string; messageId: string; actorId: string }
    | {
        kind: "meeting";
        entryId: string;
        versionId: string;
        seconds: number;
        turn: number;
      };
  label: string;
  speaker: string;
  at: string;
  text: string;
}

type Mention = Excerpt & { originalAction: string };

export interface Commitment {
  id: string;
  status: "review" | "active" | "done" | "ignored";
  lane: "mine" | "waiting";
  owner: string;
  ownerId?: string;
  action: string;
  due: string;
  ambiguous: boolean;
  mentions: Mention[];
  evidence?: Excerpt;
  taskId?: string;
}

export function sourcePath(tenantId: string, { location: loc }: Excerpt) {
  return loc.kind === "meeting"
    ? meetingLineOpenUrl(meetingPath(tenantId, loc.entryId), loc.seconds)
    : messageLink(roomChatPath(tenantId, loc.roomId), loc.messageId);
}

export function sourceKey({ location: loc }: Excerpt) {
  return JSON.stringify(
    loc.kind === "chat"
      ? [loc.roomId, loc.messageId]
      : [loc.entryId, loc.versionId, loc.turn],
  );
}

export function draft(
  source: Excerpt,
  actorId: string,
  prediction?: Suggestion,
): Commitment {
  const owner = prediction?.owner.trim() ?? "";
  const ownerId =
    !owner && source.location.kind === "chat"
      ? source.location.actorId
      : undefined;
  const quote = prediction?.quote ?? source.text;
  if (
    !quote.trim() ||
    !source.text.includes(quote) ||
    (prediction &&
      (!prediction.action.trim() ||
        !quote.includes(prediction.action) ||
        !quote.includes(owner)))
  )
    throw new Error("Invalid excerpt");
  const action = workItemTitle(prediction?.action ?? quote);
  return {
    id: crypto.getRandomValues(new Uint32Array(4)).join("-"),
    status: "review",
    owner: owner || source.speaker,
    ownerId,
    lane: ownerId === actorId ? "mine" : "waiting",
    action,
    due: prediction?.ambiguous ? "" : (prediction?.due ?? ""),
    ambiguous: prediction?.ambiguous ?? false,
    mentions: [{ ...source, text: quote, originalAction: action }],
  };
}

function sameMention(a: Mention, b: Mention) {
  return (
    sourceKey(a) === sourceKey(b) &&
    a.text === b.text &&
    a.originalAction === b.originalAction
  );
}

export function canMerge(from: Commitment, into: Commitment) {
  const reply = into.evidence;
  return (
    from.status === "review" &&
    from.id !== into.id &&
    (into.status === "review" || into.status === "active") &&
    (!reply ||
      from.mentions.every(
        (m) =>
          Date.parse(m.at) < Date.parse(reply.at) &&
          sourceKey(m) !== sourceKey(reply),
      ))
  );
}

function sameCommitment(a: Commitment, b: Commitment) {
  if (
    a.lane !== b.lane ||
    a.action !== b.action ||
    a.due !== b.due ||
    (!a.due &&
      dayKey(new Date(a.mentions[0]!.at)) !==
        dayKey(new Date(b.mentions[0]!.at))) ||
    a.ambiguous ||
    b.ambiguous
  )
    return false;
  // Display names and diarization labels alone cannot establish identity.
  return Boolean(a.ownerId && a.ownerId === b.ownerId);
}

// Re-reading a source must never undo a correction or reopen an archive.
export function collect(rows: Commitment[], drafts: Commitment[]) {
  const next = [...rows];
  for (const row of drafts) {
    const mention = row.mentions[0];
    if (
      !mention ||
      next.some((r) => r.mentions.some((m) => sameMention(m, mention)))
    )
      continue;
    const index = next.findIndex(
      (r) => canMerge(row, r) && sameCommitment(r, row),
    );
    const target = next[index];
    if (target)
      next[index] = { ...target, mentions: [...target.mentions, mention] };
    else next.unshift(row);
  }
  return next;
}

export function mergeMention(
  rows: Commitment[],
  draftId: string,
  intoId: string,
) {
  const from = rows.find((r) => r.id === draftId);
  const into = rows.find((r) => r.id === intoId);
  if (!from || !into || !canMerge(from, into)) return rows;
  const added = from.mentions.filter(
    (x) => !into.mentions.some((y) => sameMention(x, y)),
  );
  return rows
    .filter((r) => r !== from)
    .map((r) =>
      r === into ? { ...into, mentions: [...into.mentions, ...added] } : r,
    );
}

export function isFollowUp(row: Commitment, source: Excerpt, actorId: string) {
  const loc = source.location;
  return (
    row.status === "active" &&
    row.lane === "waiting" &&
    loc.kind === "chat" &&
    loc.actorId !== actorId &&
    (!row.ownerId || loc.actorId === row.ownerId) &&
    row.mentions.every(
      (m) =>
        Date.parse(source.at) > Date.parse(m.at) &&
        sourceKey(m) !== sourceKey(source),
    )
  );
}

const ledgerPrefix = ACCOUNT_PREFERENCE_KEY_PREFIXES.commitments;
const ledgerChanged = "commitment-ledger-changed";

export function hasCommitmentLedgers() {
  return storedPreferenceKeys([ledgerPrefix]).length > 0;
}

export function clearCommitmentLedgers() {
  removePreferenceKeys([ledgerPrefix]);
  notifyPreferenceChange(ledgerChanged);
}

export function subscribeCommitmentLedgers(listener: () => void) {
  return subscribePreferenceChange(ledgerChanged, listener);
}

export function ledgerKey(
  accountId: string,
  tenantId: string,
  actorId: string,
) {
  return ledgerPrefix + JSON.stringify([accountId, tenantId, actorId]);
}

function validExcerpt(value: Excerpt) {
  const loc = value?.location;
  return (
    typeof value?.text === "string" &&
    typeof value.speaker === "string" &&
    typeof value.label === "string" &&
    typeof value.at === "string" &&
    Number.isFinite(Date.parse(value.at)) &&
    ((loc?.kind === "chat" &&
      [loc.roomId, loc.messageId, loc.actorId].every(
        (id) => typeof id === "string" && id.length > 0,
      )) ||
      (loc?.kind === "meeting" &&
        typeof loc.entryId === "string" &&
        typeof loc.versionId === "string" &&
        Number.isInteger(loc.seconds) &&
        Number.isInteger(loc.turn)))
  );
}

export function readLedger(key: string): Commitment[] {
  let raw: string | null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    throw new Error("Commitment storage unavailable");
  }
  let data: unknown;
  try {
    data = JSON.parse(raw ?? "[]");
  } catch {
    throw new Error("Invalid commitment records");
  }
  if (
    !Array.isArray(data) ||
    !data.every(
      (r: Commitment) =>
        r &&
        [r.id, r.action, r.owner, r.due].every((v) => typeof v === "string") &&
        ["review", "active", "done", "ignored"].includes(r.status) &&
        ["mine", "waiting"].includes(r.lane) &&
        typeof r.ambiguous === "boolean" &&
        (r.ownerId === undefined || typeof r.ownerId === "string") &&
        (r.taskId === undefined || typeof r.taskId === "string") &&
        (!r.evidence || validExcerpt(r.evidence)) &&
        Array.isArray(r.mentions) &&
        r.mentions.length &&
        r.mentions.every(
          (m) => validExcerpt(m) && typeof m.originalAction === "string",
        ),
    )
  )
    throw new Error("Invalid commitment records");
  return data;
}

export function reconcileLedger(
  base: Commitment[],
  current: Commitment[],
  desired: Commitment[],
): Commitment[] {
  const same = (a: Commitment, b: Commitment) =>
    JSON.stringify(a) === JSON.stringify(b);
  const baseById = new Map(base.map((row) => [row.id, row]));
  const desiredById = new Map(desired.map((row) => [row.id, row]));
  const merged: Commitment[] = [];
  const applied = new Set<string>();

  for (const row of current) {
    const baseRow = baseById.get(row.id);
    const desiredRow = desiredById.get(row.id);
    if (!baseRow) {
      merged.push(desiredRow ?? row);
      applied.add(row.id);
    } else if (!desiredRow) {
      applied.add(row.id);
    } else if (!same(desiredRow, baseRow)) {
      const extraMentions = row.mentions.filter(
        (mention) =>
          !desiredRow.mentions.some((existing) =>
            sameMention(existing, mention),
          ) &&
          (!desiredRow.evidence ||
            (Date.parse(mention.at) < Date.parse(desiredRow.evidence.at) &&
              sourceKey(mention) !== sourceKey(desiredRow.evidence))),
      );
      merged.push(
        extraMentions.length
          ? {
              ...desiredRow,
              mentions: [...desiredRow.mentions, ...extraMentions],
            }
          : desiredRow,
      );
      applied.add(row.id);
    } else {
      merged.push(row);
      applied.add(row.id);
    }
  }

  const added: Commitment[] = [];
  for (const desiredRow of desired) {
    if (applied.has(desiredRow.id)) continue;
    const baseRow = baseById.get(desiredRow.id);
    if (!baseRow) added.push(desiredRow);
    else if (!same(desiredRow, baseRow)) merged.unshift(desiredRow);
  }
  return added.length ? collect(merged, [...added].reverse()) : merged;
}

export function saveLedger(
  key: string,
  previous: Commitment[],
  next: Commitment[],
) {
  if (JSON.stringify(readLedger(key)) !== JSON.stringify(previous))
    throw new Error("Commitments changed in another window");
  try {
    if (next.length) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
  } catch {
    throw new Error("Commitment storage unavailable");
  }
  notifyPreferenceChange(ledgerChanged);
}
