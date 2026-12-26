import { describe, it } from "vitest";
import { TOOL_CALLING_REGRESSION_CASES } from "./pi-local-tool-calling-regression.mjs";

describe("20-case local-model Pi multi-turn tool calling regression suite", () => {
  for (const scenario of TOOL_CALLING_REGRESSION_CASES) {
    it(`[${scenario.id}] ${scenario.title}`, async () => {
      await scenario.run();
    });
  }
});
