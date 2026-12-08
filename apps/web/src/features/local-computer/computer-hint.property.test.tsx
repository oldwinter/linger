import { act, cleanup, fireEvent, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { Hint, HintCard } from "./computer-hint";

// Covers commit 8530ed450 (computer-hint-floating-box-viewport-clamping).

const VIEWPORT_MARGIN_PX = 12;
const HINT_GAP_PX = 6;
const DEFAULT_HINT_WIDTH_PX = 240;
const DEFAULT_HINT_HEIGHT_PX = 36;
const DEFAULT_CARD_WIDTH_PX = 320;
const DEFAULT_CARD_HEIGHT_PX = 96;

function makeRect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    toJSON: () => ({}),
    top,
    width,
    x: left,
    y: top,
  };
}

describe("Hint and HintCard clampFloatingBox viewport invariants [8530ed450]", () => {
  const origInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
  const origInnerHeight = Object.getOwnPropertyDescriptor(
    window,
    "innerHeight",
  );
  const origClientWidth = Object.getOwnPropertyDescriptor(
    document.documentElement,
    "clientWidth",
  );
  const origClientHeight = Object.getOwnPropertyDescriptor(
    document.documentElement,
    "clientHeight",
  );

  afterEach(() => {
    cleanup();
    if (origInnerWidth) {
      Object.defineProperty(window, "innerWidth", origInnerWidth);
    }
    if (origInnerHeight) {
      Object.defineProperty(window, "innerHeight", origInnerHeight);
    }
    if (origClientWidth) {
      Object.defineProperty(
        document.documentElement,
        "clientWidth",
        origClientWidth,
      );
    } else {
      delete (document.documentElement as unknown as Record<string, unknown>)
        .clientWidth;
    }
    if (origClientHeight) {
      Object.defineProperty(
        document.documentElement,
        "clientHeight",
        origClientHeight,
      );
    } else {
      delete (document.documentElement as unknown as Record<string, unknown>)
        .clientHeight;
    }
  });

  function setViewport(
    innerWidth: number,
    innerHeight: number,
    clientWidth: number,
    clientHeight: number,
  ) {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: innerWidth,
      writable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: innerHeight,
      writable: true,
    });
    Object.defineProperty(document.documentElement, "clientWidth", {
      configurable: true,
      value: clientWidth,
    });
    Object.defineProperty(document.documentElement, "clientHeight", {
      configurable: true,
      value: clientHeight,
    });
  }

  it("clamps floating Hint boxes inside viewport margins and flips vertical placement when preferred side overflows", () => {
    const scenarioArb = fc.record({
      align: fc.constantFrom<"start" | "center" | "end">(
        "start",
        "center",
        "end",
      ),
      anchorHeight: fc.integer({ min: 4, max: 100 }),
      anchorLeft: fc.integer({ min: -300, max: 2000 }),
      anchorTop: fc.integer({ min: -300, max: 1400 }),
      anchorWidth: fc.integer({ min: 4, max: 300 }),
      clientHeight: fc.oneof(
        fc.constant(0),
        fc.integer({ min: 60, max: 1400 }),
      ),
      clientWidth: fc.oneof(fc.constant(0), fc.integer({ min: 60, max: 1800 })),
      innerHeight: fc.integer({ min: 60, max: 1400 }),
      innerWidth: fc.integer({ min: 60, max: 2000 }),
      panelHeight: fc.oneof(fc.constant(0), fc.integer({ min: 16, max: 400 })),
      panelWidth: fc.oneof(fc.constant(0), fc.integer({ min: 40, max: 500 })),
      placement: fc.constantFrom<"top" | "bottom">("top", "bottom"),
    });

    fc.assert(
      fc.property(scenarioArb, (s) => {
        cleanup();
        setViewport(s.innerWidth, s.innerHeight, s.clientWidth, s.clientHeight);

        const { container } = render(
          <Hint
            align={s.align}
            floating
            placement={s.placement}
            text="Helpful tooltip explanation"
          >
            <button type="button">Trigger</button>
          </Hint>,
        );

        const triggerWrapper = container.firstElementChild as HTMLElement;
        const tooltip =
          container.querySelector<HTMLElement>('[role="tooltip"]')!;

        const anchorRect = makeRect(
          s.anchorLeft,
          s.anchorTop,
          s.anchorWidth,
          s.anchorHeight,
        );
        const panelRect = makeRect(0, 0, s.panelWidth, s.panelHeight);
        triggerWrapper.getBoundingClientRect = () => anchorRect;
        tooltip.getBoundingClientRect = () => panelRect;

        act(() => {
          fireEvent.pointerEnter(triggerWrapper);
        });

        const left = Number.parseFloat(tooltip.style.left);
        const top = Number.parseFloat(tooltip.style.top);
        const maxWidth = Number.parseFloat(tooltip.style.maxWidth);

        const viewportWidth =
          s.clientWidth > 0
            ? Math.min(s.clientWidth, s.innerWidth)
            : s.innerWidth;
        const viewportHeight =
          s.clientHeight > 0
            ? Math.min(s.clientHeight, s.innerHeight)
            : s.innerHeight;

        const expectedMaxWidth = Math.max(
          120,
          Math.min(
            DEFAULT_HINT_WIDTH_PX,
            viewportWidth - VIEWPORT_MARGIN_PX * 2,
          ),
        );
        const measuredWidth =
          s.panelWidth > 0 ? s.panelWidth : DEFAULT_HINT_WIDTH_PX;
        const effectiveWidth = Math.min(measuredWidth, expectedMaxWidth);
        const effectiveHeight =
          s.panelHeight > 0 ? s.panelHeight : DEFAULT_HINT_HEIGHT_PX;

        expect(Number.isFinite(left)).toBe(true);
        expect(Number.isFinite(top)).toBe(true);
        expect(Number.isFinite(maxWidth)).toBe(true);
        expect(maxWidth).toBe(expectedMaxWidth);
        expect(maxWidth).toBeGreaterThanOrEqual(120);
        expect(left).toBeGreaterThanOrEqual(VIEWPORT_MARGIN_PX);
        expect(top).toBeGreaterThanOrEqual(VIEWPORT_MARGIN_PX);

        if (effectiveWidth <= viewportWidth - VIEWPORT_MARGIN_PX * 2) {
          expect(left + effectiveWidth).toBeLessThanOrEqual(
            viewportWidth - VIEWPORT_MARGIN_PX,
          );
        }
        if (effectiveHeight <= viewportHeight - VIEWPORT_MARGIN_PX * 2) {
          expect(top + effectiveHeight).toBeLessThanOrEqual(
            viewportHeight - VIEWPORT_MARGIN_PX,
          );
        }

        // Verify side-flipping when preferred side overflows while opposite fits
        const aboveTop = anchorRect.top - HINT_GAP_PX - effectiveHeight;
        const belowTop = anchorRect.bottom + HINT_GAP_PX;
        const fitsAbove = aboveTop >= VIEWPORT_MARGIN_PX;
        const fitsBelow =
          belowTop + effectiveHeight <= viewportHeight - VIEWPORT_MARGIN_PX;
        if (s.placement === "top" && !fitsAbove && fitsBelow) {
          expect(top).toBe(Math.max(VIEWPORT_MARGIN_PX, belowTop));
        }
        if (s.placement === "bottom" && !fitsBelow && fitsAbove) {
          expect(top).toBe(
            Math.min(
              aboveTop,
              Math.max(
                VIEWPORT_MARGIN_PX,
                viewportHeight - effectiveHeight - VIEWPORT_MARGIN_PX,
              ),
            ),
          );
        }
      }),
      { numRuns: 50 },
    );
  });

  it("clamps floating HintCard popovers inside viewport margins with 320px cap", () => {
    const scenarioArb = fc.record({
      align: fc.constantFrom<"start" | "end">("start", "end"),
      anchorHeight: fc.integer({ min: 8, max: 60 }),
      anchorLeft: fc.integer({ min: -200, max: 1800 }),
      anchorTop: fc.integer({ min: -200, max: 1200 }),
      anchorWidth: fc.integer({ min: 8, max: 200 }),
      innerHeight: fc.integer({ min: 80, max: 1200 }),
      innerWidth: fc.integer({ min: 80, max: 1800 }),
      panelHeight: fc.oneof(fc.constant(0), fc.integer({ min: 40, max: 300 })),
      panelWidth: fc.oneof(fc.constant(0), fc.integer({ min: 60, max: 450 })),
    });

    fc.assert(
      fc.property(scenarioArb, (s) => {
        cleanup();
        setViewport(s.innerWidth, s.innerHeight, 0, 0);

        const { container } = render(
          <HintCard align={s.align} content={<span>Run command</span>} floating>
            <button type="button">Card trigger</button>
          </HintCard>,
        );

        const triggerWrapper = container.firstElementChild as HTMLElement;
        const card = triggerWrapper.querySelector<HTMLElement>("span.fixed")!;
        triggerWrapper.getBoundingClientRect = () =>
          makeRect(s.anchorLeft, s.anchorTop, s.anchorWidth, s.anchorHeight);
        card.getBoundingClientRect = () =>
          makeRect(0, 0, s.panelWidth, s.panelHeight);

        act(() => {
          fireEvent.pointerEnter(triggerWrapper);
        });

        const left = Number.parseFloat(card.style.left);
        const top = Number.parseFloat(card.style.top);
        const maxWidth = Number.parseFloat(card.style.maxWidth);

        const expectedMaxWidth = Math.max(
          120,
          Math.min(
            DEFAULT_CARD_WIDTH_PX,
            s.innerWidth - VIEWPORT_MARGIN_PX * 2,
          ),
        );
        const effectiveWidth = Math.min(
          s.panelWidth > 0 ? s.panelWidth : DEFAULT_CARD_WIDTH_PX,
          expectedMaxWidth,
        );
        const effectiveHeight =
          s.panelHeight > 0 ? s.panelHeight : DEFAULT_CARD_HEIGHT_PX;

        expect(maxWidth).toBe(expectedMaxWidth);
        expect(left).toBeGreaterThanOrEqual(VIEWPORT_MARGIN_PX);
        expect(top).toBeGreaterThanOrEqual(VIEWPORT_MARGIN_PX);
        if (effectiveWidth <= s.innerWidth - VIEWPORT_MARGIN_PX * 2) {
          expect(left + effectiveWidth).toBeLessThanOrEqual(
            s.innerWidth - VIEWPORT_MARGIN_PX,
          );
        }
        if (effectiveHeight <= s.innerHeight - VIEWPORT_MARGIN_PX * 2) {
          expect(top + effectiveHeight).toBeLessThanOrEqual(
            s.innerHeight - VIEWPORT_MARGIN_PX,
          );
        }
      }),
      { numRuns: 30 },
    );
  });
});
