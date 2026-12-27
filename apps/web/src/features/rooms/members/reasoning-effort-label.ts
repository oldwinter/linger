import type { TeamHubAgentReasoningEffort } from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { composerMessages } from "../chat/composer.messages";

export const reasoningEffortMessages: Readonly<Record<string, Message>> = {
  off: composerMessages.effortOff,
  none: composerMessages.effortNone,
  minimal: composerMessages.effortMinimal,
  low: composerMessages.effortLow,
  medium: composerMessages.effortMedium,
  high: composerMessages.effortHigh,
  xhigh: composerMessages.effortExtraHigh,
  max: composerMessages.effortMaximum,
  ultra: composerMessages.effortUltra,
  persistent: composerMessages.effortPersistent,
};

/** The effort's name; a component passes its own `t` to follow the language. */
export function reasoningEffortLabel(
  value: TeamHubAgentReasoningEffort,
  t: Translate = translate,
): string {
  if (typeof value !== "string") return "";
  const message = Object.hasOwn(reasoningEffortMessages, value)
    ? reasoningEffortMessages[value]
    : undefined;
  if (message) return t(message);
  const words = value.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value;
}
