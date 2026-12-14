import {
  Activity01Icon,
  ArrowDown01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useId, useState } from "react";
import { Link, useInRouterContext } from "react-router";

import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { actionReceiptMessages as m } from "./action-receipt.messages";
import { formatReceiptBytes } from "./action-receipt-model";
import {
  useMessageActionReceipt,
  type ActionReceiptExternalAppAction,
  type ActionReceiptReadItem,
  type ActionReceiptUntouchedKind,
  type ActionReceiptWriteItem,
  type MessageActionReceipt,
} from "./action-receipt-store";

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
  if (!receipt) return null;
  return <ActionReceiptBarView receipt={receipt} tenantId={tenantId} />;
}

export function ActionReceiptBarView({
  receipt,
  tenantId,
}: {
  readonly receipt: MessageActionReceipt;
  readonly tenantId?: string;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const sep = t(m.listSeparator);

  const readParts = receipt.readItems.map((item) => formatReadItem(item, t));
  const wroteParts = [
    ...receipt.externalAppActions.map((item) => formatExternalApp(item, t)),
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
  const isZeroOutbound = receipt.outboundBytes === 0;
  const outboundSummary =
    receipt.outboundBytes !== null
      ? t(m.summaryOutbound, {
          traffic: `${formatReceiptBytes(receipt.outboundBytes)}${
            receipt.outboundEstimated ? t(m.outboundEstimatedSuffix) : ""
          }`,
        })
      : t(m.summaryOutboundUnavailable);

  const narrativeClauses = [readSummary, wroteSummary, untouchedSummary].filter(
    (clause): clause is string => Boolean(clause),
  );

  const readSamples = receipt.readItems
    .flatMap((item) => item.samples)
    .slice(0, 3);
  const wroteSamples = [
    ...receipt.externalAppActions.flatMap((item) => item.samples),
    ...receipt.writeItems.flatMap((item) => item.samples),
  ].slice(0, 3);

  const networkPath = tenantId
    ? `/t/${encodeURIComponent(tenantId)}/settings/system?tab=network`
    : undefined;

  return (
    <section
      aria-label={t(m.receiptRegionAria)}
      className="mt-1.5 flex max-w-full flex-col items-start"
      data-testid="agent-action-receipt"
    >
      <button
        aria-controls={detailsId}
        aria-expanded={expanded}
        aria-label={t(expanded ? m.toggleCollapseAria : m.toggleExpandAria)}
        className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-app-border/75 bg-app-surface-soft/80 px-2.5 py-1 text-left text-[11px] leading-4 text-app-muted transition-colors duration-150 hover:border-app-border hover:bg-accent/70 hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        data-testid="action-receipt-toggle"
        data-voice-close={expanded ? "" : undefined}
        onClick={() => setExpanded((current) => !current)}
        type="button"
      >
        <Icon
          className={cn(
            "shrink-0",
            isZeroOutbound ? "text-app-success" : "text-app-muted",
          )}
          icon={isZeroOutbound ? Shield01Icon : Activity01Icon}
          size={12}
        />
        <span className="min-w-0 truncate">{narrativeClauses.join(" · ")}</span>
        <span aria-hidden="true" className="shrink-0 opacity-60">
          {" · "}
        </span>
        <span
          className={cn(
            "shrink-0 tabular-nums",
            isZeroOutbound && "font-medium text-app-success",
          )}
        >
          {outboundSummary}
        </span>
        <Icon
          className={cn(
            "shrink-0 text-app-muted transition-transform duration-150 motion-reduce:transition-none",
            expanded && "rotate-180",
          )}
          icon={ArrowDown01Icon}
          size={12}
        />
      </button>

      {expanded ? (
        <div
          className="mt-1.5 w-full max-w-xl rounded-lg border border-app-border/80 bg-app-surface px-3 py-2.5 text-xs"
          data-testid="action-receipt-details"
          id={detailsId}
        >
          <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-[7.5rem_minmax(0,1fr)]">
            <dt className="font-medium text-app-muted">{t(m.labelRead)}</dt>
            <dd className="min-w-0 text-app-ink [overflow-wrap:anywhere]">
              <div>
                {readParts.length > 0
                  ? readParts.join(sep)
                  : t(m.readSourceNone)}
              </div>
              {readSamples.length > 0 ? (
                <p className="mt-0.5 truncate text-[11px] text-app-muted">
                  {readSamples.join(" · ")}
                </p>
              ) : null}
            </dd>

            <dt className="font-medium text-app-muted">{t(m.labelWrote)}</dt>
            <dd className="min-w-0 text-app-ink [overflow-wrap:anywhere]">
              <div>
                {wroteParts.length > 0 ? wroteParts.join(sep) : t(m.wroteNone)}
              </div>
              {wroteSamples.length > 0 ? (
                <p className="mt-0.5 truncate text-[11px] text-app-muted">
                  {wroteSamples.join(" · ")}
                </p>
              ) : null}
            </dd>

            <dt className="font-medium text-app-muted">
              {t(m.labelUntouched)}
            </dt>
            <dd className="min-w-0 text-app-ink [overflow-wrap:anywhere]">
              {untouchedParts.length > 0
                ? untouchedParts.join(sep)
                : t(m.untouchedNone)}
            </dd>

            <dt className="font-medium text-app-muted">{t(m.labelOutbound)}</dt>
            <dd className="min-w-0 tabular-nums text-app-ink [overflow-wrap:anywhere]">
              {receipt.outboundBytes === null ? (
                <span className="text-app-muted">
                  {t(m.summaryOutboundUnavailable)}
                </span>
              ) : isZeroOutbound ? (
                <span className="font-medium text-app-success">
                  {t(m.outboundZeroLocal)}
                </span>
              ) : (
                <div>
                  <span>
                    {t(m.outboundSummary, {
                      received: formatReceiptBytes(receipt.inboundBytes ?? 0),
                      sent: formatReceiptBytes(receipt.outboundBytes),
                    })}
                    {receipt.outboundEstimated
                      ? t(m.outboundEstimatedSuffix)
                      : ""}
                  </span>
                  {receipt.outboundTargets.length > 0 ? (
                    <p className="mt-0.5 truncate text-[11px] text-app-muted">
                      {t(m.outboundDestinations, {
                        hosts: receipt.outboundTargets.join(sep),
                      })}
                    </p>
                  ) : null}
                </div>
              )}
            </dd>
          </dl>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-app-border/60 pt-2 text-[11px] text-app-muted">
            <span className="tabular-nums">
              {t(m.stepCount, { count: receipt.totalSteps })}
            </span>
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
      ) : null}
    </section>
  );
}
