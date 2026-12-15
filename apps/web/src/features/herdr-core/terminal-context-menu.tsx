import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "@/lib/cn";

export interface TerminalContextMenuItem {
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  readonly separatorBefore?: boolean;
  readonly voiceClose?: boolean;
  readonly onSelect: () => void;
}

export interface TerminalContextMenuProps {
  readonly open: boolean;
  readonly position: { readonly x: number; readonly y: number } | null;
  readonly anchorEl: HTMLElement | null;
  readonly label: string;
  readonly items: readonly TerminalContextMenuItem[];
  readonly onClose: () => void;
}

const MENU_MARGIN = 8;
const DEFAULT_MENU_WIDTH = 224;

export function TerminalContextMenu({
  open,
  position,
  anchorEl,
  label,
  items,
  onClose,
}: TerminalContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onCloseRef = useRef(onClose);
  const [coords, setCoords] = useState({ left: 8, top: 8 });

  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useLayoutEffect(() => {
    if (!open || !position) return;
    const updatePosition = () => {
      const menu = menuRef.current;
      const width = menu?.offsetWidth || DEFAULT_MENU_WIDTH;
      const height = menu?.offsetHeight || 0;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const left = Math.max(
        MENU_MARGIN,
        Math.min(position.x, vw - width - MENU_MARGIN),
      );
      const top = Math.max(
        MENU_MARGIN,
        Math.min(position.y, vh - height - MENU_MARGIN),
      );
      setCoords((prev) =>
        prev.left === left && prev.top === top ? prev : { left, top },
      );
    };
    updatePosition();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(updatePosition);
    if (menuRef.current) observer?.observe(menuRef.current);
    return () => observer?.disconnect();
  }, [open, position]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current.length = items.length;
    const firstEnabled = itemRefs.current.find((el) => el && !el.disabled);
    firstEnabled?.focus({ preventScroll: true });
  }, [open, items.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      onCloseRef.current();
    };
    const onWindowChange = () => onCloseRef.current();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onWindowChange);
    window.addEventListener("blur", onWindowChange);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onWindowChange);
      window.removeEventListener("blur", onWindowChange);
    };
  }, [open]);

  if (!open || !position || typeof document === "undefined") {
    return null;
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Tab") {
      onClose();
      return;
    }
    const direction =
      event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const isHome = event.key === "Home";
    const isEnd = event.key === "End";
    if (!direction && !isHome && !isEnd) return;
    const enabled = itemRefs.current.filter((el): el is HTMLButtonElement =>
      Boolean(el && !el.disabled),
    );
    if (enabled.length === 0) return;
    event.preventDefault();
    if (isHome) {
      enabled[0]?.focus();
      return;
    }
    if (isEnd) {
      enabled[enabled.length - 1]?.focus();
      return;
    }
    const current = enabled.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    const next =
      current === -1
        ? direction > 0
          ? 0
          : enabled.length - 1
        : (current + direction + enabled.length) % enabled.length;
    enabled[next]?.focus();
  };

  const portalTarget = anchorEl?.closest("dialog[open]") ?? document.body;
  const hasAnyIcon = items.some((item) => Boolean(item.icon));

  return createPortal(
    <div
      aria-label={label}
      className="app-popover-card town-dropdown-enter fixed z-[110] w-56 max-w-[calc(100vw-16px)] p-1"
      data-testid="herdr-pane-context-menu"
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={handleKeyDown}
      ref={menuRef}
      role="menu"
      style={coords}
      tabIndex={-1}
    >
      {items.map((item, index) => (
        <div key={item.id}>
          {item.separatorBefore ? (
            <div
              className="-mx-1 my-1 border-t border-border/80"
              role="separator"
            />
          ) : null}
          <button
            className={cn(
              "flex min-h-8 w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs outline-none transition-colors hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-45",
              item.danger ? "text-destructive" : "text-foreground",
            )}
            data-voice-close={item.voiceClose ? "" : undefined}
            disabled={item.disabled}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onClose();
              item.onSelect();
            }}
            onPointerEnter={(event) => {
              if (event.pointerType !== "touch" && !item.disabled) {
                event.currentTarget.focus({ preventScroll: true });
              }
            }}
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            {item.icon ? (
              <span
                className={cn(
                  "flex size-3.5 shrink-0 items-center justify-center",
                  item.danger ? "" : "text-muted-foreground",
                )}
              >
                {item.icon}
              </span>
            ) : hasAnyIcon ? (
              <span aria-hidden="true" className="size-3.5 shrink-0" />
            ) : null}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.shortcut ? (
              <kbd className="ml-auto shrink-0 rounded border border-border/80 bg-muted/60 px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                {item.shortcut}
              </kbd>
            ) : null}
          </button>
        </div>
      ))}
    </div>,
    portalTarget,
  );
}
