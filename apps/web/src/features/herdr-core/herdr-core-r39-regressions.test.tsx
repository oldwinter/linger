import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createRef, useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubApi } from "@/features/teamhub/teamhub-api";

import { createHerdrCoreClient } from "./api";
import {
  applyHerdrCoreEvent,
  applyHerdrCoreSnapshot,
  useHerdrCoreEvents,
} from "./herdr-core-events";
import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import { LaunchTerminalDialog } from "./launch-terminal-dialog";
import { HerdrCoreStatusPill } from "./status-pill";
import { addPane, emptyLayout, paneFor, type Layout } from "./terminal-layout";
import { TerminalSidebarList } from "./terminal-sidebar-list";
import { createMockClient, sampleTerminal } from "./terminal-test-fixtures";
import { TerminalWorkspace } from "./terminal-workspace";
import {
  filterTerminals,
  formatSpaceDisplayLabel,
  groupTerminalsBySpace,
  parseHerdrAppDoc,
} from "./tree";
import type {
  HerdrCoreEventsHandlers,
  HerdrCoreMachine,
  HerdrCoreTemplate,
  HerdrCoreTerminal,
  HerdrCoreTerminalsResponse,
} from "./types";
import { useWorkbenchLayout } from "./workbench-layout";
import { startXtermAttachSession } from "./xterm-attach-session";

vi.mock("./lazy-xterm-view", () => ({
  default: ({
    toolbar,
    toolbarTrailing,
    compactHeader,
  }: {
    readonly toolbar?: () => ReactNode;
    readonly toolbarTrailing?: (writable: boolean) => ReactNode;
    readonly compactHeader?: boolean;
  }) => (
    <div
      data-pane-density={compactHeader ? "compact" : "full"}
      data-pane-toolbar
      className="flex min-w-0 flex-wrap items-center justify-between overflow-hidden sm:flex-nowrap"
    >
      {toolbar?.()}
      {toolbarTrailing?.(false)}
    </div>
  ),
  LazyXtermView: () => <div data-testid="mock-xterm" />,
}));

function renderWithQuery(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
    ),
  };
}

class MockAttachWebSocket {
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockAttachWebSocket[] = [];
  readyState = MockAttachWebSocket.OPEN;
  binaryType = "arraybuffer";
  private readonly listeners = new Map<
    string,
    Set<(event: { data?: unknown }) => void>
  >();
  readonly sent: unknown[] = [];

  constructor(readonly url: string) {
    MockAttachWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: (event: { data?: unknown }) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  send(data: unknown) {
    this.sent.push(data);
  }

  close() {
    this.readyState = MockAttachWebSocket.CLOSED;
  }

  emit(type: string, event: { data?: unknown } = {}) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }
}

afterEach(() => {
  cleanup();
  MockAttachWebSocket.instances = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("#1607 herdr-core SSE/WS/LaunchTerminalDialog crash hardening", () => {
  it("sanitizes malformed SSE status/foreground/finished frames and renders StatusPill without .trim() crash", () => {
    const baseTerm = sampleTerminal({ address: "local/t-alpha" });
    const prev: HerdrCoreTerminalsResponse = {
      terminals: [baseTerm],
      machines: [],
    };

    const applied = applyHerdrCoreEvent(
      prev,
      {
        seq: 100,
        terminal: "local/t-alpha",
        type: "status",
        data: {
          status: { state: "working", msg: 12345, app: 67890 },
        },
      },
      { includeFinished: false },
    );

    const updated = applied.next!.terminals[0]!;
    expect(updated.status?.state).toBe("working");
    expect(updated.status?.msg).toBeUndefined();
    expect(updated.status?.app).toBeUndefined();

    // Direct malformed terminal prop also renders safely in HerdrCoreStatusPill.
    const malformedTerminal = {
      ...baseTerm,
      template: 999 as unknown as string,
      reason: 42 as unknown as string,
      status: {
        state: "working",
        msg: 12345 as unknown as string,
        app: 67890 as unknown as string,
      },
    } satisfies HerdrCoreTerminal;
    render(<HerdrCoreStatusPill terminal={malformedTerminal} />);
    expect(screen.getByText("Working")).toBeInTheDocument();

    // Malformed foreground.cwd does not corrupt foreground_cwd with non-string.
    const fgApplied = applyHerdrCoreEvent(
      applied.next,
      {
        seq: 101,
        terminal: "local/t-alpha",
        type: "foreground",
        data: { cwd: 12345, name: 67890 },
      },
      { includeFinished: false },
    );
    expect(fgApplied.next?.terminals[0]?.foreground?.cwd).toBeUndefined();
  });

  it('ignores JSON "null", primitive, and array frames on WebSocket /attach without throwing', async () => {
    vi.stubGlobal("WebSocket", MockAttachWebSocket);
    const onStatus = vi.fn();
    const setPhase = vi.fn();
    const setErrorText = vi.fn();
    const host = document.createElement("div");
    const client = createMockClient();

    const dispose = startXtermAttachSession({
      address: "local/t-alpha",
      client,
      history: 100,
      initialSizeRef: { current: { cols: 80, rows: 24 } },
      fontSizeRef: { current: 13 },
      hostRef: { current: host },
      wsRef: createRef<WebSocket | null>(),
      termRef: { current: null },
      fitRef: { current: null },
      rendererRef: { current: null },
      visibleRef: { current: true },
      searchAddonRef: { current: null },
      focusRef: { current: false },
      onEscapeFocusRef: { current: undefined },
      shortcutsRef: {
        current: {
          openSearch: vi.fn(),
          zoomIn: vi.fn(),
          zoomOut: vi.fn(),
          resetZoom: vi.fn(),
        },
      },
      observeRef: { current: true },
      onStatusRef: { current: onStatus },
      setObserve: vi.fn(),
      setPhase,
      setErrorText,
      setUploading: vi.fn(),
      setLandedFile: vi.fn(),
      setObserveNudge: vi.fn(),
      setSurfaceBg: vi.fn(),
      setSearchResults: vi.fn(),
    });

    await waitFor(() => expect(MockAttachWebSocket.instances.length).toBe(1));
    const ws = MockAttachWebSocket.instances[0]!;

    expect(() => {
      ws.emit("message", { data: "null" });
      ws.emit("message", { data: "123" });
      ws.emit("message", { data: '"hello"' });
      ws.emit("message", { data: "[]" });
      ws.emit("message", { data: "{}" });
    }).not.toThrow();

    expect(onStatus).not.toHaveBeenCalled();

    ws.emit("message", {
      data: JSON.stringify({ type: "attached", observe: true }),
    });
    expect(onStatus).toHaveBeenCalledWith(
      expect.objectContaining({ type: "attached" }),
    );
    dispose();
  });

  it("handles [null] entries in templates, machines, fallback tenants, and work-items in LaunchTerminalDialog", async () => {
    const teamHubApi = {
      GET: vi.fn(async (path: string) => {
        if (path === "/v0/tenants") {
          return {
            data: {
              items: [null, { id: "tenant-1", name: "Acme", slug: "acme" }],
            },
          };
        }
        return {
          data: {
            items: [
              null,
              {
                id: "wi-1",
                number: 42,
                title: "Ship fix",
                state: "open",
              },
            ],
          },
        };
      }),
    } as unknown as TeamHubApi;

    renderWithQuery(
      <LaunchTerminalDialog
        expertMode
        machines={
          [
            null,
            { name: "remote-box", online: true },
          ] as unknown as readonly HerdrCoreMachine[]
        }
        onClose={vi.fn()}
        onLaunch={vi.fn()}
        teamHubApi={teamHubApi}
        templates={
          [
            null,
            {
              name: "codex-tpl",
              description: "Codex runner",
              command: "codex",
            },
          ] as unknown as readonly HerdrCoreTemplate[]
        }
      />,
    );

    expect(
      await screen.findByRole("radio", { name: /codex-tpl/i }),
    ).toBeInTheDocument();
    const workItemInput = screen.getByTestId("launch-work-item-input");
    await waitFor(() =>
      expect(workItemInput).toHaveAttribute("role", "combobox"),
    );
    fireEvent.focus(workItemInput);
    expect(await screen.findByText("Ship fix")).toBeInTheDocument();
  });
});

describe("#1608 herdr-core SSE null reconcile & workbench layout 500 recovery", () => {
  it("does not storm reconnects when reconcile receives {terminals: null}", async () => {
    const streams: HerdrCoreEventsHandlers[] = [];
    const t1 = sampleTerminal({ address: "local/t1", state: "live" });
    const listTerminals = vi.fn(
      async () =>
        ({
          terminals: null,
          machines: null,
          hidden_finished: 0,
        }) as unknown as HerdrCoreTerminalsResponse,
    );
    const subscribeEvents = vi.fn(
      (handlers: HerdrCoreEventsHandlers, signal?: AbortSignal) =>
        new Promise<void>((resolve) => {
          streams.push(handlers);
          handlers.onOpen?.();
          handlers.onMessage({
            kind: "snapshot",
            snapshot: { seq: 1, terminals: [t1] },
          });
          signal?.addEventListener("abort", () => resolve());
        }),
    );

    const client = createMockClient({ listTerminals, subscribeEvents });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function Harness() {
      const state = useHerdrCoreEvents({
        client,
        computerId: "comp-1",
        enabled: true,
        includeFinished: true,
        queryClient,
      });
      return <div data-testid="sse-state">{state}</div>;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("sse-state")).toHaveTextContent("connected"),
    );

    // Trigger missed frame -> reconcile() fetches { terminals: null }.
    await act(async () => {
      streams[0]!.onMessage({
        kind: "missed",
        missed: { seq: 2, terminals: [t1] },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => expect(listTerminals).toHaveBeenCalledTimes(1));
    expect(subscribeEvents).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("sse-state")).toHaveTextContent("connected");

    // Direct unit check on applyHerdrCoreSnapshot with null prev.terminals.
    const merged = applyHerdrCoreSnapshot(
      {
        terminals: null,
        machines: null,
      } as unknown as HerdrCoreTerminalsResponse,
      { seq: 3, terminals: [t1] },
      { includeFinished: true },
    );
    expect(merged.terminals.map((t) => t.address)).toEqual(["local/t1"]);
    expect(merged.machines).toEqual([]);
  });

  it("syncs subsequent local layout edits after a transient 500 PUT error without looping", async () => {
    const p1 = paneFor(
      "core",
      sampleTerminal({ address: "t1", pid: 10 }),
      true,
    );
    const p2 = paneFor(
      "core",
      sampleTerminal({ address: "t2", pid: 20 }),
      true,
    );
    const p3 = paneFor(
      "core",
      sampleTerminal({ address: "t3", pid: 30 }),
      true,
    );
    const l1 = addPane(emptyLayout, p1);
    const l2 = addPane(l1, p2, "horizontal");
    const l3 = addPane(l2, p3, "vertical");

    const putDoc = vi
      .fn()
      .mockRejectedValueOnce({ status: 500 })
      .mockResolvedValueOnce({ version: 1 })
      .mockResolvedValueOnce({ version: 2 });

    const client = createMockClient({
      getDoc: vi.fn().mockResolvedValue({ version: 0, value: null }),
      putDoc,
    });
    const cache = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    let setLayoutRef: ((next: Layout) => void) | null = null;
    function Harness() {
      const [layout, setLayout] = useState<Layout>(l1);
      setLayoutRef = setLayout;
      useWorkbenchLayout(
        client,
        "account.tenant.pc",
        "core",
        layout,
        setLayout,
        true,
        false,
      );
      return null;
    }

    render(
      <QueryClientProvider client={cache}>
        <Harness />
      </QueryClientProvider>,
    );

    // Initial PUT fails with 500 and must NOT tight-loop.
    await waitFor(() => expect(putDoc).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(putDoc).toHaveBeenCalledTimes(1);

    // Server recovered (200): subsequent local layout edit MUST sync immediately.
    act(() => {
      setLayoutRef?.(l2);
    });
    await waitFor(() => expect(putDoc).toHaveBeenCalledTimes(2));

    // Another local edit also continues syncing cleanly.
    act(() => {
      setLayoutRef?.(l3);
    });
    await waitFor(() => expect(putDoc).toHaveBeenCalledTimes(3));
  });
});

describe("#1463 herdr-core terminals: [null] crash protection", () => {
  it("filters null terminal entries in filterTerminals, API client, and HerdrCoreWorkbench", async () => {
    const valid = sampleTerminal({ address: "local/t-live", name: "alpha" });
    expect(
      filterTerminals([null as unknown as HerdrCoreTerminal, valid], {
        machine: "all",
        roomOnly: false,
        workItemId: "",
        status: "all",
        search: "",
        showFinished: true,
      }).map((t) => t.address),
    ).toEqual(["local/t-live"]);

    const client = createHerdrCoreClient({
      computerId: "comp-1",
      baseOrigin: "http://127.0.0.1:3000",
      fetchImpl: async () =>
        Response.json({
          terminals: [null, valid],
          machines: [null, { name: "vps", online: true }],
        }),
    });
    const listRes = await client.listTerminals();
    expect(listRes.terminals.map((t) => t.address)).toEqual(["local/t-live"]);
    expect(listRes.machines.map((m) => m.name)).toEqual(["vps"]);

    const mockClient = createMockClient({
      listTerminals: vi.fn(
        async () =>
          ({
            terminals: [null, valid],
            machines: [null],
          }) as unknown as HerdrCoreTerminalsResponse,
      ),
    });

    renderWithQuery(
      <HerdrCoreWorkbench client={mockClient} computerId="comp-1" />,
    );
    expect((await screen.findAllByText("alpha")).length).toBeGreaterThan(0);
  });
});

describe("#1472 narrow mobile toolbar & LaunchTerminalDialog IME Escape", () => {
  it("renders compact wrapping toolbar immediately on 390px mobile viewport", async () => {
    vi.stubGlobal("innerWidth", 390);
    const term = sampleTerminal({
      address: "local/t-mobile",
      name: "codex-agent",
      status: { state: "blocked", app: "codex" },
    });
    const storageKey = "test.mobile.390.toolbar";
    const layout = addPane(emptyLayout, paneFor("core-1", term, true));
    localStorage.setItem(storageKey + ".layout", JSON.stringify(layout));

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
        storageKey={storageKey}
        terminals={[term]}
        visible={[term]}
      />,
    );

    const toolbar = await waitFor(() => {
      const el = document.querySelector("[data-pane-toolbar]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(toolbar.getAttribute("data-pane-density")).toBe("compact");
    expect(toolbar.className).toContain("flex-wrap");
  });

  it("ignores Escape on LaunchTerminalDialog work-item dropdown during IME composition", async () => {
    const teamHubApi = {
      GET: vi.fn(async () => ({
        data: {
          items: [
            { id: "wi-9", number: 9, title: "Fix IME Escape", state: "open" },
          ],
        },
      })),
    } as unknown as TeamHubApi;

    renderWithQuery(
      <LaunchTerminalDialog
        expertMode
        machines={[]}
        onClose={vi.fn()}
        onLaunch={vi.fn()}
        teamHubApi={teamHubApi}
        templates={[]}
        tenantId="tenant-1"
      />,
    );

    const input = screen.getByTestId("launch-work-item-input");
    await waitFor(() => expect(input).toHaveAttribute("role", "combobox"));
    fireEvent.focus(input);
    expect(await screen.findByText("Fix IME Escape")).toBeInTheDocument();

    // IME composition via keyCode 229 must NOT close dropdown.
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(screen.getByText("Fix IME Escape")).toBeInTheDocument();

    // Normal Escape closes dropdown.
    fireEvent.keyDown(input, { key: "Escape", keyCode: 27 });
    expect(screen.queryByText("Fix IME Escape")).toBeNull();
  });
});

describe("#1367 All Terminals full/split layout and opaque space ID formatting", () => {
  it("removes max-w-lg dead half-screen and shows desktop split when a tab is active", async () => {
    vi.stubGlobal("innerWidth", 1440);
    const term = sampleTerminal({
      address: "local/t-wide",
      cwd: "/workspace/linger",
      name: "wide-shell",
    });
    const storageKey = "test.wide.list.split";
    const layout = addPane(emptyLayout, paneFor("core-1", term, true));
    localStorage.setItem(storageKey + ".layout", JSON.stringify(layout));

    renderWithQuery(
      <TerminalWorkspace
        client={createMockClient()}
        coreId="core-1"
        error={false}
        launchOpen={false}
        onLaunchOpen={vi.fn()}
        refresh={vi.fn()}
        renderLaunch={() => null}
        renderList={() => <div data-testid="rendered-list">list</div>}
        storageKey={storageKey}
        terminals={[term]}
        visible={[term]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "All terminals" }));
    const aside = screen.getByTestId("terminal-workspace-list-panel");
    expect(aside.className).not.toContain("max-w-lg");
    expect(aside.className).toContain("lg:w-96");
    expect(screen.getByTestId("terminal-grid").className).toContain("lg:block");
  });

  it("formats opaque 34-char sp... space IDs to readable folder or short code with tooltip", () => {
    const rawSpaceId = "spae1fec9acd787552a1fb0a662270ed61";
    const withCwd = sampleTerminal({
      address: "local/t1",
      cwd: "/Users/alice/projects/linger",
      labels: { "herdr.space": rawSpaceId },
    });
    const withoutCwd = sampleTerminal({
      address: "local/t2",
      cwd: "",
      labels: { "herdr.space": rawSpaceId },
    });

    expect(formatSpaceDisplayLabel(rawSpaceId, withCwd)).toEqual({
      label: "linger",
      title: rawSpaceId,
    });
    expect(formatSpaceDisplayLabel(rawSpaceId, withoutCwd)).toEqual({
      label: "spae1f…ed61",
      title: rawSpaceId,
    });

    const groups = groupTerminalsBySpace([withoutCwd], parseHerdrAppDoc(null));
    expect(groups[0]?.spaceName).toBe("spae1f…ed61");
    expect(groups[0]?.spaceTitle).toBe(rawSpaceId);

    render(
      <TerminalSidebarList
        filters={{
          machine: "all",
          roomOnly: false,
          workItemId: "",
          status: "all",
          search: "",
          showFinished: true,
        }}
        groupBySpace={false}
        herdrAppDoc={parseHerdrAppDoc(null)}
        machines={[]}
        onFiltersChange={vi.fn()}
        onGroupBySpaceChange={vi.fn()}
        onSelect={vi.fn()}
        onSyncToSpace={vi.fn()}
        selectedAddress={null}
        terminals={[withCwd, withoutCwd]}
      />,
    );

    // Raw 34-char hash must never appear as visible button text, only in title tooltip.
    expect(screen.queryByText(new RegExp(rawSpaceId))).toBeNull();
    expect(screen.getByText(/Space: linger/)).toBeInTheDocument();
    expect(screen.getByText(/Space: spae1f…ed61/)).toBeInTheDocument();
    expect(screen.getAllByTitle(rawSpaceId)).toHaveLength(2);
  });
});

describe("#1627 remote coding-assistant terminal tab label in TerminalWorkspace", () => {
  it("labels remote machine/id coding assistants as Transcript in both desktop switcher and mobile menu", async () => {
    const remoteTerm = sampleTerminal({
      address: "vps/t-remote",
      name: "remote-codex",
      argv: ["codex"],
      coding_assistant: true,
      status: { state: "idle", app: "codex" },
    });
    const localTerm = sampleTerminal({
      address: "t-local",
      name: "local-codex",
      argv: ["codex"],
      coding_assistant: true,
      status: { state: "idle", app: "codex" },
    });

    // Desktop view: segmented switcher shows Transcript for remote, Conversation for local.
    vi.stubGlobal("innerWidth", 1280);
    const desktopKey = "test.1627.remote.desktop";
    const remoteLayout = addPane(
      emptyLayout,
      paneFor("core-1", remoteTerm, true),
    );
    localStorage.setItem(desktopKey + ".layout", JSON.stringify(remoteLayout));

    const { unmount } = renderWithQuery(
      <TerminalWorkspace
        client={createMockClient()}
        coreId="core-1"
        error={false}
        launchOpen={false}
        onLaunchOpen={vi.fn()}
        refresh={vi.fn()}
        renderLaunch={() => null}
        renderList={() => null}
        storageKey={desktopKey}
        terminals={[remoteTerm]}
        visible={[remoteTerm]}
      />,
    );

    expect(
      await screen.findByRole("button", {
        name: "Transcript for remote-codex",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Conversation/ }),
    ).not.toBeInTheDocument();
    unmount();

    const localKey = "test.1627.local.desktop";
    const localLayout = addPane(
      emptyLayout,
      paneFor("core-1", localTerm, true),
    );
    localStorage.setItem(localKey + ".layout", JSON.stringify(localLayout));

    const localRender = renderWithQuery(
      <TerminalWorkspace
        client={createMockClient()}
        coreId="core-1"
        error={false}
        launchOpen={false}
        onLaunchOpen={vi.fn()}
        refresh={vi.fn()}
        renderLaunch={() => null}
        renderList={() => null}
        storageKey={localKey}
        terminals={[localTerm]}
        visible={[localTerm]}
      />,
    );

    expect(
      await screen.findByRole("button", {
        name: "Conversation for local-codex",
      }),
    ).toBeInTheDocument();
    localRender.unmount();

    // Compact mobile view: compact segmented view switcher keeps Transcript (not Conversation) for remote,
    // and Pane actions stays focused on tools without duplicating view modes.
    vi.stubGlobal("innerWidth", 390);
    const mobileKey = "test.1627.remote.mobile";
    localStorage.setItem(mobileKey + ".layout", JSON.stringify(remoteLayout));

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
        storageKey={mobileKey}
        terminals={[remoteTerm]}
        visible={[remoteTerm]}
      />,
    );

    expect(
      await screen.findByRole("button", {
        name: "Transcript for remote-codex",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Conversation/ }),
    ).not.toBeInTheDocument();
    const actionsTrigger = await screen.findByRole("button", {
      name: "Pane actions",
    });
    fireEvent.click(actionsTrigger);
    expect(
      screen.queryByRole("menuitemradio", { name: "Conversation" }),
    ).not.toBeInTheDocument();
  });
});
