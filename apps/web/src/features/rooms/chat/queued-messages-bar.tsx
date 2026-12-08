import {
  Cancel01Icon,
  Clock01Icon,
  SentIcon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubRoomQueuedMessage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { composerMessages } from "./composer.messages";
import type { QueuedMessagePendingAction } from "./use-room-queued-messages";

interface QueuedMessagesBarProps {
  actionError?: string | null;
  actorDisplayNames?: Readonly<Record<string, string>>;
  canManageAll?: boolean;
  currentActorId?: string;
  items: readonly TeamHubRoomQueuedMessage[];
  onCancel: (messageId: string) => Promise<void> | void;
  onDismissError?: () => void;
  onSteer: (messageId: string) => Promise<void> | void;
  pendingActionByMessageId?: Readonly<
    Record<string, QueuedMessagePendingAction>
  >;
  showTargetAgents?: boolean;
}

/**
 * Compact strip rendered above the message composer while one or more Human
 * conversation Messages are queued behind an active Agent Run, offering
 * one-click promotion to steer or safe withdrawal before claim.
 */
export function QueuedMessagesBar({
  actionError,
  actorDisplayNames,
  canManageAll = false,
  currentActorId,
  items,
  onCancel,
  onDismissError,
  onSteer,
  pendingActionByMessageId = {},
  showTargetAgents = false,
}: QueuedMessagesBarProps) {
  const t = useT();
  const safeItems = Array.isArray(items) ? items : [];
  if (safeItems.length === 0 && !actionError) return null;

  return (
    <div
      aria-label={t(composerMessages.queuedMessagesLabel)}
      className="room-readable mb-1.5"
      data-testid="queued-messages-bar"
    >
      <div className="rounded-xl border border-border bg-app-surface-soft/75 px-2.5 py-1.5 text-xs">
        {safeItems.length > 0 ? (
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
                            className="h-6 px-1.5 text-[11px]"
                            data-testid={`queued-message-steer-${item.message_id}`}
                            data-voice-risk="never"
                            disabled={Boolean(pendingAction)}
                            onClick={() => void onSteer(item.message_id)}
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
                          aria-label={`${t(composerMessages.queuedMessageCancel)}: ${preview}`}
                          className="size-6 text-app-muted hover:text-app-danger"
                          data-testid={`queued-message-cancel-${item.message_id}`}
                          data-voice-risk="never"
                          disabled={Boolean(pendingAction)}
                          onClick={() => void onCancel(item.message_id)}
                          size="compactIcon"
                          title={t(composerMessages.queuedMessageCancelHint)}
                          tone="ghost"
                        >
                          <Icon icon={Cancel01Icon} size={12} />
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
        {actionError ? (
          <div
            className="mt-1 flex items-center justify-between gap-2 text-[11px] text-app-danger"
            role="alert"
          >
            <span className="min-w-0 flex-1 truncate">{actionError}</span>
            {onDismissError ? (
              <button
                aria-label={t(composerMessages.queuedMessageCancel)}
                className="shrink-0 rounded p-0.5 text-app-muted hover:text-foreground"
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
