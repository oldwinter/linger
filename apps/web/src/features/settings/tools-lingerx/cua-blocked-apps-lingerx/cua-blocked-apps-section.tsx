import {
  Add01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Download04Icon,
  InformationCircleIcon,
  LaptopIcon,
  LockIcon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import {
  desktopPointChat,
  invokeBridge,
  isDesktopShell,
  type DesktopPointChatPrivacyExclusion,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { cuaBlockedAppsMessages as m } from "./cua-blocked-apps.messages";
import {
  blockedAppDedupKey,
  hasBlockedAppEntry,
  inferManualBlockedAppInput,
  mapPrivacyExclusionsToBlockedInputs,
  MAX_CUA_BLOCKED_APP_ENTRIES,
  MAX_CUA_BLOCKED_APP_PATTERN_LEN,
  mergeBlockedAppInputs,
  normalizeCuaBlockedAppEntries,
  normalizeRunningCuaApps,
  presetsForPlatform,
  toUserEntryInputs,
  type ComputerPlatform,
} from "./cua-blocked-apps-presets";
import {
  cuaBlockedAppsQueryKey,
  cuaBlockedAppsQueryOptions,
  cuaRunningAppsQueryOptions,
  saveCuaBlockedApps,
  type CuaBlockedAppEntry,
  type CuaBlockedAppInput,
  type CuaBlockedAppSource,
  type LocalCuaBlockedAppsView,
} from "./cua-blocked-apps-queries";

export interface CuaBlockedAppsSectionProps {
  readonly tenantId: string;
  readonly computerId: string;
  readonly platform?: ComputerPlatform;
  readonly isOnline: boolean;
  readonly isLocalDesktopComputer?: boolean;
}

function sourceLabelMessage(source: CuaBlockedAppSource) {
  switch (source) {
    case "preset":
      return m.sourcePreset;
    case "picker":
      return m.sourcePicker;
    case "imported_privacy_shield":
      return m.sourceImportedPrivacyShield;
    default:
      return m.sourceCustom;
  }
}

export function CuaBlockedAppsSection({
  tenantId,
  computerId,
  platform,
  isOnline,
  isLocalDesktopComputer = false,
}: CuaBlockedAppsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const manualInputId = useId();
  const inDesktop = isDesktopShell();

  const [pickerOpen, setPickerOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualValue, setManualValue] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [previewInterceptApp, setPreviewInterceptApp] = useState<string | null>(
    null,
  );
  const [privacyExclusions, setPrivacyExclusions] = useState<
    readonly DesktopPointChatPrivacyExclusion[]
  >([]);

  const scopeKey = `${tenantId}\0${computerId}`;
  const activeScopeRef = useRef(scopeKey);
  // Synchronous in-flight guard blocks same-tick double-clicks before React commits isPending.
  const writeInFlightRef = useRef(false);

  // Reset transient UI drawers/notices and write lock when switching to another computer.
  useEffect(() => {
    activeScopeRef.current = scopeKey;
    writeInFlightRef.current = false;
    setPickerOpen(false);
    setManualOpen(false);
    setManualValue("");
    setManualError(null);
    setStatusNotice(null);
    setSaveError(null);
    setPreviewInterceptApp(null);
    return () => {
      writeInFlightRef.current = false;
    };
  }, [scopeKey]);

  // Read-only lookup of Desktop Point & Chat Privacy Shield exclusions for
  // optional one-way import; never mutates the original Point & Chat rules.
  useEffect(() => {
    if (!inDesktop || !isLocalDesktopComputer) {
      setPrivacyExclusions([]);
      return;
    }
    const bridge = desktopPointChat();
    if (!bridge) {
      setPrivacyExclusions([]);
      return;
    }
    let active = true;
    void invokeBridge(() => bridge.getSettings())
      .then((res) => {
        if (!active) return;
        const list = Array.isArray(res?.settings?.privacyExclusions)
          ? res.settings.privacyExclusions
          : [];
        setPrivacyExclusions(list);
      })
      .catch(() => {
        if (active) setPrivacyExclusions([]);
      });
    return () => {
      active = false;
    };
  }, [inDesktop, isLocalDesktopComputer]);

  const blockedQuery = useQuery({
    ...cuaBlockedAppsQueryOptions(client, tenantId, computerId),
    enabled: Boolean(computerId && isOnline),
  });

  const runningQuery = useQuery({
    ...cuaRunningAppsQueryOptions(client, tenantId, computerId),
    enabled: Boolean(computerId && isOnline && pickerOpen),
  });

  const saveMutation = useMutation({
    mutationFn: (vars: {
      readonly tenantId: string;
      readonly computerId: string;
      readonly entries: readonly CuaBlockedAppInput[];
    }) =>
      saveCuaBlockedApps(client, vars.tenantId, vars.computerId, vars.entries),
    onMutate: () => {
      setSaveError(null);
    },
    onSuccess: (updated: LocalCuaBlockedAppsView, vars) => {
      queryClient.setQueryData(
        cuaBlockedAppsQueryKey(vars.tenantId, vars.computerId),
        updated,
      );
    },
    onError: (_error, vars) => {
      if (activeScopeRef.current === `${vars.tenantId}\0${vars.computerId}`) {
        setSaveError(t(m.saveError));
      }
    },
  });

  const data = blockedQuery.data;
  const unsupported = Boolean(data?.unsupported);
  const effectiveOnline = Boolean(isOnline && (data ? data.online : true));
  const failClosed = Boolean(data?.fail_closed);
  const systemEntries: readonly CuaBlockedAppEntry[] = useMemo(
    () => normalizeCuaBlockedAppEntries(data?.system_entries, "system"),
    [data?.system_entries],
  );
  const userEntries: readonly CuaBlockedAppEntry[] = useMemo(
    () => normalizeCuaBlockedAppEntries(data?.entries, "custom"),
    [data?.entries],
  );
  const runningApps = useMemo(
    () => normalizeRunningCuaApps(runningQuery.data?.apps),
    [runningQuery.data?.apps],
  );

  const interactive = Boolean(
    effectiveOnline &&
    !unsupported &&
    !blockedQuery.isPending &&
    !blockedQuery.isError &&
    !saveMutation.isPending,
  );
  const atLimit = userEntries.length >= MAX_CUA_BLOCKED_APP_ENTRIES;

  const presets = useMemo(() => presetsForPlatform(platform), [platform]);
  const importablePrivacyShieldInputs = useMemo(
    () => mapPrivacyExclusionsToBlockedInputs(privacyExclusions, platform),
    [privacyExclusions, platform],
  );

  async function executeSave(
    entries: readonly CuaBlockedAppInput[],
    onSaved?: () => void,
  ): Promise<void> {
    if (writeInFlightRef.current || saveMutation.isPending) return;
    const expectedScope = scopeKey;
    if (activeScopeRef.current !== expectedScope) return;
    writeInFlightRef.current = true;
    try {
      await saveMutation.mutateAsync({
        computerId,
        entries,
        tenantId,
      });
      if (activeScopeRef.current === expectedScope) {
        onSaved?.();
      }
    } catch {
      // Failure banner is handled in saveMutation.onError for the active scope.
    } finally {
      if (activeScopeRef.current === expectedScope) {
        writeInFlightRef.current = false;
      }
    }
  }

  function commitAdditions(
    additions: readonly CuaBlockedAppInput[],
    onCommitted?: (result: {
      readonly addedCount: number;
      readonly duplicateCount: number;
    }) => void,
  ) {
    if (!interactive || writeInFlightRef.current) return;
    const { merged, addedCount, duplicateCount } = mergeBlockedAppInputs(
      userEntries,
      additions,
    );
    if (addedCount === 0) {
      onCommitted?.({ addedCount: 0, duplicateCount });
      return;
    }
    if (merged.length > MAX_CUA_BLOCKED_APP_ENTRIES) {
      setManualError(t(m.manualMaxLimitNotice));
      return;
    }
    setStatusNotice(null);
    setManualError(null);
    void executeSave(merged, () => {
      onCommitted?.({ addedCount, duplicateCount });
    });
  }

  function handleRemoveEntry(targetId: string) {
    if (!interactive || writeInFlightRef.current) return;
    const removed = userEntries.find((entry) => entry.id === targetId);
    const remaining = toUserEntryInputs(
      userEntries.filter((entry) => entry.id !== targetId),
    );
    setStatusNotice(null);
    void executeSave(remaining, () => {
      if (removed && previewInterceptApp === removed.label) {
        setPreviewInterceptApp(null);
      }
    });
  }

  function handleRecover() {
    if (
      !effectiveOnline ||
      unsupported ||
      writeInFlightRef.current ||
      saveMutation.isPending
    ) {
      return;
    }
    setStatusNotice(null);
    void executeSave(toUserEntryInputs(userEntries));
  }

  function handleManualSubmit() {
    if (!interactive || writeInFlightRef.current) return;
    const parsed = inferManualBlockedAppInput(manualValue, platform, "custom");
    if (!parsed.ok) {
      setManualError(
        parsed.reason === "empty"
          ? t(m.manualValidationEmpty)
          : parsed.reason === "too_long"
            ? t(m.manualValidationTooLong)
            : t(m.manualValidationInvalid),
      );
      return;
    }
    if (
      hasBlockedAppEntry(
        userEntries,
        parsed.entry.match_kind,
        parsed.entry.pattern,
      )
    ) {
      setManualError(t(m.manualDuplicateNotice));
      return;
    }
    commitAdditions([parsed.entry], ({ addedCount }) => {
      if (addedCount > 0) {
        setManualValue("");
        setManualError(null);
      }
    });
  }

  function handleImportPrivacyShield() {
    if (
      !interactive ||
      writeInFlightRef.current ||
      importablePrivacyShieldInputs.length === 0
    ) {
      return;
    }
    commitAdditions(importablePrivacyShieldInputs, ({ addedCount }) => {
      if (addedCount === 0) {
        setStatusNotice(t(m.importPrivacyShieldAllCovered));
      } else {
        setStatusNotice(t(m.importPrivacyShieldDone, { count: addedCount }));
      }
    });
  }

  return (
    <div data-testid="cua-blocked-apps-section">
      <SettingsSection
        description={t(m.sectionDescription)}
        title={t(m.sectionTitle)}
      >
        <SettingsCard>
          {!effectiveOnline ? (
            <div
              className="flex items-start gap-2.5 px-4 py-4 text-xs leading-5 text-muted-foreground"
              data-testid="cua-blocked-apps-offline"
              role="status"
            >
              <Icon
                className="mt-0.5 shrink-0"
                icon={InformationCircleIcon}
                size={15}
              />
              <span>{t(m.offlineNotice)}</span>
            </div>
          ) : blockedQuery.isPending ? (
            <p
              className="px-4 py-4 text-xs text-muted-foreground"
              data-testid="cua-blocked-apps-loading"
              role="status"
            >
              {t(m.loadingStatus)}
            </p>
          ) : blockedQuery.isError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
              data-testid="cua-blocked-apps-error"
              role="alert"
            >
              <p className="text-xs text-app-danger">{t(m.loadError)}</p>
              <Button
                onClick={() => void blockedQuery.refetch()}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={RefreshIcon} size={14} />
                {t(commonMessages.retry)}
              </Button>
            </div>
          ) : unsupported ? (
            <div
              className="flex items-start gap-2.5 px-4 py-4 text-xs leading-5 text-muted-foreground"
              data-testid="cua-blocked-apps-unsupported"
              role="status"
            >
              <Icon
                className="mt-0.5 shrink-0"
                icon={InformationCircleIcon}
                size={15}
              />
              <span>{t(m.unsupportedNotice)}</span>
            </div>
          ) : (
            <>
              {failClosed ? (
                <div
                  className="flex flex-wrap items-start justify-between gap-3 bg-(--app-status-warning-surface)/75 px-4 py-3.5"
                  data-testid="cua-blocked-apps-fail-closed"
                  role="alert"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <Icon
                      className="mt-0.5 shrink-0 text-(--app-status-warning-text)"
                      icon={Alert02Icon}
                      size={16}
                    />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-foreground">
                        {t(m.failClosedTitle)}
                      </p>
                      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                        {t(m.failClosedDescription)}
                      </p>
                    </div>
                  </div>
                  <Button
                    data-testid="cua-blocked-apps-recover-btn"
                    data-voice-risk="confirm"
                    disabled={saveMutation.isPending}
                    onClick={handleRecover}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    {t(m.failClosedRecoverAction)}
                  </Button>
                </div>
              ) : null}

              {systemEntries.length > 0 ? (
                <div
                  className="px-4 py-3.5"
                  data-testid="cua-blocked-apps-system-section"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Icon
                        className="shrink-0 text-foreground/75"
                        icon={LockIcon}
                        size={14}
                      />
                      <span className="text-xs font-medium text-foreground">
                        {t(m.systemProtectedHeading)}
                      </span>
                    </div>
                    <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                      {t(m.systemProtectedBadge)}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    {t(m.systemProtectedHint)}
                  </p>
                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    {systemEntries.map((entry) => (
                      <span
                        className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border/80 bg-muted/45 px-2.5 py-1 text-xs text-foreground/85"
                        data-testid={`cua-blocked-system-badge-${entry.id}`}
                        key={entry.id}
                      >
                        <Icon
                          className="shrink-0 text-muted-foreground"
                          icon={Shield01Icon}
                          size={12}
                        />
                        <span className="truncate">{entry.label}</span>
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              <div
                className="px-4 py-3.5"
                data-testid="cua-blocked-apps-user-list"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {t(m.userListHeading)}
                  </span>
                  {userEntries.length > 0 ? (
                    <span className="text-xs text-muted-foreground">
                      {userEntries.length} / {MAX_CUA_BLOCKED_APP_ENTRIES}
                    </span>
                  ) : null}
                </div>

                {userEntries.length === 0 ? (
                  <p
                    className="mt-2 text-xs leading-5 text-muted-foreground"
                    data-testid="cua-blocked-apps-empty"
                  >
                    {t(m.userListEmpty)}
                  </p>
                ) : (
                  <ul className="mt-2.5 divide-y divide-border/70 rounded-xl border border-border/75 bg-background/50">
                    {userEntries.map((entry) => (
                      <li
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
                        data-testid={`cua-blocked-row-${entry.id}`}
                        key={entry.id}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                            <Icon icon={Shield01Icon} size={14} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-sm font-medium text-foreground">
                                {entry.label}
                              </span>
                              <span className="inline-flex shrink-0 items-center rounded-md bg-muted/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                                {t(sourceLabelMessage(entry.source))}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            data-testid={`cua-blocked-test-receipt-${entry.id}`}
                            data-voice-risk="confirm"
                            disabled={!interactive}
                            onClick={() => setPreviewInterceptApp(entry.label)}
                            size="compact"
                            tone="ghost"
                            type="button"
                          >
                            {t(m.testReceiptAction)}
                          </Button>
                          <Button
                            aria-label={t(m.removeAppAria, {
                              app: entry.label,
                            })}
                            data-testid={`cua-blocked-remove-${entry.id}`}
                            data-voice-risk="never"
                            disabled={!interactive}
                            onClick={() => handleRemoveEntry(entry.id)}
                            size="compact"
                            tone="ghost"
                            type="button"
                          >
                            {t(m.removeAction)}
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                {previewInterceptApp ? (
                  <div
                    className="mt-3 flex flex-wrap items-start justify-between gap-2.5 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface)/70 px-3.5 py-3"
                    data-testid="cua-blocked-intercept-receipt"
                    role="status"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <Icon
                        className="mt-0.5 shrink-0 text-(--app-status-warning-text)"
                        icon={Shield01Icon}
                        size={15}
                      />
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-foreground">
                          {t(m.interceptReceiptTitle)}
                        </p>
                        <p className="mt-0.5 break-words text-xs leading-5 text-foreground/90">
                          {t(m.interceptReceiptMessage, {
                            app: previewInterceptApp,
                          })}
                        </p>
                      </div>
                    </div>
                    <Button
                      aria-label={t(m.testReceiptDismiss)}
                      data-testid="cua-blocked-intercept-dismiss"
                      data-voice-close=""
                      onClick={() => setPreviewInterceptApp(null)}
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={13} />
                    </Button>
                  </div>
                ) : null}
              </div>

              <div
                className="px-4 py-3.5"
                data-testid="cua-blocked-apps-presets"
              >
                <div className="text-xs font-medium text-foreground">
                  {t(m.presetsHeading)}
                </div>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {presets.map((preset) => {
                    const alreadyAdded = hasBlockedAppEntry(
                      userEntries,
                      preset.matchKind,
                      preset.pattern,
                    );
                    return (
                      <button
                        className={cn(
                          "inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-55 motion-reduce:transition-none",
                          alreadyAdded
                            ? "border-border bg-muted/70 text-muted-foreground"
                            : "border-border bg-card text-foreground hover:border-foreground/25 hover:bg-muted/60",
                        )}
                        data-testid={`cua-blocked-preset-${preset.key}`}
                        data-voice-risk="confirm"
                        disabled={!interactive || alreadyAdded || atLimit}
                        key={preset.id}
                        onClick={() =>
                          commitAdditions([
                            {
                              id: preset.id,
                              label: preset.label,
                              match_kind: preset.matchKind,
                              pattern: preset.pattern,
                              source: "preset",
                            },
                          ])
                        }
                        type="button"
                      >
                        <Icon
                          className="shrink-0"
                          icon={
                            alreadyAdded ? CheckmarkCircle02Icon : Add01Icon
                          }
                          size={13}
                        />
                        <span className="truncate">{preset.label}</span>
                        {alreadyAdded ? (
                          <span className="text-[11px] text-muted-foreground">
                            · {t(m.presetAddedBadge)}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="px-4 py-3.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    data-testid="cua-blocked-open-picker"
                    disabled={!interactive || atLimit}
                    onClick={() => {
                      setPickerOpen((open) => !open);
                      setStatusNotice(null);
                    }}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon icon={LaptopIcon} size={14} />
                    {t(m.chooseRunningAction)}
                  </Button>

                  <Button
                    data-testid="cua-blocked-toggle-manual"
                    data-voice-risk="never"
                    disabled={!interactive}
                    onClick={() => {
                      setManualOpen((open) => !open);
                      setManualError(null);
                    }}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    <Icon
                      icon={manualOpen ? ArrowUp01Icon : ArrowDown01Icon}
                      size={14}
                    />
                    {manualOpen
                      ? t(m.manualToggleClose)
                      : t(m.manualToggleOpen)}
                  </Button>

                  {inDesktop &&
                  isLocalDesktopComputer &&
                  importablePrivacyShieldInputs.length > 0 ? (
                    <Button
                      data-testid="cua-blocked-import-privacy-shield"
                      data-voice-risk="confirm"
                      disabled={!interactive || atLimit}
                      onClick={handleImportPrivacyShield}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon icon={Download04Icon} size={14} />
                      {t(m.importPrivacyShieldAction, {
                        count: importablePrivacyShieldInputs.length,
                      })}
                    </Button>
                  ) : null}
                </div>

                {pickerOpen ? (
                  <div
                    className="mt-3 rounded-xl border border-border/80 bg-muted/30 p-3"
                    data-testid="cua-blocked-picker-panel"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-foreground">
                          {t(m.runningPickerHeading)}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
                          {t(m.runningPickerHint)}
                        </p>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          data-testid="cua-blocked-picker-refresh"
                          disabled={runningQuery.isFetching}
                          onClick={() => void runningQuery.refetch()}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          <Icon icon={RefreshIcon} size={13} />
                          {t(m.runningPickerRefresh)}
                        </Button>
                        <Button
                          data-testid="cua-blocked-picker-close"
                          data-voice-close=""
                          onClick={() => setPickerOpen(false)}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          {t(m.runningPickerClose)}
                        </Button>
                      </div>
                    </div>

                    {runningQuery.isPending ? (
                      <p
                        className="mt-2.5 text-xs text-muted-foreground"
                        role="status"
                      >
                        {t(m.runningPickerLoading)}
                      </p>
                    ) : runningQuery.isError ? (
                      <p
                        className="mt-2.5 text-xs text-app-danger"
                        role="alert"
                      >
                        {t(m.runningPickerError)}
                      </p>
                    ) : !runningQuery.data || runningApps.length === 0 ? (
                      <p className="mt-2.5 text-xs text-muted-foreground">
                        {t(m.runningPickerEmpty)}
                      </p>
                    ) : (
                      <ul
                        className="mt-2.5 divide-y divide-border/60 rounded-lg border border-border/70 bg-card"
                        data-testid="cua-blocked-picker-list"
                      >
                        {runningApps.map((app) => {
                          const key = blockedAppDedupKey(
                            app.match_kind,
                            app.pattern,
                          );
                          const alreadyAdded = hasBlockedAppEntry(
                            userEntries,
                            app.match_kind,
                            app.pattern,
                          );
                          const slug = app.pattern.toLowerCase();
                          return (
                            <li
                              className="flex items-center justify-between gap-2 px-3 py-2"
                              key={key}
                            >
                              <span className="truncate text-xs font-medium text-foreground">
                                {app.label}
                              </span>
                              {alreadyAdded ? (
                                <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
                                  <Icon
                                    icon={CheckmarkCircle02Icon}
                                    size={12}
                                  />
                                  {t(m.presetAddedBadge)}
                                </span>
                              ) : (
                                <Button
                                  data-testid={`cua-blocked-picker-add-${slug}`}
                                  data-voice-risk="confirm"
                                  disabled={!interactive || atLimit}
                                  onClick={() =>
                                    commitAdditions([
                                      {
                                        label: app.label,
                                        match_kind: app.match_kind,
                                        pattern: app.pattern,
                                        source: "picker",
                                      },
                                    ])
                                  }
                                  size="compact"
                                  tone="secondary"
                                  type="button"
                                >
                                  <Icon icon={Add01Icon} size={12} />
                                  {t(m.runningPickerAddAction)}
                                </Button>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                ) : null}

                {manualOpen ? (
                  <div
                    className="mt-3 rounded-xl border border-border/80 bg-muted/25 p-3"
                    data-testid="cua-blocked-manual-panel"
                  >
                    <label
                      className="block text-xs font-medium text-foreground"
                      htmlFor={manualInputId}
                    >
                      {t(m.manualInputLabel)}
                    </label>
                    <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
                      <input
                        className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm text-foreground placeholder:text-app-placeholder outline-none focus-visible:border-foreground/70 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                        data-testid="cua-blocked-manual-input"
                        disabled={!interactive || atLimit}
                        id={manualInputId}
                        maxLength={MAX_CUA_BLOCKED_APP_PATTERN_LEN}
                        onChange={(ev) => {
                          setManualValue(ev.target.value);
                          if (manualError) setManualError(null);
                        }}
                        onKeyDown={(ev) => {
                          if (
                            ev.nativeEvent.isComposing ||
                            ev.keyCode === 229 ||
                            ev.repeat
                          ) {
                            return;
                          }
                          if (ev.key === "Enter") {
                            ev.preventDefault();
                            handleManualSubmit();
                          }
                        }}
                        placeholder={t(m.manualInputPlaceholder)}
                        type="text"
                        value={manualValue}
                      />
                      <Button
                        data-testid="cua-blocked-manual-submit"
                        data-voice-risk="confirm"
                        disabled={!interactive || atLimit}
                        onClick={handleManualSubmit}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        <Icon icon={Add01Icon} size={14} />
                        {t(m.manualAddAction)}
                      </Button>
                    </div>
                    <p className="mt-2 text-[11px] leading-4 text-muted-foreground">
                      {t(m.manualHelperExamples)}
                    </p>
                    {manualError ? (
                      <p
                        className="mt-1.5 text-xs text-app-danger"
                        data-testid="cua-blocked-manual-error"
                        role="alert"
                      >
                        {manualError}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {statusNotice ? (
                  <p
                    className="mt-2.5 text-xs text-muted-foreground"
                    data-testid="cua-blocked-status-notice"
                    role="status"
                  >
                    {statusNotice}
                  </p>
                ) : null}

                {saveError ? (
                  <p
                    className="mt-2.5 text-xs text-app-danger"
                    data-testid="cua-blocked-save-error"
                    role="alert"
                  >
                    {saveError}
                  </p>
                ) : null}
              </div>
            </>
          )}
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
