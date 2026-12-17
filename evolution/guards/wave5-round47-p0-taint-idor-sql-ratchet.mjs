#!/usr/bin/env node
// Pure Node.js anti-regression ratchet for Guard 65 (Round 47 Chaos QA P0 #1759, #1760, #1761 and P1 #1764 SQL 42703):
// 1. action_policy.go ExternalNonOwnerAllowed ceiling (#1759, #1760):
//    - Zero-debt lock: no currently-denied or newly-added Agent API action may set ExternalNonOwnerAllowed: true.
//    - Monotonic gaps for #1759 (check_task, send_task, stop_task, update_task — satisfied by ExternalNonOwnerAllowed: false
//      OR explicit ExternalNonOwner + external_taint enforcement in taskdelegation/manage.go) and #1760
//      (search_knowledge, read_knowledge, ask_user, list_available_agents, get_agent, list_connected_apps).
// 2. Cross-Human Task IDOR isolation (#1761):
//    - GetWorkItemForHuman / GetWorkItemForHumanForUpdate and ListWorkItemsForHuman in work_item.sql must enforce
//      origin/work Room membership or creator/Agent Sponsor ownership for kind='task' (never same-tenant human alone).
// 3. Nonexistent SQL column work_items.assignee_actor_id (#1764, SQLSTATE 42703):
//    - work_item_room.sql and work_item.sql must never reference item.assignee_actor_id or wi.assignee_actor_id.

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readBalancedBraces,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  loadGuardBaseline,
  loadSourceFiles,
  splitTopLevelOp,
  stripDeadFalseBranches,
} from "./wave4-static-analysis-helpers.mjs";
import {
  hasLiveGoIf,
  hasTopLevelDisjunct,
} from "./wave5-round40-security-lock-ratchet.mjs";

const GUARD_ID = "round47-p0-taint-idor-sql-ratchet";
const BASELINE_KEY = "round47_p0_taint_idor_sql_legacy_gaps";

const FILES = {
  actionPolicy: path.posix.join(
    "apps/teamhub/internal/agentauth",
    "action_policy.go",
  ),
  taskManage: path.posix.join(
    "apps/teamhub/internal/taskdelegation",
    "manage.go",
  ),
  workItemSql: path.posix.join(
    "apps/teamhub/internal/store/queries",
    "work_item.sql",
  ),
  workItemRoomSql: path.posix.join(
    "apps/teamhub/internal/store/queries",
    "work_item_room.sql",
  ),
};

// Frozen non-sensitive baseline allowlist for ExternalNonOwnerAllowed: true.
// Any action outside this frozen set + the 10 tracked #1759/#1760 actions fails immediately at zero debt.
const FROZEN_NON_SENSITIVE_EXTERNAL_ALLOWED = new Set([
  "send_message",
  "send_message_sequence",
  "send_emoji",
  "show_fragment",
  "create_document",
  "apply_document_semantic_mutation",
  "get_document_comment_thread",
  "reply_document_comment",
  "replace_document_comment_text",
  "upload_artifacts",
  "upload_artifact_tree",
  "create_task",
  "list_routines",
  "list_agent_templates",
  "list_agent_avatars",
  "search_app_tools",
  "execute_app_tool",
  "read_computer_permissions",
  "web_search",
  "generate_local_media",
  "prepare_external_reply",
]);

const TASK_TAINT_ACTIONS = [
  ["check_task", "Check"],
  ["send_task", "Send"],
  ["stop_task", "Stop"],
  ["update_task", "Update"],
];

const PRIVATE_OWNER_ACTIONS = [
  "search_knowledge",
  "read_knowledge",
  "ask_user",
  "list_available_agents",
  "get_agent",
  "list_connected_apps",
];

function stripSqlCommentsG65(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, (m) => (m.startsWith("-- name:") ? m : " "));
}

function extractSqlNamedQuery(sql, queryName) {
  const cleaned = stripSqlCommentsG65(sql);
  const startRe = new RegExp(`--\\s*name:\\s*${queryName}\\b[^\\n]*\\n`);
  const m = startRe.exec(cleaned);
  if (!m) return "";
  const after = cleaned.slice(m.index + m[0].length);
  const nextIdx = after.search(/\n--\s*name:/);
  return (nextIdx >= 0 ? after.slice(0, nextIdx) : after).trim();
}

function parseActionPolicies(goSrc) {
  const stripped = stripGoSourceComments(goSrc);
  const policies = new Map();
  const mapStart =
    /\bactionPolicyTable\s*=\s*map\[string\]ActionPolicy\s*\{/.exec(stripped);
  if (!mapStart) return policies;
  const openIdx = stripped.indexOf("{", mapStart.index);
  const mapBlock = readBalancedBraces(stripped, openIdx);
  if (!mapBlock) return policies;
  const inner = mapBlock.slice(1, -1);

  let i = 0;
  while (i < inner.length) {
    const m = /"([a-z0-9_]+)"\s*:\s*\{/g;
    m.lastIndex = i;
    const hit = m.exec(inner);
    if (!hit) break;
    const braceIdx = hit.index + hit[0].length - 1;
    const block = readBalancedBraces(inner, braceIdx);
    if (!block) break;
    policies.set(hit[1], block);
    i = braceIdx + block.length;
  }
  return policies;
}

function isExternalNonOwnerDeniedInPolicy(policyBlock) {
  if (!policyBlock) return false;
  const fieldMatch = /\bExternalNonOwnerAllowed\s*:\s*([^,\n}]+)/.exec(
    policyBlock,
  );
  if (!fieldMatch) return true; // Go zero-value bool is false
  return fieldMatch[1].trim() === "false";
}

function stripGoInitG65(cond) {
  const parts = splitTopLevelOp(cond, ";");
  return parts[parts.length - 1] ?? cond;
}

function taskManageEnforcesExternalTaint(manageSrc, methodName) {
  const fn = stripDeadFalseBranches(
    readGoFnBlock(stripGoSourceComments(manageSrc), methodName) ?? "",
  );
  if (!fn) return false;
  const rejectsExternal = hasLiveGoIf(
    fn,
    (c) =>
      hasTopLevelDisjunct(
        stripGoInitG65(c),
        (d) =>
          !/&&/.test(d) && /\bExternalAttribution\.ExternalNonOwner\b/.test(d),
      ),
    (b) => /\breturn\b[^;\n]*(?:ErrForbidden|ErrNotFound)\b/.test(b),
  );
  const checksTaintScope =
    hasLiveGoIf(
      fn,
      (c) => {
        const cond = stripGoInitG65(c);
        const isStandalone = hasTopLevelDisjunct(
          cond,
          (d) =>
            !/&&/.test(d) &&
            /\bExternalAttribution\.ExternalNonOwner\b/.test(d),
        );
        const isTaintConj =
          splitTopLevelOp(cond, "&&").some((p) =>
            /\bExternalAttribution\.ExternalNonOwner\b/.test(p),
          ) &&
          splitTopLevelOp(cond, "&&").some((p) =>
            /\b(?:ExternalTaint|externalTaint|matchesExternalTaint|taint)\b/i.test(
              p,
            ),
          );
        return isStandalone || isTaintConj;
      },
      (b) => /\breturn\b[^;\n]*(?:ErrForbidden|ErrNotFound)\b/.test(b),
    ) && /\b(?:ExternalTaint|externalTaint|matchesExternalTaint)\b/.test(fn);
  return rejectsExternal || checksTaintScope;
}

function hasSqlTaskVisibilityPredicate(queryBody) {
  if (!queryBody) return false;
  if (/\bOR\s+(?:true|1\s*=\s*1)\b/i.test(queryBody)) return false;
  const hasRoomLinkCheck =
    /\bwork_item_room_links\b/i.test(queryBody) &&
    /\b(?:active_room_members|room_members)\b/i.test(queryBody);
  const hasSponsorOrCreatorCheck =
    /\bcreated_by_actor_id\s*=\s*caller\.id\b/i.test(queryBody) ||
    /\bagent_registrations\b/i.test(queryBody);
  return hasRoomLinkCheck && hasSponsorOrCreatorCheck;
}

function inspectRound47P0Gaps(
  loaded,
  observedGaps,
  gapMessages,
  hardViolations,
) {
  // 1. action_policy.go ExternalNonOwnerAllowed ceiling (#1759, #1760)
  const policies = parseActionPolicies(loaded.actionPolicy);
  if (policies.size < 40) {
    hardViolations.push(
      `[${GUARD_ID}] Could not parse actionPolicies map in ${FILES.actionPolicy} (found ${policies.size} entries).`,
    );
  } else {
    const trackedSensitive = new Set([
      ...TASK_TAINT_ACTIONS.map(([name]) => name),
      ...PRIVATE_OWNER_ACTIONS,
    ]);

    // Zero-debt invariant: no action outside the frozen set + tracked #1759/#1760 set may set ExternalNonOwnerAllowed: true
    for (const [actionName, block] of [...policies.entries()].sort()) {
      if (
        !isExternalNonOwnerDeniedInPolicy(block) &&
        !FROZEN_NON_SENSITIVE_EXTERNAL_ALLOWED.has(actionName) &&
        !trackedSensitive.has(actionName)
      ) {
        hardViolations.push(
          `[${GUARD_ID}] ${FILES.actionPolicy} sets ExternalNonOwnerAllowed != false on unlisted action "${actionName}" (#1759/#1760 regression).`,
        );
      }
    }

    // Track #1759 task control actions monotonically
    for (const [actionName, methodName] of TASK_TAINT_ACTIONS) {
      const block = policies.get(actionName);
      if (!block) {
        hardViolations.push(
          `[${GUARD_ID}] Missing expected action "${actionName}" in ${FILES.actionPolicy}.`,
        );
        continue;
      }
      const policyDenied = isExternalNonOwnerDeniedInPolicy(block);
      const serviceScoped = taskManageEnforcesExternalTaint(
        loaded.taskManage,
        methodName,
      );
      if (!policyDenied && !serviceScoped) {
        const gapId = `action-policy:external-non-owner-denied:${actionName}`;
        observedGaps.push(gapId);
        gapMessages[gapId] =
          `[${GUARD_ID}] ${FILES.actionPolicy} "${actionName}" allows ExternalNonOwner without taint isolation in ${FILES.taskManage} (${methodName}) (#1759).`;
      }
    }

    // Track #1760 private owner knowledge/prompt/app/ask-user actions monotonically
    for (const actionName of PRIVATE_OWNER_ACTIONS) {
      const block = policies.get(actionName);
      if (!block) {
        hardViolations.push(
          `[${GUARD_ID}] Missing expected action "${actionName}" in ${FILES.actionPolicy}.`,
        );
        continue;
      }
      if (!isExternalNonOwnerDeniedInPolicy(block)) {
        const gapId = `action-policy:external-non-owner-denied:${actionName}`;
        observedGaps.push(gapId);
        gapMessages[gapId] =
          `[${GUARD_ID}] ${FILES.actionPolicy} "${actionName}" must set ExternalNonOwnerAllowed: false so tainted external runs cannot access owner private knowledge/prompts/apps/cards (#1760).`;
      }
    }
  }

  // 2. Cross-Human Task IDOR isolation in work_item.sql (#1761)
  const getQuery = extractSqlNamedQuery(
    loaded.workItemSql,
    "GetWorkItemForHuman",
  );
  const getForUpdateQuery = extractSqlNamedQuery(
    loaded.workItemSql,
    "GetWorkItemForHumanForUpdate",
  );
  const listQuery = extractSqlNamedQuery(
    loaded.workItemSql,
    "ListWorkItemsForHuman",
  );
  if (!getQuery || !getForUpdateQuery || !listQuery) {
    hardViolations.push(
      `[${GUARD_ID}] Could not locate GetWorkItemForHuman, GetWorkItemForHumanForUpdate, or ListWorkItemsForHuman in ${FILES.workItemSql}.`,
    );
  } else {
    const getScoped =
      hasSqlTaskVisibilityPredicate(getQuery) &&
      hasSqlTaskVisibilityPredicate(getForUpdateQuery);
    if (!getScoped) {
      const gapId = "work-item-sql:get-work-item-for-human-task-idor";
      observedGaps.push(gapId);
      gapMessages[gapId] =
        `[${GUARD_ID}] ${FILES.workItemSql} GetWorkItemForHuman/ForUpdate must enforce room membership or creator/sponsor ownership for kind='task' instead of allowing any same-tenant human (#1761).`;
    }

    // ListWorkItemsForHuman must not allow `scope_filter <> 'personal'` to bypass task visibility isolation
    const listHasBlanketNonPersonalBypass =
      /\(\s*sqlc\.arg\(\s*scope_filter\s*\)::text\s*<>\s*'personal'\s+OR\b/i.test(
        listQuery,
      );
    const listHasSeparateTaskGuard =
      /\bAND\s*\(\s*wi\.kind\s*<>\s*'task'\s+OR\b/i.test(listQuery);
    const listScoped =
      (!listHasBlanketNonPersonalBypass || listHasSeparateTaskGuard) &&
      hasSqlTaskVisibilityPredicate(listQuery);
    if (!listScoped) {
      const gapId = "work-item-sql:list-work-items-for-human-task-idor";
      observedGaps.push(gapId);
      gapMessages[gapId] =
        `[${GUARD_ID}] ${FILES.workItemSql} ListWorkItemsForHuman must enforce room membership or creator/sponsor ownership for kind='task' even when scope_filter <> 'personal' (#1761).`;
    }
  }

  // 3. Nonexistent SQL column work_items.assignee_actor_id (#1764, SQLSTATE 42703)
  const roomSqlClean = stripSqlCommentsG65(loaded.workItemRoomSql);
  const itemSqlClean = stripSqlCommentsG65(loaded.workItemSql);
  const badColRe = /\b(?:item|wi|work_items)\.assignee_actor_id\b/i;
  if (badColRe.test(roomSqlClean) || badColRe.test(itemSqlClean)) {
    const gapId = "work-item-room-sql:no-nonexistent-assignee-actor-id-column";
    observedGaps.push(gapId);
    gapMessages[gapId] =
      `[${GUARD_ID}] ${FILES.workItemRoomSql} / ${FILES.workItemSql} references nonexistent column work_items.assignee_actor_id (SQLSTATE 42703); query work_item_assignments instead (#1764).`;
  }
}

export function checkRound47P0TaintIdorSqlRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline,
) {
  const resolvedBaseline = loadGuardBaseline(baseline);
  const { missing, loaded } = loadSourceFiles(repoRoot, GUARD_ID, FILES);
  const hardViolations = [...missing];
  const observedGaps = [];
  const gapMessages = {};

  if (missing.length === 0) {
    inspectRound47P0Gaps(loaded, observedGaps, gapMessages, hardViolations);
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
        `Round 47 P0/P1 security/SQL gap "${gap}" is now fixed; tighten ${BASELINE_KEY} in ratchet-baselines.json (#1759/#1760/#1761/#1764).`,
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
  const result = checkRound47P0TaintIdorSqlRatchet();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
