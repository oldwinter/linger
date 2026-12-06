import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  computeFindingId,
  validateFinding,
} from "../intake/finding-schema.mjs";
import {
  DEFAULT_HEALTH_POLICY,
  EXIT_CODES,
  buildRollbackFinding,
  collectLiveHealthProbes,
  compareSemver,
  computeFileSha256,
  createInitialCanaryState,
  evaluateHealthProbes,
  isStrictUpgrade,
  loadCanaryState,
  parseSemver,
  planCanaryTransition,
  runCli,
  verifyArtifactChecksum,
} from "./self-upgrade.mjs";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(
  new URL("./self-upgrade.mjs", import.meta.url),
);

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lingerx-canary-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function captureCli(argv) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

function healthyProbesFixture() {
  return {
    healthz: {
      ok: true,
      status: 200,
      latency_ms: 18,
      url: "http://127.0.0.1:8080/healthz",
    },
    readyz: {
      ok: true,
      status: 200,
      latency_ms: 24,
      url: "http://127.0.0.1:4319/readyz",
    },
    daemon: {
      gateway_state: "connected",
      state: "running",
      pid: 4242,
    },
    crash_count: 0,
    startup_latency_ms: 1850,
  };
}

test("compareSemver enforces strict SemVer 2.0.0 and canary prerelease ordering", () => {
  assert.equal(compareSemver("0.16.20", "0.16.21"), -1);
  assert.equal(compareSemver("0.16.21", "0.16.20"), 1);
  assert.equal(compareSemver("v0.16.21", "0.16.21"), 0);
  assert.equal(compareSemver("0.16.21+build.1", "0.16.21+build.99"), 0);

  // Numeric prerelease identifiers sort numerically, not lexicographically.
  assert.equal(compareSemver("0.16.21-canary.2", "0.16.21-canary.10"), -1);
  assert.equal(compareSemver("0.16.21-canary.10", "0.16.21-canary.2"), 1);

  // Prerelease < stable; alpha < canary < rc; numeric < alphanumeric.
  assert.equal(compareSemver("0.16.21-canary.10", "0.16.21"), -1);
  assert.equal(compareSemver("0.16.21", "0.16.21-canary.10"), 1);
  assert.equal(compareSemver("0.16.21-alpha.1", "0.16.21-canary.1"), -1);
  assert.equal(compareSemver("0.16.21-canary.1", "0.16.21-rc.1"), -1);
  assert.equal(compareSemver("0.16.21-1", "0.16.21-canary"), -1);
  assert.equal(compareSemver("0.16.21-canary", "0.16.21-canary.1"), -1);

  assert.equal(isStrictUpgrade(null, "0.16.21-canary.1"), true);
  assert.equal(isStrictUpgrade("0.16.20", "0.16.21-canary.1"), true);
  assert.equal(isStrictUpgrade("0.16.21-canary.2", "0.16.21-canary.1"), false);
  assert.equal(isStrictUpgrade("0.16.21", "0.16.21"), false);

  for (const invalid of [
    "",
    "1.2",
    "01.2.3",
    "1.2.3-01",
    "v1.2.3.4",
    "latest",
  ]) {
    assert.throws(() => parseSemver(invalid), TypeError);
  }
  assert.throws(() => parseSemver(null), TypeError);
});

test("verifyArtifactChecksum validates real SHA-256 digests and catches mismatches", async () => {
  await withTempDir(async (dir) => {
    const artifactPath = path.join(dir, "LingerX-0.16.21-canary.1.tar.gz");
    const content = Buffer.from("lingerx-canary-binary-payload-v1\n", "utf8");
    await writeFile(artifactPath, content);

    const expectedSha = createHash("sha256").update(content).digest("hex");
    const computed = await computeFileSha256(artifactPath);
    assert.equal(computed.sha256, expectedSha);
    assert.equal(computed.byte_size, content.length);

    const passed = await verifyArtifactChecksum(artifactPath, expectedSha);
    assert.equal(passed.ok, true);
    assert.equal(passed.error, null);
    assert.equal(passed.actual_sha256, expectedSha);
    assert.equal(passed.byte_size, content.length);

    const prefixedPass = await verifyArtifactChecksum(
      artifactPath,
      `sha256:${expectedSha.toUpperCase()}`,
    );
    assert.equal(prefixedPass.ok, true);

    const wrongSha = "0".repeat(64);
    const mismatch = await verifyArtifactChecksum(artifactPath, wrongSha);
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.error, "checksum_mismatch");
    assert.equal(mismatch.actual_sha256, expectedSha);

    const badFormat = await verifyArtifactChecksum(artifactPath, "not-a-hash");
    assert.equal(badFormat.ok, false);
    assert.equal(badFormat.error, "invalid_expected_sha256");

    const missing = await verifyArtifactChecksum(
      path.join(dir, "does-not-exist.dmg"),
      expectedSha,
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.error, "ENOENT");
  });
});

test("evaluateHealthProbes enforces /healthz, /readyz, gateway_state, crash_count, and startup budget", () => {
  const healthy = evaluateHealthProbes({
    ...healthyProbesFixture(),
    endpoints: [{ name: "web", ok: true, status: 200, latency_ms: 10 }],
  });
  assert.equal(healthy.ok, true);
  assert.deepEqual(healthy.failed_probes, []);
  assert.ok(healthy.passed_probes.includes("healthz"));
  assert.ok(healthy.passed_probes.includes("readyz"));
  assert.ok(healthy.passed_probes.includes("daemon_gateway"));
  assert.ok(healthy.passed_probes.includes("crash_count"));
  assert.ok(healthy.passed_probes.includes("startup_latency_ms"));
  assert.ok(healthy.passed_probes.includes("endpoint:web"));

  const multiFailure = evaluateHealthProbes(
    {
      healthz: { ok: false, status: 503, url: "http://127.0.0.1:8080/healthz" },
      readyz: { ok: true, status: 500, url: "http://127.0.0.1:4319/readyz" },
      daemon: { gateway_state: "disconnected" },
      crash_count: 2,
      startup_latency_ms: DEFAULT_HEALTH_POLICY.max_startup_latency_ms + 2500,
    },
    { max_startup_latency_ms: 5000 },
  );

  assert.equal(multiFailure.ok, false);
  const failedNames = multiFailure.failed_probes.map((entry) => entry.probe);
  assert.deepEqual(failedNames, [
    "healthz",
    "readyz",
    "daemon_gateway",
    "crash_count",
    "startup_latency_ms",
  ]);

  const missingPayload = evaluateHealthProbes(null);
  assert.equal(missingPayload.ok, false);
  assert.equal(missingPayload.failed_probes[0].probe, "probes_payload");
});

test("planCanaryTransition runs deterministic stage -> activate -> promote and preserves last_known_good", () => {
  const initial = createInitialCanaryState({
    current_version: "0.16.20",
    current_install_path: "/tmp/lingerx-install",
    backup_path: "/tmp/lingerx-backups/0.16.20",
    updated_at: "2026-12-05T00:00:00.000Z",
  });
  const snapshot = structuredClone(initial);

  const candidate = {
    version: "0.16.21-canary.1",
    artifact_path: "/tmp/LingerX-0.16.21-canary.1.tar.gz",
    sha256: "a".repeat(64),
    checksum_verified: true,
  };

  // Downgrade blocked before staging.
  const downgrade = planCanaryTransition(
    initial,
    { ...candidate, version: "0.16.19" },
    null,
    { now: "2026-12-05T01:00:00.000Z" },
  );
  assert.equal(downgrade.ok, false);
  assert.equal(downgrade.reason, "downgrade_blocked");

  // Unverified checksum blocked.
  const unverified = planCanaryTransition(
    initial,
    { ...candidate, checksum_verified: false },
    null,
    { now: "2026-12-05T01:00:00.000Z" },
  );
  assert.equal(unverified.ok, false);
  assert.equal(unverified.reason, "checksum_not_verified");

  // 1. idle -> staged
  const staged = planCanaryTransition(initial, candidate, null, {
    now: "2026-12-05T01:00:00.000Z",
  });
  assert.equal(staged.ok, true);
  assert.equal(staged.transition, "idle->staged");
  assert.equal(staged.next_state.phase, "staged");
  assert.equal(staged.next_state.last_known_good.version, "0.16.20");
  // Input state must not be mutated.
  assert.deepEqual(initial, snapshot);

  // Cannot jump directly to verify while still staged.
  const skipActivate = planCanaryTransition(
    staged.next_state,
    null,
    evaluateHealthProbes(healthyProbesFixture()),
    { now: "2026-12-05T01:01:00.000Z" },
  );
  assert.equal(skipActivate.ok, false);
  assert.equal(
    skipActivate.reason,
    "invalid_transition_must_activate_before_verify",
  );

  // 2. staged -> canary_active
  const active = planCanaryTransition(staged.next_state, candidate, null, {
    now: "2026-12-05T01:02:00.000Z",
    backupPath: "/tmp/lingerx-backups/0.16.20",
  });
  assert.equal(active.ok, true);
  assert.equal(active.transition, "staged->canary_active");
  assert.equal(active.next_state.phase, "canary_active");
  assert.equal(active.next_state.current_version, "0.16.21-canary.1");
  assert.equal(active.next_state.last_known_good.version, "0.16.20");

  // 3. canary_active -> promoted
  const promoted = planCanaryTransition(
    active.next_state,
    null,
    evaluateHealthProbes(healthyProbesFixture()),
    { now: "2026-12-05T01:05:00.000Z" },
  );
  assert.equal(promoted.ok, true);
  assert.equal(promoted.transition, "canary_active->promoted");
  assert.equal(promoted.next_state.phase, "promoted");
  assert.equal(promoted.next_state.current_version, "0.16.21-canary.1");
  assert.equal(promoted.next_state.last_known_good.version, "0.16.21-canary.1");
  assert.equal(promoted.rollback_finding, null);
});

test("planCanaryTransition auto-rolls back on probe failure, guards against crash-loops, and matches intake finding schema", () => {
  const initial = createInitialCanaryState({
    current_version: "0.16.20",
    current_install_path: "/tmp/lingerx-install",
    backup_path: "/tmp/lingerx-backups/0.16.20",
  });
  const candidate = {
    version: "0.16.21-canary.1",
    artifact_path: "/tmp/LingerX-0.16.21-canary.1.tar.gz",
    sha256: "b".repeat(64),
    checksum_verified: true,
  };

  const staged = planCanaryTransition(initial, candidate, null, {
    now: "2026-12-05T02:00:00.000Z",
  });
  const active = planCanaryTransition(staged.next_state, null, null, {
    now: "2026-12-05T02:01:00.000Z",
  });

  const failingProbe = evaluateHealthProbes({
    ...healthyProbesFixture(),
    daemon: { gateway_state: "disconnected" },
    crash_count: 1,
  });
  const rolledBack = planCanaryTransition(
    active.next_state,
    null,
    failingProbe,
    {
      now: "2026-12-05T02:02:00.000Z",
      evidencePaths: ["/tmp/canary-state.json"],
    },
  );

  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.transition, "canary_active->rolled_back");
  assert.equal(rolledBack.next_state.phase, "rolled_back");
  assert.equal(rolledBack.next_state.current_version, "0.16.20");
  assert.equal(rolledBack.next_state.last_known_good.version, "0.16.20");
  assert.equal(
    rolledBack.next_state.last_known_good.backup_path,
    "/tmp/lingerx-backups/0.16.20",
  );
  assert.deepEqual(rolledBack.next_state.failed_versions, ["0.16.21-canary.1"]);

  // Verify the emitted P0 finding strictly matches evolution/intake/finding-schema.mjs.
  const finding = rolledBack.rollback_finding;
  assert.ok(finding);
  assert.equal(finding.schema_version, 1);
  assert.equal(finding.source, "canary-rollback");
  assert.equal(finding.severity, "p0");
  assert.equal(finding.autonomy_tier, "green");
  assert.equal(finding.owner_role, "evolver");
  assert.equal(finding.upstream_touch_risk, "low");
  assert.equal(finding.created_at, "2026-12-05T02:02:00.000Z");
  assert.equal(finding.id, computeFindingId(finding));

  const validation = validateFinding(finding);
  assert.equal(validation.valid, true, validation.errors.join("; "));
  assert.equal(validation.normalized.id, finding.id);
  assert.equal(validation.normalized.autonomy_tier, "green");

  // Re-staging the exact rolled-back version is blocked to prevent crash-loops.
  const retryBlocked = planCanaryTransition(
    rolledBack.next_state,
    candidate,
    null,
    { now: "2026-12-05T03:00:00.000Z" },
  );
  assert.equal(retryBlocked.ok, false);
  assert.equal(retryBlocked.reason, "version_previously_rolled_back");

  // A newer patched canary build can proceed cleanly.
  const patchedCanary = planCanaryTransition(
    rolledBack.next_state,
    { ...candidate, version: "0.16.21-canary.2" },
    null,
    { now: "2026-12-05T03:05:00.000Z" },
  );
  assert.equal(patchedCanary.ok, true);
  assert.equal(patchedCanary.transition, "rolled_back->staged");
});

test("buildRollbackFinding produces deterministic IDs regardless of failed probe order", () => {
  const f1 = buildRollbackFinding({
    fromVersion: "0.16.21-canary.3",
    toVersion: "0.16.20",
    failedProbes: [
      {
        probe: "readyz",
        reason: "http_status_out_of_range",
        expected: "200",
        actual: "503",
      },
      {
        probe: "daemon_gateway",
        reason: "gateway_not_connected",
        expected: "connected",
        actual: "disconnected",
      },
    ],
    measuredAt: "2026-12-05T04:00:00.000Z",
    evidencePaths: ["/tmp/state.json", "/tmp/state.json"],
  });
  const f2 = buildRollbackFinding({
    fromVersion: "0.16.21-canary.3",
    toVersion: "0.16.20",
    failedProbes: ["daemon_gateway", "readyz"],
    measuredAt: "2026-12-05T05:00:00.000Z",
  });

  assert.equal(f1.id, f2.id);
  assert.deepEqual(f1.evidence_paths, ["/tmp/state.json"]);
  assert.equal(validateFinding(f1).valid, true);
  assert.equal(validateFinding(f2).valid, true);
});

test("CLI persists state across stage -> promote -> verify -> rollback and restores backup files", async () => {
  await withTempDir(async (dir) => {
    const stateFile = path.join(dir, "canary-state.json");
    const installPath = path.join(dir, "LingerX.app");
    const backupDir = path.join(dir, "backups");
    const artifactPath = path.join(dir, "candidate-v2.bin");
    const probesFile = path.join(dir, "probes-fail.json");
    const findingOut = path.join(dir, "rollback-finding.json");

    await writeFile(installPath, "LingerX v0.16.20 original binary", "utf8");
    await writeFile(
      artifactPath,
      "LingerX v0.16.21-canary.1 broken binary",
      "utf8",
    );
    const { sha256 } = await computeFileSha256(artifactPath);
    await writeFile(
      probesFile,
      JSON.stringify({
        ...healthyProbesFixture(),
        readyz: { ok: false, status: 503 },
      }),
      "utf8",
    );

    // 1. check
    const checkRes = await captureCli([
      "check",
      "--state-file",
      stateFile,
      "--current-version",
      "0.16.20",
      "--candidate-version",
      "0.16.21-canary.1",
      "--artifact",
      artifactPath,
      "--sha256",
      sha256,
    ]);
    assert.equal(checkRes.code, EXIT_CODES.OK);
    assert.equal(JSON.parse(checkRes.stdout).eligible, true);

    // 2. stage
    const stageRes = await captureCli([
      "stage",
      "--state-file",
      stateFile,
      "--install-path",
      installPath,
      "--backup-dir",
      backupDir,
      "--current-version",
      "0.16.20",
      "--candidate-version",
      "0.16.21-canary.1",
      "--artifact",
      artifactPath,
      "--sha256",
      sha256,
      "--now",
      "2026-12-05T06:00:00.000Z",
    ]);
    assert.equal(stageRes.code, EXIT_CODES.OK);
    const stagedState = await loadCanaryState(stateFile);
    assert.equal(stagedState.phase, "staged");
    assert.equal(stagedState.last_known_good.version, "0.16.20");

    // 3. promote (staged -> canary_active, backs up original install and swaps in candidate)
    const activateRes = await captureCli([
      "promote",
      "--state-file",
      stateFile,
      "--install-path",
      installPath,
      "--backup-dir",
      backupDir,
      "--now",
      "2026-12-05T06:01:00.000Z",
    ]);
    assert.equal(activateRes.code, EXIT_CODES.OK);
    assert.equal(
      await readFile(installPath, "utf8"),
      "LingerX v0.16.21-canary.1 broken binary",
    );
    const activeState = await loadCanaryState(stateFile);
    assert.equal(activeState.phase, "canary_active");
    assert.ok(existsSync(activeState.last_known_good.backup_path));

    // 4. verify with failing probes records probe result and exits non-zero.
    const verifyRes = await captureCli([
      "verify",
      "--state-file",
      stateFile,
      "--probes-file",
      probesFile,
      "--now",
      "2026-12-05T06:02:00.000Z",
    ]);
    assert.equal(verifyRes.code, EXIT_CODES.ERROR);
    assert.equal(JSON.parse(verifyRes.stdout).ok, false);

    // 5. promote on failing probes triggers auto-rollback and restores original binary.
    const rollbackRes = await captureCli([
      "promote",
      "--state-file",
      stateFile,
      "--finding-out",
      findingOut,
      "--now",
      "2026-12-05T06:03:00.000Z",
    ]);
    assert.equal(rollbackRes.code, EXIT_CODES.ROLLED_BACK);
    const rollbackBody = JSON.parse(rollbackRes.stdout);
    assert.equal(rollbackBody.state.phase, "rolled_back");
    assert.equal(rollbackBody.state.current_version, "0.16.20");
    assert.equal(rollbackBody.filesystem.backup_restored, true);
    assert.equal(
      await readFile(installPath, "utf8"),
      "LingerX v0.16.20 original binary",
    );

    const savedFinding = JSON.parse(await readFile(findingOut, "utf8"));
    assert.equal(savedFinding.source, "canary-rollback");
    assert.equal(savedFinding.severity, "p0");
    assert.equal(validateFinding(savedFinding).valid, true);
  });
});

test("CLI run-cycle --dry-run simulates promotion and rollback without mutating install or state files", async () => {
  await withTempDir(async (dir) => {
    const stateFile = path.join(dir, "existing-state.json");
    const untouchedInstall = path.join(dir, "UntouchedLingerX.app");
    const artifactPath = path.join(dir, "LingerX-0.16.22-canary.1.dmg");
    const findingOut = path.join(dir, "dry-run-finding.json");

    await writeFile(artifactPath, "canary-dry-run-artifact", "utf8");
    const { sha256 } = await computeFileSha256(artifactPath);

    const seedState = createInitialCanaryState({
      current_version: "0.16.21",
      current_install_path: untouchedInstall,
      updated_at: "2026-12-05T07:00:00.000Z",
    });
    const seedJson = `${JSON.stringify(seedState, null, 2)}\n`;
    await writeFile(stateFile, seedJson, "utf8");

    // 1. Subprocess dry-run promotion
    const { stdout: promoOut } = await execFileAsync(process.execPath, [
      SCRIPT_PATH,
      "run-cycle",
      "--dry-run",
      "--state-file",
      stateFile,
      "--install-path",
      untouchedInstall,
      "--candidate-version",
      "0.16.22-canary.1",
      "--artifact",
      artifactPath,
      "--sha256",
      sha256,
      "--now",
      "2026-12-05T07:10:00.000Z",
    ]);
    const promoPayload = JSON.parse(promoOut);
    assert.equal(promoPayload.ok, true);
    assert.equal(promoPayload.dry_run, true);
    assert.equal(promoPayload.state_persisted, false);
    assert.equal(promoPayload.outcome, "promoted");
    assert.deepEqual(promoPayload.transitions, [
      "idle->staged",
      "staged->canary_active",
      "canary_active->promoted",
    ]);
    assert.equal(promoPayload.filesystem.activation.executed, false);
    assert.equal(existsSync(untouchedInstall), false);
    assert.equal(await readFile(stateFile, "utf8"), seedJson);

    // 2. Subprocess dry-run auto-rollback via simulated probe failure
    let rollbackExitCode = 0;
    let rollbackOut = "";
    try {
      await execFileAsync(process.execPath, [
        SCRIPT_PATH,
        "run-cycle",
        "--dry-run",
        "--state-file",
        stateFile,
        "--install-path",
        untouchedInstall,
        "--candidate-version",
        "0.16.22-canary.1",
        "--artifact",
        artifactPath,
        "--sha256",
        sha256,
        "--simulate-probe-failure",
        "daemon_gateway",
        "--finding-out",
        findingOut,
        "--now",
        "2026-12-05T07:20:00.000Z",
      ]);
    } catch (error) {
      rollbackExitCode = error.code;
      rollbackOut = error.stdout;
    }

    assert.equal(rollbackExitCode, EXIT_CODES.ROLLED_BACK);
    const rollbackPayload = JSON.parse(rollbackOut);
    assert.equal(rollbackPayload.ok, false);
    assert.equal(rollbackPayload.dry_run, true);
    assert.equal(rollbackPayload.state_persisted, false);
    assert.equal(rollbackPayload.outcome, "rolled_back");
    assert.equal(rollbackPayload.state.current_version, "0.16.21");
    assert.equal(rollbackPayload.state.last_known_good.version, "0.16.21");
    assert.equal(rollbackPayload.rollback_finding.severity, "p0");
    assert.equal(rollbackPayload.rollback_finding.source, "canary-rollback");
    assert.equal(validateFinding(rollbackPayload.rollback_finding).valid, true);
    assert.equal(existsSync(untouchedInstall), false);
    assert.equal(await readFile(stateFile, "utf8"), seedJson);
    assert.equal(existsSync(findingOut), true);
  });
});

test("CLI explicit rollback command restores backup and emits valid P0 finding", async () => {
  await withTempDir(async (dir) => {
    const stateFile = path.join(dir, "state.json");
    const installPath = path.join(dir, "LingerX.app");
    const backupDir = path.join(dir, "backups");
    const backupPath = path.join(backupDir, "0.16.20");
    await mkdir(backupDir, { recursive: true });
    await writeFile(backupPath, "stable-0.16.20", "utf8");
    await writeFile(installPath, "canary-0.16.21", "utf8");

    const seeded = {
      ...createInitialCanaryState({
        current_version: "0.16.20",
        current_install_path: installPath,
        backup_path: backupPath,
      }),
      phase: "canary_active",
      current_version: "0.16.21-canary.1",
      active_canary: {
        version: "0.16.21-canary.1",
        artifact_path: path.join(dir, "pkg.dmg"),
        sha256: "c".repeat(64),
        backup_path: backupPath,
        activated_at: "2026-12-05T08:00:00.000Z",
      },
    };
    await writeFile(stateFile, JSON.stringify(seeded, null, 2), "utf8");

    const res = await captureCli([
      "rollback",
      "--state-file",
      stateFile,
      "--reason",
      "operator_abort",
      "--now",
      "2026-12-05T08:05:00.000Z",
    ]);
    assert.equal(res.code, EXIT_CODES.OK);
    const body = JSON.parse(res.stdout);
    assert.equal(body.state.phase, "rolled_back");
    assert.equal(body.state.current_version, "0.16.20");
    assert.equal(body.filesystem.backup_restored, true);
    assert.equal(await readFile(installPath, "utf8"), "stable-0.16.20");
    assert.equal(validateFinding(body.rollback_finding).valid, true);
  });
});

test("collectLiveHealthProbes validates real HTTP /healthz, /readyz, and daemon status file", async () => {
  await withTempDir(async (dir) => {
    const daemonStatusFile = path.join(dir, "daemon-status.json");
    await writeFile(
      daemonStatusFile,
      JSON.stringify({
        daemon: {
          state: "running",
          pid: 99,
          gateway_state: "connected",
        },
      }),
      "utf8",
    );

    const server = http.createServer((req, res) => {
      if (req.url === "/healthz" || req.url === "/readyz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const probes = await collectLiveHealthProbes({
        healthzUrl: `${baseUrl}/healthz`,
        readyzUrl: `${baseUrl}/readyz`,
        daemonStatusFile,
        crashCount: 0,
        startupLatencyMs: 250,
      });
      const evaluated = evaluateHealthProbes(probes);
      assert.equal(evaluated.ok, true);
      assert.equal(evaluated.metrics.healthz_status, 200);
      assert.equal(evaluated.metrics.readyz_status, 200);
      assert.equal(evaluated.metrics.gateway_state, "connected");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
