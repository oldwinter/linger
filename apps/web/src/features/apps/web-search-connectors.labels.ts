import type {
  TeamHubWebFreeSearchSource,
  TeamHubWebLocalSearchEngine,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { connectorMessages as m } from "./connectors.messages";

const labels: Record<
  TeamHubWebLocalSearchEngine | TeamHubWebFreeSearchSource,
  Message
> = {
  google: m.localSearchEngineGoogle,
  bing: m.localSearchEngineBing,
  baidu: m.localSearchEngineBaidu,
  brave_web: m.localSearchEngineBraveWeb,
  sogou: m.localSearchEngineSogou,
  yahoo: m.localSearchEngineYahoo,
  yandex: m.localSearchEngineYandex,
  duckduckgo: m.localSearchFreeDuckDuckGo,
  you: m.localSearchFreeYou,
};

export function searchSourceLabel(source: string, t: Translate): string {
  return Object.hasOwn(labels, source)
    ? t(labels[source as keyof typeof labels])
    : source;
}

export function searchSources<T extends string>(values: T[]): T[] {
  return Array.isArray(values)
    ? values.filter((value) => typeof value === "string" && value.trim())
    : [];
}
