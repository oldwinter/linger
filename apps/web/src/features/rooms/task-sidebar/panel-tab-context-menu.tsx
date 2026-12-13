import { Cancel01Icon, CancelCircleIcon } from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { suppressFollowUpClick } from "@/components/ui/suppress-follow-up-click";
import { useT } from "@/i18n/use-translation";

import {
  computeFloatingMenuPosition,
  PANEL_TAB_CONTEXT_MENU_WIDTH,
  type FloatingPosition,
} from "./panel-tab-strip-helpers";
import { sidePanelMessages as m } from "./side-panel.messages";

export interface PanelTabContextMenuProps {
  anchor: HTMLElement | null;
  ariaLabel: string;
  canCloseOthers: boolean;
  onCloseMenu: () => void;
  onCloseOthers: () => void;
  onCloseTab: () => void;
  x: number;
  y: number;
}

function measureMenuSize(menu: HTMLElement | null) {
  if (!menu) return { height: 0, width: PANEL_TAB_CONTEXT_MENU_WIDTH };
  const bounds = menu.getBoundingClientRect();
  return {
    height: menu.offsetHeight || bounds.height || 0,
    width: menu.offsetWidth || bounds.width || PANEL_TAB_CONTEXT_MENU_WIDTH,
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

export function PanelTabContextMenu({
  anchor,
  ariaLabel,
  canCloseOthers,
  onCloseMenu,
  onCloseOthers,
  onCloseTab,
  x,
  y,
}: PanelTabContextMenuProps) {
  const t = useT();
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<FloatingPosition>(() =>
    computeFloatingMenuPosition(
      { x, y },
      { height: 0, width: PANEL_TAB_CONTEXT_MENU_WIDTH },
      { height: window.innerHeight, width: window.innerWidth },
    ),
  );

  function closeMenu(restoreFocus: boolean) {
    onCloseMenu();
    if (restoreFocus && anchor?.isConnected) {
      anchor.focus({ preventScroll: true });
    }
  }

  const dismiss = useEffectEvent((restoreFocus: boolean) => {
    closeMenu(restoreFocus);
  });

  useLayoutEffect(() => {
    const updatePosition = () => {
      const next = computeFloatingMenuPosition(
        { x, y },
        measureMenuSize(menuRef.current),
        { height: window.innerHeight, width: window.innerWidth },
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
  }, [x, y]);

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
        // Intercept in capture phase so TaskSidebar's global Escape listener
        // closes only the menu rather than also closing the active panel tab.
        event.preventDefault();
        event.stopPropagation();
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
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onViewportDismiss);
    window.addEventListener("blur", onViewportDismiss);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("contextmenu", onContextMenu, true);
      document.removeEventListener("keydown", onKeyDown, true);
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

  const portalContainer = anchor?.closest("dialog[open]") ?? document.body;
  const itemClassName =
    "flex min-h-8 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs text-foreground outline-none hover:bg-accent focus:bg-accent disabled:pointer-events-none disabled:opacity-50";

  return createPortal(
    <div
      aria-label={ariaLabel}
      className="app-popover-card town-dropdown-enter fixed z-[100] min-w-[204px] max-w-[min(280px,calc(100vw-16px))] border border-border/70 p-1 outline-none"
      data-side={position.side}
      data-testid="panel-tab-context-menu"
      onKeyDown={handleKeyDown}
      ref={menuRef}
      role="menu"
      style={{ left: position.left, top: position.top }}
      tabIndex={-1}
    >
      <button
        className={itemClassName}
        data-testid="panel-tab-menu-close"
        data-voice-close
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCloseMenu();
          onCloseTab();
        }}
        role="menuitem"
        tabIndex={-1}
        type="button"
      >
        <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          <Icon icon={Cancel01Icon} size={14} />
        </span>
        <span className="min-w-0 flex-1 truncate">{t(m.closeThisTab)}</span>
      </button>
      <button
        className={itemClassName}
        data-testid="panel-tab-menu-close-others"
        data-voice-close
        disabled={!canCloseOthers}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCloseMenu();
          onCloseOthers();
        }}
        role="menuitem"
        tabIndex={-1}
        type="button"
      >
        <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          <Icon icon={CancelCircleIcon} size={14} />
        </span>
        <span className="min-w-0 flex-1 truncate">{t(m.closeOtherTabs)}</span>
      </button>
    </div>,
    portalContainer,
  );
}
