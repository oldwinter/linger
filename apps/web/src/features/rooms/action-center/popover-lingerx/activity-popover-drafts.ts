import { useCallback, useSyncExternalStore } from "react";

import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import type { TeamHubMessageDeliveryMode } from "@/features/teamhub/teamhub-types";

import { composerAttachmentStore } from "../../chat/composer-attachment-drafts";
import { releaseLocalImage } from "../../files/local-message-images";

export interface ActivityPopoverDraftTarget {
  readonly mode: "note" | "room";
  readonly roomId?: string;
}

export interface ActivityPopoverIdempotencyBinding {
  readonly fingerprint: string;
  readonly key: string;
}

export interface ActivityPopoverDraft {
  readonly deliveryMode: TeamHubMessageDeliveryMode;
  readonly idempotencyBinding?: ActivityPopoverIdempotencyBinding;
  readonly lockedTarget?: ActivityPopoverDraftTarget;
  readonly noteOnly: boolean;
  /**
   * Independent room lock captured when the user first drafts content for a
   * room destination. Never overwritten by toggling "Note only" on/off or
   * deleting individual attachments; only updated by explicit retarget
   * confirmation or when the entire draft becomes empty.
   */
  readonly originLockedRoomId?: string;
  readonly text: string;
  readonly version: number;
}

export interface PendingSuggestionNoteRetry {
  readonly body: string;
  readonly idempotencyKey: string;
  readonly sourceSuggestionKey: string;
  readonly workItemId: string;
}

const DEFAULT_DRAFT: ActivityPopoverDraft = {
  deliveryMode: "queue",
  idempotencyBinding: undefined,
  lockedTarget: undefined,
  noteOnly: false,
  originLockedRoomId: undefined,
  text: "",
  version: 0,
};

const RETIRED_INTENT_SENTINEL = "__retired__";

const drafts = new Map<string, ActivityPopoverDraft>();
const submittingKeys = new Set<string>();
const initializedAttachmentKeys = new Set<string>();
const attachmentRoomsByItem = new Map<string, Map<string, string>>();
const boundAttachmentIntentKeys = new Map<string, string>();
const promotedSuggestionWorkItems = new Map<string, string>();
const pendingSuggestionNotesByWorkItem = new Map<
  string,
  PendingSuggestionNoteRetry
>();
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

function sameIdempotencyBinding(
  left: ActivityPopoverIdempotencyBinding | undefined,
  right: ActivityPopoverIdempotencyBinding | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.fingerprint === right.fingerprint && left.key === right.key;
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
  if (store.idempotencyKey.current) {
    boundAttachmentIntentKeys.delete(store.idempotencyKey.current);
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

/**
 * Builds the canonical fingerprint of the normalized final request payload so
 * idempotency keys stay identical across whitespace-only changes or retries of
 * the exact same request, while always rotating whenever the trimmed body,
 * attachment set, target route/room, mode, or context message IDs change.
 */
export function buildActivityPopoverRequestFingerprint({
  attachmentIds,
  body,
  contextFingerprint,
  deliveryMode,
  mode,
  roomId,
}: {
  readonly attachmentIds?: readonly string[];
  readonly body: string;
  readonly contextFingerprint?: string;
  readonly deliveryMode?: TeamHubMessageDeliveryMode;
  readonly mode: "note" | "room" | "suggestion";
  readonly roomId?: string;
}): string {
  const sortedAttachments = attachmentIds ? [...attachmentIds].sort() : [];
  return JSON.stringify({
    attachments: sortedAttachments,
    body: body.trim(),
    context: contextFingerprint ?? "",
    deliveryMode: deliveryMode ?? "",
    mode,
    roomId: roomId ?? "",
  });
}

/**
 * Resolves a stable idempotency key bound strictly to `fingerprint`.
 * Reuses the stored key if and only if the normalized final request fingerprint
 * matches; rotates immediately whenever any normalized payload field changes,
 * decoupled from stale attachment staging intents.
 */
export function resolveActivityPopoverIdempotencyKey(
  itemKey: string,
  fingerprint: string,
  candidateAttachmentIntentKey?: string,
): string {
  const current = drafts.get(itemKey) ?? DEFAULT_DRAFT;
  if (current.idempotencyBinding?.fingerprint === fingerprint) {
    return current.idempotencyBinding.key;
  }

  let nextKey: string;
  if (candidateAttachmentIntentKey) {
    const existingBound = boundAttachmentIntentKeys.get(
      candidateAttachmentIntentKey,
    );
    if (!existingBound) {
      nextKey = candidateAttachmentIntentKey;
      boundAttachmentIntentKeys.set(candidateAttachmentIntentKey, fingerprint);
    } else {
      // Once an attachment staging intent has been sent under an earlier
      // fingerprint, retire it so edited payloads always receive a fresh key.
      boundAttachmentIntentKeys.set(
        candidateAttachmentIntentKey,
        RETIRED_INTENT_SENTINEL,
      );
      nextKey = createTeamHubIdempotencyKey();
    }
  } else {
    nextKey = createTeamHubIdempotencyKey();
  }

  drafts.set(itemKey, {
    ...current,
    idempotencyBinding: { fingerprint, key: nextKey },
  });
  emit();
  return nextKey;
}

export function getPromotedSuggestionWorkItem(
  suggestionKey: string,
): string | undefined {
  return promotedSuggestionWorkItems.get(suggestionKey);
}

export function setPromotedSuggestionWorkItem(
  suggestionKey: string,
  workItemId: string,
): void {
  promotedSuggestionWorkItems.set(suggestionKey, workItemId);
}

export function deletePromotedSuggestionWorkItem(suggestionKey: string): void {
  promotedSuggestionWorkItems.delete(suggestionKey);
}

/**
 * Stores a failed suggestion follow-up note independently per Work Item ID so
 * a late failure NEVER overwrites the Work Item's main composer draft or mode.
 */
export function setPendingSuggestionNoteRetry(
  entry: PendingSuggestionNoteRetry,
): void {
  pendingSuggestionNotesByWorkItem.set(entry.workItemId, entry);
  emit();
}

export function getPendingSuggestionNoteRetry(
  workItemId: string,
): PendingSuggestionNoteRetry | undefined {
  return pendingSuggestionNotesByWorkItem.get(workItemId);
}

/**
 * Clears a Work Item's pending suggestion follow-up note record and reclaims
 * the originating suggestion promotion map entry to prevent memory leaks.
 */
export function clearPendingSuggestionNoteRetry(
  workItemId: string,
): PendingSuggestionNoteRetry | undefined {
  const existing = pendingSuggestionNotesByWorkItem.get(workItemId);
  if (!existing) return undefined;
  pendingSuggestionNotesByWorkItem.delete(workItemId);
  promotedSuggestionWorkItems.delete(existing.sourceSuggestionKey);
  emit();
  return existing;
}

export function usePendingSuggestionNoteRetry(
  workItemId: string,
): PendingSuggestionNoteRetry | undefined {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  return pendingSuggestionNotesByWorkItem.get(workItemId);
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
  const hasOriginLockedRoomPatch = Object.prototype.hasOwnProperty.call(
    patch,
    "originLockedRoomId",
  );
  const hasIdempotencyBindingPatch = Object.prototype.hasOwnProperty.call(
    patch,
    "idempotencyBinding",
  );
  const nextText = patch.text ?? current.text;
  const nextNoteOnly = patch.noteOnly ?? current.noteOnly;
  const nextDeliveryMode = patch.deliveryMode ?? current.deliveryMode;
  const nextLockedTarget = hasLockedTargetPatch
    ? patch.lockedTarget
    : current.lockedTarget;
  const nextOriginLockedRoomId = hasOriginLockedRoomPatch
    ? patch.originLockedRoomId
    : current.originLockedRoomId;
  // Preserve `idempotencyBinding` across edits so whitespace-only changes keep
  // the exact same key; `resolveActivityPopoverIdempotencyKey` compares the
  // full normalized fingerprint at submit time and rotates automatically when
  // any meaningful payload field changes.
  const nextIdempotencyBinding = hasIdempotencyBindingPatch
    ? patch.idempotencyBinding
    : current.idempotencyBinding;

  const contentOrTargetChanged =
    nextText !== current.text ||
    nextNoteOnly !== current.noteOnly ||
    nextDeliveryMode !== current.deliveryMode ||
    !sameLockedTarget(nextLockedTarget, current.lockedTarget) ||
    nextOriginLockedRoomId !== current.originLockedRoomId;

  // No-op updates (e.g. clicking an already-selected mode button) must NEVER
  // bump `version` or emit redundant state updates.
  if (
    !contentOrTargetChanged &&
    sameIdempotencyBinding(nextIdempotencyBinding, current.idempotencyBinding)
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
    nextOriginLockedRoomId === undefined &&
    !hasAttachments
  ) {
    if (drafts.delete(itemKey)) {
      emit();
    }
    return;
  }

  drafts.set(itemKey, {
    deliveryMode: nextDeliveryMode,
    idempotencyBinding: nextIdempotencyBinding,
    lockedTarget: nextLockedTarget,
    noteOnly: nextNoteOnly,
    originLockedRoomId: nextOriginLockedRoomId,
    text: nextText,
    version: contentOrTargetChanged ? current.version + 1 : current.version,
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
  boundAttachmentIntentKeys.clear();
  promotedSuggestionWorkItems.clear();
  pendingSuggestionNotesByWorkItem.clear();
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
