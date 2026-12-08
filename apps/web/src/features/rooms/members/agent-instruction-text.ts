import { GENERAL_AGENT_INSTRUCTIONS } from "@linger/service-kit/agent-defaults";

import { agentInfoMessages } from "./agent-info.messages";

export const UNSET_AGENT_INSTRUCTIONS =
  agentInfoMessages.instructionsUnset.source;

export function presentAgentInstructions(instructions: string) {
  const text = instructions.trim();
  if (!text || text === GENERAL_AGENT_INSTRUCTIONS.trim()) return "";
  const wrapped = text.match(/^<identity>\s*([\s\S]*?)\s*<\/identity>$/);
  return (wrapped?.[1] ?? text).trim();
}
