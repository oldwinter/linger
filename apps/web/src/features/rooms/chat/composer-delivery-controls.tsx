import { ArrowUp02Icon, Clock01Icon } from "@hugeicons/core-free-icons";
import type { MouseEvent, ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubMessageDeliveryMode } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { useInterfaceMode } from "../interface-mode/workspace-context";
import { composerMessages } from "./composer.messages";
import { composerWritingUxMessages } from "./composer-writing-ux-lingerx/composer-writing-ux.messages";
import {
  formatSendShortcutKey,
  sendShortcutAriaKeyShortcuts,
  useSendShortcutMode,
} from "./composer-writing-ux-lingerx/send-shortcut-preference";
import {
  composerQueueModifierLabel,
  composerQueueShortcutLabel,
  isMacComposerPlatform,
} from "./use-composer-queue-modifier";

export interface ComposerDeliveryControlsProps {
  betweenControls?: ReactNode;
  deliveryMode?: TeamHubMessageDeliveryMode;
  disabled: boolean;
  onDeliveryModeChange?: (mode: TeamHubMessageDeliveryMode) => void;
  onSend: (event: MouseEvent<HTMLButtonElement>) => void;
  queueModifierHeld?: boolean;
  sendDisabled: boolean;
  showDeliveryToggle?: boolean;
  showSendButton: boolean;
}

/**
 * Renders the follow-up delivery switcher and the send button. While an Agent
 * is running (`deliveryMode` is defined), Steer is the default action and
 * holding Cmd/Ctrl morphs the send button live into Queue mode.
 */
export function ComposerDeliveryControls({
  betweenControls,
  deliveryMode,
  disabled,
  onDeliveryModeChange,
  onSend,
  queueModifierHeld = false,
  sendDisabled,
  showDeliveryToggle = true,
  showSendButton,
}: ComposerDeliveryControlsProps) {
  const t = useT();
  const interfaceMode = useInterfaceMode();
  const sendShortcutMode = useSendShortcutMode();
  const isMac = isMacComposerPlatform();
  const queueShortcut = composerQueueShortcutLabel(isMac);
  const modifier = composerQueueModifierLabel(isMac);
  const sendShortcutKey = formatSendShortcutKey(sendShortcutMode, isMac);
  const isFollowUp = deliveryMode !== undefined;
  const isQueue = deliveryMode === "queue";
  const showDeliveryKeycap =
    sendShortcutMode === "enter" && !interfaceMode?.simple;

  const deliveryToggleLabel = isQueue
    ? t(composerMessages.deliveryModeSwitchToSteer)
    : showDeliveryKeycap
      ? t(composerMessages.deliveryModeSwitchToQueue, { queueShortcut })
      : t(composerWritingUxMessages.deliveryModeSwitchToQueueNoShortcut);

  const sendAriaLabel = !isFollowUp
    ? t(composerMessages.sendMessage)
    : isQueue
      ? t(composerMessages.sendQueueMessage)
      : t(composerMessages.sendSteerMessage);

  const sendTitle =
    !isFollowUp || sendShortcutMode === "mod-enter"
      ? t(composerWritingUxMessages.sendButtonTitle, {
          shortcut: sendShortcutKey,
        })
      : isQueue
        ? queueModifierHeld
          ? t(composerMessages.deliveryModeQueueHeldTooltip, {
              modifier,
              queueShortcut,
            })
          : t(composerMessages.deliveryModeQueueTooltip, { queueShortcut })
        : t(composerMessages.deliveryModeSteerTooltip, { queueShortcut });

  return (
    <>
      {isFollowUp && showDeliveryToggle && onDeliveryModeChange ? (
        <button
          aria-label={deliveryToggleLabel}
          aria-pressed={isQueue}
          className="composer-delivery-mode-toggle inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-transparent bg-transparent px-2.5 text-[11px] font-medium whitespace-nowrap text-app-muted transition-colors duration-150 motion-reduce:transition-none hover:border-border/70 hover:bg-app-surface-soft/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          data-delivery-mode={deliveryMode}
          data-queue-modifier-held={queueModifierHeld ? "true" : "false"}
          data-testid="composer-delivery-mode-toggle"
          data-voice-risk="never"
          disabled={disabled}
          onClick={() => onDeliveryModeChange(isQueue ? "steer" : "queue")}
          onMouseDown={(event) => event.preventDefault()}
          title={deliveryToggleLabel}
          type="button"
        >
          {showDeliveryKeycap ? (
            <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded-[4px] border border-app-border-strong/70 bg-app-surface-soft/90 px-1 font-mono text-[10px] font-medium leading-none text-app-muted">
              {isQueue ? "↵" : queueShortcut}
            </kbd>
          ) : null}
          <span>
            {t(
              isQueue
                ? composerMessages.deliveryModeSteer
                : composerMessages.deliveryModeQueue,
            )}
          </span>
        </button>
      ) : null}
      {betweenControls}
      {showSendButton ? (
        <Button
          aria-keyshortcuts={sendShortcutAriaKeyShortcuts(sendShortcutMode)}
          aria-label={sendAriaLabel}
          className="message-composer-send"
          data-delivery-mode={deliveryMode}
          data-queue-modifier-held={
            isFollowUp ? (queueModifierHeld ? "true" : "false") : undefined
          }
          data-testid="composer-send-button"
          data-voice-risk="never"
          disabled={sendDisabled}
          onClick={onSend}
          size={isFollowUp ? "compact" : "compactIcon"}
          title={sendTitle}
          tone="primary"
        >
          {isFollowUp ? (
            <>
              <Icon
                className="shrink-0"
                icon={isQueue ? Clock01Icon : ArrowUp02Icon}
                size={14}
              />
              <span>
                {t(
                  isQueue
                    ? composerMessages.deliveryModeQueue
                    : composerMessages.deliveryModeSteer,
                )}
              </span>
            </>
          ) : (
            <Icon icon={ArrowUp02Icon} size={16} />
          )}
        </Button>
      ) : null}
    </>
  );
}
