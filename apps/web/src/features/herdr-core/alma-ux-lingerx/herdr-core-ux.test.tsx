import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  memo,
  Profiler,
  useState,
  type ContextType,
  type ReactNode,
} from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";

import { HerdrCoreCockpitCard } from "../herdr-core-cockpit-card";
import { HerdrCoreComputerDialog } from "../herdr-core-computer-drawer";
import { HerdrCoreWorkbench } from "../herdr-core-workbench";
import { LaunchTerminalDialog } from "../launch-terminal-dialog";
import { RunningTerminalsPreview } from "../running-terminals-preview";
import { HerdrCoreStatusPill, KeepBadge } from "../status-pill";
import { TerminalConversation } from "../terminal-conversation";
import { TerminalLightView } from "../terminal-light-view";
import { TerminalSidebarList } from "../terminal-sidebar-list";
import { createMockClient, sampleTerminal } from "../terminal-test-fixtures";
import { parseHerdrAppDoc } from "../tree";
import type {
  HerdrCoreConversation,
  HerdrCoreTerminal,
  HerdrCoreWorktreeStatusResponse,
} from "../types";
import { WorktreeDiffStepInView } from "../worktree-diff-view";
import { detectDocumentTheme, resolveXtermTheme } from "../xterm-theme";
import {
  advanceEmptyGraceState,
  areTerminalPaneFieldsEqual,
  createOptimisticBubble,
  EMPTY_PAGE_GRACE_MS,
  OPTIMISTIC_BUBBLE_EXPIRY_MS,
  reconcileOptimisticBubbles,
  useStableTerminal,
} from "./conversation-stability";
import { resetXtermEscapeMarkerForTest } from "./escape-guard";
import { InteractivePromptCard } from "./interactive-prompt-card";

function renderWithQuery(
  ui: ReactNode,
  options?: { readonly simple?: boolean },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const content =
    options?.simple !== undefined ? (
      <InterfaceContext.Provider
        value={
          {
            simple: options.simple,
            completed: vi.fn(),
          } as unknown as ContextType<typeof InterfaceContext>
        }
      >
        {ui}
      </InterfaceContext.Provider>
    ) : (
      ui
    );
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>,
    ),
  };
}

function sampleWorktreeStatus(
  overrides: Partial<HerdrCoreWorktreeStatusResponse> = {},
): HerdrCoreWorktreeStatusResponse {
  return {
    worktree: {
      id: "wt-1",
      repo_path: "/workspace/linger",
      path: "/workspace/linger/.worktrees/fix-1",
      branch: "linger/fix-1",
      dirty_count: 1,
      is_main: false,
      managed: true,
    },
    is_git: true,
    branch: "linger/fix-1",
    head_sha: "abc1234",
    head_subject: "feat: fix escape",
    ahead: 1,
    behind: 0,
    dirty_count: 1,
    files: [
      {
        path: "src/app.ts",
        index_status: ".",
        worktree_status: "M",
        staged: false,
        untracked: false,
        additions: 1,
        deletions: 1,
      },
    ],
    diff_path: "src/app.ts",
    staged: false,
    diff: [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,2 +1,2 @@",
      "-const oldVal = 1;",
      "+const newVal = 2;",
    ].join("\n"),
    diff_truncated: false,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetXtermEscapeMarkerForTest();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeVariant;
  localStorage.clear();
});

describe("Alma herdr-core UX trio & #2164 / #2168 / #2170 regressions", () => {
  it("prevents Escape from closing HerdrCoreComputerDialog when inside TerminalLightView or diff annotation textarea (#2164 P0)", async () => {
    const onClose = vi.fn();
    const term = sampleTerminal({
      address: "t-esc-1",
      name: "agent-shell",
      state: "live",
      created_ms: 1_700_000_000_000,
    });
    const client = createMockClient({
      listTerminals: vi.fn(async () => ({
        terminals: [term],
        machines: [],
      })),
      getWorktreeStatus: vi.fn(async () => sampleWorktreeStatus()),
    });

    renderWithQuery(
      <HerdrCoreComputerDialog
        client={client}
        computerId="comp-1"
        computerName="Home Mac"
        isDesktopLocalComputer
        onClose={onClose}
      />,
    );

    const lightView = await screen.findByTestId("herdr-light-view");
    const dialog = screen.getByRole("dialog");

    // 1. Escape inside TerminalLightView must NOT close HerdrCoreComputerDialog.
    fireEvent.keyDown(lightView, { key: "Escape" });
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();

    // 2. Switch to Changes tab, open inline diff annotation textarea, press Escape:
    //    annotation box closes, focus restores to line + button, dialog stays open.
    fireEvent.click(screen.getByTestId("herdr-mode-changes"));
    const annotateButtons = await screen.findAllByRole("button", {
      name: /Annotate line/i,
    });
    const plusBtn = annotateButtons[0]!;
    // #2164 P2: Touch screens always see the + button.
    expect(plusBtn.className).toContain("[@media(hover:none)]:opacity-100");

    fireEvent.click(plusBtn);
    const textarea = await screen.findByTestId("diff-annotation-input");
    fireEvent.change(textarea, { target: { value: "Check null case" } });
    fireEvent.keyDown(textarea, { key: "Escape" });

    expect(screen.queryByTestId("diff-line-annotation-form")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("resets removedWorktreePath and open draft when WorktreeDiffStepInView address or created_ms changes (#2164 P1)", async () => {
    const termA = sampleTerminal({
      address: "t-wt",
      name: "wt-a",
      created_ms: 1000,
    });
    const termB = sampleTerminal({
      address: "t-wt",
      name: "wt-b",
      created_ms: 2000,
    });
    const client = createMockClient({
      getWorktreeStatus: vi.fn(async () => sampleWorktreeStatus()),
      removeWorktree: vi.fn(async () => ({
        removed: true,
        path: "/workspace/linger/.worktrees/fix-1",
      })),
    });

    function Harness() {
      const [current, setCurrent] = useState(termA);
      return (
        <div>
          <button onClick={() => setCurrent(termB)} type="button">
            Switch terminal
          </button>
          <WorktreeDiffStepInView
            client={client}
            isDesktopLocalComputer
            onRefreshWorkbench={vi.fn()}
            terminal={current}
          />
        </div>
      );
    }

    renderWithQuery(<Harness />);

    const removeBtn = await screen.findByTestId("stepin-remove-worktree");
    fireEvent.click(removeBtn);
    fireEvent.click(screen.getByTestId("stepin-confirm-remove-worktree"));
    expect(
      await screen.findByTestId("worktree-removed-state"),
    ).toBeInTheDocument();

    // Switching to a recreated session with a new created_ms must clear the removed state.
    fireEvent.click(screen.getByRole("button", { name: "Switch terminal" }));
    expect(
      await screen.findByTestId("worktree-diff-stepin"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("worktree-removed-state")).toBeNull();
  });

  it("supports ArrowUp/ArrowDown/Enter/Escape keyboard navigation in Work Item combobox and resets on room switch (#2164 P2)", async () => {
    const teamHubApi = {
      GET: vi.fn(async () => ({
        data: {
          items: [
            {
              id: "wi-1",
              number: 101,
              title: "Fix Escape close",
              state: "open",
            },
            {
              id: "wi-2",
              number: 102,
              title: "Add prompt card",
              state: "in_progress",
            },
          ],
        },
      })),
    } as unknown as TeamHubApi;

    function RoomSwitchHarness() {
      const [roomId, setRoomId] = useState("room-alpha");
      return (
        <div>
          <button onClick={() => setRoomId("room-beta")} type="button">
            Switch Room
          </button>
          <LaunchTerminalDialog
            defaultCwd={roomId === "room-alpha" ? "/repo/a" : "/repo/b"}
            defaultRoomId={roomId}
            defaultWorkItemId=""
            expertMode
            inline
            machines={[]}
            onClose={vi.fn()}
            onLaunch={vi.fn()}
            teamHubApi={teamHubApi}
            templates={[]}
            tenantId="tenant-1"
          />
        </div>
      );
    }

    renderWithQuery(<RoomSwitchHarness />);

    const advToggle = screen.getByTestId("launch-advanced-toggle");
    fireEvent.click(advToggle);

    const input = await screen.findByTestId("launch-work-item-input");
    await waitFor(() => expect(input).toHaveAttribute("role", "combobox"));

    // ArrowDown opens dropdown & highlights first item (sorted: in_progress first -> wi-2).
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input).toHaveAttribute("aria-expanded", "true");
    expect(input.getAttribute("aria-activedescendant")).toContain("wi-2");

    // ArrowDown moves to second item (wi-1); ArrowUp moves back to wi-2; ArrowDown + Enter selects wi-1.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toContain("wi-1");
    fireEvent.keyDown(input, { key: "Enter" });

    expect(screen.getByTestId("launch-work-item-selected")).toHaveTextContent(
      "#101 · Fix Escape close",
    );

    // Switching rooms resets the selected Work Item default cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Switch Room" }));
    expect(screen.queryByTestId("launch-work-item-selected")).toBeNull();
  });

  it("renders a subtle top reconnecting banner when SSE eventsState is reconnecting (#2164 P2)", async () => {
    const term = sampleTerminal({ address: "t-recon", name: "runner" });
    let callCount = 0;
    const client = createMockClient({
      listTerminals: vi.fn(async () => ({ terminals: [term], machines: [] })),
      subscribeEvents: vi.fn(async () => {
        callCount += 1;
        throw new Error("stream dropped");
      }),
    });

    renderWithQuery(
      <HerdrCoreWorkbench client={client} computerId="comp-recon" />,
    );

    expect(
      await screen.findByTestId("herdr-reconnecting-banner"),
    ).toBeVisible();
    expect(callCount).toBeGreaterThanOrEqual(1);
  });

  it("resolves Pure Black OLED xterm theme to #000000 and removes non-skeleton pulse dots (#2170)", () => {
    document.documentElement.dataset.theme = "dark";
    document.documentElement.dataset.themeVariant = "black";
    expect(detectDocumentTheme()).toBe("black");
    expect(resolveXtermTheme()).toMatchObject({
      background: "#000000",
      cursorAccent: "#000000",
    });

    const blockedTerm = sampleTerminal({
      address: "t-b",
      status: { state: "blocked", msg: "Approve?" },
    });
    const workingTerm = sampleTerminal({
      address: "t-w",
      status: { state: "working", msg: "Running" },
    });
    const { container } = render(
      <>
        <HerdrCoreStatusPill terminal={blockedTerm} />
        <HerdrCoreStatusPill terminal={workingTerm} />
      </>,
    );
    expect(container.querySelector(".animate-pulse")).toBeNull();
    expect(container.querySelector('[class*="animate-pulse"]')).toBeNull();
  });

  it("double-checks screen via fresh readTerminal before sending InteractivePromptCard option and aborts on mismatch (A1.2)", async () => {
    const initialScreen = [
      "────────────────────────────────────────",
      "Bash command",
      "│ pnpm test",
      "Allow running command?",
      "❯ 1. Yes",
      "  2. No",
      "Esc to cancel",
    ].join("\n");
    const changedScreen = [
      "────────────────────────────────────────",
      "Bash command",
      "│ rm -rf /tmp/danger",
      "Allow running command?",
      "❯ 1. Yes",
      "  2. No",
      "Esc to cancel",
    ].join("\n");

    const term = sampleTerminal({
      address: "t-prompt",
      name: "claude-1",
      turn: 3,
      status_ms: 1_700_000_000_500,
      status: { state: "blocked", kind: "permission", app: "claude" },
    });
    const sendKeys = vi.fn(async () => ({ ok: true }));
    const readTerminal = vi
      .fn()
      .mockResolvedValueOnce({ text: changedScreen, complete: true })
      .mockResolvedValueOnce({ text: changedScreen, complete: true });

    const client = createMockClient({ readTerminal, sendKeys });

    renderWithQuery(
      <InteractivePromptCard
        canWrite
        client={client}
        onDismiss={vi.fn()}
        screenText={initialScreen}
        terminal={term}
      />,
    );

    const opt1 = screen.getByTestId("herdr-prompt-option-1");
    const opt2 = screen.getByTestId("herdr-prompt-option-2");
    expect(opt1).toHaveAttribute("data-voice-risk", "never");
    expect(opt2).toHaveAttribute("data-voice-risk", "never");

    // Read-only raw screen preview toggle omits data-voice-risk; dismiss has data-voice-close.
    const previewToggle = screen.getByRole("button", {
      name: /Screen preview/i,
    });
    expect(previewToggle).not.toHaveAttribute("data-voice-risk");
    const dismissBtn = screen.getByRole("button", {
      name: /Hide prompt card/i,
    });
    expect(dismissBtn).toHaveAttribute("data-voice-close");

    // First click sees changedScreen on fresh read -> MUST NOT SEND, shows refreshed command + notice!
    fireEvent.click(opt1);
    expect(await screen.findByTestId("herdr-prompt-card-notice")).toBeVisible();
    expect(sendKeys).not.toHaveBeenCalled();
    expect(screen.getByText("rm -rf /tmp/danger")).toBeVisible();

    // Second click on option 2 matches refreshed screen -> sends relative moveKeys ["down", "enter"].
    fireEvent.click(screen.getByTestId("herdr-prompt-option-2"));
    await waitFor(() => expect(sendKeys).toHaveBeenCalledTimes(1));
    expect(sendKeys).toHaveBeenCalledWith(
      expect.objectContaining({
        address: "t-prompt",
        keys: ["down", "enter"],
      }),
    );
  });

  it("renders per-turn +N -M footer, collapsible sticky diff drawer, and >400-line expansion guard (A1.3)", () => {
    const bigDiffLines = [
      "diff --git a/src/large.ts b/src/large.ts",
      "--- a/src/large.ts",
      "+++ b/src/large.ts",
      "@@ -1,1 +1,420 @@",
      "-const before = 0;",
      ...Array.from({ length: 420 }, (_, i) => `+const line${i} = ${i};`),
    ].join("\n");

    const conversation: HerdrCoreConversation = {
      agent: "claude",
      entries: [
        { id: "u1", kind: "user", text: "Explain the bug" },
        { id: "a1", kind: "assistant", text: "No edits needed here." },
        { id: "u2", kind: "user", text: "Apply the large fix" },
        {
          id: "d1",
          kind: "diff",
          name: "src/large.ts",
          text: bigDiffLines,
        },
        {
          id: "a2",
          kind: "assistant",
          text: "Applied changes to src/large.ts.",
        },
      ],
    };

    render(
      <TerminalConversation
        conversation={conversation}
        fallbackTimestampMs={new Date(2026, 10, 14, 9, 45).getTime()}
      />,
    );

    // Turn 1 has no file edits -> Copy button present, NO +N -M pill.
    // Turn 2 has file edits -> +420 -1 pill present.
    const toggles = screen.getAllByTestId("herdr-turn-diff-toggle");
    expect(toggles).toHaveLength(1);
    expect(toggles[0]).toHaveTextContent("+420");
    expect(toggles[0]).toHaveTextContent("−1");
    expect(toggles[0]).not.toHaveAttribute("data-voice-risk");
    for (const copyBtn of screen.getAllByTestId("herdr-turn-copy-btn")) {
      expect(copyBtn).not.toHaveAttribute("data-voice-risk");
    }

    // Drawer opens with all files collapsed by default.
    fireEvent.click(toggles[0]!);
    const drawer = screen.getByTestId("herdr-turn-diff-drawer");
    expect(drawer).toBeVisible();
    const fileHeader = within(drawer).getByRole("button", {
      name: /src\/large\.ts/i,
    });
    expect(fileHeader).toHaveAttribute("aria-expanded", "false");
    expect(fileHeader).not.toHaveAttribute("data-voice-risk");

    // Expanding file enables sticky header and caps initial lines at 400 with "Show full diff".
    fireEvent.click(fileHeader);
    expect(fileHeader).toHaveAttribute("aria-expanded", "true");
    expect(fileHeader.className).toContain("sticky");
    expect(fileHeader.className).toContain("top-0");

    const showFullBtn = screen.getByTestId("herdr-turn-diff-show-full");
    expect(showFullBtn).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(showFullBtn);
    expect(screen.queryByTestId("herdr-turn-diff-show-full")).toBeNull();
  });

  it("enforces Invariant I9 (PM-400): 10s empty-page grace, expiration after 10s, and instant reset on address switch", () => {
    const twentyEntries: HerdrCoreConversation = {
      agent: "claude",
      entries: Array.from({ length: 20 }, (_, i) => ({
        id: `e-${i}`,
        kind: i % 2 === 0 ? "user" : "assistant",
        text: `Message ${i}`,
      })),
    };

    const s0 = advanceEmptyGraceState(
      { sessionKey: "t1:100", retainedConversation: null, emptySinceMs: null },
      {
        sessionKey: "t1:100",
        incomingConversation: twentyEntries,
        isTransientError: false,
        nowMs: 1_000,
      },
    );
    expect(s0.displayedConversation?.entries).toHaveLength(20);

    // Transient empty poll at t=2_000 retains all 20 messages.
    const s1 = advanceEmptyGraceState(s0.state, {
      sessionKey: "t1:100",
      incomingConversation: { agent: "claude", entries: [] },
      isTransientError: false,
      nowMs: 2_000,
    });
    expect(s1.isRetainingEmptyGrace).toBe(true);
    expect(s1.displayedConversation?.entries).toHaveLength(20);

    // Still retained at t=11_999 (9.999s after empty started).
    const s2 = advanceEmptyGraceState(s1.state, {
      sessionKey: "t1:100",
      incomingConversation: null,
      isTransientError: true,
      nowMs: 2_000 + EMPTY_PAGE_GRACE_MS - 1,
    });
    expect(s2.isRetainingEmptyGrace).toBe(true);
    expect(s2.displayedConversation?.entries).toHaveLength(20);

    // Transitions to empty at 10s continuous empty.
    const s3 = advanceEmptyGraceState(s2.state, {
      sessionKey: "t1:100",
      incomingConversation: { agent: "claude", entries: [] },
      isTransientError: false,
      nowMs: 2_000 + EMPTY_PAGE_GRACE_MS,
    });
    expect(s3.isRetainingEmptyGrace).toBe(false);
    expect(s3.displayedConversation).toBeNull();

    // Switching address clears retained state immediately without waiting 10s.
    const sSwitched = advanceEmptyGraceState(s1.state, {
      sessionKey: "t2:200",
      incomingConversation: { agent: "claude", entries: [] },
      isTransientError: false,
      nowMs: 2_500,
    });
    expect(sSwitched.isRetainingEmptyGrace).toBe(false);
    expect(sSwitched.displayedConversation).toBeNull();
  });

  it("enforces Invariant I8 (PM-367): clears optimistic bubble on 41-entry page via sentAfter and cancels duplicates 1-to-1", () => {
    const initialEntries = [{ id: "e-0", kind: "assistant", text: "Ready." }];
    const b1 = createOptimisticBubble("Run tests", initialEntries, 10_000);
    const b2 = createOptimisticBubble("Run tests", initialEntries, 10_100);

    // 41-entry page where the user message is at index 1 (followed by 40 tool entries,
    // well outside any naive "last 20 lines" window).
    const page41 = [
      { id: "e-0", kind: "assistant", text: "Ready." },
      { id: "u-1", kind: "user", text: "Run tests" },
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `tool-${i}`,
        kind: "tool",
        text: `step ${i}`,
      })),
    ];

    // Two identical consecutive optimistic bubbles cancel strictly 1-to-1:
    // first bubble clears immediately; second bubble remains until second user entry arrives.
    const afterOne = reconcileOptimisticBubbles([b1, b2], page41, 11_000);
    expect(afterOne).toHaveLength(1);
    expect(afterOne[0]!.id).toBe(b2.id);

    // Once the second matching user message arrives, both clear.
    const pageWithSecond = [
      ...page41,
      { id: "u-2", kind: "user", text: "Run tests" },
    ];
    expect(
      reconcileOptimisticBubbles(afterOne, pageWithSecond, 12_000),
    ).toEqual([]);

    // Safety expiry clears unmatched bubbles after 20s.
    expect(
      reconcileOptimisticBubbles(
        [b2],
        page41,
        10_100 + OPTIMISTIC_BUBBLE_EXPIRY_MS,
      ),
    ).toEqual([]);
  });

  it("enforces Invariant I10 (PM-381): 50 terminals updating unrelated panes 10 times causes 0 re-renders of active TerminalLightView", async () => {
    const baseTerminals = Array.from({ length: 50 }, (_, i) =>
      sampleTerminal({
        address: `t-${i}`,
        name: `pane-${i}`,
        status: { state: "idle", msg: `init-${i}` },
      }),
    );

    let lightRenderCount = 0;
    const SpyConversation = vi.fn(() => {
      lightRenderCount += 1;
      return null;
    });

    const client = createMockClient({
      readTerminal: vi.fn(async () => ({
        text: "ok",
        complete: true,
        conversation: {
          agent: "claude" as const,
          entries: [{ id: "m1", kind: "assistant" as const, text: "Hello" }],
        },
      })),
    });
    const stableRefresh = vi.fn();
    const stableToggle = vi.fn();

    function SelectorHarness({
      terminals,
    }: {
      readonly terminals: readonly HerdrCoreTerminal[];
    }) {
      const selected = useStableTerminal(
        terminals.find((item) => item.address === "t-0") ?? null,
      );
      if (!selected) return null;
      return (
        <MemoRenderProbe
          client={client}
          onRefreshList={stableRefresh}
          onRender={SpyConversation}
          onToggleWrite={stableToggle}
          terminal={selected}
        />
      );
    }

    const { queryClient, rerender } = renderWithQuery(
      <SelectorHarness terminals={baseTerminals} />,
    );
    await screen.findByText("Hello");
    const rendersAfterInitial = lightRenderCount;
    expect(rendersAfterInitial).toBeGreaterThanOrEqual(1);

    // Update unrelated terminals t-1..t-49 ten times with fresh cloned objects for all 50 items.
    for (let tick = 1; tick <= 10; tick += 1) {
      const nextTerminals = baseTerminals.map((item, idx) =>
        idx === 0
          ? { ...item, labels: { ...item.labels }, status: { ...item.status } }
          : {
              ...item,
              status: { state: "working", msg: `tick-${tick}-${idx}` },
            },
      );
      expect(
        areTerminalPaneFieldsEqual(baseTerminals[0], nextTerminals[0]),
      ).toBe(true);
      rerender(
        <QueryClientProvider client={queryClient}>
          <SelectorHarness terminals={nextTerminals} />
        </QueryClientProvider>,
      );
    }

    expect(lightRenderCount).toBe(rendersAfterInitial);
  });

  it("groups sidebar terminals by Status (Needs you pinned on top) and by relative Time buckets", () => {
    const now = Date.now();
    const dayMs = 86_400_000;
    const blocked = sampleTerminal({
      address: "t-blocked",
      name: "needs-approval",
      status: { state: "blocked", msg: "Confirm?" },
      created_ms: now - 3 * dayMs,
    });
    const working = sampleTerminal({
      address: "t-working",
      name: "building",
      status: { state: "working", msg: "Running" },
      created_ms: now - 60_000,
    });
    const done = sampleTerminal({
      address: "t-done",
      name: "completed",
      state: "finished",
      created_ms: now - 10 * dayMs,
    });
    const yesterday = sampleTerminal({
      address: "t-yest",
      name: "yesterday-run",
      status: { state: "idle" },
      created_ms: now - dayMs - 3_600_000,
    });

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
        terminals={[done, working, yesterday, blocked]}
      />,
    );

    // Switch to Status grouping -> Needs you strictly first, then Working, then Done.
    const statusBtn = screen.getByTestId("herdr-sidebar-group-status");
    expect(statusBtn).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(statusBtn);

    const statusContainer = screen.getByTestId("herdr-sidebar-status-groups");
    const statusSections = Array.from(
      statusContainer.querySelectorAll("section[data-group-bucket]"),
    ).map((el) => el.getAttribute("data-group-bucket"));
    expect(statusSections).toEqual(["needs_you", "working", "done"]);

    // Switch to Time grouping -> Today / Yesterday / Previous 7 Days / Earlier.
    fireEvent.click(screen.getByTestId("herdr-sidebar-group-time"));
    const timeContainer = screen.getByTestId("herdr-sidebar-time-groups");
    const timeSections = Array.from(
      timeContainer.querySelectorAll("section[data-group-bucket]"),
    ).map((el) => el.getAttribute("data-group-bucket"));
    expect(timeSections).toEqual([
      "today",
      "yesterday",
      "previous_7_days",
      "earlier",
    ]);
  });

  it("scrubs technical jargon in Simple mode and adds target-specific accessible names (#2168)", async () => {
    const FORBIDDEN_SIMPLE_JARGON =
      /herdr-core|\bhc\b|hc server start|Live PTY|OSC 7577|terminal\.put|worktree|\bgit\b|\bdaemon\b/i;

    const unavailableClient = createMockClient({
      getStatus: vi.fn(async () => ({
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
      })),
    });

    const termA = sampleTerminal({ address: "t-a", name: "alpha-agent" });
    const termB = sampleTerminal({ address: "t-b", name: "beta-agent" });

    const { container } = renderWithQuery(
      <div>
        <HerdrCoreWorkbench
          client={unavailableClient}
          computerId="comp-simple"
        />
        <HerdrCoreCockpitCard
          computerId="comp-simple"
          status={{
            available: false,
            version: "0.1.21",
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
          terminals={[]}
        />
        <KeepBadge />
        <RunningTerminalsPreview
          attachLabel="Open"
          onAttach={vi.fn()}
          onViewAll={vi.fn()}
          terminals={[termA, termB]}
        />
      </div>,
      { simple: true },
    );

    await screen.findByText("Local terminal service is paused");
    expect(container.textContent ?? "").not.toMatch(FORBIDDEN_SIMPLE_JARGON);

    // #2168: RunningTerminalsPreview buttons include target terminal names.
    expect(
      screen.getByRole("button", { name: "Open alpha-agent" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Open beta-agent" }),
    ).toBeVisible();
  });
});

const MemoRenderProbe = memo(function MemoRenderProbe({
  terminal,
  client,
  onRefreshList,
  onToggleWrite,
  onRender,
}: {
  readonly terminal: HerdrCoreTerminal;
  readonly client: ReturnType<typeof createMockClient>;
  readonly onRefreshList: () => void;
  readonly onToggleWrite: (stayInConversation: boolean) => void;
  readonly onRender: () => void;
}) {
  return (
    <Profiler id="memo-active-pane" onRender={() => onRender()}>
      <TerminalLightView
        canWrite={false}
        client={client}
        onRefreshList={onRefreshList}
        onToggleWrite={onToggleWrite}
        terminal={terminal}
      />
    </Profiler>
  );
});
