import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ModalDialog } from "@/components/ui/modal-dialog";

import { Hint, HintCard } from "./computer-hint";

const originalInnerWidth = Object.getOwnPropertyDescriptor(
  window,
  "innerWidth",
);
const originalInnerHeight = Object.getOwnPropertyDescriptor(
  window,
  "innerHeight",
);
const originalClientWidth = Object.getOwnPropertyDescriptor(
  document.documentElement,
  "clientWidth",
);
const originalClientHeight = Object.getOwnPropertyDescriptor(
  document.documentElement,
  "clientHeight",
);

function restoreProperty(
  target: object,
  key: string,
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor);
  } else {
    delete (target as Record<string, unknown>)[key];
  }
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: height,
  });
  Object.defineProperty(document.documentElement, "clientWidth", {
    configurable: true,
    value: width,
  });
  Object.defineProperty(document.documentElement, "clientHeight", {
    configurable: true,
    value: height,
  });
}

function restoreViewport() {
  restoreProperty(window, "innerWidth", originalInnerWidth);
  restoreProperty(window, "innerHeight", originalInnerHeight);
  restoreProperty(document.documentElement, "clientWidth", originalClientWidth);
  restoreProperty(
    document.documentElement,
    "clientHeight",
    originalClientHeight,
  );
}

function mockRect(
  element: Element,
  rect: { left: number; top: number; width: number; height: number },
) {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    bottom: rect.top + rect.height,
    height: rect.height,
    left: rect.left,
    right: rect.left + rect.width,
    toJSON: () => ({}),
    top: rect.top,
    width: rect.width,
    x: rect.left,
    y: rect.top,
  });
}

describe("computer-hint viewport clamping, resize/scroll tracking, and Escape dismissal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    restoreViewport();
  });

  it("clamps floating Hint tooltips horizontally inside a 320px viewport for start, center, and end alignments", () => {
    setViewport(320, 640);

    // Right-edge start-aligned trigger would clip right without box-width clamping.
    const startView = render(
      <Hint align="start" floating text="Explanation near right edge">
        <button type="button">Right trigger</button>
      </Hint>,
    );
    const startTooltip = screen.getByRole("tooltip");
    const startTrigger = startTooltip.parentElement!;
    mockRect(startTrigger, { height: 24, left: 260, top: 200, width: 48 });
    mockRect(startTooltip, { height: 36, left: 0, top: 0, width: 220 });

    fireEvent.pointerEnter(startTrigger);
    const startLeft = Number.parseFloat(startTooltip.style.left);
    expect(startLeft).toBeGreaterThanOrEqual(12);
    expect(startLeft + 220).toBeLessThanOrEqual(320 - 12);
    startView.unmount();

    // Left-edge center-aligned trigger would clip left without box-width clamping.
    const centerView = render(
      <Hint align="center" floating text="Explanation near left edge">
        <button type="button">Left trigger</button>
      </Hint>,
    );
    const centerTooltip = screen.getByRole("tooltip");
    const centerTrigger = centerTooltip.parentElement!;
    mockRect(centerTrigger, { height: 24, left: 8, top: 200, width: 32 });
    mockRect(centerTooltip, { height: 36, left: 0, top: 0, width: 220 });

    fireEvent.pointerEnter(centerTrigger);
    const centerLeft = Number.parseFloat(centerTooltip.style.left);
    expect(centerLeft).toBe(12);
    expect(centerLeft + 220).toBeLessThanOrEqual(320 - 12);
    centerView.unmount();

    // Left-edge end-aligned trigger also stays inside the 12px margin.
    render(
      <Hint align="end" floating text="End-aligned near left edge">
        <button type="button">End trigger</button>
      </Hint>,
    );
    const endTooltip = screen.getByRole("tooltip");
    const endTrigger = endTooltip.parentElement!;
    mockRect(endTrigger, { height: 24, left: 20, top: 200, width: 40 });
    mockRect(endTooltip, { height: 36, left: 0, top: 0, width: 220 });

    fireEvent.pointerEnter(endTrigger);
    expect(Number.parseFloat(endTooltip.style.left)).toBe(12);
  });

  it("flips a top-placed floating Hint below the trigger when space above would clip and dismisses on Escape", () => {
    setViewport(360, 640);
    render(
      <Hint floating placement="top" text="Near the top bar">
        <button type="button">Top trigger</button>
      </Hint>,
    );
    const tooltip = screen.getByRole("tooltip");
    const trigger = tooltip.parentElement!;
    mockRect(trigger, { height: 28, left: 100, top: 10, width: 60 });
    mockRect(tooltip, { height: 40, left: 0, top: 0, width: 180 });

    fireEvent.pointerEnter(trigger);
    const top = Number.parseFloat(tooltip.style.top);
    expect(top).toBeGreaterThanOrEqual(10 + 28 + 6);
    expect(top + 40).toBeLessThanOrEqual(640 - 12);
    expect(tooltip).toHaveClass("group-hover/hint:visible");

    // Pressing Escape suppresses CSS hover/focus-visible reveal until pointer leaves.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(tooltip).not.toHaveClass("group-hover/hint:visible");
    expect(tooltip).not.toHaveClass("group-focus-visible/hint:visible");

    fireEvent.pointerLeave(trigger);
    expect(tooltip).toHaveClass("group-hover/hint:visible");
  });

  it("suppresses group-focus-within and group-hover classes on HintCard Escape dismissal across focusable, button-wrapped, and unpinned triggers", () => {
    setViewport(320, 640);
    const { unmount } = render(
      <HintCard
        align="start"
        content={
          <div>
            <span>Copy command instructions</span>
            <button type="button">Copy command</button>
          </div>
        }
        floating
        focusable
      >
        <span>Offline details</span>
      </HintCard>,
    );
    const card = screen
      .getByText("Copy command instructions")
      .closest("[data-hint-card]") as HTMLElement;
    const trigger = card.parentElement!;
    const copyBtn = screen.getByRole("button", { name: "Copy command" });
    mockRect(trigger, { height: 24, left: 220, top: 180, width: 80 });
    mockRect(card, { height: 96, left: 0, top: 0, width: 296 });

    // Tapping pins the card open and clamps its horizontal box inside 320px.
    fireEvent.pointerUp(trigger);
    expect(card).toHaveClass("visible");
    expect(card).toHaveClass("pointer-events-auto");
    expect(Number.parseFloat(card.style.left)).toBe(12);

    // Move focus onto the inner Copy button, then press Escape.
    copyBtn.focus();
    fireEvent.focus(copyBtn);
    fireEvent.keyDown(copyBtn, { key: "Escape" });

    // Card is hidden, non-interactive, and CSS focus-within/hover cannot keep it visible.
    expect(document.activeElement).toBe(trigger);
    expect(card).toHaveClass("pointer-events-none");
    expect(card).not.toHaveClass("visible");
    expect(card).not.toHaveClass("group-focus-within/hint-card:visible");
    expect(card).not.toHaveClass("group-hover/hint-card:visible");

    // Leaving focus restores reveal classes cleanly.
    fireEvent.blur(trigger, { relatedTarget: document.body });
    expect(card).toHaveClass("group-focus-within/hint-card:visible");
    expect(card).toHaveClass("group-hover/hint-card:visible");

    // Unpinned keyboard focus also dismisses cleanly on Escape.
    trigger.focus();
    fireEvent.focus(trigger);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(card).not.toHaveClass("group-focus-within/hint-card:visible");
    expect(card).toHaveClass("pointer-events-none");

    // Explicit trigger tap re-opens after dismissal.
    fireEvent.pointerUp(trigger);
    expect(card).toHaveClass("visible");
    expect(card).toHaveClass("pointer-events-auto");
    unmount();

    // Non-focusable HintCard wrapping a <button> also hides on Escape without leaving focus-within open.
    render(
      <HintCard content={<span>Terminal tool help</span>}>
        <button type="button">Tool trigger</button>
      </HintCard>,
    );
    const btn = screen.getByRole("button", { name: "Tool trigger" });
    const wrappedCard = screen
      .getByText("Terminal tool help")
      .closest("[data-hint-card]") as HTMLElement;
    btn.focus();
    fireEvent.focus(btn);
    fireEvent.keyDown(btn, { key: "Escape" });
    expect(document.activeElement).toBe(btn);
    expect(wrappedCard).not.toHaveClass("group-focus-within/hint-card:visible");
    expect(wrappedCard).toHaveClass("pointer-events-none");
  });

  it("keeps a dismissed HintCard hidden until both hover and focus have left, then reopens cleanly", () => {
    render(
      <HintCard content={<span>Sticky card body</span>} focusable>
        <span>Sticky card trigger</span>
      </HintCard>,
    );
    const card = screen
      .getByText("Sticky card body")
      .closest("[data-hint-card]") as HTMLElement;
    const trigger = card.parentElement!;

    // A mouse click leaves both hover and focus on the trigger.
    fireEvent.pointerEnter(trigger);
    fireEvent.focus(trigger);
    fireEvent.pointerUp(trigger);
    expect(card).toHaveClass("visible");

    // Escape hides the card even though hover and focus are still active.
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(card).not.toHaveClass("visible");
    expect(card).not.toHaveClass("group-focus-within/hint-card:visible");
    expect(card).not.toHaveClass("group-hover/hint-card:visible");

    // Moving the pointer away first must not resurrect it while focus remains.
    fireEvent.pointerLeave(trigger);
    expect(card).not.toHaveClass("group-focus-within/hint-card:visible");
    expect(card).not.toHaveClass("group-hover/hint-card:visible");
    expect(card).toHaveClass("pointer-events-none");

    // Only when focus leaves too does the dismissal clear.
    fireEvent.blur(trigger, { relatedTarget: document.body });
    expect(card).toHaveClass("group-focus-within/hint-card:visible");
    expect(card).toHaveClass("group-hover/hint-card:visible");

    // Re-focusing reopens the card, so Escape dismisses it again.
    trigger.focus();
    fireEvent.focus(trigger);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(card).not.toHaveClass("group-focus-within/hint-card:visible");

    // The symmetric order: tabbing away first must not resurrect it while the pointer still hovers.
    fireEvent.pointerEnter(trigger);
    fireEvent.focus(trigger);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(card).not.toHaveClass("group-hover/hint-card:visible");
    fireEvent.blur(trigger, { relatedTarget: document.body });
    expect(card).not.toHaveClass("group-hover/hint-card:visible");
    expect(card).not.toHaveClass("group-focus-within/hint-card:visible");

    // Leaving hover too clears the dismissal, and re-entering reopens.
    fireEvent.pointerLeave(trigger);
    expect(card).toHaveClass("group-hover/hint-card:visible");
    fireEvent.pointerEnter(trigger);
    expect(card).toHaveClass("group-hover/hint-card:visible");
  });

  it("keeps a dismissed Hint hidden until both hover and focus have left, then reopens cleanly", () => {
    render(
      <Hint floating text="Sticky tooltip">
        <button type="button">Sticky hover</button>
      </Hint>,
    );
    const tooltip = screen.getByRole("tooltip");
    const trigger = tooltip.parentElement!;

    // Hover and keyboard focus are both active.
    fireEvent.pointerEnter(trigger);
    fireEvent.focus(trigger);
    expect(tooltip).toHaveClass("group-hover/hint:visible");
    expect(tooltip).toHaveClass("group-focus-visible/hint:visible");

    // Escape hides the tooltip.
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(tooltip).not.toHaveClass("group-hover/hint:visible");
    expect(tooltip).not.toHaveClass("group-focus-visible/hint:visible");

    // Moving the pointer away first must not resurrect it while focus remains.
    fireEvent.pointerLeave(trigger);
    expect(tooltip).not.toHaveClass("group-hover/hint:visible");
    expect(tooltip).not.toHaveClass("group-focus-visible/hint:visible");

    // Only when focus leaves too does the dismissal clear.
    fireEvent.blur(trigger, { relatedTarget: document.body });
    expect(tooltip).toHaveClass("group-hover/hint:visible");
    expect(tooltip).toHaveClass("group-focus-visible/hint:visible");

    // Re-entering reopens the tooltip, so Escape dismisses it again.
    fireEvent.pointerEnter(trigger);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(tooltip).not.toHaveClass("group-hover/hint:visible");

    // The symmetric order: blurring first must not resurrect it while the pointer still hovers.
    fireEvent.pointerEnter(trigger);
    fireEvent.focus(trigger);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(tooltip).not.toHaveClass("group-hover/hint:visible");
    fireEvent.blur(trigger, { relatedTarget: document.body });
    expect(tooltip).not.toHaveClass("group-hover/hint:visible");
    expect(tooltip).not.toHaveClass("group-focus-visible/hint:visible");

    // Leaving hover too clears the dismissal, and re-entering reopens.
    fireEvent.pointerLeave(trigger);
    expect(tooltip).toHaveClass("group-hover/hint:visible");
  });

  it("consumes only the first Escape inside ModalDialog so the card dismisses first and the second Escape closes the dialog", () => {
    const onClose = vi.fn();
    render(
      <ModalDialog onClose={onClose} size="md" title="Computer details">
        <HintCard content={<span>Pinned card copy</span>} focusable>
          <span>Status</span>
        </HintCard>
      </ModalDialog>,
    );

    const card = screen
      .getByText("Pinned card copy")
      .closest("[data-hint-card]") as HTMLElement;
    const trigger = card.parentElement!;

    fireEvent.pointerUp(trigger);
    expect(card).toHaveClass("visible");

    // First Escape is consumed by HintCard and hides it completely.
    const firstEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    act(() => {
      trigger.dispatchEvent(firstEscape);
    });
    expect(firstEscape.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(card).not.toHaveClass("visible");
    expect(card).not.toHaveClass("group-focus-within/hint-card:visible");

    // Second Escape is not prevented by HintCard and reaches the dialog.
    const secondEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    act(() => {
      trigger.dispatchEvent(secondEscape);
    });
    expect(secondEscape.defaultPrevented).toBe(false);
  });

  it("re-clamps floating HintCard and Hint on viewport resize and capture-phase scroll, and cleans up listeners", () => {
    setViewport(1280, 800);
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const { unmount } = render(
      <div data-testid="scroll-box">
        <HintCard
          align="end"
          content={<span>Dynamic clamp body</span>}
          floating
          focusable
        >
          <span>Right-edge trigger</span>
        </HintCard>
      </div>,
    );

    const scrollBox = screen.getByTestId("scroll-box");
    const card = screen
      .getByText("Dynamic clamp body")
      .closest("[data-hint-card]") as HTMLElement;
    const trigger = card.parentElement!;

    let triggerRect = { height: 21, left: 1180, top: 200, width: 88 };
    let cardRect = { height: 96, left: 0, top: 0, width: 320 };
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({
      bottom: triggerRect.top + triggerRect.height,
      height: triggerRect.height,
      left: triggerRect.left,
      right: triggerRect.left + triggerRect.width,
      toJSON: () => ({}),
      top: triggerRect.top,
      width: triggerRect.width,
      x: triggerRect.left,
      y: triggerRect.top,
    }));
    vi.spyOn(card, "getBoundingClientRect").mockImplementation(() => ({
      bottom: cardRect.top + cardRect.height,
      height: cardRect.height,
      left: cardRect.left,
      right: cardRect.left + cardRect.width,
      toJSON: () => ({}),
      top: cardRect.top,
      width: cardRect.width,
      x: cardRect.left,
      y: cardRect.top,
    }));

    // Pin at 1280px desktop width.
    fireEvent.pointerUp(trigger);
    expect(Number.parseFloat(card.style.left)).toBe(948);
    expect(Number.parseFloat(card.style.top)).toBe(221);

    // Resize dynamically to 320px narrow viewport -> card re-clamps inside [12, 308].
    setViewport(320, 640);
    triggerRect = { height: 21, left: 190, top: 537, width: 110 };
    cardRect = { height: 96, left: 0, top: 0, width: 296 };
    fireEvent(window, new Event("resize"));
    expect(Number.parseFloat(card.style.left)).toBe(12);
    expect(card.style.maxWidth).toBe("296px");

    // Capture-phase scroll inside a nested container updates top coordinate to follow trigger.
    triggerRect = { height: 21, left: 190, top: 437, width: 110 };
    act(() => {
      scrollBox.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(Number.parseFloat(card.style.top)).toBe(458);

    // Unmount cleans up resize and capture-phase scroll listeners deterministically.
    unmount();
    expect(removeSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith(
      "scroll",
      expect.any(Function),
      true,
    );

    // Floating Hint also re-clamps on resize/scroll and cleans up on pointerLeave.
    removeSpy.mockClear();
    setViewport(1280, 800);
    const hintView = render(
      <div data-testid="hint-scroll-box">
        <Hint align="end" floating text="Floating tooltip">
          <button type="button">Hover me</button>
        </Hint>
      </div>,
    );
    const hintScrollBox = screen.getByTestId("hint-scroll-box");
    const tooltip = screen.getByRole("tooltip");
    const hintTrigger = tooltip.parentElement!;
    let hintTriggerRect = { height: 24, left: 1180, top: 200, width: 80 };
    vi.spyOn(hintTrigger, "getBoundingClientRect").mockImplementation(() => ({
      bottom: hintTriggerRect.top + hintTriggerRect.height,
      height: hintTriggerRect.height,
      left: hintTriggerRect.left,
      right: hintTriggerRect.left + hintTriggerRect.width,
      toJSON: () => ({}),
      top: hintTriggerRect.top,
      width: hintTriggerRect.width,
      x: hintTriggerRect.left,
      y: hintTriggerRect.top,
    }));
    mockRect(tooltip, { height: 36, left: 0, top: 0, width: 220 });

    fireEvent.pointerEnter(hintTrigger);
    expect(Number.parseFloat(tooltip.style.left)).toBe(1040);

    setViewport(320, 640);
    hintTriggerRect = { height: 24, left: 220, top: 240, width: 80 };
    fireEvent(window, new Event("resize"));
    expect(Number.parseFloat(tooltip.style.left)).toBe(80);

    hintTriggerRect = { height: 24, left: 220, top: 140, width: 80 };
    act(() => {
      hintScrollBox.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(Number.parseFloat(tooltip.style.top)).toBe(98);

    fireEvent.pointerLeave(hintTrigger);
    expect(removeSpy).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith(
      "scroll",
      expect.any(Function),
      true,
    );
    hintView.unmount();
  });
});
