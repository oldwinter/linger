import type { Translate } from "./language";
import { channelNames } from "./locales/channel-names.messages";

export function channelName(t: Translate, provider: string, fallback: string) {
  if (typeof provider === "string" && Object.hasOwn(channelNames, provider)) {
    return t(channelNames[provider as keyof typeof channelNames]);
  }
  return typeof fallback === "string" ? fallback : "";
}
