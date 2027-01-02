import {
  Alert02Icon,
  Copy01Icon,
  Download04Icon,
  File01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useId } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { formatOpsCanvasError } from "../ops-canvas-handoff-model";
import type {
  OpsCanvasActionError,
  OpsCanvasWorkflowExportResponse,
  OpsCanvasWorkflowHandoff,
  OpsCanvasWorkflowStep,
} from "../ops-canvas-types";
import { opsCanvasPhase3Messages as p3 } from "./ops-canvas-phase3.messages";
import {
  formatWorkflowByteSize,
  utf8ByteLength,
} from "./ops-canvas-workflow-model";
import { sanitizeWorkflowDownloadFilename } from "./ops-canvas-workflow-queries";

export function WorkflowExportPanel({
  copied,
  exportData,
  exportError,
  exporting,
  onCopy,
  onDownload,
  onRefresh,
  onTogglePreview,
  previewOpen,
  simple,
}: {
  readonly exportData: OpsCanvasWorkflowExportResponse | null;
  readonly exportError: OpsCanvasActionError | null;
  readonly exporting: boolean;
  readonly copied: boolean;
  readonly previewOpen: boolean;
  readonly simple: boolean;
  readonly onRefresh: () => void;
  readonly onDownload: () => void;
  readonly onCopy: () => void;
  readonly onTogglePreview: () => void;
}) {
  const t = useT();
  const previewId = useId();
  const steps = Array.isArray(exportData?.template?.steps)
    ? exportData.template.steps.filter((step): step is OpsCanvasWorkflowStep =>
        Boolean(step && typeof step === "object" && !Array.isArray(step)),
      )
    : [];
  const handoffs = Array.isArray(exportData?.template?.handoffs)
    ? exportData.template.handoffs.filter(
        (handoff): handoff is OpsCanvasWorkflowHandoff =>
          Boolean(
            handoff && typeof handoff === "object" && !Array.isArray(handoff),
          ),
      )
    : [];
  const reviewGateCount =
    steps.filter((step) => Boolean(step.youReview)).length +
    handoffs.filter((handoff) => Boolean(handoff.youReview)).length;
  const hasValidYaml =
    typeof exportData?.yaml === "string" && exportData.yaml.trim().length > 0;
  const safeFilename = exportData
    ? sanitizeWorkflowDownloadFilename(exportData.filename)
    : "";
  const safeSizeBytes =
    exportData && typeof exportData.sizeBytes === "number"
      ? exportData.sizeBytes
      : hasValidYaml && exportData
        ? utf8ByteLength(exportData.yaml)
        : 0;
  const safeShaPrefix =
    typeof exportData?.sha256 === "string"
      ? exportData.sha256.trim().slice(0, 12)
      : "";

  return (
    <div className="space-y-3" data-testid="ops-canvas-workflow-export-panel">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs leading-4 text-app-muted">
          {t(p3.exportEmptyHint)}
        </p>
        <Button
          data-testid="ops-canvas-workflow-export-refresh"
          data-voice-readonly=""
          disabled={exporting}
          loading={exporting}
          onClick={onRefresh}
          size="compact"
          tone="secondary"
        >
          <Icon icon={RefreshIcon} size={13} />
          <span>{t(p3.exportRefreshAction)}</span>
        </Button>
      </div>

      {exportError ? (
        <div
          className="flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          data-testid="ops-canvas-workflow-export-error"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span className="min-w-0 flex-1 break-words">
            {formatOpsCanvasError(exportError, t, simple)}
          </span>
        </div>
      ) : null}

      {exporting && !exportData ? (
        <p className="rounded-xl border border-border bg-app-surface-soft px-3 py-4 text-center text-xs text-app-muted">
          {t(p3.exportLoading)}
        </p>
      ) : null}

      {exportData ? (
        <div className="space-y-3 rounded-2xl border border-border bg-app-surface-soft p-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Icon
                className="shrink-0 text-app-muted"
                icon={File01Icon}
                size={15}
              />
              <span
                className="truncate text-xs font-semibold text-app-ink"
                data-testid="ops-canvas-workflow-export-filename"
              >
                {safeFilename}
              </span>
            </div>
            <span className="shrink-0 text-2xs tabular-nums text-app-muted">
              {t(p3.exportStatSize, {
                size: formatWorkflowByteSize(safeSizeBytes),
              })}
            </span>
          </div>

          <div className="flex flex-wrap gap-1.5 text-2xs tabular-nums">
            <span className="rounded-md border border-border bg-app-surface px-2 py-0.5 text-app-ink">
              {t(p3.exportStatSteps, { count: steps.length })}
            </span>
            <span className="rounded-md border border-border bg-app-surface px-2 py-0.5 text-app-ink">
              {t(p3.exportStatHandoffs, { count: handoffs.length })}
            </span>
            <span className="rounded-md border border-border bg-app-surface px-2 py-0.5 text-app-ink">
              {t(p3.exportStatReviewGates, { count: reviewGateCount })}
            </span>
            {!simple && safeShaPrefix ? (
              <span
                className="rounded-md border border-border bg-app-surface px-2 py-0.5 font-mono text-app-muted"
                data-testid="ops-canvas-workflow-export-sha"
              >
                {t(p3.exportStatSha, { hash: safeShaPrefix })}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-testid="ops-canvas-workflow-export-download"
              data-voice-readonly=""
              disabled={!hasValidYaml}
              onClick={onDownload}
              size="compact"
              tone="primary"
            >
              <Icon icon={Download04Icon} size={13} />
              <span>{t(p3.exportDownloadAction)}</span>
            </Button>
            <Button
              data-testid="ops-canvas-workflow-export-copy"
              data-voice-readonly=""
              disabled={!hasValidYaml}
              onClick={onCopy}
              size="compact"
              tone="secondary"
            >
              <Icon icon={Copy01Icon} size={13} />
              <span>
                {copied ? t(p3.exportCopiedAction) : t(p3.exportCopyAction)}
              </span>
            </Button>
            <button
              aria-controls={previewId}
              aria-expanded={previewOpen}
              className="ml-auto rounded-lg px-2 py-1 text-2xs font-medium text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="ops-canvas-workflow-export-preview-toggle"
              data-voice-readonly=""
              onClick={onTogglePreview}
              type="button"
            >
              {t(previewOpen ? p3.exportPreviewHide : p3.exportPreviewShow)}
            </button>
          </div>

          {previewOpen ? (
            <pre
              className="max-h-64 overflow-auto rounded-xl border border-border bg-app-surface p-3 font-mono text-2xs leading-4 text-app-ink"
              data-testid="ops-canvas-workflow-export-preview"
              id={previewId}
            >
              {exportData.yaml}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
