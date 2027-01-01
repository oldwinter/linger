import {
  useMutation,
  useQueries,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { ComputerPicker } from "@/features/local-models/computer-picker";
import {
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { mcpToolsBaselineMessages as bm } from "./mcp-tools-baseline.messages";
import {
  baselineNoticeKey,
  buildActionErrorNotice,
  DECISION_POLL_INTERVAL_MS,
  DECISION_POLL_MAX_ATTEMPTS,
  hasAttention,
  isDigestMismatchError,
  isOfflineError,
  isStorageError,
  isTerminalDecisionStatus,
  localMcpToolsBaselinesQueryKey,
  normalizeBaselines,
  pruneNoticesForComputer,
  type LocalMcpToolsBaselinesView,
  type McpToolBaselinePendingView,
  type PendingConfirmationDialogState,
  type ServerNotice,
} from "./mcp-tools-baseline-helpers";
import {
  McpToolsBaselineConfirmModal,
  McpToolsBaselinePendingCard,
  McpToolsBaselineStatusNotices,
} from "./mcp-tools-baseline-pending-card";

export { localMcpToolsBaselinesQueryKey };

interface ReviewTarget {
  readonly computerId: string;
  readonly computerName: string;
  readonly expectedDigest: string;
  readonly serverKey: string;
  readonly lockKey: string;
}

/**
 * Calm conditional MCP tool-change review panel embedded inside
 * `Settings -> Extensions -> MCP`.
 *
 * Renders 0px when every online Computer matches its trusted baseline and has
 * no errors. When multiple Computers exist and any Computer has pending drift
 * or a store error, surfaces a calm Computer switcher so drift on a secondary
 * Computer is never hidden behind a clean or offline default Computer.
 */
export function McpToolsBaselineReviewSection({
  onSelectQueryComputer,
  queryComputerId,
  tenantId,
}: {
  readonly onSelectQueryComputer?: (computerId: string) => void;
  readonly queryComputerId?: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const activeComputer = useActiveComputer({
    onSelectQueryComputer,
    queryComputerId,
    tenantIdOverride: tenantId,
  });
  const [manualComputerId, setManualComputerId] = useState<string | undefined>(
    undefined,
  );
  const [noticeByKey, setNoticeByKey] = useState<
    Readonly<Record<string, ServerNotice>>
  >({});
  const [pendingConfirmation, setPendingConfirmation] =
    useState<PendingConfirmationDialogState | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const inFlight = useRef(new Set<string>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const computers = activeComputer.computers;
  const onlineComputers = useMemo(
    () => computers.filter((item) => item.status === "online"),
    [computers],
  );

  const baselineQueries = useQueries({
    queries: onlineComputers.map((item) => ({
      enabled: Boolean(tenantId && item.computer_id),
      queryFn: async () => {
        const data = await teamHubData(
          client.api.GET(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
            {
              params: { path: { computerId: item.computer_id, tenantId } },
            },
          ),
        );
        if (mountedRef.current) {
          syncNoticesForComputer(item.computer_id, data);
        }
        return data;
      },
      queryKey: localMcpToolsBaselinesQueryKey(tenantId, item.computer_id),
      retry: false,
      select: normalizeBaselines,
    })),
  });

  const queryByComputerId = useMemo(() => {
    const map = new Map<
      string,
      UseQueryResult<LocalMcpToolsBaselinesView, Error>
    >();
    onlineComputers.forEach((item, index) => {
      const q = baselineQueries[index];
      if (q) map.set(item.computer_id, q);
    });
    return map;
  }, [baselineQueries, onlineComputers]);

  const computersWithAttention = useMemo(
    () =>
      onlineComputers.filter((item) => {
        const q = queryByComputerId.get(item.computer_id);
        return Boolean(q && (q.isError || hasAttention(q.data)));
      }),
    [onlineComputers, queryByComputerId],
  );

  // Honor explicit ?computerId= or user picker choice first; otherwise focus
  // the active Computer if it has attention, or auto-surface the first
  // secondary Computer with pending drift so it is never hidden behind a clean
  // or offline default Computer.
  const explicitComputerId = queryComputerId ?? manualComputerId;
  const explicitComputer = explicitComputerId
    ? computers.find((item) => item.computer_id === explicitComputerId)
    : undefined;
  const defaultComputer = activeComputer.selectedComputer;
  const defaultHasAttention = Boolean(
    defaultComputer &&
    computersWithAttention.some(
      (item) => item.computer_id === defaultComputer.computer_id,
    ),
  );
  const displayedComputer =
    explicitComputer ??
    (defaultHasAttention
      ? defaultComputer
      : (computersWithAttention[0] ?? defaultComputer));
  const displayedComputerId = displayedComputer?.computer_id ?? "";
  const displayedOnline = displayedComputer?.status === "online";
  const displayedQuery = displayedComputerId
    ? queryByComputerId.get(displayedComputerId)
    : undefined;
  const displayedData = displayedQuery?.data;
  const otherAttentionCount = computersWithAttention.filter(
    (item) => item.computer_id !== displayedComputerId,
  ).length;

  function clearNotice(computerId: string, serverKey: string) {
    const key = baselineNoticeKey(computerId, serverKey);
    setNoticeByKey((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function syncNoticesForComputer(
    computerId: string,
    latest: LocalMcpToolsBaselinesView | undefined,
    options?: {
      readonly clearRetryableFor?: {
        readonly pendingDigest: string;
        readonly serverKey: string;
      };
    },
  ) {
    setNoticeByKey((prev) =>
      pruneNoticesForComputer(
        prev,
        computerId,
        latest,
        options?.clearRetryableFor,
      ),
    );
  }

  function setNotice(
    computerId: string,
    serverKey: string,
    notice: ServerNotice,
  ) {
    const key = baselineNoticeKey(computerId, serverKey);
    setNoticeByKey((prev) => ({
      ...prev,
      [key]: notice,
    }));
  }

  async function refetchComputerBaselines(
    computerId: string,
    options?: {
      readonly clearRetryableFor?: {
        readonly pendingDigest: string;
        readonly serverKey: string;
      };
    },
  ): Promise<{
    readonly data?: LocalMcpToolsBaselinesView;
    readonly ok: boolean;
  }> {
    const targetQuery = queryByComputerId.get(computerId);
    if (!targetQuery) {
      await queryClient.invalidateQueries({
        queryKey: localMcpToolsBaselinesQueryKey(tenantId, computerId),
      });
      if (mountedRef.current) {
        syncNoticesForComputer(computerId, undefined, options);
      }
      return { data: undefined, ok: true };
    }
    const result = await targetQuery.refetch();
    if (result.status === "success") {
      if (mountedRef.current) {
        syncNoticesForComputer(computerId, result.data, options);
      }
      return { data: result.data, ok: true };
    }
    return { ok: false };
  }

  function handleRetryRefresh(
    computerId: string,
    retryTarget?: {
      readonly pendingDigest: string;
      readonly serverKey: string;
    },
  ) {
    void refetchComputerBaselines(
      computerId,
      retryTarget ? { clearRetryableFor: retryTarget } : undefined,
    );
  }

  async function handleDigestMismatch(
    computerId: string,
    serverKey: string,
    fallbackDigest: string,
  ) {
    const refreshed = await refetchComputerBaselines(computerId);
    if (!mountedRef.current) return;
    if (refreshed.ok) {
      const matched = (refreshed.data?.pending ?? []).find(
        (item) => item.server_key === serverKey,
      );
      if (matched) {
        setNotice(computerId, serverKey, {
          pendingDigest: matched.pending_digest,
          text: t(bm.conflictNotice),
          tone: "warning",
        });
      }
    } else {
      setNotice(computerId, serverKey, {
        pendingDigest: fallbackDigest,
        retryable: true,
        text: t(bm.conflictRefreshFailedNotice),
        tone: "danger",
      });
    }
  }

  function reportActionError(
    error: unknown,
    computerId: string,
    computerName: string,
    serverKey: string,
    expectedDigest: string,
  ) {
    if (isDigestMismatchError(error)) {
      void handleDigestMismatch(computerId, serverKey, expectedDigest);
      return;
    }
    setNotice(
      computerId,
      serverKey,
      buildActionErrorNotice(t, error, computerName, expectedDigest),
    );
  }

  async function readDecisionCardState(
    roomId: string,
    messageId: string,
  ): Promise<{ readonly status?: string; readonly outcome?: string }> {
    const latest = await teamHubData(
      client.api.GET("/v0/rooms/{roomId}/messages/{messageId}", {
        params: { path: { messageId, roomId } },
      }),
    );
    const card = latest.card;
    return {
      outcome: card && "outcome" in card ? card.outcome : undefined,
      status: card?.status,
    };
  }

  async function pollDecisionToTerminal(
    roomId: string,
    messageId: string,
    initial: TeamHubMessage,
  ): Promise<{ readonly status?: string; readonly outcome?: string }> {
    const initialCard = initial.card;
    if (isTerminalDecisionStatus(initialCard?.status)) {
      return {
        outcome:
          initialCard && "outcome" in initialCard
            ? initialCard.outcome
            : undefined,
        status: initialCard?.status,
      };
    }
    for (let attempt = 0; attempt < DECISION_POLL_MAX_ATTEMPTS; attempt += 1) {
      await new Promise((resolve) =>
        setTimeout(resolve, DECISION_POLL_INTERVAL_MS),
      );
      if (!mountedRef.current) {
        return { status: "cancelled" };
      }
      const latest = await readDecisionCardState(roomId, messageId);
      if (isTerminalDecisionStatus(latest.status)) {
        return latest;
      }
    }
    return { status: "pending_timeout" };
  }

  async function applyTerminalDecisionOutcome(
    result: { readonly status?: string; readonly outcome?: string },
    state: PendingConfirmationDialogState,
  ) {
    if (!mountedRef.current) return;
    const { computerId, computerName, confirmation, serverKey } = state;
    const expectedDigest = confirmation.expected_digest;
    if (result.status === "denied") {
      setPendingConfirmation(null);
      setConfirmError(null);
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        text: t(bm.confirmDeniedNotice),
        tone: "warning",
      });
      return;
    }
    if (result.status === "succeeded") {
      setPendingConfirmation(null);
      setConfirmError(null);
      clearNotice(computerId, serverKey);
      await refetchComputerBaselines(computerId);
      return;
    }
    if (result.status === "expired") {
      setPendingConfirmation(null);
      setConfirmError(null);
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        text: t(bm.confirmExpiredNotice),
        tone: "warning",
      });
      return;
    }
    if (result.status === "unknown") {
      setPendingConfirmation(null);
      setConfirmError(null);
      const refreshed = await refetchComputerBaselines(computerId);
      if (!mountedRef.current) return;
      const matchedSameDigest =
        !refreshed.ok ||
        (refreshed.data?.pending ?? []).some(
          (item) =>
            item.server_key === serverKey &&
            item.pending_digest === expectedDigest,
        );
      if (matchedSameDigest) {
        setNotice(computerId, serverKey, {
          pendingDigest: expectedDigest,
          retryable: true,
          text: t(bm.confirmUnknownNotice, { computer: computerName }),
          tone: "warning",
        });
      }
      return;
    }
    if (result.status === "pending_timeout") {
      setPendingConfirmation(null);
      setConfirmError(null);
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        retryable: true,
        text: t(bm.confirmPendingTimeoutNotice, { computer: computerName }),
        tone: "warning",
      });
      return;
    }
    if (result.status === "failed") {
      setPendingConfirmation(null);
      setConfirmError(null);
      const outcome = result.outcome ?? "";
      if (outcome.startsWith("state_conflict")) {
        await handleDigestMismatch(computerId, serverKey, expectedDigest);
        return;
      }
      if (outcome.startsWith("storage_unavailable")) {
        setNotice(computerId, serverKey, {
          pendingDigest: expectedDigest,
          retryable: true,
          text: t(bm.storageErrorNotice, { computer: computerName }),
          tone: "danger",
        });
        return;
      }
      if (outcome.startsWith("computer_offline")) {
        setNotice(computerId, serverKey, {
          pendingDigest: expectedDigest,
          retryable: true,
          text: t(bm.computerOfflineNotice, { computer: computerName }),
          tone: "warning",
        });
        return;
      }
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        retryable: true,
        text: t(bm.actionErrorNotice),
        tone: "danger",
      });
    }
  }

  function submitOnce(lockKey: string, submit: () => void) {
    if (inFlight.current.has(lockKey)) return;
    inFlight.current.add(lockKey);
    try {
      submit();
    } catch (error) {
      inFlight.current.delete(lockKey);
      throw error;
    }
  }

  function releaseLock(
    _data: unknown,
    _error: unknown,
    { lockKey }: { lockKey: string },
  ) {
    inFlight.current.delete(lockKey);
  }

  const startApprovalMutation = useMutation({
    mutationFn: async (
      input: ReviewTarget & {
        readonly isInitial: boolean;
        readonly serverId: string;
      },
    ) => {
      const confirmation = await teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
          {
            body: {
              expected_digest: input.expectedDigest,
              server_key: input.serverKey,
            },
            params: { path: { computerId: input.computerId, tenantId } },
          },
        ),
      );
      const action = confirmation?.cli_action_confirmation;
      if (
        !action ||
        typeof action.action_code !== "string" ||
        typeof confirmation.decision_id !== "string" ||
        !confirmation.decision_id.trim()
      ) {
        throw new Error("Invalid MCP baseline confirmation");
      }
      return { confirmation, input };
    },
    onSettled: releaseLock,
    onError: (error, variables) => {
      reportActionError(
        error,
        variables.computerId,
        variables.computerName,
        variables.serverKey,
        variables.expectedDigest,
      );
    },
    onSuccess: ({ confirmation, input }) => {
      clearNotice(input.computerId, input.serverKey);
      setConfirmError(null);
      setPendingConfirmation({
        computerId: input.computerId,
        computerName: input.computerName,
        confirmation,
        isInitial: input.isInitial,
        serverId: input.serverId,
        serverKey: input.serverKey,
      });
    },
  });

  const confirmDecisionMutation = useMutation({
    mutationFn: async (input: {
      readonly decision: "approve" | "deny";
      readonly lockKey: string;
      readonly state: PendingConfirmationDialogState;
    }) => {
      const { confirmation } = input.state;
      const decided = await teamHubData(
        client.api.POST("/v0/decisions/{decisionId}", {
          body: {
            decision: input.decision,
            ...(input.decision === "approve" && confirmation.payload_digest
              ? { expected_payload_digest: confirmation.payload_digest }
              : {}),
            expected_version: confirmation.card_version,
          },
          params: { path: { decisionId: confirmation.decision_id } },
        }),
      );
      if (input.decision === "deny") {
        const card = decided.card;
        return {
          outcome: card && "outcome" in card ? card.outcome : undefined,
          status: card?.status ?? "denied",
        };
      }
      return pollDecisionToTerminal(
        confirmation.room_id,
        confirmation.message_id,
        decided,
      );
    },
    onSettled: releaseLock,
    onError: async (error, variables) => {
      if (variables.decision === "deny") {
        // Re-read the card from the server before assuming whether deny failed
        // or succeeded on the server with a lost response.
        try {
          const latest = await readDecisionCardState(
            variables.state.confirmation.room_id,
            variables.state.confirmation.message_id,
          );
          if (!mountedRef.current) return;
          if (isTerminalDecisionStatus(latest.status)) {
            await applyTerminalDecisionOutcome(latest, variables.state);
            return;
          }
        } catch {
          // Keep the confirmation dialog open with a retryable error below.
        }
        if (mountedRef.current) {
          setConfirmError(t(bm.confirmDenyErrorNotice));
        }
        return;
      }
      if (
        error instanceof TeamHubError &&
        error.code === "PAYLOAD_DIGEST_MISMATCH"
      ) {
        setPendingConfirmation(null);
        void handleDigestMismatch(
          variables.state.computerId,
          variables.state.serverKey,
          variables.state.confirmation.expected_digest,
        );
        return;
      }
      if (mountedRef.current) {
        setConfirmError(t(bm.actionErrorNotice));
      }
    },
    onSuccess: async (result, variables) => {
      await applyTerminalDecisionOutcome(result, variables.state);
    },
  });

  const rejectMutation = useMutation({
    mutationFn: async (
      input: ReviewTarget,
    ): Promise<LocalMcpToolsBaselinesView> =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/reject",
          {
            body: {
              expected_digest: input.expectedDigest,
              server_key: input.serverKey,
            },
            params: { path: { computerId: input.computerId, tenantId } },
          },
        ),
      ),
    onSettled: releaseLock,
    onError: (error, variables) => {
      reportActionError(
        error,
        variables.computerId,
        variables.computerName,
        variables.serverKey,
        variables.expectedDigest,
      );
    },
    onSuccess: (updated, variables) => {
      queryClient.setQueryData(
        localMcpToolsBaselinesQueryKey(tenantId, variables.computerId),
        updated,
      );
      clearNotice(variables.computerId, variables.serverKey);
    },
  });

  function submitDecision(decision: "approve" | "deny") {
    if (!pendingConfirmation) return;
    const lockKey = `decision:${pendingConfirmation.confirmation.decision_id}`;
    submitOnce(lockKey, () => {
      setConfirmError(null);
      confirmDecisionMutation.mutate({
        decision,
        lockKey,
        state: pendingConfirmation,
      });
    });
  }

  const displayedHasError = Boolean(displayedQuery?.isError);
  const displayedHasAttention = hasAttention(displayedData);

  const selectedLoading = Boolean(
    displayedOnline &&
    displayedQuery &&
    !displayedQuery.isError &&
    !displayedQuery.isSuccess,
  );
  const selectedOffline = Boolean(
    !displayedOnline ||
    (displayedQuery?.isSuccess && displayedData?.online === false),
  );
  const selectedUnsupported = Boolean(
    displayedOnline &&
    displayedQuery?.isSuccess &&
    displayedData?.online !== false &&
    displayedData?.unsupported,
  );
  const pending: readonly McpToolBaselinePendingView[] =
    !selectedLoading &&
    !selectedOffline &&
    !selectedUnsupported &&
    displayedData &&
    Array.isArray(displayedData.pending)
      ? displayedData.pending
      : [];
  const selectedHealthy = Boolean(
    displayedOnline &&
    displayedQuery?.isSuccess &&
    displayedData &&
    displayedData.online !== false &&
    !displayedData.unsupported &&
    !displayedData.fail_closed &&
    !displayedHasError &&
    pending.length === 0,
  );

  // Calm UI (#2638): render 0px when every online Computer matches its trusted
  // baseline, has no errors, and no confirmation flow is open. Never keep an
  // empty shell mounted solely because of an orphaned row-level notice key.
  const shouldRender = Boolean(
    displayedComputer &&
    (pendingConfirmation ||
      displayedHasAttention ||
      displayedHasError ||
      computersWithAttention.length > 0 ||
      (queryComputerId && (selectedOffline || selectedUnsupported))),
  );
  if (!shouldRender || !displayedComputer) {
    return null;
  }

  const allInitial =
    pending.length > 0 &&
    pending.every((item) => item.diff?.initial_unverified);
  const someInitial = pending.some((item) => item.diff?.initial_unverified);
  const computerName = displayedComputer.display_name;

  function submitReview(
    item: McpToolBaselinePendingView,
    action: "approve" | "reject",
  ) {
    const lockKey = JSON.stringify([
      tenantId,
      displayedComputerId,
      item.server_key,
    ]);
    const target = {
      computerId: displayedComputerId,
      computerName,
      expectedDigest: item.pending_digest,
      serverKey: item.server_key,
      lockKey,
    };
    submitOnce(lockKey, () => {
      if (action === "reject") {
        rejectMutation.mutate(target);
      } else {
        startApprovalMutation.mutate({
          ...target,
          isInitial: Boolean(item.diff?.initial_unverified),
          serverId: item.server_id,
        });
      }
    });
  }

  const sectionTitle = allInitial
    ? t(bm.sectionTitleInitial)
    : t(bm.sectionTitle);
  const sectionDescription =
    pending.length === 0
      ? undefined
      : allInitial
        ? t(bm.sectionDescriptionInitial, {
            computer: computerName,
          })
        : someInitial
          ? t(bm.sectionDescriptionMixed, {
              computer: computerName,
            })
          : t(bm.sectionDescription, {
              computer: computerName,
            });

  const loadErrorIsStorage = isStorageError(displayedQuery?.error);
  const loadErrorIsOffline = isOfflineError(displayedQuery?.error);

  return (
    <div data-testid="mcp-tools-baseline-review-section">
      <SettingsSection
        description={sectionDescription}
        meta={
          <div className="flex flex-wrap items-center gap-2">
            {computers.length > 1 ? (
              <ComputerPicker
                onSelect={(nextComputerId) => {
                  setManualComputerId(nextComputerId);
                  activeComputer.selectComputer(nextComputerId);
                }}
                options={activeComputer.pickerOptions}
                value={displayedComputerId}
              />
            ) : null}
            {pending.length > 0 ? (
              <SettingsStatusBadge tone="warning">
                {t(bm.pendingBadge, { count: pending.length })}
              </SettingsStatusBadge>
            ) : null}
          </div>
        }
        title={sectionTitle}
      >
        <McpToolsBaselineStatusNotices
          computerName={computerName}
          displayedHasError={displayedHasError}
          failClosed={Boolean(displayedData?.fail_closed)}
          isFetching={Boolean(displayedQuery?.isFetching)}
          loadErrorIsOffline={loadErrorIsOffline}
          loadErrorIsStorage={loadErrorIsStorage}
          onRetryLoad={() => handleRetryRefresh(displayedComputerId)}
          otherAttentionCount={otherAttentionCount}
          selectedHealthy={selectedHealthy}
          selectedLoading={selectedLoading}
          selectedOffline={selectedOffline}
          selectedUnsupported={selectedUnsupported}
        />

        <McpToolsBaselinePendingCard
          confirmPending={confirmDecisionMutation.isPending}
          displayedComputerId={displayedComputerId}
          failClosed={Boolean(displayedData?.fail_closed)}
          isFetching={Boolean(displayedQuery?.isFetching)}
          noticeByKey={noticeByKey}
          onApprove={(item) => submitReview(item, "approve")}
          onReject={(item) => submitReview(item, "reject")}
          onRetryRow={(target) =>
            handleRetryRefresh(displayedComputerId, target)
          }
          pending={pending}
          preparingApprovalTarget={
            startApprovalMutation.isPending && startApprovalMutation.variables
              ? {
                  computerId: startApprovalMutation.variables.computerId,
                  serverKey: startApprovalMutation.variables.serverKey,
                }
              : undefined
          }
          rejectingTarget={
            rejectMutation.isPending && rejectMutation.variables
              ? {
                  computerId: rejectMutation.variables.computerId,
                  serverKey: rejectMutation.variables.serverKey,
                }
              : undefined
          }
        />
      </SettingsSection>

      <McpToolsBaselineConfirmModal
        confirmError={confirmError}
        onCancel={() => submitDecision("deny")}
        onConfirm={() => submitDecision("approve")}
        pending={confirmDecisionMutation.isPending}
        pendingConfirmation={pendingConfirmation}
      />
    </div>
  );
}
