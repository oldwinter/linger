import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  FolderOpenIcon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { showToast } from "@/components/ui/toast-store";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  assistantWorkspacesQueryKey,
  bumpAssistantWorkspacesReadEpoch,
  formatFriendlyHomePath,
  getAssistantWorkspacesReadEpoch,
  getDesktopAssistantWorkspacesApi,
  isBlockingSyncErrorCode,
  resolveAssistantFolderAvailability,
  resolveAssistantWorkspaceErrorMessage,
  type AssistantWorkspaceSyncErrorCode,
  type DesktopAssistantWorkspacesSummary,
  type WebDesktopAssistantWorkspacesApi,
} from "./storage-manager-client";
import { storageManagerMessages as m } from "./storage-manager.messages";

export interface AssistantFileLocationRowProps {
  /** Authoritative runtime `agent_management_id` (NEVER `actor.id`). */
  readonly agentId: string | undefined;
  readonly desktopClient?: WebDesktopAssistantWorkspacesApi | null;
  readonly displayName: string;
  readonly tenantId: string;
}

/**
 * Lightweight collapsible "File location" row mounted inside
 * `EditAgentRuntimeDialog`. Automatically hidden in pure Web mode or when
 * `agent_management_id` is absent.
 */
export function AssistantFileLocationRow({
  agentId,
  desktopClient,
  displayName,
  tenantId,
}: AssistantFileLocationRowProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const isExpert = interfaceMode ? !interfaceMode.simple : false;

  const trimmedAgentId = agentId?.trim() ?? "";

  const api =
    desktopClient === undefined
      ? getDesktopAssistantWorkspacesApi()
      : (desktopClient ?? undefined);

  const [expanded, setExpanded] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [localPendingSync, setLocalPendingSync] = useState(false);
  const [openBlockingError, setOpenBlockingError] = useState<{
    readonly tenantId: string;
    readonly code: AssistantWorkspaceSyncErrorCode;
  } | null>(null);

  const scopeRef = useRef({ tenantId, agentId: trimmedAgentId });
  const requestGenRef = useRef(0);
  const pendingMarkedSummaryRef = useRef<
    DesktopAssistantWorkspacesSummary | undefined
  >(undefined);
  useEffect(() => {
    scopeRef.current = { tenantId, agentId: trimmedAgentId };
    requestGenRef.current += 1;
    pendingMarkedSummaryRef.current = undefined;
    setLocalPendingSync(false);
    setOpenBlockingError((prev) =>
      prev && prev.tenantId === tenantId ? prev : null,
    );
  }, [tenantId, trimmedAgentId]);

  const summaryQuery = useQuery({
    enabled: Boolean(api && trimmedAgentId),
    queryFn: async () => {
      const reqTenant = tenantId;
      const reqEpoch = bumpAssistantWorkspacesReadEpoch(queryClient, reqTenant);
      const fetched = await api!.getSummary();
      if (
        getAssistantWorkspacesReadEpoch(queryClient, reqTenant) !== reqEpoch
      ) {
        const current =
          queryClient.getQueryData<DesktopAssistantWorkspacesSummary>(
            assistantWorkspacesQueryKey(reqTenant),
          );
        if (current) {
          return current;
        }
        return fetched;
      }
      if (scopeRef.current.tenantId === reqTenant) {
        setOpenBlockingError(null);
      }
      return fetched;
    },
    queryKey: assistantWorkspacesQueryKey(tenantId),
    staleTime: 30_000,
  });

  // Clear local pending sync indicator as soon as a fresh confirmed synced
  // summary arrives (different snapshot from when pending was marked).
  useEffect(() => {
    const nextSummary = summaryQuery.data;
    if (
      localPendingSync &&
      nextSummary &&
      nextSummary !== pendingMarkedSummaryRef.current &&
      nextSummary.daemonStatus === "online" &&
      nextSummary.hasPendingSync !== true
    ) {
      pendingMarkedSummaryRef.current = undefined;
      setLocalPendingSync(false);
    }
  }, [localPendingSync, summaryQuery.data]);

  if (!api || !trimmedAgentId) return null;

  const summary = summaryQuery.data;
  const item = summary?.assistants.find(
    (entry) => entry.agentId === trimmedAgentId,
  );
  const isLoadingInitialSummary = summaryQuery.isPending && !summary;
  const isInitialLoadError = summaryQuery.isError && !summary;
  const activeOpenBlockingCode =
    openBlockingError?.tenantId === tenantId
      ? openBlockingError.code
      : undefined;
  const effectiveSyncErrorCode =
    activeOpenBlockingCode ?? summary?.syncErrorCode;
  const availability = resolveAssistantFolderAvailability({
    ...(item ? { item } : {}),
    ...(summary?.daemonStatus
      ? { summaryDaemonStatus: summary.daemonStatus }
      : {}),
    ...(effectiveSyncErrorCode
      ? { summarySyncErrorCode: effectiveSyncErrorCode }
      : {}),
  });
  const openBlocked =
    availability.openUnavailable ||
    isLoadingInitialSummary ||
    isInitialLoadError;
  const isCustom = item?.isCustomOverride === true;
  const isPendingSync = localPendingSync || summary?.hasPendingSync === true;
  const rawPath = openBlocked
    ? ""
    : (item?.effectivePath ??
      (summary?.effectiveDefaultRoot
        ? `${summary.effectiveDefaultRoot.replace(/[\\/]+$/u, "")}/${displayName.trim() || trimmedAgentId}`
        : `~/LingerX/Assistants/${displayName.trim() || trimmedAgentId}`));
  const displayPath = rawPath
    ? isExpert
      ? rawPath
      : formatFriendlyHomePath(rawPath)
    : "";

  async function handleRetrySummary() {
    if (!api || !trimmedAgentId || busyAction) return;
    const queryKey = assistantWorkspacesQueryKey(tenantId);
    await queryClient.cancelQueries({ queryKey });
    await summaryQuery.refetch();
  }

  async function handleOpen() {
    if (!api || !trimmedAgentId || busyAction || openBlocked) {
      return;
    }
    const reqTenant = tenantId;
    const reqAgent = trimmedAgentId;
    const reqGen = ++requestGenRef.current;
    setBusyAction("open");
    try {
      const res = await api.openFolder({
        target: "assistant_current",
        agentId: reqAgent,
        displayName,
      });
      if (
        scopeRef.current.tenantId !== reqTenant ||
        scopeRef.current.agentId !== reqAgent ||
        requestGenRef.current !== reqGen
      ) {
        return;
      }
      if (!res.ok) {
        if (isBlockingSyncErrorCode(res.code)) {
          const blockingCode = res.code;
          const queryKey = assistantWorkspacesQueryKey(reqTenant);
          const blockingEpoch = bumpAssistantWorkspacesReadEpoch(
            queryClient,
            reqTenant,
          );
          setOpenBlockingError({ tenantId: reqTenant, code: blockingCode });
          queryClient.setQueryData<DesktopAssistantWorkspacesSummary>(
            queryKey,
            (prev) => (prev ? { ...prev, syncErrorCode: blockingCode } : prev),
          );
          await queryClient.cancelQueries({ queryKey });
          if (
            getAssistantWorkspacesReadEpoch(queryClient, reqTenant) ===
            blockingEpoch
          ) {
            queryClient.setQueryData<DesktopAssistantWorkspacesSummary>(
              queryKey,
              (prev) =>
                prev ? { ...prev, syncErrorCode: blockingCode } : prev,
            );
          }
        }
        showToast({
          message: t(m.localEntryOpenFailed, {
            reason: resolveAssistantWorkspaceErrorMessage(res.code, t),
          }),
          tone: "danger",
        });
      }
    } catch {
      if (
        scopeRef.current.tenantId === reqTenant &&
        scopeRef.current.agentId === reqAgent &&
        requestGenRef.current === reqGen
      ) {
        showToast({
          message: t(m.localEntryOpenFailed, {
            reason: resolveAssistantWorkspaceErrorMessage("OPEN_FAILED", t),
          }),
          tone: "danger",
        });
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleChangeLocation() {
    if (!api || !trimmedAgentId || busyAction) return;
    const reqTenant = tenantId;
    const reqAgent = trimmedAgentId;
    const reqGen = ++requestGenRef.current;
    setBusyAction("pick");
    try {
      const res = await api.pickAndSetAssistantOverride({
        agentId: reqAgent,
        displayName,
      });
      if (
        scopeRef.current.tenantId !== reqTenant ||
        scopeRef.current.agentId !== reqAgent ||
        requestGenRef.current !== reqGen
      ) {
        return;
      }
      if (res.canceled || res.code === "CANCELLED") return;
      if (!res.ok) {
        if (res.summary) {
          bumpAssistantWorkspacesReadEpoch(queryClient, reqTenant);
          queryClient.setQueryData(
            assistantWorkspacesQueryKey(reqTenant),
            isBlockingSyncErrorCode(res.code) &&
              !isBlockingSyncErrorCode(res.summary.syncErrorCode)
              ? { ...res.summary, syncErrorCode: res.code }
              : res.summary,
          );
          setOpenBlockingError(null);
        }
        if (
          res.syncState === "pending_sync" ||
          res.summary?.hasPendingSync === true
        ) {
          pendingMarkedSummaryRef.current = res.summary ?? summaryQuery.data;
          setLocalPendingSync(true);
        }
        showToast({
          message: t(m.assistantActionErrorToast, {
            reason: resolveAssistantWorkspaceErrorMessage(res.code, t),
          }),
          tone: "danger",
        });
        return;
      }
      if (res.summary) {
        bumpAssistantWorkspacesReadEpoch(queryClient, reqTenant);
        queryClient.setQueryData(
          assistantWorkspacesQueryKey(reqTenant),
          res.summary,
        );
        setOpenBlockingError(null);
      } else {
        setOpenBlockingError(null);
        await queryClient.invalidateQueries({
          queryKey: assistantWorkspacesQueryKey(reqTenant),
        });
      }
      const pending =
        res.syncState === "pending_sync" ||
        res.summary?.hasPendingSync === true ||
        res.summary?.daemonStatus === "offline";
      pendingMarkedSummaryRef.current = pending
        ? (res.summary ?? summaryQuery.data)
        : undefined;
      setLocalPendingSync(pending);
      showToast({
        message: t(
          pending
            ? m.assistantOverrideSavedPendingToast
            : m.assistantOverrideUpdatedToast,
          { name: displayName },
        ),
        tone: pending ? "neutral" : "success",
      });
    } catch {
      if (
        scopeRef.current.tenantId === reqTenant &&
        scopeRef.current.agentId === reqAgent &&
        requestGenRef.current === reqGen
      ) {
        showToast({
          message: t(m.assistantActionErrorToast, {
            reason: resolveAssistantWorkspaceErrorMessage(undefined, t),
          }),
          tone: "danger",
        });
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleResetLocation() {
    if (!api || !trimmedAgentId || busyAction) return;
    const reqTenant = tenantId;
    const reqAgent = trimmedAgentId;
    const reqGen = ++requestGenRef.current;
    setBusyAction("reset");
    try {
      const res = await api.clearAssistantOverride({ agentId: reqAgent });
      if (
        scopeRef.current.tenantId !== reqTenant ||
        scopeRef.current.agentId !== reqAgent ||
        requestGenRef.current !== reqGen
      ) {
        return;
      }
      if (!res.ok) {
        if (res.summary) {
          bumpAssistantWorkspacesReadEpoch(queryClient, reqTenant);
          queryClient.setQueryData(
            assistantWorkspacesQueryKey(reqTenant),
            isBlockingSyncErrorCode(res.code) &&
              !isBlockingSyncErrorCode(res.summary.syncErrorCode)
              ? { ...res.summary, syncErrorCode: res.code }
              : res.summary,
          );
          setOpenBlockingError(null);
        }
        if (
          res.syncState === "pending_sync" ||
          res.summary?.hasPendingSync === true
        ) {
          pendingMarkedSummaryRef.current = res.summary ?? summaryQuery.data;
          setLocalPendingSync(true);
        }
        showToast({
          message: t(m.assistantActionErrorToast, {
            reason: resolveAssistantWorkspaceErrorMessage(res.code, t),
          }),
          tone: "danger",
        });
        return;
      }
      if (res.summary) {
        bumpAssistantWorkspacesReadEpoch(queryClient, reqTenant);
        queryClient.setQueryData(
          assistantWorkspacesQueryKey(reqTenant),
          res.summary,
        );
        setOpenBlockingError(null);
      } else {
        setOpenBlockingError(null);
        await queryClient.invalidateQueries({
          queryKey: assistantWorkspacesQueryKey(reqTenant),
        });
      }
      const pending =
        res.syncState === "pending_sync" ||
        res.summary?.hasPendingSync === true ||
        res.summary?.daemonStatus === "offline";
      pendingMarkedSummaryRef.current = pending
        ? (res.summary ?? summaryQuery.data)
        : undefined;
      setLocalPendingSync(pending);
      showToast({
        message: t(
          pending
            ? m.assistantOverrideResetPendingToast
            : m.assistantOverrideResetToast,
          { name: displayName },
        ),
        tone: pending ? "neutral" : "success",
      });
    } catch {
      if (
        scopeRef.current.tenantId === reqTenant &&
        scopeRef.current.agentId === reqAgent &&
        requestGenRef.current === reqGen
      ) {
        showToast({
          message: t(m.assistantActionErrorToast, {
            reason: resolveAssistantWorkspaceErrorMessage(undefined, t),
          }),
          tone: "danger",
        });
      }
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="py-1.5" data-testid="assistant-dialog-file-location-row">
      <div className="flex items-center gap-3">
        <span className="w-28 shrink-0 whitespace-nowrap pl-2.5 text-sm text-muted-foreground">
          {t(m.assistantDialogSectionLabel)}
        </span>
        <button
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="assistant-dialog-file-location-toggle"
          onClick={() => setExpanded((prev) => !prev)}
          type="button"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={FolderOpenIcon}
              size={14}
            />
            <span
              className={cn(
                "truncate font-medium",
                isCustom ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {t(
                isCustom
                  ? m.assistantDialogCustomLocation
                  : m.assistantDialogDefaultLocation,
              )}
            </span>
            {isPendingSync ? (
              <span
                className="shrink-0 rounded-full bg-[var(--app-status-warning-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-status-warning-text)]"
                data-testid="assistant-dialog-pending-sync-badge"
              >
                {t(m.assistantPendingSyncBadge)}
              </span>
            ) : null}
          </span>
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
            size={14}
          />
        </button>
      </div>

      {expanded ? (
        <div
          className="mt-2 ml-0 space-y-2 rounded-lg border border-border/60 bg-muted/25 p-2.5 sm:ml-[calc(7rem+0.75rem)]"
          data-testid="assistant-dialog-file-location-panel"
        >
          {isLoadingInitialSummary ? (
            <Skeleton
              className="h-4 w-48"
              data-testid="assistant-dialog-file-location-loading"
            />
          ) : null}
          {displayPath ? (
            <p className="break-all font-mono text-[11px] text-foreground/90">
              {displayPath}
            </p>
          ) : null}
          {availability.openUnavailable || isInitialLoadError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-2.5 py-1.5 text-[11px] text-[var(--app-status-warning-text)]"
              data-testid="assistant-dialog-location-unavailable-hint"
              role="status"
            >
              <span className="leading-relaxed">
                {availability.openUnavailable
                  ? resolveAssistantWorkspaceErrorMessage(
                      availability.unavailableCode,
                      t,
                    )
                  : t(m.assistantFoldersLoadErrorBody)}
              </span>
              <Button
                disabled={busyAction !== null}
                onClick={() => void handleRetrySummary()}
                size="compact"
                type="button"
              >
                {t(m.sourceRetry)}
              </Button>
            </div>
          ) : null}
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {t(m.assistantDialogSectionNote)}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              disabled={busyAction !== null || openBlocked}
              loading={busyAction === "open"}
              onClick={() => void handleOpen()}
              size="compact"
              type="button"
            >
              {t(m.assistantOpenFolderAction)}
            </Button>
            <Button
              disabled={busyAction !== null}
              loading={busyAction === "pick"}
              onClick={() => void handleChangeLocation()}
              size="compact"
              type="button"
            >
              {t(m.assistantChangeLocationAction)}
            </Button>
            {isCustom ? (
              <Button
                data-voice-risk="confirm"
                disabled={busyAction !== null}
                loading={busyAction === "reset"}
                onClick={() => void handleResetLocation()}
                size="compact"
                type="button"
              >
                {t(m.assistantResetDefaultAction)}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
