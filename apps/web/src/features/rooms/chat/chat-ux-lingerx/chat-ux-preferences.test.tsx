import { QueryClient } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { clearLocalAuthenticatedState } from "@/features/auth/local-authenticated-state";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  publishRoomComposerAvailableHeight,
  publishRoomComposerEditorHeight,
} from "../composer-viewport-budget";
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
import { ComposerResizeHandle } from "./composer-resize-handle";
import { StreamingScrollToggle } from "./streaming-scroll-toggle";
import { useComposerResizeViewport } from "./use-composer-resize";

describe("chat-ux-preferences and streaming scroll mode", () => {
  afterEach(() => {
    cleanup();
    clearToasts();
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

  it("keeps scroll and height independent when storage is readable but full", () => {
    writeComposerCustomHeight(120);
    const write = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Full", "QuotaExceededError");
      });
    render(<StreamingScrollToggle />);
    const toggle = screen.getByTestId("streaming-scroll-mode-toggle");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    writeComposerCustomHeight(220);
    expect(readComposerCustomHeight()).toBe(220);
    write.mockRestore();
    writeComposerCustomHeight(250);
    expect(readStreamingScrollMode()).toBe("stay_at_prompt");
    expect(localStorage.getItem(COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY)).toBe(
      "250",
    );
    writeComposerCustomHeight(null);
    expect(hasChatUxPreferences()).toBe(true);
    fireEvent.click(toggle);
    expect(hasChatUxPreferences()).toBe(false);
  });

  it("keeps both preferences cleared when the browser rejects removal", () => {
    writeStreamingScrollMode("stay_at_prompt");
    writeComposerCustomHeight(220);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Read only", "SecurityError");
    });
    clearChatUxPreferences();
    expect(readStreamingScrollMode()).toBe("follow_bottom");
    expect(readComposerCustomHeight()).toBeNull();
    expect(hasChatUxPreferences()).toBe(false);
  });

  it("switches streaming scroll mode via ChatUxSettingsRow and in-chat StreamingScrollToggle", async () => {
    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("pointer: coarse"),
      })),
    });

    render(
      <div>
        <ChatUxSettingsRow />
        <StreamingScrollToggle />
      </div>,
    );
    const select = screen.getByRole("combobox", {
      name: "Streaming reply scroll",
    });
    const toggle = screen.getByTestId("streaming-scroll-mode-toggle");
    expect(select).toHaveTextContent("Follow bottom");
    expect(toggle).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(select);
    fireEvent.click(
      await screen.findByRole("option", { name: "Stay at prompt" }),
    );
    expect(readStreamingScrollMode()).toBe("stay_at_prompt");
    expect(select).toHaveTextContent("Stay at prompt");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(toggle).toHaveAttribute("data-scroll-mode", "stay_at_prompt");

    // In-chat toggle switches back to follow_bottom and syncs Settings.
    fireEvent.click(toggle);
    expect(readStreamingScrollMode()).toBe("follow_bottom");
    expect(select).toHaveTextContent("Follow bottom");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(
      getToastsSnapshot().some((toast) =>
        toast.message.includes("Follow bottom"),
      ),
    ).toBe(true);
  });

  it("anchors only the newly sent prompt ID, disarms on history jump during streaming, and resumes follow when switching back to follow_bottom", () => {
    writeStreamingScrollMode("stay_at_prompt");

    const layout = {
      clientHeight: 400,
      oldOwnTop: 120,
      promptTop: 900,
      scrollHeight: 1100,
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
        const id = this.getAttribute("data-message-id");
        const timeline = this.closest('[data-testid="timeline"]');
        const scrollTop = timeline?.scrollTop ?? 0;
        if (id === "m-old-own") {
          return new DOMRect(0, layout.oldOwnTop - scrollTop, 600, 60);
        }
        if (id === "m-prompt" || id === "m-prompt-2") {
          return new DOMRect(0, layout.promptTop - scrollTop, 600, 60);
        }
        return new DOMRect(0, 0, 600, 60);
      },
    );
    const scrollIntoViewMock = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        const timeline = this.closest('[data-testid="timeline"]');
        if (timeline && this.getAttribute("data-message-id") === "m-old-own") {
          timeline.scrollTop = 100;
        }
      });

    function Harness({
      hasNewPrompt,
      hasSecondPrompt = false,
      linkedMessageId = null,
      progressVersion,
    }: {
      hasNewPrompt: boolean;
      hasSecondPrompt?: boolean;
      linkedMessageId?: string | null;
      progressVersion: string;
    }) {
      const scroll = useRoomTimelineScroll({
        firstMessageId: "m-old-own",
        linkedMessageId,
        messageCount: hasSecondPrompt ? 6 : hasNewPrompt ? 5 : 4,
        pendingMessageCount: progressVersion ? 1 : 0,
        progressVersion,
      });
      return (
        <div>
          <button onClick={() => scroll.scrollAfterSend()} type="button">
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
            <div data-current-actor="true" data-message-id="m-old-own">
              Earlier own prompt
            </div>
            {hasNewPrompt ? (
              <div data-current-actor="true" data-message-id="m-prompt">
                New prompt
              </div>
            ) : null}
            {hasSecondPrompt ? (
              <div data-current-actor="true" data-message-id="m-prompt-2">
                Second prompt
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
    const scrollBeforeSend = timeline.scrollTop;

    // 1) Clicking Send before the new prompt row mounts must NOT snap back to m-old-own!
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(timeline.scrollTop).toBe(scrollBeforeSend);

    // Once the newly sent prompt mounts and reply grows, it anchors specifically to m-prompt (900 - 24 = 876).
    layout.scrollHeight = 1160;
    view.rerender(<Harness hasNewPrompt progressVersion="chunk-1" />);
    expect(timeline.scrollTop).toBe(760);

    layout.scrollHeight = 2000;
    view.rerender(<Harness hasNewPrompt progressVersion="chunk-2" />);
    expect(timeline.scrollTop).toBe(876);
    expect(
      screen.getByRole("button", { name: "Jump to latest" }),
    ).toBeVisible();

    // 2) Explicitly jumping to history mid-stream disarms the prompt anchor;
    //    subsequent streaming chunks must NOT yank the viewport back to 876!
    view.rerender(
      <Harness
        hasNewPrompt
        linkedMessageId="m-old-own"
        progressVersion="chunk-2"
      />,
    );
    expect(scrollIntoViewMock).toHaveBeenCalled();
    expect(timeline.scrollTop).toBe(100);

    layout.scrollHeight = 2600;
    view.rerender(
      <Harness
        hasNewPrompt
        linkedMessageId="m-old-own"
        progressVersion="chunk-3"
      />,
    );
    expect(timeline.scrollTop).toBe(100);

    // 3) Clear history link, anchor a fresh prompt send, then switch preference
    //    back to follow_bottom mid-stream -> must immediately resume bottom auto-follow!
    view.rerender(
      <Harness hasNewPrompt linkedMessageId={null} progressVersion="chunk-3" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    layout.promptTop = 2100;
    layout.scrollHeight = 2900;
    view.rerender(
      <Harness
        hasNewPrompt
        hasSecondPrompt
        linkedMessageId={null}
        progressVersion="chunk-4"
      />,
    );
    expect(timeline.scrollTop).toBeLessThan(2900);

    writeStreamingScrollMode("follow_bottom");
    layout.scrollHeight = 3100;
    view.rerender(
      <Harness
        hasNewPrompt
        hasSecondPrompt
        linkedMessageId={null}
        progressVersion="chunk-5"
      />,
    );
    expect(timeline.scrollTop).toBe(3100);
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("never lets a historical failed pending row hijack the stay_at_prompt anchor before or after commit", () => {
    writeStreamingScrollMode("stay_at_prompt");

    // Layout: old failed pending row sits at bottom (top=1240), while the new
    // prompt commits ABOVE the failed row (top=1100), followed by streaming growth.
    const layout = {
      clientHeight: 400,
      committedPromptTop: 1100,
      failedPendingTop: 1240,
      newPendingTop: 1320,
      scrollHeight: 1600,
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
        const timeline = this.closest('[data-testid="timeline"]');
        const scrollTop = timeline?.scrollTop ?? 0;
        const messageId = this.getAttribute("data-message-id");
        if (messageId === "m-new-committed") {
          return new DOMRect(0, layout.committedPromptTop - scrollTop, 600, 60);
        }
        const pendingClientId = this.parentElement?.getAttribute(
          "data-pending-client-id",
        );
        if (pendingClientId === "failed-old-client") {
          return new DOMRect(0, layout.failedPendingTop - scrollTop, 600, 60);
        }
        if (pendingClientId === "new-send-client") {
          return new DOMRect(0, layout.newPendingTop - scrollTop, 600, 60);
        }
        return new DOMRect(0, 100 - scrollTop, 600, 60);
      },
    );

    let anchorToken = 0;
    let bindCommitted!: (token: number, messageId: string) => void;

    function FailedRowHarness({
      phase,
      progressVersion = "",
    }: {
      phase: "before_send" | "pending_new" | "committed_new";
      progressVersion?: string;
    }) {
      const scroll = useRoomTimelineScroll({
        firstMessageId: "m-1",
        linkedMessageId: null,
        messageCount: phase === "committed_new" ? 2 : 1,
        pendingMessageCount: phase === "pending_new" ? 2 : 1,
        progressVersion,
      });
      bindCommitted = scroll.bindSentPromptMessageId;
      return (
        <div>
          <button
            onClick={() => {
              anchorToken = scroll.scrollAfterSend({
                clientId: "new-send-client",
              });
            }}
            type="button"
          >
            Send with clientId
          </button>
          <div
            data-testid="timeline"
            onScroll={(event) =>
              scroll.recordTimelineScroll(event.currentTarget)
            }
            ref={scroll.timelineRef}
          >
            <div data-current-actor="false" data-message-id="m-1">
              Earlier reply
            </div>
            {phase === "committed_new" ? (
              <div data-current-actor="true" data-message-id="m-new-committed">
                New committed prompt
              </div>
            ) : null}
            {progressVersion ? (
              <div data-current-actor="false" data-message-id="m-stream">
                {progressVersion}
              </div>
            ) : null}
            {/* Historical failed pending row stays at the bottom of the timeline */}
            <div
              className="contents"
              data-pending-client-id="failed-old-client"
            >
              <div data-current-actor="true">Failed historical message</div>
            </div>
            {phase === "pending_new" ? (
              <div
                className="contents"
                data-pending-client-id="new-send-client"
              >
                <div data-current-actor="true">New pending prompt</div>
              </div>
            ) : null}
          </div>
        </div>
      );
    }

    const view = render(<FailedRowHarness phase="before_send" />);
    const timeline = screen.getByTestId("timeline");
    const initialScrollTop = timeline.scrollTop;

    // 1. Trigger send with explicit clientId while failed-old-client is already at bottom.
    fireEvent.click(screen.getByRole("button", { name: "Send with clientId" }));
    expect(timeline.scrollTop).toBe(initialScrollTop);

    // 2. New optimistic pending row mounts -> anchors strictly to new-send-client (1320 - 24 = 1296),
    //    clamped to maxScrollTop = 1600 - 400 = 1200 (never failed-old-client at 1216!).
    layout.scrollHeight = 1800;
    view.rerender(<FailedRowHarness phase="pending_new" />);
    expect(timeline.scrollTop).toBe(1296);

    // 3. New prompt commits into m-new-committed ABOVE failed-old-client (top=1100).
    //    onCommitted binds anchorToken -> m-new-committed, so viewport re-anchors to
    //    m-new-committed at 24px (scrollTop = 1100 - 24 = 1076), NOT failed-old-client (1216)!
    bindCommitted(anchorToken, "m-new-committed");
    layout.scrollHeight = 2400;
    view.rerender(
      <FailedRowHarness phase="committed_new" progressVersion="chunk-1" />,
    );
    expect(timeline.scrollTop).toBe(1076);
    const committedRow = timeline.querySelector(
      '[data-message-id="m-new-committed"]',
    )!;
    expect(committedRow.getBoundingClientRect().top).toBe(24);

    // 4. Further streaming tokens keep the committed prompt anchored at 24px.
    layout.scrollHeight = 3200;
    view.rerender(
      <FailedRowHarness phase="committed_new" progressVersion="chunk-2" />,
    );
    expect(timeline.scrollTop).toBe(1076);
    expect(committedRow.getBoundingClientRect().top).toBe(24);
  });

  it("R6 F3: keeps 1000px viewport custom height 500px up to 550px max and synchronizes drag, keyboard, and ARIA bounds across viewport/budget changes", () => {
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 1000,
    });
    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({
        addEventListener: vi.fn(),
        matches: false,
        removeEventListener: vi.fn(),
      })),
    });
    publishRoomComposerAvailableHeight(876);
    writeComposerCustomHeight(500);

    function ResizeHarness() {
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);
      const viewport = useComposerResizeViewport(true);
      return (
        <div>
          <ComposerResizeHandle textareaRef={textareaRef} viewport={viewport} />
          <textarea
            aria-label="Draft"
            data-testid="resize-ta"
            ref={textareaRef}
            style={{ height: `${viewport.customHeight ?? 72}px` }}
          />
          <output data-testid="effective-custom">
            {String(viewport.customHeight)}
          </output>
        </div>
      );
    }

    try {
      render(<ResizeHarness />);
      const handle = screen.getByTestId("composer-resize-handle");
      // 1000px viewport: max = round(1000 * 0.55) = 550, stored custom = 500 (NOT clamped to 400!).
      expect(handle).toHaveAttribute("aria-valuemax", "550");
      expect(handle).toHaveAttribute("aria-valuemin", "72");
      expect(handle).toHaveAttribute("aria-valuenow", "500");
      expect(screen.getByTestId("effective-custom")).toHaveTextContent("500");

      // Keyboard ArrowUp steps cleanly past 500 toward 550 and clamps at 550.
      fireEvent.keyDown(handle, { key: "ArrowUp" });
      expect(handle).toHaveAttribute("aria-valuenow", "524");
      fireEvent.keyDown(handle, { key: "ArrowUp" });
      expect(handle).toHaveAttribute("aria-valuenow", "548");
      fireEvent.keyDown(handle, { key: "ArrowUp" });
      expect(handle).toHaveAttribute("aria-valuenow", "550");
      expect(readComposerCustomHeight()).toBe(550);

      // Dragging up beyond 550 clamps at 550; dragging down commits the dragged height.
      const ta = screen.getByTestId("resize-ta");
      vi.spyOn(ta, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, 720, 550),
      );
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 400,
        pointerId: 1,
        pointerType: "mouse",
      });
      fireEvent.pointerMove(handle, {
        clientY: 300,
        pointerId: 1,
        pointerType: "mouse",
      });
      expect(handle).toHaveAttribute("aria-valuenow", "550");
      fireEvent.pointerMove(handle, {
        clientY: 450,
        pointerId: 1,
        pointerType: "mouse",
      });
      expect(handle).toHaveAttribute("aria-valuenow", "500");
      fireEvent.pointerUp(handle, {
        clientY: 450,
        pointerId: 1,
        pointerType: "mouse",
      });
      expect(readComposerCustomHeight()).toBe(500);
      expect(handle).toHaveAttribute("aria-valuenow", "500");

      // When short-window budget drops to 135px, ARIA max, valuenow, drag, and ArrowUp all stay synchronized!
      act(() => {
        publishRoomComposerAvailableHeight(135);
      });
      expect(handle).toHaveAttribute("aria-valuemax", "135");
      expect(handle).toHaveAttribute("aria-valuenow", "135");
      expect(screen.getByTestId("effective-custom")).toHaveTextContent("135");
      fireEvent.keyDown(handle, { key: "ArrowUp" });
      expect(handle).toHaveAttribute("aria-valuenow", "135");
      expect(readComposerCustomHeight()).toBe(135);
    } finally {
      publishRoomComposerAvailableHeight(null);
      publishRoomComposerEditorHeight(null);
    }
  });

  it("R8 P2-A: reports real rendered auto height (400px) on 1280x1000 in aria-valuenow and aligns keyboard/mouse range", () => {
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 1000,
    });
    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({
        addEventListener: vi.fn(),
        matches: false,
        removeEventListener: vi.fn(),
      })),
    });
    publishRoomComposerAvailableHeight(876);
    publishRoomComposerEditorHeight(400);
    writeComposerCustomHeight(null);

    function AutoHeightResizeHarness() {
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);
      const viewport = useComposerResizeViewport(true);
      return (
        <div>
          <ComposerResizeHandle textareaRef={textareaRef} viewport={viewport} />
          <textarea
            aria-label="Draft"
            data-testid="auto-resize-ta"
            ref={textareaRef}
            style={{ height: `${viewport.customHeight ?? 400}px` }}
          />
        </div>
      );
    }

    try {
      render(<AutoHeightResizeHarness />);
      const handle = screen.getByTestId("composer-resize-handle");
      // Auto long draft rendered at 400px on 1280x1000 -> ARIA reports 72/400/550 (NOT 72/72/550!).
      expect(handle).toHaveAttribute("aria-valuemin", "72");
      expect(handle).toHaveAttribute("aria-valuenow", "400");
      expect(handle).toHaveAttribute("aria-valuemax", "550");

      // Keyboard ArrowUp steps from real 400px -> 424px; ArrowDown steps 424 -> 400px.
      fireEvent.keyDown(handle, { key: "ArrowUp" });
      expect(handle).toHaveAttribute("aria-valuenow", "424");
      expect(readComposerCustomHeight()).toBe(424);
      fireEvent.keyDown(handle, { key: "ArrowDown" });
      expect(handle).toHaveAttribute("aria-valuenow", "400");
      expect(readComposerCustomHeight()).toBe(400);

      // Double-click resets back to automatic mode, returning aria-valuenow to live 400px.
      fireEvent.doubleClick(handle);
      expect(readComposerCustomHeight()).toBeNull();
      expect(handle).toHaveAttribute("aria-valuenow", "400");
    } finally {
      publishRoomComposerAvailableHeight(null);
      publishRoomComposerEditorHeight(null);
    }
  });
});
