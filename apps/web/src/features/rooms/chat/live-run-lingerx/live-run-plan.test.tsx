import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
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
});
