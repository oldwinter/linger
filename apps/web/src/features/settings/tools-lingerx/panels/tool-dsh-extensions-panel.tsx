import "@/app/library-surface.css";
import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  CloudDownloadIcon,
  Delete02Icon,
  PlusSignIcon,
  PuzzleIcon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { externalConnectionsQueryOptions } from "@/features/apps/connected-apps-queries";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import { ComputerPicker } from "@/features/local-models/computer-picker";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { dshExtensionsMessages as dm } from "../dsh-extensions.messages";
import {
  allocateDshExtensionsGeneration,
  extractDshErrorCode,
  installLocalComputerDshExtension,
  localDshExtensionsQueryKey,
  localDshExtensionsQueryOptions,
  pickLocalizedExtensionText,
  probeLocalComputerDshExtensions,
  refreshLocalComputerDshMarket,
  toggleLocalComputerDshExtension,
  uninstallLocalComputerDshExtension,
  type LocalDshExtensionEntry,
  type LocalDshExtensionsView,
} from "../dsh-extensions-queries";
import { ToolPanelShell } from "./tool-panel-shell";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];

type ExtensionPillTone = "success" | "warning" | "danger" | "neutral" | "info";

function ExtensionPill({
  children,
  tone = "neutral",
}: {
  readonly children: React.ReactNode;
  readonly tone?: ExtensionPillTone;
}) {
  if (tone === "warning" || tone === "danger" || tone === "neutral") {
    return <SettingsStatusBadge tone={tone}>{children}</SettingsStatusBadge>;
  }
  return (
    <span
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 text-xs font-medium",
        tone === "success"
          ? "bg-(--app-status-success-surface) text-app-success"
          : "bg-(--app-status-info-surface,var(--muted)) text-app-info",
      )}
    >
      {children}
    </span>
  );
}

function formatDshError(error: unknown, t: Translate): string {
  const code = extractDshErrorCode(error);
  switch (code) {
    case "AIRGAP_BLOCKED":
      return t(dm.errorAirgapBlocked);
    case "PACKAGE_MANAGER_MISSING":
      return t(dm.errorPackageManagerMissing);
    case "INVALID_PACKAGE_SPEC":
      return t(dm.errorInvalidSpec);
    case "CONFIRMATION_REQUIRED":
      return t(dm.errorConfirmationRequired);
    case "INCOMPATIBLE_RUNTIME":
      return t(dm.errorIncompatibleRuntime);
    case "UNSUPPORTED_PLATFORM":
      return t(dm.errorUnsupportedPlatform);
    case "MANIFEST_VERSION_INVALID":
      return t(dm.errorManifestInvalid);
    case "BUILD_SCRIPTS_BLOCKED":
      return t(dm.errorBuildScriptsBlocked);
    case "PROTECTED_BUNDLE":
      return t(dm.errorProtectedBundle);
    case "INVALID_MARKET_INDEX":
      return t(dm.errorInvalidMarketIndex);
    case "EXTENSION_NOT_INSTALLED":
      return t(dm.errorNotInstalled);
    case "LOCAL_COMPUTER_OFFLINE":
      return t(dm.errorOffline);
    default:
      return t(dm.errorGeneric);
  }
}

function overlapServiceLabel(hint: string, t: Translate): string {
  switch (hint) {
    case "feishu":
      return t(dm.overlapServiceFeishu);
    case "dingtalk":
      return t(dm.overlapServiceDingtalk);
    case "wecom":
      return t(dm.overlapServiceWecom);
    case "notion":
      return t(dm.overlapServiceNotion);
    case "linear":
      return t(dm.overlapServiceLinear);
    default:
      return hint;
  }
}

function statusBadgeProps(
  entry: LocalDshExtensionEntry,
  isPendingForEntry: boolean,
  t: Translate,
): {
  readonly label: string;
  readonly tone: ExtensionPillTone;
} {
  if (isPendingForEntry || entry.status === "checking") {
    return { label: t(dm.statusChecking), tone: "info" };
  }
  switch (entry.status) {
    case "enabled":
      return { label: t(dm.statusEnabled), tone: "success" };
    case "rolled_back":
      return { label: t(dm.statusRolledBack), tone: "warning" };
    case "incompatible":
      return { label: t(dm.statusIncompatible), tone: "danger" };
    case "not_installed":
      return { label: t(dm.statusNotInstalled), tone: "neutral" };
    default:
      return { label: t(dm.statusDisabled), tone: "neutral" };
  }
}

export function ToolDshExtensionsPanel() {
  const { language, t } = useTranslation();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const dialogFormId = useId();

  const queryComputerId = searchParams.get("computer")?.trim() || undefined;
  const activeComputer = useActiveComputer({
    queryComputerId,
    onSelectQueryComputer: (nextId) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("computer", nextId);
          return next;
        },
        { replace: true },
      );
    },
  });

  const computer = activeComputer.selectedComputer;
  const computerId = activeComputer.computerId ?? "";
  const isOnline = computer?.status === "online";
  const computersHref = `/t/${encodeURIComponent(tenantId)}/settings/computers`;

  // Globally unique cross-mount connection generation guard so switching
  // computers or disconnecting/reconnecting never allows a stale in-flight
  // mutation callback to overwrite or roll back newer state.
  const scopeKey = `${tenantId}\0${computerId}\0${isOnline ? "1" : "0"}`;
  const [scopeGen, setScopeGen] = useState(() => ({
    gen: allocateDshExtensionsGeneration(),
    scopeKey,
  }));
  const connectionGen =
    scopeGen.scopeKey === scopeKey
      ? scopeGen.gen
      : allocateDshExtensionsGeneration();
  if (scopeGen.scopeKey !== scopeKey) {
    setScopeGen({ gen: connectionGen, scopeKey });
  }
  const activeGenRef = useRef<number | null>(connectionGen);

  const [actionError, setActionError] = useState<string | null>(null);
  const [rollbackNotice, setRollbackNotice] = useState<{
    readonly diagnostic?: string;
    readonly title: string;
  } | null>(null);
  const [probeBanner, setProbeBanner] = useState<{
    readonly durationMs?: number;
    readonly passed: boolean;
  } | null>(null);
  const [pendingPackage, setPendingPackage] = useState<string | null>(null);

  // Advanced install modal state
  const [installModalOpen, setInstallModalOpen] = useState(false);
  const [installSpec, setInstallSpec] = useState("");
  const [installSource, setInstallSource] = useState<"npm" | "git">("npm");
  const [confirmRisks, setConfirmRisks] = useState(false);
  const [approveBuildScripts, setApproveBuildScripts] = useState(false);
  const [installModalError, setInstallModalError] = useState<string | null>(
    null,
  );

  // Online catalog refresh state
  const [catalogUrl, setCatalogUrl] = useState("");
  const [catalogNotice, setCatalogNotice] = useState<string | null>(null);

  // Uninstall confirm dialog state
  const [pendingUninstall, setPendingUninstall] =
    useState<LocalDshExtensionEntry | null>(null);

  const activeQueryKey = localDshExtensionsQueryKey(
    tenantId,
    computerId,
    connectionGen,
  );

  const extensionsQuery = useQuery({
    ...localDshExtensionsQueryOptions(
      client.api,
      tenantId,
      computerId,
      connectionGen,
    ),
    enabled: Boolean(tenantId && computerId && isOnline),
  });

  // Live LingerX native IM Channels + External Connectors for overlap detection.
  const channelsQuery = useQuery({
    queryFn: () => teamHubData(client.api.GET("/v0/channels")),
    queryKey: ["teamhub", "im-channels"] as const,
    retry: false,
    staleTime: 30_000,
  });

  const externalConnectionsQuery = useQuery({
    ...externalConnectionsQueryOptions(client),
    staleTime: 30_000,
  });

  useEffect(() => {
    activeGenRef.current = connectionGen;
    if (tenantId && computerId && !isOnline) {
      const prefixKey = localDshExtensionsQueryKey(tenantId, computerId);
      queryClient.removeQueries({ queryKey: prefixKey });
    }
    setActionError(null);
    setRollbackNotice(null);
    setProbeBanner(null);
    setPendingPackage(null);
    setCatalogNotice(null);
    return () => {
      activeGenRef.current = null;
    };
  }, [computerId, connectionGen, isOnline, queryClient, tenantId]);

  const activeChannelProviders = useMemo(() => {
    const set = new Set<string>();
    const bindings = channelsQuery.data?.bindings;
    if (Array.isArray(bindings)) {
      for (const b of bindings as readonly IMChannelBinding[]) {
        if (b && b.enabled && typeof b.provider === "string") {
          set.add(b.provider.trim().toLowerCase());
        }
      }
    }
    return set;
  }, [channelsQuery.data?.bindings]);

  const activeExternalProviders = useMemo(() => {
    const set = new Set<string>();
    const connections = externalConnectionsQuery.data?.connections;
    if (Array.isArray(connections)) {
      for (const conn of connections) {
        if (
          conn &&
          conn.status === "active" &&
          typeof conn.provider === "string"
        ) {
          set.add(conn.provider.trim().toLowerCase());
        }
      }
    }
    return set;
  }, [externalConnectionsQuery.data?.connections]);

  const applyUpdatedSnapshot = (
    gen: number,
    key: readonly unknown[],
    snapshot?: LocalDshExtensionsView,
  ) => {
    if (activeGenRef.current !== gen) return;
    if (snapshot) {
      queryClient.setQueryData<LocalDshExtensionsView>(key, snapshot);
    }
    void queryClient.invalidateQueries({
      queryKey: localDshExtensionsQueryKey(tenantId, computerId),
      exact: true,
    });
  };

  const toggleMutation = useMutation({
    mutationFn: (vars: {
      readonly enabled: boolean;
      readonly gen: number;
      readonly key: readonly unknown[];
      readonly packageName: string;
      readonly title: string;
    }) =>
      toggleLocalComputerDshExtension(client.api, tenantId, computerId, {
        enabled: vars.enabled,
        package_name: vars.packageName,
      }),
    onMutate: (vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setActionError(null);
      setRollbackNotice(null);
      setPendingPackage(vars.packageName);
    },
    onSuccess: (res, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      applyUpdatedSnapshot(vars.gen, vars.key, res.snapshot);
      if (res.rolled_back) {
        setRollbackNotice({
          diagnostic: res.diagnostic,
          title: vars.title,
        });
      }
    },
    onError: (err, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setActionError(formatDshError(err, t));
    },
    onSettled: (_data, _err, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setPendingPackage((cur) => (cur === vars.packageName ? null : cur));
    },
  });

  const installMutation = useMutation({
    mutationFn: (vars: {
      readonly approveBuildScripts?: boolean;
      readonly confirmRisks?: boolean;
      readonly fromModal: boolean;
      readonly gen: number;
      readonly key: readonly unknown[];
      readonly packageName?: string;
      readonly sourceType: "official" | "npm" | "git";
      readonly spec?: string;
      readonly title: string;
    }) =>
      installLocalComputerDshExtension(client.api, tenantId, computerId, {
        ...(vars.packageName ? { package_name: vars.packageName } : {}),
        ...(vars.spec ? { spec: vars.spec } : {}),
        source_type: vars.sourceType,
        ...(vars.confirmRisks ? { confirm_risks: true } : {}),
        ...(vars.approveBuildScripts ? { approve_build_scripts: true } : {}),
      }),
    onMutate: (vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setActionError(null);
      setInstallModalError(null);
      setRollbackNotice(null);
      setPendingPackage(vars.packageName ?? vars.spec ?? "__install__");
    },
    onSuccess: (res, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      applyUpdatedSnapshot(vars.gen, vars.key, res.snapshot);
      if (vars.fromModal) {
        setInstallModalOpen(false);
        setInstallSpec("");
        setConfirmRisks(false);
        setApproveBuildScripts(false);
      }
      if (res.rolled_back) {
        setRollbackNotice({
          diagnostic: res.diagnostic,
          title: vars.title,
        });
      }
    },
    onError: (err, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      const msg = formatDshError(err, t);
      if (vars.fromModal) {
        setInstallModalError(msg);
      } else {
        setActionError(msg);
      }
    },
    onSettled: (_data, _err, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      const target = vars.packageName ?? vars.spec ?? "__install__";
      setPendingPackage((cur) => (cur === target ? null : cur));
    },
  });

  const uninstallMutation = useMutation({
    mutationFn: (vars: {
      readonly gen: number;
      readonly key: readonly unknown[];
      readonly packageName: string;
    }) =>
      uninstallLocalComputerDshExtension(client.api, tenantId, computerId, {
        package_name: vars.packageName,
      }),
    onMutate: (vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setActionError(null);
      setPendingPackage(vars.packageName);
    },
    onSuccess: (res, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      applyUpdatedSnapshot(vars.gen, vars.key, res.snapshot);
      setPendingUninstall(null);
    },
    onError: (err, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setActionError(formatDshError(err, t));
    },
    onSettled: (_data, _err, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setPendingPackage((cur) => (cur === vars.packageName ? null : cur));
    },
  });

  const probeMutation = useMutation({
    mutationFn: (_vars: {
      readonly gen: number;
      readonly key: readonly unknown[];
    }) => probeLocalComputerDshExtensions(client.api, tenantId, computerId, {}),
    onMutate: (vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setActionError(null);
      setProbeBanner(null);
    },
    onSuccess: (res, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      applyUpdatedSnapshot(vars.gen, vars.key, res.snapshot);
      setProbeBanner({
        durationMs: res.duration_ms,
        passed: res.passed,
      });
    },
    onError: (err, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setActionError(formatDshError(err, t));
    },
  });

  const marketRefreshMutation = useMutation({
    mutationFn: (vars: {
      readonly gen: number;
      readonly indexUrl: string;
      readonly key: readonly unknown[];
    }) =>
      refreshLocalComputerDshMarket(client.api, tenantId, computerId, {
        index_url: vars.indexUrl,
      }),
    onMutate: (vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setActionError(null);
      setCatalogNotice(null);
    },
    onSuccess: (res, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      applyUpdatedSnapshot(vars.gen, vars.key, res.snapshot);
      const count = res.market_index?.plugin_count ?? 0;
      setCatalogNotice(t(dm.advancedCatalogUpdated, { count }));
    },
    onError: (err, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      setActionError(formatDshError(err, t));
    },
  });

  const view = extensionsQuery.data;
  const isConfirmedOnline =
    isOnline &&
    !extensionsQuery.isError &&
    !extensionsQuery.isRefetchError &&
    view?.online === true;

  const isOfflineView =
    Boolean(computer) &&
    (!isOnline || (!extensionsQuery.isError && view?.online === false));
  const isLoadingView =
    Boolean(computer) &&
    isOnline &&
    !isOfflineView &&
    !view &&
    (extensionsQuery.isPending || extensionsQuery.isFetching);
  const isReadFailed =
    Boolean(computer) &&
    isOnline &&
    !isOfflineView &&
    !isLoadingView &&
    !isConfirmedOnline;

  const builtins = useMemo<readonly LocalDshExtensionEntry[]>(
    () =>
      Array.isArray(view?.builtin_extensions) ? view.builtin_extensions : [],
    [view?.builtin_extensions],
  );
  const connectors = useMemo<readonly LocalDshExtensionEntry[]>(
    () =>
      Array.isArray(view?.connector_extensions)
        ? view.connector_extensions
        : [],
    [view?.connector_extensions],
  );
  const customInstalled = useMemo<readonly LocalDshExtensionEntry[]>(
    () =>
      Array.isArray(view?.installed_extensions)
        ? view.installed_extensions
        : [],
    [view?.installed_extensions],
  );
  const marketPlugins = useMemo<readonly LocalDshExtensionEntry[]>(
    () =>
      Array.isArray(view?.market_index?.plugins)
        ? view.market_index.plugins
        : [],
    [view?.market_index?.plugins],
  );

  const enabledCount = useMemo(() => {
    const enabledPkgs = new Set<string>();
    for (const item of [...builtins, ...connectors, ...customInstalled]) {
      if (item.enabled) enabledPkgs.add(item.package_name);
    }
    return enabledPkgs.size;
  }, [builtins, connectors, customInstalled]);

  const anyMutationBusy =
    pendingPackage !== null ||
    probeMutation.isPending ||
    marketRefreshMutation.isPending;

  function resolveOverlapWarning(entry: LocalDshExtensionEntry): string | null {
    const hint = entry.overlap_hint?.trim().toLowerCase();
    if (!hint) return null;
    if (activeChannelProviders.has(hint)) {
      return t(dm.overlapChannelWarning, {
        service: overlapServiceLabel(hint, t),
      });
    }
    if (activeExternalProviders.has(hint)) {
      return t(dm.overlapAppWarning, {
        service: overlapServiceLabel(hint, t),
      });
    }
    return null;
  }

  function renderExtensionRow(
    entry: LocalDshExtensionEntry,
    options?: {
      readonly allowInstall?: boolean;
      readonly showOverlap?: boolean;
    },
  ) {
    const title = pickLocalizedExtensionText(
      language,
      entry.title,
      entry.title_zh,
    );
    const description = pickLocalizedExtensionText(
      language,
      entry.description ?? "",
      entry.description_zh,
    );
    const isRowBusy = pendingPackage === entry.package_name;
    const badge = statusBadgeProps(entry, isRowBusy, t);
    const overlapWarning = options?.showOverlap
      ? resolveOverlapWarning(entry)
      : null;
    const isIncompatible = entry.status === "incompatible";
    const needsInstall = !entry.installed;

    const hasFooter = entry.status === "rolled_back" || Boolean(overlapWarning);

    return (
      <SettingRow
        description={description || undefined}
        footer={
          hasFooter ? (
            <div className="mt-2.5 space-y-2">
              {entry.status === "rolled_back" ? (
                <div
                  className="flex items-start gap-2 rounded-xl bg-(--app-status-warning-surface) px-3 py-2 text-xs text-app-warning"
                  data-testid="dsh-extension-rollback-banner"
                  role="alert"
                >
                  <Icon
                    className="mt-0.5 shrink-0"
                    icon={ShieldAlertIcon}
                    size={14}
                  />
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium">
                      {t(dm.rollbackBannerTitle, { title })}
                    </p>
                    <p className="break-words text-app-warning/90">
                      {entry.rollback_diagnostic ||
                        t(dm.rollbackBannerFallback)}
                    </p>
                  </div>
                </div>
              ) : null}
              {overlapWarning ? (
                <div
                  className="flex items-start gap-1.5 rounded-xl bg-(--app-status-warning-surface) px-3 py-2 text-xs text-app-warning"
                  data-testid={`dsh-connector-overlap-${entry.package_name}`}
                >
                  <Icon
                    className="mt-0.5 shrink-0"
                    icon={Alert02Icon}
                    size={13}
                  />
                  <span className="min-w-0 break-words">{overlapWarning}</span>
                </div>
              ) : null}
            </div>
          ) : undefined
        }
        key={entry.package_name}
        label={
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span className="break-words font-medium text-foreground">
              {title}
            </span>
            <ExtensionPill tone={badge.tone}>{badge.label}</ExtensionPill>
            {entry.probe_status === "passed" && entry.enabled ? (
              <SettingsStatusBadge tone="neutral">
                <Icon icon={CheckmarkCircle02Icon} size={11} />
                {t(dm.badgeVerified)}
              </SettingsStatusBadge>
            ) : null}
            {entry.experimental ? (
              <SettingsStatusBadge tone="neutral">
                {t(dm.badgeExperimental)}
              </SettingsStatusBadge>
            ) : null}
            {entry.installed_version ? (
              <span className="font-mono text-[11px] font-normal text-muted-foreground">
                v{entry.installed_version}
              </span>
            ) : null}
          </span>
        }
        leading={
          <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
            <Icon icon={PuzzleIcon} size={15} />
          </span>
        }
      >
        <div className="flex flex-wrap items-center justify-end gap-2">
          {needsInstall && options?.allowInstall ? (
            <Button
              data-testid={`dsh-extension-install-${entry.package_name}`}
              disabled={
                anyMutationBusy ||
                isIncompatible ||
                view?.package_manager_available === false
              }
              loading={isRowBusy}
              onClick={() => {
                installMutation.mutate({
                  fromModal: false,
                  gen: connectionGen,
                  key: activeQueryKey,
                  packageName: entry.package_name,
                  sourceType: "official",
                  title,
                });
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={CloudDownloadIcon} size={14} />
              {isRowBusy ? t(dm.actionInstalling) : t(dm.actionInstall)}
            </Button>
          ) : null}

          {!needsInstall ? (
            <>
              <label className="inline-flex shrink-0 items-center">
                <input
                  aria-label={t(dm.toggleAriaLabel, { title })}
                  checked={entry.enabled}
                  className="agent-connector-switch"
                  data-testid={`dsh-extension-toggle-${entry.package_name}`}
                  disabled={anyMutationBusy || isIncompatible}
                  onChange={(event) => {
                    toggleMutation.mutate({
                      enabled: event.target.checked,
                      gen: connectionGen,
                      key: activeQueryKey,
                      packageName: entry.package_name,
                      title,
                    });
                  }}
                  role="switch"
                  type="checkbox"
                />
              </label>
              {entry.can_uninstall ? (
                <Button
                  aria-label={`${t(dm.actionUninstall)}: ${title}`}
                  data-testid={`dsh-extension-uninstall-${entry.package_name}`}
                  data-voice-risk="never"
                  disabled={anyMutationBusy}
                  onClick={() => setPendingUninstall(entry)}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  <Icon icon={Delete02Icon} size={14} />
                  {t(dm.actionUninstall)}
                </Button>
              ) : null}
            </>
          ) : null}
        </div>
      </SettingRow>
    );
  }

  return (
    <ToolPanelShell
      actions={
        activeComputer.pickerOptions.length > 0 && computerId ? (
          <ComputerPicker
            onSelect={activeComputer.selectComputer}
            options={activeComputer.pickerOptions}
            value={computerId}
          />
        ) : null
      }
      description={t(dm.panelDescription)}
      testId="tool-panel-deepseek-extensions"
      title={t(dm.panelTitle)}
    >
      {!computer ? (
        <SettingsCard divided={false}>
          <div className="flex flex-col items-start gap-3 px-4 py-5">
            <p className="text-sm font-medium text-foreground">
              {t(dm.noComputerTitle)}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(dm.noComputerDescription)}
            </p>
            <Link to={computersHref}>
              <Button size="compact" tone="secondary" type="button">
                {t(dm.goToComputersAction)}
              </Button>
            </Link>
          </div>
        </SettingsCard>
      ) : isOfflineView ? (
        <SettingsCard divided={false}>
          <div className="space-y-1.5 px-4 py-5" data-testid="dsh-ext-offline">
            <p className="text-sm font-medium text-foreground">
              {t(dm.offlineTitle)}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(dm.offlineDescription)}
            </p>
          </div>
        </SettingsCard>
      ) : isLoadingView ? (
        <SettingsCard divided={false}>
          <div
            className="px-4 py-6 text-sm text-muted-foreground"
            data-testid="dsh-ext-loading"
            role="status"
          >
            {t(dm.loadingText)}
          </div>
        </SettingsCard>
      ) : isReadFailed ? (
        <SettingsCard divided={false}>
          <div
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-4"
            data-testid="dsh-ext-error"
            role="alert"
          >
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium text-app-danger">
                {t(dm.loadFailedTitle)}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(dm.loadFailedDescription)}
              </p>
            </div>
            <Button
              data-testid="dsh-ext-retry"
              onClick={() => void extensionsQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={14} />
              {t(dm.retryAction)}
            </Button>
          </div>
        </SettingsCard>
      ) : view?.unsupported ? (
        <SettingsCard divided={false}>
          <div
            className="space-y-2 px-4 py-5"
            data-testid="dsh-ext-unsupported"
          >
            <p className="text-sm font-medium text-foreground">
              {t(dm.upgradeRequiredTitle)}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(dm.upgradeRequiredDescription)}
            </p>
          </div>
        </SettingsCard>
      ) : view?.dsh_installed === false ? (
        <SettingsCard divided={false}>
          <div
            className="flex flex-col items-start gap-3 px-4 py-5"
            data-testid="dsh-ext-not-installed"
          >
            <p className="text-sm font-medium text-foreground">
              {t(dm.notInstalledTitle)}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(dm.notInstalledDescription)}
            </p>
            <Link to={computersHref}>
              <Button size="compact" tone="secondary" type="button">
                {t(dm.goToComputersAction)}
              </Button>
            </Link>
          </div>
        </SettingsCard>
      ) : (
        <>
          {/* Summary / Health Bar */}
          <div className="rounded-2xl bg-card px-4 py-3.5 shadow-outline">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                <span
                  aria-hidden
                  className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40"
                >
                  <RuntimeLogo active size={18} type="dsh" />
                </span>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <ExtensionPill tone="success">
                    {t(dm.summaryEnvironmentLabel)}
                  </ExtensionPill>
                  {view?.read_only_sweep_enforced ? (
                    <ExtensionPill tone="info">
                      <Icon icon={ShieldCheckIcon} size={11} />
                      {t(dm.summaryReadOnlyProtected)}
                    </ExtensionPill>
                  ) : null}
                  {view?.dsh_version ? (
                    <SettingsStatusBadge tone="neutral">
                      {t(dm.summaryVersionLabel, {
                        version: view.dsh_version,
                      })}
                    </SettingsStatusBadge>
                  ) : null}
                  <SettingsStatusBadge tone="neutral">
                    {t(dm.summaryEnabledCount, { count: enabledCount })}
                  </SettingsStatusBadge>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  data-testid="dsh-extensions-run-probe"
                  disabled={anyMutationBusy}
                  loading={probeMutation.isPending}
                  onClick={() =>
                    probeMutation.mutate({
                      gen: connectionGen,
                      key: activeQueryKey,
                    })
                  }
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={ShieldCheckIcon} size={14} />
                  {probeMutation.isPending
                    ? t(dm.summaryCheckingAction)
                    : t(dm.summaryRunSelfCheckAction)}
                </Button>
                <Button
                  disabled={extensionsQuery.isFetching}
                  onClick={() => void extensionsQuery.refetch()}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  <Icon icon={RefreshIcon} size={14} />
                  {t(dm.summaryRefreshAction)}
                </Button>
              </div>
            </div>

            {probeBanner ? (
              <div className="mt-3">
                <FormFeedback tone={probeBanner.passed ? "success" : "danger"}>
                  {probeBanner.passed
                    ? t(dm.summarySelfCheckPassed, {
                        durationMs: probeBanner.durationMs ?? 0,
                      })
                    : t(dm.summarySelfCheckFailed)}
                </FormFeedback>
              </div>
            ) : null}

            {rollbackNotice ? (
              <div
                className="mt-3 flex items-start gap-2 rounded-xl bg-(--app-status-warning-surface) px-3 py-2.5 text-xs text-app-warning"
                data-testid="dsh-extension-rollback-banner"
                role="alert"
              >
                <Icon
                  className="mt-0.5 shrink-0"
                  icon={ShieldAlertIcon}
                  size={15}
                />
                <div className="min-w-0 space-y-0.5">
                  <p className="font-medium">
                    {t(dm.rollbackBannerTitle, { title: rollbackNotice.title })}
                  </p>
                  <p className="break-words text-app-warning/90">
                    {rollbackNotice.diagnostic || t(dm.rollbackBannerFallback)}
                  </p>
                </div>
              </div>
            ) : null}

            {actionError ? (
              <div className="mt-3">
                <FormFeedback tone="danger">{actionError}</FormFeedback>
              </div>
            ) : null}

            {view?.package_manager_available === false ? (
              <div className="mt-3 flex items-start gap-2 rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                <Icon
                  className="mt-0.5 shrink-0 text-app-warning"
                  icon={Alert02Icon}
                  size={14}
                />
                <span>{t(dm.packageManagerMissingBanner)}</span>
              </div>
            ) : null}
          </div>

          {/* Tier 1: Official Built-in Extensions */}
          <SettingsSection
            description={t(dm.builtinSectionDescription)}
            title={t(dm.builtinSectionTitle)}
          >
            {builtins.length === 0 ? (
              <SettingsCard divided={false}>
                <p className="px-4 py-4 text-xs text-muted-foreground">
                  {t(dm.builtinEmpty)}
                </p>
              </SettingsCard>
            ) : (
              <SettingsCard>
                {builtins.map((entry) => renderExtensionRow(entry))}
              </SettingsCard>
            )}
          </SettingsSection>

          {/* Tier 2: Official Connectors */}
          <SettingsSection
            description={t(dm.connectorsSectionDescription)}
            title={t(dm.connectorsSectionTitle)}
          >
            {connectors.length === 0 ? (
              <SettingsCard divided={false}>
                <p className="px-4 py-4 text-xs text-muted-foreground">
                  {t(dm.connectorsEmpty)}
                </p>
              </SettingsCard>
            ) : (
              <SettingsCard>
                {connectors.map((entry) =>
                  renderExtensionRow(entry, {
                    allowInstall: true,
                    showOverlap: true,
                  }),
                )}
              </SettingsCard>
            )}
          </SettingsSection>

          {/* Tier 3: Advanced Extensions & Online Catalog */}
          <SettingsSection
            actions={
              <Button
                data-testid="dsh-open-advanced-install"
                disabled={
                  anyMutationBusy || view?.package_manager_available === false
                }
                onClick={() => {
                  setInstallModalError(null);
                  setInstallModalOpen(true);
                }}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={PlusSignIcon} size={14} />
                {t(dm.advancedInstallAction)}
              </Button>
            }
            description={t(dm.advancedSectionDescription)}
            title={t(dm.advancedSectionTitle)}
          >
            {customInstalled.length === 0 ? (
              <SettingsCard divided={false}>
                <p className="px-4 py-4 text-xs text-muted-foreground">
                  {t(dm.advancedInstalledEmpty)}
                </p>
              </SettingsCard>
            ) : (
              <SettingsCard>
                {customInstalled.map((entry) => renderExtensionRow(entry))}
              </SettingsCard>
            )}

            <SettingsCard divided={false}>
              <form
                className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-end"
                onSubmit={(event) => {
                  event.preventDefault();
                  const trimmed = catalogUrl.trim();
                  if (!trimmed || marketRefreshMutation.isPending) return;
                  marketRefreshMutation.mutate({
                    gen: connectionGen,
                    indexUrl: trimmed,
                    key: activeQueryKey,
                  });
                }}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <label
                    className="block text-xs font-medium text-foreground"
                    htmlFor={`${dialogFormId}-catalog-url`}
                  >
                    {t(dm.advancedCatalogUrlLabel)}
                  </label>
                  <input
                    className="w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground placeholder:text-app-placeholder focus:border-ring focus:outline-none"
                    data-testid="dsh-catalog-url-input"
                    id={`${dialogFormId}-catalog-url`}
                    onChange={(event) => setCatalogUrl(event.target.value)}
                    placeholder={t(dm.advancedCatalogUrlPlaceholder)}
                    type="url"
                    value={catalogUrl}
                  />
                </div>
                <Button
                  data-testid="dsh-catalog-refresh-submit"
                  disabled={!catalogUrl.trim() || anyMutationBusy}
                  loading={marketRefreshMutation.isPending}
                  size="compact"
                  tone="secondary"
                  type="submit"
                >
                  <Icon icon={RefreshIcon} size={14} />
                  {marketRefreshMutation.isPending
                    ? t(dm.advancedCatalogRefreshing)
                    : t(dm.advancedRefreshCatalogAction)}
                </Button>
              </form>
              {catalogNotice ? (
                <div className="px-4 pb-3">
                  <FormFeedback tone="success">{catalogNotice}</FormFeedback>
                </div>
              ) : null}
            </SettingsCard>

            {marketPlugins.length > 0 ? (
              <SettingsCard>
                {marketPlugins.map((entry) =>
                  renderExtensionRow(entry, { allowInstall: true }),
                )}
              </SettingsCard>
            ) : null}
          </SettingsSection>
        </>
      )}

      {/* Advanced Install Confirmation Dialog */}
      {installModalOpen ? (
        <ModalDialog
          closeOnBackdrop={!installMutation.isPending}
          description={t(dm.installDialogDescription)}
          footer={
            <>
              <Button
                disabled={installMutation.isPending}
                onClick={() => setInstallModalOpen(false)}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(dm.installDialogCancelAction)}
              </Button>
              <Button
                data-testid="dsh-advanced-install-confirm"
                disabled={
                  !installSpec.trim() ||
                  !confirmRisks ||
                  installMutation.isPending
                }
                loading={installMutation.isPending}
                onClick={() => {
                  installMutation.mutate({
                    approveBuildScripts,
                    confirmRisks,
                    fromModal: true,
                    gen: connectionGen,
                    key: activeQueryKey,
                    sourceType: installSource,
                    spec: installSpec.trim(),
                    title: installSpec.trim(),
                  });
                }}
                size="compact"
                tone="primary"
                type="button"
              >
                {t(dm.installDialogConfirmAction)}
              </Button>
            </>
          }
          onCancel={() => {
            if (!installMutation.isPending) setInstallModalOpen(false);
          }}
          onClose={() => {
            if (!installMutation.isPending) setInstallModalOpen(false);
          }}
          size="md"
          title={t(dm.installDialogTitle)}
        >
          <div className="space-y-4 px-5 py-4">
            <div className="space-y-1.5">
              <label
                className="block text-xs font-medium text-foreground"
                htmlFor={`${dialogFormId}-spec`}
              >
                {t(dm.installSpecLabel)}
              </label>
              <input
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus:border-ring focus:outline-none"
                data-testid="dsh-advanced-install-spec"
                id={`${dialogFormId}-spec`}
                onChange={(event) => setInstallSpec(event.target.value)}
                placeholder={t(dm.installSpecPlaceholder)}
                type="text"
                value={installSpec}
              />
            </div>

            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">
                {t(dm.installSourceLabel)}
              </span>
              <div className="flex flex-wrap gap-2">
                <Button
                  onClick={() => setInstallSource("npm")}
                  size="compact"
                  tone={installSource === "npm" ? "primary" : "secondary"}
                  type="button"
                >
                  {t(dm.installSourceRegistry)}
                </Button>
                <Button
                  onClick={() => setInstallSource("git")}
                  size="compact"
                  tone={installSource === "git" ? "primary" : "secondary"}
                  type="button"
                >
                  {t(dm.installSourceRepository)}
                </Button>
              </div>
            </div>

            <div className="rounded-xl bg-(--app-status-warning-surface) p-3 text-xs text-app-warning">
              <p className="font-medium">{t(dm.installRiskHeading)}</p>
              <p className="mt-1 leading-relaxed text-app-warning/90">
                {t(dm.installRiskBody)}
              </p>
            </div>

            <label className="flex items-start gap-2.5 text-xs leading-relaxed text-foreground">
              <input
                checked={confirmRisks}
                className="mt-0.5 shrink-0"
                data-testid="dsh-advanced-install-confirm-checkbox"
                onChange={(event) => setConfirmRisks(event.target.checked)}
                type="checkbox"
              />
              <span>{t(dm.installConfirmCheckbox)}</span>
            </label>

            <label className="flex items-start gap-2.5 text-xs leading-relaxed text-muted-foreground">
              <input
                checked={approveBuildScripts}
                className="mt-0.5 shrink-0"
                onChange={(event) =>
                  setApproveBuildScripts(event.target.checked)
                }
                type="checkbox"
              />
              <span>{t(dm.installBuildScriptsCheckbox)}</span>
            </label>

            {installModalError ? (
              <FormFeedback tone="danger">{installModalError}</FormFeedback>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}

      {/* Uninstall Confirmation Dialog */}
      {pendingUninstall ? (
        <ConfirmDialog
          confirmLabel={t(dm.uninstallConfirmAction)}
          confirmTone="danger"
          description={t(dm.uninstallConfirmDescription)}
          onCancel={() => {
            if (!uninstallMutation.isPending) setPendingUninstall(null);
          }}
          onConfirm={() => {
            if (uninstallMutation.isPending) return;
            uninstallMutation.mutate({
              gen: connectionGen,
              key: activeQueryKey,
              packageName: pendingUninstall.package_name,
            });
          }}
          pending={uninstallMutation.isPending}
          title={t(dm.uninstallConfirmTitle, {
            title: pickLocalizedExtensionText(
              language,
              pendingUninstall.title,
              pendingUninstall.title_zh,
            ),
          })}
        />
      ) : null}
    </ToolPanelShell>
  );
}
