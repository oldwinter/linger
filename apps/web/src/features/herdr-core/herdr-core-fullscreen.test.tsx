import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, type ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { hasOpenModalDialog } from "@/lib/modal-presence";
import { defineGlobalProperty } from "@/test/global-properties";

import { HerdrCoreApiError } from "./api";
import { HerdrCoreComputerDialog } from "./herdr-core-computer-drawer";
import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import {
  createMockClient,
  FakeWebSocket,
  sampleTerminal,
} from "./terminal-test-fixtures";

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    cols: number;
    rows: number;
    textarea?: HTMLTextAreaElement;
    constructor(opts: { cols?: number; rows?: number } = {}) {
      this.cols = opts.cols ?? 80;
      this.rows = opts.rows ?? 24;
    }
    open(host: HTMLElement) {
      const root = document.createElement("div");
      root.className = "xterm";
      const ta = document.createElement("textarea");
      ta.className = "xterm-helper-textarea";
      root.appendChild(ta);
      host.appendChild(root);
      this.textarea = ta;
    }
    write(_data: Uint8Array | string, parsed?: () => void) {
      parsed?.();
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
    }
    focus() {
      this.textarea?.focus();
    }
    loadAddon() {}
    onData() {
      return { dispose() {} };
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
    findNext() {
      return false;
    }
    findPrevious() {
      return false;
    }
    clearDecorations() {}
    onDidChangeResults() {
      return { dispose() {} };
    }
  },
}));

vi.mock("@xterm/addon-unicode11", () => ({
  Unicode11Addon: class MockUnicode11Addon {},
}));

function renderWithQuery(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
    ),
  };
}

const originalWebSocket = globalThis.WebSocket;

afterEach(() => {
  cleanup();
  FakeWebSocket.instances = [];
  defineGlobalProperty(globalThis, "WebSocket", {
    configurable: true,
    value: originalWebSocket,
  });
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("HerdrCoreWorkbench fullscreen portal escape (#2032)", () => {
  it("reparents the fullscreen container onto document.body outside a clipped desktop sidebar and restores inline without leaking", async () => {
    const startServer = vi.fn().mockResolvedValue({ ok: true });
    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: {
        herdrCore: {
          getBridge: vi.fn().mockResolvedValue({
            running: false,
            baseUrl: null,
            wsBaseUrl: null,
            token: null,
            detection: {
              installed: true,
              running: false,
              version: "0.1.21",
              binaryPath: "/usr/local/bin/hc",
            },
          }),
          startServer,
        },
      },
    });

    const unavailableClient = createMockClient({
      getStatus: vi.fn().mockRejectedValue(
        new HerdrCoreApiError({
          status: 503,
          kind: "unavailable",
          code: "HERDR_CORE_UNAVAILABLE",
          message: "herdr-core server is stopped",
        }),
      ),
    });

    const { unmount } = renderWithQuery(
      <div
        className="panel-content-surface overflow-hidden"
        data-testid="clipped-panel-surface"
        style={{ clipPath: "inset(-32px -32px -32px 0px)" }}
      >
        <HerdrCoreWorkbench
          client={unavailableClient}
          computerId="comp-1"
          directOpen
          isDesktopLocalComputer
        />
      </div>,
    );

    const surface = screen.getByTestId("clipped-panel-surface");
    const workbench = await screen.findByTestId("herdr-core-workbench");
    expect(await screen.findByText("herdr-core is not running")).toBeVisible();
    expect(surface.contains(workbench)).toBe(true);
    expect(hasOpenModalDialog()).toBe(false);
    expect(document.querySelector("dialog[open]")).toBeNull();

    // Expand fullscreen: must reparent directly under document.body, outside
    // the clipped sidebar surface.
    const toggleBtn = screen.getByTestId("herdr-toggle-fullscreen");
    toggleBtn.focus();
    fireEvent.click(toggleBtn);

    const portal = screen.getByTestId("herdr-fullscreen-portal");
    const backdrop = screen.getByTestId("herdr-fullscreen-backdrop");
    const dialog = screen.getByTestId("herdr-fullscreen-dialog");
    expect(portal.parentElement).toBe(document.body);
    expect(surface.contains(workbench)).toBe(false);
    expect(dialog.contains(workbench)).toBe(true);
    expect(backdrop.className).toContain("z-[60]");
    expect(dialog.className).toContain("z-[61]");
    expect(dialog.className).toContain("data-desktop-chrome='overlay'");
    expect(dialog.className).toContain("env(titlebar-area-height,44px)");
    expect(dialog).toHaveAttribute("role", "dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(hasOpenModalDialog()).toBe(true);
    expect(screen.getByText("herdr-core is not running")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Start herdr-core" }),
    ).toBeVisible();
    expect(screen.getByText("hc server start")).toBeVisible();
    expect(document.activeElement).toBe(
      screen.getByTestId("herdr-toggle-fullscreen"),
    );

    // Background sibling root is marked inert while fullscreen modal is open.
    const appRoot = surface.parentElement!;
    expect(appRoot.hasAttribute("inert")).toBe(true);

    // Shift+Tab from the first focusable wraps to the last inside the dialog
    // instead of escaping behind the modal, and Tab from last wraps to first.
    const refreshBtn = screen.getByRole("button", { name: "Refresh" });
    const copyBtn = screen.getByRole("button", { name: /Copy command/i });
    refreshBtn.focus();
    fireEvent.keyDown(refreshBtn, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(copyBtn);
    fireEvent.keyDown(copyBtn, { key: "Tab" });
    expect(document.activeElement).toBe(refreshBtn);

    // Escape exits fullscreen, removes background inert, and moves the
    // workbench cleanly back into the inline sidebar container while restoring
    // focus to the fullscreen toggle button.
    fireEvent.keyDown(window, { key: "Escape" });

    expect(screen.queryByTestId("herdr-fullscreen-portal")).toBeNull();
    expect(screen.queryByTestId("herdr-fullscreen-backdrop")).toBeNull();
    expect(appRoot.hasAttribute("inert")).toBe(false);
    expect(surface.contains(workbench)).toBe(true);
    expect(hasOpenModalDialog()).toBe(false);
    expect(document.activeElement).toBe(
      screen.getByTestId("herdr-toggle-fullscreen"),
    );

    // Re-expand and unmount while fullscreen: portal host AND background inert
    // must both be cleaned up.
    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(screen.getByTestId("herdr-fullscreen-portal").parentElement).toBe(
      document.body,
    );
    expect(appRoot.hasAttribute("inert")).toBe(true);
    unmount();
    expect(
      document.querySelector('[data-testid="herdr-fullscreen-portal"]'),
    ).toBeNull();
    expect(appRoot.hasAttribute("inert")).toBe(false);
  });

  it("cleans up background inert and portal host cleanly under React StrictMode", async () => {
    const unavailableClient = createMockClient({
      getStatus: vi.fn().mockRejectedValue(
        new HerdrCoreApiError({
          status: 503,
          kind: "unavailable",
          code: "HERDR_CORE_UNAVAILABLE",
          message: "herdr-core server is stopped",
        }),
      ),
    });

    const { container, unmount } = renderWithQuery(
      <StrictMode>
        <div data-testid="strict-sidebar-host">
          <button type="button">Hide sidebar</button>
          <HerdrCoreWorkbench
            client={unavailableClient}
            computerId="comp-strict"
            directOpen
          />
        </div>
      </StrictMode>,
    );

    await screen.findByTestId("herdr-core-workbench");
    expect(container.hasAttribute("inert")).toBe(false);

    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(screen.getByTestId("herdr-fullscreen-portal").parentElement).toBe(
      document.body,
    );
    expect(container.hasAttribute("inert")).toBe(true);

    // Exit restores inert=false and returns focus to the fullscreen toggle.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(
      screen.getByTestId("herdr-toggle-fullscreen"),
    );

    // Re-enter and unmount under StrictMode: zero leaked inert or portal nodes.
    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(container.hasAttribute("inert")).toBe(true);
    unmount();
    expect(container.hasAttribute("inert")).toBe(false);
    expect(
      document.querySelector('[data-testid="herdr-fullscreen-portal"]'),
    ).toBeNull();
  });

  it("expands a running directOpen TerminalWorkspace onto document.body and preserves the live PTY WebSocket across round trips", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const liveTerm = sampleTerminal({
      address: "shell-1",
      name: "dev-shell",
      cwd: "/workspace/linger-demo",
      keep: true,
      pid: 4243,
    });
    const client = createMockClient({
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [liveTerm],
        machines: [{ name: "local", online: true }],
      }),
    });

    const { rerender } = renderWithQuery(
      <div
        className="panel-content-surface overflow-hidden"
        data-testid="clipped-panel-surface"
        style={{ clipPath: "inset(-32px -32px -32px 0px)" }}
      >
        <HerdrCoreWorkbench
          client={client}
          computerId="comp-1"
          dialogOpen
          directOpen
          initialAddress="shell-1"
          projectKey="test.fullscreen.running"
        />
      </div>,
    );

    const surface = screen.getByTestId("clipped-panel-surface");
    const workspace = await screen.findByTestId("terminal-workspace");
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    act(() => ws.emitOpen());

    expect(surface.contains(workspace)).toBe(true);
    const actions = screen.getByTestId("terminal-workspace-actions");
    expect(actions.className).toContain("flex-wrap");
    expect(actions.className).not.toContain("shrink-0");

    // Toggle fullscreen repeatedly on running TerminalWorkspace.
    for (let round = 0; round < 3; round += 1) {
      fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
      expect(screen.getByTestId("herdr-fullscreen-portal").parentElement).toBe(
        document.body,
      );
      expect(surface.contains(workspace)).toBe(false);
      expect(workspace).toHaveAttribute("data-fullscreen", "true");

      // Escape inside xterm must NOT exit fullscreen.
      const xtermInput = workspace.querySelector<HTMLTextAreaElement>(
        ".xterm-helper-textarea",
      );
      expect(xtermInput).not.toBeNull();
      xtermInput!.focus();
      fireEvent.keyDown(xtermInput!, { key: "Escape" });
      expect(screen.getByTestId("herdr-fullscreen-dialog")).toBeInTheDocument();

      // Open workspace shortcut help banner: first Escape closes help,
      // second Escape exits fullscreen.
      const shortcutsBtn = screen.getByRole("button", {
        name: /Terminal shortcuts/i,
      });
      shortcutsBtn.focus();
      fireEvent.click(shortcutsBtn);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByTestId("herdr-fullscreen-dialog")).toBeInTheDocument();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByTestId("herdr-fullscreen-dialog")).toBeNull();
      expect(surface.contains(workspace)).toBe(true);
      const actions = screen.getByTestId("terminal-workspace-actions");
      expect(actions.className).toContain("flex-wrap");
      expect(actions.className).not.toContain("shrink-0");
    }

    expect(ws.readyState).toBe(FakeWebSocket.OPEN);
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Hiding a keep-alive parent dialog exits fullscreen and clears document.body portal.
    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(screen.getByTestId("herdr-fullscreen-portal").parentElement).toBe(
      document.body,
    );
    rerender(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false, gcTime: 0 } },
          })
        }
      >
        <div
          className="panel-content-surface overflow-hidden"
          data-testid="clipped-panel-surface"
          style={{ clipPath: "inset(-32px -32px -32px 0px)" }}
        >
          <HerdrCoreWorkbench
            client={client}
            computerId="comp-1"
            dialogOpen={false}
            directOpen
            initialAddress="shell-1"
            projectKey="test.fullscreen.running"
          />
        </div>
      </QueryClientProvider>,
    );
    expect(
      document.querySelector('[data-testid="herdr-fullscreen-portal"]'),
    ).toBeNull();
  });

  it("delegates fullscreen toggling to controlled parents without spawning a nested document.body portal", async () => {
    const onToggleFullscreen = vi.fn();
    const liveTerm = sampleTerminal({
      address: "shell-controlled-1",
      name: "dev-shell",
      cwd: "/workspace/linger-demo",
      keep: true,
      pid: 4244,
    });
    const client = createMockClient({
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [liveTerm],
        machines: [{ name: "local", online: true }],
      }),
    });

    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        directOpen
        fullscreen={false}
        onToggleFullscreen={onToggleFullscreen}
      />,
    );

    const workspace = await screen.findByTestId("terminal-workspace");
    expect(workspace).not.toHaveAttribute("data-fullscreen");
    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-testid="herdr-fullscreen-portal"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="herdr-fullscreen-backdrop"]'),
    ).toBeNull();
  });

  it("ignores hidden/inert/unrelated listboxes for key deferral and tracks late-mounted unrelated document.body siblings with reversible inert", async () => {
    const preInertSibling = document.createElement("div");
    preInertSibling.setAttribute("data-testid", "pre-existing-inert");
    preInertSibling.inert = true;
    preInertSibling.setAttribute("inert", "");
    document.body.appendChild(preInertSibling);

    const hiddenListbox = document.createElement("div");
    hiddenListbox.setAttribute("role", "listbox");
    hiddenListbox.hidden = true;
    document.body.appendChild(hiddenListbox);

    const inertListbox = document.createElement("div");
    inertListbox.setAttribute("role", "listbox");
    inertListbox.inert = true;
    inertListbox.setAttribute("inert", "");
    document.body.appendChild(inertListbox);

    const displayNoneListbox = document.createElement("div");
    displayNoneListbox.setAttribute("role", "listbox");
    displayNoneListbox.style.display = "none";
    document.body.appendChild(displayNoneListbox);

    const liveTerm = sampleTerminal({
      address: "shell-obs-1",
      name: "dev-shell",
      cwd: "/workspace/linger-demo",
      keep: true,
      pid: 4250,
    });
    const client = createMockClient({
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [liveTerm],
        machines: [{ name: "local", online: true }],
      }),
    });

    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const lateButton = document.createElement("button");
    lateButton.type = "button";
    lateButton.textContent = "Late unrelated control";

    try {
      renderWithQuery(
        <HerdrCoreWorkbench
          client={client}
          computerId="comp-obs"
          dialogOpen
          directOpen
          initialAddress="shell-obs-1"
          projectKey="test.fullscreen.observer"
        />,
      );

      await screen.findByTestId("terminal-workspace");
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

      fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
      const dialog = screen.getByTestId("herdr-fullscreen-dialog");
      expect(dialog).toBeInTheDocument();

      // Late-mounted unrelated document.body sibling must be marked inert.
      document.body.appendChild(lateButton);
      await waitFor(() => expect(lateButton.hasAttribute("inert")).toBe(true));
      expect(lateButton.inert).toBe(true);

      // Hidden/inert/display:none listboxes must NOT block Shift+Tab wrapping.
      const firstBtn = dialog.querySelector<HTMLButtonElement>(
        "button:not([disabled])",
      )!;
      firstBtn.focus();
      fireEvent.keyDown(firstBtn, { key: "Tab", shiftKey: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(firstBtn);

      // Opening an owned Launch dialog from inside fullscreen keeps it non-inert
      // and defers Escape to the owned dialog instead of closing fullscreen.
      fireEvent.click(screen.getByRole("button", { name: /New terminal/i }));
      const launchModal = await waitFor(() => {
        const dlg = document.querySelector<HTMLDialogElement>("dialog[open]");
        expect(dlg).not.toBeNull();
        return dlg!;
      });
      expect(launchModal.hasAttribute("inert")).toBe(false);

      // Escape while owned Launch dialog is open must NOT close fullscreen.
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByTestId("herdr-fullscreen-dialog")).toBeInTheDocument();

      // Close Launch dialog, focus toolbar (outside xterm), then Escape exits
      // fullscreen despite hidden/inert/display:none listboxes in document.body.
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(document.querySelector("dialog[open]")).toBeNull(),
      );

      firstBtn.focus();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByTestId("herdr-fullscreen-dialog")).toBeNull();

      // Late-mounted sibling has inert cleanly restored; pre-existing inert stays inert.
      expect(lateButton.hasAttribute("inert")).toBe(false);
      expect(lateButton.inert).toBe(false);
      expect(preInertSibling.hasAttribute("inert")).toBe(true);
      expect(preInertSibling.inert).toBe(true);
    } finally {
      lateButton.remove();
      preInertSibling.remove();
      hiddenListbox.remove();
      inertListbox.remove();
      displayNoneListbox.remove();
    }
  });

  it("dismisses owned Select popup, Launch dialog, and pane menu when parked (dialogOpen=false) without reconnecting PTY", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const liveTerm = sampleTerminal({
      address: "shell-park-1",
      name: "dev-shell",
      cwd: "/workspace/linger-demo",
      keep: true,
      pid: 4251,
    });
    const client = createMockClient({
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [liveTerm],
        machines: [{ name: "local", online: true }],
      }),
    });

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    });
    const renderWorkbench = (dialogOpen: boolean) => (
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench
          client={client}
          computerId="comp-park"
          dialogOpen={dialogOpen}
          directOpen
          initialAddress="shell-park-1"
          projectKey="test.fullscreen.park"
        />
      </QueryClientProvider>
    );

    const { rerender } = render(renderWorkbench(true));
    await screen.findByTestId("terminal-workspace");
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    act(() => ws.emitOpen());

    // 1. Open Project Select popup, then park (dialogOpen=false) -> popup unmounts.
    const projectSelect = screen.getByRole("combobox", {
      name: /Project|Folder/i,
    });
    fireEvent.click(projectSelect);
    await waitFor(() =>
      expect(
        document.querySelector('[data-select-portal][role="listbox"]'),
      ).not.toBeNull(),
    );

    rerender(renderWorkbench(false));
    expect(
      document.querySelector('[data-select-portal][role="listbox"]'),
    ).toBeNull();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(ws.readyState).toBe(FakeWebSocket.OPEN);

    // 2. Restore visibility, open Launch dialog, then park -> dialog unmounts cleanly.
    rerender(renderWorkbench(true));
    fireEvent.click(screen.getByRole("button", { name: /New terminal/i }));
    await waitFor(() =>
      expect(document.querySelector("dialog[open]")).not.toBeNull(),
    );

    rerender(renderWorkbench(false));
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(ws.readyState).toBe(FakeWebSocket.OPEN);
  });

  it("applies Windows caption overlay clearance and flex body layout on expanded HerdrCoreComputerDialog", async () => {
    const unavailableClient = createMockClient({
      getStatus: vi.fn().mockRejectedValue(
        new HerdrCoreApiError({
          status: 503,
          kind: "unavailable",
          code: "HERDR_CORE_UNAVAILABLE",
          message: "herdr-core server is stopped",
        }),
      ),
    });

    renderWithQuery(
      <MemoryRouter>
        <HerdrCoreComputerDialog
          client={unavailableClient}
          computerId="comp-win"
          computerName="Win Workstation"
          isDesktopLocalComputer
          onClose={vi.fn()}
        />
      </MemoryRouter>,
    );

    await screen.findByTestId("herdr-core-workbench");
    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));

    const modal = document.querySelector<HTMLDialogElement>("dialog[open]");
    expect(modal).not.toBeNull();
    expect(modal!.className).toContain("data-desktop-chrome='overlay'");
    expect(modal!.className).toContain("env(titlebar-area-height,44px)");
    expect(modal!.className).toContain("[&_.app-dialog-body]:!flex");
  });

  it("mounts only one Pane actions menu in live Transcript and Changes modes so Split and Close clicks execute cleanly", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const prevInnerWidth = window.innerWidth;
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 518,
    });

    const liveTerm = sampleTerminal({
      address: "shell-modes-1",
      name: "dev-shell",
      cwd: "/workspace/linger-demo",
      keep: true,
      pid: 4261,
    });
    const splitTerm = sampleTerminal({
      address: "shell-modes-2",
      name: "split-shell",
      cwd: "/workspace/linger-demo",
      keep: true,
      pid: 4262,
    });
    const launchTerminal = vi.fn().mockResolvedValue({ terminal: splitTerm });
    const client = createMockClient({
      launchTerminal,
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [liveTerm, splitTerm],
        machines: [{ name: "local", online: true }],
      }),
    });

    try {
      renderWithQuery(
        <HerdrCoreWorkbench
          client={client}
          computerId="comp-modes"
          dialogOpen
          directOpen
          initialAddress="shell-modes-1"
          projectKey="test.fullscreen.modes"
        />,
      );

      await screen.findByTestId("terminal-workspace");
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

      // 1. Inline 518px in Transcript mode: strictly one Pane actions menu opens
      // and real pointerDown + click on Split executes without being swallowed.
      fireEvent.click(screen.getByRole("button", { name: /Transcript/i }));
      fireEvent.click(screen.getByRole("button", { name: "Pane actions" }));
      expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);

      const splitTrigger = screen.getByRole("menuitem", { name: /Split/i });
      fireEvent.pointerDown(splitTrigger, { button: 0 });
      fireEvent.click(splitTrigger);
      const splitRight = await screen.findByRole("menuitem", {
        name: /Split right/i,
      });
      fireEvent.pointerDown(splitRight, { button: 0 });
      fireEvent.click(splitRight);
      await waitFor(() => expect(launchTerminal).toHaveBeenCalledTimes(1));

      // 2. Fullscreen at 540px in Changes mode: strictly one Pane actions menu
      // opens and real pointerDown + click on Close pane executes cleanly.
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: 540,
      });
      fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
      const dialog = screen.getByTestId("herdr-fullscreen-dialog");
      expect(dialog).toBeInTheDocument();

      fireEvent.click(screen.getAllByTestId("herdr-mode-changes")[0]!);
      fireEvent.click(
        screen.getAllByRole("button", { name: "Pane actions" })[0]!,
      );
      expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);

      const closePaneItem = screen.getByRole("menuitem", {
        name: /Close pane/i,
      });
      fireEvent.pointerDown(closePaneItem, { button: 0 });
      fireEvent.click(closePaneItem);
      await waitFor(() =>
        expect(dialog.querySelector('[data-pane="shell-modes-1"]')).toBeNull(),
      );
    } finally {
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: prevInnerWidth,
      });
    }
  });

  it("defers fullscreen Escape and closes an expanded Select trigger while its listbox is still loading", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const liveTerm = sampleTerminal({
      address: "shell-select-esc-1",
      name: "dev-shell",
      cwd: "/workspace/linger-demo",
      keep: true,
      pid: 4263,
    });
    const client = createMockClient({
      listTerminals: vi.fn().mockResolvedValue({
        terminals: [liveTerm],
        machines: [{ name: "local", online: true }],
      }),
    });

    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-select-esc"
        dialogOpen
        directOpen
        initialAddress="shell-select-esc-1"
        projectKey="test.fullscreen.select.escape"
      />,
    );

    await screen.findByTestId("terminal-workspace");
    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(screen.getByTestId("herdr-fullscreen-dialog")).toBeInTheDocument();

    const projectSelect = screen.getByRole("combobox", {
      name: /Project|Folder/i,
    });
    projectSelect.focus();
    fireEvent.click(projectSelect);
    expect(projectSelect).toHaveAttribute("aria-expanded", "true");

    // Synchronously press Escape on the expanded trigger before SelectPopup
    // finishes resolving: Select closes, fullscreen stays open, and no late
    // listbox leaks inline.
    fireEvent.keyDown(projectSelect, { key: "Escape" });
    expect(projectSelect).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("herdr-fullscreen-dialog")).toBeInTheDocument();

    await Promise.resolve();
    expect(
      document.querySelector('[data-select-portal][role="listbox"]'),
    ).toBeNull();
  });
});
