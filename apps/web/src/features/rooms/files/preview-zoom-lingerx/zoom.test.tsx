import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessageHtmlFragment } from "../../chat/message-html-fragment";
import { zoomMessage } from "./gestures";
import { PreviewZoom } from "./index";

describe("preview zoom", () => {
  it.each([375, 390])(
    "keeps the card outside the scaled content at %ipx",
    (width) => {
      render(
        <div style={{ width }}>
          <MessageHtmlFragment html="<input>" title="Narrow editor" />
        </div>,
      );
      const frame = screen.getByTitle<HTMLIFrameElement>("Narrow editor");
      const content = frame.parentElement!;
      const card = content.parentElement!;
      const win = frame.contentWindow;
      expect(card).toHaveClass("card-surface", "overflow-clip");
      expect(card).toHaveStyle({ width: "100%" });
      expect(frame).toHaveClass("w-full");
      expect(frame).not.toHaveClass("card-surface");
      for (const [deltaY, factor] of [
        [-800, 3],
        [800, 0.5],
      ] as const) {
        fireEvent.wheel(card, { ctrlKey: true, deltaY });
        expect(parseFloat(content.style.width) * factor).toBeCloseTo(100);
        expect(content.style.transform).toBe(`scale(${factor})`);
        expect(card.style.transform).toBe("");
        expect(parseFloat(card.style.height)).toBe(
          parseFloat(frame.style.height) * factor,
        );
        expect(frame.contentWindow).toBe(win);
      }
    },
  );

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
