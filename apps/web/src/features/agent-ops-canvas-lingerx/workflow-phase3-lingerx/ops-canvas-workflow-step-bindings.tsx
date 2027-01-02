import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";

import type {
  OpsCanvasHandoffSource,
  OpsCanvasWorkflowStep,
} from "../ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";
import {
  UNBOUND_VALUE,
  getStepBinding,
  serializeBindingValue,
  type BindableCanvasOption,
} from "./ops-canvas-workflow-drawer-state";

export function WorkflowStepBindingsSection({
  bindableOptions,
  disabled,
  onChangeBinding,
  stepBindings,
  unboundSteps,
}: {
  readonly bindableOptions: readonly BindableCanvasOption[];
  readonly disabled: boolean;
  readonly onChangeBinding: (stepId: string, nextVal: string) => void;
  readonly stepBindings: Readonly<Record<string, OpsCanvasHandoffSource>>;
  readonly unboundSteps: readonly OpsCanvasWorkflowStep[];
}) {
  const t = useT();
  const safeSteps = unboundSteps.filter(
    (step): step is OpsCanvasWorkflowStep =>
      Boolean(step && typeof step === "object" && !Array.isArray(step)) &&
      typeof step.id === "string" &&
      step.id.length > 0,
  );
  if (safeSteps.length === 0 || bindableOptions.length === 0) return null;
  return (
    <section
      className="space-y-2 rounded-2xl border border-border bg-app-surface-soft p-3 text-xs"
      data-testid="ops-canvas-workflow-step-bindings"
    >
      <div>
        <h3 className="font-semibold text-app-ink">
          {t(p3.importStepBindingsTitle)}
        </h3>
        <p className="mt-0.5 text-2xs text-app-muted">
          {t(p3.importStepBindingsHint)}
        </p>
      </div>
      <div className="space-y-2">
        {safeSteps.map((step) => {
          const current = getStepBinding(stepBindings, step.id);
          const currentVal = current
            ? serializeBindingValue(current)
            : UNBOUND_VALUE;
          const stepLabel =
            typeof step.name === "string" && step.name.trim()
              ? step.name
              : step.id;
          const safeHint =
            typeof step.assigneeHint === "string"
              ? step.assigneeHint.trim()
              : "";
          return (
            <div
              className="flex items-center justify-between gap-2"
              key={step.id}
            >
              <span className="min-w-0 truncate text-xs font-medium text-app-ink">
                {stepLabel}
              </span>
              <div className="w-48 shrink-0">
                <Select
                  aria-label={t(p3.importStepBindingSelectAria, {
                    stepName: stepLabel,
                  })}
                  className="h-8 w-full text-xs"
                  disabled={disabled}
                  onValueChange={(nextVal) => onChangeBinding(step.id, nextVal)}
                  value={currentVal}
                >
                  <SelectItem value={UNBOUND_VALUE}>
                    {safeHint
                      ? t(p3.importStepBindingDefaultOption, {
                          hint: safeHint,
                        })
                      : t(p3.importStepBindingNoneOption)}
                  </SelectItem>
                  {bindableOptions.map((opt) => (
                    <SelectItem key={opt.key} value={opt.key}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </Select>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
