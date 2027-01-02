import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { TeamHubMessageSkillReference } from "@/features/teamhub/teamhub-message-content";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import {
  flushPendingRoomDrafts,
  readRoomComposerDraftMeta,
  registerDraftRecoveryResetter,
  roomDraftStorageFailure,
  subscribeRoomComposerDrafts,
  type RoomComposerDocumentContext,
  type RoomComposerDocumentReference,
  type RoomDraftScope,
} from "../../room-drafts";
import type { MessageComposerDraft } from "../message-composer-types";
import {
  captureDiscardedDraft,
  clearDiscardedDraft,
  DISCARDED_DRAFT_TTL_MS,
  draftRecoveryScopeKey,
  getDiscardedDraft,
  subscribeDiscardedDraft,
  type DiscardedDraftPayload,
} from "./draft-recovery-store";
import type { DraftRecoveryNoticeKind } from "./draft-recovery-strip";

interface DraftRecoveryTarget {
  readonly selectedDocumentsRef: {
    current: RoomComposerDocumentReference[];
  };
  readonly selectedMentionsRef: { current: TeamHubActorRef[] };
  readonly selectedMentionTokensRef: { current: Record<string, string> };
  readonly selectedSkillsRef: { current: TeamHubMessageSkillReference[] };
  readonly setDocumentContexts: (
    contexts: RoomComposerDocumentContext[],
  ) => void;
  readonly pendingCaretRef: { current: number | null };
  readonly updateBody: (
    body: string,
    contexts?: RoomComposerDocumentContext[],
  ) => void;
  readonly textareaRef: { current: HTMLTextAreaElement | null };
}

const RESTORED_DRAFT_MIN_CHARS = 80;
const RESTORED_DRAFT_MIN_AGE_MS = 10_000;

export function useComposerDraftRecovery(
  scope: RoomDraftScope | undefined,
  initialValue: string,
  onChange: ((draft: MessageComposerDraft) => void) | undefined,
) {
  const fallback = useId();
  const key = scope ? draftRecoveryScopeKey(scope) : `ephemeral:${fallback}`;
  const ephemeral = !scope;
  const storageFailure = useSyncExternalStore(
    subscribeRoomComposerDrafts,
    () => (scope && !scope.memoryOnly ? roomDraftStorageFailure(scope) : null),
  );
  const [dismissedQuotaKey, setDismissedQuotaKey] = useState<string | null>(
    null,
  );
  if (dismissedQuotaKey !== null && storageFailure !== "quota_exceeded") {
    setDismissedQuotaKey(null);
  }
  const quotaDismissed = dismissedQuotaKey === key;
  const [restored, setRestored] = useState(() => {
    if (!scope || initialValue.trim().length < RESTORED_DRAFT_MIN_CHARS)
      return false;
    const { savedAt } = readRoomComposerDraftMeta(scope);
    return (
      savedAt !== undefined && Date.now() - savedAt >= RESTORED_DRAFT_MIN_AGE_MS
    );
  });
  const subscribe = useCallback(
    (listener: () => void) => subscribeDiscardedDraft(key, listener),
    [key],
  );
  const discarded = useSyncExternalStore(subscribe, () =>
    getDiscardedDraft(key),
  );
  useEffect(() => {
    if (!discarded) return;
    const remaining =
      DISCARDED_DRAFT_TTL_MS - (Date.now() - discarded.discardedAt);
    const timer = window.setTimeout(
      () => clearDiscardedDraft(key),
      Math.max(0, remaining),
    );
    return () => window.clearTimeout(timer);
  }, [discarded, key]);

  const dirty = useRef<{ key: string; draft: MessageComposerDraft } | null>(
    null,
  );
  const flush = useEffectEvent(() => {
    const latest = dirty.current;
    dirty.current = null;
    if (latest?.key === key) onChange?.(latest.draft);
    flushPendingRoomDrafts();
  });
  useEffect(() => {
    if (ephemeral) return () => clearDiscardedDraft(key);
    const reset = () => {
      dirty.current = null;
    };
    const unregister = registerDraftRecoveryResetter(reset);
    const onHide = () => flush();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unregister();
      reset();
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ephemeral, key]);

  function noticeFor(body: string): DraftRecoveryNoticeKind | null {
    const hasText = Boolean(body.trim());
    if (
      !scope?.memoryOnly &&
      storageFailure === "quota_exceeded" &&
      hasText &&
      !quotaDismissed
    )
      return "memory_only";
    if (discarded && (!hasText || body === discarded.replacedBody))
      return "discarded";
    return restored && hasText ? "restored" : null;
  }

  function onUserTypedNonEmpty() {
    clearDiscardedDraft(key);
    setRestored(false);
  }

  function restoreDiscardedDraft(draft: DraftRecoveryTarget) {
    const snapshot = getDiscardedDraft(key);
    if (!snapshot) return;
    clearDiscardedDraft(key);
    draft.selectedMentionsRef.current = [...snapshot.mentions];
    draft.selectedMentionTokensRef.current = { ...snapshot.mentionTokens };
    draft.selectedDocumentsRef.current = [...snapshot.documentReferences];
    draft.selectedSkillsRef.current = [...snapshot.skillReferences];
    const contexts = [...snapshot.documentContexts];
    draft.setDocumentContexts(contexts);
    draft.pendingCaretRef.current = snapshot.body.length;
    draft.updateBody(snapshot.body, contexts);
    const textarea = draft.textareaRef.current;
    textarea?.focus();
    textarea?.setSelectionRange(snapshot.body.length, snapshot.body.length);
  }

  return {
    noticeFor,
    onUserTypedNonEmpty,
    restoreDiscardedDraft,
    onCaptureDiscardedDraft(payload: DiscardedDraftPayload) {
      setRestored(false);
      captureDiscardedDraft(key, payload);
    },
    onDraftStateChange(draft: MessageComposerDraft) {
      dirty.current = { key, draft };
      onChange?.(draft);
    },
    onDidSend() {
      dirty.current = null;
      onUserTypedNonEmpty();
    },
    dismiss(notice: DraftRecoveryNoticeKind | null) {
      if (notice === "memory_only") setDismissedQuotaKey(key);
      if (notice === "discarded") clearDiscardedDraft(key);
      if (notice === "restored") setRestored(false);
    },
  };
}
