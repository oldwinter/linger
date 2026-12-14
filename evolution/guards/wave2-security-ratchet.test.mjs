import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkChromeExtensionCdpTakeoverBoundary,
  checkDesktopWorkspacePathAndTunFakeIpBoundary,
  checkPrivacyAirlockStrictJsonBoundary,
  checkReadOnlyGitAndPrecheckConfinement,
  checkVoiceMeetingCoachIsolationBoundary,
} from "./wave2-security-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(GUARD_DIR, "wave2-security-ratchet.mjs");

function withMockTree(files, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evo-wave2-ratchet-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("evolution/guards Wave 2 live repository security ratchets", () => {
  test("Guard 20: chrome-extension-cdp-takeover-boundary passes (#1230)", () => {
    const res = checkChromeExtensionCdpTakeoverBoundary(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(
      res.measured.screenshotBarrierCalls >= 4,
      `expected >= 4 #assertScreenshotAllowed barriers, got ${res.measured.screenshotBarrierCalls}`,
    );
  });

  test("Guard 21: voice-meeting-coach-isolation-boundary passes (#1231)", () => {
    const res = checkVoiceMeetingCoachIsolationBoundary(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("Guard 22: privacy-airlock-strict-json-boundary passes (#1232)", () => {
    const res = checkPrivacyAirlockStrictJsonBoundary(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("Guard 23: readonly-git-flag-and-precheck-confinement passes (#1233 / #1273)", () => {
    const res = checkReadOnlyGitAndPrecheckConfinement(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.measured.gitDiffNonValueFlagsPresent, []);
  });

  test("Guard 24: desktop-workspace-path-and-tun-fakeip-boundary passes (#1253 / #1259)", () => {
    const res = checkDesktopWorkspacePathAndTunFakeIpBoundary(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("wave2-security-ratchet CLI exits 0 with 5 passing guards", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 5);
    assert.deepEqual(parsed.violations, []);
  });
});

describe("evolution/guards Wave 2 synthetic regression proofs", () => {
  test("Guard 20 catches CDP blocklist weakening, case-bypass, and takeover screenshot barrier removal (#1230)", () => {
    const regressed = {
      "apps/chrome-extension/src/cdp-policy.ts": [
        'const BLOCKED_CDP_METHODS = new Set(["Network.getCookies", "Page.setDownloadBehavior"]);',
        '// "Network.loadNetworkResource", "Page.setBypassCSP"',
        'const BLOCKED_CDP_DOMAINS = ["Storage.", "Extensions."];',
        "export function assertAllowedCdpMethod(method: string) {",
        "  if (BLOCKED_CDP_METHODS.has(method)) throw new Error('blocked');",
        "}",
      ].join("\n"),
      "apps/chrome-extension/src/owned-tab.ts": [
        "export class OwnedTab {",
        "  #isTakeoverPaused(): boolean { return this.#pausedForTakeover; }",
        "  #assertScreenshotAllowed(expectedAttachEpoch: number): void {",
        "    if (this.#disposed) throw new Error('disposed');",
        "  }",
        "  async #captureScreenshot(target: any) {",
        "    // this.#assertScreenshotAllowed(expectedAttachEpoch)",
        "    return await this.#api.debugger.sendCommand(target, 'Page.captureScreenshot');",
        "  }",
        "  async #captureViaScreencast(target: any) { return undefined; }",
        "  #handleScreencastFrame() { return false; }",
        "}",
      ].join("\n"),
    };

    withMockTree(regressed, (root) => {
      const res = checkChromeExtensionCdpTakeoverBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(
        res.violations.some((v) => v.includes("Network.loadNetworkResource")),
      );
      assert.ok(res.violations.some((v) => v.includes("Page.setBypassCSP")));
      assert.ok(res.violations.some((v) => v.includes("IndexedDB.")));
      assert.ok(
        res.violations.some((v) => v.includes("BLOCKED_CDP_METHODS_LOWER")),
      );
      assert.ok(
        res.violations.some((v) =>
          v.includes("this.session.pausedForTakeover"),
        ),
      );
      assert.ok(res.violations.some((v) => v.includes("#captureScreenshot")));
      assert.ok(
        res.violations.some((v) => v.includes("#handleScreencastFrame")),
      );
    });
  });

  test("Guard 21 catches Meeting Coach owner/session bypass and active LRU eviction (#1231)", () => {
    const regressed = {
      "apps/voice-runtime/src/local-companion/loopback.ts": [
        'export type VoiceCompanionErrorCode = "forbidden" | "conflict";',
        "const defaultStatusByCode = { forbidden: 403, conflict: 409 };",
      ].join("\n"),
      "apps/voice-runtime/src/local-companion/meeting-coach-registry.ts": [
        'const FORBIDDEN_SCOPE_IDENTIFIERS = new Set(["prototype"]);',
        "export class MeetingCoachRegistry {",
        "  getState() { return this.#defaultPartition.engine.getState(); }",
        "  async ingestChunk() { return {}; }",
        "  setQuietMode() { return true; }",
        "  setCardPinned() { return {}; }",
        "  reset() { return {}; }",
        "  #assertOwner(partition: any, ownerAccountId: any) {",
        "    if (ownerAccountId !== undefined && ownerAccountId !== partition.ownerAccountId) throw new Error('x');",
        "  }",
        "  #evictIdleScopeIfAtCapacity() {",
        "    const oldest = this.#scopedPartitions.keys().next().value;",
        "    if (oldest) this.#scopedPartitions.delete(oldest);",
        "  }",
        "}",
      ].join("\n"),
    };

    withMockTree(regressed, (root) => {
      const res = checkVoiceMeetingCoachIsolationBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes("HTTP 429")));
      assert.ok(res.violations.some((v) => v.includes("__proto__")));
      assert.ok(res.violations.some((v) => v.includes("#assertOwner")));
      assert.ok(
        res.violations.some((v) => v.includes("MeetingCoachRegistry.getState")),
      );
      assert.ok(
        res.violations.some((v) =>
          v.includes("MeetingCoachRegistry.setQuietMode"),
        ),
      );
      assert.ok(
        res.violations.some((v) => v.includes("#evictIdleScopeIfAtCapacity")),
      );
    });
  });

  test("Guard 22 catches Privacy Airlock header trust, json.Unmarshal fallback, and missing strict JSON guards (#1232)", () => {
    const regressed = {
      "apps/computer/local-daemon/internal/privacy/airlock_proxy.go": [
        "package privacy",
        "func (c *airlockCore) resolveSessionID(r *http.Request) string {",
        '  if hdr := r.Header.Get(HeaderSessionID); hdr != "" { return hdr }',
        '  return "req-1"',
        "}",
        "func (c *airlockCore) inspectAndRewriteRequest(ctx context.Context, r *http.Request, proto WireProtocol) error {",
        "  var doc map[string]any",
        "  if err := json.Unmarshal(rawBody, &doc); err != nil { return err }",
        "  _ = r.Header.Get(HeaderDecisionChoice)",
        "  return nil",
        "}",
      ].join("\n"),
      "apps/computer/local-daemon/internal/privacy/airlock_json_strict.go": [
        "package privacy",
        "func decodeStrictJSONObject(raw []byte) (map[string]any, error) {",
        "  var doc map[string]any",
        "  return doc, json.Unmarshal(raw, &doc)",
        "}",
        "func decodeStrictJSONObjectBody(dec *json.Decoder, depth int) (map[string]any, error) {",
        "  return map[string]any{}, nil",
        "}",
        "func registerJSONEncodedStringSlots() {}",
        "func collectPromptAllStrings(v any) {}",
      ].join("\n"),
    };

    withMockTree(regressed, (root) => {
      const res = checkPrivacyAirlockStrictJsonBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes("resolveSessionID")));
      assert.ok(
        res.violations.some((v) => v.includes("json.Unmarshal(rawBody")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("X-Linger-Privacy-Decision")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("decodeStrictJSONObject")),
      );
      assert.ok(res.violations.some((v) => v.includes("maxStrictJSONDepth")));
      assert.ok(
        res.violations.some((v) => v.includes("registerMapKeyRenameSlot")),
      );
    });
  });

  test("Guard 23 catches git blame -S / abbreviation removal and precheck decoupling (#1233)", () => {
    const regressed = {
      "apps/computer/local-daemon/internal/permission/read_only_sweep.go": [
        "package permission",
        "func validateAndParseReadOnlyGitInWorkspace(args []string, workspace string) (ReadOnlyGitInvocation, bool, string) {",
        '  return ReadOnlyGitInvocation{}, true, ""',
        "}",
        "func checkBannedGitArgForSubcommand(subcommand, arg string) string {",
        '  bannedPrefixes := []string{"--config", "--output"}',
        "  _ = bannedPrefixes",
        "  switch sub {",
        '  case "blame", "annotate":',
        "    // hasBundledGitShortFlag(arg, 'S', \"LCMGIU\")",
        "  }",
        '  return ""',
        "}",
      ].join("\n"),
      "apps/computer/local-daemon/internal/precheck/validator.go": [
        "package precheck",
        'var jqBlockedFilterTokens = []string{"debug"}',
        "func validatePrecheckGit(args []string, resolvedRoot string) error {",
        "  return nil",
        "}",
        "func ConfinePath(grantRoot, rawPath string) (string, error) {",
        "  return rawPath, nil",
        "}",
      ].join("\n"),
    };

    withMockTree(regressed, (root) => {
      const res = checkReadOnlyGitAndPrecheckConfinement(root);
      assert.equal(res.ok, false);
      assert.ok(
        res.violations.some((v) =>
          v.includes("validateAndParseReadOnlyGitInWorkspace"),
        ),
      );
      assert.ok(res.violations.some((v) => v.includes("--contents")));
      assert.ok(res.violations.some((v) => v.includes("blame/annotate -S")));
      assert.ok(res.violations.some((v) => v.includes("ls-files -X")));
      assert.ok(res.violations.some((v) => v.includes("diff/log/show -O")));
      assert.ok(res.violations.some((v) => v.includes("parse-options prefix")));
      assert.ok(res.violations.some((v) => v.includes("validatePrecheckGit")));
      assert.ok(
        res.violations.some((v) => v.includes("evalSymlinksWithMissingTail")),
      );
      assert.ok(res.violations.some((v) => v.includes('"$ENV"')));
    });
  });

  test("Guard 23 catches attached-only/boolean git diff flags in isGitDiffNonPathValueFlag and emits ratchet-down when legacy -U is fixed (#1273)", () => {
    const validPrecheck = [
      "package precheck",
      'var jqBlockedFilterTokens = []string{"$ENV", "env", "input_filename", "debug"}',
      "func validatePrecheckGit(args []string, resolvedRoot string) error {",
      "  _ = permission.ValidateReadOnlyGitInWorkspace(args, resolvedRoot)",
      '  _ = permission.CheckBannedReadOnlyGitSubcommandFlag("diff", "")',
      "  _ = confineGitLineRangeSpec(args, resolvedRoot)",
      "  _ = confineGitColonPaths(args, resolvedRoot)",
      "  _, _ = ConfinePath(resolvedRoot, resolvedRoot)",
      "  return nil",
      "}",
      "func ConfinePath(grantRoot, rawPath string) (string, error) {",
      "  _ = permission.IsProtectedWorkspacePath(rawPath)",
      "  res, _ := evalSymlinksWithMissingTail(rawPath)",
      "  _ = permission.IsProtectedWorkspacePath(res)",
      "  return res, nil",
      "}",
    ].join("\n");

    const baseSweep = [
      "package permission",
      "func validateAndParseReadOnlyGitInWorkspace(args []string, workspace string) (ReadOnlyGitInvocation, bool, string) {",
      '  _ = checkBannedGitArgForSubcommand("diff", "")',
      '  _ = checkGitProtectedOperand("", workspace)',
      "  _, _ = validateReadOnlyGitDiff(args, workspace)",
      '  return ReadOnlyGitInvocation{}, true, ""',
      "}",
      "func checkBannedGitArgForSubcommand(subcommand, arg string) string {",
      '  bannedPrefixes := []string{"--config", "--contents", "--exec-path", "--ext-diff", "--textconv", "--output", "--orderfile", "--exclude-from", "--exclude-per-directory", "--ignore-revs-file", "--pathspec-from-file", "--no-index"}',
      '  _ = bannedPrefixes; _ = len("--con"); _ = len("--ignore-revs"); _ = len("--pathspec-fr")',
      "  switch sub {",
      '  case "blame", "annotate":',
      "    _ = hasBundledGitShortFlag(arg, 'S', \"\")",
      '  case "ls-files":',
      "    _ = hasBundledGitShortFlag(arg, 'X', \"\")",
      '  case "diff", "log", "show":',
      "    _ = hasBundledGitShortFlag(arg, 'O', \"\")",
      "  }",
      '  return ""',
      "}",
    ].join("\n");

    const regressedDiffFlags = `${baseSweep}\nfunc isGitDiffNonPathValueFlag(flag string) bool {\n  switch flag {\n  case "-S", "-U", "--unified", "-M":\n    return true\n  default:\n    return false\n  }\n}\n`;
    withMockTree(
      {
        "apps/computer/local-daemon/internal/permission/read_only_sweep.go":
          regressedDiffFlags,
        "apps/computer/local-daemon/internal/precheck/validator.go":
          validPrecheck,
      },
      (root) => {
        const res = checkReadOnlyGitAndPrecheckConfinement(root, {
          readonly_git_diff_non_value_flag_legacy_sites: ["-U"],
        });
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes('"--unified"')));
        assert.ok(res.violations.some((v) => v.includes('"-M"')));
        assert.ok(!res.violations.some((v) => v.includes('"-U"')));

        const zeroDebt = checkReadOnlyGitAndPrecheckConfinement(root, {
          readonly_git_diff_non_value_flag_legacy_sites: [],
        });
        assert.equal(zeroDebt.ok, false);
        assert.ok(zeroDebt.violations.some((v) => v.includes('"-U"')));
      },
    );

    const fixedDiffFlags = `${baseSweep}\nfunc isGitDiffNonPathValueFlag(flag string) bool {\n  switch flag {\n  case "-S", "-G", "-I":\n    return true\n  default:\n    return false\n  }\n}\n`;
    withMockTree(
      {
        "apps/computer/local-daemon/internal/permission/read_only_sweep.go":
          fixedDiffFlags,
        "apps/computer/local-daemon/internal/precheck/validator.go":
          validPrecheck,
      },
      (root) => {
        const res = checkReadOnlyGitAndPrecheckConfinement(root, {
          readonly_git_diff_non_value_flag_legacy_sites: ["-U"],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.equal(res.ratchetDownCandidates.length, 1);
        assert.equal(res.ratchetDownCandidates[0].flag, "-U");
      },
    );
  });

  test("Guard 24 catches TUN Fake-IP over-broadening and Win32 device-namespace path bypasses (#1253 / #1259)", () => {
    const regressed = {
      "apps/desktop/src/main/update-fetch.ts": [
        "export function isTunFakeIpv4Address(addr: string) { return addr.startsWith('198.'); }",
        "export function isTrustedTunFakeIpUpdateHost(host: string) { return Boolean(host); }",
        "export function isTrustedTunFakeIpUpdateUrl(url: URL) { return Boolean(url); }",
        "export function hasActiveTunFakeIpInterface() { return true; }",
        "export function createSafeDirectLookup() { return () => {}; }",
      ].join("\n"),
      "apps/desktop/src/main/local-models-storage.ts": [
        'export function isCaseInsensitivePlatform(p: string) { return p === "win32"; }',
        "export function isWindowsDeviceNamespacePath() { return false; }",
        "export function isAbsolutePlatformPath(c: string) { return c.length > 0; }",
      ].join("\n"),
      "apps/desktop/src/main/workspace-grants.ts": [
        "export function isDisallowedWindowsWorkspaceRoot() { return false; }",
        "export function validateWorkspaceGrantPath() {}",
      ].join("\n"),
      "apps/desktop/src/main/companion/workspace-inspector.ts": [
        "export function workspaceIdForRealPath(p: string) { return p; }",
        "export function isDisallowedAutoWorkspaceRoot() { return false; }",
      ].join("\n"),
    };

    withMockTree(regressed, (root) => {
      const res = checkDesktopWorkspacePathAndTunFakeIpBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes("isTunFakeIpv4Address")));
      assert.ok(
        res.violations.some((v) => v.includes("isTrustedTunFakeIpUpdateHost")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("isTrustedTunFakeIpUpdateUrl")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("hasActiveTunFakeIpInterface")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("createSafeDirectLookup")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("isCaseInsensitivePlatform")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("isWindowsDeviceNamespacePath")),
      );
      assert.ok(
        res.violations.some((v) =>
          v.includes("isDisallowedWindowsWorkspaceRoot"),
        ),
      );
      assert.ok(
        res.violations.some((v) => v.includes("validateWorkspaceGrantPath")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("workspaceIdForRealPath")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("isDisallowedAutoWorkspaceRoot")),
      );
    });
  });
});
