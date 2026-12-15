#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchet for Guard 53 (Round 38 security lock, PR #1595 + PR #1598):
// - Local-Daemon Auto-Review & Read-Only Sweep (#1510, #1431):
//   * canHonorAutoReviewExplicitAllow fails closed at tail, recursively confines all file write targets,
//     and parses shell commands via parseShell / parsePowerShellSteps rejecting pipes/heredocs/redirects
//   * classifyConnectedApp normalizes camelCase/snake_case tokens and inspects inner apps_execute slugs
//   * checkReadOnlySweepProtectedPaths recursively collects all normalized path-suffixed keys without short-circuiting
// - Cross-Stack Teach-a-Task Privacy Parity (#1518, #1519):
//   * Mixed-separator credit card regex (no `\1` backreference) across Service-Kit & Desktop DOM hook
//   * CamelCase splitting, NUL stripping, & trailing-digit field/URL/auth-path boundaries in Service-Kit
// - TeamHub Round-38 Security & PG17 Boundaries (#1587, #1432, #1495, #1491, #1512, #1494):
//   * No invalid local_computers.id (`lc.id` / `SELECT id FROM local_computers`) or `revoked_reason = 'suspended'`
//   * Recursive NUL/UTF-8 rejection (`400 INVALID_CARD`) on TypedCard & IM channel decision endpoints
//   * Team Bot Unicode whitespace (`unicode.IsSpace` / `\p{Z}`) redaction in leak_guard.go
//   * Connector autonomy irreversible/enterprise-lock check before WritePolicyAlwaysAllow, revoke resetting
//     `write_policy = 'auto'`, and SLACK_SEND_MESSAGE draft edit stripping stale `blocks`/`attachments`

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock as extractGoFnG53,
  stripGoSourceComments as stripGoG53,
} from "./security-boundary-ratchet.mjs";
import {
  readBalancedBraces as readBracesG53,
  stripCStyleComments as stripTsG53,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { extractSwitchCaseBodies as extractCasesG53 } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import {
  findGoIfOpenBrace as findGoIfG53,
  goStringLiteralPattern as goStrLitG53,
  isAlwaysFalseExpr as isFalseG53,
  readBalancedParens as readParensG53,
  REPO_ROOT_DEFAULT,
  stripDeadFalseBranches as stripDeadG53,
} from "./wave4-static-analysis-helpers.mjs";

function loadGuard53Sources(repoRoot, guardId, relMap) {
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(relMap)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    loaded[k] = rel.endsWith(".go") ? stripGoG53(raw) : stripTsG53(raw);
  }
  return { missing, loaded };
}

function hasLiveGoIf(liveCode, condPred, bodyPred) {
  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(liveCode)) !== null) {
    const bIdx = findGoIfG53(liveCode, m.index + 2);
    if (bIdx < 0) continue;
    const cond = liveCode.slice(m.index + 2, bIdx);
    if (isFalseG53(cond)) continue;
    const body = readBracesG53(liveCode, bIdx);
    if (!body) continue;
    if (condPred(cond) && bodyPred(body)) return true;
  }
  return false;
}

function verifyDaemonAutoReviewAndSweepLocks(
  autoReviewGo,
  heuristicsGo,
  readOnlySweepGo,
) {
  const violations = [];

  // 1. canHonorAutoReviewExplicitAllow must fail closed at tail, check all extracted file write targets,
  // and delegate shell tools to autoReviewShellCommandAllowed (#1510).
  const explicitFn = extractGoFnG53(
    autoReviewGo,
    "canHonorAutoReviewExplicitAllow",
  );
  const shellFn = extractGoFnG53(autoReviewGo, "autoReviewShellCommandAllowed");
  let autoReviewHardened = false;
  if (explicitFn && shellFn) {
    const liveExplicit = stripDeadG53(explicitFn);
    const endsFailClosed =
      /\breturn\s+false\s*\}\s*$/.test(liveExplicit) &&
      !/\bdefault\s*:\s*return\s+true\b/.test(liveExplicit);
    const checksWriteTargets =
      /\bextractFileWriteTargets\s*\(/.test(liveExplicit) &&
      hasLiveGoIf(
        liveExplicit,
        (c) => /!\s*autoReviewFileTargetAllowed\s*\(/.test(c),
        (b) => /\breturn\s+false\b/.test(b),
      );
    const delegatesShell = /\breturn\s+autoReviewShellCommandAllowed\s*\(/.test(
      liveExplicit,
    );

    const liveShell = stripDeadG53(shellFn);
    const parsesBothShells =
      /\bparsePowerShellSteps\s*\(/.test(liveShell) &&
      /\bparseShell\s*\(/.test(liveShell);
    const blocksPipeAndHeredoc = hasLiveGoIf(
      liveShell,
      (c) =>
        /\bstep\.pipeIn\b/.test(c) &&
        /\bstep\.pipeOut\b/.test(c) &&
        /\bstep\.heredoc\b/.test(c),
      (b) => /\breturn\s+false\b/.test(b),
    );
    autoReviewHardened =
      endsFailClosed &&
      checksWriteTargets &&
      delegatesShell &&
      parsesBothShells &&
      blocksPipeAndHeredoc;
  }
  if (!autoReviewHardened) {
    violations.push(
      "autoreview_lingerx.go must keep canHonorAutoReviewExplicitAllow fail-closed (ending in return false), check all extractFileWriteTargets via autoReviewFileTargetAllowed, and parse shell steps via parseShell/parsePowerShellSteps blocking pipes and heredocs (#1510).",
    );
  }

  // 2. heuristics.go classifyConnectedApp must normalize camelCase/snake_case tokens and inspect inner apps_execute slugs (#1510).
  const connFn = extractGoFnG53(heuristicsGo, "classifyConnectedApp");
  let heuristicsHardened = false;
  if (connFn) {
    const liveConn = stripDeadG53(connFn);
    const normalizesTokens =
      /(?:^|[\n;{])[ \t]*(?!_\b)[A-Za-z_]\w*\s*:?=\s*[^\n;{}]*\bnormalizeIdentifierTokens\s*\(/m.test(
        liveConn,
      );
    const inspectsInnerSlugs =
      /(?:^|[\n;{])[ \t]*(?!_\b)[A-Za-z_]\w*\s*:?=\s*[^\n;{}]*\bextractConnectedAppInnerSlugs\s*\(/m.test(
        liveConn,
      );
    const matchesIrreversible =
      /\bpaymentHintRe\.MatchString\s*\(/.test(liveConn) &&
      /\bdeleteHintRe\.MatchString\s*\(/.test(liveConn) &&
      /\bconnectedAppSendRe\.MatchString\s*\(/.test(liveConn);
    heuristicsHardened =
      normalizesTokens && inspectsInnerSlugs && matchesIrreversible;
  }
  if (!heuristicsHardened) {
    violations.push(
      "autoreview/heuristics.go classifyConnectedApp must normalize identifier tokens and inspect inner apps_execute slugs before matching payment/delete/outbound rules (#1510).",
    );
  }

  // 3. read_only_sweep.go must recursively collect and confine all normalized path-suffixed keys (#1431).
  const checkPathsFn = extractGoFnG53(
    readOnlySweepGo,
    "checkReadOnlySweepProtectedPaths",
  );
  const isPathKeyFn = extractGoFnG53(readOnlySweepGo, "isReadOnlySweepPathKey");
  const collectFn = extractGoFnG53(readOnlySweepGo, "collectSweepPaths");
  let sweepHardened = false;
  if (checkPathsFn && isPathKeyFn && collectFn) {
    const liveCheck = stripDeadG53(checkPathsFn);
    const liveKey = stripDeadG53(isPathKeyFn);
    const liveCollect = stripDeadG53(collectFn);

    const confinesAll =
      /\bcollectSweepPaths\s*\(/.test(liveCheck) &&
      /\bfor\b[\s\S]*?\bconfineSweepPath\s*\(/.test(liveCheck);
    const coversSuffixes = ["path", "dir", "directory", "file"].every((sfx) =>
      new RegExp(
        `\\bstrings\\.HasSuffix\\s*\\([^,)]+,\\s*${goStrLitG53(sfx)}\\s*\\)`,
      ).test(liveKey),
    );
    const recursesNested =
      /\bnormalizeSweepKey\s*\(/.test(liveCollect) &&
      /\bcase\s+map\[string\]any\s*:/.test(liveCollect) &&
      /\bcase\s+\[\]any\s*:/.test(liveCollect) &&
      (liveCollect.match(/\bcollectSweepPaths\s*\(/g) ?? []).length >= 2;
    sweepHardened = confinesAll && coversSuffixes && recursesNested;
  }
  if (!sweepHardened) {
    violations.push(
      "read_only_sweep.go must recursively collect all normalized path/dir/directory/file keys via collectSweepPaths and confine every path via confineSweepPath without short-circuiting (#1431).",
    );
  }

  return violations;
}

function verifyTeachTaskPrivacyParityLocks(serviceKitTs, domHookTs) {
  const violations = [];

  // 1. Service-Kit teach-task-privacy.ts: mixed-separator card regex (no \1 backreference),
  // camelCase splitting, NUL stripping, and trailing-digit boundaries (#1518/#1519).
  const liveKit = stripDeadG53(serviceKitTs);
  const ccDecl = /const\s+CREDIT_CARD_CANDIDATE_RE\s*=\s*([^;]+);/.exec(
    liveKit,
  );
  const ccMixedSep =
    Boolean(ccDecl) &&
    !/\\1/.test(ccDecl[1]) &&
    /\[ -\]\?\\d\{4\}\[ -\]\?\\d\{4\}/.test(ccDecl[1]);
  const camelSplit =
    /\bfunction\s+normalizeIdentifierWords\b/.test(liveKit) &&
    /\(\[a-z\]\)\(\[A-Z\]\)/.test(liveKit) &&
    /\bstripNulBytes\s*\(/.test(liveKit);
  const digitBoundariesOk = [
    "PASSWORD_FIELD_HINT_RE",
    "VERIFICATION_CODE_HINT_RE",
    "SENSITIVE_URL_PARAM_RE",
    "SENSITIVE_AUTH_PATH_RE",
  ].every((name) => {
    const m = new RegExp(`const\\s+${name}\\s*=\\s*([^;]+);`).exec(liveKit);
    return (
      Boolean(m) &&
      /(?:\(\?:\\d\+\)\?|\\d\*)/.test(m[1]) &&
      /\[\^a-z0-9\]/.test(m[1])
    );
  });
  if (!ccMixedSep || !camelSplit || !digitBoundariesOk) {
    violations.push(
      "packages/service-kit/src/teach-task-privacy.ts must keep mixed-separator CREDIT_CARD_CANDIDATE_RE (no \\1 backreference), camelCase normalizeIdentifierWords, and (?:\\d+)? + [^a-z0-9] boundaries across password/OTP/URL-param/auth-path regexes (#1518/#1519).",
    );
  }

  // 2. Desktop browser-dom-hook.ts: mirror mixed-separator card regex without \1 backreference (#1518).
  const liveDom = stripDeadG53(domHookTs);
  const domCardLine = liveDom
    .split("\n")
    .find((line) => /3\[47\]\\d\{2\}/.test(line));
  const domCardMixedSep =
    Boolean(domCardLine) &&
    !/\\1/.test(domCardLine) &&
    /\[ -\]\?\\d\{4\}\[ -\]\?\\d\{4\}\[ -\]\?\\d\{4\}/.test(domCardLine);
  if (!domCardMixedSep) {
    violations.push(
      "apps/desktop/src/main/teach-task/browser-dom-hook.ts must mirror mixed-separator credit card matching without \\1 backreference in DOM_SECRET_VALUE_RES (#1518).",
    );
  }

  return violations;
}

function verifyTeamHubRound38Locks(loaded) {
  const violations = [];

  // 1. PG17 local_computers.computer_id & revoked_reason = 'admin_revoked' (#1587/#1432).
  const invalidLocalCompIdRe =
    /\blc\.id\b|\bSELECT\s+id\s+FROM\s+local_computers\b/i;
  if (
    invalidLocalCompIdRe.test(loaded.agentCredSvc) ||
    invalidLocalCompIdRe.test(loaded.enterprisePgRepo) ||
    !/\bcomputer_id\b/.test(loaded.agentCredSvc) ||
    !/\bSELECT\s+computer_id\s+FROM\s+local_computers\b/i.test(
      loaded.enterprisePgRepo,
    ) ||
    /\brevoked_reason\s*=\s*'suspended'/i.test(loaded.enterprisePgRepo)
  ) {
    violations.push(
      "agentcredential/service.go and enterprise/service/postgres_repository.go must query local_computers.computer_id (never lc.id / SELECT id FROM local_computers) and never set auth_sessions.revoked_reason = 'suspended' (#1587/#1432).",
    );
  }

  // 2. TypedCard recursive NUL/UTF-8 rejection returning 400 INVALID_CARD (#1495).
  const hasNulFn = extractGoFnG53(loaded.decisionVal, "HasInvalidNULOrUTF8");
  const hasCmdFn = extractGoFnG53(
    loaded.decisionVal,
    "HasInvalidDecisionCommandStrings",
  );
  const valOk =
    Boolean(hasNulFn && hasCmdFn) &&
    /\bstrings\.(?:IndexByte|ContainsRune)\s*\(/.test(stripDeadG53(hasNulFn)) &&
    /!\s*utf8\.ValidString\s*\(/.test(stripDeadG53(hasNulFn)) &&
    /\bhasInvalidNULOrUTF8Value\s*\(\s*cmd\.Links\s*\)/.test(
      stripDeadG53(hasCmdFn),
    ) &&
    /\bhasInvalidNULOrUTF8Value\s*\(\s*cmd\.AttachmentUploadIDs\s*\)/.test(
      stripDeadG53(hasCmdFn),
    ) &&
    /\bhasInvalidNULOrUTF8Value\s*\(\s*cmd\.Answers\s*\)/.test(
      stripDeadG53(hasCmdFn),
    );
  const liveDecisionHandlers = stripDeadG53(loaded.decisionHandlers);
  const decideCallIdx = liveDecisionHandlers.search(/\.DecideDecision\s*\(/);
  const preDecideHandlers =
    decideCallIdx >= 0
      ? liveDecisionHandlers.slice(0, decideCallIdx)
      : liveDecisionHandlers;
  const decideHandlerGuarded =
    decideCallIdx >= 0 &&
    hasLiveGoIf(
      preDecideHandlers,
      (c) => /\bHasInvalidDecisionCommandStrings\s*\(/.test(c),
      (b) => /\bwriteInvalidCardError\s*\(/.test(b) && /\breturn\b/.test(b),
    );
  const imStateFn = extractGoFnG53(
    loaded.imHandlers,
    "getInternalIMChannelDecisionState",
  );
  const imDecideFn = extractGoFnG53(
    loaded.imHandlers,
    "decideInternalIMChannelDecision",
  );
  let imHandlersGuarded = false;
  if (imStateFn && imDecideFn) {
    const liveImState = stripDeadG53(imStateFn);
    const openIdx = liveImState.search(/\.CheckDecisionOpen\s*\(/);
    const liveImDecide = stripDeadG53(imDecideFn);
    const verifiedIdx = liveImDecide.search(/\.DecideCardVerified\s*\(/);
    imHandlersGuarded =
      openIdx > 0 &&
      verifiedIdx > 0 &&
      hasLiveGoIf(
        liveImState.slice(0, openIdx),
        (c) => /\bHasInvalidNULOrUTF8\s*\(/.test(c),
        (b) => /\bwriteInvalidCardError\s*\(/.test(b) && /\breturn\b/.test(b),
      ) &&
      hasLiveGoIf(
        liveImDecide.slice(0, verifiedIdx),
        (c) => /\bHasInvalidNULOrUTF8\s*\(/.test(c),
        (b) => /\bwriteInvalidCardError\s*\(/.test(b) && /\breturn\b/.test(b),
      );
  }
  if (!valOk || !decideHandlerGuarded || !imHandlersGuarded) {
    violations.push(
      "TypedCard and IM decision handlers must keep recursive NUL-byte + UTF-8 validation (HasInvalidNULOrUTF8 / HasInvalidDecisionCommandStrings) returning 400 INVALID_CARD (#1495).",
    );
  }

  // 3. Team Bot leak_guard.go Unicode whitespace redaction (#1491).
  const liveLeakGuard = stripDeadG53(loaded.leakGuard);
  const fallbackFn = extractGoFnG53(
    loaded.leakGuard,
    "replaceCaseInsensitiveRegexFallback",
  );
  const liveFallback = fallbackFn ? stripDeadG53(fallbackFn) : "";
  const compileMatch = /\bregexp\.Compile\s*\(/.exec(liveFallback);
  const compileArgs = compileMatch
    ? readParensG53(
        liveFallback,
        compileMatch.index + compileMatch[0].length - 1,
      )
    : null;
  const handlesUnicodeSpace =
    hasLiveGoIf(
      liveLeakGuard,
      (c) => /\bunicode\.IsSpace\s*\(/.test(c),
      (b) => /\b(?:break|continue|return)\b/.test(b),
    ) &&
    Boolean(compileArgs) &&
    /\\p\{Z\}/.test(compileArgs);
  if (!handlesUnicodeSpace) {
    violations.push(
      "teambot/leak_guard.go must match Unicode whitespace via unicode.IsSpace and \\p{Z} so NBSP/ideographic spaces cannot bypass leak redaction (#1491).",
    );
  }

  // 4. Connector autonomy before WritePolicyAlwaysAllow, revoke write_policy reset, & Slack draft strip (#1512/#1494).
  const liveConnSvc = stripDeadG53(loaded.connAppSvc);
  const autonomyBind =
    /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*,\s*(?!_\b)([A-Za-z_]\w*)\s*,\s*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*[^\n;{}]*\bevaluateConnectorAutonomyBeforeExecute\s*\(/m.exec(
      liveConnSvc,
    );
  let autonomyGateOk = false;
  if (autonomyBind) {
    const [, irrevVar, lockedVar, disableVar] = autonomyBind;
    const afterBind = liveConnSvc.slice(autonomyBind.index);
    const irrevRe = new RegExp(`\\b${irrevVar}\\b`);
    const lockedRe = new RegExp(`\\b${lockedVar}\\b`);
    const disableRe = new RegExp(`\\b${disableVar}\\b`);
    autonomyGateOk =
      hasLiveGoIf(
        afterBind,
        (c) => irrevRe.test(c),
        (b) =>
          /\bhold\s*=\s*true\b/.test(b) &&
          /\bcanRemember\s*=\s*false\b/.test(b),
      ) &&
      hasLiveGoIf(
        afterBind,
        (c) => lockedRe.test(c) && disableRe.test(c),
        (b) => /\bhold\s*=\s*true\b/.test(b),
      );
  }

  const editBodyFn = extractGoFnG53(
    loaded.draftPayload,
    "applyEditedBodyToArguments",
  );
  let slackStripsRichFields = false;
  if (editBodyFn) {
    const liveEdit = stripDeadG53(editBodyFn);
    const swMatch = /\bswitch\b[^{]*\{/.exec(liveEdit);
    if (swMatch) {
      const swBody = readBracesG53(
        liveEdit,
        swMatch.index + swMatch[0].length - 1,
      );
      if (swBody) {
        const slackCase = extractCasesG53(swBody).find((c) =>
          new RegExp(goStrLitG53("SLACK_SEND_MESSAGE")).test(c.header),
        );
        if (slackCase) {
          const liveCase = stripDeadG53(slackCase.body);
          slackStripsRichFields =
            new RegExp(
              `\\bdelete\\s*\\(\\s*args\\s*,\\s*${goStrLitG53("blocks")}\\s*\\)`,
            ).test(liveCase) &&
            new RegExp(
              `\\bdelete\\s*\\(\\s*args\\s*,\\s*${goStrLitG53("attachments")}\\s*\\)`,
            ).test(liveCase);
        }
      }
    }
  }

  const revokeFn = extractGoFnG53(
    loaded.gradAutonomy,
    "RevokeRuntimeCategoryAutonomy",
  );
  const revokeResetsGrants =
    Boolean(revokeFn) &&
    /\bUPDATE\s+external_connection_agent_grants\b/i.test(
      stripDeadG53(revokeFn),
    ) &&
    /\bSET\s+write_policy\s*=\s*'auto'/i.test(stripDeadG53(revokeFn)) &&
    /\bwrite_policy\s*=\s*'always_allow'/i.test(stripDeadG53(revokeFn));

  if (!autonomyGateOk || !slackStripsRichFields || !revokeResetsGrants) {
    violations.push(
      "Connector autonomy must run evaluateConnectorAutonomyBeforeExecute before always_allow, RevokeRuntimeCategoryAutonomy must reset write_policy='always_allow' to 'auto', and SLACK_SEND_MESSAGE draft edits must delete stale blocks/attachments (#1512/#1494).",
    );
  }

  return violations;
}

/**
 * Guard 53 (Zero-Debt, PR #1595 + PR #1598):
 * Permanently locks Round-38 P0/P1 security fixes across Local-Daemon Auto-Review &
 * Read-Only Sweep, Cross-Stack Teach-a-Task Privacy, and TeamHub PG17/NUL/TeamBot/Autonomy.
 */
export function checkRound38AutoReviewSweepPrivacyAndTeamHubBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "round38-autoreview-sweep-privacy-and-teamhub-boundary";
  const rels = {
    autoReview:
      "apps/computer/local-daemon/internal/permission/autoreview_lingerx.go",
    heuristics: "apps/computer/local-daemon/internal/autoreview/heuristics.go",
    readOnlySweep:
      "apps/computer/local-daemon/internal/permission/read_only_sweep.go",
    serviceKitPrivacy: "packages/service-kit/src/teach-task-privacy.ts",
    domHook: "apps/desktop/src/main/teach-task/browser-dom-hook.ts",
    agentCredSvc: "apps/teamhub/internal/agentcredential/service.go",
    enterprisePgRepo:
      "apps/teamhub/internal/enterprise/service/postgres_repository.go",
    decisionVal:
      "apps/teamhub/internal/typedcard/decision_validation_lingerx.go",
    decisionHandlers:
      "apps/teamhub/internal/app/handlers_typed_card_decisions.go",
    imHandlers: "apps/teamhub/internal/app/handlers_im_channels.go",
    leakGuard: "apps/teamhub/internal/teambot/leak_guard.go",
    connAppSvc: "apps/teamhub/internal/agentconnectedapps/service.go",
    draftPayload:
      "apps/teamhub/internal/agentconnectedapps/draft_payload_lingerx.go",
    gradAutonomy:
      "apps/teamhub/internal/typedcard/graduated_autonomy_lingerx.go",
  };
  const { missing, loaded } = loadGuard53Sources(repoRoot, guardId, rels);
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
    ...verifyDaemonAutoReviewAndSweepLocks(
      loaded.autoReview,
      loaded.heuristics,
      loaded.readOnlySweep,
    ),
    ...verifyTeachTaskPrivacyParityLocks(
      loaded.serviceKitPrivacy,
      loaded.domHook,
    ),
    ...verifyTeamHubRound38Locks(loaded),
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

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const check = checkRound38AutoReviewSweepPrivacyAndTeamHubBoundary();
  const summary = {
    ok: check.ok,
    checks: [check],
    violations: check.violations,
    ratchetDownCandidates: check.ratchetDownCandidates,
  };
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    process.stdout.write(`${check.ok ? "PASS" : "FAIL"} ${check.id}\n`);
    for (const v of check.violations) {
      process.stderr.write(`  - ${v}\n`);
    }
  }
  process.exitCode = summary.ok ? 0 : 1;
}
