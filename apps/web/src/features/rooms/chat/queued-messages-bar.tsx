import { ComputerLabel } from "./target-computer/computer-label";
import {
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  Clock01Icon,
  SentIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubRoomQueuedMessage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import { useInterfaceMode } from "../interface-mode/workspace-context";
import type {
  QueuedWithdrawFallbackEntry,
  recoveryLingerxMessages,
} from "../recovery-lingerx/expired-approval-rerequest-button";
import type { QueuedMessageCancelOutcome } from "../recovery-lingerx/queued-withdraw-recovery";
import { useRoomOutletContext } from "../room-connectivity";
import { composerMessages } from "./composer.messages";
import type { QueuedMessagePendingAction } from "./use-room-queued-messages";

interface QueuedMessagesBarProps {
  actionError?: string | null;
  actorDisplayNames?: Readonly<Record<string, string>>;
  canManageAll?: boolean;
  currentActorId?: string;
  embedded?: boolean;
  items: readonly TeamHubRoomQueuedMessage[];
  onCancel: (
    messageId: string,
  ) => Promise<void | QueuedMessageCancelOutcome> | void;
  onDismissError?: () => void;
  onRestoreDraft?: (text: string) => boolean;
  onSteer: (messageId: string) => Promise<void> | void;
  pendingActionByMessageId?: Readonly<
    Record<string, QueuedMessagePendingAction>
  >;
  showTargetAgents?: boolean;
}

const loadRecoveryModule = () =>
  import("../recovery-lingerx/expired-approval-rerequest-button");

/**
 * Compact strip rendered above the message composer while one or more Human
 * conversation Messages are queued behind an active Agent Run, offering
 * one-click promotion to steer or safe withdrawal back to the composer draft.
 */
export function QueuedMessagesBar({
  actionError,
  actorDisplayNames,
  canManageAll = false,
  currentActorId,
  embedded = false,
  items,
  onCancel,
  onDismissError,
  onRestoreDraft,
  onSteer,
  pendingActionByMessageId = {},
  showTargetAgents = false,
}: QueuedMessagesBarProps) {
  const t = useT();
  const outletContext = useRoomOutletContext();
  const restoreDraft = onRestoreDraft ?? outletContext.insertComposerDraft;
  const expertMode = useInterfaceMode()?.simple === false;
  const pendingIdsRef = useRef<Set<string>>(new Set());
  const restoredIdsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  const [recoveryMsgs, setRecoveryMsgs] = useState<
    typeof recoveryLingerxMessages | null
  >(null);
  const [fallback, setFallback] = useState<QueuedWithdrawFallbackEntry | null>(
    null,
  );
  const safeItems = Array.isArray(items)
    ? items.filter(
        (item): item is TeamHubRoomQueuedMessage =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof item.message_id === "string" &&
          item.message_id.length > 0,
      )
    : [];
  const hasItems = safeItems.length > 0;
  const activeRoomId = safeItems[0]?.room_id;
  const activeRoomIdRef = useRef<string | undefined>(activeRoomId);

  useEffect(() => {
    mountedRef.current = true;
    const pendingIds = pendingIdsRef.current;
    return () => {
      mountedRef.current = false;
      pendingIds.clear();
    };
  }, []);

  useEffect(() => {
    activeRoomIdRef.current = activeRoomId;
  }, [activeRoomId]);

  useEffect(() => {
    if (!hasItems || recoveryMsgs) return;
    let cancelled = false;
    async function loadMessages() {
      try {
        const mod = await loadRecoveryModule();
        if (!cancelled) setRecoveryMsgs(mod.recoveryLingerxMessages);
      } catch {
        // Fallback labels remain active if dynamic import fails.
      }
    }
    void loadMessages();
    return () => {
      cancelled = true;
    };
  }, [hasItems, recoveryMsgs]);

  const visibleFallback =
    fallback &&
    (!activeRoomId || !fallback.roomId || fallback.roomId === activeRoomId)
      ? fallback.node
      : null;

  if (!hasItems && !actionError && !visibleFallback) return null;

  async function handleSteerItem(item: TeamHubRoomQueuedMessage) {
    const lockKey = `${item.room_id ?? ""}:${item.message_id}`;
    if (pendingIdsRef.current.has(lockKey)) return;
    pendingIdsRef.current.add(lockKey);
    try {
      await onSteer(item.message_id);
    } catch {
      // Errors are surfaced by onSteer / actionError.
    } finally {
      pendingIdsRef.current.delete(lockKey);
    }
  }

  async function handleCancelItem(item: TeamHubRoomQueuedMessage) {
    const lockKey = `${item.room_id ?? ""}:${item.message_id}`;
    if (pendingIdsRef.current.has(lockKey)) return;
    pendingIdsRef.current.add(lockKey);
    try {
      const [outcome, mod] = await Promise.all([
        onCancel(item.message_id),
        loadRecoveryModule(),
      ]);
      if (!mountedRef.current) return;
      if (
        item.room_id &&
        activeRoomIdRef.current &&
        activeRoomIdRef.current !== item.room_id
      ) {
        return;
      }
      const next = mod.applyWithdrawnDraftRecovery({
        itemId: item.message_id,
        onDismiss: () => setFallback(null),
        outcome,
        rawText: typeof item.raw_message === "string" ? item.raw_message : "",
        restoreDraft,
        restoredIds: restoredIdsRef.current,
        roomId: item.room_id,
        t,
      });
      if (next !== undefined) setFallback(next);
    } catch {
      // Errors are surfaced by onCancel / actionError; never restore on failure.
    } finally {
      pendingIdsRef.current.delete(lockKey);
    }
  }

  return (
    <div
      aria-label={t(composerMessages.queuedMessagesLabel)}
      className={embedded ? undefined : "room-readable mb-1.5"}
      data-testid="queued-messages-bar"
    >
      <div
        className={
          embedded
            ? "text-xs"
            : "rounded-xl border border-border bg-app-surface-soft/75 px-2.5 py-1.5 text-xs"
        }
      >
        {hasItems ? (
          <>
            <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-app-muted">
              <Icon icon={Clock01Icon} size={12} />
              <span>
                {t(composerMessages.queuedMessagesCount, {
                  count: safeItems.length,
                })}
              </span>
            </div>
            <ul className="max-h-28 space-y-1 overflow-y-auto">
              {safeItems.map((item) => {
                const pendingAction = pendingActionByMessageId[item.message_id];
                const canControl =
                  canManageAll ||
                  Boolean(currentActorId && item.author?.id === currentActorId);
                const preview = summarizeQueuedMessage(
                  typeof item.raw_message === "string" ? item.raw_message : "",
                );
                const targetAgents: TeamHubRoomQueuedMessage["target_agents"] =
                  Array.isArray(item.target_agents) ? item.target_agents : [];
                const agentNames = showTargetAgents
                  ? targetAgents
                      .map((agent) =>
                        agent
                          ? (actorDisplayNames?.[agent.id] ??
                            agent.display_name)
                          : "",
                      )
                      .filter(Boolean)
                      .join(", ")
                  : "";
                return (
                  <li
                    className="flex min-w-0 items-center gap-1.5 rounded-lg bg-card/80 px-2 py-1"
                    data-queued-message-id={item.message_id}
                    key={item.message_id}
                  >
                    {item.target_computer_id ? (
                      <ComputerLabel id={item.target_computer_id} />
                    ) : null}
                    {agentNames ? (
                      <span className="max-w-28 shrink-0 truncate rounded bg-app-surface-soft px-1.5 py-0.5 text-[11px] font-medium text-app-muted">
                        @{agentNames}
                      </span>
                    ) : null}
                    <span
                      className="min-w-0 flex-1 truncate text-app-body"
                      title={preview}
                    >
                      {preview}
                    </span>
                    {canControl ? (
                      <div className="flex shrink-0 items-center gap-1">
                        {item.can_steer ? (
                          <Button
                            aria-label={
                              compactAriaTarget(preview)
                                ? t(uxa.steerQueuedMessageTarget, {
                                    preview: compactAriaTarget(preview),
                                  })
                                : undefined
                            }
                            className="h-6 px-1.5 text-[11px]"
                            data-testid={`queued-message-steer-${item.message_id}`}
                            data-voice-risk="never"
                            disabled={Boolean(pendingAction)}
                            onClick={() => void handleSteerItem(item)}
                            size="compact"
                            title={t(
                              composerMessages.queuedMessageSteerNowHint,
                            )}
                            tone="secondary"
                          >
                            <Icon icon={SentIcon} size={11} />
                            <span>
                              {t(composerMessages.queuedMessageSteerNow)}
                            </span>
                          </Button>
                        ) : null}
                        <Button
                          aria-label={
                            compactAriaTarget(preview)
                              ? recoveryMsgs
                                ? t(recoveryMsgs.queuedWithdrawAria, {
                                    preview: compactAriaTarget(preview),
                                  })
                                : `${t(composerMessages.queuedMessageCancel)}: ${compactAriaTarget(preview)}`
                              : t(composerMessages.queuedMessageCancel)
                          }
                          className="size-6 text-app-muted hover:text-foreground motion-reduce:transition-none"
                          data-testid={`queued-message-cancel-${item.message_id}`}
                          data-voice-risk="never"
                          disabled={Boolean(pendingAction)}
                          onClick={() => void handleCancelItem(item)}
                          size="compactIcon"
                          title={
                            recoveryMsgs
                              ? t(
                                  expertMode
                                    ? recoveryMsgs.queuedWithdrawHintExpert
                                    : recoveryMsgs.queuedWithdrawHint,
                                )
                              : t(composerMessages.queuedMessageCancelHint)
                          }
                          tone="ghost"
                        >
                          <Icon icon={ArrowTurnBackwardIcon} size={12} />
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
        {visibleFallback}
        {actionError ? (
          <div
            className="mt-1 flex items-center justify-between gap-2 text-[11px] text-app-danger"
            role="alert"
          >
            <span className="min-w-0 flex-1 truncate">{actionError}</span>
            {onDismissError ? (
              <button
                aria-label={t(uxa.dismissQueueError)}
                className="shrink-0 rounded p-0.5 text-app-muted hover:text-foreground"
                data-voice-close=""
                onClick={onDismissError}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={11} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function summarizeQueuedMessage(rawMessage: string): string {
  return markdownPlainText(rawMessage).replace(/\s+/g, " ").trim();
}
