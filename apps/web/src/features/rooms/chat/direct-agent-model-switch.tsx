import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  lazy,
  type MutableRefObject,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Icon } from "@/components/ui/icon";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { appNames } from "@/features/local-computer/runtime-app-names";
import {
  isLocalRuntimeType,
  RuntimeLogo,
} from "@/features/local-computer/runtime-logo";
import {
  localModelsQueryOptions,
  tenantLocalModelsQueryKey,
} from "@/features/local-models/local-models-queries";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { type TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { agentRuntimeMessages } from "../members/agent-runtime.messages";
import type { AgentRuntimeUpdateInput } from "../members/edit-agent-runtime-dialog";
import { rememberConfirmedAgentRuntimeTransition } from "../members/model-reasoning-effort-memory";
import {
  reasoningEffortLabel,
  reasoningEffortShortLabel,
  useResolvedAgentModelDisplay,
} from "../members/use-agent-model-selection";
import {
  anotherMeQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
} from "../room-queries";
import { chatUxMessages } from "./chat-ux-lingerx/chat-ux-lingerx.messages";
import {
  resolveEffortModel,
  ThinkingEffortPopover,
} from "./chat-ux-lingerx/thinking-effort-popover";
import {
  bumpModelSwitchEpoch,
  isModelSwitchInFlight,
  releaseModelSwitchLock,
  subscribeModelRecoveryTurnStore,
  tryAcquireModelSwitchLock,
} from "./model-recovery-lingerx/model-recovery-turn-store";
import "./direct-agent-model-switch.css";

const loadEditAgentRuntimeDialog = () =>
  import("../members/edit-agent-runtime-dialog");

const EditAgentRuntimeDialog = lazy(async () => ({
  default: (await loadEditAgentRuntimeDialog()).EditAgentRuntimeDialog,
}));
const ModelSwitchCheckupDot = lazy(() =>
  import("@/features/local-models/health-checkup/checkup-global-surfaces").then(
    (mod) => ({ default: mod.ModelSwitchCheckupDot }),
  ),
);

interface Props {
  accountId?: string;
  client: TeamHubClient;
  currentActorId?: string;
  externalOpenNonce?: number;
  modelSwitchLockScopeKey?: string;
  registration: TeamHubTenantAgent;
  roomId?: string;
  sharedUpdateInFlightRef?: MutableRefObject<boolean>;
  tenantId: string;
  busy?: boolean;
}

function resolveValidRuntimeType(
  runtime: TeamHubTenantAgent["runtime"] | undefined,
): TeamHubLocalRuntimeType | undefined {
  const placement = runtime?.placement;
  const candidate =
    placement?.type === "local" ? placement.runtime_type : undefined;
  return candidate && isLocalRuntimeType(candidate) ? candidate : undefined;
}

export function DirectAgentModelSwitch(props: Props) {
  const { currentActorId, registration } = props;
  if (!currentActorId || !registration?.created_by?.id) return null;
  if (registration.created_by.id !== currentActorId) {
    return (
      <ReadonlyRuntimeSummaryPill
        client={props.client}
        registration={registration}
        tenantId={props.tenantId}
      />
    );
  }
  return <RuntimeSettingsEntry {...props} />;
}

function ReadonlyRuntimeSummaryPill({
  client,
  registration,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly registration: TeamHubTenantAgent;
  readonly tenantId: string;
}) {
  const t = useT();
  const runtimeType = resolveValidRuntimeType(registration.runtime);
  const { engineBadge, label } = useResolvedAgentModelDisplay(
    client,
    tenantId,
    registration.runtime,
  );
  const effort = registration.runtime?.reasoning_effort?.trim() || undefined;
  const effortShort = effort ? reasoningEffortShortLabel(effort, t) : undefined;
  const runtimeName = runtimeType ? appNames[runtimeType] : undefined;
  const modelSummary =
    label && engineBadge ? `${label} · ${engineBadge.label}` : label;

  if (!runtimeType && !modelSummary && !effortShort) return null;

  const ariaLabel =
    effortShort && runtimeName && modelSummary
      ? t(chatUxMessages.readonlyRuntimeSummaryWithEffortAria, {
          effort: effortShort,
          model: modelSummary,
          runtime: runtimeName,
        })
      : runtimeName && modelSummary
        ? t(chatUxMessages.readonlyRuntimeSummaryAria, {
            model: modelSummary,
            runtime: runtimeName,
          })
        : [runtimeName, modelSummary, effortShort].filter(Boolean).join(" · ");
  const hint = t(chatUxMessages.readonlyRuntimeSummaryHint);
  const title = ariaLabel ? `${ariaLabel} · ${hint}` : hint;

  return (
    <div className="agent-model-switch gap-1.5">
      <div
        aria-label={ariaLabel}
        className="agent-model-switch-readonly inline-flex h-7 min-w-0 items-center rounded-full bg-[var(--composer-action-surface)] px-2.5 text-[12.5px] leading-none text-app-ink opacity-90"
        data-readonly="true"
        data-testid="agent-model-readonly-pill"
        role="group"
        title={title}
      >
        {runtimeType ? <RuntimeLogo size={15} type={runtimeType} /> : null}
        {label ? (
          <span className="agent-model-switch-trigger-label">{label}</span>
        ) : null}
        {engineBadge ? (
          <span
            className="agent-model-switch-trigger-engine"
            data-engine={engineBadge.engine}
          >
            · {engineBadge.label}
          </span>
        ) : null}
        {effortShort ? (
          <span
            className="shrink-0 whitespace-nowrap text-[12px] font-normal text-app-muted"
            data-testid="model-switch-effort-text"
          >
            {effortShort}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function RuntimeSettingsEntry({
  accountId,
  client,
  externalOpenNonce = 0,
  modelSwitchLockScopeKey,
  registration,
  roomId,
  sharedUpdateInFlightRef,
  tenantId,
  busy,
}: Props) {
  const t = useT();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [quickEffortPending, setQuickEffortPending] = useState(false);
  const [latestConfirmedAgent, setLatestConfirmedAgent] =
    useState<TeamHubTenantAgent | null>(null);
  const effectiveRegistration =
    latestConfirmedAgent &&
    latestConfirmedAgent.actor.id === registration.actor.id &&
    latestConfirmedAgent.configuration_revision >
      registration.configuration_revision
      ? latestConfirmedAgent
      : registration;
  const latestRevisionRef = useRef({
    actorId: effectiveRegistration.actor.id,
    revision: effectiveRegistration.configuration_revision,
  });
  useLayoutEffect(() => {
    latestRevisionRef.current = {
      actorId: effectiveRegistration.actor.id,
      revision: effectiveRegistration.configuration_revision,
    };
  }, [
    effectiveRegistration.actor.id,
    effectiveRegistration.configuration_revision,
  ]);

  function recordConfirmedAgent(updated: TeamHubTenantAgent) {
    setLatestConfirmedAgent((current) => {
      if (
        current &&
        current.actor.id === updated.actor.id &&
        current.configuration_revision > updated.configuration_revision
      ) {
        return current;
      }
      return updated;
    });
    if (
      updated.actor.id === registration.actor.id &&
      (latestRevisionRef.current.actorId !== updated.actor.id ||
        updated.configuration_revision > latestRevisionRef.current.revision)
    ) {
      latestRevisionRef.current = {
        actorId: updated.actor.id,
        revision: updated.configuration_revision,
      };
    }
  }

  const runtimeType = resolveValidRuntimeType(effectiveRegistration.runtime);
  const placement = effectiveRegistration.runtime?.placement;
  const computerId =
    placement?.type === "local" ? placement.computer_id : undefined;
  const computers = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(computerId),
  });
  const resolvedEffort = useMemo(
    () => resolveEffortModel(effectiveRegistration, computers.data?.items),
    [computers.data?.items, effectiveRegistration],
  );
  const hasQuickEffort = resolvedEffort !== null;

  const effort =
    effectiveRegistration.runtime?.reasoning_effort?.trim() || undefined;
  const { engineBadge, label, tooltip } = useResolvedAgentModelDisplay(
    client,
    tenantId,
    effectiveRegistration.runtime,
  );
  const effortLabel = effort ? reasoningEffortLabel(effort, t) : undefined;
  const displayEffortLabel = effort
    ? reasoningEffortShortLabel(effort, t)
    : undefined;
  const visibleSummary =
    label && engineBadge ? `${label} · ${engineBadge.label}` : label;
  const thinkingSuffix = effortLabel
    ? t(agentRuntimeMessages.thinkingTooltip, { effort: effortLabel })
    : undefined;
  const triggerTooltip =
    thinkingSuffix && (tooltip || visibleSummary)
      ? `${tooltip ?? visibleSummary} · ${thinkingSuffix}`
      : tooltip;
  const triggerAriaLabel =
    thinkingSuffix && visibleSummary
      ? `${visibleSummary} · ${thinkingSuffix}`
      : undefined;

  function preloadDialog() {
    void loadEditAgentRuntimeDialog().catch(() => {});
    void queryClient.prefetchQuery({
      ...localComputersQueryOptions(client, tenantId),
      staleTime: 30_000,
    });
    const currentPlacement = effectiveRegistration.runtime?.placement;
    const modelId = effectiveRegistration.runtime?.model;
    const isLocalLibraryPi =
      currentPlacement?.type === "local" &&
      currentPlacement.runtime_type === "pi" &&
      Boolean(currentPlacement.computer_id) &&
      typeof modelId === "string" &&
      (modelId.startsWith("localmodels-lib-") ||
        modelId.startsWith("localmodels-library/") ||
        modelId === "pi-default" ||
        modelId === "localmodels/localmodels-agent");
    if (isLocalLibraryPi && currentPlacement.computer_id) {
      void queryClient.prefetchQuery({
        ...localModelsQueryOptions(
          client,
          tenantId,
          currentPlacement.computer_id,
        ),
        staleTime: 30_000,
      });
    }
  }

  const localUpdateInFlightRef = useRef(false);
  const updateInFlightRef = sharedUpdateInFlightRef ?? localUpdateInFlightRef;
  const getScopeSwitchInFlight = useCallback(
    () =>
      modelSwitchLockScopeKey
        ? isModelSwitchInFlight(modelSwitchLockScopeKey)
        : false,
    [modelSwitchLockScopeKey],
  );
  const scopeSwitchInFlight = useSyncExternalStore(
    subscribeModelRecoveryTurnStore,
    getScopeSwitchInFlight,
    getScopeSwitchInFlight,
  );
  const lastHandledOpenNonceRef = useRef(externalOpenNonce);
  const pendingPreviousRegistrationRef = useRef<TeamHubTenantAgent | undefined>(
    undefined,
  );
  const update = useMutation({
    mutationFn: (input: AgentRuntimeUpdateInput) => {
      pendingPreviousRegistrationRef.current = effectiveRegistration;
      return teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
          params: {
            path: { tenantId, agentId: effectiveRegistration.actor.id },
          },
          body: {
            ...input,
            expected_configuration_revision:
              latestRevisionRef.current.actorId ===
              effectiveRegistration.actor.id
                ? Math.max(
                    effectiveRegistration.configuration_revision,
                    latestRevisionRef.current.revision,
                  )
                : effectiveRegistration.configuration_revision,
            ...(roomId ? { source_room_id: roomId } : {}),
          },
        }),
      );
    },
    onSuccess: (updated) => {
      rememberConfirmedAgentRuntimeTransition({
        computers: computers.data?.items,
        previousRegistration: pendingPreviousRegistrationRef.current,
        tenantId,
        updated,
      });
      pendingPreviousRegistrationRef.current = undefined;
      recordConfirmedAgent(updated);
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
      if (roomId) {
        void teamHubDone(
          client.api.POST("/v0/rooms/{roomId}/presence", {
            params: { path: { roomId } },
          }),
        ).catch(() => {});
      }
      setOpen(false);
    },
  });

  const openDialogRef = useRef(() => {
    update.reset();
    preloadDialog();
    setOpen(true);
  });
  useLayoutEffect(() => {
    openDialogRef.current = () => {
      update.reset();
      preloadDialog();
      setOpen(true);
    };
  });
  useEffect(() => {
    if (
      externalOpenNonce > 0 &&
      externalOpenNonce !== lastHandledOpenNonceRef.current
    ) {
      lastHandledOpenNonceRef.current = externalOpenNonce;
      openDialogRef.current();
    }
  }, [externalOpenNonce]);

  return (
    <div className="agent-model-switch gap-1.5">
      {hasQuickEffort ? (
        <div
          className="agent-model-switch-capsule inline-flex h-7 min-w-0 items-center overflow-hidden rounded-full bg-[var(--composer-action-surface)] text-app-ink"
          data-testid="agent-model-switch-capsule"
        >
          <button
            aria-expanded={open}
            aria-haspopup="dialog"
            aria-label={triggerAriaLabel}
            className="agent-model-switch-trigger"
            onClick={() => {
              update.reset();
              setOpen(true);
            }}
            onFocus={preloadDialog}
            onPointerEnter={preloadDialog}
            title={triggerTooltip}
            type="button"
          >
            {runtimeType ? <RuntimeLogo size={15} type={runtimeType} /> : null}
            <span className="agent-model-switch-trigger-label">{label}</span>
            {engineBadge ? (
              <>
                {" "}
                <span
                  className="agent-model-switch-trigger-engine"
                  data-engine={engineBadge.engine}
                  title={triggerTooltip ? undefined : engineBadge.title}
                >
                  · {engineBadge.label}
                </span>
              </>
            ) : null}
          </button>
          <ThinkingEffortPopover
            busy={busy}
            client={client}
            externalPending={update.isPending || scopeSwitchInFlight}
            modelSwitchLockScopeKey={modelSwitchLockScopeKey}
            onOpenFullSettings={() => {
              update.reset();
              preloadDialog();
              setOpen(true);
            }}
            onPendingChange={setQuickEffortPending}
            onUpdated={recordConfirmedAgent}
            registration={effectiveRegistration}
            roomId={roomId}
            tenantId={tenantId}
            updateInFlightRef={updateInFlightRef}
            variant="capsule-segment"
          />
        </div>
      ) : (
        <button
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={triggerAriaLabel}
          className="agent-model-switch-trigger"
          onClick={() => {
            update.reset();
            setOpen(true);
          }}
          onFocus={preloadDialog}
          onPointerEnter={preloadDialog}
          title={triggerTooltip}
          type="button"
        >
          {runtimeType ? <RuntimeLogo size={15} type={runtimeType} /> : null}
          <span className="agent-model-switch-trigger-label">{label}</span>
          {/* A long model label shortens with an ellipsis while engine badge, effort token, and chevron stay pinned. */}
          {engineBadge ? (
            <>
              {" "}
              <span
                className="agent-model-switch-trigger-engine"
                data-engine={engineBadge.engine}
                title={triggerTooltip ? undefined : engineBadge.title}
              >
                · {engineBadge.label}
              </span>
            </>
          ) : null}
          {displayEffortLabel ? (
            <span
              className="shrink-0 whitespace-nowrap text-[12px] font-normal text-app-muted"
              data-testid="model-switch-effort-text"
            >
              {displayEffortLabel}
            </span>
          ) : null}
          <Icon
            aria-hidden="true"
            className="agent-model-switch-trigger-chevron"
            icon={ArrowDown01Icon}
            size={12}
          />
        </button>
      )}
      {effectiveRegistration.runtime?.placement?.type === "local" ? (
        <Suspense fallback={null}>
          <ModelSwitchCheckupDot
            client={client}
            runtime={effectiveRegistration.runtime}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
      {open ? (
        <Suspense fallback={null}>
          <EditAgentRuntimeDialog
            chatAccountId={accountId}
            client={client}
            registration={effectiveRegistration}
            tenantId={tenantId}
            busy={busy}
            isPending={
              update.isPending || quickEffortPending || scopeSwitchInFlight
            }
            error={update.error?.message}
            onClose={() => {
              if (!update.isPending && !scopeSwitchInFlight) setOpen(false);
            }}
            onSave={(input) => {
              if (updateInFlightRef.current) return;
              const lockScopeKey = modelSwitchLockScopeKey;
              const lockToken = lockScopeKey
                ? tryAcquireModelSwitchLock(lockScopeKey)
                : null;
              if (lockScopeKey && !lockToken) return;
              updateInFlightRef.current = true;
              void update
                .mutateAsync(input)
                .then(
                  () => {
                    if (lockScopeKey) bumpModelSwitchEpoch(lockScopeKey);
                  },
                  () => undefined,
                )
                .finally(() => {
                  if (lockScopeKey && lockToken) {
                    if (releaseModelSwitchLock(lockScopeKey, lockToken)) {
                      updateInFlightRef.current = false;
                    }
                  } else {
                    updateInFlightRef.current = false;
                  }
                });
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
