import { fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";

import {
  isChatListToggleShortcut,
  useChatListToggleFocusBridge,
  useChatListToggleShortcut,
} from "./chat-list-toggle-focus-bridge";

function FocusBridgeFixture({
  secondaryOpen = true,
  toggleHidden = false,
  onToggle = vi.fn(),
}: {
  secondaryOpen?: boolean;
  toggleHidden?: boolean;
  onToggle?: () => void;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  useChatListToggleFocusBridge({
    anchorRef,
    enabled: true,
    toggleRef,
  });
  useChatListToggleShortcut(onToggle, { enabled: true, toggleRef });

  return (
    <div className="app-shell">
      <aside className="app-navigation">
        <nav className="app-primary-navigation">
          <button type="button">Primary First</button>
          <button type="button">Primary Last</button>
        </nav>
        <span
          aria-hidden="true"
          className="hidden"
          data-chat-list-toggle-focus-anchor=""
          ref={anchorRef}
        />
        {secondaryOpen ? (
          <div className="secondary-navigation-viewport" data-open="true">
            <button type="button">Secondary First</button>
          </div>
        ) : null}
      </aside>
      <div className="app-work-surface">
        <button type="button">Surface First</button>
        <button type="button">Surface Last</button>
      </div>
      <div className="app-shell-top-controls">
        <button
          data-testid="chat-list-toggle"
          onClick={onToggle}
          ref={toggleRef}
          style={toggleHidden ? { display: "none" } : undefined}
          tabIndex={-1}
          type="button"
        >
          Toggle Chat list
        </button>
      </div>
    </div>
  );
}

describe("chat-list-toggle focus bridge and shortcut (#622)", () => {
  it("bridges Tab and Shift+Tab between primary navigation and secondary navigation in visual order", () => {
    render(<FocusBridgeFixture secondaryOpen />);

    const primaryLast = screen.getByRole("button", { name: "Primary Last" });
    const secondaryFirst = screen.getByRole("button", {
      name: "Secondary First",
    });
    const toggle = screen.getByTestId("chat-list-toggle");

    expect(toggle.tabIndex).toBe(-1);

    // Forward Tab from Primary Last lands on portaled toggle.
    primaryLast.focus();
    const forwardToToggle = fireEvent.keyDown(primaryLast, { key: "Tab" });
    expect(forwardToToggle).toBe(false);
    expect(document.activeElement).toBe(toggle);

    // Forward Tab from toggle lands on Secondary First.
    const forwardToSecondary = fireEvent.keyDown(toggle, { key: "Tab" });
    expect(forwardToSecondary).toBe(false);
    expect(document.activeElement).toBe(secondaryFirst);

    // Backward Shift+Tab from Secondary First returns to toggle.
    const backwardToToggle = fireEvent.keyDown(secondaryFirst, {
      key: "Tab",
      shiftKey: true,
    });
    expect(backwardToToggle).toBe(false);
    expect(document.activeElement).toBe(toggle);

    // Backward Shift+Tab from toggle returns to Primary Last.
    const backwardToPrimary = fireEvent.keyDown(toggle, {
      key: "Tab",
      shiftKey: true,
    });
    expect(backwardToPrimary).toBe(false);
    expect(document.activeElement).toBe(primaryLast);
  });

  it("bridges directly into the work surface when the chat list is collapsed", () => {
    render(<FocusBridgeFixture secondaryOpen={false} />);

    const primaryLast = screen.getByRole("button", { name: "Primary Last" });
    const surfaceFirst = screen.getByRole("button", { name: "Surface First" });
    const toggle = screen.getByTestId("chat-list-toggle");

    primaryLast.focus();
    fireEvent.keyDown(primaryLast, { key: "Tab" });
    expect(document.activeElement).toBe(toggle);

    fireEvent.keyDown(toggle, { key: "Tab" });
    expect(document.activeElement).toBe(surfaceFirst);

    fireEvent.keyDown(surfaceFirst, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(toggle);
  });

  it("does not intercept Tab when the toggle is hidden (mobile or maximized panel)", () => {
    render(<FocusBridgeFixture secondaryOpen toggleHidden />);

    const primaryLast = screen.getByRole("button", { name: "Primary Last" });
    primaryLast.focus();
    const notPrevented = fireEvent.keyDown(primaryLast, { key: "Tab" });
    expect(notPrevented).toBe(true);
    expect(document.activeElement).toBe(primaryLast);
  });

  it("toggles on Cmd+\\ and Ctrl+\\ while ignoring unrelated or composing keystrokes", () => {
    const onToggle = vi.fn();
    render(<FocusBridgeFixture onToggle={onToggle} />);

    fireEvent.keyDown(window, { key: "\\", metaKey: true });
    expect(onToggle).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "\\", ctrlKey: true });
    expect(onToggle).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(window, { key: "\\", metaKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: "\\" });
    expect(onToggle).toHaveBeenCalledTimes(2);

    expect(
      isChatListToggleShortcut(
        new KeyboardEvent("keydown", { key: "\\", metaKey: true }),
      ),
    ).toBe(true);
    expect(
      isChatListToggleShortcut(
        new KeyboardEvent("keydown", {
          key: "\\",
          metaKey: true,
          isComposing: true,
        }),
      ),
    ).toBe(false);
  });
});
