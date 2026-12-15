import {
  Activity01Icon,
  AiBrain01Icon,
  AiChipIcon,
  BeakerIcon,
  BookOpen01Icon,
  BubbleChatIcon,
  Building03Icon,
  Clock01Icon,
  CloudIcon,
  DatabaseSync01Icon,
  Idea01Icon,
  InformationCircleIcon,
  KeyboardIcon,
  LaptopIcon,
  Mic01Icon,
  Shield01Icon,
  SmartPhone01Icon,
  SparklesIcon,
  UserGroupIcon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";
import { useQuery } from "@tanstack/react-query";
import {
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { NavLink, Outlet, useLocation, useParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useSecondaryNavigationWidth,
  useSecondarySidebarCollapsed,
} from "@/components/ui/use-sidebar-width";
import { useCoreModuleEnabled } from "@/features/core-modules";
import {
  canViewEnterpriseConsole,
  enterpriseStatusQueryOptions,
} from "@/features/enterprise/enterprise-discovery";
import { useWorkspaceMode } from "@/features/onboarding-lx/context";
import {
  SIMPLE_ESSENTIAL_SETTINGS_SEGMENTS,
  SimpleSettingsEssentialsNav,
  SimpleSettingsReturnBar,
} from "@/features/onboarding-lx/simple-settings-guard";
import { useHasUnifiedSidebarToggle } from "@/features/rooms/primary-navigation/shell-navigation-bridge";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { desktopMobileCompanion } from "./desktop-mobile-companion";
import { pairedPhonesQueryOptions } from "./phone-queries";
import { settingsMessages } from "./settings.messages";
import { tenantLocalHealthSummaryQueryOptions } from "@/features/local-models/health-checkup/checkup-queries";
import { getAmbientStatusDotTone } from "@/features/local-models/health-checkup/checkup-rules";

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
  "voice",
  "services",
  "recovery",
  "modules",
  "labs",
]);

/** Settings is a page in the Space shell: its own grouped sections beside the rail. */
export function SettingsLayout() {
  const { hash, pathname } = useLocation();
  const tenantId = useParams().tenantId;
  const { client } = useTeamHubRuntime();
  const t = useT();
  const sectionSegment = pathname.match(/\/settings\/([^/]+)/u)?.[1];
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
  }, [pathname, hash]);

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

    scrollTargetIntoView();
    if (typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(() => {
      scrollTargetIntoView();
      syncNavScrollFade();
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [pathname, syncNavScrollFade]);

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
        event.isComposing ||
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

  const mode = useWorkspaceMode();
  const isSimpleMode = Boolean(mode?.simple);
  const onNonEssentialSegment =
    sectionSegment !== undefined &&
    !SIMPLE_ESSENTIAL_SETTINGS_SEGMENTS.has(sectionSegment);
  const [expertSettingsPreference, setExpertSettingsPreference] = useState<
    boolean | null
  >(null);
  const expertSettingsExpanded =
    expertSettingsPreference ?? onNonEssentialSegment;
  const showCompactSimpleNav = isSimpleMode && !expertSettingsExpanded;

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

  interface SettingsNavItem {
    readonly count?: number;
    readonly icon: ReactNode;
    readonly label: string;
    readonly statusDot?: "danger" | "warning";
    readonly to: string;
  }

  const accountWorkspaceItems: readonly SettingsNavItem[] = [
    {
      icon: <Icon icon={UserIcon} size={14} />,
      label: t(settingsMessages.general),
      to: "general",
    },
    {
      icon: <Icon icon={Idea01Icon} size={14} />,
      label: t(settingsMessages.myRules),
      to: "my-rules",
    },
    {
      icon: <Icon icon={SparklesIcon} size={14} />,
      label: t(settingsMessages.skills),
      to: "skills",
    },
    {
      icon: <Icon icon={KeyboardIcon} size={14} />,
      label: t(settingsMessages.shortcuts),
      to: "shortcuts",
    },
    {
      icon: <Icon icon={DatabaseSync01Icon} size={14} />,
      label: t(settingsMessages.dataMigration),
      to: "data",
    },
    {
      icon: <Icon icon={Clock01Icon} size={14} />,
      label: t(settingsMessages.recovery),
      to: "recovery",
    },
    {
      icon: <Icon icon={Layers01Icon} size={14} />,
      label: t(settingsMessages.modules),
      to: "modules",
    },
    {
      icon: <Icon icon={CloudIcon} size={14} />,
      label: t(settingsMessages.companion),
      to: "companion",
    },
    {
      icon: <Icon icon={UserGroupIcon} size={14} />,
      label: t(settingsMessages.trustNetwork),
      to: "trust-network",
    },
    {
      icon: <Icon icon={Building03Icon} size={14} />,
      label: t(settingsMessages.teamBots),
      to: "team-bots",
    },
  ];

  const devicesItems: readonly SettingsNavItem[] = [
    {
      icon: <Icon icon={LaptopIcon} size={14} />,
      label: t(settingsMessages.computers),
      to: "computers",
    },
    {
      count: phoneCount,
      icon: <Icon icon={SmartPhone01Icon} size={14} />,
      label: t(settingsMessages.phones),
      to: "phones",
    },
    {
      icon: <Icon icon={BubbleChatIcon} size={14} />,
      label: t(settingsMessages.channels),
      to: "channels",
    },
    {
      icon: <Icon icon={Activity01Icon} size={14} />,
      label: t(settingsMessages.system),
      to: "system",
    },
  ];

  const aiAndVoiceItems: readonly SettingsNavItem[] = [
    {
      icon: <Icon icon={AiChipIcon} size={14} />,
      label: t(settingsMessages.models),
      statusDot: modelsStatusDot,
      to: "models",
    },
    {
      icon: <Icon icon={AiBrain01Icon} size={14} />,
      label: t(settingsMessages.systemModels),
      to: "system-models",
    },
    {
      icon: <Icon icon={Mic01Icon} size={14} />,
      label: t(settingsMessages.voice),
      to: "voice",
    },
    {
      icon: <Icon icon={Shield01Icon} size={14} />,
      label: t(settingsMessages.privacyRouter),
      to: "privacy-router",
    },
    {
      icon: <Icon icon={BookOpen01Icon} size={14} />,
      label: t(settingsMessages.knowledgeVaults),
      to: "knowledge-vaults",
    },
  ];

  const enterpriseItems: readonly SettingsNavItem[] = showEnterpriseNav
    ? [
        {
          icon: <Icon icon={Building03Icon} size={14} />,
          label: t(settingsMessages.enterprise),
          to: "enterprise",
        },
      ]
    : [];

  const footerItems: readonly SettingsNavItem[] = [
    {
      icon: <Icon icon={BeakerIcon} size={14} />,
      label: t(settingsMessages.labs),
      to: "labs",
    },
    {
      icon: <Icon icon={InformationCircleIcon} size={14} />,
      label: t(settingsMessages.about),
      to: "about",
    },
  ];

  const filterSimpleDuplicates = (items: readonly SettingsNavItem[]) =>
    isSimpleMode
      ? items.filter((item) => !SIMPLE_ESSENTIAL_SETTINGS_SEGMENTS.has(item.to))
      : items;

  const visibleAccountWorkspaceItems = filterSimpleDuplicates(
    accountWorkspaceItems,
  );
  const visibleDevicesItems = filterSimpleDuplicates(devicesItems);
  const visibleAiAndVoiceItems = filterSimpleDuplicates(aiAndVoiceItems);
  const visibleFooterItems = filterSimpleDuplicates(footerItems);
  const activeNonEssentialItem = onNonEssentialSegment
    ? [
        ...visibleAccountWorkspaceItems,
        ...visibleDevicesItems,
        ...visibleAiAndVoiceItems,
        ...enterpriseItems,
        ...visibleFooterItems,
      ].find((item) => item.to === sectionSegment)
    : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SimpleSettingsReturnBar tenantId={tenantId} />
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
          <div className="flex shrink-0 items-center border-r border-border pr-2 md:border-r-0 md:px-2 md:pt-0.5 md:pb-3.5">
            <p className="whitespace-nowrap text-sm font-medium text-foreground md:text-lg">
              {t(settingsMessages.title)}
            </p>
          </div>
          <nav
            aria-label={t(settingsMessages.sections)}
            className={cn(
              "workspace-scrollbar flex min-h-0 min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto scroll-px-6 pb-1 [scrollbar-width:thin] md:flex-col md:items-stretch md:gap-3.5 md:overflow-x-visible md:overflow-y-auto md:scroll-px-0 md:scroll-pb-6 md:pb-4",
              NAV_SCROLL_FADE_CLASS[navScrollFade],
            )}
            data-scroll-fade={navScrollFade}
            onScroll={syncNavScrollFade}
            ref={navRef}
          >
            {showCompactSimpleNav ? (
              <>
                <SimpleSettingsEssentialsNav
                  expanded={false}
                  onToggleExpanded={() => setExpertSettingsPreference(true)}
                  phoneCount={phoneCount}
                />
                {activeNonEssentialItem ? (
                  <div
                    className="contents md:flex md:flex-col md:gap-0.5"
                    data-testid="simple-settings-active-expert-item"
                  >
                    <SettingsLink
                      count={activeNonEssentialItem.count}
                      icon={activeNonEssentialItem.icon}
                      label={activeNonEssentialItem.label}
                      statusDot={activeNonEssentialItem.statusDot}
                      to={activeNonEssentialItem.to}
                    />
                  </div>
                ) : null}
              </>
            ) : (
              <>
                {isSimpleMode ? (
                  <SimpleSettingsEssentialsNav
                    expanded
                    onToggleExpanded={() => setExpertSettingsPreference(false)}
                    phoneCount={phoneCount}
                  />
                ) : null}
                {visibleAccountWorkspaceItems.length > 0 ? (
                  <div className="contents md:flex md:flex-col md:gap-0.5">
                    <div className="hidden px-2 pb-1 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75 md:block">
                      {t(settingsMessages.groupAccountWorkspace)}
                    </div>
                    {visibleAccountWorkspaceItems.map((item) => (
                      <SettingsLink
                        count={item.count}
                        icon={item.icon}
                        key={item.to}
                        label={item.label}
                        statusDot={item.statusDot}
                        to={item.to}
                      />
                    ))}
                  </div>
                ) : null}

                {visibleDevicesItems.length > 0 ? (
                  <div className="contents md:flex md:flex-col md:gap-0.5">
                    <div className="hidden px-2 pb-1 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75 md:block">
                      {t(settingsMessages.groupDevices)}
                    </div>
                    {visibleDevicesItems.map((item) => (
                      <SettingsLink
                        count={item.count}
                        icon={item.icon}
                        key={item.to}
                        label={item.label}
                        statusDot={item.statusDot}
                        to={item.to}
                      />
                    ))}
                  </div>
                ) : null}

                {visibleAiAndVoiceItems.length > 0 ? (
                  <div className="contents md:flex md:flex-col md:gap-0.5">
                    <div className="hidden px-2 pb-1 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75 md:block">
                      {t(settingsMessages.groupAiAndVoice)}
                    </div>
                    {visibleAiAndVoiceItems.map((item) => (
                      <SettingsLink
                        count={item.count}
                        icon={item.icon}
                        key={item.to}
                        label={item.label}
                        statusDot={item.statusDot}
                        to={item.to}
                      />
                    ))}
                  </div>
                ) : null}

                {enterpriseItems.length > 0 ? (
                  <div
                    className="contents md:flex md:flex-col md:gap-0.5"
                    data-settings-enterprise-group="true"
                  >
                    <div className="hidden px-2 pb-1 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75 md:block">
                      {t(settingsMessages.groupEnterprise)}
                    </div>
                    {enterpriseItems.map((item) => (
                      <SettingsLink
                        count={item.count}
                        icon={item.icon}
                        key={item.to}
                        label={item.label}
                        statusDot={item.statusDot}
                        to={item.to}
                      />
                    ))}
                  </div>
                ) : null}

                {visibleFooterItems.length > 0 ? (
                  <div className="ml-1 flex shrink-0 items-center border-l border-border/60 pl-1.5 md:mt-auto md:ml-0 md:flex md:flex-col md:items-stretch md:gap-0.5 md:border-t md:border-l-0 md:pt-2.5 md:pl-0">
                    {visibleFooterItems.map((item) => (
                      <SettingsLink
                        count={item.count}
                        icon={item.icon}
                        key={item.to}
                        label={item.label}
                        statusDot={item.statusDot}
                        to={item.to}
                      />
                    ))}
                  </div>
                ) : null}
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
        {/* Positioned so absolute descendants (screen-reader text) clip here instead of
          stretching the window and letting the whole app scroll. */}
        <ViewportTag
          className="workspace-content-viewport workspace-scrollbar relative min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-4 [scrollbar-gutter:stable] md:px-8 md:py-6"
          data-testid="settings-content-viewport"
          ref={setViewportEl}
        >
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
      </div>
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
  count,
  icon,
  label,
  statusDot,
  to,
}: {
  count?: number;
  icon: ReactNode;
  label: string;
  statusDot?: "danger" | "warning";
  to: string;
}) {
  return (
    <NavLink
      className={({ isActive }) =>
        `flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1.5 text-[13px] transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none md:gap-2 md:px-2 md:text-sm ${
          isActive
            ? "bg-app-hover font-medium text-app-ink"
            : "text-app-muted hover:bg-app-hover hover:text-app-ink"
        }`
      }
      // Like native macOS, a mouse click leaves no focus on the link, so a
      // later modifier key press cannot paint a focus ring on it; Tab still
      // focuses. Blurring after the click keeps the previous field's blur
      // (and its save) intact.
      onClick={(event) => {
        if (event.detail > 0) event.currentTarget.blur();
      }}
      to={to}
    >
      {icon}
      <span className="truncate">{label}</span>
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
    </NavLink>
  );
}
