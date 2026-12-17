#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchet for Guard 61 (Round 45 security & reliability lock, PRs #1736, #1737, #1738, #1742):
// - Companion HMAC-SHA256 & localDisplay Mesh/Proxy Isolation (#1727 — PR #1738):
//   * handlers_mobile_phones.go companionIdentity enforces loopback, no X-Linger-Mesh-Forwarded, +-60s timestamp window, HMAC-SHA256 + hmac.Equal, and callingPhone PHONE_ONLY 403
//   * feature_network_activity.go localDisplay rejects Forwarded, X-Linger-Mesh-Forwarded, X-Linger-Remote-Forwarded, x-linger-companion-*, non-loopback XFF/Real-IP/Forwarded-Host, and cross-site
//   * companion/gateway.ts blocks /v0/local/*, limits HMAC signing to dedicated /v0/me/phone/ on loopback; companion/network.ts binds loopback Host strictly to loopback peerAddress
// - Proactive Owner Defense-in-Depth, NUL-Byte Validation & web/open 429 Breaker (#1728, #1729 — PR #1737):
//   * proactive/service.go AllowsOwnerAction enforces Principal != nil, UserArtifactOwnerActorID != "", and !ExternalNonOwner; enforced in mandate.go, subscription.go, and handlers_proactive_rules.go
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

function verifyCompanionHmacAndLocalDisplayLocks(loaded, violations) {
  // 1a. handlers_mobile_phones.go
  const compFn = liveGoFn(loaded.mobilePhones, "companionIdentity");
  const callingFn = liveGoFn(loaded.mobilePhones, "callingPhone");
  const compHmacLocked =
    hasLiveGoIf(
      compFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) => !/&&/.test(d) && /!\s*isLoopbackRemoteAddr\s*\(/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /\blen\s*\(\s*r\.Header\.Values\s*\(\s*"X-Linger-Mesh-Forwarded"\s*\)\s*\)\s*!=\s*0\b/.test(
              d,
            ),
        ),
      (b) => /\breturn\b[^;\n]*\bfalse\b/.test(b),
    ) &&
    hasLiveGoIf(
      compFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /\bseconds\s*<\s*now\.Unix\s*\(\s*\)\s*-\s*60\b/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /\bseconds\s*>\s*now\.Unix\s*\(\s*\)\s*\+\s*60\b/.test(d),
        ),
      (b) => /\breturn\b[^;\n]*\bfalse\b/.test(b),
    ) &&
    /\bhmac\.New\s*\(\s*sha256\.New\s*,\s*key\s*\)/.test(compFn) &&
    /"linger-companion-v1"/.test(compFn) &&
    hasLiveGoIf(
      compFn,
      (c) =>
        /!\s*hmac\.Equal\s*\(\s*signature\s*,\s*mac\.Sum\s*\(\s*nil\s*\)\s*\)/.test(
          c,
        ),
      (b) => /\breturn\b[^;\n]*\bfalse\b/.test(b),
    ) &&
    hasLiveGoIf(
      callingFn,
      (c) =>
        /\berrors\.Is\s*\(\s*err\s*,\s*pairedphone\.ErrNotFound\s*\)/.test(c),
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
        hasTopLevelDisjunct(
          c,
          (d) => !/&&/.test(d) && /!\s*isLoopbackRemoteAddr\s*\(/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) => !/&&/.test(d) && /!\s*host\s*\(\s*r\.Host\s*\)/.test(d),
        ),
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    /"X-Forwarded-For"/.test(localFn) &&
    /"X-Real-IP"/.test(localFn) &&
    /"X-Forwarded-Host"/.test(localFn) &&
    /"Forwarded"/.test(localFn) &&
    /"X-Linger-Mesh-Forwarded"/.test(localFn) &&
    /"X-Linger-Remote-Forwarded"/.test(localFn) &&
    hasLiveGoIf(
      localFn,
      (c) =>
        /\bstrings\.HasPrefix\s*\(\s*strings\.ToLower\s*\(\s*name\s*\)\s*,\s*"x-linger-companion-"\s*\)/.test(
          c,
        ),
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    /\breturn\s+r\.Header\.Get\s*\(\s*"Sec-Fetch-Site"\s*\)\s*!=\s*"cross-site"/.test(
      localFn,
    );
  if (!localDisplayLocked) {
    violations.push(
      `[${GUARD_ID}] app/feature_network_activity.go localDisplay must reject non-loopback peers/hops, Forwarded/Mesh/Remote markers, x-linger-companion-* headers, and cross-site fetches (#1727).`,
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
    /pathname\.startsWith\s*\(\s*"\/v0\/me\/phone\/"\s*\)\s*&&\s*session\.session_mode\s*===\s*"dedicated"\s*&&\s*isLoopbackHost\s*\(/.test(
      gatewaySrc,
    ) &&
    hasLiveTsIf(
      proxyReqFn,
      (c) => /^\s*signingKey\s*$/.test(c),
      (b) =>
        /\bcreateHmac\s*\(\s*"sha256"\s*,\s*signingKey\s*,?\s*\)/.test(b) &&
        /"linger-companion-v1"/.test(b),
    ) &&
    hasLiveTsIf(
      allowedHostFn,
      (c) => /\bisLoopbackHost\s*\(\s*bareHost\s*\)/.test(c),
      (b) => /\breturn\s+isLoopbackHost\s*\(\s*options\.peerAddress\b/.test(b),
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
  const allowsCond = /\breturn\s+([^;\n}]+)/.exec(allowsFn)?.[1] ?? "";
  const allowsConj = splitTopLevelOp(unwrapOuterParens(allowsCond), "&&");
  const allowsDefOk =
    allowsConj.some((p) => /\bauth\.Principal\s*!=\s*nil\b/.test(p)) &&
    allowsConj.some((p) =>
      /\bauth\.UserArtifactOwnerActorID\s*!=\s*""/.test(p),
    ) &&
    allowsConj.some((p) =>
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
      (c) => /!\s*AllowsOwnerAction\s*\(\s*auth\s*\)/.test(c),
      (b) => /\breturn\b[^;\n]*\bagentauth\.ErrForbidden\b/.test(b),
    ) &&
    hasLiveGoIf(
      listSubFn,
      (c) => /!\s*AllowsOwnerAction\s*\(\s*auth\s*\)/.test(c),
      (b) => /\breturn\b[^;\n]*\bagentauth\.ErrForbidden\b/.test(b),
    ) &&
    hasLiveGoIf(
      dropSubFn,
      (c) => /!\s*AllowsOwnerAction\s*\(\s*auth\s*\)/.test(c),
      (b) => /\breturn\b[^;\n]*\bagentauth\.ErrForbidden\b/.test(b),
    ) &&
    hasLiveGoIf(
      divFn,
      (c) => /!\s*proactive\.AllowsOwnerAction\s*\(\s*auth\s*\)/.test(c),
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
  const middlewareOk =
    hasLiveGoIf(
      jsonNulFn,
      (c) => /\bbytes\.IndexByte\s*\(\s*data\s*,\s*0\s*\)\s*>=\s*0\b/.test(c),
      (b) => /\breturn\s+true\b/.test(b),
    ) &&
    /`\\u0000`/.test(jsonNulFn) &&
    /\bstrings\.ContainsRune\s*\(\s*text\s*,\s*0\s*\)/.test(jsonNulFn) &&
    hasLiveGoIf(
      rejectNulFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) => !/&&/.test(d) && /\bjsonContainsNUL\s*\(\s*data\s*\)/.test(d),
        ),
      (b) =>
        /\bStatusBadRequest\b/.test(b) &&
        /\bc\.Abort\s*\(\s*\)/.test(b) &&
        /\breturn\b/.test(b),
    ) &&
    /\bbase64\.RawURLEncoding\.DecodeString\s*\(\s*value\s*\)/.test(cursorFn) &&
    /\bjsonContainsNUL\s*\(\s*data\s*\)/.test(cursorFn) &&
    hasLiveGoIf(
      valCursorFn,
      (c) => /\binvalidWorkItemCursor\s*\(\s*value\s*\)/.test(c),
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
  const hasRouteMiddleware = (src, routePath, mwRe) =>
    src
      .split("\n")
      .some((line) => line.includes(`"${routePath}"`) && mwRe.test(line));
  const routesWired =
    requiredAgentNulPaths.every((p) =>
      hasRouteMiddleware(agentRoutesFn, p, /\ba\.rejectJSONNUL\s*\(/),
    ) &&
    requiredPublicNulPaths.every((p) =>
      hasRouteMiddleware(publicRoutesFn, p, /\ba\.rejectJSONNUL\s*\(/),
    ) &&
    requiredCursorPaths.every((p) =>
      hasRouteMiddleware(publicRoutesFn, p, /\ba\.validateWorkItemCursor\b/),
    );
  if (!middlewareOk || !routesWired) {
    violations.push(
      `[${GUARD_ID}] app/middleware_text.go and routes_{agent_api,public}.go must validate JSON NUL bytes and Base64url work-item cursors across all 13 hardened endpoints (#1729).`,
    );
  }

  // 2c. websearch/websearch.go CommandOpen per-host Retry-After prefix (#1729)
  const runBackendFn = liveGoFn(loaded.websearch, "runSingleBackend");
  const webOpenPrefixOk = hasLiveGoIf(
    runBackendFn,
    (c) => /\brequest\.Command\s*==\s*CommandOpen\b/.test(c),
    (b) =>
      /\bguardTarget\s*=\s*outboundguard\.WebSearchTargetPrefix\s*\+\s*"open:"\s*\+\s*norm\b/.test(
        b,
      ),
  );
  if (!webOpenPrefixOk) {
    violations.push(
      `[${GUARD_ID}] websearch/websearch.go runSingleBackend must prefix CommandOpen guardTarget with outboundguard.WebSearchTargetPrefix + "open:" so single 429s honor Retry-After (#1729).`,
    );
  }
}

function verifyOfflineGraphDeepLinkAndVoiceNullLocks(loaded, violations) {
  // 3a. Personal Wiki Knowledge Graph offline CSP (#1734)
  const wikiSrc = stripGoSourceComments(loaded.personalWiki);
  const cspVal =
    /\bconst\s+personalWikiGraphCSP\s*=\s*"([^"]+)"/.exec(wikiSrc)?.[1] ?? "";
  const graphHandlerFn = liveGoFn(
    loaded.personalWiki,
    "getPersonalKnowledgeGraphVisualization",
  );
  const serverCspOk =
    cspVal.includes("default-src 'none'") &&
    cspVal.includes("connect-src 'none'") &&
    !/https?:|cdn\.jsdelivr\.net/i.test(cspVal) &&
    /\bc\.Header\s*\(\s*"Content-Security-Policy"\s*,\s*personalWikiGraphCSP\s*\)/.test(
      graphHandlerFn,
    );

  const graphPageSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.wikiGraphPage),
  );
  const pagePolicy =
    /\bconst\s+graphPolicy\s*=\s*`([^`]+)`/.exec(graphPageSrc)?.[1] ?? "";
  const pageCspOk =
    pagePolicy.includes("default-src 'none'") &&
    pagePolicy.includes("connect-src 'none'") &&
    !/https?:|cdn\.jsdelivr\.net/i.test(pagePolicy) &&
    /sandbox\s*=\s*"allow-scripts"/.test(graphPageSrc) &&
    /referrerPolicy\s*=\s*"no-referrer"/.test(graphPageSrc) &&
    /\$\{graphPolicy\}/.test(graphPageSrc);
  if (!serverCspOk || !pageCspOk) {
    violations.push(
      `[${GUARD_ID}] handlers_personal_wiki.go and wiki-graph-page.tsx must enforce offline-only CSP (default-src 'none', connect-src 'none', zero https:/CDN) with sandboxed no-referrer iframe (#1734).`,
    );
  }

  // 3b. Air-Gap deep link must route to settings, never auto-toggle (#1742)
  const bridgeFn = liveTsFn(loaded.deepLinkBridge, "DeepLinkShellBridge");
  const airgapCase =
    /\bcase\s+"airgap"\s*:([\s\S]*?)\bcase\s+"agent"\s*:/.exec(bridgeFn)?.[1] ??
    "";
  const airgapSafe =
    /\bresolveSettingsSectionPath\s*\(\s*tenantId\s*,\s*"airgap"\s*\)/.test(
      airgapCase,
    ) &&
    !/\/v0\/local\/airgap|\bsetAirgap\b|\btoggleAirgap\b/i.test(airgapCase);
  if (!airgapSafe) {
    violations.push(
      `[${GUARD_ID}] local-vaults/deep-link-bridge.tsx must route Air-Gap deep links via resolveSettingsSectionPath(tenantId, "airgap") and never toggle Air-Gap programmatically (#1742).`,
    );
  }

  // 3c. Voice inventory & Jury null-element guards (#1733)
  const voiceInvFn = liveTsFn(loaded.voiceInventory, "voiceInventoryItems");
  const magiCardFn = liveTsFn(loaded.juryApi, "isMagiReadingCard");
  const nullGuardsOk =
    /\btypeof\s+entry\?\.\s*id\s*===\s*"string"/.test(voiceInvFn) &&
    /\bBoolean\s*\(\s*juror\s*\)\s*&&/.test(magiCardFn);
  if (!nullGuardsOk) {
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
