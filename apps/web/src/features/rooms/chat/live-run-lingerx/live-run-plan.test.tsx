import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LiveRunDetailsPanel } from "../live-run-capsule";

afterEach(() => vi.restoreAllMocks());

function renderPlan() {
  const { client } = createTestTeamHubRuntime();
  const queryClient = new QueryClient();
  // Simulate five visible rows with a nonzero viewport origin.
  vi.spyOn(HTMLOListElement.prototype, "clientHeight", "get").mockReturnValue(
    100,
  );
  vi.spyOn(
    HTMLOListElement.prototype,
    "scrollHeight",
    "get",
  ).mockImplementation(function (this: HTMLOListElement) {
    return this.children.length * 20;
  });
  vi.spyOn(HTMLOListElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 40, 200, 100),
  );
  vi.spyOn(HTMLLIElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLLIElement) {
      const list = this.parentElement!;
      const index = Array.from(list.children).indexOf(this);
      return new DOMRect(0, 40 + index * 20 - list.scrollTop, 200, 20);
    },
  );

  function panel(
    current: number,
    {
      count = 30,
      roomId = "room",
      id = "run",
      suffix = "",
      second = 0,
      status = "active",
      stopped = false,
    }: {
      count?: number;
      roomId?: string;
      id?: string;
      suffix?: string;
      second?: number;
      status?: TeamHubRunStatus["status"];
      stopped?: boolean;
    } = {},
  ) {
    const run: TeamHubRunStatus = {
      agent: { display_name: "Atlas", id: "atlas", kind: "agent" },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:01Z",
      id,
      run_id: id,
      room_id: roomId,
      revision: 1,
      replied: false,
      status,
    };
    const records: TeamHubRuntimePresentationEventRecord[] = [
      {
        event_ordinal: "1",
        segment_id: id,
        event: {
          type: "plan.updated",
          steps: Array.from({ length: count }, (_, index) => ({
            content: `Step ${index + 1}${suffix}`,
            status:
              index + 1 === current || index + 1 === second
                ? "in_progress"
                : index + 1 < current
                  ? "completed"
                  : "pending",
          })),
        },
      },
    ];
    if (stopped)
      records.push({
        event_ordinal: "2",
        segment_id: id,
        event: { type: "status.changed", status: "stopped", outcome: "failed" },
      });
    return (
      <QueryClientProvider client={queryClient}>
        <LiveRunDetailsPanel
          client={client}
          run={run}
          tenantId="tenant"
          roomId={roomId}
          streamedEvents={records}
          onSendSteer={vi.fn()}
        />
      </QueryClientProvider>
    );
  }

  const { rerender } = render(panel(22));
  return (...args: Parameters<typeof panel>) => rerender(panel(...args));
}

const plan = () => screen.getByRole("list", { name: "Run plan" });
const back = () =>
  screen.queryByRole("button", { name: "Back to current step" });

describe("live run plan navigation", () => {
  it("reveals only the nearest edge, keeps visible steps still and ignores text updates", () => {
    const update = renderPlan();
    const list = plan();
    expect(list.scrollTop).toBe(340);
    fireEvent.scroll(list);
    expect(back()).toBeNull();
    expect(list.children[21]).toHaveAttribute("aria-current", "step");
    update(20);
    expect(list.scrollTop).toBe(340);
    const measure = vi.spyOn(list, "getBoundingClientRect").mockClear();
    update(20, { suffix: " growing" });
    expect(measure).not.toHaveBeenCalled();
    update(3);
    expect(list.scrollTop).toBe(40);
    update(29);
    expect(list.scrollTop).toBe(480);
  });

  it.each(["wheel", "touch", "scrollbar", "keyboard", "selection"])(
    "holds the review position after %s until explicit return",
    (action) => {
      const update = renderPlan();
      const list = plan();
      list.focus();
      if (action === "wheel") fireEvent.wheel(list, { deltaY: -10 });
      if (action === "touch") fireEvent.touchStart(list);
      if (action === "keyboard") fireEvent.keyDown(list, { key: "PageUp" });
      if (action === "selection") {
        document.getSelection()!.selectAllChildren(list.children[2]!);
        fireEvent(document, new Event("selectionchange"));
        document.getSelection()!.removeAllRanges();
      }
      list.scrollTop = 40;
      if (action === "scrollbar") fireEvent.scroll(list);
      update(26);
      expect(list.scrollTop).toBe(40);
      expect(list).toHaveFocus();
      const button = back()!;
      button.focus();
      fireEvent.click(button);
      expect(list.scrollTop).toBe(420);
      expect(list).toHaveFocus();
      expect(back()).toBeNull();
      update(27);
      expect(list.scrollTop).toBe(440);
    },
  );

  it("keeps review paused across a temporary reduction to a short plan", () => {
    const update = renderPlan();
    fireEvent.wheel(plan(), { deltaY: -40 });
    update(2, { count: 3 });
    expect(back()).toBeNull();
    plan().scrollTop = 0;
    update(26);
    expect(plan().scrollTop).toBe(0);
    expect(back()).toBeVisible();
  });

  it.each(["cleared", "finished", "inactive"])(
    "starts following a new plan after the same run is %s",
    (previous) => {
      const update = renderPlan();
      fireEvent.wheel(plan(), { deltaY: -100 });
      plan().scrollTop = 40;
      if (previous === "cleared") update(0, { count: 0 });
      if (previous === "finished") update(31);
      if (previous === "inactive") update(22, { status: "aborted" });
      expect(back()).toBeNull();
      update(31, { count: 31 });
      expect(plan().scrollTop).toBe(520);
      expect(back()).toBeNull();
    },
  );

  it("retains review over a pending gap or multiple in-progress steps", () => {
    const update = renderPlan();
    fireEvent.wheel(plan(), { deltaY: -100 });
    plan().scrollTop = 40;
    update(0);
    update(20, { second: 22 });
    update(26);
    expect(plan().scrollTop).toBe(40);
    expect(back()).toBeVisible();
  });

  it("does not pause on a resize clamp before the observer runs", () => {
    const update = renderPlan();
    update(30);
    const list = plan();
    expect(list.scrollTop).toBe(500);
    vi.spyOn(list, "scrollHeight", "get").mockReturnValue(400);
    list.scrollTop = 300;
    fireEvent.scroll(list);
    expect(back()).toBeNull();
    update(3);
    expect(list.scrollTop).toBe(40);
  });

  it("reveals a reflowed step only on resize and only when following", () => {
    let resize = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class extends ResizeObserver {
        constructor(private readonly callback: ResizeObserverCallback) {
          super(callback);
        }
        override observe(target: Element) {
          if (target instanceof HTMLOListElement)
            resize = () => this.callback([], this);
        }
      },
    );
    const update = renderPlan();
    const list = plan();
    const width = vi.spyOn(list, "clientWidth", "get").mockReturnValue(200);
    act(resize);
    vi.spyOn(list.children[21]!, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 200, 160, 20),
    );
    update(22, { suffix: " growing" });
    act(resize);
    expect(list.scrollTop).toBe(340);
    width.mockReturnValue(160);
    act(resize);
    expect(list.scrollTop).toBe(420);
    fireEvent.wheel(list, { deltaY: -100 });
    list.scrollTop = 40;
    width.mockReturnValue(120);
    act(resize);
    expect(list.scrollTop).toBe(40);
  });

  it.each(["PageUp", "Home", "Shift+Space"])(
    "handles %s without starting a native animation that can undo return",
    (key) => {
      renderPlan();
      const list = plan();
      list.focus();
      const space = key === "Shift+Space";
      expect(
        fireEvent.keyDown(list, { key: space ? " " : key, shiftKey: space }),
      ).toBe(false);
      expect(list.scrollTop).toBeLessThan(340);
      fireEvent.click(back()!);
      expect(list.scrollTop).toBe(340);
      fireEvent.wheel(list, { deltaY: -1 });
      expect(back()).toBeVisible();
    },
  );

  it("leaves modified keyboard shortcuts to the platform", () => {
    renderPlan();
    const list = plan();
    list.focus();
    for (const key of [
      { key: " ", ctrlKey: true },
      { key: "ArrowUp", metaKey: true },
      { key: "Home", altKey: true },
    ]) {
      expect(fireEvent.keyDown(list, key)).toBe(true);
      expect(back()).toBeNull();
    }
    expect(list.scrollTop).toBe(340);
  });

  it("keeps keyboard navigation working while review is already paused", () => {
    renderPlan();
    const list = plan();
    list.focus();
    for (const [key, top] of [
      ["Home", 0],
      ["ArrowDown", 40],
      ["PageDown", 127.5],
      ["ArrowUp", 87.5],
      ["End", 500],
    ] as const) {
      fireEvent.keyDown(list, { key });
      expect(list.scrollTop).toBe(top);
      expect(list).toHaveFocus();
      expect(back()).toBeVisible();
    }
  });

  it("allows progress and return controls to wrap in narrow panels", () => {
    renderPlan();
    fireEvent.wheel(plan(), { deltaY: -1 });
    expect(back()!.parentElement).toHaveClass("flex-wrap");
  });

  it("resets on a new room or run and leaves short and missing plans alone", () => {
    const update = renderPlan();
    fireEvent.touchStart(plan());
    update(22, { roomId: "other" });
    expect(back()).toBeNull();
    expect(plan().scrollTop).toBe(340);
    fireEvent.touchStart(plan());
    update(22, { roomId: "other", id: "next" });
    expect(back()).toBeNull();
    expect(plan().scrollTop).toBe(340);
    update(2, { count: 3 });
    expect(plan()).not.toHaveAttribute("tabindex");
    fireEvent.wheel(plan(), { deltaY: 1 });
    expect(back()).toBeNull();
    update(0, { count: 0 });
    expect(screen.queryByRole("list", { name: "Run plan" })).toBeNull();
  });

  it("does not pick a pending, ambiguous or stale step after termination", () => {
    const update = renderPlan();
    const list = plan();
    update(0);
    update(1, { second: 30 });
    update(31);
    update(30, { stopped: true });
    update(29, { status: "aborted" });
    expect(list.scrollTop).toBe(340);
    expect(list.querySelector("[aria-current]")).toBeNull();
    expect(back()).toBeNull();
  });

  it("renders expanded LiveRunPlan safely when plan.updated carries object explanation and step content (#3813 P1-6)", () => {
    const { client } = createTestTeamHubRuntime();
    const queryClient = new QueryClient();
    const run: TeamHubRunStatus = {
      agent: { display_name: "Atlas", id: "atlas", kind: "agent" },
      created_at: "2026-01-01T00:00:00Z",
      id: "run-malformed-plan",
      replied: false,
      revision: 1,
      room_id: "room-qa",
      run_id: "run-malformed-plan",
      status: "active",
      updated_at: "2026-01-01T00:00:01Z",
    };
    const malformedRecords = [
      {
        event: {
          explanation: { bad: 2 },
          steps: [{ content: { bad: 1 }, status: "in_progress" }],
          type: "plan.updated",
        },
        event_ordinal: "1",
        segment_id: "run-malformed-plan",
      },
    ] as unknown as TeamHubRuntimePresentationEventRecord[];

    render(
      <QueryClientProvider client={queryClient}>
        <LiveRunDetailsPanel
          client={client}
          onSendSteer={vi.fn()}
          roomId="room-qa"
          run={run}
          streamedEvents={malformedRecords}
          tenantId="ten_qa"
        />
      </QueryClientProvider>,
    );

    const list = screen.getByRole("list", { name: "Run plan" });
    expect(list).toBeVisible();
    expect(list.children).toHaveLength(1);
    expect(document.body.textContent).not.toContain("[object Object]");
  });
});
