import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { messageLink } from "../message-link";
import {
  readRoomComposerDraft,
  subscribeQueueAuth,
  writeRoomComposerDraft,
} from "../room-drafts";
import { roomChatPath } from "../room-routes";
import {
  createSourceJumpState,
  type SourceJumpNavigationState,
} from "../source-jump";
import { sanitizeVerificationText } from "./verification-rollup-sanitizer";

export interface VerificationFollowUpScope {
  readonly accountId: string;
  readonly tenantId: string;
  readonly roomId: string;
}

export interface PendingVerificationFollowUp {
  readonly id: string;
  readonly scope: VerificationFollowUpScope;
  readonly message: TeamHubMessage;
  readonly helperName: string;
  readonly jumpNonce: number;
  readonly createdAt: number;
}

export interface ReturnToSourceNavigation {
  readonly href: string;
  readonly state: SourceJumpNavigationState;
}

type Listener = () => void;

const MAX_FOLLOW_UP_EXCERPT_CODE_POINTS = 600;
const MAX_FOLLOW_UP_AUTHOR_CODE_POINTS = 64;
const pendingByScopeKey = new Map<string, PendingVerificationFollowUp>();
const stagedPersistedByScopeKey = new Map<
  string,
  {
    readonly scope: VerificationFollowUpScope;
    readonly messageIds: Set<string>;
  }
>();
const listenersByScopeKey = new Map<string, Set<Listener>>();

/**
 * Strict 3-tuple scope normalization: requires non-empty `accountId`,
 * `tenantId`, and `roomId` so empty-account fallback matching can NEVER leak
 * pending follow-ups across accounts.
 */
function normalizeScope(
  input: VerificationFollowUpScope | null | undefined,
): VerificationFollowUpScope | null {
  if (!input) return null;
  const accountId = input.accountId.trim();
  const tenantId = input.tenantId.trim();
  const roomId = input.roomId.trim();
  if (!accountId || !tenantId || !roomId) return null;
  return { accountId, roomId, tenantId };
}

export function verificationFollowUpScopeKey(
  scope: VerificationFollowUpScope,
): string {
  return JSON.stringify([scope.accountId, scope.tenantId, scope.roomId]);
}

function normalizeFollowUpMessage(
  message: TeamHubMessage,
  tenantId: string,
  roomId: string,
): TeamHubMessage {
  const safeBody = sanitizeVerificationText(
    typeof message.raw_message === "string" ? message.raw_message : "",
    { maxCodePoints: MAX_FOLLOW_UP_EXCERPT_CODE_POINTS },
  );
  const safeAuthorName =
    sanitizeVerificationText(message.author.display_name, {
      firstLineOnly: true,
      maxCodePoints: MAX_FOLLOW_UP_AUTHOR_CODE_POINTS,
    }) || (message.author.kind === "agent" ? "Agent" : "User");
  return {
    attachments: [],
    author: {
      display_name: safeAuthorName,
      id: message.author.id,
      kind: message.author.kind,
      tenant_id: tenantId,
    },
    created_at: message.created_at,
    id: message.id,
    message_kind:
      message.message_kind === "room_notice" ||
      message.message_kind === "agent_runtime"
        ? message.message_kind
        : "conversation",
    raw_message: safeBody,
    room_id: roomId,
    ...(typeof message.room_seq === "number"
      ? { room_seq: message.room_seq }
      : {}),
    segments: [{ content: safeBody, type: "text" }],
    tenant_id: tenantId,
  };
}

function notifyScope(scopeKey: string): void {
  const scoped = listenersByScopeKey.get(scopeKey);
  if (!scoped) return;
  for (const listener of scoped) listener();
}

/**
 * Builds the target room message route and monotonic source-jump state so
 * repeated clicks on the same evidence message always trigger a fresh
 * scroll/focus/highlight cycle.
 */
export function buildReturnToSourceNavigation(input: {
  readonly tenantId: string;
  readonly roomId: string;
  readonly messageId?: string;
}): ReturnToSourceNavigation {
  const basePath = roomChatPath(input.tenantId, input.roomId);
  const href = input.messageId
    ? messageLink(basePath, input.messageId)
    : basePath;
  return {
    href,
    state: createSourceJumpState(),
  };
}

/**
 * Stages a sanitized, removable follow-up context chip in
 * `RoomComposerDraft.contextMessages` for the exact `(accountId, tenantId, roomId)`
 * scope WITHOUT ever overwriting or clearing existing unsent draft text, and
 * WITHOUT triggering any send action.
 */
export function stageVerificationFollowUp(input: {
  readonly accountId: string;
  readonly tenantId: string;
  readonly roomId: string;
  readonly message: TeamHubMessage;
  readonly helperName: string;
  readonly jumpNonce: number;
}): PendingVerificationFollowUp | null {
  const scope = normalizeScope({
    accountId: input.accountId,
    roomId: input.roomId,
    tenantId: input.tenantId,
  });
  if (!scope || !input.message.id.trim()) return null;

  const normalizedMessage = normalizeFollowUpMessage(
    input.message,
    scope.tenantId,
    scope.roomId,
  );
  const safeHelperName =
    sanitizeVerificationText(input.helperName, {
      firstLineOnly: true,
      maxCodePoints: MAX_FOLLOW_UP_AUTHOR_CODE_POINTS,
    }) || normalizedMessage.author.display_name;

  // Persist sanitized message into target room's RoomComposerDraft.contextMessages,
  // strictly preserving body, mentions, documents, and other draft fields untouched.
  const existingDraft = readRoomComposerDraft(scope);
  const existingContext = existingDraft.contextMessages ?? [];
  const deduped = existingContext.filter(
    (item) => item.id !== normalizedMessage.id,
  );
  writeRoomComposerDraft(scope, {
    ...existingDraft,
    contextMessages: [...deduped, normalizedMessage],
  });

  const key = verificationFollowUpScopeKey(scope);
  const tracked = stagedPersistedByScopeKey.get(key);
  if (tracked) {
    tracked.messageIds.add(normalizedMessage.id);
  } else {
    stagedPersistedByScopeKey.set(key, {
      messageIds: new Set([normalizedMessage.id]),
      scope,
    });
  }

  const entry: PendingVerificationFollowUp = {
    createdAt: Date.now(),
    helperName: safeHelperName,
    id: `${normalizedMessage.id}:${input.jumpNonce}`,
    jumpNonce: input.jumpNonce,
    message: normalizedMessage,
    scope,
  };
  pendingByScopeKey.set(key, entry);
  notifyScope(key);
  return entry;
}

export function getPendingVerificationFollowUp(
  scopeInput: VerificationFollowUpScope | null | undefined,
): PendingVerificationFollowUp | null {
  const scope = normalizeScope(scopeInput);
  if (!scope) return null;
  return pendingByScopeKey.get(verificationFollowUpScopeKey(scope)) ?? null;
}

export function consumePendingVerificationFollowUp(
  scopeInput: VerificationFollowUpScope,
  entryId: string,
): PendingVerificationFollowUp | null {
  const scope = normalizeScope(scopeInput);
  if (!scope) return null;
  const exactKey = verificationFollowUpScopeKey(scope);
  const exact = pendingByScopeKey.get(exactKey);
  if (exact && exact.id === entryId) {
    pendingByScopeKey.delete(exactKey);
    notifyScope(exactKey);
    return exact;
  }
  return null;
}

export function subscribePendingVerificationFollowUp(
  scopeInput: VerificationFollowUpScope | null | undefined,
  listener: Listener,
): () => void {
  const scope = normalizeScope(scopeInput);
  if (!scope) return () => {};
  const key = verificationFollowUpScopeKey(scope);
  let set = listenersByScopeKey.get(key);
  if (!set) {
    set = new Set();
    listenersByScopeKey.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      listenersByScopeKey.delete(key);
    }
  };
}

/**
 * Clears BOTH in-memory pending follow-ups and any staged follow-up context
 * messages persisted in `RoomComposerDraft`. Subscribed to `subscribeQueueAuth`
 * so logout automatically wipes all staged follow-up state without modifying
 * `local-authenticated-state.ts`.
 */
export function clearVerificationFollowUpState(): void {
  for (const { messageIds, scope } of stagedPersistedByScopeKey.values()) {
    const existing = readRoomComposerDraft(scope);
    if (!existing.contextMessages?.length) continue;
    const remaining = existing.contextMessages.filter(
      (item) => !messageIds.has(item.id),
    );
    if (remaining.length !== existing.contextMessages.length) {
      writeRoomComposerDraft(scope, {
        ...existing,
        contextMessages: remaining,
      });
    }
  }
  stagedPersistedByScopeKey.clear();

  const keys = [...listenersByScopeKey.keys()];
  pendingByScopeKey.clear();
  for (const key of keys) {
    notifyScope(key);
  }
}

subscribeQueueAuth(clearVerificationFollowUpState);
