import { Cancel01Icon, Download04Icon } from "@hugeicons/core-free-icons";
import { redactCommandText } from "@linger/service-kit/command-redaction";
import { useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type {
  TeamHubRuntimePresentationEventRecord,
  TeamHubRunVisibilityKind,
} from "@/features/teamhub/teamhub-types";
import { triggerArtifactDownload } from "@/features/rooms/files/artifact-preview-loader";
import { translate, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";
import { uxCoreChatW8bMessages as ux } from "../chat/ux-core-chat-w8b.messages";
import type { RuntimeExecutionFailure } from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

export type FailureDiagnosticTimelineKind =
  | "request"
  | "tool"
  | "approval"
  | "delivery"
  | "failure";

export interface FailureDiagnosticTimelineRow {
  readonly detail?: string;
  readonly kind: FailureDiagnosticTimelineKind;
  readonly label: string;
  readonly ordinal: string;
  readonly outcome?: string;
}

export interface FailureDiagnosticPackageMetadata {
  readonly agentDisplayName?: string;
  readonly attemptCount?: number;
  readonly failedAt?: string;
  readonly failure?: RuntimeExecutionFailure;
  readonly roomId?: string;
  readonly runId?: string;
  readonly stopReason?: string;
  readonly visibilityKind?: TeamHubRunVisibilityKind;
  readonly visibilityTitle?: string;
}

export interface FailureDiagnosticPackageOptions {
  readonly includeFailure: boolean;
  readonly includeIdentifiers: boolean;
  readonly includeTimeline: boolean;
}

const DEFAULT_OPTIONS: FailureDiagnosticPackageOptions = {
  includeFailure: true,
  includeIdentifiers: false,
  includeTimeline: true,
};

export function redactDiagnosticText(value: string): string {
  return redactCommandText(value);
}

function contentText(
  content: readonly { content: string; label?: string }[] | undefined,
): string | undefined {
  const text = content
    ?.map((block) => {
      // Keep each field's line boundaries until after redaction. The label
      // itself can also be the key for the following value.
      const body = redactDiagnosticText(block.content);
      if (!block.label) return body;
      const label = redactDiagnosticText(block.label);
      return redactDiagnosticText(`${label}: ${body}`);
    })
    .join(" · ")
    .trim();
  return text || undefined;
}

function localizeActivityKind(kind: string, t: Translate): string {
  switch (kind) {
    case "tool":
      return t(ux.diagActivityKindTool);
    case "command":
      return t(ux.diagActivityKindCommand);
    case "review":
      return t(ux.diagActivityKindReview);
    case "interaction":
      return t(ux.diagActivityKindInteraction);
    default:
      return kind.replaceAll("_", " ");
  }
}

function localizeActivityOutcome(outcome: string, t: Translate): string {
  switch (outcome) {
    case "succeeded":
      return t(ux.diagOutcomeSucceeded);
    case "failed":
      return t(ux.diagOutcomeFailed);
    case "declined":
      return t(ux.diagOutcomeDeclined);
    case "cancelled":
      return t(ux.diagOutcomeCancelled);
    default:
      return outcome;
  }
}

function activityLabel(kind: string, title: string, t: Translate): string {
  return t(ux.diagActivityLabel, {
    kind: localizeActivityKind(kind, t),
    title: redactDiagnosticText(title),
  });
}

/** Projects only committed public events into a diagnostic, preserving ordinal order. */
export function buildFailureDiagnosticTimeline(
  records: readonly TeamHubRuntimePresentationEventRecord[],
  t: Translate = translate,
): FailureDiagnosticTimelineRow[] {
  const rows: FailureDiagnosticTimelineRow[] = [];
  const activities = new Map<string, { index: number; label: string }>();
  for (const record of records) {
    const event = record.event;
    switch (event.type) {
      case "status.changed":
        if (event.status === "stopped") {
          if (event.outcome === "failed") {
            rows.push({
              detail: event.failure?.detail
                ? redactDiagnosticText(event.failure.detail)
                : undefined,
              kind: "failure",
              label: t(ux.diagRunStoppedWithFailure),
              ordinal: record.event_ordinal,
            });
          }
        } else {
          rows.push({
            detail: event.title ? redactDiagnosticText(event.title) : undefined,
            kind: "request",
            label: t(ux.diagRunStatus, {
              status: event.status.replaceAll("_", " "),
            }),
            ordinal: record.event_ordinal,
          });
        }
        break;
      case "activity.started": {
        const kind =
          event.kind === "interaction" || event.kind === "review"
            ? "approval"
            : "tool";
        const row = {
          detail: contentText(event.content),
          kind,
          label: activityLabel(event.kind, event.title, t),
          ordinal: record.event_ordinal,
        } satisfies FailureDiagnosticTimelineRow;
        activities.set(event.activity_id, {
          index: rows.length,
          label: row.label,
        });
        rows.push(row);
        break;
      }
      case "activity.updated": {
        const activity = activities.get(event.activity_id);
        if (activity && event.detail) {
          const current = rows[activity.index];
          if (current) {
            rows[activity.index] = {
              ...current,
              detail: redactDiagnosticText(event.detail),
            };
          }
        }
        break;
      }
      case "activity.finished": {
        const activity = activities.get(event.activity_id);
        if (activity) {
          const current = rows[activity.index];
          if (current) {
            rows[activity.index] = { ...current, outcome: event.outcome };
          }
          if (event.outcome === "failed" || event.outcome === "declined") {
            rows.push({
              kind: "failure",
              label: t(ux.diagActivityOutcome, {
                label: activity.label,
                outcome: localizeActivityOutcome(event.outcome, t),
              }),
              ordinal: record.event_ordinal,
              outcome: event.outcome,
            });
          }
        }
        break;
      }
      case "presentation.output_created":
        rows.push({
          detail: `${event.output_kind} · ${event.surface}`,
          kind: "delivery",
          label: t(ux.diagOutputDelivered),
          ordinal: record.event_ordinal,
        });
        break;
      case "plan.updated":
        rows.push({
          detail: t(ux.diagPlanStepsCount, { count: event.steps.length }),
          kind: "request",
          label: t(ux.diagPlanUpdated),
          ordinal: record.event_ordinal,
        });
        break;
      case "usage.updated":
        break;
    }
  }
  return rows;
}

function buildFailureDiagnosticPackageFromTimeline(
  timeline: readonly FailureDiagnosticTimelineRow[],
  metadata: FailureDiagnosticPackageMetadata,
  options: FailureDiagnosticPackageOptions = DEFAULT_OPTIONS,
  t: Translate = translate,
) {
  const firstFailure = timeline.find((row) => row.kind === "failure");
  const hasDelivery = timeline.some((row) => row.kind === "delivery");
  const unfinished = timeline.filter(
    (row) => (row.kind === "tool" || row.kind === "approval") && !row.outcome,
  ).length;
  const unknowns = [
    !firstFailure && t(ux.diagUnknownFailureOrigin),
    !timeline.some((row) => row.kind === "request") &&
      t(ux.diagUnknownNoRequest),
    !timeline.some((row) => row.kind === "tool" || row.kind === "approval") &&
      t(ux.diagUnknownNoToolOrApproval),
    unfinished > 0 && t(ux.diagUnknownUnfinishedOps, { count: unfinished }),
    !hasDelivery && t(ux.diagUnknownNoDelivery),
  ].filter((value): value is string => Boolean(value));
  const nextSteps =
    metadata.failure?.code === "execution_outcome_unknown"
      ? [t(ux.diagNextStepOutcomeUnknown)]
      : metadata.failure?.code === "interrupted"
        ? [t(ux.diagNextStepInterrupted)]
        : firstFailure
          ? [t(ux.diagNextStepEarliestFailure)]
          : [t(ux.diagNextStepCollectEvidence)];
  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    run: {
      ...(options.includeIdentifiers && metadata.runId
        ? { run_id: metadata.runId }
        : {}),
      ...(options.includeIdentifiers && metadata.roomId
        ? { room_id: metadata.roomId }
        : {}),
      ...(metadata.agentDisplayName
        ? { agent: redactDiagnosticText(metadata.agentDisplayName) }
        : {}),
      ...(metadata.failedAt ? { failed_at: metadata.failedAt } : {}),
      ...(metadata.attemptCount !== undefined
        ? { attempts: metadata.attemptCount }
        : {}),
      ...(metadata.stopReason
        ? { stop_reason: redactDiagnosticText(metadata.stopReason) }
        : {}),
      ...(metadata.visibilityKind
        ? { visibility: metadata.visibilityKind }
        : {}),
    },
    earliest_provable_failure: firstFailure
      ? {
          ordinal: firstFailure.ordinal,
          summary: redactDiagnosticText(firstFailure.label),
        }
      : null,
    impact: {
      committed_delivery: hasDelivery,
      unfinished_operations: unfinished,
    },
    next_steps: nextSteps,
    unknowns,
    ...(options.includeFailure && metadata.failure
      ? {
          failure: {
            code: metadata.failure.code,
            ...(metadata.failure.detail
              ? { detail: redactDiagnosticText(metadata.failure.detail) }
              : {}),
            ...(metadata.failure.runtime_type
              ? { runtime_type: metadata.failure.runtime_type }
              : {}),
          },
        }
      : {}),
    ...(options.includeTimeline
      ? {
          timeline: timeline.map((row) => ({
            kind: row.kind,
            label: redactDiagnosticText(row.label),
            ordinal: row.ordinal,
            ...(row.detail ? { detail: redactDiagnosticText(row.detail) } : {}),
            ...(row.outcome ? { outcome: row.outcome } : {}),
          })),
        }
      : {}),
    safety: {
      read_only: true,
      replayed_actions: false,
      credentials_redacted: true,
    },
  };
}

export function buildFailureDiagnosticPackage(
  records: readonly TeamHubRuntimePresentationEventRecord[],
  metadata: FailureDiagnosticPackageMetadata,
  options: FailureDiagnosticPackageOptions = DEFAULT_OPTIONS,
  t: Translate = translate,
) {
  return buildFailureDiagnosticPackageFromTimeline(
    buildFailureDiagnosticTimeline(records, t),
    metadata,
    options,
    t,
  );
}

export function FailureDiagnosticsPackageButton({
  metadata,
  records,
}: {
  readonly metadata: FailureDiagnosticPackageMetadata;
  readonly records: readonly TeamHubRuntimePresentationEventRecord[];
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (!metadata.runId) return null;
  return (
    <>
      <button
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
        data-testid="open-failure-diagnostics-package"
        onClick={(event) => {
          event.currentTarget.focus();
          setOpen(true);
        }}
        type="button"
      >
        <Icon icon={Download04Icon} size={12} />
        {t(m.failureDiagnosticsPackage)}
      </button>
      {open ? (
        <FailureDiagnosticsPackageDialog
          metadata={metadata}
          onClose={() => setOpen(false)}
          records={records}
        />
      ) : null}
    </>
  );
}

// The native modal owns cancellation and makes the background inert. Keep
// Tab inside the window and Escape out of the sidebar's shortcut handlers.
function bindDialogKeys(content: HTMLDivElement | null) {
  if (!content) return;
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isImeComposition(event)) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      return;
    }
    if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey)
      return;
    const buttons = content.querySelectorAll("button");
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (event.target !== (event.shiftKey ? first : last)) return;
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  };
  content.addEventListener("keydown", onKeyDown);
  return () => content.removeEventListener("keydown", onKeyDown);
}

function FailureDiagnosticsPackageDialog({
  metadata,
  onClose,
  records,
}: {
  readonly metadata: FailureDiagnosticPackageMetadata;
  readonly onClose: () => void;
  readonly records: readonly TeamHubRuntimePresentationEventRecord[];
}) {
  const { t } = useTranslation();
  const [options, setOptions] = useState(DEFAULT_OPTIONS);
  const timeline = useMemo(
    () => buildFailureDiagnosticTimeline(records, t),
    [records, t],
  );
  const packageValue = useMemo(
    () =>
      buildFailureDiagnosticPackageFromTimeline(timeline, metadata, options, t),
    [metadata, options, t, timeline],
  );
  const preview = useMemo(
    () => JSON.stringify(packageValue, null, 2),
    [packageValue],
  );
  const exportPackage = () => {
    triggerArtifactDownload(
      new Blob([preview], { type: "application/json;charset=utf-8" }),
      `lingerx-diagnostics-${
        options.includeIdentifiers ? (metadata.runId ?? "run") : "run"
      }.json`,
    );
  };
  return (
    <ModalDialog
      ariaLabel={t(m.failureDiagnosticsPackage)}
      closeOnBackdrop
      onClose={onClose}
      size="lg"
    >
      <div
        className="flex max-h-[min(760px,calc(100dvh-32px))] flex-col overflow-hidden"
        data-testid="failure-diagnostics-package-dialog"
        ref={bindDialogKeys}
      >
        <header className="flex items-start gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-foreground">
              {t(m.failureDiagnosticsPackage)}
            </h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t(m.failureDiagnosticsReadOnlyHint)}
            </p>
          </div>
          <button
            aria-label={t(m.closeFailureDiagnostics)}
            className="flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
            data-voice-close
            onClick={onClose}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={16} />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="mb-4 grid gap-2 sm:grid-cols-3">
            {(
              [
                [
                  "includeTimeline",
                  m.failureDiagnosticsTimeline,
                  options.includeTimeline,
                ],
                [
                  "includeFailure",
                  m.failureDiagnosticsFailure,
                  options.includeFailure,
                ],
                [
                  "includeIdentifiers",
                  m.failureDiagnosticsIdentifiers,
                  options.includeIdentifiers,
                ],
              ] as const
            ).map(([key, label, checked]) => (
              <label
                className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground"
                key={key}
              >
                <input
                  checked={checked}
                  onChange={() =>
                    setOptions((current) => ({
                      ...current,
                      [key]: !current[key],
                    }))
                  }
                  type="checkbox"
                />
                {t(label)}
              </label>
            ))}
          </div>
          <section
            aria-label={t(m.failureDiagnosticsImpact)}
            className="mb-4 grid gap-2 sm:grid-cols-2"
            data-testid="failure-diagnostics-summary"
          >
            <div className="rounded-xl border border-border bg-card p-3">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(m.failureDiagnosticsEarliestFailure)}
              </p>
              <p className="mt-1 text-xs text-foreground">
                {packageValue.earliest_provable_failure?.summary ??
                  t(ux.diagEarliestFailureUnknown)}
              </p>
            </div>
            <div className="rounded-xl border border-border bg-card p-3">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(m.failureDiagnosticsImpact)}
              </p>
              <p className="mt-1 text-xs text-foreground">
                {packageValue.impact.committed_delivery
                  ? t(m.failureDiagnosticsDeliveryRecorded)
                  : t(m.failureDiagnosticsNoDelivery)}
                {packageValue.impact.unfinished_operations > 0
                  ? t(ux.diagImpactUnfinishedOps, {
                      count: packageValue.impact.unfinished_operations,
                    })
                  : ""}
              </p>
            </div>
            <div className="rounded-xl border border-border bg-card p-3">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(m.failureDiagnosticsNextSteps)}
              </p>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-foreground">
                {packageValue.next_steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ul>
            </div>
            <div className="rounded-xl border border-border bg-card p-3">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t(m.failureDiagnosticsUnknowns)}
              </p>
              {packageValue.unknowns.length > 0 ? (
                <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-foreground">
                  {packageValue.unknowns.map((unknown) => (
                    <li key={unknown}>{unknown}</li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1 text-xs text-foreground">
                  {t(m.failureDiagnosticsNoUnknowns)}
                </p>
              )}
            </div>
          </section>
          <div className="mb-4 rounded-xl border border-border bg-card p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-foreground">
                {t(m.failureDiagnosticsTimeline)}
              </h3>
              <span className="text-[11px] text-muted-foreground">
                {timeline.length} {t(m.failureDiagnosticsEvents)}
              </span>
            </div>
            <ol
              className="space-y-2"
              data-testid="failure-diagnostics-timeline"
            >
              {timeline.map((row) => (
                <li
                  className="flex gap-2 text-xs"
                  key={`${row.ordinal}:${row.label}`}
                >
                  <code className="w-8 shrink-0 text-muted-foreground">
                    #{row.ordinal}
                  </code>
                  <span className="min-w-0 flex-1 text-foreground">
                    {row.label}
                    {row.detail ? ` · ${row.detail}` : ""}
                  </span>
                  {row.outcome ? (
                    <span className="text-muted-foreground">
                      {localizeActivityOutcome(row.outcome, t)}
                    </span>
                  ) : null}
                </li>
              ))}
            </ol>
          </div>
          <pre
            className="max-h-72 overflow-auto rounded-xl border border-border bg-app-surface-soft p-3 font-mono text-[11px] leading-4 text-foreground"
            data-testid="failure-diagnostics-preview"
          >
            {preview}
          </pre>
        </div>
        <footer className="flex justify-end gap-2 border-t border-border px-5 py-3">
          <button
            className="rounded-lg border border-border px-3 py-2 text-xs font-medium text-foreground hover:bg-accent"
            data-voice-close
            onClick={onClose}
            type="button"
          >
            {t(m.closeFailureDiagnostics)}
          </button>
          <button
            className="inline-flex items-center gap-1.5 rounded-lg bg-foreground px-3 py-2 text-xs font-medium text-background hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
            data-testid="export-failure-diagnostics"
            data-voice-risk="never"
            onClick={exportPackage}
            type="button"
          >
            <Icon icon={Download04Icon} size={13} />
            {t(m.exportFailureDiagnostics)}
          </button>
        </footer>
      </div>
    </ModalDialog>
  );
}
