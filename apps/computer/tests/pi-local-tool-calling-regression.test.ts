import { describe, expect, it } from "vitest";
import {
  PI_MAX_INVALID_TOOL_CALL_RETRIES,
  TOOL_CALLING_REGRESSION_CASES,
  runPiLocalToolCallingRegressionSuite,
} from "./pi-local-tool-calling-regression.mjs";

describe("20-case local-model Pi multi-turn tool calling regression suite", () => {
  it("defines exactly 20 regression scenarios covering all required Phase 3 categories", () => {
    expect(TOOL_CALLING_REGRESSION_CASES).toHaveLength(20);
    expect(PI_MAX_INVALID_TOOL_CALL_RETRIES).toBe(2);

    const ids = new Set(TOOL_CALLING_REGRESSION_CASES.map((item) => item.id));
    expect(ids.size).toBe(20);

    const categories = new Set(
      TOOL_CALLING_REGRESSION_CASES.map((item) => item.category),
    );
    expect([...categories].sort()).toEqual([
      "cache_store_off",
      "deferred_mcp",
      "invalid_tool_call_retry",
      "markup_stripping",
      "scalar_coercion",
      "stringified_json",
      "validation_recovery",
    ]);
  });

  for (const scenario of TOOL_CALLING_REGRESSION_CASES) {
    it(`[${scenario.id}] ${scenario.title}`, async () => {
      await scenario.run();
    });
  }

  it("achieves 100% pass rate (>= 90% Phase 3 target) through the aggregate suite runner", async () => {
    const summary = await runPiLocalToolCallingRegressionSuite();
    expect(summary.total).toBe(20);
    expect(summary.passed).toBe(20);
    expect(summary.failed).toBe(0);
    expect(summary.passRate).toBe(1);
  });
});
