import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  GUARD_ID,
  checkWave6Post1846DshHubClitoolsRatchet,
  extractGoFunctions,
  maskGoLiterals,
  stripGoComments,
} from "./wave6-post1846-dsh-hub-clitools-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave6-post1846-dsh-hub-clitools-ratchet.mjs",
);

const MONITORED_REL_PATHS = [
  "apps/computer/local-daemon/internal/platform/netguard/netguard.go",
  "apps/computer/local-daemon/internal/localmodels/hub_search_dial.go",
  "apps/computer/local-daemon/internal/localmodels/hub_search.go",
  "apps/computer/local-daemon/internal/localmodels/airgap_http.go",
  "apps/computer/local-daemon/internal/provider/native/dsh_acp.go",
  "apps/computer/local-daemon/internal/provider/native/byor_acp.go",
  "apps/computer/local-daemon/internal/workspace/dsh_bridge.go",
  "apps/computer/local-daemon/internal/workspace/dsh_home.go",
  "apps/teamhub/internal/app/handlers_dsh_extensions_lingerx.go",
  "apps/computer/local-daemon/internal/linger/dshplugins/manager.go",
  "apps/computer/local-daemon/internal/linger/dshplugins/market_index.go",
  "apps/computer/local-daemon/internal/linger/dshplugins/env_sanitize.go",
  "apps/computer/local-daemon/internal/linger/dshplugins/discover_surface.go",
  "apps/teamhub/internal/app/handlers_cli_tools_lingerx.go",
  "apps/computer/local-daemon/internal/linger/clitools/installer.go",
  "apps/computer/local-daemon/internal/linger/clitools/auth.go",
  "apps/computer/local-daemon/internal/linger/clitools/probe.go",
  "apps/computer/local-daemon/internal/linger/clitools/allcli_bridge.go",
  "apps/computer/local-daemon/internal/linger/clitools/manager.go",
  "apps/computer/local-daemon/internal/linger/clitools/catalog.go",
  "apps/computer/local-daemon/internal/linger/clitools/process_unix.go",
  "apps/computer/local-daemon/internal/linger/clitools/process_windows.go",
];

function cloneMonitoredTreeToTemp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-guard70-test-"));
  for (const rel of MONITORED_REL_PATHS) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  return dir;
}

function withClonedRepo(mutateFn) {
  const dir = cloneMonitoredTreeToTemp();
  try {
    return mutateFn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function editTempFile(dir, relPath, transform) {
  const abs = path.join(dir, relPath);
  const before = fs.readFileSync(abs, "utf8");
  const after = transform(before);
  assert.notEqual(
    after,
    before,
    `Mutation transform for ${relPath} did not modify file contents`,
  );
  fs.writeFileSync(abs, after, "utf8");
}

function assertKilledRule(result, expectedRuleId, dir) {
  assert.equal(result.ok, false, `Expected failure for rule ${expectedRuleId}`);
  const tag = `[${GUARD_ID}][${expectedRuleId}]`;
  assert.ok(
    result.violations.some((v) => v.includes(tag)),
    `Expected violation containing ${tag}, got:\n${result.violations.join("\n")}`,
  );
  for (const v of result.violations) {
    assert.equal(
      v.includes(dir),
      false,
      `Violation must never leak absolute host temp path: ${v}`,
    );
  }
}

describe("Guard 70 Go lexical scanner and function extractor", () => {
  test("stripGoComments preserves raw strings, escaped quotes, runes, and exact line numbers", () => {
    const src = [
      "package sample // line comment with `raw` and /* fake",
      'const a = "escaped \\" quote \\\\ end" // trailing comment',
      "const r1, r2, r3 = '}', '\\'', '\\\\' /* inline block */",
      "const raw = `line1 // not a comment",
      '/* also not a comment */ "}',
      "func FakeInsideRaw() { airgap.Enabled() }",
      "` // comment after raw",
      "/* multi-line",
      "   block comment */",
      "func Real() {}",
    ].join("\n");

    const stripped = stripGoComments(src);
    const lines = stripped.split("\n");
    assert.equal(lines.length, src.split("\n").length);
    assert.equal(lines[0].includes("line comment"), false);
    assert.equal(lines[1].includes('\\" quote \\\\ end'), true);
    assert.equal(lines[1].includes("trailing comment"), false);
    assert.equal(lines[2].includes("'}'"), true);
    assert.equal(lines[2].includes("inline block"), false);
    assert.equal(lines[3].includes("line1 // not a comment"), true);
    assert.equal(lines[6].includes("comment after raw"), false);
    assert.equal(lines[7].includes("multi-line"), false);
    assert.equal(lines[9].trim(), "func Real() {}");
  });

  test("maskGoLiterals neutralizes identifiers and braces inside strings, raw strings, and runes", () => {
    const src = [
      "package p",
      'var s = "airgap.Enabled() } authorizeOwnedLocalComputer"',
      "var r = `",
      "func Spoofed() {",
      "  filepath.EvalSymlinks(x)",
      "}",
      "`",
      "var ch = '}'",
      "func Live() bool { return airgap.Enabled() }",
    ].join("\n");

    const masked = maskGoLiterals(src);
    assert.equal(masked.length, src.length);
    assert.equal(masked.split("\n").length, src.split("\n").length);
    assert.equal(masked.includes("Spoofed"), false);
    assert.equal(masked.includes("EvalSymlinks"), false);
    assert.equal(masked.includes("authorizeOwnedLocalComputer"), false);
    assert.equal((masked.match(/airgap\.Enabled/g) ?? []).length, 1);
  });

  test("extractGoFunctions handles inline struct{} signatures, raw-string braces, and rune '}'", () => {
    const src = [
      "package p",
      "const trap = `",
      "func FakeFromRaw() { return }",
      "`",
      "func WithInlineStruct(m map[string]struct{}) map[string]struct{} {",
      "  ch := '}'",
      '  s := "escaped \\"} brace"',
      "  raw := `unbalanced } {`",
      "  _ = ch; _ = s; _ = raw",
      "  if false {",
      "    deadHelper()",
      "  }",
      "  return m",
      "}",
      "func (a *App) RealHandler(c *gin.Context) {",
      "  c.JSON(200, nil)",
      "}",
    ].join("\n");

    const fns = extractGoFunctions(src);
    assert.deepEqual(
      fns.map((f) => f.name),
      ["WithInlineStruct", "RealHandler"],
    );
    assert.equal(fns[0].liveCodeBody.includes("deadHelper"), false);
    assert.equal(fns[0].liveCodeBody.includes("return m"), true);
    assert.equal(fns[1].receiver, "a *App");
    assert.equal(fns[1].params, "c *gin.Context");
    assert.equal(fns[1].returnSig, "");
  });
});

describe("Guard 70 live repository baseline and CLI contract", () => {
  test("passes with zero violations on current repository and emits clean metrics", () => {
    const res = checkWave6Post1846DshHubClitoolsRatchet(REPO_ROOT);
    assert.equal(res.id, GUARD_ID);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
    assert.equal(res.measured.checkedFileCount, MONITORED_REL_PATHS.length);
    assert.ok(res.measured.netguardPackageFiles >= 1);
    assert.ok(res.measured.cliToolsPackageFiles >= 8);
    assert.ok(res.measured.dshExtensionHandlers.length >= 6);
    assert.ok(res.measured.cliToolsHandlers.length >= 4);
    assert.ok(res.measured.cliToolsAllowLifecycleScriptRecipes <= 3);

    const serialized = JSON.stringify(res);
    assert.equal(
      serialized.includes(REPO_ROOT),
      false,
      "Guard output must never leak host absolute repository paths",
    );
  });

  test("standalone CLI --json exits 0 and matches exported result", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.id, GUARD_ID);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.violations, []);
  });

  test("does not false-positive when comments, raw strings, or runes contain banned tokens", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/platform/netguard/netguard.go",
        (src) =>
          `${src}\n// http.DefaultClient os.Environ()\nvar _ = \`http.Get("x") } func Fake() {}\`\nvar _ = '}'\n`,
      );
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/installer.go",
        (src) =>
          `${src}\n/* os.Environ() exec.Command("sh", "-c", "id") */\nvar _ = \`os.Environ() exec.Command("bash")\`\n`,
      );
      const res = checkWave6Post1846DshHubClitoolsRatchet(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });
});

describe("Guard 70 fail-closed missing file checks", () => {
  test("M1: missing netguard.go fails closed", () => {
    withClonedRepo((dir) => {
      fs.unlinkSync(
        path.join(
          dir,
          "apps/computer/local-daemon/internal/platform/netguard/netguard.go",
        ),
      );
      const res = checkWave6Post1846DshHubClitoolsRatchet(dir);
      assertKilledRule(res, "missing-file", dir);
    });
  });

  test("M2: missing clitools/installer.go fails closed", () => {
    withClonedRepo((dir) => {
      fs.unlinkSync(
        path.join(
          dir,
          "apps/computer/local-daemon/internal/linger/clitools/installer.go",
        ),
      );
      const res = checkWave6Post1846DshHubClitoolsRatchet(dir);
      assertKilledRule(res, "missing-file", dir);
    });
  });
});

describe("Guard 70 Surface 1 mutation-kill matrix (netguard + localmodels Hub/Air-Gap)", () => {
  test("M3: removing metadata hostname check in netguard ClassifyHost fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/platform/netguard/netguard.go",
        (src) =>
          src.replace(
            "if netaddr.IsMetadataHostname(lowered) {",
            "if false { // netaddr.IsMetadataHostname(lowered)",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "netguard-ip-and-host-policy",
        dir,
      );
    });
  });

  test("M4: removing net.Dialer.Control in netguard dialContextWithDeps fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/platform/netguard/netguard.go",
        (src) =>
          src.replace(
            "Control:   dialControlForNetguard(requirePrivate, nil, airgapActive),",
            "// Control removed",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "netguard-dial-dns-rebinding-and-airgap",
        dir,
      );
    });
  });

  test("M5: removing airgap.WrapDialContext (comment spoof) in netguard fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/platform/netguard/netguard.go",
        (src) =>
          src.replace(
            'return airgap.WrapDialContext(baseDial, &networkactivity.Device, "model", "probe")',
            "return baseDial // airgap.WrapDialContext(baseDial, ...)",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "netguard-dial-dns-rebinding-and-airgap",
        dir,
      );
    });
  });

  test("M6: restoring env proxy in netguard NewHTTPClient fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/platform/netguard/netguard.go",
        (src) =>
          src.replace(
            "transport.Proxy = nil",
            "transport.Proxy = http.ProxyFromEnvironment",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "netguard-http-client-hardening",
        dir,
      );
    });
  });

  test("M7: introducing bare http.DefaultClient in platform/netguard package fails", () => {
    withClonedRepo((dir) => {
      fs.writeFileSync(
        path.join(
          dir,
          "apps/computer/local-daemon/internal/platform/netguard/sneaky.go",
        ),
        'package netguard\nimport "net/http"\nfunc leaky() { _, _ = http.DefaultClient.Get("https://example.com") }\n',
        "utf8",
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "netguard-no-bare-http-client",
        dir,
      );
    });
  });

  test("M8: replacing hub client with bare http.DefaultClient in hub_search.go fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/localmodels/hub_search.go",
        (src) =>
          src.replace(
            "client := newHubSearchClient(req, targets, hubSearchTimeout)",
            "client := http.DefaultClient",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "localmodels-hub-search-client-guard",
        dir,
      );
    });
  });

  test("M9: commenting out airgap.Enabled() in SearchCustomHub and spoofing in string fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/localmodels/hub_search.go",
        (src) =>
          src.replace(
            "if airgap.Enabled() {",
            '_ = "airgap.Enabled()"\n\tif false {',
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "localmodels-hub-search-client-guard",
        dir,
      );
    });
  });

  test("M10: removing pre-dial airgapActive() check in publicHubDialContextWithDeps fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/localmodels/hub_search_dial.go",
        (src) =>
          src.replace(
            "if airgapActive() {\n\t\t\thost, _, _ := net.SplitHostPort(address)",
            "if false {\n\t\t\thost, _, _ := net.SplitHostPort(address)",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "localmodels-hub-dial-ssrf-airgap",
        dir,
      );
    });
  });

  test("M11: dead-branching airgap.Enabled() in airgap_http.go wrapAirgapDial fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/localmodels/airgap_http.go",
        (src) => src.replace("if airgap.Enabled() {", "if 1 == 2 {"),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "localmodels-airgap-http-wrapper",
        dir,
      );
    });
  });
});

describe("Guard 70 Surface 2 mutation-kill matrix (dsh ACP / Bridge / Extensions)", () => {
  test("M12: dead-code bypass removing verifyDSHAirgapActiveRoute call from byor_acp.go fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/provider/native/byor_acp.go",
        (src) =>
          src.replace(
            "if airgapErr := verifyDSHAirgapActiveRoute(",
            "if false { _ = verifyDSHAirgapActiveRoute; }\n\tif airgapErr := error(nil); airgapErr != nil {\n\t\t_ = (",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "dsh-acp-airgap-active-route",
        dir,
      );
    });
  });

  test("M13: moving verifyDSHAirgapActiveRoute after session/prompt in byor_acp.go fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/provider/native/byor_acp.go",
        (src) => {
          const anchor = 'if t.spec.Kind == "dsh" && airgap.Enabled() {';
          const idx = src.indexOf(anchor);
          assert.ok(idx > 0);
          const blockEnd = src.indexOf(
            "\n\t// Fail-closed ExternalGateway",
            idx,
          );
          assert.ok(blockEnd > idx);
          const airgapBlock = src.slice(idx, blockEnd);
          const withoutBlock = src.slice(0, idx) + src.slice(blockEnd);
          const promptCall =
            'rawPrompt, err := t.proc.conn.call(t.runCtx, "session/prompt",';
          const pIdx = withoutBlock.indexOf(promptCall);
          assert.ok(pIdx > 0);
          const afterLine = withoutBlock.indexOf("\n\tif err != nil {", pIdx);
          return (
            withoutBlock.slice(0, afterLine) +
            "\n\t" +
            airgapBlock +
            withoutBlock.slice(afterLine)
          );
        },
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "dsh-acp-airgap-active-route",
        dir,
      );
    });
  });

  test("M14: removing SanitizeDSHEnvironment in (*byorACPRuntime).Start fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/provider/native/byor_acp.go",
        (src) =>
          src.replace(
            "sanitized := SanitizeDSHEnvironment(childEnv)",
            "sanitized := childEnv // SanitizeDSHEnvironment removed",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "dsh-acp-env-and-bridge-handshake",
        dir,
      );
    });
  });

  test("M15: removing recordDSHBridgeLiveVerification before session/prompt fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/provider/native/byor_acp.go",
        (src) =>
          src.replace(
            "if ok, reason := recordDSHBridgeLiveVerification(t.dshProgram, effectiveDSHVersion, t.dshBridgeExpectedNonce, true, observed); !ok {",
            'if ok, reason := true, ""; !ok { // recordDSHBridgeLiveVerification skipped',
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "dsh-acp-env-and-bridge-handshake",
        dir,
      );
    });
  });

  test("M16: removing filepath.EvalSymlinks in dsh_bridge.go (comment spoof) fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/workspace/dsh_bridge.go",
        (src) =>
          src.replace(
            'if resolved, err := filepath.EvalSymlinks(cleaned); err == nil && strings.TrimSpace(resolved) != "" {',
            "// filepath.EvalSymlinks(cleaned)\n\tif false {",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "dsh-bridge-symlink-and-read-only-verification",
        dir,
      );
    });
  });

  test("M17: bypassing normalizeDSHBridgeBinaryKey in LookupDSHBridgeVerificationForVersion fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/workspace/dsh_bridge.go",
        (src) =>
          src.replace(
            "func LookupDSHBridgeVerificationForVersion(binaryPath, runtimeVersion string) (DSHBridgeVerification, bool) {\n\tkey := normalizeDSHBridgeBinaryKey(binaryPath)",
            "func LookupDSHBridgeVerificationForVersion(binaryPath, runtimeVersion string) (DSHBridgeVerification, bool) {\n\tkey := strings.TrimSpace(binaryPath)",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "dsh-bridge-symlink-and-read-only-verification",
        dir,
      );
    });
  });

  test("M18: removing ValidateDSHManagedNodeModulesTree before ensureSymlink in dsh_home.go fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/workspace/dsh_home.go",
        (src) =>
          src.replace(
            "if err := ValidateDSHManagedNodeModulesTree(filepath.Dir(sourceDir)); err != nil {",
            "if false {",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "dsh-node-modules-symlink-containment",
        dir,
      );
    });
  });

  test("M19: adding a new unauthenticated Gin handler in handlers_dsh_extensions_lingerx.go fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/teamhub/internal/app/handlers_dsh_extensions_lingerx.go",
        (src) =>
          `${src}\nfunc (a *App) exportUnauthDshExtension(c *gin.Context) {\n\tc.JSON(http.StatusOK, gin.H{"ok": true})\n}\n`,
      );
      const res = checkWave6Post1846DshHubClitoolsRatchet(dir);
      assertKilledRule(res, "dsh-extensions-handlers-auth-and-cache", dir);
      assert.ok(
        res.violations.some((v) => v.includes("exportUnauthDshExtension")),
      );
    });
  });

  test("M20: deleting !ok guard after authorizeOwnedLocalComputer (leaving !online) fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/teamhub/internal/app/handlers_dsh_extensions_lingerx.go",
        (src) =>
          src.replace(
            "computer, online, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID)\n\tif !ok {\n\t\treturn\n\t}",
            "computer, online, _ := a.authorizeOwnedLocalComputer(c, tenantID, computerID)",
          ),
      );
      const res = checkWave6Post1846DshHubClitoolsRatchet(dir);
      assertKilledRule(res, "dsh-extensions-handlers-auth-and-cache", dir);
      assert.ok(
        res.violations.some((v) => v.includes("getLocalComputerDshExtensions")),
      );
    });
  });

  test("M21: spoofing Cache-Control: no-store inside a raw string literal fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/teamhub/internal/app/handlers_dsh_extensions_lingerx.go",
        (src) =>
          src.replace(
            'c.Header("Cache-Control", "no-store")\n\tc.JSON(http.StatusOK, resp)',
            '_ = `c.Header("Cache-Control", "no-store")`\n\tc.JSON(http.StatusOK, resp)',
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "dsh-extensions-handlers-auth-and-cache",
        dir,
      );
    });
  });

  test("M22: removing verifyInstalledDependencyPinning in dshplugins/manager.go Install fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/dshplugins/manager.go",
        (src) =>
          src.replace(
            "if err := verifyInstalledDependencyPinning(stageProfileDir, installedPkg, manifest.Dependencies[installedPkg], &specInfo); err != nil {",
            "if false {",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "dsh-extensions-daemon-airgap-env-pinning",
        dir,
      );
    });
  });

  test("M23: enabling env proxy in dshplugins/market_index.go newMarketIndexTransport fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/dshplugins/market_index.go",
        (src) =>
          src.replace(
            "Proxy:               nil,",
            "Proxy:               http.ProxyFromEnvironment,",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "dsh-extensions-daemon-airgap-env-pinning",
        dir,
      );
    });
  });
});

describe("Guard 70 Surface 3 mutation-kill matrix (Curated Shared CLI Tools)", () => {
  test("M24: adding a new unauthenticated Gin handler in handlers_cli_tools_lingerx.go fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/teamhub/internal/app/handlers_cli_tools_lingerx.go",
        (src) =>
          `${src}\nfunc (a *App) runSneakyCliTool(c *gin.Context) {\n\t_, _ = a.dispatchDaemonLocalAiControl(c.Request.Context(), computer, "cli_tools_start_job", nil)\n}\n`,
      );
      const res = checkWave6Post1846DshHubClitoolsRatchet(dir);
      assertKilledRule(res, "clitools-handlers-auth-validation-cache", dir);
      assert.ok(res.violations.some((v) => v.includes("runSneakyCliTool")));
    });
  });

  test("M25: moving authorizeOwnedLocalComputer out of cliToolsRequest into a dead helper fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/teamhub/internal/app/handlers_cli_tools_lingerx.go",
        (src) =>
          src.replace(
            'computer, online, ok := a.authorizeOwnedLocalComputer(c, tenant, c.Param("computerId"))\n\tif !ok {\n\t\treturn agentruntimestate.LocalComputer{}, nil, false\n\t}',
            "computer, online := agentruntimestate.LocalComputer{}, true",
          ) +
          '\nfunc (a *App) deadUnusedAuth(c *gin.Context) {\n\t_, _, ok := a.authorizeOwnedLocalComputer(c, "t", "c")\n\tif !ok { return }\n}\n',
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-handlers-auth-validation-cache",
        dir,
      );
    });
  });

  test("M26: removing --ignore-scripts (and spoofing in raw string) in clitools/installer.go fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/installer.go",
        (src) =>
          src.replace(
            'args = append(args, "--ignore-scripts")',
            '_ = `append(args, "--ignore-scripts")`',
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-installer-env-scripts-process-redact-airgap",
        dir,
      );
    });
  });

  test("M27: passing os.Environ() in clitools/installer.go fails both installer and package rules", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/installer.go",
        (src) =>
          src.replace(
            "cmd.Env = append(cmd.Env, c.env...)",
            "cmd.Env = append(os.Environ(), c.env...)",
          ),
      );
      const res = checkWave6Post1846DshHubClitoolsRatchet(dir);
      assertKilledRule(
        res,
        "clitools-installer-env-scripts-process-redact-airgap",
        dir,
      );
      assertKilledRule(res, "clitools-no-environ-or-shell", dir);
    });
  });

  test("M28: deleting cmd.Env assignment completely in clitools/installer.go fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/installer.go",
        (src) =>
          src
            .replace(/cmd\.Env\s*=[^\n]+\n/g, "")
            .replace("os.LookupEnv(key)", '""'),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-installer-env-scripts-process-redact-airgap",
        dir,
      );
    });
  });

  test("M29: removing process.Prepare(cmd) in clitools/installer.go fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/installer.go",
        (src) => src.replace("process.Prepare(cmd)", "// process.Prepare(cmd)"),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-installer-env-scripts-process-redact-airgap",
        dir,
      );
    });
  });

  test("M30: removing redact.Text in clitools/installer.go lineWriter.flush fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/installer.go",
        (src) =>
          src.replace(
            "w.emit(redact.Text(strings.TrimSpace(string(w.pending))))",
            "w.emit(strings.TrimSpace(string(w.pending)))",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-installer-env-scripts-process-redact-airgap",
        dir,
      );
    });
  });

  test("M31: expanding allowLifecycleScripts: true past 3 audited recipes in catalog.go fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/catalog.go",
        (src) =>
          src.replace(
            'npm: "vercel", npmFirst: true,',
            'npm: "vercel", npmFirst: true, allowLifecycleScripts: true,',
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-installer-env-scripts-process-redact-airgap",
        dir,
      );
    });
  });

  test("M32: invoking sh -c inside clitools package fails", () => {
    withClonedRepo((dir) => {
      fs.writeFileSync(
        path.join(
          dir,
          "apps/computer/local-daemon/internal/linger/clitools/shell_escape.go",
        ),
        'package clitools\nimport "os/exec"\nfunc bad(arg string) { _ = exec.Command("sh", "-c", arg).Run() }\n',
        "utf8",
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-no-environ-or-shell",
        dir,
      );
    });
  });

  test("M33: removing pre-exec blocked() recheck in clitools/manager.go install fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/manager.go",
        (src) =>
          src.replace(
            "if blocked(kind, host) {\n\t\treturn -1, denied\n\t}",
            "// airgap check skipped before cmd.run",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-manager-catalog-airgap-redaction",
        dir,
      );
    });
  });

  test("M34: removing os.Lstat symlink check in clitools/auth.go scanConfig fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/auth.go",
        (src) =>
          src.replace(
            "info, err := os.Lstat(file)",
            "info, err := os.Stat(file)",
          ),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-auth-presence-only-and-airgap",
        dir,
      );
    });
  });

  test("M35: removing airgap cache invalidation in clitools/probe.go Status fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/probe.go",
        (src) =>
          src.replace("|| m.cached.AirgapEnabled != airgap.Enabled()", ""),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-probe-airgap-cache-and-npmbin",
        dir,
      );
    });
  });

  test("M36: removing redact.Text guard in clitools/allcli_bridge.go Entry.put fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/allcli_bridge.go",
        (src) => src.replace("|| redact.Text(value) != value", ""),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-allcli-bridge-airgap-allowlist-redact",
        dir,
      );
    });
  });

  test("M37: removing airgap/blocked gate in clitools/allcli_bridge.go Enrich fails", () => {
    withClonedRepo((dir) => {
      editTempFile(
        dir,
        "apps/computer/local-daemon/internal/linger/clitools/allcli_bridge.go",
        (src) =>
          src.replace("if skip {\n\t\treturn nil\n\t}", "// skip removed"),
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-allcli-bridge-airgap-allowlist-redact",
        dir,
      );
    });
  });

  test('M38: exec.Command(shellVar, "-c", userInput) indirect shell-eval flag bypass fails', () => {
    withClonedRepo((dir) => {
      fs.writeFileSync(
        path.join(
          dir,
          "apps/computer/local-daemon/internal/linger/clitools/shell_var_flag.go",
        ),
        [
          "package clitools",
          'import "os/exec"',
          "func bad(shellVar, userInput string) {",
          '\t_ = exec.Command(shellVar, "-c", userInput).Run()',
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-no-environ-or-shell",
        dir,
      );
    });
  });

  test('M39: exec.CommandContext(ctx, shellVar, "/C", userInput) and Windows/POSIX/variadic shell-eval flags fail', () => {
    const flagCases = [
      {
        name: "cmd /C",
        body: 'func bad(ctx context.Context, shellVar, userInput string) { _ = exec.CommandContext(ctx, shellVar, "/C", userInput).Run() }',
      },
      {
        name: "cmd /c lowercase",
        body: 'func bad(ctx context.Context, shellVar, userInput string) { _ = exec.CommandContext(ctx, shellVar, "/c", userInput).Run() }',
      },
      {
        name: "posix -lc",
        body: 'func bad(ctx context.Context, shellVar, userInput string) { _ = exec.CommandContext(ctx, shellVar, "-lc", userInput).Run() }',
      },
      {
        name: "powershell -Command",
        body: 'func bad(ctx context.Context, shellVar, userInput string) { _ = exec.CommandContext(ctx, shellVar, "-NoProfile", "-Command", userInput).Run() }',
      },
      {
        name: "powershell -EncodedCommand lowercase",
        body: 'func bad(ctx context.Context, shellVar, userInput string) { _ = exec.CommandContext(ctx, shellVar, "-encodedcommand", userInput).Run() }',
      },
      {
        name: "powershell -enc",
        body: 'func bad(ctx context.Context, shellVar, userInput string) { _ = exec.CommandContext(ctx, shellVar, "-ENC", userInput).Run() }',
      },
      {
        name: "variadic slice args with -c",
        body: 'func bad(ctx context.Context, shellVar, userInput string) { args := []string{"-c", userInput}; _ = exec.CommandContext(ctx, shellVar, args...).Run() }',
      },
      {
        name: "indirect flag variable",
        body: 'func bad(ctx context.Context, shellVar, userInput string) { flag := "/C"; _ = exec.CommandContext(ctx, shellVar, flag, userInput).Run() }',
      },
    ];

    for (const tc of flagCases) {
      withClonedRepo((dir) => {
        fs.writeFileSync(
          path.join(
            dir,
            "apps/computer/local-daemon/internal/linger/clitools/shell_flag_bypass.go",
          ),
          [
            "package clitools",
            'import ("context"; "os/exec")',
            tc.body,
            "",
          ].join("\n"),
          "utf8",
        );
        const res = checkWave6Post1846DshHubClitoolsRatchet(dir);
        assert.equal(
          res.ok,
          false,
          `Expected failure for shell-eval flag case: ${tc.name}`,
        );
        assertKilledRule(res, "clitools-no-environ-or-shell", dir);
      });
    }
  });

  test("M40: indirect shell interpreter bindings without -c fail (local :=, const, var, concat, filepath, LookPath, env, cross-file)", () => {
    const bindingCases = [
      {
        name: "local := /bin/sh",
        src: [
          "package clitools",
          'import "os/exec"',
          "func bad() {",
          '\tshell := "/bin/sh"',
          '\t_ = exec.Command(shell, "script.sh").Run()',
          "}",
        ].join("\n"),
      },
      {
        name: "package const /bin/bash",
        src: [
          "package clitools",
          'import "os/exec"',
          'const interp = "/bin/bash"',
          'func bad() { _ = exec.Command(interp, "script.sh").Run() }',
        ].join("\n"),
      },
      {
        name: "grouped var block cmd.exe",
        src: [
          "package clitools",
          'import ("context"; "os/exec")',
          'var ( winShell string = "C:\\\\Windows\\\\System32\\\\cmd.exe" )',
          'func bad(ctx context.Context) { _ = exec.CommandContext(ctx, winShell, "script.bat").Run() }',
        ].join("\n"),
      },
      {
        name: "string concat /bin/ + zsh",
        src: [
          "package clitools",
          'import "os/exec"',
          'func bad() { sh := "/bin/" + "zsh"; _ = exec.Command(sh, "script.zsh").Run() }',
        ].join("\n"),
      },
      {
        name: "filepath.Join + filepath.Base powershell.exe",
        src: [
          "package clitools",
          'import ("os/exec"; "path/filepath")',
          'func bad(root string) { sh := filepath.Base(filepath.Join(root, "powershell.exe")); _ = exec.Command(sh, "script.ps1").Run() }',
        ].join("\n"),
      },
      {
        name: "exec.LookPath(pwsh) inside if init",
        src: [
          "package clitools",
          'import "os/exec"',
          'func bad() { if sh, err := exec.LookPath("pwsh"); err == nil { _ = exec.Command(sh, "script.ps1").Run() } }',
        ].join("\n"),
      },
      {
        name: "os.Getenv(SHELL)",
        src: [
          "package clitools",
          'import ("os"; "os/exec")',
          'func bad() { sh := os.Getenv("SHELL"); _ = exec.Command(sh, "script.sh").Run() }',
        ].join("\n"),
      },
      {
        name: "multi-line exec.CommandContext with dash",
        src: [
          "package clitools",
          'import ("context"; "os/exec")',
          "func bad(ctx context.Context) {",
          "\t_ = exec.CommandContext(",
          "\t\tctx,",
          '\t\t"/usr/bin/dash",',
          '\t\t"script.sh",',
          "\t).Run()",
          "}",
        ].join("\n"),
      },
      {
        name: "helper returning /bin/fish",
        src: [
          "package clitools",
          'import "os/exec"',
          'func getShell() string { return "/usr/local/bin/fish" }',
          'func bad() { _ = exec.Command(getShell(), "script.fish").Run() }',
        ].join("\n"),
      },
      {
        name: "clitools command struct with /bin/sh",
        src: [
          "package clitools",
          'func bad() command { sh := "/bin/sh"; return command{path: sh, args: []string{"script.sh"}} }',
        ].join("\n"),
      },
      {
        name: "slice indexing args[0] / args[1:]",
        src: [
          "package clitools",
          'import "os/exec"',
          'func bad(userInput string) { args := []string{"/bin/sh", "-c", userInput}; _ = exec.Command(args[0], args[1:]...).Run() }',
        ].join("\n"),
      },
      {
        name: "exec.Cmd post-construction cmd.Path and cmd.Args mutation",
        src: [
          "package clitools",
          'import "os/exec"',
          'func bad(shellVar, userInput string) { cmd := exec.Command(shellVar); cmd.Args = append(cmd.Args, "-c", userInput); _ = cmd.Run() }',
        ].join("\n"),
      },
      {
        name: "syscall.Exec indirect shell",
        src: [
          "package clitools",
          'import "syscall"',
          'func bad() { sh := "/bin/sh"; _ = syscall.Exec(sh, []string{"sh", "script.sh"}, nil) }',
        ].join("\n"),
      },
    ];

    for (const tc of bindingCases) {
      withClonedRepo((dir) => {
        fs.writeFileSync(
          path.join(
            dir,
            "apps/computer/local-daemon/internal/linger/clitools/shell_binding_bypass.go",
          ),
          `${tc.src}\n`,
          "utf8",
        );
        const res = checkWave6Post1846DshHubClitoolsRatchet(dir);
        assert.equal(
          res.ok,
          false,
          `Expected failure for indirect shell binding case: ${tc.name}`,
        );
        assertKilledRule(res, "clitools-no-environ-or-shell", dir);
      });
    }

    // Cross-file package-level shell binding within package clitools.
    withClonedRepo((dir) => {
      fs.writeFileSync(
        path.join(
          dir,
          "apps/computer/local-daemon/internal/linger/clitools/shell_const_a.go",
        ),
        'package clitools\nconst sharedShell = "/bin/sh"\n',
        "utf8",
      );
      fs.writeFileSync(
        path.join(
          dir,
          "apps/computer/local-daemon/internal/linger/clitools/shell_const_b.go",
        ),
        'package clitools\nimport "os/exec"\nfunc bad() { _ = exec.Command(sharedShell, "script.sh").Run() }\n',
        "utf8",
      );
      assertKilledRule(
        checkWave6Post1846DshHubClitoolsRatchet(dir),
        "clitools-no-environ-or-shell",
        dir,
      );
    });
  });

  test("M41: legitimate direct binary invocations and comments/strings continue to pass cleanly", () => {
    withClonedRepo((dir) => {
      fs.writeFileSync(
        path.join(
          dir,
          "apps/computer/local-daemon/internal/linger/clitools/direct_binary_ok.go",
        ),
        [
          "package clitools",
          'import ("context"; "os/exec")',
          '// exec.Command(shellVar, "-c", userInput)',
          'var _ = `shell := "/bin/sh"; exec.Command(shell, "script.sh")`',
          "func probeDirect(ctx context.Context, binaryPath, workDir string) error {",
          '\tif err := exec.CommandContext(ctx, binaryPath, "--version").Run(); err != nil {',
          "\t\treturn err",
          "\t}",
          '\tif err := exec.CommandContext(ctx, binaryPath, "-C", workDir, "status", "--json").Run(); err != nil {',
          "\t\treturn err",
          "\t}",
          '\treturn exec.Command(binaryPath, "-config", "/config/tool.toml").Run()',
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      const res = checkWave6Post1846DshHubClitoolsRatchet(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.violations, []);
    });
  });
});
