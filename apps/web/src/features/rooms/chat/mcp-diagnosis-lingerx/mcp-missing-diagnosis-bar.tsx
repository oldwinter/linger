import {
  ArrowDown01Icon,
  Cancel01Icon,
  RefreshIcon,
  Settings01Icon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { mcpDiagnosisMessages as m } from "./mcp-diagnosis.messages";
import {
  resolveSafeMcpSettingsRoute,
  selectActiveRoomMcpDiagnosis,
  type ActiveRoomMcpDiagnosis,
  type McpFailureReason,
} from "./mcp-diagnosis-state";

const reasonMessages: Record<McpFailureReason, Message<string>> = {
  credentials_missing: m.reasonCredentialsMissing,
  policy_blocked: m.reasonPolicyBlocked,
  start_failed: m.reasonStartFailed,
  timeout: m.reasonTimeout,
  tools_changed: m.reasonToolsChanged,
};

function formatReasonLabel(t: Translate, reason: McpFailureReason): string {
  return t(reasonMessages[reason] ?? m.reasonStartFailed);
}

export interface McpMissingDiagnosisHostProps {
  readonly agentComputerByActorId?: ReadonlyMap<
    string,
    { readonly computer: { readonly computerId: string } }
  >;
  readonly redeliverRoomRun?: (runId: string) => Promise<unknown> | void;
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly tenantId: string;
}

/**
 * Lazy-loadable room host that projects active MCP diagnosis state off the
 * static Room Chat bundle and renders 0px when all bound servers are healthy.
 */
export function McpMissingDiagnosisHost({
  agentComputerByActorId,
  redeliverRoomRun,
  runStatuses,
  runtimePresentationEventsByRunStatusId,
  tenantId,
}: McpMissingDiagnosisHostProps) {
  const diagnosis = useMemo(
    () =>
      selectActiveRoomMcpDiagnosis({
        runStatuses,
        runtimePresentationEventsByRunStatusId,
      }),
    [runStatuses, runtimePresentationEventsByRunStatusId],
  );
  if (!diagnosis) return null;
  const settingsActorId =
    diagnosis.settingsAgentActorId ?? diagnosis.agentActorId;
  const computerId = settingsActorId
    ? agentComputerByActorId?.get(settingsActorId)?.computer.computerId
    : undefined;
  return (
    <McpMissingDiagnosisBar
      computerId={computerId}
      diagnosis={diagnosis}
      onRetry={
        diagnosis.retryable && diagnosis.retryRunId && redeliverRoomRun
          ? async () => {
              await redeliverRoomRun(diagnosis.retryRunId!);
            }
          : undefined
      }
      tenantId={tenantId}
    />
  );
}

export interface McpMissingDiagnosisBarProps {
  readonly computerId?: string;
  readonly diagnosis: ActiveRoomMcpDiagnosis | null;
  readonly onRetry?: () => Promise<void> | void;
  readonly tenantId: string;
}

/**
 * Restrained human-friendly in-chat diagnosis bar shown ONLY when one or more
 * bound MCP servers fail to start, time out, lack credentials, or are blocked
 * by policy. Renders 0 pixels and 0 DOM nodes when all servers are healthy.
 */
export function McpMissingDiagnosisBar({
  computerId,
  diagnosis,
  onRetry,
  tenantId,
}: McpMissingDiagnosisBarProps) {
  const t = useT();
  const [dismissedSignature, setDismissedSignature] = useState<
    string | undefined
  >();
  const [expanded, setExpanded] = useState(false);
  const [retrying, setRetrying] = useState(false);

  if (!diagnosis || diagnosis.servers.length === 0) {
    return null;
  }
  if (dismissedSignature === diagnosis.signature) {
    return null;
  }

  const itemSeparator = t(m.itemSeparator);
  const inlineDetails = diagnosis.servers
    .map((server) =>
      t(m.itemFormat, {
        name: server.display_name,
        reason: formatReasonLabel(t, server.reason),
      }),
    )
    .join(itemSeparator);

  const summaryText = t(m.summary, {
    count: diagnosis.servers.length,
    details: inlineDetails,
  });

  const hasExpandedDetails = diagnosis.servers.some((server) =>
    Boolean(server.detail?.trim()),
  );
  const hasDangerReason = diagnosis.servers.some(
    (server) =>
      server.reason === "start_failed" ||
      server.reason === "policy_blocked" ||
      server.reason === "tools_changed",
  );
  const settingsTo = resolveSafeMcpSettingsRoute(
    tenantId,
    diagnosis.settingsRoute,
    computerId,
  );
  const showRetry = Boolean(diagnosis.retryable && onRetry);

  async function handleRetry() {
    if (!onRetry || retrying) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  }

  return (
    <div
      aria-label={t(m.regionLabel)}
      className="room-notice-enter shrink-0 px-3 pb-1.5 sm:px-4"
      data-testid="mcp-missing-diagnosis-bar"
      role="status"
    >
      <div className="room-readable mx-auto w-full rounded-xl border border-app-border bg-app-surface-soft px-3 py-2 text-xs text-app-ink shadow-2xs">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-x-2.5">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <span
              aria-hidden="true"
              className={cn(
                "mt-[7px] size-1.5 shrink-0 rounded-full",
                hasDangerReason ? "bg-app-danger" : "bg-app-warning",
              )}
            />
            <p className="min-w-0 flex-1 leading-5 [overflow-wrap:anywhere]">
              {summaryText}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
            {hasExpandedDetails ? (
              <Button
                aria-expanded={expanded}
                className="h-7 gap-1 px-2 text-xs text-app-muted hover:text-app-ink"
                data-voice-close={expanded ? "" : undefined}
                onClick={() => setExpanded((value) => !value)}
                size="compact"
                tone="ghost"
                type="button"
              >
                <span>{t(expanded ? m.hideDetails : m.showDetails)}</span>
                <Icon
                  className={cn(
                    "transition-transform duration-150 motion-reduce:transition-none",
                    expanded && "rotate-180",
                  )}
                  icon={ArrowDown01Icon}
                  size={12}
                />
              </Button>
            ) : null}

            {showRetry ? (
              <Button
                className="h-7 gap-1 px-2.5 text-xs"
                data-testid="mcp-diagnosis-retry"
                disabled={retrying}
                onClick={() => void handleRetry()}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon
                  className={cn(retrying && "motion-safe:animate-spin")}
                  icon={RefreshIcon}
                  size={13}
                />
                <span>{t(retrying ? m.retrying : m.retry)}</span>
              </Button>
            ) : null}

            <Link
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-app-border bg-app-surface px-2.5 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
              data-testid="mcp-diagnosis-settings-link"
              to={settingsTo}
            >
              <Icon icon={Settings01Icon} size={13} />
              <span>{t(m.checkSettings)}</span>
            </Link>

            <Button
              aria-label={t(m.dismiss)}
              className="size-7 shrink-0 text-app-subtle hover:text-app-ink"
              data-testid="mcp-diagnosis-dismiss"
              data-voice-close=""
              onClick={() => setDismissedSignature(diagnosis.signature)}
              size="compactIcon"
              title={t(m.dismiss)}
              tone="ghost"
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </Button>
          </div>
        </div>

        {expanded && hasExpandedDetails ? (
          <ul
            className="mt-2 space-y-1 border-t border-app-border pt-2 text-[11.5px] leading-4 text-app-muted"
            data-testid="mcp-diagnosis-details"
          >
            {diagnosis.servers.map((server) => (
              <li
                className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 [overflow-wrap:anywhere]"
                key={server.server_id}
              >
                <span className="font-medium text-app-ink">
                  {server.display_name}
                </span>
                <span>{formatReasonLabel(t, server.reason)}</span>
                {server.detail ? (
                  <span className="min-w-0 text-app-subtle">
                    · {server.detail}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
