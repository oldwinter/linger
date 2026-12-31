import { type QueryClient, useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { Translate } from "@/i18n/language";

import { localModelsMessages as m } from "./local-models.messages";
import {
  actOnLocalComputerMultimodal,
  localMultimodalActionMutationKey,
  localMultimodalStatusQueryKey,
  normalizeMultimodalStatus,
  trimMultimodalTargetId,
  type LocalMultimodalActionRequest,
} from "./local-models-queries";

interface MultimodalActionVariables {
  readonly reqComputerId: string;
  readonly reqSeq: number;
  readonly reqTenantId: string;
  readonly request: LocalMultimodalActionRequest;
}

/**
 * Wraps the non-LLM multimodal management mutation (`install`, `uninstall`,
 * `download`, `remove`, `start`, `stop`) with a synchronous `useRef` lock and
 * sequence/scope guard so same-tick double-clicks cannot fire duplicate POSTs
 * before React Query commits pending state.
 */
export function useMultimodalAction({
  client,
  computerId,
  offline,
  queryClient,
  readOnly,
  t,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly computerId: string;
  readonly offline: boolean;
  readonly queryClient: QueryClient;
  readonly readOnly: boolean;
  readonly t: Translate;
  readonly tenantId: string;
}) {
  const [multimodalError, setMultimodalError] = useState<string | null>(null);
  const [multimodalPendingKey, setMultimodalPendingKey] = useState<
    string | null
  >(null);
  const pendingKeyRef = useRef<string | null>(null);
  const actionSeqRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      actionSeqRef.current += 1;
      pendingKeyRef.current = null;
    };
  }, []);

  useEffect(() => {
    actionSeqRef.current += 1;
    pendingKeyRef.current = null;
    setMultimodalPendingKey(null);
    setMultimodalError(null);
  }, [computerId, tenantId]);

  const mutation = useMutation({
    mutationFn: ({
      reqComputerId,
      reqTenantId,
      request,
    }: MultimodalActionVariables) =>
      actOnLocalComputerMultimodal(client, reqTenantId, reqComputerId, request),
    mutationKey: localMultimodalActionMutationKey(tenantId, computerId),
    onError: (error, { reqSeq }) => {
      if (!isMountedRef.current || actionSeqRef.current !== reqSeq) return;
      const reason =
        error instanceof TeamHubError && error.message.trim()
          ? error.message.trim()
          : null;
      setMultimodalError(
        reason
          ? t(m.multimodalManageActionFailed, { reason })
          : t(m.multimodalManageFallbackError),
      );
    },
    onSettled: (_data, _error, { reqComputerId, reqSeq, reqTenantId }) => {
      if (actionSeqRef.current === reqSeq) {
        pendingKeyRef.current = null;
        if (isMountedRef.current) {
          setMultimodalPendingKey(null);
        }
      }
      void queryClient.invalidateQueries({
        queryKey: localMultimodalStatusQueryKey(reqTenantId, reqComputerId),
      });
    },
    onSuccess: (response, { reqComputerId, reqTenantId }) => {
      const normalized = normalizeMultimodalStatus(response?.status);
      if (normalized.computer_id === reqComputerId) {
        queryClient.setQueryData(
          localMultimodalStatusQueryKey(reqTenantId, reqComputerId),
          normalized,
        );
      }
    },
  });

  const { mutate } = mutation;

  const handleMultimodalAction = useCallback(
    (request: LocalMultimodalActionRequest) => {
      if (offline || readOnly || !tenantId || !computerId) return;
      const targetId =
        typeof request.target_id === "string"
          ? trimMultimodalTargetId(request.target_id)
          : "";
      if (!targetId || pendingKeyRef.current !== null) return;
      const targetKey = `${request.target_type}:${targetId}`;
      const reqSeq = ++actionSeqRef.current;
      pendingKeyRef.current = targetKey;
      setMultimodalError(null);
      setMultimodalPendingKey(targetKey);
      try {
        mutate({
          reqComputerId: computerId,
          reqSeq,
          reqTenantId: tenantId,
          request,
        });
      } catch (error) {
        if (actionSeqRef.current === reqSeq) {
          pendingKeyRef.current = null;
          setMultimodalPendingKey(null);
        }
        throw error;
      }
    },
    [computerId, mutate, offline, readOnly, tenantId],
  );

  return {
    handleMultimodalAction,
    multimodalError,
    multimodalPendingKey,
  };
}
