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

export type TrackingItemActionKind = "complete" | "reschedule";

export interface TrackingItemGuardState {
  readonly confirmedGone: boolean;
  readonly inFlightAction: TrackingItemActionKind | null;
  readonly rejectedRevisionFloor: number | null;
  readonly windowExhausted: boolean;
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

const DEFAULT_TRACKING_GUARD: TrackingItemGuardState = {
  confirmedGone: false,
  inFlightAction: null,
  rejectedRevisionFloor: null,
  windowExhausted: false,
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
const trackingItemGuards = new Map<string, TrackingItemGuardState>();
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

function trackingGuardKey(tenantId: string, trackingItemId: string): string {
  return `${tenantId}:${trackingItemId}`;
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

/**
 * Reclaims stale attachment-intent bindings and empty draft map entries when
 * attachments are removed (especially the final attachment), preventing global
 * store leaks while preserving non-empty text drafts and their room locks.
 */
export function pruneActivityPopoverDraftIfEmpty(
  itemKey: string,
  retiredIntentKey?: string,
): void {
  let changed = false;
  const store = getInitializedAttachmentStore(itemKey);
  const remainingAttachments = store?.attachments.current.length ?? 0;

  if (remainingAttachments === 0) {
    if (
      retiredIntentKey &&
      boundAttachmentIntentKeys.delete(retiredIntentKey)
    ) {
      changed = true;
    }
    if (attachmentRoomsByItem.delete(itemKey)) {
      changed = true;
    }
    const draft = drafts.get(itemKey);
    if (draft) {
      if (draft.text.trim().length === 0) {
        if (
          draft.noteOnly === DEFAULT_DRAFT.noteOnly &&
          draft.deliveryMode === DEFAULT_DRAFT.deliveryMode
        ) {
          if (drafts.delete(itemKey)) {
            changed = true;
          }
        } else if (
          draft.lockedTarget !== undefined ||
          draft.originLockedRoomId !== undefined ||
          draft.idempotencyBinding !== undefined ||
          draft.text !== ""
        ) {
          drafts.set(itemKey, {
            ...draft,
            idempotencyBinding: undefined,
            lockedTarget: undefined,
            originLockedRoomId: undefined,
            text: "",
            version: draft.version + 1,
          });
          changed = true;
        }
      }
    }
  }

  if (changed) {
    emit();
  }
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
 * Builds the canonical fingerprint of the FINAL outgoing normalized request
 * payload (actual kind, destination ID, final formatted body after any
 * `[#num]` / `@mention` prefixing, mention IDs, context_message_ids, sorted
 * attachment clientIds, and deliveryMode).
 */
export function buildActivityPopoverRequestFingerprint({
  attachmentIds,
  body,
  contextMessageIds,
  deliveryMode,
  kind,
  mentionIds,
  targetId,
}: {
  readonly attachmentIds?: readonly string[];
  readonly body: string;
  readonly contextMessageIds?: readonly string[];
  readonly deliveryMode?: TeamHubMessageDeliveryMode;
  readonly kind: "room_message" | "suggestion_comment" | "work_item_comment";
  readonly mentionIds?: readonly string[];
  readonly targetId: string;
}): string {
  const sortedAttachments = attachmentIds ? [...attachmentIds].sort() : [];
  const sortedContext = contextMessageIds ? [...contextMessageIds].sort() : [];
  const sortedMentions = mentionIds ? [...mentionIds].sort() : [];
  return JSON.stringify({
    attachments: sortedAttachments,
    body: body.trim(),
    context: sortedContext,
    deliveryMode: deliveryMode ?? "",
    kind,
    mentions: sortedMentions,
    targetId,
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

export function getTrackingItemGuardState(
  tenantId: string,
  trackingItemId: string,
): TrackingItemGuardState {
  return (
    trackingItemGuards.get(trackingGuardKey(tenantId, trackingItemId)) ??
    DEFAULT_TRACKING_GUARD
  );
}

/**
 * Acquires a cross-mount in-flight action lock for `(tenantId, trackingItemId)`.
 * Returns `false` if the item is already confirmed gone or another action for
 * the same item is already in flight across any mount, preventing concurrent
 * re-entry and duplicate `GET [20, 50]` / `POST /act` requests.
 */
export function beginTrackingItemAction(
  tenantId: string,
  trackingItemId: string,
  action: TrackingItemActionKind,
): boolean {
  const key = trackingGuardKey(tenantId, trackingItemId);
  const current = trackingItemGuards.get(key) ?? DEFAULT_TRACKING_GUARD;
  if (current.confirmedGone || current.inFlightAction !== null) {
    return false;
  }
  trackingItemGuards.set(key, {
    ...current,
    inFlightAction: action,
  });
  emit();
  return true;
}

/**
 * Releases the cross-mount in-flight action lock for `(tenantId, trackingItemId)`
 * while preserving `confirmedGone` and the monotonic `rejectedRevisionFloor`.
 */
export function endTrackingItemAction(
  tenantId: string,
  trackingItemId: string,
): void {
  const key = trackingGuardKey(tenantId, trackingItemId);
  const current = trackingItemGuards.get(key);
  if (!current || current.inFlightAction === null) return;
  if (
    !current.confirmedGone &&
    current.rejectedRevisionFloor === null &&
    !current.windowExhausted
  ) {
    trackingItemGuards.delete(key);
  } else {
    trackingItemGuards.set(key, {
      ...current,
      inFlightAction: null,
    });
  }
  emit();
}

/**
 * Persists a confirmed limit=50 window-exhaustion lock across 503/network
 * refetches, top-20 refreshes, and component unmounts so beyond-50 items never
 * re-enable Mark done / Move to tomorrow into GET [20, 50] retry loops.
 * Cleared ONLY when the server later returns a real valid revision for this
 * exact `(tenantId, trackingItemId)`.
 */
export function markTrackingItemWindowExhausted(
  tenantId: string,
  trackingItemId: string,
): void {
  const key = trackingGuardKey(tenantId, trackingItemId);
  const current = trackingItemGuards.get(key) ?? DEFAULT_TRACKING_GUARD;
  if (current.windowExhausted) return;
  trackingItemGuards.set(key, {
    ...current,
    windowExhausted: true,
  });
  emit();
}

/**
 * Clears `windowExhausted` ONLY once the server returns a real valid revision
 * strictly greater than `rejectedRevisionFloor` for `(tenantId, trackingItemId)`.
 * A stale or previously rejected revision (`<= rejectedRevisionFloor`) NEVER
 * unlocks `windowExhausted`. Never touches `confirmedGone` or the monotonic
 * `rejectedRevisionFloor`.
 */
export function clearTrackingItemWindowExhausted(
  tenantId: string,
  trackingItemId: string,
  authoritativeRevision: number,
): void {
  if (!Number.isFinite(authoritativeRevision) || authoritativeRevision < 1) {
    return;
  }
  const key = trackingGuardKey(tenantId, trackingItemId);
  const current = trackingItemGuards.get(key);
  if (!current || !current.windowExhausted) return;
  if (
    current.rejectedRevisionFloor !== null &&
    authoritativeRevision <= current.rejectedRevisionFloor
  ) {
    return;
  }
  if (
    !current.confirmedGone &&
    current.rejectedRevisionFloor === null &&
    current.inFlightAction === null
  ) {
    trackingItemGuards.delete(key);
  } else {
    trackingItemGuards.set(key, {
      ...current,
      windowExhausted: false,
    });
  }
  emit();
}

/**
 * Persists a confirmed-gone lock (404 or completed) across component unmounts
 * so switching away and returning cannot re-enable actions or attachments even
 * if the inbox cache fails to refresh.
 */
export function markTrackingItemConfirmedGone(
  tenantId: string,
  trackingItemId: string,
): void {
  const key = trackingGuardKey(tenantId, trackingItemId);
  const current = trackingItemGuards.get(key) ?? DEFAULT_TRACKING_GUARD;
  if (current.confirmedGone) return;
  trackingItemGuards.set(key, {
    ...current,
    confirmedGone: true,
  });
  emit();
}

/**
 * Persists a 409-rejected revision floor across unmounts so switching items
 * after a 409 + 503 refresh failure can never resend the rejected revision.
 */
export function recordTrackingItemRejectedRevision(
  tenantId: string,
  trackingItemId: string,
  rejectedRevision: number,
): void {
  const key = trackingGuardKey(tenantId, trackingItemId);
  const current = trackingItemGuards.get(key) ?? DEFAULT_TRACKING_GUARD;
  const nextFloor =
    current.rejectedRevisionFloor === null
      ? rejectedRevision
      : Math.max(current.rejectedRevisionFloor, rejectedRevision);
  if (current.rejectedRevisionFloor === nextFloor) return;
  trackingItemGuards.set(key, {
    ...current,
    rejectedRevisionFloor: nextFloor,
  });
  emit();
}

/**
 * Monotonically raises the stale-revision floor (`authoritativeRevision - 1`)
 * whenever a strictly newer authoritative revision is observed, NEVER deleting
 * or lowering `rejectedRevisionFloor` and NEVER unlocking `confirmedGone`.
 * Falling back to a stale cached page (e.g. an older limit=50 slice still
 * holding revision 5 after top-20 briefly showed revision 6) therefore can
 * never resend a previously rejected revision.
 */
export function advanceTrackingItemRevisionFloor(
  tenantId: string,
  trackingItemId: string,
  authoritativeRevision: number,
): void {
  if (!Number.isFinite(authoritativeRevision) || authoritativeRevision <= 1) {
    return;
  }
  const key = trackingGuardKey(tenantId, trackingItemId);
  const current = trackingItemGuards.get(key) ?? DEFAULT_TRACKING_GUARD;
  const impliedStaleFloor = authoritativeRevision - 1;
  const nextFloor =
    current.rejectedRevisionFloor === null
      ? impliedStaleFloor
      : Math.max(current.rejectedRevisionFloor, impliedStaleFloor);
  if (current.rejectedRevisionFloor === nextFloor) return;
  trackingItemGuards.set(key, {
    ...current,
    rejectedRevisionFloor: nextFloor,
  });
  emit();
}

export function useTrackingItemGuardState(
  tenantId: string,
  trackingItemId: string,
): TrackingItemGuardState {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  return getTrackingItemGuardState(tenantId, trackingItemId);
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
  // full normalized final payload fingerprint at submit time and rotates
  // automatically when any meaningful payload field changes.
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
  const existing = drafts.get(itemKey);
  const store = getInitializedAttachmentStore(itemKey);
  const hasAttachments = Boolean(store && store.attachments.current.length > 0);
  // Never re-allocate an empty zombie draft entry once text and attachments
  // have both been cleared/pruned.
  if (!existing && !hasAttachments) {
    return;
  }
  const current = existing ?? DEFAULT_DRAFT;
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

/** Test-only snapshot of global map sizes to assert zero memory leaks. */
export function getActivityPopoverStoreSizesForTest() {
  return {
    attachmentRooms: attachmentRoomsByItem.size,
    boundAttachmentIntents: boundAttachmentIntentKeys.size,
    drafts: drafts.size,
    pendingSuggestionNotes: pendingSuggestionNotesByWorkItem.size,
    promotedSuggestions: promotedSuggestionWorkItems.size,
    trackingGuards: trackingItemGuards.size,
  };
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
  trackingItemGuards.clear();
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
