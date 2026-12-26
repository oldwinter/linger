import { type QueryClient, useMutation } from "@tanstack/react-query";
import { type Dispatch, type SetStateAction, useRef } from "react";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";

import { parseBusyAgentNames } from "./local-model-engine-upgrade";
import {
  actOnLocalComputerModel,
  localModelActionMutationKey,
  localModelsQueryKey,
  type LocalModelAction,
  type LocalModelActionInput,
} from "./local-models-queries";
import {
  parseLocalModelRefusalDetails,
  type LocalModelRefusalDetails,
  type ModelEntry,
  type ModelStatus,
} from "./local-models-rules";
import { localModelsStaticMetricsQueryKey } from "./local-models-static-metrics-queries";
import type { useLocalModelHandoff } from "./use-local-model-handoff";

export interface AcceptedLocalModelAction {
  action: LocalModelAction;
  errorCode?: string;
  from?: ModelStatus;
  observedAt?: string;
  upgradeState?: string;
}

export interface LocalModelActionFailure {
  code?: string;
  modelId: string;
  refusal?: LocalModelRefusalDetails;
}

export interface LocalModelPendingSwitch {
  agentIds: string[];
  modelId: string;
}

/**
 * Wraps the local-model action mutation with a synchronous per-(modelId, action)
 * ref lock so rapid double-clicks cannot dispatch duplicate action requests
 * before React Query transitions the button to pending.
 */
export function useLocalModelAction({
  client,
  computerId,
  find,
  handoff,
  observedAt,
  onUpgradeEngineBusy,
  queryClient,
  setAccepted,
  setFailure,
  setPendingSwitch,
  tenantId,
}: {
  client: TeamHubClient;
  computerId: string;
  find: (modelId: string) => ModelEntry | undefined;
  handoff: ReturnType<typeof useLocalModelHandoff>;
  observedAt?: string;
  onUpgradeEngineBusy: (dialog: {
    busyAgents?: string[];
    busyCode: "AGENT_HAS_ACTIVE_RUNS" | "MODEL_BUSY";
    modelId: string;
  }) => void;
  queryClient: QueryClient;
  setAccepted: Dispatch<
    SetStateAction<Record<string, AcceptedLocalModelAction>>
  >;
  setFailure: Dispatch<SetStateAction<LocalModelActionFailure | null>>;
  setPendingSwitch: Dispatch<SetStateAction<LocalModelPendingSwitch | null>>;
  tenantId: string;
}) {
  const mutationKey = localModelActionMutationKey(tenantId, computerId);
  const pendingActionsRef = useRef<Set<string>>(new Set());
  const action = useMutation({
    mutationFn: (input: LocalModelActionInput) =>
      actOnLocalComputerModel(client, tenantId, computerId, input),
    mutationKey,
    onError: (error, input) => {
      if (
        input.action === "upgrade_engine" &&
        error instanceof TeamHubError &&
        (error.code === "AGENT_HAS_ACTIVE_RUNS" || error.code === "MODEL_BUSY")
      ) {
        setFailure(null);
        onUpgradeEngineBusy({
          busyAgents: parseBusyAgentNames(error.details),
          busyCode: error.code,
          modelId: input.modelId,
        });
        return;
      }
      setFailure({
        code: error instanceof TeamHubError ? error.code : undefined,
        modelId: input.modelId,
        refusal:
          error instanceof TeamHubError
            ? parseLocalModelRefusalDetails(error.details)
            : undefined,
      });
      handoff.cancel(input);
      setPendingSwitch((current) =>
        current?.modelId === input.modelId ? null : current,
      );
    },
    onMutate: (input) => {
      setFailure(null);
      const current = find(input.modelId);
      return {
        errorCode: current?.model.error?.code,
        from: current?.status,
        observedAt,
        upgradeState: current?.model.engine_update?.upgrade_state,
      };
    },
    onSuccess: (_result, input, started) =>
      setAccepted((current) => ({
        ...current,
        [input.modelId]: {
          action: input.action,
          errorCode: started?.errorCode,
          from: started?.from,
          observedAt: started?.observedAt,
          upgradeState: started?.upgradeState,
        },
      })),
    // The Computer answers at once; a fresh read shows what it started even
    // before its next snapshot hint.
    onSettled: async (_result, error, input) => {
      try {
        const queryKey = localModelsQueryKey(tenantId, computerId);
        const revision =
          queryClient.getQueryState(queryKey)?.dataUpdateCount ?? 0;
        await queryClient.invalidateQueries({ queryKey });
        if (!error) {
          handoff.confirm(input, revision);
          if (input.action === "load" || input.action === "unload") {
            void queryClient.invalidateQueries({
              queryKey: localModelsStaticMetricsQueryKey(tenantId, computerId),
            });
          }
        }
      } finally {
        pendingActionsRef.current.delete(`${input.modelId}:${input.action}`);
      }
    },
  });

  function dispatch(input: LocalModelActionInput, beforeMutate?: () => void) {
    const actionKey = `${input.modelId}:${input.action}`;
    if (pendingActionsRef.current.has(actionKey)) return;
    pendingActionsRef.current.add(actionKey);
    beforeMutate?.();
    action.mutate(input);
  }

  return { dispatch, mutationKey };
}
