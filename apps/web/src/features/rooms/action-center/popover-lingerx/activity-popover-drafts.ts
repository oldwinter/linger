import { useCallback, useSyncExternalStore } from "react";

import type { TeamHubMessageDeliveryMode } from "@/features/teamhub/teamhub-types";

import { composerAttachmentStore } from "../../chat/composer-attachment-drafts";

export interface ActivityPopoverDraftTarget {
  readonly mode: "note" | "room";
  readonly roomId?: string;
}

export interface ActivityPopoverDraft {
  readonly deliveryMode: TeamHubMessageDeliveryMode;
  readonly lockedTarget?: ActivityPopoverDraftTarget;
  readonly noteOnly: boolean;
  readonly text: string;
  readonly version: number;
}

const DEFAULT_DRAFT: ActivityPopoverDraft = {
  deliveryMode: "queue",
  lockedTarget: undefined,
  noteOnly: false,
  text: "",
  version: 0,
};

const drafts = new Map<string, ActivityPopoverDraft>();
const submittingKeys = new Set<string>();
const trackedAttachmentKeys = new Set<string>();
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
  const key = `activity-popover:${itemKey}`;
  trackedAttachmentKeys.add(key);
  return key;
}

export function getActivityPopoverDraft(itemKey: string): ActivityPopoverDraft {
  return drafts.get(itemKey) ?? DEFAULT_DRAFT;
}

export function isActivityPopoverSubmitting(itemKey: string): boolean {
  return submittingKeys.has(itemKey);
}

/**
 * Acquires a cross-mount submission lock for `itemKey`. Returns `false` if a
 * submission for this item is already in flight, preventing duplicate submits
 * across unmount/remount item switches.
 */
export function beginActivityPopoverSubmit(itemKey: string): boolean {
  if (submittingKeys.has(itemKey)) return false;
  submittingKeys.add(itemKey);
  emit();
  return true;
}

export function endActivityPopoverSubmit(itemKey: string): void {
  if (submittingKeys.delete(itemKey)) {
    emit();
  }
}

export function setActivityPopoverDraft(
  itemKey: string,
  patch: Partial<Omit<ActivityPopoverDraft, "version">>,
): void {
  const current = drafts.get(itemKey) ?? DEFAULT_DRAFT;
  const hasLockedTargetPatch = Object.prototype.hasOwnProperty.call(
    patch,
    "lockedTarget",
  );
  const nextText = patch.text ?? current.text;
  const nextNoteOnly = patch.noteOnly ?? current.noteOnly;
  const nextDeliveryMode = patch.deliveryMode ?? current.deliveryMode;
  const nextLockedTarget = hasLockedTargetPatch
    ? patch.lockedTarget
    : current.lockedTarget;

  const attachmentStore = composerAttachmentStore(
    activityPopoverAttachmentKey(itemKey),
  );
  const hasAttachments = attachmentStore.attachments.current.length > 0;

  if (
    nextText === DEFAULT_DRAFT.text &&
    nextNoteOnly === DEFAULT_DRAFT.noteOnly &&
    nextDeliveryMode === DEFAULT_DRAFT.deliveryMode &&
    nextLockedTarget === undefined &&
    !hasAttachments
  ) {
    if (drafts.delete(itemKey)) {
      emit();
    }
    return;
  }

  drafts.set(itemKey, {
    deliveryMode: nextDeliveryMode,
    lockedTarget: nextLockedTarget,
    noteOnly: nextNoteOnly,
    text: nextText,
    version: current.version + 1,
  });
  emit();
}

export function bumpActivityPopoverDraftVersion(itemKey: string): void {
  const current = drafts.get(itemKey) ?? DEFAULT_DRAFT;
  drafts.set(itemKey, {
    ...current,
    version: current.version + 1,
  });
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

/**
 * Clears the draft only when neither its version nor its staged attachments
 * changed after the submission started, so a late-resolving request never
 * wipes a newer draft typed after switching back to this item.
 */
export function clearActivityPopoverDraftIfUnchanged(
  itemKey: string,
  expectedVersion: number,
  submittedAttachmentIds?: ReadonlySet<string>,
): boolean {
  const current = drafts.get(itemKey) ?? DEFAULT_DRAFT;
  if (current.version !== expectedVersion) {
    return false;
  }
  const attachmentStore = composerAttachmentStore(
    activityPopoverAttachmentKey(itemKey),
  );
  const currentAttachments = attachmentStore.attachments.current;
  if (submittedAttachmentIds) {
    const hasNewerAttachment = currentAttachments.some(
      (file) => !submittedAttachmentIds.has(file.clientId),
    );
    if (hasNewerAttachment) {
      return false;
    }
  } else if (currentAttachments.length > 0) {
    return false;
  }

  const hadDraft = drafts.delete(itemKey);
  const hadAttachments = currentAttachments.length > 0;
  if (hadAttachments) {
    attachmentStore.idempotencyKey.current = undefined;
    attachmentStore.set([]);
  }
  if (hadDraft || hadAttachments) {
    emit();
  }
  return true;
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
  const submitting = isActivityPopoverSubmitting(itemKey);
  const update = useCallback(
    (patch: Partial<Omit<ActivityPopoverDraft, "version">>) => {
      setActivityPopoverDraft(itemKey, patch);
    },
    [itemKey],
  );
  const clear = useCallback(() => {
    clearActivityPopoverDraft(itemKey);
  }, [itemKey]);

  return { clear, draft, submitting, update };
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
  submittingKeys.clear();
  for (const key of trackedAttachmentKeys) {
    const store = composerAttachmentStore(key);
    store.idempotencyKey.current = undefined;
    store.set([]);
  }
  trackedAttachmentKeys.clear();
  emit();
}
