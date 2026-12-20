import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseCheckOutput,
  parseTlaTsOutput,
  validateCheckResult,
} from "./formal/formal-gate.mjs";

const model = {
  expectedChecks: ["NoDeadlock", "CommittedEditsPreserved"],
  expectedToolVersion: "1.7.4",
};

describe("formal gate output contract", () => {
  it("extracts complete TLC metadata", () => {
    const result = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
PASS  NoDeadlock
PASS  CommittedEditsPreserved
Explored 438 distinct states (1,021 generated).
`);

    expect(result).toMatchObject({
      passed: ["NoDeadlock", "CommittedEditsPreserved"],
      incomplete: false,
      tool: { name: "TLC", version: "1.7.4" },
      states: { distinct: 438, generated: 1021 },
    });
    expect(validateCheckResult(model, { ...result, exitCode: 0 })).toEqual([]);
  });

  it("rejects skipped, missing, failed, and incomplete results", () => {
    const result = parseCheckOutput(`
Formal model (TLC v1.7.4)
PASS  NoDeadlock
tla-ts calls no CommittedEditsPreserved: its export was skipped
Explored 1 distinct states (1 generated).
`);

    expect(validateCheckResult(model, { ...result, exitCode: 0 })).toEqual([
      "output reports skipped or incomplete coverage",
      "missing PASS results: CommittedEditsPreserved",
    ]);
    expect(
      validateCheckResult(model, {
        ...result,
        exitCode: 1,
        states: undefined,
        tool: undefined,
      }),
    ).toEqual([
      "child exited with 1",
      "output reports skipped or incomplete coverage",
      "missing PASS results: CommittedEditsPreserved",
      "missing TLC tool/version metadata",
      "missing state-count metadata",
    ]);
  });

  it("extracts complete TLA-ts metadata", () => {
    const result = parseTlaTsOutput(`
TLC2 Version 0.0.22 (rev: tla-ts)
Model checking completed. No error has been found.
37 states generated, 26 distinct states found, 0 states left on queue.
`);

    expect(result).toMatchObject({
      complete: true,
      incomplete: false,
      tool: { name: "tla-ts", version: "0.0.22" },
      states: { generated: 37, distinct: 26, left: 0 },
    });
  });

  it("marks incomplete TLA-ts output when the queue or completion is missing", () => {
    const result = parseTlaTsOutput(`
TLC2 Version 0.0.22 (rev: tla-ts)
Error: Invariant is violated.
17 states generated, 17 distinct states found, 12 states left on queue.
`);

    expect(result.complete).toBe(false);
    expect(result.states).toEqual({ generated: 17, distinct: 17, left: 12 });
  });

  it("fails closed when a mutated TLA-ts model violates its invariant", () => {
    const directory = mkdtempSync(join(tmpdir(), "linger-tla-mutation-"));
    const modelPath = join(directory, "mutation.tla.ts");
    writeFileSync(
      modelPath,
      [
        "let safe = true;",
        "export function mutate() { safe = false; }",
        "export const Safety = () => safe;",
        "",
      ].join("\n"),
    );
    try {
      const tlaBinary = join(process.cwd(), "node_modules", ".bin", "tla");
      const child = spawnSync(
        tlaBinary,
        [modelPath, "-noTE", "-frame", "-seed", "20261219", "-fp", "29"],
        { encoding: "utf8" },
      );
      const output = `${child.stdout ?? ""}${child.stderr ?? ""}`;
      const result = parseTlaTsOutput(output);

      expect(child.status).not.toBe(0);
      expect(result.complete).toBe(false);
      expect(result.states?.generated).toBeGreaterThan(0);
      expect(output).toContain("Invariant Safety is violated");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
