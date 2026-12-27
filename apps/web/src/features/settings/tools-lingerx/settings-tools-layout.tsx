import {
  Suspense,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  Navigate,
  NavLink,
  Outlet,
  useLocation,
  useParams,
} from "react-router";

import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useCoreModules } from "@/features/core-modules";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { settingsToolsMessages as tm } from "./settings-tools.messages";
import {
  DEFAULT_SETTINGS_TOOL_ID,
  SETTINGS_TOOLS_REGISTRY,
} from "./tools-registry";

type SubnavScrollFade = "none" | "left" | "right" | "both";

const SUBNAV_SCROLL_FADE_CLASS: Record<SubnavScrollFade, string> = {
  none: "",
  left: "[mask-image:linear-gradient(to_right,transparent_0,black_24px,black_100%)]",
  right:
    "[mask-image:linear-gradient(to_right,black_0,black_calc(100%-24px),transparent_100%)]",
  both: "[mask-image:linear-gradient(to_right,transparent_0,black_24px,black_calc(100%-24px),transparent_100%)]",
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
 * Single-column viewport for Settings -> Extensions -> Tools topped by a
 * compact 1-row horizontal tab strip for the 4 unique extension tool panels.
 * Owns the single `<main>` landmark and resets `scrollTop` on tab switch.
 */
export function SettingsToolsLayout() {
  const t = useT();
  const { pathname, search, hash } = useLocation();
  const { tenantId, toolId } = useParams();
  const coreModules = useCoreModules();
  const visibleTools = SETTINGS_TOOLS_REGISTRY.filter(
    (tool) =>
      !tool.requiredCoreModule ||
      coreModules.isEnabled(tool.requiredCoreModule),
  );
  const subnavRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<HTMLElement>(null);
  const linkRefs = useRef<Array<HTMLAnchorElement | null>>([]);
  const [scrollFade, setScrollFade] = useState<SubnavScrollFade>("none");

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

  if (!toolId) {
    const encodedTenant = tenantId ? encodeURIComponent(tenantId) : "";
    const target = encodedTenant
      ? `/t/${encodedTenant}/settings/tools/${DEFAULT_SETTINGS_TOOL_ID}`
      : DEFAULT_SETTINGS_TOOL_ID;
    return <Navigate replace to={{ pathname: target, search, hash }} />;
  }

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
    <main
      className="workspace-content-viewport workspace-scrollbar relative min-h-0 min-w-0 flex-1 overflow-y-auto bg-app-canvas px-4 py-4 [scrollbar-gutter:stable] md:px-8 md:py-6"
      data-testid="settings-content-viewport"
      ref={viewportRef}
    >
      <div
        className="mx-auto mb-5 flex w-full max-w-(--app-settings-width) items-center"
        data-testid="settings-tools-layout"
      >
        <nav
          aria-label={t(tm.toolsSubnavLabel)}
          className={cn(
            "workspace-scrollbar inline-flex max-w-full flex-row flex-nowrap items-center gap-0.5 overflow-x-auto rounded-lg border border-border/80 bg-muted/50 p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
            SUBNAV_SCROLL_FADE_CLASS[scrollFade],
          )}
          data-scroll-fade={scrollFade}
          data-testid="settings-tools-subnav"
          onScroll={syncScrollFade}
          ref={subnavRef}
        >
          {visibleTools.map((tool, index) => (
            <NavLink
              className={({ isActive }) =>
                cn(
                  "inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                  isActive
                    ? "bg-card text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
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
              <Icon className="shrink-0" icon={tool.icon} size={14} />
              <span>{t(tool.label)}</span>
            </NavLink>
          ))}
        </nav>
      </div>

      <Suspense fallback={<ToolPanelSkeleton />}>
        <Outlet />
      </Suspense>
    </main>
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
