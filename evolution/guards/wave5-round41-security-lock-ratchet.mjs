#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchet for Guard 57 (Round 41 security & correctness hardening lock, PRs #1659, #1661, #1664):
// - Local Daemon Provider Redaction & Memory-Pressure Eviction (#1649, #1648 — PR #1659):
//   * sanitize.go skips %XX URL delimiters, handles quoted Bearer/Basic and bracketed/escaped credential assignments, and labels sk_test_/rk_test_/pat_
//   * provider_prepare.go records cancelSource and evicts freshly parked residents on host_memory_pressure cancellation
// - TeamHub CLI Protected Output & Symlink Guards (#1651 — PR #1659):
//   * protected-output.ts exports assertPublicDirectory and writeProtectedFileNoFollow with realpath, O_NOFOLLOW, and symlink rejection
//   * wiki-vault.ts, wiki-garden-bundle.ts, wiki-sync-commands.ts, connector-figma.ts, connector-media.ts enforce protected output boundaries
// - Desktop Deferred Upgrade Recovery (#1648 — PR #1659):
//   * window-manager.ts guards showUpdatingProgress() with this.deferBackendNavigation
//   * deferred-upgrade-wiring.ts reconciles moved backendOrigin on catch in all 3 upgrade stages and preserves unconsumed origin
// - TeamHub Outbound Email Attribution Hardening (#1185 — PR #1661):
//   * watermark_tools.go uses generic ASCII HTML tag detection (no closed allowlist) while excluding angle-bracket emails
//   * watermark_verify.go & watermark.go enforce hasSafeWatermarkContext, strip stylesheets on repair, and verify full doc when suffix != ""
// - TeamHub Remembered Approval Hardening (#1512 — PR #1661):
//   * autoreview_lingerx.go blocks shell quotes/globs, non-list git branch mutations, clustered pytest -ocp, go profile flags, and normalized sensitive paths
// - TeamHub TeamBot Unicode / HTML Entity Leak Guard (#1491 — PR #1661):
//   * leak_guard_unicode.go, leak_guard_patterns.go, and leak_guard.go fold NFKC per-code-point with byte offset maps and compile mixed-gap RE2 patterns
// - Local Daemon Permission Reviewer & AutoReview Heuristics (#1510 — PR #1664):
//   * reviewer.go honors AutoReviewAsk unconditionally across ReadOnly, ShellAllow, and GUIReuse shortcuts, and enforces SystemPrivacyUI
//   * shell.go strips quotes/backslashes before SystemPrivacyUI checks; heuristics.go catches dispatchShellRe and connectedDeleteRe
// - Credential Vault Echo Redaction & Live-Origin Fill Enforcement (#1544, #1543 — PR #1664):
//   * memory.go redacts Base64, HTML5 named entities, and JS/JSON backslash escapes
//   * evidence.go joins all MCP text blocks and rejects duplicate Page headers/URLs; credential_vault.go verifies live origin on all 3 fill paths
// - OpenKitchen Offline Sign-Out Fail-Closed on Shared Storage (#1525 — PR #1664):
//   * open_kitchen_profiles.go discovers .sst/Session Storage/Service Worker and fails closed before cookie deletion when shared storage is present
// - Node-Services Runtime Teardown & Blocked Run Settlement (#1361 — PR #1664):
//   * context-executor.ts clears #providerReady before deactivate(), allows idle cleanup retry, and wires failBlockedRuns
//   * runtime-recovery-coordinator.ts calls rejectUnreleased (await failBlockedRuns) on all 3 unreleased-runtime paths

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  readBalancedBraces,
  readTsMethodBlock,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG57 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  goStringLiteralPattern,
  loadSourceFiles,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";
import {
  hasLiveGoIf,
  hasLiveTsIf,
  hasTopLevelDisjunct,
} from "./wave5-round40-security-lock-ratchet.mjs";

function liveGoFn(src, name) {
  const fn = readGoFnBlock(stripGoSourceComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function liveTsFn(src, name) {
  const fn = extractTsFnG57(stripCStyleComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function liveTsMethod(src, name) {
  const fn = readTsMethodBlock(stripCStyleComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function verifyProviderRedactionAndPrewarmLocks(loaded) {
  const violations = [];
  const san = stripGoSourceComments(loaded.redactSanitize);
  const textFn = liveGoFn(san, "Text");
  const tokenLabelFn = liveGoFn(san, "tokenLabel");
  const openBracketFn = liveGoFn(san, "matchOpenBracket");
  const closeBracketFn = liveGoFn(san, "matchCloseBracket");

  const hasPercentSkip = hasLiveGoIf(
    textFn,
    (c) => {
      const conj = splitTopLevelOp(unwrapOuterParens(c), "&&");
      return (
        conj.some((p) => /input\s*\[\s*i\s*\]\s*==\s*'%'/.test(p)) &&
        conj.some((p) =>
          /isHexByte\s*\(\s*input\s*\[\s*i\s*\+\s*1\s*\]\s*\)/.test(p),
        ) &&
        conj.some((p) =>
          /isHexByte\s*\(\s*input\s*\[\s*i\s*\+\s*2\s*\]\s*\)/.test(p),
        )
      );
    },
    (b) => /\bi\s*\+=\s*3\b/.test(b) && /\bcontinue\b/.test(b),
  );
  const bearerIdx = textFn.search(/EqualFold\s*\(\s*atom\s*,\s*"Bearer"\s*\)/);
  const credIdx = textFn.search(/\bcredentialName\s*\(\s*atom\s*\)/);
  const bearerBlock =
    bearerIdx >= 0 && credIdx > bearerIdx
      ? textFn.slice(bearerIdx, credIdx)
      : "";
  const credBlock = credIdx >= 0 ? textFn.slice(credIdx) : "";
  const hasQuotedBearer =
    /\bquotePrefix\s*\(/.test(bearerBlock) &&
    /\bquotedValue\s*\(/.test(bearerBlock);
  const hasBracketedCred =
    /\bskipBracketSuffixes\s*\(/.test(credBlock) &&
    /\bquotePrefix\s*\(/.test(credBlock) &&
    /\bquotedValue\s*\(/.test(credBlock);
  const hasEncodedBrackets =
    /==\s*'%'/.test(openBracketFn) &&
    /'B'/.test(openBracketFn) &&
    /==\s*'%'/.test(closeBracketFn) &&
    /'D'/.test(closeBracketFn);
  const hasStripeAndPatPrefixes =
    hasLiveGoIf(
      tokenLabelFn,
      (c) =>
        splitTopLevelOp(unwrapOuterParens(c), "&&").some(
          (p) =>
            hasTopLevelDisjunct(
              p,
              (d) =>
                !/&&/.test(d) &&
                /strings\.HasPrefix\s*\(\s*token\s*,\s*"sk_test_"\s*\)/.test(d),
            ) &&
            hasTopLevelDisjunct(
              p,
              (d) =>
                !/&&/.test(d) &&
                /strings\.HasPrefix\s*\(\s*token\s*,\s*"rk_test_"\s*\)/.test(d),
            ),
        ),
      (b) => /REDACTED STRIPE KEY/.test(b),
    ) &&
    hasLiveGoIf(
      tokenLabelFn,
      (c) =>
        splitTopLevelOp(unwrapOuterParens(c), "&&").some((p) =>
          hasTopLevelDisjunct(
            p,
            (d) =>
              !/&&/.test(d) &&
              /strings\.HasPrefix\s*\(\s*token\s*,\s*"pat_"\s*\)/.test(d),
          ),
        ),
      (b) => /REDACTED API KEY/.test(b),
    );
  if (
    !hasPercentSkip ||
    !hasQuotedBearer ||
    !hasBracketedCred ||
    !hasEncodedBrackets ||
    !hasStripeAndPatPrefixes
  ) {
    violations.push(
      "provider/redact/sanitize.go must skip %XX delimiters, redact quoted Bearer/Basic and bracketed/escaped credentials, and label sk_test_/rk_test_/pat_ (#1649).",
    );
  }

  const runPrep = liveGoFn(loaded.providerPrepare, "runProviderPrepare");
  const cancelPrep = liveGoFn(loaded.providerPrepare, "cancelProviderPrepares");
  const evictsOnPressure =
    /\bentry\.cancelSource\s*=\s*source\b/.test(cancelPrep) &&
    hasLiveGoIf(
      runPrep,
      (c) => {
        const conj = splitTopLevelOp(unwrapOuterParens(c), "&&");
        return (
          conj.some((p) =>
            /cancelSource\s*==\s*"host_memory_pressure"/.test(p),
          ) && conj.some((p) => /outcome\s*==\s*"ready"/.test(p))
        );
      },
      (b) =>
        /native\.EvictIdleResidents\s*\(\s*"host_memory_pressure"\s*\)/.test(b),
    );
  if (!evictsOnPressure) {
    violations.push(
      "daemon/provider_prepare.go must record cancelSource and evict newly parked residents when host_memory_pressure cancels an in-flight prewarm (#1648).",
    );
  }
  return violations;
}

function verifyTeamHubCliWikiAndConnectorProtectedOutput(loaded) {
  const violations = [];
  const assertDirFn = liveTsFn(loaded.protectedOutput, "assertPublicDirectory");
  const writeNoFollowFn = liveTsFn(
    loaded.protectedOutput,
    "writeProtectedFileNoFollow",
  );
  const assertDirHardened =
    /\bassertOutputSegments\s*\(\s*dirPath\s*\)/.test(assertDirFn) &&
    /\bassertOutputSegments\s*\(\s*resolved\s*\)/.test(assertDirFn) &&
    /\brealpath\s*\(/.test(assertDirFn) &&
    /\bassertOutputSegments\s*\(\s*canonical\s*\)/.test(assertDirFn) &&
    /\bassertNoSymlinkPathSegments\s*\(/.test(assertDirFn) &&
    /\bmkdir\s*\([^)]*recursive\s*:\s*false/.test(assertDirFn) &&
    /\blstat\s*\(/.test(assertDirFn) &&
    /\.isSymbolicLink\s*\(\s*\)/.test(assertDirFn);
  const openFlagsExpr =
    /\bconst\s+openFlags\s*=\s*([^;]+);/.exec(writeNoFollowFn)?.[1] ?? "";
  const writeNoFollowHardened =
    /\bassertPublicDirectory\s*\(/.test(writeNoFollowFn) &&
    hasLiveTsIf(
      writeNoFollowFn,
      (c) =>
        /!\s*isWithinBase\s*\(\s*rootDir\.canonicalPath\s*,\s*parentDir\.canonicalPath\s*\)/.test(
          unwrapOuterParens(c),
        ),
      (b) => /\bthrow\b/.test(b),
    ) &&
    /\bassertOutputSegments\s*\(\s*canonicalTarget\s*\)/.test(
      writeNoFollowFn,
    ) &&
    /\binspectOutput\s*\(\s*canonicalTarget\s*\)/.test(writeNoFollowFn) &&
    /\bconstants\.O_NOFOLLOW\b/.test(openFlagsExpr) &&
    !/\?\s*[^:]*O_NOFOLLOW|:\s*[^;\n]*O_NOFOLLOW/.test(openFlagsExpr) &&
    /\bopen\s*\(\s*canonicalTarget\s*,\s*openFlags\b/.test(writeNoFollowFn);
  if (!assertDirHardened || !writeNoFollowHardened) {
    violations.push(
      "teamhub-cli protected-output.ts must enforce canonical segment, symlink-ancestor, and unconditional O_NOFOLLOW checks in assertPublicDirectory and writeProtectedFileNoFollow (#1651).",
    );
  }

  const vaultWriteFn = liveTsFn(loaded.wikiVault, "writeFileAtomic");
  const gardenWriteFn = liveTsFn(loaded.wikiGarden, "writeGardenFileNoFollow");
  const vaultStripped = stripCStyleComments(loaded.wikiVault);
  const syncStripped = stripDeadFalseBranches(
    stripCStyleComments(loaded.wikiSync),
  );
  const syncAssertCount = (
    syncStripped.match(/\bassertPublicDirectory\s*\(/g) ?? []
  ).length;
  const wikiProtected =
    /\bwriteProtectedFileNoFollow\s*\(/.test(vaultWriteFn) &&
    /rejectSymlinkAncestors\s*:\s*true/.test(vaultWriteFn) &&
    !/\b(?:mkdir|writeFile)\s*\(/.test(vaultStripped) &&
    /\bwriteProtectedFileNoFollow\s*\(/.test(gardenWriteFn) &&
    /rejectSymlinkAncestors\s*:\s*true/.test(gardenWriteFn) &&
    syncAssertCount >= 4 &&
    /\bassertOutputSegments\s*\(\s*rawOutput\s*\)/.test(syncStripped) &&
    !/\bmkdir\s*\(/.test(syncStripped);
  if (!wikiProtected) {
    violations.push(
      "teamhub-cli wiki-vault.ts, wiki-garden-bundle.ts, and wiki-sync-commands.ts must route all writes and dirs through protected-output without raw mkdir/writeFile (#1651).",
    );
  }

  const figmaLive = stripDeadFalseBranches(
    stripCStyleComments(loaded.connectorFigma),
  );
  const mediaLive = stripDeadFalseBranches(
    stripCStyleComments(loaded.connectorMedia),
  );
  const allMkdirCanonicalAfterAssert = (src) => {
    const assertIdx = src.search(/\bassertPublicDirectory\s*\(/);
    if (assertIdx < 0) return false;
    const calls = [...src.matchAll(/\bmkdir\s*\(([^,\n)]+)/g)];
    return (
      calls.length > 0 &&
      calls.every(
        (m) => m.index > assertIdx && /\btargetDir\.canonicalPath\b/.test(m[1]),
      )
    );
  };
  const connectorsProtected =
    allMkdirCanonicalAfterAssert(figmaLive) &&
    allMkdirCanonicalAfterAssert(mediaLive);
  if (!connectorsProtected) {
    violations.push(
      "teamhub-cli connector-figma.ts and connector-media.ts must validate multi-file output dirs via assertPublicDirectory before mkdir(targetDir.canonicalPath) (#1651).",
    );
  }
  return violations;
}

function verifyDesktopDeferredUpgradeRecovery(loaded) {
  const violations = [];
  const progressMethod = liveTsMethod(
    loaded.windowManager,
    "showUpdatingProgress",
  );
  const guardsProgress = hasLiveTsIf(
    progressMethod,
    (c) => /^\s*this\.deferBackendNavigation\s*$/.test(unwrapOuterParens(c)),
    (b) => /\breturn\b/.test(b),
  );
  const coordFn = liveTsFn(
    loaded.deferredUpgrade,
    "createDesktopDeferredUpgradeCoordinator",
  );
  const reconcileCalls = (
    coordFn.match(/\bawait\s+reconcileMovedBackendOrigin\s*\(\s*\)/g) ?? []
  ).length;
  const preservesOrigin =
    /\breloadForBackendUpgrade\s*\(\s*windows\s*,\s*origin\s*\)/.test(
      coordFn,
    ) &&
    /backendOrigin\s*!==\s*windows\.backendUpgrade\.currentOrigin\s*\(\s*\)/.test(
      coordFn,
    ) &&
    reconcileCalls >= 3 &&
    /const\s+pendingOrigin\s*=\s*backendOrigin\b/.test(coordFn);
  if (!guardsProgress || !preservesOrigin) {
    violations.push(
      "desktop window-manager.ts and deferred-upgrade-wiring.ts must guard showUpdatingProgress with deferBackendNavigation and reconcile moved backendOrigin across all 3 catch blocks (#1648).",
    );
  }
  return violations;
}

function verifyTeamHubEmailWatermarkHardening(loaded) {
  const violations = [];
  const toolsSrc = stripGoSourceComments(loaded.watermarkTools);
  const tagLine =
    /var\s+htmlTagHintPattern\s*=\s*regexp\.MustCompile\(([^)]+)\)/.exec(
      toolsSrc,
    )?.[1] ?? "";
  const genericTagHint =
    tagLine.includes("[A-Za-z]") &&
    tagLine.includes("[^@") &&
    !tagLine.includes("html|head|body|div|p|span");

  const safeCtxFn = liveGoFn(loaded.watermarkVerify, "hasSafeWatermarkContext");
  const sheetFn = liveGoFn(loaded.watermarkVerify, "isDocumentStylesheet");
  const verifyFn = liveGoFn(
    loaded.watermarkVerify,
    "verifyTopLevelHTMLWatermark",
  );
  const repairFn = liveGoFn(
    loaded.watermarkVerify,
    "renderSanitizedHTMLBodyWithWatermark",
  );
  const appendFn = liveGoFn(loaded.watermark, "AppendHTMLAttributionWatermark");
  const tailFn = liveGoFn(loaded.watermark, "hasVisibleTopLevelTailWatermark");
  const paraFn = liveGoFn(loaded.watermark, "isMatchingAttributionParagraph");

  const rejectsRootStyleAndSheets =
    hasLiveGoIf(
      safeCtxFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) => !/&&/.test(d) && /^body\.Namespace\s*!=\s*""$/.test(d),
        ),
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    ["hidden", "style", "inert", "aria-hidden"].every((attr) =>
      new RegExp(goStringLiteralPattern(attr)).test(safeCtxFn),
    ) &&
    /\bcase\s+"hidden"[\s\S]*?"aria-hidden"\s*:\s*return\s+false\b/.test(
      safeCtxFn,
    ) &&
    /\bdoc\.Descendants\s*\(\s*\)/.test(safeCtxFn) &&
    hasLiveGoIf(
      safeCtxFn,
      (c) => /\bisDocumentStylesheet\s*\(/.test(c),
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    /"style"/.test(sheetFn) &&
    /"link"/.test(sheetFn) &&
    /EqualFold\s*\([^,]+,\s*"stylesheet"\s*\)/.test(sheetFn);
  const checksSafeCtx = (fn) =>
    hasLiveGoIf(
      fn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) => !/&&/.test(d) && /^bodyNode\s*==\s*nil$/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /^!\s*hasSafeWatermarkContext\s*\(\s*doc\s*,\s*bodyNode\s*\)$/.test(
              d,
            ),
        ),
      (b) => /\breturn\s+false\b/.test(b),
    );
  const repairsSheetsAndDupTail =
    hasLiveGoIf(
      repairFn,
      (c) => /\bisDocumentStylesheet\s*\(/.test(c),
      (b) => /\.RemoveChild\s*\(/.test(b),
    ) &&
    hasLiveGoIf(
      repairFn,
      (c) => /\bisMatchingAttributionParagraph\s*\(/.test(c),
      (b) => /\bcontainer\.RemoveChild\s*\(/.test(b),
    );
  const verifiesSuffixOnRepeat = hasLiveGoIf(
    appendFn,
    (c) => {
      const conj = splitTopLevelOp(unwrapOuterParens(c), "&&");
      return (
        conj.some((p) => /\bhasVisibleTopLevelTailWatermark\s*\(/.test(p)) &&
        conj.some(
          (p) =>
            hasTopLevelDisjunct(
              p,
              (d) => !/&&/.test(d) && /^suffix\s*==\s*""$/.test(d),
            ) &&
            hasTopLevelDisjunct(
              p,
              (d) =>
                !/&&/.test(d) &&
                /\bverifyTopLevelHTMLWatermark\s*\(\s*trimmed\b/.test(d),
            ),
        )
      );
    },
    (b) => /\breturn\s+trimmed\b/.test(b),
  );
  const strictParagraph = hasLiveGoIf(
    paraFn,
    (c) =>
      hasTopLevelDisjunct(
        c,
        (d) => !/&&/.test(d) && /node\.Namespace\s*!=\s*""/.test(d),
      ) &&
      hasTopLevelDisjunct(
        c,
        (d) => !/&&/.test(d) && /len\s*\(\s*node\.Attr\s*\)\s*!=\s*2/.test(d),
      ),
    (b) => /\breturn\s+false\b/.test(b),
  );
  if (
    !genericTagHint ||
    !rejectsRootStyleAndSheets ||
    !checksSafeCtx(verifyFn) ||
    !checksSafeCtx(tailFn) ||
    !repairsSheetsAndDupTail ||
    !verifiesSuffixOnRepeat ||
    !strictParagraph
  ) {
    violations.push(
      "teamhub externalchannel watermark files must use generic HTML tag detection, enforce hasSafeWatermarkContext, strip stylesheets on repair, and verify full doc when suffix != '' (#1185).",
    );
  }
  return violations;
}

function verifyTeamHubRememberedApprovalsAndLeakGuard(loaded) {
  const violations = [];
  const classifyFn = liveGoFn(
    loaded.teamhubAutoReview,
    "classifyServerShellAction",
  );
  const dangerFlagFn = liveGoFn(
    loaded.teamhubAutoReview,
    "isDangerousShellFlag",
  );
  const sensPathFn = liveGoFn(
    loaded.teamhubAutoReview,
    "isSensitiveOrEscapingFilePath",
  );

  const blocksQuotesAndGlobs = hasLiveGoIf(
    classifyFn,
    (c) => {
      const m =
        /strings\.ContainsAny\s*\(\s*raw\s*,\s*"((?:\\.|[^"\\])*)"\s*\)/.exec(
          c,
        );
      if (!m) return false;
      const chars = m[1];
      return ["'", '\\"', "*", "?", "["].every((ch) => chars.includes(ch));
    },
    (b) => /"high"/.test(b),
  );
  const blocksGitBranchWrite = hasLiveGoIf(
    classifyFn,
    (c) => {
      const conj = splitTopLevelOp(unwrapOuterParens(c), "&&");
      return (
        conj.some((p) => /exe\s*==\s*"git"/.test(p)) &&
        conj.some((p) => /sub\s*==\s*"branch"/.test(p))
      );
    },
    (b) =>
      /"--show-current"/.test(b) && /\bdefault\s*:/.test(b) && /"high"/.test(b),
  );
  const blocksClusteredPytestAndGoProfile =
    /strings\.TrimPrefix\s*\(\s*compactFlag\s*,\s*"test\."\s*\)/.test(
      dangerFlagFn,
    ) &&
    ['"cpuprofile"', '"coverprofile"', '"outputdir"', '"pnpmfile"'].every((k) =>
      dangerFlagFn.includes(k),
    ) &&
    hasLiveGoIf(
      dangerFlagFn,
      (c) => {
        const conj = splitTopLevelOp(unwrapOuterParens(c), "&&");
        return (
          conj.some((p) =>
            /!\s*strings\.HasPrefix\s*\(\s*flagPart\s*,\s*"--"\s*\)/.test(p),
          ) &&
          conj.some((p) =>
            /strings\.ContainsAny\s*\(\s*flagPart\s*\[\s*1\s*:\s*\]\s*,\s*"ocp"\s*\)/.test(
              p,
            ),
          )
        );
      },
      (b) => /\breturn\s+true\b/.test(b),
    );
  const trimIdx = sensPathFn.search(
    /strings\.TrimRight\s*\(\s*seg\s*,\s*"\. "\s*\)/,
  );
  const joinIdx = sensPathFn.search(
    /strings\.Join\s*\(\s*segs\s*,\s*"\/"\s*\)/,
  );
  const normalizesSensitivePaths =
    trimIdx >= 0 &&
    joinIdx > trimIdx &&
    sensPathFn.includes('"/.github/workflows/"') &&
    ['".mcp.json"', '".claude"', '".codex"', '".husky"'].every((k) =>
      sensPathFn.includes(k),
    );
  if (
    !blocksQuotesAndGlobs ||
    !blocksGitBranchWrite ||
    !blocksClusteredPytestAndGoProfile ||
    !normalizesSensitivePaths
  ) {
    violations.push(
      "teamhub permissionreview/autoreview_lingerx.go must reject shell quoting/globs, non-list git branch ops, clustered pytest -ocp, go profile flags, and normalized sensitive config paths (#1512).",
    );
  }

  const invisFn = liveGoFn(loaded.leakUnicode, "isInvisibleFormatChar");
  const writeFoldFn = liveGoFn(loaded.leakUnicode, "writeFoldedGuardText");
  const mapDecodeFn = liveGoFn(
    loaded.leakUnicode,
    "decodeSpaceAndFormatHTMLEntitiesWithMap",
  );
  const guardPatFn = liveGoFn(loaded.leakPatterns, "newGuardPattern");
  const evalLeakFn = liveGoFn(loaded.leakGuard, "evaluatePublicChannelLeak");
  const replaceCIFn = liveGoFn(loaded.leakGuard, "replaceCaseInsensitive");

  const unicodeFoldingHardened =
    /unicode\.In\s*\(\s*r\s*,\s*unicode\.Mn\s*,\s*unicode\.Me\s*\)/.test(
      invisFn,
    ) &&
    ["\\u115f", "\\u3164", "\\u2800"].every((u) => invisFn.includes(u)) &&
    /norm\.NFKC\.String\s*\(/.test(writeFoldFn) &&
    /b\.WriteRune\s*\(\s*guardGap\s*\)/.test(writeFoldFn) &&
    hasLiveGoIf(
      mapDecodeFn,
      (c) => {
        const conj = splitTopLevelOp(unwrapOuterParens(c), "&&");
        return (
          conj.some((p) =>
            /strings\.IndexByte\s*\(\s*s\s*,\s*'&'\s*\)\s*<\s*0/.test(p),
          ) && conj.some((p) => /isPureASCII\s*\(\s*s\s*\)/.test(p))
        );
      },
      (b) => /\breturn\s+s\s*,\s*nil\s*,\s*nil\s*,\s*false\b/.test(b),
    ) &&
    /\bwriteFoldedGuardText\s*\(/.test(mapDecodeFn);
  const mixedRegexAndRedactionMap =
    /\bsyntax\.Parse\s*\(/.test(guardPatFn) &&
    /\bp\.mixed\s*,\s*_\s*=\s*regexp\.Compile\s*\(/.test(guardPatFn) &&
    hasLiveGoIf(
      evalLeakFn,
      (c) => {
        const conj = splitTopLevelOp(unwrapOuterParens(c), "&&");
        return (
          conj.some((p) => /pat\.mixed\s*!=\s*nil/.test(p)) &&
          conj.some((p) =>
            /strings\.ContainsRune\s*\(\s*mixedView\s*,\s*guardGap\s*\)/.test(
              p,
            ),
          )
        );
      },
      (b) => /pat\.mixed\.FindAllString\s*\(\s*mixedView\b/.test(b),
    ) &&
    /\bfoldGuardText\s*\(\s*needle\s*\)/.test(replaceCIFn) &&
    /\bdecodeSpaceAndFormatHTMLEntitiesWithMap\s*\(\s*original\s*\)/.test(
      replaceCIFn,
    ) &&
    /\borigStart\s*\[\s*start\s*\]/.test(replaceCIFn);
  if (!unicodeFoldingHardened || !mixedRegexAndRedactionMap) {
    violations.push(
      "teamhub teambot leak_guard files must fold NFKC/combining/filler runes with original byte offset maps and evaluate mixed-gap RE2 patterns (#1491).",
    );
  }
  return violations;
}

function verifyDaemonReviewerVaultAndOpenKitchen(loaded) {
  const violations = [];
  const reviewFn = liveGoFn(loaded.permReviewer, "Review");
  const askAssignMatch = /\bautoReviewForcesAsk\s*:=\s*([^\n;]+)/.exec(
    reviewFn,
  );
  const askAssign = askAssignMatch?.[1] ?? "";
  const afterAskAssign = askAssignMatch
    ? reviewFn.slice(askAssignMatch.index + askAssignMatch[0].length)
    : "";
  const askConj = splitTopLevelOp(unwrapOuterParens(askAssign), "&&");
  const unconditionalAsk =
    askConj.length === 2 &&
    askConj.some((p) => /^hasAutoReview$/.test(unwrapOuterParens(p))) &&
    askConj.some((p) =>
      /^autoReviewOutcome\.Decision\s*==\s*AutoReviewAsk$/.test(
        unwrapOuterParens(p),
      ),
    ) &&
    !/\bautoReviewForcesAsk\s*=(?!=)/.test(afterAskAssign);
  const askGuardsReadOnly = hasLiveGoIf(
    reviewFn,
    (c) =>
      splitTopLevelOp(unwrapOuterParens(c), "&&").some((p) =>
        /^!\s*autoReviewForcesAsk$/.test(unwrapOuterParens(p)),
      ),
    (b) => /\bReadOnlyLocalTool\s*\(/.test(b),
  );
  const askGuardsShellAllow = hasLiveGoIf(
    reviewFn,
    (c) => {
      const conj = splitTopLevelOp(unwrapOuterParens(c), "&&");
      return (
        conj.some((p) => /^shellInputValid$/.test(unwrapOuterParens(p))) &&
        conj.some((p) => /^!\s*autoReviewForcesAsk$/.test(unwrapOuterParens(p)))
      );
    },
    (b) => /\breturn\s+Verdict\s*\{\s*Decision\s*:\s*Allow\s*\}/.test(b),
  );
  const askGuardsGuiReuse = hasLiveGoIf(
    reviewFn,
    (c) => {
      const conj = splitTopLevelOp(unwrapOuterParens(c), "&&");
      return (
        conj.some((p) =>
          /^!\s*autoReviewForcesAsk$/.test(unwrapOuterParens(p)),
        ) &&
        conj.some((p) => /^reusable$/.test(unwrapOuterParens(p))) &&
        conj.some((p) =>
          /^r\.reused\s*\(\s*reuseKey\s*\)$/.test(unwrapOuterParens(p)),
        )
      );
    },
    (b) => /\breturn\s+Verdict\s*\{\s*Decision\s*:\s*Allow\s*\}/.test(b),
  );
  const privacyUI = liveGoFn(loaded.permShell, "SystemPrivacyUI");
  const privacyNormalized =
    /\bSystemPrivacyUI\s*\(\s*command\s*\)/.test(reviewFn) &&
    /\bSystemPrivacyUI\s*\(\s*d\.Text\s*\)/.test(reviewFn) &&
    /\bstrings\.ToLower\s*\(\s*command\s*\)/.test(privacyUI) &&
    /\bprivacyCommandQuotes\.Replace\s*\(\s*raw\s*\)/.test(privacyUI) &&
    hasLiveGoIf(
      privacyUI,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /tccutilCommand\.MatchString\s*\(\s*raw\s*\)/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /tccutilCommand\.MatchString\s*\(\s*command\s*\)/.test(d),
        ),
      (b) => /\breturn\s+true\b/.test(b),
    );
  const heurSrc = stripGoSourceComments(loaded.autoHeuristics);
  const classifyShellFn = liveGoFn(heurSrc, "classifyShell");
  const classifyConnFn = liveGoFn(heurSrc, "classifyConnectedApp");
  const heuristicsHardened =
    /\bdispatchShellRe\s*=\s*regexp\.MustCompile/.test(heurSrc) &&
    /\bconnectedDeleteRe\s*=\s*regexp\.MustCompile/.test(heurSrc) &&
    hasLiveGoIf(
      classifyShellFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /matchesAny\s*\(\s*destructiveShellRe\s*\)/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) && /matchesAny\s*\(\s*connectedDeleteRe\s*\)/.test(d),
        ),
      (b) => /"shell\.destructive_delete"/.test(b),
    ) &&
    hasLiveGoIf(
      classifyShellFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) && /matchesAny\s*\(\s*executingShellRe\s*\)/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) && /matchesAny\s*\(\s*dispatchShellRe\s*\)/.test(d),
        ),
      (b) => /"shell\.code_execution"/.test(b),
    ) &&
    /\bconnectedCLIRe\.MatchString\s*\(\s*combined\s*\)/.test(classifyConnFn);
  if (
    !unconditionalAsk ||
    !askGuardsReadOnly ||
    !askGuardsShellAllow ||
    !askGuardsGuiReuse ||
    !privacyNormalized ||
    !heuristicsHardened
  ) {
    violations.push(
      "daemon permission/reviewer.go, permission/shell.go, and autoreview/heuristics.go must honor AutoReviewAsk unconditionally, normalize privacy commands, and catch dispatch/connected-delete shells (#1510).",
    );
  }

  const memSrc = stripGoSourceComments(loaded.vaultMemory);
  const scrubVarFn = liveGoFn(memSrc, "collectScrubVariants");
  const scrubStrFn = liveGoFn(memSrc, "ScrubString");
  const scrubEncFn = liveGoFn(memSrc, "scrubEncodedEchoes");
  const memoryEchoHardened =
    /base64\.StdEncoding/.test(scrubVarFn) &&
    /base64\.URLEncoding/.test(scrubVarFn) &&
    /strings\.TrimRight\s*\(\s*encoded\s*,\s*"="\s*\)/.test(scrubVarFn) &&
    /strings\.ContainsAny\s*\(\s*out\s*,\s*"%&\\\\"\s*\)/.test(scrubStrFn) &&
    /encodedEcho\s*=\s*regexp\.MustCompile[\s\S]*?\[A-Za-z\]\[A-Za-z0-9\]\{1,31\}/.test(
      memSrc,
    ) &&
    /case\s*'\\\\'\s*:/.test(scrubEncFn) &&
    /strconv\.ParseUint\s*\(/.test(scrubEncFn) &&
    /json\.Unmarshal\s*\(/.test(scrubEncFn);

  const resultTextFn = liveGoFn(loaded.evidence, "browserResultText");
  const pageSecFn = liveGoFn(loaded.evidence, "extractStructuredPageSection");
  const evidenceHardened =
    /strings\.Join\s*\(\s*blocks\s*,\s*"\\n"\s*\)/.test(resultTextFn) &&
    hasLiveGoIf(
      pageSecFn,
      (c) => /^\s*seenPage\s*$/.test(unwrapOuterParens(c)),
      (b) => /\breturn\s+""/.test(b),
    ) &&
    hasLiveGoIf(
      pageSecFn,
      (c) =>
        /len\s*\(\s*pageURL\.FindAllStringIndex\s*\(\s*body\s*,\s*2\s*\)\s*\)\s*>\s*1/.test(
          c,
        ),
      (b) => /\breturn\s+""/.test(b),
    );

  const vaultSrc = stripGoSourceComments(loaded.credentialVault);
  const recordFilledFn = liveGoFn(vaultSrc, "recordVaultSecretFilled");
  const navClearFn = liveGoFn(
    vaultSrc,
    "maybeClearVaultScreenshotGuardOnNavigate",
  );
  const parseDomFn = liveGoFn(vaultSrc, "parseVaultTargetDOMCheck");
  const fillCallFn = liveGoFn(vaultSrc, "vaultFillCall");
  const placeholderFn = liveGoFn(vaultSrc, "resolveVaultPlaceholders");
  const secureFillFn = liveGoFn(vaultSrc, "ExecuteSecureFormFill");
  const checksUnconditionalFill = (fn) =>
    !/if\s+!\s*requiresPasswordInputDOM\b/.test(fn) &&
    !/if\s+requiresPasswordInputDOM\s*\([^)]*\)\s*\{/.test(fn) &&
    /\bverifyPasswordInputViaCaller\s*\(/.test(fn) &&
    hasLiveGoIf(
      fn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /^!\s*sameVaultOrigin\s*\(\s*liveURL\s*,\s*evalURL\s*\)$/.test(d),
        ),
      (b) => /\breturn\b/.test(b),
    );
  const vaultHardened =
    /\bop\.manager\.guardPooledVaultFill\s*\(\s*op\.spec\.AgentID\s*\)/.test(
      recordFilledFn,
    ) &&
    /\bpooledVaultGuards\.CompareAndDelete\s*\(/.test(navClearFn) &&
    /\bbrowserResultText\s*\(\s*result\s*\)/.test(parseDomFn) &&
    !/strings\.Index\s*\([^,]+,\s*"__lingerVaultTargetCheck"\s*\)/.test(
      parseDomFn,
    ) &&
    checksUnconditionalFill(fillCallFn) &&
    checksUnconditionalFill(placeholderFn) &&
    checksUnconditionalFill(secureFillFn) &&
    hasLiveGoIf(
      secureFillFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /!\s*sameVaultOrigin\s*\(\s*liveURL\s*,\s*evalURL\s*\)/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /!\s*credentialvault\.MatchDomain\s*\(\s*evalURL\s*,\s*targetDomain\s*\)/.test(
              d,
            ),
        ),
      (b) => /"domain_mismatch"/.test(b),
    );
  if (!memoryEchoHardened || !evidenceHardened || !vaultHardened) {
    violations.push(
      "daemon credentialvault/memory.go, localtools/evidence.go, and localtools/credential_vault.go must scrub Base64/HTML5/JS escapes, reject duplicate Page headers, share Agent screenshot guards, and verify live origin on all 3 fill paths (#1543/#1544).",
    );
  }

  const okpSrc = stripGoSourceComments(loaded.openKitchenProfiles);
  const clearSiteFn = liveGoFn(okpSrc, "ClearOpenKitchenSiteSession");
  const discoverFn = liveGoFn(okpSrc, "discoverProfileOriginsForDomain");
  const checkSharedFn = liveGoFn(okpSrc, "checkOfflineSharedStorage");
  const clearOfflineFn = liveGoFn(okpSrc, "clearOfflineProfileSiteStorage");
  const offlineLoopIdx = clearSiteFn.search(/\bm\.offlineProfileDirs\s*\(/);
  const offlineLoop =
    offlineLoopIdx >= 0 ? clearSiteFn.slice(offlineLoopIdx) : "";
  const storageCallIdx = offlineLoop.search(
    /\bclearOfflineProfileSiteStorage\s*\(/,
  );
  const cookieCallIdx = offlineLoop.search(
    /\bdeleteDomainFromSQLiteCookies\s*\(/,
  );
  const checkCallIdx = clearOfflineFn.search(
    /\bcheckOfflineSharedStorage\s*\(/,
  );
  const removeLoopIdx = clearOfflineFn.search(/"Default\/IndexedDB"/);
  const openKitchenFailClosed =
    [
      '"Default/Local Storage/leveldb"',
      '"Default/Session Storage"',
      '"Default/Service Worker"',
      '"Default/WebStorage"',
    ].every((d) => okpSrc.includes(d)) &&
    /\bsharedSiteStorageDirs\b/.test(discoverFn) &&
    /"Default\/Session Storage"/.test(discoverFn) &&
    /"\.sst"/.test(discoverFn) &&
    /\bsharedSiteStorageDirs\b/.test(checkSharedFn) &&
    hasLiveGoIf(
      checkSharedFn,
      (c) => /^!\s*entry\.IsDir\s*\(\s*\)$/.test(unwrapOuterParens(c)),
      (b) => /\breturn\s+errSharedSiteStorage\b/.test(b),
    ) &&
    checkCallIdx >= 0 &&
    removeLoopIdx > checkCallIdx &&
    storageCallIdx >= 0 &&
    cookieCallIdx > storageCallIdx &&
    /\bcontinue\b/.test(offlineLoop.slice(storageCallIdx, cookieCallIdx));
  if (!openKitchenFailClosed) {
    violations.push(
      "daemon localtools/open_kitchen_profiles.go must discover .sst/Session Storage/Service Worker and fail closed before cookie deletion when shared offline storage exists (#1525).",
    );
  }
  return violations;
}

function verifyNodeServicesTeardownAndBlockedSettlement(loaded) {
  const violations = [];
  const startMethod = liveTsMethod(loaded.contextExec, "#startRuntime");
  const idleMethod = liveTsMethod(loaded.contextExec, "trySuspendAfterIdle");
  const deactMethod = liveTsMethod(loaded.contextExec, "#performDeactivation");

  const clearIdx = deactMethod.search(/this\.#providerReady\s*=\s*false\b/);
  const deactAwaitIdx = deactMethod.search(
    /\bawait\s+activated\.deactivate\s*\(/,
  );
  const afterDeact = deactAwaitIdx >= 0 ? deactMethod.slice(deactAwaitIdx) : "";
  const catchRelIdx = afterDeact.search(/\bcatch\s*\(/);
  const catchBlock =
    catchRelIdx >= 0
      ? (readBalancedBraces(afterDeact, afterDeact.indexOf("{", catchRelIdx)) ??
        "")
      : "";
  const execHardened =
    /isProviderReady\s*:\s*\(\s*\)\s*=>\s*this\.isRuntimeReady\s*\(\s*\)/.test(
      startMethod,
    ) &&
    /failBlockedRuns\s*:\s*\(\s*\)\s*=>\s*this\.#failQueuedRuns\s*\(\s*\{\s*code\s*:\s*"cleanup_unconfirmed"\s*\}/.test(
      startMethod,
    ) &&
    /this\.#deactivationCleanupFailure\s*&&\s*!\s*this\.isBusy\s*\(\s*\)/.test(
      idleMethod,
    ) &&
    clearIdx >= 0 &&
    deactAwaitIdx > clearIdx &&
    !/this\.#providerReady\s*=\s*true\b/.test(deactMethod) &&
    /this\.#deactivationCleanupFailure\s*=/.test(catchBlock) &&
    !/if\s*\(\s*!\s*this\.#providerReady\s*\)/.test(catchBlock);

  const coordMethod = liveTsMethod(loaded.recoveryCoord, "coordinateStart");
  const rejectCount = (
    coordMethod.match(/\breturn\s+rejectUnreleased\s*\(/g) ?? []
  ).length;
  const coordHardened =
    /\bconst\s+rejectUnreleased\s*=\s*async\b/.test(coordMethod) &&
    /\bawait\s+params\.failBlockedRuns\s*\(\s*\)/.test(coordMethod) &&
    rejectCount >= 3 &&
    !/if\s*\(\s*unreleased(?:BeforePrepare)?\s*\)\s*throw\b/.test(coordMethod);
  if (!execHardened || !coordHardened) {
    violations.push(
      "node-services context-executor.ts and runtime-recovery-coordinator.ts must clear #providerReady before deactivate(), allow cleanup retries, and settle blocked queued runs with cleanup_unconfirmed on all 3 unreleased paths (#1361).",
    );
  }
  return violations;
}

export function checkRound41SecurityHardeningLock(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "round41-security-hardening-lock";
  const rels = {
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
    watermarkVerify:
      "apps/teamhub/internal/externalchannel/watermark_verify.go",
    teamhubAutoReview:
      "apps/teamhub/internal/permissionreview/autoreview_lingerx.go",
    leakGuard: "apps/teamhub/internal/teambot/leak_guard.go",
    leakPatterns: "apps/teamhub/internal/teambot/leak_guard_patterns.go",
    leakUnicode: "apps/teamhub/internal/teambot/leak_guard_unicode.go",
    permReviewer: "apps/computer/local-daemon/internal/permission/reviewer.go",
    permShell: "apps/computer/local-daemon/internal/permission/shell.go",
    autoHeuristics:
      "apps/computer/local-daemon/internal/autoreview/heuristics.go",
    vaultMemory:
      "apps/computer/local-daemon/internal/credentialvault/memory.go",
    credentialVault:
      "apps/computer/local-daemon/internal/linger/localtools/credential_vault.go",
    evidence:
      "apps/computer/local-daemon/internal/linger/localtools/evidence.go",
    openKitchenProfiles: path.posix.join(
      "apps/computer/local-daemon/internal/linger/localtools",
      "open_kitchen_profiles.go",
    ),
    contextExec: "apps/node-services/src/agent/executor/context-executor.ts",
    recoveryCoord:
      "apps/node-services/src/agent/executor/runtime-recovery-coordinator.ts",
  };
  const { missing, loaded } = loadSourceFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [
    ...verifyProviderRedactionAndPrewarmLocks(loaded),
    ...verifyTeamHubCliWikiAndConnectorProtectedOutput(loaded),
    ...verifyDesktopDeferredUpgradeRecovery(loaded),
    ...verifyTeamHubEmailWatermarkHardening(loaded),
    ...verifyTeamHubRememberedApprovalsAndLeakGuard(loaded),
    ...verifyDaemonReviewerVaultAndOpenKitchen(loaded),
    ...verifyNodeServicesTeardownAndBlockedSettlement(loaded),
  ].map((msg) => `[${guardId}] ${msg}`);

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      violationCount: violations.length,
    },
    violations,
    ratchetDownCandidates: [],
  };
}

function main() {
  const result = checkRound41SecurityHardeningLock();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${result.ok ? "PASS" : "FAIL"} ${result.id}\n`);
    for (const v of result.violations) {
      process.stderr.write(`  - ${v}\n`);
    }
  }
  process.exitCode = result.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
