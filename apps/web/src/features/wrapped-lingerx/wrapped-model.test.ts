import { describe, expect, it } from "vitest";

import {
  buildSampleWrappedSummary,
  normalizeWrappedSummary,
  type WrappedSummary,
} from "./wrapped-model";

describe("Wrapped wire normalization", () => {
  it("drops invalid records from every ranking and keeps valid neighbors", () => {
    const raw = buildSampleWrappedSummary(2026);
    const expected = normalizeWrappedSummary(raw);
    for (const rows of [
      raw.rhythm.topActions,
      raw.crew.topAgents,
      raw.localAutonomy.topModels,
      raw.localAutonomy.topAutomations,
      raw.localAutonomy.channelsUsed,
    ]) {
      (rows as unknown[]).unshift(null, false, 3, "bad", []);
    }
    expect(normalizeWrappedSummary(raw)).toEqual(expected);
  });

  it("keeps timeline positions and skips null names in nested arrays", () => {
    const raw = buildSampleWrappedSummary(2026);
    const summary = normalizeWrappedSummary({
      ...raw,
      meta: { ...raw.meta, availableYears: [null] },
      rhythm: { ...raw.rhythm, hourlyActivity: [null] },
      crew: {
        ...raw.crew,
        highlightRoom: {
          ...raw.crew.highlightRoom,
          agentNames: [null, "Scout"],
        },
        timelineLabels: [null, "02"],
        timelineCounts: [null, 8],
      },
    } as unknown as WrappedSummary);
    expect(summary.meta.availableYears).toEqual([2026]);
    expect(summary.rhythm.hourlyActivity[0]).toBe(0);
    expect(summary.crew.highlightRoom?.agentNames).toEqual(["Scout"]);
    expect(summary.crew.timelineLabels).toEqual(["01", "02"]);
    expect(summary.crew.timelineCounts).toEqual([0, 8]);
  });

  it("honors both explicit periods and falls back only for absent or invalid periods", () => {
    const year = buildSampleWrappedSummary(2026, "year");
    const month = buildSampleWrappedSummary(2026, "30d");
    expect(normalizeWrappedSummary(year, 2026, "30d").meta.period).toBe("year");
    expect(normalizeWrappedSummary(month, 2026, "year").meta.period).toBe(
      "30d",
    );
    expect(normalizeWrappedSummary(undefined, 2026, "30d").meta.period).toBe(
      "30d",
    );
    const invalid = { meta: { period: "other" } } as unknown as WrappedSummary;
    expect(normalizeWrappedSummary(invalid, 2026, "30d").meta.period).toBe(
      "30d",
    );
  });
});
