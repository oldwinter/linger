import {
  Activity01Icon,
  ArrowDown01Icon,
  EyeIcon,
  MoreHorizontalIcon,
  Shield01Icon,
  ShieldCheckIcon,
  Tick02Icon,
  ViewOffSlashIcon,
} from "@hugeicons/core-free-icons";
import { useId, useMemo, useState } from "react";
import { Link, useInRouterContext } from "react-router";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import {
  formatSandboxBackendName,
  type SandboxPassportDegradedReason,
  type SandboxPassportSummary,
} from "@/features/helpers/guardrails-lingerx/sandbox-passport-model";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  actionReceiptMessages as m,
  receiptOutcomeMessages as outcomes,
  receiptNetworkMessages as network,
  receiptSandboxMessages as sandboxCopy,
} from "./action-receipt.messages";
import {
  collapseReceiptSamples,
  formatActionReceiptVisibilityLabel,
  formatReceiptBytes,
} from "./action-receipt-model";
import {
  ACTION_RECEIPT_VISIBILITIES,
  hasActionReceiptOffDeviceEgress,
  shouldShowActionReceipt,
  useActionReceiptVisibility,
  writeActionReceiptVisibility,
  type ActionReceiptVisibility,
} from "./action-receipt-preference";
import {
  useMessageActionReceipt,
  type ActionReceiptExternalAppAction,
  type ActionReceiptReadItem,
  type ActionReceiptUntouchedKind,
  type ActionReceiptWriteItem,
  type MessageActionReceipt,
} from "./action-receipt-store";
import { useReceiptSandboxPassport } from "./use-receipt-sandbox-passport";

const RECOVERY_TOAST_DURATION_MS = 6_000;

function buildActionReceiptVisibilityMenuItems(
  current: ActionReceiptVisibility,
  onSelect: (next: ActionReceiptVisibility) => void,
  t: Translate,
): ActionMenuItem[] {
  const iconFor = (mode: ActionReceiptVisibility) => {
    switch (mode) {
      case "always":
        return EyeIcon;
      case "egress_only":
        return Shield01Icon;
      case "hidden":
        return ViewOffSlashIcon;
    }
  };
  const labelFor = (mode: ActionReceiptVisibility) => {
    switch (mode) {
      case "always":
        return t(m.visibilityAlways);
      case "egress_only":
        return t(m.visibilityEgressOnly);
      case "hidden":
        return t(m.visibilityHiddenMenu);
    }
  };
  const menuHintFor = (mode: ActionReceiptVisibility) => {
    switch (mode) {
      case "always":
        return t(m.visibilityAlwaysMenuHint);
      case "egress_only":
        return t(m.visibilityEgressOnlyMenuHint);
      case "hidden":
        return t(m.visibilityHiddenMenuHint);
    }
  };

  return ACTION_RECEIPT_VISIBILITIES.map((mode) => ({
    checked: current === mode,
    description: menuHintFor(mode),
    icon: <Icon icon={iconFor(mode)} size={14} />,
    id: `action-receipt-visibility-${mode}`,
    label: labelFor(mode),
    onSelect: () => onSelect(mode),
    trailing:
      current === mode ? (
        <Icon className="text-app-ink" icon={Tick02Icon} size={13} />
      ) : undefined,
  }));
}

function formatOutcomes(receipt: MessageActionReceipt, t: Translate) {
  if (!receipt.incompleteSteps?.length) return [];
  let succeeded = receipt.totalSteps;
  const rows = receipt.incompleteSteps.map(({ status, count, samples }) => {
    succeeded -= count;
    return { label: t(outcomes[status], { count }), samples };
  });
  if (succeeded > 0) {
    rows.push({
      label: t(outcomes.succeeded, { count: succeeded }),
      samples: [],
    });
  }
  return rows;
}

function formatReadItem(item: ActionReceiptReadItem, t: Translate): string {
  switch (item.kind) {
    case "files":
      return t(m.readSourceFiles, { count: item.count });
    case "messages":
      return t(m.readSourceMessages, { count: item.count });
    case "search":
      return t(m.readSourceSearch, { count: item.count });
    case "tools":
      return t(m.readSourceTools, { count: item.count });
    case "web":
      return t(m.readSourceWeb, { count: item.count });
  }
}

function formatWriteItem(item: ActionReceiptWriteItem, t: Translate): string {
  switch (item.kind) {
    case "commands":
      return t(m.wroteCommands, { count: item.count });
    case "delegations":
      return t(m.wroteDelegations, { count: item.count });
    case "files":
      return t(m.wroteFiles, { count: item.count });
    case "images":
      return t(m.wroteImages, { count: item.count });
    case "messages":
      return t(m.wroteMessages, { count: item.count });
  }
}

function formatExternalApp(
  item: ActionReceiptExternalAppAction,
  t: Translate,
): string {
  return item.count > 1
    ? t(m.wroteAppAction, { app: item.appName, count: item.count })
    : t(m.wroteAppActionSingle, { app: item.appName });
}

function formatUntouchedItem(
  kind: ActionReceiptUntouchedKind,
  t: Translate,
): string {
  switch (kind) {
    case "local_files":
      return t(m.untouchedLocalFiles);
    case "external_messages":
      return t(m.untouchedExternalMessages);
    case "system_commands":
      return t(m.untouchedSystemCommands);
    case "off_device":
      return t(m.untouchedOffDevice);
  }
}

function formatShortDegradedReason(
  reason: Exclude<SandboxPassportDegradedReason, "enforcement_unverified">,
  t: Translate,
): string {
  switch (reason) {
    case "helper_missing":
      return t(sandboxCopy.reasonHelperMissing);
    case "nested_sandbox":
      return t(sandboxCopy.reasonNestedSandbox);
    case "sandbox_unavailable":
      return t(sandboxCopy.reasonUnavailable);
    case "unsupported_kernel":
      return t(sandboxCopy.reasonUnsupportedKernel);
    case "unsupported_os":
      return t(sandboxCopy.reasonUnsupportedOs);
  }
}

function formatSandboxSealLine(
  passport: SandboxPassportSummary,
  t: Translate,
): string {
  if (passport.degradedReason === "enforcement_unverified")
    return t(sandboxCopy.unverified);
  if (!passport.enforced) {
    return passport.degradedReason
      ? t(sandboxCopy.degradedWithReason, {
          reason: formatShortDegradedReason(passport.degradedReason, t),
        })
      : t(sandboxCopy.degraded);
  }
  const backend = formatSandboxBackendName(passport.backend, t);
  return t(sandboxCopy.available, { backend });
}

interface ActionReceiptDetailsCardProps {
  readonly tenantId?: string;
  readonly detailsId: string;
  readonly uncertain: boolean;
  readonly inRouter: boolean;
  readonly isLocal: boolean;
  readonly receiveOnly: boolean;
  readonly networkPath: string | undefined;
  readonly outcomeRows: ReturnType<typeof formatOutcomes>;
  readonly readParts: readonly string[];
  readonly readSamples: readonly string[];
  readonly receipt: MessageActionReceipt;
  readonly sep: string;
  readonly untouchedParts: readonly string[];
  readonly visibility: ActionReceiptVisibility;
  readonly visibilityMenuItems: ReturnType<
    typeof buildActionReceiptVisibilityMenuItems
  >;
  readonly wroteParts: readonly string[];
  readonly wroteSamples: readonly string[];
}

function ActionReceiptDetailsCard({
  tenantId,
  detailsId,
  uncertain,
  inRouter,
  isLocal,
  receiveOnly,
  networkPath,
  outcomeRows,
  readParts,
  readSamples,
  receipt,
  sep,
  untouchedParts,
  visibility,
  visibilityMenuItems,
  wroteParts,
  wroteSamples,
}: ActionReceiptDetailsCardProps) {
  const t = useT();
  const passport = useReceiptSandboxPassport(tenantId, receipt.runtimeActor);
  const hasHosts = receipt.outboundTargets.length > 0;
  const useHostsLabel =
    receipt.sentTargets.length < receipt.outboundTargets.length;
  return (
    <div
      className="mt-1.5 w-full max-w-xl rounded-lg border border-app-border/80 bg-app-surface px-3 py-2.5 text-xs"
      data-testid="action-receipt-details"
      id={detailsId}
    >
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-[7.5rem_minmax(0,1fr)]">
        {outcomeRows.length > 0 ? (
          <>
            <dt className="font-medium text-app-muted">
              {t(outcomes.results)}
            </dt>
            <dd className="min-w-0 text-app-ink [overflow-wrap:anywhere]">
              {outcomeRows.map(({ label, samples }) => (
                <div key={label}>{[label, ...samples].join(" · ")}</div>
              ))}
            </dd>
          </>
        ) : null}
        <dt className="font-medium text-app-muted">
          {t(
            outcomeRows.length && readParts.length
              ? outcomes.readAttempts
              : m.labelRead,
          )}
        </dt>
        <dd className="min-w-0 text-app-ink [overflow-wrap:anywhere]">
          <div>
            {readParts.length > 0 ? readParts.join(sep) : t(m.readSourceNone)}
          </div>
          {readSamples.length > 0 ? (
            <p className="mt-0.5 truncate text-[11px] text-app-muted">
              {readSamples.join(" · ")}
            </p>
          ) : null}
        </dd>

        <dt className="font-medium text-app-muted">
          {t(
            outcomeRows.length && wroteParts.length
              ? outcomes.writeAttempts
              : m.labelWrote,
          )}
        </dt>
        <dd className="min-w-0 text-app-ink [overflow-wrap:anywhere]">
          <div>
            {wroteParts.length > 0
              ? wroteParts.join(sep)
              : t(isLocal ? m.wroteNone : m.summaryWroteNone)}
          </div>
          {wroteSamples.length > 0 ? (
            <p className="mt-0.5 truncate text-[11px] text-app-muted">
              {wroteSamples.join(" · ")}
            </p>
          ) : null}
        </dd>

        <dt className="font-medium text-app-muted">{t(m.labelUntouched)}</dt>
        <dd className="min-w-0 text-app-ink [overflow-wrap:anywhere]">
          {untouchedParts.length > 0
            ? untouchedParts.join(sep)
            : t(outcomeRows.length ? outcomes.noExclusions : m.untouchedNone)}
        </dd>

        <dt className="font-medium text-app-muted">
          {t(
            uncertain || receiveOnly || useHostsLabel
              ? network.label
              : m.labelOutbound,
          )}
        </dt>
        <dd className="min-w-0 tabular-nums text-app-ink [overflow-wrap:anywhere]">
          {receipt.outboundBytes === null && !receiveOnly ? (
            uncertain ? null : (
              <span className="text-app-muted">
                {t(m.summaryOutboundUnavailable)}
              </span>
            )
          ) : isLocal ? (
            <span className="font-medium text-app-success">
              {t(m.outboundZeroLocal)}
            </span>
          ) : (
            <span
              className={cn(
                "font-medium",
                Boolean(receipt.outboundBytes) && "text-app-warning",
              )}
            >
              {receipt.outboundBytes === null
                ? t(network.received, {
                    traffic: formatReceiptBytes(receipt.inboundBytes ?? 0),
                  })
                : t(m.outboundSummary, {
                    received: formatReceiptBytes(receipt.inboundBytes ?? 0),
                    sent: formatReceiptBytes(receipt.outboundBytes),
                  })}
              {receipt.outboundEstimated ? t(m.outboundEstimatedSuffix) : ""}
            </span>
          )}
          {hasHosts ? (
            <p className="mt-0.5 truncate text-[11px] text-app-muted">
              {t(useHostsLabel ? network.hosts : m.outboundDestinations, {
                hosts: receipt.outboundTargets.join(sep),
              })}
            </p>
          ) : null}
          {receipt.unknownDestination ? (
            <p className="text-app-muted">
              {t(
                receipt.outboundBytes ||
                  receiveOnly ||
                  hasHosts ||
                  receipt.proxy
                  ? network.otherUnknown
                  : network.unknown,
              )}
            </p>
          ) : null}
          {receipt.proxy ? (
            <p className="text-app-muted">
              {receipt.proxy.sent === 0
                ? t(network.proxyObserved)
                : t(
                    receipt.proxy.estimated
                      ? network.proxyEstimate
                      : network.proxyDetails,
                    {
                      sent: formatReceiptBytes(receipt.proxy.sent),
                    },
                  )}
            </p>
          ) : null}
        </dd>
      </dl>

      {passport ? (
        <div
          className="mt-2.5 flex items-center gap-1.5 border-t border-app-border/60 pt-2 text-[11px]"
          data-passport-backend={passport.backend}
          data-passport-enforced={String(passport.enforced)}
          data-testid="action-receipt-sandbox-seal"
        >
          <Icon
            className={cn(
              "shrink-0",
              passport.enforced ? "text-app-success" : "text-app-muted",
            )}
            icon={passport.enforced ? ShieldCheckIcon : Shield01Icon}
            size={12}
          />
          <span
            className={cn(
              "min-w-0 [overflow-wrap:anywhere]",
              passport.enforced ? "font-medium text-app-ink" : "text-app-muted",
            )}
          >
            {formatSandboxSealLine(passport, t)}
          </span>
        </div>
      ) : null}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-app-border/60 pt-2 text-[11px] text-app-muted">
        <span className="tabular-nums">
          {t(m.stepCount, { count: receipt.totalSteps })}
        </span>
        <div className="flex flex-wrap items-center gap-3">
          <ActionMenu
            buttonClassName="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-app-muted transition-colors hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            items={visibilityMenuItems}
            label={t(m.visibilityFooterLabel, {
              mode: formatActionReceiptVisibilityLabel(visibility, t, true),
            })}
            menuClassName="app-popover-card fixed z-[100] w-[264px] p-1"
            placement="top-start"
            trigger={
              <>
                <span>
                  {t(m.visibilityFooterLabel, {
                    mode: formatActionReceiptVisibilityLabel(
                      visibility,
                      t,
                      true,
                    ),
                  })}
                </span>
                <Icon icon={ArrowDown01Icon} size={11} />
              </>
            }
          />
          {inRouter && networkPath ? (
            <Link
              className="font-medium text-app-ink underline-offset-2 transition-colors hover:underline"
              state={{
                room: receipt.roomId,
                turn: receipt.runId,
                turnOnly: true,
              }}
              to={networkPath}
            >
              {t(m.openNetworkActivity)} →
            </Link>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Compact, expandable 1-line Semantic Action Receipt displayed at the tail of
 * completed Agent replies after multi-step tool or cross-account work.
 */
export function ActionReceiptBar({
  messageId,
  tenantId,
}: {
  readonly messageId: string;
  readonly tenantId?: string;
}) {
  const receipt = useMessageActionReceipt(messageId);
  const visibility = useActionReceiptVisibility();
  if (!receipt || !shouldShowActionReceipt(receipt, visibility)) return null;
  return (
    <ActionReceiptBarView
      receipt={receipt}
      tenantId={tenantId}
      visibility={visibility}
    />
  );
}

export function ActionReceiptBarView({
  receipt,
  tenantId,
  visibility: visibilityProp,
}: {
  readonly receipt: MessageActionReceipt;
  readonly tenantId?: string;
  readonly visibility?: ActionReceiptVisibility;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  const storedVisibility = useActionReceiptVisibility();
  const visibility = visibilityProp ?? storedVisibility;
  const [expanded, setExpanded] = useState(false);
  const [quickMenuOpen, setQuickMenuOpen] = useState(false);
  const detailsId = useId();
  const sep = t(m.listSeparator);

  const outcomeRows = formatOutcomes(receipt, t);
  const readParts = receipt.readItems.map((item) => formatReadItem(item, t));
  const confirmedApps = receipt.externalAppActions.map((item) =>
    formatExternalApp(item, t),
  );
  const wroteParts = [
    ...confirmedApps,
    ...receipt.writeItems.map((item) => formatWriteItem(item, t)),
  ];
  const untouchedParts = receipt.untouched.map((kind) =>
    formatUntouchedItem(kind, t),
  );

  const readSummary =
    readParts.length > 0
      ? t(m.summaryRead, { summary: readParts.slice(0, 2).join(sep) })
      : null;
  const wroteSummary =
    wroteParts.length > 0
      ? t(m.summaryWrote, { summary: wroteParts.slice(0, 2).join(sep) })
      : t(m.summaryWroteNone);
  const untouchedSummary =
    untouchedParts.length > 0
      ? t(m.summaryUntouched, {
          summary: untouchedParts.slice(0, 2).join(sep),
        })
      : null;

  const uncertain = Boolean(receipt.proxy || receipt.unknownDestination);
  const hasOffDeviceEgress = hasActionReceiptOffDeviceEgress(receipt);
  const receiveOnly = !receipt.outboundBytes && (receipt.inboundBytes ?? 0) > 0;
  const isLocal =
    !receiveOnly &&
    !hasOffDeviceEgress &&
    receipt.untouched.includes("off_device");
  const bytes = receiveOnly ? receipt.inboundBytes : receipt.outboundBytes;
  const summaryMessage = receiveOnly
    ? uncertain
      ? network.receivedUnknown
      : network.received
    : uncertain
      ? network.confirmed
      : m.summaryOutbound;
  const networkSummary =
    bytes === null
      ? t(uncertain ? network.proxySummary : m.summaryOutboundUnavailable)
      : t(summaryMessage, {
          traffic: `${formatReceiptBytes(bytes)}${
            receipt.outboundEstimated ? t(m.outboundEstimatedSuffix) : ""
          }`,
        });

  // Keep the 1-line collapsed bar concise (read + wrote + outbound) so desktop
  // and 375px mobile views stay scannable; full untouched scope sits inside the
  // expanded breakdown.
  const compactClauses = [readSummary, wroteSummary].filter(
    (clause): clause is string => Boolean(clause),
  );
  const narrativeClauses = outcomeRows.length
    ? [
        ...confirmedApps.slice(0, 2),
        ...outcomeRows.map((row) => row.label),
        ...(outcomeRows.length === 1 && !confirmedApps.length
          ? [...readParts, ...wroteParts].slice(0, 2)
          : []),
      ]
    : compactClauses.length > 0
      ? compactClauses
      : untouchedSummary
        ? [untouchedSummary]
        : [];

  const readSamples = useMemo(
    () => collapseReceiptSamples(receipt.readItems),
    [receipt.readItems],
  );
  const wroteSamples = useMemo(
    () =>
      collapseReceiptSamples([
        ...receipt.externalAppActions,
        ...receipt.writeItems,
      ]),
    [receipt.externalAppActions, receipt.writeItems],
  );

  const networkPath = tenantId
    ? `/t/${encodeURIComponent(tenantId)}/settings/system?tab=network`
    : undefined;

  function applyVisibilityFromReceipt(next: ActionReceiptVisibility): void {
    const previous = visibility;
    if (next === previous) return;
    writeActionReceiptVisibility(next);
    if (next === "egress_only" || next === "hidden") {
      showToast({
        action: {
          label: t(m.toastUndo),
          onClick: () => writeActionReceiptVisibility(previous),
        },
        durationMs: RECOVERY_TOAST_DURATION_MS,
        message: t(next === "hidden" ? m.toastHidden : m.toastEgressOnly),
        tone: "neutral",
      });
    }
  }

  const visibilityMenuItems = buildActionReceiptVisibilityMenuItems(
    visibility,
    applyVisibilityFromReceipt,
    t,
  );

  return (
    <section
      aria-label={t(m.receiptRegionAria)}
      className="mt-1.5 flex max-w-full flex-col items-start"
      data-egress-tone={
        hasOffDeviceEgress
          ? "off-device"
          : isLocal
            ? "local"
            : receiveOnly
              ? "inbound"
              : "unknown"
      }
      data-testid="agent-action-receipt"
    >
      <div className="group/receipt inline-flex max-w-full items-center gap-1">
        <button
          aria-controls={detailsId}
          aria-describedby={`${detailsId}-network`}
          aria-expanded={expanded}
          aria-label={t(expanded ? m.toggleCollapseAria : m.toggleExpandAria)}
          className={cn(
            "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border px-2 py-0.5 text-left text-[11px] leading-4 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
            hasOffDeviceEgress
              ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-app-ink hover:border-[var(--app-status-warning-text)]/50"
              : "border-app-border/55 bg-app-surface-soft/35 text-app-muted hover:border-app-border hover:bg-app-surface-soft/80 hover:text-app-ink",
          )}
          data-testid="action-receipt-toggle"
          data-voice-close={expanded ? "" : undefined}
          onClick={() => setExpanded((current) => !current)}
          type="button"
        >
          <Icon
            className={cn(
              "shrink-0",
              hasOffDeviceEgress ? "text-app-warning" : "text-app-muted/75",
            )}
            icon={isLocal ? Shield01Icon : Activity01Icon}
            size={12}
          />
          <span className="min-w-0 truncate">
            {narrativeClauses.join(" · ")}
          </span>
          <span aria-hidden="true" className="shrink-0 opacity-45">
            ·
          </span>
          <span
            className={cn(
              "shrink-0 tabular-nums",
              hasOffDeviceEgress
                ? "font-medium text-app-warning"
                : "text-app-muted",
            )}
            id={`${detailsId}-network`}
          >
            {networkSummary}
          </span>
          <Icon
            className={cn(
              "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
              hasOffDeviceEgress ? "text-app-warning/80" : "text-app-muted/70",
              expanded && "rotate-180",
            )}
            icon={ArrowDown01Icon}
            size={12}
          />
        </button>

        <ActionMenu
          buttonClassName={cn(
            "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-app-muted transition-opacity duration-150 hover:bg-app-surface-soft hover:text-app-ink focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
            quickMenuOpen
              ? "bg-app-surface-soft text-app-ink opacity-100"
              : "opacity-0 group-hover/receipt:opacity-100 group-focus-within/receipt:opacity-100 max-sm:opacity-65",
          )}
          items={visibilityMenuItems}
          label={t(m.visibilityMenuAria)}
          menuClassName="app-popover-card fixed z-[100] w-[264px] p-1"
          onOpenChange={setQuickMenuOpen}
          placement="bottom-end"
          trigger={<Icon icon={MoreHorizontalIcon} size={13} />}
        />
      </div>

      {expanded ? (
        <ActionReceiptDetailsCard
          tenantId={tenantId}
          uncertain={uncertain}
          detailsId={detailsId}
          inRouter={inRouter}
          isLocal={isLocal}
          receiveOnly={receiveOnly}
          networkPath={networkPath}
          outcomeRows={outcomeRows}
          readParts={readParts}
          readSamples={readSamples}
          receipt={receipt}
          sep={sep}
          untouchedParts={untouchedParts}
          visibility={visibility}
          visibilityMenuItems={visibilityMenuItems}
          wroteParts={wroteParts}
          wroteSamples={wroteSamples}
        />
      ) : null}
    </section>
  );
}
