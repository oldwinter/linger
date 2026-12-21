// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import { MessageComposer } from "../message-composer";
import {
  COMPOSER_UX_HEIGHT_STORAGE_KEY,
  getComposerCustomHeight,
  resetComposerUxPreferencesForTest,
} from "./composer-ux-preferences";

describe("Draggable Composer Resize Handle", () => {
  beforeEach(() => {
    localStorage.clear();
    resetComposerUxPreferencesForTest();
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 1000,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    resetComposerUxPreferencesForTest();
  });

  it("resizes via Pointer Capture drag, clamps to viewport ceiling, dynamically re-clamps on window resize, and resets on double-click", () => {
    render(<MessageComposer onSend={vi.fn()} resizable />);

    const handle = screen.getByTestId("composer-resize-handle");
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });

    expect(handle).toHaveAttribute("role", "separator");
    expect(handle).toHaveAttribute("aria-orientation", "horizontal");
    expect(handle).toHaveAttribute("aria-valuemin", "40");
    expect(handle).toHaveAttribute("aria-valuemax", "550"); // floor(1000 * 0.55)

    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    Object.defineProperty(handle, "setPointerCapture", {
      configurable: true,
      value: setPointerCapture,
    });
    Object.defineProperty(handle, "hasPointerCapture", {
      configurable: true,
      value: () => true,
    });
    Object.defineProperty(handle, "releasePointerCapture", {
      configurable: true,
      value: releasePointerCapture,
    });
    vi.spyOn(editor, "getBoundingClientRect").mockReturnValue({
      bottom: 800,
      height: 60,
      left: 0,
      right: 600,
      toJSON: () => ({}),
      top: 740,
      width: 600,
      x: 0,
      y: 740,
    });

    // Drag upward by 200px (60 + 200 = 260px).
    fireEvent.pointerDown(handle, {
      button: 0,
      clientY: 700,
      pointerId: 7,
      pointerType: "mouse",
    });
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    expect(handle).toHaveAttribute("data-dragging", "true");

    fireEvent.pointerMove(handle, { clientY: 500, pointerId: 7 });
    expect(editor.style.height).toBe("260px");
    expect(handle).toHaveAttribute("aria-valuenow", "260");

    // Drag way past ceiling -> clamped at floor(1000 * 0.55) = 550px.
    fireEvent.pointerMove(handle, { clientY: -200, pointerId: 7 });
    expect(editor.style.height).toBe("550px");

    // Settle back to 360px and release pointer.
    fireEvent.pointerMove(handle, { clientY: 400, pointerId: 7 });
    fireEvent.pointerUp(handle, { clientY: 400, pointerId: 7 });
    expect(releasePointerCapture).toHaveBeenCalledWith(7);
    expect(handle).not.toHaveAttribute("data-dragging");
    expect(getComposerCustomHeight()).toBe(360);
    expect(editor.style.height).toBe("360px");

    // Shrinking the browser window dynamically clamps height so the timeline is never crushed.
    act(() => {
      defineGlobalProperty(window, "innerHeight", {
        configurable: true,
        value: 500,
      });
      window.dispatchEvent(new Event("resize"));
    });
    expect(handle).toHaveAttribute("aria-valuemax", "275");
    expect(editor.style.height).toBe("275px");

    // Double-click clears custom height and restores auto-grow mode.
    fireEvent.doubleClick(handle);
    expect(getComposerCustomHeight()).toBeNull();
    expect(editor.style.height).toBe("");
    expect(handle).not.toHaveAttribute("data-custom-height");
  });

  it("supports keyboard stepping (ArrowUp/ArrowDown by 24px) and Home/Escape reset", () => {
    render(<MessageComposer onSend={vi.fn()} resizable />);

    const handle = screen.getByTestId("composer-resize-handle");
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });
    vi.spyOn(editor, "getBoundingClientRect").mockReturnValue({
      bottom: 800,
      height: 40,
      left: 0,
      right: 600,
      toJSON: () => ({}),
      top: 760,
      width: 600,
      x: 0,
      y: 760,
    });

    // ArrowUp increases by 24px (40 -> 64 -> 88).
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(getComposerCustomHeight()).toBe(64);
    expect(editor.style.height).toBe("64px");

    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(getComposerCustomHeight()).toBe(88);
    expect(editor.style.height).toBe("88px");

    // ArrowDown decreases by 24px (88 -> 64).
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(getComposerCustomHeight()).toBe(64);

    // Home resets to auto-grow mode.
    fireEvent.keyDown(handle, { key: "Home" });
    expect(getComposerCustomHeight()).toBeNull();
    expect(editor.style.height).toBe("");

    // Escape also resets to auto-grow mode.
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(getComposerCustomHeight()).toBe(64);
    fireEvent.keyDown(handle, { key: "Escape" });
    expect(getComposerCustomHeight()).toBeNull();
    expect(editor.style.height).toBe("");
  });

  it("synchronizes custom height updates across browser tabs via storage events", () => {
    render(<MessageComposer onSend={vi.fn()} resizable />);
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Message Room",
    });

    act(() => {
      const payload = JSON.stringify({ heightPx: 240, version: 1 });
      localStorage.setItem(COMPOSER_UX_HEIGHT_STORAGE_KEY, payload);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: COMPOSER_UX_HEIGHT_STORAGE_KEY,
          newValue: payload,
        }),
      );
    });

    expect(editor.style.height).toBe("240px");
  });
});
