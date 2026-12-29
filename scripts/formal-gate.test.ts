import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCrosscheckJobPlan,
  buildCrosscheckRunId,
  buildTraceConfig,
  classifyCrosscheckOutcome,
  evaluateTraceActionCoverage,
  parseJsonlTrace,
  renderTlaValue,
  renderTraceDataModule,
  runCrosscheckSuite,
  validateCrosscheckManifest,
} from "./formal/crosscheck-runner.mjs";
import {
  loadManifest,
  parseCheckOutput,
  parseCrosscheckOutput,
  parseMutationOutput,
  parseTlaTsOutput,
  runFormalGate,
  validateCheckResult,
  validateCrosscheckResult,
  validateMutationResult,
} from "./formal/formal-gate.mjs";
import {
  buildBaseConfig,
  classifyTlcOutcome,
  compareCoverageActions,
  configGaps,
  findZeroHitActions,
  parseTlcConfig,
  parseTlcCoverage,
  stripTlcComments,
} from "./formal/tlc-rules.mjs";
import {
  applyMutationReplacements,
  loadExpectedActionsFromManifest,
  matchOrderedActionSubsequence,
  validateMutationsManifest,
} from "./formal/tlc-runner.mjs";

const model = {
  expectedChecks: ["NoDeadlock", "CommittedEditsPreserved"],
  expectedActions: ["Init", "StepA", "StepB"],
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
    ]);
  });

  it("defaults CHECK_DEADLOCK to true when omitted and parses single-value multiline FALSE/TRUE", () => {
    const omitted = parseTlcConfig("INIT Init\nNEXT Next\nINVARIANT Safe\n");
    expect(omitted.checkDeadlock).toBe(true);

    const multilineFalse = parseTlcConfig(
      "SPECIFICATION Spec\nCHECK_DEADLOCK\n  false\n",
    );
    expect(multilineFalse.checkDeadlock).toBe(false);

    const singleTrue = parseTlcConfig(
      "SPECIFICATION Spec\nCHECK_DEADLOCK TRUE\n",
    );
    expect(singleTrue.checkDeadlock).toBe(true);
  });

  it("fails closed on malformed .cfg files (unclosed comments/strings, leading garbage, invalid or duplicate CHECK_DEADLOCK)", () => {
    expect(() =>
      parseTlcConfig(
        "SPECIFICATION Spec\n(* unclosed comment\nINVARIANT Safe\n",
      ),
    ).toThrow(/Unclosed TLC block comment/);

    expect(() =>
      parseTlcConfig(
        "SPECIFICATION Spec\n(* outer (* inner *) still open\nINVARIANT Safe\n",
      ),
    ).toThrow(/Unclosed TLC block comment/);

    expect(() =>
      parseTlcConfig("SPECIFICATION Spec *)\nINVARIANT Safe\n"),
    ).toThrow(/Unexpected closing TLC block comment/);

    expect(() =>
      parseTlcConfig('SPECIFICATION Spec\nCONSTANT Name = "unterminated\n'),
    ).toThrow(/Unclosed string literal/);

    expect(() =>
      parseTlcConfig("GARBAGE_TOKEN\nSPECIFICATION Spec\nINVARIANT Safe\n"),
    ).toThrow(
      /Unexpected token "GARBAGE_TOKEN" before first TLC config directive/,
    );

    expect(() =>
      parseTlcConfig("SPECIFICATION Spec\nCHECK_DEADLOCK\nINVARIANT Safe\n"),
    ).toThrow(/CHECK_DEADLOCK requires strictly one TRUE or FALSE value/);

    expect(() =>
      parseTlcConfig("SPECIFICATION Spec\nCHECK_DEADLOCK MAYBE\n"),
    ).toThrow(/Invalid CHECK_DEADLOCK value "MAYBE"/);

    expect(() =>
      parseTlcConfig("SPECIFICATION Spec\nCHECK_DEADLOCK FALSE TRUE\n"),
    ).toThrow(/CHECK_DEADLOCK requires strictly one TRUE or FALSE value/);

    expect(() =>
      parseTlcConfig(
        "SPECIFICATION Spec\nCHECK_DEADLOCK TRUE\nCHECK_DEADLOCK FALSE\n",
      ),
    ).toThrow(/Duplicate CHECK_DEADLOCK directive/);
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
  it("fails closed with checks-nothing when parsedConfig is missing or checks nothing", () => {
    expect(configGaps(undefined)).toEqual(["checks-nothing"]);
    expect(configGaps(null)).toEqual(["checks-nothing"]);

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

  it("flags liveness-under-constraint unconditionally whenever constraints and properties coexist", () => {
    const parsed = parseTlcConfig(
      "SPECIFICATION Spec\nACTION_CONSTRAINT Bound\nPROPERTY Live\n",
    );
    expect(configGaps(parsed)).toEqual(["liveness-under-constraint"]);

    const stateConstrained = parseTlcConfig(
      "SPECIFICATION Spec\nCONSTRAINT Bound\nPROPERTY Live\n",
    );
    expect(configGaps(stateConstrained)).toEqual(["liveness-under-constraint"]);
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
    expect(outcome.coverage.invariantHeaders).toEqual([
      { name: "Safety", module: "Sample" },
    ]);
    expect(outcome.coverage.unparsedHeaders).toEqual([]);
  });

  it("handles real TLC v1.7.4 PROPERTY outputs (passing temporal, violated temporal, violated action property)", () => {
    const passingPropCfg = parseTlcConfig(
      "SPECIFICATION Spec\nINVARIANT Safe\nPROPERTY EventuallyOne\nCHECK_DEADLOCK TRUE\n",
    );
    const passingPropOut = classifyTlcOutcome({
      stdout: [
        "Model checking completed. No error has been found.",
        "The coverage statistics at 2026-12-27 03:57:08",
        "<Init line 4, col 1 to line 4, col 4 of module PassProp>: 1:1",
        "<Step line 5, col 1 to line 5, col 4 of module PassProp (5 10 5 24)>: 1:1",
        "<Step line 5, col 1 to line 5, col 4 of module PassProp (5 31 5 45)>: 0:1",
        "<Safe line 7, col 1 to line 7, col 4 of module PassProp>",
        "End of statistics.",
        "3 states generated, 2 distinct states found, 0 states left on queue.",
      ].join("\n"),
      exitCode: 0,
      parsedConfig: passingPropCfg,
    });
    expect(passingPropOut.verdict).toBe("PASS");
    expect(passingPropOut.coverage.actions).toEqual([
      { name: "Init", module: "PassProp", distinct: 1, total: 1 },
      { name: "Step", module: "PassProp", distinct: 1, total: 1 },
      { name: "Step", module: "PassProp", distinct: 0, total: 1 },
    ]);
    expect(passingPropOut.coverage.unparsedHeaders).toEqual([]);

    const temporalCfg = parseTlcConfig(
      "SPECIFICATION Spec\nPROPERTY EventuallyTwo\nCHECK_DEADLOCK TRUE\n",
    );
    const temporalOut = classifyTlcOutcome({
      stdout: [
        "Checking temporal properties for the complete state space with 2 total distinct states at (2026-12-27 03:57:06)",
        "Error: Temporal properties were violated.",
        "",
        "Error: The following behavior constitutes a counter-example:",
        "",
        "State 1: <Initial predicate>",
        "x = 0",
        "State 2: <Step line 5, col 10 to line 5, col 24 of module TempProp>",
        "x = 1",
        "Back to state 1: <Step line 5, col 31 to line 5, col 45 of module TempProp>",
        "3 states generated, 2 distinct states found, 0 states left on queue.",
      ].join("\n"),
      exitCode: 13,
      parsedConfig: temporalCfg,
    });
    expect(temporalOut.verdict).toBe("COUNTEREXAMPLE");
    expect(temporalOut.violatedChecks).toEqual(["TemporalProperties"]);
    expect(temporalOut.errorLines).toEqual([]);

    const actionPropCfg = parseTlcConfig(
      "SPECIFICATION Spec\nPROPERTY Monotonic\nCHECK_DEADLOCK TRUE\n",
    );
    const actionPropOut = classifyTlcOutcome({
      stdout: [
        "Error: Action property Monotonic is violated.",
        "Error: The behavior up to this point is:",
        "State 1: <Initial predicate>",
        "x = 0",
        "State 2: <Inc line 5, col 8 to line 5, col 26 of module ActProp>",
        "x = 1",
        "State 3: <Dec line 6, col 8 to line 6, col 22 of module ActProp>",
        "x = 0",
        "3 states generated, 2 distinct states found, 0 states left on queue.",
      ].join("\n"),
      exitCode: 13,
      parsedConfig: actionPropCfg,
    });
    expect(actionPropOut.verdict).toBe("COUNTEREXAMPLE");
    expect(actionPropOut.violatedChecks).toEqual(["Monotonic"]);
    expect(actionPropOut.errorLines).toEqual([]);
  });

  it("classifies invariant and deadlock violations as COUNTEREXAMPLE and prefers COUNTEREXAMPLE over non-fatal trace framing", () => {
    const invariantOut = classifyTlcOutcome({
      stdout: [
        "Error: Invariant ResidentHasAppliedChange is violated.",
        "Error: The behavior up to this point is:",
        "Error: Trace summary follows:",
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

    const fatalWithViolation = classifyTlcOutcome({
      stdout: [
        "Error: Invariant Safety is violated.",
        "Error: Evaluating invariant Safety failed due to undefined operator.",
      ].join("\n"),
      exitCode: 12,
      parsedConfig: safeConfig,
    });
    expect(fatalWithViolation.verdict).toBe("ERROR");
    expect(fatalWithViolation.errorLines).toEqual([
      "Error: Evaluating invariant Safety failed due to undefined operator.",
    ]);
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
      stdout: "*** Parse Error: Encountered EOF",
      exitCode: 150,
      parsedConfig: safeConfig,
    });
    expect(parseError.verdict).toBe("ERROR");
    expect(parseError.errorLines).toContain("*** Parse Error: Encountered EOF");
  });

  it("classifies every incomplete or unsound run as UNCHECKED with exact reason codes", () => {
    expect(
      classifyTlcOutcome({
        stdout: VALID_PASS_TLC_OUTPUT,
        exitCode: 0,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: expect.arrayContaining(["checks-nothing"]),
    });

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
        stdout: [
          "Model checking completed. No error has been found.",
          "17 states generated, 6 distinct states found, 0 states left on queue.",
        ].join("\n"),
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
        stdout: [
          "Model checking completed. No error has been found.",
          "17 states generated, 6 distinct states found, 0 states left on queue.",
        ].join("\n"),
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
        stdout: [
          "Model checking completed. No error has been found.",
          "17 states generated, 6 distinct states found, 0 states left on queue.",
        ].join("\n"),
        exitCode: 0,
        parsedConfig: constraintLiveCfg,
        noWarning: false,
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

    const uncountedActionOutput = [
      "Model checking completed. No error has been found.",
      "The coverage statistics at 2026-12-27 03:31:34",
      "<Init line 10, col 1 to line 10, col 4 of module Sample>: 1:1",
      "<StepA line 20, col 1 to line 20, col 5 of module Sample>",
      "End of statistics.",
      "17 states generated, 6 distinct states found, 0 states left on queue.",
    ].join("\n");
    expect(
      classifyTlcOutcome({
        stdout: uncountedActionOutput,
        exitCode: 0,
        parsedConfig: safeConfig,
      }),
    ).toMatchObject({
      verdict: "UNCHECKED",
      uncheckedReasons: ["invalid-coverage"],
    });
  });
});

describe("tlc-rules: parseTlcCoverage, findZeroHitActions, and compareCoverageActions", () => {
  it("parses the last coverage block, distinguishes 0:N from 0:0, and fails closed on count-less action headers", () => {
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

    const coverage = parseTlcCoverage(output, {
      knownInvariants: ["SafetyInv"],
    });
    expect(coverage.hasCoverage).toBe(true);
    expect(coverage.unparsedHeaders).toEqual([]);
    expect(coverage.invariantHeaders).toEqual([
      { name: "SafetyInv", module: "Demo" },
    ]);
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

    // Without declaring SafetyInv as a known invariant, or with a count-less action header,
    // parseTlcCoverage records it in unparsedHeaders (fail closed).
    const unparsed = parseTlcCoverage(output);
    expect(unparsed.unparsedHeaders).toEqual([
      "<SafetyInv line 30, col 1 to line 30, col 9 of module Demo>",
    ]);

    const malformedColon = parseTlcCoverage(
      [
        "The coverage statistics at 2026-12-27 03:31:00",
        "<Init line 10, col 1 to line 10, col 4 of module Demo>: 1:1",
        "<BrokenAction line 12, col 1 to line 12, col 12 of module Demo>:",
        "<SingleCount line 14, col 1 to line 14, col 11 of module Demo>: 5",
        "End of statistics.",
      ].join("\n"),
    );
    expect(malformedColon.unparsedHeaders).toEqual([
      "<BrokenAction line 12, col 1 to line 12, col 12 of module Demo>:",
      "<SingleCount line 14, col 1 to line 14, col 11 of module Demo>: 5",
    ]);
  });

  it("detects deleted or unexpected actions against pinned expectedActions", () => {
    const coverage = {
      actions: [
        { name: "Init", module: "Demo", distinct: 1, total: 1 },
        { name: "StepA", module: "Demo", distinct: 3, total: 5 },
      ],
    };
    expect(compareCoverageActions(coverage, ["Init", "StepA"])).toEqual({
      missing: [],
      unexpected: [],
      ok: true,
    });
    expect(
      compareCoverageActions(coverage, ["Init", "StepA", "DeletedAction"]),
    ).toEqual({
      missing: ["DeletedAction"],
      unexpected: [],
      ok: false,
    });
    expect(compareCoverageActions(coverage, ["Init"])).toEqual({
      missing: [],
      unexpected: ["StepA"],
      ok: false,
    });
  });

  it("pins exact expectedActions in formal-gate.manifest.json matching real .tla action definitions", () => {
    const manifest = loadManifest();
    for (const entry of manifest.models) {
      const actions = loadExpectedActionsFromManifest(entry.id);
      expect(actions).toEqual(entry.expectedActions);
      expect(new Set(actions).size).toBe(actions.length);

      const mutationsManifest = JSON.parse(
        readFileSync(join(process.cwd(), entry.mutations), "utf8"),
      );
      const specText = readFileSync(
        join(process.cwd(), entry.skill, `${mutationsManifest.module}.tla`),
        "utf8",
      );
      for (const actionName of actions) {
        expect(
          specText,
          `${entry.id}: expected action ${actionName} defined in ${mutationsManifest.module}.tla`,
        ).toMatch(new RegExp(`^${actionName}\\s*==`, "m"));
      }
    }
  });
});

describe("mutations manifest validation and replacement matching", () => {
  it("validates all repository mutations.json manifests against their real .cfg and .tla files", () => {
    const manifest = loadManifest();
    expect(manifest.models.map((entry) => entry.id)).toContain(
      "run-communication-safety",
    );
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

  it("rejects malformed mutation manifests, unsafe mutation IDs, and stale or ambiguous replacement patterns", () => {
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
        {
          id: "bad/id with spaces",
          description: "unsafe id",
          expectedViolation: "Safety",
          replacements: [{ find: "a", replace: "b" }],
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
        expect.stringContaining("must match /^[A-Za-z0-9_-]+$/"),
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
Coverage: 3/3 actions hit (0 dead actions).
Verdict: PASS
`);

    expect(result).toMatchObject({
      passed: ["NoDeadlock", "CommittedEditsPreserved"],
      incomplete: false,
      unchecked: false,
      verdict: "PASS",
      tool: { name: "TLC", version: "1.7.4" },
      states: { distinct: 438, generated: 1021, left: 0 },
      actionCoverage: { hit: 3, total: 3, dead: 0 },
    });
    expect(validateCheckResult(model, { ...result, exitCode: 0 })).toEqual([]);
  });

  it("rejects UNCHECKED, ERROR, non-empty queue, missing queue count, missing coverage, action-count mismatch, and dead actions", () => {
    const unchecked = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
UNCHECKED FormalModel (timeout)
Verdict: UNCHECKED
`);
    expect(validateCheckResult(model, { ...unchecked, exitCode: 2 })).toEqual(
      expect.arrayContaining([
        "child exited with 2",
        "checker returned UNCHECKED verdict",
        "missing action coverage metadata",
      ]),
    );

    const nonEmptyQueueAndDead = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
PASS  NoDeadlock
PASS  CommittedEditsPreserved
Explored 438 distinct states (1,021 generated, 4 left on queue).
Coverage: 2/3 actions hit (1 dead actions).
Verdict: PASS
`);
    expect(
      validateCheckResult(model, { ...nonEmptyQueueAndDead, exitCode: 0 }),
    ).toEqual([
      "state queue is not empty: 4",
      "dead actions detected: 1",
      "incomplete action coverage: 2/3 actions hit",
    ]);

    const missingCoverageLine = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
PASS  NoDeadlock
PASS  CommittedEditsPreserved
Explored 438 distinct states (1,021 generated, 0 left on queue).
Verdict: PASS
`);
    expect(
      validateCheckResult(model, { ...missingCoverageLine, exitCode: 0 }),
    ).toEqual(["missing action coverage metadata"]);

    const deletedActionCoverage = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
PASS  NoDeadlock
PASS  CommittedEditsPreserved
Explored 438 distinct states (1,021 generated, 0 left on queue).
Coverage: 2/2 actions hit (0 dead actions).
Verdict: PASS
`);
    expect(
      validateCheckResult(model, { ...deletedActionCoverage, exitCode: 0 }),
    ).toEqual(["expected 3 covered actions, got 2"]);

    const missingQueue = parseCheckOutput(`
Formal model (TLC v1.7.4, 1 invariant(s) + NoDeadlock)
PASS  NoDeadlock
PASS  CommittedEditsPreserved
Explored 438 distinct states (1,021 generated).
Coverage: 3/3 actions hit (0 dead actions).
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
Coverage: 3/3 actions hit (0 dead actions).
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
        actionCoverage: undefined,
      }),
    ).toEqual([
      "child exited with 1",
      "output reports skipped or incomplete coverage",
      "missing PASS results: CommittedEditsPreserved",
      "missing TLC tool/version metadata",
      "missing state-count metadata",
      "missing action coverage metadata",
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
            expectedActions: ["Init", "StepA", "StepB", "Idle"],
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
          "missing action coverage metadata",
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
});

describe("crosscheck-runner: classifyCrosscheckOutcome, renderTlaValue, and fail-closed validation", () => {
  it("inverts TLC verdicts fail-closed for trace replay", () => {
    expect(
      classifyCrosscheckOutcome({
        verdict: "COUNTEREXAMPLE",
        violatedChecks: ["TraceUnfinished"],
        distinctStates: 9,
        generatedStates: 10,
        leftOnQueue: 1,
      }),
    ).toEqual({
      verdict: "AGREES",
      reason: "trace-replayed",
      states: { distinct: 9, generated: 10, left: 1 },
    });

    expect(
      classifyCrosscheckOutcome({
        verdict: "PASS",
        violatedChecks: [],
        distinctStates: 6,
        generatedStates: 6,
        leftOnQueue: 0,
      }),
    ).toEqual({
      verdict: "DISAGREES",
      reason: "trace-rejected-by-model",
      states: { distinct: 6, generated: 6, left: 0 },
    });

    // Wrong violated check or multiple violated checks fail closed as ERROR.
    expect(
      classifyCrosscheckOutcome({
        verdict: "COUNTEREXAMPLE",
        violatedChecks: ["NoDeadlock"],
        distinctStates: 4,
        generatedStates: 5,
        leftOnQueue: 1,
      }).verdict,
    ).toBe("ERROR");
    expect(
      classifyCrosscheckOutcome({
        verdict: "COUNTEREXAMPLE",
        violatedChecks: ["TraceUnfinished", "CommittedEditsPreserved"],
        distinctStates: 4,
        generatedStates: 5,
        leftOnQueue: 1,
      }).verdict,
    ).toBe("ERROR");

    // Incomplete PASS (non-zero queue or zero distinct states) fails closed as ERROR.
    expect(
      classifyCrosscheckOutcome({
        verdict: "PASS",
        violatedChecks: [],
        distinctStates: 6,
        generatedStates: 6,
        leftOnQueue: 2,
      }).verdict,
    ).toBe("ERROR");

    // UNCHECKED and ERROR always fail closed as ERROR.
    expect(
      classifyCrosscheckOutcome({
        verdict: "UNCHECKED",
        uncheckedReasons: ["timeout"],
        distinctStates: null,
        generatedStates: null,
        leftOnQueue: null,
      }),
    ).toMatchObject({
      verdict: "ERROR",
      reason: "tlc-unchecked: timeout",
    });
    expect(
      classifyCrosscheckOutcome({
        verdict: "ERROR",
        errorLines: ["*** Parse Error"],
        exitCode: 150,
        distinctStates: null,
        generatedStates: null,
        leftOnQueue: null,
      }),
    ).toMatchObject({
      verdict: "ERROR",
      reason: "tlc-error: *** Parse Error",
    });
  });

  it("renders valid TLA+ literals with proper escaping and rejects unsafe JS values fail-closed", () => {
    expect(renderTlaValue(true)).toBe("TRUE");
    expect(renderTlaValue(false)).toBe("FALSE");
    expect(renderTlaValue(42)).toBe("42");
    expect(renderTlaValue(-7)).toBe("-7");
    expect(renderTlaValue('a\\b"c\nd\te\r')).toBe('"a\\\\b\\"c\\nd\\te\\r"');
    expect(renderTlaValue([1, "x", false])).toBe('<<1, "x", FALSE>>');
    expect(renderTlaValue(new Set(["c1", "s1"]))).toBe('{"c1", "s1"}');
    expect(renderTlaValue({ $set: [] })).toBe("{}");
    expect(renderTlaValue({ $set: ["c1"] })).toBe('{"c1"}');
    expect(
      renderTlaValue({ action: "Step", seq: 1, edits: { $set: ["c1"] } }),
    ).toBe('[action |-> "Step", seq |-> 1, edits |-> {"c1"}]');

    expect(() => renderTlaValue(undefined)).toThrow(/undefined/);
    expect(() => renderTlaValue(null)).toThrow(/null/);
    expect(() => renderTlaValue(Number.NaN)).toThrow(/non-finite/);
    expect(() => renderTlaValue(Number.POSITIVE_INFINITY)).toThrow(
      /non-finite/,
    );
    expect(() => renderTlaValue(Number.NEGATIVE_INFINITY)).toThrow(
      /non-finite/,
    );
    expect(() => renderTlaValue(1.5)).toThrow(/non-integer/);
    expect(() => renderTlaValue({})).toThrow(/empty object/);
    expect(() => renderTlaValue({ "bad-key": 1 })).toThrow(
      /Invalid TLA\+ record field/,
    );
    expect(() => renderTlaValue("\u0000")).toThrow(/control character/);

    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(() => renderTlaValue(cyclic)).toThrow(/Circular reference/);
  });

  it("parses JSONL traces strictly and renders TraceData.tla and MCTrace.cfg", () => {
    const steps = parseJsonlTrace(
      '{"action":"A","seq":1}\n{"action":"B","seq":2}\n',
      "sample.jsonl",
    );
    expect(steps).toHaveLength(2);
    const moduleText = renderTraceDataModule(steps);
    expect(moduleText).toContain("---- MODULE TraceData ----");
    expect(moduleText).toContain('[action |-> "A", seq |-> 1]');
    expect(moduleText).toContain('[action |-> "B", seq |-> 2]');

    const cfg = buildTraceConfig({ constants: { MaxAttempts: 2 } });
    expect(cfg).toContain("INIT TraceInit");
    expect(cfg).toContain("NEXT TraceNext");
    expect(cfg).toContain("CONSTANT MaxAttempts = 2");
    expect(cfg).toContain("INVARIANT TraceUnfinished");
    expect(cfg).toContain("CHECK_DEADLOCK FALSE");

    expect(() => parseJsonlTrace("", "empty.jsonl")).toThrow(/empty/);
    expect(() => parseJsonlTrace('{"action":"A"}\n\n{"action":"B"}\n')).toThrow(
      /blank line/,
    );
    expect(() => parseJsonlTrace("{not-json}\n")).toThrow(/invalid JSON/);
    expect(() => parseJsonlTrace("[1,2]\n")).toThrow(/must be a JSON object/);
    expect(() => parseJsonlTrace('{"seq":1}\n')).toThrow(
      /non-empty string "action"/,
    );
  });

  it("validates all repository crosscheck manifests and rejects malformed manifests", () => {
    const gateManifest = loadManifest();
    expect(gateManifest.models.map((entry) => entry.id)).toContain(
      "run-communication-safety",
    );
    for (const entry of gateManifest.models) {
      expect(entry.crosscheck?.manifest).toBeTruthy();
      expect(entry.crosscheck?.script).toBeTruthy();
      const absManifest = join(process.cwd(), entry.crosscheck.manifest);
      const manifestObj = JSON.parse(readFileSync(absManifest, "utf8"));
      const manifestDir = join(absManifest, "..");
      expect(
        validateCrosscheckManifest(manifestObj, manifestDir),
        `${entry.id} crosscheck manifest validation`,
      ).toEqual([]);
      expect(manifestObj.minTraces).toBeGreaterThanOrEqual(30);
      expect(manifestObj.negativeProbes.length).toBeGreaterThanOrEqual(1);
    }

    const badErrors = validateCrosscheckManifest({
      schemaVersion: 2,
      modelId: "",
      traceModule: "bad-mod",
      traceSpecFile: "",
      modelSpecFiles: [],
      minTraces: 0,
      recorder: { command: [], envVar: "" },
      negativeProbes: [],
    });
    expect(badErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("unsupported crosscheck schemaVersion"),
        expect.stringContaining("modelId"),
        expect.stringContaining("traceModule"),
        expect.stringContaining("modelSpecFiles"),
        expect.stringContaining("minTraces"),
        expect.stringContaining("recorder.command"),
        expect.stringContaining("negativeProbes"),
      ]),
    );
  });

  it("partitions real traces and negative probes into strictly disjoint workdirs even when filenames collide", () => {
    const realRunId = buildCrosscheckRunId(
      "real",
      1,
      "neg_acked-leads-db.jsonl",
    );
    const probeRunId = buildCrosscheckRunId("negative", 1, "acked-leads-db");
    expect(realRunId).not.toBe(probeRunId);
    expect(realRunId.startsWith("traces")).toBe(true);
    expect(probeRunId.startsWith("probes")).toBe(true);

    const jobs = buildCrosscheckJobPlan(
      [
        { name: "neg_acked-leads-db.jsonl", steps: [{ action: "A" }] },
        { name: "a-b.jsonl", steps: [{ action: "A" }] },
        { name: "a.b.jsonl", steps: [{ action: "A" }] },
      ],
      [
        {
          id: "acked-leads-db",
          description: "colliding probe name",
          steps: [{ action: "A" }, { action: "B" }],
        },
        {
          id: "neg_acked-leads-db",
          description: "prefixed probe name",
          steps: [{ action: "A" }, { action: "B" }],
        },
      ],
    );
    expect(jobs).toHaveLength(7);
    expect(new Set(jobs.map((job) => job.runId)).size).toBe(7);
    expect(
      jobs
        .filter((job) => job.kind === "real")
        .every((job) => job.runId.startsWith("traces")),
    ).toBe(true);
    expect(
      jobs
        .filter((job) => job.kind === "negative")
        .every((job) => job.runId.startsWith("probes")),
    ).toBe(true);
    expect(
      jobs
        .filter((job) => job.kind === "negative_prefix")
        .every((job) => job.runId.startsWith("probe_prefixes")),
    ).toBe(true);

    expect(() => buildCrosscheckRunId("other" as "real", 1, "x")).toThrow(
      /Invalid crosscheck job kind/,
    );
    expect(() => buildCrosscheckRunId("real", 0, "x")).toThrow(
      /Invalid crosscheck job index/,
    );
  });

  it("fails closed when tracesDir is missing or has fewer traces than minTraces", async () => {
    const dir = mkdtempSync(join(tmpdir(), "linger-crosscheck-min-"));
    try {
      const modelSpec = join(dir, "Mini.tla");
      const traceSpec = join(dir, "TraceMini.tla");
      const emptyTraces = join(dir, "traces");
      const manifestPath = join(dir, "manifest.json");
      writeFileSync(modelSpec, "---- MODULE Mini ----\n====\n");
      writeFileSync(traceSpec, "---- MODULE TraceMini ----\n====\n");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          modelId: "mini",
          traceModule: "TraceMini",
          traceSpecFile: "TraceMini.tla",
          modelSpecFiles: ["Mini.tla"],
          minTraces: 3,
          recorder: { command: ["node", "-e", "0"], envVar: "OUT" },
          negativeProbes: [
            {
              id: "neg-1",
              description: "bad step",
              steps: [{ action: "Good" }, { action: "Bad" }],
            },
          ],
        }),
      );
      await expect(
        runCrosscheckSuite({ manifestPath, tracesDir: emptyTraces }),
      ).rejects.toThrow(/does not exist/);

      const oneTraceDir = mkdtempSync(join(dir, "one-"));
      writeFileSync(join(oneTraceDir, "01.jsonl"), '{"action":"Step"}\n');
      await expect(
        runCrosscheckSuite({ manifestPath, tracesDir: oneTraceDir }),
      ).rejects.toThrow(/Insufficient traces.*found 1, required minTraces=3/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates crosscheck output contract and supports formal-gate --crosscheck mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "linger-gate-crosscheck-"));
    const passReplay = join(dir, "pass-replay.mjs");
    const vacuousReplay = join(dir, "vacuous-replay.mjs");
    const demoManifestPath = join(dir, "manifest.json");
    const reportPath = join(dir, "crosscheck-report.json");
    writeFileSync(
      demoManifestPath,
      JSON.stringify({
        schemaVersion: 1,
        modelId: "demo",
        minTraces: 30,
      }),
    );

    const passReport = {
      modelId: "demo",
      traceModule: "TraceDemo",
      tool: { name: "TLC", version: "1.7.4" },
      minTraces: 30,
      totalTraces: 32,
      agrees: 32,
      disagrees: 0,
      errors: 0,
      negativeProbes: { total: 2, rejected: 2, vacuous: 0, errors: 0 },
      negativeProbePrefixes: { total: 2, agreed: 2, disagreed: 0, errors: 0 },
      durationMs: 1200,
      recorderDurationMs: 200,
      replayDurationMs: 1000,
      verdict: "PASS",
      failureReasons: [],
    };
    writeFileSync(
      passReplay,
      [
        'console.log("Verdict: PASS");',
        `console.log("CROSSCHECK_REPORT " + ${JSON.stringify(JSON.stringify(passReport))});`,
      ].join("\n"),
    );

    const vacuousReport = {
      ...passReport,
      negativeProbes: { total: 2, rejected: 1, vacuous: 1, errors: 0 },
      verdict: "DISAGREES",
      failureReasons: ["negative-probe bad: expected DISAGREES, got AGREES"],
    };
    writeFileSync(
      vacuousReplay,
      [
        'console.log("Verdict: DISAGREES");',
        `console.log("CROSSCHECK_REPORT " + ${JSON.stringify(JSON.stringify(vacuousReport))});`,
        "process.exitCode = 1;",
      ].join("\n"),
    );

    try {
      const parsed = parseCrosscheckOutput(
        `Verdict: PASS\nCROSSCHECK_REPORT ${JSON.stringify(passReport)}\n`,
      );
      expect(
        validateCrosscheckResult(
          { crosscheck: { minTraces: 30 } },
          { ...parsed, exitCode: 0 },
          "1.7.4",
        ),
      ).toEqual([]);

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
            script: passReplay,
            crosscheck: {
              script: passReplay,
              manifest: demoManifestPath,
              minTraces: 30,
            },
            expectedChecks: ["NoDeadlock"],
            expectedActions: ["Init"],
          },
        ],
      };

      const passRun = await runFormalGate({
        manifest: baseManifest,
        crosscheck: true,
        reportPath,
      });
      expect(passRun.ok).toBe(true);
      const written = JSON.parse(readFileSync(reportPath, "utf8"));
      expect(written.crosscheckChecks[0]).toMatchObject({
        id: "demo",
        totalTraces: 32,
        agrees: 32,
        disagrees: 0,
        errorsCount: 0,
        verdict: "PASS",
        errors: [],
      });

      const vacuousRun = await runFormalGate({
        manifest: {
          ...baseManifest,
          models: [
            {
              ...baseManifest.models[0],
              crosscheck: {
                ...baseManifest.models[0].crosscheck,
                script: vacuousReplay,
              },
            },
          ],
        },
        crosscheck: true,
      });
      expect(vacuousRun.ok).toBe(false);
      expect(vacuousRun.report.crosscheckChecks[0].errors).toEqual(
        expect.arrayContaining([
          expect.stringContaining("vacuous trace spec"),
          expect.stringContaining("crosscheck child exited with 1"),
        ]),
      );

      const emptyRun = await runFormalGate({
        manifest: { ...baseManifest, models: [] },
        crosscheck: true,
      });
      expect(emptyRun.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("plans untampered negative-probe prefix checks and enforces action coverage fail-closed", () => {
    const jobs = buildCrosscheckJobPlan(
      [{ name: "01.jsonl", steps: [{ action: "StepA" }, { action: "StepB" }] }],
      [
        {
          id: "bad-final-step",
          description:
            "2-step negative probe auto-derives 1-step untampered prefix",
          steps: [{ action: "StepA" }, { action: "BadStep" }],
        },
        {
          id: "explicit-prefix",
          description:
            "explicit untamperedPrefixSteps overrides auto truncation",
          untamperedPrefixSteps: [{ action: "StepA" }],
          steps: [{ action: "StepA" }, { action: "Bad1" }, { action: "Bad2" }],
        },
      ],
    );
    const prefixJobs = jobs.filter((job) => job.kind === "negative_prefix");
    expect(prefixJobs).toHaveLength(2);
    expect(prefixJobs.map((job) => job.steps.length)).toEqual([1, 1]);
    expect(
      prefixJobs.every((job) => job.runId.startsWith("probe_prefixes")),
    ).toBe(true);
    expect(new Set(jobs.map((job) => job.runId)).size).toBe(jobs.length);

    const covOk = evaluateTraceActionCoverage(
      [
        { name: "t1", steps: [{ action: "StepA" }, { action: "StepB" }] },
        { name: "t2", steps: [{ action: "StepC" }] },
      ],
      { requiredActions: ["StepA", "StepC"], minDistinctActionsCovered: 3 },
    );
    expect(covOk).toMatchObject({
      distinctCovered: 3,
      requiredTotal: 2,
      missingRequired: [],
      minDistinctRequired: 3,
      ok: true,
    });

    const covMissing = evaluateTraceActionCoverage(
      [{ name: "t1", steps: [{ action: "StepA" }] }],
      { requiredActions: ["StepA", "StepB"], minDistinctActionsCovered: 2 },
    );
    expect(covMissing).toMatchObject({
      distinctCovered: 1,
      missingRequired: ["StepB"],
      ok: false,
    });

    const gateErrors = validateCrosscheckResult(
      { crosscheck: { minTraces: 1 } },
      {
        exitCode: 0,
        verdict: "PASS",
        report: {
          verdict: "PASS",
          tool: { name: "TLC", version: "1.7.4" },
          totalTraces: 2,
          agrees: 2,
          disagrees: 0,
          errors: 0,
          negativeProbes: { total: 2, rejected: 2, vacuous: 0, errors: 0 },
          negativeProbePrefixes: {
            total: 2,
            agreed: 1,
            disagreed: 1,
            errors: 0,
          },
          actionCoverage: {
            distinctCovered: 1,
            requiredTotal: 2,
            missingRequired: ["StepB"],
            minDistinctRequired: 2,
            ok: false,
          },
        },
      },
      "1.7.4",
    );
    expect(gateErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("untampered prefixes agreed"),
        expect.stringContaining("untampered prefix(es) returned DISAGREES"),
        expect.stringContaining("crosscheck action coverage failed"),
      ]),
    );

    // Fail closed when negativeProbe skips prefix check, has < 2 steps, or substitutes a non-matching prefix.
    const badPrefixManifestErrors = validateCrosscheckManifest({
      schemaVersion: 1,
      modelId: "demo",
      traceModule: "TraceDemo",
      traceSpecFile: "TraceDemo.tla",
      modelSpecFiles: ["Demo.tla"],
      minTraces: 1,
      recorder: { command: ["node", "-e", "0"], envVar: "OUT" },
      negativeProbes: [
        {
          id: "skip-attempt",
          description: "attempts to skip untampered prefix check",
          skipPrefixCheck: true,
          steps: [{ action: "A" }, { action: "Bad" }],
        },
        {
          id: "one-step",
          description: "too short to have an untampered prefix",
          steps: [{ action: "Bad" }],
        },
        {
          id: "substituted-prefix",
          description: "provides an unrelated prefix",
          untamperedPrefixSteps: [{ action: "OtherStep" }],
          steps: [{ action: "StepA" }, { action: "BadStep" }],
        },
      ],
    });
    expect(badPrefixManifestErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("skipPrefixCheck is forbidden"),
        expect.stringContaining("at least 2 steps"),
        expect.stringContaining("substituted prefix is forbidden"),
      ]),
    );
    expect(() =>
      buildCrosscheckJobPlan(
        [],
        [
          {
            id: "skip-attempt",
            description: "skip",
            skipPrefixCheck: true,
            steps: [{ action: "A" }, { action: "Bad" }],
          },
        ],
      ),
    ).toThrow(/skipPrefixCheck/);
    expect(() =>
      buildCrosscheckJobPlan(
        [],
        [
          {
            id: "one-step",
            description: "short",
            steps: [{ action: "Bad" }],
          },
        ],
      ),
    ).toThrow(/at least 2 steps/);
    expect(() =>
      buildCrosscheckJobPlan(
        [],
        [
          {
            id: "substituted-prefix",
            description: "sub",
            untamperedPrefixSteps: [{ action: "Other" }],
            steps: [{ action: "StepA" }, { action: "Bad" }],
          },
        ],
      ),
    ).toThrow(/does not match steps\[0\]/);

    // Fail closed in formal-gate when negativeProbePrefixes or required actionCoverage is omitted.
    const missingMetadataErrors = validateCrosscheckResult(
      { crosscheck: { minTraces: 1 } },
      {
        exitCode: 0,
        verdict: "PASS",
        report: {
          verdict: "PASS",
          tool: { name: "TLC", version: "1.7.4" },
          totalTraces: 2,
          agrees: 2,
          disagrees: 0,
          errors: 0,
          negativeProbes: { total: 2, rejected: 2, vacuous: 0, errors: 0 },
        },
      },
      "1.7.4",
      {
        requiredActions: ["StepA", "StepB"],
        minDistinctActionsCovered: 2,
      },
    );
    expect(missingMetadataErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("missing negativeProbePrefixes"),
        expect.stringContaining("missing required crosscheck actionCoverage"),
      ]),
    );

    const mismatchedPrefixCountErrors = validateCrosscheckResult(
      { crosscheck: { minTraces: 1 } },
      {
        exitCode: 0,
        verdict: "PASS",
        report: {
          verdict: "PASS",
          tool: { name: "TLC", version: "1.7.4" },
          totalTraces: 2,
          agrees: 2,
          disagrees: 0,
          errors: 0,
          negativeProbes: { total: 3, rejected: 3, vacuous: 0, errors: 0 },
          negativeProbePrefixes: {
            total: 2,
            agreed: 2,
            disagreed: 0,
            errors: 0,
          },
        },
      },
      "1.7.4",
    );
    expect(mismatchedPrefixCountErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("untampered-prefix count mismatch"),
      ]),
    );

    // Fail closed when negativeProbes.total < manifest.negativeProbes.length.
    const probeCountMismatchErrors = validateCrosscheckResult(
      { crosscheck: { minTraces: 1 } },
      {
        exitCode: 0,
        verdict: "PASS",
        report: {
          verdict: "PASS",
          tool: { name: "TLC", version: "1.7.4" },
          totalTraces: 2,
          agrees: 2,
          disagrees: 0,
          errors: 0,
          negativeProbes: { total: 1, rejected: 1, vacuous: 0, errors: 0 },
          negativeProbePrefixes: {
            total: 1,
            agreed: 1,
            disagreed: 0,
            errors: 0,
          },
        },
      },
      "1.7.4",
      {
        negativeProbes: [
          { id: "p1" },
          { id: "p2" },
          { id: "p3" },
          { id: "p4" },
          { id: "p5" },
        ],
      },
    );
    expect(probeCountMismatchErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "negative probe count mismatch: got 1, expected 5",
        ),
      ]),
    );

    // Fail closed on contradictory actionCoverage (ok: true yet non-empty missingRequired or distinctCovered < requiredTotal).
    const contradictoryMissingErrors = validateCrosscheckResult(
      { crosscheck: { minTraces: 1 } },
      {
        exitCode: 0,
        verdict: "PASS",
        report: {
          verdict: "PASS",
          tool: { name: "TLC", version: "1.7.4" },
          totalTraces: 2,
          agrees: 2,
          disagrees: 0,
          errors: 0,
          negativeProbes: { total: 1, rejected: 1, vacuous: 0, errors: 0 },
          negativeProbePrefixes: {
            total: 1,
            agreed: 1,
            disagreed: 0,
            errors: 0,
          },
          actionCoverage: {
            distinctCovered: 2,
            requiredTotal: 2,
            missingRequired: ["StepB"],
            minDistinctRequired: 2,
            ok: true,
          },
        },
      },
      "1.7.4",
      {
        requiredActions: ["StepA", "StepB"],
        minDistinctActionsCovered: 2,
      },
    );
    expect(contradictoryMissingErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "contradictory crosscheck actionCoverage: missingRequired is non-empty",
        ),
      ]),
    );

    const contradictoryDistinctErrors = validateCrosscheckResult(
      { crosscheck: { minTraces: 1 } },
      {
        exitCode: 0,
        verdict: "PASS",
        report: {
          verdict: "PASS",
          tool: { name: "TLC", version: "1.7.4" },
          totalTraces: 2,
          agrees: 2,
          disagrees: 0,
          errors: 0,
          negativeProbes: { total: 1, rejected: 1, vacuous: 0, errors: 0 },
          negativeProbePrefixes: {
            total: 1,
            agreed: 1,
            disagreed: 0,
            errors: 0,
          },
          actionCoverage: {
            distinctCovered: 1,
            requiredTotal: 2,
            coveredRequired: 1,
            missingRequired: [],
            minDistinctRequired: 1,
            ok: true,
          },
        },
      },
      "1.7.4",
      {
        requiredActions: ["StepA", "StepB"],
        minDistinctActionsCovered: 1,
      },
    );
    expect(contradictoryDistinctErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("distinctCovered=1 < requiredActions=2"),
        expect.stringContaining("coveredRequired=1 disagrees"),
      ]),
    );

    // Ordered action subsequence check preserves chronological order and repeated-action multiplicity.
    expect(
      matchOrderedActionSubsequence(
        [
          "Init",
          "ClientSendHttp",
          "WriteHttpUncertain",
          "ClientAcquireGrant",
          "ClientSendHttp",
        ],
        [
          "ClientSendHttp",
          "WriteHttpUncertain",
          "ClientAcquireGrant",
          "ClientSendHttp",
        ],
      ),
    ).toEqual({ ok: true, matchedCount: 4, remaining: [] });

    expect(
      matchOrderedActionSubsequence(
        ["Init", "WriteHttpUncertain", "ClientSendHttp", "ClientAcquireGrant"],
        ["ClientSendHttp", "WriteHttpUncertain", "ClientAcquireGrant"],
      ),
    ).toMatchObject({
      ok: false,
      remaining: ["WriteHttpUncertain", "ClientAcquireGrant"],
    });

    expect(
      matchOrderedActionSubsequence(
        ["Init", "ClientSendHttp", "WriteHttpUncertain", "ClientAcquireGrant"],
        [
          "ClientSendHttp",
          "WriteHttpUncertain",
          "ClientAcquireGrant",
          "ClientSendHttp",
        ],
      ),
    ).toMatchObject({ ok: false, remaining: ["ClientSendHttp"] });
  });
});
