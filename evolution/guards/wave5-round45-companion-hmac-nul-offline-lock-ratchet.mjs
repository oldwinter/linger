#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchet for Guard 61 (Round 45 security & reliability lock, PRs #1736, #1737, #1738, #1742):
// - Companion HMAC-SHA256 & localDisplay Mesh/Proxy Isolation (#1727 — PR #1738):
//   * handlers_mobile_phones.go companionIdentity enforces loopback, no X-Linger-Mesh-Forwarded, +-60s timestamp window, HMAC-SHA256 + hmac.Equal, and callingPhone PHONE_ONLY 403
//   * feature_network_activity.go localDisplay enforces live loops rejecting non-loopback XFF/Real-IP/Forwarded-Host, Forwarded/Mesh/Remote markers, x-linger-companion-*, non-loopback Origin, and cross-site
//   * companion/gateway.ts blocks /v0/local/*, limits HMAC signing strictly to dedicated /v0/me/phone/ on loopback; companion/network.ts binds loopback Host strictly to loopback peerAddress
// - Proactive Owner Defense-in-Depth, NUL-Byte Validation & web/open 429 Breaker (#1728, #1729 — PR #1737):
//   * proactive/service.go AllowsOwnerAction enforces Principal != nil && UserArtifactOwnerActorID != "" && !ExternalNonOwner (zero || bypass); enforced as standalone disjunct across mandate.go, subscription.go, and handlers_proactive_rules.go
//   * middleware_text.go jsonContainsNUL/rejectJSONNUL/invalidWorkItemCursor/validateWorkItemCursor wired across all 13 public & agent routes
//   * websearch.go routes CommandOpen through WebSearchTargetPrefix + "open:" so single 429s never trip a 15m blackout
// - Offline Wiki Graph CSP (#1734 — PR #1738), Air-Gap Deep-Link Non-Mutation (#1742), and Voice/Jury Null Guards (#1733 — PR #1736)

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
import { readTsFunctionBlock as extractTsFnG61 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  loadSourceFiles,
  readBalancedParens,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";
import {
  hasLiveGoIf,
  hasLiveTsIf,
  hasTopLevelDisjunct,
} from "./wave5-round40-security-lock-ratchet.mjs";

const GUARD_ID = "round45-companion-hmac-nul-offline-lock";

const FILES = {
  mobilePhones: path.posix.join(
    "apps/teamhub/internal/app",
    "handlers_mobile_phones.go",
  ),
  networkActivity: path.posix.join(
    "apps/teamhub/internal/app",
    "feature_network_activity.go",
  ),
  companionGateway: path.posix.join(
    "apps/desktop/src/main/companion",
    "gateway.ts",
  ),
  companionNetwork: path.posix.join(
    "apps/desktop/src/main/companion",
    "network.ts",
  ),
  proactiveService: path.posix.join(
    "apps/teamhub/internal/proactive",
    "service.go",
  ),
  proactiveMandate: path.posix.join(
    "apps/teamhub/internal/proactive",
    "mandate.go",
  ),
  proactiveSub: path.posix.join(
    "apps/teamhub/internal/proactive",
    "subscription.go",
  ),
  proactiveHandlers: path.posix.join(
    "apps/teamhub/internal/app",
    "handlers_proactive_rules.go",
  ),
  middlewareText: path.posix.join(
    "apps/teamhub/internal/app",
    "middleware_text.go",
  ),
  routesAgent: path.posix.join(
    "apps/teamhub/internal/app",
    "routes_agent_api.go",
  ),
  routesPublic: path.posix.join(
    "apps/teamhub/internal/app",
    "routes_public.go",
  ),
  websearch: path.posix.join("apps/teamhub/internal/websearch", "websearch.go"),
  personalWiki: path.posix.join(
    "apps/teamhub/internal/app",
    "handlers_personal_wiki.go",
  ),
  wikiGraphPage: path.posix.join(
    "apps/web/src/features/memory",
    "wiki-graph-page.tsx",
  ),
  deepLinkBridge: path.posix.join(
    "apps/web/src/features/local-vaults",
    "deep-link-bridge.tsx",
  ),
  voiceInventory: path.posix.join(
    "apps/web/src/features/voice-settings",
    "voice-inventory.ts",
  ),
  juryApi: path.posix.join("apps/web/src/features/local-jury", "jury-api.ts"),
};

function stripGoInitG61(cond) {
  const parts = splitTopLevelOp(cond, ";");
  return parts[parts.length - 1] ?? cond;
}

function standaloneDisjunct(cond, re) {
  return hasTopLevelDisjunct(
    stripGoInitG61(cond),
    (d) => !/&&/.test(d) && re.test(d),
  );
}

function liveGoFn(src, name) {
  const fn = readGoFnBlock(stripGoSourceComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function liveTsFn(src, name) {
  const stripped = stripCStyleComments(src);
  const direct = extractTsFnG61(stripped, name);
  if (direct) return stripDeadFalseBranches(direct);
  const m = new RegExp(`\\bfunction\\s+${name}\\s*<`).exec(stripped);
  if (!m) return "";
  let i = m.index + m[0].length - 1;
  let angle = 0;
  for (; i < stripped.length; i += 1) {
    if (stripped[i] === "<") angle += 1;
    else if (stripped[i] === ">") {
      angle -= 1;
      if (angle === 0) {
        i += 1;
        break;
      }
    }
  }
  const openParen = stripped.indexOf("(", i);
  const parens =
    openParen >= 0 ? readBalancedParens(stripped, openParen) : null;
  if (!parens) return "";
  const openBrace = stripped.indexOf("{", openParen + parens.length);
  const body = openBrace >= 0 ? readBalancedBraces(stripped, openBrace) : null;
  return body ? stripDeadFalseBranches(body) : "";
}

function liveTsMethod(src, name) {
  const fn = readTsMethodBlock(stripCStyleComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function hasGoForRangeSliceLoop(fnBody, requiredLiterals, bodyPredicate) {
  const re = /\bfor\s+[^;\n{]*:=\s*range\s+\[\]string\s*\{([^}]+)\}\s*\{/g;
  for (const match of fnBody.matchAll(re)) {
    const sliceText = match[1];
    if (!requiredLiterals.every((lit) => sliceText.includes(`"${lit}"`))) {
      continue;
    }
    const loopOpenIdx = match.index + match[0].length - 1;
    const loopBlock = readBalancedBraces(fnBody, loopOpenIdx);
    if (loopBlock && bodyPredicate(loopBlock)) return true;
  }
  return false;
}

function hasRouteCallMiddleware(fnBody, routePath, mwRe) {
  for (const match of fnBody.matchAll(/\broute\s*\(/g)) {
    const call = readBalancedParens(fnBody, fnBody.indexOf("(", match.index));
    if (call && call.includes(`"${routePath}"`) && mwRe.test(call)) {
      return true;
    }
  }
  return false;
}

function verifyCompanionHmacAndLocalDisplayLocks(loaded, violations) {
  // 1a. handlers_mobile_phones.go
  const compFn = liveGoFn(loaded.mobilePhones, "companionIdentity");
  const callingFn = liveGoFn(loaded.mobilePhones, "callingPhone");
  const compHmacLocked =
    hasLiveGoIf(
      compFn,
      (c) =>
        standaloneDisjunct(c, /!\s*isLoopbackRemoteAddr\s*\(/) &&
        standaloneDisjunct(
          c,
          /\blen\s*\(\s*r\.Header\.Values\s*\(\s*"X-Linger-Mesh-Forwarded"\s*\)\s*\)\s*!=\s*0\b/,
        ),
      (b) => /\breturn\b[^;\n]*\bfalse\b/.test(b),
    ) &&
    hasLiveGoIf(
      compFn,
      (c) =>
        standaloneDisjunct(
          c,
          /\bseconds\s*<\s*now\.Unix\s*\(\s*\)\s*-\s*60\b/,
        ) &&
        standaloneDisjunct(
          c,
          /\bseconds\s*>\s*now\.Unix\s*\(\s*\)\s*\+\s*60\b/,
        ),
      (b) => /\breturn\b[^;\n]*\bfalse\b/.test(b),
    ) &&
    /\bhmac\.New\s*\(\s*sha256\.New\s*,\s*key\s*\)/.test(compFn) &&
    /\bmac\.Write\s*\([\s\S]*?"linger-companion-v1"[\s\S]*?\bcookie\.Value\b/.test(
      compFn,
    ) &&
    hasLiveGoIf(
      compFn,
      (c) =>
        standaloneDisjunct(
          c,
          /!\s*hmac\.Equal\s*\(\s*signature\s*,\s*mac\.Sum\s*\(\s*nil\s*\)\s*\)/,
        ),
      (b) => /\breturn\b[^;\n]*\bfalse\b/.test(b),
    ) &&
    hasLiveGoIf(
      callingFn,
      (c) =>
        standaloneDisjunct(
          c,
          /\berrors\.Is\s*\(\s*err\s*,\s*pairedphone\.ErrNotFound\s*\)/,
        ),
      (b) =>
        /\bStatusForbidden\b/.test(b) &&
        /"PHONE_ONLY"/.test(b) &&
        /\breturn\s+""\s*,\s*false\b/.test(b),
    );
  if (!compHmacLocked) {
    violations.push(
      `[${GUARD_ID}] app/handlers_mobile_phones.go companionIdentity must enforce loopback, reject X-Linger-Mesh-Forwarded, bound timestamp +-60s, verify HMAC-SHA256 with hmac.Equal, and callingPhone must fail closed with PHONE_ONLY (#1727).`,
    );
  }

  // 1b. feature_network_activity.go localDisplay
  const localFn = liveGoFn(loaded.networkActivity, "localDisplay");
  const localDisplayLocked =
    hasLiveGoIf(
      localFn,
      (c) =>
        standaloneDisjunct(c, /!\s*isLoopbackRemoteAddr\s*\(/) &&
        standaloneDisjunct(c, /!\s*host\s*\(\s*r\.Host\s*\)/),
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    hasGoForRangeSliceLoop(
      localFn,
      ["X-Forwarded-For", "X-Real-IP", "X-Forwarded-Host"],
      (loopBody) =>
        hasLiveGoIf(
          loopBody,
          (c) => standaloneDisjunct(c, /!\s*host\s*\(\s*h\s*\)/),
          (b) => /\breturn\s+false\b/.test(b),
        ),
    ) &&
    hasGoForRangeSliceLoop(
      localFn,
      ["Forwarded", "X-Linger-Mesh-Forwarded", "X-Linger-Remote-Forwarded"],
      (loopBody) =>
        hasLiveGoIf(
          loopBody,
          (c) =>
            standaloneDisjunct(
              c,
              /\blen\s*\(\s*r\.Header\.Values\s*\(\s*name\s*\)\s*\)\s*!=\s*0\b/,
            ),
          (b) => /\breturn\s+false\b/.test(b),
        ),
    ) &&
    hasLiveGoIf(
      localFn,
      (c) =>
        standaloneDisjunct(
          c,
          /\bstrings\.HasPrefix\s*\(\s*strings\.ToLower\s*\(\s*name\s*\)\s*,\s*"x-linger-companion-"\s*\)/,
        ),
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    hasLiveGoIf(
      localFn,
      (c) =>
        standaloneDisjunct(c, /\berr\s*!=\s*nil\b/) &&
        standaloneDisjunct(c, /!\s*host\s*\(\s*u\.Hostname\s*\(\s*\)\s*\)/),
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    /\breturn\s+r\.Header\.Get\s*\(\s*"Sec-Fetch-Site"\s*\)\s*!=\s*"cross-site"\s*(?:;|\n|\})/.test(
      localFn,
    );
  if (!localDisplayLocked) {
    violations.push(
      `[${GUARD_ID}] app/feature_network_activity.go localDisplay must reject non-loopback peers/hops/Origin, Forwarded/Mesh/Remote markers, x-linger-companion-* headers, and cross-site fetches (#1727).`,
    );
  }

  // 1c. Desktop companion/gateway.ts & companion/network.ts
  const allowedRouteFn = liveTsFn(loaded.companionGateway, "isAllowedV0Route");
  const proxyReqFn = liveTsMethod(
    loaded.companionGateway,
    "#proxyTeamHubRequest",
  );
  const gatewaySrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.companionGateway),
  );
  const signingKeyMatch =
    /\bconst\s+signingKey\s*=\s*([\s\S]*?)\?\s*([\s\S]*?):\s*([^;\n]+);/.exec(
      gatewaySrc,
    );
  const signingCond = signingKeyMatch?.[1]?.trim() ?? "";
  const signingElse = signingKeyMatch?.[3]?.trim() ?? "";
  const signingCondNoOr =
    signingCond.length > 0 &&
    splitTopLevelOp(unwrapOuterParens(signingCond), "||").length === 1;
  const signingConj = splitTopLevelOp(unwrapOuterParens(signingCond), "&&");
  const signingKeyStrict =
    signingCondNoOr &&
    signingElse === "undefined" &&
    signingConj.some(
      (p) =>
        !/\|\|/.test(p) &&
        /\bpathname\.startsWith\s*\(\s*"\/v0\/me\/phone\/"\s*\)/.test(p),
    ) &&
    signingConj.some(
      (p) =>
        !/\|\|/.test(p) &&
        /\bsession\.session_mode\s*===\s*"dedicated"/.test(p),
    ) &&
    signingConj.some(
      (p) =>
        !/\|\|/.test(p) &&
        /\bisLoopbackHost\s*\(\s*new\s+URL\s*\(\s*teamhubBase\s*\)\.hostname\s*\)/.test(
          p,
        ),
    );

  const allowedHostFn = liveTsFn(
    loaded.companionNetwork,
    "isAllowedHostHeader",
  );
  const desktopCompanionLocked =
    hasLiveTsIf(
      allowedRouteFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /\\\/v0\\\/local/.test(d) &&
            /\.test\s*\(\s*pathname\s*\)/.test(d),
        ),
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    signingKeyStrict &&
    hasLiveTsIf(
      proxyReqFn,
      (c) => /^\s*signingKey\s*$/.test(c),
      (b) =>
        /\bcreateHmac\s*\(\s*"sha256"\s*,\s*signingKey\s*,?\s*\)\s*\.update\s*\([\s\S]*?"linger-companion-v1"/.test(
          b,
        ),
    ) &&
    hasLiveTsIf(
      allowedHostFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) && /\bisLoopbackHost\s*\(\s*bareHost\s*\)/.test(d),
        ),
      (b) => {
        const retExpr = /\breturn\s+([^;\n}]+)/.exec(b)?.[1]?.trim() ?? "";
        const unwrapped = unwrapOuterParens(retExpr);
        return (
          unwrapped.length > 0 &&
          splitTopLevelOp(unwrapped, "||").length === 1 &&
          !/\|\|/.test(unwrapped) &&
          /^isLoopbackHost\s*\(\s*options\.peerAddress\b/.test(unwrapped)
        );
      },
    );
  if (!desktopCompanionLocked) {
    violations.push(
      `[${GUARD_ID}] desktop companion/gateway.ts and companion/network.ts must block /v0/local/*, restrict HMAC signing to dedicated /v0/me/phone/ on loopback, and bind loopback Host to loopback peerAddress (#1727).`,
    );
  }
}

function verifyProactiveNulAndWebOpenLocks(loaded, violations) {
  // 2a. Proactive AllowsOwnerAction defense-in-depth (#1728)
  const allowsFn = liveGoFn(loaded.proactiveService, "AllowsOwnerAction");
  const allowsCond = /\breturn\s+([^;\n}]+)/.exec(allowsFn)?.[1]?.trim() ?? "";
  const allowsNoOr =
    allowsCond.length > 0 &&
    splitTopLevelOp(unwrapOuterParens(allowsCond), "||").length === 1;
  const allowsConj = splitTopLevelOp(unwrapOuterParens(allowsCond), "&&");
  const allowsDefOk =
    allowsNoOr &&
    allowsConj.some(
      (p) => !/\|\|/.test(p) && /\bauth\.Principal\s*!=\s*nil\b/.test(p),
    ) &&
    allowsConj.some(
      (p) =>
        !/\|\|/.test(p) && /\bauth\.UserArtifactOwnerActorID\s*!=\s*""/.test(p),
    ) &&
    allowsConj.some(
      (p) =>
        !/\|\|/.test(p) &&
        /!\s*auth\.ExternalAttribution\.ExternalNonOwner\b/.test(p),
    );

  const actFn = liveGoFn(loaded.proactiveMandate, "Act");
  const listSubFn = liveGoFn(loaded.proactiveSub, "ListSubscriptionsForAgent");
  const dropSubFn = liveGoFn(loaded.proactiveSub, "DropSubscriptionForAgent");
  const divFn = liveGoFn(
    loaded.proactiveHandlers,
    "recordProactiveShadowDivergence",
  );
  const proactiveEnforced =
    allowsDefOk &&
    hasLiveGoIf(
      actFn,
      (c) => standaloneDisjunct(c, /!\s*AllowsOwnerAction\s*\(\s*auth\s*\)/),
      (b) => /\breturn\b[^;\n]*\bagentauth\.ErrForbidden\b/.test(b),
    ) &&
    hasLiveGoIf(
      listSubFn,
      (c) => standaloneDisjunct(c, /!\s*AllowsOwnerAction\s*\(\s*auth\s*\)/),
      (b) => /\breturn\b[^;\n]*\bagentauth\.ErrForbidden\b/.test(b),
    ) &&
    hasLiveGoIf(
      dropSubFn,
      (c) => standaloneDisjunct(c, /!\s*AllowsOwnerAction\s*\(\s*auth\s*\)/),
      (b) => /\breturn\b[^;\n]*\bagentauth\.ErrForbidden\b/.test(b),
    ) &&
    hasLiveGoIf(
      divFn,
      (c) => {
        const conj = splitTopLevelOp(
          unwrapOuterParens(stripGoInitG61(c)),
          "&&",
        );
        return (
          conj.length === 2 &&
          conj.some((p) => /\berr\s*==\s*nil\b/.test(p)) &&
          conj.some((p) =>
            /!\s*proactive\.AllowsOwnerAction\s*\(\s*auth\s*\)/.test(p),
          )
        );
      },
      (b) => /\berr\s*=\s*agentauth\.ErrForbidden\b/.test(b),
    );
  if (!proactiveEnforced) {
    violations.push(
      `[${GUARD_ID}] proactive/service.go AllowsOwnerAction must deny ExternalNonOwner and be enforced across Act, ListSubscriptionsForAgent, DropSubscriptionForAgent, and recordProactiveShadowDivergence (#1728).`,
    );
  }

  // 2b. middleware_text.go & route wiring (#1729)
  const jsonNulFn = liveGoFn(loaded.middlewareText, "jsonContainsNUL");
  const rejectNulFn = liveGoFn(loaded.middlewareText, "rejectJSONNUL");
  const cursorFn = liveGoFn(loaded.middlewareText, "invalidWorkItemCursor");
  const valCursorFn = liveGoFn(loaded.middlewareText, "validateWorkItemCursor");
  const cursorReturnExpr =
    /\breturn\s+([^;\n}]+)\s*\}\s*$/.exec(cursorFn.trim())?.[1] ?? "";
  const middlewareOk =
    hasLiveGoIf(
      jsonNulFn,
      (c) =>
        standaloneDisjunct(
          c,
          /\bbytes\.IndexByte\s*\(\s*data\s*,\s*0\s*\)\s*>=\s*0\b/,
        ),
      (b) => /\breturn\s+true\b/.test(b),
    ) &&
    hasLiveGoIf(
      jsonNulFn,
      (c) =>
        standaloneDisjunct(
          c,
          /!\s*bytes\.Contains\s*\(\s*data\s*,\s*\[\]byte\s*\(\s*`\\u0000`\s*\)\s*\)/,
        ),
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    hasLiveGoIf(
      jsonNulFn,
      (c) =>
        /\bok\s*&&\s*strings\.ContainsRune\s*\(\s*text\s*,\s*0\s*\)/.test(
          stripGoInitG61(c),
        ),
      (b) => /\breturn\s+true\b/.test(b),
    ) &&
    hasLiveGoIf(
      rejectNulFn,
      (c) => standaloneDisjunct(c, /\bjsonContainsNUL\s*\(\s*data\s*\)/),
      (b) =>
        /\bStatusBadRequest\b/.test(b) &&
        /\bc\.Abort\s*\(\s*\)/.test(b) &&
        /\breturn\b/.test(b),
    ) &&
    /\bbase64\.RawURLEncoding\.DecodeString\s*\(\s*value\s*\)/.test(cursorFn) &&
    !/\breturn\s+false\b/.test(cursorFn) &&
    standaloneDisjunct(cursorReturnExpr, /\berr\s*!=\s*nil\b/) &&
    standaloneDisjunct(
      cursorReturnExpr,
      /\bjsonContainsNUL\s*\(\s*data\s*\)/,
    ) &&
    hasLiveGoIf(
      valCursorFn,
      (c) => standaloneDisjunct(c, /\binvalidWorkItemCursor\s*\(\s*value\s*\)/),
      (b) =>
        /\bStatusBadRequest\b/.test(b) &&
        /\bc\.Abort\s*\(\s*\)/.test(b) &&
        /\breturn\b/.test(b),
    );

  const agentRoutesFn = liveGoFn(loaded.routesAgent, "agentAPIRoutes");
  const publicRoutesFn = liveGoFn(loaded.routesPublic, "publicRoutes");
  const requiredAgentNulPaths = [
    "/api/agent/v1/proactive/shadow-divergences",
    "/api/agent/v1/proactive/subscriptions/list",
    "/api/agent/v1/proactive/subscriptions/drop",
    "/api/agent/v1/work-items/query",
  ];
  const requiredPublicNulPaths = [
    "/v0/tenants/:tenantId/me/pocket-notes/today",
    "/v0/tenants/:tenantId/voice-settings",
    "/v0/voice-captures/:captureSessionId/questions",
    "/v0/web-search/backends/:backend/key",
    "/v0/work-items/:workItemId/subscriptions/:subscriptionId/drop",
  ];
  const requiredCursorPaths = [
    "/v0/rooms/:roomId/work-items",
    "/v0/tenants/:tenantId/work-items",
    "/v0/work-items/:workItemId/comments",
    "/v0/work-items/:workItemId/timeline",
  ];
  const routesWired =
    requiredAgentNulPaths.every((p) =>
      hasRouteCallMiddleware(agentRoutesFn, p, /\ba\.rejectJSONNUL\s*\(/),
    ) &&
    requiredPublicNulPaths.every((p) =>
      hasRouteCallMiddleware(publicRoutesFn, p, /\ba\.rejectJSONNUL\s*\(/),
    ) &&
    requiredCursorPaths.every((p) =>
      hasRouteCallMiddleware(
        publicRoutesFn,
        p,
        /\ba\.validateWorkItemCursor\b/,
      ),
    );
  if (!middlewareOk || !routesWired) {
    violations.push(
      `[${GUARD_ID}] app/middleware_text.go and routes_{agent_api,public}.go must validate JSON NUL bytes and Base64url work-item cursors across all 13 hardened endpoints (#1729).`,
    );
  }

  // 2c. websearch/websearch.go CommandOpen per-host Retry-After prefix (#1729, G61-10)
  const runBackendFn = liveGoFn(loaded.websearch, "runSingleBackend");
  const openIfMatch =
    /\bif\s+request\.Command\s*==\s*CommandOpen\s*&&\s*strings\.TrimSpace\s*\(\s*request\.URL\s*\)\s*!=\s*""\s*\{/.exec(
      runBackendFn,
    );
  const openIfOpenIdx = openIfMatch
    ? runBackendFn.indexOf("{", openIfMatch.index)
    : -1;
  const openIfBlock =
    openIfOpenIdx >= 0
      ? (readBalancedBraces(runBackendFn, openIfOpenIdx) ?? "")
      : "";
  const afterOpenIf =
    openIfOpenIdx >= 0
      ? runBackendFn.slice(openIfOpenIdx + openIfBlock.length)
      : "";
  const openAssignRe =
    /\bguardTarget\s*=\s*outboundguard\.WebSearchTargetPrefix\s*\+\s*"open:"\s*\+\s*norm\b/;
  const openAssignMatch = openAssignRe.exec(openIfBlock);
  const afterAssignInIf = openAssignMatch
    ? openIfBlock.slice(openAssignMatch.index + openAssignMatch[0].length)
    : "";
  const webOpenPrefixOk =
    Boolean(openAssignMatch) &&
    !/\bguardTarget\s*=/.test(afterAssignInIf) &&
    !/\bguardTarget\s*=/.test(afterOpenIf);
  if (!webOpenPrefixOk) {
    violations.push(
      `[${GUARD_ID}] websearch/websearch.go runSingleBackend must prefix CommandOpen guardTarget with outboundguard.WebSearchTargetPrefix + "open:" so single 429s honor Retry-After (#1729).`,
    );
  }
}

function verifyOfflineGraphDeepLinkAndVoiceNullLocks(loaded, violations) {
  // 3a. Personal Wiki Knowledge Graph offline CSP (#1734, G61-8)
  const isStrictOfflineCsp = (policy) =>
    policy.includes("default-src 'none'") &&
    policy.includes("connect-src 'none'") &&
    !/https?:|wss?:|\/\/|(?:\s|^)\*(?:\s|;|$)|cdn\.jsdelivr\.net/i.test(policy);
  const wikiSrc = stripGoSourceComments(loaded.personalWiki);
  const cspVal =
    /\bconst\s+personalWikiGraphCSP\s*=\s*"([^"]+)"/.exec(wikiSrc)?.[1] ?? "";
  const graphHandlerFn = liveGoFn(
    loaded.personalWiki,
    "getPersonalKnowledgeGraphVisualization",
  );
  const cspHeaderCalls = [
    ...graphHandlerFn.matchAll(
      /\bc\.Header\s*\(\s*"Content-Security-Policy"\s*,([^)]+)\)/g,
    ),
  ];
  const serverCspOk =
    isStrictOfflineCsp(cspVal) &&
    cspHeaderCalls.length > 0 &&
    cspHeaderCalls.every((m) => m[1].trim() === "personalWikiGraphCSP");

  const graphPageSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.wikiGraphPage),
  );
  const pagePolicy =
    /\bconst\s+graphPolicy\s*=\s*`([^`]+)`/.exec(graphPageSrc)?.[1] ?? "";
  const pageCspOk =
    isStrictOfflineCsp(pagePolicy) &&
    /sandbox\s*=\s*"allow-scripts"/.test(graphPageSrc) &&
    /referrerPolicy\s*=\s*"no-referrer"/.test(graphPageSrc) &&
    /\$\{graphPolicy\}/.test(graphPageSrc);
  if (!serverCspOk || !pageCspOk) {
    violations.push(
      `[${GUARD_ID}] handlers_personal_wiki.go and wiki-graph-page.tsx must enforce offline-only CSP (default-src 'none', connect-src 'none', zero https:/CDN) with sandboxed no-referrer iframe (#1734).`,
    );
  }

  // 3b. Air-Gap deep link must confirm off/toggle or route to settings, never auto-toggle (#1742)
  const bridgeFn = liveTsFn(loaded.deepLinkBridge, "DeepLinkShellBridge");
  const swMatch = /\bswitch\s*\(\s*event\.kind\s*\)\s*\{/.exec(bridgeFn);
  const swBlock = swMatch
    ? (readBalancedBraces(bridgeFn, bridgeFn.indexOf("{", swMatch.index)) ?? "")
    : "";
  let airgapCase = "";
  const agStart = /\bcase\s+"airgap"\s*:/.exec(swBlock);
  if (agStart) {
    const startIdx = agStart.index + agStart[0].length;
    let depth = 0;
    let endIdx = swBlock.length - 1;
    for (let i = startIdx; i < swBlock.length - 1; i += 1) {
      const ch = swBlock[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      else if (
        depth === 0 &&
        (swBlock.startsWith("case ", i) || swBlock.startsWith("default:", i)) &&
        !/[A-Za-z0-9_$]/.test(swBlock[i - 1] ?? " ")
      ) {
        endIdx = i;
        break;
      }
    }
    airgapCase = swBlock.slice(startIdx, endIdx);
  }
  const airgapConfirmLocked = hasLiveTsIf(
    airgapCase,
    (c) =>
      hasTopLevelDisjunct(
        c,
        (d) => !/&&/.test(d) && /\bevent\.requiresConfirmation\b/.test(d),
      ) &&
      hasTopLevelDisjunct(
        c,
        (d) => !/&&/.test(d) && /\bevent\.action\s*===\s*"off"/.test(d),
      ) &&
      hasTopLevelDisjunct(
        c,
        (d) => !/&&/.test(d) && /\bevent\.action\s*===\s*"toggle"/.test(d),
      ),
    (b) =>
      /\bsetPendingDeepLinkAirgapConfirmation\s*\(/.test(b) &&
      /\breturn\b/.test(b),
  );
  const airgapSafe =
    airgapConfirmLocked &&
    /\bresolveSettingsSectionPath\s*\(\s*tenantId\s*,\s*"airgap"\s*\)/.test(
      airgapCase,
    ) &&
    !/\/v0\/local\/airgap|local\/airgap|\bsetAirgap\b|\btoggleAirgap\b|\bfetch\s*\(|\bXMLHttpRequest\b|\bsendBeacon\b|\bclient\.api\./i.test(
      airgapCase,
    );
  if (!airgapSafe) {
    violations.push(
      `[${GUARD_ID}] local-vaults/deep-link-bridge.tsx must gate Air-Gap off/toggle behind confirmation, route via resolveSettingsSectionPath(tenantId, "airgap"), and never mutate Air-Gap programmatically (#1742).`,
    );
  }

  // 3c. Voice inventory & Jury null-element guards (#1733, G61-9)
  const voiceInvFn = liveTsFn(loaded.voiceInventory, "voiceInventoryItems");
  const filterCallIdx = voiceInvFn.indexOf(".filter(");
  const filterArgs =
    filterCallIdx >= 0
      ? (readBalancedParens(
          voiceInvFn,
          voiceInvFn.indexOf("(", filterCallIdx),
        ) ?? "")
      : "";
  const voiceArrow =
    /^\(\s*(?:\(\s*([A-Za-z_$]\w*)[^)]*\)|([A-Za-z_$]\w*))\s*=>\s*([\s\S]+)\)$/.exec(
      filterArgs.trim(),
    );
  const voiceParam = voiceArrow?.[1] ?? voiceArrow?.[2] ?? "";
  const voiceExpr = unwrapOuterParens((voiceArrow?.[3] ?? "").trim());
  const voiceConj = splitTopLevelOp(voiceExpr, "&&");
  const voiceFilterOk =
    Boolean(voiceParam) &&
    splitTopLevelOp(voiceExpr, "||").length === 1 &&
    voiceConj.every((p) => !/\|\|/.test(p)) &&
    voiceConj.some((p) =>
      new RegExp(
        `\\btypeof\\s+${voiceParam}\\?\\.\\s*id\\s*===\\s*"string"`,
      ).test(p),
    ) &&
    voiceConj.some((p) =>
      new RegExp(`\\b${voiceParam}\\.id\\.length\\s*>\\s*0\\b`).test(p),
    );

  const magiCardFn = liveTsFn(loaded.juryApi, "isMagiReadingCard");
  const someCallIdx = magiCardFn.indexOf(".some(");
  const someArgs =
    someCallIdx >= 0
      ? (readBalancedParens(magiCardFn, magiCardFn.indexOf("(", someCallIdx)) ??
        "")
      : "";
  const magiArrow =
    /^\(\s*(?:\(\s*([A-Za-z_$]\w*)[^)]*\)|([A-Za-z_$]\w*))\s*=>\s*([\s\S]+)\)$/.exec(
      someArgs.trim(),
    );
  const magiParam = magiArrow?.[1] ?? magiArrow?.[2] ?? "";
  const magiExpr = unwrapOuterParens((magiArrow?.[3] ?? "").trim());
  const magiConj = splitTopLevelOp(magiExpr, "&&");
  const magiSomeOk =
    Boolean(magiParam) &&
    splitTopLevelOp(magiExpr, "||").length === 1 &&
    magiConj.every((p) => !/\|\|/.test(p)) &&
    magiConj.some((p) =>
      new RegExp(
        `^(?:Boolean\\s*\\(\\s*${magiParam}\\s*\\)|${magiParam}\\s*!==?\\s*null|${magiParam})$`,
      ).test(unwrapOuterParens(p)),
    ) &&
    magiConj.some((p) =>
      new RegExp(
        `\\bMAGI_PRESET_ID_SET\\.has\\s*\\(\\s*${magiParam}\\.persona_id\\s*\\)`,
      ).test(p),
    );

  if (!voiceFilterOk || !magiSomeOk) {
    violations.push(
      `[${GUARD_ID}] voice-inventory.ts and local-jury/jury-api.ts must preserve null-safe entry filtering before reading entry.id / juror.persona_id (#1733).`,
    );
  }
}

export function checkRound45CompanionHmacNulOfflineLock(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const { missing, loaded } = loadSourceFiles(repoRoot, GUARD_ID, FILES);
  const violations = [...missing];
  if (missing.length === 0) {
    verifyCompanionHmacAndLocalDisplayLocks(loaded, violations);
    verifyProactiveNulAndWebOpenLocks(loaded, violations);
    verifyOfflineGraphDeepLinkAndVoiceNullLocks(loaded, violations);
  }
  return {
    id: GUARD_ID,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(FILES),
      violationCount: violations.length,
    },
    violations,
    ratchetDownCandidates: [],
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkRound45CompanionHmacNulOfflineLock();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
