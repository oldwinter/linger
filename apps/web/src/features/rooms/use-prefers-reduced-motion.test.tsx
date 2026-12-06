import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { usePrefersReducedMotion } from "./use-prefers-reduced-motion";

function Probe() {
  const reduced = usePrefersReducedMotion();
  return <span data-testid="reduced">{String(reduced)}</span>;
}

describe("usePrefersReducedMotion", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads the media query and updates when the preference changes", () => {
    let matches = false;
    const listeners = new Map<EventListenerOrEventListenerObject, () => void>();
    const mediaQuery: MediaQueryList = {
      addEventListener: (
        _type: string,
        listener: EventListenerOrEventListenerObject,
      ) => {
        if (typeof listener === "function") {
          listeners.set(listener, () => listener(new Event("change")));
        }
      },
      addListener: () => undefined,
      dispatchEvent: () => false,
      get matches() {
        return matches;
      },
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      removeEventListener: (
        _type: string,
        listener: EventListenerOrEventListenerObject,
      ) => {
        listeners.delete(listener);
      },
      removeListener: () => undefined,
    };
    vi.spyOn(window, "matchMedia").mockImplementation(() => mediaQuery);

    render(<Probe />);
    expect(screen.getByTestId("reduced")).toHaveTextContent("false");

    act(() => {
      matches = true;
      for (const notify of listeners.values()) notify();
    });
    expect(screen.getByTestId("reduced")).toHaveTextContent("true");
  });
});
