import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { autoreviewCategoryMessages as cm } from "./autoreview-category.messages";

const EXACT_CATEGORY_MESSAGES: ReadonlyMap<string, Message<string>> = new Map<
  string,
  Message<string>
>([
  // Shell
  ["shell.workspace_command", cm.shellWorkspaceCommand],
  ["shell.arbitrary_command", cm.shellArbitraryCommand],
  ["shell.compound_command", cm.shellCompoundCommand],
  ["shell.code_execution", cm.shellCodeExecution],
  ["shell.pipe_to_shell", cm.shellPipeToShell],
  ["shell.read", cm.shellRead],
  ["shell.git_status", cm.shellGitStatus],
  ["shell.git_branch_protected", cm.shellGitBranchProtected],
  ["shell.cmd.git.branch_delete", cm.shellGitBranchDelete],
  ["shell.cmd.git.push_delete_branch", cm.shellGitPushDeleteBranch],
  ["shell.cmd.orca.worktree_rm", cm.shellOrcaWorktreeRm],
  ["shell.gh_pr_merge", cm.shellGhPrMerge],
  ["shell.sensitive_path_access", cm.shellSensitivePathAccess],
  ["shell.destructive_delete", cm.shellDestructiveDelete],
  ["shell.outbound_send", cm.shellOutboundSend],
  ["shell.payment_spend", cm.shellPaymentSpend],
  ["shell.security_policy_mutation", cm.shellSecurityPolicyMutation],

  // Browser
  ["browser.docs_read", cm.browserDocsRead],
  ["browser.inspect", cm.browserInspect],
  ["browser.navigate", cm.browserNavigate],
  ["browser.interact", cm.browserInteract],
  ["browser.form_input", cm.browserFormInput],
  ["browser.evaluate", cm.browserEvaluate],
  ["browser.script_or_upload", cm.browserScriptOrUpload],
  ["browser.outbound_submit", cm.browserOutboundSubmit],
  ["browser.destructive_click", cm.browserDestructiveClick],
  ["browser.payment_submit", cm.browserPaymentSubmit],
  ["browser.security_change", cm.browserSecurityChange],

  // File edit
  ["file_edit.workspace", cm.fileEditWorkspace],
  ["file_edit.delete", cm.fileEditDelete],
  ["file_edit.sensitive_path", cm.fileEditSensitivePath],
  ["file_edit.unknown", cm.fileEditUnknown],

  // Connected app
  ["connected_app.read", cm.connectedAppRead],
  ["connected_app.workspace_write", cm.connectedAppWorkspaceWrite],
  ["connected_app.cli_review", cm.connectedAppCliReview],
  ["connected_app.destructive_delete", cm.connectedAppDestructiveDelete],
  ["connected_app.outbound_send", cm.connectedAppOutboundSend],
  ["connected_app.payment_spend", cm.connectedAppPaymentSpend],
  [
    "connected_app.security_policy_mutation",
    cm.connectedAppSecurityPolicyMutation,
  ],

  // Automation, subtask, web, computer
  ["automation.mutation", cm.automationMutation],
  ["automation.delete", cm.automationDelete],
  ["automation.security_policy", cm.automationSecurityPolicy],
  ["subtask.dispatch", cm.subtaskDispatch],
  ["web.fetch", cm.webFetch],
  ["computer.outbound_send", cm.computerOutboundSend],
  ["computer.destructive_delete", cm.computerDestructiveDelete],
  ["computer.payment_spend", cm.computerPaymentSpend],
]);

const SURFACE_MESSAGES: ReadonlyMap<string, Message<string>> = new Map<
  string,
  Message<string>
>([
  ["shell", cm.surfaceShell],
  ["browser", cm.surfaceBrowser],
  ["file_edit", cm.surfaceFileEdit],
  ["connected_app", cm.surfaceConnectedApp],
  ["automation", cm.surfaceAutomation],
  ["subtask", cm.surfaceSubtask],
  ["subtask_dispatch", cm.surfaceSubtask],
  ["web", cm.surfaceWeb],
  ["computer", cm.surfaceComputer],
  ["tool", cm.surfaceTool],
]);

const CONNECTED_APP_ACTIONS: ReadonlyMap<string, Message<string>> = new Map<
  string,
  Message<string>
>([
  ["read", cm.connectedAppActionRead],
  ["workspace_write", cm.connectedAppActionWorkspaceWrite],
  ["server_gated", cm.connectedAppActionServerGated],
  ["strict_confirm", cm.connectedAppActionStrictConfirm],
  ["destructive_delete", cm.connectedAppActionDestructiveDelete],
  ["outbound_send", cm.connectedAppActionOutboundSend],
  ["payment_spend", cm.connectedAppActionPaymentSpend],
  ["security_policy_mutation", cm.connectedAppActionSecurityPolicyMutation],
]);

const KNOWN_APP_NAMES: ReadonlyMap<string, string> = new Map<string, string>([
  ["github", "GitHub"],
  ["gitlab", "GitLab"],
  ["gmail", "Gmail"],
  ["linear", "Linear"],
  ["notion", "Notion"],
  ["slack", "Slack"],
  ["jira", "Jira"],
  ["feishu", "Feishu"],
  ["lark", "Lark"],
]);

function humanizeSlugToken(raw: string): string {
  const cleaned = raw
    .replace(/[_:.-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned
    .split(" ")
    .map(
      (word) =>
        KNOWN_APP_NAMES.get(word.toLowerCase()) ??
        (/^[a-z]/u.test(word)
          ? `${word[0]!.toUpperCase()}${word.slice(1)}`
          : word),
    )
    .join(" ");
}

/**
 * Formats a backend Auto-review action category (for example `shell:git_status`,
 * `shell.cmd.pnpm.test`, or `connected_app.linear.workspace_write`) into a
 * localized human-readable label with zero raw snake_case leakage.
 */
export function formatAutoreviewCategoryLabel(
  rawCategory: string | null | undefined,
  t: Translate,
): string {
  if (typeof rawCategory !== "string") return t(cm.unknownCategory);
  const trimmed = rawCategory.trim();
  if (!trimmed) return t(cm.unknownCategory);

  const normalized = trimmed.toLowerCase().replace(/:/gu, ".");
  const exact = EXACT_CATEGORY_MESSAGES.get(normalized);
  if (exact) return t(exact);

  // Dynamic `shell.cmd.<exe>[.<sub>]` categories from TeamHub/Daemon heuristics.
  if (normalized.startsWith("shell.cmd.")) {
    const command = normalized
      .slice("shell.cmd.".length)
      .split(".")
      .map((part) => part.replace(/_/gu, " ").replace(/\s+/gu, " ").trim())
      .filter(Boolean)
      .join(" ");
    return command ? t(cm.shellCommandTarget, { command }) : t(cm.surfaceShell);
  }

  // Dynamic `connected_app.<app>.<action>` categories.
  if (normalized.startsWith("connected_app.")) {
    const parts = normalized.split(".").filter(Boolean);
    if (parts.length >= 3) {
      const appSlug = parts[1]!;
      const actionSlug = parts.slice(2).join("_");
      const appName =
        KNOWN_APP_NAMES.get(appSlug) ?? humanizeSlugToken(appSlug);
      const actionMsg = CONNECTED_APP_ACTIONS.get(actionSlug);
      const actionLabel = actionMsg
        ? t(actionMsg)
        : humanizeSlugToken(actionSlug);
      if (appName && actionLabel) {
        return t(cm.connectedAppDetail, { action: actionLabel, app: appName });
      }
    }
  }

  const [prefix, ...rest] = normalized.split(".").filter(Boolean);
  const surfaceMsg = prefix ? SURFACE_MESSAGES.get(prefix) : undefined;
  if (surfaceMsg) {
    const detail = rest.map(humanizeSlugToken).filter(Boolean).join(" / ");
    return detail
      ? t(cm.categoryWithDetail, { detail, surface: t(surfaceMsg) })
      : t(surfaceMsg);
  }

  return humanizeSlugToken(normalized) || t(cm.unknownCategory);
}
