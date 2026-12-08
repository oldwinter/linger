import {
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { suppressFollowUpClick } from "@/components/ui/suppress-follow-up-click";
import { cn } from "@/lib/cn";

import {
  computeSideChatMenuPosition,
  DEFAULT_SIDE_CHAT_MENU_WIDTH,
  type SideChatMenuPosition,
} from "./side-chat-strip-helpers";

export interface SideChatContextMenuItem {
  danger?: boolean;
  disabled?: boolean;
  icon: IconSvgElement;
  id: string;
  label: string;
  onSelect: () => void;
  separatorBefore?: boolean;
  testId: string;
  voiceClose?: boolean;
  voiceRisk?: "confirm" | "never";
}

export interface SideChatContextMenuProps {
  anchor: HTMLElement | null;
  ariaLabel: string;
  items: readonly SideChatContextMenuItem[];
  onClose: () => void;
  x: number;
  y: number;
}

function measureMenuSize(menu: HTMLElement | null) {
  if (!menu) return { width: DEFAULT_SIDE_CHAT_MENU_WIDTH, height: 0 };
  const bounds = menu.getBoundingClientRect();
  return {
    width: menu.offsetWidth || bounds.width || DEFAULT_SIDE_CHAT_MENU_WIDTH,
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

export function SideChatContextMenu({
  anchor,
  ariaLabel,
  items,
  onClose,
  x,
  y,
}: SideChatContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<SideChatMenuPosition>(() =>
    computeSideChatMenuPosition(
      { x, y },
      { width: DEFAULT_SIDE_CHAT_MENU_WIDTH, height: 0 },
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

  useLayoutEffect(() => {
    const updatePosition = () => {
      const next = computeSideChatMenuPosition(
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
  }, [x, y, items.length]);

  useEffect(() => {
    menuRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
      ?.focus({ preventScroll: true });
  }, [x, y, ariaLabel]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        menuRef.current?.contains(event.target)
      ) {
        return;
      }
      if ((event.button ?? 0) === 0) {
        suppressFollowUpClick(event);
      }
      dismiss(false);
    };
    const onContextMenu = (event: MouseEvent) => {
      if (
        event.target instanceof Node &&
        menuRef.current?.contains(event.target)
      ) {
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

  if (items.length === 0) {
    return null;
  }

  const portalContainer = anchor?.closest("dialog[open]") ?? document.body;

  return createPortal(
    <div
      aria-label={ariaLabel}
      className="app-popover-card town-dropdown-enter fixed z-[100] min-w-[204px] max-w-[min(280px,calc(100vw-16px))] border border-border/70 p-1 outline-none"
      data-side={position.side}
      data-testid="side-chat-context-menu"
      onKeyDown={handleKeyDown}
      ref={menuRef}
      role="menu"
      style={{ left: position.left, top: position.top }}
      tabIndex={-1}
    >
      {items.map((item) => (
        <div key={item.id}>
          {item.separatorBefore ? (
            <hr className="-mx-1 my-1 border-0 border-t border-border" />
          ) : null}
          <button
            className={cn(
              "flex min-h-8 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs outline-none hover:bg-accent focus:bg-accent disabled:pointer-events-none disabled:opacity-50",
              item.danger ? "text-destructive" : "text-foreground",
            )}
            data-testid={item.testId}
            data-voice-close={item.voiceClose || undefined}
            data-voice-risk={item.voiceRisk}
            disabled={item.disabled}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onClose();
              item.onSelect();
            }}
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            <span
              className={cn(
                "flex size-4 shrink-0 items-center justify-center",
                item.danger ? "" : "text-muted-foreground",
              )}
            >
              <Icon icon={item.icon} size={14} />
            </span>
            <span className="min-w-0 flex-1 truncate" title={item.label}>
              {item.label}
            </span>
          </button>
        </div>
      ))}
    </div>,
    portalContainer,
  );
}
