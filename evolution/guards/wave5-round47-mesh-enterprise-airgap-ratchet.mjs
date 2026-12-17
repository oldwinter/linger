#!/usr/bin/env node
// Pure Node.js anti-regression ratchet for Guard 66 (Round 47 P1 #1762, #1763 + PR #1776 Upstream Air-Gap Sync Lock):
// 1. Mesh RFC 9112 §3.2.2 Absolute-Form bypass & local-identity localDisplay (#1762):
//    - apps/desktop/src/main/mesh/gateway.ts must reject non-origin-form req.url (not starting with "/" or carrying scheme)
//      in isLocalOnlyPath, #handleRequest, and #handleUpgrade so `POST http://127.0.0.1:.../v0/local/identity` cannot bypass.
//    - apps/teamhub/internal/app/handlers_local_identity.go proveLocalIdentity and createLocalSession must enforce localDisplay(c.Request).
// 2. Enterprise RBAC, Zero-Egress & Audit-Ingest hardening (#1763):
//    - apps/teamhub/internal/enterprise/service/inference_pool_service.go CreateInferenceToken and RevokeInferenceToken
//      must enforce CanManageRole(actor.Role, ...) when acting on another account.
//    - apps/teamhub/internal/app/feature_enterprise.go must cover /connectors/google-direct (CapabilityExternalApps),
//      /external-askers and /external-threads (CapabilityExternalChannels), and restrict /enterprise/audit/ingest beyond requireNotAuditor().
// 3. Zero-debt lock on PR #1776 upstream sync Air-Gapped Mode & SSRF invariants:
//    - apps/computer/local-daemon/internal/linger/webaccess/funnel.go must call requireOnline before cache/refresh in Search & refreshDetached.
//    - apps/computer/local-daemon/internal/linger/webaccess/free_sources.go must preserve Proxy=nil, publicOnlyDialContext, onlineTransport,
//      no-redirect CheckRedirect, and onlineContext in Search.

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readTsMethodBlock,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG66 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  loadGuardBaseline,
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

const GUARD_ID = "round47-mesh-enterprise-airgap-ratchet";
const BASELINE_KEY = "round47_mesh_enterprise_airgap_legacy_gaps";

const FILES = {
  meshGateway: path.posix.join("apps/desktop/src/main/mesh", "gateway.ts"),
  localIdentity: path.posix.join(
    "apps/teamhub/internal/app",
    "handlers_local_identity.go",
  ),
  inferencePool: path.posix.join(
    "apps/teamhub/internal/enterprise/service",
    "inference_pool_service.go",
  ),
  featureEnterprise: path.posix.join(
    "apps/teamhub/internal/app",
    "feature_enterprise.go",
  ),
  webaccessFunnel: path.posix.join(
    "apps/computer/local-daemon/internal/linger/webaccess",
    "funnel.go",
  ),
  webaccessFreeSources: path.posix.join(
    "apps/computer/local-daemon/internal/linger/webaccess",
    "free_sources.go",
  ),
};

function stripGoInitG66(cond) {
  const parts = splitTopLevelOp(cond, ";");
  return parts[parts.length - 1] ?? cond;
}

function standaloneGoDisjunct(cond, re) {
  return hasTopLevelDisjunct(
    stripGoInitG66(cond),
    (d) => !/&&/.test(d) && re.test(d),
  );
}

function liveGoFn(src, name) {
  const fn = readGoFnBlock(stripGoSourceComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function liveTsFn(src, name) {
  const fn = extractTsFnG66(stripCStyleComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function liveTsMethod(src, name) {
  const fn = readTsMethodBlock(stripCStyleComments(src), name);
  return fn ? stripDeadFalseBranches(fn) : "";
}

function inspectMeshAndLocalIdentityGaps(loaded, observedGaps, gapMessages) {
  // 1a. Mesh gateway non-origin-form / absolute-form request target guard (#1762)
  const localOnlyFn = liveTsFn(loaded.meshGateway, "isLocalOnlyPath");
  const handleReqFn = liveTsMethod(loaded.meshGateway, "#handleRequest");
  const handleUpFn = liveTsMethod(loaded.meshGateway, "#handleUpgrade");
  const meshSrc = stripDeadFalseBranches(
    stripCStyleComments(loaded.meshGateway),
  );

  // Positive check: must reject non-origin-form URLs (`!rawUrl.startsWith("/")` or `!url.startsWith("/")`
  // or `isOriginFormPath(...)` helper checking `.startsWith("/")` / rejecting `://` or `//`),
  // AND must not forward unvalidated absolute-form req.url straight to upstream.
  const rejectsNonOriginInLocalOnly =
    hasLiveTsIf(
      localOnlyFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            (/!\s*[A-Za-z_$]\w*\.startsWith\s*\(\s*["']\/["']\s*\)/.test(d) ||
              /\/[^/\n]*:\/\/[^/\n]*\/[a-z]*\.test\s*\(/.test(d) ||
              /[A-Za-z_$]\w*\.startsWith\s*\(\s*["']\/\/["']\s*\)/.test(d)),
        ),
      (b) => /\breturn\s+true\b/.test(b),
    ) ||
    /\bnew\s+URL\s*\([^)]*,\s*["']https?:\/\/[^"']+["']\s*\)\.pathname\b/.test(
      localOnlyFn,
    );

  const hasOriginFormHelper =
    /function\s+(?:isOriginForm|normalizeOriginForm|extractOriginForm|parseMeshRequestPath)[A-Za-z0-9_]*\s*\(/.test(
      meshSrc,
    ) && /\.startsWith\s*\(\s*["']\/["']\s*\)/.test(meshSrc);

  const reqRejectsNonOrigin =
    hasLiveTsIf(
      handleReqFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            (/!\s*(?:req\.url|rawUrl|requestUrl|target)\??\.startsWith\s*\(\s*["']\/["']\s*\)/.test(
              d,
            ) ||
              (hasOriginFormHelper &&
                /!\s*(?:isOriginForm|originForm|normalizedPath)\b/.test(d))),
        ),
      (b) => /\b(?:400|403)\b/.test(b) && /\breturn\b/.test(b),
    ) ||
    (rejectsNonOriginInLocalOnly &&
      hasLiveTsIf(
        handleReqFn,
        (c) =>
          hasTopLevelDisjunct(
            c,
            (d) =>
              !/&&/.test(d) &&
              /^isLocalOnlyPath\s*\(\s*(?:req\.url|rawUrl|pathname)\s*\)/.test(
                d,
              ),
          ),
        (b) => /\b(?:400|403)\b/.test(b) && /\breturn\b/.test(b),
      ) &&
      !/\bconst\s+pathname\s*=\s*\(\s*req\.url\s*\?\?\s*["']\/["']\s*\)\.split/.test(
        handleReqFn,
      ));

  const upgradeRejectsNonOrigin =
    hasLiveTsIf(
      handleUpFn,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            (/!\s*(?:req\.url|rawUrl|requestUrl|target)\??\.startsWith\s*\(\s*["']\/["']\s*\)/.test(
              d,
            ) ||
              (hasOriginFormHelper &&
                /!\s*(?:isOriginForm|originForm|normalizedPath)\b/.test(d))),
        ),
      (b) => /\bsocket\.(?:end|destroy)\s*\(/.test(b) && /\breturn\b/.test(b),
    ) ||
    (rejectsNonOriginInLocalOnly &&
      hasLiveTsIf(
        handleUpFn,
        (c) =>
          hasTopLevelDisjunct(
            c,
            (d) =>
              !/&&/.test(d) && /^isLocalOnlyPath\s*\(\s*req\.url\s*\)/.test(d),
          ),
        (b) => /\bsocket\.(?:end|destroy)\s*\(/.test(b) && /\breturn\b/.test(b),
      ));

  if (
    !rejectsNonOriginInLocalOnly ||
    !reqRejectsNonOrigin ||
    !upgradeRejectsNonOrigin
  ) {
    const gapId = "mesh-gateway:reject-non-origin-form-request-target";
    observedGaps.push(gapId);
    gapMessages[gapId] =
      `[${GUARD_ID}] ${FILES.meshGateway} must reject RFC 9112 absolute-form (non-origin-form) request targets in isLocalOnlyPath, #handleRequest, and #handleUpgrade (#1762).`;
  }

  // 1b. handlers_local_identity.go must require localDisplay(c.Request) (#1762)
  const proveFn = liveGoFn(loaded.localIdentity, "proveLocalIdentity");
  const sessionFn = liveGoFn(loaded.localIdentity, "createLocalSession");
  const checksLocalDisplay = (fnBody) =>
    hasLiveGoIf(
      fnBody,
      (c) => standaloneGoDisjunct(c, /!\s*localDisplay\s*\(\s*c\.Request\s*\)/),
      (b) =>
        /\b(?:StatusForbidden|StatusNotFound)\b/.test(b) &&
        /\breturn\b/.test(b),
    );
  if (!checksLocalDisplay(proveFn) || !checksLocalDisplay(sessionFn)) {
    const gapId = "local-identity:require-local-display";
    observedGaps.push(gapId);
    gapMessages[gapId] =
      `[${GUARD_ID}] ${FILES.localIdentity} proveLocalIdentity and createLocalSession must fail closed when !localDisplay(c.Request) (#1762).`;
  }
}

function inspectEnterpriseRbacAndZeroEgressGaps(
  loaded,
  observedGaps,
  gapMessages,
) {
  // 2a. CreateInferenceToken & RevokeInferenceToken must enforce CanManageRole (#1763)
  const createTokFn = liveGoFn(loaded.inferencePool, "CreateInferenceToken");
  const revokeTokFn = liveGoFn(loaded.inferencePool, "RevokeInferenceToken");
  const enforcesCanManageRole = (fnBody) =>
    hasLiveGoIf(
      fnBody,
      (c) =>
        hasTopLevelDisjunct(
          stripGoInitG66(c),
          (d) =>
            /\bCanManageRole\s*\(\s*actor\.Role\s*,/.test(d) &&
            /!\s*CanManageRole\b/.test(d),
        ) ||
        splitTopLevelOp(unwrapOuterParens(stripGoInitG66(c)), "&&").some((p) =>
          /!\s*CanManageRole\s*\(\s*actor\.Role\s*,/.test(p),
        ),
      (b) => /\breturn\b[^;\n]*\bErrForbidden\b/.test(b),
    );
  if (
    !enforcesCanManageRole(createTokFn) ||
    !enforcesCanManageRole(revokeTokFn)
  ) {
    const gapId = "enterprise-rbac:inference-token-can-manage-role";
    observedGaps.push(gapId);
    gapMessages[gapId] =
      `[${GUARD_ID}] ${FILES.inferencePool} CreateInferenceToken and RevokeInferenceToken must enforce CanManageRole(actor.Role, target.Role) when operating on another account (#1763).`;
  }

  // 2b & 2c. feature_enterprise.go airgap_zero_egress external apps & channels coverage (#1763)
  const enforceFn = liveGoFn(
    loaded.featureEnterprise,
    "enforceEnterprisePublicRouteAccess",
  );
  const extractCaseHeader = (capSymbol) => {
    const idx = enforceFn.indexOf(capSymbol);
    if (idx < 0) return "";
    const before = enforceFn.slice(0, idx);
    const caseIdx = before.lastIndexOf("case ");
    return caseIdx >= 0 ? before.slice(caseIdx) : "";
  };
  const appsCase = extractCaseHeader("policy.CapabilityExternalApps");
  const channelsCase = extractCaseHeader("policy.CapabilityExternalChannels");

  if (
    !appsCase ||
    !/"\/connectors\/google-direct"|\/connectors\/google-direct/.test(appsCase)
  ) {
    const gapId = "enterprise-zero-egress:block-google-direct";
    observedGaps.push(gapId);
    gapMessages[gapId] =
      `[${GUARD_ID}] ${FILES.featureEnterprise} enforceEnterprisePublicRouteAccess must route /connectors/google-direct through policy.CapabilityExternalApps (#1763).`;
  }
  if (
    !channelsCase ||
    !/"\/external-askers"/.test(channelsCase) ||
    !/"\/external-threads"/.test(channelsCase)
  ) {
    const gapId = "enterprise-zero-egress:block-external-askers-and-threads";
    observedGaps.push(gapId);
    gapMessages[gapId] =
      `[${GUARD_ID}] ${FILES.featureEnterprise} enforceEnterprisePublicRouteAccess must route /external-askers and /external-threads through policy.CapabilityExternalChannels (#1763).`;
  }

  // 2d. feature_enterprise.go /enterprise/audit/ingest must not allow plain RoleMember via requireNotAuditor alone (#1763)
  const auxFn = liveGoFn(
    loaded.featureEnterprise,
    "registerEnterpriseAuxiliaryRoutes",
  );
  let ingestCall = "";
  for (const m of auxFn.matchAll(/\bengine\.POST\s*\(/g)) {
    const parens = readBalancedParens(auxFn, auxFn.indexOf("(", m.index));
    if (
      parens &&
      parens.includes('"/v0/tenants/:tenantId/enterprise/audit/ingest"')
    ) {
      ingestCall = parens;
      break;
    }
  }
  const ingestHasStrongAuth =
    Boolean(ingestCall) &&
    (/\ba\.requireOrgRole\s*\([^)]*\)/.test(ingestCall) ||
      /\ba\.require(?:Internal|Daemon|EnterpriseAdmin|Service)[A-Za-z0-9_]*\s*\(/.test(
        ingestCall,
      )) &&
    !/\bRoleMember\b|\bRoleAuditor\b/.test(ingestCall);
  if (!ingestHasStrongAuth) {
    const gapId = "enterprise-audit-ingest:restrict-member-writes";
    observedGaps.push(gapId);
    gapMessages[gapId] =
      `[${GUARD_ID}] ${FILES.featureEnterprise} POST /v0/tenants/:tenantId/enterprise/audit/ingest must require admin/owner or trusted daemon/internal auth, never plain RoleMember via requireNotAuditor() (#1763).`;
  }
}

function verifyUpstreamSyncWebaccessAirgapLock(loaded, hardViolations) {
  // 3a. webaccess/funnel.go Search & refreshDetached must fail closed on requireOnline before cache/fetch (PR #1776)
  const funnelSearchFn = liveGoFn(loaded.webaccessFunnel, "Search");
  const refreshFn = liveGoFn(loaded.webaccessFunnel, "refreshDetached");

  const searchOnlineIdx = funnelSearchFn.search(
    /\brequireOnline\s*\(\s*ctx\s*,\s*networkactivity\.SourceSearch\b/,
  );
  const searchCacheIdx = funnelSearchFn.search(/\bf\.getCache\s*\(/);
  const searchOnlineGuarded =
    searchOnlineIdx >= 0 &&
    searchCacheIdx > searchOnlineIdx &&
    hasLiveGoIf(
      funnelSearchFn.slice(0, searchCacheIdx),
      (c) =>
        /\brequireOnline\s*\(\s*ctx\s*,\s*networkactivity\.SourceSearch\b/.test(
          c,
        ) && standaloneGoDisjunct(c, /\berr\s*!=\s*nil\b/),
      (b) => /\breturn\s+SearchResponse\s*\{\s*\}\s*,\s*err\b/.test(b),
    );

  const refreshOnlineIdx = refreshFn.search(
    /\brequireOnline\s*\(\s*f\.baseCtx\s*,\s*networkactivity\.SourceSearch\b/,
  );
  const refreshCoalesceIdx = refreshFn.search(/\bf\.doCoalesced\s*\(/);
  const refreshOnlineGuarded =
    refreshOnlineIdx >= 0 &&
    refreshCoalesceIdx > refreshOnlineIdx &&
    hasLiveGoIf(
      refreshFn.slice(0, refreshCoalesceIdx),
      (c) =>
        standaloneGoDisjunct(
          c,
          /\brequireOnline\s*\(\s*f\.baseCtx\s*,\s*networkactivity\.SourceSearch\b[^)]*\)\s*!=\s*nil\b/,
        ),
      (b) => /\breturn\b/.test(b),
    );

  if (!searchOnlineGuarded || !refreshOnlineGuarded) {
    hardViolations.push(
      `[${GUARD_ID}] ${FILES.webaccessFunnel} Search and refreshDetached must call requireOnline(..., networkactivity.SourceSearch, ...) before SWR cache/refresh so Air-Gapped Mode fails closed (PR #1776).`,
    );
  }

  // 3b. webaccess/free_sources.go must preserve Proxy=nil, publicOnlyDialContext, onlineTransport, CheckRedirect, and onlineContext
  const newRunnerFn = liveGoFn(
    loaded.webaccessFreeSources,
    "NewFreeSearchRunner",
  );
  const freeSearchFn = liveGoFn(loaded.webaccessFreeSources, "Search");
  const proxyAssigns = [
    ...newRunnerFn.matchAll(/\btransport\.Proxy\s*=\s*([^\n;]+)/g),
  ];
  const redirectAssigns = [
    ...newRunnerFn.matchAll(/\bclient\.CheckRedirect\s*=\s*([^\n;]+)/g),
  ];
  const freeOnlineIdx = freeSearchFn.search(
    /\bonlineContext\s*\(\s*ctx\s*,\s*networkactivity\.SourceSearch\b/,
  );
  const freeSwitchIdx = freeSearchFn.search(/\bswitch\s+source\b/);
  const freeSourcesHardened =
    proxyAssigns.length > 0 &&
    proxyAssigns.every((m) => m[1].trim() === "nil") &&
    /\btransport\.DialContext\s*=\s*publicOnlyDialContext\s*\(/.test(
      newRunnerFn,
    ) &&
    /\bclient\.Transport\s*=\s*onlineTransport\s*\{/.test(newRunnerFn) &&
    redirectAssigns.length > 0 &&
    redirectAssigns.every((m) =>
      /^func\s*\([^)]*\)\s*error\s*\{\s*return\s+http\.ErrUseLastResponse\s*\}$/.test(
        m[1].trim(),
      ),
    ) &&
    freeOnlineIdx >= 0 &&
    freeSwitchIdx > freeOnlineIdx &&
    hasLiveGoIf(
      freeSearchFn.slice(freeOnlineIdx, freeSwitchIdx),
      (c) => standaloneGoDisjunct(c, /\berr\s*!=\s*nil\b/),
      (b) => /\breturn\s+EngineSearchOutcome\s*\{/.test(b),
    );
  if (!freeSourcesHardened) {
    hardViolations.push(
      `[${GUARD_ID}] ${FILES.webaccessFreeSources} must preserve transport.Proxy=nil, publicOnlyDialContext, onlineTransport, no-redirect CheckRedirect, and onlineContext in Search (PR #1776).`,
    );
  }
}

export function checkRound47MeshEnterpriseAirgapRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline,
) {
  const resolvedBaseline = loadGuardBaseline(baseline);
  const { missing, loaded } = loadSourceFiles(repoRoot, GUARD_ID, FILES);
  const hardViolations = [...missing];
  const observedGaps = [];
  const gapMessages = {};

  if (missing.length === 0) {
    inspectMeshAndLocalIdentityGaps(loaded, observedGaps, gapMessages);
    inspectEnterpriseRbacAndZeroEgressGaps(loaded, observedGaps, gapMessages);
    verifyUpstreamSyncWebaccessAirgapLock(loaded, hardViolations);
  }

  const sortedGaps = [...new Set(observedGaps)].sort();
  const { violations: monoViolations, ratchetDownCandidates } =
    evaluateMonotonicGaps({
      guardId: GUARD_ID,
      baselineKey: BASELINE_KEY,
      observedGaps: sortedGaps,
      allowedLegacyGaps: resolvedBaseline[BASELINE_KEY] ?? [],
      violationMessages: gapMessages,
      ratchetReason: (gap) =>
        `Round 47 P1 Mesh/Enterprise security gap "${gap}" is now fixed; tighten ${BASELINE_KEY} in ratchet-baselines.json (#1762/#1763).`,
    });

  const violations = [...hardViolations, ...monoViolations];
  return {
    id: GUARD_ID,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(FILES),
      gapCount: sortedGaps.length,
      observedGaps: sortedGaps,
      violationCount: violations.length,
    },
    violations,
    ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = checkRound47MeshEnterpriseAirgapRatchet();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
