import { QueryClient } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearLocalAuthenticatedState } from "@/features/auth/local-authenticated-state";

import { useRoomTimelineScroll } from "../use-room-timeline-scroll";
import {
  clearChatUxPreferences,
  COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY,
  hasChatUxPreferences,
  readComposerCustomHeight,
  readStreamingScrollMode,
  STREAMING_SCROLL_STORAGE_KEY,
  writeComposerCustomHeight,
  writeStreamingScrollMode,
} from "./chat-ux-preferences";
import { ChatUxSettingsRow } from "./chat-ux-settings-row";

describe("chat-ux-preferences and streaming scroll mode", () => {
  afterEach(() => {
    cleanup();
    clearChatUxPreferences();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("persists non-default values, prunes defaults, and scrubs on logout", () => {
    expect(readStreamingScrollMode()).toBe("follow_bottom");
    expect(readComposerCustomHeight()).toBeNull();
    expect(hasChatUxPreferences()).toBe(false);

    writeStreamingScrollMode("stay_at_prompt");
    writeComposerCustomHeight(220);
    expect(readStreamingScrollMode()).toBe("stay_at_prompt");
    expect(readComposerCustomHeight()).toBe(220);
    expect(hasChatUxPreferences()).toBe(true);
    expect(localStorage.getItem(STREAMING_SCROLL_STORAGE_KEY)).toBe(
      "stay_at_prompt",
    );
    expect(localStorage.getItem(COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY)).toBe(
      "220",
    );

    // Resetting to defaults removes storage keys cleanly.
    writeStreamingScrollMode("follow_bottom");
    writeComposerCustomHeight(null);
    expect(hasChatUxPreferences()).toBe(false);
    expect(localStorage.getItem(STREAMING_SCROLL_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY)).toBeNull();

    // Logout scrubbing wipes both keys.
    writeStreamingScrollMode("stay_at_prompt");
    writeComposerCustomHeight(180);
    clearLocalAuthenticatedState(new QueryClient());
    expect(hasChatUxPreferences()).toBe(false);
    expect(readStreamingScrollMode()).toBe("follow_bottom");
    expect(readComposerCustomHeight()).toBeNull();
  });

  it("switches streaming scroll mode via ChatUxSettingsRow", async () => {
    render(<ChatUxSettingsRow />);
    const select = screen.getByRole("combobox", {
      name: "Streaming reply scroll",
    });
    expect(select).toHaveTextContent("Follow bottom");
    fireEvent.click(select);
    fireEvent.click(
      await screen.findByRole("option", { name: "Stay at prompt" }),
    );
    expect(readStreamingScrollMode()).toBe("stay_at_prompt");
    expect(select).toHaveTextContent("Stay at prompt");

    fireEvent.click(select);
    fireEvent.click(
      await screen.findByRole("option", { name: "Follow bottom" }),
    );
    expect(readStreamingScrollMode()).toBe("follow_bottom");
    expect(select).toHaveTextContent("Follow bottom");
  });

  it("keeps the sent prompt anchored at the top during streaming in stay_at_prompt mode while Jump to latest works normally", () => {
    writeStreamingScrollMode("stay_at_prompt");

    const layout = {
      clientHeight: 400,
      promptTop: 800,
      scrollHeight: 1000,
    };
    vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(
      () => layout.clientHeight,
    );
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(
      () => layout.scrollHeight,
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        if (this.getAttribute("data-testid") === "timeline") {
          return new DOMRect(0, 0, 700, layout.clientHeight);
        }
        if (this.getAttribute("data-current-actor") === "true") {
          const timeline = this.closest('[data-testid="timeline"]');
          const scrollTop = timeline?.scrollTop ?? 0;
          return new DOMRect(0, layout.promptTop - scrollTop, 600, 60);
        }
        return new DOMRect(0, 0, 600, 60);
      },
    );

    function Harness({
      hasNewPrompt,
      progressVersion,
    }: {
      hasNewPrompt: boolean;
      progressVersion: string;
    }) {
      const scroll = useRoomTimelineScroll({
        firstMessageId: "m-0",
        linkedMessageId: null,
        messageCount: hasNewPrompt ? 5 : 4,
        pendingMessageCount: progressVersion ? 1 : 0,
        progressVersion,
      });
      return (
        <div>
          <button onClick={scroll.scrollAfterSend} type="button">
            Send
          </button>
          {scroll.awayFromLatest ? (
            <button onClick={scroll.scrollToLatest} type="button">
              Jump to latest
            </button>
          ) : null}
          <div
            data-testid="timeline"
            onScroll={(event) =>
              scroll.recordTimelineScroll(event.currentTarget)
            }
            ref={scroll.timelineRef}
          >
            <div data-message-id="m-0">Old</div>
            {hasNewPrompt ? (
              <div data-current-actor="true" data-message-id="m-prompt">
                Prompt
              </div>
            ) : null}
            {progressVersion ? (
              <div data-current-actor="false" data-message-id="m-reply">
                {progressVersion}
              </div>
            ) : null}
          </div>
        </div>
      );
    }

    const view = render(<Harness hasNewPrompt={false} progressVersion="" />);
    const timeline = screen.getByTestId("timeline");

    // User sends a prompt and streaming starts expanding below it.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    layout.scrollHeight = 1060;
    view.rerender(<Harness hasNewPrompt progressVersion="chunk-1" />);
    // Not enough content below prompt yet: maxScrollTop = 660 < promptTop - 16 (784).
    expect(timeline.scrollTop).toBe(660);

    // Reply grows much longer (scrollHeight = 2000, maxScrollTop = 1600):
    // scrollTop stops cleanly at promptTop - 16 = 784 instead of pulling to 1600!
    layout.scrollHeight = 2000;
    view.rerender(<Harness hasNewPrompt progressVersion="chunk-2" />);
    expect(timeline.scrollTop).toBe(784);
    expect(
      screen.getByRole("button", { name: "Jump to latest" }),
    ).toBeVisible();

    // More streaming chunks arrive -> stays parked at 784.
    layout.scrollHeight = 2600;
    view.rerender(<Harness hasNewPrompt progressVersion="chunk-3" />);
    expect(timeline.scrollTop).toBe(784);

    // Explicit Jump to latest still works and jumps to the bottom.
    fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
    expect(timeline.scrollTop).toBe(2600);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });
});
