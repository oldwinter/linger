#!/usr/bin/env node
// Pure Node.js anti-regression ratchets for Credential Vault & Protected Routines P0 boundaries:
// - Guard 50 (Zero-Debt, locking #1543 + #1544 + #1545 + #1546):
//   * Live top-level page URL querying (no cached op.pages.current() or console spoof),
//     airgap/Open-Kitchen stop guards before vault decryption, and structured `### Page`
//     unfenced section parsing (#1543)
//   * Fill-Not-Reveal SecretScrubber HTML-escaped JSON (\u0026/\u003c/\u003e) & %20
//     variants plus live `<input type="password">` DOM verification before fill (#1544)
//   * HTTPS-only non-loopback enforcement across Daemon & TeamHub, ExpectedPageURL
//     verification, strict per-Agent browser session isolation, and TOTP fail-closed (#1545)
//   * Keychain-only production default (no AllowPrivateFSFallback: true), ClearAll
//     fallback-key + memory wipe, Desktop basic_text fail-closed, & 423 VAULT_LOCKED retry (#1546)
// - Guard 51 (Monotonic Subset, tracking #1548 + #1549 + #1463):
//   * EventUpgradeSuggestion cross-human owner isolation (no humans[0] fallback in
//     resolveAdvisorOwnerActorID) and ExternalNonOwner suggestion suppression (#1548)
//   * High-trust protected Routine authz across QuietWhenUnchanged / FailLoudOnMissingSource,
//     Apply/Dismiss/RollbackEventUpgrade guards, stale rollback cadence clearing, &
//     non-hardcoded `enabled = true` on rollback (#1549)
//   * Web Herdr Core null-terminal filtering in workbench / filterTerminals (#1463)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock as readGoFn,
  stripGoSourceComments as stripGoComments,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps as evaluateMonotonic,
  readBalancedBraces as scanBalancedBraces,
  readTsMethodBlock as readTsMethod,
  stripCStyleComments as stripTsComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { extractSwitchCaseBodies as extractGoSwitchCases } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import { readTsFunctionBlock as readTsBlockWave5 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import { stripStringLiterals as maskStrings } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";
import {
  findGoIfOpenBrace,
  readBalancedParens,
  stripDeadFalseBranches,
} from "./wave4-autoreview-airgap-teachtask-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

function loadEffectiveBaseline(baseline) {
  if (baseline && typeof baseline === "object") return baseline;
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function loadFilesForGuard(repoRoot, guardId, relMap) {
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(relMap)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    if (rel.endsWith(".go")) loaded[k] = stripGoComments(raw);
    else if (rel.endsWith(".sql")) loaded[k] = raw;
    else loaded[k] = stripTsComments(raw);
  }
  return { missing, loaded };
}

function hasGoRejectingReturnIf(code, condPred) {
  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(code)) !== null) {
    const bIdx = findGoIfOpenBrace(code, m.index + 2);
    if (bIdx < 0) continue;
    const cond = code.slice(m.index + 2, bIdx);
    const body = scanBalancedBraces(code, bIdx);
    if (!body) continue;
    if (condPred(cond) && /\breturn\b/.test(body)) return true;
  }
  return false;
}

function verifyVaultLiveUrlAndAirgapInvariants(
  managerGo,
  evidenceGo,
  credVaultGo,
) {
  const violations = [];

  // 1. manager.go browserCall must NOT dispatch vault_fill before refuseBrowserOnChromeSite / runOpenKitchenBrowserCall (#1543).
  const browserCallFn = readGoFn(managerGo, "browserCall");
  if (!browserCallFn) {
    violations.push(
      "Missing browserCall in apps/computer/local-daemon/internal/linger/localtools/manager.go (#1543).",
    );
  } else {
    const liveCall = stripDeadFalseBranches(maskStrings(browserCallFn));
    const openKitchenIdx = liveCall.search(/\brunOpenKitchenBrowserCall\s*\(/);
    const preOpenKitchen =
      openKitchenIdx >= 0 ? liveCall.slice(0, openKitchenIdx) : liveCall;
    if (
      openKitchenIdx < 0 ||
      /\b(?:handleVaultTool|vaultFillCall)\s*\(/.test(preOpenKitchen) ||
      !/\brefuseBrowserOnChromeSite\s*\(/.test(preOpenKitchen)
    ) {
      violations.push(
        "manager.go browserCall must route vault_fill through refuseBrowserOnChromeSite and runOpenKitchenBrowserCall rather than short-circuiting before Open Kitchen / Air-Gap guards (#1543).",
      );
    }
  }

  // 2. evidence.go must exclude browser_console_messages & browser_network_requests from page-state observation
  // and parse only unfenced `### Page` sections (#1543).
  const isPageToolFn = readGoFn(evidenceGo, "isPageStateBrowserTool");
  const extractPageFn = readGoFn(evidenceGo, "extractStructuredPageSection");
  let pageStateHardened = false;
  if (isPageToolFn && extractPageFn) {
    const liveToolFn = stripDeadFalseBranches(isPageToolFn).replace(
      /,\s*\n\s*/g,
      ", ",
    );
    const swMatch = /\bswitch\b[^{]*\{/.exec(liveToolFn);
    let rejectsUntrustedTools = false;
    if (swMatch) {
      const swBody = scanBalancedBraces(
        liveToolFn,
        swMatch.index + swMatch[0].length - 1,
      );
      if (swBody) {
        const clauses = extractGoSwitchCases(swBody);
        const falseClauses = clauses.filter((c) =>
          /\breturn\s+false\b/.test(c.body),
        );
        const falseHeaders = falseClauses.map((c) => c.header).join("\n");
        rejectsUntrustedTools =
          /"browser_console_messages"/.test(falseHeaders) &&
          /"browser_network_requests"/.test(falseHeaders);
      }
    }
    const liveExtract = stripDeadFalseBranches(extractPageFn);
    const requiresUnfencedHeader =
      /"### Page"/.test(liveExtract) && /```/.test(liveExtract);
    pageStateHardened = rejectsUntrustedTools && requiresUnfencedHeader;
  }
  if (!pageStateHardened) {
    violations.push(
      'evidence.go must keep isPageStateBrowserTool rejecting "browser_console_messages"/"browser_network_requests" and extractStructuredPageSection parsing unfenced "### Page" headings (#1543).',
    );
  }

  // 3. vaultFillCall & resolveVaultPlaceholders must query LIVE browser URL (never cached op.pages.current())
  // and run enforceVaultBrowserGuards + checkBrowserAirgapTarget + verifyPasswordInputViaCaller BEFORE ResolveForFill (#1543/#1544).
  for (const fnName of ["vaultFillCall", "resolveVaultPlaceholders"]) {
    const fn = readGoFn(credVaultGo, fnName);
    if (!fn) {
      violations.push(
        `Missing ${fnName} in apps/computer/local-daemon/internal/linger/localtools/credential_vault.go (#1543/#1544).`,
      );
      continue;
    }
    const liveFn = stripDeadFalseBranches(maskStrings(fn));
    if (/\bop\.pages\.current\s*\(/.test(liveFn)) {
      violations.push(
        `${fnName} must never trust cached op.pages.current() for vault domain binding (#1543).`,
      );
      continue;
    }
    const resolveIdx = liveFn.search(/\.ResolveForFill\s*\(/);
    if (resolveIdx < 0) {
      violations.push(`${fnName} must invoke ResolveForFill (#1543).`);
      continue;
    }
    const preResolve = liveFn.slice(0, resolveIdx);
    const hasGuards =
      /\benforceVaultBrowserGuards\s*\(/.test(preResolve) &&
      /\bqueryLiveBrowserURL\s*\(/.test(preResolve) &&
      /\bcheckBrowserAirgapTarget\s*\(/.test(preResolve) &&
      /\bverifyPasswordInputViaCaller\s*\(/.test(preResolve);
    if (!hasGuards) {
      violations.push(
        `${fnName} must call enforceVaultBrowserGuards, queryLiveBrowserURL, checkBrowserAirgapTarget, and verifyPasswordInputViaCaller before ResolveForFill (#1543/#1544).`,
      );
    }
  }

  return violations;
}

function verifyScrubberAndHttpsAndSecureFormInvariants(
  memoryGo,
  domainGo,
  secureFormGo,
  credVaultGo,
) {
  const violations = [];

  // 1. collectScrubVariants must cover HTML-escaped JSON (jsonStringInner(..., true)) AND %20 / PathEscape / jsEncodeURIComponent,
  // and ScrubJSONBytes must decode JSON escapes before scrubbing (#1544).
  const collectFn = readGoFn(memoryGo, "collectScrubVariants");
  const jsonInnerFn = readGoFn(memoryGo, "jsonStringInner");
  const scrubJsonFn = readGoFn(memoryGo, "ScrubJSONBytes");
  const scrubberHardened =
    Boolean(collectFn) &&
    Boolean(jsonInnerFn) &&
    Boolean(scrubJsonFn) &&
    /\bSetEscapeHTML\s*\(\s*(?:true|[A-Za-z_]\w*)\s*\)/.test(
      stripDeadFalseBranches(jsonInnerFn),
    ) &&
    !/\bSetEscapeHTML\s*\(\s*false\s*\)/.test(
      stripDeadFalseBranches(jsonInnerFn),
    ) &&
    /\badd\s*\(\s*jsonStringInner\s*\([^,)]+,\s*true\s*\)\s*\)/.test(
      stripDeadFalseBranches(collectFn),
    ) &&
    /(?:\burl\.PathEscape\s*\(|\bjsEncodeURIComponent\s*\(|"%20")/.test(
      stripDeadFalseBranches(collectFn),
    ) &&
    /\bjson\.Unmarshal\s*\(/.test(stripDeadFalseBranches(scrubJsonFn));
  if (!scrubberHardened) {
    violations.push(
      "credentialvault/memory.go must keep collectScrubVariants HTML-escaped JSON (SetEscapeHTML(true)) + %20/PathEscape/jsEncodeURIComponent variants and ScrubJSONBytes JSON decode scrubbing (#1544).",
    );
  }

  // 2. Both ExtractVerifiedHost (Daemon) and normalizeSecureFormOrigin (TeamHub) must reject plaintext http:// on non-loopback hosts (#1545).
  const extractHostFn = readGoFn(domainGo, "ExtractVerifiedHost");
  const daemonRejectsHttp =
    Boolean(extractHostFn) &&
    hasGoRejectingReturnIf(
      stripDeadFalseBranches(extractHostFn),
      (cond) =>
        /\bscheme\s*==\s*"http"/.test(cond) &&
        /(?:!=\s*"localhost"|!isLoopback|!\s*[A-Za-z_]\w*Loopback)/.test(cond),
    );
  if (!daemonRejectsHttp) {
    violations.push(
      'credentialvault/domain.go ExtractVerifiedHost must reject plaintext "http" scheme on non-loopback hosts (#1545).',
    );
  }

  const normOriginFn = readGoFn(secureFormGo, "normalizeSecureFormOrigin");
  const teamHubRejectsHttp =
    Boolean(normOriginFn) &&
    hasGoRejectingReturnIf(
      stripDeadFalseBranches(normOriginFn),
      (cond) =>
        /\bscheme\s*==\s*"http"/.test(cond) &&
        /(?:!\s*isLoopbackSecureFormHost|!=\s*"localhost"|!isLoopback)/.test(
          cond,
        ),
    );
  if (!teamHubRejectsHttp) {
    violations.push(
      'typedcard/decision_secure_form.go normalizeSecureFormOrigin must reject plaintext "http" scheme on non-loopback hosts (#1545).',
    );
  }

  // 3. ExecuteSecureFormFill must check MatchExpectedPageURL, verifyPasswordInputViaCaller, and fail closed on invalid TOTP (#1544/#1545).
  const execFillFn = readGoFn(credVaultGo, "ExecuteSecureFormFill");
  if (!execFillFn) {
    violations.push(
      "Missing ExecuteSecureFormFill in credential_vault.go (#1545).",
    );
  } else {
    const liveExec = stripDeadFalseBranches(maskStrings(execFillFn));
    const checksExpectedUrl = /\bMatchExpectedPageURL\s*\(/.test(liveExec);
    const checksPwDom = /\bverifyPasswordInputViaCaller\s*\(/.test(liveExec);
    const totpParseIdx = liveExec.search(/\bParseTOTPInput\s*\(/);
    let totpFailsClosed = false;
    if (totpParseIdx >= 0) {
      const afterParse = liveExec.slice(totpParseIdx, totpParseIdx + 450);
      totpFailsClosed = hasGoRejectingReturnIf(afterParse, (cond) =>
        /\b(?:pErr|err)\s*!=\s*nil\b/.test(cond),
      );
    }
    if (!checksExpectedUrl || !checksPwDom || !totpFailsClosed) {
      violations.push(
        "ExecuteSecureFormFill must enforce MatchExpectedPageURL, verifyPasswordInputViaCaller, and fail-closed error return on invalid ParseTOTPInput (#1544/#1545).",
      );
    }
  }

  // 4. acquireSecureFormBrowserClient must isolate sessions by agentID when agentID != "" (no cross-Agent hijack, #1545).
  const acquireFn = readGoFn(credVaultGo, "acquireSecureFormBrowserClient");
  if (!acquireFn) {
    violations.push(
      "Missing acquireSecureFormBrowserClient in credential_vault.go (#1545).",
    );
  } else {
    const liveAcq = stripDeadFalseBranches(maskStrings(acquireFn));
    const guardsOpAgent =
      /\bagentID\s*!=\s*""\s*&&\s*op\.spec\.AgentID\s*!=\s*agentID\b/.test(
        liveAcq,
      );
    const guardsSessionAgent = /\bs\.agentID\s*==\s*agentID\b/.test(liveAcq);
    if (!guardsOpAgent || !guardsSessionAgent) {
      violations.push(
        "acquireSecureFormBrowserClient must enforce agentID matching on active operations and pooled sessions so one Agent cannot hijack another Agent's browser session (#1545).",
      );
    }
  }

  return violations;
}

function verifyKeychainOnlyAndClearAllInvariants(
  wiringGo,
  storeGo,
  desktopVaultTs,
) {
  const violations = [];

  // 1. local_vault_wiring.go must NEVER hardcode `AllowPrivateFSFallback: true`
  // (directly or via `allowFallback := true`, #1546).
  const openVaultsFn = readGoFn(wiringGo, "openDaemonVaults");
  const liveWiring = openVaultsFn
    ? stripDeadFalseBranches(maskStrings(openVaultsFn))
    : "";
  const hardcodedTrueFallback =
    /\bAllowPrivateFSFallback\s*:\s*true\b/.test(liveWiring) ||
    (() => {
      const m = /\bAllowPrivateFSFallback\s*:\s*([A-Za-z_]\w*)\b/.exec(
        liveWiring,
      );
      return Boolean(
        m &&
        new RegExp(`\\b${m[1]}(?:\\s+bool)?\\s*:?=\\s*true\\b`).test(
          liveWiring,
        ),
      );
    })();
  if (!openVaultsFn || hardcodedTrueFallback) {
    violations.push(
      "local_vault_wiring.go openDaemonVaults must never hardcode AllowPrivateFSFallback: true in production (#1546).",
    );
  }

  // 2. credentialvault/store.go ClearAll must remove fallbackKeyFile and wipe s.masterKey (#1546).
  const clearAllFn = readGoFn(storeGo, "ClearAll");
  const liveClear = clearAllFn
    ? stripDeadFalseBranches(maskStrings(clearAllFn))
    : "";
  const clearsFallbackAndMemory =
    Boolean(clearAllFn) &&
    /\bfallbackKeyFile\b/.test(liveClear) &&
    /\bos\.Remove\s*\(/.test(liveClear) &&
    /\bZeroBytes\s*\(\s*s\.masterKey\s*\)/.test(liveClear) &&
    /\bs\.masterKey\s*=\s*nil\b/.test(liveClear);
  if (!clearsFallbackAndMemory) {
    violations.push(
      "credentialvault/store.go ClearAll must delete fallbackKeyFile and zero/nil s.masterKey (#1546).",
    );
  }

  // 3. Desktop credential-vault.ts: #ensureUnlocked fails closed on keyring error,
  // #requestUnlockedDaemon re-unlocks on 423 VAULT_LOCKED, and clearAll calls clearKey() (#1546).
  const ensureFn = readTsMethod(desktopVaultTs, "#ensureUnlocked");
  const reqUnlockedFn = readTsMethod(desktopVaultTs, "#requestUnlockedDaemon");
  const desktopClearFn = readTsMethod(desktopVaultTs, "clearAll");
  if (!ensureFn || !reqUnlockedFn || !desktopClearFn) {
    violations.push(
      "Missing #ensureUnlocked, #requestUnlockedDaemon, or clearAll in apps/desktop/src/main/credential-vault.ts (#1546).",
    );
  } else {
    const liveEnsure = stripDeadFalseBranches(ensureFn);
    const ensureThrowsOnKeyringFailure =
      /if\s*\(\s*!\s*loaded\.ok\s*\|\|\s*!\s*loaded\.key\s*\)\s*\{[\s\S]*?\bthrow\s+new\s+Error\b/.test(
        liveEnsure,
      ) && !/\/credential-vault\/status/.test(liveEnsure);
    if (!ensureThrowsOnKeyringFailure) {
      violations.push(
        "Desktop credential-vault.ts #ensureUnlocked must throw fail-closed when safeStorage/keyring fails and never fall back to /credential-vault/status privatefs (#1546).",
      );
    }

    const liveReq = stripDeadFalseBranches(reqUnlockedFn);
    const retriesOnLocked =
      /\b(?:isVaultLockedResponse|423|VAULT_LOCKED)\b/.test(liveReq) &&
      /\bthis\.#daemonUnlocked\s*=\s*false\b/.test(liveReq) &&
      (liveReq.match(/\bthis\.#ensureUnlocked\s*\(\s*\)/g) ?? []).length >= 2;
    if (!retriesOnLocked) {
      violations.push(
        "Desktop credential-vault.ts #requestUnlockedDaemon must reset #daemonUnlocked and re-unlock once on 423 VAULT_LOCKED after daemon restart (#1546).",
      );
    }

    const liveDeskClear = stripDeadFalseBranches(desktopClearFn);
    if (
      !/\bthis\.#keyring\.clearKey\s*\(\s*\)/.test(liveDeskClear) ||
      !/\bthis\.#daemonUnlocked\s*=\s*false\b/.test(liveDeskClear)
    ) {
      violations.push(
        "Desktop credential-vault.ts clearAll must invoke this.#keyring.clearKey() and reset this.#daemonUnlocked = false (#1546).",
      );
    }
  }

  return violations;
}

/**
 * Guard 50 (Zero-Debt, #1543 + #1544 + #1545 + #1546):
 * Permanently locks Credential Vault Fill-Not-Reveal, live URL/airgap/DOM verification,
 * HTTPS-only & per-Agent session isolation, and Keychain-only production wiring.
 */
export function checkCredentialVaultFillNotRevealAndKeychainBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "credential-vault-fill-not-reveal-and-keychain-boundary";
  const rels = {
    manager: "apps/computer/local-daemon/internal/linger/localtools/manager.go",
    evidence:
      "apps/computer/local-daemon/internal/linger/localtools/evidence.go",
    credVault:
      "apps/computer/local-daemon/internal/linger/localtools/credential_vault.go",
    memory: "apps/computer/local-daemon/internal/credentialvault/memory.go",
    domain: "apps/computer/local-daemon/internal/credentialvault/domain.go",
    store: "apps/computer/local-daemon/internal/credentialvault/store.go",
    wiring:
      "apps/computer/local-daemon/cmd/linger-computer-daemon/local_vault_wiring.go",
    secureForm: "apps/teamhub/internal/typedcard/decision_secure_form.go",
    desktopVault: "apps/desktop/src/main/credential-vault.ts",
  };
  const { missing, loaded } = loadFilesForGuard(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const rawViolations = [
    ...verifyVaultLiveUrlAndAirgapInvariants(
      loaded.manager,
      loaded.evidence,
      loaded.credVault,
    ),
    ...verifyScrubberAndHttpsAndSecureFormInvariants(
      loaded.memory,
      loaded.domain,
      loaded.secureForm,
      loaded.credVault,
    ),
    ...verifyKeychainOnlyAndClearAllInvariants(
      loaded.wiring,
      loaded.store,
      loaded.desktopVault,
    ),
  ];
  const violations = rawViolations.map((msg) => `[${guardId}] ${msg}`);

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      violationCount: violations.length,
    },
    violations,
    ratchetDownCandidates: [],
  };
}

function advisorOwnerResolvesAgentSponsorWithoutHumansZero(eventUpgradeGo) {
  const fn = readGoFn(eventUpgradeGo, "resolveAdvisorOwnerActorID");
  if (!fn) return false;
  const liveFn = stripDeadFalseBranches(maskStrings(fn));
  // Must NOT fall back to arbitrary humans[0] via ListActiveHumanRoomMemberIDs (#1548).
  if (
    /\bListActiveHumanRoomMemberIDs\b/.test(liveFn) ||
    /\bhumans\s*\[\s*0\s*\]/.test(liveFn)
  ) {
    return false;
  }
  // Must resolve Agent sponsor explicitly (e.g. ResolveReminderAgentSponsor / sponsor lookup).
  return /\b(?:ResolveReminderAgentSponsor|SponsorActorID|ResolveAgentSponsor|AgentSponsor)\b/.test(
    liveFn,
  );
}

function goFunctionGatesUpgradeAdviceOnExternalNonOwner(fnBody) {
  if (!fnBody) return false;
  const live = stripDeadFalseBranches(maskStrings(fnBody));
  const enrichIdx = live.search(
    /\b(?:enrichRemindersWithUpgradeAdvice|enrichSingleReminderWithUpgradeAdvice)\s*\(/,
  );
  if (enrichIdx < 0) return false;

  // Accept either enclosing `if !authority.ExternalNonOwner { ... enrich... }` OR
  // early return `if authority.ExternalNonOwner { return ... }` before enrich.
  const beforeEnrich = live.slice(0, enrichIdx);
  const earlyReturn = hasGoRejectingReturnIf(
    beforeEnrich,
    (cond) =>
      /\bExternalNonOwner\b/.test(cond) &&
      !/!\s*[A-Za-z_.]*ExternalNonOwner\b/.test(cond) &&
      !/\bExternalNonOwner\s*==\s*false\b/.test(cond),
  );
  if (earlyReturn) return true;

  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(beforeEnrich)) !== null) {
    const bIdx = findGoIfOpenBrace(live, m.index + 2);
    if (bIdx < 0 || bIdx > enrichIdx) continue;
    const cond = live.slice(m.index + 2, bIdx);
    const body = scanBalancedBraces(live, bIdx);
    if (!body || bIdx + body.length <= enrichIdx) continue;
    if (
      /(?:!\s*[A-Za-z_.]*ExternalNonOwner\b|\bExternalNonOwner\s*==\s*false\b)/.test(
        cond,
      ) &&
      !/\bExternalNonOwner\s*==\s*true\b/.test(cond)
    ) {
      return true;
    }
  }
  return false;
}

function eventUpgradeSuppressedForExternalNonOwner(
  reminderServiceGo,
  agentRoutinesGo,
) {
  const listFn = readGoFn(reminderServiceGo, "List");
  const getFn = readGoFn(reminderServiceGo, "Get");
  if (!listFn || !getFn) return false;

  // Option A: Service layer gates BOTH List and Get enrichment on !authority.ExternalNonOwner.
  if (
    goFunctionGatesUpgradeAdviceOnExternalNonOwner(listFn) &&
    goFunctionGatesUpgradeAdviceOnExternalNonOwner(getFn)
  ) {
    return true;
  }

  // Option B: Agent API layer explicitly gates EventUpgradeSuggestion on !ExternalNonOwner
  // or clears EventUpgradeSuggestion = nil inside a positive ExternalNonOwner branch (#1548).
  const modelFn = readGoFn(agentRoutinesGo, "agentRoutineModel");
  const liveModel = modelFn ? stripDeadFalseBranches(maskStrings(modelFn)) : "";
  let gatesModelSuggestion = false;
  if (liveModel) {
    const ifRe = /\bif\b/g;
    let im;
    while ((im = ifRe.exec(liveModel)) !== null) {
      const bIdx = findGoIfOpenBrace(liveModel, im.index + 2);
      if (bIdx < 0) continue;
      const cond = liveModel.slice(im.index + 2, bIdx);
      const body = scanBalancedBraces(liveModel, bIdx);
      if (!body) continue;
      if (
        /(?:!\s*[A-Za-z_.]*ExternalNonOwner\b|\bExternalNonOwner\s*==\s*false\b)/.test(
          cond,
        ) &&
        /\bEventUpgradeSuggestion\b/.test(body)
      ) {
        gatesModelSuggestion = true;
        break;
      }
      if (
        /\bExternalNonOwner\b/.test(cond) &&
        !/!\s*[A-Za-z_.]*ExternalNonOwner\b/.test(cond) &&
        /\bEventUpgradeSuggestion\s*=\s*nil\b/.test(body)
      ) {
        gatesModelSuggestion = true;
        break;
      }
    }
  }
  const liveAgent = stripDeadFalseBranches(maskStrings(agentRoutinesGo));
  let stripsBeforeRender = false;
  const agentIfRe = /\bif\b/g;
  let aim;
  while ((aim = agentIfRe.exec(liveAgent)) !== null) {
    const bIdx = findGoIfOpenBrace(liveAgent, aim.index + 2);
    if (bIdx < 0) continue;
    const cond = liveAgent.slice(aim.index + 2, bIdx);
    if (
      !/\bExternalNonOwner\b/.test(cond) ||
      /!\s*[A-Za-z_.]*ExternalNonOwner\b/.test(cond)
    ) {
      continue;
    }
    const body = scanBalancedBraces(liveAgent, bIdx);
    if (body && /\bEventUpgradeSuggestion\s*=\s*nil\b/.test(body)) {
      stripsBeforeRender = true;
      break;
    }
  }
  return gatesModelSuggestion || stripsBeforeRender;
}

function extractSqlQueryBlock(sqlSource, queryName) {
  const markerRe = new RegExp(`--\\s*name:\\s*${queryName}\\b[^\\n]*\\n`);
  const match = markerRe.exec(sqlSource);
  if (!match) return null;
  const start = match.index + match[0].length;
  const rest = sqlSource.slice(start);
  const nextMarker = rest.search(/\n--\s*name:\s*/);
  const rawBlock = nextMarker >= 0 ? rest.slice(0, nextMarker) : rest;
  // Strip SQL line comments so commented-out clauses never spoof the guard.
  return rawBlock.replace(/--[^\n]*/g, "");
}

function protectedRoutinesAndEventUpgradeAuthzHardened(
  reminderServiceGo,
  eventUpgradeGo,
  reminderSql,
) {
  // 1. touchesProtectedRoutineFields must protect BOTH QuietWhenUnchanged and FailLoudOnMissingSource (#1549).
  const touchesFn = readGoFn(
    reminderServiceGo,
    "touchesProtectedRoutineFields",
  );
  if (!touchesFn) return false;
  const liveTouches = stripDeadFalseBranches(maskStrings(touchesFn));
  if (
    !/\binput\.QuietWhenUnchanged\s*!=\s*nil\b/.test(liveTouches) ||
    !/\binput\.FailLoudOnMissingSource\s*!=\s*nil\b/.test(liveTouches)
  ) {
    return false;
  }

  // 2. ApplyEventUpgrade, DismissEventUpgrade, and RollbackEventUpgrade must ALL enforce
  // authorizeProtectedRoutineUpdateTx, authorizeEventListenerOwnerTx, and guardInternalQuotaResetMutationTx
  // (never discarding the returned error via `_ = ...`, #1549).
  for (const fnName of [
    "ApplyEventUpgrade",
    "DismissEventUpgrade",
    "RollbackEventUpgrade",
  ]) {
    const fn = readGoFn(eventUpgradeGo, fnName);
    if (!fn) return false;
    const liveFn = stripDeadFalseBranches(maskStrings(fn));
    for (const guardFn of [
      "authorizeProtectedRoutineUpdateTx",
      "authorizeEventListenerOwnerTx",
      "guardInternalQuotaResetMutationTx",
    ]) {
      const checkedCallRe = new RegExp(
        `(?:\\bif\\s+[A-Za-z_]\\w*\\s*:?=\\s*${guardFn}\\s*\\(|\\b(?!_\\b)[A-Za-z_]\\w*\\s*:?=\\s*${guardFn}\\s*\\()`,
      );
      if (!checkedCallRe.test(liveFn)) return false;
    }
  }

  // 3. UpdateRoomReminder SQL must clear stale event_upgrade_rollback_cadence to NULL,
  // and RollbackRoomReminderEventUpgrade SQL must NOT hardcode `enabled = true` (#1549).
  const updateSql = extractSqlQueryBlock(reminderSql, "UpdateRoomReminder");
  const rollbackSql = extractSqlQueryBlock(
    reminderSql,
    "RollbackRoomReminderEventUpgrade",
  );
  if (!updateSql || !rollbackSql) return false;
  const clearsStaleRollback =
    /\bevent_upgrade_rollback_cadence\s*=\s*(?:NULL\b|CASE\b[\s\S]*?\bTHEN\s+NULL\b)/i.test(
      updateSql,
    );
  const hardcodesEnabledTrue = /\benabled\s*=\s*true\b/i.test(rollbackSql);
  return clearsStaleRollback && !hardcodesEnabledTrue;
}

function herdrWorkbenchFiltersNullTerminals(workbenchTsx, treeTs) {
  const filterFn = readTsBlockWave5(treeTs, "filterTerminals");
  if (!filterFn) return false;

  // Option A: filterTerminals itself guards null/non-object terminal entries BEFORE readTerminalLabels(term).
  // Keep string literals unmasked so `typeof term !== "object"` remains recognizable.
  const liveFilter = stripDeadFalseBranches(filterFn);
  const readLabelsIdx = liveFilter.search(/\breadTerminalLabels\s*\(/);
  if (readLabelsIdx > 0) {
    const beforeRead = liveFilter.slice(0, readLabelsIdx);
    const ifRe = /\bif\s*\(/g;
    let m;
    while ((m = ifRe.exec(beforeRead)) !== null) {
      const cond = readBalancedParens(beforeRead, m.index + m[0].length - 1);
      if (!cond) continue;
      if (
        /(?:!\s*term\b|\bterm\s*===?\s*null\b|\btypeof\s+term\s*!==?\s*["']object["'])/.test(
          cond,
        )
      ) {
        const tail = beforeRead
          .slice(m.index + m[0].length - 1 + cond.length)
          .trimStart();
        if (
          /^return\s+false\b/.test(tail) ||
          (tail.startsWith("{") && /\breturn\s+false\b/.test(tail))
        ) {
          return true;
        }
      }
    }
  }

  // Option B: herdr-core-workbench.tsx filters null entries directly on terminalsQuery.data?.terminals.
  const liveWorkbench = stripDeadFalseBranches(maskStrings(workbenchTsx));
  if (
    /\bconst\s+allTerminals\s*=\s*terminalsQuery\.data\?\.terminals\s*\?\?\s*EMPTY_TERMINALS\b/.test(
      liveWorkbench,
    )
  ) {
    return false;
  }
  return (
    /\bArray\.isArray\s*\(\s*terminalsQuery\.data\?\.terminals\s*\)\s*\?\s*terminalsQuery\.data\.terminals\.filter\s*\(/.test(
      liveWorkbench,
    ) ||
    /\(\s*Array\.isArray\s*\(\s*terminalsQuery\.data\?\.terminals\s*\)\s*\?\s*terminalsQuery\.data\.terminals\s*:\s*[^)]+\)\s*\.filter\s*\(/.test(
      liveWorkbench,
    ) ||
    /\(\s*terminalsQuery\.data\?\.terminals\s*\?\?\s*[^)]+\)\s*\.filter\s*\(/.test(
      liveWorkbench,
    ) ||
    /\bterminalsQuery\.data\?\.terminals\?\.filter\s*\(/.test(liveWorkbench)
  );
}

/**
 * Guard 51 (Monotonic Subset, #1548 + #1549 + #1463):
 * Tracks all remaining open P0 security and crash boundaries across Protected
 * Routines, EventUpgradeSuggestion isolation, and Herdr Core terminal null safety.
 */
export function checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "protected-routines-event-upgrade-and-herdr-null-boundary";
  const rels = {
    eventUpgrade: "apps/teamhub/internal/reminder/event_upgrade.go",
    reminderService: "apps/teamhub/internal/reminder/service.go",
    agentRoutines:
      "apps/teamhub/internal/app/contract_server_agent_routines.go",
    reminderSql: "apps/teamhub/internal/store/queries/reminder.sql",
    herdrWorkbench: "apps/web/src/features/herdr-core/herdr-core-workbench.tsx",
    herdrTree: "apps/web/src/features/herdr-core/tree.ts",
  };
  const { missing, loaded } = loadFilesForGuard(repoRoot, guardId, rels);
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
  if (!advisorOwnerResolvesAgentSponsorWithoutHumansZero(loaded.eventUpgrade)) {
    observedGaps.push("event-upgrade:no-humans0-cross-human-owner-fallback");
  }
  if (
    !eventUpgradeSuppressedForExternalNonOwner(
      loaded.reminderService,
      loaded.agentRoutines,
    )
  ) {
    observedGaps.push(
      "event-upgrade:external-non-owner-suggestion-suppression",
    );
  }
  if (
    !protectedRoutinesAndEventUpgradeAuthzHardened(
      loaded.reminderService,
      loaded.eventUpgrade,
      loaded.reminderSql,
    )
  ) {
    observedGaps.push(
      "protected-routines:quiet-fail-loud-and-event-upgrade-authz",
    );
  }
  if (
    !herdrWorkbenchFiltersNullTerminals(loaded.herdrWorkbench, loaded.herdrTree)
  ) {
    observedGaps.push("herdr-web:terminals-null-element-filter");
  }

  observedGaps.sort();
  const effectiveBaseline = loadEffectiveBaseline(baseline);
  const monotonic = evaluateMonotonic({
    guardId,
    baselineKey: "protected_routines_and_herdr_null_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.protected_routines_and_herdr_null_legacy_gaps,
    violationMessages: {
      "event-upgrade:external-non-owner-suggestion-suppression": `[${guardId}] EventUpgradeSuggestion must be suppressed for ExternalNonOwner tainted runs across ${rels.reminderService} / ${rels.agentRoutines} (#1548).`,
      "event-upgrade:no-humans0-cross-human-owner-fallback": `[${guardId}] resolveAdvisorOwnerActorID (${rels.eventUpgrade}) must resolve an Agent caller's Sponsor instead of falling back to ListActiveHumanRoomMemberIDs / humans[0] (#1548).`,
      "herdr-web:terminals-null-element-filter": `[${guardId}] ${rels.herdrWorkbench} / ${rels.herdrTree} must filter null entries out of terminalsQuery.data?.terminals before reading terminal labels (#1463).`,
      "protected-routines:quiet-fail-loud-and-event-upgrade-authz": `[${guardId}] ${rels.reminderService}, ${rels.eventUpgrade}, and ${rels.reminderSql} must protect QuietWhenUnchanged/FailLoudOnMissingSource, guard Apply/Dismiss/RollbackEventUpgrade, clear stale rollback cadence on update, and preserve enabled on rollback (#1549).`,
    },
    ratchetReason: (gap) =>
      `Protected Routines / Herdr gap "${gap}" is now fixed; tighten protected_routines_and_herdr_null_legacy_gaps in ratchet-baselines.json (#1548/#1549/#1463).`,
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

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const checks = [
    checkCredentialVaultFillNotRevealAndKeychainBoundary(),
    checkProtectedRoutinesEventUpgradeAndHerdrNullBoundary(),
  ];
  const violations = checks.flatMap((entry) => entry.violations);
  const ratchetDownCandidates = checks.flatMap(
    (entry) => entry.ratchetDownCandidates,
  );
  const summary = {
    ok: violations.length === 0,
    checks,
    violations,
    ratchetDownCandidates,
  };
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    for (const entry of checks) {
      process.stdout.write(`${entry.ok ? "PASS" : "FAIL"} ${entry.id}\n`);
    }
    for (const msg of violations) {
      process.stderr.write(`  - ${msg}\n`);
    }
  }
  process.exitCode = summary.ok ? 0 : 1;
}
