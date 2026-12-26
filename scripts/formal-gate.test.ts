import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadManifest,
  parseCheckOutput,
  parseMutationOutput,
  parseTlaTsOutput,
  runFormalGate,
  validateCheckResult,
  validateMutationResult,
} from "./formal/formal-gate.mjs";
import {
  buildBaseConfig,
  classifyTlcOutcome,
  configGaps,
  findZeroHitActions,
  parseTlcConfig,
  parseTlcCoverage,
  stripTlcComments,
} from "./formal/tlc-rules.mjs";
import {
  applyMutationReplacements,
  validateMutationsManifest,
} from "./formal/tlc-runner.mjs";

const model = {
  expectedChecks: ["NoDeadlock", "CommittedEditsPreserved"],
  expectedToolVersion: "1.7.4",
};

const VALID_PASS_TLC_OUTPUT = `
TLC2 Version 2.19 of 08 August 2024 (rev: 5a47802)
Running breadth-first search Model-Checking with fp 0 and seed 1 with 1 worker.
Model checking completed. No error has been found.
The coverage statistics at 2026-12-27 03:31:34
<Init line 10, col 1 to line 10, col 4 of module Sample>: 1:1
<StepA line 20, col 1 to line 20, col 5 of module Sample>: 5:12
<Stutter line 30, col 1 to line 30, col 7 of module Sample>: 0:4
<Safety line 40, col 1 to line 40, col 6 of module Sample>
End of statistics.
17 states generated, 6 distinct states found, 0 states left on queue.
Finished in 00s at (2026-12-27 03:31:34)
`;

describe("tlc-rules: parseTlcConfig and stripTlcComments", () => {
  it("strips line comments and nested block comments without mangling strings", () => {
    const raw = [
      "(* Outer comment (* nested (* deep *) still commented *) end *)",
      "SPECIFICATION Spec \\* trailing (* not a block comment",
      'CONSTANT Label = "(* keep \\* literal *)"',
      "INVARIANTS",
      "  (* inline comment *) InvOne",
      "  InvTwo \\* another comment",
      "CHECK_DEADLOCK FALSE",
      "CHECK_DEADLOCK",
      "  true",
    ].join("\n");

    const stripped = stripTlcComments(raw);
    expect(stripped).toContain('CONSTANT Label = "(* keep \\* literal *)"');
    expect(stripped).not.toContain("still commented");
    expect(stripped).not.toContain("not a block comment");

    const parsed = parseTlcConfig(raw);
    expect(parsed.invariants).toEqual(["InvOne", "InvTwo"]);
    expect(parsed.properties).toEqual([]);
    expect(parsed.hasSymmetry).toBe(false);
    expect(parsed.hasConstraint).toBe(false);
    expect(parsed.checkDeadlock).toBe(true);
    expect(parsed.rawDirectives.map((entry) => entry.keyword)).toEqual([
      "SPECIFICATION",
      "CONSTANT",
      "INVARIANTS",
      "CHECK_DEADLOCK",
      "CHECK_DEADLOCK",
    ]);
  });

  it("defaults CHECK_DEADLOCK to true when omitted and applies last value when repeated", () => {
    const omitted = parseTlcConfig("INIT Init\nNEXT Next\nINVARIANT Safe\n");
    expect(omitted.checkDeadlock).toBe(true);

    const lastFalse = parseTlcConfig(
      "SPECIFICATION Spec\nCHECK_DEADLOCK TRUE\nCHECK_DEADLOCK\n  false\n",
    );
    expect(lastFalse.checkDeadlock).toBe(false);

    const lastTrue = parseTlcConfig(
      "SPECIFICATION Spec\nCHECK_DEADLOCK false\nCHECK_DEADLOCK TRUE\n",
    );
    expect(lastTrue.checkDeadlock).toBe(true);
  });

  it("recognizes all TLC config directives across line breaks and preserves base config", () => {
    const cfg = [
      "INIT",
      "  Init",
      "NEXT",
      "  Next",
      "CONSTANTS",
      "  MaxEpoch = 2",
      "  Nodes = {n1, n2}",
      "SYMMETRY",
      "  Sym",
      "CONSTRAINT",
      "  StateBound",
      "ACTION_CONSTRAINTS",
      "  ActionBound",
      "PROPERTIES",
      "  EventuallyDone",
      "VIEW MyView",
      "ALIAS MyAlias",
      "POSTCONDITION PostCheck",
      "TERMINAL TermCheck",
      "CHECK_DEADLOCK FALSE",
    ].join("\n");

    const parsed = parseTlcConfig(cfg);
    expect(parsed.properties).toEqual(["EventuallyDone"]);
    expect(parsed.hasSymmetry).toBe(true);
    expect(parsed.hasConstraint).toBe(true);
    expect(parsed.checkDeadlock).toBe(false);
    expect(parsed.rawDirectives.map((entry) => entry.keyword)).toEqual([
      "INIT",
      "NEXT",
      "CONSTANTS",
      "SYMMETRY",
      "CONSTRAINT",
      "ACTION_CONSTRAINTS",
      "PROPERTIES",
      "VIEW",
      "ALIAS",
      "POSTCONDITION",
      "TERMINAL",
      "CHECK_DEADLOCK",
    ]);

    const base = buildBaseConfig(parsed);
    expect(base).toContain("INIT Init");
    expect(base).toContain("NEXT Next");
    expect(base).toContain("MaxEpoch = 2");
    expect(base).toContain("Nodes = {n1, n2}");
    expect(base).not.toContain("PROPERTIES");
    expect(base).not.toContain("CHECK_DEADLOCK");
  });
});

describe("tlc-rules: configGaps", () => {
  it("flags checks-nothing when invariants, properties, and deadlock are all off", () => {
    const parsed = parseTlcConfig("SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\n");
    expect(configGaps(parsed)).toEqual(["checks-nothing"]);
  });

  it("does not flag checks-nothing when deadlock checking remains enabled", () => {
    const parsed = parseTlcConfig("SPECIFICATION Spec\n");
    expect(configGaps(parsed)).toEqual([]);
  });

  it("flags liveness-under-symmetry whenever SYMMETRY and PROPERTY coexist", () => {
    const parsed = parseTlcConfig(
      "SPECIFICATION Spec\nSYMMETRY Sym\nPROPERTY Live\n",
    );
    expect(configGaps(parsed)).toEqual(["liveness-under-symmetry"]);
  });

  it("flags liveness-under-constraint only when noWarning suppresses TLC warnings", () => {
    const parsed = parseTlcConfig(
      "SPECIFICATION Spec\nACTION_CONSTRAINT Bound\nPROPERTY Live\n",
    );
    expect(configGaps(parsed, { noWarning: false })).toEqual([]);
    expect(configGaps(parsed, { noWarning: true })).toEqual([
      "liveness-under-constraint",
    ]);
  });
});

describe("tlc-rules: classifyTlcOutcome", () => {
  const safeConfig = parseTlcConfig(
    "SPECIFICATION Spec\nINVARIANT Safety\nCHECK_DEADLOCK TRUE\n",
  );

  it("returns PASS when all fail-closed conditions are satisfied", () => {
    const outcome = classifyTlcOutcome({
      stdout: VALID_PASS_TLC_OUTPUT,
      stderr: "",
      exitCode: 0,
      timedOut: false,
      parsedConfig: safeConfig,
      noWarning: false,
    });

    expect(outcome).toMatchObject({
      verdict: "PASS",
      exitCode: 0,
      generatedStates: 17,
      distinctStates: 6,
      leftOnQueue: 0,
      violatedChecks: [],
      uncheckedReasons: [],
      errorLines: [],
    });
    expect(outcome.coverage.hasCoverage).toBe(true);
    expect(outcome.coverage.actions).toHaveLength(3);
  });

  it("classifies invariant, deadlock, action-property, and temporal violations as COUNTEREXAMPLE (not ERROR)", () => {
    const invariantOut = classifyTlcOutcome({
      stdout: [
        "Error: Invariant ResidentHasAppliedChange is violated.",
        "Error: The behavior up to this point is:",
        "State 1: <Initial predicate>",
        "86 states generated, 52 distinct states found, 20 states left on queue.",
      ].join("\n"),
      exitCode: 12,
      parsedConfig: safeConfig,
    });
    expect(invariantOut.verdict).toBe("COUNTEREXAMPLE");
    expect(invariantOut.violatedChecks).toEqual(["ResidentHasAppliedChange"]);
    expect(invariantOut.errorLines).toEqual([]);

    const deadlockOut = classifyTlcOutcome({
      stdout: [
        "Error: Deadlock reached.",
        "Error: The behavior up to this point is:",
        "State 1: <Initial predicate>",
        "133 states generated, 77 distinct states found, 27 states left on queue.",
      ].join("\n"),
      exitCode: 11,
      parsedConfig: safeConfig,
    });
    expect(deadlockOut.verdict).toBe("COUNTEREXAMPLE");
    expect(deadlockOut.violatedChecks).toEqual(["NoDeadlock"]);
    expect(deadlockOut.errorLines).toEqual([]);

    const temporalOut = classifyTlcOutcome({
      stdout: [
        "Error: Temporal properties were violated.",
        "Error: The following behavior constitutes a counter-example:",
        "State 1: <Initial predicate>",
        "Back to state 1: <Stutter>",
        "40 states generated, 20 distinct states found, 0 states left on queue.",
      ].join("\n"),
      exitCode: 13,
      parsedConfig: safeConfig,
    });
    expect(temporalOut.verdict).toBe("COUNTEREXAMPLE");
    expect(temporalOut.violatedChecks).toEqual(["TemporalProperties"]);
    expect(temporalOut.errorLines).toEqual([]);

    const actionPropOut = classifyTlcOutcome({
      stdout: [
        "Error: Action property MonotonicEpoch is violated.",
        "Error: The behavior up to this point is:",
        "State 1: <Initial predicate>",
        "10 states generated, 5 distinct states found, 2 states left on queue.",
      ].join("\n"),
      exitCode: 12,
      parsedConfig: safeConfig,
    });
    expect(actionPropOut.verdict).toBe("COUNTEREXAMPLE");
    expect(actionPropOut.violatedChecks).toEqual(["MonotonicEpoch"]);
    expect(actionPropOut.errorLines).toEqual([]);
  });

  it("classifies real TLC errors and SANY error blocks as ERROR regardless of exit code", () => {
    const tlcError = classifyTlcOutcome({
      stdout: [
        VALID_PASS_TLC_OUTPUT,
        "Error: Evaluating invariant Safety failed due to undefined operator.",
      ].join("\n"),
      exitCode: 0,
      parsedConfig: safeConfig,
    });
    expect(tlcError.verdict).toBe("ERROR");
    expect(tlcError.errorLines).toContain(
      "Error: Evaluating invariant Safety failed due to undefined operator.",
    );

    const sanyError = classifyTlcOutcome({
      stdout: "",
      stderr: [
        "Semantic errors:",
        "*** Errors: 2",
        "Unknown operator: Foo",
      ].join("\n"),
      exitCode: 0,
      parsedConfig: safeConfig,
    });
    expect(sanyError.verdict).toBe("ERROR");
    expect(sanyError.errorLines).toContain("*** Errors: 2");

    const parseError = classifyTlcOutcome({
      stdout: "***Parse Error***\nEncountered EOF",
      exitCode: 150,
      parsedConfig: safeConfig,
    });
    expect(parseError.verdict).toBe("ERROR");
    expect(parseError.errorLines).toContain("***Parse Error***");
  });

  it("classifies every incomplete or unsound run as UNCHECKED with exact reason codes", () => {
    expect(
      classifyTlcOutcome({
        stdout: VALID_PASS_TLC_OUTPUT,
        exitCode: 0,
        timedOut: true,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["timeout"],
    });

    expect(
      classifyTlcOutcome({
        stdout: `Running Random Simulation with seed 1.\n${VALID_PASS_TLC_OUTPUT}`,
        exitCode: 0,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["simulation"],
    });

    expect(
      classifyTlcOutcome({
        stdout: `Running depth-first search Model-Checking.\n${VALID_PASS_TLC_OUTPUT}`,
        exitCode: 0,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["depth-first"],
    });

    expect(
      classifyTlcOutcome({
        stdout:
          "17 states generated, 6 distinct states found, 0 states left on queue.",
        exitCode: 0,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["not-completed"],
    });

    expect(
      classifyTlcOutcome({
        stdout: "Model checking completed. No error has been found.",
        exitCode: 0,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["not-counted"],
    });

    expect(
      classifyTlcOutcome({
        stdout: [
          "Model checking completed. No error has been found.",
          "17 states generated, 6 distinct states found, 3 states left on queue.",
        ].join("\n"),
        exitCode: 0,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["left-on-queue"],
    });

    expect(
      classifyTlcOutcome({
        stdout: [
          "Model checking completed. No error has been found.",
          "0 states generated, 0 distinct states found, 0 states left on queue.",
        ].join("\n"),
        exitCode: 0,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["zero-states"],
    });

    const emptyCfg = parseTlcConfig(
      "SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\n",
    );
    expect(
      classifyTlcOutcome({
        stdout: VALID_PASS_TLC_OUTPUT,
        exitCode: 0,
        parsedConfig: emptyCfg,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["checks-nothing"],
    });

    const symLiveCfg = parseTlcConfig(
      "SPECIFICATION Spec\nSYMMETRY Sym\nPROPERTY Live\n",
    );
    expect(
      classifyTlcOutcome({
        stdout: VALID_PASS_TLC_OUTPUT,
        exitCode: 0,
        parsedConfig: symLiveCfg,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["liveness-under-symmetry"],
    });

    expect(
      classifyTlcOutcome({
        stdout: [
          "Warning: Declaring symmetry during liveness checking is dangerous.",
          VALID_PASS_TLC_OUTPUT,
        ].join("\n"),
        exitCode: 0,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["liveness-under-symmetry"],
    });

    const constraintLiveCfg = parseTlcConfig(
      "SPECIFICATION Spec\nCONSTRAINT Bound\nPROPERTY Live\n",
    );
    expect(
      classifyTlcOutcome({
        stdout: VALID_PASS_TLC_OUTPUT,
        exitCode: 0,
        parsedConfig: constraintLiveCfg,
        noWarning: true,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["liveness-under-constraint"],
    });

    expect(
      classifyTlcOutcome({
        stdout: [
          "Warning: Declaring state or action constraints during liveness checking is dangerous.",
          VALID_PASS_TLC_OUTPUT,
        ].join("\n"),
        exitCode: 0,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["liveness-under-constraint"],
    });

    expect(
      classifyTlcOutcome({
        stdout: VALID_PASS_TLC_OUTPUT,
        exitCode: 1,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["failed-exit"],
    });
  });
});

describe("tlc-rules: parseTlcCoverage and findZeroHitActions", () => {
  it("parses the last coverage block and distinguishes 0:N (hit) from 0:0 (dead)", () => {
    const output = [
      "The coverage statistics at 2026-12-27 03:30:00",
      "<Init line 10, col 1 to line 10, col 4 of module Demo>: 1:1",
      "<DeadAction line 20, col 1 to line 20, col 10 of module Demo>: 0:0",
      "End of statistics.",
      "The coverage statistics at 2026-12-27 03:31:00",
      "<Init line 10, col 1 to line 10, col 4 of module Demo>: 1:1",
      "  line 11, col 3 to line 11, col 20 of module Demo: 1",
      "<ActiveAction line 15, col 1 to line 15, col 12 of module Demo>: 10:25",
      "<StutterAction line 18, col 1 to line 18, col 13 of module Demo>: 0:13",
      "<DeadAction line 20, col 1 to line 20, col 10 of module Demo>: 0:0",
      "<AllowedDead line 25, col 1 to line 25, col 11 of module Demo>: 0:0",
      "<SafetyInv line 30, col 1 to line 30, col 9 of module Demo>",
      "End of statistics.",
    ].join("\n");

    const coverage = parseTlcCoverage(output);
    expect(coverage.hasCoverage).toBe(true);
    expect(coverage.actions).toEqual([
      { name: "Init", module: "Demo", distinct: 1, total: 1 },
      { name: "ActiveAction", module: "Demo", distinct: 10, total: 25 },
      { name: "StutterAction", module: "Demo", distinct: 0, total: 13 },
      { name: "DeadAction", module: "Demo", distinct: 0, total: 0 },
      { name: "AllowedDead", module: "Demo", distinct: 0, total: 0 },
    ]);

    expect(findZeroHitActions(coverage)).toEqual(["DeadAction", "AllowedDead"]);
    expect(findZeroHitActions(coverage, ["AllowedDead"])).toEqual([
      "DeadAction",
    ]);
    expect(findZeroHitActions(coverage, ["DeadAction", "AllowedDead"])).toEqual(
      [],
    );
  });
});

describe("mutations manifest validation and replacement matching", () => {
  it("validates both repository mutations.json manifests against their real .cfg and .tla files", () => {
    const manifest = loadManifest();
    for (const entry of manifest.models) {
      expect(entry.mutations).toBeTruthy();
      const cfgText = readFileSync(join(process.cwd(), entry.config), "utf8");
      const parsedCfg = parseTlcConfig(cfgText);
      const mutationsManifest = JSON.parse(
        readFileSync(join(process.cwd(), entry.mutations), "utf8"),
      );
      expect(
        validateMutationsManifest(mutationsManifest, parsedCfg),
        `${entry.id} mutations.json validation`,
      ).toEqual([]);

      const specPath = join(
        process.cwd(),
        entry.skill,
        `${mutationsManifest.module}.tla`,
      );
      const specText = readFileSync(specPath, "utf8");
      for (const mutation of mutationsManifest.mutations) {
        const mutated = applyMutationReplacements(specText, mutation);
        expect(mutated).not.toBe(specText);
      }
    }
  });

  it("rejects malformed mutation manifests and stale or ambiguous replacement patterns", () => {
    const parsedCfg = parseTlcConfig(
      "SPECIFICATION Spec\nINVARIANT Safety\nCHECK_DEADLOCK TRUE\n",
    );
    const badManifest = {
      schemaVersion: 2,
      mutations: [
        {
          id: "dup",
          description: "first",
          expectedViolation: "NonExistentInv",
          defaultCounterexample: true,
          replacements: [{ find: "x", replace: "x" }],
        },
        {
          id: "dup",
          description: "",
          expectedViolation: "Safety",
          defaultCounterexample: true,
          replacements: [],
        },
      ],
    };
    const errors = validateMutationsManifest(badManifest, parsedCfg);
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("unsupported mutations schemaVersion"),
        expect.stringContaining("not enabled in the model .cfg"),
        expect.stringContaining("is a no-op"),
        expect.stringContaining('duplicate mutation id "dup"'),
        expect.stringContaining("requires a non-empty string description"),
        expect.stringContaining("requires a non-empty replacements array"),
        expect.stringContaining("defaultCounterexample entries"),
      ]),
    );

    expect(() =>
      applyMutationReplacements("Init == x = 0\nNext == x' = 1\n", {
        id: "stale",
        replacements: [{ find: "DOES_NOT_EXIST", replace: "" }],
      }),
    ).toThrow(/matched 0 time\(s\)/);

    expect(() =>
      applyMutationReplacements("A == x = 0\nB == x = 0\n", {
        id: "ambiguous",
        replacements: [{ find: "x = 0", replace: "x = 1" }],
      }),
    ).toThrow(/matched 2 time\(s\)/);
  });
});

describe("formal gate output contract", () => {
  it("extracts complete TLC metadata including queue count, coverage, and verdict", () => {
    const result = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
PASS  NoDeadlock
PASS  CommittedEditsPreserved
Explored 438 distinct states (1,021 generated, 0 left on queue).
Coverage: 25/25 actions hit (0 dead actions).
Verdict: PASS
`);

    expect(result).toMatchObject({
      passed: ["NoDeadlock", "CommittedEditsPreserved"],
      incomplete: false,
      unchecked: false,
      verdict: "PASS",
      tool: { name: "TLC", version: "1.7.4" },
      states: { distinct: 438, generated: 1021, left: 0 },
      actionCoverage: { hit: 25, total: 25, dead: 0 },
    });
    expect(validateCheckResult(model, { ...result, exitCode: 0 })).toEqual([]);
  });

  it("rejects UNCHECKED, ERROR, non-empty queue, missing queue count, zero states, and dead actions", () => {
    const unchecked = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
UNCHECKED FormalModel (timeout)
Verdict: UNCHECKED
`);
    expect(validateCheckResult(model, { ...unchecked, exitCode: 2 })).toEqual(
      expect.arrayContaining([
        "child exited with 2",
        "checker returned UNCHECKED verdict",
      ]),
    );

    const nonEmptyQueue = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
PASS  NoDeadlock
PASS  CommittedEditsPreserved
Explored 438 distinct states (1,021 generated, 4 left on queue).
Coverage: 24/25 actions hit (1 dead actions).
Verdict: PASS
`);
    expect(
      validateCheckResult(model, { ...nonEmptyQueue, exitCode: 0 }),
    ).toEqual(["state queue is not empty: 4", "dead actions detected: 1"]);

    const missingQueue = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
PASS  NoDeadlock
PASS  CommittedEditsPreserved
Explored 438 distinct states (1,021 generated).
Verdict: PASS
`);
    expect(
      validateCheckResult(model, { ...missingQueue, exitCode: 0 }),
    ).toEqual(["state queue is not empty: missing"]);

    const errored = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
ERROR FormalModel (TLC exit 150)
Verdict: ERROR
`);
    expect(validateCheckResult(model, { ...errored, exitCode: 2 })).toEqual(
      expect.arrayContaining(["checker returned ERROR verdict"]),
    );
  });

  it("rejects skipped, missing, failed, and incomplete results", () => {
    const result = parseCheckOutput(`
Formal model (TLC v1.7.4)
PASS  NoDeadlock
tla-ts calls no CommittedEditsPreserved: its export was skipped
Explored 1 distinct states (1 generated, 0 left on queue).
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

  it("validates mutation runner output and rejects surviving or missing mutations", () => {
    const okOutput = [
      "DocumentDurability mutations (TLC v1.7.4, 2 mutation(s))",
      "KILLED  m1 -> ResidentHasAppliedChange (COUNTEREXAMPLE, 52 distinct states, 7 steps)",
      "KILLED  m2 -> NoDeadlock (COUNTEREXAMPLE, 77 distinct states, 7 steps)",
      "Killed 2/2 mutations.",
    ].join("\n");
    const parsedOk = parseMutationOutput(okOutput);
    expect(
      validateMutationResult(
        { id: "document-durability" },
        { ...parsedOk, exitCode: 0 },
        ["m1", "m2"],
      ),
    ).toEqual([]);

    const badOutput = [
      "DocumentDurability mutations (TLC v1.7.4, 2 mutation(s))",
      "KILLED  m1 -> ResidentHasAppliedChange (COUNTEREXAMPLE, 52 distinct states, 7 steps)",
      "FAILED  m2: expected COUNTEREXAMPLE (NoDeadlock), got PASS (mutation passed)",
      "Killed 1/2 mutations.",
    ].join("\n");
    const parsedBad = parseMutationOutput(badOutput);
    expect(
      validateMutationResult(
        { id: "document-durability" },
        { ...parsedBad, exitCode: 1 },
        ["m1", "m2"],
      ),
    ).toEqual(
      expect.arrayContaining([
        "mutation child exited with 1",
        expect.stringContaining("mutation m2 failed"),
        "only 1/2 mutations were killed",
        "missing KILLED results for mutations: m2",
      ]),
    );
  });

  it("preserves backward-compatible FORMAL_GATE_REPORT JSON shape and fails closed on UNCHECKED", async () => {
    const directory = mkdtempSync(join(tmpdir(), "linger-formal-report-"));
    const okScript = join(directory, "ok-check.mjs");
    const uncheckedScript = join(directory, "unchecked-check.mjs");
    const mutationsPath = join(directory, "mutations.json");
    const reportPath = join(directory, "report.json");

    writeFileSync(
      mutationsPath,
      JSON.stringify({
        schemaVersion: 1,
        module: "Demo",
        mutations: [
          {
            id: "m1",
            description: "break safety",
            expectedViolation: "Safety",
            replacements: [{ find: "a", replace: "b" }],
          },
        ],
      }),
    );
    writeFileSync(
      okScript,
      [
        'if (process.argv.includes("--mutate")) {',
        '  console.log("Demo mutations (TLC v1.7.4, 1 mutation(s))");',
        '  console.log("KILLED  m1 -> Safety (COUNTEREXAMPLE, 5 distinct states, 3 steps)");',
        '  console.log("Killed 1/1 mutations.");',
        "} else {",
        '  console.log("Demo (TLC v1.7.4, 1 invariant(s) + NoDeadlock)");',
        '  console.log("PASS  NoDeadlock");',
        '  console.log("PASS  Safety");',
        '  console.log("Explored 12 distinct states (20 generated, 0 left on queue).");',
        '  console.log("Coverage: 4/4 actions hit (0 dead actions).");',
        '  console.log("Verdict: PASS");',
        "}",
      ].join("\n"),
    );
    writeFileSync(
      uncheckedScript,
      [
        'console.log("Demo (TLC v1.7.4, 1 invariant(s) + NoDeadlock)");',
        'console.error("UNCHECKED Demo (left-on-queue)");',
        'console.log("Explored 12 distinct states (20 generated, 5 left on queue).");',
        'console.log("Verdict: UNCHECKED");',
        "process.exitCode = 2;",
      ].join("\n"),
    );

    try {
      const baseManifest = {
        schemaVersion: 1,
        checker: {
          name: "TLC",
          version: "1.7.4",
          seed: "deterministic-bfs",
          tracePolicy: "temporary-workspace-equivalent-to-noGenerateSpecTE",
        },
        tlaTs: {
          package: "tla",
          version: "0.0.22",
          seed: 20261219,
          fingerprintPolynomial: 29,
          models: [],
        },
        models: [
          {
            id: "demo",
            skill: ".agents/skills/demo",
            script: okScript,
            mutations: mutationsPath,
            runMutationsInDefaultGate: true,
            expectedChecks: ["NoDeadlock", "Safety"],
          },
        ],
      };

      const passRun = await runFormalGate({
        manifest: baseManifest,
        reportPath,
      });
      expect(passRun.ok).toBe(true);
      const written = JSON.parse(readFileSync(reportPath, "utf8"));
      expect(written).toMatchObject({
        schemaVersion: 1,
        checker: baseManifest.checker,
        tlaTs: baseManifest.tlaTs,
        tlaTsModels: [],
      });
      expect(written.models[0]).toMatchObject({
        id: "demo",
        skill: ".agents/skills/demo",
        tool: { name: "TLC", version: "1.7.4" },
        seed: "deterministic-bfs",
        states: { distinct: 12, generated: 20, left: 0 },
        leftOnQueue: 0,
        verdict: "PASS",
        actionCoverage: { hit: 4, total: 4, dead: 0 },
        expectedChecks: ["NoDeadlock", "Safety"],
        passedChecks: ["NoDeadlock", "Safety"],
        coverage: "complete",
        errors: [],
        exitCode: 0,
      });
      expect(written.mutationChecks[0]).toMatchObject({
        id: "demo",
        expectedMutations: 1,
        killedMutations: 1,
        verdict: "PASS",
        errors: [],
        exitCode: 0,
      });

      const failRun = await runFormalGate({
        manifest: {
          ...baseManifest,
          models: [
            {
              ...baseManifest.models[0],
              script: uncheckedScript,
              runMutationsInDefaultGate: false,
            },
          ],
        },
      });
      expect(failRun.ok).toBe(false);
      expect(failRun.report.models[0]).toMatchObject({
        verdict: "UNCHECKED",
        leftOnQueue: 5,
        coverage: "incomplete",
        exitCode: 2,
      });
      expect(failRun.report.models[0].errors).toEqual(
        expect.arrayContaining([
          "checker returned UNCHECKED verdict",
          "state queue is not empty: 5",
        ]),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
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
