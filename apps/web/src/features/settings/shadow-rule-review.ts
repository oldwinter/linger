import type {
  TeamHubProactiveAction,
  TeamHubProactiveRuleBook,
} from "@/features/teamhub/teamhub-types";
import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { myRulesMessages as m } from "./my-rules.messages";

const actionMessage: Record<TeamHubProactiveAction, Message<string>> = {
  notify: m.actionNotify,
  track: m.actionTrack,
  silent: m.actionSilent,
};

export type ShadowDivergence = TeamHubProactiveRuleBook["divergences"][number];

/** Shadow rules in rule-book order. Newly learned rules wait here until promoted. */
export function shadowRuleIds(book: TeamHubProactiveRuleBook): string[] {
  return book.rules
    .filter((rule) => rule.status === "shadow")
    .map((rule) => rule.id);
}

/** Divergences are newest first, so the first match is the latest difference. */
export function newestShadowDivergence(
  book: TeamHubProactiveRuleBook,
  ruleId: string,
): ShadowDivergence | undefined {
  return book.divergences.find((item) => item.rule_id === ruleId);
}

export function shadowDivergenceLine(
  divergence: ShadowDivergence,
  t: Translate = translate,
): string {
  return t(m.divergenceLine, {
    matter: divergence.matter,
    shadow: t(actionMessage[divergence.shadow_action]).toLowerCase(),
    taken: t(actionMessage[divergence.taken_action]).toLowerCase(),
  });
}

/** The closing line after every shadow rule in the walk has been seen. */
export function reviewResultCopy(
  promoted: number,
  left: number,
  t: Translate = translate,
): string {
  if (promoted === 0) {
    return t(m.reviewLeftAllInShadow, { count: left });
  }
  const promotedLine = t(m.promotedSummary, { count: promoted });
  const leftLine =
    left === 0
      ? t(m.reviewNoneStayInShadow)
      : t(m.leftInShadowSummary, { count: left });
  return `${promotedLine} ${leftLine}`;
}
