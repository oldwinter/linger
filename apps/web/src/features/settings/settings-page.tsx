import {
  Activity01Icon,
  AiBrain01Icon,
  AiChipIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  BubbleChatIcon,
  EyeIcon,
  Idea01Icon,
  InformationCircleIcon,
  KeyboardIcon,
  LaptopIcon,
  Mic01Icon,
  Shield01Icon,
  SmartPhone01Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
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
import { useHasUnifiedSidebarToggle } from "@/features/rooms/primary-navigation/shell-navigation-bridge";
import { teamHubSessionQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { desktopMobileCompanion } from "./desktop-mobile-companion";
import {
  isLocalAiLabPath,
  setLocalAiLabEnabled,
  useLocalAiLabEnabled,
} from "./local-ai-lab-toggle";
import { pairedPhonesQueryOptions } from "./phone-queries";
import { settingsMessages } from "./settings.messages";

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
  "computers",
  "phones",
  "channels",
  "models",
  "voice",
  "services",
]);

/** Settings is a page in the Space shell: its own grouped sections beside the rail. */
export function SettingsLayout() {
  const { pathname } = useLocation();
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
  const labOptedIn = useLocalAiLabEnabled();
  const onLabRoute = isLocalAiLabPath(pathname);
  const showLocalAiLab = labOptedIn || onLabRoute;
  const navRef = useRef<HTMLElement>(null);
  const labGroupRef = useRef<HTMLDivElement>(null);
  const prevShowLocalAiLabRef = useRef(showLocalAiLab);
  const [navScrollFade, setNavScrollFade] = useState<NavScrollFade>("none");

  const syncNavScrollFade = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const next = computeNavScrollFade(nav);
    setNavScrollFade((prev) => (prev === next ? prev : next));
  }, []);

  useEffect(() => {
    const justExpandedLab = !prevShowLocalAiLabRef.current && showLocalAiLab;
    prevShowLocalAiLabRef.current = showLocalAiLab;

    const scrollTargetIntoView = () => {
      const activeLink = navRef.current?.querySelector<HTMLElement>(
        '[aria-current="page"]',
      );
      const labLinks = labGroupRef.current?.querySelectorAll<HTMLElement>("a");
      const lastLabLink = labLinks?.length
        ? labLinks[labLinks.length - 1]
        : null;
      const target =
        justExpandedLab && !labGroupRef.current?.contains(activeLink ?? null)
          ? (lastLabLink ?? labGroupRef.current ?? activeLink)
          : activeLink;
      if (target && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ block: "nearest", inline: "nearest" });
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
  }, [pathname, showLocalAiLab, syncNavScrollFade]);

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

  const session = useQuery({
    ...teamHubSessionQueryOptions(client),
    retry: false,
  });
  const phones = useQuery({
    ...pairedPhonesQueryOptions(client),
    enabled: session.data?.mobile_enabled === true,
    retry: false,
  });

  const phoneCount = phones.data?.items.length;

  return (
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
          <div className="contents md:flex md:flex-col md:gap-0.5">
            <div className="hidden px-2 pb-1 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75 md:block">
              {t(settingsMessages.groupAccountWorkspace)}
            </div>
            <SettingsLink
              icon={<Icon icon={UserIcon} size={14} />}
              label={t(settingsMessages.general)}
              to="general"
            />
            <SettingsLink
              icon={<Icon icon={Idea01Icon} size={14} />}
              label={t(settingsMessages.myRules)}
              to="my-rules"
            />
            <SettingsLink
              icon={<Icon icon={KeyboardIcon} size={14} />}
              label={t(settingsMessages.shortcuts)}
              to="shortcuts"
            />
          </div>

          <div className="contents md:flex md:flex-col md:gap-0.5">
            <div className="hidden px-2 pb-1 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75 md:block">
              {t(settingsMessages.groupDevices)}
            </div>
            <SettingsLink
              icon={<Icon icon={LaptopIcon} size={14} />}
              label={t(settingsMessages.computers)}
              to="computers"
            />
            <SettingsLink
              count={phoneCount}
              icon={<Icon icon={SmartPhone01Icon} size={14} />}
              label={t(settingsMessages.phones)}
              to="phones"
            />
            <SettingsLink
              icon={<Icon icon={BubbleChatIcon} size={14} />}
              label={t(settingsMessages.channels)}
              to="channels"
            />
            <SettingsLink
              icon={<Icon icon={Activity01Icon} size={14} />}
              label={t(settingsMessages.system)}
              to="system"
            />
          </div>

          <div className="contents md:flex md:flex-col md:gap-0.5">
            <div className="hidden px-2 pb-1 text-[11px] font-medium tracking-[0.02em] text-muted-foreground/75 md:block">
              {t(settingsMessages.groupAiAndVoice)}
            </div>
            <SettingsLink
              icon={<Icon icon={AiChipIcon} size={14} />}
              label={t(settingsMessages.models)}
              to="models"
            />
            <SettingsLink
              icon={<Icon icon={AiBrain01Icon} size={14} />}
              label={t(settingsMessages.systemModels)}
              to="system-models"
            />
            <SettingsLink
              icon={<Icon icon={Mic01Icon} size={14} />}
              label={t(settingsMessages.voice)}
              to="voice"
            />
          </div>

          <div className="ml-1 flex shrink-0 items-center border-l border-border/60 pl-1.5 md:mt-0 md:ml-0 md:block md:border-t md:border-l-0 md:pt-2 md:pl-0">
            <button
              aria-expanded={showLocalAiLab}
              aria-label={t(settingsMessages.localAiLabToggleLabel)}
              className="flex h-9 shrink-0 items-center justify-between gap-1.5 whitespace-nowrap rounded-md px-2 py-1.5 text-[11px] font-medium tracking-[0.02em] text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:w-full"
              data-local-ai-lab-toggle="true"
              onClick={() => setLocalAiLabEnabled(!labOptedIn)}
              title={t(settingsMessages.localAiLabHelper)}
              type="button"
            >
              <span className="inline-flex items-center gap-1.5">
                <Icon
                  icon={showLocalAiLab ? ArrowDown01Icon : ArrowRight01Icon}
                  size={12}
                />
                <span>{t(settingsMessages.localAiLab)}</span>
              </span>
              <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium tracking-normal text-muted-foreground">
                {t(settingsMessages.localAiLabExperimental)}
              </span>
            </button>
          </div>
          {showLocalAiLab ? (
            <div
              aria-label={t(settingsMessages.localAiLab)}
              className="flex shrink-0 items-center gap-1 md:flex-col md:items-stretch md:gap-0.5"
              ref={labGroupRef}
              role="group"
            >
              <p className="hidden px-2 pb-1 text-[11px] leading-snug text-muted-foreground/80 md:block">
                {t(settingsMessages.localAiLabHelper)}
              </p>
              <SettingsLink
                icon={<Icon icon={Shield01Icon} size={14} />}
                label={t(settingsMessages.privacyRouter)}
                to="privacy-router"
              />
              <SettingsLink
                icon={<Icon icon={EyeIcon} size={14} />}
                label={t(settingsMessages.ambientRecall)}
                to="ambient-recall"
              />
              <SettingsLink
                icon={<Icon icon={AiBrain01Icon} size={14} />}
                label={t(settingsMessages.modelArena)}
                to="model-arena"
              />
            </div>
          ) : null}

          <div className="ml-1 flex shrink-0 items-center border-l border-border/60 pl-1.5 md:mt-auto md:ml-0 md:flex md:flex-col md:items-stretch md:gap-0.5 md:border-t md:border-l-0 md:pt-2.5 md:pl-0">
            <SettingsLink
              icon={<Icon icon={InformationCircleIcon} size={14} />}
              label={t(settingsMessages.about)}
              to="about"
            />
          </div>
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
      <ViewportTag className="workspace-content-viewport workspace-scrollbar relative min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-4 [scrollbar-gutter:stable] md:px-8 md:py-6">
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
  to,
}: {
  count?: number;
  icon: ReactNode;
  label: string;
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
