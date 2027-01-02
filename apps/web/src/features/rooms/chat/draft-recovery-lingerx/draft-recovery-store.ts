import type { TeamHubMessageSkillReference } from "@/features/teamhub/teamhub-message-content";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

import {
  registerDraftRecoveryResetter,
  type RoomComposerDocumentContext,
  type RoomComposerDocumentReference,
  type RoomDraftScope,
} from "../../room-drafts";

export const DISCARDED_DRAFT_MIN_CHARS = 40;
export const DISCARDED_DRAFT_TTL_MS = 15_000;

export interface DiscardedDraftSnapshot {
  readonly body: string;
  readonly mentions: readonly TeamHubActorRef[];
  readonly mentionTokens?: Readonly<Record<string, string>>;
  readonly documentReferences: readonly RoomComposerDocumentReference[];
  readonly documentContexts: readonly RoomComposerDocumentContext[];
  readonly skillReferences: readonly TeamHubMessageSkillReference[];
  readonly discardedAt: number;
  readonly replacedBody?: string;
}

export type DiscardedDraftPayload = Omit<DiscardedDraftSnapshot, "discardedAt">;

const snapshotsByScope = new Map<string, DiscardedDraftSnapshot>();
const listenersByScope = new Map<string, Set<() => void>>();

export function draftRecoveryScopeKey(scope: RoomDraftScope): string {
  return JSON.stringify([
    scope.accountId,
    scope.tenantId,
    scope.roomId,
    scope.threadId ?? "",
    Boolean(scope.memoryOnly),
  ]);
}

export function shouldCaptureDiscardedDraft(
  body: string,
  documentContextsCount: number,
): boolean {
  return (
    body.trim().length >= DISCARDED_DRAFT_MIN_CHARS || documentContextsCount > 0
  );
}

function notifyScope(scopeKey: string): void {
  const listeners = listenersByScope.get(scopeKey);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function captureDiscardedDraft(
  scopeKey: string,
  payload: DiscardedDraftPayload,
): boolean {
  if (
    !shouldCaptureDiscardedDraft(payload.body, payload.documentContexts.length)
  ) {
    return false;
  }
  const hasMentionTokens =
    payload.mentionTokens && Object.keys(payload.mentionTokens).length > 0;
  snapshotsByScope.set(scopeKey, {
    body: payload.body,
    discardedAt: Date.now(),
    documentContexts: [...payload.documentContexts],
    documentReferences: [...payload.documentReferences],
    mentions: [...payload.mentions],
    ...(hasMentionTokens
      ? { mentionTokens: { ...payload.mentionTokens } }
      : {}),
    ...(payload.replacedBody !== undefined
      ? { replacedBody: payload.replacedBody }
      : {}),
    skillReferences: [...payload.skillReferences],
  });
  notifyScope(scopeKey);
  return true;
}

export function getDiscardedDraft(
  scopeKey: string,
): DiscardedDraftSnapshot | null {
  const snapshot = snapshotsByScope.get(scopeKey);
  if (!snapshot) return null;
  if (Date.now() - snapshot.discardedAt >= DISCARDED_DRAFT_TTL_MS) {
    snapshotsByScope.delete(scopeKey);
    return null;
  }
  return snapshot;
}

export function clearDiscardedDraft(scopeKey: string): void {
  if (!snapshotsByScope.delete(scopeKey)) return;
  notifyScope(scopeKey);
}

export function subscribeDiscardedDraft(
  scopeKey: string,
  listener: () => void,
): () => void {
  let listeners = listenersByScope.get(scopeKey);
  if (!listeners) {
    listeners = new Set();
    listenersByScope.set(scopeKey, listeners);
  }
  listeners.add(listener);
  return () => {
    const active = listenersByScope.get(scopeKey);
    if (!active) return;
    active.delete(listener);
    if (active.size === 0) {
      listenersByScope.delete(scopeKey);
    }
  };
}

export function clearAllDraftRecoverySnapshots(): void {
  if (snapshotsByScope.size === 0) return;
  const affectedScopes = [...snapshotsByScope.keys()];
  snapshotsByScope.clear();
  for (const scopeKey of affectedScopes) {
    notifyScope(scopeKey);
  }
}

registerDraftRecoveryResetter(clearAllDraftRecoverySnapshots);

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(clearAllDraftRecoverySnapshots);
}
