import {
  Folder01Icon,
  FolderOpenIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { interfaceLayoutMessages as m } from "./interface-layout.messages";

interface AssistantWorkspaceItemLite {
  readonly agentId: string;
  readonly effectivePath: string;
  readonly isCustomOverride?: boolean;
  readonly allocationUnavailable?: boolean;
}

interface AssistantWorkspacesSummaryLite {
  readonly effectiveDefaultRoot?: string;
  readonly assistants: readonly AssistantWorkspaceItemLite[];
}

interface AssistantWorkspacesBridgeLite {
  getSummary(request?: {
    readonly forceRefresh?: boolean;
  }): Promise<AssistantWorkspacesSummaryLite>;
  pickAndSetAssistantOverride(request: {
    readonly agentId: string;
    readonly displayName?: string;
  }): Promise<{
    readonly ok: boolean;
    readonly canceled?: boolean;
    readonly message?: string;
    readonly summary?: AssistantWorkspacesSummaryLite;
  }>;
  clearAssistantOverride?(request: { readonly agentId: string }): Promise<{
    readonly ok: boolean;
    readonly message?: string;
    readonly summary?: AssistantWorkspacesSummaryLite;
  }>;
  openFolder(request: {
    readonly target: "assistant_current";
    readonly agentId?: string;
    readonly displayName?: string;
  }): Promise<{
    readonly ok: boolean;
    readonly message?: string;
  }>;
}

export const CHOOSE_WORKING_FOLDER_EVENT = "linger:choose-working-folder";

let chooseWorkingFolderInFlight = false;

export function hasDesktopWorkingFolderBridge(): boolean {
  return Boolean(getWorkspacesBridge());
}

function getWorkspacesBridge(): AssistantWorkspacesBridgeLite | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as {
      readonly lingerDesktop?: {
        readonly assistantWorkspaces?: AssistantWorkspacesBridgeLite;
      };
    }
  ).lingerDesktop?.assistantWorkspaces;
  if (
    candidate &&
    typeof candidate.getSummary === "function" &&
    typeof candidate.openFolder === "function" &&
    typeof candidate.pickAndSetAssistantOverride === "function"
  ) {
    return candidate;
  }
  return undefined;
}

function formatFriendlyPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/gu, "/").trim();
  const homeMatch = normalized.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/u);
  if (homeMatch) {
    return `~${homeMatch[1] ?? ""}`;
  }
  const winMatch = normalized.match(/^[A-Za-z]:\/Users\/[^/]+(\/.*)?$/u);
  if (winMatch) {
    return `~${winMatch[1] ?? ""}`;
  }
  return normalized;
}

function sanitizeFolderSegment(value: string): string {
  return value.replace(/[\\/]+/gu, "-").trim();
}

function compactFolderLabel(friendlyPath: string): string {
  const trimmed = friendlyPath.replace(/\/+$/u, "");
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length <= 2) return trimmed;
  return `${parts[0]}/…/${parts[parts.length - 1]}`;
}

function useAssistantWorkingFolder({
  agentId,
  displayName,
  tenantId,
}: {
  readonly agentId: string | undefined;
  readonly displayName: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const trimmedAgentId = agentId?.trim() ?? "";
  const api = getWorkspacesBridge();
  const [busy, setBusy] = useState(false);

  const queryKey = ["desktop", "assistant-workspaces", tenantId] as const;
  const summaryQuery = useQuery({
    enabled: Boolean(api && trimmedAgentId),
    queryFn: () => api!.getSummary(),
    queryKey,
    staleTime: 30_000,
  });

  const summaryData = summaryQuery.isSuccess ? summaryQuery.data : undefined;
  const item = summaryData?.assistants.find(
    (entry) => entry.agentId === trimmedAgentId,
  );
  const fallbackSegment =
    sanitizeFolderSegment(displayName) || sanitizeFolderSegment(trimmedAgentId);
  const rawPath = !summaryData
    ? ""
    : item?.allocationUnavailable
      ? ""
      : (item?.effectivePath ??
        (summaryData.effectiveDefaultRoot && fallbackSegment
          ? `${summaryData.effectiveDefaultRoot.replace(/[\\/]+$/u, "")}/${fallbackSegment}`
          : ""));
  const friendlyPath = rawPath ? formatFriendlyPath(rawPath) : "";
  const isCustom = item?.isCustomOverride === true;

  async function openFolder() {
    if (!api || !trimmedAgentId || busy) return;
    setBusy(true);
    try {
      const res = await api.openFolder({
        target: "assistant_current",
        agentId: trimmedAgentId,
        displayName,
      });
      if (!res.ok) {
        showToast({
          message: res.message || t(m.workingFolderOpenFailed),
          tone: "danger",
        });
      }
    } catch {
      showToast({
        message: t(m.workingFolderOpenFailed),
        tone: "danger",
      });
    } finally {
      setBusy(false);
    }
  }

  async function changeFolder() {
    if (!api || !trimmedAgentId || busy || chooseWorkingFolderInFlight) return;
    chooseWorkingFolderInFlight = true;
    setBusy(true);
    try {
      const res = await api.pickAndSetAssistantOverride({
        agentId: trimmedAgentId,
        displayName,
      });
      if (res.canceled) return;
      if (!res.ok) {
        showToast({
          message: res.message || t(m.workingFolderChangeFailed),
          tone: "danger",
        });
        return;
      }
      if (res.summary) {
        queryClient.setQueryData(queryKey, res.summary);
      } else {
        void queryClient.invalidateQueries({ queryKey });
      }
      showToast({ message: t(m.workingFolderUpdated) });
    } catch {
      showToast({
        message: t(m.workingFolderChangeFailed),
        tone: "danger",
      });
    } finally {
      chooseWorkingFolderInFlight = false;
      setBusy(false);
    }
  }

  async function resetFolder() {
    if (!api?.clearAssistantOverride || !trimmedAgentId || busy) return;
    setBusy(true);
    try {
      const res = await api.clearAssistantOverride({ agentId: trimmedAgentId });
      if (!res.ok) {
        showToast({
          message: res.message || t(m.workingFolderChangeFailed),
          tone: "danger",
        });
        return;
      }
      if (res.summary) {
        queryClient.setQueryData(queryKey, res.summary);
      } else {
        void queryClient.invalidateQueries({ queryKey });
      }
      showToast({ message: t(m.workingFolderUpdated) });
    } catch {
      showToast({
        message: t(m.workingFolderChangeFailed),
        tone: "danger",
      });
    } finally {
      setBusy(false);
    }
  }

  return {
    available: Boolean(api && trimmedAgentId),
    busy,
    changeFolder,
    friendlyPath,
    isCustom,
    openFolder,
    resetFolder,
  };
}

/**
 * Returns Everyday working folder menu items for the Room header identity
 * dropdown and keeps the `CHOOSE_WORKING_FOLDER_EVENT` listener active without
 * occupying top-bar width with a standalone header pill.
 */
export function useEverydayWorkingFolderMenuAction({
  agentManagementId,
  displayName,
  enabled,
  tenantId,
}: {
  readonly agentManagementId: string | undefined;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly tenantId: string;
}): {
  readonly available: boolean;
  readonly friendlyPath: string;
  readonly items: ActionMenuItem[];
} {
  const t = useT();
  const folder = useAssistantWorkingFolder({
    agentId: enabled ? agentManagementId : undefined,
    displayName,
    tenantId,
  });
  const changeFolderRef = useRef(folder.changeFolder);
  useEffect(() => {
    changeFolderRef.current = folder.changeFolder;
  }, [folder.changeFolder]);

  useEffect(() => {
    if (!enabled || !folder.available || typeof window === "undefined") return;
    const onChoose = (event: Event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      void changeFolderRef.current();
    };
    window.addEventListener(CHOOSE_WORKING_FOLDER_EVENT, onChoose);
    return () => {
      window.removeEventListener(CHOOSE_WORKING_FOLDER_EVENT, onChoose);
    };
  }, [enabled, folder.available]);

  if (!enabled || !folder.available || !folder.friendlyPath) {
    return { available: false, friendlyPath: "", items: [] };
  }

  const items: ActionMenuItem[] = [
    {
      disabled: folder.busy,
      icon: <Icon icon={FolderOpenIcon} size={14} />,
      id: "working-folder-open",
      label: t(m.workingFolderOpen),
      onSelect: () => {
        void folder.openFolder();
      },
    },
    {
      disabled: folder.busy,
      icon: <Icon icon={Folder01Icon} size={14} />,
      id: "working-folder-change",
      label: t(m.workingFolderChange),
      onSelect: () => {
        void folder.changeFolder();
      },
    },
    ...(folder.isCustom
      ? [
          {
            disabled: folder.busy,
            icon: <Icon icon={RefreshIcon} size={14} />,
            id: "working-folder-reset",
            label: t(m.workingFolderReset),
            onSelect: () => {
              void folder.resetFolder();
            },
            separatorBefore: true,
          },
        ]
      : []),
  ];

  return {
    available: true,
    friendlyPath: compactFolderLabel(folder.friendlyPath),
    items,
  };
}

/**
 * First-level working folder pill for Everyday 1:1 assistant chat headers.
 * Hidden below `sm` (640px) so 390px mobile headers always keep the assistant
 * name readable; mobile users access the same working folder control in the
 * first row of the right Assistant Info panel.
 */
export function EverydayWorkingFolderHeaderPill({
  agentManagementId,
  className,
  displayName,
  tenantId,
}: {
  readonly agentManagementId: string | undefined;
  readonly className?: string;
  readonly displayName: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const folder = useAssistantWorkingFolder({
    agentId: agentManagementId,
    displayName,
    tenantId,
  });
  const changeFolderRef = useRef(folder.changeFolder);
  useEffect(() => {
    changeFolderRef.current = folder.changeFolder;
  }, [folder.changeFolder]);

  useEffect(() => {
    if (!folder.available || typeof window === "undefined") return;
    const onChoose = (event: Event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      void changeFolderRef.current();
    };
    window.addEventListener(CHOOSE_WORKING_FOLDER_EVENT, onChoose);
    return () => {
      window.removeEventListener(CHOOSE_WORKING_FOLDER_EVENT, onChoose);
    };
  }, [folder.available]);

  if (!folder.available || !folder.friendlyPath) return null;

  const items: ActionMenuItem[] = [
    {
      disabled: folder.busy,
      icon: <Icon icon={FolderOpenIcon} size={14} />,
      id: "working-folder-open",
      label: t(m.workingFolderOpen),
      onSelect: () => {
        void folder.openFolder();
      },
    },
    {
      disabled: folder.busy,
      icon: <Icon icon={Folder01Icon} size={14} />,
      id: "working-folder-change",
      label: t(m.workingFolderChange),
      onSelect: () => {
        void folder.changeFolder();
      },
    },
    ...(folder.isCustom
      ? [
          {
            disabled: folder.busy,
            icon: <Icon icon={RefreshIcon} size={14} />,
            id: "working-folder-reset",
            label: t(m.workingFolderReset),
            onSelect: () => {
              void folder.resetFolder();
            },
            separatorBefore: true,
          },
        ]
      : []),
  ];

  return (
    <div
      className={cn(
        "hidden min-w-0 shrink items-center sm:inline-flex",
        className,
      )}
      data-desktop-no-drag=""
      data-testid="everyday-working-folder-pill"
    >
      <ActionMenu
        buttonClassName="inline-flex h-7 max-w-[196px] min-w-0 items-center gap-1.5 rounded-full border border-border/80 bg-app-surface-soft/75 px-2.5 text-xs text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        items={items}
        label={`${t(m.workingFolderLabel)}: ${folder.friendlyPath}`}
        menuClassName="app-popover-card fixed z-[100] w-60 p-1"
        placement="bottom-start"
        trigger={
          <>
            <Icon className="shrink-0" icon={Folder01Icon} size={13} />
            <span className="min-w-0 truncate" title={folder.friendlyPath}>
              {compactFolderLabel(folder.friendlyPath)}
            </span>
          </>
        }
        triggerTestId="everyday-working-folder-trigger"
      />
    </div>
  );
}

/**
 * First-row Working Folder card mounted inside the Assistant Info panel in
 * Everyday Mode so both desktop and mobile users can reveal or change the
 * assistant's local folder in one click with zero developer jargon.
 */
export function EverydayWorkingFolderInfoCard({
  agentManagementId,
  displayName,
  tenantId,
}: {
  readonly agentManagementId: string | undefined;
  readonly displayName: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const folder = useAssistantWorkingFolder({
    agentId: agentManagementId,
    displayName,
    tenantId,
  });
  const changeFolderRef = useRef(folder.changeFolder);
  useEffect(() => {
    changeFolderRef.current = folder.changeFolder;
  }, [folder.changeFolder]);

  useEffect(() => {
    if (!folder.available || typeof window === "undefined") return;
    const onChoose = (event: Event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      void changeFolderRef.current();
    };
    window.addEventListener(CHOOSE_WORKING_FOLDER_EVENT, onChoose);
    return () => {
      window.removeEventListener(CHOOSE_WORKING_FOLDER_EVENT, onChoose);
    };
  }, [folder.available]);

  if (!folder.available || !folder.friendlyPath) return null;

  return (
    <section
      aria-label={t(m.workingFolderLabel)}
      className="mx-3 mt-3 rounded-xl border border-border/80 bg-app-surface p-3.5"
      data-testid="everyday-working-folder-card"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-app-muted">
          <Icon icon={Folder01Icon} size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-foreground">
            {t(m.workingFolderLabel)}
          </p>
          <p
            className="mt-0.5 truncate text-xs text-app-muted"
            title={folder.friendlyPath}
          >
            {folder.friendlyPath}
          </p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <Button
          disabled={folder.busy}
          onClick={() => {
            void folder.openFolder();
          }}
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={FolderOpenIcon} size={13} />
          <span>{t(m.workingFolderOpen)}</span>
        </Button>
        <Button
          disabled={folder.busy}
          onClick={() => {
            void folder.changeFolder();
          }}
          size="compact"
          tone="ghost"
          type="button"
        >
          {t(m.workingFolderChange)}
        </Button>
        {folder.isCustom ? (
          <Button
            disabled={folder.busy}
            onClick={() => {
              void folder.resetFolder();
            }}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(m.workingFolderReset)}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
