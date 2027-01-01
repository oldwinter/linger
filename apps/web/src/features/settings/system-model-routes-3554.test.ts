import { describe, expect, it } from "vitest";

import type { TeamHubSystemModelRouteEffective } from "@/features/teamhub/teamhub-types";

import { formatSystemModelTarget } from "./system-model-routes-queries";

describe("Chaos QA #3554 P1-4: formatSystemModelTarget malformed field resilience", () => {
  it("degrades cleanly without throwing or rendering [object Object] when runtime_model, computer_name, or local_runtime_type are non-strings", () => {
    expect(formatSystemModelTarget(undefined, "Follow default")).toBeNull();

    const malformed = {
      computer_name: { bad: 1 },
      local_runtime_type: "codex",
      runtime_model: { bad: 1 },
    } as unknown as Pick<
      TeamHubSystemModelRouteEffective,
      "computer_name" | "local_runtime_type" | "runtime_model"
    >;

    const withoutComputer = formatSystemModelTarget(
      malformed,
      "Follow default",
    );
    expect(withoutComputer).toBe("Codex \u00b7 Follow default");
    expect(withoutComputer).not.toContain("[object Object]");

    const withComputer = formatSystemModelTarget(malformed, "Follow default", {
      includeComputer: true,
    });
    expect(withComputer).toBe("Codex \u00b7 Follow default");
    expect(withComputer).not.toContain("[object Object]");

    const malformedRuntime = {
      computer_name: 12345,
      local_runtime_type: { bad: 1 },
      runtime_model: ["not-a-string"],
    } as unknown as Pick<
      TeamHubSystemModelRouteEffective,
      "computer_name" | "local_runtime_type" | "runtime_model"
    >;

    const badRuntimeFormatted = formatSystemModelTarget(
      malformedRuntime,
      "Default model",
      { includeComputer: true },
    );
    expect(badRuntimeFormatted).toBe("Default model");
    expect(badRuntimeFormatted).not.toContain("[object Object]");

    const valid = formatSystemModelTarget(
      {
        computer_name: "  Mac mini QA  ",
        local_runtime_type: "codex",
        runtime_model: "  gpt-5.4  ",
      },
      "Follow default",
      { includeComputer: true },
    );
    expect(valid).toBe("Mac mini QA \u00b7 Codex \u00b7 gpt-5.4");
  });
});
