// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { AgentStreamingStatusDock } from "@/features/rooms/chat/agent-streaming-status-dock";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import {
  AgentActivityLoadingRing,
  type AgentActivityLoadingRingProps,
} from "./agent-activity-loading-ring";

function renderRing(props: AgentActivityLoadingRingProps = {}) {
  const result = render(
    <StrictMode>
      <AgentActivityLoadingRing data-testid="activity-ring" {...props} />
    </StrictMode>,
  );
  return {
    ...result,
    rerenderRing: (nextProps: AgentActivityLoadingRingProps) =>
      result.rerender(
        <StrictMode>
          <AgentActivityLoadingRing
            data-testid="activity-ring"
            {...nextProps}
          />
        </StrictMode>,
      ),
  };
}

function makeDockRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: {
      display_name: "Linger",
      id: "agent-1",
      kind: "agent",
    },
    created_at: "2026-12-20T15:16:15.000Z",
    id: "run-status-1",
    replied: false,
    revision: 1,
    room_id: "room-1",
    run_id: "local-run-1",
    status: "active",
    updated_at: "2026-12-20T15:20:00.000Z",
    visibility_kind: "starting",
    ...overrides,
  };
}

function makeDockRecord(
  ordinal: string,
  event: TeamHubRuntimePresentationEventRecord["event"],
  createdAt?: string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event,
    event_ordinal: ordinal,
    segment_id: "segment-1",
    ...(createdAt ? { created_at: createdAt } : {}),
  };
}

describe("AgentActivityLoadingRing", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("transitions cleanly across thinking -> shell -> python -> thinking without remounting the spinning ring", () => {
    const { rerenderRing } = renderRing({
      activity: "thinking",
      size: "sidebar",
    });

    const root = screen.getByTestId("activity-ring");
    const spinnerSvg = root.querySelector("[data-activity-ring-spinner]");
    const shellGlyph = root.querySelector('[data-activity-ring-glyph="shell"]');
    const pythonGlyph = root.querySelector(
      '[data-activity-ring-glyph="python"]',
    );

    expect(root).toHaveAttribute("role", "status");
    expect(root).toHaveAttribute("data-activity-ring-state", "thinking");
    expect(root).toHaveAttribute("data-expanded", "false");
    expect(root).toHaveAttribute("aria-label", "Thinking\u2026");
    expect(root).toHaveAttribute("title", "Thinking\u2026");
    expect(root).not.toHaveAttribute("data-voice-risk");
    expect(spinnerSvg).not.toBeNull();
    expect(shellGlyph).toHaveAttribute("data-visible", "false");
    expect(pythonGlyph).toHaveAttribute("data-visible", "false");

    rerenderRing({ activity: "shell", size: "sidebar" });
    expect(root).toHaveAttribute("data-activity-ring-state", "shell");
    expect(root).toHaveAttribute("data-expanded", "true");
    expect(root).toHaveAttribute("aria-label", "Running command");
    expect(root).toHaveAttribute("title", "Running command");
    expect(shellGlyph).toHaveAttribute("data-visible", "true");
    expect(pythonGlyph).toHaveAttribute("data-visible", "false");
    // Critical continuity invariant: outer spinning SVG is the exact same DOM node.
    expect(root.querySelector("[data-activity-ring-spinner]")).toBe(spinnerSvg);

    rerenderRing({ activity: "python", size: "sidebar" });
    expect(root).toHaveAttribute("data-activity-ring-state", "python");
    expect(root).toHaveAttribute("data-expanded", "true");
    expect(root).toHaveAttribute("aria-label", "Running Python script");
    expect(root).toHaveAttribute("title", "Running Python script");
    expect(shellGlyph).toHaveAttribute("data-visible", "false");
    expect(pythonGlyph).toHaveAttribute("data-visible", "true");
    expect(root.querySelector("[data-activity-ring-spinner]")).toBe(spinnerSvg);

    rerenderRing({ activity: "thinking", size: "sidebar" });
    expect(root).toHaveAttribute("data-activity-ring-state", "thinking");
    expect(root).toHaveAttribute("data-expanded", "false");
    expect(shellGlyph).toHaveAttribute("data-visible", "false");
    expect(pythonGlyph).toHaveAttribute("data-visible", "false");
    expect(root.querySelector("[data-activity-ring-spinner]")).toBe(spinnerSvg);
  });

  it("omits title, role, and aria-label when decorative so parent button tooltips are not shadowed", () => {
    renderRing({ activity: "shell", decorative: true, size: "compact" });

    const root = screen.getByTestId("activity-ring");
    expect(root).toHaveAttribute("aria-hidden", "true");
    expect(root).not.toHaveAttribute("title");
    expect(root).not.toHaveAttribute("role");
    expect(root).not.toHaveAttribute("aria-label");
  });

  it("renders localized zh-CN copy without developer jargon", async () => {
    await setLanguage("zh-CN");
    const { rerenderRing } = renderRing({ activity: "thinking" });
    const root = screen.getByTestId("activity-ring");

    expect(root).toHaveAttribute(
      "aria-label",
      "\u6b63\u5728\u601d\u8003\u2026",
    );

    rerenderRing({ activity: "shell" });
    expect(root).toHaveAttribute(
      "aria-label",
      "\u6b63\u5728\u8fd0\u884c\u547d\u4ee4",
    );
    expect(root.getAttribute("aria-label")?.toLowerCase()).not.toContain(
      "bash",
    );

    rerenderRing({ activity: "python" });
    expect(root).toHaveAttribute(
      "aria-label",
      "\u6b63\u5728\u8fd0\u884c Python \u811a\u672c",
    );
  });

  it("applies reduced-motion, uninterrupted spin, and dark/light Python Tailwind classes", () => {
    renderRing({ activity: "python", size: "sidebar" });

    const root = screen.getByTestId("activity-ring");
    const spinnerSvg = root.querySelector("[data-activity-ring-spinner]");
    const pythonGlyph = root.querySelector(
      '[data-activity-ring-glyph="python"]',
    );
    const pythonPaths = pythonGlyph?.querySelectorAll("path") ?? [];

    expect(spinnerSvg?.getAttribute("class")).toContain(
      "motion-safe:animate-[spin_0.96s_linear_infinite]",
    );
    expect(spinnerSvg?.getAttribute("class")).toContain(
      "motion-reduce:animate-none",
    );
    expect(pythonGlyph?.getAttribute("class")).toContain(
      "motion-reduce:blur-none",
    );
    expect(pythonGlyph?.getAttribute("class")).toContain(
      "motion-reduce:transition-opacity",
    );
    expect(pythonPaths).toHaveLength(2);
    expect(pythonPaths[0]?.getAttribute("class")).toContain("fill-[#3b82c4]");
    expect(pythonPaths[0]?.getAttribute("class")).toContain(
      "dark:fill-[#4b8bbe]",
    );
    expect(pythonPaths[1]?.getAttribute("class")).toContain("fill-[#e5a910]");
    expect(pythonPaths[1]?.getAttribute("class")).toContain(
      "dark:fill-[#ffd43b]",
    );
  });
});

describe("AgentStreamingStatusDock activity ring integration", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("replaces the leading status icon with the dock activity ring during shell and python commands without duplicate icons", () => {
    const thinkingRecords = [
      makeDockRecord(
        "1",
        { status: "thinking", type: "status.changed" },
        "2026-12-20T15:20:00.000Z",
      ),
    ];
    const shellRecords = [
      makeDockRecord(
        "1",
        {
          activity_id: "act-shell-1",
          content: [
            {
              content: "pnpm test --filter @linger/web",
              format: "code",
              label: "Command",
            },
          ],
          kind: "command",
          title: "run_command",
          type: "activity.started",
        },
        "2026-12-20T15:20:02.000Z",
      ),
    ];
    const pythonRecords = [
      ...shellRecords,
      makeDockRecord(
        "2",
        {
          activity_id: "act-shell-1",
          outcome: "succeeded",
          type: "activity.finished",
        },
        "2026-12-20T15:20:04.000Z",
      ),
      makeDockRecord(
        "3",
        {
          activity_id: "act-py-1",
          content: [
            {
              content: "python3 scripts/analyze.py",
              format: "code",
              label: "Command",
            },
          ],
          kind: "command",
          title: "Bash",
          type: "activity.started",
        },
        "2026-12-20T15:20:05.000Z",
      ),
    ];

    const runStatus = makeDockRunStatus();
    const { rerender } = render(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={Date.parse("2026-12-20T15:20:10.000Z")}
            runStatuses={[runStatus]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": thinkingRecords,
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );

    const dockEl = screen.getByTestId("agent-streaming-status-dock");
    const dock = within(dockEl);

    // Generic thinking preserves the single Activity Sidebar leading icon (zero duplicates).
    expect(dock.queryByTestId("dock-activity-ring")).toBeNull();
    expect(dockEl.querySelectorAll("[data-dock-live-icon]")).toHaveLength(1);

    rerender(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={Date.parse("2026-12-20T15:20:12.000Z")}
            runStatuses={[runStatus]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": shellRecords,
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );
    const shellRing = dock.getByTestId("dock-activity-ring");
    const spinnerNode = shellRing.querySelector("[data-activity-ring-spinner]");
    expect(shellRing).toHaveAttribute("data-activity-ring-state", "shell");
    expect(shellRing).not.toHaveAttribute("title");
    expect(spinnerNode).not.toBeNull();
    expect(dockEl.querySelector("[data-dock-live-icon]")).toBeNull();
    expect(dock.getByRole("status").querySelector("svg")).toBeNull();

    rerender(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={Date.parse("2026-12-20T15:20:14.000Z")}
            runStatuses={[runStatus]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": pythonRecords,
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );
    const pythonRing = dock.getByTestId("dock-activity-ring");
    expect(pythonRing).toHaveAttribute("data-activity-ring-state", "python");
    expect(pythonRing).not.toHaveAttribute("title");
    // Uninterrupted spin phase across shell -> python transition in the dock.
    expect(pythonRing.querySelector("[data-activity-ring-spinner]")).toBe(
      spinnerNode,
    );
    expect(dockEl.querySelector("[data-dock-live-icon]")).toBeNull();
    expect(dock.getByRole("status").querySelector("svg")).toBeNull();
  });

  it("keeps Alert02Icon visible when waiting_background enters stale warning", () => {
    const waitingAt = "2026-12-20T15:20:00.000Z";
    const staleNowMs = Date.parse("2026-12-20T15:28:00.000Z");
    const records = [
      makeDockRecord(
        "1",
        {
          activity_id: "act-stale-cmd",
          content: [{ content: "git fetch origin", format: "code" }],
          kind: "command",
          title: "run_command",
          type: "activity.started",
        },
        "2026-12-20T15:19:41.000Z",
      ),
      makeDockRecord(
        "2",
        { status: "waiting_background", type: "status.changed" },
        waitingAt,
      ),
    ];

    render(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={staleNowMs}
            runStatuses={[makeDockRunStatus()]}
            runtimePresentationEventsByRunStatusId={{
              "run-status-1": records,
            }}
            waitingBackgroundStaleThresholdMs={5 * 60 * 1_000}
          />
        </MemoryRouter>
      </StrictMode>,
    );

    const dockEl = screen.getByTestId("agent-streaming-status-dock");
    const dock = within(dockEl);

    expect(dock.queryByTestId("dock-activity-ring")).toBeNull();
    const staleIcon = dockEl.querySelector(
      '[data-dock-live-icon="stale-warning"]',
    );
    expect(staleIcon).not.toBeNull();
    expect(staleIcon?.querySelector("svg")).not.toBeNull();
  });
});
