import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { translate, type Translate } from "@/i18n/language";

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
