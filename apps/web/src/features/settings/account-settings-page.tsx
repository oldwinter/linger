import {
  AiChipIcon,
  ArrowRight01Icon,
  ComputerIcon,
  Moon02Icon,
  SidebarLeftIcon,
  Sun02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useId, useState } from "react";
import { Link, useParams } from "react-router";

import { useDesktopLocalWorkspaceState } from "@/app/desktop-shell";
import { useTheme, type ThemePreference } from "@/app/theme";
import { themeMessages } from "@/app/theme.messages";
import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  syncDesktopLocalAccountEmail,
  syncDesktopLocalAccountPassword,
} from "@/features/auth/desktop-local-account";
import { DesktopPreventSleep } from "@/features/local-computer/desktop-prevent-sleep";
import { usePrimaryNavPreferences } from "@/features/rooms/primary-navigation/primary-nav-storage";
import { navigationMessages } from "@/features/rooms/room-navigation.messages";
import {
  teamHubIdentityQueryKey,
  teamHubIdentityQueryOptions,
  teamHubSessionQueryKey,
  tenantActorsQueryKey,
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubAccountProfile } from "@/features/teamhub/teamhub-types";
import { isLanguage, LANGUAGES, setLanguage } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  AccountProfileHero,
  isDefaultLoginEmail,
} from "./account-profile-hero";
import {
  accountProfileQueryKey,
  accountProfileQueryOptions,
} from "./account-profile-queries";
import { accountSettingsMessages } from "./account-settings.messages";
import { BrowserPreferencesSettings } from "./browser-preferences-settings";
import { ChangeAccountDialog } from "./change-account-dialog";
import { ChangeDisplayNameDialog } from "./change-display-name-dialog";
import { ChangePasswordDialog } from "./change-password-dialog";
import { DesktopNotificationsSettings } from "./desktop-notifications-settings";
import { DesktopUpdatesSettings } from "./desktop-updates-settings";
import { SettingsPageHeading } from "./settings-page-heading";
import { settingsMessages } from "./settings.messages";

const PrimaryNavCustomizerDialog = lazy(async () => ({
  default: (
    await import("@/features/rooms/primary-navigation/primary-nav-customizer-dialog")
  ).PrimaryNavCustomizerDialog,
}));

const THEME_OPTIONS = [
  { value: "system", label: themeMessages.system, icon: ComputerIcon },
  { value: "light", label: themeMessages.light, icon: Sun02Icon },
  { value: "dark", label: themeMessages.dark, icon: Moon02Icon },
] as const satisfies ReadonlyArray<{
  readonly value: ThemePreference;
  readonly label: (typeof themeMessages)[keyof typeof themeMessages];
  readonly icon: typeof ComputerIcon;
}>;

function GeneralPreferencesSection() {
  const { language, t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const [switching, setSwitching] = useState(false);

  function choose(value: string) {
    if (!isLanguage(value) || value === language) return;
    setFailed(false);
    setSwitching(true);
    setLanguage(value)
      .catch(() => setFailed(true))
      .finally(() => setSwitching(false));
  }

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-medium text-foreground">
        {t(settingsMessages.preferences)}
      </h2>
      <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xs">
        <div className="px-5 py-3.5">
          <div className="flex min-h-9 flex-col justify-center gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p
              className="min-w-0 text-sm font-medium text-foreground"
              id="interface-language"
            >
              {t(settingsMessages.interfaceLanguage)}
            </p>
            {/* Each language is named in itself, so it can be found from any other. */}
            <Select
              aria-label={t(settingsMessages.interfaceLanguage)}
              className="h-9 w-full shrink-0 rounded-lg border border-border bg-card shadow-2xs hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring aria-expanded:border-ring aria-expanded:ring-2 aria-expanded:ring-ring sm:w-44"
              disabled={switching}
              onValueChange={choose}
              value={language}
            >
              {LANGUAGES.map(({ name, tag }) => (
                <SelectItem key={tag} value={tag}>
                  <span lang={tag}>{name}</span>
                </SelectItem>
              ))}
            </Select>
          </div>
          {failed ? (
            <p
              className="mt-3 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              {t(settingsMessages.languageUnavailable)}
            </p>
          ) : null}
        </div>
        <DesktopPreventSleep
          hint={null}
          rowClassName="min-h-[52px] px-5 py-3.5"
        />
      </div>
    </section>
  );
}

/** Settings › General: the unified user card (profile + credentials), local preferences, appearance, notifications, updates, and browser preferences. */
export function AccountSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  // The shell already read the identity, so this names the Account for its
  // browser-local settings without another request.
  const accountId = useQuery(teamHubIdentityQueryOptions(client)).data?.account
    .id;
  const accountQuery = useQuery(accountProfileQueryOptions(client, tenantId));
  const workspaceState = useDesktopLocalWorkspaceState();
  const hideCredentials = workspaceState !== "remote";
  const [editNameOpen, setEditNameOpen] = useState(false);
  const [changeAccountOpen, setChangeAccountOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const modelsHref = `/t/${encodeURIComponent(tenantId)}/settings/models?tab=byok`;

  return (
    <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-8 pb-4">
      <SettingsPageHeading title={t(settingsMessages.general)} />

      {accountQuery.isPending ? (
        <div
          aria-busy="true"
          aria-label={t(accountSettingsMessages.loadingAccountProfile)}
          className="rounded-2xl border border-border/60 bg-card p-6 shadow-xs"
          role="status"
        >
          <span className="sr-only">
            {t(accountSettingsMessages.loadingAccountProfileStatus)}
          </span>
          <Skeleton className="h-4 w-32" />
          <Skeleton className="mt-5 h-40 w-full" />
        </div>
      ) : accountQuery.error ? (
        <p
          className="rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-4 text-sm text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {accountQuery.error.message}
        </p>
      ) : (
        <AccountProfileHero
          account={accountQuery.data}
          client={client}
          hideCredentials={hideCredentials}
          onChangeAccountClick={() => {
            setStatusMessage(null);
            setChangeAccountOpen(true);
          }}
          onChangePasswordClick={() => {
            setStatusMessage(null);
            setChangePasswordOpen(true);
          }}
          onEditNameClick={() => {
            setStatusMessage(null);
            setEditNameOpen(true);
          }}
          tenantId={tenantId}
        />
      )}

      {statusMessage ? (
        <p
          className="-mt-3 flex items-center gap-2 text-sm text-app-success [overflow-wrap:anywhere]"
          role="status"
        >
          <Icon className="shrink-0" icon={Tick02Icon} size={16} />
          {statusMessage}
        </p>
      ) : null}

      <GeneralPreferencesSection />

      <section
        aria-label={t(accountSettingsMessages.byokKeysTitle)}
        className="rounded-2xl border border-border bg-background p-6"
      >
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <div className="flex min-w-0 items-start gap-3">
            <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
              <Icon icon={AiChipIcon} size={18} />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-medium text-foreground">
                {t(accountSettingsMessages.byokKeysTitle)}
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {t(accountSettingsMessages.byokKeysDescription)}
              </p>
            </div>
          </div>
          <Link
            className={buttonClassName({
              className: "self-start sm:self-center",
              size: "compact",
              tone: "secondary",
            })}
            to={modelsHref}
          >
            <span>{t(accountSettingsMessages.openModelsSettings)}</span>
            <Icon icon={ArrowRight01Icon} size={14} />
          </Link>
        </div>
      </section>

      <AppearanceSettings />

      <PrimaryNavigationSettings accountId={accountId} />

      <DesktopNotificationsSettings accountId={accountId} />

      <DesktopUpdatesSettings />

      <BrowserPreferencesSettings />

      {editNameOpen && accountQuery.data ? (
        <ChangeDisplayNameDialog
          currentName={accountQuery.data.name}
          onClose={() => setEditNameOpen(false)}
          onSaved={(next) => {
            queryClient.setQueryData(accountProfileQueryKey(tenantId), next);
            setStatusMessage(t(accountSettingsMessages.displayNameUpdated));
            void Promise.all([
              queryClient.invalidateQueries({
                queryKey: teamHubIdentityQueryKey,
              }),
              queryClient.invalidateQueries({
                queryKey: tenantActorsQueryKey(tenantId),
              }),
            ]);
          }}
          saveDisplayName={(name) =>
            teamHubData(
              client.api.PATCH("/v0/tenants/{tenantId}/account-profile", {
                params: { path: { tenantId } },
                body: { name },
              }),
            )
          }
        />
      ) : null}

      {!hideCredentials && changeAccountOpen && accountQuery.data ? (
        <ChangeAccountDialog
          changeEmail={({ currentPassword, newEmail }) =>
            teamHubData(
              client.api.POST("/v0/account/email", {
                body: {
                  current_password: currentPassword,
                  new_email: newEmail,
                },
              }),
            )
          }
          currentEmail={accountQuery.data.email}
          isDefaultEmail={isDefaultLoginEmail(accountQuery.data.email)}
          onChanged={(email) => {
            queryClient.setQueryData<TeamHubAccountProfile>(
              accountProfileQueryKey(tenantId),
              (previous) => (previous ? { ...previous, email } : previous),
            );
            setStatusMessage(
              t(accountSettingsMessages.accountUpdated, { email }),
            );
            void Promise.all([
              syncDesktopLocalAccountEmail(),
              queryClient.invalidateQueries({
                queryKey: accountProfileQueryKey(tenantId),
              }),
              queryClient.invalidateQueries({
                queryKey: teamHubIdentityQueryKey,
              }),
              queryClient.invalidateQueries({
                queryKey: teamHubSessionQueryKey,
              }),
            ]);
          }}
          onClose={() => setChangeAccountOpen(false)}
        />
      ) : null}

      {!hideCredentials && changePasswordOpen ? (
        <ChangePasswordDialog
          changePassword={async ({ currentPassword, newPassword }) => {
            await teamHubDone(
              client.api.POST("/v0/account/password", {
                body: {
                  current_password: currentPassword,
                  new_password: newPassword,
                },
              }),
            );
            await syncDesktopLocalAccountPassword(newPassword);
          }}
          onChanged={() =>
            setStatusMessage(t(accountSettingsMessages.passwordChanged))
          }
          onClose={() => setChangePasswordOpen(false)}
        />
      ) : null}
    </div>
  );
}

function AppearanceSettings() {
  const t = useT();
  const headingId = useId();
  const { preference, setPreference } = useTheme();

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-2xl border border-border bg-background p-6"
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-foreground" id={headingId}>
            {t(themeMessages.appearance)}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(themeMessages.appearanceHint)}
          </p>
        </div>
        <div
          aria-labelledby={headingId}
          className="inline-flex shrink-0 flex-wrap items-center gap-1 self-start rounded-lg border border-border bg-muted p-1 sm:self-auto"
          role="radiogroup"
        >
          {THEME_OPTIONS.map((option) => {
            const active = preference === option.value;
            return (
              <button
                aria-checked={active}
                className={cn(
                  "inline-flex min-h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                  active
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
                key={option.value}
                onClick={() => setPreference(option.value)}
                role="radio"
                type="button"
              >
                <Icon icon={option.icon} size={14} />
                <span>{t(option.label)}</span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function PrimaryNavigationSettings({ accountId }: { accountId?: string }) {
  const t = useT();
  const headingId = useId();
  const [open, setOpen] = useState(false);
  const { preferences, resetPreferences, updatePreferences } =
    usePrimaryNavPreferences(accountId);

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-2xl border border-border bg-background p-6"
    >
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
            <Icon icon={SidebarLeftIcon} size={18} />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-medium text-foreground" id={headingId}>
              {t(navigationMessages.customizeNavigationSettingsTitle)}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t(navigationMessages.customizeNavigationSettingsDescription)}
            </p>
          </div>
        </div>
        <Button
          className="self-start sm:self-center"
          onClick={() => setOpen(true)}
          size="compact"
          tone="secondary"
        >
          {t(navigationMessages.customizeNavigationButton)}
        </Button>
      </div>
      {open ? (
        <Suspense fallback={null}>
          <PrimaryNavCustomizerDialog
            onChange={updatePreferences}
            onClose={() => setOpen(false)}
            onReset={resetPreferences}
            preferences={preferences}
          />
        </Suspense>
      ) : null}
    </section>
  );
}
