import {
  AiChipIcon,
  BubbleChatIcon,
  Idea01Icon,
  InformationCircleIcon,
  KeyboardIcon,
  LayoutTwoColumnIcon,
  Mic01Icon,
  Shield01Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEventHandler,
  type MouseEventHandler,
  type ReactNode,
} from "react";
import {
  Link,
  NavLink,
  Outlet,
  useLocation,
  useNavigate,
  useParams,
} from "react-router";

import { isDesktopShell } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useMobileViewport } from "@/components/ui/navigation-drawer";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useSecondaryNavigationWidth,
  useSecondarySidebarCollapsed,
} from "@/components/ui/use-sidebar-width";
import { useCoreModuleEnabled, useCoreModules } from "@/features/core-modules";
import {
  canViewEnterpriseConsole,
  enterpriseStatusQueryOptions,
} from "@/features/enterprise/enterprise-discovery";
import { tenantLocalHealthSummaryQueryOptions } from "@/features/local-models/health-checkup/checkup-queries";
import { getAmbientStatusDotTone } from "@/features/local-models/health-checkup/checkup-rules";
import { useWorkspaceMode } from "@/features/onboarding-lx/context";
import { interfaceLayoutMessages as lm } from "@/features/rooms/interface-mode/interface-layout.messages";
import {
  isEngineeringOnlySettingsSegment,
  resolveLayoutPolicyFromContext,
} from "@/features/rooms/interface-mode/layout-policy";
import { useHasUnifiedSidebarToggle } from "@/features/rooms/primary-navigation/shell-navigation-bridge";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { desktopMobileCompanion } from "./desktop-mobile-companion";
import { pairedPhonesQueryOptions } from "./phone-queries";
import { searchSettings, type SettingsNavItem } from "./settings-search";
import { settingsMessages } from "./settings.messages";
import { SidebarQuotaTail } from "@/features/usage-telemetry/usage-insights-lingerx/sidebar-quota-tail";
import { useSidebarQuotaBadgeMode } from "@/features/usage-telemetry/usage-insights-lingerx/sidebar-quota-preference";
import {
  SETTINGS_ENTERPRISE_ITEM_SCHEMA,
  SETTINGS_NAV_GROUPS,
  type SettingsNavItemSchema,
} from "./tools-lingerx/settings-nav-schema";

type NavScrollFade = "none" | "left" | "right" | "both";

const NAV_SCROLL_FADE_CLASS: Record<NavScrollFade, string> = {
  none: "",
  left: "max-md:[mask-image:linear-gradient(to_right,transparent_0,black_24px,black_100%)]",
  right:
    "max-md:[mask-image:linear-gradient(to_right,black_0,black_calc(100%-24px),transparent_100%)]",
  both: "max-md:[mask-image:linear-gradient(to_right,transparent_0,black_24px,black_calc(100%-24px),transparent_100%)]",
};

function computeNavScrollFade(nav: HTMLElement): NavScrollFade {
  const maxScrollLeft = nav.scrollWidth - nav.clientWidth;
  if (maxScrollLeft <= 1) return "none";
  const canScrollLeft = nav.scrollLeft > 1;
  const canScrollRight = nav.scrollLeft < maxScrollLeft - 1;
  if (canScrollLeft && canScrollRight) return "both";
  if (canScrollLeft) return "left";
  if (canScrollRight) return "right";
  return "none";
}

const ROUTES_WITH_OWN_MAIN = new Set([
  "general",
  "data",
  "companion",
  "trust-network",
  "team-bots",
  "computers",
  "phones",
  "channels",
  "models",
  "gateway",
  "voice",
  "services",
  "recovery",
  "modules",
  "labs",
  "point-chat",
  "mcp",
  "plugins",
  "tools",
]);

/** Settings is a page in the Space shell: flat grouped sections beside the rail. */
export function SettingsLayout() {
  const { hash, pathname, search, key } = useLocation();
  const navigate = useNavigate();
  const compactNav = useMobileViewport("md");
  const [filter, setFilter] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const filterRef = useRef<HTMLInputElement>(null);
  const term = filter.trim().toLocaleLowerCase();
  const mode = useWorkspaceMode();
  const isEverydaySettings =
    resolveLayoutPolicyFromContext(mode).settingsLayout === "everyday";
  const focusAfterNavigation = useRef<"switch" | "search" | null>(null);
  const switchToEngineering: MouseEventHandler<HTMLButtonElement> = (event) => {
    focusAfterNavigation.current = event.detail === 0 ? "switch" : null;
    mode?.choose("expert");
  };
  const pendingKeyboardNavRef = useRef(false);
  useEffect(() => {
    // Pointer clicks blur in SettingsLink. Only transfer keyboard focus when
    // the selected result is about to disappear from this navigation.
    focusAfterNavigation.current =
      pendingKeyboardNavRef.current ||
      Boolean(
        filterRef.current?.value &&
        navRef.current?.contains(document.activeElement),
      )
        ? "search"
        : null;
    pendingKeyboardNavRef.current = false;
    setFilter("");
    setHighlightedIndex(0);
  }, [key]);
  useEffect(() => {
    setHighlightedIndex(0);
  }, [term]);
  const tenantId = useParams().tenantId;
  const { client } = useTeamHubRuntime();
  const t = useT();
  const sectionSegment = pathname.match(/\/settings\/([^/]+)/u)?.[1];
  const systemTab =
    sectionSegment === "system" || sectionSegment === "resources"
      ? new URLSearchParams(search).get("tab")
      : null;
  const isToolsRoute = sectionSegment === "tools";
  const childProvidesMain =
    sectionSegment !== undefined &&
    ROUTES_WITH_OWN_MAIN.has(sectionSegment) &&
    !(sectionSegment === "phones" && Boolean(desktopMobileCompanion()));
  const ViewportTag = childProvidesMain ? "div" : "main";
  const navigationWidth = useSecondaryNavigationWidth(tenantId ?? "");
  const hasUnifiedToggle = useHasUnifiedSidebarToggle();
  const [sidebarCollapsed, setSidebarCollapsed] = useSecondarySidebarCollapsed(
    tenantId ?? "",
    "settings",
  );
  const navRef = useRef<HTMLElement>(null);
  const viewportElRef = useRef<HTMLElement | null>(null);
  const setViewportEl = useCallback((el: HTMLElement | null) => {
    viewportElRef.current = el;
  }, []);
  const [navScrollFade, setNavScrollFade] = useState<NavScrollFade>("none");

  useEffect(() => {
    if (hash) return;
    const viewport = viewportElRef.current;
    if (viewport) {
      viewport.scrollTop = 0;
    }
  }, [pathname, hash, systemTab]);

  const syncNavScrollFade = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const next = computeNavScrollFade(nav);
    setNavScrollFade((prev) => (prev === next ? prev : next));
  }, []);

  useEffect(() => {
    const scrollTargetIntoView = () => {
      const activeLink = navRef.current?.querySelector<HTMLElement>(
        '[aria-current="page"]',
      );
      if (activeLink && typeof activeLink.scrollIntoView === "function") {
        activeLink.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    };

    if (
      (focusAfterNavigation.current === "search" && !term) ||
      (focusAfterNavigation.current === "switch" && !isEverydaySettings)
    ) {
      focusAfterNavigation.current = null;
      const destination = navRef.current?.querySelector<HTMLElement>(
        '[aria-current="page"]',
      );
      const target =
        sidebarCollapsed && !compactNav
          ? viewportElRef.current
          : (destination ?? filterRef.current);
      target?.focus({ preventScroll: true });
    }
    scrollTargetIntoView();
    if (typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(() => {
      scrollTargetIntoView();
      syncNavScrollFade();
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [
    pathname,
    search,
    term,
    syncNavScrollFade,
    isEverydaySettings,
    sidebarCollapsed,
    compactNav,
  ]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(syncNavScrollFade);
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(syncNavScrollFade)
        : null;
    observer?.observe(nav);
    window.addEventListener("resize", syncNavScrollFade);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", syncNavScrollFade);
    };
  }, [syncNavScrollFade]);

  useEffect(() => {
    if (hasUnifiedToggle) return;
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        isImeComposition(event) ||
        (event.key !== "\\" && event.code !== "Backslash")
      ) {
        return;
      }
      if (pathname.endsWith("/settings/shortcuts")) return;
      if (
        document.querySelector(
          'dialog[open], [role="dialog"][aria-modal="true"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      setSidebarCollapsed(!sidebarCollapsed);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasUnifiedToggle, pathname, setSidebarCollapsed, sidebarCollapsed]);

  const coreModules = useCoreModules();
  const { isJumpPlaceVisible } = coreModules;
  const companionMeshEnabled = useCoreModuleEnabled("companion-mesh");
  const phones = useQuery({
    ...pairedPhonesQueryOptions(client),
    enabled: companionMeshEnabled,
    retry: false,
  });
  const localHealthSummary = useQuery({
    ...tenantLocalHealthSummaryQueryOptions(client, tenantId ?? ""),
    enabled: Boolean(tenantId),
  });

  const onEngineeringOnlySettingsRoute =
    isEverydaySettings &&
    isEngineeringOnlySettingsSegment(sectionSegment, systemTab);

  const enterpriseStatus = useQuery({
    ...enterpriseStatusQueryOptions(client, tenantId ?? ""),
    enabled: Boolean(tenantId),
    retry: false,
  });

  const phoneCount = Array.isArray(phones.data?.items)
    ? phones.data.items.length
    : undefined;
  const modelsStatusDot = getAmbientStatusDotTone(localHealthSummary.data);
  const showEnterpriseNav = canViewEnterpriseConsole(enterpriseStatus.data);
  const sidebarQuotaMode = useSidebarQuotaBadgeMode();

  const desktopShell = isDesktopShell();
  const materializeItem = (schema: SettingsNavItemSchema): SettingsNavItem => ({
    count: schema.to === "phones" ? phoneCount : undefined,
    icon: <Icon icon={schema.icon} size={14} />,
    keywords: schema.keywords,
    label: t(schema.label),
    matchSubpaths: schema.matchSubpaths,
    statusDot: schema.to === "models" ? modelsStatusDot : undefined,
    to: schema.to,
  });

  const everydayGroups: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly items: readonly SettingsNavItem[];
  }> = [
    {
      id: "everyday-appearance",
      label: t(lm.settingsGroupAppearanceAndHabits),
      items: [
        {
          icon: <Icon icon={UserIcon} size={14} />,
          keywords: [
            "general",
            "profile",
            "account",
            "appearance",
            "theme",
            "language",
            "layout",
            "\u901a\u7528",
            "\u5916\u89c2",
            "\u4e3b\u9898",
            "\u8bed\u8a00",
            "\u754c\u9762\u5e03\u5c40",
          ],
          label: t(settingsMessages.general),
          to: "general",
        },
        {
          icon: <Icon icon={KeyboardIcon} size={14} />,
          keywords: [
            "shortcuts",
            "hotkeys",
            "keyboard",
            "\u5feb\u6377\u952e",
            "\u70ed\u952e",
            "\u952e\u76d8",
          ],
          label: t(settingsMessages.shortcuts),
          to: "shortcuts",
        },
      ],
    },
    {
      id: "everyday-ai-voice",
      label: t(lm.settingsGroupAiAndVoice),
      items: [
        {
          icon: <Icon icon={AiChipIcon} size={14} />,
          keywords: [
            "models",
            "local models",
            "byok",
            "subscription",
            "ai",
            "\u6a21\u578b",
            "\u672c\u5730\u6a21\u578b",
          ],
          label: t(settingsMessages.models),
          statusDot: modelsStatusDot,
          to: "models",
        },
        {
          icon: <Icon icon={Mic01Icon} size={14} />,
          keywords: [
            "voice",
            "speech",
            "read aloud",
            "dictation",
            "microphone",
            "tts",
            "asr",
            "\u8bed\u97f3",
            "\u6717\u8bfb",
            "\u542c\u5199",
            "\u9ea6\u514b\u98ce",
          ],
          label: t(lm.settingsItemVoiceAndSpeech),
          to: "voice",
        },
        {
          icon: <Icon icon={Idea01Icon} size={14} />,
          keywords: [
            "rules",
            "my rules",
            "proactive",
            "quiet",
            "\u89c4\u5219",
            "\u6211\u7684\u89c4\u5219",
          ],
          label: t(settingsMessages.myRules),
          to: "my-rules",
        },
      ],
    },
    {
      id: "everyday-devices-privacy",
      label: t(lm.settingsGroupDevicesFilesPrivacy),
      items: [
        {
          count: phoneCount,
          icon: <Icon icon={BubbleChatIcon} size={14} />,
          keywords: [
            "phone",
            "phones",
            "mobile",
            "pairing",
            "channels",
            "wechat",
            "feishu",
            "lark",
            "slack",
            "telegram",
            "discord",
            "\u624b\u673a",
            "\u914d\u5bf9",
            "\u6d88\u606f\u6e20\u9053",
            "\u6e20\u9053",
            "\u5fae\u4fe1",
            "\u98de\u4e66",
          ],
          label: t(lm.settingsItemPhoneAndChannels),
          to: "channels",
        },
        {
          icon: <Icon icon={Shield01Icon} size={14} />,
          keywords: [
            "privacy",
            "storage",
            "cleanup",
            "folders",
            "working folder",
            "airlock",
            "local",
            "\u9690\u79c1",
            "\u5b58\u50a8",
            "\u6e05\u7406",
            "\u5de5\u4f5c\u6587\u4ef6\u5939",
            "\u8131\u654f",
            "\u7eaf\u672c\u5730",
          ],
          label: t(lm.settingsItemPrivacyAndStorage),
          to: "system",
        },
        {
          icon: <Icon icon={InformationCircleIcon} size={14} />,
          keywords: [
            "about",
            "updates",
            "update",
            "version",
            "changelog",
            "\u5173\u4e8e",
            "\u66f4\u65b0",
            "\u7248\u672c",
          ],
          label: t(lm.settingsItemAboutAndUpdates),
          to: "about",
        },
      ],
    },
  ];

  const resolvedGroups = SETTINGS_NAV_GROUPS.map((group) => ({
    id: group.id,
    items: group.items
      .filter((schema) => !schema.desktopOnly || desktopShell)
      .map(materializeItem),
    label: group.label ? t(group.label) : undefined,
  }));
  const enterpriseItems: readonly SettingsNavItem[] = showEnterpriseNav
    ? [materializeItem(SETTINGS_ENTERPRISE_ITEM_SCHEMA)]
    : [];

  const visible = (item: SettingsNavItem) => isJumpPlaceVisible(item.to);
  const engineeringItems = [
    ...resolvedGroups.flatMap((group) => group.items),
    ...enterpriseItems,
  ].filter(visible);
  const everydayItems = everydayGroups
    .flatMap((group) => group.items)
    .filter(visible);
  const everydaySearchExtras = engineeringItems.filter(
    (item) => item.to === "data",
  );
  const searchableItems = isEverydaySettings
    ? [...everydayItems, ...everydaySearchExtras]
    : engineeringItems;
  const results = searchSettings(searchableItems, term, t, {
    includeNestedSystemRoutes: !isEverydaySettings,
    isToolVisible: (tool) =>
      !tool.requiredCoreModule ||
      coreModules.isEnabled(tool.requiredCoreModule),
  });
  const activeResultIndex =
    results.length > 0 ? Math.min(highlightedIndex, results.length - 1) : -1;

  const onNavKeyDown: KeyboardEventHandler<HTMLElement> = (event) => {
    if (
      event.key !== "Escape" ||
      isImeComposition(event) ||
      event.keyCode === 229
    ) {
      return;
    }
    if (term) {
      event.preventDefault();
      event.stopPropagation();
      setFilter("");
      filterRef.current?.focus();
    }
  };

  const isSystemSectionActive = isEverydaySettings
    ? sectionSegment === "system" ||
      sectionSegment === "resources" ||
      sectionSegment === "privacy-router"
    : sectionSegment === "system" || sectionSegment === "resources";
  const isPhoneChannelsActive =
    isEverydaySettings &&
    (sectionSegment === "channels" || sectionSegment === "phones");
  const isAboutSectionActive =
    isEverydaySettings &&
    (sectionSegment === "about" || sectionSegment === "data");

  const link = (
    item: SettingsNavItem,
    options?: {
      readonly showBreadcrumb?: boolean;
      readonly highlighted?: boolean;
      readonly onMouseEnter?: () => void;
    },
  ) => (
    <SettingsLink
      forceActive={
        (item.to === "system" && isSystemSectionActive) ||
        (item.to === "channels" && isPhoneChannelsActive) ||
        (item.to === "about" && isAboutSectionActive)
      }
      highlighted={options?.highlighted}
      key={item.to}
      onKeyDown={onNavKeyDown}
      onMouseEnter={options?.onMouseEnter}
      showBreadcrumb={options?.showBreadcrumb}
      tail={
        item.to === "system" && sidebarQuotaMode !== "off" && tenantId ? (
          <SidebarQuotaTail
            className="ml-auto hidden md:inline-flex"
            tenantId={tenantId}
          />
        ) : undefined
      }
      {...item}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <aside
          aria-label={t(settingsMessages.navigation)}
          className={cn(
            "flex shrink-0 flex-row items-center gap-2 border-b border-border bg-app-surface px-3 py-2 md:min-h-0 md:w-(--sidebar-width) md:flex-col md:items-stretch md:gap-0 md:border-r md:border-b-0 md:py-4",
            sidebarCollapsed && "md:hidden",
          )}
          ref={navigationWidth.styleRef}
          style={navigationWidth.style}
        >
          <div className="flex shrink-0 items-center border-r border-border pr-2 md:border-r-0 md:px-2 md:pt-0.5 md:pb-3">
            <p className="whitespace-nowrap text-sm font-medium text-foreground md:text-lg">
              {t(settingsMessages.title)}
            </p>
          </div>
          <input
            ref={filterRef}
            type="search"
            value={filter}
            aria-label={t(settingsMessages.search)}
            placeholder={t(
              compactNav ? commonMessages.search : settingsMessages.search,
            )}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposition(event) || event.keyCode === 229) {
                return;
              }
              if (event.key === "Escape" && filter) {
                event.preventDefault();
                event.stopPropagation();
                setFilter("");
                return;
              }
              if (!term || results.length === 0) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setHighlightedIndex((prev) => (prev + 1) % results.length);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setHighlightedIndex(
                  (prev) => (prev - 1 + results.length) % results.length,
                );
              } else if (event.key === "Enter") {
                const chosen =
                  activeResultIndex >= 0
                    ? results[activeResultIndex]
                    : undefined;
                if (!chosen) return;
                event.preventDefault();
                pendingKeyboardNavRef.current = true;
                void navigate(chosen.to);
              }
            }}
            className="h-9 w-24 shrink-0 rounded-lg border border-border bg-background px-2.5 text-sm text-app-ink placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring md:mb-2.5 md:w-full"
          />
          <nav
            aria-label={t(settingsMessages.sections)}
            className={cn(
              "workspace-scrollbar flex min-h-0 min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto scroll-px-6 pb-1 [scrollbar-width:thin] md:flex-col md:items-stretch md:gap-0.5 md:overflow-x-visible md:overflow-y-auto md:scroll-px-0 md:scroll-pb-6 md:pb-4",
              NAV_SCROLL_FADE_CLASS[navScrollFade],
            )}
            data-scroll-fade={navScrollFade}
            onScroll={syncNavScrollFade}
            ref={navRef}
          >
            {term ? (
              results.length ? (
                results.map((item, index) =>
                  link(item, {
                    highlighted: index === activeResultIndex,
                    onMouseEnter: () => setHighlightedIndex(index),
                    showBreadcrumb: true,
                  }),
                )
              ) : (
                <span role="status" className="p-2 text-sm text-app-muted">
                  {t(settingsMessages.noResults)}
                </span>
              )
            ) : isEverydaySettings ? (
              <div
                className="contents md:flex md:min-h-0 md:flex-1 md:flex-col md:justify-between md:gap-4"
                data-testid="everyday-settings-nav"
              >
                <div className="contents md:flex md:flex-col md:gap-0.5">
                  {everydayGroups.map((group) => {
                    const children = group.items.filter(visible);
                    if (!children.length) return null;
                    return (
                      <div
                        className="contents md:flex md:flex-col md:gap-0.5"
                        data-settings-group={group.id}
                        key={group.id}
                      >
                        <p className="hidden px-2.5 pt-3.5 pb-1 text-[11px] font-medium text-app-muted first:pt-1 md:block">
                          {group.label}
                        </p>
                        {children.map((item) => link(item))}
                      </div>
                    );
                  })}
                </div>
                {mode ? (
                  <div
                    className="hidden border-t border-border/70 px-2 pt-3 md:block"
                    data-testid="everyday-settings-engineering-cue"
                  >
                    <p className="text-[11px] leading-relaxed text-app-muted">
                      {t(lm.settingsEngineeringCuePrompt)}
                    </p>
                    <button
                      className="mt-1.5 inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid="everyday-settings-switch-engineering"
                      onClick={switchToEngineering}
                      type="button"
                    >
                      <Icon icon={LayoutTwoColumnIcon} size={13} />
                      <span>{t(lm.settingsEngineeringCueAction)}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : (
              <>
                {resolvedGroups.map((group) => {
                  const children = group.items.filter(visible);
                  if (!children.length) return null;
                  return (
                    <div
                      className="contents md:flex md:flex-col md:gap-0.5"
                      data-settings-group={group.id}
                      key={group.id}
                    >
                      {group.label ? (
                        <p className="hidden px-2.5 pt-3.5 pb-1 text-[11px] font-medium text-app-muted md:block">
                          {group.label}
                        </p>
                      ) : null}
                      {children.map((item) => link(item))}
                    </div>
                  );
                })}
                {enterpriseItems.length > 0 && (
                  <div
                    data-settings-enterprise-group="true"
                    className="contents md:flex md:flex-col md:gap-0.5"
                  >
                    <p className="hidden px-2.5 pt-3.5 pb-1 text-[11px] font-medium text-app-muted md:block">
                      {t(settingsMessages.groupEnterprise)}
                    </p>
                    {enterpriseItems.map((item) => link(item))}
                  </div>
                )}
              </>
            )}
          </nav>
        </aside>
        {!sidebarCollapsed ? (
          <div className="relative hidden w-0 shrink-0 md:block">
            <div
              {...navigationWidth.handleProps}
              aria-label={t(settingsMessages.resizeNavigation)}
              className={cn(
                navigationWidth.handleProps.className,
                "hidden md:block",
              )}
            />
          </div>
        ) : null}
        {isToolsRoute ? (
          <Suspense
            fallback={
              <div className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-app-canvas px-4 py-4 md:px-8 md:py-6">
                <SettingsSectionLoading computers={false} />
              </div>
            }
          >
            <div
              className="flex min-h-0 min-w-0 flex-1 flex-col"
              ref={setViewportEl}
              tabIndex={-1}
            >
              {onEngineeringOnlySettingsRoute && mode ? (
                <EngineeringSettingsRouteBanner
                  onSwitch={switchToEngineering}
                />
              ) : null}
              <Outlet />
            </div>
          </Suspense>
        ) : (
          /* Positioned so absolute descendants (screen-reader text) clip here instead of
             stretching the window and letting the whole app scroll. */
          <ViewportTag
            className="workspace-content-viewport workspace-scrollbar relative min-h-0 min-w-0 flex-1 overflow-y-auto bg-app-canvas px-4 py-4 [scrollbar-gutter:stable] md:px-8 md:py-6"
            data-testid="settings-content-viewport"
            ref={setViewportEl}
            tabIndex={-1}
          >
            {onEngineeringOnlySettingsRoute && mode ? (
              <EngineeringSettingsRouteBanner
                className="mx-auto mb-5 max-w-(--app-settings-width) rounded-xl border border-border/80"
                onSwitch={switchToEngineering}
              />
            ) : null}
            {isPhoneChannelsActive && companionMeshEnabled ? (
              <div
                aria-label={t(lm.phoneAndChannelsTitle)}
                className="mx-auto mb-5 flex w-full max-w-(--app-settings-width) items-center gap-1"
                data-testid="everyday-phone-channels-tabs"
              >
                <div className="inline-flex items-center gap-0.5 rounded-lg border border-border/80 bg-muted/50 p-0.5">
                  <NavLink
                    className={({ isActive }) =>
                      cn(
                        "rounded-md px-3 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                        isActive
                          ? "bg-card text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )
                    }
                    to="channels"
                  >
                    {t(lm.phoneAndChannelsChannelsTab)}
                  </NavLink>
                  <NavLink
                    className={({ isActive }) =>
                      cn(
                        "rounded-md px-3 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                        isActive
                          ? "bg-card text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )
                    }
                    to="phones"
                  >
                    {t(lm.phoneAndChannelsPhoneTab)}
                  </NavLink>
                </div>
              </div>
            ) : null}
            <Suspense
              fallback={
                <SettingsSectionLoading
                  computers={pathname.endsWith("/settings/computers")}
                />
              }
            >
              <Outlet />
            </Suspense>
          </ViewportTag>
        )}
      </div>
    </div>
  );
}

function EngineeringSettingsRouteBanner({
  className,
  onSwitch,
}: {
  readonly className?: string;
  readonly onSwitch: MouseEventHandler<HTMLButtonElement>;
}) {
  const t = useT();
  return (
    <div
      className={cn(
        "flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-app-surface-soft px-4 py-2 text-xs text-foreground",
        className,
      )}
      data-testid="everyday-settings-engineering-banner"
      role="status"
    >
      <div className="flex min-w-0 items-center gap-2 text-app-muted">
        <Icon className="shrink-0" icon={LayoutTwoColumnIcon} size={14} />
        <span className="truncate font-medium text-foreground">
          {t(lm.settingsEngineeringRouteNotice)}
        </span>
      </div>
      <Button
        data-testid="everyday-settings-banner-switch-btn"
        onClick={onSwitch}
        size="compact"
        tone="secondary"
        type="button"
      >
        {t(lm.settingsEngineeringCueAction)}
      </Button>
    </div>
  );
}

function SettingsSectionLoading({ computers }: { computers: boolean }) {
  const t = useT();
  const label = t(
    computers
      ? settingsMessages.loadingComputers
      : settingsMessages.loadingContent,
  );
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="mx-auto w-full max-w-(--app-settings-width) space-y-4"
      role="status"
    >
      <span className="sr-only">{label}...</span>
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
}

function SettingsLink({
  forceActive = false,
  highlighted = false,
  onKeyDown,
  onMouseEnter,
  count,
  icon,
  label,
  matchSubpaths,
  secondaryLabel,
  showBreadcrumb = false,
  statusDot,
  tail,
  to,
}: {
  forceActive?: boolean;
  highlighted?: boolean;
  onKeyDown: KeyboardEventHandler<HTMLElement>;
  onMouseEnter?: () => void;
  count?: number;
  icon: ReactNode;
  label: string;
  matchSubpaths?: boolean;
  secondaryLabel?: string;
  showBreadcrumb?: boolean;
  statusDot?: "danger" | "warning";
  tail?: ReactNode;
  to: string;
}) {
  const displayLabel =
    showBreadcrumb && secondaryLabel ? secondaryLabel : label;
  const linkClassName = (isActive: boolean) =>
    cn(
      "flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[13px] transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none md:text-sm",
      isActive || forceActive
        ? "bg-app-selected font-medium text-app-ink"
        : highlighted
          ? "bg-app-hover font-medium text-app-ink"
          : "text-app-muted hover:bg-app-hover hover:text-app-ink",
    );
  const content = (
    <>
      {icon}
      <span className="truncate">{displayLabel}</span>
      {statusDot ? (
        <span
          aria-hidden="true"
          className={cn(
            "ml-auto size-1.5 shrink-0 rounded-full",
            statusDot === "danger" ? "bg-telemetry-bad" : "bg-telemetry-warn",
          )}
          data-settings-status-dot={statusDot}
        />
      ) : null}
      {count !== undefined && count > 0 ? (
        <span
          aria-hidden="true"
          className="ml-auto hidden text-xs text-muted-foreground/75 tabular-nums md:inline"
        >
          {count}
        </span>
      ) : null}
      {tail}
    </>
  );

  if (forceActive) {
    return (
      <Link
        aria-current="page"
        className={linkClassName(true)}
        data-search-highlighted={highlighted ? "true" : undefined}
        onClick={(event) => {
          if (event.detail > 0) event.currentTarget.blur();
        }}
        onKeyDown={onKeyDown}
        onMouseEnter={onMouseEnter}
        to={to}
      >
        {content}
      </Link>
    );
  }

  return (
    <NavLink
      data-search-highlighted={highlighted ? "true" : undefined}
      end={!matchSubpaths}
      onKeyDown={onKeyDown}
      onMouseEnter={onMouseEnter}
      className={({ isActive }) => linkClassName(isActive)}
      // Like native macOS, a mouse click leaves no focus on the link, so a
      // later modifier key press cannot paint a focus ring on it; Tab still
      // focuses. Blurring after the click keeps the previous field's blur
      // (and its save) intact.
      onClick={(event) => {
        if (event.detail > 0) event.currentTarget.blur();
      }}
      to={to}
    >
      {content}
    </NavLink>
  );
}
