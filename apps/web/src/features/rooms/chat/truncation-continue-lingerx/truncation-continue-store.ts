import { useCallback, useSyncExternalStore } from "react";

import { isRunWorking } from "@/features/teamhub/run-status";
import { formatTeamHubMentionToken } from "@/features/teamhub/teamhub-message-content";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRoomMember,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import type { MessageComposition } from "../message-composer";
import { isMessageSupersededByRun } from "../reply-telemetry-lingerx/reply-telemetry-store";
import {
  directPeerCanCompose,
  type projectDirectPeerState,
} from "../room-composer-dock";
import { truncationContinueMessages } from "./truncation-continue.messages";

export interface TruncationPendingMessageLike {
  readonly status?: string;
}

export type TruncationContinueDisableReason =
  | "running"
  | "archived"
  | "readonly"
  | "agent_unavailable"
  | "author_left";

export interface MessageTruncationContinueState {
  readonly isLatestEligible: boolean;
  readonly disableReason?: TruncationContinueDisableReason;
  readonly isSending: boolean;
  readonly sendError?: string;
}

export interface RoomTruncationContinueInput {
  readonly room: TeamHubRoom;
  readonly messages: readonly TeamHubMessage[];
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly pendingMessages: readonly TruncationPendingMessageLike[];
  readonly directPeerState: ReturnType<typeof projectDirectPeerState>;
  readonly members: readonly TeamHubRoomMember[];
  readonly mentionOptions: readonly TeamHubActorRef[];
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly liveTruncatedMessageIdsKey: string;
  readonly sendMessage: (value: MessageComposition) => Promise<void>;
}

interface RoomTruncationContext {
  readonly room: TeamHubRoom;
  readonly eligibleMessageId?: string;
  readonly baseDisableReason?: TruncationContinueDisableReason;
  readonly mentionableAgentById: ReadonlyMap<string, TeamHubActorRef>;
  readonly memberAgentIds: ReadonlySet<string>;
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly sendMessage: (value: MessageComposition) => Promise<void>;
}

const DEFAULT_MESSAGE_STATE: MessageTruncationContinueState = Object.freeze({
  isLatestEligible: false,
  isSending: false,
});

const roomContextByRoomId = new Map<string, RoomTruncationContext>();
const inFlightMessageIdByRoomId = new Map<string, string>();
const latchedContinueMessageKeys = new Set<string>();
const errorByRoomMessageKey = new Map<string, string>();
const cachedSnapshotByRoomMessageKey = new Map<
  string,
  MessageTruncationContinueState
>();
const listenersByRoomId = new Map<string, Set<() => void>>();

function roomMessageKey(roomId: string, messageId: string): string {
  return `${roomId}\0${messageId}`;
}

function getServerSnapshot(): MessageTruncationContinueState {
  return DEFAULT_MESSAGE_STATE;
}

function subscribeRoom(roomId: string, listener: () => void): () => void {
  let set = listenersByRoomId.get(roomId);
  if (!set) {
    set = new Set();
    listenersByRoomId.set(roomId, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByRoomId.get(roomId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByRoomId.delete(roomId);
    }
  };
}

function notifyRoom(roomId: string): void {
  const listeners = listenersByRoomId.get(roomId);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

function isEligibleConversationMessage(message: TeamHubMessage): boolean {
  return (
    message.message_kind === "conversation" &&
    !message.card &&
    !message.continues
  );
}

/**
 * Returns a deterministic TeamHub `Idempotency-Key` (matching
 * `^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$`) per `(roomId, messageId)` so rapid
 * double-clicks or post-failure retries never duplicate the continuation
 * message on the outbox or TeamHub server.
 */
export function buildContinueIdempotencyKey(
  roomId: string,
  messageId: string,
): string {
  const safeRoom = roomId.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, 40);
  const safeMessage = messageId.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, 64);
  return `web:trunc-cont:${safeRoom}:${safeMessage}`.slice(0, 128);
}

function parseLiveTruncatedSet(key: string): ReadonlySet<string> {
  if (!key) return new Set();
  return new Set(key.split("\0").filter(Boolean));
}

function hasEffectiveMaxTokensTruncation(
  message: TeamHubMessage,
  liveTruncatedIds: ReadonlySet<string>,
): boolean {
  if (liveTruncatedIds.has(message.id)) {
    return true;
  }
  const persisted = message.reply_telemetry;
  if (persisted?.truncated_reason !== "max_tokens") {
    return false;
  }
  return !isMessageSupersededByRun(
    message.room_id,
    message.id,
    persisted.run_id,
    message.room_seq,
  );
}

/**
 * Determines the single latest uncontinued truncated assistant reply in a Room,
 * plus any room-level reason why continuation is currently disabled.
 *
 * Eligibility invariant:
 * - Only the latest truncated assistant conversation reply in the timeline can
 *   display an active Continue button (never multiple historical buttons).
 * - As soon as a newer non-continuing assistant conversation reply from that
 *   author lands in the Room, the button collapses to a gentle read-only mark.
 */
export function resolveRoomTruncationEligibility(
  input: Pick<
    RoomTruncationContinueInput,
    | "directPeerState"
    | "liveTruncatedMessageIdsKey"
    | "messages"
    | "pendingMessages"
    | "room"
    | "runStatuses"
  >,
): {
  readonly eligibleMessageId?: string;
  readonly baseDisableReason?: TruncationContinueDisableReason;
} {
  const {
    directPeerState,
    liveTruncatedMessageIdsKey,
    messages,
    pendingMessages,
    room,
    runStatuses,
  } = input;

  const liveTruncatedIds = parseLiveTruncatedSet(liveTruncatedMessageIdsKey);

  let latestTruncatedMessage: TeamHubMessage | undefined;
  let supersededByFollowUp = false;

  for (const message of messages) {
    if (!isEligibleConversationMessage(message)) continue;
    if (message.author.kind === "human") {
      // Any Human follow-up message after a truncated Assistant reply
      // immediately supersedes the Continue CTA.
      if (latestTruncatedMessage) {
        supersededByFollowUp = true;
      }
      continue;
    }
    if (message.author.kind === "agent") {
      if (hasEffectiveMaxTokensTruncation(message, liveTruncatedIds)) {
        latestTruncatedMessage = message;
        supersededByFollowUp = false;
      } else if (
        latestTruncatedMessage &&
        message.author.id === latestTruncatedMessage.author.id
      ) {
        supersededByFollowUp = true;
      }
    }
  }

  const eligibleMessageId =
    latestTruncatedMessage && !supersededByFollowUp
      ? latestTruncatedMessage.id
      : undefined;

  let baseDisableReason: TruncationContinueDisableReason | undefined;
  if (room.archived_at) {
    baseDisableReason = "archived";
  } else if (
    room.direct_peer_archived ||
    room.participation === "left" ||
    Boolean(room.channel)
  ) {
    baseDisableReason = "readonly";
  } else if (
    room.kind === "direct" &&
    (directPeerState.deleted || !directPeerCanCompose(directPeerState))
  ) {
    baseDisableReason = "agent_unavailable";
  } else if (
    runStatuses.some(isRunWorking) ||
    pendingMessages.some((item) => item.status !== "failed")
  ) {
    baseDisableReason = "running";
  }

  return {
    ...(eligibleMessageId !== undefined ? { eligibleMessageId } : {}),
    ...(baseDisableReason !== undefined ? { baseDisableReason } : {}),
  };
}

function sameMessageState(
  a: MessageTruncationContinueState | undefined,
  b: MessageTruncationContinueState,
): boolean {
  if (!a) return false;
  return (
    a.isLatestEligible === b.isLatestEligible &&
    a.disableReason === b.disableReason &&
    a.isSending === b.isSending &&
    a.sendError === b.sendError
  );
}

function computeMessageState(
  roomId: string,
  messageId: string,
  authorId: string,
): MessageTruncationContinueState {
  const ctx = roomContextByRoomId.get(roomId);
  if (!ctx) return DEFAULT_MESSAGE_STATE;

  const cacheKey = roomMessageKey(roomId, messageId);
  const isLatestEligible = ctx.eligibleMessageId === messageId;
  const isSending =
    inFlightMessageIdByRoomId.get(roomId) === messageId ||
    latchedContinueMessageKeys.has(cacheKey);
  const sendError = errorByRoomMessageKey.get(cacheKey);

  let disableReason: TruncationContinueDisableReason | undefined =
    ctx.baseDisableReason;
  if (
    !disableReason &&
    isLatestEligible &&
    ctx.room.kind !== "direct" &&
    !ctx.mentionableAgentById.has(authorId) &&
    !ctx.memberAgentIds.has(authorId)
  ) {
    disableReason = "author_left";
  }

  const next: MessageTruncationContinueState = {
    isLatestEligible,
    ...(disableReason !== undefined ? { disableReason } : {}),
    isSending,
    ...(sendError !== undefined ? { sendError } : {}),
  };

  const cached = cachedSnapshotByRoomMessageKey.get(cacheKey);
  if (cached && sameMessageState(cached, next)) {
    return cached;
  }
  cachedSnapshotByRoomMessageKey.set(cacheKey, next);
  return next;
}

function sameContextEffectiveState(
  prev: RoomTruncationContext | undefined,
  next: RoomTruncationContext,
): boolean {
  if (!prev) return false;
  if (
    prev.eligibleMessageId !== next.eligibleMessageId ||
    prev.baseDisableReason !== next.baseDisableReason ||
    prev.room.kind !== next.room.kind ||
    prev.mentionableAgentById.size !== next.mentionableAgentById.size ||
    prev.memberAgentIds.size !== next.memberAgentIds.size
  ) {
    return false;
  }
  for (const id of next.mentionableAgentById.keys()) {
    if (!prev.mentionableAgentById.has(id)) return false;
  }
  for (const id of next.memberAgentIds) {
    if (!prev.memberAgentIds.has(id)) return false;
  }
  return true;
}

export function syncRoomTruncationContinueContext(
  input: RoomTruncationContinueInput,
): void {
  const roomId = input.room.id;
  const { baseDisableReason, eligibleMessageId } =
    resolveRoomTruncationEligibility(input);

  const mentionableAgentById = new Map<string, TeamHubActorRef>();
  for (const actor of input.mentionOptions) {
    if (actor.kind === "agent") {
      mentionableAgentById.set(actor.id, actor);
    }
  }
  const memberAgentIds = new Set<string>();
  for (const member of input.members) {
    if (member.actor.kind === "agent") {
      memberAgentIds.add(member.actor.id);
    }
  }

  const prev = roomContextByRoomId.get(roomId);
  const next: RoomTruncationContext = {
    room: input.room,
    ...(eligibleMessageId !== undefined ? { eligibleMessageId } : {}),
    ...(baseDisableReason !== undefined ? { baseDisableReason } : {}),
    mentionableAgentById,
    memberAgentIds,
    actorDisplayNames: input.actorDisplayNames,
    sendMessage: input.sendMessage,
  };
  roomContextByRoomId.set(roomId, next);

  // Clear stale error and latch for a message that is no longer eligible.
  if (prev?.eligibleMessageId && prev.eligibleMessageId !== eligibleMessageId) {
    const staleKey = roomMessageKey(roomId, prev.eligibleMessageId);
    errorByRoomMessageKey.delete(staleKey);
    latchedContinueMessageKeys.delete(staleKey);
  }

  if (!sameContextEffectiveState(prev, next)) {
    notifyRoom(roomId);
  }
}

export function clearRoomTruncationContinueContext(roomId: string): void {
  const hadRoom = roomContextByRoomId.delete(roomId);
  const hadInFlight = inFlightMessageIdByRoomId.delete(roomId);
  const prefix = `${roomId}\0`;
  for (const key of latchedContinueMessageKeys) {
    if (key.startsWith(prefix)) {
      latchedContinueMessageKeys.delete(key);
    }
  }
  for (const key of errorByRoomMessageKey.keys()) {
    if (key.startsWith(prefix)) {
      errorByRoomMessageKey.delete(key);
    }
  }
  for (const key of cachedSnapshotByRoomMessageKey.keys()) {
    if (key.startsWith(prefix)) {
      cachedSnapshotByRoomMessageKey.delete(key);
    }
  }
  if (hadRoom || hadInFlight) {
    notifyRoom(roomId);
  }
}

export function purgeTruncationContinueState(roomId?: string): void {
  if (roomId) {
    clearRoomTruncationContinueContext(roomId);
    return;
  }
  const rooms = new Set<string>([
    ...roomContextByRoomId.keys(),
    ...inFlightMessageIdByRoomId.keys(),
    ...listenersByRoomId.keys(),
  ]);
  roomContextByRoomId.clear();
  inFlightMessageIdByRoomId.clear();
  latchedContinueMessageKeys.clear();
  errorByRoomMessageKey.clear();
  cachedSnapshotByRoomMessageKey.clear();
  for (const id of rooms) {
    notifyRoom(id);
  }
}

/**
 * Builds the continuation `MessageComposition` for either a Direct Room or a
 * Group Room (explicitly `@mention`ing the truncated Assistant in Group Rooms
 * so TeamHub wakes that exact Assistant, binding a deterministic
 * `messageIdempotencyKey` per truncated source message, and setting explicit
 * `contextMessages` so unrelated composer quotes are never inherited).
 */
export function buildContinueMessageComposition(
  ctx: Pick<
    RoomTruncationContext,
    "actorDisplayNames" | "mentionableAgentById" | "room"
  >,
  message: TeamHubMessage,
  promptText: string,
): MessageComposition {
  const messageIdempotencyKey = buildContinueIdempotencyKey(
    ctx.room.id,
    message.id,
  );
  if (ctx.room.kind === "direct") {
    return {
      body: promptText,
      contextMessages: [],
      files: [],
      mentions: [],
      messageIdempotencyKey,
    };
  }
  const mentionTarget = ctx.mentionableAgentById.get(message.author.id) ?? {
    ...message.author,
    display_name:
      ctx.actorDisplayNames[message.author.id] ?? message.author.display_name,
  };
  const token = formatTeamHubMentionToken(mentionTarget);
  return {
    body: `${token} ${promptText}`,
    contextMessages: [message],
    files: [],
    mentions: [mentionTarget],
    mentionTokens: { [mentionTarget.id]: token },
    messageIdempotencyKey,
  };
}

/**
 * Sends a continuation prompt through the Room's dedicated send path with
 * immediate per-message latching and a deterministic `messageIdempotencyKey`
 * so rapid double-clicks before Run SSE arrives never enqueue duplicates.
 */
export async function triggerContinueTruncatedReply(
  roomId: string,
  message: TeamHubMessage,
): Promise<boolean> {
  const key = roomMessageKey(roomId, message.id);
  if (
    inFlightMessageIdByRoomId.has(roomId) ||
    latchedContinueMessageKeys.has(key)
  ) {
    return false;
  }
  const ctx = roomContextByRoomId.get(roomId);
  if (!ctx || ctx.eligibleMessageId !== message.id) {
    return false;
  }
  const state = computeMessageState(roomId, message.id, message.author.id);
  if (!state.isLatestEligible || state.disableReason !== undefined) {
    return false;
  }

  inFlightMessageIdByRoomId.set(roomId, message.id);
  latchedContinueMessageKeys.add(key);
  errorByRoomMessageKey.delete(key);
  notifyRoom(roomId);

  try {
    const promptText = translate(truncationContinueMessages.continuePrompt);
    const composition = buildContinueMessageComposition(
      ctx,
      message,
      promptText,
    );
    await ctx.sendMessage(composition);
    return true;
  } catch (error) {
    latchedContinueMessageKeys.delete(key);
    const detail =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : translate(truncationContinueMessages.sendFailed);
    errorByRoomMessageKey.set(key, detail);
    return false;
  } finally {
    if (inFlightMessageIdByRoomId.get(roomId) === message.id) {
      inFlightMessageIdByRoomId.delete(roomId);
    }
    notifyRoom(roomId);
  }
}

export function useMessageTruncationContinueState(
  roomId: string,
  messageId: string,
  authorId: string,
): MessageTruncationContinueState {
  const subscribe = useCallback(
    (listener: () => void) => subscribeRoom(roomId, listener),
    [roomId],
  );
  const getSnapshot = useCallback(
    () => computeMessageState(roomId, messageId, authorId),
    [authorId, messageId, roomId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
