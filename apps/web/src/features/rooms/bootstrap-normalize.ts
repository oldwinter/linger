import type {
  TeamHubRoomMemberPage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { isPlainRecord, safeString } from "@/lib/payload-records";

function normalizeActorRefRecord(
  raw: unknown,
  fallbackKind?: string,
  useIdFallbackForDisplayName = false,
): { changed: boolean; value: unknown } {
  if (!isPlainRecord(raw)) {
    return { changed: false, value: raw };
  }
  const displayNameValid = typeof raw.display_name === "string";
  const handleValid =
    raw.handle === undefined || typeof raw.handle === "string";
  const emailValid = raw.email === undefined || typeof raw.email === "string";
  const createdAtValid =
    raw.created_at === undefined || typeof raw.created_at === "string";
  const kindValid = fallbackKind === undefined || typeof raw.kind === "string";
  if (
    displayNameValid &&
    handleValid &&
    emailValid &&
    createdAtValid &&
    kindValid
  ) {
    return { changed: false, value: raw };
  }
  return {
    changed: true,
    value: {
      ...raw,
      ...(displayNameValid
        ? {}
        : {
            display_name: useIdFallbackForDisplayName
              ? safeString(raw.id)
              : safeString(raw.display_name),
          }),
      ...(handleValid ? {} : { handle: undefined }),
      ...(emailValid ? {} : { email: undefined }),
      ...(createdAtValid ? {} : { created_at: "" }),
      ...(kindValid ? {} : { kind: fallbackKind }),
    },
  };
}

function normalizeLatestMessage(raw: unknown): {
  changed: boolean;
  value: unknown;
} {
  if (raw === undefined) {
    return { changed: false, value: raw };
  }
  if (!isPlainRecord(raw)) {
    return { changed: true, value: undefined };
  }
  const createdAtValid = typeof raw.created_at === "string";
  const rawMessageValid =
    raw.raw_message === undefined || typeof raw.raw_message === "string";
  const contentValid =
    raw.content === undefined || typeof raw.content === "string";
  const previewValid =
    raw.preview === undefined || typeof raw.preview === "string";
  const senderNameValid =
    raw.sender_display_name === undefined ||
    typeof raw.sender_display_name === "string";
  const authorNonRecord =
    raw.author !== undefined && !isPlainRecord(raw.author);
  const authorResult = authorNonRecord
    ? { changed: true, value: undefined }
    : normalizeActorRefRecord(raw.author, undefined, true);
  if (
    createdAtValid &&
    rawMessageValid &&
    contentValid &&
    previewValid &&
    senderNameValid &&
    !authorResult.changed
  ) {
    return { changed: false, value: raw };
  }
  return {
    changed: true,
    value: {
      ...raw,
      ...(createdAtValid ? {} : { created_at: "" }),
      ...(rawMessageValid ? {} : { raw_message: "" }),
      ...(contentValid ? {} : { content: "" }),
      ...(previewValid ? {} : { preview: "" }),
      ...(senderNameValid ? {} : { sender_display_name: "" }),
      ...(authorResult.changed ? { author: authorResult.value } : {}),
    },
  };
}

function normalizeMemberPreview(raw: unknown): {
  changed: boolean;
  value: unknown;
} {
  if (raw === undefined) {
    return { changed: false, value: raw };
  }
  if (!Array.isArray(raw)) {
    return { changed: true, value: undefined };
  }
  let changed = false;
  const normalized: unknown[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) {
      changed = true;
      continue;
    }
    const actor = normalizeActorRefRecord(entry, undefined, true);
    if (actor.changed) changed = true;
    normalized.push(actor.value);
  }
  return changed
    ? { changed: true, value: normalized }
    : { changed: false, value: raw };
}

/**
 * Sanitizes Room list/detail labels, timestamps, and latest_message previews
 * at query ingest so malformed objects like `{ toString: null }` never throw
 * in `Date.parse(...)` or React rendering.
 */
export function normalizeRoomBootstrapRecord<
  T extends {
    readonly archived_at?: unknown;
    readonly created_at?: unknown;
    readonly direct_peer?: unknown;
    readonly id?: unknown;
    readonly latest_message?: unknown;
    readonly member_preview?: unknown;
    readonly name?: unknown;
    readonly pinned_at?: unknown;
    readonly updated_at?: unknown;
  },
>(room: T): T {
  const nameValid = typeof room.name === "string";
  const createdAtValid =
    room.created_at === undefined || typeof room.created_at === "string";
  const updatedAtValid =
    room.updated_at === undefined || typeof room.updated_at === "string";
  const archivedAtValid =
    room.archived_at === undefined || typeof room.archived_at === "string";
  const pinnedAtValid =
    room.pinned_at === undefined || typeof room.pinned_at === "string";
  const peerResult = normalizeActorRefRecord(room.direct_peer, undefined, true);
  const latestMessageResult = normalizeLatestMessage(room.latest_message);
  const memberPreviewResult = normalizeMemberPreview(room.member_preview);
  if (
    nameValid &&
    createdAtValid &&
    updatedAtValid &&
    archivedAtValid &&
    pinnedAtValid &&
    !peerResult.changed &&
    !latestMessageResult.changed &&
    !memberPreviewResult.changed
  ) {
    return room;
  }
  return {
    ...room,
    ...(nameValid ? {} : { name: safeString(room.id) }),
    ...(createdAtValid ? {} : { created_at: "" }),
    ...(updatedAtValid ? {} : { updated_at: "" }),
    ...(archivedAtValid ? {} : { archived_at: undefined }),
    ...(pinnedAtValid ? {} : { pinned_at: undefined }),
    ...(peerResult.changed ? { direct_peer: peerResult.value } : {}),
    ...(latestMessageResult.changed
      ? { latest_message: latestMessageResult.value }
      : {}),
    ...(memberPreviewResult.changed
      ? { member_preview: memberPreviewResult.value }
      : {}),
  };
}

/**
 * Sanitizes Tenant Agent records (runtime shape and actor display/string fields)
 * at query ingest so mention sorting and directory rendering never throw.
 */
export function normalizeTenantAgentRecord(
  agent: TeamHubTenantAgent,
): TeamHubTenantAgent {
  const runtimeValid = isPlainRecord(agent.runtime);
  const actorResult = normalizeActorRefRecord(agent.actor, "agent", false);
  const createdByResult = normalizeActorRefRecord(agent.created_by);
  const record = agent as unknown as Record<string, unknown>;
  const hasInvalidTopDisplayName =
    "display_name" in record &&
    record.display_name !== undefined &&
    typeof record.display_name !== "string";
  if (
    runtimeValid &&
    !actorResult.changed &&
    !createdByResult.changed &&
    !hasInvalidTopDisplayName
  ) {
    return agent;
  }
  return {
    ...agent,
    ...(runtimeValid ? {} : { runtime: { model: "" } }),
    ...(actorResult.changed
      ? { actor: actorResult.value as TeamHubTenantAgent["actor"] }
      : {}),
    ...(createdByResult.changed
      ? {
          created_by: createdByResult.value as TeamHubTenantAgent["created_by"],
        }
      : {}),
    ...(hasInvalidTopDisplayName
      ? { display_name: safeString(record.display_name) }
      : {}),
  };
}

/** Sanitizes Room Member actor display fields at query ingest. */
export function normalizeRoomMemberRecord(
  member: TeamHubRoomMemberPage["items"][number],
): TeamHubRoomMemberPage["items"][number] {
  const actorResult = normalizeActorRefRecord(member.actor);
  if (!actorResult.changed) return member;
  return {
    ...member,
    actor: actorResult.value as TeamHubRoomMemberPage["items"][number]["actor"],
  };
}
