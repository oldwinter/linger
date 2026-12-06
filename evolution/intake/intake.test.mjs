import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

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
  adaptFormalVerificationResult,
  ingestFindings,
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
