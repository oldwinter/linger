// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import { MessageComposer } from "../message-composer";
import {
  canSafelyRestoreComposerFocus,
  restoreComposerFocusSafely,
  useComposerReplyFinishedFocus,
} from "./use-composer-focus-preservation";

function setDesktopPointerEnvironment() {
  defineGlobalProperty(window, "innerWidth", {
    configurable: true,
    value: 1280,
  });
  defineGlobalProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({ matches: false })),
  });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: true,
    rangeCount: 0,
  } as unknown as Selection);
}

describe("Non-intrusive composer focus preservation (all 6 a11y guards)", () => {
  beforeEach(() => {
    setDesktopPointerEnvironment();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function mountComposerDom(extraHtml = "") {
    document.body.innerHTML = `
      <header data-testid="shell-topbar"><button id="topbar-btn">Search</button></header>
      <aside><input id="sidebar-search" type="text" /></aside>
      <div class="room-chat-column">
        <div class="room-timeline" tabindex="-1" id="timeline-blank">
          <p>Assistant message text</p>
          <a id="timeline-link" href="https://example.test">Link</a>
        </div>
        <div class="message-composer-box">
          <textarea id="composer-input"></textarea>
          <button id="composer-send" data-testid="composer-send-button">Send</button>
        </div>
      </div>
      ${extraHtml}
    `;
    return document.getElementById("composer-input") as HTMLTextAreaElement;
  }

  it("Guard 1: blocks focus restoration when any modal, dialog, drawer, menu, listbox, or popper is open", () => {
    const overlays = [
      '<div role="dialog">Modal</div>',
      '<div aria-modal="true">Drawer</div>',
      '<div data-radix-popper-content-wrapper="true">Popper</div>',
      '<div role="menu">Context menu</div>',
      '<div role="listbox">Options</div>',
      "<dialog open>Native dialog</dialog>",
    ];

    for (const overlay of overlays) {
      const textarea = mountComposerDom(overlay);
      expect(
        canSafelyRestoreComposerFocus(textarea, { reason: "reply_finished" }),
      ).toBe(false);
      expect(
        restoreComposerFocusSafely(textarea, { reason: "post_send" }),
      ).toBe(false);
      expect(textarea).not.toHaveFocus();
    }
  });

  it("Guard 2: blocks focus restoration when focus is on another input, contenteditable, sidebar, search, topbar, or interactive link", () => {
    const textarea = mountComposerDom(
      '<input id="other-input" /><select id="other-select"></select><div id="editable" contenteditable="true">Edit</div>',
    );

    const blockedIds = [
      "other-input",
      "other-select",
      "editable",
      "sidebar-search",
      "topbar-btn",
      "timeline-link",
    ];

    for (const id of blockedIds) {
      const el = document.getElementById(id) as HTMLElement;
      el.focus();
      expect(
        canSafelyRestoreComposerFocus(textarea, { reason: "reply_finished" }),
      ).toBe(false);
      expect(
        restoreComposerFocusSafely(textarea, { reason: "reply_finished" }),
      ).toBe(false);
      expect(document.activeElement).toBe(el);
    }

    // Allowed when focus rests on document.body or a non-interactive timeline container.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "reply_finished" }),
    ).toBe(true);

    const blankTimeline = document.getElementById("timeline-blank")!;
    blankTimeline.focus();
    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "reply_finished" }),
    ).toBe(true);
    expect(
      restoreComposerFocusSafely(textarea, { reason: "reply_finished" }),
    ).toBe(true);
    expect(textarea).toHaveFocus();
  });

  it("Guard 3: blocks focus restoration while the user has an active non-collapsed text selection", () => {
    const textarea = mountComposerDom();
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "Selected answer excerpt",
    } as unknown as Selection);

    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "reply_finished" }),
    ).toBe(false);
    expect(restoreComposerFocusSafely(textarea, { reason: "post_send" })).toBe(
      false,
    );
  });

  it("Guard 4: blocks focus restoration when the document is hidden or unfocused", () => {
    const textarea = mountComposerDom();

    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "reply_finished" }),
    ).toBe(false);

    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "reply_finished" }),
    ).toBe(false);
  });

  it("Guard 5: blocks focus restoration on touch/coarse-pointer devices or narrow mobile viewports", () => {
    const textarea = mountComposerDom();

    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("pointer: coarse"),
      })),
    });
    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "reply_finished" }),
    ).toBe(false);

    // Fine pointer but narrow mobile width (< 768px) also blocks.
    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: false })),
    });
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 375,
    });
    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "post_send" }),
    ).toBe(false);
  });

  it("Guard 6: blocks focus restoration when room is read-only/archived or textarea is disabled/readOnly", () => {
    const textarea = mountComposerDom();

    expect(
      canSafelyRestoreComposerFocus(textarea, {
        enabled: false,
        reason: "reply_finished",
      }),
    ).toBe(false);

    textarea.disabled = true;
    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "reply_finished" }),
    ).toBe(false);

    textarea.disabled = false;
    textarea.readOnly = true;
    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "post_send" }),
    ).toBe(false);
  });

  it("restores focus with preventScroll after MessageComposer sends and clears draft", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    render(<MessageComposer initialValue="Hello focus" onSend={onSend} />);

    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const sendBtn = screen.getByTestId("composer-send-button");
    const focusSpy = vi.spyOn(editor, "focus");

    sendBtn.focus();
    fireEvent.click(sendBtn);

    await waitFor(() => expect(editor).toHaveValue(""));
    await waitFor(() =>
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true }),
    );
    expect(editor).toHaveFocus();
  });

  it("restores focus when an active streaming reply finishes in the same room, but not on room switch", async () => {
    function ReplyHarness({
      agentWorking,
      enabled = true,
      roomId,
    }: {
      readonly agentWorking: boolean;
      readonly enabled?: boolean;
      readonly roomId: string;
    }) {
      const textareaRef = useRef<HTMLTextAreaElement>(null);
      const composerRef = useRef({
        getTextarea: () => textareaRef.current,
      });
      useComposerReplyFinishedFocus({
        agentWorking,
        composerRef,
        enabled,
        roomId,
      });
      return <textarea id="reply-composer" ref={textareaRef} />;
    }

    const view = render(<ReplyHarness agentWorking roomId="room-1" />);
    const textarea = document.getElementById(
      "reply-composer",
    ) as HTMLTextAreaElement;
    const focusSpy = vi.spyOn(textarea, "focus");

    // Switching from busy room-1 to idle room-2 must NOT steal focus.
    view.rerender(<ReplyHarness agentWorking={false} roomId="room-2" />);
    await act(async () => {
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
    });
    expect(focusSpy).not.toHaveBeenCalled();

    // Streaming in room-2 starts, then finishes -> gently restores focus with preventScroll.
    view.rerender(<ReplyHarness agentWorking roomId="room-2" />);
    view.rerender(<ReplyHarness agentWorking={false} roomId="room-2" />);
    await waitFor(() =>
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true }),
    );
    expect(textarea).toHaveFocus();
  });
});
