import {
  Cancel01Icon,
  ComputerIcon,
  Download04Icon,
  Logout01Icon,
  Moon02Icon,
  RefreshIcon,
  Settings01Icon,
  Sun02Icon,
} from "@hugeicons/core-free-icons";
import { useSyncExternalStore } from "react";

import { useTheme, type ThemePreference } from "@/app/theme";
import { themeMessages } from "@/app/theme.messages";
import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  type DesktopUpdate,
  useDesktopUpdate,
} from "@/features/auth/desktop-update";
import {
  getLogoutConfirmationSnapshot,
  subscribeLogoutConfirmation,
} from "@/features/auth/use-logout";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import type { TeamHubCurrentIdentity } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { accountMenuMessages } from "./account-menu.messages";
import { authMessages } from "./auth.messages";

interface UpdateActionPresentation {
  readonly label: string;
  readonly run:
    | "install"
    | "installNow"
    | "cancelWait"
    | "cancelDownload"
    | "openDownloadPage"
    | "check";
}

interface UpdatePresentation {
  // One line under the version; none while nothing is happening.
  readonly status?: string;
  readonly progressPercent?: number;
  readonly progressDetail?: string;
  readonly tone?: "danger";
  // A full error for the tooltip when the line is cut short.
  readonly detail?: string;
  readonly actions?: readonly UpdateActionPresentation[];
  // An update waits for the person: the avatar carries a dot.
  readonly attention: boolean;
}

function formatTransferBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe < 1024) return `${Math.round(safe)} B`;
  const kb = safe / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(gb >= 10 ? 1 : 2)} GB`;
}

// What the account menu shows for the desktop app's updater state.
function updatePresentation(
  state: DesktopUpdate["state"],
  t: Translate,
): UpdatePresentation {
  const isServiceUpdate =
    state !== undefined &&
    "scope" in state &&
    (state.scope === "web" || state.scope === "backend");
  switch (state?.kind) {
    case "checking":
      return { status: t(accountMenuMessages.checking), attention: false };
    case "downloading": {
      const progress = state.progress;
      const hasProgress =
        progress !== undefined &&
        Number.isFinite(progress.bytesTotal) &&
        progress.bytesTotal > 0 &&
        Number.isFinite(progress.bytesDownloaded);
      const actions: readonly UpdateActionPresentation[] | undefined =
        isServiceUpdate
          ? undefined
          : [
              {
                label: t(accountMenuMessages.cancelDownload),
                run: "cancelDownload",
              },
              {
                label: t(accountMenuMessages.downloadInBrowser),
                run: "openDownloadPage",
              },
            ];
      if (!hasProgress) {
        return {
          status: isServiceUpdate
            ? t(accountMenuMessages.serviceDownloading)
            : t(accountMenuMessages.downloading, { version: state.version }),
          ...(actions ? { actions } : {}),
          attention: false,
        };
      }
      const clamped = Math.min(
        progress.bytesTotal,
        Math.max(0, progress.bytesDownloaded),
      );
      const percent = Math.min(
        100,
        Math.max(0, Math.round((clamped / progress.bytesTotal) * 100)),
      );
      const downloaded = formatTransferBytes(clamped);
      const total = formatTransferBytes(progress.bytesTotal);
      const speed = progress.bytesPerSecond;
      const progressDetail =
        speed !== undefined && Number.isFinite(speed) && speed >= 1
          ? t(accountMenuMessages.downloadProgressDetailWithSpeed, {
              downloaded,
              total,
              speed: `${formatTransferBytes(speed)}/s`,
            })
          : t(accountMenuMessages.downloadProgressDetail, {
              downloaded,
              total,
            });
      return {
        status: isServiceUpdate
          ? t(accountMenuMessages.serviceDownloadingProgress, { percent })
          : t(accountMenuMessages.downloadingProgress, {
              version: state.version,
              percent,
            }),
        progressPercent: percent,
        progressDetail,
        ...(actions ? { actions } : {}),
        attention: false,
      };
    }
    case "ready":
      return {
        status: isServiceUpdate
          ? t(accountMenuMessages.serviceReady)
          : t(accountMenuMessages.ready, { version: state.version }),
        actions: [
          {
            label: isServiceUpdate
              ? t(accountMenuMessages.updateServices)
              : t(accountMenuMessages.restartToUpdate),
            run: "install",
          },
        ],
        attention: true,
      };
    case "waiting":
      return {
        status: isServiceUpdate
          ? t(accountMenuMessages.serviceWaiting)
          : t(accountMenuMessages.waiting, { version: state.version }),
        actions: [
          {
            label: isServiceUpdate
              ? t(accountMenuMessages.stopTasksAndUpdateServicesNow)
              : t(accountMenuMessages.stopTasksAndUpdateNow),
            run: "installNow",
          },
          {
            label: t(accountMenuMessages.cancelUpdateWait),
            run: "cancelWait",
          },
        ],
        attention: false,
      };
    case "installing":
      return {
        status: isServiceUpdate
          ? t(accountMenuMessages.serviceInstalling)
          : t(accountMenuMessages.installing, { version: state.version }),
        attention: false,
      };
    case "available":
      return {
        status: t(accountMenuMessages.available, { version: state.version }),
        actions: [
          {
            label: t(accountMenuMessages.downloadUpdate),
            run: "install",
          },
        ],
        attention: true,
      };
    case "failed":
      return {
        status: t(accountMenuMessages.failed, { error: state.error }),
        tone: "danger",
        detail: state.error,
        actions: [
          { label: t(accountMenuMessages.tryAgain), run: "check" },
          {
            label: t(accountMenuMessages.downloadInBrowser),
            run: "openDownloadPage",
          },
        ],
        attention: false,
      };
    default:
      return { attention: false };
  }
}

export function AccountMenu({
  hideUpdateDot = false,
  identity,
  tenantId,
  isPending,
  onLogout,
  onNavigate,
  onOpenSettings,
  settingsOpen = false,
}: {
  hideUpdateDot?: boolean;
  identity: TeamHubCurrentIdentity;
  tenantId: string;
  isPending: boolean;
  onLogout: () => void;
  onNavigate: () => void;
  onOpenSettings: () => void;
  settingsOpen?: boolean;
}) {
  const currentActor = identity.actors.find(
    (actor) => actor.tenant_id === tenantId,
  );
  const name = currentActor?.display_name || identity.account.email;
  const identifier = identity.account.email;
  const inSettings = settingsOpen;
  const desktop = useDesktopUpdate();
  const t = useT();
  const { preference, setPreference } = useTheme();
  const update = updatePresentation(desktop?.state, t);
  const updateItems: ActionMenuItem[] = desktop
    ? (update.actions ?? []).flatMap((action): ActionMenuItem[] => {
        const handler =
          action.run === "install"
            ? desktop.install
            : action.run === "installNow"
              ? desktop.installNow
              : action.run === "cancelWait"
                ? desktop.cancelWait
                : action.run === "cancelDownload"
                  ? desktop.cancelDownload
                  : action.run === "openDownloadPage"
                    ? desktop.openDownloadPage
                    : desktop.check;
        if (!handler) return [];
        const icon =
          action.run === "cancelWait" || action.run === "cancelDownload"
            ? Cancel01Icon
            : action.run === "openDownloadPage" ||
                desktop.state?.kind === "available"
              ? Download04Icon
              : RefreshIcon;
        return [
          {
            label: action.label,
            icon: <Icon icon={icon} size={14} />,
            onSelect: handler,
          },
        ];
      })
    : [];
  return (
    <>
      <ActionMenu
        label={t(accountMenuMessages.label)}
        placement="top-start"
        menuClassName="app-popover-card fixed z-[100] w-[264px] p-1"
        buttonClassName={`flex size-11 items-center justify-center rounded-full outline-none transition-colors hover:bg-sidebar-muted aria-expanded:bg-sidebar-muted focus-visible:ring-2 focus-visible:ring-ring md:size-8 ${inSettings ? "bg-sidebar-muted" : ""}`}
        trigger={
          <span className="relative flex">
            <ActorAvatar
              actorId={currentActor?.id}
              kind="human"
              name={name}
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
        }
        header={
          <>
            <p className="truncate text-sm font-semibold" title={name}>
              {name}
            </p>
            <p className="truncate text-xs text-app-muted" title={identifier}>
              {identifier}
            </p>
            {desktop ? (
              <div className="mt-2 text-xs">
                <p className="text-app-muted">
                  {t(accountMenuMessages.version, { version: desktop.version })}
                </p>
                {update.status ? (
                  <p
                    className={cn(
                      "truncate",
                      update.progressPercent !== undefined && "tabular-nums",
                      update.tone === "danger"
                        ? "text-app-danger"
                        : "text-app-ink",
                    )}
                    title={update.detail ?? update.status}
                  >
                    {update.status}
                  </p>
                ) : null}
                {update.progressPercent !== undefined ? (
                  <div
                    aria-label={update.status}
                    aria-valuemax={100}
                    aria-valuemin={0}
                    aria-valuenow={update.progressPercent}
                    className="mt-1 h-1 w-full overflow-hidden rounded-full bg-app-hover"
                    role="progressbar"
                  >
                    <div
                      className="h-full rounded-full bg-app-ink transition-[width] duration-200"
                      style={{ width: `${update.progressPercent}%` }}
                    />
                  </div>
                ) : null}
                {update.progressDetail ? (
                  <p
                    className="mt-0.5 truncate text-xs text-app-muted tabular-nums"
                    title={update.progressDetail}
                  >
                    {update.progressDetail}
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="mt-2.5 border-t border-border pt-2.5">
              <div
                aria-label={t(themeMessages.appearance)}
                className="grid grid-cols-3 gap-0.5 rounded-lg bg-app-hover p-0.5"
                role="radiogroup"
              >
                {(
                  [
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
                  ] as const satisfies ReadonlyArray<{
                    readonly value: ThemePreference;
                    readonly label: (typeof themeMessages)[keyof typeof themeMessages];
                    readonly icon: typeof ComputerIcon;
                  }>
                ).map((option) => {
                  const active = preference === option.value;
                  return (
                    <button
                      aria-checked={active}
                      className={cn(
                        "flex min-h-8 min-w-0 items-center justify-center gap-1 rounded-md px-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                        active
                          ? "bg-app-surface text-app-ink shadow-sm"
                          : "text-app-muted hover:text-app-ink",
                      )}
                      key={option.value}
                      onClick={(event) => {
                        event.stopPropagation();
                        setPreference(option.value);
                      }}
                      role="radio"
                      type="button"
                    >
                      <Icon className="shrink-0" icon={option.icon} size={14} />
                      <span className="truncate">{t(option.label)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </>
        }
        iconClassName="flex size-4 shrink-0 items-center justify-center text-app-muted"
        itemClassName="flex min-h-9 w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-app-hover focus-visible:bg-app-hover disabled:pointer-events-none disabled:opacity-50 max-md:min-h-11"
        items={[
          ...updateItems,
          {
            label: t(accountMenuMessages.settings),
            icon: <Icon icon={Settings01Icon} size={14} />,
            separatorBefore: updateItems.length > 0,
            onSelect: () => {
              onNavigate();
              onOpenSettings();
            },
          },
          {
            voiceRisk: "never",
            label: t(
              isPending
                ? accountMenuMessages.loggingOut
                : accountMenuMessages.logOut,
            ),
            icon: <Icon icon={Logout01Icon} size={14} />,
            disabled: isPending,
            separatorBefore: true,
            onSelect: () => {
              onNavigate();
              onLogout();
            },
          },
        ]}
      />
      <LogoutConfirmationDialog />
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
      description={t(authMessages.logoutUnsavedDocuments)}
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
