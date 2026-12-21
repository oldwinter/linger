import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MessageComposer } from "../message-composer";
import {
  clearChatUxPreferences,
  MIN_COMPOSER_RESIZE_HEIGHT,
  readComposerCustomHeight,
} from "./chat-ux-preferences";
import { canSafelyRestoreComposerFocus } from "./composer-focus-guard";

describe("composer non-intrusive focus retention and top drag resize", () => {
  afterEach(() => {
    cleanup();
    clearChatUxPreferences();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("gently restores focus after sending and after an active reply completes when focus is on body or composer", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const view = render(
      <MessageComposer
        agentWorking={false}
        initialValue="Hello"
        onSend={onSend}
      />,
    );
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const sendBtn = screen.getByRole("button", { name: "Send message" });

    sendBtn.focus();
    fireEvent.click(sendBtn);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    // Blur to document.body while agent streams, then finish streaming.
    textarea.blur();
    expect(document.activeElement).toBe(document.body);
    view.rerender(<MessageComposer agentWorking onSend={onSend} />);
    view.rerender(<MessageComposer agentWorking={false} onSend={onSend} />);
    await waitFor(() => expect(document.activeElement).toBe(textarea));
  });

  it("never steals focus when a modal dialog, external input, text selection, or coarse mobile pointer is active", () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const view = render(
      <div>
        <aside>
          <input aria-label="Search sidebar" type="search" />
        </aside>
        <p data-testid="reply-text">Copy this formula</p>
        <MessageComposer agentWorking onSend={onSend} />
      </div>,
    );
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const searchInput = screen.getByRole("searchbox", {
      name: "Search sidebar",
    });

    // 1. External sidebar search input keeps focus when streaming finishes.
    searchInput.focus();
    view.rerender(
      <div>
        <aside>
          <input aria-label="Search sidebar" type="search" />
        </aside>
        <p data-testid="reply-text">Copy this formula</p>
        <MessageComposer agentWorking={false} onSend={onSend} />
      </div>,
    );
    expect(document.activeElement).toBe(searchInput);

    // 2. Open modal dialog blocks focus restoration even when body is focused.
    searchInput.blur();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.appendChild(dialog);
    expect(canSafelyRestoreComposerFocus(textarea)).toBe(false);
    dialog.remove();

    // 3. Active non-collapsed text selection blocks focus restoration.
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      toString: () => "selected text",
    } as Selection);
    expect(canSafelyRestoreComposerFocus(textarea)).toBe(false);
    vi.restoreAllMocks();

    // 4. Coarse pointer / mobile viewport blocks soft keyboard pop-up.
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          addEventListener: vi.fn(),
          addListener: vi.fn(),
          dispatchEvent: vi.fn(),
          matches: query.includes("pointer: coarse"),
          media: query,
          onchange: null,
          removeEventListener: vi.fn(),
          removeListener: vi.fn(),
        }) as MediaQueryList,
    );
    expect(canSafelyRestoreComposerFocus(textarea)).toBe(false);
  });

  it("supports top-edge pointer drag resize, persistence, keyboard adjustment, and double-click auto reset", () => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(900);
    render(<MessageComposer onSend={vi.fn()} />);

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const handle = screen.getByTestId("composer-resize-handle");
    expect(handle).toHaveAttribute("role", "separator");

    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 500, 600, 80),
    );

    // Drag upward by 140px: 80 + 140 = 220px.
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 500,
        pointerId: 1,
      });
      fireEvent.pointerMove(handle, {
        clientY: 360,
        pointerId: 1,
      });
      fireEvent.pointerUp(handle, {
        clientY: 360,
        pointerId: 1,
      });
    });

    expect(readComposerCustomHeight()).toBe(220);
    expect(textarea.style.height).toBe("220px");
    expect(handle).toHaveAttribute("data-custom-height", "true");

    // Keyboard ArrowUp increases by 24px (220 -> 244).
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(readComposerCustomHeight()).toBe(244);
    expect(textarea.style.height).toBe("244px");

    // Clamps to 55% of viewport (495px) when dragged far upward.
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 500,
        pointerId: 2,
      });
      fireEvent.pointerMove(handle, {
        clientY: -300,
        pointerId: 2,
      });
      fireEvent.pointerUp(handle, {
        clientY: -300,
        pointerId: 2,
      });
    });
    expect(readComposerCustomHeight()).toBe(495);

    // Double-click resets immediately to automatic height.
    fireEvent.doubleClick(handle);
    expect(readComposerCustomHeight()).toBeNull();
    expect(textarea.style.height).toBe("");
    expect(handle).not.toHaveAttribute("data-custom-height");

    // Keyboard ArrowDown clamps at minimum height, and Home resets to auto.
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(readComposerCustomHeight()).toBe(MIN_COMPOSER_RESIZE_HEIGHT);
    fireEvent.keyDown(handle, { key: "Home" });
    expect(readComposerCustomHeight()).toBeNull();
  });

  it("omits the resize handle on custom inline/confirm composers", () => {
    render(
      <MessageComposer
        ariaLabel="Edit comment"
        onSend={vi.fn()}
        submitLabel="Save"
      />,
    );
    expect(screen.queryByTestId("composer-resize-handle")).toBeNull();
  });
});
