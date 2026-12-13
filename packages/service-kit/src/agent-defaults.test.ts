import { describe, expect, it } from "vitest";

import { chooseLocalAgentPlacement } from "./agent-defaults.js";

const model = (id: string, extra: object = {}) => ({
  id,
  allowed_reasoning_effort: ["low", "high"],
  ...extra,
});
const computer = (id: string, status: string, extra: object = {}) => ({
  computer_id: id,
  status,
  runtimes: [
    { type: "codex", status: "not_installed", models: [] },
    {
      type: "claude",
      status: "ready",
      models: [model("a"), model("b", { is_default: true })],
    },
  ],
  workspace_grants: [{ grant_id: `${id}-grant` }],
  ...extra,
});

describe("chooseLocalAgentPlacement", () => {
  it("picks the first online computer, a ready Runtime and its default model", () => {
    const placement = chooseLocalAgentPlacement([
      computer("old", "online", { upgrade_required: true }),
      computer("off", "offline"),
      computer("on", "online"),
    ]);
    expect(
      placement.computers.map(
        (item: { computer_id: string }) => item.computer_id,
      ),
    ).toEqual(["off", "on"]);
    expect(placement.computer?.computer_id).toBe("on");
    expect(placement.runtime?.type).toBe("claude");
    expect(placement.model?.id).toBe("b");
    expect(placement.effort).toBe("low");
    expect(placement.grantId).toBe("on-grant");
  });

  it("keeps what the user picked and only allowed efforts", () => {
    const placement = chooseLocalAgentPlacement(
      [computer("on", "online"), computer("desk", "offline")],
      {
        preferredComputerId: "desk",
        modelId: "a",
        effort: "high",
      },
    );
    expect(placement.computer?.computer_id).toBe("desk");
    expect(placement.model?.id).toBe("a");
    expect(placement.effort).toBe("high");
    expect(
      chooseLocalAgentPlacement([computer("on", "online")], {
        effort: "max",
      }).effort,
    ).toBe("low");
  });

  it("offers no models without a workspace grant", () => {
    const placement = chooseLocalAgentPlacement([
      computer("on", "online", { workspace_grants: [] }),
    ]);
    expect(placement.models).toEqual([]);
    expect(placement.model).toBeUndefined();
  });

  it("inherits preferred runtime, model, and effort over the first ready runtime", () => {
    const host = computer("on", "online", {
      runtimes: [
        {
          type: "pi",
          status: "ready",
          models: [
            model("Spark-X2.6-4B", {
              is_default: true,
              allowed_reasoning_effort: ["low", "medium"],
            }),
          ],
        },
        {
          type: "antigravity",
          status: "ready",
          models: [
            model("gemini-3-flash", {
              is_default: true,
              allowed_reasoning_effort: ["low", "medium", "high"],
            }),
            model("gemini-4-neon", {
              allowed_reasoning_effort: ["low", "medium", "high", "xhigh"],
            }),
          ],
        },
      ],
    });

    const inherited = chooseLocalAgentPlacement([host], {
      preferredRuntimeType: "antigravity",
      preferredModelId: "gemini-4-neon",
      preferredEffort: "xhigh",
    });
    expect(inherited.runtime?.type).toBe("antigravity");
    expect(inherited.model?.id).toBe("gemini-4-neon");
    expect(inherited.effort).toBe("xhigh");

    const explicitOverride = chooseLocalAgentPlacement([host], {
      preferredRuntimeType: "antigravity",
      preferredModelId: "gemini-4-neon",
      preferredEffort: "xhigh",
      runtimeType: "pi",
    });
    expect(explicitOverride.runtime?.type).toBe("pi");
    expect(explicitOverride.model?.id).toBe("Spark-X2.6-4B");
    expect(explicitOverride.effort).toBe("low");

    const modelOverride = chooseLocalAgentPlacement([host], {
      preferredRuntimeType: "antigravity",
      preferredModelId: "gemini-4-neon",
      preferredEffort: "xhigh",
      modelId: "gemini-3-flash",
    });
    expect(modelOverride.runtime?.type).toBe("antigravity");
    expect(modelOverride.model?.id).toBe("gemini-3-flash");
    expect(modelOverride.effort).toBe("low");
  });
});
