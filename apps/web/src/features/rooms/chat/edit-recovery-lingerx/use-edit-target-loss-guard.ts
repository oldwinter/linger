import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

import {
  type EditRecoveryLossReason,
  type EditRecoveryScope,
  type EditRecoveryScopeInput,
  type EditRecoveryTargetKind,
  editRecoveryScopeKey,
  getEditRecoveryEpoch,
  normalizeEditRecoveryScope,
  recordRecoveredEditDraft,
} from "./edit-target-recovery-store";

interface ActiveEditSession {
  readonly scope: EditRecoveryScope;
  readonly scopeKey: string;
  readonly targetId: string;
  readonly targetKind: EditRecoveryTargetKind;
  readonly originalText: string;
  readonly editedText: string;
  readonly epoch: number;
}

export interface UseEditTargetLossGuardOptions {
  /** Origin 4-tuple scope for the currently active inline edit. */
  readonly scope: EditRecoveryScopeInput | null | undefined;
  /** Whether inline editing is currently active. */
  readonly isEditing: boolean;
  /** Stable identifier of the edited target (null when not editing). */
  readonly targetId: string | null;
  /** Target category for recovery banner copy. */
  readonly targetKind: EditRecoveryTargetKind;
  /** Whether the edited target still exists and remains editable. */
  readonly targetAvailable: boolean;
  /** Original baseline text before inline edits began. */
  readonly originalText: string;
  /** Live edited text currently in the inline editor. */
  readonly editedText: string;
  /** Whether the current room permits composing (downgrade exits & recovers). */
  readonly canCompose: boolean;
  /** Immediately exits inline editing when target loss or read-only fires. */
  readonly onForceExitEdit: () => void;
  /** Optional cleanup for the origin scope when navigating away mid-edit. */
  readonly onExitOriginScope?: (originScope: EditRecoveryScope) => void;
}

export interface UseEditTargetLossGuardResult {
  /**
   * Call immediately before an intentional save, cancel, send, discard,
   * preview toggle, or local item deletion so the resulting exit does not
   * trigger target-loss recovery.
   */
  readonly markIntentionalExit: () => void;
  /** Clears an intentional-exit flag (for example, if a submit fails). */
  readonly clearIntentionalExit: () => void;
}

/**
 * Monitors an active inline edit session across all 3 target-loss scenarios:
 * 1. Target item/card removed, sent, expired, or resolved externally;
 * 2. Cross-room / cross-thread / cross-tenant / cross-account navigation
 *    (strictly stores under the origin 4-tuple and never bleeds into the new scope);
 * 3. Current room permission downgrade to read-only (`canCompose === false`).
 *
 * Safe under React `<StrictMode>` double-mount/cleanup/remount cycles and
 * logout cleanup via the recovery epoch guard.
 */
export function useEditTargetLossGuard({
  canCompose,
  editedText,
  isEditing,
  onExitOriginScope,
  onForceExitEdit,
  originalText,
  scope: scopeInput,
  targetAvailable,
  targetId,
  targetKind,
}: UseEditTargetLossGuardOptions): UseEditTargetLossGuardResult {
  const normalizedScope = normalizeEditRecoveryScope(scopeInput);
  const currentScopeKey = normalizedScope
    ? editRecoveryScopeKey(normalizedScope)
    : null;

  const activeSessionRef = useRef<ActiveEditSession | null>(null);
  const intentionalExitRef = useRef(false);
  const mountedRef = useRef(false);
  const onForceExitEditRef = useRef(onForceExitEdit);
  const onExitOriginScopeRef = useRef(onExitOriginScope);

  useLayoutEffect(() => {
    onForceExitEditRef.current = onForceExitEdit;
    onExitOriginScopeRef.current = onExitOriginScope;
  }, [onExitOriginScope, onForceExitEdit]);

  const markIntentionalExit = useCallback(() => {
    intentionalExitRef.current = true;
    activeSessionRef.current = null;
  }, []);

  const clearIntentionalExit = useCallback(() => {
    intentionalExitRef.current = false;
  }, []);

  useLayoutEffect(() => {
    const previous = activeSessionRef.current;

    const flushLoss = (
      lost: ActiveEditSession,
      reason: EditRecoveryLossReason,
      exitMode: "current" | "origin" | "none",
    ) => {
      activeSessionRef.current = null;
      if (exitMode === "current") {
        onForceExitEditRef.current();
      } else if (exitMode === "origin") {
        onExitOriginScopeRef.current?.(lost.scope);
      }
      recordRecoveredEditDraft(
        {
          editedText: lost.editedText,
          originalText: lost.originalText,
          reason,
          scope: lost.scope,
          targetId: lost.targetId,
          targetKind: lost.targetKind,
        },
        lost.epoch,
      );
    };

    // Scenario 2a: Scope switched while an edit session was active in the
    // origin scope. Persist strictly under the ORIGIN 4-tuple and never bleed
    // into the destination room/thread.
    if (previous && currentScopeKey !== previous.scopeKey) {
      if (intentionalExitRef.current) {
        activeSessionRef.current = null;
        intentionalExitRef.current = false;
      } else {
        flushLoss(previous, "navigated", "origin");
      }
    }

    // Moving to another editable row replaces the draft without an intervening
    // unmount. Recover the old text without closing the newly selected row.
    if (
      previous &&
      currentScopeKey === previous.scopeKey &&
      isEditing &&
      targetId &&
      previous.targetId !== targetId
    ) {
      flushLoss(previous, "navigated", "none");
    }

    const latest = activeSessionRef.current;

    // Scenario 3: Current room downgraded to read-only while editing.
    if (!canCompose) {
      if (latest) {
        if (intentionalExitRef.current) {
          activeSessionRef.current = null;
          intentionalExitRef.current = false;
          onForceExitEditRef.current();
        } else {
          flushLoss(latest, "read_only", "current");
        }
        return;
      }
      if (isEditing && targetId && normalizedScope) {
        const directSession: ActiveEditSession = {
          editedText,
          epoch: getEditRecoveryEpoch(),
          originalText,
          scope: normalizedScope,
          scopeKey: currentScopeKey!,
          targetId,
          targetKind,
        };
        if (intentionalExitRef.current) {
          intentionalExitRef.current = false;
          onForceExitEditRef.current();
        } else {
          flushLoss(directSession, "read_only", "current");
        }
      }
      return;
    }

    // Scenario 1: Active target disappeared or was externally cleared without
    // an intentional user save/cancel/send/discard/remove.
    if (latest && (!targetAvailable || !isEditing || !targetId)) {
      if (intentionalExitRef.current) {
        activeSessionRef.current = null;
        intentionalExitRef.current = false;
      } else {
        flushLoss(latest, "target_removed", "current");
      }
      return;
    }

    if (!isEditing || !targetId || !targetAvailable || !normalizedScope) {
      if (!isEditing) {
        intentionalExitRef.current = false;
      }
      return;
    }

    // Active edit session in progress: update tracked snapshot while keeping
    // the original start epoch (so logout epoch bumps cancel stale recovery).
    const sameSession =
      latest !== null &&
      latest.scopeKey === currentScopeKey &&
      latest.targetId === targetId;

    intentionalExitRef.current = false;
    activeSessionRef.current = {
      editedText,
      epoch: sameSession ? latest.epoch : getEditRecoveryEpoch(),
      // A retry may copy the unsaved text into a replacement queue item.
      // That is not a save. Compare any later loss with the pre-edit body.
      originalText:
        sameSession && (targetKind === "queued_message" || originalText === "")
          ? latest.originalText
          : originalText,
      scope: normalizedScope,
      scopeKey: currentScopeKey!,
      targetId,
      targetKind,
    };
  }, [
    canCompose,
    currentScopeKey,
    editedText,
    isEditing,
    normalizedScope,
    originalText,
    targetAvailable,
    targetId,
    targetKind,
  ]);

  // Scenario 2b & unmount-driven expiry/resolution (e.g. DecisionCard
  // unmounting DraftOutboundEditor when expired or resolved remotely).
  // Deferred to a microtask so React <StrictMode>'s synchronous
  // setup -> cleanup -> setup remount never falsely triggers target loss.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const snapshot = activeSessionRef.current;
      if (!snapshot || intentionalExitRef.current) return;
      queueMicrotask(() => {
        if (mountedRef.current) return;
        if (intentionalExitRef.current) return;
        if (activeSessionRef.current !== snapshot) return;
        activeSessionRef.current = null;
        onExitOriginScopeRef.current?.(snapshot.scope);
        recordRecoveredEditDraft(
          {
            editedText: snapshot.editedText,
            originalText: snapshot.originalText,
            reason: "target_removed",
            scope: snapshot.scope,
            targetId: snapshot.targetId,
            targetKind: snapshot.targetKind,
          },
          snapshot.epoch,
        );
      });
    };
  }, []);

  return { clearIntentionalExit, markIntentionalExit };
}
