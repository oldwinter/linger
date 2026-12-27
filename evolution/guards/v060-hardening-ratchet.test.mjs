import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadRatchetBaseline } from "./anti-regression-ratchet.mjs";
import {
  checkAgentPackageSecurityBoundary,
  checkDesktopPointChatPrivacyBoundary,
  checkGoCasefoldByteSliceSafety,
  checkWorldRadioCspAirgapBoundary,
  runV060HardeningRatchets,
} from "./v060-hardening-ratchet.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(THIS_DIR, "../..");
const CLI_SCRIPT = path.join(THIS_DIR, "v060-hardening-ratchet.mjs");

function withMockTree(entries, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evo-v060-guard-"));
  try {
    for (const [rel, body] of Object.entries(entries)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, "utf8");
    }
    return run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("evolution/guards live v0.6.0 hardening & casefold ratchets", () => {
  const baseline = loadRatchetBaseline();
  let liveSummary;
  const getLiveSummary = () => {
    if (!liveSummary) {
      liveSummary = runV060HardeningRatchets(REPO_DIR, baseline);
    }
    return liveSummary;
  };
  const checkById = (id) =>
    getLiveSummary().checks.find((item) => item.id === id);

  test("Go case-folded byte-offset slice safety passes within frozen legacy sites (#1124 / #929 / #1172 / #1185)", () => {
    const res = checkById("go-casefold-byte-slice-safety");
    assert.ok(res, "expected go-casefold-byte-slice-safety check result");
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(
      res.measured.filesScanned >= 1000,
      `expected >= 1000 scanned Go files, got ${res.measured.filesScanned}`,
    );
  });

  test("Agent package auth/redaction/SSRF and avatar auth-before-decode pass on live repo (#1118 / #1120 / #1121 / #1113)", () => {
    const res = checkById("agent-package-security-boundary");
    assert.ok(res, "expected agent-package-security-boundary check result");
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("Desktop Point & Chat privacy, redaction, submit lock, and media cache pass on live repo (#1129 / #1130 / #1131)", () => {
    const res = checkById("desktop-pointchat-privacy-boundary");
    assert.ok(res, "expected desktop-pointchat-privacy-boundary check result");
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("World Radio proxy CSP/MIME allowlist and Desktop airgap cutoff pass on live repo (#1124 / #1125)", () => {
    const res = checkById("worldradio-csp-airgap-boundary");
    assert.ok(res, "expected worldradio-csp-airgap-boundary check result");
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("CLI runs end-to-end with --json and exits 0", () => {
    const raw = execFileSync(process.execPath, [CLI_SCRIPT, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(raw);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 4);
    assert.deepEqual(parsed.violations, []);
  });
});

describe("evolution/guards v0.6.0 synthetic regression proofs", () => {
  test("catches inline and variable Go ToLower byte-offset slicing while allowing safe forms and emitting ratchetDownCandidates", () => {
    const tree = {
      "apps/demo/inline_bad.go": [
        "package demo",
        "func extract(seg string) string {",
        '  pos := strings.Index(strings.ToLower(seg), "tok=")',
        "  return seg[pos:]",
        "}",
      ].join("\n"),
      "apps/demo/var_bad.go": [
        "package demo",
        "func strip(raw string) string {",
        "  folded := strings.ToLower(raw)",
        '  pos := strings.LastIndex(folded, "mark")',
        "  return raw[:pos]",
        "}",
      ].join("\n"),
      "apps/demo/safe.go": [
        "package demo",
        "func okLowerSelf(raw string) string {",
        "  low := strings.ToLower(raw)",
        '  pos := strings.Index(low, ":")',
        "  return low[:pos]",
        "}",
        "func okRuneMapped(raw string) []rune {",
        "  runes := []rune(raw)",
        "  low := strings.ToLower(raw)",
        '  pos := strings.Index(low, "x")',
        "  return runes[mapPos(runes, pos):]",
        "}",
        '// idx := strings.Index(strings.ToLower(raw), "x"); _ = raw[idx:]',
      ].join("\n"),
      "apps/demo/ignored_test.go": [
        "package demo",
        "func TestHelper(raw string) string {",
        "  low := strings.ToLower(raw)",
        '  pos := strings.Index(low, "x")',
        "  return raw[pos:]",
        "}",
      ].join("\n"),
    };

    withMockTree(tree, (root) => {
      const zeroBaseline = { go_casefold_slice_legacy_sites: {} };
      const failed = checkGoCasefoldByteSliceSafety(root, zeroBaseline);
      assert.equal(failed.ok, false);
      assert.equal(failed.violations.length, 2);
      assert.ok(failed.violations.some((v) => v.includes("inline_bad.go")));
      assert.ok(failed.violations.some((v) => v.includes("var_bad.go")));
      assert.equal(
        failed.violations.some((v) => v.includes("safe.go")),
        false,
      );
      assert.equal(
        failed.violations.some((v) => v.includes("ignored_test.go")),
        false,
      );

      // Freezing both sites plus one already-fixed site emits a ratchet-down candidate.
      const frozenBaseline = {
        go_casefold_slice_legacy_sites: {
          "apps/demo/inline_bad.go": 1,
          "apps/demo/var_bad.go": 1,
          "apps/demo/already_fixed.go": 1,
        },
      };
      const frozen = checkGoCasefoldByteSliceSafety(root, frozenBaseline);
      assert.equal(frozen.ok, true, frozen.violations.join("\n"));
      assert.equal(frozen.ratchetDownCandidates.length, 1);
      assert.equal(
        frozen.ratchetDownCandidates[0].file,
        "apps/demo/already_fixed.go",
      );
    });
  });

  test("catches bidirectional Go ToLower/ToUpper byte-offset slicing (orig->lower & lower->orig) without false positives (#1185)", () => {
    const tree = {
      "apps/demo/orig_to_lower_watermark_bad.go": [
        "package demo",
        "func closeOpenHTMLContexts(fragment string) string {",
        "  lower := strings.ToLower(fragment)",
        "  n := len(fragment)",
        "  i := strings.IndexByte(fragment, '<')",
        "  if i < 0 || i >= n { return fragment }",
        "  return lower[i:n]",
        "}",
      ].join("\n"),
      "apps/demo/orig_before_lower_bad.go": [
        "package demo",
        "func extractAfterColon(raw string) string {",
        "  idx := strings.IndexByte(raw, ':')",
        '  if idx < 0 { return "" }',
        "  folded := strings.ToLower(raw)",
        "  return folded[idx+1:]",
        "}",
      ].join("\n"),
      "apps/demo/inline_orig_to_lower_bad.go": [
        "package demo",
        "func sliceInlineFolded(raw string) string {",
        '  idx := strings.Index(raw, ":")',
        '  if idx < 0 { return "" }',
        "  return strings.ToLower(raw)[idx:]",
        "}",
      ].join("\n"),
      "apps/demo/dual_slice_symmetric_bad.go": [
        "package demo",
        "func scanFoldedSliceOrig(raw string) string {",
        "  folded := strings.ToUpper(raw)",
        "  for i := 0; i < len(folded); i++ {",
        "    if folded[i] == ':' {",
        "      return raw[i:]",
        "    }",
        "  }",
        "  return raw",
        "}",
      ].join("\n"),
      "apps/demo/range_orig_slice_lower_bad.go": [
        "package demo",
        "func rangeOrigSliceLower(raw string) string {",
        "  folded := strings.ToLower(raw)",
        "  for i := range raw {",
        "    if i > 0 { return folded[i:] }",
        "  }",
        "  return folded",
        "}",
      ].join("\n"),
      "apps/demo/range_lower_slice_orig_bad.go": [
        "package demo",
        "func rangeLowerSliceOrig(raw string) string {",
        "  folded := strings.ToLower(raw)",
        "  for i := range folded {",
        "    if i > 0 { return raw[i:] }",
        "  }",
        "  return raw",
        "}",
      ].join("\n"),
      "apps/demo/safe_bidirectional.go": [
        "package demo",
        "func okEmptyCheckThenLowerSelf(raw string) string {",
        "  if len(raw) == 0 || 0 == len(raw) {",
        '    return ""',
        "  }",
        "  low := strings.ToLower(raw)",
        '  pos := strings.Index(low, ":")',
        "  if pos < 0 { return low }",
        "  return low[:pos]",
        "}",
        "func okLowerOnlyLoop(body string) bool {",
        "  lower := strings.ToLower(body)",
        "  for i := 0; i < len(lower); i++ {",
        "    if lower[i] == '@' {",
        "      return true",
        "    }",
        "  }",
        "  return false",
        "}",
        "func okASCIIFoldOrig(fragment string) string {",
        "  i := strings.IndexByte(fragment, '<')",
        "  if i < 0 { return fragment }",
        "  return fragment[i:]",
        "}",
      ].join("\n"),
    };

    withMockTree(tree, (root) => {
      const zeroBaseline = { go_casefold_slice_legacy_sites: {} };
      const res = checkGoCasefoldByteSliceSafety(root, zeroBaseline);
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 6, res.violations.join("\n"));
      for (const badFile of [
        "orig_to_lower_watermark_bad.go",
        "orig_before_lower_bad.go",
        "inline_orig_to_lower_bad.go",
        "dual_slice_symmetric_bad.go",
        "range_orig_slice_lower_bad.go",
        "range_lower_slice_orig_bad.go",
      ]) {
        assert.ok(
          res.violations.some((v) => v.includes(badFile)),
          `expected Guard 13 to flag ${badFile}, got: ${res.violations.join("\n")}`,
        );
      }
      assert.equal(
        res.violations.some((v) => v.includes("safe_bidirectional.go")),
        false,
        `unexpected false positive on safe_bidirectional.go: ${res.violations.join("\n")}`,
      );
    });
  });

  test("catches #1118/#1120/#1121/#1113 regressions in agent-package and avatar upload boundary", () => {
    const regressed = {
      "apps/teamhub/internal/agentauth/action_policy.go": [
        "package agentauth",
        'var tbl = map[string]Policy{"import_agent_package": {',
        "  GeneralAgentAllowed: true,",
        "  TaskContextAllowed: false,",
        "  ExternalNonOwnerAllowed: false,",
        "}}",
      ].join("\n"),
      "apps/teamhub/internal/agentauth/agentauth.go": [
        "package agentauth",
        "func businessCapabilityForPolicy(i Auth, action string) bool {",
        '  switch action { case "import_agent_package": return true }',
        "  return false",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/app/feature_agent_package.go": [
        "package app",
        "func (a *App) importAgentCliPackage(c *Ctx) {",
        "  _ = decodeStrictJSON(body, &req)",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/agentpackage/export.go": [
        "package agentpackage",
        "func BuildArchive() { _ = filterFindingsForExport(ScanFiles(files), encrypted) }",
        "func scanFilesForExport(files map[string][]byte, encrypted, redactSecrets bool) { _ = encrypted }",
        "func isCloudMetadataOrUnsafeURL(raw string) bool { return false }",
      ].join("\n"),
      "apps/teamhub/internal/agentpackage/bundle.go": [
        "package agentpackage",
        "func BuildBundleArchive() { _ = marshalPrettyJSON(bundleManifest) }",
      ].join("\n"),
      "apps/teamhub/internal/app/contract_server_agent_agents.go": [
        "package app",
        "func (a *App) updateAgentAvatar(c *Ctx) {",
        "  body := http.MaxBytesReader(c.W, c.R, maxBytes)",
        "  _ = decodeStrictJSON(body, &req)",
        '  _, _ = a.agentAuth.Authorize(ctx, tok, "update_agent_avatar")',
        "}",
      ].join("\n"),
    };

    withMockTree(regressed, (root) => {
      const res = checkAgentPackageSecurityBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes("GeneralAgentAllowed")));
      assert.ok(
        res.violations.some((v) => v.includes("businessCapabilityForPolicy")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("importAgentCliPackage")),
      );
      assert.ok(res.violations.some((v) => v.includes("BuildArchive")));
      assert.ok(res.violations.some((v) => v.includes("scanFilesForExport")));
      assert.ok(
        res.violations.some((v) => v.includes("isCloudMetadataOrUnsafeURL")),
      );
      assert.ok(res.violations.some((v) => v.includes("BuildBundleArchive")));
      assert.ok(res.violations.some((v) => v.includes("updateAgentAvatar")));
    });
  });

  test("catches #1129/#1130/#1131 regressions in Desktop Point & Chat privacy boundary", () => {
    const regressed = {
      "apps/desktop/src/main/point-chat/controller.ts": [
        "const x = { mode: 'region', isSecure: false };",
        "if (!(this.#capture.isSecure && this.#capture.mode !== 'region')) {}",
      ].join("\n"),
      "apps/desktop/src/main/point-chat/controller-helpers.ts":
        "export function sanitizeRegionCaptureHint() { return { isSecure: false }; }",
      "apps/desktop/src/main/point-chat/context-envelope.ts":
        "export function isSecureFieldIndicator() { return false; }",
      "apps/desktop/src/main/diagnostics-redaction.ts":
        "export function redactDiagnostics(s: string) { return s; }",
      "apps/desktop/src/shell/point-chat-card.html":
        "<script>const cachedSummaryMedia = new Map();</script>",
    };

    withMockTree(regressed, (root) => {
      const res = checkDesktopPointChatPrivacyBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes("isSecure: false")));
      assert.ok(
        res.violations.some((v) => v.includes("exempting region mode")),
      );
      assert.ok(res.violations.some((v) => v.includes("#submitInFlight")));
      assert.ok(
        res.violations.some((v) => v.includes("sanitizeRegionCaptureHint")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("isSensitivePrivacyTarget")),
      );
      assert.ok(res.violations.some((v) => v.includes("webhook")));
      assert.ok(res.violations.some((v) => v.includes("cachedSummaryMedia")));
    });
  });

  test("catches #1124/#1125 regressions in World Radio CSP/MIME allowlist and airgap cutoff", () => {
    const regressed = {
      "apps/computer/local-daemon/internal/worldradio/gateway.go": [
        "package worldradio",
        'const streamContentSecurityPolicy = ""',
        'var allowedStreamMimeTypes = map[string]struct{}{"text/html": {}}',
        "func sanitizeStreamContentType(raw string) string { return raw }",
        "func (g *Gateway) handleStream(w Writer, r Req) { _ = r }",
        "func (g *Gateway) handleICYEvents(w Writer, r Req) { _ = r }",
      ].join("\n"),
      "apps/desktop/src/main/world-radio/index.ts":
        'export class WorldRadioModule { start() { ctx.bus.on("power.resume", () => {}); } }',
    };

    withMockTree(regressed, (root) => {
      const res = checkWorldRadioCspAirgapBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(
        res.violations.some((v) => v.includes("streamContentSecurityPolicy")),
      );
      assert.ok(res.violations.some((v) => v.includes('"text/html"')));
      assert.ok(
        res.violations.some((v) => v.includes("sanitizeStreamContentType")),
      );
      assert.ok(res.violations.some((v) => v.includes("handleStream")));
      assert.ok(res.violations.some((v) => v.includes("handleICYEvents")));
      assert.ok(res.violations.some((v) => v.includes("airgap.changed")));
    });
  });

  test("runV060HardeningRatchets aggregates all 4 guards cleanly", () => {
    withMockTree({}, (dir) => {
      const summary = runV060HardeningRatchets(dir, {});
      assert.equal(summary.checks.length, 4);
      assert.equal(typeof summary.ok, "boolean");
      assert.equal(summary.ok, summary.violations.length === 0);
    });
  });
});
