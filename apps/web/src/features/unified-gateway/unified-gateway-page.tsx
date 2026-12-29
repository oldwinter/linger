import "@/app/library-surface.css";
import {
  AiChipIcon,
  AirplaneModeIcon,
  Alert02Icon,
  ApiGatewayIcon,
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  BookOpen01Icon,
  Copy01Icon,
  HelpCircleIcon,
  Key01Icon,
  LockIcon,
  PlayIcon,
  RefreshIcon,
  Search01Icon,
  StopIcon,
  Tick02Icon,
  ViewIcon,
  ViewOffSlashIcon,
  Wifi01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link } from "react-router";

import {
  countGatewayModeBusyItems,
  desktopGatewayMode,
  desktopUnifiedGateway,
  type DesktopUnifiedGatewayConfigPatch,
  type DesktopUnifiedGatewayModelEntry,
  type DesktopUnifiedGatewayResult,
  type DesktopUnifiedGatewayStatus,
} from "@/app/desktop-shell";
import { Button, buttonClassName } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { showToast } from "@/components/ui/toast-store";
import { useAirgap } from "@/features/airgap/airgap-context";
import { Hint } from "@/features/local-computer/computer-hint";
import {
  SettingRow,
  SettingsCard,
  SettingsPage,
  SettingsPageBody,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { ApiDocsDrawer } from "./api-docs-drawer";
import {
  resolveEffectiveGatewayPort,
  resolveGatewayEndpoints,
  resolveGatewayPort,
} from "./gateway-endpoints";
import { unifiedGatewayMessages as m } from "./unified-gateway.messages";
import {
  unifiedGatewayKeys,
  unifiedGatewayMetricsQueryOptions,
  unifiedGatewayModelsQueryOptions,
  unifiedGatewayStatusQueryOptions,
} from "./unified-gateway-queries";

const MIN_PORT = 1024;
const MAX_PORT = 65535;
const AUTO_HIDE_API_KEY_MS = 30_000;
const EMPTY_MODELS: readonly DesktopUnifiedGatewayModelEntry[] = [];

type GatewayLifecycleKind = "start" | "stop";

interface GatewayLifecycleLockEntry {
  kind: GatewayLifecycleKind | null;
  token: symbol | null;
  readonly listeners: Set<() => void>;
}

interface GatewayLifecycleMutationVars {
  readonly lockTarget: object;
  readonly token: symbol;
}

const gatewayLifecycleLocks = new WeakMap<object, GatewayLifecycleLockEntry>();

function getGatewayLifecycleLockEntry(
  target: object,
): GatewayLifecycleLockEntry {
  let entry = gatewayLifecycleLocks.get(target);
  if (!entry) {
    entry = { kind: null, token: null, listeners: new Set() };
    gatewayLifecycleLocks.set(target, entry);
  }
  return entry;
}

function readGatewayLifecycleLock(target: object): GatewayLifecycleKind | null {
  return gatewayLifecycleLocks.get(target)?.kind ?? null;
}

function acquireGatewayLifecycleLock(
  target: object,
  kind: GatewayLifecycleKind,
): symbol | null {
  const entry = getGatewayLifecycleLockEntry(target);
  if (entry.token !== null) {
    return null;
  }
  const token = Symbol(kind);
  entry.kind = kind;
  entry.token = token;
  for (const listener of entry.listeners) {
    listener();
  }
  return token;
}

function releaseGatewayLifecycleLock(target: object, token: symbol): void {
  const entry = gatewayLifecycleLocks.get(target);
  if (!entry || entry.token !== token) {
    return;
  }
  entry.kind = null;
  entry.token = null;
  for (const listener of entry.listeners) {
    listener();
  }
}

function subscribeGatewayLifecycleLock(
  target: object,
  listener: () => void,
): () => void {
  const entry = getGatewayLifecycleLockEntry(target);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

/** Settings › Unified Gateway: local OpenAI / Responses / Anthropic gateway control surface. */
export function UnifiedGatewayPage() {
  const t = useT();
  const queryClient = useQueryClient();
  const airgap = useAirgap();
  const bridge = desktopUnifiedGateway();
  const gatewayModeBridge = desktopGatewayMode();

  const statusQuery = useQuery({
    ...unifiedGatewayStatusQueryOptions(),
    enabled: Boolean(bridge),
  });
  const modelsQuery = useQuery({
    ...unifiedGatewayModelsQueryOptions(),
    enabled: Boolean(bridge),
  });
  const metricsQuery = useQuery({
    ...unifiedGatewayMetricsQueryOptions(),
    enabled: Boolean(bridge),
  });

  const [searchTerm, setSearchTerm] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [docsOpen, setDocsOpen] = useState(false);
  const [resetKeyOpen, setResetKeyOpen] = useState(false);
  const [confirmLanEnableOpen, setConfirmLanEnableOpen] = useState(false);
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);
  const [enteringGatewayMode, setEnteringGatewayMode] = useState(false);
  const [busyConfirmCount, setBusyConfirmCount] = useState<number | null>(null);
  const [revealedSecretState, setRevealedSecretState] = useState<{
    readonly version: string;
    readonly value: string;
    readonly revealedAt: number;
  } | null>(null);
  const [secretAutoHiddenNotice, setSecretAutoHiddenNotice] = useState(false);
  const [secretRemainingSeconds, setSecretRemainingSeconds] = useState(30);
  const [loadingSecret, setLoadingSecret] = useState(false);
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [portValidationError, setPortValidationError] = useState<string | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const secretReqSeqRef = useRef(0);
  const [localLifecycleFallback] = useState<object>(() => ({}));
  const configInFlightRef = useRef(false);
  const rotateKeyInFlightRef = useRef(false);
  const enteringGatewayModeRef = useRef(false);

  // Key the cross-mount lifecycle lock by the desktop bridge (falling back to
  // QueryClient, then a local object) so unmounting during an in-flight start
  // or stop IPC cannot let a remounted tab fire an overlapping transition.
  const lifecycleLockTarget: object =
    bridge ?? queryClient ?? localLifecycleFallback;
  const subscribeLifecycleLock = useCallback(
    (onStoreChange: () => void) =>
      subscribeGatewayLifecycleLock(lifecycleLockTarget, onStoreChange),
    [lifecycleLockTarget],
  );
  const activeLifecycleKind = useSyncExternalStore(
    subscribeLifecycleLock,
    () => readGatewayLifecycleLock(lifecycleLockTarget),
    () => null,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      secretReqSeqRef.current += 1;
      configInFlightRef.current = false;
      rotateKeyInFlightRef.current = false;
      enteringGatewayModeRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Refresh gateway state whenever Air-Gapped Mode toggles so LAN suspension
  // status reflects immediately without waiting for the next poll interval.
  useEffect(() => {
    if (!bridge) return;
    void queryClient.invalidateQueries({
      queryKey: unifiedGatewayKeys.status(),
    });
  }, [airgap.enabled, bridge, queryClient]);

  const status = statusQuery.data;
  const models = Array.isArray(modelsQuery.data)
    ? modelsQuery.data
    : EMPTY_MODELS;
  const metrics = metricsQuery.data;

  const keyVersion = status
    ? `${String(status.keyVersion ?? 0)}:${status.keyRotatedAt ?? ""}:${status.maskedApiKey ?? ""}`
    : "";
  const keyVersionRef = useRef(keyVersion);

  useLayoutEffect(() => {
    keyVersionRef.current = keyVersion;
  }, [keyVersion]);

  const revealedSecret =
    revealedSecretState && revealedSecretState.version === keyVersion
      ? revealedSecretState.value
      : null;

  useEffect(() => {
    setRevealedSecretState((prev) =>
      prev && prev.version === keyVersion ? prev : null,
    );
  }, [keyVersion]);

  // Auto-hide revealed Gateway API key after 30s and clean up timers on hide/unmount.
  useEffect(() => {
    if (!revealedSecret || !revealedSecretState) return;
    const deadline = revealedSecretState.revealedAt + AUTO_HIDE_API_KEY_MS;
    const updateRemaining = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setSecretRemainingSeconds(remaining);
    };
    updateRemaining();
    const hideTimer = window.setTimeout(
      () => {
        secretReqSeqRef.current += 1;
        setRevealedSecretState(null);
        setSecretAutoHiddenNotice(true);
      },
      Math.max(0, deadline - Date.now()),
    );
    const tickInterval = window.setInterval(updateRemaining, 1_000);
    return () => {
      window.clearTimeout(hideTimer);
      window.clearInterval(tickInterval);
    };
  }, [revealedSecret, revealedSecretState]);

  const configPort = resolveGatewayPort(status?.port);
  const effectivePort = resolveEffectiveGatewayPort(status);
  const displayedPortDraft = portDraft ?? String(configPort);

  function formatGatewayErrorCode(
    code: string,
    attemptedPort?: number,
    fallback?: Message<string>,
  ): string {
    switch (code) {
      case "GATEWAY_PORT_IN_USE":
        return t(m.portInUseError, {
          port: String(attemptedPort ?? configPort),
        });
      case "GATEWAY_INVALID_CONFIG":
        return t(m.errorInvalidConfig);
      case "GATEWAY_LAN_AUTH_REQUIRED":
        return t(m.errorLanAuthRequired);
      case "GATEWAY_PERSIST_FAILED":
        return t(m.errorPersistFailed);
      case "GATEWAY_BIND_FAILED":
        return t(m.errorBindFailed, {
          port: String(attemptedPort ?? configPort),
        });
      case "GATEWAY_CLOSED":
        return t(m.errorGatewayClosed);
      case "GATEWAY_TRANSITION_CANCELED":
        return t(m.errorTransitionCanceled);
      case "DAEMON_UNAVAILABLE":
        return t(m.errorDaemonUnavailable);
      case "rotate_key_failed":
        return t(m.errorRotateKeyFailed);
      default:
        return t(fallback ?? m.errorGeneric);
    }
  }

  function formatGatewayError(
    result: { readonly code: string; readonly message: string },
    attemptedPort?: number,
    fallback?: Message<string>,
  ): string {
    return formatGatewayErrorCode(result.code, attemptedPort, fallback);
  }

  function syncStatusCache(
    result: DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>,
  ) {
    if (result.ok) {
      queryClient.setQueryData(unifiedGatewayKeys.status(), result.data);
      void queryClient.invalidateQueries({
        queryKey: unifiedGatewayKeys.models(),
      });
    } else if (result.data) {
      queryClient.setQueryData(unifiedGatewayKeys.status(), result.data);
    }
  }

  function applyStatusResult(
    result: DesktopUnifiedGatewayResult<DesktopUnifiedGatewayStatus>,
    attemptedPort?: number,
  ): boolean {
    syncStatusCache(result);
    if (result.ok) {
      if (mountedRef.current) {
        setActionError(null);
      }
      return true;
    }
    if (mountedRef.current) {
      setActionError(formatGatewayError(result, attemptedPort));
    }
    return false;
  }

  const startMutation = useMutation({
    mutationFn: async ({ lockTarget, token }: GatewayLifecycleMutationVars) => {
      try {
        if (!bridge) throw new Error("Desktop bridge unavailable");
        const res = await Promise.resolve(bridge.start());
        syncStatusCache(res);
        return res;
      } finally {
        releaseGatewayLifecycleLock(lockTarget, token);
      }
    },
    onSuccess: (res) => {
      if (!mountedRef.current) return;
      if (res.ok) {
        setActionError(null);
      } else {
        setActionError(formatGatewayError(res));
      }
    },
    onError: () => {
      if (mountedRef.current) {
        setActionError(t(m.errorGeneric));
      }
    },
    onSettled: (_data, _error, vars) => {
      releaseGatewayLifecycleLock(vars.lockTarget, vars.token);
    },
  });

  const stopMutation = useMutation({
    mutationFn: async ({ lockTarget, token }: GatewayLifecycleMutationVars) => {
      try {
        if (!bridge) throw new Error("Desktop bridge unavailable");
        const res = await Promise.resolve(bridge.stop());
        syncStatusCache(res);
        return res;
      } finally {
        releaseGatewayLifecycleLock(lockTarget, token);
      }
    },
    onSuccess: (res) => {
      if (!mountedRef.current) return;
      setConfirmStopOpen(false);
      if (res.ok) {
        setActionError(null);
      } else {
        setActionError(formatGatewayError(res));
      }
    },
    onError: () => {
      if (mountedRef.current) {
        setConfirmStopOpen(false);
        setActionError(t(m.errorGeneric));
      }
    },
    onSettled: (_data, _error, vars) => {
      releaseGatewayLifecycleLock(vars.lockTarget, vars.token);
    },
  });

  const configMutation = useMutation({
    mutationFn: async (patch: DesktopUnifiedGatewayConfigPatch) => {
      if (!bridge) throw new Error("Desktop bridge unavailable");
      return bridge.updateConfig(patch);
    },
    onSuccess: (res, patch) => {
      if (patch.lanEnabled) {
        setConfirmLanEnableOpen(false);
      }
      const ok = applyStatusResult(res, patch.port);
      if (
        ok &&
        patch.port !== undefined &&
        res.ok &&
        res.data.port === patch.port
      ) {
        setPortDraft(null);
        setPortValidationError(null);
        showToast({
          message: t(m.portSavedToast, { port: String(patch.port) }),
          tone: "success",
        });
      }
    },
    onError: () => {
      setConfirmLanEnableOpen(false);
      setActionError(t(m.errorGeneric));
    },
    onSettled: () => {
      configInFlightRef.current = false;
    },
  });

  const rotateKeyMutation = useMutation({
    mutationFn: async (): Promise<
      | {
          readonly ok: true;
          readonly maskedKey: string;
          readonly rotatedAt?: string;
          readonly keyVersion?: number;
        }
      | {
          readonly ok: false;
          readonly code: string;
          readonly message: string;
        }
    > => {
      if (!bridge) throw new Error("Desktop bridge unavailable");
      const res = await bridge.rotateKey();
      if (!res.ok) {
        return { ok: false, code: res.code, message: res.message };
      }
      // Keep the raw rotated API key strictly inside ephemeral component state
      // so plaintext secrets never enter React Query's MutationCache, and
      // cancel/clear any in-flight getSecret spinner so Hide is never locked.
      const nextVersion = `${String(res.data.keyVersion ?? 0)}:${res.data.rotatedAt ?? ""}:${res.data.maskedKey}`;
      if (mountedRef.current) {
        secretReqSeqRef.current += 1;
        setLoadingSecret(false);
        setSecretAutoHiddenNotice(false);
        setRevealedSecretState({
          version: nextVersion,
          value: res.data.apiKey,
          revealedAt: Date.now(),
        });
      }
      return {
        ok: true,
        maskedKey: res.data.maskedKey,
        ...(res.data.rotatedAt ? { rotatedAt: res.data.rotatedAt } : {}),
        ...(res.data.keyVersion !== undefined
          ? { keyVersion: res.data.keyVersion }
          : {}),
      };
    },
    onSuccess: (res) => {
      if (res.ok) {
        setResetKeyOpen(false);
        setActionError(null);
        queryClient.setQueryData<DesktopUnifiedGatewayStatus | undefined>(
          unifiedGatewayKeys.status(),
          (prev) =>
            prev
              ? {
                  ...prev,
                  hasApiKey: true,
                  maskedApiKey: res.maskedKey,
                  ...(res.rotatedAt ? { keyRotatedAt: res.rotatedAt } : {}),
                  ...(res.keyVersion !== undefined
                    ? { keyVersion: res.keyVersion }
                    : {}),
                }
              : prev,
        );
        showToast({ message: t(m.apiKeyRotatedToast), tone: "success" });
        void queryClient.invalidateQueries({
          queryKey: unifiedGatewayKeys.status(),
        });
      } else {
        setActionError(
          formatGatewayError(res, undefined, m.errorRotateKeyFailed),
        );
      }
    },
    onError: () => {
      setActionError(t(m.errorRotateKeyFailed));
    },
    onSettled: () => {
      rotateKeyInFlightRef.current = false;
    },
  });

  async function copyValue(id: string, value: string, toastMessage?: string) {
    try {
      await writeClipboardText(value);
      if (!mountedRef.current) return;
      setCopiedId(id);
      if (toastMessage) {
        showToast({ message: toastMessage, tone: "success" });
      }
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedId(null), 1800);
    } catch {
      showToast({ message: t(m.copyFailedToast), tone: "danger" });
    }
  }

  async function fetchRawSecret(): Promise<string | null> {
    if (!bridge) return null;
    if (revealedSecret) return revealedSecret;
    const res = await bridge.getSecret();
    if (res.ok && res.data.apiKey) {
      return res.data.apiKey;
    }
    if (mountedRef.current) {
      setActionError(
        res.ok
          ? t(m.errorSecretUnavailable)
          : formatGatewayError(res, undefined, m.errorSecretUnavailable),
      );
    }
    return null;
  }

  async function handleToggleRevealSecret() {
    if (revealedSecret !== null) {
      secretReqSeqRef.current += 1;
      setRevealedSecretState(null);
      setSecretAutoHiddenNotice(false);
      setLoadingSecret(false);
      return;
    }
    const seq = ++secretReqSeqRef.current;
    const expectedVersion = keyVersionRef.current;
    setLoadingSecret(true);
    setSecretAutoHiddenNotice(false);
    try {
      const secret = await fetchRawSecret();
      if (
        !mountedRef.current ||
        secretReqSeqRef.current !== seq ||
        keyVersionRef.current !== expectedVersion
      ) {
        return;
      }
      if (secret) {
        setRevealedSecretState({
          version: expectedVersion,
          value: secret,
          revealedAt: Date.now(),
        });
      }
    } finally {
      if (mountedRef.current && secretReqSeqRef.current === seq) {
        setLoadingSecret(false);
      }
    }
  }

  async function handleCopyApiKey() {
    const seq = ++secretReqSeqRef.current;
    setLoadingSecret(true);
    try {
      const secret = await fetchRawSecret();
      if (!mountedRef.current || secretReqSeqRef.current !== seq) return;
      if (secret) {
        await copyValue("api-key", secret, t(m.apiKeyCopiedToast));
      }
    } finally {
      if (mountedRef.current && secretReqSeqRef.current === seq) {
        setLoadingSecret(false);
      }
    }
  }

  function handleToggleAdvanced() {
    const nextOpen = !advancedOpen;
    if (!nextOpen) {
      secretReqSeqRef.current += 1;
      setRevealedSecretState(null);
      setSecretAutoHiddenNotice(false);
      setLoadingSecret(false);
    }
    setAdvancedOpen(nextOpen);
  }

  function handleStartGateway() {
    if (
      startMutation.isPending ||
      stopMutation.isPending ||
      !status?.daemonReachable ||
      readGatewayLifecycleLock(lifecycleLockTarget) !== null
    ) {
      return;
    }
    const lockTarget = lifecycleLockTarget;
    const token = acquireGatewayLifecycleLock(lockTarget, "start");
    if (!token) {
      return;
    }
    try {
      startMutation.mutate({ lockTarget, token });
    } catch (err) {
      releaseGatewayLifecycleLock(lockTarget, token);
      throw err;
    }
  }

  function handleStopGateway() {
    if (
      startMutation.isPending ||
      stopMutation.isPending ||
      readGatewayLifecycleLock(lifecycleLockTarget) !== null
    ) {
      return;
    }
    const lockTarget = lifecycleLockTarget;
    const token = acquireGatewayLifecycleLock(lockTarget, "stop");
    if (!token) {
      return;
    }
    try {
      stopMutation.mutate({ lockTarget, token });
    } catch (err) {
      releaseGatewayLifecycleLock(lockTarget, token);
      throw err;
    }
  }

  function mutateConfig(patch: DesktopUnifiedGatewayConfigPatch) {
    if (configInFlightRef.current || configMutation.isPending) {
      return;
    }
    configInFlightRef.current = true;
    try {
      configMutation.mutate(patch);
    } catch (err) {
      configInFlightRef.current = false;
      throw err;
    }
  }

  function handleRotateKey() {
    if (rotateKeyInFlightRef.current || rotateKeyMutation.isPending) {
      return;
    }
    rotateKeyInFlightRef.current = true;
    try {
      rotateKeyMutation.mutate();
    } catch (err) {
      rotateKeyInFlightRef.current = false;
      throw err;
    }
  }

  function handleSavePort() {
    if (
      configInFlightRef.current ||
      configMutation.isPending ||
      !status?.daemonReachable
    ) {
      return;
    }
    const trimmed = displayedPortDraft.trim();
    const parsed = Number(trimmed);
    if (
      !/^\d+$/.test(trimmed) ||
      !Number.isInteger(parsed) ||
      parsed < MIN_PORT ||
      parsed > MAX_PORT
    ) {
      setPortValidationError(t(m.portInvalidRange));
      return;
    }
    setPortValidationError(null);
    mutateConfig({ port: parsed });
  }

  async function handleEnterGatewayMode(force = false) {
    if (
      !gatewayModeBridge ||
      enteringGatewayModeRef.current ||
      enteringGatewayMode
    ) {
      return;
    }
    enteringGatewayModeRef.current = true;
    setEnteringGatewayMode(true);
    try {
      if (!force) {
        const busy = await gatewayModeBridge.checkBusy();
        if (!mountedRef.current) return;
        if (busy.busy) {
          setBusyConfirmCount(countGatewayModeBusyItems(busy));
          return;
        }
      }
      const res = await gatewayModeBridge.enter(
        force ? { force: true } : undefined,
      );
      if (!mountedRef.current) return;
      if (!res.ok) {
        if (res.code === "BUSY_TASKS") {
          setBusyConfirmCount(countGatewayModeBusyItems(res.busyDetails));
          return;
        }
        setActionError(res.message || t(m.gatewayModeEnterError));
        return;
      }
      setBusyConfirmCount(null);
    } catch {
      if (mountedRef.current) {
        setActionError(t(m.gatewayModeEnterError));
      }
    } finally {
      enteringGatewayModeRef.current = false;
      if (mountedRef.current) {
        setEnteringGatewayMode(false);
      }
    }
  }

  function handleToggleModelExposure(
    model: DesktopUnifiedGatewayModelEntry,
    nextExposed: boolean,
  ) {
    // Submit only the single changed model key so concurrent toggles or CLI
    // updates to other models are never overwritten by a stale full-map write.
    mutateConfig({ modelExposure: { [model.id]: nextExposed } });
  }

  const normalizedSearch = searchTerm.trim().toLocaleLowerCase();
  const filteredModels = useMemo(() => {
    if (!normalizedSearch) return models;
    return models.filter(
      (model) =>
        (model.name ?? "").toLocaleLowerCase().includes(normalizedSearch) ||
        (model.id ?? "").toLocaleLowerCase().includes(normalizedSearch) ||
        (model.piModel ?? "").toLocaleLowerCase().includes(normalizedSearch) ||
        (model.engine ?? "").toLocaleLowerCase().includes(normalizedSearch),
    );
  }, [models, normalizedSearch]);

  const defaultDocModelId = useMemo(() => {
    const exposed = models.find((model) => model.exposed);
    return exposed?.id ?? models[0]?.id ?? "";
  }, [models]);

  if (!bridge) {
    return (
      <SettingsPage title={t(m.pageTitle)}>
        <SettingsCard divided={false}>
          <div
            className="flex flex-col items-center gap-3 px-6 py-10 text-center"
            data-testid="unified-gateway-desktop-required"
          >
            <span className="flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
              <Icon icon={ApiGatewayIcon} size={20} />
            </span>
            <div className="max-w-md space-y-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.desktopRequiredTitle)}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t(m.desktopRequiredDescription)}
              </p>
            </div>
          </div>
        </SettingsCard>
      </SettingsPage>
    );
  }

  if (statusQuery.isPending || !status) {
    return (
      <SettingsPage title={t(m.pageTitle)}>
        <div className="space-y-4">
          <Skeleton className="h-36 w-full rounded-2xl" />
          <Skeleton className="h-28 w-full rounded-2xl" />
          <Skeleton className="h-24 w-full rounded-2xl" />
        </div>
      </SettingsPage>
    );
  }

  const isRunning = status.running;
  const isStarting = startMutation.isPending || activeLifecycleKind === "start";
  const isStopping = stopMutation.isPending || activeLifecycleKind === "stop";
  const isBusyToggle = isStarting || isStopping;
  const airgapSuspendedLan =
    status.lanEnabled && (status.airgapLanSuspended || airgap.enabled);
  const exposedCount = models.filter((model) => model.exposed).length;
  const portDirty =
    portDraft !== null && portDraft.trim() !== String(configPort);
  const lanBaseUrls = Array.isArray(status.lanBaseUrls)
    ? status.lanBaseUrls.filter(
        (url): url is string =>
          typeof url === "string" && url.trim().length > 0,
      )
    : [];

  const endpoints = resolveGatewayEndpoints(status);
  const localEndpoints = [
    { id: "base", label: t(m.endpointBaseLabel), url: endpoints.base },
    {
      id: "openai",
      label: t(m.endpointOpenAILabel),
      url: endpoints.openaiChat,
    },
    {
      id: "responses",
      label: t(m.endpointResponsesLabel),
      url: endpoints.openaiResponses,
    },
    {
      id: "anthropic",
      label: t(m.endpointAnthropicLabel),
      url: endpoints.anthropicMessages,
    },
    {
      id: "embeddings",
      label: t(m.endpointEmbeddingsLabel),
      url: endpoints.openaiEmbeddings,
    },
    {
      id: "transcriptions",
      label: t(m.endpointTranscriptionsLabel),
      url: endpoints.audioTranscriptions,
    },
    {
      id: "speech",
      label: t(m.endpointSpeechLabel),
      url: endpoints.audioSpeech,
    },
    {
      id: "images",
      label: t(m.endpointImagesLabel),
      url: endpoints.imagesGenerations,
    },
  ];

  const inlineError =
    actionError ??
    (status.lastErrorCode
      ? formatGatewayErrorCode(status.lastErrorCode, configPort)
      : status.lastError
        ? t(m.errorGeneric)
        : null);

  return (
    <SettingsPage data-testid="unified-gateway-page">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <h1 className="text-2xl text-foreground">{t(m.pageTitle)}</h1>
          <Hint align="start" focusable placement="bottom" text={t(m.pageHint)}>
            <span className="inline-flex text-muted-foreground/65 transition-colors hover:text-foreground">
              <Icon icon={HelpCircleIcon} size={15} />
            </span>
          </Hint>
          <span
            className="inline-flex h-6 items-center gap-1.5 rounded-full bg-card px-2.5 text-xs font-medium text-foreground shadow-outline"
            data-gateway-state={isRunning ? "running" : "stopped"}
            data-testid="unified-gateway-status-pill"
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-2 shrink-0 rounded-full",
                isRunning ? "bg-app-success" : "bg-muted-foreground/45",
              )}
            />
            <span>{t(isRunning ? m.statusRunning : m.statusStopped)}</span>
            {isRunning && (status.activeRequests ?? 0) > 0 ? (
              <span className="border-l border-border pl-1.5 text-[11px] text-muted-foreground tabular-nums">
                {t(m.statusActiveRequests, { count: status.activeRequests })}
              </span>
            ) : null}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {isRunning ? (
            <Button
              aria-busy={isBusyToggle || undefined}
              data-testid="unified-gateway-stop-btn"
              data-voice-risk="never"
              disabled={!status.daemonReachable || isStopping}
              loading={isStopping}
              onClick={() => setConfirmStopOpen(true)}
              size="default"
              tone="secondary"
            >
              {!isStopping ? <Icon icon={StopIcon} size={14} /> : null}
              <span>{t(isStopping ? m.actionStopping : m.actionStop)}</span>
            </Button>
          ) : (
            <Button
              data-testid="unified-gateway-start-btn"
              disabled={!status.daemonReachable || isBusyToggle}
              loading={isStarting}
              onClick={handleStartGateway}
              size="default"
              tone="primary"
            >
              {!isStarting ? <Icon icon={PlayIcon} size={14} /> : null}
              <span>{t(isStarting ? m.actionStarting : m.actionStart)}</span>
            </Button>
          )}
        </div>
      </header>

      <SettingsPageBody>
        {!status.daemonReachable ? (
          <div
            className="flex items-start gap-3 rounded-2xl bg-[var(--app-status-warning-surface)] px-4 py-3 text-app-warning"
            data-testid="unified-gateway-daemon-offline"
            role="status"
          >
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={16} />
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-medium">{t(m.daemonOfflineTitle)}</p>
              <p className="text-xs opacity-90">
                {t(m.daemonOfflineDescription)}
              </p>
            </div>
          </div>
        ) : null}

        {inlineError ? (
          <div
            className="flex items-start gap-2.5 rounded-2xl bg-[var(--app-status-danger-surface)] px-4 py-3 text-xs text-app-danger"
            data-testid="unified-gateway-error-banner"
            role="alert"
          >
            <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={15} />
            <span className="min-w-0 flex-1">{inlineError}</span>
          </div>
        ) : null}

        {gatewayModeBridge ? (
          <SettingsCard data-testid="unified-gateway-mode-card" divided={false}>
            <SettingRow
              description={t(m.gatewayModeCardDescription)}
              label={t(m.gatewayModeCardTitle)}
              leading={
                <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                  <Icon icon={ApiGatewayIcon} size={16} />
                </span>
              }
            >
              <Button
                data-testid="unified-gateway-enter-mode-btn"
                data-voice-risk="never"
                disabled={!status.daemonReachable || enteringGatewayMode}
                loading={enteringGatewayMode}
                onClick={() => void handleEnterGatewayMode(false)}
                size="compact"
                tone="secondary"
              >
                {t(
                  enteringGatewayMode
                    ? m.gatewayModeEnteringButton
                    : m.gatewayModeEnterButton,
                )}
              </Button>
            </SettingRow>
          </SettingsCard>
        ) : null}

        <SettingsSection
          actions={
            <Button
              data-testid="unified-gateway-api-docs-btn"
              onClick={() => setDocsOpen(true)}
              size="compact"
              tone="ghost"
            >
              <Icon icon={BookOpen01Icon} size={13} />
              <span>{t(m.apiDocsButton)}</span>
              <Icon icon={ArrowUpRight01Icon} size={13} />
            </Button>
          }
          hint={t(m.sectionLocalAccessHint)}
          title={t(m.sectionLocalAccess)}
        >
          <SettingsCard data-testid="unified-gateway-endpoints-card">
            {localEndpoints.map((endpoint) => {
              const isCopied = copiedId === `ep-${endpoint.id}`;
              return (
                <div
                  className="flex items-center justify-between gap-3 px-4 py-2.5"
                  key={endpoint.id}
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-4">
                    <span className="shrink-0 text-xs font-medium text-muted-foreground sm:w-36">
                      {endpoint.label}
                    </span>
                    <code
                      className="min-w-0 flex-1 truncate font-mono text-xs text-foreground"
                      data-testid={`gateway-endpoint-${endpoint.id}`}
                      title={endpoint.url}
                    >
                      {endpoint.url}
                    </code>
                  </div>
                  <Button
                    aria-label={`${t(m.copyAction)} ${endpoint.label}`}
                    data-testid={`gateway-copy-endpoint-${endpoint.id}`}
                    onClick={() =>
                      void copyValue(`ep-${endpoint.id}`, endpoint.url)
                    }
                    size="compactIcon"
                    tone="ghost"
                  >
                    <Icon
                      className={isCopied ? "text-app-success" : undefined}
                      icon={isCopied ? Tick02Icon : Copy01Icon}
                      size={14}
                    />
                  </Button>
                </div>
              );
            })}
          </SettingsCard>
        </SettingsSection>

        <SettingsSection
          actions={
            models.length > 0 ? (
              <div className="relative w-44 sm:w-56">
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                >
                  <Icon icon={Search01Icon} size={13} />
                </span>
                <input
                  aria-label={t(m.modelsSearchAria)}
                  className="h-8 w-full rounded-lg border border-border bg-background pr-2.5 pl-8 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="unified-gateway-model-search"
                  onChange={(event) => setSearchTerm(event.target.value)}
                  placeholder={t(m.modelsSearchPlaceholder)}
                  type="search"
                  value={searchTerm}
                />
              </div>
            ) : null
          }
          meta={
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
              <span
                className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium text-foreground/80"
                data-testid="unified-gateway-model-count"
              >
                {models.length}
              </span>
              {models.length > 0 && exposedCount < models.length ? (
                <span>
                  {t(m.modelsExposedSummary, {
                    exposed: exposedCount,
                    total: models.length,
                  })}
                </span>
              ) : null}
            </span>
          }
          title={t(m.sectionModels)}
        >
          <SettingsCard
            data-testid="unified-gateway-models-card"
            divided={filteredModels.length > 0}
          >
            {models.length === 0 ? (
              <div
                className="flex flex-col items-center gap-3 px-6 py-9 text-center"
                data-testid="unified-gateway-models-empty"
              >
                <span className="flex size-10 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                  <Icon icon={AiChipIcon} size={18} />
                </span>
                <div className="max-w-sm space-y-1">
                  <p className="text-sm font-medium text-foreground">
                    {t(m.modelsEmptyTitle)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t(m.modelsEmptyDescription)}
                  </p>
                </div>
                <Link
                  className={buttonClassName({
                    size: "compact",
                    tone: "primary",
                  })}
                  data-testid="unified-gateway-install-models-link"
                  relative="path"
                  to="../models"
                >
                  {t(m.modelsEmptyAction)}
                </Link>
              </div>
            ) : filteredModels.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-6 py-8 text-center">
                <p className="text-sm font-medium text-foreground">
                  {t(m.modelsNoMatchTitle)}
                </p>
                <Button
                  onClick={() => setSearchTerm("")}
                  size="compact"
                  tone="ghost"
                >
                  {t(m.modelsNoMatchClear)}
                </Button>
              </div>
            ) : (
              filteredModels.map((model) => (
                <GatewayModelRow
                  copied={copiedId === `model-${model.id}`}
                  disabled={configMutation.isPending}
                  key={model.id}
                  model={model}
                  onCopyId={() => void copyValue(`model-${model.id}`, model.id)}
                  onToggleExpose={(next) =>
                    handleToggleModelExposure(model, next)
                  }
                />
              ))
            )}
          </SettingsCard>
        </SettingsSection>

        <SettingsSection
          hint={t(m.sectionLanAccessHint)}
          title={t(m.sectionLanAccess)}
        >
          <SettingsCard data-testid="unified-gateway-lan-card">
            <SettingRow
              description={t(m.lanSharingDescription)}
              label={
                <span className="flex flex-wrap items-center gap-2">
                  <span>{t(m.lanSharingLabel)}</span>
                  {airgapSuspendedLan ? (
                    <SettingsStatusBadge
                      className="h-5 px-2 text-[11px]"
                      data-testid="unified-gateway-lan-airgap-badge"
                      tone="warning"
                    >
                      <Icon icon={AirplaneModeIcon} size={12} />
                      <span>{t(m.lanAirgapBadge)}</span>
                    </SettingsStatusBadge>
                  ) : null}
                </span>
              }
              leading={
                <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                  <Icon icon={Wifi01Icon} size={16} />
                </span>
              }
            >
              <input
                aria-label={t(m.lanSharingLabel)}
                checked={status.lanEnabled}
                className="agent-connector-switch"
                data-testid="unified-gateway-lan-toggle"
                data-voice-risk="never"
                disabled={!status.daemonReachable || configMutation.isPending}
                onChange={(event) => {
                  const nextLan = event.target.checked;
                  if (nextLan) {
                    setConfirmLanEnableOpen(true);
                    return;
                  }
                  mutateConfig({ lanEnabled: false });
                }}
                role="switch"
                type="checkbox"
              />
            </SettingRow>

            {airgapSuspendedLan ? (
              <div
                className="flex items-start gap-2.5 bg-[var(--app-status-warning-surface)] px-4 py-3 text-app-warning"
                data-testid="unified-gateway-lan-airgap-notice"
                role="status"
              >
                <Icon
                  className="mt-0.5 shrink-0"
                  icon={AirplaneModeIcon}
                  size={15}
                />
                <div className="min-w-0 space-y-0.5">
                  <p className="text-xs font-medium">{t(m.lanAirgapTitle)}</p>
                  <p className="text-xs opacity-90">
                    {t(m.lanAirgapDescription)}
                  </p>
                </div>
              </div>
            ) : status.lanEnabled ? (
              <div
                className="space-y-3 px-4 py-3"
                data-testid="unified-gateway-lan-details"
              >
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t(m.lanUrlsLabel)}
                  </p>
                  {status.lanEffective && lanBaseUrls.length > 0 ? (
                    <div className="space-y-1">
                      {lanBaseUrls.map((url) => {
                        const isCopied = copiedId === `lan-${url}`;
                        return (
                          <div
                            className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/35 px-3 py-1.5"
                            key={url}
                          >
                            <code
                              className="min-w-0 flex-1 truncate font-mono text-xs text-foreground"
                              title={url}
                            >
                              {url}
                            </code>
                            <Button
                              aria-label={`${t(m.copyAction)} ${url}`}
                              onClick={() => void copyValue(`lan-${url}`, url)}
                              size="compactIcon"
                              tone="ghost"
                            >
                              <Icon
                                className={
                                  isCopied ? "text-app-success" : undefined
                                }
                                icon={isCopied ? Tick02Icon : Copy01Icon}
                                size={14}
                              />
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p
                      className="text-xs text-muted-foreground"
                      data-testid="unified-gateway-lan-unbound-notice"
                    >
                      {t(
                        status.running
                          ? m.lanNoInterfaceFound
                          : m.lanWaitingGatewayStart,
                      )}
                    </p>
                  )}
                </div>

                <div className="flex items-start gap-2 rounded-lg bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-app-warning">
                  <Icon
                    className="mt-0.5 shrink-0"
                    icon={Alert02Icon}
                    size={14}
                  />
                  <span>{t(m.lanPlaintextWarning)}</span>
                </div>
              </div>
            ) : null}
          </SettingsCard>
        </SettingsSection>

        <section aria-label={t(m.sectionAdvanced)}>
          <SettingsCard divided={advancedOpen}>
            <button
              aria-expanded={advancedOpen}
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="unified-gateway-advanced-toggle"
              onClick={handleToggleAdvanced}
              type="button"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">
                  {t(m.sectionAdvanced)}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                  {t(
                    status.authRequiredEffective
                      ? m.advancedSummaryAuthRequired
                      : m.advancedSummaryLocalhostOpen,
                    { port: String(effectivePort) },
                  )}
                </p>
              </div>
              <Icon
                className={cn(
                  "shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                  advancedOpen && "rotate-180",
                )}
                icon={ArrowDown01Icon}
                size={16}
              />
            </button>

            {advancedOpen ? (
              <>
                <SettingRow
                  description={t(m.portDescription)}
                  footer={
                    portValidationError ? (
                      <p
                        className="mt-2 text-xs text-app-danger"
                        data-testid="unified-gateway-port-error"
                        role="alert"
                      >
                        {portValidationError}
                      </p>
                    ) : null
                  }
                  label={t(m.portLabel)}
                >
                  <div className="flex items-center gap-2">
                    <input
                      aria-label={t(m.portInputAria)}
                      className="h-8 w-24 rounded-lg border border-border bg-background px-2.5 font-mono text-xs text-foreground tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid="unified-gateway-port-input"
                      inputMode="numeric"
                      max={MAX_PORT}
                      min={MIN_PORT}
                      onChange={(event) => {
                        setPortDraft(event.target.value);
                        setPortValidationError(null);
                      }}
                      onKeyDown={(event) => {
                        if (
                          isImeComposition(event) ||
                          event.keyCode === 229 ||
                          event.key === "Process"
                        ) {
                          return;
                        }
                        if (event.key === "Enter") handleSavePort();
                      }}
                      type="text"
                      value={displayedPortDraft}
                    />
                    <Button
                      data-testid="unified-gateway-port-save"
                      disabled={
                        !portDirty ||
                        !status.daemonReachable ||
                        configMutation.isPending
                      }
                      loading={configMutation.isPending && portDirty}
                      onClick={handleSavePort}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.portSave)}
                    </Button>
                  </div>
                </SettingRow>

                <SettingRow
                  description={t(m.apiKeyDescription)}
                  footer={
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      <code
                        className="min-w-0 flex-1 truncate rounded-lg border border-border bg-muted/40 px-2.5 py-1.5 font-mono text-xs text-foreground"
                        data-testid="unified-gateway-api-key-value"
                      >
                        {revealedSecret ?? (status.maskedApiKey || "—")}
                      </code>
                      <Button
                        aria-label={t(
                          revealedSecret ? m.apiKeyHideAria : m.apiKeyShowAria,
                        )}
                        data-testid="unified-gateway-api-key-reveal"
                        data-voice-risk="never"
                        disabled={
                          !status.hasApiKey ||
                          (revealedSecret === null && loadingSecret)
                        }
                        onClick={() => void handleToggleRevealSecret()}
                        size="compactIcon"
                        tone="secondary"
                      >
                        <Icon
                          icon={revealedSecret ? ViewOffSlashIcon : ViewIcon}
                          size={14}
                        />
                      </Button>
                      <Button
                        aria-label={t(m.apiKeyCopyAria)}
                        data-testid="unified-gateway-api-key-copy"
                        data-voice-risk="never"
                        disabled={!status.hasApiKey || loadingSecret}
                        onClick={() => void handleCopyApiKey()}
                        size="compactIcon"
                        tone="secondary"
                      >
                        <Icon
                          className={
                            copiedId === "api-key"
                              ? "text-app-success"
                              : undefined
                          }
                          icon={
                            copiedId === "api-key" ? Tick02Icon : Copy01Icon
                          }
                          size={14}
                        />
                      </Button>
                      <Button
                        data-testid="unified-gateway-api-key-reset"
                        data-voice-risk="never"
                        disabled={
                          !status.daemonReachable || rotateKeyMutation.isPending
                        }
                        onClick={() => setResetKeyOpen(true)}
                        size="compact"
                        tone="secondary"
                      >
                        <Icon icon={RefreshIcon} size={13} />
                        <span>{t(m.apiKeyResetButton)}</span>
                      </Button>
                      {revealedSecret ? (
                        <p
                          className="w-full text-[11px] tabular-nums text-muted-foreground"
                          data-testid="unified-gateway-api-key-autohide"
                        >
                          {t(uxr.gatewayKeyAutoHideHint, {
                            seconds: secretRemainingSeconds,
                          })}
                        </p>
                      ) : secretAutoHiddenNotice ? (
                        <p
                          className="w-full text-[11px] text-muted-foreground"
                          data-testid="unified-gateway-api-key-autohidden"
                          role="status"
                        >
                          {t(uxr.gatewayKeyAutoHiddenNotice)}
                        </p>
                      ) : null}
                    </div>
                  }
                  label={
                    <span className="inline-flex items-center gap-1.5">
                      <Icon
                        className="text-muted-foreground"
                        icon={Key01Icon}
                        size={14}
                      />
                      <span>{t(m.apiKeyLabel)}</span>
                    </span>
                  }
                />

                <SettingRow
                  description={
                    status.lanEnabled
                      ? t(m.allowUnauthLockedHint)
                      : t(m.allowUnauthDescription)
                  }
                  label={
                    <span className="flex flex-wrap items-center gap-2">
                      <span>{t(m.allowUnauthLabel)}</span>
                      {status.lanEnabled ? (
                        <SettingsStatusBadge
                          className="h-5 px-2 text-[11px]"
                          data-testid="unified-gateway-unauth-locked-badge"
                          tone="warning"
                        >
                          <Icon icon={LockIcon} size={11} />
                          <span>{t(m.allowUnauthLockedBadge)}</span>
                        </SettingsStatusBadge>
                      ) : null}
                    </span>
                  }
                >
                  <input
                    aria-label={t(m.allowUnauthLabel)}
                    checked={
                      !status.lanEnabled && status.allowUnauthenticatedLocalhost
                    }
                    className="agent-connector-switch"
                    data-testid="unified-gateway-allow-unauth-toggle"
                    data-voice-risk="never"
                    disabled={
                      status.lanEnabled ||
                      !status.daemonReachable ||
                      configMutation.isPending
                    }
                    onChange={(event) =>
                      mutateConfig({
                        allowUnauthenticatedLocalhost: event.target.checked,
                      })
                    }
                    role="switch"
                    type="checkbox"
                  />
                </SettingRow>

                <SettingRow
                  description={t(m.autoLoadIdleDescription)}
                  label={t(m.autoLoadIdleLabel)}
                >
                  <input
                    aria-label={t(m.autoLoadIdleLabel)}
                    checked={status.autoLoadIdle}
                    className="agent-connector-switch"
                    data-testid="unified-gateway-autoload-toggle"
                    disabled={
                      !status.daemonReachable || configMutation.isPending
                    }
                    onChange={(event) =>
                      mutateConfig({
                        autoLoadIdle: event.target.checked,
                      })
                    }
                    role="switch"
                    type="checkbox"
                  />
                </SettingRow>
              </>
            ) : null}
          </SettingsCard>
        </section>

        <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {metrics && (metrics.totalRequests ?? 0) > 0
              ? t(m.requestsSummary, { count: metrics.totalRequests })
              : null}
          </span>
          <Link
            className="inline-flex items-center gap-1 font-medium text-muted-foreground transition-colors hover:text-foreground"
            data-testid="unified-gateway-network-activity-link"
            relative="path"
            to="../system?tab=network"
          >
            <span>{t(m.networkActivityLink)}</span>
            <Icon icon={ArrowUpRight01Icon} size={13} />
          </Link>
        </div>
      </SettingsPageBody>

      <ApiDocsDrawer
        defaultModelId={defaultDocModelId}
        onClose={() => setDocsOpen(false)}
        onFetchSecret={fetchRawSecret}
        open={docsOpen}
        status={status}
      />

      {confirmLanEnableOpen ? (
        <ConfirmDialog
          confirmLabel={t(uxr.gatewayLanEnableConfirm)}
          confirmTone="danger"
          description={t(uxr.gatewayLanEnableDescription)}
          onCancel={() => setConfirmLanEnableOpen(false)}
          onConfirm={() =>
            mutateConfig({
              lanEnabled: true,
              allowUnauthenticatedLocalhost: false,
            })
          }
          pending={configMutation.isPending}
          title={t(uxr.gatewayLanEnableTitle)}
          voiceRisk="never"
        />
      ) : null}

      {confirmStopOpen ? (
        <ConfirmDialog
          confirmDisabled={isBusyToggle && !isStopping}
          confirmLabel={t(uxr.gatewayStopConfirm)}
          confirmTone="danger"
          description={t(uxr.gatewayStopDescription)}
          onCancel={() => setConfirmStopOpen(false)}
          onConfirm={handleStopGateway}
          pending={isStopping}
          title={t(uxr.gatewayStopTitle)}
          voiceRisk="never"
        />
      ) : null}

      {resetKeyOpen ? (
        <ConfirmDialog
          confirmLabel={t(m.apiKeyResetDialogConfirm)}
          confirmTone="danger"
          description={t(m.apiKeyResetDialogDescription)}
          onCancel={() => setResetKeyOpen(false)}
          onConfirm={handleRotateKey}
          pending={rotateKeyMutation.isPending}
          title={t(m.apiKeyResetDialogTitle)}
        />
      ) : null}

      {busyConfirmCount !== null ? (
        <ConfirmDialog
          confirmLabel={t(m.gatewayModeBusyDialogConfirm)}
          confirmTone="danger"
          description={t(m.gatewayModeBusyDialogDescription, {
            count: busyConfirmCount,
          })}
          onCancel={() => setBusyConfirmCount(null)}
          onConfirm={() => void handleEnterGatewayMode(true)}
          pending={enteringGatewayMode}
          title={t(m.gatewayModeBusyDialogTitle)}
        />
      ) : null}
    </SettingsPage>
  );
}

function GatewayModelRow({
  model,
  copied,
  disabled,
  onCopyId,
  onToggleExpose,
}: {
  readonly model: DesktopUnifiedGatewayModelEntry;
  readonly copied: boolean;
  readonly disabled: boolean;
  readonly onCopyId: () => void;
  readonly onToggleExpose: (next: boolean) => void;
}) {
  const t = useT();
  const isLoaded = model.state === "loaded";
  const isLoading = model.state === "loading";

  return (
    <div
      className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
      data-testid={`gateway-model-row-${model.id}`}
    >
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <p className="truncate text-sm font-medium text-foreground">
            {model.name}
          </p>
          <span className="inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full bg-muted px-2 text-[11px] font-medium text-foreground/85">
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 rounded-full",
                isLoaded
                  ? "bg-app-success"
                  : isLoading
                    ? "bg-app-warning"
                    : "bg-muted-foreground/50",
              )}
            />
            <span>
              {t(
                isLoaded
                  ? m.modelStateLoaded
                  : isLoading
                    ? m.modelStateLoading
                    : m.modelStateStandby,
              )}
            </span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          <code className="max-w-full truncate rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground/80">
            {model.id}
          </code>
          <button
            aria-label={t(m.modelCopyIdAria, { id: model.id })}
            className="inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid={`gateway-copy-model-${model.id}`}
            onClick={onCopyId}
            type="button"
          >
            <Icon
              className={copied ? "text-app-success" : undefined}
              icon={copied ? Tick02Icon : Copy01Icon}
              size={12}
            />
          </button>
          {(Array.isArray(model.capabilities) && model.capabilities.length > 0
            ? model.capabilities
            : model.kind === "embedding"
              ? ["embedding"]
              : model.kind === "asr"
                ? ["audio_transcription"]
                : model.kind === "tts"
                  ? ["audio_speech"]
                  : model.kind === "image_generation"
                    ? ["image_generation"]
                    : [
                        "chat",
                        ...(model.vision ? ["vision"] : []),
                        ...(model.reasoning ? ["reasoning"] : []),
                      ]
          ).map((cap) => {
            const label =
              cap === "chat"
                ? t(m.modelCapabilityChat)
                : cap === "vision"
                  ? t(m.modelCapabilityVision)
                  : cap === "reasoning"
                    ? t(m.modelCapabilityReasoning)
                    : cap === "embedding"
                      ? t(m.modelCapabilityEmbedding)
                      : cap === "audio_transcription"
                        ? t(m.modelCapabilityAsr)
                        : cap === "audio_speech"
                          ? t(m.modelCapabilityTts)
                          : cap === "image_generation"
                            ? t(m.modelCapabilityImageGen)
                            : cap;
            return (
              <span className="rounded bg-muted/50 px-1.5 py-0.5" key={cap}>
                {label}
              </span>
            );
          })}
          {model.engine ? (
            <span className="rounded bg-muted/50 px-1.5 py-0.5 font-mono uppercase">
              {model.engine}
            </span>
          ) : null}
          <span className="tabular-nums">
            {t(m.modelSlots, {
              count:
                typeof model.maxConcurrency === "number" &&
                Number.isFinite(model.maxConcurrency)
                  ? model.maxConcurrency
                  : 1,
            })}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-end gap-2">
        <input
          aria-label={t(m.modelExposeAria, { name: model.name })}
          checked={model.exposed}
          className="agent-connector-switch"
          data-testid={`gateway-expose-model-${model.id}`}
          disabled={disabled}
          onChange={(event) => onToggleExpose(event.target.checked)}
          role="switch"
          type="checkbox"
        />
      </div>
    </div>
  );
}
