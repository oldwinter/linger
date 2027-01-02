import { useMutation, type QueryClient } from "@tanstack/react-query";
import { useRef } from "react";

import { invalidateCompanionQueries } from "../companion-queries";
import {
  normalizeRelayChainResult,
  type DesktopRelayChainBridge,
  type RelayChainAddInput,
  type RelayChainFailureCode,
  type RelayChainResult,
  type RelayChainSelectionPolicy,
  type RelayChainSnapshot,
  type RelayChainUpdateEndpointInput,
} from "./relay-chain-bridge";

interface ApplyResultCallbacks {
  readonly auditKey: readonly unknown[];
  readonly clearPendingConfirm: () => void;
  readonly onClearForm: () => void;
  readonly onCloseDialog: () => void;
  readonly onDialogError: (code: RelayChainFailureCode | undefined) => void;
  readonly onNotice: (notice: string | undefined) => void;
  readonly onProblem: (code: RelayChainFailureCode | undefined) => void;
  readonly queryClient: QueryClient;
  readonly queryKey: readonly unknown[];
  readonly refetchChain: () => Promise<unknown>;
  readonly tenantId: string;
}

interface ApplyResultOptions {
  readonly clearForm?: boolean;
  readonly closeDialog?: boolean;
  readonly successNotice?: string;
}

interface SequencedRelayChainResult {
  readonly res: RelayChainResult;
  readonly seq: number;
}

function applyRelayChainMutationResult(
  rawResult: unknown,
  callbacks: ApplyResultCallbacks,
  options?: ApplyResultOptions,
) {
  const result = normalizeRelayChainResult(rawResult);
  if (!result.ok) {
    if (options?.closeDialog) {
      callbacks.onDialogError(result.reason);
    } else {
      callbacks.onNotice(undefined);
      callbacks.onProblem(result.reason);
    }
    callbacks.clearPendingConfirm();
    void callbacks.refetchChain();
    return;
  }
  callbacks.queryClient.setQueryData(callbacks.queryKey, result);
  void invalidateCompanionQueries(callbacks.queryClient, callbacks.tenantId);
  void callbacks.queryClient.invalidateQueries({
    queryKey: callbacks.auditKey,
  });
  callbacks.onProblem(undefined);
  callbacks.onDialogError(undefined);
  callbacks.clearPendingConfirm();
  if (options?.clearForm) callbacks.onClearForm();
  if (options?.closeDialog) callbacks.onCloseDialog();
  callbacks.onNotice(options?.successNotice);
}

async function callRelayChainBridge(
  bridge: DesktopRelayChainBridge | undefined,
  invoke: (active: DesktopRelayChainBridge) => Promise<RelayChainResult>,
): Promise<RelayChainResult> {
  if (!bridge) throw new Error("Host unavailable");
  return invoke(bridge);
}

function runWithSyncLock(
  lockRef: { current: boolean },
  canRun: boolean,
  invoke: () => void,
  before?: () => void,
) {
  if (!canRun || lockRef.current) return;
  lockRef.current = true;
  try {
    before?.();
    invoke();
  } catch (error) {
    lockRef.current = false;
    throw error;
  }
}

function useBridgeMutation<TInput>(
  bridge: DesktopRelayChainBridge | undefined,
  seqRef: { readonly current: number },
  invoke: (
    active: DesktopRelayChainBridge,
    input: TInput,
  ) => Promise<RelayChainResult>,
  handlers: {
    readonly onError: () => void;
    readonly onSettled: () => void;
    readonly onSuccess: (outcome: SequencedRelayChainResult) => void;
  },
) {
  return useMutation({
    mutationFn: async (input: TInput): Promise<SequencedRelayChainResult> => {
      const seq = seqRef.current;
      const res = await callRelayChainBridge(bridge, (b) => invoke(b, input));
      return { res, seq };
    },
    onSuccess: handlers.onSuccess,
    onError: handlers.onError,
    onSettled: handlers.onSettled,
  });
}

export interface UseRelayChainMutationsParams extends ApplyResultCallbacks {
  readonly airGapped: boolean;
  readonly bridge: DesktopRelayChainBridge | undefined;
  readonly snapshot: RelayChainSnapshot | undefined;
  readonly updateSuccessNotice: string;
}

function useRelayProbeMutation(
  params: UseRelayChainMutationsParams,
  mutationSeqRef: { readonly current: number },
  mutationLockRef: { readonly current: boolean },
) {
  const {
    airGapped,
    bridge,
    clearPendingConfirm,
    onNotice,
    onProblem,
    snapshot,
  } = params;
  const probeLockRef = useRef(false);
  const probeStartSeqRef = useRef(0);
  const probeMutation = useBridgeMutation(
    bridge,
    probeStartSeqRef,
    (b) => b.probe(),
    {
      onError: () => {
        if (
          probeStartSeqRef.current === mutationSeqRef.current &&
          !mutationLockRef.current
        ) {
          onProblem("unavailable");
        }
      },
      onSettled: () => {
        probeLockRef.current = false;
      },
      onSuccess: ({ res, seq }) => {
        if (seq !== mutationSeqRef.current || mutationLockRef.current) return;
        applyRelayChainMutationResult(res, params);
      },
    },
  );
  const canProbe = Boolean(
    bridge &&
    snapshot &&
    !airGapped &&
    !probeMutation.isPending &&
    snapshot.enabledCount > 0,
  );
  return {
    probePending: probeMutation.isPending,
    triggerProbe: () =>
      runWithSyncLock(
        probeLockRef,
        canProbe,
        () => {
          probeStartSeqRef.current = mutationSeqRef.current;
          probeMutation.mutate(undefined);
        },
        () => {
          clearPendingConfirm();
          onNotice(undefined);
        },
      ),
  };
}

export function useRelayChainMutations(params: UseRelayChainMutationsParams) {
  const {
    airGapped,
    bridge,
    clearPendingConfirm,
    onNotice,
    onProblem,
    snapshot,
  } = params;
  const mutationLockRef = useRef(false);
  const mutationSeqRef = useRef(0);
  const probe = useRelayProbeMutation(params, mutationSeqRef, mutationLockRef);

  const applySequenced = (
    { res, seq }: SequencedRelayChainResult,
    options?: ApplyResultOptions,
  ) => {
    if (seq !== mutationSeqRef.current) return;
    mutationSeqRef.current += 1;
    applyRelayChainMutationResult(res, params, options);
  };
  const failMutation = () => {
    mutationSeqRef.current += 1;
    onNotice(undefined);
    onProblem("unavailable");
  };
  const releaseMutationLock = () => {
    mutationLockRef.current = false;
  };
  const defaultHandlers = {
    onError: failMutation,
    onSettled: releaseMutationLock,
    onSuccess: (outcome: SequencedRelayChainResult) => applySequenced(outcome),
  };

  const addMutation = useBridgeMutation(
    bridge,
    mutationSeqRef,
    (b, input: RelayChainAddInput) => b.add(input),
    {
      ...defaultHandlers,
      onSuccess: (outcome) => applySequenced(outcome, { clearForm: true }),
    },
  );
  const removeMutation = useBridgeMutation(
    bridge,
    mutationSeqRef,
    (b, id: string) => b.remove({ id }),
    {
      ...defaultHandlers,
      onSettled: () => {
        releaseMutationLock();
        clearPendingConfirm();
      },
    },
  );
  const toggleMutation = useBridgeMutation(
    bridge,
    mutationSeqRef,
    (b, input: { readonly id: string; readonly enabled: boolean }) =>
      b.setEnabled(input),
    defaultHandlers,
  );
  const reorderMutation = useBridgeMutation(
    bridge,
    mutationSeqRef,
    (b, ids: readonly string[]) => b.reorder({ ids }),
    defaultHandlers,
  );
  const policyMutation = useBridgeMutation(
    bridge,
    mutationSeqRef,
    (b, policy: RelayChainSelectionPolicy) => b.setPolicy({ policy }),
    defaultHandlers,
  );
  const updateEndpointMutation = useBridgeMutation(
    bridge,
    mutationSeqRef,
    (b, input: RelayChainUpdateEndpointInput) => b.updateEndpoint(input),
    {
      onError: () => {
        mutationSeqRef.current += 1;
        params.onDialogError("unavailable");
      },
      onSettled: releaseMutationLock,
      onSuccess: (outcome) =>
        applySequenced(outcome, {
          closeDialog: true,
          successNotice: params.updateSuccessNotice,
        }),
    },
  );

  const busy =
    !snapshot ||
    addMutation.isPending ||
    removeMutation.isPending ||
    toggleMutation.isPending ||
    reorderMutation.isPending ||
    policyMutation.isPending ||
    updateEndpointMutation.isPending;
  const canMutate = Boolean(bridge && snapshot && !busy && !airGapped);
  const lock = (invoke: () => void, before?: () => void) =>
    runWithSyncLock(
      mutationLockRef,
      canMutate,
      () => {
        mutationSeqRef.current += 1;
        invoke();
      },
      before,
    );

  return {
    addPending: addMutation.isPending,
    busy,
    isMutationLocked: () => mutationLockRef.current,
    probePending: probe.probePending,
    removePending: removeMutation.isPending,
    togglePending: toggleMutation.isPending,
    triggerAdd: (input: RelayChainAddInput, before?: () => void) =>
      lock(() => addMutation.mutate(input), before),
    triggerPolicy: (policy: RelayChainSelectionPolicy, before?: () => void) =>
      lock(() => policyMutation.mutate(policy), before),
    triggerProbe: probe.triggerProbe,
    triggerRemove: (id: string, before?: () => void) =>
      lock(() => removeMutation.mutate(id), before),
    triggerReorder: (ids: readonly string[], before?: () => void) =>
      lock(() => reorderMutation.mutate(ids), before),
    triggerToggle: (
      input: { readonly id: string; readonly enabled: boolean },
      before?: () => void,
    ) => lock(() => toggleMutation.mutate(input), before),
    triggerUpdateEndpoint: (input: RelayChainUpdateEndpointInput) =>
      lock(() => updateEndpointMutation.mutate(input)),
    updatePending: updateEndpointMutation.isPending,
  };
}
