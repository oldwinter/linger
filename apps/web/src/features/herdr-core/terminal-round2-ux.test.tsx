import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { defineGlobalProperty } from "@/test/global-properties";

import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import { LaunchTerminalDialog } from "./launch-terminal-dialog";
import { LazyXtermView } from "./lazy-xterm-view";
import {
  DEFAULT_XTERM_FONT_SIZE,
  XTERM_FONT_SIZE_STORAGE_KEY,
} from "./terminal-fonts";
import { addPane, emptyLayout, paneFor } from "./terminal-layout";
import {
  createMockClient,
  deferred,
  FakeWebSocket,
  sampleTerminal,
} from "./terminal-test-fixtures";
import { terminalIdentity } from "./terminal-project";
import * as fonts from "./terminal-fonts";
import { TerminalWorkspace } from "./terminal-workspace";
import { XTERM_FONT_FAMILY } from "./xterm-theme";

const mockTerminalState = {
  instances: [] as Array<{
    options: { fontSize?: number; fontFamily?: string; theme?: unknown };
    unicode: { activeVersion: string };
    selection: string;
    cleared: number;
    selectedAll: number;
    pasted: string[];
    customKeyHandler: ((event: KeyboardEvent) => boolean) | null;
  }>,
  searchCalls: [] as Array<{
    dir: "next" | "prev";
    term: string;
    opts?: Record<string, unknown>;
  }>,
  searchCleared: 0,
  resultListener: null as
    | ((event: { resultIndex: number; resultCount: number }) => void)
    | null,
};

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    cols: number;
    rows: number;
    textarea: HTMLTextAreaElement | undefined;
    options: { fontSize?: number; fontFamily?: string; theme?: unknown };
    unicode = { activeVersion: "6" };
    selection = "";
    cleared = 0;
    selectedAll = 0;
    pasted: string[] = [];
    customKeyHandler: ((event: KeyboardEvent) => boolean) | null = null;

    constructor(
      opts: {
        cols?: number;
        rows?: number;
        fontSize?: number;
        fontFamily?: string;
        theme?: unknown;
      } = {},
    ) {
      this.cols = opts.cols ?? 80;
      this.rows = opts.rows ?? 24;
      this.options = {
        fontSize: opts.fontSize,
        fontFamily: opts.fontFamily,
        theme: opts.theme,
      };
      mockTerminalState.instances.push(this);
    }

    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      this.customKeyHandler = handler;
    }
    hasSelection() {
      return this.selection.length > 0;
    }
    getSelection() {
      return this.selection;
    }
    selectAll() {
      this.selectedAll += 1;
    }
    clear() {
      this.cleared += 1;
    }
    clearTextureAtlas() {}
    paste(text: string) {
      this.pasted.push(text);
    }
    open(container: HTMLElement) {
      const root = document.createElement("div");
      root.className = "xterm";
      const ta = document.createElement("textarea");
      ta.className = "xterm-helper-textarea";
      ta.addEventListener("keydown", (event) => {
        this.customKeyHandler?.(event);
      });
      root.appendChild(ta);
      container.appendChild(root);
      this.textarea = ta;
    }
    write() {}
    resize() {}
    focus() {
      this.textarea?.focus();
    }
    loadAddon() {}
    onData() {
      return { dispose: () => {} };
    }
    dispose() {}
  }
  return { Terminal: MockTerminal };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit() {}
  },
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));

vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class MockSearchAddon {
    findNext(term: string, opts?: Record<string, unknown>) {
      mockTerminalState.searchCalls.push({ dir: "next", term, opts });
      mockTerminalState.resultListener?.({ resultIndex: 0, resultCount: 3 });
      return true;
    }
    findPrevious(term: string, opts?: Record<string, unknown>) {
      mockTerminalState.searchCalls.push({ dir: "prev", term, opts });
      mockTerminalState.resultListener?.({ resultIndex: 2, resultCount: 3 });
      return true;
    }
    clearDecorations() {
      mockTerminalState.searchCleared += 1;
    }
    onDidChangeResults(
      cb: (event: { resultIndex: number; resultCount: number }) => void,
    ) {
      mockTerminalState.resultListener = cb;
      return {
        dispose: () => {
          mockTerminalState.resultListener = null;
        },
      };
    }
    dispose() {}
  },
}));

vi.mock("@xterm/addon-unicode11", () => ({
  Unicode11Addon: class MockUnicode11Addon {},
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@fontsource-variable/jetbrains-mono", () => ({}));

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  localStorage.clear();
  FakeWebSocket.instances.length = 0;
  mockTerminalState.instances.length = 0;
  mockTerminalState.searchCalls.length = 0;
  mockTerminalState.searchCleared = 0;
  mockTerminalState.resultListener = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderWithQuery(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

function withInterfaceMode(ui: ReactElement, simple: boolean) {
  return (
    <InterfaceContext
      value={{
        ComposerTools: () => null,
        Invitation: () => null,
        busy: false,
        choose: vi.fn(),
        completed: vi.fn(),
        createRoom: vi.fn(),
        direct: true,
        explore: vi.fn(),
        inChat: true,
        invitation: undefined,
        invite: vi.fn(),
        markExplored: vi.fn(),
        openActions: vi.fn(),
        openSearch: vi.fn(),
        openSettings: vi.fn(),
        pending: 0,
        preview: false,
        reason: undefined,
        request: undefined,
        returnToChat: vi.fn(),
        rooms: [],
        setRequest: vi.fn(),
        showExplore: false,
        simple,
      }}
    >
      {ui}
    </InterfaceContext>
  );
}

describe("Terminal Round 2 Lane 1: P1-B, P1-C, P1-D, and Proposal B", () => {
  it("P1-B & P1-C: opens right-click context menu, Cmd+F search bar, persists Cmd+=/-/0 font zoom, and enables Unicode 11 + bundled font stack", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const writeText = vi.fn(async () => undefined);
    const readText = vi.fn(async () => "pasted text");
    defineGlobalProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText, readText },
    });

    const onSplitHorizontal = vi.fn();
    const onSplitVertical = vi.fn();
    const onClosePane = vi.fn();
    const client = createMockClient();

    renderWithQuery(
      <LazyXtermView
        address="t1"
        canSplit
        client={client}
        interactive
        onClosePane={onClosePane}
        onSplitHorizontal={onSplitHorizontal}
        onSplitVertical={onSplitVertical}
      />,
    );

    await waitFor(() => expect(mockTerminalState.instances).toHaveLength(1));
    const term = mockTerminalState.instances[0]!;

    // P1-C: Unicode 11 activated & bundled JetBrains Mono + Symbols Nerd Font stack set.
    expect(term.unicode.activeVersion).toBe("11");
    expect(term.options.fontFamily).toBe(XTERM_FONT_FAMILY);
    expect(XTERM_FONT_FAMILY).toContain("JetBrains Mono Variable");
    expect(XTERM_FONT_FAMILY).toContain("Symbols Nerd Font Mono");
    expect(term.options.fontSize).toBe(DEFAULT_XTERM_FONT_SIZE);

    // P1-B: Right-click context menu opens with Copy (disabled when no selection), Paste, Find, Clear, Split, Close.
    const xtermView = screen.getByTestId("herdr-xterm-view");
    const canvasHost = xtermView.querySelector(".xterm")!.parentElement!;
    fireEvent.contextMenu(canvasHost, { clientX: 120, clientY: 160 });

    const menu = await screen.findByTestId("herdr-pane-context-menu");
    expect(
      within(menu).getByRole("menuitem", { name: /Copy/i }),
    ).toBeDisabled();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: /Split right/i }),
    );
    expect(onSplitHorizontal).toHaveBeenCalledOnce();

    act(() => FakeWebSocket.instances[0]!.emitOpen());
    readText.mockResolvedValueOnce("one\ntwo");
    fireEvent.contextMenu(canvasHost);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Paste/i }));
    await waitFor(() => expect(term.pasted).toEqual(["one\ntwo"]));
    const delayed = deferred<string>();
    readText.mockReturnValueOnce(delayed.promise);
    fireEvent.contextMenu(canvasHost);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Paste/i }));
    await act(async () => {
      FakeWebSocket.instances[0]!.emitMessage(
        JSON.stringify({ type: "attached", observe: true }),
      );
      delayed.resolve("stale");
    });
    expect(term.pasted).toEqual(["one\ntwo"]);
    fireEvent.contextMenu(canvasHost);
    expect(
      await screen.findByRole("menuitem", { name: /Paste/i }),
    ).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    act(() =>
      FakeWebSocket.instances[0]!.emitMessage(
        JSON.stringify({ type: "attached", observe: false }),
      ),
    );

    // With selection active, Copy copies to clipboard and Clear clears terminal.
    term.selection = "hello world";
    fireEvent.contextMenu(canvasHost, { clientX: 120, clientY: 160 });
    const menu2 = await screen.findByTestId("herdr-pane-context-menu");
    fireEvent.click(within(menu2).getByRole("menuitem", { name: /Copy/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("hello world"));

    fireEvent.contextMenu(canvasHost, { clientX: 120, clientY: 160 });
    const menu3 = await screen.findByTestId("herdr-pane-context-menu");
    fireEvent.click(
      within(menu3).getByRole("menuitem", { name: /Clear screen/i }),
    );
    expect(term.cleared).toBe(1);

    fireEvent.contextMenu(canvasHost, { clientX: 120, clientY: 160 });
    const menu4 = await screen.findByTestId("herdr-pane-context-menu");
    fireEvent.click(
      within(menu4).getByRole("menuitem", { name: /Close pane/i }),
    );
    expect(onClosePane).toHaveBeenCalledOnce();

    // P1-B: Cmd+F opens search bar, queries SearchAddon, displays match count, Escape closes cleanly.
    const textarea = xtermView.querySelector("textarea")!;
    fireEvent.keyDown(textarea, { key: "f", metaKey: true });
    const searchInput = await screen.findByTestId("herdr-xterm-search-input");
    // Right-clicking the nested terminal search <input> preserves the native context menu.
    const searchCtxEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 180,
      clientY: 60,
    });
    searchInput.dispatchEvent(searchCtxEvent);
    expect(searchCtxEvent.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("herdr-pane-context-menu")).toBeNull();

    // Shift+Right-Click on the terminal canvas also lets the native menu pass through.
    const shiftCtxEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 120,
      clientY: 160,
      shiftKey: true,
    });
    canvasHost.dispatchEvent(shiftCtxEvent);
    expect(shiftCtxEvent.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("herdr-pane-context-menu")).toBeNull();

    fireEvent.change(searchInput, { target: { value: "Powerline" } });
    await waitFor(() =>
      expect(screen.getByTestId("herdr-xterm-search-count")).toHaveTextContent(
        "1 / 3",
      ),
    );
    fireEvent.keyDown(searchInput, { key: "Enter", shiftKey: true });
    expect(
      mockTerminalState.searchCalls.some(
        (c) => c.dir === "prev" && c.term === "Powerline",
      ),
    ).toBe(true);
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(screen.queryByTestId("herdr-xterm-search-bar")).toBeNull();
    expect(mockTerminalState.searchCleared).toBeGreaterThan(0);

    // P1-B: Cmd+= / Cmd+- / Cmd+0 zooms font size and persists in localStorage.
    fireEvent.keyDown(textarea, { code: "Equal", key: "=", metaKey: true });
    fireEvent.keyDown(textarea, { code: "Equal", key: "=", metaKey: true });
    expect(term.options.fontSize).toBe(DEFAULT_XTERM_FONT_SIZE + 2);
    expect(localStorage.getItem(XTERM_FONT_SIZE_STORAGE_KEY)).toBe(
      String(DEFAULT_XTERM_FONT_SIZE + 2),
    );
    expect(screen.getByTestId("herdr-xterm-zoom-indicator")).toHaveTextContent(
      `${DEFAULT_XTERM_FONT_SIZE + 2}px`,
    );
    fireEvent.keyDown(textarea, { code: "Minus", key: "-", metaKey: true });
    expect(term.options.fontSize).toBe(DEFAULT_XTERM_FONT_SIZE + 1);
    fireEvent.keyDown(textarea, { code: "Digit0", key: "0", metaKey: true });
    expect(term.options.fontSize).toBe(DEFAULT_XTERM_FONT_SIZE);
    expect(localStorage.getItem(XTERM_FONT_SIZE_STORAGE_KEY)).toBe(
      String(DEFAULT_XTERM_FONT_SIZE),
    );
  });

  it("P1-D: auto-reconnects after MAX_RECONNECT_ATTEMPTS on window.online and probes stale sockets on system wake", async () => {
    vi.useFakeTimers();
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const client = createMockClient();

    renderWithQuery(<LazyXtermView address="t1" client={client} interactive />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Exhaust all 5 automatic reconnect attempts so phase lands in "closed".
    for (let i = 0; i < 6; i += 1) {
      act(() => {
        FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!.close();
      });
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
    }
    expect(FakeWebSocket.instances).toHaveLength(6);

    // Firing `window.online` recovers automatically without clicking Reconnect.
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(FakeWebSocket.instances).toHaveLength(7);
    const recoveredWs = FakeWebSocket.instances[6]!;
    act(() => {
      recoveredWs.emitOpen();
    });

    // Simulate OS sleep/wake (>15s wall-clock jump) on an open half-dead socket:
    // sends ping, waits 4s with no pong, closes zombie socket, and reconnects.
    const beforeWake = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(beforeWake + 30_000);
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    nowSpy.mockRestore();
    expect(
      recoveredWs.sent.some(
        (frame) => typeof frame === "string" && frame.includes('"type":"ping"'),
      ),
    ).toBe(true);

    // No pong arrives -> watchdog reconnects after 4s.
    await act(async () => {
      vi.advanceTimersByTime(4_100);
    });
    expect(FakeWebSocket.instances).toHaveLength(8);
  });

  it("P1-D: collapses pane toolbar chrome into a Raycast-style compact actions menu in narrow split panes", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    let roCallback:
      | ((entries: Array<{ contentRect: { width: number } }>) => void)
      | null = null;
    defineGlobalProperty(globalThis, "ResizeObserver", {
      configurable: true,
      value: class FakeResizeObserver {
        constructor(
          cb: (entries: Array<{ contentRect: { width: number } }>) => void,
        ) {
          roCallback = cb;
        }
        observe() {}
        disconnect() {}
      },
    });

    const left = sampleTerminal({
      address: "t-left",
      cwd: "/workspace/linger",
      name: "left-pane",
      labels: { "linger.work_item": "task-42" },
      pid: 101,
    });
    const right = sampleTerminal({
      address: "t-right",
      cwd: "/workspace/linger",
      name: "right-pane",
      pid: 102,
    });
    const onOpenWorkItem = vi.fn();
    const storageKey = "test.compact.header";
    let layout = addPane(emptyLayout, paneFor("core-1", left, true));
    layout = addPane(layout, paneFor("core-1", right, true), "horizontal");
    localStorage.setItem(storageKey + ".layout", JSON.stringify(layout));

    const client = createMockClient();
    renderWithQuery(
      <TerminalWorkspace
        client={client}
        coreId="core-1"
        error={false}
        launchOpen={false}
        onOpenWorkItem={onOpenWorkItem}
        onLaunchOpen={vi.fn()}
        refresh={vi.fn()}
        renderLaunch={() => null}
        renderList={() => null}
        storageKey={storageKey}
        terminals={[left, right]}
        visible={[left, right]}
      />,
    );

    await waitFor(() =>
      expect(document.querySelectorAll("[data-pane-toolbar]").length).toBe(2),
    );

    // Resize workspace to 800px -> each 50% split pane is 400px (< 560px compact threshold).
    act(() => {
      roCallback?.([{ contentRect: { width: 800 } }]);
    });

    const toolbars = [...document.querySelectorAll("[data-pane-toolbar]")];
    expect(
      toolbars.every(
        (el) => el.getAttribute("data-pane-density") === "compact",
      ),
    ).toBe(true);

    // Compact header keeps an inline segmented switcher (Terminal / Changes / Transcript)
    // while compressing Pane actions (…) to sectioned tools, Split pane submenu, and danger kill.
    const switchers = screen.getAllByTestId("herdr-pane-view-switcher");
    expect(switchers).toHaveLength(2);
    expect(screen.getAllByTestId("herdr-mode-changes")).toHaveLength(2);
    const menuTriggers = screen.getAllByRole("button", {
      name: "Pane actions",
    });
    expect(menuTriggers).toHaveLength(2);
    expect(menuTriggers[0]).toHaveClass("size-8");
    fireEvent.click(menuTriggers[0]!);
    const menu = await screen.findByRole("menu", { name: "Pane actions" });
    // Even at maximum state (live + writable + split + linked work item), top-level items stay <= 6.
    const topLevelItems = within(menu).getAllByRole("menuitem");
    expect(topLevelItems.length).toBeLessThanOrEqual(6);
    expect(within(menu).getByRole("menuitem", { name: "Find…" })).toBeVisible();
    const toolsTrigger = within(menu).getByRole("menuitem", {
      name: "Terminal tools",
    });
    expect(toolsTrigger).toHaveAttribute("aria-haspopup", "menu");
    fireEvent.click(toolsTrigger);
    const toolsSubmenu = await screen.findByRole("menu", {
      name: "Terminal tools",
    });
    expect(
      within(toolsSubmenu).getByRole("menuitem", { name: "Upload file" }),
    ).toBeVisible();
    expect(
      within(toolsSubmenu).getByRole("menuitem", { name: "Clear screen" }),
    ).toBeVisible();
    expect(
      within(toolsSubmenu).getByRole("menuitem", { name: "Larger text" }),
    ).toBeVisible();

    const splitTaskTrigger = within(menu).getByRole("menuitem", {
      name: "Split & work item",
    });
    expect(splitTaskTrigger).toHaveAttribute("aria-haspopup", "menu");
    expect(
      within(menu).getByRole("menuitem", { name: "Close pane (keep running)" }),
    ).toBeVisible();
    const terminateItem = within(menu).getByRole("menuitem", {
      name: "Terminate process",
    });
    expect(terminateItem).toHaveAttribute("data-voice-risk", "never");
    expect(terminateItem).toHaveClass("text-destructive");
    expect(
      within(menu).queryByRole("menuitemradio", { name: "Transcript" }),
    ).toBeNull();
    fireEvent.click(splitTaskTrigger);
    const splitSubmenu = await screen.findByRole("menu", {
      name: "Split & work item",
    });
    expect(
      within(splitSubmenu).getByRole("menuitem", { name: "Split right" }),
    ).toBeVisible();
    fireEvent.click(
      within(splitSubmenu).getByRole("menuitem", { name: /task-42/ }),
    );
    expect(onOpenWorkItem).toHaveBeenCalledWith("task-42");
  });

  it("Proposal B: renders zero-jargon launcher in Simple mode (1-click Open Terminal + Claude Code/Codex/Pi + folder chips) and restricts git/worktree/project jargon to Expert mode", async () => {
    const onLaunch = vi.fn();

    // 1. Simple mode inline launcher: zero git/worktree/project jargon!
    const { unmount } = renderWithQuery(
      withInterfaceMode(
        <LaunchTerminalDialog
          defaultCwd=""
          inline
          machines={[]}
          onClose={vi.fn()}
          onLaunch={onLaunch}
          recentCwds={["/Users/alice/Documents", "/Users/alice/Notes"]}
          templates={[]}
        />,
        true,
      ),
    );

    const card = screen.getByTestId("project-terminal-onboarding");
    expect(card.textContent).not.toMatch(/\b(git|worktree|project)\b/i);
    expect(card.textContent).not.toContain("/path/to/repo");
    expect(card.textContent).not.toMatch(/Working directory/i);

    // Friendly folder chips show leaf names, not full paths.
    expect(screen.getByRole("button", { name: "Home" })).toBeVisible();
    const docsChip = screen.getByRole("button", { name: "Documents" });
    expect(docsChip).toBeVisible();
    expect(docsChip).toHaveAttribute("title", "/Users/alice/Documents");

    // 1-click Open Terminal launches immediately with Home (no cwd required).
    fireEvent.click(screen.getByTestId("launcher-open-terminal"));
    await waitFor(() =>
      expect(onLaunch).toHaveBeenLastCalledWith(
        { on: "local" },
        { interactive: true },
      ),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Select recent folder chip -> launch Codex (with --no-daemon) in that folder!
    fireEvent.click(docsChip);
    fireEvent.click(screen.getByTestId("launcher-agent-codex"));
    await waitFor(() =>
      expect(onLaunch).toHaveBeenLastCalledWith(
        {
          cwd: "/Users/alice/Documents",
          line: "codex --no-daemon",
        },
        { interactive: true },
      ),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Claude Code and Pi cards also launch directly.
    fireEvent.click(screen.getByTestId("launcher-agent-claude"));
    await waitFor(() =>
      expect(onLaunch).toHaveBeenLastCalledWith(
        {
          cwd: "/Users/alice/Documents",
          line: expect.stringMatching(/^claude --session-id [a-f0-9-]{36}$/u),
        },
        { interactive: true },
      ),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId("launcher-agent-pi"));
    await waitFor(() =>
      expect(onLaunch).toHaveBeenLastCalledWith(
        {
          cwd: "/Users/alice/Documents",
          line: expect.stringMatching(/^pi --session-id [a-f0-9-]{36}$/u),
        },
        { interactive: true },
      ),
    );

    unmount();

    // 2. Expert mode unlocks Expert options (including Git worktree toggle).
    renderWithQuery(
      withInterfaceMode(
        <LaunchTerminalDialog
          defaultCwd=""
          inline
          machines={[]}
          onClose={vi.fn()}
          onLaunch={onLaunch}
          recentCwds={["/Users/alice/Documents"]}
          templates={[]}
        />,
        false,
      ),
    );
    const expertToggle = screen.getByTestId("launch-advanced-toggle");
    expect(expertToggle).toHaveTextContent("Expert options");
    fireEvent.click(expertToggle);
    expect(screen.getByTestId("launch-create-worktree-toggle")).toBeVisible();

    // 3. Simple mode workbench hides Git Changes tab and uses "Folder" instead of "Project or worktree".
    cleanup();
    const term = sampleTerminal({
      address: "t-simple",
      cwd: "/Users/alice/Documents",
      name: "shell",
      pid: 501,
    });
    const client = createMockClient({
      listTerminals: vi.fn(async () => ({ terminals: [term], machines: [] })),
    });
    const storageKey = "test.simple.workspace";
    localStorage.setItem(
      storageKey + ".layout",
      JSON.stringify(addPane(emptyLayout, paneFor("core-1", term, true))),
    );
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    renderWithQuery(
      withInterfaceMode(
        <HerdrCoreWorkbench
          client={client}
          computerId="comp-1"
          directOpen
          projectKey={storageKey}
        />,
        true,
      ),
    );
    await screen.findByTestId("terminal-workspace");
    expect(screen.getByLabelText("Folder")).toBeVisible();
    expect(screen.queryByLabelText("Project or worktree")).toBeNull();
    expect(screen.queryByTestId("herdr-mode-changes")).toBeNull();
  });
});

describe("Launcher and attach regressions", () => {
  it("deduplicates Home across default and recent folders while retaining subfolders", () => {
    const launch = vi.fn();
    renderWithQuery(
      <LaunchTerminalDialog
        inline
        defaultCwd="/Users/alice/"
        recentCwds={["/Users/alice", "~", "/Users/alice/code", "/repos/alice"]}
        machines={[]}
        templates={[]}
        onClose={vi.fn()}
        onLaunch={launch}
      />,
    );
    const strip = within(screen.getByTestId("launcher-folder-strip"));
    expect(strip.getByRole("button", { name: "Home" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(strip.queryByTitle("/Users/alice/")).toBeNull();
    expect(strip.queryByTitle("/Users/alice")).toBeNull();
    expect(strip.queryByTitle("~")).toBeNull();
    expect(strip.getByRole("button", { name: "alice" })).toHaveAttribute(
      "title",
      "/repos/alice",
    );
    fireEvent.click(strip.getByRole("button", { name: "code" }));
    fireEvent.click(screen.getByTestId("launcher-open-terminal"));
    expect(launch).toHaveBeenCalledWith(
      { cwd: "/Users/alice/code" },
      { interactive: true },
    );
  });

  it("uses the core's home when history includes other accounts", async () => {
    const client = createMockClient({
      listTerminals: vi.fn(async () => ({
        machines: [],
        terminals: [
          sampleTerminal({ address: "t1", cwd: "/Users/alice" }),
          sampleTerminal({ address: "t2", cwd: "/Users/bob" }),
          sampleTerminal({ address: "t3", cwd: "/Users/Shared" }),
        ],
      })),
    });
    const status = await client.getStatus();
    vi.mocked(client.getStatus).mockResolvedValue({
      ...status,
      socket_path: "/Users/alice/.local/state/herdr-core/default/default.sock",
    });
    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        directOpen
        projectKey="test.home.1725"
      />,
    );
    const strip = within(await screen.findByTestId("launcher-folder-strip"));
    expect(strip.getByRole("button", { name: "Home" })).toBeVisible();
    expect(strip.queryByTitle("/Users/alice")).toBeNull();
    expect(strip.getByTitle("/Users/bob")).toBeVisible();
    expect(strip.getByTitle("/Users/Shared")).toBeVisible();
  });

  it.each([
    ["en", "Terminal space (optional)", "Recent directories:"],
    [
      "zh-CN",
      "\u7ec8\u7aef\u7a7a\u95f4\uff08\u53ef\u9009\uff09",
      "\u6700\u8fd1\u76ee\u5f55\uff1a",
    ],
  ] as const)(
    "localizes the launch form and directory punctuation in %s",
    async (language, space, recent) => {
      await setLanguage(language);
      renderWithQuery(
        <LaunchTerminalDialog
          expertMode
          recentCwds={["/work/repo"]}
          machines={[]}
          templates={[]}
          onClose={vi.fn()}
          onLaunch={vi.fn()}
        />,
      );
      expect(screen.getByRole("textbox", { name: space })).toBeVisible();
      expect(screen.getByText(recent)).toBeVisible();
    },
  );

  it("names nested resize sliders by axis and allows zooming a split", () => {
    const shells = ["left", "top", "bottom"].map((address) =>
      sampleTerminal({ address, state: "finished" }),
    );
    const [left, top, bottom] = shells.map((term) =>
      paneFor("core-1", term, false),
    );
    const split = addPane(addPane(emptyLayout, left!), top!, "horizontal");
    const layout = addPane(split, bottom!, "vertical");
    localStorage.setItem("nested.layout", JSON.stringify(layout));
    renderWithQuery(
      <TerminalWorkspace
        client={createMockClient()}
        coreId="core-1"
        error={false}
        launchOpen={false}
        onLaunchOpen={vi.fn()}
        refresh={vi.fn()}
        renderLaunch={() => null}
        renderList={() => null}
        storageKey="nested"
        terminals={shells}
        visible={[]}
      />,
    );
    for (const axis of ["horizontal", "vertical"]) {
      expect(
        screen.getByRole("slider", { name: `Resize ${axis} split` }),
      ).toHaveAttribute("aria-orientation", axis);
    }
    fireEvent.click(screen.getByRole("button", { name: /Zoom pane/ }));
    expect(screen.queryByRole("slider")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Restore panes/ }));
    expect(screen.getAllByRole("slider")).toHaveLength(2);
  });

  it.each(["claude", "pi"])(
    "keeps the original %s command without randomUUID",
    (line) => {
      defineGlobalProperty(globalThis.crypto, "randomUUID", {
        value: undefined,
      });
      const launch = vi.fn();
      renderWithQuery(
        <LaunchTerminalDialog
          inline
          machines={[]}
          templates={[]}
          onClose={vi.fn()}
          onLaunch={launch}
        />,
      );
      fireEvent.click(screen.getByTestId(`launcher-agent-${line}`));
      expect(launch).toHaveBeenCalledWith(
        { line, on: "local" },
        { interactive: true },
      );
    },
  );

  it.each([
    ["launcher-open-terminal", undefined],
    ["launcher-agent-claude", "claude"],
    ["launcher-agent-codex", "codex --no-daemon"],
    ["launcher-agent-pi", "pi"],
  ] as const)(
    "validates the destination and isolation for %s",
    async (id, line) => {
      const launch = vi.fn();
      const program = line ? { line } : {};
      renderWithQuery(
        <LaunchTerminalDialog
          inline
          expertMode
          onClose={vi.fn()}
          onLaunch={launch}
          machines={[{ name: "remote", connected: true }]}
          machineFolders={
            new Map([
              ["local", ["/repos/local"]],
              ["remote", ["/remote/other"]],
            ])
          }
          templates={["codex", "claude", "pi"].map((name) => ({
            name,
            command: "custom",
          }))}
        />,
      );
      fireEvent.click(screen.getByTestId("launch-advanced-toggle"));
      fireEvent.click(screen.getByTestId("launch-create-worktree-toggle"));
      const button = screen.getByTestId(id);
      expect(button).toBeDisabled();
      const input = screen.getByRole("textbox", { name: "Working directory" });
      for (const value of ["C:relative", "\\\\host\\share"]) {
        fireEvent.change(input, { target: { value } });
        expect(button).toBeDisabled();
        fireEvent.click(button);
      }
      expect(launch).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: "/repos/local" } });
      fireEvent.click(button);
      expect(launch).toHaveBeenLastCalledWith(
        {
          ...(line === "pi" || line === "claude"
            ? {
                line: expect.stringMatching(
                  new RegExp(`^${line} --session-id [a-f0-9-]{36}$`, "u"),
                ),
              }
            : program),
          worktree: { repo_path: "/repos/local" },
        },
        { interactive: true },
      );
      fireEvent.click(screen.getByLabelText("Machine"));
      fireEvent.click(await screen.findByRole("option", { name: "remote" }));
      expect(input).toHaveValue("");
      expect(screen.queryByTitle("/repos/local")).toBeNull();
      fireEvent.click(screen.getByTestId("launcher-folder-home"));
      fireEvent.click(button);
      expect(launch).toHaveBeenLastCalledWith(
        { ...program, on: "remote" },
        { interactive: true },
      );
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(
        within(screen.getByTestId("launcher-folder-strip")).getByRole(
          "button",
          { name: "other" },
        ),
      );
      fireEvent.click(button);
      expect(launch).toHaveBeenLastCalledWith(
        { ...program, on: "remote", cwd: "/remote/other" },
        { interactive: true },
      );
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(button);
      expect(launch.mock.calls[3]).toEqual(launch.mock.calls[2]);
    },
  );

  it.each([
    [true, "en"],
    [true, "zh-CN"],
    [false, "en"],
    [false, "zh-CN"],
  ] as const)(
    "hides template commands and local grants for another computer (inline=%s, language=%s)",
    async (inline, language) => {
      await setLanguage(language);
      const list = vi.fn(async () => [{ path: "/local/private" }]);
      defineGlobalProperty(window, "lingerDesktop", {
        configurable: true,
        value: { workspace: { list, pick: vi.fn() } },
      });
      renderWithQuery(
        <LaunchTerminalDialog
          inline={inline}
          expertMode={false}
          onClose={vi.fn()}
          onLaunch={vi.fn()}
          machines={[]}
          templates={[
            {
              name: "custom",
              command: "git worktree list",
              description: "Git project",
            },
          ]}
        />,
      );
      expect(screen.queryByTestId("launch-advanced-toggle")).toBeNull();
      expect(screen.queryByTestId("launch-browse-folder")).toBeNull();
      expect(list).not.toHaveBeenCalled();
      expect(document.body.textContent).not.toMatch(
        /git|worktree|project|\u5de5\u4f5c\u6811|\u9879\u76ee/i,
      );
      for (const element of document.querySelectorAll("[title],[aria-label]")) {
        expect(
          [
            element.getAttribute("title"),
            element.getAttribute("aria-label"),
          ].join(" "),
        ).not.toMatch(/git|worktree|project|\u5de5\u4f5c\u6811|\u9879\u76ee/i);
      }
    },
  );

  it("exits the drawer diff when switching to simple mode", async () => {
    const client = createMockClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = (simple: boolean) => (
      <QueryClientProvider client={queryClient}>
        {withInterfaceMode(
          <HerdrCoreWorkbench client={client} computerId="comp-1" />,
          simple,
        )}
      </QueryClientProvider>
    );
    const { rerender } = render(view(false));
    fireEvent.click(await screen.findByTestId("herdr-mode-changes"));
    rerender(view(true));
    expect(screen.queryByTestId("herdr-mode-changes")).toBeNull();
    expect(document.body.textContent).not.toMatch(/Git repository|worktree/i);
    rerender(view(false));
    expect(screen.getByTestId("herdr-mode-changes")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("waits for the bundled fonts before the initial xterm measurement", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const pending = deferred<void>();
    const load = vi
      .spyOn(fonts, "ensureTerminalFontsLoaded")
      .mockReturnValue(pending.promise);
    renderWithQuery(<LazyXtermView address="t1" client={createMockClient()} />);
    await waitFor(() => expect(load).toHaveBeenCalled());
    expect(mockTerminalState.instances).toHaveLength(0);
    pending.resolve();
    await waitFor(() => expect(mockTerminalState.instances).toHaveLength(1));
  });

  it.each([
    "core_disconnected",
    "computer_disconnected",
    "daemon_closed",
    "attach_timeout",
    "terminal_closed",
  ])("handles %s with identity and observe mode intact", async (reason) => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const client = createMockClient();
    const identity = terminalIdentity(
      "core-1",
      sampleTerminal({ address: "t1" }),
    );
    const { unmount } = renderWithQuery(
      <LazyXtermView address="t1" client={client} identity={identity} />,
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    await act(async () => {
      socket.emitOpen();
      socket.emitMessage(JSON.stringify({ type: "closed", reason }));
      window.dispatchEvent(new Event("online"));
    });
    if (reason === "terminal_closed") {
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(client.getTerminal).not.toHaveBeenCalled();
    } else {
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(FakeWebSocket.instances[1]!.url).toContain("observe=true");
      expect(client.getStatus).toHaveBeenCalledOnce();
      vi.mocked(client.getTerminal).mockResolvedValue({
        terminal: sampleTerminal({ address: "t1", pid: 999 }),
      });
      await act(async () => {
        FakeWebSocket.instances[1]!.close();
        window.dispatchEvent(new Event("online"));
      });
      expect(FakeWebSocket.instances).toHaveLength(2);
    }
    unmount();
    window.dispatchEvent(new Event("online"));
    expect(FakeWebSocket.instances).toHaveLength(
      reason === "terminal_closed" ? 1 : 2,
    );
  });

  it("expires stalled identity checks and ignores late receipts after unmount", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const client = createMockClient();
    const pending = deferred<Awaited<ReturnType<typeof client.getStatus>>>();
    const status = await client.getStatus();
    vi.mocked(client.getStatus).mockReturnValue(pending.promise);
    const { unmount } = renderWithQuery(
      <LazyXtermView
        address="t1"
        client={client}
        identity={terminalIdentity("core-1", sampleTerminal({ address: "t1" }))}
      />,
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    vi.useFakeTimers();
    await act(async () => {
      FakeWebSocket.instances[0]!.close();
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(11_100);
    });
    expect(client.getTerminal).toHaveBeenCalledTimes(2);
    const signal = vi.mocked(client.getTerminal).mock.calls[1]![1]!;
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => {
      pending.resolve(status);
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("keeps search focus through pane activation, IME Escape and reattach", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const client = createMockClient();
    const view = (focused: boolean) => (
      <>
        <LazyXtermView
          address="t1"
          interactive
          focused={focused}
          client={client}
        />
        <LazyXtermView
          address="t2"
          interactive
          focused={!focused}
          client={client}
        />
      </>
    );
    const { rerender } = render(view(false));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const ta = document.querySelector("textarea")!;
    fireEvent.keyDown(ta, { key: "f", metaKey: true });
    const input = await screen.findByTestId("herdr-xterm-search-input");
    input.focus();
    rerender(view(true));
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    act(() =>
      FakeWebSocket.instances[0]!.emitMessage(
        JSON.stringify({ type: "attached", observe: false }),
      ),
    );
    expect(input).toHaveFocus();
    expect(FakeWebSocket.instances[0]!.sent).toHaveLength(0);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(ta).toHaveFocus();
  });

  it("returns observe-mode search focus to the trigger", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    renderWithQuery(<LazyXtermView address="t1" client={createMockClient()} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ta = document.querySelector("textarea")!;
    ta.focus();
    fireEvent.keyDown(ta, { key: "f", metaKey: true });
    const input = await screen.findByTestId("herdr-xterm-search-input");
    await waitFor(() => expect(input).toHaveFocus());
    fireEvent.keyDown(input, { key: "Escape" });
    expect(ta).toHaveFocus();
  });
});
