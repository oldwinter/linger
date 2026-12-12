import { describe, expect, it } from "vitest";

import { summarizeHerdrTerminals } from "./activity-summary.js";
import type { HerdrCoreTerminal } from "./types.js";

function makeTerminal(
  overrides: Partial<HerdrCoreTerminal> & { address: string },
): HerdrCoreTerminal {
  return {
    state: "live",
    cwd: "/repo",
    argv: ["claude"],
    labels: {},
    cols: 120,
    rows: 40,
    created_ms: 1000,
    ...overrides,
  };
}

describe("summarizeHerdrTerminals", () => {
  it("returns structured blocked-first terminals with remote machine metadata and clamped progress", () => {
    const summary = summarizeHerdrTerminals([
      makeTerminal({
        address: "builder-1",
        name: "builder",
        status: {
          state: "working",
          app: "Builder",
          detail: "Running desktop tests",
          progress: 42,
        },
      }),
      makeTerminal({
        address: "mac-mini/deploy-2",
        name: "deploy",
        status: {
          state: "blocked",
          app: "Release Ops",
          msg: "Waiting on approval",
        },
      }),
      makeTerminal({
        address: "idle-3",
        name: "idle",
        status: { state: "idle" },
      }),
      makeTerminal({
        address: "finished-4",
        state: "finished",
        status: { state: "working", app: "Old" },
      }),
    ]);

    expect(summary).toEqual({
      available: true,
      workingCount: 1,
      blockedCount: 1,
      primaryLabel: "Builder",
      terminals: [
        {
          address: "mac-mini/deploy-2",
          label: "Release Ops",
          status: "blocked",
          detail: "Waiting on approval",
          machine: "mac-mini",
          isRemote: true,
        },
        {
          address: "builder-1",
          label: "Builder",
          status: "working",
          detail: "Running desktop tests",
          isRemote: false,
          progress: 42,
        },
      ],
    });
  });

  it("omits terminals array when no terminals are working or blocked", () => {
    expect(
      summarizeHerdrTerminals([
        makeTerminal({ address: "idle-1", status: { state: "idle" } }),
      ]),
    ).toEqual({
      available: true,
      workingCount: 0,
      blockedCount: 0,
    });
  });
});
