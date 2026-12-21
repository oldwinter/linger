import { useCallback, useSyncExternalStore } from "react";

import type { TeamHubMessageDeliveryMode } from "@/features/teamhub/teamhub-types";

import { composerAttachmentStore } from "../../chat/composer-attachment-drafts";

export interface ActivityPopoverDraft {
  readonly deliveryMode: TeamHubMessageDeliveryMode;
  readonly noteOnly: boolean;
  readonly text: string;
}

const DEFAULT_DRAFT: ActivityPopoverDraft = {
  deliveryMode: "queue",
  noteOnly: false,
  text: "",
};

const drafts = new Map<string, ActivityPopoverDraft>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;

function emit() {
  snapshotVersion += 1;
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getVersion(): number {
  return snapshotVersion;
}

export function activityPopoverAttachmentKey(itemKey: string): string {
  return `activity-popover:${itemKey}`;
}

export function getActivityPopoverDraft(itemKey: string): ActivityPopoverDraft {
  return drafts.get(itemKey) ?? DEFAULT_DRAFT;
}

export function setActivityPopoverDraft(
  itemKey: string,
  patch: Partial<ActivityPopoverDraft>,
): void {
  const current = drafts.get(itemKey) ?? DEFAULT_DRAFT;
  const next: ActivityPopoverDraft = {
    deliveryMode: patch.deliveryMode ?? current.deliveryMode,
    noteOnly: patch.noteOnly ?? current.noteOnly,
    text: patch.text ?? current.text,
  };
  if (
    next.text === DEFAULT_DRAFT.text &&
    next.noteOnly === DEFAULT_DRAFT.noteOnly &&
    next.deliveryMode === DEFAULT_DRAFT.deliveryMode
  ) {
    if (drafts.delete(itemKey)) {
      emit();
    }
    return;
  }
  drafts.set(itemKey, next);
  emit();
}

export function clearActivityPopoverDraft(itemKey: string): void {
  const hadDraft = drafts.delete(itemKey);
  const attachmentStore = composerAttachmentStore(
    activityPopoverAttachmentKey(itemKey),
  );
  const hadAttachments = attachmentStore.attachments.current.length > 0;
  if (hadAttachments) {
    attachmentStore.idempotencyKey.current = undefined;
    attachmentStore.set([]);
  }
  if (hadDraft || hadAttachments) {
    emit();
  }
}

export function hasUnsentActivityPopoverDraft(itemKey: string): boolean {
  const draft = drafts.get(itemKey);
  if (draft && draft.text.trim().length > 0) return true;
  const attachmentStore = composerAttachmentStore(
    activityPopoverAttachmentKey(itemKey),
  );
  return attachmentStore.attachments.current.length > 0;
}

export function useActivityPopoverDraft(itemKey: string) {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  const draft = getActivityPopoverDraft(itemKey);
  const update = useCallback(
    (patch: Partial<ActivityPopoverDraft>) => {
      setActivityPopoverDraft(itemKey, patch);
    },
    [itemKey],
  );
  const clear = useCallback(() => {
    clearActivityPopoverDraft(itemKey);
  }, [itemKey]);

  return { clear, draft, update };
}

export function useActivityPopoverDraftLookup(): (itemKey: string) => boolean {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  return useCallback(
    (itemKey: string) => hasUnsentActivityPopoverDraft(itemKey),
    [],
  );
}

export function resetActivityPopoverDraftsForTest(): void {
  drafts.clear();
  emit();
}
