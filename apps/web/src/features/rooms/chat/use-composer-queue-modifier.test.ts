// @vitest-environment jsdom
import { act, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import {
  composerQueueModifierLabel,
  composerQueueShortcutLabel,
  useComposerQueueModifier,
} from "./use-composer-queue-modifier";

const originalHiddenDescriptor = Object.getOwnPropertyDescriptor(
  Document.prototype,
  "hidden",
);

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
}

afterEach(() => {
  if (originalHiddenDescriptor) {
    Object.defineProperty(
      Document.prototype,
      "hidden",
      originalHiddenDescriptor,
    );
  }
  Reflect.deleteProperty(document, "hidden");
});

describe("useComposerQueueModifier", () => {
  it("tracks Meta and Control hold/release while enabled", () => {
    const { result } = renderHook(() => useComposerQueueModifier(true));
    expect(result.current).toBe(false);

    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(result.current).toBe(true);

    fireEvent.keyUp(window, { key: "Meta", metaKey: false });
    expect(result.current).toBe(false);

    fireEvent.keyDown(window, { ctrlKey: true, key: "Control" });
    expect(result.current).toBe(true);

    fireEvent.keyUp(window, { ctrlKey: false, key: "Control" });
    expect(result.current).toBe(false);
  });

  it("keeps held state until the second modifier releases when both Meta and Control are held", () => {
    const { result } = renderHook(() => useComposerQueueModifier(true));

    fireEvent.keyDown(window, { ctrlKey: true, key: "Meta", metaKey: true });
    expect(result.current).toBe(true);

    fireEvent.keyUp(window, { ctrlKey: true, key: "Meta", metaKey: false });
    expect(result.current).toBe(true);

    fireEvent.keyUp(window, { ctrlKey: false, key: "Control", metaKey: false });
    expect(result.current).toBe(false);
  });

  it("ignores Shift/Alt chords so screenshot or shortcut combos do not flash Queue mode", () => {
    const { result } = renderHook(() => useComposerQueueModifier(true));

    fireEvent.keyDown(window, { key: "Meta", metaKey: true, shiftKey: true });
    expect(result.current).toBe(false);

    fireEvent.keyDown(window, { altKey: true, key: "Meta", metaKey: true });
    expect(result.current).toBe(false);
  });

  it("resets immediately on window blur, visibilitychange (hidden), pagehide, and contextmenu", () => {
    const { result } = renderHook(() => useComposerQueueModifier(true));

    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(result.current).toBe(true);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(result.current).toBe(false);

    fireEvent.keyDown(window, { ctrlKey: true, key: "Control" });
    expect(result.current).toBe(true);
    setDocumentHidden(true);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe(false);
    setDocumentHidden(false);

    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(result.current).toBe(true);
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(result.current).toBe(false);

    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(result.current).toBe(true);
    act(() => {
      window.dispatchEvent(new MouseEvent("contextmenu"));
    });
    expect(result.current).toBe(false);
  });

  it("stays false when disabled and resets cleanly across enabled transitions", () => {
    const { rerender, result } = renderHook(
      ({ enabled }) => useComposerQueueModifier(enabled),
      { initialProps: { enabled: false } },
    );

    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(result.current).toBe(false);

    rerender({ enabled: true });
    expect(result.current).toBe(false);

    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(result.current).toBe(true);

    rerender({ enabled: false });
    expect(result.current).toBe(false);

    rerender({ enabled: true });
    expect(result.current).toBe(false);
  });

  it("formats macOS and non-macOS queue shortcut labels", () => {
    expect(composerQueueShortcutLabel(true)).toBe("⌘↵");
    expect(composerQueueShortcutLabel(false)).toBe("Ctrl+↵");
    expect(composerQueueModifierLabel(true)).toBe("⌘");
    expect(composerQueueModifierLabel(false)).toBe("Ctrl");
  });
});
