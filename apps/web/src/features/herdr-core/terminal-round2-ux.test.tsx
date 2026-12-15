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
  FakeWebSocket,
  sampleTerminal,
} from "./terminal-test-fixtures";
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
      pid: 101,
    });
    const right = sampleTerminal({
      address: "t-right",
      cwd: "/workspace/linger",
      name: "right-pane",
      pid: 102,
    });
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

    // Inline Changes button is collapsed into the compact "Pane actions" menu.
    expect(screen.queryByTestId("herdr-mode-changes")).toBeNull();
    const menuTriggers = screen.getAllByRole("button", {
      name: "Pane actions",
    });
    expect(menuTriggers).toHaveLength(2);
    fireEvent.click(menuTriggers[0]!);
    expect(
      await screen.findByRole("menuitemradio", { name: "Transcript" }),
    ).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Find…" })).toBeVisible();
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
      expect(onLaunch).toHaveBeenLastCalledWith({}, { interactive: true }),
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
          name: "Codex",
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
          line: "claude",
          name: "Claude Code",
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
          line: "pi",
          name: "Pi",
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
