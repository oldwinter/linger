import { createElement, type ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import type { useT } from "@/i18n/use-translation";

import { actionReceiptMessages } from "../rooms/chat/action-receipt/action-receipt.messages";
import { rearviewMessages } from "../rearview-lingerx/rearview.messages";
import { networkMessages } from "../system-monitor/network-activity.messages";
import { usageTelemetryMessages } from "../usage-telemetry/usage-telemetry.messages";
import { pointChatSettingsMessages } from "./point-chat-settings.messages";
import { settingsToolsMessages as tm } from "./tools-lingerx/settings-tools.messages";
import {
  SETTINGS_TOOLS_REGISTRY,
  type SettingsToolDefinition,
} from "./tools-lingerx/tools-registry";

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

export interface SearchSettingsOptions {
  readonly isToolVisible?: (tool: SettingsToolDefinition) => boolean;
  readonly includeNestedSystemRoutes?: boolean;
}

export function searchSettings(
  items: readonly SettingsNavItem[],
  term: string,
  t: ReturnType<typeof useT>,
  options?: SearchSettingsOptions,
): SettingsNavItem[] {
  const needle = term.trim().toLocaleLowerCase();
  if (!needle) return [];

  const destinations: SettingsNavItem[] = [...items];

  // Nested tabs inherit both the icon and availability of their parent.
  const system = items.find((item) => item.to === "system");
  if (system && options?.includeNestedSystemRoutes !== false) {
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
      {
        icon: system.icon,
        to: "system?tab=usage",
        label: t(usageTelemetryMessages.tabUsageContext),
        keywords: [
          "usage",
          "tokens",
          "heatmap",
          "cache",
          "quota",
          "cost",
          "\u7528\u91cf",
          "\u70ed\u529b\u56fe",
          "\u7f13\u5b58",
          "\u9650\u989d",
          "\u8d39\u7528",
        ],
      },
    );
  }
  const privacyRouter = items.find((item) => item.to === "privacy-router");
  const rearviewHost = privacyRouter ?? system;
  if (rearviewHost) {
    destinations.push({
      icon: rearviewHost.icon,
      to: `${rearviewHost.to}#rearview`,
      label: t(rearviewMessages.searchLabel),
      keywords: [
        "rearview",
        "trail",
        "receipt",
        "\u5012\u540e\u955c",
        "\u8db3\u8ff9",
        "\u8fd0\u884c\u8db3\u8ff9",
      ],
    });
  }
  const pointChat = items.find((item) => item.to === "point-chat");
  const pointChatExtraKeywords = pointChat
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
    : [];

  // Secondary Tools sub-items inherit availability of the Tools section and
  // any tool-specific Core Module gate, and show a concise parent breadcrumb.
  const tools = items.find((item) => item.to === "tools");
  if (tools) {
    for (const tool of SETTINGS_TOOLS_REGISTRY) {
      if (options?.isToolVisible && !options.isToolVisible(tool)) continue;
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
    if (
      item.keywords?.some((keyword) =>
        keyword.toLocaleLowerCase().includes(needle),
      )
    ) {
      return true;
    }
    if (
      item.to === "point-chat" &&
      pointChatExtraKeywords.some((keyword) =>
        keyword.toLocaleLowerCase().includes(needle),
      )
    ) {
      return true;
    }
    return false;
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
