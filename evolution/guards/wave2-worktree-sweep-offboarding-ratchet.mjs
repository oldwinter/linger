#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchets for Local-Daemon worktree/precheck/sweep
// confinement and TeamHub Enterprise offboarding/suspension/SSO redirect safety:
// - Guard 41: Local-Daemon herdr_core worktree WorkspaceGrant + EvalSymlinks (#1430),
//   precheck git positional arg ConfinePath (#1431), and read_only_sweep Read/Grep
//   malformed-JSON fail-closed + symlink/workspace confinement (#1431)
// - Guard 42: TeamHub Enterprise OffboardMemberTx agent credential/registration &
//   pending-invite revocation, agentcredential membership verification, AcceptInvitationTx
//   offboarded overwrite rejection, UpdateMember suspension SSE severing (#1432), and
//   SSO sanitizePostLoginPath control-char/tab rejection (#1439)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readAllNonTestGoInDir,
  readBalancedBraces,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { extractSwitchCaseBodies } from "./wave2-taint-rbac-confinement-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function collectReachableGoBodies(rootBody, pkgCombinedGo, maxDepth = 2) {
  if (!rootBody) return [];
  const collected = [rootBody];
  const visited = new Set();
  const queue = [{ body: rootBody, depth: 0 }];
  while (queue.length > 0) {
    const { body, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    const callRe = /\b(?:[a-z]\w*\.)?([A-Za-z_]\w*)\s*\(/g;
    let cm;
    while ((cm = callRe.exec(body)) !== null) {
      const callee = cm[1];
      if (visited.has(callee)) continue;
      visited.add(callee);
      const nextBody = readGoFnBlock(pkgCombinedGo, callee);
      if (nextBody && nextBody !== body) {
        collected.push(nextBody);
        queue.push({ body: nextBody, depth: depth + 1 });
      }
    }
  }
  return collected;
}

function herdrWorktreeDispatchConfined(callHerdrFn, daemonCombinedGo) {
  if (!callHerdrFn) return false;
  const switchRe = /\bswitch\s+name\s*\{/g;
  let treeCaseBody = null;
  let fileCaseBody = null;
  let wtSwitchIdx = -1;
  let sw;
  while ((sw = switchRe.exec(callHerdrFn)) !== null) {
    const swBody = readBalancedBraces(callHerdrFn, sw.index + sw[0].length - 1);
    if (!swBody) continue;
    for (const clause of extractSwitchCaseBodies(swBody)) {
      if (/"worktree_tree"/.test(clause.header)) {
        treeCaseBody = clause.body;
        wtSwitchIdx = sw.index;
      }
      if (/"worktree_file"/.test(clause.header)) {
        fileCaseBody = clause.body;
        wtSwitchIdx = sw.index;
      }
    }
  }
  if (!treeCaseBody || !fileCaseBody) return false;

  // Option A: callHerdrCore itself blocks non-owner agentID before dispatching worktree_tree/worktree_file
  // (excluding attach-only `if name == "attach"` blocks).
  let beforeSwitch = callHerdrFn.slice(0, wtSwitchIdx);
  const attachIfRe = /\bif\s+[^{]*"attach"[^{]*\{/g;
  let am;
  while ((am = attachIfRe.exec(beforeSwitch)) !== null) {
    const openIdx = am.index + am[0].length - 1;
    const body = readBalancedBraces(beforeSwitch, openIdx);
    if (!body) break;
    beforeSwitch =
      beforeSwitch.slice(0, am.index) +
      " " +
      beforeSwitch.slice(openIdx + body.length);
    attachIfRe.lastIndex = 0;
  }
  const preSwitchOwnerGate =
    /\bif\s+[^{]*agentID\s*!=\s*ownerHerdrCoreAgentID[^{]*\{[\s\S]*?"forbidden"/.test(
      beforeSwitch,
    );
  if (preSwitchOwnerGate) return true;

  // Option B: Both worktree_tree and worktree_file pass agentID (or check ownerHerdrCoreAgentID)
  // AND their live call-graphs enforce BOTH symlink resolution and WorkspaceGrant/worktree authorization.
  const treePassesAgent =
    /\bherdrCoreWorktreeTree\s*\([^)\n]*\bagentID\b/.test(treeCaseBody) ||
    /\bownerHerdrCoreAgentID\b/.test(treeCaseBody);
  const filePassesAgent =
    /\bherdrCoreWorktreeFile\s*\([^)\n]*\bagentID\b/.test(fileCaseBody) ||
    /\bownerHerdrCoreAgentID\b/.test(fileCaseBody);
  if (!treePassesAgent || !filePassesAgent) return false;

  const treeGraph = collectReachableGoBodies(
    readGoFnBlock(daemonCombinedGo, "herdrCoreWorktreeTree"),
    daemonCombinedGo,
    3,
  ).join("\n");
  const fileGraph = collectReachableGoBodies(
    readGoFnBlock(daemonCombinedGo, "herdrCoreWorktreeFile"),
    daemonCombinedGo,
    3,
  ).join("\n");

  const symlinkRe = /\b(?:filepath\.EvalSymlinks|ConfinePath)\s*\(/;
  const grantAuthRe =
    /\b(?:WorkspaceGrant|workspaceGrants|allowedWorkspace|authorizeWorktree|isGrantedWorkspace|hasWorkspaceGrant|ownerHerdrCoreAgentID|FindByPath|IsManagedWorktree|d\.worktrees)\b/i;

  return (
    symlinkRe.test(treeGraph) &&
    grantAuthRe.test(treeGraph) &&
    symlinkRe.test(fileGraph) &&
    grantAuthRe.test(fileGraph)
  );
}

function precheckGitConfinesAllPositionalArgs(
  validateGitFn,
  precheckCombinedGo,
) {
  if (!validateGitFn) return false;
  // Inspect strictly the positional-argument section AFTER the `strings.HasPrefix(arg, "-")` flag branch
  // so earlier `if expectPathNext { ConfinePath(resolvedRoot, arg) }` never masks unguarded positional args.
  const flagBranchRe =
    /\bif\s+[^{]*strings\.HasPrefix\s*\(\s*arg\s*,\s*"-"\s*\)[^{]*\{/;
  const flagMatch = flagBranchRe.exec(validateGitFn);
  if (!flagMatch) return false;
  const flagOpenIdx = flagMatch.index + flagMatch[0].length - 1;
  const flagBody = readBalancedBraces(validateGitFn, flagOpenIdx);
  if (!flagBody) return false;

  let positionalTail = validateGitFn.slice(flagOpenIdx + flagBody.length);
  const legacyGateRe =
    /\bif\s+afterDoubleDash\s*\|\|\s*looksLikeExternalPath\s*\(\s*arg\s*\)\s*\{/g;
  let gm;
  while ((gm = legacyGateRe.exec(positionalTail)) !== null) {
    const openIdx = gm.index + gm[0].length - 1;
    const body = readBalancedBraces(positionalTail, openIdx);
    if (!body) break;
    positionalTail =
      positionalTail.slice(0, gm.index) +
      " " +
      positionalTail.slice(openIdx + body.length);
    legacyGateRe.lastIndex = 0;
  }
  if (/\bConfinePath\s*\([^)\n]*\barg\b/.test(positionalTail)) return true;

  // Accept a helper called on bare `arg` (excluding confineGitColonPaths, which only checks rev:path)
  // whose own body invokes ConfinePath(.
  const callRe = /\b([A-Za-z_]\w*)\s*\([^)\n]*\barg\b[^)\n]*\)/g;
  let cm;
  while ((cm = callRe.exec(positionalTail)) !== null) {
    const callee = cm[1];
    if (
      callee === "confineGitColonPaths" ||
      callee === "looksLikeExternalPath"
    ) {
      continue;
    }
    const helperBody = readGoFnBlock(precheckCombinedGo, callee);
    if (helperBody && /\bConfinePath\s*\(/.test(helperBody)) {
      return true;
    }
  }
  return false;
}

function readOnlySweepFailsClosedOnMalformedJson(checkProtectedFn) {
  if (!checkProtectedFn) return false;
  const unmarshalIdx = checkProtectedFn.indexOf("json.Unmarshal(");
  if (unmarshalIdx < 0) return false;
  const afterUnmarshal = checkProtectedFn.slice(unmarshalIdx);
  const errIfMatch = /\bif\b[^{]*\berr\s*!=\s*nil\s*\{/.exec(
    checkProtectedFn.slice(Math.max(0, unmarshalIdx - 40)),
  );
  if (!errIfMatch) return false;
  const baseOffset = Math.max(0, unmarshalIdx - 40);
  const openIdx = baseOffset + errIfMatch.index + errIfMatch[0].length - 1;
  const errBody = readBalancedBraces(checkProtectedFn, openIdx);
  if (!errBody) return false;
  if (/\breturn\s+""\b/.test(errBody)) return false;
  return (
    /\breturn\s+"[^"]+"|\breturn\s+fmt\.Sprintf\s*\(|\breturn\s+[A-Za-z_]\w*/.test(
      errBody,
    ) && afterUnmarshal.length > 0
  );
}

function readOnlySweepConfinesSymlinksAndWorkspace(
  checkProtectedFn,
  permCombinedGo,
) {
  if (!checkProtectedFn) return false;
  const graph = collectReachableGoBodies(
    checkProtectedFn,
    permCombinedGo,
    3,
  ).join("\n");
  const resolvesSymlinks = /\b(?:filepath\.EvalSymlinks|ConfinePath)\s*\(/.test(
    graph,
  );
  if (!resolvesSymlinks) return false;

  const rejectsOutsideWorkspace =
    /\b(?:ConfinePath|isPathWithinWorkspace|isOutsideWorkspace|isGitExternalPathOperand|confineSweepPath)\s*\(/.test(
      graph,
    ) ||
    /\bif\s+[^{]*(?:rel\s*==\s*"\.\."|strings\.HasPrefix\s*\(\s*rel\s*,\s*"\.\.)[^{]*\{[\s\S]{0,200}\breturn\s+(?:true|"[^"]+"|fmt\.Sprintf)/.test(
      graph,
    );
  return rejectsOutsideWorkspace;
}

/**
 * Guard 41 (#1430 + #1431, monotonic subset):
 * Tracks Local-Daemon workspace & symlink confinement across:
 * - #1430: `herdr_core` `worktree_tree`/`worktree_file` non-owner WorkspaceGrant + EvalSymlinks checks
 * - #1431a: `precheck` `validatePrecheckGit` positional argument `ConfinePath` confinement
 * - #1431b: `read_only_sweep` malformed-JSON fail-closed + `EvalSymlinks` & workspace root enforcement
 */
export function checkDaemonWorktreePrecheckAndSweepConfinementBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "daemon-worktree-precheck-and-sweep-confinement-boundary";
  const rels = {
    herdrCore: "apps/computer/local-daemon/internal/daemon/herdr_core.go",
    herdrWorktree:
      "apps/computer/local-daemon/internal/daemon/herdr_core_worktree.go",
    precheckValidator:
      "apps/computer/local-daemon/internal/precheck/validator.go",
    readOnlySweep:
      "apps/computer/local-daemon/internal/permission/read_only_sweep.go",
  };
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    loaded[k] = stripGoSourceComments(fs.readFileSync(abs, "utf8"));
  }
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
  const daemonCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/computer/local-daemon/internal/daemon"),
  );
  const precheckCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/computer/local-daemon/internal/precheck"),
  );
  const permCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/computer/local-daemon/internal/permission"),
  );

  // 1. #1430: herdr_core worktree_tree / worktree_file WorkspaceGrant + EvalSymlinks.
  const callHerdrFn = readGoFnBlock(loaded.herdrCore, "callHerdrCore");
  if (!herdrWorktreeDispatchConfined(callHerdrFn, daemonCombined)) {
    observedGaps.push("herdr-worktree:workspace-grant-and-symlink-confinement");
  }

  // 2. #1431a: precheck validatePrecheckGit positional args must call ConfinePath.
  const validateGitFn = readGoFnBlock(
    loaded.precheckValidator,
    "validatePrecheckGit",
  );
  if (!precheckGitConfinesAllPositionalArgs(validateGitFn, precheckCombined)) {
    observedGaps.push("precheck-git:positional-arg-confine-path");
  }

  // 3. #1431b: read_only_sweep malformed JSON fail-closed & symlink/workspace confinement.
  const checkProtectedFn = readGoFnBlock(
    loaded.readOnlySweep,
    "checkReadOnlySweepProtectedPaths",
  );
  if (!readOnlySweepFailsClosedOnMalformedJson(checkProtectedFn)) {
    observedGaps.push("read-only-sweep:malformed-json-fail-closed");
  }
  if (
    !readOnlySweepConfinesSymlinksAndWorkspace(checkProtectedFn, permCombined)
  ) {
    observedGaps.push(
      "read-only-sweep:read-grep-symlink-and-workspace-confinement",
    );
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "daemon_worktree_precheck_sweep_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.daemon_worktree_precheck_sweep_legacy_gaps,
    violationMessages: {
      "herdr-worktree:workspace-grant-and-symlink-confinement": `[${guardId}] callHerdrCore / herdrCoreWorktreeTree / herdrCoreWorktreeFile (${rels.herdrCore}, ${rels.herdrWorktree}) must enforce WorkspaceGrant or managed-worktree ownership + EvalSymlinks for non-owner callers (#1430).`,
      "precheck-git:positional-arg-confine-path": `[${guardId}] validatePrecheckGit in ${rels.precheckValidator} must confine non-option positional arguments via ConfinePath() instead of gating only on afterDoubleDash || looksLikeExternalPath(arg) (#1431).`,
      "read-only-sweep:malformed-json-fail-closed": `[${guardId}] checkReadOnlySweepProtectedPaths in ${rels.readOnlySweep} must fail closed (return non-empty deny reason) on malformed non-JSON tool input (#1431).`,
      "read-only-sweep:read-grep-symlink-and-workspace-confinement": `[${guardId}] checkReadOnlySweepProtectedPaths in ${rels.readOnlySweep} must resolve symlinks via EvalSymlinks/ConfinePath and reject paths outside workspace (#1431).`,
    },
    ratchetReason: (gap) =>
      `Daemon worktree/precheck/sweep confinement gap "${gap}" is now fixed; tighten daemon_worktree_precheck_sweep_legacy_gaps in ratchet-baselines.json (#1430/#1431).`,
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

function acceptInvitationBlocksOffboardedOverwrite(acceptFn) {
  if (!acceptFn) return false;
  const upsertIdx = acceptFn.search(
    /\b(?:upsertAndLoadMemberTx|UpsertEnterpriseMembership)\s*\(/,
  );
  if (upsertIdx < 0) return false;
  const beforeUpsert = acceptFn.slice(0, upsertIdx);
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(beforeUpsert)) !== null) {
    const braceIdx = beforeUpsert.indexOf("{", im.index + 2);
    if (braceIdx < 0) continue;
    const cond = beforeUpsert.slice(im.index + 2, braceIdx);
    if (
      /\bStatus\b/.test(cond) &&
      /\b(?:MemberStatusOffboarded|MemberStatusSuspended)\b|"offboarded"|"suspended"/.test(
        cond,
      )
    ) {
      const body = readBalancedBraces(beforeUpsert, braceIdx);
      if (
        body &&
        /\breturn\b[^\n]*(?:Err|fmt\.Errorf|errors\.New)/.test(body)
      ) {
        return true;
      }
    }
  }
  return false;
}

function suspensionRevokesSessionsAndSeversSse(
  updateMemberFn,
  updateMembershipTxFn,
  enterpriseCombinedGo,
) {
  if (!updateMemberFn || !updateMembershipTxFn) return false;
  const combinedGraph = [
    ...collectReachableGoBodies(updateMemberFn, enterpriseCombinedGo, 2),
    ...collectReachableGoBodies(updateMembershipTxFn, enterpriseCombinedGo, 2),
  ].join("\n");

  const handlesSuspendedStatus =
    /\b(?:MemberStatusSuspended|"suspended")\b/.test(combinedGraph);
  const revokesAuthSessions =
    /\bauth_sessions\b|\bRevokeAccountSessions\b|\bRevokeAuthSessions\b|\bRevokeSessions\b/i.test(
      combinedGraph,
    );
  const seversSseStreams =
    /\b(?:NotifyAccountSessionsRevoked|sessionRevoker|OnSessionsRevoked|SeverAccountSessions)\b/.test(
      combinedGraph,
    );
  return handlesSuspendedStatus && revokesAuthSessions && seversSseStreams;
}

function sanitizePostLoginPathRejectsControls(
  sanitizeFn,
  enterpriseCombinedGo,
) {
  if (!sanitizeFn) return false;
  const graph = collectReachableGoBodies(
    sanitizeFn,
    enterpriseCombinedGo,
    2,
  ).join("\n");
  const blocksLowControls =
    /<\s*(?:0x20|32)\b/.test(graph) ||
    /\bunicode\.IsControl\s*\(/.test(graph) ||
    (/\\t/.test(graph) && /\\x00|\\u0000/.test(graph));
  const blocksDel =
    /==\s*(?:0x7f|127)\b/.test(graph) ||
    /\bunicode\.IsControl\s*\(/.test(graph);
  return blocksLowControls && blocksDel;
}

/**
 * Guard 42 (#1432 + #1439, monotonic subset):
 * Tracks TeamHub Enterprise offboarding/suspension security lifecycle & SSO redirect safety:
 * - #1432a: `OffboardMemberTx` revokes agent credentials & registrations; `agentcredential`
 *   `AuthenticateInTx`/`RevalidateInTx` verify active enterprise membership
 * - #1432b: `OffboardMemberTx` revokes pending invitations; `AcceptInvitationTx` rejects
 *   overwriting `offboarded`/`suspended` memberships
 * - #1432c: `UpdateMember` / `UpdateMembershipTx` revokes `auth_sessions` and severs SSE on `suspended`
 * - #1439: `sanitizePostLoginPath` rejects ASCII control characters including `\t` (0x09) and DEL (0x7f)
 */
export function checkTeamHubEnterpriseOffboardingSuspensionAndSsoRedirectBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId =
    "teamhub-enterprise-offboarding-suspension-and-sso-redirect-boundary";
  const rels = {
    enterpriseRepo:
      "apps/teamhub/internal/enterprise/service/postgres_repository.go",
    membersSvc: "apps/teamhub/internal/enterprise/service/members_service.go",
    ssoSvc: "apps/teamhub/internal/enterprise/service/sso_service.go",
    agentCred: "apps/teamhub/internal/agentcredential/service.go",
  };
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    loaded[k] = stripGoSourceComments(fs.readFileSync(abs, "utf8"));
  }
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
  const enterpriseCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/teamhub/internal/enterprise/service"),
  );
  const agentCredCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "apps/teamhub/internal/agentcredential"),
  );

  // 1. #1432a-1: OffboardMemberTx revokes agent_access_credentials & agent_registrations.
  const offboardFn = readGoFnBlock(loaded.enterpriseRepo, "OffboardMemberTx");
  const offboardGraph = collectReachableGoBodies(
    offboardFn,
    enterpriseCombined,
    2,
  ).join("\n");
  const offboardRevokesAgentCreds =
    /\b(?:agent_access_credentials|agent_run_tokens|Revoke\w*AgentCredential)/i.test(
      offboardGraph,
    ) &&
    /\b(?:agent_registrations|Deactivate\w*AgentRegistration|Revoke\w*AgentRegistration)/i.test(
      offboardGraph,
    );
  if (!offboardRevokesAgentCreds) {
    observedGaps.push("enterprise-offboard:revoke-agent-credentials-tx");
  }

  // 2. #1432a-2: agentcredential AuthenticateInTx & RevalidateInTx check enterprise membership.
  const authInTxGraph = collectReachableGoBodies(
    readGoFnBlock(loaded.agentCred, "AuthenticateInTx"),
    agentCredCombined,
    2,
  ).join("\n");
  const revalInTxGraph = collectReachableGoBodies(
    readGoFnBlock(loaded.agentCred, "RevalidateInTx"),
    agentCredCombined,
    2,
  ).join("\n");
  const membershipCheckRe =
    /\b(?:enterprise_memberships|credential_generation)\b/;
  if (
    !membershipCheckRe.test(authInTxGraph) ||
    !membershipCheckRe.test(revalInTxGraph)
  ) {
    observedGaps.push("enterprise-offboard:agentcredential-membership-check");
  }

  // 3. #1432b-1: OffboardMemberTx revokes pending enterprise_member_invitations.
  const offboardRevokesInvites =
    /\b(?:enterprise_member_invitations|Revoke\w*Invitation)/i.test(
      offboardGraph,
    );
  if (!offboardRevokesInvites) {
    observedGaps.push("enterprise-offboard:revoke-pending-invitations");
  }

  // 4. #1432b-2: AcceptInvitationTx rejects overwriting existing offboarded/suspended members.
  const acceptInvFn = readGoFnBlock(
    loaded.enterpriseRepo,
    "AcceptInvitationTx",
  );
  if (!acceptInvitationBlocksOffboardedOverwrite(acceptInvFn)) {
    observedGaps.push(
      "enterprise-offboard:accept-invitation-block-offboarded-overwrite",
    );
  }

  // 5. #1432c: UpdateMember / UpdateMembershipTx revokes auth_sessions & severs SSE on suspended.
  const updateMemberFn = readGoFnBlock(loaded.membersSvc, "UpdateMember");
  const updateMembershipTxFn = readGoFnBlock(
    loaded.enterpriseRepo,
    "UpdateMembershipTx",
  );
  if (
    !suspensionRevokesSessionsAndSeversSse(
      updateMemberFn,
      updateMembershipTxFn,
      enterpriseCombined,
    )
  ) {
    observedGaps.push("enterprise-suspend:revoke-sessions-and-sever-sse");
  }

  // 6. #1439: sanitizePostLoginPath rejects ASCII control chars (\t, \x00, < 0x20, 0x7f).
  const sanitizeFn = readGoFnBlock(loaded.ssoSvc, "sanitizePostLoginPath");
  if (!sanitizePostLoginPathRejectsControls(sanitizeFn, enterpriseCombined)) {
    observedGaps.push("enterprise-sso:sanitize-post-login-path-control-chars");
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "teamhub_enterprise_offboarding_sso_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.teamhub_enterprise_offboarding_sso_legacy_gaps,
    violationMessages: {
      "enterprise-offboard:agentcredential-membership-check": `[${guardId}] AuthenticateInTx and RevalidateInTx in ${rels.agentCred} must verify enterprise_memberships active status / credential_generation (#1432).`,
      "enterprise-offboard:accept-invitation-block-offboarded-overwrite": `[${guardId}] AcceptInvitationTx in ${rels.enterpriseRepo} must refuse overwriting existing offboarded/suspended memberships (#1432).`,
      "enterprise-offboard:revoke-agent-credentials-tx": `[${guardId}] OffboardMemberTx in ${rels.enterpriseRepo} must revoke agent_access_credentials/agent_run_tokens and deactivate agent_registrations (#1432).`,
      "enterprise-offboard:revoke-pending-invitations": `[${guardId}] OffboardMemberTx in ${rels.enterpriseRepo} must revoke pending enterprise_member_invitations for the offboarded email (#1432).`,
      "enterprise-sso:sanitize-post-login-path-control-chars": `[${guardId}] sanitizePostLoginPath in ${rels.ssoSvc} must reject all ASCII control characters (< 0x20 including \\t and 0x7f) to prevent WHATWG URL open redirects (#1439).`,
      "enterprise-suspend:revoke-sessions-and-sever-sse": `[${guardId}] UpdateMember / UpdateMembershipTx (${rels.membersSvc}, ${rels.enterpriseRepo}) must revoke auth_sessions and notify SSE session severing when transitioning to suspended (#1432).`,
    },
    ratchetReason: (gap) =>
      `TeamHub Enterprise offboarding/suspension/SSO gap "${gap}" is now fixed; tighten teamhub_enterprise_offboarding_sso_legacy_gaps in ratchet-baselines.json (#1432/#1439).`,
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
    checkDaemonWorktreePrecheckAndSweepConfinementBoundary(),
    checkTeamHubEnterpriseOffboardingSuspensionAndSsoRedirectBoundary(),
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
