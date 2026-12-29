import { afterEach, expect, it, vi } from "vitest";

import { getPowerSavingMode, setPowerSavingMode } from "./power-saving";
import { navigationScrollBehavior } from "./scroll-behavior";

const initialPowerSaving = getPowerSavingMode();

afterEach(() => {
  setPowerSavingMode(initialPowerSaving);
  vi.unstubAllGlobals();
});

it("reads motion preferences at each navigation without remounting", () => {
  let reduced = false;
  vi.stubGlobal("window", {
    matchMedia: (query: string) => ({
      matches: reduced && query === "(prefers-reduced-motion: reduce)",
    }),
  });
  setPowerSavingMode(false);
  expect(navigationScrollBehavior()).toBe("smooth");
  reduced = true;
  expect(navigationScrollBehavior()).toBe("auto");
  reduced = false;
  setPowerSavingMode(true);
  expect(navigationScrollBehavior()).toBe("auto");
  setPowerSavingMode(false);
  expect(navigationScrollBehavior()).toBe("smooth");
});
