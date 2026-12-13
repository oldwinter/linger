import { translate, type Translate } from "@/i18n/language";

import { workItemsMessages as m } from "./work-items.messages";

/** A failed write says what TeamHub said, or that the Item could not change. */
export function updateFailureMessage(error: unknown, t: Translate = translate) {
  return error instanceof Error && error.message
    ? error.message
    : t(m.updateFailed);
}
