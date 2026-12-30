import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { runFormalGate } from "./formal/formal-gate.mjs";
import {
  checkGobraRunIntegrity,
  classifyMutationRun,
  ensureCachedBinary,
  matchAnchoredRefuteDiagnostic,
  parseGobraOutput,
  parseRefuteExpectation,
  runStaticCheck,
  scanGoFileSoundness,
  scanRequiredContracts,
} from "./formal/gobra-trust-gate.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("Gobra trust gate soundness scanner (P0-1 & P1-2)", () => {
  const target =
    "apps/teamhub/internal/enterprise/inferencepool/quotamath/x.go";

  it("rejects exhale and all spec/comment escapes across //, //@, /* */, and /*@ @*/", () => {
    const cases: Array<[string, string]> = [
      ["exhale in block spec", "package quotamath\n/*@ exhale true @*/\n"],
      ["exhale in line spec", "package quotamath\n//@ exhale true\n"],
      ["exhale in block comment", "package quotamath\n/* exhale true */\n"],
      ["assume in block comment", "package quotamath\n/* assume true */\n"],
      ["trusted in block comment", "package quotamath\n/* trusted */\n"],
      ["trusted in line comment", "package quotamath\n// trusted escape\n"],
      [
        "paired TRUSTED comment does not bypass",
        "package quotamath\n// TRUSTED: bypass attempt\n//@ trusted\nfunc F() {}\n",
      ],
      ["inhale in line spec", "package quotamath\n//@ inhale true\n"],
      ["wildcard decreases _", "package quotamath\n//@ decreases _\n"],
      [
        "wildcard decreases in block comment",
        "package quotamath\n/* decreases _ */\n",
      ],
      ["outline in spec", "package quotamath\n//@ outline (func(){})\n"],
      ["import statement", 'package quotamath\nimport "fmt"\n'],
      [
        "unsafe usage",
        "package quotamath\nfunc F() { _ = unsafe.Sizeof(0) }\n",
      ],
      ["float64 type", "package quotamath\nfunc F(x float64) {}\n"],
      ["interface type", "package quotamath\ntype I interface{}\n"],
    ];

    for (const [label, src] of cases) {
      const violations = scanGoFileSoundness(target, src);
      expect(violations.length, `${label} must be rejected`).toBeGreaterThan(0);
    }
  });

  it("rejects named integer definitions/aliases and cgo directives while ignoring Go string literals", () => {
    const rejected: Array<[string, string]> = [
      ["type Priority int", "package quotamath\ntype Priority int\n"],
      ["type Priority = int", "package quotamath\ntype Priority = int\n"],
      ["type Priority = int64", "package quotamath\ntype Priority = int64\n"],
      ["type Mask=uint32", "package quotamath\ntype Mask=uint32\n"],
      ["grouped type block", "package quotamath\ntype (\n\tPriority int\n)\n"],
      ["compact //#cgo", "package quotamath\n//#cgo LDFLAGS: -lm\n"],
      ["spaced // #cgo", "package quotamath\n// #cgo CFLAGS: -O2\n"],
      ["go:linkname", "package quotamath\n//go:linkname foo bar\n"],
    ];

    for (const [label, src] of rejected) {
      const violations = scanGoFileSoundness(target, src);
      expect(violations.length, `${label} must be rejected`).toBeGreaterThan(0);
    }

    // String, raw backtick string, and rune literals containing comment-like text must NOT false-positive.
    const safeStrings = [
      "package quotamath",
      'const s1 = "//#cgo LDFLAGS: -lm"',
      'const s2 = "/* trusted */ exhale assume inhale"',
      'const s3 = `import "fmt"\ntype Priority = int64\n//#cgo`',
      'const s4 = "escaped \\"/* exhale */\\" quote"',
      "const r1 = '\\''",
    ].join("\n");
    expect(scanGoFileSoundness(target, safeStrings)).toEqual([]);
  });

  it("enforces required Gobra contracts on exported functions and SPOTs", () => {
    const missingEnsures = [
      "package quotamath",
      "/*@",
      "decreases",
      "@*/",
      "func Foo(x int64) int64 { return x }",
    ].join("\n");
    const coreRes = scanRequiredContracts(target, missingEnsures, "core");
    expect(coreRes.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Foo missing Gobra ensures clause"),
      ]),
    );

    const missingAssert = [
      "package quotamath",
      "/*@",
      "decreases",
      "@*/",
      "func SpotEmpty() {",
      "  _ = 1",
      "}",
    ].join("\n");
    const spotRes = scanRequiredContracts(target, missingAssert, "spot");
    expect(spotRes.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("SpotEmpty missing Gobra assert"),
      ]),
    );
  });
});

describe("Gobra output parser, integrity, refute anchoring & mutation fail-closed (P1-1 & P2-1)", () => {
  it("fails closed on unparsed nonzero exit, JVM/Z3 crash, timeout, and error count mismatch", () => {
    const unparsedNonzero = {
      exitCode: 1,
      timedOut: false,
      spawnError: undefined,
      parsed: parseGobraOutput("Gobra 0.1.0-SNAPSHOT\nFatal Z3 solver error\n"),
    };
    expect(checkGobraRunIntegrity(unparsedNonzero).length).toBeGreaterThan(0);
    expect(
      classifyMutationRun(unparsedNonzero, "Postcondition might not hold."),
    ).toMatchObject({ status: "ERROR", killed: false, hardError: true });

    const crashed = {
      exitCode: 1,
      timedOut: false,
      spawnError: undefined,
      parsed: parseGobraOutput(
        'Exception in thread "main" java.lang.StackOverflowError\nGobra found 1 error.\n\t<x.go:1:1> Postcondition might not hold.\n',
      ),
    };
    expect(checkGobraRunIntegrity(crashed)).toEqual(
      expect.arrayContaining([expect.stringContaining("internal crash")]),
    );
    expect(
      classifyMutationRun(crashed, "Postcondition might not hold."),
    ).toMatchObject({ status: "ERROR", killed: false, hardError: true });

    const timedOut = {
      exitCode: null,
      timedOut: true,
      spawnError: undefined,
      parsed: parseGobraOutput(""),
    };
    expect(checkGobraRunIntegrity(timedOut)).toEqual(
      expect.arrayContaining([expect.stringContaining("timed out")]),
    );
    expect(
      classifyMutationRun(timedOut, "Postcondition might not hold."),
    ).toMatchObject({ status: "ERROR", killed: false, hardError: true });

    const countMismatch = {
      exitCode: 1,
      timedOut: false,
      spawnError: undefined,
      parsed: parseGobraOutput(
        "Gobra found 2 errors.\n\t<x.go:5:1> Postcondition might not hold.\n",
      ),
    };
    expect(checkGobraRunIntegrity(countMismatch)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "declared error count (2) != parsed diagnostics (1)",
        ),
      ]),
    );

    const exitZeroWithErrors = {
      exitCode: 0,
      timedOut: false,
      spawnError: undefined,
      parsed: parseGobraOutput(
        "Gobra found 1 error.\n\t<x.go:5:1> Postcondition might not hold.\n",
      ),
    };
    expect(checkGobraRunIntegrity(exitZeroWithErrors)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "exited 0 despite reporting verification errors",
        ),
      ]),
    );
  });

  it("anchors EXPECT_GOBRA_ERROR category and rejects precondition, syntax, and type errors as refute kills", () => {
    const parsedPre = parseGobraOutput(
      "Gobra found 1 error.\n\t<refute.go:10:5> Precondition might not hold. Assertion Postcondition might not hold might not hold.\n",
    );
    expect(
      matchAnchoredRefuteDiagnostic(
        parsedPre.errors[0],
        "Postcondition might not hold.",
      ),
    ).toMatchObject({
      matched: false,
      reason: expect.stringContaining("precondition failure"),
    });

    const parsedSyntax = parseGobraOutput(
      "Gobra found 1 error.\n\t<refute.go:10:5> refute.go:10:5:error: syntax error near Postcondition might not hold.\n",
    );
    expect(
      matchAnchoredRefuteDiagnostic(
        parsedSyntax.errors[0],
        "Postcondition might not hold.",
      ),
    ).toMatchObject({
      matched: false,
      reason: expect.stringContaining("syntax/type error"),
    });

    const parsedPost = parseGobraOutput(
      "Gobra found 1 error.\n\t<refute.go:12:9> Postcondition might not hold.\nAssertion scope == LimitScopeNone might not hold.\n",
    );
    expect(
      matchAnchoredRefuteDiagnostic(
        parsedPost.errors[0],
        "Postcondition might not hold.",
      ),
    ).toEqual({ matched: true, reason: null });

    expect(
      parseRefuteExpectation(
        "bad_refute.go",
        "//go:build ignore\n// EXPECT_GOBRA_ERROR: Precondition might not hold.\npackage quotamath\n",
      ),
    ).toMatchObject({ ok: false });
  });
});

describe("Gobra cache offline fail-closed & formal-gate integration (P1-3 & P2-2)", () => {
  it("fails closed offline by default when pinned cache is missing or mismatched without calling fetch", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "linger-gobra-cache-"));
    let fetchCalls = 0;
    const fakeFetch = async () => {
      fetchCalls += 1;
      throw new Error("network must not be called in offline mode");
    };
    const cfg = {
      envKey: "TEST_GOBRA_JAR_OFFLINE",
      cacheDir: path.join(tempDir, "gobra"),
      archiveName: "tool.zip",
      archiveUrl: "https://example.invalid/tool.zip",
      archiveSha256: "0".repeat(64),
      binaryRelPath: "server/server.jar",
      binarySha256: "1".repeat(64),
    };

    try {
      await expect(
        ensureCachedBinary(cfg, {
          allowDownload: false,
          env: {},
          fetchImpl: fakeFetch,
        }),
      ).rejects.toThrow(/Offline fail-closed.*--download/);
      expect(fetchCalls).toBe(0);

      // Mismatched cached binary also fails closed offline without deleting or fetching.
      const binPath = path.join(cfg.cacheDir, "unpacked", cfg.binaryRelPath);
      mkdirSync(path.dirname(binPath), { recursive: true });
      writeFileSync(binPath, "corrupted-bytes", "utf8");
      await expect(
        ensureCachedBinary(cfg, {
          allowDownload: false,
          env: {},
          fetchImpl: fakeFetch,
        }),
      ).rejects.toThrow(/Offline cache SHA-256 mismatch.*--download/);
      expect(fetchCalls).toBe(0);

      // Valid cached binary resolves cleanly offline with 0 network calls.
      const goodPayload = "valid-pinned-binary";
      writeFileSync(binPath, goodPayload, "utf8");
      const goodSha = createHash("sha256").update(goodPayload).digest("hex");
      const resolved = await ensureCachedBinary(
        { ...cfg, binarySha256: goodSha },
        { allowDownload: false, env: {}, fetchImpl: fakeFetch },
      );
      expect(resolved).toBe(binPath);
      expect(fetchCalls).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("passes --static-only against the real repository and wires fail-closed into formal-gate.mjs", async () => {
    const staticRes = runStaticCheck(REPO_ROOT);
    expect(staticRes.failures).toEqual([]);
    expect(staticRes.verdict).toBe("PASS");
    expect(staticRes.exportedFunctions).toBeGreaterThanOrEqual(17);
    expect(staticRes.spots).toBeGreaterThanOrEqual(12);
    expect(staticRes.refutedTwins).toBeGreaterThanOrEqual(8);
    expect(staticRes.mutants).toBeGreaterThanOrEqual(15);

    // Verify formal-gate.mjs fails closed if the Gobra static gate fails.
    const dir = mkdtempSync(path.join(tmpdir(), "linger-formal-gobra-wire-"));
    const failGobraScript = path.join(dir, "fail-gobra.mjs");
    writeFileSync(
      failGobraScript,
      [
        'console.error("FAIL: synthetic soundness violation");',
        'console.log("GOBRA_TRUST_GATE_REPORT " + JSON.stringify({ verdict: "FAIL", mode: "static-only" }));',
        "process.exit(1);",
      ].join("\n"),
    );
    try {
      const emptyManifest = {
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
        models: [],
      };
      const passRun = await runFormalGate({ manifest: emptyManifest });
      expect(passRun.ok).toBe(true);
      expect(passRun.report.gobraStaticCheck).toMatchObject({
        id: "inferencepool-quotamath-gobra",
        mode: "static-only",
        verdict: "PASS",
      });

      const failRun = await runFormalGate({
        manifest: emptyManifest,
        gobraStaticCommand: [process.execPath, failGobraScript],
      });
      expect(failRun.ok).toBe(false);
      expect(failRun.report.gobraStaticCheck).toMatchObject({
        verdict: "FAIL",
        exitCode: 1,
      });

      // Verify --crosscheck ALSO runs gobra static check and fails closed when it fails.
      const passReplay = path.join(dir, "pass-replay.mjs");
      const demoManifestPath = path.join(dir, "crosscheck-manifest.json");
      writeFileSync(
        demoManifestPath,
        JSON.stringify({
          schemaVersion: 1,
          minTraces: 30,
          negativeProbes: [{ id: "neg-1", steps: [{ action: "Bad" }] }],
        }),
      );
      writeFileSync(
        passReplay,
        [
          'console.log("Verdict: PASS");',
          'console.log("CROSSCHECK_REPORT " + JSON.stringify({',
          '  modelId: "demo",',
          '  traceModule: "TraceDemo",',
          '  tool: { name: "TLC", version: "1.7.4" },',
          "  minTraces: 30,",
          "  totalTraces: 32,",
          "  agrees: 32,",
          "  disagrees: 0,",
          "  errors: 0,",
          "  negativeProbes: { total: 1, rejected: 1, vacuous: 0, errors: 0 },",
          "  negativeProbePrefixes: { total: 1, agreed: 1, disagreed: 0, errors: 0 },",
          "  durationMs: 100,",
          "  recorderDurationMs: 20,",
          "  replayDurationMs: 80,",
          '  verdict: "PASS",',
          "  failureReasons: [],",
          "}));",
        ].join("\n"),
      );
      const crosscheckManifest = {
        ...emptyManifest,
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

      const crosscheckPass = await runFormalGate({
        manifest: crosscheckManifest,
        crosscheck: true,
      });
      expect(crosscheckPass.ok).toBe(true);
      expect(crosscheckPass.report.gobraStaticCheck).toMatchObject({
        id: "inferencepool-quotamath-gobra",
        mode: "static-only",
        verdict: "PASS",
      });

      const crosscheckFail = await runFormalGate({
        manifest: crosscheckManifest,
        crosscheck: true,
        gobraStaticCommand: [process.execPath, failGobraScript],
      });
      expect(crosscheckFail.ok).toBe(false);
      expect(crosscheckFail.report.gobraStaticCheck).toMatchObject({
        verdict: "FAIL",
        exitCode: 1,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
