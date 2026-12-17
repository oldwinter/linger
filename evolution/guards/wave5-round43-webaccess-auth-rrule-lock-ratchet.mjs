#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchet for Guard 59 (Round 43 security & correctness lock, PRs #1718, #1719, #1720, #1722):
// - Local-Daemon WebAccess Air-Gap, Public Proxy & Free Search SSRF (#1706 — PR #1720):
//   * public_proxy.go enforces airgap onlineContext, peer authorization, web-only ports (80/443), publicOnlyDialContext, Proxy: nil, and airgap.OnChange disconnect
//   * free_sources.go wraps transport with onlineTransport + non-redirecting CheckRedirect (ErrUseLastResponse) and enforces onlineContext in Search
//   * network.go requireOnline checks airgap.Enabled() returning airgap.ErrBlocked; onlineTransport.RoundTrip enforces requireOnline
// - Local-Daemon CH4 Logged-In Window, Bridge Air-Gap & Budget Caps (#1707 — PR #1720):
//   * login_window.go preserves run tokens without bootstrap swap, verifies tenant/agent/domain, rejects ExternalNonOwner/read_only_sweep claims,
//     reserves budget BEFORE ReadWindow, and enforces windowTarget exact URL match
//   * bridge.go authenticate enforces onlineContext on POST; budgets.go bounds tracked tasks (maxTrackedTasks) and clears taskUsed on day rollover
// - Chrome Extension CDP & Owned-Tab Isolation (#1711 — PR #1720):
//   * cdp-policy.ts blocks Fetch. and Network.*Interception, enforces boolean autoAttach + flatten:true + iframe/worker filter allowlist
//   * client-session.ts appends { exclude: true } catch-all to Target.setAutoAttach; owned-tab.ts gates sendCommand on #attached and drops Fetch./*ExtraInfo events
// - TeamHub CLI Web Daemon Client Fencing & Bridge Config (#1711 — PR #1720):
//   * web-daemon-client.ts fences page/search output with wrapUntrustedData + generateFenceNonce, opens bridge config with O_RDONLY | O_NOFOLLOW + 0o600 + loopback check
// - TeamHub Web Search Auth, IDN/Homograph Rejection & Routine Source-Failure Lock (#1708, #1709, #1688 — PR #1719):
//   * contract_server_agent_web_search.go separates sponsor-only web actions, requires SponsorActorID, and gates fallback on !ExternalNonOwner && !IsReadOnlySweep
//   * feature_web_search.go enforces deployment owner or enterprise admin+capability across all 5 mutating handlers
//   * decision_web_site_auth.go rejects control chars, non-ASCII, xn-- punycode, IPs, private hosts, and non-ICANN TLDs
//   * event_upgrade.go ReportSourceFailure enforces creator/template check unconditionally (not gated by bound &&)
// - RRULE Filtered Hourly Bounds, Mobile Span Parity, Wiki Links & Basic Auth Redaction (#1712, #1710, #1713 — PRs #1722, #1718):
//   * rrule_advance.go bounds filtered hourly day/slot scans; corebridge & Android enforce frequency-specific COUNT/INTERVAL span limits
//   * wiki-document-links.ts rejects backslashes/control chars and // network paths; routine-dialog-helpers.ts delegates to redactProvisioningSecrets (Basic auth)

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
import { readTsFunctionBlock as extractTsFnG59 } from "./wave2-desktop-companion-idor-ratchet.mjs";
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

const GUARD_ID = "round43-webaccess-auth-rrule-lock";

const FILES = {
  publicProxy: path.posix.join(
    "apps/computer/local-daemon/internal/linger/webaccess",
    "public_proxy.go",
  ),
  freeSources: path.posix.join(
    "apps/computer/local-daemon/internal/linger/webaccess",
    "free_sources.go",
  ),
  network: path.posix.join(
    "apps/computer/local-daemon/internal/linger/webaccess",
    "network.go",
  ),
  loginWindow: path.posix.join(
    "apps/computer/local-daemon/internal/linger/webaccess",
    "login_window.go",
  ),
  bridge: path.posix.join(
    "apps/computer/local-daemon/internal/linger/webaccess",
    "bridge.go",
  ),
  budgets: path.posix.join(
    "apps/computer/local-daemon/internal/linger/webaccess",
    "budgets.go",
  ),
  cdpPolicy: path.posix.join("apps/chrome-extension/src", "cdp-policy.ts"),
  clientSession: path.posix.join(
    "apps/chrome-extension/src",
    "client-session.ts",
  ),
  ownedTab: path.posix.join("apps/chrome-extension/src", "owned-tab.ts"),
  webDaemonClient: path.posix.join(
    "apps/teamhub-cli/src",
    "web-daemon-client.ts",
  ),
  agentWebSearch: path.posix.join(
    "apps/teamhub/internal/app",
    "contract_server_agent_web_search.go",
  ),
  featureWebSearch: path.posix.join(
    "apps/teamhub/internal/app",
    "feature_web_search.go",
  ),
  webSiteAuth: path.posix.join(
    "apps/teamhub/internal/typedcard",
    "decision_web_site_auth.go",
  ),
  eventUpgrade: path.posix.join(
    "apps/teamhub/internal/reminder",
    "event_upgrade.go",
  ),
  rruleAdvance: path.posix.join(
    "apps/teamhub/internal/reminder",
    "rrule_advance.go",
  ),
  corebridgeRoutine: path.posix.join(
    "mobile/corebridge",
    "work_routine_actions.go",
  ),
  androidRRule: path.posix.join(
    "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core",
    "WorkRoutineP2Models.kt",
  ),
  wikiLinks: path.posix.join(
    "apps/web/src/features/wiki",
    "wiki-document-links.ts",
  ),
  routineDialogHelpers: path.posix.join(
    "apps/web/src/features/rooms/task-sidebar",
    "routine-dialog-helpers.ts",
  ),
  routineEventRules: path.posix.join(
    "apps/web/src/features/rooms/task-sidebar",
    "routine-event-rules.ts",
  ),
};

function liveGoFn(src, name) {
  const fn = readGoFnBlock(stripGoSourceComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function liveTsFn(src, name) {
  const fn = extractTsFnG59(stripCStyleComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function liveTsMethod(src, name) {
  const fn = readTsMethodBlock(stripCStyleComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function hasWebPortOnlyCheck(cond) {
  const exprOnly = splitTopLevelOp(cond, ";").at(-1) ?? cond;
  const portClause = (expr) => {
    const conj = splitTopLevelOp(unwrapOuterParens(expr), "&&");
    return (
      conj.some((p) => /\bport\s*!=\s*"80"/.test(p)) &&
      conj.some((p) => /\bport\s*!=\s*"443"/.test(p))
    );
  };
  return (
    portClause(exprOnly) || hasTopLevelDisjunct(exprOnly, (d) => portClause(d))
  );
}

function verifyWebAccessNetworkAndProxyLocks(loaded, violations) {
  // 1a. public_proxy.go
  const proxySrc = loaded.publicProxy;
  const startFn = liveGoFn(proxySrc, "startProxyWithPeerCheck");
  const serveFn = liveGoFn(proxySrc, "ServeHTTP");
  const connectFn = liveGoFn(proxySrc, "handleConnect");
  const httpFn = liveGoFn(proxySrc, "handleHTTP");

  const onChangeMatch =
    /\bairgap\.OnChange\s*\(\s*func\s*\(\s*([A-Za-z_]\w*)\s+bool\s*\)\s*\{/.exec(
      startFn,
    );
  const onChangeParam = onChangeMatch?.[1] ?? "";
  const onChangeBody = onChangeMatch
    ? (readBalancedBraces(
        startFn,
        onChangeMatch.index + onChangeMatch[0].length - 1,
      ) ?? "")
    : "";
  const onChangeDisconnectsWhenEnabled =
    Boolean(onChangeParam) &&
    hasLiveGoIf(
      stripDeadFalseBranches(onChangeBody),
      (c) =>
        new RegExp(`^\\s*${onChangeParam}\\s*$`).test(unwrapOuterParens(c)),
      (b) => /\bp\.disconnect\s*\(/.test(b),
    );
  const proxyMutatedAfterInit = /\.Proxy\s*=\s*(?!nil\b)/.test(startFn);
  const startLocked =
    /\bProxy\s*:\s*nil\b/.test(startFn) &&
    !proxyMutatedAfterInit &&
    /\bDialContext\s*:\s*publicOnlyDialContext\s*\(/.test(startFn) &&
    onChangeDisconnectsWhenEnabled;
  if (!startLocked) {
    violations.push(
      `[${GUARD_ID}] webaccess/public_proxy.go startProxyWithPeerCheck must keep Proxy: nil unmodified, set DialContext: publicOnlyDialContext, and disconnect when airgap.OnChange(enabled) is true (#1706).`,
    );
  }

  const serveOnlineIdx = serveFn.search(/\bonlineContext\s*\(/);
  const serveAuthIdx = serveFn.search(/!\s*p\.authorize\s*\(\s*r\s*\)/);
  const serveDispatchIdx = serveFn.search(
    /\bp\.(?:handleConnect|handleHTTP)\s*\(/,
  );
  const serveLocked =
    serveOnlineIdx >= 0 &&
    serveAuthIdx > serveOnlineIdx &&
    serveDispatchIdx > serveAuthIdx &&
    hasLiveGoIf(
      serveFn,
      (c) =>
        hasTopLevelDisjunct(
          splitTopLevelOp(c, ";").at(-1) ?? c,
          (d) => !/&&/.test(d) && /\berr\s*!=\s*nil\b/.test(d),
        ),
      (b) => /\bStatusForbidden\b/.test(b) && /\breturn\b/.test(b),
    ) &&
    hasLiveGoIf(
      serveFn,
      (c) =>
        hasTopLevelDisjunct(
          splitTopLevelOp(c, ";").at(-1) ?? c,
          (d) => !/&&/.test(d) && /^!\s*p\.authorize\s*\(\s*r\s*\)$/.test(d),
        ),
      (b) => /\bStatusForbidden\b/.test(b) && /\breturn\b/.test(b),
    );
  if (!serveLocked) {
    violations.push(
      `[${GUARD_ID}] webaccess/public_proxy.go ServeHTTP must enforce air-gap onlineContext and peer authorization (403) before dispatching CONNECT/HTTP (#1706).`,
    );
  }

  const connectLocked =
    /\bnet\.SplitHostPort\s*\(/.test(connectFn) &&
    hasLiveGoIf(
      connectFn,
      (c) => hasWebPortOnlyCheck(c),
      (b) => /\bStatusForbidden\b/.test(b) && /\breturn\b/.test(b),
    );
  const httpLocked =
    hasLiveGoIf(
      httpFn,
      (c) => hasWebPortOnlyCheck(c),
      (b) => /\bStatusForbidden\b/.test(b) && /\breturn\b/.test(b),
    ) &&
    hasLiveGoIf(
      httpFn,
      (c) => /\btargetURL\.User\s*!=\s*nil\b/.test(c),
      (b) => /\bStatusBadRequest\b/.test(b) && /\breturn\b/.test(b),
    );
  if (!connectLocked || !httpLocked) {
    violations.push(
      `[${GUARD_ID}] webaccess/public_proxy.go handleConnect and handleHTTP must restrict ports strictly to 80/443 and reject embedded URL credentials (#1706).`,
    );
  }

  // 1b. free_sources.go & network.go
  const freeNewFn = liveGoFn(loaded.freeSources, "NewFreeSearchRunner");
  const freeSearchFn = liveGoFn(loaded.freeSources, "Search");
  const freeLocked =
    /\bpublicOnlyDialContext\s*\(/.test(freeNewFn) &&
    /\bonlineTransport\s*\{/.test(freeNewFn) &&
    /\bCheckRedirect\s*=\s*func\s*\([^)]*\)\s*error\s*\{[^}]*\breturn\s+http\.ErrUseLastResponse\b/.test(
      freeNewFn,
    ) &&
    /\bonlineContext\s*\(/.test(freeSearchFn) &&
    hasLiveGoIf(
      freeSearchFn,
      (c) => /\berr\s*!=\s*nil\b/.test(c),
      (b) => /\breturn\s+EngineSearchOutcome\b/.test(b),
    );
  const reqOnlineFn = liveGoFn(loaded.network, "requireOnline");
  const roundTripFn = liveGoFn(loaded.network, "RoundTrip");
  const networkLocked =
    hasLiveGoIf(
      reqOnlineFn,
      (c) => /\bairgap\.Enabled\s*\(\s*\)/.test(c),
      (b) => /\breturn\s+airgap\.ErrBlocked\b/.test(b),
    ) &&
    hasLiveGoIf(
      roundTripFn,
      (c) => /\brequireOnline\s*\(/.test(c) && /\berr\s*!=\s*nil\b/.test(c),
      (b) => /\breturn\s+nil\s*,\s*err\b/.test(b),
    );
  if (!freeLocked || !networkLocked) {
    violations.push(
      `[${GUARD_ID}] webaccess/free_sources.go and network.go must enforce onlineTransport, air-gap fail-closed checks, and non-redirecting ErrUseLastResponse (#1706).`,
    );
  }
}

function verifySignedInWindowBridgeAndBudgetLocks(loaded, violations) {
  const loginSrc = loaded.loginWindow;
  const authCtorFn = liveGoFn(loginSrc, "NewTeamHubSiteAuthorizer");
  const lookupFn = liveGoFn(loginSrc, "lookupVerifiedCredential");
  const verifyFn = liveGoFn(loginSrc, "Verify");
  const taskKeyFn = liveGoFn(loginSrc, "verifiedTaskKey");
  const openFn = liveGoFn(loginSrc, "Open");

  const authLocked =
    /\bCheckRedirect\s*=\s*func\s*\([^)]*\)\s*error\s*\{[^}]*\breturn\s+http\.ErrUseLastResponse\b/.test(
      authCtorFn,
    ) &&
    /\bonlineTransport\s*\{/.test(authCtorFn) &&
    hasLiveGoIf(
      lookupFn,
      (c) => /\bclicredential\.ValidRunToken\s*\(\s*agentToken\s*\)/.test(c),
      (b) => /\breturn\b[^;\n]*\bagentToken\s*,\s*nil\b/.test(b),
    ) &&
    hasLiveGoIf(
      lookupFn,
      (c) => /\bsubtle\.ConstantTimeCompare\s*\(/.test(c),
      (b) => /\breturn\b[^;\n]*\bErrSiteNotAuthorized\b/.test(b),
    ) &&
    hasLiveGoIf(
      verifyFn,
      (c) =>
        hasTopLevelDisjunct(
          splitTopLevelOp(c, ";").at(-1) ?? c,
          (d) => !/&&/.test(d) && /^decoded\.TenantID\s*!=\s*tenantID$/.test(d),
        ),
      (b) => /\breturn\b[^;\n]*\bErrSiteNotAuthorized\b/.test(b),
    ) &&
    hasLiveGoIf(
      verifyFn,
      (c) =>
        hasTopLevelDisjunct(
          splitTopLevelOp(c, ";").at(-1) ?? c,
          (d) => !/&&/.test(d) && /^decoded\.AgentID\s*!=\s*agentID$/.test(d),
        ),
      (b) => /\breturn\b[^;\n]*\bErrSiteNotAuthorized\b/.test(b),
    ) &&
    hasLiveGoIf(
      verifyFn,
      (c) =>
        hasTopLevelDisjunct(
          splitTopLevelOp(c, ";").at(-1) ?? c,
          (d) =>
            !/&&/.test(d) &&
            /^domain\s*!=\s*registrableDomainOfURL\s*\(\s*targetURL\s*\)$/.test(
              d,
            ),
        ),
      (b) => /\breturn\b[^;\n]*\bErrSiteNotAuthorized\b/.test(b),
    );
  if (!authLocked) {
    violations.push(
      `[${GUARD_ID}] webaccess/login_window.go TeamHubSiteAuthorizer must preserve run tokens without bootstrap swap, block redirects, and verify tenant/agent/domain (#1707).`,
    );
  }

  const taskKeyLocked = hasLiveGoIf(
    taskKeyFn,
    (c) =>
      hasTopLevelDisjunct(
        c,
        (d) => !/&&/.test(d) && /\bclaims\.ExternalNonOwner\b/.test(d),
      ) &&
      hasTopLevelDisjunct(
        c,
        (d) =>
          !/&&/.test(d) &&
          /\bclaims\.PolicyMode\s*==\s*"read_only_sweep"/.test(d),
      ) &&
      hasTopLevelDisjunct(
        c,
        (d) =>
          !/&&/.test(d) && /\bclaims\.TenantID\s*!=\s*req\.TenantID\b/.test(d),
      ) &&
      hasTopLevelDisjunct(
        c,
        (d) =>
          !/&&/.test(d) && /\bclaims\.AgentID\s*!=\s*req\.AgentID\b/.test(d),
      ),
    (b) => /\breturn\s+""\s*,\s*ErrSiteNotAuthorized\b/.test(b),
  );
  const readWinIdx = openFn.search(/\bReadWindow\s*\(/);
  const preReadSlice = readWinIdx >= 0 ? openFn.slice(0, readWinIdx) : "";
  const consumeMatch =
    /\b[A-Za-z_]\w*\s*,\s*[A-Za-z_]\w*\s*,\s*([A-Za-z_]\w*)\s*:?=\s*[^\n;]*\bBudgets\.Consume\s*\(/.exec(
      preReadSlice,
    );
  const consumeErrVar = consumeMatch?.[1] ?? "";
  const afterConsumeBeforeRead =
    consumeMatch && consumeErrVar && consumeErrVar !== "_"
      ? preReadSlice.slice(consumeMatch.index + consumeMatch[0].length)
      : "";
  const consumeErrChecked =
    Boolean(afterConsumeBeforeRead) &&
    hasLiveGoIf(
      afterConsumeBeforeRead,
      (c) =>
        hasTopLevelDisjunct(
          splitTopLevelOp(c, ";").at(-1) ?? c,
          (d) =>
            !/&&/.test(d) &&
            new RegExp(`^${consumeErrVar}\\s*!=\\s*nil$`).test(d),
        ),
      (b) => /\breturn\b/.test(b),
    );
  const openLocked =
    consumeErrChecked &&
    hasLiveGoIf(
      openFn,
      (c) => /\brequireOnline\s*\(/.test(c) && /\berr\s*!=\s*nil\b/.test(c),
      (b) => /\breturn\s+LoginOpenResponse\{\}\s*,\s*err\b/.test(b),
    ) &&
    hasLiveGoIf(
      openFn,
      (c) => hasWebPortOnlyCheck(c),
      (b) => /\breturn\s+LoginOpenResponse\{\}\s*,\s*ErrInvalidURL\b/.test(b),
    ) &&
    hasLiveGoIf(
      openFn,
      (c) =>
        /\bwindowTarget\s*\(\s*req\.URL\s*\)\s*!=\s*windowTarget\s*\(\s*finalURL\s*\)/.test(
          c,
        ),
      (b) => /\breturn\b[^;\n]*\bErrSiteNotAuthorized\b/.test(b),
    );
  if (!taskKeyLocked || !openLocked) {
    violations.push(
      `[${GUARD_ID}] webaccess/login_window.go must reject tainted/sweep run claims, reserve budget BEFORE ReadWindow, restrict ports 80/443, and enforce windowTarget URL equality (#1707).`,
    );
  }

  // 2b. bridge.go & budgets.go
  const bridgeAuthFn = liveGoFn(loaded.bridge, "authenticate");
  const bridgeLocked = hasLiveGoIf(
    bridgeAuthFn,
    (c) => /\br\.Method\s*==\s*http\.MethodPost\b/.test(c),
    (b) =>
      /\bonlineContext\s*\(/.test(b) &&
      hasLiveGoIf(
        b,
        (ec) => /\berr\s*!=\s*nil\b/.test(ec),
        (eb) =>
          /\bwriteClassifiedBridgeError\s*\(/.test(eb) && /\breturn\b/.test(eb),
      ),
  );
  const consumeFn = liveGoFn(loaded.budgets, "Consume");
  const loadDayFn = liveGoFn(loaded.budgets, "loadDayLocked");
  const budgetsLocked =
    hasLiveGoIf(
      consumeFn,
      (c) => /\blen\s*\(\s*t\.taskUsed\s*\)\s*>=\s*maxTrackedTasks\b/.test(c),
      (b) => /\breturn\b[^;\n]*\bErrSiteBudgetExceeded\b/.test(b),
    ) &&
    hasLiveGoIf(
      loadDayFn,
      (c) => /\bt\.dayState\.Day\s*!=\s*today\b/.test(c),
      (b) => /\bclear\s*\(\s*t\.taskUsed\s*\)/.test(b),
    );
  if (!bridgeLocked || !budgetsLocked) {
    violations.push(
      `[${GUARD_ID}] webaccess/bridge.go must enforce onlineContext on POST and budgets.go must enforce maxTrackedTasks + day rollover clear (#1706, #1707).`,
    );
  }
}

function verifyExtensionCdpAndCliFencingLocks(loaded, violations) {
  // 3a. Chrome Extension cdp-policy.ts, client-session.ts, owned-tab.ts
  const cdpSrc = loaded.cdpPolicy;
  const assertCdpFn = liveTsFn(cdpSrc, "assertAllowedCdpMethod");
  const blockedMethodsBlock =
    /const\s+BLOCKED_CDP_METHODS\b[\s\S]*?new\s+Set\s*\(\s*\[([\s\S]*?)\]\s*\)/.exec(
      cdpSrc,
    )?.[1] ?? "";
  const blockedDomainsBlock =
    /const\s+BLOCKED_CDP_DOMAINS\b[\s\S]*?=\s*\[([\s\S]*?)\]/.exec(
      cdpSrc,
    )?.[1] ?? "";
  const cdpPolicyLocked =
    /"Network\.setRequestInterception"/.test(blockedMethodsBlock) &&
    /"Network\.continueInterceptedRequest"/.test(blockedMethodsBlock) &&
    /"Fetch\."/.test(blockedDomainsBlock) &&
    /\bBLOCKED_CDP_METHODS_LOWER\b[\s\S]*?\bBLOCKED_CDP_METHODS\b/.test(
      cdpSrc,
    ) &&
    /\bBLOCKED_CDP_DOMAINS_LOWER\b[\s\S]*?\bBLOCKED_CDP_DOMAINS\b/.test(
      cdpSrc,
    ) &&
    hasLiveTsIf(
      assertCdpFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /\bBLOCKED_CDP_METHODS_LOWER\.has\s*\(\s*normalizedMethod\s*\)/.test(
              d,
            ),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /\bBLOCKED_CDP_DOMAINS_LOWER\.some\s*\([\s\S]*?normalizedMethod\.startsWith\s*\(/.test(
              d,
            ),
        ),
      (b) => /\bthrow\s+new\s+Error\b/.test(b),
    ) &&
    hasLiveTsIf(
      assertCdpFn,
      (c) => /\btypeof\s+autoAttach\s*!==\s*"boolean"/.test(c),
      (b) => /\bthrow\s+new\s+Error\b/.test(b),
    ) &&
    hasLiveTsIf(
      assertCdpFn,
      (c) =>
        /\bautoAttach\b/.test(c) &&
        /\bparams\?\.\s*\[\s*"flatten"\s*\]\s*!==\s*true\b/.test(c),
      (b) => /\bthrow\s+new\s+Error\b/.test(b),
    );

  const handleCmdFn = liveTsMethod(loaded.clientSession, "#handleCommand");
  const sessionLocked = hasLiveTsIf(
    handleCmdFn,
    (c) =>
      /\bcdpMethod\s*===\s*"Target\.setAutoAttach"/.test(c) &&
      /\beffectiveCdpParams\?\.\s*\[\s*"autoAttach"\s*\]\s*===\s*true\b/.test(
        c,
      ),
    (b) =>
      /\beffectiveCdpParams\s*=\s*\{[\s\S]*?\bfilter\s*:\s*\[[\s\S]*?\{\s*exclude\s*:\s*true\s*\}/.test(
        b,
      ),
  );

  const sendCmdFn = liveTsMethod(loaded.ownedTab, "sendCommand");
  const recvEvtFn = liveTsMethod(loaded.ownedTab, "didReceiveDebuggerEvent");
  const attachedGateIdx = sendCmdFn.search(/!\s*this\.#attached\b/);
  const apiSendIdx = sendCmdFn.search(
    /\bthis\.#api\.debugger\.sendCommand\s*\(/,
  );
  const ownedTabLocked =
    attachedGateIdx >= 0 &&
    apiSendIdx > attachedGateIdx &&
    hasLiveTsIf(
      sendCmdFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) => !/&&/.test(d) && /^!\s*this\.#attached$/.test(d),
        ),
      (b) => /\bthrow\s+new\s+Error\b/.test(b),
    ) &&
    hasLiveTsIf(
      recvEvtFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) && /method\.startsWith\s*\(\s*"Fetch\."\s*\)/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /method\s*===\s*"Network\.requestIntercepted"/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            /method\.startsWith\s*\(\s*"Network\."\s*\)/.test(d) &&
            /method\.endsWith\s*\(\s*"ExtraInfo"\s*\)/.test(d),
        ),
      (b) => /\breturn\b/.test(b),
    );
  if (!cdpPolicyLocked || !sessionLocked || !ownedTabLocked) {
    violations.push(
      `[${GUARD_ID}] chrome-extension CDP boundary must block Fetch/interception/*ExtraInfo events, require flatten:true + {exclude:true} auto-attach filter, and gate sendCommand on #attached (#1711).`,
    );
  }

  // 3b. TeamHub CLI web-daemon-client.ts
  const cliSrc = loaded.webDaemonClient;
  const pageFn = liveTsFn(cliSrc, "browserPage");
  const normSearchFn = liveTsFn(cliSrc, "normalizeFallbackSearchResults");
  const readCfgFn = liveTsFn(cliSrc, "readBridgeConfig");
  const loopbackFn = liveTsFn(cliSrc, "isLoopbackHttpURL");
  const cliFencingLocked =
    /\bgenerateFenceNonce\s*\(\s*\)/.test(pageFn) &&
    /\bwrapUntrustedData\s*\(\s*data\.text\b/.test(pageFn) &&
    /\bgenerateFenceNonce\s*\(\s*\)/.test(normSearchFn) &&
    /\bwrapUntrustedData\s*\(\s*item\.title\b/.test(normSearchFn) &&
    /\bwrapUntrustedData\s*\(\s*item\.snippet\b/.test(normSearchFn);
  const loopbackReturnMatch = /\breturn\s*\(/.exec(loopbackFn);
  const loopbackReturnParens = loopbackReturnMatch
    ? readBalancedParens(
        loopbackFn,
        loopbackReturnMatch.index + loopbackReturnMatch[0].length - 1,
      )
    : null;
  const loopbackConj = loopbackReturnParens
    ? splitTopLevelOp(unwrapOuterParens(loopbackReturnParens), "&&").map((p) =>
        unwrapOuterParens(p),
      )
    : [];
  const hasLoopbackHostConj = loopbackConj.some((conj) => {
    const disj = splitTopLevelOp(unwrapOuterParens(conj), "||").map((d) =>
      unwrapOuterParens(d),
    );
    const allowedLoopbackAtom = (d) =>
      /^parsed\.hostname\s*===\s*"(?:127\.0\.0\.1|localhost|\[::1\])"$/.test(d);
    return (
      disj.length >= 2 &&
      disj.every(allowedLoopbackAtom) &&
      disj.some((d) => /"127\.0\.0\.1"/.test(d)) &&
      disj.some((d) => /"localhost"/.test(d))
    );
  });
  const loopbackFnLocked =
    loopbackConj.some((p) => /^parsed\.protocol\s*===\s*"http:"$/.test(p)) &&
    loopbackConj.some((p) => /^!\s*parsed\.username$/.test(p)) &&
    loopbackConj.some((p) => /^!\s*parsed\.password$/.test(p)) &&
    loopbackConj.some((p) => /^parsed\.pathname\s*===\s*"\/"$/.test(p)) &&
    hasLoopbackHostConj;

  const hasUidOrMode0600Check = hasLiveTsIf(
    readCfgFn,
    (c) => {
      const checkDisj = (expr) =>
        hasTopLevelDisjunct(
          expr,
          (d) =>
            !/&&/.test(d) &&
            /^\(\s*stat\.mode\s*&\s*0o777\s*\)\s*!==\s*0o600$/.test(d),
        ) &&
        hasTopLevelDisjunct(
          expr,
          (d) =>
            !/&&/.test(d) &&
            /^stat\.uid\s*!==\s*process\.getuid\s*\(\s*\)$/.test(d),
        );
      if (checkDisj(c)) return true;
      return splitTopLevelOp(unwrapOuterParens(c), "&&").some((conj) =>
        checkDisj(unwrapOuterParens(conj)),
      );
    },
    (b) => /\breturn\s+undefined\b/.test(b),
  );
  const cliCfgLocked =
    /\bopen\s*\(\s*configPath\s*,\s*constants\.O_RDONLY\s*\|\s*constants\.O_NOFOLLOW\s*\)/.test(
      readCfgFn,
    ) &&
    hasUidOrMode0600Check &&
    hasLiveTsIf(
      readCfgFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /^!\s*isLoopbackHttpURL\s*\(\s*rec\.url\s*\)$/.test(d),
        ),
      (b) => /\breturn\s+undefined\b/.test(b),
    ) &&
    loopbackFnLocked;
  if (!cliFencingLocked || !cliCfgLocked) {
    violations.push(
      `[${GUARD_ID}] teamhub-cli/src/web-daemon-client.ts must fence browserPage/search results with wrapUntrustedData+generateFenceNonce and enforce O_NOFOLLOW+0o600+loopback on bridge config (#1711).`,
    );
  }
}

function verifyTeamHubWebSearchAndRoutineAuthLocks(loaded, violations) {
  // 4a. contract_server_agent_web_search.go
  const cmdActionFn = liveGoFn(loaded.agentWebSearch, "webSearchCommandAction");
  const authSearchFn = liveGoFn(loaded.agentWebSearch, "authorizeWebSearch");
  const runSearchFn = liveGoFn(loaded.agentWebSearch, "runAgentWebRequest");
  const caseArms = cmdActionFn.split(/\b(?=case\s|default\s*:)/);
  const armMatches = (typeRe, returnRe) =>
    caseArms.some(
      (arm) =>
        typeRe.test(arm) &&
        returnRe.test(arm) &&
        !/\breturn\s+webSearchAction\b/.test(arm),
    );
  const agentSearchLocked =
    armMatches(
      /\*api\.WebSiteAuthCheckRequest\b/,
      /\breturn\s+"check_web_site_authorization"/,
    ) &&
    armMatches(
      /\*api\.WebSiteReceiptRequest\b/,
      /\breturn\s+"record_web_site_receipt"/,
    ) &&
    armMatches(
      /\*api\.WebSearchNoticeRequest\b/,
      /\breturn\s+"record_web_search_notice"/,
    ) &&
    armMatches(
      /\*api\.UpdateWebLocalSearchConfigRequest\b/,
      /\breturn\s+"read_web_local_search"[\s\S]*\breturn\s+"update_web_local_search"/,
    ) &&
    hasLiveGoIf(
      authSearchFn,
      (c) =>
        /\baction\s*!=\s*webSearchAction\b/.test(c) &&
        /\bauth\.SponsorActorID\s*==\s*""/.test(c),
      (b) => /\bStatusForbidden\b/.test(b) && /\breturn\b/.test(b),
    ) &&
    /case\s+defaultSearchPath\s*&&\s*!\s*auth\.ExternalAttribution\.ExternalNonOwner\s*&&\s*!\s*auth\.IsReadOnlySweep\s*\(\s*\)\s*:/.test(
      runSearchFn,
    );
  if (!agentSearchLocked) {
    violations.push(
      `[${GUARD_ID}] app/contract_server_agent_web_search.go must separate sponsor-only web actions, require SponsorActorID, and gate defaultSearchPath fallback on !ExternalNonOwner && !IsReadOnlySweep (#1708).`,
    );
  }

  // 4b. feature_web_search.go
  const policyFn = liveGoFn(
    loaded.featureWebSearch,
    "enforceEnterpriseWebSearchPolicy",
  );
  const orgAdminEnforced = hasLiveGoIf(
    policyFn,
    (c) =>
      hasTopLevelDisjunct(
        splitTopLevelOp(c, ";").at(-1) ?? c,
        (d) =>
          !/&&/.test(d) && /^!\s*a\.requireEnterpriseOrgAdmin\s*\(/.test(d),
      ),
    (b) => /\breturn\s+false\b/.test(b),
  );
  const capEnforced = hasLiveGoIf(
    policyFn,
    (c) => {
      const parts = splitTopLevelOp(c, ";");
      return (
        parts.length >= 2 &&
        /\bEnforceExternalCapability\s*\(/.test(parts[0]) &&
        /\berr\s*!=\s*nil\b/.test(parts.at(-1) ?? "")
      );
    },
    (b) => /\breturn\s+false\b/.test(b),
  );
  const policyLocked =
    hasLiveGoIf(
      policyFn,
      (c) => /!\s*a\.cfg\.Enterprise\.Mode\b/.test(c),
      (b) =>
        /\bresolveDeploymentHostOwnerAccountID\s*\(/.test(b) &&
        hasLiveGoIf(
          b,
          (oc) =>
            hasTopLevelDisjunct(
              oc,
              (d) =>
                !/&&/.test(d) &&
                /\bowner\s*!=\s*currentPrincipal\s*\(\s*c\s*\)\.Session\.AccountID\b/.test(
                  d,
                ),
            ),
          (ob) =>
            /\bStatusForbidden\b/.test(ob) && /\breturn\s+false\b/.test(ob),
        ),
    ) &&
    orgAdminEnforced &&
    capEnforced;
  const mutators = [
    "saveWebSearchKey",
    "deleteWebSearchKey",
    "setWebSearchDefault",
    "clearWebSearchDefault",
    "updateWebSearchSettings",
  ];
  const allMutatorsGuarded = mutators.every((fnName) => {
    const fn = liveGoFn(loaded.featureWebSearch, fnName);
    return hasLiveGoIf(
      fn,
      (c) => /!\s*a\.enforceEnterpriseWebSearchPolicy\s*\(\s*c\s*\)/.test(c),
      (b) => /\breturn\b/.test(b),
    );
  });
  if (!policyLocked || !allMutatorsGuarded) {
    violations.push(
      `[${GUARD_ID}] app/feature_web_search.go must enforce deployment-owner / enterprise-admin policy across all 5 web search settings mutators (#1708).`,
    );
  }

  // 4c. decision_web_site_auth.go (IDN / punycode / control / userinfo / private host rejection)
  const urlDomFn = liveGoFn(loaded.webSiteAuth, "WebSiteURLDomain");
  const siteAuthLocked =
    hasLiveGoIf(
      urlDomFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /^strings\.IndexFunc\s*\(\s*raw\s*,\s*unicode\.IsControl\s*\)\s*>=\s*0$/.test(
              d,
            ),
        ),
      (b) => /\breturn\s+""\s*,\s*ErrInvalid\b/.test(b),
    ) &&
    hasLiveGoIf(
      urlDomFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) => !/&&/.test(d) && /^parsed\.User\s*!=\s*nil$/.test(d),
        ),
      (b) => /\breturn\s+""\s*,\s*ErrInvalid\b/.test(b),
    ) &&
    hasLiveGoIf(
      urlDomFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /^strings\.IndexFunc\s*\(\s*host\s*,\s*func\s*\(\s*r\s+rune\s*\)\s*bool\s*\{\s*return\s+r\s*>=\s*utf8\.RuneSelf\s*\}\s*\)\s*>=\s*0$/.test(
              d,
            ),
        ),
      (b) => /\breturn\s+""\s*,\s*ErrInvalid\b/.test(b),
    ) &&
    hasLiveGoIf(
      urlDomFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /^strings\.HasPrefix\s*\(\s*label\s*,\s*"xn--"\s*\)$/.test(d),
        ),
      (b) => /\breturn\s+""\s*,\s*ErrInvalid\b/.test(b),
    ) &&
    hasLiveGoIf(
      urlDomFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /^netaddr\.ValidatePublicHostSyntax\s*\(\s*host\s*\)\s*!=\s*nil$/.test(
              d,
            ),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /^net\.ParseIP\s*\(\s*host\s*\)\s*!=\s*nil$/.test(d),
        ),
      (b) => /\breturn\s+""\s*,\s*ErrInvalid\b/.test(b),
    ) &&
    hasLiveGoIf(
      urlDomFn,
      (c) =>
        hasTopLevelDisjunct(
          splitTopLevelOp(c, ";").at(-1) ?? c,
          (d) => !/&&/.test(d) && /^!\s*icann$/.test(d),
        ),
      (b) => /\breturn\s+""\s*,\s*ErrInvalid\b/.test(b),
    );
  if (!siteAuthLocked) {
    violations.push(
      `[${GUARD_ID}] typedcard/decision_web_site_auth.go WebSiteURLDomain must reject non-ASCII, xn-- punycode, private/IP hosts, and non-ICANN TLDs (#1709).`,
    );
  }

  // 4d. event_upgrade.go ReportSourceFailure unconditional creator/template lock
  const reportFn = liveGoFn(loaded.eventUpgrade, "ReportSourceFailure");
  const reportLocked = hasLiveGoIf(
    reportFn,
    (c) => {
      const conj = splitTopLevelOp(unwrapOuterParens(c), "&&");
      return (
        !conj.some((p) => /^\s*bound\s*$/.test(p)) &&
        conj.some((p) =>
          /\bauthority\.ActorID\s*!=\s*record\.CreatedByActorID\b/.test(p),
        ) &&
        conj.some((p) => /!\s*record\.TemplateRoutineKey\.Valid\b/.test(p))
      );
    },
    (b) => /\breturn\s+RoutineRun\{\}\s*,\s*ErrForbidden\b/.test(b),
  );
  if (!reportLocked) {
    violations.push(
      `[${GUARD_ID}] reminder/event_upgrade.go ReportSourceFailure must enforce creator/template-sponsor check unconditionally (not gated on bound &&) (#1688).`,
    );
  }
}

function verifyRRuleMobileWikiAndBasicRedactionLocks(loaded, violations) {
  // 5a. rrule_advance.go filtered hourly bounded day/slot scans (#1712)
  const advSrc = loaded.rruleAdvance;
  const daysConst = /\bmaxFilteredHourlyDays\s*=\s*([0-9_]+)/.exec(advSrc);
  const slotsConst = /\bmaxFilteredHourlySlots\s*=\s*([0-9_]+)/.exec(advSrc);
  const daysVal = daysConst ? Number(daysConst[1].replaceAll("_", "")) : NaN;
  const slotsVal = slotsConst ? Number(slotsConst[1].replaceAll("_", "")) : NaN;
  const hourlyFn = liveGoFn(advSrc, "violatesMinIntervalExactCountHourly");
  const rruleBoundsLocked =
    Number.isInteger(daysVal) &&
    daysVal > 0 &&
    daysVal <= 16_384 &&
    Number.isInteger(slotsVal) &&
    slotsVal > 0 &&
    slotsVal <= 8_192 &&
    hasLiveGoIf(
      hourlyFn,
      (c) => /\bsteps\s*>=\s*maxFilteredHourlyDays\b/.test(c),
      (b) => /\breturn\s+(?:overBudget\s*\(\s*\)|true\b)/.test(b),
    ) &&
    hasLiveGoIf(
      hourlyFn,
      (c) => /\bremainingSlots\s*<\s*0\b/.test(c),
      (b) => /\breturn\s+(?:overBudget\s*\(\s*\)|true\b)/.test(b),
    );
  if (!rruleBoundsLocked) {
    violations.push(
      `[${GUARD_ID}] reminder/rrule_advance.go violatesMinIntervalExactCountHourly must bound filtered hourly day (<=16384) and slot (<=8192) scans and fail closed (#1712).`,
    );
  }

  // 5b. Mobile CoreBridge & Android RRULE frequency-specific span parity (#1712)
  const cbSpanFn = liveGoFn(loaded.corebridgeRoutine, "validRoutineRRuleSpan");
  const cbNormFn = liveGoFn(
    loaded.corebridgeRoutine,
    "normalizeRoutineCadence",
  );
  const corebridgeLocked =
    /"HOURLY"/.test(cbSpanFn) &&
    /"DAILY"/.test(cbSpanFn) &&
    /"WEEKLY"/.test(cbSpanFn) &&
    /"MONTHLY"/.test(cbSpanFn) &&
    /\bcount\s*<=\s*periods\s*\/\s*max\s*\(\s*1\s*,\s*interval\s*\)/.test(
      cbSpanFn,
    ) &&
    hasLiveGoIf(
      cbNormFn,
      (c) => /!\s*validRoutineRRuleSpan\s*\(/.test(c),
      (b) => /\breturn\b[^;\n]*\berrors\.New\s*\(/.test(b),
    );
  const ktSrc = loaded.androidRRule;
  const maxSpanMapMatch = /\bval\s+maxSpanByFreq\s*=\s*mapOf\s*\(/.exec(ktSrc);
  const maxSpanMapBody = maxSpanMapMatch
    ? (readBalancedParens(
        ktSrc,
        maxSpanMapMatch.index + maxSpanMapMatch[0].length - 1,
      ) ?? "")
    : "";
  const parseSpanBound = (src, re) => {
    const raw = re.exec(src)?.[1];
    return raw ? Number(raw.replaceAll("_", "")) : NaN;
  };
  const ktSpansOk =
    parseSpanBound(maxSpanMapBody, /"HOURLY"\s+to\s+([0-9_]+)\b/) <=
      2_562_047 &&
    parseSpanBound(maxSpanMapBody, /"DAILY"\s+to\s+([0-9_]+)\b/) <= 106_751 &&
    parseSpanBound(maxSpanMapBody, /"WEEKLY"\s+to\s+([0-9_]+)\b/) <= 15_250 &&
    parseSpanBound(maxSpanMapBody, /"MONTHLY"\s+to\s+([0-9_]+)\b/) <= 3_504;
  const androidLocked =
    ktSpansOk &&
    /\bif\s*\(\s*count\s*!=\s*null\s*&&\s*count\s*>\s*maxSpanByFreq\.getValue\s*\(\s*freq\s*\)\s*\/\s*interval\s*\)\s*return\s+null\s+to\s+RoutineRRuleError\.INVALID\b/.test(
      ktSrc,
    );
  if (!corebridgeLocked || !androidLocked) {
    violations.push(
      `[${GUARD_ID}] mobile CoreBridge and Android RoutineRRuleCodec must enforce TeamHub frequency-specific COUNT/INTERVAL span limits (#1712).`,
    );
  }

  // 5c. Wiki links protocol-relative network path rejection (#1710) & Basic auth redaction (#1713)
  const wikiRefFn = liveTsFn(loaded.wikiLinks, "resolveWikiPageReference");
  const wikiLocked =
    hasLiveTsIf(
      wikiRefFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) => !/&&/.test(d) && /\/\[\s*\\\\\\p\{Cc\}\s*\]\/u\.test/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /\\\/\\\//.test(d) &&
            /\.test\s*\(\s*value\s*\)/.test(d),
        ),
      (b) => /\breturn\s+null\b/.test(b),
    ) &&
    hasLiveTsIf(
      wikiRefFn,
      (c) => /\burl\.origin\s*!==\s*"https:\/\/wiki\.invalid"/.test(c),
      (b) => /\breturn\s+null\b/.test(b),
    );

  const hintFn = liveTsFn(
    loaded.routineDialogHelpers,
    "sanitizeProvisioningHint",
  );
  const redactFn = liveTsFn(
    loaded.routineEventRules,
    "redactProvisioningSecrets",
  );
  const basicReplaceMatch = /\.replace\s*\(\s*BASIC_AUTH_INLINE_RE\b/.exec(
    redactFn,
  );
  const basicReplaceCall = basicReplaceMatch
    ? (readBalancedParens(
        redactFn,
        redactFn.indexOf("(", basicReplaceMatch.index),
      ) ?? "")
    : "";
  const basicRedactLocked =
    /\breturn\b[^;\n]*\bredactProvisioningSecrets\s*\(/.test(hintFn) &&
    /\bisEncodedBasicCredential\s*\(\s*token\s*\)/.test(basicReplaceCall) &&
    /\?\s*match\.replace\s*\(\s*\/basic\[ \\t\]\+\.\+\$\/iu\s*,\s*"\[redacted\]"\s*\)\s*:\s*match\b/.test(
      basicReplaceCall,
    );
  if (!wikiLocked || !basicRedactLocked) {
    violations.push(
      `[${GUARD_ID}] wiki-document-links.ts must reject // network paths & origin drift (#1710) and sanitizeProvisioningHint must redact inline Basic credentials via redactProvisioningSecrets (#1713).`,
    );
  }
}

export function checkRound43WebAccessAuthAndRRuleLock(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const { missing, loaded } = loadSourceFiles(repoRoot, GUARD_ID, FILES);
  const violations = [...missing];
  if (missing.length === 0) {
    verifyWebAccessNetworkAndProxyLocks(loaded, violations);
    verifySignedInWindowBridgeAndBudgetLocks(loaded, violations);
    verifyExtensionCdpAndCliFencingLocks(loaded, violations);
    verifyTeamHubWebSearchAndRoutineAuthLocks(loaded, violations);
    verifyRRuleMobileWikiAndBasicRedactionLocks(loaded, violations);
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
  const result = checkRound43WebAccessAuthAndRRuleLock();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
