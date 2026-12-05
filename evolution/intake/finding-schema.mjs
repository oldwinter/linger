import { createHash } from "node:crypto";

export const SCHEMA_VERSION = 1;

export const VALID_SOURCES = Object.freeze([
  "formal-verify",
  "verify-map",
  "security-audit",
  "ux-audit",
  "perf-audit",
  "dogfood-probe",
  "ci-failure",
  "upstream-sync",
  "canary-rollback",
]);

export const VALID_SEVERITIES = Object.freeze(["p0", "p1", "p2", "p3"]);

export const VALID_AUTONOMY_TIERS = Object.freeze(["green", "yellow", "red"]);

export const VALID_OWNER_ROLES = Object.freeze([
  "coordinator",
  "evolver",
  "upstream-sync",
  "security-auditor",
  "ux-auditor",
  "perf-engineer",
  "local-models-expert",
  "mobile-expert",
  "architect",
  "feature-ideation",
]);

export const VALID_UPSTREAM_TOUCH_RISKS = Object.freeze([
  "low",
  "medium",
  "high",
]);

export const VALID_CHANGE_KINDS = Object.freeze([
  "bugfix",
  "feature",
  "redesign",
  "refactor",
  "migration",
  "security",
]);

export const AUTONOMY_TIER_RANK = Object.freeze({
  green: 0,
  yellow: 1,
  red: 2,
});

const SOURCE_SET = new Set(VALID_SOURCES);
const SEVERITY_SET = new Set(VALID_SEVERITIES);
const AUTONOMY_TIER_SET = new Set(VALID_AUTONOMY_TIERS);
const OWNER_ROLE_SET = new Set(VALID_OWNER_ROLES);
const UPSTREAM_TOUCH_RISK_SET = new Set(VALID_UPSTREAM_TOUCH_RISKS);
const CHANGE_KIND_SET = new Set(VALID_CHANGE_KINDS);

const FINDING_ID_RE = /^[a-z0-9][a-z0-9_-]{7,63}$/i;
const FINDING_ID_MARKER_RE =
  /<!--\s*lingerx-finding-id:([a-z0-9][a-z0-9_-]{7,63})\s*-->/i;
const FINDING_META_BLOCK_RE =
  /<!--\s*lingerx-finding-meta:start\s*-->\s*```json\s*([\s\S]*?)\s*```\s*<!--\s*lingerx-finding-meta:end\s*-->/i;
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function collapseWhitespace(value) {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

function higherTier(left, right) {
  return AUTONOMY_TIER_RANK[left] >= AUTONOMY_TIER_RANK[right] ? left : right;
}

function markdownFence(content) {
  const matches = String(content).match(/`+/g);
  const longest = matches
    ? Math.max(...matches.map((ticks) => ticks.length))
    : 0;
  return "`".repeat(Math.max(3, longest + 1));
}

function readBooleanFlag(finding, key) {
  return finding?.[key] === true || finding?.risk_flags?.[key] === true;
}

/**
 * Computes a deterministic 16-character SHA-256 hex finding identifier for
 * issue deduplication.
 */
export function computeFindingId({ source, owner_role, title, repro_command }) {
  const canonical = [
    collapseWhitespace(source).toLowerCase(),
    collapseWhitespace(owner_role).toLowerCase(),
    collapseWhitespace(title).toLowerCase(),
    collapseWhitespace(repro_command),
  ];
  return createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Classifies the autonomy tier strictly from structured fields. An explicit
 * `autonomy_tier` on the finding can only escalate safety (`green` -> `yellow`
 * -> `red`), never downgrade a stricter structural guard.
 */
export function classifyAutonomyTier(finding) {
  const source = finding?.source;
  const ownerRole = finding?.owner_role;
  const risk = finding?.upstream_touch_risk ?? "low";
  const changeKind = finding?.change_kind;
  const hasRepro =
    typeof finding?.repro_command === "string" &&
    finding.repro_command.trim().length > 0;

  let structuralTier;
  if (
    source === "security-audit" ||
    ownerRole === "security-auditor" ||
    readBooleanFlag(finding, "touches_evaluator") ||
    readBooleanFlag(finding, "schema_breaking") ||
    changeKind === "security"
  ) {
    structuralTier = "red";
  } else if (
    ownerRole === "feature-ideation" ||
    risk === "high" ||
    readBooleanFlag(finding, "large_ui_redesign") ||
    changeKind === "feature" ||
    changeKind === "redesign" ||
    changeKind === "migration"
  ) {
    structuralTier = "yellow";
  } else if (hasRepro && (risk === "low" || risk === "medium")) {
    structuralTier = "green";
  } else {
    structuralTier = "yellow";
  }

  const explicitTier = finding?.autonomy_tier;
  if (typeof explicitTier === "string" && AUTONOMY_TIER_SET.has(explicitTier)) {
    return higherTier(structuralTier, explicitTier);
  }
  return structuralTier;
}

/**
 * Validates and normalizes a canonical schema_version 1 finding.
 * Returns `{ valid, errors, normalized }`.
 */
export function validateFinding(finding, options = {}) {
  const errors = [];
  if (
    typeof finding !== "object" ||
    finding === null ||
    Array.isArray(finding)
  ) {
    return {
      valid: false,
      errors: ["finding must be a non-null JSON object"],
      normalized: null,
    };
  }

  const schemaVersion =
    finding.schema_version === undefined
      ? SCHEMA_VERSION
      : finding.schema_version;
  if (schemaVersion !== SCHEMA_VERSION) {
    errors.push(
      `schema_version must be ${SCHEMA_VERSION}, received ${String(finding.schema_version)}`,
    );
  }

  if (typeof finding.source !== "string" || !SOURCE_SET.has(finding.source)) {
    errors.push(
      `source must be one of [${VALID_SOURCES.join(", ")}], received ${String(finding.source)}`,
    );
  }

  if (
    typeof finding.severity !== "string" ||
    !SEVERITY_SET.has(finding.severity)
  ) {
    errors.push(
      `severity must be one of [${VALID_SEVERITIES.join(", ")}], received ${String(finding.severity)}`,
    );
  }

  if (
    typeof finding.owner_role !== "string" ||
    !OWNER_ROLE_SET.has(finding.owner_role)
  ) {
    errors.push(
      `owner_role must be one of [${VALID_OWNER_ROLES.join(", ")}], received ${String(finding.owner_role)}`,
    );
  }

  const title = typeof finding.title === "string" ? finding.title.trim() : "";
  if (title.length === 0) {
    errors.push("title must be a non-empty string");
  }

  const summary =
    typeof finding.summary === "string" ? finding.summary.trim() : "";
  if (summary.length === 0) {
    errors.push("summary must be a non-empty string");
  }

  let reproCommand = "";
  if (finding.repro_command !== undefined && finding.repro_command !== null) {
    if (typeof finding.repro_command !== "string") {
      errors.push("repro_command must be a string when provided");
    } else {
      reproCommand = finding.repro_command.trim();
    }
  }

  const evidencePaths = [];
  if (finding.evidence_paths !== undefined && finding.evidence_paths !== null) {
    if (!Array.isArray(finding.evidence_paths)) {
      errors.push("evidence_paths must be an array of non-empty strings");
    } else {
      const seenPaths = new Set();
      for (let index = 0; index < finding.evidence_paths.length; index += 1) {
        const entry = finding.evidence_paths[index];
        if (typeof entry !== "string" || entry.trim().length === 0) {
          errors.push(`evidence_paths[${index}] must be a non-empty string`);
        } else {
          const trimmed = entry.trim();
          if (!seenPaths.has(trimmed)) {
            seenPaths.add(trimmed);
            evidencePaths.push(trimmed);
          }
        }
      }
    }
  }

  let estimatedScoreImpact = 0;
  if (
    finding.estimated_score_impact !== undefined &&
    finding.estimated_score_impact !== null
  ) {
    if (
      typeof finding.estimated_score_impact !== "number" ||
      !Number.isFinite(finding.estimated_score_impact) ||
      finding.estimated_score_impact < 0 ||
      finding.estimated_score_impact > 100
    ) {
      errors.push(
        "estimated_score_impact must be a finite number between 0 and 100",
      );
    } else {
      estimatedScoreImpact = finding.estimated_score_impact;
    }
  }

  const upstreamTouchRisk =
    finding.upstream_touch_risk === undefined
      ? "low"
      : finding.upstream_touch_risk;
  if (
    typeof upstreamTouchRisk !== "string" ||
    !UPSTREAM_TOUCH_RISK_SET.has(upstreamTouchRisk)
  ) {
    errors.push(
      `upstream_touch_risk must be one of [${VALID_UPSTREAM_TOUCH_RISKS.join(", ")}], received ${String(finding.upstream_touch_risk)}`,
    );
  }

  if (finding.autonomy_tier !== undefined && finding.autonomy_tier !== null) {
    if (
      typeof finding.autonomy_tier !== "string" ||
      !AUTONOMY_TIER_SET.has(finding.autonomy_tier)
    ) {
      errors.push(
        `autonomy_tier must be one of [${VALID_AUTONOMY_TIERS.join(", ")}], received ${String(finding.autonomy_tier)}`,
      );
    }
  }

  for (const flagKey of [
    "touches_evaluator",
    "schema_breaking",
    "large_ui_redesign",
  ]) {
    if (
      finding[flagKey] !== undefined &&
      typeof finding[flagKey] !== "boolean"
    ) {
      errors.push(`${flagKey} must be a boolean when provided`);
    }
  }

  if (finding.change_kind !== undefined && finding.change_kind !== null) {
    if (
      typeof finding.change_kind !== "string" ||
      !CHANGE_KIND_SET.has(finding.change_kind)
    ) {
      errors.push(
        `change_kind must be one of [${VALID_CHANGE_KINDS.join(", ")}], received ${String(finding.change_kind)}`,
      );
    }
  }

  let createdAt;
  if (finding.created_at === undefined || finding.created_at === null) {
    createdAt = options.now ?? new Date().toISOString();
  } else if (
    typeof finding.created_at !== "string" ||
    !ISO_DATE_RE.test(finding.created_at.trim()) ||
    Number.isNaN(Date.parse(finding.created_at.trim()))
  ) {
    errors.push(
      `created_at must be a valid ISO-8601 timestamp, received ${String(finding.created_at)}`,
    );
  } else {
    createdAt = finding.created_at.trim();
  }

  let id = "";
  if (
    finding.id !== undefined &&
    finding.id !== null &&
    String(finding.id).trim() !== ""
  ) {
    if (
      typeof finding.id !== "string" ||
      !FINDING_ID_RE.test(finding.id.trim())
    ) {
      errors.push(
        `id must be 8-64 alphanumeric/hyphen/underscore characters, received ${String(finding.id)}`,
      );
    } else {
      id = finding.id.trim().toLowerCase();
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, normalized: null };
  }

  if (id === "") {
    id = computeFindingId({
      source: finding.source,
      owner_role: finding.owner_role,
      title,
      repro_command: reproCommand,
    });
  }

  const normalized = {
    schema_version: SCHEMA_VERSION,
    id,
    source: finding.source,
    severity: finding.severity,
    autonomy_tier: classifyAutonomyTier({
      ...finding,
      repro_command: reproCommand,
      upstream_touch_risk: upstreamTouchRisk,
    }),
    title,
    summary,
    owner_role: finding.owner_role,
    repro_command: reproCommand,
    evidence_paths: evidencePaths,
    estimated_score_impact: estimatedScoreImpact,
    upstream_touch_risk: upstreamTouchRisk,
    created_at: createdAt,
  };

  if (readBooleanFlag(finding, "touches_evaluator")) {
    normalized.touches_evaluator = true;
  } else if (finding.touches_evaluator === false) {
    normalized.touches_evaluator = false;
  }
  if (readBooleanFlag(finding, "schema_breaking")) {
    normalized.schema_breaking = true;
  } else if (finding.schema_breaking === false) {
    normalized.schema_breaking = false;
  }
  if (readBooleanFlag(finding, "large_ui_redesign")) {
    normalized.large_ui_redesign = true;
  } else if (finding.large_ui_redesign === false) {
    normalized.large_ui_redesign = false;
  }
  if (finding.change_kind !== undefined && finding.change_kind !== null) {
    normalized.change_kind = finding.change_kind;
  }

  return { valid: true, errors: [], normalized };
}

/**
 * Returns canonical GitHub issue labels for a finding.
 */
export function findingLabels(finding) {
  const tier = classifyAutonomyTier(finding);
  return [
    "evolution:intake",
    `severity:${finding.severity}`,
    `tier:${tier}`,
    `owner:${finding.owner_role}`,
    `source:${finding.source}`,
  ];
}

/**
 * Renders a deterministic GitHub issue Markdown body embedding the finding
 * deduplication marker and structured routing metadata JSON block.
 */
export function renderFindingIssueBody(finding) {
  const validation = validateFinding(finding);
  const item = validation.valid ? validation.normalized : finding;
  const id =
    item.id ||
    computeFindingId({
      source: item.source,
      owner_role: item.owner_role,
      title: item.title,
      repro_command: item.repro_command,
    });
  const tier = classifyAutonomyTier(item);
  const evidencePaths = Array.isArray(item.evidence_paths)
    ? item.evidence_paths
    : [];
  const reproCommand =
    typeof item.repro_command === "string" ? item.repro_command.trim() : "";

  const lines = [
    `<!-- lingerx-finding-id:${id} -->`,
    "",
    "## Summary",
    "",
    item.summary,
    "",
    "## Repro",
    "",
  ];

  if (reproCommand.length > 0) {
    const fence = markdownFence(reproCommand);
    lines.push(`${fence}sh`, reproCommand, fence);
  } else {
    lines.push("_No repro command provided._");
  }

  lines.push("", "## Evidence", "");
  if (evidencePaths.length > 0) {
    for (const evidencePath of evidencePaths) {
      lines.push(`- \`${evidencePath}\``);
    }
  } else {
    lines.push("_No evidence paths attached._");
  }

  const metadata = {
    schema_version: SCHEMA_VERSION,
    id,
    source: item.source,
    severity: item.severity,
    autonomy_tier: tier,
    owner_role: item.owner_role,
    repro_command: reproCommand,
    evidence_paths: evidencePaths,
    estimated_score_impact: item.estimated_score_impact ?? 0,
    upstream_touch_risk: item.upstream_touch_risk ?? "low",
    created_at: item.created_at,
  };
  if (item.touches_evaluator === true) metadata.touches_evaluator = true;
  if (item.schema_breaking === true) metadata.schema_breaking = true;
  if (item.large_ui_redesign === true) metadata.large_ui_redesign = true;
  if (item.change_kind) metadata.change_kind = item.change_kind;

  lines.push(
    "",
    "## Routing Metadata",
    "",
    `- **Finding ID**: \`${metadata.id}\``,
    `- **Source**: \`${metadata.source}\``,
    `- **Severity**: \`${metadata.severity}\``,
    `- **Autonomy Tier**: \`${metadata.autonomy_tier}\``,
    `- **Owner Role**: \`${metadata.owner_role}\``,
    `- **Upstream Touch Risk**: \`${metadata.upstream_touch_risk}\``,
    `- **Estimated Score Impact**: \`${metadata.estimated_score_impact}\``,
    `- **Created At**: \`${metadata.created_at}\``,
    "",
    "<!-- lingerx-finding-meta:start -->",
    "```json",
    JSON.stringify(metadata, null, 2),
    "```",
    "<!-- lingerx-finding-meta:end -->",
  );

  return `${lines.join("\n")}\n`;
}

/**
 * Extracts the machine-readable finding ID from an issue body marker, or null.
 */
export function extractFindingIdFromBody(body) {
  if (typeof body !== "string" || body.length === 0) return null;
  const match = FINDING_ID_MARKER_RE.exec(body);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Extracts the structured routing metadata JSON block from an issue body, or null.
 */
export function extractFindingMetadataFromBody(body) {
  if (typeof body !== "string" || body.length === 0) return null;
  const match = FINDING_META_BLOCK_RE.exec(body);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Extracts repro command and evidence paths from an existing issue body.
 * Prefers the structured metadata JSON block and falls back to the rendered
 * Repro/Evidence Markdown sections when metadata is absent.
 */
export function extractEvidenceFromBody(body) {
  const metadata = extractFindingMetadataFromBody(body);
  if (metadata) {
    return {
      repro_command:
        typeof metadata.repro_command === "string"
          ? metadata.repro_command.trim()
          : "",
      evidence_paths: Array.isArray(metadata.evidence_paths)
        ? metadata.evidence_paths
            .filter((entry) => typeof entry === "string" && entry.trim() !== "")
            .map((entry) => entry.trim())
        : [],
    };
  }

  if (typeof body !== "string" || body.length === 0) {
    return { repro_command: "", evidence_paths: [] };
  }

  const reproMatch = /##\s+Repro\s+```[^\n]*\n([\s\S]*?)\n```/i.exec(body);
  const reproCommand = reproMatch ? reproMatch[1].trim() : "";

  const evidenceSection =
    /##\s+Evidence\s*\n([\s\S]*?)(?:\n##\s+|$)/i.exec(body)?.[1] ?? "";
  const evidencePaths = [];
  for (const line of evidenceSection.split("\n")) {
    const bullet = /^\s*-\s+`([^`]+)`\s*$/.exec(line);
    if (bullet && bullet[1].trim().length > 0) {
      evidencePaths.push(bullet[1].trim());
    }
  }

  return { repro_command: reproCommand, evidence_paths: evidencePaths };
}

/**
 * Computes a deterministic fingerprint over repro command and evidence paths
 * so repeat occurrences with new evidence can be detected cleanly.
 */
export function computeEvidenceFingerprint({ repro_command, evidence_paths }) {
  const normalizedRepro = collapseWhitespace(repro_command);
  const normalizedPaths = Array.isArray(evidence_paths)
    ? [
        ...new Set(
          evidence_paths
            .filter((entry) => typeof entry === "string" && entry.trim() !== "")
            .map((entry) => entry.trim()),
        ),
      ].sort()
    : [];
  return createHash("sha256")
    .update(JSON.stringify([normalizedRepro, normalizedPaths]))
    .digest("hex")
    .slice(0, 16);
}
