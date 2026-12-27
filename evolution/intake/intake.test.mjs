import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  MAX_REPRO_COMMAND_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_TITLE_LENGTH,
  sanitizeReproCommand,
  sanitizeTextPaths,
} from "../formal-report-parser.mjs";
import {
  buildDispatchPlan,
  computePriorityScore,
  normalizeIntakeItem,
  renderHumanBatchDigest,
} from "./dispatch-planner.mjs";
import {
  SCHEMA_VERSION,
  classifyAutonomyTier,
  computeFindingId,
  extractEvidenceFromBody,
  extractFindingIdFromBody,
  extractFindingMetadataFromBody,
  findingLabels,
  renderFindingIssueBody,
  validateFinding,
} from "./finding-schema.mjs";
import {
  adaptFormalVerificationBatch,
  adaptFormalVerificationResult,
  ingestFindings,
  parseArguments,
  parseFindingsInput,
} from "./ingest-findings.mjs";

const INTAKE_DIR = path.dirname(fileURLToPath(import.meta.url));
const INGEST_CLI = path.join(INTAKE_DIR, "ingest-findings.mjs");
const DISPATCH_CLI = path.join(INTAKE_DIR, "dispatch-planner.mjs");

function makeFinding(overrides = {}) {
  return {
    schema_version: 1,
    source: "verify-map",
    severity: "p1",
    title: "Room reply thread skips unread counter reset",
    summary: "Opening a thread from global search leaves the unread badge set.",
    owner_role: "evolver",
    repro_command: "pnpm --filter @linger/web test unread-reset.test.tsx",
    evidence_paths: ["artifacts/unread-trace.json"],
    estimated_score_impact: 6,
    upstream_touch_risk: "low",
    created_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

describe("finding-schema", () => {
  it("computes deterministic 16-char SHA-256 finding IDs with collision-safe framing", () => {
    const first = computeFindingId({
      source: "ci-failure",
      owner_role: "evolver",
      title: "  Flaky   Web  Test  ",
      repro_command: "pnpm --filter @linger/web   test app.test.tsx",
    });
    const second = computeFindingId({
      source: "CI-FAILURE",
      owner_role: "EVOLVER",
      title: "flaky web test",
      repro_command: "pnpm --filter @linger/web test app.test.tsx",
    });
    const differentRepro = computeFindingId({
      source: "ci-failure",
      owner_role: "evolver",
      title: "flaky web test",
      repro_command: "pnpm --filter @linger/web test other.test.tsx",
    });

    assert.match(first, /^[a-f0-9]{16}$/);
    assert.equal(first, second);
    assert.notEqual(first, differentRepro);

    const frameA = computeFindingId({
      source: "ci-failure",
      owner_role: "evolver",
      title: "a|b",
      repro_command: "c",
    });
    const frameB = computeFindingId({
      source: "ci-failure",
      owner_role: "evolver",
      title: "a",
      repro_command: "b|c",
    });
    assert.notEqual(frameA, frameB);
  });

  it("validates canonical findings, fills defaults, and rejects malformed inputs", () => {
    const result = validateFinding(
      {
        source: "dogfood-probe",
        severity: "p2",
        title: "Sidebar scroll position resets on reconnect",
        summary: "Reconnecting WebSocket resets scroll offset to 0.",
        owner_role: "ux-auditor",
        repro_command: "pnpm --filter @linger/web test sidebar.test.tsx",
        evidence_paths: ["logs/a.log", "logs/a.log", "logs/b.log"],
      },
      { now: "2026-12-05T00:00:00Z" },
    );

    assert.equal(result.valid, true);
    assert.deepEqual(result.errors, []);
    assert.equal(result.normalized.schema_version, SCHEMA_VERSION);
    assert.match(result.normalized.id, /^[a-f0-9]{16}$/);
    assert.equal(result.normalized.autonomy_tier, "green");
    assert.equal(result.normalized.upstream_touch_risk, "low");
    assert.equal(result.normalized.estimated_score_impact, 0);
    assert.equal(result.normalized.created_at, "2026-12-05T00:00:00Z");
    assert.deepEqual(result.normalized.evidence_paths, [
      "logs/a.log",
      "logs/b.log",
    ]);

    const invalid = validateFinding({
      schema_version: 2,
      source: "unknown-source",
      severity: "p9",
      owner_role: "mystery-role",
      title: "   ",
      summary: "",
      estimated_score_impact: 150,
      upstream_touch_risk: "extreme",
      autonomy_tier: "blue",
      created_at: "not-a-date",
      touches_evaluator: "yes",
    });

    assert.equal(invalid.valid, false);
    assert.equal(invalid.normalized, null);
    assert.ok(invalid.errors.length >= 9);
  });

  it("enforces autonomy tier rules and never downgrades red or yellow safety guards", () => {
    assert.equal(
      classifyAutonomyTier(
        makeFinding({
          source: "verify-map",
          repro_command: "pnpm test",
          upstream_touch_risk: "medium",
        }),
      ),
      "green",
    );

    assert.equal(
      classifyAutonomyTier(
        makeFinding({
          source: "ux-audit",
          owner_role: "feature-ideation",
          repro_command: "pnpm test",
          autonomy_tier: "green",
        }),
      ),
      "yellow",
    );

    assert.equal(
      classifyAutonomyTier(
        makeFinding({
          source: "perf-audit",
          upstream_touch_risk: "high",
          repro_command: "pnpm test",
          autonomy_tier: "green",
        }),
      ),
      "yellow",
    );

    assert.equal(
      classifyAutonomyTier(
        makeFinding({
          source: "ux-audit",
          large_ui_redesign: true,
          repro_command: "pnpm test",
          autonomy_tier: "green",
        }),
      ),
      "yellow",
    );

    // Explicit autonomy_tier may escalate safety upward.
    assert.equal(
      classifyAutonomyTier(
        makeFinding({
          source: "verify-map",
          repro_command: "pnpm test",
          upstream_touch_risk: "low",
          autonomy_tier: "yellow",
        }),
      ),
      "yellow",
    );
    assert.equal(
      classifyAutonomyTier(
        makeFinding({
          source: "verify-map",
          repro_command: "pnpm test",
          upstream_touch_risk: "low",
          autonomy_tier: "red",
        }),
      ),
      "red",
    );

    // Red guards can never be downgraded by explicit autonomy_tier.
    for (const redCase of [
      { source: "security-audit", autonomy_tier: "green" },
      { owner_role: "security-auditor", autonomy_tier: "yellow" },
      { touches_evaluator: true, autonomy_tier: "green" },
      { schema_breaking: true, autonomy_tier: "yellow" },
    ]) {
      const finding = makeFinding(redCase);
      assert.equal(classifyAutonomyTier(finding), "red");
      const validated = validateFinding(finding);
      assert.equal(validated.valid, true);
      assert.equal(validated.normalized.autonomy_tier, "red");
    }
  });

  it("renders issue body with deduplication marker, sections, metadata JSON, and canonical labels", () => {
    const validated = validateFinding(
      makeFinding({
        repro_command: "echo ```fence``` && pnpm test",
        evidence_paths: ["trace/repro.log", "trace/screen.png"],
      }),
    );
    const finding = validated.normalized;
    const body = renderFindingIssueBody(finding);
    const labels = findingLabels(finding);

    assert.ok(body.includes(`<!-- lingerx-finding-id:${finding.id} -->`));
    assert.ok(body.includes("## Repro"));
    assert.ok(body.includes("## Evidence"));
    assert.ok(body.includes("## Routing Metadata"));
    assert.ok(body.includes("````sh"));
    assert.equal(extractFindingIdFromBody(body), finding.id);

    const meta = extractFindingMetadataFromBody(body);
    assert.equal(meta.id, finding.id);
    assert.equal(meta.source, finding.source);
    assert.equal(meta.severity, finding.severity);
    assert.equal(meta.autonomy_tier, finding.autonomy_tier);
    assert.equal(meta.repro_command, finding.repro_command);
    assert.deepEqual(meta.evidence_paths, finding.evidence_paths);

    const extractedEvidence = extractEvidenceFromBody(body);
    assert.equal(extractedEvidence.repro_command, finding.repro_command);
    assert.deepEqual(extractedEvidence.evidence_paths, finding.evidence_paths);

    assert.deepEqual(labels, [
      "evolution:intake",
      "severity:p1",
      "tier:green",
      "owner:evolver",
      "source:verify-map",
    ]);
  });
});

describe("ingest-findings", () => {
  it("parses single object, JSON array, and JSONL finding inputs", () => {
    const a = makeFinding({ title: "Bug A" });
    const b = makeFinding({ title: "Bug B" });

    assert.equal(parseFindingsInput(JSON.stringify(a), "one.json").length, 1);
    assert.equal(
      parseFindingsInput(JSON.stringify([a, b]), "many.json").length,
      2,
    );
    assert.equal(
      parseFindingsInput(
        `${JSON.stringify(a)}\n\n${JSON.stringify(b)}\n`,
        "many.jsonl",
      ).length,
      2,
    );
  });

  it("deduplicates against open issues and comments on repeat only when evidence or repro changes", () => {
    const original = validateFinding(makeFinding()).normalized;
    const existingBody = renderFindingIssueBody(original);
    const existingIssues = [
      {
        number: 42,
        title: original.title,
        body: existingBody,
        labels: findingLabels(original),
        createdAt: original.created_at,
      },
    ];

    const unchanged = makeFinding();
    const withNewEvidence = makeFinding({
      evidence_paths: [
        "artifacts/unread-trace.json",
        "artifacts/second-repro.log",
      ],
    });
    const brandNew = makeFinding({
      title: "New crash on desktop resume",
      repro_command: "make -C apps/teamhub test",
    });

    // Without --comment-on-repeat: both duplicates are skipped.
    const skipReport = ingestFindings(
      [unchanged, withNewEvidence, brandNew, brandNew],
      {
        existingIssues,
        dryRun: true,
        commentOnRepeat: false,
      },
    );
    assert.equal(skipReport.counts.skipped_duplicate, 3);
    assert.equal(skipReport.counts.planned_create, 1);
    assert.equal(skipReport.results[0].status, "skipped_duplicate");
    assert.equal(skipReport.results[1].status, "skipped_duplicate");
    assert.equal(skipReport.results[2].status, "planned_create");
    assert.equal(skipReport.results[3].status, "skipped_duplicate");

    // With --comment-on-repeat and mock ghRunner: unchanged skips, new evidence comments, new creates.
    const calls = [];
    const mockGh = (args, stdin) => {
      calls.push({ args, stdin });
      if (args[0] === "issue" && args[1] === "create") {
        return "https://github.com/oldwinter/linger/issues/99\n";
      }
      return "";
    };

    const liveReport = ingestFindings(
      [unchanged, withNewEvidence, withNewEvidence, brandNew],
      {
        repo: "oldwinter/linger",
        existingIssues,
        dryRun: false,
        commentOnRepeat: true,
        ghRunner: mockGh,
      },
    );

    assert.equal(liveReport.counts.skipped_duplicate, 2);
    assert.equal(liveReport.counts.commented_repeat, 1);
    assert.equal(liveReport.counts.created, 1);
    assert.equal(liveReport.results[1].existing_issue_number, 42);
    assert.deepEqual(liveReport.results[1].new_evidence_paths, [
      "artifacts/second-repro.log",
    ]);
    assert.equal(liveReport.results[3].issue_number, 99);

    assert.equal(calls.length, 2);
    assert.equal(calls[0].args[1], "comment");
    assert.ok(calls[0].args.includes("42"));
    assert.ok(calls[0].args.includes("--repo"));
    assert.ok(calls[0].stdin.includes("artifacts/second-repro.log"));
    assert.equal(calls[1].args[1], "create");
    assert.ok(calls[1].args.includes("evolution:intake"));
    assert.ok(calls[1].stdin.includes("<!-- lingerx-finding-id:"));
  });

  it("adapts formal-verification updated_bug output into a validated p0 formal-verify finding", () => {
    const adapted = adaptFormalVerificationResult(
      {
        suite: "document-durability",
        status: "updated_bug",
        invariant: "CommittedEditsPreserved",
        repro_command:
          "node .agents/skills/document-durability/scripts/check.mjs",
        patch_path: "artifacts/tla/counterexample.patch",
        summary: "Lost-reply drain overwrites committed server sequence.",
      },
      { now: "2026-12-05T00:00:00Z" },
    );

    assert.equal(adapted.adapted, true);
    assert.equal(adapted.finding.source, "formal-verify");
    assert.equal(adapted.finding.severity, "p0");
    assert.equal(adapted.finding.autonomy_tier, "green");
    assert.equal(adapted.finding.owner_role, "evolver");
    assert.deepEqual(adapted.finding.evidence_paths, [
      "artifacts/tla/counterexample.patch",
    ]);
    assert.match(adapted.finding.title, /document-durability/);
    assert.match(adapted.finding.title, /CommittedEditsPreserved/);

    const nonBug = adaptFormalVerificationResult({
      suite: "document-durability",
      status: "pass",
      invariant: "CommittedEditsPreserved",
    });
    assert.equal(nonBug.adapted, false);
    assert.equal(nonBug.skipped, true);
  });

  it("adapts formal-gate (TLC, TLA-ts, PR #2631 fields) and Tear batches into deterministic p0 formal-verify findings", () => {
    const now = "2026-12-27T00:00:00.000Z";
    const passingFormalGate = {
      schemaVersion: 1,
      startedAt: "2026-12-27T00:00:00.000Z",
      models: [
        {
          id: "document-durability",
          skill: ".agents/skills/document-durability",
          command: ["/opt/homebrew/bin/node", "/abs/path/check.mjs"],
          states: { distinct: 438, generated: 1021 },
          coverage: "complete",
          errors: [],
          exitCode: 0,
        },
        {
          id: "runner-operation-lifecycle",
          skill: ".agents/skills/runner-operation-lifecycle",
          states: { distinct: 87114, generated: 601484 },
          coverage: "complete",
          errors: [],
          exitCode: 0,
        },
      ],
      tlaTsModels: [
        {
          id: "pressure-cooldown",
          script: "scripts/formal/tla-ts/models/pressureCooldown.tla.ts",
          states: { generated: 37, distinct: 26, left: 0 },
          coverage: "complete",
          errors: [],
          exitCode: 0,
        },
      ],
    };

    const greenGateBatch = adaptFormalVerificationBatch(passingFormalGate, {
      now,
    });
    assert.deepEqual(greenGateBatch.errors, []);
    assert.equal(greenGateBatch.findings.length, 0);
    assert.equal(greenGateBatch.skippedNonBugCount, 3);

    // Mixed formal-gate failures including PR #2631 verdict, leftOnQueue, and mutationChecks (array + object)
    const failingFormalGate = {
      ...passingFormalGate,
      models: [
        {
          ...passingFormalGate.models[0],
          exitCode: 1,
          coverage: "incomplete",
          verdict: "COUNTEREXAMPLE",
          leftOnQueue: 4,
          errors: ["missing PASS results: CommittedEditsPreserved"],
        },
        passingFormalGate.models[1],
      ],
      tlaTsModels: [
        {
          ...passingFormalGate.tlaTsModels[0],
          states: { generated: 37, distinct: 26, left: 3 },
          errors: ["state queue is not empty: 3"],
          exitCode: 1,
          coverage: "incomplete",
        },
      ],
      mutationChecks: [
        {
          id: "document-durability",
          mutationsManifest:
            ".agents/skills/document-durability/mutations.json",
          expectedMutations: 3,
          killedMutations: 2,
          verdict: "FAIL",
          errors: ["only 2/3 mutations were killed"],
          exitCode: 1,
        },
        {
          id: "runner-operation-lifecycle",
          expectedMutations: 2,
          killedMutations: 2,
          verdict: "PASS",
          errors: [],
          exitCode: 0,
        },
      ],
    };

    const gateBatch = adaptFormalVerificationBatch(failingFormalGate, { now });
    assert.deepEqual(gateBatch.errors, []);
    assert.equal(gateBatch.findings.length, 3);
    assert.equal(gateBatch.skippedNonBugCount, 2);

    for (const finding of gateBatch.findings) {
      assert.equal(validateFinding(finding, { now }).valid, true);
      assert.equal(finding.schema_version, SCHEMA_VERSION);
      assert.equal(finding.severity, "p0");
      assert.equal(finding.source, "formal-verify");
      assert.equal(finding.autonomy_tier, "green");
      assert.match(finding.id, /^[a-f0-9]{16}$/);
      assert.ok(
        !finding.repro_command.includes("/opt/homebrew"),
        "repro_command must stay repo-relative and machine-independent",
      );
      assert.deepEqual(findingLabels(finding), [
        "evolution:intake",
        "severity:p0",
        "tier:green",
        "owner:evolver",
        "source:formal-verify",
      ]);
    }
    assert.match(gateBatch.findings[0].title, /document-durability/);
    assert.match(gateBatch.findings[0].summary, /COUNTEREXAMPLE/);
    assert.match(gateBatch.findings[0].summary, /leftOnQueue=4/);
    assert.match(gateBatch.findings[1].title, /pressure-cooldown/);
    assert.match(gateBatch.findings[2].title, /mutation check failed/);

    // Deterministic fingerprint: rerunning with different state counts/error prose produces the same finding ID
    const gateBatchRepeat = adaptFormalVerificationBatch(
      {
        ...failingFormalGate,
        models: [
          {
            ...failingFormalGate.models[0],
            states: { distinct: 999, generated: 2000 },
            errors: ["different trace detail"],
          },
          passingFormalGate.models[1],
        ],
      },
      { now: "2026-12-28T00:00:00.000Z" },
    );
    assert.equal(gateBatchRepeat.findings[0].id, gateBatch.findings[0].id);

    // Top-level ok: false fallback with zero failing entries
    const okFalseFallback = adaptFormalVerificationBatch(
      { ok: false, models: [], tlaTsModels: [] },
      { now },
    );
    assert.deepEqual(okFalseFallback.errors, []);
    assert.equal(okFalseFallback.findings.length, 1);
    assert.equal(okFalseFallback.findings[0].severity, "p0");
    assert.equal(okFalseFallback.findings[0].source, "formal-verify");

    // Top-level object mutationChecks failure
    const objMutationFail = adaptFormalVerificationBatch(
      { ...passingFormalGate, mutationChecks: { ok: false, failed: 2 } },
      { now },
    );
    assert.deepEqual(objMutationFail.errors, []);
    assert.equal(objMutationFail.findings.length, 1);
    assert.equal(objMutationFail.skippedNonBugCount, 3);
    assert.match(objMutationFail.findings[0].summary, /failed=2/);

    // Empty formal-gate without ok:false fails closed with an error
    const emptyGate = adaptFormalVerificationBatch(
      { models: [], tlaTsModels: [] },
      { now },
    );
    assert.equal(emptyGate.findings.length, 0);
    assert.ok(emptyGate.errors.length > 0);

    // Tear --formal-out passing, failing, mixed, and single-entry payloads
    const tearSuitePass = {
      schema_version: 1,
      runner: "evolution/guards/run-tear-suite.mjs",
      discovered_models: 2,
      executed_models: 2,
      passed_models: 2,
      failed_models: 0,
      masked_models: 0,
      tla_violations: 0,
      results: [
        {
          id: "model-queue",
          target:
            "apps/node-services/src/agent/runner-gateway/model-queue.tear.ts",
          status: "pass",
          passed: true,
          runs: 200,
          failed_runs: 0,
        },
        {
          id: "savings-ledger",
          target: "apps/node-services/src/hybrid-router/savings-ledger.tear.ts",
          status: "pass",
          passed: true,
          runs: 200,
          failed_runs: 0,
        },
      ],
    };
    const tearGreen = adaptFormalVerificationBatch(tearSuitePass, { now });
    assert.deepEqual(tearGreen.errors, []);
    assert.equal(tearGreen.findings.length, 0);
    assert.equal(tearGreen.skippedNonBugCount, 2);

    const tearSuiteMixed = {
      ...tearSuitePass,
      passed_models: 1,
      failed_models: 1,
      tla_violations: 1,
      results: [
        tearSuitePass.results[0],
        {
          ...tearSuitePass.results[1],
          status: "violated",
          passed: false,
          failed_runs: 1,
          replay_token: "tpbt1_run_a",
          failure_name: "disk-ref-model-matches-memory",
          failure_message: "expected claude, observed gpt-5",
        },
      ],
    };
    const tearMixedBatch = adaptFormalVerificationBatch(tearSuiteMixed, {
      now,
    });
    assert.deepEqual(tearMixedBatch.errors, []);
    assert.equal(tearMixedBatch.findings.length, 1);
    assert.equal(tearMixedBatch.skippedNonBugCount, 1);
    assert.equal(tearMixedBatch.findings[0].severity, "p0");
    assert.equal(tearMixedBatch.findings[0].source, "formal-verify");
    assert.equal(tearMixedBatch.findings[0].autonomy_tier, "green");
    assert.match(tearMixedBatch.findings[0].title, /tear\/savings-ledger/);
    assert.match(
      tearMixedBatch.findings[0].title,
      /disk-ref-model-matches-memory/,
    );
    assert.deepEqual(tearMixedBatch.findings[0].evidence_paths, [
      "apps/node-services/src/hybrid-router/savings-ledger.tear.ts",
    ]);

    // Same Tear model/assertion with a different replay_token produces identical dedupe ID
    const singleTearFail = adaptFormalVerificationBatch(
      {
        id: "savings-ledger",
        target: "apps/node-services/src/hybrid-router/savings-ledger.tear.ts",
        status: "violated",
        passed: false,
        runs: 50,
        failed_runs: 2,
        replay_token: "tpbt1_run_b",
        failure_name: "disk-ref-model-matches-memory",
        failure_message: "different seed failure",
      },
      { now },
    );
    assert.deepEqual(singleTearFail.errors, []);
    assert.equal(singleTearFail.findings.length, 1);
    assert.equal(singleTearFail.findings[0].id, tearMixedBatch.findings[0].id);

    // Mixed array containing formal-gate + Tear + legacy updated_bug + legacy pass
    const combinedBatch = adaptFormalVerificationBatch(
      [
        passingFormalGate,
        tearSuiteMixed,
        {
          suite: "document-durability",
          status: "updated_bug",
          invariant: "CommittedEditsPreserved",
          repro_command:
            "node .agents/skills/document-durability/scripts/check.mjs",
        },
        {
          suite: "runner-operation-lifecycle",
          status: "pass",
          invariant: "ProbeIsolation",
        },
      ],
      { now },
    );
    assert.deepEqual(combinedBatch.errors, []);
    assert.equal(combinedBatch.findings.length, 2);
    assert.equal(combinedBatch.skippedNonBugCount, 5);
  });

  it("supports repeatable --from-formal-result CLI flags for combined formal-gate and Tear reports", () => {
    const parsed = parseArguments([
      "--from-formal-result",
      "gate.json",
      "--from-formal-result",
      "tear.json",
      "--dry-run",
      "--json",
    ]);
    assert.deepEqual(parsed.fromFormalResults, ["gate.json", "tear.json"]);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lingerx-formal-cli-"));
    try {
      const existingIssuesPath = path.join(tmpDir, "empty-issues.json");
      const gatePath = path.join(tmpDir, "formal-gate.json");
      const tearPath = path.join(tmpDir, "tear-formal.json");
      writeFileSync(existingIssuesPath, "[]", "utf8");
      writeFileSync(
        gatePath,
        JSON.stringify({
          schemaVersion: 1,
          startedAt: "2026-12-27T00:00:00.000Z",
          models: [
            {
              id: "document-durability",
              skill: ".agents/skills/document-durability",
              coverage: "incomplete",
              errors: ["CommittedEditsPreserved violated"],
              exitCode: 1,
            },
          ],
          tlaTsModels: [
            {
              id: "pressure-cooldown",
              script: "scripts/formal/tla-ts/models/pressureCooldown.tla.ts",
              states: { generated: 37, distinct: 26, left: 0 },
              coverage: "complete",
              errors: [],
              exitCode: 0,
            },
          ],
        }),
        "utf8",
      );
      writeFileSync(
        tearPath,
        JSON.stringify({
          schema_version: 1,
          runner: "evolution/guards/run-tear-suite.mjs",
          discovered_models: 2,
          executed_models: 2,
          passed_models: 1,
          failed_models: 1,
          tla_violations: 1,
          results: [
            {
              id: "model-queue",
              target:
                "apps/node-services/src/agent/runner-gateway/model-queue.tear.ts",
              status: "pass",
              passed: true,
              runs: 20,
              failed_runs: 0,
            },
            {
              id: "download",
              target: "packages/local-installation/src/download.tear.ts",
              status: "violated",
              passed: false,
              runs: 20,
              failed_runs: 1,
              failure_name: "checksum-invariant",
              failure_message: "digest mismatch",
            },
          ],
        }),
        "utf8",
      );

      const stdout = execFileSync(
        process.execPath,
        [
          INGEST_CLI,
          "--from-formal-result",
          gatePath,
          "--from-formal-result",
          tearPath,
          "--existing-issues",
          existingIssuesPath,
          "--dry-run",
          "--json",
          "--now",
          "2026-12-27T00:00:00.000Z",
        ],
        { encoding: "utf8" },
      );
      const report = JSON.parse(stdout);
      assert.equal(report.counts.total, 2);
      assert.equal(report.counts.planned_create, 2);
      assert.equal(report.counts.skipped_non_bug, 2);
      assert.equal(report.counts.invalid, 0);
      assert.ok(
        report.results.every(
          (item) =>
            item.severity === "p0" &&
            item.source === "formal-verify" &&
            item.autonomy_tier === "green",
        ),
      );

      // P3-1 CLI compatibility: model_drift single items skip cleanly (exit 0) without aborting the batch.
      const driftPath = path.join(tmpDir, "drift.json");
      writeFileSync(
        driftPath,
        JSON.stringify([
          { id: "m", status: "model_drift" },
          { target: "apps/web/src/x.tear.ts", status: "model_drift" },
        ]),
        "utf8",
      );
      const driftStdout = execFileSync(
        process.execPath,
        [
          INGEST_CLI,
          "--from-formal-result",
          driftPath,
          "--existing-issues",
          existingIssuesPath,
          "--dry-run",
          "--json",
          "--now",
          "2026-12-27T00:00:00.000Z",
        ],
        { encoding: "utf8" },
      );
      const driftReport = JSON.parse(driftStdout);
      assert.equal(driftReport.counts.total, 0);
      assert.equal(driftReport.counts.skipped_non_bug, 2);
      assert.equal(driftReport.counts.invalid, 0);

      // P3-2 CLI fail-closed: malformed mutationChecks exits 1 instead of silently skipping.
      const badMutationPath = path.join(tmpDir, "bad-mutation.json");
      writeFileSync(
        badMutationPath,
        JSON.stringify({
          models: [
            {
              id: "document-durability",
              coverage: "complete",
              errors: [],
              exitCode: 0,
            },
          ],
          tlaTsModels: [],
          mutationChecks: [{}],
        }),
        "utf8",
      );
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [
              INGEST_CLI,
              "--from-formal-result",
              badMutationPath,
              "--existing-issues",
              existingIssuesPath,
              "--dry-run",
              "--json",
            ],
            { encoding: "utf8", stdio: "pipe" },
          ),
        (err) => err.status === 1,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("prevents fingerprint collisions for missing failure_name or unnamed models (P3-3) while staying deterministic", () => {
    const now = "2026-12-27T07:00:00.000Z";
    const tearSameModelDiffMsg = adaptFormalVerificationBatch(
      {
        results: [
          {
            id: "model-queue",
            target:
              "apps/node-services/src/agent/runner-gateway/model-queue.tear.ts",
            status: "violated",
            passed: false,
            failed_runs: 1,
            failure_message:
              "expected leases >= 0 at 2026-12-27T07:00:01Z token tpbt1_abc123 in /Users/alice/secret/debug.log",
          },
          {
            id: "model-queue",
            target:
              "apps/node-services/src/agent/runner-gateway/model-queue.tear.ts",
            status: "violated",
            passed: false,
            failed_runs: 1,
            failure_message:
              "deadlock on waiter drain at 2026-12-27T07:00:02Z token tpbt1_xyz789",
          },
        ],
      },
      { now },
    );
    assert.deepEqual(tearSameModelDiffMsg.errors, []);
    assert.equal(tearSameModelDiffMsg.findings.length, 2);
    assert.notEqual(
      tearSameModelDiffMsg.findings[0].id,
      tearSameModelDiffMsg.findings[1].id,
      "distinct failure_message violations without failure_name must not collide",
    );

    // Re-running the first failure with a new timestamp, replay token, and host path yields the exact same ID.
    const rerunFirst = adaptFormalVerificationBatch(
      {
        id: "model-queue",
        target:
          "apps/node-services/src/agent/runner-gateway/model-queue.tear.ts",
        status: "violated",
        passed: false,
        failed_runs: 3,
        failure_message:
          "expected leases >= 0 at 2026-12-28T11:22:33Z token tpbt1_different99 in /Users/bob/other/debug.log",
      },
      { now: "2026-12-28T11:22:33.000Z" },
    );
    assert.deepEqual(rerunFirst.errors, []);
    assert.equal(rerunFirst.findings.length, 1);
    assert.equal(
      rerunFirst.findings[0].id,
      tearSameModelDiffMsg.findings[0].id,
    );

    // Two unnamed formal-gate models must not collapse to the same finding ID.
    const unnamedGate = {
      models: [
        { exitCode: 1, coverage: "incomplete", errors: ["invariant A broke"] },
        { exitCode: 1, coverage: "incomplete", errors: ["invariant B broke"] },
      ],
      tlaTsModels: [],
    };
    const unnamedRun1 = adaptFormalVerificationBatch(unnamedGate, { now });
    const unnamedRun2 = adaptFormalVerificationBatch(unnamedGate, { now });
    assert.deepEqual(unnamedRun1.errors, []);
    assert.equal(unnamedRun1.findings.length, 2);
    assert.notEqual(unnamedRun1.findings[0].id, unnamedRun1.findings[1].id);
    assert.equal(unnamedRun1.findings[0].id, unnamedRun2.findings[0].id);
    assert.equal(unnamedRun1.findings[1].id, unnamedRun2.findings[1].id);
  });

  it("strips host absolute paths and enforces deterministic length caps on oversized inputs (P3-4)", () => {
    const now = "2026-12-27T07:00:00.000Z";
    const hugeTailA = `${"x".repeat(200_000)}-tail-alpha`;
    const hugeTailB = `${"x".repeat(200_000)}-tail-beta`;

    const hostileBatch = adaptFormalVerificationBatch(
      [
        {
          schemaVersion: 1,
          models: [
            {
              id: "/Users/alice/secret/custom-model",
              skill: "/Users/alice/linger/.agents/skills/document-durability",
              script: "/abs/host/run-check.mjs",
              repro_command: "/opt/homebrew/bin/node /abs/host/run-check.mjs",
              patch_path: "/Users/alice/secret/counterexample.patch",
              evidence_paths: [
                "C:\\Users\\bob\\secret\\dump.log",
                "/Users/alice/linger/apps/web/src/room.tsx",
                "\\\\fileserver\\share\\private.key",
              ],
              coverage: "incomplete",
              exitCode: 1,
              errors: [
                "boom at /Users/alice/secret/trace.log and C:\\Users\\bob\\secret\\stack.txt",
                hugeTailA,
              ],
            },
          ],
          tlaTsModels: [],
        },
        {
          id: "tear-oversized",
          target: "/abs/private/dir/leak.tear.ts",
          status: "violated",
          passed: false,
          failed_runs: 1,
          repro_command: `node /Users/alice/secret/runner.mjs ${"a".repeat(2000)}`,
          failure_message: hugeTailA,
          evidence_paths: [
            "/Users/alice/secret/tear.log",
            "C:\\Windows\\System32\\cmd.exe",
          ],
        },
        {
          id: "tear-oversized",
          target: "/abs/private/dir/leak.tear.ts",
          status: "violated",
          passed: false,
          failed_runs: 1,
          failure_message: hugeTailB,
        },
      ],
      { now },
    );

    assert.deepEqual(hostileBatch.errors, []);
    assert.equal(hostileBatch.findings.length, 3);

    const forbiddenPatterns = [
      "/Users/",
      "/abs/",
      "/opt/homebrew",
      "C:\\",
      "\\\\fileserver",
    ];
    for (const finding of hostileBatch.findings) {
      assert.equal(validateFinding(finding, { now }).valid, true);
      assert.ok(
        finding.title.length <= MAX_TITLE_LENGTH,
        `title length ${finding.title.length} exceeds ${MAX_TITLE_LENGTH}`,
      );
      assert.ok(
        finding.summary.length <= MAX_SUMMARY_LENGTH,
        `summary length ${finding.summary.length} exceeds ${MAX_SUMMARY_LENGTH}`,
      );
      assert.ok(
        finding.repro_command.length <= MAX_REPRO_COMMAND_LENGTH,
        `repro_command length ${finding.repro_command.length} exceeds ${MAX_REPRO_COMMAND_LENGTH}`,
      );
      const rendered = renderFindingIssueBody(finding);
      for (const pattern of forbiddenPatterns) {
        assert.equal(
          finding.title.includes(pattern),
          false,
          `title leaked host path ${pattern}: ${finding.title}`,
        );
        assert.equal(
          finding.summary.includes(pattern),
          false,
          `summary leaked host path ${pattern}: ${finding.summary}`,
        );
        assert.equal(
          finding.repro_command.includes(pattern),
          false,
          `repro_command leaked host path ${pattern}: ${finding.repro_command}`,
        );
        assert.equal(
          finding.evidence_paths.some((p) => p.includes(pattern)),
          false,
          `evidence_paths leaked host path ${pattern}: ${JSON.stringify(finding.evidence_paths)}`,
        );
        assert.equal(
          rendered.includes(pattern),
          false,
          `rendered issue body leaked host path ${pattern}`,
        );
      }
    }

    // Repo-scoped absolute path inside evidence_paths and skill normalized cleanly to repo-relative form.
    assert.ok(
      hostileBatch.findings[0].evidence_paths.includes("apps/web/src/room.tsx"),
    );
    assert.ok(
      hostileBatch.findings[0].evidence_paths.includes(
        ".agents/skills/document-durability/scripts/check.mjs",
      ),
    );
    // Two 200k-char failure messages differing only at the tail still produce distinct fingerprints.
    assert.notEqual(hostileBatch.findings[1].id, hostileBatch.findings[2].id);
  });

  it("preserves non-file URLs while stripping multi-slash, spaced, Unicode, quoted, UNC, and file: host paths without ReDoS (N-P3-1)", () => {
    const cases = [
      [
        "url http://127.0.0.1:3000/a/b failed",
        "url http://127.0.0.1:3000/a/b failed",
      ],
      [
        "see https://github.com/oldwinter/linger/pull/2675 and ws://127.0.0.1:8080/rtc and wss://example.com/ws",
        "see https://github.com/oldwinter/linger/pull/2675 and ws://127.0.0.1:8080/rtc and wss://example.com/ws",
      ],
      ["file:///Users/me/secret.txt", "secret.txt"],
      ["file:///Users/John Doe/secret.txt", "secret.txt"],
      ["file://localhost/Users/me/secret.txt", "secret.txt"],
      ["file:/Users/me/secret.txt", "secret.txt"],
      ["file:///C:/Users/John Doe/secret.txt", "secret.txt"],
      [
        "file:///Users/me/linger/apps/web/src/room.tsx",
        "apps/web/src/room.tsx",
      ],
      [
        "file://localhost/Users/me/linger/apps/web/src/room.tsx",
        "apps/web/src/room.tsx",
      ],
      ["crash at ///Users/alice/secret/x.log", "crash at x.log"],
      ["//server/share/secret.log", "secret.log"],
      ["/srv/My Folder/secret.txt", "secret.txt"],
      ["/Users/John Doe/secret/file.ts", "file.ts"],
      ["/Users/John Doe/My Secret Dir/file.ts", "file.ts"],
      ["/Users/a b c d e/file.ts", "file.ts"],
      ["/data/a b c d e/f.log", "f.log"],
      ["/Users/me/project+1/secret.tear.ts", "secret.tear.ts"],
      ["/Users/café/secret.tear.ts", "secret.tear.ts"],
      ["(see /Users/alice/app(1)/secret.log)", "(see secret.log)"],
      ["C:\\Program Files (x86)\\My App\\secret\\app.exe", "app.exe"],
      ["C:\\a b c d e\\x.txt", "x.txt"],
      ["\\\\server\\My Share\\secret\\x.txt", "x.txt"],
      ["/tmp/a/x.ts and /tmp/b/y.ts", "x.ts and y.ts"],
      ["/tmp/a/x and /tmp/b/y", "x and y"],
      ['see "/tmp/a/x.ts and /tmp/b/y.ts" now', 'see "x.ts and y.ts" now'],
      [
        "Failed at /srv/My Folder/secret.txt: boom",
        "Failed at secret.txt: boom",
      ],
      [
        "http://localhost:3000/a/b and file:///Users/John Doe/secret.txt",
        "http://localhost:3000/a/b and secret.txt",
      ],
      ["path:/Users/alice/secret.txt", "path:secret.txt"],
      ["user@/Users/alice/secret.txt", "user@secret.txt"],
      ["failed\uff1a/Users/alice/secret.txt", "failed\uff1asecret.txt"],
      ["failed\u2192/Users/alice/secret.txt", "failed\u2192secret.txt"],
      ["caf\u00e9/sub/file.ts", "caf\u00e9/sub/file.ts"],
    ];

    for (const [input, expected] of cases) {
      assert.equal(sanitizeTextPaths(input), expected);
    }

    // Quoted and unquoted spaced paths in repro_command never bypass sanitization.
    assert.equal(
      sanitizeReproCommand('cat "/Users/John Doe/secret/a.txt"', ""),
      'cat "a.txt"',
    );
    assert.equal(
      sanitizeReproCommand(
        'cat "/Users/John Doe/secret/a.txt"',
        "pnpm formal:check",
      ),
      "pnpm formal:check",
    );
    assert.equal(
      sanitizeReproCommand("cat /srv/My Folder/secret.txt", ""),
      "cat secret.txt",
    );
    assert.equal(
      sanitizeReproCommand(
        "cat /srv/My Folder/secret.txt",
        "pnpm formal:check",
      ),
      "pnpm formal:check",
    );
    assert.equal(
      sanitizeReproCommand("cat file:///Users/John Doe/secret.txt", ""),
      "cat secret.txt",
    );
    assert.equal(
      sanitizeReproCommand(
        'node "/Users/John Doe/linger/scripts/formal/formal-gate.mjs"',
        "pnpm formal:check",
      ),
      'node "scripts/formal/formal-gate.mjs"',
    );
    assert.equal(
      sanitizeReproCommand(
        "node /srv/My Folder/linger/scripts/formal/formal-gate.mjs",
        "pnpm formal:check",
      ),
      "node scripts/formal/formal-gate.mjs",
    );

    // 300k-character adversarial stress inputs complete in linear time without ReDoS (< 500ms CI-safe bound).
    sanitizeTextPaths("/tmp/warmup/file.txt");
    const stressInputs = [
      "x".repeat(300_000),
      "/".repeat(300_000),
      "\\".repeat(300_000),
      `/a ${"word ".repeat(60_000)}`,
      "/a ".repeat(100_000),
      `\\\\s\\a ${"word ".repeat(60_000)}`,
      `C:\\a ${"word ".repeat(60_000)}`,
      `file:///a ${"word ".repeat(60_000)}`,
      `/Users/${"a ".repeat(149_000)}a/x.ts`,
      `/Users/${"a(1) ".repeat(60_000)}`,
      "/tmp/a/b.ts ".repeat(25_000),
      `"/a/b ${"x ".repeat(149_000)}"`,
      "http://example.com/a ".repeat(14_500),
    ];
    for (const stress of stressInputs) {
      const start = performance.now();
      sanitizeTextPaths(stress);
      const elapsedMs = performance.now() - start;
      assert.ok(
        elapsedMs < 500,
        `sanitizeTextPaths took ${elapsedMs.toFixed(2)}ms (>= 500ms) on ${stress.length}-char stress input`,
      );
    }
  });

  it("routes top-level Tear wrappers carrying report through fail-closed normalization and resolves outer name (N-P2-3)", () => {
    const now = "2026-12-27T07:45:00.000Z";
    const failingWrappers = [
      {
        test: "m",
        status: "pass",
        report: { testId: "m", status: "pass", passed: false },
      },
      {
        test: "m",
        status: "pass",
        report: { testId: "m", status: "fail" },
      },
      {
        name: "m",
        status: "pass",
        report: { passed: false },
      },
      {
        status: "pass",
        report: {
          testId: "m",
          status: "fail",
          passed: false,
          failures: ["boom"],
          verdict: "FAIL",
          failedRuns: 2,
          errors: ["boom"],
        },
      },
      {
        report: { testId: "m", status: "fail", passed: false },
        ok: true,
      },
    ];

    for (const payload of failingWrappers) {
      const batch = adaptFormalVerificationBatch(payload, { now });
      assert.deepEqual(batch.errors, []);
      assert.equal(batch.skippedNonBugCount, 0);
      assert.equal(batch.findings.length, 1);
      assert.equal(batch.findings[0].severity, "p0");
      assert.equal(batch.findings[0].source, "formal-verify");
      assert.match(batch.findings[0].title, /tear\/m:/);
      assert.equal(validateFinding(batch.findings[0], { now }).valid, true);
    }

    for (const badReport of ["bad", [], null]) {
      const batch = adaptFormalVerificationBatch(
        { test: "m", status: "pass", report: badReport },
        { now },
      );
      assert.equal(batch.findings.length, 0);
      assert.equal(batch.skippedNonBugCount, 0);
      assert.ok(batch.errors.length > 0);
    }

    // Legacy updated_bug carrying a non-object report string or null remains compatible (R4 P3-2).
    for (const legacyReport of ["artifacts/report.json", null]) {
      const batch = adaptFormalVerificationBatch(
        {
          suite: "runner-operation-lifecycle",
          status: "updated_bug",
          invariant: "NoOrphanLease",
          report: legacyReport,
        },
        { now },
      );
      assert.deepEqual(batch.errors, []);
      assert.equal(batch.skippedNonBugCount, 0);
      assert.equal(batch.findings.length, 1);
      assert.equal(batch.findings[0].severity, "p0");
      assert.equal(batch.findings[0].source, "formal-verify");
      assert.equal(validateFinding(batch.findings[0], { now }).valid, true);
    }
  });

  it("disambiguates unnamed models sharing a basename across distinct external absolute paths (N-P3-2)", () => {
    const now = "2026-12-27T07:30:00.000Z";
    const payload = {
      results: [
        {
          target: "/tmp/a/model.tear.ts",
          status: "violated",
          passed: false,
          failed_runs: 1,
        },
        {
          target: "/tmp/b/model.tear.ts",
          status: "violated",
          passed: false,
          failed_runs: 1,
        },
      ],
    };
    const firstRun = adaptFormalVerificationBatch(payload, { now });
    const secondRun = adaptFormalVerificationBatch(payload, { now });

    assert.deepEqual(firstRun.errors, []);
    assert.equal(firstRun.findings.length, 2);
    assert.notEqual(
      firstRun.findings[0].id,
      firstRun.findings[1].id,
      "distinct external absolute paths with the same basename must not collide",
    );
    assert.equal(firstRun.findings[0].id, secondRun.findings[0].id);
    assert.equal(firstRun.findings[1].id, secondRun.findings[1].id);
    for (const finding of firstRun.findings) {
      assert.match(finding.title, /model\.tear\.ts#[a-f0-9]{8}/);
      assert.equal(finding.title.includes("/tmp/"), false);
      assert.equal(finding.summary.includes("/tmp/"), false);
      assert.equal(finding.repro_command.includes("/tmp/"), false);
      assert.equal(
        finding.evidence_paths.some((p) => p.includes("/tmp/")),
        false,
      );
    }
  });

  it("ignores closed issues when deduplicating, supports Markdown-only bodies, and queries gh issue list when offline issues are omitted", () => {
    const finding = validateFinding(makeFinding()).normalized;
    const markdownOnlyBody = [
      `<!-- lingerx-finding-id:${finding.id} -->`,
      "",
      "## Repro",
      "",
      "```sh",
      finding.repro_command,
      "```",
      "",
      "## Evidence",
      "",
      "- `artifacts/unread-trace.json`",
    ].join("\n");

    // Closed matching issue must NOT suppress opening a new issue for a regression.
    const closedReport = ingestFindings([makeFinding()], {
      existingIssues: [
        {
          number: 5,
          state: "CLOSED",
          title: finding.title,
          body: markdownOnlyBody,
        },
      ],
      dryRun: true,
    });
    assert.equal(closedReport.counts.planned_create, 1);
    assert.equal(closedReport.counts.skipped_duplicate, 0);

    // When existingIssues is null, ingestFindings queries gh issue list --state open.
    const ghCalls = [];
    const listMockGh = (args) => {
      ghCalls.push(args);
      return JSON.stringify([
        {
          number: 18,
          state: "OPEN",
          title: finding.title,
          body: markdownOnlyBody,
        },
      ]);
    };
    const queriedReport = ingestFindings(
      [
        makeFinding({
          evidence_paths: [
            "artifacts/unread-trace.json",
            "artifacts/new-trace.json",
          ],
        }),
      ],
      {
        repo: "oldwinter/linger",
        dryRun: true,
        commentOnRepeat: true,
        ghRunner: listMockGh,
      },
    );
    assert.equal(ghCalls.length, 1);
    assert.deepEqual(ghCalls[0].slice(0, 4), [
      "issue",
      "list",
      "--state",
      "open",
    ]);
    assert.equal(queriedReport.counts.planned_comment_repeat, 1);
    assert.deepEqual(queriedReport.results[0].new_evidence_paths, [
      "artifacts/new-trace.json",
    ]);
  });
});

describe("dispatch-planner", () => {
  const NOW = "2026-12-05T00:00:00Z";

  it("scores priority deterministically with P0/P1 aging, repro bonus, impact, risk penalty, and source boost", () => {
    const freshP0 = normalizeIntakeItem(
      makeFinding({
        source: "formal-verify",
        severity: "p0",
        title: "Fresh P0 formal violation",
        repro_command: "node check.mjs",
        estimated_score_impact: 10,
        upstream_touch_risk: "low",
        created_at: "2026-12-05T00:00:00Z",
      }),
      { now: NOW },
    );
    const staleP0 = normalizeIntakeItem(
      makeFinding({
        source: "dogfood-probe",
        severity: "p0",
        title: "Stale P0 open 5 days",
        repro_command: "pnpm test",
        estimated_score_impact: 10,
        upstream_touch_risk: "low",
        created_at: "2026-11-30T00:00:00Z",
      }),
      { now: NOW },
    );
    const staleP1 = normalizeIntakeItem(
      makeFinding({
        source: "perf-audit",
        severity: "p1",
        title: "Stale P1 open 4 days",
        repro_command: "",
        estimated_score_impact: 5,
        upstream_touch_risk: "medium",
        created_at: "2026-12-01T00:00:00Z",
      }),
      { now: NOW },
    );
    const ideationP2 = normalizeIntakeItem(
      makeFinding({
        source: "ux-audit",
        severity: "p2",
        owner_role: "feature-ideation",
        title: "Speculative layout revamp",
        repro_command: "",
        estimated_score_impact: 5,
        upstream_touch_risk: "high",
        created_at: "2026-11-20T00:00:00Z",
      }),
      { now: NOW },
    );

    const freshP0Score = computePriorityScore(freshP0, NOW);
    const staleP0Score = computePriorityScore(staleP0, NOW);
    const staleP1Score = computePriorityScore(staleP1, NOW);
    const ideationScore = computePriorityScore(ideationP2, NOW);

    // freshP0: 1000 + 0 + 100 + 100 + 0 + 180 = 1380
    assert.equal(freshP0Score.priority_score, 1380);
    // staleP0 (5d * 40 = +200): 1000 + 200 + 100 + 100 + 0 + 60 = 1460
    assert.equal(staleP0Score.priority_score, 1460);
    assert.ok(staleP0Score.priority_score > freshP0Score.priority_score);
    // staleP1 (4d * 15 = +60): 400 + 60 + 0 + 50 - 30 + 40 = 520
    assert.equal(staleP1Score.priority_score, 520);
    // ideationP2: 150 + 0 + 0 + 50 - 90 + 30 - 25 = 115
    assert.equal(ideationScore.priority_score, 115);
  });

  it("enforces WIP cap, yellow WIP cap, active PR in-flight guard, and human review separation", () => {
    const greenA = validateFinding(
      makeFinding({
        source: "canary-rollback",
        severity: "p0",
        title: "Canary rollback on startup crash",
        created_at: "2026-12-04T00:00:00Z",
      }),
    ).normalized;
    const greenB = validateFinding(
      makeFinding({
        source: "ci-failure",
        severity: "p1",
        title: "Main test failure in document worker",
        created_at: "2026-12-04T00:00:00Z",
      }),
    ).normalized;
    const greenC = validateFinding(
      makeFinding({
        source: "verify-map",
        severity: "p2",
        title: "Lower priority bug",
        created_at: "2026-12-04T00:00:00Z",
      }),
    ).normalized;
    const greenInFlight = validateFinding(
      makeFinding({
        source: "ci-failure",
        severity: "p0",
        title: "Already being fixed in open PR",
        created_at: "2026-12-01T00:00:00Z",
      }),
    ).normalized;
    const yellowPending = makeFinding({
      source: "ux-audit",
      severity: "p2",
      owner_role: "feature-ideation",
      title: "Compact Room sidebar proposal",
      repro_command: "",
      upstream_touch_risk: "high",
      estimated_score_impact: 8,
      created_at: "2026-12-04T00:00:00Z",
    });
    const yellowApprovedA = {
      ...makeFinding({
        source: "perf-audit",
        severity: "p1",
        title: "Approved yellow optimization 1",
        upstream_touch_risk: "high",
        estimated_score_impact: 9,
        created_at: "2026-12-03T00:00:00Z",
      }),
      human_approved: true,
    };
    const yellowApprovedB = {
      ...makeFinding({
        source: "perf-audit",
        severity: "p1",
        title: "Approved yellow optimization 2",
        upstream_touch_risk: "high",
        estimated_score_impact: 4,
        created_at: "2026-12-04T00:00:00Z",
      }),
      human_approved: true,
    };

    // GitHub issue with mislabeled tier:green on a security-audit source must still stay red!
    const securityGhIssue = {
      number: 77,
      title: "Token scope leak in webhook handler",
      body: renderFindingIssueBody(
        validateFinding(
          makeFinding({
            source: "security-audit",
            severity: "p0",
            owner_role: "security-auditor",
            title: "Token scope leak in webhook handler",
            estimated_score_impact: 12,
            created_at: "2026-12-04T00:00:00Z",
          }),
        ).normalized,
      ),
      labels: [
        { name: "evolution:intake" },
        { name: "severity:p0" },
        { name: "tier:green" },
        { name: "owner:security-auditor" },
        { name: "source:security-audit" },
      ],
      createdAt: "2026-12-04T00:00:00Z",
    };

    const unrelatedGhIssue = {
      number: 10,
      title: "Question about self-hosting",
      body: "How do I run postgres?",
      labels: [{ name: "question" }],
      createdAt: "2026-12-04T00:00:00Z",
    };

    const activePrs = [
      {
        number: 201,
        state: "OPEN",
        finding_id: greenInFlight.id,
        labels: [{ name: "tier:green" }],
      },
      {
        number: 202,
        state: "MERGED",
        labels: [{ name: "tier:yellow" }],
      },
    ];

    const plan = buildDispatchPlan(
      [
        greenA,
        greenB,
        greenC,
        greenInFlight,
        yellowPending,
        yellowApprovedA,
        yellowApprovedB,
        securityGhIssue,
        unrelatedGhIssue,
      ],
      {
        activePrs,
        mainCiStatus: "green",
        maxWip: 4,
        maxYellowWip: 1,
        now: NOW,
      },
    );

    // 1 open PR out of maxWip=4 -> 3 open slots; maxYellowWip=1 -> only 1 approved yellow fits.
    assert.equal(plan.wip.active_prs, 1);
    assert.equal(plan.wip.available_slots, 3);
    assert.equal(plan.counts.ignored_non_intake, 1);

    assert.equal(plan.dispatch_now.length, 3);
    assert.deepEqual(
      plan.dispatch_now.map((item) => item.title),
      [
        "Canary rollback on startup crash",
        "Main test failure in document worker",
        "Approved yellow optimization 1",
      ],
    );

    // Second approved yellow is queued by yellow_wip_cap_reached or wip_cap_reached;
    // with 3 slots already consumed by greenA, greenB, yellowApprovedA, both remaining are queued.
    assert.equal(plan.queued.length, 2);

    // Unapproved red (even mislabeled tier:green) + unapproved yellow go to human_batch_review.
    assert.equal(plan.human_batch_review.length, 2);
    assert.equal(plan.human_batch_review[0].review_bucket, "red");
    assert.equal(plan.human_batch_review[0].issue_number, 77);
    assert.equal(plan.human_batch_review[1].review_bucket, "yellow");

    // Already in-flight item is blocked to prevent duplicate work.
    assert.equal(plan.blocked.length, 1);
    assert.equal(plan.blocked[0].blocked_reason, "active_pr_in_flight");

    // Verify dedicated yellow_wip_cap_reached when total WIP has plenty of room.
    const yellowCapPlan = buildDispatchPlan(
      [yellowApprovedA, yellowApprovedB],
      {
        activePrs: [],
        mainCiStatus: "green",
        maxWip: 5,
        maxYellowWip: 1,
        now: NOW,
      },
    );
    assert.equal(yellowCapPlan.dispatch_now.length, 1);
    assert.equal(yellowCapPlan.queued.length, 1);
    assert.equal(
      yellowCapPlan.queued[0].queue_reason,
      "yellow_wip_cap_reached",
    );
  });

  it("activates Red-Main Circuit Breaker and freezes yellow and non-P0 items", () => {
    const items = [
      makeFinding({
        source: "ci-failure",
        severity: "p1",
        title: "CI lint failure on main",
        created_at: NOW,
      }),
      makeFinding({
        source: "canary-rollback",
        severity: "p0",
        title: "Canary rollback failure",
        created_at: NOW,
      }),
      makeFinding({
        source: "formal-verify",
        severity: "p0",
        title: "P0 formal invariant bug",
        created_at: NOW,
      }),
      makeFinding({
        source: "perf-audit",
        severity: "p1",
        title: "Non-P0 latency optimization",
        created_at: NOW,
      }),
      {
        ...makeFinding({
          source: "formal-verify",
          severity: "p0",
          title: "P0 item with high upstream risk (yellow)",
          upstream_touch_risk: "high",
          created_at: NOW,
        }),
        human_approved: true,
      },
      makeFinding({
        source: "ux-audit",
        severity: "p2",
        owner_role: "feature-ideation",
        title: "Yellow feature proposal",
        repro_command: "",
        created_at: NOW,
      }),
      makeFinding({
        source: "security-audit",
        severity: "p0",
        owner_role: "security-auditor",
        title: "P0 security vulnerability",
        created_at: NOW,
      }),
    ];

    const plan = buildDispatchPlan(items, {
      activePrs: [],
      mainCiStatus: "red",
      maxWip: 5,
      maxYellowWip: 1,
      now: NOW,
    });

    assert.equal(plan.circuit_breaker_active, true);
    assert.deepEqual(
      plan.dispatch_now.map((item) => item.title),
      [
        "Canary rollback failure",
        "P0 formal invariant bug",
        "CI lint failure on main",
      ],
    );
    assert.equal(plan.human_batch_review.length, 1);
    assert.equal(plan.human_batch_review[0].review_bucket, "red");
    assert.equal(plan.human_batch_review[0].title, "P0 security vulnerability");

    assert.equal(plan.blocked.length, 3);
    for (const blockedItem of plan.blocked) {
      assert.equal(blockedItem.blocked_reason, "red_main_circuit_breaker");
    }

    const digest = renderHumanBatchDigest(plan);
    assert.ok(digest.includes("Red-Main Circuit Breaker Active"));
    assert.ok(digest.includes("## Red (Mandatory Review)"));
    assert.ok(
      digest.includes(
        "## Yellow (5-Minute Daily Batch: Approve / Defer / Reject)",
      ),
    );
  });

  it("renders a scannable Daily Human Batch Digest with score gain and upstream conflict risk", () => {
    const plan = buildDispatchPlan(
      [
        makeFinding({
          source: "security-audit",
          severity: "p0",
          owner_role: "security-auditor",
          title: "Fix privilege escalation in runner auth",
          estimated_score_impact: 14,
          upstream_touch_risk: "medium",
          created_at: "2026-12-03T00:00:00Z",
        }),
        makeFinding({
          source: "ux-audit",
          severity: "p2",
          owner_role: "feature-ideation",
          title: "Redesign command palette keyboard flow",
          repro_command: "",
          estimated_score_impact: 7.5,
          upstream_touch_risk: "high",
          created_at: "2026-12-04T00:00:00Z",
        }),
      ],
      {
        mainCiStatus: "green",
        now: NOW,
      },
    );

    const digest = renderHumanBatchDigest(plan);
    assert.ok(digest.includes("# LingerX Daily Human Batch Digest"));
    assert.ok(digest.includes("## Red (Mandatory Review)"));
    assert.ok(
      digest.includes(
        "## Yellow (5-Minute Daily Batch: Approve / Defer / Reject)",
      ),
    );
    assert.ok(digest.includes("Fix privilege escalation in runner auth"));
    assert.ok(digest.includes("+14.0 pts"));
    assert.ok(digest.includes("`medium`"));
    assert.ok(digest.includes("Redesign command palette keyboard flow"));
    assert.ok(digest.includes("+7.5 pts"));
    assert.ok(digest.includes("`high`"));
    assert.ok(digest.includes("[ ] Approve / [ ] Defer / [ ] Reject"));
  });
});

describe("end-to-end CLI invocation", () => {
  it("runs ingest-findings.mjs and dispatch-planner.mjs end-to-end in dry-run/offline mode", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "lingerx-intake-test-"));
    try {
      const existingFinding = validateFinding(
        makeFinding({
          title: "Existing open duplicate bug",
          created_at: "2026-12-02T00:00:00Z",
        }),
      ).normalized;

      const existingIssuesPath = path.join(tmpDir, "existing-issues.json");
      writeFileSync(
        existingIssuesPath,
        JSON.stringify(
          [
            {
              number: 12,
              title: existingFinding.title,
              body: renderFindingIssueBody(existingFinding),
              labels: findingLabels(existingFinding).map((name) => ({ name })),
              createdAt: existingFinding.created_at,
            },
          ],
          null,
          2,
        ),
        "utf8",
      );

      const findingsJsonlPath = path.join(tmpDir, "findings.jsonl");
      const repeatWithMoreEvidence = makeFinding({
        title: "Existing open duplicate bug",
        evidence_paths: ["artifacts/unread-trace.json", "artifacts/extra.log"],
        created_at: "2026-12-05T00:00:00Z",
      });
      const newGreenBug = makeFinding({
        source: "ci-failure",
        severity: "p1",
        title: "Unit test regression in teamhub",
        repro_command: "make -C apps/teamhub test",
        estimated_score_impact: 8,
        created_at: "2026-12-04T00:00:00Z",
      });
      const newYellowProposal = makeFinding({
        source: "ux-audit",
        severity: "p2",
        owner_role: "feature-ideation",
        title: "Unified quick-action bar",
        repro_command: "",
        estimated_score_impact: 5,
        upstream_touch_risk: "high",
        created_at: "2026-12-04T00:00:00Z",
      });
      writeFileSync(
        findingsJsonlPath,
        [repeatWithMoreEvidence, newGreenBug, newYellowProposal]
          .map((item) => JSON.stringify(item))
          .join("\n"),
        "utf8",
      );

      const formalResultPath = path.join(tmpDir, "formal-result.json");
      writeFileSync(
        formalResultPath,
        JSON.stringify({
          suite: "runner-operation-lifecycle",
          status: "updated_bug",
          invariant: "NoOrphanLeaseAfterReconnect",
          repro_command:
            "node .agents/skills/runner-operation-lifecycle/scripts/check.mjs",
          patch_path: "artifacts/runner-lease-trace.txt",
          summary: "Daemon reconnect leaks waiting_background lease.",
        }),
        "utf8",
      );

      const ingestStdout = execFileSync(
        process.execPath,
        [
          INGEST_CLI,
          "--input",
          findingsJsonlPath,
          "--from-formal-result",
          formalResultPath,
          "--existing-issues",
          existingIssuesPath,
          "--dry-run",
          "--comment-on-repeat",
          "--json",
          "--now",
          "2026-12-05T00:00:00Z",
        ],
        { encoding: "utf8" },
      );

      const ingestReport = JSON.parse(ingestStdout);
      assert.equal(ingestReport.dry_run, true);
      assert.equal(ingestReport.counts.total, 4);
      assert.equal(ingestReport.counts.planned_comment_repeat, 1);
      assert.equal(ingestReport.counts.planned_create, 3);
      assert.equal(ingestReport.counts.invalid, 0);

      // Feed planned issues + existing open issue directly into dispatch-planner.mjs.
      const combinedIssues = [
        ...JSON.parse(readFileSync(existingIssuesPath, "utf8")),
        ...ingestReport.results
          .filter((entry) => entry.action === "create")
          .map((entry, idx) => ({
            number: 100 + idx,
            title: entry.title,
            body: entry.body,
            labels: entry.labels.map((name) => ({ name })),
            createdAt: "2026-12-05T00:00:00Z",
          })),
      ];
      const issuesPath = path.join(tmpDir, "open-issues.json");
      writeFileSync(
        issuesPath,
        JSON.stringify(combinedIssues, null, 2),
        "utf8",
      );

      const activePrsPath = path.join(tmpDir, "active-prs.json");
      writeFileSync(
        activePrsPath,
        JSON.stringify([{ number: 501, state: "OPEN", labels: [] }]),
        "utf8",
      );

      const outPlanPath = path.join(tmpDir, "out", "plan.json");
      const outDigestPath = path.join(tmpDir, "out", "digest.md");

      const dispatchStdout = execFileSync(
        process.execPath,
        [
          DISPATCH_CLI,
          "--issues",
          issuesPath,
          "--active-prs",
          activePrsPath,
          "--main-ci-status",
          "green",
          "--max-wip",
          "3",
          "--max-yellow-wip",
          "1",
          "--out-plan",
          outPlanPath,
          "--out-digest",
          outDigestPath,
          "--now",
          "2026-12-05T00:00:00Z",
        ],
        { encoding: "utf8" },
      );

      const planFromStdout = JSON.parse(dispatchStdout);
      const planFromDisk = JSON.parse(readFileSync(outPlanPath, "utf8"));
      const digestMarkdown = readFileSync(outDigestPath, "utf8");

      assert.deepEqual(planFromStdout, planFromDisk);
      assert.equal(planFromDisk.wip.available_slots, 2);
      assert.equal(planFromDisk.dispatch_now.length, 2);
      // Formal P0 should rank #1 ahead of P1 CI failure and P1 existing bug.
      assert.match(
        planFromDisk.dispatch_now[0].title,
        /runner-operation-lifecycle/,
      );
      assert.equal(planFromDisk.queued.length, 1);
      assert.equal(planFromDisk.queued[0].queue_reason, "wip_cap_reached");
      assert.equal(planFromDisk.human_batch_review.length, 1);
      assert.equal(planFromDisk.human_batch_review[0].review_bucket, "yellow");
      assert.ok(digestMarkdown.includes("Unified quick-action bar"));
      assert.ok(digestMarkdown.includes("`high`"));

      // Verify labels-only GitHub issue parsing and --main-ci-status red CLI behavior.
      const labelOnlyIssuesPath = path.join(tmpDir, "label-only.json");
      writeFileSync(
        labelOnlyIssuesPath,
        JSON.stringify(
          [
            {
              number: 301,
              title: "Main CI failure via labels only",
              body: "## Repro\n\n```sh\npnpm test\n```\n",
              labels: [
                "evolution:intake",
                "severity:p1",
                "tier:green",
                "owner:evolver",
                "source:ci-failure",
              ],
              createdAt: "2026-12-05T00:00:00Z",
            },
            {
              number: 302,
              title: "Routine perf task frozen during red main",
              body: "## Repro\n\n```sh\npnpm bench\n```\n",
              labels: [
                "evolution:intake",
                "severity:p1",
                "tier:green",
                "owner:perf-engineer",
                "source:perf-audit",
              ],
              createdAt: "2026-12-05T00:00:00Z",
            },
          ],
          null,
          2,
        ),
        "utf8",
      );

      const redPlanStdout = execFileSync(
        process.execPath,
        [
          DISPATCH_CLI,
          "--issues",
          labelOnlyIssuesPath,
          "--main-ci-status",
          "red",
          "--now",
          "2026-12-05T00:00:00Z",
        ],
        { encoding: "utf8" },
      );
      const redPlan = JSON.parse(redPlanStdout);
      assert.equal(redPlan.circuit_breaker_active, true);
      assert.equal(redPlan.dispatch_now.length, 1);
      assert.equal(redPlan.dispatch_now[0].issue_number, 301);
      assert.equal(redPlan.dispatch_now[0].repro_command, "pnpm test");
      assert.equal(redPlan.blocked.length, 1);
      assert.equal(
        redPlan.blocked[0].blocked_reason,
        "red_main_circuit_breaker",
      );

      // Invalid finding causes non-zero exit code 1.
      const invalidPath = path.join(tmpDir, "invalid.json");
      writeFileSync(
        invalidPath,
        JSON.stringify({ source: "bad", severity: "p9", title: "" }),
        "utf8",
      );
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [
              INGEST_CLI,
              "--input",
              invalidPath,
              "--existing-issues",
              existingIssuesPath,
              "--dry-run",
              "--json",
            ],
            { encoding: "utf8", stdio: "pipe" },
          ),
        (err) => err.status === 1,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
