import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

interface WorkflowJob {
  name?: string;
  if?: string;
  "runs-on"?: unknown;
  needs?: string | string[];
  steps?: Array<{ name?: string; uses?: string; run?: string }>;
}

interface ParsedWorkflow {
  on?: Record<string, unknown>;
  jobs?: Record<string, WorkflowJob>;
}

function readWorkflow(relPath: string): ParsedWorkflow {
  return parseYaml(
    readFileSync(path.join(repoRoot, relPath), "utf8"),
  ) as ParsedWorkflow;
}

describe("Mobile CI iOS parity, CoreBridge AST guard & macOS lighthouse (C9-4)", () => {
  it("wires check-ios.sh and check-corebridge-drift.sh into Linux mobile-ci.yml on ubuntu-24.04", () => {
    const mobileCi = readWorkflow(".github/workflows/mobile-ci.yml");
    const parityJob = mobileCi.jobs?.["mobile-ios-and-bridge-parity"];
    expect(parityJob).toBeDefined();
    expect(parityJob?.["runs-on"]).toBe("ubuntu-24.04");
    expect(parityJob?.needs).toBe("changes");
    expect(String(parityJob?.if ?? "")).toContain(
      "needs.changes.outputs.mobile == 'true'",
    );
    const parityRuns = (parityJob?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(parityRuns).toContain("bash mobile/scripts/check-ios.sh");
    expect(parityRuns).toContain(
      "bash mobile/scripts/check-corebridge-drift.sh",
    );

    const pruneNeeds = mobileCi.jobs?.["prune-caches"]?.needs;
    const needsList = Array.isArray(pruneNeeds)
      ? pruneNeeds
      : pruneNeeds
        ? [pruneNeeds]
        : [];
    expect(needsList).toContain("mobile-ios-and-bridge-parity");
  });

  it("keeps the heavy macOS iOS lighthouse off pull_request triggers and validates it in check-workflows.sh", () => {
    const lighthouse = readWorkflow(
      ".github/workflows/mobile-ios-lighthouse.yml",
    );
    expect(lighthouse.on?.pull_request).toBeUndefined();
    expect(lighthouse.on?.push).toBeDefined();
    expect(lighthouse.on?.schedule).toBeDefined();
    expect(lighthouse.on?.workflow_dispatch).toBeDefined();

    const macJob = lighthouse.jobs?.["ios-macos-lighthouse"];
    expect(String(macJob?.["runs-on"] ?? "")).toContain("macos");
    const macRuns = (macJob?.steps ?? []).map((s) => s.run ?? "").join("\n");
    expect(macRuns).toContain("bash mobile/scripts/check-ios.sh");
    expect(macRuns).toContain("bash mobile/scripts/check-corebridge-drift.sh");
    expect(macRuns).toContain(
      "bash mobile/scripts/build-ios-corebridge.sh simulator",
    );
    expect(macRuns).toContain(
      "bash mobile/scripts/check-ios.sh --require-xcframework",
    );

    const checkWorkflows = readFileSync(
      path.join(repoRoot, "scripts/ci/check-workflows.sh"),
      "utf8",
    );
    expect(checkWorkflows).toContain(
      ".github/workflows/mobile-ios-lighthouse.yml",
    );
  });
});
