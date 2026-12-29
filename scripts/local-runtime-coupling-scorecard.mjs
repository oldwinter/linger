#!/usr/bin/env node
// Wave 3 P1-11 (Seam 6): Deterministic 6-Seam Runtime-Coupling Gate & 24 GiB Scorecard.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";

import * as S from "./local-runtime-coupling-seams.mjs";

export * from "./local-runtime-coupling-seams.mjs";

export const SCORECARD_SCHEMA_VERSION =
  "linger.local-runtime-coupling-scorecard/v1";
export const SCORECARD_SCRIPT_MAX_LINES = 750;
export const SCORECARD_SEAMS_MAX_LINES = 650;
export const EVOLUTION_GUARD_MAX_LINES = 80;
export const SEAM_IDS = Object.freeze(
  "seam_1_omlx_prefix_warmup seam_2_thinking_gears_compaction seam_3_memory_arbiter_stall_abort seam_4_privacy_airlock_boundary seam_5_mobile_edgemodel_budget seam_6_scorecard_regression_gate".split(
    " ",
  ),
);
export const GATE_CAPS = Object.freeze({
  "scripts/local-runtime-coupling-scorecard.mjs": SCORECARD_SCRIPT_MAX_LINES,
  "scripts/local-runtime-coupling-seams.mjs": SCORECARD_SEAMS_MAX_LINES,
  "evolution/guards/local-runtime-coupling.test.mjs": EVOLUTION_GUARD_MAX_LINES,
});

const CLI_USAGE =
  "Usage: node scripts/local-runtime-coupling-scorecard.mjs [--json|--markdown] [--out <path>] [--check] [--repo-root <dir>] [--run-live-tests] [--help]";
const SPAWN_OPTS = { timeout: 60_000, encoding: "utf8", maxBuffer: 1 << 20 };
const all = (arr) => arr.every(Boolean);

function verifyPiThinkGearsAst(jsCode) {
  const top = S.parseBlockStatements(jsCode, "js");
  const warm = S.jsFnStmts(jsCode, "isWarmupRequest");
  const reg = S.jsFnStmts(jsCode, "registerThinkingBudgetGears");
  const pConst = "export const THINKING_GEAR_REACTION_TOKENS = 96";
  const pBad =
    "const isUnsupportedBudgetStatus = (status) => status === 400 || status === 422";
  const pFn = 'typeof extractRequestMaxTokens === "function"';
  const pFb =
    'positiveInt(read("max_completion_tokens")) === 1 || positiveInt(read("max_tokens")) === 1';
  const hook = (ev) =>
    reg.find(
      (s) =>
        s.callbacks?.length &&
        S.hasSubseq(s.callbacks[0].head, `pi.on("${ev}",`, "js"),
    )?.callbacks[0].body ?? [];
  const addsBad = (s) =>
    S.hasStmt(
      s.thenBlock,
      "unsupportedModels.add(pendingInjectedModelKey)",
      "js",
    );
  const pAfter =
    "pendingInjectedModelKey && !assistantStreaming && isUnsupportedBudgetStatus(event?.status)";
  const pWarm =
    "isWarmupRequest(payload, reader.read, extractRequestMaxTokens)";
  const pCopy =
    "const nextPayload = reader.copyWith(hint.field, reactionTokens)";
  const before = hook("before_provider_request");
  const idx = before.findIndex(
    (s) => s.kind === "if" && S.eqToks(s.cond, pWarm, "js"),
  );
  const prior = idx >= 0 ? before.slice(0, idx) : [];
  return all([
    S.hasStmt(top, pConst, "js") && S.hasStmt(top, pBad, "js"),
    warm.length === 2 &&
      warm[0].kind === "if" &&
      S.eqToks(warm[0].cond, pFn, "js"),
    S.hasRet(warm[0]?.thenBlock, "extractRequestMaxTokens(view) === 1", "js"),
    S.isRet(warm[1], pFb, "js"),
    S.countIf(hook("after_provider_response"), pAfter, addsBad, "js") === 1,
    S.countIf(
      hook("message_end"),
      "isUnsupportedBudgetStatus(status)",
      addsBad,
      "js",
    ) === 1,
    idx >= 0 &&
      !before[idx].elseBlock.length &&
      S.isRet(before[idx].thenBlock.at(-1), "undefined", "js"),
    !prior.some((s) => s.kind === "return") &&
      S.countIf(prior, "assistantStreaming", undefined, "js") === 1 &&
      S.countIf(prior, "!isPlainRecord(payload)", undefined, "js") === 1,
    S.collectReturns(prior).every((r) => S.isRet(r, "undefined", "js")),
    !prior.some((s) => s.tokens?.includes("copyWith")),
    idx >= 0 && S.hasStmt(before.slice(idx + 1), pCopy, "js"),
  ]);
}

export function checkSeam2ThinkingGearsAndCompaction(
  root = S.DEFAULT_REPO_ROOT,
) {
  const c = S.createSeamCtx("seam_2_thinking_gears_compaction", root);
  const gRaw = c.raw("apps/computer/tools/pi-think-gears.mjs");
  const comp = c.go("@/internal/provider/native/pi_compaction_settings.go");
  const tune = c.go("@/internal/provider/native/pi_compaction_tuning.go");
  const samp = c.go("@/internal/provider/native/pi_omlx_sampling.go");
  const prof = c.go("@/internal/localmodels/omlx_profile.go");
  const gLines = gRaw ? S.countLines(gRaw) : 0;
  const g = gRaw ? S.stripCStyleComments(gRaw, "js") : "";
  const rTok = Number(
    /\bTHINKING_GEAR_REACTION_TOKENS\s*=\s*(\d+)\b/.exec(g)?.[1] ?? NaN,
  );
  c.contracts.pi_think_gears_lines = gLines;
  c.contracts.reaction_gear_tokens = Number.isFinite(rTok) ? rTok : null;
  c.check(
    S.inRange(gLines, 1, S.THINK_GEARS_CONCISE_MAX_LINES),
    "gears line cap",
  );
  c.check(rTok === 96 && verifyPiThinkGearsAst(g), "pi-think-gears contract");
  const [at_32k, at_64k, at_128k] = ["32K", "64K", "128K"].map((k) =>
    S.goConst(comp, `piLocalSoftCompaction${k}Trigger`),
  );
  c.contracts.local_compaction_triggers_tokens = { at_32k, at_64k, at_128k };
  const th = S.goStmts(comp, "PiCompactionThresholdsForModel");
  const pLocal =
    "!IsLocalPiCompactionModel(modelID) || contextWindow <= piLocalSoftCompactionMinWindow";
  const is128k = (cs) =>
    cs.kind === "default" &&
    S.hasStmt(cs.body, "softTrigger = piLocalSoftCompaction128KTrigger");
  const capOk = all([
    S.inRange(at_32k, 16384, at_64k ?? -1) &&
      S.inRange(at_64k, 24576, at_128k ?? -1),
    S.inRange(at_128k, 24576, 32768),
    S.goConst(comp, "piLocalSoftCompaction128KWindow") === 131072,
    Boolean(comp) && !/\b114_?688\b/.test(comp),
    S.isIfGuard(th[1], pLocal, "PiCompactionThresholds(contextWindow)"),
    S.hasStmt(th, "reserveTokens = contextWindow - softTrigger"),
    S.collectNodes(th, (s) => s.kind === "switch").some((sw) =>
      sw.cases.some(is128k),
    ),
    S.has(tune, "PiCompactionThresholdsForModel("),
  ]);
  c.check(capOk, "local compaction 24K-32K cap");
  const sSpec =
    "type OMLXFamilyProfile struct|FastSampling|ThinkSampling|func ResolveOMLXProfile(";
  const pSpec =
    "OMLXFamilyProfile = native.OMLXFamilyProfile|OMLXMergeSamplingSettings(";
  c.rule(
    "omlx_family_profile_sampling_wired",
    S.has(samp, sSpec) && S.has(prof, pSpec),
  );
  return c.done();
}

function verifyExplicitStallDetector(tel) {
  const san = S.goStmts(tel, "sanitizeReportedIdleDuration");
  const fn = S.goStmts(tel, "isOMLXActivityExplicitlyStalled");
  const [idleVar, , okVar] = fn[2]?.kind === "stmt" ? fn[2].tokens : [];
  const pSanEnd = "time.Duration(v * float64(time.Second)), true";
  const pCall = `${idleVar}, ${okVar} := sanitizeReportedIdleDuration(activity.LastActivityAgeSeconds)`;
  return all([
    S.isIfGuard(san[0], "raw == nil", "0, false") &&
      S.isRet(san.at(-1), pSanEnd),
    fn.length === 4 &&
      S.isIfGuard(fn[0], "activity.ActiveRequests <= 0", "false"),
    fn[1]?.kind === "if" &&
      !fn[1].elseBlock.length &&
      S.eqToks(fn[1].cond, "stallTimeout <= 0"),
    fn[1]?.thenBlock.length === 1 &&
      S.isStmt(fn[1].thenBlock[0], "stallTimeout = defaultOMLXStallTimeout"),
    S.validVars(idleVar, okVar) && S.isStmt(fn[2], pCall),
    S.isRet(fn[3], `${okVar} && ${idleVar} >= stallTimeout`),
  ]);
}

export function checkSeam3MemoryArbiterStallAndAbort(
  root = S.DEFAULT_REPO_ROOT,
) {
  const c = S.createSeamCtx("seam_3_memory_arbiter_stall_abort", root);
  const mm = c.go("@/internal/localmodels/multimodal/arbiter.go");
  const lm = c.go("@/internal/localmodels/memory_arbiter.go");
  const tel = c.go("@/internal/localmodels/omlx_telemetry.go");
  const pyRaw = c.raw(
    "packages/localmodels-multimodal/localmodels_multimodal/workers/onnx_server.py",
  );
  const disc = c.family("@/internal/localmodels", "omlx_discovery");
  const budget = S.goConst(mm, "Default24GBSafeBudgetBytes");
  c.contracts.safe_24gib_budget_bytes = budget;
  c.contracts.safe_24gib_budget_gib =
    budget === null ? null : budget / S.GIB_BYTES;
  c.check(
    S.inRange(budget, 1, S.SAFE_24GIB_CEILING_BYTES),
    "budget > 15.5 GiB",
  );
  const bFn = S.goFn(mm, "ComputeSafeMultimodalBudget") ?? "";
  const mul = S.goStmts(mm, "mulPercentFloor");
  const pMul = "(bytes / 100) * pct + ((bytes % 100) * pct) / 100";
  const pBound = "metalBound := mulPercentFloor(metalWorkingSetBytes, 90)";
  const boundCnt = S.collectNodes(S.parseBlockStatements(bFn), (s) =>
    S.isStmt(s, pBound),
  ).length;
  const ovfOk =
    mul.length === 2 &&
    S.isIfGuard(mul[0], "pct >= 100", "bytes") &&
    S.isRet(mul[1], pMul) &&
    !/metalWorkingSetBytes\s*\*\s*90\b/.test(bFn) &&
    boundCnt === 1;
  c.rule("overflow_free_compute_safe_multimodal_budget", ovfOk);
  const admit = S.goFn(mm, "admitWithSlot");
  const skipRe =
    /if\s+m\.ID\s*!=\s*""\s*\{\s*if\s+_,\s*alreadyUnloaded\s*:=\s*unloadedLLMSet\[m\.ID\]/;
  const spinSpec =
    'unloadedLLMSet[""] = struct{}{}|churnUnloadPasses >= maxChurnUnloadPasses';
  const codeSpec =
    "CodeMemoryArbiterExclusiveLeaseActive|CodeMemoryArbiterInsufficientHeadroom";
  const spinOk = all([
    S.inRange(S.goConst(admit, "maxUnnamedByteShrinkRetries"), 1, 32),
    S.inRange(S.goConst(admit, "maxChurnUnloadPasses"), 1, 64),
    !skipRe.test(admit ?? "") && S.has(admit, spinSpec) && S.has(lm, codeSpec),
  ]);
  c.rule("unnamed_eviction_spin_bounded", spinOk);
  const redOk =
    S.goConst(tel, "UnifiedMemory24GiBSafeRedlineBytes") ===
    S.SAFE_24GIB_CEILING_BYTES;
  c.rule(
    "omlx_stall_detector_explicit_idle",
    redOk &&
      /\btype\s+OMLXStallDetector\s+struct\b/.test(tel ?? "") &&
      verifyExplicitStallDetector(tel),
  );
  c.contracts.omlx_discovery_layout_mode =
    disc.count >= 2 ? "modular_g1" : "non_modular";
  c.contracts.omlx_discovery_files = disc.files;
  c.check(disc.count >= 2, "omlx_discovery*.go must stay modular (>= 2 files)");
  for (const [name, lines] of Object.entries(disc.files))
    c.check(
      lines <= S.G1_NEW_FILE_MAX_LINES,
      `${name}: ${lines} > G1 cap 1000`,
    );
  const probeSpec =
    "ErrOMLXAttachEndpointUnavailable|OMLXProbeConnRefused|OMLXProbeBusyStatus";
  if (disc.count) c.check(S.has(disc.code, probeSpec), "omlx_discovery probes");
  const py = (pyRaw ?? "").replace(/^\s*#.*$/gm, "");
  const hooks =
    "class ClientDisconnectedError|def _should_abort_on_eof(|X-Linger-Cancel-On-Close|def _is_client_socket_disconnected(|def _check_cancelled(";
  c.rule(
    "onnx_abort_hooks_wired",
    Boolean(pyRaw) &&
      S.has(py, hooks) &&
      S.hits(py, /\b_check_cancelled\s*\(/g) >= 3,
  );
  return c.done();
}

function verifyAirlockFailClosedAst(airCode) {
  const orig = S.goStmts(airCode, "RequestOriginFromContext");
  const [oVar, , okVar] = orig[1]?.kind === "stmt" ? orig[1].tokens : [];
  const fRet = "RequestOrigin{}, false";
  const pCast = `${oVar}, ${okVar} := ctx.Value(contextKeyRequestOrigin).(RequestOrigin)`;
  const pEmpty = `${oVar}.RoomID == "" && ${oVar}.RunID == "" && ${oVar}.TaskID == ""`;
  const insp = S.goStmts(airCode, "inspectAndRewriteRequest");
  const hasCode = (s, code) =>
    s.thenBlock.some((r) => r.kind === "return" && r.expr.includes(code));
  const pEnc = "hasNonEmptyContentEncoding(r.Header)";
  const pStrict =
    "out.action != ActionBlock && c.policy.Config().Mode == PolicyModeStrict";
  const isOpaque = (s) =>
    S.hasSubseq(s.init, "findOpaqueMultimodalField(") &&
    hasCode(s, '"PRIVACY_AIRLOCK_OPAQUE_MULTIMODAL"');
  const trimOk = ["RoomID", "RunID", "TaskID"].every((f, k) =>
    S.isStmt(orig[3 + k], `${oVar}.${f} = strings.TrimSpace(${oVar}.${f})`),
  );
  const withOrig = S.tokTexts(S.goFn(airCode, "WithRequestOrigin") ?? "");
  return all([
    orig.length === 8 && S.validVars(oVar, okVar) && trimOk,
    S.hasSubseq(withOrig, "Verified: origin.Verified"),
    S.isIfGuard(orig[0], "ctx == nil", fRet) && S.isStmt(orig[1], pCast),
    S.isIfGuard(orig[2], `!${okVar} || !${oVar}.Verified`, fRet),
    S.isIfGuard(orig[6], pEmpty, fRet) && S.isRet(orig[7], `${oVar}, true`),
    S.collectReturns(orig.slice(0, -1)).every((r) => S.isRet(r, fRet)),
    S.countIf(insp, pEnc, (s) =>
      hasCode(s, '"PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING"'),
    ) === 1,
    S.countIf(
      insp,
      pStrict,
      (o) => S.countIf(o.thenBlock, "opaque", isOpaque) === 1,
    ) === 1,
  ]);
}

function verifyByokLoopbackProxyAst(byok) {
  const wild = /net\.Listen\s*\(\s*"tcp[46]?"\s*,\s*"(?:0\.0\.0\.0|:|\[::\])/;
  if (!byok || wild.test(byok)) return false;
  const host = S.goStmts(byok, "isLoopbackProxyHost");
  const prx = S.goStmts(byok, "startByokPathProxyWithAirlock");
  const hSt =
    prx.find(
      (s) =>
        s.callbacks?.length &&
        S.hasSubseq(s.callbacks[0].head, "handler := http.HandlerFunc(func("),
    )?.callbacks[0].body ?? [];
  const pPort = 'port != "" && boundPort != "" && port != boundPort';
  const pLoop =
    'lowered == "127.0.0.1" || lowered == "localhost" || lowered == "::1"';
  const pCt =
    "subtle.ConstantTimeCompare([]byte(candidate), []byte(expectedToken)) != 1";
  const pCap =
    "strippedPath, ok := stripCapabilityPrefix(r.URL.Path, capabilityToken)";
  const pRt = "airlockRT = privacy.NewAirlockRoundTripper(transport, cfg)";
  const pGap = "airgap.Enabled() && airgap.CheckURL(creds.BaseURL) != nil";
  const capIdx = hSt.findIndex((s) => S.isStmt(s, pCap));
  return all([
    host.length >= 5 && S.isIfGuard(host[0], 'requestHost == ""', "false"),
    S.countIf(host, pPort, (s) => S.hasRet(s.thenBlock, "false")) === 1,
    S.collectReturns(host.slice(0, -1)).every((r) => S.isRet(r, "false")),
    S.isRet(host.at(-1), pLoop),
    S.countIf(S.goStmts(byok, "stripCapabilityPrefix"), pCt, (s) =>
      S.hasRet(s.thenBlock, '"", false'),
    ) === 1,
    S.hasStmt(prx, 'listener, err := net.Listen("tcp4", "127.0.0.1:0")'),
    S.collectNodes(prx, (s) => S.isStmt(s, pRt)).length === 1,
    S.isIfGuard(hSt[0], "!isLoopbackProxyHost(r.Host, boundPort)", null),
    capIdx > 0 && S.isIfGuard(hSt[capIdx + 1], "!ok", null),
    S.countIf(hSt, pGap, (s) => s.thenBlock.at(-1)?.kind === "return") === 1,
  ]);
}

export function checkSeam4PrivacyAirlockBoundary(root = S.DEFAULT_REPO_ROOT) {
  const c = S.createSeamCtx("seam_4_privacy_airlock_boundary", root);
  const pol = c.go("@/internal/privacy/policy.go");
  const byok = c.go("@/internal/localmodels/byok_proxy.go");
  const air = c.family("@/internal/privacy", "airlock_proxy");
  const ctrl = c.family("@/internal/daemon", "local_ai_control");
  for (const [n, ln] of Object.entries(air.files))
    if (n !== "airlock_proxy.go")
      c.check(ln <= S.G1_NEW_FILE_MAX_LINES, `${n}: > G1`);
  c.rule(
    "airlock_fail_closed_boundary",
    air.count > 0 && verifyAirlockFailClosedAst(air.code),
  );
  const applyFn = S.goFn(pol, "ApplyDecision") ?? "";
  const fbOk =
    S.has(pol, "ErrAirlockFallbackLocal|DecisionFallbackLocal") &&
    S.hits(applyFn, /\bFallbackLocal\s*:\s*true\b/g) >= 2 &&
    !/\bFallbackLocal\s*:\s*false\b/.test(applyFn);
  c.rule(
    "local_fallback_decision_contract",
    fbOk && S.has(air.code, "PRIVACY_AIRLOCK_FALLBACK_LOCAL"),
  );
  c.rule("byok_loopback_proxy_enforced", verifyByokLoopbackProxyAst(byok));
  const resDec = S.goStmts(ctrl.code, "resolveBlockedDecision");
  const ctrlSpec =
    'func (c *LocalAiController) AirlockConfig()|func (c *LocalAiController) AirlockActive()|"is_local_fallback"';
  const roomCond =
    'ov.roomID != "" && (!hasOrigin || origin.RoomID != ov.roomID)';
  const hasOrig = S.hasStmt(
    resDec,
    "origin, hasOrigin := privacy.RequestOriginFromContext(ctx)",
  );
  c.rule(
    "daemon_controller_airlock_wired",
    ctrl.count > 0 &&
      S.has(ctrl.code, ctrlSpec) &&
      hasOrig &&
      S.countIf(resDec, roomCond) === 1,
  );
  return c.done();
}

function verifyMobileLoopbackAst(br) {
  if (!br) return false;
  const val = S.goStmts(br, "ValidateLoopbackBridgeURL");
  const n = val.length;
  const nilRets = S.collectReturns(val).filter(
    (r) => S.secondReturnElem(r.expr)[0] === "nil",
  );
  const nils = ['"", nil', '"unix://" + sock, nil', "uStr, nil", "uStr, nil"];
  const eLoop = '"", ErrBridgeNotLoopback';
  const dial = S.goStmts(br, "dialLoopbackOnly");
  const newBody = S.goFn(br, "NewLocalBridgeEngineWithToken") ?? "";
  const [newSt, newToks] = [
    S.parseBlockStatements(newBody, "go"),
    S.tokTexts(newBody),
  ];
  const red = S.goStmts(br, "redactTokenString");
  const pTok = "unicode.IsSpace(r) || r < 0x21 || r > 0x7e";
  const pUnix = 'strings.HasPrefix(strings.ToLower(uStr), "unix://")';
  return all([
    n >= 10 && S.isIfGuard(val[1], 'trimmed == ""', '"", nil'),
    S.countIf(val, pUnix) === 1,
    val.some((s) =>
      S.isIfGuard(s, 'u.Scheme != "http" && u.Scheme != "https"', eLoop),
    ),
    S.isStmt(
      val[n - 5],
      "host := strings.ToLower(strings.TrimSpace(u.Hostname()))",
    ),
    S.isIfGuard(val[n - 4], 'host == "localhost"', "uStr, nil"),
    S.isStmt(val[n - 3], "ip := net.ParseIP(host)"),
    S.isIfGuard(val[n - 2], "ip == nil || !ip.IsLoopback()", eLoop),
    S.isRet(val[n - 1], "uStr, nil") && nilRets.length === 4,
    nilRets.every((r, idx) => S.isRet(r, nils[idx])),
    S.countIf(dial, "!ip.IsLoopback()", (s) =>
      S.hasRet(s.thenBlock, "nil, ErrBridgeNotLoopback"),
    ) === 1,
    S.countIf(dial, "resolved.IP == nil || !resolved.IP.IsLoopback()") === 1,
    S.isRet(dial.at(-1), "nil, ErrBridgeNotLoopback"),
    S.isStmt(newSt[0], "cleaned, err := ValidateLoopbackBridgeURL(rawURL)"),
    S.isIfGuard(newSt[1], "err != nil", "nil, err"),
    S.hasSubseq(newToks, "Proxy: nil") &&
      S.hasSubseq(newToks, "tr.DialContext = dialLoopbackOnly"),
    red.length === 2 && S.isIfGuard(red[0], 's == "" || token == ""', "s"),
    S.isRet(red[1], 'strings.ReplaceAll(s, token, "[REDACTED]")'),
    S.countIf(S.goStmts(br, "validateBearerToken"), pTok, (s) =>
      S.hasRet(s.thenBlock, '"", ErrInvalidBridgeToken'),
    ) === 1,
  ]);
}

export function checkSeam5MobileEdgeModelRuntime(root = S.DEFAULT_REPO_ROOT) {
  const c = S.createSeamCtx("seam_5_mobile_edgemodel_budget", root);
  const [typ, eng, br] = ["types.go", "engine.go", "bridge_engine.go"].map(
    (f) => c.go(`mobile/internal/edgemodel/${f}`),
  );
  const cumSpec =
    "range m.bridgeResident|range m.inFlightLeases|range m.inFlightUnloads|range m.retainedEvictions|addInt64BytesSaturating(|maxFootprintBytes(";
  const cumOk =
    S.has(eng, "ErrMemoryBudgetExceeded") &&
    S.has(S.goFn(eng, "addInt64BytesSaturating"), "math.MaxInt64") &&
    S.has(S.goFn(eng, "residentBridgeBytesLocked"), cumSpec);
  c.rule("cumulative_resident_and_lease_accounting", cumOk);
  const stBody = S.extractFunctionBody(
    eng,
    /\bfunc\s*\([^)]+\)\s*Status\s*\(\s*\)\s*EngineStatus/,
  );
  const cases = S.collectNodes(
    S.parseBlockStatements(stBody, "go"),
    (s) => s.kind === "switch",
  ).flatMap((sw) => sw.cases);
  const hasCase = (cond) =>
    cases.some(
      (cs) =>
        cs.kind === "case" &&
        S.eqToks(cs.cond, cond) &&
        S.collectNodes(cs.body, (s) =>
          S.isStmt(s, "prof.State = ModelStatePaused"),
        ).length === 1,
    );
  const pDecl = /\bModelStatePaused\s+ModelState\s*=\s*"paused"/.test(
    typ ?? "",
  );
  c.rule(
    "model_state_paused_reachable_in_status",
    pDecl &&
      hasCase("prof.State == ModelStateLoaded") &&
      hasCase("m.loadPaused[prof.ID]"),
  );
  c.rule("loopback_and_bearer_redaction_enforced", verifyMobileLoopbackAst(br));
  return c.done();
}

export function buildLiveTestGoEnv(baseEnv = process.env) {
  const explicit =
    typeof baseEnv.GOTOOLCHAIN === "string" ? baseEnv.GOTOOLCHAIN.trim() : "";
  return { ...baseEnv, GOMAXPROCS: "2", GOTOOLCHAIN: explicit || "auto" };
}

function readModGo(goModPath) {
  try {
    return /^go\s+(\S+)/m.exec(fs.readFileSync(goModPath, "utf8"))?.[1] ?? "";
  } catch {
    return "";
  }
}

function runSubprocessSpec(name, cwd, cmd, args, env, hint = "") {
  const t0 = performance.now();
  const r = spawnSync(cmd, args, { ...SPAWN_OPTS, cwd, env });
  const exit_code = r.status ?? 1;
  const passed = exit_code === 0 && !r.error;
  const entry = {
    name,
    status: passed ? "pass" : "fail",
    exit_code,
    duration_ms: S.roundMs(performance.now() - t0),
  };
  if (!passed) {
    const raw =
      r.error instanceof Error
        ? r.error.message
        : `${String(r.stderr ?? "")}\n${String(r.stdout ?? "")}`;
    const first =
      raw
        .split(/\r?\n/)
        .find((l) => l.trim())
        ?.trim() ?? `exit ${String(exit_code)}`;
    const clean = first.replace(/[^\x20-\x7e]/g, "?").slice(0, 220);
    entry.diagnostic = hint ? `${clean} (${hint})` : clean;
  }
  return entry;
}

export function runDefaultLiveTests(
  root = S.DEFAULT_REPO_ROOT,
  baseEnv = process.env,
) {
  const nodeEnv = { ...baseEnv, GOMAXPROCS: "2" };
  const goEnv = buildLiveTestGoEnv(baseEnv);
  const mobileDir = path.join(root, "mobile");
  const reqGo = readModGo(path.join(mobileDir, "go.mod"));
  const parts = [`GOTOOLCHAIN=${goEnv.GOTOOLCHAIN}`];
  if (reqGo) parts.push(`mobile/go.mod requires go ${reqGo}`);
  if (goEnv.GOTOOLCHAIN === "local")
    parts.push("set GOTOOLCHAIN=auto or install the required Go toolchain");
  const probe =
    "import('./apps/computer/tools/pi-think-gears.mjs').then((m)=>{if(m.THINKING_GEAR_REACTION_TOKENS!==96||typeof m.registerThinkingBudgetGears!=='function')process.exit(1);}).catch(()=>process.exit(1));";
  const goArgs =
    "test -p 2 -run ^TestModelStatePausedReachabilityGuardrailsAndCleanRecovery$ ./internal/edgemodel".split(
      " ",
    );
  return [
    runSubprocessSpec(
      "node_pi_think_gears_smoke",
      root,
      process.execPath,
      ["-e", probe],
      nodeEnv,
    ),
    runSubprocessSpec(
      "go_edgemodel_paused",
      mobileDir,
      "go",
      goArgs,
      goEnv,
      parts.join("; "),
    ),
  ];
}

const isValidEntry = (e) =>
  S.isObj(e) &&
  (e.status === "pass" || e.status === "fail") &&
  S.inRange(e.duration_ms, 0, Infinity) &&
  S.isObj(e.contracts) &&
  Array.isArray(e.violations);

export function checkSeam6ScorecardHygiene(draft, options = {}) {
  const root = options.repoRoot ?? S.DEFAULT_REPO_ROOT;
  const c = S.createSeamCtx("seam_6_scorecard_regression_gate", root);
  const benchRaw = c.raw("scripts/bench-local-pi-omlx.mjs");
  const js = benchRaw ? S.stripCStyleComments(benchRaw, "js") : "";
  const benchGo = c.go("@/internal/localmodels/benchmark/benchmark.go");
  const ceil = Number(
    /\bmaxMultimodalCeilingGiB\s*:\s*([0-9.]+)/.exec(js)?.[1] ?? NaN,
  );
  const pSafe = "safeBudget = multimodal.Default24GBSafeBudgetBytes";
  const stressOk =
    S.countIf(
      S.goStmts(benchGo, "Run24GBMultimodalStress"),
      "safeBudget == 0",
      (s) => S.hasStmt(s.thenBlock, pSafe),
    ) === 1;
  c.contracts.schema_version = SCORECARD_SCHEMA_VERSION;
  c.rule(
    "benchmark_24gib_threshold_aligned",
    ceil === 15.5 &&
      js.includes("PHASE3_THRESHOLDS.maxMultimodalCeilingGiB") &&
      stressOk,
  );
  const gateEntries = Object.entries(GATE_CAPS);
  const gateLines = {};
  for (const [rel, cap] of gateEntries) {
    const s = c.raw(rel);
    if (s === null) continue;
    gateLines[rel] = S.countLines(s);
    c.check(S.isStrictAscii(s), `${rel}: non-ASCII bytes found`);
    c.check(gateLines[rel] <= cap, `${rel}: ${gateLines[rel]} > cap ${cap}`);
  }
  c.contracts.gate_file_line_counts = gateLines;
  c.check(
    Object.keys(gateLines).length === gateEntries.length,
    "missing required gate files",
  );
  c.check(
    draft?.schema_version === SCORECARD_SCHEMA_VERSION,
    "schema mismatch",
  );
  const want = SEAM_IDS.slice(0, 5);
  const got = S.isObj(draft?.seams) ? Object.keys(draft.seams) : [];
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
    const runner =
      options.liveTestRunner ??
      ((dir) => runDefaultLiveTests(dir, options.env ?? process.env));
    const runs = runner(root);
    liveTests = { mode: "executed", runs };
    for (const r of runs)
      c.check(
        r.status === "pass",
        r.diagnostic ? `${r.name} failed: ${r.diagnostic}` : `${r.name} failed`,
      );
  }
  c.contracts.deterministic_sorted_seam_keys = c.violations.length === 0;
  c.contracts.live_tests = liveTests;
  return c.done();
}

export function evaluateRuntimeCouplingScorecard(input = {}) {
  const opts = typeof input === "string" ? { repoRoot: input } : (input ?? {});
  const repoRoot = path.resolve(opts.repoRoot ?? S.DEFAULT_REPO_ROOT);
  const t0 = performance.now();
  const fns = [
    S.checkSeam1PrefixWarmupParity,
    checkSeam2ThinkingGearsAndCompaction,
    checkSeam3MemoryArbiterStallAndAbort,
    checkSeam4PrivacyAirlockBoundary,
    checkSeam5MobileEdgeModelRuntime,
  ];
  const prior = fns.map((fn) => fn(repoRoot));
  const draft = {
    schema_version: SCORECARD_SCHEMA_VERSION,
    seams: Object.fromEntries(prior.map((r) => [r.id, r])),
  };
  const ordered = [
    ...prior,
    checkSeam6ScorecardHygiene(draft, { ...opts, repoRoot }),
  ].sort((a, b) => S.cmp(a.id, b.id));
  const passed = ordered.filter((e) => e.status === "pass").length;
  const total = ordered.length;
  const summary = {
    total_seams: total,
    passed_seams: passed,
    failed_seams: total - passed,
    total_duration_ms: S.roundMs(performance.now() - t0),
    target_memory_tier_gib: 24,
    safe_multimodal_ceiling_gib: 15.5,
  };
  return {
    schema_version: SCORECARD_SCHEMA_VERSION,
    overall_status: passed === total ? "pass" : "fail",
    summary,
    seams: Object.fromEntries(ordered.map((e) => [e.id, e])),
  };
}

export const formatScorecardJson = (r) => `${JSON.stringify(r, null, 2)}\n`;

export function formatScorecardMarkdown(report) {
  const rows = Object.keys(report.seams)
    .sort(S.cmp)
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
  let md = "# LingerX 6-Seam Local Runtime-Coupling & 24 GiB Scorecard\n\n";
  md += `- Schema: \`${report.schema_version}\`\n`;
  md += `- Overall Status: **${report.overall_status.toUpperCase()}** (${sum.passed_seams}/${sum.total_seams} seams passed)\n`;
  md += `- Target Host Tier: ${sum.target_memory_tier_gib} GiB unified memory (safe ceiling ${sum.safe_multimodal_ceiling_gib} GiB)\n`;
  md += `- Measured Verification Duration: ${sum.total_duration_ms} ms\n\n`;
  return `${md}| Seam | Status | Duration (ms) | Verified Contract Highlights |\n| --- | --- | ---: | --- |\n${rows.join("\n")}\n`;
}

export function parseCliArgs(argv) {
  const o = { format: "json", outPath: "", check: false, help: false };
  o.repoRoot = S.DEFAULT_REPO_ROOT;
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
