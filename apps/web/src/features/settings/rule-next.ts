import type {
  TeamHubProactiveAction,
  TeamHubProactiveRuleBook,
} from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { myRulesMessages as m } from "./my-rules.messages";

const nextActionMessage: Record<TeamHubProactiveAction, Message<string>> = {
  notify: m.actionNotifyYou,
  silent: m.actionSilent,
  track: m.actionTrack,
};

export function ruleNextPath(tenantId: string, ruleId: string) {
  return `/t/${encodeURIComponent(tenantId)}/settings/rule-changes/${encodeURIComponent(ruleId)}`;
}

/** What changes the next time this matter comes up, once the shadow rule decides. */
export function nextTimeChange(
  divergence: {
    matter: string;
    shadow_action: TeamHubProactiveAction;
    taken_action: TeamHubProactiveAction;
  },
  t: Translate = translate,
) {
  return t(m.ruleNextChangeLine, {
    matter: divergence.matter,
    shadow: t(nextActionMessage[divergence.shadow_action]).toLowerCase(),
    taken: t(nextActionMessage[divergence.taken_action]).toLowerCase(),
  });
}

export function ruleFromBook(book: TeamHubProactiveRuleBook, ruleId: string) {
  return book.rules.find((rule) => rule.id === ruleId);
}
