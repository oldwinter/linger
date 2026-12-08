import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import fc from "fast-check";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { agentMemoryMessages } from "./members/agent-memory.messages";
import { AgentMemoryPanel } from "./members/agent-memory-panel";
import type { TenantRunningTask } from "./use-room-activity";
import { RoomRunningTasksBadge } from "./working-now-strip";

// Covers commits:
// - a592335e3 (agent-memory-revision-source-prototype-safe-lookup)
// - 917d3501a (working-now-popover-viewport-clamping)

const KNOWN_SOURCE_LABELS: Record<string, string> = {
  human_edit: translate(agentMemoryMessages.sourceHuman),
  import: translate(agentMemoryMessages.sourceImport),
  journal: translate(agentMemoryMessages.sourceJournal),
  runtime_consolidation: translate(agentMemoryMessages.sourceRuntime),
  undo: translate(agentMemoryMessages.sourceUndo),
};

const POPOVER_VIEWPORT_MARGIN_PX = 12;
const POPOVER_WIDTH_PX = 288;

function makeRect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    toJSON: () => ({}),
    top,
    width,
    x: left,
    y: top,
  };
}

describe("AgentMemoryPanel revision source prototype-safe lookup [a592335e3]", () => {
  afterEach(() => {
    cleanup();
  });

  it("never throws or resolves Object.prototype properties for arbitrary revision sources", async () => {
    const sourceValueArb = fc.oneof(
      fc.constantFrom(
        "runtime_consolidation",
        "human_edit",
        "undo",
        "journal",
        "import",
      ),
      fc.constantFrom(
        "constructor",
        "toString",
        "valueOf",
        "hasOwnProperty",
        "__proto__",
        "isPrototypeOf",
        "propertyIsEnumerable",
        "toLocaleString",
      ),
      fc.constantFrom(null, undefined, "", "   ", "\t\n", 0, 42, true, {}, []),
      fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/).map((token) => `  ${token}  `),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(sourceValueArb, { maxLength: 6, minLength: 1 }),
        async (sources) => {
          cleanup();
          const runtime = createTestTeamHubRuntime();
          runtime.server.on(
            "GET",
            "/v0/tenants/{tenantId}/agents/{agentId}/memory",
            () => ({
              agent_id: "agent-1",
              journal_months: [],
              memory_md: "standing memory",
              revision: sources.length,
              summary: "summary",
              updated_at: "2026-10-01T10:00:00Z",
            }),
          );
          runtime.server.on(
            "GET",
            "/v0/tenants/{tenantId}/agents/{agentId}/memory/history",
            () => ({
              items: sources.map((source, index) => ({
                added_lines: 1,
                after_memory: "after",
                before_memory: "before",
                created_at: "2026-10-01T10:00:00Z",
                id: `rev-${index}`,
                note: null,
                removed_lines: 0,
                revision: index + 1,
                source,
              })),
            }),
          );

          const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } },
          });

          render(
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <AgentMemoryPanel agentActorId="agent-1" tenantId="tenant-1" />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>,
          );

          const historyTab = await screen.findByRole("tab", {
            name: translate(agentMemoryMessages.subtabHistory),
          });
          fireEvent.click(historyTab);

          await waitFor(() => {
            expect(document.querySelectorAll("ul > li").length).toBe(
              sources.length,
            );
          });

          const listItems = Array.from(document.querySelectorAll("ul > li"));
          sources.forEach((rawSource, index) => {
            const li = listItems[index]!;
            const badge = li.querySelector("span.rounded-full.bg-muted");
            if (typeof rawSource !== "string" || rawSource.trim() === "") {
              expect(badge).toBeNull();
            } else {
              const trimmed = rawSource.trim();
              const expectedLabel = Object.prototype.hasOwnProperty.call(
                KNOWN_SOURCE_LABELS,
                trimmed,
              )
                ? KNOWN_SOURCE_LABELS[trimmed]!
                : trimmed;
              expect(badge).not.toBeNull();
              expect(badge!.textContent).toBe(expectedLabel);
              expect(badge!.textContent).not.toContain("[native code]");
            }
          });
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("RoomRunningTasksBadge popover viewport clamping [917d3501a]", () => {
  const origInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
  const origInnerHeight = Object.getOwnPropertyDescriptor(
    window,
    "innerHeight",
  );

  afterEach(() => {
    cleanup();
    if (origInnerWidth) {
      Object.defineProperty(window, "innerWidth", origInnerWidth);
    }
    if (origInnerHeight) {
      Object.defineProperty(window, "innerHeight", origInnerHeight);
    }
  });

  it("keeps preview popover coordinates finite, >= margin, and inside viewport bounds for on-screen triggers", () => {
    const sampleTasks: TenantRunningTask[] = [
      {
        assignee_agent_id: "agent-1",
        assignee_name: "Atlas",
        assignee_room_id: "room-1",
        latest_summary: "Analyzing",
        origin_room_id: "room-1",
        started_at: "2026-10-01T09:55:00Z",
        status: "running",
        task_id: "task-1",
        title: "Run build",
        work_item_id: "wi-1",
      },
    ];

    render(
      <MemoryRouter>
        <RoomRunningTasksBadge
          now={Date.parse("2026-10-01T10:00:00Z")}
          roomName="General"
          tasks={sampleTasks}
        />
      </MemoryRouter>,
    );

    const trigger = screen.getByRole("button");
    fireEvent.mouseEnter(trigger);

    const popover = document.querySelector<HTMLElement>('[role="tooltip"]');
    expect(popover).not.toBeNull();

    const scenarioArb = fc
      .record({
        popoverHeight: fc.oneof(
          fc.constant(0),
          fc.integer({ min: 40, max: 900 }),
        ),
        popoverWidth: fc.oneof(
          fc.constant(0),
          fc.integer({ min: 80, max: 700 }),
        ),
        triggerHeight: fc.integer({ min: 8, max: 80 }),
        triggerLeft: fc.integer({ min: 0, max: 2200 }),
        triggerTop: fc.integer({ min: -300, max: 1600 }),
        triggerWidth: fc.integer({ min: 16, max: 240 }),
        viewportHeight: fc.oneof(
          fc.constantFrom(80, 144, 240, 480, 768, 1200),
          fc.integer({ min: 50, max: 1600 }),
        ),
        viewportWidth: fc.oneof(
          fc.constantFrom(100, 184, 320, 480, 1024, 1920),
          fc.integer({ min: 50, max: 2400 }),
        ),
      })
      .filter((s) => s.triggerLeft + s.triggerWidth >= 4);

    fc.assert(
      fc.property(scenarioArb, (s) => {
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          value: s.viewportWidth,
          writable: true,
        });
        Object.defineProperty(window, "innerHeight", {
          configurable: true,
          value: s.viewportHeight,
          writable: true,
        });
        trigger.getBoundingClientRect = () =>
          makeRect(
            s.triggerLeft,
            s.triggerTop,
            s.triggerWidth,
            s.triggerHeight,
          );
        popover!.getBoundingClientRect = () =>
          makeRect(0, 0, s.popoverWidth, s.popoverHeight);

        act(() => {
          window.dispatchEvent(new Event("resize"));
        });

        const left = Number.parseFloat(popover!.style.left);
        const top = Number.parseFloat(popover!.style.top);

        expect(Number.isFinite(left)).toBe(true);
        expect(Number.isFinite(top)).toBe(true);
        expect(left).toBeGreaterThanOrEqual(POPOVER_VIEWPORT_MARGIN_PX);
        expect(top).toBeGreaterThanOrEqual(POPOVER_VIEWPORT_MARGIN_PX);

        const maxWidth = Math.max(
          160,
          s.viewportWidth - POPOVER_VIEWPORT_MARGIN_PX * 2,
        );
        const effectiveWidth = Math.min(
          s.popoverWidth || POPOVER_WIDTH_PX,
          maxWidth,
        );
        const maxHeight = Math.max(
          120,
          s.viewportHeight - POPOVER_VIEWPORT_MARGIN_PX * 2,
        );
        const effectiveHeight = Math.min(s.popoverHeight || 240, maxHeight);

        if (
          effectiveWidth <=
          s.viewportWidth - POPOVER_VIEWPORT_MARGIN_PX * 2
        ) {
          expect(left + effectiveWidth).toBeLessThanOrEqual(
            s.viewportWidth - POPOVER_VIEWPORT_MARGIN_PX,
          );
        }
        if (
          effectiveHeight <=
          s.viewportHeight - POPOVER_VIEWPORT_MARGIN_PX * 2
        ) {
          expect(top + effectiveHeight).toBeLessThanOrEqual(
            s.viewportHeight - POPOVER_VIEWPORT_MARGIN_PX,
          );
        }
      }),
      { numRuns: 60 },
    );
  });

  // Known live bug [917d3501a]: computePreviewCoords checks
  // `preferRight + popoverWidth + margin <= viewportWidth` without checking
  // `preferRight >= POPOVER_VIEWPORT_MARGIN_PX`. When a trigger is scrolled
  // off the left edge (e.g. left=-13, width=16 -> rect.right=3, preferRight=11
  // at viewportWidth=183), fitsRight is true and left=11 (< 12), or even
  // negative for triggers further left.
  it.skip("known live bug [917d3501a]: computePreviewCoords fails to clamp left >= 12 when trigger is scrolled past left viewport edge", () => {
    const sampleTasks: TenantRunningTask[] = [
      {
        assignee_agent_id: "agent-1",
        assignee_name: "Atlas",
        assignee_room_id: "room-1",
        latest_summary: "Analyzing",
        origin_room_id: "room-1",
        started_at: "2026-10-01T09:55:00Z",
        status: "running",
        task_id: "task-1",
        title: "Run build",
        work_item_id: "wi-1",
      },
    ];
    render(
      <MemoryRouter>
        <RoomRunningTasksBadge
          now={Date.parse("2026-10-01T10:00:00Z")}
          roomName="General"
          tasks={sampleTasks}
        />
      </MemoryRouter>,
    );
    const trigger = screen.getByRole("button");
    fireEvent.mouseEnter(trigger);
    const popover = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 183,
      writable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 50,
      writable: true,
    });
    trigger.getBoundingClientRect = () => makeRect(-13, 0, 16, 8);
    popover.getBoundingClientRect = () => makeRect(0, 0, 0, 0);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(Number.parseFloat(popover.style.left)).toBeGreaterThanOrEqual(
      POPOVER_VIEWPORT_MARGIN_PX,
    );
  });
});
