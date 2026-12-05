import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
  cp,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const CANARY_STATE_SCHEMA_VERSION = 1;

export const CANARY_PHASES = Object.freeze([
  "idle",
  "staged",
  "canary_active",
  "promoted",
  "rolled_back",
]);

export const EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  REJECTED: 2,
  ROLLED_BACK: 3,
});

export const DEFAULT_HEALTH_POLICY = Object.freeze({
  require_healthz_ok: true,
  require_readyz_ok: true,
  required_gateway_state: "connected",
  max_crash_count: 0,
  max_startup_latency_ms: 15_000,
  min_probe_http_status: 200,
  max_probe_http_status: 299,
});

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const DIGITS_ONLY_RE = /^\d+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const PHASE_SET = new Set(CANARY_PHASES);
const MAX_HISTORY_ENTRIES = 50;

function collapseWhitespace(value) {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

function defaultInstallPath(platform = process.platform) {
  if (platform === "darwin") {
    return "/Applications/LingerX.app";
  }
  return path.join(os.homedir(), ".local", "share", "lingerx");
}

function defaultStateFile() {
  return path.join(os.homedir(), ".linger-canary", "state.json");
}

function sanitizePathSegment(value) {
  return String(value ?? "unknown").replace(/[^0-9A-Za-z._-]+/g, "_");
}

function normalizeIsoTimestamp(value) {
  if (value === undefined || value === null || value === "") {
    return new Date().toISOString();
  }
  if (
    typeof value !== "string" ||
    !ISO_DATE_RE.test(value.trim()) ||
    Number.isNaN(Date.parse(value.trim()))
  ) {
    throw new TypeError(`Invalid ISO-8601 timestamp: ${String(value)}`);
  }
  return value.trim();
}

/**
 * Computes the canonical 16-character SHA-256 hex finding identifier matching
 * evolution/intake/finding-schema.mjs.
 */
function computeCanonicalFindingId({
  source,
  owner_role,
  title,
  repro_command,
}) {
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
 * Parses a strict SemVer 2.0.0 version string (allowing an optional single
 * leading `v` tag prefix). Throws TypeError on invalid input.
 */
export function parseSemver(version) {
  if (typeof version !== "string") {
    throw new TypeError(`SemVer must be a string, received ${typeof version}`);
  }
  const trimmed = version.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    throw new TypeError(`Invalid SemVer string: "${version}"`);
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prereleaseRaw = match[4] ?? "";
  const build = match[5] ?? "";
  const prerelease = prereleaseRaw === "" ? [] : prereleaseRaw.split(".");

  for (const identifier of prerelease) {
    if (
      DIGITS_ONLY_RE.test(identifier) &&
      identifier.length > 1 &&
      identifier.startsWith("0")
    ) {
      throw new TypeError(
        `Invalid SemVer prerelease numeric identifier with leading zero: "${version}"`,
      );
    }
  }

  const normalized =
    `${major}.${minor}.${patch}` +
    (prerelease.length > 0 ? `-${prerelease.join(".")}` : "") +
    (build !== "" ? `+${build}` : "");

  return {
    raw: trimmed,
    normalized,
    major,
    minor,
    patch,
    prerelease,
    build,
  };
}

/**
 * Compares two SemVer 2.0.0 strings including prerelease precedence.
 * Returns -1 when a < b, 0 when a == b, and 1 when a > b.
 * Build metadata (+...) is ignored for precedence per SemVer 2.0.0.
 */
export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);

  if (left.major !== right.major) {
    return left.major < right.major ? -1 : 1;
  }
  if (left.minor !== right.minor) {
    return left.minor < right.minor ? -1 : 1;
  }
  if (left.patch !== right.patch) {
    return left.patch < right.patch ? -1 : 1;
  }

  const leftHasPre = left.prerelease.length > 0;
  const rightHasPre = right.prerelease.length > 0;
  if (!leftHasPre && !rightHasPre) return 0;
  if (!leftHasPre && rightHasPre) return 1;
  if (leftHasPre && !rightHasPre) return -1;

  const limit = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < limit; index += 1) {
    const lId = left.prerelease[index];
    const rId = right.prerelease[index];
    if (lId === rId) continue;

    const lNum = DIGITS_ONLY_RE.test(lId);
    const rNum = DIGITS_ONLY_RE.test(rId);
    if (lNum && rNum) {
      const lVal = BigInt(lId);
      const rVal = BigInt(rId);
      if (lVal !== rVal) {
        return lVal < rVal ? -1 : 1;
      }
      continue;
    }
    if (lNum && !rNum) return -1;
    if (!lNum && rNum) return 1;
    return lId < rId ? -1 : 1;
  }

  if (left.prerelease.length === right.prerelease.length) return 0;
  return left.prerelease.length < right.prerelease.length ? -1 : 1;
}

/**
 * Returns true when candidateVersion is strictly newer than currentVersion
 * (or when no currentVersion is installed yet).
 */
export function isStrictUpgrade(currentVersion, candidateVersion) {
  parseSemver(candidateVersion);
  if (
    currentVersion === null ||
    currentVersion === undefined ||
    currentVersion === ""
  ) {
    return true;
  }
  return compareSemver(candidateVersion, currentVersion) > 0;
}

/**
 * Streams a file from disk and computes its lowercase hex SHA-256 digest and
 * byte size using node:crypto.
 */
export async function computeFileSha256(filePath) {
  const hash = createHash("sha256");
  let byteSize = 0;
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      byteSize += chunk.length;
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return {
    sha256: hash.digest("hex"),
    byte_size: byteSize,
  };
}

/**
 * Verifies a local release artifact against an expected SHA-256 hex digest.
 */
export async function verifyArtifactChecksum(filePath, expectedSha256) {
  const normalizedExpected =
    typeof expectedSha256 === "string"
      ? expectedSha256
          .trim()
          .toLowerCase()
          .replace(/^sha256:/, "")
      : "";

  if (!SHA256_HEX_RE.test(normalizedExpected)) {
    return {
      ok: false,
      file_path: filePath,
      expected_sha256: normalizedExpected,
      actual_sha256: null,
      byte_size: 0,
      error: "invalid_expected_sha256",
    };
  }

  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return {
      ok: false,
      file_path: filePath ?? "",
      expected_sha256: normalizedExpected,
      actual_sha256: null,
      byte_size: 0,
      error: "missing_file_path",
    };
  }

  try {
    const { sha256: actual, byte_size: byteSize } =
      await computeFileSha256(filePath);
    const matched = timingSafeEqual(
      Buffer.from(actual, "hex"),
      Buffer.from(normalizedExpected, "hex"),
    );
    return {
      ok: matched,
      file_path: filePath,
      expected_sha256: normalizedExpected,
      actual_sha256: actual,
      byte_size: byteSize,
      error: matched ? null : "checksum_mismatch",
    };
  } catch (error) {
    return {
      ok: false,
      file_path: filePath,
      expected_sha256: normalizedExpected,
      actual_sha256: null,
      byte_size: 0,
      error: error?.code ?? "read_error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function evaluateHttpProbe(name, probe, policy) {
  if (!probe || typeof probe !== "object") {
    return {
      ok: false,
      failure: {
        probe: name,
        reason: "probe_missing",
        expected: `http ${policy.min_probe_http_status}-${policy.max_probe_http_status}`,
        actual: "missing",
      },
    };
  }

  const hasStatus =
    typeof probe.status === "number" && Number.isFinite(probe.status);
  const statusInRange =
    hasStatus &&
    probe.status >= policy.min_probe_http_status &&
    probe.status <= policy.max_probe_http_status;
  const okFlag = probe.ok;

  const passed =
    okFlag === true
      ? !hasStatus || statusInRange
      : okFlag === undefined && statusInRange;

  if (passed) {
    return { ok: true, failure: null };
  }

  return {
    ok: false,
    failure: {
      probe: name,
      reason: probe.error
        ? `http_error:${String(probe.error)}`
        : hasStatus && !statusInRange
          ? "http_status_out_of_range"
          : "probe_unhealthy",
      expected: `ok=true (status ${policy.min_probe_http_status}-${policy.max_probe_http_status})`,
      actual: hasStatus
        ? `ok=${String(okFlag)} status=${probe.status}`
        : `ok=${String(okFlag)}`,
      ...(probe.url ? { endpoint: probe.url } : {}),
    },
  };
}

/**
 * Evaluates Canary health probes deterministically against structured gates:
 * /healthz, /readyz, optional extra service endpoints, daemon gateway_state,
 * crash count === 0, and startup latency within budget.
 */
export function evaluateHealthProbes(probes, policy = {}) {
  const effectivePolicy = {
    ...DEFAULT_HEALTH_POLICY,
    ...(policy && typeof policy === "object" ? policy : {}),
  };
  const passedProbes = [];
  const failedProbes = [];

  if (!probes || typeof probes !== "object" || Array.isArray(probes)) {
    return {
      ok: false,
      passed_probes: [],
      failed_probes: [
        {
          probe: "probes_payload",
          reason: "invalid_payload",
          expected: "non-null object",
          actual: String(probes),
        },
      ],
      metrics: {
        healthz_status: null,
        readyz_status: null,
        gateway_state: null,
        crash_count: null,
        startup_latency_ms: null,
      },
      policy: effectivePolicy,
    };
  }

  if (effectivePolicy.require_healthz_ok) {
    const result = evaluateHttpProbe(
      "healthz",
      probes.healthz,
      effectivePolicy,
    );
    if (result.ok) {
      passedProbes.push("healthz");
    } else {
      failedProbes.push(result.failure);
    }
  }

  if (effectivePolicy.require_readyz_ok) {
    const result = evaluateHttpProbe("readyz", probes.readyz, effectivePolicy);
    if (result.ok) {
      passedProbes.push("readyz");
    } else {
      failedProbes.push(result.failure);
    }
  }

  if (Array.isArray(probes.endpoints)) {
    for (let index = 0; index < probes.endpoints.length; index += 1) {
      const endpoint = probes.endpoints[index];
      const probeName =
        typeof endpoint?.name === "string" && endpoint.name.trim() !== ""
          ? `endpoint:${endpoint.name.trim()}`
          : `endpoint:${index}`;
      const result = evaluateHttpProbe(probeName, endpoint, effectivePolicy);
      if (result.ok) {
        passedProbes.push(probeName);
      } else {
        failedProbes.push(result.failure);
      }
    }
  }

  const gatewayState =
    probes.daemon && typeof probes.daemon === "object"
      ? probes.daemon.gateway_state
      : probes.gateway_state;
  if (gatewayState === effectivePolicy.required_gateway_state) {
    passedProbes.push("daemon_gateway");
  } else {
    failedProbes.push({
      probe: "daemon_gateway",
      reason:
        gatewayState === undefined || gatewayState === null
          ? "gateway_state_missing"
          : "gateway_not_connected",
      expected: effectivePolicy.required_gateway_state,
      actual: gatewayState ?? "missing",
    });
  }

  const crashCount = probes.crash_count;
  if (
    typeof crashCount === "number" &&
    Number.isInteger(crashCount) &&
    crashCount >= 0 &&
    crashCount <= effectivePolicy.max_crash_count
  ) {
    passedProbes.push("crash_count");
  } else {
    failedProbes.push({
      probe: "crash_count",
      reason:
        typeof crashCount !== "number" ||
        !Number.isInteger(crashCount) ||
        crashCount < 0
          ? "crash_count_invalid"
          : "crash_count_exceeded",
      expected: `<= ${effectivePolicy.max_crash_count}`,
      actual: crashCount ?? "missing",
    });
  }

  const startupLatencyMs = probes.startup_latency_ms;
  if (
    typeof startupLatencyMs === "number" &&
    Number.isFinite(startupLatencyMs) &&
    startupLatencyMs >= 0 &&
    startupLatencyMs <= effectivePolicy.max_startup_latency_ms
  ) {
    passedProbes.push("startup_latency_ms");
  } else {
    failedProbes.push({
      probe: "startup_latency_ms",
      reason:
        typeof startupLatencyMs !== "number" ||
        !Number.isFinite(startupLatencyMs) ||
        startupLatencyMs < 0
          ? "startup_latency_invalid"
          : "startup_latency_exceeded",
      expected: `<= ${effectivePolicy.max_startup_latency_ms}ms`,
      actual:
        typeof startupLatencyMs === "number"
          ? `${startupLatencyMs}ms`
          : "missing",
    });
  }

  return {
    ok: failedProbes.length === 0,
    passed_probes: passedProbes,
    failed_probes: failedProbes,
    metrics: {
      healthz_status:
        typeof probes.healthz?.status === "number"
          ? probes.healthz.status
          : null,
      readyz_status:
        typeof probes.readyz?.status === "number" ? probes.readyz.status : null,
      gateway_state: typeof gatewayState === "string" ? gatewayState : null,
      crash_count: typeof crashCount === "number" ? crashCount : null,
      startup_latency_ms:
        typeof startupLatencyMs === "number" ? startupLatencyMs : null,
    },
    policy: effectivePolicy,
  };
}

/**
 * Emits a structured P0 canary-rollback Finding matching the exact
 * evolution/intake/finding-schema.mjs schema_version 1 contract.
 */
export function buildRollbackFinding({
  fromVersion,
  toVersion,
  failedProbes = [],
  measuredAt,
  reproCommand,
  evidencePaths = [],
  estimatedScoreImpact = 10,
}) {
  const from =
    typeof fromVersion === "string" && fromVersion.trim() !== ""
      ? fromVersion.trim()
      : "unknown";
  const to =
    typeof toVersion === "string" && toVersion.trim() !== ""
      ? toVersion.trim()
      : "unknown";
  const createdAt = normalizeIsoTimestamp(measuredAt);

  const normalizedProbes = (
    Array.isArray(failedProbes) ? failedProbes : []
  ).map((entry) => {
    if (typeof entry === "string") {
      return {
        probe: entry.trim() || "unknown",
        reason: "probe_failed",
        expected: null,
        actual: null,
      };
    }
    return {
      probe:
        typeof entry?.probe === "string" && entry.probe.trim() !== ""
          ? entry.probe.trim()
          : "unknown",
      reason:
        typeof entry?.reason === "string" && entry.reason.trim() !== ""
          ? entry.reason.trim()
          : "probe_failed",
      expected: entry?.expected ?? null,
      actual: entry?.actual ?? null,
    };
  });

  const probeNames = [
    ...new Set(normalizedProbes.map((item) => item.probe)),
  ].sort();

  const source = "canary-rollback";
  const ownerRole = "evolver";
  const title = `Canary rollback from ${from} to ${to}: ${
    probeNames.length > 0 ? probeNames.join(", ") : "health probe failure"
  }`;
  const repro =
    typeof reproCommand === "string" && reproCommand.trim() !== ""
      ? reproCommand.trim()
      : `node evolution/canary/self-upgrade.mjs verify --version ${from} --dry-run`;

  const failureDetails =
    normalizedProbes.length > 0
      ? normalizedProbes
          .map((item) => {
            const parts = [`${item.probe} (${item.reason})`];
            if (item.expected !== null && item.expected !== undefined) {
              parts.push(`expected=${String(item.expected)}`);
            }
            if (item.actual !== null && item.actual !== undefined) {
              parts.push(`actual=${String(item.actual)}`);
            }
            return `- ${parts.join(", ")}`;
          })
          .join("\n")
      : "- health probe gate failed without structured probe details";

  const summary =
    `Automatic Canary rollback reverted LingerX from ${from} back to last known good version ${to} at ${createdAt} after failing health verification gates:\n` +
    failureDetails;

  const cleanEvidencePaths = [
    ...new Set(
      (Array.isArray(evidencePaths) ? evidencePaths : [])
        .filter((entry) => typeof entry === "string" && entry.trim() !== "")
        .map((entry) => entry.trim()),
    ),
  ];

  const impact =
    typeof estimatedScoreImpact === "number" &&
    Number.isFinite(estimatedScoreImpact) &&
    estimatedScoreImpact >= 0 &&
    estimatedScoreImpact <= 100
      ? estimatedScoreImpact
      : 10;

  const id = computeCanonicalFindingId({
    source,
    owner_role: ownerRole,
    title,
    repro_command: repro,
  });

  return {
    schema_version: 1,
    id,
    source,
    severity: "p0",
    autonomy_tier: "green",
    title,
    summary,
    owner_role: ownerRole,
    repro_command: repro,
    evidence_paths: cleanEvidencePaths,
    estimated_score_impact: impact,
    upstream_touch_risk: "low",
    created_at: createdAt,
  };
}

/**
 * Creates a normalized initial Canary controller state object.
 */
export function createInitialCanaryState(options = {}) {
  const currentVersion =
    typeof options.current_version === "string" &&
    options.current_version.trim() !== ""
      ? parseSemver(options.current_version).normalized
      : null;
  const installPath =
    typeof options.current_install_path === "string" &&
    options.current_install_path.trim() !== ""
      ? options.current_install_path.trim()
      : defaultInstallPath();

  const lastKnownGood =
    options.last_known_good ??
    (currentVersion
      ? {
          version: currentVersion,
          artifact_path: options.artifact_path ?? installPath,
          backup_path: options.backup_path ?? null,
          sha256: options.sha256 ?? null,
          promoted_at: options.updated_at ?? null,
        }
      : null);

  return {
    schema_version: CANARY_STATE_SCHEMA_VERSION,
    phase: "idle",
    channel: options.channel ?? "canary",
    current_version: currentVersion,
    current_install_path: installPath,
    last_known_good: lastKnownGood,
    staged_candidate: null,
    active_canary: null,
    last_probe_result: null,
    last_rollback: null,
    failed_versions: [],
    updated_at: options.updated_at ?? null,
    history: [],
  };
}

function normalizeState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    return createInitialCanaryState();
  }
  const cloned = structuredClone(state);
  return {
    schema_version: CANARY_STATE_SCHEMA_VERSION,
    phase: cloned.phase ?? "idle",
    channel: cloned.channel ?? "canary",
    current_version: cloned.current_version ?? null,
    current_install_path: cloned.current_install_path ?? defaultInstallPath(),
    last_known_good: cloned.last_known_good ?? null,
    staged_candidate: cloned.staged_candidate ?? null,
    active_canary: cloned.active_canary ?? null,
    last_probe_result: cloned.last_probe_result ?? null,
    last_rollback: cloned.last_rollback ?? null,
    failed_versions: Array.isArray(cloned.failed_versions)
      ? [...new Set(cloned.failed_versions)]
      : [],
    updated_at: cloned.updated_at ?? null,
    history: Array.isArray(cloned.history) ? cloned.history : [],
  };
}

function appendHistory(state, entry) {
  const nextHistory = [...state.history, entry];
  return nextHistory.length > MAX_HISTORY_ENTRIES
    ? nextHistory.slice(nextHistory.length - MAX_HISTORY_ENTRIES)
    : nextHistory;
}

function rejectTransition(state, reason, details = {}) {
  return {
    ok: false,
    transition: `${state.phase}->${state.phase}`,
    reason,
    no_op: reason === "already_at_version",
    operations: [],
    next_state: state,
    rollback_finding: null,
    ...details,
  };
}

/**
 * Deterministic finite state machine planning Canary transitions:
 * idle|promoted|rolled_back -> staged -> canary_active -> promoted | rolled_back.
 * Preserves last_known_good across all unverified transitions and emits a P0
 * canary-rollback Finding whenever a rollback transition occurs.
 */
export function planCanaryTransition(
  state,
  candidate = null,
  probeResult = null,
  options = {},
) {
  const baseState = normalizeState(state);
  if (!PHASE_SET.has(baseState.phase)) {
    return rejectTransition(baseState, "invalid_phase");
  }

  const now = normalizeIsoTimestamp(options.now);

  if (options.action === "rollback") {
    if (!baseState.last_known_good || !baseState.last_known_good.version) {
      return rejectTransition(baseState, "no_last_known_good");
    }

    const fromVersion =
      baseState.active_canary?.version ??
      baseState.staged_candidate?.version ??
      baseState.current_version ??
      "unknown";
    const toVersion = baseState.last_known_good.version;
    const failedProbes =
      Array.isArray(probeResult?.failed_probes) &&
      probeResult.failed_probes.length > 0
        ? probeResult.failed_probes
        : Array.isArray(options.failedProbes) && options.failedProbes.length > 0
          ? options.failedProbes
          : [
              {
                probe: "manual_rollback",
                reason: options.reason ?? "explicit_rollback",
                expected: "healthy",
                actual: "rollback_requested",
              },
            ];

    const rollbackFinding = buildRollbackFinding({
      fromVersion,
      toVersion,
      failedProbes,
      measuredAt: now,
      evidencePaths: options.evidencePaths,
      reproCommand: options.reproCommand,
    });

    const failedVersions =
      fromVersion !== "unknown" && fromVersion !== toVersion
        ? [...new Set([...baseState.failed_versions, fromVersion])]
        : [...baseState.failed_versions];

    const nextState = {
      ...baseState,
      phase: "rolled_back",
      current_version: toVersion,
      staged_candidate: null,
      active_canary: null,
      last_probe_result: probeResult ?? baseState.last_probe_result,
      last_rollback: {
        from_version: fromVersion,
        to_version: toVersion,
        reason: options.reason ?? "explicit_rollback",
        failed_probes: failedProbes,
        rolled_back_at: now,
        finding_id: rollbackFinding.id,
      },
      failed_versions: failedVersions,
      updated_at: now,
      history: appendHistory(baseState, {
        at: now,
        from: baseState.phase,
        to: "rolled_back",
        version: toVersion,
        reverted_from: fromVersion,
        reason: options.reason ?? "explicit_rollback",
      }),
    };

    return {
      ok: true,
      transition: `${baseState.phase}->rolled_back`,
      reason: options.reason ?? "explicit_rollback",
      no_op: false,
      operations: [
        "restore_last_known_good_backup",
        "restart_last_known_good_services",
        "emit_rollback_finding",
      ],
      next_state: nextState,
      rollback_finding: rollbackFinding,
    };
  }

  if (
    baseState.phase === "idle" ||
    baseState.phase === "promoted" ||
    baseState.phase === "rolled_back"
  ) {
    if (probeResult !== null && probeResult !== undefined) {
      return rejectTransition(baseState, "invalid_transition_requires_staging");
    }
    if (!candidate || typeof candidate !== "object") {
      return rejectTransition(baseState, "missing_candidate");
    }

    let parsedCandidate;
    try {
      parsedCandidate = parseSemver(candidate.version);
    } catch {
      return rejectTransition(baseState, "invalid_candidate_version");
    }

    if (
      typeof candidate.artifact_path !== "string" ||
      candidate.artifact_path.trim() === ""
    ) {
      return rejectTransition(baseState, "missing_artifact_path");
    }

    if (candidate.checksum_verified !== true) {
      return rejectTransition(baseState, "checksum_not_verified");
    }

    if (
      !options.allowRetryFailed &&
      baseState.failed_versions.includes(parsedCandidate.normalized)
    ) {
      return rejectTransition(baseState, "version_previously_rolled_back", {
        candidate_version: parsedCandidate.normalized,
      });
    }

    if (baseState.current_version) {
      const cmp = compareSemver(
        parsedCandidate.normalized,
        baseState.current_version,
      );
      if (cmp === 0) {
        return rejectTransition(baseState, "already_at_version", {
          current_version: baseState.current_version,
          candidate_version: parsedCandidate.normalized,
        });
      }
      if (cmp < 0 && !options.allowDowngrade) {
        return rejectTransition(baseState, "downgrade_blocked", {
          current_version: baseState.current_version,
          candidate_version: parsedCandidate.normalized,
        });
      }
    }

    const preservedLastKnownGood =
      baseState.last_known_good ??
      (baseState.current_version
        ? {
            version: baseState.current_version,
            artifact_path: baseState.current_install_path,
            backup_path: options.backupPath ?? null,
            sha256: null,
            promoted_at: baseState.updated_at,
          }
        : null);

    const nextState = {
      ...baseState,
      phase: "staged",
      last_known_good: preservedLastKnownGood,
      staged_candidate: {
        version: parsedCandidate.normalized,
        artifact_path: candidate.artifact_path.trim(),
        sha256: candidate.sha256 ?? null,
        checksum_verified: true,
        staged_at: now,
      },
      updated_at: now,
      history: appendHistory(baseState, {
        at: now,
        from: baseState.phase,
        to: "staged",
        version: parsedCandidate.normalized,
      }),
    };

    return {
      ok: true,
      transition: `${baseState.phase}->staged`,
      reason: "candidate_staged",
      no_op: false,
      operations: ["stage_artifact"],
      next_state: nextState,
      rollback_finding: null,
    };
  }

  if (baseState.phase === "staged") {
    if (probeResult !== null && probeResult !== undefined) {
      return rejectTransition(
        baseState,
        "invalid_transition_must_activate_before_verify",
      );
    }

    const staged = baseState.staged_candidate;
    if (!staged || staged.checksum_verified !== true) {
      return rejectTransition(baseState, "missing_staged_candidate");
    }

    if (
      candidate &&
      typeof candidate.version === "string" &&
      candidate.version.trim() !== ""
    ) {
      let requested;
      try {
        requested = parseSemver(candidate.version);
      } catch {
        return rejectTransition(baseState, "invalid_candidate_version");
      }
      if (compareSemver(requested.normalized, staged.version) !== 0) {
        return rejectTransition(baseState, "staged_version_mismatch", {
          staged_version: staged.version,
          requested_version: requested.normalized,
        });
      }
    }

    const updatedLastKnownGood = baseState.last_known_good
      ? {
          ...baseState.last_known_good,
          backup_path:
            options.backupPath ?? baseState.last_known_good.backup_path ?? null,
        }
      : baseState.current_version
        ? {
            version: baseState.current_version,
            artifact_path: baseState.current_install_path,
            backup_path: options.backupPath ?? null,
            sha256: null,
            promoted_at: baseState.updated_at,
          }
        : null;

    const nextState = {
      ...baseState,
      phase: "canary_active",
      current_version: staged.version,
      last_known_good: updatedLastKnownGood,
      staged_candidate: null,
      active_canary: {
        version: staged.version,
        artifact_path: staged.artifact_path,
        sha256: staged.sha256 ?? null,
        backup_path: updatedLastKnownGood?.backup_path ?? null,
        activated_at: now,
      },
      last_probe_result: null,
      updated_at: now,
      history: appendHistory(baseState, {
        at: now,
        from: "staged",
        to: "canary_active",
        version: staged.version,
      }),
    };

    return {
      ok: true,
      transition: "staged->canary_active",
      reason: "canary_activated",
      no_op: false,
      operations: [
        "backup_current_install",
        "swap_canary_install",
        "start_canary_services",
      ],
      next_state: nextState,
      rollback_finding: null,
    };
  }

  // Phase === "canary_active"
  const active = baseState.active_canary;
  if (!active || !active.version) {
    return rejectTransition(baseState, "missing_active_canary");
  }
  if (
    !probeResult ||
    typeof probeResult !== "object" ||
    typeof probeResult.ok !== "boolean"
  ) {
    return rejectTransition(baseState, "probe_result_required");
  }

  if (probeResult.ok) {
    const promotedGood = {
      version: active.version,
      artifact_path: active.artifact_path,
      backup_path:
        options.promotedBackupPath ?? baseState.current_install_path ?? null,
      sha256: active.sha256 ?? null,
      promoted_at: now,
    };

    const nextState = {
      ...baseState,
      phase: "promoted",
      current_version: active.version,
      last_known_good: promotedGood,
      active_canary: null,
      last_probe_result: probeResult,
      failed_versions: baseState.failed_versions.filter(
        (ver) => ver !== active.version,
      ),
      updated_at: now,
      history: appendHistory(baseState, {
        at: now,
        from: "canary_active",
        to: "promoted",
        version: active.version,
      }),
    };

    return {
      ok: true,
      transition: "canary_active->promoted",
      reason: "health_probes_passed",
      no_op: false,
      operations: ["mark_promoted", "persist_last_known_good"],
      next_state: nextState,
      rollback_finding: null,
    };
  }

  const rollbackTargetVersion = baseState.last_known_good?.version ?? "none";
  const failedProbes = Array.isArray(probeResult.failed_probes)
    ? probeResult.failed_probes
    : [];
  const rollbackFinding = buildRollbackFinding({
    fromVersion: active.version,
    toVersion: rollbackTargetVersion,
    failedProbes,
    measuredAt: now,
    evidencePaths: options.evidencePaths,
    reproCommand: options.reproCommand,
  });

  const nextState = {
    ...baseState,
    phase: "rolled_back",
    current_version: baseState.last_known_good?.version ?? null,
    active_canary: null,
    last_probe_result: probeResult,
    last_rollback: {
      from_version: active.version,
      to_version: baseState.last_known_good?.version ?? null,
      reason: "health_probe_failed",
      failed_probes: failedProbes,
      rolled_back_at: now,
      finding_id: rollbackFinding.id,
    },
    failed_versions: [
      ...new Set([...baseState.failed_versions, active.version]),
    ],
    updated_at: now,
    history: appendHistory(baseState, {
      at: now,
      from: "canary_active",
      to: "rolled_back",
      version: baseState.last_known_good?.version ?? null,
      reverted_from: active.version,
      reason: "health_probe_failed",
    }),
  };

  return {
    ok: true,
    transition: "canary_active->rolled_back",
    reason: "health_probe_failed",
    no_op: false,
    operations: [
      "restore_last_known_good_backup",
      "restart_last_known_good_services",
      "emit_rollback_finding",
    ],
    next_state: nextState,
    rollback_finding: rollbackFinding,
  };
}

/**
 * Loads Canary controller state from a JSON file outside git, or creates an
 * initial state when the file does not exist yet.
 */
export async function loadCanaryState(stateFile, defaults = {}) {
  if (!existsSync(stateFile)) {
    return createInitialCanaryState(defaults);
  }
  const raw = await readFile(stateFile, "utf8");
  const parsed = JSON.parse(raw);
  const normalized = normalizeState(parsed);
  if (
    normalized.current_install_path === defaultInstallPath() &&
    defaults.current_install_path
  ) {
    normalized.current_install_path = defaults.current_install_path;
  }
  return normalized;
}

/**
 * Atomically writes JSON to disk via sibling temp file + rename so crashes
 * never leave a truncated state or finding file behind.
 */
export async function writeJsonAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  await writeFile(tempPath, serialized, "utf8");
  await rename(tempPath, filePath);
}

export async function saveCanaryState(stateFile, state) {
  await writeJsonAtomic(stateFile, state);
}

async function copyEntryAtomic(sourcePath, destinationPath) {
  const parent = path.dirname(destinationPath);
  await mkdir(parent, { recursive: true });
  const tempPath = `${destinationPath}.staging.${process.pid}.${Date.now()}`;
  await rm(tempPath, { recursive: true, force: true });
  await cp(sourcePath, tempPath, { recursive: true });
  await rm(destinationPath, { recursive: true, force: true });
  await rename(tempPath, destinationPath);
}

async function applyActivationFilesystem({
  installPath,
  artifactPath,
  backupPath,
  dryRun,
}) {
  if (dryRun) {
    return {
      executed: false,
      backup_created: false,
      install_swapped: false,
    };
  }

  let backupCreated = false;
  if (backupPath && existsSync(installPath)) {
    await copyEntryAtomic(installPath, backupPath);
    backupCreated = true;
  }

  let installSwapped = false;
  if (artifactPath && existsSync(artifactPath)) {
    const info = await stat(artifactPath);
    if (info.isDirectory() || info.isFile()) {
      await copyEntryAtomic(artifactPath, installPath);
      installSwapped = true;
    }
  }

  return {
    executed: true,
    backup_created: backupCreated,
    install_swapped: installSwapped,
  };
}

async function applyRollbackFilesystem({ installPath, backupPath, dryRun }) {
  if (dryRun) {
    return {
      executed: false,
      backup_restored: false,
    };
  }
  if (!backupPath || !existsSync(backupPath)) {
    return {
      executed: true,
      backup_restored: false,
    };
  }
  await copyEntryAtomic(backupPath, installPath);
  return {
    executed: true,
    backup_restored: true,
  };
}

async function fetchHttpProbe(url, timeoutMs) {
  const started = performance.now();
  try {
    const response = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.round(performance.now() - started);
    return {
      ok: response.ok,
      status: response.status,
      latency_ms: latencyMs,
      url,
      error: response.ok ? null : `http_${response.status}`,
    };
  } catch (error) {
    const latencyMs = Math.round(performance.now() - started);
    return {
      ok: false,
      status: null,
      latency_ms: latencyMs,
      url,
      error: error instanceof Error ? error.name : "fetch_failed",
    };
  }
}

/**
 * Collects live health probes from HTTP /healthz, /readyz, and a daemon status
 * JSON file or URL. Unreachable endpoints produce structured failing probes
 * rather than throwing.
 */
export async function collectLiveHealthProbes(options = {}) {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const healthzUrl = options.healthzUrl ?? "http://127.0.0.1:8080/healthz";
  const readyzUrl = options.readyzUrl ?? "http://127.0.0.1:4319/readyz";

  const [healthz, readyz] = await Promise.all([
    fetchHttpProbe(healthzUrl, timeoutMs),
    fetchHttpProbe(readyzUrl, timeoutMs),
  ]);

  let daemon = { gateway_state: null };
  if (options.daemonStatusFile && existsSync(options.daemonStatusFile)) {
    try {
      const parsed = JSON.parse(
        await readFile(options.daemonStatusFile, "utf8"),
      );
      daemon =
        parsed && typeof parsed.daemon === "object" && parsed.daemon !== null
          ? parsed.daemon
          : parsed;
    } catch {
      daemon = { gateway_state: "invalid_status_json" };
    }
  } else if (options.daemonStatusUrl) {
    try {
      const response = await fetch(options.daemonStatusUrl, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        const parsed = await response.json();
        daemon =
          parsed && typeof parsed.daemon === "object" && parsed.daemon !== null
            ? parsed.daemon
            : parsed;
      } else {
        daemon = { gateway_state: `http_${response.status}` };
      }
    } catch {
      daemon = { gateway_state: "unreachable" };
    }
  }

  return {
    healthz,
    readyz,
    daemon,
    crash_count: options.crashCount ?? 0,
    startup_latency_ms: options.startupLatencyMs ?? healthz.latency_ms ?? 0,
  };
}

function buildSimulatedProbes(simulateFailure) {
  const base = {
    healthz: {
      ok: true,
      status: 200,
      latency_ms: 12,
      url: "http://127.0.0.1:8080/healthz",
      error: null,
    },
    readyz: {
      ok: true,
      status: 200,
      latency_ms: 15,
      url: "http://127.0.0.1:4319/readyz",
      error: null,
    },
    daemon: {
      gateway_state: "connected",
    },
    crash_count: 0,
    startup_latency_ms: 450,
  };

  if (!simulateFailure) {
    return base;
  }

  if (simulateFailure === "healthz") {
    base.healthz = {
      ok: false,
      status: 503,
      latency_ms: 50,
      url: base.healthz.url,
      error: "simulated_healthz_failure",
    };
  } else if (simulateFailure === "readyz") {
    base.readyz = {
      ok: false,
      status: 503,
      latency_ms: 50,
      url: base.readyz.url,
      error: "simulated_readyz_failure",
    };
  } else if (simulateFailure === "daemon_gateway") {
    base.daemon = { gateway_state: "disconnected" };
  } else if (simulateFailure === "crash_count") {
    base.crash_count = 1;
  } else if (simulateFailure === "startup_latency_ms") {
    base.startup_latency_ms =
      DEFAULT_HEALTH_POLICY.max_startup_latency_ms + 5000;
  }

  return base;
}

function parseOptionalInt(value, flagName) {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new TypeError(`${flagName} must be a non-negative integer`);
  }
  return parsed;
}

function parsePolicyOverrides(values) {
  const overrides = {};
  if (values["max-startup-ms"] !== undefined) {
    overrides.max_startup_latency_ms = parseOptionalInt(
      values["max-startup-ms"],
      "--max-startup-ms",
    );
  }
  if (values["max-crash-count"] !== undefined) {
    overrides.max_crash_count = parseOptionalInt(
      values["max-crash-count"],
      "--max-crash-count",
    );
  }
  if (values["required-gateway-state"] !== undefined) {
    overrides.required_gateway_state = values["required-gateway-state"];
  }
  return overrides;
}

async function resolveProbes(values, dryRun) {
  if (values["probes-file"]) {
    const raw = await readFile(values["probes-file"], "utf8");
    return JSON.parse(raw);
  }
  if (dryRun) {
    return buildSimulatedProbes(values["simulate-probe-failure"]);
  }
  return collectLiveHealthProbes({
    healthzUrl: values["healthz-url"],
    readyzUrl: values["readyz-url"],
    daemonStatusFile: values["daemon-status-file"],
    daemonStatusUrl: values["daemon-status-url"],
    crashCount: parseOptionalInt(values["crash-count"], "--crash-count"),
    startupLatencyMs: parseOptionalInt(
      values["startup-latency-ms"],
      "--startup-latency-ms",
    ),
    timeoutMs: parseOptionalInt(
      values["probe-timeout-ms"],
      "--probe-timeout-ms",
    ),
  });
}

function printUsage() {
  return [
    "Usage: node evolution/canary/self-upgrade.mjs <command> [options]",
    "",
    "Commands:",
    "  check       Validate candidate SemVer monotonicity and optional SHA-256 checksum",
    "  stage       Verify checksum and stage candidate (idle|promoted|rolled_back -> staged)",
    "  promote     Activate staged canary (staged -> canary_active) or promote verified canary",
    "  verify      Evaluate health probes (/healthz, /readyz, daemon gateway, crashes, startup)",
    "  rollback    Restore last_known_good and emit a P0 canary-rollback Finding JSON",
    "  run-cycle   Run full check -> stage -> activate -> verify -> promote|rollback cycle",
    "",
    "Common options:",
    "  --state-file <path>              JSON state file outside git",
    "  --install-path <path>            Target installation path",
    "  --backup-dir <path>              Backup directory for last_known_good snapshots",
    "  --current-version <semver>       Initial version when state file does not exist",
    "  --candidate-version <semver>     Candidate version (alias: --version)",
    "  --artifact <path>                Candidate release artifact path",
    "  --sha256 <hex>                   Expected SHA-256 hex digest",
    "  --probes-file <path>             JSON health probe input file",
    "  --finding-out <path>             Write P0 canary-rollback Finding JSON on rollback",
    "  --dry-run                        Simulate without touching install path or state file",
    "  --now <ISO-8601>                 Deterministic timestamp override",
  ].join("\n");
}

/**
 * Runs the Canary Self-Upgrade & Auto-Rollback CLI.
 * Returns a process exit code matching EXIT_CODES.
 */
export async function runCli(
  argv = process.argv.slice(2),
  io = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
) {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help") {
    io.stdout(`${printUsage()}\n`);
    return EXIT_CODES.OK;
  }

  const knownCommands = new Set([
    "check",
    "stage",
    "promote",
    "verify",
    "rollback",
    "run-cycle",
  ]);
  if (!knownCommands.has(command)) {
    io.stderr(`Unknown command: ${command}\n${printUsage()}\n`);
    return EXIT_CODES.ERROR;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        "state-file": { type: "string" },
        "install-path": { type: "string" },
        "backup-dir": { type: "string" },
        "current-version": { type: "string" },
        "candidate-version": { type: "string" },
        version: { type: "string" },
        artifact: { type: "string" },
        sha256: { type: "string" },
        "probes-file": { type: "string" },
        "healthz-url": { type: "string" },
        "readyz-url": { type: "string" },
        "daemon-status-file": { type: "string" },
        "daemon-status-url": { type: "string" },
        "crash-count": { type: "string" },
        "startup-latency-ms": { type: "string" },
        "probe-timeout-ms": { type: "string" },
        "max-startup-ms": { type: "string" },
        "max-crash-count": { type: "string" },
        "required-gateway-state": { type: "string" },
        "finding-out": { type: "string" },
        "simulate-probe-failure": { type: "string" },
        reason: { type: "string" },
        now: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        "allow-downgrade": { type: "boolean", default: false },
        "allow-retry-failed": { type: "boolean", default: false },
      },
    });
  } catch (error) {
    io.stderr(
      `${error instanceof Error ? error.message : String(error)}\n${printUsage()}\n`,
    );
    return EXIT_CODES.ERROR;
  }

  const { values } = parsed;
  const dryRun = Boolean(values["dry-run"]);
  const stateFile = values["state-file"] ?? defaultStateFile();
  const installPath = values["install-path"];
  const backupDir =
    values["backup-dir"] ?? path.join(path.dirname(stateFile), "backups");
  const candidateVersion = values["candidate-version"] ?? values.version;
  const now = values.now ? normalizeIsoTimestamp(values.now) : undefined;
  const policyOverrides = parsePolicyOverrides(values);
  const evidencePaths = [stateFile];
  if (values["probes-file"]) evidencePaths.push(values["probes-file"]);
  if (values["finding-out"]) evidencePaths.push(values["finding-out"]);

  const emitJson = (payload) => {
    io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
  };

  try {
    if (command === "check") {
      if (!candidateVersion) {
        io.stderr("check requires --candidate-version <semver>\n");
        return EXIT_CODES.ERROR;
      }

      const state = await loadCanaryState(stateFile, {
        current_version: values["current-version"],
        current_install_path: installPath,
      });
      const currentVersion = values["current-version"] ?? state.current_version;

      let parsedCandidate;
      try {
        parsedCandidate = parseSemver(candidateVersion);
      } catch (error) {
        emitJson({
          ok: false,
          eligible: false,
          reason: "invalid_candidate_version",
          error: error instanceof Error ? error.message : String(error),
        });
        return EXIT_CODES.REJECTED;
      }

      const semverCmp = currentVersion
        ? compareSemver(parsedCandidate.normalized, currentVersion)
        : 1;

      let eligible = true;
      let reason = "upgrade_eligible";
      if (
        !values["allow-retry-failed"] &&
        state.failed_versions.includes(parsedCandidate.normalized)
      ) {
        eligible = false;
        reason = "version_previously_rolled_back";
      } else if (semverCmp === 0) {
        eligible = false;
        reason = "already_at_version";
      } else if (semverCmp < 0 && !values["allow-downgrade"]) {
        eligible = false;
        reason = "downgrade_blocked";
      }

      let checksum = null;
      if (values.artifact) {
        checksum = await verifyArtifactChecksum(
          values.artifact,
          values.sha256 ?? "",
        );
        if (!checksum.ok) {
          eligible = false;
          reason = checksum.error ?? "checksum_mismatch";
        }
      }

      emitJson({
        ok: eligible,
        eligible,
        reason,
        current_version: currentVersion ?? null,
        candidate_version: parsedCandidate.normalized,
        semver_cmp: semverCmp,
        checksum,
      });
      return eligible ? EXIT_CODES.OK : EXIT_CODES.REJECTED;
    }

    if (command === "verify") {
      const probes = await resolveProbes(values, dryRun);
      const probeResult = evaluateHealthProbes(probes, policyOverrides);
      let statePersisted = false;

      if (values["state-file"] && existsSync(stateFile)) {
        const state = await loadCanaryState(stateFile, {
          current_install_path: installPath,
        });
        if (state.phase === "canary_active" && !dryRun) {
          state.last_probe_result = probeResult;
          state.updated_at = normalizeIsoTimestamp(now);
          await saveCanaryState(stateFile, state);
          statePersisted = true;
        }
      }

      emitJson({
        ok: probeResult.ok,
        dry_run: dryRun,
        state_persisted: statePersisted,
        version: candidateVersion ?? null,
        probe_result: probeResult,
      });
      return probeResult.ok ? EXIT_CODES.OK : EXIT_CODES.ERROR;
    }

    if (command === "stage") {
      if (!candidateVersion || !values.artifact || !values.sha256) {
        io.stderr(
          "stage requires --candidate-version <semver>, --artifact <path>, and --sha256 <hex>\n",
        );
        return EXIT_CODES.ERROR;
      }

      const state = await loadCanaryState(stateFile, {
        current_version: values["current-version"],
        current_install_path: installPath,
      });
      const checksum = await verifyArtifactChecksum(
        values.artifact,
        values.sha256,
      );
      if (!checksum.ok) {
        emitJson({
          ok: false,
          dry_run: dryRun,
          state_persisted: false,
          reason: checksum.error ?? "checksum_mismatch",
          checksum,
          state,
        });
        return EXIT_CODES.REJECTED;
      }

      const backupPath = state.current_version
        ? path.join(backupDir, sanitizePathSegment(state.current_version))
        : null;
      const plan = planCanaryTransition(
        state,
        {
          version: candidateVersion,
          artifact_path: values.artifact,
          sha256: checksum.actual_sha256,
          checksum_verified: true,
        },
        null,
        {
          now,
          backupPath,
          allowDowngrade: Boolean(values["allow-downgrade"]),
          allowRetryFailed: Boolean(values["allow-retry-failed"]),
        },
      );

      if (!plan.ok) {
        emitJson({
          ok: false,
          dry_run: dryRun,
          state_persisted: false,
          transition: plan.transition,
          reason: plan.reason,
          checksum,
          state: plan.next_state,
        });
        return EXIT_CODES.REJECTED;
      }

      let statePersisted = false;
      if (!dryRun) {
        await saveCanaryState(stateFile, plan.next_state);
        statePersisted = true;
      }

      emitJson({
        ok: true,
        dry_run: dryRun,
        state_persisted: statePersisted,
        transition: plan.transition,
        operations: plan.operations,
        checksum,
        state: plan.next_state,
      });
      return EXIT_CODES.OK;
    }

    if (command === "promote") {
      const state = await loadCanaryState(stateFile, {
        current_version: values["current-version"],
        current_install_path: installPath,
      });

      if (state.phase === "staged") {
        const lkgVersion =
          state.last_known_good?.version ?? state.current_version;
        const backupPath = lkgVersion
          ? path.join(backupDir, sanitizePathSegment(lkgVersion))
          : null;
        const activationPlan = planCanaryTransition(
          state,
          candidateVersion ? { version: candidateVersion } : null,
          null,
          { now, backupPath },
        );
        if (!activationPlan.ok) {
          emitJson({
            ok: false,
            dry_run: dryRun,
            state_persisted: false,
            transition: activationPlan.transition,
            reason: activationPlan.reason,
            state: activationPlan.next_state,
          });
          return EXIT_CODES.REJECTED;
        }

        const fsResult = await applyActivationFilesystem({
          installPath: activationPlan.next_state.current_install_path,
          artifactPath: activationPlan.next_state.active_canary?.artifact_path,
          backupPath,
          dryRun,
        });

        let statePersisted = false;
        if (!dryRun) {
          await saveCanaryState(stateFile, activationPlan.next_state);
          statePersisted = true;
        }

        emitJson({
          ok: true,
          dry_run: dryRun,
          state_persisted: statePersisted,
          transition: activationPlan.transition,
          operations: activationPlan.operations,
          filesystem: fsResult,
          state: activationPlan.next_state,
        });
        return EXIT_CODES.OK;
      }

      if (state.phase === "canary_active") {
        const hasExplicitProbeInput = Boolean(
          values["probes-file"] ||
          values["healthz-url"] ||
          values["readyz-url"] ||
          values["daemon-status-file"] ||
          values["daemon-status-url"] ||
          values["simulate-probe-failure"],
        );
        const probeResult =
          hasExplicitProbeInput || !state.last_probe_result
            ? evaluateHealthProbes(
                await resolveProbes(values, dryRun),
                policyOverrides,
              )
            : state.last_probe_result;

        const plan = planCanaryTransition(state, null, probeResult, {
          now,
          evidencePaths,
        });
        if (!plan.ok) {
          emitJson({
            ok: false,
            dry_run: dryRun,
            state_persisted: false,
            transition: plan.transition,
            reason: plan.reason,
            probe_result: probeResult,
            state: plan.next_state,
          });
          return EXIT_CODES.REJECTED;
        }

        let fsResult = { executed: false, backup_restored: false };
        if (plan.next_state.phase === "rolled_back") {
          fsResult = await applyRollbackFilesystem({
            installPath: plan.next_state.current_install_path,
            backupPath: plan.next_state.last_known_good?.backup_path,
            dryRun,
          });
          if (plan.rollback_finding && values["finding-out"]) {
            await writeJsonAtomic(values["finding-out"], plan.rollback_finding);
          }
        }

        let statePersisted = false;
        if (!dryRun) {
          await saveCanaryState(stateFile, plan.next_state);
          statePersisted = true;
        }

        emitJson({
          ok: plan.next_state.phase === "promoted",
          dry_run: dryRun,
          state_persisted: statePersisted,
          transition: plan.transition,
          reason: plan.reason,
          operations: plan.operations,
          filesystem: fsResult,
          probe_result: probeResult,
          rollback_finding: plan.rollback_finding,
          state: plan.next_state,
        });
        return plan.next_state.phase === "promoted"
          ? EXIT_CODES.OK
          : EXIT_CODES.ROLLED_BACK;
      }

      emitJson({
        ok: false,
        dry_run: dryRun,
        state_persisted: false,
        reason: "invalid_phase_for_promote",
        phase: state.phase,
        state,
      });
      return EXIT_CODES.REJECTED;
    }

    if (command === "rollback") {
      const state = await loadCanaryState(stateFile, {
        current_version: values["current-version"],
        current_install_path: installPath,
      });
      const plan = planCanaryTransition(state, null, null, {
        action: "rollback",
        reason: values.reason ?? "explicit_rollback",
        now,
        evidencePaths,
      });
      if (!plan.ok) {
        emitJson({
          ok: false,
          dry_run: dryRun,
          state_persisted: false,
          reason: plan.reason,
          state: plan.next_state,
        });
        return EXIT_CODES.REJECTED;
      }

      const fsResult = await applyRollbackFilesystem({
        installPath: plan.next_state.current_install_path,
        backupPath: plan.next_state.last_known_good?.backup_path,
        dryRun,
      });

      let statePersisted = false;
      if (!dryRun) {
        await saveCanaryState(stateFile, plan.next_state);
        statePersisted = true;
      }

      if (plan.rollback_finding && values["finding-out"]) {
        await writeJsonAtomic(values["finding-out"], plan.rollback_finding);
      }

      emitJson({
        ok: true,
        dry_run: dryRun,
        state_persisted: statePersisted,
        transition: plan.transition,
        reason: plan.reason,
        operations: plan.operations,
        filesystem: fsResult,
        rollback_finding: plan.rollback_finding,
        state: plan.next_state,
      });
      return EXIT_CODES.OK;
    }

    // command === "run-cycle"
    if (!candidateVersion || !values.artifact || !values.sha256) {
      io.stderr(
        "run-cycle requires --candidate-version <semver>, --artifact <path>, and --sha256 <hex>\n",
      );
      return EXIT_CODES.ERROR;
    }

    const initialState = await loadCanaryState(stateFile, {
      current_version: values["current-version"],
      current_install_path: installPath,
    });

    const checksum = await verifyArtifactChecksum(
      values.artifact,
      values.sha256,
    );
    if (!checksum.ok) {
      emitJson({
        ok: false,
        dry_run: dryRun,
        state_persisted: false,
        stage: "checksum",
        reason: checksum.error ?? "checksum_mismatch",
        checksum,
        state: initialState,
      });
      return EXIT_CODES.REJECTED;
    }

    const lkgVersion =
      initialState.last_known_good?.version ?? initialState.current_version;
    const backupPath = lkgVersion
      ? path.join(backupDir, sanitizePathSegment(lkgVersion))
      : null;

    const stagePlan = planCanaryTransition(
      initialState,
      {
        version: candidateVersion,
        artifact_path: values.artifact,
        sha256: checksum.actual_sha256,
        checksum_verified: true,
      },
      null,
      {
        now,
        backupPath,
        allowDowngrade: Boolean(values["allow-downgrade"]),
        allowRetryFailed: Boolean(values["allow-retry-failed"]),
      },
    );

    if (!stagePlan.ok) {
      emitJson({
        ok: stagePlan.no_op,
        dry_run: dryRun,
        state_persisted: false,
        stage: "stage",
        transition: stagePlan.transition,
        reason: stagePlan.reason,
        no_op: stagePlan.no_op,
        checksum,
        state: stagePlan.next_state,
      });
      return stagePlan.no_op ? EXIT_CODES.OK : EXIT_CODES.REJECTED;
    }

    const activatePlan = planCanaryTransition(
      stagePlan.next_state,
      null,
      null,
      { now, backupPath },
    );
    if (!activatePlan.ok) {
      emitJson({
        ok: false,
        dry_run: dryRun,
        state_persisted: false,
        stage: "activate",
        transition: activatePlan.transition,
        reason: activatePlan.reason,
        state: activatePlan.next_state,
      });
      return EXIT_CODES.REJECTED;
    }

    const activationFs = await applyActivationFilesystem({
      installPath: activatePlan.next_state.current_install_path,
      artifactPath: activatePlan.next_state.active_canary?.artifact_path,
      backupPath,
      dryRun,
    });

    const probes = await resolveProbes(values, dryRun);
    const probeResult = evaluateHealthProbes(probes, policyOverrides);
    const finalizePlan = planCanaryTransition(
      activatePlan.next_state,
      null,
      probeResult,
      {
        now,
        evidencePaths,
      },
    );

    let rollbackFs = { executed: false, backup_restored: false };
    if (finalizePlan.next_state.phase === "rolled_back") {
      rollbackFs = await applyRollbackFilesystem({
        installPath: finalizePlan.next_state.current_install_path,
        backupPath: finalizePlan.next_state.last_known_good?.backup_path,
        dryRun,
      });
      if (finalizePlan.rollback_finding && values["finding-out"]) {
        await writeJsonAtomic(
          values["finding-out"],
          finalizePlan.rollback_finding,
        );
      }
    }

    let statePersisted = false;
    if (!dryRun) {
      await saveCanaryState(stateFile, finalizePlan.next_state);
      statePersisted = true;
    }

    const promoted = finalizePlan.next_state.phase === "promoted";
    emitJson({
      ok: promoted,
      dry_run: dryRun,
      state_persisted: statePersisted,
      outcome: finalizePlan.next_state.phase,
      transitions: [
        stagePlan.transition,
        activatePlan.transition,
        finalizePlan.transition,
      ],
      operations: [
        ...stagePlan.operations,
        ...activatePlan.operations,
        ...finalizePlan.operations,
      ],
      checksum,
      probe_result: probeResult,
      filesystem: {
        activation: activationFs,
        rollback: rollbackFs,
      },
      rollback_finding: finalizePlan.rollback_finding,
      state: finalizePlan.next_state,
    });

    return promoted ? EXIT_CODES.OK : EXIT_CODES.ROLLED_BACK;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_CODES.ERROR;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = await runCli(process.argv.slice(2));
}
