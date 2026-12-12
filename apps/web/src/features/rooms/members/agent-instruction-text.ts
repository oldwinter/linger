import { GENERAL_AGENT_INSTRUCTIONS } from "@linger/service-kit/agent-defaults";
import type { Translate } from "@/i18n/language";

import { starterAgentInstructionsMessages } from "./starter-agent-instructions.messages";

import { agentInfoMessages } from "./agent-info.messages";

export type BuiltInAgentInstructionsKey =
  keyof typeof starterAgentInstructionsMessages;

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
  for (const key of Object.keys(
    starterAgentInstructionsMessages,
  ) as BuiltInAgentInstructionsKey[]) {
    if (starterAgentInstructionsMessages[key].source === instructions) {
      return key;
    }
  }
  return null;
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
