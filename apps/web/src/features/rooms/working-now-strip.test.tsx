import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import {
  OPEN_ACTION_CENTER_EVENT,
  type OpenActionCenterEventDetail,
} from "./action-center/action-center-events";
import { WorkingNowStrip } from "./working-now-strip";

describe("WorkingNowStrip", () => {
  it("renders nothing when idle with no transient notices", () => {
    const { container } = render(
      <MemoryRouter>
        <WorkingNowStrip onNavigate={vi.fn()} tenantId="tenant-a" />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("renders an amber 1-line trigger even when 0 tasks are running and opens the needs-you tab", () => {
    const onOpenActionCenter = vi.fn();
    const onNavigate = vi.fn();

    render(
      <MemoryRouter>
        <WorkingNowStrip
          needsYouCount={2}
          onNavigate={onNavigate}
          onOpenActionCenter={onOpenActionCenter}
          runningCount={0}
          tenantId="tenant-a"
        />
      </MemoryRouter>,
    );

    const trigger = screen.getByTestId("live-pulse-trigger");
    expect(trigger).toHaveAttribute("data-tone", "needs-you");
    expect(trigger).toHaveTextContent("2 items need you");
    expect(trigger).not.toHaveTextContent("running");
    expect(trigger).not.toHaveAttribute("aria-expanded");

    fireEvent.click(trigger);
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(onOpenActionCenter).toHaveBeenCalledWith("needs-you");
    expect(screen.queryByTestId("live-task-pulse-panel")).toBeNull();
  });

  it("appends the running count when both needs-you and running work exist", () => {
    const onOpenActionCenter = vi.fn();

    render(
      <MemoryRouter>
        <WorkingNowStrip
          needsYouCount={1}
          onNavigate={vi.fn()}
          onOpenActionCenter={onOpenActionCenter}
          runningCount={3}
          tenantId="tenant-a"
        />
      </MemoryRouter>,
    );

    const trigger = screen.getByTestId("live-pulse-trigger");
    expect(trigger).toHaveAttribute("data-tone", "needs-you");
    expect(trigger).toHaveTextContent("1 item needs you · 3 running");

    fireEvent.click(trigger);
    expect(onOpenActionCenter).toHaveBeenCalledWith("needs-you");
  });

  it("renders a calm pulsing 1-line trigger when only running work exists and opens the running tab", () => {
    const onOpenActionCenter = vi.fn();

    render(
      <MemoryRouter>
        <WorkingNowStrip
          needsYouCount={0}
          onNavigate={vi.fn()}
          onOpenActionCenter={onOpenActionCenter}
          runningCount={2}
          tenantId="tenant-a"
        />
      </MemoryRouter>,
    );

    const trigger = screen.getByTestId("live-pulse-trigger");
    expect(trigger).toHaveAttribute("data-tone", "running");
    expect(trigger).toHaveTextContent("2 running");

    fireEvent.click(trigger);
    expect(onOpenActionCenter).toHaveBeenCalledWith("running");
  });

  it("dispatches the linger:open-action-center custom event when onOpenActionCenter is omitted", () => {
    const received: Array<OpenActionCenterEventDetail | undefined> = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<OpenActionCenterEventDetail>).detail);
    };
    window.addEventListener(OPEN_ACTION_CENTER_EVENT, listener);
    try {
      render(
        <MemoryRouter>
          <WorkingNowStrip
            needsYouCount={0}
            onNavigate={vi.fn()}
            runningCount={1}
            tenantId="tenant-a"
          />
        </MemoryRouter>,
      );

      fireEvent.click(screen.getByTestId("live-pulse-trigger"));
      expect(received).toEqual([{ tab: "running" }]);
    } finally {
      window.removeEventListener(OPEN_ACTION_CENTER_EVENT, listener);
    }
  });

  it("shares one single-line dismissible transient slot across completed tasks and finished replies without stacking", () => {
    const onDismissCompleted = vi.fn();
    const onDismissFinished = vi.fn();

    const { rerender } = render(
      <MemoryRouter>
        <WorkingNowStrip
          finished={[
            {
              messageId: "msg-1",
              name: "Codex",
              reply: "The brief is shipped.",
              roomId: "room-codex",
            },
          ]}
          onDismissCompleted={onDismissCompleted}
          onDismissFinished={onDismissFinished}
          onNavigate={vi.fn()}
          recentlyCompleted={[
            {
              completedAt: 1_000,
              originRoomId: "room-1",
              taskId: "task-1",
              title: "Audit sidebar",
              workItemId: "task-1",
            },
            {
              completedAt: 2_000,
              originRoomId: "room-2",
              taskId: "task-2",
              title: "Verify bundle",
              workItemId: "task-2",
            },
          ]}
          tenantId="tenant-a"
        />
      </MemoryRouter>,
    );

    const notices = screen.getAllByTestId("working-transient-notice");
    expect(notices).toHaveLength(1);
    const notice = notices[0]!;
    expect(notice).toHaveTextContent("Just completed · Verify bundle");
    expect(notice).toHaveTextContent("+2");
    expect(
      within(notice).getByRole("link", {
        name: "Just completed: Verify bundle",
      }),
    ).toHaveAttribute("href", "/t/tenant-a/rooms/room-2/chat");

    fireEvent.click(
      within(notice).getByRole("button", {
        name: "Dismiss completed notice for Verify bundle",
      }),
    );
    expect(onDismissCompleted).toHaveBeenCalledWith("task-2");

    // Once completed tasks clear, the same single-line slot surfaces the finished reply.
    rerender(
      <MemoryRouter>
        <WorkingNowStrip
          finished={[
            {
              messageId: "msg-1",
              name: "Codex",
              reply: "The brief is shipped.",
              roomId: "room-codex",
            },
          ]}
          onDismissCompleted={onDismissCompleted}
          onDismissFinished={onDismissFinished}
          onNavigate={vi.fn()}
          recentlyCompleted={[]}
          tenantId="tenant-a"
        />
      </MemoryRouter>,
    );

    const replyNotice = screen.getByTestId("working-transient-notice");
    expect(
      within(replyNotice).getByRole("link", {
        name: "Codex, The brief is shipped.",
      }),
    ).toHaveAttribute("href", "/t/tenant-a/rooms/room-codex/chat");
    fireEvent.click(
      within(replyNotice).getByRole("button", {
        name: "Dismiss reply notice for Codex",
      }),
    );
    expect(onDismissFinished).toHaveBeenCalledWith("room-codex");
  });
});
