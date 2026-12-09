import {
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  ClipboardCopyIcon,
  InformationCircleIcon,
  RefreshIcon,
  Shield01Icon,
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

import { isDesktopShell } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { appNames } from "@/features/local-computer/computer-readiness";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import {
  tenantAgentAvailabilityQueryKey,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryKey,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  canUseDesktopHomebrewInstall,
  type DesktopLocalGatewayInstallSpec,
  getDefaultMagpieInstallSpec,
  getDesktopLocalGatewayApi,
  isAllowedMagpieHomebrewCommand,
  isAllowedMagpieReleasesUrl,
  MAGPIE_HOMEBREW_COMMAND,
  MAGPIE_RELEASES_URL,
  type MagpieInstallDisclosureId,
  REQUIRED_MAGPIE_DISCLOSURE_IDS,
} from "./desktop-local-gateway";
import {
  countMagpieRouteGroups,
  deriveMagpieCardState,
  fetchLocalGatewayStatus,
  formatMagpieAttributionId,
  handshakeDelayForAttempt,
  isExternalGatewayPiModel,
  isLocalLibraryPiModel,
  type LocalGatewayFallbackPolicy,
  type LocalGatewayRuntimeCapability,
  type LocalGatewayStatus,
  type LocalGatewayView,
  localGatewayModelsQueryKey,
  localGatewayModelsQueryOptions,
  localGatewayQueryKey,
  MAGPIE_HANDSHAKE_MAX_ATTEMPTS,
  MAGPIE_HANDSHAKE_MAX_DURATION_MS,
  MAGPIE_HANDSHAKE_REQUEST_TIMEOUT_MS,
  restoreLocalGateway,
  takeoverLocalGateway,
} from "./local-gateway-queries";
import {
  invalidateOfflineComputer,
  localModelsQueryKey,
} from "./local-models-queries";
import { joinList } from "./local-models-rules";
import { magpieGatewayMessages as m } from "./magpie-gateway.messages";
import { modelSourceQueryKey } from "./model-source-queries";

export type MagpieGatewayCardPlacement = "banner" | "byok";

function runtimeLabel(runtime: string): string {
  return Object.hasOwn(appNames, runtime)
    ? appNames[runtime as TeamHubLocalRuntimeType]
    : runtime;
}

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

function disclosureCopy(
  id: MagpieInstallDisclosureId,
  t: Translate,
): { readonly summary: string; readonly title: string } {
  switch (id) {
    case "posthog_telemetry":
      return {
        summary: t(m.disclosureTelemetrySummary),
        title: t(m.disclosureTelemetryTitle),
      };
    case "macos_keychain_discovery":
      return {
        summary: t(m.disclosureKeychainSummary),
        title: t(m.disclosureKeychainTitle),
      };
    case "auto_update":
      return {
        summary: t(m.disclosureAutoUpdateSummary),
        title: t(m.disclosureAutoUpdateTitle),
      };
    default: {
      const raw: unknown = id;
      const fallback = typeof raw === "string" ? raw : "";
      return {
        summary: fallback,
        title: fallback,
      };
    }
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
  const detailsPanelId = useId();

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

  const takenOverRuntimeSet = useMemo(() => {
    const runtimes = new Set<string>(
      Array.isArray(status?.taken_over_runtimes)
        ? status.taken_over_runtimes
        : [],
    );
    const caps = Array.isArray(status?.capabilities) ? status.capabilities : [];
    for (const capability of caps) {
      if (capability?.taken_over && capability.runtime) {
        runtimes.add(capability.runtime);
      }
    }
    return runtimes;
  }, [status?.capabilities, status?.taken_over_runtimes]);

  const eligibleRuntimeSet = useMemo(() => {
    const runtimes = new Set<string>();
    const caps = Array.isArray(status?.capabilities) ? status.capabilities : [];
    for (const capability of caps) {
      if (capability?.takeover_eligible && capability.runtime) {
        runtimes.add(capability.runtime);
      }
    }
    return runtimes;
  }, [status?.capabilities]);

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

  const invalidateAfterGatewayChange = useCallback(() => {
    void Promise.all([
      queryClient.invalidateQueries({
        queryKey: localModelsQueryKey(tenantId, computerId),
      }),
      queryClient.invalidateQueries({
        queryKey: localComputersQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: modelSourceQueryKey(tenantId, computerId),
      }),
      queryClient.invalidateQueries({
        queryKey: localGatewayModelsQueryKey(tenantId, computerId),
      }),
      queryClient.invalidateQueries({
        queryKey: tenantAgentsQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: tenantAgentAvailabilityQueryKey(tenantId),
      }),
    ]);
  }, [computerId, queryClient, tenantId]);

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

  const takeoverMutation = useMutation({
    mutationFn: () => takeoverLocalGateway(client, tenantId, computerId),
    onError: (error) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        void invalidateOfflineComputer(queryClient, tenantId, computerId);
        return;
      }
      setActionError(t(m.takeoverFailed));
    },
    onMutate: () => {
      setActionError(null);
      setRestoredNotice(false);
    },
    onSuccess: (nextView, _vars) => {
      queryClient.setQueryData(
        localGatewayQueryKey(tenantId, computerId),
        nextView,
      );
      setWaitingHandshake(false);
      setHandshakeTimedOut(false);
      setShowInlineUndo(true);
      onTakenOver?.();
      invalidateAfterGatewayChange();
    },
  });

  const restoreMutation = useMutation({
    mutationFn: () => restoreLocalGateway(client, tenantId, computerId),
    onError: (error) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        void invalidateOfflineComputer(queryClient, tenantId, computerId);
        return;
      }
      setActionError(t(m.restoreFailed));
    },
    onMutate: () => {
      setActionError(null);
      setShowInlineUndo(false);
    },
    onSuccess: (nextView) => {
      queryClient.setQueryData(
        localGatewayQueryKey(tenantId, computerId),
        nextView,
      );
      if (onRestored) {
        onRestored();
      } else {
        setRestoredNotice(true);
      }
      invalidateAfterGatewayChange();
    },
  });

  const isSwitching = takeoverMutation.isPending || restoreMutation.isPending;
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

  const capabilities = Array.isArray(status?.capabilities)
    ? status.capabilities
    : [];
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
  const modelCount = status?.model_count ?? 0;

  function handleTakeoverClick() {
    if (readOnly || computerOffline || isSwitching) return;
    if (takeoverBusyAgentNames.length > 0) {
      setBusyConfirm("takeover");
      return;
    }
    takeoverMutation.mutate();
  }

  function handleRestoreClick() {
    if (readOnly || computerOffline || isSwitching) return;
    if (restoreBusyAgentNames.length > 0 || (status?.active_leases ?? 0) > 0) {
      setBusyConfirm("restore");
      return;
    }
    restoreMutation.mutate();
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

  const badgeToneClass = (() => {
    switch (cardState) {
      case "taken_over":
      case "ready":
        return "bg-[var(--app-status-success-surface)] text-app-success";
      case "offline":
      case "stopped":
        return "border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]";
      case "waiting_handshake":
      case "switching":
        return "border border-[var(--app-card-info-border)] bg-[var(--app-card-info-surface)] text-[var(--app-card-info-text)]";
      default:
        return "bg-muted text-muted-foreground";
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
        return takeoverMutation.isPending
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

  const dotClass =
    cardState === "taken_over" || cardState === "ready"
      ? "bg-app-success"
      : cardState === "offline" || cardState === "stopped"
        ? "bg-[var(--app-status-warning-text)]"
        : cardState === "waiting_handshake" || cardState === "switching"
          ? "bg-[var(--app-card-info-text)] motion-safe:animate-pulse motion-reduce:animate-none"
          : "bg-muted-foreground/60";

  return (
    <>
      <section
        aria-busy={cardState === "switching" || undefined}
        aria-label={t(m.sectionLabel)}
        className={cn(
          "mt-5 rounded-2xl border p-5 shadow-outline transition-colors duration-150 motion-reduce:transition-none",
          isWarningSurface
            ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)]"
            : "border-border/60 bg-card",
        )}
        data-gateway="extgw-magpie"
        data-gateway-placement={placement}
        data-gateway-state={cardState}
      >
        <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-start">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium",
                  badgeToneClass,
                )}
              >
                <span
                  aria-hidden
                  className={cn("size-1.5 shrink-0 rounded-full", dotClass)}
                />
                {badgeText}
              </span>
              {status?.airlock_active &&
              (cardState === "ready" ||
                cardState === "taken_over" ||
                cardState === "offline") ? (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border border-[var(--app-card-info-border)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-card-info-text)]",
                    isWarningSurface
                      ? "bg-card shadow-outline"
                      : "bg-[var(--app-card-info-surface)]",
                  )}
                >
                  <Icon icon={Shield01Icon} size={12} />
                  {t(m.badgeAirlock)}
                </span>
              ) : null}
              {readOnly ? (
                <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                  {t(m.badgeReadOnly)}
                </span>
              ) : null}
            </div>

            <h2 className="mt-2.5 flex items-center gap-2 text-[15px] font-semibold tracking-[-0.015em] text-foreground">
              {cardState === "switching" ? (
                <Spinner
                  className="motion-safe:animate-spin motion-reduce:animate-none"
                  size={15}
                />
              ) : null}
              <span>{headline}</span>
            </h2>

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
                    className="inline-flex items-center gap-1 rounded-full bg-muted/70 px-2.5 py-0.5 font-medium text-foreground"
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
                    const statusPillClass =
                      item.status === "taken_over"
                        ? "bg-[var(--app-status-success-surface)] text-app-success"
                        : item.status === "paused_unsupported_protocol"
                          ? "border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
                          : "bg-muted text-muted-foreground";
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
                          <span
                            className={cn(
                              "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium",
                              statusPillClass,
                            )}
                          >
                            {statusLabel}
                          </span>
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
          isLocalDesktop={isLocalDesktop}
          onClose={() => setInstallDialogOpen(false)}
          onStartedWaiting={startHandshakeWaiting}
          status={status}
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
                data-voice-risk="confirm"
                onClick={() => {
                  const action = busyConfirm;
                  setBusyConfirm(null);
                  if (action === "takeover") {
                    takeoverMutation.mutate();
                  } else {
                    restoreMutation.mutate();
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

function MagpieInstallDialog({
  isLocalDesktop,
  onClose,
  onStartedWaiting,
  status,
}: {
  readonly isLocalDesktop: boolean;
  readonly onClose: () => void;
  readonly onStartedWaiting: () => void;
  readonly status: LocalGatewayStatus | undefined;
}) {
  const t = useT();
  const desktopApi = useMemo(
    () => getDesktopLocalGatewayApi({ isLocalDesktop }),
    [isLocalDesktop],
  );
  const canBrew = useMemo(
    () => canUseDesktopHomebrewInstall({ isLocalDesktop }),
    [isLocalDesktop],
  );
  const inDesktopViewingRemote = isDesktopShell() && !isLocalDesktop;

  const disclosureIdPrefix = useId();
  const [desktopSpec, setDesktopSpec] =
    useState<DesktopLocalGatewayInstallSpec | null>(null);
  const [acknowledged, setAcknowledged] = useState<
    Record<MagpieInstallDisclosureId, boolean>
  >({
    auto_update: false,
    macos_keychain_discovery: false,
    posthog_telemetry: false,
  });
  const [installing, setInstalling] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (!desktopApi) return;
    let cancelled = false;
    void desktopApi
      .getInstallSpec()
      .then((spec) => {
        if (!cancelled) setDesktopSpec(spec);
      })
      .catch(() => {
        // Fallback to hardcoded install specification.
      });
    return () => {
      cancelled = true;
    };
  }, [desktopApi]);

  const fallbackSpec = useMemo(() => getDefaultMagpieInstallSpec(), []);
  const homebrewCommandText = useMemo(() => {
    const candidate =
      desktopSpec?.homebrewCommand ?? status?.install?.homebrew_command;
    return isAllowedMagpieHomebrewCommand(candidate)
      ? candidate.join(" ")
      : MAGPIE_HOMEBREW_COMMAND.join(" ");
  }, [desktopSpec?.homebrewCommand, status?.install?.homebrew_command]);

  const releasesUrl = useMemo(() => {
    const candidate =
      desktopSpec?.releasesUrl ??
      status?.install?.releases_url ??
      fallbackSpec.releasesUrl;
    return isAllowedMagpieReleasesUrl(candidate)
      ? candidate
      : MAGPIE_RELEASES_URL;
  }, [
    desktopSpec?.releasesUrl,
    fallbackSpec.releasesUrl,
    status?.install?.releases_url,
  ]);

  const allAcknowledged = REQUIRED_MAGPIE_DISCLOSURE_IDS.every(
    (id) => acknowledged[id],
  );

  async function runHomebrewInstall() {
    if (!desktopApi || !canBrew || !allAcknowledged || installing) return;
    setInstalling(true);
    setFeedback(null);
    try {
      const result = await desktopApi.installMagpie({
        acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
        method: "homebrew_cask",
        sponsorConfirmed: true,
      });
      if (result.ok && result.status === "installed") {
        onStartedWaiting();
        return;
      }
      if (result.status === "cancelled") {
        setFeedback(t(m.installCancelledNotice));
        return;
      }
      if (result.status === "unsupported_platform") {
        setFeedback(t(m.installUnsupportedNotice));
        return;
      }
      if (result.code === "INSTALL_ALREADY_IN_PROGRESS") {
        setFeedback(t(m.installInProgressNotice));
        return;
      }
      setFeedback(t(m.installFailedFallback));
    } catch {
      setFeedback(t(m.installFailedFallback));
    } finally {
      setInstalling(false);
    }
  }

  async function openOfficialReleases() {
    if (!allAcknowledged || installing) return;
    setFeedback(null);
    if (desktopApi) {
      setInstalling(true);
      try {
        const result = await desktopApi.installMagpie({
          acknowledgedDisclosures: [...REQUIRED_MAGPIE_DISCLOSURE_IDS],
          method: "open_releases",
          sponsorConfirmed: true,
        });
        if (result.ok) {
          onStartedWaiting();
          return;
        }
        setFeedback(t(m.releasesOpenFailed));
      } catch {
        setFeedback(t(m.releasesOpenFailed));
      } finally {
        setInstalling(false);
      }
      return;
    }
    window.open(releasesUrl, "_blank", "noopener,noreferrer");
    onStartedWaiting();
  }

  return (
    <ModalDialog
      description={t(m.installDialogDescription)}
      footer={
        <>
          <Button
            data-voice-close
            disabled={installing}
            onClick={onClose}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.cancel)}
          </Button>
          {canBrew ? (
            <>
              <Button
                data-voice-risk="confirm"
                disabled={!allAcknowledged || installing}
                onClick={() => void openOfficialReleases()}
                size="compact"
                tone="subtle"
              >
                <Icon icon={ArrowUpRight01Icon} size={14} />
                {t(m.openReleasesAction)}
              </Button>
              <Button
                data-voice-risk="confirm"
                disabled={!allAcknowledged || installing}
                loading={installing}
                onClick={() => void runHomebrewInstall()}
                size="compact"
                tone="primary"
              >
                {t(
                  installing ? m.installingBrewLabel : m.authorizeInstallAction,
                )}
              </Button>
            </>
          ) : (
            <Button
              data-voice-risk="confirm"
              disabled={!allAcknowledged || installing}
              loading={installing}
              onClick={() => void openOfficialReleases()}
              size="compact"
              tone="primary"
            >
              <Icon icon={ArrowUpRight01Icon} size={14} />
              {t(m.confirmOpenReleasesAction)}
            </Button>
          )}
        </>
      }
      onClose={installing ? () => {} : onClose}
      size="md"
      title={t(m.installDialogTitle)}
    >
      <div className="space-y-4 px-5 py-4 text-sm">
        {canBrew ? (
          <div>
            <span className="block text-xs font-medium text-muted-foreground">
              {t(m.installCommandLabel)}
            </span>
            <pre className="mt-1.5 overflow-x-auto rounded-xl border border-border/60 bg-muted/45 px-3.5 py-2.5 font-mono text-xs text-foreground">
              {homebrewCommandText}
            </pre>
          </div>
        ) : (
          <p className="rounded-xl border border-border/60 bg-muted/35 px-3.5 py-2.5 text-xs text-muted-foreground">
            {t(
              inDesktopViewingRemote
                ? m.installRemoteDesktopHint
                : m.installReleasesHint,
            )}
          </p>
        )}

        <div>
          <p className="text-xs font-medium text-foreground">
            {t(m.installDisclosureHeading)}
          </p>
          <div className="mt-2 space-y-2">
            {REQUIRED_MAGPIE_DISCLOSURE_IDS.map((id) => {
              const copy = disclosureCopy(id, t);
              const checked = acknowledged[id];
              const inputId = `${disclosureIdPrefix}-${id}`;
              return (
                <label
                  className={cn(
                    "flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 text-xs transition-colors duration-150 motion-reduce:transition-none",
                    checked
                      ? "border-border-hover bg-muted/45 text-foreground"
                      : "border-border/55 bg-card text-muted-foreground hover:bg-muted/30",
                  )}
                  htmlFor={inputId}
                  key={id}
                >
                  <input
                    checked={checked}
                    className="mt-0.5 size-4 shrink-0 cursor-pointer rounded-[4px] border-app-border-strong accent-[var(--app-action)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    disabled={installing}
                    id={inputId}
                    onChange={(event) =>
                      setAcknowledged((current) => ({
                        ...current,
                        [id]: event.target.checked,
                      }))
                    }
                    type="checkbox"
                  />
                  <span className="min-w-0 flex-1 font-medium text-foreground">
                    {copy.title}
                    <span className="mt-0.5 block font-normal text-muted-foreground">
                      {copy.summary}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        {feedback ? (
          <FormFeedback tone="warning">{feedback}</FormFeedback>
        ) : null}
      </div>
    </ModalDialog>
  );
}
