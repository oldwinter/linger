import {
  CheckListIcon,
  ComputerTerminal01Icon,
  File01Icon,
  Files01Icon,
  Globe02Icon,
  InformationCircleIcon,
  MessageMultiple02Icon,
  Pulse01Icon,
  RoboticIcon,
  Settings01Icon,
  TimeScheduleIcon,
  WorkflowCircle06Icon,
} from "@hugeicons/core-free-icons";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { PanelEmptyState } from "./panel-empty-state";
import { resolvePanelCreateIcon, resolvePanelTabIcon } from "./panel-tab-icons";
import { PanelTabStrip } from "./panel-tab-strip";
import {
  computeDragTargetIndex,
  computeDragTranslateOffsets,
  getCollidingTabIds,
  measureDragGeometry,
} from "./panel-tab-strip-helpers";
import type { PanelTab } from "./panel-tab-types";

const tabs: PanelTab[] = [
  {
    id: "thread:msg-a",
    kind: "thread",
    anchorMessageId: "msg-a",
    title: "Alpha task",
    lastActivatedAt: 1,
  },
  {
    id: "file:doc-1",
    kind: "file",
    documentId: "doc-1",
    title: "notes.md",
    lastActivatedAt: 2,
  },
];

describe("PanelTabStrip", () => {
  it("renders an expanded active capsule and 32px icon-only inactive tabs with a launcher control", () => {
    const onActivate = vi.fn();
    const onCreate = vi.fn();
    render(
      <PanelTabStrip
        activeTabId="file:doc-1"
        launcherOpen={false}
        onActivate={onActivate}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={onCreate}
        onToggleMaximize={vi.fn()}
        tabs={tabs}
      />,
    );

    const tablist = screen.getByRole("tablist", { name: "Panel tabs" });
    const strip = tablist.parentElement?.parentElement;
    expect(strip).toHaveClass("h-11", "bg-sidebar", "pl-1");
    expect(strip).not.toHaveClass("border-b");
    expect(tablist.parentElement).not.toHaveClass("pl-1");
    expect(tablist).toHaveClass("overflow-x-auto", "overflow-y-hidden");
    expect(tablist).toHaveClass("items-center", "gap-1");

    const firstTab = within(tablist).getByRole("tab", { name: /Alpha task/ });
    const selectedTab = within(tablist).getByRole("tab", { name: /notes.md/ });
    expect(firstTab).toHaveAttribute("tabindex", "-1");
    expect(firstTab).toHaveAttribute("title", "Alpha task");
    expect(firstTab.parentElement).toHaveAttribute(
      "data-tab-presentation",
      "icon",
    );
    expect(firstTab.parentElement).toHaveClass(
      "size-8",
      "shrink-0",
      "rounded-full",
    );
    expect(firstTab.textContent).toBe("");
    expect(
      screen.queryByRole("button", { name: "Close Alpha task" }),
    ).toBeNull();

    expect(selectedTab).toHaveAttribute("tabindex", "0");
    expect(selectedTab).toHaveAttribute(
      "aria-controls",
      "panel-view-file:doc-1",
    );
    expect(selectedTab).toHaveAttribute("data-active", "true");
    expect(selectedTab.parentElement).toHaveAttribute(
      "data-tab-presentation",
      "active",
    );
    expect(selectedTab.parentElement).toHaveClass(
      "h-8",
      "min-w-[88px]",
      "max-w-44",
      "shrink",
      "rounded-full",
      "bg-popover",
      "shadow-sm",
    );
    expect(selectedTab.parentElement).not.toHaveClass(
      "min-w-[140px]",
      "max-w-[220px]",
    );
    expect(selectedTab).toHaveClass(
      "focus-visible:outline-none",
      "focus-visible:ring-1",
      "pl-2",
      "text-xs",
    );
    expect(selectedTab.textContent).toContain("notes.md");
    expect(selectedTab.querySelector("svg")).toHaveAttribute("width", "16");

    const closeActive = screen.getByRole("button", { name: "Close notes.md" });
    expect(closeActive).toHaveClass(
      "size-6",
      "focus-visible:outline-none",
      "focus-visible:ring-1",
      "focus-visible:ring-inset",
      "focus-visible:ring-app-focus",
    );

    const add = screen.getByRole("button", { name: "Add panel view" });
    const reset = screen.getByRole("button", { name: "Maximize sidebar" });
    expect(add.parentElement).toBe(tablist.parentElement);
    expect(add.previousElementSibling).toBe(tablist);
    expect(add).toHaveClass("size-8");
    expect(add.querySelector("svg")).toHaveAttribute("width", "16");
    expect(add.querySelector("svg")).toHaveAttribute("stroke-width", "2");
    expect(reset.parentElement).not.toBe(add.parentElement);
    expect(reset.parentElement).not.toHaveClass("border-l");
    expect(reset).toHaveClass("size-8");
    expect(reset.querySelector("svg")).toHaveAttribute("width", "16");

    const hide = screen.getByRole("button", { name: "Hide sidebar" });
    expect(hide).toHaveClass("size-8", "rounded-lg", "bg-card");
    expect(
      hide.querySelector('[data-testid="sidebar-visibility-fill"]'),
    ).toBeTruthy();

    firstTab.focus();
    fireEvent.keyDown(firstTab, { key: "ArrowRight" });
    expect(onActivate).toHaveBeenCalledWith("file:doc-1");
    expect(selectedTab).toHaveFocus();

    fireEvent.click(add);
    expect(screen.getByRole("menuitem", { name: "Files" })).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "Files" }));
    expect(onCreate).toHaveBeenCalledWith("file");
  });

  it("disambiguates same-group multi-instance tabs with compact labels while keeping Files library distinct from single documents", () => {
    const libraryTab: PanelTab = {
      id: "file:library",
      kind: "file",
      title: "Files",
      lastActivatedAt: 1,
    };
    const docOne: PanelTab = {
      id: "file:doc-1",
      kind: "file",
      documentId: "doc-1",
      title: "architecture.md",
      lastActivatedAt: 2,
    };
    const docTwo: PanelTab = {
      id: "file:doc-2",
      kind: "file",
      documentId: "doc-2",
      title: "release-notes.md",
      lastActivatedAt: 3,
    };
    const tasksTab: PanelTab = {
      id: "agentTasks:current",
      kind: "agentTasks",
      title: "Tasks",
      lastActivatedAt: 4,
    };

    // Case 1: 1 Files library + 1 single doc have distinct icons -> both collapse to pure icons when inactive.
    const { rerender } = render(
      <PanelTabStrip
        activeTabId={tasksTab.id}
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[libraryTab, docOne, tasksTab]}
      />,
    );

    expect(
      screen.getByRole("tab", { name: "Files" }).parentElement,
    ).toHaveAttribute("data-tab-presentation", "icon");
    expect(
      screen.getByRole("tab", { name: "architecture.md" }).parentElement,
    ).toHaveAttribute("data-tab-presentation", "icon");

    // Case 2: 1 Files library + 2 single docs -> single docs keep compact short labels, library stays pure icon.
    rerender(
      <PanelTabStrip
        activeTabId={docOne.id}
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[libraryTab, docOne, docTwo, tasksTab]}
      />,
    );

    expect(
      screen.getByRole("tab", { name: "Files" }).parentElement,
    ).toHaveAttribute("data-tab-presentation", "icon");
    expect(
      screen.getByRole("tab", { name: "architecture.md" }).parentElement,
    ).toHaveAttribute("data-tab-presentation", "active");
    const compactDoc = screen.getByRole("tab", { name: "release-notes.md" });
    expect(compactDoc.parentElement).toHaveAttribute(
      "data-tab-presentation",
      "compact",
    );
    expect(compactDoc.parentElement).toHaveClass("max-w-[92px]");
    expect(compactDoc.textContent).toContain("release-notes.md");
    expect(
      screen.queryByRole("button", { name: "Close release-notes.md" }),
    ).toBeNull();
    expect(
      screen.getByRole("tab", { name: "Tasks" }).parentElement,
    ).toHaveAttribute("data-tab-presentation", "icon");

    // Case 3: Agent tabs with distinct ActorAvatars stay icon-only even when multiple exist.
    const agentTabs: PanelTab[] = [
      {
        id: "agentInfo:actor-1",
        kind: "agentInfo",
        actorId: "actor-1",
        title: "Codex",
        lastActivatedAt: 1,
      },
      {
        id: "agentInfo:actor-2",
        kind: "agentInfo",
        actorId: "actor-2",
        title: "Reviewer",
        lastActivatedAt: 2,
      },
      {
        id: "agentActivity:actor-1",
        kind: "agentActivity",
        actorId: "actor-1",
        title: "Codex",
        lastActivatedAt: 3,
      },
      {
        id: "thread:t1",
        kind: "thread",
        anchorMessageId: "t1",
        title: "Thread A",
        lastActivatedAt: 4,
      },
      {
        id: "thread:t2",
        kind: "thread",
        anchorMessageId: "t2",
        title: "Thread B",
        lastActivatedAt: 5,
      },
    ];
    expect([...getCollidingTabIds(agentTabs)]).toEqual([
      "thread:t1",
      "thread:t2",
    ]);
  });

  it("maps every tab kind, launcher entry, and agent activity avatar badge to the upgraded 16px icons", () => {
    expect(resolvePanelTabIcon({ kind: "taskActivity" })).toEqual(Pulse01Icon);
    expect(resolvePanelTabIcon({ kind: "agentActivity" })).toEqual(Pulse01Icon);
    expect(resolvePanelTabIcon({ kind: "collaboration" })).toEqual(
      WorkflowCircle06Icon,
    );
    expect(resolvePanelTabIcon({ kind: "file" })).toEqual(Files01Icon);
    expect(resolvePanelTabIcon({ kind: "file", documentId: "doc-1" })).toEqual(
      File01Icon,
    );
    expect(resolvePanelTabIcon({ kind: "routines" })).toEqual(TimeScheduleIcon);
    expect(resolvePanelTabIcon({ kind: "thread" })).toEqual(
      MessageMultiple02Icon,
    );
    expect(resolvePanelTabIcon({ kind: "agentInfo" })).toEqual(RoboticIcon);
    expect(resolvePanelTabIcon({ kind: "agentTasks" })).toEqual(CheckListIcon);
    expect(resolvePanelTabIcon({ kind: "terminals" })).toEqual(
      ComputerTerminal01Icon,
    );
    expect(resolvePanelTabIcon({ kind: "roomSettings" })).toEqual(
      Settings01Icon,
    );
    expect(resolvePanelTabIcon({ kind: "roomInfo" })).toEqual(
      InformationCircleIcon,
    );
    expect(resolvePanelTabIcon({ kind: "url" })).toEqual(Globe02Icon);

    expect(resolvePanelCreateIcon("file")).toEqual(Files01Icon);
    expect(resolvePanelCreateIcon("routines")).toEqual(TimeScheduleIcon);
    expect(resolvePanelCreateIcon("collaboration")).toEqual(
      WorkflowCircle06Icon,
    );

    render(
      <PanelTabStrip
        activeTabId="agentActivity:actor-codex"
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[
          {
            id: "agentInfo:actor-codex",
            kind: "agentInfo",
            actorId: "actor-codex",
            title: "Codex",
            lastActivatedAt: 1,
          },
          {
            id: "agentActivity:actor-codex",
            kind: "agentActivity",
            actorId: "actor-codex",
            title: "Codex",
            lastActivatedAt: 2,
          },
          {
            id: "file:library",
            kind: "file",
            title: "Files",
            lastActivatedAt: 3,
          },
          {
            id: "file:doc-1",
            kind: "file",
            documentId: "doc-1",
            title: "spec.md",
            lastActivatedAt: 4,
          },
        ]}
      />,
    );

    const agentInfoTab = screen.getByRole("tab", { name: "Agent · Codex" });
    expect(
      agentInfoTab.querySelector('[data-panel-tab-icon="agentInfo-avatar"]'),
    ).toBeTruthy();
    expect(
      within(agentInfoTab).queryByTestId("panel-tab-activity-badge"),
    ).toBeNull();

    const agentActivityTab = screen.getByRole("tab", {
      name: "Activity · Codex",
    });
    const activityGlyph = agentActivityTab.querySelector(
      '[data-panel-tab-icon="agentActivity-avatar"]',
    );
    expect(activityGlyph).toBeTruthy();
    expect(activityGlyph).toHaveClass("mr-1");
    expect(agentActivityTab).toHaveClass("gap-1.5");
    expect(
      within(agentActivityTab).getByTestId("panel-tab-activity-badge"),
    ).toBeInTheDocument();

    // When agentActivity is an inactive icon-only tab, keep the avatar centered without label margin.
    const { unmount: unmountInactive } = render(
      <PanelTabStrip
        activeTabId="file:library"
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[
          {
            id: "agentActivity:actor-inactive",
            kind: "agentActivity",
            actorId: "actor-inactive",
            title: "InactiveAgent",
            lastActivatedAt: 1,
          },
          {
            id: "file:library",
            kind: "file",
            title: "Files",
            lastActivatedAt: 2,
          },
        ]}
      />,
    );
    const inactiveActivityTab = screen.getByRole("tab", {
      name: "Activity · InactiveAgent",
    });
    const inactiveActivityGlyph = inactiveActivityTab.querySelector(
      '[data-panel-tab-icon="agentActivity-avatar"]',
    );
    expect(inactiveActivityGlyph).toBeTruthy();
    expect(inactiveActivityGlyph).not.toHaveClass("mr-1");
    unmountInactive();

    expect(
      screen
        .getByRole("tab", { name: "Files" })
        .querySelector('[data-panel-tab-icon="files-collection"]'),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("tab", { name: "spec.md" })
        .querySelector('[data-panel-tab-icon="file-document"]'),
    ).toBeTruthy();
  });

  it("renders PanelEmptyState with the shared upgraded collection icons", () => {
    render(
      <PanelEmptyState
        documentCount={3}
        isDirectRoom={false}
        onCreate={vi.fn()}
        onOpenAgentInfo={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Files" })).toBeVisible();
    const more = screen.getByText("More views");
    expect(more.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(more);
    expect(more.closest("details")).toHaveAttribute("open");
    expect(screen.getByRole("button", { name: "Automations" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Collaboration" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Terminals" })).toBeVisible();
  });

  it("supports middle-click close and right-click context menu for Close tab and Close other tabs", () => {
    const onClose = vi.fn();
    const onCloseOthers = vi.fn();
    const threeTabs: PanelTab[] = [
      ...tabs,
      {
        id: "terminals:current",
        kind: "terminals",
        title: "Terminals",
        lastActivatedAt: 3,
      },
    ];
    render(
      <PanelTabStrip
        activeTabId="file:doc-1"
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={onClose}
        onCloseOthers={onCloseOthers}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={threeTabs}
      />,
    );

    const alphaTab = screen.getByRole("tab", { name: "Alpha task" });

    // Middle-click mouseDown prevents autoscroll and auxClick closes the tab.
    const prevented = fireEvent.mouseDown(alphaTab, { button: 1 });
    expect(prevented).toBe(false);
    fireEvent(
      alphaTab,
      new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 1,
      }),
    );
    expect(onClose).toHaveBeenCalledWith("thread:msg-a");
    onClose.mockClear();

    // Right-click opens accessible menu with Close tab and Close other tabs.
    fireEvent.contextMenu(alphaTab, { clientX: 120, clientY: 32 });
    const menu = screen.getByRole("menu", { name: "Actions for Alpha task" });
    expect(menu).toBeVisible();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Close tab" }));
    expect(onClose).toHaveBeenCalledWith("thread:msg-a");
    expect(screen.queryByRole("menu")).toBeNull();

    // Right-click -> Close other tabs invokes onCloseOthers with target tab ID.
    const terminalsTab = screen.getByRole("tab", { name: "Terminals" });
    fireEvent.contextMenu(terminalsTab, { clientX: 200, clientY: 32 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));
    expect(onCloseOthers).toHaveBeenCalledWith("terminals:current");

    // Keyboard Shift+F10 opens context menu and Escape dismisses + restores focus.
    fireEvent.keyDown(alphaTab, { key: "F10", shiftKey: true });
    expect(
      screen.getByRole("menu", { name: "Actions for Alpha task" }),
    ).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(alphaTab).toHaveFocus();
  });

  it("disables Close other tabs when only one tab is open and falls back to onClose when onCloseOthers is omitted", () => {
    const onClose = vi.fn();
    const onActivate = vi.fn();
    const { rerender } = render(
      <PanelTabStrip
        activeTabId={tabs[0]!.id}
        launcherOpen={false}
        onActivate={onActivate}
        onClose={onClose}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[tabs[0]!]}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("tab", { name: "Alpha task" }), {
      clientX: 80,
      clientY: 28,
    });
    expect(
      screen.getByRole("menuitem", { name: "Close other tabs" }),
    ).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });

    rerender(
      <PanelTabStrip
        activeTabId={tabs[0]!.id}
        launcherOpen={false}
        onActivate={onActivate}
        onClose={onClose}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={tabs}
      />,
    );
    fireEvent.contextMenu(screen.getByRole("tab", { name: "notes.md" }), {
      clientX: 120,
      clientY: 28,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));
    expect(onActivate).toHaveBeenCalledWith("file:doc-1");
    expect(onClose).toHaveBeenCalledWith("thread:msg-a");
  });

  it("renders status dots and shows rich tooltips with status text on hover for inactive tabs", () => {
    render(
      <PanelTabStrip
        activeTabId="file:doc-1"
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        statusByTabId={{
          "file:doc-1": "failed",
          "thread:msg-a": "running",
        }}
        tabs={tabs}
      />,
    );

    const inactiveStatus = screen.getByTestId("panel-tab-status-thread:msg-a");
    expect(inactiveStatus).toHaveClass(
      "absolute",
      "ring-2",
      "ring-sidebar",
      "bg-app-success",
    );
    const activeStatus = screen.getByTestId("panel-tab-status-file:doc-1");
    expect(activeStatus).toHaveClass("size-1.5", "bg-app-danger");
    expect(activeStatus).not.toHaveClass("absolute");

    const alphaTab = screen.getByRole("tab", { name: "Alpha task" });
    expect(alphaTab).toHaveAttribute("title", "Alpha task · Running");

    fireEvent.mouseEnter(alphaTab);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("Alpha task");
    expect(tooltip).toHaveTextContent("Running");
    expect(alphaTab).toHaveAttribute("aria-describedby", tooltip.id);

    fireEvent.mouseLeave(alphaTab);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("opens a create menu without replacing the active tab", () => {
    render(
      <PanelTabStrip
        activeTabId="file:doc-1"
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={tabs}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add panel view" }));
    expect(screen.getByRole("menu", { name: "Add panel view" })).toBeVisible();
  });

  it("closes the active tab from the strip", () => {
    const onClose = vi.fn();
    render(
      <PanelTabStrip
        activeTabId="thread:msg-a"
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={onClose}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={tabs}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Close Alpha task" }));
    expect(onClose).toHaveBeenCalledWith("thread:msg-a");
  });

  it("exposes Hide sidebar on the far right of the tab strip", () => {
    const onCollapse = vi.fn();
    render(
      <PanelTabStrip
        activeTabId="thread:msg-a"
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={onCollapse}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={tabs}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
    expect(onCollapse).toHaveBeenCalled();
  });

  it("renders the launcher as a dedicated compact toolbar", () => {
    const onToggleMaximize = vi.fn();
    const onCreate = vi.fn();
    render(
      <PanelTabStrip
        activeTabId={null}
        launcherOpen
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={onCreate}
        onToggleMaximize={onToggleMaximize}
        tabs={tabs}
      />,
    );

    const toolbar = screen.getByTestId("panel-launcher-toolbar");
    expect(toolbar).toHaveClass("h-11", "justify-end", "px-1");
    expect(toolbar).not.toHaveClass("border-b");
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Add panel view" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Maximize sidebar" }));
    expect(onToggleMaximize).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Hide sidebar" })).toHaveClass(
      "size-8",
      "rounded-lg",
      "bg-card",
    );
  });

  it("aligns the Add panel view popover to the start of the trigger so it stays inside the right panel", () => {
    render(
      <PanelTabStrip
        activeTabId={tabs[0]!.id}
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[tabs[0]!]}
      />,
    );

    const add = screen.getByRole("button", { name: "Add panel view" });
    vi.spyOn(add, "getBoundingClientRect").mockReturnValue({
      bottom: 44,
      height: 32,
      left: 720,
      right: 752,
      top: 12,
      width: 32,
      x: 720,
      y: 12,
      toJSON: () => ({}),
    });
    fireEvent.click(add);
    const menu = screen.getByRole("menu", { name: "Add panel view" });
    expect(Number.parseFloat(menu.style.left)).toBeGreaterThanOrEqual(720);
  });

  it("hides Collaboration in the Add panel view menu for 1:1 direct rooms", () => {
    const { rerender } = render(
      <PanelTabStrip
        activeTabId={tabs[0]!.id}
        includeAgentInfo={false}
        isDirectRoom={false}
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[tabs[0]!]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add panel view" }));
    expect(
      screen.getByRole("menuitem", { name: "Collaboration" }),
    ).toBeVisible();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // 1:1 direct room with an Agent hides Collaboration and shows Agent info.
    rerender(
      <PanelTabStrip
        activeTabId={tabs[0]!.id}
        includeAgentInfo
        isDirectRoom
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[tabs[0]!]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add panel view" }));
    expect(
      screen.queryByRole("menuitem", { name: "Collaboration" }),
    ).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Agent info" })).toBeVisible();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // 1:1 direct room with a Human hides both Collaboration and Agent info.
    rerender(
      <PanelTabStrip
        activeTabId={tabs[0]!.id}
        includeAgentInfo={false}
        isDirectRoom
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[tabs[0]!]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add panel view" }));
    expect(
      screen.queryByRole("menuitem", { name: "Collaboration" }),
    ).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Agent info" })).toBeNull();
  });

  it("computes accurate drag targets and translate offsets across mixed active-pill and 32px icon widths", () => {
    // Tab 0 (wide active pill: 140px), Tab 1 (icon: 32px), Tab 2 (icon: 32px), gap = 4px.
    const geometry = measureDragGeometry(
      [
        { left: 0, width: 140 },
        { left: 144, width: 32 },
        { left: 180, width: 32 },
      ],
      0,
    );
    expect(geometry.gap).toBe(4);
    expect(geometry.centers).toEqual([70, 160, 196]);

    // Dragging near the right interior edge of the wide active tab does not prematurely jump to slot 1.
    expect(computeDragTargetIndex(geometry, 0, 125)).toBe(0);
    expect(computeDragTargetIndex(geometry, 0, 160)).toBe(1);
    expect(computeDragTargetIndex(geometry, 0, 196)).toBe(2);

    // Moving wide tab 0 to slot 2 slides both icons left by 144px and places tab 0 at x=72 (zero gap/overlap).
    expect(computeDragTranslateOffsets(geometry, 0, 2)).toEqual([
      72, -144, -144,
    ]);

    // Dragging narrow tab 2 leftward past the center of wide tab 0 slides tab 0 and tab 1 right by 36px.
    expect(computeDragTargetIndex(geometry, 2, 165)).toBe(2);
    expect(computeDragTargetIndex(geometry, 2, 160)).toBe(1);
    expect(computeDragTargetIndex(geometry, 2, 70)).toBe(0);
    expect(computeDragTranslateOffsets(geometry, 2, 0)).toEqual([36, 36, -180]);
  });
});

it("scrolls with a mouse wheel and reorders only local tab drags", () => {
  const onReorder = vi.fn();
  render(
    <PanelTabStrip
      activeTabId={tabs[0]!.id}
      launcherOpen={false}
      onActivate={vi.fn()}
      onClose={vi.fn()}
      onCollapse={vi.fn()}
      onCreate={vi.fn()}
      onToggleMaximize={vi.fn()}
      onReorder={onReorder}
      tabs={tabs}
    />,
  );
  const strip = screen.getByRole("tablist");
  Object.defineProperties(strip, {
    scrollWidth: { value: 600 },
    clientWidth: { value: 200 },
  });
  fireEvent.wheel(strip, { deltaY: 80 });
  expect(strip.scrollLeft).toBe(80);
  fireEvent.wheel(strip, { deltaX: 30, deltaY: 2 });
  expect(strip.scrollLeft).toBe(110);
  fireEvent.wheel(strip, { deltaY: 50, ctrlKey: true });
  expect(strip.scrollLeft).toBe(110);
  const [first, second] = screen.getAllByRole("tab");
  // Simulate mixed widths: active capsule (140px) + inactive icon (32px), 4px gap.
  vi.spyOn(first!.parentElement!, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    right: 140,
    top: 0,
    bottom: 32,
    width: 140,
    height: 32,
    toJSON: () => ({}),
  });
  vi.spyOn(second!.parentElement!, "getBoundingClientRect").mockReturnValue({
    x: 144,
    y: 0,
    left: 144,
    right: 176,
    top: 0,
    bottom: 32,
    width: 32,
    height: 32,
    toJSON: () => ({}),
  });
  const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
  fireEvent.drop(second!, { dataTransfer });
  expect(onReorder).not.toHaveBeenCalled();
  fireEvent.dragStart(first!, { dataTransfer });
  const dragOverEvent = new MouseEvent("dragover", {
    bubbles: true,
    cancelable: true,
    clientX: 160,
  });
  Object.defineProperty(dragOverEvent, "dataTransfer", { value: dataTransfer });
  fireEvent(second!, dragOverEvent);
  expect(first!.parentElement).toHaveAttribute("data-drag-placeholder", "true");
  expect(first!.parentElement).toHaveStyle({ transform: "translateX(36px)" });
  expect(second!.parentElement).toHaveStyle({
    transform: "translateX(-144px)",
  });
  expect(onReorder).not.toHaveBeenCalled();
  fireEvent.drop(second!, { dataTransfer });
  expect(onReorder).toHaveBeenCalledWith(tabs[0]!.id, tabs[1]!.id);
  onReorder.mockClear();
  fireEvent.dragEnd(first!);
  expect(first!.parentElement).not.toHaveAttribute("data-drag-placeholder");
  fireEvent.drop(second!, { dataTransfer });
  expect(onReorder).not.toHaveBeenCalled();
  fireEvent.keyDown(first!, {
    key: "ArrowRight",
    altKey: true,
    shiftKey: true,
  });
  expect(onReorder).toHaveBeenCalledWith(tabs[0]!.id, tabs[1]!.id);
});

it("keeps the wheel listener stable across tab changes and removes it when hidden", () => {
  const props = {
    activeTabId: tabs[0]!.id,
    launcherOpen: false,
    onActivate: vi.fn(),
    onClose: vi.fn(),
    onCollapse: vi.fn(),
    onCreate: vi.fn(),
    onToggleMaximize: vi.fn(),
    tabs,
  };
  const { rerender, unmount } = render(<PanelTabStrip {...props} />);
  const strip = screen.getByRole("tablist");
  const add = vi.spyOn(strip, "addEventListener");
  const remove = vi.spyOn(strip, "removeEventListener");
  rerender(
    <PanelTabStrip
      {...props}
      activeTabId={tabs[1]!.id}
      tabs={[...tabs].reverse()}
    />,
  );
  expect(add).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  rerender(<PanelTabStrip {...props} launcherOpen />);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith("wheel", expect.any(Function));
  unmount();
  expect(remove).toHaveBeenCalledTimes(1);
});
