import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { messageLink } from "../message-link";
import { readRoomComposerDraft, writeRoomComposerDraft } from "../room-drafts";
import { roomChatPath } from "../room-routes";
import {
  createSourceJumpState,
  type SourceJumpNavigationState,
} from "../source-jump";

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
const pendingByScopeKey = new Map<string, PendingVerificationFollowUp>();
const listenersByScopeKey = new Map<string, Set<Listener>>();

function normalizeScope(
  input: VerificationFollowUpScope | null | undefined,
): VerificationFollowUpScope | null {
  if (!input) return null;
  const accountId = input.accountId.trim();
  const tenantId = input.tenantId.trim();
  const roomId = input.roomId.trim();
  if (!tenantId || !roomId) return null;
  return { accountId, roomId, tenantId };
}

export function verificationFollowUpScopeKey(
  scope: VerificationFollowUpScope,
): string {
  return JSON.stringify([scope.accountId, scope.tenantId, scope.roomId]);
}

function truncateFollowUpExcerpt(text: string): string {
  let out = "";
  let count = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (count >= MAX_FOLLOW_UP_EXCERPT_CODE_POINTS) {
      return `${out.trimEnd()}\u2026`;
    }
    out += ch;
    count += 1;
  }
  return out;
}

function normalizeFollowUpMessage(
  message: TeamHubMessage,
  tenantId: string,
  roomId: string,
): TeamHubMessage {
  const safeBody = truncateFollowUpExcerpt(
    typeof message.raw_message === "string" ? message.raw_message : "",
  );
  return {
    attachments: [],
    author: {
      display_name: message.author.display_name,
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
 * Stages a removable follow-up context chip in `RoomComposerDraft.contextMessages`
 * for the target room WITHOUT ever overwriting or clearing existing unsent draft
 * text, and WITHOUT triggering any send action.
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

  // Persist into the target room's RoomComposerDraft.contextMessages when an
  // accountId is known, strictly preserving body, mentions, documents, and
  // other draft fields untouched.
  if (scope.accountId) {
    const existingDraft = readRoomComposerDraft(scope);
    const existingContext = existingDraft.contextMessages ?? [];
    const deduped = existingContext.filter(
      (item) => item.id !== normalizedMessage.id,
    );
    writeRoomComposerDraft(scope, {
      ...existingDraft,
      contextMessages: [...deduped, normalizedMessage],
    });
  }

  const entry: PendingVerificationFollowUp = {
    createdAt: Date.now(),
    helperName: input.helperName,
    id: `${normalizedMessage.id}:${input.jumpNonce}`,
    jumpNonce: input.jumpNonce,
    message: normalizedMessage,
    scope,
  };
  const key = verificationFollowUpScopeKey(scope);
  pendingByScopeKey.set(key, entry);
  notifyScope(key);
  return entry;
}

export function getPendingVerificationFollowUp(
  scopeInput: VerificationFollowUpScope | null | undefined,
): PendingVerificationFollowUp | null {
  const scope = normalizeScope(scopeInput);
  if (!scope) return null;
  const exact = pendingByScopeKey.get(verificationFollowUpScopeKey(scope));
  if (exact) return exact;
  // When staged from a surface without cached accountId (e.g. Handoff Brief),
  // match the tenant+room fallback entry and clear it on consume.
  if (scope.accountId) {
    const fallbackKey = verificationFollowUpScopeKey({
      accountId: "",
      roomId: scope.roomId,
      tenantId: scope.tenantId,
    });
    return pendingByScopeKey.get(fallbackKey) ?? null;
  }
  return null;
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
  if (scope.accountId) {
    const fallbackKey = verificationFollowUpScopeKey({
      accountId: "",
      roomId: scope.roomId,
      tenantId: scope.tenantId,
    });
    const fallback = pendingByScopeKey.get(fallbackKey);
    if (fallback && fallback.id === entryId) {
      pendingByScopeKey.delete(fallbackKey);
      notifyScope(exactKey);
      notifyScope(fallbackKey);
      return fallback;
    }
  }
  return null;
}

export function subscribePendingVerificationFollowUp(
  scopeInput: VerificationFollowUpScope | null | undefined,
  listener: Listener,
): () => void {
  const scope = normalizeScope(scopeInput);
  if (!scope) return () => {};
  const keys = [verificationFollowUpScopeKey(scope)];
  if (scope.accountId) {
    keys.push(
      verificationFollowUpScopeKey({
        accountId: "",
        roomId: scope.roomId,
        tenantId: scope.tenantId,
      }),
    );
  }
  for (const key of keys) {
    let set = listenersByScopeKey.get(key);
    if (!set) {
      set = new Set();
      listenersByScopeKey.set(key, set);
    }
    set.add(listener);
  }
  return () => {
    for (const key of keys) {
      const set = listenersByScopeKey.get(key);
      set?.delete(listener);
      if (set && set.size === 0) {
        listenersByScopeKey.delete(key);
      }
    }
  };
}

export function clearVerificationFollowUpState(): void {
  const keys = [...listenersByScopeKey.keys()];
  pendingByScopeKey.clear();
  for (const key of keys) {
    notifyScope(key);
  }
}
