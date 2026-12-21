import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  FolderOpenIcon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  assistantWorkspacesQueryKey,
  formatFriendlyHomePath,
  getDesktopAssistantWorkspacesApi,
  type WebDesktopAssistantWorkspacesApi,
} from "./storage-manager-client";
import { storageManagerMessages as m } from "./storage-manager.messages";

export interface AssistantFileLocationRowProps {
  readonly agentId: string;
  readonly desktopClient?: WebDesktopAssistantWorkspacesApi | null;
  readonly displayName: string;
  readonly tenantId: string;
}

/**
 * Lightweight collapsible "File location" row mounted inside
 * `EditAgentRuntimeDialog`. Automatically hidden in pure Web mode where
 * Desktop folder management IPC is absent.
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

  const api =
    desktopClient === undefined
      ? getDesktopAssistantWorkspacesApi()
      : (desktopClient ?? undefined);

  const [expanded, setExpanded] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const summaryQuery = useQuery({
    enabled: Boolean(api),
    queryFn: () => api!.getSummary(),
    queryKey: assistantWorkspacesQueryKey(tenantId),
    staleTime: 30_000,
  });

  if (!api) return null;

  const summary = summaryQuery.data;
  const item = summary?.assistants.find((entry) => entry.agentId === agentId);
  const isCustom = item?.isCustomOverride === true;
  const rawPath =
    item?.effectivePath ??
    (summary?.effectiveDefaultRoot
      ? `${summary.effectiveDefaultRoot.replace(/[\\/]+$/u, "")}/${displayName.trim() || agentId}`
      : `~/LingerX/Assistants/${displayName.trim() || agentId}`);
  const displayPath = isExpert ? rawPath : formatFriendlyHomePath(rawPath);

  async function handleOpen() {
    if (!api || busyAction) return;
    setBusyAction("open");
    try {
      const res = await api.openFolder({
        target: "assistant_current",
        agentId,
        displayName,
      });
      if (!res.ok) {
        showToast({
          message: t(m.localEntryOpenFailed, {
            reason: res.message ?? res.code ?? "unknown",
          }),
          tone: "danger",
        });
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleChangeLocation() {
    if (!api || busyAction) return;
    setBusyAction("pick");
    try {
      const res = await api.pickAndSetAssistantOverride({
        agentId,
        displayName,
      });
      if (res.canceled || res.code === "CANCELLED") return;
      if (!res.ok) {
        showToast({
          message: t(m.assistantActionErrorToast, {
            reason: res.message ?? res.code ?? "unknown",
          }),
          tone: "danger",
        });
        return;
      }
      if (res.summary) {
        queryClient.setQueryData(
          assistantWorkspacesQueryKey(tenantId),
          res.summary,
        );
      } else {
        await queryClient.invalidateQueries({
          queryKey: assistantWorkspacesQueryKey(tenantId),
        });
      }
      showToast({
        message: t(m.assistantOverrideUpdatedToast, { name: displayName }),
        tone: "success",
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleResetLocation() {
    if (!api || busyAction) return;
    setBusyAction("reset");
    try {
      const res = await api.clearAssistantOverride({ agentId });
      if (!res.ok) {
        showToast({
          message: t(m.assistantActionErrorToast, {
            reason: res.message ?? res.code ?? "unknown",
          }),
          tone: "danger",
        });
        return;
      }
      if (res.summary) {
        queryClient.setQueryData(
          assistantWorkspacesQueryKey(tenantId),
          res.summary,
        );
      } else {
        await queryClient.invalidateQueries({
          queryKey: assistantWorkspacesQueryKey(tenantId),
        });
      }
      showToast({
        message: t(m.assistantOverrideResetToast, { name: displayName }),
        tone: "success",
      });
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
          <p className="break-all font-mono text-[11px] text-foreground/90">
            {displayPath}
          </p>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {t(m.assistantDialogSectionNote)}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              disabled={busyAction !== null}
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
