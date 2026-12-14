import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadRatchetBaseline } from "./anti-regression-ratchet.mjs";
import {
  checkApfsSymlinkAndWebhookRedactionBoundary,
  checkCrossPlatformIpv6SsrfParity,
  checkPermissionOutputGuardParity,
  runCrossLayerSecurityRatchets,
} from "./cross-layer-security-ratchet.mjs";

const GUARD_PATH = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(GUARD_PATH, "../..");
const RUNNER_PATH = path.join(GUARD_PATH, "cross-layer-security-ratchet.mjs");

function withFixture(files, callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-cross-layer-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const target = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf8");
    }
    return callback(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("evolution/guards live cross-layer security & parity ratchets", () => {
  const baseline = loadRatchetBaseline();

  test("cross-platform IPv6 SSRF parity passes across all 12 validators within frozen #1179/#1187 legacy gaps", () => {
    const res = checkCrossPlatformIpv6SsrfParity(WORKSPACE_ROOT, baseline);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.validatorsChecked, 12);
    for (const cleanTarget of [
      "secguard-go",
      "service-kit-ts",
      "desktop-updater",
      "mobile-go",
      "android-kt",
      "teamhub-urlpreview",
      "daemon-mcpproxy",
      "daemon-worldradio",
      "web-installer",
    ]) {
      assert.deepEqual(res.measured.perTarget[cleanTarget].missing, []);
    }
  });

  test("TS <-> Go TeamHub CLI -o/--output permission guard parity passes on live repo (#1150 / #1174)", () => {
    const res = checkPermissionOutputGuardParity(WORKSPACE_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(res.measured.tsOutputCommandCount >= 12);
    assert.equal(
      res.measured.tsOutputCommandCount,
      res.measured.goOutputCommandCount,
    );
  });

  test("APFS symlink isolation and webhook delivery redaction pass on live repo (#1152 / #1151)", () => {
    const res = checkApfsSymlinkAndWebhookRedactionBoundary(WORKSPACE_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("CLI runs end-to-end with --json and exits 0", () => {
    const text = execFileSync(process.execPath, [RUNNER_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 3);
    assert.deepEqual(parsed.violations, []);
  });
});

describe("evolution/guards cross-layer synthetic regression proofs", () => {
  test("catches IPv6 SSRF prefix, Teredo, Zone ID, and comment-only bypasses across all 12 Go/TS/Kotlin validators (#1187)", () => {
    const healthyGo = [
      "package p",
      'var ps = []string{"64:ff9b::/96", "64:ff9b:1::/48", "2001::/32", "2002::/16", "fec0::/10"}',
      'func ok(addr Addr) bool { return addr.Zone() != "" }',
    ].join("\n");
    const delegatedGo =
      "package p\nfunc ok(a Addr) bool { return netaddr.IsPublicIP(a) }";
    const healthyTsGroups = [
      "if (g0 === 0x0064 && g1 === 0xff9b) { if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true; if (g2 === 0x0001) return true; }",
      "if (g0 === 0x2001 && g1 === 0x0000) return true;",
      "if (g0 === 0x2002) return true;",
      "if ((g0 & 0xffc0) === 0xfec0) return true;",
    ].join("\n");
    const healthyTs = [
      "const a = bytes[0]===0x00 && bytes[1]===0x64 && bytes[2]===0xff && bytes[3]===0x9b && bytes[4]===0x00 && bytes[5]===0x01;",
      "const t = bytes[0]===0x20 && bytes[1]===0x01 && bytes[2]===0x00 && bytes[3]===0x00;",
      "const b = bytes[0] === 0x20 && bytes[1] === 0x02;",
      "const c = first === 0xfe && (second & 0xc0) === 0xc0;",
    ].join("\n");
    const healthyKt = [
      "val a = b[0]==0x00 && b[1]==0x64 && b[2]==0xff && b[3]==0x9b && b[4]==0x00 && b[5]==0x01",
      "val t = b[0]==0x20 && b[1]==0x01 && b[2]==0x00 && b[3]==0x00",
      "val d = b[0] == 0x20 && b[1] == 0x02",
      "val s = b[0] == 0xfe && (b[1] and 0xc0) == 0xc0",
    ].join("\n");
    const healthyByok = [
      "package app",
      'var byokBlockedPrefixes = []string{"64:ff9b::/96", "64:ff9b:1::/48", "2001::/32", "2002::/16", "fec0::/10"}',
      "func validateByokProbeBaseURL() {}",
      'func isPublicRoutableByokAddr(addr Addr) bool { return addr.Zone() != "" }',
    ].join("\n");

    const baseAllHealthy = {
      "packages/secguard-go/netaddr/netaddr.go": healthyGo,
      "packages/service-kit/src/netaddr.ts": healthyTsGroups,
      "apps/desktop/src/main/update-feed-policy.ts": healthyTs,
      "mobile/internal/config/world_radio_url_guard.go": healthyGo,
      "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/WorldRadioUrlGuard.kt":
        healthyKt,
      "apps/teamhub/internal/urlpreview/probe.go": delegatedGo,
      "apps/computer/local-daemon/internal/linger/mcpproxy/ssrf.go":
        delegatedGo,
      "apps/computer/local-daemon/internal/worldradio/ssrf.go":
        "package p\nfunc ok(a Addr) bool { return ng.IsPublicIP(a) }",
      "apps/web-installer/internal/manifest/manifest.go": delegatedGo,
      "apps/teamhub/internal/enterprise/sso/ssrf.go": delegatedGo,
      "apps/teamhub/internal/enterprise/inferencepool/ssrf.go": delegatedGo,
      "apps/teamhub/internal/app/contract_server_agent_models.go": healthyByok,
    };

    // Comments containing hex literals must NEVER satisfy TS/Kotlin checks (#1187 P2),
    // and BYOK missing Zone() check must be caught even if another function has Zone().
    const regressed = {
      ...baseAllHealthy,
      "apps/desktop/src/main/update-feed-policy.ts": [
        "// bytes[0]===0x00 && bytes[1]===0x64 && bytes[2]===0xff && bytes[3]===0x9b && bytes[4]===0x00 && bytes[5]===0x01",
        "/* bytes[0]===0x20 && bytes[1]===0x01 && bytes[2]===0x00 && bytes[3]===0x00 bytes[0] === 0x20 && bytes[1] === 0x02 first === 0xfe && (second & 0xc0) === 0xc0 */",
        "export function isRestrictedIpv6Bytes(bytes: Buffer) { return bytes[0] === 0xff; }",
      ].join("\n"),
      "apps/teamhub/internal/app/contract_server_agent_models.go": [
        "package app",
        'func unrelated(a Addr) bool { return a.Zone() != "" }',
        'var byokBlockedPrefixes = []string{"64:ff9b::/96", "64:ff9b:1::/48", "2001::/32", "2002::/16", "fec0::/10"}',
        "func validateByokProbeBaseURL() {}",
        "func isPublicRoutableByokAddr(addr Addr) bool { return true }",
      ].join("\n"),
    };

    withFixture(regressed, (dir) => {
      const legacy = {
        ipv6_ssrf_parity_legacy_gaps: [
          "web-installer:6to4",
          "web-installer:nat64_local_use",
          "web-installer:nat64_well_known",
          "web-installer:site_local",
          "web-installer:teredo",
          "web-installer:zone_id",
        ],
      };
      const res = checkCrossPlatformIpv6SsrfParity(dir, legacy);
      assert.equal(res.ok, false);
      assert.equal(
        res.violations.filter((v) => v.includes("desktop-updater")).length,
        5,
      );
      assert.ok(
        res.violations.some(
          (v) => v.includes("teamhub-byok") && v.includes('"zone_id"'),
        ),
      );
      assert.equal(res.ratchetDownCandidates.length, 1);
    });

    // All 12 aligned passes cleanly with zero-debt baseline.
    withFixture(baseAllHealthy, (dir) => {
      const res = checkCrossPlatformIpv6SsrfParity(dir, {
        ipv6_ssrf_parity_legacy_gaps: [],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  test("catches TS <-> Go output-flag drift and missing Claude/Codex/PowerShell guards (#1150)", () => {
    const drifted = {
      "apps/teamhub-cli/src/command-manifest.ts": [
        "export const explicitCommandJudgeFlags = {",
        '  "docs get": ["-o", "--output"],',
        '  "web open": ["--output"],',
        "};",
      ].join("\n"),
      "apps/computer/local-daemon/internal/permission/allowlist.go": [
        "package permission",
        "var defaultTeamHubOutputFlagCommands = map[string][]string{",
        '  "docs get": {"--output"},',
        "}",
      ].join("\n"),
      "apps/computer/local-daemon/internal/permission/claude_adapter.go":
        "package permission\nfunc ClaudeAllowRules(cmds []TeamHubCommand) []string { return nil }",
      "apps/computer/local-daemon/internal/permission/codex_rules.go":
        'package permission\nfunc CodexRules(cmds []TeamHubCommand) string { return "" }',
      "apps/computer/local-daemon/internal/permission/shell.go":
        "package permission\nfunc (p *shellPaths) teamhubStepPaths() {}",
      "apps/computer/local-daemon/internal/permission/shell_powershell.go":
        "package permission\nfunc ShellPowerShell() {}",
    };

    withFixture(drifted, (dir) => {
      const res = checkPermissionOutputGuardParity(dir);
      assert.equal(res.ok, false);
      assert.ok(
        res.violations.some((v) => v.includes('Flag mismatch for "docs get"')),
      );
      assert.ok(res.violations.some((v) => v.includes('"web open"')));
      assert.ok(res.violations.some((v) => v.includes("ClaudeAllowRules")));
      assert.ok(res.violations.some((v) => v.includes("CodexRules")));
      assert.ok(res.violations.some((v) => v.includes("teamhubStepPaths")));
      assert.ok(res.violations.some((v) => v.includes("ShellPowerShell")));
    });
  });

  test("catches APFS case-sensitivity and webhook delivery redaction regressions (#1152 / #1151)", () => {
    const regressed = {
      "apps/computer/local-daemon/internal/workspace/antigravity_home.go": [
        "package workspace",
        "func antigravityPathEqual(a, b string) bool { return a == b }",
        "func canonicalizeAntigravitySourcePath(p string) (string, error) { return p, nil }",
        "func canonicalizeDarwinRootAlias(p string) string { return p }",
      ].join("\n"),
      "apps/teamhub/internal/app/handlers_webhooks.go": [
        "package app",
        "func agentWebhookDeliveryModel() { _ = d.PayloadSummary }",
        "func (a *App) agentWebhookCheckModel() { _ = item.PickedPreview }",
      ].join("\n"),
    };

    withFixture(regressed, (dir) => {
      const res = checkApfsSymlinkAndWebhookRedactionBoundary(dir);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes("antigravityPathEqual")));
      assert.ok(
        res.violations.some((v) =>
          v.includes("canonicalizeAntigravitySourcePath"),
        ),
      );
      assert.ok(
        res.violations.some((v) => v.includes("agentWebhookDeliveryModel")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("agentWebhookCheckModel")),
      );
    });

    const hardenedWithAgentText = {
      "apps/computer/local-daemon/internal/workspace/antigravity_home.go": [
        "package workspace",
        "func antigravityPathEqual(a, b string) bool { return strings.EqualFold(a, b) }",
        "func canonicalizeAntigravitySourcePath(p string) (string, error) { return canonicalizeDarwinRootAlias(p), nil }",
        "func canonicalizeDarwinRootAlias(p string) string { _, _ = os.Readlink(p); return p }",
      ].join("\n"),
      "apps/teamhub/internal/app/handlers_webhooks.go": [
        "package app",
        'func agentWebhookDeliveryModel() { _ = webhook.RedactSensitiveTokenInMap(nil, ""); _ = webhook.RedactAgentText(webhook.RedactSubjectKey("s"), "") }',
        'func (a *App) agentWebhookCheckModel() { _ = webhook.RedactSensitiveTokenInMap(nil, ""); _ = webhook.RedactAgentText(webhook.RedactSubjectKey("s"), "") }',
      ].join("\n"),
    };
    withFixture(hardenedWithAgentText, (dir) => {
      const res = checkApfsSymlinkAndWebhookRedactionBoundary(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  test("runCrossLayerSecurityRatchets aggregates all 3 guards cleanly on live repo", () => {
    const out = runCrossLayerSecurityRatchets(
      WORKSPACE_ROOT,
      loadRatchetBaseline(),
    );
    assert.equal(out.ok, true, out.violations.join("\n"));
    assert.equal(out.checks.length, 3);
  });
});
