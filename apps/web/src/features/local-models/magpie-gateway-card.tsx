import {
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  ClipboardCopyIcon,
  InformationCircleIcon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { StatusPill } from "@/components/ui/status-pill";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import {
  tenantAgentAvailabilityQueryKey,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryKey,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { useScopedActionLock } from "@/lib/use-scoped-action-lock";

import {
  countMagpieRouteGroups,
  deriveMagpieCardState,
  fetchLocalGatewayStatus,
  formatMagpieAttributionId,
  getTakenOverRuntimes,
  handshakeDelayForAttempt,
  isExternalGatewayPiModel,
  isLocalLibraryPiModel,
  type LocalGatewayFallbackPolicy,
  type LocalGatewayRuntimeCapability,
  type LocalGatewayView,
  localGatewayModelsQueryKey,
  localGatewayModelsQueryOptions,
  localGatewayQueryKey,
  MAGPIE_HANDSHAKE_MAX_ATTEMPTS,
  MAGPIE_HANDSHAKE_MAX_DURATION_MS,
  MAGPIE_HANDSHAKE_REQUEST_TIMEOUT_MS,
  normalizeGatewayCapabilities,
  restoreLocalGateway,
  takeoverLocalGateway,
} from "./local-gateway-queries";
import {
  invalidateOfflineComputer,
  localModelsQueryKey,
} from "./local-models-queries";
import { joinList } from "./local-models-rules";
import { magpieGatewayMessages as m } from "./magpie-gateway.messages";
import { MagpieInstallDialog } from "./magpie-install-dialog";
import {
  MagpieLocalBackendsStrip,
  runtimeLabel,
} from "./magpie-local-backends-strip";
import { modelSourceQueryKey } from "./model-source-queries";

export type MagpieGatewayCardPlacement = "banner" | "byok";

function capabilityReasonCopy(
  capability: LocalGatewayRuntimeCapability,
  airlockActive: boolean,
  t: Translate,
): string | undefined {
  switch (capability.reason_code) {
    case "PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL":
      return t(m.reasonGeminiAirlock);
    case "EXTGW_UNSUPPORTED_PROTOCOL":
      return t(
        airlockActive ? m.reasonGeminiAirlock : m.reasonGeminiUnsupported,
      );
    case "EXTGW_HERMES_IGNORE_USER_CONFIG":
      return t(m.reasonHermesDirect);
    case "EXTGW_PROPRIETARY_AUTH":
      return t(m.reasonProprietaryDirect);
    default:
      if (capability.status === "paused_unsupported_protocol") {
        return t(
          airlockActive ? m.reasonGeminiAirlock : m.reasonGeminiUnsupported,
        );
      }
      if (capability.status === "direct_only") {
        return t(m.reasonProprietaryDirect);
      }
      return undefined;
  }
}

function fallbackPolicyCopy(
  policy: LocalGatewayFallbackPolicy,
  t: Translate,
): string {
  switch (policy) {
    case "local_omlx":
      return t(m.fallbackLocalOmlx);
    case "direct":
      return t(m.fallbackDirect);
    default:
      return t(m.fallbackFailFast);
  }
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

/**
 * Lightweight 1-line entry rendered at the bottom of the Subscription tab when
 * Magpie is not yet detected/active, steering multi-subscription users to the
 * zero-form Magpie guide without adding a 5th top-level tab.
 */
export function MagpieSubscriptionEntry({
  disabled = false,
  onOpenGuide,
}: {
  readonly disabled?: boolean;
  readonly onOpenGuide: () => void;
}) {
  const t = useT();
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/60 bg-card px-5 py-3.5 text-sm shadow-outline"
      data-gateway="extgw-magpie"
      data-gateway-slot="subscription-entry"
    >
      <span className="min-w-0 flex-1 text-muted-foreground">
        {t(m.subscriptionEntryText)}
      </span>
      <Button
        disabled={disabled}
        onClick={onOpenGuide}
        size="compact"
        tone="subtle"
      >
        {t(m.subscriptionEntryAction)}
      </Button>
    </div>
  );
}

export interface MagpieGatewayCardProps {
  readonly computerId: string;
  readonly computerName: string;
  readonly isLocalDesktop?: boolean;
  readonly offline?: boolean;
  readonly onRestored?: () => void;
  readonly onSwitchToLocal?: () => void;
  readonly onTakenOver?: () => void;
  readonly placement?: MagpieGatewayCardPlacement;
  readonly tenantId: string;
  readonly view: LocalGatewayView | undefined;
  readonly viewerIsOwner?: boolean;
}

/**
 * Orthogonal 7-state zero-form card for the local Magpie model gateway
 * (`extgw-magpie`), isolated from `ModelSourceMode` and legacy telemetry UI.
 */
export function MagpieGatewayCard({
  computerId,
  computerName,
  isLocalDesktop = false,
  offline = false,
  onRestored,
  onSwitchToLocal,
  onTakenOver,
  placement = "banner",
  tenantId,
  view,
  viewerIsOwner = true,
}: MagpieGatewayCardProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const readOnly = !viewerIsOwner || view?.viewer_is_owner === false;
  const computerOffline = offline || view?.online === false;
  const status = view?.status;

  const [waitingHandshake, setWaitingHandshake] = useState(false);
  const [handshakeAttempt, setHandshakeAttempt] = useState(0);
  const [handshakeTimedOut, setHandshakeTimedOut] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [installDialogOpen, setInstallDialogOpen] = useState(false);
  const [busyConfirm, setBusyConfirm] = useState<"takeover" | "restore" | null>(
    null,
  );
  const [showInlineUndo, setShowInlineUndo] = useState(false);
  const [restoredNotice, setRestoredNotice] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedAgentId, setCopiedAgentId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const activeScopeRef = useRef(`${tenantId}\0${computerId}`);
  const gatewaySwitchLock = useScopedActionLock(tenantId, computerId);
  const detailsPanelId = useId();

  useEffect(() => {
    activeScopeRef.current = `${tenantId}\0${computerId}`;
  }, [computerId, tenantId]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  // Fetch the chat-only model catalog only when Magpie is ready (to surface
  // unambiguous route groups without adding noise while uninstalled/stopped).
  const shouldFetchModels = Boolean(
    !readOnly &&
    !computerOffline &&
    view?.supported !== false &&
    status?.probe?.ready &&
    status.model_count > 0,
  );
  const modelsQuery = useQuery({
    ...localGatewayModelsQueryOptions(client, tenantId, computerId),
    enabled: shouldFetchModels,
  });

  // Reuse shared TanStack Query caches for agents and availability on this Computer.
  const canReadAgents = Boolean(
    !readOnly && !computerOffline && view?.supported !== false && status,
  );
  const agentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: canReadAgents,
  });
  const availabilityQuery = useQuery({
    ...tenantAgentAvailabilityQueryOptions(client, tenantId),
    enabled: canReadAgents,
  });

  const computerAgents = useMemo(() => {
    const items = Array.isArray(agentsQuery.data?.items)
      ? agentsQuery.data.items
      : [];
    return items.filter(
      (agent) =>
        agent?.runtime?.placement?.type === "local" &&
        agent.runtime.placement.computer_id === computerId,
    );
  }, [agentsQuery.data?.items, computerId]);

  const takenOverRuntimeSet = useMemo(
    () => getTakenOverRuntimes(status),
    [status],
  );

  const normalizedCapabilities = useMemo(
    () => normalizeGatewayCapabilities(status?.capabilities),
    [status?.capabilities],
  );

  const eligibleRuntimeSet = useMemo(() => {
    const runtimes = new Set<string>();
    for (const capability of normalizedCapabilities) {
      if (capability.takeover_eligible && capability.runtime) {
        runtimes.add(capability.runtime);
      }
    }
    return runtimes;
  }, [normalizedCapabilities]);

  const managedAttributionAgents = useMemo(
    () =>
      computerAgents.filter((agent) => {
        const runtimeType = agent?.runtime?.placement?.runtime_type;
        if (!runtimeType || !takenOverRuntimeSet.has(runtimeType)) {
          return false;
        }
        if (runtimeType === "pi") {
          return isExternalGatewayPiModel(agent.runtime?.model);
        }
        return true;
      }),
    [computerAgents, takenOverRuntimeSet],
  );

  const busyIds = useMemo(() => {
    const items = Array.isArray(availabilityQuery.data?.items)
      ? availabilityQuery.data.items
      : [];
    return new Set(
      items
        .filter(
          (item) =>
            Boolean(item?.actor_id) &&
            (item.availability?.active_task_count ?? 0) > 0,
        )
        .map((item) => item.actor_id),
    );
  }, [availabilityQuery.data?.items]);

  const takeoverBusyAgentNames = useMemo(
    () =>
      computerAgents
        .filter((agent) => {
          const actorId = agent?.actor?.id;
          if (!actorId || !busyIds.has(actorId)) return false;
          const runtimeType = agent.runtime?.placement?.runtime_type;
          if (!runtimeType || !eligibleRuntimeSet.has(runtimeType)) {
            return false;
          }
          if (
            runtimeType === "pi" &&
            isLocalLibraryPiModel(agent.runtime?.model)
          ) {
            return false;
          }
          return true;
        })
        .map((agent) => agent.actor?.display_name ?? agent.actor?.id ?? "")
        .filter(Boolean),
    [busyIds, computerAgents, eligibleRuntimeSet],
  );

  const restoreBusyAgentNames = useMemo(
    () =>
      managedAttributionAgents
        .filter((agent) => {
          const actorId = agent?.actor?.id;
          return Boolean(actorId && busyIds.has(actorId));
        })
        .map((agent) => agent.actor?.display_name ?? agent.actor?.id ?? "")
        .filter(Boolean),
    [busyIds, managedAttributionAgents],
  );

  const invalidateAfterGatewayChange = useCallback(
    (targetTenantId = tenantId, targetComputerId = computerId) => {
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: localModelsQueryKey(targetTenantId, targetComputerId),
        }),
        queryClient.invalidateQueries({
          queryKey: localComputersQueryKey(targetTenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: modelSourceQueryKey(targetTenantId, targetComputerId),
        }),
        queryClient.invalidateQueries({
          queryKey: localGatewayModelsQueryKey(
            targetTenantId,
            targetComputerId,
          ),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(targetTenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(targetTenantId),
        }),
      ]);
    },
    [computerId, queryClient, tenantId],
  );

  const recheckMutation = useMutation({
    mutationFn: () =>
      fetchLocalGatewayStatus(client, tenantId, computerId, { force: true }),
    onError: (error) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        void invalidateOfflineComputer(queryClient, tenantId, computerId);
        return;
      }
      setActionError(t(m.probeFailed));
    },
    onMutate: () => {
      setActionError(null);
    },
    onSuccess: (nextView) => {
      queryClient.setQueryData(
        localGatewayQueryKey(tenantId, computerId),
        nextView,
      );
      if (nextView.status?.probe?.ready) {
        setWaitingHandshake(false);
        setHandshakeTimedOut(false);
        void queryClient.invalidateQueries({
          queryKey: localGatewayModelsQueryKey(tenantId, computerId),
        });
      }
    },
  });

  interface GatewaySwitchVars {
    readonly computerId: string;
    readonly seq: number;
    readonly tenantId: string;
  }

  const takeoverMutation = useMutation({
    mutationFn: ({
      computerId: targetComputerId,
      tenantId: targetTenantId,
    }: GatewaySwitchVars) =>
      takeoverLocalGateway(client, targetTenantId, targetComputerId),
    onError: (error, vars) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        void invalidateOfflineComputer(
          queryClient,
          vars.tenantId,
          vars.computerId,
        );
        return;
      }
      if (activeScopeRef.current === `${vars.tenantId}\0${vars.computerId}`) {
        setActionError(t(m.takeoverFailed));
      }
    },
    onMutate: () => {
      setActionError(null);
      setRestoredNotice(false);
    },
    onSettled: (_data, _error, vars) => {
      gatewaySwitchLock.release(vars.seq);
    },
    onSuccess: (nextView, vars) => {
      queryClient.setQueryData(
        localGatewayQueryKey(vars.tenantId, vars.computerId),
        nextView,
      );
      if (activeScopeRef.current === `${vars.tenantId}\0${vars.computerId}`) {
        setWaitingHandshake(false);
        setHandshakeTimedOut(false);
        setShowInlineUndo(true);
        onTakenOver?.();
      }
      invalidateAfterGatewayChange(vars.tenantId, vars.computerId);
    },
  });

  const restoreMutation = useMutation({
    mutationFn: ({
      computerId: targetComputerId,
      tenantId: targetTenantId,
    }: GatewaySwitchVars) =>
      restoreLocalGateway(client, targetTenantId, targetComputerId),
    onError: (error, vars) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        void invalidateOfflineComputer(
          queryClient,
          vars.tenantId,
          vars.computerId,
        );
        return;
      }
      if (activeScopeRef.current === `${vars.tenantId}\0${vars.computerId}`) {
        setActionError(t(m.restoreFailed));
      }
    },
    onMutate: () => {
      setActionError(null);
      setShowInlineUndo(false);
    },
    onSettled: (_data, _error, vars) => {
      gatewaySwitchLock.release(vars.seq);
    },
    onSuccess: (nextView, vars) => {
      queryClient.setQueryData(
        localGatewayQueryKey(vars.tenantId, vars.computerId),
        nextView,
      );
      if (activeScopeRef.current === `${vars.tenantId}\0${vars.computerId}`) {
        if (onRestored) {
          onRestored();
        } else {
          setRestoredNotice(true);
        }
      }
      invalidateAfterGatewayChange(vars.tenantId, vars.computerId);
    },
  });

  const activeTakeoverPending =
    takeoverMutation.isPending &&
    takeoverMutation.variables?.tenantId === tenantId &&
    takeoverMutation.variables?.computerId === computerId;
  const activeRestorePending =
    restoreMutation.isPending &&
    restoreMutation.variables?.tenantId === tenantId &&
    restoreMutation.variables?.computerId === computerId;
  const isSwitching = activeTakeoverPending || activeRestorePending;
  const cardState = deriveMagpieCardState({
    computerOffline,
    isSwitching,
    view,
    waitingHandshake,
  });

  // S2 visible-tab handshake polling: 2s -> 5s -> 15s backoff, 2500ms Abort ceiling,
  // hard stop after 5 minutes or 45 attempts, pausing immediately when tab hides.
  useEffect(() => {
    if (
      cardState !== "waiting_handshake" ||
      handshakeTimedOut ||
      readOnly ||
      computerOffline
    ) {
      return;
    }

    let cancelled = false;
    let timerId: number | null = null;
    let inFlightAbort: AbortController | null = null;
    const startedAt = Date.now();
    let attempts = 0;

    const clearPending = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      if (inFlightAbort) {
        inFlightAbort.abort();
        inFlightAbort = null;
      }
    };

    const scheduleNext = () => {
      if (cancelled) return;
      if (document.visibilityState !== "visible") return;
      const elapsed = Date.now() - startedAt;
      if (
        attempts >= MAGPIE_HANDSHAKE_MAX_ATTEMPTS ||
        elapsed >= MAGPIE_HANDSHAKE_MAX_DURATION_MS
      ) {
        setHandshakeTimedOut(true);
        return;
      }
      const delay = handshakeDelayForAttempt(attempts);
      timerId = window.setTimeout(() => {
        timerId = null;
        void runAttempt();
      }, delay);
    };

    const runAttempt = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      const elapsed = Date.now() - startedAt;
      if (
        attempts >= MAGPIE_HANDSHAKE_MAX_ATTEMPTS ||
        elapsed >= MAGPIE_HANDSHAKE_MAX_DURATION_MS
      ) {
        setHandshakeTimedOut(true);
        return;
      }
      attempts += 1;
      setHandshakeAttempt(attempts);

      const controller = new AbortController();
      inFlightAbort = controller;
      const abortTimer = window.setTimeout(
        () => controller.abort(),
        MAGPIE_HANDSHAKE_REQUEST_TIMEOUT_MS,
      );

      try {
        const nextView = await fetchLocalGatewayStatus(
          client,
          tenantId,
          computerId,
          { force: true, signal: controller.signal },
        );
        if (cancelled) return;
        queryClient.setQueryData(
          localGatewayQueryKey(tenantId, computerId),
          nextView,
        );
        if (nextView.status?.probe?.ready) {
          setWaitingHandshake(false);
          setHandshakeTimedOut(false);
          void queryClient.invalidateQueries({
            queryKey: localGatewayModelsQueryKey(tenantId, computerId),
          });
          return;
        }
        if (!nextView.online || nextView.supported === false) {
          setWaitingHandshake(false);
          return;
        }
      } catch (error) {
        if (cancelled) return;
        if (
          error instanceof TeamHubError &&
          error.code === "LOCAL_COMPUTER_OFFLINE"
        ) {
          setWaitingHandshake(false);
          void invalidateOfflineComputer(queryClient, tenantId, computerId);
          return;
        }
        if (!isAbortError(error)) {
          // Transient polling errors stay quiet until manual recheck or hard stop.
        }
      } finally {
        window.clearTimeout(abortTimer);
        if (inFlightAbort === controller) {
          inFlightAbort = null;
        }
      }
      scheduleNext();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        if (timerId === null && inFlightAbort === null) {
          scheduleNext();
        }
      } else {
        clearPending();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    if (document.visibilityState === "visible") {
      scheduleNext();
    }

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      clearPending();
    };
  }, [
    cardState,
    client,
    computerId,
    computerOffline,
    handshakeTimedOut,
    queryClient,
    readOnly,
    tenantId,
  ]);

  if (cardState === "hidden") {
    return null;
  }

  const capabilities = normalizedCapabilities;
  const directOnlyCapabilities = capabilities.filter(
    (item) => item.status === "direct_only",
  );
  const pausedCapabilities = capabilities.filter(
    (item) => item.status === "paused_unsupported_protocol",
  );
  const eligibleCapabilities = capabilities.filter(
    (item) => item.takeover_eligible,
  );
  const routeGroupCount = countMagpieRouteGroups(modelsQuery.data?.models);
  const modelCount =
    typeof status?.model_count === "number" &&
    Number.isFinite(status.model_count) &&
    status.model_count >= 0
      ? status.model_count
      : 0;

  function dispatchTakeover() {
    const token = gatewaySwitchLock.tryAcquire(tenantId, computerId);
    if (!token) return;
    try {
      takeoverMutation.mutate({
        computerId: token.computerId,
        seq: token.seq,
        tenantId: token.tenantId,
      });
    } catch (error) {
      gatewaySwitchLock.release(token.seq);
      throw error;
    }
  }

  function dispatchRestore() {
    const token = gatewaySwitchLock.tryAcquire(tenantId, computerId);
    if (!token) return;
    try {
      restoreMutation.mutate({
        computerId: token.computerId,
        seq: token.seq,
        tenantId: token.tenantId,
      });
    } catch (error) {
      gatewaySwitchLock.release(token.seq);
      throw error;
    }
  }

  function handleTakeoverClick() {
    if (readOnly || computerOffline || isSwitching) return;
    if (takeoverBusyAgentNames.length > 0) {
      setBusyConfirm("takeover");
      return;
    }
    dispatchTakeover();
  }

  function handleRestoreClick() {
    if (readOnly || computerOffline || isSwitching) return;
    if (restoreBusyAgentNames.length > 0 || (status?.active_leases ?? 0) > 0) {
      setBusyConfirm("restore");
      return;
    }
    dispatchRestore();
  }

  function startHandshakeWaiting() {
    setInstallDialogOpen(false);
    setActionError(null);
    setHandshakeAttempt(0);
    setHandshakeTimedOut(false);
    setWaitingHandshake(true);
    recheckMutation.mutate();
  }

  async function copyAttribution(agentActorId: string, attributionId: string) {
    try {
      await navigator.clipboard?.writeText(attributionId);
      setCopiedAgentId(agentActorId);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedAgentId(null);
      }, 2_000);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  const readyHeadline =
    modelCount > 0 && routeGroupCount > 0
      ? t(m.readyTitleModelsAndGroups, {
          groups: t(m.routeGroupCount, { count: routeGroupCount }),
          models: t(m.chatModelCount, { count: modelCount }),
        })
      : modelCount > 0
        ? t(m.readyTitleModels, { count: modelCount })
        : t(m.readyTitleNoCount);

  const takenOverHeadline =
    modelCount > 0 && routeGroupCount > 0
      ? t(m.takenOverTitleModelsAndGroups, {
          groups: t(m.routeGroupCount, { count: routeGroupCount }),
          models: t(m.chatModelCount, { count: modelCount }),
        })
      : modelCount > 0
        ? t(m.takenOverTitleModels, { count: modelCount })
        : t(m.takenOverTitleNoCount);

  const activeBusyAgentNames =
    busyConfirm === "takeover" ? takeoverBusyAgentNames : restoreBusyAgentNames;

  const isWarningSurface =
    cardState === "offline" && Boolean(status?.enabled) && !computerOffline;

  const badgeTone = (() => {
    switch (cardState) {
      case "taken_over":
      case "ready":
        return "success" as const;
      case "offline":
      case "stopped":
        return "warning" as const;
      case "waiting_handshake":
      case "switching":
        return "info" as const;
      default:
        return "neutral" as const;
    }
  })();

  const badgeText = (() => {
    switch (cardState) {
      case "taken_over":
        return t(m.badgeActive);
      case "ready":
        return t(m.badgeReady);
      case "offline":
        return t(m.badgeOffline);
      case "stopped":
        return t(m.badgeStopped);
      case "waiting_handshake":
        return t(m.badgeWaiting);
      case "switching":
        return t(m.badgeSwitching);
      default:
        return t(m.badgeNotInstalled);
    }
  })();

  const headline = (() => {
    switch (cardState) {
      case "taken_over":
        return takenOverHeadline;
      case "ready":
        return readyHeadline;
      case "waiting_handshake":
        return t(m.waitingTitle);
      case "switching":
        return activeTakeoverPending
          ? t(m.switchingTakeover)
          : t(m.switchingRestore);
      case "offline":
        return computerOffline
          ? t(m.computerOfflineTitle)
          : t(m.gatewayOfflineTitle);
      case "stopped":
        if (status?.probe?.code === "port_mismatch") {
          return t(m.portMismatchTitle);
        }
        if (status?.probe?.code === "timeout") {
          return t(m.timeoutTitle);
        }
        return t(m.stoppedTitle);
      default:
        return t(m.notInstalledTitle);
    }
  })();

  const description = (() => {
    switch (cardState) {
      case "taken_over":
        return t(m.takenOverSummary);
      case "ready":
        return t(m.readyDescription);
      case "waiting_handshake":
        return handshakeTimedOut
          ? t(m.waitingTimedOut)
          : t(m.waitingDescription);
      case "switching":
        return undefined;
      case "offline":
        if (computerOffline) {
          return t(m.computerOfflineDescription, { computer: computerName });
        }
        return status?.airlock_active
          ? t(m.gatewayOfflineAirlockDescription)
          : t(m.gatewayOfflineDescription);
      case "stopped":
        if (status?.probe?.code === "port_mismatch") {
          return t(m.portMismatchDescription);
        }
        if (status?.probe?.code === "timeout") {
          return t(m.timeoutDescription);
        }
        return t(m.stoppedDescription);
      default:
        return t(m.notInstalledDescription);
    }
  })();

  return (
    <>
      <section
        aria-busy={cardState === "switching" || undefined}
        aria-label={t(m.sectionLabel)}
        className={cn(
          "mt-5 rounded-2xl p-5 shadow-outline transition-colors duration-150 motion-reduce:transition-none",
          isWarningSurface
            ? "border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]"
            : "bg-card",
        )}
        data-gateway="extgw-magpie"
        data-gateway-placement={placement}
        data-gateway-state={cardState}
      >
        <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-start">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="flex items-center gap-2 text-[15px] font-semibold tracking-[-0.015em] text-foreground">
                {cardState === "switching" ? (
                  <Spinner
                    className="motion-safe:animate-spin motion-reduce:animate-none"
                    size={15}
                  />
                ) : null}
                <span>{headline}</span>
              </h2>
              <StatusPill tone={badgeTone}>{badgeText}</StatusPill>
              {status?.airlock_active &&
              (cardState === "ready" ||
                cardState === "taken_over" ||
                cardState === "offline") ? (
                <StatusPill tone="info">{t(m.badgeAirlock)}</StatusPill>
              ) : null}
              {readOnly ? (
                <StatusPill tone="neutral">{t(m.badgeReadOnly)}</StatusPill>
              ) : null}
            </div>

            {description ? (
              <p
                className={cn(
                  "mt-1 text-sm",
                  isWarningSurface
                    ? "text-foreground/85"
                    : "text-muted-foreground",
                )}
              >
                {description}
              </p>
            ) : null}

            {cardState === "waiting_handshake" &&
            !handshakeTimedOut &&
            handshakeAttempt > 0 ? (
              <p className="mt-1.5 text-xs text-muted-foreground" role="status">
                {t(m.waitingProgress, {
                  attempt: handshakeAttempt,
                  max: MAGPIE_HANDSHAKE_MAX_ATTEMPTS,
                })}
              </p>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {cardState === "not_installed" && !readOnly ? (
              <>
                <Button
                  className="rounded-lg"
                  data-voice-risk="confirm"
                  disabled={computerOffline}
                  onClick={() => setInstallDialogOpen(true)}
                  size="compact"
                  tone="primary"
                >
                  {t(m.installAction)}
                </Button>
                <Button
                  disabled={computerOffline || recheckMutation.isPending}
                  loading={recheckMutation.isPending}
                  onClick={() => recheckMutation.mutate()}
                  size="compact"
                  tone="subtle"
                >
                  {recheckMutation.isPending ? null : (
                    <Icon icon={RefreshIcon} size={14} />
                  )}
                  {t(m.checkAgainAction)}
                </Button>
              </>
            ) : null}

            {cardState === "waiting_handshake" && !readOnly ? (
              <>
                <Button
                  className="rounded-lg"
                  disabled={computerOffline || recheckMutation.isPending}
                  loading={recheckMutation.isPending}
                  onClick={() => {
                    setHandshakeTimedOut(false);
                    recheckMutation.mutate();
                  }}
                  size="compact"
                  tone="primary"
                >
                  {t(handshakeTimedOut ? m.checkAgainAction : m.checkNowAction)}
                </Button>
                <Button
                  onClick={() => {
                    setWaitingHandshake(false);
                    setHandshakeTimedOut(false);
                  }}
                  size="compact"
                  tone="subtle"
                >
                  {t(m.stopWaitingAction)}
                </Button>
              </>
            ) : null}

            {cardState === "stopped" && !readOnly ? (
              <Button
                className="rounded-lg"
                disabled={computerOffline || recheckMutation.isPending}
                loading={recheckMutation.isPending}
                onClick={() => recheckMutation.mutate()}
                size="compact"
                tone="primary"
              >
                {recheckMutation.isPending ? null : (
                  <Icon icon={RefreshIcon} size={14} />
                )}
                {t(m.checkAgainAction)}
              </Button>
            ) : null}

            {cardState === "ready" && !readOnly ? (
              <>
                <Button
                  className="rounded-lg"
                  data-voice-risk="confirm"
                  disabled={computerOffline || isSwitching}
                  onClick={handleTakeoverClick}
                  size="compact"
                  tone="primary"
                >
                  {t(m.takeoverAction)}
                </Button>
                <Button
                  disabled={computerOffline || recheckMutation.isPending}
                  loading={recheckMutation.isPending}
                  onClick={() => recheckMutation.mutate()}
                  size="compact"
                  tone="subtle"
                >
                  {recheckMutation.isPending ? null : (
                    <Icon icon={RefreshIcon} size={14} />
                  )}
                  {t(m.recheckAction)}
                </Button>
              </>
            ) : null}

            {cardState === "taken_over" ? (
              <>
                <Button
                  aria-controls={detailsPanelId}
                  aria-expanded={detailsOpen}
                  onClick={() => setDetailsOpen((current) => !current)}
                  size="compact"
                  tone="subtle"
                >
                  <Icon
                    className={cn(
                      "transition-transform duration-150 motion-reduce:transition-none",
                      detailsOpen && "rotate-180",
                    )}
                    icon={ArrowDown01Icon}
                    size={14}
                  />
                  {t(
                    detailsOpen ? m.collapseDetailsAction : m.showDetailsAction,
                  )}
                </Button>
                {!readOnly ? (
                  <Button
                    data-voice-risk="confirm"
                    disabled={computerOffline || isSwitching}
                    onClick={handleRestoreClick}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.restoreAction)}
                  </Button>
                ) : null}
              </>
            ) : null}

            {cardState === "offline" && !readOnly ? (
              <>
                <Button
                  className="rounded-lg"
                  disabled={computerOffline || recheckMutation.isPending}
                  loading={recheckMutation.isPending}
                  onClick={() => recheckMutation.mutate()}
                  size="compact"
                  tone="primary"
                >
                  {recheckMutation.isPending ? null : (
                    <Icon icon={RefreshIcon} size={14} />
                  )}
                  {t(m.recheckAction)}
                </Button>
                {onSwitchToLocal && status?.enabled ? (
                  <Button
                    disabled={computerOffline}
                    onClick={onSwitchToLocal}
                    size="compact"
                    tone="subtle"
                  >
                    {t(m.switchLocalOmlxAction)}
                  </Button>
                ) : null}
                {status?.enabled ? (
                  <Button
                    data-voice-risk="confirm"
                    disabled={computerOffline || isSwitching}
                    onClick={handleRestoreClick}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.restoreAction)}
                  </Button>
                ) : null}
              </>
            ) : null}
          </div>
        </div>

        {/* Inline undo banner immediately after idle one-click takeover */}
        {cardState === "taken_over" && showInlineUndo && !readOnly ? (
          <div
            className="mt-3.5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--app-status-success-surface)] px-3.5 py-2 text-xs text-app-success"
            role="status"
          >
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              {t(m.takenOverJustNow)}
            </span>
            <button
              className="font-medium underline underline-offset-2 transition-opacity hover:opacity-80 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              data-voice-risk="confirm"
              disabled={computerOffline || isSwitching}
              onClick={handleRestoreClick}
              type="button"
            >
              {t(m.undoAction)}
            </button>
          </div>
        ) : null}

        {/* Confirmation notice after one-click restore */}
        {restoredNotice && cardState !== "taken_over" ? (
          <div className="mt-3.5">
            <FormFeedback tone="success">{t(m.restoredNotice)}</FormFeedback>
          </div>
        ) : null}

        {/* Pre-takeover dynamic runtime summary on Ready card */}
        {cardState === "ready" && capabilities.length > 0 ? (
          <div className="mt-3.5 space-y-2 border-t border-border/45 pt-3 text-xs">
            {eligibleCapabilities.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {eligibleCapabilities.map((item) => (
                  <span
                    className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-muted/45 px-2 py-0.5 font-medium text-foreground"
                    key={item.runtime}
                  >
                    {runtimeLabel(item.runtime)}
                  </span>
                ))}
              </div>
            ) : null}
            {directOnlyCapabilities.length > 0 ? (
              <p className="text-muted-foreground">
                {t(m.directRuntimesPreNotice, {
                  runtimes: joinList(
                    directOnlyCapabilities.map((item) =>
                      runtimeLabel(item.runtime),
                    ),
                    t,
                  ),
                })}
              </p>
            ) : null}
            {pausedCapabilities.map((item) => {
              const reason = capabilityReasonCopy(
                item,
                Boolean(status?.airlock_active),
                t,
              );
              return (
                <div
                  className="flex items-start gap-2 rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-[var(--app-status-warning-text)]"
                  key={item.runtime}
                >
                  <Icon
                    className="mt-0.5 shrink-0"
                    icon={InformationCircleIcon}
                    size={14}
                  />
                  <span>
                    <span className="font-medium">
                      {runtimeLabel(item.runtime)}
                    </span>{" "}
                    · {reason}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}

        {/* Expandable details panel in Taken-over state */}
        {cardState === "taken_over" && detailsOpen && status ? (
          <div
            className="mt-4 space-y-4 border-t border-border/50 pt-4 text-xs"
            id={detailsPanelId}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-xl bg-muted/35 px-3.5 py-2.5">
                <span className="block text-[11px] font-medium text-muted-foreground">
                  {t(m.routingPathLabel)}
                </span>
                <span className="mt-0.5 block font-medium text-foreground">
                  {t(
                    status.airlock_active
                      ? m.routingPathAirlock
                      : m.routingPathStandard,
                  )}
                </span>
              </div>
              <div className="rounded-xl bg-muted/35 px-3.5 py-2.5">
                <span className="block text-[11px] font-medium text-muted-foreground">
                  {t(m.fallbackPolicyLabel)}
                </span>
                <span className="mt-0.5 block font-medium text-foreground">
                  {fallbackPolicyCopy(status.fallback_policy, t)}
                </span>
              </div>
            </div>

            {capabilities.length > 0 ? (
              <div>
                <h3 className="mb-2 text-[11px] font-medium text-muted-foreground">
                  {t(m.runtimesHeading)}
                </h3>
                <div className="divide-y divide-border/45 overflow-hidden rounded-xl border border-border/55">
                  {capabilities.map((item) => {
                    const reason = capabilityReasonCopy(
                      item,
                      status.airlock_active,
                      t,
                    );
                    const statusTone =
                      item.status === "taken_over"
                        ? ("success" as const)
                        : item.status === "paused_unsupported_protocol"
                          ? ("warning" as const)
                          : ("neutral" as const);
                    const statusLabel =
                      item.status === "taken_over"
                        ? t(m.badgeTakenOver)
                        : item.status === "available"
                          ? t(m.badgeAvailable)
                          : item.status === "paused_unsupported_protocol"
                            ? t(m.badgePaused)
                            : t(m.badgeDirectOnly);
                    return (
                      <div
                        className="flex flex-col gap-1 px-3.5 py-2.5"
                        data-runtime-capability={item.runtime}
                        data-runtime-status={item.status}
                        key={item.runtime}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-foreground">
                            {runtimeLabel(item.runtime)}
                          </span>
                          <StatusPill tone={statusTone}>
                            {statusLabel}
                          </StatusPill>
                        </div>
                        {reason ? (
                          <p className="text-muted-foreground">{reason}</p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <MagpieLocalBackendsStrip models={modelsQuery.data?.models} />

            {managedAttributionAgents.length > 0 ? (
              <div>
                <h3 className="text-[11px] font-medium text-muted-foreground">
                  {t(m.attributionHeading)}
                </h3>
                <p className="mt-0.5 text-muted-foreground">
                  {t(m.attributionHint)}
                </p>
                <div className="mt-2 divide-y divide-border/45 overflow-hidden rounded-xl border border-border/55">
                  {managedAttributionAgents.map((agent, index) => {
                    const actorId = agent.actor?.id ?? "";
                    const displayName = agent.actor?.display_name || actorId;
                    const attributionId = formatMagpieAttributionId(actorId);
                    const copied =
                      Boolean(actorId) && copiedAgentId === actorId;
                    return (
                      <div
                        className="flex items-center justify-between gap-2 px-3.5 py-2"
                        key={actorId || `agent-${index}`}
                      >
                        <div className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-foreground">
                            {displayName}
                          </span>
                          <code className="block truncate font-mono text-[11px] text-muted-foreground">
                            {attributionId}
                          </code>
                        </div>
                        <button
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-muted/65 px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                          onClick={() =>
                            void copyAttribution(actorId, attributionId)
                          }
                          type="button"
                        >
                          <Icon
                            icon={copied ? Tick02Icon : ClipboardCopyIcon}
                            size={12}
                          />
                          {t(
                            copied
                              ? m.copiedAttribution
                              : m.copyAttributionAction,
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {readOnly ? (
          <p className="mt-3 text-xs text-muted-foreground">
            {t(m.sharedReadOnlyHint)}
          </p>
        ) : null}

        {actionError ? (
          <div className="mt-3.5">
            <FormFeedback tone="warning">{actionError}</FormFeedback>
          </div>
        ) : null}
      </section>

      {installDialogOpen ? (
        <MagpieInstallDialog
          computerId={computerId}
          isLocalDesktop={isLocalDesktop}
          key={`${tenantId}:${computerId}:${isLocalDesktop ? "desktop" : "web"}`}
          onClose={() => setInstallDialogOpen(false)}
          onStartedWaiting={startHandshakeWaiting}
          status={status}
          tenantId={tenantId}
        />
      ) : null}

      {busyConfirm ? (
        <ModalDialog
          footer={
            <>
              <Button
                data-voice-close
                onClick={() => setBusyConfirm(null)}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                className="rounded-lg"
                data-voice-risk="confirm"
                onClick={() => {
                  const action = busyConfirm;
                  setBusyConfirm(null);
                  if (action === "takeover") {
                    dispatchTakeover();
                  } else {
                    dispatchRestore();
                  }
                }}
                size="compact"
                tone="primary"
              >
                {t(m.applyNewSessionsAction)}
              </Button>
            </>
          }
          onClose={() => setBusyConfirm(null)}
          size="sm"
          title={t(m.busyDialogTitle)}
        >
          <div className="space-y-2.5 px-5 py-4 text-sm text-muted-foreground">
            <p>
              {t(
                busyConfirm === "takeover"
                  ? m.busyDialogTakeoverDescription
                  : m.busyDialogRestoreDescription,
                { computer: computerName },
              )}
            </p>
            {activeBusyAgentNames.length > 0 ? (
              <p className="text-xs text-foreground/80">
                {t(m.busyAgentsLabel, {
                  agents: joinList(activeBusyAgentNames, t),
                })}
              </p>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}
    </>
  );
}
