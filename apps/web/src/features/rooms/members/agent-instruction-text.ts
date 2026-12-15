import { GENERAL_AGENT_INSTRUCTIONS } from "@linger/service-kit/agent-defaults";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { starterAgentInstructionsMessages } from "./starter-agent-instructions.messages";

import { agentInfoMessages } from "./agent-info.messages";

export type BuiltInAgentInstructionsKey =
  keyof typeof starterAgentInstructionsMessages;

const BUILT_IN_SUMMARY_MESSAGES: Record<
  BuiltInAgentInstructionsKey,
  Message<string>
> = {
  anotherMe: agentInfoMessages.builtInSummaryAnotherMe,
  research: agentInfoMessages.builtInSummaryResearch,
  review: agentInfoMessages.builtInSummaryReview,
};

export const UNSET_AGENT_INSTRUCTIONS =
  agentInfoMessages.instructionsUnset.source;

export function presentAgentInstructions(instructions: string) {
  const text = instructions.trim();
  if (!text || text === GENERAL_AGENT_INSTRUCTIONS.trim()) return "";
  const wrapped = text.match(/^<identity>\s*([\s\S]*?)\s*<\/identity>$/);
  return (wrapped?.[1] ?? text).trim();
}

export function builtInAgentInstructionsKey(
  instructions: string,
): BuiltInAgentInstructionsKey | null {
  const trimmed = instructions.trim();
  for (const key of Object.keys(
    starterAgentInstructionsMessages,
  ) as BuiltInAgentInstructionsKey[]) {
    const source = starterAgentInstructionsMessages[key].source;
    if (source === instructions || source === trimmed) {
      return key;
    }
  }
  return null;
}

/** Returns the localized human-friendly summary for built-in starter Agents
 * (Another Me, Research, Review), or `null` for custom instructions. */
export function builtInAgentSummary(
  instructions: string | null | undefined,
  t: Translate,
): string | null {
  if (typeof instructions !== "string" || !instructions.trim()) return null;
  const key = builtInAgentInstructionsKey(instructions);
  return key ? t(BUILT_IN_SUMMARY_MESSAGES[key]) : null;
}

/** Shows built-in default instructions in the interface language while keeping
 * custom instructions unchanged. */
export function displayAgentInstructions(
  instructions: string,
  t: Translate,
): string {
  const builtInKey = builtInAgentInstructionsKey(instructions);
  return builtInKey
    ? t(starterAgentInstructionsMessages[builtInKey])
    : presentAgentInstructions(instructions);
}
