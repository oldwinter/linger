import {
  ArrowRight01Icon,
  BookOpen01Icon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  FileDownloadIcon,
  LayoutTwoColumnIcon,
  Logout01Icon,
  Moon02Icon,
  MoonEclipseIcon,
  Orbit01Icon,
  RefreshIcon,
  Settings01Icon,
  SmartPhone01Icon,
  SparklesIcon,
  Sun02Icon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  countGatewayModeBusyItems,
  desktopDiagnostics,
  desktopGatewayMode,
  desktopPlatform,
  useDesktopLocalWorkspaceState,
} from "@/app/desktop-shell";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { showToast } from "@/components/ui/toast-store";
import { useLiveAtmosphere } from "@/app/live-atmosphere";
import { liveAtmosphereMessages } from "@/app/live-atmosphere.messages";
import { useTheme, type ThemePreference } from "@/app/theme";
import { themeMessages } from "@/app/theme.messages";
import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import {
  type DesktopUpdate,
  normalizeVersion,
  useDesktopUpdate,
} from "@/features/auth/desktop-update";
import {
  getLogoutConfirmationSnapshot,
  subscribeLogoutConfirmation,
} from "@/features/auth/use-logout";
import { useCoreModuleEnabled } from "@/features/core-modules";
import { openDesktopUpdatePanel } from "@/features/desktop-update/desktop-update-panel-trigger";
import {
  hasUnseenEvolutionPulse,
  subscribeEvolutionAtlasChange,
} from "@/features/evolution-atlas/evolution-atlas-storage";
import { useOptionalOnboardingLx } from "@/features/onboarding-lx/bridge";
import { onboardingLxEntryMessages } from "@/features/onboarding-lx/onboarding-lx-entry.messages";
import { interfaceLayoutMessages } from "@/features/rooms/interface-mode/interface-layout.messages";
import { modeMessages } from "@/features/rooms/interface-mode/mode.messages";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { isMacLikePlatform } from "@/features/search/search-shortcut";
import type { TeamHubCurrentIdentity } from "@/features/teamhub/teamhub-types";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { accountMenuMessages } from "./account-menu.messages";
import { authMessages } from "./auth.messages";

const ACCOUNT_THEME_OPTIONS = [
  {
    value: "system",
    label: themeMessages.system,
    icon: ComputerIcon,
  },
  {
    value: "light",
    label: themeMessages.light,
    icon: Sun02Icon,
  },
  {
    value: "dark",
    label: themeMessages.dark,
    icon: Moon02Icon,
  },
  {
    value: "black",
    label: themeMessages.black,
    icon: MoonEclipseIcon,
  },
] as const satisfies ReadonlyArray<{
  readonly value: ThemePreference;
  readonly label: (typeof themeMessages)[keyof typeof themeMessages];
  readonly icon: typeof ComputerIcon;
}>;

interface UpdatePresentation {
  // Compact single status line inside the Updates row when active.
  readonly status?: string;
  // Target version shown on the right only while an update is available/in flight.
  readonly version?: string;
  readonly tone?: "danger";
  // Full error text for the tooltip when truncated.
  readonly detail?: string;
  // Action executed when clicking the Updates row (fallback when update sheet is unmounted).
  readonly action?: "install" | "check";
  // An update waits for the person: avatar and Updates row carry an amber dot.
  readonly attention: boolean;
}

function formatVersionTag(version: string): string {
  const normalized = normalizeVersion(version);
  return normalized ? `v${normalized}` : "";
}

// What the account popover shows for the desktop app's updater state.
function updatePresentation(
  state: DesktopUpdate["state"],
  hasBridge: boolean,
  t: Translate,
): UpdatePresentation {
  const m = accountMenuMessages;
  switch (state?.kind) {
    case "checking":
      return { status: t(m.checking), attention: false };
    case "downloading":
      return {
        status: t(m.downloading),
        version: formatVersionTag(state.version),
        attention: false,
      };
    case "ready":
      return {
        status: t(m.ready),
        version: formatVersionTag(state.version),
        action: "install",
        attention: true,
      };
    case "waiting":
      return {
        status: t(m.waiting),
        version: formatVersionTag(state.version),
        attention: false,
      };
    case "installing":
      return {
        status: t(m.installing),
        version: formatVersionTag(state.version),
        attention: false,
      };
    case "available":
      return {
        status: t(m.available),
        version: formatVersionTag(state.version),
        action: "install",
        attention: true,
      };
    case "failed":
      return {
        status:
          state.phase === "check"
            ? t(m.checkFailed, { error: state.error })
            : t(m.failed, { error: state.error }),
        tone: "danger",
        detail: state.error,
        action: "check",
        attention: false,
      };
    default:
      return {
        action: hasBridge ? "check" : undefined,
        attention: false,
      };
  }
}

export function settingsShortcutLabel(): string {
  const platform = desktopPlatform();
  return platform === "darwin" ||
    (platform === undefined && isMacLikePlatform())
    ? "⌘,"
    : "Ctrl ,";
}

export function AccountMenu({
  expanded = false,
  hideUpdateDot = false,
  identity,
  tenantId,
  isPending,
  onLogout,
  onNavigate,
  onOpenChange,
  onOpenEvolutionAtlas,
  onOpenWrapped,
  onOpenSettings,
  open,
  settingsOpen = false,
}: {
  /** Shows the display name beside the avatar when the primary rail is expanded. */
  expanded?: boolean;
  hideUpdateDot?: boolean;
  identity: TeamHubCurrentIdentity;
  tenantId: string;
  isPending: boolean;
  onLogout: () => void;
  onNavigate: () => void;
  onOpenChange?: (open: boolean) => void;
  onOpenEvolutionAtlas?: () => void;
  onOpenWrapped?: () => void;
  onOpenSettings: () => void;
  open?: boolean;
  settingsOpen?: boolean;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const m = accountMenuMessages;
  const { preference, setPreference } = useTheme();
  const atmosphere = useLiveAtmosphere();
  const interfaceMode = useInterfaceMode();
  const onboarding = useOptionalOnboardingLx();
  const companionMeshEnabled = useCoreModuleEnabled("companion-mesh");
  const workspaceState = useDesktopLocalWorkspaceState();
  const isLocalWorkspace = workspaceState !== "remote";
  const currentActor = Array.isArray(identity.actors)
    ? identity.actors.find((actor) => actor?.tenant_id === tenantId)
    : undefined;
  const accountEmail = identity.account?.email ?? "";
  const name =
    currentActor?.display_name?.trim() ||
    (isLocalWorkspace ? t(m.localWorkspace) : accountEmail);
  const identifier = isLocalWorkspace ? t(m.localWorkspace) : accountEmail;
  const desktop = useDesktopUpdate();
  const unseenEvolutionPulse = useSyncExternalStore(
    subscribeEvolutionAtlasChange,
    () => hasUnseenEvolutionPulse({ desktopVersion: desktop?.version }),
    () => false,
  );
  const [diagnostics] = useState(desktopDiagnostics);
  const [gatewayMode] = useState(desktopGatewayMode);
  const [gatewayBusyCount, setGatewayBusyCount] = useState<number | null>(null);
  const [enteringGatewayMode, setEnteringGatewayMode] = useState(false);
  const [savingDiagnostics, setSavingDiagnostics] = useState(false);
  const [diagnosticsFailed, setDiagnosticsFailed] = useState(false);
  const [menuCheckFeedback, setMenuCheckFeedback] = useState<
    | { readonly kind: "checking" }
    | { readonly kind: "settling" }
    | { readonly kind: "up-to-date"; readonly checkedAt: string }
    | null
  >(null);
  const closeMenuRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (
      !menuCheckFeedback ||
      (menuCheckFeedback.kind !== "checking" &&
        menuCheckFeedback.kind !== "settling")
    ) {
      return;
    }
    const next = desktop?.state;
    if (
      next &&
      (next.kind === "available" ||
        next.kind === "downloading" ||
        next.kind === "ready" ||
        next.kind === "waiting")
    ) {
      setMenuCheckFeedback(null);
      const closeMenu = closeMenuRef.current;
      closeMenuRef.current = null;
      closeMenu?.();
      openDesktopUpdatePanel({ mode: "sheet" });
      return;
    }
    if (next?.kind === "failed") {
      closeMenuRef.current = null;
      setMenuCheckFeedback(null);
      return;
    }
    if (menuCheckFeedback.kind === "settling" && next?.kind !== "checking") {
      closeMenuRef.current = null;
      setMenuCheckFeedback({
        kind: "up-to-date",
        checkedAt: new Date().toISOString(),
      });
    }
  }, [desktop?.state, menuCheckFeedback]);

  const update = updatePresentation(
    desktop?.state,
    desktop?.hasBridge ?? false,
    t,
  );

  const openGeneral = () => {
    onNavigate();
    onOpenSettings();
  };

  const items: ActionMenuItem[] = [
    {
      label: t(m.settings),
      icon: <Icon icon={Settings01Icon} size={14} />,
      trailing: (
        <kbd
          aria-hidden="true"
          className="font-mono text-[11px] font-normal text-muted-foreground/70"
        >
          {settingsShortcutLabel()}
        </kbd>
      ),
      onSelect: openGeneral,
    },
  ];

  const enterGatewayMode = async (force = false): Promise<void> => {
    if (!gatewayMode || enteringGatewayMode) return;
    setEnteringGatewayMode(true);
    try {
      if (!force) {
        const busy = await gatewayMode.checkBusy();
        if (busy.busy) {
          setGatewayBusyCount(countGatewayModeBusyItems(busy));
          return;
        }
      }
      const res = await gatewayMode.enter(force ? { force: true } : undefined);
      if (!res.ok) {
        if (res.code === "BUSY_TASKS") {
          setGatewayBusyCount(countGatewayModeBusyItems(res.busyDetails));
          return;
        }
        showToast({
          message: res.message || t(modeMessages.gatewayEnterFailed),
          tone: "danger",
        });
        return;
      }
      setGatewayBusyCount(null);
    } catch {
      showToast({
        message: t(modeMessages.gatewayEnterFailed),
        tone: "danger",
      });
    } finally {
      setEnteringGatewayMode(false);
    }
  };

  if (interfaceMode) {
    const targetMode = interfaceMode.simple ? "expert" : "simple";
    items.push({
      id: "account-interface-mode-switch",
      label: t(
        interfaceMode.simple
          ? interfaceLayoutMessages.switchToEngineering
          : interfaceLayoutMessages.switchToEveryday,
      ),
      icon: <Icon icon={LayoutTwoColumnIcon} size={14} />,
      onSelect: () => {
        onNavigate();
        interfaceMode.choose(targetMode);
      },
    });
    if (gatewayMode) {
      items.push({
        id: "account-interface-mode:gateway",
        label: t(interfaceLayoutMessages.gatewayMode),
        icon: <Icon icon={ComputerIcon} size={14} />,
        voiceRisk: "confirm",
        onSelect: () => {
          onNavigate();
          void enterGatewayMode(false);
        },
      });
    }
  }

  if (onboarding) {
    if (
      onboarding.state &&
      !onboarding.state.checklistDismissed &&
      typeof onboarding.completedCount === "number" &&
      typeof onboarding.totalCount === "number" &&
      onboarding.completedCount < onboarding.totalCount
    ) {
      items.push({
        id: "account-onboarding-checklist",
        label: t(interfaceLayoutMessages.onboardingChecklistMenu, {
          done: onboarding.completedCount,
          total: onboarding.totalCount,
        }),
        icon: <Icon icon={SparklesIcon} size={14} />,
        onSelect: () => {
          onNavigate();
          onboarding.setChecklistOpen(true);
        },
      });
    }
    if (companionMeshEnabled) {
      items.push({
        id: "account-pair-phone",
        label: t(onboardingLxEntryMessages.pairPhoneLabel),
        icon: <Icon icon={SmartPhone01Icon} size={14} />,
        onSelect: () => {
          onNavigate();
          onboarding.openPhonePairing();
        },
      });
    }
    items.push({
      id: "account-onboarding-guide",
      label: t(onboardingLxEntryMessages.guideLabel),
      icon: <Icon icon={BookOpen01Icon} size={14} />,
      onSelect: () => {
        onNavigate();
        onboarding.openGuide({ mode: "revisit" });
      },
    });
  }

  if (onOpenEvolutionAtlas) {
    items.push({
      label: t(m.evolutionAtlas),
      icon: <Icon icon={Orbit01Icon} size={14} />,
      trailing: unseenEvolutionPulse ? (
        <span
          aria-hidden="true"
          className="block size-1.5 rounded-full bg-(--app-unread)"
          data-testid="account-menu-evolution-dot"
        />
      ) : undefined,
      onSelect: () => {
        onNavigate();
        onOpenEvolutionAtlas();
      },
    });
  }

  if (onOpenWrapped) {
    items.push({
      label: t(m.wrapped),
      icon: <Icon icon={SparklesIcon} size={14} />,
      onSelect: () => {
        onNavigate();
        onOpenWrapped();
      },
    });
  }

  if (diagnostics) {
    items.push({
      label: t(m.saveDiagnostics),
      icon: <Icon icon={FileDownloadIcon} size={14} />,
      disabled: savingDiagnostics,
      keepOpen: true,
      description: diagnosticsFailed ? t(m.saveDiagnosticsFailed) : undefined,
      descriptionTone: diagnosticsFailed ? "danger" : undefined,
      onSelect: (close) => {
        setDiagnosticsFailed(false);
        setSavingDiagnostics(true);
        diagnostics
          .save()
          .then(() => close())
          .catch(() => setDiagnosticsFailed(true))
          .finally(() => setSavingDiagnostics(false));
      },
    });
  }

  if (desktop) {
    const isInstall = update.action === "install";
    const isCheck = update.action === "check";
    const isMenuChecking =
      menuCheckFeedback?.kind === "checking" ||
      menuCheckFeedback?.kind === "settling" ||
      desktop.state?.kind === "checking";
    const isMenuUpToDate =
      !isMenuChecking &&
      menuCheckFeedback?.kind === "up-to-date" &&
      (!desktop.state || desktop.state.kind === "idle");
    const menuCheckedTime = (() => {
      if (!isMenuUpToDate) return undefined;
      const parsed = Date.parse(menuCheckFeedback.checkedAt);
      if (!Number.isFinite(parsed)) return undefined;
      try {
        return new Intl.DateTimeFormat(locale, {
          timeStyle: "short",
        }).format(new Date(parsed));
      } catch {
        return undefined;
      }
    })();
    const normalizedDesktopVersion = normalizeVersion(desktop.version);
    const effectiveDescription = isMenuChecking
      ? t(m.checking)
      : isMenuUpToDate
        ? menuCheckedTime
          ? t(m.upToDateCheckedAt, {
              version: normalizedDesktopVersion,
              time: menuCheckedTime,
            })
          : t(m.upToDate, { version: normalizedDesktopVersion })
        : update.status;
    const effectiveDescriptionTone = isMenuUpToDate
      ? ("success" as const)
      : isMenuChecking
        ? undefined
        : update.tone;
    const trailing = update.attention ? (
      <span className="inline-flex max-w-[116px] items-center gap-1.5 text-xs font-medium text-foreground/80 tabular-nums">
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-(--app-unread)"
          data-testid="account-menu-update-dot"
        />
        {update.version ? (
          <span className="truncate">{update.version}</span>
        ) : null}
      </span>
    ) : !isMenuChecking && update.tone === "danger" ? (
      <span className="inline-flex items-center">
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-app-danger"
        />
      </span>
    ) : update.version ? (
      <span className="inline-flex max-w-[116px] items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
        <span className="truncate">{update.version}</span>
      </span>
    ) : undefined;
    const isInlineCheckable = Boolean(
      desktop.state?.kind === "idle" ||
      (desktop.state?.kind === "failed" && desktop.state.phase === "check"),
    );
    items.push({
      label: t(m.updates),
      icon: isMenuChecking ? (
        <Spinner size={14} />
      ) : isMenuUpToDate ? (
        <Icon
          className="text-(--app-status-success-text)"
          icon={CheckmarkCircle02Icon}
          size={14}
        />
      ) : (
        <Icon icon={RefreshIcon} size={14} />
      ),
      disabled: !desktop.hasBridge || isMenuChecking,
      keepOpen: true,
      description: effectiveDescription,
      descriptionTone: effectiveDescriptionTone,
      title: update.detail ?? effectiveDescription,
      trailing,
      onSelect: (close) => {
        if (!isInlineCheckable) {
          if (openDesktopUpdatePanel({ mode: "sheet" })) {
            close();
            return;
          }
          if (isInstall) {
            desktop.install();
            close();
          } else if (isCheck) {
            void desktop.check();
          }
          return;
        }
        if (isMenuChecking) return;
        closeMenuRef.current = close;
        setMenuCheckFeedback({ kind: "checking" });
        void Promise.resolve(desktop.check())
          .then(() => {
            setMenuCheckFeedback((prev) =>
              prev?.kind === "checking" ? { kind: "settling" } : prev,
            );
          })
          .catch(() => {
            closeMenuRef.current = null;
            setMenuCheckFeedback(null);
          });
      },
    });
  }

  if (!isLocalWorkspace) {
    items.push({
      voiceRisk: "never",
      label: t(isPending ? m.loggingOut : m.logOut),
      icon: <Icon icon={Logout01Icon} size={14} />,
      disabled: isPending,
      separatorBefore: true,
      onSelect: () => {
        onNavigate();
        onLogout();
      },
    });
  }

  const avatarWithDot = (
    <span className="relative flex">
      <ActorAvatar
        actorId={currentActor?.id}
        kind="human"
        name={name}
        showTitle={!expanded}
        size="xs"
      />
      {desktop && update.attention && !hideUpdateDot ? (
        <span
          aria-hidden="true"
          className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-(--app-unread) ring-2 ring-app-sidebar"
          data-testid="account-update-dot"
        />
      ) : null}
    </span>
  );

  return (
    <>
      <ActionMenu
        followAnchor
        label={t(m.label)}
        onOpenChange={(nextOpen) => {
          if (
            !nextOpen &&
            menuCheckFeedback?.kind !== "checking" &&
            menuCheckFeedback?.kind !== "settling"
          ) {
            setMenuCheckFeedback(null);
            closeMenuRef.current = null;
          }
          onOpenChange?.(nextOpen);
        }}
        open={open}
        placement="top-start"
        buttonClassName={cn(
          "flex cursor-pointer items-center rounded-full outline-none transition-colors hover:bg-sidebar-muted aria-expanded:bg-sidebar-muted focus-visible:ring-2 focus-visible:ring-ring",
          expanded
            ? "h-11 w-full min-w-0 justify-start gap-2 pr-2.5 text-left text-sm leading-5 font-normal tracking-[0.02em] text-app-ink md:h-8"
            : "size-11 justify-center md:size-8",
          settingsOpen && "bg-sidebar-muted",
        )}
        menuClassName="app-popover-card fixed z-[100] w-[264px] max-w-[calc(100vw-16px)] rounded-2xl p-1.5"
        headerClassName="p-0"
        separatorClassName="mx-1.5 my-1 h-px bg-border/80"
        trigger={
          expanded ? (
            <>
              <span className="flex size-8 shrink-0 items-center justify-center">
                {avatarWithDot}
              </span>
              <span
                className="min-w-0 flex-1 truncate"
                data-testid="account-menu-display-name"
                title={name}
              >
                {name}
              </span>
            </>
          ) : (
            avatarWithDot
          )
        }
        renderHeader={(close) => (
          <>
            <button
              className="flex w-full cursor-pointer items-center gap-2.5 rounded-[10px] p-2 text-left transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:scale-[0.985] motion-reduce:transition-none"
              onClick={() => {
                close();
                openGeneral();
              }}
              type="button"
            >
              <ActorAvatar
                actorId={currentActor?.id}
                kind="human"
                name={name}
                showTitle={false}
                size="nav"
              />
              <span className="min-w-0 flex-1">
                <span
                  className="block truncate text-sm leading-tight font-semibold text-foreground"
                  title={name}
                >
                  {name}
                </span>
                {identifier !== name ? (
                  <span
                    className="mt-0.5 block truncate text-xs leading-tight text-muted-foreground"
                    title={identifier}
                  >
                    {identifier}
                  </span>
                ) : null}
              </span>
              <Icon
                className="shrink-0 text-muted-foreground/65"
                icon={ArrowRight01Icon}
                size={14}
              />
            </button>

            <div className="mx-1.5 my-1 h-px bg-border/80" />

            <div className="px-1 py-1">
              <div
                aria-label={t(themeMessages.appearance)}
                className="grid grid-cols-2 gap-0.5 rounded-lg bg-app-hover p-0.5"
                role="radiogroup"
              >
                {ACCOUNT_THEME_OPTIONS.map((option, index) => {
                  const active = preference === option.value;
                  const focusable =
                    active ||
                    (!ACCOUNT_THEME_OPTIONS.some(
                      (entry) => entry.value === preference,
                    ) &&
                      index === 0);
                  const handleRadioKeyDown = (
                    event: ReactKeyboardEvent<HTMLButtonElement>,
                  ) => {
                    let nextIndex: number | undefined;
                    if (
                      event.key === "ArrowRight" ||
                      event.key === "ArrowDown"
                    ) {
                      nextIndex = (index + 1) % ACCOUNT_THEME_OPTIONS.length;
                    } else if (
                      event.key === "ArrowLeft" ||
                      event.key === "ArrowUp"
                    ) {
                      nextIndex =
                        (index - 1 + ACCOUNT_THEME_OPTIONS.length) %
                        ACCOUNT_THEME_OPTIONS.length;
                    } else if (event.key === "Home") {
                      nextIndex = 0;
                    } else if (event.key === "End") {
                      nextIndex = ACCOUNT_THEME_OPTIONS.length - 1;
                    }
                    if (nextIndex === undefined) return;
                    const next = ACCOUNT_THEME_OPTIONS[nextIndex];
                    if (!next) return;
                    event.preventDefault();
                    event.stopPropagation();
                    setPreference(next.value);
                    const group = event.currentTarget.parentElement;
                    const radios =
                      group?.querySelectorAll<HTMLButtonElement>(
                        '[role="radio"]',
                      );
                    radios?.[nextIndex]?.focus();
                  };
                  return (
                    <button
                      aria-checked={active}
                      className={cn(
                        "flex min-h-8 min-w-0 items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none",
                        active
                          ? "bg-app-surface text-app-ink shadow-sm"
                          : "text-app-muted hover:text-app-ink",
                      )}
                      key={option.value}
                      onClick={(event) => {
                        event.stopPropagation();
                        setPreference(option.value);
                      }}
                      onKeyDown={handleRadioKeyDown}
                      role="radio"
                      tabIndex={focusable ? 0 : -1}
                      type="button"
                    >
                      <Icon className="shrink-0" icon={option.icon} size={14} />
                      <span className="truncate">{t(option.label)}</span>
                    </button>
                  );
                })}
              </div>
              <button
                aria-pressed={
                  atmosphere.suppressedByBlackTheme
                    ? false
                    : atmosphere.preferences.enabled
                }
                className={cn(
                  "mt-1 flex min-h-7 w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs font-medium text-app-muted transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none",
                  atmosphere.suppressedByBlackTheme
                    ? "cursor-not-allowed opacity-60"
                    : "hover:bg-app-hover hover:text-app-ink",
                )}
                data-atmosphere-state={
                  atmosphere.suppressedByBlackTheme
                    ? "paused-black"
                    : atmosphere.preferences.enabled
                      ? "active"
                      : "off"
                }
                data-testid="account-menu-atmosphere-toggle"
                disabled={atmosphere.suppressedByBlackTheme}
                onClick={(event) => {
                  event.stopPropagation();
                  if (atmosphere.suppressedByBlackTheme) return;
                  atmosphere.setEnabled(!atmosphere.preferences.enabled);
                }}
                type="button"
              >
                <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full"
                    style={{
                      backgroundColor: atmosphere.effectiveEnabled
                        ? "var(--app-atmosphere-dot)"
                        : "hsl(var(--town-muted-foreground) / 0.35)",
                    }}
                  />
                  <span className="truncate">
                    {atmosphere.suppressedByBlackTheme
                      ? t(liveAtmosphereMessages.suppressedByBlack)
                      : atmosphere.preferences.enabled
                        ? t(liveAtmosphereMessages.menuToggleOn, {
                            phase: t(
                              atmosphere.phase === "dawn"
                                ? liveAtmosphereMessages.phaseDawn
                                : atmosphere.phase === "noon"
                                  ? liveAtmosphereMessages.phaseNoon
                                  : atmosphere.phase === "dusk"
                                    ? liveAtmosphereMessages.phaseDusk
                                    : liveAtmosphereMessages.phaseNight,
                            ),
                          })
                        : t(liveAtmosphereMessages.menuToggleOff)}
                  </span>
                </span>
              </button>
            </div>
          </>
        )}
        iconClassName="flex size-4 shrink-0 items-center justify-center text-muted-foreground"
        itemClassName="flex min-h-[34px] w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13.5px] outline-none transition-colors duration-150 hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50 max-md:min-h-11 motion-reduce:transition-none"
        items={items}
      />
      <LogoutConfirmationDialog />
      {gatewayBusyCount !== null ? (
        <ConfirmDialog
          confirmLabel={t(modeMessages.gatewayBusyConfirm)}
          confirmTone="danger"
          description={t(modeMessages.gatewayBusyDescription, {
            count: gatewayBusyCount,
          })}
          onCancel={() => setGatewayBusyCount(null)}
          onConfirm={() => void enterGatewayMode(true)}
          pending={enteringGatewayMode}
          title={t(modeMessages.gatewayBusyTitle)}
        />
      ) : null}
    </>
  );
}

/** Confirms logout when a Room Document in this tab has unsaved local edits. */
export function LogoutConfirmationDialog() {
  const t = useT();
  const pending = useSyncExternalStore(
    subscribeLogoutConfirmation,
    getLogoutConfirmationSnapshot,
    getLogoutConfirmationSnapshot,
  );
  if (!pending) return null;
  return (
    <ModalDialog
      closeOnBackdrop
      description={t(
        pending.unverified
          ? authMessages.logoutUnverifiedDocuments
          : authMessages.logoutUnsavedDocuments,
      )}
      footer={
        <>
          <Button onClick={pending.cancel} tone="secondary">
            {t(authMessages.logoutStay)}
          </Button>
          <Button
            data-voice-risk="never"
            onClick={pending.confirm}
            tone="danger"
          >
            {t(authMessages.logoutAnyway)}
          </Button>
        </>
      }
      onClose={pending.cancel}
      size="sm"
      title={t(authMessages.logoutUnsavedDocumentsTitle)}
    >
      {null}
    </ModalDialog>
  );
}
