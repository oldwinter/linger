import type { Message } from "@/i18n/messages";
import type { useT } from "@/i18n/use-translation";

import {
  parseRearviewChain,
  REARVIEW_MARK_ERROR,
  REARVIEW_MARK_OK,
  type RearviewMark,
} from "./rearview-client";
import { rearviewMessages as m } from "./rearview.messages";

const WAYPOINT_MESSAGE_MAP: Readonly<Record<string, Message>> = {
  turn: m.wpTurn,
  agent: m.wpAgent,
  provider: m.wpProvider,
  reference: m.wpReference,
  airlock: m.wpAirlock,
  bash: m.wpBash,
  read: m.wpRead,
  edit: m.wpEdit,
  write: m.wpWrite,
  glob: m.wpGlob,
  grep: m.wpGrep,
  task: m.wpTask,
  skill: m.wpSkill,
  websearch: m.wpWebsearch,
  webfetch: m.wpWebfetch,
  browser: m.wpBrowser,
  computer_use: m.wpComputerUse,
  local_vault: m.wpLocalVault,
  wiki: m.wpWiki,
  memory: m.wpMemory,
  send_file: m.wpSendFile,
  image: m.wpImage,
  todo: m.wpTodo,
  mail: m.wpMail,
  mcp: m.wpMcp,
  plugin_tool: m.wpPluginTool,
  tool: m.wpTool,
};

export function translateWaypoint(
  waypoint: string,
  t: ReturnType<typeof useT>,
): string {
  const msg = WAYPOINT_MESSAGE_MAP[waypoint];
  return msg ? t(msg) : t(m.wpTool);
}

/**
 * Translates an Everyday localized step search term (e.g. "Read file" or its
 * zh-CN equivalent) onto the canonical closed-vocabulary waypoint token so
 * Desktop IPC searches across the entire ledger. Falls back to the trimmed raw
 * query for `rv_*` IDs, timestamps, or raw waypoint names.
 */
export function resolveRearviewSearchQuery(
  rawQuery: string,
  t: ReturnType<typeof useT>,
): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return "";
  const lowered = trimmed.toLowerCase();
  if (lowered.startsWith("rv_") || /^\d{4}-\d{2}/.test(lowered)) {
    return trimmed;
  }
  const exactMatches: string[] = [];
  const partialMatches: string[] = [];
  for (const [waypoint, msg] of Object.entries(WAYPOINT_MESSAGE_MAP)) {
    const label = t(msg).trim().toLowerCase();
    if (!label) continue;
    if (label === lowered) {
      exactMatches.push(waypoint);
    } else if (label.includes(lowered)) {
      partialMatches.push(waypoint);
    }
  }
  if (exactMatches.length === 1) return exactMatches[0]!;
  if (exactMatches.length === 0 && partialMatches.length === 1) {
    return partialMatches[0]!;
  }
  return trimmed;
}

/**
 * Translates a closed-vocabulary chain (e.g. `turn>read!>provider`) into
 * jargon-free Everyday human labels (`Chat › Read file ! › Model reply`).
 */
export function formatHumanRearviewChain(
  chain: string,
  t: ReturnType<typeof useT>,
): string {
  return parseRearviewChain(chain)
    .map((step) => {
      const label = translateWaypoint(step.name, t);
      return step.mark === REARVIEW_MARK_OK ? label : `${label} ${step.mark}`;
    })
    .join(" \u203a ");
}

export function receiptBadgeLabel(
  mark: RearviewMark,
  t: ReturnType<typeof useT>,
): string {
  if (mark === REARVIEW_MARK_OK) return t(m.receiptOkLabel);
  if (mark === REARVIEW_MARK_ERROR) return t(m.receiptErrorLabel);
  return t(m.receiptUnknownLabel);
}

export function receiptBadgeClassName(mark: RearviewMark): string {
  if (mark === REARVIEW_MARK_OK) {
    return "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  }
  if (mark === REARVIEW_MARK_ERROR) {
    return "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300";
  }
  return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
}
