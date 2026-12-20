import {
  Alert02Icon,
  ComputerIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useInterfaceMode as useResourceTabInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useT } from "@/i18n/use-translation";

import { ExpertPolicyDrawer } from "./expert-policy-drawer";
import { ExpertProcessTree } from "./expert-process-tree";
import { MinimalResourceView } from "./minimal-resource-view";
import {
  type ResourceActionRequest,
  type ResourceFeedback,
  type ResourcePolicy,
  type WebDesktopResourcesApi,
} from "./resource-manager-client";
import { formatActionFeedback } from "./resource-manager-format";
import { resourceManagerMessages as m } from "./resource-manager.messages";
import { useResourceSnapshot } from "./use-resource-manager";

export interface ResourceManagerTabProps {
  /** Optional injected desktop API for unit tests and Playwright stories. */
  readonly client?: WebDesktopResourcesApi;
  /** Optional override for Simple vs Expert view in tests/stories. */
  readonly initialView?: "simple" | "expert";
  readonly tenantId: string;
}

export function ResourceManagerTab({
  client,
  initialView,
  tenantId,
}: ResourceManagerTabProps) {
  const t = useT();
  const interfaceMode = useResourceTabInterfaceMode();
  const defaultIsSimple = initialView
    ? initialView === "simple"
    : (interfaceMode?.simple ?? true);
  const [expandedTechnical, setExpandedTechnical] = useState(!defaultIsSimple);
  const [paused, setPaused] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [feedback, setFeedback] = useState<ResourceFeedback | null>(null);
  const [trackedTenantId, setTrackedTenantId] = useState(tenantId);
  const [trackedDefaultSimple, setTrackedDefaultSimple] =
    useState(defaultIsSimple);

  if (trackedTenantId !== tenantId) {
    setTrackedTenantId(tenantId);
    setFeedback(null);
    setPolicyOpen(false);
    setPaused(false);
    if (!initialView) {
      setExpandedTechnical(!defaultIsSimple);
      setTrackedDefaultSimple(defaultIsSimple);
    }
  } else if (!initialView && trackedDefaultSimple !== defaultIsSimple) {
    setTrackedDefaultSimple(defaultIsSimple);
    setExpandedTechnical(!defaultIsSimple);
  }

  const {
    available,
    busyKey,
    error,
    exportSnapshot,
    loading,
    refresh,
    runAction,
    savePolicy,
    snapshot,
  } = useResourceSnapshot({ client, enabled: true, paused });

  if (!available) {
    return (
      <section
        className="flex flex-col items-center gap-3 rounded-xl border border-border/80 bg-app-surface px-6 py-10 text-center"
        data-testid="resource-manager-web-fallback"
      >
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Icon icon={ComputerIcon} size={20} />
        </div>
        <h2 className="text-base font-semibold text-foreground">
          {t(m.desktopOnlyTitle)}
        </h2>
        <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
          {t(m.desktopOnlyBody)}
        </p>
        <Link
          className="mt-1 inline-flex h-8 items-center rounded-lg border border-border bg-app-canvas px-3 text-xs font-medium text-foreground transition-colors hover:bg-app-hover"
          to={`/t/${encodeURIComponent(tenantId)}/settings/system`}
        >
          {t(m.desktopOnlyBackToHardware)}
        </Link>
      </section>
    );
  }

  if (loading && !snapshot) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-44 w-full rounded-xl" />
      </div>
    );
  }

  if (!snapshot) {
    if (error) {
      return (
        <section
          className="flex flex-col items-center gap-3 rounded-xl border border-[var(--app-status-danger-border)] bg-app-surface px-6 py-10 text-center"
          data-testid="resource-manager-error-state"
          role="alert"
        >
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]">
            <Icon icon={Alert02Icon} size={20} />
          </div>
          <h2 className="text-base font-semibold text-foreground">
            {t(m.loadFailedTitle)}
          </h2>
          <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
            {t(m.loadFailedBody)}
          </p>
          <Button
            data-testid="resource-manager-retry"
            onClick={() => void refresh()}
            size="compact"
            tone="primary"
          >
            <Icon icon={RefreshIcon} size={13} />
            {t(m.retry)}
          </Button>
        </section>
      );
    }
    return (
      <div className="rounded-xl border border-border/80 bg-app-surface p-6 text-center text-sm text-muted-foreground">
        {t(m.loading)}
      </div>
    );
  }

  async function handleRunAction(
    request: ResourceActionRequest,
    key?: string,
  ): Promise<void> {
    setFeedback(null);
    const result = await runAction(request, key);
    setFeedback(formatActionFeedback(request, result, t));
  }

  async function handleExport(): Promise<void> {
    setFeedback(null);
    const res = await exportSnapshot();
    if (res.ok) {
      setFeedback({
        tone: "success",
        text: t(m.expertExportSuccess, { filename: res.filename }),
      });
    } else if (res.code !== "CANCELLED") {
      setFeedback({
        tone: "danger",
        text: t(m.actionFailed),
      });
    }
  }

  async function handleSavePolicy(
    nextPolicy: ResourcePolicy,
  ): Promise<ResourcePolicy> {
    return savePolicy(nextPolicy);
  }

  const showExpert = initialView
    ? expandedTechnical
    : !defaultIsSimple || expandedTechnical;

  return (
    <div className="flex flex-col gap-3">
      {!snapshot.daemonReachable ? (
        <div
          className="flex items-center gap-2.5 rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-4 py-2.5 text-xs text-[var(--app-status-warning-text)]"
          role="status"
        >
          <Icon icon={Alert02Icon} size={15} />
          <span>{t(m.daemonOfflineNotice)}</span>
        </div>
      ) : null}

      {showExpert ? (
        <ExpertProcessTree
          busyKey={busyKey}
          feedback={feedback}
          key={tenantId}
          onExportSnapshot={handleExport}
          onOpenPolicy={() => setPolicyOpen(true)}
          onRefresh={async () => {
            await refresh();
          }}
          onReturnSimple={
            defaultIsSimple ? () => setExpandedTechnical(false) : undefined
          }
          onRunAction={handleRunAction}
          onTogglePaused={() => setPaused((prev) => !prev)}
          paused={paused}
          snapshot={snapshot}
        />
      ) : (
        <MinimalResourceView
          busyKey={busyKey}
          feedback={feedback}
          key={tenantId}
          onExpandTechnical={() => setExpandedTechnical(true)}
          onRunAction={handleRunAction}
          snapshot={snapshot}
          tenantId={tenantId}
        />
      )}

      <ExpertPolicyDrawer
        busy={busyKey === "policy"}
        onClose={() => setPolicyOpen(false)}
        onSave={handleSavePolicy}
        open={policyOpen}
        policy={snapshot.policy}
      />
    </div>
  );
}

export default ResourceManagerTab;
