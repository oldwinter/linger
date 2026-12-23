import {
  Cancel01Icon,
  Clock01Icon,
  Delete02Icon,
  PauseIcon,
  PencilEdit02Icon,
  PlayIcon,
  SentIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  type MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import type { MessageComposition } from "../message-composer";
import {
  clearLocalQueueScope,
  enqueueLocalQueueItem,
  getLocalQueueRuntimeState,
  getLocalQueueSnapshot,
  type LocalQueuedPromptItem,
  type LocalQueueScope,
  type LocalQueueWriteErrorReason,
  localQueueStorageKey,
  reconcileLocalQueueOwner,
  removeLocalQueueItem,
  setLocalQueuePauseReason,
  subscribeLocalQueue,
  updateLocalQueueItem,
  updateLocalQueueRuntimeState,
} from "./local-queue-storage";
import { resolveQueueBlockingRunState } from "./model-recovery-classifier";
import { modelRecoveryLingerxMessages as m } from "./model-recovery-lingerx.messages";
import {
  isModelSwitchInFlight,
  subscribeModelRecoveryTurnStore,
} from "./model-recovery-turn-store";

export type LocalQueueEnqueueFn = (
  composition: MessageComposition,
) =>
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: LocalQueueWriteErrorReason };

export type LocalQueueSendResult = boolean | "blocked_high_risk" | void;

export interface LocalQueueBarProps {
  readonly agentWorking: boolean;
  readonly canCompose: boolean;
  readonly directAgentId?: string;
  readonly enqueueRef?: MutableRefObject<LocalQueueEnqueueFn | null>;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly onHasItemsChange?: (hasItems: boolean) => void;
  readonly onSendMessage: (
    composition: MessageComposition,
  ) => Promise<LocalQueueSendResult> | LocalQueueSendResult;
  readonly orderedMessages?: readonly TeamHubMessage[];
  readonly roomId?: string;
  readonly runStatuses: readonly TeamHubRunStatus[];
  /** True once live run-status transport has synchronized; false holds auto-dispatch. */
  readonly runStatusesSynchronized?: boolean;
  readonly scope: LocalQueueScope;
  readonly sharedUpdateInFlightRef?: MutableRefObject<boolean>;
}

function summarizeQueueBody(body: string): string {
  return markdownPlainText(body).replace(/\s+/g, " ").trim() || body.trim();
}

/**
 * Client-held follow-up queue capsule with four safety invariants:
 * 1. Fail-Safe Pause (decoupled from ModelRecoveryStrip): any non-succeeded
 *    foreground run (failed, interrupted/resumable, detail-less stopped, or
 *    late-arriving failure) immediately pauses the queue.
 * 2. Wait While Editing & Remount Safety: inline editing draft, in-flight
 *    dispatch tracking, and re-confirm pause live in a scope-keyed module store
 *    so route switches / remounts never lose edits or blind-send.
 * 3. Server-Confirmed Delivery + Terminal-Only SSE Progress: sends carry a
 *    stable idempotency key so items stay queued until server confirmation, and
 *    terminal-only arrivals advance cleanly without deadlock.
 * 4. Recovery Switch Interlock: auto-dispatch, Resume, and Steer stay locked
 *    while any model switch PATCH is in flight.
 */
export function LocalQueueBar({
  agentWorking,
  canCompose,
  directAgentId,
  enqueueRef,
  eventsByRunStatusId,
  onHasItemsChange,
  onSendMessage,
  orderedMessages,
  roomId,
  runStatuses,
  runStatusesSynchronized = true,
  scope,
  sharedUpdateInFlightRef,
}: LocalQueueBarProps) {
  const t = useT();
  const scopeKey = localQueueStorageKey(scope);
  const effectiveRoomId = roomId ?? scope.sideChatId ?? scope.roomId;

  // Enforce cross-account / cross-tenant isolation before reading stored items.
  useEffect(() => {
    reconcileLocalQueueOwner(scope.accountId, scope.tenantId);
  }, [scope.accountId, scope.tenantId]);

  const subscribeQueue = useCallback(
    (listener: () => void) => subscribeLocalQueue(scope, listener),
    [scope],
  );
  const getSnapshot = useCallback(() => getLocalQueueSnapshot(scope), [scope]);
  const snapshot = useSyncExternalStore(
    subscribeQueue,
    getSnapshot,
    getSnapshot,
  );

  const getRuntimeSnapshot = useCallback(
    () => getLocalQueueRuntimeState(scope),
    [scope],
  );
  const runtimeState = useSyncExternalStore(
    subscribeQueue,
    getRuntimeSnapshot,
    getRuntimeSnapshot,
  );

  const getSwitchLockedSnapshot = useCallback(
    () => isModelSwitchInFlight(scopeKey),
    [scopeKey],
  );
  const modelSwitchLocked = useSyncExternalStore(
    subscribeModelRecoveryTurnStore,
    getSwitchLockedSnapshot,
    getSwitchLockedSnapshot,
  );

  const { items, pauseReason } = snapshot;

  const [queueError, setQueueError] = useState<{
    readonly message: string;
    readonly scopeKey: string;
  } | null>(null);

  const dispatchInFlightRef = useRef(false);
  const activeScopeRef = useRef(scope);
  const activeScopeKeyRef = useRef(scopeKey);
  const itemsCountRef = useRef(items.length);
  const pauseReasonRef = useRef(pauseReason);
  const mountedRef = useRef(true);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    activeScopeRef.current = scope;
    activeScopeKeyRef.current = scopeKey;
    itemsCountRef.current = items.length;
    pauseReasonRef.current = pauseReason;
  }, [items.length, pauseReason, scope, scopeKey]);

  // Preserve remount safety: if the user navigates away while queued items
  // remain armed, pause them so returning requires explicit confirmation and
  // never surprises them with an immediate blind-send on mount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (itemsCountRef.current > 0 && pauseReasonRef.current === null) {
        setLocalQueuePauseReason(
          activeScopeRef.current,
          "restored_after_reload",
        );
      }
    };
  }, []);

  useEffect(() => {
    onHasItemsChange?.(items.length > 0);
  }, [items.length, onHasItemsChange]);

  const editingItemId =
    runtimeState.editingItemId &&
    items.some((item) => item.id === runtimeState.editingItemId)
      ? runtimeState.editingItemId
      : null;
  const editingDraft = editingItemId ? runtimeState.editingDraft : "";
  const isEditing = editingItemId !== null;
  const dispatchingItemId = runtimeState.inFlightItemId;

  useEffect(() => {
    if (editingItemId && editTextareaRef.current) {
      const el = editTextareaRef.current;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editingItemId]);

  const blockingRunState = useMemo(
    () =>
      resolveQueueBlockingRunState({
        agentId: directAgentId,
        eventsByRunStatusId,
        roomId: effectiveRoomId,
        runStatuses,
      }),
    [directAgentId, effectiveRoomId, eventsByRunStatusId, runStatuses],
  );

  const hasUnacknowledgedFailure = Boolean(
    blockingRunState.kind === "failed_or_unconfirmed" &&
    blockingRunState.runKey !== runtimeState.acknowledgedRunKey,
  );

  const latestAgentMessageMs = useMemo(() => {
    if (!orderedMessages?.length) return 0;
    for (let i = orderedMessages.length - 1; i >= 0; i -= 1) {
      const msg = orderedMessages[i];
      if (!msg || msg.message_kind !== "conversation" || msg.card) continue;
      if (msg.author.kind !== "agent") continue;
      if (directAgentId && msg.author.id !== directAgentId) continue;
      const ms = Date.parse(msg.created_at);
      return Number.isFinite(ms) ? ms : 0;
    }
    return 0;
  }, [directAgentId, orderedMessages]);

  // Track whether an armed run completed cleanly (handles both normal active ->
  // completed transitions AND terminal-only SSE arrivals where active was skipped).
  const trackedTurn = runtimeState.trackedDispatchedTurn;

  // Register synchronous enqueue callback for RoomChatComposerSection.
  useEffect(() => {
    if (!enqueueRef) return;
    enqueueRef.current = (composition) => {
      setQueueError(null);
      const result = enqueueLocalQueueItem(scope, {
        body: composition.body,
        documentReferences: composition.documentReferences,
        mentionTokens: composition.mentionTokens,
        mentions: composition.mentions,
        skillReferences: composition.skillReferences,
      });
      if (!result.ok) {
        if (result.reason === "limit_exceeded") {
          setQueueError({
            message: t(m.queueFullError),
            scopeKey,
          });
        } else if (result.reason === "storage_error") {
          setQueueError({
            message: t(m.queueStorageError),
            scopeKey,
          });
        }
        return result;
      }
      // If a run is currently active (or not yet confirmed finished), arm a
      // tracked turn so we only advance after it confirms completion.
      if (agentWorking || blockingRunState.kind === "working") {
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          trackedDispatchedTurn: {
            baselineRunId:
              blockingRunState.kind === "none" ? null : blockingRunState.runId,
            baselineRunRevision:
              blockingRunState.kind === "none" ? -1 : blockingRunState.revision,
            committedMessageId: null,
            dispatchedAtMs: Date.now(),
            observedWorking: true,
          },
        }));
      }
      return { ok: true };
    };
    return () => {
      enqueueRef.current = null;
    };
  }, [agentWorking, blockingRunState, enqueueRef, scope, scopeKey, t]);

  // Fail-Safe Pause: ANY unacknowledged non-succeeded foreground terminal run
  // (failure, interrupted/resumable, detail-less stopped, late-arriving failure)
  // immediately pauses the queue and clears any tracked dispatch gate.
  useEffect(() => {
    if (items.length === 0) {
      if (
        blockingRunState.kind === "failed_or_unconfirmed" &&
        blockingRunState.runKey !== runtimeState.acknowledgedRunKey
      ) {
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          acknowledgedRunKey: blockingRunState.runKey,
          trackedDispatchedTurn: null,
        }));
      }
      return;
    }
    if (hasUnacknowledgedFailure) {
      if (pauseReason !== "reply_failed") {
        setLocalQueuePauseReason(scope, "reply_failed");
      }
      if (runtimeState.trackedDispatchedTurn !== null) {
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          trackedDispatchedTurn: null,
        }));
      }
    }
  }, [
    blockingRunState,
    hasUnacknowledgedFailure,
    items.length,
    pauseReason,
    runtimeState.acknowledgedRunKey,
    runtimeState.trackedDispatchedTurn,
    scope,
  ]);

  // Update tracked dispatched turn progression (handles active start, normal
  // completion, AND terminal-only completion without deadlocking).
  useEffect(() => {
    if (!trackedTurn) return;

    const currentlyWorking =
      agentWorking || blockingRunState.kind === "working";
    if (currentlyWorking) {
      if (!trackedTurn.observedWorking) {
        updateLocalQueueRuntimeState(scope, (current) =>
          current.trackedDispatchedTurn
            ? {
                ...current,
                trackedDispatchedTurn: {
                  ...current.trackedDispatchedTurn,
                  observedWorking: true,
                },
              }
            : current,
        );
      }
      return;
    }

    if (blockingRunState.kind === "failed_or_unconfirmed") {
      setLocalQueuePauseReason(scope, "reply_failed");
      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        trackedDispatchedTurn: null,
      }));
      return;
    }

    if (blockingRunState.kind === "user_canceled") {
      // User explicitly stopped the in-progress turn: pause remaining queued
      // prompts instead of immediately firing the next item behind their back.
      if (items.length > 0 && pauseReason === null) {
        setLocalQueuePauseReason(scope, "reply_failed");
      }
      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        trackedDispatchedTurn: null,
      }));
      return;
    }

    const isNewSucceededRun =
      blockingRunState.kind === "succeeded" &&
      (trackedTurn.observedWorking ||
        blockingRunState.runId !== trackedTurn.baselineRunId ||
        blockingRunState.revision > trackedTurn.baselineRunRevision);

    const isNewAgentReplyMessage =
      latestAgentMessageMs >= trackedTurn.dispatchedAtMs - 1_000;

    // Also allow advancing when the tracked run was observed working and the
    // caller cleared runStatuses after a clean completion without any failure.
    const cleanObservedFinish =
      trackedTurn.observedWorking && blockingRunState.kind === "none";

    if (isNewSucceededRun || isNewAgentReplyMessage || cleanObservedFinish) {
      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        trackedDispatchedTurn: null,
      }));
    }
  }, [
    agentWorking,
    blockingRunState,
    items.length,
    latestAgentMessageMs,
    pauseReason,
    scope,
    trackedTurn,
  ]);

  const dispatchItem = useCallback(
    async (
      item: LocalQueuedPromptItem,
      mode: "normal" | "steer",
    ): Promise<boolean> => {
      if (
        dispatchInFlightRef.current ||
        !canCompose ||
        modelSwitchLocked ||
        sharedUpdateInFlightRef?.current
      ) {
        return false;
      }
      const existingRuntime = getLocalQueueRuntimeState(scope);
      if (existingRuntime.inFlightItemId !== null) {
        return false;
      }

      dispatchInFlightRef.current = true;
      const capturedScopeKey = scopeKey;
      const trackingKey = createTeamHubIdempotencyKey();
      const baselineRunId =
        blockingRunState.kind === "none" ? null : blockingRunState.runId;
      const baselineRunRevision =
        blockingRunState.kind === "none" ? -1 : blockingRunState.revision;

      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        inFlightItemId: item.id,
        inFlightTrackingKey: trackingKey,
      }));
      setQueueError(null);

      let committedMessageId: string | null = null;
      const dispatchedAtMs = Date.now();

      try {
        const outcome = await onSendMessage({
          body: item.body,
          contextMessages: [],
          ...(mode === "steer" ? { deliveryMode: "steer" as const } : {}),
          documentContexts: [],
          ...(item.documentReferences.length > 0
            ? { documentReferences: [...item.documentReferences] }
            : {}),
          files: [],
          mentions: [...item.mentions],
          ...(item.mentionTokens
            ? { mentionTokens: { ...item.mentionTokens } }
            : {}),
          messageIdempotencyKey: trackingKey,
          onCommitted: (messageId) => {
            committedMessageId = messageId;
            // Authoritative server confirmation (including deferred high-risk
            // confirmation): remove item now and arm turn tracking.
            removeLocalQueueItem(scope, item.id);
            updateLocalQueueRuntimeState(scope, (current) => ({
              ...current,
              inFlightItemId:
                current.inFlightItemId === item.id
                  ? null
                  : current.inFlightItemId,
              inFlightTrackingKey:
                current.inFlightTrackingKey === trackingKey
                  ? null
                  : current.inFlightTrackingKey,
              trackedDispatchedTurn:
                mode === "normal"
                  ? {
                      baselineRunId,
                      baselineRunRevision,
                      committedMessageId: messageId,
                      dispatchedAtMs: Date.now(),
                      observedWorking: false,
                    }
                  : current.trackedDispatchedTurn,
            }));
          },
          ...(item.skillReferences.length > 0
            ? { skillReferences: [...item.skillReferences] }
            : {}),
        });

        if (outcome === "blocked_high_risk") {
          setLocalQueuePauseReason(scope, "high_risk_blocked");
          updateLocalQueueRuntimeState(scope, (current) => ({
            ...current,
            inFlightItemId: null,
            inFlightTrackingKey: null,
            trackedDispatchedTurn: null,
          }));
          return false;
        }

        if (outcome === false) {
          setLocalQueuePauseReason(scope, "send_failed");
          updateLocalQueueRuntimeState(scope, (current) => ({
            ...current,
            inFlightItemId: null,
            inFlightTrackingKey: null,
            trackedDispatchedTurn: null,
          }));
          return false;
        }

        // If the host send handler resolved cleanly without invoking onCommitted
        // (e.g., simplified test harness), commit item removal & turn tracking here.
        if (!committedMessageId) {
          removeLocalQueueItem(scope, item.id);
          updateLocalQueueRuntimeState(scope, (current) => ({
            ...current,
            inFlightItemId: null,
            inFlightTrackingKey: null,
            trackedDispatchedTurn:
              mode === "normal"
                ? {
                    baselineRunId,
                    baselineRunRevision,
                    committedMessageId: null,
                    dispatchedAtMs,
                    observedWorking: false,
                  }
                : current.trackedDispatchedTurn,
          }));
        }
        return true;
      } catch {
        setLocalQueuePauseReason(scope, "send_failed");
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          inFlightItemId: null,
          inFlightTrackingKey: null,
          trackedDispatchedTurn: null,
        }));
        if (
          mountedRef.current &&
          activeScopeKeyRef.current === capturedScopeKey
        ) {
          setQueueError({
            message: t(m.queueSendError),
            scopeKey: capturedScopeKey,
          });
        }
        return false;
      } finally {
        dispatchInFlightRef.current = false;
      }
    },
    [
      blockingRunState,
      canCompose,
      modelSwitchLocked,
      onSendMessage,
      scope,
      scopeKey,
      sharedUpdateInFlightRef,
      t,
    ],
  );

  // Strict auto-dispatch gate: fires head item ONLY when:
  // - live run statuses have synchronized (prevents route-return false-idle),
  // - room is not working and tracked previous turn has confirmed completion,
  // - queue is armed (pauseReason === null) and no unacknowledged failure exists,
  // - no item is being edited (Wait While Editing),
  // - no model switch PATCH is in flight (Recovery <-> Queue Interlock).
  useEffect(() => {
    if (
      !runStatusesSynchronized ||
      !canCompose ||
      agentWorking ||
      blockingRunState.kind === "working" ||
      items.length === 0 ||
      pauseReason !== null ||
      isEditing ||
      hasUnacknowledgedFailure ||
      modelSwitchLocked ||
      sharedUpdateInFlightRef?.current ||
      dispatchInFlightRef.current ||
      dispatchingItemId !== null ||
      trackedTurn !== null
    ) {
      return;
    }

    const head = items[0];
    if (!head) return;
    void dispatchItem(head, "normal");
  }, [
    agentWorking,
    blockingRunState.kind,
    canCompose,
    dispatchItem,
    dispatchingItemId,
    hasUnacknowledgedFailure,
    isEditing,
    items,
    modelSwitchLocked,
    pauseReason,
    runStatusesSynchronized,
    sharedUpdateInFlightRef,
    trackedTurn,
  ]);

  const visibleError =
    queueError?.scopeKey === scopeKey ? queueError.message : null;

  if (items.length === 0 && !visibleError) {
    return null;
  }

  const isPaused = pauseReason !== null || hasUnacknowledgedFailure;
  const effectivePauseReason =
    pauseReason ?? (hasUnacknowledgedFailure ? "reply_failed" : null);

  function startEditing(item: LocalQueuedPromptItem) {
    updateLocalQueueRuntimeState(scope, (current) => ({
      ...current,
      editingDraft: item.body,
      editingItemId: item.id,
    }));
  }

  function cancelEditing() {
    updateLocalQueueRuntimeState(scope, (current) => ({
      ...current,
      editingDraft: "",
      editingItemId: null,
    }));
  }

  function saveEditing() {
    if (!editingItemId) return;
    if (!editingDraft.trim()) return;
    const saved = updateLocalQueueItem(scope, editingItemId, editingDraft);
    if (saved.ok) {
      setQueueError(null);
      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        editingDraft: "",
        editingItemId: null,
      }));
    } else if (saved.reason === "storage_error") {
      setQueueError({ message: t(m.queueStorageError), scopeKey });
    } else if (saved.reason === "limit_exceeded") {
      setQueueError({ message: t(m.queueFullError), scopeKey });
    }
  }

  function handleEditKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isImeComposition(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelEditing();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      saveEditing();
    }
  }

  function handleResume() {
    if (
      isEditing ||
      modelSwitchLocked ||
      sharedUpdateInFlightRef?.current ||
      dispatchInFlightRef.current ||
      dispatchingItemId !== null ||
      items.length === 0
    ) {
      return;
    }
    setQueueError(null);
    const ackKey =
      blockingRunState.kind === "failed_or_unconfirmed"
        ? blockingRunState.runKey
        : runtimeState.acknowledgedRunKey;
    const unpaused = setLocalQueuePauseReason(scope, null);
    if (!unpaused) {
      setQueueError({ message: t(m.queueStorageError), scopeKey });
      return;
    }
    updateLocalQueueRuntimeState(scope, (current) => ({
      ...current,
      acknowledgedRunKey: ackKey,
      trackedDispatchedTurn:
        agentWorking || blockingRunState.kind === "working"
          ? {
              baselineRunId:
                blockingRunState.kind === "none"
                  ? null
                  : blockingRunState.runId,
              baselineRunRevision:
                blockingRunState.kind === "none"
                  ? -1
                  : blockingRunState.revision,
              committedMessageId: null,
              dispatchedAtMs: Date.now(),
              observedWorking: true,
            }
          : null,
    }));
    if (
      agentWorking ||
      blockingRunState.kind === "working" ||
      !runStatusesSynchronized
    ) {
      return;
    }
    const head = items[0];
    if (head) {
      void dispatchItem(head, "normal");
    }
  }

  function handleClearAll() {
    if (dispatchInFlightRef.current || dispatchingItemId !== null) return;
    setQueueError(null);
    clearLocalQueueScope(scope);
  }

  function handleRemoveItem(itemId: string) {
    if (dispatchingItemId === itemId) return;
    removeLocalQueueItem(scope, itemId);
  }

  const pauseNoticeText = isEditing
    ? t(m.queueEditingNotice)
    : effectivePauseReason === "restored_after_reload"
      ? t(m.queuePausedReloadNotice, { count: items.length })
      : effectivePauseReason === "high_risk_blocked"
        ? t(m.queueHighRiskPausedNotice)
        : effectivePauseReason === "send_failed"
          ? t(m.queueSendError)
          : effectivePauseReason === "reply_failed"
            ? t(m.queuePausedFailureNotice)
            : null;

  const resumeDisabled =
    isEditing || modelSwitchLocked || Boolean(dispatchingItemId) || !canCompose;

  const resumeTitle = isEditing
    ? t(m.queueResumeDisabledEditingTitle)
    : modelSwitchLocked
      ? t(m.queueResumeDisabledSwitchingTitle)
      : t(m.queueResumeAction);

  return (
    <section
      aria-label={t(m.queueRegionAria)}
      className="room-readable mb-1.5"
      data-queue-editing={isEditing ? "true" : "false"}
      data-queue-pause-reason={effectivePauseReason ?? "none"}
      data-queue-paused={isPaused ? "true" : "false"}
      data-testid="local-queue-bar"
    >
      <div
        className={
          isPaused || isEditing
            ? "rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-2 text-xs text-app-ink"
            : "rounded-xl border border-border bg-app-surface-soft/75 px-2.5 py-1.5 text-xs text-app-ink"
        }
        data-queue-paused={isPaused || isEditing ? "true" : "false"}
      >
        {items.length > 0 ? (
          <>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-app-muted">
                <Icon
                  aria-hidden="true"
                  className={
                    isPaused || isEditing
                      ? "text-(--app-status-warning-text)"
                      : undefined
                  }
                  icon={isPaused ? PauseIcon : Clock01Icon}
                  size={12}
                />
                <span>{t(m.queueCountHeader, { count: items.length })}</span>
                {isPaused ? (
                  <span
                    className="rounded-md border border-(--app-status-warning-border) bg-card/85 px-1.5 py-0.5 text-[10px] font-medium text-(--app-status-warning-text)"
                    data-testid="local-queue-paused-badge"
                  >
                    {t(m.queuePausedBadge)}
                  </span>
                ) : null}
                {isEditing ? (
                  <span
                    className="rounded-md border border-border/80 bg-card/85 px-1.5 py-0.5 text-[10px] font-medium text-app-ink"
                    data-testid="local-queue-editing-badge"
                  >
                    {t(m.queueEditingBadge)}
                  </span>
                ) : null}
              </div>

              {isPaused || isEditing ? (
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  {isPaused ? (
                    <Button
                      className="h-6 gap-1 px-2 text-[11px]"
                      data-testid="local-queue-resume"
                      data-voice-risk="never"
                      disabled={resumeDisabled}
                      onClick={handleResume}
                      size="compact"
                      title={resumeTitle}
                      tone="primary"
                      type="button"
                    >
                      <Icon aria-hidden="true" icon={PlayIcon} size={11} />
                      <span>{t(m.queueResumeAction)}</span>
                    </Button>
                  ) : null}
                  {!isEditing && items[0] ? (
                    <Button
                      className="h-6 gap-1 px-2 text-[11px]"
                      data-testid="local-queue-edit-first"
                      disabled={Boolean(dispatchingItemId)}
                      onClick={() => {
                        if (items[0]) startEditing(items[0]);
                      }}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon
                        aria-hidden="true"
                        icon={PencilEdit02Icon}
                        size={11}
                      />
                      <span>{t(m.queueEditNextAction)}</span>
                    </Button>
                  ) : null}
                  <Button
                    className="h-6 px-2 text-[11px] text-app-muted hover:text-app-ink"
                    data-testid="local-queue-clear"
                    data-voice-risk="never"
                    disabled={Boolean(dispatchingItemId)}
                    onClick={handleClearAll}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    {t(m.queueClearAction)}
                  </Button>
                </div>
              ) : null}
            </div>

            {pauseNoticeText ? (
              <p
                className="mb-1.5 text-[11px] leading-4 text-app-muted [overflow-wrap:anywhere]"
                data-testid="local-queue-pause-notice"
                role="status"
              >
                {pauseNoticeText}
              </p>
            ) : null}

            <ul className="max-h-36 space-y-1 overflow-y-auto">
              {items.map((item, index) => {
                const isThisEditing = editingItemId === item.id;
                const isThisDispatching = dispatchingItemId === item.id;
                const preview = summarizeQueueBody(item.body);

                if (isThisEditing) {
                  const canSave = editingDraft.trim().length > 0;
                  return (
                    <li
                      className="rounded-lg bg-card/90 p-2"
                      data-local-queued-id={item.id}
                      data-testid={`local-queue-item-editing-${item.id}`}
                      key={item.id}
                    >
                      <textarea
                        aria-label={t(m.queueEditTextareaAria)}
                        className="w-full min-h-14 resize-y rounded-lg border border-border bg-card px-2 py-1.5 text-xs leading-5 text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-testid="local-queue-edit-textarea"
                        onChange={(event) =>
                          updateLocalQueueRuntimeState(scope, (current) => ({
                            ...current,
                            editingDraft: event.target.value,
                            editingItemId: item.id,
                          }))
                        }
                        onKeyDown={handleEditKeyDown}
                        ref={editTextareaRef}
                        rows={2}
                        value={editingDraft}
                      />
                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                        {!canSave ? (
                          <span className="text-[11px] text-app-muted">
                            {t(m.queueEditEmptyHint)}
                          </span>
                        ) : (
                          <span />
                        )}
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            className="h-6 px-2 text-[11px]"
                            data-testid="local-queue-edit-cancel"
                            onClick={cancelEditing}
                            size="compact"
                            tone="ghost"
                            type="button"
                          >
                            {t(m.queueCancelEditAction)}
                          </Button>
                          <Button
                            className="h-6 gap-1 px-2 text-[11px]"
                            data-testid="local-queue-edit-save"
                            disabled={!canSave}
                            onClick={saveEditing}
                            size="compact"
                            tone="primary"
                            type="button"
                          >
                            <Icon
                              aria-hidden="true"
                              icon={Tick02Icon}
                              size={11}
                            />
                            <span>{t(m.queueSaveEditAction)}</span>
                          </Button>
                        </div>
                      </div>
                    </li>
                  );
                }

                return (
                  <li
                    className="flex min-w-0 items-center gap-1.5 rounded-lg bg-card/85 px-2 py-1"
                    data-local-queued-id={item.id}
                    data-testid={`local-queue-item-${item.id}`}
                    key={item.id}
                  >
                    <span className="shrink-0 font-mono text-[10px] text-app-muted">
                      #{index + 1}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate text-app-body"
                      title={preview}
                    >
                      {preview}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      {!isPaused && !isEditing && agentWorking && canCompose ? (
                        <Button
                          className="h-6 gap-1 px-1.5 text-[11px]"
                          data-testid={`local-queue-steer-${item.id}`}
                          data-voice-risk="never"
                          disabled={
                            Boolean(dispatchingItemId) || modelSwitchLocked
                          }
                          onClick={() => void dispatchItem(item, "steer")}
                          size="compact"
                          title={t(m.queueSteerNowTitle)}
                          tone="secondary"
                          type="button"
                        >
                          <Icon aria-hidden="true" icon={SentIcon} size={11} />
                          <span>{t(m.queueSteerNowAction)}</span>
                        </Button>
                      ) : null}
                      <Button
                        aria-label={t(m.queueEditItemAria)}
                        className="size-6 text-app-muted hover:text-app-ink"
                        data-testid={`local-queue-edit-${item.id}`}
                        disabled={isThisDispatching}
                        onClick={() => startEditing(item)}
                        size="compactIcon"
                        title={t(m.queueEditItemAction)}
                        tone="ghost"
                        type="button"
                      >
                        <Icon
                          aria-hidden="true"
                          icon={PencilEdit02Icon}
                          size={12}
                        />
                      </Button>
                      <Button
                        aria-label={t(m.queueRemoveItemAria)}
                        className="size-6 text-app-muted hover:text-app-ink"
                        data-testid={`local-queue-remove-${item.id}`}
                        data-voice-risk="never"
                        disabled={isThisDispatching}
                        onClick={() => handleRemoveItem(item.id)}
                        size="compactIcon"
                        title={t(m.queueRemoveItemAria)}
                        tone="ghost"
                        type="button"
                      >
                        <Icon
                          aria-hidden="true"
                          icon={Delete02Icon}
                          size={12}
                        />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}

        {visibleError ? (
          <div
            className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-app-danger"
            data-testid="local-queue-error"
            role="alert"
          >
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {visibleError}
            </span>
            <button
              aria-label={t(m.queueCancelEditAction)}
              className="shrink-0 rounded p-0.5 text-app-muted hover:text-app-ink"
              onClick={() => setQueueError(null)}
              type="button"
            >
              <Icon aria-hidden="true" icon={Cancel01Icon} size={11} />
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
