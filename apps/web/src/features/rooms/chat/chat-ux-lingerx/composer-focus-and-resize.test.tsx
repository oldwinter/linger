import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import { MessageComposer } from "../message-composer";
import {
  clearChatUxPreferences,
  MIN_COMPOSER_RESIZE_HEIGHT,
  readComposerCustomHeight,
  writeComposerCustomHeight,
} from "./chat-ux-preferences";
import { canSafelyRestoreComposerFocus } from "./composer-focus-guard";

function mockDesktopEnvironment() {
  defineGlobalProperty(window, "innerWidth", {
    configurable: true,
    value: 1280,
  });
  defineGlobalProperty(window, "innerHeight", {
    configurable: true,
    value: 900,
  });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  defineGlobalProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: false,
      media: "",
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

describe("composer non-intrusive focus retention and top drag resize", () => {
  beforeEach(() => {
    mockDesktopEnvironment();
  });

  afterEach(() => {
    cleanup();
    clearChatUxPreferences();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("gently restores focus after sending and after an active reply completes when focus is on body or send button", async () => {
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

  it("never steals focus from the keyboard resize separator handle or composer buttons when a reply finishes", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const view = render(
      <MessageComposer
        agentWorking
        onSend={onSend}
        toolbarAddon={
          <button data-testid="toolbar-helper-btn" type="button">
            Helper
          </button>
        }
      />,
    );
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const handle = await screen.findByTestId("composer-resize-handle");
    const toolbarBtn = screen.getByTestId("toolbar-helper-btn");

    // 1. Keyboard focus on role="separator" resize handle stays untouched on reply_finished.
    handle.focus();
    expect(document.activeElement).toBe(handle);
    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "reply_finished" }),
    ).toBe(false);
    expect(
      canSafelyRestoreComposerFocus(textarea, { reason: "post_send" }),
    ).toBe(false);

    view.rerender(
      <MessageComposer
        agentWorking={false}
        onSend={onSend}
        toolbarAddon={
          <button data-testid="toolbar-helper-btn" type="button">
            Helper
          </button>
        }
      />,
    );
    expect(document.activeElement).toBe(handle);

    // 2. Focus on another composer toolbar button is also preserved when reply finishes.
    view.rerender(
      <MessageComposer
        agentWorking
        onSend={onSend}
        toolbarAddon={
          <button data-testid="toolbar-helper-btn" type="button">
            Helper
          </button>
        }
      />,
    );
    toolbarBtn.focus();
    view.rerender(
      <MessageComposer
        agentWorking={false}
        onSend={onSend}
        toolbarAddon={
          <button data-testid="toolbar-helper-btn" type="button">
            Helper
          </button>
        }
      />,
    );
    expect(document.activeElement).toBe(toolbarBtn);
  });

  it("never steals focus on room switch even if the previous room was working", () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const scopeA = { accountId: "a1", roomId: "room-a", tenantId: "t1" };
    const scopeB = { accountId: "a1", roomId: "room-b", tenantId: "t1" };
    const view = render(
      <MessageComposer agentWorking historyScope={scopeA} onSend={onSend} />,
    );
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    textarea.blur();
    expect(document.activeElement).toBe(document.body);

    view.rerender(
      <MessageComposer
        agentWorking={false}
        historyScope={scopeB}
        onSend={onSend}
      />,
    );
    expect(document.activeElement).toBe(document.body);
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

    // 3b. Unfocused browser window blocks focus restoration.
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    expect(canSafelyRestoreComposerFocus(textarea)).toBe(false);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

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

  it("ignores closed native [popover][role=dialog] elements (like ComposerNetwork) while blocking when open", async () => {
    const onSend = vi.fn().mockResolvedValue(undefined);
    const view = render(
      <div>
        <button
          aria-expanded="false"
          data-testid="network-popover-trigger"
          popoverTarget="composer-network-popover"
          type="button"
        >
          Network
        </button>
        <div
          aria-label="Network activity"
          data-testid="network-popover"
          id="composer-network-popover"
          popover="auto"
          role="dialog"
        >
          Network details
        </div>
        <MessageComposer
          agentWorking={false}
          initialValue="Hello with network popover"
          onSend={onSend}
        />
      </div>,
    );

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const sendBtn = screen.getByRole("button", { name: "Send message" });
    const trigger = screen.getByTestId("network-popover-trigger");
    const popover = screen.getByTestId("network-popover");

    // 1. Closed native [popover] in jsdom fallback (`aria-expanded="false"`):
    //    both post-send and reply-finished focus restoration MUST succeed!
    sendBtn.focus();
    fireEvent.click(sendBtn);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    textarea.blur();
    expect(document.activeElement).toBe(document.body);
    view.rerender(
      <div>
        <button
          aria-expanded="false"
          data-testid="network-popover-trigger"
          popoverTarget="composer-network-popover"
          type="button"
        >
          Network
        </button>
        <div
          aria-label="Network activity"
          data-testid="network-popover"
          id="composer-network-popover"
          popover="auto"
          role="dialog"
        >
          Network details
        </div>
        <MessageComposer agentWorking onSend={onSend} />
      </div>,
    );
    view.rerender(
      <div>
        <button
          aria-expanded="false"
          data-testid="network-popover-trigger"
          popoverTarget="composer-network-popover"
          type="button"
        >
          Network
        </button>
        <div
          aria-label="Network activity"
          data-testid="network-popover"
          id="composer-network-popover"
          popover="auto"
          role="dialog"
        >
          Network details
        </div>
        <MessageComposer agentWorking={false} onSend={onSend} />
      </div>,
    );
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    // 2. Native `:popover-open` path: closed -> allowed, open & visible -> blocked.
    textarea.blur();
    const origMatches = popover.matches.bind(popover);
    let popoverOpen = false;
    const matchesSpy = vi
      .spyOn(popover, "matches")
      .mockImplementation((selector) => {
        if (selector === ":popover-open") return popoverOpen;
        return origMatches(selector);
      });
    expect(canSafelyRestoreComposerFocus(textarea)).toBe(true);
    popoverOpen = true;
    popover.style.display = "block";
    expect(canSafelyRestoreComposerFocus(textarea)).toBe(false);

    // 3. Fallback path when `:popover-open` selector throws SyntaxError:
    //    closed (`aria-expanded="false"`) allows focus, open (`aria-expanded="true"`) blocks.
    matchesSpy.mockImplementation((selector) => {
      if (selector === ":popover-open") {
        throw new DOMException("Unsupported selector", "SyntaxError");
      }
      return origMatches(selector);
    });
    trigger.setAttribute("aria-expanded", "false");
    expect(canSafelyRestoreComposerFocus(textarea)).toBe(true);
    trigger.setAttribute("aria-expanded", "true");
    expect(canSafelyRestoreComposerFocus(textarea)).toBe(false);
    popover.style.display = "";
    matchesSpy.mockRestore();
  });

  it("resets active dragging state cleanly if the viewport narrows mid-drag and later widens back", async () => {
    let narrow = false;
    const narrowListeners = new Set<() => void>();
    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        addEventListener: (_type: string, cb: () => void) => {
          if (query.includes("max-width: 767px")) narrowListeners.add(cb);
        },
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches: query.includes("max-width: 767px") ? narrow : false,
        media: query,
        onchange: null,
        removeEventListener: (_type: string, cb: () => void) => {
          narrowListeners.delete(cb);
        },
        removeListener: vi.fn(),
      })),
    });

    render(<MessageComposer onSend={vi.fn()} />);
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const handle = await screen.findByTestId("composer-resize-handle");
    const releasePointerCapture = vi.fn();
    Object.defineProperty(handle, "hasPointerCapture", {
      configurable: true,
      value: () => true,
    });
    Object.defineProperty(handle, "releasePointerCapture", {
      configurable: true,
      value: releasePointerCapture,
    });
    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 500, 600, 80),
    );

    // Begin dragging on desktop without releasing the pointer.
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 500,
        pointerId: 7,
        pointerType: "mouse",
      });
      fireEvent.pointerMove(handle, {
        clientY: 410,
        pointerId: 7,
      });
    });
    expect(handle).toHaveAttribute("data-dragging", "true");
    expect(textarea.style.transition).toBe("none");

    // Narrow viewport below 768px mid-drag.
    act(() => {
      narrow = true;
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: 375,
      });
      window.dispatchEvent(new Event("resize"));
      for (const listener of narrowListeners) listener();
    });
    expect(screen.queryByTestId("composer-resize-handle")).toBeNull();
    expect(releasePointerCapture).toHaveBeenCalledWith(7);
    expect(textarea.style.transition).toBe("");

    // Widen back to desktop: handle remounts cleanly with NO stale dragging state.
    act(() => {
      narrow = false;
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: 1280,
      });
      window.dispatchEvent(new Event("resize"));
      for (const listener of narrowListeners) listener();
    });
    const restoredHandle = await screen.findByTestId("composer-resize-handle");
    expect(restoredHandle).not.toHaveAttribute("data-dragging");
    expect(readComposerCustomHeight()).toBeNull();
  });

  it("supports top-edge pointer drag resize, lostpointercapture cleanup, persistence, keyboard adjustment, and double-click auto reset", async () => {
    render(<MessageComposer onSend={vi.fn()} />);

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const handle = await screen.findByTestId("composer-resize-handle");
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
        pointerType: "mouse",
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

    // lostpointercapture mid-drag cleanly clears dragging state and restores transition.
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 500,
        pointerId: 9,
        pointerType: "mouse",
      });
      fireEvent.pointerMove(handle, {
        clientY: 420,
        pointerId: 9,
      });
    });
    expect(handle).toHaveAttribute("data-dragging", "true");
    expect(textarea.style.transition).toBe("none");

    // W3C Pointer Events spec: `lostpointercapture` bubbles.
    act(() => {
      const evt = new Event("lostpointercapture", { bubbles: true });
      Object.defineProperty(evt, "pointerId", { value: 9 });
      fireEvent(handle, evt);
    });
    expect(handle).not.toHaveAttribute("data-dragging");
    expect(textarea.style.transition).toBe("");
    expect(readComposerCustomHeight()).toBe(160);

    // Keyboard ArrowUp increases by 24px (160 -> 184).
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(readComposerCustomHeight()).toBe(184);
    expect(textarea.style.height).toBe("184px");

    // Clamps to 55% of viewport (495px) when dragged far upward.
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 500,
        pointerId: 2,
        pointerType: "mouse",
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

  it("clamps textarea height on viewport shrink/narrow, restores on widen, and reverts on drag cancel", async () => {
    render(<MessageComposer onSend={vi.fn()} />);
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const handle = await screen.findByTestId("composer-resize-handle");
    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 500, 600, 80),
    );

    // Drag up by 380px: 80 + 380 = 460px committed height.
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 500,
        pointerId: 1,
        pointerType: "mouse",
      });
      fireEvent.pointerMove(handle, { clientY: 120, pointerId: 1 });
      fireEvent.pointerUp(handle, { clientY: 120, pointerId: 1 });
    });
    expect(readComposerCustomHeight()).toBe(460);
    expect(textarea.style.height).toBe("460px");

    // Shorten the viewport 1280x900 -> 1280x400: clamps to 55% of 400 = 220px.
    act(() => {
      defineGlobalProperty(window, "innerHeight", {
        configurable: true,
        value: 400,
      });
      window.dispatchEvent(new Event("resize"));
    });
    expect(textarea.style.height).toBe("220px");

    // Narrow to 375x900: custom height no longer applies and the handle unmounts.
    act(() => {
      defineGlobalProperty(window, "innerHeight", {
        configurable: true,
        value: 900,
      });
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: 375,
      });
      window.dispatchEvent(new Event("resize"));
    });
    expect(textarea.style.height).toBe("");
    await waitFor(() =>
      expect(screen.queryByTestId("composer-resize-handle")).toBeNull(),
    );

    // Restore a desktop viewport: the stored 460px height reapplies.
    act(() => {
      defineGlobalProperty(window, "innerWidth", {
        configurable: true,
        value: 1280,
      });
      window.dispatchEvent(new Event("resize"));
    });
    expect(textarea.style.height).toBe("460px");
    const restoredHandle = await screen.findByTestId("composer-resize-handle");

    // A cancelled drag immediately reverts the inline height to the committed value.
    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 500, 600, 460),
    );
    act(() => {
      fireEvent.pointerDown(restoredHandle, {
        button: 0,
        clientY: 500,
        pointerId: 7,
        pointerType: "mouse",
      });
      fireEvent.pointerMove(restoredHandle, { clientY: 400, pointerId: 7 });
    });
    expect(textarea.style.height).toBe("495px");
    act(() => {
      fireEvent.pointerCancel(restoredHandle, { pointerId: 7 });
    });
    expect(textarea.style.height).toBe("460px");
    expect(readComposerCustomHeight()).toBe(460);
  });

  it("cancels an in-flight drag on Escape and never persists the cancelled height", async () => {
    render(<MessageComposer onSend={vi.fn()} />);
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const handle = await screen.findByTestId("composer-resize-handle");
    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 500, 600, 80),
    );
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 500,
        pointerId: 1,
        pointerType: "mouse",
      });
      fireEvent.pointerMove(handle, { clientY: 120, pointerId: 1 });
      fireEvent.pointerUp(handle, { clientY: 120, pointerId: 1 });
    });
    expect(readComposerCustomHeight()).toBe(460);
    expect(textarea.style.height).toBe("460px");

    vi.spyOn(textarea, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 500, 600, 460),
    );
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 500,
        pointerId: 7,
        pointerType: "mouse",
      });
      fireEvent.pointerMove(handle, { clientY: 620, pointerId: 7 });
    });
    expect(textarea.style.height).toBe("340px");

    fireEvent.keyDown(textarea, { key: "Escape", code: "Escape" });
    const heightAfterEscape = textarea.style.height;
    act(() => {
      fireEvent.pointerUp(handle, { clientY: 620, pointerId: 7 });
    });
    expect(heightAfterEscape).toBe("460px");
    expect(textarea.style.height).toBe("460px");
    expect(readComposerCustomHeight()).toBe(460);
  });

  it("rolls back pointercancel through shared textarea layout from auto and saved heights", async () => {
    const view = render(<MessageComposer onSend={vi.fn()} />);
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const handle = await screen.findByTestId("composer-resize-handle");
    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      get: () => 177,
    });
    fireEvent.change(textarea, {
      target: { value: "Draft\n".repeat(7) + "Draft" },
    });
    expect(textarea.style.height).toBe("177px");
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 500, 600, Number.parseFloat(textarea.style.height)),
    );
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 500,
        pointerId: 7,
        pointerType: "mouse",
      });
      fireEvent.pointerMove(handle, { clientY: 300, pointerId: 7 });
    });
    expect(textarea.style.height).toBe("377px");
    act(() => {
      fireEvent.pointerCancel(handle, { pointerId: 7 });
    });
    expect(textarea.style.height).toBe("177px");
    expect(textarea.style.maxHeight).toBe("");
    expect(readComposerCustomHeight()).toBeNull();
    view.unmount();

    writeComposerCustomHeight(72);
    render(<MessageComposer onSend={vi.fn()} />);
    const savedTextarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const savedHandle = await screen.findByTestId("composer-resize-handle");
    Object.defineProperty(savedTextarea, "scrollHeight", {
      configurable: true,
      get: () => 177,
    });
    fireEvent.change(savedTextarea, {
      target: { value: "Draft\n".repeat(7) + "Draft" },
    });
    expect(savedTextarea.style.height).toBe("72px");
    vi.spyOn(savedTextarea, "getBoundingClientRect").mockImplementation(
      () =>
        new DOMRect(0, 500, 600, Number.parseFloat(savedTextarea.style.height)),
    );
    act(() => {
      fireEvent.pointerDown(savedHandle, {
        button: 0,
        clientY: 500,
        pointerId: 7,
        pointerType: "mouse",
      });
      fireEvent.pointerMove(savedHandle, { clientY: 300, pointerId: 7 });
    });
    act(() => {
      fireEvent.pointerCancel(savedHandle, { pointerId: 7 });
    });
    expect(savedTextarea.style.height).toBe("72px");
    expect(savedTextarea.style.overflowY).toBe("auto");
    expect(readComposerCustomHeight()).toBe(72);
  });

  it("clamps textarea height immediately when the viewport shrinks during an active drag", async () => {
    render(<MessageComposer onSend={vi.fn()} />);
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    const handle = await screen.findByTestId("composer-resize-handle");
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 500, 600, Number.parseFloat(textarea.style.height)),
    );
    act(() => {
      fireEvent.pointerDown(handle, {
        button: 0,
        clientY: 500,
        pointerId: 7,
        pointerType: "mouse",
      });
      fireEvent.pointerMove(handle, { clientY: 112, pointerId: 7 });
    });
    expect(textarea.style.height).toBe("460px");
    expect(readComposerCustomHeight()).toBeNull();

    act(() => {
      defineGlobalProperty(window, "innerHeight", {
        configurable: true,
        value: 400,
      });
      window.dispatchEvent(new Event("resize"));
    });
    expect(textarea.style.height).toBe("220px");
    expect(textarea.style.maxHeight).toBe("220px");
    expect(readComposerCustomHeight()).toBeNull();
  });

  it("does not mount the drag resize handle or apply desktop custom height on coarse touch or narrow mobile viewports", () => {
    writeComposerCustomHeight(260);

    // 1. Coarse pointer device (e.g. tablet/phone).
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        addEventListener: vi.fn(),
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches: query.includes("pointer: coarse"),
        media: query,
        onchange: null,
        removeEventListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    });
    const first = render(<MessageComposer onSend={vi.fn()} />);
    expect(screen.queryByTestId("composer-resize-handle")).toBeNull();
    const firstTextarea = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    expect(firstTextarea.style.height).toBe("");
    first.unmount();

    // 2. Narrow mobile viewport (375px) even with fine pointer.
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 375,
    });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        addEventListener: vi.fn(),
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches: query.includes("max-width: 767px"),
        media: query,
        onchange: null,
        removeEventListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    });
    render(<MessageComposer onSend={vi.fn()} />);
    expect(screen.queryByTestId("composer-resize-handle")).toBeNull();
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
