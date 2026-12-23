import {
  AlertCircleIcon,
  ArrowRight01Icon,
  Cancel01Icon,
  ComputerIcon,
  Loading03Icon,
  LockIcon,
  RefreshIcon,
  Settings02Icon,
  WifiOff01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type MutableRefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { useAirgap } from "@/features/airgap/airgap-context";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import {
  localModelsQueryOptions,
  tenantLocalModelsQueryKey,
} from "@/features/local-models/local-models-queries";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubRoom,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  agentRuntimeUpdate,
  type LocalComputer,
} from "../../members/agent-move-target";
import {
  anotherMeQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
} from "../../room-queries";
import {
  buildRecoveryModelCandidates,
  type ModelRecoveryReasonCategory,
  type RecoveryModelCandidate,
  resolveLatestRecoverableFailedTurn,
} from "./model-recovery-classifier";
import { modelRecoveryLingerxMessages as m } from "./model-recovery-lingerx.messages";

export type ModelRecoveryActionMode = "switch_and_resend" | "switch_only";

export interface ModelRecoveryStripProps {
  readonly agentWorking: boolean;
  readonly client: TeamHubClient;
  readonly computers: readonly LocalComputer[] | undefined;
  readonly currentActorId?: string;
  readonly directAgentRegistration?: TeamHubTenantAgent;
  readonly directPeerDeleted?: boolean;
  readonly directPeerUnavailable?: boolean;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly onOpenLocalModels?: () => void;
  readonly onOpenModelSwitcher?: () => void;
  readonly onResendPrompt: (
    promptText: string,
  ) => Promise<boolean | void> | boolean | void;
  readonly orderedMessages: readonly TeamHubMessage[];
  readonly room: Pick<
    TeamHubRoom,
    | "archived_at"
    | "channel"
    | "direct_peer"
    | "direct_peer_archived"
    | "id"
    | "kind"
    | "participation"
  >;
  readonly roomStatus?: string;
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly sharedUpdateInFlightRef?: MutableRefObject<boolean>;
  readonly tenantId: string;
}

function subscribeBrowserOnline(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

function getBrowserOfflineSnapshot(): boolean {
  if (typeof navigator === "undefined") return false;
  return navigator.onLine === false;
}

function reasonHeadline(
  category: ModelRecoveryReasonCategory,
  strictLocalOnly: boolean,
  airgapActive: boolean,
  hasCandidates: boolean,
  t: Translate,
): string {
  if (strictLocalOnly && !hasCandidates) {
    return airgapActive ? t(m.noLocalModelsAirgap) : t(m.noLocalModelsOffline);
  }
  switch (category) {
    case "rate_limited":
      return t(m.reasonRateLimited);
    case "service_busy":
      return t(m.reasonServiceBusy);
    case "auth_failed":
      return t(m.reasonAuthFailed);
    case "model_unavailable":
      return t(m.reasonModelUnavailable);
    case "network_offline":
      return t(m.reasonNetworkOffline);
    case "airgap_blocked":
      return t(m.reasonAirgapBlocked);
    case "local_engine_unavailable":
      return t(m.reasonLocalEngineUnavailable);
  }
}

/**
 * Compact, warm-neutral recovery strip rendered directly above the composer
 * only when the latest turn ended in a model or channel failure that can be
 * resolved by switching models in place.
 */
export function ModelRecoveryStrip({
  agentWorking,
  client,
  computers,
  currentActorId,
  directAgentRegistration,
  directPeerDeleted,
  directPeerUnavailable,
  eventsByRunStatusId,
  onOpenLocalModels,
  onOpenModelSwitcher,
  onResendPrompt,
  orderedMessages,
  room,
  roomStatus,
  runStatuses,
  sharedUpdateInFlightRef,
  tenantId,
}: ModelRecoveryStripProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const airgap = useAirgap();
  const browserOffline = useSyncExternalStore(
    subscribeBrowserOnline,
    getBrowserOfflineSnapshot,
    () => false,
  );

  const [dismissedState, setDismissedState] = useState<{
    readonly failureKey: string;
    readonly roomId: string;
  } | null>(null);
  const [preferredMode, setPreferredMode] =
    useState<ModelRecoveryActionMode>("switch_and_resend");
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [inlineError, setInlineError] = useState<{
    readonly failureKey: string;
    readonly message: string;
  } | null>(null);

  const localInFlightRef = useRef(false);
  const activeRoomIdRef = useRef(room.id);
  const mountedRef = useRef(true);
  useEffect(() => {
    activeRoomIdRef.current = room.id;
  }, [room.id]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dismissedFailureKey =
    dismissedState?.roomId === room.id ? dismissedState.failureKey : null;

  const failedTurn = useMemo(
    () =>
      resolveLatestRecoverableFailedTurn({
        agentWorking,
        currentActorId,
        directAgentRegistration,
        directPeerDeleted,
        directPeerUnavailable,
        dismissedFailureKey,
        eventsByRunStatusId,
        orderedMessages,
        room,
        runStatuses,
      }),
    [
      agentWorking,
      currentActorId,
      directAgentRegistration,
      directPeerDeleted,
      directPeerUnavailable,
      dismissedFailureKey,
      eventsByRunStatusId,
      orderedMessages,
      room,
      runStatuses,
    ],
  );

  const placement = directAgentRegistration?.runtime?.placement;
  const computerId =
    placement?.type === "local" ? placement.computer_id : undefined;

  // Passive cache-only subscriptions: strictly 0 extra network requests or polling.
  const cachedComputers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: false,
  });
  const cachedLocalModels = useQuery({
    ...localModelsQueryOptions(client, tenantId, computerId ?? ""),
    enabled: false,
  });
  const effectiveComputers = computers ?? cachedComputers.data?.items;

  const airgapActive = Boolean(
    airgap.enabled || failedTurn?.category === "airgap_blocked",
  );
  const strictLocalOnly = Boolean(
    airgapActive || roomStatus === "offline" || browserOffline,
  );

  const candidateResult = useMemo(() => {
    if (!failedTurn || !directAgentRegistration) {
      return {
        candidates: [] as readonly RecoveryModelCandidate[],
        originIsLocal: false,
        totalAvailableAlternatives: 0,
      };
    }
    return buildRecoveryModelCandidates({
      computers: effectiveComputers,
      localModelsView: computerId ? cachedLocalModels.data : undefined,
      registration: directAgentRegistration,
      strictLocalOnly,
      t,
    });
  }, [
    cachedLocalModels.data,
    computerId,
    directAgentRegistration,
    effectiveComputers,
    failedTurn,
    strictLocalOnly,
    t,
  ]);

  const switchMutation = useMutation({
    mutationFn: (input: {
      readonly agentId: string;
      readonly candidate: RecoveryModelCandidate;
      readonly expectedRevision: number;
      readonly targetRoomId: string;
    }) =>
      teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
          params: {
            path: { agentId: input.agentId, tenantId },
          },
          body: {
            expected_configuration_revision: input.expectedRevision,
            runtime: agentRuntimeUpdate({
              computerId: input.candidate.computerId,
              model: input.candidate.modelId,
              ...(input.candidate.reasoningEffort
                ? { reasoningEffort: input.candidate.reasoningEffort }
                : {}),
              runtimeType: input.candidate.runtimeType,
              workspaceGrantId: input.candidate.workspaceGrantId,
            }),
            source_room_id: input.targetRoomId,
          },
        }),
      ),
    onSuccess: (updated, variables) => {
      queryClient.setQueryData(
        tenantAgentsQueryKey(tenantId),
        (current: { items: TeamHubTenantAgent[] } | undefined) =>
          current
            ? {
                ...current,
                items: current.items.map((item) =>
                  item.actor.id === updated.actor.id
                    ? { ...item, ...updated }
                    : item,
                ),
              }
            : current,
      );
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: anotherMeQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantLocalModelsQueryKey(tenantId),
        }),
      ]);
      void teamHubDone(
        client.api.POST("/v0/rooms/{roomId}/presence", {
          params: { path: { roomId: variables.targetRoomId } },
        }),
      ).catch(() => {});
    },
  });

  if (!failedTurn || !directAgentRegistration) {
    return null;
  }

  const { candidates, originIsLocal } = candidateResult;
  const hasResendablePrompt = Boolean(failedTurn.resendablePromptText);
  const effectiveMode: ModelRecoveryActionMode = hasResendablePrompt
    ? preferredMode
    : "switch_only";
  const hasCloudDisclosure =
    originIsLocal &&
    candidates.some((candidate) => candidate.requiresCloudDisclosure);
  const isBusy = switchingKey !== null;
  const headline = reasonHeadline(
    failedTurn.category,
    strictLocalOnly,
    airgapActive,
    candidates.length > 0,
    t,
  );
  const visibleError =
    inlineError?.failureKey === failedTurn.failureKey
      ? inlineError.message
      : null;

  const leadingIcon = airgapActive
    ? LockIcon
    : strictLocalOnly || failedTurn.category === "network_offline"
      ? WifiOff01Icon
      : AlertCircleIcon;

  async function handleSelectCandidate(candidate: RecoveryModelCandidate) {
    if (!failedTurn || !directAgentRegistration) return;
    if (localInFlightRef.current || sharedUpdateInFlightRef?.current) {
      return;
    }
    localInFlightRef.current = true;
    if (sharedUpdateInFlightRef) {
      sharedUpdateInFlightRef.current = true;
    }
    const capturedRoomId = room.id;
    const capturedFailureKey = failedTurn.failureKey;
    const capturedPrompt = failedTurn.resendablePromptText;
    const capturedMode = effectiveMode;

    setSwitchingKey(candidate.key);
    setInlineError(null);

    try {
      await switchMutation.mutateAsync({
        agentId: directAgentRegistration.actor.id,
        candidate,
        expectedRevision: directAgentRegistration.configuration_revision,
        targetRoomId: capturedRoomId,
      });
    } catch {
      if (mountedRef.current && activeRoomIdRef.current === capturedRoomId) {
        setInlineError({
          failureKey: capturedFailureKey,
          message: t(m.switchFailedError),
        });
      }
      localInFlightRef.current = false;
      if (sharedUpdateInFlightRef) {
        sharedUpdateInFlightRef.current = false;
      }
      if (mountedRef.current) {
        setSwitchingKey(null);
      }
      return;
    }

    if (activeRoomIdRef.current !== capturedRoomId) {
      localInFlightRef.current = false;
      if (sharedUpdateInFlightRef) {
        sharedUpdateInFlightRef.current = false;
      }
      if (mountedRef.current) {
        setSwitchingKey(null);
      }
      return;
    }

    if (capturedMode === "switch_only" || !capturedPrompt) {
      showToast({
        message: t(m.switchedOnlyToast, { model: candidate.label }),
        tone: "neutral",
      });
      if (mountedRef.current) {
        setDismissedState({
          failureKey: capturedFailureKey,
          roomId: capturedRoomId,
        });
        setSwitchingKey(null);
      }
      localInFlightRef.current = false;
      if (sharedUpdateInFlightRef) {
        sharedUpdateInFlightRef.current = false;
      }
      return;
    }

    try {
      const resendOutcome = await onResendPrompt(capturedPrompt);
      if (mountedRef.current && activeRoomIdRef.current === capturedRoomId) {
        if (resendOutcome === false) {
          setInlineError({
            failureKey: capturedFailureKey,
            message: t(m.resendFailedAfterSwitchError, {
              model: candidate.label,
            }),
          });
        } else {
          setDismissedState({
            failureKey: capturedFailureKey,
            roomId: capturedRoomId,
          });
        }
      }
    } catch {
      if (mountedRef.current && activeRoomIdRef.current === capturedRoomId) {
        setInlineError({
          failureKey: capturedFailureKey,
          message: t(m.resendFailedAfterSwitchError, {
            model: candidate.label,
          }),
        });
      }
    } finally {
      localInFlightRef.current = false;
      if (sharedUpdateInFlightRef) {
        sharedUpdateInFlightRef.current = false;
      }
      if (mountedRef.current) {
        setSwitchingKey(null);
      }
    }
  }

  return (
    <section
      aria-label={t(m.stripRegionAria)}
      className="room-readable mb-1.5"
      data-airgap-only={strictLocalOnly ? "true" : "false"}
      data-failure-category={failedTurn.category}
      data-origin-local={originIsLocal ? "true" : "false"}
      data-testid="model-recovery-strip"
    >
      <div className="flex flex-col gap-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-app-ink shadow-xs">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-2 gap-y-1.5">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md border border-(--app-status-warning-border) bg-card/85 text-(--app-status-warning-text)"
            >
              <Icon icon={leadingIcon} size={13} />
            </span>
            <div className="min-w-0 flex-1">
              <p
                className="font-medium leading-5 text-app-ink [overflow-wrap:anywhere]"
                data-testid="model-recovery-headline"
              >
                {headline}
              </p>
              {hasCloudDisclosure ? (
                <p
                  className="mt-0.5 text-[11px] leading-4 text-app-muted [overflow-wrap:anywhere]"
                  data-testid="model-recovery-cloud-disclosure"
                >
                  {t(m.cloudDisclosureNotice)}
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {hasResendablePrompt && candidates.length > 0 ? (
              <div
                aria-label={t(m.modeGroupAria)}
                className="inline-flex items-center gap-0.5 rounded-lg border border-border/80 bg-card/75 p-0.5"
                data-testid="model-recovery-mode-toggle"
                role="group"
              >
                <button
                  aria-pressed={effectiveMode === "switch_and_resend"}
                  className={
                    effectiveMode === "switch_and_resend"
                      ? "inline-flex h-6 cursor-pointer items-center whitespace-nowrap rounded-md bg-app-surface px-2 text-[11px] font-medium text-app-ink shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                      : "inline-flex h-6 cursor-pointer items-center whitespace-nowrap rounded-md px-2 text-[11px] font-medium text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                  }
                  data-testid="model-recovery-mode-resend"
                  data-voice-risk="never"
                  disabled={isBusy}
                  onClick={() => setPreferredMode("switch_and_resend")}
                  type="button"
                >
                  {t(m.modeSwitchAndResend)}
                </button>
                <button
                  aria-pressed={effectiveMode === "switch_only"}
                  className={
                    effectiveMode === "switch_only"
                      ? "inline-flex h-6 cursor-pointer items-center whitespace-nowrap rounded-md bg-app-surface px-2 text-[11px] font-medium text-app-ink shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                      : "inline-flex h-6 cursor-pointer items-center whitespace-nowrap rounded-md px-2 text-[11px] font-medium text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                  }
                  data-testid="model-recovery-mode-only"
                  data-voice-risk="never"
                  disabled={isBusy}
                  onClick={() => setPreferredMode("switch_only")}
                  type="button"
                >
                  {t(m.modeSwitchOnly)}
                </button>
              </div>
            ) : null}
            <Button
              aria-label={t(m.dismissStripAria)}
              className="size-6 shrink-0 text-app-muted hover:text-app-ink"
              data-testid="model-recovery-dismiss"
              data-voice-close=""
              disabled={isBusy}
              onClick={() =>
                setDismissedState({
                  failureKey: failedTurn.failureKey,
                  roomId: room.id,
                })
              }
              size="compactIcon"
              title={t(m.dismissStripAria)}
              tone="ghost"
              type="button"
            >
              <Icon icon={Cancel01Icon} size={13} />
            </Button>
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {candidates.map((candidate) => {
            const isThisSwitching = switchingKey === candidate.key;
            const badgeText = candidate.isLocal
              ? t(m.localBadge)
              : candidate.requiresCloudDisclosure
                ? t(m.cloudDisclosureBadge, {
                    provider: candidate.providerShortName,
                  })
                : candidate.providerShortName;
            const badgeKind = candidate.isLocal
              ? "local"
              : candidate.requiresCloudDisclosure
                ? "cloud-disclosure"
                : "provider";
            const badgeClassName =
              badgeKind === "local"
                ? "inline-flex shrink-0 items-center whitespace-nowrap rounded-md bg-(--app-status-success-surface) px-1.5 py-0.5 text-[10px] font-medium leading-none text-(--app-status-success-text)"
                : badgeKind === "cloud-disclosure"
                  ? "inline-flex shrink-0 items-center whitespace-nowrap rounded-md border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-1.5 py-0.5 text-[10px] font-medium leading-none text-(--app-status-warning-text)"
                  : "inline-flex shrink-0 items-center whitespace-nowrap rounded-md bg-app-surface-soft px-1.5 py-0.5 text-[10px] font-medium leading-none text-app-muted";
            const chipTitle = candidate.requiresCloudDisclosure
              ? t(m.cloudDisclosureChipTitle, {
                  provider: candidate.providerShortName,
                })
              : candidate.isLocal
                ? `${t(m.localBadgeHint)} · ${t(
                    effectiveMode === "switch_and_resend"
                      ? m.switchAndResendChipTitle
                      : m.switchOnlyChipTitle,
                    { model: candidate.label },
                  )}`
                : t(
                    effectiveMode === "switch_and_resend"
                      ? m.switchAndResendChipTitle
                      : m.switchOnlyChipTitle,
                    { model: candidate.label },
                  );

            return (
              <button
                className="inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border border-border/80 bg-card px-2.5 py-1 text-xs font-medium text-app-ink shadow-xs transition-colors hover:border-app-border-strong hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-55 motion-reduce:transition-none"
                data-cloud-disclosure={
                  candidate.requiresCloudDisclosure ? "true" : "false"
                }
                data-is-local={candidate.isLocal ? "true" : "false"}
                data-model-id={candidate.modelId}
                data-runtime-type={candidate.runtimeType}
                data-testid={`model-recovery-chip-${candidate.key}`}
                data-voice-risk="never"
                disabled={isBusy}
                key={candidate.key}
                onClick={() => void handleSelectCandidate(candidate)}
                title={chipTitle}
                type="button"
              >
                {isThisSwitching ? (
                  <Icon
                    aria-hidden="true"
                    className="shrink-0 animate-spin motion-reduce:animate-none"
                    icon={Loading03Icon}
                    size={12}
                  />
                ) : candidate.isLocal ? (
                  <Icon
                    aria-hidden="true"
                    className="shrink-0 text-(--app-status-success-text)"
                    icon={ComputerIcon}
                    size={12}
                  />
                ) : (
                  <Icon
                    aria-hidden="true"
                    className="shrink-0 text-app-muted"
                    icon={RefreshIcon}
                    size={12}
                  />
                )}
                <span className="min-w-0 truncate">{candidate.label}</span>
                <span className={badgeClassName} data-kind={badgeKind}>
                  {isThisSwitching ? t(m.switchingStatus) : badgeText}
                </span>
              </button>
            );
          })}

          {strictLocalOnly && candidates.length === 0 ? (
            <Button
              className="h-7 gap-1 px-2.5 text-xs"
              data-testid="model-recovery-open-local-models"
              onClick={() => {
                if (onOpenLocalModels) {
                  onOpenLocalModels();
                  return;
                }
                if (typeof window !== "undefined") {
                  window.location.assign(
                    `/t/${encodeURIComponent(tenantId)}/settings/models`,
                  );
                }
              }}
              size="compact"
              tone="primary"
              type="button"
            >
              <span>{t(m.openLocalModelsCenter)}</span>
              <Icon aria-hidden="true" icon={ArrowRight01Icon} size={13} />
            </Button>
          ) : null}

          {!strictLocalOnly && candidates.length === 0 ? (
            <span
              className="text-[11px] leading-4 text-app-muted"
              data-testid="model-recovery-no-candidates"
            >
              {t(m.noOtherModelsHint)}
            </span>
          ) : null}

          {onOpenModelSwitcher &&
          !(strictLocalOnly && candidates.length === 0) ? (
            <Button
              className="h-7 gap-1 px-2 text-[11px] text-app-muted hover:text-app-ink"
              data-testid="model-recovery-more-models"
              disabled={isBusy}
              onClick={onOpenModelSwitcher}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon aria-hidden="true" icon={Settings02Icon} size={12} />
              <span>{t(m.moreModelsAction)}</span>
            </Button>
          ) : null}
        </div>

        {visibleError ? (
          <p
            className="text-[11px] leading-4 text-app-danger [overflow-wrap:anywhere]"
            data-testid="model-recovery-error"
            role="alert"
          >
            {visibleError}
          </p>
        ) : null}
      </div>
    </section>
  );
}
