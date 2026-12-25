import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessageHtmlFragment } from "../../chat/message-html-fragment";
import { zoomMessage } from "./gestures";
import { PreviewZoom } from "./index";

describe("preview zoom", () => {
  it("preserves the live document and ignores other frame messages", () => {
    render(<MessageHtmlFragment html="<input>" title="Editor" />);
    const frame = screen.getByTitle<HTMLIFrameElement>("Editor");
    const win = frame.contentWindow;
    const source = frame.srcdoc;
    const set = vi.spyOn(frame, "setAttribute");
    const send = (from: Window | null) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: from,
            data: { type: zoomMessage, key: "+" },
          }),
        );
      });
    send(window);
    expect(screen.getByText("100%")).toBeVisible();
    send(win);
    expect(screen.getByText("110%")).toBeVisible();
    fireEvent.click(screen.getByText("110%"));
    expect(screen.getByText("100%")).toBeVisible();
    expect(screen.getByTitle("Editor")).toBe(frame);
    expect(frame.contentWindow).toBe(win);
    expect(frame.srcdoc).toBe(source);
    expect(set.mock.calls.some(([key]) => key.toLowerCase() === "srcdoc")).toBe(
      false,
    );
  });

  it("scopes shortcuts and pinch, clamps both ends, leaves regular scrolling alone", () => {
    render(
      <PreviewZoom>
        <input aria-label="Preview field" />
      </PreviewZoom>,
    );
    const field = screen.getByRole("textbox");
    fireEvent.keyDown(window, { key: "=", ctrlKey: true });
    expect(screen.getByText("100%")).toBeVisible();
    field.focus();
    fireEvent.keyDown(field, { key: "-", metaKey: true });
    expect(screen.getByText("90%")).toBeVisible();
    expect(fireEvent.wheel(field, { deltaY: -800 })).toBe(true);
    expect(fireEvent.wheel(field, { deltaY: -800, ctrlKey: true })).toBe(false);
    expect(screen.getByText("300%")).toBeVisible();
    fireEvent.wheel(field, { deltaY: 800, ctrlKey: true });
    expect(screen.getByText("50%")).toBeVisible();
    fireEvent.keyDown(field, { key: "0", ctrlKey: true });
    fireEvent(
      field,
      Object.assign(
        new Event("gesturechange", { bubbles: true, cancelable: true }),
        { scale: 1.5 },
      ),
    );
    expect(screen.getByText("150%")).toBeVisible();
  });
});
