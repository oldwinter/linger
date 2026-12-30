#!/usr/bin/env node
// Guard 72: Wave 6 Git RCE & Skills Hardlink/Control-Char/DOS Confinement Ratchet.
//   - Surface A (#3405, #3426): Desktop Git RCE confinement, per-hit verified
//     authorized Git exec boundary across apps/desktop/src/** (including
//     git-hardening.ts and ux-v3.ts), and non-decoy caller wiring.
//   - Surface B (#3407): TeamHub Git precheck symlink/reflog-range/Git 2.54 hook
//     hardening scoped to authoritative slices/functions & full-tree Go Git exec
//     boundary across apps/teamhub/**.
//   - Surface C (#3425): Local-Daemon Skills hardlink (Unix Nlink + Windows
//     NumberOfLinks), control-char paths, Windows DOS parity, non-decoy ordering,
//     and file-wide catalog.go DiscoverHarnessSkills ban.
// Pure Node.js built-ins only; English-only ASCII source.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  REPO_ROOT_DEFAULT,
  escapeRegex,
} from "./wave4-static-analysis-helpers.mjs";
import {
  checkHarnessSkillsReadOrder,
  checkInspectOrderInvariants,
  checkTeamHubPrecheckClausesOrder,
  collectGoStringBindings,
  extractGoTopLevelVarBody,
  findAllCalls,
  findGoFn,
  hasLiveGoCalls,
  hasLiveGoMatch,
  loadGoFileChecked,
  scanGoGitSpawns,
} from "./wave6-git-rce-skills-confinement-go-helpers.mjs";
import {
  extractJsTsCallableBody,
  hasGuardedReturnBefore,
  scanJsTsGitSpawns,
  stripDeadFalseBranchesStrict,
} from "./wave6-git-rce-skills-confinement-helpers.mjs";
import {
  analyzeJsTsSource,
  hasCalls,
  hasLiveRawMatch,
  walkFiles,
} from "./wave6-web-voice-logout-glossary-helpers.mjs";

export {
  collectGoStringBindings,
  scanGoGitSpawns,
} from "./wave6-git-rce-skills-confinement-go-helpers.mjs";
export {
  extractJsTsCallableBody,
  isGitBinaryName,
  isGitShellCommand,
  scanJsTsGitSpawns,
  stripDeadFalseBranchesStrict,
} from "./wave6-git-rce-skills-confinement-helpers.mjs";

export const GUARD_ID = "wave6-git-rce-skills-confinement-ratchet";

const D = "apps/desktop/src/main/";
const TH = "apps/teamhub/internal/reminder/";
const LD = "apps/computer/local-daemon/internal/";
const REL = Object.freeze({
  desktopSrc: "apps/desktop/src",
  gitPolicy: `${D}companion/git-hardening-policy.ts`,
  gitHardening: `${D}companion/git-hardening.ts`,
  workspaceInspector: `${D}companion/workspace-inspector.ts`,
  worktreeService: `${D}herdr-core/worktree-service.ts`,
  uxV3: `${D}herdr-core/ux-v3.ts`,
  teamhubRoot: "apps/teamhub",
});
const TH_FILES = Object.freeze({
  runner: `${TH}precheck_runner.go`,
  cfg: `${TH}precheck_git_config_lingerx.go`,
  pol: `${TH}precheck_git_policy_lingerx.go`,
  ctrl: `${TH}precheck_git_controlfiles_lingerx.go`,
  fol: `${TH}precheck_git_follow_lingerx.go`,
  rt: `${TH}precheck_git_runtime_lingerx.go`,
});

const EXCL_TS_DIRS = new Set(
  "__mocks__ __tests__ fixtures node_modules test testdata tests".split(" "),
);
const EXCL_TS_FILE_RE =
  /(?:\.(?:test|spec|stories|fixtures|test-support)\.(?:ts|tsx|js|mjs|cjs)|(?:-test-helpers?|-fixtures?)\.(?:ts|tsx|js|mjs|cjs))$/;
const PROD_JS_TS_RE = /\.(?:ts|tsx|js|mjs|cjs)$/;
const EXCL_GO_DIRS = new Set(
  "__mocks__ fixtures node_modules testdata testserver vendor".split(" "),
);

const words = (s) => (typeof s === "string" ? s.split(" ") : s);
const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const hasTsLit = (fn, l) =>
  hasLiveRawMatch(fn, new RegExp(`["'\`]${escapeRegex(l)}["'\`]`));
const hasGoLit = (fn, l) =>
  hasLiveGoMatch(fn, new RegExp(`["\`]${escapeRegex(l)}["\`]`));

function loadTs(repoRoot, rel, fail) {
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs)) {
    fail(rel, "Missing TypeScript security file.");
    return null;
  }
  const raw = fs.readFileSync(abs, "utf8");
  const base = analyzeJsTsSource(raw, { jsx: false });
  const liveStripped = stripDeadFalseBranchesStrict(base.stripped, "js");
  return { relPath: rel, raw, ...base, liveStripped };
}

function makeChecker(file, getFn, hasCallsFn, hasLitFn, hasRawFn, tag, fail) {
  return (name, s) => {
    const fn = getFn(name);
    if (!fn) return void fail(file.relPath, `Missing ${name}() (${tag}).`);
    const bad = [];
    const pushIf = (cond, lbl) => {
      if (cond) bad.push(lbl);
    };
    for (const c of s.c ? words(s.c) : [])
      pushIf(!hasCallsFn(fn, c), `call:${c}`);
    for (const l of s.l ? words(s.l) : []) pushIf(!hasLitFn(fn, l), `lit:${l}`);
    for (const sym of s.s ? words(s.s) : [])
      pushIf(
        !new RegExp(`\\b${escapeRegex(sym)}\\b`).test(fn.liveCodeBody),
        `sym:${sym}`,
      );
    for (const r of asList(s.code))
      pushIf(!r.test(fn.liveCodeBody), `code:${r}`);
    for (const r of asList(s.raw)) pushIf(!hasRawFn(fn, r), `raw:${r}`);
    for (const r of asList(s.ban))
      pushIf(r.test(fn.liveCodeBody), `banned:${r}`);
    if (bad.length)
      fail(file.relPath, `${name}() (${tag}): ${bad.slice(0, 4).join(", ")}.`);
  };
}

const tsCk = (f, tag, fail) =>
  makeChecker(
    f,
    (n) => extractJsTsCallableBody(f.raw, n),
    hasCalls,
    hasTsLit,
    hasLiveRawMatch,
    tag,
    fail,
  );
const goCk = (f, tag, fail) =>
  makeChecker(
    f,
    (n) => findGoFn(f.fns, n),
    hasLiveGoCalls,
    hasGoLit,
    hasLiveGoMatch,
    tag,
    fail,
  );
const runChecked = (load, ck) => (root, rel, tag, fail, specs) => {
  const f = load(root, rel, fail);
  if (f) {
    const check = ck(f, tag, fail);
    for (const [n, s] of Object.entries(specs)) check(n, s);
  }
  return f;
};
const runTsFile = runChecked(loadTs, tsCk);
const runGoFile = runChecked(loadGoFileChecked, goCk);

// --- Surface A (#3405 + #3426): Desktop Git RCE Confinement ---

const DESKTOP_PROBE_KEYS = words(
  "filter hook diff merge includeif core\\\\.attributesfile include\\\\.path alias\\\\.remote- protocol\\\\..*\\\\.allow remote\\\\..*\\\\.(promisor|vcs) submodule\\\\..*\\\\.ignore",
);
const PROBE_STATIC_KEYS = words(
  "core.fsmonitor=false core.sshCommand=false core.askPass= core.editor=false core.gitProxy= credential.helper=",
);
const mkPairs = (spec, fmt) =>
  words(spec).map((kv) => {
    const i = kv.indexOf("=");
    return fmt(escapeRegex(kv.slice(0, i)), escapeRegex(kv.slice(i + 1)));
  });
const DESKTOP_STATIC_RES = mkPairs(
  "core.fsmonitor=false core.sshCommand=false core.askPass= core.editor=false core.gitProxy= credential.helper= protocol.allow=never protocol.file.allow=never protocol.ext.allow=never protocol.ssh.allow=never protocol.http.allow=never protocol.https.allow=never submodule.recurse=false status.submoduleSummary=false diff.external= diff.ignoreSubmodules=all gpg.program=false gpg.openpgp.program=false gpg.ssh.program=false gc.auto=0 maintenance.auto=false init.templateDir=",
  (k, v) => new RegExp(`\\[\\s*["']${k}["']\\s*,\\s*["']${v}["']\\s*\\]`),
);
const DESKTOP_DYN_RES = mkPairs(
  "filter.${n}.clean= filter.${n}.smudge= filter.${n}.process= filter.${n}.required=false hook.${n}.command= hook.${n}.event= diff.${n}.command= diff.${n}.textconv= merge.${n}.driver= protocol.${n}.allow=never remote.${n}.promisor=false remote.${n}.vcs= submodule.${n}.ignore=all alias.${n}=",
  (k, v) => new RegExp(`\`${k}\`\\s*,\\s*"${v}"`),
);
const DESKTOP_ENV_RES = mkPairs(
  "GIT_TERMINAL_PROMPT=0 GIT_LITERAL_PATHSPECS=1 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= GCM_INTERACTIVE=never SSH_ASKPASS= SSH_ASKPASS_REQUIRE=never",
  (k, v) => new RegExp(`\\.${k}\\s*=\\s*["']${v}["']`),
).concat(/\.startsWith\s*\(\s*["']GIT_["']\s*\)/);
const UX_CALLERS = [
  ["#ensureShadowRepo", "buildReadOnlyGitEnv"],
  ["runShadowGitAsync", "buildShadowGitEnv"],
  ["readTrackedFilesAsync", "buildReadOnlyGitEnv"],
  ["gitReadOnlyOutput", "buildReadOnlyGitEnv"],
  ["isGitAncestorAsync", "buildReadOnlyGitEnv"],
  ["evaluateSquashZeroWriteAsync", "buildReadOnlyGitEnv"],
];

function checkDesktopGitCoreHardening(repoRoot, err) {
  const s = { ok: true };
  const fail = (rel, msg) => {
    s.ok = false;
    err("desktop-git-rce-core-hardening", rel, msg);
  };

  const hooksRe = /\[\s*["']core\.hooksPath["']\s*,\s*gitDevNullPath\s*\(/;
  const pol = runTsFile(repoRoot, REL.gitPolicy, "#3405/#3426", fail, {
    staticHardenedGitConfigPairs: {
      c: "gitDevNullPath",
      raw: [hooksRe, ...DESKTOP_STATIC_RES],
    },
    hardenedGitPrefixArgs: {
      c: "staticHardenedGitConfigPairs",
      l: "--no-pager --literal-pathspecs",
    },
    hardenedGitEnv: { raw: DESKTOP_ENV_RES },
  });
  if (pol) {
    const pm = pol.liveStripped.match(
      /\bexport\s+const\s+DANGEROUS_CONFIG_PROBE_REGEX\s*=\s*(["'`][^"'`]+["'`])/,
    );
    const lit =
      pm && pol.masked[pm.index] === pol.stripped[pm.index] ? pm[1] : "";
    if (!lit || DESKTOP_PROBE_KEYS.some((k) => !lit.includes(k))) {
      fail(
        REL.gitPolicy,
        "DANGEROUS_CONFIG_PROBE_REGEX missing RCE vectors (#3405/#3426).",
      );
    }
    const ps = pol.liveStripped.match(
      /\bexport\s+const\s+PROBE_STATIC_CONFIG_OVERRIDES\s*=\s*(["'`][^"'`]+["'`])/,
    );
    const psl =
      ps && pol.masked[ps.index] === pol.stripped[ps.index] ? ps[1] : "";
    if (!psl || PROBE_STATIC_KEYS.some((k) => !psl.includes(k))) {
      fail(
        REL.gitPolicy,
        "PROBE_STATIC_CONFIG_OVERRIDES missing static probe defenses (#3405).",
      );
    }
    const sm = pol.liveStripped.match(
      /\bexport\s+const\s+REPO_LOCAL_CONFIG_SCOPES\s*=\s*new\s+Set\s*\(\s*\[([\s\S]*?)\]\s*\)/,
    );
    const scopes =
      sm && pol.masked[sm.index] === pol.stripped[sm.index] ? sm[1] : "";
    if (
      words("local worktree submodule").some(
        (sc) => !new RegExp(`["']${sc}["']`).test(scopes),
      )
    ) {
      fail(
        REL.gitPolicy,
        "REPO_LOCAL_CONFIG_SCOPES must include local/worktree/submodule (#3426).",
      );
    }
  }

  const gh = runTsFile(repoRoot, REL.gitHardening, "#3405/#3426", fail, {
    buildConfigProbeArgs: {
      c: "gitDevNullPath",
      l: "--no-pager --literal-pathspecs --includes --show-scope",
      s: "PROBE_STATIC_CONFIG_OVERRIDES",
      raw: /`core\.hooksPath=\$\{gitDevNullPath\(/,
    },
    parseScopedDangerousGitConfigInternal: {
      c: "collectDangerousDriverOverrides",
      l: "includeif. core.attributesfile include.path",
      s: "KNOWN_GIT_CONFIG_SCOPES REPO_LOCAL_CONFIG_SCOPES",
    },
    collectDangerousDriverOverrides: {
      s: "UNSAFE_DRIVER_SUBSECTION_RE MAX_DYNAMIC_GIT_DRIVERS MAX_DYNAMIC_GIT_OVERRIDE_BYTES",
      raw: [...DESKTOP_DYN_RES, /"core\.attributesFile"\s*,\s*""/],
    },
    validateRepoLocalIncludePaths: {
      c: "execGitConfigProbe fsp.lstat fsp.access isSymbolicLink",
      l: ["--show-origin", "-z", "--get-regexp", "^include\\\\.path$"],
    },
    hasBrokenGitDirFile: { c: "fsp.lstat isSymbolicLink", l: "gitdir:" },
    runDynamicGitConfigProbe: {
      c: "hasBrokenGitDirFile execGitConfigProbe parseScopedDangerousGitConfigInternal validateRepoLocalIncludePaths",
      s: "DANGEROUS_CONFIG_PROBE_REGEX",
    },
    resolveHardenedGitPrefixArgs: {
      c: "probeDynamicGitConfigOverrides hardenedGitPrefixArgs",
    },
    buildHardenedGitSubprocessEnv: {
      c: "probeDynamicGitConfigOverrides hardenedGitEnv staticHardenedGitConfigPairs",
      s: "GIT_CONFIG_COUNT",
      raw: [/`GIT_CONFIG_KEY_\$\{i\}`/, /`GIT_CONFIG_VALUE_\$\{i\}`/],
    },
    runHardenedGitWithStderr: {
      c: "resolveHardenedGitPrefixArgs hardenedGitEnv",
    },
    runHardenedGitBounded: { c: "resolveHardenedGitPrefixArgs hardenedGitEnv" },
  });
  if (
    gh &&
    /\bexport\s+(?:async\s+)?function\s+execGitConfigProbe\b/.test(gh.masked)
  ) {
    fail(REL.gitHardening, "execGitConfigProbe() must not be exported.");
  }
  return s.ok;
}

function buildHardeningAllowedSpawns(ghRaw) {
  const probe = extractJsTsCallableBody(ghRaw, "execGitConfigProbe");
  const stderr = extractJsTsCallableBody(ghRaw, "runHardenedGitWithStderr");
  const bounded = extractJsTsCallableBody(ghRaw, "runHardenedGitBounded");
  const hasPrefixGuard = (fn, sinkName) => {
    if (!fn) return false;
    const sinks = findAllCalls(fn.liveRawBody, fn.liveCodeBody, sinkName);
    if (!sinks.length) return false;
    const pm =
      /\bconst\s+([A-Za-z_$]\w*)\s*=\s*await\s+resolveHardenedGitPrefixArgs\s*\(/.exec(
        fn.liveCodeBody,
      );
    if (!pm || pm.index >= sinks[0].index) return false;
    const pv = escapeRegex(pm[1]);
    return (
      hasGuardedReturnBefore(
        fn.liveCodeBody,
        new RegExp(`\\bif\\s*\\(\\s*!\\s*${pv}\\.ok\\s*\\)`, "g"),
        sinks[0].index,
      ) >= 0
    );
  };
  const rules = [];
  if (probe) {
    rules.push({
      start: probe.bodyStart,
      end: probe.bodyEnd,
      ok: (h) =>
        h.kind === "execFile" &&
        /\bbuildConfigProbeArgs\s*\(/.test(h.arg1Raw) &&
        /\benv\s*(?:,|\}|:\s*env\b)/.test(h.args[2] ?? ""),
    });
  }
  if (stderr && hasPrefixGuard(stderr, "execFileAsync")) {
    rules.push({
      start: stderr.bodyStart,
      end: stderr.bodyEnd,
      ok: (h) =>
        h.kind === "execFile" &&
        /\.\.\.\s*prefix\.args\b/.test(h.arg1Raw) &&
        /\benv\s*:\s*hardenedGitEnv\s*\(/.test(h.args[2] ?? ""),
    });
  }
  if (bounded && hasPrefixGuard(bounded, "spawn")) {
    rules.push({
      start: bounded.bodyStart,
      end: bounded.bodyEnd,
      ok: (h) =>
        h.kind === "spawn" &&
        /\.\.\.\s*prefix\.args\b/.test(h.arg1Raw) &&
        /\benv\s*:\s*hardenedGitEnv\s*\(/.test(h.args[2] ?? ""),
    });
  }
  return rules;
}

function checkDesktopGitExecBoundaryAndCallers(repoRoot, err, metrics) {
  const R_EXEC = "desktop-git-authorized-exec-boundary";
  const files = walkFiles(
    repoRoot,
    REL.desktopSrc,
    EXCL_TS_DIRS,
    (n) => PROD_JS_TS_RE.test(n) && !EXCL_TS_FILE_RE.test(n),
  );
  metrics.desktopProdFilesScanned = files.length;
  if (!files.length) {
    err(R_EXEC, REL.desktopSrc, "No Desktop production TS/JS files found.");
    return false;
  }

  let wireOk = true;
  const failW = (rel, msg) => {
    wireOk = false;
    err("desktop-git-caller-wiring", rel, msg);
  };

  const ux = runTsFile(repoRoot, REL.uxV3, "#3405", failW, {
    resolveSafeGitArgsForRepo: { c: "resolveHardenedGitPrefixArgs" },
    buildReadOnlyGitEnv: {
      c: "hardenedGitEnv",
      s: "GIT_ALLOW_PROTOCOL GIT_NO_LAZY_FETCH",
    },
    buildShadowGitEnv: {
      c: "hardenedGitEnv",
      s: "GIT_ALLOW_PROTOCOL GIT_NO_LAZY_FETCH",
    },
  });
  const uxRanges = [];
  if (ux) {
    const prefRe =
      /\b(?:prefix|safePrefix)\s*=\s*(?:await\s+)?resolveSafeGitArgsForRepo\s*\(/;
    for (const [name, envHelper] of UX_CALLERS) {
      const fn = extractJsTsCallableBody(ux.raw, name);
      if (!fn || !prefRe.test(fn.liveCodeBody) || !hasCalls(fn, envHelper)) {
        failW(
          REL.uxV3,
          `${name}() detached from resolveSafeGitArgsForRepo/${envHelper} (#3405).`,
        );
      } else uxRanges.push([fn.bodyStart, fn.bodyEnd]);
    }
  }

  let authSpawns = 0;
  for (const f of files) {
    const raw = fs.readFileSync(f.absPath, "utf8");
    const hits = scanJsTsGitSpawns(raw, { jsx: f.relPath.endsWith(".tsx") });
    if (!hits.length) continue;
    const { relPath } = f;
    if (relPath === REL.gitHardening) {
      const rules = buildHardeningAllowedSpawns(raw);
      for (const h of hits) {
        const matched = rules.some(
          (r) => h.matchIndex >= r.start && h.matchIndex <= r.end && r.ok(h),
        );
        if (matched) authSpawns += 1;
        else
          err(
            R_EXEC,
            `${relPath}:${h.line}`,
            `Unhardened Git spawn (${h.callee}) in git-hardening.ts (#3405/#3426).`,
          );
      }
      continue;
    }
    if (relPath === REL.uxV3) {
      for (const h of hits) {
        if (
          h.kind === "execFile" &&
          uxRanges.some(([a, b]) => h.matchIndex >= a && h.matchIndex <= b) &&
          /\.\.\.\s*(?:prefix|safePrefix)\b/.test(h.arg1Raw) &&
          /\benv\b/.test(h.args[2] ?? "")
        )
          authSpawns += 1;
        else
          err(
            R_EXEC,
            `${relPath}:${h.line}`,
            `Unhardened Git spawn (${h.callee}) in ux-v3.ts (#3405).`,
          );
      }
      continue;
    }
    for (const h of hits) {
      err(
        R_EXEC,
        `${relPath}:${h.line}`,
        `Unauthorized Git spawn via ${h.callee}(${h.arg0Raw}). Route through git-hardening.ts (#3405/#3426).`,
      );
    }
  }
  metrics.desktopAuthorizedGitSpawns = authSpawns;

  runTsFile(repoRoot, REL.workspaceInspector, "#3405/#3426", failW, {
    runGit: { c: "runHardenedGit" },
    runGitDiffBounded: { c: "runHardenedGitBounded" },
    readGitHeaderSummary: { c: "runGit", l: "--ignore-submodules=all" },
    inspectWorkspaceGit: {
      c: "runGit",
      l: "--no-ext-diff --no-textconv --ignore-submodules=all",
    },
  });
  const wt = runTsFile(repoRoot, REL.worktreeService, "#3405/#3426", failW, {
    "#runGit": { c: "runHardenedGitWithStderr" },
    removeWorktree: { l: "--ignore-submodules=all" },
  });
  if (wt) {
    const fn = extractJsTsCallableBody(wt.raw, "defaultDetectPr");
    const sinks = fn
      ? findAllCalls(fn.liveRawBody, fn.liveCodeBody, "execFileAsync")
      : [];
    const hm = fn
      ? /\bconst\s+([A-Za-z_$]\w*)\s*=\s*await\s+buildHardenedGitSubprocessEnv\s*\(\s*dirReal\b/.exec(
          fn.liveCodeBody,
        )
      : null;
    const hv = hm ? escapeRegex(hm[1]) : "";
    const guardIdx =
      fn && hm && sinks.length
        ? hasGuardedReturnBefore(
            fn.liveCodeBody,
            new RegExp(`\\bif\\s*\\(\\s*!\\s*${hv}\\.ok\\s*\\)`, "g"),
            sinks[0].index,
          )
        : -1;
    const allSpread =
      Boolean(hv) &&
      sinks.length > 0 &&
      sinks.every((call) =>
        new RegExp(`\\.\\.\\.\\s*${hv}\\.env\\b`).test(call.args[2] ?? ""),
      );
    if (!hm || guardIdx < 0 || !allSpread) {
      failW(
        REL.worktreeService,
        "defaultDetectPr() must guard buildHardenedGitSubprocessEnv(dirReal) before every execFileAsync() and spread its env (#3405).",
      );
    }
  }
  return wireOk;
}

// --- Surface B (#3407): TeamHub Git Precheck Symlink/Reflog/Git 2.54 Hooks ---

const TH_BANNED_FLAGS = words(
  "--no-ignore-submodules --ignore-submodules --recurse-submodules --reflog --walk-reflogs --default --alternate-refs --ext-diff --textconv --filters",
);
const TH_CONFIG_ENTRIES = words(
  "core.fsmonitor=false core.sshCommand=false submodule.recurse=false diff.ignoreSubmodules=all diff.external= credential.helper=",
);
const TH_ENV_RES = [
  /"GIT_NO_LAZY_FETCH"\]\s*=\s*"1"/,
  /"GIT_ALLOW_PROTOCOL"\]\s*=\s*""/,
  /"GIT_CONFIG_NOSYSTEM"\]\s*=\s*"1"/,
  /"GIT_CONFIG_COUNT"\]\s*=/,
];

function checkTeamHubGitPrecheck(repoRoot, err, metrics) {
  let coreOk = true;
  const failC = (rel, msg) => {
    coreOk = false;
    err("teamhub-git-precheck-core-invariants", rel, msg);
  };
  runGoFile(repoRoot, TH_FILES.runner, "#3407", failC, {
    buildPrecheckProcessVars: { c: "applyHardenedGitPrecheckEnv" },
  });
  runGoFile(repoRoot, TH_FILES.cfg, "#3407", failC, {
    isBlockedRepoGitConfigKey: {
      l: "hook. .gitdir extensions.submodulepathconfig filter. include. includeif. core.attributesfile diff.external core.gitproxy",
    },
    isBannedGitShowOrBlameLongFlag: {
      l: "--reflog --walk-reflogs --default --alternate-refs",
    },
  });
  const pol = runGoFile(repoRoot, TH_FILES.pol, "#3407", failC, {
    isBannedReadOnlyGitFlag: { code: /\brange\s+bannedGitLongFlags\b/ },
    hardenGitPrecheckBaseArgs: { code: /\brange\s+gitPrecheckConfig\b/ },
    hardenGitPrecheckArgsWithOptions: {
      code: /\brange\s+gitPrecheckConfig\b/,
      l: "--no-ext-diff --no-textconv --ignore-submodules=all --no-notes",
    },
    applyHardenedGitPrecheckEnv: {
      code: /\brange\s+gitPrecheckConfig\b/,
      raw: TH_ENV_RES,
    },
  });
  if (pol) {
    const bannedVar = extractGoTopLevelVarBody(
      pol.liveStripped,
      pol.liveMasked,
      "bannedGitLongFlags",
    );
    if (
      !bannedVar ||
      TH_BANNED_FLAGS.some((flag) => !hasGoLit(bannedVar, flag))
    ) {
      failC(
        TH_FILES.pol,
        "var bannedGitLongFlags missing required banned Git flags (#3407).",
      );
    }
    const cfgVar = extractGoTopLevelVarBody(
      pol.liveStripped,
      pol.liveMasked,
      "gitPrecheckConfig",
    );
    if (
      !cfgVar ||
      TH_CONFIG_ENTRIES.some((entry) => !hasGoLit(cfgVar, entry)) ||
      !hasLiveGoMatch(cfgVar, /"core\.hooksPath="\s*\+\s*os\.DevNull\b/) ||
      !hasLiveGoMatch(cfgVar, /"core\.attributesFile="\s*\+\s*os\.DevNull\b/)
    ) {
      failC(
        TH_FILES.pol,
        "var gitPrecheckConfig missing required hardened Git config overrides (#3407).",
      );
    }
    const banFn = findGoFn(pol.fns, "isBannedReadOnlyGitFlag");
    const gRe = /\bhasBundledShortFlag\s*\(\s*arg\s*,\s*'g'\s*,/g;
    const gBans = banFn
      ? [...banFn.liveRawBody.matchAll(gRe)].filter(
          (m) => banFn.liveCodeBody[m.index] === banFn.liveRawBody[m.index],
        ).length
      : 0;
    if (
      gBans < 6 ||
      !hasLiveGoMatch(
        banFn,
        /\bhasBundledShortFlag\s*\(\s*arg\s*,\s*'g'\s*,\s*""\s*\)/,
      )
    ) {
      failC(
        TH_FILES.pol,
        "isBannedReadOnlyGitFlag() missing global -g ban (#3407).",
      );
    }
    checkTeamHubPrecheckClausesOrder(pol, TH_FILES.pol, failC);
  }
  runGoFile(repoRoot, TH_FILES.ctrl, "#3407", failC, {
    hasGitUnsafeOutsideSymlinkRevSyntax: { l: "@{ ^{ ^! ^@ ^-" },
    runGitRevsOnlyProbe: {
      c: "isLowerHexString",
      l: "core.warnAmbiguousRefs=true --revs-only --end-of-options",
    },
    resolveConfinedGitOutsideSymlinkOperandSHAs: {
      c: "hasGitUnsafeOutsideSymlinkRevSyntax splitGitRevPathSpec splitGitDotRange runGitRevsOnlyProbe resolveGitSingleCommitSHA",
    },
    verifyConfinedGitOutsideSymlinkDirsUnusedInHistory: {
      c: "collectGitOutsideSymlinkOperandSpecs resolveConfinedGitOutsideSymlinkOperandSHAs runGitHistoryUnusedProbe",
      l: "--reflog --full-history --literal-pathspecs :(literal,icase)",
    },
  });
  runGoFile(repoRoot, TH_FILES.fol, "#3407", failC, {
    resolveGitSingleCommitSHA: {
      c: "isLowerHexString",
      l: "core.warnAmbiguousRefs=true --verify --end-of-options ^{commit}",
    },
  });
  runGoFile(repoRoot, TH_FILES.rt, "#3407", failC, {
    verifyConfinedGitRuntimePolicy: {
      c: "verifyConfinedGitControlFiles verifyConfinedGitOutsideSymlinkDirsUnusedInHistory verifyConfinedGitObjectOperands",
    },
    verifyConfinedGitObjectOperands: {
      c: "splitGitDotRange stripGitCaretRangeSuffix isConfinedExistingGitWorktreePath runGitRevsOnlyProbe",
      raw: /\bcase\s+"grep"\s*,\s*"log"\s*:/,
    },
    isConfinedExistingGitWorktreePath: {
      c: "os.Lstat isPrecheckReparsePoint isProtectedPrecheckPath precheckFileLinkCount",
      s: "os.ModeSymlink",
      code: /\blinks\s*==\s*1\b/,
    },
  });

  const goFiles = walkFiles(
    repoRoot,
    REL.teamhubRoot,
    EXCL_GO_DIRS,
    (n) => n.endsWith(".go") && !n.endsWith("_test.go"),
  );
  metrics.teamhubProdGoFilesScanned = goFiles.length;
  if (!goFiles.length) {
    err(
      "teamhub-git-authorized-exec-boundary",
      REL.teamhubRoot,
      "No TeamHub production Go files found.",
    );
    return false;
  }
  const byDir = new Map();
  for (const f of goFiles) {
    const d = path.dirname(f.absPath);
    (byDir.get(d) ?? byDir.set(d, []).get(d)).push(f);
  }
  for (const dirFiles of byDir.values()) {
    const entries = dirFiles.map((file) => ({
      file,
      raw: fs.readFileSync(file.absPath, "utf8"),
    }));
    const pkgBindings = collectGoStringBindings(entries.map((e) => e.raw));
    for (const { file, raw } of entries) {
      for (const h of scanGoGitSpawns(raw, pkgBindings)) {
        err(
          "teamhub-git-authorized-exec-boundary",
          `${file.relPath}:${h.line}`,
          `Unauthorized Git exec via ${h.callee}(${h.binRaw}). Route through reminder precheck (#3407).`,
        );
      }
    }
  }
  return coreOk;
}

// --- Surface C (#3425): Local-Daemon Skills Hardlink, Control-Char & DOS ---

const DOS_NAMES = words("CON PRN AUX NUL CONIN CONOUT CONIN$ CONOUT$ COM LPT");

function checkDosParity(goFile, requireAsciiToUpper, fail) {
  const fn = findGoFn(goFile.fns, "isWindowsReservedDeviceName");
  const has09 =
    hasLiveGoMatch(fn, /'0'/) &&
    hasLiveGoMatch(fn, /'9'/) &&
    !hasLiveGoMatch(fn, /d\s*<\s*'1'/);
  const hasSup = ["\\u00b9", "\\u00b2", "\\u00b3"].every((u) =>
    hasLiveGoMatch(fn, new RegExp(`["']${escapeRegex(u)}["']`)),
  );
  if (
    !hasLiveGoCalls(fn, "strings.TrimSpace") ||
    DOS_NAMES.some((n) => !hasGoLit(fn, n)) ||
    !has09 ||
    !hasSup
  ) {
    fail(
      goFile.relPath,
      "isWindowsReservedDeviceName() drifted from unified DOS coverage (#3425).",
    );
  }
  if (
    requireAsciiToUpper &&
    (!hasLiveGoCalls(fn, "asciiToUpper") ||
      /\bstrings\.ToUpper\s*\(/.test(fn?.liveCodeBody ?? ""))
  ) {
    fail(
      goFile.relPath,
      "isWindowsReservedDeviceName() must use asciiToUpper() not strings.ToUpper() (#3425).",
    );
  }
}

function checkLocalDaemonSkillsConfinement(repoRoot, err, metrics) {
  let [coreOk, wireOk] = [true, true];
  const failC = (rel, msg) => {
    coreOk = false;
    err("daemon-skills-hardlink-control-dos-invariants", rel, msg);
  };
  const failW = (rel, msg) => {
    wireOk = false;
    err("daemon-skills-validator-wiring", rel, msg);
  };
  const gC = (sub, specs) =>
    runGoFile(repoRoot, `${LD}${sub}`, "#3425", failC, specs);
  const gW = (sub, specs) =>
    runGoFile(repoRoot, `${LD}${sub}`, "#3425", failW, specs);

  gC("workspace/harness_skills_link_unix.go", {
    verifySingleLinkFile: {
      c: "IsRegular",
      s: "syscall.Stat_t",
      code: /\bstat\.Nlink\s*!=\s*1\b/,
    },
  });
  gC("workspace/harness_skills_link_windows.go", {
    verifySingleLinkFile: {
      c: "windows.GetFileType windows.GetFileInformationByHandle",
      s: "windows.FILE_TYPE_DISK windows.FILE_ATTRIBUTE_REPARSE_POINT",
      code: /\bbhfi\.NumberOfLinks\s*!=\s*1\b/,
    },
  });
  gC("linger/localskills/owner_unix.go", {
    assertSafeStat: {
      l: "LOCAL_SKILL_PERMISSIONS_UNSAFE",
      s: "syscall.Stat_t",
      code: /\bIsRegular\s*\(\s*\)\s*&&\s*stat\.Nlink\s*!=\s*1\b/,
    },
    openSkillDir: { c: "assertSafeStat", s: "syscall.O_NOFOLLOW" },
    openChild: {
      c: "isUnsafeSkillPathSegment assertSafeStat",
      s: "unix.O_NOFOLLOW",
    },
  });
  gC("linger/localskills/owner_windows.go", {
    openSkillDir: {
      c: "hasWindowsIllegalFilenameChar privatefs.CheckFile",
      s: "windows.FILE_ATTRIBUTE_REPARSE_POINT",
    },
    openChild: {
      c: "isUnsafeSkillPathSegment privatefs.CheckFile",
      s: "windows.FILE_OPEN_REPARSE_POINT windows.FILE_ATTRIBUTE_REPARSE_POINT",
    },
  });
  gC("platform/privatefs/privatefs_windows.go", {
    validateHandle: {
      s: "windows.FILE_ATTRIBUTE_REPARSE_POINT",
      code: /\binfo\.NumberOfLinks\s*!=\s*1\b/,
    },
  });
  const lsWp = gC("linger/localskills/winpath.go", {
    hasWindowsIllegalFilenameChar: { s: "unicode.IsControl" },
    isUnsafeSkillPathSegment: {
      c: "hasWindowsIllegalFilenameChar hasWin32TrailingSpaceOrDotSegment isWindowsReservedDeviceName",
    },
    hasUnsafeSkillPathInRelPath: {
      c: "hasWin32TrailingSpaceOrDotInPath hasWindowsReservedDeviceNameInPath hasWindowsIllegalFilenameCharInRelPath",
    },
  });
  if (lsWp) checkDosParity(lsWp, false, failC);
  const wsWp = gC("workspace/codex_skills_winpath.go", {
    IsUnsafeWindowsPathSegment: {
      c: "hasWin32TrailingSpaceOrDotSegment isWindowsReservedDeviceName",
      s: "unicode.IsControl",
    },
  });
  if (wsWp) checkDosParity(wsWp, false, failC);
  const ctxFp = gC("linger/context/filesystem_path.go", {
    validateWindowsRelativePath: {
      c: "isWindowsReservedDeviceName",
      s: "unicode.IsControl",
    },
  });
  if (ctxFp) checkDosParity(ctxFp, true, failC);

  const hsFile = gW("workspace/harness_skills.go", {
    readConfinedSkillManifestChecked: {
      c: "openSkillRoot os.SameFile verifySingleLinkFile",
    },
    DiscoverHarnessSkills: {
      c: "safeSkillDiscoveryComponent isWithinAnyCanonicalRoot readConfinedSkillManifestChecked ParseHarnessSkillManifest",
    },
  });
  if (hsFile) checkHarnessSkillsReadOrder(hsFile, failW);

  const insFile = gW("linger/localskills/inspect.go", {
    isUnsafeCandidateErrorCode: {
      l: "LOCAL_SKILL_PERMISSIONS_UNSAFE LOCAL_SKILL_OWNER_UNSAFE LOCAL_SKILL_SYMLINK_UNSUPPORTED LOCAL_SKILL_UNSAFE_PATH LOCAL_SKILL_PATH_UNSAFE LOCAL_SKILL_SPECIAL_FILE_UNSUPPORTED",
    },
    inspectCandidateWithHook: {
      c: "isUnsafeSkillPathSegment openOwnedAndPrivateSkillDir inspectSkillDirWithHook",
      code: /!\s*isUnsafeCandidateErrorCode\s*\(/,
    },
    inspectSkillDirWithHook: {
      c: "isUnsafeSkillPathSegment collectFilesFromDir",
    },
    collectFilesFromDir: {
      c: "validateRelativePath isSecurityTreeError",
      l: "SKILL.md",
      s: "deferredManifest",
    },
    openOwnedAndPrivateSkillDir: { c: "hasUnsafeSkillPathInRelPath" },
    validateRelativePath: { c: "isUnsafeSkillPathSegment" },
  });
  if (insFile) checkInspectOrderInvariants(insFile, failW);

  const catFile = gW("linger/localskills/catalog.go", {
    scan: {
      c: "newHarnessNativeTracker inspectCandidateWithHook harnessTracker.applyReady",
    },
  });
  if (catFile && /\bDiscoverHarnessSkills\b/.test(catFile.liveMasked)) {
    failW(
      catFile.relPath,
      "catalog.go must not reference DiscoverHarnessSkills anywhere (file-wide ban #3425).",
    );
  }
  gW("linger/localskills/harness_native.go", {
    inspectCrossRootHarnessEntry: {
      c: "hasUnsafeSkillPathInRelPath openOwnedAndPrivateSkillDir inspectSkillDirWithHook isUnsafeCandidateErrorCode",
    },
  });
  gW("linger/context/skill_packages.go", {
    validSkillPackageName: { c: "validateWindowsRelativePath" },
    safeSkillPath: { c: "validateWindowsRelativePath" },
    skillMapping: { c: "validSkillPackageName" },
    extractSkillPackage: { c: "safeSkillPath" },
  });
  gW("linger/context/view_store.go", {
    fetchManifest: { c: "validSkillPackageName" },
  });

  metrics.skillsConfinementCoreOk = coreOk;
  metrics.skillsValidatorWiringOk = wireOk;
}

export function checkWave6GitRceSkillsConfinementRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const violations = [];
  const err = (rule, loc, msg) =>
    violations.push(`[${GUARD_ID}][${rule}] ${loc}: ${msg}`);
  const m = {
    desktopGitCoreOk: false,
    desktopProdFilesScanned: 0,
    desktopAuthorizedGitSpawns: 0,
    desktopCallerWiringOk: false,
    teamhubGitPrecheckCoreOk: false,
    teamhubProdGoFilesScanned: 0,
    skillsConfinementCoreOk: false,
    skillsValidatorWiringOk: false,
  };
  m.desktopGitCoreOk = checkDesktopGitCoreHardening(repoRoot, err);
  m.desktopCallerWiringOk = checkDesktopGitExecBoundaryAndCallers(
    repoRoot,
    err,
    m,
  );
  m.teamhubGitPrecheckCoreOk = checkTeamHubGitPrecheck(repoRoot, err, m);
  checkLocalDaemonSkillsConfinement(repoRoot, err, m);
  return {
    id: GUARD_ID,
    ok: violations.length === 0,
    measured: { ...m, violationCount: violations.length },
    violations,
    ratchetDownCandidates: [],
    ratchetUpCandidates: [],
  };
}

export const runWave6GitRceSkillsConfinementRatchet = (opts = {}) =>
  checkWave6GitRceSkillsConfinementRatchet(opts.repoRoot ?? REPO_ROOT_DEFAULT);

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--repo");
  const res = checkWave6GitRceSkillsConfinementRatchet(
    i >= 0 && args[i + 1] ? path.resolve(args[i + 1]) : REPO_ROOT_DEFAULT,
  );
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  process.exitCode = res.ok ? 0 : 1;
}
