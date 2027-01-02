import { Alert02Icon, Upload04Icon } from "@hugeicons/core-free-icons";
import type { ChangeEvent, RefObject } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { formatOpsCanvasError } from "../ops-canvas-handoff-model";
import type { OpsCanvasWorkflowStep } from "../ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";
import { OpsCanvasWorkflowDiffView } from "./ops-canvas-workflow-diff-view";
import type {
  BindableCanvasOption,
  WorkflowImportState,
} from "./ops-canvas-workflow-drawer-state";
import { WorkflowImportActionsFooter } from "./ops-canvas-workflow-import-footer";
import {
  formatWorkflowByteSize,
  safeWorkflowValidationIssues,
} from "./ops-canvas-workflow-model";
import { WorkflowStepBindingsSection } from "./ops-canvas-workflow-step-bindings";
import { WorkflowValidationErrorsBox } from "./ops-canvas-workflow-validation-errors";

export function WorkflowImportPanel({
  applyAllowed,
  bindableOptionSet,
  bindableOptions,
  draftBytes,
  draftOverLimit,
  dryRunPending,
  fileInputRef,
  importing,
  liveApplyPending,
  onChangeBinding,
  onChangeYaml,
  onElevatedConfirmedChange,
  onFileChange,
  onReplaceExistingChange,
  onRunImport,
  onValidateAndDiff,
  readOnly,
  replaceToggleId,
  simple,
  state,
  yamlFieldId,
}: {
  readonly applyAllowed: boolean;
  readonly bindableOptions: readonly BindableCanvasOption[];
  readonly bindableOptionSet: ReadonlySet<string>;
  readonly draftBytes: number;
  readonly draftOverLimit: boolean;
  readonly dryRunPending: boolean;
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
  readonly importing: boolean;
  readonly liveApplyPending: boolean;
  readonly onChangeBinding: (stepId: string, nextVal: string) => void;
  readonly onChangeYaml: (next: string) => void;
  readonly onElevatedConfirmedChange: (confirmed: boolean) => void;
  readonly onFileChange: (event: ChangeEvent<HTMLInputElement>) => void;
  readonly onReplaceExistingChange: (next: boolean) => void;
  readonly onRunImport: (dryRun: boolean) => void;
  readonly onValidateAndDiff: () => void;
  readonly readOnly: boolean;
  readonly replaceToggleId: string;
  readonly simple: boolean;
  readonly state: WorkflowImportState;
  readonly yamlFieldId: string;
}) {
  const t = useT();
  const validationIssues = safeWorkflowValidationIssues(
    state.validateResult?.errors,
  );
  const parsedSteps = Array.isArray(state.validateResult?.template?.steps)
    ? state.validateResult.template.steps.filter(
        (step): step is OpsCanvasWorkflowStep =>
          Boolean(step && typeof step === "object" && !Array.isArray(step)) &&
          typeof step.id === "string" &&
          step.id.length > 0,
      )
    : [];
  const unboundSteps = parsedSteps.filter((step) => {
    const hint =
      typeof step.assigneeHint === "string" ? step.assigneeHint.trim() : "";
    return !hint || !bindableOptionSet.has(hint);
  });
  const templateName =
    typeof state.validateResult?.template?.name === "string"
      ? state.validateResult.template.name.trim()
      : "";

  const draftMatchesCheck = state.checkedYaml === state.yamlDraft;
  const hasCurrentValidCheck = Boolean(
    draftMatchesCheck && state.validateResult?.valid,
  );
  const hasCurrentInvalidCheck = Boolean(
    draftMatchesCheck && state.validateResult && !state.validateResult.valid,
  );
  const hasCurrentDiff = Boolean(draftMatchesCheck && state.diffResult);

  return (
    <div className="space-y-3" data-testid="ops-canvas-workflow-import-panel">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-app-ink">
          {t(p3.importUploadLabel)}
        </span>
        <input
          accept=".yaml,.yml,application/yaml,text/yaml"
          aria-label={t(p3.importUploadLabel)}
          className="sr-only"
          data-testid="ops-canvas-workflow-file-input"
          onChange={onFileChange}
          ref={fileInputRef}
          type="file"
        />
        <Button
          data-testid="ops-canvas-workflow-upload-btn"
          data-voice-readonly=""
          disabled={state.checking || importing}
          onClick={() => fileInputRef.current?.click()}
          size="compact"
          tone="secondary"
        >
          <Icon icon={Upload04Icon} size={13} />
          <span>{t(p3.importUploadButton)}</span>
        </Button>
      </div>

      <div>
        <div className="flex items-center justify-between gap-2">
          <label
            className="text-xs font-medium text-app-ink"
            htmlFor={yamlFieldId}
          >
            {t(p3.importYamlLabel)}
          </label>
          <span
            className={cn(
              "text-2xs tabular-nums",
              draftOverLimit
                ? "font-semibold text-(--app-status-danger-text)"
                : "text-app-muted",
            )}
            data-testid="ops-canvas-workflow-size-counter"
          >
            {t(p3.importSizeCounter, {
              size: formatWorkflowByteSize(draftBytes),
            })}
          </span>
        </div>
        <textarea
          className="mt-1.5 min-h-32 w-full resize-y rounded-xl border border-border bg-app-surface px-3 py-2 font-mono text-2xs leading-4 text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-workflow-yaml-input"
          disabled={importing}
          id={yamlFieldId}
          onChange={(event) => onChangeYaml(event.target.value)}
          placeholder={t(p3.importYamlPlaceholder)}
          rows={6}
          value={state.yamlDraft}
        />
      </div>

      {state.localValidationError ? (
        <div
          className="flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          data-testid="ops-canvas-workflow-local-error"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span className="min-w-0 flex-1 break-words">
            {state.localValidationError}
          </span>
        </div>
      ) : null}

      <Button
        className="w-full"
        data-testid="ops-canvas-workflow-validate-btn"
        data-voice-readonly=""
        disabled={
          !state.yamlDraft.trim() ||
          draftOverLimit ||
          state.checking ||
          importing
        }
        loading={state.checking}
        onClick={onValidateAndDiff}
        size="compact"
        tone="secondary"
      >
        <span>
          {state.checking
            ? t(p3.importValidatingAction)
            : t(p3.importValidateAction)}
        </span>
      </Button>

      {hasCurrentInvalidCheck ? (
        <WorkflowValidationErrorsBox issues={validationIssues} />
      ) : null}

      {hasCurrentValidCheck ? (
        <div className="flex items-center gap-2">
          <StatusPill tone="success">
            {t(p3.importValidationPassedBadge)}
          </StatusPill>
          {templateName ? (
            <span className="truncate text-xs font-medium text-app-ink">
              {templateName}
            </span>
          ) : null}
        </div>
      ) : null}

      {hasCurrentDiff && state.diffResult ? (
        <OpsCanvasWorkflowDiffView
          diff={state.diffResult}
          disabled={importing}
          elevatedConfirmed={state.elevatedConfirmed}
          onElevatedConfirmedChange={onElevatedConfirmedChange}
        />
      ) : null}

      {hasCurrentValidCheck ? (
        <WorkflowStepBindingsSection
          bindableOptions={bindableOptions}
          disabled={importing || readOnly}
          onChangeBinding={onChangeBinding}
          stepBindings={state.stepBindings}
          unboundSteps={unboundSteps}
        />
      ) : null}

      {hasCurrentValidCheck && hasCurrentDiff && !readOnly ? (
        <WorkflowImportActionsFooter
          applyAllowed={applyAllowed}
          dryRunPending={dryRunPending}
          dryRunResult={state.dryRunResult}
          importError={state.importError}
          importing={importing}
          liveApplyPending={liveApplyPending}
          onReplaceExistingChange={onReplaceExistingChange}
          onRunImport={onRunImport}
          replaceExisting={state.replaceExisting}
          replaceToggleId={replaceToggleId}
          simple={simple}
        />
      ) : state.importError ? (
        <div
          className="flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          data-testid="ops-canvas-workflow-import-error"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span className="min-w-0 flex-1 break-words">
            {formatOpsCanvasError(state.importError, t, simple)}
          </span>
        </div>
      ) : null}
    </div>
  );
}
