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

/** Translates a known enum key with `Object.hasOwn`, falling back safely for unknown values. */
export function resolveRuleEnumLabel(
  labels: Readonly<Record<string, Message<string>>>,
  value: unknown,
  t: Translate,
  options?: { readonly lowercase?: boolean },
): string {
  if (typeof value === "string" && Object.hasOwn(labels, value)) {
    const resolved = t(labels[value]!);
    return options?.lowercase ? resolved.toLowerCase() : resolved;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return t(m.actionUnknown);
}

export type ShadowDivergence = TeamHubProactiveRuleBook["divergences"][number];

/** Shadow rules in rule-book order. Newly learned rules wait here until promoted. */
export function shadowRuleIds(book: TeamHubProactiveRuleBook): string[] {
  const rules = Array.isArray(book?.rules) ? book.rules : [];
  return rules
    .filter((rule) => rule.status === "shadow")
    .map((rule) => rule.id);
}

/** Divergences are newest first, so the first match is the latest difference. */
export function newestShadowDivergence(
  book: TeamHubProactiveRuleBook,
  ruleId: string,
): ShadowDivergence | undefined {
  const divergences = Array.isArray(book?.divergences) ? book.divergences : [];
  return divergences.find((item) => item.rule_id === ruleId);
}

export function shadowDivergenceLine(
  divergence: ShadowDivergence,
  t: Translate = translate,
): string {
  return t(m.divergenceLine, {
    matter: divergence.matter,
    shadow: resolveRuleEnumLabel(actionMessage, divergence.shadow_action, t, {
      lowercase: true,
    }),
    taken: resolveRuleEnumLabel(actionMessage, divergence.taken_action, t, {
      lowercase: true,
    }),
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
