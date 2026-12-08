import type {
  TeamHubProactiveAction,
  TeamHubProactiveRuleBook,
} from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { myRulesMessages as m } from "./my-rules.messages";
import { resolveRuleEnumLabel } from "./shadow-rule-review";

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
    shadow: resolveRuleEnumLabel(
      nextActionMessage,
      divergence.shadow_action,
      t,
      { lowercase: true },
    ),
    taken: resolveRuleEnumLabel(nextActionMessage, divergence.taken_action, t, {
      lowercase: true,
    }),
  });
}

export function ruleFromBook(book: TeamHubProactiveRuleBook, ruleId: string) {
  const rules = Array.isArray(book?.rules) ? book.rules : [];
  return rules.find((rule) => rule.id === ruleId);
}
