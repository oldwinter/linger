import "@/app/library-surface.css";
import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { useParams } from "react-router";

import { useDesktopLocalWorkspaceState } from "@/app/desktop-shell";
import { useLiveAtmosphere, type AtmospherePhase } from "@/app/live-atmosphere";
import {
  OFFLINE_ATMOSPHERE_CITIES,
  offlineAtmosphereCityLabel,
} from "@/app/live-atmosphere-cities";
import { liveAtmosphereMessages } from "@/app/live-atmosphere.messages";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  syncDesktopLocalAccountEmail,
  syncDesktopLocalAccountPassword,
} from "@/features/auth/desktop-local-account";
import { DesktopPowerAwakeSettings } from "@/features/local-computer/desktop-power-awake-settings";
import { DesktopPreventSleep } from "@/features/local-computer/desktop-prevent-sleep";
import { ChatUxSettingsRow } from "@/features/rooms/chat/chat-ux-lingerx/chat-ux-settings-row";
import { ReplyTelemetrySettingsRow } from "@/features/rooms/chat/reply-telemetry-lingerx/reply-telemetry-settings-row";
import { usePrimaryNavPreferences } from "@/features/rooms/primary-navigation/primary-nav-storage";
import { navigationMessages } from "@/features/rooms/room-navigation.messages";
import {
  teamHubIdentityQueryKey,
  teamHubIdentityQueryOptions,
  teamHubSessionQueryKey,
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubAccountProfile } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { isLanguage, LANGUAGES, setLanguage } from "@/i18n/language";
import { InterfaceLayoutSwitcher } from "@/features/rooms/interface-mode/interface-layout-switcher";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "../rooms/interface-mode/workspace-context";
import { modeMessages } from "@/features/rooms/interface-mode/mode.messages";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";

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
import { DesktopDockVisibilitySettingsLingerx } from "./desktop-dock-visibility-settings-lingerx";
import { DesktopHapticsSettingsLingerx } from "./desktop-haptics-settings-lingerx";
import { DesktopNotificationsSettings } from "./desktop-notifications-settings";
import { PowerSavingSettingRow } from "./power-saving-setting-row";
import { RestartRecoverySettings } from "./restart-recovery-settings";
import { settingsMessages } from "./settings.messages";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsSection,
  settingsSurfaceClassName,
} from "./settings-ui";
import { VisualAppearancePicker } from "./visual-appearance-picker";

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

const LazyDeveloperModeSettingsSection = lazy(() =>
  import("@/features/developer-mode/developer-mode-settings-section").then(
    (module) => ({ default: module.DeveloperModeSettingsSection }),
  ),
);

function GeneralPreferencesSection({ accountId }: { accountId?: string }) {
  const { client } = useTeamHubRuntime();
  const { language, t } = useTranslation();
  const mode = useInterfaceMode();
  const layoutPolicy = resolveLayoutPolicyFromContext(mode);
  const [failed, setFailed] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [navCustomizerOpen, setNavCustomizerOpen] = useState(false);
  const { preferences, resetPreferences, updatePreferences } =
    usePrimaryNavPreferences(accountId);

  function choose(value: string) {
    // This device can show the default even when the Account has a different preference.
    if (!isLanguage(value)) return;
    setFailed(false);
    setSwitching(true);
    setLanguage(value, async () => {
      try {
        await client.api.PUT("/v0/account/generation-language", {
          body: { language: value },
        });
      } catch (error) {
        // A server predating generation preferences still supports local UI switching.
        if (!(error instanceof TeamHubError && error.status === 404))
          throw error;
      }
    })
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
        {mode?.simple && mode.setReplyRhythm ? (
          <SettingRow
            description={t(
              (mode.replyRhythm ??
                (layoutPolicy.defaultNaturalReading
                  ? "detailed"
                  : "concise")) === "concise"
                ? modeMessages.rhythmConciseHint
                : modeMessages.rhythmDetailedHint,
            )}
            label={t(modeMessages.rhythmLabel)}
          >
            <Select
              align="right"
              aria-label={t(modeMessages.rhythmLabel)}
              onValueChange={(value) => {
                if (value === "concise" || value === "detailed") {
                  mode.setReplyRhythm?.(value);
                }
              }}
              value={
                mode.replyRhythm ??
                (layoutPolicy.defaultNaturalReading ? "detailed" : "concise")
              }
              variant="pill"
            >
              <SelectItem value="concise">
                {t(modeMessages.rhythmConcise)}
              </SelectItem>
              <SelectItem value="detailed">
                {t(modeMessages.rhythmDetailed)}
              </SelectItem>
            </Select>
          </SettingRow>
        ) : null}
        <VisualAppearancePicker />
        <LiveAtmosphereSettingRow />
        <PowerSavingSettingRow />
        {layoutPolicy.showSettingsEngineeringTelemetry ? (
          <ReplyTelemetrySettingsRow />
        ) : null}
        {layoutPolicy.showPrimaryRailCustomization ? (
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
        <DesktopPowerAwakeSettings />
        <DesktopPreventSleep />
        <DesktopDockVisibilitySettingsLingerx />
        <DesktopHapticsSettingsLingerx />
        <ChatUxSettingsRow />
      </SettingsCard>
      {navCustomizerOpen && layoutPolicy.showPrimaryRailCustomization ? (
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
  const mode = useInterfaceMode();
  const layoutPolicy = resolveLayoutPolicyFromContext(mode);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  // The shell already read the identity, so this names the Account for its
  // browser-local settings without another request.
  const identity = useQuery(teamHubIdentityQueryOptions(client)).data;
  const accountId = identity?.account?.id;
  const accountQuery = useQuery(accountProfileQueryOptions(client, tenantId));
  const accountProfile =
    accountQuery.data &&
    typeof accountQuery.data === "object" &&
    !Array.isArray(accountQuery.data)
      ? accountQuery.data
      : null;
  const workspaceState = useDesktopLocalWorkspaceState();
  const hideCredentials = workspaceState !== "remote";
  const [changeAccountOpen, setChangeAccountOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  return (
    <SettingsPage title={t(settingsMessages.general)} width="reading">
      <InterfaceLayoutSwitcher />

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
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-4 text-sm text-(--app-status-danger-text)">
          <p className="min-w-0 flex-1 [overflow-wrap:anywhere]" role="alert">
            {formatSafeUiError(
              accountQuery.error,
              t(teamHubErrorMessages.unavailable),
            )}
          </p>
          <Button
            loading={accountQuery.isFetching}
            onClick={() => void accountQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.tryAgain)}
          </Button>
        </div>
      ) : (
        <AccountProfileHero
          account={accountProfile}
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

      {layoutPolicy.showSettingsEngineeringTelemetry ? (
        <>
          <RestartRecoverySettings tenantId={tenantId} />

          <Suspense fallback={null}>
            <LazyDeveloperModeSettingsSection />
          </Suspense>
        </>
      ) : null}

      <BrowserPreferencesSettings actors={identity?.actors} />
      {!hideCredentials && changeAccountOpen && accountProfile ? (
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
          currentEmail={
            typeof accountProfile.email === "string" ? accountProfile.email : ""
          }
          isDefaultEmail={isDefaultLoginEmail(accountProfile.email)}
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

function atmospherePhaseLabel(
  phase: AtmospherePhase,
  t: ReturnType<typeof useT>,
): string {
  switch (phase) {
    case "dawn":
      return t(liveAtmosphereMessages.phaseDawn);
    case "noon":
      return t(liveAtmosphereMessages.phaseNoon);
    case "dusk":
      return t(liveAtmosphereMessages.phaseDusk);
    case "night":
      return t(liveAtmosphereMessages.phaseNight);
  }
}

function WorldRadioSyncButton({
  active,
  disabled,
  manualPhasePinned,
  onToggle,
  pausedByBlack,
}: {
  readonly active: boolean;
  readonly disabled: boolean;
  readonly manualPhasePinned: boolean;
  readonly onToggle: () => void;
  readonly pausedByBlack: boolean;
}) {
  const t = useT();
  return (
    <button
      aria-pressed={active}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        disabled
          ? "cursor-not-allowed border-border/60 bg-muted/45 text-muted-foreground/65"
          : active
            ? "border-foreground/85 bg-foreground text-background shadow-xs hover:bg-foreground/90"
            : "border-border bg-transparent text-muted-foreground hover:border-border-hover hover:bg-muted/50 hover:text-foreground",
      )}
      data-sync-state={
        pausedByBlack
          ? "paused-black"
          : manualPhasePinned
            ? "disabled-manual"
            : active
              ? "on"
              : "off"
      }
      data-testid="live-atmosphere-world-radio-sync"
      disabled={disabled}
      onClick={() => {
        if (!disabled) onToggle();
      }}
      title={
        pausedByBlack
          ? t(liveAtmosphereMessages.suppressedByBlack)
          : manualPhasePinned
            ? t(liveAtmosphereMessages.syncWorldRadioAutoOnlyHint)
            : t(liveAtmosphereMessages.syncWorldRadioHint)
      }
      type="button"
    >
      {active ? (
        <Icon icon={Tick02Icon} size={12} />
      ) : (
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            disabled
              ? "bg-muted-foreground/45"
              : "border border-current opacity-70",
          )}
        />
      )}
      <span>{t(liveAtmosphereMessages.syncWorldRadioLabel)}</span>
    </button>
  );
}

function LiveAtmosphereControls({
  atmosphere,
  manualPhasePinned,
  pausedByBlack,
  worldRadioSyncActive,
  worldRadioSyncDisabled,
}: {
  readonly atmosphere: ReturnType<typeof useLiveAtmosphere>;
  readonly manualPhasePinned: boolean;
  readonly pausedByBlack: boolean;
  readonly worldRadioSyncActive: boolean;
  readonly worldRadioSyncDisabled: boolean;
}) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        align="left"
        aria-label={t(liveAtmosphereMessages.phaseLabel)}
        disabled={pausedByBlack}
        onValueChange={(value) => {
          if (
            value === "auto" ||
            value === "dawn" ||
            value === "noon" ||
            value === "dusk" ||
            value === "night"
          ) {
            atmosphere.setPhaseOverride(value);
          }
        }}
        value={atmosphere.preferences.phaseOverride}
        variant="pill"
      >
        <SelectItem value="auto">
          {t(liveAtmosphereMessages.phaseAuto)}
        </SelectItem>
        <SelectItem value="dawn">
          {t(liveAtmosphereMessages.phaseDawn)}
        </SelectItem>
        <SelectItem value="noon">
          {t(liveAtmosphereMessages.phaseNoon)}
        </SelectItem>
        <SelectItem value="dusk">
          {t(liveAtmosphereMessages.phaseDusk)}
        </SelectItem>
        <SelectItem value="night">
          {t(liveAtmosphereMessages.phaseNight)}
        </SelectItem>
      </Select>
      {!manualPhasePinned ? (
        <Select
          align="left"
          aria-label={t(liveAtmosphereMessages.locationLabel)}
          disabled={pausedByBlack}
          onValueChange={(value) => {
            atmosphere.setCityId(value === "__local__" ? null : value);
          }}
          value={atmosphere.preferences.cityId ?? "__local__"}
          variant="pill"
        >
          <SelectItem value="__local__">
            {t(liveAtmosphereMessages.localClockOption)}
          </SelectItem>
          {OFFLINE_ATMOSPHERE_CITIES.map((city) => (
            <SelectItem key={city.id} value={city.id}>
              {`${offlineAtmosphereCityLabel(city, t)} · ${city.region}`}
            </SelectItem>
          ))}
        </Select>
      ) : null}
      <WorldRadioSyncButton
        active={worldRadioSyncActive}
        disabled={worldRadioSyncDisabled}
        manualPhasePinned={manualPhasePinned}
        onToggle={() =>
          atmosphere.setSyncWorldRadio(!atmosphere.preferences.syncWorldRadio)
        }
        pausedByBlack={pausedByBlack}
      />
    </div>
  );
}

function LiveAtmospherePreviewBar({
  phase,
  previewBadgeLabel,
  previewPrimaryText,
  previewState,
  syncNote,
}: {
  readonly phase: ReturnType<typeof useLiveAtmosphere>["phase"];
  readonly previewBadgeLabel: string;
  readonly previewPrimaryText: string;
  readonly previewState: "active" | "paused-black" | "off";
  readonly syncNote: string | null;
}) {
  const t = useT();
  return (
    <div
      aria-label={t(liveAtmosphereMessages.previewLabel)}
      className={cn(
        "relative overflow-hidden rounded-xl border transition-colors duration-300 motion-reduce:transition-none",
        previewState === "active"
          ? "border-border/85 bg-card"
          : "border-border/65 bg-muted/45",
      )}
      data-atmosphere-phase={phase}
      data-atmosphere-state={previewState}
      data-testid="live-atmosphere-preview-bar"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[2.5px]"
        style={
          previewState === "active"
            ? {
                backgroundImage:
                  "linear-gradient(90deg, rgb(var(--atmo-a) / 0.9) 0%, rgb(var(--atmo-b) / 0.78) 100%)",
              }
            : {
                backgroundColor: "hsl(var(--town-border))",
              }
        }
      />
      <div
        className="relative flex flex-col gap-1 px-3 py-2"
        style={
          previewState === "active"
            ? { backgroundImage: "var(--app-atmosphere-preview)" }
            : undefined
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full"
              style={{
                backgroundColor:
                  previewState === "active"
                    ? "var(--app-atmosphere-dot)"
                    : "hsl(var(--town-muted-foreground) / 0.4)",
              }}
            />
            <span className="truncate">{previewPrimaryText}</span>
          </span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium",
              previewState === "active"
                ? "border-foreground/15 bg-card/75 text-foreground"
                : "border-border/70 bg-card/50 text-muted-foreground",
            )}
          >
            {previewBadgeLabel}
          </span>
        </div>
        {syncNote ? (
          <p
            className="text-[11px] text-muted-foreground"
            data-testid="live-atmosphere-world-radio-note"
          >
            {syncNote}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function LiveAtmosphereSettingRow() {
  const t = useT();
  const atmosphere = useLiveAtmosphere();
  const phaseLabel = atmospherePhaseLabel(atmosphere.phase, t);
  const manualPhasePinned = atmosphere.preferences.phaseOverride !== "auto";
  const pausedByBlack = atmosphere.suppressedByBlackTheme;
  const worldRadioSyncDisabled = manualPhasePinned || pausedByBlack;
  const worldRadioSyncActive =
    !worldRadioSyncDisabled && atmosphere.preferences.syncWorldRadio;
  const previewState: "active" | "paused-black" | "off" = !atmosphere
    .preferences.enabled
    ? "off"
    : atmosphere.suppressedByBlackTheme
      ? "paused-black"
      : "active";
  const sourceCaption = atmosphere.suppressedByBlackTheme
    ? t(liveAtmosphereMessages.suppressedByBlack)
    : atmosphere.source === "world-radio" && atmosphere.worldRadioStation
      ? t(liveAtmosphereMessages.sourceWorldRadio, {
          city: atmosphere.worldRadioStation.city,
        })
      : atmosphere.source === "city" && atmosphere.activeCity
        ? `${offlineAtmosphereCityLabel(atmosphere.activeCity, t)} (${atmosphere.activeCity.region})`
        : atmosphere.source === "manual"
          ? t(liveAtmosphereMessages.sourceManual)
          : t(liveAtmosphereMessages.sourceLocal);
  const syncNote = !atmosphere.preferences.enabled
    ? null
    : manualPhasePinned
      ? t(liveAtmosphereMessages.syncWorldRadioAutoOnlyHint)
      : atmosphere.preferences.syncWorldRadio &&
          atmosphere.source !== "world-radio" &&
          !atmosphere.suppressedByBlackTheme
        ? t(liveAtmosphereMessages.syncWorldRadioActiveHint)
        : null;
  const previewBadgeLabel =
    previewState === "active"
      ? t(liveAtmosphereMessages.previewLiveBadge)
      : previewState === "paused-black"
        ? t(liveAtmosphereMessages.previewPausedBadge)
        : t(liveAtmosphereMessages.previewOffBadge);
  const previewPrimaryText =
    previewState === "off"
      ? t(liveAtmosphereMessages.previewOffCaption)
      : `${phaseLabel} · ${sourceCaption}`;

  return (
    <SettingRow
      data-testid="live-atmosphere-setting-row"
      description={
        <span className="flex flex-col gap-1">
          <span>{t(liveAtmosphereMessages.hint)}</span>
          <span className="text-[11px] text-muted-foreground">
            {t(liveAtmosphereMessages.offlineNotice)}
          </span>
        </span>
      }
      footer={
        <div className="mt-3 space-y-2.5">
          {atmosphere.preferences.enabled ? (
            <LiveAtmosphereControls
              atmosphere={atmosphere}
              manualPhasePinned={manualPhasePinned}
              pausedByBlack={pausedByBlack}
              worldRadioSyncActive={worldRadioSyncActive}
              worldRadioSyncDisabled={worldRadioSyncDisabled}
            />
          ) : null}
          <LiveAtmospherePreviewBar
            phase={atmosphere.phase}
            previewBadgeLabel={previewBadgeLabel}
            previewPrimaryText={previewPrimaryText}
            previewState={previewState}
            syncNote={syncNote}
          />
        </div>
      }
      label={
        <span className="inline-flex items-center gap-2">
          <span
            aria-hidden="true"
            className="size-2 rounded-full"
            style={{
              backgroundColor: atmosphere.effectiveEnabled
                ? "var(--app-atmosphere-dot)"
                : "hsl(var(--town-muted-foreground) / 0.35)",
            }}
          />
          <span>{t(liveAtmosphereMessages.title)}</span>
        </span>
      }
    >
      <input
        aria-label={t(liveAtmosphereMessages.toggleLabel)}
        checked={atmosphere.effectiveEnabled}
        className={cn(
          "agent-connector-switch",
          pausedByBlack && "cursor-not-allowed opacity-50",
        )}
        data-atmosphere-state={previewState}
        data-testid="live-atmosphere-toggle"
        disabled={pausedByBlack}
        onChange={(event) => {
          if (pausedByBlack) return;
          atmosphere.setEnabled(event.target.checked);
        }}
        role="switch"
        type="checkbox"
      />
    </SettingRow>
  );
}
