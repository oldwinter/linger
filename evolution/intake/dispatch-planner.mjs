import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  AUTONOMY_TIER_RANK,
  SCHEMA_VERSION,
  VALID_AUTONOMY_TIERS,
  VALID_OWNER_ROLES,
  VALID_SEVERITIES,
  VALID_SOURCES,
  VALID_UPSTREAM_TOUCH_RISKS,
  classifyAutonomyTier,
  computeFindingId,
  extractEvidenceFromBody,
  extractFindingIdFromBody,
  extractFindingMetadataFromBody,
} from "./finding-schema.mjs";
import { parseFindingsInput } from "./ingest-findings.mjs";

const USAGE = [
  "Usage: node evolution/intake/dispatch-planner.mjs",
  "  --issues <issues-or-findings.json>",
  "  [--active-prs <prs.json>]",
  "  [--main-ci-status <green|red>]",
  "  [--max-wip <n>]",
  "  [--max-yellow-wip <n>]",
  "  [--out-plan <plan.json>]",
  "  [--out-digest <digest.md>]",
  "  [--now <ISO8601>]",
].join(" ");

export const SEVERITY_BASE = Object.freeze({
  p0: 1000,
  p1: 400,
  p2: 150,
  p3: 50,
});

export const SEVERITY_RANK = Object.freeze({
  p0: 3,
  p1: 2,
  p2: 1,
  p3: 0,
});

export const AGING_PER_DAY = Object.freeze({
  p0: 40,
  p1: 15,
  p2: 0,
  p3: 0,
});

export const REPRO_BONUS = 100;
export const IMPACT_MULTIPLIER = 10;

export const UPSTREAM_RISK_PENALTY = Object.freeze({
  low: 0,
  medium: -30,
  high: -90,
});

export const SOURCE_BONUS = Object.freeze({
  "canary-rollback": 250,
  "ci-failure": 200,
  "formal-verify": 180,
  "security-audit": 120,
  "verify-map": 80,
  "dogfood-probe": 60,
  "upstream-sync": 50,
  "perf-audit": 40,
  "ux-audit": 30,
});

export const ROLE_ADJUSTMENT = Object.freeze({
  "feature-ideation": -25,
});

const SOURCE_SET = new Set(VALID_SOURCES);
const SEVERITY_SET = new Set(VALID_SEVERITIES);
const AUTONOMY_TIER_SET = new Set(VALID_AUTONOMY_TIERS);
const OWNER_ROLE_SET = new Set(VALID_OWNER_ROLES);
const UPSTREAM_RISK_SET = new Set(VALID_UPSTREAM_TOUCH_RISKS);
const MS_PER_DAY = 86_400_000;

function round2(value) {
  return Math.round(value * 100) / 100;
}

function extractLabelNames(labels) {
  if (!Array.isArray(labels)) return [];
  const names = [];
  for (const label of labels) {
    const raw = typeof label === "string" ? label : label?.name;
    if (typeof raw === "string" && raw.trim().length > 0) {
      names.push(raw.trim().toLowerCase());
    }
  }
  return names;
}

function findPrefixedLabel(labelNames, prefix, allowedSet) {
  const token = `${prefix}:`;
  for (const label of labelNames) {
    if (!label.startsWith(token)) continue;
    const candidate = label.slice(token.length);
    if (!allowedSet || allowedSet.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractSummaryFromBody(body) {
  if (typeof body !== "string" || body.trim().length === 0) return "";
  const match = /##\s+Summary\s*\n+([\s\S]*?)(?:\n##\s+|$)/i.exec(body);
  if (match && match[1].trim().length > 0) {
    return match[1].trim();
  }
  const stripped = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim()
    .split(/\n{2,}/)[0];
  return stripped ? stripped.trim() : "";
}

function highestValidTier(candidates) {
  let chosen = null;
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !AUTONOMY_TIER_SET.has(candidate)) {
      continue;
    }
    if (
      chosen === null ||
      AUTONOMY_TIER_RANK[candidate] > AUTONOMY_TIER_RANK[chosen]
    ) {
      chosen = candidate;
    }
  }
  return chosen;
}

/**
 * Normalizes either a canonical Finding object or a GitHub Issue payload into
 * a unified dispatch item. Returns `null` for non-intake GitHub issues.
 */
export function normalizeIntakeItem(raw, options = {}) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  if (
    typeof raw.state === "string" &&
    raw.state.trim().toLowerCase() !== "open"
  ) {
    return null;
  }

  const now = options.now ?? new Date().toISOString();
  const labelNames = extractLabelNames(raw.labels);
  const labelSet = new Set(labelNames);
  const body = typeof raw.body === "string" ? raw.body : "";
  const meta = extractFindingMetadataFromBody(body);
  const markerId = extractFindingIdFromBody(body);

  const isRawFinding =
    typeof raw.source === "string" &&
    SOURCE_SET.has(raw.source) &&
    typeof raw.severity === "string" &&
    SEVERITY_SET.has(raw.severity);

  const labelSource = findPrefixedLabel(labelNames, "source", SOURCE_SET);
  const labelSeverity = findPrefixedLabel(labelNames, "severity", SEVERITY_SET);
  const labelTier = findPrefixedLabel(labelNames, "tier", AUTONOMY_TIER_SET);
  const labelOwner = findPrefixedLabel(labelNames, "owner", OWNER_ROLE_SET);
  const labelUpstreamRisk = findPrefixedLabel(
    labelNames,
    "upstream-risk",
    UPSTREAM_RISK_SET,
  );

  const structuredLabelCount = [
    labelSource,
    labelSeverity,
    labelTier,
    labelOwner,
  ].filter(Boolean).length;

  const isIntakeIssue =
    labelSet.has("evolution:intake") ||
    markerId !== null ||
    meta !== null ||
    structuredLabelCount >= 2;

  if (!isRawFinding && !isIntakeIssue) {
    return null;
  }

  const source =
    labelSource ??
    (SOURCE_SET.has(raw.source) ? raw.source : null) ??
    (SOURCE_SET.has(meta?.source) ? meta.source : null) ??
    "dogfood-probe";

  const severity =
    labelSeverity ??
    (SEVERITY_SET.has(raw.severity) ? raw.severity : null) ??
    (SEVERITY_SET.has(meta?.severity) ? meta.severity : null) ??
    "p2";

  const ownerRole =
    labelOwner ??
    (OWNER_ROLE_SET.has(raw.owner_role) ? raw.owner_role : null) ??
    (OWNER_ROLE_SET.has(meta?.owner_role) ? meta.owner_role : null) ??
    "evolver";

  const title =
    (typeof raw.title === "string" && raw.title.trim()) ||
    (typeof meta?.title === "string" && meta.title.trim()) ||
    "Untitled intake finding";

  const summary =
    (typeof raw.summary === "string" && raw.summary.trim()) ||
    (typeof meta?.summary === "string" && meta.summary.trim()) ||
    extractSummaryFromBody(body) ||
    title;

  const bodyEvidence = extractEvidenceFromBody(body);
  const reproCommand =
    (typeof raw.repro_command === "string" ? raw.repro_command.trim() : null) ??
    (typeof meta?.repro_command === "string"
      ? meta.repro_command.trim()
      : null) ??
    bodyEvidence.repro_command ??
    "";

  const evidencePaths = Array.isArray(raw.evidence_paths)
    ? raw.evidence_paths
        .filter((entry) => typeof entry === "string" && entry.trim() !== "")
        .map((entry) => entry.trim())
    : Array.isArray(meta?.evidence_paths)
      ? meta.evidence_paths
          .filter((entry) => typeof entry === "string" && entry.trim() !== "")
          .map((entry) => entry.trim())
      : bodyEvidence.evidence_paths;

  const rawImpact =
    typeof raw.estimated_score_impact === "number" &&
    Number.isFinite(raw.estimated_score_impact)
      ? raw.estimated_score_impact
      : typeof meta?.estimated_score_impact === "number" &&
          Number.isFinite(meta.estimated_score_impact)
        ? meta.estimated_score_impact
        : 0;
  const estimatedScoreImpact = Math.max(0, Math.min(100, rawImpact));

  const upstreamTouchRisk =
    labelUpstreamRisk ??
    (UPSTREAM_RISK_SET.has(raw.upstream_touch_risk)
      ? raw.upstream_touch_risk
      : null) ??
    (UPSTREAM_RISK_SET.has(meta?.upstream_touch_risk)
      ? meta.upstream_touch_risk
      : null) ??
    "low";

  const touchesEvaluator =
    raw.touches_evaluator === true ||
    meta?.touches_evaluator === true ||
    labelSet.has("evolution:evaluator");
  const schemaBreaking =
    raw.schema_breaking === true ||
    meta?.schema_breaking === true ||
    labelSet.has("evolution:schema-breaking");
  const largeUiRedesign =
    raw.large_ui_redesign === true ||
    meta?.large_ui_redesign === true ||
    labelSet.has("evolution:ui-redesign");
  const changeKind = raw.change_kind ?? meta?.change_kind ?? undefined;

  const explicitTier = highestValidTier([
    labelTier,
    raw.autonomy_tier,
    meta?.autonomy_tier,
  ]);
  const autonomyTier = classifyAutonomyTier({
    source,
    owner_role: ownerRole,
    repro_command: reproCommand,
    upstream_touch_risk: upstreamTouchRisk,
    autonomy_tier: explicitTier ?? undefined,
    touches_evaluator: touchesEvaluator,
    schema_breaking: schemaBreaking,
    large_ui_redesign: largeUiRedesign,
    change_kind: changeKind,
  });

  const rawCreatedAt = raw.created_at ?? raw.createdAt ?? meta?.created_at;
  const createdAt =
    typeof rawCreatedAt === "string" && !Number.isNaN(Date.parse(rawCreatedAt))
      ? rawCreatedAt.trim()
      : now;

  const id =
    markerId ??
    (typeof raw.id === "string" && raw.id.trim() !== ""
      ? raw.id.trim().toLowerCase()
      : null) ??
    (typeof meta?.id === "string" && meta.id.trim() !== ""
      ? meta.id.trim().toLowerCase()
      : null) ??
    computeFindingId({
      source,
      owner_role: ownerRole,
      title,
      repro_command: reproCommand,
    });

  const humanApproved =
    raw.human_approved === true ||
    labelSet.has("evolution:approved") ||
    labelSet.has("human:approved") ||
    (touchesEvaluator && labelSet.has("evolution-evaluator-approved"));

  return {
    id,
    issue_number:
      typeof raw.number === "number" && Number.isInteger(raw.number)
        ? raw.number
        : null,
    issue_url: typeof raw.url === "string" ? raw.url : null,
    source,
    severity,
    autonomy_tier: autonomyTier,
    owner_role: ownerRole,
    title,
    summary,
    repro_command: reproCommand,
    evidence_paths: evidencePaths,
    estimated_score_impact: estimatedScoreImpact,
    upstream_touch_risk: upstreamTouchRisk,
    created_at: createdAt,
    human_approved: humanApproved,
    touches_evaluator: touchesEvaluator,
    schema_breaking: schemaBreaking,
    large_ui_redesign: largeUiRedesign,
    labels: labelNames,
  };
}

/**
 * Computes deterministic priority score and structured breakdown for an intake
 * item relative to `nowIso`.
 */
export function computePriorityScore(item, nowIso = new Date().toISOString()) {
  const nowMs = Date.parse(nowIso);
  const createdMs = Date.parse(item.created_at);
  const ageDays =
    Number.isFinite(nowMs) && Number.isFinite(createdMs)
      ? round2(Math.max(0, (nowMs - createdMs) / MS_PER_DAY))
      : 0;

  const severityBase = SEVERITY_BASE[item.severity] ?? SEVERITY_BASE.p2;
  const agingRate = AGING_PER_DAY[item.severity] ?? 0;
  const agingBonus = round2(ageDays * agingRate);
  const reproBonus =
    typeof item.repro_command === "string" &&
    item.repro_command.trim().length > 0
      ? REPRO_BONUS
      : 0;
  const impactBonus = round2(
    (item.estimated_score_impact ?? 0) * IMPACT_MULTIPLIER,
  );
  const upstreamRiskPenalty =
    UPSTREAM_RISK_PENALTY[item.upstream_touch_risk] ?? 0;
  const sourceBonus = SOURCE_BONUS[item.source] ?? 0;
  const roleAdjustment = ROLE_ADJUSTMENT[item.owner_role] ?? 0;
  const total = round2(
    severityBase +
      agingBonus +
      reproBonus +
      impactBonus +
      upstreamRiskPenalty +
      sourceBonus +
      roleAdjustment,
  );

  return {
    age_days: ageDays,
    priority_score: total,
    score_breakdown: {
      severity_base: severityBase,
      aging_bonus: agingBonus,
      repro_bonus: reproBonus,
      impact_bonus: impactBonus,
      upstream_risk_penalty: upstreamRiskPenalty,
      source_bonus: sourceBonus,
      role_adjustment: roleAdjustment,
      total,
    },
  };
}

function compareScoredItems(left, right) {
  if (right.priority_score !== left.priority_score) {
    return right.priority_score - left.priority_score;
  }
  const sevDiff =
    (SEVERITY_RANK[right.severity] ?? 0) - (SEVERITY_RANK[left.severity] ?? 0);
  if (sevDiff !== 0) return sevDiff;

  const leftCreated = Date.parse(left.created_at);
  const rightCreated = Date.parse(right.created_at);
  if (
    Number.isFinite(leftCreated) &&
    Number.isFinite(rightCreated) &&
    leftCreated !== rightCreated
  ) {
    return leftCreated - rightCreated;
  }

  const idCmp = left.id.localeCompare(right.id);
  if (idCmp !== 0) return idCmp;

  return (
    (left.issue_number ?? Number.MAX_SAFE_INTEGER) -
    (right.issue_number ?? Number.MAX_SAFE_INTEGER)
  );
}

function inspectActivePrs(activePrs) {
  const openPrs = [];
  const inFlightFindingIds = new Set();
  const inFlightIssueNumbers = new Set();
  let activeYellowPrs = 0;

  for (const pr of activePrs) {
    if (typeof pr !== "object" || pr === null) continue;
    if (
      typeof pr.state === "string" &&
      pr.state.trim().toLowerCase() !== "open"
    ) {
      continue;
    }
    openPrs.push(pr);

    const labels = new Set(extractLabelNames(pr.labels));
    if (pr.autonomy_tier === "yellow" || labels.has("tier:yellow")) {
      activeYellowPrs += 1;
    }

    if (typeof pr.finding_id === "string" && pr.finding_id.trim() !== "") {
      inFlightFindingIds.add(pr.finding_id.trim().toLowerCase());
    }
    const markerId = extractFindingIdFromBody(pr.body ?? "");
    if (markerId) inFlightFindingIds.add(markerId);

    if (
      typeof pr.issue_number === "number" &&
      Number.isInteger(pr.issue_number)
    ) {
      inFlightIssueNumbers.add(pr.issue_number);
    }
    if (Array.isArray(pr.issue_numbers)) {
      for (const issueNumber of pr.issue_numbers) {
        if (typeof issueNumber === "number" && Number.isInteger(issueNumber)) {
          inFlightIssueNumbers.add(issueNumber);
        }
      }
    }
  }

  return {
    activePrCount: openPrs.length,
    activeYellowPrs,
    inFlightFindingIds,
    inFlightIssueNumbers,
  };
}

/**
 * Builds the deterministic Coordinator dispatch plan enforcing priority
 * scoring, P0 aging, red-main circuit breaker, WIP limits, and human batch
 * review separation.
 */
export function buildDispatchPlan(rawIssues, options = {}) {
  const {
    activePrs = [],
    mainCiStatus = "green",
    maxWip = 3,
    maxYellowWip = 1,
    now = new Date().toISOString(),
  } = options;

  if (mainCiStatus !== "green" && mainCiStatus !== "red") {
    throw new Error(
      `mainCiStatus must be "green" or "red", received ${String(mainCiStatus)}`,
    );
  }

  const prState = inspectActivePrs(activePrs);
  const availableSlots = Math.max(0, maxWip - prState.activePrCount);
  const availableYellowSlots = Math.max(
    0,
    maxYellowWip - prState.activeYellowPrs,
  );

  const normalizedById = new Map();
  let ignoredNonIntake = 0;

  for (const raw of rawIssues) {
    const normalized = normalizeIntakeItem(raw, { now });
    if (!normalized) {
      ignoredNonIntake += 1;
      continue;
    }
    const scored = {
      ...normalized,
      ...computePriorityScore(normalized, now),
    };
    const existing = normalizedById.get(scored.id);
    if (!existing || compareScoredItems(scored, existing) < 0) {
      normalizedById.set(scored.id, scored);
    }
  }

  const sortedItems = [...normalizedById.values()].sort(compareScoredItems);

  const dispatchNow = [];
  const queued = [];
  const humanBatchReview = [];
  const blocked = [];

  const circuitBreakerActive = mainCiStatus === "red";
  let dispatchedCount = 0;
  let dispatchedYellowCount = 0;

  for (const item of sortedItems) {
    if (
      prState.inFlightFindingIds.has(item.id) ||
      (item.issue_number !== null &&
        prState.inFlightIssueNumbers.has(item.issue_number))
    ) {
      blocked.push({
        ...item,
        blocked_reason: "active_pr_in_flight",
      });
      continue;
    }

    if (circuitBreakerActive) {
      const isEmergencySource =
        item.source === "ci-failure" || item.source === "canary-rollback";
      const admittedDuringRedMain =
        item.autonomy_tier !== "yellow" &&
        (item.severity === "p0" || isEmergencySource);
      if (!admittedDuringRedMain) {
        blocked.push({
          ...item,
          blocked_reason: "red_main_circuit_breaker",
        });
        continue;
      }
    }

    if (
      (item.autonomy_tier === "red" || item.autonomy_tier === "yellow") &&
      !item.human_approved
    ) {
      humanBatchReview.push({
        ...item,
        review_bucket: item.autonomy_tier,
        review_reason:
          item.autonomy_tier === "red"
            ? "mandatory_red_review"
            : "yellow_daily_batch_review",
      });
      continue;
    }

    if (dispatchedCount >= availableSlots) {
      queued.push({
        ...item,
        queue_reason: "wip_cap_reached",
      });
      continue;
    }

    if (
      item.autonomy_tier === "yellow" &&
      dispatchedYellowCount >= availableYellowSlots
    ) {
      queued.push({
        ...item,
        queue_reason: "yellow_wip_cap_reached",
      });
      continue;
    }

    dispatchedCount += 1;
    if (item.autonomy_tier === "yellow") {
      dispatchedYellowCount += 1;
    }
    dispatchNow.push({
      ...item,
      dispatch_slot: dispatchedCount,
    });
  }

  const redReviewCount = humanBatchReview.filter(
    (item) => item.review_bucket === "red",
  ).length;
  const yellowReviewCount = humanBatchReview.filter(
    (item) => item.review_bucket === "yellow",
  ).length;

  return {
    schema_version: SCHEMA_VERSION,
    generated_at: now,
    main_ci_status: mainCiStatus,
    circuit_breaker_active: circuitBreakerActive,
    wip: {
      max_wip: maxWip,
      max_yellow_wip: maxYellowWip,
      active_prs: prState.activePrCount,
      active_yellow_prs: prState.activeYellowPrs,
      available_slots: availableSlots,
      available_yellow_slots: availableYellowSlots,
    },
    counts: {
      total_intake: sortedItems.length,
      ignored_non_intake: ignoredNonIntake,
      dispatch_now: dispatchNow.length,
      queued: queued.length,
      human_batch_review: humanBatchReview.length,
      human_batch_red: redReviewCount,
      human_batch_yellow: yellowReviewCount,
      blocked: blocked.length,
    },
    dispatch_now: dispatchNow,
    queued,
    human_batch_review: humanBatchReview,
    blocked,
  };
}

function escapeTableCell(text) {
  return String(text ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n+/g, " ")
    .trim();
}

function formatIssueRef(item) {
  return item.issue_number !== null
    ? `#${item.issue_number} (\`${item.id}\`)`
    : `\`${item.id}\``;
}

function formatScoreGain(value) {
  const num = Number(value ?? 0);
  return `+${num.toFixed(1)} pts`;
}

function renderReviewSection(items, emptyMessage) {
  if (items.length === 0) {
    return [emptyMessage];
  }

  const lines = [
    "| Priority | Item | Severity | Source | Owner | Title | Est. Score Gain | Upstream Conflict Risk | Decision |",
    "| ---: | :--- | :--- | :--- | :--- | :--- | ---: | :--- | :--- |",
  ];

  for (const item of items) {
    lines.push(
      `| ${item.priority_score.toFixed(1)} | ${formatIssueRef(item)} | \`${item.severity}\` | \`${item.source}\` | \`${item.owner_role}\` | ${escapeTableCell(item.title)} | ${formatScoreGain(item.estimated_score_impact)} | \`${item.upstream_touch_risk}\` | [ ] Approve / [ ] Defer / [ ] Reject |`,
    );
  }

  lines.push("");
  for (const item of items) {
    const reproStatus = item.repro_command ? "verified repro" : "no repro";
    lines.push(
      `- **${formatIssueRef(item)} — ${escapeTableCell(item.title)}** (${reproStatus}, age ${item.age_days.toFixed(1)}d): ${escapeTableCell(item.summary)}`,
    );
  }

  return lines;
}

/**
 * Renders the Daily Human Batch Digest Markdown grouping Red (Mandatory
 * Review) and Yellow (5-Minute Daily Batch: Approve / Defer / Reject).
 */
export function renderHumanBatchDigest(plan) {
  const redItems = plan.human_batch_review.filter(
    (item) => item.review_bucket === "red",
  );
  const yellowItems = plan.human_batch_review.filter(
    (item) => item.review_bucket === "yellow",
  );

  const lines = [
    "# LingerX Daily Human Batch Digest",
    "",
    `- **Generated At**: \`${plan.generated_at}\``,
    `- **Main CI Status**: \`${plan.main_ci_status}\`${plan.circuit_breaker_active ? " (Red-Main Circuit Breaker ACTIVE)" : ""}`,
    `- **WIP Capacity**: ${plan.wip.active_prs}/${plan.wip.max_wip} active PRs (${plan.wip.available_slots} slots open; yellow ${plan.wip.active_yellow_prs}/${plan.wip.max_yellow_wip})`,
    `- **Queue Snapshot**: dispatch_now=${plan.counts.dispatch_now}, red_review=${plan.counts.human_batch_red}, yellow_review=${plan.counts.human_batch_yellow}, queued=${plan.counts.queued}, blocked=${plan.counts.blocked}`,
    "",
  ];

  if (plan.circuit_breaker_active) {
    const frozenCount = plan.blocked.filter(
      (item) => item.blocked_reason === "red_main_circuit_breaker",
    ).length;
    lines.push(
      `> **Red-Main Circuit Breaker Active**: Main CI is red. Only \`ci-failure\`, \`canary-rollback\`, and non-yellow \`p0\` fixes are admitted; ${frozenCount} item(s) are frozen until main returns green.`,
      "",
    );
  }

  lines.push(
    "## Red (Mandatory Review)",
    "",
    ...renderReviewSection(redItems, "_No Red items awaiting review._"),
    "",
    "## Yellow (5-Minute Daily Batch: Approve / Defer / Reject)",
    "",
    ...renderReviewSection(
      yellowItems,
      "_No Yellow items awaiting batch review._",
    ),
    "",
    "## Autonomous Dispatch Snapshot",
    "",
  );

  if (plan.dispatch_now.length === 0) {
    lines.push("_No autonomous items selected for immediate dispatch._");
  } else {
    for (const item of plan.dispatch_now) {
      lines.push(
        `- **Slot ${item.dispatch_slot}** (${item.priority_score.toFixed(1)}): ${formatIssueRef(item)} [\`${item.severity}\` / \`${item.autonomy_tier}\` / \`${item.owner_role}\`] ${escapeTableCell(item.title)}`,
      );
    }
  }

  if (plan.blocked.length > 0) {
    const byReason = new Map();
    for (const item of plan.blocked) {
      const count = byReason.get(item.blocked_reason) ?? 0;
      byReason.set(item.blocked_reason, count + 1);
    }
    const reasonSummary = [...byReason.entries()]
      .map(([reason, count]) => `\`${reason}\`: ${count}`)
      .join(", ");
    lines.push("", `- **Blocked Items**: ${reasonSummary}`);
  }

  return `${lines.join("\n")}\n`;
}

function parseNonNegativeInt(raw, flagName) {
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`${flagName} must be a non-negative integer, got ${raw}`);
  }
  return Number.parseInt(raw, 10);
}

export function parseArguments(argv) {
  const options = {
    issues: null,
    activePrs: null,
    mainCiStatus: "green",
    maxWip: 3,
    maxYellowWip: 1,
    outPlan: null,
    outDigest: null,
    now: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const rawArg = argv[index];
    const eqIndex = rawArg.indexOf("=");
    const flag = eqIndex === -1 ? rawArg : rawArg.slice(0, eqIndex);
    const readValue = () => {
      if (eqIndex !== -1) return rawArg.slice(eqIndex + 1);
      index += 1;
      if (index >= argv.length) throw new Error(`${flag} requires a value`);
      return argv[index];
    };

    if (flag === "--issues") options.issues = readValue();
    else if (flag === "--active-prs") options.activePrs = readValue();
    else if (flag === "--main-ci-status") options.mainCiStatus = readValue();
    else if (flag === "--max-wip") {
      options.maxWip = parseNonNegativeInt(readValue(), "--max-wip");
    } else if (flag === "--max-yellow-wip") {
      options.maxYellowWip = parseNonNegativeInt(
        readValue(),
        "--max-yellow-wip",
      );
    } else if (flag === "--out-plan") options.outPlan = readValue();
    else if (flag === "--out-digest") options.outDigest = readValue();
    else if (flag === "--now") options.now = readValue();
    else if (flag === "--help" || flag === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${rawArg}`);
  }

  if (options.help) return options;

  if (!options.issues) {
    throw new Error("--issues <path> is required");
  }
  if (options.mainCiStatus !== "green" && options.mainCiStatus !== "red") {
    throw new Error(
      `--main-ci-status must be green or red, received ${options.mainCiStatus}`,
    );
  }
  if (options.now !== null && Number.isNaN(Date.parse(options.now))) {
    throw new Error(`Invalid --now timestamp: ${options.now}`);
  }
  return options;
}

function writeOutputFile(filePath, content) {
  mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    process.exit(2);
  }

  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const rawIssues = parseFindingsInput(
    readFileSync(options.issues, "utf8"),
    options.issues,
  );
  const activePrs = options.activePrs
    ? parseFindingsInput(
        readFileSync(options.activePrs, "utf8"),
        options.activePrs,
      )
    : [];

  const plan = buildDispatchPlan(rawIssues, {
    activePrs,
    mainCiStatus: options.mainCiStatus,
    maxWip: options.maxWip,
    maxYellowWip: options.maxYellowWip,
    now: options.now ?? new Date().toISOString(),
  });

  const planJson = `${JSON.stringify(plan, null, 2)}\n`;
  if (options.outPlan) {
    writeOutputFile(options.outPlan, planJson);
  }
  if (options.outDigest) {
    writeOutputFile(options.outDigest, renderHumanBatchDigest(plan));
  }

  process.stdout.write(planJson);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
