import {
  Activity01Icon,
  ApiGatewayIcon,
  Building03Icon,
  Globe02Icon,
} from "@hugeicons/core-free-icons";

import { isDesktopShell } from "@/app/desktop-shell";
import type { IconSvgElement } from "@/components/ui/icon";
import type { CoreModuleId } from "@/features/core-modules/core-modules";
import type { JumpPlace } from "@/features/jump/jump-places";
import { EVERYDAY_SETTINGS_PRIMARY_SEGMENTS } from "@/features/rooms/interface-mode/layout-policy";
import { interfaceLayoutMessages as lm } from "@/features/rooms/interface-mode/interface-layout.messages";
import { actionReceiptMessages } from "@/features/rooms/chat/action-receipt/action-receipt.messages";
import { pointChatSettingsMessages } from "@/features/settings/point-chat-settings.messages";
import { settingsMessages } from "@/features/settings/settings.messages";
import {
  SETTINGS_ENTERPRISE_ITEM_SCHEMA,
  SETTINGS_NAV_GROUPS,
  type SettingsNavItemSchema,
} from "@/features/settings/tools-lingerx/settings-nav-schema";
import { settingsToolsMessages as tm } from "@/features/settings/tools-lingerx/settings-tools.messages";
import {
  SETTINGS_TOOLS_REGISTRY,
  WEB_SEARCH_TOOL_KEYWORDS,
} from "@/features/settings/tools-lingerx/tools-registry";
import { networkMessages } from "@/features/system-monitor/network-activity.messages";
import { unifiedGatewayMessages } from "@/features/unified-gateway/unified-gateway.messages";
import { type Translate, translate } from "@/i18n/language";

import { aliasesForItemId } from "./pinyin-matcher";

export interface DerivedSettingsOptions {
  readonly existingCommandPaths?: ReadonlySet<string>;
  readonly existingPlaces: readonly JumpPlace[];
  readonly isCoreModuleEnabled?: (id: CoreModuleId) => boolean;
  readonly isDesktop?: boolean;
  readonly isJumpPlaceVisible?: (placeId: string) => boolean;
  readonly isSimpleMode?: boolean;
  readonly showEnterprise?: boolean;
  readonly t?: Translate;
  readonly tenantId: string;
}

const ICON_BY_DERIVED_ID: ReadonlyMap<string, IconSvgElement> = (() => {
  const map = new Map<string, IconSvgElement>();
  for (const group of SETTINGS_NAV_GROUPS) {
    for (const item of group.items) {
      map.set(`settings-${item.to}`, item.icon);
    }
  }
  map.set(
    `settings-${SETTINGS_ENTERPRISE_ITEM_SCHEMA.to}`,
    SETTINGS_ENTERPRISE_ITEM_SCHEMA.icon,
  );
  map.set("settings-gateway", ApiGatewayIcon);
  map.set("settings-team-bots", Building03Icon);
  map.set("settings-web-search", Globe02Icon);
  map.set("settings-tool-web-search", Globe02Icon);
  map.set("settings-system-network", Activity01Icon);
  map.set("settings-action-receipts", Activity01Icon);
  for (const tool of SETTINGS_TOOLS_REGISTRY) {
    map.set(`settings-tool-${tool.id}`, tool.icon);
  }
  return map;
})();

/** Resolves the exact Settings sidebar icon for dynamically derived settings places. */
export function derivedSettingsIcon(id: string): IconSvgElement | undefined {
  return ICON_BY_DERIVED_ID.get(id);
}

const EVERYDAY_SETTINGS_PRIMARY_SET: ReadonlySet<string> = new Set(
  EVERYDAY_SETTINGS_PRIMARY_SEGMENTS,
);

function settingsSegmentAllowed(
  segment: string,
  isSimpleMode: boolean,
  isJumpPlaceVisible?: (placeId: string) => boolean,
): boolean {
  if (isSimpleMode && !EVERYDAY_SETTINGS_PRIMARY_SET.has(segment)) {
    return false;
  }
  if (isJumpPlaceVisible && !isJumpPlaceVisible(segment)) {
    return false;
  }
  return true;
}

function buildSchemaPlace({
  encodedTenant,
  isSimpleMode,
  schema,
  t,
}: {
  encodedTenant: string;
  isSimpleMode: boolean;
  schema: SettingsNavItemSchema;
  t: Translate;
}): JumpPlace {
  const id = `settings-${schema.to}`;
  const extraKeywords: string[] = [];
  if (schema.to === "point-chat") {
    extraKeywords.push(
      t(pointChatSettingsMessages.title),
      t(pointChatSettingsMessages.windowSectionTitle),
      t(pointChatSettingsMessages.quickActionsSectionTitle),
      t(pointChatSettingsMessages.privacySectionTitle),
      t(pointChatSettingsMessages.compactModeLabel),
      t(pointChatSettingsMessages.opacityLabel),
    );
  }
  if (schema.to === "voice") {
    extraKeywords.push(
      "voice",
      "speech",
      t(lm.settingsItemVoiceAndSpeech),
      "\u8bed\u97f3",
      "\u6717\u8bfb",
    );
  }
  if (schema.to === "my-rules") {
    extraKeywords.push(
      "rules",
      "my rules",
      "\u89c4\u5219",
      "\u6211\u7684\u89c4\u5219",
    );
  }
  if (schema.to === "channels") {
    extraKeywords.push(
      "phone",
      "phones",
      "channels",
      t(lm.settingsItemPhoneAndChannels),
      "\u624b\u673a",
      "\u6d88\u606f\u6e20\u9053",
    );
  }
  if (schema.to === "system") {
    extraKeywords.push(
      "privacy",
      "storage",
      "cleanup",
      t(lm.settingsItemPrivacyAndStorage),
      "\u9690\u79c1",
      "\u5b58\u50a8",
      "\u6e05\u7406",
    );
  }
  if (schema.to === "about") {
    extraKeywords.push(
      "about",
      "updates",
      t(lm.settingsItemAboutAndUpdates),
      "\u5173\u4e8e",
      "\u66f4\u65b0",
    );
  }
  const title =
    isSimpleMode && schema.to === "voice"
      ? t(lm.settingsItemVoiceAndSpeech)
      : isSimpleMode && schema.to === "channels"
        ? t(lm.settingsItemPhoneAndChannels)
        : isSimpleMode && schema.to === "system"
          ? t(lm.settingsItemPrivacyAndStorage)
          : isSimpleMode && schema.to === "about"
            ? t(lm.settingsItemAboutAndUpdates)
            : t(schema.label);
  return {
    detail: t(settingsMessages.title),
    id,
    keywords: [
      ...(schema.keywords ?? []),
      ...extraKeywords,
      ...aliasesForItemId(id),
      `settings \u203a ${schema.to}`,
      t(settingsMessages.title),
    ],
    path: `/t/${encodedTenant}/settings/${schema.to}`,
    title,
  };
}

/**
 * Dynamically derives missing Settings destinations from `SETTINGS_NAV_GROUPS`,
 * `SETTINGS_ENTERPRISE_ITEM_SCHEMA`, `SETTINGS_TOOLS_REGISTRY`, and nested
 * `settings-search.ts` sub-routes while respecting platform, mode, Core Module,
 * and Enterprise RBAC gates with zero path duplicates.
 */
export function buildDerivedSettingsPlaces({
  existingCommandPaths,
  existingPlaces,
  isCoreModuleEnabled,
  isDesktop = isDesktopShell(),
  isJumpPlaceVisible,
  isSimpleMode = false,
  showEnterprise = false,
  t = translate,
  tenantId,
}: DerivedSettingsOptions): JumpPlace[] {
  const encodedTenant = encodeURIComponent(tenantId);
  const seenPaths = new Set<string>();
  for (const place of existingPlaces) {
    seenPaths.add(place.path);
  }
  if (existingCommandPaths) {
    for (const path of existingCommandPaths) {
      seenPaths.add(path);
    }
  }

  const derived: JumpPlace[] = [];
  const pushUnique = (place: JumpPlace) => {
    if (seenPaths.has(place.path)) return;
    seenPaths.add(place.path);
    derived.push(place);
  };

  const schemas: SettingsNavItemSchema[] = [
    ...SETTINGS_NAV_GROUPS.flatMap((group) => group.items),
    ...(showEnterprise ? [SETTINGS_ENTERPRISE_ITEM_SCHEMA] : []),
  ];

  for (const schema of schemas) {
    if (schema.desktopOnly && !isDesktop) continue;
    if (!settingsSegmentAllowed(schema.to, isSimpleMode, isJumpPlaceVisible)) {
      continue;
    }
    pushUnique(buildSchemaPlace({ encodedTenant, isSimpleMode, schema, t }));
  }

  // Nested Models & Routing hub sub-route: Unified Gateway (Engineering Mode only).
  if (
    !isSimpleMode &&
    settingsSegmentAllowed("models", isSimpleMode, isJumpPlaceVisible)
  ) {
    pushUnique({
      detail: `${t(settingsMessages.title)} \u00b7 ${t(settingsMessages.models)}`,
      id: "settings-gateway",
      keywords: [
        "unified gateway",
        "gateway",
        "api",
        "openai",
        "anthropic",
        "responses",
        "claude code",
        "codex",
        "cursor",
        "cherry studio",
        "lan",
        "models?tab=gateway",
        ...aliasesForItemId("settings-gateway"),
      ],
      path: `/t/${encodedTenant}/settings/models?tab=gateway`,
      title: t(unifiedGatewayMessages.navLabel),
    });
  }

  // Enterprise-gated Team Bots sub-route (Enterprise Console only).
  if (
    showEnterprise &&
    !isSimpleMode &&
    settingsSegmentAllowed("enterprise", isSimpleMode, isJumpPlaceVisible)
  ) {
    pushUnique({
      detail: `${t(settingsMessages.title)} \u00b7 ${t(settingsMessages.enterprise)}`,
      id: "settings-team-bots",
      keywords: [
        "team bots",
        "enterprise?tab=team-bots",
        ...aliasesForItemId("settings-team-bots"),
      ],
      path: `/t/${encodedTenant}/settings/enterprise?tab=team-bots`,
      title: t(settingsMessages.teamBots),
    });
  }

  // Nested System -> Network activity & Action receipts sub-routes (Engineering Mode only).
  if (
    !isSimpleMode &&
    settingsSegmentAllowed("system", isSimpleMode, isJumpPlaceVisible)
  ) {
    const systemDetail = `${t(settingsMessages.title)} \u00b7 ${t(settingsMessages.system)}`;
    pushUnique({
      detail: systemDetail,
      id: "settings-system-network",
      keywords: [
        "network",
        "airgap",
        "packs",
        "system?tab=network",
        ...aliasesForItemId("settings-system-network"),
      ],
      path: `/t/${encodedTenant}/settings/system?tab=network`,
      title: t(networkMessages.title),
    });
    pushUnique({
      detail: systemDetail,
      id: "settings-action-receipts",
      keywords: [
        "action receipts",
        "#action-receipts",
        ...aliasesForItemId("settings-action-receipts"),
      ],
      path: `/t/${encodedTenant}/settings/system?tab=network#action-receipts`,
      title: t(actionReceiptMessages.visibilityTitle),
    });
  }

  // Secondary Tools sub-items (mirrors settings-search.ts, using Tools › {tool} breadcrumb).
  if (settingsSegmentAllowed("tools", isSimpleMode, isJumpPlaceVisible)) {
    for (const tool of SETTINGS_TOOLS_REGISTRY) {
      if (
        tool.requiredCoreModule &&
        isCoreModuleEnabled &&
        !isCoreModuleEnabled(tool.requiredCoreModule)
      ) {
        continue;
      }
      if (isJumpPlaceVisible && !isJumpPlaceVisible(`tools-${tool.id}`)) {
        continue;
      }
      const toolLabel = t(tool.label);
      const id = `settings-tool-${tool.id}`;
      pushUnique({
        detail: t(settingsMessages.title),
        id,
        keywords: [
          toolLabel,
          ...tool.keywords,
          ...aliasesForItemId(id),
          t(settingsMessages.title),
        ],
        path: `/t/${encodedTenant}/settings/tools/${tool.id}`,
        title: t(tm.toolsSearchBreadcrumb, { tool: toolLabel }),
      });
    }

    // Keep Web Search discoverable via Tavily/Pinyin/Chinese search aliases:
    // routes to `/apps?tab=web-search` when External Connectors is enabled,
    // or falls back to `/settings/tools/web-search` when it is turned off.
    const externalConnectorsEnabled = isCoreModuleEnabled
      ? isCoreModuleEnabled("external-connectors")
      : true;
    const webSearchLabel = t(tm.toolWebSearch);
    if (externalConnectorsEnabled) {
      pushUnique({
        detail: `${t(settingsMessages.title)} \u00b7 ${webSearchLabel}`,
        id: "settings-web-search",
        keywords: [
          webSearchLabel,
          ...WEB_SEARCH_TOOL_KEYWORDS,
          "apps?tab=web-search",
          ...aliasesForItemId("settings-web-search"),
        ],
        path: `/t/${encodedTenant}/apps?tab=web-search`,
        title: webSearchLabel,
      });
    } else {
      pushUnique({
        detail: t(settingsMessages.title),
        id: "settings-tool-web-search",
        keywords: [
          webSearchLabel,
          ...WEB_SEARCH_TOOL_KEYWORDS,
          ...aliasesForItemId("settings-tool-web-search"),
          t(settingsMessages.title),
        ],
        path: `/t/${encodedTenant}/settings/tools/web-search`,
        title: t(tm.toolsSearchBreadcrumb, { tool: webSearchLabel }),
      });
    }
  }

  return derived;
}
