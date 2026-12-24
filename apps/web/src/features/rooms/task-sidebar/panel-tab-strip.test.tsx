import {
  Activity01Icon,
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
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { PanelEmptyState } from "./panel-empty-state";
import {
  PANEL_CREATE_ICONS,
  resolvePanelCreateIcon,
  resolvePanelTabIcon,
} from "./panel-tab-icons";
import { PanelTabStrip } from "./panel-tab-strip";
import {
  computeDragTargetIndex,
  computeDragTranslateOffsets,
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
    expect(strip).toHaveClass("min-h-11", "bg-sidebar", "pl-0.5");
    expect(strip).not.toHaveClass("border-b");
    expect(tablist.parentElement).not.toHaveClass("pl-1");
    expect(tablist).not.toHaveClass("overflow-x-auto");
    expect(tablist).toHaveClass("flex-wrap");
    expect(tablist).toHaveClass("items-center", "gap-1");

    const firstTab = within(tablist).getByRole("tab", { name: /Alpha task/ });
    const selectedTab = within(tablist).getByRole("tab", { name: /notes.md/ });
    expect(firstTab).toHaveAttribute("tabindex", "-1");
    expect(firstTab).toHaveAttribute("title", "Alpha task");
    expect(firstTab.parentElement).toHaveAttribute(
      "data-tab-presentation",
      "icon",
    );
    expect(firstTab).toHaveClass("min-w-6");
    expect(firstTab.parentElement).toHaveClass(
      "basis-6",
      "max-w-8",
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
      "shrink-0",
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
      "px-2",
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
    expect(add).toHaveClass("h-8", "w-7");
    expect(add.querySelector("svg")).toHaveAttribute("width", "16");
    expect(add.querySelector("svg")).toHaveAttribute("stroke-width", "2");
    expect(reset.parentElement).not.toBe(add.parentElement);
    expect(reset.parentElement).not.toHaveClass("border-l");
    expect(reset).toHaveClass("h-8", "w-7");
    expect(reset.querySelector("svg")).toHaveAttribute("width", "16");

    const hide = screen.getByRole("button", { name: "Hide sidebar" });
    expect(hide).toHaveClass("h-8", "w-7", "rounded-lg", "bg-card");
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

  it("measures all names, then keeps just the active name, then icons without losing the focused tab", () => {
    const observers = new Map<Element, () => void>();
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: () => void) {}
        observe(element: Element) {
          observers.set(element, this.callback);
        }
        disconnect = disconnect;
      },
    );
    try {
      const { rerender } = render(
        <PanelTabStrip
          activeTabId={tabs[1]!.id}
          launcherOpen={false}
          onActivate={vi.fn()}
          onClose={vi.fn()}
          onCollapse={vi.fn()}
          onCreate={vi.fn()}
          onToggleMaximize={vi.fn()}
          tabs={tabs}
        />,
      );
      const list = screen.getByRole("tablist");
      const [full, active] = [...observers.keys()].filter(
        (node) => node !== list,
      );
      const measure = (node: Element, width: number) =>
        vi
          .spyOn(node, "getBoundingClientRect")
          .mockReturnValue(new DOMRect(0, 0, width, 32));
      measure(full!, 234.5);
      measure(active!, 154);
      const resize = (width: number) => {
        measure(list, width);
        act(() => observers.get(list)!());
      };
      const [thread, file] = within(list).getAllByRole("tab");
      file!.focus();
      resize(234.5);
      expect(thread).toHaveTextContent("Alpha task");
      expect(file).toHaveTextContent("notes.md");
      expect(thread!.querySelector("svg")).toBeInTheDocument();
      expect(thread!.parentElement).toHaveAttribute(
        "data-tab-presentation",
        "full",
      );
      // A wider translation or font load can change the fit without a panel resize.
      measure(full!, 235);
      act(() => observers.get(full!)!());
      expect(thread!.textContent).toBe("");
      expect(file).toHaveTextContent("notes.md");
      resize(153.5);
      expect(file!.textContent).toBe("");
      expect(file).toHaveFocus();
      expect(file).toHaveAttribute("aria-selected", "true");
      expect(file).toHaveAccessibleName("notes.md");
      expect(file!.parentElement).toHaveClass("bg-popover");
      expect(
        screen.getByRole("button", { name: "Close notes.md" }),
      ).toBeVisible();
      fireEvent.mouseEnter(file!);
      expect(screen.getByRole("tooltip")).toHaveTextContent("notes.md");
      fireEvent.mouseLeave(file!);
      resize(400);
      expect(thread).toHaveTextContent("Alpha task");
      expect(file).toHaveFocus();
      rerender(
        <PanelTabStrip
          activeTabId={null}
          launcherOpen
          onActivate={vi.fn()}
          onClose={vi.fn()}
          onCollapse={vi.fn()}
          onCreate={vi.fn()}
          onToggleMaximize={vi.fn()}
          tabs={tabs}
        />,
      );
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps collapsed documents visually distinct without changing their accessible names or tooltips", () => {
    render(
      <PanelTabStrip
        activeTabId={tabs[0]!.id}
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[
          ...tabs,
          {
            ...tabs[1]!,
            id: "file:doc-2",
            documentId: "doc-2",
            title: "release-notes.md",
          },
        ]}
      />,
    );
    const marks = new Set<string>();
    for (const name of ["notes.md", "release-notes.md"]) {
      const doc = screen.getByRole("tab", { name });
      expect(doc.textContent).toBeTruthy();
      marks.add(doc.textContent);
      expect(doc).toHaveAttribute("title", name);
      fireEvent.focus(doc);
      expect(screen.getByRole("tooltip")).toHaveTextContent(name);
      fireEvent.blur(doc);
    }
    expect(marks.size).toBe(2);
  });

  it("uses the measured space for file names, then their differing text, then compact marks", ({
    onTestFinished,
  }) => {
    const observers = new Map<Element, () => void>();
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: () => void) {}
        observe(element: Element) {
          observers.set(element, this.callback);
        }
        disconnect() {}
      },
    );
    const docs = [
      "quarterly-release-alpha.md",
      "quarterly-release-beta.md",
    ].map((title, index) => ({
      ...tabs[1]!,
      title,
      id: `file:${index}`,
      documentId: String(index),
    }));
    const onActivate = vi.fn();
    const strip = (activeTabId: string) => (
      <PanelTabStrip
        activeTabId={activeTabId}
        launcherOpen={false}
        onActivate={onActivate}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[
          {
            id: "file:library",
            kind: "file",
            title: "Files",
            lastActivatedAt: 0,
          },
          { id: "agent", kind: "agentInfo", title: "Nova", lastActivatedAt: 1 },
          ...docs,
        ]}
      />
    );
    const { rerender } = render(strip("agent"));
    const list = screen.getByRole("tablist");
    const measure = (node: Element, width: number) =>
      vi
        .spyOn(node, "getBoundingClientRect")
        .mockReturnValue(new DOMRect(0, 0, width, 32));
    const resize = (width: number) => {
      measure(list, width);
      act(() => observers.get(list)!());
    };
    const [library, agent, first, second] = within(list).getAllByRole("tab");
    agent!.focus();
    const rows = [...observers.keys()].filter((node) => node !== list);
    rows.forEach((row, index) => measure(row, [600, 500, 350, 240][index]!));
    resize(500);
    expect(library!.textContent).toBe("");
    expect(agent).toHaveTextContent("Nova");
    expect(first).toHaveTextContent(docs[0]!.title);
    expect(second).toHaveTextContent(docs[1]!.title);
    resize(350);
    expect(first).toHaveTextContent("…alpha.md");
    expect(second).toHaveTextContent("…beta.md");
    for (const width of [349, 178]) {
      resize(width);
      expect(first!.textContent).toBeTruthy();
      expect(second!.textContent).toBeTruthy();
      expect(first!.textContent).not.toBe(second!.textContent);
      expect(first).toHaveAccessibleName(docs[0]!.title);
      expect(second).toHaveAccessibleName(docs[1]!.title);
      expect(agent).toHaveFocus();
      expect(
        screen.getByRole("button", { name: "Close Agent · Nova" }),
      ).toBeVisible();
    }
    resize(600);
    expect(library).toHaveTextContent("Files");
    expect(first).toHaveTextContent(docs[0]!.title);
    resize(350);
    expect(first).toHaveTextContent("alpha");
    expect(agent).toHaveFocus();

    fireEvent.keyDown(agent!, { key: "ArrowRight" });
    expect(first).toHaveFocus();
    expect(onActivate).toHaveBeenCalledWith(docs[0]!.id);
    resize(0);
    rerender(strip(docs[0]!.id));
    expect(list).toHaveAttribute("data-layout", "active");
    expect(first).toHaveFocus();
    expect(second!.textContent).toBe("");
    resize(178);
    fireEvent.keyDown(first!, { key: "ArrowRight" });
    expect(second).toHaveFocus();
    expect(onActivate).toHaveBeenLastCalledWith(docs[1]!.id);
    fireEvent.keyDown(second!, { key: "ArrowLeft" });
    expect(first).toHaveFocus();
  });

  it("uses distinct SVG paths for every panel kind and the document variant across entry points", () => {
    const glyphs = [...Object.values(PANEL_CREATE_ICONS), File01Icon];
    expect(new Set(glyphs.map((icon) => JSON.stringify(icon))).size).toBe(
      glyphs.length,
    );
    expect(resolvePanelTabIcon({ kind: "taskActivity" })).toEqual(
      Activity01Icon,
    );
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
    const agentActivityTab = screen.getByRole("tab", {
      name: "Activity · Codex",
    });
    for (const [button, kind, label] of [
      [agentInfoTab, "agentInfo", "Agent · Codex"],
      [agentActivityTab, "agentActivity", "Activity · Codex"],
    ] as const) {
      expect(button).toHaveAttribute("title", label);
      expect(
        button.querySelector(`[data-panel-tab-icon="${kind}"] svg`),
      ).toHaveAttribute("width", "16");
      expect(button.querySelector("img")).toBeNull();
    }
    expect(agentInfoTab.querySelector("svg")!.innerHTML).not.toEqual(
      agentActivityTab.querySelector("svg")!.innerHTML,
    );
    fireEvent.mouseEnter(agentInfoTab);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Agent · Codex");
    fireEvent.mouseLeave(agentInfoTab);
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
    const geometry = measureDragGeometry([
      { left: 0, width: 140 },
      { left: 144, width: 32 },
      { left: 180, width: 32 },
    ]);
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

it("leaves wheel input alone and reorders only local tab drags", () => {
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
  expect(fireEvent.wheel(strip, { deltaY: 80 })).toBe(true);
  expect(strip.scrollLeft).toBe(0);
  fireEvent.wheel(strip, { deltaX: 30, deltaY: 2 });
  expect(strip.scrollLeft).toBe(0);
  fireEvent.wheel(strip, { deltaY: 50, ctrlKey: true });
  expect(strip.scrollLeft).toBe(0);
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
