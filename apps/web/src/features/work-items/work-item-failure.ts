import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorText } from "@/features/teamhub/teamhub-error-text";
import { translate, type Translate } from "@/i18n/language";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { acceptanceMessages } from "./work-item-acceptance.messages";
import { workItemFailureMessages } from "./work-item-failure.messages";
import { workItemsMessages as m } from "./work-items.messages";

/** Preserve actionable errors for other conflicts, such as assignment failures. */
export function updateFailureMessage(error: unknown, t: Translate = translate) {
  if (
    error instanceof TeamHubError &&
    error.code === "WORK_ITEM_ACCEPTANCE_REQUIRED"
  )
    return t(acceptanceMessages.required);
  if (
    error instanceof TeamHubError &&
    (error.code === "WORK_ITEM_CONFLICT" ||
      (error.status === 409 && error.code === "HTTP_409"))
  ) {
    return t(workItemFailureMessages.stateChanged);
  }
  return error instanceof Error && error.message
    ? error.message
    : t(m.updateFailed);
}

/** Conflict and acceptance codes stay worded; every other cause is redacted. */
export function workItemActionError(
  cause: unknown,
  fallback: string,
  t: Translate = translate,
) {
  if (
    cause instanceof TeamHubError &&
    (cause.code === "WORK_ITEM_ACCEPTANCE_REQUIRED" ||
      cause.code === "WORK_ITEM_CONFLICT" ||
      cause.code === "HTTP_409")
  ) {
    return updateFailureMessage(cause, t);
  }
  if (cause instanceof TeamHubError) return teamHubErrorText(cause, t);
  return formatSafeUiError(cause, fallback);
}
