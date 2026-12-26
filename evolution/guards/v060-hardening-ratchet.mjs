#!/usr/bin/env node
// Pure Node.js anti-regression ratchets for v0.6.0 security, privacy, and
// Unicode slice-safety hardening (#1113, #1118, #1120, #1121, #1124, #1125,
// #1129, #1130, #1131, #929, #1172, #1185).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(MODULE_DIR, "../..");
const BASELINE_FILE_DEFAULT = path.join(MODULE_DIR, "ratchet-baselines.json");

const GO_SCAN_ROOTS = ["apps", "services", "packages"];
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "vendor",
  ".worktrees",
]);

function normalizeSlash(rel) {
  return rel.split(path.sep).join("/");
}

function collectNonTestGoFiles(rootDir, baseDir, out = []) {
  if (!fs.existsSync(baseDir)) return out;
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(baseDir, entry.name);
    if (entry.isDirectory()) {
      collectNonTestGoFiles(rootDir, abs, out);
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".go") &&
      !entry.name.endsWith("_test.go")
    ) {
      out.push({ abs, rel: normalizeSlash(path.relative(rootDir, abs)) });
    }
  }
  return out;
}

function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractBraceSection(source, openBraceIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openBraceIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (quote === "`") {
        if (ch === "`") quote = null;
      } else if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIdx, i + 1);
    }
  }
  return null;
}

function hasGoByteOffsetUsage(block, ident) {
  const esc = escapeRegExp(ident);
  if (new RegExp(`\\b${esc}\\s*\\[`).test(block)) return true;
  if (
    new RegExp(
      `\\b(?:strings|bytes)\\.(?:Index|LastIndex|IndexAny|IndexByte|IndexFunc|IndexRune)\\(\\s*${esc}\\b`,
    ).test(block)
  ) {
    return true;
  }
  if (new RegExp(`\\brange\\s+${esc}\\b`).test(block)) return true;
  // Match len(ident) captured as a bound/index (e.g. n := len(s), i < len(s),
  // len(s)-1, len(s) > i) while ignoring simple emptiness/constant guards like
  // len(s) == 0 or len(s) > 0.
  return new RegExp(
    `(?::=|(?<![=!<>])=|[A-Za-z_]\\w*\\s*<=?)\\s*len\\(\\s*${esc}\\s*\\)|\\blen\\(\\s*${esc}\\s*\\)\\s*(?:[+-]|>=?\\s*[A-Za-z_])`,
  ).test(block);
}

function findGoCasefoldSliceHitsInSource(strippedGo) {
  const lines = strippedGo.split("\n");
  const hitLines = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.includes("ToLower") && !line.includes("ToUpper")) {
      continue;
    }

    // Collect the enclosing Go function body and its remainder after line i.
    let fnStart = i;
    while (fnStart > 0 && !/^func\s/.test(lines[fnStart])) {
      fnStart -= 1;
    }
    let fnEnd = i + 1;
    while (fnEnd < lines.length && !/^func\s/.test(lines[fnEnd])) {
      fnEnd += 1;
    }
    const fnBlock = lines.slice(fnStart, fnEnd).join("\n");
    const restBlock = lines.slice(i + 1, fnEnd).join("\n");

    // Pattern A (lower -> orig, inline): strings|bytes.Index* on
    // strings|bytes.To(Lower|Upper)(origExpr) whose offset slices origExpr.
    const inlineMatch = line.match(
      /\b([A-Za-z_]\w*)\s*:?=\s*(?:strings|bytes)\.(?:Index|LastIndex|IndexAny|IndexByte|IndexFunc|IndexRune)\s*\(\s*(?:strings|bytes)\.To(?:Lower|Upper)\(\s*([A-Za-z_]\w*)\b/,
    );
    if (inlineMatch) {
      const origIdent = inlineMatch[2];
      const sliceRe = new RegExp(`\\b${escapeRegExp(origIdent)}\\s*\\[`);
      const sameLineAfter = line.slice(
        inlineMatch.index + inlineMatch[0].length,
      );
      if (sliceRe.test(sameLineAfter) || sliceRe.test(restBlock)) {
        hitLines.add(i + 1);
        continue;
      }
    }

    // Pattern B (orig -> lower, inline, #1185): direct slice/index of
    // strings|bytes.To(Lower|Upper)(origVar)[...] in a function that derives
    // byte offsets from origVar.
    const inlineFoldSliceMatch = line.match(
      /(?:strings|bytes)\.To(?:Lower|Upper)\(\s*([A-Za-z_]\w*)\s*\)\s*\[/,
    );
    if (inlineFoldSliceMatch) {
      const origIdent = inlineFoldSliceMatch[1];
      if (hasGoByteOffsetUsage(fnBlock, origIdent)) {
        hitLines.add(i + 1);
        continue;
      }
    }

    // Pattern C & D (bidirectional variable form):
    // lowerVar := strings|bytes.To(Lower|Upper)(origVar)
    const varMatch = line.match(
      /\b([A-Za-z_]\w*)\s*:?=\s*(?:strings|bytes)\.To(?:Lower|Upper)\(\s*([A-Za-z_]\w*)\s*\)/,
    );
    if (varMatch) {
      const lowerIdent = varMatch[1];
      const origIdent = varMatch[2];
      if (lowerIdent === origIdent) continue;
      const lowerEsc = escapeRegExp(lowerIdent);
      const origEsc = escapeRegExp(origIdent);

      // Direction 1 (lower -> orig): byte offset computed on lowerVar used to
      // slice origVar.
      const idxOrRangeOnLowerRe = new RegExp(
        `\\b(?:strings|bytes)\\.(?:Index|LastIndex|IndexAny|IndexByte|IndexFunc|IndexRune)\\(\\s*${lowerEsc}\\b|\\brange\\s+${lowerEsc}\\b`,
      );
      const sliceOrigRe = new RegExp(`\\b${origEsc}\\s*\\[`);
      if (idxOrRangeOnLowerRe.test(restBlock) && sliceOrigRe.test(restBlock)) {
        hitLines.add(i + 1);
        continue;
      }

      // Direction 2 (orig -> lower, #1185) and symmetric dual-slicing:
      // lowerVar is sliced/indexed while the same function derives byte offsets
      // from origVar (panics on shrinking Unicode such as Kelvin U+212A and
      // corrupts spans on expanding Unicode such as Turkish dotted I U+0130).
      const sliceLowerRe = new RegExp(`\\b${lowerEsc}\\s*\\[`);
      if (
        sliceLowerRe.test(restBlock) &&
        hasGoByteOffsetUsage(fnBlock, origIdent)
      ) {
        hitLines.add(i + 1);
      }
    }
  }

  return Array.from(hitLines).sort((a, b) => a - b);
}

/**
 * Guard 13 (#1124 / #929 / #1172 / #1185, monotonic legacy-debt): Prevents Go
 * code from mixing byte offsets between original UTF-8 strings/slices and
 * strings|bytes.ToLower/ToUpper output in either direction (lower offsets
 * slicing orig OR orig offsets slicing lower — which panics on length-changing
 * Unicode such as U+023A / Kelvin U+212A or corrupts spans on Turkish dotted-I
 * U+0130).
 */
export function checkGoCasefoldByteSliceSafety(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = {},
) {
  const allowedByFile = baseline?.go_casefold_slice_legacy_sites ?? {};
  const measured = {};
  const violations = [];
  const ratchetDownCandidates = [];

  const files = [];
  for (const dirRel of GO_SCAN_ROOTS) {
    collectNonTestGoFiles(repoRoot, path.join(repoRoot, dirRel), files);
  }

  for (const { abs, rel } of files) {
    const raw = fs.readFileSync(abs, "utf8");
    if (!raw.includes("ToLower") && !raw.includes("ToUpper")) {
      continue;
    }
    const stripped = stripGoSourceComments(raw);
    const hitLines = findGoCasefoldSliceHitsInSource(stripped);
    if (hitLines.length > 0) {
      measured[rel] = hitLines;
    }
    const allowed = allowedByFile[rel] ?? 0;
    if (hitLines.length > allowed) {
      violations.push(
        `[go-casefold-byte-slice-safety] ${rel} has ${hitLines.length} case-folded byte-offset slice site(s) at line(s) [${hitLines.join(", ")}] (baseline=${allowed}). Scan original UTF-8 bytes with ASCII folding instead of mixing byte offsets between original values and strings.ToLower/ToUpper (#1124 / #929 / #1172 / #1185).`,
      );
    } else if (rel in allowedByFile && hitLines.length < allowed) {
      ratchetDownCandidates.push({
        guard: "go-casefold-byte-slice-safety",
        file: rel,
        baseline: allowed,
        actual: hitLines.length,
      });
    }
  }

  for (const [rel, allowed] of Object.entries(allowedByFile)) {
    if (allowed > 0 && !(rel in measured)) {
      const alreadyReported = ratchetDownCandidates.some(
        (c) => c.file === rel && c.guard === "go-casefold-byte-slice-safety",
      );
      if (!alreadyReported) {
        ratchetDownCandidates.push({
          guard: "go-casefold-byte-slice-safety",
          file: rel,
          baseline: allowed,
          actual: 0,
        });
      }
    }
  }

  return {
    id: "go-casefold-byte-slice-safety",
    ok: violations.length === 0,
    measured: {
      filesScanned: files.length,
      legacySites: measured,
    },
    violations,
    ratchetDownCandidates,
  };
}

/**
 * Guard 14 (#1118 / #1120 / #1121 / #1113, zero-debt): Locks Agent package
 * import authority (Another Me only), post-redaction manifest re-parse + scan,
 * MCP URL SSRF host validation, and avatar upload auth-before-decode ordering.
 */
export function checkAgentPackageSecurityBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const rels = {
    actionPolicy: "apps/teamhub/internal/agentauth/action_policy.go",
    agentAuth: "apps/teamhub/internal/agentauth/agentauth.go",
    featurePkg: "apps/teamhub/internal/app/feature_agent_package.go",
    exportGo: "apps/teamhub/internal/agentpackage/export.go",
    bundleGo: "apps/teamhub/internal/agentpackage/bundle.go",
    avatarHandler: "apps/teamhub/internal/app/contract_server_agent_agents.go",
  };
  const violations = [];
  const srcByKey = {};

  for (const [key, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      violations.push(
        `[agent-package-security-boundary] Missing required file: ${rel}`,
      );
      continue;
    }
    srcByKey[key] = stripGoSourceComments(fs.readFileSync(abs, "utf8"));
  }
  if (violations.length > 0) {
    return {
      id: "agent-package-security-boundary",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates: [],
    };
  }

  // 1. action_policy.go: import_agent_package forbids General Agents, Tasks, External Non-Owners.
  const policyAnchor = srcByKey.actionPolicy.indexOf('"import_agent_package"');
  const policyBrace =
    policyAnchor >= 0 ? srcByKey.actionPolicy.indexOf("{", policyAnchor) : -1;
  const policyBlock =
    policyBrace >= 0
      ? extractBraceSection(srcByKey.actionPolicy, policyBrace)
      : null;
  if (!policyBlock) {
    violations.push(
      `[agent-package-security-boundary] Missing "import_agent_package" policy entry in ${rels.actionPolicy} (#1118).`,
    );
  } else {
    for (const field of [
      "GeneralAgentAllowed",
      "TaskContextAllowed",
      "ExternalNonOwnerAllowed",
    ]) {
      if (!new RegExp(`\\b${field}\\s*:\\s*false\\b`).test(policyBlock)) {
        violations.push(
          `[agent-package-security-boundary] "import_agent_package" in ${rels.actionPolicy} must set ${field}: false (#1118).`,
        );
      }
    }
  }

  // 2. agentauth.go: dedicated import_agent_package capability restricted to anotherme.
  const capFn = readGoFnBlock(
    srcByKey.agentAuth,
    "businessCapabilityForPolicy",
  );
  if (
    !capFn ||
    !/case\s+"import_agent_package"\s*:[\s\S]*?AgentType\s*==\s*"anotherme"/.test(
      capFn,
    )
  ) {
    violations.push(
      `[agent-package-security-boundary] businessCapabilityForPolicy in ${rels.agentAuth} must restrict "import_agent_package" exclusively to AgentType == "anotherme" (#1118).`,
    );
  }

  // 3. feature_agent_package.go: importAgentCliPackage enforces anotherme before JSON decode.
  const cliImportFn = readGoFnBlock(
    srcByKey.featurePkg,
    "importAgentCliPackage",
  );
  if (!cliImportFn) {
    violations.push(
      `[agent-package-security-boundary] Missing importAgentCliPackage in ${rels.featurePkg} (#1118).`,
    );
  } else {
    const authCheckPos = cliImportFn.search(/AgentType\s*!=\s*"anotherme"/);
    const decodePos = cliImportFn.indexOf("decodeStrictJSON");
    if (authCheckPos < 0 || (decodePos >= 0 && authCheckPos > decodePos)) {
      violations.push(
        `[agent-package-security-boundary] importAgentCliPackage in ${rels.featurePkg} must reject auth.AgentType != "anotherme" before decoding request JSON (#1118).`,
      );
    }
  }

  // 4. export.go & bundle.go: re-parse redacted manifests + full secret scan + netaddr SSRF validation.
  const buildArchiveFn = readGoFnBlock(srcByKey.exportGo, "BuildArchive");
  if (
    !buildArchiveFn ||
    !/json\.Unmarshal\(\s*files\[ManifestFilename\]/.test(buildArchiveFn) ||
    !/\bscanFilesForExport\s*\(/.test(buildArchiveFn)
  ) {
    violations.push(
      `[agent-package-security-boundary] BuildArchive in ${rels.exportGo} must re-parse redacted ManifestFilename via json.Unmarshal and scan via scanFilesForExport (#1120).`,
    );
  }
  const scanExportFn = readGoFnBlock(srcByKey.exportGo, "scanFilesForExport");
  if (!scanExportFn || !/encrypted\s*&&\s*!redactSecrets/.test(scanExportFn)) {
    violations.push(
      `[agent-package-security-boundary] scanFilesForExport in ${rels.exportGo} must enforce full secret blocking when redactSecrets is true (encrypted && !redactSecrets) (#1120).`,
    );
  }
  const ssrfFn = readGoFnBlock(srcByKey.exportGo, "isCloudMetadataOrUnsafeURL");
  if (
    !ssrfFn ||
    !ssrfFn.includes("netaddr.ValidateHostSyntax") ||
    !ssrfFn.includes("netaddr.NormalizeHost")
  ) {
    violations.push(
      `[agent-package-security-boundary] isCloudMetadataOrUnsafeURL in ${rels.exportGo} must validate hosts via netaddr.ValidateHostSyntax and netaddr.NormalizeHost (#1121).`,
    );
  }

  const buildBundleFn = readGoFnBlock(srcByKey.bundleGo, "BuildBundleArchive");
  if (
    !buildBundleFn ||
    !/json\.Unmarshal\(\s*files\[BundleManifestFilename\]/.test(
      buildBundleFn,
    ) ||
    !/\bscanFilesForExport\s*\(/.test(buildBundleFn)
  ) {
    violations.push(
      `[agent-package-security-boundary] BuildBundleArchive in ${rels.bundleGo} must re-parse redacted BundleManifestFilename via json.Unmarshal and scan via scanFilesForExport (#1120).`,
    );
  }

  // 5. contract_server_agent_agents.go (#1113): authorize avatar uploads before reading/decoding body.
  const avatarFn = readGoFnBlock(srcByKey.avatarHandler, "updateAgentAvatar");
  if (!avatarFn) {
    violations.push(
      `[agent-package-security-boundary] Missing updateAgentAvatar in ${rels.avatarHandler} (#1113).`,
    );
  } else {
    const authPos = avatarFn.search(
      /agentAuth\.Authorize\([\s\S]*?"update_agent_avatar"/,
    );
    const maxBytesPos = avatarFn.indexOf("http.MaxBytesReader");
    const decodePos = avatarFn.indexOf("decodeStrictJSON");
    if (
      authPos < 0 ||
      (maxBytesPos >= 0 && authPos > maxBytesPos) ||
      (decodePos >= 0 && authPos > decodePos)
    ) {
      violations.push(
        `[agent-package-security-boundary] updateAgentAvatar in ${rels.avatarHandler} must call agentAuth.Authorize(..., "update_agent_avatar") before buffering or decoding the upload payload (#1113).`,
      );
    }
  }

  return {
    id: "agent-package-security-boundary",
    ok: violations.length === 0,
    measured: { checkedFiles: Object.values(rels) },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 15 (#1129 / #1130 / #1131, zero-debt): Locks Desktop Point & Chat
 * region privacy propagation, sensitive-app/private-browsing detection,
 * Layer-2 LingerX/webhook redaction, submit lock, and session media isolation.
 */
export function checkDesktopPointChatPrivacyBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const rels = {
    controller: "apps/desktop/src/main/point-chat/controller.ts",
    helpers: "apps/desktop/src/main/point-chat/controller-helpers.ts",
    envelope: "apps/desktop/src/main/point-chat/context-envelope.ts",
    redaction: "apps/desktop/src/main/diagnostics-redaction.ts",
    cardHtml: "apps/desktop/src/shell/point-chat-card.html",
  };
  const violations = [];
  const srcByKey = {};

  for (const [key, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      violations.push(
        `[desktop-pointchat-privacy-boundary] Missing required file: ${rel}`,
      );
      continue;
    }
    srcByKey[key] = fs.readFileSync(abs, "utf8");
  }
  if (violations.length > 0) {
    return {
      id: "desktop-pointchat-privacy-boundary",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates: [],
    };
  }

  if (/\bisSecure\s*:\s*false\b/.test(srcByKey.controller)) {
    violations.push(
      `[desktop-pointchat-privacy-boundary] ${rels.controller} must never hardcode isSecure: false (bypasses password-manager privacy gate, #1129).`,
    );
  }
  if (!srcByKey.controller.includes("sanitizeRegionCaptureHint")) {
    violations.push(
      `[desktop-pointchat-privacy-boundary] ${rels.controller} must sanitize region captures through sanitizeRegionCaptureHint (#1129).`,
    );
  }
  if (
    /this\.#capture\.isSecure\s*&&\s*this\.#capture\.mode\s*!==\s*["']region["']/.test(
      srcByKey.controller,
    )
  ) {
    violations.push(
      `[desktop-pointchat-privacy-boundary] ${rels.controller} must block screenshots for ALL isSecure captures without exempting region mode (#1129).`,
    );
  }
  if (!srcByKey.controller.includes("#submitInFlight")) {
    violations.push(
      `[desktop-pointchat-privacy-boundary] ${rels.controller} must retain the #submitInFlight concurrency lock (#1131).`,
    );
  }

  if (
    !/export\s+function\s+sanitizeRegionCaptureHint\b[\s\S]*?isSecure\s*:\s*hint\?\.isSecure\s*===\s*true/.test(
      srcByKey.helpers,
    )
  ) {
    violations.push(
      `[desktop-pointchat-privacy-boundary] sanitizeRegionCaptureHint in ${rels.helpers} must propagate hint?.isSecure === true (#1129).`,
    );
  }

  if (
    !srcByKey.envelope.includes("export function isSensitivePrivacyTarget") ||
    !srcByKey.envelope.includes('"com.1password"') ||
    !/export\s+function\s+isSecureFieldIndicator\b[\s\S]*?isSensitivePrivacyTarget\s*\(/.test(
      srcByKey.envelope,
    )
  ) {
    violations.push(
      `[desktop-pointchat-privacy-boundary] ${rels.envelope} must keep isSensitivePrivacyTarget (including com.1password) wired into isSecureFieldIndicator (#1129).`,
    );
  }

  if (
    !srcByKey.redaction.includes("WEBHOOK_URL_SECRET_RE") ||
    !srcByKey.redaction.includes("mcp_ctx") ||
    !srcByKey.redaction.includes("cli_ctx") ||
    !srcByKey.redaction.includes("th_(?:agent|run|sess|usr|api|pat)")
  ) {
    violations.push(
      `[desktop-pointchat-privacy-boundary] ${rels.redaction} must redact Slack/Discord webhook URLs and LingerX internal token prefixes (#1129).`,
    );
  }

  if (
    !/sessionScope\s*=\s*cardState\.sideChatId/.test(srcByKey.cardHtml) ||
    !srcByKey.cardHtml.includes("!rawSummary.isSecure") ||
    !srcByKey.cardHtml.includes("cachedSummaryMedia.clear()")
  ) {
    violations.push(
      `[desktop-pointchat-privacy-boundary] ${rels.cardHtml} must scope cachedSummaryMedia by sideChatId, gate on !rawSummary.isSecure, and clear on session reset (#1130).`,
    );
  }

  return {
    id: "desktop-pointchat-privacy-boundary",
    ok: violations.length === 0,
    measured: { checkedFiles: Object.values(rels) },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 16 (#1124 / #1125, zero-debt): Locks local-daemon World Radio proxy
 * Content-Type allowlist + sandbox CSP headers and Desktop airgap stream cutoff.
 */
export function checkWorldRadioCspAirgapBoundary(repoRoot = REPO_ROOT_DEFAULT) {
  const gatewayRel =
    "apps/computer/local-daemon/internal/worldradio/gateway.go";
  const desktopRel = "apps/desktop/src/main/world-radio/index.ts";
  const violations = [];

  const gatewayAbs = path.join(repoRoot, gatewayRel);
  const desktopAbs = path.join(repoRoot, desktopRel);
  for (const [rel, abs] of [
    [gatewayRel, gatewayAbs],
    [desktopRel, desktopAbs],
  ]) {
    if (!fs.existsSync(abs)) {
      violations.push(
        `[worldradio-csp-airgap-boundary] Missing required file: ${rel}`,
      );
    }
  }
  if (violations.length > 0) {
    return {
      id: "worldradio-csp-airgap-boundary",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates: [],
    };
  }

  const gatewayGo = stripGoSourceComments(fs.readFileSync(gatewayAbs, "utf8"));
  if (
    !/streamContentSecurityPolicy\s*=\s*"[^"]*default-src 'none'[^"]*sandbox[^"]*"/.test(
      gatewayGo,
    )
  ) {
    violations.push(
      `[worldradio-csp-airgap-boundary] ${gatewayRel} must define streamContentSecurityPolicy with "default-src 'none'" and "sandbox" (#1124).`,
    );
  }

  const allowlistHeader =
    /\ballowedStreamMimeTypes\s*=\s*map\[string\](?:struct\{\}|bool)\s*\{/.exec(
      gatewayGo,
    );
  const allowlistBrace = allowlistHeader
    ? allowlistHeader.index + allowlistHeader[0].length - 1
    : -1;
  const allowlistBlock =
    allowlistBrace >= 0 ? extractBraceSection(gatewayGo, allowlistBrace) : null;
  if (!allowlistBlock) {
    violations.push(
      `[worldradio-csp-airgap-boundary] Missing allowedStreamMimeTypes allowlist in ${gatewayRel} (#1124).`,
    );
  } else {
    for (const activeMime of [
      '"text/html"',
      '"image/svg+xml"',
      '"application/xhtml+xml"',
    ]) {
      if (allowlistBlock.includes(activeMime)) {
        violations.push(
          `[worldradio-csp-airgap-boundary] allowedStreamMimeTypes in ${gatewayRel} must never allow active document type ${activeMime} (#1124).`,
        );
      }
    }
  }

  const sanitizeFn = readGoFnBlock(gatewayGo, "sanitizeStreamContentType");
  if (
    !sanitizeFn ||
    !sanitizeFn.includes("mime.ParseMediaType") ||
    !sanitizeFn.includes("allowedStreamMimeTypes")
  ) {
    violations.push(
      `[worldradio-csp-airgap-boundary] sanitizeStreamContentType in ${gatewayRel} must parse and allowlist media types via mime.ParseMediaType (#1124).`,
    );
  }

  const streamFn = readGoFnBlock(gatewayGo, "handleStream");
  if (
    !streamFn ||
    !streamFn.includes("sanitizeStreamContentType(") ||
    !streamFn.includes('"Content-Security-Policy"') ||
    !streamFn.includes('"X-Content-Type-Options"')
  ) {
    violations.push(
      `[worldradio-csp-airgap-boundary] handleStream in ${gatewayRel} must sanitize Content-Type and emit Content-Security-Policy + X-Content-Type-Options headers (#1124).`,
    );
  }

  const icyEventsFn = readGoFnBlock(gatewayGo, "handleICYEvents");
  if (
    !icyEventsFn ||
    !icyEventsFn.includes('"Content-Security-Policy"') ||
    !icyEventsFn.includes('"X-Content-Type-Options"')
  ) {
    violations.push(
      `[worldradio-csp-airgap-boundary] handleICYEvents in ${gatewayRel} must emit Content-Security-Policy and X-Content-Type-Options headers (#1124).`,
    );
  }

  const desktopTs = fs.readFileSync(desktopAbs, "utf8");
  if (
    !/ctx\.bus\.on\(\s*["']airgap\.changed["'][\s\S]{0,220}#forwardAirGapToDaemon\s*\(/.test(
      desktopTs,
    )
  ) {
    violations.push(
      `[worldradio-csp-airgap-boundary] WorldRadioModule in ${desktopRel} must subscribe to "airgap.changed" and call #forwardAirGapToDaemon to sever streams in airgap mode (#1125).`,
    );
  }

  return {
    id: "worldradio-csp-airgap-boundary",
    ok: violations.length === 0,
    measured: { checkedFiles: [gatewayRel, desktopRel] },
    violations,
    ratchetDownCandidates: [],
  };
}

export function runV060HardeningRatchets(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = JSON.parse(fs.readFileSync(BASELINE_FILE_DEFAULT, "utf8")),
) {
  const checks = [
    checkGoCasefoldByteSliceSafety(repoRoot, baseline),
    checkAgentPackageSecurityBoundary(repoRoot),
    checkDesktopPointChatPrivacyBoundary(repoRoot),
    checkWorldRadioCspAirgapBoundary(repoRoot),
  ];
  return {
    ok: checks.every((c) => c.ok),
    checks,
    violations: checks.flatMap((c) => c.violations),
    ratchetDownCandidates: checks.flatMap((c) => c.ratchetDownCandidates),
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const emitJson = args.includes("--json");
  const repoFlagIdx = args.indexOf("--repo");
  const repoRoot =
    repoFlagIdx >= 0 && args[repoFlagIdx + 1]
      ? path.resolve(args[repoFlagIdx + 1])
      : REPO_ROOT_DEFAULT;
  const report = runV060HardeningRatchets(repoRoot);
  if (emitJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const item of report.checks) {
      process.stdout.write(`[${item.ok ? "OK" : "FAIL"}] ${item.id}\n`);
    }
    for (const issue of report.violations) {
      process.stderr.write(`  ! ${issue}\n`);
    }
  }
  process.exitCode = report.ok ? 0 : 1;
}
