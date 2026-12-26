import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
} from "@hugeicons/core-free-icons";
import { useId, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { automationSourceDiagnosticsMessages as dm } from "./automation-source-diagnostics.messages";
import { automationsA11yLabelsMessages as a11y } from "./automations-a11y-labels.messages";
import { routinesMessages as rm } from "./routines-shared";
import type {
  AutomationSourceDiagnostic,
  AutomationSourceDiagnosticKind,
} from "./source-diagnostic-model";

export interface RoutineSourceDiagnosticAlertProps {
  readonly appsSettingsHref: string;
  readonly diagnostic: AutomationSourceDiagnostic;
  readonly routineId: string;
  readonly routineName?: string;
}

function categoryLabel(
  kind: AutomationSourceDiagnosticKind,
  t: ReturnType<typeof useT>,
): string {
  switch (kind) {
    case "auth_credential":
      return t(dm.categoryAuth);
    case "transient_service":
      return t(dm.categoryTransient);
    case "unknown":
      return t(dm.categoryUnknown);
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function primarySummary(
  diagnostic: AutomationSourceDiagnostic,
  t: ReturnType<typeof useT>,
): string {
  const { kind, sanitizedDetail, sourceName } = diagnostic;
  switch (kind) {
    case "auth_credential":
      return sourceName
        ? t(dm.summaryAuthWithSource, { source: sourceName })
        : t(dm.summaryAuthGeneric);
    case "transient_service":
      return sourceName
        ? t(dm.summaryTransientWithSource, { source: sourceName })
        : t(dm.summaryTransientGeneric);
    case "unknown":
      if (sanitizedDetail) {
        return sourceName
          ? t(dm.summaryUnknownWithSource, { source: sourceName })
          : t(dm.summaryUnknownGeneric);
      }
      return sourceName
        ? t(dm.summaryUnknownWithSourceNoDetails, { source: sourceName })
        : t(dm.summaryUnknownGenericNoDetails);
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function RoutineSourceDiagnosticAlert({
  appsSettingsHref,
  diagnostic,
  routineId,
  routineName,
}: RoutineSourceDiagnosticAlertProps) {
  const t = useT();
  const detailPanelId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);

  const isTransient = diagnostic.kind === "transient_service";
  const summary = primarySummary(diagnostic, t);
  const category = categoryLabel(diagnostic.kind, t);
  const targetName =
    typeof routineName === "string"
      ? routineName.trim().replace(/\s+/gu, " ")
      : "";

  return (
    <div
      className={cn(
        "mx-4 mb-3 flex min-w-0 flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs",
        isTransient
          ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface)"
          : "border-(--app-status-danger-border) bg-(--app-status-danger-surface)",
      )}
      data-diagnostic-kind={diagnostic.kind}
      data-testid={`global-routine-missing-source-${routineId}`}
      role="alert"
    >
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <Icon
            className={cn(
              "mt-0.5 shrink-0",
              isTransient
                ? "text-(--app-status-warning-text)"
                : "text-(--app-status-danger-text)",
            )}
            icon={Alert02Icon}
            size={14}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  "text-[11px] font-semibold leading-4",
                  isTransient
                    ? "text-(--app-status-warning-text)"
                    : "text-(--app-status-danger-text)",
                )}
              >
                {category}
              </span>
              {diagnostic.sourceName ? (
                <span
                  className={cn(
                    "inline-flex max-w-full items-center truncate rounded-md border bg-card/85 px-1.5 py-0.5 text-[11px] font-medium leading-4 text-foreground",
                    isTransient
                      ? "border-(--app-status-warning-border)"
                      : "border-(--app-status-danger-border)",
                  )}
                  data-testid={`global-routine-missing-source-name-${routineId}`}
                >
                  {t(dm.sourceBadge, { source: diagnostic.sourceName })}
                </span>
              ) : null}
            </div>

            <p className="min-w-0 leading-5 text-foreground [overflow-wrap:anywhere]">
              {summary}
            </p>

            {diagnostic.sanitizedDetail ? (
              <div className="pt-0.5">
                <button
                  aria-controls={detailPanelId}
                  aria-expanded={detailsOpen}
                  aria-label={
                    targetName
                      ? t(
                          detailsOpen
                            ? a11y.hideSourceDetailsForTarget
                            : a11y.showSourceDetailsForTarget,
                          { target: targetName },
                        )
                      : undefined
                  }
                  className="inline-flex items-center gap-1 rounded px-1 py-0.5 -ml-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-card/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                  data-testid={`global-routine-missing-source-toggle-${routineId}`}
                  data-voice-close={detailsOpen || undefined}
                  data-voice-readonly=""
                  onClick={() => setDetailsOpen((current) => !current)}
                  type="button"
                >
                  <Icon
                    icon={detailsOpen ? ArrowDown01Icon : ArrowRight01Icon}
                    size={12}
                  />
                  <span>
                    {t(detailsOpen ? dm.hideDetails : dm.showDetails)}
                  </span>
                </button>
              </div>
            ) : null}
          </div>
        </div>

        <Link
          aria-label={
            targetName
              ? t(a11y.reconnectSourceForTarget, { target: targetName })
              : undefined
          }
          className={cn(
            "inline-flex shrink-0 self-start items-center gap-1 rounded-md border bg-card px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
            isTransient
              ? "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
              : "border-(--app-status-danger-border) text-(--app-status-danger-text) hover:bg-(--app-status-danger-surface)",
          )}
          data-voice-readonly=""
          to={appsSettingsHref}
        >
          <span>{t(rm.sourceReconnectAction)}</span>
          <Icon icon={ArrowUpRight01Icon} size={11} />
        </Link>
      </div>

      {detailsOpen && diagnostic.sanitizedDetail ? (
        <div
          className="ml-0 rounded-md border border-border/75 bg-card/90 px-2.5 py-2 sm:ml-5"
          data-testid={`global-routine-missing-source-detail-${routineId}`}
          id={detailPanelId}
        >
          <p className="mb-1 text-[10px] font-medium text-muted-foreground">
            {t(dm.detailsHeading)}
          </p>
          <p className="max-h-36 overflow-y-auto whitespace-pre-wrap font-mono text-[11px] leading-4 text-muted-foreground [overflow-wrap:anywhere]">
            {diagnostic.sanitizedDetail}
          </p>
        </div>
      ) : null}
    </div>
  );
}
