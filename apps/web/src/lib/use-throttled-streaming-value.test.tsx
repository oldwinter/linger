import { StrictMode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  POWER_SAVING_STREAM_INTERVAL_MS,
  useThrottledStreamingValue,
} from "./use-throttled-streaming-value";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useThrottledStreamingValue", () => {
  it("passes through synchronously with zero timers and zero extra renders when inactive", () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const observed: string[] = [];

    function Harness({ text }: { readonly text: string }) {
      const value = useThrottledStreamingValue(text, false);
      observed.push(value);
      return <div data-testid="value">{value}</div>;
    }

    const { rerender } = render(
      <StrictMode>
        <Harness text="Chunk 0" />
      </StrictMode>,
    );
    expect(screen.getByTestId("value")).toHaveTextContent("Chunk 0");

    for (let step = 1; step <= 5; step += 1) {
      rerender(
        <StrictMode>
          <Harness text={`Chunk ${step}`} />
        </StrictMode>,
      );
      expect(screen.getByTestId("value")).toHaveTextContent(`Chunk ${step}`);
    }

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    // StrictMode invokes render twice per commit: 6 commits * 2 = 12 renders, zero extra effect renders.
    expect(observed).toHaveLength(12);
  });

  it("coalesces rapid updates over 200ms when active and flushes final value immediately on finish", () => {
    vi.useFakeTimers();

    function Harness({
      active,
      text,
    }: {
      readonly active: boolean;
      readonly text: string;
    }) {
      const value = useThrottledStreamingValue(
        text,
        active,
        POWER_SAVING_STREAM_INTERVAL_MS,
      );
      return <div data-testid="value">{value}</div>;
    }

    const { rerender } = render(
      <StrictMode>
        <Harness active text="T0" />
      </StrictMode>,
    );
    expect(screen.getByTestId("value")).toHaveTextContent("T0");

    // Rapid deltas within 200ms window stay coalesced at T0.
    act(() => {
      vi.advanceTimersByTime(50);
    });
    rerender(
      <StrictMode>
        <Harness active text="T1" />
      </StrictMode>,
    );
    act(() => {
      vi.advanceTimersByTime(50);
    });
    rerender(
      <StrictMode>
        <Harness active text="T2" />
      </StrictMode>,
    );
    expect(screen.getByTestId("value")).toHaveTextContent("T0");

    // Advancing past the 200ms window emits the latest coalesced value T2.
    act(() => {
      vi.advanceTimersByTime(110);
    });
    expect(screen.getByTestId("value")).toHaveTextContent("T2");

    // Another rapid delta arrives, then streaming finishes (active: true -> false).
    act(() => {
      vi.advanceTimersByTime(30);
    });
    rerender(
      <StrictMode>
        <Harness active text="T3-tail" />
      </StrictMode>,
    );
    expect(screen.getByTestId("value")).toHaveTextContent("T2");

    // Finishing flushes T3-final synchronously without waiting for any timer.
    rerender(
      <StrictMode>
        <Harness active={false} text="T3-final" />
      </StrictMode>,
    );
    expect(screen.getByTestId("value")).toHaveTextContent("T3-final");
  });
});
