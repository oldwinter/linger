import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRound41SecurityHardeningLock as checkGuard57 } from "./wave5-round41-security-lock-ratchet.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const G57_FILES = {
  redactSanitize:
    "apps/computer/local-daemon/internal/provider/redact/sanitize.go",
  providerPrepare:
    "apps/computer/local-daemon/internal/daemon/provider_prepare.go",
  protectedOutput: "apps/teamhub-cli/src/files/protected-output.ts",
  wikiVault: "apps/teamhub-cli/src/wiki-vault.ts",
  wikiGarden: "apps/teamhub-cli/src/wiki-garden-bundle.ts",
  wikiSync: "apps/teamhub-cli/src/wiki-sync-commands.ts",
  connectorFigma: "apps/teamhub-cli/src/connector-figma.ts",
  connectorMedia: "apps/teamhub-cli/src/connector-media.ts",
  windowManager: "apps/desktop/src/main/window-manager.ts",
  deferredUpgrade: "apps/desktop/src/main/deferred-upgrade-wiring.ts",
  watermark: "apps/teamhub/internal/externalchannel/watermark.go",
  watermarkTools: "apps/teamhub/internal/externalchannel/watermark_tools.go",
  watermarkVerify: "apps/teamhub/internal/externalchannel/watermark_verify.go",
  teamhubAutoReview:
    "apps/teamhub/internal/permissionreview/autoreview_lingerx.go",
  leakGuard: "apps/teamhub/internal/teambot/leak_guard.go",
  leakPatterns: "apps/teamhub/internal/teambot/leak_guard_patterns.go",
  leakUnicode: "apps/teamhub/internal/teambot/leak_guard_unicode.go",
  permReviewer: "apps/computer/local-daemon/internal/permission/reviewer.go",
  permShell: "apps/computer/local-daemon/internal/permission/shell.go",
  autoHeuristics:
    "apps/computer/local-daemon/internal/autoreview/heuristics.go",
  vaultMemory: "apps/computer/local-daemon/internal/credentialvault/memory.go",
  credentialVault: path.posix.join(
    "apps/computer/local-daemon/internal/linger/localtools",
    "credential_vault.go",
  ),
  evidence: "apps/computer/local-daemon/internal/linger/localtools/evidence.go",
  openKitchenProfiles: path.posix.join(
    "apps/computer/local-daemon/internal/linger/localtools",
    "open_kitchen_profiles.go",
  ),
  contextExec: "apps/node-services/src/agent/executor/context-executor.ts",
  recoveryCoord:
    "apps/node-services/src/agent/executor/runtime-recovery-coordinator.ts",
};

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "g57-r41-test-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function mustReplace(src, needle, replacement) {
  const next = src.replace(needle, replacement);
  assert.notEqual(next, src, `expected needle to match: ${needle}`);
  return next;
}

describe("Guard 57 live repository checks (Round 41 security hardening lock)", () => {
  test("passes live repo with zero violations across all 26 guarded files", () => {
    const res = checkGuard57(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.violations.length, 0);
    assert.equal(res.measured.checkedFiles.length, 26);
  });

  test("standalone CLI exits 0 and emits structured JSON", () => {
    const script = path.join(
      REPO_ROOT,
      "evolution/guards/wave5-round41-security-lock-ratchet.mjs",
    );
    const parsed = JSON.parse(
      execFileSync(process.execPath, [script, "--json"], { encoding: "utf8" }),
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.id, "round41-security-hardening-lock");
  });
});

describe("Guard 57 live-source Round 41 regression proofs (32 mutations)", () => {
  function loadLive() {
    const out = {};
    for (const rel of Object.values(G57_FILES)) {
      out[rel] = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    }
    return out;
  }

  const liveCases = [
    [
      "#1649 sanitize.go drops %XX percent-encoded delimiter skip",
      G57_FILES.redactSanitize,
      (s) =>
        mustReplace(
          s,
          /if input\[i\] == '%' && i\+2 < len\(input\) &&[\s\S]*?continue\s*\}/,
          "",
        ),
      "#1649",
    ],
    [
      "#1649 sanitize.go drops pat_ prefix in tokenLabel",
      G57_FILES.redactSanitize,
      (s) => mustReplace(s, ' || strings.HasPrefix(token, "pat_")', ""),
      "#1649",
    ],
    [
      "#1648 provider_prepare.go drops host_memory_pressure resident eviction",
      G57_FILES.providerPrepare,
      (s) =>
        mustReplace(
          s,
          '_, _ = native.EvictIdleResidents("host_memory_pressure")',
          "_ = cancelSource",
        ),
      "#1648",
    ],
    [
      "#1651 protected-output.ts gates O_NOFOLLOW behind !options.force",
      G57_FILES.protectedOutput,
      (s) =>
        mustReplace(
          s,
          "(constants.O_NOFOLLOW ?? 0)",
          "(!options.force ? (constants.O_NOFOLLOW ?? 0) : 0)",
        ),
      "#1651",
    ],
    [
      "#1651 wiki-vault.ts drops rejectSymlinkAncestors in writeFileAtomic",
      G57_FILES.wikiVault,
      (s) =>
        mustReplace(
          s,
          "rejectSymlinkAncestors: true,",
          "rejectSymlinkAncestors: false,",
        ),
      "#1651",
    ],
    [
      "#1651 wiki-sync-commands.ts drops assertPublicDirectory before manifest write",
      G57_FILES.wikiSync,
      (s) =>
        mustReplace(
          s,
          /await assertPublicDirectory\(rawDir, context\.cwd, \{\s*rejectSymlinkAncestors: true,\s*create: true,\s*\}\);/,
          "",
        ),
      "#1651",
    ],
    [
      "#1651 connector-figma.ts creates raw input.output dir instead of canonicalPath",
      G57_FILES.connectorFigma,
      (s) =>
        mustReplace(
          s,
          "await mkdir(targetDir.canonicalPath, { mode: 0o700 });",
          "await mkdir(String(input.output), { mode: 0o700 });",
        ),
      "#1651",
    ],
    [
      "#1648 window-manager.ts drops deferBackendNavigation guard in showUpdatingProgress",
      G57_FILES.windowManager,
      (s) => mustReplace(s, "if (this.deferBackendNavigation) return;", ""),
      "#1648",
    ],
    [
      "#1648 deferred-upgrade-wiring.ts drops reconcileMovedBackendOrigin in commitDeferredSeed catch",
      G57_FILES.deferredUpgrade,
      (s) =>
        mustReplace(
          s,
          /commitDeferredSeed: async \(targetVersion\) => \{\s*try \{\s*await options\.bundleStore\.commitDeferredSeed\(targetVersion\);\s*\} catch \(error\) \{\s*await reconcileMovedBackendOrigin\(\);\s*throw error;\s*\}\s*\}/,
          "commitDeferredSeed: async (targetVersion) => { await options.bundleStore.commitDeferredSeed(targetVersion); }",
        ),
      "#1648",
    ],
    [
      "#1185 watermark_tools.go reverts htmlTagHintPattern to closed tag allowlist",
      G57_FILES.watermarkTools,
      (s) =>
        mustReplace(
          s,
          /var htmlTagHintPattern = regexp\.MustCompile\([^)]+\)/,
          "var htmlTagHintPattern = regexp.MustCompile(`(?i)</?(html|head|body|div|p|span)>`)",
        ),
      "#1185",
    ],
    [
      "#1185 watermark_verify.go weakens verifyTopLevelHTMLWatermark || to &&",
      G57_FILES.watermarkVerify,
      (s) =>
        mustReplace(
          s,
          "if bodyNode == nil || !hasSafeWatermarkContext(doc, bodyNode)",
          "if bodyNode == nil && !hasSafeWatermarkContext(doc, bodyNode)",
        ),
      "#1185",
    ],
    [
      "#1185 watermark.go drops verifyTopLevelHTMLWatermark check when suffix != ''",
      G57_FILES.watermark,
      (s) =>
        mustReplace(
          s,
          '(suffix == "" || verifyTopLevelHTMLWatermark(trimmed, watermarkBlock, footer))',
          "true",
        ),
      "#1185",
    ],
    [
      "#1512 autoreview_lingerx.go drops shell quote chars from ContainsAny",
      G57_FILES.teamhubAutoReview,
      (s) =>
        mustReplace(
          s,
          `|;&<>` + "`" + `$\\n\\r(){}\\\\'\\"*?[`,
          `|;&<>` + "`" + `$\\n\\r(){}\\\\`,
        ),
      "#1512",
    ],
    [
      "#1512 autoreview_lingerx.go drops clustered pytest -ocp check",
      G57_FILES.teamhubAutoReview,
      (s) =>
        mustReplace(
          s,
          'strings.ContainsAny(flagPart[1:], "ocp")',
          'flagPart == "-o"',
        ),
      "#1512",
    ],
    [
      "#1491 leak_guard_unicode.go skips non-ASCII when '&' is absent",
      G57_FILES.leakUnicode,
      (s) =>
        mustReplace(
          s,
          "if strings.IndexByte(s, '&') < 0 && isPureASCII(s)",
          "if strings.IndexByte(s, '&') < 0",
        ),
      "#1491",
    ],
    [
      "#1491 leak_guard.go stops running pat.mixed on mixedView",
      G57_FILES.leakGuard,
      (s) =>
        mustReplace(
          s,
          "recordHits(pat.mixed.FindAllString(mixedView, -1))",
          "_ = mixedView",
        ),
      "#1491",
    ],
    [
      "#1510 reviewer.go re-gates autoReviewForcesAsk on Hint != nil",
      G57_FILES.permReviewer,
      (s) =>
        mustReplace(
          s,
          "autoReviewForcesAsk := hasAutoReview && autoReviewOutcome.Decision == AutoReviewAsk",
          "autoReviewForcesAsk := hasAutoReview && autoReviewOutcome.Decision == AutoReviewAsk && autoReviewOutcome.Hint != nil",
        ),
      "#1510",
    ],
    [
      "#1510 reviewer.go drops !autoReviewForcesAsk on GUI reuse shortcut",
      G57_FILES.permReviewer,
      (s) =>
        mustReplace(
          s,
          "if !perAppComputerGate && !autoReviewForcesAsk && reusable && r.reused(reuseKey)",
          "if !perAppComputerGate && reusable && r.reused(reuseKey)",
        ),
      "#1510",
    ],
    [
      "#1510 shell.go drops quote normalization in SystemPrivacyUI",
      G57_FILES.permShell,
      (s) =>
        mustReplace(
          s,
          "command = privacyCommandQuotes.Replace(raw)",
          "command = raw",
        ),
      "#1510",
    ],
    [
      "#1510 heuristics.go drops dispatchShellRe from classifyShell",
      G57_FILES.autoHeuristics,
      (s) =>
        mustReplace(
          s,
          "if matchesAny(executingShellRe) || matchesAny(dispatchShellRe)",
          "if matchesAny(executingShellRe)",
        ),
      "#1510",
    ],
    [
      "#1544 memory.go drops backslash from ScrubString fast-path",
      G57_FILES.vaultMemory,
      (s) =>
        mustReplace(
          s,
          'if !strings.ContainsAny(out, "%&\\\\")',
          'if !strings.ContainsAny(out, "%&")',
        ),
      "#1544",
    ],
    [
      "#1543 evidence.go allows duplicate ### Page header",
      G57_FILES.evidence,
      (s) =>
        mustReplace(
          s,
          'if seenPage {\n\t\t\t\treturn ""\n\t\t\t}',
          "_ = seenPage",
        ),
      "#1543",
    ],
    [
      "#1543 credential_vault.go skips non-password fields in vaultFillCall",
      G57_FILES.credentialVault,
      (s) =>
        mustReplace(
          s,
          "for _, f := range params.Fields {",
          "for _, f := range params.Fields {\n\t\tif !requiresPasswordInputDOM(f.Field) { continue }",
        ),
      "#1543",
    ],
    [
      "#1525 open_kitchen_profiles.go skips checkOfflineSharedStorage before deletion",
      G57_FILES.openKitchenProfiles,
      (s) =>
        mustReplace(
          s,
          "if err := checkOfflineSharedStorage(ctx, root); err != nil {\n\t\treturn err\n\t}",
          "",
        ),
      "#1525",
    ],
    [
      "#1361 context-executor.ts clears #providerReady AFTER activated.deactivate()",
      G57_FILES.contextExec,
      (s) =>
        mustReplace(
          s,
          "this.#providerReady = false;\n    try {\n      await activated.deactivate();",
          "try {\n      await activated.deactivate();\n      this.#providerReady = false;",
        ),
      "#1361",
    ],
    [
      "#1361 runtime-recovery-coordinator.ts throws unreleased without failBlockedRuns",
      G57_FILES.recoveryCoord,
      (s) =>
        mustReplace(
          s,
          "if (unreleased) return rejectUnreleased(unreleased);",
          "if (unreleased) throw unreleased;",
        ),
      "#1361",
    ],
    [
      "G57-1 (#1714) hasSafeWatermarkContext returns true instead of false on style/sheet",
      G57_FILES.watermarkVerify,
      (s) =>
        mustReplace(
          s,
          `case "hidden", "style", "inert", "aria-hidden":\n\t\t\t\treturn false`,
          `case "hidden", "style", "inert", "aria-hidden":\n\t\t\t\treturn true`,
        ),
      "#1185",
    ],
    [
      "G57-2 (#1714) protected-output empties !isWithinBase throw and spoofs void O_NOFOLLOW",
      G57_FILES.protectedOutput,
      (s) =>
        mustReplace(
          mustReplace(
            s,
            /if \(!isWithinBase\(rootDir\.canonicalPath, parentDir\.canonicalPath\)\) \{[\s\S]*?\}/,
            "if (!isWithinBase(rootDir.canonicalPath, parentDir.canonicalPath)) {}",
          ),
          "(constants.O_NOFOLLOW ?? 0);",
          "0;\n  void constants.O_NOFOLLOW;",
        ),
      "#1651",
    ],
    [
      "G57-10 (#1714) connector-figma adds unguarded mkdir(rawDir) after assertPublicDirectory",
      G57_FILES.connectorFigma,
      (s) =>
        mustReplace(
          s,
          "await mkdir(targetDir.canonicalPath, { mode: 0o700 });",
          "await mkdir(targetDir.canonicalPath, { mode: 0o700 });\n    await mkdir(String(input.output), { mode: 0o700 });",
        ),
      "#1651",
    ],
    [
      "G57-3 (#1714) credential_vault empties !sameVaultOrigin branch body in vaultFillCall",
      G57_FILES.credentialVault,
      (s) =>
        mustReplace(
          s,
          /if !sameVaultOrigin\(liveURL, evalURL\) \{\s*return nil, errors\.New\("VAULT_DOMAIN_MISMATCH: active browser page origin changed during target verification"\)\s*\}/,
          "if !sameVaultOrigin(liveURL, evalURL) {}",
        ),
      "#1543",
    ],
    [
      "G57-5 (#1714) reviewer.go reassigns autoReviewForcesAsk = false after declaration",
      G57_FILES.permReviewer,
      (s) =>
        mustReplace(
          s,
          "autoReviewForcesAsk := hasAutoReview && autoReviewOutcome.Decision == AutoReviewAsk",
          "autoReviewForcesAsk := hasAutoReview && autoReviewOutcome.Decision == AutoReviewAsk\n\tautoReviewForcesAsk = false",
        ),
      "#1510",
    ],
    [
      "G57-9 (#1714) context-executor resets this.#providerReady = true inside catch",
      G57_FILES.contextExec,
      (s) =>
        mustReplace(
          s,
          "new ContextRuntimeCleanupError([error]);\n      failures.push(error);",
          "new ContextRuntimeCleanupError([error]);\n      this.#providerReady = true;\n      failures.push(error);",
        ),
      "#1361",
    ],
  ];

  for (const [label, rel, mutate, expectedSubstr] of liveCases) {
    test(`catches live regression: ${label}`, () => {
      const live = loadLive();
      live[rel] = mutate(live[rel]);
      withTempRepo(live, (dir) => {
        const res = checkGuard57(dir);
        assert.equal(res.ok, false, `expected guard failure for: ${label}`);
        assert.equal(
          res.violations.length,
          1,
          `expected 1 violation for ${label}, got: ${res.violations.join(" | ")}`,
        );
        assert.ok(
          res.violations[0].includes(expectedSubstr),
          `expected "${expectedSubstr}" in "${res.violations[0]}"`,
        );
      });
    });
  }
});
