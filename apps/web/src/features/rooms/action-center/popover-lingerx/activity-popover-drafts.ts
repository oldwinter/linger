import { useCallback, useSyncExternalStore } from "react";

import type { TeamHubMessageDeliveryMode } from "@/features/teamhub/teamhub-types";

import { composerAttachmentStore } from "../../chat/composer-attachment-drafts";
import { releaseLocalImage } from "../../files/local-message-images";

export interface ActivityPopoverDraftTarget {
  readonly mode: "note" | "room";
  readonly roomId?: string;
}

export interface ActivityPopoverDraft {
  readonly deliveryMode: TeamHubMessageDeliveryMode;
  readonly lockedTarget?: ActivityPopoverDraftTarget;
  readonly noteOnly: boolean;
  readonly pendingIdempotencyKey?: string;
  readonly text: string;
  readonly version: number;
}

const DEFAULT_DRAFT: ActivityPopoverDraft = {
  deliveryMode: "queue",
  lockedTarget: undefined,
  noteOnly: false,
  pendingIdempotencyKey: undefined,
  text: "",
  version: 0,
};

const drafts = new Map<string, ActivityPopoverDraft>();
const submittingKeys = new Set<string>();
const initializedAttachmentKeys = new Set<string>();
const attachmentRoomsByItem = new Map<string, Map<string, string>>();
const migratedSuggestionRetryWorkItems = new Set<string>();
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

function sameLockedTarget(
  left: ActivityPopoverDraftTarget | undefined,
  right: ActivityPopoverDraftTarget | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.mode === right.mode && left.roomId === right.roomId;
}

function rawAttachmentKey(itemKey: string): string {
  return `activity-popover:${itemKey}`;
}

/**
 * Returns the attachment store key and marks it initialized. Call only when a
 * composer actually mounts or writes attachments; read-only lookups must NEVER
 * allocate empty keyed stores.
 */
export function activityPopoverAttachmentKey(itemKey: string): string {
  const key = rawAttachmentKey(itemKey);
  initializedAttachmentKeys.add(key);
  return key;
}

function getInitializedAttachmentStore(itemKey: string) {
  const key = rawAttachmentKey(itemKey);
  if (!initializedAttachmentKeys.has(key)) return null;
  return composerAttachmentStore(key);
}

function releaseAndClearAttachmentStore(itemKey: string): boolean {
  attachmentRoomsByItem.delete(itemKey);
  const store = getInitializedAttachmentStore(itemKey);
  if (!store) return false;

  for (const controller of store.controllers.current.values()) {
    controller.abort();
  }
  store.controllers.current.clear();

  const existing = store.attachments.current;
  const hadAttachments = existing.length > 0;
  for (const attachment of existing) {
    releaseLocalImage(attachment.file);
  }
  store.idempotencyKey.current = undefined;
  if (hadAttachments) {
    store.set([]);
  }
  return hadAttachments;
}

export function setActivityPopoverAttachmentRoom(
  itemKey: string,
  clientId: string,
  roomId: string,
): void {
  let rooms = attachmentRoomsByItem.get(itemKey);
  if (!rooms) {
    rooms = new Map();
    attachmentRoomsByItem.set(itemKey, rooms);
  }
  if (rooms.get(clientId) !== roomId) {
    rooms.set(clientId, roomId);
    emit();
  }
}

export function getActivityPopoverAttachmentRoom(
  itemKey: string,
  clientId: string,
): string | undefined {
  return attachmentRoomsByItem.get(itemKey)?.get(clientId);
}

export function deleteActivityPopoverAttachmentRoom(
  itemKey: string,
  clientId: string,
): void {
  const rooms = attachmentRoomsByItem.get(itemKey);
  if (!rooms) return;
  if (rooms.delete(clientId)) {
    if (rooms.size === 0) {
      attachmentRoomsByItem.delete(itemKey);
    }
    emit();
  }
}

export function markWorkItemMigratedNoteRetry(
  workItemId: string,
  active: boolean,
): void {
  const had = migratedSuggestionRetryWorkItems.has(workItemId);
  if (active && !had) {
    migratedSuggestionRetryWorkItems.add(workItemId);
    emit();
  } else if (!active && had) {
    migratedSuggestionRetryWorkItems.delete(workItemId);
    emit();
  }
}

export function useWorkItemMigratedNoteRetry(workItemId: string): boolean {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  return migratedSuggestionRetryWorkItems.has(workItemId);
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

/**
 * Stores a stable idempotency key for the current draft intent WITHOUT
 * incrementing `version`, so network/timeout retries reuse the exact same key
 * until the draft succeeds or the user edits the content/target.
 */
export function setActivityPopoverPendingIdempotencyKey(
  itemKey: string,
  idempotencyKey: string,
): void {
  const current = drafts.get(itemKey) ?? DEFAULT_DRAFT;
  if (current.pendingIdempotencyKey === idempotencyKey) return;
  drafts.set(itemKey, {
    ...current,
    pendingIdempotencyKey: idempotencyKey,
  });
  emit();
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
  const hasPendingKeyPatch = Object.prototype.hasOwnProperty.call(
    patch,
    "pendingIdempotencyKey",
  );
  const nextText = patch.text ?? current.text;
  const nextNoteOnly = patch.noteOnly ?? current.noteOnly;
  const nextDeliveryMode = patch.deliveryMode ?? current.deliveryMode;
  const nextLockedTarget = hasLockedTargetPatch
    ? patch.lockedTarget
    : current.lockedTarget;

  const contentOrTargetChanged =
    nextText !== current.text ||
    nextNoteOnly !== current.noteOnly ||
    nextDeliveryMode !== current.deliveryMode ||
    !sameLockedTarget(nextLockedTarget, current.lockedTarget);

  const nextPendingKey = hasPendingKeyPatch
    ? patch.pendingIdempotencyKey
    : contentOrTargetChanged
      ? undefined
      : current.pendingIdempotencyKey;

  // No-op updates (e.g. clicking an already-selected mode button) must NEVER
  // bump `version` or emit redundant state updates.
  if (
    !contentOrTargetChanged &&
    nextPendingKey === current.pendingIdempotencyKey
  ) {
    return;
  }

  const store = getInitializedAttachmentStore(itemKey);
  const hasAttachments = Boolean(store && store.attachments.current.length > 0);

  if (
    nextText === DEFAULT_DRAFT.text &&
    nextNoteOnly === DEFAULT_DRAFT.noteOnly &&
    nextDeliveryMode === DEFAULT_DRAFT.deliveryMode &&
    nextLockedTarget === undefined &&
    nextPendingKey === undefined &&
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
    pendingIdempotencyKey: nextPendingKey,
    text: nextText,
    version: contentOrTargetChanged ? current.version + 1 : current.version,
  });
  emit();
}

export function bumpActivityPopoverDraftVersion(itemKey: string): void {
  const current = drafts.get(itemKey) ?? DEFAULT_DRAFT;
  drafts.set(itemKey, {
    ...current,
    pendingIdempotencyKey: undefined,
    version: current.version + 1,
  });
  emit();
}

export function clearActivityPopoverDraft(itemKey: string): void {
  const hadDraft = drafts.delete(itemKey);
  const hadAttachments = releaseAndClearAttachmentStore(itemKey);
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
  const store = getInitializedAttachmentStore(itemKey);
  const currentAttachments = store?.attachments.current ?? [];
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
  const hadAttachments = releaseAndClearAttachmentStore(itemKey);
  if (hadDraft || hadAttachments) {
    emit();
  }
  return true;
}

export function hasUnsentActivityPopoverDraft(itemKey: string): boolean {
  const draft = drafts.get(itemKey);
  if (draft && draft.text.trim().length > 0) return true;
  const store = getInitializedAttachmentStore(itemKey);
  return Boolean(store && store.attachments.current.length > 0);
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
  migratedSuggestionRetryWorkItems.clear();
  for (const key of initializedAttachmentKeys) {
    const store = composerAttachmentStore(key);
    for (const controller of store.controllers.current.values()) {
      controller.abort();
    }
    store.controllers.current.clear();
    for (const attachment of store.attachments.current) {
      releaseLocalImage(attachment.file);
    }
    store.idempotencyKey.current = undefined;
    store.set([]);
  }
  initializedAttachmentKeys.clear();
  attachmentRoomsByItem.clear();
  emit();
}
