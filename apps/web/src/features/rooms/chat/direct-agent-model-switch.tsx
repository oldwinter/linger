import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  lazy,
  type MutableRefObject,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Icon } from "@/components/ui/icon";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import {
  localModelsQueryOptions,
  tenantLocalModelsQueryKey,
} from "@/features/local-models/local-models-queries";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { type TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { agentRuntimeMessages } from "../members/agent-runtime.messages";
import type { AgentRuntimeUpdateInput } from "../members/edit-agent-runtime-dialog";
import {
  reasoningEffortLabel,
  useResolvedAgentModelDisplay,
} from "../members/use-agent-model-selection";
import {
  anotherMeQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
} from "../room-queries";
import { ThinkingEffortPopover } from "./chat-ux-lingerx/thinking-effort-popover";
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

export function DirectAgentModelSwitch(props: Props) {
  const { currentActorId, registration } = props;
  if (!currentActorId || registration?.created_by?.id !== currentActorId)
    return null;
  return <RuntimeSettingsEntry {...props} />;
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

  const effort = effectiveRegistration.runtime?.reasoning_effort;
  const { engineBadge, label, tooltip } = useResolvedAgentModelDisplay(
    client,
    tenantId,
    effectiveRegistration.runtime,
  );
  const effortLabel = effort ? reasoningEffortLabel(effort, t) : undefined;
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
    const placement = effectiveRegistration.runtime?.placement;
    const modelId = effectiveRegistration.runtime?.model;
    const isLocalLibraryPi =
      placement?.type === "local" &&
      placement.runtime_type === "pi" &&
      Boolean(placement.computer_id) &&
      typeof modelId === "string" &&
      (modelId.startsWith("localmodels-lib-") ||
        modelId.startsWith("localmodels-library/") ||
        modelId === "pi-default" ||
        modelId === "localmodels/localmodels-agent");
    if (isLocalLibraryPi && placement.computer_id) {
      void queryClient.prefetchQuery({
        ...localModelsQueryOptions(client, tenantId, placement.computer_id),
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
  const update = useMutation({
    mutationFn: (input: AgentRuntimeUpdateInput) =>
      teamHubData(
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
      ),
    onSuccess: (updated) => {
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
    <div className="agent-model-switch flex-wrap gap-1">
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
        <span className="agent-model-switch-trigger-label">{label}</span>
        {/* A long model label shortens with an ellipsis while engine badge and chevron stay pinned. */}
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
        <Icon
          aria-hidden="true"
          className="agent-model-switch-trigger-chevron"
          icon={ArrowDown01Icon}
          size={13}
        />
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
      />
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
