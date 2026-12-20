import type { ReactNode } from "react";
import type { useT } from "@/i18n/use-translation";
import { actionReceiptMessages } from "../rooms/chat/action-receipt/action-receipt.messages";
import { networkMessages } from "../system-monitor/network-activity.messages";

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
  return destinations.filter((item) =>
    item.label.toLocaleLowerCase().includes(term),
  );
}
