import { skipToken, useQuery } from "@tanstack/react-query";
import {
  Suspense,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { NavLink, Outlet, useLocation, useParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useCoreModules } from "@/features/core-modules";
import { summarizeComputerPermissions } from "@/features/local-computer/computer-can-do";
import {
  computerPermissionsQueryKey,
  computerPermissionsQueryOptions,
} from "@/features/local-computer/computer-permissions-api";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { settingsToolsMessages as tm } from "./settings-tools.messages";
import { SETTINGS_TOOLS_REGISTRY } from "./tools-registry";

type SubnavScrollFade = "none" | "left" | "right" | "both";

const SUBNAV_SCROLL_FADE_CLASS: Record<SubnavScrollFade, string> = {
  none: "",
  left: "max-lg:[mask-image:linear-gradient(to_right,transparent_0,black_24px,black_100%)]",
  right:
    "max-lg:[mask-image:linear-gradient(to_right,black_0,black_calc(100%-24px),transparent_100%)]",
  both: "max-lg:[mask-image:linear-gradient(to_right,transparent_0,black_24px,black_calc(100%-24px),transparent_100%)]",
};

function computeSubnavScrollFade(el: HTMLElement): SubnavScrollFade {
  const maxScrollLeft = el.scrollWidth - el.clientWidth;
  if (maxScrollLeft <= 1) return "none";
  const canLeft = el.scrollLeft > 1;
  const canRight = el.scrollLeft < maxScrollLeft - 1;
  if (canLeft && canRight) return "both";
  if (canLeft) return "left";
  if (canRight) return "right";
  return "none";
}

/**
 * Cherry Studio-inspired secondary submenu layout for Settings -> Extensions -> Tools.
 *
 * - Wide desktop (`>= lg`): vertical secondary sidebar beside the primary Settings nav.
 * - Narrow desktop / tablet (`md..lg`) & mobile (`< md`): single-row horizontal scrollable
 *   capsule strip with edge fade masks above the detail viewport.
 * - Owns the single `<main>` landmark and resets `scrollTop` whenever the active tool changes.
 */
export function SettingsToolsLayout() {
  const t = useT();
  const { pathname, hash } = useLocation();
  const tenantId = useParams().tenantId;
  const runtime = useOptionalTeamHubRuntime();
  const coreModules = useCoreModules();
  const activeComputer = useActiveComputer();
  const visibleTools = SETTINGS_TOOLS_REGISTRY.filter(
    (tool) =>
      !tool.requiredCoreModule ||
      coreModules.isEnabled(tool.requiredCoreModule),
  );
  const subnavRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<HTMLElement>(null);
  const linkRefs = useRef<Array<HTMLAnchorElement | null>>([]);
  const [scrollFade, setScrollFade] = useState<SubnavScrollFade>("none");

  const canQueryMacPermissions = Boolean(
    runtime &&
    tenantId &&
    activeComputer.computerId &&
    activeComputer.selectedComputer?.platform === "darwin" &&
    activeComputer.selectedComputer?.status === "online",
  );
  const macPermissions = useQuery({
    queryKey: computerPermissionsQueryKey(
      tenantId ?? "",
      activeComputer.computerId ?? "",
    ),
    queryFn:
      canQueryMacPermissions && runtime && tenantId && activeComputer.computerId
        ? async (context) => {
            const opts = computerPermissionsQueryOptions(
              runtime.client,
              tenantId,
              activeComputer.computerId ?? "",
              false,
            );
            return typeof opts.queryFn === "function"
              ? opts.queryFn(context)
              : null;
          }
        : skipToken,
    retry: false,
  });

  const computerPermissionSummary =
    activeComputer.selectedComputer?.platform === "darwin" &&
    macPermissions.data
      ? summarizeComputerPermissions(macPermissions.data)
      : undefined;
  const computerUseNeedsAttention = Boolean(
    computerPermissionSummary &&
    (computerPermissionSummary.attention > 0 ||
      computerPermissionSummary.relaunchRequired),
  );

  // Reset detail scroll position when switching between tool panels.
  useEffect(() => {
    if (hash) return;
    if (viewportRef.current) {
      viewportRef.current.scrollTop = 0;
    }
  }, [pathname, hash]);

  const syncScrollFade = useCallback(() => {
    const nav = subnavRef.current;
    if (!nav) return;
    const next = computeSubnavScrollFade(nav);
    setScrollFade((prev) => (prev === next ? prev : next));
  }, []);

  useEffect(() => {
    const nav = subnavRef.current;
    if (!nav) return;
    const activeLink = nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (activeLink && typeof activeLink.scrollIntoView === "function") {
      activeLink.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    if (typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(syncScrollFade);
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(syncScrollFade)
        : null;
    observer?.observe(nav);
    window.addEventListener("resize", syncScrollFade);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", syncScrollFade);
    };
  }, [pathname, syncScrollFade]);

  function handleSubnavKeyDown(
    event: KeyboardEvent<HTMLAnchorElement>,
    index: number,
  ) {
    const count = visibleTools.length;
    if (count === 0) return;
    let nextIndex: number | undefined;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (index + 1) % count;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = (index - 1 + count) % count;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = count - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    linkRefs.current[nextIndex]?.focus();
  }

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row"
      data-testid="settings-tools-layout"
    >
      <nav
        aria-label={t(tm.toolsSubnavLabel)}
        className={cn(
          "workspace-scrollbar flex shrink-0 flex-row flex-nowrap items-center gap-1 overflow-x-auto border-b border-border bg-app-sidebar px-3 py-2 scroll-px-6 [scrollbar-width:thin]",
          "lg:w-[200px] lg:flex-col lg:items-stretch lg:gap-0.5 lg:overflow-x-visible lg:overflow-y-auto lg:border-r lg:border-b-0 lg:px-2.5 lg:py-4 lg:scroll-px-0 xl:w-[212px]",
          SUBNAV_SCROLL_FADE_CLASS[scrollFade],
        )}
        data-scroll-fade={scrollFade}
        data-testid="settings-tools-subnav"
        onScroll={syncScrollFade}
        ref={subnavRef}
      >
        {visibleTools.map((tool, index) => {
          const needsAttention =
            tool.id === "computer-use" && computerUseNeedsAttention;
          return (
            <NavLink
              className={({ isActive }) =>
                cn(
                  "flex h-9 shrink-0 items-center gap-2.5 whitespace-nowrap rounded-lg px-2.5 text-[13px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none lg:w-full",
                  isActive
                    ? "bg-app-selected font-medium text-app-ink"
                    : "text-app-muted hover:bg-app-hover hover:text-app-ink",
                )
              }
              data-testid={`settings-tool-link-${tool.id}`}
              key={tool.id}
              onClick={(event) => {
                if (event.detail > 0) event.currentTarget.blur();
              }}
              onKeyDown={(event) => handleSubnavKeyDown(event, index)}
              ref={(node) => {
                linkRefs.current[index] = node;
              }}
              to={tool.id}
            >
              <Icon className="shrink-0" icon={tool.icon} size={15} />
              <span className="truncate">{t(tool.label)}</span>
              {needsAttention ? (
                <span
                  aria-hidden="true"
                  className="ml-auto size-1.5 shrink-0 rounded-full bg-telemetry-warn"
                  data-testid="tool-subnav-attention-dot"
                />
              ) : null}
            </NavLink>
          );
        })}
      </nav>

      <main
        className="workspace-content-viewport workspace-scrollbar relative min-h-0 min-w-0 flex-1 overflow-y-auto bg-app-canvas px-4 py-4 [scrollbar-gutter:stable] md:px-8 md:py-6"
        data-testid="settings-content-viewport"
        ref={viewportRef}
      >
        <Suspense fallback={<ToolPanelSkeleton />}>
          <Outlet />
        </Suspense>
      </main>
    </div>
  );
}

function ToolPanelSkeleton() {
  const t = useT();
  const label = t(tm.loadingToolPanel);
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="mx-auto w-full max-w-(--app-settings-width) space-y-4"
      role="status"
    >
      <span className="sr-only">{label}</span>
      <Skeleton className="h-7 w-44" />
      <Skeleton className="h-4 w-80" />
      <Skeleton className="h-44 w-full rounded-2xl" />
    </div>
  );
}
