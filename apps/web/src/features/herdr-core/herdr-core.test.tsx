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

import { defineGlobalProperty } from "@/test/global-properties";

import {
  createHerdrCoreClient,
  HerdrCoreApiError,
  isHerdrCoreNotInstalledError,
  type HerdrCoreClient,
} from "./api";
import { HerdrCoreCockpitCard } from "./herdr-core-cockpit-card";
import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import { LazyXtermView } from "./lazy-xterm-view";
import {
  buildHerdrAppAdoption,
  buildTerminalTree,
  filterTerminals,
  flattenTerminalTree,
  groupTerminalsBySpace,
  isMachineConnected,
  isMachineNeedsLogin,
  parseHerdrAppDoc,
  terminalStatusWord,
} from "./tree";
import type {
  HerdrCoreMachine,
  HerdrCoreStatusResponse,
  HerdrCoreTerminal,
} from "./types";

const xtermFits = vi.hoisted(() => vi.fn());
const xtermWrites = vi.hoisted(() => [] as (Uint8Array | string)[]);
const xtermResizes = vi.hoisted(
  () => [] as { readonly cols: number; readonly rows: number }[],
);
const xtermThemes = vi.hoisted(() => [] as unknown[]);
let xtermOnDataCb: ((data: string) => void) | null = null;

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    cols: number;
    rows: number;
    readonly options: { theme?: unknown };
    constructor(opts: { cols?: number; rows?: number; theme?: unknown } = {}) {
      this.cols = opts.cols ?? 80;
      this.rows = opts.rows ?? 24;
      let currentTheme = opts.theme;
      if (currentTheme !== undefined) {
        xtermThemes.push(currentTheme);
      }
      this.options = {
        get theme() {
          return currentTheme;
        },
        set theme(next: unknown) {
          currentTheme = next;
          xtermThemes.push(next);
        },
      };
    }
    open() {}
    write(data: Uint8Array | string) {
      xtermWrites.push(data);
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      xtermResizes.push({ cols, rows });
    }
    focus() {}
    loadAddon() {}
    onData(cb: (data: string) => void) {
      xtermOnDataCb = cb;
      return {
        dispose: () => {
          if (xtermOnDataCb === cb) xtermOnDataCb = null;
        },
      };
    }
    dispose() {}
  }
  return { Terminal: MockTerminal };
});

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit = xtermFits;
  },
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class MockWebLinksAddon {},
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

function renderWithQuery(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
    ),
  };
}

function sampleTerminal(
  overrides: Partial<HerdrCoreTerminal> & { readonly address: string },
): HerdrCoreTerminal {
  return {
    name: overrides.address,
    state: "live",
    cwd: "/workspace/linger",
    argv: ["claude"],
    labels: {},
    cols: 120,
    rows: 36,
    created_ms: 1_000,
    ...overrides,
  };
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = "blob";
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: (string | Uint8Array)[] = [];
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    const set = this.#listeners.get(type) ?? new Set();
    set.add(listener);
    this.#listeners.set(type, set);
  }

  send(data: string | Uint8Array) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", {});
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", {});
  }

  emitMessage(data: unknown) {
    this.emit("message", { data });
  }

  emit(type: string, event: unknown) {
    for (const cb of this.#listeners.get(type) ?? []) {
      cb(event);
    }
  }
}

afterEach(() => {
  cleanup();
  xtermWrites.length = 0;
  xtermResizes.length = 0;
  xtermThemes.length = 0;
  xtermOnDataCb = null;
  FakeWebSocket.instances = [];
  delete document.documentElement.dataset.theme;
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("herdr-core API client", () => {
  it("targets canonical Track 2 endpoints in relay mode and degrades cleanly on 404/501/network errors", async () => {
    const calls: { readonly url: string; readonly init?: RequestInit }[] = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/status")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/terminal/send")) {
        return new Response(
          JSON.stringify({
            error: { code: "BLOCKED", message: "Terminal is blocked" },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      throw new TypeError("network down");
    });

    const client = createHerdrCoreClient({
      computerId: "comp-1",
      baseOrigin: "https://linger.example.com",
      fetchImpl: fetchMock,
    });
    expect(client.transportMode).toBe("teamhub_relay");

    await expect(client.getStatus()).rejects.toMatchObject({
      name: "HerdrCoreApiError",
      kind: "not_implemented",
      status: 404,
    });
    expect(calls[0]!.url).toBe(
      "https://linger.example.com/api/v1/computers/comp-1/herdr-core/status",
    );

    await expect(
      client.sendPrompt({ address: "t1", text: "go" }),
    ).rejects.toMatchObject({
      kind: "blocked",
      status: 409,
    });

    await expect(client.listMachines()).rejects.toMatchObject({
      kind: "offline",
    });

    const wsUrl = client.buildAttachWsUrl({
      address: "vps/t2",
      cols: 100,
      rows: 32,
      observe: true,
      history: 200,
      resumed: true,
    });
    expect(wsUrl).toBe(
      "wss://linger.example.com/api/v1/computers/comp-1/herdr-core/attach?address=vps%2Ft2&cols=100&rows=32&observe=true&history=200&resumed=true",
    );
  });

  it("uses Desktop direct loopback bridge with bearer token when available", async () => {
    const fetchMock: typeof fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ templates: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const client = createHerdrCoreClient({
      computerId: "comp-local",
      directBridge: {
        running: true,
        baseUrl: "http://127.0.0.1:49123/herdr-core",
        wsBaseUrl: "ws://127.0.0.1:49123/herdr-core",
        token: "secret-bridge-token",
        detection: {
          installed: true,
          running: true,
          binaryPath: "/usr/local/bin/hc",
          socketPath: "/tmp/default.sock",
          session: "default",
          platform: "darwin",
          sharedCore: true,
          version: "0.1.21",
          installHint: "",
        },
      },
      fetchImpl: fetchMock,
    });

    expect(client.transportMode).toBe("desktop_direct");
    await client.listTemplates();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:49123/herdr-core/templates",
      expect.objectContaining({
        credentials: "omit",
        headers: expect.objectContaining({
          authorization: "Bearer secret-bridge-token",
        }),
      }),
    );

    const wsUrl = client.buildAttachWsUrl({
      address: "t1",
      cols: 80,
      rows: 24,
      observe: true,
    });
    expect(wsUrl).toContain("ws://127.0.0.1:49123/herdr-core/attach?");
    expect(wsUrl).toContain("token=secret-bridge-token");
  });

  it("classifies 503 not-installed responses separately from stopped-server unavailability", async () => {
    const fetchMock: typeof fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: "HERDR_CORE_UNAVAILABLE",
              message: "herdr-core is not installed on this Computer",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: "HERDR_CORE_NOT_INSTALLED",
              message: "Binary missing",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: "HERDR_CORE_UNAVAILABLE",
              message: "herdr-core daemon is not running",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        ),
      );

    const client = createHerdrCoreClient({
      computerId: "comp-1",
      baseOrigin: "https://linger.example.com",
      fetchImpl: fetchMock,
    });

    const err1 = await client.getStatus().catch((error: unknown) => error);
    expect(err1).toMatchObject({
      kind: "not_installed",
      status: 503,
      code: "HERDR_CORE_UNAVAILABLE",
    });
    expect(isHerdrCoreNotInstalledError(err1)).toBe(true);

    const err2 = await client.getStatus().catch((error: unknown) => error);
    expect(err2).toMatchObject({
      kind: "not_installed",
      status: 503,
      code: "HERDR_CORE_NOT_INSTALLED",
    });
    expect(isHerdrCoreNotInstalledError(err2)).toBe(true);

    const err3 = await client.getStatus().catch((error: unknown) => error);
    expect(err3).toMatchObject({
      kind: "unavailable",
      status: 503,
      code: "HERDR_CORE_UNAVAILABLE",
    });
    expect(isHerdrCoreNotInstalledError(err3)).toBe(false);

    // Defensive check when an unavailable error carries "not installed" directly.
    expect(
      isHerdrCoreNotInstalledError(
        new HerdrCoreApiError({
          status: 503,
          kind: "unavailable",
          code: "HERDR_CORE_UNAVAILABLE",
          message: "herdr-core is not installed on this Computer",
        }),
      ),
    ).toBe(true);
  });
});

describe("herdr-core tree, filtering, and herdr-app doc sync helpers", () => {
  it("pins blocked trees at the top and preserves parent-child nesting safely", () => {
    const terminals: HerdrCoreTerminal[] = [
      sampleTerminal({
        address: "t1",
        name: "idle-shell",
        status: { status: "idle" },
        created_ms: 3000,
      }),
      sampleTerminal({
        address: "t2",
        name: "lead",
        status: { state: "working", msg: "Orchestrating", progress: 60 },
        created_ms: 2000,
      }),
      sampleTerminal({
        address: "t3",
        name: "helper",
        parent: "t2",
        status: { state: "blocked", msg: "Need permission" },
        created_ms: 2500,
      }),
    ];

    const tree = buildTerminalTree(terminals);
    const flat = flattenTerminalTree(tree);
    // Parent tree containing blocked child t3 pins ahead of idle t1.
    expect(flat.map((n) => [n.terminal.address, n.depth])).toEqual([
      ["t2", 0],
      ["t3", 1],
      ["t1", 0],
    ]);
    expect(tree[0]!.descendantCount).toBe(1);
    expect(terminalStatusWord(terminals[0]!)).toBe("idle");
    expect(terminalStatusWord(terminals[2]!)).toBe("blocked");
    expect(isMachineConnected({ name: "vps", state: "connected" })).toBe(true);
    expect(isMachineConnected({ name: "vps", state: "unreachable" })).toBe(
      false,
    );
    expect(isMachineNeedsLogin({ name: "vps", state: "needs_login" })).toBe(
      true,
    );
    expect(isMachineConnected({ name: "vps", online: true })).toBe(true);
    expect(isMachineConnected({ name: "vps", online: false })).toBe(false);
    expect(isMachineNeedsLogin({ name: "vps", status: "needs_login" })).toBe(
      true,
    );
  });

  it("filters by machine, Room, Work Item, and groups/adopts terminals into herdr-app Spaces", () => {
    const terminals: HerdrCoreTerminal[] = [
      sampleTerminal({
        address: "t1",
        name: "reviewer",
        labels: {
          "linger.room": "room-alpha",
          "linger.work_item": "wi-42",
          "herdr.space": "sp-core",
        },
      }),
      sampleTerminal({
        address: "vps/t2",
        name: "remote-build",
        labels: { "linger.room": "room-beta" },
      }),
    ];

    expect(
      filterTerminals(terminals, {
        machine: "vps",
        roomOnly: false,
        workItemId: "",
        status: "all",
        search: "",
        showFinished: false,
      }).map((t) => t.address),
    ).toEqual(["vps/t2"]);

    expect(
      filterTerminals(terminals, {
        machine: "all",
        roomId: "room-alpha",
        roomOnly: true,
        workItemId: "wi-42",
        status: "all",
        search: "",
        showFinished: false,
      }).map((t) => t.address),
    ).toEqual(["t1"]);

    const parsed = parseHerdrAppDoc({
      spaces: [{ id: "sp-core", name: "Core Work", tabs: [] }],
    });
    const groups = groupTerminalsBySpace(terminals, parsed);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.spaceName).toBe("Core Work");
    expect(groups[1]!.spaceName).toBeNull();

    const adopted = buildHerdrAppAdoption({
      doc: parsed,
      terminal: terminals[1]!,
      spaceName: "Core Work",
    });
    expect(adopted.labels["herdr.space"]).toBe("sp-core");
    expect(adopted.labels["herdr.tab"]).toBe("tab-vps-t2");
    const updatedSpaces = adopted.nextDocValue.spaces as {
      readonly id: string;
      readonly tabs: readonly { readonly terminal?: string }[];
    }[];
    expect(updatedSpaces[0]!.tabs).toEqual(
      expect.arrayContaining([expect.objectContaining({ terminal: "vps/t2" })]),
    );
  });
});

describe("HerdrCoreWorkbench UI", () => {
  function createMockClient(overrides: Partial<HerdrCoreClient> = {}) {
    const status: HerdrCoreStatusResponse = {
      available: true,
      version: "0.1.21",
      core_id: "core-1",
      core_name: "mac-studio",
      pid: 1234,
      uptime_ms: 42_000,
      live_count: 2,
      finished_count: 0,
      blocked_count: 1,
      working_count: 1,
      machines: [{ name: "vps", host: "vps.dev", connected: true }],
    };
    const machines: HerdrCoreMachine[] = [
      { name: "vps", host: "vps.dev", connected: true },
    ];
    const terminals: HerdrCoreTerminal[] = [
      sampleTerminal({
        address: "t1",
        name: "reviewer",
        template: "reviewer",
        turn: 4,
        labels: { "linger.room": "room-1", "herdr.space": "sp-main" },
        status: {
          status: "blocked",
          kind: "permission",
          msg: "Approve shell command?",
        },
      }),
      sampleTerminal({
        address: "vps/t2",
        name: "builder",
        parent: "t1",
        labels: { "linger.room": "room-1" },
        status: { status: "working", msg: "Running tests", progress: 55 },
      }),
    ];

    const client: HerdrCoreClient = {
      computerId: "comp-1",
      transportMode: "teamhub_relay",
      directBridge: null,
      getStatus: vi.fn(async () => status),
      listTerminals: vi.fn(async () => ({ terminals, machines })),
      getTerminal: vi.fn(async (address) => ({
        terminal: terminals.find((t) => t.address === address) ?? terminals[0]!,
      })),
      readTerminal: vi.fn(async (address) => ({
        text: `Output for ${address}\nAllow tool? [y/n]`,
        complete: false,
        how: "screen",
        why: "blocked",
      })),
      launchTerminal: vi.fn(async () => ({
        terminal: sampleTerminal({ address: "t9", name: "fresh" }),
      })),
      sendPrompt: vi.fn(async () => ({ started: true, turn: 2 })),
      sendKeys: vi.fn(async () => ({ turn: 2 })),
      interruptTerminal: vi.fn(async () => ({
        outcome: "stopped",
        key: "esc",
      })),
      killTerminal: vi.fn(async () => ({ killed: true })),
      removeTerminal: vi.fn(async () => undefined),
      labelTerminal: vi.fn(async () => ({ ok: true })),
      putFile: vi.fn(async (input) => ({
        path: `/tmp/herdr/${input.name}`,
        name: input.name,
      })),
      listTemplates: vi.fn(async () => ({
        templates: [
          { name: "reviewer", description: "Read-only code review agent" },
        ],
      })),
      listMachines: vi.fn(async () => ({ machines })),
      getDoc: vi.fn(async () => ({
        value: { spaces: [{ id: "sp-main", name: "Main Space", tabs: [] }] },
        version: 1,
      })),
      putDoc: vi.fn(async () => ({ version: 2 })),
      buildAttachWsUrl: vi.fn(
        ({ address, observe }) =>
          `ws://127.0.0.1:49999/herdr-core/attach?address=${encodeURIComponent(address)}&observe=${String(observe)}`,
      ),
      ...overrides,
    };
    return client;
  }

  it("re-probes the desktop bridge on Check again without a remount", async () => {
    let installed = false;
    const getBridge = vi.fn(async () => ({
      running: true,
      baseUrl: "http://127.0.0.1:49999",
      wsBaseUrl: "ws://127.0.0.1:49999",
      token: "fixture",
      detection: { installed, running: false },
    }));
    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: { herdrCore: { getBridge } },
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ available: false, version: installed ? "1" : null }),
    );
    renderWithQuery(
      <HerdrCoreWorkbench computerId="comp-1" isDesktopLocalComputer />,
    );
    const button = await screen.findByRole("button", { name: "Check again" });
    installed = true;
    fireEvent.click(button);
    expect(
      await screen.findByRole("button", { name: "Start herdr-core" }),
    ).toBeVisible();
    expect(getBridge).toHaveBeenCalledTimes(2);
  });

  it("revokes light and pinned input when a filter excludes the selected target", async () => {
    const client = createMockClient();
    renderWithQuery(
      <HerdrCoreWorkbench
        computerId="comp-1"
        client={client}
        initialAddress="t1"
      />,
    );
    await screen.findByText(/Output for t1/);
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Yes — reviewer" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Take Over" }));
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "builder" },
    });
    expect(await screen.findByText(/Output for vps\/t2/)).toBeVisible();
    expect(screen.queryByText(/Output for t1/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Kill" })).toBeNull();
    expect(client.sendKeys).not.toHaveBeenCalled();
  });

  it("keeps one interactive attach across ten fullscreen round trips", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    const client = createMockClient();
    renderWithQuery(
      <HerdrCoreWorkbench
        computerId="comp-1"
        client={client}
        initialAddress="t1"
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Live PTY" }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0]!;
    act(() => ws.emitOpen());
    fireEvent.click(screen.getByTestId("herdr-take-over-toggle"));
    for (let i = 0; i < 20; i++)
      fireEvent.click(screen.getByTestId("herdr-toggle-fullscreen"));
    expect(ws.readyState).toBe(FakeWebSocket.OPEN);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("skips fitting a hidden host even after a queued resize", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    let notify: (() => void) | undefined;
    const OriginalObserver = globalThis.ResizeObserver;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          notify = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      render(<LazyXtermView address="t1" client={createMockClient()} />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
      const ws = FakeWebSocket.instances[0]!;
      act(() => ws.emitOpen());
      fireEvent.click(screen.getByTestId("herdr-take-over-toggle"));
      const before = xtermFits.mock.calls.length;
      vi.useFakeTimers();
      notify?.();
      screen.getByTestId("herdr-xterm-view").style.display = "none";
      await act(() => vi.advanceTimersByTimeAsync(150));
      expect(xtermFits).toHaveBeenCalledTimes(before);
    } finally {
      vi.unstubAllGlobals();
      expect(globalThis.ResizeObserver).toBe(OriginalObserver);
    }
  });
  it("renders Light Mode tree, transcript, quick keys, prompt send, herdr-app sync, and Launch Dialog with focus restore", async () => {
    const client = createMockClient();
    renderWithQuery(
      <HerdrCoreWorkbench
        client={client}
        computerId="comp-1"
        roomId="room-1"
      />,
    );

    // Loads terminal tree and displays transcript for top pinned blocked terminal.
    expect(await screen.findByText(/Output for t1/)).toBeVisible();
    expect(screen.getAllByText(/Approve shell command/).length).toBeGreaterThan(
      0,
    );
    expect(screen.getByText("1 sub-agent")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Take Over" }));
    // Pinned blocked attention strip supports immediate 1-click approval.
    fireEvent.click(screen.getByRole("button", { name: "Yes — reviewer" }));
    await waitFor(() =>
      expect(client.sendKeys).toHaveBeenCalledWith({
        address: "t1",
        keys: ["y", "enter"],
      }),
    );

    // Quick approval key bar in Light Mode dispatches terminal.keys.
    fireEvent.click(screen.getByRole("button", { name: "Enter" }));
    await waitFor(() =>
      expect(client.sendKeys).toHaveBeenCalledWith({
        address: "t1",
        keys: ["enter"],
      }),
    );

    // Default blocked reply uses safe CAS turn guard (if: "blocked", turn: 4).
    const replyInput = screen.getByPlaceholderText(
      /Reply to reviewer's blocked prompt/,
    );
    fireEvent.change(replyInput, {
      target: { value: "Allow read-only command" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    await waitFor(() =>
      expect(client.sendPrompt).toHaveBeenCalledWith({
        address: "t1",
        text: "Allow read-only command",
        if: "blocked",
        turn: 4,
      }),
    );
    expect(screen.getByTestId("herdr-action-feedback")).toHaveTextContent(
      "Delivered to reviewer",
    );

    // Enabling Bypass turn check dispatches force: true.
    fireEvent.click(screen.getByLabelText("Bypass turn check"));
    fireEvent.change(replyInput, {
      target: { value: "Proceed carefully" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    await waitFor(() =>
      expect(client.sendPrompt).toHaveBeenCalledWith({
        address: "t1",
        text: "Proceed carefully",
        force: true,
      }),
    );

    // Adopt terminal into herdr-app Space updates docs/herdr-app without hitting labelTerminal in relay mode.
    fireEvent.click(screen.getByRole("button", { name: "Add to Space" }));
    const spaceInput = screen.getByPlaceholderText("Space name…");
    fireEvent.change(spaceInput, { target: { value: "Main Space" } });
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    await waitFor(() =>
      expect(client.putDoc).toHaveBeenCalledWith(
        "herdr-app",
        expect.objectContaining({
          spaces: expect.arrayContaining([
            expect.objectContaining({ id: "sp-main" }),
          ]),
        }),
        { version: 1 },
      ),
    );
    expect(client.labelTerminal).not.toHaveBeenCalled();

    // Two-step inline Kill confirmation prevents accidental kills.
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));
    expect(client.killTerminal).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm kill" }));
    await waitFor(() => expect(client.killTerminal).toHaveBeenCalledWith("t1"));

    // Launch Dialog opens with role="dialog", visual Template Picker Cards, and Escape restores focus.
    const launchTrigger = screen.getByRole("button", { name: "New terminal" });
    launchTrigger.focus();
    fireEvent.click(launchTrigger);

    const dialog = await screen.findByRole("dialog", {
      name: "Launch terminal",
    });
    expect(dialog).toBeVisible();
    const reviewerCard = await within(dialog).findByRole("radio", {
      name: /reviewer/i,
    });
    fireEvent.click(reviewerCard);
    fireEvent.click(within(dialog).getByLabelText("Machine"));
    fireEvent.click(await within(dialog).findByRole("option", { name: "vps" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Launch" }));

    await waitFor(() =>
      expect(client.launchTerminal).toHaveBeenCalledWith(
        expect.objectContaining({
          template: "reviewer",
          on: "vps",
          labels: { "linger.room": "room-1" },
        }),
      ),
    );

    // Reopen dialog and press cancel event (Escape) to confirm focus returns to opener.
    launchTrigger.focus();
    fireEvent.click(launchTrigger);
    const dialog2 = await screen.findByRole("dialog", {
      name: "Launch terminal",
    });
    fireEvent(dialog2, new Event("cancel", { cancelable: true }));
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Launch terminal" }),
      ).not.toBeInTheDocument();
    });
    await waitFor(() => expect(launchTrigger).toHaveFocus());
  });

  it("preserves scroll position when reading history and surfaces stale-turn 409 conflicts", async () => {
    let readCall = 0;
    const client = createMockClient({
      readTerminal: vi.fn(async () => {
        readCall += 1;
        return {
          text:
            readCall === 1
              ? "Line 1\nLine 2\nLine 3"
              : "Line 1\nLine 2\nLine 3\nLine 4 (new)",
          complete: true,
          how: "screen",
        };
      }),
      sendPrompt: vi.fn(async () => {
        throw new HerdrCoreApiError({
          status: 409,
          kind: "conflict",
          message: "Turn mismatch",
        });
      }),
    });

    renderWithQuery(<HerdrCoreWorkbench client={client} computerId="comp-1" />);

    const transcript = await screen.findByTestId("herdr-transcript");
    expect(transcript).toHaveTextContent("Line 1");

    // Simulate user scrolling up to read earlier history.
    Object.defineProperty(transcript, "scrollHeight", {
      configurable: true,
      value: 1_000,
    });
    Object.defineProperty(transcript, "clientHeight", {
      configurable: true,
      value: 200,
    });
    transcript.scrollTop = 100;
    fireEvent.scroll(transcript);

    // Trigger manual refresh — scrollTop must NOT jump to 1000, and Jump to latest appears.
    const refreshButtons = screen.getAllByRole("button", { name: "Refresh" });
    fireEvent.click(refreshButtons[refreshButtons.length - 1]!);
    expect(await screen.findByText(/Line 4 \(new\)/)).toBeVisible();
    expect(transcript.scrollTop).toBe(100);
    const jumpBtn = screen.getByRole("button", { name: "Jump to latest" });
    expect(jumpBtn).toBeVisible();

    fireEvent.click(jumpBtn);
    expect(transcript.scrollTop).toBe(1_000);

    fireEvent.click(screen.getByRole("button", { name: "Take Over" }));
    // 409 conflict surfaces a clear stale-turn notice.
    fireEvent.change(
      screen.getByPlaceholderText(/Reply to reviewer's blocked prompt/),
      { target: { value: "Too late" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(
      await screen.findByText(
        "Terminal already moved on to a new turn — nothing was typed.",
      ),
    ).toBeVisible();
  });

  it("degrades gracefully when backend returns 501 not implemented and works at 390px mobile width", async () => {
    const client = createMockClient({
      getStatus: vi.fn(async () => {
        throw new HerdrCoreApiError({
          status: 501,
          kind: "not_implemented",
          message: "Not implemented",
        });
      }),
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    renderWithQuery(<HerdrCoreWorkbench client={client} computerId="comp-1" />);
    expect(
      await screen.findByText("Terminal control plane unavailable"),
    ).toBeVisible();
  });

  it("shows not-installed state without start command, pauses 503 polling, and re-checks on manual refresh", async () => {
    vi.useFakeTimers();
    const getStatus = vi.fn(async () => {
      throw new HerdrCoreApiError({
        status: 503,
        kind: "unavailable",
        code: "HERDR_CORE_UNAVAILABLE",
        message: "herdr-core is not installed on this Computer",
      });
    });
    const client = createMockClient({ getStatus });

    renderWithQuery(<HerdrCoreWorkbench client={client} computerId="comp-1" />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(
      screen.getByText("herdr-core is not installed on this Computer"),
    ).toBeVisible();
    expect(screen.queryByText("herdr-core is not running")).toBeNull();
    expect(screen.queryByText("hc server start")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Start herdr-core" }),
    ).toBeNull();
    expect(getStatus).toHaveBeenCalledTimes(1);

    // Waiting beyond multiple 10s intervals must not repeat background 503 polls.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(getStatus).toHaveBeenCalledTimes(1);

    // Explicit Check again triggers a single on-demand re-check.
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getStatus).toHaveBeenCalledTimes(2);

    // Still no background polling after the manual re-check returns not-installed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it("keeps not-running guidance and 10s polling when herdr-core is installed but stopped", async () => {
    vi.useFakeTimers();
    const getStatus = vi.fn(async () => {
      throw new HerdrCoreApiError({
        status: 503,
        kind: "unavailable",
        code: "HERDR_CORE_UNAVAILABLE",
        message: "herdr-core server is stopped",
      });
    });
    const client = createMockClient({ getStatus });

    renderWithQuery(<HerdrCoreWorkbench client={client} computerId="comp-1" />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByText("herdr-core is not running")).toBeVisible();
    expect(screen.getByText("hc server start")).toBeVisible();
    expect(getStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });
    expect(getStatus).toHaveBeenCalledTimes(2);
  });
});

describe("LazyXtermView interactive PTY attach", () => {
  it("defaults to observe mode, blocks typing until Take Over, streams PTY bytes, reconnects with resumed=true, and handles terminal.put", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const client = createHerdrCoreClient({
      computerId: "comp-1",
      baseOrigin: "http://127.0.0.1:3000",
    });
    const onStatus = vi.fn();

    const { rerender } = render(
      <LazyXtermView
        address="t1"
        client={client}
        initialCols={100}
        initialRows={30}
        onStatusMessage={onStatus}
      />,
    );

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws1 = FakeWebSocket.instances[0]!;
    expect(ws1.url).toContain("observe=true");
    expect(ws1.url).not.toContain("resumed=true");

    act(() => {
      ws1.emitOpen();
      ws1.emitMessage(
        JSON.stringify({
          type: "attached",
          observe: true,
          cols: 100,
          rows: 30,
        }),
      );
      ws1.emitMessage(new TextEncoder().encode("HELLO_PTY").buffer);
    });

    expect(screen.getByTestId("herdr-pty-mode-badge")).toHaveTextContent(
      "Observing (read-only)",
    );
    expect(xtermWrites).toHaveLength(1);
    expect(new TextDecoder().decode(xtermWrites[0] as Uint8Array)).toBe(
      "HELLO_PTY",
    );

    // Unrelated prop callback or polled dimension changes must NOT recreate the WebSocket!
    rerender(
      <LazyXtermView
        address="t1"
        client={client}
        initialCols={132}
        initialRows={42}
        onStatusMessage={vi.fn()}
      />,
    );
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Theme changes on documentElement update xterm options.theme live.
    const themesBefore = xtermThemes.length;
    document.documentElement.dataset.theme = "dark";
    await waitFor(() =>
      expect(xtermThemes.length).toBeGreaterThan(themesBefore),
    );

    // Typing while observing must NOT send binary bytes over WS.
    act(() => {
      xtermOnDataCb?.("blocked-keystroke");
    });
    expect(ws1.sent).toHaveLength(0);

    // Take Over sends { type: "mode", observe: false, cols, rows }, { type: "focus", focused: true },
    // and unlocks interactive binary input.
    fireEvent.click(screen.getByTestId("herdr-take-over-toggle"));
    expect(JSON.parse(ws1.sent[0] as string)).toMatchObject({
      type: "mode",
      observe: false,
      cols: 100,
      rows: 30,
    });
    expect(JSON.parse(ws1.sent[1] as string)).toEqual({
      type: "focus",
      focused: true,
    });
    act(() => {
      xtermOnDataCb?.("ls\n");
    });
    expect(new TextDecoder().decode(ws1.sent[2] as Uint8Array)).toBe("ls\n");

    // Drag-and-drop file uploads via WS put and surfaces put_result error or landed path.
    const file = new File(["image-bytes"], "shot.png", { type: "image/png" });
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => new TextEncoder().encode("image-bytes").buffer,
    });
    fireEvent.drop(screen.getByTestId("herdr-xterm-view"), {
      dataTransfer: { files: [file] },
    });
    await waitFor(() =>
      expect(
        ws1.sent.some(
          (entry) =>
            typeof entry === "string" && entry.includes('"type":"put"'),
        ),
      ).toBe(true),
    );
    act(() => {
      ws1.emitMessage(
        JSON.stringify({
          type: "put_result",
          ok: false,
          error: "Disk full",
        }),
      );
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Disk full");

    act(() => {
      ws1.emitMessage(
        JSON.stringify({
          type: "put_result",
          ok: true,
          path: "/tmp/herdr/shot.png",
          name: "shot.png",
        }),
      );
    });
    expect(screen.getByTestId("herdr-landed-file")).toHaveTextContent(
      "File landed at /tmp/herdr/shot.png",
    );

    // Closing socket triggers automatic reconnect with resumed=true.
    vi.useFakeTimers();
    act(() => {
      ws1.close();
    });
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1]!.url).toContain("resumed=true");
  });

  it("falls back to REST putFile when uploading in observe mode", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const fetchMock: typeof fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ path: "/tmp/herdr/spec.txt", name: "spec.txt" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const client = createHerdrCoreClient({
      computerId: "comp-1",
      baseOrigin: "http://127.0.0.1:3000",
      fetchImpl: fetchMock,
    });

    render(<LazyXtermView address="t1" client={client} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws1 = FakeWebSocket.instances[0]!;
    act(() => {
      ws1.emitOpen();
    });

    const file = new File(["hello"], "spec.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => new TextEncoder().encode("hello").buffer,
    });
    fireEvent.drop(screen.getByTestId("herdr-xterm-view"), {
      dataTransfer: { files: [file] },
    });

    expect(await screen.findByTestId("herdr-landed-file")).toHaveTextContent(
      "File landed at /tmp/herdr/spec.txt",
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:3000/api/v1/computers/comp-1/herdr-core/terminal/put",
      expect.objectContaining({ method: "POST" }),
    );
    expect(ws1.sent).toHaveLength(0);
  });

  it("stops reconnecting once the server sends a terminal closed frame", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const client = createHerdrCoreClient({
      computerId: "comp-1",
      baseOrigin: "http://127.0.0.1:3000",
    });

    render(<LazyXtermView address="t1" client={client} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws1 = FakeWebSocket.instances[0]!;

    act(() => {
      ws1.emitOpen();
      ws1.emitMessage(
        JSON.stringify({
          type: "attached",
          observe: true,
          cols: 80,
          rows: 24,
        }),
      );
    });

    vi.useFakeTimers();
    act(() => {
      ws1.emitMessage(JSON.stringify({ type: "closed" }));
      ws1.close();
    });

    expect(
      screen.getByTestId("herdr-xterm-view").querySelector("[data-pty-phase]"),
    ).toHaveAttribute("data-pty-phase", "closed");

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(
      screen.getByTestId("herdr-xterm-view").querySelector("[data-pty-phase]"),
    ).toHaveAttribute("data-pty-phase", "closed");
  });

  it("bounds reconnect attempts when sockets open and close before attaching", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });

    const client = createHerdrCoreClient({
      computerId: "comp-1",
      baseOrigin: "http://127.0.0.1:3000",
    });

    render(<LazyXtermView address="t1" client={client} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers();
    for (let index = 0; index < 6; index += 1) {
      const current = FakeWebSocket.instances.at(-1)!;
      act(() => {
        current.emitOpen();
        current.close();
      });
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
    }

    // Initial connection + 5 bounded reconnect attempts, then stops in closed phase.
    expect(FakeWebSocket.instances).toHaveLength(6);
    expect(
      screen.getByTestId("herdr-xterm-view").querySelector("[data-pty-phase]"),
    ).toHaveAttribute("data-pty-phase", "closed");

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(6);
  });
});

describe("HerdrCoreCockpitCard Magpie telemetry widget", () => {
  it("renders live/working/blocked/error tallies, online machines, and jumps to blocked agents", () => {
    const onSelect = vi.fn();
    const onOpen = vi.fn();
    renderWithQuery(
      <HerdrCoreCockpitCard
        computerId="comp-1"
        onOpenWorkbench={onOpen}
        onSelectTerminal={onSelect}
        status={{
          available: true,
          version: "0.1.21",
          core_id: "core-1",
          core_name: "mac",
          pid: 100,
          uptime_ms: 5000,
          live_count: 3,
          finished_count: 1,
          blocked_count: 1,
          working_count: 1,
          machines: [
            { name: "vps", connected: true },
            { name: "wsl", connected: false },
          ],
        }}
        terminals={[
          sampleTerminal({
            address: "t1",
            name: "deploy-agent",
            status: { status: "blocked", msg: "Confirm production push" },
          }),
          sampleTerminal({
            address: "t2",
            name: "test-runner",
            status: { status: "error", msg: "Unit test failed" },
          }),
        ]}
      />,
    );

    expect(screen.getByTestId("herdr-core-identity")).toHaveTextContent(
      "herdr-core 0.1.21 · mac",
    );
    expect(screen.getByText("3 live")).toBeVisible();
    expect(screen.getByText("1 working")).toBeVisible();
    expect(screen.getAllByText("1 waiting").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("1 error")).toBeVisible();
    expect(screen.getByText("2/3 machines")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /deploy-agent/ }));
    expect(onSelect).toHaveBeenCalledWith("t1");

    fireEvent.click(screen.getByRole("button", { name: "Open workbench" }));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("supports Compact density, offline/unavailable states, and blocked-agent fallback jump", async () => {
    const onOpen = vi.fn();
    const { queryClient, rerender } = renderWithQuery(
      <HerdrCoreCockpitCard
        computerId="comp-1"
        density="compact"
        onOpenWorkbench={onOpen}
        status={{
          available: true,
          version: "0.1.21",
          core_id: "core-1",
          core_name: "mac-studio",
          pid: 100,
          uptime_ms: 5000,
          live_count: 2,
          finished_count: 1,
          blocked_count: 1,
          working_count: 1,
          machines: [],
        }}
        terminals={[]}
      />,
    );

    expect(screen.getByTestId("herdr-core-cockpit-card")).toHaveAttribute(
      "data-cockpit-density",
      "compact",
    );
    expect(screen.getByTestId("herdr-core-identity")).toHaveTextContent(
      "herdr-core 0.1.21 · mac-studio",
    );
    expect(
      document.querySelector("[data-cockpit-herdr-verbose]"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Jump to waiting/i }));
    expect(onOpen).toHaveBeenCalledOnce();

    // Unavailable state degrades gracefully.
    rerender(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreCockpitCard
          computerId="comp-1"
          onOpenWorkbench={onOpen}
          status={{
            available: false,
            version: null,
            core_id: null,
            core_name: null,
            pid: null,
            uptime_ms: null,
            live_count: 0,
            finished_count: 0,
            blocked_count: 0,
            working_count: 0,
            machines: [],
          }}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText("herdr-core unavailable")).toBeVisible();
    expect(screen.getByTestId("herdr-core-degraded-note")).toBeVisible();

    // Offline computer state degrades without querying.
    rerender(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreCockpitCard
          computerId="comp-1"
          computerOnline={false}
          onOpenWorkbench={onOpen}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText("herdr-core offline")).toBeVisible();
  });

  it("reports not-installed status without start command when status returns not installed", async () => {
    const client = createHerdrCoreClient({
      computerId: "comp-1",
      baseOrigin: "https://linger.example.com",
      fetchImpl: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                code: "HERDR_CORE_UNAVAILABLE",
                message: "herdr-core is not installed on this Computer",
              },
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          ),
      ),
    });

    renderWithQuery(
      <HerdrCoreCockpitCard client={client} computerId="comp-1" />,
    );

    expect(await screen.findByText("herdr-core not installed")).toBeVisible();
    expect(screen.queryByText("hc server start")).toBeNull();
  });
});

describe("herdr-core clipboard and reduced-motion hardening", () => {
  function stubClipboard(
    clipboard: { writeText: (value: string) => Promise<void> } | undefined,
    execCommandResult: boolean,
  ) {
    defineGlobalProperty(navigator, "clipboard", {
      configurable: true,
      value: clipboard,
    });
    const execCommand = vi.fn(() => execCommandResult);
    defineGlobalProperty(document, "execCommand", {
      configurable: true,
      value: execCommand,
    });
    return { execCommand };
  }

  it("routes HerdrCoreCockpitCard copy through writeClipboardText with fallback and failure alert", async () => {
    const unavailableStatus: HerdrCoreStatusResponse = {
      available: false,
      version: null,
      core_id: null,
      core_name: null,
      pid: null,
      uptime_ms: null,
      live_count: 0,
      finished_count: 0,
      blocked_count: 0,
      working_count: 0,
      machines: [],
    };

    // Rejection with failing execCommand reports Copy failed without setting Copied.
    const rejectWrite = vi.fn(async () => {
      throw new DOMException("Denied", "NotAllowedError");
    });
    stubClipboard({ writeText: rejectWrite }, false);
    renderWithQuery(
      <HerdrCoreCockpitCard computerId="comp-1" status={unavailableStatus} />,
    );

    const copyBtn = screen.getByRole("button", { name: "Copy command" });
    fireEvent.click(copyBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");
    expect(copyBtn).toHaveTextContent("Copy command");

    // Undefined navigator.clipboard falls back to execCommand("copy") and succeeds.
    const { execCommand } = stubClipboard(undefined, true);
    fireEvent.click(copyBtn);
    await waitFor(() => expect(copyBtn).toHaveTextContent("Copied"));
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("surfaces Copy failed across Workbench start command, Workbench header address, Sidebar list address, and Light View landed path", async () => {
    const rejectWrite = vi.fn(async () => {
      throw new Error("Permission denied");
    });
    stubClipboard({ writeText: rejectWrite }, false);

    // 1. Unavailable Workbench start command copy failure.
    const unavailableClient = createHerdrCoreClient({
      computerId: "comp-1",
      baseOrigin: "http://127.0.0.1:3000",
      fetchImpl: vi.fn(
        async () =>
          new Response(JSON.stringify({ available: false }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    });
    const unavailableView = renderWithQuery(
      <HerdrCoreWorkbench client={unavailableClient} computerId="comp-1" />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Copy command" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");
    unavailableView.unmount();

    // 2. Live Workbench: header address, sidebar row address, and Light View landed file path.
    const liveTerminal = sampleTerminal({
      address: "t1",
      name: "reviewer",
    });
    const liveClient: HerdrCoreClient = {
      computerId: "comp-1",
      transportMode: "teamhub_relay",
      directBridge: null,
      getStatus: vi.fn(async () => ({
        available: true,
        version: "0.1.21",
        core_id: "core-1",
        core_name: "mac",
        pid: 1,
        uptime_ms: 1000,
        live_count: 1,
        finished_count: 0,
        blocked_count: 0,
        working_count: 0,
        machines: [],
      })),
      listTerminals: vi.fn(async () => ({
        terminals: [liveTerminal],
        machines: [],
      })),
      getTerminal: vi.fn(async () => ({ terminal: liveTerminal })),
      readTerminal: vi.fn(async () => ({
        text: "ready",
        complete: true,
        how: "screen",
      })),
      launchTerminal: vi.fn(async () => ({ terminal: liveTerminal })),
      sendPrompt: vi.fn(async () => ({ started: true, turn: 1 })),
      sendKeys: vi.fn(async () => ({ turn: 1 })),
      interruptTerminal: vi.fn(async () => ({ outcome: "stopped" })),
      killTerminal: vi.fn(async () => ({ killed: true })),
      removeTerminal: vi.fn(async () => undefined),
      labelTerminal: vi.fn(async () => ({ ok: true })),
      putFile: vi.fn(async (input) => ({
        path: `/tmp/herdr/${input.name}`,
        name: input.name,
      })),
      listTemplates: vi.fn(async () => ({ templates: [] })),
      listMachines: vi.fn(async () => ({ machines: [] })),
      getDoc: vi.fn(async () => ({ value: { spaces: [] }, version: 1 })),
      putDoc: vi.fn(async () => ({ version: 2 })),
      buildAttachWsUrl: vi.fn(
        () => "ws://127.0.0.1:49999/herdr-core/attach?address=t1",
      ),
    };

    renderWithQuery(
      <HerdrCoreWorkbench client={liveClient} computerId="comp-1" />,
    );
    expect(await screen.findByText("ready")).toBeVisible();

    // Header copy-address button reports Copy failed.
    fireEvent.click(screen.getByTestId("herdr-copy-address"));
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(1));
    expect(screen.getByRole("alert")).toHaveTextContent("Copy failed");

    // Sidebar list row copy-address button also uses writeClipboardText and reports Copy failed.
    const sidebar = screen.getByTestId("herdr-terminal-list");
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Copy address t1" }),
    );
    expect(await within(sidebar).findByRole("alert")).toHaveTextContent(
      "Copy failed",
    );

    fireEvent.click(screen.getByRole("button", { name: "Take Over" }));
    // Light view landed file copy-path button reports Copy failed on rejection and succeeds on fallback.
    const lightView = screen.getByTestId("herdr-light-view");
    const uploadInput = lightView.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => new TextEncoder().encode("notes").buffer,
    });
    fireEvent.change(uploadInput, { target: { files: [file] } });
    expect(
      await within(lightView).findByText("File landed at /tmp/herdr/notes.txt"),
    ).toBeVisible();

    fireEvent.click(
      within(lightView).getByRole("button", { name: "Copy path" }),
    );
    expect(await within(lightView).findByRole("alert")).toHaveTextContent(
      "Copy failed",
    );

    stubClipboard(undefined, true);
    fireEvent.click(
      within(lightView).getByRole("button", { name: "Copy path" }),
    );
    await waitFor(() =>
      expect(within(lightView).getByText("Copied")).toBeVisible(),
    );
    expect(within(lightView).queryByRole("alert")).toBeNull();
  });

  it("handles LazyXtermView landed path copy failure and gates pulse dots behind motion-safe", async () => {
    defineGlobalProperty(globalThis, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
    stubClipboard(
      {
        writeText: vi.fn(async () => {
          throw new Error("Blocked");
        }),
      },
      false,
    );

    const client = createHerdrCoreClient({
      computerId: "comp-1",
      baseOrigin: "http://127.0.0.1:3000",
    });

    const { container } = render(
      <LazyXtermView address="t1" client={client} />,
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    // Connecting phase dot uses motion-safe:animate-pulse rather than ungated animate-pulse.
    const connectingDot = container.querySelector(
      '[data-pty-phase="connecting"] > span[aria-hidden="true"]',
    );
    expect(connectingDot).toHaveClass("motion-safe:animate-pulse");
    expect(connectingDot).not.toHaveClass("animate-pulse");

    const ws = FakeWebSocket.instances[0]!;
    act(() => {
      ws.emitOpen();
      ws.emitMessage(
        JSON.stringify({
          type: "put_result",
          ok: true,
          path: "/tmp/herdr/report.md",
          name: "report.md",
        }),
      );
    });

    const copyButton = screen.getByRole("button", { name: "Copy path" });
    fireEvent.click(copyButton);
    expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");
    expect(copyButton).toHaveTextContent("Copy path");

    // Closing transitions to reconnecting phase whose dot is also motion-safe gated.
    act(() => {
      ws.close();
    });
    const reconnectingDot = container.querySelector(
      '[data-pty-phase="reconnecting"] > span[aria-hidden="true"]',
    );
    expect(reconnectingDot).toHaveClass("motion-safe:animate-pulse");
    expect(reconnectingDot).not.toHaveClass("animate-pulse");
  });

  it("catches rejected quick-key actions into a dismissible alert and drops stale launch responses across computer switches", async () => {
    const blockedTerm = sampleTerminal({
      address: "t-blocked",
      name: "builder",
      status: {
        kind: "permission",
        msg: "Allow git push?",
        state: "blocked",
      },
    });
    const comp2Term = sampleTerminal({
      address: "t-comp2",
      name: "comp2-shell",
    });

    let resolveComp1Launch:
      | ((value: { terminal: HerdrCoreTerminal }) => void)
      | undefined;

    const comp1Client: HerdrCoreClient = {
      computerId: "comp-1",
      transportMode: "teamhub_relay",
      directBridge: null,
      getStatus: vi.fn(async () => ({
        available: true,
        version: "0.1.21",
        core_id: "core-1",
        core_name: "mac-1",
        pid: 1,
        uptime_ms: 1000,
        live_count: 1,
        finished_count: 0,
        blocked_count: 1,
        working_count: 0,
        machines: [],
      })),
      listTerminals: vi.fn(async () => ({
        terminals: [blockedTerm],
        machines: [],
      })),
      getTerminal: vi.fn(async () => ({ terminal: blockedTerm })),
      readTerminal: vi.fn(async () => ({
        text: "comp1 output",
        complete: true,
        how: "screen",
      })),
      launchTerminal: vi.fn(
        () =>
          new Promise<{ terminal: HerdrCoreTerminal }>((resolve) => {
            resolveComp1Launch = resolve;
          }),
      ),
      sendPrompt: vi.fn(async () => ({ started: true, turn: 1 })),
      sendKeys: vi.fn(async () => {
        throw new Error("Terminal disconnected");
      }),
      interruptTerminal: vi.fn(async () => ({ outcome: "stopped" })),
      killTerminal: vi.fn(async () => ({ killed: true })),
      removeTerminal: vi.fn(async () => undefined),
      labelTerminal: vi.fn(async () => ({ ok: true })),
      putFile: vi.fn(async () => ({ path: "/tmp/x", name: "x" })),
      listTemplates: vi.fn(async () => ({ templates: [] })),
      listMachines: vi.fn(async () => ({ machines: [] })),
      getDoc: vi.fn(async () => ({ value: { spaces: [] }, version: 1 })),
      putDoc: vi.fn(async () => ({ version: 2 })),
      buildAttachWsUrl: vi.fn(() => "ws://127.0.0.1:49999/attach"),
    };

    const comp2Client: HerdrCoreClient = {
      ...comp1Client,
      computerId: "comp-2",
      getStatus: vi.fn(async () => ({
        available: true,
        version: "0.1.21",
        core_id: "core-2",
        core_name: "mac-2",
        pid: 2,
        uptime_ms: 1000,
        live_count: 1,
        finished_count: 0,
        blocked_count: 0,
        working_count: 0,
        machines: [],
      })),
      listTerminals: vi.fn(async () => ({
        terminals: [comp2Term],
        machines: [],
      })),
      readTerminal: vi.fn(async () => ({
        text: "comp2 output",
        complete: true,
        how: "screen",
      })),
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench client={comp1Client} computerId="comp-1" />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("comp1 output")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Take Over" }));
    // Quick-key rejection is caught and surfaced in a dismissible alert banner.
    fireEvent.click(screen.getByRole("button", { name: "Yes — builder" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Terminal disconnected");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();

    // Open Launch dialog and start a pending launch on comp-1.
    fireEvent.click(screen.getByRole("button", { name: "New terminal" }));
    const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
    fireEvent.click(screen.getByRole("button", { name: "Launch" }));

    // While pending, Cancel is disabled so the launch dialog cannot be dismissed mid-flight.
    await waitFor(() => expect(cancelBtn).toBeDisabled());

    // Switching computerId resets the launch dialog and ignores comp-1's late resolution.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench client={comp2Client} computerId="comp-2" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("comp2 output")).toBeVisible();

    await act(async () => {
      resolveComp1Launch?.({
        terminal: sampleTerminal({
          address: "t-stale-comp1",
          name: "stale-term",
        }),
      });
    });

    expect(screen.getByText("comp2 output")).toBeVisible();
    expect(screen.queryByText("stale-term")).toBeNull();
  });

  it("resets startingLocalCore across computer switches so the Start button never stays stuck busy", async () => {
    let resolveStart:
      | ((value: { ok: boolean; error?: string }) => void)
      | undefined;
    const startServer = vi.fn(
      () =>
        new Promise<{ ok: boolean; error?: string }>((resolve) => {
          resolveStart = resolve;
        }),
    );
    const getBridge = vi.fn(async () => ({
      available: false,
      baseUrl: null,
      token: null,
      detection: {
        installed: true,
        running: false,
        installHint: "Run hc server start",
      },
    }));

    defineGlobalProperty(window, "lingerDesktop", {
      configurable: true,
      value: {
        herdrCore: {
          getBridge,
          startServer,
        },
      },
    });

    const makeUnavailableClient = (computerId: string): HerdrCoreClient => ({
      computerId,
      transportMode: "teamhub_relay",
      directBridge: null,
      getStatus: vi.fn(async () => ({
        available: false,
        version: "",
        core_id: "",
        core_name: "",
        pid: 0,
        uptime_ms: 0,
        live_count: 0,
        finished_count: 0,
        blocked_count: 0,
        working_count: 0,
        machines: [],
      })),
      listTerminals: vi.fn(async () => ({ terminals: [], machines: [] })),
      getTerminal: vi.fn(async () => ({
        terminal: sampleTerminal({ address: "t-unavailable" }),
      })),
      readTerminal: vi.fn(async () => ({
        text: "",
        complete: true,
        how: "screen",
      })),
      launchTerminal: vi.fn(async () => ({
        terminal: sampleTerminal({ address: "t-unavailable" }),
      })),
      sendPrompt: vi.fn(async () => ({ started: true, turn: 1 })),
      sendKeys: vi.fn(async () => ({ ok: true })),
      interruptTerminal: vi.fn(async () => ({ outcome: "stopped" })),
      killTerminal: vi.fn(async () => ({ killed: true })),
      removeTerminal: vi.fn(async () => undefined),
      labelTerminal: vi.fn(async () => ({ ok: true })),
      putFile: vi.fn(async () => ({ path: "/tmp/x", name: "x" })),
      listTemplates: vi.fn(async () => ({ templates: [] })),
      listMachines: vi.fn(async () => ({ machines: [] })),
      getDoc: vi.fn(async () => ({ value: { spaces: [] }, version: 1 })),
      putDoc: vi.fn(async () => ({ version: 2 })),
      buildAttachWsUrl: vi.fn(() => "ws://127.0.0.1:49999/attach"),
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const comp1Client = makeUnavailableClient("comp-1");
    const comp2Client = makeUnavailableClient("comp-2");

    const view = render(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench
          client={comp1Client}
          computerId="comp-1"
          isDesktopLocalComputer
        />
      </QueryClientProvider>,
    );

    const startBtn = await screen.findByRole("button", {
      name: "Start herdr-core",
    });
    fireEvent.click(startBtn);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Starting…" })).toBeDisabled(),
    );

    // Switching computerId without remounting must immediately clear startingLocalCore.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench
          client={comp2Client}
          computerId="comp-2"
          isDesktopLocalComputer
        />
      </QueryClientProvider>,
    );

    const comp2StartBtn = await screen.findByRole("button", {
      name: "Start herdr-core",
    });
    expect(comp2StartBtn).toBeEnabled();

    // Resolving comp-1's late startServer must not affect comp-2.
    await act(async () => {
      resolveStart?.({ ok: false, error: "Stale comp-1 failure" });
    });
    expect(
      screen.getByRole("button", { name: "Start herdr-core" }),
    ).toBeEnabled();
    expect(screen.queryByText("Stale comp-1 failure")).toBeNull();
  });

  it("uses a monotonic epoch guard to reject ABA (comp-1 -> comp-2 -> comp-1) stale launch responses", async () => {
    const comp1Term = sampleTerminal({
      address: "t-comp1",
      name: "comp1-shell",
    });
    const comp2Term = sampleTerminal({
      address: "t-comp2",
      name: "comp2-shell",
    });

    const pendingLaunches: Array<
      (value: { terminal: HerdrCoreTerminal }) => void
    > = [];

    const makeClient = (
      computerId: string,
      terminal: HerdrCoreTerminal,
      output: string,
    ): HerdrCoreClient => ({
      computerId,
      transportMode: "teamhub_relay",
      directBridge: null,
      getStatus: vi.fn(async () => ({
        available: true,
        version: "0.1.21",
        core_id: `core-${computerId}`,
        core_name: computerId,
        pid: 1,
        uptime_ms: 1000,
        live_count: 1,
        finished_count: 0,
        blocked_count: 0,
        working_count: 0,
        machines: [],
      })),
      listTerminals: vi.fn(async () => ({
        terminals: [terminal],
        machines: [],
      })),
      getTerminal: vi.fn(async () => ({ terminal })),
      readTerminal: vi.fn(async () => ({
        text: output,
        complete: true,
        how: "screen",
      })),
      launchTerminal: vi.fn(
        () =>
          new Promise<{ terminal: HerdrCoreTerminal }>((resolve) => {
            pendingLaunches.push(resolve);
          }),
      ),
      sendPrompt: vi.fn(async () => ({ started: true, turn: 1 })),
      sendKeys: vi.fn(async () => ({ ok: true })),
      interruptTerminal: vi.fn(async () => ({ outcome: "stopped" })),
      killTerminal: vi.fn(async () => ({ killed: true })),
      removeTerminal: vi.fn(async () => undefined),
      labelTerminal: vi.fn(async () => ({ ok: true })),
      putFile: vi.fn(async () => ({ path: "/tmp/x", name: "x" })),
      listTemplates: vi.fn(async () => ({ templates: [] })),
      listMachines: vi.fn(async () => ({ machines: [] })),
      getDoc: vi.fn(async () => ({ value: { spaces: [] }, version: 1 })),
      putDoc: vi.fn(async () => ({ version: 2 })),
      buildAttachWsUrl: vi.fn(() => "ws://127.0.0.1:49999/attach"),
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const comp1Client = makeClient("comp-1", comp1Term, "comp1 screen");
    const comp2Client = makeClient("comp-2", comp2Term, "comp2 screen");

    const view = render(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench client={comp1Client} computerId="comp-1" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("comp1 screen")).toBeVisible();

    // Start Launch #1 on comp-1 (leaves pendingLaunches[0] unresolved).
    fireEvent.click(screen.getByRole("button", { name: "New terminal" }));
    fireEvent.click(await screen.findByRole("button", { name: "Launch" }));
    await waitFor(() => expect(pendingLaunches).toHaveLength(1));

    // ABA switch: comp-1 -> comp-2 -> comp-1 without remounting.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench client={comp2Client} computerId="comp-2" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("comp2 screen")).toBeVisible();

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench client={comp1Client} computerId="comp-1" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("comp1 screen")).toBeVisible();

    // Open Launch #2 on comp-1 and keep it in-flight.
    fireEvent.click(screen.getByRole("button", { name: "New terminal" }));
    const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
    fireEvent.click(screen.getByRole("button", { name: "Launch" }));
    await waitFor(() => expect(pendingLaunches).toHaveLength(2));
    await waitFor(() => expect(cancelBtn).toBeDisabled());

    // Updating initialAddress on the same computer must not dismiss the active Launch dialog.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench
          client={comp1Client}
          computerId="comp-1"
          initialAddress="t-comp1"
        />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(cancelBtn).toBeDisabled();

    // Resolving stale Launch #1 from the earlier comp-1 epoch must NOT close Launch #2's dialog.
    await act(async () => {
      pendingLaunches[0]?.({
        terminal: sampleTerminal({
          address: "t-stale-aba",
          name: "stale-aba-term",
        }),
      });
    });
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    // Resolving Launch #2 closes the dialog cleanly.
    await act(async () => {
      pendingLaunches[1]?.({
        terminal: sampleTerminal({
          address: "t-fresh-comp1",
          name: "fresh-term",
        }),
      });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
