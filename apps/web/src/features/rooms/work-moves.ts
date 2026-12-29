import type { TeamHubTeamMdDocument } from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { roomActionsMessages as m } from "./room-actions.messages";
import { collaborationMessages } from "./task-sidebar/collaboration.messages";
import { patternTitles } from "./task-sidebar/team-graph";

export interface WorkMove {
  kind: "start" | "handoff" | "report";
  who: string;
  other?: string;
  role?: string;
}

const PATTERN_ACCOUNT_MESSAGES: ReadonlyMap<string, Message<string>> = new Map<
  string,
  Message<string>
>([
  ["classify-and-act", m.workMovesPatternClassify],
  ["fan-out-and-synthesize", m.workMovesPatternFanOut],
  ["adversarial-verification", m.workMovesPatternAdversarial],
  ["tournament", m.workMovesPatternTournament],
  ["loop-until-done", m.workMovesPatternLoop],
]);

const PATTERN_TITLE_MESSAGES: ReadonlyMap<string, Message<string>> = new Map<
  string,
  Message<string>
>([
  ["classify-and-act", patternTitles["classify-and-act"]],
  ["fan-out-and-synthesize", patternTitles["fan-out-and-synthesize"]],
  ["adversarial-verification", patternTitles["adversarial-verification"]],
  ["tournament", patternTitles.tournament],
  ["loop-until-done", patternTitles["loop-until-done"]],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

export function isKnownCollaboratePattern(
  pattern: unknown,
): pattern is TeamHubTeamMdDocument["collaborate_pattern"] {
  return typeof pattern === "string" && PATTERN_TITLE_MESSAGES.has(pattern);
}

export function patternAccountMessage(pattern: unknown): Message<string> {
  return (
    (typeof pattern === "string"
      ? PATTERN_ACCOUNT_MESSAGES.get(pattern)
      : undefined) ?? m.workMovesDescription
  );
}

export function patternTitle(pattern: unknown): Message<string> {
  return (
    (typeof pattern === "string"
      ? PATTERN_TITLE_MESSAGES.get(pattern)
      : undefined) ?? collaborationMessages.roomCollaboration
  );
}

export function workMovesPath(tenantId: string, roomId: string) {
  return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/how-work-moves`;
}

/**
 * The collaboration document as a reading order: who starts, who receives a
 * handoff, and who the result is reported to. The graph draws the same
 * relationships; this is the sequence.
 */
export function workMoves(
  document: TeamHubTeamMdDocument | null | undefined,
): WorkMove[] {
  if (!isRecord(document)) return [];
  const steps: WorkMove[] = [];
  const orchestrator = isRecord(document.orchestrator)
    ? document.orchestrator
    : null;
  const orchestratorName = nonEmptyString(orchestrator?.name);
  const orchestratorRole = nonEmptyString(orchestrator?.role);
  if (orchestratorName) {
    steps.push({
      kind: "start",
      who: orchestratorName,
      ...(orchestratorRole ? { role: orchestratorRole } : {}),
    });
  }
  const members = Array.isArray(document.members) ? document.members : [];
  for (const person of members) {
    if (!isRecord(person)) continue;
    const personName = nonEmptyString(person.name);
    if (!personName) continue;
    const personRole = nonEmptyString(person.role);
    const receiveFrom = Array.isArray(person.receive_from)
      ? person.receive_from
      : [];
    for (const from of receiveFrom) {
      const fromName = nonEmptyString(from);
      if (!fromName) continue;
      steps.push({
        kind: "handoff",
        who: fromName,
        other: personName,
        ...(personRole ? { role: personRole } : {}),
      });
    }
    const reportTo = Array.isArray(person.report_to) ? person.report_to : [];
    for (const to of reportTo) {
      const toName = nonEmptyString(to);
      if (!toName) continue;
      steps.push({
        kind: "report",
        who: personName,
        other: toName,
        ...(personRole ? { role: personRole } : {}),
      });
    }
  }
  return steps;
}

export function formatWorkMove(step: WorkMove, t: Translate) {
  if (step.kind === "start") {
    return t(m.workMovesStepStart, { who: step.who });
  }
  if (step.kind === "handoff") {
    return t(m.workMovesStepHandoff, {
      other: step.other ?? "",
      who: step.who,
    });
  }
  return t(m.workMovesStepReport, {
    other: step.other ?? "",
    who: step.who,
  });
}

export function workMoveText(step: WorkMove) {
  return formatWorkMove(step, translate);
}
