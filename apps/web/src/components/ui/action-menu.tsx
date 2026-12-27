import "@/app/room-chat-surface.css";

import {
  ArrowRight01Icon,
  MoreHorizontalIcon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { suppressFollowUpClick } from "./suppress-follow-up-click";

export type MenuPlacement =
  | "bottom-end"
  | "bottom-start"
  | "right-start"
  | "top-start";

export interface ActionMenuItem {
  ariaKeyShortcuts?: string;
  ariaLabel?: string;
  checked?: boolean;
  children?: ActionMenuItem[];
  className?: string;
  danger?: boolean;
  dataAttributes?: Readonly<Record<string, string | undefined>>;
  description?: string;
  descriptionTone?: "danger" | "success";
  disabled?: boolean;
  icon?: ReactNode;
  /** Optional stable, non-displayed React key when item labels can collide. */
  id?: string;
  /** Stays open after selection, for an action that can fail and be retried. */
  keepOpen?: boolean;
  label: string;
  onSelect?: (close: () => void) => void;
  /** Optional heading rendered above this item (useful inside submenus). */
  sectionLabelBefore?: string;
  separatorBefore?: boolean;
  shortcut?: string;
  testId?: string;
  title?: string;
  trailing?: ReactNode;
  /** Marks a menu item as closing a UI surface (emits `data-voice-close`). */
  voiceClose?: boolean;
  /**
   * What Voice Mode risks by clicking the item, as `data-voice-risk` (see
   * voice-ui-bridge): "confirm" asks the Human first, "never" also keeps it
   * out of spoken commands.
   */
  voiceRisk?: "confirm" | "never";
}

export interface MenuSection {
  danger?: boolean;
  items: ActionMenuItem[];
  label?: string;
}

export function ActionMenu({
  anchorPoint,
  buttonClassName = "flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
  buttonTitle,
  captureEscape = false,
  closeOnBlur,
  closeOnContextMenuOutside,
  header,
  headerClassName = "-mx-1 mb-1 px-3 py-2",
  hideTrigger = false,
  renderHeader,
  followAnchor = false,
  initialFocusSelector,
  menuTestId,
  onMenuKeyDown,
  openOnHover = false,
  onOpenChange,
  onTriggerClick,
  open: controlledOpen,
  initialFocusIndex = 0,
  placement = "bottom-end",
  portalContainer,
  restoreFocusTo,
  showScrim,
  iconClassName = "flex size-4 shrink-0 items-center justify-center",
  itemClassName = "flex min-h-9 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50",
  items,
  sections,
  label,
  menuClassName = "app-popover-card fixed z-[100] w-[232px] p-1",
  separatorClassName = "-mx-1 my-0.5 border-t border-border/60",
  trigger = <Icon icon={MoreHorizontalIcon} size={16} />,
  triggerTestId,
  "data-voice-readonly": triggerVoiceReadonly,
  "data-voice-risk": triggerVoiceRisk,
}: {
  /** Optional viewport coordinates (e.g. from right-click) overriding the trigger rect. */
  anchorPoint?: { x: number; y: number } | null;
  buttonClassName?: string;
  buttonTitle?: string;
  /** Intercept Escape in capture phase so outer panels do not also dismiss. */
  captureEscape?: boolean;
  /** Dismiss when the window loses focus (defaults to true for context menus). */
  closeOnBlur?: boolean;
  /** Dismiss on outside contextmenu events (defaults to true for context menus). */
  closeOnContextMenuOutside?: boolean;
  header?: ReactNode;
  headerClassName?: string;
  /** Pure context-menu mode: omits the trigger button and renders only the menu portal while open. */
  hideTrigger?: boolean;
  renderHeader?: (close: () => void) => ReactNode;
  followAnchor?: boolean;
  /** Optional selector inside the menu to focus first on open instead of `initialFocusIndex`. */
  initialFocusSelector?: string;
  menuTestId?: string;
  /** Optional keydown interceptor on the menu surface; return true when handled. */
  onMenuKeyDown?: (
    event: KeyboardEvent<HTMLDivElement>,
    close: (restoreFocus?: boolean) => void,
  ) => boolean | void;
  openOnHover?: boolean;
  onOpenChange?: (open: boolean) => void;
  onTriggerClick?: () => void;
  open?: boolean;
  initialFocusIndex?: number;
  placement?: MenuPlacement;
  /** Explicit portal target; falls back to enclosing open `<dialog>` or `document.body`. */
  portalContainer?: Element | null;
  /** Element to restore focus to on Escape/keyboard dismissal when `hideTrigger` is true. */
  restoreFocusTo?: HTMLElement | null;
  /** Override whether a click-catching scrim mounts behind the menu. */
  showScrim?: boolean;
  iconClassName?: string;
  itemClassName?: string;
  items?: ActionMenuItem[];
  label: string;
  menuClassName?: string;
  sections?: MenuSection[];
  separatorClassName?: string;
  trigger?: ReactNode;
  triggerTestId?: string;
  "data-voice-readonly"?: "";
  /** What Voice Mode risks by clicking the trigger, as `data-voice-risk`. */
  "data-voice-risk"?: "confirm" | "never";
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean | ((current: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(open) : next;
    if (controlledOpen === undefined) setUncontrolledOpen(resolved);
    if (resolved !== open) onOpenChange?.(resolved);
  };
  // A hover-opened menu closes on its own delay, so its next click belongs to
  // whatever is under the pointer; a menu the person opened by tap or click
  // keeps swallowing the paired click, on touch too.
  const openedByHover = useRef(false);
  const [focusOnOpen, setFocusOnOpen] = useState(true);
  const hoverCloseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const safeTriangleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const [activeSubmenu, setActiveSubmenu] = useState<number | null>(null);
  const [submenuFocusSeq, setSubmenuFocusSeq] = useState(0);
  const [position, setPosition] = useState({ left: 8, top: 8 });
  const [menuSide, setMenuSide] = useState<"bottom" | "right" | "top">(
    "bottom",
  );
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const menuSections = normalizeMenuSections(items ?? [], sections);
  const menuItems = menuSections.flatMap((section) => section.items);
  const isContextMode = Boolean(hideTrigger || anchorPoint);
  const effectiveCloseOnBlur = closeOnBlur ?? isContextMode;
  const effectiveCloseOnContextMenuOutside =
    closeOnContextMenuOutside ?? isContextMode;
  const effectiveShowScrim = showScrim ?? (!openOnHover && !isContextMode);

  function cancelHoverClose() {
    if (hoverCloseTimer.current !== undefined) {
      clearTimeout(hoverCloseTimer.current);
      hoverCloseTimer.current = undefined;
    }
  }
  function cancelSafeTriangleTimer() {
    if (safeTriangleTimer.current !== undefined) {
      clearTimeout(safeTriangleTimer.current);
      safeTriangleTimer.current = undefined;
    }
  }
  function restoreFocusTarget() {
    if (restoreFocusTo?.isConnected) {
      restoreFocusTo.focus({ preventScroll: true });
    } else if (!hideTrigger) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }
  function closeMenu(restoreFocus = false) {
    cancelHoverClose();
    cancelSafeTriangleTimer();
    lastPointerRef.current = null;
    setActiveSubmenu(null);
    setSubmenuFocusSeq(0);
    setOpen(false);
    if (restoreFocus) {
      restoreFocusTarget();
    }
  }
  function selectItem(item: ActionMenuItem, restoreFocus: boolean) {
    if (!item.keepOpen) {
      closeMenu(restoreFocus);
    }
    item.onSelect?.(() => closeMenu(false));
  }
  const closeMenuFromListener = useEffectEvent((restoreFocus = false) =>
    closeMenu(restoreFocus),
  );
  function scheduleHoverClose() {
    if (!openOnHover) return;
    cancelHoverClose();
    hoverCloseTimer.current = setTimeout(() => {
      hoverCloseTimer.current = undefined;
      if (
        !menuRef.current?.contains(document.activeElement) &&
        !submenuRef.current?.contains(document.activeElement)
      )
        closeMenu();
    }, 300);
  }
  useEffect(
    () => () => {
      cancelHoverClose();
      cancelSafeTriangleTimer();
    },
    [],
  );

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      if (anchorPoint) {
        const next = computeAnchorPointPosition(
          anchorPoint,
          menuSize(menuRef.current),
        );
        setPosition({ left: next.left, top: next.top });
        setMenuSide(next.side);
        return;
      }
      const anchorRect = triggerRef.current?.getBoundingClientRect();
      if (!anchorRect) return;
      const next = computeMenuPosition(
        anchorRect,
        menuSize(menuRef.current),
        placement,
      );
      setPosition(next);
      setMenuSide(
        placement === "right-start"
          ? "right"
          : next.top < anchorRect.top
            ? "top"
            : "bottom",
      );
    };
    updatePosition();
    if (followAnchor) {
      window.addEventListener("scroll", updatePosition, true);
      window.addEventListener("resize", updatePosition);
    }
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(updatePosition);
    if (menuRef.current) observer?.observe(menuRef.current);
    return () => {
      window.removeEventListener("scroll", updatePosition, true);
      window.removeEventListener("resize", updatePosition);
      observer?.disconnect();
    };
  }, [open, placement, followAnchor, anchorPoint]);

  useEffect(() => {
    itemRefs.current.length = menuItems.length;
    if (!open || !focusOnOpen) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      (menuRef.current?.contains(active) ||
        submenuRef.current?.contains(active)) &&
      !active.hasAttribute("disabled")
    ) {
      return;
    }
    const selectorMatch = initialFocusSelector
      ? menuRef.current?.querySelector<HTMLButtonElement>(initialFocusSelector)
      : null;
    const preferred = itemRefs.current[initialFocusIndex];
    const target =
      selectorMatch && !selectorMatch.disabled
        ? selectorMatch
        : preferred && !preferred.disabled
          ? preferred
          : itemRefs.current.find((item) => item && !item.disabled);
    target?.focus({ preventScroll: true });
  }, [
    open,
    focusOnOpen,
    initialFocusIndex,
    initialFocusSelector,
    menuItems.length,
    anchorPoint,
  ]);

  useEffect(() => {
    if (!open || activeSubmenu === null || submenuFocusSeq === 0) return;
    submenuRef.current
      ?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)',
      )
      ?.focus({ preventScroll: true });
  }, [open, activeSubmenu, submenuFocusSeq]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !triggerRef.current?.contains(target) &&
        !menuRef.current?.contains(target) &&
        !submenuRef.current?.contains(target)
      ) {
        // A menu opened by hover closes on its own delay, so the pointer may
        // never have meant to use it: its next click belongs to the control.
        if (!openedByHover.current && (event.button ?? 0) === 0)
          suppressFollowUpClick(event);
        closeMenuFromListener(false);
      }
    };
    const closeOnOutsideContextMenu = (event: MouseEvent) => {
      if (!effectiveCloseOnContextMenuOutside) return;
      const target = event.target as Node;
      if (
        menuRef.current?.contains(target) ||
        submenuRef.current?.contains(target)
      ) {
        event.preventDefault();
        return;
      }
      closeMenuFromListener(false);
    };
    const closeOnViewportLayoutChange = (event?: Event) => {
      if (followAnchor) return;
      if (event?.type === "scroll") {
        if (
          event.target instanceof Node &&
          (menuRef.current?.contains(event.target) ||
            submenuRef.current?.contains(event.target))
        ) {
          return;
        }
        if (!isContextMode && !isViewportScrollTarget(event.target)) {
          return;
        }
      }
      closeMenuFromListener(false);
    };
    const closeOnWindowBlur = () => {
      if (!effectiveCloseOnBlur) return;
      closeMenuFromListener(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (
        !captureEscape &&
        (menuRef.current?.contains(event.target as Node) ||
          submenuRef.current?.contains(event.target as Node))
      ) {
        return;
      }
      event.preventDefault();
      if (captureEscape) {
        event.stopPropagation();
      }
      closeMenuFromListener(!openOnHover);
    };
    document.addEventListener("pointerdown", closeOutside, isContextMode);
    document.addEventListener("contextmenu", closeOnOutsideContextMenu, true);
    document.addEventListener("keydown", closeOnEscape, captureEscape);
    window.addEventListener("resize", closeOnViewportLayoutChange);
    window.addEventListener("scroll", closeOnViewportLayoutChange, true);
    window.addEventListener("blur", closeOnWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, isContextMode);
      document.removeEventListener(
        "contextmenu",
        closeOnOutsideContextMenu,
        true,
      );
      document.removeEventListener("keydown", closeOnEscape, captureEscape);
      window.removeEventListener("resize", closeOnViewportLayoutChange);
      window.removeEventListener("scroll", closeOnViewportLayoutChange, true);
      window.removeEventListener("blur", closeOnWindowBlur);
    };
  }, [
    open,
    followAnchor,
    openOnHover,
    captureEscape,
    effectiveCloseOnBlur,
    effectiveCloseOnContextMenuOutside,
    isContextMode,
  ]);

  function focusHoveredItem(target: HTMLButtonElement) {
    if (target.disabled) return;
    if (
      menuRef.current?.contains(document.activeElement) ||
      submenuRef.current?.contains(document.activeElement)
    ) {
      target.focus({ preventScroll: true });
    }
  }

  function handleSiblingPointerEnter(
    index: number,
    hasChildren: boolean,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) {
    const applyHover = () => {
      cancelSafeTriangleTimer();
      if (event.pointerType !== "touch") {
        focusHoveredItem(event.currentTarget);
      }
      if (hasChildren) {
        setActiveSubmenu(index);
        setSubmenuFocusSeq(0);
      } else {
        setActiveSubmenu(null);
        setSubmenuFocusSeq(0);
      }
    };
    if (
      event.pointerType !== "touch" &&
      activeSubmenu !== null &&
      activeSubmenu !== index &&
      submenuRef.current &&
      lastPointerRef.current
    ) {
      const submenuRect = submenuRef.current.getBoundingClientRect();
      if (
        isPointInSubmenuSafeTriangle(
          { x: event.clientX, y: event.clientY },
          lastPointerRef.current,
          submenuRect,
        )
      ) {
        cancelSafeTriangleTimer();
        const target = event.currentTarget;
        safeTriangleTimer.current = setTimeout(() => {
          safeTriangleTimer.current = undefined;
          if (target.isConnected) {
            focusHoveredItem(target);
          }
          if (hasChildren) {
            setActiveSubmenu(index);
            setSubmenuFocusSeq(0);
          } else {
            setActiveSubmenu(null);
            setSubmenuFocusSeq(0);
          }
        }, SAFE_TRIANGLE_GRACE_MS);
        return;
      }
    }
    applyHover();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (onMenuKeyDown?.(event, closeMenu) === true) {
      return;
    }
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
    const direction =
      event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const isHome = event.key === "Home";
    const isEnd = event.key === "End";
    if (!direction && !isHome && !isEnd) return;
    const menu = menuRef.current;
    if (!menu) return;
    const enabled = Array.from(
      menu.querySelectorAll<HTMLElement>(
        'button, input:not([type="hidden"]), [role="menuitem"], [role="menuitemradio"], [role="switch"]',
      ),
    ).filter(
      (node) =>
        !submenuRef.current?.contains(node) &&
        !node.closest('[role="radiogroup"]') &&
        !(node as HTMLButtonElement | HTMLInputElement).disabled &&
        node.getAttribute("aria-disabled") !== "true",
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
    const current = enabled.indexOf(document.activeElement as HTMLElement);
    const next =
      current === -1
        ? direction > 0
          ? 0
          : enabled.length - 1
        : (current + direction + enabled.length) % enabled.length;
    enabled[next]?.focus();
  }

  const hasIcons = menuItems.some((item) => item.icon !== undefined);
  const submenuItems =
    activeSubmenu === null ? undefined : menuItems[activeSubmenu]?.children;
  const resolvedPortalTarget =
    portalContainer ??
    triggerRef.current?.closest("dialog[open]") ??
    restoreFocusTo?.closest("dialog[open]") ??
    (typeof document !== "undefined" ? document.body : null);

  return (
    <>
      {hideTrigger ? null : (
        <button
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={label}
          className={buttonClassName}
          data-testid={triggerTestId}
          data-voice-readonly={triggerVoiceReadonly}
          data-voice-risk={triggerVoiceRisk}
          onPointerEnter={(event) => {
            if (!openOnHover || event.pointerType === "touch") return;
            cancelHoverClose();
            if (!open) {
              setFocusOnOpen(false);
              openedByHover.current = true;
              setOpen(true);
            }
          }}
          onPointerLeave={scheduleHoverClose}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            cancelHoverClose();
            if (onTriggerClick) {
              closeMenu();
              onTriggerClick();
              return;
            }
            setFocusOnOpen(true);
            const wasOpenedByHover = openedByHover.current;
            openedByHover.current = false;
            setOpen((current) => (current && wasOpenedByHover) || !current);
            setActiveSubmenu(null);
            setSubmenuFocusSeq(0);
          }}
          ref={triggerRef}
          title={buttonTitle}
          type="button"
        >
          {trigger}
        </button>
      )}
      {open && resolvedPortalTarget
        ? createPortal(
            <>
              {/* A hover-opened menu skips the scrim: it would cover the
                  trigger, fire pointerleave and close the menu in a loop. */}
              {effectiveShowScrim ? (
                <div
                  aria-hidden="true"
                  className="app-menu-scrim"
                  onContextMenu={(event) => {
                    event.preventDefault();
                    closeMenu(false);
                  }}
                  onPointerDown={() => closeMenu(false)}
                />
              ) : null}
              <div
                aria-label={label}
                className={`town-dropdown-enter max-w-[calc(100vw-16px)] outline-none ${menuClassName}`}
                data-side={menuSide}
                data-testid={menuTestId}
                onContextMenu={(event) => event.preventDefault()}
                onPointerEnter={cancelHoverClose}
                onPointerLeave={scheduleHoverClose}
                onPointerMove={(event) => {
                  if (event.pointerType !== "touch") {
                    lastPointerRef.current = {
                      x: event.clientX,
                      y: event.clientY,
                    };
                  }
                }}
                onKeyDown={handleKeyDown}
                ref={menuRef}
                role="menu"
                style={position}
                tabIndex={-1}
              >
                <div
                  className="workspace-scrollbar max-h-[min(28rem,calc(100dvh-32px))] overflow-x-hidden overflow-y-auto overscroll-contain"
                  onScroll={() => {
                    setActiveSubmenu(null);
                    setSubmenuFocusSeq(0);
                  }}
                >
                  {renderHeader || header ? (
                    <div className={headerClassName}>
                      {renderHeader
                        ? renderHeader(() => closeMenu(false))
                        : header}
                    </div>
                  ) : null}
                  {menuSections.map((section, sectionIndex) => {
                    const firstItemIndex = menuSections
                      .slice(0, sectionIndex)
                      .reduce(
                        (count, previous) => count + previous.items.length,
                        0,
                      );
                    const hasItems = section.items.length > 0;
                    if (!hasItems) return null;
                    return (
                      <div
                        aria-label={section.label}
                        key={section.label ?? `section-${sectionIndex}`}
                        role={section.label ? "group" : undefined}
                      >
                        {sectionIndex > 0 ? (
                          <div
                            className={separatorClassName}
                            role="separator"
                          />
                        ) : null}
                        {section.label ? (
                          <div className="px-2 pb-0.5 pt-1 text-[11px] font-medium leading-4 uppercase tracking-wide text-muted-foreground select-none">
                            {section.label}
                          </div>
                        ) : null}
                        {section.items.map((item, itemIndex) => {
                          const index = firstItemIndex + itemIndex;
                          return (
                            <ActionMenuItemButton
                              className={itemClassName}
                              hasIcons={hasIcons}
                              iconClassName={iconClassName}
                              item={item}
                              key={item.id ?? `${sectionIndex}-${item.label}`}
                              onOpenSubmenu={(focusFirstChild) => {
                                cancelSafeTriangleTimer();
                                setActiveSubmenu(index);
                                setSubmenuFocusSeq((seq) =>
                                  focusFirstChild ? seq + 1 : 0,
                                );
                              }}
                              onPointerEnterItem={(event) =>
                                handleSiblingPointerEnter(
                                  index,
                                  Boolean(item.children),
                                  event,
                                )
                              }
                              onSelect={() => selectItem(item, !hideTrigger)}
                              ref={(node) => {
                                itemRefs.current[index] = node;
                              }}
                              separatorClassName={separatorClassName}
                              submenuOpen={activeSubmenu === index}
                            />
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              </div>
              {submenuItems ? (
                <ActionSubmenu
                  anchor={itemRefs.current[activeSubmenu ?? -1] ?? null}
                  items={submenuItems}
                  label={menuItems[activeSubmenu ?? -1]?.label}
                  onBack={() => {
                    const parentIndex = activeSubmenu;
                    setActiveSubmenu(null);
                    setSubmenuFocusSeq(0);
                    itemRefs.current[parentIndex ?? -1]?.focus();
                  }}
                  onClose={() => closeMenu(false)}
                  onSelect={selectItem}
                  onHoverFocus={focusHoveredItem}
                  onPointerEnter={() => {
                    cancelHoverClose();
                    cancelSafeTriangleTimer();
                  }}
                  onPointerLeave={scheduleHoverClose}
                  parentMenu={menuRef.current}
                  parentPosition={position}
                  ref={submenuRef}
                />
              ) : null}
            </>,
            resolvedPortalTarget,
          )
        : null}
    </>
  );
}

function normalizeMenuSections(
  items: ActionMenuItem[],
  sections?: MenuSection[],
): MenuSection[] {
  if (!sections?.length) return [{ items }];
  const nonEmpty = sections.filter((section) => section.items.length > 0);
  const regular = nonEmpty.filter((section) => !section.danger);
  const danger = nonEmpty.filter((section) => section.danger);
  return [...regular, ...danger];
}

function isViewportScrollTarget(target: EventTarget | null): boolean {
  return (
    target === window ||
    target === document ||
    target === document.documentElement ||
    target === document.body
  );
}

function moveMenuFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  const enabled = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)',
    ),
  );
  const current = enabled.findIndex((item) => item === document.activeElement);
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? enabled.length - 1
        : (current + (event.key === "ArrowDown" ? 1 : -1) + enabled.length) %
          enabled.length;
  enabled[next]?.focus();
}

function menuSize(menu: HTMLElement | null) {
  if (!menu) return undefined;
  const bounds = menu.getBoundingClientRect();
  // Layout dimensions do not shrink during the menu's entrance animation.
  return {
    width: menu.offsetWidth || bounds.width,
    height: menu.offsetHeight || bounds.height,
  };
}

/** One gap between a menu and its trigger; one margin to the viewport edge. */
const MENU_GAP = 6;
const MENU_MARGIN = 8;
const SAFE_TRIANGLE_GRACE_MS = 220;
const SAFE_TRIANGLE_PAD_PX = 12;

/**
 * Returns true when a contextmenu event target is inside an editable control
 * (input, textarea, select, or active contenteditable including bare
 * `contenteditable` and `plaintext-only`) so native browser menus stay intact.
 * Pass `allowXtermHelperTextarea: true` for xterm.js hosts where the hidden
 * `.xterm-helper-textarea` represents the terminal canvas itself.
 */
export function isEditableContextMenuTarget(
  target: EventTarget | null,
  options?: { allowXtermHelperTextarea?: boolean },
): boolean {
  const element =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  if (!element) return false;
  if (
    options?.allowXtermHelperTextarea &&
    element.matches("textarea.xterm-helper-textarea")
  ) {
    return false;
  }
  if (element.closest("input, textarea, select")) {
    return true;
  }
  let current: Element | null = element;
  while (current) {
    if (current.hasAttribute("contenteditable")) {
      const value = (
        current.getAttribute("contenteditable") ?? ""
      ).toLowerCase();
      if (value === "false") return false;
      if (value !== "inherit") return true;
    }
    current = current.parentElement;
  }
  return false;
}

export function isPointInSubmenuSafeTriangle(
  point: { x: number; y: number },
  origin: { x: number; y: number },
  submenuRect: Pick<
    DOMRect,
    "left" | "right" | "top" | "bottom" | "width" | "height"
  >,
): boolean {
  if (submenuRect.width <= 0 || submenuRect.height <= 0) return false;
  // Ignore stationary points or movements away from the submenu's side.
  const isSubmenuRight = submenuRect.left >= origin.x;
  if (isSubmenuRight && point.x < origin.x) return false;
  if (!isSubmenuRight && point.x > origin.x) return false;

  const edgeX = isSubmenuRight ? submenuRect.left : submenuRect.right;
  const topCorner = { x: edgeX, y: submenuRect.top - SAFE_TRIANGLE_PAD_PX };
  const bottomCorner = {
    x: edgeX,
    y: submenuRect.bottom + SAFE_TRIANGLE_PAD_PX,
  };

  const cross = (
    a: { x: number; y: number },
    b: { x: number; y: number },
    c: { x: number; y: number },
  ) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

  const d1 = cross(origin, topCorner, point);
  const d2 = cross(topCorner, bottomCorner, point);
  const d3 = cross(bottomCorner, origin, point);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/**
 * Places a context menu directly at a pointer point, flipping left/top when
 * near the viewport's right or bottom edge and clamping inside `MENU_MARGIN`.
 */
export function computeAnchorPointPosition(
  point: { x: number; y: number },
  menuRect: Pick<DOMRect, "width" | "height"> | undefined,
  viewport: { width: number; height: number } = {
    width: window.innerWidth,
    height: window.innerHeight,
  },
  margin: number = MENU_MARGIN,
): { left: number; side: "bottom" | "top"; top: number } {
  const width = menuRect && menuRect.width > 0 ? menuRect.width : 232;
  const height = Math.max(0, menuRect?.height ?? 0);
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

function computeMenuPosition(
  triggerRect: DOMRect,
  menuRect: Pick<DOMRect, "width" | "height"> | undefined,
  placement: MenuPlacement,
) {
  const width = menuRect?.width ?? 232;
  const height = menuRect?.height ?? 0;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const clampLeft = (left: number) =>
    Math.max(MENU_MARGIN, Math.min(left, vw - width - MENU_MARGIN));
  const clampTop = (top: number) =>
    Math.max(MENU_MARGIN, Math.min(top, vh - height - MENU_MARGIN));

  if (placement === "right-start") {
    const right = triggerRect.right + MENU_GAP;
    const sideLeft =
      right + width <= vw - MENU_MARGIN
        ? right
        : Math.max(MENU_MARGIN, triggerRect.left - width - MENU_GAP);
    return { left: clampLeft(sideLeft), top: clampTop(triggerRect.top) };
  }
  if (placement === "top-start") {
    const above = triggerRect.top - MENU_GAP - height;
    const top =
      height > 0 && above < MENU_MARGIN ? triggerRect.bottom + MENU_GAP : above;
    return { left: clampLeft(triggerRect.left), top: clampTop(top) };
  }
  const left = clampLeft(
    placement === "bottom-start" ? triggerRect.left : triggerRect.right - width,
  );
  const below = triggerRect.bottom + MENU_GAP;
  const top =
    height > 0 && below + height > vh - MENU_MARGIN
      ? Math.max(MENU_MARGIN, triggerRect.top - height - MENU_GAP)
      : below;
  return { left, top: clampTop(top) };
}

function ActionMenuItemButton({
  className,
  hasIcons,
  iconClassName,
  item,
  onOpenSubmenu,
  onPointerEnterItem,
  onSelect,
  ref,
  separatorClassName,
  submenuOpen,
}: {
  className: string;
  hasIcons: boolean;
  iconClassName: string;
  item: ActionMenuItem;
  onOpenSubmenu: (focusFirstChild: boolean) => void;
  onPointerEnterItem: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onSelect: () => void;
  ref: Ref<HTMLButtonElement>;
  separatorClassName: string;
  submenuOpen: boolean;
}) {
  const rowId = useId();
  const labelId = `${rowId}-lbl`;
  const descriptionId = `${rowId}-desc`;
  const hasDescription = Boolean(item.description);
  const labelledBy =
    hasDescription && !item.ariaLabel && !item.shortcut ? labelId : undefined;
  return (
    <div>
      {item.separatorBefore ? (
        <div className={separatorClassName} role="separator" />
      ) : null}
      {item.sectionLabelBefore ? (
        <div className="px-2 pb-0.5 pt-1 text-[11px] font-medium leading-4 uppercase tracking-wide text-muted-foreground select-none">
          {item.sectionLabelBefore}
        </div>
      ) : null}
      <button
        aria-checked={item.checked}
        aria-describedby={hasDescription ? descriptionId : undefined}
        aria-expanded={item.children ? submenuOpen : undefined}
        aria-haspopup={item.children ? "menu" : undefined}
        aria-keyshortcuts={item.ariaKeyShortcuts}
        aria-label={item.ariaLabel}
        aria-labelledby={labelledBy}
        className={`${className} ${
          item.danger ? "text-destructive" : "text-foreground"
        }${item.className ? ` ${item.className}` : ""}`}
        data-testid={item.testId}
        data-voice-close={item.voiceClose ? "" : undefined}
        data-voice-risk={item.voiceRisk}
        {...item.dataAttributes}
        disabled={item.disabled}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (item.children) {
            onOpenSubmenu(false);
            return;
          }
          onSelect();
        }}
        onKeyDown={(event) => {
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          if (
            item.children &&
            (event.key === "ArrowRight" ||
              event.key === "Enter" ||
              event.key === " ")
          ) {
            event.preventDefault();
            event.stopPropagation();
            onOpenSubmenu(true);
          }
        }}
        onPointerEnter={onPointerEnterItem}
        ref={ref}
        role={item.checked !== undefined ? "menuitemradio" : "menuitem"}
        tabIndex={-1}
        title={item.title}
        type="button"
      >
        {hasIcons ? (
          <span
            className={`${iconClassName} ${item.danger ? "" : "text-muted-foreground"}`}
          >
            {item.icon}
          </span>
        ) : null}
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span
              className="min-w-0 truncate"
              id={labelledBy}
              title={item.label}
            >
              {item.label}
            </span>
            {item.shortcut ? (
              <kbd
                aria-label={`Keyboard shortcut ${item.shortcut}`}
                className="ml-auto shrink-0 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
              >
                {item.shortcut}
              </kbd>
            ) : null}
            {!item.children && item.trailing ? (
              <span className="ml-auto shrink-0">{item.trailing}</span>
            ) : null}
          </span>
          {item.description ? (
            <span
              className={`line-clamp-2 whitespace-normal text-[11px] leading-4 ${
                item.descriptionTone === "danger"
                  ? "text-app-danger"
                  : item.descriptionTone === "success"
                    ? "text-(--app-status-success-text)"
                    : "text-muted-foreground"
              }`}
              id={descriptionId}
              role={
                item.descriptionTone === "danger"
                  ? "alert"
                  : item.descriptionTone === "success"
                    ? "status"
                    : undefined
              }
            >
              {item.description}
            </span>
          ) : null}
        </span>
        {item.children ? (
          <Icon
            className="ml-auto text-muted-foreground"
            icon={ArrowRight01Icon}
            size={14}
          />
        ) : null}
      </button>
    </div>
  );
}

function ActionSubmenu({
  anchor,
  items,
  label,
  onBack,
  onClose,
  onSelect,
  onHoverFocus,
  onPointerEnter,
  onPointerLeave,
  parentMenu,
  parentPosition,
  ref,
}: {
  anchor: HTMLButtonElement | null;
  items: ActionMenuItem[];
  label?: string;
  onBack: () => void;
  onClose: () => void;
  onSelect: (item: ActionMenuItem, restoreFocus: boolean) => void;
  onHoverFocus: (target: HTMLButtonElement) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  parentMenu: HTMLDivElement | null;
  parentPosition: Pick<DOMRect, "left" | "top">;
  ref: RefObject<HTMLDivElement | null>;
}) {
  const [position, setPosition] = useState({ left: 8, top: 8 });
  const updatePosition = useEffectEvent(() => {
    if (!anchor || !parentMenu) return;
    const parentBounds = parentMenu.getBoundingClientRect();
    const anchorBounds = anchor.getBoundingClientRect();
    const next = computeMenuPosition(
      new DOMRect(
        parentBounds.left,
        anchorBounds.top,
        parentBounds.width,
        anchorBounds.height,
      ),
      menuSize(ref.current),
      "right-start",
    );
    setPosition((current) =>
      current.left === next.left && current.top === next.top ? current : next,
    );
  });
  useLayoutEffect(() => {
    updatePosition();
  }, [anchor, parentMenu, parentPosition]);
  useLayoutEffect(() => {
    const update = () => updatePosition();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(update);
    if (ref.current) observer?.observe(ref.current);
    if (parentMenu) {
      observer?.observe(parentMenu);
      parentMenu.addEventListener("animationend", update);
    }
    return () => {
      observer?.disconnect();
      parentMenu?.removeEventListener("animationend", update);
    };
  }, [parentMenu, ref]);

  const submenuBaseId = useId();
  const hasIcons = items.some((child) => child.icon !== undefined);

  return (
    // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- composite widget: focus is managed on its child items
    <div
      aria-label={label}
      className="app-popover-card workspace-scrollbar fixed z-[101] max-h-[min(28rem,calc(100dvh-16px))] min-w-[200px] max-w-[280px] overflow-y-auto overscroll-contain p-1"
      onKeyDown={(event) => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === "ArrowLeft" || event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onBack();
          return;
        }
        if (event.key === "Tab") onClose();
        moveMenuFocus(event);
      }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      ref={ref}
      role="menu"
      style={position}
    >
      {items.map((child, idx) => {
        const hasDescription = Boolean(child.description);
        const childLabelId = `${submenuBaseId}-lbl-${idx}`;
        const childDescriptionId = `${submenuBaseId}-desc-${idx}`;
        const childLabelledBy =
          hasDescription && !child.ariaLabel && !child.shortcut
            ? childLabelId
            : undefined;
        return (
          <div key={child.id ?? child.label}>
            {child.separatorBefore ? (
              <div
                className="-mx-1 my-1 border-t border-border/60"
                role="separator"
              />
            ) : null}
            {child.sectionLabelBefore ? (
              <div className="px-2 pb-0.5 pt-1 text-[11px] font-medium leading-4 uppercase tracking-wide text-muted-foreground select-none">
                {child.sectionLabelBefore}
              </div>
            ) : null}
            <button
              aria-checked={child.checked}
              aria-describedby={hasDescription ? childDescriptionId : undefined}
              aria-keyshortcuts={child.ariaKeyShortcuts}
              aria-label={child.ariaLabel}
              aria-labelledby={childLabelledBy}
              className={`flex min-h-9 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50 ${
                child.danger ? "text-destructive" : "text-foreground"
              }${child.className ? ` ${child.className}` : ""}`}
              data-testid={child.testId}
              data-voice-close={child.voiceClose ? "" : undefined}
              data-voice-risk={child.voiceRisk}
              {...child.dataAttributes}
              disabled={child.disabled}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onSelect(child, event.detail === 0);
              }}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") {
                  onHoverFocus(event.currentTarget);
                }
              }}
              role={child.checked !== undefined ? "menuitemradio" : "menuitem"}
              tabIndex={-1}
              title={child.title}
              type="button"
            >
              {hasIcons ? (
                <span
                  className={`flex size-4 shrink-0 items-center justify-center ${
                    child.danger ? "" : "text-muted-foreground"
                  }`}
                >
                  {child.icon}
                </span>
              ) : null}
              <span className="min-w-0 flex-1">
                <span
                  className="block min-w-0 truncate"
                  id={childLabelledBy}
                  title={child.label}
                >
                  {child.label}
                </span>
                {child.description ? (
                  <span
                    className={`line-clamp-2 whitespace-normal text-[11px] leading-4 ${
                      child.descriptionTone === "danger"
                        ? "text-app-danger"
                        : child.descriptionTone === "success"
                          ? "text-(--app-status-success-text)"
                          : "text-muted-foreground"
                    }`}
                    id={childDescriptionId}
                    role={
                      child.descriptionTone === "danger"
                        ? "alert"
                        : child.descriptionTone === "success"
                          ? "status"
                          : undefined
                    }
                  >
                    {child.description}
                  </span>
                ) : null}
              </span>
              {child.shortcut ? (
                <kbd
                  aria-label={`Keyboard shortcut ${child.shortcut}`}
                  className="ml-auto shrink-0 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
                >
                  {child.shortcut}
                </kbd>
              ) : null}
              {child.trailing ? (
                <span className="ml-auto flex shrink-0 items-center text-muted-foreground">
                  {child.trailing}
                </span>
              ) : null}
            </button>
          </div>
        );
      })}
    </div>
  );
}
