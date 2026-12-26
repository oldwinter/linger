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

import { Button, buttonClassName } from "@/components/ui/button";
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
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { cn } from "@/lib/cn";

import { dshExtensionsMessages as dm } from "../dsh-extensions.messages";
import {
  allocateDshExtensionsGeneration,
  extractDshErrorCode,
  installLocalComputerDshExtension,
  isValidOnlineDshExtensionsView,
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

interface ScopedInstallModalState {
  readonly computerId: string;
  readonly connectionGen: number;
  readonly marketEntry?: LocalDshExtensionEntry;
  readonly mode: "custom" | "market";
  readonly tenantId: string;
}

interface ScopedUninstallState {
  readonly computerId: string;
  readonly connectionGen: number;
  readonly entry: LocalDshExtensionEntry;
  readonly tenantId: string;
}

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
    case "EXTENSION_COMMIT_FAILED":
      return t(dm.errorCommitFailed);
    case "EXTENSION_UNINSTALL_FAILED":
      return t(dm.errorUninstallFailed);
    case "LOCAL_AI_CONTROL_EXPIRED":
    case "LOCAL_AI_CONTROL_TIMEOUT":
    case "DAEMON_REQUEST_TIMEOUT":
      return t(dm.errorExpired);
    case "LOCAL_AI_CONTROL_UNSUPPORTED":
    case "CAPABILITY_UNAVAILABLE":
      return t(dm.errorUpgradeRequired);
    case "LOCAL_COMPUTER_OFFLINE":
    case "COMPUTER_OFFLINE":
      return t(dm.errorOffline);
    default:
      return t(dm.errorGeneric);
  }
}

/**
 * Maps structured rollback reason codes to pure localized EN/zh-CN copy
 * without ever concatenating raw English daemon diagnostics.
 */
function formatRollbackReason(
  reasonCode: string | undefined,
  t: Translate,
): string {
  switch (reasonCode) {
    case "stdout_polluted":
      return t(dm.rollbackReasonStdoutPolluted);
    case "probe_timeout":
      return t(dm.rollbackReasonProbeTimeout);
    case "handshake_failed":
      return t(dm.rollbackReasonHandshakeFailed);
    case "session_failed":
      return t(dm.rollbackReasonSessionFailed);
    case "process_exit_failed":
      return t(dm.rollbackReasonProcessExitFailed);
    case "bridge_unverified":
      return t(dm.rollbackReasonBridgeUnverified);
    case "stage_failed":
      return t(dm.rollbackReasonStageFailed);
    default:
      return t(dm.rollbackBannerFallback);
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

const PINNED_GIT_SPEC_RE =
  /^git\+https:\/\/[^/\s]+\/.+#[0-9a-f]{40}(?:&path:\/[^\s]+)?$/;

function isTrustedOfficialExtensionEntry(
  entry: LocalDshExtensionEntry,
): boolean {
  if (entry.official !== true) return false;
  if (!entry.installed) return true;
  if (entry.source_type === "git" || Boolean(entry.source_git_url?.trim())) {
    return false;
  }
  const normalizedRegistry = (entry.source_registry ?? "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();
  return (
    normalizedRegistry === "" ||
    normalizedRegistry === "https://registry.npmjs.org"
  );
}

function validateCustomInstallSourceSpec(
  source: "npm" | "git",
  rawSpec: string,
): "git_required" | "registry_required" | null {
  const trimmed = rawSpec.trim();
  if (!trimmed) return null;
  if (source === "git") {
    return PINNED_GIT_SPEC_RE.test(trimmed) ? null : "git_required";
  }
  if (/^git\+/i.test(trimmed) || trimmed.includes("://")) {
    return "registry_required";
  }
  return null;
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
  // mutation callback or open dialog to leak across targets.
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
    readonly reasonCode?: string;
    readonly title: string;
  } | null>(null);
  const [probeBanner, setProbeBanner] = useState<{
    readonly durationMs?: number;
    readonly passed: boolean;
  } | null>(null);
  const [pendingPackage, setPendingPackage] = useState<string | null>(null);
  const [manualRefreshing, setManualRefreshing] = useState(false);

  // Scoped install modal state (covers both custom install and non-official/git
  // catalog confirmation). Bound strictly to (tenantId, computerId, connectionGen)
  // AND per-target confirmation key so changing package/spec/source immediately
  // clears prior confirmation.
  const [installModalScope, setInstallModalScope] =
    useState<ScopedInstallModalState | null>(null);
  const [installSpec, setInstallSpec] = useState("");
  const [installSource, setInstallSource] = useState<"npm" | "git">("npm");
  const [confirmedTargetKey, setConfirmedTargetKey] = useState<string | null>(
    null,
  );
  const [installModalError, setInstallModalError] = useState<string | null>(
    null,
  );

  // Online catalog refresh state
  const [catalogUrl, setCatalogUrl] = useState("");
  const [catalogNotice, setCatalogNotice] = useState<string | null>(null);

  // Scoped uninstall confirm dialog state
  const [pendingUninstall, setPendingUninstall] =
    useState<ScopedUninstallState | null>(null);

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

  const resetInstallModal = () => {
    setInstallModalScope(null);
    setInstallSpec("");
    setInstallSource("npm");
    setConfirmedTargetKey(null);
    setInstallModalError(null);
  };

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
    setManualRefreshing(false);
    setCatalogNotice(null);
    setCatalogUrl("");
    setPendingUninstall(null);
    resetInstallModal();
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
    targetTenantId: string,
    targetComputerId: string,
    panelKey: readonly unknown[],
    snapshot?: LocalDshExtensionsView,
  ) => {
    if (activeGenRef.current !== gen) return;
    const sharedKey = localDshExtensionsQueryKey(
      targetTenantId,
      targetComputerId,
    );
    if (snapshot && isValidOnlineDshExtensionsView(snapshot)) {
      queryClient.setQueryData<LocalDshExtensionsView>(panelKey, snapshot);
      queryClient.setQueryData<LocalDshExtensionsView>(sharedKey, snapshot);
    }
    void queryClient.invalidateQueries({
      exact: true,
      queryKey: panelKey,
    });
    void queryClient.invalidateQueries({
      exact: true,
      queryKey: sharedKey,
    });
  };

  const toggleMutation = useMutation({
    mutationFn: (vars: {
      readonly computerId: string;
      readonly enabled: boolean;
      readonly gen: number;
      readonly key: readonly unknown[];
      readonly packageName: string;
      readonly tenantId: string;
      readonly title: string;
    }) =>
      toggleLocalComputerDshExtension(
        client.api,
        vars.tenantId,
        vars.computerId,
        {
          enabled: vars.enabled,
          package_name: vars.packageName,
        },
      ),
    onMutate: async (vars) => {
      if (activeGenRef.current !== vars.gen) return;
      await queryClient.cancelQueries({
        queryKey: localDshExtensionsQueryKey(vars.tenantId, vars.computerId),
      });
      if (activeGenRef.current !== vars.gen) return;
      setActionError(null);
      setRollbackNotice(null);
      setPendingPackage(vars.packageName);
    },
    onSuccess: (res, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      applyUpdatedSnapshot(
        vars.gen,
        vars.tenantId,
        vars.computerId,
        vars.key,
        res.snapshot,
      );
      if (res.rolled_back) {
        setRollbackNotice({
          reasonCode: res.rollback_reason_code,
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
      readonly computerId: string;
      readonly confirmRisks?: boolean;
      readonly fromModal: boolean;
      readonly gen: number;
      readonly gitCommit?: string;
      readonly gitPath?: string;
      readonly gitUrl?: string;
      readonly key: readonly unknown[];
      readonly packageName?: string;
      readonly registry?: string;
      readonly sourceType: "official" | "npm" | "git" | "market";
      readonly spec?: string;
      readonly tenantId: string;
      readonly title: string;
      readonly version?: string;
    }) =>
      installLocalComputerDshExtension(
        client.api,
        vars.tenantId,
        vars.computerId,
        {
          ...(vars.packageName ? { package_name: vars.packageName } : {}),
          ...(vars.spec ? { spec: vars.spec } : {}),
          ...(vars.version ? { version: vars.version } : {}),
          ...(vars.registry ? { registry: vars.registry } : {}),
          ...(vars.gitUrl ? { git_url: vars.gitUrl } : {}),
          ...(vars.gitCommit ? { git_commit: vars.gitCommit } : {}),
          ...(vars.gitPath ? { git_path: vars.gitPath } : {}),
          source_type: vars.sourceType,
          ...(vars.confirmRisks ? { confirm_risks: true } : {}),
        },
      ),
    onMutate: async (vars) => {
      if (activeGenRef.current !== vars.gen) return;
      await queryClient.cancelQueries({
        queryKey: localDshExtensionsQueryKey(vars.tenantId, vars.computerId),
      });
      if (activeGenRef.current !== vars.gen) return;
      setActionError(null);
      setInstallModalError(null);
      setRollbackNotice(null);
      setPendingPackage(vars.packageName ?? vars.spec ?? "__install__");
    },
    onSuccess: (res, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      applyUpdatedSnapshot(
        vars.gen,
        vars.tenantId,
        vars.computerId,
        vars.key,
        res.snapshot,
      );
      if (vars.fromModal) {
        resetInstallModal();
      }
      if (res.rolled_back) {
        setRollbackNotice({
          reasonCode: res.rollback_reason_code,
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
      readonly computerId: string;
      readonly gen: number;
      readonly key: readonly unknown[];
      readonly packageName: string;
      readonly tenantId: string;
    }) =>
      uninstallLocalComputerDshExtension(
        client.api,
        vars.tenantId,
        vars.computerId,
        {
          package_name: vars.packageName,
        },
      ),
    onMutate: async (vars) => {
      if (activeGenRef.current !== vars.gen) return;
      await queryClient.cancelQueries({
        queryKey: localDshExtensionsQueryKey(vars.tenantId, vars.computerId),
      });
      if (activeGenRef.current !== vars.gen) return;
      setActionError(null);
      setPendingPackage(vars.packageName);
    },
    onSuccess: (res, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      applyUpdatedSnapshot(
        vars.gen,
        vars.tenantId,
        vars.computerId,
        vars.key,
        res.snapshot,
      );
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
    mutationFn: (vars: {
      readonly computerId: string;
      readonly gen: number;
      readonly key: readonly unknown[];
      readonly tenantId: string;
    }) =>
      probeLocalComputerDshExtensions(
        client.api,
        vars.tenantId,
        vars.computerId,
        {},
      ),
    onMutate: async (vars) => {
      if (activeGenRef.current !== vars.gen) return;
      await queryClient.cancelQueries({
        queryKey: localDshExtensionsQueryKey(vars.tenantId, vars.computerId),
      });
      if (activeGenRef.current !== vars.gen) return;
      setActionError(null);
      setProbeBanner(null);
    },
    onSuccess: (res, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      applyUpdatedSnapshot(
        vars.gen,
        vars.tenantId,
        vars.computerId,
        vars.key,
        res.snapshot,
      );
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
      readonly computerId: string;
      readonly gen: number;
      readonly indexUrl: string;
      readonly key: readonly unknown[];
      readonly tenantId: string;
    }) =>
      refreshLocalComputerDshMarket(
        client.api,
        vars.tenantId,
        vars.computerId,
        {
          index_url: vars.indexUrl,
        },
      ),
    onMutate: async (vars) => {
      if (activeGenRef.current !== vars.gen) return;
      await queryClient.cancelQueries({
        queryKey: localDshExtensionsQueryKey(vars.tenantId, vars.computerId),
      });
      if (activeGenRef.current !== vars.gen) return;
      setActionError(null);
      setCatalogNotice(null);
    },
    onSuccess: (res, vars) => {
      if (activeGenRef.current !== vars.gen) return;
      const mergedSnapshot =
        res.snapshot && !res.snapshot.market_index && res.market_index
          ? { ...res.snapshot, market_index: res.market_index }
          : res.snapshot;
      applyUpdatedSnapshot(
        vars.gen,
        vars.tenantId,
        vars.computerId,
        vars.key,
        mergedSnapshot,
      );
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
    isValidOnlineDshExtensionsView(view);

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

  const { builtins, connectors, customInstalled } = useMemo(() => {
    const rawBuiltins = Array.isArray(view?.builtin_extensions)
      ? view.builtin_extensions
      : [];
    const rawConnectors = Array.isArray(view?.connector_extensions)
      ? view.connector_extensions
      : [];
    const rawCustom = Array.isArray(view?.installed_extensions)
      ? view.installed_extensions
      : [];

    const officialBuiltins: LocalDshExtensionEntry[] = [];
    const officialConnectors: LocalDshExtensionEntry[] = [];
    const demotedCustom: LocalDshExtensionEntry[] = [];
    const seenCustom = new Set<string>();

    for (const item of rawBuiltins) {
      if (item.installed && !isTrustedOfficialExtensionEntry(item)) {
        if (!seenCustom.has(item.package_name)) {
          seenCustom.add(item.package_name);
          demotedCustom.push({ ...item, official: false });
        }
      } else {
        officialBuiltins.push(item);
      }
    }
    for (const item of rawConnectors) {
      if (item.installed && !isTrustedOfficialExtensionEntry(item)) {
        if (!seenCustom.has(item.package_name)) {
          seenCustom.add(item.package_name);
          demotedCustom.push({ ...item, official: false });
        }
      } else {
        officialConnectors.push(item);
      }
    }
    for (const item of rawCustom) {
      if (!seenCustom.has(item.package_name)) {
        seenCustom.add(item.package_name);
        demotedCustom.push({ ...item, official: false });
      }
    }
    return {
      builtins: officialBuiltins,
      connectors: officialConnectors,
      customInstalled: demotedCustom,
    };
  }, [
    view?.builtin_extensions,
    view?.connector_extensions,
    view?.installed_extensions,
  ]);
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
    manualRefreshing ||
    pendingPackage !== null ||
    toggleMutation.isPending ||
    installMutation.isPending ||
    uninstallMutation.isPending ||
    probeMutation.isPending ||
    marketRefreshMutation.isPending;

  const activeInstallModal =
    installModalScope &&
    installModalScope.tenantId === tenantId &&
    installModalScope.computerId === computerId &&
    installModalScope.connectionGen === connectionGen
      ? installModalScope
      : null;

  const customSourceMismatch = useMemo(() => {
    if (activeInstallModal?.mode !== "custom") return null;
    return validateCustomInstallSourceSpec(installSource, installSpec);
  }, [activeInstallModal?.mode, installSource, installSpec]);

  const currentInstallTargetKey = useMemo(() => {
    if (!activeInstallModal) return null;
    if (
      activeInstallModal.mode === "market" &&
      activeInstallModal.marketEntry
    ) {
      const e = activeInstallModal.marketEntry;
      return [
        "market",
        activeInstallModal.tenantId,
        activeInstallModal.computerId,
        String(activeInstallModal.connectionGen),
        e.package_name,
        e.available_version ?? "",
        e.source_type ?? "",
        e.source_registry ?? "",
        e.source_git_url ?? "",
        e.source_commit ?? "",
        e.source_git_path ?? "",
      ].join("\0");
    }
    const trimmed = installSpec.trim();
    if (!trimmed || customSourceMismatch !== null) return null;
    return [
      "custom",
      activeInstallModal.tenantId,
      activeInstallModal.computerId,
      String(activeInstallModal.connectionGen),
      installSource,
      trimmed,
    ].join("\0");
  }, [activeInstallModal, customSourceMismatch, installSource, installSpec]);

  const confirmRisks = Boolean(
    currentInstallTargetKey && confirmedTargetKey === currentInstallTargetKey,
  );

  const activePendingUninstall =
    pendingUninstall &&
    pendingUninstall.tenantId === tenantId &&
    pendingUninstall.computerId === computerId &&
    pendingUninstall.connectionGen === connectionGen
      ? pendingUninstall
      : null;

  const handleManualRefresh = async () => {
    if (anyMutationBusy || extensionsQuery.isFetching) return;
    const gen = connectionGen;
    setManualRefreshing(true);
    try {
      await extensionsQuery.refetch();
    } finally {
      if (activeGenRef.current === gen) {
        setManualRefreshing(false);
      }
    }
  };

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

  function openCustomInstallModal() {
    setInstallSpec("");
    setInstallSource("npm");
    setConfirmedTargetKey(null);
    setInstallModalError(null);
    setInstallModalScope({
      computerId,
      connectionGen,
      mode: "custom",
      tenantId,
    });
  }

  function openMarketConfirmModal(entry: LocalDshExtensionEntry) {
    setInstallSpec("");
    setInstallSource(entry.source_type === "git" ? "git" : "npm");
    setConfirmedTargetKey(null);
    setInstallModalError(null);
    setInstallModalScope({
      computerId,
      connectionGen,
      marketEntry: entry,
      mode: "market",
      tenantId,
    });
  }

  function renderExtensionRow(
    entry: LocalDshExtensionEntry,
    options?: {
      readonly allowInstall?: boolean;
      readonly fromMarket?: boolean;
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
                      {formatRollbackReason(entry.rollback_reason_code, t)}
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
            ) : entry.available_version ? (
              <span className="font-mono text-[11px] font-normal text-muted-foreground">
                v{entry.available_version}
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
              aria-label={t(
                isRowBusy ? a11y.installingExtension : a11y.installExtension,
                { name: title },
              )}
              data-testid={`dsh-extension-install-${entry.package_name}`}
              data-voice-risk="never"
              disabled={
                anyMutationBusy ||
                isIncompatible ||
                view?.package_manager_available === false
              }
              loading={isRowBusy}
              onClick={() => {
                if (options.fromMarket) {
                  const needsMarketRiskConfirm =
                    entry.official !== true ||
                    entry.source_type === "git" ||
                    Boolean(entry.source_registry) ||
                    Boolean(entry.source_git_url);
                  if (needsMarketRiskConfirm) {
                    openMarketConfirmModal(entry);
                    return;
                  }
                  installMutation.mutate({
                    computerId,
                    fromModal: false,
                    gen: connectionGen,
                    key: activeQueryKey,
                    packageName: entry.package_name,
                    registry: entry.source_registry,
                    sourceType: "market",
                    tenantId,
                    title,
                    version: entry.available_version,
                  });
                  return;
                }
                installMutation.mutate({
                  computerId,
                  fromModal: false,
                  gen: connectionGen,
                  key: activeQueryKey,
                  packageName: entry.package_name,
                  sourceType: "official",
                  tenantId,
                  title,
                  version: entry.available_version,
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
                  data-voice-risk="never"
                  disabled={anyMutationBusy || isIncompatible}
                  onChange={(event) => {
                    toggleMutation.mutate({
                      computerId,
                      enabled: event.target.checked,
                      gen: connectionGen,
                      key: activeQueryKey,
                      packageName: entry.package_name,
                      tenantId,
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
                  onClick={() =>
                    setPendingUninstall({
                      computerId,
                      connectionGen,
                      entry,
                      tenantId,
                    })
                  }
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

  const readOnlyVerified =
    view?.read_only_sweep_enforced === true && view?.bridge_ready === true;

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
            <Link
              className={buttonClassName({
                size: "compact",
                tone: "secondary",
              })}
              to={computersHref}
            >
              {t(dm.goToComputersAction)}
            </Link>
          </div>
        </SettingsCard>
      ) : isOfflineView ? (
        <SettingsCard divided={false}>
          <div
            className="flex flex-col items-start gap-2 px-4 py-5"
            data-testid="dsh-ext-offline"
            role="status"
          >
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
            className="px-4 py-5 text-sm text-muted-foreground"
            data-testid="dsh-ext-loading"
            role="status"
          >
            {t(dm.loadingText)}
          </div>
        </SettingsCard>
      ) : isReadFailed ? (
        <SettingsCard divided={false}>
          <div
            className="flex flex-col items-start gap-3 px-4 py-5"
            data-testid="dsh-ext-error"
            role="alert"
          >
            <p className="text-sm font-medium text-app-danger">
              {t(dm.loadFailedTitle)}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(dm.loadFailedDescription)}
            </p>
            <Button
              data-testid="dsh-ext-retry"
              onClick={() => void handleManualRefresh()}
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
            className="flex flex-col items-start gap-2 px-4 py-5"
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
            <Link
              className={buttonClassName({
                size: "compact",
                tone: "secondary",
              })}
              to={computersHref}
            >
              {t(dm.goToComputersAction)}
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
                  {readOnlyVerified ? (
                    <ExtensionPill tone="info">
                      <Icon icon={ShieldCheckIcon} size={11} />
                      {t(dm.summaryReadOnlyProtected)}
                    </ExtensionPill>
                  ) : (
                    <SettingsStatusBadge tone="neutral">
                      <Icon icon={ShieldAlertIcon} size={11} />
                      {t(dm.summaryReadOnlyUnverified)}
                    </SettingsStatusBadge>
                  )}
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
                      computerId,
                      gen: connectionGen,
                      key: activeQueryKey,
                      tenantId,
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
                  disabled={anyMutationBusy || extensionsQuery.isFetching}
                  onClick={() => void handleManualRefresh()}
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
                    {formatRollbackReason(rollbackNotice.reasonCode, t)}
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
                onClick={openCustomInstallModal}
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
                {customInstalled.map((entry) =>
                  renderExtensionRow(entry, { showOverlap: true }),
                )}
              </SettingsCard>
            )}

            <SettingsCard divided={false}>
              <form
                className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-end"
                onSubmit={(event) => {
                  event.preventDefault();
                  const trimmed = catalogUrl.trim();
                  if (!trimmed || anyMutationBusy) return;
                  marketRefreshMutation.mutate({
                    computerId,
                    gen: connectionGen,
                    indexUrl: trimmed,
                    key: activeQueryKey,
                    tenantId,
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
                  renderExtensionRow(entry, {
                    allowInstall: true,
                    fromMarket: true,
                  }),
                )}
              </SettingsCard>
            ) : null}
          </SettingsSection>
        </>
      )}

      {/* Scoped Advanced / Catalog Install Confirmation Dialog */}
      {activeInstallModal ? (
        <ModalDialog
          closeOnBackdrop={!installMutation.isPending}
          description={
            activeInstallModal.mode === "market"
              ? t(dm.installMarketDialogDescription)
              : t(dm.installDialogDescription)
          }
          footer={
            <>
              <Button
                data-voice-close=""
                disabled={installMutation.isPending}
                onClick={resetInstallModal}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(dm.installDialogCancelAction)}
              </Button>
              <Button
                data-testid="dsh-advanced-install-confirm"
                data-voice-risk="never"
                disabled={
                  !confirmRisks ||
                  installMutation.isPending ||
                  customSourceMismatch !== null ||
                  (activeInstallModal.mode === "custom" && !installSpec.trim())
                }
                loading={installMutation.isPending}
                onClick={() => {
                  if (
                    activeInstallModal.tenantId !== tenantId ||
                    activeInstallModal.computerId !== computerId ||
                    activeInstallModal.connectionGen !== connectionGen ||
                    activeGenRef.current !== connectionGen ||
                    !currentInstallTargetKey ||
                    confirmedTargetKey !== currentInstallTargetKey
                  ) {
                    resetInstallModal();
                    return;
                  }
                  if (
                    activeInstallModal.mode === "market" &&
                    activeInstallModal.marketEntry
                  ) {
                    const entry = activeInstallModal.marketEntry;
                    const entryTitle = pickLocalizedExtensionText(
                      language,
                      entry.title,
                      entry.title_zh,
                    );
                    installMutation.mutate({
                      computerId: activeInstallModal.computerId,
                      confirmRisks: true,
                      fromModal: true,
                      gen: activeInstallModal.connectionGen,
                      gitCommit: entry.source_commit,
                      gitPath: entry.source_git_path,
                      gitUrl: entry.source_git_url,
                      key: activeQueryKey,
                      packageName: entry.package_name,
                      registry: entry.source_registry,
                      sourceType: "market",
                      tenantId: activeInstallModal.tenantId,
                      title: entryTitle,
                      version: entry.available_version,
                    });
                    return;
                  }
                  const mismatch = validateCustomInstallSourceSpec(
                    installSource,
                    installSpec,
                  );
                  if (mismatch !== null) {
                    setInstallModalError(
                      mismatch === "git_required"
                        ? t(dm.installSourceMismatchGit)
                        : t(dm.installSourceMismatchRegistry),
                    );
                    return;
                  }
                  installMutation.mutate({
                    computerId: activeInstallModal.computerId,
                    confirmRisks: true,
                    fromModal: true,
                    gen: activeInstallModal.connectionGen,
                    key: activeQueryKey,
                    sourceType: installSource,
                    spec: installSpec.trim(),
                    tenantId: activeInstallModal.tenantId,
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
            if (!installMutation.isPending) resetInstallModal();
          }}
          onClose={() => {
            if (!installMutation.isPending) resetInstallModal();
          }}
          size="md"
          title={
            activeInstallModal.mode === "market"
              ? t(dm.installMarketDialogTitle)
              : t(dm.installDialogTitle)
          }
        >
          <div className="space-y-4 px-5 py-4">
            {activeInstallModal.mode === "market" &&
            activeInstallModal.marketEntry ? (
              <div
                className="space-y-2 rounded-xl border border-border/70 bg-muted/30 p-3 text-xs"
                data-testid="dsh-market-install-details"
              >
                <p className="font-medium text-foreground">
                  {pickLocalizedExtensionText(
                    language,
                    activeInstallModal.marketEntry.title,
                    activeInstallModal.marketEntry.title_zh,
                  )}
                </p>
                <p className="font-mono text-[11px] text-muted-foreground">
                  {activeInstallModal.marketEntry.package_name}
                </p>
                {activeInstallModal.marketEntry.available_version ? (
                  <p className="text-muted-foreground">
                    {t(dm.installMarketPinnedVersionLabel)}:{" "}
                    <span className="font-mono text-foreground">
                      v{activeInstallModal.marketEntry.available_version}
                    </span>
                  </p>
                ) : null}
                {activeInstallModal.marketEntry.source_git_url ||
                activeInstallModal.marketEntry.source_registry ? (
                  <p className="break-all text-muted-foreground">
                    {t(dm.installMarketPinnedSourceLabel)}:{" "}
                    <span className="font-mono text-foreground">
                      {activeInstallModal.marketEntry.source_git_url ||
                        activeInstallModal.marketEntry.source_registry}
                    </span>
                  </p>
                ) : null}
                {activeInstallModal.marketEntry.source_commit ? (
                  <p className="break-all text-muted-foreground">
                    {t(dm.installMarketPinnedRevisionLabel)}:{" "}
                    <span className="font-mono text-foreground">
                      {activeInstallModal.marketEntry.source_commit}
                    </span>
                  </p>
                ) : null}
              </div>
            ) : (
              <>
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
                    onChange={(event) => {
                      setInstallSpec(event.target.value);
                      setConfirmedTargetKey(null);
                      setInstallModalError(null);
                    }}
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
                      data-testid="dsh-advanced-install-source-npm"
                      onClick={() => {
                        setInstallSource("npm");
                        setConfirmedTargetKey(null);
                        setInstallModalError(null);
                      }}
                      size="compact"
                      tone={installSource === "npm" ? "primary" : "secondary"}
                      type="button"
                    >
                      {t(dm.installSourceRegistry)}
                    </Button>
                    <Button
                      data-testid="dsh-advanced-install-source-git"
                      onClick={() => {
                        setInstallSource("git");
                        setConfirmedTargetKey(null);
                        setInstallModalError(null);
                      }}
                      size="compact"
                      tone={installSource === "git" ? "primary" : "secondary"}
                      type="button"
                    >
                      {t(dm.installSourceRepository)}
                    </Button>
                  </div>
                </div>
                {customSourceMismatch ? (
                  <div data-testid="dsh-advanced-install-source-mismatch">
                    <FormFeedback tone="danger">
                      {customSourceMismatch === "git_required"
                        ? t(dm.installSourceMismatchGit)
                        : t(dm.installSourceMismatchRegistry)}
                    </FormFeedback>
                  </div>
                ) : null}
              </>
            )}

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
                disabled={!currentInstallTargetKey}
                onChange={(event) =>
                  setConfirmedTargetKey(
                    event.target.checked ? currentInstallTargetKey : null,
                  )
                }
                type="checkbox"
              />
              <span>{t(dm.installConfirmCheckbox)}</span>
            </label>

            {installModalError ? (
              <FormFeedback tone="danger">{installModalError}</FormFeedback>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}

      {/* Scoped Uninstall Confirmation Dialog */}
      {activePendingUninstall ? (
        <ConfirmDialog
          confirmLabel={t(dm.uninstallConfirmAction)}
          confirmTone="danger"
          description={t(dm.uninstallConfirmDescription)}
          onCancel={() => {
            if (!uninstallMutation.isPending) setPendingUninstall(null);
          }}
          onConfirm={() => {
            if (uninstallMutation.isPending) return;
            if (
              activePendingUninstall.tenantId !== tenantId ||
              activePendingUninstall.computerId !== computerId ||
              activePendingUninstall.connectionGen !== connectionGen ||
              activeGenRef.current !== connectionGen
            ) {
              setPendingUninstall(null);
              return;
            }
            uninstallMutation.mutate({
              computerId: activePendingUninstall.computerId,
              gen: activePendingUninstall.connectionGen,
              key: activeQueryKey,
              packageName: activePendingUninstall.entry.package_name,
              tenantId: activePendingUninstall.tenantId,
            });
          }}
          pending={uninstallMutation.isPending}
          title={t(dm.uninstallConfirmTitle, {
            title: pickLocalizedExtensionText(
              language,
              activePendingUninstall.entry.title,
              activePendingUninstall.entry.title_zh,
            ),
          })}
        />
      ) : null}
    </ToolPanelShell>
  );
}
