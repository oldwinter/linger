import {
  ArrowRight02Icon,
  PlayIcon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { Fragment, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import {
  formatDirectReportScope,
  formatEffectiveSummary,
  formatHandoffGate,
  formatHelperDisplayText,
  formatRowUniqueConstraint,
} from "./crew-effective-copy";
import {
  resolveHelperDisplay,
  resolveRouteStepDirectReport,
  type EffectiveCrewOperationView,
  type EffectiveCrewPlan,
} from "./crew-effective-plan";
import { lifeAreaMessage } from "./crew-life-wheel-model";
import type {
  CrewActionError,
  CrewDryRunResponse,
  CrewRouteStep,
  CrewSuggestion,
} from "./crew-model";
import {
  CREW_JADE_BADGE_STYLE,
  CREW_JADE_NODE_STYLE,
  CREW_JADE_TEXT_STYLE,
  CREW_TEXT_INPUT_CLASS,
} from "./crew-styles";
import { crewMessages as m } from "./crew.messages";

type Route = CrewDryRunResponse["after_route"];
type ExampleStep = NonNullable<
  CrewSuggestion["dry_run_example"]
>["after_steps"][number];

function stepKey(prefix: string, step: CrewRouteStep): string {
  return `${prefix}:${step.actor_id ?? "none"}:${step.role_kind ?? "step"}:${step.handoff_mode ?? "none"}:${step.label}`;
}

export function CrewDryRunPanel({
  disabled = false,
  error,
  errorInfo = null,
  example,
  expanded,
  hasSelection,
  onPromptChange,
  onRefresh,
  onRun,
  onToggle,
  plan,
  prompt,
  result,
  resultStale,
  running,
}: {
  readonly disabled?: boolean;
  readonly error: boolean;
  readonly errorInfo?: CrewActionError | null;
  readonly example?: CrewSuggestion["dry_run_example"];
  readonly expanded: boolean;
  readonly hasSelection: boolean;
  readonly onPromptChange: (value: string) => void;
  readonly onRefresh?: () => void;
  readonly onRun: () => void;
  readonly onToggle: () => void;
  readonly plan: EffectiveCrewPlan;
  readonly prompt: string;
  readonly result: CrewDryRunResponse | null;
  readonly resultStale: boolean;
  readonly running: boolean;
}) {
  const t = useT();

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!disabled && !running && hasSelection && prompt.trim()) {
      onRun();
    }
  }

  const { roster } = plan;
  const exampleSteps = (example?.after_steps ?? []).filter(
    (step) =>
      !step.operation_id || plan.itemsById.get(step.operation_id)?.checked,
  );

  function renderStep(
    step: CrewRouteStep | ExampleStep,
    item?: EffectiveCrewOperationView,
    route?: Route,
  ) {
    if (item && item.operation.kind !== "set_scenario_role") {
      return formatEffectiveSummary(item, t);
    }
    const actor =
      item?.targetHelper ?? resolveHelperDisplay(step.actor_id, roster);
    const displayName =
      "display_name" in step ? step.display_name?.trim() : undefined;
    const name =
      actor?.label ?? (displayName !== step.actor_id ? displayName : undefined);
    const mode = item?.effectiveHandoffMode ?? step.handoff_mode;
    const constraint =
      item && mode === item.effectiveHandoffMode
        ? formatRowUniqueConstraint(item, t)
        : undefined;
    const handoff = constraint ?? formatHandoffGate(mode, t);
    if (handoff) {
      return (
        <>
          {name ? (
            <>
              {name}
              {" · "}
            </>
          ) : null}
          {handoff}
          {mode === "direct_report" && item?.handoffRecipient ? (
            <>
              {" · "}
              {t(m.diffDirectReportRecipient, {
                name: formatHelperDisplayText(item.handoffRecipient, t),
              })}
            </>
          ) : null}
        </>
      );
    }
    if (name) {
      return step.role_kind ? name : t(m.diffFlowEntryPrefix, { name });
    }
    if (step.actor_id) return formatHelperDisplayText(actor, t);
    if (route?.mode === "manual_handoff") {
      return t(m.guaranteeSingleHelperPreserved);
    }
    return route ? t(m.diffGroupTarget) : t(m.diffFlowLabel);
  }

  function routeSummary(route: Route) {
    if (route.mode !== "crew_scenario") return null;
    return (
      <>
        {" · "}
        {route.scenario_name
          ? t(m.diffSectionScenarioTitle, { scenario: route.scenario_name })
          : t(m.diffSectionScenarioFallbackTitle)}
      </>
    );
  }

  // Only borrow a recipient from the selected plan for the matching after-route.
  // Before-route roles may have different handoffs for the same helper.
  function matchingRole(step: CrewRouteStep, route: Route) {
    if (!route.scenario_key || !step.actor_id) return undefined;
    return plan.selectedItems.find(
      (item) =>
        item.operation.kind === "set_scenario_role" &&
        item.operation.payload.scenario_key === route.scenario_key &&
        item.actorId === step.actor_id &&
        item.effectiveHandoffMode === step.handoff_mode,
    );
  }

  const errorMessage = (() => {
    if (!error && !errorInfo) return undefined;
    switch (errorInfo?.kind) {
      case "expired":
        return t(m.staleBannerExpired);
      case "stale_suggestion":
      case "stale_revision":
      case "conflict":
        return t(m.staleBannerCrewChanged);
      case "helper_archived":
        return t(m.staleBannerHelperArchived);
      case "helper_unavailable":
        return t(m.staleBannerHelperUnavailable);
      default:
        return errorInfo?.message?.trim() || t(m.dryRunFailed);
    }
  })();

  const showRefreshOnError = Boolean(
    onRefresh &&
    (errorInfo?.kind === "expired" ||
      errorInfo?.kind === "stale_suggestion" ||
      errorInfo?.kind === "stale_revision" ||
      errorInfo?.kind === "conflict" ||
      errorInfo?.kind === "helper_archived" ||
      errorInfo?.kind === "helper_unavailable"),
  );

  function renderStepDisclosures(
    steps: readonly CrewRouteStep[],
    phase: "before" | "after",
  ) {
    const disclosed = steps
      .map((step) => ({
        disclosure: resolveRouteStepDirectReport(step, roster),
        step,
      }))
      .filter(
        (
          entry,
        ): entry is {
          readonly disclosure: NonNullable<
            ReturnType<typeof resolveRouteStepDirectReport>
          >;
          readonly step: CrewRouteStep;
        } => Boolean(entry.disclosure),
      );
    if (disclosed.length === 0) return null;
    return (
      <div className="space-y-1 pt-1">
        {disclosed.map(({ disclosure, step }) => (
          <div
            className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md border border-border/70 bg-card/80 px-2 py-1 text-xs text-muted-foreground"
            data-crew-dry-run-direct-report={phase}
            key={stepKey(`${phase}-dr`, step)}
          >
            <span className="font-medium text-foreground">
              {t(m.diffDirectReportSender, {
                name: formatHelperDisplayText(disclosure.sender, t),
              })}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-medium text-foreground">
              {disclosure.recipient
                ? t(m.diffDirectReportRecipient, {
                    name: formatHelperDisplayText(disclosure.recipient, t),
                  })
                : t(m.diffDirectReportMissingRecipient)}
            </span>
            {disclosure.deliveryScope ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="[overflow-wrap:anywhere]">
                  {t(m.diffDirectReportScope, {
                    scope: formatDirectReportScope(disclosure.deliveryScope, t),
                  })}
                </span>
              </>
            ) : null}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div
      className="space-y-2.5 rounded-xl border border-dashed border-border bg-card px-3.5 py-2.5"
      data-testid="crew-dry-run-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          aria-expanded={expanded}
          className="-ml-1.5 inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-semibold transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          data-testid="crew-dry-run-toggle"
          data-voice-close={expanded ? "" : undefined}
          onClick={onToggle}
          style={CREW_JADE_TEXT_STYLE}
          type="button"
        >
          <Icon icon={PlayIcon} size={13} />
          <span>{expanded ? t(m.dryRunHide) : t(m.dryRunShow)}</span>
        </button>
        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
          <Icon icon={Shield01Icon} size={12} />
          <span>{t(m.dryRunSafeTag)}</span>
        </span>
      </div>

      {expanded ? (
        <div
          className="space-y-3 rounded-xl border border-border bg-muted/40 p-3.5 text-xs"
          data-testid="crew-dry-run-panel"
        >
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={handleSubmit}
          >
            <label className="min-w-44 flex-1 space-y-1">
              <span className="block text-xs font-medium text-muted-foreground">
                {t(m.dryRunPromptLabel)}
              </span>
              <input
                className={CREW_TEXT_INPUT_CLASS}
                data-testid="crew-dry-run-input"
                maxLength={160}
                onChange={(event) => onPromptChange(event.target.value)}
                placeholder={t(m.dryRunPromptPlaceholder)}
                type="text"
                value={prompt}
              />
            </label>
            <Button
              data-testid="crew-dry-run-submit"
              disabled={disabled || !hasSelection || !prompt.trim() || running}
              loading={running}
              size="compact"
              tone="secondary"
              type="submit"
            >
              {running ? t(m.dryRunRunning) : t(m.dryRunRunAction)}
            </Button>
          </form>

          {!hasSelection ? (
            <p className="text-muted-foreground">{t(m.dryRunSelectHint)}</p>
          ) : null}

          {resultStale && hasSelection ? (
            <p
              className="text-(--app-status-warning-text)"
              data-testid="crew-dry-run-stale-hint"
              role="status"
            >
              {t(m.dryRunStaleHint)}
            </p>
          ) : null}

          {errorMessage ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 text-(--app-status-danger-text)"
              data-testid="crew-dry-run-error"
              role="alert"
            >
              <span className="[overflow-wrap:anywhere]">{errorMessage}</span>
              {showRefreshOnError ? (
                <Button onClick={onRefresh} size="compact" tone="secondary">
                  <Icon icon={RefreshIcon} size={13} />
                  <span>{t(m.refreshLatest)}</span>
                </Button>
              ) : null}
            </div>
          ) : null}

          {result && !resultStale ? (
            <div
              className="space-y-2 border-t border-border/70 pt-2.5"
              data-testid="crew-dry-run-result"
            >
              <p className="font-medium text-foreground [overflow-wrap:anywhere]">
                “{result.sample_request}”
              </p>
              <div className="space-y-1">
                <p className="text-muted-foreground">
                  <span className="font-medium">{t(m.dryRunBeforeLabel)}</span>
                  {routeSummary(result.before_route)}
                </p>
                {result.before_route.steps.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {result.before_route.steps.map((step, index) => (
                      <Fragment key={stepKey("before", step)}>
                        {index > 0 ? (
                          <Icon
                            className="text-app-subtle"
                            icon={ArrowRight02Icon}
                            size={12}
                          />
                        ) : null}
                        <span className="rounded-md border border-border bg-card px-2 py-0.5 text-muted-foreground">
                          {renderStep(step, undefined, result.before_route)}
                        </span>
                      </Fragment>
                    ))}
                  </div>
                ) : null}
                {renderStepDisclosures(result.before_route.steps, "before")}
              </div>

              <div className="space-y-1 pt-0.5">
                <p className="text-foreground">
                  <span className="font-medium" style={CREW_JADE_TEXT_STYLE}>
                    {t(m.dryRunAfterLabel)}
                  </span>
                  {result.after_route.focus_area ? (
                    <>
                      {" "}
                      <span
                        className="rounded-full px-1.5 py-0.5 text-xs font-medium"
                        data-crew-dry-run-focus-area={
                          result.after_route.focus_area
                        }
                        style={CREW_JADE_BADGE_STYLE}
                      >
                        {t(lifeAreaMessage(result.after_route.focus_area))}
                      </span>
                    </>
                  ) : null}
                  {routeSummary(result.after_route)}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {result.after_route.steps.length > 0 ? (
                    result.after_route.steps.map((step, index) => (
                      <Fragment key={stepKey("after", step)}>
                        {index > 0 ? (
                          <span style={CREW_JADE_TEXT_STYLE}>
                            <Icon icon={ArrowRight02Icon} size={12} />
                          </span>
                        ) : null}
                        <span
                          className="rounded-md border bg-card px-2 py-0.5 font-medium"
                          style={CREW_JADE_NODE_STYLE}
                        >
                          {renderStep(
                            step,
                            matchingRole(step, result.after_route),
                            result.after_route,
                          )}
                        </span>
                      </Fragment>
                    ))
                  ) : (
                    <span className="text-muted-foreground">
                      {t(m.dryRunUnchangedPath)}
                    </span>
                  )}
                </div>
                {renderStepDisclosures(result.after_route.steps, "after")}
              </div>
            </div>
          ) : example && !resultStale ? (
            <div
              className="space-y-2 border-t border-border/70 pt-2.5"
              data-testid="crew-dry-run-example"
            >
              <p className="font-medium text-foreground [overflow-wrap:anywhere]">
                “{example.sample_request}”
              </p>
              <p className="text-muted-foreground">
                <span className="font-medium">{t(m.dryRunBeforeLabel)}</span>
                {" · "}
                {t(m.dryRunUnchangedPath)}
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium" style={CREW_JADE_TEXT_STYLE}>
                  {t(m.dryRunAfterLabel)}
                </span>
                {exampleSteps.length > 0 ? (
                  exampleSteps.map((step, index) => (
                    <Fragment
                      key={`${step.operation_id ?? "ex"}:${step.actor_id ?? "none"}:${step.step_label}`}
                    >
                      {index > 0 ? (
                        <span style={CREW_JADE_TEXT_STYLE}>
                          <Icon icon={ArrowRight02Icon} size={12} />
                        </span>
                      ) : null}
                      <span
                        className="rounded-md border bg-card px-2 py-0.5 font-medium"
                        style={CREW_JADE_NODE_STYLE}
                      >
                        {renderStep(
                          step,
                          step.operation_id
                            ? plan.itemsById.get(step.operation_id)
                            : undefined,
                        )}
                      </span>
                    </Fragment>
                  ))
                ) : (
                  <span className="text-muted-foreground">
                    {t(m.dryRunUnchangedPath)}
                  </span>
                )}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
