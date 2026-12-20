import {
  Copy01Icon,
  LinkSquare02Icon,
  SidebarRightIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useEffectEvent, useMemo } from "react";

import { isDesktopShell } from "@/app/desktop-shell";
import {
  ActionMenu,
  computeAnchorPointPosition,
  type ActionMenuItem,
} from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { openChatExternalUrl } from "./chat-external-link";
import { chatLinkContextMenuMessages as m } from "./chat-link-context-menu.messages";
import { chatMessages } from "./chat.messages";

const MENU_EDGE_MARGIN = 8;
const DEFAULT_MENU_WIDTH = 224;

let closeActiveChatLinkMenu: (() => void) | null = null;

/** Ensures only one chat link context menu stays open across all messages. */
export function registerActiveChatLinkMenu(close: () => void): void {
  if (closeActiveChatLinkMenu && closeActiveChatLinkMenu !== close) {
    closeActiveChatLinkMenu();
  }
  closeActiveChatLinkMenu = close;
}

export function unregisterActiveChatLinkMenu(close: () => void): void {
  if (closeActiveChatLinkMenu === close) {
    closeActiveChatLinkMenu = null;
  }
}

export interface ContextMenuPosition {
  left: number;
  side: "bottom" | "top";
  top: number;
}

/**
 * Places a context menu at the pointer point, flipping above/left when space is
 * tighter on the bottom/right and clamping inside the viewport with `margin`.
 */
export function computeContextMenuPosition(
  point: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margin: number = MENU_EDGE_MARGIN,
): ContextMenuPosition {
  return computeAnchorPointPosition(
    point,
    {
      height: size.height,
      width: size.width > 0 ? size.width : DEFAULT_MENU_WIDTH,
    },
    viewport,
    margin,
  );
}

export interface ChatLinkContextMenuProps {
  anchor: HTMLAnchorElement | null;
  canPreview: boolean;
  onClose: () => void;
  onOpenPreview?: (url: string) => void;
  portalContainer: Element;
  url: string;
  x: number;
  y: number;
}

export function ChatLinkContextMenu({
  anchor,
  canPreview,
  onClose,
  onOpenPreview,
  portalContainer,
  url,
  x,
  y,
}: ChatLinkContextMenuProps) {
  const t = useT();
  const dismiss = useEffectEvent(() => onClose());

  useEffect(() => {
    const close = () => dismiss();
    registerActiveChatLinkMenu(close);
    return () => unregisterActiveChatLinkMenu(close);
  }, []);

  const anchorPoint = useMemo(() => ({ x, y }), [x, y]);
  const showPreviewOption = Boolean(onOpenPreview && canPreview);
  const openExternalLabel = isDesktopShell()
    ? t(m.openInSystemBrowser)
    : t(m.openInNewTab);

  const items = useMemo<ActionMenuItem[]>(() => {
    const list: ActionMenuItem[] = [
      {
        icon: <Icon icon={LinkSquare02Icon} size={14} />,
        id: "chat-link-open-external",
        label: openExternalLabel,
        onSelect: () => openChatExternalUrl(url),
      },
    ];
    if (showPreviewOption && onOpenPreview) {
      list.push({
        icon: <Icon icon={SidebarRightIcon} size={14} />,
        id: "chat-link-open-preview",
        label: t(m.openInBuiltInPreview),
        onSelect: () => onOpenPreview(url),
      });
    }
    list.push({
      icon: <Icon icon={Copy01Icon} size={14} />,
      id: "chat-link-copy",
      label: t(chatMessages.copyLink),
      onSelect: () => {
        void writeClipboardText(url)
          .then(() => {
            showToast({
              message: translate(chatMessages.linkCopied),
              tone: "success",
            });
          })
          .catch(() => {
            showToast({
              message: translate(chatMessages.copyFailed),
              tone: "danger",
            });
          });
      },
      separatorBefore: true,
    });
    return list;
  }, [onOpenPreview, openExternalLabel, showPreviewOption, t, url]);

  return (
    <ActionMenu
      anchorPoint={anchorPoint}
      hideTrigger
      items={items}
      label={t(m.menuLabel)}
      menuClassName="app-popover-card fixed z-[100] min-w-[208px] max-w-[min(280px,calc(100vw-16px))] p-1"
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      open
      portalContainer={portalContainer}
      restoreFocusTo={anchor}
      showScrim={false}
    />
  );
}
