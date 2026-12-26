import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import React, { type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  emptyLayout,
  paneFor,
  type Layout,
} from "@/features/herdr-core/terminal-layout";
import {
  createMockClient as createMockHerdrClient,
  sampleTerminal,
} from "@/features/herdr-core/terminal-test-fixtures";
import { TerminalWorkspace } from "@/features/herdr-core/terminal-workspace";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { compactAriaTarget } from "@/lib/aria-target";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LiveRunDetailsPanel } from "./live-run-capsule";
import { MessageMarkdown } from "./message-markdown";
import { RunStopRetryControl } from "./stop-retry-lingerx/run-stop-retry-control";

vi.mock("@/features/herdr-core/lazy-xterm-view", () => ({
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
      className="flex min-w-0 flex-wrap items-center justify-between overflow-hidden sm:flex-nowrap"
      data-pane-density={compactHeader ? "compact" : "full"}
      data-pane-toolbar
    >
      {toolbar?.()}
      {toolbarTrailing?.(false)}
    </div>
  ),
  LazyXtermView: () => <div data-testid="mock-xterm" />,
}));

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRun(overrides: Partial<TeamHubRunStatus> = {}): TeamHubRunStatus {
  return {
    agent: { display_name: "Alpha", id: "agent-alpha", kind: "agent" },
    created_at: new Date(Date.now() - 15_000).toISOString(),
    id: "run-status-a",
    replied: false,
    revision: 1,
    room_id: "room-w9b",
    run_id: "run-a",
    status: "active",
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function renderStrictWithQuery(ui: ReactNode, queryClient?: QueryClient) {
  const qc =
    queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
  const utils = render(
    <React.StrictMode>
      <QueryClientProvider client={qc}>{ui}</QueryClientProvider>
    </React.StrictMode>,
  );
  return {
    ...utils,
    queryClient: qc,
    rerenderStrict(nextUi: ReactNode) {
      utils.rerender(
        <React.StrictMode>
          <QueryClientProvider client={qc}>{nextUi}</QueryClientProvider>
        </React.StrictMode>,
      );
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("UX Wave 9B closeout regressions", () => {
  describe("RunStopRetryControl voice-risk protection (#2167)", () => {
    it("marks both normal Stop and timeout Retry Stop buttons with data-voice-risk='never'", async () => {
      vi.useFakeTimers();
      const cancel = vi.fn().mockResolvedValue({
        cancelled: true,
        run_status_id: "run-stop-1",
      });

      renderStrictWithQuery(
        <RunStopRetryControl
          cancel={cancel}
          controlKey="actor-stop-w9b"
          name="Planner"
          runId="run-stop-1"
          scopeKey={["teamhub", "tenant-w9b", "room-w9b"]}
          timeoutMs={1_000}
        />,
      );

      const stopBtn = screen.getByRole("button", {
        name: "Stop Planner's task",
      });
      expect(stopBtn).toHaveAttribute("data-voice-risk", "never");

      fireEvent.click(stopBtn);
      expect(stopBtn).toHaveAttribute("data-voice-risk", "never");
      expect(stopBtn).toHaveAttribute("aria-busy", "true");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_100);
      });

      const retryBtn = screen.getByRole("button", {
        name: "Retry stopping Planner's task",
      });
      expect(retryBtn).toHaveAttribute("data-voice-risk", "never");
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
  });

  describe("LiveRunDetailsPanel run-scoped isolation & target-scoped locate buttons (#2162, #2168)", () => {
    it("preserves steerDraft across same-run streaming updates, resets on run switch, and ignores stale async steer completions", async () => {
      const runtime = createTestTeamHubRuntime();
      const runA = makeRun({
        agent: { display_name: "Alpha", id: "agent-a", kind: "agent" },
        id: "run-status-a",
        run_id: "run-a",
      });
      const runB = makeRun({
        agent: { display_name: "Beta", id: "agent-b", kind: "agent" },
        id: "run-status-b",
        run_id: "run-b",
      });

      let rejectDeferredSteer: ((err: Error) => void) | undefined;
      const onSendSteer = vi
        .fn()
        .mockRejectedValueOnce(new Error("Run A steer failed"))
        .mockImplementationOnce(
          () =>
            new Promise<void>((_, reject) => {
              rejectDeferredSteer = reject;
            }),
        );

      const { rerenderStrict } = renderStrictWithQuery(
        <LiveRunDetailsPanel
          client={runtime.client}
          onSendSteer={onSendSteer}
          roomId="room-w9b"
          roomKind="direct"
          run={runA}
          streamedEvents={[]}
          tenantId="tenant-w9b"
        />,
      );

      const inputA = screen.getByRole("textbox", {
        name: "Steer or follow up with Alpha",
      });
      fireEvent.change(inputA, { target: { value: "Check edge cases" } });
      fireEvent.click(screen.getByRole("button", { name: "Steer" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Run A steer failed",
      );

      // Streaming update for the SAME run.id preserves the in-progress draft.
      rerenderStrict(
        <LiveRunDetailsPanel
          client={runtime.client}
          onSendSteer={onSendSteer}
          roomId="room-w9b"
          roomKind="direct"
          run={{ ...runA, revision: 2 }}
          streamedEvents={[
            {
              event: {
                activity_id: "act-stream-1",
                kind: "read",
                title: "Reading logs",
                type: "activity.started",
              },
              event_ordinal: "1",
              segment_id: "seg-stream-1",
            },
          ]}
          tenantId="tenant-w9b"
        />,
      );
      expect(
        screen.getByRole("textbox", { name: "Steer or follow up with Alpha" }),
      ).toHaveValue("Check edge cases");

      // Trigger a deferred steer on Run A, then switch to Run B before it settles.
      fireEvent.click(screen.getByRole("button", { name: "Steer" }));
      expect(onSendSteer).toHaveBeenCalledTimes(2);

      rerenderStrict(
        <LiveRunDetailsPanel
          client={runtime.client}
          onSendSteer={onSendSteer}
          roomId="room-w9b"
          roomKind="direct"
          run={runB}
          streamedEvents={[]}
          tenantId="tenant-w9b"
        />,
      );

      // Run B immediately starts clean with empty draft and no error/sent state.
      const inputB = screen.getByRole("textbox", {
        name: "Steer or follow up with Beta",
      });
      expect(inputB).toHaveValue("");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByText(/Follow-up sent/i)).toBeNull();

      // Settling Run A's deferred steer after switching must not pollute Run B.
      await act(async () => {
        rejectDeferredSteer?.(new Error("Stale Run A error"));
        await Promise.resolve();
      });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByText(/Follow-up sent/i)).toBeNull();
      expect(inputB).not.toBeDisabled();
    });

    it("gives each waiting-background locate button a unique surrogate-safe target aria-label without voice-risk='never' and falls back cleanly on blank targets", () => {
      const runtime = createTestTeamHubRuntime();
      const onViewActivity = vi.fn();
      const longEmojiCmd = `deploy ${"\u{1F680}\u{1F525}".repeat(40)}`;
      const streamedEvents: TeamHubRuntimePresentationEventRecord[] = [
        {
          event: {
            activity_id: "act-cmd-1",
            content: [
              { content: "pnpm --filter @linger/web test", format: "code" },
            ],
            kind: "command",
            title: "run_command",
            type: "activity.started",
          },
          event_ordinal: "1",
          segment_id: "seg-bg-1",
        },
        {
          event: {
            activity_id: "act-cmd-emoji",
            content: [{ content: longEmojiCmd, format: "code" }],
            kind: "command",
            title: "run_command",
            type: "activity.started",
          },
          event_ordinal: "2",
          segment_id: "seg-bg-1",
        },
        {
          event: {
            activity_id: "act-blank-target",
            kind: "tool",
            // Lone high surrogate sanitizes to empty string -> fallback aria-label.
            title: "\uD83D",
            type: "activity.started",
          },
          event_ordinal: "3",
          segment_id: "seg-bg-1",
        },
        {
          event: {
            status: "waiting_background",
            type: "status.changed",
          },
          event_ordinal: "4",
          segment_id: "seg-bg-1",
        },
      ];

      renderStrictWithQuery(
        <LiveRunDetailsPanel
          client={runtime.client}
          displayMode="expert"
          onSendSteer={vi.fn()}
          onViewActivity={onViewActivity}
          roomId="room-w9b"
          run={makeRun()}
          streamedEvents={streamedEvents}
          tenantId="tenant-w9b"
        />,
      );

      const callout = screen.getByTestId("live-run-waiting-background-callout");
      const locateButtons = within(callout).getAllByRole("button");
      expect(locateButtons).toHaveLength(3);

      const labels = locateButtons.map((btn) => btn.getAttribute("aria-label"));
      expect(new Set(labels).size).toBe(3);

      expect(labels[0]).toBe("Locate command: pnpm --filter @linger/web test");

      const emojiLabel = labels[1] ?? "";
      expect(emojiLabel.startsWith("Locate command: deploy ")).toBe(true);
      expect(emojiLabel).not.toMatch(LONE_SURROGATE_RE);
      expect(emojiLabel.endsWith("\u2026")).toBe(true);

      // Sanitized empty / whitespace-only target falls back cleanly.
      expect(labels[2]).toBe("Locate running command in Activity panel");
      expect(compactAriaTarget("   \t\n  ", 60)).toBe("");

      // Pure navigation locate buttons never carry data-voice-risk="never".
      for (const btn of locateButtons) {
        expect(btn).not.toHaveAttribute("data-voice-risk", "never");
      }

      fireEvent.click(locateButtons[0]!);
      expect(onViewActivity).toHaveBeenCalledWith("act-cmd-1");
    });
  });

  describe("MarkdownTable mobile horizontal scroll fade hint (#2162)", () => {
    it("shows pointer-events-none aria-hidden scroll fade when overflowing and hides it once scrolled to the right edge", () => {
      const resizeCallbacks: ResizeObserverCallback[] = [];
      class MockResizeObserver {
        readonly observe = vi.fn();
        readonly disconnect = vi.fn();
        readonly unobserve = vi.fn();
        constructor(cb: ResizeObserverCallback) {
          resizeCallbacks.push(cb);
        }
      }
      vi.stubGlobal("ResizeObserver", MockResizeObserver);

      const wideTableMd = [
        "| Column A | Column B | Column C | Column D | Column E |",
        "| --- | --- | --- | --- | --- |",
        "| Alpha | Beta | Gamma | Delta | Epsilon |",
      ].join("\n");

      const { container } = render(
        <React.StrictMode>
          <MessageMarkdown authorKind="agent" body={wideTableMd} />
        </React.StrictMode>,
      );

      const viewport = container.querySelector(
        ".tiptap-table-scroll-viewport",
      ) as HTMLDivElement;
      expect(viewport).not.toBeNull();

      let scrollLeft = 0;
      Object.defineProperty(viewport, "scrollWidth", {
        configurable: true,
        get: () => 720,
      });
      Object.defineProperty(viewport, "clientWidth", {
        configurable: true,
        get: () => 340,
      });
      Object.defineProperty(viewport, "scrollLeft", {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = value;
        },
      });

      act(() => {
        for (const cb of resizeCallbacks) {
          cb([], {} as ResizeObserver);
        }
      });

      const fade = screen.getByTestId("markdown-table-scroll-fade");
      expect(fade).toHaveAttribute("aria-hidden", "true");
      expect(fade).toHaveClass("pointer-events-none");
      expect(fade).toHaveClass("sm:hidden");

      // Table copy button remains present and interactive outside the fade layer.
      const copyBtn = screen.getByRole("button", {
        name: "Copy table as rich text",
      });
      expect(copyBtn).toBeEnabled();

      // Scroll to the right edge -> fade disappears.
      act(() => {
        scrollLeft = 380;
        fireEvent.scroll(viewport);
      });
      expect(screen.queryByTestId("markdown-table-scroll-fade")).toBeNull();

      // Scroll back left -> fade reappears.
      act(() => {
        scrollLeft = 120;
        fireEvent.scroll(viewport);
      });
      expect(
        screen.getByTestId("markdown-table-scroll-fade"),
      ).toBeInTheDocument();
    });
  });

  describe("TerminalWorkspace multi-pane target-scoped button labels (#2168)", () => {
    it("gives Terminal, Changes, Transcript/Conversation, and work item badge buttons unique pane-scoped aria-labels with focus-visible rings and without voice-risk='never'", async () => {
      vi.stubGlobal("innerWidth", 1440);
      const storageKey = "test.w9b.multipane.a11y";
      const onOpenWorkItem = vi.fn();

      const termA = sampleTerminal({
        address: "pane-alpha",
        argv: ["claude"],
        labels: { "linger.work_item": "WI-101" },
        name: "Claude Code",
        state: "live",
        status: { app: "Claude Code", state: "working" },
        template: "Claude Code",
      });
      const termB = sampleTerminal({
        address: "remote-1/pane-beta",
        argv: ["zsh"],
        labels: { "linger.work_item": "WI-202" },
        name: "Shell",
        state: "live",
        template: "Shell",
      });

      const paneA = paneFor("core-1", termA, true);
      const paneB = paneFor("core-1", termB, true);
      const layout: Layout = {
        ...emptyLayout,
        index: 0,
        projects: [
          {
            cwd: paneA.cwd,
            index: 0,
            tabs: [
              {
                active: paneA.id,
                tree: {
                  a: paneA,
                  axis: "horizontal",
                  b: paneB,
                  ratio: 0.5,
                },
                zoom: false,
              },
            ],
          },
        ],
      };
      localStorage.setItem(`${storageKey}.layout`, JSON.stringify(layout));

      renderStrictWithQuery(
        <TerminalWorkspace
          client={createMockHerdrClient()}
          coreId="core-1"
          error={false}
          launchOpen={false}
          onLaunchOpen={vi.fn()}
          onOpenWorkItem={onOpenWorkItem}
          refresh={vi.fn()}
          renderLaunch={() => null}
          renderList={() => null}
          storageKey={storageKey}
          terminals={[termA, termB]}
          visible={[termA, termB]}
        />,
      );

      const terminalBtnA = await screen.findByRole("button", {
        name: "Terminal for Claude Code",
      });
      const changesBtnA = screen.getByRole("button", {
        name: "Changes for Claude Code",
      });
      const conversationBtnA = screen.getByRole("button", {
        name: "Conversation for Claude Code",
      });
      const workItemBtnA = screen.getByRole("button", {
        name: "Open work item WI-101 for Claude Code",
      });

      const terminalBtnB = screen.getByRole("button", {
        name: "Terminal for Shell",
      });
      const changesBtnB = screen.getByRole("button", {
        name: "Changes for Shell",
      });
      const transcriptBtnB = screen.getByRole("button", {
        name: "Transcript for Shell",
      });
      const workItemBtnB = screen.getByRole("button", {
        name: "Open work item WI-202 for Shell",
      });

      // Short visible text stays crisp and unchanged.
      expect(terminalBtnA).toHaveTextContent("Terminal");
      expect(changesBtnA).toHaveTextContent("Changes");
      expect(conversationBtnA).toHaveTextContent("Conversation");
      expect(workItemBtnA).toHaveTextContent("WI-101");
      expect(transcriptBtnB).toHaveTextContent("Transcript");
      expect(workItemBtnB).toHaveTextContent("WI-202");

      const allButtons = [
        terminalBtnA,
        changesBtnA,
        conversationBtnA,
        workItemBtnA,
        terminalBtnB,
        changesBtnB,
        transcriptBtnB,
        workItemBtnB,
      ];
      const uniqueNames = new Set(
        allButtons.map((btn) => btn.getAttribute("aria-label")),
      );
      expect(uniqueNames.size).toBe(allButtons.length);

      for (const btn of allButtons) {
        expect(btn).toHaveClass("focus-visible:ring-2");
        expect(btn).not.toHaveAttribute("data-voice-risk", "never");
      }

      fireEvent.click(workItemBtnA);
      expect(onOpenWorkItem).toHaveBeenCalledWith("WI-101");
      await waitFor(() => {
        expect(onOpenWorkItem).toHaveBeenCalledTimes(1);
      });
    });
  });
});
