import type { Translate } from "@/i18n/language";

import { modelSourceRuntimeLabels } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";

export function formatSubscriptionNotice(
  runtime: string | undefined,
  t: Translate,
): string {
  const trimmed = typeof runtime === "string" ? runtime.trim() : "";
  if (!trimmed) {
    return t(m.subscriptionNoticeGeneric);
  }
  const label = Object.hasOwn(modelSourceRuntimeLabels, trimmed)
    ? modelSourceRuntimeLabels[trimmed as keyof typeof modelSourceRuntimeLabels]
    : trimmed;
  return t(m.subscriptionNotice, { runtime: label });
}
