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
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import type { MessageComposition } from "../message-composer";
import {
  clearLocalQueueScope,
  enqueueLocalQueueItem,
  getLocalQueueSnapshot,
  type LocalQueuedPromptItem,
  type LocalQueueScope,
  localQueueStorageKey,
  reconcileLocalQueueOwner,
  removeLocalQueueItem,
  setLocalQueuePauseReason,
  subscribeLocalQueue,
  updateLocalQueueItem,
} from "./local-queue-storage";
import { resolveLatestTerminalFailureKey } from "./model-recovery-classifier";
import { modelRecoveryLingerxMessages as m } from "./model-recovery-lingerx.messages";

export type LocalQueueEnqueueFn = (
  composition: MessageComposition,
) =>
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "empty" | "limit_exceeded" };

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
  ) => Promise<boolean | void> | boolean | void;
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly scope: LocalQueueScope;
}

type DispatchGate = "idle" | "awaiting_run_start" | "awaiting_run_finish";

function summarizeQueueBody(body: string): string {
  return markdownPlainText(body).replace(/\s+/g, " ").trim() || body.trim();
}

/**
 * Client-held follow-up queue capsule with three safety guarantees:
 * 1. Fail-Safe Pause: any terminal assistant failure immediately pauses the queue.
 * 2. Wait While Editing: inline editing suspends all auto-dispatch until Save or Cancel.
 * 3. Reload-Safe Persistence: persisted prompts restore paused across reloads and clear on logout / account switch.
 */
export function LocalQueueBar({
  agentWorking,
  canCompose,
  directAgentId,
  enqueueRef,
  eventsByRunStatusId,
  onHasItemsChange,
  onSendMessage,
  runStatuses,
  scope,
}: LocalQueueBarProps) {
  const t = useT();
  const scopeKey = localQueueStorageKey(scope);

  // Enforce cross-account / cross-tenant isolation before reading stored items.
  useEffect(() => {
    reconcileLocalQueueOwner(scope.accountId, scope.tenantId);
  }, [scope.accountId, scope.tenantId]);

  const subscribe = useCallback(
    (listener: () => void) => subscribeLocalQueue(scope, listener),
    [scope],
  );
  const getSnapshot = useCallback(() => getLocalQueueSnapshot(scope), [scope]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const { items, pauseReason } = snapshot;

  const [editingState, setEditingState] = useState<{
    readonly draft: string;
    readonly itemId: string;
    readonly scopeKey: string;
  } | null>(null);
  const [dispatchingItemId, setDispatchingItemId] = useState<string | null>(
    null,
  );
  const [queueError, setQueueError] = useState<{
    readonly message: string;
    readonly scopeKey: string;
  } | null>(null);
  const [acknowledgedFailure, setAcknowledgedFailure] = useState<{
    readonly failureKey: string | null;
    readonly scopeKey: string;
  }>(() => ({ failureKey: null, scopeKey }));

  const dispatchInFlightRef = useRef(false);
  const dispatchGateRef = useRef<DispatchGate>(
    agentWorking ? "awaiting_run_finish" : "idle",
  );
  const prevAgentWorkingRef = useRef(agentWorking);
  const activeScopeKeyRef = useRef(scopeKey);
  const mountedRef = useRef(true);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const latestAgentWorkingRef = useRef(agentWorking);
  useLayoutEffect(() => {
    latestAgentWorkingRef.current = agentWorking;
  }, [agentWorking]);

  useEffect(() => {
    activeScopeKeyRef.current = scopeKey;
    dispatchGateRef.current = latestAgentWorkingRef.current
      ? "awaiting_run_finish"
      : "idle";
    prevAgentWorkingRef.current = latestAgentWorkingRef.current;
  }, [scopeKey]);

  useEffect(() => {
    onHasItemsChange?.(items.length > 0);
  }, [items.length, onHasItemsChange]);

  const editingItemId =
    editingState?.scopeKey === scopeKey &&
    items.some((item) => item.id === editingState.itemId)
      ? editingState.itemId
      : null;
  const editingDraft = editingItemId ? (editingState?.draft ?? "") : "";
  const isEditing = editingItemId !== null;

  useEffect(() => {
    if (editingItemId && editTextareaRef.current) {
      const el = editTextareaRef.current;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editingItemId]);

  const latestFailureKey = useMemo(
    () =>
      resolveLatestTerminalFailureKey({
        agentId: directAgentId,
        eventsByRunStatusId,
        runStatuses,
      }),
    [directAgentId, eventsByRunStatusId, runStatuses],
  );

  const effectiveAcknowledgedFailureKey =
    acknowledgedFailure.scopeKey === scopeKey
      ? acknowledgedFailure.failureKey
      : null;

  const hasUnacknowledgedFailure = Boolean(
    latestFailureKey && latestFailureKey !== effectiveAcknowledgedFailureKey,
  );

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
        }
        return result;
      }
      if (agentWorking) {
        dispatchGateRef.current = "awaiting_run_finish";
      }
      return { ok: true };
    };
    return () => {
      enqueueRef.current = null;
    };
  }, [agentWorking, enqueueRef, scope, scopeKey, t]);

  // Fail-Safe Pause: whenever a new terminal failure arrives while queued items
  // exist, immediately pause the queue so follow-up prompts never chain-fail.
  useEffect(() => {
    if (items.length === 0) {
      if (latestFailureKey !== effectiveAcknowledgedFailureKey) {
        setAcknowledgedFailure({ failureKey: latestFailureKey, scopeKey });
      }
      return;
    }
    if (hasUnacknowledgedFailure && pauseReason !== "reply_failed") {
      setLocalQueuePauseReason(scope, "reply_failed");
    }
  }, [
    effectiveAcknowledgedFailureKey,
    hasUnacknowledgedFailure,
    items.length,
    latestFailureKey,
    pauseReason,
    scope,
    scopeKey,
  ]);

  const dispatchItem = useCallback(
    async (
      item: LocalQueuedPromptItem,
      mode: "normal" | "steer",
    ): Promise<boolean> => {
      if (dispatchInFlightRef.current || !canCompose) {
        return false;
      }
      dispatchInFlightRef.current = true;
      const capturedScopeKey = scopeKey;
      setDispatchingItemId(item.id);
      setQueueError(null);
      if (mode === "normal") {
        dispatchGateRef.current = "awaiting_run_start";
      }

      try {
        const outcome = await onSendMessage({
          body: item.body,
          ...(mode === "steer" ? { deliveryMode: "steer" as const } : {}),
          ...(item.documentReferences.length > 0
            ? { documentReferences: [...item.documentReferences] }
            : {}),
          files: [],
          mentions: [...item.mentions],
          ...(item.mentionTokens
            ? { mentionTokens: { ...item.mentionTokens } }
            : {}),
          ...(item.skillReferences.length > 0
            ? { skillReferences: [...item.skillReferences] }
            : {}),
        });
        if (outcome === false) {
          setLocalQueuePauseReason(scope, "send_failed");
          dispatchGateRef.current = "idle";
          return false;
        }
        removeLocalQueueItem(scope, item.id);
        return true;
      } catch {
        setLocalQueuePauseReason(scope, "send_failed");
        dispatchGateRef.current = "idle";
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
        if (mountedRef.current) {
          setDispatchingItemId(null);
        }
      }
    },
    [canCompose, onSendMessage, scope, scopeKey, t],
  );

  // Track run transitions and auto-dispatch the head item ONLY when:
  // - queue is armed (pauseReason === null),
  // - no item is currently being edited (Wait While Editing),
  // - no unacknowledged reply failure exists (Fail-Safe Pause),
  // - the active run has completed cleanly (agentWorking === false & gate idle).
  useEffect(() => {
    const wasWorking = prevAgentWorkingRef.current;
    prevAgentWorkingRef.current = agentWorking;

    if (agentWorking) {
      if (dispatchGateRef.current === "awaiting_run_start") {
        dispatchGateRef.current = "awaiting_run_finish";
      } else if (items.length > 0) {
        dispatchGateRef.current = "awaiting_run_finish";
      }
      return;
    }

    if (wasWorking && !agentWorking) {
      dispatchGateRef.current = "idle";
    }

    if (
      !canCompose ||
      items.length === 0 ||
      pauseReason !== null ||
      isEditing ||
      hasUnacknowledgedFailure ||
      dispatchInFlightRef.current ||
      dispatchGateRef.current !== "idle"
    ) {
      return;
    }

    const head = items[0];
    if (!head) return;
    void dispatchItem(head, "normal");
  }, [
    agentWorking,
    canCompose,
    dispatchItem,
    hasUnacknowledgedFailure,
    isEditing,
    items,
    pauseReason,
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
    setEditingState({
      draft: item.body,
      itemId: item.id,
      scopeKey,
    });
  }

  function cancelEditing() {
    setEditingState(null);
  }

  function saveEditing() {
    if (!editingItemId) return;
    if (!editingDraft.trim()) return;
    const saved = updateLocalQueueItem(scope, editingItemId, editingDraft);
    if (saved) {
      setEditingState(null);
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
    if (isEditing || dispatchInFlightRef.current || items.length === 0) return;
    setQueueError(null);
    setAcknowledgedFailure({ failureKey: latestFailureKey, scopeKey });
    setLocalQueuePauseReason(scope, null);
    if (agentWorking) {
      dispatchGateRef.current = "awaiting_run_finish";
      return;
    }
    dispatchGateRef.current = "idle";
    const head = items[0];
    if (head) {
      void dispatchItem(head, "normal");
    }
  }

  function handleClearAll() {
    if (dispatchInFlightRef.current) return;
    setEditingState(null);
    setQueueError(null);
    dispatchGateRef.current = "idle";
    clearLocalQueueScope(scope);
  }

  function handleRemoveItem(itemId: string) {
    if (dispatchingItemId === itemId) return;
    if (editingItemId === itemId) {
      setEditingState(null);
    }
    removeLocalQueueItem(scope, itemId);
  }

  const pauseNoticeText = isEditing
    ? t(m.queueEditingNotice)
    : effectivePauseReason === "restored_after_reload"
      ? t(m.queuePausedReloadNotice, { count: items.length })
      : effectivePauseReason === "send_failed"
        ? t(m.queueSendError)
        : effectivePauseReason === "reply_failed"
          ? t(m.queuePausedFailureNotice)
          : null;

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
                      disabled={
                        isEditing || Boolean(dispatchingItemId) || !canCompose
                      }
                      onClick={handleResume}
                      size="compact"
                      title={
                        isEditing
                          ? t(m.queueResumeDisabledEditingTitle)
                          : t(m.queueResumeAction)
                      }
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
                          setEditingState({
                            draft: event.target.value,
                            itemId: item.id,
                            scopeKey,
                          })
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
                          disabled={Boolean(dispatchingItemId)}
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
