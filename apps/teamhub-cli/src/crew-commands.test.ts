import { describe, expect, it } from "vitest";
import type { CommandInputReader } from "./command-definition.js";
import { findCommand } from "./domain-commands.js";
import { parseArguments } from "./command-input.js";
import { resolveCommandApproval } from "./command-manifest.js";

const stubInput: CommandInputReader = {
  cwd: "/tmp",
  localPath: (source) => source,
  text: async () => "",
  json: async () => ({}),
};

describe("crew CLI commands", () => {
  it("registers crew status, diagnose, dry-run, and resolve without apply or undo", () => {
    expect(findCommand(["crew", "status"])?.toolName).toBe("get_crew_overview");
    expect(findCommand(["crew", "diagnose"])?.toolName).toBe("diagnose_crew");
    expect(findCommand(["crew", "dry-run"])?.toolName).toBe("dry_run_crew");
    expect(findCommand(["crew", "resolve"])?.toolName).toBe(
      "resolve_crew_route",
    );
    expect(findCommand(["crew", "apply"])).toBeUndefined();
    expect(findCommand(["crew", "undo"])).toBeUndefined();
  });

  it("resolves manifest approvals cleanly for AnotherMe built-in crew commands", () => {
    for (const sub of ["status", "diagnose", "dry-run", "resolve"]) {
      const def = findCommand(["crew", sub]);
      expect(def).toBeDefined();
      expect(resolveCommandApproval(def!)).toBe("allow");
    }
  });

  it("validates crew diagnose and dry-run flags strictly", async () => {
    const diagnose = findCommand(["crew", "diagnose"])!;
    const okArgs = parseArguments(
      [
        "--template",
        "expert_panel",
        "--focus",
        "Release review",
        "--window-days",
        "30",
      ],
      diagnose.options,
    );
    const normalized = await diagnose.normalize(okArgs, stubInput);
    expect(normalized.input).toEqual({
      template_lens: "expert_panel",
      focus_prompt: "Release review",
      window_days: 30,
    });

    await expect(
      diagnose.normalize(
        parseArguments(["--template", "invalid_lens"], diagnose.options),
        stubInput,
      ),
    ).rejects.toThrow();

    await expect(
      diagnose.normalize(
        parseArguments(["--window-days", "3"], diagnose.options),
        stubInput,
      ),
    ).rejects.toThrow();

    const dryRun = findCommand(["crew", "dry-run"])!;
    const dryArgs = parseArguments(
      [
        "--sample-request",
        "Prepare weekly release notes",
        "--suggestion-id",
        "csug_1",
        "--op",
        "op_1",
        "--op",
        "op_2",
      ],
      dryRun.options,
    );
    const normalizedDry = await dryRun.normalize(dryArgs, stubInput);
    expect(normalizedDry.input).toEqual({
      sample_request: "Prepare weekly release notes",
      suggestion_id: "csug_1",
      selected_operation_ids: ["op_1", "op_2"],
    });

    const wheelArgs = parseArguments(
      [
        "--template",
        "life_wheel",
        "--focus-area",
        "health",
        "--focus-area",
        "family",
        "--focus-area",
        "health",
      ],
      diagnose.options,
    );
    const normalizedWheel = await diagnose.normalize(wheelArgs, stubInput);
    expect(normalizedWheel.input).toEqual({
      template_lens: "life_wheel",
      focus_areas: ["health", "family"],
    });

    await expect(
      diagnose.normalize(
        parseArguments(["--focus-area", "not_a_domain"], diagnose.options),
        stubInput,
      ),
    ).rejects.toThrow();

    const dryWheelArgs = parseArguments(
      [
        "--sample-request",
        "Plan weekend family outing",
        "--suggestion-id",
        "csug_wheel_1",
        "--focus-area",
        "family",
      ],
      dryRun.options,
    );
    const normalizedDryWheel = await dryRun.normalize(dryWheelArgs, stubInput);
    expect(normalizedDryWheel.input).toEqual({
      sample_request: "Plan weekend family outing",
      suggestion_id: "csug_wheel_1",
      focus_areas: ["family"],
    });
  });

  it("accepts --crew-scenario on agent dispatch and task create", async () => {
    const dispatch = findCommand(["agent", "dispatch"])!;
    const dispatchNormalized = await dispatch.normalize(
      parseArguments(
        [
          "--agent-id",
          "actor_writer",
          "--content",
          "Draft weekly notes",
          "--crew-scenario",
          "cscn_release_1",
        ],
        dispatch.options,
      ),
      stubInput,
    );
    expect(dispatchNormalized.input).toMatchObject({
      agent_id: "actor_writer",
      crew_scenario_id: "cscn_release_1",
    });

    const taskCreate = findCommand(["task", "create"])!;
    const taskNormalized = await taskCreate.normalize(
      parseArguments(
        [
          "--name",
          "Weekly release",
          "--requirement",
          "Draft and verify release notes",
          "--crew-scenario",
          "cscn_release_1",
        ],
        taskCreate.options,
      ),
      stubInput,
    );
    expect(taskNormalized.input).toMatchObject({
      name: "Weekly release",
      crew_scenario_id: "cscn_release_1",
    });
  });
});
