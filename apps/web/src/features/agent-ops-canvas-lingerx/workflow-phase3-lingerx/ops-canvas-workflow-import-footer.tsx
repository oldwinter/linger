import { Alert02Icon, CheckmarkCircle02Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { formatOpsCanvasError } from "../ops-canvas-handoff-model";
import type {
  OpsCanvasActionError,
  OpsCanvasWorkflowImportResponse,
} from "../ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";
import { safeWorkflowCount } from "./ops-canvas-workflow-model";

export function WorkflowImportActionsFooter({
  applyAllowed,
  dryRunPending,
  dryRunResult,
  importError,
  importing,
  liveApplyPending,
  onReplaceExistingChange,
  onRunImport,
  replaceExisting,
  replaceToggleId,
  simple,
}: {
  readonly applyAllowed: boolean;
  readonly dryRunPending: boolean;
  readonly dryRunResult: OpsCanvasWorkflowImportResponse | null;
  readonly importError: OpsCanvasActionError | null;
  readonly importing: boolean;
  readonly liveApplyPending: boolean;
  readonly onReplaceExistingChange: (next: boolean) => void;
  readonly onRunImport: (dryRun: boolean) => void;
  readonly replaceExisting: boolean;
  readonly replaceToggleId: string;
  readonly simple: boolean;
}) {
  const t = useT();
  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div className="rounded-xl border border-border bg-app-surface-soft px-3 py-2.5">
        <label
          className="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium text-app-ink"
          htmlFor={replaceToggleId}
        >
          <span>{t(p3.importReplaceExistingLabel)}</span>
          <input
            checked={replaceExisting}
            className="size-4 accent-primary"
            data-testid="ops-canvas-workflow-replace-existing"
            data-voice-risk="never"
            disabled={importing}
            id={replaceToggleId}
            onChange={(event) => onReplaceExistingChange(event.target.checked)}
            type="checkbox"
          />
        </label>
        <p className="mt-1 text-2xs leading-4 text-app-muted">
          {t(p3.importReplaceExistingHint)}
        </p>
      </div>

      {dryRunResult ? (
        <div
          className="flex items-start gap-2 rounded-xl border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3 py-2 text-xs text-(--app-status-success-text)"
          data-testid="ops-canvas-workflow-dryrun-result"
          role="status"
        >
          <Icon
            className="mt-0.5 shrink-0"
            icon={CheckmarkCircle02Icon}
            size={14}
          />
          <span className="min-w-0 flex-1 break-words">
            {t(p3.importDryRunResultNotice, {
              created: safeWorkflowCount(dryRunResult.createdWireCount),
              removed: safeWorkflowCount(dryRunResult.removedWireCount),
              updated: safeWorkflowCount(dryRunResult.updatedWireCount),
            })}
          </span>
        </div>
      ) : null}

      {importError ? (
        <div
          className="flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          data-testid="ops-canvas-workflow-import-error"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span className="min-w-0 flex-1 break-words">
            {formatOpsCanvasError(importError, t, simple)}
          </span>
        </div>
      ) : null}

      <div className="flex items-center gap-2">
        <Button
          className="flex-1"
          data-testid="ops-canvas-workflow-dryrun-btn"
          data-voice-readonly=""
          disabled={importing}
          loading={dryRunPending}
          onClick={() => onRunImport(true)}
          size="compact"
          tone="secondary"
        >
          {dryRunPending ? t(p3.importDryRunRunning) : t(p3.importDryRunAction)}
        </Button>
        <Button
          className="flex-1"
          data-testid="ops-canvas-workflow-apply-btn"
          data-voice-risk="never"
          disabled={!applyAllowed}
          loading={liveApplyPending}
          onClick={() => onRunImport(false)}
          size="compact"
          tone="primary"
        >
          {liveApplyPending
            ? t(p3.importApplyingAction)
            : t(p3.importApplyAction)}
        </Button>
      </div>
    </div>
  );
}
