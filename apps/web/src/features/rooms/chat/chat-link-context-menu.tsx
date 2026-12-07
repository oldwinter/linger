import {
  Copy01Icon,
  LinkSquare02Icon,
  SidebarRightIcon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { isDesktopShell } from "@/app/desktop-shell";
import { Icon } from "@/components/ui/icon";
import { suppressFollowUpClick } from "@/components/ui/suppress-follow-up-click";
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
  const width = size.width > 0 ? size.width : DEFAULT_MENU_WIDTH;
  const height = Math.max(0, size.height);
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const maxTop = Math.max(margin, viewport.height - height - margin);

  const preferredLeft =
    point.x + width > viewport.width - margin && point.x - width >= margin
      ? point.x - width
      : point.x;
  const preferredTop =
    height > 0 &&
    point.y + height > viewport.height - margin &&
    point.y - height >= margin
      ? point.y - height
      : point.y;

  const left = Math.max(margin, Math.min(preferredLeft, maxLeft));
  const top = Math.max(margin, Math.min(preferredTop, maxTop));
  return {
    left,
    side: top < point.y ? "top" : "bottom",
    top,
  };
}

function measureMenuSize(menu: HTMLElement | null) {
  if (!menu) return { width: DEFAULT_MENU_WIDTH, height: 0 };
  const bounds = menu.getBoundingClientRect();
  return {
    width: menu.offsetWidth || bounds.width || DEFAULT_MENU_WIDTH,
    height: menu.offsetHeight || bounds.height || 0,
  };
}

function moveMenuFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  const enabled = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    ),
  );
  if (enabled.length === 0) return;
  const current = enabled.findIndex((item) => item === document.activeElement);
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? enabled.length - 1
        : current < 0
          ? event.key === "ArrowUp"
            ? enabled.length - 1
            : 0
          : (current + (event.key === "ArrowDown" ? 1 : -1) + enabled.length) %
            enabled.length;
  enabled[next]?.focus({ preventScroll: true });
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

const menuItemClassName =
  "flex min-h-9 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-foreground outline-none hover:bg-accent focus:bg-accent";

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
  const menuRef = useRef<HTMLDivElement>(null);
  const firstItemRef = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<ContextMenuPosition>(() =>
    computeContextMenuPosition(
      { x, y },
      { width: DEFAULT_MENU_WIDTH, height: 0 },
      { width: window.innerWidth, height: window.innerHeight },
    ),
  );

  function closeMenu(restoreFocus: boolean) {
    onClose();
    if (restoreFocus && anchor?.isConnected) {
      anchor.focus({ preventScroll: true });
    }
  }

  const dismiss = useEffectEvent((restoreFocus: boolean) => {
    closeMenu(restoreFocus);
  });

  useEffect(() => {
    const close = () => dismiss(false);
    registerActiveChatLinkMenu(close);
    return () => unregisterActiveChatLinkMenu(close);
  }, []);

  useLayoutEffect(() => {
    const updatePosition = () => {
      const next = computeContextMenuPosition(
        { x, y },
        measureMenuSize(menuRef.current),
        { width: window.innerWidth, height: window.innerHeight },
      );
      setPosition((current) =>
        current.left === next.left &&
        current.top === next.top &&
        current.side === next.side
          ? current
          : next,
      );
    };
    updatePosition();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(updatePosition);
    if (menuRef.current) observer?.observe(menuRef.current);
    return () => observer?.disconnect();
  }, [x, y, canPreview]);

  useEffect(() => {
    firstItemRef.current?.focus({ preventScroll: true });
  }, [x, y, url]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      if ((event.button ?? 0) === 0) {
        suppressFollowUpClick(event);
      }
      dismiss(false);
    };
    const onContextMenu = (event: MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node)) {
        event.preventDefault();
        return;
      }
      dismiss(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        dismiss(true);
      }
    };
    const onScroll = (event: Event) => {
      if (
        event.target instanceof Node &&
        menuRef.current?.contains(event.target)
      ) {
        return;
      }
      dismiss(false);
    };
    const onViewportDismiss = () => dismiss(false);

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("contextmenu", onContextMenu, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onViewportDismiss);
    window.addEventListener("blur", onViewportDismiss);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("contextmenu", onContextMenu, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onViewportDismiss);
      window.removeEventListener("blur", onViewportDismiss);
    };
  }, []);

  const showPreviewOption = Boolean(onOpenPreview && canPreview);
  const openExternalLabel = isDesktopShell()
    ? t(m.openInSystemBrowser)
    : t(m.openInNewTab);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === "Tab") {
      closeMenu(false);
      return;
    }
    moveMenuFocus(event);
  }

  function handleOpenExternal() {
    onClose();
    openChatExternalUrl(url);
  }

  function handleOpenPreview() {
    onClose();
    onOpenPreview?.(url);
  }

  function handleCopyLink() {
    onClose();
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
  }

  return createPortal(
    <div
      aria-label={t(m.menuLabel)}
      className="app-popover-card town-dropdown-enter fixed z-[100] min-w-[208px] max-w-[min(280px,calc(100vw-16px))] p-1 outline-none"
      data-side={position.side}
      onKeyDown={handleKeyDown}
      ref={menuRef}
      role="menu"
      style={{ left: position.left, top: position.top }}
      tabIndex={-1}
    >
      <button
        className={menuItemClassName}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          handleOpenExternal();
        }}
        ref={firstItemRef}
        role="menuitem"
        tabIndex={-1}
        type="button"
      >
        <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          <Icon icon={LinkSquare02Icon} size={14} />
        </span>
        <span className="min-w-0 flex-1 truncate" title={openExternalLabel}>
          {openExternalLabel}
        </span>
      </button>
      {showPreviewOption ? (
        <button
          className={menuItemClassName}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            handleOpenPreview();
          }}
          role="menuitem"
          tabIndex={-1}
          type="button"
        >
          <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
            <Icon icon={SidebarRightIcon} size={14} />
          </span>
          <span
            className="min-w-0 flex-1 truncate"
            title={t(m.openInBuiltInPreview)}
          >
            {t(m.openInBuiltInPreview)}
          </span>
        </button>
      ) : null}
      <div className="-mx-1 my-1 border-t border-border" role="separator" />
      <button
        className={menuItemClassName}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          handleCopyLink();
        }}
        role="menuitem"
        tabIndex={-1}
        type="button"
      >
        <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          <Icon icon={Copy01Icon} size={14} />
        </span>
        <span
          className="min-w-0 flex-1 truncate"
          title={t(chatMessages.copyLink)}
        >
          {t(chatMessages.copyLink)}
        </span>
      </button>
    </div>,
    portalContainer,
  );
}
