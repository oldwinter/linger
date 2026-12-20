import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";
import {
  QUIET_ROOM_MS,
  useRoomTimelineScroll,
} from "./use-room-timeline-scroll";

function Timeline({
  visible,
  scope,
  firstMessageId = "first",
  leadingMessageId = null,
  linkedJumpNonce = null,
  linkedMessageId = null,
  messageCount = 10,
  pendingMessageCount = 0,
  progressVersion = "",
  messageIds = [],
  smoothAutoFollow = false,
}: {
  visible: boolean;
  scope?: { accountId: string; tenantId: string; roomId: string };
  firstMessageId?: string;
  leadingMessageId?: string | null;
  linkedJumpNonce?: number | null;
  linkedMessageId?: string | null;
  messageCount?: number;
  pendingMessageCount?: number;
  progressVersion?: string;
  messageIds?: string[];
  smoothAutoFollow?: boolean;
}) {
  const scroll = useRoomTimelineScroll({
    firstMessageId,
    leadingMessageId,
    linkedJumpNonce,
    linkedMessageId,
    linkedMessageReady:
      linkedMessageId !== null && messageIds.includes(linkedMessageId),
    messageCount,
    pendingMessageCount,
    progressVersion,
    scope,
    smoothAutoFollow,
  });
  return visible ? (
    <>
      <button onClick={scroll.prepareForOlderMessages}>Load older</button>
      <button
        onClick={() => {
          scroll.pinToLatest();
          if (scroll.timelineElement) {
            scroll.timelineElement.scrollTop =
              scroll.timelineElement.scrollHeight;
          }
        }}
      >
        Latest
      </button>
      {scroll.awayFromLatest ? (
        <button onClick={scroll.scrollToLatest}>Jump to latest</button>
      ) : null}
      <div
        aria-label="Room timeline"
        ref={scroll.timelineRef}
        onScroll={(event) => scroll.recordTimelineScroll(event.currentTarget)}
      >
        {messageIds.map((id) => (
          <div data-message-id={id} key={id}>
            {id}
          </div>
        ))}
      </div>
    </>
  ) : (
    <section>Voice focus</section>
  );
}

afterEach(() => vi.restoreAllMocks());

describe("a question that leads the room", () => {
  it("stays on the question while later messages arrive, then follows once it is answered", () => {
    const position = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        this.parentElement!.scrollTop = 400;
      });
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const props = {
      visible: true,
      leadingMessageId: "asked",
      messageIds: ["asked", "later"],
    };
    const view = render(<Timeline {...props} />);
    expect(position).toHaveBeenCalledWith({
      block: "center",
      inline: "nearest",
    });
    const timeline = screen.getByLabelText("Room timeline");
    expect(timeline.scrollTop).toBe(400);
    view.rerender(<Timeline {...props} messageCount={11} />);
    expect(timeline.scrollTop).toBe(400);
    view.rerender(<Timeline {...props} leadingMessageId={null} />);
    expect(timeline.scrollTop).toBe(1000);
  });
});

describe("Message deep-link positioning", () => {
  function setup() {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    return vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        this.parentElement!.scrollTop = 400;
      });
  }

  it.each([
    ["new messages", { messageCount: 11 }],
    ["pending messages", { pendingMessageCount: 1 }],
    ["streaming progress", { progressVersion: "tool-update" }],
  ])("preserves manual reading after %s", (_, update) => {
    const position = setup();
    const props = {
      visible: true,
      linkedMessageId: "target",
      messageIds: ["target"],
    };
    const view = render(<Timeline {...props} />);
    expect(position).toHaveBeenCalledTimes(1);
    expect(position).toHaveBeenCalledWith({
      block: "center",
      inline: "nearest",
    });
    const timeline = screen.getByLabelText("Room timeline");
    timeline.scrollTop = 150;
    fireEvent.scroll(timeline);
    view.rerender(<Timeline {...props} {...update} />);
    expect(position).toHaveBeenCalledTimes(1);
    expect(timeline.scrollTop).toBe(150);
  });

  it("waits for an asynchronously loaded target before marking it positioned", () => {
    const position = setup();
    const view = render(<Timeline visible linkedMessageId="target" />);
    expect(position).not.toHaveBeenCalled();
    view.rerender(
      <Timeline visible linkedMessageId="target" messageIds={["target"]} />,
    );
    expect(position).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Room timeline").scrollTop).toBe(400);
    const timeline = screen.getByLabelText("Room timeline");
    timeline.scrollTop = 150;
    fireEvent.scroll(timeline);
    view.rerender(
      <Timeline
        visible
        linkedMessageId="target"
        progressVersion="next-tool"
        messageIds={["target"]}
      />,
    );
    expect(position).toHaveBeenCalledTimes(1);
    expect(timeline.scrollTop).toBe(150);
  });

  it("positions again when the Room or target changes, including returning to a previous link", () => {
    const position = setup();
    const scope = { accountId: "reader", tenantId: "space", roomId: "linked" };
    const props = { visible: true, scope, messageIds: ["one", "two"] };
    const view = render(<Timeline {...props} linkedMessageId="one" />);
    expect(position).toHaveBeenCalledTimes(1);
    view.rerender(<Timeline {...props} linkedMessageId="two" />);
    expect(position).toHaveBeenCalledTimes(2);
    view.rerender(
      <Timeline
        {...props}
        scope={{ ...scope, roomId: "other" }}
        linkedMessageId="two"
      />,
    );
    expect(position).toHaveBeenCalledTimes(3);
    view.rerender(<Timeline {...props} linkedMessageId="one" />);
    expect(position).toHaveBeenCalledTimes(4);
    view.rerender(<Timeline {...props} />);
    view.rerender(<Timeline {...props} linkedMessageId="one" />);
    expect(position).toHaveBeenCalledTimes(5);
  });

  it("re-positions the same linked target when linkedJumpNonce increments after manual scroll", () => {
    const position = setup();
    const scope = { accountId: "reader", tenantId: "space", roomId: "linked" };
    const props = {
      visible: true,
      scope,
      linkedMessageId: "target",
      messageIds: ["target"],
    };
    const view = render(<Timeline {...props} linkedJumpNonce={1} />);
    expect(position).toHaveBeenCalledTimes(1);
    const timeline = screen.getByLabelText("Room timeline");
    expect(timeline.scrollTop).toBe(400);

    // User scrolls away manually.
    timeline.scrollTop = 120;
    fireEvent.scroll(timeline);
    expect(timeline.scrollTop).toBe(120);

    // Second click on the same source link bumps linkedJumpNonce -> re-scrolls to target.
    view.rerender(<Timeline {...props} linkedJumpNonce={2} />);
    expect(position).toHaveBeenCalledTimes(2);
    expect(timeline.scrollTop).toBe(400);

    // Unrelated progress update does not re-position.
    timeline.scrollTop = 180;
    fireEvent.scroll(timeline);
    view.rerender(
      <Timeline {...props} linkedJumpNonce={2} progressVersion="tool-2" />,
    );
    expect(position).toHaveBeenCalledTimes(2);
    expect(timeline.scrollTop).toBe(180);
  });

  it("allows returning to latest without a progress update repositioning the link", () => {
    const position = setup();
    const props = {
      visible: true,
      linkedMessageId: "target",
      messageIds: ["target"],
    };
    const view = render(<Timeline {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Latest" }));
    view.rerender(<Timeline {...props} progressVersion="next-tool" />);
    expect(position).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Room timeline").scrollTop).toBe(1000);
  });

  it("positions once after the timeline remounts without a navigation change", () => {
    const position = setup();
    const props = {
      visible: true,
      linkedMessageId: "target",
      messageIds: ["target"],
    };
    const view = render(<Timeline {...props} />);
    expect(position).toHaveBeenCalledTimes(1);
    view.rerender(<Timeline {...props} visible={false} />);
    view.rerender(<Timeline {...props} />);
    expect(position).toHaveBeenCalledTimes(2);
    view.rerender(<Timeline {...props} messageCount={11} />);
    expect(position).toHaveBeenCalledTimes(2);
  });

  it("preserves the prepend anchor after the linked target has been positioned", () => {
    const position = setup();
    let height = 1000;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      () => height,
    );
    const props = {
      visible: true,
      linkedMessageId: "target",
      messageIds: ["target"],
    };
    const view = render(<Timeline {...props} />);
    const timeline = screen.getByLabelText("Room timeline");
    timeline.scrollTop = 100;
    fireEvent.scroll(timeline);
    fireEvent.click(screen.getByRole("button", { name: "Load older" }));
    height = 1500;
    view.rerender(
      <Timeline {...props} firstMessageId="older" messageCount={20} />,
    );
    expect(timeline.scrollTop).toBe(600);
    view.rerender(
      <Timeline {...props} firstMessageId="older" messageCount={21} />,
    );
    expect(timeline.scrollTop).toBe(600);
    expect(position).toHaveBeenCalledTimes(1);
  });

  it("keeps ordinary bottom following and stops following when the reader scrolls away", () => {
    setup();
    let height = 1000;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      () => height,
    );
    const view = render(<Timeline visible />);
    const timeline = screen.getByLabelText("Room timeline");
    height = 1200;
    view.rerender(<Timeline visible messageCount={11} />);
    expect(timeline.scrollTop).toBe(1200);
    timeline.scrollTop = 150;
    fireEvent.scroll(timeline);
    height = 1400;
    view.rerender(<Timeline visible messageCount={12} />);
    expect(timeline.scrollTop).toBe(150);
  });
});

describe("Jump to latest", () => {
  it("appears away from the newest Message and returns the reader to following", () => {
    let height = 1000;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      () => height,
    );
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const view = render(<Timeline visible />);
    const timeline = screen.getByLabelText("Room timeline");
    expect(screen.queryByText("Jump to latest")).toBeNull();

    timeline.scrollTop = 150;
    fireEvent.scroll(timeline);
    fireEvent.click(screen.getByText("Jump to latest"));
    fireEvent.scroll(timeline);

    expect(timeline.scrollTop).toBe(1000);
    expect(screen.queryByText("Jump to latest")).toBeNull();
    height = 1200;
    view.rerender(<Timeline visible messageCount={11} />);
    expect(timeline.scrollTop).toBe(1200);
  });
});

describe("Room timeline remount", () => {
  it("restores a Room's reading position on return and isolates other Rooms and Accounts", () => {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const scope = {
      accountId: "reader",
      tenantId: "space",
      roomId: "remember",
    };
    let view = render(<Timeline visible scope={scope} />);
    const timeline = screen.getByLabelText("Room timeline");
    timeline.scrollTop = 350;
    fireEvent.scroll(timeline);
    view.unmount();
    view = render(<Timeline visible scope={{ ...scope, roomId: "other" }} />);
    expect(screen.getByLabelText("Room timeline").scrollTop).toBe(1000);
    view.unmount();
    view = render(<Timeline visible scope={scope} />);
    expect(screen.getByLabelText("Room timeline").scrollTop).toBe(350);
    expect(
      screen.getByRole("button", { name: "Jump to latest" }),
    ).toBeVisible();
    view.unmount();
    view = render(
      <Timeline visible scope={{ ...scope, accountId: "other" }} />,
    );
    expect(screen.getByLabelText("Room timeline").scrollTop).toBe(1000);
    view.unmount();
    render(<Timeline visible scope={scope} firstMessageId="history-changed" />);
    expect(screen.getByLabelText("Room timeline").scrollTop).toBe(1000);
  });

  it("returns to the latest messages after voice focus even when the message count is unchanged", () => {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const view = render(<Timeline visible />);
    expect(screen.getByLabelText("Room timeline").scrollTop).toBe(1000);
    view.rerender(<Timeline visible={false} />);
    view.rerender(<Timeline visible />);
    expect(screen.getByLabelText("Room timeline").scrollTop).toBe(1000);
  });
});

describe("Room timeline lane resize", () => {
  // jsdom has no layout: the lane width, row offsets and ResizeObserver are
  // driven by hand, one call per reflow of the narrowing lane.
  function setupLayout() {
    let notify: ResizeObserverCallback = () => undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          notify = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const layout = { width: 900, height: 1000, rowTops: [0, 400, 800] };
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      () => layout.height,
    );
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(
      () => layout.width,
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const timeline = this.closest('[aria-label="Room timeline"]')!;
        const index = ["a", "b", "c"].indexOf(
          this.getAttribute("data-message-id") ?? "",
        );
        const top = index < 0 ? 0 : layout.rowTops[index]! - timeline.scrollTop;
        return { top, bottom: top + 300 } as DOMRect;
      },
    );
    const reflow = (width: number, rowTops: number[], height: number) => {
      Object.assign(layout, { width, rowTops, height });
      const timeline = screen.getByLabelText("Room timeline");
      notify(
        [{ target: timeline } as unknown as ResizeObserverEntry],
        {} as never,
      );
    };
    return { layout, reflow };
  }

  afterEach(() => vi.unstubAllGlobals());

  it("keeps the Message being read in place while the lane narrows", () => {
    const { reflow } = setupLayout();
    render(<Timeline visible messageIds={["a", "b", "c"]} />);
    const timeline = screen.getByLabelText("Room timeline");
    timeline.scrollTop = 450;
    fireEvent.scroll(timeline);
    // "b" starts 50px above the viewport; text above it rewraps taller.
    reflow(700, [0, 520, 980], 1200);
    expect(timeline.scrollTop).toBe(570);
    fireEvent.scroll(timeline);
    reflow(500, [0, 650, 1150], 1400);
    expect(timeline.scrollTop).toBe(700);
  });

  it("stays on the latest Message when its correction is reported after another reflow", () => {
    const { layout, reflow } = setupLayout();
    render(<Timeline visible messageIds={["a", "b", "c"]} />);
    const timeline = screen.getByLabelText("Room timeline");
    expect(timeline.scrollTop).toBe(1000);
    reflow(700, [0, 520, 980], 1200);
    expect(timeline.scrollTop).toBe(1200);
    // The text keeps rewrapping before the correction's scroll event is
    // handled, so the timeline no longer looks near its bottom.
    Object.assign(layout, { height: 1500 });
    fireEvent.scroll(timeline);
    reflow(500, [0, 650, 1150], 1500);
    expect(timeline.scrollTop).toBe(1500);
  });
});

describe("Unread divider visibility", () => {
  function rect(top: number, height: number) {
    return new DOMRect(0, top, 100, height);
  }

  function DividerTimeline({ messageCount = 3 }: { messageCount?: number }) {
    const scroll = useRoomTimelineScroll({
      firstMessageId: "first",
      linkedMessageId: null,
      messageCount,
      pendingMessageCount: 0,
    });
    return (
      <>
        <button onClick={scroll.jumpToUnreadDivider}>Jump to divider</button>
        <output data-testid="divider-visible">
          {String(scroll.unreadDividerVisible)}
        </output>
        <div
          aria-label="Room timeline"
          ref={scroll.timelineRef}
          onScroll={(event) => scroll.recordTimelineScroll(event.currentTarget)}
        >
          <div data-testid="unread-divider" ref={scroll.unreadDividerRef} />
        </div>
      </>
    );
  }

  it("follows whether the divider is inside the viewport", () => {
    const view = render(<DividerTimeline />);
    view.rerender(<DividerTimeline />);
    const timeline = screen.getByLabelText("Room timeline");
    const divider = screen.getByTestId("unread-divider");
    vi.spyOn(timeline, "getBoundingClientRect").mockReturnValue(rect(0, 200));
    const dividerRect = vi.spyOn(divider, "getBoundingClientRect");
    dividerRect.mockReturnValue(rect(300, 20));
    fireEvent.scroll(timeline);
    expect(screen.getByTestId("divider-visible")).toHaveTextContent("false");
    dividerRect.mockReturnValue(rect(40, 20));
    fireEvent.scroll(timeline);
    expect(screen.getByTestId("divider-visible")).toHaveTextContent("true");
  });

  it("returns to the divider at its center", () => {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(() => undefined);
    const view = render(<DividerTimeline />);
    view.rerender(<DividerTimeline />);
    const timeline = screen.getByLabelText("Room timeline");
    timeline.scrollTop = 100;
    expect(timeline.scrollHeight).toBe(1000);
    expect(timeline.clientHeight).toBe(200);
    expect(timeline.scrollTop).toBe(100);
    fireEvent.scroll(timeline);
    fireEvent.click(screen.getByRole("button", { name: "Jump to divider" }));
    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "center",
      inline: "nearest",
    });
  });

  it("does not jump back to the unread divider after the reader reaches latest", () => {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(() => undefined);
    const view = render(<DividerTimeline />);
    view.rerender(<DividerTimeline />);
    const timeline = screen.getByLabelText("Room timeline");
    timeline.scrollTop = 1000;
    fireEvent.scroll(timeline);

    fireEvent.click(screen.getByRole("button", { name: "Jump to divider" }));

    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("stops following once the open room has been quiet", async () => {
    vi.useFakeTimers();
    let height = 1000;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      () => height,
    );
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const view = render(<Timeline visible messageIds={["a"]} />);
    const timeline = screen.getByLabelText("Room timeline");
    expect(timeline.scrollTop).toBe(1000);
    await vi.advanceTimersByTimeAsync(QUIET_ROOM_MS);
    height = 1400;
    view.rerender(
      <Timeline visible messageCount={11} messageIds={["a", "b"]} />,
    );
    expect(timeline.scrollTop).toBe(1000);
    expect(
      screen.getByRole("button", { name: "Jump to latest" }),
    ).toBeVisible();
    vi.useRealTimers();
  });
});

describe("Live smooth auto-follow", () => {
  it("glides smoothly only when smoothAutoFollow is enabled, keeping initial render and normal chat instant", () => {
    let height = 1000;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      () => height,
    );
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const scrollTo = vi.fn();
    defineGlobalProperty(Element.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });

    const view = render(
      <Timeline visible smoothAutoFollow messageCount={10} />,
    );
    const timeline = screen.getByLabelText("Room timeline");
    // Initial render snaps immediately instead of gliding from top.
    expect(scrollTo).not.toHaveBeenCalled();
    expect(timeline.scrollTop).toBe(1000);

    // Subsequent Live updates glide smoothly to the new bottom.
    timeline.scrollTop = 800;
    height = 1120;
    view.rerender(
      <Timeline
        visible
        smoothAutoFollow
        messageCount={10}
        pendingMessageCount={1}
        progressVersion="live-reply-1"
      />,
    );
    expect(scrollTo).toHaveBeenCalledWith({ top: 920, behavior: "smooth" });

    // Intermediate scroll events moving down during glide keep auto-follow active.
    timeline.scrollTop = 860;
    fireEvent.scroll(timeline);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();

    // Scrolling up cancels the glide and stops auto-follow.
    timeline.scrollTop = 600;
    fireEvent.scroll(timeline);
    expect(
      screen.getByRole("button", { name: "Jump to latest" }),
    ).toBeVisible();

    // Normal text chat (smoothAutoFollow omitted / false) stays instant.
    scrollTo.mockClear();
    view.rerender(<Timeline visible={false} messageCount={10} />);
    height = 1200;
    view.rerender(<Timeline visible messageCount={11} />);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("resets lastScrollTop across Room switches so the first smooth glide in a shorter Live Room is not cancelled", () => {
    let height = 6000;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      () => height,
    );
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const scrollTo = vi.fn();
    defineGlobalProperty(Element.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });

    const scopeA = { accountId: "a", roomId: "room-a", tenantId: "t" };
    const scopeB = { accountId: "a", roomId: "room-b", tenantId: "t" };
    const view = render(<Timeline visible scope={scopeA} messageCount={50} />);
    const timelineA = screen.getByLabelText("Room timeline");
    timelineA.scrollTop = 5000;
    fireEvent.scroll(timelineA);

    // Remount the timeline DOM node for a fresh shorter Room B in Live mode.
    view.rerender(<Timeline visible={false} scope={scopeB} messageCount={1} />);
    height = 200;
    view.rerender(
      <Timeline visible smoothAutoFollow scope={scopeB} messageCount={1} />,
    );
    const timelineB = screen.getByLabelText("Room timeline");
    timelineB.scrollTop = 0;

    // First Live reply overflows Room B and begins a smooth glide from 0 -> 200.
    height = 400;
    view.rerender(
      <Timeline
        visible
        smoothAutoFollow
        scope={scopeB}
        messageCount={1}
        pendingMessageCount={1}
        progressVersion="live-reply-b"
      />,
    );
    expect(scrollTo).toHaveBeenCalledWith({ top: 200, behavior: "smooth" });

    // Intermediate downward scroll event (40 < old 5000, not yet near bottom)
    // must NOT be mistaken for scrolling up.
    timelineB.scrollTop = 40;
    fireEvent.scroll(timelineB);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("keeps empty-state timelines pinned to the top so specialist task overviews are not clipped above the fold, then follows the first message", () => {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1100);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(500);

    const view = render(
      <Timeline
        visible
        messageCount={0}
        pendingMessageCount={0}
        scope={{ accountId: "a", roomId: "direct-empty", tenantId: "t" }}
      />,
    );
    const timeline = screen.getByLabelText("Room timeline");
    expect(timeline.scrollTop).toBe(0);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();

    view.rerender(
      <Timeline
        visible
        messageCount={1}
        pendingMessageCount={0}
        scope={{ accountId: "a", roomId: "direct-empty", tenantId: "t" }}
      />,
    );
    expect(timeline.scrollTop).toBe(1100);
  });

  it("does not restart smooth scroll for identical height or snap scrollTop while settled during Live updates", () => {
    let height = 1000;
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      () => height,
    );
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
    const scrollTo = vi.fn();
    Element.prototype.scrollTo = scrollTo;

    const view = render(
      <Timeline visible smoothAutoFollow messageCount={10} />,
    );
    const timeline = screen.getByLabelText("Room timeline");
    timeline.scrollTop = 800;

    // Height grows by 120px: starts one smooth glide to 920.
    height = 1120;
    view.rerender(
      <Timeline
        visible
        smoothAutoFollow
        messageCount={10}
        pendingMessageCount={1}
        progressVersion="delta-1"
      />,
    );
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith({ top: 920, behavior: "smooth" });

    // Another progress tick with the exact same scrollHeight must NOT restart
    // the smooth glide animation.
    view.rerender(
      <Timeline
        visible
        smoothAutoFollow
        messageCount={10}
        pendingMessageCount={1}
        progressVersion="delta-2"
      />,
    );
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // Once at bottom, a minor height shrink keeps scrollTop settled without
    // writing scrollHeight or calling scrollTo.
    timeline.scrollTop = 920;
    fireEvent.scroll(timeline);
    height = 1100;
    view.rerender(
      <Timeline
        visible
        smoothAutoFollow
        messageCount={10}
        pendingMessageCount={1}
        progressVersion="delta-3"
      />,
    );
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(timeline.scrollTop).toBe(920);
  });
});

describe("DecisionAnswerReceiptBubble anchor jumping (#1452)", () => {
  function ReceiptTimeline({
    linkedMessageId,
    receiptGroups,
  }: {
    linkedMessageId: string | null;
    receiptGroups: readonly string[][];
  }) {
    const allIds = ["msg-1", ...receiptGroups.flat()];
    const scroll = useRoomTimelineScroll({
      firstMessageId: "msg-1",
      linkedMessageId,
      linkedMessageReady:
        linkedMessageId !== null && allIds.includes(linkedMessageId),
      messageCount: allIds.length,
      pendingMessageCount: 0,
    });
    return (
      <div
        aria-label="Room timeline"
        ref={scroll.timelineRef}
        onScroll={(event) => scroll.recordTimelineScroll(event.currentTarget)}
      >
        <div data-message-id="msg-1">msg-1</div>
        {receiptGroups.map((ids) => (
          <div
            data-receipt-message-ids={ids.join(",")}
            key={ids.join(",")}
            role="note"
          >
            {ids.join(",")}
          </div>
        ))}
      </div>
    );
  }

  it("scrolls to single and merged receipt bubbles by any contained message ID instead of resetting scrollTop to 0", () => {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(3000);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(550);
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        this.parentElement!.scrollTop = 2400;
      });

    const view = render(
      <ReceiptTimeline
        linkedMessageId="msg-q-single"
        receiptGroups={[["msg-q-single"], ["msg-q-merged-1", "msg-q-merged-2"]]}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.instances[0]).toHaveAttribute(
      "data-receipt-message-ids",
      "msg-q-single",
    );
    expect(screen.getByLabelText("Room timeline").scrollTop).toBe(2400);

    scrollIntoView.mockClear();
    view.rerender(
      <ReceiptTimeline
        linkedMessageId="msg-q-merged-2"
        receiptGroups={[["msg-q-single"], ["msg-q-merged-1", "msg-q-merged-2"]]}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.instances[0]).toHaveAttribute(
      "data-receipt-message-ids",
      "msg-q-merged-1,msg-q-merged-2",
    );
    expect(screen.getByLabelText("Room timeline").scrollTop).toBe(2400);
  });
});
