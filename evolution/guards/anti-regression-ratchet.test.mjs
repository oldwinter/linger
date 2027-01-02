import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkAgentApiSecretIsolation,
  checkAvatarValidationParity,
  checkDaemonBinPsSites,
  checkDaemonDarwinMallocGuard,
  checkDaemonPollingSpawns,
  checkDaemonSpawnAllowlistCeiling,
  checkRuntimeStatusEventDbParity,
  loadRatchetBaseline,
  runAllAntiRegressionRatchets,
  stripGoCommentsPreserveLines,
} from "./anti-regression-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(GUARD_DIR, "anti-regression-ratchet.mjs");

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-guards-test-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("evolution/guards live repository anti-regression ratchets", () => {
  const baseline = loadRatchetBaseline();

  test("daemon polling subprocess spawns stay within monotonic ceiling (#922)", () => {
    const res = checkDaemonPollingSpawns(REPO_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("daemon bare /bin/ps sites stay within monotonic ceiling (#782)", () => {
    const res = checkDaemonBinPsSites(REPO_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("daemon frozenSpawnAllowlist stays within monotonic ceiling (#951)", () => {
    const res = checkDaemonSpawnAllowlistCeiling(REPO_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(
      typeof res.measured === "number" && res.measured > 0,
      "expected parsed frozenSpawnAllowlist entry count",
    );
  });

  test("TeamHub Agent API enforces zero-plaintext secret isolation (#931)", () => {
    const res = checkAgentApiSecretIsolation(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(
      res.measured.handlersScanned >= 100,
      `expected >= 100 registered Agent API handlers, got ${res.measured.handlersScanned}`,
    );
    assert.ok(
      res.measured.safeRedactedFields >= 3,
      `expected >= 3 UI-only redacted webhook fields, got ${res.measured.safeRedactedFields}`,
    );
  });

  test("TeamHub Human and Agent avatar uploads enforce decode/re-encode parity (#928)", () => {
    const res = checkAvatarValidationParity(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("TeamHub runtime presentation event types stay aligned with PostgreSQL CHECK constraints (#943)", () => {
    const res = checkRuntimeStatusEventDbParity(REPO_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(
      res.measured.appEventTypes.includes("usage.updated"),
      "expected usage.updated to be discovered from normalizeOfferedPresentationEvent",
    );
    assert.ok(
      res.measured.constraints.agent_runtime_status_events_metadata_check,
      "expected metadata_check constraint metadata",
    );
    assert.ok(
      res.measured.constraints.agent_runtime_status_events_type_check,
      "expected type_check constraint metadata",
    );
  });

  test("darwin resident daemon preserves MallocStackLogging startup guard (#922 / #976)", () => {
    const res = checkDaemonDarwinMallocGuard(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("CLI runs end-to-end with --json and exits 0 on current tree", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 73);
    assert.ok(
      parsed.checks.some((check) => check.id === "tear-model-inventory"),
      "expected tear-model-inventory in CLI output",
    );
    assert.ok(
      parsed.checks.some(
        (check) => check.id === "wave6-post1846-dsh-hub-clitools-ratchet",
      ),
      "expected Guard 70 (wave6-post1846-dsh-hub-clitools-ratchet) in CLI output",
    );
    assert.ok(
      parsed.checks.some(
        (check) => check.id === "wave6-web-voice-logout-glossary-ratchet",
      ),
      "expected Guard 71 (wave6-web-voice-logout-glossary-ratchet) in CLI output",
    );
    assert.ok(
      parsed.checks.some(
        (check) => check.id === "wave6-git-rce-skills-confinement-ratchet",
      ),
      "expected Guard 72 (wave6-git-rce-skills-confinement-ratchet) in CLI output",
    );
    assert.ok(
      parsed.checks.some(
        (check) => check.id === "wave7-strict-airlock-offload-ssrf-ratchet",
      ),
      "expected Guard 73 (wave7-strict-airlock-offload-ssrf-ratchet) in CLI output",
    );
    assert.deepEqual(parsed.violations, []);
    assert.deepEqual(parsed.ratchetDownCandidates, []);
    assert.deepEqual(parsed.ratchetUpCandidates, []);
  });
});

describe("evolution/guards synthetic regression-catch proofs", () => {
  test("stripGoCommentsPreserveLines strips comments without mangling string literals or line numbers", () => {
    const sample = [
      'package p // exec.Command("/bin/ps") in comment',
      '/* block comment with "/bin/ps"',
      "   still in comment */",
      'const bin = "/bin/ps" // trailing comment',
    ].join("\n");
    const stripped = stripGoCommentsPreserveLines(sample);
    const lines = stripped.split("\n");
    assert.equal(lines.length, 4);
    assert.equal(lines[0].includes("/bin/ps"), false);
    assert.equal(lines[1].includes("/bin/ps"), false);
    assert.equal(lines[3].includes('"/bin/ps"'), true);
    assert.equal(lines[3].includes("trailing"), false);
  });

  test("catches new polling subprocess growth (#922) and permits shrinking debt cleanly", () => {
    const baseline = {
      daemon_polling_directories: [
        "apps/computer/local-daemon/internal/telemetry",
      ],
      daemon_polling_spawns: {
        "apps/computer/local-daemon/internal/telemetry/host_darwin.go": {
          execCommand: 0,
          runCommandBounded: 2,
        },
      },
    };

    // Regression: growing runCommandBounded from 2 to 3 + new file spawning exec.Command
    withTempRepo(
      {
        "apps/computer/local-daemon/internal/telemetry/host_darwin.go": `package telemetry
func sample() {
  runCommandBounded(ctx, t, "/usr/sbin/sysctl", "a")
  runCommandBounded(ctx, t, "/usr/sbin/sysctl", "b")
  runCommandBounded(ctx, t, "/usr/sbin/sysctl", "c")
}
`,
        "apps/computer/local-daemon/internal/telemetry/new_probe.go": `package telemetry
import "os/exec"
func extra() { _ = exec.Command("uptime") }
`,
      },
      (dir) => {
        const res = checkDaemonPollingSpawns(dir, baseline);
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 2);
        assert.match(res.violations[0], /host_darwin\.go.*3 exceeds.*2/);
        assert.match(res.violations[1], /new_probe\.go.*1 exceeds.*0/);
      },
    );

    // Remediation: PR #976 shrinks runCommandBounded from 2 -> 1 (must PASS and flag ratchet-down candidate)
    withTempRepo(
      {
        "apps/computer/local-daemon/internal/telemetry/host_darwin.go": `package telemetry
// runCommandBounded(ctx, t, "commented-out")
func sample() {
  runCommandBounded(ctx, t, "/usr/bin/sw_vers", "-productVersion")
}
`,
      },
      (dir) => {
        const res = checkDaemonPollingSpawns(dir, baseline);
        assert.equal(res.ok, true);
        assert.equal(res.ratchetDownCandidates.length, 1);
        assert.equal(res.ratchetDownCandidates[0].actual.runCommandBounded, 1);
      },
    );
  });

  test("catches new bare /bin/ps invocation (#782) while ignoring comments and tests", () => {
    const baseline = {
      daemon_bin_ps_sites: {
        "apps/computer/local-daemon/internal/linger/control/process_table_unix.go": 1,
      },
    };

    withTempRepo(
      {
        "apps/computer/local-daemon/internal/linger/control/instance_identity_darwin.go": `package control
func bad() { _ = exec.Command("/bin/ps", "-o", "lstart=") }
`,
        "apps/computer/local-daemon/internal/linger/control/instance_identity_darwin_test.go": `package control
func testOnly() { _ = exec.Command("/bin/ps", "-o", "lstart=") }
`,
      },
      (dir) => {
        const res = checkDaemonBinPsSites(dir, baseline);
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 1);
        assert.match(res.violations[0], /instance_identity_darwin\.go/);
      },
    );
  });

  test("catches frozenSpawnAllowlist growth (#951) and allows shrinking", () => {
    const file =
      "apps/computer/local-daemon/internal/process/spawn_layout_test.go";
    const mkSrc = (entries) => `package process
var frozenSpawnAllowlist = map[string]spawnAllowEntry{
${entries.map((k) => `\t"${k}": {count: 1, reason: "test"},`).join("\n")}
}
`;

    withTempRepo({ [file]: mkSrc(["a.go#A", "b.go#B", "c.go#C"]) }, (dir) => {
      const failRes = checkDaemonSpawnAllowlistCeiling(dir, {
        daemon_spawn_allowlist_max_entries: 2,
      });
      assert.equal(failRes.ok, false);
      assert.match(
        failRes.violations[0],
        /3 entries, exceeding ratchet ceiling 2/,
      );
    });

    withTempRepo({ [file]: mkSrc(["a.go#A"]) }, (dir) => {
      const passRes = checkDaemonSpawnAllowlistCeiling(dir, {
        daemon_spawn_allowlist_max_entries: 2,
      });
      assert.equal(passRes.ok, true);
      assert.equal(passRes.ratchetDownCandidates.length, 1);
    });
  });

  test("catches Agent API plaintext secret and raw ingest_path leaks (#931)", () => {
    const routes = `package app
func (a *App) agentAPIRoutes() []contractRoute {
  return []contractRoute{
    route(http.MethodPost, "/api/agent/v1/webhooks", nil, a.createAgentWebhook),
    route(http.MethodPost, "/api/agent/v1/tokens", nil, a.issueAgentToken),
  }
}
`;
    const leakyHandlers = `package app
func (a *App) createAgentWebhook(c *gin.Context) {
  c.JSON(201, Resp{
    Secret: created.Secret,
  })
}
func (a *App) agentWebhookEndpointModel(ep Endpoint) Model {
  return Model{
    IngestPath: "/hooks/v1/" + ep.ID,
  }
}
func (a *App) issueAgentToken(c *gin.Context) {
  c.JSON(200, TokenResp{
    AccessToken: rawToken,
  })
}
func (a *App) createPublicWebhook(c *gin.Context) {
  // Human UI route is permitted to show one-time secret
  c.JSON(201, Resp{
    Secret: created.Secret,
  })
}
`;
    withTempRepo(
      {
        "apps/teamhub/internal/app/routes_agent_api.go": routes,
        "apps/teamhub/internal/app/handlers_webhooks.go": leakyHandlers,
      },
      (dir) => {
        const res = checkAgentApiSecretIsolation(dir);
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 3);
        assert.match(
          res.violations[0],
          /createAgentWebhook.*Secret: created\.Secret/,
        );
        assert.match(
          res.violations[1],
          /agentWebhookEndpointModel.*IngestPath:/,
        );
        assert.match(
          res.violations[2],
          /issueAgentToken.*AccessToken: rawToken/,
        );
      },
    );
  });

  test("catches avatar regex-only validation and WebP raw passthrough regressions (#928)", () => {
    withTempRepo(
      {
        "apps/teamhub/internal/agentregistry/agent_avatar.go": `package agentregistry
func ValidAgentAvatarImage(value string) bool {
  return regexOnly.MatchString(value)
}
func (s *Service) UpdateTenantAgentAvatarTx() error {
  return nil
}
`,
        "apps/teamhub/internal/agentregistry/agent_avatar_image.go": `package agentregistry
func NormalizeUploadedAgentAvatarImage(value string) (string, string, error) {
  if expectedFormat == "webp" {
    return value, "", nil
  }
  isSafePNGContainer(raw)
  isSafeJPEGContainer(raw)
  decodeAvatarImageConfig(raw, expectedFormat)
  return "", "", nil
}
`,
      },
      (dir) => {
        const res = checkAvatarValidationParity(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("ValidAgentAvatarImage")),
          "must catch regex-only ValidAgentAvatarImage",
        );
        assert.ok(
          res.violations.some((v) => v.includes("UpdateTenantAgentAvatarTx")),
          "must catch unnormalized Human upload path",
        );
        assert.ok(
          res.violations.some((v) => v.includes("isSafeStaticWebPContainer")),
          "must catch missing WebP container validation",
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("early-return raw input value"),
          ),
          "must catch WebP raw passthrough before pixel decode",
        );
      },
    );
  });

  test("catches Go/SQL CHECK drift on both metadata_check and type_check (#943) and permits remediation migrations", () => {
    const statusGo = `package agentruntimestate
func normalizeOfferedPresentationEvent(raw []byte) error {
  switch kind {
  case "status.changed":
    return nil
  case "usage.updated":
    return nil
  case "metric.emitted":
    return nil
  }
  return nil
}
`;
    const baseMigration = `-- +goose Up
CREATE TABLE public.agent_runtime_status_events (
  CONSTRAINT agent_runtime_status_events_metadata_check CHECK ((event_type = ANY (ARRAY['status.changed'::text]))),
  CONSTRAINT agent_runtime_status_events_type_check CHECK ((event_type = ANY (ARRAY['status.changed'::text])))
);
`;
    const baseline = {
      runtime_status_event_db_check_legacy_gaps: {
        agent_runtime_status_events_metadata_check: ["usage.updated"],
        agent_runtime_status_events_type_check: ["usage.updated"],
      },
    };

    // New event_type missing from both CHECK constraints -> MUST FAIL on both
    withTempRepo(
      {
        "apps/teamhub/internal/agentruntimestate/status.go": statusGo,
        "apps/teamhub/migrations/00852_baseline.sql": baseMigration,
      },
      (dir) => {
        const res = checkRuntimeStatusEventDbParity(dir, baseline);
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 2);
        assert.match(
          res.violations[0],
          /agent_runtime_status_events_metadata_check.*metric\.emitted/,
        );
        assert.match(
          res.violations[1],
          /agent_runtime_status_events_type_check.*metric\.emitted/,
        );
      },
    );

    // Partial migration updating only metadata_check (forgetting type_check) -> MUST STILL FAIL
    const partialMigration = `-- +goose Up
ALTER TABLE public.agent_runtime_status_events
  DROP CONSTRAINT agent_runtime_status_events_metadata_check,
  ADD CONSTRAINT agent_runtime_status_events_metadata_check CHECK ((event_type = ANY (ARRAY['status.changed'::text, 'usage.updated'::text, 'metric.emitted'::text])));
-- +goose Down
SELECT 1;
`;
    withTempRepo(
      {
        "apps/teamhub/internal/agentruntimestate/status.go": statusGo,
        "apps/teamhub/migrations/00852_baseline.sql": baseMigration,
        "apps/teamhub/migrations/00978_partial.sql": partialMigration,
      },
      (dir) => {
        const res = checkRuntimeStatusEventDbParity(dir, baseline);
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 1);
        assert.match(
          res.violations[0],
          /agent_runtime_status_events_type_check.*metric\.emitted/,
        );
      },
    );

    // Complete migration updating both constraints (with -- +goose Down reverting them) -> MUST PASS + emit ratchet-down candidates
    const fullMigration = `-- +goose Up
ALTER TABLE public.agent_runtime_status_events
  DROP CONSTRAINT agent_runtime_status_events_metadata_check,
  ADD CONSTRAINT agent_runtime_status_events_metadata_check CHECK ((event_type = ANY (ARRAY['status.changed'::text, 'usage.updated'::text, 'metric.emitted'::text]))),
  DROP CONSTRAINT agent_runtime_status_events_type_check,
  ADD CONSTRAINT agent_runtime_status_events_type_check CHECK ((event_type = ANY (ARRAY['status.changed'::text, 'usage.updated'::text, 'metric.emitted'::text])));
-- +goose Down
ALTER TABLE public.agent_runtime_status_events
  DROP CONSTRAINT agent_runtime_status_events_metadata_check,
  ADD CONSTRAINT agent_runtime_status_events_metadata_check CHECK ((event_type = ANY (ARRAY['status.changed'::text]))),
  DROP CONSTRAINT agent_runtime_status_events_type_check,
  ADD CONSTRAINT agent_runtime_status_events_type_check CHECK ((event_type = ANY (ARRAY['status.changed'::text])));
`;
    withTempRepo(
      {
        "apps/teamhub/internal/agentruntimestate/status.go": statusGo,
        "apps/teamhub/migrations/00852_baseline.sql": baseMigration,
        "apps/teamhub/migrations/00978_full.sql": fullMigration,
      },
      (dir) => {
        const res = checkRuntimeStatusEventDbParity(dir, baseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.equal(res.ratchetDownCandidates.length, 2);
      },
    );
  });

  test("catches removal of darwin MallocStackLogging startup guard (#922)", () => {
    withTempRepo(
      {
        "apps/computer/local-daemon/cmd/linger-computer-daemon/close_inherited_fds.go": `package main
func closeInheritedFDs() {
  localprocess.CloseInheritedHandles()
}
`,
        "apps/computer/local-daemon/cmd/linger-computer-daemon/malloc_guard_darwin.go": `package main
// emptied guard
`,
      },
      (dir) => {
        const res = checkDaemonDarwinMallocGuard(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) =>
            v.includes("ensureDarwinMallocStackLoggingGuard"),
          ),
        );
        assert.ok(res.violations.some((v) => v.includes("MallocStackLogging")));
      },
    );
  });

  test("runAllAntiRegressionRatchets aggregates all 73 checks, propagates ratchetUpCandidates, and matches README 1:1", () => {
    const summary = runAllAntiRegressionRatchets(REPO_ROOT);
    assert.equal(summary.ok, true, summary.violations.join("\n"));
    assert.equal(summary.checks.length, 73);
    assert.equal(
      summary.ratchetDownCandidates.every((entry) => entry !== undefined),
      true,
      "ratchetDownCandidates must not contain undefined placeholders",
    );
    assert.ok(Array.isArray(summary.ratchetUpCandidates));

    const tearInventoryCheck = summary.checks.find(
      (check) => check.id === "tear-model-inventory",
    );
    assert.ok(tearInventoryCheck, "tear-model-inventory must be registered");
    assert.equal(tearInventoryCheck.ok, true);
    assert.ok(tearInventoryCheck.measured.count >= 19);

    // Lowering tear_model_min_count below the live discovered count surfaces ratchetUpCandidates cleanly.
    const liveBaseline = loadRatchetBaseline();
    const loweredSummary = runAllAntiRegressionRatchets(REPO_ROOT, {
      ...liveBaseline,
      tear_model_min_count: tearInventoryCheck.measured.count - 1,
    });
    assert.equal(loweredSummary.ok, true, loweredSummary.violations.join("\n"));
    assert.equal(loweredSummary.ratchetUpCandidates.length, 1);
    assert.deepEqual(loweredSummary.ratchetUpCandidates[0], {
      guard: "tear-model-inventory",
      baseline: tearInventoryCheck.measured.count - 1,
      actual: tearInventoryCheck.measured.count,
    });

    // Verify evolution/guards/README.md Active Guards table aligns 1:1 with all 73 registered guards.
    const readmeText = fs.readFileSync(
      path.join(GUARD_DIR, "README.md"),
      "utf8",
    );
    const documentedIds = [
      ...readmeText.matchAll(/^\|\s*`([^`]+)`\s*\|/gm),
    ].map((match) => match[1]);
    const registeredIds = summary.checks.map((check) => check.id);

    assert.equal(
      new Set(documentedIds).size,
      documentedIds.length,
      "evolution/guards/README.md must not list duplicate guard IDs",
    );
    assert.equal(
      new Set(registeredIds).size,
      registeredIds.length,
      "runAllAntiRegressionRatchets must not register duplicate guard IDs",
    );

    const missingFromReadme = registeredIds.filter(
      (id) => !documentedIds.includes(id),
    );
    const extraInReadme = documentedIds.filter(
      (id) => !registeredIds.includes(id),
    );
    assert.deepEqual(
      missingFromReadme,
      [],
      `Guards missing from evolution/guards/README.md: ${missingFromReadme.join(", ")}`,
    );
    assert.deepEqual(
      extraInReadme,
      [],
      `Stale/unregistered guards listed in evolution/guards/README.md: ${extraInReadme.join(", ")}`,
    );
  });
});
