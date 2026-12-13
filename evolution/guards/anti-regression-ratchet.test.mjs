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
  checkDaemonPollingSpawns,
  checkDaemonSpawnAllowlistCeiling,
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

  test("CLI runs end-to-end with --json and exits 0 on current tree", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 5);
    assert.deepEqual(parsed.violations, []);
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

  test("runAllAntiRegressionRatchets aggregates checks cleanly on live repo", () => {
    const summary = runAllAntiRegressionRatchets(REPO_ROOT);
    assert.equal(summary.ok, true, summary.violations.join("\n"));
    assert.equal(summary.checks.length, 5);
  });
});
