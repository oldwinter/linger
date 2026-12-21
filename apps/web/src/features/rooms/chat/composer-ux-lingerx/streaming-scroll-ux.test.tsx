// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  QUIET_ROOM_MS,
  useRoomTimelineScroll,
} from "../use-room-timeline-scroll";
import {
  getStreamingScrollMode,
  resetComposerUxPreferencesForTest,
  type StreamingScrollMode,
} from "./composer-ux-preferences";
import { StreamingScrollModeToggle } from "./streaming-scroll-mode-toggle";

interface TimelineMessageItem {
  readonly id: string;
  readonly own: boolean;
  readonly top: number;
}

function StreamingScrollHarness({
  messages,
  progressVersion = "",
  streamingScrollMode,
}: {
  readonly messages: readonly TimelineMessageItem[];
  readonly progressVersion?: string;
  readonly streamingScrollMode: StreamingScrollMode;
}) {
  const scroll = useRoomTimelineScroll({
    firstMessageId: messages[0]?.id,
    linkedMessageId: null,
    messageCount: messages.length,
    pendingMessageCount: 0,
    progressVersion,
    streamingScrollMode,
  });

  return (
    <>
      <button onClick={scroll.handleUserMessageSent} type="button">
        Send prompt
      </button>
      {scroll.awayFromLatest ? (
        <button onClick={scroll.scrollToLatest} type="button">
          Jump to latest
        </button>
      ) : null}
      <div
        aria-label="Room timeline"
        onScroll={(event) => scroll.recordTimelineScroll(event.currentTarget)}
        ref={scroll.timelineRef}
      >
        {messages.map((item) => (
          <article
            data-current-actor={item.own ? "true" : "false"}
            data-message-id={item.id}
            data-mock-top={item.top}
            key={item.id}
          >
            {item.id}
          </article>
        ))}
      </div>
    </>
  );
}

describe("Streaming scroll mode: stay_at_prompt vs follow_bottom", () => {
  beforeEach(() => {
    localStorage.clear();
    resetComposerUxPreferencesForTest();
  });

  afterEach(() => {
    cleanup();
    clearToasts();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    resetComposerUxPreferencesForTest();
  });

  function mockTimelineGeometry(state: {
    clientHeight: number;
    scrollHeight: number;
  }) {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      () => state.scrollHeight,
    );
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(
      () => state.clientHeight,
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const mockTop = this.getAttribute("data-mock-top");
        if (mockTop !== null) {
          const timeline = this.closest('[aria-label="Room timeline"]');
          const scrollTop = timeline ? timeline.scrollTop : 0;
          const y = Number(mockTop) - scrollTop;
          return {
            bottom: y + 40,
            height: 40,
            left: 0,
            right: 600,
            toJSON: () => ({}),
            top: y,
            width: 600,
            x: 0,
            y,
          };
        }
        return {
          bottom: state.clientHeight,
          height: state.clientHeight,
          left: 0,
          right: 600,
          toJSON: () => ({}),
          top: 0,
          width: 600,
          x: 0,
          y: 0,
        };
      },
    );
  }

  it("aligns the newly sent prompt near the top and stops pulling to bottom while reply streams", () => {
    const geom = { clientHeight: 400, scrollHeight: 1200 };
    mockTimelineGeometry(geom);
    const scrollTo = vi.fn(function (
      this: HTMLElement,
      options?: ScrollToOptions | number,
    ) {
      if (typeof options === "object" && typeof options.top === "number") {
        this.scrollTop = options.top;
      }
    });
    defineGlobalProperty(Element.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });

    const initial: TimelineMessageItem[] = [
      { id: "m1", own: true, top: 100 },
      { id: "m2", own: false, top: 300 },
    ];
    const view = render(
      <StreamingScrollHarness
        messages={initial}
        streamingScrollMode="stay_at_prompt"
      />,
    );
    const timeline = screen.getByLabelText("Room timeline");
    expect(timeline.scrollTop).toBe(1200);

    // User sends prompt #3 (positioned at y=900 inside a timeline that grows as reply streams).
    fireEvent.click(screen.getByRole("button", { name: "Send prompt" }));
    geom.scrollHeight = 1600;
    const withPrompt: TimelineMessageItem[] = [
      ...initial,
      { id: "m3", own: true, top: 900 },
    ];
    view.rerender(
      <StreamingScrollHarness
        messages={withPrompt}
        progressVersion="stream-1"
        streamingScrollMode="stay_at_prompt"
      />,
    );

    // Smoothly aligns prompt top to 24px breathing room (900 - 24 = 876).
    expect(scrollTo).toHaveBeenCalledWith({ behavior: "smooth", top: 876 });
    expect(timeline.scrollTop).toBe(876);

    // Streaming reply grows significantly below: viewport stays pinned at prompt, NOT dragged to bottom!
    scrollTo.mockClear();
    geom.scrollHeight = 2600;
    view.rerender(
      <StreamingScrollHarness
        messages={[...withPrompt, { id: "m4", own: false, top: 960 }]}
        progressVersion="stream-2"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    expect(scrollTo).not.toHaveBeenCalled();
    expect(timeline.scrollTop).toBe(876);
    expect(
      screen.getByRole("button", { name: "Jump to latest" }),
    ).toBeVisible();

    // Clicking "Jump to latest" resumes following bottom for subsequent streaming updates.
    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(timeline.scrollTop).toBe(2600);
    geom.scrollHeight = 2900;
    view.rerender(
      <StreamingScrollHarness
        messages={[...withPrompt, { id: "m4", own: false, top: 960 }]}
        progressVersion="stream-3"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    expect(timeline.scrollTop).toBe(2900);
  });

  it("keeps stay_at_prompt armed across multi-frame smooth-scroll settle events before the reply grows past one viewport", () => {
    const geom = { clientHeight: 400, scrollHeight: 1000 };
    mockTimelineGeometry(geom);
    const scrollTo = vi.fn();
    defineGlobalProperty(Element.prototype, "scrollTo", {
      configurable: true,
      value: scrollTo,
    });

    const initial: TimelineMessageItem[] = [
      { id: "m1", own: true, top: 100 },
      { id: "m2", own: false, top: 300 },
    ];
    const view = render(
      <StreamingScrollHarness
        messages={initial}
        streamingScrollMode="stay_at_prompt"
      />,
    );
    const timeline = screen.getByLabelText("Room timeline");
    timeline.scrollTop = 600;

    // User sends prompt #3 at y=980; before reply arrives, maxScrollTop is only 660.
    fireEvent.click(screen.getByRole("button", { name: "Send prompt" }));
    geom.scrollHeight = 1060;
    const withPrompt: TimelineMessageItem[] = [
      ...initial,
      { id: "m3", own: true, top: 980 },
    ];
    view.rerender(
      <StreamingScrollHarness
        messages={withPrompt}
        progressVersion="sent"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    expect(scrollTo).toHaveBeenCalledWith({ behavior: "smooth", top: 660 });

    // Simulate multi-frame browser smooth-scroll settle events reaching near-bottom 660.
    timeline.scrollTop = 659;
    fireEvent.scroll(timeline);
    timeline.scrollTop = 660;
    fireEvent.scroll(timeline);

    // Long reply now arrives (scrollHeight=2400, maxScrollTop=2000): must align prompt
    // top (980 - 24 = 956), NOT snap to bottom 2400!
    scrollTo.mockClear();
    geom.scrollHeight = 2400;
    view.rerender(
      <StreamingScrollHarness
        messages={[...withPrompt, { id: "m4", own: false, top: 1040 }]}
        progressVersion="reply-arrived"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    expect(scrollTo).toHaveBeenCalledWith({ behavior: "smooth", top: 956 });
    expect(timeline.scrollTop).not.toBe(2400);
  });

  it("hands control back on manual scroll up and resumes follow on manual scroll to bottom", () => {
    const geom = { clientHeight: 400, scrollHeight: 1600 };
    mockTimelineGeometry(geom);
    defineGlobalProperty(Element.prototype, "scrollTo", {
      configurable: true,
      value: undefined,
    });

    const initial: TimelineMessageItem[] = [{ id: "m1", own: true, top: 100 }];
    const view = render(
      <StreamingScrollHarness
        messages={initial}
        streamingScrollMode="stay_at_prompt"
      />,
    );
    const timeline = screen.getByLabelText("Room timeline");

    fireEvent.click(screen.getByRole("button", { name: "Send prompt" }));
    const withPrompt: TimelineMessageItem[] = [
      ...initial,
      { id: "m2", own: true, top: 900 },
    ];
    view.rerender(
      <StreamingScrollHarness
        messages={withPrompt}
        progressVersion="s1"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    expect(timeline.scrollTop).toBe(876);

    // User manually scrolls up to inspect earlier history -> stays where they scrolled.
    timeline.scrollTop = 120;
    fireEvent.scroll(timeline);
    geom.scrollHeight = 2100;
    view.rerender(
      <StreamingScrollHarness
        messages={withPrompt}
        progressVersion="s2"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    expect(timeline.scrollTop).toBe(120);

    // User manually scrolls down near bottom -> re-engages auto-follow naturally.
    timeline.scrollTop = 1700;
    fireEvent.scroll(timeline);
    geom.scrollHeight = 2400;
    view.rerender(
      <StreamingScrollHarness
        messages={withPrompt}
        progressVersion="s3"
        streamingScrollMode="stay_at_prompt"
      />,
    );
    expect(timeline.scrollTop).toBe(2400);
  });

  it("keeps follow_bottom default behavior and coexists cleanly with the 15-minute quiet-room timer", () => {
    vi.useFakeTimers();
    const geom = { clientHeight: 400, scrollHeight: 1200 };
    mockTimelineGeometry(geom);

    const view = render(
      <StreamingScrollHarness
        messages={[{ id: "m1", own: true, top: 100 }]}
        streamingScrollMode="follow_bottom"
      />,
    );
    const timeline = screen.getByLabelText("Room timeline");
    expect(timeline.scrollTop).toBe(1200);

    // Send in follow_bottom snaps to latest and keeps following.
    fireEvent.click(screen.getByRole("button", { name: "Send prompt" }));
    geom.scrollHeight = 1500;
    view.rerender(
      <StreamingScrollHarness
        messages={[
          { id: "m1", own: true, top: 100 },
          { id: "m2", own: true, top: 1250 },
        ]}
        progressVersion="tick-1"
        streamingScrollMode="follow_bottom"
      />,
    );
    expect(timeline.scrollTop).toBe(1500);

    // After 15 minutes of inactivity, quiet-room timer still disengages auto-follow.
    act(() => {
      vi.advanceTimersByTime(QUIET_ROOM_MS + 100);
    });
    timeline.scrollTop = 900;
    geom.scrollHeight = 1900;
    view.rerender(
      <StreamingScrollHarness
        messages={[
          { id: "m1", own: true, top: 100 },
          { id: "m2", own: true, top: 1250 },
          { id: "m3", own: false, top: 1600 },
        ]}
        progressVersion="tick-2"
        streamingScrollMode="follow_bottom"
      />,
    );
    expect(timeline.scrollTop).toBe(900);
  });

  it("toggles preference, renders dual-mode plain-language tooltip, and notifies touch users", () => {
    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("pointer: coarse"),
      })),
    });

    render(<StreamingScrollModeToggle />);
    const toggle = screen.getByTestId("streaming-scroll-mode-toggle");
    expect(toggle).toHaveAttribute("data-scroll-mode", "follow_bottom");
    expect(toggle).toHaveAttribute("aria-pressed", "false");

    // Hover reveals plain-language tooltip describing both options.
    fireEvent.mouseEnter(toggle);
    const tooltip = screen.getByTestId("streaming-scroll-mode-tooltip");
    expect(tooltip).toHaveTextContent("Follow bottom");
    expect(tooltip).toHaveTextContent("Stay at prompt");

    // Clicking toggles to stay_at_prompt, persists, and emits touch confirmation toast.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("data-scroll-mode", "stay_at_prompt");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(getStreamingScrollMode()).toBe("stay_at_prompt");
    expect(
      getToastsSnapshot().some((toast) =>
        toast.message.includes("Stay at prompt"),
      ),
    ).toBe(true);
  });
});
