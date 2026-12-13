import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowExpand01Icon,
  ArrowShrink01Icon,
  Cancel01Icon,
  PlusSignIcon,
  SidebarRightIcon,
} from "@hugeicons/core-free-icons";
import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { roomSurfaceMessages } from "../room-surface.messages";
import type { PanelCreateChoice } from "./panel-create-items";
import { panelCreateItems } from "./panel-create-items";
import { PanelTabContextMenu } from "./panel-tab-context-menu";
import { PanelTabGlyph } from "./panel-tab-icon";
import { resolvePanelCreateIcon } from "./panel-tab-icons";
import { panelTabText } from "./panel-tab-label";
import {
  computeDragTargetIndex,
  computeDragTranslateOffsets,
  computeTabTooltipPosition,
  getCollidingTabIds,
  measureDragGeometry,
  type FloatingPosition,
  type PanelTabDragGeometry,
} from "./panel-tab-strip-helpers";
import type { PanelTab } from "./panel-tab-types";
import { sidePanelMessages as m } from "./side-panel.messages";

export type { PanelCreateChoice };

export type PanelTabStatus = "running" | "awaitingConfirm" | "failed";

type TabPresentation = "active" | "compact" | "icon";

interface TabTooltipState {
  anchor: HTMLElement;
  label: string;
  status?: PanelTabStatus;
  tabId: string;
}

interface TabContextMenuState {
  anchor: HTMLElement;
  label: string;
  tabId: string;
  x: number;
  y: number;
}

function statusDotClass(status: PanelTabStatus): string {
  if (status === "failed") return "bg-app-danger";
  if (status === "awaitingConfirm") return "bg-app-warning";
  return "bg-app-success";
}

function statusLabel(status: PanelTabStatus, t: Translate): string {
  if (status === "failed") return t(m.tabStatusFailed);
  if (status === "awaitingConfirm") return t(m.tabStatusAwaitingConfirm);
  return t(m.tabStatusRunning);
}

function formatTabTitleWithStatus(
  label: string,
  status: PanelTabStatus | null | undefined,
  t: Translate,
): string {
  if (status === "failed") return t(m.tabTooltipFailed, { title: label });
  if (status === "awaitingConfirm") {
    return t(m.tabTooltipAwaitingConfirm, { title: label });
  }
  if (status === "running") return t(m.tabTooltipRunning, { title: label });
  return label;
}

export function PanelTabStrip({
  activeTabId,
  launcherOpen,
  includeAgentInfo = false,
  isDirectRoom = includeAgentInfo,
  maximized = false,
  onActivate,
  onClose,
  onCloseOthers,
  onReorder,
  onCollapse,
  onCreate,
  onToggleMaximize,
  statusByTabId = {},
  tabs,
}: {
  activeTabId: string | null;
  launcherOpen: boolean;
  includeAgentInfo?: boolean;
  isDirectRoom?: boolean;
  maximized?: boolean;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onCloseOthers?: (keepTabId: string) => void;
  onReorder?: (tabId: string, targetId: string) => void;
  onCollapse: () => void;
  onCreate: (choice: PanelCreateChoice) => void;
  onToggleMaximize: () => void;
  statusByTabId?: Record<string, PanelTabStatus | null | undefined>;
  tabs: PanelTab[];
}) {
  const t = useT();
  const tooltipId = useId();
  const [tooltip, setTooltip] = useState<TabTooltipState | null>(null);
  const [contextMenu, setContextMenu] = useState<TabContextMenuState | null>(
    null,
  );
  const pointerDownTabRef = useRef<string | null>(null);
  const { scrollRef, preview, clearDrag, onDragOver, onDrop, onDragStart } =
    usePanelTabDrag({ activeTabId, launcherOpen, onReorder, tabs });

  const visibleTooltip =
    tooltip &&
    !contextMenu &&
    !preview &&
    !launcherOpen &&
    tooltip.tabId !== activeTabId &&
    tabs.some((candidate) => candidate.id === tooltip.tabId)
      ? tooltip
      : null;

  const visibleContextMenu =
    contextMenu &&
    !launcherOpen &&
    tabs.some((candidate) => candidate.id === contextMenu.tabId)
      ? contextMenu
      : null;

  useEffect(() => {
    if (!activeTabId || launcherOpen) return;
    document
      .getElementById(`panel-tab-${activeTabId}`)
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeTabId, launcherOpen]);

  const dismissOverlays = () => {
    setTooltip(null);
    setContextMenu(null);
  };

  const handleCloseOthers = (keepTabId: string) => {
    if (onCloseOthers) {
      onCloseOthers(keepTabId);
      return;
    }
    if (keepTabId !== activeTabId) {
      onActivate(keepTabId);
    }
    for (const candidate of tabs) {
      if (candidate.id !== keepTabId) {
        onClose(candidate.id);
      }
    }
  };

  const resizeLabel = t(maximized ? m.restoreSidebar : m.maximizeSidebar);
  const hideLabel = t(roomSurfaceMessages.hideSidebar);
  const resizeIcon = maximized ? ArrowShrink01Icon : ArrowExpand01Icon;
  const createItems: ActionMenuItem[] = panelCreateItems(
    includeAgentInfo,
    isDirectRoom,
  ).map((item) => ({
    icon: <Icon icon={resolvePanelCreateIcon(item.kind)} size={14} />,
    label: t(item.label),
    onSelect: () => onCreate(item.kind),
  }));

  if (launcherOpen) {
    return (
      <div
        className="flex h-11 shrink-0 items-center justify-end bg-sidebar px-1"
        data-testid="panel-launcher-toolbar"
      >
        <div className="flex items-center gap-0.5">
          <button
            aria-label={resizeLabel}
            aria-pressed={maximized}
            className="panel-maximize-control flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            onClick={onToggleMaximize}
            title={resizeLabel}
            type="button"
          >
            <Icon icon={resizeIcon} size={16} />
          </button>
          <button
            data-voice-close
            aria-label={hideLabel}
            className="flex size-8 items-center justify-center rounded-lg bg-card text-foreground shadow-outline transition-colors hover:bg-muted"
            onClick={onCollapse}
            title={hideLabel}
            type="button"
          >
            <SidebarVisibilityIcon />
          </button>
        </div>
      </div>
    );
  }

  const collidingTabIds = getCollidingTabIds(tabs);
  const dragOffsets = preview
    ? computeDragTranslateOffsets(
        preview.geometry,
        preview.source,
        preview.target,
      )
    : null;

  return (
    <div
      className="flex h-11 shrink-0 items-center bg-sidebar pl-1"
      data-testid="panel-tab-toolbar"
    >
      <div className="flex min-w-0 flex-1 items-center gap-0.5">
        {/* eslint-disable-next-line jsx-a11y/interactive-supports-focus -- composite widget: focus is managed on its child items */}
        <div
          aria-label={t(m.panelTabs)}
          className="panel-tab-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden pr-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          ref={scrollRef}
          role="tablist"
          onDragOver={onDragOver}
          onDrop={onDrop}
          onScroll={() => setTooltip(null)}
        >
          {tabs.map((tab, index) => {
            const selected = tab.id === activeTabId;
            const presentation: TabPresentation = selected
              ? "active"
              : collidingTabIds.has(tab.id)
                ? "compact"
                : "icon";
            const status = statusByTabId[tab.id] ?? undefined;
            const { label, name: visibleLabel } = panelTabText(tab, t);
            return (
              <PanelTabStripItem
                canReorder={Boolean(onReorder)}
                index={index}
                isGhost={preview?.source === index}
                key={tab.id}
                label={label}
                offsetX={dragOffsets?.[index]}
                onActivate={onActivate}
                onClose={onClose}
                onDismissOverlays={dismissOverlays}
                onDragEnd={clearDrag}
                onDragStart={onDragStart}
                onHideTooltip={(tabId) =>
                  setTooltip((current) =>
                    current?.tabId === tabId ? null : current,
                  )
                }
                onOpenContextMenu={(menu) => {
                  setTooltip(null);
                  setContextMenu(menu);
                }}
                onReorder={onReorder}
                onShowTooltip={(nextTooltip) => {
                  if (preview || contextMenu) return;
                  setTooltip(nextTooltip);
                }}
                pointerDownTabRef={pointerDownTabRef}
                presentation={presentation}
                selected={selected}
                showingTooltip={visibleTooltip?.tabId === tab.id}
                status={status}
                tab={tab}
                tabs={tabs}
                tooltipId={tooltipId}
                visibleLabel={visibleLabel}
              />
            );
          })}
        </div>
        <ActionMenu
          buttonClassName="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          items={createItems}
          label={t(m.addPanelView)}
          placement="bottom-start"
          trigger={<Icon icon={PlusSignIcon} size={16} />}
        />
      </div>

      <div className="flex shrink-0 items-center justify-center gap-0.5 px-1">
        <button
          aria-label={resizeLabel}
          aria-pressed={maximized}
          className="panel-maximize-control flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={onToggleMaximize}
          title={resizeLabel}
          type="button"
        >
          <Icon icon={resizeIcon} size={16} />
        </button>
        <button
          data-voice-close
          aria-label={hideLabel}
          className="flex size-8 items-center justify-center rounded-lg bg-card text-foreground shadow-outline transition-colors hover:bg-muted"
          onClick={onCollapse}
          title={hideLabel}
          type="button"
        >
          <SidebarVisibilityIcon />
        </button>
      </div>

      {visibleTooltip ? (
        <PanelTabTooltip
          anchor={visibleTooltip.anchor}
          id={tooltipId}
          label={visibleTooltip.label}
          status={visibleTooltip.status}
        />
      ) : null}

      {visibleContextMenu ? (
        <PanelTabContextMenu
          anchor={visibleContextMenu.anchor}
          ariaLabel={t(m.tabActionsMenu, { title: visibleContextMenu.label })}
          canCloseOthers={tabs.length > 1}
          onCloseMenu={() => setContextMenu(null)}
          onCloseOthers={() => handleCloseOthers(visibleContextMenu.tabId)}
          onCloseTab={() => onClose(visibleContextMenu.tabId)}
          x={visibleContextMenu.x}
          y={visibleContextMenu.y}
        />
      ) : null}
    </div>
  );
}

function PanelTabStripItem({
  canReorder,
  index,
  isGhost,
  label,
  offsetX,
  onActivate,
  onClose,
  onDismissOverlays,
  onDragEnd,
  onDragStart,
  onHideTooltip,
  onOpenContextMenu,
  onReorder,
  onShowTooltip,
  pointerDownTabRef,
  presentation,
  selected,
  showingTooltip,
  status,
  tab,
  tabs,
  tooltipId,
  visibleLabel,
}: {
  canReorder: boolean;
  index: number;
  isGhost: boolean;
  label: string;
  offsetX: number | undefined;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onDismissOverlays: () => void;
  onDragEnd: () => void;
  onDragStart: (
    event: DragEvent<HTMLButtonElement>,
    tab: PanelTab,
    index: number,
  ) => void;
  onHideTooltip: (tabId: string) => void;
  onOpenContextMenu: (menu: TabContextMenuState) => void;
  onReorder?: (tabId: string, targetId: string) => void;
  onShowTooltip: (tooltip: TabTooltipState) => void;
  pointerDownTabRef: RefObject<string | null>;
  presentation: TabPresentation;
  selected: boolean;
  showingTooltip: boolean;
  status?: PanelTabStatus;
  tab: PanelTab;
  tabs: PanelTab[];
  tooltipId: string;
  visibleLabel: string;
}) {
  const t = useT();
  const titleText = formatTabTitleWithStatus(label, status, t);
  const wrapperPresentationClass =
    presentation === "active"
      ? "shrink min-w-[88px] max-w-44 bg-popover text-foreground shadow-sm"
      : presentation === "compact"
        ? "shrink min-w-16 max-w-[92px] bg-muted/50 text-muted-foreground shadow-outline hover:bg-muted hover:text-foreground"
        : "size-8 shrink-0 bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground";
  const buttonPresentationClass =
    presentation === "active"
      ? "flex min-w-0 flex-1 items-center gap-1.5 rounded-l-full pl-2 pr-0.5 text-left text-xs leading-4 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-app-focus"
      : presentation === "compact"
        ? "flex min-w-0 flex-1 items-center gap-1.5 rounded-full px-2 text-left text-xs leading-4 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-app-focus"
        : "flex size-full items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-app-focus";
  const badgeRingClassName =
    presentation === "active" ? "ring-popover" : "ring-sidebar";

  const handleAuxClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    onDismissOverlays();
    onClose(tab.id);
  };

  const handleContextMenu = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    onOpenContextMenu({
      anchor: event.currentTarget,
      label,
      tabId: tab.id,
      x: event.clientX,
      y: event.clientY,
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key === "ContextMenu" ||
      (event.shiftKey && event.key === "F10")
    ) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      onOpenContextMenu({
        anchor: event.currentTarget,
        label,
        tabId: tab.id,
        x: rect.left + rect.width / 2,
        y: rect.bottom + 4,
      });
      return;
    }
    const currentIndex = tabs.findIndex((candidate) => candidate.id === tab.id);
    if (
      event.altKey &&
      event.shiftKey &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      const target = tabs[currentIndex + (event.key === "ArrowLeft" ? -1 : 1)];
      event.preventDefault();
      if (target) onReorder?.(tab.id, target.id);
      return;
    }
    const nextIndex =
      event.key === "ArrowRight"
        ? (currentIndex + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (currentIndex - 1 + tabs.length) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : null;
    if (nextIndex == null || currentIndex < 0) return;
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    event.preventDefault();
    onDismissOverlays();
    document.getElementById(`panel-tab-${nextTab.id}`)?.focus();
    onActivate(nextTab.id);
  };

  return (
    <div
      className={`group relative flex h-8 items-stretch rounded-full transition-colors motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-out ${isGhost ? "bg-app-hover outline outline-1 outline-dashed outline-app-focus [&>button]:opacity-25" : ""} ${wrapperPresentationClass}`}
      data-drag-placeholder={isGhost ? "true" : undefined}
      data-tab-presentation={presentation}
      style={
        offsetX !== undefined
          ? { transform: `translateX(${offsetX}px)` }
          : undefined
      }
    >
      <button
        aria-controls={`panel-view-${tab.id}`}
        aria-describedby={showingTooltip ? tooltipId : undefined}
        aria-label={label}
        aria-selected={selected}
        className={buttonPresentationClass}
        data-active={selected ? "true" : undefined}
        draggable={canReorder}
        id={`panel-tab-${tab.id}`}
        onAuxClick={handleAuxClick}
        onBlur={() => onHideTooltip(tab.id)}
        onClick={() => {
          pointerDownTabRef.current = null;
          onDismissOverlays();
          onActivate(tab.id);
        }}
        onContextMenu={handleContextMenu}
        onDragEnd={onDragEnd}
        onDragStart={(event) => {
          onDismissOverlays();
          onDragStart(event, tab, index);
        }}
        onFocus={(event) => {
          if (selected || pointerDownTabRef.current === tab.id) {
            pointerDownTabRef.current = null;
            return;
          }
          onShowTooltip({
            anchor: event.currentTarget,
            label,
            status,
            tabId: tab.id,
          });
        }}
        onKeyDown={handleKeyDown}
        onMouseDown={(event) => {
          pointerDownTabRef.current = tab.id;
          onHideTooltip(tab.id);
          if (event.button === 1) {
            // Prevent browser autoscroll on middle-click before auxclick closes the tab.
            event.preventDefault();
          }
        }}
        onMouseEnter={(event) => {
          if (selected) return;
          onShowTooltip({
            anchor: event.currentTarget,
            label,
            status,
            tabId: tab.id,
          });
        }}
        onMouseLeave={() => onHideTooltip(tab.id)}
        role="tab"
        tabIndex={selected ? 0 : -1}
        title={showingTooltip ? undefined : titleText}
        type="button"
      >
        <PanelTabGlyph
          badgeRingClassName={badgeRingClassName}
          hasLabel={presentation !== "icon"}
          name={visibleLabel}
          size={16}
          tab={tab}
        />
        {status && presentation === "icon" ? (
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute right-1 top-1 size-1.5 rounded-full ring-2 ring-sidebar ${statusDotClass(status)}`}
            data-tab-status={status}
            data-testid={`panel-tab-status-${tab.id}`}
          />
        ) : null}
        {status && presentation !== "icon" ? (
          <span
            aria-hidden="true"
            className={`size-1.5 shrink-0 rounded-full ${statusDotClass(status)}`}
            data-tab-status={status}
            data-testid={`panel-tab-status-${tab.id}`}
          />
        ) : null}
        {presentation !== "icon" ? (
          <span className="min-w-0 flex-1 truncate font-medium">
            {visibleLabel}
          </span>
        ) : null}
      </button>
      {selected ? (
        <button
          aria-label={t(m.closeTab, { title: label })}
          className="mr-1 flex size-6 shrink-0 self-center items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-app-focus"
          data-voice-close
          onClick={() => {
            onDismissOverlays();
            onClose(tab.id);
          }}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      ) : null}
    </div>
  );
}

function PanelTabTooltip({
  anchor,
  id,
  label,
  status,
}: {
  anchor: HTMLElement;
  id: string;
  label: string;
  status?: PanelTabStatus;
}) {
  const t = useT();
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<FloatingPosition>(() =>
    computeTabTooltipPosition(
      anchor.getBoundingClientRect(),
      { height: 24, width: 120 },
      { height: window.innerHeight, width: window.innerWidth },
    ),
  );

  useLayoutEffect(() => {
    const updatePosition = () => {
      const tooltipEl = tooltipRef.current;
      const bounds = tooltipEl?.getBoundingClientRect();
      const size = {
        height: tooltipEl?.offsetHeight || bounds?.height || 24,
        width: tooltipEl?.offsetWidth || bounds?.width || 120,
      };
      const next = computeTabTooltipPosition(
        anchor.getBoundingClientRect(),
        size,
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
    if (tooltipRef.current) observer?.observe(tooltipRef.current);
    return () => observer?.disconnect();
  }, [anchor, label, status]);

  const portalContainer = anchor.closest("dialog[open]") ?? document.body;

  return createPortal(
    <div
      className="town-tooltip-enter pointer-events-none fixed z-[100] flex max-w-60 items-center gap-1.5 rounded-md bg-primary px-2 py-1 text-xs leading-4 text-primary-foreground shadow-md"
      data-side={position.side}
      data-testid="panel-tab-tooltip"
      id={id}
      ref={tooltipRef}
      role="tooltip"
      style={{ left: position.left, top: position.top }}
    >
      <span className="truncate font-medium">{label}</span>
      {status ? (
        <span className="inline-flex shrink-0 items-center gap-1 opacity-85">
          <span
            aria-hidden="true"
            className={`size-1.5 rounded-full ${statusDotClass(status)}`}
          />
          <span>{statusLabel(status, t)}</span>
        </span>
      ) : null}
    </div>,
    portalContainer,
  );
}

function SidebarVisibilityIcon() {
  return (
    <span aria-hidden="true" className="relative size-4 shrink-0">
      <Icon className="absolute inset-0" icon={SidebarRightIcon} size={16} />
      <span
        className="absolute bottom-[2px] right-[2px] top-[2px] w-1 rounded-r-[1px] bg-current"
        data-testid="sidebar-visibility-fill"
      />
    </span>
  );
}

function usePanelTabDrag({
  activeTabId,
  launcherOpen,
  onReorder,
  tabs,
}: {
  activeTabId: string | null;
  launcherOpen: boolean;
  onReorder?: (tabId: string, targetId: string) => void;
  tabs: PanelTab[];
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const draggedTab = useRef<string | null>(null);
  const [preview, setPreview] = useState<{
    geometry: PanelTabDragGeometry;
    source: number;
    target: number;
  } | null>(null);
  const dragGeometry = useRef<{
    geometry: PanelTabDragGeometry;
    source: number;
  } | null>(null);
  const dropIndex = useRef<number | null>(null);
  const clearDrag = () => {
    draggedTab.current = null;
    dragGeometry.current = null;
    dropIndex.current = null;
    setPreview(null);
  };
  useEffect(() => {
    const strip = scrollRef.current;
    if (!strip) return;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || strip.scrollWidth <= strip.clientWidth) return;
      const delta =
        Math.abs(event.deltaX) > Math.abs(event.deltaY)
          ? event.deltaX
          : event.deltaY;
      const scale =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? strip.clientWidth
            : 1;
      strip.scrollLeft += delta * scale;
      event.preventDefault();
    };
    strip.addEventListener("wheel", wheel, { passive: false });
    return () => strip.removeEventListener("wheel", wheel);
  }, [launcherOpen]);
  useEffect(() => {
    const strip = scrollRef.current;
    const active = strip?.querySelector<HTMLElement>(
      '[aria-selected="true"]',
    )?.parentElement;
    if (!strip || !active) return;
    const bounds = strip.getBoundingClientRect();
    const tabBounds = active.getBoundingClientRect();
    if (tabBounds.left < bounds.left)
      strip.scrollLeft += tabBounds.left - bounds.left;
    else if (tabBounds.right > bounds.right)
      strip.scrollLeft += tabBounds.right - bounds.right;
  }, [activeTabId, launcherOpen]);
  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!draggedTab.current || !dragGeometry.current) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const strip = event.currentTarget;
    const bounds = strip.getBoundingClientRect();
    if (event.clientX < bounds.left + 32) strip.scrollLeft -= 20;
    else if (event.clientX > bounds.right - 32) strip.scrollLeft += 20;
    const x = event.clientX + strip.scrollLeft;
    const target = computeDragTargetIndex(
      dragGeometry.current.geometry,
      dragGeometry.current.source,
      x,
    );
    dropIndex.current = target;
    setPreview((current) =>
      current && current.target !== target ? { ...current, target } : current,
    );
  };
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!draggedTab.current) return;
    event.preventDefault();
    const target = tabs[dropIndex.current ?? -1];
    if (target && target.id !== draggedTab.current)
      onReorder?.(draggedTab.current, target.id);
    clearDrag();
  };
  const onDragStart = (
    event: DragEvent<HTMLButtonElement>,
    tab: PanelTab,
    index: number,
  ) => {
    draggedTab.current = tab.id;
    const strip = scrollRef.current!;
    const bounds = Array.from(strip.children).map((child) =>
      child.getBoundingClientRect(),
    );
    const geometry = measureDragGeometry(bounds, strip.scrollLeft);
    dragGeometry.current = { geometry, source: index };
    dropIndex.current = index;
    setPreview({ geometry, source: index, target: index });
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", tab.id);
  };
  return { scrollRef, preview, clearDrag, onDragOver, onDrop, onDragStart };
}
