#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchet for Guard 60 (Round 44 Chaos QA P0/P1/P2 findings #1727, #1728, #1730, #1734):
// - #1727 (P0): apps/web/static-host.mjs overwrites X-Forwarded-For with loopback remoteAddress and fails to strip X-Linger-Companion-* headers;
//               apps/desktop/src/main/mesh/gateway.ts fails to block /v0/local/* and fails to strip inbound x-linger-* headers
// - #1728 (P0): apps/teamhub/internal/agentauth/action_policy.go sets ExternalNonOwnerAllowed: true on record_shadow_divergence,
//               act_under_mandate, and list_proactive_subscriptions
// - #1730 (P1): apps/voice-runtime/src/capture-recorder.ts spawns ffmpeg with piped stderr without draining (>64 KiB deadlock)
// - #1734 (P2): apps/desktop/src/main/point-chat/controller-helpers.ts openExternalPointChatUrl bypasses sanitizeExternalHttpUrl;
//               apps/node-services/src/memory/graph/visualize.ts embeds unpinned external cdn.jsdelivr.net <script> without SRI

import path from "node:path";
import { fileURLToPath } from "node:url";

import { stripGoSourceComments } from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readBalancedBraces,
  readTsMethodBlock,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG60 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  escapeRegex,
  loadGuardBaseline,
  loadSourceFiles,
  stripDeadFalseBranches,
} from "./wave4-static-analysis-helpers.mjs";
import {
  hasLiveTsIf,
  hasTopLevelDisjunct,
} from "./wave5-round40-security-lock-ratchet.mjs";

const GUARD_ID = "round44-p0-mesh-taint-deadlock-ratchet";
const BASELINE_KEY = "round44_p0_mesh_taint_deadlock_legacy_gaps";

const FILES = {
  staticHost: path.posix.join("apps/web", "static-host.mjs"),
  meshGateway: path.posix.join("apps/desktop/src/main/mesh", "gateway.ts"),
  actionPolicy: path.posix.join(
    "apps/teamhub/internal/agentauth",
    "action_policy.go",
  ),
  captureRecorder: path.posix.join(
    "apps/voice-runtime/src",
    "capture-recorder.ts",
  ),
  pointChatHelpers: path.posix.join(
    "apps/desktop/src/main/point-chat",
    "controller-helpers.ts",
  ),
  wikiGraphVisualize: path.posix.join(
    "apps/node-services/src/memory/graph",
    "visualize.ts",
  ),
};

const VIOLATION_MESSAGES = {
  "static-host:xff-append-not-overwrite":
    "apps/web/static-host.mjs createServiceProxy must preserve/append incoming X-Forwarded-For instead of unconditionally overwriting with request.socket.remoteAddress (#1727).",
  "static-host:strip-x-linger-headers":
    "apps/web/static-host.mjs createServiceProxy must strip inbound x-linger-* headers before proxying upstream so browsers/Mesh cannot spoof PHONE_ONLY companion headers (#1727).",
  "mesh-gateway:block-local-and-strip-x-linger":
    "apps/desktop/src/main/mesh/gateway.ts must block /v0/local/* paths in both #handleRequest and #handleUpgrade and strip inbound x-linger-* headers in #buildUpstreamHeaders (#1727).",
  "agentauth:proactive-external-non-owner-denied":
    "apps/teamhub/internal/agentauth/action_policy.go must set ExternalNonOwnerAllowed: false (never true) on record_shadow_divergence, act_under_mandate, and list_proactive_subscriptions (#1728).",
  "voice-runtime:capture-recorder-drain-ffmpeg-stderr":
    "apps/voice-runtime/src/capture-recorder.ts EpochRecording.start must either ignore ffmpeg stderr or actively drain this.ffmpeg.stderr to prevent >64 KiB pipe deadlocks (#1730).",
  "point-chat:external-url-sanitize":
    "apps/desktop/src/main/point-chat/controller-helpers.ts openExternalPointChatUrl must delegate to sanitizeExternalHttpUrl (or safe external opener) to reject userinfo, control chars, and oversized URLs (#1734).",
  "wiki-graph:no-unpinned-external-cdn":
    "apps/node-services/src/memory/graph/visualize.ts renderGraphVisualization must not load unpinned external http(s) <script> tags without SRI integrity+crossorigin (or inline/bundle locally for air-gap) (#1734).",
};

function liveTsFn(src, name) {
  const fn = extractTsFnG60(stripCStyleComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function liveTsMethod(src, name) {
  const fn = readTsMethodBlock(stripCStyleComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function collectCalledLocalHelperBodies(liveCode, fullStrippedSrc) {
  const names = new Set();
  for (const m of liveCode.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = m[1];
    if (
      name &&
      !/^(?:if|for|while|switch|catch|return|new|typeof|await|function)$/.test(
        name,
      )
    ) {
      names.add(name);
    }
  }
  const bodies = [];
  for (const name of names) {
    const fn = extractTsFnG60(fullStrippedSrc, name);
    if (fn) bodies.push(stripDeadFalseBranches(fn));
  }
  return bodies.join("\n");
}

function hasHeaderStripForXLinger(liveCode, fullStrippedSrc) {
  const scope = `${liveCode}\n${collectCalledLocalHelperBodies(liveCode, fullStrippedSrc)}`;
  const copiesSpreadHeaders = /\{\s*\.\.\.\s*(?:request|req)\.headers\b/.test(
    liveCode,
  );
  const condTargetsXLinger = (c) => {
    const matchesPrefix =
      /\.startsWith\s*\(\s*["']x-linger-["']\s*\)/.test(c) ||
      /\/(?:\^)?x-linger-\/i?u?\.test\s*\(/.test(c) ||
      (/(?:["']x-linger-["'])/.test(fullStrippedSrc) &&
        /\bSTRIPPED_[A-Z_]*PREFIXES\b/.test(c) &&
        /\.startsWith\s*\(/.test(c));
    if (!matchesPrefix) return false;
    if (/\bclientLingerHeaders\.has\s*\(/.test(c)) {
      return /!\s*clientLingerHeaders\.has\s*\(/.test(c);
    }
    return true;
  };
  const bodyDeletesHeader = (b) =>
    /\bdelete\s+[A-Za-z_$][\w$]*\s*\[\s*[A-Za-z_$][\w$]*\s*\]/.test(b);
  const bodySkipsCopy = (b) => !copiesSpreadHeaders && /\bcontinue\b/.test(b);
  const stripsByPrefix = hasLiveTsIf(
    scope,
    condTargetsXLinger,
    (b) => bodyDeletesHeader(b) || bodySkipsCopy(b),
  );
  const stripsExplicitCompanion =
    /\bdelete\s+[A-Za-z_$][\w$]*\s*\[\s*["']x-linger-companion-device-id["']\s*\]/.test(
      scope,
    ) &&
    /\bdelete\s+[A-Za-z_$][\w$]*\s*\[\s*["']x-linger-companion-platform["']\s*\]/.test(
      scope,
    );
  return stripsByPrefix || stripsExplicitCompanion;
}

function isTopLevelStatementCall(fnBody, callRe) {
  const m = callRe.exec(fnBody);
  if (!m) return false;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < m.index; i += 1) {
    const ch = fnBody[i];
    if (quote) {
      if (quote !== "`" && ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}" && depth > 0) depth -= 1;
  }
  if (depth !== 1) return false;
  const lineStart = fnBody.lastIndexOf("\n", m.index) + 1;
  const prefixOnLine = fnBody.slice(lineStart, m.index).trim();
  return !/\bif\s*\(/.test(prefixOnLine);
}

function inspectStaticHostAndMeshGaps(loaded, gaps) {
  // 1a & 1b. #1727 static-host.mjs XFF append (not overwrite) & x-linger-* stripping
  const shSrc = stripDeadFalseBranches(stripCStyleComments(loaded.staticHost));
  const proxyFn = liveTsFn(loaded.staticHost, "createServiceProxy");
  const xffChainVar =
    /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*\brequest\.headers\s*\[\s*["']x-forwarded-for["']\s*\]/.exec(
      proxyFn,
    )?.[1];
  const xffAssignedExpr =
    /(?:["']x-forwarded-for["']\s*:\s*|headers\s*\[\s*["']x-forwarded-for["']\s*\]\s*=\s*)([^\n;,}]+)/.exec(
      proxyFn,
    )?.[1] ?? "";
  const xffExprUsesPrior =
    /request\.headers\s*\[\s*["']x-forwarded-for["']\s*\]/.test(
      xffAssignedExpr,
    ) ||
    (Boolean(xffChainVar) &&
      new RegExp(`\\b${escapeRegex(xffChainVar)}\\b`).test(xffAssignedExpr)) ||
    /\b(?:appendForwardedFor|mergeForwardedFor|buildForwardedFor|buildProxyHeaders|sanitizeProxyHeaders)\s*\(/.test(
      proxyFn,
    );
  const unconditionalXffOverwrite =
    /["']x-forwarded-for["']\s*:\s*request\.socket(?:\?)?\.remoteAddress\s*(?:\?\?\s*["']["'])?\s*[,}]/.test(
      proxyFn,
    );
  if (!proxyFn || unconditionalXffOverwrite || !xffExprUsesPrior) {
    gaps.add("static-host:xff-append-not-overwrite");
  }
  if (!proxyFn || !hasHeaderStripForXLinger(proxyFn, shSrc)) {
    gaps.add("static-host:strip-x-linger-headers");
  }

  // 1c. #1727 mesh/gateway.ts /v0/local/* blocking (#handleRequest AND #handleUpgrade) & x-linger-* stripping
  const meshSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.meshGateway),
  );
  const handleReqFn = liveTsMethod(loaded.meshGateway, "#handleRequest");
  const handleUpgradeFn = liveTsMethod(loaded.meshGateway, "#handleUpgrade");
  const buildHdrsFn = liveTsMethod(loaded.meshGateway, "#buildUpstreamHeaders");
  const localOnlyHelperFn = liveTsFn(loaded.meshGateway, "isLocalOnlyPath");
  const localOnlyHelperValid =
    Boolean(localOnlyHelperFn) &&
    /\breturn\s+\/\^?\\\/v0\\\/local(?:\\\/|[^/\n])*\/[a-z]*\.test\s*\(/.test(
      localOnlyHelperFn,
    );
  const isLocalPathCond = (c) =>
    hasTopLevelDisjunct(
      c,
      (d) =>
        !/&&/.test(d) &&
        (/["']\/v0\/local(?:\/)?["']|\/(?:\^)?\\\/v0\\\/local/.test(d) ||
          (localOnlyHelperValid && /^isLocalOnlyPath\s*\(/.test(d))),
    );
  const blocksLocalHttp = hasLiveTsIf(
    handleReqFn,
    isLocalPathCond,
    (b) =>
      /\b(?:sendJson|writeHead|statusCode)\b/.test(b) &&
      /\b(?:403|404)\b/.test(b) &&
      /\breturn\b/.test(b),
  );
  const blocksLocalUpgrade =
    !handleUpgradeFn ||
    hasLiveTsIf(
      handleUpgradeFn,
      isLocalPathCond,
      (b) =>
        /\bsocket\.(?:end|destroy)\s*\(/.test(b) &&
        (/\b(?:403|404)\b/.test(b) || /\bsocket\.destroy\s*\(/.test(b)) &&
        /\breturn\b/.test(b),
    );
  const stripsMeshXLinger =
    Boolean(buildHdrsFn) && hasHeaderStripForXLinger(buildHdrsFn, meshSrc);
  if (!blocksLocalHttp || !blocksLocalUpgrade || !stripsMeshXLinger) {
    gaps.add("mesh-gateway:block-local-and-strip-x-linger");
  }
}

function inspectActionPolicyProactiveTaintGaps(loaded, gaps) {
  // 2. #1728 action_policy.go proactive ExternalNonOwnerAllowed must be literal false (or omitted)
  const policySrc = stripGoSourceComments(loaded.actionPolicy);
  const proactiveActions = [
    "record_shadow_divergence",
    "act_under_mandate",
    "list_proactive_subscriptions",
  ];
  for (const action of proactiveActions) {
    const re = new RegExp(`"${action}"\\s*:\\s*\\{`);
    const m = re.exec(policySrc);
    if (!m) {
      gaps.add("agentauth:proactive-external-non-owner-denied");
      return;
    }
    const openBrace = m.index + m[0].length - 1;
    const entryBlock = readBalancedBraces(policySrc, openBrace) ?? "";
    const extMatch = /\bExternalNonOwnerAllowed\s*:\s*([^,\n}]+)/.exec(
      entryBlock,
    );
    if (extMatch && !/^\s*false\s*$/.test(extMatch[1])) {
      gaps.add("agentauth:proactive-external-non-owner-denied");
      return;
    }
  }
}

function inspectCaptureRecorderAndPointChatAndGraphGaps(loaded, gaps) {
  // 3. #1730 capture-recorder.ts ffmpeg stderr deadlock (must drain unconditionally at top-level of start())
  const startFn = liveTsMethod(loaded.captureRecorder, "start");
  const stdioMatch = /\bstdio\s*:\s*\[\s*([^\]]+)\s*\]/.exec(startFn);
  const stdioParts = stdioMatch
    ? stdioMatch[1].split(",").map((s) => s.trim())
    : [];
  const stderrIgnored =
    stdioParts.length >= 3 && /^["']ignore["']$/.test(stdioParts[2]);
  const stderrDrained =
    isTopLevelStatementCall(
      startFn,
      /\bffmpeg\.stderr(?:\?)?\.(?:on\s*\(\s*["']data["']|addListener\s*\(\s*["']data["']|resume\s*\(\s*\)|pipe\s*\()/,
    ) || isTopLevelStatementCall(startFn, /\bdrain(?:Ffmpeg)?Stderr\s*\(/);
  if (!startFn || (!stderrIgnored && !stderrDrained)) {
    gaps.add("voice-runtime:capture-recorder-drain-ffmpeg-stderr");
  }

  // 4. #1734 point-chat/controller-helpers.ts openExternalPointChatUrl
  const openUrlFn = liveTsFn(
    loaded.pointChatHelpers,
    "openExternalPointChatUrl",
  );
  const sanitizedVar =
    /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*sanitizeExternalHttpUrl\s*\(/.exec(
      openUrlFn,
    )?.[1];
  const openerCalls = [
    ...openUrlFn.matchAll(
      /\b(?:shell\.openExternal|openWithXdg|openSafeExternalUrl|openExternalUrl)\s*\(\s*([^,)\s]+)/g,
    ),
  ];
  const allOpenersUseSanitized =
    Boolean(sanitizedVar) &&
    openerCalls.length > 0 &&
    openerCalls.every((m) => m[1] === sanitizedVar);
  const rejectsMissingSanitized =
    Boolean(sanitizedVar) &&
    hasLiveTsIf(
      openUrlFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            new RegExp(`^!\\s*${escapeRegex(sanitizedVar)}$`).test(d),
        ),
      (b) => /\breturn\s+false\b/.test(b),
    );
  const usesSanitizedUrl = rejectsMissingSanitized && allOpenersUseSanitized;
  const delegatesSafeOpener =
    /\breturn\s+(?:await\s+)?(?:openSafeExternalUrl|openExternalHttpUrl)\s*\(/.test(
      openUrlFn,
    );
  if (!openUrlFn || (!usesSanitizedUrl && !delegatesSafeOpener)) {
    gaps.add("point-chat:external-url-sanitize");
  }

  // 5. #1734 memory/graph/visualize.ts unpinned external/protocol-relative/dynamic CDN <script>
  const vizFn = liveTsFn(loaded.wikiGraphVisualize, "renderGraphVisualization");
  if (!vizFn) {
    gaps.add("wiki-graph:no-unpinned-external-cdn");
    return;
  }
  const externalScriptTags = [
    ...vizFn.matchAll(
      /<script\b[^>]*\bsrc\s*=\s*["']?(?:https?:\/\/|\/\/|\$\{)[^>]*>/gi,
    ),
  ];
  for (const match of externalScriptTags) {
    const tag = match[0];
    const hasDynamicSrc = /\bsrc\s*=\s*["']?[^"'>]*\$\{/.test(tag);
    const hasSri =
      /\bintegrity\s*=\s*["']sha(?:256|384|512)-[A-Za-z0-9+/=]+["']/i.test(tag);
    const hasCrossorigin = /\bcrossorigin(?:\s*=\s*["'][^"']*["'])?/i.test(tag);
    if (hasDynamicSrc || !hasSri || !hasCrossorigin) {
      gaps.add("wiki-graph:no-unpinned-external-cdn");
      break;
    }
  }
}

export function checkRound44P0MeshTaintDeadlockRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline,
) {
  const resolvedBaseline = loadGuardBaseline(baseline);
  const { missing, loaded } = loadSourceFiles(repoRoot, GUARD_ID, FILES);
  const gaps = new Set();
  if (missing.length === 0) {
    inspectStaticHostAndMeshGaps(loaded, gaps);
    inspectActionPolicyProactiveTaintGaps(loaded, gaps);
    inspectCaptureRecorderAndPointChatAndGraphGaps(loaded, gaps);
  }
  const prefixedMessages = Object.fromEntries(
    Object.entries(VIOLATION_MESSAGES).map(([k, v]) => [
      k,
      `[${GUARD_ID}] ${v}`,
    ]),
  );
  const evaluated = evaluateMonotonicGaps({
    guardId: GUARD_ID,
    baselineKey: BASELINE_KEY,
    observedGaps: [...gaps],
    allowedLegacyGaps: resolvedBaseline[BASELINE_KEY] ?? [],
    violationMessages: prefixedMessages,
    ratchetReason: (gap) =>
      `Round 44 Chaos QA gap "${gap}" is now fixed; tighten ${BASELINE_KEY} in ratchet-baselines.json (#1727, #1728, #1730, #1734).`,
  });
  const violations = [...missing, ...evaluated.violations];
  return {
    id: GUARD_ID,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(FILES),
      observedGaps: [...gaps].sort(),
      violationCount: violations.length,
    },
    violations,
    ratchetDownCandidates: evaluated.ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkRound44P0MeshTaintDeadlockRatchet();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
