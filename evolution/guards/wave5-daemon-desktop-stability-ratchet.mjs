#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchet for Guard 55 (v0.9.0 Dogfood P1 stability boundaries, locked at zero debt after PR #1624):
// - #1621 (Local-Daemon host memory pressure prepare/evict thrash loop):
//   * handleProviderPrepare in apps/computer/local-daemon/internal/daemon/provider_prepare.go must check
//     host memory pressure (via CurrentHostMemoryPressure / lastHostMemoryPressure.Load / sampleHostMemorySnapshot)
//     before spawning runProviderPrepare, and memory_pressure.go CurrentHostMemoryPressure must read lastHostMemoryPressure.Load().
// - #1622 (Desktop deferred background upgrade double reload -> macOS white screen & lost AXWebArea):
//   * Deferred backend upgrade (apps/desktop/src/main/deferred-upgrade-wiring.ts + window-manager.ts + local-server.ts)
//     must perform at most ONE reload/navigation (deferring resume_ready/resume_revived/port_moved during
//     applyDeferredSourceUpgrade via windows.deferBackendNavigation or suppressing #ready() navigation) and
//     must never fire both resume_revived loadURL() and unconditional reloadIgnoringCache().

import path from "node:path";
import { fileURLToPath } from "node:url";

import { readGoFnBlock } from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readBalancedBraces,
  readTsMethodBlock,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG55 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  collectCalledGoHelperBodies,
  escapeRegex,
  findGoIfOpenBrace,
  isAlwaysFalseExpr,
  loadGuardBaseline,
  loadSourceFiles,
  readBalancedParens,
  stripDeadFalseBranches,
} from "./wave4-static-analysis-helpers.mjs";

const PRESSURE_SOURCE_RE =
  /\b(?:lastHostMemoryPressure(?:\.Load\s*\(\s*\))?|CurrentHostMemoryPressure\s*\(\s*\)|sampleHostMemorySnapshot\s*\(\s*\)|hostMemoryPressure(?:Level|State)?\s*\(\s*\))/;

function goHelperReadsLiveMemoryPressure(helperBody) {
  const live = stripDeadFalseBranches(helperBody);
  if (!PRESSURE_SOURCE_RE.test(live)) return false;
  if (/^\s*\{\s*return\s+false\s*\}\s*$/.test(live)) return false;
  return /\breturn\b/.test(live);
}

function handleProviderPrepareChecksHostMemoryPressure(
  providerPrepareGo,
  memoryPressureGo,
) {
  const fn = readGoFnBlock(providerPrepareGo, "handleProviderPrepare");
  if (!fn) return false;
  const liveFn = stripDeadFalseBranches(fn);
  const spawnIdx = liveFn.search(/\bgo\s+func\s*\(|\brunProviderPrepare\s*\(/);
  const preSpawn = spawnIdx >= 0 ? liveFn.slice(0, spawnIdx) : liveFn;

  // If handleProviderPrepare delegates to CurrentHostMemoryPressure(), verify memory_pressure.go
  // actually reads d.lastHostMemoryPressure.Load() (not a constant "normal" stub).
  const usesCurrentMethod = /\bCurrentHostMemoryPressure\s*\(\s*\)/.test(
    preSpawn,
  );
  if (usesCurrentMethod) {
    const curFn = readGoFnBlock(memoryPressureGo, "CurrentHostMemoryPressure");
    const liveCur = curFn ? stripDeadFalseBranches(curFn) : "";
    if (!/\blastHostMemoryPressure\.Load\s*\(\s*\)/.test(liveCur)) {
      return false;
    }
  }

  const pressureVars = new Set();
  for (const m of preSpawn.matchAll(
    /(?:^|[\n;{])[ \t]*(?:(?:[A-Za-z_]\w*|_)\s*,\s*)*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*[^\n;{}]*\b(?:lastHostMemoryPressure\.Load|CurrentHostMemoryPressure|sampleHostMemorySnapshot)\s*\(/gm,
  )) {
    pressureVars.add(m[1]);
  }
  const helperBodies = collectCalledGoHelperBodies(
    providerPrepareGo,
    preSpawn,
    2,
  );
  const pressureHelpers = new Set(
    helperBodies
      .filter((h) => goHelperReadsLiveMemoryPressure(h.body))
      .map((h) => h.name),
  );
  for (const helperName of pressureHelpers) {
    for (const m of preSpawn.matchAll(
      new RegExp(
        `(?:^|[\\n;{])[ \\t]*(?!_\\b)([A-Za-z_]\\w*)\\s*:?=\\s*[^\\n;{}]*\\b${escapeRegex(helperName)}\\s*\\(`,
        "gm",
      ),
    )) {
      pressureVars.add(m[1]);
    }
  }

  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(preSpawn)) !== null) {
    const bIdx = findGoIfOpenBrace(preSpawn, m.index + 2);
    if (bIdx < 0) continue;
    const cond = preSpawn.slice(m.index + 2, bIdx);
    if (isAlwaysFalseExpr(cond)) continue;
    const body = readBalancedBraces(preSpawn, bIdx);
    if (!body || !/\breturn\b/.test(stripDeadFalseBranches(body))) continue;

    const checksDirect =
      PRESSURE_SOURCE_RE.test(cond) &&
      /(?:!=\s*"normal"|==\s*"(?:warning|critical)"|\b(?:warning|critical)\b)/.test(
        cond,
      );
    const checksBoundVar = [...pressureVars].some((v) => {
      const ev = escapeRegex(v);
      return (
        new RegExp(
          `\\b${ev}\\s*(?:!=\\s*"normal"|==\\s*"(?:warning|critical)")`,
        ).test(cond) ||
        (pressureHelpers.size > 0 && new RegExp(`^\\s*${ev}\\s*$`).test(cond))
      );
    });
    const checksHelperCall = [...pressureHelpers].some((h) =>
      new RegExp(`\\b${escapeRegex(h)}\\s*\\(`).test(cond),
    );
    if (checksDirect || checksBoundVar || checksHelperCall) {
      return true;
    }
  }
  return false;
}

function resumeInnerGatesReadyOnOption(
  resumeInnerBody,
  optName,
  expectedFalse,
) {
  const live = stripDeadFalseBranches(resumeInnerBody);
  const readyMatch = /\bthis\.#ready\s*\(/.exec(live);
  if (!readyMatch) return true;
  const escapedOpt = escapeRegex(optName);
  const optRef = new RegExp(`\\boptions\\??\\.${escapedOpt}\\b`);
  const beforeReady = live.slice(0, readyMatch.index);

  const ifRe = /\bif\s*\(/g;
  let m;
  while ((m = ifRe.exec(beforeReady)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const condParens = readBalancedParens(live, openIdx);
    if (!condParens) continue;
    const cond = condParens.slice(1, -1);
    if (isAlwaysFalseExpr(cond) || !optRef.test(cond)) continue;
    const afterCondIdx = openIdx + condParens.length;
    const ws = live.slice(afterCondIdx).match(/^\s*/)?.[0].length ?? 0;
    const bodyStart = afterCondIdx + ws;
    if (live[bodyStart] === "{") {
      const body = readBalancedBraces(live, bodyStart);
      if (!body) continue;
      const bodyEnd = bodyStart + body.length;
      if (readyMatch.index > bodyStart && readyMatch.index < bodyEnd) {
        const polarityOk = expectedFalse
          ? new RegExp(`\\boptions\\??\\.${escapedOpt}\\s*!==?\\s*false`).test(
              cond,
            ) || !new RegExp(`!\\s*options\\??\\.${escapedOpt}`).test(cond)
          : new RegExp(`!\\s*options\\??\\.${escapedOpt}`).test(cond) ||
            new RegExp(`\\boptions\\??\\.${escapedOpt}\\s*!==?\\s*true`).test(
              cond,
            );
        if (polarityOk) return true;
      }
    } else {
      const semi = live.indexOf(";", bodyStart);
      const stmtEnd = semi >= 0 ? semi : live.length;
      if (readyMatch.index >= bodyStart && readyMatch.index < stmtEnd) {
        const polarityOk = expectedFalse
          ? new RegExp(`\\boptions\\??\\.${escapedOpt}\\s*!==?\\s*false`).test(
              cond,
            )
          : new RegExp(`!\\s*options\\??\\.${escapedOpt}`).test(cond);
        if (polarityOk) return true;
      }
    }
  }
  return false;
}

function windowManagerHonorsDeferBackendNavigation(windowManagerTs) {
  const setServerFn = readTsMethodBlock(windowManagerTs, "setServer");
  const liveSetServer = setServerFn ? stripDeadFalseBranches(setServerFn) : "";
  const navIdx = liveSetServer.search(/\bthis\.#navigateToServer\s*\(/);
  if (navIdx < 0) return false;
  const beforeNav = liveSetServer.slice(0, navIdx);
  const defersServerLoad =
    /\bif\s*\(\s*this\.deferBackendNavigation\?\.\s*\([^)]*\)\s*\)\s*(?:\{[^}]*)?\breturn\s+true\b/.test(
      beforeNav,
    );
  const loadLocalFn = readTsMethodBlock(windowManagerTs, "#loadLocal");
  const liveLoadLocal = loadLocalFn ? stripDeadFalseBranches(loadLocalFn) : "";
  const defersLocalShell =
    Boolean(liveLoadLocal) &&
    /\bif\s*\(\s*this\.deferBackendNavigation\b[^)]*mode\s*!==?\s*["']failed["']\s*\)\s*(?:\{[^}]*)?\breturn\b/.test(
      liveLoadLocal,
    );
  return defersServerLoad && defersLocalShell;
}

function deferredBackendUpgradeAvoidsDoubleReload(
  localServerTs,
  wiringTs,
  windowManagerTs,
) {
  const applyFn = readTsMethodBlock(
    localServerTs,
    "applyDeferredSourceUpgrade",
  );
  const resumeInnerFn = readTsMethodBlock(localServerTs, "#resumeInner");
  const coordFn =
    extractTsFnG55(wiringTs, "createDesktopDeferredUpgradeCoordinator") ||
    extractTsFnG55(wiringTs, "createDeferredBackgroundUpgradeCoordinator");
  if (!applyFn || !resumeInnerFn || !coordFn) return false;

  const liveApply = stripDeadFalseBranches(applyFn);
  const liveCoord = stripDeadFalseBranches(coordFn);

  // Extract onSwitchCompleted callback body from wiring coordinator.
  const onSwitchMatch =
    /\bonSwitchCompleted\s*:\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{/.exec(
      liveCoord,
    );
  const onSwitchBody = onSwitchMatch
    ? readBalancedBraces(
        liveCoord,
        onSwitchMatch.index + onSwitchMatch[0].length - 1,
      )
    : liveCoord;
  if (!onSwitchBody) return false;
  const liveOnSwitch = stripDeadFalseBranches(onSwitchBody);

  // Path A (PR #1624 architecture): wiring installs windows.deferBackendNavigation around
  // applyDeferredSourceUpgrade (cleaned up in finally), window-manager honors it, and
  // reloadForBackendUpgrade executes at most one reload/loadServer (early return after reloadIgnoringCache).
  const installsDeferHook =
    /\bwindows\.deferBackendNavigation\s*=\s*\(/.test(liveCoord) &&
    /["']resume_revived["']/.test(liveCoord) &&
    /["']resume_ready["']/.test(liveCoord) &&
    /\bfinally\s*\{[^}]*\bwindows\.deferBackendNavigation\s*=\s*undefined\b/.test(
      liveCoord,
    );
  const reloadHelperFn = extractTsFnG55(wiringTs, "reloadForBackendUpgrade");
  const liveReloadHelper = reloadHelperFn
    ? stripDeadFalseBranches(reloadHelperFn)
    : "";
  const helperSingleReload =
    Boolean(liveReloadHelper) &&
    /\breloadIgnoringCache\s*\(\s*\)\s*;\s*return\s*;/.test(liveReloadHelper);
  if (
    installsDeferHook &&
    windowManagerHonorsDeferBackendNavigation(windowManagerTs) &&
    (/\breloadForBackendUpgrade\s*\(/.test(liveOnSwitch)
      ? helperSingleReload
      : true)
  ) {
    return true;
  }

  // Path B: onSwitchCompleted no longer triggers a second reload (no reloadIgnoringCache / reloadForBackendUpgrade).
  const onSwitchReloads =
    /\.\s*reloadIgnoringCache\s*\(|\breloadForBackendUpgrade\s*\(/.test(
      liveOnSwitch,
    );
  if (!onSwitchReloads) {
    return true;
  }

  // Path C: applyDeferredSourceUpgrade suppresses #ready() navigation during deferred switch
  // AND #resumeInner actively gates this.#ready(...) on that exact option.
  const suppressOpts = [
    { name: "skipReadyNavigation", valRe: /:\s*true\b/, expectedFalse: false },
    {
      name: "suppressReadyNavigation",
      valRe: /:\s*true\b/,
      expectedFalse: false,
    },
    { name: "deferReadyNavigation", valRe: /:\s*true\b/, expectedFalse: false },
    { name: "skipNavigation", valRe: /:\s*true\b/, expectedFalse: false },
    { name: "suppressReady", valRe: /:\s*true\b/, expectedFalse: false },
    { name: "notifyReady", valRe: /:\s*false\b/, expectedFalse: true },
    { name: "emitReady", valRe: /:\s*false\b/, expectedFalse: true },
  ];
  for (const opt of suppressOpts) {
    const passRe = new RegExp(`\\b${opt.name}\\s*${opt.valRe.source}`);
    if (
      passRe.test(liveApply) &&
      resumeInnerGatesReadyOnOption(resumeInnerFn, opt.name, opt.expectedFalse)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Guard 55 (#1621 + #1622, monotonic subset — zero debt after PR #1624):
 * Tracks Daemon host-memory-pressure provider-prepare thrash prevention (#1621)
 * and Desktop deferred-upgrade single-reload coordination (#1622).
 */
export function checkDaemonMemoryPressureAndDesktopDeferredReloadBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "daemon-memory-pressure-and-desktop-deferred-reload-boundary";
  const rels = {
    providerPrepare:
      "apps/computer/local-daemon/internal/daemon/provider_prepare.go",
    memoryPressure:
      "apps/computer/local-daemon/internal/daemon/memory_pressure.go",
    localServer: "apps/desktop/src/main/local-server.ts",
    deferredWiring: "apps/desktop/src/main/deferred-upgrade-wiring.ts",
    windowManager: "apps/desktop/src/main/window-manager.ts",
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

  const observedGaps = [];
  if (
    !handleProviderPrepareChecksHostMemoryPressure(
      loaded.providerPrepare,
      loaded.memoryPressure,
    )
  ) {
    observedGaps.push(
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
    );
  }
  if (
    !deferredBackendUpgradeAvoidsDoubleReload(
      loaded.localServer,
      loaded.deferredWiring,
      loaded.windowManager,
    )
  ) {
    observedGaps.push(
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    );
  }
  observedGaps.sort();

  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "daemon_desktop_stability_legacy_gaps",
    observedGaps,
    allowedLegacyGaps: effectiveBaseline.daemon_desktop_stability_legacy_gaps,
    violationMessages: {
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure": `[${guardId}] handleProviderPrepare (${rels.providerPrepare}) must check live host memory pressure (CurrentHostMemoryPressure -> lastHostMemoryPressure.Load) and return early before spawning runProviderPrepare to prevent 20s prepare->evict thrashing (#1621).`,
      "desktop-deferred-upgrade:single-reload-without-double-navigation": `[${guardId}] Deferred backend upgrade (${rels.deferredWiring} + ${rels.windowManager} + ${rels.localServer}) must perform at most one navigation/reload instead of firing both resume_revived loadURL and reloadIgnoringCache (#1622).`,
    },
    ratchetReason: (gap) =>
      `Daemon/Desktop stability gap "${gap}" is now fixed; tighten daemon_desktop_stability_legacy_gaps in ratchet-baselines.json (#1621/#1622).`,
  });

  return {
    id: guardId,
    ok: monotonic.violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      observedGaps,
    },
    violations: monotonic.violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

function main() {
  const result = checkDaemonMemoryPressureAndDesktopDeferredReloadBoundary();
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
