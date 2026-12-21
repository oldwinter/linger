import { createElement, type ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import type { useT } from "@/i18n/use-translation";

import { actionReceiptMessages } from "../rooms/chat/action-receipt/action-receipt.messages";
import { networkMessages } from "../system-monitor/network-activity.messages";
import { settingsToolsMessages as tm } from "./tools-lingerx/settings-tools.messages";
import { SETTINGS_TOOLS_REGISTRY } from "./tools-lingerx/tools-registry";

export interface SettingsNavItem {
  readonly count?: number;
  readonly icon: ReactNode;
  readonly keywords?: readonly string[];
  readonly label: string;
  readonly matchSubpaths?: boolean;
  readonly secondaryLabel?: string;
  readonly statusDot?: "danger" | "warning";
  readonly to: string;
}

export function searchSettings(
  items: readonly SettingsNavItem[],
  term: string,
  t: ReturnType<typeof useT>,
): SettingsNavItem[] {
  const needle = term.trim().toLocaleLowerCase();
  if (!needle) return [];

  const destinations: SettingsNavItem[] = [...items];

  // Nested tabs inherit both the icon and availability of their parent.
  const system = items.find((item) => item.to === "system");
  if (system) {
    destinations.push(
      {
        icon: system.icon,
        to: "system?tab=network",
        label: t(networkMessages.title),
        keywords: ["network", "airgap", "packs", "\u7f51\u7edc\u6d3b\u52a8"],
      },
      {
        icon: system.icon,
        to: "system?tab=network#action-receipts",
        label: t(actionReceiptMessages.visibilityTitle),
        keywords: ["action receipts", "\u64cd\u4f5c\u56de\u6267"],
      },
    );
  }

  // Secondary Tools sub-items inherit availability of the Tools section and
  // display a concise parent breadcrumb in search results.
  const tools = items.find((item) => item.to === "tools");
  if (tools) {
    for (const tool of SETTINGS_TOOLS_REGISTRY) {
      const label = t(tool.label);
      destinations.push({
        icon: createElement(Icon, { icon: tool.icon, size: 14 }),
        keywords: tool.keywords,
        label,
        secondaryLabel: t(tm.toolsSearchBreadcrumb, { tool: label }),
        to: `tools/${tool.id}`,
      });
    }
  }

  const matched = destinations.filter((item) => {
    if (item.label.toLocaleLowerCase().includes(needle)) return true;
    if (item.secondaryLabel?.toLocaleLowerCase().includes(needle)) return true;
    return Boolean(
      item.keywords?.some((keyword) =>
        keyword.toLocaleLowerCase().includes(needle),
      ),
    );
  });

  // Rank direct label matches ahead of keyword-only hits while preserving order.
  const labelMatches: SettingsNavItem[] = [];
  const keywordMatches: SettingsNavItem[] = [];
  for (const item of matched) {
    if (item.label.toLocaleLowerCase().includes(needle)) {
      labelMatches.push(item);
    } else {
      keywordMatches.push(item);
    }
  }
  return [...labelMatches, ...keywordMatches];
}
