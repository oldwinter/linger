import {
  ComputerIcon,
  Moon02Icon,
  MoonEclipseIcon,
  Sun02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  lazy,
  Suspense,
  useId,
  useRef,
  useState,
} from "react";
import { useParams } from "react-router";

import { useDesktopLocalWorkspaceState } from "@/app/desktop-shell";
import { useTheme, type ThemePreference } from "@/app/theme";
import { themeMessages } from "@/app/theme.messages";
import { Button } from "@/components/ui/button";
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
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubAccountProfile } from "@/features/teamhub/teamhub-types";
import { isLanguage, LANGUAGES, setLanguage } from "@/i18n/language";
import { useInterfaceMode } from "../rooms/interface-mode/workspace-context";
import { modeMessages } from "@/features/rooms/interface-mode/mode.messages";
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
import { ChangePasswordDialog } from "./change-password-dialog";
import { DesktopNotificationsSettings } from "./desktop-notifications-settings";
import { RestartRecoverySettings } from "./restart-recovery-settings";
import { settingsMessages } from "./settings.messages";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
  settingsSurfaceClassName,
} from "./settings-ui";

const PrimaryNavCustomizerDialog = lazy(async () => ({
  default: (
    await import("@/features/rooms/primary-navigation/primary-nav-customizer-dialog")
  ).PrimaryNavCustomizerDialog,
}));
const LazyActionHomeMuteSettingsSection = lazy(() =>
  import("@/features/action-home/action-home-mute-settings").then((mod) => ({
    default: mod.ActionHomeMuteSettingsSection,
  })),
);

const PersonalStyleProfileCard = lazy(() =>
  import("@/features/style-profile/personal-style-profile-card").then(
    (module) => ({ default: module.PersonalStyleProfileCard }),
  ),
);

const THEME_OPTIONS = [
  { value: "system", label: themeMessages.system, icon: ComputerIcon },
  { value: "light", label: themeMessages.light, icon: Sun02Icon },
  { value: "dark", label: themeMessages.dark, icon: Moon02Icon },
  { value: "black", label: themeMessages.black, icon: MoonEclipseIcon },
] as const satisfies ReadonlyArray<{
  readonly value: ThemePreference;
  readonly label: (typeof themeMessages)[keyof typeof themeMessages];
  readonly icon: typeof ComputerIcon;
}>;

function GeneralPreferencesSection({ accountId }: { accountId?: string }) {
  const { language, t } = useTranslation();
  const mode = useInterfaceMode();
  const [failed, setFailed] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [navCustomizerOpen, setNavCustomizerOpen] = useState(false);
  const { preferences, resetPreferences, updatePreferences } =
    usePrimaryNavPreferences(accountId);

  function choose(value: string) {
    if (!isLanguage(value) || value === language) return;
    setFailed(false);
    setSwitching(true);
    setLanguage(value)
      .catch(() => setFailed(true))
      .finally(() => setSwitching(false));
  }

  return (
    <SettingsSection title={t(settingsMessages.preferences)}>
      <SettingsCard>
        <SettingRow
          description={
            failed ? (
              <span className="text-app-danger" role="alert">
                {t(settingsMessages.languageUnavailable)}
              </span>
            ) : undefined
          }
          label={t(settingsMessages.interfaceLanguage)}
        >
          <div className="min-w-0 sm:max-w-64">
            {/* Each language is named in itself, so it can be found from any other. */}
            <Select
              align="right"
              aria-label={t(settingsMessages.interfaceLanguage)}
              variant="pill"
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
        </SettingRow>
        {mode && (
          <SettingRow
            label={t(modeMessages.mode)}
            description={
              mode.preview
                ? t(modeMessages.previewing)
                : t(modeMessages.deviceOnly)
            }
          >
            <Select
              align="right"
              variant="pill"
              aria-label={t(modeMessages.mode)}
              placeholder={mode.preview ? t(modeMessages.preview) : undefined}
              value={mode.preview ? "" : mode.simple ? "simple" : "expert"}
              onValueChange={(value) => {
                if (value === "simple" || value === "expert")
                  mode.choose(value);
              }}
            >
              <SelectItem value="simple">{t(modeMessages.simple)}</SelectItem>
              <SelectItem value="expert">{t(modeMessages.expert)}</SelectItem>
            </Select>
          </SettingRow>
        )}
        <AppearanceSettingRow />
        {!mode?.simple ? (
          <SettingRow
            description={t(
              navigationMessages.customizeNavigationSettingsDescription,
            )}
            label={t(navigationMessages.customizeNavigationSettingsTitle)}
          >
            <Button
              onClick={() => setNavCustomizerOpen(true)}
              size="compact"
              tone="secondary"
            >
              {t(navigationMessages.customizeNavigationButton)}
            </Button>
          </SettingRow>
        ) : null}
        <DesktopNotificationsSettings accountId={accountId} embedded />
        <DesktopPreventSleep hint={null} />
      </SettingsCard>
      {navCustomizerOpen && !mode?.simple ? (
        <Suspense fallback={null}>
          <PrimaryNavCustomizerDialog
            onChange={updatePreferences}
            onClose={() => setNavCustomizerOpen(false)}
            onReset={resetPreferences}
            preferences={preferences}
          />
        </Suspense>
      ) : null}
    </SettingsSection>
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
  const [changeAccountOpen, setChangeAccountOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  return (
    <SettingsPage title={t(settingsMessages.general)}>
      {accountQuery.isPending ? (
        <div
          aria-busy="true"
          aria-label={t(accountSettingsMessages.loadingAccountProfile)}
          className={cn(settingsSurfaceClassName, "p-6")}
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

      <Suspense fallback={null}>
        <PersonalStyleProfileCard tenantId={tenantId} />
      </Suspense>

      <GeneralPreferencesSection accountId={accountId} />

      <Suspense fallback={null}>
        <LazyActionHomeMuteSettingsSection tenantId={tenantId} />
      </Suspense>

      <RestartRecoverySettings tenantId={tenantId} />

      <BrowserPreferencesSettings />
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
    </SettingsPage>
  );
}

function AppearanceSettingRow() {
  const t = useT();
  const labelId = useId();
  const { preference, setPreference } = useTheme();
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hasSelectedPreference = THEME_OPTIONS.some(
    (option) => option.value === preference,
  );

  function handleRadioKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % THEME_OPTIONS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + THEME_OPTIONS.length) % THEME_OPTIONS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = THEME_OPTIONS.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = THEME_OPTIONS[nextIndex];
    if (!next) return;
    setPreference(next.value);
    radioRefs.current[nextIndex]?.focus();
  }

  return (
    <SettingRow
      description={t(themeMessages.appearanceHint)}
      label={<span id={labelId}>{t(themeMessages.appearance)}</span>}
    >
      <div
        aria-labelledby={labelId}
        className="inline-flex w-fit max-w-full shrink-0 flex-wrap items-center gap-0.5 self-start rounded-lg bg-muted p-[3px] sm:self-auto"
        role="radiogroup"
      >
        {THEME_OPTIONS.map((option, index) => {
          const active = preference === option.value;
          const focusable = active || (!hasSelectedPreference && index === 0);
          return (
            <button
              aria-checked={active}
              className={cn(
                "inline-flex min-h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                active
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              key={option.value}
              onClick={() => setPreference(option.value)}
              onKeyDown={(event) => handleRadioKeyDown(event, index)}
              ref={(node) => {
                radioRefs.current[index] = node;
              }}
              role="radio"
              tabIndex={focusable ? 0 : -1}
              type="button"
            >
              <Icon icon={option.icon} size={14} />
              <span>{t(option.label)}</span>
            </button>
          );
        })}
      </div>
    </SettingRow>
  );
}
