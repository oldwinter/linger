import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { useRef } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider, useAirgap } from "@/features/airgap/airgap-context";
import { readSourceJumpNonce } from "@/features/rooms/source-jump";
import { searchSettings } from "@/features/settings/settings-search";
import { useT } from "@/i18n/use-translation";

import { AtRearviewList } from "./at-rearview-list";
import { RearviewLedgerCard } from "./rearview-card";
import {
  filterRearviewMentionEntries,
  formatPublicRearviewPromptBlock,
  parseRearviewMentionQuery,
  toPublicRearviewEntry,
  type RearviewClient,
  type RearviewEntry,
  type RearviewFreezeResult,
  type RearviewStatus,
} from "./rearview-client";
import { RearviewComposerChips } from "./rearview-composer-chips";
import { RearviewEntriesDrawer } from "./rearview-entries-drawer";
import { useAtRearviewMentions } from "./use-at-rearview-mentions";

const SAMPLE_ENTRIES: readonly RearviewEntry[] = [
  {
    i: "rv_err12345",
    t: "2026-12-26T09:12Z",
    c: "turn>read!>provider",
    m: "!",
    x: { roomId: "room-private-err", runId: "run-private-err" },
  },
  {
    i: "rv_unk67890",
    t: "2026-12-26T09:08Z",
    c: "turn>websearch?>provider?",
    m: "?",
    x: { roomId: "room-private-unk" },
  },
  {
    i: "rv_ok111111",
    t: "2026-12-26T09:01Z",
    c: "turn>read>provider",
    m: "\u2713",
    x: { roomId: "room-private-ok" },
  },
];

function createMockClient(overrides?: Partial<RearviewClient>): RearviewClient {
  let ackedMilestone = 0;
  const statusFn = vi.fn(
    async (): Promise<RearviewStatus> => ({
      available: true,
      count: 100,
      lastMilestone: 100,
      ackedMilestone,
      pendingMilestoneAck: 100 > ackedMilestone,
      okCount: 98,
      errorCount: 1,
      unknownCount: 1,
      snapshotsDir: "/tmp/rearview/snapshots",
    }),
  );
  const ackFn = vi.fn(async (req?: { readonly milestone?: number }) => {
    ackedMilestone = Math.max(ackedMilestone, req?.milestone ?? 100);
    return {
      count: 100,
      lastMilestone: 100,
      ackedMilestone,
      pendingMilestoneAck: 100 > ackedMilestone,
    };
  });
  const freezeFn = vi.fn(
    async (req?: {
      readonly filter?: "all" | "issues";
    }): Promise<RearviewFreezeResult> => {
      ackedMilestone = 100;
      const filter = req?.filter ?? "all";
      const rows =
        filter === "issues"
          ? SAMPLE_ENTRIES.filter((entry) => entry.m !== "\u2713")
          : SAMPLE_ENTRIES;
      const lines = [
        "# LingerX Rearview Public Trail Snapshot",
        "# Public columns only: UTC_MINUTE ID CHAIN RECEIPT (no prompts, paths, identities, or room pointers)",
        `# Filter: ${filter} | Entries: ${rows.length} | Exported: 2026-12-26T09:15Z`,
        ...rows.map((row) => `${row.t} ${row.i} ${row.c} ${row.m}`),
      ];
      return {
        path: "/tmp/rearview/snapshots/rearview-2026-12-26-abc.txt",
        filename: "rearview-2026-12-26-abc.txt",
        lineCount: rows.length,
        previewLines: lines.slice(0, 20),
        content: `${lines.join("\n")}\n`,
        filter,
      };
    },
  );
  const entriesFn = vi.fn(
    async (req?: {
      readonly limit?: number;
      readonly offset?: number;
      readonly filter?: "all" | "issues" | "\u2713" | "?" | "!";
      readonly query?: string;
    }) => {
      const filter = req?.filter ?? "all";
      const query = req?.query?.trim().toLowerCase() ?? "";
      const matched = SAMPLE_ENTRIES.filter((entry) => {
        if (filter === "issues") {
          if (entry.m === "\u2713") return false;
        } else if (filter !== "all" && entry.m !== filter) {
          return false;
        }
        if (query) {
          return `${entry.i} ${entry.t} ${entry.c} ${entry.m}`
            .toLowerCase()
            .includes(query);
        }
        return true;
      });
      const offset = req?.offset ?? 0;
      const limit = req?.limit ?? 50;
      return matched.slice(offset, offset + limit);
    },
  );
  return {
    status: statusFn,
    entries: entriesFn,
    entry: vi.fn(
      async ({ id }) => SAMPLE_ENTRIES.find((e) => e.i === id) ?? null,
    ),
    stats: vi.fn(async () => ({
      total: 3,
      byMark: { "\u2713": 1, "?": 1, "!": 1 },
      byRoot: { turn: 3 },
      byWaypoint: {},
    })),
    freeze: freezeFn,
    ack: ackFn,
    openSnapshotsFolder: vi.fn(async () => ({
      ok: true,
      path: "/tmp/rearview/snapshots",
    })),
    ...overrides,
  };
}

function LocationProbe() {
  const location = useLocation();
  const nonce = readSourceJumpNonce(location.state);
  return (
    <output data-testid="location-probe">
      {location.pathname}|{nonce ?? "none"}
    </output>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RearviewLedgerCard", () => {
  it("keeps valid and partial receipts in the card and drawer across corrupt records", async () => {
    const client = createMockClient({
      entries: async () =>
        [
          null,
          { i: "rv_1", c: undefined },
          { i: "rv_2", c: {}, m: {}, t: {}, x: { roomId: {} } },
          { i: 3 },
          SAMPLE_ENTRIES[0],
        ] as unknown as RearviewEntry[],
    });
    render(
      <MemoryRouter>
        <RearviewLedgerCard client={client} tenantId="t1" />
      </MemoryRouter>,
    );
    for (const prefix of ["rearview-row", "rearview-drawer-row"]) {
      if (prefix === "rearview-drawer-row") {
        fireEvent.click(screen.getByTestId("rearview-open-drawer-button"));
      }
      expect(
        await screen.findByTestId(`${prefix}-rv_err12345`),
      ).toHaveTextContent("Read file");
      expect(screen.getByTestId(`${prefix}-rv_1`)).toHaveTextContent("?");
      expect(screen.getByTestId(`${prefix}-rv_2`)).toHaveTextContent("?");
      expect(screen.queryByTestId(`${prefix}-3`)).toBeNull();
    }
    expect(screen.queryByTestId("rearview-jump-rv_2")).toBeNull();
  });

  it("advances the drawer by raw rows even when a page contains corrupt records", async () => {
    const rows = [
      null,
      SAMPLE_ENTRIES[0],
      null,
      SAMPLE_ENTRIES[1],
      SAMPLE_ENTRIES[2],
    ];
    const client = createMockClient({
      entries: async ({ offset = 0, limit = 3 } = {}) =>
        rows.slice(offset, offset + limit) as RearviewEntry[],
    });
    render(
      <RearviewEntriesDrawer
        client={client}
        onAskInChat={vi.fn()}
        onClose={vi.fn()}
        onFreeze={vi.fn()}
        pageSize={2}
      />,
    );
    fireEvent.click(await screen.findByTestId("rearview-drawer-load-more"));
    expect(
      await screen.findByTestId("rearview-drawer-row-rv_unk67890"),
    ).toBeVisible();
    fireEvent.click(screen.getByTestId("rearview-drawer-load-more"));
    expect(
      await screen.findByTestId("rearview-drawer-row-rv_ok111111"),
    ).toBeVisible();
    expect(screen.queryByTestId("rearview-drawer-load-more")).toBeNull();
  });

  it("renders metrics, Everyday human labels with raw tooltip, milestone dot, and public-only snapshot modal", async () => {
    const client = createMockClient();
    render(
      <MemoryRouter initialEntries={["/t/t1/settings/system"]}>
        <RearviewLedgerCard client={client} tenantId="t1" />
        <LocationProbe />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("rearview-recent-list")).toBeInTheDocument();
    });

    // Milestone dot is visible prior to freeze.
    expect(screen.getByTestId("rearview-milestone-dot")).toBeInTheDocument();

    // Everyday human labels shown; raw chain available on hover title.
    const errRow = screen.getByTestId("rearview-row-rv_err12345");
    expect(errRow.textContent).toContain(
      "Chat \u203a Read file ! \u203a Model reply",
    );
    expect(
      errRow.querySelector('[title="turn>read!>provider"]'),
    ).not.toBeNull();

    // Freeze public snapshot clears milestone dot and shows strictly 4 public columns.
    fireEvent.click(screen.getByTestId("rearview-freeze-button"));
    await waitFor(() => {
      expect(
        screen.getByTestId("rearview-snapshot-dialog"),
      ).toBeInTheDocument();
    });
    const preview =
      screen.getByTestId("rearview-snapshot-preview").textContent ?? "";
    expect(preview).toContain(
      "2026-12-26T09:12Z rv_err12345 turn>read!>provider !",
    );
    expect(preview).not.toContain("room-private");
    expect(preview).not.toContain("run-private");

    await waitFor(() => {
      expect(screen.queryByTestId("rearview-milestone-dot")).toBeNull();
    });

    // Open folder button calls Desktop IPC with frozen filename.
    fireEvent.click(screen.getByTestId("rearview-snapshot-open-folder"));
    expect(client.openSnapshotsFolder).toHaveBeenCalledWith({
      filename: "rearview-2026-12-26-abc.txt",
    });
  });

  it("jumps back to source room using local x.roomId and createSourceJumpState()", async () => {
    const client = createMockClient();
    render(
      <MemoryRouter initialEntries={["/t/t1/settings/system"]}>
        <RearviewLedgerCard client={client} tenantId="t1" />
        <LocationProbe />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("rearview-jump-rv_err12345"),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("rearview-jump-rv_err12345"));
    const probe = screen.getByTestId("location-probe").textContent ?? "";
    expect(probe).toMatch(/^\/t\/t1\/rooms\/room-private-err\/chat\|\d+$/);
  });

  it("queries Desktop IPC directly with filter/query/offset/limit across Card and paginated Drawer", async () => {
    const pagedDataset: RearviewEntry[] = [
      {
        i: "rv_page0001",
        t: "2026-12-26T09:20Z",
        c: "turn>read>provider",
        m: "\u2713",
        x: { roomId: "room-1" },
      },
      {
        i: "rv_page0002",
        t: "2026-12-26T09:19Z",
        c: "turn>bash!>provider",
        m: "!",
        x: { roomId: "room-2" },
      },
      {
        i: "rv_page0003",
        t: "2026-12-26T09:18Z",
        c: "turn>websearch?>provider?",
        m: "?",
        x: { roomId: "room-3" },
      },
    ];
    const entriesSpy = vi.fn(
      async (req?: {
        readonly limit?: number;
        readonly offset?: number;
        readonly filter?: "all" | "issues" | "\u2713" | "?" | "!";
        readonly query?: string;
      }) => {
        const filter = req?.filter ?? "all";
        const query = req?.query?.trim().toLowerCase() ?? "";
        const matched = pagedDataset.filter((entry) => {
          if (filter === "issues") {
            if (entry.m === "\u2713") return false;
          } else if (filter !== "all" && entry.m !== filter) {
            return false;
          }
          if (query) {
            return `${entry.i} ${entry.t} ${entry.c} ${entry.m}`
              .toLowerCase()
              .includes(query);
          }
          return true;
        });
        const offset = req?.offset ?? 0;
        const limit = req?.limit ?? 50;
        return matched.slice(offset, offset + limit);
      },
    );
    const client = createMockClient({ entries: entriesSpy });

    render(
      <MemoryRouter initialEntries={["/t/t1/settings/system"]}>
        <RearviewEntriesDrawer
          client={client}
          onAskInChat={() => {}}
          onClose={() => {}}
          onFreeze={() => {}}
          pageSize={2}
        />
      </MemoryRouter>,
    );

    // Page 1 loads 2 rows and reveals Load more button (fetched limit = pageSize + 1 = 3).
    await waitFor(() => {
      expect(
        screen.getByTestId("rearview-drawer-row-rv_page0001"),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByTestId("rearview-drawer-row-rv_page0002"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("rearview-drawer-row-rv_page0003")).toBeNull();
    expect(entriesSpy).toHaveBeenCalledWith({
      filter: "all",
      offset: 0,
      limit: 3,
    });

    // Clicking Load more queries IPC with offset: 2 and loads page 2.
    fireEvent.click(screen.getByTestId("rearview-drawer-load-more"));
    await waitFor(() => {
      expect(
        screen.getByTestId("rearview-drawer-row-rv_page0003"),
      ).toBeInTheDocument();
    });
    expect(entriesSpy).toHaveBeenCalledWith({
      filter: "all",
      offset: 2,
      limit: 3,
    });

    // Searching by ID queries IPC directly with query param.
    fireEvent.change(screen.getByTestId("rearview-drawer-search"), {
      target: { value: "rv_page0003" },
    });
    await waitFor(() => {
      expect(entriesSpy).toHaveBeenCalledWith({
        filter: "all",
        query: "rv_page0003",
        offset: 0,
        limit: 3,
      });
    });
  });

  it("keeps pagination usable when a previous filter's page finishes late", async () => {
    let finishPage!: (rows: readonly RearviewEntry[]) => void;
    const pending = new Promise<readonly RearviewEntry[]>((resolve) => {
      finishPage = resolve;
    });
    const client = createMockClient({
      entries: async ({ filter, offset = 0 } = {}) => {
        if (filter === "all" && offset) return pending;
        const rows =
          filter === "issues"
            ? SAMPLE_ENTRIES.slice(0, 2)
            : [...SAMPLE_ENTRIES].reverse();
        return rows.slice(offset);
      },
    });
    render(
      <RearviewEntriesDrawer
        client={client}
        onAskInChat={vi.fn()}
        onClose={vi.fn()}
        onFreeze={vi.fn()}
        pageSize={1}
      />,
    );
    fireEvent.click(await screen.findByTestId("rearview-drawer-load-more"));
    fireEvent.click(screen.getByRole("button", { name: "Issues (! ?)" }));
    await screen.findByTestId("rearview-drawer-row-rv_err12345");
    await act(async () => finishPage([]));
    expect(screen.getByTestId("rearview-drawer-load-more")).toBeEnabled();
  });

  it("degrades quietly with zero network calls when Desktop IPC is unavailable", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(
      <MemoryRouter>
        <RearviewLedgerCard client={null} tenantId="t1" />
      </MemoryRouter>,
    );
    expect(
      screen.getByTestId("rearview-desktop-only-notice"),
    ).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("works 100% offline in Airgap mode with zero blockedCount increase", async () => {
    const client = createMockClient();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    function AirgapProbe() {
      const airgap = useAirgap();
      return (
        <output data-testid="airgap-blocked-count">
          {String(airgap.blockedCount)}
        </output>
      );
    }

    render(
      <AirgapProvider>
        <MemoryRouter initialEntries={["/t/t1/settings/system"]}>
          <RearviewLedgerCard client={client} tenantId="t1" />
          <AirgapProbe />
        </MemoryRouter>
      </AirgapProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("rearview-recent-list")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("rearview-freeze-button"));
    await waitFor(() => {
      expect(
        screen.getByTestId("rearview-snapshot-dialog"),
      ).toBeInTheDocument();
    });
    expect(screen.getByTestId("airgap-blocked-count").textContent).toBe("0");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("locks Freeze and Milestone Ack against rapid synchronous double-clicks and releases after rejection and success (#3036)", async () => {
    let rejectAck!: (err: Error) => void;
    let resolveAck!: (val: {
      count: number;
      lastMilestone: number;
      ackedMilestone: number;
      pendingMilestoneAck: boolean;
    }) => void;
    const ackSpy = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectAck = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAck = resolve;
          }),
      );

    let rejectFreeze!: (err: Error) => void;
    let resolveFreeze!: (val: RearviewFreezeResult) => void;
    const freezeSpy = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFreeze = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFreeze = resolve;
          }),
      );

    const client = createMockClient({ ack: ackSpy, freeze: freezeSpy });
    render(
      <MemoryRouter initialEntries={["/t/t1/settings/system"]}>
        <RearviewLedgerCard client={client} tenantId="t1" />
      </MemoryRouter>,
    );

    const milestoneBtn = await screen.findByTestId("rearview-milestone-dot");

    // 1. Milestone Ack rapid double-click -> 1 call; rejects -> releases -> succeeds next.
    fireEvent.click(milestoneBtn);
    fireEvent.click(milestoneBtn);
    expect(ackSpy).toHaveBeenCalledTimes(1);

    rejectAck(new Error("lock contention"));
    await waitFor(() => expect(milestoneBtn).toBeInTheDocument());
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(milestoneBtn);
    fireEvent.click(milestoneBtn);
    expect(ackSpy).toHaveBeenCalledTimes(2);

    resolveAck({
      count: 100,
      lastMilestone: 100,
      ackedMilestone: 100,
      pendingMilestoneAck: false,
    });
    await waitFor(() =>
      expect(screen.queryByTestId("rearview-milestone-dot")).toBeNull(),
    );

    // 2. Freeze rapid double-click -> 1 call; rejects -> releases -> succeeds next.
    const freezeBtn = screen.getByTestId("rearview-freeze-button");
    fireEvent.click(freezeBtn);
    fireEvent.click(freezeBtn);
    expect(freezeSpy).toHaveBeenCalledTimes(1);

    rejectFreeze(new Error("disk full"));
    await waitFor(() => expect(freezeBtn).not.toBeDisabled());

    fireEvent.click(freezeBtn);
    fireEvent.click(freezeBtn);
    expect(freezeSpy).toHaveBeenCalledTimes(2);

    resolveFreeze({
      path: "/tmp/rearview/snapshots/rearview-locked.txt",
      filename: "rearview-locked.txt",
      lineCount: 3,
      previewLines: ["2026-12-26T09:12Z rv_err12345 turn>read!>provider !"],
      content: "2026-12-26T09:12Z rv_err12345 turn>read!>provider !\n",
      filter: "all",
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("rearview-snapshot-dialog"),
      ).toBeInTheDocument(),
    );
    await waitFor(() => expect(freezeBtn).not.toBeDisabled());
  });
});

describe("rearview @mention picker, public-only composer chip, and settings search", () => {
  it("removes only the selected mention from a multiline draft", () => {
    const prefix = "  Check this:\n\n    if ready:\n        return result\n";
    const suffix = "\n\nKeep  both spaces.";
    const draft = {
      bodyRef: { current: prefix + "@rearview" + suffix },
      pendingCaretRef: { current: null as number | null },
      updateBody: vi.fn(),
    };
    const { result } = renderHook(() =>
      useAtRearviewMentions({
        client: null,
        closePicker: vi.fn(),
        draft,
        mentionQuery: {
          start: prefix.length,
          end: prefix.length + 9,
          query: "rearview",
        },
        open: true,
        tab: "all",
      }),
    );
    act(() => result.current.selectEntry(SAMPLE_ENTRIES[0]!));
    expect(draft.updateBody).toHaveBeenCalledWith(prefix + suffix);
    expect(draft.pendingCaretRef.current).toBe(prefix.length);
  });

  it("hides previous selectable entries while a different ID is loading", async () => {
    let resolveSearch!: (rows: readonly RearviewEntry[]) => void;
    const pending = new Promise<readonly RearviewEntry[]>((resolve) => {
      resolveSearch = resolve;
    });
    const client = createMockClient({
      entries: vi.fn(async (req?: { query?: string }) =>
        req?.query ? pending : SAMPLE_ENTRIES,
      ),
    });
    const { result, rerender } = renderHook(
      (query: string) =>
        useAtRearviewMentions({
          client,
          closePicker: vi.fn(),
          draft: {
            bodyRef: { current: "@" + query },
            pendingCaretRef: { current: null },
            updateBody: vi.fn(),
          },
          mentionQuery: { start: 0, end: query.length + 1, query },
          open: true,
          tab: "all",
        }),
      { initialProps: "rearview" },
    );
    await waitFor(() => expect(result.current.selectableCount).toBe(3));
    rerender("rv_new12345");
    await waitFor(() =>
      expect(client.entries).toHaveBeenCalledWith(
        expect.objectContaining({ query: "rv_new12345" }),
      ),
    );
    expect(result.current.selectableCount).toBe(0);
    await act(async () => resolveSearch([]));
  });

  it("matches @\u8db3\u8ff9, @\u5012\u540e\u955c, @rearview, @rv_ triggers and prioritizes issue entries", () => {
    expect(parseRearviewMentionQuery("\u8db3\u8ff9").matched).toBe(true);
    expect(parseRearviewMentionQuery("\u5012\u540e\u955c").matched).toBe(true);
    expect(parseRearviewMentionQuery("rearview").matched).toBe(true);
    expect(parseRearviewMentionQuery("rv_err").matched).toBe(true);
    expect(parseRearviewMentionQuery("r").matched).toBe(false);
    expect(parseRearviewMentionQuery("alice").matched).toBe(false);

    const parsedIssues = parseRearviewMentionQuery("rearview !");
    expect(parsedIssues.filterMark).toBe("!");
    expect(
      filterRearviewMentionEntries(SAMPLE_ENTRIES, parsedIssues).map(
        (e) => e.i,
      ),
    ).toEqual(["rv_err12345"]);

    const publicPrompt = formatPublicRearviewPromptBlock(
      SAMPLE_ENTRIES.map(toPublicRearviewEntry),
    );
    expect(publicPrompt).toContain(
      "2026-12-26T09:12Z rv_err12345 turn>read!>provider !",
    );
    expect(publicPrompt).not.toContain("room-private");
    expect(publicPrompt).not.toContain("run-private");
  });

  it("wires useAtRearviewMentions -> AtRearviewList -> RearviewComposerChips with zero cloud calls", async () => {
    const client = createMockClient();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    let currentBody = "check @\u8db3\u8ff9";
    const draftBridge = {
      bodyRef: { current: currentBody },
      pendingCaretRef: { current: null as number | null },
      updateBody: vi.fn((next: string) => {
        currentBody = next;
        draftBridge.bodyRef.current = next;
      }),
    };
    const closePicker = vi.fn();
    let composedOut = "";

    function Harness() {
      const editorRef = useRef<HTMLTextAreaElement>(null);
      const mentions = useAtRearviewMentions({
        client,
        closePicker,
        draft: draftBridge,
        historyScope: {
          accountId: "a1",
          tenantId: "t1",
          roomId: "room-current",
        },
        mentionQuery: { start: 6, end: 9, query: "\u8db3\u8ff9" },
        open: true,
        tab: "all",
      });
      composedOut = mentions.appendPublicTrailToBody("Why did this fail?");
      return (
        <div>
          <textarea aria-label="Draft composer" ref={editorRef} />
          <AtRearviewList
            state={{
              activeIndex: 0,
              desktopAvailable: mentions.desktopAvailable,
              entries: mentions.visibleEntries,
              hasContent: mentions.hasContent,
              isLoading: mentions.isLoading,
              listId: "rv-list",
              offset: 0,
              onSelectionChange: () => {},
              query: "\u8db3\u8ff9",
              registerNavigate: mentions.registerNavigate,
              selectEntry: mentions.selectEntry,
            }}
          />
          <RearviewComposerChips
            editorRef={editorRef}
            entries={mentions.attachedEntries}
            onJumpToRoom={mentions.jumpToSourceRoom}
            onRegisterNavigate={mentions.registerNavigate}
            onRemove={mentions.removeAttachedEntry}
          />
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/t/t1/rooms/room-current"]}>
        <Harness />
        <LocationProbe />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("at-rearview-option-rv_err12345"),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("at-rearview-option-rv_err12345"));
    expect(closePicker).toHaveBeenCalledTimes(1);
    expect(
      screen.getByTestId("rearview-composer-chip-rv_err12345"),
    ).toBeInTheDocument();

    // Outgoing message body carries strictly 4 public columns and zero private metadata.
    expect(composedOut).toContain(
      "2026-12-26T09:12Z rv_err12345 turn>read!>provider !",
    );
    expect(composedOut).not.toContain("room-private-err");
    expect(composedOut).not.toContain("run-private-err");

    // Clicking local jump-back navigates using roomChatPath + createSourceJumpState().
    fireEvent.click(
      screen.getByTestId("rearview-composer-chip-jump-rv_err12345"),
    );
    const probe = screen.getByTestId("location-probe").textContent ?? "";
    expect(probe).toMatch(/^\/t\/t1\/rooms\/room-private-err\/chat\|\d+$/);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("hides inert jump button when historyScope tenantId or router is absent, and queries IPC directly for @rv_ IDs", async () => {
    const oldEntry: RearviewEntry = {
      i: "rv_old99999",
      t: "2026-12-20T04:15Z",
      c: "turn>bash!>provider",
      m: "!",
      x: { roomId: "room-old-99" },
    };
    const entriesSpy = vi.fn(async (req?: { readonly query?: string }) =>
      req?.query === "rv_old99999" ? [oldEntry] : [],
    );
    const client = createMockClient({ entries: entriesSpy });
    const draftBridge = {
      bodyRef: { current: "@rv_old99999" },
      pendingCaretRef: { current: null as number | null },
      updateBody: vi.fn(),
    };

    function NoTenantHarness() {
      const editorRef = useRef<HTMLTextAreaElement>(null);
      const mentions = useAtRearviewMentions({
        client,
        closePicker: () => {},
        draft: draftBridge,
        // No historyScope (as in RoomDocumentCommentComposer): jump button must not render.
        mentionQuery: { start: 0, end: 12, query: "rv_old99999" },
        open: true,
        tab: "all",
      });
      return (
        <div>
          <textarea aria-label="Draft composer" ref={editorRef} />
          <AtRearviewList
            state={{
              activeIndex: 0,
              desktopAvailable: mentions.desktopAvailable,
              entries: mentions.visibleEntries,
              hasContent: mentions.hasContent,
              isLoading: mentions.isLoading,
              listId: "rv-old-list",
              offset: 0,
              onSelectionChange: () => {},
              query: "rv_old99999",
              registerNavigate: mentions.registerNavigate,
              selectEntry: mentions.selectEntry,
            }}
          />
          <RearviewComposerChips
            editorRef={editorRef}
            entries={mentions.attachedEntries}
            onJumpToRoom={mentions.jumpToSourceRoom}
            onRegisterNavigate={mentions.registerNavigate}
            onRemove={mentions.removeAttachedEntry}
          />
        </div>
      );
    }

    render(
      <MemoryRouter>
        <NoTenantHarness />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("at-rearview-option-rv_old99999"),
      ).toBeInTheDocument();
    });
    expect(entriesSpy).toHaveBeenCalledWith({
      filter: "all",
      query: "rv_old99999",
      offset: 0,
      limit: 10,
    });

    fireEvent.click(screen.getByTestId("at-rearview-option-rv_old99999"));
    expect(
      screen.getByTestId("rearview-composer-chip-rv_old99999"),
    ).toBeInTheDocument();
    // Inert jump button is omitted without a room tenantId scope.
    expect(
      screen.queryByTestId("rearview-composer-chip-jump-rv_old99999"),
    ).toBeNull();
  });

  it("matches Rearview keywords in settings-search across Everyday and Engineering layouts", () => {
    function SearchProbe({
      mode,
    }: {
      readonly mode: "everyday" | "engineering";
    }) {
      const t = useT();
      const items =
        mode === "everyday"
          ? [{ icon: null, label: "Privacy & Storage", to: "system" }]
          : [
              { icon: null, label: "Privacy Airlock", to: "privacy-router" },
              { icon: null, label: "System", to: "system" },
            ];
      const byZh = searchSettings(items, "\u5012\u540e\u955c", t);
      const byTrail = searchSettings(items, "trail", t);
      return (
        <output data-testid={`search-${mode}`}>
          {byZh[0]?.to ?? "none"}|{byTrail[0]?.to ?? "none"}
        </output>
      );
    }

    render(
      <>
        <SearchProbe mode="everyday" />
        <SearchProbe mode="engineering" />
      </>,
    );

    expect(screen.getByTestId("search-everyday").textContent).toBe(
      "system#rearview|system#rearview",
    );
    expect(screen.getByTestId("search-engineering").textContent).toBe(
      "privacy-router#rearview|privacy-router#rearview",
    );
  });

  it("contains zero network or upload primitives across apps/web/src/features/rearview-lingerx/", () => {
    const dir = import.meta.dirname;
    const files = readdirSync(dir)
      .filter((name) => /\.(ts|tsx)$/.test(name) && !name.includes(".test."))
      .map((name) => path.join(dir, name));
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      for (const pattern of [
        /\bfetch\s*\(/,
        /\baxios\b/,
        /\bXMLHttpRequest\b/,
        /\bWebSocket\b/,
        /setup-telemetry/,
      ]) {
        expect(
          pattern.test(content),
          `${path.basename(file)} matched ${pattern}`,
        ).toBe(false);
      }
    }
  });

  it("releases openSnapshotsFolder lock on synchronous throws without unhandled errors", async () => {
    const client = createMockClient();
    render(
      <MemoryRouter>
        <RearviewLedgerCard client={client} tenantId="t1" />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByTestId("rearview-freeze-button"));
    const openBtn = await screen.findByTestId("rearview-snapshot-open-folder");

    vi.mocked(client.openSnapshotsFolder)
      .mockClear()
      .mockImplementationOnce(() => {
        throw new Error("sync reveal error");
      });

    fireEvent.click(openBtn);
    fireEvent.click(openBtn);
    expect(client.openSnapshotsFolder).toHaveBeenCalledTimes(2);
  });

  it("keeps Load More retryable after synchronous throw and async rejection", async () => {
    const client = createMockClient();
    render(
      <RearviewEntriesDrawer
        client={client}
        onAskInChat={vi.fn()}
        onClose={vi.fn()}
        onFreeze={vi.fn()}
        pageSize={1}
      />,
    );
    const loadMoreBtn = await screen.findByTestId("rearview-drawer-load-more");

    // 1. Synchronous throw must release the lock immediately so retry works.
    vi.mocked(client.entries)
      .mockClear()
      .mockImplementationOnce(() => {
        throw new Error("sync entries error");
      });
    fireEvent.click(loadMoreBtn);
    fireEvent.click(loadMoreBtn);
    expect(client.entries).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(screen.getByTestId("rearview-drawer-load-more")).toBeEnabled(),
    );

    // 2. Transient async rejection must keep hasMore intact so Load More stays visible.
    vi.mocked(client.entries).mockRejectedValueOnce(new Error("transient"));
    fireEvent.click(screen.getByTestId("rearview-drawer-load-more"));
    await waitFor(() =>
      expect(screen.getByTestId("rearview-drawer-load-more")).toBeEnabled(),
    );
    expect(screen.queryByTestId("rearview-drawer-load-more")).toBeTruthy();
  });
});
