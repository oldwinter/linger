import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { createHerdrCoreClient, type HerdrCoreClient } from "./api";
import { HerdrCoreCockpitCard } from "./herdr-core-cockpit-card";
import { HerdrCoreRoomPanel } from "./herdr-core-room-panel";
import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import { LaunchTerminalDialog } from "./launch-terminal-dialog";
import { TerminalLightView } from "./terminal-light-view";
import {
  buildHerdrAppAdoption,
  filterTerminals,
  groupTerminalsBySpace,
} from "./tree";
import type { HerdrCoreTerminal } from "./types";
import { WorktreeDiffStepInView } from "./worktree-diff-view";

function makeTerminal(
  overrides: Partial<HerdrCoreTerminal> = {},
): HerdrCoreTerminal {
  return {
    address: "gpu-mini/term-error-3",
    cols: 100,
    created_ms: 1_700_000_000_000,
    cwd: "/worktrees/chaos",
    labels: null as never,
    name: "oMLX 24GB stress controller",
    rows: 30,
    state: "live",
    status: { msg: "Running check", state: "working" },
    ...overrides,
  };
}

function makeClient(overrides: Partial<HerdrCoreClient> = {}): HerdrCoreClient {
  return {
    buildAttachWsUrl: () => "ws://127.0.0.1:0/attach",
    computerId: "comp-1",
    directBridge: null,
    getDoc: vi
      .fn()
      .mockResolvedValue({ name: "herdr-app", value: {}, version: 1 }),
    getStatus: vi.fn().mockResolvedValue({
      available: true,
      installed: true,
      running: true,
      version: "1.0.0",
    }),
    getTerminal: vi.fn(),
    interruptTerminal: vi.fn(),
    killTerminal: vi.fn(),
    labelTerminal: vi.fn(),
    launchTerminal: vi.fn(),
    listMachines: vi.fn().mockResolvedValue({ machines: [] }),
    listTemplates: vi.fn().mockResolvedValue({ templates: [] }),
    listTerminals: vi.fn().mockResolvedValue({ terminals: [makeTerminal()] }),
    putDoc: vi.fn(),
    putFile: vi.fn(),
    readTerminal: vi.fn().mockResolvedValue({
      address: "gpu-mini/term-error-3",
      lines: ["ready"],
      text: "ready",
    }),
    removeTerminal: vi.fn(),
    sendKeys: vi.fn(),
    sendPrompt: vi.fn(),
    transportMode: "teamhub_relay",
    ...overrides,
  };
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

afterEach(() => {
  cleanup();
});

describe("herdr-core chaos resilience and UX polish (#597, #598)", () => {
  it("handles null and undefined terminal labels in tree helpers", () => {
    const nullLabels = makeTerminal({
      address: "t-null",
      labels: null as never,
    });
    const missingLabels = makeTerminal({
      address: "t-undef",
      labels: undefined as never,
    });

    expect(
      filterTerminals([nullLabels, missingLabels], {
        machine: "all",
        roomId: "room-1",
        roomOnly: true,
        search: "stress",
        showFinished: false,
        status: "all",
        workItemId: "",
      }),
    ).toEqual([]);

    expect(
      filterTerminals([nullLabels, missingLabels], {
        machine: "all",
        roomOnly: false,
        search: "stress",
        showFinished: false,
        status: "all",
        workItemId: "",
      }).map((term) => term.address),
    ).toEqual(["t-null", "t-undef"]);

    expect(
      groupTerminalsBySpace([nullLabels], { raw: {}, spaces: [] }),
    ).toHaveLength(1);
    expect(
      buildHerdrAppAdoption({
        doc: { raw: {}, spaces: [] },
        spaceName: "Core",
        terminal: nullLabels,
      }).labels,
    ).toEqual({
      "herdr.space": "core",
      "herdr.tab": "tab-t-null",
    });
  });

  it("renders workbench with null labels and enforces wrapping header constraints (#597, #598)", async () => {
    const client = makeClient();

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <HerdrCoreWorkbench client={client} computerId="comp-1" />
      </QueryClientProvider>,
    );

    const copyBtn = await screen.findByTestId("herdr-copy-address");
    expect(copyBtn).toBeVisible();
    expect(copyBtn.className).toContain("max-w-[180px]");
    expect(copyBtn.querySelector("span")?.className).toContain("truncate");
    expect(copyBtn.parentElement?.className).toContain("overflow-hidden");
    expect(copyBtn.parentElement?.className).toContain(
      "min-w-[min(100%,280px)]",
    );
  });

  it("renders WorktreeDiffStepInView safely when status files/diff and tree entries are null (#597)", async () => {
    const client = makeClient({
      getWorktreeStatus: vi.fn().mockResolvedValue({
        ahead: 0,
        behind: 0,
        branch: "main",
        diff: null,
        dirty_count: 0,
        files: null,
        head_sha: "abc1234",
        head_subject: "init",
        is_git: true,
        worktree: {
          branch: "main",
          dirty_count: 0,
          head_sha: "abc1234",
          id: "wt-1",
          is_main: true,
          managed: false,
          path: "/repos/linger",
          repo_path: "/repos/linger",
        },
      }),
      getWorktreeTree: vi.fn().mockResolvedValue({
        entries: null,
        path: "",
      }),
    });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <WorktreeDiffStepInView
          client={client}
          isDesktopLocalComputer={false}
          onRefreshWorkbench={vi.fn()}
          terminal={makeTerminal({ address: "t-local", labels: null as never })}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("worktree-clean-state")).toBeVisible();

    fireEvent.click(screen.getByTestId("worktree-subtab-files"));
    await waitFor(() =>
      expect(client.getWorktreeTree).toHaveBeenCalledTimes(1),
    );
    expect(screen.queryByTestId("worktree-clean-state")).toBeNull();
  });

  it("ignores Cmd/Ctrl+Enter shortcut while IME composition is active (#598)", () => {
    const onLaunch = vi.fn();

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <LaunchTerminalDialog
          defaultCwd="/repos/linger"
          machines={[]}
          onClose={vi.fn()}
          onLaunch={onLaunch}
          templates={[]}
        />
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole("dialog");
    const form = dialog.querySelector("form")!;

    const composingEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: "Enter",
      metaKey: true,
    });
    form.dispatchEvent(composingEvent);

    const keyCode229Event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: "Enter",
    });
    Object.defineProperty(keyCode229Event, "keyCode", { value: 229 });
    form.dispatchEvent(keyCode229Event);

    expect(onLaunch).not.toHaveBeenCalled();
  });

  it("renders inline error alert with retry when TerminalLightView transcript read fails (#1196)", async () => {
    let attempts = 0;
    const readTerminal = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Transcript RPC failed (HTTP 500)");
      }
      return {
        address: "gpu-mini/term-error-3",
        complete: true,
        lines: ["recovered output"],
        text: "recovered output",
      };
    });
    const client = makeClient({ readTerminal });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TerminalLightView
          canWrite={false}
          client={client}
          onRefreshList={vi.fn()}
          onToggleWrite={vi.fn()}
          terminal={makeTerminal()}
        />
      </QueryClientProvider>,
    );

    const errorBanner = await screen.findByTestId("herdr-transcript-error");
    expect(errorBanner).toHaveAttribute("role", "alert");
    expect(errorBanner.textContent).toContain(
      "Transcript RPC failed (HTTP 500)",
    );
    expect(screen.queryByText("No terminal output yet.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("recovered output")).toBeVisible();
    expect(readTerminal).toHaveBeenCalledTimes(2);
  });

  it("classifies 409 LOCAL_COMPUTER_OFFLINE as offline in Cockpit, 404 HERDR_CORE_NOT_FOUND as not_found, and relays labelTerminal via teamHubApi (#1204)", async () => {
    const offlineClient = createHerdrCoreClient({
      baseOrigin: "https://linger.example.com",
      computerId: "comp-offline",
      fetchImpl: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                code: "LOCAL_COMPUTER_OFFLINE",
                message: "Local Computer is offline",
              },
            }),
            { headers: { "content-type": "application/json" }, status: 409 },
          ),
      ),
    });

    await expect(offlineClient.getStatus()).rejects.toMatchObject({
      code: "LOCAL_COMPUTER_OFFLINE",
      kind: "offline",
      status: 409,
    });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <HerdrCoreCockpitCard
          client={offlineClient}
          computerId="comp-offline"
        />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("herdr-core offline")).toBeVisible();
    expect(
      screen.getByText("Reconnect this Computer to monitor live terminals."),
    ).toBeVisible();
    expect(screen.queryByText("hc server start")).toBeNull();

    const notFoundClient = createHerdrCoreClient({
      baseOrigin: "https://linger.example.com",
      computerId: "comp-1",
      fetchImpl: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                code: "HERDR_CORE_NOT_FOUND",
                message: "terminal not found",
              },
            }),
            { headers: { "content-type": "application/json" }, status: 404 },
          ),
      ),
    });
    await expect(notFoundClient.getTerminal("t-gone")).rejects.toMatchObject({
      code: "HERDR_CORE_NOT_FOUND",
      kind: "not_found",
      status: 404,
    });

    const postSpy = vi.fn(async () => ({
      data: { terminal: makeTerminal({ address: "t1" }) },
    }));
    const relayClient = createHerdrCoreClient({
      computerId: "comp-1",
      teamHubApi: { POST: postSpy } as never,
    });
    await relayClient.labelTerminal("t1", {
      "herdr.space": "sp-main",
      "old.label": null,
    });
    expect(postSpy).toHaveBeenCalledWith(
      "/api/v1/computers/{computerId}/herdr-core/terminal/label",
      {
        body: {
          address: "t1",
          labels: { "herdr.space": "sp-main", "old.label": null },
        },
        params: { path: { computerId: "comp-1" } },
      },
    );
  });

  it("renders valid terminals and machines when the lists contain null entries", () => {
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <HerdrCoreCockpitCard
          computerId="comp-1"
          status={{
            available: true,
            blocked_count: 0,
            core_id: "core-1",
            core_name: "lab",
            finished_count: 0,
            live_count: 1,
            machines: [null as never, { connected: true, name: "vps" }],
            pid: 100,
            uptime_ms: 1000,
            version: "0.1.21",
            working_count: 1,
          }}
          terminals={[
            null as never,
            makeTerminal({ address: "t-valid", name: "valid-agent" }),
          ]}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("1 live")).toBeVisible();
    expect(screen.getByText("2/2 machines")).toBeVisible();
    expect(screen.getByText("vps")).toBeVisible();
    expect(screen.queryByText("null")).toBeNull();
  });

  it("renders a valid computer when the computer list contains a null entry", async () => {
    const runtime = createTestTeamHubRuntime();
    const page =
      await runtime.client.listTenantLocalComputers("tenant-northstar");
    const valid = page.items[0]!;
    runtime.server.allowUnhandledRoutes();
    vi.spyOn(runtime.client, "listTenantLocalComputers").mockResolvedValue({
      ...page,
      items: [
        null as never,
        { ...valid, computer_id: "comp-valid", display_name: "Valid Computer" },
        {
          ...valid,
          computer_id: "comp-second",
          display_name: "Second Computer",
          status: "offline",
        },
      ],
    });

    render(
      <MemoryRouter>
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <HerdrCoreRoomPanel tenantId="tenant-northstar" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Valid Computer")).toBeVisible();
    fireEvent.click(screen.getByRole("combobox", { name: "Select computer" }));
    expect(
      await screen.findByRole("option", { name: /Second Computer/ }),
    ).toBeVisible();
  });

  it("skips a nested array computer and still renders the valid computer", async () => {
    const runtime = createTestTeamHubRuntime();
    const page =
      await runtime.client.listTenantLocalComputers("tenant-northstar");
    const valid = page.items[0]!;
    runtime.server.allowUnhandledRoutes();
    vi.spyOn(runtime.client, "listTenantLocalComputers").mockResolvedValue({
      ...page,
      items: [
        [] as never,
        { ...valid, computer_id: "comp-valid", display_name: "Valid Computer" },
        {
          ...valid,
          computer_id: "comp-second",
          display_name: "Second Computer",
          status: "offline",
        },
      ],
    });

    render(
      <MemoryRouter>
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <HerdrCoreRoomPanel tenantId="tenant-northstar" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Valid Computer")).toBeVisible();
    fireEvent.click(screen.getByRole("combobox", { name: "Select computer" }));
    expect(
      await screen.findByRole("option", { name: /Second Computer/ }),
    ).toBeVisible();
  });
});
