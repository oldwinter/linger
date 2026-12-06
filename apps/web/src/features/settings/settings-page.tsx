import {
  Activity01Icon,
  AiBrain01Icon,
  AiChipIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Award01Icon,
  EyeIcon,
  Idea01Icon,
  KeyboardIcon,
  LanguageSkillIcon,
  LaptopIcon,
  Mic01Icon,
  Shield01Icon,
  SmartPhone01Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import {
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { NavLink, Outlet, useLocation } from "react-router";

import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  isLocalAiLabPath,
  setLocalAiLabEnabled,
  useLocalAiLabEnabled,
} from "./local-ai-lab-toggle";
import { SaveDiagnosticsButton } from "./save-diagnostics-button";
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

/** Settings is a page in the Space shell: its own sections beside the rail. */
export function SettingsLayout() {
  const { pathname } = useLocation();
  const t = useT();
  const labOptedIn = useLocalAiLabEnabled();
  const onLabRoute = isLocalAiLabPath(pathname);
  const showLocalAiLab = labOptedIn || onLabRoute;
  const navRef = useRef<HTMLElement>(null);
  const [navScrollFade, setNavScrollFade] = useState<NavScrollFade>("none");

  const syncNavScrollFade = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const next = computeNavScrollFade(nav);
    setNavScrollFade((prev) => (prev === next ? prev : next));
  }, []);

  useEffect(() => {
    const activeLink = navRef.current?.querySelector<HTMLElement>(
      '[aria-current="page"]',
    );
    if (activeLink && typeof activeLink.scrollIntoView === "function") {
      activeLink.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    if (typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(syncNavScrollFade);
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

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      <aside
        aria-label={t(settingsMessages.navigation)}
        className="flex shrink-0 flex-row items-center gap-2 border-b border-border px-3 py-2 md:w-[228px] md:flex-col md:items-stretch md:gap-0 md:border-r md:border-b-0 md:py-4"
      >
        <div className="flex shrink-0 items-center border-r border-border pr-2 md:border-r-0 md:pt-0.5 md:pr-0 md:pb-3.5">
          <p className="whitespace-nowrap text-sm font-medium text-foreground md:text-lg">
            {t(settingsMessages.title)}
          </p>
        </div>
        <nav
          aria-label={t(settingsMessages.sections)}
          className={cn(
            "workspace-scrollbar flex min-h-0 min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto scroll-px-6 pb-1 [scrollbar-width:thin] md:flex-col md:items-stretch md:gap-0.5 md:overflow-x-visible md:overflow-y-auto md:scroll-px-0 md:pb-0",
            NAV_SCROLL_FADE_CLASS[navScrollFade],
          )}
          data-scroll-fade={navScrollFade}
          onScroll={syncNavScrollFade}
          ref={navRef}
        >
          <SettingsLink
            icon={<Icon icon={UserIcon} size={14} />}
            label={t(settingsMessages.account)}
            to="account"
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
          <SettingsLink
            icon={<Icon icon={LaptopIcon} size={14} />}
            label={t(settingsMessages.computers)}
            to="computers"
          />
          <SettingsLink
            icon={<Icon icon={AiChipIcon} size={14} />}
            label={t(settingsMessages.models)}
            to="models"
          />
          <SettingsLink
            icon={<Icon icon={SmartPhone01Icon} size={14} />}
            label={t(settingsMessages.phones)}
            to="phones"
          />
          <SettingsLink
            icon={<Icon icon={Mic01Icon} size={14} />}
            label={t(settingsMessages.voice)}
            to="voice"
          />
          <SettingsLink
            icon={<Icon icon={Activity01Icon} size={14} />}
            label={t(settingsMessages.system)}
            to="system"
          />
          <SettingsLink
            icon={<Icon icon={LanguageSkillIcon} size={14} />}
            label={t(settingsMessages.language)}
            to="language"
          />
          <div className="ml-1 flex shrink-0 items-center border-l border-border/60 pl-1.5 md:mt-2 md:ml-0 md:block md:border-t md:border-l-0 md:pt-2 md:pl-0">
            <button
              aria-expanded={showLocalAiLab}
              aria-label={t(settingsMessages.localAiLabToggleLabel)}
              className="flex h-9 shrink-0 items-center justify-between gap-1.5 whitespace-nowrap rounded-md px-2 py-1.5 text-[11px] font-medium tracking-wide text-app-muted uppercase transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:w-full"
              data-local-ai-lab-toggle="true"
              onClick={() => setLocalAiLabEnabled(!labOptedIn)}
              type="button"
            >
              <span className="inline-flex items-center gap-1.5">
                <Icon
                  icon={showLocalAiLab ? ArrowDown01Icon : ArrowRight01Icon}
                  size={12}
                />
                <span>{t(settingsMessages.localAiLab)}</span>
              </span>
              <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium tracking-normal text-muted-foreground normal-case">
                {t(settingsMessages.localAiLabExperimental)}
              </span>
            </button>
          </div>
          {showLocalAiLab ? (
            <div
              aria-label={t(settingsMessages.localAiLab)}
              className="flex shrink-0 items-center gap-1 md:flex-col md:items-stretch md:gap-0.5"
              role="group"
            >
              <SettingsLink
                icon={<Icon icon={Award01Icon} size={14} />}
                label={t(settingsMessages.localArena)}
                to="local-arena"
              />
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
        </nav>
        <SaveDiagnosticsButton className="shrink-0 md:mt-3" />
      </aside>
      <main className="workspace-content-viewport workspace-scrollbar flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-4 py-4 [scrollbar-gutter:stable] md:px-8 md:py-6">
        <Suspense
          fallback={
            <SettingsSectionLoading
              computers={pathname.endsWith("/settings/computers")}
            />
          }
        >
          <Outlet />
        </Suspense>
      </main>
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
  icon,
  label,
  to,
}: {
  icon: ReactNode;
  label: string;
  to: string;
}) {
  return (
    <NavLink
      className={({ isActive }) =>
        `flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 py-1.5 text-[13px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none md:gap-2 md:px-2 md:text-sm ${
          isActive
            ? "bg-app-hover text-app-ink"
            : "text-app-muted hover:bg-app-hover hover:text-app-ink"
        }`
      }
      to={to}
    >
      {icon}
      {label}
    </NavLink>
  );
}
