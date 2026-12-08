import {
  getCliActionConfirmationView,
  isCliActionConfirmationCard,
} from "@/features/rooms/cards/cli-action-confirmation";
import type { DecisionMessageCard } from "@/features/rooms/cards/room-message-card-contract";

import type { DecisionRiskLevel } from "./types";

const READ_ONLY_RUNTIME_TOOLS = new Set([
  "find_by_name",
  "glob",
  "grep_search",
  "list_dir",
  "list_files",
  "ls",
  "read",
  "read_file",
  "search_files",
  "view_file",
]);

const SENSITIVE_PATH_OR_SECRET_PATTERN =
  /(?:^|[\s"'`=/\\:])(?:\.env(?:\.[^/\s"'`]+)?|credentials?\.json|\.lingerx\b|\.orca\b|\.ssh\b|\.gnupg\b|\.kube\b|\.netrc\b|keychains?\b|id_rsa\b|id_ed25519\b|\.npmrc\b|\.pypirc\b|\.git-credentials\b|\/etc\/shadow\b)|(?:\.(?:pem|key|p8|p12)\b)/iu;

const SHELL_CONTROL_METACHAR_PATTERN = /(?:&&|\|\||[;|`<>]|\$\(|[\r\n])/u;

/**
 * Fail-closed classification determining whether a pending decision is safe
 * for 1-click in-place approval inside Live Studio, or high-risk and must be
 * reviewed with its full payload in the Room.
 */
export function classifyDecisionRisk(
  card: DecisionMessageCard,
): DecisionRiskLevel {
  if (card.kind === "runtime_permission") {
    const perm = card.runtime_permission;
    if (
      !perm ||
      perm.kind !== "code" ||
      Boolean(perm.patch) ||
      Boolean(perm.script) ||
      Boolean(perm.computer_app) ||
      Boolean(perm.page) ||
      Boolean(perm.screenshot)
    ) {
      return "high";
    }
    const normalizedTool = perm.tool.trim().toLowerCase();
    if (!READ_ONLY_RUNTIME_TOOLS.has(normalizedTool)) {
      return "high";
    }
    const rawInput = perm.input ?? "";
    if (
      SHELL_CONTROL_METACHAR_PATTERN.test(rawInput) ||
      SENSITIVE_PATH_OR_SECRET_PATTERN.test(rawInput)
    ) {
      return "high";
    }
    return "standard";
  }

  // Tier C CLI confirmations, external writes, and external access grants hide
  // full server diffs or recipients in the compact studio drawer and must
  // always be reviewed in the full Room.
  if (
    isCliActionConfirmationCard(card) ||
    card.kind === "connector_write" ||
    card.kind === "external_access_request"
  ) {
    return "high";
  }

  if (card.kind === "room_creation") {
    return "standard";
  }

  return "high";
}

export function summarizeDecisionCard(card: DecisionMessageCard): string {
  const cliAction = getCliActionConfirmationView(card);
  if (cliAction) {
    const header = `${cliAction.domain} · ${cliAction.action_code}`;
    return cliAction.target_summary
      ? `${header} — ${cliAction.target_summary}`
      : header;
  }
  if (card.runtime_permission?.rationale) {
    return card.runtime_permission.rationale;
  }
  if (card.runtime_permission?.title) {
    return card.runtime_permission.title;
  }
  if (card.connector_write?.title) {
    return `${card.connector_write.app} · ${card.connector_write.title}`;
  }
  if (card.agent_change?.agent_name) {
    return card.agent_change.agent_name;
  }
  if (card.room_creation?.description) {
    return card.room_creation.description;
  }
  if (card.external_access_request) {
    const req = card.external_access_request;
    const workspace = req.workspace_name || req.workspace_id;
    const identity = `${req.external_display_name}${workspace ? ` @ ${workspace}` : ""}`;
    const summaryParts = [req.provider, identity, req.agent_display_name]
      .filter(Boolean)
      .join(" · ");
    return req.message_preview
      ? `${summaryParts}: ${req.message_preview}`
      : summaryParts;
  }
  return card.title;
}
