import {
  ArrowRight01Icon,
  MoreHorizontalIcon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useEffect,
  useEffectEvent,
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
  checked?: boolean;
  children?: ActionMenuItem[];
  danger?: boolean;
  description?: string;
  descriptionTone?: "danger";
  disabled?: boolean;
  icon?: ReactNode;
  /** Optional stable, non-displayed React key when item labels can collide. */
  id?: string;
  /** Stays open after selection, for an action that can fail and be retried. */
  keepOpen?: boolean;
  label: string;
  onSelect?: (close: () => void) => void;
  separatorBefore?: boolean;
  shortcut?: string;
  title?: string;
  trailing?: ReactNode;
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
  header,
  headerClassName = "-mx-1 mb-1 px-3 py-2",
  renderHeader,
  followAnchor = false,
  openOnHover = false,
  onOpenChange,
  onTriggerClick,
  open: controlledOpen,
  initialFocusIndex = 0,
  placement = "bottom-end",
  iconClassName = "flex size-4 shrink-0 items-center justify-center",
  itemClassName = "flex min-h-9 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50",
  items,
  sections,
  label,
  menuClassName = "app-popover-card fixed z-[100] w-[232px] p-1",
  separatorClassName = "-mx-1 my-0.5 border-t border-border/60",
  trigger = <Icon icon={MoreHorizontalIcon} size={16} />,
  triggerTestId,
  "data-voice-risk": triggerVoiceRisk,
}: {
  /** Optional viewport coordinates (e.g. from right-click) overriding the trigger rect. */
  anchorPoint?: { x: number; y: number } | null;
  buttonClassName?: string;
  header?: ReactNode;
  headerClassName?: string;
  renderHeader?: (close: () => void) => ReactNode;
  followAnchor?: boolean;
  openOnHover?: boolean;
  onOpenChange?: (open: boolean) => void;
  onTriggerClick?: () => void;
  open?: boolean;
  initialFocusIndex?: number;
  placement?: MenuPlacement;
  iconClassName?: string;
  itemClassName?: string;
  items?: ActionMenuItem[];
  label: string;
  menuClassName?: string;
  sections?: MenuSection[];
  separatorClassName?: string;
  trigger?: ReactNode;
  triggerTestId?: string;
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

  function cancelHoverClose() {
    if (hoverCloseTimer.current !== undefined) {
      clearTimeout(hoverCloseTimer.current);
      hoverCloseTimer.current = undefined;
    }
  }
  function closeMenu() {
    cancelHoverClose();
    setActiveSubmenu(null);
    setSubmenuFocusSeq(0);
    setOpen(false);
  }
  function selectItem(item: ActionMenuItem, restoreFocus: boolean) {
    if (!item.keepOpen) {
      closeMenu();
      if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
    }
    item.onSelect?.(closeMenu);
  }
  const closeMenuFromListener = useEffectEvent(closeMenu);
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
  useEffect(() => () => cancelHoverClose(), []);

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const anchorRect = anchorPoint
        ? ({
            bottom: anchorPoint.y,
            height: 0,
            left: anchorPoint.x,
            right: anchorPoint.x,
            toJSON: () => ({}),
            top: anchorPoint.y,
            width: 0,
            x: anchorPoint.x,
            y: anchorPoint.y,
          } as DOMRect)
        : triggerRef.current?.getBoundingClientRect();
      if (!anchorRect) return;
      const effectivePlacement = anchorPoint ? "bottom-start" : placement;
      const next = computeMenuPosition(
        anchorRect,
        menuSize(menuRef.current),
        effectivePlacement,
      );
      setPosition(next);
      setMenuSide(
        effectivePlacement === "right-start"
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
    const preferred = itemRefs.current[initialFocusIndex];
    const target =
      preferred && !preferred.disabled
        ? preferred
        : itemRefs.current.find((item) => item && !item.disabled);
    target?.focus({ preventScroll: true });
  }, [open, focusOnOpen, initialFocusIndex, menuItems.length]);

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
        closeMenuFromListener();
      }
    };
    const closeOnViewportLayoutChange = (event?: Event) => {
      if (followAnchor) return;
      if (event?.type === "scroll" && !isViewportScrollTarget(event.target)) {
        return;
      }
      closeMenuFromListener();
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
        menuRef.current?.contains(event.target as Node) ||
        submenuRef.current?.contains(event.target as Node)
      ) {
        return;
      }
      event.preventDefault();
      closeMenuFromListener();
      if (!openOnHover) {
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", closeOnViewportLayoutChange);
    window.addEventListener("scroll", closeOnViewportLayoutChange, true);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", closeOnViewportLayoutChange);
      window.removeEventListener("scroll", closeOnViewportLayoutChange, true);
    };
  }, [open, followAnchor, openOnHover]);

  function focusHoveredItem(target: HTMLButtonElement) {
    if (target.disabled) return;
    if (
      menuRef.current?.contains(document.activeElement) ||
      submenuRef.current?.contains(document.activeElement)
    ) {
      target.focus({ preventScroll: true });
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeMenu();
      triggerRef.current?.focus();
      return;
    }
    if (event.key === "Tab") {
      closeMenu();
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

  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        className={buttonClassName}
        data-testid={triggerTestId}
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
        type="button"
      >
        {trigger}
      </button>
      {open
        ? createPortal(
            <>
              {/* A hover-opened menu skips the scrim: it would cover the
                  trigger, fire pointerleave and close the menu in a loop. */}
              {openOnHover ? null : (
                <div
                  aria-hidden="true"
                  className="app-menu-scrim"
                  onPointerDown={() => closeMenu()}
                />
              )}
              {/* eslint-disable-next-line jsx-a11y/interactive-supports-focus -- composite widget: focus is managed on its child items */}
              <div
                aria-label={label}
                className={`town-dropdown-enter max-w-[calc(100vw-16px)] ${menuClassName}`}
                data-side={menuSide}
                onPointerEnter={cancelHoverClose}
                onPointerLeave={scheduleHoverClose}
                onKeyDown={handleKeyDown}
                ref={menuRef}
                role="menu"
                style={position}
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
                      {renderHeader ? renderHeader(closeMenu) : header}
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
                          <div className="px-2 pb-0.5 pt-1 text-[11px] font-medium leading-4 uppercase tracking-wide text-muted-foreground">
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
                              onCloseSubmenu={() => {
                                setActiveSubmenu(null);
                                setSubmenuFocusSeq(0);
                              }}
                              onHoverFocus={focusHoveredItem}
                              onOpenSubmenu={(focusFirstChild) => {
                                setActiveSubmenu(index);
                                setSubmenuFocusSeq((seq) =>
                                  focusFirstChild ? seq + 1 : 0,
                                );
                              }}
                              onSelect={() => selectItem(item, true)}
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
                  onClose={closeMenu}
                  onSelect={selectItem}
                  onHoverFocus={focusHoveredItem}
                  onPointerEnter={cancelHoverClose}
                  onPointerLeave={scheduleHoverClose}
                  parentMenu={menuRef.current}
                  parentPosition={position}
                  ref={submenuRef}
                />
              ) : null}
            </>,
            // A modal dialog makes everything outside it inert, so a menu for a
            // trigger inside one stays in the dialog to be visible and clickable.
            triggerRef.current?.closest("dialog[open]") ?? document.body,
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
  onCloseSubmenu,
  onHoverFocus,
  onOpenSubmenu,
  onSelect,
  ref,
  separatorClassName,
  submenuOpen,
}: {
  className: string;
  hasIcons: boolean;
  iconClassName: string;
  item: ActionMenuItem;
  onCloseSubmenu: () => void;
  onHoverFocus: (target: HTMLButtonElement) => void;
  onOpenSubmenu: (focusFirstChild: boolean) => void;
  onSelect: () => void;
  ref: Ref<HTMLButtonElement>;
  separatorClassName: string;
  submenuOpen: boolean;
}) {
  return (
    <div>
      {item.separatorBefore ? (
        <div className={separatorClassName} role="separator" />
      ) : null}
      <button
        aria-expanded={item.children ? submenuOpen : undefined}
        aria-haspopup={item.children ? "menu" : undefined}
        className={`${className} ${
          item.danger ? "text-destructive" : "text-foreground"
        }`}
        data-voice-risk={item.voiceRisk}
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
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") onHoverFocus(event.currentTarget);
          if (item.children) onOpenSubmenu(false);
          else onCloseSubmenu();
        }}
        aria-checked={item.checked}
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
            <span className="min-w-0 truncate" title={item.label}>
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
                  : "text-muted-foreground"
              }`}
              role={item.descriptionTone === "danger" ? "alert" : undefined}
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

  const hasIcons = items.some((child) => child.icon !== undefined);

  return (
    // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- composite widget: focus is managed on its child items
    <div
      aria-label={label}
      className="app-popover-card workspace-scrollbar fixed z-[101] max-h-[min(28rem,calc(100dvh-16px))] min-w-[200px] max-w-[280px] overflow-y-auto overscroll-contain p-1"
      onKeyDown={(event) => {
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
      {items.map((child) => (
        <div key={child.id ?? child.label}>
          {child.separatorBefore ? (
            <div
              className="-mx-1 my-1 border-t border-border"
              role="separator"
            />
          ) : null}
          <button
            className={`flex min-h-9 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50 ${
              child.danger ? "text-destructive" : "text-foreground"
            }`}
            data-voice-risk={child.voiceRisk}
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
            aria-checked={child.checked}
            role={child.checked !== undefined ? "menuitemradio" : "menuitem"}
            tabIndex={-1}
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
              <span className="block min-w-0 truncate" title={child.label}>
                {child.label}
              </span>
              {child.description ? (
                <span
                  className={`block truncate text-[11px] leading-4 ${
                    child.descriptionTone === "danger"
                      ? "text-app-danger"
                      : "text-muted-foreground"
                  }`}
                  role={
                    child.descriptionTone === "danger" ? "alert" : undefined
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
      ))}
    </div>
  );
}
