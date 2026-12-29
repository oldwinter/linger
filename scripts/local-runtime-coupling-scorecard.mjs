#!/usr/bin/env node
// Wave 3 P1-11 (Seam 6): Deterministic 6-Seam Runtime-Coupling Gate & 24 GiB Scorecard.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SCORECARD_SCHEMA_VERSION =
  "linger.local-runtime-coupling-scorecard/v1";
export const GIB_BYTES = 1024 ** 3;
export const SAFE_24GIB_CEILING_BYTES = 15.5 * GIB_BYTES;
export const G1_NEW_FILE_MAX_LINES = 1000;
export const THINK_GEARS_CONCISE_MAX_LINES = 450;
export const SCORECARD_SCRIPT_MAX_LINES = 650;
export const EVOLUTION_GUARD_MAX_LINES = 80;
export const SEAM_IDS = Object.freeze(
  "seam_1_omlx_prefix_warmup seam_2_thinking_gears_compaction seam_3_memory_arbiter_stall_abort seam_4_privacy_airlock_boundary seam_5_mobile_edgemodel_budget seam_6_scorecard_regression_gate".split(
    " ",
  ),
);
export const DEFAULT_REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const LD = "apps/computer/local-daemon";
const MARKER = "<!-- LINGER_STATIC_PREFIX_END -->";
const CLI_USAGE =
  "Usage: node scripts/local-runtime-coupling-scorecard.mjs [--json|--markdown] [--out <path>] [--check] [--repo-root <dir>] [--run-live-tests] [--help]";
const GO_STR = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`/g;
const JS_STR = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;
const GO_TOK = new RegExp(`//[^\\n]*|/\\*[\\s\\S]*?\\*/|${GO_STR.source}`, "g");
const JS_TOK = new RegExp(`//[^\\n]*|/\\*[\\s\\S]*?\\*/|${JS_STR.source}`, "g");

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const roundMs = (ms) => Math.round(Math.max(0, ms) * 1000) / 1000;
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const hits = (s, re) => (s ? [...s.matchAll(re)].length : 0);
const has = (s, spec) =>
  Boolean(s) && spec.split("|").every((t) => s.includes(t));
const inRange = (n, lo, hi) => typeof n === "number" && n >= lo && n <= hi;
const expandRel = (r) => (r.startsWith("@/") ? `${LD}/${r.slice(2)}` : r);

export function countLines(s) {
  if (!s.length) return 0;
  const n = s.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  return (n.endsWith("\n") ? n.slice(0, -1) : n).split("\n").length;
}

export function isStrictAscii(s) {
  for (let i = 0; i < s.length; i += 1)
    if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

export const stripCStyleComments = (src, lang = "go") =>
  src.replace(lang === "go" ? GO_TOK : JS_TOK, (m) =>
    m.startsWith("//") ? "" : m.startsWith("/*") ? m.replace(/[^\n]/g, "") : m,
  );

export function extractFunctionBody(code, sigRe, lang = "go") {
  const m = code ? sigRe.exec(code) : null;
  if (!m) return null;
  const mask = code.replace(lang === "go" ? GO_STR : JS_STR, (s) =>
    " ".repeat(s.length),
  );
  let i = m.index + m[0].length;
  for (let p = hits(m[0], /\(/g) - hits(m[0], /\)/g); i < mask.length; i += 1) {
    if (mask[i] === "(") p += 1;
    else if (mask[i] === ")") p = Math.max(0, p - 1);
    else if (mask[i] === "{" && p === 0) break;
    else if (mask[i] === ";" && p === 0) return null;
  }
  for (let start = i, d = 0; i < mask.length; i += 1) {
    if (mask[i] === "{") d += 1;
    else if (mask[i] === "}" && --d === 0) return code.slice(start, i + 1);
  }
  return null;
}

const goFn = (code, name) =>
  extractFunctionBody(
    code,
    new RegExp(`\\bfunc(?:\\s*\\([^)]+\\))?\\s+${name}\\s*\\(`),
  );

export function parseGoUintExpr(raw) {
  const toks = String(raw ?? "")
    .trim()
    .match(/<<|[+\-*()]|0x[0-9a-f_]+|\d[\d_]*|\S+/gi);
  if (!toks?.length) return null;
  let p = 0;
  const precOf = (op) =>
    op === "*" || op === "<<" ? 2 : op === "+" || op === "-" ? 1 : 0;
  function parse(prec) {
    const t = toks[p++];
    let l =
      t === "("
        ? (() => {
            const x = parse(0);
            return x !== null && toks[p++] === ")" ? x : null;
          })()
        : t && /^(?:0x[0-9a-f_]+|\d[\d_]*)$/i.test(t)
          ? BigInt(t.replaceAll("_", ""))
          : null;
    while (l !== null && precOf(toks[p]) > prec) {
      const op = toks[p++];
      const r = parse(precOf(op));
      if (r === null || (op === "<<" && (r < 0n || r > 62n))) return null;
      l =
        op === "<<" ? l << r : op === "*" ? l * r : op === "+" ? l + r : l - r;
    }
    return l;
  }
  const val = parse(0);
  return val !== null && p === toks.length && val >= 0n ? Number(val) : null;
}

const goConst = (code, name) => {
  const m = code
    ? new RegExp(`\\b${name}\\b(?:\\s+u?int(?:64)?)?\\s*=\\s*([^\\n]+)`).exec(
        code,
      )
    : null;
  return m ? parseGoUintExpr(m[1]) : null;
};

function readRawFile(root, rel, id, violations) {
  const full = expandRel(rel);
  const p = path.join(root, full);
  try {
    const st = fs.lstatSync(p);
    if (st.isFile() && !st.isSymbolicLink()) return fs.readFileSync(p, "utf8");
    violations.push(`[${id}] ${full}: not a regular file`);
  } catch {
    violations.push(`[${id}] ${full}: missing contract file`);
  }
  return null;
}

function readGoFamilyDir(root, relDir, prefix, id, violations) {
  const dir = expandRel(relDir);
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    violations.push(`[${id}] ${dir}: missing package directory`);
    return { files: {}, code: "", count: 0 };
  }
  const names = entries
    .filter(
      (e) => e.isFile() && !e.isSymbolicLink() && e.name.startsWith(prefix),
    )
    .map((e) => e.name)
    .filter((n) => n.endsWith(".go") && !n.endsWith("_test.go"))
    .sort(cmp);
  const files = {};
  let code = "";
  for (const n of names) {
    const s = readRawFile(root, `${dir}/${n}`, id, violations);
    if (s === null) continue;
    files[n] = countLines(s);
    code += `\n${stripCStyleComments(s)}`;
  }
  if (!names.length) violations.push(`[${id}] ${dir}/${prefix}*.go: missing`);
  return { files, code, count: names.length };
}

function createSeamCtx(id, root) {
  const t0 = performance.now();
  const [violations, contracts] = [[], {}];
  const check = (ok, msg) =>
    ok ? true : (violations.push(`[${id}] ${msg}`), false);
  const rule = (key, ok) => (contracts[key] = check(ok, `${key} failed`));
  const raw = (rel) => readRawFile(root, rel, id, violations);
  const go = (rel) => {
    const s = raw(rel);
    return s === null ? null : stripCStyleComments(s, "go");
  };
  const family = (d, pre) => readGoFamilyDir(root, d, pre, id, violations);
  const done = () => ({
    id,
    status: violations.length ? "fail" : "pass",
    duration_ms: roundMs(performance.now() - t0),
    contracts,
    violations,
  });
  return { violations, contracts, check, rule, raw, go, family, done };
}

export function checkSeam1PrefixWarmupParity(root = DEFAULT_REPO_ROOT) {
  const c = createSeamCtx("seam_1_omlx_prefix_warmup", root);
  const omlx = c.go("@/cmd/linger-computer-daemon/omlx_prefix_warmup.go");
  const res = c.go("@/internal/linger/context/resolver.go");
  const pi = c.go("@/internal/provider/native/pi_prefix_warmup.go");
  const lib = c.go("@/internal/localmodels/prefix_warmup.go");
  const room = c.go("@/internal/daemon/room_prefix_warmup.go");
  const asm = goFn(res, "AssembleOMLXWarmupSystemPrompt");
  const okAsm =
    has(omlx, "lingercontext.AssembleOMLXWarmupSystemPrompt(") &&
    !/\bAssembleWarmupSystemPrompt\s*\(/.test(omlx ?? "");
  const okCut =
    has(asm, "strings.Cut(staticPart, StaticPrefixEndMarker)") &&
    !/\+\s*StaticPrefixEndMarker\b/.test(asm ?? "");
  const noLeak = !omlx?.includes(MARKER) && !asm?.includes(MARKER);
  c.rule("marker_stripped_in_omlx_warmup", okAsm && okCut && noLeak);
  const gdnSpec = "UnifiedMemory24GiBThresholdBytes|IsOMLXHybridGDNModel";
  c.rule("constrained_24gib_single_meta_and_gdn_fork", has(omlx, gdnSpec));
  const f1 = goFn(pi, "WarmupPiPrefixWithResult");
  const f2 = goFn(pi, "WarmupPiOMLXPrefixWithResult");
  const fc = goFn(pi, "warmupPiPrefixCore");
  const noStub = [f1, f2, fc].every(
    (b) => Boolean(b) && !/\breturn\s+0\s*,\s*nil\b/.test(b),
  );
  const wired =
    has(f1, "warmupPiPrefixCore(") &&
    has(fc, "return int(totalPromptTokens), nil");
  const tokOk = Boolean(pi) && !pi.includes(MARKER) && noStub && wired;
  c.rule("warmup_returns_measured_tokens", tokOk);
  const rFn = goFn(room, "runRoomPrefixWarmup") ?? "";
  const libOkRe =
    /case\s+done\s*&&\s*err\s*==\s*nil\s*:[\s\S]{0,260}?canRecordPrefixWarmedLocked[\s\S]{0,200}?l\.prefixWarmed\[/;
  const libErrRe =
    /case\s+err\s*!=\s*nil\s*:[\s\S]{0,400}?l\.prefixWarmed\[[^\]]+\]\s*=[^=]/;
  const roomOkRe =
    /if\s+err\s*==\s*nil\s*&&\s*warmCtx\.Err\(\)\s*==\s*nil\s*&&\s*warmedTokens\s*>\s*0[\s\S]{0,280}?putBoundedTTLMap\s*\(\s*&d\.roomWarmupWarmed\b/;
  const libSafe =
    hits(lib, /\bl\.prefixWarmed\[[^\]]+\]\s*=[^=]/g) === 1 &&
    libOkRe.test(lib ?? "") &&
    !libErrRe.test(lib ?? "");
  const roomPuts = hits(rFn, /putBoundedTTLMap\s*\(\s*&d\.roomWarmupWarmed\b/g);
  const roomRawW = hits(rFn, /\bd\.roomWarmupWarmed\[[^\]]+\]\s*=[^=]/g);
  const rNoLeak = Boolean(room) && !room.includes(MARKER);
  const roomSafe =
    rNoLeak && roomPuts === 1 && roomRawW === 0 && roomOkRe.test(rFn);
  c.rule("transient_error_never_poisons_prefix_warmed", libSafe && roomSafe);
  return c.done();
}

export function checkSeam2ThinkingGearsAndCompaction(root = DEFAULT_REPO_ROOT) {
  const c = createSeamCtx("seam_2_thinking_gears_compaction", root);
  const gRaw = c.raw("apps/computer/tools/pi-think-gears.mjs");
  const comp = c.go("@/internal/provider/native/pi_compaction_settings.go");
  const tune = c.go("@/internal/provider/native/pi_compaction_tuning.go");
  const samp = c.go("@/internal/provider/native/pi_omlx_sampling.go");
  const prof = c.go("@/internal/localmodels/omlx_profile.go");
  const gLines = gRaw ? countLines(gRaw) : 0;
  const g = gRaw ? stripCStyleComments(gRaw, "js") : "";
  const rTok = Number(
    /\bTHINKING_GEAR_REACTION_TOKENS\s*=\s*(\d+)\b/.exec(g)?.[1] ?? NaN,
  );
  c.contracts.pi_think_gears_lines = gLines;
  c.contracts.reaction_gear_tokens = Number.isFinite(rTok) ? rTok : null;
  c.check(inRange(gLines, 1, THINK_GEARS_CONCISE_MAX_LINES), "gears line cap");
  const gExp = /\bexport\s+function\s+registerThinkingBudgetGears\s*\(/.test(g);
  const gReq = has(g, "isWarmupRequest(|status === 400 || status === 422");
  c.check(rTok === 96 && gExp && gReq, "pi-think-gears contract");
  const [at_32k, at_64k, at_128k] = ["32K", "64K", "128K"].map((k) =>
    goConst(comp, `piLocalSoftCompaction${k}Trigger`),
  );
  c.contracts.local_compaction_triggers_tokens = { at_32k, at_64k, at_128k };
  const curveOk =
    inRange(at_32k, 16384, at_64k ?? -1) &&
    inRange(at_64k, 24576, at_128k ?? -1) &&
    inRange(at_128k, 24576, 32768);
  const winOk =
    goConst(comp, "piLocalSoftCompaction128KWindow") === 131072 &&
    Boolean(comp) &&
    !/\b114_?688\b/.test(comp);
  const fnSpec =
    "IsLocalPiCompactionModel(modelID)|piLocalSoftCompaction128KTrigger|reserveTokens = contextWindow - softTrigger";
  const fnOk =
    has(tune, "PiCompactionThresholdsForModel(") &&
    has(goFn(comp, "PiCompactionThresholdsForModel"), fnSpec);
  c.check(curveOk && winOk && fnOk, "local compaction 24K-32K cap");
  const sOk = has(
    samp,
    "type OMLXFamilyProfile struct|FastSampling|ThinkSampling|func ResolveOMLXProfile(",
  );
  const pOk = has(
    prof,
    "OMLXFamilyProfile = native.OMLXFamilyProfile|OMLXMergeSamplingSettings(",
  );
  c.rule("omlx_family_profile_sampling_wired", sOk && pOk);
  return c.done();
}

export function checkSeam3MemoryArbiterStallAndAbort(root = DEFAULT_REPO_ROOT) {
  const c = createSeamCtx("seam_3_memory_arbiter_stall_abort", root);
  const mm = c.go("@/internal/localmodels/multimodal/arbiter.go");
  const lm = c.go("@/internal/localmodels/memory_arbiter.go");
  const tel = c.go("@/internal/localmodels/omlx_telemetry.go");
  const pyPath =
    "packages/localmodels-multimodal/localmodels_multimodal/workers/onnx_server.py";
  const pyRaw = c.raw(pyPath);
  const disc = c.family("@/internal/localmodels", "omlx_discovery");
  const budget = goConst(mm, "Default24GBSafeBudgetBytes");
  c.contracts.safe_24gib_budget_bytes = budget;
  c.contracts.safe_24gib_budget_gib =
    budget === null ? null : budget / GIB_BYTES;
  c.check(inRange(budget, 1, SAFE_24GIB_CEILING_BYTES), "budget > 15.5 GiB");
  const bFn = goFn(mm, "ComputeSafeMultimodalBudget");
  const noMul90 = !/metalWorkingSetBytes\s*\*\s*90\b/.test(bFn ?? "");
  const ovfOk =
    has(bFn, "mulPercentFloor(metalWorkingSetBytes, 90)") &&
    noMul90 &&
    has(goFn(mm, "mulPercentFloor"), "(bytes/100)*pct");
  c.rule("overflow_free_compute_safe_multimodal_budget", ovfOk);
  const admit = goFn(mm, "admitWithSlot");
  const b1 = inRange(goConst(admit, "maxUnnamedByteShrinkRetries"), 1, 32);
  const b2 = inRange(goConst(admit, "maxChurnUnloadPasses"), 1, 64);
  const skipRe =
    /if\s+m\.ID\s*!=\s*""\s*\{\s*if\s+_,\s*alreadyUnloaded\s*:=\s*unloadedLLMSet\[m\.ID\]/;
  const spinSpec =
    'unloadedLLMSet[""] = struct{}{}|churnUnloadPasses >= maxChurnUnloadPasses';
  const codeSpec =
    "CodeMemoryArbiterExclusiveLeaseActive|CodeMemoryArbiterInsufficientHeadroom";
  const spinOk = b1 && b2 && !skipRe.test(admit ?? "") && has(admit, spinSpec);
  c.rule("unnamed_eviction_spin_bounded", spinOk && has(lm, codeSpec));
  const sFn = goFn(tel, "isOMLXActivityExplicitlyStalled");
  const red = goConst(tel, "UnifiedMemory24GiBSafeRedlineBytes");
  const stallStruct = /\btype\s+OMLXStallDetector\s+struct\b/.test(tel ?? "");
  const stallIdle =
    has(sFn, "activity.LastActivityAgeSeconds") &&
    !sFn?.includes("OldestActiveSeconds");
  c.rule(
    "omlx_stall_detector_explicit_idle",
    red === SAFE_24GIB_CEILING_BYTES && stallStruct && stallIdle,
  );
  c.contracts.omlx_discovery_layout_mode =
    disc.count >= 2 ? "modular_g1" : "non_modular";
  c.contracts.omlx_discovery_files = disc.files;
  c.check(disc.count >= 2, "omlx_discovery*.go must stay modular (>= 2 files)");
  for (const [name, lines] of Object.entries(disc.files)) {
    c.check(lines <= G1_NEW_FILE_MAX_LINES, `${name}: ${lines} > G1 cap 1000`);
  }
  const probeSpec =
    "ErrOMLXAttachEndpointUnavailable|OMLXProbeConnRefused|OMLXProbeBusyStatus";
  if (disc.count) c.check(has(disc.code, probeSpec), "omlx_discovery probes");
  const py = (pyRaw ?? "").replace(/^\s*#.*$/gm, "");
  const hooks =
    "class ClientDisconnectedError|def _should_abort_on_eof(|X-Linger-Cancel-On-Close|def _is_client_socket_disconnected(|def _check_cancelled(";
  c.rule(
    "onnx_abort_hooks_wired",
    Boolean(pyRaw) &&
      has(py, hooks) &&
      hits(py, /\b_check_cancelled\s*\(/g) >= 3,
  );
  return c.done();
}

export function checkSeam4PrivacyAirlockBoundary(root = DEFAULT_REPO_ROOT) {
  const c = createSeamCtx("seam_4_privacy_airlock_boundary", root);
  const pol = c.go("@/internal/privacy/policy.go");
  const byok = c.go("@/internal/localmodels/byok_proxy.go");
  const air = c.family("@/internal/privacy", "airlock_proxy");
  const ctrl = c.family("@/internal/daemon", "local_ai_control");
  for (const [n, ln] of Object.entries(air.files)) {
    if (n !== "airlock_proxy.go")
      c.check(ln <= G1_NEW_FILE_MAX_LINES, `${n}: > G1`);
  }
  const fcSpec =
    "PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING|PRIVACY_AIRLOCK_OPAQUE_MULTIMODAL|!ok || !origin.Verified";
  const fcOk = air.count > 0 && has(air.code, fcSpec);
  c.rule("airlock_fail_closed_boundary", fcOk);
  const polSpec = "ErrAirlockFallbackLocal|DecisionFallbackLocal";
  const applyFn = goFn(pol, "ApplyDecision");
  const fbHits = hits(applyFn, /\bFallbackLocal\s*:\s*true\b/g) >= 2;
  const fbOk =
    has(pol, polSpec) &&
    fbHits &&
    has(air.code, "PRIVACY_AIRLOCK_FALLBACK_LOCAL");
  c.rule("local_fallback_decision_contract", fbOk);
  const wild = /net\.Listen\s*\(\s*"tcp[46]?"\s*,\s*"(?:0\.0\.0\.0|:|\[::\])/;
  const byokSpec =
    'net.Listen("tcp4", "127.0.0.1:0")|!isLoopbackProxyHost(r.Host, boundPort)|stripCapabilityPrefix(r.URL.Path, capabilityToken)|privacy.NewAirlockRoundTripper(|airgap.Enabled()';
  const proxyOk = Boolean(byok) && !wild.test(byok) && has(byok, byokSpec);
  c.rule("byok_loopback_proxy_enforced", proxyOk);
  const ctrlSpec =
    'func (c *LocalAiController) AirlockConfig()|func (c *LocalAiController) AirlockActive()|"is_local_fallback"';
  const ctrlOk = ctrl.count > 0 && has(ctrl.code, ctrlSpec);
  c.rule("daemon_controller_airlock_wired", ctrlOk);
  return c.done();
}

export function checkSeam5MobileEdgeModelRuntime(root = DEFAULT_REPO_ROOT) {
  const c = createSeamCtx("seam_5_mobile_edgemodel_budget", root);
  const typ = c.go("mobile/internal/edgemodel/types.go");
  const eng = c.go("mobile/internal/edgemodel/engine.go");
  const br = c.go("mobile/internal/edgemodel/bridge_engine.go");
  const cumSpec =
    "range m.bridgeResident|range m.inFlightLeases|range m.inFlightUnloads|range m.retainedEvictions|addInt64BytesSaturating(|maxFootprintBytes(";
  const satOk =
    has(eng, "ErrMemoryBudgetExceeded") &&
    has(goFn(eng, "addInt64BytesSaturating"), "math.MaxInt64");
  const cumOk = satOk && has(goFn(eng, "residentBridgeBytesLocked"), cumSpec);
  c.rule("cumulative_resident_and_lease_accounting", cumOk);
  const stFn = extractFunctionBody(
    eng,
    /\bfunc\s*\([^)]+\)\s*Status\s*\(\s*\)\s*EngineStatus/,
  );
  const pDecl = /\bModelStatePaused\s+ModelState\s*=\s*"paused"/.test(
    typ ?? "",
  );
  const pOk =
    pDecl &&
    hits(stFn, /\bprof\.State\s*=\s*ModelStatePaused\b/g) >= 2 &&
    has(stFn, "m.loadPaused[prof.ID]");
  c.rule("model_state_paused_reachable_in_status", pOk);
  const urlOk = has(
    goFn(br, "ValidateLoopbackBridgeURL"),
    "ErrBridgeNotLoopback|!ip.IsLoopback()",
  );
  const tokOk =
    has(goFn(br, "redactTokenString"), '"[REDACTED]"') &&
    has(br, "func validateBearerToken(|ErrInvalidBridgeToken");
  c.rule(
    "loopback_and_bearer_redaction_enforced",
    urlOk && tokOk && /\bProxy\s*:\s*nil\b/.test(br ?? ""),
  );
  return c.done();
}

function defaultLiveTestRunner(root) {
  const env = { ...process.env, GOMAXPROCS: "2" };
  const probe =
    "import('./apps/computer/tools/pi-think-gears.mjs').then((m)=>{if(m.THINKING_GEAR_REACTION_TOKENS!==96||typeof m.registerThinkingBudgetGears!=='function')process.exit(1);}).catch(()=>process.exit(1));";
  const goRun = "^TestModelStatePausedReachabilityGuardrailsAndCleanRecovery$";
  const specs = [
    ["node_pi_think_gears_smoke", root, process.execPath, ["-e", probe]],
    [
      "go_edgemodel_paused",
      path.join(root, "mobile"),
      "go",
      ["test", "-p", "2", "-run", goRun, "./internal/edgemodel"],
    ],
  ];
  return specs.map(([name, cwd, cmd, args]) => {
    const t0 = performance.now();
    const r = spawnSync(cmd, args, { cwd, env, timeout: 60_000 });
    const exit_code = r.status ?? 1;
    const duration_ms = roundMs(performance.now() - t0);
    return {
      name,
      status: exit_code === 0 && !r.error ? "pass" : "fail",
      exit_code,
      duration_ms,
    };
  });
}

const GATE_CAPS = {
  "scripts/local-runtime-coupling-scorecard.mjs": SCORECARD_SCRIPT_MAX_LINES,
  "evolution/guards/local-runtime-coupling.test.mjs": EVOLUTION_GUARD_MAX_LINES,
};
const isValidEntry = (e) =>
  isObj(e) &&
  (e.status === "pass" || e.status === "fail") &&
  inRange(e.duration_ms, 0, Infinity) &&
  isObj(e.contracts) &&
  Array.isArray(e.violations);

export function checkSeam6ScorecardHygiene(draft, options = {}) {
  const root = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const c = createSeamCtx("seam_6_scorecard_regression_gate", root);
  const js = stripCStyleComments(
    c.raw("scripts/bench-local-pi-omlx.mjs") ?? "",
    "js",
  );
  const benchGo = c.go("@/internal/localmodels/benchmark/benchmark.go");
  const ceil = Number(
    /\bmaxMultimodalCeilingGiB\s*:\s*([0-9.]+)/.exec(js)?.[1] ?? NaN,
  );
  c.contracts.schema_version = SCORECARD_SCHEMA_VERSION;
  const aligned =
    ceil === 15.5 && has(benchGo, "multimodal.Default24GBSafeBudgetBytes");
  c.rule("benchmark_24gib_threshold_aligned", aligned);
  const gateLines = {};
  for (const [rel, cap] of Object.entries(GATE_CAPS)) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) continue;
    const s = fs.readFileSync(abs, "utf8");
    gateLines[rel] = countLines(s);
    c.check(isStrictAscii(s), `${rel}: non-ASCII bytes found`);
    c.check(gateLines[rel] <= cap, `${rel}: ${gateLines[rel]} > cap ${cap}`);
  }
  c.contracts.gate_file_line_counts = gateLines;
  c.check(
    draft?.schema_version === SCORECARD_SCHEMA_VERSION,
    "schema mismatch",
  );
  const want = SEAM_IDS.slice(0, 5);
  const got = isObj(draft?.seams) ? Object.keys(draft.seams) : [];
  if (
    c.check(
      got.length === want.length && got.every((k, i) => k === want[i]),
      "seam keys unsorted",
    )
  ) {
    for (const k of got)
      c.check(isValidEntry(draft.seams[k]), `bad entry ${k}`);
  }
  let liveTests = { mode: "skipped_by_default", runs: [] };
  if (options.runLiveTests) {
    const runs = (options.liveTestRunner ?? defaultLiveTestRunner)(root);
    liveTests = { mode: "executed", runs };
    runs.forEach((r) => c.check(r.status === "pass", `${r.name} failed`));
  }
  c.contracts.deterministic_sorted_seam_keys = c.violations.length === 0;
  c.contracts.live_tests = liveTests;
  return c.done();
}

export function evaluateRuntimeCouplingScorecard(input = {}) {
  const opts = typeof input === "string" ? { repoRoot: input } : (input ?? {});
  const repoRoot = path.resolve(opts.repoRoot ?? DEFAULT_REPO_ROOT);
  const t0 = performance.now();
  const prior = [
    checkSeam1PrefixWarmupParity(repoRoot),
    checkSeam2ThinkingGearsAndCompaction(repoRoot),
    checkSeam3MemoryArbiterStallAndAbort(repoRoot),
    checkSeam4PrivacyAirlockBoundary(repoRoot),
    checkSeam5MobileEdgeModelRuntime(repoRoot),
  ];
  const draft = { schema_version: SCORECARD_SCHEMA_VERSION, seams: {} };
  for (const r of prior) draft.seams[r.id] = r;
  const seam6 = checkSeam6ScorecardHygiene(draft, { ...opts, repoRoot });
  const ordered = [...prior, seam6].sort((a, b) => cmp(a.id, b.id));
  const passed = ordered.filter((e) => e.status === "pass").length;
  const total = ordered.length;
  const summary = { total_seams: total, passed_seams: passed };
  summary.failed_seams = total - passed;
  summary.total_duration_ms = roundMs(performance.now() - t0);
  summary.target_memory_tier_gib = 24;
  summary.safe_multimodal_ceiling_gib = 15.5;
  const seams = Object.fromEntries(ordered.map((e) => [e.id, e]));
  const overall_status = passed === total ? "pass" : "fail";
  const schema_version = SCORECARD_SCHEMA_VERSION;
  return { schema_version, overall_status, summary, seams };
}

export const formatScorecardJson = (r) => `${JSON.stringify(r, null, 2)}\n`;

export function formatScorecardMarkdown(report) {
  const rows = Object.keys(report.seams)
    .sort(cmp)
    .map((id) => {
      const s = report.seams[id];
      const kv = Object.entries(s.contracts)
        .filter(([, v]) => typeof v !== "object" || v === null)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(", ");
      const raw = s.violations.length
        ? `VIOLATION: ${s.violations.join("; ")}`
        : kv;
      return `| \`${s.id}\` | ${s.status.toUpperCase()} | ${s.duration_ms} | ${raw.replaceAll("|", "\\|")} |`;
    });
  const sum = report.summary;
  const st = report.overall_status.toUpperCase();
  let md = "# LingerX 6-Seam Local Runtime-Coupling & 24 GiB Scorecard\n\n";
  md += `- Schema: \`${report.schema_version}\`\n`;
  md += `- Overall Status: **${st}** (${sum.passed_seams}/${sum.total_seams} seams passed)\n`;
  md += `- Target Host Tier: ${sum.target_memory_tier_gib} GiB unified memory (safe ceiling ${sum.safe_multimodal_ceiling_gib} GiB)\n`;
  md += `- Measured Verification Duration: ${sum.total_duration_ms} ms\n\n`;
  md += "| Seam | Status | Duration (ms) | Verified Contract Highlights |\n";
  md += `| --- | --- | ---: | --- |\n${rows.join("\n")}\n`;
  return md;
}

export function parseCliArgs(argv) {
  const o = { format: "json", outPath: "", check: false, help: false };
  o.repoRoot = DEFAULT_REPO_ROOT;
  o.runLiveTests = false;
  let [seenJson, seenMd] = [false, false];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") seenJson = true;
    else if (a === "--markdown") seenMd = true;
    else if (a === "--check") o.check = true;
    else if (a === "--run-live-tests") o.runLiveTests = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--out" || a === "--repo-root") {
      if (!argv[++i]) throw new Error(`${a} requires a non-empty value`);
      if (a === "--out") o.outPath = argv[i];
      else o.repoRoot = path.resolve(argv[i]);
    } else throw new Error(`Unknown argument: ${a}`);
  }
  if (seenJson && seenMd) throw new Error("Conflicting --json and --markdown");
  o.format = seenMd ? "markdown" : "json";
  return o;
}

const errStr = (e) => (e instanceof Error ? e.message : String(e));

export function runCli(argv, io) {
  const outIo = io ?? {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
  };
  let o;
  try {
    o = parseCliArgs(argv);
  } catch (e) {
    outIo.stderr(`${errStr(e)}\n${CLI_USAGE}\n`);
    return 2;
  }
  if (o.help) return (outIo.stdout(`${CLI_USAGE}\n`), 0);
  if (!fs.existsSync(o.repoRoot) || !fs.statSync(o.repoRoot).isDirectory()) {
    outIo.stderr(`Invalid --repo-root directory: ${o.repoRoot}\n`);
    return 2;
  }
  const rep = evaluateRuntimeCouplingScorecard(o);
  const out =
    o.format === "markdown"
      ? formatScorecardMarkdown(rep)
      : formatScorecardJson(rep);
  if (o.outPath) {
    try {
      const dst = path.resolve(o.outPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, out, "utf8");
    } catch (e) {
      outIo.stderr(`Failed to write --out ${o.outPath}: ${errStr(e)}\n`);
      return 2;
    }
  }
  outIo.stdout(out);
  return o.check && rep.overall_status !== "pass" ? 1 : 0;
}

const entryHref = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : "";
if (entryHref === import.meta.url)
  process.exitCode = runCli(process.argv.slice(2));
