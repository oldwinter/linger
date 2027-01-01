import type { PersonalMomentFeedbackAction } from "./queries";
import { isPromotableMomentFeedbackAction } from "./v2-lingerx/personal-pulse-v2-model";

export interface FeedbackNoticeEntry {
  readonly action?: PersonalMomentFeedbackAction;
  readonly canPromoteRule?: boolean;
  readonly isError: boolean;
  readonly text: string;
}

export function resolveMomentFeedbackFailureNotice(options: {
  readonly action: PersonalMomentFeedbackAction;
  readonly errorText: string;
  readonly previous?: FeedbackNoticeEntry;
  readonly promoteToRule?: boolean;
  readonly ruleAction?: PersonalMomentFeedbackAction;
}): FeedbackNoticeEntry {
  if (!options.promoteToRule) {
    return { isError: true, text: options.errorText };
  }
  const preservedAction =
    options.ruleAction ??
    (isPromotableMomentFeedbackAction(options.action)
      ? options.action
      : options.previous?.action);
  return {
    action: preservedAction,
    canPromoteRule: true,
    isError: true,
    text: options.errorText,
  };
}

export function resolveMomentFeedbackSuccessNotice(options: {
  readonly action: PersonalMomentFeedbackAction;
  readonly appliedRuleText?: string | null;
  readonly defaultConfirmation: string;
  readonly mutedConfirmation: string;
  readonly ruleSavedConfirmation: string;
  readonly savedPocketConfirmation: string;
  readonly savedToPocketNote?: boolean;
  readonly snoozedConfirmation: string;
  readonly tellSoonerConfirmation: string;
}): FeedbackNoticeEntry {
  let text = options.defaultConfirmation;
  let canPromoteRule = false;
  if (options.appliedRuleText) {
    text = options.ruleSavedConfirmation;
  } else if (options.savedToPocketNote) {
    text = options.savedPocketConfirmation;
  } else if (options.action === "stay_silent") {
    text = options.mutedConfirmation;
    canPromoteRule = true;
  } else if (options.action === "follow_up_later") {
    text = options.snoozedConfirmation;
    canPromoteRule = true;
  } else if (options.action === "tell_sooner") {
    text = options.tellSoonerConfirmation;
    canPromoteRule = true;
  }
  return { action: options.action, canPromoteRule, isError: false, text };
}
