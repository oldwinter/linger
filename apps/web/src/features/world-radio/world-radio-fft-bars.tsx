import { useEffect, useState } from "react";

import { readWorldRadioSpectrum4 } from "./store";

export interface WorldRadioFftBarsProps {
  readonly active: boolean;
}

const IDLE_BARS: readonly [number, number, number, number] = [0, 0, 0, 0];

/**
 * Real 4-bar FFT micro-waveform powered by AnalyserNode.
 * Strictly renders a flat quiet hairline when paused, muted, or reduced-motion.
 */
export function WorldRadioFftBars({ active }: WorldRadioFftBarsProps) {
  const [bars, setBars] =
    useState<readonly [number, number, number, number]>(IDLE_BARS);

  useEffect(() => {
    if (!active) {
      setBars(IDLE_BARS);
      return;
    }
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      setBars(IDLE_BARS);
      return;
    }

    let rafId = 0;
    let lastSample = 0;
    const loop = (now: number) => {
      if (now - lastSample >= 75) {
        lastSample = now;
        setBars(readWorldRadioSpectrum4());
      }
      rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [active]);

  const isIdle = !active || bars.every((v) => v <= 0.01);

  return (
    <span
      aria-hidden="true"
      className="wr-fft-bars"
      data-idle={isIdle ? "true" : "false"}
      data-testid="world-radio-fft-bars"
    >
      {bars.map((level, index) => (
        <span
          className="wr-fft-bar"
          key={index}
          style={{
            height: isIdle ? "2px" : `${Math.max(3, Math.round(level * 14))}px`,
          }}
        />
      ))}
    </span>
  );
}
