import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldKeyIcon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { resolveCliActionPresentation } from "@/features/rooms/cards/cli-action-confirmation";
import { CliActionDecisionView } from "@/features/rooms/cards/decision-cli-action-view";
import {
  SettingsCard,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { mcpToolsBaselineMessages as bm } from "./mcp-tools-baseline.messages";
import {
  baselineNoticeKey,
  formatChangeLabels,
  formatLocalizedDiffSummary,
  formatRiskTags,
  normalizeDiff,
  reviewableServers,
  toCliActionView,
  type McpToolBaselineDiffEntry,
  type McpToolBaselinePendingView,
  type PendingConfirmationDialogState,
  type ServerNotice,
} from "./mcp-tools-baseline-helpers";

function DiffToolGroup({
  entries,
  heading,
  kind,
}: {
  readonly entries: readonly McpToolBaselineDiffEntry[];
  readonly heading: string;
  readonly kind: "added" | "modified" | "removed";
}) {
  const t = useT();
  if (entries.length === 0) return null;
  const fallbackDescription = t(bm.noDescription);
  return (
    <div className="space-y-1.5">
      <p className="text-[11px] font-medium text-muted-foreground">{heading}</p>
      <ul className="space-y-1.5">
        {entries.map((entry) => {
          const riskTags = formatRiskTags(t, entry);
          const changeLabels = formatChangeLabels(t, entry);
          const beforeText =
            typeof entry.before_summary === "string"
              ? entry.before_summary.trim()
              : "";
          const afterText =
            typeof entry.after_summary === "string"
              ? entry.after_summary.trim()
              : "";
          return (
            <li
              className="rounded-lg border border-border/80 bg-background px-2.5 py-2 text-xs"
              data-testid={`mcp-baseline-tool-${kind}-${entry.name}`}
              key={`${kind}:${entry.name}`}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-[11.5px] font-medium text-foreground [overflow-wrap:anywhere]">
                  {entry.name}
                </span>
                {riskTags.map((tag) => (
                  <span
                    className={cn(
                      "inline-flex items-center rounded-full border px-2 py-0.5 text-[10.5px] font-medium",
                      tag.high
                        ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                        : "border-border bg-muted/60 text-muted-foreground",
                    )}
                    key={tag.label}
                  >
                    {tag.label}
                  </span>
                ))}
                {changeLabels.map((label) => (
                  <span
                    className="inline-flex items-center rounded-full border border-border bg-muted/45 px-2 py-0.5 text-[10.5px] text-muted-foreground"
                    key={label}
                  >
                    {label}
                  </span>
                ))}
              </div>
              {kind === "modified" ? (
                <>
                  <p className="mt-1 text-[11.5px] leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                    {t(bm.previousSummaryLabel, {
                      text: beforeText || fallbackDescription,
                    })}
                  </p>
                  <p className="mt-0.5 text-[11.5px] leading-4 text-foreground/90 [overflow-wrap:anywhere]">
                    {t(bm.updatedSummaryLabel, {
                      text: afterText || fallbackDescription,
                    })}
                  </p>
                </>
              ) : (
                <p className="mt-0.5 text-[11.5px] leading-4 text-foreground/90 [overflow-wrap:anywhere]">
                  {(kind === "removed" ? beforeText : afterText) ||
                    fallbackDescription}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function McpToolsBaselineStatusNotices({
  computerName,
  displayedHasError,
  failClosed,
  isFetching,
  loadErrorIsOffline,
  loadErrorIsStorage,
  onRetryLoad,
  otherAttentionCount,
  selectedHealthy,
  selectedLoading,
  selectedOffline,
  selectedUnsupported,
}: {
  readonly computerName: string;
  readonly displayedHasError: boolean;
  readonly failClosed: boolean;
  readonly isFetching: boolean;
  readonly loadErrorIsOffline: boolean;
  readonly loadErrorIsStorage: boolean;
  readonly onRetryLoad: () => void;
  readonly otherAttentionCount: number;
  readonly selectedHealthy: boolean;
  readonly selectedLoading: boolean;
  readonly selectedOffline: boolean;
  readonly selectedUnsupported: boolean;
}) {
  const t = useT();
  return (
    <>
      {otherAttentionCount > 0 ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="mcp-baseline-other-computers-hint"
        >
          {t(bm.otherComputersPendingHint, { count: otherAttentionCount })}
        </p>
      ) : null}

      {displayedHasError ? (
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs leading-5",
            loadErrorIsOffline
              ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
              : "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
          )}
          data-testid="mcp-tools-baseline-load-error"
          role="alert"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon
              className="mt-0.5 shrink-0"
              icon={ShieldAlertIcon}
              size={15}
            />
            <span>
              {loadErrorIsStorage
                ? t(bm.storageErrorNotice, { computer: computerName })
                : loadErrorIsOffline
                  ? t(bm.computerOfflineNotice, { computer: computerName })
                  : t(bm.loadErrorNotice, { computer: computerName })}
            </span>
          </div>
          <Button
            data-testid="mcp-baseline-retry-load"
            disabled={isFetching}
            onClick={onRetryLoad}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(bm.retryLoadAction)}</span>
          </Button>
        </div>
      ) : null}

      {failClosed ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-4 py-3 text-xs leading-5 text-(--app-status-danger-text)"
          data-testid="mcp-tools-baseline-fail-closed"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={ShieldAlertIcon} size={15} />
          <div className="min-w-0 space-y-0.5">
            <p className="font-medium">{t(bm.failClosedTitle)}</p>
            <p>{t(bm.failClosedDescription)}</p>
          </div>
        </div>
      ) : null}

      {!displayedHasError && selectedLoading ? (
        <p
          className="rounded-xl border border-border bg-muted/35 px-4 py-3 text-xs text-muted-foreground"
          data-testid="mcp-baseline-selected-loading"
          role="status"
        >
          {t(bm.selectedComputerLoading, { computer: computerName })}
        </p>
      ) : null}

      {!displayedHasError && selectedOffline ? (
        <p
          className="rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-3 text-xs text-(--app-status-warning-text)"
          data-testid="mcp-baseline-selected-offline"
          role="status"
        >
          {t(bm.sectionDescriptionOffline, { computer: computerName })}
        </p>
      ) : null}

      {!displayedHasError && selectedUnsupported ? (
        <p
          className="rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-3 text-xs text-(--app-status-warning-text)"
          data-testid="mcp-baseline-selected-unsupported"
          role="status"
        >
          {t(bm.selectedComputerUnsupported, { computer: computerName })}
        </p>
      ) : null}

      {selectedHealthy && otherAttentionCount > 0 ? (
        <p
          className="rounded-xl border border-border bg-muted/35 px-4 py-3 text-xs text-muted-foreground"
          data-testid="mcp-baseline-selected-healthy"
        >
          {t(bm.selectedComputerHealthy, { computer: computerName })}
        </p>
      ) : null}
    </>
  );
}

export function McpToolsBaselinePendingCard({
  confirmPending,
  displayedComputerId,
  failClosed,
  isFetching,
  noticeByKey,
  onApprove,
  onReject,
  onRetryRow,
  pending,
  preparingApprovalTarget,
  rejectingTarget,
}: {
  readonly confirmPending: boolean;
  readonly displayedComputerId: string;
  readonly failClosed: boolean;
  readonly isFetching: boolean;
  readonly noticeByKey: Readonly<Record<string, ServerNotice>>;
  readonly onApprove: (item: McpToolBaselinePendingView) => void;
  readonly onReject: (item: McpToolBaselinePendingView) => void;
  readonly onRetryRow: (target: {
    readonly pendingDigest: string;
    readonly serverKey: string;
  }) => void;
  readonly pending: readonly McpToolBaselinePendingView[];
  readonly preparingApprovalTarget?: {
    readonly computerId: string;
    readonly serverKey: string;
  };
  readonly rejectingTarget?: {
    readonly computerId: string;
    readonly serverKey: string;
  };
}) {
  const t = useT();
  const servers = reviewableServers(pending);
  if (servers.length === 0) return null;

  return (
    <SettingsCard>
      {servers.map((item) => {
        const storedNotice =
          noticeByKey[baselineNoticeKey(displayedComputerId, item.server_key)];
        const notice =
          storedNotice && storedNotice.pendingDigest === item.pending_digest
            ? storedNotice
            : undefined;
        const preparingApproval =
          preparingApprovalTarget?.computerId === displayedComputerId &&
          preparingApprovalTarget?.serverKey === item.server_key;
        const rejecting =
          rejectingTarget?.computerId === displayedComputerId &&
          rejectingTarget?.serverKey === item.server_key;
        const busy = preparingApproval || rejecting || confirmPending;
        const diff = normalizeDiff(item.diff);
        const isInitial = diff.initial_unverified;

        return (
          <div
            className="space-y-3 px-4 py-3.5"
            data-testid={`mcp-baseline-pending-${item.server_id}`}
            key={item.server_key}
          >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex min-w-0 items-start gap-2.5">
                <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--app-status-warning-surface) text-(--app-status-warning-text)">
                  <Icon
                    icon={
                      diff.exempt_claim_count > 0 ? Alert02Icon : ShieldKeyIcon
                    }
                    size={15}
                  />
                </span>
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-sm text-foreground [overflow-wrap:anywhere]">
                      {typeof item.display_name === "string"
                        ? item.display_name
                        : item.server_id}
                    </span>
                    <SettingsStatusBadge
                      tone={item.rejected ? "danger" : "warning"}
                    >
                      {t(
                        item.rejected ? bm.statusKeptBlocked : bm.statusBlocked,
                      )}
                    </SettingsStatusBadge>
                  </div>
                  <p
                    className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                    data-testid={`mcp-baseline-summary-${item.server_id}`}
                  >
                    {formatLocalizedDiffSummary(t, diff)}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                <Button
                  data-testid={`mcp-baseline-reject-${item.server_id}`}
                  data-voice-risk="confirm"
                  disabled={busy || failClosed}
                  onClick={() => onReject(item)}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(rejecting ? bm.rejectingAction : bm.rejectAction)}
                </Button>
                <Button
                  data-testid={`mcp-baseline-approve-${item.server_id}`}
                  disabled={busy || failClosed}
                  onClick={() => onApprove(item)}
                  size="compact"
                  tone="primary"
                  type="button"
                >
                  <Icon icon={CheckmarkCircle02Icon} size={14} />
                  <span>
                    {t(
                      preparingApproval
                        ? bm.approvingAction
                        : isInitial
                          ? bm.approveInitialAction
                          : bm.approveAction,
                    )}
                  </span>
                </Button>
              </div>
            </div>

            {notice ? (
              <div
                className={cn(
                  "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs leading-5",
                  notice.tone === "warning"
                    ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                    : "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
                )}
                data-testid={`mcp-baseline-notice-${item.server_id}`}
                role="alert"
              >
                <span className="min-w-0 flex-1">{notice.text}</span>
                {notice.retryable ? (
                  <Button
                    data-testid={`mcp-baseline-retry-${item.server_id}`}
                    disabled={isFetching}
                    onClick={() =>
                      onRetryRow({
                        pendingDigest: item.pending_digest,
                        serverKey: item.server_key,
                      })
                    }
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon icon={RefreshIcon} size={13} />
                    <span>{t(bm.retryLoadAction)}</span>
                  </Button>
                ) : null}
              </div>
            ) : null}

            <div className="space-y-2.5">
              <DiffToolGroup
                entries={diff.added ?? []}
                heading={t(bm.addedHeading)}
                kind="added"
              />
              <DiffToolGroup
                entries={diff.modified ?? []}
                heading={t(bm.changedHeading)}
                kind="modified"
              />
              <DiffToolGroup
                entries={diff.removed ?? []}
                heading={t(bm.removedHeading)}
                kind="removed"
              />
            </div>
          </div>
        );
      })}
    </SettingsCard>
  );
}

export function McpToolsBaselineConfirmModal({
  confirmError,
  onCancel,
  onConfirm,
  pending,
  pendingConfirmation,
}: {
  readonly confirmError: string | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly pending: boolean;
  readonly pendingConfirmation: PendingConfirmationDialogState | null;
}) {
  const t = useT();
  if (!pendingConfirmation) return null;

  const confirmCliView = toCliActionView(
    pendingConfirmation.confirmation.cli_action_confirmation,
    pendingConfirmation.isInitial,
  );
  const confirmPresentation = resolveCliActionPresentation(confirmCliView);

  return (
    <ConfirmDialog
      cancelLabel={t(bm.confirmCancelAction)}
      confirmLabel={t(
        pending ? bm.confirmSubmittingAction : bm.confirmSubmitAction,
      )}
      confirmTone={confirmPresentation.approveTone}
      description={t(bm.confirmModalSubtitle, {
        computer: pendingConfirmation.computerName,
      })}
      error={confirmError}
      onCancel={onCancel}
      onConfirm={onConfirm}
      pending={pending}
      title={t(
        pendingConfirmation.isInitial
          ? bm.confirmModalInitialTitle
          : bm.confirmModalTitle,
      )}
    >
      <div className="px-5 pt-3" data-testid="mcp-baseline-confirm-panel">
        <CliActionDecisionView
          hideTechnicalActionCode
          presentation={confirmPresentation}
          requesterKind="human"
          requesterName={t(bm.confirmOwnerRequester)}
          view={confirmCliView}
        />
      </div>
    </ConfirmDialog>
  );
}
