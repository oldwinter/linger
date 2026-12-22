import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { hasOpenModalDialog } from "@/lib/modal-presence";
import { defineGlobalProperty } from "@/test/global-properties";

import { HerdrCoreApiError } from "./api";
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

    // Escape exits fullscreen and moves the workbench cleanly back into the
    // inline sidebar container while preserving focus on the toggle control.
    fireEvent.keyDown(window, { key: "Escape" });

    expect(screen.queryByTestId("herdr-fullscreen-portal")).toBeNull();
    expect(screen.queryByTestId("herdr-fullscreen-backdrop")).toBeNull();
    expect(surface.contains(workbench)).toBe(true);
    expect(hasOpenModalDialog()).toBe(false);
    expect(document.activeElement).toBe(
      screen.getByTestId("herdr-toggle-fullscreen"),
    );

    // Re-expand and unmount while fullscreen: portal host must be cleaned up.
    fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(screen.getByTestId("herdr-fullscreen-portal").parentElement).toBe(
      document.body,
    );
    unmount();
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
});
