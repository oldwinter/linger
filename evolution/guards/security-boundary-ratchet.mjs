#!/usr/bin/env node
// Pure Node.js zero-debt security & Windows-spawn parity ratchets for LingerX.
// Locks server-side hardening landed in #1004 (#946), #1076, and #1066 (#951).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GUARD_ROOT = path.dirname(fileURLToPath(import.meta.url));
const REPO_DEFAULT = path.resolve(GUARD_ROOT, "../..");

export function stripGoSourceComments(src) {
  let result = "";
  for (let idx = 0; idx < src.length; ) {
    const ch = src[idx];
    const nxt = idx + 1 < src.length ? src[idx + 1] : "";
    if (ch === "`") {
      const end = src.indexOf("`", idx + 1);
      if (end < 0) {
        result += src.slice(idx);
        break;
      }
      result += src.slice(idx, end + 1);
      idx = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      result += ch;
      idx += 1;
      while (idx < src.length) {
        const cur = src[idx];
        result += cur;
        if (cur === "\\" && idx + 1 < src.length) {
          idx += 1;
          result += src[idx];
          idx += 1;
          continue;
        }
        idx += 1;
        if (cur === ch) break;
      }
      continue;
    }
    if (ch === "/" && nxt === "/") {
      idx += 2;
      while (idx < src.length && src[idx] !== "\n") {
        result += " ";
        idx += 1;
      }
      continue;
    }
    if (ch === "/" && nxt === "*") {
      result += "  ";
      idx += 2;
      while (idx < src.length) {
        if (src[idx] === "*" && idx + 1 < src.length && src[idx + 1] === "/") {
          result += "  ";
          idx += 2;
          break;
        }
        result += src[idx] === "\n" ? "\n" : " ";
        idx += 1;
      }
      continue;
    }
    result += ch;
    idx += 1;
  }
  return result;
}

export function readGoFnBlock(strippedGo, name) {
  const safeName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerRe = new RegExp(
    `^func\\s+(?:\\([^)]*\\)\\s*)?${safeName}\\s*\\(`,
    "m",
  );
  const found = headerRe.exec(strippedGo);
  if (!found) return null;

  let bodyOpen = -1;
  let parens = 0;
  for (let pos = found.index; pos < strippedGo.length; pos += 1) {
    const token = strippedGo[pos];
    if (token === "(") parens += 1;
    else if (token === ")" && parens > 0) parens -= 1;
    else if (token === "{" && parens === 0) {
      bodyOpen = pos;
      break;
    }
  }
  if (bodyOpen < 0) return null;

  let braces = 0;
  let quote = null;
  for (let pos = bodyOpen; pos < strippedGo.length; pos += 1) {
    const token = strippedGo[pos];
    if (quote) {
      if (quote === "`") {
        if (token === "`") quote = null;
      } else if (token === "\\") {
        pos += 1;
      } else if (token === quote) {
        quote = null;
      }
      continue;
    }
    if (token === '"' || token === "'" || token === "`") {
      quote = token;
      continue;
    }
    if (token === "{") braces += 1;
    else if (token === "}") {
      braces -= 1;
      if (braces === 0) return strippedGo.slice(bodyOpen, pos + 1);
    }
  }
  return null;
}

/**
 * Guard 10 (#946 / #1004 zero-debt): Ensures Task --wiki-context mounting
 * strictly enforces UserArtifactOwnerActorID parity, taint suppression,
 * multi-human Room isolation, and fail-closed selector canonicalization.
 */
export function checkTaskWikiContextAuthIsolation(repoRoot = REPO_DEFAULT) {
  const violations = [];
  const serviceRel = "apps/teamhub/internal/taskdelegation/service.go";
  const wikiCtxRel = "apps/teamhub/internal/taskdelegation/wiki_context.go";
  const serviceAbs = path.join(repoRoot, serviceRel);
  const wikiCtxAbs = path.join(repoRoot, wikiCtxRel);

  for (const [rel, abs] of [
    [serviceRel, serviceAbs],
    [wikiCtxRel, wikiCtxAbs],
  ]) {
    if (!fs.existsSync(abs)) {
      violations.push(
        `[task-wiki-context-auth] Missing required file: ${rel} (#946).`,
      );
    }
  }
  if (violations.length > 0) {
    return {
      id: "task-wiki-context-auth",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates: [],
    };
  }

  const serviceStripped = stripGoSourceComments(
    fs.readFileSync(serviceAbs, "utf8"),
  );
  const accessBody = readGoFnBlock(
    serviceStripped,
    "resolvePersonalWikiMountAccessInTx",
  );
  if (!accessBody) {
    violations.push(
      `[task-wiki-context-auth] Missing resolvePersonalWikiMountAccessInTx in ${serviceRel} (#946).`,
    );
  } else {
    for (const [label, regex] of [
      [
        "Principal nil fail-closed check",
        /authorization\.Principal\s*==\s*nil/,
      ],
      [
        "UserArtifactOwnerActorID binding check",
        /authorization\.UserArtifactOwnerActorID/,
      ],
      ["ErrForbidden rejection", /\bErrForbidden\b/],
      ["external taint suppression", /\bif\s+tainted\b/],
      [
        "multi-human Room membership check",
        /\bListActiveHumanRoomMemberIDs\s*\(/,
      ],
    ]) {
      if (!regex.test(accessBody)) {
        violations.push(
          `[task-wiki-context-auth] resolvePersonalWikiMountAccessInTx is missing ${label} (#946 / #1004).`,
        );
      }
    }
  }

  if (
    !/resolvePersonalWikiMountAccessInTx\s*\([\s\S]{0,600}MountPersonalWikiContextInTx\s*\(/.test(
      serviceStripped,
    )
  ) {
    violations.push(
      `[task-wiki-context-auth] ${serviceRel} must gate MountPersonalWikiContextInTx behind resolvePersonalWikiMountAccessInTx (#946).`,
    );
  }

  const wikiStripped = stripGoSourceComments(
    fs.readFileSync(wikiCtxAbs, "utf8"),
  );
  const normalizeBody = readGoFnBlock(
    wikiStripped,
    "NormalizeWikiContextSelector",
  );
  if (!normalizeBody) {
    violations.push(
      `[task-wiki-context-auth] Missing NormalizeWikiContextSelector in ${wikiCtxRel} (#946).`,
    );
  } else {
    for (const [label, regex] of [
      ['path traversal ".." rejection', /strings\.Contains\([^,]+,\s*"\.\."\)/],
      ["backslash rejection", /strings\.ContainsRune\([^,]+,\s*'\\\\'\)/],
      ["control character rejection", /0x20/],
      ["empty canonical key fail-closed rejection", /canonical\s*==\s*""/],
    ]) {
      if (!regex.test(normalizeBody)) {
        violations.push(
          `[task-wiki-context-auth] NormalizeWikiContextSelector is missing ${label} (#946 / #1004).`,
        );
      }
    }
  }

  return {
    id: "task-wiki-context-auth",
    ok: violations.length === 0,
    measured: { checkedFiles: [serviceRel, wikiCtxRel] },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 11 (#1076 zero-debt): Ensures LiveKit Twirp HTTP requests disable
 * automatic redirects (blocking cross-host Bearer JWT leaks), enforce a
 * bounded client timeout, and strictly validate response Content-Type.
 */
export function checkVoiceMediaLiveKitHardening(repoRoot = REPO_DEFAULT) {
  const violations = [];
  const twirpRel = "apps/teamhub/internal/voicemedia/livekit_twirp.go";
  const twirpAbs = path.join(repoRoot, twirpRel);

  if (!fs.existsSync(twirpAbs)) {
    violations.push(
      `[voicemedia-livekit-hardening] Missing required file: ${twirpRel} (#1076).`,
    );
    return {
      id: "voicemedia-livekit-hardening",
      ok: false,
      measured: null,
      violations,
      ratchetDownCandidates: [],
    };
  }

  const stripped = stripGoSourceComments(fs.readFileSync(twirpAbs, "utf8"));
  const redirectBody = readGoFnBlock(stripped, "disallowLiveKitRedirects");
  if (!redirectBody || !redirectBody.includes("http.ErrUseLastResponse")) {
    violations.push(
      `[voicemedia-livekit-hardening] disallowLiveKitRedirects in ${twirpRel} must return http.ErrUseLastResponse to prevent Bearer JWT redirect leakage (#1076).`,
    );
  }

  const hardenBody = readGoFnBlock(stripped, "hardenLiveKitHTTPClient");
  if (
    !hardenBody ||
    !hardenBody.includes("disallowLiveKitRedirects") ||
    !/Timeout/.test(hardenBody)
  ) {
    violations.push(
      `[voicemedia-livekit-hardening] hardenLiveKitHTTPClient in ${twirpRel} must enforce CheckRedirect=disallowLiveKitRedirects and positive Timeout (#1076).`,
    );
  }

  const rpcBody = readGoFnBlock(stripped, "doRPC");
  if (!rpcBody || !/\bhardenLiveKitHTTPClient\s*\(/.test(rpcBody)) {
    violations.push(
      `[voicemedia-livekit-hardening] liveKitTwirpClient.doRPC in ${twirpRel} must execute requests through hardenLiveKitHTTPClient() (#1076).`,
    );
  }

  const ctBody = readGoFnBlock(stripped, "isAcceptedLiveKitSuccessContentType");
  if (
    !ctBody ||
    !ctBody.includes('"application/json"') ||
    !ctBody.includes("mime.ParseMediaType")
  ) {
    violations.push(
      `[voicemedia-livekit-hardening] isAcceptedLiveKitSuccessContentType in ${twirpRel} must parse and allowlist Twirp/JSON media types (#1076).`,
    );
  }

  return {
    id: "voicemedia-livekit-hardening",
    ok: violations.length === 0,
    measured: { checkedFiles: [twirpRel] },
    violations,
    ratchetDownCandidates: [],
  };
}

/**
 * Guard 12 (#951 / #1066 zero-debt): Ensures Windows subprocess launchers in
 * herdrcore and worktree keep HideWindow=true + CREATE_NO_WINDOW and pair
 * every exec.Command* call site with hideSubprocessWindow().
 */
export function checkWindowsSpawnHideWindowParity(repoRoot = REPO_DEFAULT) {
  const violations = [];
  const packages = [
    {
      name: "herdrcore",
      winHelperRel:
        "apps/computer/local-daemon/internal/linger/herdrcore/subprocess_windows.go",
      callSiteFiles: [
        "apps/computer/local-daemon/internal/linger/herdrcore/client.go",
        "apps/computer/local-daemon/internal/linger/herdrcore/locate.go",
      ],
    },
    {
      name: "worktree",
      winHelperRel:
        "apps/computer/local-daemon/internal/worktree/subprocess_windows.go",
      callSiteFiles: ["apps/computer/local-daemon/internal/worktree/git.go"],
    },
  ];

  const measured = {};

  for (const pkg of packages) {
    const helperAbs = path.join(repoRoot, pkg.winHelperRel);
    if (!fs.existsSync(helperAbs)) {
      violations.push(
        `[windows-spawn-hide-window] Missing Windows subprocess guard helper: ${pkg.winHelperRel} (#951 / #1066).`,
      );
    } else {
      const helperStripped = stripGoSourceComments(
        fs.readFileSync(helperAbs, "utf8"),
      );
      if (
        !helperStripped.includes("HideWindow = true") ||
        !helperStripped.includes("CREATE_NO_WINDOW")
      ) {
        violations.push(
          `[windows-spawn-hide-window] ${pkg.winHelperRel} must set HideWindow = true and CREATE_NO_WINDOW (#951 / #1066).`,
        );
      }
    }

    let totalExec = 0;
    let totalHidden = 0;
    for (const rel of pkg.callSiteFiles) {
      const abs = path.join(repoRoot, rel);
      if (!fs.existsSync(abs)) {
        violations.push(
          `[windows-spawn-hide-window] Missing monitored subprocess file: ${rel}`,
        );
        continue;
      }
      const stripped = stripGoSourceComments(fs.readFileSync(abs, "utf8"));
      const execCount = (
        stripped.match(/\bexec\.Command(?:Context)?\s*\(/g) ?? []
      ).length;
      const hideCount = (stripped.match(/\bhideSubprocessWindow\s*\(/g) ?? [])
        .length;
      totalExec += execCount;
      totalHidden += hideCount;
      if (hideCount < execCount) {
        violations.push(
          `[windows-spawn-hide-window] ${rel} has ${execCount} exec.Command* call(s) but only ${hideCount} hideSubprocessWindow() call(s). Hide every Windows child console window (#951 / #1066).`,
        );
      }
    }
    measured[pkg.name] = { execCalls: totalExec, hiddenCalls: totalHidden };
  }

  return {
    id: "windows-spawn-hide-window",
    ok: violations.length === 0,
    measured,
    violations,
    ratchetDownCandidates: [],
  };
}

export function runSecurityBoundaryRatchets(repoRoot = REPO_DEFAULT) {
  const checks = [
    checkTaskWikiContextAuthIsolation(repoRoot),
    checkVoiceMediaLiveKitHardening(repoRoot),
    checkWindowsSpawnHideWindowParity(repoRoot),
  ];
  return {
    ok: checks.every((c) => c.ok),
    checks,
    violations: checks.flatMap((c) => c.violations),
    ratchetDownCandidates: [],
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const asJson = process.argv.slice(2).includes("--json");
  const summary = runSecurityBoundaryRatchets();
  if (asJson) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    for (const check of summary.checks) {
      process.stdout.write(`${check.ok ? "PASS" : "FAIL"} ${check.id}\n`);
    }
    for (const v of summary.violations) {
      process.stderr.write(`  - ${v}\n`);
    }
  }
  process.exitCode = summary.ok ? 0 : 1;
}
