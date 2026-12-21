import type { ReactNode } from "react";
import type { useT } from "@/i18n/use-translation";
import { actionReceiptMessages } from "../rooms/chat/action-receipt/action-receipt.messages";
import { networkMessages } from "../system-monitor/network-activity.messages";
import { pointChatSettingsMessages } from "./point-chat-settings.messages";

export interface SettingsNavItem {
  readonly count?: number;
  readonly icon: ReactNode;
  readonly label: string;
  readonly statusDot?: "danger" | "warning";
  readonly to: string;
}

export function searchSettings(
  items: readonly SettingsNavItem[],
  term: string,
  t: ReturnType<typeof useT>,
) {
  if (!term) return [];
  const destinations = [...items];
  // Nested tabs inherit both the icon and availability of their parent.
  const system = items.find((item) => item.to === "system");
  if (system) {
    destinations.push(
      {
        icon: system.icon,
        to: "system?tab=network",
        label: t(networkMessages.title),
      },
      {
        icon: system.icon,
        to: "system?tab=network#action-receipts",
        label: t(actionReceiptMessages.visibilityTitle),
      },
    );
  }
  const pointChat = items.find((item) => item.to === "point-chat");
  const pointChatSearchHaystack = pointChat
    ? [
        t(pointChatSettingsMessages.title),
        t(pointChatSettingsMessages.windowSectionTitle),
        t(pointChatSettingsMessages.quickActionsSectionTitle),
        t(pointChatSettingsMessages.privacySectionTitle),
        t(pointChatSettingsMessages.compactModeLabel),
        t(pointChatSettingsMessages.opacityLabel),
        "point & chat",
        "point-chat",
      ]
        .join(" ")
        .toLocaleLowerCase()
    : "";
  return destinations.filter((item) => {
    if (item.label.toLocaleLowerCase().includes(term)) return true;
    if (item.to === "point-chat" && pointChatSearchHaystack.includes(term)) {
      return true;
    }
    return false;
  });
}
