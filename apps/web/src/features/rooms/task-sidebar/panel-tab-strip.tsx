import {
  useId,
  useLayoutEffect,
  useMemo,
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

import {
  isRightPanelTabAllowed,
  resolveLayoutPolicyFromContext,
} from "../interface-mode/layout-policy";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import { roomSurfaceMessages } from "../room-surface.messages";
import type { PanelCreateChoice } from "./panel-create-items";
import { panelCreateItems } from "./panel-create-items";
import { PanelTabContextMenu } from "./panel-tab-context-menu";
import { PanelTabGlyph } from "./panel-tab-icon";
import { resolvePanelCreateIcon } from "./panel-tab-icons";
import { documentTabHints, panelTabText } from "./panel-tab-label";
import {
  computeDragTargetIndex,
  computeDragTranslateOffsets,
  computeTabTooltipPosition,
  measureDragGeometry,
  type FloatingPosition,
  type PanelTabDragGeometry,
} from "./panel-tab-strip-helpers";
import type { PanelTab } from "./panel-tab-types";
import { sidePanelMessages as m } from "./side-panel.messages";

export type { PanelCreateChoice };

export type PanelTabStatus = "running" | "awaitingConfirm" | "failed";

type TabPresentation = "active" | "full" | "icon";

const standardLayouts = ["full", "active"] as const;
const documentLayouts = ["full", "documents", "short", "active"] as const;
type TabLayout = (typeof documentLayouts)[number] | "icon";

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

function usePanelTabLayout(
  stripRef: RefObject<HTMLUListElement | null>,
  launcherOpen: boolean,
  multipleDocuments: boolean,
) {
  const rowsRef = useRef<HTMLDivElement>(null);
  const layouts = multipleDocuments ? documentLayouts : standardLayouts;
  const [layout, setLayout] = useState<TabLayout>("active");

  // Intrinsic rows stay independent of the current layout. Font changes,
  // translations, status dots and the active close button all affect the fit.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    const rows = rowsRef.current?.children;
    if (!strip || !rows) return;
    const measure = () => {
      const available = strip.getBoundingClientRect().width;
      if (!available) {
        // A hidden strip can change selection and lose its document rows.
        setLayout("active");
        return;
      }
      setLayout(
        layouts.find(
          (_, index) => rows[index]!.getBoundingClientRect().width <= available,
        ) ?? "icon",
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    for (const row of rows) observer.observe(row);
    return () => observer.disconnect();
  }, [launcherOpen, layouts, stripRef]);

  return { rowsRef, layouts, layout };
}

export function PanelTabStrip({
  activeTabId,
  asButtons = false,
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
  asButtons?: boolean;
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
  const layoutPolicy = resolveLayoutPolicyFromContext(useInterfaceMode());
  const tooltipId = useId();
  const [tooltip, setTooltip] = useState<TabTooltipState | null>(null);
  const [contextMenu, setContextMenu] = useState<TabContextMenuState | null>(
    null,
  );
  const pointerDownTabRef = useRef<string | null>(null);
  const { scrollRef, preview, clearDrag, onDragOver, onDrop, onDragStart } =
    usePanelTabDrag({ onReorder, tabs });
  const hints = useMemo(() => documentTabHints(tabs), [tabs]);
  const multipleInactiveDocuments =
    tabs.filter((tab) => tab.id !== activeTabId && hints.has(tab.id)).length >=
    2;
  const { rowsRef, layouts, layout } = usePanelTabLayout(
    scrollRef,
    launcherOpen,
    multipleInactiveDocuments,
  );

  const entries = tabs.map((tab) => {
    const { label, name } = panelTabText(tab, t);
    const selected = tab.id === activeTabId;
    const hint = hints.get(tab.id);
    const text = (mode: TabLayout) => {
      if (mode === "full") return label;
      if (mode === "icon") return;
      if (selected) return name;
      if (mode === "documents" && hint) return label;
      if (mode === "short") return hint?.short;
    };
    return {
      tab,
      selected,
      label,
      text,
      status: statusByTabId[tab.id] ?? undefined,
    };
  });

  const visibleTooltip =
    tooltip &&
    !contextMenu &&
    !preview &&
    !launcherOpen &&
    (tooltip.tabId !== activeTabId || layout === "icon") &&
    tabs.some((candidate) => candidate.id === tooltip.tabId)
      ? tooltip
      : null;

  const visibleContextMenu =
    contextMenu &&
    !launcherOpen &&
    tabs.some((candidate) => candidate.id === contextMenu.tabId)
      ? contextMenu
      : null;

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
  )
    .filter((item) => isRightPanelTabAllowed(layoutPolicy, item.kind))
    .map((item) => ({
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

  const dragOffsets = preview
    ? computeDragTranslateOffsets(
        preview.geometry,
        preview.source,
        preview.target,
      )
    : null;

  return (
    <div
      className="flex min-h-11 shrink-0 items-center bg-sidebar pl-0.5"
      data-testid="panel-tab-toolbar"
    >
      <div className="flex min-w-0 flex-1 items-center gap-0.5">
        <div
          aria-hidden="true"
          className="pointer-events-none invisible absolute size-0 overflow-clip"
          ref={rowsRef}
        >
          {layouts.map((row) => (
            <div key={row} className="flex w-max gap-1">
              {entries.map(({ tab, selected, status, text }) =>
                text(row) === undefined ? (
                  <span key={tab.id} className="w-8" />
                ) : (
                  <span className="flex" key={tab.id}>
                    <span className={tabContentClass}>
                      <span className="w-[16px]" />
                      {status && <span className="size-1.5" />}
                      <span
                        data-label={text(row)}
                        className="before:content-[attr(data-label)]"
                      />
                    </span>
                    {selected && <span className="w-6" />}
                  </span>
                ),
              )}
            </div>
          ))}
        </div>
        {/* A list keeps voice commands scoped to these controls in either role. */}
        <ul
          aria-label={t(m.panelTabs)}
          className={`panel-tab-scroll flex min-w-0 flex-1 flex-wrap items-center ${layout === "icon" ? "gap-0" : "gap-1"}`}
          data-layout={layout}
          ref={scrollRef}
          role={asButtons ? "group" : "tablist"}
          onDragOver={onDragOver}
          onDrop={onDrop}
        >
          {entries.map(({ tab, selected, label, text, status }, index) => {
            const visibleLabel = text(layout);
            const presentation =
              visibleLabel === undefined
                ? "icon"
                : selected
                  ? "active"
                  : "full";
            return (
              <PanelTabStripItem
                canReorder={Boolean(onReorder)}
                documentMark={
                  layout === "icon" || multipleInactiveDocuments
                    ? hints.get(tab.id)?.mark
                    : undefined
                }
                index={index}
                isGhost={preview?.source === index}
                asButtons={asButtons}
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
        </ul>
        <ActionMenu
          buttonClassName="flex h-8 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          items={createItems}
          label={t(m.addPanelView)}
          placement="bottom-start"
          trigger={<Icon icon={PlusSignIcon} size={16} />}
        />
      </div>

      <div className="flex shrink-0 items-center justify-center gap-0.5 px-0.5">
        <button
          aria-label={resizeLabel}
          aria-pressed={maximized}
          className="panel-maximize-control flex h-8 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={onToggleMaximize}
          title={resizeLabel}
          type="button"
        >
          <Icon icon={resizeIcon} size={16} />
        </button>
        <button
          data-voice-close
          aria-label={hideLabel}
          className="flex h-8 w-7 items-center justify-center rounded-lg bg-card text-foreground shadow-outline transition-colors hover:bg-muted"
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

const tabContentClass =
  "flex items-center gap-1.5 px-2 text-xs font-medium leading-4 whitespace-nowrap";

function PanelTabStripItem({
  canReorder,
  documentMark,
  index,
  isGhost,
  asButtons,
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
  documentMark?: string;
  index: number;
  isGhost: boolean;
  asButtons: boolean;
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
  visibleLabel: string | undefined;
}) {
  const t = useT();
  const titleText = formatTabTitleWithStatus(label, status, t);
  const wrapperPresentationClass = selected
    ? "bg-popover text-foreground shadow-sm"
    : "text-muted-foreground hover:bg-muted hover:text-foreground";
  // Share spare room between icon targets. Six 24px targets and the
  // selected tab's 24px close action still fit in the 272px panel.
  const sizeClass =
    presentation !== "icon"
      ? "shrink-0"
      : selected
        ? "basis-12 max-w-14 grow"
        : "basis-6 max-w-8 grow";
  const buttonPresentationClass =
    presentation === "icon"
      ? "relative flex min-w-6 flex-1 items-center justify-center"
      : tabContentClass;
  const showTooltip = !selected || presentation === "icon";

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
    <li
      className={`group relative flex h-8 ${sizeClass} items-stretch rounded-full transition-colors motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-out ${isGhost ? "bg-app-hover outline outline-1 outline-dashed outline-app-focus [&>button]:opacity-25" : ""} ${wrapperPresentationClass}`}
      data-drag-placeholder={isGhost ? "true" : undefined}
      data-tab-presentation={presentation}
      role="presentation"
      style={
        offsetX !== undefined
          ? { transform: `translateX(${offsetX}px)` }
          : undefined
      }
    >
      <button
        aria-controls={`panel-view-${tab.id}`}
        aria-current={asButtons && selected ? "page" : undefined}
        aria-describedby={showingTooltip ? tooltipId : undefined}
        aria-label={label}
        aria-selected={asButtons ? undefined : selected}
        className={`${buttonPresentationClass} rounded-full focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-app-focus`}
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
          if (!showTooltip || pointerDownTabRef.current === tab.id) {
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
          if (!showTooltip) return;
          onShowTooltip({
            anchor: event.currentTarget,
            label,
            status,
            tabId: tab.id,
          });
        }}
        onMouseLeave={() => onHideTooltip(tab.id)}
        role={asButtons ? undefined : "tab"}
        tabIndex={asButtons ? undefined : selected ? 0 : -1}
        title={showingTooltip ? undefined : titleText}
        type="button"
      >
        <PanelTabGlyph size={16} tab={tab} />
        {presentation === "icon" && documentMark ? (
          <span
            aria-hidden="true"
            className="absolute bottom-0 right-0 flex size-3.5 items-center justify-center rounded-full bg-muted text-[10px] font-semibold leading-none text-foreground"
          >
            {documentMark}
          </span>
        ) : null}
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
        {presentation !== "icon" ? <span>{visibleLabel}</span> : null}
      </button>
      {selected ? (
        <button
          aria-label={t(m.closeTab, { title: label })}
          className="flex size-6 shrink-0 self-center items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-app-focus"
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
    </li>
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
      <span className="wrap-anywhere font-medium">{label}</span>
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
  onReorder,
  tabs,
}: {
  onReorder?: (tabId: string, targetId: string) => void;
  tabs: PanelTab[];
}) {
  const scrollRef = useRef<HTMLUListElement>(null);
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
  const onDragOver = (event: DragEvent<HTMLUListElement>) => {
    if (!draggedTab.current || !dragGeometry.current) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";

    const target = computeDragTargetIndex(
      dragGeometry.current.geometry,
      dragGeometry.current.source,
      event.clientX,
    );
    dropIndex.current = target;
    setPreview((current) =>
      current && current.target !== target ? { ...current, target } : current,
    );
  };
  const onDrop = (event: DragEvent<HTMLUListElement>) => {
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
    const geometry = measureDragGeometry(bounds);
    dragGeometry.current = { geometry, source: index };
    dropIndex.current = index;
    setPreview({ geometry, source: index, target: index });
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", tab.id);
  };
  return { scrollRef, preview, clearDrag, onDragOver, onDrop, onDragStart };
}
