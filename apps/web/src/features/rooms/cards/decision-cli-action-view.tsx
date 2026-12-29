import {
  Alert02Icon,
  ArrowDown01Icon,
  Clock01Icon,
  CommandLineIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { Fragment, useEffect, useId, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { interfaceLayoutMessages as lm } from "@/features/rooms/interface-mode/interface-layout.messages";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useOptionalApprovalUxCard } from "./approval-ux-lingerx/approval-ux-card-context";

import {
  type CliActionConfirmationView,
  type CliActionPresentation,
  isPlainValueCliDiffField,
  localizeCliDiffField,
  localizeCliDiffValue,
  sanitizeAgentRationaleText,
  stripUnsafeDisplayChars,
} from "./cli-action-confirmation";
import { cliActionCardsMessages as m } from "./cli-action-confirmation.messages";

/**
 * Three-layer prompt-injection-isolated body for Tier C `cli_action_confirmation`
 * cards:
 * 1. System-authored risk badges + optional <2m expiry pill (heading lives in CardBox).
 * 2. Server-frozen facts (requester, authoritative impact, frozen diff, target
 *    summary, and collapsible command preview).
 * 3. Collapsible, visually de-emphasized plain-text container for untrusted
 *    `agent_rationale` (<=240 runes, never rendered as Markdown or links).
 */
export function CliActionDecisionView({
  expiringMinutes,
  hideTechnicalActionCode = false,
  presentation,
  requesterKind = "agent",
  requesterName,
  view,
}: {
  /** Remaining whole minutes when pending and under 2 minutes (0 means <1m). */
  expiringMinutes?: number;
  /** Hides raw technical `action_code` from the default summary view. */
  hideTechnicalActionCode?: boolean;
  presentation: CliActionPresentation;
  /** Distinguishes human-initiated confirmation modals from Agent requests. */
  requesterKind?: "agent" | "human";
  requesterName: string;
  view: CliActionConfirmationView;
}) {
  const t = useT();
  const simplifyApprovalCards =
    resolveLayoutPolicyFromContext(useInterfaceMode()).simplifyApprovalCards;
  const approvalUx = useOptionalApprovalUxCard();
  const [commandOpen, setCommandOpen] = useState(false);
  const [rationaleOpen, setRationaleOpen] = useState(false);
  const detailsPanelId = useId();
  const hasCollapsibleDetails = Boolean(
    view.command_preview ||
    (simplifyApprovalCards && (view.frozen_diff?.length ?? 0) > 0),
  );
  useEffect(() => {
    if (!approvalUx) return;
    approvalUx.reportExpanded({
      open: commandOpen,
      triggerExpand: hasCollapsibleDetails
        ? () => setCommandOpen(true)
        : undefined,
    });
  }, [approvalUx, commandOpen, hasCollapsibleDetails]);
  const sanitizedRationale = view.agent_rationale
    ? sanitizeAgentRationaleText(view.agent_rationale)
    : "";

  const diffRows = (() => {
    const counts = new Map<string, number>();
    return (view.frozen_diff ?? []).map((item) => {
      const base = `${item.field}:${item.before ?? ""}:${item.after ?? ""}`;
      const seen = counts.get(base) ?? 0;
      counts.set(base, seen + 1);
      return { id: seen === 0 ? base : `${base}#${seen}`, item };
    });
  })();

  return (
    <div
      className="flex flex-col gap-2.5 pb-1"
      data-testid="cli-action-confirmation-view"
    >
      {/* Layer 1: System-authored risk badges & low-noise expiry hint */}
      <div className="flex flex-wrap items-center gap-1.5">
        {presentation.badges.map((badge) => (
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
              badge.tone === "danger"
                ? "border-app-danger-border bg-destructive/10 text-app-danger"
                : "border-app-border bg-app-surface-soft text-app-warning",
            )}
            data-risk-badge={badge.id}
            key={badge.id}
          >
            <Icon
              icon={badge.tone === "danger" ? Alert02Icon : Shield01Icon}
              size={12}
            />
            <span>{t(badge.label)}</span>
          </span>
        ))}
        {expiringMinutes !== undefined ? (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-[11px] font-medium text-app-warning"
            data-testid="cli-action-expiry-hint"
          >
            <Icon icon={Clock01Icon} size={12} />
            <span>
              {expiringMinutes <= 0
                ? t(m.expiresSoon)
                : t(m.expiresInMinutes, { minutes: expiringMinutes })}
            </span>
          </span>
        ) : null}
      </div>

      {/* Layer 2: Server-frozen facts, impact, diff, and optional command preview */}
      <div
        className="flex flex-col gap-2 rounded-lg border border-app-border bg-app-surface px-3 py-2.5"
        data-testid="cli-action-frozen-section"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-app-muted">
          <span
            className="[overflow-wrap:anywhere]"
            data-testid="cli-action-requester"
          >
            {t(requesterKind === "human" ? m.requestedByHuman : m.requestedBy, {
              name: requesterName,
            })}
          </span>
          {!simplifyApprovalCards && !hideTechnicalActionCode ? (
            <span className="font-mono text-[11px] text-app-muted">
              {t(m.actionCodeLabel, { code: view.action_code })}
            </span>
          ) : null}
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-app-muted">
            {t(m.sectionImpact)}
          </span>
          <p className="text-xs leading-5 text-app-ink [overflow-wrap:anywhere]">
            {t(presentation.impact)}
          </p>
          {view.target_summary ? (
            <p
              className="text-xs leading-5 text-app-muted [overflow-wrap:anywhere]"
              data-testid="cli-action-target-summary"
            >
              {stripUnsafeDisplayChars(view.target_summary)}
            </p>
          ) : null}
        </div>

        {!simplifyApprovalCards && diffRows.length ? (
          <div className="flex flex-col gap-1 border-t border-app-border pt-2">
            <span className="text-[11px] font-medium text-app-muted">
              {t(m.sectionChange)}
            </span>
            <dl
              className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs leading-5"
              data-testid="cli-action-frozen-diff"
            >
              {diffRows.map(({ id, item }) => (
                <Fragment key={id}>
                  <dt className="text-app-muted">
                    {localizeCliDiffField(item.field, t)}
                  </dt>
                  <dd className="min-w-0 font-mono text-app-ink [overflow-wrap:anywhere]">
                    {item.before && item.after
                      ? t(m.diffArrow, {
                          after: localizeCliDiffValue(
                            item.field,
                            item.after,
                            t,
                          ),
                          before: localizeCliDiffValue(
                            item.field,
                            item.before,
                            t,
                          ),
                        })
                      : item.after
                        ? isPlainValueCliDiffField(item.field)
                          ? localizeCliDiffValue(item.field, item.after, t)
                          : t(m.diffAdded, {
                              after: localizeCliDiffValue(
                                item.field,
                                item.after,
                                t,
                              ),
                            })
                        : item.before
                          ? t(m.diffRemoved, {
                              before: localizeCliDiffValue(
                                item.field,
                                item.before,
                                t,
                              ),
                            })
                          : "—"}
                  </dd>
                </Fragment>
              ))}
            </dl>
          </div>
        ) : null}

        {view.command_preview || (simplifyApprovalCards && diffRows.length) ? (
          <div className="border-t border-app-border pt-2">
            <button
              aria-controls={detailsPanelId}
              aria-expanded={commandOpen}
              className="flex w-full items-center justify-between gap-2 rounded-md py-0.5 text-left text-xs font-medium text-app-muted transition-colors hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus motion-reduce:transition-none"
              data-testid="cli-action-command-toggle"
              data-voice-close={commandOpen ? "" : undefined}
              onClick={() => setCommandOpen((open) => !open)}
              type="button"
            >
              <span className="inline-flex items-center gap-1.5">
                <Icon icon={CommandLineIcon} size={13} />
                <span>
                  {simplifyApprovalCards
                    ? t(
                        commandOpen
                          ? lm.approvalHideDetails
                          : lm.approvalViewDetails,
                      )
                    : t(m.commandPreviewToggle)}
                </span>
              </span>
              <Icon
                className={cn(
                  "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                  commandOpen && "rotate-180",
                )}
                icon={ArrowDown01Icon}
                size={13}
              />
            </button>
            {commandOpen ? (
              <div className="mt-1.5 space-y-2" id={detailsPanelId}>
                {simplifyApprovalCards && !hideTechnicalActionCode ? (
                  <p className="font-mono text-[11px] text-app-muted">
                    {t(m.actionCodeLabel, { code: view.action_code })}
                  </p>
                ) : null}
                {simplifyApprovalCards && diffRows.length ? (
                  <dl
                    className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs leading-5"
                    data-testid="cli-action-frozen-diff"
                  >
                    {diffRows.map(({ id, item }) => (
                      <Fragment key={id}>
                        <dt className="text-app-muted">
                          {localizeCliDiffField(item.field, t)}
                        </dt>
                        <dd className="min-w-0 font-mono text-app-ink [overflow-wrap:anywhere]">
                          {item.before && item.after
                            ? t(m.diffArrow, {
                                after: localizeCliDiffValue(
                                  item.field,
                                  item.after,
                                  t,
                                ),
                                before: localizeCliDiffValue(
                                  item.field,
                                  item.before,
                                  t,
                                ),
                              })
                            : item.after
                              ? isPlainValueCliDiffField(item.field)
                                ? localizeCliDiffValue(
                                    item.field,
                                    item.after,
                                    t,
                                  )
                                : t(m.diffAdded, {
                                    after: localizeCliDiffValue(
                                      item.field,
                                      item.after,
                                      t,
                                    ),
                                  })
                              : item.before
                                ? t(m.diffRemoved, {
                                    before: localizeCliDiffValue(
                                      item.field,
                                      item.before,
                                      t,
                                    ),
                                  })
                                : "—"}
                        </dd>
                      </Fragment>
                    ))}
                  </dl>
                ) : null}
                {view.command_preview ? (
                  <pre
                    className="max-h-40 overflow-auto rounded-md border border-app-border bg-app-surface-soft px-2.5 py-2 font-mono text-xs leading-5 text-app-ink whitespace-pre-wrap [overflow-wrap:anywhere]"
                    data-testid="cli-action-command-preview"
                  >
                    {stripUnsafeDisplayChars(view.command_preview)}
                  </pre>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Layer 3: Untrusted Agent rationale — collapsed, dashed, plain text only */}
      {sanitizedRationale ? (
        <section
          aria-label={t(m.agentRationaleHeading)}
          className="rounded-lg border border-dashed border-app-border bg-app-surface-soft/60 px-3 py-2"
          data-testid="cli-action-untrusted-rationale"
        >
          <button
            aria-expanded={rationaleOpen}
            className="flex w-full items-center justify-between gap-2 text-left text-xs font-medium text-app-muted transition-colors hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus motion-reduce:transition-none"
            data-testid="cli-action-rationale-toggle"
            onClick={() => setRationaleOpen((open) => !open)}
            type="button"
          >
            <span>{t(m.agentRationaleHeading)}</span>
            <Icon
              className={cn(
                "shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                rationaleOpen && "rotate-180",
              )}
              icon={ArrowDown01Icon}
              size={13}
            />
          </button>
          {rationaleOpen ? (
            <p
              className="mt-1.5 whitespace-pre-wrap text-xs leading-5 text-app-muted [overflow-wrap:anywhere]"
              data-testid="cli-action-rationale-text"
            >
              {sanitizedRationale}
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
